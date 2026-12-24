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
        "inventory_property_ids": ["p1"],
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

/// m1 の性質 mp1 は p1・p3、mp3 は p1、mp4 は p3、別のモデル m2 の性質 mp2 は p2 に対応する。
/// 親は、契約 K1 が mp3、K2 が mp1、合成 C1 が mp4。
fn partitioned_input() -> Value {
    let mut input = plan_input(z3_choice(), None, SMT_OK);
    input["models"][0]["inventory_property_ids"] = json!(["p1", "p3"]);
    for (id, model, value) in [
        ("mp2", "m2", "p2"),
        ("mp3", "m1", "p1"),
        ("mp4", "m1", "p3"),
    ] {
        let mp = json!({ "id": id, "model_id": model, "inventory_property_ids": [value],
            "query_ref": format!("q/{id}.smt2") });
        input["models"].as_array_mut().unwrap().push(mp);
    }
    // mp2〜mp4 の検査を計画に求めさせない
    input["blocked"] = json!(["p1", "p2", "p3"]);
    let contract = |id: &str, parent: &str| {
        json!({ "id": id, "model_id": "m1", "derived_from": parent, "part_id": "A",
            "statement": "s", "query_ref": "q/k.smt2" })
    };
    input["partitions"] = json!({ "parts": [], "boundaries": [],
        "contracts": [contract("K1", "mp3"), contract("K2", "mp1")],
        "composition_conditions": [{ "id": "C1", "model_id": "m1", "derived_from": "mp4",
            "statement": "s", "query_ref": "q/c.smt2", "depends_on": [] }] });
    input["plan"]["sanity"] = json!([{ "id": "s1", "model_property_id": "mp1",
        "input_refs": ["q/mp1.smt2"], "expected": "sat", "tool_time_limit_seconds": 30 }]);
    let base = input["plan"]["checks"][0].clone();
    let checks = [
        ("chk1", "property", "mp1", json!(["p1", "p3"])),
        ("contract-K1", "contract", "K1", json!(["p1"])),
        ("contract-K2", "contract", "K2", json!(["p1", "p3"])),
        ("comp-C1", "composition", "C1", json!(["p3"])),
    ]
    .map(|(id, kind, target, values)| {
        let mut check = base.clone();
        check["id"] = json!(id);
        check["kind"] = json!(kind);
        check["target_id"] = json!(target);
        check["inventory_property_ids"] = values;
        check
    });
    input["plan"]["checks"] = json!(checks);
    input
}

#[test]
fn a_check_whose_inventory_properties_differ_from_its_model_is_a_defect() {
    let with_values = |id: &str, value: Option<Value>| {
        let mut input = partitioned_input();
        let checks = input["plan"]["checks"].as_array_mut().unwrap();
        let check = checks.iter_mut().find(|c| c["id"] == id).unwrap();
        let check = check.as_object_mut().unwrap();
        check.remove("inventory_property_ids");
        if let Some(v) = value {
            check.insert("inventory_property_ids".into(), v);
        }
        call("check-plan", &input)
    };
    for (id, value) in [
        ("chk1", json!(["p1", "p3"])),
        ("chk1", json!(["p3", "p1"])),
        ("contract-K1", json!(["p1"])),
        ("contract-K2", json!(["p3", "p1"])),
        ("comp-C1", json!(["p3"])),
    ] {
        let out = with_values(id, Some(value.clone()));
        assert_eq!(out["ok"], json!(true), "{id} {value}: {:?}", keys(&out));
    }
    for (id, value) in [
        ("chk1", None),
        ("chk1", Some(json!([]))),
        ("chk1", Some(json!(["p1"]))),
        ("chk1", Some(json!(["p1", "p2", "p3"]))),
        ("contract-K1", None),
        ("contract-K1", Some(json!([]))),
        ("contract-K1", Some(json!(["p1", "p2"]))),
        // 同じモデルの別の親の値と、親の値の一部
        ("contract-K1", Some(json!(["p3"]))),
        ("contract-K2", Some(json!(["p1"]))),
        ("comp-C1", Some(json!(["p1"]))),
        ("comp-C1", None),
        ("comp-C1", Some(json!([]))),
        ("comp-C1", Some(json!(["p2"]))),
    ] {
        let out = with_values(id, value.clone());
        assert_conforms(&out, "CheckPlanOutput");
        assert_eq!(out["ok"], json!(false), "{id} {value:?}");
        let defects = out["defects"].as_array().unwrap();
        assert!(defects.iter().all(|d| d["element"] == id), "{defects:?}");
    }
}

#[test]
fn a_contract_or_composition_check_needs_its_partition() {
    let without = |edit: fn(&mut Value)| {
        let mut input = partitioned_input();
        edit(&mut input);
        let out = call("check-plan", &input);
        assert_conforms(&out, "CheckPlanOutput");
        let defects = out["defects"].as_array().unwrap().iter();
        defects
            .map(|d| d["element"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    let all = ["contract-K1", "contract-K2", "comp-C1"];
    let absent = without(|i| drop(i.as_object_mut().unwrap().remove("partitions")));
    assert_eq!(absent, all);
    assert_eq!(without(|i| i["partitions"] = Value::Null), all);
    // 対象の id が無い、親がモデルの性質に無い
    let no_target = without(|i| i["partitions"]["contracts"][0]["id"] = json!("K9"));
    assert_eq!(no_target, ["contract-K1"]);
    let no_parent = without(|i| {
        i["partitions"]["composition_conditions"][0]["derived_from"] = json!("mp9");
    });
    assert_eq!(no_parent, ["comp-C1"]);
}
