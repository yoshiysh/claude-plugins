//! 計画の単体照合（`scripts/lib/checks/plan.mjs` の Rust 移植、`check-plan` サブコマンド）。

use crate::checks_common::{cycle_nodes, defect};
use crate::error::InputError;
use crate::sexpr::{has_check_sat, smt_violations, top_assert_names};
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const TOOL_TIME_LIMIT_MAX_S: i64 = 600;
const Z3_ID: &str = "z3";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelPropSummary {
    id: String,
    model_id: String,
    inventory_property_ids: Vec<String>,
    query_ref: String,
    #[serde(default)]
    clause_names: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckPlanInput {
    plan: Value,
    #[serde(default)]
    mutations: Option<Value>,
    models: Vec<ModelPropSummary>,
    #[serde(default)]
    eligible: Vec<String>,
    #[serde(default)]
    blocked: Vec<String>,
    #[serde(default)]
    property_ids: Vec<String>,
    #[serde(default)]
    smt_files: BTreeMap<String, String>,
}

/// `depends_on` の循環に乗る検査 ID（共通の非再帰 Tarjan SCC、自己依存含む）。
pub fn dependency_cycle_members(checks: &[Value]) -> Vec<String> {
    let nodes: Vec<String> = checks
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(String::from))
        .collect();
    let id_set: BTreeSet<&str> = nodes.iter().map(String::as_str).collect();
    let mut adj: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for c in checks {
        let id = c["id"].as_str().unwrap_or("").to_string();
        let deps: BTreeSet<String> = c
            .get("depends_on")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|d| id_set.contains(*d))
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        adj.insert(id, deps);
    }
    let members = cycle_nodes(&nodes, &adj);
    nodes
        .into_iter()
        .filter(|id| members.contains(id))
        .collect()
}

fn check_input_refs(
    refs: &[Value],
    id: &str,
    what: &str,
    smt_files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) {
    if refs.is_empty() {
        out.push(defect(
            "syntax",
            format!("input-checksat:{id}"),
            format!("{what} {id} で (check-sat) を持つ input が最後の 1 つだけでない"),
            Some(id),
            None,
        ));
        return;
    }
    let mut texts = Vec::new();
    for r in refs {
        let rstr = r.as_str().unwrap_or("");
        match smt_files.get(rstr) {
            None => {
                out.push(defect(
                    "reference",
                    format!("input-missing:{id}"),
                    format!("{what} {id} の input {rstr} が無い"),
                    Some(id),
                    None,
                ));
                return;
            }
            Some(t) => {
                for v in smt_violations(t) {
                    out.push(defect(
                        "syntax",
                        format!("input-smt:{id}:{rstr}:{v}"),
                        format!("{what} {id} の {rstr}: {v}"),
                        Some(id),
                        None,
                    ));
                }
                texts.push(t.as_str());
            }
        }
    }
    let last_has = texts.last().is_some_and(|t| has_check_sat(t));
    let earlier_has = texts[..texts.len().saturating_sub(1)]
        .iter()
        .any(|t| has_check_sat(t));
    if !last_has || earlier_has {
        out.push(defect(
            "syntax",
            format!("input-checksat:{id}"),
            format!("{what} {id} で (check-sat) を持つ input が最後の 1 つだけでない"),
            Some(id),
            None,
        ));
    }
}

/// `check-plan` サブコマンド。
pub fn run_check_plan(input: Value) -> Result<Value, InputError> {
    let parsed: CheckPlanInput = types::parse(input)?;
    let plan = &parsed.plan;
    let mut out: Vec<Value> = Vec::new();

    let mps: BTreeMap<&str, &ModelPropSummary> =
        parsed.models.iter().map(|m| (m.id.as_str(), m)).collect();
    let prop_ids: BTreeSet<&str> = parsed.property_ids.iter().map(String::as_str).collect();
    let blocked: BTreeSet<&str> = parsed.blocked.iter().map(String::as_str).collect();

    let selection = plan
        .get("selection")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let checks = plan
        .get("checks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let sanity = plan
        .get("sanity")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mutations_arr = parsed
        .mutations
        .as_ref()
        .and_then(|m| m.get("mutations"))
        .or_else(|| plan.get("mutations"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    // selection 照合（property を付けて defectiveElements が検査へ波及できるようにする）
    let mut sel_counts: BTreeMap<String, usize> = BTreeMap::new();
    for s in &selection {
        let pid = s["property_id"].as_str().unwrap_or("");
        *sel_counts.entry(pid.to_string()).or_insert(0) += 1;
        if !prop_ids.is_empty() && !prop_ids.contains(pid) {
            out.push(defect(
                "reference",
                format!("selection-property:{pid}"),
                format!("selection の property_id {pid} が inventory に無い"),
                None,
                None,
            ));
        }
        let cands = s
            .get("candidates")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !cands
            .iter()
            .any(|c| c["role"] == "検証器" && c["name"] == Z3_ID)
        {
            out.push(defect(
                "other",
                format!("selection-z3:{pid}"),
                format!("性質 {pid} の候補に検証器 {Z3_ID} が無い"),
                None,
                Some(pid),
            ));
        }
        let chosen_tool = s
            .get("chosen")
            .and_then(|ch| ch.get("tool"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if !cands.iter().any(|c| c["name"] == chosen_tool) {
            out.push(defect(
                "reference",
                format!("selection-chosen:{pid}"),
                format!("性質 {pid} の chosen.tool {chosen_tool} が候補に無い"),
                None,
                Some(pid),
            ));
        }
    }
    for eid in &parsed.eligible {
        let n = sel_counts.get(eid).copied().unwrap_or(0);
        if n != 1 {
            out.push(defect(
                "other",
                format!("selection-count:{eid}"),
                format!("性質 {eid} の selection が {n} 個（ちょうど 1 つ）"),
                None,
                Some(eid),
            ));
        }
    }

    // ID 名前空間照合
    let mut seen_ids = BTreeSet::new();
    for id in checks
        .iter()
        .chain(sanity.iter())
        .chain(mutations_arr.iter())
        .filter_map(|x| x.get("id").and_then(Value::as_str))
    {
        if id.starts_with("confirm-") {
            out.push(defect(
                "other",
                format!("id-confirm:{id}"),
                format!("計画の id {id} が confirm- で始まる"),
                Some(id),
                None,
            ));
        }
        if !seen_ids.insert(id.to_string()) {
            out.push(defect(
                "other",
                format!("id-dup:{id}"),
                format!("計画の id {id} が重なる"),
                Some(id),
                None,
            ));
        }
    }

    let check_ids: BTreeSet<&str> = checks
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str))
        .collect();

    for c in &checks {
        let cid = c["id"].as_str().unwrap_or("");
        let kind = c["kind"].as_str().unwrap_or("");
        let tid = c["target_id"].as_str().unwrap_or("");
        let mid = c["model_id"].as_str().unwrap_or("");
        if kind == "property" {
            match mps.get(tid) {
                None => out.push(defect(
                    "reference",
                    format!("target:{cid}"),
                    format!("検査 {cid} の target_id {tid} がモデルの性質でない"),
                    Some(cid),
                    None,
                )),
                Some(mp) => {
                    if mp.model_id != mid {
                        out.push(defect(
                            "reference",
                            format!("model:{cid}"),
                            format!("検査 {cid} の model_id {mid} が {} と違う", mp.model_id),
                            Some(cid),
                            None,
                        ));
                    }
                    if let Some(refs) = c.get("input_refs").and_then(Value::as_array)
                        && !refs
                            .iter()
                            .any(|r| r.as_str() == Some(mp.query_ref.as_str()))
                    {
                        out.push(defect(
                            "reference",
                            format!("input-query:{cid}"),
                            format!("検査 {cid} の input_refs に性質 {tid} の query が無い"),
                            Some(cid),
                            None,
                        ));
                    }
                }
            }
        }
        if c.get("expected").and_then(Value::as_str) != Some("unsat") {
            out.push(defect(
                "other",
                format!("expected:{cid}"),
                format!("検査 {cid} の expected が unsat でない"),
                Some(cid),
                None,
            ));
        }
        if c.get("tool_time_limit_seconds")
            .and_then(Value::as_i64)
            .is_some_and(|s| s > TOOL_TIME_LIMIT_MAX_S)
        {
            out.push(defect(
                "other",
                format!("limit:{cid}"),
                format!("検査 {cid} の tool_time_limit_seconds が上限を超える"),
                Some(cid),
                None,
            ));
        }
        if let Some(deps) = c.get("depends_on").and_then(Value::as_array) {
            for d in deps.iter().filter_map(Value::as_str) {
                if !check_ids.contains(d) {
                    out.push(defect(
                        "reference",
                        format!("depends:{cid}:{d}"),
                        format!("検査 {cid} の depends_on {d} が計画に無い"),
                        Some(cid),
                        None,
                    ));
                }
            }
        }
        let refs = c
            .get("input_refs")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        check_input_refs(refs, cid, "検査", &parsed.smt_files, &mut out);
    }

    let cycle_members = dependency_cycle_members(&checks);
    for id in &cycle_members {
        out.push(defect(
            "other",
            format!("depends-cycle:{id}"),
            format!("検査 {id} の depends_on が循環する"),
            Some(id),
            None,
        ));
    }

    for s in &sanity {
        let sid = s["id"].as_str().unwrap_or("");
        let mpid = s["model_property_id"].as_str().unwrap_or("");
        if !mps.contains_key(mpid) {
            out.push(defect(
                "reference",
                format!("sanity-target:{sid}"),
                format!("sanity {sid} の model_property_id {mpid} がモデルの性質でない"),
                Some(sid),
                None,
            ));
        }
        if s.get("tool_time_limit_seconds")
            .and_then(Value::as_i64)
            .is_some_and(|sec| sec > TOOL_TIME_LIMIT_MAX_S)
        {
            out.push(defect(
                "other",
                format!("limit:{sid}"),
                format!("sanity {sid} の tool_time_limit_seconds が上限を超える"),
                Some(sid),
                None,
            ));
        }
        let refs = s
            .get("input_refs")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        check_input_refs(refs, sid, "sanity", &parsed.smt_files, &mut out);
    }

    for m in &mutations_arr {
        let mid = m["id"].as_str().unwrap_or("");
        let pid = m["property_id"].as_str().unwrap_or("");
        let det_id = m["detector_check_id"].as_str().unwrap_or("");
        if !mps.contains_key(pid) {
            out.push(defect(
                "reference",
                format!("mutation-target:{mid}"),
                format!("変異 {mid} の property_id {pid} がモデルの性質でない"),
                Some(mid),
                None,
            ));
        }
        let det = checks
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(det_id));
        let Some(det) = det.filter(|c| c["kind"] == "property" && c["target_id"] == pid) else {
            out.push(defect(
                "reference",
                format!("mutation-detector:{mid}"),
                format!("変異 {mid} の detector_check_id {det_id} が整合しない"),
                Some(mid),
                None,
            ));
            continue;
        };
        let mref = m.get("mutation_ref").and_then(Value::as_str).unwrap_or("");
        let Some(text) = parsed.smt_files.get(mref) else {
            out.push(defect(
                "reference",
                format!("mutation-missing:{mid}"),
                format!("変異 {mid} の mutation_ref {mref} が無い"),
                Some(mid),
                None,
            ));
            continue;
        };
        for v in smt_violations(text) {
            out.push(defect(
                "syntax",
                format!("mutation-smt:{mid}:{v}"),
                format!("変異 {mid} の {mref}: {v}"),
                Some(mid),
                None,
            ));
        }
        if let Some(mp) = mps.get(pid)
            && let Ok(asserts) = top_assert_names(text)
        {
            if asserts.iter().any(Option::is_none) {
                out.push(defect(
                    "syntax",
                    format!("mutation-unnamed:{mid}"),
                    format!(
                        "変異 {mid} の {mref} に (assert (! <項> :named <name>)) の形でないトップレベルの assert がある"
                    ),
                    Some(mid),
                    None,
                ));
            }
            let mut got: Vec<String> = asserts.into_iter().flatten().collect();
            got.sort();
            let mut want = mp.clause_names.clone();
            want.sort();
            if got != want {
                out.push(defect(
                    "reference",
                    format!("mutation-names:{mid}"),
                    format!("変異 {mid} の assert 名が性質 {pid} の節名と一致しない"),
                    Some(mid),
                    None,
                ));
            }
        }
        if let Some(det_refs) = det.get("input_refs").and_then(Value::as_array) {
            let prev_refs = &det_refs[..det_refs.len().saturating_sub(1)];
            let bad_prev = prev_refs.iter().any(|r| {
                r.as_str()
                    .and_then(|k| parsed.smt_files.get(k))
                    .is_none_or(|t| has_check_sat(t))
            });
            if bad_prev {
                out.push(defect(
                    "syntax",
                    format!("mutation-checksat:{mid}"),
                    format!("変異 {mid} で (check-sat) を持つ input が最後の 1 つだけでない"),
                    Some(mid),
                    None,
                ));
            }
        }
    }

    // 検査の欠け（checkGaps）
    let mut missing_check = Vec::new();
    let mut missing_sanity = Vec::new();
    for mp in &parsed.models {
        if !mp.inventory_property_ids.is_empty()
            && mp
                .inventory_property_ids
                .iter()
                .all(|pid| blocked.contains(pid.as_str()))
        {
            continue;
        }
        if !checks
            .iter()
            .any(|c| c["kind"] == "property" && c["target_id"] == mp.id)
        {
            missing_check.push(mp.id.clone());
            out.push(defect(
                "other",
                format!("missing-check:{}", mp.id),
                format!("モデルの性質 {} の検査が計画に無い", mp.id),
                None,
                None,
            ));
        }
        if !sanity.iter().any(|s| s["model_property_id"] == mp.id) {
            missing_sanity.push(mp.id.clone());
            out.push(defect(
                "other",
                format!("missing-sanity:{}", mp.id),
                format!("モデルの性質 {} の sanity が計画に無い", mp.id),
                None,
                None,
            ));
        }
    }

    Ok(json!({
        "ok": out.is_empty(),
        "defects": out,
        "missing_check": missing_check,
        "missing_sanity": missing_sanity,
        "cycle_members": cycle_members,
    }))
}
