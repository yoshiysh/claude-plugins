//! 計画の単体照合（`scripts/lib/checks/plan.mjs` の Rust 移植、`check-plan` サブコマンド）。

use crate::checks_common::{
    cycle_nodes, defect, exact_input_refs, expected_answer, sole_input_ref,
};
use crate::checks_tla::mutated_input;
use crate::error::InputError;
use crate::methods;
use crate::plan_skeleton::parent_properties;
use crate::schema;
use crate::sexpr::{has_check_sat, smt_violations, top_assert_names};
use crate::types::{self, SkeletonPartitions};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const TOOL_TIME_LIMIT_MAX_S: i64 = 600;
const Z3_ID: &str = "z3";
/// 手法を選べない性質の `chosen.tool`（適した道具が無いので未実行にする）。
const NO_TOOL: &str = "none";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelPropSummary {
    id: String,
    model_id: String,
    inventory_property_ids: Vec<String>,
    query_ref: String,
    /// query のほかに検査が要る入力（補助の `.tla`、lean4 の `lean-toolchain`、lemmascript の `.proof.lean`）。
    #[serde(default)]
    extra_refs: Vec<String>,
    /// モデルの性質の `config_ref`（tla+）。検査の `.cfg` はこれと一致する。
    #[serde(default)]
    config_ref: Option<String>,
    /// モデルの性質の `isabelle`（isabelle-hol の対象定理と入力版）。
    #[serde(default)]
    isabelle: Option<Value>,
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
    /// `plan-skeleton` に渡したものと同じ分割。契約・合成の検査があるときに要る。
    #[serde(default)]
    partitions: Option<SkeletonPartitions>,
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

fn adapter_of(check: &Value) -> &str {
    check["adapter"].as_str().unwrap_or(Z3_ID)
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

/// 選んだ手法の記録の整合: 手法は閉集合の中で、検証器・保証・理由コードと同じ表（methods.rs）に載る。
fn selection_method_defects(pid: &str, tool: &str, chosen: &Value, out: &mut Vec<Value>) {
    let formalism = chosen.get("formalism").and_then(Value::as_str);
    let adapter = formalism.and_then(methods::adapter_for_formalism);
    if adapter != Some(tool) {
        out.push(defect(
            "other",
            format!("selection-method:{pid}"),
            format!("性質 {pid} の chosen.formalism が無いか、検証器 {tool} の手法でない"),
            None,
            Some(pid),
        ));
    }
    let by_code = chosen
        .get("reason_code")
        .and_then(Value::as_str)
        .and_then(methods::method_of);
    let guarantee = chosen.get("guarantee").and_then(Value::as_str);
    if by_code.is_none() || by_code.map(|m| m.0) != formalism || by_code.map(|m| m.1) != guarantee {
        out.push(defect(
            "other",
            format!("selection-reason_code:{pid}"),
            format!("性質 {pid} の reason_code が無いか、手法・保証と表で合わない"),
            None,
            Some(pid),
        ));
    }
}

/// 選定の根拠にした性質の事実（`facts`）が計画に残り、表で引き直した理由コードが `chosen.reason_code` と一致する。
/// 役が表を上書きして別の手法を書いても、事実が同じなら通らない。
fn selection_facts_defects(pid: &str, s: &Value, chosen: &Value, out: &mut Vec<Value>) {
    let bad =
        |key: &str, text: String| defect("other", format!("{key}:{pid}"), text, None, Some(pid));
    let Some(f) = s.get("facts").filter(|f| f.is_object()) else {
        out.push(bad(
            "selection-facts",
            format!("性質 {pid} の selection.facts（選定の根拠にした事実）が無い"),
        ));
        return;
    };
    let get = |k: &str| f.get(k).and_then(Value::as_str).unwrap_or("");
    let (kind, space, cert) = (get("kind"), get("state_space"), get("certificate"));
    let Some(smt) = f.get("smt_expressible").and_then(Value::as_bool) else {
        out.push(bad(
            "selection-facts",
            format!("性質 {pid} の facts.smt_expressible が無い"),
        ));
        return;
    };
    if schema::check_enum("PropertyKind", kind).is_err()
        || schema::check_enum("StateSpaceSize", space).is_err()
        || schema::check_enum("Certificate", cert).is_err()
    {
        out.push(bad(
            "selection-facts",
            format!("性質 {pid} の facts が閉集合の外"),
        ));
        return;
    }
    let target_language = f.get("target_language").and_then(Value::as_str);
    let code = methods::reason_for(kind, space, cert, smt, target_language);
    if chosen.get("reason_code").and_then(Value::as_str) != Some(code) {
        out.push(bad(
            "selection-facts-mismatch",
            format!("性質 {pid} の事実からは reason_code が {code} になるが、記録と違う"),
        ));
    }
}

/// 検査の `inventory_property_ids` の照合。違うと、記録の無い検査が当たらない性質に数えられ、当たる性質が `検証済み` になる。
fn inventory_properties_defect(
    check: &Value,
    models: &BTreeMap<&str, &ModelPropSummary>,
    partitions: Option<&SkeletonPartitions>,
) -> Option<Value> {
    let cid = check["id"].as_str().unwrap_or("");
    let target = check["target_id"].as_str().unwrap_or("");
    let value_of = |id: &str| models.get(id).map(|mp| &mp.inventory_property_ids[..]);
    let expected: Option<BTreeSet<&str>> = match check["kind"].as_str() {
        // target_id がモデルの性質でないことは、別の欠陥（target）で示す
        Some("property") => Some(value_of(target)?.iter().map(String::as_str).collect()),
        Some(kind @ ("contract" | "composition")) => partitions
            .and_then(|p| derived_from(p, kind, target))
            .map(|parent| parent_properties(parent, value_of))
            .filter(|values| !values.is_empty()),
        _ => return None,
    };
    let values: Option<BTreeSet<&str>> = check["inventory_property_ids"]
        .as_array()
        .and_then(|a| a.iter().map(Value::as_str).collect());
    let text = match expected {
        Some(e) if values.as_ref() == Some(&e) => return None,
        Some(e) => format!(
            "検査 {cid} の inventory_property_ids が、モデルの性質から引いた値 {e:?} と違う（plan-skeleton の値をそのまま写す）"
        ),
        None => format!(
            "検査 {cid} の対象 {target} の親の性質を partitions と models から引けず、inventory_property_ids を照らせない"
        ),
    };
    let key = format!("inventory-properties:{cid}");
    Some(defect("reference", key, text, Some(cid), None))
}

/// 契約・合成の条件を導いた親のモデルの性質の id。
fn derived_from<'a>(partitions: &'a SkeletonPartitions, kind: &str, id: &str) -> Option<&'a str> {
    if kind == "contract" {
        let found = partitions.contracts.iter().find(|k| k.id == id);
        return found.map(|k| k.derived_from.as_str());
    }
    let mut conditions = partitions.composition_conditions.iter();
    conditions
        .find(|c| c.id == id)
        .map(|c| c.derived_from.as_str())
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
    let mut sel_tools: BTreeMap<String, String> = BTreeMap::new();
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
        let chosen = s.get("chosen").cloned().unwrap_or(Value::Null);
        let chosen_tool = chosen.get("tool").and_then(Value::as_str).unwrap_or("");
        if chosen_tool == NO_TOOL {
            // 選べない性質は候補に無くてよい。未実行の理由は、選べない側の理由コード
            let code = chosen.get("reason_code").and_then(Value::as_str);
            let blocked_code = code.is_some_and(|c| {
                schema::enum_values("MethodReasonCode").is_some_and(|vs| vs.iter().any(|v| v == c))
                    && methods::method_of(c).is_none()
            });
            if !blocked.contains(pid) {
                out.push(defect(
                    "other",
                    format!("selection-none-not-blocked:{pid}"),
                    format!("性質 {pid} は手法を選べないが、blocked に入っていない"),
                    None,
                    Some(pid),
                ));
            }
            if !blocked_code || chosen.get("formalism").is_some() {
                out.push(defect(
                    "other",
                    format!("selection-none:{pid}"),
                    format!("性質 {pid} は手法を選べないが、理由コードが選べない側でないか手法が残っている"),
                    None,
                    Some(pid),
                ));
            }
        } else {
            if !cands.iter().any(|c| c["name"] == chosen_tool) {
                out.push(defect(
                    "reference",
                    format!("selection-chosen:{pid}"),
                    format!("性質 {pid} の chosen.tool {chosen_tool} が候補に無い"),
                    None,
                    Some(pid),
                ));
            }
            selection_method_defects(pid, chosen_tool, &chosen, &mut out);
        }
        // 選んだ理由は常に残す（なぜその手法・検証器かを後から読めるように）
        if chosen
            .get("reason")
            .and_then(Value::as_str)
            .is_none_or(|r| r.trim().is_empty())
        {
            out.push(defect(
                "other",
                format!("selection-reason:{pid}"),
                format!("性質 {pid} の chosen.reason が無いか空"),
                None,
                Some(pid),
            ));
        }
        selection_facts_defects(pid, s, &chosen, &mut out);
        sel_tools.insert(pid.to_string(), chosen_tool.to_string());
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
                    if let Some(refs) = c.get("input_refs").and_then(Value::as_array) {
                        // 照らした cfg と実行する cfg を一致させる。主の .tla は cfg と同じ名前（run-checks の選び方）
                        if let Some(cfg) = &mp.config_ref {
                            if !refs.iter().any(|r| r.as_str() == Some(cfg.as_str())) {
                                out.push(defect(
                                    "reference",
                                    format!("input-config:{cid}"),
                                    format!("検査 {cid} の input_refs に性質 {tid} の config_ref {cfg} が無い"),
                                    Some(cid),
                                    None,
                                ));
                            }
                            let stem = |s: &str| {
                                let f = s.rsplit('/').next().unwrap_or(s);
                                f.rsplit_once('.').map_or(f, |(a, _)| a).to_string()
                            };
                            if stem(cfg) != stem(&mp.query_ref) {
                                out.push(defect(
                                    "reference",
                                    format!("tlc-main:{cid}"),
                                    format!(
                                        "性質 {tid} の config_ref {cfg} は query_ref {} と同じ名前でない（TLC は cfg と同名の .tla を主に走らせる）",
                                        mp.query_ref
                                    ),
                                    Some(cid),
                                    None,
                                ));
                            }
                        }
                    }
                    let is_z3 = adapter_of(c) == Z3_ID;
                    let refs = c.get("input_refs").and_then(Value::as_array);
                    let lacks = |x: &str| {
                        refs.is_some_and(|refs| !refs.iter().any(|r| r.as_str() == Some(x)))
                    };
                    for x in &mp.extra_refs {
                        let text = if is_z3 {
                            format!(
                                "z3 で検査する性質 {tid} に extra_refs の {x} を渡さない（要る宣言や前提は query に書く）"
                            )
                        } else if lacks(x) {
                            format!("検査 {cid} の input_refs に性質 {tid} の入力 {x} が無い")
                        } else {
                            continue;
                        };
                        out.push(defect(
                            "reference",
                            format!("input-extra:{cid}:{x}"),
                            text,
                            Some(cid),
                            None,
                        ));
                    }
                    let problem = if is_z3 {
                        // 足した入力が矛盾すると、性質によらず unsat になる
                        (sole_input_ref(c) != Some(mp.query_ref.as_str())).then_some(
                            "の query 1 つちょうどでない（要る宣言や前提は query に書く）",
                        )
                    } else {
                        lacks(&mp.query_ref).then_some("の query を含まない")
                    };
                    if let Some(problem) = problem {
                        out.push(defect(
                            "reference",
                            format!("input-query:{cid}"),
                            format!("検査 {cid} の input_refs が性質 {tid} {problem}"),
                            Some(cid),
                            None,
                        ));
                    }
                }
            }
        }
        out.extend(inventory_properties_defect(
            c,
            &mps,
            parsed.partitions.as_ref(),
        ));
        // `checks[]` には性質・契約・合成だけを置くので、`kind` の値によらず性質と同じ答えを求める
        let wanted = expected_answer("property");
        if c["expected"] != wanted {
            out.push(defect(
                "other",
                format!("expected:{cid}"),
                format!("検査 {cid} の expected が {wanted} でない"),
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
        let adapter = adapter_of(c);
        if schema::check_enum("AdapterId", adapter).is_err() {
            out.push(defect(
                "other",
                format!("adapter:{cid}"),
                format!("検査 {cid} の adapter {adapter} が未知"),
                Some(cid),
                None,
            ));
        }
        // 検査の adapter は、その性質の selection の手法の adapter と同じ（黙って別の検証器に流さない）
        if kind == "property"
            && let Some(mp) = mps.get(tid)
        {
            for pid in &mp.inventory_property_ids {
                match sel_tools.get(pid).map(String::as_str) {
                    Some(NO_TOOL) => out.push(defect(
                        "other",
                        format!("selection-none-has-check:{cid}"),
                        format!("検査 {cid} の性質 {pid} は手法を選べないのに検査がある"),
                        Some(cid),
                        None,
                    )),
                    Some(tool) if tool != adapter => out.push(defect(
                        "other",
                        format!("adapter-mismatch:{cid}:{pid}"),
                        format!("検査 {cid} の adapter {adapter} が性質 {pid} の選んだ検証器 {tool} と違う"),
                        Some(cid),
                        None,
                    )),
                    _ => {}
                }
            }
        }
        // TLC の入力は .cfg がちょうど 1 つ（run-checks が作業ディレクトリへ写して引数で指す）
        if adapter == crate::methods::ADAPTER_TLC {
            // 照らした cfg の値はモデルの性質の config_ref。無いと cfg の一致を照らせない
            if mps.get(tid).is_none_or(|mp| mp.config_ref.is_none()) {
                out.push(defect(
                    "reference",
                    format!("tlc-config-missing:{cid}"),
                    format!("TLC の検査 {cid} の性質 {tid} に models[].config_ref が無い（cfg の一致を照らせない）"),
                    Some(cid),
                    None,
                ));
            }
            let cfgs = refs
                .iter()
                .filter(|r| r.as_str().is_some_and(|s| s.ends_with(".cfg")))
                .count();
            if cfgs != 1 {
                out.push(defect(
                    "reference",
                    format!("tlc-input:{cid}"),
                    format!(
                        "TLC の検査 {cid} の input_refs に .cfg がちょうど 1 つ要る（{cfgs} 個）"
                    ),
                    Some(cid),
                    None,
                ));
            }
        }
        // モデルの契約の後で入力が変わった計画を通さないよう、実行の前に対象定理と入力版を照らし直す
        if adapter == methods::ADAPTER_ISABELLE {
            let mp = mps.get(tid);
            let subject = crate::checks_isabelle::Subject {
                label: cid,
                element: Some(cid),
                model_id: mid,
                query_ref: mp.map(|m| m.query_ref.as_str()),
                target: mp.and_then(|m| m.isabelle.as_ref()),
            };
            if let Some(target) =
                crate::checks_isabelle::check(&subject, &parsed.smt_files, &mut out)
            {
                let mut want: Vec<&str> = target.files.iter().map(|f| f.path.as_str()).collect();
                let mut got: Vec<&str> = refs.iter().filter_map(Value::as_str).collect();
                want.sort_unstable();
                got.sort_unstable();
                if want != got {
                    out.push(defect(
                        "reference",
                        format!("isabelle-input:{cid}"),
                        format!(
                            "検査 {cid} の input_refs が性質 {tid} の isabelle.files と一致しない"
                        ),
                        Some(cid),
                        None,
                    ));
                }
            }
        }
        if [
            methods::ADAPTER_ALLOY,
            methods::ADAPTER_CLINGO,
            methods::ADAPTER_VERUS,
        ]
        .contains(&adapter)
            && let Some(mp) = mps.get(tid)
            && sole_input_ref(c) != Some(mp.query_ref.as_str())
        {
            out.push(defect(
                "reference",
                format!("{adapter}-input:{cid}"),
                format!("検査 {cid} の input_refs が、性質 {tid} の query_ref 1 つちょうどでない"),
                Some(cid),
                None,
            ));
        }
        if adapter == methods::ADAPTER_LEAN {
            let given = refs.iter().filter_map(Value::as_str);
            if !mps
                .get(tid)
                .is_some_and(|mp| crate::checks_lean::inputs_match(&mp.query_ref, given))
            {
                out.push(defect(
                    "reference",
                    format!("lean-input:{cid}"),
                    format!(
                        "検査 {cid} の input_refs が、性質 {tid} の query_ref と同じディレクトリの lean-toolchain の 2 つちょうどでない"
                    ),
                    Some(cid),
                    None,
                ));
            }
        }
        if adapter == methods::ADAPTER_LEMMASCRIPT {
            let given = exact_input_refs(c).unwrap_or_default();
            if !mps
                .get(tid)
                .is_some_and(|mp| crate::checks_lemmascript::inputs_match(&mp.query_ref, &given))
            {
                out.push(defect(
                    "reference",
                    format!("lemmascript-input:{cid}"),
                    format!(
                        "検査 {cid} の input_refs が、性質 {tid} の query_ref と同じディレクトリの .proof.lean の 2 つちょうどでない"
                    ),
                    Some(cid),
                    None,
                ));
            }
        }
        // SMT の構文・(check-sat) の検査は z3 の入力だけに当てる（TLA+・Alloy・clingo・Lean・Isabelle・Verus・LemmaScript の入力は別の道具が読む）
        if adapter == Z3_ID {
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
            None,
        ));
    }

    // sanity は z3、変異は z3 と tlc だけで実行する。それ以外の adapter の性質には置けない
    let targets_outside = |runnable: &[&str]| -> BTreeSet<&str> {
        checks
            .iter()
            .filter(|c| c["kind"] == "property" && !runnable.contains(&adapter_of(c)))
            .filter_map(|c| c["target_id"].as_str())
            .collect()
    };
    let non_sanity_targets = targets_outside(&[Z3_ID]);
    let non_mutation_targets = targets_outside(&[Z3_ID, methods::ADAPTER_TLC]);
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
        let wanted = expected_answer("sanity");
        if s.get("expected").is_some_and(|e| e != wanted) {
            out.push(defect(
                "other",
                format!("expected:{sid}"),
                format!("sanity {sid} の expected が {wanted} でない"),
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
        if non_sanity_targets.contains(mpid) {
            out.push(defect(
                "other",
                format!("sanity-adapter:{sid}"),
                format!("sanity {sid} の性質 {mpid} は z3 以外の検査で、sanity は z3 の SMT でしか実行できない"),
                Some(sid),
                None,
            ));
        }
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
        if non_mutation_targets.contains(pid) {
            out.push(defect(
                "other",
                format!("mutation-adapter:{mid}"),
                format!("変異 {mid} の性質 {pid} は z3・tlc 以外の検査で、変異を実行できない"),
                Some(mid),
                None,
            ));
            continue;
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
        if m["expected_violation"] != "sat" {
            out.push(defect(
                "other",
                format!("mutation-expected:{mid}"),
                format!("変異 {mid} の expected_violation が sat でない"),
                Some(mid),
                None,
            ));
        }
        if adapter_of(det) == methods::ADAPTER_TLC {
            let det_refs = det["input_refs"].as_array().into_iter().flatten();
            if mutated_input(mref, det_refs.filter_map(Value::as_str)).is_none() {
                out.push(defect(
                    "reference",
                    format!("mutation-input:{mid}"),
                    format!(
                        "変異 {mid} の {mref} と同じファイル名の .tla か .cfg が、検査 {det_id} の input_refs にちょうど 1 つでない"
                    ),
                    Some(mid),
                    None,
                ));
            }
            continue;
        }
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
        if !non_sanity_targets.contains(mp.id.as_str())
            && !sanity.iter().any(|s| s["model_property_id"] == mp.id)
        {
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
