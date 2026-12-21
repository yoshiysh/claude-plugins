//! `run-checks` サブコマンド（FM-4 #295）。
//!
//! `state_dir/out/plan.json` と `state_dir/out/models/` のみを入力として、
//! `SolverAdapter` 経由で Z3 等のソルバを並列実行し、反例再実行・静的確認（節切り取り）・性能計測を行い、
//! 各検査の契約ファイル `state_dir/out/checks/<check_id>.json`（`$defs/ContractChecks`）を
//! atomic write で確定する（INV-V2・INV-V4）。

use crate::adapter_isabelle::{self, Admitted, ModelTarget, ProofReport, ProofResult, Rejection};
use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::process::run_process;
use crate::request::is_valid_id;
use crate::scheduler::{ScheduledExecution, run_executions};
use crate::schema;
use crate::sexpr::{ClauseSpec, ablate, clause_shape_problem};
use crate::solver::{
    AdapterRegistry, ExecutionOutcome, ExecutionSpec, PreparedTool, ProcessStats, SolverAdapter,
    TlcJob, ToolJob,
};
use crate::storage::{StateLock, sha256_bytes, write_checked};
use crate::tools::{self, AdapterStatus, UnavailableReason};
use crate::types;
use crate::verdict::{End, classify_check};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

const DEFAULT_TOOL_TIME_LIMIT_S: u64 = 30;
const REPORT_RESERVE_MS: u64 = 60_000;

/// `-model` 付きで実行し、反例時に証人抽出・再実行を行う検査種別（`schemas.mjs` の `MODEL_CHECK_KINDS` 正本）。
const MODEL_CHECK_KINDS: [&str; 2] = ["property", "composition"];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunChecksInput {
    state_dir: String,
    #[serde(default)]
    adapter: Option<String>,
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

/// 検査が使う adapter の既定（計画の検査に `adapter` が無いとき・sanity・mutation）。
const DEFAULT_ADAPTER: &str = "z3";

struct PlannedCheck {
    id: String,
    adapter: String,
    kind: String,
    /// `target_id` の性質を持つモデル。モデルが違えば、同じ id の性質も別のもの。
    model_id: Option<String>,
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

/// `state_dir/out/models/*.json` を `ContractModel`（INV-V4）で検証して読み込み、`model_property_id -> clauses` を集める。
fn load_model_clauses(state_dir: &Path) -> Result<BTreeMap<String, ModelPropClauses>, InputError> {
    let mut map = BTreeMap::new();
    let dir = state_dir.join("out").join("models");
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(map);
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();
    for path in paths {
        let label = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("model.json");
        let (val, _) = read_json_file(&path, &format!("out/models/{label}"))?;
        let problems = validate_against_def("ContractModel", &val);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "out/models/{label} が ContractModel に合わない: {}",
                problems.join("; ")
            )));
        }
        let Some(props) = val["payload"].get("properties").and_then(Value::as_array) else {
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
    Ok(map)
}

/// `out/plan.json` の `payload` から実行対象の検査一覧（`checks` + `sanity` + `mutations`）を組み立てる。
fn extract_planned_checks(payload: &Value) -> Result<Vec<PlannedCheck>, InputError> {
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    let mut checks_by_id: BTreeMap<String, (u64, Vec<String>)> = BTreeMap::new();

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
            let model_id = c.get("model_id").and_then(Value::as_str).map(String::from);
            let target_id = c.get("target_id").and_then(Value::as_str).map(String::from);
            let expected = c
                .get("expected")
                .and_then(Value::as_str)
                .unwrap_or("unsat")
                .to_string();
            let adapter = c
                .get("adapter")
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_ADAPTER)
                .to_string();
            schema::check_enum("AdapterId", &adapter)
                .map_err(|_| InputError::new(format!("検査 {id} の adapter が未知: {adapter}")))?;
            let with_model = MODEL_CHECK_KINDS.contains(&kind.as_str());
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
            checks_by_id.insert(id.clone(), (tool_time_limit_seconds, input_refs.clone()));
            out.push(PlannedCheck {
                id,
                adapter,
                kind,
                model_id,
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
                adapter: DEFAULT_ADAPTER.to_string(),
                kind: "sanity".to_string(),
                model_id: None,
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
                .get("expected_violation")
                .and_then(Value::as_str)
                .filter(|v| matches!(*v, "sat" | "unsat"))
                .ok_or_else(|| {
                    InputError::new(format!("変異 {id} の expected_violation が無いか不正"))
                })?
                .to_string();
            let det_id = m
                .get("detector_check_id")
                .and_then(Value::as_str)
                .ok_or_else(|| InputError::new(format!("変異 {id} の detector_check_id が無い")))?;
            let (tool_time_limit_seconds, det_refs) =
                checks_by_id.get(det_id).ok_or_else(|| {
                    InputError::new(format!(
                        "変異 {id} の detector_check_id {det_id} が plan.checks に無い"
                    ))
                })?;
            let mref = m
                .get("mutation_ref")
                .and_then(Value::as_str)
                .ok_or_else(|| InputError::new(format!("変異 {id} の mutation_ref が無い")))?;
            let mut input_refs: Vec<String> = det_refs
                .iter()
                .take(det_refs.len().saturating_sub(1))
                .cloned()
                .collect();
            input_refs.push(mref.to_string());
            out.push(PlannedCheck {
                id,
                adapter: DEFAULT_ADAPTER.to_string(),
                kind: "mutation".to_string(),
                model_id: None,
                target_id,
                expected,
                with_model: false,
                tool_time_limit_seconds: *tool_time_limit_seconds,
                depends_on: Vec::new(),
                input_refs,
            });
        }
    }

    Ok(out)
}

/// 実行しなかった検査と、その理由。
struct NotRun {
    item: PlannedCheck,
    digests: Vec<Value>,
    why: NotRunWhy,
}

enum NotRunWhy {
    /// 検証器が無い・使えない。
    Unavailable(UnavailableReason),
    /// 検証器はあるが、入力を拒んだ（Isabelle）。
    Rejected(Rejection),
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
    // 検証器が無くて書いた記録は結果でない。環境が整ったら流し直す
    if val["payload"]
        .get("unavailable_reason")
        .is_some_and(|r| !r.is_null())
    {
        return None;
    }
    val.get("payload")
        .and_then(|p| p.get("verdict"))
        .and_then(Value::as_str)
        .map(String::from)
}

/// パスの最後の要素から最後の拡張子を除いた名前。cfg と主の .tla の同名の判定に使う。
fn file_stem(path: &str) -> &str {
    let f = path.rsplit('/').next().unwrap_or(path);
    f.rsplit_once('.').map_or(f, |(s, _)| s)
}

/// `out/models/*.json` を名前順に読む。読めないものは飛ばす。
fn read_models(state_dir: &Path) -> Vec<Value> {
    let Ok(entries) = fs::read_dir(state_dir.join("out").join("models")) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .collect();
    paths.sort();
    paths
        .iter()
        .filter_map(|p| serde_json::from_slice(&fs::read(p).ok()?).ok())
        .collect()
}

/// `out/models/*.json` の tla+ モデルの性質 `id -> (query_ref, config_ref)`。TLC が読む入力を、`check-model` が照らした値と突き合わせる正本。
fn load_tla_inputs(state_dir: &Path) -> BTreeMap<String, (String, String)> {
    let mut map = BTreeMap::new();
    for val in read_models(state_dir) {
        let payload = &val["payload"];
        if payload["formalism"].as_str() != Some("tla+") {
            continue;
        }
        for prop in payload["properties"].as_array().into_iter().flatten() {
            if let (Some(id), Some(q), Some(c)) = (
                prop["id"].as_str(),
                prop["query_ref"].as_str().filter(|q| q.ends_with(".tla")),
                prop["config_ref"].as_str().filter(|c| c.ends_with(".cfg")),
            ) {
                map.insert(id.to_string(), (q.to_string(), c.to_string()));
            }
        }
    }
    map
}

/// (`model_id`, 性質の id) ごとの対象。
type IsabelleTargets = BTreeMap<(String, String), Vec<ModelTarget>>;

/// `out/models/*.json` の isabelle-hol モデルの性質。計画でなくモデルの確定版を正本にする。
/// 同じ組が 2 つあれば両方を残し、`isabelle_target` が拒む。
fn load_isabelle_targets(state_dir: &Path) -> IsabelleTargets {
    let mut map = IsabelleTargets::new();
    for val in read_models(state_dir) {
        let payload = &val["payload"];
        if payload["formalism"].as_str() != Some("isabelle-hol") {
            continue;
        }
        for prop in payload["properties"].as_array().into_iter().flatten() {
            if let (Some(id), Some(model_id)) = (prop["id"].as_str(), payload["model_id"].as_str())
            {
                map.entry((model_id.to_string(), id.to_string()))
                    .or_default()
                    .push(ModelTarget {
                        model_id: model_id.to_string(),
                        query_ref: prop["query_ref"].as_str().map(String::from),
                        target: prop["isabelle"].clone(),
                    });
            }
        }
    }
    map
}

/// 計画の検査が指す対象。`model_id` と `target_id` の組がちょうど 1 つの性質を指すときだけ返す。
fn isabelle_target<'a>(
    targets: &'a IsabelleTargets,
    item: &PlannedCheck,
) -> Result<&'a ModelTarget, Rejection> {
    let model_id = item.model_id.clone().unwrap_or_default();
    let target_id = item.target_id.clone().unwrap_or_default();
    let label = format!(
        "検査 {} の model_id {model_id:?}・target_id {target_id:?} の性質",
        item.id
    );
    match targets
        .get(&(model_id, target_id))
        .map_or(&[][..], Vec::as_slice)
    {
        [one] => Ok(one),
        [] => Err(Rejection::new(
            ProofResult::InvalidTarget,
            format!("{label}が out/models の isabelle-hol に無い"),
        )),
        many => Err(Rejection::new(
            ProofResult::InvalidTarget,
            format!(
                "{label}が out/models に {} 個あり、対象を決められない",
                many.len()
            ),
        )),
    }
}

/// 確定済みの記録が今の対象のものか。`input_digests` に `out/models` は入らないので、記録の対象の指紋と比べる。
fn proof_record_is_current(state_dir: &Path, check_id: &str, target_digest: &str) -> bool {
    contract_rel_path("checks", Some(check_id))
        .ok()
        .and_then(|rel| fs::read(state_dir.join(rel)).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|v| v["payload"]["proof"]["target_digest"].as_str() == Some(target_digest))
}

/// TLC の検査の `input_refs` が、モデルの契約の `query_ref`・`config_ref` を含み、同名であること。違えば理由を返す。
fn tlc_inputs_defect(
    tla: &BTreeMap<String, (String, String)>,
    target_id: &str,
    refs: &[String],
) -> Option<String> {
    let Some((q, c)) = tla.get(target_id) else {
        return Some(format!(
            "性質 {target_id} が out/models の tla+ モデルに無い、または config_ref が無い（TLC の入力を照らせない）"
        ));
    };
    for x in [q, c] {
        if !refs.contains(x) {
            return Some(format!(
                "input_refs にモデルの契約の {x} が無い（check-model が照らしたファイルと違う入力は流さない）"
            ));
        }
    }
    (file_stem(q) != file_stem(c))
        .then(|| format!("{c} は {q} と同じ名前でない（TLC は cfg と同名の .tla を主に走らせる）"))
}

/// TLC の 1 検査ぶんの作業ディレクトリを `state_dir/work/tlc/<検査 id>-<pid>` に作り、入力（`.cfg` と `.tla`）を元のファイル名で写す。
/// 入力は計画の `input_refs`（`resolve_input_ref` が state_dir の外を拒む）だけ。主の `.tla` は cfg と同じ名前のもの（無ければ Err。照合済みの入力では query_ref がそれ）。
fn prepare_tlc_job(
    state_dir: &Path,
    check_id: &str,
    input_refs: &[String],
    jar: &Path,
) -> Result<ToolJob, String> {
    let r = prepare_tlc_job_inner(state_dir, check_id, input_refs, jar);
    if r.is_err() {
        // 途中で失敗した作業ディレクトリは残さない
        let _ = fs::remove_dir_all(tlc_work_dir(state_dir, check_id));
    }
    r
}

fn tlc_work_dir(state_dir: &Path, check_id: &str) -> PathBuf {
    job_work_dir(state_dir, crate::methods::ADAPTER_TLC, check_id)
}

fn job_work_dir(state_dir: &Path, adapter: &str, check_id: &str) -> PathBuf {
    state_dir
        .join("work")
        .join(adapter)
        .join(format!("{check_id}-{}", std::process::id()))
}

fn prepare_tlc_job_inner(
    state_dir: &Path,
    check_id: &str,
    input_refs: &[String],
    jar: &Path,
) -> Result<ToolJob, String> {
    let work_dir = tlc_work_dir(state_dir, check_id);
    let _ = fs::remove_dir_all(&work_dir);
    for sub in ["tmp", "states"] {
        fs::create_dir_all(work_dir.join(sub))
            .map_err(|e| format!("TLC の作業ディレクトリを作れない: {e}"))?;
    }
    let mut cfgs: Vec<String> = Vec::new();
    let mut tlas: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for r in input_refs {
        let src = resolve_input_ref(state_dir, r).map_err(|e| e.line().to_string())?;
        let name = src
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| format!("入力 {r} のファイル名を読めない"))?
            .to_string();
        if !seen.insert(name.clone()) {
            return Err(format!("TLC の入力に同じ名前のファイルが複数ある: {name}"));
        }
        fs::copy(&src, work_dir.join(&name))
            .map_err(|e| format!("入力 {r} を作業ディレクトリへ写せない: {e}"))?;
        if name.ends_with(".cfg") {
            cfgs.push(name);
        } else if name.ends_with(".tla") {
            tlas.push(name);
        }
    }
    let [config_file] = cfgs.as_slice() else {
        return Err(format!(
            "TLC の入力に .cfg がちょうど 1 つ要る（{} 個）",
            cfgs.len()
        ));
    };
    let stem = file_stem(config_file);
    let spec_file = match tlas.iter().find(|t| file_stem(t) == stem) {
        Some(t) => t.clone(),
        None => {
            return Err(format!(
                "TLC の主の .tla を決められない（{config_file} と同じ名前の .tla が無い）"
            ));
        }
    };
    Ok(ToolJob::Tlc(TlcJob {
        jar: jar.to_path_buf(),
        work_dir,
        spec_file,
        config_file: config_file.clone(),
    }))
}

struct ToolExecCtx<'a> {
    executable: &'a Path,
    adapter: &'a dyn SolverAdapter,
    abort_flag: &'a Arc<AtomicBool>,
    deadline: Option<Instant>,
}

/// 反例再実行（`MODEL_CHECK_KINDS` が `"反例"` のとき証人を抽出して replay を 1 回実行）。
fn run_counterexample_replay(
    ctx: &ToolExecCtx<'_>,
    query: &str,
    outcome: &ExecutionOutcome,
    tool_time_limit_seconds: u64,
) -> Value {
    let stdout_text = String::from_utf8_lossy(&outcome.stdout);
    let Some((_, model_text)) = ctx.adapter.split_answer(&stdout_text) else {
        return json!({
            "status": "証人を取得できず",
            "reason": "モデル出力から答え行を分離できない",
            "model_cut": outcome.model_cut,
        });
    };
    match ctx.adapter.read_witness(&model_text, query) {
        Err(reason) => json!({
            "status": "証人を取得できず",
            "reason": reason,
            "model_cut": outcome.model_cut,
        }),
        Ok(witness) => {
            let Some(replay_q) = ctx.adapter.replay_query(query, &witness.asserts) else {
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
                deadline: ctx.deadline,
                job: None,
            };
            let replay_out = run_process(ctx.executable, &replay_spec, ctx.adapter, ctx.abort_flag);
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

/// 静的確認（節切り取り `ablation`：`goal_only`, `premise_and_goal`, `rule_and_goal` の 3 通りを実行）。
fn run_static_ablation(
    ctx: &ToolExecCtx<'_>,
    check_id: &str,
    query: &str,
    clauses: &[ClauseSpec],
    tool_time_limit_seconds: u64,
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

    let variants: [(&str, Vec<&str>, &str); 3] = [
        ("goal_only", goal, "sat"),
        ("premise_and_goal", prem_goal, "sat"),
        // 規則と否定だけ（Node の premise_load）の期待値は unsat（cli-contract.md:482）
        ("rule_and_goal", rule_goal, "unsat"),
    ];

    let mut runs = Vec::new();
    for (label, keep, expected) in variants {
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
            expected: expected.to_string(),
            tool_time_limit_seconds,
            deadline: ctx.deadline,
            job: None,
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
    extra: Option<Value>,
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
    if let Some(extra) = extra {
        obj[adapter.id()] = extra;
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

/// 書き込み直前まで計算を終えた 1 検査の確定データ（ロック外で構築し、書き込み時だけ `StateLock` を取る）。
struct PendingWrite {
    id: String,
    kind: String,
    verdict: &'static str,
    end: Value,
    model_cut: &'static str,
    proof: Option<ProofReport>,
    not_started_reason: Option<&'static str>,
    start_failure: Option<String>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    contract_rel: String,
    contract_bytes: Vec<u8>,
}

/// `run-checks` サブコマンド本体。
pub fn run_checks(input: Value) -> Result<Value, InputError> {
    if !input.is_object() {
        return Err(InputError::new("入力は JSON オブジェクトである必要がある"));
    }
    let parsed: RunChecksInput = types::parse(input)?;
    let run_started = Instant::now();
    let state_dir = PathBuf::from(&parsed.state_dir);

    // 1. Adapter 解決（z3 の実行体は z3 の検査があるときに使う。adapter の指定は流す検査を絞る）
    if let Some(a) = &parsed.adapter {
        schema::check_enum("AdapterId", a)
            .map_err(|_| InputError::new(format!("未知の adapter: {a}")))?;
    }
    let registry = AdapterRegistry::with_defaults();
    let adapter = registry
        .get(DEFAULT_ADAPTER)
        .ok_or_else(|| InputError::new("z3 の adapter が登録されていない"))?;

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

    // 3. 計画の検査を adapter で絞り、使う adapter ごとに道具を準備する
    // 流す検査は adapter と only_check_ids の両方で絞る（使わない adapter の準備を問わない）
    let only_set: Option<BTreeSet<String>> = parsed
        .only_check_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect());
    let planned: Vec<PlannedCheck> = extract_planned_checks(&plan_doc["payload"])?
        .into_iter()
        .filter(|p| parsed.adapter.as_deref().is_none_or(|a| a == p.adapter))
        .filter(|p| only_set.as_ref().is_none_or(|o| o.contains(&p.id)))
        .collect();
    let mut used: Vec<&'static str> = Vec::new();
    for id in tools::ALL {
        let wanted = parsed.adapter.as_deref().is_none_or(|a| a == id);
        let in_plan = planned.iter().any(|p| p.adapter == id);
        // 検査が 1 つも無い計画でも、指定が無ければ z3 の準備は確かめる（従来と同じ）
        let default_probe = planned.is_empty() && id == DEFAULT_ADAPTER;
        if wanted && (in_plan || default_probe) {
            used.push(id);
        }
    }
    let override_path = parsed.executable_override.as_deref().map(Path::new);
    let mut statuses: Vec<AdapterStatus> = Vec::new();
    let mut unavailable: BTreeMap<String, UnavailableReason> = BTreeMap::new();
    let mut prepared: Option<PreparedTool> = None;
    let mut tlc_tool: Option<(PathBuf, PathBuf)> = None;
    let mut isabelle_tool: Option<(PathBuf, String)> = None;
    for id in &used {
        let status = if *id == DEFAULT_ADAPTER {
            match adapter.prepare(override_path) {
                Ok(p) => {
                    let st = AdapterStatus::available_z3(&p);
                    prepared = Some(p);
                    st
                }
                Err(reason) => AdapterStatus::z3_failure(reason),
            }
        } else {
            tools::probe_for_run(id)
        };
        if *id == crate::methods::ADAPTER_TLC
            && status.available
            && let (Some(java), Ok(jar)) = (&status.executable, tools::tlc_jar_path())
        {
            tlc_tool = Some((PathBuf::from(java), jar));
        }
        if *id == crate::methods::ADAPTER_ISABELLE
            && status.available
            && let (Some(exe), Some(version)) = (&status.executable, &status.version)
        {
            isabelle_tool = Some((PathBuf::from(exe), version.clone()));
        }
        if let Some(r) = &status.unavailable_reason {
            unavailable.insert(id.to_string(), r.clone());
        }
        statuses.push(status);
    }
    let prepare_error: Option<String> = if unavailable.is_empty() {
        None
    } else {
        Some(
            statuses
                .iter()
                .filter_map(|st| {
                    st.unavailable_reason
                        .as_ref()
                        .map(|r| format!("{}: {}（{}）", st.adapter, r.detail, r.code))
                })
                .collect::<Vec<_>>()
                .join("; "),
        )
    };
    let preparation_ms = prepared.as_ref().map_or(0, |p| p.elapsed_ms);

    // 4. 計画とモデル節の読み込み（全実行で共有する単調時計の絶対期限を 1 つ作る）
    let model_clauses = load_model_clauses(&state_dir)?;
    let tla_inputs = load_tla_inputs(&state_dir);
    let isabelle_targets = load_isabelle_targets(&state_dir);
    let deadline = parsed
        .budget_seconds
        .map(|s| run_started + Duration::from_millis(usable_budget_ms(s)));

    let mut reused = Vec::new();
    let mut precomputed_verdicts: BTreeMap<String, String> = BTreeMap::new();
    let mut skipped = Vec::new();
    let mut not_run: Vec<NotRun> = Vec::new();
    let mut to_run: Vec<ScheduledExecution> = Vec::new();
    let mut dispatch: BTreeMap<String, (Arc<dyn SolverAdapter>, PathBuf)> = BTreeMap::new();
    let mut work_dirs: Vec<PathBuf> = Vec::new();
    let exec_path_z3: PathBuf = prepared
        .as_ref()
        .map(|p| p.executable.clone())
        .unwrap_or_default();
    let mut check_meta_map: BTreeMap<String, (PlannedCheck, String, Vec<Value>)> = BTreeMap::new();

    for item in planned {
        let mut query = String::new();
        let mut digests = vec![json!({
            "contract": "plan",
            "path": plan_rel,
            "digest": plan_digest,
        })];
        let mut read_err: Option<String> = None;
        let mut texts: BTreeMap<String, String> = BTreeMap::new();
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
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    query.push_str(&text);
                    texts.insert(r.clone(), text);
                }
                Err(e) => {
                    read_err = Some(e.line().to_string());
                    break;
                }
            }
        }
        // Isabelle の対象は、記録の再利用より先に毎回照らす。今の対象のものでない記録は、下で消す
        let mut admitted: Option<Admitted> = None;
        let mut rejected: Option<Rejection> = None;
        let mut stale: Option<String> = None;
        if item.adapter == crate::methods::ADAPTER_ISABELLE {
            let verdict = match &read_err {
                Some(e) => Err(Rejection::new(ProofResult::StaleInput, e.clone())),
                None => isabelle_target(&isabelle_targets, &item)
                    .and_then(|model| adapter_isabelle::admit(&item.id, Some(model), &texts)),
            };
            match verdict {
                Ok(a) => {
                    if !proof_record_is_current(&state_dir, &item.id, &a.target_digest) {
                        stale = Some("対象が前回の記録と違う".to_string());
                    }
                    admitted = Some(a);
                }
                Err(r) => {
                    stale = Some(r.detail.clone());
                    rejected = Some(r);
                }
            }
        } else if let Some(err) = read_err {
            skipped.push(json!({
                "check_id": item.id,
                "reason": err,
            }));
            continue;
        }

        // TLC の入力がモデルの契約と違う（契約に性質が無い場合も含む）検査は、記録の再利用より先に止める。
        // 指紋に out/models は入らないので、前回の記録は常に消す（古い成功が status・集約に残らないように）。
        // 検証器があれば skipped、無ければ未実行の経路が新しい記録を書く。
        if item.adapter == crate::methods::ADAPTER_TLC {
            stale = tlc_inputs_defect(
                &tla_inputs,
                item.target_id.as_deref().unwrap_or(""),
                &item.input_refs,
            );
        }
        let stale_record = stale.is_some();
        if let Some(reason) = stale {
            if let Ok(rel) = contract_rel_path("checks", Some(&item.id))
                && let Err(e) = fs::remove_file(state_dir.join(rel))
                && e.kind() != std::io::ErrorKind::NotFound
            {
                skipped.push(json!({
                    "check_id": item.id,
                    "reason": format!("{reason}（前回の記録を消せない: {e}）"),
                }));
                continue;
            }
            let available = !unavailable.contains_key(&item.adapter);
            if let Some(r) = rejected.filter(|_| available) {
                not_run.push(NotRun {
                    why: NotRunWhy::Rejected(r),
                    item,
                    digests,
                });
                continue;
            }
            if admitted.is_none() && available {
                skipped.push(json!({ "check_id": item.id, "reason": reason }));
                continue;
            }
        }

        // 新 D4: 指紋一致かつ !force なら再利用
        if !parsed.force
            && !stale_record
            && let Some(prev_verdict) = try_reuse_existing(&state_dir, &item.id, &digests)
        {
            precomputed_verdicts.insert(item.id.clone(), prev_verdict);
            reused.push(item.id);
            continue;
        }

        // 検証器が無い・使えない adapter の検査は、実行せず「未実行」と理由を記録する（SP-FORMALMETHOD-007）
        if let Some(reason) = unavailable.get(&item.adapter) {
            not_run.push(NotRun {
                why: NotRunWhy::Unavailable(reason.clone()),
                item,
                digests,
            });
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

        // TLC と Isabelle は query を標準入力で渡さず、作業ディレクトリに置いた入力を引数で指す
        let (job, tool_path) = if item.adapter == crate::methods::ADAPTER_TLC {
            let Some((java, jar)) = tlc_tool.as_ref() else {
                skipped.push(json!({
                    "check_id": item.id,
                    "reason": "TLC の実行体を解決できない",
                }));
                continue;
            };
            match prepare_tlc_job(&state_dir, &item.id, &item.input_refs, jar) {
                Ok(j) => {
                    work_dirs.push(j.work_dir().to_path_buf());
                    (Some(j), java.clone())
                }
                Err(reason) => {
                    skipped.push(json!({ "check_id": item.id, "reason": reason }));
                    continue;
                }
            }
        } else if let Some(a) = admitted {
            let Some((exe, version)) = isabelle_tool.as_ref() else {
                skipped.push(json!({
                    "check_id": item.id,
                    "reason": "isabelle の実行体を解決できない",
                }));
                continue;
            };
            let dir = job_work_dir(&state_dir, &item.adapter, &item.id);
            work_dirs.push(dir.clone());
            match adapter_isabelle::stage(&dir, a, version) {
                Ok(j) => (Some(ToolJob::Isabelle(j)), exe.clone()),
                Err(reason) => {
                    skipped.push(json!({ "check_id": item.id, "reason": reason }));
                    continue;
                }
            }
        } else {
            (None, exec_path_z3.clone())
        };
        let from_files = job.is_some();
        let spec = ExecutionSpec {
            execution_id: item.id.clone(),
            kind: item.kind.clone(),
            query: if from_files {
                String::new()
            } else {
                query.clone()
            },
            with_model: item.with_model && !from_files,
            expected: item.expected.clone(),
            tool_time_limit_seconds: item.tool_time_limit_seconds,
            deadline,
            job,
        };
        let check_adapter = registry.get(&item.adapter).ok_or_else(|| {
            InputError::new(format!("{} の adapter が登録されていない", item.adapter))
        })?;
        dispatch.insert(item.id.clone(), (check_adapter, tool_path));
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
    let dispatch = Arc::new(dispatch);
    let dispatch_ref = Arc::clone(&dispatch);
    let outcomes = run_executions(
        to_run,
        parsed.concurrency,
        &precomputed_verdicts,
        Arc::clone(&abort_flag),
        move |spec, abort| {
            let (a, exe) = &dispatch_ref[&spec.execution_id];
            run_process(exe, spec, a.as_ref(), abort)
        },
    );
    for wd in &work_dirs {
        let _ = fs::remove_dir_all(wd);
    }
    let checks_elapsed_ms = checks_started.elapsed().as_millis() as u64;

    // 6. 反例再実行・静的確認はすべてロック無しで完了させる（StateLock の長時間占有を防ぐ）
    let exec_path_ref = prepared
        .as_ref()
        .map(|p| p.executable.clone())
        .unwrap_or_default();
    let exec_ctx = ToolExecCtx {
        executable: &exec_path_ref,
        adapter: adapter.as_ref(),
        abort_flag: &abort_flag,
        deadline,
    };
    let mut pending_writes: Vec<PendingWrite> = Vec::new();
    let mut total_cpu_ms: Option<u64> = Some(0);
    let mut max_rss_bytes: Option<u64> = None;

    for (id, outcome) in &outcomes {
        let Some((planned_item, query, digests)) = check_meta_map.get(id) else {
            continue;
        };
        let verdict = classify_check(&outcome.end).unwrap_or("実行失敗");
        let (check_adapter, _) = &dispatch[id];
        let check_adapter = check_adapter.as_ref();
        let is_z3 = check_adapter.id() == DEFAULT_ADAPTER;

        // 反例再実行（MODEL_CHECK_KINDS = property / composition）。z3 は証人を再実行で確かめる。TLC はトレースをそのまま写す
        let counterexample = if !is_z3 {
            if verdict == "反例" {
                check_adapter.counterexample(&outcome.stdout)
            } else {
                None
            }
        } else if MODEL_CHECK_KINDS.contains(&planned_item.kind.as_str())
            && verdict == "反例"
            && planned_item.with_model
        {
            Some(run_counterexample_replay(
                &exec_ctx,
                query,
                outcome,
                planned_item.tool_time_limit_seconds,
            ))
        } else {
            None
        };

        // 静的確認（property が成功のときは必ず実施または理由付きで記録）
        let static_checks = if !is_z3 {
            match check_adapter.no_static_check_reason() {
                Some(reason) if planned_item.kind == "property" && verdict == "成功" => {
                    Some(json!({
                        "performed": false,
                        "reason": reason,
                        "runs": [],
                    }))
                }
                _ => None,
            }
        } else if planned_item.kind == "property" && verdict == "成功" {
            match planned_item
                .target_id
                .as_deref()
                .and_then(|tid| model_clauses.get(tid))
            {
                Some(mc) => Some(run_static_ablation(
                    &exec_ctx,
                    id,
                    query,
                    &mc.clauses,
                    planned_item.tool_time_limit_seconds,
                )),
                None => Some(json!({
                    "performed": false,
                    "reason": "モデル契約に節（clauses）の情報が無い",
                    "runs": [],
                })),
            }
        } else {
            None
        };

        let mut evidence_paths = Vec::new();
        if !outcome.stdout.is_empty() {
            evidence_paths.push(format!("out/checks/{id}.stdout.txt"));
        }
        if !outcome.stderr.is_empty() {
            evidence_paths.push(format!("out/checks/{id}.stderr.txt"));
        }

        let extra_perf = if is_z3 {
            None
        } else {
            check_adapter.extra_performance(&outcome.stdout)
        };
        let perf_json =
            check_performance_json(&outcome.stats, check_adapter, static_checks, extra_perf);

        match (total_cpu_ms, outcome.stats.cpu_time_ms) {
            (Some(acc), Some(v)) => total_cpu_ms = Some(acc.saturating_add(v)),
            _ => total_cpu_ms = None,
        }
        if let Some(rss) = outcome.stats.peak_rss_bytes {
            max_rss_bytes = Some(max_rss_bytes.map_or(rss, |cur| cur.max(rss)));
        }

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
                "adapter": check_adapter.id(),
                "verdict": verdict,
                "end": outcome.end,
                "evidence_paths": evidence_paths,
                "counterexample": counterexample,
                "performance": perf_json,
                "proof": outcome.proof,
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
        let serialized = serde_json::to_vec_pretty(&contract_doc)
            .map_err(|e| InputError::new(format!("ContractChecks を JSON 化できない: {e}")))?;
        let end_val = serde_json::to_value(&outcome.end).unwrap_or(Value::Null);

        pending_writes.push(PendingWrite {
            id: id.clone(),
            kind: planned_item.kind.clone(),
            verdict,
            end: end_val,
            model_cut: outcome.model_cut,
            proof: outcome.proof.clone(),
            not_started_reason: outcome.not_started_reason,
            start_failure: outcome.start_failure.clone(),
            stdout: outcome.stdout.clone(),
            stderr: outcome.stderr.clone(),
            contract_rel: rel_contract,
            contract_bytes: serialized,
        });
    }

    // 実行しなかった検査は、未実行の記録を作る
    let mut not_run_writes: Vec<(&NotRun, Value, Vec<u8>)> = Vec::new();
    for n in &not_run {
        let end = End::not_started();
        let verdict = classify_check(&end).unwrap_or("未実行");
        let (why, unavailable_reason, proof) = match &n.why {
            NotRunWhy::Unavailable(r) => (
                "検証器を使えないので実行していない",
                json!({ "code": r.code, "detail": r.detail }),
                Value::Null,
            ),
            NotRunWhy::Rejected(r) => (
                "入力を拒んだので実行していない",
                Value::Null,
                json!(ProofReport::rejected(r)),
            ),
        };
        let contract_doc = json!({
            "meta": {
                "schema_version": schema_version,
                "contract_kind": "checks",
                "run_id": run_id,
                "input_digests": n.digests,
                "created_at": created_at,
            },
            "payload": {
                "check_id": n.item.id,
                "adapter": n.item.adapter,
                "verdict": verdict,
                "end": end,
                "evidence_paths": [],
                "counterexample": Value::Null,
                "performance": {
                    "elapsed_ms": unavailable_metric(why),
                    "cpu_time_ms": unavailable_metric(why),
                    "peak_rss_bytes": unavailable_metric(why),
                    "cost": unavailable_metric("費用は CLI から観測できない"),
                    "retries": { "value": 0, "unit": "count" },
                },
                "unavailable_reason": unavailable_reason,
                "proof": proof,
            }
        });
        let problems = validate_against_def("ContractChecks", &contract_doc);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "ContractChecks ({}) の契約スキーマ検証に失敗: {}",
                n.item.id,
                problems.join("; ")
            )));
        }
        let bytes = serde_json::to_vec_pretty(&contract_doc)
            .map_err(|e| InputError::new(format!("ContractChecks を JSON 化できない: {e}")))?;
        not_run_writes.push((n, contract_doc, bytes));
    }

    // 7. atomic write の区間だけ StateLock を取得して書き込み、即解放する
    let mut executed = Vec::new();
    if !pending_writes.is_empty() || !not_run_writes.is_empty() {
        let _lock = StateLock::acquire(&state_dir)
            .map_err(|e| InputError::new(format!("state.lock を取得できない: {e:?}")))?;
        for pw in pending_writes {
            if !pw.stdout.is_empty() {
                let rel_out = format!("out/checks/{}.stdout.txt", pw.id);
                write_checked(&state_dir.join(&rel_out), &pw.stdout)
                    .map_err(|e| InputError::new(format!("{rel_out} に書けない: {e:?}")))?;
            }
            if !pw.stderr.is_empty() {
                let rel_err = format!("out/checks/{}.stderr.txt", pw.id);
                write_checked(&state_dir.join(&rel_err), &pw.stderr)
                    .map_err(|e| InputError::new(format!("{rel_err} に書けない: {e:?}")))?;
            }
            let digest = write_checked(&state_dir.join(&pw.contract_rel), &pw.contract_bytes)
                .map_err(|e| InputError::new(format!("{} に書けない: {e:?}", pw.contract_rel)))?;
            executed.push(json!({
                "check_id": pw.id,
                "kind": pw.kind,
                "verdict": pw.verdict,
                "end": pw.end,
                "path": pw.contract_rel,
                "sha256": digest,
                "model_cut": pw.model_cut,
                "proof": pw.proof,
                "not_started_reason": pw.not_started_reason,
                "start_failure": pw.start_failure,
            }));
        }
        for (n, doc, bytes) in not_run_writes {
            let id = &n.item.id;
            let rel = contract_rel_path("checks", Some(id))?;
            // force で流し直しても、入力が同じで確定済みの本物の結果は、検証器が無いことで消さない（書かず、報告にも載せない）。
            // 入力が変わって古くなった結果は残さない
            if matches!(n.why, NotRunWhy::Unavailable(_))
                && try_reuse_existing(&state_dir, id, &n.digests).is_some_and(|v| v != "未実行")
            {
                continue;
            }
            let digest = write_checked(&state_dir.join(&rel), &bytes)
                .map_err(|e| InputError::new(format!("{rel} に書けない: {e:?}")))?;
            executed.push(json!({
                "check_id": id,
                "kind": n.item.kind,
                "verdict": "未実行",
                "end": doc["payload"]["end"],
                "path": rel,
                "sha256": digest,
                "model_cut": "none",
                "not_started_reason": match n.why {
                    NotRunWhy::Unavailable(_) => "unavailable",
                    NotRunWhy::Rejected(_) => "rejected",
                },
                "start_failure": Value::Null,
                "unavailable_reason": doc["payload"]["unavailable_reason"],
                "proof": doc["payload"]["proof"],
            }));
        }
    }

    let findings = build_findings(&executed);
    let total_elapsed_ms = run_started.elapsed().as_millis() as u64;

    let adapter_label = match used.as_slice() {
        [one] => (*one).to_string(),
        [] => parsed
            .adapter
            .clone()
            .unwrap_or_else(|| DEFAULT_ADAPTER.to_string()),
        _ => "mixed".to_string(),
    };
    Ok(json!({
        "ok": unavailable.is_empty(),
        "adapter": adapter_label,
        "adapters": statuses,
        "tool_version": prepared.as_ref().map(|p| p.version.clone()).or_else(|| {
            statuses
                .iter()
                .find(|st| st.available)
                .and_then(|st| st.version.clone())
        }),
        "prepare_error": prepare_error,
        "executed": executed,
        "reused": reused,
        "skipped": skipped,
        "performance": {
            "total_ms": ms_metric(Some(total_elapsed_ms)),
            "preparation_ms": ms_metric(Some(preparation_ms)),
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
