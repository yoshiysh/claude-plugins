//! #473: 状態数の見積り。`run-checks` が、状態数の確認の助言が付く性質の検査の記録に、TLC の出力から読んだ状態数か、
//! 見積もれなかった理由を残すことと、見積りが判定（`check-det`・`aggregate`）を変えないことを、CLI の入出力だけで確かめる。
#![cfg(unix)]
mod common;

use common::tlc::{fake_tlc_env, real_tlc_or_skip};
use common::{MANIFEST_DIR, assert_conforms, call, run_env, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const MISMATCH: &str = "finding-state-space-mismatch";
/// 偽の java が出力の後に待つ秒数。どの上限よりも長い。
const HANG: u64 = 30;

fn fixture(rel: &str) -> String {
    fs::read_to_string(Path::new(MANIFEST_DIR).join("tests/fixtures/tlc").join(rel)).unwrap()
}

/// 実物の出力のうち、`code` の message が `nth` 回目に終わる所まで（そこで打ち切られた出力）。
fn cut_after(output: &str, code: u32, nth: usize) -> String {
    let end = format!("@!@!@ENDMSG {code} @!@!@\n");
    let (at, _) = output.match_indices(&end).nth(nth - 1).unwrap();
    output[..at + end.len()].to_string()
}

fn msg(code: u32, body: &str) -> String {
    format!("@!@!@STARTMSG {code}:0 @!@!@\n{body}\n@!@!@ENDMSG {code} @!@!@\n")
}

/// 未探索の状態を残した途中経過 2 回（実物の TLC 2.19 の文面）。
fn unfinished() -> String {
    [
        msg(2200, "Progress(90) at 2026-12-24 23:02:32: 900,001 states generated, 300,002 distinct states found, 9,003 states left on queue."),
        msg(2192, "Checking temporal properties for the current state space with 595374 total distinct states at (2026-12-24 23:03:32)"),
        msg(2200, "Progress(152) at 2026-12-24 23:03:32: 1,751,271 states generated (1,751,271 s/min), 595,374 distinct states found (595,374 ds/min), 11,617 states left on queue."),
    ]
    .concat()
}

fn put(dir: &Path, rel: &str, body: &str) {
    let path = dir.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

fn script(dir: &Path, rel: &str, body: &str) -> PathBuf {
    put(dir, rel, &format!("#!/bin/sh\n{body}\n"));
    let path = dir.join(rel);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn contract(dir: &Path, rel: &str, kind: &str, payload: Value) {
    let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "run-473",
        "input_digests": [], "created_at": "2026-12-24T00:00:00Z" }, "payload": payload });
    put(dir, rel, &doc.to_string());
}

/// カウンタの仕様の性質 mp1（Inv）のモデルと、z3 の query の性質 mp-smt のモデルを置いた状態空間。
fn state(label: &str) -> PathBuf {
    let dir = temp_path(label);
    for file in ["Counter.tla", "Counter.cfg"] {
        let body = fixture(&format!("mutation/original/{file}"));
        put(&dir, &format!("q/{file}"), &body);
    }
    put(
        &dir,
        "q/a.smt2",
        "(assert (! true :named a))\n(check-sat)\n",
    );
    let property = json!({ "id": "mp1", "query_ref": "q/Counter.tla",
        "config_ref": "q/Counter.cfg", "tla_property": "Inv" });
    let model = json!({ "model_id": "m1", "formalism": "tla+", "states": [], "events": [],
        "transitions": [], "queries": [], "properties": [property] });
    contract(&dir, "out/models/m1.json", "model", model);
    let model = json!({ "model_id": "m-smt", "formalism": "smt-lib", "states": [], "events": [],
        "transitions": [], "queries": [],
        "properties": [{ "id": "mp-smt", "query_ref": "q/a.smt2" }] });
    contract(&dir, "out/models/m-smt.json", "model", model);
    dir
}

/// 性質 `property` の選定。SMT で書けない安全性で、素材が無く状態空間が large・unknown なら状態数の確認の助言が付く。
fn selection(property: &str, state_space: &str, certificate: &str) -> Value {
    let (tool, formalism, reason) = match certificate {
        "none" => ("tlc", "tla+", "finite-tlc"),
        _ => ("lean", "lean4", "certificate-lean"),
    };
    json!({ "property_id": property, "candidates": [],
        "chosen": { "tool": tool, "formalism": formalism, "reason_code": reason },
        "facts": { "kind": "safety", "state_space": state_space, "certificate": certificate,
                   "smt_expressible": false } })
}

/// SMT で書ける安全性の選定（`finite-smt`）。
fn smt_selection(property: &str) -> Value {
    let mut s = selection(property, "large", "none");
    s["chosen"] = json!({ "tool": "z3", "formalism": "smt-lib", "reason_code": "finite-smt" });
    s["facts"]["smt_expressible"] = json!(true);
    s
}

fn tlc_check(id: &str, properties: &[&str], limit: u64) -> Value {
    json!({ "id": id, "kind": "property", "target_id": "mp1", "model_id": "m1",
        "inventory_property_ids": properties, "adapter": "tlc",
        "input_refs": ["q/Counter.tla", "q/Counter.cfg"],
        "expected": "unsat", "tool_time_limit_seconds": limit, "depends_on": [] })
}

fn z3_check(id: &str, kind: &str, property: &str) -> Value {
    let mut c = tlc_check(id, &[property], 10);
    c["kind"] = json!(kind);
    c["target_id"] = json!("mp-smt");
    c["model_id"] = json!("m-smt");
    c["adapter"] = json!("z3");
    c["input_refs"] = json!(["q/a.smt2"]);
    c
}

fn write_plan(dir: &Path, selection: &[Value], checks: &[Value]) {
    let payload =
        json!({ "selection": selection, "checks": checks, "sanity": [], "mutations": [] });
    contract(dir, "out/plan.json", "plan", payload);
}

/// 検査 `id` に偽の java が返す出力と終了コード。`wait` 秒は出力の後で待つ。
fn tlc_returns(dir: &Path, id: &str, output: &str, code: i32, wait: u64) {
    put(dir, &format!("modes/{id}.out"), output);
    put(dir, &format!("modes/{id}"), &format!("{code}\n{wait}\n"));
}

/// 偽の java。作業ディレクトリ名（<検査 id>-<pid>）で出力を分け、出力してから待つ。
/// 待つ sleep も同じプロセスグループに居るので、上限で止めると残らない。
fn fake_java(dir: &Path) -> PathBuf {
    let body = r#"for a in "$@"; do
  [ "$a" = -version ] && { echo 'openjdk version "17.0.9" 2023-10-17' >&2; exit 0; }
done
while [ $# -gt 0 ]; do [ "$1" = -config ] && cfg="$2"; shift; done
work="${cfg%/*}"; name="${work##*/}"; id="${name%-*}"
{ read code; read wait; } < "$STATE/modes/$id"
/bin/cat "$STATE/modes/$id.out"
[ "$wait" = 0 ] || exec /bin/sleep "$wait"
exit "$code""#;
    script(
        dir,
        "bin/java",
        &body.replace("$STATE", dir.to_str().unwrap()),
    )
}

fn run_checks(dir: &Path, extra: Value, envs: &[(&str, &str)]) -> Value {
    let mut input = json!({ "state_dir": dir, "now": "2026-12-24T00:00:01Z", "concurrency": 8 });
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
    run_checks(dir, extra, &fake_tlc_env(&java, &dir.join("tla2tools.jar")))
}

fn payload(dir: &Path, id: &str) -> Value {
    let bytes = fs::read(dir.join(format!("out/checks/{id}.json")))
        .unwrap_or_else(|e| panic!("検査 {id} の記録が無い: {e}"));
    let v: Value = serde_json::from_slice(&bytes).unwrap();
    assert_conforms(&v, "ContractChecks");
    v["payload"].clone()
}

fn estimate(dir: &Path, id: &str) -> Value {
    payload(dir, id)
        .get("state_estimate")
        .unwrap_or_else(|| panic!("検査 {id} の記録に state_estimate が無い"))
        .clone()
}

/// 見積もれた検査の `state_estimate`。
fn counted(
    (generated, distinct, left): (u64, u64, u64),
    exhausted: bool,
    size: Value,
    properties: Value,
) -> Value {
    json!({ "count": { "states_generated": generated, "distinct_states": distinct,
                       "states_left": left, "exhausted": exhausted },
        "size": size, "reason": null, "properties": properties })
}

fn planned(property: &str, state_space: &str, agrees: Value) -> Value {
    json!({ "property_id": property, "state_space": state_space, "agrees": agrees })
}

/// 見積もれなかった検査: 理由コードが残り、数・大きさ・食い違いは言わない。
fn assert_not_estimated(dir: &Path, id: &str, code: &str) {
    let e = estimate(dir, id);
    assert_eq!(e["reason"]["code"], json!(code), "{id}: {e}");
    assert!(e["count"].is_null() && e["size"].is_null(), "{id}: {e}");
    let properties = e["properties"].as_array().unwrap();
    assert!(!properties.is_empty(), "{id}: {e}");
    assert!(
        properties.iter().all(|p| p["agrees"].is_null()),
        "{id}: {e}"
    );
}

fn mismatches(out: &Value) -> Vec<Value> {
    let findings = out["performance"]["findings"].as_array().unwrap();
    let of_mismatch = findings.iter().filter(|f| f["id"] == json!(MISMATCH));
    of_mismatch.cloned().collect()
}

/// 記録の終わり方を `check-det` に渡した判定で、性質を集約する。渡す判定のほかは `検証済み` の条件を全て満たす。
fn aggregated(dir: &Path, id: &str, property: &str) -> Vec<String> {
    let det = call(
        "check-det",
        &json!({ "checks": [{ "id": id, "kind": "property", "end": payload(dir, id)["end"] }],
            "inventories": [], "models": [], "partitions_adopted": false, "judgments": [] }),
    );
    let facts = json!({ "check_verdicts": [det["checks"][0]["verdict"]], "formalizable": true,
        "depends_on_question": false, "correspondence": true, "meaning_confirmed": true,
        "deterministic_confirmed": true, "composition_applies": false,
        "composition_confirmed": false, "detection_performed": true, "detection_confirmed": true,
        "alternative_confirmed": false, "no_suitable_tool": false });
    let agg = call(
        "aggregate",
        &json!({ "state_dir": dir, "properties": [{ "id": property, "facts": facts }],
            "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
            "all_records_saved": true, "detection_unconfirmed": 0, "has_counterexample": false,
            "has_unrunnable": false }),
    );
    common::strs(&agg["properties"][0]["verdict"])
}

/// 列挙を終えた検査は、判定が何であれ `small`。計画の `large` とだけ食い違い、判断していない `unknown` とは食い違わない。
#[test]
fn an_exhausted_enumeration_is_small_and_disagrees_only_with_a_planned_large() {
    let dir = state("exhausted");
    let selections = [
        selection("p-large", "large", "none"),
        selection("p-unknown", "unknown", "none"),
    ];
    let checks = [
        tlc_check("c-large", &["p-large"], 30),
        tlc_check("c-unknown", &["p-unknown"], 30),
        tlc_check("c-both", &["p-large", "p-unknown"], 30),
        tlc_check("c-liveness", &["p-large"], 30),
    ];
    write_plan(&dir, &selections, &checks);
    for id in ["c-large", "c-unknown", "c-both"] {
        tlc_returns(&dir, id, &fixture("ok.out"), 0, 0);
    }
    // 時相の違反で止まっても、列挙は終えている
    tlc_returns(&dir, "c-liveness", &fixture("live.out"), 13, 0);
    let out = run_fake(&dir, json!({}));

    let large = planned("p-large", "large", json!(false));
    let unknown = planned("p-unknown", "unknown", Value::Null);
    for (id, verdict, properties) in [
        ("c-large", "成功", json!([large])),
        ("c-unknown", "成功", json!([unknown])),
        ("c-both", "成功", json!([large, unknown])),
        ("c-liveness", "反例", json!([large])),
    ] {
        assert_eq!(payload(&dir, id)["verdict"], json!(verdict), "{id}");
        let expected = counted((4, 4, 0), true, json!("small"), properties);
        assert_eq!(estimate(&dir, id), expected, "{id}");
        let rows = out["executed"].as_array().unwrap();
        let row = rows.iter().find(|r| r["check_id"] == json!(id)).unwrap();
        assert_eq!(row["state_estimate"], expected, "{id} の出力の行");
    }

    let found = mismatches(&out);
    assert_eq!(found.len(), 1, "{found:?}");
    let evidence = found[0]["evidence"].as_str().unwrap();
    for id in ["c-large", "c-both", "c-liveness"] {
        assert!(evidence.contains(id), "{id}: {evidence}");
    }
    assert!(!evidence.contains("c-unknown"), "{evidence}");
    // 計画を直すのは次の run
    assert_eq!(found[0]["decision"], json!("この run では採用しない"));
    let candidates = found[0]["candidates"].to_string();
    assert!(candidates.contains("facts.state_space"), "{candidates}");
}

/// 列挙を終えた根拠が無ければ大きさを言わない。数は下限として残す。
#[test]
fn a_run_that_ends_without_exhausting_the_states_has_a_count_but_no_size() {
    let dir = state("unfinished");
    let checks = ["c-invariant", "c-left"].map(|id| tlc_check(id, &["p1"], 30));
    write_plan(&dir, &[selection("p1", "large", "none")], &checks);
    // 不変条件の違反で止まると、待ち行列が空でも列挙を終えたとは言えない
    tlc_returns(&dir, "c-invariant", &fixture("inv.out"), 12, 0);
    // 道具が成功と返しても、未探索の状態が残っている
    let left = msg(2193, "Model checking completed. No error has been found.")
        + &msg(
            2199,
            "2082334 states generated, 707143 distinct states found, 13032 states left on queue.",
        );
    tlc_returns(&dir, "c-left", &left, 0, 0);
    let out = run_fake(&dir, json!({}));

    for (id, verdict, count) in [
        ("c-invariant", "反例", (4, 4, 0)),
        ("c-left", "成功", (2_082_334, 707_143, 13_032)),
    ] {
        assert_eq!(payload(&dir, id)["verdict"], json!(verdict), "{id}");
        let properties = json!([planned("p1", "large", Value::Null)]);
        let expected = counted(count, false, Value::Null, properties);
        assert_eq!(estimate(&dir, id), expected, "{id}");
    }
    assert_eq!(mismatches(&out), Vec::<Value>::new());
}

/// 検査の上限で打ち切った出力からも見積もる。見積りが `small` でも、判定は `時間切れ` のままで `検証済み` にならない。
#[test]
fn a_timed_out_check_is_estimated_from_its_progress_and_never_verified() {
    let live = fixture("live.out");
    // 検査ごとに性質を分け、ほかの検査の時間切れで検証済みにならないことを除く
    let property = |id: &str| format!("p-{id}");
    let of = |id: &str, state_space: &str, agrees: Value| {
        json!([planned(&property(id), state_space, agrees)])
    };
    let cases = [
        (
            "c-left",
            "large",
            unfinished(),
            Some(counted(
                (1_751_271, 595_374, 11_617),
                false,
                json!("not_small"),
                of("c-left", "large", json!(true)),
            )),
        ),
        (
            "c-unknown",
            "unknown",
            unfinished(),
            Some(counted(
                (1_751_271, 595_374, 11_617),
                false,
                json!("not_small"),
                of("c-unknown", "unknown", Value::Null),
            )),
        ),
        (
            "c-complete",
            "large",
            cut_after(&live, 2192, 1),
            Some(counted(
                (4, 4, 0),
                true,
                json!("small"),
                of("c-complete", "large", json!(false)),
            )),
        ),
        (
            "c-empty-queue",
            "large",
            cut_after(&live, 2200, 1),
            Some(counted(
                (4, 4, 0),
                false,
                Value::Null,
                of("c-empty-queue", "large", Value::Null),
            )),
        ),
        ("c-no-progress", "large", cut_after(&live, 2190, 1), None),
    ];
    let dir = state("timeout");
    let mut checks = vec![tlc_check("c-finished", &[&property("c-finished")], 30)];
    let mut selections = vec![selection(&property("c-finished"), "large", "none")];
    tlc_returns(&dir, "c-finished", &fixture("ok.out"), 0, 0);
    for (id, state_space, output, _) in &cases {
        // 上限の前に出力を読ませるため、1 秒でなく 2 秒にする（検査は並べて流れる）
        checks.push(tlc_check(id, &[&property(id)], 2));
        selections.push(selection(&property(id), state_space, "none"));
        tlc_returns(&dir, id, output, 0, HANG);
    }
    write_plan(&dir, &selections, &checks);
    let out = run_fake(&dir, json!({}));
    let found = mismatches(&out);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0]["evidence"], json!("実行: c-complete, c-finished"));

    for (id, _, _, expected) in &cases {
        let p = payload(&dir, id);
        assert_eq!(p["verdict"], json!("時間切れ"), "{id}");
        assert_eq!(p["end"]["time_limit_hit"], json!("道具"), "{id}");
        match expected {
            Some(e) => assert_eq!(&estimate(&dir, id), e, "{id}"),
            None => assert_not_estimated(&dir, id, "count_not_found"),
        }
        let verdict = aggregated(&dir, id, &property(id));
        assert!(
            !verdict.contains(&"検証済み".to_string()),
            "{id}: {verdict:?}"
        );
    }
    // 同じ集約の入力でも、流し終えて成功した検査なら検証済みになる
    let verdict = aggregated(&dir, "c-finished", &property("c-finished"));
    assert_eq!(verdict, ["検証済み"]);
}

/// 依頼元の上限で止まったのは検査の時間を使い切ったからではないので、大きいとも言わない。
#[test]
fn a_check_stopped_by_the_requester_has_a_count_but_no_size() {
    let dir = state("requester");
    let checks = [tlc_check("c1", &["p1"], HANG)];
    write_plan(&dir, &[selection("p1", "large", "none")], &checks);
    tlc_returns(&dir, "c1", &unfinished(), 0, HANG);
    run_fake(&dir, json!({ "budget_seconds": 3 }));
    let end = &payload(&dir, "c1")["end"];
    assert_eq!(end["time_limit_hit"], json!("依頼元"), "{end}");
    let expected = counted(
        (1_751_271, 595_374, 11_617),
        false,
        Value::Null,
        json!([planned("p1", "large", Value::Null)]),
    );
    assert_eq!(estimate(&dir, "c1"), expected);
}

/// 検証器があっても見積もれない検査は、なぜ数が無いかを区別して残す。
#[test]
fn a_check_without_a_state_count_records_why() {
    let dir = state("reasons");
    let mut after = tlc_check("c-after", &["p1"], 30);
    after["depends_on"] = json!(["c-syntax"]);
    let checks = [
        tlc_check("c-syntax", &["p1"], 30),
        after,
        z3_check("c-z3", "property", "p-smt"),
    ];
    let selections = [selection("p1", "large", "none"), smt_selection("p-smt")];
    write_plan(&dir, &selections, &checks);
    tlc_returns(&dir, "c-syntax", &fixture("syn.out"), 150, 0);
    let out = run_fake(&dir, json!({ "executable_override": fake_z3(&dir) }));
    for (id, verdict, code) in [
        ("c-syntax", "実行失敗", "count_not_found"),
        ("c-after", "未実行", "not_started"),
        ("c-z3", "成功", "not_tlc_check"),
    ] {
        assert_eq!(payload(&dir, id)["verdict"], json!(verdict), "{id}");
        assert_not_estimated(&dir, id, code);
    }
    assert_eq!(mismatches(&out), Vec::<Value>::new());
}

fn fake_z3(dir: &Path) -> PathBuf {
    script(
        dir,
        "fake-z3.sh",
        "[ \"$1\" = -version ] && { echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }\n\
         case \"$(/bin/cat)\" in *initial*) echo sat ;; *) echo unsat ;; esac",
    )
}

/// 検証器の無い環境でも、TLC の検査には検証器の無い理由のコードが、z3 の検査には数えない検査であることが残る。
#[test]
fn without_a_verifier_the_estimate_carries_the_unavailable_code_and_nothing_is_verified() {
    for (label, has_java, has_jar) in [
        ("java なし", false, true),
        ("jar なし", true, false),
        ("どちらも無い", false, false),
    ] {
        let dir = state("unavailable");
        let checks = [
            tlc_check("c-tlc", &["p1"], 30),
            z3_check("c-z3", "property", "p-smt"),
        ];
        let selections = [selection("p1", "unknown", "none"), smt_selection("p-smt")];
        write_plan(&dir, &selections, &checks);
        let java = if has_java {
            fake_java(&dir)
        } else {
            fs::create_dir_all(dir.join("bin")).unwrap();
            dir.join("bin/java")
        };
        let jar = dir.join("tla2tools.jar");
        if has_jar {
            fs::write(&jar, "PK").unwrap();
        }
        let z3 = dir.join("absent-z3");
        let extra = json!({ "executable_override": z3 });
        let out = run_checks(&dir, extra, &fake_tlc_env(&java, &jar));

        for (id, property) in [("c-tlc", "p1"), ("c-z3", "p-smt")] {
            assert_eq!(payload(&dir, id)["verdict"], json!("未実行"), "{label}");
            let verdict = aggregated(&dir, id, property);
            assert!(!verdict.contains(&"検証済み".to_string()), "{label} {id}");
        }
        let code = payload(&dir, "c-tlc")["unavailable_reason"]["code"].clone();
        let expected = if has_jar {
            "dependency_missing"
        } else {
            "executable_not_found"
        };
        assert_eq!(code, json!(expected), "{label}");
        assert_not_estimated(&dir, "c-tlc", expected);
        assert_not_estimated(&dir, "c-z3", "not_tlc_check");
        assert_eq!(mismatches(&out), Vec::<Value>::new(), "{label}");
    }
}

/// 助言の付かない性質と、性質の検査でないものには欄ごと無い（助言の付く性質を確かめる検査と同じ run で比べる）。
#[test]
fn only_property_checks_of_advised_properties_have_an_estimate() {
    let dir = state("scope");
    let selections = [
        selection("p-large", "large", "none"),
        selection("p-small", "small", "none"),
        selection("p-material", "large", "inductive_invariant"),
        smt_selection("p-smt"),
    ];
    let checks = [
        tlc_check("c-large", &["p-large"], 30),
        tlc_check("c-small", &["p-small"], 30),
        tlc_check("c-material", &["p-material"], 30),
        z3_check("c-contract", "contract", "p-smt"),
        z3_check("c-composition", "composition", "p-smt"),
    ];
    put(
        &dir,
        "q/s1.smt2",
        "(assert (! true :named initial))\n(check-sat)\n",
    );
    let mutation = fixture("mutation/tla-detected/Counter.tla");
    put(&dir, "out/mutations/m1/Counter.tla", &mutation);
    contract(
        &dir,
        "out/plan.json",
        "plan",
        json!({ "selection": selections, "checks": checks,
            "sanity": [{ "id": "s1", "model_property_id": "mp1", "input_refs": ["q/s1.smt2"],
                         "expected": "sat", "tool_time_limit_seconds": 10 }],
            "mutations": [{ "id": "m1", "property_id": "mp1", "detector_check_id": "c-large",
                            "mutation_ref": "out/mutations/m1/Counter.tla",
                            "expected_violation": "sat" }] }),
    );
    for id in ["c-large", "c-small", "c-material"] {
        tlc_returns(&dir, id, &fixture("ok.out"), 0, 0);
    }
    tlc_returns(&dir, "m1", &fixture("inv.out"), 12, 0);
    run_fake(&dir, json!({ "executable_override": fake_z3(&dir) }));

    assert_eq!(estimate(&dir, "c-large")["size"], json!("small"));
    for id in [
        "c-small",
        "c-material",
        "c-contract",
        "c-composition",
        "s1",
        "m1",
    ] {
        let p = payload(&dir, id);
        assert_eq!(p["verdict"], json!("成功"), "{id}: {p}");
        assert_eq!(p.get("state_estimate"), None, "{id}");
    }
}

/// 実物の TLC の出力からも読める。カウンタは 0〜3 の 4 状態で、生成は初期状態 1 と遷移 4。
#[test]
fn real_tlc_counts_the_states_of_the_counter() {
    let Some(java) = real_tlc_or_skip("real-state-estimate") else {
        return;
    };
    let dir = state("real-estimate");
    let checks = [tlc_check("c1", &["p1"], 60)];
    write_plan(&dir, &[selection("p1", "large", "none")], &checks);
    let out = run_checks(&dir, json!({}), &[("JAVA", java.to_str().unwrap())]);
    assert_eq!(payload(&dir, "c1")["verdict"], json!("成功"));
    let properties = json!([planned("p1", "large", json!(false))]);
    let expected = counted((5, 4, 0), true, json!("small"), properties);
    assert_eq!(estimate(&dir, "c1"), expected);
    assert_eq!(mismatches(&out).len(), 1);
}
