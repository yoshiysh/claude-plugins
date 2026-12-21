//! #340: 計画の契約に、性質ごとの手法と検証器の選定理由を残す（`check-plan`）と、手法から検査の adapter を決める（`plan-skeleton`）。
mod common;

use common::{assert_conforms, call};
use serde_json::{Value, json};

fn chosen(tool: &str, formalism: &str, guarantee: &str, code: &str, reason: &str) -> Value {
    json!({ "tool": tool, "formalism": formalism, "guarantee": guarantee, "reason_code": code, "reason": reason })
}

/// chosen の reason_code が表から引き直せる性質の事実
fn facts_for(chosen: &Value) -> Value {
    let (kind, space, cert, smt) = match chosen["reason_code"].as_str() {
        Some("certificate-smt") => ("quantity_bound", "large", "potential", true),
        // SMT で書けない安全性だけが TLC に行く（#383）
        Some("finite-tlc") => ("safety", "small", "none", false),
        Some("finite-smt") => ("safety", "small", "none", true),
        _ => ("quantity_bound", "large", "none", true),
    };
    json!({ "kind": kind, "state_space": space, "certificate": cert, "smt_expressible": smt })
}

fn plan_input(chosen: Value, adapter: Option<&str>, smt: &str) -> Value {
    let mut check = json!({
        "id": "chk1", "kind": "property", "target_id": "mp1", "model_id": "m1",
        "input_refs": ["q/mp1.smt2"], "expected": "unsat", "tool_time_limit_seconds": 30, "depends_on": []
    });
    if let Some(a) = adapter {
        check["adapter"] = json!(a);
    }
    json!({
        "plan": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                "chosen": chosen,
                "facts": facts_for(&chosen)
            }],
            "checks": [check],
            "sanity": [], "mutations": []
        },
        "blocked": [],
        "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"],
                     "query_ref": "q/mp1.smt2", "clause_names": [] }],
        "eligible": ["p1"], "property_ids": ["p1"],
        "smt_files": { "q/mp1.smt2": smt }
    })
}

fn keys(out: &Value) -> Vec<String> {
    out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect()
}

fn has(out: &Value, prefix: &str) -> bool {
    keys(out).iter().any(|k| k.starts_with(prefix))
}

const SMT_OK: &str = "(assert (! true :named c1))\n(check-sat)\n";

fn z3_choice() -> Value {
    chosen(
        "z3",
        "smt-lib",
        "無界の証明",
        "certificate-smt",
        "ポテンシャル関数の各遷移の不等式で足りる",
    )
}

fn tlc_choice() -> Value {
    chosen(
        "tlc",
        "tla+",
        "範囲を限った検査",
        "finite-tlc",
        "状態機械の網羅は列挙が向く",
    )
}

#[test]
fn a_recorded_method_with_its_reason_has_no_selection_defect() {
    for (c, adapter, smt) in [
        (z3_choice(), None, SMT_OK),
        (tlc_choice(), Some("tlc"), "MODULE m"),
    ] {
        let out = call("check-plan", &plan_input(c, adapter, smt));
        assert_conforms(&out, "CheckPlanOutput");
        assert!(!has(&out, "selection-"), "{:?}", keys(&out));
        assert!(!has(&out, "adapter-"), "{:?}", keys(&out));
    }
}

/// #383: 素材の無い、SMT で書ける安全性は z3 に選ばれ、fm-model が作る smt-lib のモデルと
/// 食い違わない（#386 では tla+ に振られ、`adapter-mismatch` で計画全体が止まった）。TLC の有無に依らない。
#[test]
fn a_no_material_smt_expressible_safety_property_runs_on_z3_without_adapter_mismatch() {
    let c = chosen(
        "z3",
        "smt-lib",
        "範囲を限った検査",
        "finite-smt",
        "有限の展開で範囲を限って検査できる",
    );
    let out = call("check-plan", &plan_input(c, Some("z3"), SMT_OK));
    assert!(!has(&out, "selection-"), "{:?}", keys(&out));
    assert!(!has(&out, "adapter-"), "{:?}", keys(&out));
    // 同じ事実を tla+ と記録すれば、表から引き直した理由コードと合わず欠陥になる
    let mut input = plan_input(tlc_choice(), Some("tlc"), "x");
    input["plan"]["selection"][0]["facts"] = json!({ "kind": "safety", "state_space": "small", "certificate": "none", "smt_expressible": true });
    assert!(has(
        &call("check-plan", &input),
        "selection-facts-mismatch:p1"
    ));
}

#[test]
fn a_selection_without_a_reason_or_a_method_is_a_defect() {
    // 理由が無い
    let mut c = z3_choice();
    c["reason"] = json!("  ");
    assert!(has(
        &call("check-plan", &plan_input(c, None, SMT_OK)),
        "selection-reason:p1"
    ));
    // 旧来の形（tool だけ）は手法も理由コードも無いので欠陥
    let out = call(
        "check-plan",
        &plan_input(json!({ "tool": "z3" }), None, SMT_OK),
    );
    for k in [
        "selection-method:p1",
        "selection-reason_code:p1",
        "selection-reason:p1",
    ] {
        assert!(keys(&out).contains(&k.to_string()), "{k} {:?}", keys(&out));
    }
    // 手法が検証器と合わない（tla+ を z3 に流す）
    let mut c = z3_choice();
    c["formalism"] = json!("tla+");
    assert!(has(
        &call("check-plan", &plan_input(c, None, SMT_OK)),
        "selection-method:p1"
    ));
    // 保証が理由コードの表と合わない（TLC の検査を無界の証明と称する）
    let mut c = tlc_choice();
    c["guarantee"] = json!("無界の証明");
    assert!(has(
        &call("check-plan", &plan_input(c, Some("tlc"), "x")),
        "selection-reason_code:p1"
    ));
}

#[test]
fn a_check_must_run_on_the_adapter_its_selection_chose() {
    // tlc を選んだ性質の検査が adapter 無し（既定の z3）→ 黙って z3 に流さない
    let out = call("check-plan", &plan_input(tlc_choice(), None, SMT_OK));
    assert!(has(&out, "adapter-mismatch:chk1"), "{:?}", keys(&out));
    // 閉集合の外の adapter
    let out = call("check-plan", &plan_input(tlc_choice(), Some("coq"), "x"));
    assert!(has(&out, "adapter:chk1"), "{:?}", keys(&out));
}

#[test]
fn smt_syntax_is_checked_only_for_z3_inputs() {
    // TLA+ の入力は SMT として読まない
    let out = call(
        "check-plan",
        &plan_input(tlc_choice(), Some("tlc"), "---- MODULE m ----\n===="),
    );
    assert!(!has(&out, "input-"), "{:?}", keys(&out));
    // z3 の入力に (check-sat) が無ければ従来どおり欠陥
    let out = call(
        "check-plan",
        &plan_input(z3_choice(), None, "(assert true)\n"),
    );
    assert!(has(&out, "input-checksat:chk1"), "{:?}", keys(&out));
}

#[test]
fn a_property_without_a_suitable_method_has_no_check_and_a_blocked_reason() {
    let none = json!({ "tool": "none", "reason_code": "bound-needs-certificate", "reason": "大きい構成の上界は素材が要る" });
    let mut input = plan_input(none.clone(), None, SMT_OK);
    // 検査が無ければ選定は整う（未実行の理由として残る）
    input["plan"]["checks"] = json!([]);
    // blocked に入れていなければ欠陥
    let out = call("check-plan", &input);
    assert!(
        has(&out, "selection-none-not-blocked:p1"),
        "{:?}",
        keys(&out)
    );
    input["blocked"] = json!(["p1"]);
    let out = call("check-plan", &input);
    assert!(!has(&out, "selection-"), "{:?}", keys(&out));
    assert_eq!(out["ok"], json!(true), "{:?}", keys(&out));
    // 選べないと記録した性質に検査があれば欠陥
    let out = call("check-plan", &plan_input(none, None, SMT_OK));
    assert!(
        has(&out, "selection-none-has-check:chk1"),
        "{:?}",
        keys(&out)
    );
    // 選べない側でない理由コードは欠陥
    let bad = json!({ "tool": "none", "reason_code": "finite-tlc", "reason": "x" });
    let mut input = plan_input(bad, None, SMT_OK);
    input["blocked"] = json!(["p1"]);
    input["plan"]["checks"] = json!([]);
    assert!(has(&call("check-plan", &input), "selection-none:p1"));
}

#[test]
fn plan_skeleton_assigns_each_check_the_adapter_of_its_models_formalism() {
    let input = |formalism: Option<&str>| {
        let mut m = json!({ "model_id": "M1", "properties": [
            { "id": "M1.p1", "inventory_property_ids": ["P1"], "query_ref": "q/m.tla", "sanity": [] }] });
        if let Some(f) = formalism {
            m["formalism"] = json!(f);
        }
        json!({ "models": [m], "targets": [{ "target_id": "M1.p1", "tool_time_limit_seconds": 30,
                "assumptions": [], "scope": "s" }], "excluded_property_ids": [] })
    };
    for (f, adapter) in [
        ("tla+", "tlc"),
        ("smt-lib", "z3"),
        ("lean4", "lean"),
        ("isabelle-hol", "isabelle"),
    ] {
        let out = call("plan-skeleton", &input(Some(f)));
        assert_conforms(&out, "PlanSkeletonOutput");
        assert_eq!(out["checks"][0]["adapter"], json!(adapter), "{f}");
    }
    // 手法が無ければ adapter を出さない（従来の出力のまま）
    let out = call("plan-skeleton", &input(None));
    assert!(out["checks"][0].get("adapter").is_none());
    // 閉集合の外の手法は入力の誤り
    common::assert_input_error_value("plan-skeleton", &input(Some("coq")));
}

#[test]
fn a_reason_code_the_recorded_facts_do_not_give_is_a_defect() {
    // 事実は「無界の安全性」。表では選べない（unbounded-needs-certificate）のに finite-tlc と書く
    let mut input = plan_input(tlc_choice(), Some("tlc"), "x");
    input["plan"]["selection"][0]["facts"] = json!({ "kind": "safety", "state_space": "unbounded", "certificate": "none", "smt_expressible": true });
    assert!(has(
        &call("check-plan", &input),
        "selection-facts-mismatch:p1"
    ));
    // 事実が無い
    let mut input = plan_input(tlc_choice(), Some("tlc"), "x");
    input["plan"]["selection"][0]
        .as_object_mut()
        .unwrap()
        .remove("facts");
    assert!(has(&call("check-plan", &input), "selection-facts:p1"));
    // 閉集合の外
    let mut input = plan_input(tlc_choice(), Some("tlc"), "x");
    input["plan"]["selection"][0]["facts"]["kind"] = json!("whatever");
    assert!(has(&call("check-plan", &input), "selection-facts:p1"));
}

#[test]
fn sanity_and_mutations_are_z3_only() {
    // tlc の性質: sanity は要らない（missing-sanity を出さない）。tlc の計画が ok になる
    let tlc_plan = || {
        let mut i = plan_input(tlc_choice(), Some("tlc"), "x");
        i["plan"]["checks"][0]["input_refs"] = json!(["q/mp1.smt2", "q/mp1.cfg"]);
        i["models"][0]["config_ref"] = json!("q/mp1.cfg");
        i
    };
    let out = call("check-plan", &tlc_plan());
    assert_eq!(out["ok"], json!(true), "{:?}", keys(&out));
    assert!(out["missing_sanity"].as_array().unwrap().is_empty());
    // tlc の性質に sanity・変異を置くと欠陥（z3 の SMT として走ってしまう）
    let mut input = tlc_plan();
    input["plan"]["sanity"] = json!([{ "id": "s1", "model_property_id": "mp1", "input_refs": ["q/mp1.smt2"],
        "expected": "sat", "tool_time_limit_seconds": 30 }]);
    input["plan"]["mutations"] = json!([{ "id": "mut-p1", "property_id": "mp1", "detector_check_id": "chk1",
        "mutation_ref": "q/m.smt2", "expected_violation": "sat" }]);
    input["smt_files"]["q/m.smt2"] = json!(SMT_OK);
    let out = call("check-plan", &input);
    assert!(has(&out, "sanity-adapter:s1"), "{:?}", keys(&out));
    assert!(has(&out, "mutation-adapter:mut-p1"), "{:?}", keys(&out));
}
