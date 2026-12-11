//! #340: 性質ごとの検証手法の選定（`select-method`）。
//! 役が判断するのは性質の事実（種類・状態空間の大きさ・証明の素材・SMT で書けるか）だけで、
//! 手法・adapter・保証・理由コードは静的な表で決める。表の正本はこのファイル。docs/design/verification-split.md の「手法の選定」節は読み方の説明。

use crate::error::InputError;
use crate::request::is_valid_id;
use crate::schema;
use crate::types;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

pub const FORMALISM_SMT: &str = "smt-lib";
pub const FORMALISM_TLA: &str = "tla+";
pub const FORMALISM_LEAN: &str = "lean4";

pub const ADAPTER_Z3: &str = "z3";
pub const ADAPTER_TLC: &str = "tlc";
pub const ADAPTER_LEAN: &str = "lean";

const GUARANTEE_BOUNDED: &str = "範囲を限った検査";
const GUARANTEE_UNBOUNDED: &str = "無界の証明";

/// 手法（formalism）から、それを実行する adapter の id を引く。閉集合の外は `None`。
pub fn adapter_for_formalism(formalism: &str) -> Option<&'static str> {
    match formalism {
        FORMALISM_SMT => Some(ADAPTER_Z3),
        FORMALISM_TLA => Some(ADAPTER_TLC),
        FORMALISM_LEAN => Some(ADAPTER_LEAN),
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
}

/// 理由コードごとの手法・保証（表）。選べないコードは `None`。
pub fn method_of(reason_code: &str) -> Option<(&'static str, &'static str)> {
    match reason_code {
        "parametric-smt-lemma" | "certificate-smt" => Some((FORMALISM_SMT, GUARANTEE_UNBOUNDED)),
        "parametric-lean-induction" | "certificate-lean" => {
            Some((FORMALISM_LEAN, GUARANTEE_UNBOUNDED))
        }
        "bound-small-tlc" | "finite-tlc" => Some((FORMALISM_TLA, GUARANTEE_BOUNDED)),
        _ => None,
    }
}

/// 性質の事実から理由コードと助言を決める。
fn decide(p: &PropertyFacts) -> (&'static str, Vec<&'static str>) {
    if p.kind == "parametric_generality" {
        // 任意のパラメータで成り立つ: 定数の値だけを見る列挙では示せない
        return if p.smt_expressible {
            ("parametric-smt-lemma", vec![])
        } else {
            ("parametric-lean-induction", vec![])
        };
    }
    if p.certificate != "none" {
        let advice = match p.certificate.as_str() {
            "potential" => vec!["check-each-transition"],
            "interval_composition" => vec!["compose-interval-bounds"],
            _ => vec![],
        };
        let code = if p.smt_expressible {
            "certificate-smt"
        } else {
            "certificate-lean"
        };
        return (code, advice);
    }
    if p.kind == "quantity_bound" {
        // 素材なしの数量の上界: 小さい構成の検査だけ。最大値の探索は列挙でも二分探索でも行わない
        return if p.state_space == "small" {
            (
                "bound-small-tlc",
                vec!["use-continue", "no-bisection", "no-full-enumeration-max"],
            )
        } else {
            ("bound-needs-certificate", vec![])
        };
    }
    // safety・liveness
    if p.state_space == "unbounded" {
        return ("unbounded-needs-certificate", vec![]);
    }
    let advice = if p.state_space == "small" {
        vec![]
    } else {
        vec!["check-state-count-first"]
    };
    ("finite-tlc", advice)
}

/// 性質の事実から理由コードを返す（`check-plan` が計画に残した事実と選定を照らすのにも使う）。
pub fn reason_for(
    kind: &str,
    state_space: &str,
    certificate: &str,
    smt_expressible: bool,
) -> &'static str {
    decide(&PropertyFacts {
        id: String::new(),
        kind: kind.to_string(),
        state_space: state_space.to_string(),
        certificate: certificate.to_string(),
        smt_expressible,
    })
    .0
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
        let (reason_code, advice) = decide(p);
        let method = method_of(reason_code);
        selections.push(Selection {
            property_id: p.id.clone(),
            formalism: method.map(|m| m.0),
            adapter: method.and_then(|m| adapter_for_formalism(m.0)),
            guarantee: method.map(|m| m.1),
            reason_code,
            advice,
        });
    }
    types::output(&SelectMethodOutput { selections })
}
