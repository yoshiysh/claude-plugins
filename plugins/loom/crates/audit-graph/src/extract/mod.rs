//! Extractors that parse raw source snapshots into the language-agnostic `GraphIr`.
//!
//! Boundary with `crates/prd-graph`:
//! - `prd-graph` receives pre-parsed document facts from `draft/scripts/doc-checks.mjs`
//!   and computes revision impact / static checks for `draft`.
//! - `audit-graph::extract` parses standalone snapshots directly into `GraphIr` without
//!   requiring a `draft` ledger, while keeping Markdown fence detection in `ledger`'s
//!   `fenceMask` (passed in `Source::fenced`).

pub mod code;
pub mod markdown;

use crate::ir::{GraphIr, Source};
use std::collections::BTreeSet;

/// Whether some extractor handles `path`.
fn is_supported(path: &str) -> bool {
    path.ends_with(".md") || code::for_path(path).is_some()
}

/// Remove the sources no extractor handles from `sources` and return their paths.
pub fn take_unsupported(sources: &mut Vec<Source>) -> Vec<String> {
    let (supported, unsupported) = std::mem::take(sources)
        .into_iter()
        .partition(|source| is_supported(&source.path));
    *sources = supported;
    let unsupported: Vec<Source> = unsupported;
    unsupported.into_iter().map(|source| source.path).collect()
}

fn extract_one(
    file: usize,
    source: &Source,
    headed: &BTreeSet<String>,
    ir: &mut GraphIr,
) -> Result<(), String> {
    if source.path.ends_with(".md") {
        markdown::extract(file, source, headed, ir).map_err(|e| format!("{}: {e}", source.path))
    } else if let Some(extractor) = code::for_path(&source.path) {
        extractor
            .extract(file, source, ir)
            .map_err(|e| format!("{}: {e}", source.path))
    } else {
        let supported: Vec<_> = code::EXTRACTORS
            .iter()
            .flat_map(|extractor| extractor.extensions())
            .copied()
            .collect();
        Err(format!(
            "unsupported file extension (supported: .md, {}): {}",
            supported.join(", "),
            source.path
        ))
    }
}

/// Extract a list of target snapshots into a single `GraphIr`.
/// `headed` is the `markdown::heading_items` of every snapshot being compared, so that a line
/// reads the same way in each of them.
pub fn extract_targets(targets: Vec<Source>, headed: &BTreeSet<String>) -> Result<GraphIr, String> {
    let mut ir = GraphIr::default();
    for (file, source) in targets.into_iter().enumerate() {
        extract_one(file, &source, headed, &mut ir)?;
        ir.files.push(source.path);
    }
    Ok(ir)
}

/// Extract previous snapshots (markdown or supported code files) into a `GraphIr` for drift comparison.
pub fn extract_previous(
    previous: Vec<Source>,
    headed: &BTreeSet<String>,
) -> Result<GraphIr, String> {
    let mut ir = GraphIr::default();
    for (file, source) in previous.into_iter().enumerate() {
        extract_one(file, &source, headed, &mut ir)?;
        ir.files.push(source.path);
    }
    Ok(ir)
}
