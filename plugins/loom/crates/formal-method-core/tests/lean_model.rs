//! #384: `check-model` が `lean4` のモデルの入力（`.lean`・対象定理の名前・`lean-toolchain`）を照らし、
//! `plan-skeleton`・`check-plan` が 2 つの入力をちょうど検査に渡すこと。構文・定理の有無・証明の成否は Lean が決める。
#![cfg(unix)]
mod common;

use common::lean::{Example, VERSION, fixture, pin};
use common::{assert_conforms, call};
use serde_json::{Value, json};

const GOAL: &str = "theorem goal : 1 = 1 := rfl\n";

/// 1 つの性質だけを持つ `check-model` の入力。
fn input(source: &str, theorem: &str, toolchain: &str) -> Value {
    let mut e = Example::new("p1", source, theorem);
    e.toolchain = toolchain.into();
    let mut texts = json!({});
    texts[e.query_ref()] = json!(e.source);
    texts[e.toolchain_ref()] = json!(e.toolchain);
    json!({ "model": { "model_id": "m1", "formalism": "lean4", "properties": [e.property()] },
            "smt_files": texts })
}

fn keys(out: &Value) -> Vec<String> {
    let defects = out["defects"].as_array().unwrap().iter();
    let mut keys: Vec<String> = defects
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect();
    keys.sort();
    keys
}

/// 各行の欠陥の key（末尾の `:p1` を除く）が、順序によらず期待とちょうど一致する。
fn assert_defects(rows: Vec<(String, Value, &[&str])>) {
    let mut wrong = Vec::new();
    for (label, input, want) in rows {
        let out = call("check-model", &input);
        assert_conforms(&out, "CheckModelOutput");
        assert_eq!(out["smt_bad"], json!({}), "{label}: SMT として読んだ");
        let got = keys(&out);
        let mut want: Vec<String> = want.iter().map(|k| format!("{k}:p1")).collect();
        want.sort();
        if got != want || out["ok"] != json!(want.is_empty()) {
            wrong.push(format!("{label:?}: 期待 {want:?}、実際 {got:?}"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

#[test]
fn a_well_formed_lean_model_has_no_defect() {
    let mut rows: Vec<(String, Value, &[&str])> = [
        ("Total.lean", "Loom.total_closed"),
        ("Queue.lean", "Loom.steps_bounded"),
        ("Interval.lean", "Loom.bounds_compose"),
    ]
    .map(|(file, theorem)| {
        let input = input(&fixture(file), theorem, &pin(VERSION));
        (file.to_string(), input, &[][..])
    })
    .into();
    // 定理が無い・証明が抜けている本文も、静的には見ない（Lean が決める）
    for source in [
        "theorem other : 1 = 1 := rfl\n",
        "theorem goal : 1 = 2 := by sorry\n",
        "theorem goal : := (\n",
    ] {
        rows.push((source.into(), input(source, "goal", &pin(VERSION)), &[]));
    }
    // モデルの入力がディレクトリに入っていなければ、lean-toolchain も同じ場所
    let mut top = input(GOAL, "goal", &pin(VERSION));
    top["model"]["properties"][0]["query_ref"] = json!("Goal.lean");
    top["smt_files"] = json!({ "Goal.lean": GOAL, "lean-toolchain": pin(VERSION) });
    rows.push(("ディレクトリなし".into(), top, &[]));
    assert_defects(rows);
}

#[test]
fn the_query_is_one_lean_file_with_a_text() {
    let with = |edit: &dyn Fn(&mut Value)| {
        let mut i = input(GOAL, "goal", &pin(VERSION));
        edit(&mut i);
        i
    };
    let query = Example::proved("p1").query_ref();
    let other = query.replace("Goal.lean", "Goal.txt");
    assert_defects(vec![
        (
            "本文が無い".into(),
            with(&|i| {
                i["smt_files"].as_object_mut().unwrap().remove(&query);
            }),
            &["lean-query"],
        ),
        (
            ".lean でない".into(),
            with(&|i| {
                i["model"]["properties"][0]["query_ref"] = json!(other);
                i["smt_files"][&other] = json!(GOAL);
            }),
            &["lean-query"],
        ),
    ]);
    // query_ref が無いと lean-toolchain の場所も決まらないので、ほかの欠陥は決めない
    let missing = with(&|i| {
        let p = i["model"]["properties"][0].as_object_mut().unwrap();
        p.remove("query_ref");
    });
    let got = keys(&call("check-model", &missing));
    assert!(got.contains(&"lean-query:p1".to_string()), "{got:?}");
}

#[test]
fn the_toolchain_is_a_file_next_to_the_query_with_one_fixed_version() {
    const BAD: &[&str] = &["lean-toolchain"];
    let rows: [(&str, &[&str]); 18] = [
        ("leanprover/lean4:v4.36.0\n", &[]),
        ("leanprover/lean4:v4.36.0", &[]),
        ("leanprover/lean4:v4.37.0-rc1\n", &[]),
        ("leanprover/lean4:v10.0.12-rc12\n", &[]),
        ("", BAD),
        ("stable\n", BAD),
        ("leanprover/lean4:stable\n", BAD),
        ("leanprover/lean4:nightly-2026-12-01\n", BAD),
        ("leanprover/lean4:4.36.0\n", BAD),
        ("v4.36.0\n", BAD),
        ("leanprover/lean4:v4.36\n", BAD),
        ("leanprover/lean4:v4.36.0.1\n", BAD),
        ("leanprover/lean4:v4.36.x\n", BAD),
        ("leanprover/lean4:v4.36.0-rc\n", BAD),
        ("leanprover/lean4:v4.36.0-beta1\n", BAD),
        ("someone/lean4:v4.36.0\n", BAD),
        ("leanprover/lean4:v4.36.0/../v4.35.0\n", BAD),
        ("leanprover/lean4:v4.36.0\nleanprover/lean4:v4.35.0\n", BAD),
    ];
    let mut rows: Vec<_> = rows
        .map(|(text, want)| (text.to_string(), input(GOAL, "goal", text), want))
        .into();
    let e = Example::proved("p1");
    let mut absent = input(GOAL, "goal", &pin(VERSION));
    absent["smt_files"] = json!({ e.query_ref(): GOAL });
    rows.push(("無い".into(), absent, BAD));
    // 上の階層のものは、同じディレクトリのものの代わりにならない
    let mut elsewhere = input(GOAL, "goal", &pin(VERSION));
    elsewhere["smt_files"] =
        json!({ e.query_ref(): GOAL, "out/models/m1/lean-toolchain": pin(VERSION) });
    rows.push(("別のディレクトリ".into(), elsewhere, BAD));
    assert_defects(rows);
}

#[test]
fn the_theorem_is_a_plain_qualified_name() {
    const BAD: &[&str] = &["lean-theorem"];
    let rows: [(&str, &[&str]); 16] = [
        ("goal", &[]),
        ("Loom.Queue.steps_bounded'", &[]),
        ("lemma_2.x1", &[]),
        ("", BAD),
        (".goal", BAD),
        ("goal.", BAD),
        ("Loom..goal", BAD),
        ("Loom goal", BAD),
        ("goal ", BAD),
        ("goal-1", BAD),
        ("«goal»", BAD),
        ("定理", BAD),
        ("goal := trivial", BAD),
        ("goal\n#exit", BAD),
        ("goal\n", BAD),
        ("goal/-", BAD),
    ];
    let mut rows: Vec<_> = rows
        .map(|(name, want)| (name.to_string(), input(GOAL, name, &pin(VERSION)), want))
        .into();
    let mut absent = input(GOAL, "goal", &pin(VERSION));
    absent["model"]["properties"][0]
        .as_object_mut()
        .unwrap()
        .remove("lean_theorem");
    rows.push(("欄が無い".into(), absent, BAD));
    assert_defects(rows);
}

#[test]
fn only_init_and_std_are_imported_and_the_kernel_is_not_skipped() {
    const IMPORT: &[&str] = &["lean-import"];
    const KERNEL: &[&str] = &["lean-kernel"];
    let rows: [(&str, &[&str]); 17] = [
        ("import Init\n", &[]),
        ("import Std\n", &[]),
        ("import Init.Data.Nat\nimport Std.Data.HashMap\n", &[]),
        ("import Init import Std\n", &[]),
        // 名前の一部だけが同じ
        ("def prelude_total : Nat := 0\n", &[]),
        ("import Mathlib\n", IMPORT),
        ("import Lean\n", IMPORT),
        ("import Std\nimport Mathlib.Data.Nat.Basic\n", IMPORT),
        ("import Init import Mathlib\n", IMPORT),
        ("/- 説明 -/ import Mathlib\n", IMPORT),
        ("import\n  Mathlib\n", IMPORT),
        ("import Initial\n", IMPORT),
        ("import Stdlib.Data\n", IMPORT),
        ("module\npublic import Lean\n", IMPORT),
        // Init を読まないファイルは、標準の公理と同じ名前の公理を足せる
        ("prelude\n", IMPORT),
        ("set_option debug.skipKernelTC true\n", KERNEL),
        ("set_option debug.skipKernelTC true in\n", KERNEL),
    ];
    assert_defects(
        rows.map(|(head, want)| {
            let source = format!("{head}{GOAL}");
            (
                head.to_string(),
                input(&source, "goal", &pin(VERSION)),
                want,
            )
        })
        .into(),
    );
}

#[test]
fn every_defect_of_a_property_is_reported_together() {
    let source = format!("import Mathlib\nset_option debug.skipKernelTC true\n{GOAL}");
    assert_defects(vec![(
        "4 つが同時に破れる".into(),
        input(&source, "a b", "stable\n"),
        &[
            "lean-toolchain",
            "lean-theorem",
            "lean-import",
            "lean-kernel",
        ],
    )]);
}

/// `plan-skeleton` には `lean-toolchain` を既存の `extra_refs` で渡す。
fn skeleton_check(e: &Example) -> Value {
    let out = call(
        "plan-skeleton",
        &json!({
            "models": [{ "model_id": "m1", "formalism": "lean4", "properties": [{
                "id": e.id, "inventory_property_ids": ["inv-p1"], "query_ref": e.query_ref(),
                "extra_refs": [e.toolchain_ref()], "sanity": [] }] }],
            "partitions": null, "excluded_property_ids": [],
            "targets": [{ "target_id": e.id, "tool_time_limit_seconds": 60, "assumptions": [],
                          "scope": "全ての場合" }] }),
    );
    assert_conforms(&out, "PlanSkeletonOutput");
    out["checks"][0].clone()
}

#[test]
fn the_skeleton_runs_lean_on_the_query_and_the_toolchain() {
    let e = Example::proved("p1");
    let check = skeleton_check(&e);
    assert_eq!(check["adapter"], json!("lean"));
    assert_eq!(
        check["input_refs"],
        json!([e.query_ref(), e.toolchain_ref()])
    );
}

#[test]
fn the_plan_gives_a_lean_check_exactly_its_two_inputs() {
    let e = Example::proved("p1");
    let (query, toolchain) = (e.query_ref(), e.toolchain_ref());
    let check = |refs: Value| {
        let mut check = skeleton_check(&e);
        check["input_refs"] = refs;
        let mut texts =
            json!({ "out/models/m1/lean-toolchain": pin(VERSION), "q/Extra.lean": GOAL });
        texts[&query] = json!(e.source);
        texts[&toolchain] = json!(e.toolchain);
        let facts = json!({ "kind": "parametric_generality", "state_space": "unbounded",
                            "certificate": "none", "smt_expressible": false });
        call(
            "check-plan",
            &json!({
                "plan": { "selection": [{ "property_id": "inv-p1", "facts": facts,
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "lean" }],
                    "chosen": { "tool": "lean", "formalism": "lean4", "guarantee": "無界の証明",
                                "reason_code": "parametric-lean-induction", "reason": "任意の n の帰納" } }],
                    "checks": [check], "sanity": [], "mutations": [] },
                "models": [{ "id": "p1", "model_id": "m1", "inventory_property_ids": ["inv-p1"],
                             "query_ref": query, "extra_refs": [toolchain] }],
                "eligible": ["inv-p1"], "property_ids": ["inv-p1"], "smt_files": texts }),
        )
    };
    for refs in [json!([query, toolchain]), json!([toolchain, query])] {
        let out = check(refs.clone());
        assert_eq!(out["ok"], json!(true), "{refs}: {out}");
    }
    for refs in [
        json!([query]),
        json!([toolchain]),
        json!([query, toolchain, "q/Extra.lean"]),
        json!([query, "out/models/m1/lean-toolchain"]),
    ] {
        let got = keys(&check(refs.clone()));
        assert!(
            got.contains(&"lean-input:prop-p1".to_string()),
            "{refs}: {got:?}"
        );
    }
}
