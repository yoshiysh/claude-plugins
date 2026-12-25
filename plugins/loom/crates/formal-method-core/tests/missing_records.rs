//! 計画にあるのに記録の無い検査は、性質を `検証済み` にせず、`status` の checks を `fresh` にしない。
mod common;

use common::{
    assert_conforms, assert_input_error_value, call, put_models_of_plan, strs, temp_path,
};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

fn state_dir() -> PathBuf {
    let dir = temp_path("missing-records");
    fs::create_dir_all(dir.join("out/checks")).unwrap();
    dir
}

fn write(dir: &Path, rel: &str, kind: &str, payload: Value) {
    let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "r",
        "input_digests": [], "created_at": "2026-12-24T00:00:00Z" }, "payload": payload });
    fs::write(dir.join(rel), doc.to_string()).unwrap();
}

fn check(id: &str, kind: &str, target: &str, properties: &[&str], depends_on: &[&str]) -> Value {
    json!({ "id": id, "kind": kind, "target_id": target, "model_id": "m1",
        "inventory_property_ids": properties, "input_refs": [format!("{id}.smt2")],
        "expected": "unsat", "tool_time_limit_seconds": 10, "depends_on": depends_on })
}

fn property_check(id: &str, target: &str, properties: &[&str]) -> Value {
    check(id, "property", target, properties, &[])
}

fn write_plan(dir: &Path, checks: Value, sanity: Value, mutations: Value) {
    let payload =
        json!({ "selection": [], "checks": checks, "sanity": sanity, "mutations": mutations });
    write(dir, "out/plan.json", "plan", payload);
}

/// c1 が p1、c2 が p2 を確かめる計画。
fn write_two_checks(dir: &Path) {
    let checks = json!([
        property_check("c1", "mp1", &["p1"]),
        property_check("c2", "mp2", &["p2"])
    ]);
    write_plan(dir, checks, json!([]), json!([]));
    put_models_of_plan(dir, "smt-lib");
}

fn record_path(id: &str) -> String {
    format!("out/checks/{id}.json")
}

fn success(id: &str) -> Value {
    json!({ "check_id": id, "adapter": "z3", "verdict": "成功", "end": {},
        "evidence_paths": [], "performance": {} })
}

fn record(dir: &Path, id: &str) {
    write(dir, &record_path(id), "checks", success(id));
}

/// 渡した検査の判定のほかは、`検証済み` の条件を全て満たす性質。
fn property(id: &str, verdicts: &[&str]) -> Value {
    json!({ "id": id, "facts": { "check_verdicts": verdicts, "formalizable": true,
        "depends_on_question": false, "correspondence": true, "meaning_confirmed": true,
        "deterministic_confirmed": true, "composition_applies": false,
        "composition_confirmed": false, "detection_performed": false,
        "detection_confirmed": false, "alternative_confirmed": false,
        "no_suitable_tool": false } })
}

fn aggregate_input(dir: &Path, properties: Vec<Value>) -> Value {
    json!({ "state_dir": dir, "properties": properties, "confirmations_unresolved": false,
        "uncovered_combinations": 0, "pending_questions": 0, "all_records_saved": true,
        "detection_unconfirmed": 0, "has_counterexample": false, "has_unrunnable": false })
}

/// 集約の状態・欠けた検査・性質ごとの判定を照らす。
fn assert_aggregate(
    label: &str,
    dir: &Path,
    properties: Vec<Value>,
    (status, missing, verdicts): (&str, &[&str], &[&str]),
) {
    common::write_inventory(dir, &properties);
    let out = call("aggregate", &aggregate_input(dir, properties));
    assert_conforms(&out, "AggregateOutput");
    let got: Vec<String> = out["properties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| strs(&p["verdict"]).join("・"))
        .collect();
    assert_eq!(got, verdicts, "{label}");
    assert_eq!(out["status"], json!(status), "{label}: {out}");
    assert_eq!(out["missing_checks"], json!(missing), "{label}");
}

/// `status` の checks の state と、つないだ problems。
fn checks_status(dir: &Path) -> (String, String) {
    let out = call("status", &json!({ "state_dir": dir }));
    assert_conforms(&out, "StatusOutput");
    let spaces = out["spaces"].as_array().unwrap();
    let checks = spaces.iter().find(|s| s["space"] == "checks").unwrap();
    let state = checks["state"].as_str().unwrap().to_string();
    (state, strs(&checks["problems"]).join("\n"))
}

fn assert_status(label: &str, dir: &Path, state: &str, named: &[&str]) {
    let (got, problems) = checks_status(dir);
    assert_eq!(got, state, "{label}: {problems}");
    for id in named {
        assert!(problems.contains(id), "{label}: {id} が無い: {problems}");
    }
}

/// `run-checks` を実際に流せる状態空間（モデルと偽の z3）。c2 の入力は置かない。
#[cfg(unix)]
fn runnable_state(c2_property: &str) -> (PathBuf, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let dir = state_dir();
    fs::create_dir_all(dir.join("out/models")).unwrap();
    let z3 = dir.join("fake-z3.sh");
    let script = "#!/bin/sh\n[ \"$1\" = -version ] && { echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }\n/bin/cat >/dev/null\necho unsat\n";
    fs::write(&z3, script).unwrap();
    fs::set_permissions(&z3, fs::Permissions::from_mode(0o755)).unwrap();
    write_input(&dir, "c1");
    let model = json!({ "model_id": "m1", "formalism": "smt-lib", "states": [], "events": [],
        "transitions": [], "queries": [], "properties": [
            { "id": "mp1", "inventory_property_ids": ["p1"], "query_ref": "c1.smt2" },
            { "id": "mp2", "inventory_property_ids": [c2_property], "query_ref": "c2.smt2" }] });
    write(&dir, "out/models/m1.json", "model", model);
    let checks = json!([
        property_check("c1", "mp1", &["p1"]),
        property_check("c2", "mp2", &[c2_property])
    ]);
    write_plan(&dir, checks, json!([]), json!([]));
    (dir, z3)
}

#[cfg(unix)]
fn write_input(dir: &Path, id: &str) {
    let query = "(assert (! false :named g))\n(check-sat)\n";
    fs::write(dir.join(format!("{id}.smt2")), query).unwrap();
}

/// 流した検査の (id, 判定)。
#[cfg(unix)]
fn run_checks(dir: &Path, z3: &Path, limit: Value) -> Value {
    let mut input = json!({ "state_dir": dir, "executable_override": z3 });
    let limit = limit.as_object().unwrap().clone();
    input.as_object_mut().unwrap().extend(limit);
    let out = call("run-checks", &input);
    let executed = out["executed"].as_array().unwrap().iter();
    executed
        .map(|e| json!([e["check_id"], e["verdict"]]))
        .collect()
}

/// T1
#[cfg(unix)]
#[test]
fn a_skipped_check_stops_its_property() {
    let (dir, z3) = runnable_state("p1");
    assert_eq!(run_checks(&dir, &z3, json!({})), json!([["c1", "成功"]]));
    assert_status("c2 が skipped", &dir, "missing", &["c2"]);
    let expected: (&str, &[&str], &[&str]) = ("停止", &["c2"], &["未実行"]);
    assert_aggregate(
        "c2 が skipped",
        &dir,
        vec![property("p1", &["成功"])],
        expected,
    );
}

/// T3（絞った実行）
#[cfg(unix)]
#[test]
fn a_limited_run_reaches_verified_after_the_rest_runs() {
    for limit in [
        json!({ "max_checks": 1 }),
        json!({ "only_check_ids": ["c1"] }),
    ] {
        let label = limit.to_string();
        let (dir, z3) = runnable_state("p2");
        write_input(&dir, "c2");
        assert_eq!(run_checks(&dir, &z3, limit), json!([["c1", "成功"]]));
        assert_status(&label, &dir, "missing", &["c2"]);
        let properties = vec![property("p1", &["成功"]), property("p2", &[])];
        let expected: (&str, &[&str], &[&str]) = ("停止", &["c2"], &["検証済み", "未実行"]);
        assert_aggregate(&label, &dir, properties, expected);

        assert_eq!(run_checks(&dir, &z3, json!({})), json!([["c2", "成功"]]));
        assert_status(&label, &dir, "fresh", &[]);
        let properties = vec![property("p1", &["成功"]), property("p2", &["成功"])];
        let expected: (&str, &[&str], &[&str]) = ("完了", &[], &["検証済み", "検証済み"]);
        assert_aggregate(&label, &dir, properties, expected);
    }
}

/// 件数の上限つきで流し直すたびに進み、全ての記録に届く。
#[cfg(unix)]
#[test]
fn repeated_runs_with_max_checks_reach_every_check() {
    let (dir, z3) = runnable_state("p2");
    write_input(&dir, "c2");
    write_input(&dir, "c3");
    let checks = json!([
        property_check("c1", "mp1", &["p1"]),
        property_check("c2", "mp2", &["p2"]),
        property_check("c3", "mp3", &["p2"])
    ]);
    write_plan(&dir, checks, json!([]), json!([]));
    put_models_of_plan(&dir, "smt-lib");
    for (id, state) in [("c1", "missing"), ("c2", "missing"), ("c3", "fresh")] {
        let executed = run_checks(&dir, &z3, json!({ "max_checks": 1 }));
        assert_eq!(executed, json!([[id, "成功"]]));
        assert_status(id, &dir, state, &[]);
    }
}

const PROPERTIES: [&str; 5] = ["p1", "p2", "p3", "p4", "p5"];

/// p1 は 2 つのモデルの性質、p2・p3 は 1 つの検査を共有する。契約は K1(p1) ← K2(p4) ← 合成 C1(p5)。
/// id は計画の順と辞書順が違う。
const PLANNED: [&str; 9] = [
    "prop-z", "prop-b", "prop-s", "prop-4", "prop-5", "k1", "k2", "comp-c1", "sanity-s",
];
const MUTATION: &str = "a-mutation";

fn write_linked_plan(dir: &Path) {
    let checks = json!([
        property_check("prop-z", "mp-z", &["p1"]),
        property_check("prop-b", "mp-b", &["p1"]),
        property_check("prop-s", "mp-s", &["p2", "p3"]),
        property_check("prop-4", "mp-4", &["p4"]),
        property_check("prop-5", "mp-5", &["p5"]),
        check("k1", "contract", "K1", &["p1"], &[]),
        check("k2", "contract", "K2", &["p4"], &["k1"]),
        check("comp-c1", "composition", "C1", &["p5"], &["k2"])
    ]);
    let sanity = json!([{ "id": "sanity-s", "model_property_id": "mp-s",
        "input_refs": ["s.smt2"], "tool_time_limit_seconds": 10 }]);
    let mutations = json!([{ "id": MUTATION, "property_id": "mp-s",
        "detector_check_id": "prop-s", "mutation_ref": "m.smt2", "expected_violation": "sat" }]);
    write_plan(dir, checks, sanity, mutations);
    put_models_of_plan(dir, "smt-lib");
}

/// 行は（欠けた検査、`未実行` になる性質）。ほかの性質は `検証済み` のまま。
fn assert_unrun(cases: &[(&[&str], &[&str])]) {
    let all = || PROPERTIES.map(|p| property(p, &["成功"])).to_vec();
    for (missing, unrun) in cases {
        let label = format!("{missing:?}");
        let dir = state_dir();
        write_linked_plan(&dir);
        for id in PLANNED.iter().chain([&MUTATION]) {
            record(&dir, id);
        }
        assert_status(&label, &dir, "fresh", &[]);
        assert_aggregate(&label, &dir, all(), ("完了", &[], &["検証済み"; 5]));

        for id in *missing {
            fs::remove_file(dir.join(record_path(id))).unwrap();
        }
        assert_status(&label, &dir, "missing", missing);
        let (_, problems) = checks_status(&dir);
        for id in PLANNED.iter().chain([&MUTATION]) {
            let named = problems.contains(id);
            assert_eq!(named, missing.contains(id), "{label}: {id}: {problems}");
        }
        let verdicts = PROPERTIES.map(|p| {
            if unrun.contains(&p) {
                "未実行"
            } else {
                "検証済み"
            }
        });
        assert_aggregate(&label, &dir, all(), ("停止", missing, &verdicts));
    }
}

/// T2。3 行目は `missing_checks` が計画の順であることも見る。
#[test]
fn every_property_of_a_missing_check_is_unrun() {
    assert_unrun(&[
        (&["prop-b"], &["p1"]),
        (&["prop-s"], &["p2", "p3"]),
        (&["prop-z", "prop-4", MUTATION], &["p1", "p2", "p3", "p4"]),
    ]);
}

/// T3b と、T3 の「p2 の合成だけが欠けても p1 は `検証済み` のまま」。
#[test]
fn a_missing_check_reaches_its_dependents_but_not_its_dependencies() {
    assert_unrun(&[
        (&["k1"], &["p1", "p4", "p5"]),
        (&["k2"], &["p4", "p5"]),
        (&["comp-c1"], &["p5"]),
    ]);
}

/// T5。契約だけ・合成だけの欠けは上の表にある。
#[test]
fn a_missing_sanity_or_mutation_counts_like_a_check() {
    assert_unrun(&[(&["sanity-s"], &["p2", "p3"]), (&[MUTATION], &["p2", "p3"])]);
}

/// T4
#[test]
fn aggregate_rejects_a_state_dir_it_cannot_compare_with() {
    let dir = state_dir();
    write_two_checks(&dir);
    record(&dir, "c1");
    record(&dir, "c2");
    let verified = || vec![property("p1", &["成功"])];
    assert_aggregate("対照", &dir, verified(), ("完了", &[], &["検証済み"]));

    let mut no_state_dir = aggregate_input(&dir, verified());
    no_state_dir.as_object_mut().unwrap().remove("state_dir");
    assert_input_error_value("aggregate", &no_state_dir);

    let absent = aggregate_input(&dir.join("absent"), verified());
    assert_input_error_value("aggregate", &absent);

    for plan in broken_plans() {
        fs::write(dir.join("out/plan.json"), plan).unwrap();
        assert_input_error_value("aggregate", &aggregate_input(&dir, verified()));
    }

    fs::remove_file(dir.join("out/plan.json")).unwrap();
    assert_input_error_value("aggregate", &aggregate_input(&dir, verified()));
}

/// 検査を取り出せない計画: JSON でない、契約に合わない、検査の id が重なる、検査の性質の一部が読めない。
fn broken_plans() -> [String; 4] {
    let dir = state_dir();
    let c1 = property_check("c1", "mp1", &["p1"]);
    write_plan(&dir, json!([c1, c1]), json!([]), json!([]));
    let duplicated = fs::read_to_string(dir.join("out/plan.json")).unwrap();
    let mut unreadable = c1;
    unreadable["inventory_property_ids"] = json!(["p1", 1]);
    write_plan(&dir, json!([unreadable]), json!([]), json!([]));
    let unreadable = fs::read_to_string(dir.join("out/plan.json")).unwrap();
    ["{".into(), "{}".into(), duplicated, unreadable]
}

/// T6。値の分かる性質は `未実行` になり、残りは検査の判定で成功になる性質だけが `未実行` になる。
/// 検査が 0 件の `別手段で確認済み` と、当たるか分からない反例は変わらない。
#[test]
fn a_missing_check_without_a_known_property_stops_every_success() {
    let mut no_value = property_check("c2", "mp2", &[]);
    no_value
        .as_object_mut()
        .unwrap()
        .remove("inventory_property_ids");
    // c2 の値は分かるが、c2 を前提にする c3 の値が無い
    let mut dependent = check("c3", "composition", "C1", &[], &["c2"]);
    dependent
        .as_object_mut()
        .unwrap()
        .remove("inventory_property_ids");
    for (rest, p3) in [
        (vec![no_value], "反例"),
        (vec![property_check("c2", "mp2", &["other"])], "反例"),
        (
            vec![property_check("c2", "mp2", &["p3"]), dependent],
            "反例・未実行",
        ),
    ] {
        let label = json!(rest).to_string();
        let dir = state_dir();
        let c1 = property_check("c1", "mp1", &["p1"]);
        let checks = [vec![c1], rest].concat();
        write_plan(&dir, json!(checks), json!([]), json!([]));
        put_models_of_plan(&dir, "smt-lib");
        record(&dir, "c1");
        record(&dir, "c3");
        let properties = || {
            let mut alternative = property("p2", &[]);
            alternative["facts"]["formalizable"] = json!(false);
            alternative["facts"]["alternative_confirmed"] = json!(true);
            let refuted = property("p3", &["反例"]);
            vec![property("p1", &["成功"]), alternative, refuted]
        };
        let expected: (&str, &[&str], &[&str]) =
            ("停止", &["c2"], &["未実行", "別手段で確認済み", p3]);
        assert_aggregate(&label, &dir, properties(), expected);
        // 全ての性質が成功でも、全体は完了にならない
        let alternative = vec![properties()[1].clone()];
        let expected: (&str, &[&str], &[&str]) = ("停止", &["c2"], &["別手段で確認済み"]);
        assert_aggregate(&label, &dir, alternative, expected);

        record(&dir, "c2");
        let expected: (&str, &[&str], &[&str]) =
            ("停止", &[], &["検証済み", "別手段で確認済み", "反例"]);
        assert_aggregate(&label, &dir, properties(), expected);
    }
}

/// T7。計画の前に止まった run も、停止の結果を組み立てられる。
#[test]
fn a_run_stopped_before_its_checks_can_be_aggregated() {
    let dir = state_dir();
    let unchecked = || vec![property("p1", &[])];
    assert_aggregate("計画が無い", &dir, unchecked(), ("停止", &[], &["未確認"]));

    // 前の run の計画が残っている
    write_two_checks(&dir);
    let out = call("aggregate", &aggregate_input(&dir, unchecked()));
    assert_eq!(out["status"], json!("停止"), "{out}");
}

/// 判定を渡さなければ、計画を照らせなくても停止の結果を組み立てられる。
#[test]
fn a_run_whose_plan_cannot_be_compared_stops_without_verdicts() {
    let mut alternative = property("p1", &[]);
    alternative["facts"]["formalizable"] = json!(false);
    alternative["facts"]["alternative_confirmed"] = json!(true);
    let assert_stops = |label: &str, dir: &Path| {
        let out = call(
            "aggregate",
            &aggregate_input(dir, vec![alternative.clone()]),
        );
        assert_conforms(&out, "AggregateOutput");
        assert_eq!(out["status"], json!("停止"), "{label}: {out}");
        assert_eq!(out["missing_checks"], Value::Null, "{label}");
        let verdict = &out["properties"][0]["verdict"];
        assert_eq!(verdict, &json!(["別手段で確認済み"]), "{label}");
    };
    let dir = state_dir();
    assert_stops("ディレクトリが無い", &dir.join("absent"));
    for plan in broken_plans() {
        fs::write(dir.join("out/plan.json"), &plan).unwrap();
        // 停止の理由を、計画と照らせないことだけにする
        common::write_inventory(&dir, std::slice::from_ref(&alternative));
        assert_stops(&plan, &dir);
    }
}

/// T8（壊れた記録）。c1 の記録を壊し、c2 の記録は置かない。
#[test]
fn a_broken_record_is_missing_for_aggregate_and_keeps_its_status() {
    let mut no_verdict = success("c1");
    no_verdict.as_object_mut().unwrap().remove("verdict");
    let cases = [
        ("JSON でない", None, "invalid"),
        ("契約に合わない", Some(no_verdict), "invalid"),
        // 契約には合うので invalid ではなく、c1 の記録が無い
        ("別の検査の記録", Some(success("c9")), "missing"),
    ];
    for (label, payload, state) in cases {
        let dir = state_dir();
        write_two_checks(&dir);
        match payload {
            Some(p) => write(&dir, &record_path("c1"), "checks", p),
            None => fs::write(dir.join(record_path("c1")), "{").unwrap(),
        }
        assert_status(label, &dir, state, &["c1", "c2"]);
        let properties = vec![property("p1", &["成功"]), property("p2", &["成功"])];
        let expected: (&str, &[&str], &[&str]) = ("停止", &["c1", "c2"], &["未実行", "未実行"]);
        assert_aggregate(label, &dir, properties, expected);
    }
}

/// T8（status の優先と、記録が 0 件のとき）
#[test]
fn status_names_missing_checks_in_every_state() {
    let dir = state_dir();
    write_two_checks(&dir);
    assert_status("記録が 0 件", &dir, "missing", &["c1", "c2"]);

    let stale = json!({ "meta": { "schema_version": "1", "contract_kind": "checks", "run_id": "r",
        "input_digests": [{ "contract": "plan", "path": "out/plan.json",
            "digest": format!("sha256:{}", "0".repeat(64)) }],
        "created_at": "2026-12-24T00:00:00Z" }, "payload": success("c1") });
    fs::write(dir.join(record_path("c1")), stale.to_string()).unwrap();
    assert_status("c1 が古い", &dir, "stale", &["c2"]);
}

/// T8（取り出せない計画）と、計画が無いとき。
#[test]
fn status_reports_an_unreadable_plan_as_a_checks_problem() {
    for has_record in [true, false] {
        let dir = state_dir();
        if has_record {
            record(&dir, "c1");
        }
        let without_plan = if has_record { "fresh" } else { "missing" };
        assert_status("計画が無い", &dir, without_plan, &[]);
        for plan in broken_plans() {
            fs::write(dir.join("out/plan.json"), &plan).unwrap();
            let (state, problems) = checks_status(&dir);
            assert_eq!(state, "invalid", "記録 {has_record}: {plan}");
            assert!(!problems.is_empty(), "記録 {has_record}: {plan}");
        }
    }
}
