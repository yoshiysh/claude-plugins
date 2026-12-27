//! Deterministic structural and dependency graph diagnostics operating on `GraphIr`.
//!
//! Includes:
//! - Cycle detection (Tarjan SCC) at both node and file levels (`Certainty::Fact` equivalent).
//! - Layer / module boundary violations (`BoundaryRule` + built-in `Impl -> Test` rule).
//! - Hub and bottleneck ranking by multi-layer downstream reach and fan-in/fan-out.
//! - Cross-layer coverage orphans (unimplemented specs, undocumented public impls, untested public impls).

use crate::{
    ir::{BoundaryRule, EdgeKind, GraphIr, Layer, NodeKind},
    path,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, VecDeque};

const MAX_BOTTLENECKS: usize = 20;

/// Strongly connected component of size >= 2 representing a dependency cycle.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Cycle {
    pub scope: &'static str,
    pub members: Vec<usize>,
}

/// Confirmed dependency edge violating a configured `BoundaryRule` or built-in layer rule.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct BoundaryViolation {
    pub dependent: usize,
    pub dependency: usize,
    pub rule: String,
    pub detail: String,
}

/// Node ranked by cross-layer change impact (downstream reach) and coupling (fan-in / fan-out).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Bottleneck {
    pub node: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub downstream_reach: usize,
    pub downstream_layers: usize,
}

/// Cross-layer coverage gap candidate.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct LayerOrphan {
    pub kind: &'static str,
    pub node: usize,
    pub detail: String,
}

/// Aggregate structural diagnostics emitted in `Scan::structure`.
#[derive(Debug, Default, Serialize)]
pub struct StructureReport {
    pub cycles: Vec<Cycle>,
    pub boundary_violations: Vec<BoundaryViolation>,
    pub bottlenecks: Vec<Bottleneck>,
    pub layer_orphans: Vec<LayerOrphan>,
}

/// Tarjan's strongly connected components algorithm returning all SCCs of size >= 2.
fn find_sccs(vertex_count: usize, adj: &BTreeMap<usize, BTreeSet<usize>>) -> Vec<Vec<usize>> {
    struct State<'a> {
        adj: &'a BTreeMap<usize, BTreeSet<usize>>,
        index: usize,
        indices: Vec<Option<usize>>,
        lowlink: Vec<usize>,
        on_stack: Vec<bool>,
        stack: Vec<usize>,
        sccs: Vec<Vec<usize>>,
    }

    fn strongconnect(v: usize, st: &mut State<'_>) {
        st.indices[v] = Some(st.index);
        st.lowlink[v] = st.index;
        st.index += 1;
        st.stack.push(v);
        st.on_stack[v] = true;

        if let Some(neighbors) = st.adj.get(&v) {
            for &w in neighbors {
                if st.indices[w].is_none() {
                    strongconnect(w, st);
                    st.lowlink[v] = st.lowlink[v].min(st.lowlink[w]);
                } else if st.on_stack[w] {
                    st.lowlink[v] = st.lowlink[v].min(st.indices[w].unwrap());
                }
            }
        }

        if st.lowlink[v] == st.indices[v].unwrap() {
            let mut component = Vec::new();
            while let Some(w) = st.stack.pop() {
                st.on_stack[w] = false;
                component.push(w);
                if w == v {
                    break;
                }
            }
            if component.len() >= 2 {
                component.sort_unstable();
                st.sccs.push(component);
            }
        }
    }

    let mut st = State {
        adj,
        index: 0,
        indices: vec![None; vertex_count],
        lowlink: vec![0; vertex_count],
        on_stack: vec![false; vertex_count],
        stack: Vec::new(),
        sccs: Vec::new(),
    };
    for v in 0..vertex_count {
        if st.indices[v].is_none() && adj.contains_key(&v) {
            strongconnect(v, &mut st);
        }
    }
    st.sccs.sort();
    st.sccs
}

fn path_matches_prefix(normalized_path: &str, raw_prefix: &str) -> bool {
    let prefix = path::normalize(raw_prefix);
    let prefix = prefix.trim_end_matches('/');
    if prefix.is_empty() {
        return false;
    }
    normalized_path == prefix
        || normalized_path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
        || normalized_path.contains(&format!("/{prefix}/"))
        || normalized_path.ends_with(&format!("/{prefix}"))
}

fn bfs_reach(start: usize, adj: &BTreeMap<usize, BTreeSet<usize>>) -> BTreeSet<usize> {
    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    for &n in adj.get(&start).into_iter().flatten() {
        if visited.insert(n) {
            queue.push_back(n);
        }
    }
    while let Some(u) = queue.pop_front() {
        for &v in adj.get(&u).into_iter().flatten() {
            if v != start && visited.insert(v) {
                queue.push_back(v);
            }
        }
    }
    visited
}

/// Run structural diagnostics on `ir`.
pub fn analyze_structure(ir: &GraphIr, boundary_rules: &[BoundaryRule]) -> StructureReport {
    let node_count = ir.nodes.len();
    let file_count = ir.files.len();

    let mut forward_adj: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    let mut reverse_adj: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
    let mut file_adj: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();

    for edge in &ir.edges {
        forward_adj.entry(edge.from).or_default().insert(edge.to);
        reverse_adj.entry(edge.to).or_default().insert(edge.from);
        let from_file = ir.nodes[edge.from].file;
        let to_file = ir.nodes[edge.to].file;
        if from_file != to_file {
            file_adj.entry(from_file).or_default().insert(to_file);
        }
    }

    // 1. Cycles (node-level and file-level Tarjan SCC).
    let mut cycles = Vec::new();
    for members in find_sccs(node_count, &forward_adj) {
        cycles.push(Cycle {
            scope: "node",
            members,
        });
    }
    for members in find_sccs(file_count, &file_adj) {
        cycles.push(Cycle {
            scope: "file",
            members,
        });
    }
    cycles.sort();

    // 2. Boundary violations (configured rules + built-in Impl -> Test rule).
    // Note: in `ir.edges`, `edge.from` is the dependency (upstream) and `edge.to` is the dependent (downstream).
    let norm_files: Vec<String> = ir.files.iter().map(|f| path::normalize(f)).collect();
    let mut violations = BTreeSet::new();
    for edge in &ir.edges {
        let dependency = edge.from;
        let dependent = edge.to;
        if ir.nodes[dependent].layer == Layer::Impl
            && ir.nodes[dependency].layer == Layer::Test
            && matches!(edge.kind, EdgeKind::Call | EdgeKind::Import)
        {
            violations.insert(BoundaryViolation {
                dependent,
                dependency,
                rule: "builtin:impl_depends_on_test".into(),
                detail: format!(
                    "impl `{}` depends on test `{}`",
                    ir.nodes[dependent].name, ir.nodes[dependency].name
                ),
            });
        }
        let dep_file = &norm_files[ir.nodes[dependent].file];
        let target_file = &norm_files[ir.nodes[dependency].file];
        if dep_file == target_file {
            continue;
        }
        for rule in boundary_rules {
            if path_matches_prefix(dep_file, &rule.from_prefix)
                && path_matches_prefix(target_file, &rule.forbidden_target_prefix)
            {
                let label = format!("{} -> {}", rule.from_prefix, rule.forbidden_target_prefix);
                let reason = rule
                    .reason
                    .as_deref()
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                violations.insert(BoundaryViolation {
                    dependent,
                    dependency,
                    rule: label,
                    detail: format!("{dep_file} depends on {target_file}{reason}"),
                });
            }
        }
    }

    // 3. Hub and bottleneck ranking (downstream reach across layers + fan-in/fan-out).
    let mut bottlenecks = Vec::new();
    for node in 0..node_count {
        let fan_in = forward_adj.get(&node).map_or(0, BTreeSet::len);
        let fan_out = reverse_adj.get(&node).map_or(0, BTreeSet::len);
        if fan_in == 0 && fan_out == 0 {
            continue;
        }
        let reached = bfs_reach(node, &forward_adj);
        let downstream_reach = reached.len();
        if downstream_reach < 2 && fan_in < 2 && fan_in + fan_out < 4 {
            continue;
        }
        let mut layers = BTreeSet::from([ir.nodes[node].layer]);
        for &r in &reached {
            layers.insert(ir.nodes[r].layer);
        }
        bottlenecks.push(Bottleneck {
            node,
            fan_in,
            fan_out,
            downstream_reach,
            downstream_layers: layers.len(),
        });
    }
    bottlenecks.sort_by(|a, b| {
        b.downstream_layers
            .cmp(&a.downstream_layers)
            .then_with(|| b.downstream_reach.cmp(&a.downstream_reach))
            .then_with(|| b.fan_in.cmp(&a.fan_in))
            .then_with(|| (b.fan_in + b.fan_out).cmp(&(a.fan_in + a.fan_out)))
            .then_with(|| a.node.cmp(&b.node))
    });
    bottlenecks.truncate(MAX_BOTTLENECKS);

    // 4. Cross-layer coverage orphans.
    let has_docs = ir.nodes.iter().any(|n| n.kind.is_doc());
    let has_impl = ir.nodes.iter().any(|n| n.layer == Layer::Impl);
    let has_tests = ir.nodes.iter().any(|n| n.layer == Layer::Test);
    let mut layer_orphans = Vec::new();

    for (idx, node) in ir.nodes.iter().enumerate() {
        if node.layer == Layer::Spec && node.kind == NodeKind::DocItem && (has_impl || has_tests) {
            let reached = bfs_reach(idx, &forward_adj);
            let reaches_code = reached
                .iter()
                .any(|&r| matches!(ir.nodes[r].layer, Layer::Impl | Layer::Test));
            if !reaches_code {
                layer_orphans.push(LayerOrphan {
                    kind: "spec_without_impl_or_test",
                    node: idx,
                    detail: format!(
                        "spec item `{}` does not reach any impl or test node",
                        node.name
                    ),
                });
            }
        }
        if node.layer == Layer::Impl && node.kind == NodeKind::Symbol && node.is_public {
            if has_docs {
                let upstream = bfs_reach(idx, &reverse_adj);
                let has_doc_ancestor = upstream.iter().any(|&u| ir.nodes[u].kind.is_doc());
                if !has_doc_ancestor {
                    layer_orphans.push(LayerOrphan {
                        kind: "impl_without_doc",
                        node: idx,
                        detail: format!(
                            "public impl `{}` is not linked to any document node",
                            node.name
                        ),
                    });
                }
            }
            if has_tests {
                let downstream = bfs_reach(idx, &forward_adj);
                let reaches_test = downstream.iter().any(|&d| ir.nodes[d].layer == Layer::Test);
                if !reaches_test {
                    layer_orphans.push(LayerOrphan {
                        kind: "impl_without_test",
                        node: idx,
                        detail: format!("public impl `{}` does not reach any test node", node.name),
                    });
                }
            }
        }
    }
    layer_orphans.sort();

    StructureReport {
        cycles,
        boundary_violations: violations.into_iter().collect(),
        bottlenecks,
        layer_orphans,
    }
}
