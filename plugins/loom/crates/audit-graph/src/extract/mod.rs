//! Extractors that parse raw source snapshots into the language-agnostic `GraphIr`.
//!
//! Boundary with `crates/prd-graph`:
//! - `prd-graph` receives pre-parsed document facts from `draft/scripts/doc-checks.mjs`
//!   and computes revision impact for `draft`.
//! - `audit-graph::extract` parses standalone snapshots directly into `GraphIr` without
//!   requiring a `draft` ledger, while keeping Markdown fence detection in `ledger`'s
//!   `fenceMask` (passed in `Source::fenced`).

pub mod markdown;
pub mod rust;

use crate::ir::{GraphIr, Source};
use std::collections::BTreeSet;

/// Extract a list of target snapshots into a single `GraphIr`.
/// `headed` is the `markdown::heading_items` of every snapshot being compared, so that a line
/// reads the same way in each of them.
pub fn extract_targets(targets: Vec<Source>, headed: &BTreeSet<String>) -> Result<GraphIr, String> {
    let mut ir = GraphIr::default();
    for (file, source) in targets.into_iter().enumerate() {
        if source.path.ends_with(".rs") {
            rust::extract(file, &source, &mut ir).map_err(|e| format!("{}: {e}", source.path))?;
        } else if source.path.ends_with(".md") {
            markdown::extract(file, &source, headed, &mut ir)
                .map_err(|e| format!("{}: {e}", source.path))?;
        } else {
            return Err(format!("expected .md or .rs: {}", source.path));
        }
        ir.files.push(source.path);
    }
    Ok(ir)
}

/// Extract previous markdown snapshots into a `GraphIr` for drift comparison.
pub fn extract_previous(
    previous: Vec<Source>,
    headed: &BTreeSet<String>,
) -> Result<GraphIr, String> {
    let mut ir = GraphIr::default();
    for (file, source) in previous.into_iter().enumerate() {
        if !source.path.ends_with(".md") {
            return Err(format!("expected .md: {}", source.path));
        }
        markdown::extract(file, &source, headed, &mut ir)
            .map_err(|e| format!("{}: {e}", source.path))?;
        ir.files.push(source.path);
    }
    Ok(ir)
}
