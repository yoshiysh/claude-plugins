//! `run-checks` サブコマンド（FM-4 #295）。
//!
//! `state_dir/out/plan.json` と `state_dir/out/models/` のみを入力として、
//! `SolverAdapter` 経由で Z3 等のソルバを並列実行し、反例再実行・静的確認（節切り取り）・性能計測を行い、
//! 各検査の契約ファイル `state_dir/out/checks/<check_id>.json`（`$defs/ContractChecks`）を
//! atomic write で確定して `ledger.json` 互換の構造を返す（INV-V2・INV-V4）。

use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::process::run_process;
use crate::request::is_valid_id;
use crate::scheduler::{ScheduledExecution, run_executions};
use crate::sexpr::{ClauseSpec, ablate, clause_shape_problem};
use crate::solver::{
    AdapterRegistry, ExecutionOutcome, ExecutionSpec, ProcessStats, SolverAdapter,
};
use crate::storage::{StateLock, sha256_bytes, write_checked};
use crate::types;
use crate::verdict::classify_check;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

const DEFAULT_TOOL_TIME_LIMIT_S: u64 = 30;
const REPORT_RESERVE_MS: u64 = 60_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunChecksInput {
    state_dir: String,
    #[serde(default = "default_adapter")]
    adapter: String,
    #[serde(default)]
    executable_override: Option<String>,
    #[serde(default)]
    concurrency: Option<usize>,
    #[serde(default)]
    budget_seconds: Option<u64>,
    #[serde(default)]
    max_checks: Option<usize>,
    #[serde(default)]
    only_check_ids: Option<Vec<String>>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    now: Option<String>,
}

fn default_adapter() -> String {
    "z3".to_string()
}

struct PlannedCheck {
    id: String,
    kind: String,
    target_id: Option<String>,
    expected: String,
    with_model: bool,
    tool_time_limit_seconds: u64,
    depends_on: Vec<String>,
    input_refs: Vec<String>,
}

struct ModelPropClauses {
    clauses: Vec<ClauseSpec>,
}

/// 検査に使える時間予算（ミリ秒、`clock.mjs` の `reserveMs` と同規則）。
fn usable_budget_ms(budget_seconds: u64) -> u64 {
    let total_ms = budget_seconds.saturating_mul(1000);
    let reserve = REPORT_RESERVE_MS.min(total_ms / 4);
    total_ms.saturating_sub(reserve)
}

fn ms_metric(v: Option<u64>) -> Value {
    match v {
        Some(n) => json!({ "value": n, "unit": "ms" }),
        None => json!({ "status": "取得できず", "reason": "時間を測れなかった" }),
    }
}

fn bytes_metric(v: Option<u64>) -> Value {
    match v {
        Some(n) => json!({ "value": n, "unit": "bytes" }),
        None => json!({ "status": "取得できず", "reason": "常駐メモリの標本を取れなかった" }),
    }
}

fn unavailable_metric(reason: &str) -> Value {
    json!({ "status": "取得できず", "reason": reason })
}

fn not_applicable_metric(reason: &str) -> Value {
    json!({ "status": "該当なし", "reason": reason })
}

fn read_json_file(path: &Path, label: &str) -> Result<(Value, String), InputError> {
    let bytes = fs::read(path)
        .map_err(|e| InputError::new(format!("{label} を読めない（{}）: {e}", path.display())))?;
    let digest = sha256_bytes(&bytes);
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| InputError::new(format!("{label} が JSON でない: {e}")))?;
    Ok((val, digest))
}

/// `state_dir` 相対の入力参照を安全に解決して読み込む（`..` や絶対パスを拒否）。
fn resolve_input_ref(state_dir: &Path, rel: &str) -> Result<PathBuf, InputError> {
    let p = Path::new(rel);
    if p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(InputError::new(format!(
            "input_ref が state_dir の外を指している: {rel}"
        )));
    }
    Ok(state_dir.join(p))
}

/// `state_dir/out/models/*.json` から `model_property_id -> clauses` を集める。
fn load_model_clauses(state_dir: &Path) -> BTreeMap<String, ModelPropClauses> {
    let mut map = BTreeMap::new();
    let dir = state_dir.join("out").join("models");
    let Ok(entries) = fs::read_dir(&dir) else {
        return map;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();
    for path in paths {
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let props = val
            .get("payload")
            .and_then(|p| p.get("properties"))
            .or_else(|| val.get("properties"))
            .and_then(Value::as_array);
        let Some(props) = props else {
            continue;
        };
        for prop in props {
            let Some(pid) = prop.get("id").and_then(Value::as_str) else {
                continue;
            };
            let Some(clauses_arr) = prop.get("clauses").and_then(Value::as_array) else {
                continue;
            };
            let clauses: Vec<ClauseSpec> = clauses_arr
                .iter()
                .filter_map(|c| {
                    let name = c.get("name").and_then(Value::as_str)?.to_string();
                    let role = c
                        .get("role")
                        .and_then(Value::as_str)
                        .unwrap_or("rule")
                        .to_string();
                    Some(ClauseSpec { name, role })
                })
                .collect();
            if !clauses.is_empty() {
                map.insert(pid.to_string(), ModelPropClauses { clauses });
            }
        }
    }
    map
}

/// `out/plan.json` の `payload` から実行対象の検査一覧（`checks` + `sanity` + `mutations`）を組み立てる。
fn extract_planned_checks(payload: &Value) -> Result<Vec<PlannedCheck>, InputError> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();

    if let Some(checks) = payload.get("checks").and_then(Value::as_array) {
        for c in checks {
            let id = c
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| is_valid_id(s))
                .ok_or_else(|| InputError::new("plan.checks に不正な id がある"))?
                .to_string();
            if !seen.insert(id.clone()) {
                return Err(InputError::new(format!("計画の検査 id が重複: {id}")));
            }
            let kind = c
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("property")
                .to_string();
            let target_id = c.get("target_id").and_then(Value::as_str).map(String::from);
            let expected = c
                .get("expected")
                .and_then(Value::as_str)
                .unwrap_or("unsat")
                .to_string();
            let with_model = c
                .get("with_model")
                .and_then(Value::as_bool)
                .unwrap_or(kind == "property");
            let tool_time_limit_seconds = c
                .get("tool_time_limit_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TOOL_TIME_LIMIT_S);
            let depends_on: Vec<String> = c
                .get("depends_on")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            let input_refs: Vec<String> = c
                .get("input_refs")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            out.push(PlannedCheck {
                id,
                kind,
                target_id,
                expected,
                with_model,
                tool_time_limit_seconds,
                depends_on,
                input_refs,
            });
        }
    }

    if let Some(sanity) = payload.get("sanity").and_then(Value::as_array) {
        for s in sanity {
            let id = s
                .get("id")
                .and_then(Value::as_str)
                .filter(|x| is_valid_id(x))
                .ok_or_else(|| InputError::new("plan.sanity に不正な id がある"))?
                .to_string();
            if !seen.insert(id.clone()) {
                return Err(InputError::new(format!("計画の sanity id が重複: {id}")));
            }
            let target_id = s
                .get("model_property_id")
                .and_then(Value::as_str)
                .map(String::from);
            let expected = s
                .get("expected")
                .and_then(Value::as_str)
                .unwrap_or("sat")
                .to_string();
            let tool_time_limit_seconds = s
                .get("tool_time_limit_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TOOL_TIME_LIMIT_S);
            let input_refs: Vec<String> = s
                .get("input_refs")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            out.push(PlannedCheck {
                id,
                kind: "sanity".to_string(),
                target_id,
                expected,
                with_model: false,
                tool_time_limit_seconds,
                depends_on: Vec::new(),
                input_refs,
            });
        }
    }

    if let Some(mutations) = payload.get("mutations").and_then(Value::as_array) {
        for m in mutations {
            let id = m
                .get("id")
                .and_then(Value::as_str)
                .filter(|x| is_valid_id(x))
                .ok_or_else(|| InputError::new("plan.mutations に不正な id がある"))?
                .to_string();
            if !seen.insert(id.clone()) {
                return Err(InputError::new(format!("計画の mutation id が重複: {id}")));
            }
            let target_id = m
                .get("property_id")
                .and_then(Value::as_str)
                .map(String::from);
            let expected = m
                .get("expected")
                .and_then(Value::as_str)
                .unwrap_or("sat")
                .to_string();
            let tool_time_limit_seconds = m
                .get("tool_time_limit_seconds")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TOOL_TIME_LIMIT_S);
            let mut input_refs = Vec::new();
            if let Some(mref) = m.get("mutation_ref").and_then(Value::as_str) {
                input_refs.push(mref.to_string());
            } else if let Some(arr) = m.get("input_refs").and_then(Value::as_array) {
                input_refs.extend(arr.iter().filter_map(Value::as_str).map(String::from));
            }
            out.push(PlannedCheck {
                id,
                kind: "mutation".to_string(),
                target_id,
                expected,
                with_model: false,
                tool_time_limit_seconds,
                depends_on: Vec::new(),
                input_refs,
            });
        }
    }

    Ok(out)
}

/// 既存の `out/checks/<id>.json` が有効かつ `input_digests` が一致していれば、その判定を返す（新 D4 再利用）。
fn try_reuse_existing(
    state_dir: &Path,
    check_id: &str,
    expected_digests: &[Value],
) -> Option<String> {
    let rel = contract_rel_path("checks", Some(check_id)).ok()?;
    let path = state_dir.join(&rel);
    let bytes = fs::read(&path).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    if !validate_against_def("ContractChecks", &val).is_empty() {
        return None;
    }
    let cur_digests = val
        .get("meta")
        .and_then(|m| m.get("input_digests"))
        .and_then(Value::as_array)?;
    if cur_digests.as_slice() != expected_digests {
        return None;
    }
    val.get("payload")
        .and_then(|p| p.get("verdict"))
        .and_then(Value::as_str)
        .map(String::from)
}

/// 反例再実行（`property` が `"反例"` のとき証人を抽出して replay を 1 回実行）。
fn run_counterexample_replay(
    executable: &Path,
    adapter: &dyn SolverAdapter,
    query: &str,
    outcome: &ExecutionOutcome,
    tool_time_limit_seconds: u64,
    remaining_ms: Option<u64>,
    abort_flag: &Arc<AtomicBool>,
) -> Value {
    let stdout_text = String::from_utf8_lossy(&outcome.stdout);
    let Some((_, model_text)) = adapter.split_answer(&stdout_text) else {
        return json!({
            "status": "証人を取得できず",
            "reason": "モデル出力から答え行を分離できない",
            "model_cut": outcome.model_cut,
        });
    };
    match adapter.read_witness(&model_text, query) {
        Err(reason) => json!({
            "status": "証人を取得できず",
            "reason": reason,
            "model_cut": outcome.model_cut,
        }),
        Ok(witness) => {
            let Some(replay_q) = adapter.replay_query(query, &witness.asserts) else {
                return json!({
                    "status": "再実行を組み立てられず",
                    "witness": witness,
                    "model_cut": outcome.model_cut,
                });
            };
            let replay_spec = ExecutionSpec {
                execution_id: format!("{}-replay", outcome.execution_id),
                kind: "replay".to_string(),
                query: replay_q,
                with_model: false,
                expected: "sat".to_string(),
                tool_time_limit_seconds,
                deadline_ms: remaining_ms,
            };
            let replay_out = run_process(executable, &replay_spec, adapter, abort_flag);
            let replay_verdict = classify_check(&replay_out.end).unwrap_or("実行失敗");
            json!({
                "status": if replay_verdict == "成功" { "再現確認済み" } else { "再現未確認" },
                "witness": witness,
                "replay_verdict": replay_verdict,
                "replay_end": replay_out.end,
                "model_cut": outcome.model_cut,
            })
        }
    }
}

struct ToolExecCtx<'a> {
    executable: &'a Path,
    adapter: &'a dyn SolverAdapter,
    abort_flag: &'a Arc<AtomicBool>,
}

/// 静的確認（節切り取り `ablation`：`goal_only`, `premise_and_goal`, `rule_and_goal` の 3 通りを実行）。
fn run_static_ablation(
    ctx: &ToolExecCtx<'_>,
    check_id: &str,
    query: &str,
    clauses: &[ClauseSpec],
    tool_time_limit_seconds: u64,
    remaining_ms: Option<u64>,
) -> Value {
    if let Some(problem) = clause_shape_problem(query, clauses) {
        return json!({
            "performed": false,
            "reason": problem,
            "runs": [],
        });
    }
    let goal: Vec<&str> = clauses
        .iter()
        .filter(|c| c.role == "goal")
        .map(|c| c.name.as_str())
        .collect();
    let premise: Vec<&str> = clauses
        .iter()
        .filter(|c| c.role == "premise")
        .map(|c| c.name.as_str())
        .collect();
    let rule: Vec<&str> = clauses
        .iter()
        .filter(|c| c.role == "rule")
        .map(|c| c.name.as_str())
        .collect();

    let mut prem_goal = premise.clone();
    prem_goal.extend_from_slice(&goal);
    let mut rule_goal = rule.clone();
    rule_goal.extend_from_slice(&goal);

    let variants: [(&str, Vec<&str>); 3] = [
        ("goal_only", goal),
        ("premise_and_goal", prem_goal),
        ("rule_and_goal", rule_goal),
    ];

    let mut runs = Vec::new();
    for (label, keep) in variants {
        let Some(ablated) = ablate(query, &keep) else {
            runs.push(json!({
                "variant": label,
                "verdict": "実行失敗",
                "reason": "節切り取りの query を組み立てられない",
            }));
            continue;
        };
        let spec = ExecutionSpec {
            execution_id: format!("{check_id}-ablation-{label}"),
            kind: "ablation".to_string(),
            query: ablated,
            with_model: false,
            expected: "sat".to_string(),
            tool_time_limit_seconds,
            deadline_ms: remaining_ms,
        };
        let out = run_process(ctx.executable, &spec, ctx.adapter, ctx.abort_flag);
        let verdict = classify_check(&out.end).unwrap_or("実行失敗");
        runs.push(json!({
            "variant": label,
            "verdict": verdict,
            "end": out.end,
            "elapsed_ms": out.stats.elapsed_ms,
        }));
    }
    json!({
        "performed": true,
        "runs": runs,
    })
}

fn check_performance_json(
    stats: &ProcessStats,
    adapter: &dyn SolverAdapter,
    static_checks: Option<Value>,
) -> Value {
    let mut obj = json!({
        "elapsed_ms": ms_metric(stats.elapsed_ms),
        "cpu_time_ms": ms_metric(stats.cpu_time_ms),
        "peak_rss_bytes": bytes_metric(stats.peak_rss_bytes),
        "build_ms": not_applicable_metric(adapter.build_not_applicable_reason()),
        "cost": unavailable_metric("費用は CLI から観測できない"),
        "retries": { "value": 0, "unit": "count" },
    });
    if let Some(sc) = static_checks {
        obj["static_checks"] = sc;
    }
    obj
}

fn build_findings(executed: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    let tool_time: Vec<&str> = executed
        .iter()
        .filter(|x| x["end"]["time_limit_hit"].as_str() == Some("道具"))
        .filter_map(|x| x["check_id"].as_str())
        .collect();
    if !tool_time.is_empty() {
        out.push(json!({
            "id": "finding-tool-time-limit",
            "problem": "道具自身の時間の上限に達した実行がある",
            "evidence": format!("実行: {}", tool_time.join(", ")),
            "candidates": [
                { "change": "検査の範囲を分ける", "keeps_scope_and_assurance": "分けた範囲の和が元の範囲と同じなら保つ" },
                { "change": "道具の時間の上限を上げる", "keeps_scope_and_assurance": "範囲と保証は変わらない" }
            ],
            "decision": "この run では採用しない",
            "reason": "run の中で計画を変えない",
        }));
    }
    let unknown: Vec<&str> = executed
        .iter()
        .filter(|x| {
            x["end"]["tool_result"].as_str() == Some("判定できない")
                && x["end"]["time_limit_hit"].is_null()
        })
        .filter_map(|x| x["check_id"].as_str())
        .collect();
    if !unknown.is_empty() {
        out.push(json!({
            "id": "finding-unknown",
            "problem": "道具が判定できないと返した実行がある",
            "evidence": format!("実行: {}", unknown.join(", ")),
            "candidates": [
                { "change": "検査を単独で動かす", "keeps_scope_and_assurance": "範囲と保証は変わらない" }
            ],
            "decision": "この run では採用しない",
            "reason": "run の中で計画を変えない",
        }));
    }
    let requester: Vec<&str> = executed
        .iter()
        .filter(|x| x["end"]["time_limit_hit"].as_str() == Some("依頼元"))
        .filter_map(|x| x["check_id"].as_str())
        .collect();
    if !requester.is_empty() {
        out.push(json!({
            "id": "finding-request-time-limit",
            "problem": "依頼元の時間の上限に達した実行がある",
            "evidence": format!("実行: {}", requester.join(", ")),
            "candidates": [
                { "change": "時間の上限を大きくして依頼し直す", "keeps_scope_and_assurance": "範囲と保証は変わらない" }
            ],
            "decision": "この run では採用しない",
            "reason": "改善の採用は run の外の判断",
        }));
    }
    out
}

/// `run-checks` サブコマンド本体。
pub fn run_checks(input: Value) -> Result<Value, InputError> {
    if !input.is_object() {
        return Err(InputError::new("入力は JSON オブジェクトである必要がある"));
    }
    let parsed: RunChecksInput = types::parse(input)?;
    let run_started = Instant::now();
    let state_dir = PathBuf::from(&parsed.state_dir);

    // 1. Adapter 解決
    let registry = AdapterRegistry::with_defaults();
    let adapter = registry
        .get(&parsed.adapter)
        .ok_or_else(|| InputError::new(format!("未知の adapter: {}", parsed.adapter)))?;

    // 2. out/plan.json の読み込みとスキーマ検証
    let plan_rel = contract_rel_path("plan", None)?;
    let plan_path = state_dir.join(&plan_rel);
    let (plan_doc, plan_digest) = read_json_file(&plan_path, "out/plan.json")?;
    let plan_problems = validate_against_def("ContractPlan", &plan_doc);
    if !plan_problems.is_empty() {
        return Err(InputError::new(format!(
            "out/plan.json が契約スキーマに合わない: {}",
            plan_problems.join("; ")
        )));
    }
    let run_id = plan_doc["meta"]["run_id"]
        .as_str()
        .unwrap_or("run")
        .to_string();
    let schema_version = plan_doc["meta"]["schema_version"]
        .as_str()
        .unwrap_or("1")
        .to_string();
    let created_at = parsed
        .now
        .clone()
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string());

    // 3. 道具の準備
    let override_path = parsed.executable_override.as_deref().map(Path::new);
    let prepared = match adapter.prepare(override_path) {
        Ok(p) => p,
        Err(reason) => {
            return Ok(json!({
                "ok": false,
                "adapter": parsed.adapter,
                "tool_version": Value::Null,
                "prepare_error": reason,
                "executed": [],
                "reused": [],
                "skipped": [],
                "performance": {
                    "total_ms": ms_metric(Some(run_started.elapsed().as_millis() as u64)),
                    "preparation_ms": ms_metric(Some(run_started.elapsed().as_millis() as u64)),
                    "build_ms": not_applicable_metric(adapter.build_not_applicable_reason()),
                    "checks_ms": unavailable_metric("道具を準備できなかった"),
                    "cost": unavailable_metric("費用は CLI から観測できない"),
                    "human_interventions": unavailable_metric("人の介入の回数は CLI から観測できない"),
                    "retries": { "value": 0, "unit": "count" },
                    "findings": [],
                },
            }));
        }
    };

    // 4. 計画とモデル節の読み込み
    let planned = extract_planned_checks(&plan_doc["payload"])?;
    let model_clauses = load_model_clauses(&state_dir);
    let only_set: Option<BTreeSet<String>> = parsed
        .only_check_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect());

    let usable_ms = parsed.budget_seconds.map(usable_budget_ms);
    let mut reused = Vec::new();
    let mut precomputed_verdicts: BTreeMap<String, String> = BTreeMap::new();
    let mut skipped = Vec::new();
    let mut to_run: Vec<ScheduledExecution> = Vec::new();
    let mut check_meta_map: BTreeMap<String, (PlannedCheck, String, Vec<Value>)> = BTreeMap::new();

    for item in planned {
        if let Some(ref only) = only_set
            && !only.contains(&item.id)
        {
            continue;
        }
        // 入力 query の読み込みと指紋算出
        let mut query = String::new();
        let mut digests = vec![json!({
            "contract": "plan",
            "path": plan_rel,
            "digest": plan_digest,
        })];
        let mut read_err: Option<String> = None;
        for r in &item.input_refs {
            match resolve_input_ref(&state_dir, r).and_then(|p| {
                fs::read(&p)
                    .map(|b| (r.clone(), b))
                    .map_err(|e| InputError::new(format!("入力 {r} を読めない: {e}")))
            }) {
                Ok((rel_path, bytes)) => {
                    digests.push(json!({
                        "contract": "model",
                        "path": rel_path,
                        "digest": sha256_bytes(&bytes),
                    }));
                    if !query.is_empty() && !query.ends_with('\n') {
                        query.push('\n');
                    }
                    query.push_str(&String::from_utf8_lossy(&bytes));
                }
                Err(e) => {
                    read_err = Some(e.line().to_string());
                    break;
                }
            }
        }
        if let Some(err) = read_err {
            skipped.push(json!({
                "check_id": item.id,
                "reason": err,
            }));
            continue;
        }

        // 新 D4: 指紋一致かつ !force なら再利用
        if !parsed.force
            && let Some(prev_verdict) = try_reuse_existing(&state_dir, &item.id, &digests)
        {
            precomputed_verdicts.insert(item.id.clone(), prev_verdict);
            reused.push(item.id);
            continue;
        }

        // max_checks 制限
        if let Some(max_n) = parsed.max_checks
            && to_run.len() >= max_n
        {
            skipped.push(json!({
                "check_id": item.id,
                "reason": "max_checks",
            }));
            continue;
        }

        let remaining_ms =
            usable_ms.map(|u| u.saturating_sub(run_started.elapsed().as_millis() as u64));
        let spec = ExecutionSpec {
            execution_id: item.id.clone(),
            kind: item.kind.clone(),
            query: query.clone(),
            with_model: item.with_model,
            expected: item.expected.clone(),
            tool_time_limit_seconds: item.tool_time_limit_seconds,
            deadline_ms: remaining_ms,
        };
        let deps = item.depends_on.clone();
        check_meta_map.insert(item.id.clone(), (item, query, digests));
        to_run.push(ScheduledExecution {
            spec,
            depends_on: deps,
        });
    }

    // 5. 並列スケジューラでソルバ実行
    let checks_started = Instant::now();
    let abort_flag = Arc::new(AtomicBool::new(false));
    let exec_path = prepared.executable.clone();
    let adapter_ref = Arc::clone(&adapter);
    let outcomes = run_executions(
        to_run,
        parsed.concurrency,
        &precomputed_verdicts,
        Arc::clone(&abort_flag),
        move |spec, abort| run_process(&exec_path, spec, adapter_ref.as_ref(), abort),
    );
    let checks_elapsed_ms = checks_started.elapsed().as_millis() as u64;

    // 6. 各結果の後処理（反例再実行・静的確認・out/checks/<id>.json への atomic write）
    let mut executed = Vec::new();
    let mut total_cpu_ms: Option<u64> = Some(0);
    let mut max_rss_bytes: Option<u64> = None;

    let _lock = StateLock::acquire(&state_dir)
        .map_err(|e| InputError::new(format!("state.lock を取得できない: {e:?}")))?;

    for (id, outcome) in &outcomes {
        let Some((planned_item, query, digests)) = check_meta_map.get(id) else {
            continue;
        };
        let verdict = classify_check(&outcome.end).unwrap_or("実行失敗");

        let remaining_ms =
            usable_ms.map(|u| u.saturating_sub(run_started.elapsed().as_millis() as u64));

        // 反例再実行
        let counterexample =
            if planned_item.kind == "property" && verdict == "反例" && planned_item.with_model {
                Some(run_counterexample_replay(
                    &prepared.executable,
                    adapter.as_ref(),
                    query,
                    outcome,
                    planned_item.tool_time_limit_seconds,
                    remaining_ms,
                    &abort_flag,
                ))
            } else {
                None
            };

        // 静的確認（節切り取り）
        let exec_ctx = ToolExecCtx {
            executable: &prepared.executable,
            adapter: adapter.as_ref(),
            abort_flag: &abort_flag,
        };
        let static_checks = if planned_item.kind == "property"
            && verdict == "成功"
            && let Some(tid) = planned_item.target_id.as_deref()
            && let Some(mc) = model_clauses.get(tid)
        {
            Some(run_static_ablation(
                &exec_ctx,
                id,
                query,
                &mc.clauses,
                planned_item.tool_time_limit_seconds,
                remaining_ms,
            ))
        } else {
            None
        };

        // 証拠ファイル（stdout / stderr）を保存
        let mut evidence_paths = Vec::new();
        if !outcome.stdout.is_empty() {
            let rel_out = format!("out/checks/{id}.stdout.txt");
            let full_out = state_dir.join(&rel_out);
            write_checked(&full_out, &outcome.stdout)
                .map_err(|e| InputError::new(format!("{rel_out} に書けない: {e:?}")))?;
            evidence_paths.push(rel_out);
        }
        if !outcome.stderr.is_empty() {
            let rel_err = format!("out/checks/{id}.stderr.txt");
            let full_err = state_dir.join(&rel_err);
            write_checked(&full_err, &outcome.stderr)
                .map_err(|e| InputError::new(format!("{rel_err} に書けない: {e:?}")))?;
            evidence_paths.push(rel_err);
        }

        let perf_json = check_performance_json(&outcome.stats, adapter.as_ref(), static_checks);

        // 全体資源集計
        match (total_cpu_ms, outcome.stats.cpu_time_ms) {
            (Some(acc), Some(v)) => total_cpu_ms = Some(acc.saturating_add(v)),
            _ => total_cpu_ms = None,
        }
        if let Some(rss) = outcome.stats.peak_rss_bytes {
            max_rss_bytes = Some(max_rss_bytes.map_or(rss, |cur| cur.max(rss)));
        }

        // ContractChecks の組み立てと INV-V4 スキーマ検証・INV-V2 固定パス書き込み
        let contract_doc = json!({
            "meta": {
                "schema_version": schema_version,
                "contract_kind": "checks",
                "run_id": run_id,
                "input_digests": digests,
                "created_at": created_at,
            },
            "payload": {
                "check_id": id,
                "adapter": adapter.id(),
                "verdict": verdict,
                "end": outcome.end,
                "evidence_paths": evidence_paths,
                "counterexample": counterexample,
                "performance": perf_json,
            }
        });
        let problems = validate_against_def("ContractChecks", &contract_doc);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "ContractChecks ({id}) の契約スキーマ検証に失敗: {}",
                problems.join("; ")
            )));
        }

        let rel_contract = contract_rel_path("checks", Some(id))?;
        let full_contract = state_dir.join(&rel_contract);
        let serialized = serde_json::to_vec_pretty(&contract_doc)
            .map_err(|e| InputError::new(format!("ContractChecks を JSON 化できない: {e}")))?;
        let digest = write_checked(&full_contract, &serialized)
            .map_err(|e| InputError::new(format!("{rel_contract} に書けない: {e:?}")))?;

        executed.push(json!({
            "check_id": id,
            "kind": planned_item.kind,
            "verdict": verdict,
            "end": outcome.end,
            "path": rel_contract,
            "sha256": digest,
            "model_cut": outcome.model_cut,
            "not_started_reason": outcome.not_started_reason,
            "start_failure": outcome.start_failure,
        }));
    }

    let findings = build_findings(&executed);
    let total_elapsed_ms = run_started.elapsed().as_millis() as u64;

    Ok(json!({
        "ok": true,
        "adapter": adapter.id(),
        "tool_version": prepared.version,
        "prepare_error": Value::Null,
        "executed": executed,
        "reused": reused,
        "skipped": skipped,
        "performance": {
            "total_ms": ms_metric(Some(total_elapsed_ms)),
            "preparation_ms": ms_metric(Some(prepared.elapsed_ms)),
            "build_ms": not_applicable_metric(adapter.build_not_applicable_reason()),
            "checks_ms": ms_metric(Some(checks_elapsed_ms)),
            "cpu_time_ms": ms_metric(total_cpu_ms),
            "peak_rss_bytes": bytes_metric(max_rss_bytes),
            "cost": unavailable_metric("費用は CLI から観測できない"),
            "human_interventions": unavailable_metric("人の介入の回数は CLI から観測できない"),
            "retries": { "value": 0, "unit": "count" },
            "findings": findings,
        },
    }))
}
