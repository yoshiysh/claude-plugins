//! Deterministic analyzers operating on `GraphIr`.
//! Edges and pairs emitted here are leads for a reader, never audit verdicts.

pub mod principles;
pub mod structure;

use crate::{
    analyze::{
        principles::{PrincipleFinding, analyze_principles},
        structure::{StructureReport, analyze_structure},
    },
    extract::markdown::{UnitKind, millis, slugify, unit_kind},
    ir::{
        BoundaryRule, Compounds, Edge, EdgeKind, GraphIr, Layer, NodeKind, PendingImport, Scope,
        Thresholds,
    },
    path,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry};

const MAX_COMPARISONS: usize = 1_000_000;
const MAX_CANDIDATES: usize = 10_000;
/// Occurrences that never make a feature too common, however few the compared nodes are.
const RARE_FEATURE: usize = 4;

/// Public location record in `candidates_only` output.
#[derive(Debug, Serialize)]
pub struct Site {
    pub file: usize,
    pub start: usize,
    pub end: usize,
    pub name: String,
}

/// Candidate pair of document nodes sharing a concept while stating different numeric values
/// for the same unit.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct NumericConflict {
    pub a: usize,
    pub b: usize,
    pub unit: String,
    pub value_a: String,
    pub value_b: String,
}

/// Multi-hop drift path from a changed upstream node to an unchanged downstream node.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct DriftPath {
    pub from: usize,
    pub to: usize,
    pub path: Vec<usize>,
}

/// Why a markdown link could not be resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkFailure {
    FileNotInTargets,
    AnchorNotFound,
}

/// Unresolved markdown link, located at its source because targets are relative to it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct UnresolvedLink {
    pub file: usize,
    pub line: usize,
    pub target: String,
    pub reason: LinkFailure,
    /// File lacking the anchor, for `AnchorNotFound`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_file: Option<usize>,
}

/// Output payload for `audit-cli.mjs candidates`.
#[derive(Debug, Serialize)]
pub struct Scan {
    pub mode: &'static str,
    pub files: Vec<String>,
    pub indexed: usize,
    pub ignored_common_grams: usize,
    pub ignored_common_integers: usize,
    pub ignored_common_strings: usize,
    /// 4-char windows and identifiers skipped when comparing document nodes for
    /// `numeric_conflicts`, `bound_mismatches`, `requirement_overlaps` and `same_file_overlaps`.
    pub ignored_common_doc_grams: usize,
    pub ignored_common_identifiers: usize,
    pub sites: BTreeMap<usize, Site>,
    pub pairs: BTreeSet<(&'static str, usize, usize)>,
    pub unresolved: Vec<String>,
    pub unresolved_links: Vec<UnresolvedLink>,
    pub numeric_conflicts: Vec<NumericConflict>,
    /// Cross-file requirements with shared terminology and matching quantities.
    pub requirement_overlaps: Vec<(usize, usize)>,
    /// Different explicit bounds on matching quantities. The action may differ too.
    pub bound_mismatches: Vec<(usize, usize, &'static str, &'static str)>,
    pub same_file_overlaps: Vec<(usize, usize)>,
    pub drift_paths: Vec<DriftPath>,
    /// Files whose sections or code definitions were not compared because no single `previous` file matches them
    /// (always empty without `previous`).
    pub uncompared_files: Vec<usize>,
    /// Files without any indexed node, whose relations are therefore mostly unknown.
    pub unindexed_files: Vec<usize>,
    /// Paths of the targets left out because no extractor supports them (only with
    /// `skip_unsupported`; they are not in `files`).
    pub skipped_files: Vec<String>,
    /// Deterministic DRY / SSoT / KISS / YAGNI principle findings (facts and leads).
    pub principles: Vec<PrincipleFinding>,
    /// Structural and dependency diagnostics (cycles, boundary violations, bottlenecks, layer orphans).
    pub structure: StructureReport,
}

/// Bounds the work of one analysis so that oversized input fails with advice, not silently.
struct Budget(usize);

impl Budget {
    fn new() -> Self {
        Self(MAX_COMPARISONS)
    }

    fn spend(&mut self) -> Result<(), String> {
        self.0 = self
            .0
            .checked_sub(1)
            .ok_or("too many comparisons: narrow --target")?;
        Ok(())
    }
}

fn check_candidates(count: usize) -> Result<(), String> {
    if count > MAX_CANDIDATES {
        return Err("too many candidates: narrow --target".into());
    }
    Ok(())
}

fn too_common(shared: usize, total: usize, floor: usize) -> bool {
    shared > (total / 2).clamp(floor, 32)
}

fn resolve_file_index(files: &[String], from_file: usize, file_part: &str) -> Option<usize> {
    let normalized = path::join(path::directory(&files[from_file]), file_part);
    if let Some(idx) = files.iter().position(|f| path::normalize(f) == normalized) {
        return Some(idx);
    }
    let suffix = format!("/{normalized}");
    let mut suffix_matches = files
        .iter()
        .enumerate()
        .filter(|(_, f)| {
            let nf = path::normalize(f);
            nf == normalized || nf.ends_with(&suffix)
        })
        .map(|(i, _)| i);
    let first = suffix_matches.next()?;
    if suffix_matches.next().is_none() {
        return Some(first);
    }
    None
}

/// Decode `%XX` escapes, returning the input unchanged when they are not valid UTF-8.
fn percent_decode(s: &str) -> String {
    let mut out = Vec::with_capacity(s.len());
    let mut bytes = s.bytes();
    while let Some(b) = bytes.next() {
        if b != b'%' {
            out.push(b);
            continue;
        }
        let mut digit = || char::from(bytes.next()?).to_digit(16);
        let (Some(high), Some(low)) = (digit(), digit()) else {
            return s.to_owned();
        };
        out.push((high * 16 + low) as u8);
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_owned())
}

/// Resolved markdown link, import, or code path quoted in a general document: a change anywhere in
/// `scope` may require updating `from`.
struct Dependency {
    scope: Scope,
    from: usize,
}

/// On failure, also returns the linked file if it is known.
fn resolve_link(
    ir: &GraphIr,
    from_file: usize,
    raw: &str,
) -> Result<Scope, (LinkFailure, Option<usize>)> {
    let (file_part, anchor) = raw.split_once('#').unwrap_or((raw, ""));
    let file = if file_part.is_empty() {
        from_file
    } else {
        resolve_file_index(&ir.files, from_file, &percent_decode(file_part))
            .ok_or((LinkFailure::FileNotInTargets, None))?
    };
    if anchor.is_empty() {
        return Ok(ir.file_scope(file));
    }
    let anchor = percent_decode(anchor);
    let slug = slugify(&anchor);
    ir.anchors
        .get(&(file, anchor))
        .or_else(|| ir.anchors.get(&(file, slug)))
        .copied()
        .ok_or((LinkFailure::AnchorNotFound, Some(file)))
}

/// Resolve pending links, adding one edge per link from the node representing its target.
fn resolve_markdown_links(ir: &mut GraphIr) -> (Vec<Dependency>, BTreeSet<UnresolvedLink>) {
    let mut resolved = Vec::new();
    let mut unresolved = BTreeSet::new();
    for link in std::mem::take(&mut ir.pending_links) {
        let from = link.from_node;
        let from_file = ir.nodes[from].file;
        match resolve_link(ir, from_file, &link.raw_target) {
            Ok(scope) => {
                let own_file = scope == ir.file_scope(from_file);
                if !own_file {
                    if let Some(node) = scope.node.filter(|&node| node != from) {
                        // Upstream -> downstream: if the linked target changes, `from` may be stale.
                        ir.edges.insert(Edge {
                            kind: EdgeKind::MarkdownLink,
                            from: node,
                            to: from,
                        });
                    }
                    resolved.push(Dependency { scope, from });
                }
            }
            Err((reason, target_file)) => {
                unresolved.insert(UnresolvedLink {
                    file: from_file,
                    line: link.line,
                    target: link.raw_target,
                    reason,
                    target_file,
                });
            }
        }
    }
    (resolved, unresolved)
}

/// Resolve a code path quoted in `from_file`.
///
/// A bare name or an explicitly relative path starts at the document's directory. Any other path
/// may start at a parent directory (such as the repository root), or name a file by its unique
/// trailing segments.
fn resolve_code_path(
    files: &BTreeMap<String, usize>,
    from_file: &str,
    raw_path: &str,
) -> Option<usize> {
    let from = path::normalize(from_file);
    if !raw_path.contains('/') || ["/", "./", "../"].iter().any(|p| raw_path.starts_with(p)) {
        let resolved = path::join(path::directory(&from), raw_path);
        return files.get(&resolved).copied();
    }
    let mut starts = path::directories(&from);
    if let Some(&file) = starts.find_map(|dir| files.get(&path::join(dir, raw_path))) {
        return Some(file);
    }
    let suffix = format!("/{}", path::normalize(raw_path));
    let mut matches = files.iter().filter(|(file, _)| file.ends_with(&suffix));
    let (_, &file) = matches.next()?;
    matches.next().is_none().then_some(file)
}

/// What an import refers to: definitions, and whole files where no definition can be named.
/// Several when a re-exporting file binds the name more than once.
#[derive(Clone, Default)]
struct Imported {
    definitions: BTreeSet<usize>,
    files: BTreeSet<usize>,
}

impl Imported {
    fn is_empty(&self) -> bool {
        self.definitions.is_empty() && self.files.is_empty()
    }

    fn extend(&mut self, other: Self) {
        self.definitions.extend(other.definitions);
        self.files.extend(other.files);
    }
}

/// What each `(file, name)` re-exports, or `None` while it is being resolved.
type Reexports<'a> = BTreeMap<(usize, &'a str), Option<Imported>>;

/// Lookup tables for resolving the pending imports of `ir`.
struct Imports<'a> {
    ir: &'a GraphIr,
    /// Normalized path to file index.
    files: BTreeMap<String, usize>,
    /// Imports by the file and name they bind, to follow re-exports.
    bindings: BTreeMap<(usize, &'a str), Vec<&'a PendingImport>>,
    /// Code definitions by file and word in their body.
    words: BTreeMap<(usize, &'a str), BTreeSet<usize>>,
}

impl<'a> Imports<'a> {
    fn new(ir: &'a GraphIr, files: BTreeMap<String, usize>) -> Self {
        let mut bindings: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for import in &ir.pending_imports {
            if let Some(name) = &import.binding {
                bindings
                    .entry((import.importer_file, name.as_str()))
                    .or_default()
                    .push(import);
            }
        }
        let mut words: BTreeMap<_, BTreeSet<usize>> = BTreeMap::new();
        for (index, node) in ir
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind.is_code())
        {
            let body = node.body.as_deref().unwrap_or_default();
            for word in body.split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$') {
                let key = (node.file, word);
                if bindings.contains_key(&key) {
                    words.entry(key).or_default().insert(index);
                }
            }
        }
        Self {
            ir,
            files,
            bindings,
            words,
        }
    }

    /// Definitions using the imported name, when any is known.
    fn users(&self, import: &'a PendingImport) -> Option<&BTreeSet<usize>> {
        let name = import.binding.as_deref()?;
        self.words.get(&(import.importer_file, name))
    }

    /// Definitions using the imported name, or the file entry when none is known to use it.
    fn importers(&self, import: &'a PendingImport) -> Vec<usize> {
        match self.users(import) {
            Some(users) => users.iter().copied().collect(),
            None => self
                .ir
                .file_entry_nodes
                .get(&import.importer_file)
                .copied()
                .into_iter()
                .collect(),
        }
    }

    /// What `import` brings in from other files. A file may import from itself, directly or
    /// through a re-export, but that is no dependency between files.
    fn imported(&self, import: &'a PendingImport) -> Imported {
        let mut imported = self.resolve(import, &mut Reexports::new());
        let own = import.importer_file;
        imported
            .definitions
            .retain(|&node| self.ir.nodes[node].file != own);
        imported.files.remove(&own);
        imported
    }

    /// Resolve to the first candidate that exists, which may be in the importing file itself.
    fn resolve(&self, import: &'a PendingImport, reexports: &mut Reexports<'a>) -> Imported {
        let mut imported = Imported::default();
        for candidate in &import.candidates {
            let Some(&file) = self.files.get(&candidate.path) else {
                continue;
            };
            for name in &candidate.names {
                let defined = self.ir.symbol_defs.get(name).into_iter().flatten().copied();
                imported
                    .definitions
                    .extend(defined.filter(|&n| self.ir.nodes[n].file == file));
                if !imported.is_empty() {
                    return imported;
                }
            }
            for name in &candidate.names {
                imported.extend(self.reexported((file, name), reexports));
                if !imported.is_empty() {
                    return imported;
                }
            }
            if !candidate.requires_name {
                imported.files.insert(file);
                return imported;
            }
        }
        imported
    }

    /// What the imports binding a name in a file bring in. A name on a cycle of re-exports adds
    /// nothing while it is still being resolved.
    fn reexported(&self, key: (usize, &'a str), reexports: &mut Reexports<'a>) -> Imported {
        if let Some(known) = reexports.get(&key) {
            return known.clone().unwrap_or_default();
        }
        reexports.insert(key, None);
        let mut imported = Imported::default();
        for import in self.bindings.get(&key).into_iter().flatten() {
            imported.extend(self.resolve(import, reexports));
        }
        // Leading back here without a definition says nothing about the name.
        imported.files.remove(&key.0);
        reexports.insert(key, Some(imported.clone()));
        imported
    }
}

/// Resolve pending code relations into edges, returning the dependencies on whole files.
fn resolve_code_edges(ir: &mut GraphIr, unresolved: &mut BTreeSet<String>) -> Vec<Dependency> {
    let mut dependencies = Vec::new();
    let mut files: BTreeMap<String, usize> = BTreeMap::new();
    for (index, file) in ir.files.iter().enumerate() {
        files.entry(path::normalize(file)).or_insert(index);
    }

    // 1. Function/method calls (`callee -> caller`).
    for call in std::mem::take(&mut ir.pending_calls) {
        for &callee in ir.symbol_defs.get(&call.callee_name).into_iter().flatten() {
            if callee != call.caller_node {
                ir.edges.insert(Edge {
                    kind: EdgeKind::Call,
                    from: callee,
                    to: call.caller_node,
                });
            }
        }
    }

    // 2. Imports (`imported definition or file entry -> importing definition`).
    let imports = Imports::new(ir, files);
    let mut import_edges = Vec::new();
    let mut exact_imports = BTreeSet::new();
    let mut used = BTreeSet::new();
    let mut importing_files: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    for import in &ir.pending_imports {
        let importers = imports.importers(import);
        let imported = imports.imported(import);
        used.extend(&imported.definitions);
        let defining = imported.definitions.iter().map(|&n| ir.nodes[n].file);
        for file in defining.chain(imported.files.iter().copied()) {
            importing_files
                .entry(file)
                .or_default()
                .insert(import.importer_file);
        }
        if imported.files.is_empty()
            && imported.definitions.len() == 1
            && let Some(&from) = imported.definitions.first()
        {
            let users = imports.users(import).into_iter().flatten();
            exact_imports.extend(users.map(|&to| (from, to)));
        }
        let mut sources = imported.definitions;
        for file in imported.files {
            let scope = ir.file_scope(file);
            dependencies.extend(importers.iter().map(|&from| Dependency { scope, from }));
            sources.extend(scope.node);
        }
        for from in sources {
            import_edges.extend(importers.iter().map(|&to| Edge {
                kind: EdgeKind::Import,
                from,
                to,
            }));
        }
    }
    let files = imports.files;
    ir.edges.extend(import_edges);
    ir.exact_imports = exact_imports;
    // An import of a whole file (`use m::*`, `import * as m`) does not tell what it is for, so
    // the names used by the importing file do.
    for (index, node) in ir.nodes.iter().enumerate() {
        if let Some(importers) = importing_files.get(&node.file)
            && let Some(users) = ir.name_uses.files.get(&node.name)
            && !importers.is_disjoint(users)
        {
            used.insert(index);
        }
    }
    ir.name_uses.used.extend(used);
    ir.pending_imports.clear();

    // 3. Cross-layer bridges from code comments referencing doc IDs (`doc_node -> code_node`).
    for r in std::mem::take(&mut ir.pending_doc_refs) {
        if let Some(&doc_node) = ir.definitions.get(&r.doc_id) {
            ir.edges.insert(Edge {
                kind: EdgeKind::CrossLayerBridge,
                from: doc_node,
                to: r.code_node,
            });
            ir.name_uses.used.insert(r.code_node);
        } else {
            unresolved.insert(r.doc_id);
        }
    }

    // 4. Cross-layer bridges from doc backtick identifiers matching code symbols.
    for (ident, doc_nodes) in &ir.features.doc_identifiers {
        for &symbol in ir.symbol_defs.get(ident).into_iter().flatten() {
            ir.name_uses.used.insert(symbol);
            for &doc_node in doc_nodes {
                ir.edges.insert(Edge {
                    kind: EdgeKind::CrossLayerBridge,
                    from: doc_node,
                    to: symbol,
                });
            }
        }
    }

    // 5. Cross-layer bridges from code file paths quoted in documents. The definition standing for
    // the file is not itself referred to.
    for quoted in std::mem::take(&mut ir.pending_code_paths) {
        let from_file = &ir.files[ir.nodes[quoted.doc_node].file];
        if let Some(file) = resolve_code_path(&files, from_file, &quoted.raw_path)
            && let Some(&entry) = ir.file_entry_nodes.get(&file)
        {
            ir.edges.insert(Edge {
                kind: EdgeKind::CrossLayerBridge,
                from: quoted.doc_node,
                to: entry,
            });
            // The document describes the whole file, not only the definition standing for it.
            if ir.nodes[quoted.doc_node].layer == Layer::Doc {
                dependencies.push(Dependency {
                    scope: ir.file_scope(file),
                    from: quoted.doc_node,
                });
            }
        }
    }
    dependencies
}

/// Pair current files with previous ones by longest common path suffix.
/// Files left ambiguous at their longest suffix are not paired at all.
fn match_files(current: &[String], previous: &[String]) -> BTreeMap<usize, usize> {
    let segments =
        |path: &str| -> Vec<String> { path.rsplit(['/', '\\']).map(str::to_owned).collect() };
    let old: Vec<_> = previous.iter().map(|p| segments(p)).collect();
    let mut by_length: BTreeMap<usize, Vec<(usize, usize)>> = BTreeMap::new();
    for (c, path) in current.iter().enumerate() {
        let path = segments(path);
        for (p, other) in old.iter().enumerate() {
            let common = path.iter().zip(other).take_while(|(a, b)| a == b).count();
            if common > 0 {
                by_length.entry(common).or_default().push((c, p));
            }
        }
    }
    let mut matched = BTreeMap::new();
    let mut done_current = BTreeSet::new();
    let mut done_previous = BTreeSet::new();
    for mut group in by_length.into_values().rev() {
        group.retain(|(c, p)| !done_current.contains(c) && !done_previous.contains(p));
        let mut uses: (BTreeMap<_, usize>, BTreeMap<_, usize>) = Default::default();
        for &(c, p) in &group {
            *uses.0.entry(c).or_default() += 1;
            *uses.1.entry(p).or_default() += 1;
        }
        for &(c, p) in &group {
            if uses.0[&c] == 1 && uses.1[&p] == 1 {
                matched.insert(c, p);
            }
            done_current.insert(c);
            done_previous.insert(p);
        }
    }
    matched
}

/// Breadth-first walk from one changed node, remembering how each node was first reached.
struct Walk {
    /// Nodes in the order they were reached, beginning with the start.
    reached: Vec<usize>,
    parent: BTreeMap<usize, usize>,
}

impl Walk {
    fn new(start: usize) -> Self {
        Self {
            reached: vec![start],
            parent: BTreeMap::new(),
        }
    }

    /// Reach the neighbors of `node` that `enter` accepts.
    fn step(
        &mut self,
        node: usize,
        adj: &BTreeMap<usize, BTreeSet<usize>>,
        enter: impl Fn(usize) -> bool,
        budget: &mut Budget,
    ) -> Result<(), String> {
        for &next in adj.get(&node).into_iter().flatten() {
            budget.spend()?;
            if enter(next) && next != self.reached[0] && !self.parent.contains_key(&next) {
                self.parent.insert(next, node);
                self.reached.push(next);
            }
        }
        Ok(())
    }

    /// Step from every node reached at or after position `first`, including those added meanwhile.
    fn follow(
        &mut self,
        first: usize,
        adj: &BTreeMap<usize, BTreeSet<usize>>,
        enter: impl Fn(usize) -> bool,
        budget: &mut Budget,
    ) -> Result<(), String> {
        let mut index = first;
        while let Some(&node) = self.reached.get(index) {
            self.step(node, adj, &enter, budget)?;
            index += 1;
        }
        Ok(())
    }

    fn path(&self, to: usize) -> Vec<usize> {
        let mut path: Vec<usize> =
            std::iter::successors(Some(to), |node| self.parent.get(node).copied()).collect();
        path.reverse();
        path
    }
}

struct Drift {
    paths: Vec<DriftPath>,
    uncompared_files: Vec<usize>,
}

fn compute_drift(
    current: &GraphIr,
    previous: &GraphIr,
    dependencies: &[Dependency],
) -> Result<Drift, String> {
    let mut drift = Drift {
        paths: Vec::new(),
        uncompared_files: Vec::new(),
    };
    if previous.files.is_empty() {
        return Ok(drift);
    }
    let files = match_files(&current.files, &previous.files);
    let old_by_file_key: BTreeMap<_, _> = previous
        .nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind != NodeKind::DocItem)
        .map(|(i, n)| ((n.file, n.kind, n.name.as_str(), n.occurrence), i))
        .collect();
    let mut uncompared = BTreeSet::new();
    let mut changed = BTreeSet::new();
    let mut unchanged = BTreeSet::new();
    for (idx, node) in current.nodes.iter().enumerate() {
        let old = match node.kind {
            NodeKind::DocItem => previous.definitions.get(&node.name),
            NodeKind::DocSection | NodeKind::Symbol | NodeKind::TypeDef | NodeKind::ConstDef => {
                match files.get(&node.file) {
                    Some(&file) => {
                        old_by_file_key.get(&(file, node.kind, node.name.as_str(), node.occurrence))
                    }
                    None => {
                        uncompared.insert(node.file);
                        None
                    }
                }
            }
        };
        let Some(&old) = old else { continue };
        if node.body == previous.nodes[old].body {
            unchanged.insert(idx);
        } else {
            changed.insert(idx);
        }
    }
    drift.uncompared_files = uncompared.into_iter().collect();
    if changed.is_empty() || unchanged.is_empty() {
        return Ok(drift);
    }

    let mut budget = Budget::new();
    let is_doc = |node: usize| current.nodes[node].kind.is_doc();
    let mut downstream: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    // Documents to update when a code definition changes. Kept apart from `downstream` because a
    // document reached this way says nothing about the other code it describes.
    let mut describing: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    for edge in &current.edges {
        downstream.entry(edge.from).or_default().insert(edge.to);
        // Only general documents (design docs, READMEs) follow the code they describe; PR/SP items
        // stay upstream of it.
        if edge.kind == EdgeKind::CrossLayerBridge && current.nodes[edge.from].layer == Layer::Doc {
            describing.entry(edge.to).or_default().insert(edge.from);
        }
    }
    for Dependency { scope, from } in dependencies {
        for (idx, node) in current.nodes.iter().enumerate() {
            if node.file == scope.file && node.start <= scope.end && scope.start <= node.end {
                budget.spend()?;
                let targets = if node.kind.is_code() && is_doc(*from) {
                    &mut describing
                } else {
                    &mut downstream
                };
                targets.entry(idx).or_default().insert(*from);
            }
        }
    }
    for &start in &changed {
        let mut walk = Walk::new(start);
        walk.follow(0, &downstream, |_| true, &mut budget)?;
        // Then the documents describing the code reached, and the documents depending on those.
        let documents = walk.reached.len();
        for index in 0..documents {
            walk.step(walk.reached[index], &describing, |_| true, &mut budget)?;
        }
        walk.follow(documents, &downstream, is_doc, &mut budget)?;
        for &to in walk.reached.iter().filter(|n| unchanged.contains(n)) {
            drift.paths.push(DriftPath {
                from: start,
                to,
                path: walk.path(to),
            });
            check_candidates(drift.paths.len())?;
        }
    }
    drift.paths.sort();
    Ok(drift)
}

/// Features shared by a pair of document nodes.
#[derive(Default)]
struct Shared {
    grams: usize,
    identifier: bool,
}

struct DocComparison {
    bound_mismatches: Vec<(usize, usize, &'static str, &'static str)>,
    requirement_overlaps: Vec<(usize, usize)>,
    numeric_conflicts: Vec<NumericConflict>,
    same_file_overlaps: Vec<(usize, usize)>,
    ignored_grams: usize,
    ignored_identifiers: usize,
}

/// Record every pair sharing one of `groups`, returning how many groups were too common to use.
fn share<'a>(
    groups: impl Iterator<Item = &'a Vec<usize>>,
    total: usize,
    shared: &mut BTreeMap<(usize, usize), Shared>,
    budget: &mut Budget,
    mark: impl Fn(&mut Shared),
) -> Result<usize, String> {
    let mut ignored = 0;
    for group in groups {
        if too_common(group.len(), total, RARE_FEATURE) {
            ignored += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                let entry = match shared.entry((a, b)) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => {
                        budget.spend()?;
                        entry.insert(Shared::default())
                    }
                };
                mark(entry);
            }
        }
    }
    Ok(ignored)
}

// Compare only unambiguous, single integer durations. Keep the finer of the
// two units in the evidence. No rounding, calendar months or overflow fallback.
type Quantities = BTreeMap<String, BTreeSet<String>>;
fn duration(values: &Quantities) -> Option<(&str, u128, u128)> {
    let mut times = values
        .iter()
        .map(|(unit, vs)| (unit, vs, unit_kind(unit)))
        .filter(|(_, _, kind)| *kind != UnitKind::Other);
    let (Some((unit, vs, UnitKind::Millis(factor))), None) = (times.next(), times.next()) else {
        return None;
    };
    if vs.len() != 1 {
        return None;
    }
    Some((unit, factor, vs.first()?.parse().ok()?))
}
fn converted<'a>(a: &'a Quantities, b: &'a Quantities) -> Option<(&'a str, u128, u128)> {
    let (ua, fa, va) = duration(a)?;
    let (ub, fb, vb) = duration(b)?;
    if ua == ub {
        return None;
    }
    let (unit, base) = if fa <= fb { (ua, fa) } else { (ub, fb) };
    Some((unit, va.checked_mul(fa / base)?, vb.checked_mul(fb / base)?))
}

/// Exact lengths of the durations a node states.
fn lengths(standalone: &Quantities, compounds: Option<&Compounds>) -> BTreeSet<u128> {
    standalone
        .iter()
        .flat_map(|(unit, values)| values.iter().filter_map(move |v| millis(unit, v)))
        .chain(compounds.iter().flat_map(|c| c.lengths.iter().copied()))
        .collect()
}

/// Compare document nodes (`DocItem` + `DocSection`) that share a concept.
fn compare_documents(ir: &GraphIr) -> Result<DocComparison, String> {
    let total = ir.nodes.iter().filter(|n| n.kind.is_doc()).count();
    let mut budget = Budget::new();
    let mut shared = BTreeMap::new();
    let ignored_grams = share(
        ir.features.all_doc_grams.values(),
        total,
        &mut shared,
        &mut budget,
        |s| s.grams += 1,
    )?;
    let ignored_identifiers = share(
        ir.features.doc_identifiers.values(),
        total,
        &mut shared,
        &mut budget,
        |s| s.identifier = true,
    )?;

    // A trace table or an inline requirement ID binds even a paraphrased spec.
    for edge in &ir.edges {
        if matches!(edge.kind, EdgeKind::ExplicitRef | EdgeKind::TableLink)
            && ir.nodes[edge.from].layer == Layer::Prd
            && ir.nodes[edge.to].layer == Layer::Spec
        {
            let key = (edge.from.min(edge.to), edge.from.max(edge.to));
            if let Entry::Vacant(e) = shared.entry(key) {
                budget.spend()?;
                e.insert(Shared::default());
            }
        }
    }
    let mut out = DocComparison {
        bound_mismatches: vec![],
        requirement_overlaps: Vec::new(),
        numeric_conflicts: Vec::new(),
        same_file_overlaps: Vec::new(),
        ignored_grams,
        ignored_identifiers,
    };
    let join = |values: &BTreeSet<String>| values.iter().cloned().collect::<Vec<_>>().join(",");
    for ((a, b), Shared { grams, identifier }) in shared {
        if ir.nodes[a].file == ir.nodes[b].file && (grams >= 2 || identifier) {
            out.same_file_overlaps.push((a, b));
            check_candidates(out.same_file_overlaps.len())?;
        }
        let quantities = &ir.features.doc_quantities;
        let (Some(qa), Some(qb)) = (quantities.get(&a), quantities.get(&b)) else {
            continue;
        };
        let compounds = [a, b].map(|node| ir.features.doc_compounds.get(&node));
        let conversion = if compounds == [None, None] {
            converted(qa, qb)
        } else {
            None
        };
        if let Some((unit, va, vb)) = conversion
            && va != vb
        {
            out.numeric_conflicts.push(NumericConflict {
                a,
                b,
                unit: unit.into(),
                value_a: va.to_string(),
                value_b: vb.to_string(),
            });
            check_candidates(out.numeric_conflicts.len())?;
        }
        let matched = (qa == qb && compounds[0] == compounds[1])
            || (qa.len() == 1 && qb.len() == 1 && conversion.is_some_and(|(_, x, y)| x == y));
        let bounds = &ir.features.doc_bounds;
        let canonical = |s: &'static str| match s {
            "以内" => "以下",
            "超過" => "超",
            other => other,
        };
        if matched
            && let (Some(&left), Some(&right)) = (bounds.get(&a), bounds.get(&b))
            && canonical(left) != canonical(right)
        {
            out.bound_mismatches.push((a, b, left, right));
            check_candidates(out.bound_mismatches.len())?;
        } else if matched
            && ir.nodes[a].file != ir.nodes[b].file
            && [a, b].iter().all(|&i| ir.nodes[i].layer == Layer::Prd)
            && (identifier || grams >= 2)
        {
            out.requirement_overlaps.push((a, b));
            check_candidates(out.requirement_overlaps.len())?;
        }
        // Comparing only the minute component of "1時間30分" with "90分" would invent a
        // mismatch, so unless both sides split durations alike, leave the components out.
        let alike = compounds[0].map(|c| &c.units) == compounds[1].map(|c| &c.units);
        let standalone = [
            compounds[0].map_or(qa, |c| &c.standalone),
            compounds[1].map_or(qb, |c| &c.standalone),
        ];
        let (qa, qb) = if alike {
            (qa, qb)
        } else {
            (standalone[0], standalone[1])
        };
        let lengths = [0, 1].map(|side| lengths(standalone[side], compounds[side]));
        // Drop a duration the other side states only in other units.
        let comparable =
            |side: usize, unit: &str, own: &BTreeSet<String>, other: &BTreeSet<String>| {
                let alone = standalone[side].get(unit);
                own.iter()
                    .filter(|&v| {
                        other.contains(v)
                            || !alone.is_some_and(|alone| alone.contains(v))
                            || !millis(unit, v).is_some_and(|ms| lengths[1 - side].contains(&ms))
                    })
                    .cloned()
                    .collect::<BTreeSet<_>>()
            };
        for (unit, vals_a) in qa {
            let Some(vals_b) = qb.get(unit) else {
                continue;
            };
            let (left, right) = (
                comparable(0, unit, vals_a, vals_b),
                comparable(1, unit, vals_b, vals_a),
            );
            if left != right {
                // An equal length may belong to an unrelated duration. When dropping leaves
                // one side unexplained, report the values as written.
                let (vals_a, vals_b) = if left.is_empty() || right.is_empty() {
                    (vals_a, vals_b)
                } else {
                    (&left, &right)
                };
                out.numeric_conflicts.push(NumericConflict {
                    a,
                    b,
                    unit: unit.clone(),
                    value_a: join(vals_a),
                    value_b: join(vals_b),
                });
                check_candidates(out.numeric_conflicts.len())?;
            }
        }
    }
    Ok(out)
}

/// Compute candidate pairs, unresolved references, numeric conflicts, same-file overlaps,
/// N-hop drift paths, coding-principle findings, and structural diagnostics.
pub fn candidates(
    mut current: GraphIr,
    previous: &GraphIr,
    thresholds: &Thresholds,
    boundary_rules: &[BoundaryRule],
) -> Result<Scan, String> {
    let mut unresolved = current.resolve_refs();
    let (mut dependencies, unresolved_links) = resolve_markdown_links(&mut current);
    dependencies.extend(resolve_code_edges(&mut current, &mut unresolved));

    let mut pairs = BTreeSet::new();
    let mut budget = Budget::new();
    let mut link = |kind, a, b| {
        budget.spend()?;
        pairs.insert((kind, a, b));
        check_candidates(pairs.len())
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
        if too_common(group.len(), requirements, RARE_FEATURE) {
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
        if too_common(group.len(), functions, RARE_FEATURE) {
            ignored_common_integers += 1;
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                link("dry", a, b)?;
            }
        }
    }

    let documents = compare_documents(&current)?;
    let drift = compute_drift(&current, previous, &dependencies)?;
    let principle_report = analyze_principles(&current, thresholds)?;
    let stale_pairs: BTreeSet<(usize, usize)> =
        drift.paths.iter().map(|d| (d.from, d.to)).collect();

    // Deduplicate across edge kinds (e.g., both table link and inline ref between the same pair).
    let mut edge_pairs: BTreeMap<(usize, usize), BTreeSet<EdgeKind>> = BTreeMap::new();
    for edge in &current.edges {
        edge_pairs
            .entry((edge.from, edge.to))
            .or_default()
            .insert(edge.kind);
    }
    for ((a, b), kinds) in edge_pairs {
        let is_pr_sp =
            current.nodes[a].layer == Layer::Prd && current.nodes[b].layer == Layer::Spec;
        let kind = if is_pr_sp
            && kinds
                .iter()
                .any(|&k| matches!(k, EdgeKind::ExplicitRef | EdgeKind::TableLink))
        {
            if stale_pairs.contains(&(a, b)) {
                "changed_pr_unchanged_sp"
            } else {
                "trace"
            }
        } else if kinds.contains(&EdgeKind::CrossLayerBridge) {
            "bridge"
        } else if kinds
            .iter()
            .any(|&k| matches!(k, EdgeKind::ExplicitRef | EdgeKind::TableLink))
        {
            "trace"
        } else if kinds.contains(&EdgeKind::MarkdownLink) {
            "doc_link"
        } else if kinds.contains(&EdgeKind::Call) {
            "call"
        } else {
            "import"
        };
        link(kind, a, b)?;
    }
    // After the loop above, which bounds the number of edges to walk here.
    // Pairs without an edge: a link or import to a file holding nothing indexed, a link to a
    // missing anchor, and documents whose quantities conflict, match, or differ only in the bound.
    let file_of = |node: usize| current.nodes[node].file;
    let related_files = documents
        .requirement_overlaps
        .iter()
        .map(|&(a, b)| (file_of(a), file_of(b)))
        .chain(
            documents
                .bound_mismatches
                .iter()
                .map(|&(a, b, _, _)| (file_of(a), file_of(b))),
        )
        .chain(dependencies.iter().map(|d| (d.scope.file, file_of(d.from))))
        .chain(
            documents
                .numeric_conflicts
                .iter()
                .map(|c| (file_of(c.a), file_of(c.b))),
        )
        .chain(
            unresolved_links
                .iter()
                .filter_map(|l| Some((l.file, l.target_file?))),
        )
        .collect();
    let structure = analyze_structure(&current, boundary_rules, &related_files)?;
    let unindexed_files = (0..current.files.len())
        .filter(|file| !current.file_entry_nodes.contains_key(file))
        .collect();
    for d in &drift.paths {
        if d.path.len() >= 3 {
            link("stale_downstream", d.from, d.to)?;
        }
    }

    let mut used: BTreeSet<usize> = pairs.iter().flat_map(|&(_, a, b)| [a, b]).collect();
    for &(a, b, _, _) in &documents.bound_mismatches {
        used.extend([a, b]);
    }
    for c in &documents.numeric_conflicts {
        used.insert(c.a);
        used.insert(c.b);
    }
    for &(a, b) in documents
        .same_file_overlaps
        .iter()
        .chain(&documents.requirement_overlaps)
    {
        used.insert(a);
        used.insert(b);
    }
    for d in &drift.paths {
        for &n in &d.path {
            used.insert(n);
        }
    }
    for f in &principle_report.findings {
        for &n in &f.sites {
            used.insert(n);
        }
    }
    for c in &structure.cycles {
        if c.scope == "node" {
            for &n in &c.members {
                used.insert(n);
            }
        }
    }
    for v in &structure.boundary_violations {
        used.insert(v.dependent);
        used.insert(v.dependency);
    }
    for b in &structure.bottlenecks {
        used.insert(b.node);
    }
    for o in &structure.layer_orphans {
        used.insert(o.node);
    }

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
        ignored_common_strings: principle_report.ignored_common_strings,
        ignored_common_doc_grams: documents.ignored_grams,
        ignored_common_identifiers: documents.ignored_identifiers,
        sites,
        pairs,
        unresolved: unresolved.into_iter().collect(),
        unresolved_links: unresolved_links.into_iter().collect(),
        numeric_conflicts: documents.numeric_conflicts,
        same_file_overlaps: documents.same_file_overlaps,
        requirement_overlaps: documents.requirement_overlaps,
        bound_mismatches: documents.bound_mismatches,
        drift_paths: drift.paths,
        uncompared_files: drift.uncompared_files,
        unindexed_files,
        skipped_files: Vec::new(),
        principles: principle_report.findings,
        structure,
    })
}
