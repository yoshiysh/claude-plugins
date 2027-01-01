//! Language- and format-agnostic intermediate representation (IR) for `audit-graph`.
//!
//! Extractors (`extract::*`) populate `GraphIr` from source snapshots, and analyzers
//! (`analyze::*`) compute deterministic structural findings and comparison leads on top of it.

use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};

/// Configurable KISS thresholds for code principle checks.
#[derive(Debug, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Thresholds {
    pub max_cyclomatic: usize,
    pub max_nesting: usize,
    pub max_function_lines: usize,
    pub max_parameters: usize,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            max_cyclomatic: 10,
            max_nesting: 4,
            max_function_lines: 80,
            max_parameters: 5,
        }
    }
}

/// Configurable forbidden dependency rule between file path prefixes.
/// A violation occurs when a file under `from_prefix` depends on a file under
/// `forbidden_target_prefix`. A prefix names a file or directory from the start of the path, so it
/// must be written in the same form (absolute or relative) as `Source::path`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoundaryRule {
    pub from_prefix: String,
    pub forbidden_target_prefix: String,
    #[serde(default)]
    pub reason: Option<String>,
}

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
    Test,
    Impl,
}

/// Kind of a graph node independent of source language or document syntax.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum NodeKind {
    DocItem,
    DocSection,
    Symbol,
    TypeDef,
    ConstDef,
}

impl NodeKind {
    pub fn is_doc(self) -> bool {
        matches!(self, Self::DocItem | Self::DocSection)
    }

    pub fn is_code(self) -> bool {
        !self.is_doc()
    }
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
    /// For `DocSection` and code symbols, 0-based occurrence of `name` within the file;
    /// otherwise 0. Together with the file it identifies the same node in another snapshot.
    pub occurrence: usize,
    /// Whether a code symbol is publicly exported/visible (used to avoid false positives in
    /// dead-code / YAGNI checks; always `false` for document nodes).
    pub is_public: bool,
    /// Text of the node's own lines (for docs, traceability-table rows blanked and trailing
    /// whitespace trimmed); compared across versions to detect drift.
    pub body: Option<String>,
}

/// Kind of directed relation between two nodes (or a node and a named target).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EdgeKind {
    ExplicitRef,
    TableLink,
    MarkdownLink,
    CrossLayerBridge,
    Import,
    Call,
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

/// Pending code call from `caller_node` to a callee symbol name.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingCall {
    pub caller_node: usize,
    pub callee_name: String,
}

/// File that an import may refer to, as resolved by the rules of the source language.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ImportCandidate {
    /// Normalized path (`path::normalize`).
    pub path: String,
    /// Imported definition, outermost name first; empty when the file is imported as a whole.
    pub names: Vec<String>,
    /// The file is the imported one only if it defines one of `names`.
    pub requires_name: bool,
}

impl ImportCandidate {
    pub fn new(path: String, names: &[&str]) -> Self {
        Self {
            path,
            names: names.iter().map(|&name| name.to_owned()).collect(),
            requires_name: false,
        }
    }
}

/// Pending import of one name or file; the first candidate among the analyzed files is used.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingImport {
    pub importer_file: usize,
    /// Name the importer uses for what it imports; `None` when the import binds no single name.
    pub binding: Option<String>,
    pub candidates: Vec<ImportCandidate>,
}

/// Path of a code file quoted in a document node.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingCodePath {
    pub doc_node: usize,
    pub raw_path: String,
}

/// Pending doc ID reference found inside a code symbol or its leading comments.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PendingDocRef {
    pub doc_id: String,
    pub code_node: usize,
}

/// Deterministic KISS metrics computed per code function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FunctionMetrics {
    pub cyclomatic: usize,
    pub max_nesting: usize,
    pub lines: usize,
    pub params: usize,
}

/// Where code uses names, to tell whether a definition is referenced.
#[derive(Debug, Default)]
pub struct NameUses {
    /// Bytes of each named function-like or constant definition in its file.
    pub spans: BTreeMap<usize, Range<usize>>,
    /// Definitions used by name in their own file or in a file that imports it, or tied to a
    /// document by an ID or by their name.
    pub used: BTreeSet<usize>,
    /// Files using a name in any way other than declaring it.
    pub files: BTreeMap<String, BTreeSet<usize>>,
    /// Files using a name through a path or an attribute (`super::X`, `module._x`).
    pub qualified: BTreeMap<String, BTreeSet<usize>>,
}

/// Durations written in several parts, such as `1時間30分` or `1時間半`, within one document node.
#[derive(Debug, Default, PartialEq)]
pub struct Compounds {
    pub units: BTreeSet<&'static str>,
    /// Whether any part is half a unit, which no other field shows when `lengths` lacks it.
    pub half: bool,
    /// The node's quantities that are not part of such a duration (`unit -> values`).
    pub standalone: BTreeMap<String, BTreeSet<String>>,
    /// Total milliseconds of each such duration, unless a part has no exact length.
    pub lengths: BTreeSet<u128>,
}

/// Inverted feature indices used for similarity / conflict / DRY / SSoT / KISS candidate generation.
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
    /// Explicit comparator for nodes containing a single quantity occurrence.
    pub doc_bounds: BTreeMap<usize, &'static str>,
    /// Present only for document nodes stating a compound duration.
    pub doc_compounds: BTreeMap<usize, Compounds>,
    /// Integer literal (and simple sum/diff) occurrences for code functions (legacy `dry` pair index).
    pub code_integers: BTreeMap<String, Vec<usize>>,
    /// Values of the outermost constant integer expressions (`+`, `-`, `*`, `/`), excluding `0`/`1`/`2`.
    pub code_magic_integers: BTreeMap<String, Vec<usize>>,
    /// Non-trivial string literals (6+ chars) across code functions and constants.
    pub code_strings: BTreeMap<String, Vec<usize>>,
    /// Normalized AST structure hashes for functions of non-trivial size (20+ AST nodes).
    pub code_structure_hashes: BTreeMap<u64, Vec<usize>>,
    /// KISS metrics per code function (`node index -> FunctionMetrics`).
    pub function_metrics: BTreeMap<usize, FunctionMetrics>,
}

/// Unified graph IR built from one snapshot set (`targets` or `previous`).
#[derive(Debug, Default)]
pub struct GraphIr {
    pub files: Vec<String>,
    pub nodes: Vec<Node>,
    /// `PR-*`/`SP-*` ID to node index.
    pub definitions: BTreeMap<String, usize>,
    /// Code symbol definitions grouped by simple name (`name -> Vec<node_idx>`).
    pub symbol_defs: BTreeMap<String, Vec<usize>>,
    /// First indexed node per file (`file_idx -> node_idx`) for file-level imports/bridges.
    pub file_entry_nodes: BTreeMap<usize, usize>,
    /// Every heading outside code fences, indexed as a node or not (`(file_idx, slug)`).
    pub anchors: BTreeMap<(usize, String), Scope>,
    /// Keyed by `(from_id, to)` so the pair count matches deduplicated references
    /// even when the same pair appears in both inline text and traceability tables.
    pub pending_refs: BTreeMap<(String, RefTarget), BTreeSet<EdgeKind>>,
    /// Pending markdown links `[label](path#anchor)` to resolve once all files are loaded.
    pub pending_links: Vec<PendingLink>,
    /// Pending function/method calls to resolve against `symbol_defs`.
    pub pending_calls: Vec<PendingCall>,
    /// Pending module/file imports to resolve against `files` and `file_entry_nodes`.
    pub pending_imports: Vec<PendingImport>,
    /// Pending code file paths quoted in documents.
    pub pending_code_paths: Vec<PendingCodePath>,
    /// Pending doc ID references found inside code comments/bodies.
    pub pending_doc_refs: Vec<PendingDocRef>,
    pub edges: BTreeSet<Edge>,
    /// `(from, to)` of the `Import` edges whose two ends are both identified: the only definition
    /// of the imported name, and a definition containing that name. The ends of the others may be
    /// same-named definitions or the first one standing for a whole file.
    pub exact_imports: BTreeSet<(usize, usize)>,
    pub name_uses: NameUses,
    pub features: FeatureIndex,
}

impl GraphIr {
    /// Add a node and return its index.
    pub fn push_node(&mut self, node: Node) -> usize {
        if node.kind.is_code() {
            self.symbol_defs
                .entry(node.name.clone())
                .or_default()
                .push(self.nodes.len());
        }
        self.push_uncallable_node(node)
    }

    /// Add a node whose name is a title that code cannot refer to, and return its index.
    pub fn push_uncallable_node(&mut self, node: Node) -> usize {
        let index = self.nodes.len();
        self.file_entry_nodes.entry(node.file).or_insert(index);
        self.nodes.push(node);
        index
    }

    /// Scope of a whole file, represented by its first indexed node.
    pub fn file_scope(&self, file: usize) -> Scope {
        Scope {
            file,
            start: 1,
            end: usize::MAX,
            node: self.file_entry_nodes.get(&file).copied(),
        }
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
