//! P5 (#577): 計画承認ゲート（`approval_gate`）の `run-checks` 拒否と、
//! `render` の保証水準（`assurance_level`）・4 区分報告（`report_quadrants`）の検証テスト。

use formal_method_core::checks_det::run_render;
use formal_method_core::run_checks::run_checks;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("fm-p5-test-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_plan(state_dir: &Path, approval_gate: Option<Value>) {
    let mut payload = json!({
        "selection": [],
        "checks": [],
        "sanity": [],
        "mutations": []
    });
    if let Some(gate) = approval_gate {
        payload["approval_gate"] = gate;
    }
    let plan = json!({
        "meta": {
            "schema_version": "1",
            "contract_kind": "plan",
            "run_id": "run-p5",
            "created_at": "2026-12-31T00:00:00Z",
            "input_digests": []
        },
        "payload": payload
    });
    let out = state_dir.join("out");
    fs::create_dir_all(&out).unwrap();
    fs::write(
        out.join("plan.json"),
        serde_json::to_vec_pretty(&plan).unwrap(),
    )
    .unwrap();
}

#[test]
fn run_checks_rejects_unapproved_approval_gate_fail_closed() {
    for status in ["draft", "ready_to_prove"] {
        let dir = TempDir::new();
        write_plan(
            dir.path(),
            Some(json!({
                "status": status,
                "spec_annotated_only": true,
                "approved_at": null
            })),
        );
        // 既存のチェック記録があっても未承認なら消さないことを確認する
        let checks_dir = dir.path().join("out/checks");
        fs::create_dir_all(&checks_dir).unwrap();
        let sentinel = checks_dir.join("existing.json");
        fs::write(&sentinel, b"{}").unwrap();

        let err = run_checks(json!({
            "state_dir": dir.path().to_str().unwrap(),
        }))
        .expect_err("未承認の approval_gate は run-checks が拒むべき");
        assert!(
            err.line().contains("approval_gate") && err.line().contains(status),
            "エラー文に approval_gate と状態 {status} が含まれるべき: {}",
            err.line()
        );
        assert!(
            sentinel.exists(),
            "未承認で拒むときに既存記録を消してはならない"
        );
    }
}

#[test]
fn run_checks_allows_approved_gate_and_omitted_gate() {
    for gate in [
        Some(json!({
            "status": "approved",
            "spec_annotated_only": false,
            "approved_at": "2026-12-31T00:00:00Z"
        })),
        None,
    ] {
        let dir = TempDir::new();
        write_plan(dir.path(), gate);
        let out = run_checks(json!({
            "state_dir": dir.path().to_str().unwrap(),
        }))
        .expect("承認済みまたは gate 省略時は run-checks が通るべき");
        assert_eq!(out["executed"], json!([]));
    }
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
        "proved": ["注文額 50 ドル以上で送料無料（値引き後金額ベース）"],
        "tested": ["E2E で送料表示が 0 ドルであることを確認"],
        "assumptions": ["クーポンサービスが有効な値引き額を返す"],
        "out_of_scope": ["ページの読み込み速度"]
    });
    let out = run_render(json!({ "result": res })).expect("render should succeed");
    let md = out["markdown"].as_str().unwrap();
    assert!(md.contains("保証水準: 独立レビュー済み証明（independently_reviewed_proof）"));
    assert!(md.contains("## 4 区分報告"));
    assert!(md.contains("### 数学的に証明できた範囲"));
    assert!(md.contains("- 注文額 50 ドル以上で送料無料（値引き後金額ベース）"));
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
        "proved": ["calc_fee の非負性"],
        "tested": [],
        "assumptions": [],
        "out_of_scope": []
    });
    let out = run_render(json!({ "result": res })).expect("render should succeed");
    let md = out["markdown"].as_str().unwrap();
    assert!(
        md.contains("軽量パス・未レビュー証明（unreviewed_tool_proof"),
        "軽量パスは未レビュー証明として明示区別すべき: {md}"
    );
    assert!(!md.contains("independently_reviewed_proof"));
    assert_eq!(md.matches("（なし）").count(), 3);
}

#[test]
fn render_rejects_invalid_assurance_level_or_quadrants_and_omits_when_absent() {
    // 省略時は保証水準・4 区分とも出さない（既存出力互換）
    let plain = run_render(json!({ "result": minimal_result() })).unwrap();
    let md = plain["markdown"].as_str().unwrap();
    assert!(!md.contains("保証水準:"));
    assert!(!md.contains("## 4 区分報告"));

    // 未知の assurance_level は fail-closed
    let mut bad_level = minimal_result();
    bad_level["assurance_level"] = json!("totally_proved");
    assert!(run_render(json!({ "result": bad_level })).is_err());

    // 必須欄が欠けた report_quadrants と空文字列要素は fail-closed
    let mut bad_quad = minimal_result();
    bad_quad["report_quadrants"] = json!({ "proved": ["P1"] });
    assert!(run_render(json!({ "result": bad_quad })).is_err());

    let mut empty_item = minimal_result();
    empty_item["report_quadrants"] = json!({
        "proved": [""],
        "tested": [],
        "assumptions": [],
        "out_of_scope": []
    });
    assert!(run_render(json!({ "result": empty_item })).is_err());
}
