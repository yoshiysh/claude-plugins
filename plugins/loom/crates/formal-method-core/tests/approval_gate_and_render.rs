//! 計画の承認（`approve-plan` と `run-checks` の拒否）・依頼の `code_verification`・4 区分報告（`aggregate`・`render`）。
mod common;

use common::{assert_conforms, call, run, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const AT: &str = "2026-12-31T00:00:00Z";
const MODEL: &str = "out/models/m1.json";
const HOLDS: &str = "成り立つ";

fn write_contract(state: &Path, rel: &str, kind: &str, digests: &Value, payload: &Value) {
    let path = state.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let contract = json!({
        "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "run-p5",
            "created_at": AT, "input_digests": digests },
        "payload": payload
    });
    fs::write(path, contract.to_string()).unwrap();
}

fn policy() -> Value {
    json!({
        "author_model_family": "anthropic",
        "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2,
        "require_callsite_check": true,
        "lightweight_unreviewed": false
    })
}

fn policy_with(key: &str, value: Value) -> Value {
    let mut policy = policy();
    policy[key] = value;
    policy
}

fn write_plan(state: &Path, policy: &Value) {
    let mut payload = json!({ "selection": [], "checks": [], "sanity": [], "mutations": [] });
    if !policy.is_null() {
        payload["review_policy"] = policy.clone();
    }
    let models: Vec<Value> = fs::read(state.join(MODEL))
        .iter()
        .map(|b| json!({ "contract": "model", "path": MODEL, "digest": sha256_bytes(b) }))
        .collect();
    write_contract(state, "out/plan.json", "plan", &json!(models), &payload);
}

fn plan_digest(state: &Path) -> String {
    sha256_bytes(&fs::read(state.join("out/plan.json")).unwrap())
}

/// 今の計画を見た、計画前の抽出のレビュー。
fn write_review(state: &Path, family: &str, result: &str) {
    let digests =
        json!([{ "contract": "plan", "path": "out/plan.json", "digest": plan_digest(state) }]);
    let payload = json!({
        "aspect": "extraction", "reviewer_model": "model-x", "model_family": family,
        "review_stage": "pre_plan", "passed_inputs": [], "items": [], "result": result
    });
    let rel = format!("out/reviews/pre_plan--extraction--{family}.json");
    write_contract(state, &rel, "reviews", &digests, &payload);
}

fn write_reviews(state: &Path) {
    write_review(state, "openai", HOLDS);
    write_review(state, "google", HOLDS);
}

fn write_request(state: &Path, conditions: &Value) {
    let mut payload = json!({
        "targets": [{ "id": "t1" }],
        "goals": [{ "id": "g1" }],
        "scope": { "include": [{ "kind": "target", "id": "t1" }], "exclude": [
            { "item": { "kind": "goal", "id": "g2" }, "reason": "別の依頼で扱う" },
            { "item": { "kind": "location", "target_id": "t1", "file": "a.rs", "span": "L1-L3" },
              "reason": "生成したコード" }
        ] }
    });
    if !conditions.is_null() {
        payload["code_verification"] = conditions.clone();
    }
    write_contract(state, "out/request.json", "request", &json!([]), &payload);
}

fn write_code_model(state: &Path, language: &str, assumptions: &[&str]) {
    let digest = format!("sha256:{}", "0".repeat(64));
    let payload = json!({
        "model_id": "m1", "formalism": "verus", "states": [], "events": [], "transitions": [],
        "queries": [], "properties": [{ "id": "mp1", "code_target": {
            "language": language, "source_files": [{ "ref": "a.rs", "digest": digest }],
            "entry_symbol": "f", "allowed_assumptions": assumptions
        } }]
    });
    write_contract(state, MODEL, "model", &json!([]), &payload);
}

/// 計画と、揃った計画前のレビューを持つ状態空間。
fn reviewed(name: &str) -> PathBuf {
    let state = temp_path(name);
    write_plan(&state, &policy());
    write_reviews(&state);
    state
}

fn state_input(state: &Path) -> Value {
    json!({ "state_dir": state.to_str().unwrap() })
}

fn approve_input(state: &Path) -> Value {
    json!({ "state_dir": state.to_str().unwrap(), "approved_at": AT })
}

/// 拒んだときの stderr の 1 行。
fn refusal(sub: &str, input: &Value) -> String {
    let out = run(&[sub], &input.to_string());
    assert_eq!(out.code, Some(2), "{sub}: {}", out.stdout);
    out.stderr
}

/// `run-checks` が理由に `word` を含めて拒み、既にある検査の記録を消さないこと。
fn assert_run_refused(state: &Path, word: &str) {
    let record = state.join("out/checks/existing.json");
    fs::create_dir_all(record.parent().unwrap()).unwrap();
    fs::write(&record, "{}").unwrap();
    let reason = refusal("run-checks", &state_input(state));
    assert!(reason.contains(word), "{word}: {reason}");
    assert!(record.exists(), "拒むときに記録を消した");
    fs::remove_file(record).unwrap();
}

fn assert_run_accepted(state: &Path) {
    assert_eq!(
        call("run-checks", &state_input(state))["executed"],
        json!([])
    );
}

fn reviews_state(state: &Path) -> Value {
    let out = call("status", &state_input(state));
    let spaces = out["spaces"].as_array().unwrap();
    let reviews = spaces.iter().find(|s| s["space"] == "reviews").unwrap();
    reviews.clone()
}

#[test]
fn run_checks_needs_an_approval_of_the_current_plan() {
    let state = reviewed("approval");
    assert_run_refused(&state, "out/approval.json");

    let out = call("approve-plan", &approve_input(&state));
    assert_conforms(&out, "ApprovePlanOutput");
    assert_eq!(out["plan_digest"], json!(plan_digest(&state)));
    let approval: Value =
        serde_json::from_slice(&fs::read(state.join("out/approval.json")).unwrap()).unwrap();
    assert_conforms(&approval, "PlanApproval");
    assert_run_accepted(&state);

    write_plan(&state, &policy_with("require_callsite_check", json!(false)));
    assert_run_refused(&state, "今の計画の承認でない");
}

#[test]
fn a_broken_approval_is_refused() {
    let state = reviewed("approval-broken");
    for broken in [
        "{".to_string(),
        json!({ "plan_digest": plan_digest(&state) }).to_string(),
    ] {
        fs::write(state.join("out/approval.json"), broken).unwrap();
        assert_run_refused(&state, "out/approval.json");
    }
}

#[test]
fn approving_keeps_the_pre_plan_reviews_current() {
    let state = reviewed("approval-reviews");
    let before = reviews_state(&state);
    call("approve-plan", &approve_input(&state));
    let after = reviews_state(&state);
    assert_eq!(before, after);
    let problems = after["problems"].to_string();
    assert!(!problems.contains("pre_plan"), "{problems}");
    assert!(!problems.contains("指紋が変わった"), "{problems}");
}

#[test]
fn a_plan_without_current_holding_reviews_cannot_be_approved() {
    let state = temp_path("approval-unreviewed");
    write_plan(&state, &policy());
    let refused = |word: &str| {
        let reason = refusal("approve-plan", &approve_input(&state));
        assert!(reason.contains(word), "{word}: {reason}");
        assert!(!state.join("out/approval.json").exists());
    };
    refused("系統数が不足");

    write_reviews(&state);
    write_plan(&state, &policy_with("require_callsite_check", json!(false)));
    refused("系統数が不足");

    write_review(&state, "openai", HOLDS);
    write_review(&state, "google", "成り立たない");
    refused("google.json");
}

#[test]
fn plans_that_need_no_approval_run_and_cannot_be_approved() {
    for policy in [
        Value::Null,
        policy_with("stages", json!(["post_proof"])),
        policy_with("lightweight_unreviewed", json!(true)),
    ] {
        let state = temp_path("approval-unneeded");
        write_plan(&state, &policy);
        write_request(
            &state,
            &json!({ "review_policy": { "lightweight_unreviewed": policy["lightweight_unreviewed"] == true } }),
        );
        if policy.is_null() {
            write_request(&state, &Value::Null);
        }
        assert_run_accepted(&state);
        let reason = refusal("approve-plan", &approve_input(&state));
        assert!(reason.contains("承認の要る計画でない"), "{reason}");
    }
}

#[test]
fn the_lightweight_path_needs_the_permission_of_the_request() {
    let state = temp_path("lightweight");
    write_plan(&state, &policy_with("lightweight_unreviewed", json!(true)));
    assert_run_refused(&state, "軽量パスを許していない");
    for conditions in [
        Value::Null,
        json!({ "language": "rust" }),
        json!({ "review_policy": { "lightweight_unreviewed": false } }),
    ] {
        write_request(&state, &conditions);
        assert_run_refused(&state, "軽量パスを許していない");
    }
    write_request(
        &state,
        &json!({ "review_policy": { "lightweight_unreviewed": true } }),
    );
    assert_run_accepted(&state);
}

#[test]
fn a_plan_that_differs_from_the_requested_conditions_is_refused() {
    let state = temp_path("conditions");
    write_code_model(&state, "rust", &["clock"]);
    write_plan(&state, &policy());
    write_reviews(&state);
    call("approve-plan", &approve_input(&state));
    for (conditions, word) in [
        (
            json!({ "review_policy": { "min_distinct_model_families": 3 } }),
            "min_distinct_model_families",
        ),
        (
            json!({ "review_policy": { "stages": ["post_proof"] } }),
            "stages",
        ),
        (json!({ "language": "typescript" }), "language"),
        (json!({ "allowed_assumptions": [] }), "clock"),
    ] {
        write_request(&state, &conditions);
        assert_run_refused(&state, word);
    }
    write_request(
        &state,
        &json!({ "language": "rust", "allowed_assumptions": ["clock", "coupon"],
            "review_policy": { "stages": ["post_proof", "pre_plan"] } }),
    );
    assert_run_accepted(&state);

    write_plan(&state, &Value::Null);
    assert_run_refused(&state, "stages");
}

/// 実コードのモデルがあれば、依頼が述べていない方針を計画が弱めても、省いても通さない。
#[test]
fn a_code_plan_must_keep_the_standard_policy_unless_the_request_says_otherwise() {
    let state = temp_path("standard-policy");
    write_code_model(&state, "rust", &[]);
    let weaker = [
        ("stages", json!(["post_proof"])),
        ("min_distinct_model_families", json!(1)),
        ("require_callsite_check", json!(false)),
    ];
    for request in [Value::Null, json!({ "language": "rust" })] {
        write_request(&state, &request);
        for (key, value) in weaker.clone() {
            write_plan(&state, &policy_with(key, value));
            assert_run_refused(&state, key);
        }
        write_plan(&state, &Value::Null);
        assert_run_refused(&state, "stages");
    }
    write_request(
        &state,
        &json!({ "review_policy": { "stages": ["post_proof"] } }),
    );
    write_plan(&state, &policy_with("stages", json!(["post_proof"])));
    assert_run_accepted(&state);
}

#[test]
fn an_approval_holds_only_while_the_models_are_those_of_the_plan() {
    let state = temp_path("approval-models");
    write_plan(&state, &policy());
    write_reviews(&state);
    write_code_model(&state, "rust", &[]);
    let reason = refusal("approve-plan", &approve_input(&state));
    assert!(reason.contains(MODEL), "{reason}");

    write_plan(&state, &policy());
    write_reviews(&state);
    call("approve-plan", &approve_input(&state));
    assert_run_accepted(&state);
    write_code_model(&state, "rust", &["clock"]);
    assert_run_refused(&state, "指紋が変わった");
}

#[test]
fn intake_keeps_the_code_verification_conditions_and_rejects_unknown_ones() {
    let workspace = temp_path("conditions-workspace");
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("a.rs"), "fn f() {}\n").unwrap();
    let intake = |conditions: Value| {
        let state = temp_path("conditions-intake");
        let out = call(
            "intake",
            &json!({ "state_dir": state.to_str().unwrap(), "run_id": "run-1",
                "workspace": workspace.to_str().unwrap(), "created_at": AT,
                "request": { "targets": [{ "id": "t1", "location": "a.rs" }],
                    "goals": [{ "id": "g1", "text": "x" }], "code_verification": conditions } }),
        );
        (state, out)
    };
    let conditions = json!({ "language": "rust", "allowed_assumptions": ["clock"],
        "review_policy": { "lightweight_unreviewed": true } });
    let (state, out) = intake(conditions.clone());
    assert_eq!(out["ok"], json!(true), "{out}");
    let request: Value =
        serde_json::from_slice(&fs::read(state.join("out/request.json")).unwrap()).unwrap();
    assert_eq!(request["payload"]["code_verification"], conditions);

    for wrong in [
        json!({ "language": "python" }),
        json!({ "review_policy": { "lightweight": true } }),
        json!([]),
    ] {
        let (_, out) = intake(wrong);
        assert_eq!(out["ok"], json!(false), "{out}");
        assert_eq!(out["problems"][0]["field"], json!("/code_verification"));
    }
}

#[test]
fn aggregate_derives_the_quadrants_of_an_unproved_run() {
    let state = temp_path("quadrants-stopped");
    write_request(&state, &Value::Null);
    write_code_model(&state, "rust", &["coupon", "clock", "coupon"]);
    let mut input = json!({ "state_dir": state.to_str().unwrap(), "properties": [],
        "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
        "all_records_saved": true, "detection_unconfirmed": 0, "has_counterexample": false,
        "has_unrunnable": false });
    assert_eq!(call("aggregate", &input)["report_quadrants"], Value::Null);

    input["assurance_level"] = json!("independently_reviewed_proof");
    let out = call("aggregate", &input);
    assert_conforms(&out, "AggregateOutput");
    assert_eq!(out["assurance_level"], json!("unverified"));
    assert_eq!(
        out["report_quadrants"],
        json!({ "proved": [], "tested": [], "assumptions": ["clock", "coupon"],
            "out_of_scope": ["goal g2（別の依頼で扱う）", "t1/a.rs#L1-L3（生成したコード）"] })
    );
}

fn render(result: &Value) -> String {
    let out = call("render", &json!({ "result": result }));
    out["markdown"].as_str().unwrap().to_string()
}

fn assert_render_refused(result: &Value, word: &str) {
    let reason = refusal("render", &json!({ "result": result }));
    assert!(reason.contains(word), "{word}: {reason}");
}

fn minimal_result() -> Value {
    json!({
        "status": "完了",
        "properties": [
            {
                "id": "P1",
                "verdict": ["検証済み"],
                "check_ids": ["C1"],
                "detection": { "status": "検出能力未確認", "mutation_ids": [] }
            }
        ],
        "checks": [
            {
                "id": "C1",
                "kind": "property",
                "verdict": "成功",
                "proof_result": "proved"
            }
        ]
    })
}

#[test]
fn render_outputs_assurance_level_and_four_quadrants() {
    let mut res = minimal_result();
    res["assurance_level"] = json!("independently_reviewed_proof");
    res["report_quadrants"] = json!({
        "proved": ["P1: 注文額 50 ドル以上で送料無料（値引き後金額ベース）"],
        "tested": ["E2E で送料表示が 0 ドルであることを確認"],
        "assumptions": ["クーポンサービスが有効な値引き額を返す"],
        "out_of_scope": ["ページの読み込み速度"]
    });
    let md = render(&res);
    assert!(md.contains("保証水準: 独立レビュー済み証明（independently_reviewed_proof）"));
    assert!(md.contains("## 4 区分報告"));
    assert!(md.contains("### 数学的に証明できた範囲"));
    assert!(md.contains("- P1: 注文額 50 ドル以上で送料無料（値引き後金額ベース）"));
    assert!(md.contains("### テスト／E2E で確認した範囲"));
    assert!(md.contains("- E2E で送料表示が 0 ドルであることを確認"));
    assert!(md.contains("### 証明の前提（Assumptions）"));
    assert!(md.contains("- クーポンサービスが有効な値引き額を返す"));
    assert!(md.contains("### 仕様の範囲外（Out of Scope）"));
    assert!(md.contains("- ページの読み込み速度"));
}

#[test]
fn render_distinguishes_lightweight_unreviewed_proof_and_handles_empty_quadrants() {
    let mut res = minimal_result();
    res["assurance_level"] = json!("unreviewed_tool_proof");
    res["report_quadrants"] = json!({
        "proved": ["P1: calc_fee の非負性"],
        "tested": [],
        "assumptions": [],
        "out_of_scope": []
    });
    let md = render(&res);
    assert!(
        md.contains("軽量パス・未レビュー証明（unreviewed_tool_proof"),
        "軽量パスは未レビュー証明として明示区別すべき: {md}"
    );
    assert!(!md.contains("independently_reviewed_proof"));
    assert_eq!(md.matches("（なし）").count(), 3);
}

#[test]
fn render_rejects_invalid_assurance_level_or_quadrants_and_omits_when_absent() {
    let md = render(&minimal_result());
    assert!(!md.contains("保証水準:"));
    assert!(!md.contains("## 4 区分報告"));

    let mut bad_level = minimal_result();
    bad_level["assurance_level"] = json!("totally_proved");
    assert_render_refused(&bad_level, "totally_proved");

    let mut bad_quad = minimal_result();
    bad_quad["report_quadrants"] = json!({ "proved": ["P1"] });
    assert_render_refused(&bad_quad, "スキーマに合わない");

    let mut empty_item = minimal_result();
    empty_item["report_quadrants"] = json!({
        "proved": [""],
        "tested": [],
        "assumptions": [],
        "out_of_scope": []
    });
    assert_render_refused(&empty_item, "スキーマに合わない");
}

#[test]
fn render_rejects_proved_items_that_are_not_verified_properties() {
    let with = |level: Value, proved: &str, verdict: &[&str]| {
        let mut result = minimal_result();
        result["properties"][0]["verdict"] = json!(verdict);
        result["assurance_level"] = level;
        result["report_quadrants"] = json!({ "proved": [proved], "tested": [],
            "assumptions": [], "out_of_scope": [] });
        result
    };
    let level = json!("unreviewed_tool_proof");
    let verified = &["検証済み"][..];
    render(&with(level.clone(), "P1", verified));
    let not_named = "検証済みの性質の id で始まらない";
    assert_render_refused(&with(level.clone(), "P2: 別の性質", verified), not_named);
    assert_render_refused(&with(level.clone(), "P10", verified), not_named);
    assert_render_refused(&with(level, "P1", &["検証済み", "未実行"]), not_named);
    for level in [Value::Null, json!("unverified"), json!("tested_only")] {
        assert_render_refused(&with(level, "P1", verified), "証明を表さない");
    }
}
