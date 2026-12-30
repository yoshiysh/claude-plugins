//! LemmaScript（TypeScript → Lean 4 実コード直接検証）を `run-checks` に通す（P3 #575）。偽のコンテナで、引数・判定・抜け道の拒否・流す前の照合を確かめる。
//! image の `verify.sh` は、道具だけを偽物にして流す。実物の LemmaScript と Lean では流していない。
#![cfg(unix)]
mod common;

use common::container::{Envs, Runtime, absent, call_with, version_of};
use common::executable::write_executable;
use common::lean::install_trap;
use common::{assert_conforms, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const QUERY: &str = "src/shipping.ts";
const FEE: &str = "//@ requires total >= 0\n//@ ensures total >= 50 ==> \\result === 0\nexport function calcFee(total: number): number { return total >= 50 ? 0 : 5; }\n";

fn property(source: &str, entry_symbol: &str, allowed_assumptions: &[&str]) -> Value {
    json!({
        "id": "mp1",
        "inventory_property_ids": ["p1"],
        "query_ref": QUERY,
        "facts": {
            "kind": "code_contract",
            "state_space": "unbounded",
            "certificate": "none",
            "smt_expressible": false,
            "target_language": "typescript"
        },
        "code_target": {
            "language": "typescript",
            "source_files": [{ "ref": QUERY, "digest": sha256_bytes(source.as_bytes()) }],
            "entry_symbol": entry_symbol,
            "allowed_assumptions": allowed_assumptions
        }
    })
}

fn setup_state(
    name: &str,
    source: &str,
    entry_symbol: &str,
    allowed_assumptions: &[&str],
    time_limit: u64,
) -> PathBuf {
    let dir = temp_path(name);
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join("src")).unwrap();
    fs::write(dir.join("src/shipping.ts"), source).unwrap();

    let meta = |kind: &str| {
        json!({
            "schema_version": "1",
            "contract_kind": kind,
            "run_id": "run-lemmascript-test",
            "input_digests": [],
            "created_at": "2026-12-30T00:00:00Z"
        })
    };

    let model = json!({
        "meta": meta("model"),
        "payload": {
            "model_id": "m1",
            "formalism": "lemmascript",
            "states": [],
            "events": [],
            "transitions": [],
            "queries": [],
            "properties": [property(source, entry_symbol, allowed_assumptions)]
        }
    });
    fs::write(
        dir.join("out/models/m1.json"),
        serde_json::to_vec_pretty(&model).unwrap(),
    )
    .unwrap();

    let plan = json!({
        "meta": meta("plan"),
        "payload": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "lemmascript" }],
                "chosen": {
                    "tool": "lemmascript",
                    "formalism": "lemmascript",
                    "guarantee": "無界の証明",
                    "reason_code": "code-lemmascript",
                    "reason": "TypeScript 実コード直接検証"
                },
                "facts": {
                    "kind": "code_contract",
                    "state_space": "unbounded",
                    "certificate": "none",
                    "smt_expressible": false,
                    "target_language": "typescript"
                }
            }],
            "checks": [{
                "id": "c-ls",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "adapter": "lemmascript",
                "inventory_property_ids": ["p1"],
                "input_refs": ["src/shipping.ts"],
                "expected": "unsat",
                "tool_time_limit_seconds": time_limit,
                "depends_on": []
            }],
            "sanity": [],
            "mutations": []
        }
    });
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan).unwrap(),
    )
    .unwrap();
    dir
}

fn read_record(dir: &Path) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-ls.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v
}

fn run_checks(dir: &Path, envs: &Envs) -> Value {
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "now": "2026-12-30T00:00:01Z"
    });
    call_with("run-checks", &req, envs, "RunChecksOutput")
}

fn run_ls(dir: &Path, script: &str) -> Value {
    let rt = Runtime::of(&dir.join("rt"), &[("lemmascript", script)]);
    run_checks(dir, &rt.envs());
    read_record(dir)["payload"].clone()
}

fn outcome(payload: &Value) -> (&str, &str) {
    (
        payload["verdict"].as_str().unwrap_or("無し"),
        payload["proof"]["result"].as_str().unwrap_or("無し"),
    )
}

/// `verify.sh` の出力の形。`changes` の欄だけを置き換える。
fn report(changes: Value) -> Value {
    let mut out = json!({ "errors": 0, "unsupported_syntax": false, "missing_library": false,
                          "has_sorry": false, "error_message": null });
    let changes = changes.as_object().unwrap().clone();
    out.as_object_mut().unwrap().extend(changes);
    out
}

fn proved(name: &str, axioms: &[&str]) -> Value {
    report(json!({ "theorem": { "name": name, "axioms": axioms } }))
}

fn reply(out: &Value, exit: i32) -> String {
    format!("cat <<'OUT'\n{out}\nOUT\nexit {exit}")
}

// ---- 出力の契約。今の image の verify.sh は、対象の定理を調べず `theorem` を出さないので、`theorem` のある出力は偽物だけが返す ----

#[test]
fn output_contract_a_proved_target_theorem_is_a_success() {
    let trusted = format!("//@ trusted\nexport function coupon(): number {{ return 10; }}\n{FEE}");
    for (label, source, allowed, axioms) in [
        ("plain", FEE, &[][..], &["propext", "Classical.choice"][..]),
        ("declared", trusted.as_str(), &["coupon"], &[]),
        ("axiom", FEE, &["My.ax"], &["My.ax"]),
    ] {
        let dir = setup_state(&format!("ls-ok-{label}"), source, "calcFee", allowed, 10);
        let args = dir.join("args");
        let script = format!(
            "echo \"$*\" >'{}'\n{}",
            args.display(),
            reply(&proved("calcFee", axioms), 0)
        );
        let rec = run_ls(&dir, &script);
        assert_eq!(outcome(&rec), ("成功", "proved"), "{label}: {rec}");
        assert_eq!(rec["proof"]["theorem"], json!("calcFee"));
        assert_eq!(
            rec["proof"]["tool_version"],
            json!(version_of("lemmascript"))
        );
        let checks = rec["performance"]["static_checks"].to_string();
        assert!(checks.contains("検出能力は未確認"), "{label}: {rec}");
        let got = fs::read_to_string(args).unwrap();
        assert!(got.starts_with("--check /"), "{label}: {got}");
        assert!(got.ends_with("/target.ts calcFee\n"), "{label}: {got}");
    }
}

#[test]
fn output_contract_everything_else_is_a_failure_without_a_counterexample() {
    let mut without = proved("calcFee", &[]);
    without.as_object_mut().unwrap().remove("has_sorry");
    let extra = report(json!({ "theorem": { "name": "calcFee", "axioms": [] }, "success": true }));
    let text = reply(&proved("calcFee", &[]), 0);
    for (label, script, want) in [
        (
            "theorem が無い",
            reply(&report(json!({})), 0),
            "theorem_missing",
        ),
        (
            "別の定理",
            reply(&proved("other", &[]), 0),
            "theorem_missing",
        ),
        (
            "公理",
            reply(&proved("calcFee", &["propext", "My.ax"]), 0),
            "axiom_added",
        ),
        (
            "sorryAx",
            reply(&proved("calcFee", &["sorryAx"]), 0),
            "proof_omitted",
        ),
        (
            "sorry",
            reply(&report(json!({ "has_sorry": true })), 0),
            "proof_omitted",
        ),
        (
            "証明の失敗",
            reply(
                &report(json!({ "errors": 1, "error_message": "unsolved goals" })),
                1,
            ),
            "proof_failed",
        ),
        (
            "定理があっても error があれば失敗",
            reply(
                &report(json!({ "errors": 1, "theorem": { "name": "calcFee", "axioms": [] } })),
                0,
            ),
            "proof_failed",
        ),
        (
            "変換できない構文",
            reply(&report(json!({ "unsupported_syntax": true })), 1),
            "unsupported_syntax",
        ),
        (
            "ライブラリが無い",
            reply(&report(json!({ "missing_library": true })), 1),
            "library_missing",
        ),
        (
            "終了コード",
            reply(&proved("calcFee", &[]), 1),
            "no_evidence",
        ),
        ("欄が欠けた出力", reply(&without, 0), "no_evidence"),
        ("知らない欄", reply(&extra, 0), "no_evidence"),
        (
            "JSON の前の行",
            format!("echo lean: warning\n{text}"),
            "no_evidence",
        ),
        ("出力が無い", "exit 0".to_string(), "no_evidence"),
    ] {
        let dir = setup_state("ls-failed", FEE, "calcFee", &[], 10);
        let rec = run_ls(&dir, &script);
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
        assert_eq!(rec["counterexample"], Value::Null, "{label}");
    }
}

/// 抜け道の書き方の全ては `checks_lemmascript.rs` の単体テストで確かめる。
#[test]
fn lemmascript_rejects_loopholes_even_when_tool_reports_success() {
    for (label, line, allowed, want) in [
        ("sorry", "//@ proof sorry", &["sorry"][..], "proof_omitted"),
        ("assume", "//@ assume total >= 50", &["q"], "oracle_used"),
        (
            "trusted",
            "//@ trusted\nfunction p(): number { return 1; }",
            &["q"],
            "oracle_used",
        ),
        (
            "extern",
            "//@ extern\nfunction p(): number { return 1; }",
            &["p", "p_spec"],
            "oracle_used",
        ),
        ("skip", "//@ skip\np();", &["skip", "p"], "oracle_used"),
        ("axiom", "//@ axiom p", &["q"], "axiom_added"),
    ] {
        let source = format!("{line}\n{FEE}");
        let dir = setup_state(&format!("ls-{label}"), &source, "calcFee", allowed, 10);
        let rec = run_ls(&dir, &reply(&proved("calcFee", &[]), 0));
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
    }
}

// ---- image の verify.sh ----

/// Dockerfile の `verify.sh` を、`/opt` を `dir` に替えて流す本文。`node` は、`lsc gen` では `gen_step` を行う。
fn verify_script(dir: &Path, gen_step: &str) -> String {
    let dockerfile = include_str!("../../../containers/lemmascript/Dockerfile");
    let (_, rest) = dockerfile
        .split_once("RUN cat <<'SH' > /opt/lemmascript/verify.sh\n")
        .unwrap();
    let (body, _) = rest.split_once("\nSH\n").unwrap();
    let bin = dir.join("tools");
    fs::create_dir_all(&bin).unwrap();
    // JSON を作る行は本物の node の仕事なので、変数を引数から写すだけの代わりを置く
    write_executable(
        &bin.join("node"),
        &format!(
            r#"#!/bin/sh
case "$1" in
  */lsc.js) dir=$(dirname "$4"); {gen_step} ;;
  -e) printf '{{"errors":0,"unsupported_syntax":true,"missing_library":false,"has_sorry":false,"error_message":"%s"}}\n' "$3" ;;
esac
"#
        ),
    );
    format!(
        "PATH='{}':\"$PATH\"\n{}",
        bin.display(),
        body.replace("/opt/", &format!("{}/opt/", dir.display()))
    )
}

#[test]
fn verify_script_never_starts_lean_without_the_lemmascript_library() {
    for (label, gen_step, library, want, says) in [
        (
            "今の image",
            "touch \"$dir/target.def.lean\"",
            false,
            "library_missing",
            "ライブラリ",
        ),
        (
            "名前を変えた生成物",
            "touch \"$dir/other.def.lean\"",
            false,
            "library_missing",
            "ライブラリ",
        ),
        (
            "変換の失敗",
            "echo 'Unsupported expression' >&2; exit 1",
            false,
            "unsupported_syntax",
            "Unsupported expression",
        ),
        (
            "生成物が無い",
            ":",
            true,
            "unsupported_syntax",
            "target.def.lean",
        ),
    ] {
        let dir = setup_state("ls-verify", FEE, "calcFee", &[], 10);
        let trap = dir.join("lean-called");
        let lean = dir.join("opt/lean");
        fs::create_dir_all(lean.join("bin")).unwrap();
        fs::create_dir_all(lean.join("lib/lean")).unwrap();
        install_trap(&lean.join("bin/lean"), &trap);
        if library {
            fs::write(lean.join("lib/lean/LemmaScript.olean"), "").unwrap();
        }
        let rec = run_ls(&dir, &verify_script(&dir, gen_step));
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
        let detail = rec["proof"]["detail"].as_str().unwrap();
        assert!(detail.contains(says), "{label}: {detail}");
        assert!(!trap.exists(), "{label}: Lean を起動した");
    }
}

#[test]
fn a_missing_library_is_reported_without_asking_for_a_rerun() {
    let dir = setup_state("ls-library-report", FEE, "calcFee", &[], 10);
    let rec = run_ls(&dir, &verify_script(&dir, "touch \"$dir/target.def.lean\""));
    let checks = json!([{ "id": "c-ls", "kind": "property", "end": rec["end"], "proof": rec["proof"],
                          "evidence_paths": rec["evidence_paths"] }]);
    let det = call(
        "check-det",
        &json!({ "checks": checks, "inventories": [], "partitions_adopted": false, "judgments": [],
                 "models": [] }),
    );
    assert_conforms(&det, "CheckDetOutput");
    let check = &det["checks"][0];
    assert_eq!(check["verdict"], json!("実行失敗"));
    assert_eq!(check["proof_result"], json!("library_missing"));
    assert_eq!(check["return_to"], Value::Null);
    let rendered = call(
        "render",
        &json!({ "result": { "status": "停止", "properties": [], "checks": det["checks"] } }),
    );
    let markdown = rendered["markdown"].as_str().unwrap();
    let line = "- c-ls（property）: 実行失敗（library_missing）";
    assert!(markdown.contains(line), "{markdown}");
    assert!(!markdown.contains("直す段"), "{markdown}");
    assert!(!markdown.contains("流し直す"), "{markdown}");
}

#[test]
fn lemmascript_stops_on_time_limit() {
    let dir = setup_state("ls-timeout", FEE, "calcFee", &[], 1);
    let rec = run_ls(&dir, "sleep 5");
    assert_eq!(outcome(&rec), ("時間切れ", "timeout"));
}

#[test]
fn lemmascript_without_image_records_not_run_and_never_runs_local_lsc() {
    let dir = setup_state("ls-no-image", FEE, "calcFee", &[], 10);
    let bin = dir.join("local-bin");
    let trap = dir.join("local-lsc-called");
    fs::create_dir_all(&bin).unwrap();
    install_trap(&bin.join("lsc"), &trap);

    let mut envs = absent(&dir);
    envs.push(("PATH", bin.to_string_lossy().into_owned()));
    let out = run_checks(&dir, &envs);
    assert_eq!(out["ok"], json!(false));
    let rec = read_record(&dir);
    assert_eq!(rec["payload"]["verdict"], json!("未実行"));
    assert!(rec["payload"]["unavailable_reason"].is_object());
    assert!(!trap.exists(), "ローカルの lsc を起動してはならない");
}

/// `check-model` の後で変わった入力は、LemmaScript を起こす前に拒む。
#[test]
fn lemmascript_never_runs_an_input_that_differs_from_the_contract() {
    type Change = fn(&Path);
    let rows: [(&str, &str, Change); 2] = [
        ("本文が変わった", "digest", |dir| {
            fs::write(dir.join(QUERY), format!("{FEE}// 追記\n")).unwrap();
        }),
        // 文字列でない要素も数える
        ("input_refs が 1 つでない", "1 つちょうど", |dir| {
            let path = dir.join("out/plan.json");
            let mut plan: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            plan["payload"]["checks"][0]["input_refs"] = json!([QUERY, 1]);
            fs::write(path, plan.to_string()).unwrap();
        }),
    ];
    for (label, reason, change) in rows {
        let dir = setup_state("ls-changed", FEE, "calcFee", &[], 10);
        change(&dir);
        let ok = reply(&proved("calcFee", &[]), 0);
        let rt = Runtime::of(&dir.join("rt"), &[("lemmascript", &ok)]);
        let out = run_checks(&dir, &rt.envs());
        let skipped = out["skipped"][0]["reason"].as_str().unwrap_or_default();
        assert!(skipped.contains(reason), "{label}: {out}");
        assert!(rt.starts().is_empty(), "{label}: 起動した");
        assert!(!dir.join("out/checks/c-ls.json").exists(), "{label}");
    }
}

#[test]
fn check_model_rejects_invalid_lemmascript_property() {
    let keys = |p: &Value, source: &str| -> Vec<String> {
        let query = p["query_ref"].as_str().unwrap();
        let out = call(
            "check-model",
            &json!({
                "model": { "model_id": "m1", "formalism": "lemmascript", "states": [], "events": [],
                           "transitions": [], "queries": [], "properties": [p] },
                "smt_files": { query: source }
            }),
        );
        let defects = out["defects"].as_array().unwrap().iter();
        defects
            .map(|d| d["key"].as_str().unwrap().replace(":mp1", ""))
            .collect()
    };
    let base = property(FEE, "calcFee", &[]);
    assert_eq!(keys(&base, FEE), [""; 0]);

    let file = base["code_target"]["source_files"][0].clone();
    let edit = |pointer: &str, value: Value| {
        let mut p = base.clone();
        *p.pointer_mut(pointer).unwrap() = value;
        p
    };
    let mut mts = edit("/query_ref", json!("src/shipping.mts"));
    mts["code_target"]["source_files"][0]["ref"] = json!("src/shipping.mts");
    assert_eq!(keys(&mts, FEE), [""; 0], ".mts も受ける");

    let other = json!({ "ref": "src/other.ts", "digest": file["digest"] });
    let mut specs = base.clone();
    specs["code_target"]["spec_files"] = json!([other]);
    let mut without = base.clone();
    without.as_object_mut().unwrap().remove("code_target");
    let files = "/code_target/source_files";
    for (label, p, source, want) in [
        (
            "拡張子",
            edit("/query_ref", json!("src/shipping.rs")),
            FEE,
            "lemmascript-query",
        ),
        (
            "言語",
            edit("/code_target/language", json!("rust")),
            FEE,
            "lemmascript-language",
        ),
        (
            "code_target が無い",
            without,
            FEE,
            "lemmascript-code-target",
        ),
        (
            "別のファイル",
            edit(files, json!([other])),
            FEE,
            "lemmascript-source-files",
        ),
        (
            "余分なファイル",
            edit(files, json!([file, other])),
            FEE,
            "lemmascript-source-files",
        ),
        ("検査しない仕様", specs, FEE, "lemmascript-source-files"),
        (
            "本文が違う",
            base.clone(),
            "function calcFee() {}",
            "lemmascript-digest",
        ),
        (
            "綴り間違い",
            edit("/code_target/entry_symbol", json!("calcFees")),
            FEE,
            "lemmascript-entry-symbol",
        ),
        (
            "コメントの中だけ",
            base.clone(),
            "// function calcFee() {}",
            "lemmascript-entry-symbol",
        ),
        (
            "ASCII でない識別子",
            base.clone(),
            "function calcFee() { 送料(); }",
            "lemmascript-form",
        ),
        (
            "読み方の決まらない `/`",
            base.clone(),
            "function calcFee(a: number) { return a! / 2; //@ axiom bad\n}",
            "lemmascript-form",
        ),
    ] {
        let found = keys(&p, source);
        assert!(found.iter().any(|k| k == want), "{label}: {found:?}");
    }
    let japanese = format!("// 送料\n{FEE}");
    let p = property(&japanese, "calcFee", &[]);
    assert_eq!(keys(&p, &japanese), [""; 0], "コメントの日本語は受ける");
}
