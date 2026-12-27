//! Language- and format-agnostic intermediate representation (IR) for `audit-graph`.
//!
//! Extractors (`extract::*`) populate `GraphIr` from source snapshots, and analyzers
//! (`analyze::*`) compute deterministic structural findings and comparison leads on top of it.

use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};

/// Snapshot input fed on stdin by `audit-cli.mjs`.
#[derive(Debug, Deserialize)]
pub struct Input {
    pub targets: Vec<Source>,
    pub previous: Vec<Source>,
}

/// Single source file snapshot.
#[derive(Debug, Deserialize)]
pub struct Source {
    pub path: String,
    pub text: String,
    pub fenced: Option<Vec<bool>>,
}

/// Logical layer in Loom's artifact hierarchy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Layer {
    Prd,
    Spec,
    Doc,
    Impl,
}

/// Kind of a graph node independent of source language or document syntax.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum NodeKind {
    DocItem,
    DocSection,
    Symbol,
}

/// A unit of text or code indexed into the unified graph.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    pub file: usize,
    pub start: usize,
    pub end: usize,
    pub name: String,
    pub kind: NodeKind,
    pub layer: Layer,
    /// Stable key used to match the same node across `previous` and `targets` snapshots
    /// (`PR-*`/`SP-*` ID for `DocItem`, `<file_basename>#<heading>` for `DocSection`).
    pub version_key: Option<String>,
    /// Item or section text with traceability-table rows blanked and trailing whitespace trimmed
    /// (`None` for code symbols); compared across versions to detect drift.
    pub body: Option<String>,
}

/// Kind of directed relation between two nodes (or a node and a named target).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EdgeKind {
    ExplicitRef,
    TableLink,
    MarkdownLink,
}

/// Resolved edge between two node indices in `GraphIr::nodes`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Edge {
    pub kind: EdgeKind,
    pub from: usize,
    pub to: usize,
}

/// Unresolved markdown link recorded during extraction before all files are indexed.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingLink {
    pub from_node: usize,
    pub from_file: usize,
    pub raw_target: String,
}

/// Inverted feature indices used for similarity / conflict / DRY candidate generation.
#[derive(Debug, Default)]
pub struct FeatureIndex {
    /// 4-char window occurrences for requirement items (`PR-*`).
    pub doc_grams: BTreeMap<[char; 4], Vec<usize>>,
    /// 4-char window occurrences across all document nodes (`DocItem` + `DocSection`).
    pub all_doc_grams: BTreeMap<[char; 4], Vec<usize>>,
    /// Backtick-quoted identifier occurrences across document nodes.
    pub doc_identifiers: BTreeMap<String, Vec<usize>>,
    /// Numeric quantities (`unit -> value -> node indices`) extracted from document nodes.
    pub doc_quantities: BTreeMap<usize, BTreeMap<String, BTreeSet<String>>>,
    /// Integer literal (and simple sum/diff) occurrences for code functions.
    pub code_integers: BTreeMap<String, Vec<usize>>,
}

/// Unified graph IR built from one snapshot set (`targets` or `previous`).
#[derive(Debug, Default)]
pub struct GraphIr {
    pub files: Vec<String>,
    pub nodes: Vec<Node>,
    pub definitions: BTreeMap<String, usize>,
    /// Lookup from `version_key` to node index for cross-version drift matching.
    pub version_keys: BTreeMap<String, usize>,
    /// File-level first node index (`file_idx -> node_idx`) for file-level markdown links.
    pub file_entry_nodes: BTreeMap<usize, usize>,
    /// Per-file heading anchors (`(file_idx, slug_or_heading) -> node_idx`).
    pub section_anchors: BTreeMap<(usize, String), usize>,
    /// Keyed by `(from_id, to_id)` so the pair count matches deduplicated references
    /// even when the same pair appears in both inline text and traceability tables.
    pub pending_refs: BTreeMap<(String, String), BTreeSet<EdgeKind>>,
    /// Pending markdown links `[label](path#anchor)` to resolve once all files are loaded.
    pub pending_links: Vec<PendingLink>,
    pub edges: BTreeSet<Edge>,
    pub features: FeatureIndex,
}

impl GraphIr {
    /// Add a node and return its index.
    pub fn push_node(&mut self, node: Node) -> usize {
        let index = self.nodes.len();
        if let Some(key) = &node.version_key {
            self.version_keys.entry(key.clone()).or_insert(index);
        }
        self.nodes.push(node);
        index
    }

    /// Record a pending named reference between `from_id` and `to_id`.
    pub fn insert_ref(&mut self, kind: EdgeKind, from_id: String, to_id: String) {
        self.pending_refs
            .entry((from_id, to_id))
            .or_default()
            .insert(kind);
    }

    /// Resolve `pending_refs` against `definitions`, adding deduplicated edges to
    /// `edges` and returning the unresolved IDs.
    pub fn resolve_refs(&mut self) -> BTreeSet<String> {
        let mut unresolved = BTreeSet::new();
        for ((from_id, to_id), kinds) in &self.pending_refs {
            for id in [from_id, to_id] {
                if !self.definitions.contains_key(id) {
                    unresolved.insert(id.to_owned());
                }
            }
            if let (Some(&from), Some(&to)) =
                (self.definitions.get(from_id), self.definitions.get(to_id))
            {
                for &kind in kinds {
                    self.edges.insert(Edge { kind, from, to });
                }
            }
        }
        unresolved
    }

    /// Look up the body stored on a node matched by `version_key`.
    pub fn body_by_version_key(&self, key: &str) -> Option<&str> {
        let &idx = self.version_keys.get(key)?;
        self.nodes[idx].body.as_deref()
    }
}
