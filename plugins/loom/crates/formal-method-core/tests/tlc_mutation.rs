//! #474: 性質の変異。`run-checks` が TLC の変異の入力を検出器の検査と入れ替えて流し、違反を検出（`成功`）と
//! 数えることと、`aggregate` が計画と記録から性質ごとの検出能力を導くこと、`unsat` の変異を（z3 でも）根拠にしないことを、CLI の入出力だけで確かめる。
#![cfg(unix)]
mod common;

use common::executable::write_executable;
use common::isabelle::script;
use common::tlc::{fake_tlc_env, real_tlc_or_skip};
use common::{
    MANIFEST_DIR, assert_conforms, call, put_models_of_plan, run_env, strs, temp_path,
    without_container,
};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const AUX: &str = "---- MODULE Aux ----\nHelp == TRUE\n====\n";

/// 偽の java が返す出力（`tests/fixtures/tlc/`）と終了コード。
const VIOLATED: &str = "inv.out\n12\n";
const CLEAN: &str = "ok.out\n0\n";

const CONFIRMED: &str = "検出を確認";
const MISSED: &str = "検出せず";
const UNCONFIRMED: &str = "検出能力未確認";
const UNMET_PROPERTY: &str = "必要な性質が検証の成功でない";

fn fixture(rel: &str) -> String {
    let path = Path::new(MANIFEST_DIR)
        .join("tests/fixtures/tlc/mutation")
        .join(rel);
    fs::read_to_string(path).unwrap()
}

fn put(dir: &Path, rel: &str, body: &str) {
    let path = dir.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

fn contract(dir: &Path, rel: &str, kind: &str, payload: Value) {
    let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "run-474",
        "input_digests": [], "created_at": "2026-12-24T00:00:00Z" }, "payload": payload });
    put(dir, rel, &doc.to_string());
}

/// カウンタの仕様と、その性質 mp1（Inv）のモデルを置いた状態空間。
fn state(label: &str) -> PathBuf {
    let dir = temp_path(label);
    put(&dir, "q/Counter.tla", &fixture("original/Counter.tla"));
    put(&dir, "q/Counter.cfg", &fixture("original/Counter.cfg"));
    put(&dir, "q/Aux.tla", AUX);
    let property = json!({ "id": "mp1", "query_ref": "q/Counter.tla",
        "config_ref": "q/Counter.cfg", "tla_property": "Inv" });
    let model = json!({ "model_id": "m1", "formalism": "tla+", "states": [], "events": [],
        "transitions": [], "queries": [], "properties": [property] });
    contract(&dir, "out/models/m1.json", "model", model);
    dir
}

/// mp1 を確かめる TLC の検査。補助の .tla を最後に置く（最後の入力を置き換える実装では、変異が効かない）。
fn check(id: &str) -> Value {
    json!({ "id": id, "kind": "property", "target_id": "mp1", "model_id": "m1",
        "inventory_property_ids": ["p1"], "adapter": "tlc",
        "input_refs": ["q/Counter.tla", "q/Counter.cfg", "q/Aux.tla"],
        "expected": "unsat", "tool_time_limit_seconds": 60, "depends_on": [] })
}

fn mutation(id: &str, detector: &str, file: &str) -> Value {
    json!({ "id": id, "property_id": "mp1", "detector_check_id": detector,
        "mutation_ref": format!("out/mutations/{id}/{file}"), "expected_violation": "sat" })
}

fn write_plan(dir: &Path, checks: &[Value], mutations: &[Value]) {
    let payload =
        json!({ "selection": [], "checks": checks, "sanity": [], "mutations": mutations });
    contract(dir, "out/plan.json", "plan", payload);
}

/// 変異 `id` の本文を fixture から置く。
fn put_mutation(dir: &Path, id: &str, rel: &str) {
    let file = rel.rsplit('/').next().unwrap();
    put(dir, &format!("out/mutations/{id}/{file}"), &fixture(rel));
}

/// 検査 `id` に偽の java が返すもの。1 行目が出力、2 行目が終了コード、3 行目（任意）が待つ秒数。
fn mode(dir: &Path, id: &str, mode: &str) {
    put(dir, &format!("modes/{id}"), mode);
}

/// 偽の java。作業ディレクトリ名（<検査 id>-<pid>）で出力を分け、流した検査の id を `java-runs` に、
/// 渡された .tla と .cfg を `seen/<検査 id>/` に残す。
fn fake_java(dir: &Path) -> PathBuf {
    let java = dir.join("bin/java");
    let script = r#"#!/bin/sh
for a in "$@"; do
  [ "$a" = -version ] && { echo 'openjdk version "17.0.9" 2023-10-17' >&2; exit 0; }
done
while [ $# -gt 0 ]; do [ "$1" = -config ] && cfg="$2"; shift; done
work="${cfg%/*}"; name="${work##*/}"; id="${name%-*}"
echo "$id" >> "$STATE/java-runs"
/bin/mkdir -p "$STATE/seen/$id"
/bin/cp "$work"/*.tla "$work"/*.cfg "$STATE/seen/$id/"
{ read out; read code; read wait; } < "$STATE/modes/$id"
[ -n "$wait" ] && /bin/sleep "$wait"
/bin/cat "$OUTPUTS/$out"
exit "$code"
"#
    .replace("$STATE", dir.to_str().unwrap())
    .replace("$OUTPUTS", &format!("{MANIFEST_DIR}/tests/fixtures/tlc"));
    fs::create_dir_all(dir.join("bin")).unwrap();
    write_executable(&java, &script);
    java
}

fn run_checks(dir: &Path, extra: Value, envs: &[(&str, &str)]) -> Value {
    let mut input = json!({ "state_dir": dir, "now": "2026-12-24T00:00:01Z" });
    let extra = extra.as_object().unwrap().clone();
    input.as_object_mut().unwrap().extend(extra);
    let out = run_env(&["run-checks"], &input.to_string(), envs);
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, "RunChecksOutput");
    v
}

fn run_fake(dir: &Path, extra: Value) -> Value {
    let java = fake_java(dir);
    put(dir, "tla2tools.jar", "PK");
    let jar = dir.join("tla2tools.jar");
    run_checks(dir, extra, &fake_tlc_env(&java, &jar))
}

fn record_path(id: &str) -> String {
    format!("out/checks/{id}.json")
}

/// TLC で流した記録。変異が z3 で流れると adapter が違う。
fn record(dir: &Path, id: &str) -> Value {
    let bytes = fs::read(dir.join(record_path(id)))
        .unwrap_or_else(|e| panic!("検査 {id} の記録が無い: {e}"));
    let v: Value = serde_json::from_slice(&bytes).unwrap();
    assert_conforms(&v, "ContractChecks");
    assert_eq!(v["payload"]["adapter"], json!("tlc"), "{id}");
    v
}

/// java が起動した検査の id（名前順）。
fn java_runs(dir: &Path) -> Vec<String> {
    let text = fs::read_to_string(dir.join("java-runs")).unwrap_or_default();
    let mut ids: Vec<String> = text.lines().map(String::from).collect();
    ids.sort();
    ids
}

/// 渡した検査の判定と `detection_*` のほかは、`検証済み` の条件を全て満たす性質。
fn property(id: &str, verdicts: &[&str], (performed, confirmed): (bool, bool)) -> Value {
    json!({ "id": id, "facts": { "check_verdicts": verdicts, "formalizable": true,
        "depends_on_question": false, "correspondence": true, "meaning_confirmed": true,
        "deterministic_confirmed": true, "composition_applies": false,
        "composition_confirmed": false, "detection_performed": performed,
        "detection_confirmed": confirmed, "alternative_confirmed": false,
        "no_suitable_tool": false } })
}

fn aggregate(dir: &Path, properties: &[Value], detection_unconfirmed: usize) -> Value {
    common::write_inventory(dir, properties);
    let input = json!({ "state_dir": dir, "properties": properties,
        "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
        "all_records_saved": true, "detection_unconfirmed": detection_unconfirmed,
        "has_counterexample": false, "has_unrunnable": false });
    let out = call("aggregate", &input);
    assert_conforms(&out, "AggregateOutput");
    out
}

/// p1 の (検出能力, 判定, 全体の未達成の条件)。検査の判定は `成功` を渡す。
fn detection_of_p1(dir: &Path) -> (Value, Vec<String>, Vec<String>) {
    let out = aggregate(dir, &[property("p1", &["成功"], (false, false))], 0);
    let p1 = &out["properties"][0];
    (
        p1["detection"].clone(),
        strs(&p1["verdict"]),
        strs(&out["unmet"]),
    )
}

fn detection(status: &str, ids: &[&str]) -> Value {
    json!({ "status": status, "mutation_ids": ids })
}

/// 違反だけが検出（`成功`）、違反なしだけが未検出（`反例`）。ほかの終わり方は検出にも未検出にもならない。
#[test]
fn only_a_violation_counts_as_a_detection() {
    let cases = [
        ("m-violated", "c1", VIOLATED, "成功"),
        ("m-clean", "c1", CLEAN, "反例"),
        ("m-syntax", "c1", "syn.out\n150\n", "実行失敗"),
        ("m-deadlock", "c1", "dead.out\n11\n", "実行失敗"),
        ("m-heap", "c1", "oom.out\n3\n", "実行失敗"),
        ("m-unread-0", "c1", "inv.out\n0\n", "実行失敗"),
        ("m-unread-12", "c1", "ok.out\n12\n", "実行失敗"),
        // 違反を返す前に、検出器の上限（1 秒）で止まる
        ("m-timeout", "c-short", "inv.out\n12\n20\n", "時間切れ"),
    ];
    let dir = state("ends");
    let mut short = check("c-short");
    short["tool_time_limit_seconds"] = json!(1);
    let mutations = cases.map(|(id, detector, _, _)| mutation(id, detector, "Counter.tla"));
    write_plan(&dir, &[check("c1"), short], &mutations);
    mode(&dir, "c1", CLEAN);
    mode(&dir, "c-short", CLEAN);
    for (id, _, output, _) in cases {
        put_mutation(&dir, id, "tla-detected/Counter.tla");
        mode(&dir, id, output);
    }
    run_fake(&dir, json!({}));
    for (id, _, _, verdict) in cases {
        let r = record(&dir, id);
        assert_eq!(r["payload"]["verdict"], json!(verdict), "{id}: {r}");
        assert!(r["payload"]["counterexample"].is_null(), "{id}");
        assert!(java_runs(&dir).contains(&id.to_string()), "{id}");
    }
    assert_eq!(record(&dir, "c1")["payload"]["verdict"], json!("成功"));
}

/// 向きを入れ替えるのは変異だけ。計画の照合を通していない `expected: "sat"` の性質の検査は入れ替えない。
#[test]
fn a_property_check_that_expects_sat_keeps_its_polarity() {
    let dir = state("expected-sat");
    let checks = [("c-violated", VIOLATED), ("c-clean", CLEAN)].map(|(id, output)| {
        mode(&dir, id, output);
        let mut c = check(id);
        c["expected"] = json!("sat");
        c
    });
    write_plan(&dir, &checks, &[]);
    run_fake(&dir, json!({}));
    let verdict = |id| record(&dir, id)["payload"]["verdict"].clone();
    assert_eq!(verdict("c-violated"), json!("反例"));
    assert_eq!(verdict("c-clean"), json!("成功"));
}

/// 変異は、検出器の入力のうち同じ名前の 1 つだけを、並びを変えずに置き換える。指紋には変異の実際のパスが入る。
#[test]
fn a_mutation_replaces_the_detector_input_with_the_same_file_name() {
    let originals = [
        ("Counter.tla", fixture("original/Counter.tla")),
        ("Counter.cfg", fixture("original/Counter.cfg")),
        ("Aux.tla", AUX.to_string()),
    ];
    let mutated = [
        ("m-tla", "Counter.tla", fixture("tla-detected/Counter.tla")),
        ("m-cfg", "Counter.cfg", fixture("cfg-detected/Counter.cfg")),
        ("m-aux", "Aux.tla", AUX.replace("TRUE", "FALSE")),
    ];
    let dir = state("replace");
    let mutations = mutated.each_ref().map(|(id, file, body)| {
        put(&dir, &format!("out/mutations/{id}/{file}"), body);
        mode(&dir, id, VIOLATED);
        mutation(id, "c1", file)
    });
    write_plan(&dir, &[check("c1")], &mutations);
    mode(&dir, "c1", CLEAN);
    run_fake(&dir, json!({}));

    let seen = |id: &str, file: &str| {
        fs::read_to_string(dir.join("seen").join(id).join(file))
            .unwrap_or_else(|e| panic!("{id} の java に {file} が渡っていない: {e}"))
    };
    for (file, original) in &originals {
        assert_eq!(&seen("c1", file), original, "検出器の {file}");
    }
    for (id, replaced, body) in &mutated {
        for (file, original) in &originals {
            let expected = if file == replaced { body } else { original };
            assert_eq!(&seen(id, file), expected, "{id} の {file}");
        }
        let inputs = originals.each_ref().map(|(file, _)| {
            if file == replaced {
                format!("out/mutations/{id}/{file}")
            } else {
                format!("q/{file}")
            }
        });
        let recorded = record(&dir, id);
        let paths: Vec<&str> = recorded["meta"]["input_digests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["path"].as_str().unwrap())
            .collect();
        let contracts = ["out/plan.json", "out/models/m1.json"];
        let expected: Vec<&str> = contracts
            .into_iter()
            .chain(inputs.iter().map(String::as_str))
            .collect();
        assert_eq!(paths, expected, "{id}");
    }
}

/// 性質を検査しなくなる変異と、置き換え先の決まらない変異は、理由つきで飛ばす。計画のほかの検査は流れる。
#[test]
fn a_mutation_that_cannot_test_the_property_is_skipped_with_a_reason() {
    let tla = fixture("original/Counter.tla");
    let cfg = fixture("original/Counter.cfg");
    let cases = [
        (
            "m-no-property",
            "Counter.cfg",
            cfg.replace("INVARIANT Inv\n", ""),
        ),
        (
            "m-extra-property",
            "Counter.cfg",
            cfg.replace("INVARIANT Inv", "INVARIANT Inv Init"),
        ),
        (
            "m-module-name",
            "Counter.tla",
            tla.replace("MODULE Counter", "MODULE Other"),
        ),
        ("m-unsat", "Counter.tla", tla.replace("x < ", "x <= ")),
        ("m-no-input", "Other.tla", tla.clone()),
        ("m-not-tla", "notes.txt", "changed\n".to_string()),
    ];
    let dir = state("refused");
    put(&dir, "q/notes.txt", "note\n");
    let mut c1 = check("c1");
    c1["input_refs"]
        .as_array_mut()
        .unwrap()
        .push(json!("q/notes.txt"));
    let mutations = cases.each_ref().map(|(id, file, body)| {
        put(&dir, &format!("out/mutations/{id}/{file}"), body);
        mode(&dir, id, VIOLATED);
        let mut m = mutation(id, "c1", file);
        if *id == "m-unsat" {
            m["expected_violation"] = json!("unsat");
        }
        m
    });
    write_plan(&dir, &[c1], &mutations);
    mode(&dir, "c1", CLEAN);
    let out = run_fake(&dir, json!({}));

    let skipped: BTreeMap<&str, &str> = out["skipped"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["check_id"].as_str().unwrap(),
                s["reason"].as_str().unwrap(),
            )
        })
        .collect();
    for (id, _, _) in &cases {
        let reason = skipped.get(id);
        assert!(reason.is_some_and(|r| !r.is_empty()), "{id}: {out}");
        assert!(!dir.join(record_path(id)).exists(), "{id}");
    }
    assert_eq!(java_runs(&dir), ["c1"]);
    assert_eq!(record(&dir, "c1")["payload"]["verdict"], json!("成功"));
}

/// 性質の検査の記録には、計画だけで決まること（どの変異が検出能力を決めるか）を書き、変異の結果は書かない。
#[test]
fn the_property_record_names_its_mutations_but_not_their_results() {
    let reasons = [VIOLATED, CLEAN].map(|output| {
        let dir = state("reason");
        let mutations = ["m-b", "m-a"].map(|id| {
            put_mutation(&dir, id, "tla-detected/Counter.tla");
            mode(&dir, id, output);
            mutation(id, "c1", "Counter.tla")
        });
        write_plan(&dir, &[check("c1"), check("c2")], &mutations);
        mode(&dir, "c1", CLEAN);
        mode(&dir, "c2", CLEAN);
        run_fake(&dir, json!({}));
        ["c1", "c2"].map(|id| {
            let r = record(&dir, id);
            let checks = &r["payload"]["performance"]["static_checks"];
            assert_eq!(checks["performed"], json!(false), "{id}");
            checks["reason"].as_str().unwrap().to_string()
        })
    });
    let [with, without] = &reasons[0];
    assert!(with.contains("m-b") && with.contains("m-a"), "{with}");
    assert!(!with.contains("未確認"), "{with}");
    assert!(without.contains("検出能力は未確認"), "{without}");
    assert_eq!(reasons[0], reasons[1], "変異の結果で変わらない");
}

/// 変異だけを書き換えると、古い検出の記録は消え、流し直した結果に替わる。
#[test]
fn a_rewritten_mutation_does_not_keep_its_old_detection() {
    let dir = state("stale");
    put_mutation(&dir, "m1", "tla-detected/Counter.tla");
    write_plan(&dir, &[check("c1")], &[mutation("m1", "c1", "Counter.tla")]);
    mode(&dir, "c1", CLEAN);
    mode(&dir, "m1", VIOLATED);
    run_fake(&dir, json!({}));
    let verified = vec!["検証済み".to_string()];
    let expected = (detection(CONFIRMED, &["m1"]), verified, vec![]);
    assert_eq!(detection_of_p1(&dir), expected);

    put_mutation(&dir, "m1", "tla-undetected/Counter.tla");
    mode(&dir, "m1", CLEAN);
    let out = run_fake(&dir, json!({ "only_check_ids": ["c1"] }));
    assert_eq!(out["reused"], json!(["c1"]), "{out}");
    assert!(!dir.join(record_path("m1")).exists(), "{out}");
    assert_eq!(detection_of_p1(&dir).0, detection(UNCONFIRMED, &["m1"]));

    run_fake(&dir, json!({}));
    let unverified = vec!["未確認".to_string()];
    let unmet = vec![UNMET_PROPERTY.to_string()];
    let expected = (detection(MISSED, &["m1"]), unverified, unmet);
    assert_eq!(detection_of_p1(&dir), expected);
}

/// `max_checks` で変異が残れば未確認。続きを流せば確認になり、全て再利用した回でも同じ値になる。
#[test]
fn a_mutation_left_by_max_checks_is_unconfirmed_until_it_runs() {
    let dir = state("resume");
    put_mutation(&dir, "m1", "tla-detected/Counter.tla");
    write_plan(&dir, &[check("c1")], &[mutation("m1", "c1", "Counter.tla")]);
    mode(&dir, "c1", CLEAN);
    mode(&dir, "m1", VIOLATED);
    for (reused, status, unmet) in [
        (
            json!([]),
            UNCONFIRMED,
            vec![UNMET_PROPERTY.to_string(), UNCONFIRMED.to_string()],
        ),
        (json!(["c1"]), CONFIRMED, vec![]),
        (json!(["c1", "m1"]), CONFIRMED, vec![]),
    ] {
        let out = run_fake(&dir, json!({ "max_checks": 1 }));
        assert_eq!(out["reused"], reused, "{out}");
        let (got, _, got_unmet) = detection_of_p1(&dir);
        assert_eq!(got, detection(status, &["m1"]), "再利用 {reused}");
        assert_eq!(got_unmet, unmet, "再利用 {reused}");
    }
    assert_eq!(java_runs(&dir), ["c1", "m1"]);
}

/// 手で書いた記録。`別の検査の記録` は、契約に合うが `id` の記録ではないもの。
fn write_record(dir: &Path, id: &str, adapter: &str, verdict: &str) {
    let (check_id, verdict) = match verdict {
        "別の検査の記録" => ("c9", "成功"),
        v => (id, v),
    };
    let payload = without_container(json!({ "check_id": check_id, "adapter": adapter,
        "verdict": verdict, "end": {}, "evidence_paths": [], "performance": {} }));
    contract(dir, &record_path(id), "checks", payload);
}

struct Case {
    label: &'static str,
    /// (検査 id, 種別, target_id, 記録の判定)。
    checks: &'static [(
        &'static str,
        &'static str,
        &'static str,
        Option<&'static str>,
    )],
    /// (変異 id, 検出器, 記録の判定)。計画の順。
    mutations: &'static [(&'static str, &'static str, Option<&'static str>)],
    status: &'static str,
    verdict: &'static str,
    unmet: &'static [&'static str],
}

const C1_OK: (&str, &str, &str, Option<&str>) = ("c1", "property", "mp1", Some("成功"));
const BOTH: &[&str] = &[UNMET_PROPERTY, UNCONFIRMED];

const CASES: &[Case] = &[
    Case {
        label: "全て検出",
        checks: &[C1_OK],
        mutations: &[("m-z", "c1", Some("成功")), ("m-a", "c1", Some("成功"))],
        status: CONFIRMED,
        verdict: "検証済み",
        unmet: &[],
    },
    // 変異の `反例` は性質の反例ではない
    Case {
        label: "未検出",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", Some("反例"))],
        status: MISSED,
        verdict: "未確認",
        unmet: &[UNMET_PROPERTY],
    },
    Case {
        label: "元の検査が反例で、変異は検出",
        checks: &[("c1", "property", "mp1", Some("反例"))],
        mutations: &[("m1", "c1", Some("成功"))],
        status: UNCONFIRMED,
        verdict: "反例",
        unmet: BOTH,
    },
    Case {
        label: "元の検査が反例で、変異は未検出",
        checks: &[("c1", "property", "mp1", Some("反例"))],
        mutations: &[("m1", "c1", Some("反例"))],
        status: UNCONFIRMED,
        verdict: "反例",
        unmet: BOTH,
    },
    Case {
        label: "元の検査の記録が無く、変異は検出",
        checks: &[("c1", "property", "mp1", None)],
        mutations: &[("m1", "c1", Some("成功"))],
        status: UNCONFIRMED,
        verdict: "未実行",
        unmet: BOTH,
    },
    Case {
        label: "変異の記録が無い",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", None)],
        status: UNCONFIRMED,
        verdict: "未実行",
        unmet: BOTH,
    },
    Case {
        label: "変異の記録が別の検査のもの",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", Some("別の検査の記録"))],
        status: UNCONFIRMED,
        verdict: "未実行",
        unmet: BOTH,
    },
    Case {
        label: "変異が実行失敗",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", Some("実行失敗"))],
        status: UNCONFIRMED,
        verdict: "未確認",
        unmet: BOTH,
    },
    Case {
        label: "変異が時間切れ",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", Some("時間切れ"))],
        status: UNCONFIRMED,
        verdict: "未確認",
        unmet: BOTH,
    },
    Case {
        label: "変異が未実行",
        checks: &[C1_OK],
        mutations: &[("m1", "c1", Some("未実行"))],
        status: UNCONFIRMED,
        verdict: "未確認",
        unmet: BOTH,
    },
    Case {
        label: "1 つの検査で検出と実行失敗",
        checks: &[C1_OK],
        mutations: &[("m-z", "c1", Some("成功")), ("m-a", "c1", Some("実行失敗"))],
        status: UNCONFIRMED,
        verdict: "未確認",
        unmet: BOTH,
    },
    Case {
        label: "1 つの検査で実行失敗と未検出",
        checks: &[C1_OK],
        mutations: &[("m-z", "c1", Some("実行失敗")), ("m-a", "c1", Some("反例"))],
        status: MISSED,
        verdict: "未確認",
        unmet: &[UNMET_PROPERTY],
    },
    // 変異の無い検査は判定を下げないが、完了にもしない。c2 は c1 と同じ対象でも、変異は検出器にだけ付く
    Case {
        label: "検査 2 つで変異は片方だけ（同じ対象）",
        checks: &[C1_OK, ("c2", "property", "mp1", Some("成功"))],
        mutations: &[("m1", "c1", Some("成功"))],
        status: UNCONFIRMED,
        verdict: "検証済み",
        unmet: &[UNCONFIRMED],
    },
    Case {
        label: "検査 2 つで変異は片方だけ、未検出",
        checks: &[C1_OK, ("c2", "property", "mp2", Some("成功"))],
        mutations: &[("m1", "c1", Some("反例"))],
        status: MISSED,
        verdict: "未確認",
        unmet: &[UNMET_PROPERTY],
    },
    Case {
        label: "検査 2 つで検出と未検出",
        checks: &[C1_OK, ("c2", "property", "mp1", Some("成功"))],
        mutations: &[("m1", "c1", Some("成功")), ("m2", "c2", Some("反例"))],
        status: MISSED,
        verdict: "未確認",
        unmet: &[UNMET_PROPERTY],
    },
    Case {
        label: "契約の検査は対象に数えない",
        checks: &[C1_OK, ("k1", "contract", "K1", Some("成功"))],
        mutations: &[("m1", "c1", Some("成功"))],
        status: CONFIRMED,
        verdict: "検証済み",
        unmet: &[],
    },
];

/// 表の 1 行の計画と記録を置いた状態空間。
fn state_of(case: &Case, adapter: &str) -> PathBuf {
    let dir = temp_path("derive");
    let checks: Vec<Value> = case
        .checks
        .iter()
        .map(|(id, kind, target, _)| {
            let mut c = check_by(id, adapter);
            c["kind"] = json!(kind);
            c["target_id"] = json!(target);
            c
        })
        .collect();
    let mutations: Vec<Value> = case
        .mutations
        .iter()
        .map(|(id, detector, _)| mutation(id, detector, "Counter.tla"))
        .collect();
    write_plan(&dir, &checks, &mutations);
    put_models_of_plan(&dir, formalism_of(adapter));
    let checked = case.checks.iter().map(|(id, _, _, v)| (id, v));
    let recorded = checked.chain(case.mutations.iter().map(|(id, _, v)| (id, v)));
    for (id, verdict) in recorded {
        if let Some(v) = verdict {
            write_record(&dir, id, adapter, v);
        }
    }
    dir
}

/// `adapter` が流す mp1 の検査。z3 の性質の検査の入力は query 1 つだけ。
fn check_by(id: &str, adapter: &str) -> Value {
    let mut c = check(id);
    c["adapter"] = json!(adapter);
    if adapter == "z3" {
        c["input_refs"] = json!(["q/c1.smt2"]);
    }
    c
}

/// 検査の adapter に合うモデルの手法。
fn formalism_of(adapter: &str) -> &'static str {
    if adapter == "z3" { "smt-lib" } else { "tla+" }
}

fn mutation_ids(case: &Case) -> Vec<&'static str> {
    case.mutations.iter().map(|(id, _, _)| *id).collect()
}

/// 判定を渡した性質に変異があれば、検出能力は計画と記録だけで決まる。検証器にも、入力の `detection_*` にも依らない。
#[test]
fn detection_is_derived_from_the_plan_and_the_records() {
    for case in CASES {
        for adapter in ["tlc", "z3"] {
            let dir = state_of(case, adapter);
            // 記録の無い検査も、判定が空だから未確認になるのでないよう `成功` を渡す
            let verdicts: Vec<&str> = case.checks.iter().map(|c| c.3.unwrap_or("成功")).collect();
            for given in [(true, true), (true, false), (false, false)] {
                let at = format!("{}: {adapter}: 入力 {given:?}", case.label);
                let out = aggregate(&dir, &[property("p1", &verdicts, given)], 0);
                let p1 = &out["properties"][0];
                let expected = detection(case.status, &mutation_ids(case));
                assert_eq!(p1["detection"], expected, "{at}");
                assert_eq!(p1["verdict"], json!([case.verdict]), "{at}");
                assert_eq!(out["unmet"], json!(case.unmet), "{at}");
            }
        }
    }
}

/// 判定を渡さない性質（`run-checks` が途中で止まった run）では、残っている記録は前の入力のものでありうる。
/// 記録が何であっても、検出を確認したとも、検出しなかったとも言わない。
#[test]
fn records_are_not_evidence_of_detection_without_the_verdicts_of_this_run() {
    for case in CASES {
        let dir = state_of(case, "tlc");
        let out = aggregate(&dir, &[property("p1", &[], (true, true))], 0);
        let expected = detection(UNCONFIRMED, &mutation_ids(case));
        assert_eq!(
            out["properties"][0]["detection"], expected,
            "{}",
            case.label
        );
        assert_eq!(out["status"], json!("停止"), "{}", case.label);
        let unmet = strs(&out["unmet"]);
        assert!(
            unmet.contains(&UNCONFIRMED.to_string()),
            "{}: {unmet:?}",
            case.label
        );
    }
}

/// 違反を期待しない（`unsat`）変異の `成功` は「違反が出なかった」なので、記録が残っていても検出の根拠にしない。
/// `run-checks` の掃除を通らない再開（記録だけからの集約）でも同じ。
#[test]
fn a_recorded_success_of_an_unsat_mutation_is_not_a_detection() {
    for adapter in ["tlc", "z3"] {
        for recorded in ["成功", "反例"] {
            let dir = temp_path("unsat-record");
            let c1 = check_by("c1", adapter);
            let mut m1 = mutation("m1", "c1", "Counter.tla");
            m1["expected_violation"] = json!("unsat");
            write_plan(&dir, &[c1], &[m1]);
            put_models_of_plan(&dir, formalism_of(adapter));
            write_record(&dir, "c1", adapter, "成功");
            write_record(&dir, "m1", adapter, recorded);
            let expected = (
                detection(UNCONFIRMED, &["m1"]),
                vec!["未確認".to_string()],
                BOTH.iter().map(|s| s.to_string()).collect(),
            );
            assert_eq!(detection_of_p1(&dir), expected, "{adapter}: {recorded}");
        }
    }
}

/// z3 でも `unsat` の変異は流さず、前の版が残した今の指紋の `成功` も使わない。計画のほかの検査は流れる。
#[test]
fn an_unsat_z3_mutation_is_never_run_and_its_old_success_is_dropped() {
    let dir = temp_path("unsat-z3");
    let z3 = dir.join("fake-z3.sh");
    let query = |name: &str| format!("(assert (! true :named {name}))\n(check-sat)\n");
    put(&dir, "q/c1.smt2", &query("original"));
    // 偽の z3 は、violated の query だけに sat を返す
    let mutations = [("m-unsat", "missed", "unsat"), ("m-sat", "violated", "sat")].map(
        |(id, name, expected)| {
            put(&dir, &format!("out/mutations/{id}/c1.smt2"), &query(name));
            let mut m = mutation(id, "c1", "c1.smt2");
            m["expected_violation"] = json!(expected);
            m
        },
    );
    script(
        &z3,
        "[ \"$1\" = -version ] && { echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }\n\
         case \"$(/bin/cat)\" in *violated*) echo sat;; *) echo unsat;; esac",
    );
    write_plan(&dir, &[check_by("c1", "z3")], &mutations);
    put_models_of_plan(&dir, "smt-lib");
    write_record(&dir, "m-unsat", "z3", "成功");
    let path = dir.join(record_path("m-unsat"));
    let mut old: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    old["meta"]["input_digests"] = [
        ("plan", "out/plan.json"),
        ("model", "out/mutations/m-unsat/c1.smt2"),
    ]
    .map(|(contract, rel)| {
        let digest = sha256_bytes(&fs::read(dir.join(rel)).unwrap());
        json!({ "contract": contract, "path": rel, "digest": digest })
    })
    .into();
    fs::write(&path, old.to_string()).unwrap();

    let out = run_checks(&dir, json!({ "executable_override": z3 }), &[]);
    let executed: BTreeMap<&str, &str> = out["executed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["check_id"].as_str().unwrap(),
                e["verdict"].as_str().unwrap(),
            )
        })
        .collect();
    let others = BTreeMap::from([("c1", "成功"), ("m-sat", "成功")]);
    assert_eq!(executed, others, "{out}");
    assert_eq!(out["reused"], json!([]), "{out}");
    assert_eq!(out["skipped"][0]["check_id"], json!("m-unsat"), "{out}");
    assert!(!out["skipped"][0]["reason"].as_str().unwrap().is_empty());
    assert!(!path.exists(), "{out}");
    let (status, _, unmet) = detection_of_p1(&dir);
    assert_eq!(status, detection(UNCONFIRMED, &["m-unsat", "m-sat"]));
    assert_eq!(unmet, BOTH);
}

/// 変異の無い性質は、役の渡した値のまま判定する。隣の性質の変異は影響しない。
#[test]
fn a_property_without_mutations_keeps_the_given_detection_facts() {
    let dir = temp_path("given");
    let covering = |id: &str, kind: &str, property: &str| {
        let mut c = check(id);
        c["kind"] = json!(kind);
        c["target_id"] = json!(format!("mp-{property}"));
        c["inventory_property_ids"] = json!([property]);
        c
    };
    let checks = [
        check("c1"),
        covering("c2", "property", "p2"),
        // p3 を確かめるのは契約だけで、性質の検査は 0 件
        covering("k3", "contract", "p3"),
    ];
    write_plan(&dir, &checks, &[mutation("m1", "c1", "Counter.tla")]);
    put_models_of_plan(&dir, "tla+");
    for id in ["c1", "c2", "k3", "m1"] {
        write_record(&dir, id, "tlc", "成功");
    }
    for (given, unconfirmed, verdict, unmet) in [
        ((false, false), 0, "検証済み", vec![]),
        ((true, true), 0, "検証済み", vec![]),
        ((true, false), 0, "未確認", vec![UNMET_PROPERTY]),
        ((false, false), 1, "検証済み", vec![UNCONFIRMED]),
    ] {
        let at = format!("{given:?}・未確認 {unconfirmed}");
        let properties = ["p1", "p2"].map(|id| property(id, &["成功"], given));
        let out = aggregate(&dir, &properties, unconfirmed);
        let got = out["properties"].as_array().unwrap();
        assert_eq!(got[0]["detection"], detection(CONFIRMED, &["m1"]), "{at}");
        assert_eq!(got[0]["verdict"], json!(["検証済み"]), "{at}");
        assert_eq!(got[1]["detection"], detection(UNCONFIRMED, &[]), "{at}");
        assert_eq!(got[1]["verdict"], json!([verdict]), "{at}");
        assert_eq!(out["unmet"], json!(unmet), "{at}");
        // 契約だけが当たる性質の判定は unverified_success.rs が見る
        let out = aggregate(&dir, &[property("p3", &["成功"], given)], unconfirmed);
        let p3 = &out["properties"][0];
        assert_eq!(p3["detection"], detection(UNCONFIRMED, &[]), "{at}: {p3}");
    }
}

/// 計画と照らせなければ、`検出能力未確認` と言わず `null` にする。
#[test]
fn detection_is_null_when_there_is_no_plan_to_compare_with() {
    for plan in [None, Some("{"), Some("{}")] {
        let dir = temp_path("noplan");
        fs::create_dir_all(dir.join("out/checks")).unwrap();
        if let Some(text) = plan {
            put(&dir, "out/plan.json", text);
        }
        let out = aggregate(&dir, &[property("p1", &[], (false, false))], 0);
        let p1 = out["properties"][0].as_object().unwrap();
        assert_eq!(p1.get("detection"), Some(&Value::Null), "{plan:?}: {out}");
    }
}

/// 実物の TLC で、規則を 1 か所変えた変異の検出・未検出と、構文エラーが検出にならないこと。
#[test]
fn real_tlc_detects_a_mutated_rule_and_a_mutated_config() {
    let Some(java) = real_tlc_or_skip("real-mutation") else {
        return;
    };
    let dir = state("real-mutation");
    let cases = [
        ("m-tla", "tla-detected/Counter.tla", "成功"),
        ("m-harmless", "tla-undetected/Counter.tla", "反例"),
        ("m-cfg", "cfg-detected/Counter.cfg", "成功"),
        ("m-syntax", "tla-syntax-error/Counter.tla", "実行失敗"),
    ];
    let mutations = cases.map(|(id, rel, _)| {
        put_mutation(&dir, id, rel);
        mutation(id, "c1", rel.rsplit('/').next().unwrap())
    });
    write_plan(&dir, &[check("c1")], &mutations);
    run_checks(&dir, json!({}), &[("JAVA", java.to_str().unwrap())]);
    assert_eq!(record(&dir, "c1")["payload"]["verdict"], json!("成功"));
    for (id, _, verdict) in cases {
        let r = record(&dir, id);
        assert_eq!(r["payload"]["verdict"], json!(verdict), "{id}: {r}");
    }
    let end = &record(&dir, "m-syntax")["payload"]["end"];
    assert_eq!(end["tool_result"], json!("判定以外のエラー"), "{end}");
    let ids = cases.map(|(id, _, _)| id);
    assert_eq!(detection_of_p1(&dir).0, detection(MISSED, &ids));
}
