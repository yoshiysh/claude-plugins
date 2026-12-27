//! Python source extractor powered by `tree-sitter-python`.

use crate::{
    extract::code::{
        CodeExtractor, file_basename, is_test_path, leading_comments, node_text, parse_int_literal,
        parse_tree, push_symbol, record_doc_refs,
    },
    ir::{GraphIr, Layer, NodeKind, PendingCall, PendingImport, Source},
};
use std::collections::BTreeSet;
use tree_sitter::Node as TsNode;

pub struct PythonExtractor;

impl CodeExtractor for PythonExtractor {
    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        let tree = parse_tree(tree_sitter_python::LANGUAGE.into(), &source.text)?;
        let basename = file_basename(&source.path);
        let default_layer = if is_test_path(&source.path) {
            Layer::Test
        } else {
            Layer::Impl
        };
        walk_python(
            tree.root_node(),
            &source.text,
            file,
            basename,
            default_layer,
            ir,
        );
        Ok(())
    }
}

fn walk_python(
    node: TsNode<'_>,
    src: &str,
    file: usize,
    basename: &str,
    layer: Layer,
    ir: &mut GraphIr,
) {
    match node.kind() {
        "function_definition" => {
            if let (Some(name_node), Some(body_node)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("body"),
            ) {
                let name = node_text(name_node, src).to_owned();
                let fn_layer = if name.starts_with("test_") {
                    Layer::Test
                } else {
                    layer
                };
                let start = node.start_position().row + 1;
                let end = node.end_position().row + 1;
                let body = node_text(node, src).to_owned();
                let comments = leading_comments(node, src);
                let idx = push_symbol(
                    ir,
                    file,
                    basename,
                    start,
                    end,
                    name,
                    NodeKind::Symbol,
                    fn_layer,
                    body.clone(),
                );
                record_doc_refs(ir, idx, &comments);
                record_doc_refs(ir, idx, &body);

                let mut numbers = BTreeSet::new();
                let mut calls = BTreeSet::new();
                collect_python_body(body_node, src, &mut numbers, &mut calls);
                for n in numbers {
                    ir.features.code_integers.entry(n).or_default().push(idx);
                }
                for callee in calls {
                    ir.pending_calls.push(PendingCall {
                        caller_node: idx,
                        callee_name: callee,
                    });
                }
            }
        }
        "class_definition" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                let idx = push_symbol(
                    ir,
                    file,
                    basename,
                    node.start_position().row + 1,
                    node.end_position().row + 1,
                    node_text(name_node, src).to_owned(),
                    NodeKind::TypeDef,
                    layer,
                    node_text(node, src).to_owned(),
                );
                record_doc_refs(ir, idx, &leading_comments(node, src));
                record_doc_refs(ir, idx, node_text(node, src));
            }
        }
        "import_statement" | "import_from_statement" => {
            let raw = node_text(node, src).trim().to_owned();
            if !raw.is_empty() {
                ir.pending_imports.push(PendingImport {
                    importer_file: file,
                    raw_specifier: raw,
                });
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_python(child, src, file, basename, layer, ir);
    }
}

fn collect_python_body(
    node: TsNode<'_>,
    src: &str,
    numbers: &mut BTreeSet<String>,
    calls: &mut BTreeSet<String>,
) {
    match node.kind() {
        "function_definition" | "class_definition" => return,
        "integer" => {
            if let Some(v) = parse_int_literal(node_text(node, src)) {
                numbers.insert(v.to_string());
            }
        }
        "binary_operator" => {
            if let (Some(left), Some(op), Some(right)) = (
                node.child_by_field_name("left"),
                node.child_by_field_name("operator"),
                node.child_by_field_name("right"),
            ) && left.kind() == "integer"
                && right.kind() == "integer"
                && let (Some(a), Some(b)) = (
                    parse_int_literal(node_text(left, src)),
                    parse_int_literal(node_text(right, src)),
                )
            {
                let value = match node_text(op, src) {
                    "+" => a.checked_add(b),
                    "-" => a.checked_sub(b),
                    _ => None,
                };
                if let Some(v) = value {
                    numbers.insert(v.to_string());
                }
            }
        }
        "call" => {
            if let Some(func) = node.child_by_field_name("function") {
                let name = match func.kind() {
                    "identifier" => Some(node_text(func, src).to_owned()),
                    "attribute" => func
                        .child_by_field_name("attribute")
                        .map(|n| node_text(n, src).to_owned()),
                    _ => None,
                };
                if let Some(n) = name {
                    calls.insert(n);
                }
            }
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_python_body(child, src, numbers, calls);
    }
}
