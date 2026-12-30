//! 検証を妨げる構造の診断（#409）。`out/inventory.json` の `verifiability` を照らし、直すまで検証しない性質と、
//! 前の run から抜けた性質を求める。規則の説明は docs/design/verification-split.md の「事前診断」。

use crate::checks_common::defect;
use crate::contract::{contract_def_name, contract_rel_path, validate_against_def};
use crate::error::InputError;
use crate::methods::{method_of, reason_for};
use crate::request::parse_span;
use crate::run_checks::{EvaluatedCheck, MODEL_CHECK_KINDS, Models, read_json_file};
use crate::schema;
use crate::types::{self, SourceRef};
use crate::verdict::PropertyFacts;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

const BLOCKED: &str = "blocked";
const DROPPED: &str = "dropped";
const OMITTED: &str = "omitted";
const HANDLED: &str = "handled";
const BOUND_MISSING: &str = "state_space_bound_missing";

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Gap {
    code: String,
    layer: String,
    source: SourceRef,
    detail: String,
    improvement: String,
    handling: Handling,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    facts: Option<MethodFacts>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct Handling {
    kind: String,
    reason: String,
}

/// 手法の表（`methods.rs`）に当てる事実。
#[derive(Debug, Clone, Deserialize, Serialize)]
struct MethodFacts {
    kind: String,
    state_space: String,
    certificate: String,
    smt_expressible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_language: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Entry {
    property_id: String,
    gaps: Vec<Gap>,
}

#[derive(Debug, Deserialize)]
struct Property {
    id: String,
    formalizable: bool,
}

/// `out/inventory.json` の payload から読む欄。
#[derive(Debug, Deserialize)]
pub(crate) struct Inventory {
    properties: Vec<Property>,
    verifiability: Vec<Entry>,
}

/// `$defs/PreviousRun`。
#[derive(Debug, Deserialize, Serialize)]
struct PreviousRun {
    state_dir: String,
    run_id: String,
    properties: Vec<PreviousProperty>,
}

#[derive(Debug, Deserialize, Serialize)]
struct PreviousProperty {
    id: String,
    #[serde(flatten)]
    state: PreviousState,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct PreviousState {
    formalizable: bool,
    blocked: bool,
}

/// `$defs/PropertyDiagnosis`。
#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct PropertyDiagnosis {
    property_id: String,
    status: String,
    gaps: Vec<Gap>,
    previous: Option<PreviousState>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckVerifiabilityInput {
    state_dir: String,
}

impl Inventory {
    fn load(state_dir: &Path) -> Result<Self, InputError> {
        types::parse(load_contract(state_dir, "inventory")?.0["payload"].take())
    }

    fn contains(&self, id: &str) -> bool {
        self.properties.iter().any(|p| p.id == id)
    }

    fn gaps(&self, id: &str) -> impl Iterator<Item = &Gap> {
        let entries = self
            .verifiability
            .iter()
            .filter(move |e| e.property_id == id);
        entries.flat_map(|e| &e.gaps)
    }

    fn is_diagnosed(&self, id: &str) -> bool {
        self.verifiability.iter().any(|e| e.property_id == id)
    }

    fn is_blocked(&self, id: &str) -> bool {
        self.gaps(id).any(|g| g.handling.kind == BLOCKED)
    }
}

/// 契約スキーマに合う契約と、そのファイルの指紋。
pub(crate) fn load_contract(state_dir: &Path, space: &str) -> Result<(Value, String), InputError> {
    let rel = contract_rel_path(space, None)?;
    let (contract, digest) = read_json_file(&state_dir.join(&rel), &rel)?;
    let problems = validate_against_def(&contract_def_name(space), &contract);
    if problems.is_empty() {
        return Ok((contract, digest));
    }
    Err(InputError::new(format!(
        "{rel} が契約スキーマに合わない: {}",
        problems.join("; ")
    )))
}

/// 契約が固定した前の run の性質。`previous_state_dir` を渡さなかった run では空。
fn previous_properties(manifest: &Value) -> Result<Vec<PreviousProperty>, InputError> {
    match manifest["payload"].get("previous") {
        Some(p) => Ok(types::parse::<PreviousRun>(p.clone())?.properties),
        None => Ok(Vec::new()),
    }
}

/// `check-verifiability` サブコマンド。
pub(crate) fn run_check_verifiability(input: Value) -> Result<Value, InputError> {
    let input: CheckVerifiabilityInput = types::parse(input)?;
    let state_dir = Path::new(&input.state_dir);
    let (manifest, _) = load_contract(state_dir, "manifest")?;
    let inventory = Inventory::load(state_dir)?;
    let previous = previous_properties(&manifest)?;
    let defects = defects(&inventory, &manifest);
    let (blocked, others): (Vec<&Property>, Vec<&Property>) = inventory
        .properties
        .iter()
        .partition(|p| inventory.is_blocked(&p.id));
    let proceed = others.iter().filter(|p| p.formalizable);
    Ok(json!({
        "ok": defects.is_empty(),
        "defects": defects,
        "proceed": proceed.map(|p| &p.id).collect::<Vec<_>>(),
        "blocked": blocked.iter().map(|p| &p.id).collect::<Vec<_>>(),
        "properties": diagnose(&inventory, &previous, &BTreeSet::new()),
    }))
}

pub(crate) fn defects(inventory: &Inventory, manifest: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut report = |kind: &str, key: String, id: &str, text: String| {
        let key = format!("verifiability-{key}");
        out.push(defect(kind, key, text, None, Some(id)));
    };
    let mut seen = BTreeSet::new();
    for entry in &inventory.verifiability {
        let id = entry.property_id.as_str();
        if !inventory.contains(id) {
            let text = format!("診断の性質 {id} が inventory に無い");
            report("reference", format!("unknown:{id}"), id, text);
        }
        if !seen.insert(id) {
            let text = format!("性質 {id} の診断が重複している");
            report("other", format!("dup:{id}"), id, text);
        }
        for gap in &entry.gaps {
            let SourceRef {
                target_id,
                file,
                span,
            } = &gap.source;
            if !source_exists(manifest, &gap.source) {
                let text = format!("{file}:{span} が manifest の対象 {target_id} の行に無い");
                report("reference", format!("source:{id}:{}", gap.code), id, text);
            }
            if let Some((rule, why)) = facts_problem(gap) {
                let text = format!("性質 {id} の {}: {why}", gap.code);
                report("other", format!("{rule}:{id}"), id, text);
            }
        }
    }
    for Property { id, formalizable } in &inventory.properties {
        if *formalizable && !seen.contains(id.as_str()) {
            let text = format!("性質 {id} の診断が無い（妨げが無ければ gaps を空にする）");
            report("other", format!("missing:{id}"), id, text);
        }
    }
    out
}

pub(crate) fn source_exists(manifest: &Value, source: &SourceRef) -> bool {
    fn named<'a>(items: &'a Value, key: &str, name: &str) -> Option<&'a Value> {
        items.as_array()?.iter().find(|i| i[key] == name)
    }
    let lines = named(&manifest["payload"]["targets"], "id", &source.target_id)
        .and_then(|target| named(&target["files"], "path", &source.file))
        .and_then(|file| file["lines"].as_u64());
    let last = parse_span(&source.span).map(|(_, to)| to as u64);
    last.zip(lines).is_some_and(|(last, lines)| last <= lines)
}

/// 事実の有無か、手法の表と扱いの食い違い。欠陥の規則の名前と理由を返す。
fn facts_problem(gap: &Gap) -> Option<(&'static str, String)> {
    let needs_facts = gap.code == BOUND_MISSING;
    let Some(facts) = &gap.facts else {
        return needs_facts.then(|| ("facts", "facts が無い".to_string()));
    };
    if !needs_facts {
        return Some(("facts", format!("facts は {BOUND_MISSING} だけが持つ")));
    }
    let reason = reason_for(
        &facts.kind,
        &facts.state_space,
        &facts.certificate,
        facts.smt_expressible,
        facts.target_language.as_deref(),
    );
    match (method_of(reason), gap.handling.kind.as_str()) {
        (Some((formalism, _)), BLOCKED) => Some((
            "has-method",
            format!("表が {formalism}（{reason}）を選べるので {BLOCKED} にしない"),
        )),
        (None, "method") => Some((
            "no-method",
            format!("表に選べる手法が無い（{reason}）ので method では扱えない"),
        )),
        _ => None,
    }
}

/// 性質の扱い（inventory の順、その後に抜けた性質）。`handled` で、gap も前の run との差も無い性質は載せない。
fn diagnose(
    inventory: &Inventory,
    previous: &[PreviousProperty],
    omitted: &BTreeSet<&str>,
) -> Vec<PropertyDiagnosis> {
    let mut out = Vec::new();
    for Property { id, formalizable } in &inventory.properties {
        let before = previous.iter().find(|q| q.id == *id).map(|q| &q.state);
        let blocked = inventory.is_blocked(id);
        let status = if before.is_some_and(|b| b.formalizable && !formalizable) {
            DROPPED
        } else if blocked {
            BLOCKED
        } else if omitted.contains(id.as_str()) {
            OMITTED
        } else {
            HANDLED
        };
        let gaps: Vec<Gap> = inventory.gaps(id).cloned().collect();
        let changed =
            before.is_some_and(|b| b.blocked != blocked || b.formalizable != *formalizable);
        if status != HANDLED || !gaps.is_empty() || changed {
            out.push(PropertyDiagnosis {
                property_id: id.clone(),
                status: status.to_string(),
                gaps,
                previous: before.cloned(),
            });
        }
    }
    let gone = previous.iter().filter(|q| !inventory.contains(&q.id));
    out.extend(gone.map(|q| PropertyDiagnosis {
        property_id: q.id.clone(),
        status: DROPPED.to_string(),
        gaps: Vec::new(),
        previous: Some(q.state.clone()),
    }));
    out
}

/// `intake` が manifest に固定する前の run（`$defs/PreviousRun`）。
/// 前の run が引き継いでいた性質も足し、抜けたまま止まった run を挟んでも消えないようにする。
pub(crate) fn previous_run(previous_dir: &Path, state_dir: &Path) -> Result<Value, InputError> {
    let real = fs::canonicalize(previous_dir)
        .map_err(|e| InputError::new(format!("previous_state_dir を読めない: {e}")))?;
    if fs::canonicalize(state_dir).is_ok_and(|own| own == real) {
        return Err(InputError::new(
            "previous_state_dir が今の state_dir と同じ。直した後の run は新しい state_dir で始める",
        ));
    }
    let (manifest, _) = load_contract(&real, "manifest")?;
    let inventory = Inventory::load(&real)?;
    let mut inherited = previous_properties(&manifest)?;
    let mut properties = Vec::new();
    for Property { id, formalizable } in &inventory.properties {
        let before = inherited.iter().position(|q| q.id == *id);
        let before = before.map(|i| inherited.remove(i).state);
        properties.push(PreviousProperty {
            id: id.clone(),
            state: PreviousState {
                formalizable: *formalizable || before.is_some_and(|b| b.formalizable),
                blocked: inventory.is_blocked(id),
            },
        });
    }
    properties.append(&mut inherited);
    types::output(&PreviousRun {
        state_dir: real.to_string_lossy().into_owned(),
        run_id: manifest["meta"]["run_id"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        properties,
    })
}

/// `run-checks` の関門。診断に欠陥があるか、計画の検査（sanity と変異を含む）に、直すまで検証しない性質・
/// 診断していない性質・どの性質のものか引けない検査があれば拒む。inventory が無い単独の実行では照らさない。
pub(crate) fn require_verifiable_plan(
    state_dir: &Path,
    checks: &[EvaluatedCheck],
    models: &Models,
) -> Result<(), InputError> {
    let path = state_dir.join(contract_rel_path("inventory", None)?);
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(());
    }
    let inventory = Inventory::load(state_dir)?;
    let (manifest, _) = load_contract(state_dir, "manifest")?;
    let defects = defects(&inventory, &manifest);
    let mut checked = BTreeSet::new();
    let mut named_targets = BTreeSet::new();
    let mut unresolved = Vec::new();
    for EvaluatedCheck { item, .. } in checks {
        let ids = models.mentioned_properties(item);
        if ids.is_empty() {
            unresolved.push(item);
        } else {
            named_targets.insert(&item.target_id);
        }
        checked.extend(ids);
    }
    // モデルの性質は値を省けるので、sanity と変異は、同じ対象の検査が性質を名指ししていれば足りる
    let unnamed: Vec<&str> = unresolved
        .iter()
        .filter(|item| {
            MODEL_CHECK_KINDS.contains(&item.kind.as_str())
                || !named_targets.contains(&item.target_id)
        })
        .map(|item| item.id.as_str())
        .collect();
    let named = |matches: &dyn Fn(&str) -> bool| -> String {
        let ids: Vec<&str> = checked.iter().copied().filter(|id| matches(id)).collect();
        ids.join(", ")
    };
    let blocked = named(&|id| inventory.is_blocked(id));
    let undiagnosed = named(&|id| !inventory.contains(id) || !inventory.is_diagnosed(id));
    let mut reasons = Vec::new();
    if !defects.is_empty() {
        let texts: Vec<&str> = defects.iter().filter_map(|d| d["text"].as_str()).collect();
        reasons.push(format!(
            "診断に欠陥がある: {}。fm-extract で直し、check-verifiability を流す",
            texts.join("; ")
        ));
    }
    if !blocked.is_empty() {
        reasons.push(format!(
            "診断が {BLOCKED} の性質を計画が検査する: {blocked}。段 4 で plan-skeleton の excluded_property_ids と check-plan の blocked に入れて計画を作り直す"
        ));
    }
    if !undiagnosed.is_empty() {
        reasons.push(format!(
            "inventory か verifiability に無い性質を計画が検査する: {undiagnosed}。fm-extract で診断し直し、check-verifiability を流す"
        ));
    }
    if !unnamed.is_empty() {
        reasons.push(format!(
            "どの inventory の性質のものか計画とモデルから引けない検査がある: {}。段 4 で check-plan を流して計画を直す",
            unnamed.join(", ")
        ));
    }
    if reasons.is_empty() {
        return Ok(());
    }
    Err(InputError::new(reasons.join("。")))
}

/// `aggregate` が使う診断と、inventory が形式化できるとした性質。
pub(crate) struct AggregateDiagnosis {
    pub(crate) listed: Vec<PropertyDiagnosis>,
    formalizable: BTreeSet<String>,
    /// 診断に `check-verifiability` の欠陥がある。箇所や扱いが事実でないので、完了の根拠にしない。
    pub(crate) has_defects: bool,
}

/// `aggregate` に渡された性質 `given` を診断と照らす。inventory か manifest を照らせなければ `None`。
pub(crate) fn diagnose_for_aggregate(
    state_dir: &Path,
    given: &BTreeSet<String>,
) -> Option<AggregateDiagnosis> {
    let inventory = Inventory::load(state_dir).ok()?;
    let (manifest, _) = load_contract(state_dir, "manifest").ok()?;
    let has_defects = !defects(&inventory, &manifest).is_empty();
    let previous = previous_properties(&manifest).ok()?;
    let mapping = load_contract(state_dir, "mapping").ok();
    // 前の run で形式化した性質まで範囲の外として除くと、直す代わりに外した性質が完了に見える
    let formalized_before = |id: &str| previous.iter().any(|q| q.id == id && q.state.formalizable);
    let excluded = |id: &str| mapping.as_ref().is_some_and(|(m, _)| is_excluded(m, id));
    let ids = inventory.properties.iter().map(|p| p.id.as_str());
    let omitted = ids
        .filter(|id| !given.contains(*id))
        .filter(|id| formalized_before(id) || !excluded(id))
        .collect();
    let listed = diagnose(&inventory, &previous, &omitted);
    let formalizable = inventory.properties.into_iter().filter(|p| p.formalizable);
    Some(AggregateDiagnosis {
        listed,
        formalizable: formalizable.map(|p| p.id).collect(),
        has_defects,
    })
}

/// 対応表が、性質の全ての行を範囲の外としたか。
fn is_excluded(mapping: &Value, id: &str) -> bool {
    let rows = mapping["payload"]["rows"].as_array().into_iter().flatten();
    let mut relations = rows
        .filter(|r| r["property_id"] == id)
        .map(|r| r["relation"].as_str().unwrap_or_default())
        .peekable();
    relations.peek().is_some()
        && relations.all(|r| schema::check_enum("ExcludedMappingRelation", r).is_ok())
}

/// 直すまで検証しない性質と、抜けた性質と、inventory では形式化できるのに入力が形式化しないとした性質の事実を、
/// 成功にならない値へ変える。成功でない検査の判定は残る。
pub(crate) fn withhold_success(
    diagnosed: Option<&AggregateDiagnosis>,
    id: &str,
    facts: &mut PropertyFacts,
) {
    let Some(AggregateDiagnosis {
        listed,
        formalizable,
        ..
    }) = diagnosed
    else {
        return;
    };
    let given_up = !facts.formalizable && formalizable.contains(id);
    if given_up
        || listed
            .iter()
            .any(|d| d.property_id == id && d.status != HANDLED)
    {
        facts.meaning_confirmed = false;
        facts.alternative_confirmed = false;
    }
}

/// 成功に数えない性質のうち、`aggregate` に渡されなかったもの。
pub(crate) fn absent_from<'a>(
    diagnosed: Option<&'a AggregateDiagnosis>,
    given: &'a BTreeSet<String>,
) -> impl Iterator<Item = &'a str> {
    let listed = diagnosed.into_iter().flat_map(|d| &d.listed);
    listed
        .filter(|d| d.status != HANDLED && !given.contains(&d.property_id))
        .map(|d| d.property_id.as_str())
}

/// `render` の節。診断が無いか空なら行を出さない。
pub(crate) fn render_section(result: &Value) -> Result<Vec<String>, InputError> {
    let listed: Option<Vec<PropertyDiagnosis>> = types::parse(result["verifiability"].clone())?;
    let listed = listed.unwrap_or_default();
    if listed.is_empty() {
        return Ok(Vec::new());
    }
    let mut lines = vec![
        String::new(),
        "## 検証を妨げる構造".to_string(),
        String::new(),
    ];
    for d in &listed {
        lines.push(format!("- {}: {}", d.property_id, d.status));
        for g in &d.gaps {
            let (s, h) = (&g.source, &g.handling);
            lines.push(format!(
                "  - {}（{}、{}:{}）: {}",
                g.code, g.layer, s.file, s.span, g.detail
            ));
            lines.push(format!("    - 改善案: {}", g.improvement));
            lines.push(format!("    - 扱い: {}（{}）", h.kind, h.reason));
        }
    }
    Ok(lines)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_excluded_relations_are_mapping_relations() {
        let excluded = schema::enum_values("ExcludedMappingRelation").unwrap();
        for value in excluded {
            assert!(schema::check_enum("MappingRelation", value).is_ok());
        }
    }
}
