//! FM-2 (#293): 受付・対象固定・契約 I/O・台帳・鮮度判定・判断ログ・AC-13・INV-V2・INV-V4 の統合テスト。
mod common;

use common::{assert_conforms, call, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let p = temp_path(name);
        fs::create_dir_all(&p).expect("一時ディレクトリを作れる");
        Self(p)
    }
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn sample_request(loc: &str) -> Value {
    json!({
        "targets": [{ "id": "t1", "location": loc }],
        "goals": [{ "id": "g1", "text": "状態遷移にデッドロックが無いこと" }]
    })
}

#[test]
fn intake_happy_path_writes_only_request_and_manifest_inv_v2() {
    let ws = TempDir::new("fm2-ws");
    let state = TempDir::new("fm2-state");
    fs::write(ws.path().join("spec.md"), "# Spec\nline2\nline3\n").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-001",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md"),
            "created_at": "2026-12-06T00:00:00Z"
        }),
    );
    assert_conforms(&out, "IntakeOutput");
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["ac13_fallback"], json!(false));

    // INV-V2: intake が書いた契約ファイルは out/request.json と out/manifest.json だけ
    let mut out_files: Vec<String> = fs::read_dir(state.path().join("out"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    out_files.sort();
    assert_eq!(out_files, ["manifest.json", "request.json"]);

    // validate-contract で両方 ok
    for (rel, space) in [
        ("out/request.json", "request"),
        ("out/manifest.json", "manifest"),
    ] {
        let v = call(
            "validate-contract",
            &json!({
                "path": state.path().join(rel).to_str().unwrap(),
                "expected_space": space
            }),
        );
        assert_conforms(&v, "ValidateContractOutput");
        assert_eq!(v["ok"], json!(true), "{rel}: {v}");
    }

    // ledger の整合性が取れている
    let led = call(
        "ledger",
        &json!({ "state_dir": state.path().to_str().unwrap() }),
    );
    assert_conforms(&led, "LedgerOutput");
    assert_eq!(led["exists"], json!(true));
    assert_eq!(led["entries"].as_array().unwrap().len(), 2);
    assert_eq!(led["mismatches"].as_array().unwrap().len(), 0);

    // status で request・manifest が fresh、次が inventory
    let st = call(
        "status",
        &json!({ "state_dir": state.path().to_str().unwrap() }),
    );
    assert_conforms(&st, "StatusOutput");
    assert_eq!(st["next_space"], json!("inventory"));
    let spaces = st["spaces"].as_array().unwrap();
    assert_eq!(spaces[0]["space"], json!("request"));
    assert_eq!(spaces[0]["state"], json!("fresh"));
    assert_eq!(spaces[1]["space"], json!("manifest"));
    assert_eq!(spaces[1]["state"], json!("fresh"));
}

#[test]
fn intake_rejects_invalid_requests_sp001() {
    let ws = TempDir::new("fm2-ws-bad");
    let state = TempDir::new("fm2-state-bad");
    fs::write(ws.path().join("a.md"), "hello\n").unwrap();

    let bad_cases = [
        json!({ "targets": [], "goals": [{ "id": "g1", "text": "x" }] }),
        json!({ "targets": [{ "id": "t1", "location": "a.md" }], "goals": [] }),
        json!({
            "targets": [
                { "id": "t1", "location": "a.md" },
                { "id": "t1", "location": "a.md" }
            ],
            "goals": [{ "id": "g1", "text": "x" }]
        }),
        json!({
            "targets": [{ "id": "t1", "location": "a.md" }],
            "goals": [{ "id": "g1", "text": "x" }],
            "scope": { "include": [{ "kind": "target", "id": "t1" }], "exclude": [{ "item": { "kind": "goal", "id": "g1" } }] }
        }),
        json!({
            "targets": [{ "id": "t1", "location": "a.md" }],
            "goals": [{ "id": "g1", "text": "x" }],
            "time_limit_seconds": 0
        }),
        json!({
            "targets": [{ "id": "t1", "location": "https://example.com/spec.md" }],
            "goals": [{ "id": "g1", "text": "x" }]
        }),
        json!({
            "targets": [{
                "id": "t1",
                "location": "a.md",
                "content_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
            }],
            "goals": [{ "id": "g1", "text": "x" }]
        }),
        json!({
            "targets": [{ "id": "t1", "location": "a.md" }],
            "goals": [{
                "id": "g1",
                "text": "x",
                "source": { "target_id": "t1", "file": "a.md", "span": "L1-L99" }
            }]
        }),
    ];

    for req in bad_cases {
        let out = call(
            "intake",
            &json!({
                "state_dir": state.path().to_str().unwrap(),
                "run_id": "run-bad",
                "workspace": ws.path().to_str().unwrap(),
                "request": req
            }),
        );
        assert_conforms(&out, "IntakeOutput");
        assert_eq!(out["ok"], json!(false));
        assert_eq!(out["ac13_fallback"], json!(false));
        assert!(!out["problems"].as_array().unwrap().is_empty());
        assert!(!state.path().join("out").exists());
    }
}

#[test]
fn intake_ac13_unwritable_state_dir_returns_stop_result() {
    let ws = TempDir::new("fm2-ws-ac13");
    fs::write(ws.path().join("spec.md"), "ok\n").unwrap();
    // ファイルを state_dir として渡すことで、確実にディレクトリ作成・書き込みを失敗させる（root 実行でも失敗する）
    let blocker = ws.path().join("not-a-dir");
    fs::write(&blocker, "blocker").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": blocker.to_str().unwrap(),
            "run_id": "run-ac13",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md")
        }),
    );
    assert_conforms(&out, "IntakeOutput");
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["ac13_fallback"], json!(true));
    let res = &out["result"];
    assert_eq!(res["status"], json!("停止"));
    assert!(res["records"]["unsaved"].as_array().unwrap().len() >= 2);
    assert_eq!(res["stop_report"]["stage"], json!("受付"));
    assert!(res["confirmations"]["deterministic"].is_array());
    assert!(res["checks"].is_array());
}

#[test]
fn validate_contract_enforces_schema_inv_v4() {
    let valid_plan = json!({
        "meta": {
            "schema_version": "0.1.0",
            "contract_kind": "plan",
            "run_id": "run-1",
            "input_digests": [],
            "created_at": "2026-12-06T00:00:00Z"
        },
        "payload": {
            "selection": [],
            "checks": [],
            "sanity": [],
            "mutations": []
        }
    });
    let ok = call(
        "validate-contract",
        &json!({ "contract": valid_plan, "expected_space": "plan" }),
    );
    assert_eq!(ok["ok"], json!(true));

    // payload 内の余剰欄を拒む
    let mut extra_payload = valid_plan.clone();
    extra_payload["payload"]["unexpected"] = json!(1);
    let bad1 = call("validate-contract", &json!({ "contract": extra_payload }));
    assert_eq!(bad1["ok"], json!(false));

    // 必須欄欠損を拒む
    let mut missing_req = valid_plan.clone();
    missing_req["payload"]
        .as_object_mut()
        .unwrap()
        .remove("sanity");
    let bad2 = call("validate-contract", &json!({ "contract": missing_req }));
    assert_eq!(bad2["ok"], json!(false));

    // ContractMeta に producer（INV-V3 禁止・余剰欄）があると拒む
    let mut with_producer = valid_plan.clone();
    with_producer["meta"]["producer"] = json!("fm-plan");
    let bad3 = call("validate-contract", &json!({ "contract": with_producer }));
    assert_eq!(bad3["ok"], json!(false));

    // expected_space 不一致を拒む
    let bad4 = call(
        "validate-contract",
        &json!({ "contract": valid_plan, "expected_space": "inventory" }),
    );
    assert_eq!(bad4["ok"], json!(false));
}

#[test]
fn status_detects_stale_downstream_when_upstream_changes() {
    let ws = TempDir::new("fm2-ws-stale");
    let state = TempDir::new("fm2-state-stale");
    fs::write(ws.path().join("spec.md"), "v1\n").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-stale",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md"),
            "created_at": "2026-12-06T00:00:00Z"
        }),
    );
    assert_eq!(out["ok"], json!(true));

    // 前段の out/request.json の内容だけを更新すると、out/manifest.json の input_digests と食い違い stale になる
    let req_path = state.path().join("out/request.json");
    let mut req_val: Value = serde_json::from_slice(&fs::read(&req_path).unwrap()).unwrap();
    req_val["payload"]["goals"][0]["text"] = json!("目標を更新した");
    fs::write(&req_path, serde_json::to_vec(&req_val).unwrap()).unwrap();

    let st = call(
        "status",
        &json!({ "state_dir": state.path().to_str().unwrap() }),
    );
    assert_eq!(st["next_space"], json!("manifest"));
    let spaces = st["spaces"].as_array().unwrap();
    assert_eq!(spaces[0]["state"], json!("fresh"));
    assert_eq!(spaces[1]["space"], json!("manifest"));
    assert_eq!(spaces[1]["state"], json!("stale"));
    assert!(!spaces[1]["problems"].as_array().unwrap().is_empty());
}

#[test]
fn decision_log_appends_sanitizes_and_reads() {
    let state = TempDir::new("fm2-state-dlog");

    let a1 = call(
        "decision-log",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "action": "append",
            "entry": {
                "ts": "2026-12-06T00:00:00Z",
                "space": "plan",
                "decision": "=reuse\tplan\nline2",
                "why": "input_digests matched",
                "evidence": "out/plan.json",
                "result": "fresh"
            }
        }),
    );
    assert_conforms(&a1, "DecisionLogOutput");
    assert_eq!(a1["ok"], json!(true));
    assert_eq!(a1["count"], json!(1));

    let rd = call(
        "decision-log",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "action": "read"
        }),
    );
    assert_conforms(&rd, "DecisionLogOutput");
    let entries = rd["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["decision"], json!("'=reuse plan line2"));
}

#[test]
fn secrets_scanner_blocks_secret_in_intake_request() {
    let ws = TempDir::new("fm2-ws-sec");
    let state = TempDir::new("fm2-state-sec");
    fs::write(ws.path().join("spec.md"), "safe\n").unwrap();

    // AWS Access Key ID 形式を含む依頼は秘密値走査で書き込みを拒み、AC-13 経路へ落ちる
    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-sec",
            "workspace": ws.path().to_str().unwrap(),
            "request": {
                "targets": [{ "id": "t1", "location": "spec.md" }],
                "goals": [{ "id": "g1", "text": "key=AKIAIOSFODNN7EXAMPLE" }]
            }
        }),
    );
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["ac13_fallback"], json!(true));
    assert!(!state.path().join("out/request.json").exists());
}
