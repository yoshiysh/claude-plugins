//! #340: `select-method`。性質の事実（種類・状態空間の大きさ・証明の素材）から手法・adapter・保証・理由コードを静的な表で決める。
//! 期待は実装の表を写さず、手法選びの知見（性質の種類ごとに向く手法）から独立に書く。
mod common;

use common::{assert_conforms, assert_deterministic, assert_input_error_value, call};
use serde_json::{Value, json};

const SUB: &str = "select-method";
const KINDS: [&str; 7] = [
    "safety",
    "liveness",
    "quantity_bound",
    "parametric_generality",
    "inductive_property",
    "relational_structure",
    "rule_derivation",
];
const SIZES: [&str; 4] = ["small", "large", "unbounded", "unknown"];
const CERTS: [&str; 5] = [
    "none",
    "inductive_invariant",
    "ranking",
    "potential",
    "interval_composition",
];

fn prop(id: &str, kind: &str, size: &str, cert: &str, smt: bool) -> Value {
    json!({ "id": id, "kind": kind, "state_space": size, "certificate": cert, "smt_expressible": smt })
}

fn pick(kind: &str, size: &str, cert: &str, smt: bool) -> Value {
    let out = call(
        SUB,
        &json!({ "properties": [prop("p", kind, size, cert, smt)] }),
    );
    assert_conforms(&out, "SelectMethodOutput");
    out["selections"][0].clone()
}

#[test]
fn state_machine_safety_and_liveness_go_to_tlc_when_finite() {
    // I1〜I8 のような状態機械の網羅: 状態の列挙（TLC）。有限化した範囲の検査にとどまる
    for kind in ["safety", "liveness"] {
        let s = pick(kind, "small", "none", false);
        assert_eq!(s["formalism"], json!("tla+"), "{kind}");
        assert_eq!(s["adapter"], json!("tlc"));
        assert_eq!(s["guarantee"], json!("範囲を限った検査"));
        assert_eq!(s["reason_code"], json!("finite-tlc"));
    }
    // 大きい・不明でも列挙できる見込みはあるので TLC。ただし状態数を先に見積もる助言を付ける
    for size in ["large", "unknown"] {
        let s = pick("safety", size, "none", false);
        assert_eq!(s["adapter"], json!("tlc"), "{size}");
        assert!(
            s["advice"]
                .as_array()
                .unwrap()
                .contains(&json!("check-state-count-first"))
        );
    }
}

/// #383: SMT で書ける安全性・数量の上界は z3（TLC が無い環境でも止まらない）。`tla+` を選ばなかったことは `not_chosen` に残る。
#[test]
fn smt_expressible_safety_and_small_bounds_go_to_z3_and_record_the_unchosen_method() {
    for (kind, size, code) in [
        ("safety", "small", "finite-smt"),
        ("safety", "large", "finite-smt"),
        ("quantity_bound", "small", "bound-small-smt"),
    ] {
        let s = pick(kind, size, "none", true);
        assert_eq!(s["formalism"], json!("smt-lib"), "{kind} {size}");
        assert_eq!(s["adapter"], json!("z3"));
        assert_eq!(s["guarantee"], json!("範囲を限った検査"));
        assert_eq!(s["reason_code"], json!(code));
        assert_eq!(
            s["not_chosen"],
            json!([{ "formalism": "tla+", "reason_code": "smt-expressible-prefers-smt" }])
        );
    }
    // 活性は SMT で書けるとされても TLC（時相の性質は状態の列挙で見る）
    let s = pick("liveness", "small", "none", true);
    assert_eq!(s["adapter"], json!("tlc"));
    assert_eq!(s["not_chosen"], json!([]));
    // TLC が要る性質は not_chosen が空
    let s = pick("safety", "small", "none", false);
    assert_eq!(s["not_chosen"], json!([]));
}

#[test]
fn quantity_bound_without_certificate_never_searches_the_maximum_by_enumeration() {
    // 数量の上界で素材が無いとき: 小さい構成だけ TLC。最大値の二分探索・全列挙での最大値探しは助言で禁じる
    let s = pick("quantity_bound", "small", "none", false);
    assert_eq!(s["adapter"], json!("tlc"));
    assert_eq!(s["reason_code"], json!("bound-small-tlc"));
    let advice: Vec<&str> = s["advice"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    for a in ["no-bisection", "no-full-enumeration-max"] {
        assert!(advice.contains(&a), "{a} が無い: {advice:?}");
    }
    // 大きい・有限化できない・不明は、素材が要る。選べないときは null（未実行の理由）
    for size in ["large", "unbounded", "unknown"] {
        let s = pick("quantity_bound", size, "none", false);
        assert_eq!(s["formalism"], Value::Null, "{size}");
        assert_eq!(s["adapter"], Value::Null);
        assert_eq!(s["guarantee"], Value::Null);
        assert_eq!(s["reason_code"], json!("bound-needs-certificate"));
    }
}

/// #477: 義務を機械で作れるのはポテンシャルの上界だけ。それ以外の素材は、SMT で書けても Lean の定理にする。
#[test]
fn only_a_potential_bound_is_proved_by_z3_and_other_certificates_go_to_lean() {
    for (kind, cert, smt, code, advice) in [
        (
            "quantity_bound",
            "potential",
            true,
            "certificate-smt",
            Some("check-each-transition"),
        ),
        (
            "quantity_bound",
            "potential",
            false,
            "certificate-lean",
            Some("check-each-transition"),
        ),
        (
            "quantity_bound",
            "interval_composition",
            true,
            "certificate-lean",
            Some("compose-interval-bounds"),
        ),
        (
            "quantity_bound",
            "interval_composition",
            false,
            "certificate-lean",
            Some("compose-interval-bounds"),
        ),
        (
            "quantity_bound",
            "inductive_invariant",
            true,
            "certificate-lean",
            None,
        ),
        // 上界でない性質のポテンシャル
        (
            "safety",
            "potential",
            true,
            "certificate-lean",
            Some("check-each-transition"),
        ),
        (
            "safety",
            "inductive_invariant",
            true,
            "certificate-lean",
            None,
        ),
        ("liveness", "ranking", true, "certificate-lean", None),
        ("liveness", "ranking", false, "certificate-lean", None),
    ] {
        let (formalism, adapter) = if code == "certificate-smt" {
            ("smt-lib", "z3")
        } else {
            ("lean4", "lean")
        };
        for size in SIZES {
            let s = pick(kind, size, cert, smt);
            let label = format!("{kind} {cert} {size} {smt}");
            assert_eq!(s["reason_code"], json!(code), "{label}");
            assert_eq!(s["formalism"], json!(formalism), "{label}");
            assert_eq!(s["adapter"], json!(adapter), "{label}");
            assert_eq!(s["guarantee"], json!("無界の証明"), "{label}");
            assert_eq!(s["advice"], json!(Vec::from_iter(advice)), "{label}");
        }
    }
}

#[test]
fn parametric_generality_is_a_proof_not_a_bounded_check() {
    // 任意の R・C で成り立つ: TLC は cfg の定数の値しか見ない。SMT の補題で書けなければ Lean
    let s = pick("parametric_generality", "small", "none", true);
    assert_eq!(s["adapter"], json!("z3"));
    assert_eq!(s["reason_code"], json!("parametric-smt-lemma"));
    let s = pick("parametric_generality", "small", "none", false);
    assert_eq!(s["adapter"], json!("lean"));
    assert_eq!(s["formalism"], json!("lean4"));
    assert_eq!(s["reason_code"], json!("parametric-lean-induction"));
    assert_eq!(s["guarantee"], json!("無界の証明"));
}

/// #477: 種類を変えるだけで、素材のある性質が、素材から作る義務と照らさない補題（parametric-smt-lemma）に届かない。
#[test]
fn parametric_generality_with_a_certificate_goes_to_lean() {
    for cert in &CERTS[1..] {
        for smt in [false, true] {
            let s = pick("parametric_generality", "unbounded", cert, smt);
            assert_eq!(s["reason_code"], json!("certificate-lean"), "{cert} {smt}");
            assert_eq!(s["adapter"], json!("lean"), "{cert} {smt}");
        }
    }
}

/// #431: 帰納的に定義した集合・データの性質は Isabelle/HOL。z3 は帰納をしない。
/// #477: 帰納的不変条件などの義務は機械で作れないので、素材があって SMT で書けても z3 に流さない。
#[test]
fn inductive_properties_always_go_to_isabelle() {
    for size in SIZES {
        for cert in CERTS {
            for smt in [false, true] {
                let s = pick("inductive_property", size, cert, smt);
                assert_eq!(s["formalism"], json!("isabelle-hol"), "{cert} {size} {smt}");
                assert_eq!(s["adapter"], json!("isabelle"));
                assert_eq!(s["guarantee"], json!("無界の証明"));
                assert_eq!(s["reason_code"], json!("inductive-isabelle"));
                assert_eq!(
                    s["not_chosen"],
                    json!([{ "formalism": "lean4", "reason_code": "inductive-prefers-isabelle" }])
                );
            }
        }
    }
}

/// 関係の構造は Alloy、事実と規則からの導出は clingo。SMT で書けるかによらない。無界なら選べず、素材があれば Lean の証明にする。
#[test]
fn relations_and_rules_have_their_own_tools_unless_unbounded_or_certified() {
    for (kind, formalism, adapter, code, unchosen_code) in [
        (
            "relational_structure",
            "alloy",
            "alloy",
            "relational-alloy",
            "relational-prefers-alloy",
        ),
        (
            "rule_derivation",
            "asp",
            "clingo",
            "rules-clingo",
            "rules-prefer-clingo",
        ),
    ] {
        for smt in [false, true] {
            for size in ["small", "large", "unknown"] {
                let label = format!("{kind} {size} {smt}");
                let mut s = pick(kind, size, "none", smt);
                assert_eq!(s["formalism"], json!(formalism), "{label}");
                assert_eq!(s["adapter"], json!(adapter), "{label}");
                assert_eq!(s["guarantee"], json!("範囲を限った検査"), "{label}");
                assert_eq!(s["reason_code"], json!(code), "{label}");
                let unchosen = s["not_chosen"].as_array_mut().unwrap();
                unchosen.sort_by_key(|n| n["formalism"].to_string());
                let want = ["smt-lib", "tla+"]
                    .map(|f| json!({ "formalism": f, "reason_code": unchosen_code }));
                assert_eq!(*unchosen, want, "{label}");
            }
            let s = pick(kind, "unbounded", "none", smt);
            assert_eq!(s["adapter"], Value::Null, "{kind} {smt}");
            assert_eq!(s["reason_code"], json!("unbounded-needs-certificate"));
            for cert in &CERTS[1..] {
                for size in SIZES {
                    let s = pick(kind, size, cert, smt);
                    let label = format!("{kind} {cert} {size}");
                    assert_eq!(s["reason_code"], json!("certificate-lean"), "{label}");
                    assert_eq!(s["adapter"], json!("lean"), "{label}");
                }
            }
        }
    }
}

#[test]
fn unbounded_state_machine_without_certificate_has_no_suitable_method() {
    // 有限化できず素材も無い安全性・活性は、範囲を限った検査にも落とさない（黙って別手法にしない）
    for kind in ["safety", "liveness"] {
        let s = pick(kind, "unbounded", "none", false);
        assert_eq!(s["adapter"], Value::Null, "{kind}");
        assert_eq!(s["reason_code"], json!("unbounded-needs-certificate"));
    }
}

#[test]
fn every_combination_is_consistent_with_the_invariants() {
    // 280 通りの全組合せ: 手法・adapter・保証・理由コードの対応と、選んではいけない組合せの不在
    let mut props = Vec::new();
    for k in KINDS {
        for sz in SIZES {
            for c in CERTS {
                for smt in [false, true] {
                    props.push(prop(&format!("{k}.{sz}.{c}.{smt}"), k, sz, c, smt));
                }
            }
        }
    }
    let out = call(SUB, &json!({ "properties": props }));
    assert_conforms(&out, "SelectMethodOutput");
    let sels = out["selections"].as_array().unwrap();
    assert_eq!(sels.len(), 280);
    for (p, s) in props_iter(sels) {
        let (kind, size, cert) = (p[0], p[1], p[2]);
        let adapter = s["adapter"].as_str();
        let formalism = s["formalism"].as_str();
        let guarantee = s["guarantee"].as_str();
        // 手法・adapter・保証は 3 つとも null か、3 つとも値を持つ
        assert_eq!(adapter.is_some(), formalism.is_some(), "{p:?}");
        assert_eq!(adapter.is_some(), guarantee.is_some(), "{p:?}");
        // 写像: smt-lib→z3、tla+→tlc、alloy→alloy、asp→clingo、lean4→lean、isabelle-hol→isabelle
        match (formalism, adapter) {
            (Some("smt-lib"), Some("z3"))
            | (Some("tla+"), Some("tlc"))
            | (Some("alloy"), Some("alloy"))
            | (Some("asp"), Some("clingo"))
            | (Some("lean4"), Some("lean"))
            | (Some("isabelle-hol"), Some("isabelle"))
            | (None, None) => {}
            other => panic!("写像に合わない {other:?} {p:?}"),
        }
        // 素材なしの有限化した検査（tla+・alloy・asp・finite-smt・bound-small-smt）の保証は範囲を限った検査。それ以外は無界の証明
        let bounded = matches!(
            s["reason_code"].as_str(),
            Some("finite-smt" | "bound-small-smt")
        );
        match formalism {
            Some("tla+" | "alloy" | "asp") => {
                assert_eq!(guarantee, Some("範囲を限った検査"), "{p:?}")
            }
            Some(_) if bounded => assert_eq!(guarantee, Some("範囲を限った検査"), "{p:?}"),
            Some(_) => assert_eq!(guarantee, Some("無界の証明"), "{p:?}"),
            None => {}
        }
        // SMT で書けない性質を z3 に流さず、書ける安全性・数量の上界は選ばなかった tla+ を残す
        if bounded {
            assert!(
                s["not_chosen"].as_array().is_some_and(|a| a.len() == 1),
                "{p:?}"
            );
        }
        // 有限化できない状態空間を TLC に流さない
        if size == "unbounded" {
            assert_ne!(adapter, Some("tlc"), "{p:?}");
        }
        // 数量の上界を、素材なしで小さくない構成の TLC に流さない
        if kind == "quantity_bound" && cert == "none" && size != "small" {
            assert_eq!(adapter, None, "{p:?}");
        }
        // Alloy と clingo は、素材が無く、状態空間が無界でない、自分の種類だけ（既存の種類の選択を変えない）
        let bounded_kind = (cert == "none" && size != "unbounded").then_some(kind);
        for (own, tool) in [
            ("relational_structure", "alloy"),
            ("rule_derivation", "clingo"),
        ] {
            assert_eq!(adapter == Some(tool), bounded_kind == Some(own), "{p:?}");
        }
        // Isabelle は帰納的性質だけ（既存の種類の選択を変えない）。帰納的性質を列挙で済ませない
        if adapter == Some("isabelle") {
            assert_eq!(kind, "inductive_property", "{p:?}");
        }
        if kind == "inductive_property" {
            assert_eq!(adapter, Some("isabelle"), "{p:?}");
        }
        // 素材を z3 の証明にするのは、義務を機械で作れるポテンシャルの上界だけ
        if adapter == Some("z3") && cert != "none" {
            assert_eq!((kind, cert), ("quantity_bound", "potential"), "{p:?}");
        }
        // パラメータに対する一般性を TLC に流さない
        if kind == "parametric_generality" {
            assert_ne!(adapter, Some("tlc"), "{p:?}");
        }
        // 選べないときは助言を付けない
        if adapter.is_none() {
            assert!(s["advice"].as_array().unwrap().is_empty(), "{p:?}");
        }
        // no-bisection は小さい構成の TLC の数量の上界にだけ付く
        if s["advice"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a == "no-bisection")
        {
            assert!(
                matches!(
                    s["reason_code"].as_str(),
                    Some("bound-small-tlc" | "bound-small-smt")
                ),
                "{p:?}"
            );
        }
        // 保証の強さの理由: 無界の証明は素材か一般性が根拠
        if guarantee == Some("無界の証明") && !bounded {
            assert!(
                cert != "none" || matches!(kind, "parametric_generality" | "inductive_property"),
                "{p:?}"
            );
        }
    }
}

fn props_iter(sels: &[Value]) -> Vec<([&'static str; 3], Value)> {
    // id は "kind.size.cert.smt" なので、そこから事実を戻す
    sels.iter()
        .map(|s| {
            let id = s["property_id"].as_str().unwrap();
            let parts: Vec<&str> = id.split('.').collect();
            let kind = KINDS.iter().find(|k| **k == parts[0]).unwrap();
            let size = SIZES.iter().find(|k| **k == parts[1]).unwrap();
            let cert = CERTS.iter().find(|k| **k == parts[2]).unwrap();
            ([*kind, *size, *cert], s.clone())
        })
        .collect()
}

#[test]
fn output_keeps_input_order_and_is_deterministic() {
    let input = json!({ "properties": [
        prop("z", "safety", "small", "none", false),
        prop("a", "quantity_bound", "large", "potential", true)
    ]});
    assert_deterministic(SUB, &input);
    let out = call(SUB, &input);
    let ids: Vec<&str> = out["selections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["property_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["z", "a"]);
}

#[test]
fn bad_inputs_are_rejected() {
    let mut dup = json!({ "properties": [
        prop("p", "safety", "small", "none", false),
        prop("p", "liveness", "small", "none", false)
    ]});
    assert_input_error_value(SUB, &dup);
    dup["properties"] = json!([prop("p", "reachability", "small", "none", false)]);
    assert_input_error_value(SUB, &dup);
    dup["properties"] = json!([prop("p", "safety", "huge", "none", false)]);
    assert_input_error_value(SUB, &dup);
    dup["properties"] = json!([prop("p", "safety", "small", "magic", false)]);
    assert_input_error_value(SUB, &dup);
    dup["properties"] = json!([prop("bad id", "safety", "small", "none", false)]);
    assert_input_error_value(SUB, &dup);
    dup["properties"] = json!([{
        "id": "p.empty_lang",
        "kind": "code_contract",
        "state_space": "unbounded",
        "certificate": "none",
        "smt_expressible": false,
        "target_language": ""
    }]);
    assert_input_error_value(SUB, &dup);
}

#[test]
fn every_formalism_in_the_schema_maps_to_an_adapter() {
    // schema の閉集合に値だけ足して、写像（methods.rs）を足し忘れると adapter が付かないまま進むので、ここで止める
    let values = formal_method_core::schema::enum_values("Formalism").expect("Formalism");
    assert!(!values.is_empty());
    for f in values {
        assert!(
            formal_method_core::methods::adapter_for_formalism(f).is_some(),
            "{f} に adapter の写像が無い"
        );
    }
}

#[test]
fn every_code_language_in_the_schema_maps_to_an_adapter() {
    use formal_method_core::methods::{adapter_for_formalism, method_of, reason_for};
    let values = formal_method_core::schema::enum_values("CodeLanguage").expect("CodeLanguage");
    assert!(!values.is_empty());
    for lang in values {
        let code = reason_for(
            "code_contract",
            "unbounded",
            "none",
            false,
            Some(lang.as_str()),
        );
        assert!(
            method_of(code)
                .and_then(|m| adapter_for_formalism(m.0))
                .is_some(),
            "{lang} に adapter の写像が無い"
        );
    }
}

#[test]
fn code_contract_selects_verus_for_rust_lemmascript_for_typescript_and_unrunnable_for_others() {
    let input = json!({
        "properties": [
            {
                "id": "p.rust",
                "kind": "code_contract",
                "state_space": "unbounded",
                "certificate": "none",
                "smt_expressible": true,
                "target_language": "rust"
            },
            {
                "id": "p.ts",
                "kind": "code_contract",
                "state_space": "unbounded",
                "certificate": "none",
                "smt_expressible": false,
                "target_language": "typescript"
            },
            {
                "id": "p.py",
                "kind": "code_contract",
                "state_space": "unbounded",
                "certificate": "none",
                "smt_expressible": false,
                "target_language": "python"
            },
            {
                "id": "p.nolang",
                "kind": "code_contract",
                "state_space": "unbounded",
                "certificate": "none",
                "smt_expressible": false
            }
        ]
    });
    let out = call(SUB, &input);
    assert_conforms(&out, "SelectMethodOutput");
    let sels = out["selections"].as_array().unwrap();
    assert_eq!(sels.len(), 4);

    assert_eq!(sels[0]["formalism"], json!("verus"));
    assert_eq!(sels[0]["adapter"], json!("verus"));
    assert_eq!(sels[0]["guarantee"], json!("無界の証明"));
    assert_eq!(sels[0]["reason_code"], json!("code-verus"));
    assert_eq!(sels[0]["advice"], json!([]));
    assert_eq!(sels[0]["not_chosen"], json!([]));

    assert_eq!(sels[1]["formalism"], json!("lemmascript"));
    assert_eq!(sels[1]["adapter"], json!("lemmascript"));
    assert_eq!(sels[1]["guarantee"], json!("無界の証明"));
    assert_eq!(sels[1]["reason_code"], json!("code-lemmascript"));
    assert_eq!(sels[1]["advice"], json!([]));
    assert_eq!(sels[1]["not_chosen"], json!([]));

    for idx in [2, 3] {
        assert_eq!(sels[idx]["formalism"], Value::Null);
        assert_eq!(sels[idx]["adapter"], Value::Null);
        assert_eq!(sels[idx]["guarantee"], Value::Null);
        assert_eq!(sels[idx]["reason_code"], json!("unsupported-code-language"));
        assert_eq!(sels[idx]["advice"], json!([]));
        assert_eq!(sels[idx]["not_chosen"], json!([]));
    }

    // 境界: state_space / certificate / smt_expressible の値によらず対象言語で決定される
    for (lang, expected_code) in [("rust", "code-verus"), ("typescript", "code-lemmascript")] {
        for &size in &SIZES {
            for &cert in &CERTS {
                for smt in [false, true] {
                    assert_eq!(
                        formal_method_core::methods::reason_for(
                            "code_contract",
                            size,
                            cert,
                            smt,
                            Some(lang),
                        ),
                        expected_code
                    );
                }
            }
        }
    }
}
