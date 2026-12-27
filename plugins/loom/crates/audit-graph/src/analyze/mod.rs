//! Deterministic analyzers operating on `GraphIr`.
//! Edges and pairs emitted here are leads for a reader, never audit verdicts.

use crate::ir::{GraphIr, Layer, NodeKind};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

const MAX_COMPARISONS: usize = 1_000_000;
const MAX_CANDIDATES: usize = 10_000;

/// Public location record in `candidates_only` output.
#[derive(Debug, Serialize)]
pub struct Site {
    pub file: usize,
    pub start: usize,
    pub end: usize,
    pub name: String,
}

/// Output payload for `audit-cli.mjs candidates`.
#[derive(Debug, Serialize)]
pub struct Scan {
    pub mode: &'static str,
    pub files: Vec<String>,
    pub indexed: usize,
    pub ignored_common_grams: usize,
    pub ignored_common_integers: usize,
    pub sites: BTreeMap<usize, Site>,
    pub pairs: BTreeSet<(&'static str, usize, usize)>,
    pub unresolved: Vec<String>,
}

fn too_common(shared: usize, total: usize) -> bool {
    shared > (total / 2).clamp(4, 32)
}

/// Compute candidate pairs (`prd`, `dry`, `trace`, `changed_pr_unchanged_sp`) and unresolved IDs.
pub fn candidates(mut current: GraphIr, previous: &GraphIr) -> Result<Scan, String> {
    let unresolved = current.resolve_refs();
    let mut pairs = BTreeSet::new();
    let mut remaining = MAX_COMPARISONS;
    let mut link = |kind, a, b| {
        remaining = remaining
            .checked_sub(1)
            .ok_or("too many comparisons: narrow --target")?;
        pairs.insert((kind, a, b));
        if pairs.len() > MAX_CANDIDATES {
            return Err("too many candidates: narrow --target");
        }
        Ok(())
    };

    // Repeated boilerplate joins almost every requirement. Disclose skipped
    // features and retain all explicit links regardless of their frequency.
    let requirements = current
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::DocItem && n.layer == Layer::Prd)
        .count();
    let mut ignored_common_grams = 0;
    for group in current.features.doc_grams.values() {
        if too_common(group.len(), requirements) {
            ignored_common_grams += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                if current.nodes[a].file != current.nodes[b].file {
                    link("prd", a, b)?;
                }
            }
        }
    }

    let functions = current
        .nodes
        .iter()
        .filter(|n| n.kind == NodeKind::Symbol)
        .count();
    let mut ignored_common_integers = 0;
    for group in current.features.code_integers.values() {
        if too_common(group.len(), functions) {
            ignored_common_integers += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                link("dry", a, b)?;
            }
        }
    }

    // Deduplicate across edge kinds (e.g., both table link and inline ref between the same pair).
    let trace_pairs: BTreeSet<(usize, usize)> = current
        .edges
        .iter()
        .map(|edge| (edge.from, edge.to))
        .collect();
    for (a, b) in trace_pairs {
        let req_name = &current.nodes[a].name;
        let spec_name = &current.nodes[b].name;
        let stale = previous
            .body_of(req_name)
            .is_some_and(|old_text| Some(old_text) != current.nodes[a].body.as_deref())
            && previous.body_of(spec_name) == current.nodes[b].body.as_deref();
        link(
            if stale {
                "changed_pr_unchanged_sp"
            } else {
                "trace"
            },
            a,
            b,
        )?;
    }

    let used: BTreeSet<_> = pairs.iter().flat_map(|&(_, a, b)| [a, b]).collect();
    let indexed = current.nodes.len();
    let sites = current
        .nodes
        .into_iter()
        .enumerate()
        .filter(|(i, _)| used.contains(i))
        .map(|(i, n)| {
            (
                i,
                Site {
                    file: n.file,
                    start: n.start,
                    end: n.end,
                    name: n.name,
                },
            )
        })
        .collect();

    Ok(Scan {
        mode: "candidates_only",
        files: current.files,
        indexed,
        ignored_common_grams,
        ignored_common_integers,
        sites,
        pairs,
        unresolved: unresolved.into_iter().collect(),
    })
}
