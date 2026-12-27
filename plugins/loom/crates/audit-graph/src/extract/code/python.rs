//! Python source extractor powered by `tree-sitter-python`.

use crate::{
    extract::code::{
        CodeExtractor, FileContext, Function, Syntax, default_layer, is_comment, node_text,
        parse_tree,
    },
    ir::{GraphIr, ImportCandidate, Layer, Source},
    path,
};
use std::collections::BTreeSet;
use tree_sitter::Node as TsNode;

pub struct PythonExtractor;

const SYNTAX: Syntax = Syntax {
    integer: "integer",
    strings: &["string"],
    binary: "binary_operator",
    wrappers: &["decorated_definition", "assignment", "expression_statement"],
    skipped: &[],
    blocks: &["block"],
    is_definition: |node, _| matches!(node.kind(), "function_definition" | "class_definition"),
    callee,
    is_public: is_python_public,
    truncating_division: false,
    is_receiver: is_python_receiver,
    names_in_string: |_, _| Vec::new(),
};

/// Whether `parameter` is the leading `self` / `cls`, annotated or not.
fn is_python_receiver(parameter: TsNode<'_>, src: &str) -> bool {
    let name = match parameter.kind() {
        "typed_parameter" => parameter.named_child(0),
        _ => Some(parameter),
    };
    std::iter::successors(parameter.prev_named_sibling(), TsNode::prev_named_sibling)
        .all(is_comment)
        && name.is_some_and(|name| matches!(node_text(name, src), "self" | "cls"))
}

fn is_python_public(node: TsNode<'_>, src: &str) -> bool {
    let name = node
        .child_by_field_name("name")
        .or_else(|| node.child_by_field_name("left"));
    let Some(name_node) = name else {
        return false;
    };
    let name = node_text(name_node, src);
    // Dunder methods (`__init__`, `__repr__`) are protocol entrypoints; `_private` is internal.
    (name.starts_with("__") && name.ends_with("__")) || !name.starts_with('_')
}

impl CodeExtractor for PythonExtractor {
    fn extensions(&self) -> &'static [&'static str] {
        &[".py"]
    }

    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        let tree = parse_tree(tree_sitter_python::LANGUAGE.into(), &source.text)?;
        let context = FileContext {
            file,
            src: &source.text,
            syntax: &SYNTAX,
            exported: BTreeSet::new(),
        };
        let importer = path::normalize(&source.path);
        walk_python(
            tree.root_node(),
            &context,
            &importer,
            default_layer(&source.path),
            ir,
        );
        context.record_name_uses(ir, tree.root_node());
        Ok(())
    }
}

fn walk_python(
    node: TsNode<'_>,
    context: &FileContext<'_>,
    importer: &str,
    layer: Layer,
    ir: &mut GraphIr,
) {
    match node.kind() {
        "function_definition" => {
            if let (Some(name), Some(body)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("body"),
            ) {
                let name = context.text(name);
                let layer = if name.starts_with("test_") {
                    Layer::Test
                } else {
                    layer
                };
                context.define_function(ir, node, body, name, layer, Function::Named);
            }
        }
        "class_definition" => {
            if let Some(name) = node.child_by_field_name("name") {
                context.define_type(ir, node, context.text(name), layer);
            }
        }
        "assignment" => {
            if let Some(name) = node.child_by_field_name("left")
                && name.kind() == "identifier"
                && let Some(value) = node.child_by_field_name("right")
                && is_module_level(node)
            {
                context.define_constant(ir, node, Some(value), context.text(name), layer);
            }
        }
        "import_statement" => {
            let mut cursor = node.walk();
            for name in node.children_by_field_name("name", &mut cursor) {
                let module = dotted(name, context.src);
                let binding = alias(name, context.src).unwrap_or(module[0]);
                let candidates = import_roots(importer)
                    .iter()
                    .flat_map(|dir| module_files(dir, &module, &[]))
                    .collect();
                context.import(ir, Some(binding), candidates);
            }
        }
        "import_from_statement" => record_from_import(node, context, importer, ir),
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_python(child, context, importer, layer, ir);
    }
}

/// Whether an assignment, possibly chained as in `A = B = 1`, is a statement of the module.
fn is_module_level(assignment: TsNode<'_>) -> bool {
    std::iter::successors(assignment.parent(), TsNode::parent)
        .find(|n| n.kind() != "assignment")
        .and_then(|statement| statement.parent())
        .is_some_and(|scope| scope.kind() == "module")
}

/// Directories an absolute import may start from: each one above the importer, then its `src`.
fn import_roots(importer: &str) -> Vec<String> {
    path::directories(importer)
        .flat_map(|dir| [dir.to_owned(), path::join(dir, "src")])
        .collect()
}

fn alias<'a>(name: TsNode<'_>, src: &'a str) -> Option<&'a str> {
    name.child_by_field_name("alias")
        .map(|alias| node_text(alias, src))
}

/// Segments of a dotted name, ignoring an `as` alias.
fn dotted<'a>(node: TsNode<'_>, src: &'a str) -> Vec<&'a str> {
    let name = node.child_by_field_name("name").unwrap_or(node);
    node_text(name, src).split('.').map(str::trim).collect()
}

fn module_files(dir: &str, module: &[&str], names: &[&str]) -> Vec<ImportCandidate> {
    let base = path::join(dir, &module.join("/"));
    let package = path::join(&base, "__init__.py");
    let files = if module.is_empty() {
        vec![package]
    } else {
        vec![format!("{base}.py"), package]
    };
    files
        .into_iter()
        .map(|file| ImportCandidate::new(file, names))
        .collect()
}

fn record_from_import(
    node: TsNode<'_>,
    context: &FileContext<'_>,
    importer: &str,
    ir: &mut GraphIr,
) {
    let Some(module_name) = node.child_by_field_name("module_name") else {
        return;
    };
    let text: String = context
        .text(module_name)
        .split_whitespace()
        .collect::<String>();
    let absolute = text.trim_start_matches('.');
    let dots = text.len() - absolute.len();
    let module: Vec<&str> = absolute.split('.').filter(|s| !s.is_empty()).collect();
    let bases: Vec<String> = if dots == 0 {
        import_roots(importer)
    } else {
        let mut parents = path::directories(importer);
        parents
            .nth(dots - 1)
            .map(str::to_owned)
            .into_iter()
            .collect()
    };

    let mut cursor = node.walk();
    let names: Vec<_> = node.children_by_field_name("name", &mut cursor).collect();
    if names.is_empty() {
        let files = |dir: &String| module_files(dir, &module, &[]);
        context.import(ir, None, bases.iter().flat_map(files).collect());
    }
    for name in names {
        let binding = alias(name, context.src);
        let name = dotted(name, context.src);
        // `from m import n` takes `n` defined or re-exported by `m`, then the submodule `m.n`.
        // Without either, all of `m` stands for the name.
        let submodule = [module.as_slice(), &name].concat();
        let files = |dir: &String| {
            let whole = module_files(dir, &module, &name);
            let named = whole.iter().cloned().map(|candidate| ImportCandidate {
                requires_name: true,
                ..candidate
            });
            let mut files: Vec<_> = named.collect();
            files.extend(module_files(dir, &submodule, &[]));
            files.extend(whole);
            files
        };
        let candidates = bases.iter().flat_map(files).collect();
        context.import(ir, Some(binding.unwrap_or(name[0])), candidates);
    }
}

fn callee(node: TsNode<'_>, src: &str) -> Option<String> {
    if node.kind() != "call" {
        return None;
    }
    let function = node.child_by_field_name("function")?;
    let name = match function.kind() {
        "identifier" => function,
        "attribute" => function.child_by_field_name("attribute")?,
        _ => return None,
    };
    Some(node_text(name, src).to_owned())
}
