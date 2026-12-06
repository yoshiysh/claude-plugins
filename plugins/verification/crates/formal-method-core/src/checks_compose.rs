//! 分割と合成の照合（`scripts/lib/checks/compose.mjs` の Rust 移植、`check-compose` サブコマンド）。

use crate::error::InputError;
use crate::schema;
use crate::sexpr::smt_violations;
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelSummary {
    id: String,
    property_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckComposeInput {
    partitions: Value,
    candidates: Vec<Value>,
    graph: Value,
    models: Vec<ModelSummary>,
    #[serde(default)]
    known_requirement_ids: Vec<String>,
    #[serde(default)]
    smt_files: BTreeMap<String, String>,
}

fn defect(kind: &str, code: String, text: String) -> Value {
    json!({ "kind": kind, "code": code, "text": text })
}

fn as_id(prefix: &str, model_id: &str, x: &str) -> String {
    if x.starts_with(&format!("{prefix}:")) {
        x.to_string()
    } else {
        format!("{prefix}:{model_id}/{x}")
    }
}

fn owner_map(parts: &[Value]) -> BTreeMap<String, String> {
    let mut owner = BTreeMap::new();
    for p in parts {
        let pid = p["id"].as_str().unwrap_or("");
        let mid = p["model_id"].as_str().unwrap_or("");
        if let Some(vars) = p.get("owns_variables").and_then(Value::as_array) {
            for v in vars.iter().filter_map(Value::as_str) {
                owner.insert(as_id("var", mid, v), pid.to_string());
            }
        }
        if let Some(trs) = p.get("transitions").and_then(Value::as_array) {
            for t in trs.iter().filter_map(Value::as_str) {
                owner.insert(as_id("tr", mid, t), pid.to_string());
            }
        }
    }
    owner
}

fn correspondence(graph: &Value, parts: &[Value]) -> Value {
    let owner = owner_map(parts);
    let mut matched = Vec::new();
    let mut unmatched = Vec::new();
    if let Some(nodes) = graph.get("nodes").and_then(Value::as_array) {
        for n in nodes {
            let kind = n["kind"].as_str().unwrap_or("");
            if kind != "variable" && kind != "transition" {
                continue;
            }
            let nid = n["id"].as_str().unwrap_or("");
            if let Some(pid) = owner.get(nid) {
                matched.push(json!({ "element": nid, "to": [pid] }));
            } else {
                unmatched.push(json!(nid));
            }
        }
    }
    json!({ "matched": matched, "unmatched": unmatched, "excluded": [] })
}

fn has_cycle(dep: &BTreeMap<String, BTreeSet<String>>) -> bool {
    let mut visiting = BTreeSet::new();
    let mut done = BTreeSet::new();
    fn dfs(
        p: &str,
        dep: &BTreeMap<String, BTreeSet<String>>,
        visiting: &mut BTreeSet<String>,
        done: &mut BTreeSet<String>,
    ) -> bool {
        if done.contains(p) {
            return false;
        }
        if visiting.contains(p) {
            return true;
        }
        visiting.insert(p.to_string());
        if let Some(nexts) = dep.get(p) {
            for q in nexts {
                if dfs(q, dep, visiting, done) {
                    return true;
                }
            }
        }
        visiting.remove(p);
        done.insert(p.to_string());
        false
    }
    for p in dep.keys() {
        if dfs(p, dep, &mut visiting, &mut done) {
            return true;
        }
    }
    false
}

fn check_compose_query(
    x: &Value,
    kind: &str,
    smt_files: &BTreeMap<String, String>,
    smt_bad: &mut BTreeMap<String, Vec<String>>,
    out: &mut Vec<Value>,
) {
    let id = x["id"].as_str().unwrap_or("");
    let qref = x["query_ref"].as_str().unwrap_or("");
    match smt_files.get(qref) {
        None => {
            out.push(defect(
                "reference",
                format!("{kind}-query:{id}"),
                format!("{id} の query {qref} が無い"),
            ));
            smt_bad.insert(qref.to_string(), vec!["ファイルが無い".to_string()]);
        }
        Some(text) => {
            let v = smt_violations(text);
            if !v.is_empty() {
                smt_bad.insert(qref.to_string(), v.clone());
                for s in v {
                    out.push(defect(
                        "syntax",
                        format!("smt:{qref}"),
                        format!("{qref}: {s}"),
                    ));
                }
            }
        }
    }
}

/// `check-compose` サブコマンド。
pub fn run_check_compose(input: Value) -> Result<Value, InputError> {
    let parsed: CheckComposeInput = types::parse(input)?;
    let data = &parsed.partitions;
    let mut out: Vec<Value> = Vec::new();
    let mut smt_bad: BTreeMap<String, Vec<String>> = BTreeMap::new();

    let cand_ids: Vec<String> = parsed
        .candidates
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(String::from))
        .collect();
    let decisions = data
        .get("decisions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let decided: Vec<String> = decisions
        .iter()
        .filter_map(|d| {
            d.get("candidate_id")
                .and_then(Value::as_str)
                .map(String::from)
        })
        .collect();

    for cid in &cand_ids {
        if decided.iter().filter(|x| *x == cid).count() != 1 {
            out.push(defect(
                "other",
                format!("decision:{cid}"),
                format!("候補 {cid} の判断がちょうど 1 つでない"),
            ));
        }
    }
    for did in &decided {
        if !cand_ids.contains(did) {
            out.push(defect(
                "reference",
                format!("decision-unknown:{did}"),
                format!("判断が候補に無い {did} を指す"),
            ));
        }
    }

    let parts = data
        .get("parts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let corr = correspondence(&parsed.graph, &parts);

    if data.get("adopted") != Some(&json!(true)) {
        return Ok(json!({
            "ok": out.is_empty(),
            "defects": out,
            "correspondence": corr,
            "smt_bad": smt_bad,
        }));
    }

    let node_ids: BTreeSet<String> = parsed
        .graph
        .get("nodes")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|n| n.get("id").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let model_props: BTreeMap<String, BTreeSet<String>> = parsed
        .models
        .iter()
        .map(|m| (m.id.clone(), m.property_ids.iter().cloned().collect()))
        .collect();
    let known_req_ids: BTreeSet<String> = parsed.known_requirement_ids.into_iter().collect();

    let mut part_ids = BTreeSet::new();
    let mut part_model: BTreeMap<String, String> = BTreeMap::new();
    let mut owned_by: BTreeMap<String, String> = BTreeMap::new();

    for p in &parts {
        let pid = p["id"].as_str().unwrap_or("");
        let mid = p["model_id"].as_str().unwrap_or("");
        if !part_ids.insert(pid.to_string()) {
            out.push(defect(
                "other",
                format!("part-dup:{pid}"),
                format!("部分の id {pid} が重なる"),
            ));
        }
        part_model.insert(pid.to_string(), mid.to_string());
        if !model_props.contains_key(mid) {
            out.push(defect(
                "reference",
                format!("part-model:{pid}"),
                format!("部分 {pid} の model_id {mid} のモデルが無い"),
            ));
        }
        let mut elems: Vec<(&str, &str)> = Vec::new();
        if let Some(vs) = p.get("owns_variables").and_then(Value::as_array) {
            for v in vs.iter().filter_map(Value::as_str) {
                elems.push(("var", v));
            }
        }
        if let Some(ts) = p.get("transitions").and_then(Value::as_array) {
            for t in ts.iter().filter_map(Value::as_str) {
                elems.push(("tr", t));
            }
        }
        for (prefix, x) in elems {
            let full = as_id(prefix, mid, x);
            let what = if prefix == "var" { "変数" } else { "遷移" };
            if !node_ids.contains(&full) {
                out.push(defect(
                    "reference",
                    format!("part-{prefix}:{pid}:{x}"),
                    format!("部分 {pid} の{what} {x} が graph に無い"),
                ));
            }
            if !full.starts_with(&format!("{prefix}:{mid}/")) {
                out.push(defect(
                    "reference",
                    format!("part-foreign:{pid}:{x}"),
                    format!("部分 {pid} の{what} {x} が model_id {mid} のモデルの要素でない"),
                ));
            }
            if let Some(prev) = owned_by.get(&full)
                && prev != pid
            {
                out.push(defect(
                    "other",
                    format!("part-overlap:{full}"),
                    format!("{what} {full} を部分 {prev} と {pid} が持つ"),
                ));
            } else {
                owned_by.insert(full, pid.to_string());
            }
        }
    }

    let contracts = data
        .get("contracts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let contract_map: BTreeMap<String, &Value> = contracts
        .iter()
        .filter_map(|k| {
            k.get("id")
                .and_then(Value::as_str)
                .map(|s| (s.to_string(), k))
        })
        .collect();

    let owner = owner_map(&parts);
    let crossing: Vec<String> = parsed
        .graph
        .get("edges")
        .and_then(Value::as_array)
        .map(|es| {
            es.iter()
                .filter(|e| {
                    let f = e["from"].as_str().unwrap_or("");
                    let t = e["to"].as_str().unwrap_or("");
                    match (owner.get(f), owner.get(t)) {
                        (Some(a), Some(b)) => a != b,
                        _ => false,
                    }
                })
                .filter_map(|e| e.get("id").and_then(Value::as_str).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let boundaries = data
        .get("boundaries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let bounded: BTreeSet<String> = boundaries
        .iter()
        .filter_map(|b| b.get("edge_id").and_then(Value::as_str).map(String::from))
        .collect();

    for eid in &crossing {
        if !bounded.contains(eid) {
            out.push(defect(
                "other",
                format!("boundary-missing:{eid}"),
                format!("部分を跨ぐ辺 {eid} に境界が無い"),
            ));
        }
    }

    let basis_other = schema::role("basis_other_part");
    let basis_known = schema::role("basis_known_req");
    let basis_joint = schema::role("basis_joint_invariant");
    let mut dep: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

    for b in &boundaries {
        let eid = b["edge_id"].as_str().unwrap_or("");
        let producer = b["producer"].as_str().unwrap_or("");
        let consumer = b["consumer"].as_str().unwrap_or("");
        if !crossing.iter().any(|x| x == eid) {
            out.push(defect(
                "reference",
                format!("boundary-edge:{eid}"),
                format!("境界の edge_id {eid} が部分を跨ぐ辺でない"),
            ));
        }
        if !part_ids.contains(producer) || !part_ids.contains(consumer) {
            out.push(defect(
                "reference",
                format!("boundary-part:{eid}"),
                format!("境界 {eid} の producer・consumer が部分に無い"),
            ));
        }
        let basis = &b["assumption_basis"];
        let bkind = basis.get("kind").and_then(Value::as_str).unwrap_or("");
        if bkind == basis_other {
            let cid = basis
                .get("contract_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Some(k) = contract_map.get(cid) {
                let kpart = k["part_id"].as_str().unwrap_or("");
                dep.entry(consumer.to_string())
                    .or_default()
                    .insert(kpart.to_string());
            } else {
                out.push(defect(
                    "reference",
                    format!("basis-contract:{eid}"),
                    format!("境界 {eid} の前提の出どころの契約 {cid} が無い"),
                ));
            }
        } else if bkind == basis_known {
            let krid = basis
                .get("known_requirement_id")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !known_req_ids.contains(krid) {
                out.push(defect(
                    "reference",
                    format!("basis-known:{eid}"),
                    format!("境界 {eid} の known_requirement {krid} が依頼に無い"),
                ));
            }
        } else if bkind == basis_joint {
            out.push(defect(
                "other",
                format!("basis-joint:{eid}"),
                format!("境界 {eid} の前提の出どころが共同不変条件（今の版では受け付けない）"),
            ));
        }

        if let Some(resp) = b.get("responsible").and_then(Value::as_array) {
            for r in resp.iter().filter_map(Value::as_str) {
                match contract_map.get(r) {
                    None => out.push(defect(
                        "reference",
                        format!("responsible:{eid}:{r}"),
                        format!("境界 {eid} の responsible {r} が同じ分割の契約に無い"),
                    )),
                    Some(k) if k["part_id"].as_str() != Some(producer) => out.push(defect(
                        "reference",
                        format!("responsible-part:{eid}:{r}"),
                        format!("境界 {eid} の responsible 契約 {r} の part_id が producer {producer} と違う"),
                    )),
                    _ => {}
                }
            }
        }
    }

    for k in &contracts {
        let kid = k["id"].as_str().unwrap_or("");
        let kpart = k["part_id"].as_str().unwrap_or("");
        let kmid = k["model_id"].as_str().unwrap_or("");
        let kder = k["derived_from"].as_str().unwrap_or("");
        if !part_ids.contains(kpart) {
            out.push(defect(
                "reference",
                format!("contract-part:{kid}"),
                format!("契約 {kid} の部分 {kpart} が無い"),
            ));
        } else if part_model.get(kpart).map(String::as_str) != Some(kmid) {
            out.push(defect(
                "reference",
                format!("contract-model:{kid}"),
                format!("契約 {kid} の model_id が部分と違う"),
            ));
        }
        if !model_props.get(kmid).is_some_and(|ps| ps.contains(kder)) {
            out.push(defect(
                "reference",
                format!("contract-derived:{kid}"),
                format!("契約 {kid} の derived_from {kder} が {kmid} のモデルの性質でない"),
            ));
        }
        check_compose_query(k, "contract", &parsed.smt_files, &mut smt_bad, &mut out);
    }

    if let Some(conds) = data.get("composition_conditions").and_then(Value::as_array) {
        for c in conds {
            let cid = c["id"].as_str().unwrap_or("");
            let cmid = c["model_id"].as_str().unwrap_or("");
            let cder = c["derived_from"].as_str().unwrap_or("");
            if !model_props.get(cmid).is_some_and(|ps| ps.contains(cder)) {
                out.push(defect(
                    "reference",
                    format!("cond-derived:{cid}"),
                    format!(
                        "合成の条件 {cid} の derived_from {cder} が {cmid} のモデルの性質でない"
                    ),
                ));
            }
            if let Some(deps) = c.get("depends_on").and_then(Value::as_array) {
                for d in deps.iter().filter_map(Value::as_str) {
                    match contract_map.get(d) {
                        None => out.push(defect(
                            "reference",
                            format!("cond-dep:{cid}:{d}"),
                            format!("合成の条件 {cid} の depends_on {d} が契約に無い"),
                        )),
                        Some(k) if k["model_id"].as_str() != Some(cmid) => out.push(defect(
                            "reference",
                            format!("cond-dep-model:{cid}:{d}"),
                            format!("合成の条件 {cid} の契約 {d} が別のモデル"),
                        )),
                        _ => {}
                    }
                }
            }
            check_compose_query(c, "cond", &parsed.smt_files, &mut smt_bad, &mut out);
        }
    }

    if has_cycle(&dep) {
        out.push(defect(
            "other",
            "assumption-cycle".into(),
            "前提の出どころが循環する".into(),
        ));
    }

    Ok(json!({
        "ok": out.is_empty(),
        "defects": out,
        "correspondence": corr,
        "smt_bad": smt_bad,
    }))
}
