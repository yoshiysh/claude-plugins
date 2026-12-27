//! Deterministic analyzers operating on `GraphIr`.
//! Edges and pairs emitted here are leads for a reader, never audit verdicts.

use crate::{
    extract::markdown::slugify,
    ir::{Edge, EdgeKind, GraphIr, Layer, NodeKind},
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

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
    pub numeric_conflicts: Vec<NumericConflict>,
    pub same_file_overlaps: Vec<(usize, usize)>,
    pub drift_paths: Vec<DriftPath>,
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

fn resolve_markdown_links(ir: &mut GraphIr, unresolved: &mut BTreeSet<String>) {
    let links = std::mem::take(&mut ir.pending_links);
    for link in links {
        let (file_part, anchor_part) = match link.raw_target.split_once('#') {
            Some((f, a)) => (f, Some(a)),
            None => (link.raw_target.as_str(), None),
        };
        let target_file = if file_part.is_empty() {
            Some(link.from_file)
        } else {
            resolve_file_index(&ir.files, link.from_file, file_part)
        };
        let Some(tf) = target_file else {
            unresolved.insert(link.raw_target);
            continue;
        };
        let target_node = match anchor_part {
            Some(anchor) if !anchor.is_empty() => {
                let slug = slugify(anchor);
                ir.section_anchors
                    .get(&(tf, anchor.to_owned()))
                    .or_else(|| ir.section_anchors.get(&(tf, slug)))
                    .copied()
            }
            _ => ir.file_entry_nodes.get(&tf).copied(),
        };
        match target_node {
            Some(to) if to != link.from_node => {
                // Edge direction follows upstream -> downstream dependency:
                // if the linked target changes, `from_node` may need updating.
                ir.edges.insert(Edge {
                    kind: EdgeKind::MarkdownLink,
                    from: to,
                    to: link.from_node,
                });
            }
            Some(_) => {}
            None => {
                unresolved.insert(link.raw_target);
            }
        }
    }
}

fn compute_drift_paths(current: &GraphIr, previous: &GraphIr) -> Vec<DriftPath> {
    if previous.version_keys.is_empty() {
        return Vec::new();
    }
    let mut changed = BTreeSet::new();
    let mut unchanged = BTreeSet::new();
    for (idx, node) in current.nodes.iter().enumerate() {
        let Some(key) = node.version_key.as_deref() else {
            continue;
        };
        let Some(old_body) = previous.body_by_version_key(key) else {
            continue;
        };
        if node.body.as_deref() == Some(old_body) {
            unchanged.insert(idx);
        } else {
            changed.insert(idx);
        }
    }
    if changed.is_empty() || unchanged.is_empty() {
        return Vec::new();
    }
    let mut adj: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
    for edge in &current.edges {
        adj.entry(edge.from).or_default().push(edge.to);
    }
    let mut out = BTreeSet::new();
    for &start in &changed {
        let mut parent: BTreeMap<usize, usize> = BTreeMap::new();
        let mut queue = VecDeque::new();
        let mut visited = BTreeSet::from([start]);
        queue.push_back(start);
        while let Some(u) = queue.pop_front() {
            let Some(neighbors) = adj.get(&u) else {
                continue;
            };
            for &v in neighbors {
                if !visited.insert(v) {
                    continue;
                }
                parent.insert(v, u);
                if unchanged.contains(&v) {
                    let mut path = vec![v];
                    let mut cur = v;
                    while let Some(&p) = parent.get(&cur) {
                        path.push(p);
                        if p == start {
                            break;
                        }
                        cur = p;
                    }
                    path.reverse();
                    out.insert(DriftPath {
                        from: start,
                        to: v,
                        path,
                    });
                }
                queue.push_back(v);
            }
        }
    }
    out.into_iter().collect()
}

/// Compute candidate pairs, unresolved references, numeric conflicts, same-file overlaps,
/// and N-hop drift paths.
pub fn candidates(mut current: GraphIr, previous: &GraphIr) -> Result<Scan, String> {
    let mut unresolved = current.resolve_refs();
    resolve_markdown_links(&mut current, &mut unresolved);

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

    // Build shared-concept counts across all document nodes (`DocItem` + `DocSection`)
    // for same-file overlap and numeric conflict detection.
    let doc_nodes = current
        .nodes
        .iter()
        .filter(|n| matches!(n.kind, NodeKind::DocItem | NodeKind::DocSection))
        .count();
    let mut shared_grams: BTreeMap<(usize, usize), usize> = BTreeMap::new();
    for group in current.features.all_doc_grams.values() {
        if too_common(group.len(), doc_nodes) {
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                *shared_grams.entry((a, b)).or_default() += 1;
            }
        }
    }
    let mut shared_idents: BTreeSet<(usize, usize)> = BTreeSet::new();
    for group in current.features.doc_identifiers.values() {
        if too_common(group.len(), doc_nodes) {
            continue;
        }
        for (offset, &a) in group.iter().enumerate() {
            for &b in &group[offset + 1..] {
                shared_idents.insert((a, b));
            }
        }
    }

    let mut same_file_overlaps = BTreeSet::new();
    let mut numeric_conflicts = BTreeSet::new();
    let all_shared_pairs: BTreeSet<(usize, usize)> = shared_grams
        .keys()
        .copied()
        .chain(shared_idents.iter().copied())
        .collect();
    for (a, b) in all_shared_pairs {
        let grams = shared_grams.get(&(a, b)).copied().unwrap_or(0);
        let has_ident = shared_idents.contains(&(a, b));
        if current.nodes[a].file == current.nodes[b].file && (grams >= 2 || has_ident) {
            same_file_overlaps.insert((a, b));
        }
        if let (Some(qa), Some(qb)) = (
            current.features.doc_quantities.get(&a),
            current.features.doc_quantities.get(&b),
        ) {
            for (unit, vals_a) in qa {
                if let Some(vals_b) = qb.get(unit)
                    && vals_a != vals_b
                {
                    let va = vals_a.iter().cloned().collect::<Vec<_>>().join(",");
                    let vb = vals_b.iter().cloned().collect::<Vec<_>>().join(",");
                    numeric_conflicts.insert(NumericConflict {
                        a,
                        b,
                        unit: unit.clone(),
                        value_a: va,
                        value_b: vb,
                    });
                }
            }
        }
    }

    let drift_paths = compute_drift_paths(&current, previous);
    let stale_pairs: BTreeSet<(usize, usize)> =
        drift_paths.iter().map(|d| (d.from, d.to)).collect();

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
        let is_stale = stale_pairs.contains(&(a, b));
        let kind = if is_pr_sp {
            if is_stale {
                "changed_pr_unchanged_sp"
            } else {
                "trace"
            }
        } else if kinds.contains(&EdgeKind::MarkdownLink) {
            "doc_link"
        } else {
            "trace"
        };
        link(kind, a, b)?;
    }
    for d in &drift_paths {
        if d.path.len() >= 3 {
            link("stale_downstream", d.from, d.to)?;
        }
    }

    let mut used: BTreeSet<usize> = pairs.iter().flat_map(|&(_, a, b)| [a, b]).collect();
    for c in &numeric_conflicts {
        used.insert(c.a);
        used.insert(c.b);
    }
    for &(a, b) in &same_file_overlaps {
        used.insert(a);
        used.insert(b);
    }
    for d in &drift_paths {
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
        sites,
        pairs,
        unresolved: unresolved.into_iter().collect(),
        numeric_conflicts: numeric_conflicts.into_iter().collect(),
        same_file_overlaps: same_file_overlaps.into_iter().collect(),
        drift_paths,
    })
}
