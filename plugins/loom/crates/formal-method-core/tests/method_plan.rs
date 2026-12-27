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
        ("alloy", "alloy"),
        ("asp", "clingo"),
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

/// tlc の性質 mp1（q/mp1.tla・q/mp1.cfg）を chk1 が確かめる、sanity も変異も無い計画。
/// chk1 の入力には、最後に補助の Aux.tla（同名が 2 つ）と、.tla・.cfg でない notes.txt も置く。
fn tlc_plan() -> Value {
    let refs = [
        "q/mp1.tla",
        "q/mp1.cfg",
        "q/a/Aux.tla",
        "q/b/Aux.tla",
        "q/notes.txt",
    ];
    let mut input = plan_input(tlc_choice(), Some("tlc"), "x");
    input["plan"]["checks"][0]["input_refs"] = json!(refs);
    input["models"][0]["query_ref"] = json!("q/mp1.tla");
    input["models"][0]["config_ref"] = json!("q/mp1.cfg");
    input["smt_files"] = refs.iter().map(|r| (r.to_string(), json!("x"))).collect();
    input
}

fn mutation(mutation_ref: &str) -> Value {
    json!({ "id": "mut-p1", "property_id": "mp1", "detector_check_id": "chk1",
        "mutation_ref": mutation_ref, "expected_violation": "sat" })
}

fn sanity() -> Value {
    json!({ "id": "s1", "model_property_id": "mp1", "input_refs": ["q/mp1.tla"],
        "expected": "sat", "tool_time_limit_seconds": 30 })
}

/// 変異は z3 と tlc だけ、sanity は z3 だけに置ける。
#[test]
fn mutations_are_for_z3_and_tlc_and_sanity_is_for_z3_only() {
    // tlc の性質は sanity も変異も無くてよい（missing-sanity を出さない）
    let out = call("check-plan", &tlc_plan());
    assert_eq!(out["ok"], json!(true), "{:?}", keys(&out));
    assert!(out["missing_sanity"].as_array().unwrap().is_empty());

    // tlc の sanity は z3 の SMT として走ってしまう
    let mut input = tlc_plan();
    input["plan"]["sanity"] = json!([sanity()]);
    assert!(has(&call("check-plan", &input), "sanity-adapter:s1"));

    for adapter in ["lean", "isabelle"] {
        let mut input = tlc_plan();
        input["plan"]["checks"][0]["adapter"] = json!(adapter);
        input["plan"]["sanity"] = json!([sanity()]);
        input["plan"]["mutations"] = json!([mutation("out/mutations/mut-p1/mp1.tla")]);
        input["smt_files"]["out/mutations/mut-p1/mp1.tla"] = json!("x");
        let out = call("check-plan", &input);
        for key in ["mutation-adapter:mut-p1", "sanity-adapter:s1"] {
            assert!(has(&out, key), "{adapter}: {key}: {:?}", keys(&out));
        }
    }
}

/// tlc の変異に当てる照合の全部。欠陥はちょうどその 1 件で、SMT 用の検査（mutation-smt など）は混ざらない。
#[test]
fn a_tlc_mutation_replaces_exactly_one_input_of_its_detector() {
    let with = |file: &str| mutation(&format!("out/mutations/mut-p1/{file}"));
    let changed = |field: &str, value: &str| {
        let mut m = with("mp1.tla");
        m[field] = json!(value);
        m
    };
    let cases = [
        (".tla の変異", with("mp1.tla"), None),
        (".cfg の変異", with("mp1.cfg"), None),
        (
            "本文が無い",
            changed("mutation_ref", "out/mutations/absent/mp1.tla"),
            Some("mutation-missing:mut-p1"),
        ),
        (
            "違反を期待しない",
            changed("expected_violation", "unsat"),
            Some("mutation-expected:mut-p1"),
        ),
        (
            "同じ名前の入力が無い",
            with("Other.tla"),
            Some("mutation-input:mut-p1"),
        ),
        (
            "同じ名前の入力が 2 つ",
            with("Aux.tla"),
            Some("mutation-input:mut-p1"),
        ),
        (
            ".tla でも .cfg でもない",
            with("notes.txt"),
            Some("mutation-input:mut-p1"),
        ),
        (
            "検出器が計画に無い",
            changed("detector_check_id", "absent"),
            Some("mutation-detector:mut-p1"),
        ),
    ];
    for (label, m, defect) in cases {
        let mut input = tlc_plan();
        for file in ["mp1.tla", "mp1.cfg", "Other.tla", "Aux.tla", "notes.txt"] {
            input["smt_files"][format!("out/mutations/mut-p1/{file}")] = json!("y");
        }
        input["plan"]["mutations"] = json!([m]);
        let out = call("check-plan", &input);
        assert_eq!(keys(&out), Vec::from_iter(defect), "{label}");
        assert_eq!(out["ok"], json!(defect.is_none()), "{label}");
    }
}

/// z3 の変異も、違反（sat）を期待するものだけ。ほかの SMT の照合は続ける。
#[test]
fn a_z3_mutation_must_expect_a_violation() {
    let unnamed = "(assert true)\n(check-sat)\n";
    let cases: [(&str, &str, &[&str]); 3] = [
        ("sat", SMT_OK, &[]),
        ("unsat", SMT_OK, &["mutation-expected:mut-p1"]),
        (
            "unsat",
            unnamed,
            &[
                "mutation-expected:mut-p1",
                "mutation-names:mut-p1",
                "mutation-unnamed:mut-p1",
            ],
        ),
    ];
    for (expected, text, defects) in cases {
        let mut input = plan_input(z3_choice(), None, SMT_OK);
        input["models"][0]["clause_names"] = json!(["c1"]);
        let mut s = sanity();
        s["input_refs"] = json!(["q/mp1.smt2"]);
        input["plan"]["sanity"] = json!([s]);
        let mut m = mutation("q/mut.smt2");
        m["expected_violation"] = json!(expected);
        input["plan"]["mutations"] = json!([m]);
        input["smt_files"]["q/mut.smt2"] = json!(text);
        let mut got = keys(&call("check-plan", &input));
        got.sort();
        assert_eq!(got, defects, "{expected}: {text}");
    }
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

fn input_query_defects(out: &Value) -> Vec<String> {
    let mut found = keys(out);
    found.retain(|k| k.starts_with("input-query:"));
    found
}

/// z3 の性質の検査の入力は、モデルの性質の query 1 つちょうど。足したファイルの中身や adapter の省略によらない。
#[test]
fn a_z3_property_check_takes_only_the_query_of_its_property() {
    const QUERY: &str = "q/mp1.smt2";
    let cases: [(&str, &[&str], bool); 8] = [
        ("query だけ", &[QUERY], true),
        ("前に足す", &["q/plain.smt2", QUERY], false),
        ("後ろに足す", &[QUERY, "q/plain.smt2"], false),
        (
            "(check-sat) を持つ入力を前に足す",
            &["q/asks.smt2", QUERY],
            false,
        ),
        (
            "(check-sat) を持つ入力を後ろに足す",
            &[QUERY, "q/asks.smt2"],
            false,
        ),
        ("同じ入力を 2 回", &[QUERY, QUERY], false),
        ("別の入力だけ", &["q/asks.smt2"], false),
        ("入力が無い", &[], false),
    ];
    let mut wrong = Vec::new();
    for (label, refs, accepted) in cases {
        for adapter in [None, Some("z3")] {
            let mut input = plan_input(z3_choice(), adapter, SMT_OK);
            input["plan"]["checks"][0]["input_refs"] = json!(refs);
            input["smt_files"]["q/plain.smt2"] = json!("(assert false)\n");
            input["smt_files"]["q/asks.smt2"] = json!("(assert false)\n(check-sat)\n");
            let out = call("check-plan", &input);
            assert_conforms(&out, "CheckPlanOutput");
            let got = input_query_defects(&out);
            let want: &[&str] = if accepted { &[] } else { &["input-query:chk1"] };
            if got != want {
                wrong.push(format!("{label}・{adapter:?}: {got:?}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// z3 の性質に `extra_refs` があると、`input_refs` に足しても外しても拒まれる。直し方（query に書く）を欠陥が示す。
#[test]
fn extra_refs_of_a_z3_property_are_a_defect_that_says_how_to_fix_it() {
    const EXTRA: &str = "input-extra:chk1:q/extra.smt2";
    const INPUT_QUERY: &str = "input-query:chk1";
    type Words = &'static [&'static str];
    let cases: [(Words, &[(&str, Words)]); 2] = [
        (&["q/mp1.smt2"], &[(EXTRA, &["extra_refs", "query"])]),
        (
            &["q/mp1.smt2", "q/extra.smt2"],
            &[
                (EXTRA, &["extra_refs", "query"]),
                (INPUT_QUERY, &["query", "宣言", "前提"]),
            ],
        ),
    ];
    let mut wrong = Vec::new();
    for (refs, wanted) in cases {
        for adapter in [None, Some("z3")] {
            let mut input = plan_input(z3_choice(), adapter, SMT_OK);
            input["models"][0]["extra_refs"] = json!(["q/extra.smt2"]);
            input["plan"]["checks"][0]["input_refs"] = json!(refs);
            input["smt_files"]["q/extra.smt2"] = json!("(declare-const w Int)\n");
            let out = call("check-plan", &input);
            assert_conforms(&out, "CheckPlanOutput");
            for (key, words) in wanted {
                let mut defects = out["defects"].as_array().unwrap().iter();
                let text = defects.find(|d| d["key"] == *key).map(|d| &d["text"]);
                let text = text.and_then(Value::as_str).unwrap_or("（欠陥が無い）");
                if !words.iter().all(|w| text.contains(w)) {
                    wrong.push(format!("{refs:?}・{adapter:?}: {key}: {text}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 契約・合成の検査と sanity の入力は、モデルの性質の query と照らさない。
#[test]
fn inputs_of_other_z3_checks_are_not_compared_with_the_query() {
    let mut input = partitioned_input();
    input["smt_files"]["q/declared.smt2"] = json!("(declare-const w Int)\n");
    let refs = json!(["q/declared.smt2", "q/mp1.smt2"]);
    let checks = input["plan"]["checks"].as_array_mut().unwrap();
    for check in checks.iter_mut().filter(|c| c["kind"] != "property") {
        check["input_refs"] = refs.clone();
    }
    input["plan"]["sanity"][0]["input_refs"] = refs;
    let out = call("check-plan", &input);
    assert_eq!(input_query_defects(&out), [""; 0], "{:?}", keys(&out));
}

/// 矛盾した前提を `unsat` の期待で成功にしない。
#[test]
fn a_sanity_must_expect_sat() {
    let mut wrong = Vec::new();
    for (expected, defects) in [
        (None, &[][..]),
        (Some("sat"), &[]),
        (Some("unsat"), &["expected:s1"]),
        (Some("unknown"), &["expected:s1"]),
    ] {
        let mut input = plan_input(z3_choice(), None, SMT_OK);
        let mut s1 = sanity();
        s1["input_refs"] = json!(["q/mp1.smt2"]);
        match expected {
            Some(e) => s1["expected"] = json!(e),
            None => drop(s1.as_object_mut().unwrap().remove("expected")),
        }
        input["plan"]["sanity"] = json!([s1]);
        let out = call("check-plan", &input);
        assert_conforms(&out, "CheckPlanOutput");
        if keys(&out) != defects {
            wrong.push(format!("{expected:?}: {:?}", keys(&out)));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
