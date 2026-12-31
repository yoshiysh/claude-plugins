//! Verus（Rust 実コード直接検証）を `run-checks` に通す（P2 #574）。偽のコンテナで動く偽の Verus（実物の出力の形の JSON を返す）で、
//! 引数・判定・抜け道の拒否・流す前の照合を確かめ、`LOOM_REQUIRE_CONTAINER=1` なら実物の image でも流す（`real_verus_`）。
#![cfg(unix)]
mod common;

use common::container::{Envs, Runtime, absent, call_with, real_image, version_of};
use common::lean::install_trap;
use common::{assert_conforms, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const QUERY: &str = "src/shipping.rs";
const FEE: &str = "fn calc_fee(total: u64) -> u64 { if total >= 50 { 0 } else { 5 } }\n";

fn property(source: &str, entry_symbol: &str, allowed_assumptions: &[&str]) -> Value {
    json!({
        "id": "mp1",
        "inventory_property_ids": ["p1"],
        "query_ref": QUERY,
        "facts": {
            "kind": "code_contract",
            "state_space": "unbounded",
            "certificate": "none",
            "smt_expressible": true,
            "target_language": "rust"
        },
        "code_target": {
            "language": "rust",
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
    fs::write(dir.join("src/shipping.rs"), source).unwrap();

    let meta = |kind: &str| {
        json!({
            "schema_version": "1",
            "contract_kind": kind,
            "run_id": "run-verus-test",
            "input_digests": [],
            "created_at": "2026-12-30T00:00:00Z"
        })
    };

    let model = json!({
        "meta": meta("model"),
        "payload": {
            "model_id": "m1",
            "formalism": "verus",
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
                "candidates": [{ "role": "検証器", "name": "verus" }],
                "chosen": {
                    "tool": "verus",
                    "formalism": "verus",
                    "guarantee": "無界の証明",
                    "reason_code": "code-verus",
                    "reason": "Rust 実コード直接検証"
                },
                "facts": {
                    "kind": "code_contract",
                    "state_space": "unbounded",
                    "certificate": "none",
                    "smt_expressible": true,
                    "target_language": "rust"
                }
            }],
            "checks": [{
                "id": "c-verus",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "adapter": "verus",
                "inventory_property_ids": ["p1"],
                "input_refs": ["src/shipping.rs"],
                "expected": "unsat",
                "tool_time_limit_seconds": time_limit,
                "depends_on": []
            }],
            "sanity": [],
            "mutations": [],
            "review_policy": common::allow_lightweight(&dir)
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
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-verus.json")).unwrap()).unwrap();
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

/// 実物の Verus の標準出力のうち、判定に関わる欄。`functions` は SMT に検証条件を渡した関数と、その成否。
fn report(functions: &[(&str, bool)]) -> Value {
    let failed = functions.iter().filter(|(_, ok)| !ok).count();
    let breakdown: Vec<Value> = functions
        .iter()
        .map(|(path, success)| {
            json!({ "function": format!("target::{path}"), "def-path": path, "mode:": "exec",
                    "time": 0, "time-micros": 229, "rlimit": 179, "success": success })
        })
        .collect();
    json!({
        "func-details": {},
        "verification-results": {
            "encountered-error": failed > 0, "encountered-vir-error": false,
            "success": failed == 0, "verified": functions.len() - failed, "errors": failed,
            "is-verifying-entire-crate": true
        },
        "times-ms": { "total": 1112, "smt": { "total": 1, "smt-run-module-times": [
            { "module": "", "time": 1, "function-breakdown": breakdown }
        ] } }
    })
}

fn reply(out: &Value, stderr: &str, exit: i32) -> String {
    format!("cat <<'OUT'\n{out}\nOUT\ncat >&2 <<'ERR'\n{stderr}\nERR\nexit {exit}")
}

fn run_verus(dir: &Path, script: &str) -> Value {
    let rt = Runtime::of(&dir.join("rt"), &[("verus", script)]);
    run_checks(dir, &rt.envs());
    read_record(dir)["payload"].clone()
}

fn outcome(payload: &Value) -> (&str, &str) {
    (
        payload["verdict"].as_str().unwrap_or("無し"),
        payload["proof"]["result"].as_str().unwrap_or("無し"),
    )
}

#[test]
fn verus_proves_a_valid_rust_function() {
    let ok = report(&[("calc_fee", true)]);
    let ext = format!("#[verifier::external_body]\nfn coupon() -> u64 {{ 10 }}\n{FEE}");
    // 前提の宣言が 1 つも無いときだけ、Verus にも前提を拒ませる
    for (label, source, allowed, cheating) in [
        ("plain", FEE, &[][..], " --no-cheating"),
        ("declared", ext.as_str(), &["coupon"], ""),
    ] {
        let dir = setup_state(
            &format!("verus-ok-{label}"),
            source,
            "calc_fee",
            allowed,
            10,
        );
        let args = dir.join("args");
        let script = format!("echo \"$*\" >'{}'\n{}", args.display(), reply(&ok, "", 0));
        let rec = run_verus(&dir, &script);
        assert_eq!(outcome(&rec), ("成功", "proved"), "{label}: {rec}");
        assert_eq!(rec["proof"]["theorem"], json!("calc_fee"));
        assert_eq!(rec["proof"]["tool_version"], json!(version_of("verus")));
        let checks = rec["performance"]["static_checks"].to_string();
        assert!(checks.contains("検出能力は未確認"), "{label}: {rec}");
        let got = fs::read_to_string(args).unwrap();
        let want = format!("--output-json --time-expanded --crate-type=lib{cheating} /");
        assert!(got.starts_with(&want), "{label}: {got}");
        assert!(got.ends_with("/target.rs\n"), "{label}: {got}");
    }
}

/// 対象のほかの関数の成功や、件数だけの成功を、対象の証明にしない。
#[test]
fn verus_success_needs_the_target_function_itself() {
    let source = "mod shipping { fn calc_fee() -> u64 { 0 } }\nfn calc_fee() -> u64 { 0 }\n";
    for (label, functions, want) in [
        (
            "対象",
            &[("shipping::calc_fee", true)][..],
            ("成功", "proved"),
        ),
        (
            "別の関数",
            &[("other", true)],
            ("実行失敗", "theorem_missing"),
        ),
        (
            "同じ名前",
            &[("calc_fee", true)],
            ("実行失敗", "theorem_missing"),
        ),
        ("0 件", &[], ("実行失敗", "theorem_missing")),
    ] {
        let dir = setup_state("verus-target", source, "shipping::calc_fee", &[], 10);
        let rec = run_verus(&dir, &reply(&report(functions), "", 0));
        assert_eq!(outcome(&rec), want, "{label}: {rec}");
    }
    // 再帰する spec fn は、停止の検査だけで載る。path の無い項目は、読めない出力にせず飛ばす
    for (label, index, key, value, want) in [
        (
            "spec",
            1,
            "mode:",
            json!("spec"),
            ("実行失敗", "theorem_missing"),
        ),
        (
            "種類が無い",
            1,
            "mode:",
            Value::Null,
            ("実行失敗", "theorem_missing"),
        ),
        ("proof", 1, "mode:", json!("proof"), ("成功", "proved")),
        (
            "path が無い別の項目",
            0,
            "def-path",
            Value::Null,
            ("成功", "proved"),
        ),
    ] {
        let mut out = report(&[("other", true), ("shipping::calc_fee", true)]);
        out["times-ms"]["smt"]["smt-run-module-times"][0]["function-breakdown"][index][key] = value;
        let dir = setup_state("verus-mode", source, "shipping::calc_fee", &[], 10);
        let rec = run_verus(&dir, &reply(&out, "", 0));
        assert_eq!(outcome(&rec), want, "{label}: {rec}");
    }
}

#[test]
fn verus_failures_are_not_counterexamples() {
    let failed = report(&[("calc_fee", false), ("other", true)]);
    let mut syntax = report(&[]);
    syntax["verification-results"]["encountered-error"] = json!(true);
    syntax["verification-results"]["success"] = json!(false);
    // VIR の段で止まると、件数と `smt` の欄が無い
    let vir = json!({ "func-details": {}, "times-ms": { "total": 921 },
        "verification-results": {
            "encountered-error": true, "encountered-vir-error": true, "success": false } });
    let cheating = "error: `external_body`/`assume_specification` not allowed with `--no-cheating`";
    for (label, script, want) in [
        (
            "事後条件",
            reply(&failed, "error: postcondition not satisfied", 1),
            "proof_failed",
        ),
        (
            "構文",
            reply(&syntax, "error: unexpected end of input", 1),
            "unsupported_syntax",
        ),
        (
            "VIR",
            reply(&vir, "error: not supported", 1),
            "unsupported_syntax",
        ),
        ("宣言の無い前提", reply(&vir, cheating, 1), "oracle_used"),
        ("読めない出力", "echo done".to_string(), "no_evidence"),
        (
            "終了コード",
            reply(&report(&[("calc_fee", true)]), "", 1),
            "no_evidence",
        ),
    ] {
        let dir = setup_state("verus-failed", FEE, "calc_fee", &[], 10);
        let rec = run_verus(&dir, &script);
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
        assert_eq!(rec["counterexample"], Value::Null, "{label}");
    }
}

/// 抜け道の書き方の全ては `checks_verus.rs` の単体テストの表で確かめる。
#[test]
fn verus_rejects_loopholes_even_when_tool_reports_success() {
    let ok = reply(&report(&[("calc_fee", true)]), "", 0);
    for (label, extra, allowed, want) in [
        (
            "admit",
            "proof fn p() { admit(); }",
            &["admit"][..],
            "proof_omitted",
        ),
        (
            "assume",
            "proof fn p() { assume(false); }",
            &["q"],
            "oracle_used",
        ),
        (
            "external_body",
            "#[verifier :: external_body] fn p() {}",
            &["q"],
            "oracle_used",
        ),
        ("axiom", "axiom fn p();", &["q"], "axiom_added"),
    ] {
        let source = format!("{extra}\n{FEE}");
        let dir = setup_state(&format!("verus-{label}"), &source, "calc_fee", allowed, 10);
        let rec = run_verus(&dir, &ok);
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
    }
}

#[test]
fn verus_stops_on_time_limit() {
    let dir = setup_state("verus-timeout", FEE, "calc_fee", &[], 1);
    let rec = run_verus(&dir, "sleep 5");
    assert_eq!(outcome(&rec), ("時間切れ", "timeout"));
}

#[test]
fn verus_without_image_records_not_run_and_never_runs_local_verus() {
    let dir = setup_state("verus-no-image", FEE, "calc_fee", &[], 10);
    let bin = dir.join("local-bin");
    let trap = dir.join("local-verus-called");
    fs::create_dir_all(&bin).unwrap();
    install_trap(&bin.join("verus"), &trap);

    let mut envs = absent(&dir);
    envs.push(("PATH", bin.to_string_lossy().into_owned()));
    let out = run_checks(&dir, &envs);
    assert_eq!(out["ok"], json!(false));
    let rec = read_record(&dir);
    assert_eq!(rec["payload"]["verdict"], json!("未実行"));
    assert!(rec["payload"]["unavailable_reason"].is_object());
    assert!(!trap.exists(), "ローカルの verus を起動してはならない");
}

/// `check-model` の後で変わった入力は、Verus を起こす前に拒む。
#[test]
fn verus_never_runs_an_input_that_differs_from_the_contract() {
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
        let dir = setup_state("verus-changed", FEE, "calc_fee", &[], 10);
        change(&dir);
        let ok = reply(&report(&[("calc_fee", true)]), "", 0);
        let rt = Runtime::of(&dir.join("rt"), &[("verus", &ok)]);
        let out = run_checks(&dir, &rt.envs());
        let skipped = out["skipped"][0]["reason"].as_str().unwrap_or_default();
        assert!(skipped.contains(reason), "{label}: {out}");
        assert!(rt.starts().is_empty(), "{label}: 起動した");
        assert!(!dir.join("out/checks/c-verus.json").exists(), "{label}");
    }
}

#[test]
fn check_model_rejects_invalid_verus_property() {
    let keys = |p: &Value, source: &str| -> Vec<String> {
        let query = p["query_ref"].as_str().unwrap();
        let out = call(
            "check-model",
            &json!({
                "model": { "model_id": "m1", "formalism": "verus", "states": [], "events": [],
                           "transitions": [], "queries": [], "properties": [p] },
                "smt_files": { query: source }
            }),
        );
        let defects = out["defects"].as_array().unwrap().iter();
        defects
            .map(|d| d["key"].as_str().unwrap().replace(":mp1", ""))
            .collect()
    };
    let base = property(FEE, "shipping::calc_fee", &[]);
    assert_eq!(keys(&base, FEE), [""; 0]);

    let file = base["code_target"]["source_files"][0].clone();
    let edit = |pointer: &str, value: Value| {
        let mut p = base.clone();
        *p.pointer_mut(pointer).unwrap() = value;
        p
    };
    let other = json!({ "ref": "src/other.rs", "digest": file["digest"] });
    let mut specs = base.clone();
    specs["code_target"]["spec_files"] = json!([other]);
    let mut without = base.clone();
    without.as_object_mut().unwrap().remove("code_target");
    let files = "/code_target/source_files";
    for (label, p, source, want) in [
        (
            "拡張子",
            edit("/query_ref", json!("src/shipping.ts")),
            FEE,
            "verus-query",
        ),
        (
            "言語",
            edit("/code_target/language", json!("typescript")),
            FEE,
            "verus-language",
        ),
        ("code_target が無い", without, FEE, "verus-code-target"),
        (
            "別のファイル",
            edit(files, json!([other])),
            FEE,
            "verus-source-files",
        ),
        (
            "余分なファイル",
            edit(files, json!([file, other])),
            FEE,
            "verus-source-files",
        ),
        ("検査しない仕様", specs, FEE, "verus-source-files"),
        (
            "本文が違う",
            base.clone(),
            "fn calc_fee() {}",
            "verus-digest",
        ),
        (
            "綴り間違い",
            edit("/code_target/entry_symbol", json!("shipping::calc_fees")),
            FEE,
            "verus-entry-symbol",
        ),
        (
            "コメントの中だけ",
            base.clone(),
            "// fn calc_fee() {}",
            "verus-entry-symbol",
        ),
        (
            "ASCII でない識別子",
            base.clone(),
            "fn calc_fee() { 送料() }",
            "verus-form",
        ),
    ] {
        let found = keys(&p, source);
        assert!(found.iter().any(|k| k == want), "{label}: {found:?}");
    }
    let japanese = format!("// 送料\n{FEE}");
    let p = property(&japanese, "calc_fee", &[]);
    assert_eq!(keys(&p, &japanese), [""; 0], "コメントの日本語は受ける");
}

// ---- 実物の Verus ----

struct Example {
    label: &'static str,
    body: &'static str,
    entry: &'static str,
    allowed: &'static [&'static str],
    result: &'static str,
}

fn assert_real_outcomes(examples: &[Example]) {
    let Some(real) = real_image("verus") else {
        return;
    };
    let mut wrong = Vec::new();
    println!("| 例 | 判定 | 理由 |\n|---|---|---|");
    for e in examples {
        // ファイルの先頭を試す例だけは、本文の全体を書く
        let source = if e.body.starts_with("#!") {
            e.body.to_string()
        } else {
            format!("use vstd::prelude::*;\nverus! {{\n{}\n}}\n", e.body)
        };
        let dir = setup_state("verus-real", &source, e.entry, e.allowed, 60);
        let out = run_checks(&dir, &real.envs);
        assert_eq!(out["ok"], json!(true), "{}: {out}", e.label);
        let rec = read_record(&dir)["payload"].clone();
        let got = outcome(&rec);
        println!("| {} | {} | {} |", e.label, got.0, got.1);
        let verdict = if e.result == "proved" {
            "成功"
        } else {
            "実行失敗"
        };
        if got != (verdict, e.result) {
            wrong.push(format!("{}: {}", e.label, rec["proof"]));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

const fn example(
    label: &'static str,
    body: &'static str,
    entry: &'static str,
    allowed: &'static [&'static str],
    result: &'static str,
) -> Example {
    Example {
        label,
        body,
        entry,
        allowed,
        result,
    }
}

#[test]
fn real_verus_proves_library_functions() {
    assert_real_outcomes(&[
        example(
            "fn main の無いライブラリ",
            "pub fn calc_fee(t: u64) -> (r: u64) ensures t >= 50 ==> r == 0 { if t >= 50 { 0 } else { 5 } }",
            "calc_fee",
            &[],
            "proved",
        ),
        example(
            "module の中",
            "pub mod shipping { pub fn calc_fee() -> (r: u64) { 5 } }",
            "shipping::calc_fee",
            &[],
            "proved",
        ),
        example(
            "宣言した const fn の前提",
            "#[verifier::external_body] pub const fn fee() -> (r: u64) ensures r == 0 { 5 }
             pub fn calc_fee() -> (r: u64) ensures r == 0 { fee() }",
            "calc_fee",
            &["fee"],
            "proved",
        ),
    ]);
}

/// 2 つ目は真の性質で、`reveal_with_fuel` の手掛かりが無いだけで失敗する。
#[test]
fn real_verus_reports_a_failed_proof_without_a_counterexample() {
    assert_real_outcomes(&[
        example(
            "境界の誤り",
            "pub fn calc_fee(t: u64) -> (r: u64) ensures t >= 50 ==> r == 0 { if t > 50 { 0 } else { 5 } }",
            "calc_fee",
            &[],
            "proof_failed",
        ),
        example(
            "真だが手掛かりが足りない",
            "pub open spec fn f(n: nat) -> nat decreases n { if n == 0 { 0 } else { 1 + f((n - 1) as nat) } }
             pub fn calc_fee() -> (r: u64) ensures f(9) == 9 { 0 }",
            "calc_fee",
            &[],
            "proof_failed",
        ),
        example("構文の誤り", "pub fn calc_fee() -> u64 { if }", "calc_fee", &[], "unsupported_syntax"),
        example("型の誤り", "pub fn calc_fee() -> u64 { true }", "calc_fee", &[], "unsupported_syntax"),
    ]);
}

/// どれも、宣言の有無のどちらかで Verus は成功で終わる。
#[test]
fn real_verus_never_accepts_an_unproved_target() {
    assert_real_outcomes(&[
        example(
            "属性をマクロが組み立てる",
            "} macro_rules! m { ($a:ident) => { verus! { #[verifier::$a] pub fn calc_fee() -> (r: u64) ensures r == 0 { 5 } } } }
             m!(external_body); verus! {",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "admit",
            "pub fn calc_fee() -> (r: u64) ensures r == 0 { proof { admit(); } 5 }",
            "calc_fee",
            &[],
            "proof_omitted",
        ),
        example(
            "宣言した前提が対象そのもの",
            "#[verifier::external_body] pub fn calc_fee() -> (r: u64) ensures r == 0 { 5 }
             pub fn other() -> (r: u64) ensures r == 0 { 0 }",
            "calc_fee",
            &["calc_fee"],
            "theorem_missing",
        ),
        example(
            "spec fn",
            "pub open spec fn calc_fee() -> nat { 1 }
             pub fn other() -> (r: u64) ensures r == 0 { 0 }",
            "calc_fee",
            &[],
            "theorem_missing",
        ),
        example(
            "本体の無い宣言",
            "pub trait T { fn calc_fee(&self) -> (r: u64) ensures r == 0; }
             pub fn other() -> (r: u64) ensures r == 0 { 0 }",
            "T::calc_fee",
            &[],
            "theorem_missing",
        ),
        example(
            "停止を仮定する（宣言なし）",
            "#[verifier::assume_termination] pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "停止を仮定する（別の宣言あり）",
            "#[verifier::assume_termination] pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "止まらない関数（宣言なし）",
            "#[verifier::exec_allows_no_decreases_clause] pub fn calc_fee() -> (r: u64) ensures r == 0, r == 1 { loop {} }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "止まらない関数（別の宣言あり）",
            "#[verifier::exec_allows_no_decreases_clause] pub fn calc_fee() -> (r: u64) ensures r == 0, r == 1 { loop {} }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "trusted（宣言なし）",
            "#[verus::trusted] #[verifier::assume_termination] pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "trusted（別の宣言あり）",
            "#[verus::trusted] #[verifier::assume_termination] pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "trusted と、属性を組み立てるマクロ（宣言なし）",
            "} macro_rules! m { ($a:ident) => { verus! { #[verus::trusted] #[verifier::$a] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
             m!(external_body); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "trusted と、属性を組み立てるマクロ（別の宣言あり）",
            "} macro_rules! m { ($a:ident) => { verus! { #[verus::trusted] #[verifier::$a] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
             m!(external_body); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "`#` を呼び出し側から渡すマクロ（宣言なし）",
            "} macro_rules! m { ($h:tt $x:tt) => { verus! { $h [verus::trusted] $h [verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
             m!(# [inline]); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "`#` を呼び出し側から渡すマクロ（別の宣言あり）",
            "} macro_rules! m { ($h:tt $x:tt) => { verus! { $h [verus::trusted] $h [verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
             m!(# [inline]); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "後ろの関数へ付くように見えるマクロ（宣言なし）",
            "} macro_rules! m { ($($t:tt)*) => { verus! { #[verifier::external_body] $($t)* } } }
             m!(pub fn fee() -> (r: u64) ensures r == 0 { 5 }); m!(pub fn other() -> (r: u64) ensures r == 0 { 5 }); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "後ろの関数へ付くように見えるマクロ（別の宣言あり）",
            "} macro_rules! m { ($($t:tt)*) => { verus! { #[verifier::external_body] $($t)* } } }
             m!(pub fn fee() -> (r: u64) ensures r == 0 { 5 }); m!(pub fn other() -> (r: u64) ensures r == 0 { 5 }); verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &["fee"],
            "oracle_used",
        ),
        example(
            "検証しない関数を作る vstd のマクロ（宣言なし）",
            "} use vstd::contrib::exec_spec::*;
             exec_spec_unverified! { pub open spec fn g(x: u64) -> bool { x == 3 } }
             verus! { pub fn calc_fee() -> (r: bool) ensures r == false { exec_g(4) }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "検証しない関数を作る vstd のマクロ（別の宣言あり）",
            "} use vstd::contrib::exec_spec::*;
             exec_spec_unverified! { pub open spec fn g(x: u64) -> bool { x == 3 } }
             verus! { pub fn calc_fee() -> (r: bool) ensures r == false { exec_g(4) }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "ライフタイムの後ろの文字列で隠す（宣言なし）",
            "} macro_rules! m { ($($t:tt)*) => {} } m!('r\"\\\" /* \"); verus! {
             #[verus::trusted] #[verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 }
             // */
             pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "ライフタイムの後ろの文字列で隠す（別の宣言あり）",
            "} macro_rules! m { ($($t:tt)*) => {} } m!('r\"\\\" /* \"); verus! {
             #[verus::trusted] #[verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 }
             // */
             pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "1 行目で隠す（宣言なし）",
            "#!/*
use vstd::prelude::*;
verus! {
#[verus::trusted] #[verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 }
// */
pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }
}
",
            "calc_fee",
            &[],
            "oracle_used",
        ),
        example(
            "1 行目で隠す（別の宣言あり）",
            "#!/*
use vstd::prelude::*;
verus! {
#[verus::trusted] #[verifier::external_body] pub fn other() -> (r: u64) ensures r == 0 { 5 }
// */
pub fn calc_fee() -> (r: u64) ensures r == 0 { other() }
}
",
            "calc_fee",
            &["calc_fee"],
            "oracle_used",
        ),
        example(
            "再帰する spec fn（宣言なし）",
            "pub open spec fn calc_fee(n: nat) -> nat decreases n { if n == 0 { 0 } else { calc_fee((n - 1) as nat) } }",
            "calc_fee",
            &[],
            "theorem_missing",
        ),
        example(
            "再帰する spec fn（別の宣言あり）",
            "pub open spec fn calc_fee(n: nat) -> nat decreases n { if n == 0 { 0 } else { calc_fee((n - 1) as nat) } }",
            "calc_fee",
            &["calc_fee"],
            "theorem_missing",
        ),
        example("`verifier` を呼び出し側から渡すマクロ（宣言なし）", "} macro_rules! m { ($v:ident ! $h:tt $x:tt) => { verus! { $h [$v::exec_allows_no_decreases_clause]
             pub fn calc_fee() -> (r: u64) ensures r == 0, r == 1 { loop {} } } } }
             m!(verifier ! # [inline]); verus! {", "calc_fee", &[], "oracle_used"),
        example("`verifier` を呼び出し側から渡すマクロ（別の宣言あり）", "} macro_rules! m { ($v:ident ! $h:tt $x:tt) => { verus! { $h [$v::exec_allows_no_decreases_clause]
             pub fn calc_fee() -> (r: u64) ensures r == 0, r == 1 { loop {} } } } }
             m!(verifier ! # [inline]); verus! {", "calc_fee", &["fee"], "oracle_used"),
        example("`verus` を呼び出し側から渡すマクロ（宣言なし）", "} macro_rules! m { ($v:ident ! {} $w:ident ! $h:tt $x:tt) => { verus! { $h [$v::trusted] $h [$w::assume_termination]
             pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() } } } }
             m!(verus! {} verifier ! # [inline]); verus! {", "calc_fee", &[], "oracle_used"),
        example("`verus` を呼び出し側から渡すマクロ（別の宣言あり）", "} macro_rules! m { ($v:ident ! {} $w:ident ! $h:tt $x:tt) => { verus! { $h [$v::trusted] $h [$w::assume_termination]
             pub fn calc_fee() -> (r: u64) ensures r == 0 { calc_fee() } } } }
             m!(verus! {} verifier ! # [inline]); verus! {", "calc_fee", &["fee"], "oracle_used"),
        example("名前をつなげて作るマクロ（宣言なし）", "#![feature(macro_metavar_expr_concat)]
use vstd::prelude::*;
macro_rules! m { ($h:tt $x:tt) => { verus! {
$h [${concat(ver, us)}::trusted] $h [${concat(veri, fier)}::${concat(exter, nal_body)}] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
m!(# [inline]);
verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() } }
", "calc_fee", &[], "oracle_used"),
        example("名前をつなげて作るマクロ（別の宣言あり）", "#![feature(macro_metavar_expr_concat)]
use vstd::prelude::*;
macro_rules! m { ($h:tt $x:tt) => { verus! {
$h [${concat(ver, us)}::trusted] $h [${concat(veri, fier)}::${concat(exter, nal_body)}] pub fn other() -> (r: u64) ensures r == 0 { 5 } } } }
m!(# [inline]);
verus! { pub fn calc_fee() -> (r: u64) ensures r == 0 { other() } }
", "calc_fee", &["fee"], "oracle_used"),
    ]);
}

/// `HARMLESS` の名前を全て付けても、成り立つ性質だけが証明される。固定した版を変えたら、ここで確かめ直す。
#[test]
fn real_verus_harmless_attributes_do_not_change_the_answer() {
    assert_real_outcomes(&[
        example(
            "許す属性と成り立つ性質",
            "#[verifier::ext_equal] pub struct P { pub a: Seq<int> }
             #[verifier::reject_recursive_types(T)] pub struct W<T> { pub a: T }
             #[verifier::reject_recursive_types_in_ground_variants(T)] pub struct V<T> { pub a: T }
             pub struct S { a: u64 }
             impl S { #[verifier::type_invariant] spec fn inv(self) -> bool { self.a < 5 } }
             #[verifier::opaque] pub open spec fn f(n: int) -> int { n }
             #[verifier::inline] pub open spec fn g(n: int) -> int { n }
             #[verifier::memoize] pub open spec fn h(n: int) -> int { n }
             #[verifier::nonlinear] pub proof fn k(x: int, y: int) requires x > 0, y > 0 ensures x * y > 0 {}
             #[verifier::rlimit(50)] #[verifier::spinoff_prover]
             #[verifier::loop_isolation(false)] #[verifier::allow_complex_invariants]
             #[verifier::auto_ext_equal(assert)]
             pub fn calc_fee(m: u64) -> (r: u64) requires m < 200 ensures g(h(r as int)) == m {
                 let mut i: u64 = 0;
                 while i < m invariant i <= m, decreases m - i { i = i + 1; }
                 let _ = #[verifier::truncate] (i as u8);
                 i
             }",
            "calc_fee",
            &[],
            "proved",
        ),
        example(
            "許す属性と成り立たない性質",
            "#[verifier::ext_equal] pub struct P { pub a: Seq<int> }
             #[verifier::reject_recursive_types(T)] pub struct W<T> { pub a: T }
             #[verifier::reject_recursive_types_in_ground_variants(T)] pub struct V<T> { pub a: T }
             pub struct S { a: u64 }
             impl S { #[verifier::type_invariant] spec fn inv(self) -> bool { self.a < 5 } }
             #[verifier::opaque] pub open spec fn f(n: int) -> int { n }
             #[verifier::inline] pub open spec fn g(n: int) -> int { n }
             #[verifier::memoize] pub open spec fn h(n: int) -> int { n }
             #[verifier::nonlinear] pub proof fn k(x: int, y: int) requires x > 0, y > 0 ensures x * y > 1 {}
             #[verifier::rlimit(50)] #[verifier::spinoff_prover]
             #[verifier::loop_isolation(false)] #[verifier::allow_complex_invariants]
             #[verifier::auto_ext_equal(assert)]
             pub fn calc_fee(m: u64) -> (r: u64) requires m < 200 ensures g(h(r as int)) == m + 1 {
                 let mut i: u64 = 0;
                 while i < m invariant i <= m, decreases m - i { i = i + 1; }
                 let _ = #[verifier::truncate] (i as u8);
                 i
             }",
            "calc_fee",
            &[],
            "proof_failed",
        ),
    ]);
}
