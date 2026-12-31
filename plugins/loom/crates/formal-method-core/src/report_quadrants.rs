//! 4 区分報告（`$defs/ReportQuadrants`）を、性質の判定と状態空間のファイルから導く（`aggregate`）。
//! 渡された 4 区分の `証明できた範囲` を、検証済みの性質と照らす（`render`）。

use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::run_checks::{model_paths, read_json_file};
use crate::types::ReportQuadrants;
use serde_json::Value;
use std::path::Path;

/// 証明を表す保証水準か。
fn is_proof(assurance_level: Option<&str>) -> bool {
    matches!(
        assurance_level,
        Some("independently_reviewed_proof" | "unreviewed_tool_proof")
    )
}

fn is_verified(property: &Value) -> bool {
    property["verdict"] == serde_json::json!(["検証済み"])
}

/// 契約の `payload`。ファイルが無ければ `Null`。
fn payload(state_dir: &Path, space: &str, def: &str) -> Result<Value, InputError> {
    let rel = contract_rel_path(space, None)?;
    let path = state_dir.join(&rel);
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(Value::Null);
    }
    let (contract, _) = read_json_file(&path, &rel)?;
    let problems = validate_against_def(def, &contract);
    if !problems.is_empty() {
        return Err(InputError::new(format!(
            "{rel} が契約スキーマに合わない: {}",
            problems.join("; ")
        )));
    }
    Ok(contract["payload"].clone())
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key].as_array().into_iter().flatten()
}

/// モデルの性質が持つ、実コードの対象（`code_target`）。
pub(crate) fn code_targets(state_dir: &Path) -> Result<Vec<Value>, InputError> {
    let mut targets = Vec::new();
    for path in model_paths(state_dir)? {
        let (model, _) = read_json_file(&path, &path.display().to_string())?;
        targets.extend(
            items(&model["payload"], "properties")
                .map(|p| &p["code_target"])
                .filter(|t| t.is_object())
                .cloned(),
        );
    }
    Ok(targets)
}

/// 依頼の `Pointer` の表示。
fn pointer_text(pointer: &Value) -> String {
    let field = |key: &str| pointer[key].as_str().unwrap_or_default();
    if field("kind") != "location" {
        return format!("{} {}", field("kind"), field("id"));
    }
    let span = pointer["span"].as_str().map(|s| format!("#{s}"));
    format!(
        "{}/{}{}",
        field("target_id"),
        field("file"),
        span.unwrap_or_default()
    )
}

/// `properties` は `aggregate` の出力の性質。
pub(crate) fn derive(
    state_dir: &Path,
    assurance_level: &str,
    properties: &[Value],
) -> Result<ReportQuadrants, InputError> {
    let inventory = payload(state_dir, "inventory", "ContractInventory")?;
    let statement = |id: &str| {
        items(&inventory, "properties")
            .find(|p| p["id"] == id)
            .and_then(|p| p["statement"].as_str())
    };
    let proved = properties
        .iter()
        .filter(|p| is_proof(Some(assurance_level)) && is_verified(p))
        .filter_map(|p| p["id"].as_str())
        .map(|id| match statement(id) {
            Some(text) => format!("{id}: {text}"),
            None => id.to_string(),
        })
        .collect();
    let mut assumptions: Vec<String> = code_targets(state_dir)?
        .iter()
        .flat_map(|t| items(t, "allowed_assumptions"))
        .filter_map(|a| a.as_str().map(String::from))
        .collect();
    assumptions.sort();
    assumptions.dedup();
    let request = payload(state_dir, "request", "ContractRequest")?;
    let out_of_scope = items(&request["scope"], "exclude")
        .map(|x| {
            let reason = x["reason"].as_str().unwrap_or_default();
            format!("{}（{reason}）", pointer_text(&x["item"]))
        })
        .collect();
    Ok(ReportQuadrants {
        proved,
        tested: Vec::new(),
        assumptions,
        out_of_scope,
    })
}

/// 検証済みでない性質が `proved` に載っていれば拒む。
pub(crate) fn check_proved(result: &Value, quadrants: &ReportQuadrants) -> Result<(), InputError> {
    if quadrants.proved.is_empty() {
        return Ok(());
    }
    if !is_proof(result["assurance_level"].as_str()) {
        return Err(InputError::new(
            "result.report_quadrants.proved があるのに、result.assurance_level が証明を表さない",
        ));
    }
    let verified: Vec<&str> = items(result, "properties")
        .filter(|p| is_verified(p))
        .filter_map(|p| p["id"].as_str())
        .collect();
    let names_verified = |item: &str| {
        let id = item.split_once(": ").map_or(item, |(id, _)| id);
        verified.contains(&id)
    };
    match quadrants.proved.iter().find(|item| !names_verified(item)) {
        None => Ok(()),
        Some(item) => Err(InputError::new(format!(
            "result.report_quadrants.proved の項目が、検証済みの性質の id で始まらない: {item}"
        ))),
    }
}
