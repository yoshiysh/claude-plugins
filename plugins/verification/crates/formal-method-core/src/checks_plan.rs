//! 計画の単体照合（`scripts/lib/checks/plan.mjs` の Rust 移植、`check-plan` サブコマンド）。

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

fn defect(kind: &str, code: String, text: String, element: Option<&str>) -> Value {
    json!({ "kind": kind, "code": code, "text": text, "element": element })
}

/// `depends_on` の循環に乗る検査 ID（Tarjan SCC、自己依存含む）。
pub fn dependency_cycle_members(checks: &[Value]) -> Vec<String> {
    let ids: BTreeSet<String> = checks
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str).map(String::from))
        .collect();
    let mut next: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for c in checks {
        let id = c["id"].as_str().unwrap_or("").to_string();
        let deps: Vec<String> = c
            .get("depends_on")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .filter(|d| ids.contains(*d))
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        next.insert(id, deps);
    }

    let mut index: BTreeMap<String, usize> = BTreeMap::new();
    let mut low: BTreeMap<String, usize> = BTreeMap::new();
    let mut stack: Vec<String> = Vec::new();
    let mut on_stack: BTreeSet<String> = BTreeSet::new();
    let mut members: BTreeSet<String> = BTreeSet::new();
    let mut n: usize = 0;

    #[allow(clippy::too_many_arguments)]
    fn visit(
        v: &str,
        next: &BTreeMap<String, Vec<String>>,
        index: &mut BTreeMap<String, usize>,
        low: &mut BTreeMap<String, usize>,
        stack: &mut Vec<String>,
        on_stack: &mut BTreeSet<String>,
        members: &mut BTreeSet<String>,
        n: &mut usize,
    ) {
        index.insert(v.to_string(), *n);
        low.insert(v.to_string(), *n);
        *n += 1;
        stack.push(v.to_string());
        on_stack.insert(v.to_string());
        if let Some(ws) = next.get(v) {
            for w in ws {
                if !index.contains_key(w) {
                    visit(w, next, index, low, stack, on_stack, members, n);
                    let lv = low[v].min(low[w]);
                    low.insert(v.to_string(), lv);
                } else if on_stack.contains(w) {
                    let lv = low[v].min(index[w]);
                    low.insert(v.to_string(), lv);
                }
            }
        }
        if low[v] == index[v] {
            let mut comp = Vec::new();
            while let Some(w) = stack.pop() {
                on_stack.remove(&w);
                let done = w == v;
                comp.push(w);
                if done {
                    break;
                }
            }
            let self_loop = next.get(v).is_some_and(|ws| ws.iter().any(|w| w == v));
            if comp.len() > 1 || self_loop {
                for w in comp {
                    members.insert(w);
                }
            }
        }
    }

    for c in checks {
        let id = c["id"].as_str().unwrap_or("");
        if !index.contains_key(id) {
            visit(
                id,
                &next,
                &mut index,
                &mut low,
                &mut stack,
                &mut on_stack,
                &mut members,
                &mut n,
            );
        }
    }
    checks
        .iter()
        .filter_map(|c| c.get("id").and_then(Value::as_str))
        .filter(|id| members.contains(*id))
        .map(String::from)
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
                ));
                return;
            }
            Some(t) => {
                for v in smt_violations(t) {
                    out.push(defect(
                        "syntax",
                        format!("input-smt:{id}:{rstr}"),
                        format!("{what} {id} の {rstr}: {v}"),
                        Some(id),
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

    // selection 照合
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
            ));
        }
        if !seen_ids.insert(id.to_string()) {
            out.push(defect(
                "other",
                format!("id-dup:{id}"),
                format!("計画の id {id} が重なる"),
                Some(id),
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
                )),
                Some(mp) => {
                    if mp.model_id != mid {
                        out.push(defect(
                            "reference",
                            format!("model:{cid}"),
                            format!("検査 {cid} の model_id {mid} が {} と違う", mp.model_id),
                            Some(cid),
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
                    ));
                }
            }
        }
        if !parsed.smt_files.is_empty()
            && let Some(refs) = c.get("input_refs").and_then(Value::as_array)
        {
            check_input_refs(refs, cid, "検査", &parsed.smt_files, &mut out);
        }
    }

    let cycle_members = dependency_cycle_members(&checks);
    for id in &cycle_members {
        out.push(defect(
            "other",
            format!("depends-cycle:{id}"),
            format!("検査 {id} の depends_on が循環する"),
            Some(id),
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
            ));
        }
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
            ));
        }
        let det = checks
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(det_id));
        if !det.is_some_and(|c| c["kind"] == "property" && c["target_id"] == pid) {
            out.push(defect(
                "reference",
                format!("mutation-detector:{mid}"),
                format!("変異 {mid} の detector_check_id {det_id} が整合しない"),
                Some(mid),
            ));
            continue;
        }
        if let Some(mref) = m.get("mutation_ref").and_then(Value::as_str)
            && let Some(text) = parsed.smt_files.get(mref)
            && let Some(mp) = mps.get(pid)
            && !mp.clause_names.is_empty()
            && let Ok(asserts) = top_assert_names(text)
        {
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
            ));
        }
        if !sanity.iter().any(|s| s["model_property_id"] == mp.id) {
            missing_sanity.push(mp.id.clone());
            out.push(defect(
                "other",
                format!("missing-sanity:{}", mp.id),
                format!("モデルの性質 {} の sanity が計画に無い", mp.id),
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
