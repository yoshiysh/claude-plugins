//! Deterministic analyzers operating on `GraphIr`.
//! Edges and pairs emitted here are leads for a reader, never audit verdicts.

use crate::{
    extract::markdown::slugify,
    ir::{Edge, EdgeKind, GraphIr, Layer, NodeKind, Scope},
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, VecDeque, btree_map::Entry};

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
}

/// Output payload for `audit-cli.mjs candidates`.
#[derive(Debug, Serialize)]
pub struct Scan {
    pub mode: &'static str,
    pub files: Vec<String>,
    pub indexed: usize,
    pub ignored_common_grams: usize,
    pub ignored_common_integers: usize,
    /// 4-char windows and identifiers skipped when comparing document nodes for
    /// `numeric_conflicts` and `same_file_overlaps`.
    pub ignored_common_doc_grams: usize,
    pub ignored_common_identifiers: usize,
    pub sites: BTreeMap<usize, Site>,
    pub pairs: BTreeSet<(&'static str, usize, usize)>,
    pub unresolved: Vec<String>,
    pub unresolved_links: Vec<UnresolvedLink>,
    pub numeric_conflicts: Vec<NumericConflict>,
    pub same_file_overlaps: Vec<(usize, usize)>,
    pub drift_paths: Vec<DriftPath>,
    /// Files whose sections were not compared because no single `previous` file matches them
    /// (always empty without `previous`).
    pub uncompared_files: Vec<usize>,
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

fn too_common(shared: usize, total: usize) -> bool {
    shared > (total / 2).clamp(4, 32)
}

fn normalize_rel_path(from_file: &str, rel: &str) -> String {
    let base_dir = match from_file.rsplit_once(['/', '\\']) {
        Some((dir, _)) => dir,
        None => "",
    };
    let mut parts: Vec<&str> = Vec::new();
    let combined = if rel.starts_with('/') || base_dir.is_empty() {
        rel.to_owned()
    } else {
        format!("{base_dir}/{rel}")
    };
    for seg in combined.split(['/', '\\']) {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

fn resolve_file_index(files: &[String], from_file: usize, file_part: &str) -> Option<usize> {
    let normalized = normalize_rel_path(&files[from_file], file_part);
    if let Some(idx) = files
        .iter()
        .position(|f| normalize_rel_path("", f) == normalized)
    {
        return Some(idx);
    }
    let suffix = format!("/{normalized}");
    let mut suffix_matches = files
        .iter()
        .enumerate()
        .filter(|(_, f)| {
            let nf = normalize_rel_path("", f);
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

/// Resolved markdown link: a change anywhere in `scope` may require updating `from`.
struct DocLink {
    scope: Scope,
    from: usize,
}

fn resolve_link(ir: &GraphIr, from_file: usize, raw: &str) -> Result<Scope, LinkFailure> {
    let (file_part, anchor) = raw.split_once('#').unwrap_or((raw, ""));
    let file = if file_part.is_empty() {
        from_file
    } else {
        resolve_file_index(&ir.files, from_file, &percent_decode(file_part))
            .ok_or(LinkFailure::FileNotInTargets)?
    };
    if anchor.is_empty() {
        return Ok(Scope {
            file,
            start: 1,
            end: usize::MAX,
            node: ir.nodes.iter().position(|n| n.file == file),
        });
    }
    let anchor = percent_decode(anchor);
    let slug = slugify(&anchor);
    ir.anchors
        .get(&(file, anchor))
        .or_else(|| ir.anchors.get(&(file, slug)))
        .copied()
        .ok_or(LinkFailure::AnchorNotFound)
}

/// Resolve pending links, adding one edge per link from the node representing its target.
fn resolve_markdown_links(ir: &mut GraphIr) -> (Vec<DocLink>, BTreeSet<UnresolvedLink>) {
    let mut resolved = Vec::new();
    let mut unresolved = BTreeSet::new();
    for link in std::mem::take(&mut ir.pending_links) {
        let from = link.from_node;
        let from_file = ir.nodes[from].file;
        match resolve_link(ir, from_file, &link.raw_target) {
            Ok(scope) => {
                let own_file = scope.file == from_file && scope.end == usize::MAX;
                if !own_file {
                    if let Some(node) = scope.node.filter(|&node| node != from) {
                        // Upstream -> downstream: if the linked target changes, `from` may be stale.
                        ir.edges.insert(Edge {
                            kind: EdgeKind::MarkdownLink,
                            from: node,
                            to: from,
                        });
                    }
                    resolved.push(DocLink { scope, from });
                }
            }
            Err(reason) => {
                unresolved.insert(UnresolvedLink {
                    file: from_file,
                    line: link.line,
                    target: link.raw_target,
                    reason,
                });
            }
        }
    }
    (resolved, unresolved)
}

fn strip_code_extension(path: &str) -> &str {
    for ext in crate::extract::code::SUPPORTED_EXTENSIONS {
        if let Some(stem) = path.strip_suffix(ext) {
            return stem;
        }
    }
    path
}

fn resolve_code_file_by_specifier(
    files: &[String],
    from_file: usize,
    raw_specifier: &str,
) -> Option<usize> {
    if raw_specifier.starts_with('.') || raw_specifier.contains('/') {
        if let Some(idx) = resolve_file_index(files, from_file, raw_specifier) {
            return Some(idx);
        }
        let target_stem =
            strip_code_extension(&normalize_rel_path(&files[from_file], raw_specifier)).to_owned();
        let mut matches = files
            .iter()
            .enumerate()
            .filter(|&(i, f)| {
                i != from_file && strip_code_extension(&normalize_rel_path("", f)) == target_stem
            })
            .map(|(i, _)| i);
        let first = matches.next()?;
        if matches.next().is_none() {
            return Some(first);
        }
        return None;
    }

    let tokens: BTreeSet<&str> = raw_specifier
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|w| {
            !w.is_empty()
                && !matches!(
                    *w,
                    "use" | "pub" | "crate" | "super" | "self" | "mod" | "import" | "from" | "as"
                )
        })
        .collect();
    let mut matches = files
        .iter()
        .enumerate()
        .filter(|&(i, f)| {
            if i == from_file || f.ends_with(".md") {
                return false;
            }
            let base = f.rsplit(['/', '\\']).next().unwrap_or(f);
            let stem = strip_code_extension(base);
            tokens.contains(stem)
        })
        .map(|(i, _)| i);
    let first = matches.next()?;
    if matches.next().is_none() {
        return Some(first);
    }
    None
}

fn resolve_code_edges(ir: &mut GraphIr, unresolved: &mut BTreeSet<String>) {
    // 1. Function/method calls (`callee -> caller`).
    for call in std::mem::take(&mut ir.pending_calls) {
        if let Some(targets) = ir.symbol_defs.get(&call.callee_name) {
            for &callee_node in targets {
                if callee_node != call.caller_node {
                    ir.edges.insert(Edge {
                        kind: EdgeKind::Call,
                        from: callee_node,
                        to: call.caller_node,
                    });
                }
            }
        }
    }

    // 2. Module/file imports (`imported_file_entry -> importer_file_entry`).
    for imp in std::mem::take(&mut ir.pending_imports) {
        let Some(&importer_entry) = ir.file_entry_nodes.get(&imp.importer_file) else {
            continue;
        };
        if let Some(target_file) =
            resolve_code_file_by_specifier(&ir.files, imp.importer_file, &imp.raw_specifier)
            && let Some(&imported_entry) = ir.file_entry_nodes.get(&target_file)
            && imported_entry != importer_entry
        {
            ir.edges.insert(Edge {
                kind: EdgeKind::Import,
                from: imported_entry,
                to: importer_entry,
            });
        }
    }

    // 3. Cross-layer bridges from code comments referencing doc IDs (`doc_node -> code_node`).
    for r in std::mem::take(&mut ir.pending_doc_refs) {
        if let Some(&doc_node) = ir.definitions.get(&r.doc_id) {
            if doc_node != r.code_node {
                ir.edges.insert(Edge {
                    kind: EdgeKind::CrossLayerBridge,
                    from: doc_node,
                    to: r.code_node,
                });
            }
        } else {
            unresolved.insert(r.doc_id);
        }
    }

    // 4. Cross-layer bridges from doc backtick identifiers matching code symbols or code files.
    let mut bridge_edges = Vec::new();
    for (ident, doc_nodes) in &ir.features.doc_identifiers {
        if let Some(sym_nodes) = ir.symbol_defs.get(ident) {
            for &doc_node in doc_nodes {
                for &sym_node in sym_nodes {
                    if doc_node != sym_node {
                        bridge_edges.push(Edge {
                            kind: EdgeKind::CrossLayerBridge,
                            from: doc_node,
                            to: sym_node,
                        });
                    }
                }
            }
        }
        if !ident.ends_with(".md")
            && let Some(first_doc) = doc_nodes.first().copied()
            && let Some(target_file) =
                resolve_file_index(&ir.files, ir.nodes[first_doc].file, ident)
            && !ir.files[target_file].ends_with(".md")
            && let Some(&code_entry) = ir.file_entry_nodes.get(&target_file)
        {
            for &doc_node in doc_nodes {
                if doc_node != code_entry {
                    bridge_edges.push(Edge {
                        kind: EdgeKind::CrossLayerBridge,
                        from: doc_node,
                        to: code_entry,
                    });
                }
            }
        }
    }
    for edge in bridge_edges {
        ir.edges.insert(edge);
    }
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

struct Drift {
    paths: Vec<DriftPath>,
    uncompared_files: Vec<usize>,
}

fn compute_drift(
    current: &GraphIr,
    previous: &GraphIr,
    links: &[DocLink],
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
            NodeKind::DocSection => match files.get(&node.file) {
                Some(&file) => {
                    old_by_file_key.get(&(file, node.kind, node.name.as_str(), node.occurrence))
                }
                None => {
                    uncompared.insert(node.file);
                    None
                }
            },
            NodeKind::Symbol | NodeKind::TypeDef | NodeKind::ConstDef => {
                files.get(&node.file).and_then(|&file| {
                    old_by_file_key.get(&(file, node.kind, node.name.as_str(), node.occurrence))
                })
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
    let mut adj: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    for edge in &current.edges {
        adj.entry(edge.from).or_default().insert(edge.to);
    }
    for DocLink { scope, from } in links {
        for (idx, node) in current.nodes.iter().enumerate() {
            if node.file == scope.file && node.start <= scope.end && scope.start <= node.end {
                budget.spend()?;
                adj.entry(idx).or_default().insert(*from);
            }
        }
    }
    for &start in &changed {
        let mut parent: BTreeMap<usize, usize> = BTreeMap::new();
        let mut queue = VecDeque::from([start]);
        let mut visited = BTreeSet::from([start]);
        while let Some(u) = queue.pop_front() {
            for &v in adj.get(&u).into_iter().flatten() {
                budget.spend()?;
                if !visited.insert(v) {
                    continue;
                }
                parent.insert(v, u);
                queue.push_back(v);
                if unchanged.contains(&v) {
                    let mut path = vec![v];
                    while let Some(&p) = parent.get(path.last().unwrap()) {
                        path.push(p);
                    }
                    path.reverse();
                    drift.paths.push(DriftPath {
                        from: start,
                        to: v,
                        path,
                    });
                    check_candidates(drift.paths.len())?;
                }
            }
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
        if too_common(group.len(), total) {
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

    let mut out = DocComparison {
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
        for (unit, vals_a) in qa {
            if let Some(vals_b) = qb.get(unit)
                && vals_a != vals_b
            {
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
/// and N-hop drift paths.
pub fn candidates(mut current: GraphIr, previous: &GraphIr) -> Result<Scan, String> {
    let mut unresolved = current.resolve_refs();
    let (doc_links, unresolved_links) = resolve_markdown_links(&mut current);
    resolve_code_edges(&mut current, &mut unresolved);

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

    let documents = compare_documents(&current)?;
    let drift = compute_drift(&current, previous, &doc_links)?;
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
    for d in &drift.paths {
        if d.path.len() >= 3 {
            link("stale_downstream", d.from, d.to)?;
        }
    }

    let mut used: BTreeSet<usize> = pairs.iter().flat_map(|&(_, a, b)| [a, b]).collect();
    for c in &documents.numeric_conflicts {
        used.insert(c.a);
        used.insert(c.b);
    }
    for &(a, b) in &documents.same_file_overlaps {
        used.insert(a);
        used.insert(b);
    }
    for d in &drift.paths {
        for &n in &d.path {
            used.insert(n);
        }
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
        ignored_common_doc_grams: documents.ignored_grams,
        ignored_common_identifiers: documents.ignored_identifiers,
        sites,
        pairs,
        unresolved: unresolved.into_iter().collect(),
        unresolved_links: unresolved_links.into_iter().collect(),
        numeric_conflicts: documents.numeric_conflicts,
        same_file_overlaps: documents.same_file_overlaps,
        drift_paths: drift.paths,
        uncompared_files: drift.uncompared_files,
    })
}
