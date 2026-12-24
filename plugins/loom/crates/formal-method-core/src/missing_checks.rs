//! 計画にあるのに記録の無い検査を求める（`aggregate` と `status` が共に使う）。

use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::run_checks::{PlannedCheck, extract_planned_checks, parse_record, read_json_file};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

pub(crate) struct MissingCheck {
    pub(crate) id: String,
    /// この検査が確かめる性質。計画に値が無ければ空。
    pub(crate) own_properties: BTreeSet<String>,
    /// `own_properties` と、この検査を前提にする（間接も）検査が確かめる性質。
    pub(crate) affected_properties: BTreeSet<String>,
    /// この検査か、これを前提にする検査のどれかに値が無く、`affected_properties` が全部とは言えない。
    pub(crate) has_unknown_properties: bool,
}

/// 記録の無い検査を計画の順に返す。計画が無ければ `None`。
pub(crate) fn missing_checks(state_dir: &Path) -> Result<Option<Vec<MissingCheck>>, InputError> {
    let plan_rel = contract_rel_path("plan", None)?;
    let plan_path = state_dir.join(&plan_rel);
    if matches!(plan_path.try_exists(), Ok(false)) {
        return Ok(None);
    }
    let (plan, _) = read_json_file(&plan_path, &plan_rel)?;
    let problems = validate_against_def("ContractPlan", &plan);
    if !problems.is_empty() {
        return Err(InputError::new(format!(
            "{plan_rel} が契約スキーマに合わない: {}",
            problems.join("; ")
        )));
    }
    let planned = extract_planned_checks(&plan["payload"])?;
    let properties = properties_by_check(&plan["payload"], &planned);
    let mut missing = Vec::new();
    for check in &planned {
        if has_record(state_dir, &check.id)? {
            continue;
        }
        let reached = with_dependents(&planned, &check.id);
        let values = || reached.iter().map(|id| &properties[id]);
        missing.push(MissingCheck {
            id: check.id.clone(),
            own_properties: properties[check.id.as_str()].clone(),
            affected_properties: values().flatten().cloned().collect(),
            has_unknown_properties: values().any(BTreeSet::is_empty),
        });
    }
    Ok(Some(missing))
}

fn has_record(state_dir: &Path, id: &str) -> Result<bool, InputError> {
    let path = state_dir.join(contract_rel_path("checks", Some(id))?);
    let record = fs::read(path).ok().and_then(|bytes| parse_record(&bytes));
    Ok(record.is_some_and(|r| r["payload"]["check_id"] == id))
}

/// 検査の id から、その検査が確かめる性質を引く。
/// sanity と変異は値を持たないので、同じモデルの性質を確かめる `property` の検査の値を使う。
fn properties_by_check<'a>(
    payload: &Value,
    planned: &'a [PlannedCheck],
) -> BTreeMap<&'a str, BTreeSet<String>> {
    let mut declared: BTreeMap<&str, BTreeSet<String>> = BTreeMap::new();
    for c in payload["checks"].as_array().into_iter().flatten() {
        let values = c["inventory_property_ids"].as_array().into_iter().flatten();
        let values = values.filter_map(Value::as_str).map(String::from).collect();
        declared.insert(c["id"].as_str().unwrap_or_default(), values);
    }
    let of = |check: &PlannedCheck| match declared.get(check.id.as_str()) {
        Some(values) => values.clone(),
        None => planned
            .iter()
            .filter(|p| p.kind == "property" && p.target_id.is_some())
            .filter(|p| p.target_id == check.target_id)
            .filter_map(|p| declared.get(p.id.as_str()))
            .flatten()
            .cloned()
            .collect(),
    };
    planned.iter().map(|c| (c.id.as_str(), of(c))).collect()
}

/// `id` と、`depends_on` を逆に（間接も）辿って届く検査の id。
fn with_dependents<'a>(planned: &'a [PlannedCheck], id: &'a str) -> BTreeSet<&'a str> {
    let mut reached = BTreeSet::from([id]);
    let mut queue = vec![id];
    while let Some(current) = queue.pop() {
        for check in planned {
            if check.depends_on.iter().any(|d| d == current) && reached.insert(&check.id) {
                queue.push(&check.id);
            }
        }
    }
    reached
}
