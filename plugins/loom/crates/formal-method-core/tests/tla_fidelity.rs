//! #390: tla+ の fidelity の確認が、SMT と同じ集約（review-tally → ContractReviews → check-det → aggregate）に乗る。
//! TLC の検査の記録は、実物の出力を返す偽の java で `run-checks` を流して作る。
#![cfg(unix)]
mod common;

use common::isabelle::script;
use common::{MANIFEST_DIR, assert_conforms, call, run_env, temp_path};
use serde_json::{Value, json};
use std::fs;

const NOW: &str = "2026-12-23T00:00:00Z";

fn contract(kind: &str, payload: Value) -> Value {
    json!({
        "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "run-390",
                  "input_digests": [], "created_at": NOW },
        "payload": payload
    })
}

/// tla+ の性質 1 つを `run-checks` で流し、成功した TLC の記録の `end` を返す。
fn tlc_end() -> Value {
    let dir = temp_path("tla-fidelity");
    for sub in ["out/models", "q", "bin"] {
        fs::create_dir_all(dir.join(sub)).unwrap();
    }
    let model = contract(
        "model",
        json!({ "model_id": "m1", "formalism": "tla+", "states": [], "events": [], "transitions": [],
                "queries": [], "properties": [{ "id": "mp1", "query_ref": "q/Spec.tla",
                    "config_ref": "q/Spec.cfg", "tla_property": "Inv" }] }),
    );
    let plan = contract(
        "plan",
        json!({
            "selection": [{ "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                            "reason_code": "finite-tlc", "reason": "状態機械の網羅" } }],
            "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                "adapter": "tlc", "input_refs": ["q/Spec.cfg", "q/Spec.tla"], "expected": "unsat",
                "tool_time_limit_seconds": 30, "depends_on": [] }],
            "sanity": [], "mutations": []
        }),
    );
    for (rel, text) in [
        ("out/models/m1.json", model.to_string()),
        ("out/plan.json", plan.to_string()),
        (
            "q/Spec.tla",
            "---- MODULE Spec ----\nInv == TRUE\n====\n".into(),
        ),
        ("q/Spec.cfg", "SPECIFICATION Spec\nINVARIANT Inv\n".into()),
        ("tla2tools.jar", "PK".into()),
    ] {
        fs::write(dir.join(rel), text).unwrap();
    }
    script(
        &dir.join("bin/java"),
        &format!(
            "for a; do [ \"$a\" = -version ] && {{ echo 'openjdk version \"17.0.9\"' >&2; exit 0; }}; done\n\
             /bin/cat '{MANIFEST_DIR}/tests/fixtures/tlc/ok.out'"
        ),
    );
    let bin = dir.join("bin").display().to_string();
    let out = run_env(
        &["run-checks"],
        &json!({ "state_dir": dir, "now": NOW }).to_string(),
        &[
            ("PATH", &bin),
            ("HOME", &bin),
            ("TLA2TOOLS", &dir.join("tla2tools.jar").to_string_lossy()),
            ("JAVA", ""),
            ("ELAN_HOME", ""),
        ],
    );
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let record: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    fs::remove_dir_all(&dir).unwrap();
    assert_conforms(&record, "ContractChecks");
    assert_eq!(record["payload"]["adapter"], json!("tlc"));
    record["payload"]["end"].clone()
}

/// 検査の `end` と fidelity の確認を集約まで通し、`check-det` と `aggregate` の出力を返す。
fn judge(end: &Value, item_result: &str, findings: &Value) -> (Value, Value) {
    let items = json!([{ "ref": "mp1", "result": item_result }]);
    let tally = call(
        "review-tally",
        &json!({ "items": items, "findings": findings }),
    );
    let review = contract(
        "reviews",
        json!({ "aspect": "fidelity", "reviewer_model": "fixture", "passed_inputs": [], "items": items,
                "findings": findings, "judgments": [], "result": tally["result"] }),
    );
    let valid = call(
        "validate-contract",
        &json!({ "contract": review, "expected_space": "reviews" }),
    );
    assert_eq!(valid["ok"], json!(true), "{valid}");

    let review = &review["payload"];
    let det = call(
        "check-det",
        &json!({ "checks": [{ "id": "c1", "kind": "property", "end": end }],
                 "models": [{ "id": "m1", "property_ids": ["mp1"] }],
                 "reviews": [{ "aspect": review["aspect"], "result": review["result"],
                               "findings": review["findings"] }] }),
    );
    assert_conforms(&det, "CheckDetOutput");
    let holds = json!("成り立つ");
    let agg = call(
        "aggregate",
        &json!({
            "state_dir": common::state_with_empty_plan(),
            "properties": [{ "id": "p1", "facts": {
                "check_verdicts": [det["checks"][0]["verdict"]], "formalizable": true,
                "depends_on_question": false, "correspondence": true,
                "meaning_confirmed": det["meaning"][0]["result"] == holds,
                "deterministic_confirmed": det["confirmations"][0]["result"] == holds,
                "composition_applies": false, "composition_confirmed": false,
                "detection_performed": false, "detection_confirmed": false,
                "alternative_confirmed": false, "no_suitable_tool": false } }],
            "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
            "all_records_saved": true, "detection_unconfirmed": 0,
            "has_counterexample": false, "has_unrunnable": false }),
    );
    assert_conforms(&agg, "AggregateOutput");
    (det, agg)
}

#[test]
fn a_tla_fidelity_review_decides_the_property_in_the_same_way_as_smt() {
    let tlc = tlc_end();
    // z3 が `expected: unsat` の検査に unsat を返したときの終わり方
    let smt = json!({ "started": true, "tool_result": "満たす", "abnormal_exit": false,
                      "unreadable_output": false, "stopped_by": null, "time_limit_hit": null });
    let finding = json!([{ "ref": "mp1", "note": "公平性が出典に無い" }]);
    for (result, findings, verdict, status, stage) in [
        ("成り立つ", json!([]), "検証済み", "完了", Value::Null),
        ("成り立たない", finding, "未確認", "停止", json!("model")),
        ("確認できず", json!([]), "未確認", "停止", Value::Null),
    ] {
        let (det, agg) = judge(&tlc, result, &findings);
        // 検査は成功のまま、確認の結果だけが性質の判定を分ける
        assert_eq!(det["checks"][0]["verdict"], json!("成功"), "{result}");
        let meaning = &det["meaning"][0];
        assert_eq!(meaning["result"], json!(result));
        assert_eq!(meaning["return_to"]["stage"], stage, "{result}");
        assert_eq!(
            agg["properties"][0]["verdict"],
            json!([verdict]),
            "{result}"
        );
        assert_eq!(agg["status"], json!(status), "{result}");
        assert_eq!((det, agg), judge(&smt, result, &findings), "{result}");
    }
}
