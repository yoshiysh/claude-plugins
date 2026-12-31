//! 契約台帳（`ledger.json`）、状態空間の鮮度判定（`status`）、判断ログ（`decisions.tsv`）。

use crate::contract::{
    contract_def_name, contract_rel_path, multi_file_dir, resolve_in_state_dir,
    validate_against_def,
};
use crate::error::InputError;
use crate::missing_checks::PlanRecords;
use crate::review_policy::{ReviewRecord, shortages};
use crate::schema;
use crate::storage::{StateLock, StorageError, hash_file, sha256_bytes, write_checked};
use crate::types::{self, ReviewPolicy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const TSV_HEADER: &str = "ts\tspace\tdecision\twhy\tevidence\tresult\n";

/// 台帳 `ledger.json` へ契約登録を行う（crate 内部 API、StateLock 保持中に呼ぶ）。
pub(crate) fn register_contracts_in_ledger(
    state_dir: &Path,
    run_id: &str,
    items: &[(&str, &str, &str, &str)],
) -> Result<String, StorageError> {
    let ledger_path = state_dir.join("ledger.json");
    let mut entries: Vec<Value> = if ledger_path.exists() {
        let bytes = fs::read(&ledger_path).map_err(|e| StorageError::Io(e.to_string()))?;
        let existing: Value =
            serde_json::from_slice(&bytes).map_err(|e| StorageError::Io(e.to_string()))?;
        existing
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    for (kind, path, digest, created_at) in items {
        entries.retain(|e| e.get("path").and_then(Value::as_str) != Some(*path));
        entries.push(json!({
            "contract_kind": kind,
            "path": path,
            "digest": digest,
            "created_at": created_at,
        }));
    }
    entries.sort_by(|a, b| {
        a["path"]
            .as_str()
            .unwrap_or("")
            .cmp(b["path"].as_str().unwrap_or(""))
    });

    let ledger = json!({
        "schema": "formal-method.contract-ledger/1",
        "run_id": run_id,
        "entries": entries,
    });
    let bytes = serde_json::to_vec(&ledger).map_err(|e| StorageError::Io(e.to_string()))?;
    write_checked(&ledger_path, &bytes)
}

fn collect_contract_files(state_dir: &Path, space: &str) -> Vec<String> {
    if let Some(dir_rel) = multi_file_dir(space) {
        let dir = state_dir.join(dir_rel);
        let Ok(rd) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut paths: Vec<String> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.ends_with(".json") && !name.contains(".tmp-") {
                    Some(format!("{dir_rel}/{name}"))
                } else {
                    None
                }
            })
            .collect();
        paths.sort();
        return paths;
    }
    if let Ok(rel) = contract_rel_path(space, None)
        && state_dir.join(&rel).is_file()
    {
        return vec![rel];
    }
    Vec::new()
}

/// 計画の `review_policy`。計画が無い・契約に合わない・方針が無い・軽量パスなら `None`（計画の不備は計画の段が示す）。
fn required_review_policy(state_dir: &Path) -> Option<ReviewPolicy> {
    let rel = contract_rel_path("plan", None).ok()?;
    let bytes = fs::read(state_dir.join(rel)).ok()?;
    let plan: Value = serde_json::from_slice(&bytes).ok()?;
    if !validate_against_def("ContractPlan", &plan).is_empty() {
        return None;
    }
    let policy: ReviewPolicy =
        serde_json::from_value(plan["payload"]["review_policy"].clone()).ok()?;
    (!policy.lightweight_unreviewed).then_some(policy)
}

/// 確認の契約から、段階と系統を持つものの記録。
fn review_record(contract: &Value, is_current: bool) -> Option<ReviewRecord> {
    let field = |key: &str| contract["payload"][key].as_str().map(String::from);
    Some(ReviewRecord {
        stage: field("review_stage")?,
        aspect: field("aspect")?,
        family: field("model_family")?,
        is_current,
    })
}

/// 契約の `meta.input_digests` のうち、今の前段と合わないものの理由。
pub(crate) fn changed_inputs(state_dir: &Path, rel: &str, contract: &Value) -> Vec<String> {
    let mut reasons = Vec::new();
    for dep in contract["meta"]["input_digests"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let dep_path = dep.get("path").and_then(Value::as_str).unwrap_or("");
        let dep_digest = dep.get("digest").and_then(Value::as_str).unwrap_or("");
        let actual = resolve_in_state_dir(state_dir, dep_path)
            .map_err(|e| e.line().to_string())
            .and_then(|p| fs::read(p).map_err(|e| e.to_string()))
            .map(|bytes| sha256_bytes(&bytes));
        match actual {
            Err(e) => reasons.push(format!("{rel}: 前段 {dep_path} を読めない（{e}）")),
            Ok(actual) if actual != dep_digest => reasons.push(format!(
                "{rel}: 前段 {dep_path} の指紋が変わった（記録={dep_digest}, 現在={actual}）"
            )),
            Ok(_) => {}
        }
    }
    reasons
}

/// 計画前のレビューの不足。今の入力を見た記録だけを使い、`成り立つ` でないものが 1 つでもあれば不足とする。
pub(crate) fn pre_plan_shortages(state_dir: &Path, mut policy: ReviewPolicy) -> Vec<String> {
    policy.stages.retain(|stage| stage == "pre_plan");
    let holds = schema::role("result_holds");
    let mut missing = Vec::new();
    let mut records = Vec::new();
    for rel in collect_contract_files(state_dir, "reviews") {
        let read = fs::read(state_dir.join(&rel)).map_err(|e| e.to_string());
        let parsed =
            read.and_then(|b| serde_json::from_slice::<Value>(&b).map_err(|e| e.to_string()));
        let contract = match parsed {
            Ok(contract) if validate_against_def("ContractReviews", &contract).is_empty() => {
                contract
            }
            Ok(_) => {
                missing.push(format!("{rel}: 契約スキーマに合わない"));
                continue;
            }
            Err(e) => {
                missing.push(format!("{rel}: 読めない（{e}）"));
                continue;
            }
        };
        if contract["payload"]["review_stage"] != "pre_plan"
            || !changed_inputs(state_dir, &rel, &contract).is_empty()
        {
            continue;
        }
        let result = &contract["payload"]["result"];
        if result == holds {
            records.extend(review_record(&contract, true));
        } else {
            missing.push(format!("{rel}: 確認結果が {result}"));
        }
    }
    missing.extend(shortages(&policy, &records));
    missing
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StateDirInput {
    state_dir: String,
}

/// `status` サブコマンド: `stateDir` 内の全状態空間を走査し、鮮度（fresh / stale / missing / invalid）と次の段を返す。
pub fn run_status(input: Value) -> Result<Value, InputError> {
    let parsed: StateDirInput = types::parse(input)?;
    if parsed.state_dir.is_empty() {
        return Err(InputError::new("state_dir が空でない文字列でない"));
    }
    let state_dir_str = parsed.state_dir.as_str();
    let state_dir = PathBuf::from(state_dir_str);
    let spaces = schema::enum_values("StateSpace")
        .ok_or_else(|| InputError::new("StateSpace 列挙が無い"))?;

    let mut space_statuses = Vec::new();
    let mut next_space: Option<String> = None;

    for space in spaces {
        let files = collect_contract_files(&state_dir, space);
        let def_name = contract_def_name(space);
        let mut invalid_problems = Vec::new();
        let mut stale_reasons = Vec::new();
        let mut file_records = Vec::new();
        let mut review_records = Vec::new();
        let mut has_stale_unstaged = false;

        for rel in &files {
            let full = state_dir.join(rel);
            let bytes = match fs::read(&full) {
                Ok(b) => b,
                Err(e) => {
                    invalid_problems.push(format!("{rel}: 読めない ({e})"));
                    continue;
                }
            };
            let digest = sha256_bytes(&bytes);
            let val: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => {
                    invalid_problems.push(format!("{rel}: JSON でない ({e})"));
                    continue;
                }
            };
            let schema_problems = validate_against_def(&def_name, &val);
            if !schema_problems.is_empty() {
                for p in schema_problems {
                    invalid_problems.push(format!("{rel}: {p}"));
                }
                continue;
            }
            let kind = val
                .get("meta")
                .and_then(|m| m.get("contract_kind"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if kind != space {
                invalid_problems.push(format!(
                    "{rel}: meta.contract_kind が {space} でなく {kind}"
                ));
                continue;
            }
            let known_stale = stale_reasons.len();
            stale_reasons.extend(changed_inputs(&state_dir, rel, &val));
            if space == "reviews" {
                let is_current = stale_reasons.len() == known_stale;
                let record = review_record(&val, is_current);
                has_stale_unstaged |= !is_current && record.is_none();
                review_records.extend(record);
            }
            file_records.push(json!({ "path": rel, "digest": digest }));
        }

        let mut missing_records = Vec::new();
        let mut superseded = Vec::new();
        if space == "checks" {
            match PlanRecords::load(&state_dir) {
                Ok(records) => missing_records.extend(
                    records
                        .iter()
                        .flat_map(PlanRecords::missing)
                        .map(|m| format!("計画の検査 {} の有効な記録が無い", m.id)),
                ),
                Err(e) => {
                    invalid_problems.push(format!("計画から検査を取り出せない: {}", e.line()));
                }
            }
        }

        // 結果は問わず、記録の有無だけを見る（成り立つかは check-det が見る）
        if space == "reviews"
            && let Some(policy) = required_review_policy(&state_dir)
        {
            missing_records.extend(shortages(&policy, &review_records));
            // 系統を替えてやり直すと古い記録が残る。今の記録で足りていれば、古い記録では止めずに示すだけにする
            if missing_records.is_empty() && !has_stale_unstaged {
                superseded.append(&mut stale_reasons);
            }
        }

        let (state, mut problems) = if !invalid_problems.is_empty() {
            // 使ってはならない古い記録が、契約違反に隠れて有効に見えないようにする
            invalid_problems.append(&mut stale_reasons);
            ("invalid", invalid_problems)
        } else if !stale_reasons.is_empty() {
            ("stale", stale_reasons)
        } else if files.is_empty() || !missing_records.is_empty() {
            ("missing", Vec::new())
        } else {
            ("fresh", Vec::new())
        };
        problems.append(&mut missing_records);
        problems.append(&mut superseded);

        if state != "fresh" && next_space.is_none() {
            next_space = Some(space.clone());
        }

        space_statuses.push(json!({
            "space": space,
            "state": state,
            "files": file_records,
            "problems": problems,
        }));
    }

    Ok(json!({
        "state_dir": state_dir_str,
        "next_space": next_space,
        "spaces": space_statuses,
    }))
}

/// `ledger` サブコマンド（読み取り専用）: `ledger.json` の登録一覧と実ファイル指紋の整合性を返す。
pub fn run_ledger(input: Value) -> Result<Value, InputError> {
    let parsed: StateDirInput = types::parse(input)?;
    if parsed.state_dir.is_empty() {
        return Err(InputError::new("state_dir が空でない文字列でない"));
    }
    let state_dir = PathBuf::from(&parsed.state_dir);
    let ledger_path = state_dir.join("ledger.json");
    if !ledger_path.is_file() {
        return Ok(json!({
            "exists": false,
            "run_id": Value::Null,
            "entries": [],
            "mismatches": [],
        }));
    }
    let bytes = fs::read(&ledger_path)
        .map_err(|e| InputError::new(format!("ledger.json を読めない: {e}")))?;
    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|e| InputError::new(format!("ledger.json が JSON でない: {e}")))?;
    let entries = val
        .get("entries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut mismatches = Vec::new();
    for e in &entries {
        let path = e.get("path").and_then(Value::as_str).unwrap_or("");
        let expected = e.get("digest").and_then(Value::as_str).unwrap_or("");
        match hash_file(&state_dir.join(path)) {
            Ok(actual) if actual == expected => {}
            Ok(actual) => mismatches.push(json!({
                "path": path,
                "reason": "digest_mismatch",
                "expected": expected,
                "actual": actual,
            })),
            Err(_) => mismatches.push(json!({
                "path": path,
                "reason": "missing_or_unreadable",
                "expected": expected,
                "actual": Value::Null,
            })),
        }
    }
    Ok(json!({
        "exists": true,
        "run_id": val.get("run_id").cloned().unwrap_or(Value::Null),
        "entries": entries,
        "mismatches": mismatches,
    }))
}

/// TSV セルのサニタイズ（タブ・改行を空白に置換し、数式先頭文字 `= + - @` を無害化）。
fn sanitize_tsv_cell(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| match c {
            '\t' | '\n' | '\r' => ' ',
            other => other,
        })
        .collect();
    if cleaned.starts_with(['=', '+', '-', '@']) {
        format!("'{cleaned}")
    } else {
        cleaned
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DecisionLogInput {
    state_dir: String,
    action: String,
    entry: Option<Value>,
}

/// `decision-log` サブコマンド: `decisions.tsv` への append-only 追記または読み取り。
pub fn run_decision_log(input: Value) -> Result<Value, InputError> {
    let parsed: DecisionLogInput = types::parse(input)?;
    if parsed.state_dir.is_empty() {
        return Err(InputError::new("state_dir が空でない文字列でない"));
    }
    let state_dir = PathBuf::from(&parsed.state_dir);
    let tsv_path = state_dir.join("decisions.tsv");

    match parsed.action.as_str() {
        "append" => {
            let entry = parsed
                .entry
                .as_ref()
                .ok_or_else(|| InputError::new("append には entry が必要"))?;
            let problems = validate_against_def("DecisionLogEntry", entry);
            if !problems.is_empty() {
                return Err(InputError::new(format!(
                    "DecisionLogEntry が不正: {}",
                    problems.join("; ")
                )));
            }
            let _lock = StateLock::acquire(&state_dir).map_err(|e| InputError::new(e.message()))?;
            let mut body = if tsv_path.is_file() {
                fs::read_to_string(&tsv_path)
                    .map_err(|e| InputError::new(format!("decisions.tsv を読めない: {e}")))?
            } else {
                TSV_HEADER.to_string()
            };
            let cols = ["ts", "space", "decision", "why", "evidence", "result"]
                .iter()
                .map(|k| sanitize_tsv_cell(entry[*k].as_str().unwrap_or("")))
                .collect::<Vec<_>>()
                .join("\t");
            body.push_str(&cols);
            body.push('\n');
            write_checked(&tsv_path, body.as_bytes()).map_err(|e| InputError::new(e.message()))?;
            let count = body.lines().count().saturating_sub(1);
            Ok(json!({
                "ok": true,
                "path": "decisions.tsv",
                "count": count,
            }))
        }
        "read" => {
            if parsed.entry.is_some() {
                return Err(InputError::new("read には entry を指定できない"));
            }
            if !tsv_path.is_file() {
                return Ok(json!({
                    "ok": true,
                    "path": "decisions.tsv",
                    "entries": [],
                }));
            }
            let body = fs::read_to_string(&tsv_path)
                .map_err(|e| InputError::new(format!("decisions.tsv を読めない: {e}")))?;
            let mut entries = Vec::new();
            for line in body.lines().skip(1) {
                if line.is_empty() {
                    continue;
                }
                let cols: Vec<&str> = line.split('\t').collect();
                if cols.len() >= 6 {
                    entries.push(json!({
                        "ts": cols[0],
                        "space": cols[1],
                        "decision": cols[2],
                        "why": cols[3],
                        "evidence": cols[4],
                        "result": cols[5],
                    }));
                }
            }
            Ok(json!({
                "ok": true,
                "path": "decisions.tsv",
                "entries": entries,
            }))
        }
        other => Err(InputError::new(format!("未知の action: {other}"))),
    }
}
