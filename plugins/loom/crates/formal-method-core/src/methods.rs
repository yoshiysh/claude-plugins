//! #340: 性質ごとの検証手法の選定（`select-method`）。
//! 役が判断するのは性質の事実（種類・状態空間の大きさ・証明の素材・SMT で書けるか）だけで、
//! 手法・adapter・保証・理由コードは静的な表で決める。表の正本はこのファイル。docs/design/verification-split.md の「手法の選定」節は読み方の説明。

use crate::error::InputError;
use crate::obligations::claims_proof;
use crate::request::is_valid_id;
use crate::schema;
use crate::types;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

pub const FORMALISM_SMT: &str = "smt-lib";
pub const FORMALISM_TLA: &str = "tla+";
pub const FORMALISM_ALLOY: &str = "alloy";
pub const FORMALISM_ASP: &str = "asp";
pub const FORMALISM_LEAN: &str = "lean4";
pub const FORMALISM_ISABELLE: &str = "isabelle-hol";
pub const FORMALISM_VERUS: &str = "verus";
pub const FORMALISM_LEMMASCRIPT: &str = "lemmascript";

pub const ADAPTER_Z3: &str = "z3";
pub const ADAPTER_TLC: &str = "tlc";
pub const ADAPTER_ALLOY: &str = "alloy";
pub const ADAPTER_CLINGO: &str = "clingo";
pub const ADAPTER_LEAN: &str = "lean";
pub const ADAPTER_ISABELLE: &str = "isabelle";
pub const ADAPTER_VERUS: &str = "verus";
pub const ADAPTER_LEMMASCRIPT: &str = "lemmascript";

const ADVICE_STATE_COUNT: &str = "check-state-count-first";

const GUARANTEE_BOUNDED: &str = "範囲を限った検査";
const GUARANTEE_UNBOUNDED: &str = "無界の証明";

/// 手法（formalism）から、それを実行する adapter の id を引く。閉集合の外は `None`。
pub fn adapter_for_formalism(formalism: &str) -> Option<&'static str> {
    match formalism {
        FORMALISM_SMT => Some(ADAPTER_Z3),
        FORMALISM_TLA => Some(ADAPTER_TLC),
        FORMALISM_ALLOY => Some(ADAPTER_ALLOY),
        FORMALISM_ASP => Some(ADAPTER_CLINGO),
        FORMALISM_LEAN => Some(ADAPTER_LEAN),
        FORMALISM_ISABELLE => Some(ADAPTER_ISABELLE),
        FORMALISM_VERUS => Some(ADAPTER_VERUS),
        FORMALISM_LEMMASCRIPT => Some(ADAPTER_LEMMASCRIPT),
        _ => None,
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectMethodInput {
    properties: Vec<PropertyFacts>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PropertyFacts {
    id: String,
    kind: String,
    state_space: String,
    certificate: String,
    smt_expressible: bool,
    #[serde(default)]
    target_language: Option<String>,
}

#[derive(Debug, Serialize)]
struct SelectMethodOutput {
    selections: Vec<Selection>,
}

#[derive(Debug, Serialize)]
struct Selection {
    property_id: String,
    formalism: Option<&'static str>,
    adapter: Option<&'static str>,
    guarantee: Option<&'static str>,
    reason_code: &'static str,
    advice: Vec<&'static str>,
    /// 選ばなかった手法と理由（黙って切り替えない記録）。選べたとき、`tla+` が候補だったのに `smt-lib` を選んだ場合などに入る。
    not_chosen: Vec<NotChosen>,
}

#[derive(Debug, Serialize)]
struct NotChosen {
    formalism: &'static str,
    reason_code: &'static str,
}

/// 理由コードごとの手法・保証（表）。選べないコードは `None`。
pub fn method_of(reason_code: &str) -> Option<(&'static str, &'static str)> {
    match reason_code {
        "parametric-smt-lemma" | "certificate-smt" => Some((FORMALISM_SMT, GUARANTEE_UNBOUNDED)),
        "parametric-lean-induction" | "certificate-lean" => {
            Some((FORMALISM_LEAN, GUARANTEE_UNBOUNDED))
        }
        "inductive-isabelle" => Some((FORMALISM_ISABELLE, GUARANTEE_UNBOUNDED)),
        "bound-small-tlc" | "finite-tlc" => Some((FORMALISM_TLA, GUARANTEE_BOUNDED)),
        "relational-alloy" => Some((FORMALISM_ALLOY, GUARANTEE_BOUNDED)),
        "rules-clingo" => Some((FORMALISM_ASP, GUARANTEE_BOUNDED)),
        "bound-small-smt" | "finite-smt" => Some((FORMALISM_SMT, GUARANTEE_BOUNDED)),
        "code-verus" => Some((FORMALISM_VERUS, GUARANTEE_UNBOUNDED)),
        "code-lemmascript" => Some((FORMALISM_LEMMASCRIPT, GUARANTEE_UNBOUNDED)),
        _ => None,
    }
}

/// 性質の事実から理由コードと助言を決める。
fn decide(p: &PropertyFacts) -> (&'static str, Vec<&'static str>) {
    // 実コード直接検証（PDD Kit 取り込み、#572）: 対応言語に応じて検証器を固定する
    if p.kind == "code_contract" {
        return match p.target_language.as_deref() {
            Some("rust") => ("code-verus", vec![]),
            Some("typescript") => ("code-lemmascript", vec![]),
            _ => ("unsupported-code-language", vec![]),
        };
    }
    // SMT ソルバは帰納を自分で行わない
    if p.kind == "inductive_property" {
        return ("inductive-isabelle", vec![]);
    }
    if p.certificate != "none" {
        let advice = match p.certificate.as_str() {
            "potential" => vec!["check-each-transition"],
            "interval_composition" => vec!["compose-interval-bounds"],
            _ => vec![],
        };
        // z3 の query が素材による証明になっているかは、義務を機械で作れるポテンシャルの上界でしか照らせない
        let has_obligations =
            p.kind == "quantity_bound" && p.certificate == "potential" && p.smt_expressible;
        let code = if has_obligations {
            "certificate-smt"
        } else {
            "certificate-lean"
        };
        return (code, advice);
    }
    if p.kind == "parametric_generality" {
        // 任意のパラメータで成り立つ: 定数の値だけを見る列挙では示せない
        return if p.smt_expressible {
            ("parametric-smt-lemma", vec![])
        } else {
            ("parametric-lean-induction", vec![])
        };
    }
    if p.kind == "quantity_bound" {
        // 素材なしの数量の上界: 小さい構成の検査だけ。最大値の探索は列挙でも二分探索でも行わない
        return if p.state_space == "small" {
            let code = if p.smt_expressible {
                "bound-small-smt"
            } else {
                "bound-small-tlc"
            };
            (code, vec!["no-bisection", "no-full-enumeration-max"])
        } else {
            ("bound-needs-certificate", vec![])
        };
    }
    // safety・liveness・relational_structure・rule_derivation
    if p.state_space == "unbounded" {
        return ("unbounded-needs-certificate", vec![]);
    }
    if p.kind == "relational_structure" {
        return ("relational-alloy", vec![]);
    }
    if p.kind == "rule_derivation" {
        return ("rules-clingo", vec![]);
    }
    let advice = if p.state_space == "small" {
        vec![]
    } else {
        vec![ADVICE_STATE_COUNT]
    };
    // SMT で書ける安全性は z3（有限の展開）で範囲を限って検査する。TLC が無い環境でも止まらず、fm-model が作れるモデルと一致する。
    // 活性と、SMT で書けない安全性だけが TLC に行く。
    if p.kind == "safety" && p.smt_expressible {
        return ("finite-smt", advice);
    }
    ("finite-tlc", advice)
}

/// 選ばなかった手法。帰納的性質は `lean4` でも書ける。関係の構造は、TLC では構造を 1 つずつ列挙し、z3 では推移閉包を手で展開するので `alloy` を選ぶ。事実と規則からの導出は、TLC では状態の変化に、z3 では事実に無いものを偽とする式に書き直すので `asp` を選ぶ。SMT で書ける性質は、状態機械の網羅（`tla+`）も候補だが、検証器が z3 だけの環境で止まらないよう `smt-lib` を選ぶ。
fn not_chosen_for(code: &str) -> Vec<NotChosen> {
    let neither_tla_nor_smt = |reason_code| {
        [FORMALISM_TLA, FORMALISM_SMT]
            .map(|formalism| NotChosen {
                formalism,
                reason_code,
            })
            .into()
    };
    match code {
        "finite-smt" | "bound-small-smt" => vec![NotChosen {
            formalism: FORMALISM_TLA,
            reason_code: "smt-expressible-prefers-smt",
        }],
        "relational-alloy" => neither_tla_nor_smt("relational-prefers-alloy"),
        "rules-clingo" => neither_tla_nor_smt("rules-prefer-clingo"),
        "inductive-isabelle" => vec![NotChosen {
            formalism: FORMALISM_LEAN,
            reason_code: "inductive-prefers-isabelle",
        }],
        _ => vec![],
    }
}

fn decide_facts(
    kind: &str,
    state_space: &str,
    certificate: &str,
    smt_expressible: bool,
    target_language: Option<&str>,
) -> (&'static str, Vec<&'static str>) {
    decide(&PropertyFacts {
        id: String::new(),
        kind: kind.to_string(),
        state_space: state_space.to_string(),
        certificate: certificate.to_string(),
        smt_expressible,
        target_language: target_language.map(String::from),
    })
}

/// 性質の事実から理由コードを返す（`check-plan`・`check-verifiability` が記録した事実と選定を照らすのにも使う）。
pub fn reason_for(
    kind: &str,
    state_space: &str,
    certificate: &str,
    smt_expressible: bool,
    target_language: Option<&str>,
) -> &'static str {
    decide_facts(
        kind,
        state_space,
        certificate,
        smt_expressible,
        target_language,
    )
    .0
}

/// 性質の事実に、先に状態数を確かめる助言が付くか。
pub(crate) fn advises_state_count(
    kind: &str,
    state_space: &str,
    certificate: &str,
    smt_expressible: bool,
) -> bool {
    decide_facts(kind, state_space, certificate, smt_expressible, None)
        .1
        .contains(&ADVICE_STATE_COUNT)
}

/// 性質に残した事実（`facts`）から理由コードを引く。事実が揃っていなければ `None`。
pub fn reason_of_facts(facts: &Value) -> Option<&'static str> {
    let get = |k: &str| facts[k].as_str().unwrap_or("");
    let smt_expressible = facts["smt_expressible"].as_bool()?;
    let target_language = facts["target_language"].as_str();
    Some(
        decide_facts(
            get("kind"),
            get("state_space"),
            get("certificate"),
            smt_expressible,
            target_language,
        )
        .0,
    )
}

/// 無界の証明でしか示せない種類の性質か。
/// 手法や `smt_expressible` でなく種類で見る。書き換えて照合を逃れさせないため。
pub fn is_unbounded_kind(facts: &Value) -> bool {
    matches!(
        facts["kind"].as_str(),
        Some("parametric_generality" | "inductive_property" | "code_contract")
    )
}

/// 計画の `selection` の 1 件が、無界の証明を主張するか。
/// どれか 1 つの欄だけを書き換えても主張が消えないよう、素材・種類・理由コード・保証のどれからも読む。
pub fn selection_claims_proof(selection: &Value) -> bool {
    let chosen = &selection["chosen"];
    let guarantee_of_code = chosen["reason_code"].as_str().and_then(method_of);
    claims_proof(selection)
        || guarantee_of_code.is_some_and(|m| m.1 == GUARANTEE_UNBOUNDED)
        || chosen["guarantee"] == GUARANTEE_UNBOUNDED
}

pub fn run_select_method(input: Value) -> Result<Value, InputError> {
    let input: SelectMethodInput = types::parse(input)?;
    let mut seen = BTreeSet::new();
    let mut selections = Vec::with_capacity(input.properties.len());
    for p in &input.properties {
        if !is_valid_id(&p.id) {
            return Err(InputError::new(format!("{} が有効な Id でない", p.id)));
        }
        if !seen.insert(p.id.as_str()) {
            return Err(InputError::new(format!(
                "性質の id が重複している: {}",
                p.id
            )));
        }
        schema::check_enum("PropertyKind", &p.kind)?;
        schema::check_enum("StateSpaceSize", &p.state_space)?;
        schema::check_enum("Certificate", &p.certificate)?;
        if p.target_language.as_deref().is_some_and(str::is_empty) {
            return Err(InputError::new("target_language が空"));
        }
        let (reason_code, advice) = decide(p);
        let method = method_of(reason_code);
        selections.push(Selection {
            property_id: p.id.clone(),
            formalism: method.map(|m| m.0),
            adapter: method.and_then(|m| adapter_for_formalism(m.0)),
            guarantee: method.map(|m| m.1),
            reason_code,
            advice,
            not_chosen: not_chosen_for(reason_code),
        });
    }
    types::output(&SelectMethodOutput { selections })
}
