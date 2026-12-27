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
use std::collections::BTreeSet;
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
}

/// One file being extracted.
struct FileContext<'a> {
    file: usize,
    src: &'a str,
    syntax: &'static Syntax,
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
            is_public: (self.syntax.is_public)(node, self.src),
            body: Some(self.text(node).to_owned()),
        }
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
        self.record_doc_refs(ir, index, node);
        let mut collected = BodyFeatures::default();
        if let Some(value) = value {
            self.collect_body(value, Function::Named, 0, &mut collected);
        }
        record_calls(ir, index, collected.calls);
        for number in collected.magic_numbers {
            ir.features
                .code_magic_integers
                .entry(number.to_string())
                .or_default()
                .push(index);
        }
        for s in collected.strings {
            ir.features.code_strings.entry(s).or_default().push(index);
        }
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
        let params = count_parameters(node, self.src);
        let index = match function {
            Function::Named => ir.push_node(symbol),
            Function::Titled => ir.push_uncallable_node(symbol),
        };
        self.record_doc_refs(ir, index, node);

        let mut collected = BodyFeatures::default();
        self.collect_body(body, function, 0, &mut collected);
        for number in collected.numbers {
            ir.features
                .code_integers
                .entry(number.to_string())
                .or_default()
                .push(index);
        }
        for number in collected.magic_numbers {
            ir.features
                .code_magic_integers
                .entry(number.to_string())
                .or_default()
                .push(index);
        }
        for s in collected.strings {
            ir.features.code_strings.entry(s).or_default().push(index);
        }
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

    fn collect_body(
        &self,
        node: TsNode<'_>,
        function: Function,
        depth: usize,
        out: &mut BodyFeatures,
    ) {
        if function == Function::Named && (self.syntax.is_definition)(node, self.src) {
            return;
        }
        let kind = node.kind();
        if !is_comment(node) {
            out.ast_nodes += 1;
            out.mix_hash(normalized_token_kind(kind));
        }
        if let Some(n) = self.integer(node) {
            out.numbers.insert(n);
            if !is_trivial_integer(n) {
                out.magic_numbers.insert(n);
            }
        }
        if let Some(n) = self.sum_or_difference(node) {
            out.numbers.insert(n);
            if !is_trivial_integer(n) {
                out.magic_numbers.insert(n);
            }
        }
        if let Some(n) = self.product_or_quotient(node)
            && !is_trivial_integer(n)
        {
            out.magic_numbers.insert(n);
        }
        if let Some(s) = self.string_literal(node) {
            out.strings.insert(s);
        }
        out.calls.extend((self.syntax.callee)(node, self.src));

        if is_branch_node(node, self.src) {
            out.branches += 1;
        }
        let next_depth = if is_nesting_node(kind) {
            let d = depth + 1;
            if d > out.max_nesting {
                out.max_nesting = d;
            }
            d
        } else {
            depth
        };

        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.collect_body(child, function, next_depth, out);
        }
    }

    fn integer(&self, node: TsNode<'_>) -> Option<u128> {
        (node.kind() == self.syntax.integer)
            .then(|| parse_int_literal(self.text(node)))
            .flatten()
    }

    fn sum_or_difference(&self, node: TsNode<'_>) -> Option<u128> {
        if node.kind() != self.syntax.binary {
            return None;
        }
        let left = self.integer(node.child_by_field_name("left")?)?;
        let right = self.integer(node.child_by_field_name("right")?)?;
        match self.text(node.child_by_field_name("operator")?) {
            "+" => left.checked_add(right),
            "-" => left.checked_sub(right),
            _ => None,
        }
    }

    fn product_or_quotient(&self, node: TsNode<'_>) -> Option<u128> {
        if node.kind() != self.syntax.binary {
            return None;
        }
        let left = self.integer(node.child_by_field_name("left")?)?;
        let right = self.integer(node.child_by_field_name("right")?)?;
        match self.text(node.child_by_field_name("operator")?) {
            "*" => left.checked_mul(right),
            "/" | "//" if right != 0 => left.checked_div(right),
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

fn strip_string_delimiters(raw: &str) -> &str {
    // Handle Rust raw strings (`r#"..."#`) and Python triple-quoted strings (`"""..."""`).
    if let Some(rest) = raw.strip_prefix("r#")
        && let Some(inner) = rest.strip_suffix('#')
    {
        return strip_string_delimiters(inner.trim_matches('#'));
    }
    for delim in ["\"\"\"", "'''", "\"", "'", "`"] {
        if let Some(rest) = raw.strip_prefix(delim)
            && let Some(inner) = rest.strip_suffix(delim)
        {
            return inner;
        }
    }
    raw
}

fn is_branch_node(node: TsNode<'_>, src: &str) -> bool {
    match node.kind() {
        "if_expression"
        | "if_statement"
        | "elif_clause"
        | "match_arm"
        | "switch_case"
        | "for_expression"
        | "for_statement"
        | "for_in_statement"
        | "while_expression"
        | "while_statement"
        | "loop_expression"
        | "conditional_expression"
        | "ternary_expression"
        | "catch_clause"
        | "except_clause" => true,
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
            | "switch_statement"
            | "for_expression"
            | "for_statement"
            | "for_in_statement"
            | "while_expression"
            | "while_statement"
            | "loop_expression"
            | "try_statement"
    )
}

fn count_parameters(node: TsNode<'_>, src: &str) -> usize {
    let params_node = node.child_by_field_name("parameters").or_else(|| {
        node.child_by_field_name("value")
            .and_then(|v| v.child_by_field_name("parameters"))
    });
    let Some(list) = params_node else {
        return 0;
    };
    let mut count = 0;
    let mut cursor = list.walk();
    for child in list.named_children(&mut cursor) {
        if is_comment(child) {
            continue;
        }
        let kind = child.kind();
        if kind == "self_parameter" {
            continue;
        }
        let text = node_text(child, src).trim();
        if matches!(text, "self" | "cls" | "&self" | "&mut self" | "mut self") {
            continue;
        }
        count += 1;
    }
    count
}
