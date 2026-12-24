//! 計画と検査の記録を照らし、記録の無い検査（`aggregate`・`status`）と性質ごとの検出能力（`aggregate`）を求める。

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

/// 性質の検査が違反を見つけられるかの、変異による確かめ。
pub(crate) struct Detection {
    pub(crate) status: &'static str,
    /// 性質の検査を検出器とする変異（計画の順）。
    pub(crate) mutation_ids: Vec<String>,
    /// 変異を持つ検査が全て `検出を確認`。変異の無い検査は偽にしない。
    pub(crate) confirmed: bool,
}

const DETECTED: &str = "検出を確認";
const UNDETECTED: &str = "検出せず";
pub(crate) const DETECTION_UNCONFIRMED: &str = "検出能力未確認";

/// 計画の検査と、`out/checks/` の有効な記録の判定。
pub(crate) struct PlanRecords {
    planned: Vec<PlannedCheck>,
    /// 検査の id から、その検査が確かめる性質。
    properties: BTreeMap<String, BTreeSet<String>>,
    /// 有効な記録のある検査の判定。
    verdicts: BTreeMap<String, String>,
}

impl PlanRecords {
    /// 計画が無ければ `None`。
    pub(crate) fn load(state_dir: &Path) -> Result<Option<Self>, InputError> {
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
        let mut verdicts = BTreeMap::new();
        for check in &planned {
            if let Some(verdict) = recorded_verdict(state_dir, &check.id)? {
                verdicts.insert(check.id.clone(), verdict);
            }
        }
        Ok(Some(Self {
            planned,
            properties,
            verdicts,
        }))
    }

    /// 記録の無い検査（計画の順）。
    pub(crate) fn missing(&self) -> Vec<MissingCheck> {
        let without_record = |c: &&PlannedCheck| !self.verdicts.contains_key(&c.id);
        self.planned
            .iter()
            .filter(without_record)
            .map(|check| {
                let reached = with_dependents(&self.planned, &check.id);
                let values = || reached.iter().map(|id| &self.properties[*id]);
                MissingCheck {
                    id: check.id.clone(),
                    own_properties: self.properties[&check.id].clone(),
                    affected_properties: values().flatten().cloned().collect(),
                    has_unknown_properties: values().any(BTreeSet::is_empty),
                }
            })
            .collect()
    }

    /// 規則の正本は docs/design/verification-split.md の「検出能力の導出」。
    pub(crate) fn detection(&self, property_id: &str) -> Detection {
        let targets: Vec<&PlannedCheck> = self
            .planned
            .iter()
            .filter(|c| c.kind == "property" && self.properties[&c.id].contains(property_id))
            .collect();
        let mutations: Vec<(&str, &PlannedCheck)> = self
            .planned
            .iter()
            .filter_map(|m| Some((m.detector_check_id.as_deref()?, m)))
            .filter(|(detector, _)| targets.iter().any(|c| c.id == *detector))
            .collect();
        let mut statuses = Vec::new();
        let mut confirmed = true;
        for check in &targets {
            let verdicts: Vec<Option<&str>> = mutations
                .iter()
                .filter(|(detector, _)| *detector == check.id)
                .map(|(_, m)| {
                    // `run-checks` を通らない再開では、流さないはずの変異の古い記録が残っている
                    if m.is_mutation_without_violation() {
                        None
                    } else {
                        self.verdict(&m.id)
                    }
                })
                .collect();
            let status = if verdicts.is_empty() || self.verdict(&check.id) != Some("成功") {
                DETECTION_UNCONFIRMED
            } else if verdicts.contains(&Some("反例")) {
                UNDETECTED
            } else if verdicts.iter().all(|v| *v == Some("成功")) {
                DETECTED
            } else {
                DETECTION_UNCONFIRMED
            };
            confirmed &= verdicts.is_empty() || status == DETECTED;
            statuses.push(status);
        }
        let status = [UNDETECTED, DETECTION_UNCONFIRMED, DETECTED]
            .into_iter()
            .find(|s| statuses.contains(s))
            .unwrap_or(DETECTION_UNCONFIRMED);
        Detection {
            status,
            mutation_ids: mutations.iter().map(|(_, m)| m.id.clone()).collect(),
            confirmed,
        }
    }

    fn verdict(&self, id: &str) -> Option<&str> {
        self.verdicts.get(id).map(String::as_str)
    }
}

/// `id` の有効な記録の判定。
fn recorded_verdict(state_dir: &Path, id: &str) -> Result<Option<String>, InputError> {
    let path = state_dir.join(contract_rel_path("checks", Some(id))?);
    let record = fs::read(path).ok().and_then(|bytes| parse_record(&bytes));
    Ok(record
        .filter(|r| r["payload"]["check_id"] == id)
        .and_then(|r| r["payload"]["verdict"].as_str().map(String::from)))
}

/// 検査の id から、その検査が確かめる性質を引く。
/// sanity と変異は値を持たないので、同じモデルの性質を確かめる `property` の検査の値を使う。
fn properties_by_check(
    payload: &Value,
    planned: &[PlannedCheck],
) -> BTreeMap<String, BTreeSet<String>> {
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
    planned.iter().map(|c| (c.id.clone(), of(c))).collect()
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
