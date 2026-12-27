//! Rust source extractor powered by `tree-sitter-rust`.

use crate::{
    extract::code::{
        CodeExtractor, file_basename, is_test_path, leading_comments, node_text, parse_int_literal,
        parse_tree, push_symbol, record_doc_refs,
    },
    ir::{GraphIr, Layer, NodeKind, PendingCall, PendingImport, Source},
};
use std::collections::BTreeSet;
use tree_sitter::Node as TsNode;

pub struct RustExtractor;

struct DeferredSymbol {
    start: usize,
    end: usize,
    name: String,
    kind: NodeKind,
    layer: Layer,
    body: String,
    comments: String,
}

impl CodeExtractor for RustExtractor {
    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        let tree = parse_tree(tree_sitter_rust::LANGUAGE.into(), &source.text)?;
        let basename = file_basename(&source.path);
        let default_layer = if is_test_path(&source.path) {
            Layer::Test
        } else {
            Layer::Impl
        };
        let mut deferred = Vec::new();
        walk_rust(
            tree.root_node(),
            &source.text,
            file,
            basename,
            default_layer,
            ir,
            &mut deferred,
        );
        // Push non-function symbols (types/consts) after functions so existing function indices
        // stay stable for `candidates_only` compatibility.
        for sym in deferred {
            let idx = push_symbol(
                ir,
                file,
                basename,
                sym.start,
                sym.end,
                sym.name,
                sym.kind,
                sym.layer,
                sym.body.clone(),
            );
            record_doc_refs(ir, idx, &sym.comments);
            record_doc_refs(ir, idx, &sym.body);
        }
        Ok(())
    }
}

fn has_test_attr(node: TsNode<'_>, src: &str) -> bool {
    let mut cur = node.prev_sibling();
    while let Some(prev) = cur {
        if prev.kind() == "attribute_item" {
            let txt = node_text(prev, src);
            if txt.contains("test") {
                return true;
            }
            cur = prev.prev_sibling();
        } else if prev.kind().contains("comment") {
            cur = prev.prev_sibling();
        } else {
            break;
        }
    }
    false
}

fn walk_rust(
    node: TsNode<'_>,
    src: &str,
    file: usize,
    basename: &str,
    layer: Layer,
    ir: &mut GraphIr,
    deferred: &mut Vec<DeferredSymbol>,
) {
    let mut effective_layer = layer;
    if node.kind() == "mod_item" && has_test_attr(node, src) {
        effective_layer = Layer::Test;
    }

    match node.kind() {
        "function_item" => {
            if let (Some(name_node), Some(body_node)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("body"),
            ) {
                let name = node_text(name_node, src).to_owned();
                let fn_layer = if has_test_attr(node, src) {
                    Layer::Test
                } else {
                    effective_layer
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
                collect_rust_body(body_node, src, &mut numbers, &mut calls);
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
        "struct_item" | "enum_item" | "trait_item" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                deferred.push(DeferredSymbol {
                    start: node.start_position().row + 1,
                    end: node.end_position().row + 1,
                    name: node_text(name_node, src).to_owned(),
                    kind: NodeKind::TypeDef,
                    layer: effective_layer,
                    body: node_text(node, src).to_owned(),
                    comments: leading_comments(node, src),
                });
            }
        }
        "const_item" | "static_item" => {
            if let Some(name_node) = node.child_by_field_name("name") {
                deferred.push(DeferredSymbol {
                    start: node.start_position().row + 1,
                    end: node.end_position().row + 1,
                    name: node_text(name_node, src).to_owned(),
                    kind: NodeKind::ConstDef,
                    layer: effective_layer,
                    body: node_text(node, src).to_owned(),
                    comments: leading_comments(node, src),
                });
            }
        }
        "use_declaration" => {
            let raw = node_text(node, src).trim().to_owned();
            if !raw.is_empty() {
                ir.pending_imports.push(PendingImport {
                    importer_file: file,
                    raw_specifier: raw,
                });
            }
        }
        "mod_item" => {
            if node.child_by_field_name("body").is_none()
                && let Some(name_node) = node.child_by_field_name("name")
            {
                ir.pending_imports.push(PendingImport {
                    importer_file: file,
                    raw_specifier: node_text(name_node, src).to_owned(),
                });
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_rust(child, src, file, basename, effective_layer, ir, deferred);
    }
}

fn collect_rust_body(
    node: TsNode<'_>,
    src: &str,
    numbers: &mut BTreeSet<String>,
    calls: &mut BTreeSet<String>,
) {
    match node.kind() {
        // Nested items have their own definitions.
        "function_item" | "struct_item" | "enum_item" | "trait_item" | "impl_item"
        | "const_item" | "static_item" | "mod_item" => return,
        "integer_literal" => {
            if let Some(v) = parse_int_literal(node_text(node, src)) {
                numbers.insert(v.to_string());
            }
        }
        "binary_expression" => {
            if let (Some(left), Some(op), Some(right)) = (
                node.child_by_field_name("left"),
                node.child_by_field_name("operator"),
                node.child_by_field_name("right"),
            ) && left.kind() == "integer_literal"
                && right.kind() == "integer_literal"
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
        "call_expression" => {
            if let Some(func) = node.child_by_field_name("function")
                && let Some(name) = callee_name_rust(func, src)
            {
                calls.insert(name);
            }
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_rust_body(child, src, numbers, calls);
    }
}

fn callee_name_rust(func: TsNode<'_>, src: &str) -> Option<String> {
    match func.kind() {
        "identifier" => Some(node_text(func, src).to_owned()),
        "scoped_identifier" => func
            .child_by_field_name("name")
            .map(|n| node_text(n, src).to_owned()),
        "field_expression" => func
            .child_by_field_name("field")
            .map(|n| node_text(n, src).to_owned()),
        _ => None,
    }
}
