//! Language- and format-agnostic intermediate representation (IR) for `audit-graph`.
//!
//! Extractors (`extract::*`) populate `GraphIr` from source snapshots, and analyzers
//! (`analyze::*`) compute deterministic structural findings and comparison leads on top of it.

use serde::{Deserialize, Serialize};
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Layer {
    Prd,
    Spec,
    Design,
    Test,
    Impl,
    Doc,
    Unknown,
}

/// Kind of a graph node independent of source language or document syntax.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeKind {
    DocItem,
    DocSection,
    Symbol,
    File,
}

/// A unit of text or code indexed into the unified graph.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Node {
    pub file: usize,
    pub start: usize,
    pub end: usize,
    pub name: String,
    pub kind: NodeKind,
    pub layer: Layer,
    /// Raw normalized body or content digest used for cross-version drift detection.
    #[serde(skip_serializing)]
    pub body: Option<String>,
}

/// Kind of directed relation between two nodes (or a node and a named target).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeKind {
    ExplicitRef,
    TableLink,
    CrossLayerBridge,
    Import,
    Call,
}

/// Named reference emitted by an extractor before resolving against `GraphIr::definitions`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingRef {
    pub kind: EdgeKind,
    pub from_id: String,
    pub to_id: String,
}

/// Resolved edge between two node indices in `GraphIr::nodes`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Edge {
    pub kind: EdgeKind,
    pub from: usize,
    pub to: usize,
}

/// Inverted feature indices used for similarity / DRY candidate generation.
#[derive(Debug, Default)]
pub struct FeatureIndex {
    /// 4-char window occurrences for requirement items (`PR-*`).
    pub doc_grams: BTreeMap<[char; 4], Vec<usize>>,
    /// Integer literal (and simple sum/diff) occurrences for code functions.
    pub code_integers: BTreeMap<String, Vec<usize>>,
}

/// Unified graph IR built from one snapshot set (`targets` or `previous`).
#[derive(Debug, Default)]
pub struct GraphIr {
    pub files: Vec<String>,
    pub nodes: Vec<Node>,
    pub definitions: BTreeMap<String, usize>,
    pub pending_refs: BTreeSet<PendingRef>,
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

    /// Resolve `pending_refs` against `definitions`, returning unresolved IDs
    /// and deduplicated resolved edges.
    pub fn resolve_refs(&mut self) -> BTreeSet<String> {
        let mut unresolved = BTreeSet::new();
        for r in &self.pending_refs {
            for id in [&r.from_id, &r.to_id] {
                if !self.definitions.contains_key(id) {
                    unresolved.insert(id.to_owned());
                }
            }
            if let (Some(&from), Some(&to)) = (
                self.definitions.get(&r.from_id),
                self.definitions.get(&r.to_id),
            ) {
                self.edges.insert(Edge {
                    kind: r.kind,
                    from,
                    to,
                });
            }
        }
        unresolved
    }

    /// Look up the body stored on a named definition.
    pub fn body_of(&self, id: &str) -> Option<&str> {
        let &idx = self.definitions.get(id)?;
        self.nodes[idx].body.as_deref()
    }
}
