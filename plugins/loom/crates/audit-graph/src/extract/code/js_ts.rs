//! JavaScript and TypeScript extractors powered by `tree-sitter-javascript` and `tree-sitter-typescript`.

use crate::{
    extract::code::{
        CodeExtractor, FileContext, Function, Syntax, default_layer, node_text, parse_tree,
    },
    ir::{GraphIr, ImportCandidate, Layer, Source},
    path,
};
use tree_sitter::{Language, Node as TsNode};

pub struct JavaScriptExtractor;
pub struct TypeScriptExtractor;
pub struct TsxExtractor;

const JS_EXTENSIONS: &[&str] = &[".js", ".mjs", ".cjs", ".jsx"];
const TS_EXTENSIONS: &[&str] = &[".ts", ".mts", ".cts"];
const TSX_EXTENSIONS: &[&str] = &[".tsx"];

/// TypeScript sources that an import specifier may name by their compiled extension.
const COMPILED: &[(&str, &[&str])] = &[
    (".js", &[".ts", ".tsx"]),
    (".mjs", &[".mts"]),
    (".cjs", &[".cts"]),
    (".jsx", &[".tsx"]),
];

const SYNTAX: Syntax = Syntax {
    integer: "number",
    strings: &["string", "template_string"],
    binary: "binary_expression",
    wrappers: &[
        "lexical_declaration",
        "variable_declaration",
        "export_statement",
        "ambient_declaration",
        "expression_statement",
    ],
    skipped: &["decorator"],
    blocks: &[],
    is_definition: |node, src| {
        type_name(node).is_some()
            || function_parts(node).is_some()
            || test_parts(node, src).is_some()
    },
    callee,
    is_public: is_js_ts_public,
};

fn is_js_ts_public(node: TsNode<'_>, _src: &str) -> bool {
    let mut cur = Some(node);
    while let Some(n) = cur {
        if n.kind() == "export_statement" {
            return true;
        }
        cur = n.parent();
    }
    false
}

impl CodeExtractor for JavaScriptExtractor {
    fn extensions(&self) -> &'static [&'static str] {
        JS_EXTENSIONS
    }

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        extract_js_ts(tree_sitter_javascript::LANGUAGE.into(), file, source, ir)
    }
}

impl CodeExtractor for TypeScriptExtractor {
    fn extensions(&self) -> &'static [&'static str] {
        TS_EXTENSIONS
    }

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        extract_js_ts(
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            file,
            source,
            ir,
        )
    }
}

impl CodeExtractor for TsxExtractor {
    fn extensions(&self) -> &'static [&'static str] {
        TSX_EXTENSIONS
    }

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        extract_js_ts(
            tree_sitter_typescript::LANGUAGE_TSX.into(),
            file,
            source,
            ir,
        )
    }
}

fn extract_js_ts(
    language: Language,
    file: usize,
    source: &Source,
    ir: &mut GraphIr,
) -> Result<(), String> {
    let tree = parse_tree(language, &source.text)?;
    let context = FileContext {
        file,
        src: &source.text,
        syntax: &SYNTAX,
    };
    walk_js_ts(
        tree.root_node(),
        &context,
        path::directory(&source.path),
        default_layer(&source.path),
        ir,
    );
    Ok(())
}

fn strip_quotes(s: &str) -> &str {
    s.trim().trim_matches(|c| c == '\'' || c == '"' || c == '`')
}

fn is_function_value(node: TsNode<'_>) -> bool {
    matches!(
        node.kind(),
        "arrow_function" | "function_expression" | "generator_function"
    )
}

/// Name and body of a function with a name of its own, including one held by a variable or a
/// class field.
fn function_parts(node: TsNode<'_>) -> Option<(TsNode<'_>, TsNode<'_>)> {
    let name = node
        .child_by_field_name("name")
        .or_else(|| node.child_by_field_name("property"))?;
    let function = match node.kind() {
        "function_declaration" | "generator_function_declaration" | "method_definition" => node,
        "variable_declarator" | "field_definition" | "public_field_definition" => node
            .child_by_field_name("value")
            .filter(|value| is_function_value(*value))?,
        _ => return None,
    };
    Some((name, function.child_by_field_name("body")?))
}

/// Title and callback body of a `test(...)` / `it(...)` call.
fn test_parts<'t>(node: TsNode<'t>, src: &str) -> Option<(TsNode<'t>, TsNode<'t>)> {
    if node.kind() != "call_expression"
        || !matches!(
            node_text(node.child_by_field_name("function")?, src),
            "test" | "it"
        )
    {
        return None;
    }
    let arguments = node.child_by_field_name("arguments")?;
    let callback = arguments
        .named_child(1)
        .filter(|callback| is_function_value(*callback))?;
    Some((
        arguments.named_child(0)?,
        callback.child_by_field_name("body")?,
    ))
}

fn type_name(node: TsNode<'_>) -> Option<TsNode<'_>> {
    matches!(
        node.kind(),
        "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
    )
    .then(|| node.child_by_field_name("name"))
    .flatten()
}

fn is_top_level(declarator: TsNode<'_>) -> bool {
    declarator
        .parent()
        .and_then(|declaration| declaration.parent())
        .is_some_and(|scope| matches!(scope.kind(), "program" | "export_statement"))
}

fn walk_js_ts(
    node: TsNode<'_>,
    context: &FileContext<'_>,
    dir: &str,
    layer: Layer,
    ir: &mut GraphIr,
) {
    if let Some((title, body)) = test_parts(node, context.src) {
        let title = match strip_quotes(context.text(title)) {
            "" => "test",
            title => title,
        };
        context.define_function(ir, node, body, title, Layer::Test, Function::Titled);
        return;
    }
    if let Some((name, body)) = function_parts(node) {
        let name = context.text(name);
        context.define_function(ir, node, body, name, layer, Function::Named);
    } else if let Some(name) = type_name(node) {
        context.define_type(ir, node, context.text(name), layer);
    } else if node.kind() == "variable_declarator"
        && let Some(value) = node.child_by_field_name("value")
        && is_top_level(node)
        && let Some(name) = node.child_by_field_name("name")
    {
        context.define_constant(ir, node, Some(value), context.text(name), layer);
    } else if node.kind() == "import_statement" {
        record_import(node, context, dir, ir);
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_js_ts(child, context, dir, layer, ir);
    }
}

/// Files a relative specifier may name, in the order they are preferred. Other specifiers name
/// packages or aliases, which the snapshot cannot resolve.
fn specifier_files(dir: &str, specifier: &str) -> Vec<String> {
    if !(matches!(specifier, "." | "..")
        || specifier.starts_with("./")
        || specifier.starts_with("../"))
    {
        return Vec::new();
    }
    let base = path::join(dir, specifier);
    let mut files = vec![base.clone()];
    for (compiled, sources) in COMPILED {
        if let Some(stem) = base.strip_suffix(compiled) {
            files.extend(sources.iter().map(|ext| format!("{stem}{ext}")));
        }
    }
    let extensions = || {
        [TS_EXTENSIONS, TSX_EXTENSIONS, JS_EXTENSIONS]
            .into_iter()
            .flatten()
    };
    files.extend(extensions().map(|ext| format!("{base}{ext}")));
    files.extend(extensions().map(|ext| path::join(&base, &format!("index{ext}"))));
    files
}

fn record_import(node: TsNode<'_>, context: &FileContext<'_>, dir: &str, ir: &mut GraphIr) {
    let Some(source) = node.child_by_field_name("source") else {
        return;
    };
    let files = specifier_files(dir, strip_quotes(context.text(source)));
    let import = |ir: &mut GraphIr, binding: Option<&str>, names: &[&str]| {
        let candidates = files.iter().map(|f| ImportCandidate::new(f.clone(), names));
        context.import(ir, binding, candidates.collect());
    };

    let mut cursor = node.walk();
    let clause = node
        .named_children(&mut cursor)
        .find(|n| n.kind() == "import_clause");
    let Some(clause) = clause else {
        return import(ir, None, &[]);
    };
    let mut cursor = clause.walk();
    for part in clause.named_children(&mut cursor) {
        match part.kind() {
            "identifier" => import(ir, Some(context.text(part)), &[]),
            "namespace_import" => {
                let binding = part.named_child(0).map(|name| context.text(name));
                import(ir, binding, &[]);
            }
            "named_imports" => {
                let mut cursor = part.walk();
                for specifier in part.named_children(&mut cursor) {
                    if let Some(name) = specifier.child_by_field_name("name") {
                        let binding = specifier.child_by_field_name("alias").unwrap_or(name);
                        import(ir, Some(context.text(binding)), &[context.text(name)]);
                    }
                }
            }
            _ => {}
        }
    }
}

fn callee(node: TsNode<'_>, src: &str) -> Option<String> {
    if node.kind() != "call_expression" {
        return None;
    }
    let function = node.child_by_field_name("function")?;
    let name = match function.kind() {
        "identifier" => function,
        "member_expression" => function.child_by_field_name("property")?,
        _ => return None,
    };
    Some(node_text(name, src).to_owned())
}
