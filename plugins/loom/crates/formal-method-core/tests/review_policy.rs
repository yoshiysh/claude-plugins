//! P4 (#576): 呼び出し元の仕様抜け検出（`callsite` 観点）と 2 段階・異系統 2 モデル独立レビューの決定的ゲート検証。
mod common;

use common::{assert_conforms, assert_input_error_value, call};
use serde_json::{Value, json};

fn policy_two_stage() -> Value {
    json!({
        "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2,
        "require_callsite_check": true,
        "lightweight_unreviewed": false
    })
}

fn review(aspect: &str, result: &str, stage: &str, family: &str, findings: Value) -> Value {
    json!({
        "aspect": aspect,
        "result": result,
        "review_stage": stage,
        "model_family": family,
        "findings": findings
    })
}

#[test]
fn two_stage_two_distinct_families_with_callsite_satisfies_policy() {
    let input = json!({
        "author_model_family": "family-a",
        "review_policy": policy_two_stage(),
        "reviews": [
            review("extraction", "成り立つ", "pre_plan", "family-b", json!([])),
            review("extraction", "成り立つ", "pre_plan", "family-c", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-b", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-c", json!([]))
        ]
    });
    let out = call("check-det", &input);
    assert_conforms(&out, "CheckDetOutput");
    let check = &out["review_policy_check"];
    assert_eq!(check["satisfied"], json!(true));
    assert_eq!(check["lightweight_unreviewed"], json!(false));
    assert_eq!(
        check["assurance_level"],
        json!("independently_reviewed_proof")
    );
    assert_eq!(check["missing"], json!([]));
}

#[test]
fn callsite_failure_blocks_policy_and_returns_fix_target() {
    let input = json!({
        "author_model_family": "family-a",
        "review_policy": policy_two_stage(),
        "reviews": [
            review("extraction", "成り立つ", "pre_plan", "family-b", json!([])),
            review("extraction", "成り立つ", "pre_plan", "family-c", json!([])),
            review(
                "callsite",
                "成り立たない",
                "post_proof",
                "family-b",
                json!([{ "ref": "order::checkout", "detail": "クーポン値引き前の金額を渡している" }])
            ),
            review("callsite", "成り立つ", "post_proof", "family-c", json!([]))
        ]
    });
    let out = call("check-det", &input);
    assert_conforms(&out, "CheckDetOutput");
    let check = &out["review_policy_check"];
    assert_eq!(check["satisfied"], json!(false));
    assert_eq!(check["assurance_level"], json!("unverified"));
    assert!(!check["missing"].as_array().unwrap().is_empty());

    let callsite_meaning = out["meaning"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["aspect"] == "callsite" && m["result"] == "成り立たない")
        .expect("callsite finding in meaning");
    assert_eq!(callsite_meaning["return_to"]["stage"], json!("inventory"));
    assert_eq!(callsite_meaning["finding_refs"], json!(["order::checkout"]));
}

#[test]
fn same_family_as_author_or_missing_stage_is_not_satisfied() {
    // 1. 作成側（family-a）と同一系統のレビューは独立系統として数えない
    let same_family = json!({
        "author_model_family": "family-a",
        "review_policy": policy_two_stage(),
        "reviews": [
            review("extraction", "成り立つ", "pre_plan", "family-a", json!([])),
            review("extraction", "成り立つ", "pre_plan", "family-b", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-a", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-b", json!([]))
        ]
    });
    let out = call("check-det", &same_family);
    assert_conforms(&out, "CheckDetOutput");
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert_eq!(
        out["review_policy_check"]["assurance_level"],
        json!("unverified")
    );

    // 2. pre_plan が欠けて post_proof だけ揃っている場合は未充足
    let missing_pre_plan = json!({
        "author_model_family": "family-a",
        "review_policy": policy_two_stage(),
        "reviews": [
            review("callsite", "成り立つ", "post_proof", "family-b", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-c", json!([]))
        ]
    });
    let out = call("check-det", &missing_pre_plan);
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert!(
        out["review_policy_check"]["missing"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m.as_str().unwrap_or("").contains("pre_plan"))
    );

    // 3. author_model_family 省略時は同一系統除外を保証できないため fail-closed
    let missing_author = json!({
        "review_policy": policy_two_stage(),
        "reviews": [
            review("extraction", "成り立つ", "pre_plan", "family-b", json!([])),
            review("extraction", "成り立つ", "pre_plan", "family-c", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-b", json!([])),
            review("callsite", "成り立つ", "post_proof", "family-c", json!([]))
        ]
    });
    let out = call("check-det", &missing_author);
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert_eq!(
        out["review_policy_check"]["assurance_level"],
        json!("unverified")
    );
    assert!(
        out["review_policy_check"]["missing"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m.as_str().unwrap_or("").contains("author_model_family"))
    );

    // 4. lightweight_unreviewed: false で stages: [] のときは 0 件レビューで通過させない
    let empty_stages = json!({
        "author_model_family": "family-a",
        "review_policy": {
            "stages": [],
            "min_distinct_model_families": 2,
            "require_callsite_check": false,
            "lightweight_unreviewed": false
        },
        "reviews": []
    });
    let out = call("check-det", &empty_stages);
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert_eq!(
        out["review_policy_check"]["assurance_level"],
        json!("unverified")
    );

    // 5. 全レビューが成り立つ・2 系統揃っていても callsite 観点だけが欠落していれば未充足
    let missing_callsite = json!({
        "author_model_family": "family-a",
        "review_policy": policy_two_stage(),
        "reviews": [
            review("extraction", "成り立つ", "pre_plan", "family-b", json!([])),
            review("extraction", "成り立つ", "pre_plan", "family-c", json!([])),
            review("fidelity", "成り立つ", "post_proof", "family-b", json!([])),
            review("fidelity", "成り立つ", "post_proof", "family-c", json!([]))
        ]
    });
    let out = call("check-det", &missing_callsite);
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert!(
        out["review_policy_check"]["missing"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m.as_str().unwrap_or("").contains("callsite"))
    );
}

#[test]
fn lightweight_unreviewed_is_always_distinguished_from_independently_reviewed() {
    let input = json!({
        "review_policy": {
            "stages": [],
            "min_distinct_model_families": 1,
            "require_callsite_check": false,
            "lightweight_unreviewed": true
        },
        "reviews": []
    });
    let out = call("check-det", &input);
    assert_conforms(&out, "CheckDetOutput");
    assert_eq!(out["review_policy_check"]["satisfied"], json!(false));
    assert_eq!(
        out["review_policy_check"]["lightweight_unreviewed"],
        json!(true)
    );
    assert_eq!(
        out["review_policy_check"]["assurance_level"],
        json!("unreviewed_tool_proof")
    );
}

#[test]
fn invalid_review_policy_inputs_are_rejected() {
    // 空の model_family・author_model_family・未知の review_stage・min_distinct_model_families=0 は入力エラー
    assert_input_error_value(
        "check-det",
        &json!({
            "reviews": [{
                "aspect": "callsite",
                "result": "成り立つ",
                "review_stage": "post_proof",
                "model_family": ""
            }]
        }),
    );
    assert_input_error_value(
        "check-det",
        &json!({
            "author_model_family": ""
        }),
    );
    assert_input_error_value(
        "check-det",
        &json!({
            "reviews": [{
                "aspect": "callsite",
                "result": "成り立つ",
                "review_stage": "unknown_stage",
                "model_family": "family-b"
            }]
        }),
    );
    assert_input_error_value(
        "check-det",
        &json!({
            "review_policy": {
                "stages": ["pre_plan"],
                "min_distinct_model_families": 0,
                "require_callsite_check": false,
                "lightweight_unreviewed": false
            }
        }),
    );
}
