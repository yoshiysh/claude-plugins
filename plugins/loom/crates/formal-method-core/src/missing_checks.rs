//! 計画と検査の記録を照らし、記録の無い検査（`aggregate`・`status`）と、性質ごとの検出能力・裏づけの無い証明の主張（`aggregate`）を求める。

use crate::checks_det::UNRUN;
use crate::contract::{contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::methods::selection_claims_proof;
use crate::run_checks::{
    EvaluatedCheck, Models, PlannedCheck, evaluate_plan, parse_record, read_json_file,
};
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

/// 無界の証明を主張するモデルの性質。
struct Claim {
    /// どの inventory の性質の主張か。モデルに書かれていなければ `None`。
    properties: Option<BTreeSet<String>>,
    /// 証明した検査が無いときに足す判定。あれば空。
    gap: Vec<String>,
}

/// 計画の検査と、`out/checks/` の有効な記録の判定。
pub(crate) struct PlanRecords {
    planned: Vec<PlannedCheck>,
    /// 検査の id から、その検査が確かめる性質。
    properties: BTreeMap<String, BTreeSet<String>>,
    /// 有効な記録のある検査の判定。
    verdicts: BTreeMap<String, String>,
    claims: Vec<Claim>,
    /// 計画の `selection` が、無界の証明を選んだ性質。
    selected: BTreeSet<String>,
    /// 証明した検査が確かめた性質。
    proved: BTreeSet<String>,
    /// 当たる検査が計画にある性質。
    checked: BTreeSet<String>,
    is_fully_proved: bool,
}

impl PlanRecords {
    /// 計画が無ければ `None`。
    pub(crate) fn load(state_dir: &Path) -> Result<Option<Self>, InputError> {
        let plan_rel = contract_rel_path("plan", None)?;
        let plan_path = state_dir.join(&plan_rel);
        if matches!(plan_path.try_exists(), Ok(false)) {
            return Ok(None);
        }
        let (plan, digest) = read_json_file(&plan_path, &plan_rel)?;
        let problems = validate_against_def("ContractPlan", &plan);
        if !problems.is_empty() {
            return Err(InputError::new(format!(
                "{plan_rel} が契約スキーマに合わない: {}",
                problems.join("; ")
            )));
        }
        let (evaluated, models) = evaluate_plan(state_dir, &plan["payload"], &digest)?;
        let mut verdicts = BTreeMap::new();
        for check in &evaluated {
            if let Some(verdict) = recorded_verdict(state_dir, check, &models)? {
                verdicts.insert(check.item.id.clone(), verdict);
            }
        }
        let proving: Vec<&PlannedCheck> = evaluated
            .iter()
            .filter(|c| c.has_proved(state_dir, &models))
            .map(|c| &c.item)
            .collect();
        let claims = claims_of(&models, &evaluated, &proving, &verdicts);
        let proved = proving
            .iter()
            .filter_map(|c| c.inventory_property_ids.as_ref())
            .flatten()
            .cloned()
            .collect();
        let selected = plan["payload"]["selection"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|s| selection_claims_proof(s))
            .filter_map(|s| s["property_id"].as_str().map(String::from))
            .collect();
        let checked = evaluated
            .iter()
            .flat_map(|c| models.covered_properties(&c.item))
            .collect();
        let mut verifying = evaluated
            .iter()
            .filter(|c| !matches!(c.item.kind.as_str(), "sanity" | "mutation"))
            .peekable();
        let is_fully_proved =
            verifying.peek().is_some() && verifying.all(|c| c.has_proved(state_dir, &models));
        let planned: Vec<PlannedCheck> = evaluated.into_iter().map(|c| c.item).collect();
        let check_count = plan["payload"]["checks"].as_array().map_or(0, Vec::len);
        let properties = properties_by_check(&planned, check_count);
        Ok(Some(Self {
            planned,
            properties,
            verdicts,
            claims,
            selected,
            proved,
            checked,
            is_fully_proved,
        }))
    }

    /// 検査が 1 件以上あり、sanity と変異のほかの全ての検査が性質を証明したか。
    /// 契約・合成の検査は証明の記録を持たないので、あれば偽。
    pub(crate) fn is_fully_proved(&self) -> bool {
        self.is_fully_proved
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

    /// `property_id` の証明の主張のうち、証明した検査が無いものについて足す判定。全て裏づけられていれば空。
    pub(crate) fn unproved(&self, property_id: &str) -> Vec<String> {
        let mut claims = self
            .claims
            .iter()
            .filter(|c| {
                let ids = c.properties.as_ref();
                ids.is_some_and(|ids| ids.contains(property_id))
            })
            .peekable();
        if claims.peek().is_some() {
            return claims.flat_map(|c| c.gap.clone()).collect();
        }
        if self.selected.contains(property_id) && !self.proved.contains(property_id) {
            return vec![UNRUN.to_string()];
        }
        Vec::new()
    }

    /// `property_id` を自分の `inventory_property_ids` に持つ検査の、成功でない記録の判定。
    /// sanity と変異は性質を持たないので入らない（`反例` でも、性質に反する例ではない）。
    pub(crate) fn recorded_failures(&self, property_id: &str) -> Vec<String> {
        self.planned
            .iter()
            .filter(|c| {
                let ids = c.inventory_property_ids.as_ref();
                ids.is_some_and(|ids| ids.contains(property_id))
            })
            .filter_map(|c| self.verdict(&c.id))
            .filter(|v| *v != "成功")
            .map(String::from)
            .collect()
    }

    /// `property_id` に当たる検査が計画にあるか。無ければ、渡された `成功` に裏づけが無い。
    pub(crate) fn has_check_of(&self, property_id: &str) -> bool {
        self.checked.contains(property_id)
    }

    /// どの性質の証明か分からない主張があるか。
    pub(crate) fn has_unnamed_claim(&self) -> bool {
        self.claims.iter().any(|c| c.properties.is_none())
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

/// 主張するモデルの性質ごとに、証明した検査が無ければ足す判定を求める。
fn claims_of(
    models: &Models,
    evaluated: &[EvaluatedCheck],
    proving: &[&PlannedCheck],
    verdicts: &BTreeMap<String, String>,
) -> Vec<Claim> {
    let mut claims = Vec::new();
    for (key, properties) in &models.properties {
        let gap = if proving.iter().any(|c| c.property_key() == *key) {
            Vec::new()
        } else {
            let failed: Vec<String> = evaluated
                .iter()
                .map(|c| &c.item)
                .filter(|c| c.kind == "property" && c.property_key() == *key)
                .filter_map(|c| verdicts.get(&c.id).filter(|v| *v != "成功").cloned())
                .collect();
            if failed.is_empty() {
                vec![UNRUN.to_string()]
            } else {
                failed
            }
        };
        for p in properties.iter().filter(|p| p.claims_proof) {
            claims.push(Claim {
                properties: p.inventory_property_ids.clone(),
                gap: gap.clone(),
            });
        }
    }
    claims
}

/// 検査の有効な記録の判定。
/// 無界の証明を主張する性質の検査は、今の入力のものだけを有効とする。
/// 期待が種別に合わない z3 の検査と、入力がモデルの query 1 つでない z3 の性質の検査は、今の規則では流さないので、前の版が流した記録も有効としない。
/// 始められなかった記録は、成功に数えないのでそのまま読む。
fn recorded_verdict(
    state_dir: &Path,
    check: &EvaluatedCheck,
    models: &Models,
) -> Result<Option<String>, InputError> {
    let id = &check.item.id;
    let path = state_dir.join(contract_rel_path("checks", Some(id))?);
    let record = fs::read(path).ok().and_then(|bytes| parse_record(&bytes));
    let Some(record) = record.filter(|r| r["payload"]["check_id"] == **id) else {
        return Ok(None);
    };
    let must_be_current = models.checks_claim(&check.item)
        || check.item.expectation_defect().is_some()
        || models.query_input_defect(&check.item).is_some();
    if must_be_current && record["payload"]["end"]["started"] != false {
        return Ok(check.valid_verdict(state_dir));
    }
    Ok(record["payload"]["verdict"].as_str().map(String::from))
}

/// 検査の id から、その検査が確かめる性質を引く。
/// sanity と変異は値を持たないので、同じモデルの性質を確かめる `property` の検査の値を使う。
/// `planned` の先頭 `check_count` 件が計画の `checks[]`。
fn properties_by_check(
    planned: &[PlannedCheck],
    check_count: usize,
) -> BTreeMap<String, BTreeSet<String>> {
    let (checks, derived) = planned.split_at(check_count);
    let own = |c: &PlannedCheck| c.inventory_property_ids.clone().unwrap_or_default();
    let of_target = |check: &PlannedCheck| {
        checks
            .iter()
            .filter(|p| p.kind == "property" && p.target_id.is_some())
            .filter(|p| p.target_id == check.target_id)
            .flat_map(own)
            .collect()
    };
    let checks = checks.iter().map(|c| (c.id.clone(), own(c)));
    let derived = derived.iter().map(|c| (c.id.clone(), of_target(c)));
    checks.chain(derived).collect()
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
