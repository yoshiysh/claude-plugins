//! Pluggable `tree-sitter`-based multi-language code extractors.
//!
//! Adding a new language only requires implementing `CodeExtractor` in a new submodule
//! and registering it in `EXTRACTORS`.

pub mod js_ts;
pub mod python;
pub mod rust;

use crate::{
    extract::markdown::{is_item_id, words},
    ir::{
        FunctionMetrics, GraphIr, ImportCandidate, Layer, Node, NodeKind, PendingCall,
        PendingDocRef, PendingImport, Source,
    },
};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};
use tree_sitter::{Language, Node as TsNode, Parser, Tree};

/// Trait implemented by each language-specific code extractor.
pub trait CodeExtractor: Sync {
    /// File extensions handled by this extractor, each with its leading dot.
    fn extensions(&self) -> &'static [&'static str];

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String>;
}

/// Every built-in extractor; the only place where a language is registered.
pub static EXTRACTORS: &[&dyn CodeExtractor] = &[
    &rust::RustExtractor,
    &js_ts::JavaScriptExtractor,
    &js_ts::TypeScriptExtractor,
    &js_ts::TsxExtractor,
    &python::PythonExtractor,
];

/// Look up the extractor matching a file path's extension.
pub fn for_path(path: &str) -> Option<&'static dyn CodeExtractor> {
    EXTRACTORS
        .iter()
        .copied()
        .find(|e| e.extensions().iter().any(|ext| path.ends_with(ext)))
}

/// What the language-independent helpers need to know about one grammar.
pub struct Syntax {
    /// Node kind of an integer literal.
    integer: &'static str,
    /// Node kinds representing string literals.
    strings: &'static [&'static str],
    /// Node kind of a binary expression with `left` / `operator` / `right` fields.
    binary: &'static str,
    /// Nodes that may wrap a definition, so that its comment precedes the wrapper instead.
    wrappers: &'static [&'static str],
    /// Siblings that may stand between a definition and its comment.
    skipped: &'static [&'static str],
    /// Blocks whose first comment the grammar places before the block itself.
    blocks: &'static [&'static str],
    /// Whether a node nested in a function body is indexed as a definition of its own.
    is_definition: fn(TsNode<'_>, &str) -> bool,
    /// Simple name of the callee when the node is a call.
    callee: fn(TsNode<'_>, &str) -> Option<String>,
    /// Whether a top-level or member definition is publicly exported/visible.
    is_public: fn(TsNode<'_>, &str) -> bool,
    /// Whether `/` on integers drops the remainder.
    truncating_division: bool,
    /// Whether a parameter is the receiver (`self`), which callers do not pass as an argument.
    is_receiver: fn(TsNode<'_>, &str) -> bool,
    /// Definitions that the text of a string literal names, as in Rust's `"{LIMIT}"`.
    names_in_string: for<'s> fn(TsNode<'_>, &'s str) -> Vec<&'s str>,
}

/// One file being extracted.
struct FileContext<'a> {
    file: usize,
    src: &'a str,
    syntax: &'static Syntax,
    /// Module-level names exported by a statement other than their definition.
    exported: BTreeSet<String>,
}

/// How the body of a function-like node is registered.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Function {
    /// Named definition; definitions nested in its body are indexed on their own.
    Named,
    /// Titled test: nothing can call it, and its whole body belongs to it.
    Titled,
}

impl FileContext<'_> {
    fn text(&self, node: TsNode<'_>) -> &str {
        node_text(node, self.src)
    }

    fn node(
        &self,
        ir: &GraphIr,
        node: TsNode<'_>,
        name: &str,
        kind: NodeKind,
        layer: Layer,
    ) -> Node {
        let occurrence = ir
            .nodes
            .iter()
            .filter(|n| n.file == self.file && n.kind == kind && n.name == name)
            .count();
        Node {
            file: self.file,
            start: node.start_position().row + 1,
            end: node.end_position().row + 1,
            name: name.to_owned(),
            kind,
            layer,
            occurrence,
            is_public: (self.syntax.is_public)(node, self.src) || self.is_exported(node),
            body: Some(self.text(node).to_owned()),
        }
    }

    /// Whether `node` is, or is inside, a module-level definition of an exported name.
    fn is_exported(&self, node: TsNode<'_>) -> bool {
        !self.exported.is_empty()
            && std::iter::successors(Some(node), TsNode::parent).any(|n| {
                n.child_by_field_name("name")
                    .is_some_and(|name| self.exported.contains(self.text(name)))
                    && std::iter::successors(n.parent(), TsNode::parent)
                        .find(|p| !self.syntax.wrappers.contains(&p.kind()))
                        .is_some_and(|scope| scope.parent().is_none())
            })
    }

    /// Record item IDs referenced in the definition itself or in the comments above it.
    fn record_doc_refs(&self, ir: &mut GraphIr, code_node: usize, node: TsNode<'_>) {
        let comments = leading_comments(node, self.src, self.syntax);
        let ids: BTreeSet<&str> = words(&comments)
            .chain(words(self.text(node)))
            .filter(|w| is_item_id(w))
            .collect();
        for id in ids {
            ir.pending_doc_refs.push(PendingDocRef {
                doc_id: id.to_owned(),
                code_node,
            });
        }
    }

    /// Index a type definition.
    fn define_type(&self, ir: &mut GraphIr, node: TsNode<'_>, name: &str, layer: Layer) {
        let symbol = self.node(ir, node, name, NodeKind::TypeDef, layer);
        let index = ir.push_node(symbol);
        self.record_doc_refs(ir, index, node);
    }

    /// Index a constant definition with the calls and non-trivial literals in its initializer.
    /// Its integers are left out of legacy `code_integers` (`dry` pairs compare functions),
    /// but recorded in `code_magic_integers` / `code_strings` for SSoT / DRY principle checks.
    fn define_constant(
        &self,
        ir: &mut GraphIr,
        node: TsNode<'_>,
        value: Option<TsNode<'_>>,
        name: &str,
        layer: Layer,
    ) {
        let symbol = self.node(ir, node, name, NodeKind::ConstDef, layer);
        let index = ir.push_node(symbol);
        ir.name_uses.spans.insert(index, node.byte_range());
        self.record_doc_refs(ir, index, node);
        let mut collected = BodyFeatures::default();
        if let Some(value) = value {
            self.collect_body(value, Function::Named, 0, false, &mut collected);
        }
        record_calls(ir, index, collected.calls);
        record_literals(ir, index, collected.magic_numbers, collected.strings);
    }

    /// Index a function-like definition with literals, calls, structure hash, and KISS metrics.
    fn define_function(
        &self,
        ir: &mut GraphIr,
        node: TsNode<'_>,
        body: TsNode<'_>,
        name: &str,
        layer: Layer,
        function: Function,
    ) {
        let symbol = self.node(ir, node, name, NodeKind::Symbol, layer);
        let lines = symbol.end.saturating_sub(symbol.start) + 1;
        let params = count_parameters(node, self.src, self.syntax);
        let index = match function {
            Function::Named => {
                let index = ir.push_node(symbol);
                ir.name_uses.spans.insert(index, node.byte_range());
                index
            }
            Function::Titled => ir.push_uncallable_node(symbol),
        };
        self.record_doc_refs(ir, index, node);

        let mut collected = BodyFeatures::default();
        self.collect_body(body, function, 0, false, &mut collected);
        for number in collected.numbers {
            ir.features
                .code_integers
                .entry(number.to_string())
                .or_default()
                .push(index);
        }
        record_literals(ir, index, collected.magic_numbers, collected.strings);
        if collected.ast_nodes >= 20 {
            ir.features
                .code_structure_hashes
                .entry(collected.structure_hash)
                .or_default()
                .push(index);
        }
        ir.features.function_metrics.insert(
            index,
            FunctionMetrics {
                cyclomatic: 1 + collected.branches,
                max_nesting: collected.max_nesting,
                lines,
                params,
            },
        );
        record_calls(ir, index, collected.calls);
    }

    /// Collect the features of `node`, nested `depth` levels deep. `folded` tells that it is part
    /// of a constant expression whose value is already recorded.
    fn collect_body(
        &self,
        node: TsNode<'_>,
        function: Function,
        depth: usize,
        mut folded: bool,
        out: &mut BodyFeatures,
    ) {
        if is_comment(node) || (function == Function::Named && self.is_definition(node)) {
            return;
        }
        let kind = node.kind();
        if !is_string_part(kind) {
            out.ast_nodes += 1;
            out.mix_hash(normalized_token_kind(kind));
        }
        out.numbers
            .extend(self.integer(node).or_else(|| self.sum_or_difference(node)));
        if !folded && let Some(n) = self.constant_integer(node) {
            folded = true;
            if !is_trivial_integer(n) {
                out.magic_numbers.insert(n);
            }
        }
        if let Some(s) = self.string_literal(node) {
            out.strings.insert(s);
        }
        out.calls.extend((self.syntax.callee)(node, self.src));

        if is_branch_node(node, self.src) {
            out.branches += 1;
        }
        // `else if` continues the chain of its `if` instead of nesting deeper.
        let continues_chain = matches!(kind, "if_expression" | "if_statement")
            && node.parent().is_some_and(|p| p.kind() == "else_clause");
        let depth = depth + usize::from(is_nesting_node(kind) && !continues_chain);
        out.max_nesting = out.max_nesting.max(depth);

        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.collect_body(child, function, depth, folded, out);
        }
    }

    fn is_definition(&self, node: TsNode<'_>) -> bool {
        (self.syntax.is_definition)(node, self.src)
    }

    /// Record which definitions of this file are used by name, once all of them are indexed.
    /// Scopes are not resolved: a local variable of the same name counts as a use.
    fn record_name_uses(&self, ir: &mut GraphIr, root: TsNode<'_>) {
        let mut uses: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        self.collect_names(root, &mut uses, &mut ir.name_uses.qualified);
        let own: Vec<(usize, &Range<usize>, &[usize])> = ir
            .name_uses
            .spans
            .iter()
            .filter(|(index, _)| ir.nodes[**index].file == self.file)
            .filter_map(|(&index, span)| {
                let uses = uses.get(ir.nodes[index].name.as_str())?;
                Some((index, span, uses.as_slice()))
            })
            .collect();
        // The first appearance of a definition's name inside it is where it is declared.
        let declared: BTreeSet<usize> = own
            .iter()
            .filter_map(|(_, span, uses)| uses.iter().copied().find(|at| span.contains(at)))
            .collect();
        let used: Vec<usize> = own
            .iter()
            .filter(|(_, span, uses)| {
                uses.iter()
                    .any(|at| !span.contains(at) && !declared.contains(at))
            })
            .map(|&(index, ..)| index)
            .collect();
        ir.name_uses.used.extend(used);
        for (name, uses) in uses {
            if uses.iter().any(|at| !declared.contains(at)) {
                let files = ir.name_uses.files.entry(name.to_owned()).or_default();
                files.insert(self.file);
            }
        }
    }

    /// Collect the byte offsets where each name is used, and the names used through a path.
    fn collect_names<'s>(
        &'s self,
        node: TsNode<'_>,
        uses: &mut BTreeMap<&'s str, Vec<usize>>,
        qualified: &mut BTreeMap<String, BTreeSet<usize>>,
    ) {
        let parent = node.parent().map_or("", |p| p.kind());
        // Fields and keys declare names of their own unless they are read from a value.
        let is_name = match node.kind() {
            "property_identifier" | "private_property_identifier" => {
                matches!(
                    parent,
                    "member_expression"
                        | "method_definition"
                        | "field_definition"
                        | "public_field_definition"
                )
            }
            "field_identifier" => parent == "field_expression",
            kind => kind.ends_with("identifier") && node.child_count() == 0,
        };
        if is_name {
            let name = self.text(node);
            uses.entry(name).or_default().push(node.start_byte());
            let ends_path = match parent {
                "scoped_identifier" => node.next_named_sibling().is_none(),
                // Python's `module.name`; what Rust calls an attribute has no such field.
                "attribute" => {
                    node.parent()
                        .and_then(|p| p.child_by_field_name("attribute"))
                        == Some(node)
                }
                // The arguments of a Rust macro are tokens without structure.
                "token_tree" => {
                    let is_separator = |n: Option<TsNode<'_>>| n.is_some_and(|n| n.kind() == "::");
                    let next = node.next_sibling();
                    let has_type_arguments = next
                        .and_then(|separator| separator.next_sibling())
                        .is_some_and(|n| n.kind() == "<");
                    is_separator(node.prev_sibling()) && (!is_separator(next) || has_type_arguments)
                }
                _ => false,
            };
            if ends_path {
                qualified
                    .entry(name.to_owned())
                    .or_default()
                    .insert(self.file);
            }
        }
        for name in (self.syntax.names_in_string)(node, self.src) {
            uses.entry(name).or_default().push(node.start_byte());
            let path = self.text(node).strip_suffix(name);
            if path.is_some_and(|path| path.ends_with("::")) {
                qualified
                    .entry(name.to_owned())
                    .or_default()
                    .insert(self.file);
            }
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.collect_names(child, uses, qualified);
        }
    }

    fn integer(&self, node: TsNode<'_>) -> Option<u128> {
        (node.kind() == self.syntax.integer)
            .then(|| parse_int_literal(self.text(node)))
            .flatten()
    }

    /// Operands and operator of a binary expression.
    fn binary_parts<'t>(&self, node: TsNode<'t>) -> Option<(TsNode<'t>, &str, TsNode<'t>)> {
        if node.kind() != self.syntax.binary {
            return None;
        }
        Some((
            node.child_by_field_name("left")?,
            self.text(node.child_by_field_name("operator")?),
            node.child_by_field_name("right")?,
        ))
    }

    fn sum_or_difference(&self, node: TsNode<'_>) -> Option<u128> {
        let (left, operator, right) = self.binary_parts(node)?;
        let (left, right) = (self.integer(left)?, self.integer(right)?);
        match operator {
            "+" => left.checked_add(right),
            "-" => left.checked_sub(right),
            _ => None,
        }
    }

    /// Value of an expression made only of integer literals, parentheses and `+` `-` `*` `/`.
    fn constant_integer(&self, node: TsNode<'_>) -> Option<u128> {
        if node.kind() == "parenthesized_expression" {
            let mut cursor = node.walk();
            let mut inner = node.named_children(&mut cursor).filter(|n| !is_comment(*n));
            return self.constant_integer(inner.next()?);
        }
        let Some((left, operator, right)) = self.binary_parts(node) else {
            return self.integer(node);
        };
        let (left, right) = (self.constant_integer(left)?, self.constant_integer(right)?);
        match operator {
            "+" => left.checked_add(right),
            "-" => left.checked_sub(right),
            "*" => left.checked_mul(right),
            "//" => left.checked_div(right),
            "/" if self.syntax.truncating_division || left.checked_rem(right) == Some(0) => {
                left.checked_div(right)
            }
            _ => None,
        }
    }

    fn string_literal(&self, node: TsNode<'_>) -> Option<String> {
        if !self.syntax.strings.contains(&node.kind()) {
            return None;
        }
        let raw = self.text(node).trim();
        let unquoted = strip_string_delimiters(raw);
        let trimmed = unquoted.trim();
        if trimmed.chars().count() < 6 {
            return None;
        }
        Some(trimmed.to_owned())
    }

    fn import(&self, ir: &mut GraphIr, binding: Option<&str>, candidates: Vec<ImportCandidate>) {
        if !candidates.is_empty() {
            ir.pending_imports.push(PendingImport {
                importer_file: self.file,
                binding: binding.map(str::to_owned),
                candidates,
            });
        }
    }
}

/// Parse source text with `tree-sitter` and reject syntax errors instead of silently skipping.
pub fn parse_tree(language: Language, text: &str) -> Result<Tree, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&language)
        .map_err(|e| format!("failed to load grammar: {e}"))?;
    let tree = parser
        .parse(text, None)
        .ok_or_else(|| "parser returned no syntax tree".to_owned())?;
    if tree.root_node().has_error() {
        return Err("syntax error in source file".to_owned());
    }
    Ok(tree)
}

pub fn node_text<'a>(node: TsNode<'_>, src: &'a str) -> &'a str {
    node.utf8_text(src.as_bytes()).unwrap_or("")
}

pub fn file_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

pub fn is_test_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains("/__tests__/")
        || lower.ends_with("_test.rs")
        || lower.ends_with(".test.js")
        || lower.ends_with(".test.mjs")
        || lower.ends_with(".test.ts")
        || lower.ends_with(".test.tsx")
        || lower.ends_with(".spec.js")
        || lower.ends_with(".spec.ts")
        || lower.ends_with(".spec.tsx")
        || file_basename(&lower).starts_with("test_")
}

/// Parse an integer literal across Rust/JS/TS/Python formats (decimal, hex, octal, binary,
/// underscores, and Rust type suffixes like `5u32` or JS BigInt `5n`).
pub fn parse_int_literal(raw: &str) -> Option<u128> {
    let s = raw.trim().replace('_', "");
    let s = s.strip_suffix('n').unwrap_or(&s);
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        let digits = trim_rust_int_suffix(hex, true);
        return u128::from_str_radix(digits, 16).ok();
    }
    if let Some(bin) = s.strip_prefix("0b").or_else(|| s.strip_prefix("0B")) {
        let digits = trim_rust_int_suffix(bin, false);
        return u128::from_str_radix(digits, 2).ok();
    }
    if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O")) {
        let digits = trim_rust_int_suffix(oct, false);
        return u128::from_str_radix(digits, 8).ok();
    }
    let digits = trim_rust_int_suffix(s, false);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u128>().ok()
}

fn trim_rust_int_suffix(s: &str, hex: bool) -> &str {
    for suffix in [
        "u128", "i128", "usize", "isize", "u64", "i64", "u32", "i32", "u16", "i16", "u8", "i8",
    ] {
        if let Some(head) = s.strip_suffix(suffix) {
            return head;
        }
    }
    if hex {
        s
    } else {
        s.trim_end_matches(|c: char| !c.is_ascii_digit())
    }
}

fn record_calls(ir: &mut GraphIr, caller_node: usize, calls: BTreeSet<String>) {
    for callee_name in calls {
        ir.pending_calls.push(PendingCall {
            caller_node,
            callee_name,
        });
    }
}

fn record_literals(
    ir: &mut GraphIr,
    index: usize,
    integers: BTreeSet<u128>,
    strings: BTreeSet<String>,
) {
    for integer in integers {
        ir.features
            .code_magic_integers
            .entry(integer.to_string())
            .or_default()
            .push(index);
    }
    for string in strings {
        ir.features
            .code_strings
            .entry(string)
            .or_default()
            .push(index);
    }
}

fn default_layer(path: &str) -> Layer {
    if is_test_path(path) {
        Layer::Test
    } else {
        Layer::Impl
    }
}

fn is_comment(node: TsNode<'_>) -> bool {
    node.kind().contains("comment")
}

/// Whether `comment` follows code on its own line and so describes that code instead of the
/// next definition. An attribute is part of the definition below it.
fn is_trailing(comment: TsNode<'_>, syntax: &Syntax) -> bool {
    std::iter::successors(comment.prev_sibling(), TsNode::prev_sibling)
        .find(|n| !is_comment(*n))
        .is_some_and(|code| {
            !syntax.skipped.contains(&code.kind())
                && code.end_position().row == comment.start_position().row
        })
}

/// Collect comment text immediately above `node` (e.g., `// PR-AUTH-01` or `/// SP-01`),
/// looking past attributes and out of the statements that wrap the definition.
fn leading_comments(node: TsNode<'_>, src: &str, syntax: &Syntax) -> String {
    let mut parts = Vec::new();
    let mut level = node;
    loop {
        let mut sibling = level.prev_sibling();
        while let Some(prev) = sibling {
            if is_comment(prev) && !is_trailing(prev, syntax) {
                parts.push(node_text(prev, src));
            } else if !syntax.skipped.contains(&prev.kind()) {
                break;
            }
            sibling = prev.prev_sibling();
        }
        let Some(parent) = level.parent() else { break };
        let leaves_block = sibling.is_none() && syntax.blocks.contains(&parent.kind());
        if !(leaves_block || syntax.wrappers.contains(&parent.kind())) {
            break;
        }
        level = parent;
    }
    parts.reverse();
    parts.join("\n")
}

struct BodyFeatures {
    numbers: BTreeSet<u128>,
    magic_numbers: BTreeSet<u128>,
    strings: BTreeSet<String>,
    calls: BTreeSet<String>,
    branches: usize,
    max_nesting: usize,
    ast_nodes: usize,
    structure_hash: u64,
}

impl Default for BodyFeatures {
    fn default() -> Self {
        Self {
            numbers: BTreeSet::new(),
            magic_numbers: BTreeSet::new(),
            strings: BTreeSet::new(),
            calls: BTreeSet::new(),
            branches: 0,
            max_nesting: 0,
            ast_nodes: 0,
            structure_hash: 0xcbf2_9ce4_8422_2325,
        }
    }
}

impl BodyFeatures {
    fn mix_hash(&mut self, token: &str) {
        for b in token.bytes() {
            self.structure_hash ^= u64::from(b);
            self.structure_hash = self.structure_hash.wrapping_mul(0x0100_0000_01b3);
        }
        self.structure_hash ^= 0xff;
        self.structure_hash = self.structure_hash.wrapping_mul(0x0100_0000_01b3);
    }
}

fn is_trivial_integer(n: u128) -> bool {
    matches!(n, 0..=2)
}

fn normalized_token_kind(kind: &str) -> &str {
    match kind {
        "identifier"
        | "shorthand_property_identifier"
        | "property_identifier"
        | "field_identifier"
        | "type_identifier" => "$ID",
        "integer_literal" | "number" | "integer" | "float_literal" | "float" => "$NUM",
        "string_literal" | "raw_string_literal" | "string" | "template_string" => "$STR",
        other => other,
    }
}

/// Parts of a string literal, which depend on its text and quotes and not on its structure.
fn is_string_part(kind: &str) -> bool {
    matches!(
        kind,
        "string_start"
            | "string_content"
            | "string_fragment"
            | "string_end"
            | "escape_sequence"
            | "escape_interpolation"
            | "html_character_reference"
            | "\""
            | "'"
            | "`"
    )
}

fn strip_string_delimiters(raw: &str) -> &str {
    // Literal prefixes (Rust `r` / `b`, Python `f` / `rb`) and the hashes of raw strings.
    let quoted = raw
        .trim_start_matches(|c: char| c.is_ascii_alphabetic())
        .trim_matches('#');
    for delim in ["\"\"\"", "'''", "\"", "'", "`"] {
        if let Some(rest) = quoted.strip_prefix(delim)
            && let Some(inner) = rest.strip_suffix(delim)
        {
            return inner;
        }
    }
    raw
}

/// Whether an arm is an unconditional `_`, which like `else` and `default` adds no decision.
fn is_default_arm(arm: TsNode<'_>, src: &str) -> bool {
    let mut cursor = arm.walk();
    // Rust keeps the guard inside the pattern, Python next to it.
    arm.child_by_field_name("guard").is_none()
        && arm
            .named_children(&mut cursor)
            .find(|n| matches!(n.kind(), "match_pattern" | "case_pattern"))
            .is_some_and(|pattern| {
                // In Python, `case _, 1` and `case _,` match sequences.
                node_text(pattern, src) == "_"
                    && pattern.next_sibling().is_none_or(|next| next.kind() != ",")
            })
}

fn is_branch_node(node: TsNode<'_>, src: &str) -> bool {
    match node.kind() {
        "if_expression"
        | "if_statement"
        | "elif_clause"
        | "switch_case"
        | "for_expression"
        | "for_statement"
        | "for_in_statement"
        | "while_expression"
        | "while_statement"
        | "do_statement"
        | "loop_expression"
        | "conditional_expression"
        | "ternary_expression"
        | "catch_clause"
        | "except_clause" => true,
        "match_arm" | "case_clause" => !is_default_arm(node, src),
        "binary_expression" | "boolean_operator" => node
            .child_by_field_name("operator")
            .is_some_and(|op| matches!(node_text(op, src), "&&" | "||" | "and" | "or")),
        _ => false,
    }
}

fn is_nesting_node(kind: &str) -> bool {
    matches!(
        kind,
        "if_expression"
            | "if_statement"
            | "match_expression"
            | "match_statement"
            | "switch_statement"
            | "for_expression"
            | "for_statement"
            | "for_in_statement"
            | "while_expression"
            | "while_statement"
            | "do_statement"
            | "loop_expression"
            | "try_statement"
    )
}

fn count_parameters(node: TsNode<'_>, src: &str, syntax: &Syntax) -> usize {
    let params_node = node.child_by_field_name("parameters").or_else(|| {
        node.child_by_field_name("value")
            .and_then(|v| v.child_by_field_name("parameters"))
    });
    let Some(list) = params_node else {
        return 0;
    };
    let mut cursor = list.walk();
    list.named_children(&mut cursor)
        .filter(|n| {
            !is_comment(*n)
                && !matches!(
                    n.kind(),
                    "attribute_item" | "positional_separator" | "keyword_separator"
                )
                && !(syntax.is_receiver)(*n, src)
        })
        .count()
}
