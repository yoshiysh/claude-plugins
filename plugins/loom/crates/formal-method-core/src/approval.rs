//! 実コード検証の計画の承認（`approve-plan`）と、`run-checks` の前の承認・軽量パスの照合。
//! 承認は計画の外（`out/approval.json`）に置き、計画の指紋で結ぶ。計画に書くと、計画を見たレビューの記録が承認で古くなる。

use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::ledger::{changed_inputs, pre_plan_shortages};
use crate::report_quadrants::code_targets;
use crate::run_checks::{model_paths, read_json_file};
use crate::storage::{StateLock, write_checked};
use crate::types::{self, PlanApproval, ReviewPolicy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

const APPROVAL: &str = "out/approval.json";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovePlanInput {
    state_dir: String,
    approved_at: String,
}

fn read_contract(state_dir: &Path, rel: &str, def: &str) -> Result<(Value, String), InputError> {
    let (value, digest) = read_json_file(&state_dir.join(rel), rel)?;
    let problems = validate_against_def(def, &value);
    if problems.is_empty() {
        return Ok((value, digest));
    }
    Err(InputError::new(format!(
        "{rel} が契約スキーマに合わない: {}",
        problems.join("; ")
    )))
}

fn policy_of(plan_payload: &Value) -> Result<Option<ReviewPolicy>, InputError> {
    match plan_payload.get("review_policy") {
        None => Ok(None),
        Some(policy) => types::parse(policy.clone()).map(Some),
    }
}

fn needs_approval(policy: &ReviewPolicy) -> bool {
    !policy.lightweight_unreviewed && policy.stages.iter().any(|s| s == "pre_plan")
}

/// 実コードを検証する計画に、依頼が書いていない欄で求める方針（`$defs/CodeVerification` の説明）。
fn standard_policy() -> Value {
    json!({
        "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2,
        "require_callsite_check": true,
        "lightweight_unreviewed": false
    })
}

/// モデルの `code_target` が、依頼の言語と前提の範囲にあるか。
fn check_code_targets(targets: &[Value], rel: &str, conditions: &Value) -> Result<(), InputError> {
    let language = &conditions["language"];
    let allowed = conditions["allowed_assumptions"].as_array();
    for target in targets {
        if !language.is_null() && target["language"] != *language {
            return Err(InputError::new(format!(
                "モデルの code_target.language（{}）が {rel} の code_verification.language（{language}）と違う",
                target["language"]
            )));
        }
        let assumed = target["allowed_assumptions"].as_array();
        let outside = allowed.and_then(|allowed| {
            let mut used = assumed.into_iter().flatten();
            used.find(|a| !allowed.contains(a))
        });
        if let Some(name) = outside {
            return Err(InputError::new(format!(
                "モデルの code_target.allowed_assumptions の {name} が {rel} の code_verification.allowed_assumptions に無い"
            )));
        }
    }
    Ok(())
}

/// 計画とモデルが、依頼の `code_verification` に書かれた条件と合うか。
/// 実コードのモデルがあれば、依頼が書いていない方針の欄は標準の値を求める。
fn check_against_request(
    state_dir: &Path,
    policy: Option<&ReviewPolicy>,
) -> Result<(), InputError> {
    let rel = contract_rel_path("request", None)?;
    let conditions = if matches!(state_dir.join(&rel).try_exists(), Ok(false)) {
        Value::Null
    } else {
        let (request, _) = read_contract(state_dir, &rel, "ContractRequest")?;
        request["payload"]["code_verification"].clone()
    };
    let targets = code_targets(state_dir)?;
    check_code_targets(&targets, &rel, &conditions)?;
    let requested = &conditions["review_policy"];
    let is_lightweight = policy.is_some_and(|p| p.lightweight_unreviewed);
    if is_lightweight && requested["lightweight_unreviewed"] != json!(true) {
        return Err(InputError::new(format!(
            "計画の review_policy.lightweight_unreviewed が true だが、{rel} の code_verification.review_policy が軽量パスを許していない。計画を直すか、利用者が許した依頼で受け付け直す"
        )));
    }
    let mut wanted = if targets.is_empty() {
        json!({})
    } else {
        standard_policy()
    };
    for (key, value) in requested.as_object().into_iter().flatten() {
        wanted[key.as_str()] = value.clone();
    }
    let planned = serde_json::to_value(policy)
        .map_err(|e| InputError::new(format!("review_policy を JSON にできない: {e}")))?;
    let differing: Vec<String> = wanted
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(key, value)| !is_same(&planned[key.as_str()], value))
        .map(|(key, value)| format!("{key}（求める値 {value}）"))
        .collect();
    if differing.is_empty() {
        return Ok(());
    }
    Err(InputError::new(format!(
        "計画の review_policy が、{rel} の code_verification.review_policy か、書かれていない欄の標準の値と違う: {}",
        differing.join("・")
    )))
}

/// 承認する計画が、今の全てのモデルを見て作られているか。モデルが変われば、承認した仕様でなくなる。
fn check_plan_inputs(state_dir: &Path, rel: &str, plan: &Value) -> Result<(), InputError> {
    let mut problems = changed_inputs(state_dir, rel, plan);
    let inputs = plan["meta"]["input_digests"].as_array();
    for path in model_paths(state_dir)? {
        let model = path
            .strip_prefix(state_dir)
            .unwrap_or(&path)
            .to_string_lossy();
        let is_listed = |dep: &Value| dep["path"] == *model;
        if !inputs.into_iter().flatten().any(is_listed) {
            problems.push(format!("{rel}: meta.input_digests に {model} が無い"));
        }
    }
    if problems.is_empty() {
        return Ok(());
    }
    Err(InputError::new(format!(
        "計画が今のモデルから作られていない: {}",
        problems.join("; ")
    )))
}

/// 配列は順を問わない（`stages`）。
fn is_same(planned: &Value, wanted: &Value) -> bool {
    match (planned.as_array(), wanted.as_array()) {
        (Some(a), Some(b)) => a.iter().all(|x| b.contains(x)) && b.iter().all(|x| a.contains(x)),
        _ => planned == wanted,
    }
}

/// `run-checks` が、検査の記録に触れる前に呼ぶ。
pub(crate) fn require(state_dir: &Path, plan: &Value, plan_digest: &str) -> Result<(), InputError> {
    let policy = policy_of(&plan["payload"])?;
    check_against_request(state_dir, policy.as_ref())?;
    if !policy.as_ref().is_some_and(needs_approval) {
        return Ok(());
    }
    check_plan_inputs(state_dir, &contract_rel_path("plan", None)?, plan)?;
    let how = "計画のレビューと利用者の承認を得て approve-plan を呼ぶ";
    if matches!(state_dir.join(APPROVAL).try_exists(), Ok(false)) {
        return Err(InputError::new(format!(
            "計画が承認されていない（{APPROVAL} が無い）。{how}"
        )));
    }
    let (value, _) = read_contract(state_dir, APPROVAL, "PlanApproval")?;
    let approval: PlanApproval = types::parse(value)?;
    if approval.plan_digest != plan_digest {
        return Err(InputError::new(format!(
            "{APPROVAL} は今の計画の承認でない（承認した計画={}, 今の計画={plan_digest}）。{how}",
            approval.plan_digest
        )));
    }
    Ok(())
}

/// `approve-plan` サブコマンド: 利用者が承認した今の計画の指紋を `out/approval.json` に書く。
pub fn run_approve_plan(input: Value) -> Result<Value, InputError> {
    let parsed: ApprovePlanInput = types::parse(input)?;
    if parsed.approved_at.is_empty() {
        return Err(InputError::new("approved_at が空でない文字列でない"));
    }
    let state_dir = Path::new(&parsed.state_dir);
    let plan_rel = contract_rel_path("plan", None)?;
    let (plan, plan_digest) = read_contract(state_dir, &plan_rel, "ContractPlan")?;
    let policy = policy_of(&plan["payload"])?;
    check_against_request(state_dir, policy.as_ref())?;
    let Some(policy) = policy.filter(needs_approval) else {
        return Err(InputError::new(format!(
            "{plan_rel} は承認の要る計画でない（review_policy が無い、軽量パス、または stages に pre_plan が無い）"
        )));
    };
    check_plan_inputs(state_dir, &plan_rel, &plan)?;
    let missing = pre_plan_shortages(state_dir, policy);
    if !missing.is_empty() {
        return Err(InputError::new(format!(
            "計画前のレビューが揃っていないので承認できない: {}",
            missing.join("; ")
        )));
    }
    let approval = PlanApproval {
        plan_digest: plan_digest.clone(),
        approved_at: parsed.approved_at,
    };
    let bytes = serde_json::to_vec(&approval)
        .map_err(|e| InputError::new(format!("承認を JSON にできない: {e}")))?;
    let unwritable = |e: crate::storage::StorageError| InputError::new(e.message());
    let _lock = StateLock::acquire(state_dir).map_err(unwritable)?;
    write_checked(&state_dir.join(APPROVAL), &bytes).map_err(unwritable)?;
    Ok(json!({ "path": APPROVAL, "plan_digest": plan_digest }))
}
