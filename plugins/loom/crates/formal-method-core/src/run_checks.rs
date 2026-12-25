//! `run-checks` サブコマンド（FM-4 #295）。
//!
//! `state_dir/out/plan.json` と `state_dir/out/models/` のみを入力として、
//! `SolverAdapter` 経由で Z3 等のソルバを並列実行し、反例再実行・静的確認（節切り取り）・性能計測を行い、
//! 各検査の契約ファイル `state_dir/out/checks/<check_id>.json`（`$defs/ContractChecks`）を
//! atomic write で確定する（INV-V2・INV-V4）。

use crate::adapter_isabelle::{self, ModelTarget, ProofReport, ProofResult, Rejection};
use crate::adapter_lean;
use crate::checks_common::{expected_answer, sole_input_ref};
use crate::checks_lean;
use crate::checks_tla::{self, mutated_input};
use crate::container::{self, PreparedImage};
use crate::contract::{contract_rel_path, resolve_in_state_dir, validate_against_def};
use crate::error::InputError;
use crate::lemma::{Lemma, is_lemma};
use crate::methods::{ADAPTER_ISABELLE, ADAPTER_LEAN, ADAPTER_TLC, FORMALISM_SMT};
use crate::obligation_run::{self, ProofTarget};
use crate::obligations::{
    self, claims_proof, inventory_property_ids, unreadable_certificate, uses_certificate,
};
use crate::process::run_process;
use crate::request::is_valid_id;
use crate::scheduler::{ScheduledExecution, run_executions};
use crate::schema;
use crate::sexpr::{ClauseSpec, ablate, clause_shape_problem};
use crate::solver::{
    AdapterRegistry, ExecutionOutcome, ExecutionSpec, MemoryLimitHit, PreparedTool, ProcessStats,
    SolverAdapter, TlcJob, ToolJob,
};
use crate::state_estimate::{self, AdvisedProperty};
use crate::storage::{StateLock, sha256_bytes, write_checked};
use crate::tools::{self, AdapterStatus, UnavailableReason};
use crate::types;
use crate::verdict::{End, classify_check};
use crate::verifiability;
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
pub(crate) const MODEL_CHECK_KINDS: [&str; 2] = ["property", "composition"];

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

/// 検査が使う adapter の既定（計画の検査に `adapter` が無いとき・sanity・tlc 以外の検出器の変異）。
const DEFAULT_ADAPTER: &str = "z3";

pub(crate) struct PlannedCheck {
    pub(crate) id: String,
    adapter: String,
    pub(crate) kind: String,
    /// `target_id` の性質を持つモデル。モデルが違えば、同じ id の性質も別のもの。
    model_id: Option<String>,
    pub(crate) target_id: Option<String>,
    expected: String,
    with_model: bool,
    tool_time_limit_seconds: u64,
    pub(crate) depends_on: Vec<String>,
    /// 計画に書いた、この検査が確かめる inventory の性質。読めなければ `None`。
    pub(crate) inventory_property_ids: Option<BTreeSet<String>>,
    input_refs: Vec<String>,
    /// 計画の `checks[]` だけ、`sole_input_ref` の値。`input_refs` は文字列でない要素を除いてあり、1 つちょうどかを照らせない。
    sole_input_ref: Option<String>,
    /// 変異のときだけ、違反を見つけるべき検査。
    pub(crate) detector_check_id: Option<String>,
    /// TLC の変異の（置き換えた検出器の入力, 変異の入力）。置き換え先が決まらなければ `None` で、流す前に拒む。
    replaced_input: Option<(String, String)>,
}

impl PlannedCheck {
    pub(crate) fn property_key(&self) -> PropertyKey {
        (
            self.model_id.clone().unwrap_or_default(),
            self.target_id.clone().unwrap_or_default(),
        )
    }

    /// 違反（`sat`）を期待しない変異。答えが期待と合っても検出を示さない。
    pub(crate) fn is_mutation_without_violation(&self) -> bool {
        self.kind == "mutation" && self.expected != "sat"
    }

    /// z3 の検査の期待が種別に合わない理由。答えが期待と合っても、確かめたことにならない。
    /// 変異は `is_mutation_without_violation` が見る。
    pub(crate) fn expectation_defect(&self) -> Option<String> {
        if self.adapter != DEFAULT_ADAPTER || self.kind == "mutation" {
            return None;
        }
        let wanted = expected_answer(&self.kind);
        let (name, harm) = if self.kind == "sanity" {
            ("sanity", "前提が矛盾するときに成功になる")
        } else {
            ("検査", "性質に反する値があるときに成功になる")
        };
        (self.expected != wanted).then(|| {
            format!(
                "{name}の expected が {:?} で {wanted} でない（{harm}）",
                self.expected
            )
        })
    }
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

pub(crate) fn read_json_file(path: &Path, label: &str) -> Result<(Value, String), InputError> {
    let bytes = fs::read(path)
        .map_err(|e| InputError::new(format!("{label} を読めない（{}）: {e}", path.display())))?;
    let digest = sha256_bytes(&bytes);
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| InputError::new(format!("{label} が JSON でない: {e}")))?;
    Ok((val, digest))
}

/// `out/models/*.json` のパスを名前順に返す。無ければ空。
fn model_paths(state_dir: &Path) -> Result<Vec<PathBuf>, InputError> {
    let unreadable = |e: std::io::Error| InputError::new(format!("out/models を列挙できない: {e}"));
    let entries = match fs::read_dir(state_dir.join("out").join("models")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        other => other.map_err(unreadable)?,
    };
    let mut paths = Vec::new();
    for entry in entries {
        let path = entry.map_err(unreadable)?.path();
        if path.extension().and_then(|s| s.to_str()) == Some("json") {
            paths.push(path);
        }
    }
    paths.sort();
    Ok(paths)
}

/// (`model_id`, 性質の id)。性質の id だけでは、検査の指紋に入らない別のモデルの性質と取り違える。
pub(crate) type PropertyKey = (String, String);

/// 1 つのモデルの性質と、義務を作るのに要るそのモデルの payload。
pub(crate) struct ModelProperty {
    pub(crate) inventory_property_ids: Option<BTreeSet<String>>,
    pub(crate) claims_proof: bool,
    formalism: String,
    property: Value,
    payload: Arc<Value>,
}

/// `out/models/*.json` から検査が使うもの。指紋と同じ bytes から作る。
#[derive(Default)]
pub(crate) struct Models {
    /// 全ての手法の性質。同じ組が 2 つあれば両方を残す。
    pub(crate) properties: BTreeMap<PropertyKey, Vec<ModelProperty>>,
    /// `model_id` ごとの、契約ファイルの指紋（名前順）。
    digests: BTreeMap<String, Vec<Value>>,
    clauses: BTreeMap<PropertyKey, Vec<ClauseSpec>>,
    /// tla+ の性質。TLC が読む入力を、`check-model` と同じ規則で照らし直す正本。
    tla_properties: BTreeMap<PropertyKey, Value>,
    /// lean4 の性質。流す入力を、`check-model` と同じ規則で照らし直す正本。
    lean_properties: BTreeMap<PropertyKey, Value>,
    /// isabelle-hol の性質。同じ組が 2 つあれば両方を残し、`isabelle_target` が拒む。
    isabelle_targets: BTreeMap<PropertyKey, Vec<ModelTarget>>,
}

impl Models {
    fn properties_of(&self, item: &PlannedCheck) -> &[ModelProperty] {
        self.properties
            .get(&item.property_key())
            .map_or(&[], Vec::as_slice)
    }

    /// 検査の対象が、`out/models` にちょうど 1 つあり、確かめる inventory の性質も同じであること。
    fn sole_target(&self, item: &PlannedCheck) -> Result<&ModelProperty, String> {
        let [target] = self.properties_of(item) else {
            return Err("検査の対象のモデルの性質が out/models にちょうど 1 つでない".to_string());
        };
        if target.inventory_property_ids.is_none()
            || target.inventory_property_ids != item.inventory_property_ids
        {
            return Err(
                "検査の inventory_property_ids がモデルの性質の値（空でない）と一致しない"
                    .to_string(),
            );
        }
        Ok(target)
    }

    /// 検査が確かめる inventory の性質。計画に書いた値と、対象のモデルの性質の値の和集合。
    /// 止める性質を検査する計画を漏らさず拒むために使う。成功を数える根拠には `covered_properties` を使う。
    /// sanity と z3 の変異はモデルを指さないので、同じ id の性質を全てのモデルから引く。
    pub(crate) fn mentioned_properties<'a>(&'a self, item: &'a PlannedCheck) -> BTreeSet<&'a str> {
        let targets = self.properties.iter().filter(|((model, id), _)| {
            item.target_id.as_ref() == Some(id) && item.model_id.as_ref().is_none_or(|m| m == model)
        });
        let modeled = targets
            .flat_map(|(_, properties)| properties)
            .filter_map(|p| p.inventory_property_ids.as_ref());
        let ids = item.inventory_property_ids.iter().chain(modeled).flatten();
        ids.map(String::as_str).collect()
    }

    /// 無界の証明を主張するモデルの性質の検査か。
    pub(crate) fn checks_claim(&self, item: &PlannedCheck) -> bool {
        item.kind == "property" && self.properties_of(item).iter().any(|p| p.claims_proof)
    }

    /// z3 の性質の検査の `input_refs` が、対象のモデルの性質の `query_ref` 1 つちょうどでない理由。
    /// 足した入力が矛盾すると、性質によらず `unsat` になる。対象が `out/models` に無ければ照らさない。
    pub(crate) fn query_input_defect(&self, item: &PlannedCheck) -> Option<String> {
        if item.adapter != DEFAULT_ADAPTER || item.kind != "property" {
            return None;
        }
        let mismatched = self
            .properties_of(item)
            .iter()
            .map(|p| p.property["query_ref"].as_str())
            .find(|q| q.is_none() || *q != item.sole_input_ref.as_deref())?;
        Some(match mismatched {
            Some(q) => format!("input_refs がモデルの契約の query_ref {q:?} 1 つだけでない"),
            None => "モデルの性質に query_ref が無く、input_refs を照らせない".to_string(),
        })
    }

    /// 検査が当たり、`成功` を数える根拠になる inventory の性質。計画だけを書き換えて増やせないよう、対象のモデルの性質にもあるものに限る。
    /// モデルの側に欄が無ければ、計画の値を使う。
    pub(crate) fn covered_properties(&self, item: &PlannedCheck) -> BTreeSet<String> {
        let planned = item.inventory_property_ids.iter().flatten();
        if item.kind != "property" {
            return BTreeSet::new();
        }
        let targets = self.properties_of(item);
        let covers = |target: &ModelProperty, id: &String| {
            target.property.get("inventory_property_ids").is_none()
                || (target.inventory_property_ids.as_ref()).is_some_and(|own| own.contains(id))
        };
        planned
            .filter(|id| targets.iter().any(|t| covers(t, id)))
            .cloned()
            .collect()
    }
}

/// `out/models/*.json` を `ContractModel`（INV-V4）で検証して読み込む。
fn load_models(state_dir: &Path) -> Result<Models, InputError> {
    let mut models = Models::default();
    for path in model_paths(state_dir)? {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let rel = format!("out/models/{name}");
        let (val, digest) = read_json_file(&path, &rel)?;
        let problems = validate_against_def("ContractModel", &val);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "{rel} が ContractModel に合わない: {}",
                problems.join("; ")
            )));
        }
        let payload = Arc::new(val["payload"].clone());
        let model_id = payload["model_id"].as_str().unwrap_or_default();
        models
            .digests
            .entry(model_id.to_string())
            .or_default()
            .push(json!({ "contract": "model", "path": rel, "digest": digest }));
        for prop in payload["properties"].as_array().into_iter().flatten() {
            // id の無い性質も、証明の主張として残す
            let own_id = prop["id"].as_str().unwrap_or_default().to_string();
            models
                .properties
                .entry((model_id.to_string(), own_id))
                .or_default()
                .push(ModelProperty {
                    inventory_property_ids: inventory_property_ids(prop),
                    claims_proof: claims_proof(prop),
                    formalism: payload["formalism"].as_str().unwrap_or_default().into(),
                    property: prop.clone(),
                    payload: Arc::clone(&payload),
                });
            let Some(id) = prop["id"].as_str() else {
                continue;
            };
            let key = (model_id.to_string(), id.to_string());
            let clauses: Vec<ClauseSpec> = prop["clauses"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| {
                    Some(ClauseSpec {
                        name: c["name"].as_str()?.to_string(),
                        role: c["role"].as_str().unwrap_or("rule").to_string(),
                    })
                })
                .collect();
            if !clauses.is_empty() {
                models.clauses.insert(key.clone(), clauses);
            }
            match payload["formalism"].as_str() {
                Some("tla+") => {
                    models.tla_properties.insert(key, prop.clone());
                }
                Some("lean4") => {
                    models.lean_properties.insert(key, prop.clone());
                }
                Some("isabelle-hol") => {
                    models
                        .isabelle_targets
                        .entry(key)
                        .or_default()
                        .push(ModelTarget {
                            model_id: model_id.to_string(),
                            query_ref: prop["query_ref"].as_str().map(String::from),
                            target: prop["isabelle"].clone(),
                        });
                }
                _ => {}
            }
        }
    }
    Ok(models)
}

/// 計画に書いた期待。欄が無ければ `kind` の期待とみなす。文字列でない値は JSON の表記のまま持ち、`expectation_defect` が拒む。
fn planned_expectation(check: &Value, kind: &str) -> String {
    match check.get("expected") {
        None => expected_answer(kind).to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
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
            // 一部だけ読むと、検査がどの性質に当たるかが読む所によって変わる
            let ids = &c["inventory_property_ids"];
            if !ids.is_null()
                && !ids
                    .as_array()
                    .is_some_and(|a| a.iter().all(Value::is_string))
            {
                return Err(InputError::new(format!(
                    "検査 {id} の inventory_property_ids が文字列の配列でない"
                )));
            }
            let model_id = c.get("model_id").and_then(Value::as_str).map(String::from);
            let target_id = c.get("target_id").and_then(Value::as_str).map(String::from);
            let expected = planned_expectation(c, "property");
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
                inventory_property_ids: inventory_property_ids(c),
                input_refs,
                sole_input_ref: sole_input_ref(c).map(String::from),
                detector_check_id: None,
                replaced_input: None,
            });
        }
    }

    let check_count = out.len();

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
            let expected = planned_expectation(s, "sanity");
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
                inventory_property_ids: None,
                input_refs,
                sole_input_ref: None,
                detector_check_id: None,
                replaced_input: None,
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
            let detector = out[..check_count]
                .iter()
                .find(|c| c.id == det_id)
                .ok_or_else(|| {
                    InputError::new(format!(
                        "変異 {id} の detector_check_id {det_id} が plan.checks に無い"
                    ))
                })?;
            let mref = m
                .get("mutation_ref")
                .and_then(Value::as_str)
                .ok_or_else(|| InputError::new(format!("変異 {id} の mutation_ref が無い")))?;
            let mut input_refs = detector.input_refs.clone();
            let mut replaced_input = None;
            let (adapter, model_id) = if detector.adapter == ADAPTER_TLC {
                match mutated_input(mref, input_refs.iter().map(String::as_str)) {
                    Some(at) => {
                        let original = std::mem::replace(&mut input_refs[at], mref.to_string());
                        replaced_input = Some((original, mref.to_string()));
                    }
                    None => input_refs.push(mref.to_string()),
                }
                (ADAPTER_TLC, detector.model_id.clone())
            } else {
                input_refs.pop();
                input_refs.push(mref.to_string());
                (DEFAULT_ADAPTER, None)
            };
            let tool_time_limit_seconds = detector.tool_time_limit_seconds;
            out.push(PlannedCheck {
                id,
                adapter: adapter.to_string(),
                kind: "mutation".to_string(),
                model_id,
                target_id,
                expected,
                with_model: false,
                tool_time_limit_seconds,
                depends_on: Vec::new(),
                inventory_property_ids: None,
                input_refs,
                sole_input_ref: None,
                detector_check_id: Some(det_id.to_string()),
                replaced_input,
            });
        }
    }

    Ok(out)
}

/// 検査を流せない理由。検証器の有無によらず、今の入力だけで決まる。
enum Refusal {
    /// 入力を読めない（Isabelle の検査では `Isabelle` の `stale_input` になる）。
    Unreadable(String),
    /// 入力がモデルの契約と食い違う（TLC・Lean・z3 の性質の検査）か、計画の期待が検査の種別に合わない。
    ModelContract(String),
    Isabelle(Rejection),
}

impl Refusal {
    fn reason(&self) -> &str {
        match self {
            Self::Unreadable(reason) | Self::ModelContract(reason) => reason,
            Self::Isabelle(r) => &r.detail,
        }
    }
}

/// 流してよいと確かめた検査の、実行に使うもの。
enum Admission {
    /// `input_refs` をそのまま使う（z3・TLC）。
    Inputs,
    Proof(ProofTarget),
    Lean(adapter_lean::Admitted),
    Isabelle(adapter_isabelle::Admitted),
}

impl Admission {
    /// 証明する検査の、対象と入力の指紋。
    fn target_digest(&self) -> Option<String> {
        match self {
            Self::Inputs => None,
            Self::Proof(t) => Some(t.target_digest()),
            Self::Lean(a) => Some(a.target_digest.clone()),
            Self::Isabelle(a) => Some(a.target_digest.clone()),
        }
    }
}

/// 計画の 1 検査を、今の入力に照らした結果。
pub(crate) struct EvaluatedCheck {
    pub(crate) item: PlannedCheck,
    query: String,
    digests: Vec<Value>,
    admission: Result<Admission, Refusal>,
}

impl EvaluatedCheck {
    fn new(state_dir: &Path, item: PlannedCheck, plan_digest: &Value, models: &Models) -> Self {
        let mut digests = vec![plan_digest.clone()];
        if let Some(own) = item.model_id.as_ref().and_then(|m| models.digests.get(m)) {
            digests.extend_from_slice(own);
        }
        let mut query = String::new();
        let mut texts: BTreeMap<String, String> = BTreeMap::new();
        let mut read_err: Option<String> = None;
        for r in &item.input_refs {
            let read = resolve_in_state_dir(state_dir, r)
                .map_err(|e| e.line().to_string())
                .and_then(|p| fs::read(p).map_err(|e| format!("入力 {r} を読めない: {e}")));
            match read {
                Ok(bytes) => {
                    digests.push(json!({
                        "contract": "model",
                        "path": r,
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
                    read_err = Some(e);
                    break;
                }
            }
        }
        let is_isabelle = item.adapter == ADAPTER_ISABELLE;
        let admission = match read_err {
            Some(e) if is_isabelle => Err(Refusal::Isabelle(Rejection::new(
                ProofResult::StaleInput,
                e,
            ))),
            Some(e) => Err(Refusal::Unreadable(e)),
            None if item.is_mutation_without_violation() => Err(Refusal::ModelContract(
                "変異の expected_violation が sat でない".to_string(),
            )),
            None if is_isabelle => isabelle_target(models, &item)
                .and_then(|model| adapter_isabelle::admit(&item.id, model, &texts))
                .map(Admission::Isabelle)
                .map_err(Refusal::Isabelle),
            None if item.adapter == ADAPTER_TLC => match tlc_inputs_defect(models, &item, texts) {
                Some(reason) => Err(Refusal::ModelContract(reason)),
                None => Ok(Admission::Inputs),
            },
            None if item.adapter == ADAPTER_LEAN => lean_target(models, &item, &texts)
                .map(Admission::Lean)
                .map_err(Refusal::ModelContract),
            None => match item.expectation_defect() {
                Some(reason) => Err(Refusal::ModelContract(reason)),
                None if models.checks_claim(&item) => proof_target(models, &item, &texts)
                    .map(Admission::Proof)
                    .map_err(Refusal::ModelContract),
                None => match models.query_input_defect(&item) {
                    Some(reason) => Err(Refusal::ModelContract(reason)),
                    None => Ok(Admission::Inputs),
                },
            },
        };
        Self {
            item,
            query,
            digests,
            admission,
        }
    }

    /// 流してよい lean の検査が要る版。
    fn lean_version(&self) -> Option<&str> {
        match &self.admission {
            Ok(Admission::Lean(a)) => Some(&a.version),
            _ => None,
        }
    }

    /// 残してはならない記録があれば、その理由を返す。
    fn stale_record_reason(&self, state_dir: &Path) -> Result<Option<String>, InputError> {
        let path = state_dir.join(contract_rel_path("checks", Some(&self.item.id))?);
        let bytes = match fs::read(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            other => other.ok(),
        };
        let Some(record) = bytes.as_deref().and_then(parse_record) else {
            return Ok(Some("前回の記録が壊れている".to_string()));
        };
        if record["meta"]["input_digests"].as_array() != Some(&self.digests) {
            return Ok(Some("前回の記録の指紋が今の入力と違う".to_string()));
        }
        // 指紋は CLI の照合の規則の版を含まないので、指紋が同じでも、今の規則が拒む入力の結果がありうる
        Ok(match &self.admission {
            Err(refusal) if record["payload"]["verdict"] != "未実行" => {
                Some(refusal.reason().to_string())
            }
            _ if !self.is_of_current_image(&record["payload"]) => {
                Some("前回の記録が今の image の結果でない".to_string())
            }
            _ => None,
        })
    }

    /// 起動した検査の記録が、今の材料の image の結果か。コンテナで動かさない道具では問わない。
    fn is_of_current_image(&self, payload: &Value) -> bool {
        if !container::is_containerized(&self.item.adapter) {
            return true;
        }
        let run = &payload["container"];
        if run.is_null() {
            return payload["end"]["started"] == false;
        }
        container::fingerprint(&self.item.adapter, self.lean_version())
            .is_some_and(|current| run["fingerprint"] == current)
    }

    /// 既存の `out/checks/<id>.json` が有効（今の入力と image の結果）なら、その payload を返す。
    fn valid_record(&self, state_dir: &Path) -> Option<Value> {
        let admitted = self.admission.as_ref().ok()?;
        let rel = contract_rel_path("checks", Some(&self.item.id)).ok()?;
        let mut record = parse_record(&fs::read(state_dir.join(rel)).ok()?)?;
        if record["meta"]["input_digests"].as_array() != Some(&self.digests) {
            return None;
        }
        let payload = record["payload"].take();
        if !self.is_of_current_image(&payload) {
            return None;
        }
        // 始められなかった理由（検証器・依存先・依頼元の上限など）は指紋に入らず、次の実行で消えていることがある
        if payload["verdict"] == "未実行" && payload["end"]["started"] == false {
            return None;
        }
        let digest = admitted.target_digest();
        if digest.is_some() && payload["proof"]["target_digest"].as_str() != digest.as_deref() {
            return None;
        }
        Some(payload)
    }

    /// 有効な記録の判定。流し直す印は見ない。
    pub(crate) fn valid_verdict(&self, state_dir: &Path) -> Option<String> {
        let payload = self.valid_record(state_dir)?;
        payload["verdict"].as_str().map(String::from)
    }

    /// 有効な記録が、始められなかったことで上書きしてはいけない本物の結果か。
    fn has_result(&self, state_dir: &Path) -> bool {
        self.valid_verdict(state_dir).is_some_and(|v| v != "未実行")
    }

    /// 流さずに使ってよい判定（新 D4 再利用）。実行環境の失敗とメモリ不足は入力だけでは決まらないので、流し直す。
    fn reusable_verdict(&self, state_dir: &Path) -> Option<String> {
        let payload = self.valid_record(state_dir)?;
        let settled = payload["rerun"].is_null();
        payload["verdict"]
            .as_str()
            .filter(|_| settled)
            .map(String::from)
    }
}

impl EvaluatedCheck {
    /// 対象のモデルの性質を証明した検査か。今の入力で流してよく、今の入力の記録が `成功` のときだけ。
    /// 状態の列挙や、証明を主張しないので query の本文を照らさない z3 の検査は、対象の指紋を持たないので数えない。
    pub(crate) fn has_proved(&self, state_dir: &Path, models: &Models) -> bool {
        self.item.kind == "property"
            && models.sole_target(&self.item).is_ok()
            && matches!(&self.admission, Ok(a) if a.target_digest().is_some())
            && self.valid_verdict(state_dir).as_deref() == Some("成功")
    }
}

/// 計画の全ての検査を、今の `out/models` と入力に照らす。`run-checks` と集約が同じ照合を使う。
pub(crate) fn evaluate_plan(
    state_dir: &Path,
    plan_payload: &Value,
    plan_digest: &str,
) -> Result<(Vec<EvaluatedCheck>, Models), InputError> {
    let models = load_models(state_dir)?;
    let plan_rel = contract_rel_path("plan", None)?;
    let plan_input = json!({ "contract": "plan", "path": plan_rel, "digest": plan_digest });
    let evaluated = extract_planned_checks(plan_payload)?
        .into_iter()
        .map(|item| EvaluatedCheck::new(state_dir, item, &plan_input, &models))
        .collect();
    Ok((evaluated, models))
}

/// 依存先が先になるように並べる。それ以外は計画順を保ち、循環とその後段は計画順で最後に置く。
fn dependencies_first(mut checks: Vec<EvaluatedCheck>) -> Vec<EvaluatedCheck> {
    let mut waiting: BTreeSet<String> = checks.iter().map(|c| c.item.id.clone()).collect();
    let mut ordered = Vec::with_capacity(checks.len());
    while let Some(i) = checks
        .iter()
        .position(|c| c.item.depends_on.iter().all(|d| !waiting.contains(d)))
    {
        let check = checks.remove(i);
        waiting.remove(&check.item.id);
        ordered.push(check);
    }
    ordered.extend(checks);
    ordered
}

pub(crate) fn parse_record(bytes: &[u8]) -> Option<Value> {
    let record: Value = serde_json::from_slice(bytes).ok()?;
    validate_against_def("ContractChecks", &record)
        .is_empty()
        .then_some(record)
}

/// 今の入力のものでない記録を消し、消した検査の id と理由を返す。1 つでも消せなければ `Err`。
fn remove_stale_records(
    state_dir: &Path,
    checks: &[EvaluatedCheck],
) -> Result<BTreeMap<String, String>, InputError> {
    let mut candidates = Vec::new();
    for check in checks {
        if check.stale_record_reason(state_dir)?.is_some() {
            let rel = contract_rel_path("checks", Some(&check.item.id))?;
            candidates.push((check, rel));
        }
    }
    let mut removed = BTreeMap::new();
    if candidates.is_empty() {
        return Ok(removed);
    }
    let _lock = StateLock::acquire(state_dir).map_err(|e| {
        let targets: Vec<String> = candidates
            .iter()
            .map(|(c, rel)| format!("検査 {}（{rel}）", c.item.id))
            .collect();
        InputError::new(format!(
            "{} の前回の記録を消せない: {}",
            targets.join("、"),
            e.message()
        ))
    })?;
    for (check, rel) in candidates {
        // ロックを待つ間に、別の実行が記録を書き直していることがある
        let Some(reason) = check.stale_record_reason(state_dir)? else {
            continue;
        };
        let id = &check.item.id;
        fs::remove_file(state_dir.join(&rel)).map_err(|e| {
            InputError::new(format!(
                "検査 {id}（{rel}）の前回の記録を消せない: {e}（消す理由: {reason}）"
            ))
        })?;
        removed.insert(id.clone(), reason);
    }
    Ok(removed)
}

/// 実行しなかった検査と、その理由。
struct NotRun {
    check: EvaluatedCheck,
    why: NotRunWhy,
}

enum NotRunWhy {
    /// 検証器が無い・使えない。
    Unavailable(UnavailableReason),
    /// 検証器はあるが、入力を拒んだ（Isabelle）。
    Rejected(Rejection),
}

/// パスの最後の要素から最後の拡張子を除いた名前。cfg と主の .tla の同名の判定に使う。
fn file_stem(path: &str) -> &str {
    let f = path.rsplit('/').next().unwrap_or(path);
    f.rsplit_once('.').map_or(f, |(s, _)| s)
}

/// 計画の検査が指す対象。`model_id` と `target_id` の組がちょうど 1 つの性質を指すときだけ返す。
fn isabelle_target<'a>(
    models: &'a Models,
    item: &PlannedCheck,
) -> Result<&'a ModelTarget, Rejection> {
    let key = item.property_key();
    let (model_id, target_id) = &key;
    let label = format!(
        "検査 {} の model_id {model_id:?}・target_id {target_id:?} の性質",
        item.id
    );
    match models
        .isabelle_targets
        .get(&key)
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

/// TLC の検査の `input_refs` が、モデルの契約の `query_ref`・`config_ref` を含み、今の本文が `check-model` の照合を通ること。
/// 変異の本文は、置き換えた元のファイルの本文とみなして照らす。違えば理由を返す。`check-model` の後で cfg が変わると、性質を検査しないまま `成功` になるため、実行の前にやり直す。
fn tlc_inputs_defect(
    models: &Models,
    item: &PlannedCheck,
    mut texts: BTreeMap<String, String>,
) -> Option<String> {
    if item.kind == "mutation" {
        let Some((original, mutated)) = &item.replaced_input else {
            return Some(
                "mutation_ref と同じファイル名の .tla か .cfg が、検出器の input_refs にちょうど 1 つでない"
                    .to_string(),
            );
        };
        if let Some(text) = texts.remove(mutated) {
            texts.insert(original.clone(), text);
        }
    }
    let key = item.property_key();
    let (model_id, target_id) = &key;
    let Some(prop) = models.tla_properties.get(&key) else {
        return Some(format!(
            "モデル {model_id} の性質 {target_id} が out/models の tla+ モデルに無い（TLC の入力を照らせない）"
        ));
    };
    for x in ["query_ref", "config_ref"]
        .iter()
        .filter_map(|k| prop[*k].as_str())
    {
        if !texts.contains_key(x) {
            return Some(format!(
                "input_refs にモデルの契約の {x} が無い（check-model が照らしたファイルと違う入力は流さない）"
            ));
        }
    }
    let mut defects = Vec::new();
    checks_tla::check_property(target_id, prop, &texts, &mut defects);
    (!defects.is_empty()).then(|| defect_texts(&defects))
}

fn defect_texts(defects: &[Value]) -> String {
    let texts: Vec<&str> = defects.iter().filter_map(|d| d["text"].as_str()).collect();
    texts.join("、")
}

/// Lean の検査の `input_refs` がモデルの契約の 2 つちょうどで、今の本文が `check-model` の照合を通るときだけ、対象を返す。
fn lean_target(
    models: &Models,
    item: &PlannedCheck,
    texts: &BTreeMap<String, String>,
) -> Result<adapter_lean::Admitted, String> {
    let key = item.property_key();
    let (model_id, target_id) = &key;
    let prop = models.lean_properties.get(&key).ok_or_else(|| {
        format!(
            "モデル {model_id} の性質 {target_id} が out/models の lean4 モデルに無い（Lean の入力を照らせない）"
        )
    })?;
    let query_ref = prop["query_ref"].as_str().unwrap_or_default();
    if !checks_lean::inputs_match(query_ref, item.input_refs.iter().map(String::as_str)) {
        return Err(format!(
            "input_refs が、モデルの契約の query_ref {query_ref:?} と同じディレクトリの lean-toolchain の 2 つちょうどでない"
        ));
    }
    let mut defects = Vec::new();
    checks_lean::check_property(target_id, prop, texts, &mut defects)
        .map(|target| adapter_lean::Admitted::new(model_id, prop, &target))
        .ok_or_else(|| defect_texts(&defects))
}

/// 無界の証明を主張する性質の z3 の検査を、今のモデルに照らし、流す対象を返す。
/// `check-model` を通さない経路や、その後の書き換えで、モデルと無関係な query が証明にならないようにする。
fn proof_target(
    models: &Models,
    item: &PlannedCheck,
    texts: &BTreeMap<String, String>,
) -> Result<ProofTarget, String> {
    let mut properties = models.properties_of(item).iter();
    if let Some(problem) = properties.find_map(|p| unreadable_certificate(&p.property)) {
        return Err(problem.to_string());
    }
    let target = models.sole_target(item)?;
    if target.formalism != FORMALISM_SMT {
        return Err(format!(
            "無界の証明を主張するモデルの手法が {} で、z3 の検査で証明できない",
            target.formalism
        ));
    }
    if let Some(reason) = models.query_input_defect(item) {
        return Err(reason);
    }
    let query_ref = target.property["query_ref"].as_str().unwrap_or_default();
    let text = texts.get(query_ref).map(String::as_str).unwrap_or_default();
    if !uses_certificate(&target.property) {
        if !is_lemma(&target.property) {
            return Err(
                "性質の事実から引いた手法が z3 の証明でない（表の手法のモデルに作り直す）"
                    .to_string(),
            );
        }
        return Lemma::read(&target.property, text)
            .map(ProofTarget::Lemma)
            .map_err(|problem| format!("{query_ref} を補題の証明に使えない: {problem}"));
    }
    let made = obligations::build(&target.payload, &target.property)
        .map_err(|problems| format!("義務を作れない: {}", problems.join("、")))?;
    if text != made.query {
        return Err(format!(
            "{query_ref} の本文が、今のモデルから作った query と違う（check-model の obligations から書き直す）"
        ));
    }
    Ok(ProofTarget::Obligations(made))
}

type FoundImage = Result<PreparedImage, UnavailableReason>;

/// 流してよい lean の検査が要る版ごとの image と、`adapters` に出す 1 件。
/// 出すのは使えない版があれば最初のもの、無ければ最初に解決した版。
fn resolve_leans(planned: &[EvaluatedCheck]) -> (BTreeMap<String, FoundImage>, AdapterStatus) {
    let mut by_version: BTreeMap<String, FoundImage> = BTreeMap::new();
    let mut reported: Option<AdapterStatus> = None;
    for version in planned.iter().filter_map(EvaluatedCheck::lean_version) {
        if by_version.contains_key(version) {
            continue;
        }
        let found = container::find_image(ADAPTER_LEAN, Some(version));
        if reported
            .as_ref()
            .is_none_or(|r| r.available && found.is_err())
        {
            reported = Some(tools::image_status(ADAPTER_LEAN, &found));
        }
        by_version.insert(version.to_string(), found);
    }
    let reported = reported.unwrap_or_else(|| tools::probe_for_run(ADAPTER_LEAN));
    (by_version, reported)
}

/// TLC の 1 検査ぶんの作業ディレクトリを `state_dir/work/tlc/<検査 id>-<pid>` に作り、入力（`.cfg` と `.tla`）を元のファイル名で写す。
/// 入力は計画の `input_refs`（`resolve_in_state_dir` が state_dir の外を拒む）だけ。主の `.tla` は cfg と同じ名前のもの（無ければ Err。照合済みの入力では query_ref がそれ）。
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
    job_work_dir(state_dir, ADAPTER_TLC, check_id)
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
        let src = resolve_in_state_dir(state_dir, r).map_err(|e| e.line().to_string())?;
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

/// 1 検査の道具の起動の仕方。
enum Launcher {
    Local(PathBuf),
    Container(PreparedImage),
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
                "replay_memory_limit_hit": replay_out.stats.memory_limit_hit,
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
            "memory_limit_hit": out.stats.memory_limit_hit,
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
        "memory_limit_hit": stats.memory_limit_hit,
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
    let mismatched: Vec<&str> = executed
        .iter()
        .filter(|x| {
            let properties = x["state_estimate"]["properties"].as_array();
            properties.is_some_and(|ps| ps.iter().any(|p| p["agrees"] == false))
        })
        .filter_map(|x| x["check_id"].as_str())
        .collect();
    if !mismatched.is_empty() {
        out.push(json!({
            "id": "finding-state-space-mismatch",
            "problem": "計画が large とした状態空間を、時間の上限の中で列挙できた検査がある",
            "evidence": format!("実行: {}", mismatched.join(", ")),
            "candidates": [
                { "change": "次の計画で facts.state_space を直す", "keeps_scope_and_assurance": "範囲と保証は変わらない" }
            ],
            "decision": "この run では採用しない",
            "reason": "run の中で計画を変えない",
        }));
    }
    let memory: Vec<&str> = executed
        .iter()
        .filter(|x| !x["memory_limit_hit"].is_null())
        .filter_map(|x| x["check_id"].as_str())
        .collect();
    if !memory.is_empty() {
        out.push(json!({
            "id": "finding-memory-limit",
            "problem": "メモリの上限に達した実行がある",
            "evidence": format!("実行: {}", memory.join(", ")),
            "candidates": [
                { "change": "検査の範囲を分ける", "keeps_scope_and_assurance": "分けた範囲の和が元の範囲と同じなら保つ" },
                { "change": "lean・isabelle の検査は、次の run-checks が force なしで流し直す（入力が原因なら同じ結果になる）", "keeps_scope_and_assurance": "範囲と保証は変わらない" },
                { "change": "z3・tlc の検査は、force: true で流し直す（上限は固定なので、同じ入力では直りにくい）", "keeps_scope_and_assurance": "範囲と保証は変わらない" }
            ],
            "decision": "この run では採用しない",
            "reason": "run の中で計画を変えない",
        }));
    }
    out
}

/// 値があるときだけ `state_estimate` の欄を足す（対象でない検査は欄を持たない）。
fn add_state_estimate(record: &mut Value, estimate: Option<&Value>) {
    if let Some(e) = estimate {
        record["state_estimate"] = e.clone();
    }
}

/// 書き込み直前まで計算を終えた 1 検査の確定データ（ロック外で構築し、書き込み時だけ `StateLock` を取る）。
struct PendingWrite {
    id: String,
    kind: String,
    verdict: &'static str,
    end: Value,
    model_cut: &'static str,
    proof: Option<ProofReport>,
    state_estimate: Option<Value>,
    not_started_reason: Option<&'static str>,
    start_failure: Option<String>,
    memory_limit_hit: Option<MemoryLimitHit>,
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

    // 3. 計画の全検査を今の入力に照らし、絞り込みの対象外も含めて古い記録を消す
    let (evaluated, models) = evaluate_plan(&state_dir, &plan_doc["payload"], &plan_digest)?;
    verifiability::require_verifiable_plan(&state_dir, &evaluated, &models)?;
    let removed = remove_stale_records(&state_dir, &evaluated)?;
    let advised_by_check = state_estimate::advised_by_check(&plan_doc["payload"]);
    let advised = |item: &PlannedCheck| -> Option<&Vec<AdvisedProperty>> {
        advised_by_check
            .get(&item.id)
            .filter(|_| item.kind == "property")
    };
    // 絞り込みの対象外の変異も、性質の検査の検出能力を決める
    let mut mutations_by_detector: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for item in evaluated.iter().map(|c| &c.item) {
        if let Some(detector) = &item.detector_check_id {
            let ids = mutations_by_detector.entry(detector.clone()).or_default();
            ids.push(item.id.clone());
        }
    }

    // 4. 検査を adapter で絞り、使う adapter ごとに道具を準備する
    // 流す検査は adapter と only_check_ids の両方で絞る（使わない adapter の準備を問わない）
    let only_set: Option<BTreeSet<String>> = parsed
        .only_check_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect());
    let (planned, untargeted): (Vec<EvaluatedCheck>, Vec<EvaluatedCheck>) =
        evaluated.into_iter().partition(|c| {
            parsed
                .adapter
                .as_deref()
                .is_none_or(|a| a == c.item.adapter)
                && only_set.as_ref().is_none_or(|o| o.contains(&c.item.id))
        });
    let mut skipped: Vec<Value> = untargeted
        .iter()
        .filter_map(|c| {
            let reason = removed.get(&c.item.id)?;
            Some(json!({
                "check_id": c.item.id,
                "reason": format!("流す対象の外だが、前回の記録を消した: {reason}"),
            }))
        })
        .collect();
    let mut used: Vec<&'static str> = Vec::new();
    for id in tools::ALL {
        let wanted = parsed.adapter.as_deref().is_none_or(|a| a == id);
        let in_plan = planned.iter().any(|c| c.item.adapter == id);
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
    let mut isabelle_image: Option<PreparedImage> = None;
    let mut leans: BTreeMap<String, FoundImage> = BTreeMap::new();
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
        } else if *id == ADAPTER_LEAN {
            let (by_version, reported) = resolve_leans(&planned);
            leans = by_version;
            reported
        } else if *id == ADAPTER_ISABELLE {
            let found = container::find_image(id, None);
            let status = tools::image_status(id, &found);
            isabelle_image = found.ok();
            status
        } else {
            tools::probe_for_run(id)
        };
        if *id == ADAPTER_TLC
            && status.available
            && let (Some(java), Ok(jar)) = (&status.executable, tools::tlc_jar_path())
        {
            tlc_tool = Some((PathBuf::from(java), jar));
        }
        // lean は検査ごとに要る版が違うので、実行環境そのものが無いときだけ全ての検査に当てる
        if let Some(r) = &status.unavailable_reason
            && (*id != ADAPTER_LEAN || r.code == "executable_not_found")
        {
            unavailable.insert(id.to_string(), r.clone());
        }
        statuses.push(status);
    }
    let all_available = statuses.iter().all(|st| st.available);
    let prepare_error: Option<String> = if all_available {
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

    // 5. 流す検査を決める（全実行で共有する単調時計の絶対期限を 1 つ作る）
    let deadline = parsed
        .budget_seconds
        .map(|s| run_started + Duration::from_millis(usable_budget_ms(s)));

    let mut reused = Vec::new();
    let mut precomputed_verdicts: BTreeMap<String, String> = BTreeMap::new();
    let mut not_run: Vec<NotRun> = Vec::new();
    let mut candidates: Vec<EvaluatedCheck> = Vec::new();
    let mut to_run: Vec<ScheduledExecution> = Vec::new();
    let mut dispatch: BTreeMap<String, (Arc<dyn SolverAdapter>, Launcher)> = BTreeMap::new();
    let mut work_dirs: Vec<PathBuf> = Vec::new();
    let exec_path_z3: PathBuf = prepared
        .as_ref()
        .map(|p| p.executable.clone())
        .unwrap_or_default();
    let mut proofs: BTreeMap<String, ProofTarget> = BTreeMap::new();
    // コンテナで流し直す検査のうち、本物の結果の記録が残っているもの
    let mut has_result: BTreeSet<String> = BTreeSet::new();
    let mut check_meta_map: BTreeMap<String, (PlannedCheck, String, Vec<Value>)> = BTreeMap::new();

    for check in planned {
        let unavailable_reason = unavailable.get(&check.item.adapter).or_else(|| {
            let found = leans.get(check.lean_version()?)?;
            found.as_ref().err()
        });
        match &check.admission {
            Err(Refusal::Isabelle(r)) if unavailable_reason.is_none() => {
                not_run.push(NotRun {
                    why: NotRunWhy::Rejected(r.clone()),
                    check,
                });
                continue;
            }
            Err(refusal)
                if unavailable_reason.is_none() || matches!(refusal, Refusal::Unreadable(_)) =>
            {
                skipped.push(json!({ "check_id": check.item.id, "reason": refusal.reason() }));
                continue;
            }
            _ => {}
        }

        // 新 D4: 今の入力の結果があり、かつ !force なら再利用
        if !parsed.force
            && let Some(prev_verdict) = check.reusable_verdict(&state_dir)
        {
            precomputed_verdicts.insert(check.item.id.clone(), prev_verdict);
            reused.push(check.item.id);
            continue;
        }
        if container::is_containerized(&check.item.adapter) && check.has_result(&state_dir) {
            has_result.insert(check.item.id.clone());
        }

        // 検証器が無い・使えない adapter の検査は、実行せず「未実行」と理由を記録する（SP-FORMALMETHOD-007）
        if let Some(reason) = unavailable_reason {
            not_run.push(NotRun {
                why: NotRunWhy::Unavailable(reason.clone()),
                check,
            });
            continue;
        }
        candidates.push(check);
    }

    // 始められない検査を max_checks に数えると、その検査が毎回枠を取り、後の検査が流れなくなる
    let mut starting: BTreeSet<String> = BTreeSet::new();
    let mut over_limit: BTreeSet<String> = BTreeSet::new();
    for check in dependencies_first(candidates) {
        let EvaluatedCheck {
            item,
            query,
            digests,
            admission,
        } = check;
        let can_start = item.depends_on.iter().all(|d| {
            starting.contains(d) || precomputed_verdicts.get(d).is_some_and(|v| v == "成功")
        });
        let limit_reached = parsed.max_checks.is_some_and(|n| starting.len() >= n);
        if (can_start && limit_reached) || item.depends_on.iter().any(|d| over_limit.contains(d)) {
            over_limit.insert(item.id.clone());
            skipped.push(json!({
                "check_id": item.id,
                "reason": "max_checks",
            }));
            continue;
        }

        // TLC・Lean・Isabelle は query を標準入力で渡さず、作業ディレクトリに置いた入力を引数で指す
        let (job, tool_path) = if item.adapter == ADAPTER_TLC {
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
                    (Some(j), Launcher::Local(java.clone()))
                }
                Err(reason) => {
                    skipped.push(json!({ "check_id": item.id, "reason": reason }));
                    continue;
                }
            }
        } else {
            let dir = job_work_dir(&state_dir, &item.adapter, &item.id);
            let prepared_job = match admission {
                Ok(Admission::Inputs) => Ok((None, Launcher::Local(exec_path_z3.clone()))),
                Ok(Admission::Proof(target)) => {
                    proofs.insert(item.id.clone(), target);
                    Ok((None, Launcher::Local(exec_path_z3.clone())))
                }
                Ok(Admission::Lean(a)) => leans
                    .get(&a.version)
                    .and_then(|found| found.clone().ok())
                    .ok_or_else(|| "lean の image を解決できない".to_string())
                    .and_then(|image| {
                        work_dirs.push(dir.clone());
                        let job = adapter_lean::stage(&dir, a)?;
                        Ok((Some(ToolJob::Lean(job)), Launcher::Container(image)))
                    }),
                Ok(Admission::Isabelle(a)) => isabelle_image
                    .as_ref()
                    .ok_or_else(|| "isabelle の image を解決できない".to_string())
                    .and_then(|image| {
                        work_dirs.push(dir.clone());
                        let job = adapter_isabelle::stage(&dir, a, &image.version)?;
                        Ok((
                            Some(ToolJob::Isabelle(job)),
                            Launcher::Container(image.clone()),
                        ))
                    }),
                Err(refusal) => Err(refusal.reason().to_string()),
            };
            match prepared_job {
                Ok(p) => p,
                Err(reason) => {
                    skipped.push(json!({ "check_id": item.id, "reason": reason }));
                    continue;
                }
            }
        };
        let from_files = job.is_some();
        let runs_obligations = matches!(proofs.get(&item.id), Some(ProofTarget::Obligations(_)));
        let spec = ExecutionSpec {
            execution_id: item.id.clone(),
            kind: item.kind.clone(),
            query: if from_files {
                String::new()
            } else {
                query.clone()
            },
            // 義務の違反は反例ではないので、証人を取らない
            with_model: item.with_model && !from_files && !runs_obligations,
            expected: item.expected.clone(),
            tool_time_limit_seconds: item.tool_time_limit_seconds,
            deadline,
            job,
        };
        let check_adapter = registry.get(&item.adapter).ok_or_else(|| {
            InputError::new(format!("{} の adapter が登録されていない", item.adapter))
        })?;
        dispatch.insert(item.id.clone(), (check_adapter, tool_path));
        if can_start {
            starting.insert(item.id.clone());
        }
        let deps = item.depends_on.clone();
        check_meta_map.insert(item.id.clone(), (item, query, digests));
        to_run.push(ScheduledExecution {
            spec,
            depends_on: deps,
        });
    }

    // 6. 並列スケジューラでソルバ実行
    let checks_started = Instant::now();
    let abort_flag = Arc::new(AtomicBool::new(false));
    let dispatch = Arc::new(dispatch);
    let dispatch_ref = Arc::clone(&dispatch);
    let z3_version = prepared
        .as_ref()
        .map(|p| p.version.clone())
        .unwrap_or_default();
    let outcomes = run_executions(
        to_run,
        parsed.concurrency,
        &precomputed_verdicts,
        Arc::clone(&abort_flag),
        move |spec, abort| {
            let (a, launcher) = &dispatch_ref[&spec.execution_id];
            let exe = match launcher {
                Launcher::Local(exe) => exe,
                Launcher::Container(image) => return image.run(spec, a.as_ref(), abort),
            };
            match proofs.get(&spec.execution_id) {
                // 依存する検査が確定した判定を見るよう、続きの確かめまでをここで終える
                Some(t) => obligation_run::run(exe, spec, a.as_ref(), abort, t, &z3_version),
                None => run_process(exe, spec, a.as_ref(), abort),
            }
        },
    );
    for wd in &work_dirs {
        let _ = fs::remove_dir_all(wd);
    }
    let checks_elapsed_ms = checks_started.elapsed().as_millis() as u64;

    // 7. 反例再実行・静的確認はすべてロック無しで完了させる（StateLock の長時間占有を防ぐ）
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
        if !outcome.end.started && has_result.contains(id) {
            let why = outcome.start_failure.as_deref();
            let why = why.or(outcome.not_started_reason).unwrap_or_default();
            let leftover = outcome.container.as_ref().and_then(|c| c.leftover.as_ref());
            let leftover = leftover.map_or_else(String::new, |name| {
                format!("（止められずに残ったコンテナ: {name}）")
            });
            skipped.push(json!({
                "check_id": id,
                "reason": format!("道具が始まらなかったので、前回の結果を残した{leftover}: {why}"),
            }));
            continue;
        }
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
        let static_checks = if outcome.static_checks.is_some() {
            outcome.static_checks.clone()
        } else if !is_z3 {
            let mutation_ids: Vec<&str> = mutations_by_detector
                .get(id)
                .into_iter()
                .flatten()
                .map(String::as_str)
                .collect();
            match check_adapter.no_static_check_reason(&mutation_ids) {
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
            match models.clauses.get(&planned_item.property_key()) {
                Some(clauses) => Some(run_static_ablation(
                    &exec_ctx,
                    id,
                    query,
                    clauses,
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

        let state_estimate = advised(planned_item).map(|properties| {
            json!(state_estimate::from_outcome(
                properties,
                check_adapter.id(),
                outcome,
                verdict
            ))
        });
        let mut contract_doc = json!({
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
                "container": outcome.container,
                "rerun": outcome.container.as_ref().and_then(|c| c.rerun),
            }
        });
        add_state_estimate(&mut contract_doc["payload"], state_estimate.as_ref());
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
            state_estimate,
            not_started_reason: outcome.not_started_reason,
            start_failure: outcome.start_failure.clone(),
            memory_limit_hit: outcome.stats.memory_limit_hit.clone(),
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
        let (why, unavailable, unavailable_reason, proof) = match &n.why {
            NotRunWhy::Unavailable(r) => (
                "検証器を使えないので実行していない",
                Some(r),
                json!({ "code": r.code, "detail": r.detail }),
                Value::Null,
            ),
            NotRunWhy::Rejected(r) => (
                "入力を拒んだので実行していない",
                None,
                Value::Null,
                json!(ProofReport::rejected(r)),
            ),
        };
        let state_estimate = advised(&n.check.item).map(|properties| {
            json!(state_estimate::from_not_run(
                properties,
                &n.check.item.adapter,
                unavailable
            ))
        });
        let mut contract_doc = json!({
            "meta": {
                "schema_version": schema_version,
                "contract_kind": "checks",
                "run_id": run_id,
                "input_digests": n.check.digests,
                "created_at": created_at,
            },
            "payload": {
                "check_id": n.check.item.id,
                "adapter": n.check.item.adapter,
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
                "container": Value::Null,
                "rerun": Value::Null,
            }
        });
        add_state_estimate(&mut contract_doc["payload"], state_estimate.as_ref());
        let problems = validate_against_def("ContractChecks", &contract_doc);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "ContractChecks ({}) の契約スキーマ検証に失敗: {}",
                n.check.item.id,
                problems.join("; ")
            )));
        }
        let bytes = serde_json::to_vec_pretty(&contract_doc)
            .map_err(|e| InputError::new(format!("ContractChecks を JSON 化できない: {e}")))?;
        not_run_writes.push((n, contract_doc, bytes));
    }

    // 8. atomic write の区間だけ StateLock を取得して書き込み、即解放する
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
            let mut row = json!({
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
                "memory_limit_hit": pw.memory_limit_hit,
            });
            add_state_estimate(&mut row, pw.state_estimate.as_ref());
            executed.push(row);
        }
        for (n, doc, bytes) in not_run_writes {
            let id = &n.check.item.id;
            let rel = contract_rel_path("checks", Some(id))?;
            // force で流し直しても、入力が同じで確定済みの本物の結果は、検証器が無いことで消さない（書かず、報告にも載せない）
            if matches!(n.why, NotRunWhy::Unavailable(_)) && n.check.has_result(&state_dir) {
                continue;
            }
            let digest = write_checked(&state_dir.join(&rel), &bytes)
                .map_err(|e| InputError::new(format!("{rel} に書けない: {e:?}")))?;
            let mut row = json!({
                "check_id": id,
                "kind": n.check.item.kind,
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
            });
            add_state_estimate(&mut row, doc["payload"].get("state_estimate"));
            executed.push(row);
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
        "ok": all_available,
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::adapter_z3::Z3Adapter;
    use crate::executable::write_executable;
    use crate::solver::{FirstLine, MemoryLimitHit, Witness, WitnessAssert};
    use crate::temp::temp_path;

    /// 終了コード 3 をメモリの枯渇として返すほかは z3 と同じ adapter。
    struct ExhaustedZ3;

    impl SolverAdapter for ExhaustedZ3 {
        fn id(&self) -> &'static str {
            Z3Adapter.id()
        }
        fn prepare(&self, path: Option<&Path>) -> Result<PreparedTool, String> {
            Z3Adapter.prepare(path)
        }
        fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
            Z3Adapter.args_for(spec)
        }
        fn answer_result(&self, a: &str, e: &str) -> (&'static str, Option<&'static str>) {
            Z3Adapter.answer_result(a, e)
        }
        fn first_answer_line(&self, stdout: &[u8]) -> Option<FirstLine> {
            Z3Adapter.first_answer_line(stdout)
        }
        fn decode_end(&self, out: &[u8], code: Option<i32>, model: bool, expected: &str) -> End {
            Z3Adapter.decode_end(out, code, model, expected)
        }
        fn split_answer(&self, text: &str) -> Option<(String, String)> {
            Z3Adapter.split_answer(text)
        }
        fn read_witness(&self, model: &str, query: &str) -> Result<Witness, String> {
            Z3Adapter.read_witness(model, query)
        }
        fn replay_query(&self, query: &str, asserts: &[WitnessAssert]) -> Option<String> {
            Z3Adapter.replay_query(query, asserts)
        }
        fn own_memory_limit_hit(&self, _: &[u8], code: Option<i32>) -> Option<MemoryLimitHit> {
            (code == Some(3)).then_some(MemoryLimitHit {
                detected_by: "道具",
                limit_bytes: 7,
            })
        }
    }

    /// 実行側が止めた超過も、検査の性能記録と findings に残る。当たらなかった検査は null で、findings に載らない。
    #[test]
    fn a_limit_hit_found_by_the_runner_reaches_the_record_and_the_findings() {
        let performance = |hit: Option<MemoryLimitHit>| {
            let stats = ProcessStats {
                memory_limit_hit: hit,
                ..ProcessStats::default()
            };
            check_performance_json(&stats, &Z3Adapter, None, None)
        };
        let over = performance(Some(MemoryLimitHit {
            detected_by: "実行側",
            limit_bytes: 7,
        }));
        let hit = json!({ "detected_by": "実行側", "limit_bytes": 7 });
        assert_eq!(over.get("memory_limit_hit"), Some(&hit));
        let under = performance(None);
        assert_eq!(under.get("memory_limit_hit"), Some(&Value::Null));

        let executed = [
            json!({ "check_id": "c-over", "end": End::stopped("その他", None, false),
                "memory_limit_hit": hit }),
            json!({ "check_id": "c-under", "end": End::stopped("その他", None, false),
                "memory_limit_hit": null }),
        ];
        let findings = build_findings(&executed);
        assert_eq!(findings.len(), 1, "{findings:?}");
        assert_eq!(findings[0]["id"], json!("finding-memory-limit"));
        assert_eq!(findings[0]["evidence"], json!("実行: c-over"));
    }

    /// 反例の再実行と節の切り取りも別の実行なので、それぞれの記録に理由を残す。
    #[test]
    fn a_replay_and_every_ablation_run_record_their_own_memory_limit() {
        let dir = temp_path("memory-records");
        fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("exhausted.sh");
        write_executable(&tool, "#!/bin/sh\nexit 3\n");
        let abort_flag = Arc::new(AtomicBool::new(false));
        let ctx = ToolExecCtx {
            executable: &tool,
            adapter: &ExhaustedZ3,
            abort_flag: &abort_flag,
            deadline: None,
        };
        let query = "(declare-const x Int)\n(assert (! (= x 1) :named g))\n(check-sat)\n";
        let hit = json!({ "detected_by": "道具", "limit_bytes": 7 });

        let found = ExecutionOutcome {
            execution_id: "c1".into(),
            end: End::not_started(),
            stdout: b"sat\n(\n  (define-fun x () Int 1)\n)\n".to_vec(),
            stderr: Vec::new(),
            exit_code: Some(0),
            model_cut: "none",
            start_failure: None,
            not_started_reason: None,
            stats: ProcessStats::default(),
            proof: None,
            static_checks: None,
            container: None,
        };
        let replay = run_counterexample_replay(&ctx, query, &found, 30);
        assert_eq!(replay["status"], json!("再現未確認"), "{replay}");
        assert_eq!(replay["replay_memory_limit_hit"], hit, "{replay}");

        let clauses = [ClauseSpec {
            name: "g".into(),
            role: "goal".into(),
        }];
        let ablation = run_static_ablation(&ctx, "c1", query, &clauses, 30);
        let runs = ablation["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 3, "{ablation}");
        for run in runs {
            assert_eq!(run["verdict"], json!("実行失敗"), "{run}");
            assert_eq!(run["memory_limit_hit"], hit, "{run}");
        }
    }

    /// 本体の答えが出ても、義務か補題の前提の確かめが上限に当たれば成功にせず、理由を検査の記録に残す。
    #[test]
    fn a_memory_limit_hit_while_checking_a_premise_is_recorded_on_the_check() {
        let dir = temp_path("memory-premise");
        fs::create_dir_all(&dir).unwrap();
        let tool = dir.join("premise.sh");
        let script = "#!/bin/sh\ncase \"$(cat)\" in *body*) echo unsat && exit 0 ;; esac\nexit 3\n";
        write_executable(&tool, script);
        let obligations = obligations::Obligations {
            query: "; body\n".into(),
            each: vec![obligations::Obligation {
                name: "init".into(),
                premise_query: "; premise\n".into(),
                violation_query: "; violation\n".into(),
            }],
        };
        // goal の節の名前が body なので、goal を除いた query だけが上限に当たる
        let lemma_query = "(declare-const x Int)\n(assert (! (> x 1) :named r))\n(assert (! (< x 0) :named body))\n(check-sat)\n";
        let lemma_property = json!({ "clauses": [
            { "name": "r", "role": "rule" }, { "name": "body", "role": "goal" }
        ] });
        let lemma = Lemma::read(&lemma_property, lemma_query).unwrap();
        for (query, target) in [
            (
                obligations.query.clone(),
                ProofTarget::Obligations(obligations),
            ),
            (lemma_query.to_string(), ProofTarget::Lemma(lemma)),
        ] {
            let spec = ExecutionSpec {
                execution_id: "c1".into(),
                kind: "property".into(),
                query,
                with_model: false,
                expected: "unsat".into(),
                tool_time_limit_seconds: 30,
                deadline: None,
                job: None,
            };
            let abort_flag = Arc::new(AtomicBool::new(false));
            let out = obligation_run::run(&tool, &spec, &ExhaustedZ3, &abort_flag, &target, "z3");
            assert_ne!(out.end.tool_result, "満たす", "{:?}", out.end);
            let hit = MemoryLimitHit {
                detected_by: "道具",
                limit_bytes: 7,
            };
            assert_eq!(out.stats.memory_limit_hit, Some(hit));
        }
    }
}
