//! `review_policy` に対する独立レビューの充足（`check-det`・`status`）と、確認の表示（`render`）。
mod common;

use common::{assert_conforms, assert_input_error_value, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const HOLDS: &str = "成り立つ";
const FAILS: &str = "成り立たない";

fn review(stage: &str, aspect: &str, family: &str) -> Value {
    json!({
        "aspect": aspect,
        "result": HOLDS,
        "review_stage": stage,
        "model_family": family,
        "findings": []
    })
}

fn check(id: &str, tool_result: &str, proof: Option<&str>) -> Value {
    let mut item = json!({
        "id": id,
        "kind": "property",
        "end": {
            "started": true,
            "tool_result": tool_result,
            "abnormal_exit": false,
            "unreadable_output": false,
            "stopped_by": null,
            "time_limit_hit": null
        }
    });
    if let Some(result) = proof {
        item["proof"] = json!({ "result": result });
    }
    item
}

/// 必須の 3 つの組を、作成側と異なる 2 系統が全て確認し、証明が成功した入力。
fn complete_input() -> Value {
    json!({
        "checks": [check("c1", "満たす", Some("proved"))],
        "review_policy": {
            "author_model_family": "anthropic",
            "stages": ["pre_plan", "post_proof"],
            "min_distinct_model_families": 2,
            "require_callsite_check": true,
            "lightweight_unreviewed": false
        },
        "reviews": [
            review("pre_plan", "extraction", "openai"),
            review("pre_plan", "extraction", "google"),
            review("post_proof", "fidelity", "openai"),
            review("post_proof", "fidelity", "google"),
            review("post_proof", "callsite", "openai"),
            review("post_proof", "callsite", "google")
        ]
    })
}

fn without_review(index: usize) -> Value {
    let mut input = complete_input();
    input["reviews"].as_array_mut().unwrap().remove(index);
    input
}

fn policy_check(input: &Value) -> Value {
    let out = call("check-det", input);
    assert_conforms(&out, "CheckDetOutput");
    out["review_policy_check"].clone()
}

/// 充足せず、`missing` が `expected` の語を全て含む項目 1 つだけになることを確かめる。
fn assert_only_missing(input: &Value, expected: &[&str]) {
    let check = policy_check(input);
    assert_eq!(check["satisfied"], json!(false), "{check}");
    assert_eq!(check["assurance_level"], json!("unverified"), "{check}");
    let missing = check["missing"].as_array().unwrap();
    assert_eq!(missing.len(), 1, "{check}");
    let text = missing[0].as_str().unwrap();
    for word in expected {
        assert!(text.contains(word), "{word} が無い: {text}");
    }
}

#[test]
fn complete_reviews_and_proof_satisfy_policy() {
    let check = policy_check(&complete_input());
    assert_eq!(
        check,
        json!({
            "satisfied": true,
            "lightweight_unreviewed": false,
            "assurance_level": "independently_reviewed_proof",
            "missing": []
        })
    );
}

#[test]
fn each_missing_review_is_reported_by_stage_and_aspect() {
    let pairs = [
        ("pre_plan", "extraction"),
        ("post_proof", "fidelity"),
        ("post_proof", "callsite"),
    ];
    for index in 0..6 {
        let (stage, aspect) = pairs[index / 2];
        assert_only_missing(
            &without_review(index),
            &[stage, aspect, "必要: 2", "系統: 1"],
        );
    }
}

#[test]
fn required_aspect_without_any_record_is_missing() {
    for (stage, aspect) in [
        ("pre_plan", "extraction"),
        ("post_proof", "fidelity"),
        ("post_proof", "callsite"),
    ] {
        let mut input = complete_input();
        input["reviews"]
            .as_array_mut()
            .unwrap()
            .retain(|r| r["aspect"] != aspect);
        assert_only_missing(&input, &[stage, aspect, "系統: 0"]);
    }
}

#[test]
fn callsite_is_optional_unless_required() {
    let mut input = complete_input();
    input["review_policy"]["require_callsite_check"] = json!(false);
    input["reviews"]
        .as_array_mut()
        .unwrap()
        .retain(|r| r["aspect"] != "callsite");
    assert_eq!(policy_check(&input)["satisfied"], json!(true));
}

#[test]
fn families_are_not_summed_across_aspects() {
    let mut input = complete_input();
    input["review_policy"]["require_callsite_check"] = json!(false);
    input["reviews"] = json!([
        review("pre_plan", "extraction", "openai"),
        review("pre_plan", "nonformal", "google"),
        review("post_proof", "fidelity", "openai"),
        review("post_proof", "nonformal", "google")
    ]);
    let check = policy_check(&input);
    assert_eq!(check["satisfied"], json!(false));
    let missing = check["missing"].as_array().unwrap();
    assert_eq!(missing.len(), 4, "{check}");
    for (stage, aspect) in [
        ("pre_plan", "extraction"),
        ("pre_plan", "nonformal"),
        ("post_proof", "fidelity"),
        ("post_proof", "nonformal"),
    ] {
        assert!(
            missing.iter().any(|m| {
                let text = m.as_str().unwrap();
                text.contains(stage) && text.contains(aspect)
            }),
            "{stage}・{aspect}: {check}"
        );
    }
}

#[test]
fn review_by_author_family_does_not_count() {
    let mut input = complete_input();
    input["reviews"][3]["model_family"] = json!("anthropic");
    assert_only_missing(&input, &["post_proof", "fidelity", "系統: 1"]);

    // 作成側のレビューが混ざっても、ほかの系統が揃っていれば充足する
    let mut input = complete_input();
    let extra = review("post_proof", "fidelity", "anthropic");
    input["reviews"].as_array_mut().unwrap().push(extra);
    assert_eq!(policy_check(&input)["satisfied"], json!(true));
}

#[test]
fn unresolved_review_blocks_policy_even_when_enough_families_hold() {
    for result in [FAILS, "確認できず"] {
        let mut input = complete_input();
        let mut extra = review("post_proof", "callsite", "meta");
        extra["result"] = json!(result);
        input["reviews"].as_array_mut().unwrap().push(extra);
        assert_only_missing(&input, &["callsite", "post_proof", result]);
    }
}

#[test]
fn failed_callsite_review_returns_to_inventory() {
    let mut input = complete_input();
    input["reviews"][4]["result"] = json!(FAILS);
    input["reviews"][4]["findings"] = json!([{ "ref": "order::checkout" }]);
    let out = call("check-det", &input);
    let meaning = &out["meaning"][4];
    assert_eq!(meaning["return_to"]["stage"], json!("inventory"));
    assert_eq!(meaning["finding_refs"], json!(["order::checkout"]));
    assert_eq!(meaning["review_stage"], json!("post_proof"));
    assert_eq!(meaning["model_family"], json!("openai"));
}

#[test]
fn policy_without_post_proof_stage_is_not_satisfied() {
    let mut input = complete_input();
    input["review_policy"]["stages"] = json!(["pre_plan"]);
    assert_only_missing(&input, &["stages", "post_proof"]);
    input["review_policy"]["stages"] = json!([]);
    assert_only_missing(&input, &["stages", "post_proof"]);
}

#[test]
fn assurance_requires_proved_check_and_all_checks_successful() {
    let failing_checks = [
        ("検査なし", json!([])),
        ("証明の無い成功", json!([check("c1", "満たす", None)])),
        (
            "証明の失敗",
            json!([check("c1", "判定できない", Some("proof_failed"))]),
        ),
        (
            "別の検査の反例",
            json!([
                check("c1", "満たす", Some("proved")),
                check("c2", "反する", None)
            ]),
        ),
    ];
    for (label, checks) in failing_checks {
        let mut input = complete_input();
        input["checks"] = checks;
        let check = policy_check(&input);
        assert_eq!(check["satisfied"], json!(true), "{label}: {check}");
        assert_eq!(check["missing"], json!([]), "{label}");
        assert_eq!(check["assurance_level"], json!("unverified"), "{label}");

        input["review_policy"]["lightweight_unreviewed"] = json!(true);
        let check = policy_check(&input);
        assert_eq!(
            check["assurance_level"],
            json!("unverified"),
            "軽量パス・{label}"
        );
    }
}

#[test]
fn lightweight_path_is_never_independently_reviewed() {
    let mut input = complete_input();
    input["review_policy"]["lightweight_unreviewed"] = json!(true);
    let check = policy_check(&input);
    assert_eq!(check["satisfied"], json!(false));
    assert_eq!(check["lightweight_unreviewed"], json!(true));
    assert_eq!(check["assurance_level"], json!("unreviewed_tool_proof"));
}

#[test]
fn policy_check_is_omitted_without_policy() {
    let mut input = complete_input();
    input.as_object_mut().unwrap().remove("review_policy");
    let out = call("check-det", &input);
    assert_conforms(&out, "CheckDetOutput");
    assert!(out.get("review_policy_check").is_none());
}

#[test]
fn unknown_values_are_rejected() {
    for family in ["Anthropic", "Claude", "claude-opus", " ", "", "a/b"] {
        let mut input = complete_input();
        input["reviews"][0]["model_family"] = json!(family);
        assert_input_error_value("check-det", &input);

        let mut input = complete_input();
        input["review_policy"]["author_model_family"] = json!(family);
        assert_input_error_value("check-det", &input);
    }
    let mut input = complete_input();
    input["reviews"][0]["review_stage"] = json!("later");
    assert_input_error_value("check-det", &input);

    let mut input = complete_input();
    input["review_policy"]["stages"] = json!(["later"]);
    assert_input_error_value("check-det", &input);

    let mut input = complete_input();
    input["review_policy"]["min_distinct_model_families"] = json!(0);
    assert_input_error_value("check-det", &input);

    let mut input = complete_input();
    let policy = input["review_policy"].as_object_mut().unwrap();
    policy.remove("author_model_family");
    assert_input_error_value("check-det", &input);
}

#[test]
fn render_distinguishes_reviews_by_stage_and_family() {
    let mut input = complete_input();
    let mut failed = review("post_proof", "callsite", "openai");
    failed["result"] = json!(FAILS);
    failed["findings"] = json!([{ "ref": "order::checkout" }]);
    let mut stage_only = review("pre_plan", "extraction", "openai");
    stage_only.as_object_mut().unwrap().remove("model_family");
    let mut family_only = review("pre_plan", "extraction", "google");
    family_only.as_object_mut().unwrap().remove("review_stage");
    input["reviews"] = json!([
        failed,
        review("post_proof", "callsite", "google"),
        stage_only,
        family_only,
        { "aspect": "fidelity", "result": HOLDS }
    ]);
    let meaning = call("check-det", &input)["meaning"].clone();
    let out = call(
        "render",
        &json!({ "result": {
            "status": "停止",
            "properties": [],
            "checks": [],
            "confirmations": { "deterministic": [], "meaning": meaning, "judgments": [] }
        }}),
    );
    let markdown = out["markdown"].as_str().unwrap();
    for line in [
        "- callsite（post_proof・openai）: 成り立たない（指摘: order::checkout）",
        "- callsite（post_proof・google）: 成り立つ",
        "- extraction（pre_plan）: 成り立つ",
        "- extraction（google）: 成り立つ",
        "- fidelity: 成り立つ",
    ] {
        assert!(markdown.lines().any(|l| l == line), "{line}: {markdown}");
    }
}

fn write_contract(state: &Path, rel: &str, kind: &str, digests: &Value, payload: &Value) {
    let path = state.join(rel);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let contract = json!({
        "meta": {
            "schema_version": "0.1.0",
            "contract_kind": kind,
            "run_id": "run-review",
            "input_digests": digests,
            "created_at": "2026-12-31T00:00:00Z"
        },
        "payload": payload
    });
    fs::write(path, contract.to_string()).unwrap();
}

fn write_plan(state: &Path, policy: &Value) {
    let mut payload = json!({ "selection": [], "checks": [], "sanity": [], "mutations": [] });
    if !policy.is_null() {
        payload["review_policy"] = policy.clone();
    }
    write_contract(state, "out/plan.json", "plan", &json!([]), &payload);
}

fn write_review(state: &Path, review: &Value) {
    let plan = state.join("out/plan.json");
    let digests = json!([{
        "contract": "plan",
        "path": "out/plan.json",
        "digest": sha256_bytes(&fs::read(plan).unwrap())
    }]);
    let name = ["review_stage", "aspect", "model_family"]
        .map(|key| review[key].as_str().unwrap())
        .join("--");
    let payload = json!({
        "aspect": review["aspect"],
        "reviewer_model": "model-x",
        "model_family": review["model_family"],
        "review_stage": review["review_stage"],
        "passed_inputs": [],
        "items": [],
        "result": review["result"]
    });
    let rel = format!("out/reviews/{name}.json");
    write_contract(state, &rel, "reviews", &digests, &payload);
}

/// 計画を直して、それまでのレビューを古くする。
fn revise_plan(state: &Path) {
    let path = state.join("out/plan.json");
    let mut plan: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    plan["meta"]["created_at"] = json!("2026-12-31T01:00:00Z");
    fs::write(path, plan.to_string()).unwrap();
}

fn problems_naming(status: &Value, words: &[&str]) -> usize {
    let problems = status["problems"].as_array().unwrap();
    let names = |p: &&Value| words.iter().all(|w| p.as_str().unwrap().contains(w));
    problems.iter().filter(names).count()
}

fn reviews_status(state: &Path) -> Value {
    let out = call("status", &json!({ "state_dir": state.to_str().unwrap() }));
    assert_conforms(&out, "StatusOutput");
    let spaces = out["spaces"].as_array().unwrap();
    spaces
        .iter()
        .find(|s| s["space"] == "reviews")
        .unwrap()
        .clone()
}

#[test]
fn status_keeps_reviews_missing_until_policy_is_covered() {
    let input = complete_input();
    let reviews = input["reviews"].as_array().unwrap();
    let state = temp_path("review-policy-status");
    write_plan(&state, &input["review_policy"]);

    let mut remaining = vec![3, 2, 2, 1, 1, 0];
    assert_eq!(
        reviews_status(&state)["problems"].as_array().unwrap().len(),
        3
    );
    for (index, review) in reviews.iter().enumerate() {
        let mut review = review.clone();
        if index == 0 {
            review["result"] = json!(FAILS);
        }
        write_review(&state, &review);
        let status = reviews_status(&state);
        let problems = status["problems"].as_array().unwrap();
        assert_eq!(problems.len(), remaining.remove(0), "{status}");
        let expected = if index == 5 { "fresh" } else { "missing" };
        assert_eq!(status["state"], json!(expected), "{status}");
    }
}

#[test]
fn status_requires_only_a_review_without_full_policy() {
    let mut lightweight = complete_input()["review_policy"].clone();
    lightweight["lightweight_unreviewed"] = json!(true);
    for policy in [Value::Null, lightweight] {
        let state = temp_path("review-policy-none");
        write_plan(&state, &policy);
        assert_eq!(reviews_status(&state)["state"], json!("missing"));
        write_review(&state, &review("pre_plan", "extraction", "openai"));
        assert_eq!(reviews_status(&state)["state"], json!("fresh"));
    }
}

const SHORT: &str = "独立レビュー系統数が不足";
const OUTDATED: &str = "指紋が変わった";

#[test]
fn stale_reviews_do_not_count_and_do_not_hide_what_is_missing() {
    let input = complete_input();
    let reviews = input["reviews"].as_array().unwrap();
    let state = temp_path("review-policy-stale");
    write_plan(&state, &input["review_policy"]);
    reviews.iter().for_each(|r| write_review(&state, r));
    assert_eq!(reviews_status(&state)["state"], json!("fresh"));

    revise_plan(&state);
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("stale"), "{status}");
    assert_eq!(problems_naming(&status, &[SHORT]), 3, "{status}");

    // pre_plan だけをやり直すと、post_proof が古いままでも、pre_plan の不足は消える
    write_review(&state, &reviews[0]);
    let status = reviews_status(&state);
    assert_eq!(problems_naming(&status, &[SHORT, "pre_plan"]), 1);
    write_review(&state, &reviews[1]);
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("stale"), "{status}");
    assert_eq!(problems_naming(&status, &[SHORT, "pre_plan"]), 0);
    assert_eq!(problems_naming(&status, &[SHORT, "post_proof"]), 2);

    reviews[2..].iter().for_each(|r| write_review(&state, r));
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("fresh"), "{status}");
    assert_eq!(status["problems"], json!([]));
}

#[test]
fn stale_review_of_a_replaced_family_does_not_block() {
    let input = complete_input();
    let reviews = input["reviews"].as_array().unwrap();
    let state = temp_path("review-policy-replaced");
    write_plan(&state, &input["review_policy"]);
    reviews.iter().for_each(|r| write_review(&state, r));
    revise_plan(&state);
    for review in reviews {
        let mut review = review.clone();
        if review["model_family"] == "google" {
            review["model_family"] = json!("meta");
        }
        write_review(&state, &review);
    }
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("fresh"), "{status}");
    // check-det に渡してはならない古い記録は示す
    assert_eq!(problems_naming(&status, &["--google.json", OUTDATED]), 3);
}

#[test]
fn stale_review_of_an_optional_aspect_must_be_redone() {
    let input = complete_input();
    let reviews = input["reviews"].as_array().unwrap();
    let state = temp_path("review-policy-optional");
    write_plan(&state, &input["review_policy"]);
    for family in ["openai", "google"] {
        write_review(&state, &review("post_proof", "composition", family));
    }
    revise_plan(&state);
    reviews.iter().for_each(|r| write_review(&state, r));
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("stale"), "{status}");
    assert_eq!(problems_naming(&status, &[SHORT, "composition"]), 1);
}

#[test]
fn stale_review_without_stage_stays_stale() {
    let input = complete_input();
    let state = temp_path("review-policy-unstaged");
    write_plan(&state, &input["review_policy"]);
    let digests = json!([{ "contract": "plan", "path": "out/plan.json",
        "digest": format!("sha256:{}", "0".repeat(64)) }]);
    let payload = json!({ "aspect": "nonformal", "reviewer_model": "model-x",
        "passed_inputs": [], "items": [], "result": HOLDS });
    let rel = "out/reviews/nonformal.json";
    write_contract(&state, rel, "reviews", &digests, &payload);
    for review in input["reviews"].as_array().unwrap() {
        write_review(&state, review);
    }
    assert_eq!(reviews_status(&state)["state"], json!("stale"));
}

#[test]
fn an_invalid_review_does_not_hide_a_stale_one() {
    let input = complete_input();
    let state = temp_path("review-policy-invalid");
    write_plan(&state, &input["review_policy"]);
    write_review(&state, &input["reviews"][0]);
    revise_plan(&state);
    fs::write(state.join("out/reviews/broken.json"), "{").unwrap();
    let status = reviews_status(&state);
    assert_eq!(status["state"], json!("invalid"), "{status}");
    assert_eq!(problems_naming(&status, &["broken.json"]), 1, "{status}");
    assert_eq!(problems_naming(&status, &[OUTDATED]), 1, "{status}");
}
