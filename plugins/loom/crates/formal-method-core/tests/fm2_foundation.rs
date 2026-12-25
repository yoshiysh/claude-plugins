//! FM-2 (#293): 受付・対象固定・契約 I/O・台帳・鮮度判定・判断ログ・AC-13・INV-V2・INV-V4 の統合テスト。
mod common;

use common::{assert_conforms, assert_input_error_value, call, temp_path};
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

const TS: &str = "2026-12-06T00:00:00Z";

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
            "created_at": TS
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

    let led = call(
        "ledger",
        &json!({ "state_dir": state.path().to_str().unwrap() }),
    );
    assert_conforms(&led, "LedgerOutput");
    assert_eq!(led["exists"], json!(true));
    assert_eq!(led["entries"].as_array().unwrap().len(), 2);
    assert_eq!(led["mismatches"].as_array().unwrap().len(), 0);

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
fn intake_rejects_invalid_requests_sp001_with_exact_codes() {
    let ws = TempDir::new("fm2-ws-bad");
    let state = TempDir::new("fm2-state-bad");
    fs::write(ws.path().join("a.md"), "hello\n").unwrap();

    let bad_cases: [(&str, Value); 8] = [
        (
            "target_missing",
            json!({ "targets": [], "goals": [{ "id": "g1", "text": "x" }] }),
        ),
        (
            "goal_missing",
            json!({ "targets": [{ "id": "t1", "location": "a.md" }], "goals": [] }),
        ),
        (
            "duplicate_id",
            json!({
                "targets": [
                    { "id": "t1", "location": "a.md" },
                    { "id": "t1", "location": "a.md" }
                ],
                "goals": [{ "id": "g1", "text": "x" }]
            }),
        ),
        (
            "exclude_without_reason",
            json!({
                "targets": [{ "id": "t1", "location": "a.md" }],
                "goals": [{ "id": "g1", "text": "x" }],
                "scope": { "include": [{ "kind": "target", "id": "t1" }], "exclude": [{ "item": { "kind": "goal", "id": "g1" } }] }
            }),
        ),
        (
            "time_limit_invalid",
            json!({
                "targets": [{ "id": "t1", "location": "a.md" }],
                "goals": [{ "id": "g1", "text": "x" }],
                "time_limit_seconds": 0
            }),
        ),
        (
            "target_unavailable",
            json!({
                "targets": [{ "id": "t1", "location": "https://example.com/spec.md" }],
                "goals": [{ "id": "g1", "text": "x" }]
            }),
        ),
        (
            "revision_mismatch",
            json!({
                "targets": [{
                    "id": "t1",
                    "location": "a.md",
                    "content_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
                }],
                "goals": [{ "id": "g1", "text": "x" }]
            }),
        ),
        (
            "pointer_unresolved",
            json!({
                "targets": [{ "id": "t1", "location": "a.md" }],
                "goals": [{
                    "id": "g1",
                    "text": "x",
                    "source": { "target_id": "t1", "file": "a.md", "span": "L1-L99" }
                }]
            }),
        ),
    ];

    for (expected_code, req) in bad_cases {
        let out = call(
            "intake",
            &json!({
                "state_dir": state.path().to_str().unwrap(),
                "run_id": "run-bad",
                "workspace": ws.path().to_str().unwrap(),
                "request": req,
                "created_at": TS
            }),
        );
        assert_conforms(&out, "IntakeOutput");
        assert_eq!(out["ok"], json!(false));
        assert_eq!(out["ac13_fallback"], json!(false));
        let probs = out["problems"].as_array().unwrap();
        assert!(
            probs.iter().any(|p| p["request_code"] == expected_code),
            "期待した request_code={expected_code} が無い: {probs:?}"
        );
        assert!(!state.path().join("out").exists());
    }
}

/// workspace からの path を書いた依頼へ、対象がファイルでもディレクトリでも、書くべき path を示す。
#[test]
fn intake_shows_the_path_to_write_for_a_workspace_path() {
    let ws = TempDir::new("fm2-ws-path");
    let state = TempDir::new("fm2-state-path");
    fs::create_dir(ws.path().join("docs")).unwrap();
    fs::write(ws.path().join("docs/spec.md"), "hello\n").unwrap();
    std::os::unix::fs::symlink("docs/spec.md", ws.path().join("link.md")).unwrap();
    let in_source = |location: &str, wrong: &str| {
        let mut request = sample_request(location);
        request["goals"][0]["source"] =
            json!({ "target_id": "t1", "file": wrong, "span": "L1-L1" });
        request
    };
    let in_scope = |location: &str, wrong: &str| {
        let mut request = sample_request(location);
        request["scope"] = json!({ "exclude": [],
            "include": [{ "kind": "location", "target_id": "t1", "file": wrong }] });
        request
    };
    // 列は（対象の location、書いた path、示すか）。最後の 2 つは対象に無いファイルを指す
    for (location, wrong, shown) in [
        ("docs/spec.md", "docs/spec.md", true),
        ("docs", "docs/spec.md", true),
        ("link.md", "docs/spec.md", true),
        ("docs", "docs/none.md", false),
        ("docs/spec.md", "none.md", false),
    ] {
        for request in [in_source(location, wrong), in_scope(location, wrong)] {
            let out = call(
                "intake",
                &json!({ "state_dir": state.path(), "run_id": "run-path", "workspace": ws.path(),
                "request": &request, "created_at": TS }),
            );
            assert_eq!(out["ok"], json!(false), "{out}");
            let problems = out["problems"].as_array().unwrap();
            assert_eq!(problems.len(), 1, "{out}");
            assert_eq!(problems[0]["request_code"], json!("pointer_unresolved"));
            // 正しい path は誤った path の一部なので、誤った方を除いてから探す
            let rest = problems[0].to_string().replace(wrong, "");
            assert_eq!(rest.contains("spec.md"), shown, "{request}: {out}");
        }
    }
}

#[test]
fn intake_ac13_unwritable_state_dir_returns_canonical_stop_result() {
    let ws = TempDir::new("fm2-ws-ac13");
    fs::write(ws.path().join("spec.md"), "ok\n").unwrap();
    let blocker = ws.path().join("not-a-dir");
    fs::write(&blocker, "blocker").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": blocker.to_str().unwrap(),
            "run_id": "run-ac13",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md"),
            "created_at": TS
        }),
    );
    assert_conforms(&out, "IntakeOutput");
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["ac13_fallback"], json!(true));
    assert_eq!(out["contracts"].as_array().unwrap().len(), 0);

    // 正本 Result（schemas.mjs / acceptanceStopResult）の全主要欄を照合
    let res = &out["result"];
    assert_eq!(res["schema"], json!("formal-method.result/1"));
    assert_eq!(res["status"], json!("停止"));
    assert_eq!(res["provisional"], json!(true));
    assert!(res["verified_scope"]["internal_time_limits"].is_object());
    assert_eq!(
        res["verified_scope"]["extraction_coverage"]["complete"],
        json!(false)
    );
    assert!(res["decomposition"]["composition_conditions"].is_array());
    assert!(res["decomposition"]["correspondence"]["matched"].is_array());
    assert_eq!(res["records"]["ledger_refs"], json!(["ledger.json"]));
    assert_eq!(res["records"]["saved"].as_array().unwrap().len(), 0);
    assert!(!res["records"]["unsaved"].as_array().unwrap().is_empty());

    let sr = &res["stop_report"];
    assert_eq!(sr["stage"], json!("受付"));
    assert_eq!(sr["reasons"][0]["code"], json!("保存の失敗"));
    assert_eq!(sr["reasons"][1]["code"], json!("記録の未保存"));
    assert!(sr["artifacts_created"].is_array());
    assert!(sr["artifacts_not_created"].is_array());
    assert!(sr["checks_running"].is_array());
    assert!(sr["checks_aborted"].is_array());
    assert!(sr["unsaved"].is_array());
    assert!(res["performance"]["location"].is_string());
    assert!(res["performance"]["run"]["total_ms"].is_object());
    assert!(res["performance"]["agent_calls"]["total"]["calls"].is_number());
}

#[test]
fn intake_partial_save_distinguishes_saved_and_unsaved() {
    let ws = TempDir::new("fm2-ws-partial");
    let state = TempDir::new("fm2-state-partial");
    fs::write(ws.path().join("spec.md"), "ok\n").unwrap();
    // 壊れた ledger.json を置いておくことで、request・manifest 保存後の台帳登録だけを失敗させる
    fs::write(state.path().join("ledger.json"), "{not-valid-json").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-partial",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md"),
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["ac13_fallback"], json!(true));
    // request と manifest は実際に保存されたので contracts に載る
    assert_eq!(out["contracts"].as_array().unwrap().len(), 2);
    let res = &out["result"];
    // records.saved と artifacts_created に保存済みの request が載り、unsaved からは外れる
    assert_eq!(res["records"]["saved"].as_array().unwrap().len(), 1);
    assert_eq!(res["records"]["saved"][0]["kind"], json!("request"));
    assert_eq!(
        res["stop_report"]["artifacts_created"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(
        !res["records"]["unsaved"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["kind"] == "request")
    );
    assert!(
        res["records"]["unsaved"]
            .as_array()
            .unwrap()
            .iter()
            .any(|u| u["kind"] == "ledger")
    );
}

#[test]
fn validate_contract_enforces_schema_inv_v4_including_types_and_min_max_props() {
    let valid_plan = json!({
        "meta": {
            "schema_version": "0.1.0",
            "contract_kind": "plan",
            "run_id": "run-1",
            "input_digests": [],
            "created_at": TS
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
    assert_eq!(
        call("validate-contract", &json!({ "contract": extra_payload }))["ok"],
        json!(false)
    );

    // 必須欄欠損を拒む
    let mut missing_req = valid_plan.clone();
    missing_req["payload"]
        .as_object_mut()
        .unwrap()
        .remove("sanity");
    assert_eq!(
        call("validate-contract", &json!({ "contract": missing_req }))["ok"],
        json!(false)
    );

    // 型不一致（run_id: 1、selection: "x"）を拒む
    let mut bad_type1 = valid_plan.clone();
    bad_type1["meta"]["run_id"] = json!(1);
    assert_eq!(
        call("validate-contract", &json!({ "contract": bad_type1 }))["ok"],
        json!(false)
    );
    let mut bad_type2 = valid_plan.clone();
    bad_type2["payload"]["selection"] = json!("x");
    assert_eq!(
        call("validate-contract", &json!({ "contract": bad_type2 }))["ok"],
        json!(false)
    );

    // ContractMeta に producer があると拒む
    let mut with_producer = valid_plan.clone();
    with_producer["meta"]["producer"] = json!("fm-plan");
    assert_eq!(
        call("validate-contract", &json!({ "contract": with_producer }))["ok"],
        json!(false)
    );

    // expected_space 不一致を拒む
    assert_eq!(
        call(
            "validate-contract",
            &json!({ "contract": valid_plan, "expected_space": "inventory" })
        )["ok"],
        json!(false)
    );

    // minProperties / maxProperties 違反（AssumptionBasis は 2 欄固定）を拒む
    let make_partitions = |basis: Value| {
        json!({
            "meta": {
                "schema_version": "0.1.0",
                "contract_kind": "partitions",
                "run_id": "run-1",
                "input_digests": [],
                "created_at": TS
            },
            "payload": {
                "graph": {},
                "candidates": [],
                "decisions": [],
                "adopted": true,
                "parts": [],
                "boundaries": [{
                    "edge_id": "e1",
                    "producer": "p1",
                    "consumer": "p2",
                    "shared_symbols": ["x"],
                    "assumption": "a",
                    "guarantee": "g",
                    "assumption_basis": basis,
                    "responsible": ["c1"]
                }],
                "contracts": [],
                "composition_conditions": [],
                "criteria": {},
                "correspondence": {},
                "reason": "r"
            }
        })
    };
    let ok_basis = make_partitions(json!({ "kind": "確認できない前提", "reason": "r" }));
    assert_eq!(
        call("validate-contract", &json!({ "contract": ok_basis }))["ok"],
        json!(true)
    );
    let too_few = make_partitions(json!({ "kind": "確認できない前提" }));
    assert_eq!(
        call("validate-contract", &json!({ "contract": too_few }))["ok"],
        json!(false)
    );
    let too_many = make_partitions(json!({
        "kind": "確認できない前提",
        "contract_id": "k1",
        "reason": "r"
    }));
    assert_eq!(
        call("validate-contract", &json!({ "contract": too_many }))["ok"],
        json!(false)
    );

    // 分割の結果の 3 欄。別の理由で拒んだのを通さないよう、problems の全体を照らす
    let with = |key: &str, value: Option<Value>| {
        let mut c = ok_basis.clone();
        let payload = c["payload"].as_object_mut().unwrap();
        match value {
            Some(v) => payload.insert(key.into(), v),
            None => payload.remove(key),
        };
        call("validate-contract", &json!({ "contract": c }))
    };
    for (key, value, problem) in [
        ("criteria", None, ": 必須欄 criteria が無い"),
        ("correspondence", None, ": 必須欄 correspondence が無い"),
        ("reason", None, ": 必須欄 reason が無い"),
        ("reason", Some(json!("")), ".reason: 長さが 1 未満"),
        (
            "criteria",
            Some(json!([])),
            ".criteria: 型が \"object\" に合わない",
        ),
        (
            "correspondence",
            Some(json!([])),
            ".correspondence: 型が \"object\" に合わない",
        ),
        (
            "reason",
            Some(json!(null)),
            ".reason: 型が \"string\" に合わない",
        ),
    ] {
        assert_eq!(
            with(key, value)["problems"],
            json!([format!("ContractPartitions.payload{problem}")])
        );
    }
}

#[test]
fn subcommands_deny_unknown_fields_and_conflicting_args() {
    let state = TempDir::new("fm2-deny");
    let sd = state.path().to_str().unwrap();

    // status / ledger: 未知の欄を exit 2 で拒む
    assert_input_error_value("status", &json!({ "state_dir": sd, "foo": 1 }));
    assert_input_error_value("ledger", &json!({ "state_dir": sd, "extra": true }));

    // validate-contract: path と contract の同時指定、未知の欄を拒む
    assert_input_error_value(
        "validate-contract",
        &json!({ "path": "a.json", "contract": {} }),
    );
    assert_input_error_value("validate-contract", &json!({ "contract": {}, "foo": 1 }));

    // decision-log: read への entry 指定、未知の欄を拒む
    assert_input_error_value(
        "decision-log",
        &json!({
            "state_dir": sd,
            "action": "read",
            "entry": {
                "ts": TS,
                "space": "plan",
                "decision": "d",
                "why": "w",
                "evidence": "e",
                "result": "r"
            }
        }),
    );
    assert_input_error_value(
        "decision-log",
        &json!({ "state_dir": sd, "action": "read", "unknown": 1 }),
    );

    // intake: created_at 欠落および未知の欄を拒む
    assert_input_error_value(
        "intake",
        &json!({
            "state_dir": sd,
            "run_id": "r1",
            "workspace": sd,
            "request": sample_request("spec.md")
        }),
    );
    assert_input_error_value(
        "intake",
        &json!({
            "state_dir": sd,
            "run_id": "r1",
            "workspace": sd,
            "request": sample_request("spec.md"),
            "created_at": TS,
            "extra": 1
        }),
    );
}

#[test]
fn status_detects_stale_downstream_and_contract_kind_mismatch() {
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
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(true));

    // 前段変更で manifest が stale になる
    let req_path = state.path().join("out/request.json");
    let mut req_val: Value = serde_json::from_slice(&fs::read(&req_path).unwrap()).unwrap();
    req_val["payload"]["goals"][0]["text"] = json!("目標を更新した");
    fs::write(&req_path, serde_json::to_vec(&req_val).unwrap()).unwrap();

    // out/plan.json に contract_kind: "inventory" を置くと invalid になる
    let wrong_kind_plan = json!({
        "meta": {
            "schema_version": "0.1.0",
            "contract_kind": "inventory",
            "run_id": "run-stale",
            "input_digests": [],
            "created_at": TS
        },
        "payload": { "selection": [], "checks": [], "sanity": [], "mutations": [] }
    });
    fs::write(
        state.path().join("out/plan.json"),
        serde_json::to_vec(&wrong_kind_plan).unwrap(),
    )
    .unwrap();

    let st = call(
        "status",
        &json!({ "state_dir": state.path().to_str().unwrap() }),
    );
    assert_eq!(st["next_space"], json!("manifest"));
    let spaces = st["spaces"].as_array().unwrap();
    assert_eq!(spaces[1]["space"], json!("manifest"));
    assert_eq!(spaces[1]["state"], json!("stale"));
    let plan_st = spaces.iter().find(|s| s["space"] == "plan").unwrap();
    assert_eq!(plan_st["state"], json!("invalid"));
}

#[test]
fn state_lock_recovers_stale_dead_pid_lock() {
    let ws = TempDir::new("fm2-ws-lock");
    let state = TempDir::new("fm2-state-lock");
    fs::write(ws.path().join("spec.md"), "ok\n").unwrap();
    // 存在しない PID の stale lock を残しておく
    fs::write(state.path().join("state.lock"), "pid=999999\n").unwrap();

    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-lock",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("spec.md"),
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(true));
    assert!(!state.path().join("state.lock").exists());
}

#[test]
fn decision_log_appends_sanitizes_reads_and_blocks_secrets() {
    let state = TempDir::new("fm2-state-dlog");

    let a1 = call(
        "decision-log",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "action": "append",
            "entry": {
                "ts": TS,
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

    // 秘密値を含む追記は write_checked が拒む（exit 2）
    assert_input_error_value(
        "decision-log",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "action": "append",
            "entry": {
                "ts": TS,
                "space": "plan",
                "decision": "d",
                "why": "leak AKIAIOSFODNN7EXAMPLE",
                "evidence": "out/plan.json",
                "result": "fresh"
            }
        }),
    );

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

    let out = call(
        "intake",
        &json!({
            "state_dir": state.path().to_str().unwrap(),
            "run_id": "run-sec",
            "workspace": ws.path().to_str().unwrap(),
            "request": {
                "targets": [{ "id": "t1", "location": "spec.md" }],
                "goals": [{ "id": "g1", "text": "key=AKIAIOSFODNN7EXAMPLE" }]
            },
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["ac13_fallback"], json!(true));
    assert!(!state.path().join("out/request.json").exists());
}

/// 変わるもの 16: loom の黒板（`<stateDir>/out/fm-run/<run_id>`）に置いた状態は、黒板が対象のディレクトリの中にあっても walk に入れない。
/// 前の run の状態（同じ `fm-run` の置き場）も、旧来の `.formal-method` も同じく外す。初回は state_dir がまだ無い。
#[test]
fn intake_excludes_blackboard_fm_run_store_from_directory_target() {
    let ws = TempDir::new("fm2-bb-ws");
    fs::write(ws.path().join("spec.md"), "# Spec\n").unwrap();
    let store = ws.path().join("board/out/fm-run");
    fs::create_dir_all(store.join("run-old/out")).unwrap();
    fs::write(store.join("run-old/out/result.json"), "{}").unwrap();
    fs::create_dir_all(ws.path().join(".formal-method/runs/r0")).unwrap();
    fs::write(ws.path().join(".formal-method/runs/r0/x.json"), "{}").unwrap();
    fs::write(ws.path().join("board/keep.md"), "keep\n").unwrap();
    let state = store.join("run-new");

    let out = call(
        "intake",
        &json!({
            "state_dir": state.to_str().unwrap(),
            "run_id": "run-new",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("."),
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(true), "{out}");
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(state.join("out/manifest.json")).unwrap())
            .unwrap();
    let t = &manifest["payload"]["targets"][0];
    let mut paths: Vec<String> = t["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap().to_string())
        .collect();
    paths.sort();
    assert_eq!(paths, ["board/keep.md", "spec.md"], "{t}");
    let excluded: Vec<&str> = t["excluded"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(excluded.contains(&"board/out/fm-run/"), "{excluded:?}");
    assert!(excluded.contains(&".formal-method/"), "{excluded:?}");
}

/// 変わるもの 16: `out/` の下でない `fm-run` という名の普通のディレクトリは外さない（この run の state_dir だけ外す）。
#[test]
fn intake_keeps_plain_fm_run_dir_outside_blackboard() {
    let ws = TempDir::new("fm2-plain-ws");
    let proj = ws.path().join("src/fm-run");
    fs::create_dir_all(&proj).unwrap();
    fs::write(proj.join("lib.md"), "x\n").unwrap();
    let state = proj.join("run-new");
    let out = call(
        "intake",
        &json!({
            "state_dir": state.to_str().unwrap(),
            "run_id": "run-new",
            "workspace": ws.path().to_str().unwrap(),
            "request": sample_request("."),
            "created_at": TS
        }),
    );
    assert_eq!(out["ok"], json!(true), "{out}");
    let manifest: Value =
        serde_json::from_str(&fs::read_to_string(state.join("out/manifest.json")).unwrap())
            .unwrap();
    let t = &manifest["payload"]["targets"][0];
    let paths: Vec<&str> = t["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"src/fm-run/lib.md"), "{t}");
    let excluded: Vec<&str> = t["excluded"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(!excluded.contains(&"src/fm-run/"), "{excluded:?}");
}
