//! JavaScript and TypeScript extractors powered by `tree-sitter-javascript` and `tree-sitter-typescript`.

use crate::{
    extract::code::{
        CodeExtractor, file_basename, is_test_path, leading_comments, node_text, parse_int_literal,
        parse_tree, push_symbol, record_doc_refs,
    },
    ir::{GraphIr, Layer, NodeKind, PendingCall, PendingImport, Source},
};
use std::collections::BTreeSet;
use tree_sitter::{Language, Node as TsNode};

pub struct JavaScriptExtractor;
pub struct TypeScriptExtractor;
pub struct TsxExtractor;

impl CodeExtractor for JavaScriptExtractor {
    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String> {
        extract_js_ts(tree_sitter_javascript::LANGUAGE.into(), file, source, ir)
    }
}

impl CodeExtractor for TypeScriptExtractor {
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
    let basename = file_basename(&source.path);
    let default_layer = if is_test_path(&source.path) {
        Layer::Test
    } else {
        Layer::Impl
    };
    walk_js_ts(
        tree.root_node(),
        &source.text,
        file,
        basename,
        default_layer,
        ir,
    );
    Ok(())
}

fn strip_quotes(s: &str) -> &str {
    s.trim().trim_matches(|c| c == '\'' || c == '"' || c == '`')
}

fn record_js_function(
    node: TsNode<'_>,
    body_node: TsNode<'_>,
    name: String,
    layer: Layer,
    src: &str,
    file: usize,
    ir: &mut GraphIr,
) {
    let start = node.start_position().row + 1;
    let end = node.end_position().row + 1;
    let body = node_text(node, src).to_owned();
    let comments = leading_comments(node, src);
    let idx = push_symbol(
        ir,
        file,
        "",
        start,
        end,
        name,
        NodeKind::Symbol,
        layer,
        body.clone(),
    );
    record_doc_refs(ir, idx, &comments);
    record_doc_refs(ir, idx, &body);

    let mut numbers = BTreeSet::new();
    let mut calls = BTreeSet::new();
    collect_js_body(body_node, src, &mut numbers, &mut calls);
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

fn walk_js_ts(
    node: TsNode<'_>,
    src: &str,
    file: usize,
    basename: &str,
    layer: Layer,
    ir: &mut GraphIr,
) {
    match node.kind() {
        "function_declaration" | "method_definition" => {
            if let (Some(name_node), Some(body_node)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("body"),
            ) {
                let name = node_text(name_node, src).to_owned();
                record_js_function(node, body_node, name, layer, src, file, ir);
            }
        }
        "variable_declarator" => {
            if let (Some(name_node), Some(val_node)) = (
                node.child_by_field_name("name"),
                node.child_by_field_name("value"),
            ) {
                let name = node_text(name_node, src).to_owned();
                if matches!(val_node.kind(), "arrow_function" | "function_expression") {
                    if let Some(body_node) = val_node.child_by_field_name("body") {
                        record_js_function(node, body_node, name, layer, src, file, ir);
                    }
                } else if node
                    .parent()
                    .and_then(|p| p.parent())
                    .is_some_and(|gp| matches!(gp.kind(), "program" | "export_statement"))
                {
                    let idx = push_symbol(
                        ir,
                        file,
                        basename,
                        node.start_position().row + 1,
                        node.end_position().row + 1,
                        name,
                        NodeKind::ConstDef,
                        layer,
                        node_text(node, src).to_owned(),
                    );
                    record_doc_refs(ir, idx, &leading_comments(node, src));
                    record_doc_refs(ir, idx, node_text(node, src));
                }
            }
        }
        "class_declaration" | "interface_declaration" | "type_alias_declaration" => {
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
        "import_statement" => {
            if let Some(source_node) = node.child_by_field_name("source") {
                let spec = strip_quotes(node_text(source_node, src)).to_owned();
                if !spec.is_empty() {
                    ir.pending_imports.push(PendingImport {
                        importer_file: file,
                        raw_specifier: spec,
                    });
                }
            }
        }
        "call_expression" => {
            if let (Some(func), Some(args)) = (
                node.child_by_field_name("function"),
                node.child_by_field_name("arguments"),
            ) {
                let callee = node_text(func, src);
                if matches!(callee, "test" | "it") {
                    let mut cursor = args.walk();
                    let named: Vec<_> = args.named_children(&mut cursor).collect();
                    if named.len() >= 2
                        && matches!(named[1].kind(), "arrow_function" | "function_expression")
                        && let Some(body_node) = named[1].child_by_field_name("body")
                    {
                        let title = strip_quotes(node_text(named[0], src)).to_owned();
                        record_js_function(
                            node,
                            body_node,
                            if title.is_empty() {
                                callee.to_owned()
                            } else {
                                title
                            },
                            Layer::Test,
                            src,
                            file,
                            ir,
                        );
                        return;
                    }
                }
            }
        }
        _ => {}
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_js_ts(child, src, file, basename, layer, ir);
    }
}

fn collect_js_body(
    node: TsNode<'_>,
    src: &str,
    numbers: &mut BTreeSet<String>,
    calls: &mut BTreeSet<String>,
) {
    match node.kind() {
        "function_declaration" | "function_expression" | "arrow_function" | "class_declaration" => {
            return;
        }
        "number" => {
            if let Some(v) = parse_int_literal(node_text(node, src)) {
                numbers.insert(v.to_string());
            }
        }
        "binary_expression" => {
            if let (Some(left), Some(op), Some(right)) = (
                node.child_by_field_name("left"),
                node.child_by_field_name("operator"),
                node.child_by_field_name("right"),
            ) && left.kind() == "number"
                && right.kind() == "number"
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
            if let Some(func) = node.child_by_field_name("function") {
                let name = match func.kind() {
                    "identifier" => Some(node_text(func, src).to_owned()),
                    "member_expression" => func
                        .child_by_field_name("property")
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
        collect_js_body(child, src, numbers, calls);
    }
}
