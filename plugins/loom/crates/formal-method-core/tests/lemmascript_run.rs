//! P3 (#575): LemmaScript（TypeScript → Lean 4 実コード直接検証）の結合テスト。
//! 偽コンテナ実行環境を使って、正常証明・境界バグ（反例）・抜け道（sorry / admit / 未宣言 assume / 未宣言 trusted / 未宣言 axiom / Lean 側 has_sorry・不正公理）拒否・
//! 明示前提許容・非対応 TS 構文・lean-toolchain 版不一致・verified=0・時間切れ・イメージ未準備時の未実行・ローカル lsc 未起動を検証する。
#![cfg(unix)]
mod common;

use common::container::{Runtime, absent, call_with, version_of};
use common::lean::install_trap;
use common::{assert_conforms, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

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
    let digest = sha256_bytes(source.as_bytes());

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
            "properties": [{
                "id": "mp1",
                "inventory_property_ids": ["p1"],
                "query_ref": "src/shipping.ts",
                "facts": {
                    "kind": "code_contract",
                    "state_space": "unbounded",
                    "certificate": "none",
                    "smt_expressible": false,
                    "target_language": "typescript"
                },
                "code_target": {
                    "language": "typescript",
                    "source_files": [{ "ref": "src/shipping.ts", "digest": digest }],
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

fn run_ls(dir: &Path, script: &str) -> (Value, Value) {
    let rt = Runtime::of(&dir.join("rt"), &[("lemmascript", script)]);
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "now": "2026-12-30T00:00:01Z"
    });
    let out = call_with("run-checks", &req, &rt.envs(), "RunChecksOutput");
    (out, read_record(dir))
}

#[test]
fn lemmascript_proves_a_valid_typescript_function() {
    let src = "//@ requires total >= 0\n//@ ensures (total >= 50 => result == 0) && (total < 50 => result == 5)\nexport function calcFee(total: number): number { return total >= 50 ? 0 : 5; }\n";
    let dir = setup_state("ls-ok", src, "calcFee", &[], 10);
    let script = r#"printf '{"success":true,"verified":1,"errors":0,"axioms":["propext","Classical.choice"]}\n'; exit 0"#;
    let (out, rec) = run_ls(&dir, script);
    assert_eq!(out["ok"], json!(true));
    assert_eq!(rec["payload"]["verdict"], json!("成功"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proved"));
    assert_eq!(rec["payload"]["proof"]["theorem"], json!("calcFee"));
    assert_eq!(
        rec["payload"]["proof"]["tool_version"],
        json!(version_of("lemmascript"))
    );
    assert_eq!(
        rec["payload"]["performance"]["static_checks"]["performed"],
        json!(false)
    );
}

#[test]
fn lemmascript_reports_counterexample_on_postcondition_failure() {
    let src = "//@ requires total >= 0\n//@ ensures total >= 50 => result == 0\nexport function calcFee(total: number): number { return total > 50 ? 0 : 5; }\n";
    let dir = setup_state("ls-cex", src, "calcFee", &[], 10);
    let script = r#"printf '{"success":false,"verified":0,"errors":1,"error_message":"postcondition failed at total = 50"}\n'; exit 1"#;
    let (_, rec) = run_ls(&dir, script);
    assert_eq!(rec["payload"]["verdict"], json!("反例"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proof_failed"));
    assert_eq!(
        rec["payload"]["counterexample"]["kind"],
        json!("lemmascript_verification_error")
    );
    assert_eq!(rec["payload"]["counterexample"]["errors"], json!(1));
}

#[test]
fn lemmascript_rejects_static_and_lean_backend_loopholes() {
    let ok_script = r#"printf '{"success":true,"verified":1,"errors":0,"axioms":[]}\n'; exit 0"#;

    // 1. //@ sorry は allowed_assumptions に書いても常に proof_omitted
    let dir = setup_state(
        "ls-sorry",
        "//@ proof sorry\nexport function calcFee(total: number): number { return 0; }\n",
        "calcFee",
        &["sorry"],
        10,
    );
    let (_, rec) = run_ls(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proof_omitted"));

    // 2. 未宣言の //@ assume は oracle_used
    let dir = setup_state(
        "ls-assume",
        "//@ assume total >= 50\nexport function calcFee(total: number): number { return 0; }\n",
        "calcFee",
        &[],
        10,
    );
    let (_, rec) = run_ls(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("oracle_used"));

    // 3. 未宣言の //@ trusted は oracle_used、宣言済みなら成功
    let trusted_src = "//@ trusted\nexport function couponDiscount(): number { return 10; }\nexport function calcFee(total: number): number { return total >= 50 ? 0 : 5; }\n";
    let dir = setup_state("ls-trusted-unlisted", trusted_src, "calcFee", &[], 10);
    let (_, rec) = run_ls(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("oracle_used"));

    let dir = setup_state(
        "ls-trusted-allowed",
        trusted_src,
        "calcFee",
        &["couponDiscount"],
        10,
    );
    let (_, rec) = run_ls(&dir, ok_script);
    assert_eq!(rec["payload"]["verdict"], json!("成功"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proved"));

    // 4. Lean バックエンド出力が has_sorry / 未許可公理を返した場合も拒否
    let clean_src =
        "export function calcFee(total: number): number { return total >= 50 ? 0 : 5; }\n";
    let dir = setup_state("ls-lean-sorry", clean_src, "calcFee", &[], 10);
    let lean_sorry = r#"printf '{"success":true,"verified":1,"errors":0,"has_sorry":true,"axioms":["sorryAx"]}\n'; exit 0"#;
    let (_, rec) = run_ls(&dir, lean_sorry);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proof_omitted"));

    let dir = setup_state("ls-lean-axiom", clean_src, "calcFee", &[], 10);
    let lean_ax = r#"printf '{"success":true,"verified":1,"errors":0,"axioms":["propext","Custom.unsafeAxiom"]}\n'; exit 0"#;
    let (_, rec) = run_ls(&dir, lean_ax);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("axiom_added"));
}

#[test]
fn lemmascript_reports_unsupported_syntax_toolchain_mismatch_and_zero_verified() {
    let src = "export function calcFee(total: number): number { return 0; }\n";

    let dir = setup_state("ls-unsup", src, "calcFee", &[], 10);
    let unsup = r#"printf '{"success":false,"verified":0,"errors":0,"unsupported_syntax":true,"error_message":"async generator not supported"}\n'; exit 1"#;
    let (_, rec) = run_ls(&dir, unsup);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(
        rec["payload"]["proof"]["result"],
        json!("unsupported_syntax")
    );

    let dir = setup_state("ls-toolchain", src, "calcFee", &[], 10);
    let mismatch = r#"printf '{"success":false,"verified":0,"errors":0,"toolchain_mismatch":true,"error_message":"lean-toolchain mismatch"}\n'; exit 1"#;
    let (_, rec) = run_ls(&dir, mismatch);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("invalid_target"));

    let dir = setup_state("ls-zero", src, "calcFee", &[], 10);
    let zero = r#"printf '{"success":true,"verified":0,"errors":0}\n'; exit 0"#;
    let (_, rec) = run_ls(&dir, zero);
    assert_eq!(rec["payload"]["verdict"], json!("実行失敗"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("theorem_missing"));
}

#[test]
fn lemmascript_stops_on_time_limit() {
    let src = "export function calcFee(total: number): number { return 0; }\n";
    let dir = setup_state("ls-timeout", src, "calcFee", &[], 1);
    let (_, rec) = run_ls(&dir, "sleep 5");
    assert_eq!(rec["payload"]["verdict"], json!("時間切れ"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("timeout"));
}

#[test]
fn lemmascript_without_image_records_not_run_and_never_runs_local_lsc() {
    let src = "export function calcFee(total: number): number { return 0; }\n";
    let dir = setup_state("ls-no-image", src, "calcFee", &[], 10);
    let bin = dir.join("local-bin");
    let trap = dir.join("local-lsc-called");
    fs::create_dir_all(&bin).unwrap();
    install_trap(&bin.join("lsc"), &trap);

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
    assert!(!trap.exists(), "ローカルの lsc を起動してはならない");
}

#[test]
fn check_model_rejects_invalid_lemmascript_property() {
    let input = json!({
        "model": {
            "model_id": "m1",
            "formalism": "lemmascript",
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
                    "smt_expressible": false,
                    "target_language": "typescript"
                },
                "code_target": {
                    "language": "rust",
                    "source_files": [{ "ref": "src/shipping.rs", "digest": sha256_bytes(b"fn calc_fee(n: u64) -> u64 { 0 }") }],
                    "entry_symbol": "calc_fee",
                    "allowed_assumptions": []
                }
            }]
        },
        "smt_files": {
            "src/shipping.rs": "fn calc_fee(n: u64) -> u64 { 0 }"
        }
    });
    let out = call("check-model", &input);
    let defects = out["defects"].as_array().unwrap();
    assert!(
        defects.iter().any(|d| d["key"]
            .as_str()
            .unwrap_or("")
            .contains("lemmascript-query")),
        "非 .ts の query_ref を欠陥にする: {defects:?}"
    );
    assert!(
        defects.iter().any(|d| d["key"]
            .as_str()
            .unwrap_or("")
            .contains("lemmascript-language")),
        "typescript 以外の code_target.language を欠陥にする: {defects:?}"
    );
}
