//! 状態空間の契約ファイル（`core.schema.json` の `$defs/Contract*`）の検証と固定書き込み（INV-V2・INV-V4）。

use crate::error::InputError;
use crate::request::{is_valid_id, is_valid_sha256, parse_span};
use crate::schema;
use crate::storage::{StorageError, sha256_bytes, write_checked};
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// 複数ファイルを持つ状態空間のディレクトリ（正本。`contract_rel_path` と `ledger.rs` の両方がここを使う）。
pub fn multi_file_dir(space: &str) -> Option<&'static str> {
    match space {
        "model" => Some("out/models"),
        "checks" => Some("out/checks"),
        "reviews" => Some("out/reviews"),
        _ => None,
    }
}

/// 状態空間のパス規則（docs/design/verification-split.md）。
pub fn contract_rel_path(space: &str, item_id: Option<&str>) -> Result<String, InputError> {
    let single = match space {
        "request" => Some("out/request.json"),
        "manifest" => Some("out/manifest.json"),
        "inventory" => Some("out/inventory.json"),
        "mapping" => Some("out/mapping.json"),
        "partitions" => Some("out/partitions.json"),
        "plan" => Some("out/plan.json"),
        "causes" => Some("out/causes.json"),
        "result" => Some("out/result.json"),
        _ => None,
    };
    if let Some(p) = single {
        return Ok(p.to_string());
    }
    let dir =
        multi_file_dir(space).ok_or_else(|| InputError::new(format!("未知の状態空間: {space}")))?;
    let id = item_id
        .filter(|s| is_valid_id(s))
        .ok_or_else(|| InputError::new(format!("{space} には有効な item_id が要る")))?;
    Ok(format!("{dir}/{id}.json"))
}

/// 契約に書かれた `state_dir` 相対の path を解決する（`..` と絶対パスを拒む）。
pub(crate) fn resolve_in_state_dir(state_dir: &Path, rel: &str) -> Result<PathBuf, InputError> {
    let p = Path::new(rel);
    if p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(InputError::new(format!(
            "path が state_dir の外を指している: {rel}"
        )));
    }
    Ok(state_dir.join(p))
}

pub fn pascal_case(s: &str) -> String {
    s.split('-')
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().chain(chars).collect::<String>(),
                None => String::new(),
            }
        })
        .collect()
}

pub fn contract_def_name(space: &str) -> String {
    format!("Contract{}", pascal_case(space))
}

/// `core.schema.json` の `$defs/<def_name>` に対して値を厳密検証する（INV-V4）。
pub fn validate_against_def(def_name: &str, value: &Value) -> Vec<String> {
    let root = schema::root();
    let node = &root["$defs"][def_name];
    if !node.is_object() {
        return vec![format!("$defs/{def_name} が schema に無い")];
    }
    let mut problems = Vec::new();
    check_node(root, node, value, def_name, &mut problems);
    problems
}

fn resolve<'a>(root: &'a Value, node: &'a Value) -> &'a Value {
    let mut cur = node;
    while let Some(r) = cur.get("$ref").and_then(Value::as_str) {
        if let Some(name) = r.strip_prefix("#/$defs/") {
            cur = &root["$defs"][name];
        } else {
            break;
        }
    }
    cur
}

fn matches_type(t: &str, v: &Value) -> bool {
    match t {
        "object" => v.is_object(),
        "array" => v.is_array(),
        "string" => v.is_string(),
        "boolean" => v.is_boolean(),
        "null" => v.is_null(),
        "integer" => v.as_i64().is_some() || v.as_u64().is_some(),
        "number" => v.is_number(),
        _ => true,
    }
}

/// pattern 照合（未知の pattern は fail-closed で false を返す）。
fn check_pattern(pattern: &str, s: &str) -> bool {
    match pattern {
        "^[A-Za-z0-9._-]+$" => is_valid_id(s),
        "^[A-Za-z0-9_-]+$" => {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }
        "^sha256:[0-9a-f]{64}$" => is_valid_sha256(s),
        "^[0-9a-f]{64}$" => is_valid_sha256(&format!("sha256:{s}")),
        "^L(\\d+)-L(\\d+)$" => parse_span(s).is_some(),
        "^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$" => s
            .split_once('/')
            .is_some_and(|(a, b)| is_valid_id(a) && is_valid_id(b)),
        _ => false,
    }
}

fn check_node(root: &Value, node: &Value, value: &Value, at: &str, problems: &mut Vec<String>) {
    let node = resolve(root, node);

    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(branches)) = node.get(key) {
            let mut matched = false;
            for b in branches {
                let mut sub = Vec::new();
                check_node(root, b, value, at, &mut sub);
                if sub.is_empty() {
                    matched = true;
                    break;
                }
            }
            if !matched {
                problems.push(format!("{at}: {key} のいずれの型にも合わない"));
            }
            return;
        }
    }

    if let Some(expected) = node.get("const")
        && value != expected
    {
        problems.push(format!("{at}: 固定値 {expected} と一致しない"));
        return;
    }

    if let Some(Value::Array(variants)) = node.get("enum")
        && !variants.iter().any(|v| v == value)
    {
        problems.push(format!("{at}: 列挙の値に無い"));
        return;
    }

    if let Some(ty) = node.get("type") {
        let ok = match ty {
            Value::String(t) => matches_type(t, value),
            Value::Array(ts) => ts
                .iter()
                .filter_map(Value::as_str)
                .any(|t| matches_type(t, value)),
            _ => true,
        };
        if !ok {
            problems.push(format!("{at}: 型が {ty} に合わない"));
            return;
        }
    }

    if let Some(s) = value.as_str() {
        if let Some(min_len) = node.get("minLength").and_then(Value::as_u64)
            && (s.chars().count() as u64) < min_len
        {
            problems.push(format!("{at}: 長さが {min_len} 未満"));
        }
        if let Some(pat) = node.get("pattern").and_then(Value::as_str)
            && !check_pattern(pat, s)
        {
            problems.push(format!("{at}: パターン {pat} に合わない"));
        }
    }

    if let Some(n) = value.as_i64()
        && let Some(min) = node.get("minimum").and_then(Value::as_i64)
        && n < min
    {
        problems.push(format!("{at}: 値が {min} 未満"));
    }

    if let Some(arr) = value.as_array() {
        if let Some(min_items) = node.get("minItems").and_then(Value::as_u64)
            && (arr.len() as u64) < min_items
        {
            problems.push(format!("{at}: 要素数が {min_items} 未満"));
        }
        if let Some(items_schema) = node.get("items") {
            for (i, elem) in arr.iter().enumerate() {
                check_node(root, items_schema, elem, &format!("{at}[{i}]"), problems);
            }
        }
    }

    if let Some(obj) = value.as_object() {
        if let Some(min_props) = node.get("minProperties").and_then(Value::as_u64)
            && (obj.len() as u64) < min_props
        {
            problems.push(format!("{at}: 欄の数が {min_props} 未満"));
        }
        if let Some(max_props) = node.get("maxProperties").and_then(Value::as_u64)
            && (obj.len() as u64) > max_props
        {
            problems.push(format!("{at}: 欄の数が {max_props} を超える"));
        }
        if let Some(Value::Array(reqs)) = node.get("required") {
            for req in reqs {
                if let Some(k) = req.as_str()
                    && !obj.contains_key(k)
                {
                    problems.push(format!("{at}: 必須欄 {k} が無い"));
                }
            }
        }
        let allow_additional = node
            .get("additionalProperties")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let props = node.get("properties").and_then(Value::as_object);
        for (k, v) in obj {
            if let Some(prop_schema) = props.and_then(|p| p.get(k)) {
                check_node(root, prop_schema, v, &format!("{at}.{k}"), problems);
            } else if !allow_additional {
                problems.push(format!("{at}: 許されない欄 {k} がある"));
            }
        }
    }
}

/// INV-V2: 固定された `expected_space` 専用の契約ファイル書き込み（crate 内部 API）。
/// 外部 CLI から任意の `StateSpace` を指定して書き込む口を作らないことで単一所有者を構造的に強制する。
pub(crate) fn write_fixed_contract(
    state_dir: &Path,
    expected_space: &str,
    item_id: Option<&str>,
    contract: &Value,
) -> Result<(String, String), StorageError> {
    let kind = contract
        .get("meta")
        .and_then(|m| m.get("contract_kind"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if kind != expected_space {
        return Err(StorageError::Io(format!(
            "INV-V2 違反: {expected_space} 専用の書き込み口に {kind} が渡された"
        )));
    }
    let def_name = contract_def_name(expected_space);
    let problems = validate_against_def(&def_name, contract);
    if !problems.is_empty() {
        return Err(StorageError::Io(format!(
            "INV-V4 違反: {}",
            problems.join("; ")
        )));
    }
    let rel = contract_rel_path(expected_space, item_id)
        .map_err(|e| StorageError::Io(e.line().to_string()))?;
    let bytes = serde_json::to_vec(contract).map_err(|e| StorageError::Io(e.to_string()))?;
    let digest = write_checked(&state_dir.join(&rel), &bytes)?;
    Ok((rel, digest))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ValidateContractInput {
    path: Option<String>,
    contract: Option<Value>,
    expected_space: Option<String>,
}

/// `validate-contract` サブコマンド（読み取り・検証専用）。
/// 入力: `{ "path": "<file>" }` または `{ "contract": <JSON> }`（排他。任意の `expected_space` を添えられる）。
pub fn run_validate_contract(input: Value) -> Result<Value, InputError> {
    let parsed: ValidateContractInput = types::parse(input)?;
    let (value, digest) = match (parsed.path, parsed.contract) {
        (Some(path_str), None) => {
            let bytes = fs::read(&path_str)
                .map_err(|e| InputError::new(format!("契約ファイルを読めない: {e}")))?;
            let d = sha256_bytes(&bytes);
            let v: Value = serde_json::from_slice(&bytes)
                .map_err(|e| InputError::new(format!("契約ファイルが JSON でない: {e}")))?;
            (v, d)
        }
        (None, Some(v)) => {
            let bytes = serde_json::to_vec(&v)
                .map_err(|e| InputError::new(format!("契約を JSON にできない: {e}")))?;
            (v, sha256_bytes(&bytes))
        }
        (Some(_), Some(_)) => {
            return Err(InputError::new("path と contract は同時に指定できない"));
        }
        (None, None) => {
            return Err(InputError::new("path か contract のどちらかが必要"));
        }
    };

    let mut problems = Vec::new();
    let kind = value
        .get("meta")
        .and_then(|m| m.get("contract_kind"))
        .and_then(Value::as_str)
        .map(String::from);

    match &kind {
        None => problems.push("meta.contract_kind が文字列でない".to_string()),
        Some(k) => {
            if let Err(e) = schema::check_enum("StateSpace", k) {
                problems.push(e.line().to_string());
            } else {
                if let Some(exp) = parsed.expected_space.as_deref()
                    && exp != k
                {
                    problems.push(format!("contract_kind が {exp} でなく {k}"));
                }
                let def_name = contract_def_name(k);
                problems.extend(validate_against_def(&def_name, &value));
            }
        }
    }

    Ok(json!({
        "ok": problems.is_empty(),
        "contract_kind": kind,
        "digest": digest,
        "problems": problems,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp::temp_path;

    #[test]
    fn write_fixed_contract_rejects_inv_v2_mismatch_and_inv_v4_invalid() {
        let dir = temp_path("contract-unit");
        fs::create_dir_all(&dir).unwrap();

        // INV-V2: request 専用口に plan を渡すと拒む
        let wrong_kind = json!({
            "meta": {
                "schema_version": "0.1.0",
                "contract_kind": "plan",
                "run_id": "r1",
                "input_digests": [],
                "created_at": "2026-12-06T00:00:00Z"
            },
            "payload": { "selection": [], "checks": [], "sanity": [], "mutations": [] }
        });
        let err_v2 = write_fixed_contract(&dir, "request", None, &wrong_kind)
            .expect_err("INV-V2 違反は拒む");
        assert!(err_v2.message().contains("INV-V2"));

        // INV-V4: 型不一致の payload を渡すと拒む
        let bad_payload = json!({
            "meta": {
                "schema_version": "0.1.0",
                "contract_kind": "plan",
                "run_id": "r1",
                "input_digests": [],
                "created_at": "2026-12-06T00:00:00Z"
            },
            "payload": { "selection": "not-an-array", "checks": [], "sanity": [], "mutations": [] }
        });
        let err_v4 =
            write_fixed_contract(&dir, "plan", None, &bad_payload).expect_err("INV-V4 違反は拒む");
        assert!(err_v4.message().contains("INV-V4"));
    }
}
