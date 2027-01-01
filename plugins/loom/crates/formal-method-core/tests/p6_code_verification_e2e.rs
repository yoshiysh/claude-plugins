//! P6 (#578): 固定サンプル（Rust / Verus、TypeScript / LemmaScript → Lean 4）で
//! 1. 境界誤り（`>` vs `>=`）の証明失敗 → `pre_plan` レビュー・`approve-plan` 承認・修正 → 証明通過
//! 2. 固定値で与えた独立レビューの結果（`callsite` の不成立。欠陥の検出そのものは確かめない）→ `return_to: inventory` → 仕様更新・再承認・再証明
//! 3. 証明後の意図的な回帰（値引き前金額に戻す）で、承認済みのまま流すと証明を始めずに前の記録を消し、新しい run で承認し直しても証明が通らないこと
//! 4. `aggregate` による 4 区分（`report_quadrants`）導出と `render` による保証水準（`independently_reviewed_proof`）・4 区分出力
//!
//! を通し検証する。
#![cfg(unix)]
mod common;

use common::container::{Envs, RealImage, Runtime, call_with, real_image};
use common::lemmascript::{checked, elaborated, reply as lemmascript_reply, steps};
use common::verus::{reply as verus_reply, report};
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

    fn ci_command(self, query_rel: &str) -> String {
        match self {
            Self::Rust => format!("verus --crate-type=lib --no-cheating {query_rel}"),
            Self::TypeScript => format!("lsc check --backend=lean {query_rel}"),
        }
    }

    /// 偽の検証器の本文。`ok` は証明の成否。
    fn fake_tool(self, entry: &str, ok: bool) -> String {
        match (self, ok) {
            (Self::Rust, _) => verus_reply(&report(&[(entry, ok)]), "", i32::from(!ok)),
            (Self::TypeScript, true) => {
                let theorem = checked(&format!("{entry}.spec"), &["propext"]);
                steps(&elaborated(), &lemmascript_reply(&theorem, 0))
            }
            (Self::TypeScript, false) => {
                let failed = json!({ "result": "proof_failed", "detail": "unsolved goals" });
                steps(&lemmascript_reply(&failed, 1), "exit 1")
            }
        }
    }

    fn sample(self, name: &str, entry: &'static str) -> Sample {
        let (folder, ext) = match self {
            Self::Rust => ("rust", "rs"),
            Self::TypeScript => ("typescript", "ts"),
        };
        Sample {
            query_rel: format!("src/{name}.{ext}"),
            source: fixture(&format!("{folder}/{name}.{ext}")),
            proof: matches!(self, Self::TypeScript).then(|| {
                let file = format!("{name}.proof.lean");
                (format!("src/{file}"), fixture(&format!("{folder}/{file}")))
            }),
            entry,
        }
    }

    fn tool_time_limit_seconds(self) -> u64 {
        match self {
            Self::Rust => 60,
            Self::TypeScript => 300,
        }
    }
}

/// 固定サンプルの 1 組。
struct Sample {
    query_rel: String,
    source: String,
    proof: Option<(String, String)>,
    entry: &'static str,
}

fn setup_scenario_dir(name: &str, lang: Lang, sample: &Sample) -> (PathBuf, String) {
    let (query_rel, source) = (sample.query_rel.as_str(), sample.source.as_str());
    let dir = temp_path(name);
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join(query_rel).parent().unwrap()).unwrap();
    fs::write(dir.join(query_rel), source).unwrap();

    let mut input_refs = vec![query_rel.to_string()];
    let mut code_target = json!({
        "language": lang.language_name(),
        "source_files": [{ "ref": query_rel, "digest": sha256_bytes(source.as_bytes()) }],
        "entry_symbol": sample.entry,
        "allowed_assumptions": [],
        "ci_command": lang.ci_command(query_rel)
    });
    if let Some((proof_rel, proof_text)) = &sample.proof {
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

/// 承認済みの計画を流し、`run-checks` の出力を返す。`real` が無ければ、`ok` で終わる偽の検証器を使う。
fn prove(lang: Lang, real: Option<&RealImage>, dir: &Path, entry: &str, ok: bool) -> Value {
    match real {
        Some(rt) => run_checks_with_envs(dir, &rt.envs),
        None => run_checks_with_envs(dir, &fake_runtime(lang, dir, entry, ok).envs()),
    }
}

fn fake_runtime(lang: Lang, dir: &Path, entry: &str, ok: bool) -> Runtime {
    let script = lang.fake_tool(entry, ok);
    Runtime::of(&dir.join("rt"), &[(lang.adapter(), script.as_str())])
}

fn run_full_p6_scenario(lang: Lang, prefix: &str, use_real_container: bool) {
    let (shipping, checkout) = match lang {
        Lang::Rust => ("calc_shipping", "checkout_shipping"),
        Lang::TypeScript => ("calcShipping", "checkoutShipping"),
    };
    let buggy = lang.sample("shipping_buggy", shipping);
    let fixed = lang.sample("shipping_fixed", shipping);
    let checkout_fixed = lang.sample("checkout_fixed", checkout);
    let regressed = lang.sample("checkout_regressed", checkout);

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
    let (buggy_dir, buggy_plan_digest) =
        setup_scenario_dir(&format!("{prefix}-buggy"), lang, &buggy);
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
    prove(lang, real_rt.as_ref(), &buggy_dir, buggy.entry, false);
    let buggy_check = read_check_payload(&buggy_dir);
    assert_eq!(buggy_check["verdict"], json!("実行失敗"));
    assert_eq!(buggy_check["proof"]["result"], json!("proof_failed"));

    // 1c. 境界修正後（>= 50）の単体証明通過 + 2. callsite 不成立の差し戻し
    let (fixed_dir, fixed_plan_digest) =
        setup_scenario_dir(&format!("{prefix}-fixed"), lang, &fixed);
    write_pre_plan_reviews(&fixed_dir, &fixed_plan_digest);
    approve_plan(&fixed_dir);

    prove(lang, real_rt.as_ref(), &fixed_dir, fixed.entry, true);
    let fixed_check = read_check_payload(&fixed_dir);
    assert_eq!(fixed_check["verdict"], json!("成功"));
    assert_eq!(fixed_check["proof"]["result"], json!("proved"));

    // callsite 観点の不成立（呼び出し元の値引き前金額渡し。レビューの結果は固定値）→ return_to: inventory、assurance_level: unverified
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
    let (checkout_dir, checkout_plan_digest) =
        setup_scenario_dir(&format!("{prefix}-checkout-fixed"), lang, &checkout_fixed);
    write_pre_plan_reviews(&checkout_dir, &checkout_plan_digest);
    approve_plan(&checkout_dir);

    prove(
        lang,
        real_rt.as_ref(),
        &checkout_dir,
        checkout_fixed.entry,
        true,
    );
    let checkout_check = read_check_payload(&checkout_dir);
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
        "verified_scope": { "files": [checkout_fixed.query_rel], "property_ids": ["p1"] },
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

    // 3a. 承認済みの計画のまま本文だけが回帰版に変わると、証明を始めず、前の成功の記録も残さない
    fs::write(
        checkout_dir.join(&checkout_fixed.query_rel),
        &regressed.source,
    )
    .unwrap();
    let changed = match &real_rt {
        Some(rt) => run_checks_with_envs(&checkout_dir, &rt.envs),
        None => {
            let rt = fake_runtime(lang, &checkout_dir, checkout, true);
            let before = rt.starts().len();
            assert_ne!(before, 0, "修正版の証明の起動が跡に残っているべき");
            let out = run_checks_with_envs(&checkout_dir, &rt.envs());
            assert_eq!(rt.starts().len(), before, "コンテナを起動した: {out}");
            out
        }
    };
    let reason = changed["skipped"][0]["reason"].as_str().unwrap_or_default();
    assert!(reason.contains("digest"), "{changed}");
    assert_eq!(changed["executed"], json!([]), "{changed}");
    assert!(!checkout_dir.join("out/checks/c-code.json").exists());

    // 3b. 回帰版を新しい run で承認し直しても証明が通らず、aggregate は停止・unverified になる
    let (reg_dir, reg_plan_digest) =
        setup_scenario_dir(&format!("{prefix}-regressed"), lang, &regressed);
    write_pre_plan_reviews(&reg_dir, &reg_plan_digest);
    approve_plan(&reg_dir);

    prove(lang, real_rt.as_ref(), &reg_dir, regressed.entry, false);
    let reg_check = read_check_payload(&reg_dir);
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
