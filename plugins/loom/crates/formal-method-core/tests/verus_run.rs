//! P2 (#574): Verus（Rust 実コード直接検証）の結合テスト。
//! 偽コンテナ実行環境を使って、正常証明・境界バグ（反例）・抜け道（admit / assume / 未宣言 external_body / axiom）拒否・
//! 明示前提許容・VIR エラー・verified=0・時間切れ・イメージ未準備時の未実行・ローカル Verus 未起動を検証する。
#![cfg(unix)]
mod common;

use common::container::{Runtime, absent, call_with, version_of};
use common::lean::install_trap;
use common::{assert_conforms, call, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const DIGEST: &str = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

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
            "properties": [{
                "id": "mp1",
                "inventory_property_ids": ["p1"],
                "query_ref": "src/shipping.rs",
                "facts": {
                    "kind": "code_contract",
                    "state_space": "unbounded",
                    "certificate": "none",
                    "smt_expressible": true,
                    "target_language": "rust"
                },
                "code_target": {
                    "language": "rust",
                    "source_files": [{ "ref": "src/shipping.rs", "digest": DIGEST }],
                    "entry_symbol": entry_symbol,
                    "allowed_assumptions": allowed_assumptions
                }
            }]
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
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-verus.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v
}

fn run_verus(dir: &Path, script: &str) -> (Value, Value) {
    let rt = Runtime::of(&dir.join("rt"), &[("verus", script)]);
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "now": "2026-12-30T00:00:01Z"
    });
    let out = call_with("run-checks", &req, &rt.envs(), "RunChecksOutput");
    (out, read_record(dir))
}

#[test]
fn verus_proves_a_valid_rust_function() {
    let src = "fn calc_fee(total: u64) -> u64 { if total >= 50 { 0 } else { 5 } }\n";
    let dir = setup_state("verus-ok", src, "shipping::calc_fee", &[], 10);
    let script = r#"printf '{"verification-results":{"encountered-vir-error":false,"success":true,"verified":1,"errors":0}}\n'; exit 0"#;
    let (out, rec) = run_verus(&dir, script);
    assert_eq!(out["ok"], json!(true));
    assert_eq!(rec["payload"]["verdict"], json!("成功"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proved"));
    assert_eq!(
        rec["payload"]["proof"]["theorem"],
        json!("shipping::calc_fee")
    );
    assert_eq!(
        rec["payload"]["proof"]["tool_version"],
        json!(version_of("verus"))
    );
}

#[test]
fn verus_reports_counterexample_on_postcondition_failure() {
    let src = "fn calc_fee(total: u64) -> u64 { if total > 50 { 0 } else { 5 } }\n";
    let dir = setup_state("verus-cex", src, "shipping::calc_fee", &[], 10);
    let script = r#"printf '{"verification-results":{"encountered-vir-error":false,"success":false,"verified":0,"errors":1}}\n'; printf 'error: postcondition not satisfied at total == 50\n' >&2; exit 1"#;
    let (_out, rec) = run_verus(&dir, script);
    assert_eq!(rec["payload"]["verdict"], json!("反例"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proof_failed"));
    assert_eq!(
        rec["payload"]["counterexample"]["kind"],
        json!("verus_verification_error")
    );
    assert_eq!(rec["payload"]["counterexample"]["errors"], json!(1));
}

#[test]
fn verus_rejects_loopholes_even_when_tool_reports_success() {
    let ok_script = r#"printf '{"verification-results":{"encountered-vir-error":false,"success":true,"verified":1,"errors":0}}\n'; exit 0"#;

    // 1. admit() は allowed_assumptions に書いても常に proof_omitted で拒否
    let dir = setup_state(
        "verus-admit",
        "fn calc_fee(total: u64) -> u64 { admit(); 0 }\n",
        "shipping::calc_fee",
        &["admit"],
        10,
    );
    let (_, rec) = run_verus(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proof_omitted"));

    // 2. 未宣言の assume(...) は oracle_used で拒否
    let dir = setup_state(
        "verus-assume",
        "fn calc_fee(total: u64) -> u64 { assume(total >= 50); 0 }\n",
        "shipping::calc_fee",
        &[],
        10,
    );
    let (_, rec) = run_verus(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("oracle_used"));

    // 3. 未宣言の #[verifier::external_body] は oracle_used で拒否
    let ext_src = "#[verifier::external_body]\nfn coupon_discount() -> u64 { 10 }\nfn calc_fee(total: u64) -> u64 { if total >= 50 { 0 } else { 5 } }\n";
    let dir = setup_state("verus-ext-unlisted", ext_src, "shipping::calc_fee", &[], 10);
    let (_, rec) = run_verus(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("oracle_used"));

    // 4. 明示宣言された #[verifier::external_body] は許可され成功になる
    let dir = setup_state(
        "verus-ext-allowed",
        ext_src,
        "shipping::calc_fee",
        &["coupon_discount"],
        10,
    );
    let (_, rec) = run_verus(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("成功"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proved"));

    // 5. 未宣言の axiom fn は axiom_added で拒否
    let dir = setup_state(
        "verus-axiom",
        "axiom fn magic_axiom();\nfn calc_fee(total: u64) -> u64 { 0 }\n",
        "shipping::calc_fee",
        &[],
        10,
    );
    let (_, rec) = run_verus(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("axiom_added"));
}

#[test]
fn verus_reports_unsupported_syntax_and_zero_verified() {
    let src = "fn calc_fee(total: u64) -> u64 { 0 }\n";

    let dir = setup_state("verus-vir-err", src, "shipping::calc_fee", &[], 10);
    let vir_script = r#"printf '{"verification-results":{"encountered-vir-error":true,"success":false,"verified":0,"errors":0}}\n'; printf 'error: unsupported async fn\n' >&2; exit 1"#;
    let (_, rec) = run_verus(&dir, vir_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(
        rec["payload"]["proof"]["result"],
        json!("unsupported_syntax")
    );

    let dir = setup_state("verus-zero", src, "shipping::calc_fee", &[], 10);
    let zero_script = r#"printf '{"verification-results":{"encountered-vir-error":false,"success":true,"verified":0,"errors":0}}\n'; exit 0"#;
    let (_, rec) = run_verus(&dir, zero_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("theorem_missing"));
}

#[test]
fn verus_stops_on_time_limit() {
    let src = "fn calc_fee(total: u64) -> u64 { 0 }\n";
    let dir = setup_state("verus-timeout", src, "shipping::calc_fee", &[], 1);
    let (_, rec) = run_verus(&dir, "sleep 5");
    assert_eq!(rec["payload"]["verdict"], json!("時間切れ"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("timeout"));
}

#[test]
fn verus_without_image_records_not_run_and_never_runs_local_verus() {
    let src = "fn calc_fee(total: u64) -> u64 { 0 }\n";
    let dir = setup_state("verus-no-image", src, "shipping::calc_fee", &[], 10);
    let bin = dir.join("local-bin");
    let trap = dir.join("local-verus-called");
    fs::create_dir_all(&bin).unwrap();
    install_trap(&bin.join("verus"), &trap);

    let mut envs = absent(&dir);
    envs.push(("PATH", bin.to_string_lossy().into_owned()));
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "now": "2026-12-30T00:00:01Z"
    });
    let out = call_with("run-checks", &req, &envs, "RunChecksOutput");
    assert_eq!(out["ok"], json!(false));
    let rec = read_record(&dir);
    assert_eq!(rec["payload"]["verdict"], json!("未実行"));
    assert!(rec["payload"]["unavailable_reason"].is_object());
    assert!(!trap.exists(), "ローカルの verus を起動してはならない");
}

#[test]
fn check_model_rejects_invalid_verus_property() {
    let input = json!({
        "model": {
            "model_id": "m1",
            "formalism": "verus",
            "states": [],
            "events": [],
            "transitions": [],
            "queries": [],
            "properties": [{
                "id": "mp1",
                "inventory_property_ids": ["p1"],
                "query_ref": "src/shipping.ts",
                "facts": {
                    "kind": "code_contract",
                    "state_space": "unbounded",
                    "certificate": "none",
                    "smt_expressible": true,
                    "target_language": "rust"
                },
                "code_target": {
                    "language": "typescript",
                    "source_files": [{ "ref": "src/shipping.ts", "digest": DIGEST }],
                    "entry_symbol": "calcFee",
                    "allowed_assumptions": []
                }
            }]
        },
        "smt_files": {
            "src/shipping.ts": "export function calcFee(n: number) { return n >= 50 ? 0 : 5; }"
        }
    });
    let out = call("check-model", &input);
    let defects = out["defects"].as_array().unwrap();
    assert!(
        defects
            .iter()
            .any(|d| d["key"].as_str().unwrap_or("").contains("verus-query")),
        "非 .rs の query_ref を欠陥にする: {defects:?}"
    );
    assert!(
        defects
            .iter()
            .any(|d| d["key"].as_str().unwrap_or("").contains("verus-language")),
        "rust 以外の code_target.language を欠陥にする: {defects:?}"
    );
}
