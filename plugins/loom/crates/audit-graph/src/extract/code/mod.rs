//! Pluggable `tree-sitter`-based multi-language code extractors.
//!
//! Adding a new language only requires implementing `CodeExtractor` in a new submodule
//! and registering its extensions in `for_path` / `SUPPORTED_EXTENSIONS`.

pub mod js_ts;
pub mod python;
pub mod rust;

use crate::ir::{GraphIr, Layer, Node, NodeKind, PendingDocRef, Source};
use std::collections::BTreeSet;
use tree_sitter::{Language, Node as TsNode, Parser, Tree};

/// File extensions supported by the built-in code extractors.
pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    ".rs", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".py",
];

/// Trait implemented by each language-specific code extractor.
pub trait CodeExtractor {
    fn extract(&self, file: usize, source: &Source, ir: &mut GraphIr) -> Result<(), String>;
}

/// Look up the extractor matching a file path's extension.
pub fn for_path(path: &str) -> Option<&'static dyn CodeExtractor> {
    if path.ends_with(".rs") {
        Some(&rust::RustExtractor)
    } else if path.ends_with(".tsx") {
        Some(&js_ts::TsxExtractor)
    } else if path.ends_with(".ts") || path.ends_with(".mts") || path.ends_with(".cts") {
        Some(&js_ts::TypeScriptExtractor)
    } else if path.ends_with(".js")
        || path.ends_with(".mjs")
        || path.ends_with(".cjs")
        || path.ends_with(".jsx")
    {
        Some(&js_ts::JavaScriptExtractor)
    } else if path.ends_with(".py") {
        Some(&python::PythonExtractor)
    } else {
        None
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

/// Extract `PR-*` / `SP-*` item IDs referenced in source/comment text.
pub fn extract_doc_ids(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for word in text
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
        .filter(|w| !w.is_empty())
    {
        if is_doc_item_id(word) {
            out.insert(word.to_owned());
        }
    }
    out
}

fn is_doc_item_id(s: &str) -> bool {
    let Some((kind, tail)) = s.split_once('-') else {
        return false;
    };
    let (area, num) = tail.split_once('-').unwrap_or_else(|| {
        tail.split_at(
            tail.find(|c: char| c.is_ascii_digit())
                .unwrap_or(tail.len()),
        )
    });
    matches!(kind, "PR" | "SP")
        && area.starts_with(|c: char| c.is_ascii_uppercase())
        && area
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
        && !num.is_empty()
        && num.bytes().all(|b| b.is_ascii_digit())
}

/// Record doc ID references found in `text` (such as a function body or leading comments)
/// targeting `code_node`.
pub fn record_doc_refs(ir: &mut GraphIr, code_node: usize, text: &str) {
    for doc_id in extract_doc_ids(text) {
        ir.pending_doc_refs
            .push(PendingDocRef { doc_id, code_node });
    }
}

/// Helper to push a code symbol node with a per-file occurrence index.
#[allow(clippy::too_many_arguments)]
pub fn push_symbol(
    ir: &mut GraphIr,
    file: usize,
    _basename: &str,
    start: usize,
    end: usize,
    name: String,
    kind: NodeKind,
    layer: Layer,
    body: String,
) -> usize {
    let occurrence = ir
        .nodes
        .iter()
        .filter(|n| n.file == file && n.kind == kind && n.name == name)
        .count();
    ir.push_node(Node {
        file,
        start,
        end,
        name,
        kind,
        layer,
        occurrence,
        body: Some(body),
    })
}

/// Collect preceding comment text immediately above `node` (e.g., `// PR-AUTH-01` or `/// SP-01`).
pub fn leading_comments(node: TsNode<'_>, src: &str) -> String {
    let mut parts = Vec::new();
    let mut cur = node.prev_sibling();
    while let Some(prev) = cur {
        if prev.kind().contains("comment") {
            parts.push(node_text(prev, src));
            cur = prev.prev_sibling();
        } else {
            break;
        }
    }
    parts.reverse();
    parts.join("\n")
}
