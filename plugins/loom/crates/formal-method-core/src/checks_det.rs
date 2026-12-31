//! 決定的な確認・判定集約・報告生成（`checks/det.mjs`, `verdict.mjs`, `render.mjs` の Rust 移植）。
//! サブコマンド: `check-det`, `aggregate`, `render`。

use crate::adapter_isabelle::{ProofResult, ReturnTo};
use crate::error::InputError;
use crate::missing_checks::{DETECTION_UNCONFIRMED, MissingCheck, PlanRecords};
use crate::report_quadrants;
use crate::review_policy::{ReviewRecord, shortages};
use crate::schema;
use crate::types;
use crate::verdict::{
    End, GlobalFacts, PropertyFacts, aggregate_property, classify_check, decide_status, is_success,
};
use crate::verifiability;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

/// 始めていない検査の判定（SP-FORMALMETHOD-011）。
pub(crate) const UNRUN: &str = "未実行";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckEndItem {
    id: String,
    kind: String,
    end: End,
    /// 証明する検査（isabelle・lean・verus・lemmascript、ポテンシャルの候補と補題の z3）の記録の `proof`（`$defs/ProofReport`）。`result` だけを読む。
    #[serde(default)]
    proof: Option<ProofIn>,
    #[serde(default)]
    evidence_paths: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct ProofIn {
    result: ProofResult,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InventoryUnitInput {
    target_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NonformalUnitInput {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelUnitInput {
    id: String,
    property_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JudgmentInput {
    id: String,
    model_property_id: String,
}

/// 段 6 の確認の契約（`out/reviews/<aspect>.json` または `out/reviews/<stage>--<aspect>--<model_family>.json` の payload）から読む欄。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewInput {
    aspect: String,
    result: String,
    #[serde(default)]
    findings: Vec<Value>,
    #[serde(default)]
    review_stage: Option<String>,
    #[serde(default)]
    model_family: Option<String>,
}

const FIX_FIDELITY: ReturnTo = ReturnTo {
    stage: "model",
    rerun: "fm-model でモデルの性質（前提・結論・条件）を出典の条項に合わせて直して確定し、status で再開する段を確かめてから流し直す",
};

const FIX_EXTRACTION: ReturnTo = ReturnTo {
    stage: "inventory",
    rerun: "fm-extract で性質か診断（verifiability）を対象に合わせて直して確定し、status で再開する段を確かめてから流し直す",
};

const FIX_CALLSITE: ReturnTo = ReturnTo {
    stage: "inventory",
    rerun: "呼び出し元の前提違反または仕様抜けを仕様・計画（inventory / plan）へ反映し、再承認のうえで対象と証明をやり直す",
};

/// 確認が `成り立たない` としたときに直す段。検査の成否とは別の経路で、成功した検査を失敗に変えない。
fn review_return_to(aspect: &str) -> Option<ReturnTo> {
    match aspect {
        "extraction" => Some(FIX_EXTRACTION),
        "fidelity" => Some(FIX_FIDELITY),
        "callsite" => Some(FIX_CALLSITE),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckDetInput {
    #[serde(default)]
    checks: Vec<CheckEndItem>,
    #[serde(default)]
    inventories: Vec<InventoryUnitInput>,
    #[serde(default)]
    nonformal: Vec<NonformalUnitInput>,
    #[serde(default)]
    models: Vec<ModelUnitInput>,
    #[serde(default)]
    partitions_adopted: bool,
    #[serde(default)]
    judgments: Vec<JudgmentInput>,
    #[serde(default)]
    reviews: Vec<ReviewInput>,
    #[serde(default)]
    review_policy: Option<types::ReviewPolicy>,
}

/// `review_policy` に対する独立レビューの充足（`satisfied`・`missing`）と、検査と合わせた保証水準を決める。
/// `proof_holds` は、証明した検査があり、渡された検査が全て成功したか。
fn evaluate_review_policy(
    policy: &types::ReviewPolicy,
    reviews: &[ReviewInput],
    proof_holds: bool,
    holds: &str,
) -> Result<Value, InputError> {
    if policy.min_distinct_model_families < 1 {
        return Err(InputError::new(
            "review_policy.min_distinct_model_families は 1 以上でなければならない",
        ));
    }
    schema::check_enum("ModelFamily", &policy.author_model_family)?;
    for stage in &policy.stages {
        schema::check_enum("ReviewStage", stage)?;
    }

    let mut missing = Vec::new();
    if policy.lightweight_unreviewed {
        missing
            .push("軽量パス（独立レビュー未経由）のため独立確認済み証明として扱わない".to_string());
    } else {
        if !policy.stages.iter().any(|s| s == "post_proof") {
            missing.push(
                "review_policy.stages に post_proof が無いため、証明の独立レビューを確認できない"
                    .to_string(),
            );
        }
        for r in reviews.iter().filter(|r| r.result != holds) {
            let stage = r.review_stage.as_deref().unwrap_or("未指定");
            missing.push(format!(
                "観点 {}（段階: {stage}）の確認結果が {} のため未完了",
                r.aspect, r.result
            ));
        }
        let holding: Vec<ReviewRecord> = reviews
            .iter()
            .filter(|r| r.result == holds)
            .filter_map(|r| {
                Some(ReviewRecord {
                    stage: r.review_stage.clone()?,
                    aspect: r.aspect.clone(),
                    family: r.model_family.clone()?,
                    is_current: true,
                })
            })
            .collect();
        missing.extend(shortages(policy, &holding));
    }

    let satisfied = missing.is_empty();
    let assurance_level = match (proof_holds, policy.lightweight_unreviewed, satisfied) {
        (true, true, _) => "unreviewed_tool_proof",
        (true, false, true) => "independently_reviewed_proof",
        _ => "unverified",
    };
    Ok(json!({
        "satisfied": satisfied,
        "lightweight_unreviewed": policy.lightweight_unreviewed,
        "assurance_level": assurance_level,
        "missing": missing,
    }))
}

/// `check-det` サブコマンド: 検査の `End` から判定・確認結果（`成り立つ`/`成り立たない`/`確認できず`）を導き、確認 unit を組み立てる。
pub fn run_check_det(input: Value) -> Result<Value, InputError> {
    if !input.is_object() {
        return Err(InputError::new("入力は object でなければならない"));
    }
    let parsed: CheckDetInput = types::parse(input)?;
    let holds = schema::role("result_holds");
    let fails = schema::role("result_fails");
    let unknown = schema::role("result_unknown");

    let mut kind_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut check_results = Vec::new();
    let mut confirmations = Vec::new();

    for c in &parsed.checks {
        // Node（checks/det.mjs:7-17）と同じく、起こらない End は全体を落とさず
        // verdict: null・result: 確認できず として残りの検査を続ける
        let (verdict_val, conf_result) = match classify_check(&c.end) {
            Ok("成功") => (json!("成功"), holds),
            Ok("反例") => (json!("反例"), fails),
            Ok(other) => (json!(other), unknown),
            Err(_) => (Value::Null, unknown),
        };
        let n = kind_counts.entry(c.kind.clone()).or_insert(0);
        *n += 1;
        let conf_id = format!("confirm-{}-{n}", c.kind);
        let mut item = json!({
            "id": c.id,
            "kind": c.kind,
            "verdict": verdict_val,
        });
        if let Some(p) = &c.proof {
            item["proof_result"] = json!(p.result);
            item["return_to"] = json!(p.result.return_to(&c.end));
        }
        if let Some(paths) = &c.evidence_paths {
            item["evidence_paths"] = json!(paths);
        }
        check_results.push(item);
        confirmations.push(json!({
            "id": conf_id,
            "check_id": c.id,
            "kind": c.kind,
            "result": conf_result,
        }));
    }

    let mut review_units = Vec::new();
    for inv in &parsed.inventories {
        review_units.push(json!({
            "role": "extraction-reviewer",
            "perspective": "extraction",
            "unit_id": format!("extraction-{}", inv.target_id),
            "target_id": inv.target_id,
            "property_ids": [],
            "model_id": Value::Null,
            "judgment_ids": [],
        }));
    }
    for nf in &parsed.nonformal {
        review_units.push(json!({
            "role": "assurance-reviewer",
            "perspective": "nonformal",
            "unit_id": format!("nonformal-{}", nf.id),
            "target_id": Value::Null,
            "property_ids": [nf.id],
            "model_id": Value::Null,
            "judgment_ids": [],
        }));
    }
    for m in &parsed.models {
        let mps: BTreeSet<&str> = m.property_ids.iter().map(String::as_str).collect();
        let jids: Vec<&str> = parsed
            .judgments
            .iter()
            .filter(|j| mps.contains(j.model_property_id.as_str()))
            .map(|j| j.id.as_str())
            .collect();
        review_units.push(json!({
            "role": "fidelity-reviewer",
            "perspective": "fidelity",
            "unit_id": format!("fidelity-{}", m.id),
            "target_id": Value::Null,
            "property_ids": [],
            "model_id": m.id,
            "judgment_ids": jids,
        }));
    }
    if parsed.partitions_adopted {
        review_units.push(json!({
            "role": "composition-reviewer",
            "perspective": "composition",
            "unit_id": "composition",
            "target_id": Value::Null,
            "property_ids": [],
            "model_id": Value::Null,
            "judgment_ids": [],
        }));
    }

    let mut meaning = Vec::new();
    for r in &parsed.reviews {
        schema::check_enum("ConfirmationResult", &r.result)?;
        if let Some(stage) = r.review_stage.as_deref() {
            schema::check_enum("ReviewStage", stage)?;
        }
        if let Some(family) = r.model_family.as_deref() {
            schema::check_enum("ModelFamily", family)?;
        }
        let refs: Vec<&str> = r
            .findings
            .iter()
            .filter_map(|f| f.get("ref").and_then(Value::as_str))
            .collect();
        let return_to = if r.result == fails {
            review_return_to(&r.aspect)
        } else {
            None
        };
        let mut entry = serde_json::Map::new();
        entry.insert("aspect".to_string(), json!(r.aspect));
        entry.insert("result".to_string(), json!(r.result));
        entry.insert("finding_refs".to_string(), json!(refs));
        entry.insert("return_to".to_string(), json!(return_to));
        if let Some(stage) = &r.review_stage {
            entry.insert("review_stage".to_string(), json!(stage));
        }
        if let Some(family) = &r.model_family {
            entry.insert("model_family".to_string(), json!(family));
        }
        meaning.push(Value::Object(entry));
    }

    let mut out = serde_json::Map::new();
    out.insert("checks".to_string(), json!(check_results));
    out.insert("confirmations".to_string(), json!(confirmations));
    out.insert("review_units".to_string(), json!(review_units));
    out.insert("meaning".to_string(), json!(meaning));
    if let Some(policy) = &parsed.review_policy {
        let proof_holds = parsed
            .checks
            .iter()
            .any(|c| matches!(&c.proof, Some(p) if p.result == ProofResult::Proved))
            && check_results.iter().all(|c| c["verdict"] == "成功");
        let check = evaluate_review_policy(policy, &parsed.reviews, proof_holds, holds)?;
        out.insert("review_policy_check".to_string(), check);
    }

    Ok(Value::Object(out))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AggregatePropertyItem {
    id: String,
    facts: PropertyFacts,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AggregateInput {
    state_dir: String,
    properties: Vec<AggregatePropertyItem>,
    confirmations_unresolved: bool,
    uncovered_combinations: usize,
    pending_questions: usize,
    all_records_saved: bool,
    detection_unconfirmed: usize,
    has_counterexample: bool,
    has_unrunnable: bool,
    #[serde(default)]
    assurance_level: Option<String>,
}

/// 計画の検査のうち記録の無いもの（計画を照らせなければ `None`）と、照らした計画と記録（計画が無くても `None`）。
/// 照らせないまま検査の判定を受け取ると欠けを見落とすので、判定があれば拒む。
fn compare_with_plan(
    input: &AggregateInput,
) -> Result<(Option<Vec<MissingCheck>>, Option<PlanRecords>), InputError> {
    let state_dir = Path::new(&input.state_dir);
    let compared = if state_dir.is_dir() {
        PlanRecords::load(state_dir)
    } else {
        Err(InputError::new("state_dir がディレクトリでない"))
    };
    let judged = |p: &AggregatePropertyItem| !p.facts.check_verdicts.is_empty();
    let reason = match compared {
        Ok(Some(records)) => return Ok((Some(records.missing()), Some(records))),
        Ok(None) if !input.properties.iter().any(judged) => return Ok((Some(Vec::new()), None)),
        Err(_) if !input.properties.iter().any(judged) => return Ok((None, None)),
        Ok(None) => "計画が無い".to_string(),
        Err(e) => e.line(),
    };
    Err(InputError::new(format!(
        "検査の判定を計画と照らせない（state_dir: {}）: {reason}。計画を直すか、判定を渡さずに（check_verdicts を空にして）集約する",
        input.state_dir
    )))
}

/// `aggregate` サブコマンド: 性質ごとの判定と全体の完了/停止状態（SP-011・SP-015）を決定的に集約する。
/// 記録の無い検査は、始めていない検査として、当たる性質の判定に `未実行` を足す。
/// 無界の証明を主張する性質は、証明した検査が無ければ、渡された判定によらず成功にしない。
/// 渡された判定に、計画の検査の記録のうち成功でない判定を足す（渡された判定は消さない）。
/// 当たる検査が計画に無い性質に渡された `成功` は数えない。
/// 変異のある性質の検出能力は、入力の値でなく計画と記録から決める。
/// 直すまで検証しない性質と抜けた性質は、入力の値によらず成功にしない。
/// 4 区分は、残った保証水準と状態空間から導く。
/// 渡された保証水準は、完了し、全ての性質が検証済みで、sanity と変異のほかの検査が全て証明した run だけに残す。
pub fn run_aggregate(input: Value) -> Result<Value, InputError> {
    let mut parsed: AggregateInput = types::parse(input)?;
    if let Some(level) = &parsed.assurance_level {
        schema::check_enum("ProofAssuranceLevel", level)?;
    }
    let (missing, records) = compare_with_plan(&parsed)?;
    let known: BTreeSet<String> = parsed.properties.iter().map(|p| p.id.clone()).collect();
    let diagnosed = verifiability::diagnose_for_aggregate(Path::new(&parsed.state_dir), &known);
    let gaps = missing.as_deref().unwrap_or_default();
    // どの性質の検査か分からない欠けは、検査で得たどの成功も裏づけられない
    let unnamed_claim = records.as_ref().is_some_and(|r| r.has_unnamed_claim());
    let unresolved = unnamed_claim
        || gaps
            .iter()
            .any(|m| m.has_unknown_properties || m.own_properties.is_disjoint(&known));
    let mut prop_outputs = Vec::new();
    let mut required_verdicts = Vec::new();
    let mut unproved_certificates = Vec::new();
    let mut unchecked_properties = Vec::new();

    for p in &mut parsed.properties {
        verifiability::withhold_success(diagnosed.as_ref(), &p.id, &mut p.facts);
        let mut detection = records.as_ref().map(|r| r.detection(&p.id));
        // 判定を渡さない性質の記録は前の入力のものでありうるので、検出の根拠にしない
        if let Some(d) = detection.as_mut()
            && p.facts.check_verdicts.is_empty()
        {
            d.status = DETECTION_UNCONFIRMED;
            d.confirmed = false;
        }
        if let Some(d) = detection.as_ref().filter(|d| !d.mutation_ids.is_empty()) {
            p.facts.detection_performed = true;
            p.facts.detection_confirmed = d.confirmed;
            if d.status == DETECTION_UNCONFIRMED {
                parsed.detection_unconfirmed += 1;
            }
        }
        let mut unproved = Vec::new();
        let mut recorded = Vec::new();
        if let Some(r) = records
            .as_ref()
            .filter(|_| !p.facts.check_verdicts.is_empty())
        {
            unproved = r.unproved(&p.id);
            recorded = r.recorded_failures(&p.id);
        }
        let mut is_unproved = !unproved.is_empty();
        p.facts.check_verdicts.extend(unproved);
        p.facts.check_verdicts.extend(recorded);
        // 証明の主張と記録の照合は渡された判定のある性質だけを見るので、その後に除く
        if records.as_ref().is_some_and(|r| !r.has_check_of(&p.id)) {
            let given = p.facts.check_verdicts.len();
            p.facts.check_verdicts.retain(|v| v != "成功");
            if p.facts.check_verdicts.len() < given {
                unchecked_properties.push(p.id.clone());
            }
        }
        let mut vs = property_verdicts(&p.facts)?;
        let affected = gaps.iter().any(|m| m.affected_properties.contains(&p.id));
        if affected || (unresolved && !p.facts.check_verdicts.is_empty() && is_success(&vs)) {
            is_unproved |= unnamed_claim;
            p.facts.check_verdicts.push(UNRUN.to_string());
            vs = property_verdicts(&p.facts)?;
        }
        if is_unproved {
            unproved_certificates.push(p.id.clone());
        }
        let success = is_success(&vs);
        required_verdicts.push(vs.clone());
        prop_outputs.push(json!({
            "id": p.id,
            "verdict": vs,
            "is_success": success,
            "detection": detection
                .map(|d| json!({ "status": d.status, "mutation_ids": d.mutation_ids })),
        }));
    }

    for id in verifiability::absent_from(diagnosed.as_ref(), &known) {
        let vs = vec!["未確認".to_string()];
        required_verdicts.push(vs.clone());
        prop_outputs.push(json!({
            "id": id,
            "verdict": vs,
            "is_success": false,
            "detection": records.as_ref().map(|r| json!({
                "status": DETECTION_UNCONFIRMED,
                "mutation_ids": r.detection(id).mutation_ids,
            })),
        }));
    }

    let is_verified = required_verdicts
        .iter()
        .all(|vs| matches!(vs.as_slice(), [v] if v == "検証済み"));
    let global = GlobalFacts {
        required_verdicts,
        confirmations_unresolved: parsed.confirmations_unresolved
            || missing.is_none()
            || unresolved
            || diagnosed.as_ref().is_none_or(|d| d.has_defects),
        uncovered_combinations: parsed.uncovered_combinations,
        pending_questions: parsed.pending_questions,
        all_records_saved: parsed.all_records_saved,
        detection_unconfirmed: parsed.detection_unconfirmed,
        has_counterexample: parsed.has_counterexample,
        has_unrunnable: parsed.has_unrunnable,
    };
    let (status, unmet) = decide_status(&global);
    let is_proved = status == "完了"
        && is_verified
        && records.as_ref().is_some_and(PlanRecords::is_fully_proved);
    let assurance_level = parsed.assurance_level.map(|level| {
        if is_proved {
            level
        } else {
            "unverified".to_string()
        }
    });
    let report_quadrants = assurance_level.as_deref().and_then(|level| {
        report_quadrants::derive(Path::new(&parsed.state_dir), level, &prop_outputs).ok()
    });

    Ok(json!({
        "status": status,
        "unmet": unmet,
        "properties": prop_outputs,
        "missing_checks": missing
            .as_ref()
            .map(|ms| ms.iter().map(|m| m.id.as_str()).collect::<Vec<_>>()),
        "unproved_certificates": missing.as_ref().map(|_| unproved_certificates),
        "unchecked_properties": missing.as_ref().map(|_| unchecked_properties),
        "verifiability": diagnosed.map(|d| d.listed),
        "assurance_level": assurance_level,
        "report_quadrants": report_quadrants,
    }))
}

fn property_verdicts(facts: &PropertyFacts) -> Result<Vec<String>, InputError> {
    let verdicts = aggregate_property(facts)?;
    Ok(verdicts.into_iter().map(String::from).collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenderInput {
    result: Value,
}

/// 検査か確認の `return_to` を示す行。
fn return_to_line(item: &Value) -> Option<String> {
    let rt = item.get("return_to")?.as_object()?;
    let stage = rt.get("stage").and_then(Value::as_str).unwrap_or("");
    let rerun = rt.get("rerun").and_then(Value::as_str).unwrap_or("");
    Some(format!("  - 直す段: {stage}。{rerun}"))
}

/// 保証水準の表示用ラベル。軽量パス（未レビュー証明）を独立レビュー済み証明と厳格に区別する。
fn assurance_level_label(level: &str) -> &'static str {
    match level {
        "independently_reviewed_proof" => "独立レビュー済み証明（independently_reviewed_proof）",
        "unreviewed_tool_proof" => {
            "軽量パス・未レビュー証明（unreviewed_tool_proof。独立レビュー未経由のため本証明と区別）"
        }
        "tested_only" => "テスト確認のみ（tested_only）",
        "unverified" => "未検証（unverified）",
        _ => "未検証（unverified）",
    }
}

/// 4 区分レポート（`result.report_quadrants`）の Markdown 節を組み立てる。
fn render_quadrants_section(r: &Value) -> Result<Vec<String>, InputError> {
    let Some(q) = r.get("report_quadrants") else {
        return Ok(Vec::new());
    };
    if q.is_null() {
        return Ok(Vec::new());
    }
    let problems = crate::contract::validate_against_def("ReportQuadrants", q);
    if !problems.is_empty() {
        return Err(InputError::new(format!(
            "result.report_quadrants がスキーマに合わない: {}",
            problems.join("; ")
        )));
    }
    let parsed: types::ReportQuadrants = types::parse(q.clone())?;
    report_quadrants::check_proved(r, &parsed)?;
    let mut out = vec![String::new(), "## 4 区分報告".into()];
    let sections: [(&str, &[String]); 4] = [
        ("### 数学的に証明できた範囲", &parsed.proved),
        ("### テスト／E2E で確認した範囲", &parsed.tested),
        ("### 証明の前提（Assumptions）", &parsed.assumptions),
        ("### 仕様の範囲外（Out of Scope）", &parsed.out_of_scope),
    ];
    for (heading, items) in sections {
        out.push(String::new());
        out.push(heading.into());
        out.push(String::new());
        if items.is_empty() {
            out.push("（なし）".into());
        } else {
            for item in items {
                out.push(format!("- {item}"));
            }
        }
    }
    Ok(out)
}

/// `render` サブコマンド（`scripts/lib/render.mjs` の Rust 移植、SP-FORMALMETHOD-003・AC-21）。
pub fn run_render(input: Value) -> Result<Value, InputError> {
    let parsed: RenderInput = types::parse(input)?;
    let r = &parsed.result;
    let status = r
        .get("status")
        .and_then(Value::as_str)
        .ok_or_else(|| InputError::new("result.status が文字列でない"))?;
    let props = r
        .get("properties")
        .and_then(Value::as_array)
        .ok_or_else(|| InputError::new("result.properties が配列でない"))?;
    let checks = r
        .get("checks")
        .and_then(Value::as_array)
        .ok_or_else(|| InputError::new("result.checks が配列でない"))?;

    let mut lines: Vec<String> = vec![
        "# formal-method の結果".into(),
        String::new(),
        format!("状態: {status}"),
    ];
    if let Some(level_val) = r.get("assurance_level")
        && !level_val.is_null()
    {
        let level = level_val
            .as_str()
            .ok_or_else(|| InputError::new("result.assurance_level が文字列でない"))?;
        schema::check_enum("ProofAssuranceLevel", level)?;
        lines.push(format!("保証水準: {}", assurance_level_label(level)));
    }
    lines.extend(render_quadrants_section(r)?);
    lines.push(String::new());
    lines.push("## 性質".into());
    lines.push(String::new());
    if props.is_empty() {
        lines.push("（必要な性質は無い）".into());
    }
    for p in props {
        let pid = p["id"].as_str().unwrap_or("");
        let verdict = p
            .get("verdict")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("・")
            })
            .unwrap_or_default();
        let ccount = p
            .get("check_ids")
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);
        let det = p
            .get("detection")
            .and_then(|d| d.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("");
        lines.push(format!(
            "- {pid}: {verdict}（検査 {ccount} 件、検出能力 {det}）"
        ));
    }

    lines.extend(verifiability::render_section(r)?);

    lines.push(String::new());
    lines.push("## 検査".into());
    lines.push(String::new());
    for c in checks {
        let cid = c["id"].as_str().unwrap_or("");
        let ckind = c["kind"].as_str().unwrap_or("");
        let cv = c["verdict"].as_str().unwrap_or("");
        match c.get("proof_result").and_then(Value::as_str) {
            Some(pr) => lines.push(format!("- {cid}（{ckind}）: {cv}（{pr}）")),
            None => lines.push(format!("- {cid}（{ckind}）: {cv}")),
        }
        lines.extend(return_to_line(c));
        if let Some(paths) = c.get("evidence_paths").and_then(Value::as_array) {
            for path in paths.iter().filter_map(Value::as_str) {
                lines.push(format!("  - ログ: {path}"));
            }
        }
    }

    // 確認の結果。成り立たない指摘は、検査の成否とは別に直す段を示す
    let meaning: Vec<&Value> = r
        .get("confirmations")
        .and_then(|c| c.get("meaning"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter(|m| m.is_object()).collect())
        .unwrap_or_default();
    if !meaning.is_empty() {
        lines.push(String::new());
        lines.push("## 確認".into());
        lines.push(String::new());
        for m in meaning {
            let mut aspect = m["aspect"].as_str().unwrap_or("").to_string();
            let reviewed_by: Vec<&str> = ["review_stage", "model_family"]
                .iter()
                .filter_map(|key| m[*key].as_str())
                .collect();
            if !reviewed_by.is_empty() {
                aspect.push_str(&format!("（{}）", reviewed_by.join("・")));
            }
            let result = m["result"].as_str().unwrap_or("");
            let refs: Vec<&str> = m["finding_refs"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            if refs.is_empty() {
                lines.push(format!("- {aspect}: {result}"));
            } else {
                lines.push(format!("- {aspect}: {result}（指摘: {}）", refs.join("・")));
            }
            lines.extend(return_to_line(m));
        }
    }

    if let Some(unverified) = r.get("unverified").and_then(Value::as_array)
        && !unverified.is_empty()
    {
        lines.push(String::new());
        lines.push("## 未検証".into());
        lines.push(String::new());
        for u in unverified {
            lines.push(format!(
                "- {}",
                u.as_str().map_or_else(|| u.to_string(), String::from)
            ));
        }
    }

    // 主題ごとの原因。直す段は原因と、検査の return_to から読む
    if let Some(causes) = r.get("causes").and_then(Value::as_array)
        && !causes.is_empty()
    {
        lines.push(String::new());
        lines.push("## 原因".into());
        lines.push(String::new());
        for c in causes {
            let subject = &c["subject"];
            let kind = subject["kind"].as_str().unwrap_or("");
            let of = subject["check_id"]
                .as_str()
                .or(subject["id"].as_str())
                .unwrap_or("");
            let cause = c["cause"].as_str().unwrap_or("");
            lines.push(format!("- {kind} {of}: {cause}"));
        }
    }

    if let Some(sr) = r.get("stop_report").and_then(Value::as_object) {
        lines.push(String::new());
        lines.push("## 停止の報告".into());
        lines.push(String::new());
        lines.push(format!(
            "段: {}",
            sr.get("stage").and_then(Value::as_str).unwrap_or("")
        ));
        if let Some(reasons) = sr.get("reasons").and_then(Value::as_array) {
            for reason in reasons {
                let code = reason["code"].as_str().unwrap_or("");
                let stage = reason["stage"].as_str().unwrap_or("");
                lines.push(format!("- {code}（{stage}）"));
            }
        }
    }

    if let Some(qs) = r.get("questions").and_then(Value::as_array)
        && !qs.is_empty()
    {
        lines.push(String::new());
        lines.push("## 回答を待つ問い".into());
        lines.push(String::new());
        for q in qs {
            let qid = q["id"].as_str().unwrap_or("");
            let md = q["missing_decision"].as_str().unwrap_or("");
            lines.push(format!("- {qid}: {md}"));
        }
    }

    lines.push(String::new());
    Ok(json!({ "markdown": lines.join("\n") }))
}
