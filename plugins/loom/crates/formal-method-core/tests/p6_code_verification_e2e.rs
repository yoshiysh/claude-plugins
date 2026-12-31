//! P6 (#578): 固定サンプル（Rust / Verus、TypeScript / LemmaScript → Lean 4）で
//! 1. 境界誤り（`>` vs `>=`）の証明失敗 → `pre_plan` レビュー・`approve-plan` 承認・修正 → 証明通過
//! 2. 独立レビュー（2 段階・異系統 2 モデル）による呼び出し元の仕様抜け検出（`callsite`）→ `return_to: inventory` → 仕様更新・再承認・再証明
//! 3. ビルド／CI 組み込み後の意図的な回帰（値引き前金額に戻す）で証明検査が落ちることの確認
//! 4. `aggregate` による 4 区分（`report_quadrants`）導出と `render` による保証水準（`independently_reviewed_proof`）・4 区分出力
//!
//! を通し検証する。
#![cfg(unix)]
mod common;

use common::container::{Envs, Runtime, call_with, real_image};
use common::{MANIFEST_DIR, assert_conforms, call, run, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const AT: &str = "2027-01-01T00:00:00Z";
const HOLDS: &str = "成り立つ";

fn fixture(rel: &str) -> String {
    fs::read_to_string(
        Path::new(MANIFEST_DIR)
            .join("tests/fixtures/code-verification")
            .join(rel),
    )
    .unwrap_or_else(|e| panic!("fixture {rel} を読めない: {e}"))
}

fn meta(kind: &str, digests: Value) -> Value {
    json!({
        "schema_version": "1",
        "contract_kind": kind,
        "run_id": "run-p6-e2e",
        "input_digests": digests,
        "created_at": AT
    })
}

fn write_contract(dir: &Path, rel: &str, kind: &str, digests: Value, payload: &Value) -> String {
    let doc = json!({ "meta": meta(kind, digests), "payload": payload });
    let bytes = serde_json::to_vec_pretty(&doc).unwrap();
    let path = dir.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, &bytes).unwrap();
    sha256_bytes(&bytes)
}

fn standard_review_policy() -> Value {
    json!({
        "author_model_family": "anthropic",
        "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2,
        "require_callsite_check": true,
        "lightweight_unreviewed": false
    })
}

fn write_pre_plan_reviews(dir: &Path, plan_digest: &str) {
    for family in ["openai", "google"] {
        let rel = format!("out/reviews/pre_plan--extraction--{family}.json");
        write_contract(
            dir,
            &rel,
            "reviews",
            json!([{ "contract": "plan", "path": "out/plan.json", "digest": plan_digest }]),
            &json!({
                "aspect": "extraction",
                "reviewer_model": format!("model-{family}"),
                "model_family": family,
                "review_stage": "pre_plan",
                "passed_inputs": [],
                "items": [],
                "result": HOLDS
            }),
        );
    }
}

fn approve_plan(dir: &Path) {
    let out = call(
        "approve-plan",
        &json!({ "state_dir": dir.to_string_lossy(), "approved_at": AT }),
    );
    assert_conforms(&out, "ApprovePlanOutput");
}

fn call_refusal(sub: &str, input: &Value) -> String {
    let out = run(&[sub], &input.to_string());
    assert_eq!(
        out.code,
        Some(2),
        "{sub} は exit 2 で拒むべき: stdout={} stderr={}",
        out.stdout,
        out.stderr,
    );
    out.stderr.trim().to_string()
}

fn full_passing_reviews() -> Value {
    json!([
        { "aspect": "extraction", "result": HOLDS, "review_stage": "pre_plan", "model_family": "openai" },
        { "aspect": "extraction", "result": HOLDS, "review_stage": "pre_plan", "model_family": "google" },
        { "aspect": "fidelity", "result": HOLDS, "review_stage": "post_proof", "model_family": "openai" },
        { "aspect": "fidelity", "result": HOLDS, "review_stage": "post_proof", "model_family": "google" },
        { "aspect": "callsite", "result": HOLDS, "review_stage": "post_proof", "model_family": "openai" },
        { "aspect": "callsite", "result": HOLDS, "review_stage": "post_proof", "model_family": "google" }
    ])
}

fn callsite_failing_reviews() -> Value {
    json!([
        { "aspect": "extraction", "result": HOLDS, "review_stage": "pre_plan", "model_family": "openai" },
        { "aspect": "extraction", "result": HOLDS, "review_stage": "pre_plan", "model_family": "google" },
        { "aspect": "fidelity", "result": HOLDS, "review_stage": "post_proof", "model_family": "openai" },
        { "aspect": "fidelity", "result": HOLDS, "review_stage": "post_proof", "model_family": "google" },
        {
            "aspect": "callsite",
            "result": "成り立たない",
            "review_stage": "post_proof",
            "model_family": "openai",
            "findings": [{ "ref": "checkout_caller_buggy:値引き前金額 subtotal を渡している" }]
        },
        { "aspect": "callsite", "result": HOLDS, "review_stage": "post_proof", "model_family": "google" }
    ])
}

fn verus_report(entry: &str, ok: bool) -> Value {
    json!({
        "func-details": {},
        "verification-results": {
            "encountered-error": !ok,
            "encountered-vir-error": false,
            "success": ok,
            "verified": if ok { 1 } else { 0 },
            "errors": if ok { 0 } else { 1 },
            "is-verifying-entire-crate": true
        },
        "times-ms": {
            "total": 100,
            "smt": {
                "total": 1,
                "smt-run-module-times": [{
                    "module": "",
                    "time": 1,
                    "function-breakdown": [{
                        "function": format!("target::{entry}"),
                        "def-path": entry,
                        "mode:": "exec",
                        "time": 0,
                        "time-micros": 100,
                        "rlimit": 100,
                        "success": ok
                    }]
                }]
            }
        }
    })
}

fn verus_script(entry: &str, ok: bool) -> String {
    let out = verus_report(entry, ok);
    let exit = if ok { 0 } else { 1 };
    format!("cat <<'OUT'\n{out}\nOUT\nexit {exit}")
}

fn lemmascript_script(entry: &str, ok: bool) -> String {
    if !ok {
        return "case \"$1\" in\n\
         --elaborate)\n\
           printf '%s\\n' '{\"result\":\"proof_failed\",\"detail\":\"unsolved goals\"}'\n\
           exit 1\n\
         ;;\n\
         esac"
            .to_string();
    }
    let check_reply = json!({
        "result": "checked",
        "detail": null,
        "theorem": {
            "name": format!("{entry}.spec"),
            "statement": "∀ total, 0 ≤ total → …",
            "axioms": ["propext", "Classical.choice", "Quot.sound"]
        }
    });
    format!(
        "file=\"$2\"; olean=\"${{2%.ts}}.proof.olean\"\n\
         case \"$1\" in\n\
         --elaborate)\n\
           printf 'olean' > \"$olean\"\n\
           printf '%s\\n' '{{\"result\":\"ok\",\"detail\":null}}'\n\
           exit 0\n\
         ;;\n\
         --check)\n\
           cat <<'OUT'\n{check_reply}\nOUT\n\
           exit 0\n\
         ;;\n\
         esac"
    )
}

#[derive(Clone, Copy)]
enum Lang {
    Rust,
    TypeScript,
}

impl Lang {
    fn language_name(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
        }
    }

    fn adapter(self) -> &'static str {
        match self {
            Self::Rust => "verus",
            Self::TypeScript => "lemmascript",
        }
    }

    fn reason_code(self) -> &'static str {
        match self {
            Self::Rust => "code-verus",
            Self::TypeScript => "code-lemmascript",
        }
    }

    fn ci_command(self) -> &'static str {
        match self {
            Self::Rust => "formal-method-core run-checks --adapter verus",
            Self::TypeScript => "formal-method-core run-checks --adapter lemmascript",
        }
    }

    fn tool_time_limit_seconds(self) -> u64 {
        match self {
            Self::Rust => 60,
            Self::TypeScript => 300,
        }
    }
}

fn setup_scenario_dir(
    name: &str,
    lang: Lang,
    query_rel: &str,
    source: &str,
    proof_opt: Option<(&str, &str)>,
    entry_symbol: &str,
) -> (PathBuf, String) {
    let dir = temp_path(name);
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join(query_rel).parent().unwrap()).unwrap();
    fs::write(dir.join(query_rel), source).unwrap();

    let mut input_refs = vec![query_rel.to_string()];
    let mut code_target = json!({
        "language": lang.language_name(),
        "source_files": [{ "ref": query_rel, "digest": sha256_bytes(source.as_bytes()) }],
        "entry_symbol": entry_symbol,
        "allowed_assumptions": [],
        "ci_command": lang.ci_command()
    });
    if let Some((proof_rel, proof_text)) = proof_opt {
        fs::write(dir.join(proof_rel), proof_text).unwrap();
        input_refs.push(proof_rel.to_string());
        code_target["spec_files"] =
            json!([{ "ref": proof_rel, "digest": sha256_bytes(proof_text.as_bytes()) }]);
    }

    let facts = json!({
        "kind": "code_contract",
        "state_space": "unbounded",
        "certificate": "none",
        "smt_expressible": matches!(lang, Lang::Rust),
        "target_language": lang.language_name()
    });

    write_contract(
        &dir,
        "out/request.json",
        "request",
        json!([]),
        &json!({
            "targets": [{ "id": "t1" }],
            "goals": [{ "id": "g1" }],
            "scope": {
                "include": [{ "kind": "target", "id": "t1" }],
                "exclude": [{
                    "item": { "kind": "goal", "id": "g-perf" },
                    "reason": "画面描画・通貨換算レート取得は仕様の範囲外"
                }]
            },
            "code_verification": {
                "language": lang.language_name(),
                "allowed_assumptions": []
            }
        }),
    );

    write_contract(
        &dir,
        "out/manifest.json",
        "manifest",
        json!([]),
        &json!({
            "targets": [{
                "id": "t1",
                "files": [{
                    "path": query_rel,
                    "abs_path": dir.join(query_rel).to_string_lossy(),
                    "content_hash": sha256_bytes(source.as_bytes()),
                    "bytes": source.len()
                }]
            }],
            "document_rules_digest": sha256_bytes(b"rules")
        }),
    );

    write_contract(
        &dir,
        "out/inventory.json",
        "inventory",
        json!([]),
        &json!({
            "elements": [{
                "id": "e1",
                "kind": "requirement",
                "text": "注文額 50 ドル以上で送料無料（値引き後金額ベース）",
                "source": { "target_id": "t1", "file": query_rel, "span": "L1-L5" }
            }],
            "properties": [{
                "id": "p1",
                "source_ids": ["e1"],
                "statement": "値引き後金額が 50 ドル以上なら送料無料、50 ドル未満なら送料 5 ドル",
                "formalizable": true,
                "nonformal_reason": null
            }],
            "external_dependencies": [],
            "scanned": [],
            "questions": [],
            "verifiability": [{
                "property_id": "p1",
                "gaps": []
            }]
        }),
    );

    let model_digest = write_contract(
        &dir,
        "out/models/m1.json",
        "model",
        json!([]),
        &json!({
            "model_id": "m1",
            "formalism": lang.adapter(),
            "states": [],
            "events": [],
            "transitions": [],
            "queries": [],
            "properties": [{
                "id": "mp1",
                "inventory_property_ids": ["p1"],
                "query_ref": query_rel,
                "facts": facts,
                "code_target": code_target
            }]
        }),
    );

    let plan_digest = write_contract(
        &dir,
        "out/plan.json",
        "plan",
        json!([{ "contract": "model", "path": "out/models/m1.json", "digest": model_digest }]),
        &json!({
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": lang.adapter() }],
                "chosen": {
                    "tool": lang.adapter(),
                    "formalism": lang.adapter(),
                    "guarantee": "無界の証明",
                    "reason_code": lang.reason_code(),
                    "reason": "実コード直接検証"
                },
                "facts": facts
            }],
            "checks": [{
                "id": "c-code",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "adapter": lang.adapter(),
                "inventory_property_ids": ["p1"],
                "input_refs": input_refs,
                "expected": "unsat",
                "tool_time_limit_seconds": lang.tool_time_limit_seconds(),
                "depends_on": []
            }],
            "sanity": [],
            "mutations": [],
            "review_policy": standard_review_policy()
        }),
    );
    (dir, plan_digest)
}

fn read_check_payload(dir: &Path) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-code.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v["payload"].clone()
}

fn run_checks_with_envs(dir: &Path, envs: &Envs) -> Value {
    call_with(
        "run-checks",
        &json!({ "state_dir": dir.to_string_lossy(), "now": "2027-01-01T00:00:01Z" }),
        envs,
        "RunChecksOutput",
    )
}

fn run_full_p6_scenario(lang: Lang, prefix: &str, use_real_container: bool) {
    let (
        buggy_rel,
        buggy_src,
        buggy_proof,
        fixed_rel,
        fixed_src,
        fixed_proof,
        checkout_fixed_rel,
        checkout_fixed_src,
        checkout_fixed_proof,
        checkout_reg_rel,
        checkout_reg_src,
        checkout_reg_proof,
        shipping_entry,
        checkout_entry,
    ) = match lang {
        Lang::Rust => (
            "src/shipping_buggy.rs",
            fixture("rust/shipping_buggy.rs"),
            None,
            "src/shipping_fixed.rs",
            fixture("rust/shipping_fixed.rs"),
            None,
            "src/checkout_fixed.rs",
            fixture("rust/checkout_fixed.rs"),
            None,
            "src/checkout_regressed.rs",
            fixture("rust/checkout_regressed.rs"),
            None,
            "calc_shipping",
            "checkout_shipping",
        ),
        Lang::TypeScript => (
            "src/shipping_buggy.ts",
            fixture("typescript/shipping_buggy.ts"),
            Some((
                "src/shipping_buggy.proof.lean",
                fixture("typescript/shipping_buggy.proof.lean"),
            )),
            "src/shipping_fixed.ts",
            fixture("typescript/shipping_fixed.ts"),
            Some((
                "src/shipping_fixed.proof.lean",
                fixture("typescript/shipping_fixed.proof.lean"),
            )),
            "src/checkout_fixed.ts",
            fixture("typescript/checkout_fixed.ts"),
            Some((
                "src/checkout_fixed.proof.lean",
                fixture("typescript/checkout_fixed.proof.lean"),
            )),
            "src/checkout_regressed.ts",
            fixture("typescript/checkout_regressed.ts"),
            Some((
                "src/checkout_regressed.proof.lean",
                fixture("typescript/checkout_regressed.proof.lean"),
            )),
            "calcShipping",
            "checkoutShipping",
        ),
    };

    let real_rt = if use_real_container {
        let Some(rt) = real_image(lang.adapter()) else {
            return;
        };
        Some(rt)
    } else {
        None
    };

    // 0. 手法選定: code_contract + 言語 → verus / lemmascript（無界の証明）
    let sel_out = call(
        "select-method",
        &json!({
            "properties": [{
                "id": "p1",
                "kind": "code_contract",
                "state_space": "unbounded",
                "certificate": "none",
                "smt_expressible": matches!(lang, Lang::Rust),
                "target_language": lang.language_name()
            }]
        }),
    );
    assert_conforms(&sel_out, "SelectMethodOutput");
    let sel = &sel_out["selections"][0];
    assert_eq!(sel["adapter"], json!(lang.adapter()));
    assert_eq!(sel["guarantee"], json!("無界の証明"));
    assert_eq!(sel["reason_code"], json!(lang.reason_code()));

    // 1a. 計画承認前（out/approval.json 無し）では run-checks が fail-closed で拒否する
    let (buggy_dir, buggy_plan_digest) = setup_scenario_dir(
        &format!("{prefix}-buggy"),
        lang,
        buggy_rel,
        &buggy_src,
        buggy_proof.as_ref().map(|(p, s)| (*p, s.as_str())),
        shipping_entry,
    );
    let err = call_refusal(
        "run-checks",
        &json!({ "state_dir": buggy_dir.to_string_lossy() }),
    );
    assert!(
        err.contains("承認"),
        "未承認の計画は run-checks が拒否すべき: {err}"
    );

    // pre_plan レビュー通過 → approve-plan で out/approval.json を確定
    write_pre_plan_reviews(&buggy_dir, &buggy_plan_digest);
    approve_plan(&buggy_dir);

    // 1b. 既存コード（境界誤り > 50）に対する証明失敗（proof_failed）
    let buggy_check = if let Some(rt) = &real_rt {
        run_checks_with_envs(&buggy_dir, &rt.envs);
        read_check_payload(&buggy_dir)
    } else {
        let script = match lang {
            Lang::Rust => verus_script(shipping_entry, false),
            Lang::TypeScript => lemmascript_script(shipping_entry, false),
        };
        let rt = Runtime::of(&buggy_dir.join("rt"), &[(lang.adapter(), script.as_str())]);
        run_checks_with_envs(&buggy_dir, &rt.envs());
        read_check_payload(&buggy_dir)
    };
    assert_eq!(buggy_check["verdict"], json!("実行失敗"));
    assert_eq!(buggy_check["proof"]["result"], json!("proof_failed"));

    // 1c. 境界修正後（>= 50）の単体証明通過 + 2. 呼び出し元の仕様抜け（callsite 不成立）検出
    let (fixed_dir, fixed_plan_digest) = setup_scenario_dir(
        &format!("{prefix}-fixed"),
        lang,
        fixed_rel,
        &fixed_src,
        fixed_proof.as_ref().map(|(p, s)| (*p, s.as_str())),
        shipping_entry,
    );
    write_pre_plan_reviews(&fixed_dir, &fixed_plan_digest);
    approve_plan(&fixed_dir);

    let fixed_check = if let Some(rt) = &real_rt {
        run_checks_with_envs(&fixed_dir, &rt.envs);
        read_check_payload(&fixed_dir)
    } else {
        let script = match lang {
            Lang::Rust => verus_script(shipping_entry, true),
            Lang::TypeScript => lemmascript_script(shipping_entry, true),
        };
        let rt = Runtime::of(&fixed_dir.join("rt"), &[(lang.adapter(), script.as_str())]);
        run_checks_with_envs(&fixed_dir, &rt.envs());
        read_check_payload(&fixed_dir)
    };
    assert_eq!(fixed_check["verdict"], json!("成功"));
    assert_eq!(fixed_check["proof"]["result"], json!("proved"));

    // callsite 観点で呼び出し元の仕様抜け（値引き前金額渡し）を検出 → return_to: inventory、assurance_level: unverified
    let (caller_rel, caller_src, expected_call) = match lang {
        Lang::Rust => (
            "rust/checkout_caller_buggy.rs",
            fixture("rust/checkout_caller_buggy.rs"),
            "calc_shipping(subtotal)",
        ),
        Lang::TypeScript => (
            "typescript/checkout_caller_buggy.ts",
            fixture("typescript/checkout_caller_buggy.ts"),
            "calcShipping(subtotal)",
        ),
    };
    assert!(
        caller_src.contains(expected_call),
        "呼び出し元 fixture {caller_rel} は値引き前金額 subtotal を渡す欠陥を含むべき"
    );
    let det_callsite_fail = call(
        "check-det",
        &json!({
            "checks": [{
                "id": "c-code",
                "kind": "property",
                "end": fixed_check["end"],
                "proof": fixed_check["proof"]
            }],
            "reviews": callsite_failing_reviews(),
            "review_policy": standard_review_policy()
        }),
    );
    assert_conforms(&det_callsite_fail, "CheckDetOutput");
    assert_eq!(
        det_callsite_fail["review_policy_check"]["satisfied"],
        json!(false)
    );
    assert_eq!(
        det_callsite_fail["review_policy_check"]["assurance_level"],
        json!("unverified")
    );
    let callsite_meaning = det_callsite_fail["meaning"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["aspect"] == "callsite" && m["result"] == "成り立たない")
        .expect("callsite 不成立の meaning が返るべき");
    assert_eq!(callsite_meaning["return_to"]["stage"], json!("inventory"));

    // 2b. 仕様更新・再承認後の呼び出し元込み修正版（checkout_fixed）で再証明 + 2 段階・異系統 2 モデル全通過
    let (checkout_dir, checkout_plan_digest) = setup_scenario_dir(
        &format!("{prefix}-checkout-fixed"),
        lang,
        checkout_fixed_rel,
        &checkout_fixed_src,
        checkout_fixed_proof.as_ref().map(|(p, s)| (*p, s.as_str())),
        checkout_entry,
    );
    write_pre_plan_reviews(&checkout_dir, &checkout_plan_digest);
    approve_plan(&checkout_dir);

    let checkout_check = if let Some(rt) = &real_rt {
        run_checks_with_envs(&checkout_dir, &rt.envs);
        read_check_payload(&checkout_dir)
    } else {
        let script = match lang {
            Lang::Rust => verus_script(checkout_entry, true),
            Lang::TypeScript => lemmascript_script(checkout_entry, true),
        };
        let rt = Runtime::of(
            &checkout_dir.join("rt"),
            &[(lang.adapter(), script.as_str())],
        );
        run_checks_with_envs(&checkout_dir, &rt.envs());
        read_check_payload(&checkout_dir)
    };
    assert_eq!(checkout_check["verdict"], json!("成功"));
    assert_eq!(checkout_check["proof"]["result"], json!("proved"));

    let det_ok = call(
        "check-det",
        &json!({
            "checks": [{
                "id": "c-code",
                "kind": "property",
                "end": checkout_check["end"],
                "proof": checkout_check["proof"]
            }],
            "reviews": full_passing_reviews(),
            "review_policy": standard_review_policy()
        }),
    );
    assert_conforms(&det_ok, "CheckDetOutput");
    assert_eq!(det_ok["review_policy_check"]["satisfied"], json!(true));
    assert_eq!(
        det_ok["review_policy_check"]["assurance_level"],
        json!("independently_reviewed_proof")
    );

    let agg_ok = call(
        "aggregate",
        &json!({
            "state_dir": checkout_dir.to_string_lossy(),
            "properties": [{
                "id": "p1",
                "facts": {
                    "check_verdicts": ["成功"],
                    "formalizable": true,
                    "depends_on_question": false,
                    "correspondence": true,
                    "meaning_confirmed": true,
                    "deterministic_confirmed": true,
                    "composition_applies": false,
                    "composition_confirmed": false,
                    "detection_performed": false,
                    "detection_confirmed": false,
                    "alternative_confirmed": false,
                    "no_suitable_tool": false
                }
            }],
            "confirmations_unresolved": false,
            "uncovered_combinations": 0,
            "pending_questions": 0,
            "all_records_saved": true,
            "detection_unconfirmed": 0,
            "has_counterexample": false,
            "has_unrunnable": false,
            "assurance_level": det_ok["review_policy_check"]["assurance_level"]
        }),
    );
    assert_conforms(&agg_ok, "AggregateOutput");
    assert_eq!(agg_ok["status"], json!("完了"));
    assert_eq!(
        agg_ok["assurance_level"],
        json!("independently_reviewed_proof")
    );
    assert!(
        agg_ok["report_quadrants"]["proved"]
            .as_array()
            .is_some_and(|a| !a.is_empty()),
        "aggregate が report_quadrants.proved を導出すべき: {agg_ok}"
    );
    assert!(
        agg_ok["report_quadrants"]["out_of_scope"]
            .as_array()
            .is_some_and(|a| !a.is_empty()),
        "aggregate が request.scope.exclude から out_of_scope を導出すべき: {agg_ok}"
    );

    // 4. 最終結果の 4 区分報告と ContractResult スキーマ適合・render 出力確認
    let result_payload = json!({
        "status": agg_ok["status"],
        "verified_scope": { "files": [checkout_fixed_rel], "property_ids": ["p1"] },
        "properties": [{
            "id": "p1",
            "verdict": agg_ok["properties"][0]["verdict"],
            "check_ids": ["c-code"],
            "detection": { "status": "検出能力未確認", "mutation_ids": [] }
        }],
        "checks": det_ok["checks"],
        "models": [{ "model_id": "m1", "formalism": lang.adapter() }],
        "confirmations": {
            "deterministic": det_ok["confirmations"],
            "meaning": det_ok["meaning"],
            "judgments": []
        },
        "unverified": [],
        "counterexamples": [],
        "causes": [],
        "questions": [],
        "records": { "state_dir": checkout_dir.to_string_lossy() },
        "performance": {},
        "verifiability": agg_ok["verifiability"],
        "assurance_level": agg_ok["assurance_level"],
        "report_quadrants": agg_ok["report_quadrants"]
    });
    assert_conforms(
        &json!({ "meta": meta("result", json!([])), "payload": result_payload }),
        "ContractResult",
    );

    let rendered = call("render", &json!({ "result": result_payload }));
    assert_conforms(&rendered, "RenderOutput");
    let md = rendered["markdown"].as_str().unwrap();
    assert!(md.contains("independently_reviewed_proof"), "{md}");
    assert!(md.contains("## 4 区分"), "{md}");
    assert!(md.contains("数学的に証明"), "{md}");
    assert!(md.contains("テスト"), "{md}");
    assert!(md.contains("前提"), "{md}");
    assert!(md.contains("範囲外"), "{md}");

    // 3. CI 組み込み後の意図的な回帰（値引き前金額に戻す）で証明検査が落ち、aggregate も停止・unverified になる
    let (reg_dir, reg_plan_digest) = setup_scenario_dir(
        &format!("{prefix}-regressed"),
        lang,
        checkout_reg_rel,
        &checkout_reg_src,
        checkout_reg_proof.as_ref().map(|(p, s)| (*p, s.as_str())),
        checkout_entry,
    );
    write_pre_plan_reviews(&reg_dir, &reg_plan_digest);
    approve_plan(&reg_dir);

    let reg_check = if let Some(rt) = &real_rt {
        run_checks_with_envs(&reg_dir, &rt.envs);
        read_check_payload(&reg_dir)
    } else {
        let script = match lang {
            Lang::Rust => verus_script(checkout_entry, false),
            Lang::TypeScript => lemmascript_script(checkout_entry, false),
        };
        let rt = Runtime::of(&reg_dir.join("rt"), &[(lang.adapter(), script.as_str())]);
        run_checks_with_envs(&reg_dir, &rt.envs());
        read_check_payload(&reg_dir)
    };
    assert_eq!(reg_check["verdict"], json!("実行失敗"));
    assert_eq!(reg_check["proof"]["result"], json!("proof_failed"));

    let agg_reg = call(
        "aggregate",
        &json!({
            "state_dir": reg_dir.to_string_lossy(),
            "properties": [{
                "id": "p1",
                "facts": {
                    "check_verdicts": [reg_check["verdict"]],
                    "formalizable": true,
                    "depends_on_question": false,
                    "correspondence": true,
                    "meaning_confirmed": true,
                    "deterministic_confirmed": true,
                    "composition_applies": false,
                    "composition_confirmed": false,
                    "detection_performed": false,
                    "detection_confirmed": false,
                    "alternative_confirmed": false,
                    "no_suitable_tool": false
                }
            }],
            "confirmations_unresolved": false,
            "uncovered_combinations": 0,
            "pending_questions": 0,
            "all_records_saved": true,
            "detection_unconfirmed": 0,
            "has_counterexample": false,
            "has_unrunnable": false,
            "assurance_level": "independently_reviewed_proof"
        }),
    );
    assert_conforms(&agg_reg, "AggregateOutput");
    assert_eq!(agg_reg["status"], json!("停止"));
    assert_eq!(agg_reg["assurance_level"], json!("unverified"));
}

#[test]
fn p6_rust_verus_shipping_coupon_e2e() {
    run_full_p6_scenario(Lang::Rust, "p6-rust", false);
}

#[test]
fn p6_typescript_lemmascript_shipping_coupon_e2e() {
    run_full_p6_scenario(Lang::TypeScript, "p6-ts", false);
}

/// 実物の Verus コンテナ（`make test-verus` / CI）で同じ固定サンプルを通し検証する。
#[test]
fn real_verus_p6_shipping_coupon_e2e() {
    run_full_p6_scenario(Lang::Rust, "p6-real-rust", true);
}

/// 実物の LemmaScript コンテナ（`make test-lemmascript` / CI）で同じ固定サンプルを通し検証する。
#[test]
fn real_lemmascript_p6_shipping_coupon_e2e() {
    run_full_p6_scenario(Lang::TypeScript, "p6-real-ts", true);
}
