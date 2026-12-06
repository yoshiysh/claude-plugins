//! 依存グラフの導出と分割候補の算出（`scripts/lib/checks/graph.mjs` の Rust 移植、`derive-graph` サブコマンド）。

use crate::error::InputError;
use crate::sexpr::{SExpr, named_in, parse_forms, symbols_of};
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const DECLARING: [&str; 4] = [
    "declare-const",
    "declare-fun",
    "declare-sort",
    "define-sort",
];

#[derive(Default)]
struct GraphBuilder {
    nodes: BTreeMap<String, Value>,
    edges: BTreeMap<String, Value>,
    unconfirmed: BTreeMap<String, Value>,
}

impl GraphBuilder {
    fn node(&mut self, id: String, kind: &str, location: Value) {
        self.nodes
            .entry(id.clone())
            .or_insert_with(|| json!({ "id": id, "kind": kind, "location": location }));
    }

    fn edge(&mut self, kind: &str, from: &str, to: &str, location: Value) {
        let id = format!("{kind}:{from}->{to}");
        self.edges.entry(id.clone()).or_insert_with(
            || json!({ "id": id, "from": from, "to": to, "kind": kind, "location": location }),
        );
    }

    fn unknown(&mut self, relation: String, reason: &str) {
        self.unconfirmed
            .entry(relation.clone())
            .or_insert_with(|| json!({ "relation": relation, "reason": reason }));
    }

    fn done(self) -> Value {
        let mut nodes: Vec<Value> = self.nodes.into_values().collect();
        nodes.sort_by(|a, b| {
            a["id"]
                .as_str()
                .unwrap_or("")
                .as_bytes()
                .cmp(b["id"].as_str().unwrap_or("").as_bytes())
        });
        let mut edges: Vec<Value> = self.edges.into_values().collect();
        edges.sort_by(|a, b| {
            a["id"]
                .as_str()
                .unwrap_or("")
                .as_bytes()
                .cmp(b["id"].as_str().unwrap_or("").as_bytes())
        });
        let mut unconfirmed: Vec<Value> = self.unconfirmed.into_values().collect();
        unconfirmed.sort_by(|a, b| {
            a["relation"]
                .as_str()
                .unwrap_or("")
                .as_bytes()
                .cmp(b["relation"].as_str().unwrap_or("").as_bytes())
        });
        json!({ "nodes": nodes, "edges": edges, "unconfirmed": unconfirmed })
    }
}

fn add_state_machine(g: &mut GraphBuilder, model: &Value, model_ref: &str) -> BTreeSet<String> {
    let mid = model["model_id"].as_str().unwrap_or("");
    let sm = model.get("state_machine").and_then(Value::as_object);
    let mut vars = BTreeSet::new();
    if let Some(sm) = sm {
        if let Some(vlist) = sm.get("variables").and_then(Value::as_array) {
            for (i, v) in vlist.iter().enumerate() {
                if let Some(name) = v.get("id").and_then(Value::as_str) {
                    vars.insert(name.to_string());
                    g.node(
                        format!("var:{mid}/{name}"),
                        "variable",
                        json!({ "file": model_ref, "pointer": format!("/state_machine/variables/{i}") }),
                    );
                }
            }
        }
        if let Some(tlist) = sm.get("transitions").and_then(Value::as_array) {
            for (i, tr) in tlist.iter().enumerate() {
                let at = format!("/state_machine/transitions/{i}");
                let tid = format!("tr:{mid}/{}", tr["id"].as_str().unwrap_or(""));
                g.node(
                    tid.clone(),
                    "transition",
                    json!({ "file": model_ref, "pointer": at }),
                );
                if let Some(updates) = tr.get("updates").and_then(Value::as_array) {
                    for (j, u) in updates.iter().enumerate() {
                        let uvar = u["var"].as_str().unwrap_or("");
                        if vars.contains(uvar) {
                            g.edge(
                                "write",
                                &tid,
                                &format!("var:{mid}/{uvar}"),
                                json!({ "file": model_ref, "pointer": format!("{at}/updates/{j}/var") }),
                            );
                        } else {
                            g.unknown(format!("{tid}->{uvar}"), "宣言の無い変数への更新");
                        }
                    }
                }
                let mut terms: Vec<(String, String)> = Vec::new();
                if let Some(guard) = tr.get("guard").and_then(Value::as_str) {
                    terms.push((guard.to_string(), format!("{at}/guard")));
                }
                if let Some(updates) = tr.get("updates").and_then(Value::as_array) {
                    for (j, u) in updates.iter().enumerate() {
                        if let Some(term) = u.get("term").and_then(Value::as_str) {
                            terms.push((term.to_string(), format!("{at}/updates/{j}/term")));
                        }
                    }
                }
                let empty_bound = BTreeSet::new();
                for (text, pointer) in terms {
                    match parse_forms(&text) {
                        Err(_) => g.unknown(format!("{tid}->{text}"), "項を S 式として読めない"),
                        Ok(forms) => {
                            let mut syms = Vec::new();
                            for f in &forms {
                                symbols_of(&f.node, &empty_bound, &mut syms);
                            }
                            for sym in syms {
                                if vars.contains(&sym) {
                                    g.edge(
                                        "read",
                                        &tid,
                                        &format!("var:{mid}/{sym}"),
                                        json!({ "file": model_ref, "pointer": pointer }),
                                    );
                                } else {
                                    g.unknown(
                                        format!("{tid}->{sym}"),
                                        "変数でも予約語でもない記号",
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(props) = model.get("properties").and_then(Value::as_array) {
        for (i, p) in props.iter().enumerate() {
            let pid = p["id"].as_str().unwrap_or("");
            g.node(
                format!("prop:{mid}/{pid}"),
                "property",
                json!({ "file": model_ref, "pointer": format!("/properties/{i}") }),
            );
        }
    }
    vars
}

struct SmtFileInfo {
    declared: BTreeMap<String, (usize, bool)>,
    spans: Vec<(usize, usize)>,
}

fn add_smt_file(g: &mut GraphBuilder, file_ref: &str, text: &str) -> Option<SmtFileInfo> {
    let forms = match parse_forms(text) {
        Ok(f) => f,
        Err(_) => {
            g.unknown(format!("smt:{file_ref}->{text}"), "項を S 式として読めない");
            return None;
        }
    };
    let spans: Vec<(usize, usize)> = forms.iter().map(|f| (f.start, f.end)).collect();
    let at = |n: usize| {
        let (s, e) = spans[n];
        json!({ "file": file_ref, "pointer": format!("form:{n}:{s}-{e}") })
    };
    let sym = |name: &str| format!("smt:{file_ref}#{name}");
    let mut declared: BTreeMap<String, (usize, bool)> = BTreeMap::new();

    for (n, f) in forms.iter().enumerate() {
        if let SExpr::List(items) = &f.node
            && let Some(SExpr::Atom(head)) = items.first()
            && let Some(SExpr::Atom(name)) = items.get(1)
        {
            if DECLARING.contains(&head.as_str()) {
                g.node(sym(name), "smt_declaration", at(n));
                declared.insert(name.clone(), (n, true));
            } else if head == "define-fun" {
                g.node(sym(name), "smt_definition", at(n));
                declared.insert(name.clone(), (n, false));
            }
        }
        let mut labels = Vec::new();
        named_in(&f.node, &mut labels);
        for label in labels {
            g.node(sym(&label), "smt_definition", at(n));
            declared.entry(label).or_insert((n, false));
        }
    }

    for (n, f) in forms.iter().enumerate() {
        let SExpr::List(items) = &f.node else {
            continue;
        };
        let Some(SExpr::Atom(head)) = items.first() else {
            continue;
        };
        let (from, refs) = if head == "define-fun" {
            let Some(SExpr::Atom(fn_name)) = items.get(1) else {
                continue;
            };
            let mut params = BTreeSet::new();
            if let Some(SExpr::List(plist)) = items.get(2) {
                for p in plist {
                    if let SExpr::List(pair) = p
                        && let Some(SExpr::Atom(pname)) = pair.first()
                    {
                        params.insert(pname.clone());
                    }
                }
            }
            let mut syms = Vec::new();
            for body in items.iter().skip(3) {
                symbols_of(body, &params, &mut syms);
            }
            syms.retain(|x| x != fn_name);
            (sym(fn_name), syms)
        } else if head == "assert" {
            let from = sym(&format!("assert-{n}"));
            g.node(from.clone(), "smt_assertion", at(n));
            let empty = BTreeSet::new();
            let mut syms = Vec::new();
            for body in items.iter().skip(1) {
                symbols_of(body, &empty, &mut syms);
            }
            (from, syms)
        } else {
            continue;
        };
        for r in refs {
            if declared.contains_key(&r) {
                g.edge("reference", &from, &sym(&r), at(n));
            } else {
                g.unknown(format!("{from}->{r}"), ".smt2 で宣言の無い記号");
            }
        }
    }

    Some(SmtFileInfo { declared, spans })
}

pub fn build_graph(models: &[(Value, String)], smt_files: &BTreeMap<String, String>) -> Value {
    let mut g = GraphBuilder::default();
    let mut vars_by_model: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut query_refs: BTreeSet<String> = BTreeSet::new();

    for (model, mref) in models {
        let mid = model["model_id"].as_str().unwrap_or("").to_string();
        let vars = add_state_machine(&mut g, model, mref);
        vars_by_model.insert(mid, vars);
        if let Some(props) = model.get("properties").and_then(Value::as_array) {
            for p in props {
                if let Some(qr) = p.get("query_ref").and_then(Value::as_str) {
                    query_refs.insert(qr.to_string());
                }
                if let Some(sanity) = p.get("sanity").and_then(Value::as_array) {
                    for s in sanity {
                        if let Some(qr) = s.get("query_ref").and_then(Value::as_str) {
                            query_refs.insert(qr.to_string());
                        }
                    }
                }
            }
        }
    }

    let mut parsed_smt: BTreeMap<String, SmtFileInfo> = BTreeMap::new();
    for qref in query_refs {
        if let Some(text) = smt_files.get(&qref)
            && let Some(info) = add_smt_file(&mut g, &qref, text)
        {
            parsed_smt.insert(qref, info);
        }
    }

    for (model, _) in models {
        let mid = model["model_id"].as_str().unwrap_or("");
        let Some(vars) = vars_by_model.get(mid) else {
            continue;
        };
        if let Some(props) = model.get("properties").and_then(Value::as_array) {
            for p in props {
                let pid = p["id"].as_str().unwrap_or("");
                let Some(qref) = p.get("query_ref").and_then(Value::as_str) else {
                    continue;
                };
                let Some(info) = parsed_smt.get(qref) else {
                    continue;
                };
                for (name, &(n, is_decl)) in &info.declared {
                    if is_decl && vars.contains(name) {
                        let (s, e) = info.spans[n];
                        g.edge(
                            "property",
                            &format!("prop:{mid}/{pid}"),
                            &format!("var:{mid}/{name}"),
                            json!({ "file": qref, "pointer": format!("form:{n}:{s}-{e}") }),
                        );
                    }
                }
            }
        }
    }

    g.done()
}

/// writer-merge-scc/1 による分割候補の導出。
pub fn derive_candidates(graph: &Value) -> Vec<Value> {
    let nodes = graph["nodes"].as_array().cloned().unwrap_or_default();
    let edges = graph["edges"].as_array().cloned().unwrap_or_default();

    let mut used: Vec<String> = Vec::new();
    let mut kind_of: BTreeMap<String, String> = BTreeMap::new();
    for n in &nodes {
        let id = n["id"].as_str().unwrap_or("").to_string();
        let kind = n["kind"].as_str().unwrap_or("").to_string();
        if kind == "variable" || kind == "transition" {
            used.push(id.clone());
        }
        kind_of.insert(id, kind);
    }
    let in_use: BTreeSet<String> = used.iter().cloned().collect();
    let mut parent: BTreeMap<String, String> =
        used.iter().map(|id| (id.clone(), id.clone())).collect();

    fn find(parent: &mut BTreeMap<String, String>, x: &str) -> String {
        let mut r = x.to_string();
        while parent[&r] != r {
            r = parent[&r].clone();
        }
        let mut y = x.to_string();
        while parent[&y] != r {
            let nx = parent[&y].clone();
            parent.insert(y, r.clone());
            y = nx;
        }
        r
    }

    for e in &edges {
        if e["kind"] == "write" {
            let from = e["from"].as_str().unwrap_or("");
            let to = e["to"].as_str().unwrap_or("");
            if in_use.contains(from) && in_use.contains(to) {
                let a = find(&mut parent, from);
                let b = find(&mut parent, to);
                if a != b {
                    parent.insert(a, b);
                }
            }
        }
    }

    let mut groups_set = BTreeSet::new();
    for id in &used {
        groups_set.insert(find(&mut parent, id));
    }
    let groups: Vec<String> = groups_set.into_iter().collect();
    let mut adj: BTreeMap<String, BTreeSet<String>> = groups
        .iter()
        .map(|g| (g.clone(), BTreeSet::new()))
        .collect();

    for e in &edges {
        if e["kind"] != "read" {
            continue;
        }
        let from = e["from"].as_str().unwrap_or("");
        let to = e["to"].as_str().unwrap_or("");
        if kind_of.get(from).map(String::as_str) != Some("transition")
            || kind_of.get(to).map(String::as_str) != Some("variable")
        {
            continue;
        }
        let a = find(&mut parent, to);
        let b = find(&mut parent, from);
        if a != b
            && let Some(set) = adj.get_mut(&a)
        {
            set.insert(b);
        }
    }

    // 非再帰 Tarjan SCC
    let mut index: usize = 0;
    let mut idx: BTreeMap<String, usize> = BTreeMap::new();
    let mut low: BTreeMap<String, usize> = BTreeMap::new();
    let mut stack: Vec<String> = Vec::new();
    let mut on_stack: BTreeSet<String> = BTreeSet::new();
    let mut sccs: Vec<BTreeSet<String>> = Vec::new();

    for root in &groups {
        if idx.contains_key(root) {
            continue;
        }
        let succ: Vec<String> = adj[root].iter().cloned().collect();
        let mut work: Vec<(String, Vec<String>, usize)> = vec![(root.clone(), succ, 0)];
        idx.insert(root.clone(), index);
        low.insert(root.clone(), index);
        index += 1;
        stack.push(root.clone());
        on_stack.insert(root.clone());

        while let Some(frame) = work.last_mut() {
            if frame.2 < frame.1.len() {
                let h = frame.1[frame.2].clone();
                let g_name = frame.0.clone();
                frame.2 += 1;
                if !idx.contains_key(&h) {
                    idx.insert(h.clone(), index);
                    low.insert(h.clone(), index);
                    index += 1;
                    stack.push(h.clone());
                    on_stack.insert(h.clone());
                    let h_succ: Vec<String> = adj[&h].iter().cloned().collect();
                    work.push((h, h_succ, 0));
                } else if on_stack.contains(&h) {
                    let cur_low = low[&g_name].min(idx[&h]);
                    low.insert(g_name, cur_low);
                }
                continue;
            }
            let (g_name, _, _) = work.pop().unwrap();
            if let Some(parent_frame) = work.last() {
                let p = parent_frame.0.clone();
                let new_low = low[&p].min(low[&g_name]);
                low.insert(p, new_low);
            }
            if low[&g_name] == idx[&g_name] {
                let mut comp = BTreeSet::new();
                while let Some(x) = stack.pop() {
                    on_stack.remove(&x);
                    let done = x == g_name;
                    comp.insert(x);
                    if done {
                        break;
                    }
                }
                sccs.push(comp);
            }
        }
    }

    let mut members: Vec<Vec<String>> = sccs
        .into_iter()
        .map(|comp| {
            let mut ms: Vec<String> = used
                .iter()
                .filter(|id| comp.contains(&find(&mut parent, id)))
                .cloned()
                .collect();
            ms.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
            ms
        })
        .filter(|ms| !ms.is_empty())
        .collect();
    members.sort_by(|a, b| a[0].as_bytes().cmp(b[0].as_bytes()));

    let mut owner_of: BTreeMap<String, String> = BTreeMap::new();
    let mut cands: Vec<(String, Vec<String>)> = Vec::new();
    for (i, ms) in members.into_iter().enumerate() {
        let cid = format!("C{}", i + 1);
        for n in &ms {
            owner_of.insert(n.clone(), cid.clone());
        }
        cands.push((cid, ms));
    }

    let mut strength: BTreeMap<String, BTreeMap<String, usize>> = cands
        .iter()
        .map(|(id, _)| (id.clone(), BTreeMap::new()))
        .collect();
    for e in &edges {
        let from = e["from"].as_str().unwrap_or("");
        let to = e["to"].as_str().unwrap_or("");
        let (Some(a), Some(b)) = (owner_of.get(from), owner_of.get(to)) else {
            continue;
        };
        if a == b {
            continue;
        }
        *strength.get_mut(a).unwrap().entry(b.clone()).or_insert(0) += 1;
        *strength.get_mut(b).unwrap().entry(a.clone()).or_insert(0) += 1;
    }

    cands
        .into_iter()
        .map(|(cid, nodes_of)| {
            let st_to: Vec<Value> = strength[&cid]
                .iter()
                .map(|(other, &n)| json!({ "candidate_id": other, "edges": n }))
                .collect();
            json!({ "id": cid, "nodes": nodes_of, "strength_to": st_to })
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRefEntry {
    model: Value,
    #[serde(rename = "ref")]
    model_ref: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeriveGraphInput {
    models: Vec<ModelRefEntry>,
    #[serde(default)]
    smt_files: BTreeMap<String, String>,
}

/// `derive-graph` サブコマンド。
pub fn run_derive_graph(input: Value) -> Result<Value, InputError> {
    let parsed: DeriveGraphInput = types::parse(input)?;
    let pairs: Vec<(Value, String)> = parsed
        .models
        .into_iter()
        .map(|e| (e.model, e.model_ref))
        .collect();
    let graph = build_graph(&pairs, &parsed.smt_files);
    let candidates = derive_candidates(&graph);
    Ok(json!({
        "graph": graph,
        "candidates": candidates,
        "criteria": { "algorithm": "writer-merge-scc/1" },
    }))
}
