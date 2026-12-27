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
    /// For `DocSection`, 0-based occurrence of `name` among the file's headings that are neither
    /// items nor inside one, counting those too empty to index; otherwise 0.
    /// Together with the file it identifies the same section in another snapshot.
    pub occurrence: usize,
    /// Text of the node's own lines with traceability-table rows blanked and trailing whitespace
    /// trimmed (`None` for code symbols); compared across versions to detect drift.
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

/// Downstream end of a named reference: another item, or a section, which has no unique name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum RefTarget {
    Id(String),
    Node(usize),
}

/// Lines a markdown link can point at (1-based, inclusive).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Scope {
    pub file: usize,
    pub start: usize,
    pub end: usize,
    /// Node representing the scope; `None` when it exists but holds nothing indexed.
    pub node: Option<usize>,
}

/// Markdown link recorded during extraction before all files are indexed.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingLink {
    pub from_node: usize,
    pub line: usize,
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
    /// Numeric quantities per document node (`node index -> unit -> values`).
    pub doc_quantities: BTreeMap<usize, BTreeMap<String, BTreeSet<String>>>,
    /// Integer literal (and simple sum/diff) occurrences for code functions.
    pub code_integers: BTreeMap<String, Vec<usize>>,
}

/// Unified graph IR built from one snapshot set (`targets` or `previous`).
#[derive(Debug, Default)]
pub struct GraphIr {
    pub files: Vec<String>,
    pub nodes: Vec<Node>,
    /// `PR-*`/`SP-*` ID to node index.
    pub definitions: BTreeMap<String, usize>,
    /// Every heading outside code fences, indexed as a node or not (`(file_idx, slug)`).
    pub anchors: BTreeMap<(usize, String), Scope>,
    /// Keyed by `(from_id, to)` so the pair count matches deduplicated references
    /// even when the same pair appears in both inline text and traceability tables.
    pub pending_refs: BTreeMap<(String, RefTarget), BTreeSet<EdgeKind>>,
    /// Pending markdown links `[label](path#anchor)` to resolve once all files are loaded.
    pub pending_links: Vec<PendingLink>,
    pub edges: BTreeSet<Edge>,
    pub features: FeatureIndex,
}

impl GraphIr {
    /// Add a node and return its index.
    pub fn push_node(&mut self, node: Node) -> usize {
        let index = self.nodes.len();
        self.nodes.push(node);
        index
    }

    /// Record a pending named reference from `from_id` to `to`.
    pub fn insert_ref(&mut self, kind: EdgeKind, from_id: String, to: RefTarget) {
        self.pending_refs
            .entry((from_id, to))
            .or_default()
            .insert(kind);
    }

    /// Resolve `pending_refs` against `definitions`, adding deduplicated edges to
    /// `edges` and returning the unresolved IDs.
    pub fn resolve_refs(&mut self) -> BTreeSet<String> {
        let mut unresolved = BTreeSet::new();
        for ((from_id, target), kinds) in &self.pending_refs {
            let mut lookup = |id: &String| {
                let node = self.definitions.get(id).copied();
                if node.is_none() {
                    unresolved.insert(id.to_owned());
                }
                node
            };
            let from = lookup(from_id);
            let to = match target {
                RefTarget::Id(id) => lookup(id),
                RefTarget::Node(index) => Some(*index),
            };
            if let (Some(from), Some(to)) = (from, to) {
                for &kind in kinds {
                    self.edges.insert(Edge { kind, from, to });
                }
            }
        }
        unresolved
    }
}
