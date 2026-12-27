//! Rust source extractor powered by `tree-sitter-rust`.

use crate::{
    extract::code::{
        CodeExtractor, FileContext, Function, Syntax, default_layer, is_comment, node_text,
        parse_tree,
    },
    ir::{GraphIr, ImportCandidate, Layer, NodeKind, Source},
    path,
};
use std::collections::BTreeSet;
use tree_sitter::Node as TsNode;

pub struct RustExtractor;

const SYNTAX: Syntax = Syntax {
    integer: "integer_literal",
    strings: &["string_literal", "raw_string_literal"],
    binary: "binary_expression",
    wrappers: &[],
    skipped: &["attribute_item"],
    blocks: &[],
    is_definition: |node, _| {
        matches!(
            node.kind(),
            "function_item"
                | "struct_item"
                | "enum_item"
                | "trait_item"
                | "impl_item"
                | "const_item"
                | "static_item"
                | "mod_item"
        )
    },
    callee,
    is_public: is_rust_public,
    truncating_division: true,
    is_receiver: |parameter, _| {
        parameter.kind() == "self_parameter"
            || parameter
                .child_by_field_name("pattern")
                .is_some_and(|pattern| pattern.kind() == "self")
    },
    names_in_string,
};

/// Names in a string passed to a macro or an attribute: captured by a format string
/// (`"{LIMIT:WIDTH$}"`), or given to an attribute as a path (`#[serde(default = "limit")]`).
fn names_in_string<'s>(node: TsNode<'_>, src: &'s str) -> Vec<&'s str> {
    if node.kind() != "string_content" {
        return Vec::new();
    }
    let mut ancestors = std::iter::successors(node.parent(), TsNode::parent).skip(1);
    if ancestors.next().is_none_or(|n| n.kind() != "token_tree") {
        return Vec::new();
    }
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let text = node_text(node, src);
    if text.chars().all(|c| is_word(c) || c == ':') && ancestors.any(|n| n.kind() == "attribute") {
        return text.rsplit(':').take(1).collect();
    }
    let mut names = Vec::new();
    let mut rest = text;
    while let Some((_, after)) = rest.split_once('{') {
        // `{{` is a literal brace.
        if let Some(after) = after.strip_prefix('{') {
            rest = after;
            continue;
        }
        let (field, after) = after.split_once('}').unwrap_or((after, ""));
        rest = after;
        let (name, spec) = field.split_once(':').unwrap_or((field, ""));
        names.push(name);
        // In the format spec, a name followed by `$` gives the width or the precision, which may
        // follow the flag `0`.
        names.extend(spec.rsplit('$').skip(1).map(|before| {
            let count = before.rsplit(|c| !is_word(c)).next().unwrap_or_default();
            count.trim_start_matches(|c: char| c.is_ascii_digit())
        }));
    }
    names.retain(|name| !name.is_empty());
    names
}

fn is_rust_public(node: TsNode<'_>, _src: &str) -> bool {
    let mut cursor = node.walk();
    if node
        .children(&mut cursor)
        .any(|c| c.kind() == "visibility_modifier")
    {
        return true;
    }
    // Methods inside `impl Trait for Type` implement a trait contract and are called dynamically.
    let mut cur = node.parent();
    while let Some(p) = cur {
        if p.kind() == "impl_item" && p.child_by_field_name("trait").is_some() {
            return true;
        }
        if p.kind() == "trait_item" {
            return true;
        }
        cur = p.parent();
    }
    false
}

impl CodeExtractor for RustExtractor {
    fn extensions(&self) -> &'static [&'static str] {
        &[".rs"]
    }

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        let tree = parse_tree(tree_sitter_rust::LANGUAGE.into(), &source.text)?;
        let context = FileContext {
            file,
            src: &source.text,
            syntax: &SYNTAX,
            exported: BTreeSet::new(),
        };
        let importer = path::normalize(&source.path);
        let (krate, module) = Crate::locate(&importer);
        let mut deferred = Vec::new();
        walk_rust(
            tree.root_node(),
            &context,
            &Location {
                file: &importer,
                krate,
            },
            &module,
            default_layer(&source.path),
            ir,
            &mut deferred,
        );
        // Push non-function symbols (types/consts) after functions so existing function indices
        // stay stable for `candidates_only` compatibility.
        for (node, name, kind, layer) in deferred {
            let name = context.text(name);
            if kind == NodeKind::ConstDef {
                let value = node.child_by_field_name("value");
                context.define_constant(ir, node, value, name, layer);
            } else {
                context.define_type(ir, node, name, layer);
            }
        }
        context.record_name_uses(ir, tree.root_node());
        Ok(())
    }
}

/// File being extracted and the crate it belongs to.
struct Location<'a> {
    file: &'a str,
    krate: Crate,
}

/// Where the modules of a crate live, judged from paths alone.
struct Crate {
    dir: String,
    roots: Vec<String>,
}

impl Crate {
    /// Locate the crate of the normalized path `file` and the module path of `file` in it.
    ///
    /// A crate starts at the innermost `src` directory, except that each entry of `src/bin` is a
    /// crate. A file outside `src` (tests, examples) is a crate root itself.
    fn locate(file: &str) -> (Self, Vec<String>) {
        let root = |dir: &str| {
            let krate = Self {
                dir: dir.to_owned(),
                roots: vec![file.to_owned()],
            };
            (krate, Vec::new())
        };
        let own_dir = path::directory(file);
        let Some(src) = path::directories(file).find(|d| d.rsplit('/').next() == Some("src"))
        else {
            return root(own_dir);
        };
        let relative = file[src.len() + 1..].trim_end_matches(".rs");
        let mut module: Vec<String> = relative.split('/').map(str::to_owned).collect();
        let mut dir = src.to_owned();
        let mut roots = &["lib.rs", "main.rs"][..];
        if module[0] == "bin" && module.len() > 1 {
            if module.len() == 2 {
                return root(own_dir);
            }
            dir = path::join(src, &format!("bin/{}", module[1]));
            roots = &["main.rs"];
            module.drain(..2);
        }
        if matches!(module.as_slice(), [only] if only == "lib" || only == "main") {
            return root(own_dir);
        }
        if module.last().is_some_and(|name| name == "mod") {
            module.pop();
        }
        let roots = roots.iter().map(|name| path::join(&dir, name)).collect();
        (Self { dir, roots }, module)
    }

    fn module_files(&self, module: &[String]) -> Vec<String> {
        if module.is_empty() {
            return self.roots.clone();
        }
        let base = path::join(&self.dir, &module.join("/"));
        vec![format!("{base}.rs"), format!("{base}/mod.rs")]
    }

    /// Files that may define `item`, trying the longest module path first.
    fn item_files(&self, item: &[String]) -> Vec<ImportCandidate> {
        (0..=item.len())
            .rev()
            .flat_map(|length| {
                let (module, names) = item.split_at(length);
                // Only the last segment is known to be an item: without the file of a submodule,
                // an outer one must not stand in for it.
                let certain = names.is_empty() || (names.len() == 1 && !module.is_empty());
                let names: Vec<&str> = names.iter().map(String::as_str).collect();
                self.module_files(module)
                    .into_iter()
                    .map(move |file| ImportCandidate {
                        requires_name: !certain,
                        ..ImportCandidate::new(file, &names)
                    })
            })
            .collect()
    }
}

/// Whether an attribute above `node` compiles it only for tests: `#[test]` or another test
/// macro, also by path as in `#[tokio::test]`, or a `#[cfg(...)]` naming `test` outside `not(...)`.
fn has_test_attr(node: TsNode<'_>, src: &str) -> bool {
    std::iter::successors(node.prev_sibling(), TsNode::prev_sibling)
        .take_while(|n| n.kind() == "attribute_item" || is_comment(*n))
        .filter_map(|n| n.named_child(0).filter(|a| a.kind() == "attribute"))
        .any(|attribute| {
            let name = attribute.named_child(0).map_or("", |n| node_text(n, src));
            let last = name.rsplit("::").next().map_or("", str::trim);
            matches!(last, "test" | "rstest" | "test_case")
                || name == "cfg"
                    && attribute
                        .child_by_field_name("arguments")
                        .is_some_and(|arguments| names_test(arguments, src))
        })
}

fn names_test(tokens: TsNode<'_>, src: &str) -> bool {
    let mut cursor = tokens.walk();
    let mut negated = false;
    for token in tokens.named_children(&mut cursor) {
        let text = node_text(token, src);
        match token.kind() {
            "identifier" if text == "test" => return true,
            "token_tree" if !negated && names_test(token, src) => return true,
            _ => {}
        }
        negated = token.kind() == "identifier" && text == "not";
    }
    false
}

/// `module` is the path of the module enclosing `node`, including inline ones.
fn walk_rust<'t>(
    node: TsNode<'t>,
    context: &FileContext<'_>,
    location: &Location<'_>,
    module: &[String],
    layer: Layer,
    ir: &mut GraphIr,
    deferred: &mut Vec<(TsNode<'t>, TsNode<'t>, NodeKind, Layer)>,
) {
    let mut layer = layer;
    let mut inner = module.to_vec();
    let name = node.child_by_field_name("name");
    let body = node.child_by_field_name("body");

    match (node.kind(), name) {
        ("function_item", Some(name)) => {
            if let Some(body) = body {
                let layer = if has_test_attr(node, context.src) {
                    Layer::Test
                } else {
                    layer
                };
                let name = context.text(name);
                context.define_function(ir, node, body, name, layer, Function::Named);
            }
        }
        ("struct_item" | "enum_item" | "trait_item", Some(name)) => {
            deferred.push((node, name, NodeKind::TypeDef, layer));
        }
        // Unlike an alias, an associated type cannot be imported.
        ("type_item", Some(name)) if module_scope(node) == node.parent() => {
            deferred.push((node, name, NodeKind::TypeDef, layer));
        }
        ("const_item" | "static_item", Some(name)) => {
            deferred.push((node, name, NodeKind::ConstDef, layer));
        }
        ("mod_item", Some(name)) => {
            inner.push(context.text(name).to_owned());
            if body.is_none() {
                let files = location.krate.module_files(&inner).into_iter();
                let candidates = files.map(|file| ImportCandidate::new(file, &[]));
                context.import(ir, None, candidates.collect());
            } else if has_test_attr(node, context.src) {
                layer = Layer::Test;
            }
        }
        ("use_declaration", _) => {
            if let Some(argument) = node.child_by_field_name("argument") {
                let mut paths = Vec::new();
                use_paths(argument, context.src, &[], &mut paths);
                for (used, binding) in paths {
                    let candidates = match local_item(&used, node, module, context.src) {
                        Local::Item(item) => location.krate.item_files(&item),
                        Local::OtherCrate => other_crate_files(location.file, &used),
                        Local::Nowhere => continue,
                    };
                    context.import(ir, binding.as_deref(), candidates);
                }
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_rust(child, context, location, &inner, layer, ir, deferred);
    }
}

/// Expand a use tree into one path per imported item with the name it binds; a glob yields the
/// path it is taken from.
fn use_paths(
    node: TsNode<'_>,
    src: &str,
    prefix: &[String],
    out: &mut Vec<(Vec<String>, Option<String>)>,
) {
    let with_path = |node: Option<TsNode<'_>>| {
        let mut path = prefix.to_vec();
        if let Some(node) = node {
            let segments = node_text(node, src).split("::");
            path.extend(segments.map(|segment| segment.trim().to_owned()));
        }
        path
    };
    match node.kind() {
        "use_list" => {
            let mut cursor = node.walk();
            for item in node.named_children(&mut cursor).filter(|n| !is_comment(*n)) {
                use_paths(item, src, prefix, out);
            }
        }
        "scoped_use_list" => {
            if let Some(list) = node.child_by_field_name("list") {
                let prefix = with_path(node.child_by_field_name("path"));
                use_paths(list, src, &prefix, out);
            }
        }
        "use_as_clause" => {
            let alias = node.child_by_field_name("alias");
            let binding = alias
                .map(|alias| node_text(alias, src))
                .filter(|a| *a != "_");
            let path = with_path(node.child_by_field_name("path"));
            out.push((path, binding.map(str::to_owned)));
        }
        "use_wildcard" => out.push((with_path(node.named_child(0)), None)),
        _ => {
            let path = with_path(Some(node));
            let binding = path.iter().rfind(|segment| *segment != "self").cloned();
            out.push((path, binding));
        }
    }
}

/// Where a used path leads.
enum Local {
    /// Path from the root of the same crate.
    Item(Vec<String>),
    OtherCrate,
    /// Above the crate root as judged from the path.
    Nowhere,
}

/// Resolve a path used in `module`.
fn local_item(used: &[String], declaration: TsNode<'_>, module: &[String], src: &str) -> Local {
    let Some((first, rest)) = used.split_first() else {
        return Local::Nowhere;
    };
    let mut item = match first.as_str() {
        "crate" => Vec::new(),
        "self" | "super" => module.to_vec(),
        name if declares_module(declaration, name, src) => {
            let mut item = module.to_vec();
            item.push(name.to_owned());
            item
        }
        _ => return Local::OtherCrate,
    };
    let above = std::iter::once(first).filter(|first| *first == "super");
    for segment in above.chain(rest) {
        match segment.as_str() {
            "self" => {}
            "super" => {
                if item.pop().is_none() {
                    return Local::Nowhere;
                }
            }
            name => item.push(name.to_owned()),
        }
    }
    Local::Item(item)
}

/// Files of a library crate that may define `used`. The crate is taken to live in a directory of
/// its own name, next to one of the directories containing `importer`.
fn other_crate_files(importer: &str, used: &[String]) -> Vec<ImportCandidate> {
    // `::name` starts with an empty segment.
    let mut segments = used.iter().skip_while(|segment| segment.is_empty());
    let Some(name) = segments.next() else {
        return Vec::new();
    };
    let item: Vec<String> = segments.filter(|s| *s != "self").cloned().collect();
    let mut names = vec![name.clone(), name.replace('_', "-")];
    names.dedup();
    path::directories(importer)
        .flat_map(|parent| names.iter().map(move |name| path::join(parent, name)))
        .flat_map(|package| {
            let dir = path::join(&package, "src");
            let roots = vec![path::join(&dir, "lib.rs")];
            Crate { dir, roots }.item_files(&item)
        })
        .collect()
}

/// Node holding the items of the module that contains `node`.
fn module_scope(node: TsNode<'_>) -> Option<TsNode<'_>> {
    std::iter::successors(node.parent(), TsNode::parent).find(|n| {
        n.kind() == "source_file" || n.parent().is_some_and(|owner| owner.kind() == "mod_item")
    })
}

/// Whether the module containing `node` declares a submodule called `name`.
fn declares_module(node: TsNode<'_>, name: &str, src: &str) -> bool {
    module_scope(node).is_some_and(|scope| {
        let mut cursor = scope.walk();
        scope.named_children(&mut cursor).any(|item| {
            item.kind() == "mod_item"
                && item
                    .child_by_field_name("name")
                    .is_some_and(|n| node_text(n, src) == name)
        })
    })
}

fn callee(node: TsNode<'_>, src: &str) -> Option<String> {
    if node.kind() != "call_expression" {
        return None;
    }
    let function = node.child_by_field_name("function")?;
    let name = match function.kind() {
        "identifier" => function,
        "scoped_identifier" => function.child_by_field_name("name")?,
        "field_expression" => function.child_by_field_name("field")?,
        _ => return None,
    };
    Some(node_text(name, src).to_owned())
}
