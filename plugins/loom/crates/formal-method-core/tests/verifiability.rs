//! #409: モデル化と検証器の実行の前に、検証を妨げる構造を箇所・層・改善案つきで返す。
//! 止めた性質を成功に数えず、直した後の run で元の性質が抜けたことも見つける。
mod common;

use common::{
    assert_conforms, assert_deterministic, assert_input_error_value, call, schema, strs, temp_path,
};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const CODES: [&str; 7] = [
    "invariant_missing",
    "contract_missing",
    "state_space_bound_missing",
    "effects_mixed",
    "nondeterminism_unseparated",
    "shared_state",
    "cyclic_dependency",
];
/// 3 行の仕様と 2 行の実装。
const FILES: [(&str, &str); 2] = [
    ("spec.md", "# 返金\n残高は負にならない\n処理は止まらない\n"),
    ("app.js", "const next = plan(state)\nawait send(next)\n"),
];
const UNMET_PROPERTY: &str = "必要な性質が検証の成功でない";
const UNMET_CONFIRMATION: &str = "確認が終わっていない";

fn workspace() -> PathBuf {
    let ws = temp_path("diagnosis-ws");
    fs::create_dir_all(&ws).unwrap();
    for (name, body) in FILES {
        fs::write(ws.join(name), body).unwrap();
    }
    ws
}

fn intake_input(ws: &Path, state: &Path, run_id: &str, previous: Option<&Path>) -> Value {
    let mut input = json!({ "state_dir": state, "run_id": run_id, "workspace": ws,
        "created_at": "2026-12-25T00:00:00Z",
        "request": { "targets": [{ "id": "t1", "location": "." }],
                     "goals": [{ "id": "g1", "text": "残高が負にならない" }] } });
    if let Some(p) = previous {
        input["previous_state_dir"] = json!(p);
    }
    input
}

/// 受付を済ませ、検査が 0 件の計画を置いた状態空間。
fn begin(ws: &Path, run_id: &str, previous: Option<&Path>) -> PathBuf {
    let dir = temp_path("diagnosis-state");
    let out = call("intake", &intake_input(ws, &dir, run_id, previous));
    assert_eq!(out["ok"], json!(true), "{out}");
    write_plan(&dir, json!([]));
    dir
}

fn state() -> PathBuf {
    begin(&workspace(), "run-1", None)
}

fn manifest(dir: &Path) -> Value {
    let text = fs::read_to_string(dir.join("out/manifest.json")).unwrap();
    serde_json::from_str(&text).unwrap()
}

/// 受付が決めた run_id で契約を置く。
fn write(dir: &Path, rel: &str, kind: &str, payload: Value) {
    let run_id = manifest(dir)["meta"]["run_id"].clone();
    let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind, "run_id": run_id,
        "input_digests": [], "created_at": "2026-12-25T00:00:00Z" }, "payload": payload });
    fs::write(dir.join(rel), doc.to_string()).unwrap();
}

fn write_plan(dir: &Path, checks: Value) {
    let payload = json!({ "selection": [], "checks": checks, "sanity": [], "mutations": [] });
    write(dir, "out/plan.json", "plan", payload);
}

fn inventory_payload(properties: &[(&str, bool)], verifiability: Value) -> Value {
    let properties: Vec<Value> = properties
        .iter()
        .map(|(id, formalizable)| {
            json!({ "id": id, "source_ids": ["e1"], "statement": "性質", "formalizable": formalizable,
                    "nonformal_reason": (!formalizable).then_some("人が確かめる") })
        })
        .collect();
    json!({ "elements": [], "properties": properties, "external_dependencies": [], "questions": [],
            "scanned": [], "verifiability": verifiability })
}

fn write_inventory(dir: &Path, properties: &[(&str, bool)], verifiability: Value) {
    let payload = inventory_payload(properties, verifiability);
    write(dir, "out/inventory.json", "inventory", payload);
}

fn entry(id: &str, gaps: Vec<Value>) -> Value {
    json!({ "property_id": id, "gaps": gaps })
}

/// 形式化できる性質と、その診断を 1 件ずつ持つ inventory を置く。
fn diagnose(dir: &Path, properties: &[(&str, Vec<Value>)]) {
    let ids: Vec<(&str, bool)> = properties.iter().map(|(id, _)| (*id, true)).collect();
    let entries: Vec<Value> = properties
        .iter()
        .map(|(id, gaps)| entry(id, gaps.clone()))
        .collect();
    write_inventory(dir, &ids, json!(entries));
}

fn gap(code: &str, layer: &str, handling: &str) -> Value {
    json!({ "code": code, "layer": layer,
        "source": { "target_id": "t1", "file": "spec.md", "span": "L2-L2" },
        "detail": format!("{code} の詳細"), "improvement": format!("{code} の改善案"),
        "handling": { "kind": handling, "reason": format!("{code} の扱いの理由") } })
}

fn blocked() -> Vec<Value> {
    vec![gap("invariant_missing", "spec", "blocked")]
}

fn facts(kind: &str, state_space: &str, certificate: &str, smt: bool) -> Value {
    json!({ "kind": kind, "state_space": state_space, "certificate": certificate,
            "smt_expressible": smt })
}

fn bound_gap(handling: &str, facts: Value) -> Value {
    let mut g = gap("state_space_bound_missing", "design", handling);
    g["facts"] = facts;
    g
}

fn check(dir: &Path) -> Value {
    let out = call("check-verifiability", &json!({ "state_dir": dir }));
    assert_conforms(&out, "CheckVerifiabilityOutput");
    out
}

fn diagnosis<'a>(properties: &'a Value, id: &str) -> Option<&'a Value> {
    let mut found = properties
        .as_array()
        .unwrap_or_else(|| panic!("診断が配列でない: {properties}"))
        .iter()
        .filter(|p| p["property_id"] == json!(id));
    let first = found.next();
    assert!(found.next().is_none(), "{id} の診断が重複: {properties}");
    first
}

fn assert_diagnosis(properties: &Value, id: &str, status: &str, gaps: Value, previous: Value) {
    let d = diagnosis(properties, id).unwrap_or_else(|| panic!("{id} が無い: {properties}"));
    let expected =
        json!({ "property_id": id, "status": status, "gaps": gaps, "previous": previous });
    assert_eq!(d, &expected);
}

fn assert_no_defects(out: &Value) {
    assert_eq!(out["defects"], json!([]));
    assert_eq!(out["ok"], json!(true));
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

/// 検査を持たず、別手段で確認できた性質。
fn alternative(id: &str) -> Value {
    let mut p = property(id, &[]);
    p["facts"]["formalizable"] = json!(false);
    p["facts"]["alternative_confirmed"] = json!(true);
    p
}

/// `成功` を渡す性質には、当たる検査と記録を置く。無いと、診断によらず `成功` が数えられない。
fn aggregate(dir: &Path, properties: &[Value]) -> Value {
    let succeeded: Vec<&str> = properties
        .iter()
        .filter(|p| strs(&p["facts"]["check_verdicts"]).contains(&"成功".to_string()))
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    common::put_successful_checks(dir, &succeeded);
    let out = call(
        "aggregate",
        &json!({ "state_dir": dir, "properties": properties, "confirmations_unresolved": false,
            "uncovered_combinations": 0, "pending_questions": 0, "all_records_saved": true,
            "detection_unconfirmed": 0, "has_counterexample": false, "has_unrunnable": false }),
    );
    assert_conforms(&out, "AggregateOutput");
    out
}

/// 性質ごとの判定（並びは問わない）と、全体の未達の条件。
fn assert_verdicts(label: &str, out: &Value, expected: &[(&str, &str)], unmet: &[&str]) {
    let mut got: Vec<(String, String)> = out["properties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            let id = p["id"].as_str().unwrap().to_string();
            let success =
                p["verdict"] == json!(["検証済み"]) || p["verdict"] == json!(["別手段で確認済み"]);
            assert_eq!(p["is_success"], json!(success), "{label}: {p}");
            (id, strs(&p["verdict"]).join("・"))
        })
        .collect();
    got.sort();
    let mut expected: Vec<(String, String)> = expected
        .iter()
        .map(|(id, v)| (id.to_string(), v.to_string()))
        .collect();
    expected.sort();
    assert_eq!(got, expected, "{label}");
    assert_eq!(out["unmet"], json!(unmet), "{label}");
    let status = if unmet.is_empty() { "完了" } else { "停止" };
    assert_eq!(out["status"], json!(status), "{label}");
}

fn render(verifiability: Option<&Value>) -> String {
    let mut result = json!({ "status": "停止", "properties": [], "checks": [] });
    if let Some(v) = verifiability {
        result["verifiability"] = v.clone();
    }
    let out = call("render", &json!({ "result": result }));
    out["markdown"].as_str().unwrap().to_string()
}

const SECTION: &str = "## 検証を妨げる構造";

/// 性質の gap の箇所・層・改善案・扱いが、報告の節に全て出ている。
fn assert_rendered(markdown: &str, id: &str, status: &str, gaps: &[Value]) {
    let section = markdown
        .split_once(SECTION)
        .unwrap_or_else(|| panic!("節が無い: {markdown}"))
        .1;
    let section = section.split("\n## ").next().unwrap();
    assert!(section.contains(id), "{id}: {section}");
    assert!(section.contains(status), "{id} の {status}: {section}");
    for g in gaps {
        let s = |v: &Value| v.as_str().unwrap().to_string();
        let source = &g["source"];
        for want in [
            s(&g["code"]),
            s(&g["layer"]),
            format!("{}:{}", s(&source["file"]), s(&source["span"])),
            s(&g["detail"]),
            s(&g["improvement"]),
            s(&g["handling"]["kind"]),
            s(&g["handling"]["reason"]),
        ] {
            assert!(section.contains(&want), "{id} の {want} が無い: {section}");
        }
    }
}

/// Issue の 3 例を、診断 → 集約 → 報告まで通す。
#[test]
fn the_issue_examples_keep_their_place_layer_and_improvement_up_to_the_report() {
    let dir = state();
    let bound = facts("quantity_bound", "unknown", "none", false);
    let safety = facts("safety", "unknown", "none", true);
    let mut mixed = gap("effects_mixed", "impl", "blocked");
    mixed["source"] = json!({ "target_id": "t1", "file": "app.js", "span": "L1-L2" });
    let cases = [
        ("p-invariant", "blocked", blocked()),
        ("p-bound", "blocked", vec![bound_gap("blocked", bound)]),
        ("p-safety", "handled", vec![bound_gap("method", safety)]),
        ("p-effects", "blocked", vec![mixed]),
    ];
    diagnose(&dir, &cases.clone().map(|(id, _, gaps)| (id, gaps)));

    let out = check(&dir);
    assert_no_defects(&out);
    assert_eq!(out["proceed"], json!(["p-safety"]));
    let stopped = json!(["p-invariant", "p-bound", "p-effects"]);
    assert_eq!(out["blocked"], stopped);
    let agg = aggregate(
        &dir,
        &cases.clone().map(|(id, _, _)| property(id, &["成功"])),
    );
    let markdown = render(Some(&agg["verifiability"]));
    for (id, status, gaps) in &cases {
        for diagnosed in [&out["properties"], &agg["verifiability"]] {
            assert_diagnosis(diagnosed, id, status, json!(gaps), Value::Null);
        }
        assert_rendered(&markdown, id, status, gaps);
    }
    assert_deterministic("check-verifiability", &json!({ "state_dir": dir }));
}

/// 分割や手法で扱える性質は進め、止める gap が 1 つでもあれば止める。並びは inventory の順。
#[test]
fn only_a_blocked_gap_stops_a_property() {
    let dir = state();
    let split = || gap("shared_state", "design", "split");
    let method = || gap("nondeterminism_unseparated", "impl", "method");
    let stop = || gap("cyclic_dependency", "design", "blocked");
    let properties = [("z", true), ("y", true), ("x", true), ("w", true)];
    let last = [("n", false), ("a", true)];
    write_inventory(
        &dir,
        &[&properties[..], &last[..]].concat(),
        json!([
            entry("a", vec![stop()]),
            entry("w", vec![]),
            entry("x", vec![split(), stop()]),
            entry("y", vec![method()]),
            entry("z", vec![split(), method()]),
        ]),
    );
    let out = check(&dir);
    // 形式化しない性質 n には診断が要らず、進める性質にも止めた性質にも入らない
    assert_no_defects(&out);
    assert_eq!(out["proceed"], json!(["z", "y", "w"]));
    assert_eq!(out["blocked"], json!(["x", "a"]));
    let listed = &out["properties"];
    assert_diagnosis(
        listed,
        "z",
        "handled",
        json!([split(), method()]),
        json!(null),
    );
    assert_diagnosis(
        listed,
        "x",
        "blocked",
        json!([split(), stop()]),
        json!(null),
    );
    for quiet in ["w", "n"] {
        assert!(diagnosis(listed, quiet).is_none(), "{quiet}: {listed}");
    }
}

/// gap の出典だけを変えた診断。
fn sourced(target: &str, file: &str, span: &str) -> Vec<Value> {
    let mut g = gap("effects_mixed", "impl", "split");
    g["source"] = json!({ "target_id": target, "file": file, "span": span });
    vec![g]
}

/// 行は（inventory の性質、診断、欠陥の key）。
#[test]
fn each_diagnosis_defect_is_named_once() {
    let clean = || entry("p1", vec![]);
    let one = |gaps| json!([entry("p1", gaps)]);
    let mut no_facts = bound_gap("split", json!({}));
    no_facts.as_object_mut().unwrap().remove("facts");
    let mut extra_facts = gap("shared_state", "design", "split");
    extra_facts["facts"] = facts("safety", "small", "none", true);
    let source = &["verifiability-source:p1:effects_mixed"][..];
    let cases: Vec<(&str, Value, &[&str])> = vec![
        ("妨げが無い", json!([clean()]), &[]),
        ("項目が無い", json!([]), &["verifiability-missing:p1"]),
        ("重複", json!([clean(), clean()]), &["verifiability-dup:p1"]),
        (
            "inventory に無い性質",
            json!([clean(), entry("p9", vec![])]),
            &["verifiability-unknown:p9"],
        ),
        ("最後の行", one(sourced("t1", "spec.md", "L1-L3")), &[]),
        ("行の外", one(sourced("t1", "spec.md", "L3-L4")), source),
        (
            "ファイルが無い",
            one(sourced("t1", "no.md", "L1-L1")),
            source,
        ),
        ("対象が無い", one(sourced("t9", "spec.md", "L1-L1")), source),
        (
            "facts が無い",
            one(vec![no_facts]),
            &["verifiability-facts:p1"],
        ),
        (
            "他の code に facts",
            one(vec![extra_facts]),
            &["verifiability-facts:p1"],
        ),
    ];
    let dir = state();
    for (label, verifiability, keys) in cases {
        write_inventory(&dir, &[("p1", true)], verifiability);
        let out = check(&dir);
        assert_defects(label, &out, keys);
    }
}

fn assert_defects(label: &str, out: &Value, keys: &[&str]) {
    let defects = out["defects"].as_array().unwrap();
    let mut got: Vec<&str> = defects.iter().map(|d| d["key"].as_str().unwrap()).collect();
    got.sort_unstable();
    let mut expected = keys.to_vec();
    expected.sort_unstable();
    assert_eq!(got, expected, "{label}: {out}");
    assert_eq!(out["ok"], json!(keys.is_empty()), "{label}");
    for d in defects {
        let kind = d["kind"].as_str().unwrap();
        assert!(["reference", "other"].contains(&kind), "{label}: {d}");
    }
}

/// facts の全ての組。手法があるのに止める診断と、手法が無いのに手法で扱う診断だけが欠陥になる。
#[test]
fn a_bound_diagnosis_agrees_with_the_method_table_for_every_combination_of_facts() {
    let enumerated = |name: &str| strs(&schema()["$defs"][name]["enum"]);
    let mut combinations = Vec::new();
    for kind in enumerated("PropertyKind") {
        for space in enumerated("StateSpaceSize") {
            for certificate in enumerated("Certificate") {
                for smt in [true, false] {
                    combinations.push(facts(&kind, &space, &certificate, smt));
                }
            }
        }
    }
    let ids: Vec<String> = (0..combinations.len()).map(|i| format!("c{i}")).collect();
    let asked: Vec<Value> = ids
        .iter()
        .zip(&combinations)
        .map(|(id, f)| {
            let mut asked = f.clone();
            asked["id"] = json!(id);
            asked
        })
        .collect();
    let selected = call("select-method", &json!({ "properties": asked }));
    let selections = selected["selections"].as_array().unwrap();
    let (without, with): (Vec<&Value>, Vec<&Value>) =
        selections.iter().partition(|s| s["formalism"].is_null());
    assert!(!with.is_empty() && !without.is_empty(), "{selected}");
    let keys = |prefix: &str, of: &[&Value]| -> Vec<String> {
        of.iter()
            .map(|s| format!("{prefix}:{}", s["property_id"].as_str().unwrap()))
            .collect()
    };

    let dir = state();
    for (handling, expected) in [
        ("blocked", keys("verifiability-has-method", &with)),
        ("method", keys("verifiability-no-method", &without)),
        ("split", vec![]),
    ] {
        let properties: Vec<(&str, Vec<Value>)> = ids
            .iter()
            .zip(&combinations)
            .map(|(id, f)| (id.as_str(), vec![bound_gap(handling, f.clone())]))
            .collect();
        diagnose(&dir, &properties);
        let expected: Vec<&str> = expected.iter().map(String::as_str).collect();
        assert_defects(handling, &check(&dir), &expected);
    }
}

/// 契約が受け付ける code・layer・扱いの全てと、契約に合わない診断。
#[test]
fn the_inventory_contract_requires_a_complete_diagnosis() {
    let valid = |payload: &Value| {
        let contract = json!({ "meta": { "schema_version": "1", "contract_kind": "inventory",
            "run_id": "run-1", "input_digests": [], "created_at": "2026-12-25T00:00:00Z" },
            "payload": payload });
        let input = json!({ "contract": contract, "expected_space": "inventory" });
        call("validate-contract", &input)["ok"] == json!(true)
    };
    let with = |g: Value| inventory_payload(&[("p1", true)], json!([entry("p1", vec![g])]));
    for code in CODES {
        for layer in ["spec", "design", "impl"] {
            for handling in ["blocked", "split", "method"] {
                let label = format!("{code}・{layer}・{handling}");
                assert!(valid(&with(gap(code, layer, handling))), "{label}");
            }
        }
    }
    let base = || gap("shared_state", "design", "split");
    assert!(!valid(&with(gap("other", "design", "split"))), "code");
    assert!(!valid(&with(gap("shared_state", "test", "split"))), "layer");
    assert!(!valid(&with(gap("shared_state", "design", "skip"))), "扱い");
    for pointer in ["/detail", "/improvement", "/handling/reason"] {
        let mut g = base();
        *g.pointer_mut(pointer).unwrap() = json!("");
        assert!(!valid(&with(g)), "空の {pointer}");
    }
    for key in [
        "code",
        "layer",
        "source",
        "detail",
        "improvement",
        "handling",
    ] {
        let mut g = base();
        g.as_object_mut().unwrap().remove(key);
        assert!(!valid(&with(g)), "{key} が無い");
    }
    let mut old = inventory_payload(&[("p1", true)], json!([]));
    old.as_object_mut().unwrap().remove("verifiability");
    assert!(!valid(&old), "verifiability が無い");
}

/// 契約に合わない inventory: JSON でない、契約でない、診断の欄が無い。
fn broken_inventories() -> [String; 3] {
    let dir = state();
    diagnose(&dir, &[("p1", vec![])]);
    let text = fs::read_to_string(dir.join("out/inventory.json")).unwrap();
    let mut old: Value = serde_json::from_str(&text).unwrap();
    old["payload"]
        .as_object_mut()
        .unwrap()
        .remove("verifiability");
    ["{".into(), "{}".into(), old.to_string()]
}

#[test]
fn check_verifiability_rejects_a_state_it_cannot_read() {
    let dir = state();
    diagnose(&dir, &[("p1", vec![])]);
    assert_no_defects(&check(&dir));
    let input = json!({ "state_dir": dir });
    let mut unknown = input.clone();
    unknown["extra"] = json!(1);
    assert_input_error_value("check-verifiability", &unknown);

    let broken = broken_inventories();
    for (rel, bodies) in [
        ("out/inventory.json", &broken[..]),
        ("out/manifest.json", &broken[..2]),
    ] {
        let path = dir.join(rel);
        let original = fs::read(&path).unwrap();
        for body in bodies {
            fs::write(&path, body).unwrap();
            assert_input_error_value("check-verifiability", &input);
        }
        fs::remove_file(&path).unwrap();
        assert_input_error_value("check-verifiability", &input);
        fs::write(&path, original).unwrap();
    }
    assert_no_defects(&check(&dir));
}

#[cfg(unix)]
mod gate {
    use super::*;
    use common::run;
    use std::os::unix::fs::PermissionsExt;

    /// c1 が p1、c2 が p2 を確かめる計画と、起動しただけで（`-version` でも）印を残す偽の z3。
    fn runnable() -> PathBuf {
        let dir = state();
        fs::create_dir_all(dir.join("out/models")).unwrap();
        let script = format!(
            "#!/bin/sh\necho run >> '{}'\n[ \"$1\" = -version ] && {{ echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }}\n/bin/cat >/dev/null\necho unsat\n",
            dir.join("z3-runs").display()
        );
        let z3 = dir.join("fake-z3.sh");
        fs::write(&z3, script).unwrap();
        fs::set_permissions(&z3, fs::Permissions::from_mode(0o755)).unwrap();
        let mut properties = Vec::new();
        let mut checks = Vec::new();
        for (c, mp, p) in [("c1", "mp1", "p1"), ("c2", "mp2", "p2")] {
            put_query(&dir, c, "false");
            let query = format!("{c}.smt2");
            properties.push(json!({ "id": mp, "inventory_property_ids": [p], "query_ref": query }));
            checks.push(
                json!({ "id": c, "kind": "property", "target_id": mp, "model_id": "m1",
                "inventory_property_ids": [p], "input_refs": [query], "expected": "unsat",
                "tool_time_limit_seconds": 10, "depends_on": [] }),
            );
        }
        let model = json!({ "model_id": "m1", "formalism": "smt-lib", "states": [], "events": [],
            "transitions": [], "queries": [], "properties": properties });
        write(&dir, "out/models/m1.json", "model", model);
        write_plan(&dir, json!(checks));
        dir
    }

    fn put_query(dir: &Path, id: &str, term: &str) {
        let query = format!("(assert (! {term} :named g))\n(check-sat)\n");
        fs::write(dir.join(format!("{id}.smt2")), query).unwrap();
    }

    fn input(dir: &Path, only: Option<&str>) -> Value {
        let mut input = json!({ "state_dir": dir, "executable_override": dir.join("fake-z3.sh") });
        if let Some(id) = only {
            input["only_check_ids"] = json!([id]);
        }
        input
    }

    fn assert_runs_both(label: &str, dir: &Path) {
        let mut forced = input(dir, None);
        forced["force"] = json!(true);
        let out = call("run-checks", &forced);
        let executed: Vec<&Value> = out["executed"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| &e["check_id"])
            .collect();
        assert_eq!(executed, [&json!("c1"), &json!("c2")], "{label}: {out}");
        assert!(dir.join("z3-runs").exists(), "{label}");
    }

    /// 検証器を起動せず、入力が変わって古くなった記録も消さずに拒む。返すのは stderr。
    fn assert_refused(label: &str, dir: &Path, only: Option<&str>) -> String {
        let marker = dir.join("z3-runs");
        fs::remove_file(&marker).unwrap_or_default();
        let record = |id: &str| fs::read(dir.join(format!("out/checks/{id}.json"))).ok();
        let before = ["c1", "c2"].map(record);
        assert!(before.iter().all(Option::is_some), "{label}: 記録が無い");
        let out = run(&["run-checks"], &input(dir, only).to_string());
        assert_eq!(out.code, Some(2), "{label}: {}", out.stdout);
        assert_eq!(out.stdout, "", "{label}");
        assert!(!marker.exists(), "{label}: 検証器を起動した");
        assert!(
            ["c1", "c2"].map(record) == before,
            "{label}: 記録が変わった"
        );
        out.stderr
    }

    #[test]
    fn run_checks_refuses_a_plan_with_a_blocked_property_before_touching_anything() {
        let dir = runnable();
        assert_runs_both("inventory が無い", &dir);
        // 計画に無い性質だけが止まっていて、計画の性質は分割で扱える
        let split = vec![gap("shared_state", "design", "split")];
        let runnable = [("p1", split), ("p2", vec![]), ("p9", blocked())];
        diagnose(&dir, &runnable);
        assert_runs_both("計画に無い性質が blocked", &dir);

        // 関門が後ろにあれば、古くなった c1 の記録が消える
        put_query(&dir, "c1", "(and false false)");
        diagnose(&dir, &[("p1", vec![]), ("p2", blocked())]);
        for only in [None, Some("c1")] {
            let label = format!("p2 が blocked（only: {only:?}）");
            let stderr = assert_refused(&label, &dir, only);
            for want in ["p2", "excluded_property_ids", "blocked"] {
                assert!(stderr.contains(want), "{label}: {want}: {stderr}");
            }
        }
        // 診断を飛ばした性質も、検証器まで進めない
        let undiagnosed = [("p1", true), ("p2", true)];
        for (label, properties) in [
            ("p2 の診断が無い", &undiagnosed[..]),
            ("p2 が inventory に無い", &undiagnosed[..1]),
        ] {
            write_inventory(&dir, properties, json!([entry("p1", vec![])]));
            let stderr = assert_refused(label, &dir, None);
            for want in ["p2", "check-verifiability"] {
                assert!(stderr.contains(want), "{label}: {want}: {stderr}");
            }
        }
        for body in broken_inventories() {
            fs::write(dir.join("out/inventory.json"), &body).unwrap();
            assert_refused(&body, &dir, None);
        }
        // 事実でない箇所を示す診断も、扱える妨げとして通さない
        diagnose(
            &dir,
            &[("p1", sourced("t1", "no.md", "L1-L1")), ("p2", vec![])],
        );
        let stderr = assert_refused("箇所が manifest に無い", &dir, None);
        for want in ["no.md", "check-verifiability"] {
            assert!(stderr.contains(want), "{want}: {stderr}");
        }
        diagnose(&dir, &runnable);
        assert_runs_both("直した後", &dir);
    }

    /// p2 を `inventory_property_ids` で名指ししない検査も、対象のモデルの性質から p2 のものと分かる。
    #[test]
    fn run_checks_finds_a_blocked_property_that_the_plan_does_not_name() {
        let dir = runnable();
        assert_runs_both("inventory が無い", &dir);
        diagnose(&dir, &[("p1", vec![]), ("p2", blocked())]);
        let text = fs::read_to_string(dir.join("out/plan.json")).unwrap();
        let plan: Value = serde_json::from_str(&text).unwrap();
        let checks = &plan["payload"]["checks"];
        let mut no_ids = checks[1].clone();
        no_ids
            .as_object_mut()
            .unwrap()
            .remove("inventory_property_ids");
        let mut other_ids = checks[1].clone();
        other_ids["inventory_property_ids"] = json!(["p1"]);
        let mut unknown = no_ids.clone();
        unknown["target_id"] = json!("mp9");
        let sanity = json!({ "id": "s2", "model_property_id": "mp2", "input_refs": ["c2.smt2"],
            "expected": "sat" });
        let mutation = json!({ "id": "m2", "property_id": "mp2", "detector_check_id": "c1",
            "mutation_ref": "c2.smt2", "expected_violation": "sat" });
        for (label, second, sanity, mutations, want) in [
            ("ids が無い", Some(no_ids), json!([]), json!([]), "p2"),
            ("別の ids", Some(other_ids), json!([]), json!([]), "p2"),
            ("対象が無い", Some(unknown), json!([]), json!([]), "c2"),
            ("sanity", None, json!([sanity]), json!([]), "p2"),
            ("変異", None, json!([]), json!([mutation]), "p2"),
        ] {
            let checks: Vec<Value> = [checks[0].clone()].into_iter().chain(second).collect();
            let payload = json!({ "selection": [], "checks": checks, "sanity": sanity,
                "mutations": mutations });
            write(&dir, "out/plan.json", "plan", payload);
            let stderr = assert_refused(label, &dir, None);
            assert!(stderr.contains(want), "{label}: {stderr}");
        }
    }
}

/// 止めた性質は、事実が全て真でも検査が成功していても成功にしない。成功でない判定があればそれを残す。
#[test]
fn aggregate_never_counts_a_blocked_property_as_a_success() {
    let mut no_tool = property("p1", &[]);
    no_tool["facts"]["no_suitable_tool"] = json!(true);
    let mut no_tool_success = no_tool.clone();
    no_tool_success["facts"]["check_verdicts"] = json!(["成功"]);
    for (label, given, verdict) in [
        ("成功", property("p1", &["成功"]), "未確認"),
        ("判定が無い", property("p1", &[]), "未確認"),
        ("手法が無い", no_tool, "未実行"),
        ("手法が無いのに成功", no_tool_success, "未確認"),
        ("別手段", alternative("p1"), "未確認"),
        (
            "時間切れ",
            property("p1", &["成功", "時間切れ"]),
            "時間切れ",
        ),
        (
            "2 つの判定",
            property("p1", &["未実行", "反例"]),
            "反例・未実行",
        ),
    ] {
        let dir = state();
        diagnose(&dir, &[("p1", blocked()), ("p2", vec![])]);
        let out = aggregate(&dir, &[given, property("p2", &["成功"])]);
        // 止めた性質が混ざっても、隣の性質は検証済みのまま
        let expected = [("p1", verdict), ("p2", "検証済み")];
        assert_verdicts(label, &out, &expected, &[UNMET_PROPERTY]);
        let listed = &out["verifiability"];
        assert_diagnosis(listed, "p1", "blocked", json!(blocked()), Value::Null);
        assert!(diagnosis(listed, "p2").is_none(), "{label}: {listed}");
    }
}

/// 形式化の可否は inventory が正本。入力で形式化しないことにしても、別手段の確認では成功にならない。
#[test]
fn aggregate_completes_when_every_gap_is_handled_and_formalized_properties_are_checked() {
    let split = json!([gap("shared_state", "design", "split")]);
    let dir = state();
    diagnose(&dir, &[("p1", split.as_array().unwrap().clone())]);
    let out = aggregate(&dir, &[property("p1", &["成功"])]);
    assert_verdicts("分割", &out, &[("p1", "検証済み")], &[]);
    assert_diagnosis(&out["verifiability"], "p1", "handled", split, Value::Null);
    let given_up = [("p1", "未確認")];
    let out = aggregate(&dir, &[alternative("p1")]);
    assert_verdicts("分割を別手段", &out, &given_up, &[UNMET_PROPERTY]);

    diagnose(&dir, &[("p1", vec![])]);
    let out = aggregate(&dir, &[property("p1", &["成功"])]);
    assert_verdicts("妨げが無い", &out, &[("p1", "検証済み")], &[]);
    assert_eq!(out["verifiability"], json!([]));
    let out = aggregate(&dir, &[alternative("p1")]);
    assert_verdicts("妨げが無いのに別手段", &out, &given_up, &[UNMET_PROPERTY]);
}

/// 渡されなかった性質 p2。対応表の行が全て `範囲外` で、止めてもおらず、前の run で形式化していなかったときだけ除く。
#[test]
fn aggregate_adds_a_property_that_was_left_out() {
    let outside = "範囲外";
    // 列は（p2 の対応表の relation、blocked か、前の run の formalizable、足すか）
    type Case<'a> = (&'a str, Option<&'a [&'a str]>, bool, Option<bool>, bool);
    let cases: [Case; 9] = [
        ("対応表が無い", None, false, None, true),
        ("行が無い", Some(&[]), false, None, true),
        ("範囲外だけ", Some(&[outside, outside]), false, None, false),
        (
            "範囲外と形式化",
            Some(&[outside, "形式化"]),
            false,
            None,
            true,
        ),
        ("対応なし", Some(&["対応なし"]), false, None, true),
        ("blocked", None, true, None, true),
        ("blocked かつ範囲外", Some(&[outside]), true, None, true),
        (
            "前は形式化した範囲外",
            Some(&[outside]),
            false,
            Some(true),
            true,
        ),
        (
            "前も形式化しない範囲外",
            Some(&[outside]),
            false,
            Some(false),
            false,
        ),
    ];
    let ws = workspace();
    for (label, relations, is_blocked, formalized, added) in cases {
        let first = formalized.map(|formalizable| {
            let dir = begin(&ws, "run-0", None);
            let entries = json!([entry("p2", vec![])]);
            write_inventory(&dir, &[("p2", formalizable)], entries);
            dir
        });
        let previous = formalized.map_or(Value::Null, |f| before(f, false));
        let dir = begin(&ws, "run-1", first.as_deref());
        let gaps = if is_blocked { blocked() } else { vec![] };
        write_inventory(
            &dir,
            &[("p1", true), ("p2", formalized.unwrap_or(true))],
            json!([entry("p1", vec![]), entry("p2", gaps.clone())]),
        );
        if let Some(relations) = relations {
            let mut rows = vec![json!({ "row_id": "r0", "property_id": "p1",
                "relation": "形式化", "model_element": "mp1" })];
            rows.extend(relations.iter().enumerate().map(|(i, relation)| {
                json!({ "row_id": format!("r{}", i + 1), "property_id": "p2",
                        "relation": relation, "model_element": null })
            }));
            write(&dir, "out/mapping.json", "mapping", json!({ "rows": rows }));
        }
        let out = aggregate(&dir, &[property("p1", &["成功"])]);
        let listed = &out["verifiability"];
        if !added {
            assert_verdicts(label, &out, &[("p1", "検証済み")], &[]);
            assert_eq!(listed, &json!([]), "{label}");
            // 同じ行を持っていても、契約に合わない対応表では除かない
            let path = dir.join("out/mapping.json");
            let text = fs::read_to_string(&path).unwrap();
            let mut off_contract: Value = serde_json::from_str(&text).unwrap();
            off_contract["payload"]["extra"] = json!(1);
            for body in ["{".to_string(), off_contract.to_string()] {
                fs::write(&path, &body).unwrap();
                let out = aggregate(&dir, &[property("p1", &["成功"])]);
                let expected = [("p1", "検証済み"), ("p2", "未確認")];
                assert_verdicts(&body, &out, &expected, &[UNMET_PROPERTY]);
                let listed = &out["verifiability"];
                assert_diagnosis(listed, "p2", "omitted", json!([]), previous.clone());
            }
            continue;
        }
        let expected = [("p1", "検証済み"), ("p2", "未確認")];
        assert_verdicts(label, &out, &expected, &[UNMET_PROPERTY]);
        let status = if is_blocked { "blocked" } else { "omitted" };
        assert_diagnosis(listed, "p2", status, json!(gaps), previous);
    }
}

/// 診断と照らせなければ、抜けた性質を見落とすので、検査の判定の有無によらず完了にしない。
#[test]
fn aggregate_stops_without_a_readable_inventory_or_manifest() {
    let [not_json, not_contract, old] = broken_inventories().map(Some);
    for (rel, body) in [
        ("out/inventory.json", None),
        ("out/inventory.json", not_json.clone()),
        ("out/inventory.json", not_contract.clone()),
        ("out/inventory.json", old),
        ("out/manifest.json", None),
        ("out/manifest.json", not_json),
        ("out/manifest.json", not_contract),
    ] {
        let dir = state();
        let properties = [("p1", true), ("p2", false)];
        write_inventory(&dir, &properties, json!([entry("p1", vec![])]));
        match &body {
            Some(text) => fs::write(dir.join(rel), text).unwrap(),
            None => fs::remove_file(dir.join(rel)).unwrap(),
        }
        let label = format!("{rel}: {body:?}");
        let judged = aggregate(&dir, &[property("p1", &["成功"]), alternative("p2")]);
        let expected = [("p1", "検証済み"), ("p2", "別手段で確認済み")];
        assert_verdicts(&label, &judged, &expected, &[UNMET_CONFIRMATION]);
        let unjudged = aggregate(&dir, &[alternative("p2")]);
        assert_verdicts(&label, &unjudged, &expected[1..], &[UNMET_CONFIRMATION]);
        for out in [judged, unjudged] {
            assert_eq!(out.get("verifiability"), Some(&Value::Null), "{label}");
        }
    }
}

/// 事実でない箇所を、扱えた妨げとして報告に載せたまま完了にしない。
#[test]
fn aggregate_stops_when_the_diagnosis_has_a_defect() {
    let dir = state();
    let unreal = sourced("t1", "no.md", "L1-L1");
    diagnose(&dir, &[("p1", unreal.clone()), ("p2", vec![])]);
    let given = [property("p1", &["成功"]), property("p2", &["成功"])];
    let out = aggregate(&dir, &given);
    let verified = [("p1", "検証済み"), ("p2", "検証済み")];
    assert_verdicts("箇所が無い", &out, &verified, &[UNMET_CONFIRMATION]);

    // 隣の診断に欠陥があっても、止めた性質は成功にしない
    diagnose(&dir, &[("p1", unreal), ("p2", blocked())]);
    let out = aggregate(&dir, &given);
    let expected = [("p1", "検証済み"), ("p2", "未確認")];
    let unmet = [UNMET_PROPERTY, UNMET_CONFIRMATION];
    assert_verdicts("止めた性質もある", &out, &expected, &unmet);
}

fn previous_of(dir: &Path) -> Value {
    manifest(dir)["payload"]["previous"].clone()
}

fn before(formalizable: bool, blocked: bool) -> Value {
    json!({ "formalizable": formalizable, "blocked": blocked })
}

/// manifest に固定した前の性質が、ちょうど `expected`（並びは問わない）。
fn assert_previous(dir: &Path, expected: &[(&str, bool, bool)]) {
    let sorted = |v: &[Value]| {
        let mut v: Vec<String> = v.iter().map(Value::to_string).collect();
        v.sort();
        v
    };
    let expected: Vec<Value> = expected
        .iter()
        .map(|(id, f, b)| json!({ "id": id, "formalizable": f, "blocked": b }))
        .collect();
    let previous = previous_of(dir);
    let got = previous["properties"].as_array().unwrap();
    assert_eq!(sorted(got), sorted(&expected));
}

/// b は止まっていて、a は妨げが無く、n は形式化しない。
fn first_run(ws: &Path) -> PathBuf {
    let dir = begin(ws, "run-1", None);
    write_inventory(
        &dir,
        &[("b", true), ("a", true), ("n", false)],
        json!([entry("b", blocked()), entry("a", vec![])]),
    );
    dir
}

#[test]
fn a_repaired_property_returns_with_its_previous_state_and_can_complete() {
    let ws = workspace();
    let first = first_run(&ws);
    assert_eq!(previous_of(&first), Value::Null);

    let second = begin(&ws, "run-2", Some(&first));
    let previous = previous_of(&second);
    let recorded = PathBuf::from(previous["state_dir"].as_str().unwrap());
    let real = |p: &Path| fs::canonicalize(p).unwrap();
    assert_eq!(real(&recorded), real(&first));
    assert_eq!(previous["run_id"], json!("run-1"));
    assert_previous(
        &second,
        &[("b", true, true), ("a", true, false), ("n", false, false)],
    );

    let properties = [("b", true), ("a", true), ("n", false)];
    let still = json!([entry("b", blocked()), entry("a", vec![])]);
    write_inventory(&second, &properties, still);
    let out = check(&second);
    let listed = &out["properties"];
    assert_diagnosis(listed, "b", "blocked", json!(blocked()), before(true, true));

    let repaired = json!([entry("b", vec![]), entry("a", vec![])]);
    write_inventory(&second, &properties, repaired);
    let out = check(&second);
    assert_no_defects(&out);
    assert_eq!(out["proceed"], json!(["b", "a"]));
    let given = [
        property("b", &["成功"]),
        property("a", &["成功"]),
        alternative("n"),
    ];
    let agg = aggregate(&second, &given);
    let expected = [
        ("b", "検証済み"),
        ("a", "検証済み"),
        ("n", "別手段で確認済み"),
    ];
    assert_verdicts("直した", &agg, &expected, &[]);
    for listed in [&out["properties"], &agg["verifiability"]] {
        assert_diagnosis(listed, "b", "handled", json!([]), before(true, true));
        for unchanged in ["a", "n"] {
            assert!(diagnosis(listed, unchanged).is_none(), "{listed}");
        }
    }
}

/// 元の性質が消えるか、形式化しない性質に変わったら、残りが全て成功でも停止する。
#[test]
fn a_property_that_disappeared_or_was_given_up_is_dropped() {
    let ws = workspace();
    let first = first_run(&ws);
    // 行は（今の性質、集約に渡す性質、抜けた性質とその前の状態）
    let cases = [
        (
            "b が無い",
            vec![("a", true), ("n", false)],
            vec![property("a", &["成功"]), alternative("n")],
            ("b", before(true, true)),
            vec![
                ("a", "検証済み"),
                ("b", "未確認"),
                ("n", "別手段で確認済み"),
            ],
        ),
        (
            "a を形式化しない",
            vec![("b", true), ("a", false), ("n", false)],
            vec![property("b", &["成功"]), alternative("a"), alternative("n")],
            ("a", before(true, false)),
            vec![
                ("a", "未確認"),
                ("b", "検証済み"),
                ("n", "別手段で確認済み"),
            ],
        ),
        (
            "形式化しない n が無い",
            vec![("b", true), ("a", true)],
            vec![property("b", &["成功"]), property("a", &["成功"])],
            ("n", before(false, false)),
            vec![("a", "検証済み"), ("b", "検証済み"), ("n", "未確認")],
        ),
    ];
    for (label, properties, given, (dropped, previous), verdicts) in cases {
        let dir = begin(&ws, "run-2", Some(&first));
        let formal = properties.iter().filter(|(_, formalizable)| *formalizable);
        let entries: Vec<Value> = formal.map(|(id, _)| entry(id, vec![])).collect();
        write_inventory(&dir, &properties, json!(entries));
        let out = check(&dir);
        // 直せる欠陥ではないので defects には入れない
        assert_no_defects(&out);
        for list in ["proceed", "blocked"] {
            assert!(!strs(&out[list]).contains(&dropped.to_string()), "{label}");
        }
        let agg = aggregate(&dir, &given);
        assert_verdicts(label, &agg, &verdicts, &[UNMET_PROPERTY]);
        for listed in [&out["properties"], &agg["verifiability"]] {
            assert_diagnosis(listed, dropped, "dropped", json!([]), previous.clone());
        }
    }
}

/// b が抜け、c の形式化を外して止まった run を前の run にしても、どちらも抜けたまま残る。戻せば抜けていない。
#[test]
fn a_dropped_property_survives_a_stopped_run_in_between() {
    let ws = workspace();
    let mut previous = first_run(&ws);
    write_inventory(
        &previous,
        &[("b", true), ("a", true), ("c", true), ("n", false)],
        json!([
            entry("b", blocked()),
            entry("a", vec![]),
            entry("c", vec![])
        ]),
    );
    for run_id in ["run-2", "run-3", "run-4"] {
        let dir = begin(&ws, run_id, Some(&previous));
        // a は run-2 から止まる。前の状態は直前の run のものになる
        let a_was_blocked = run_id != "run-2";
        assert_previous(
            &dir,
            &[
                ("b", true, true),
                ("a", true, a_was_blocked),
                ("c", true, false),
                ("n", false, false),
            ],
        );
        let properties = [("a", true), ("c", false), ("n", false)];
        write_inventory(&dir, &properties, json!([entry("a", blocked())]));
        let listed = check(&dir)["properties"].clone();
        assert_diagnosis(&listed, "b", "dropped", json!([]), before(true, true));
        assert_diagnosis(&listed, "c", "dropped", json!([]), before(true, false));
        let given = [property("a", &[]), alternative("c"), alternative("n")];
        let agg = aggregate(&dir, &given);
        let expected = [
            ("a", "未確認"),
            ("b", "未確認"),
            ("c", "未確認"),
            ("n", "別手段で確認済み"),
        ];
        assert_verdicts(run_id, &agg, &expected, &[UNMET_PROPERTY]);
        previous = dir;
    }
    let restored = begin(&ws, "run-5", Some(&previous));
    diagnose(&restored, &[("b", vec![]), ("a", vec![]), ("c", vec![])]);
    let listed = check(&restored)["properties"].clone();
    assert_diagnosis(&listed, "b", "handled", json!([]), before(true, true));
    assert!(diagnosis(&listed, "c").is_none(), "{listed}");
}

#[test]
fn intake_rejects_a_previous_run_it_cannot_compare_with() {
    let ws = workspace();
    let first = first_run(&ws);
    // 対照: 壊す前の前の run は受け付ける
    begin(&ws, "run-2", Some(&first));

    let assert_rejected = |label: &str, previous: &Path| {
        let dir = temp_path("rejected-state");
        let input = intake_input(&ws, &dir, "run-2", Some(previous));
        assert_input_error_value("intake", &input);
        assert!(!dir.join("out/manifest.json").exists(), "{label}");
    };
    assert_rejected("無い", &first.join("absent"));
    let broken = broken_inventories();
    for (rel, bodies) in [
        ("out/inventory.json", &broken[..]),
        ("out/manifest.json", &broken[..2]),
    ] {
        let path = first.join(rel);
        let original = fs::read(&path).unwrap();
        for body in bodies {
            fs::write(&path, body).unwrap();
            assert_rejected(&format!("{rel}: {body}"), &first);
        }
        fs::remove_file(&path).unwrap();
        assert_rejected(&format!("{rel} が無い"), &first);
        fs::write(&path, original).unwrap();
    }

    // 自分自身の state_dir は、別の書き方で指しても拒み、元の契約を書き換えない
    let manifest = fs::read(first.join("out/manifest.json")).unwrap();
    for own in [first.clone(), first.join("out/..")] {
        let input = intake_input(&ws, &first, "run-2", Some(&own));
        assert_input_error_value("intake", &input);
        let now = fs::read(first.join("out/manifest.json")).unwrap();
        assert!(now == manifest, "{}", own.display());
    }
}

#[test]
fn render_has_the_section_only_when_something_was_diagnosed() {
    let gaps = vec![
        gap("contract_missing", "design", "split"),
        gap("cyclic_dependency", "impl", "blocked"),
    ];
    let diagnosed = |id: &str, status: &str, gaps: &[Value]| json!({ "property_id": id, "status": status, "gaps": gaps, "previous": null });
    let listed = json!([
        diagnosed("p-many", "blocked", &gaps),
        diagnosed("p-gone", "dropped", &[]),
        diagnosed("p-left", "omitted", &[]),
        diagnosed("p-fixed", "handled", &[]),
    ]);
    let markdown = render(Some(&listed));
    assert_rendered(&markdown, "p-many", "blocked", &gaps);
    for (id, status) in [
        ("p-gone", "dropped"),
        ("p-left", "omitted"),
        ("p-fixed", "handled"),
    ] {
        assert_rendered(&markdown, id, status, &[]);
    }
    for quiet in [None, Some(json!(null)), Some(json!([]))] {
        let markdown = render(quiet.as_ref());
        assert!(!markdown.contains(SECTION), "{quiet:?}: {markdown}");
    }
}

/// 結果の契約は、集約の `verifiability` をそのまま受け取る（配列・null・無し）。
#[test]
fn the_result_contract_carries_the_diagnosis() {
    let dir = state();
    diagnose(&dir, &[("p1", blocked())]);
    let agg = aggregate(&dir, &[property("p1", &[])]);
    let listed = agg.get("verifiability").cloned();
    assert!(listed.is_some(), "{agg}");
    for verifiability in [None, Some(Value::Null), listed] {
        let mut payload = json!({ "status": "停止", "verified_scope": {}, "properties": [],
            "checks": [], "models": [], "confirmations": { "deterministic": [], "meaning": [],
            "judgments": [] }, "unverified": [], "counterexamples": [], "causes": [],
            "questions": [], "records": {}, "performance": {} });
        if let Some(v) = &verifiability {
            payload["verifiability"] = v.clone();
        }
        write(&dir, "out/result.json", "result", payload);
        let input = json!({ "path": dir.join("out/result.json"), "expected_space": "result" });
        let out = call("validate-contract", &input);
        assert_eq!(out["ok"], json!(true), "{verifiability:?}: {out}");
    }
}
