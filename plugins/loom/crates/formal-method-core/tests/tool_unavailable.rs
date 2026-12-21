//! #340: 検証器が無い環境での `run-checks`。実行せずに「未実行」と理由を記録し、集約が停止にする（SP-FORMALMETHOD-007）。
//! z3・TLC・Lean・Isabelle の実行体が無い環境（PATH・HOME を空にする）で、計画の検査ごとの記録と集約までを確かめる。
mod common;

use common::{assert_conforms, call, run_env};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "fm-unavail-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join("q")).unwrap();
    dir
}

fn write_plan(dir: &Path, checks: Value) {
    fs::write(
        dir.join("q/a.smt2"),
        "(declare-const a Int)\n(assert (< a 0))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(dir.join("q/m.tla"), "---- MODULE m ----\n====\n").unwrap();
    let plan = json!({
        "meta": { "schema_version": "1", "contract_kind": "plan", "run_id": "run-340",
                  "input_digests": [], "created_at": "2026-12-11T00:00:00Z" },
        "payload": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                            "reason_code": "finite-tlc", "reason": "状態機械の網羅" }
            }],
            "checks": checks,
            "sanity": [],
            "mutations": []
        }
    });
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan).unwrap(),
    )
    .unwrap();
}

fn check(id: &str, adapter: Option<&str>, input: &str) -> Value {
    let mut c = json!({
        "id": id, "kind": "property", "target_id": "mp1", "model_id": "m1",
        "input_refs": [input], "expected": "unsat", "tool_time_limit_seconds": 10, "depends_on": []
    });
    if let Some(a) = adapter {
        c["adapter"] = json!(a);
    }
    c
}

/// 検証器の無い環境で run-checks を流す。
fn run_without_tools(dir: &Path, extra: Value) -> (Value, Value) {
    let empty = dir.join("empty");
    fs::create_dir_all(&empty).unwrap();
    let mut req = json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-11T00:00:01Z" });
    for (k, v) in extra.as_object().unwrap() {
        req[k] = v.clone();
    }
    let e = empty.to_string_lossy().to_string();
    let out = run_env(
        &["run-checks"],
        &req.to_string(),
        &[
            ("PATH", &e),
            ("HOME", &e),
            ("TLA2TOOLS", ""),
            ("JAVA", ""),
            ("ELAN_HOME", ""),
        ],
    );
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, "RunChecksOutput");
    (v, req)
}

fn record(dir: &Path, id: &str) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join(format!("out/checks/{id}.json"))).unwrap())
            .unwrap();
    assert_conforms(&v, "ContractChecks");
    v
}

#[cfg(unix)]
#[test]
fn checks_of_unavailable_adapters_are_recorded_as_not_run_with_a_reason() {
    let dir = temp_dir("mixed");
    write_plan(
        &dir,
        json!([
            check("c-z3", None, "q/a.smt2"),
            check("c-tlc", Some("tlc"), "q/m.tla"),
            check("c-lean", Some("lean"), "q/m.tla"),
            check("c-isabelle", Some("isabelle"), "q/m.tla")
        ]),
    );
    let (out, _) = run_without_tools(&dir, json!({}));
    // 準備できない adapter があるので ok は false。理由は adapter ごとに返す
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["adapter"], json!("mixed"));
    assert!(out["prepare_error"].as_str().unwrap().contains("tlc"));
    let tools = out["adapters"].as_array().unwrap();
    assert_eq!(tools.len(), 4);
    assert!(tools.iter().all(|t| t["available"] == json!(false)));
    // どの検査も黙って落とさず、記録を残す。判定は未実行で、理由コードが付く
    assert_eq!(out["executed"].as_array().unwrap().len(), 4);
    for (id, adapter) in [
        ("c-z3", "z3"),
        ("c-tlc", "tlc"),
        ("c-lean", "lean"),
        ("c-isabelle", "isabelle"),
    ] {
        let r = record(&dir, id);
        assert_eq!(r["payload"]["adapter"], json!(adapter), "{id}");
        assert_eq!(r["payload"]["verdict"], json!("未実行"), "{id}");
        assert_eq!(r["payload"]["end"]["started"], json!(false));
        assert_eq!(
            r["payload"]["unavailable_reason"]["code"],
            json!("executable_not_found"),
            "{id}"
        );
        assert!(r["payload"]["counterexample"].is_null());
    }
}

#[cfg(unix)]
#[test]
fn not_run_checks_stop_the_run_instead_of_verifying_the_property() {
    // 記録 → check-det → aggregate: 検証器が無いなら、性質は検証済みにならず、停止し、実行できない検査を未達に挙げる
    let dir = temp_dir("stop");
    write_plan(&dir, json!([check("c-tlc", Some("tlc"), "q/m.tla")]));
    run_without_tools(&dir, json!({}));
    let r = record(&dir, "c-tlc");
    let det = call(
        "check-det",
        &json!({ "checks": [{ "id": "c-tlc", "kind": "property", "end": r["payload"]["end"] }],
                 "inventories": [], "models": [], "partitions_adopted": false, "judgments": [] }),
    );
    let verdict = det["checks"][0]["verdict"].clone();
    assert_eq!(verdict, json!("未実行"));
    let agg = call(
        "aggregate",
        &json!({
            "properties": [{ "id": "p1", "facts": {
                "check_verdicts": [verdict], "formalizable": true, "depends_on_question": false,
                "correspondence": true, "meaning_confirmed": true, "deterministic_confirmed": true,
                "composition_applies": false, "composition_confirmed": false,
                "detection_performed": false, "detection_confirmed": false,
                "alternative_confirmed": false, "no_suitable_tool": false } }],
            "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
            "all_records_saved": true, "detection_unconfirmed": 0, "has_counterexample": false,
            // fm-run SKILL の手順どおり、記録の unavailable_reason から導く
            "has_unrunnable": !r["payload"]["unavailable_reason"].is_null()
        }),
    );
    assert_eq!(agg["status"], json!("停止"));
    assert_ne!(agg["properties"][0]["verdict"], json!(["検証済み"]));
    let unmet = agg["unmet"].to_string();
    assert!(unmet.contains("実行できない検査"), "{unmet}");
}

#[cfg(unix)]
#[test]
fn adapter_filter_and_unknown_adapters() {
    let dir = temp_dir("filter");
    write_plan(
        &dir,
        json!([
            check("c-z3", None, "q/a.smt2"),
            check("c-tlc", Some("tlc"), "q/m.tla")
        ]),
    );
    // adapter を指すと、その検査だけ流す（他は記録しない）
    let (out, _) = run_without_tools(&dir, json!({ "adapter": "tlc" }));
    assert_eq!(out["adapter"], json!("tlc"));
    assert_eq!(out["executed"].as_array().unwrap().len(), 1);
    assert!(!dir.join("out/checks/c-z3.json").exists());
    // 指した adapter の検査が計画に無くても、出力の adapter は指した値で契約に合う
    write_plan(&dir, json!([check("c-z3", None, "q/a.smt2")]));
    let (out, _) = run_without_tools(&dir, json!({ "adapter": "tlc" }));
    assert_eq!(out["adapter"], json!("tlc"));
    assert_conforms(&out, "RunChecksOutput");
    // only_check_ids で z3 の検査だけを指すと、使わない adapter の準備を問わない
    write_plan(
        &dir,
        json!([
            check("c-z3", None, "q/a.smt2"),
            check("c-tlc", Some("tlc"), "q/m.tla")
        ]),
    );
    let (out, _) = run_without_tools(&dir, json!({ "only_check_ids": ["c-tlc"] }));
    assert_eq!(out["adapter"], json!("tlc"));
    assert!(!dir.join("out/checks/c-z3.json").exists());
    // 未知の adapter は入力の誤り
    let o = run_env(
        &["run-checks"],
        &json!({ "state_dir": dir.to_string_lossy(), "adapter": "coq" }).to_string(),
        &[],
    );
    assert_eq!(o.code, Some(2));
    // 計画の検査の adapter が閉集合の外なら入力の誤り
    write_plan(&dir, json!([check("c-x", Some("coq"), "q/m.tla")]));
    let o = run_env(
        &["run-checks"],
        &json!({ "state_dir": dir.to_string_lossy() }).to_string(),
        &[],
    );
    assert_eq!(o.code, Some(2));
}

#[cfg(unix)]
#[test]
fn a_found_tool_is_still_unavailable_until_its_adapter_exists() {
    // 見つかっても、実行 adapter が無い間は adapter_not_implemented（成功を装わない。lean は #384、isabelle は #432）
    for (adapter, version) in [
        (
            "lean",
            "Lean (version 4.12.0, aarch64-apple-darwin, Release)",
        ),
        ("isabelle", "Isabelle2026"),
    ] {
        let dir = temp_dir(adapter);
        write_plan(&dir, json!([check("c1", Some(adapter), "q/m.tla")]));
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        // z3 があっても流し直さないことを、呼ばれたら跡を残す偽の z3 で確かめる
        let called = dir.join("z3-called");
        for (name, body) in [
            (adapter, format!("echo '{version}'")),
            ("z3", format!("echo x > '{}'", called.display())),
        ] {
            use std::os::unix::fs::PermissionsExt;
            let exe = bin.join(name);
            fs::write(&exe, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let b = bin.to_string_lossy().to_string();
        let o = run_env(
            &["run-checks"],
            &json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-11T00:00:01Z" })
                .to_string(),
            &[
                ("PATH", &b),
                ("HOME", &b),
                ("TLA2TOOLS", ""),
                ("JAVA", ""),
                ("ELAN_HOME", ""),
            ],
        );
        assert_eq!(o.code, Some(0), "{}", o.stderr);
        let r = record(&dir, "c1");
        assert_eq!(r["payload"]["adapter"], json!(adapter));
        assert_eq!(r["payload"]["verdict"], json!("未実行"), "{adapter}");
        assert_eq!(
            r["payload"]["unavailable_reason"]["code"],
            json!("adapter_not_implemented"),
            "{adapter}"
        );
        assert!(!called.exists(), "{adapter} の検査で z3 を起こした");
    }
}

#[cfg(unix)]
#[test]
fn an_unavailable_record_is_never_reused_and_a_real_one_is_kept() {
    let dir = temp_dir("reuse");
    write_plan(&dir, json!([check("c-tlc", Some("tlc"), "q/m.tla")]));
    // 本物の結果を再利用できるのは、入力がモデルの契約と合う検査だけ。cfg とモデルの契約を足す
    fs::write(dir.join("q/m.cfg"), "SPECIFICATION Spec\n").unwrap();
    let mut plan: Value =
        serde_json::from_slice(&fs::read(dir.join("out/plan.json")).unwrap()).unwrap();
    plan["payload"]["checks"][0]["input_refs"] = json!(["q/m.tla", "q/m.cfg"]);
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan).unwrap(),
    )
    .unwrap();
    let model = json!({
        "meta": plan["meta"].clone(),
        "payload": { "model_id": "m1", "formalism": "tla+", "states": [], "events": [],
            "transitions": [], "queries": [],
            "properties": [{ "id": "mp1", "query_ref": "q/m.tla", "config_ref": "q/m.cfg" }] }
    });
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::write(
        dir.join("out/models/m1.json"),
        serde_json::to_vec(&model).unwrap(),
    )
    .unwrap();
    run_without_tools(&dir, json!({}));
    // 2 回目: 未実行の記録は再利用せず、書き直す
    let (out2, _) = run_without_tools(&dir, json!({}));
    assert_eq!(out2["reused"], json!([]));
    assert_eq!(out2["executed"].as_array().unwrap().len(), 1);
    // 本物の結果（成功）が既にあり、指紋が同じなら、検証器が無くても結果を失わない
    let mut r = record(&dir, "c-tlc");
    r["payload"]["verdict"] = json!("成功");
    r["payload"]["unavailable_reason"] = Value::Null;
    fs::write(
        dir.join("out/checks/c-tlc.json"),
        serde_json::to_vec_pretty(&r).unwrap(),
    )
    .unwrap();
    let (out3, _) = run_without_tools(&dir, json!({}));
    assert_eq!(out3["reused"], json!(["c-tlc"]));
    assert_eq!(record(&dir, "c-tlc")["payload"]["verdict"], json!("成功"));
    // force で流し直しても、検証器が無いことで本物の結果を未実行に上書きしない
    let (out4, _) = run_without_tools(&dir, json!({ "force": true }));
    assert_eq!(out4["ok"], json!(false));
    assert_eq!(out4["executed"], json!([]));
    assert_eq!(record(&dir, "c-tlc")["payload"]["verdict"], json!("成功"));
    // 入力の指紋が変わって古くなった結果は残さない（未実行の記録に置き換える）
    let mut r = record(&dir, "c-tlc");
    r["meta"]["input_digests"] = json!([]);
    fs::write(
        dir.join("out/checks/c-tlc.json"),
        serde_json::to_vec_pretty(&r).unwrap(),
    )
    .unwrap();
    let (out5, _) = run_without_tools(&dir, json!({}));
    assert_eq!(out5["executed"].as_array().unwrap().len(), 1);
    assert_eq!(record(&dir, "c-tlc")["payload"]["verdict"], json!("未実行"));
}
