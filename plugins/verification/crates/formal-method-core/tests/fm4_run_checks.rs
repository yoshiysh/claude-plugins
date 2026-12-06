//! FM-4 (#295): Z3 ソルバ実行・スケジューラ・プロセス制御・`SolverAdapter`・`run-checks` の統合テスト。
//! 既存の `scheduler.test.mjs`・`process.test.mjs`・`fake-z3.test.mjs` 相当の検証を Rust で行う。
mod common;

use common::{assert_conforms, assert_input_error_value, call};
use formal_method_core::adapter_z3::Z3Adapter;
use formal_method_core::contract::validate_against_def;
use formal_method_core::process::{parse_ps_rss_time, run_process};
use formal_method_core::scheduler::{ExecutionStateMachine, ScheduledExecution, run_executions};
use formal_method_core::sexpr::{ClauseSpec, ablate, clause_shape_problem};
use formal_method_core::solver::{
    AdapterRegistry, ExecutionOutcome, ExecutionSpec, FirstLine, PreparedTool, ProcessStats,
    SolverAdapter, TOOL_OUTPUT_MAX_BYTES, Witness, WitnessAssert,
};
use formal_method_core::verdict::{End, classify_check};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm4-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(unix)]
fn write_executable_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, body).unwrap();
    let mut perms = fs::metadata(path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms).unwrap();
}

fn make_spec(id: &str, with_model: bool, expected: &str) -> ExecutionSpec {
    ExecutionSpec {
        execution_id: id.to_string(),
        kind: if with_model { "property" } else { "contract" }.to_string(),
        query: "(check-sat)\n".to_string(),
        with_model,
        expected: expected.to_string(),
        tool_time_limit_seconds: 30,
        deadline_ms: Some(1000),
    }
}

// =========================================================================
// 1. scheduler.test.mjs 相当: イベント順序・出力上限・model_cut・End 整合性
// =========================================================================

#[test]
fn scheduler_state_machine_handles_close_deadline_abort_and_overflow() {
    let z3 = Z3Adapter;

    // 1a. close → unsat / expected unsat → 満たす
    let spec = make_spec("c1", false, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    assert!(!sm.on_stdout(b"unsat\n"));
    let out = sm.finish(Some(0), None, ProcessStats::default());
    assert_eq!(out.end.tool_result, "満たす");
    assert_eq!(classify_check(&out.end).unwrap(), "成功");

    // 1b. close → timeout → 判定できない・道具
    let spec = make_spec("c2", false, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    assert!(!sm.on_stdout(b"timeout\n"));
    let out = sm.finish(Some(0), None, ProcessStats::default());
    assert_eq!(out.end.tool_result, "判定できない");
    assert_eq!(out.end.time_limit_hit.as_deref(), Some("道具"));
    assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");

    // 1c. close → (error と exit 1 → 判定以外のエラー（読む順 1 が 3 より先）
    let spec = make_spec("c3", false, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    assert!(!sm.on_stdout(b"(error \"unknown constant\")\n"));
    let out = sm.finish(Some(1), None, ProcessStats::default());
    assert_eq!(out.end.tool_result, "判定以外のエラー");
    assert!(!out.end.abnormal_exit);
    assert_eq!(classify_check(&out.end).unwrap(), "実行失敗");

    // 1d. deadline が答え行より先 → 時間・依頼元
    let spec = make_spec("c4", true, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    assert!(sm.on_deadline());
    assert!(sm.kill_requested());
    let out = sm.finish(None, None, ProcessStats::default());
    assert_eq!(out.end.stopped_by.as_deref(), Some("時間"));
    assert_eq!(out.end.time_limit_hit.as_deref(), Some("依頼元"));
    assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");

    // 1e. with_model で答え行の後に deadline → 答え確定 & model_cut = stopped_after_answer
    let spec = make_spec("c5", true, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    assert!(!sm.on_stdout(b"sat\n(define-fun x () Int "));
    assert!(sm.on_deadline());
    let out = sm.finish(None, None, ProcessStats::default());
    assert_eq!(out.end.tool_result, "反する");
    assert_eq!(out.end.stopped_by, None);
    assert_eq!(out.model_cut, "stopped_after_answer");
    assert_eq!(classify_check(&out.end).unwrap(), "反例");

    // 1f. with_model で答え行の後に 1 MiB 超過 → model_cut = truncated（止めない）
    let spec = make_spec("c6", true, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    let mut huge = b"sat\n".to_vec();
    huge.resize(TOOL_OUTPUT_MAX_BYTES + 128, b'a');
    assert!(!sm.on_stdout(&huge));
    let out = sm.finish(Some(0), None, ProcessStats::default());
    assert_eq!(out.model_cut, "truncated");
    assert_eq!(out.stdout.len(), TOOL_OUTPUT_MAX_BYTES);
    assert_eq!(classify_check(&out.end).unwrap(), "反例");

    // 1g. 答え行なしで 1 MiB 超過 → unreadable_output + その他で停止
    let spec = make_spec("c7", false, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, &z3);
    let huge = vec![b'x'; TOOL_OUTPUT_MAX_BYTES + 10];
    assert!(sm.on_stdout(&huge));
    assert!(sm.kill_requested());
    let out = sm.finish(None, None, ProcessStats::default());
    assert!(out.end.unreadable_output);
    assert_eq!(out.end.stopped_by.as_deref(), Some("その他"));
    assert_eq!(classify_check(&out.end).unwrap(), "未実行");

    // 1h. start_failure は始めていない実行として扱う
    let spec = make_spec("c8", false, "unsat");
    let sm = ExecutionStateMachine::new(&spec, &z3);
    let out = sm.finish(None, Some("ENOENT".into()), ProcessStats::default());
    assert!(!out.end.started);
    assert_eq!(out.start_failure.as_deref(), Some("ENOENT"));
    assert_eq!(classify_check(&out.end).unwrap(), "未実行");
}

// =========================================================================
// 2. scheduler.test.mjs 相当: 依存 DAG・並列上限・循環依存・中断
// =========================================================================

#[test]
fn run_executions_enforces_dependencies_cycles_and_parallelism() {
    let tasks = vec![
        ScheduledExecution {
            spec: make_spec("A", false, "unsat"),
            depends_on: vec![],
        },
        ScheduledExecution {
            spec: make_spec("B", false, "unsat"),
            depends_on: vec!["A".into()],
        },
        ScheduledExecution {
            spec: make_spec("C", false, "unsat"),
            depends_on: vec![],
        },
        ScheduledExecution {
            spec: make_spec("D", false, "unsat"),
            depends_on: vec!["C".into()],
        },
        ScheduledExecution {
            spec: make_spec("E", false, "unsat"),
            depends_on: vec!["MISSING".into()],
        },
        // 循環依存
        ScheduledExecution {
            spec: make_spec("CYC1", false, "unsat"),
            depends_on: vec!["CYC2".into()],
        },
        ScheduledExecution {
            spec: make_spec("CYC2", false, "unsat"),
            depends_on: vec!["CYC1".into()],
        },
    ];

    let active = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let active_c = Arc::clone(&active);
    let peak_c = Arc::clone(&peak);

    let outcomes = run_executions(
        tasks,
        Some(2),
        &BTreeMap::new(),
        Arc::new(AtomicBool::new(false)),
        move |spec, _| {
            let cur = active_c.fetch_add(1, Ordering::SeqCst) + 1;
            peak_c.fetch_max(cur, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(15));
            active_c.fetch_sub(1, Ordering::SeqCst);
            // A は成功、C は反例を返す
            let tool_result = if spec.execution_id == "C" {
                "反する"
            } else {
                "満たす"
            };
            ExecutionOutcome {
                execution_id: spec.execution_id.clone(),
                end: End {
                    started: true,
                    tool_result: tool_result.to_string(),
                    abnormal_exit: false,
                    unreadable_output: false,
                    stopped_by: None,
                    time_limit_hit: None,
                },
                stdout: Vec::new(),
                stderr: Vec::new(),
                exit_code: Some(0),
                model_cut: "none",
                start_failure: None,
                not_started_reason: None,
                stats: ProcessStats::default(),
            }
        },
    );

    assert!(peak.load(Ordering::SeqCst) <= 2);
    assert_eq!(classify_check(&outcomes["A"].end).unwrap(), "成功");
    // B は A が成功したので実行されて成功
    assert_eq!(classify_check(&outcomes["B"].end).unwrap(), "成功");
    assert_eq!(classify_check(&outcomes["C"].end).unwrap(), "反例");
    // D は C が反例なので始めない（D1）
    assert!(!outcomes["D"].end.started);
    assert_eq!(outcomes["D"].not_started_reason, Some("dependency"));
    // E は依存先欠落
    assert!(!outcomes["E"].end.started);
    assert_eq!(outcomes["E"].not_started_reason, Some("dependency"));
    // CYC1 / CYC2 は循環依存で始めない
    assert!(!outcomes["CYC1"].end.started);
    assert_eq!(outcomes["CYC1"].not_started_reason, Some("dependency"));
    assert!(!outcomes["CYC2"].end.started);
    assert_eq!(outcomes["CYC2"].not_started_reason, Some("dependency"));
}

// =========================================================================
// 3. process.test.mjs 相当: ps パース・実プロセス起動・単調時計タイムアウト停止
// =========================================================================

#[test]
fn parse_ps_rss_time_handles_standard_formats() {
    assert_eq!(
        parse_ps_rss_time("1024 00:01.50"),
        Some((1024 * 1024, 1500))
    );
    assert_eq!(
        parse_ps_rss_time("2048 01:02:03"),
        Some((2048 * 1024, (3600 + 120 + 3) * 1000))
    );
    assert_eq!(
        parse_ps_rss_time("512 1-00:00:10"),
        Some((512 * 1024, (86400 + 10) * 1000))
    );
    assert_eq!(parse_ps_rss_time("invalid"), None);
}

#[cfg(unix)]
#[test]
fn run_process_enforces_monotonic_deadline_and_handles_missing_binary() {
    let dir = temp_dir("proc");
    let sleeper = dir.join("fake-slow-z3.sh");
    write_executable_script(&sleeper, "#!/bin/sh\n/bin/sleep 5\necho unsat\n");

    let z3 = Z3Adapter;
    let spec = ExecutionSpec {
        execution_id: "slow1".into(),
        kind: "contract".into(),
        query: "(check-sat)\n".into(),
        with_model: false,
        expected: "unsat".into(),
        tool_time_limit_seconds: 30,
        deadline_ms: Some(120),
    };
    let out = run_process(&sleeper, &spec, &z3, &Arc::new(AtomicBool::new(false)));
    assert_eq!(out.end.stopped_by.as_deref(), Some("時間"));
    assert_eq!(out.end.time_limit_hit.as_deref(), Some("依頼元"));
    assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");
    assert!(out.stats.elapsed_ms.unwrap() < 2000);

    // 存在しないバイナリ → 起動失敗（NOT_STARTED_END）
    let missing = dir.join("no-such-binary");
    let out_miss = run_process(&missing, &spec, &z3, &Arc::new(AtomicBool::new(false)));
    assert!(!out_miss.end.started);
    assert!(out_miss.start_failure.is_some());

    let _ = fs::remove_dir_all(&dir);
}

// =========================================================================
// 4. ablation & witness 単体確認
// =========================================================================

#[test]
fn z3_witness_replay_and_ablation_match_reference_rules() {
    let z3 = Z3Adapter;
    let query = "\
(declare-const x Int)
(declare-const y Int)
(assert (! (>= x 0) :named p1))
(assert (! (= y (+ x 1)) :named r1))
(assert (! (< y 0) :named g1))
(check-sat)
";
    let clauses = vec![
        ClauseSpec {
            name: "p1".into(),
            role: "premise".into(),
        },
        ClauseSpec {
            name: "r1".into(),
            role: "rule".into(),
        },
        ClauseSpec {
            name: "g1".into(),
            role: "goal".into(),
        },
    ];
    assert_eq!(clause_shape_problem(query, &clauses), None);
    let goal_only = ablate(query, &["g1"]).unwrap();
    assert!(goal_only.contains(":named g1"));
    assert!(!goal_only.contains(":named p1"));
    assert!(!goal_only.contains(":named r1"));
    assert!(goal_only.contains("(check-sat)"));

    let model_text = "(\n  (define-fun x () Int (- 1))\n  (define-fun y () Int 0)\n)\n";
    let w = z3.read_witness(model_text, query).unwrap();
    assert_eq!(w.asserts.len(), 2);
    assert_eq!(w.asserts[0].symbol, "x");
    assert_eq!(w.asserts[0].term, "(- 1)");
    assert!(w.unfixed.is_empty());

    let replay = z3.replay_query(query, &w.asserts).unwrap();
    assert!(replay.contains("(assert (= x (- 1)))"));
    assert!(replay.contains("(assert (= y 0))"));
    assert!(replay.trim_end().ends_with("(check-sat)"));
}

// =========================================================================
// 5. fake-z3.test.mjs 相当: plan.json 単体から run-checks を実行・再利用・再実行
// =========================================================================

#[cfg(unix)]
#[test]
fn run_checks_executes_plan_writes_contracts_replays_counterexample_and_reuses() {
    let dir = temp_dir("e2e");
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join("q")).unwrap();

    // 偽 z3 スクリプト:
    // - -version → "Z3 version 4.13.3 - 64 bit"
    // - stdin の内容に応じて unsat / sat(+model) を返す
    let fake_z3 = dir.join("fake-z3.sh");
    write_executable_script(
        &fake_z3,
        r#"#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-version" ]; then
    echo "Z3 version 4.13.3 - 64 bit"
    exit 0
  fi
done
INPUT=$(/bin/cat)
case "$INPUT" in
  *"(= x 42)"*)
    echo "sat"
    ;;
  *"ce_goal"*)
    echo "sat"
    echo "("
    echo "  (define-fun x () Int 42)"
    echo ")"
    ;;
  *"ok_rule"*)
    case "$INPUT" in
      *"ok_premise"*)
        echo "unsat"
        ;;
      *)
        echo "sat"
        ;;
    esac
    ;;
  *)
    echo "sat"
    ;;
esac
exit 0
"#,
    );

    // .smt2 ファイル群
    fs::write(
        dir.join("q/ok.smt2"),
        "(declare-const a Int)\n(assert (! (>= a 0) :named ok_premise))\n(assert (! (>= a 0) :named ok_rule))\n(assert (! (< a 0) :named ok_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/ce.smt2"),
        "(declare-const x Int)\n(assert (! (> x 0) :named ce_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/san.smt2"),
        "(declare-const a Int)\n(assert (>= a 0))\n(check-sat)\n",
    )
    .unwrap();

    // out/models/m1.json
    fs::write(
        dir.join("out/models/m1.json"),
        serde_json::to_vec_pretty(&json!({
            "payload": {
                "model_id": "m1",
                "properties": [{
                    "id": "mp-ok",
                    "query_ref": "q/ok.smt2",
                    "clauses": [
                        { "name": "ok_premise", "role": "premise" },
                        { "name": "ok_rule", "role": "rule" },
                        { "name": "ok_goal", "role": "goal" }
                    ]
                }]
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // out/plan.json (ContractPlan)
    let plan_doc = json!({
        "meta": {
            "schema_version": "1",
            "contract_kind": "plan",
            "run_id": "run-fm4",
            "input_digests": [],
            "created_at": "2026-12-06T00:00:00Z"
        },
        "payload": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }],
                "chosen": { "tool": "z3" }
            }],
            "checks": [
                {
                    "id": "chk-ok",
                    "kind": "property",
                    "target_id": "mp-ok",
                    "model_id": "m1",
                    "input_refs": ["q/ok.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 10,
                    "depends_on": []
                },
                {
                    "id": "chk-ce",
                    "kind": "property",
                    "target_id": "mp-ce",
                    "model_id": "m1",
                    "input_refs": ["q/ce.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 10,
                    "depends_on": []
                }
            ],
            "sanity": [{
                "id": "san-1",
                "model_property_id": "mp-ok",
                "input_refs": ["q/san.smt2"],
                "expected": "sat",
                "tool_time_limit_seconds": 10
            }],
            "mutations": []
        }
    });
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan_doc).unwrap(),
    )
    .unwrap();

    // 1 回目実行
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": fake_z3.to_string_lossy(),
        "concurrency": 2,
        "now": "2026-12-06T00:00:01Z"
    });
    let out1 = call("run-checks", &req);
    assert_conforms(&out1, "RunChecksOutput");
    assert_eq!(out1["ok"], json!(true));
    assert_eq!(out1["tool_version"], json!("4.13.3"));
    assert_eq!(out1["executed"].as_array().unwrap().len(), 3);
    assert_eq!(out1["reused"].as_array().unwrap().len(), 0);

    // out/checks/chk-ok.json が ContractChecks に適合し、静的確認が記録されている
    let ok_contract: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/chk-ok.json")).unwrap()).unwrap();
    assert!(validate_against_def("ContractChecks", &ok_contract).is_empty());
    assert_eq!(ok_contract["payload"]["verdict"], json!("成功"));
    assert_eq!(
        ok_contract["payload"]["performance"]["static_checks"]["performed"],
        json!(true)
    );
    assert_eq!(
        ok_contract["payload"]["performance"]["static_checks"]["runs"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // out/checks/chk-ce.json は反例 + 証人再現確認済み
    let ce_contract: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/chk-ce.json")).unwrap()).unwrap();
    assert!(validate_against_def("ContractChecks", &ce_contract).is_empty());
    assert_eq!(ce_contract["payload"]["verdict"], json!("反例"));
    assert_eq!(
        ce_contract["payload"]["counterexample"]["status"],
        json!("再現確認済み")
    );
    assert_eq!(
        ce_contract["payload"]["counterexample"]["replay_verdict"],
        json!("成功")
    );

    // 2 回目実行（!force）: 指紋一致で全 3 件が reused になる（新 D4）
    let out2 = call("run-checks", &req);
    assert_conforms(&out2, "RunChecksOutput");
    assert_eq!(out2["executed"].as_array().unwrap().len(), 0);
    assert_eq!(out2["reused"].as_array().unwrap().len(), 3);

    // 3 回目実行（force: true + max_checks: 1）: 1 件だけ再実行し 2 件が skipped
    let req3 = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": fake_z3.to_string_lossy(),
        "force": true,
        "max_checks": 1,
        "now": "2026-12-06T00:00:02Z"
    });
    let out3 = call("run-checks", &req3);
    assert_conforms(&out3, "RunChecksOutput");
    assert_eq!(out3["executed"].as_array().unwrap().len(), 1);
    assert_eq!(out3["skipped"].as_array().unwrap().len(), 2);

    // 存在しない実行体指定 → prepare_error を返す（exit 0 で ok: false）
    let req_bad = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": dir.join("missing-z3").to_string_lossy()
    });
    let out_bad = call("run-checks", &req_bad);
    assert_conforms(&out_bad, "RunChecksOutput");
    assert_eq!(out_bad["ok"], json!(false));
    assert!(out_bad["prepare_error"].is_string());

    // 未知のフィールド・未知の adapter は入力エラー（exit 2）
    assert_input_error_value("run-checks", &json!({ "state_dir": ".", "extra": 1 }));
    assert_input_error_value(
        "run-checks",
        &json!({ "state_dir": dir.to_string_lossy(), "adapter": "unknown-solver" }),
    );

    let _ = fs::remove_dir_all(&dir);
}

// =========================================================================
// 6. SolverAdapter 拡張性テスト: 新しい adapter をスケジューラ無改修で差し込める
// =========================================================================

struct DummyCvc5Adapter;

impl SolverAdapter for DummyCvc5Adapter {
    fn id(&self) -> &'static str {
        "cvc5-dummy"
    }
    fn prepare(&self, _: Option<&Path>) -> Result<PreparedTool, String> {
        Ok(PreparedTool {
            adapter_id: "cvc5-dummy".into(),
            executable: PathBuf::from("/usr/bin/true"),
            version: "1.2.0".into(),
            elapsed_ms: 1,
        })
    }
    fn args_for(&self, _: &ExecutionSpec) -> Vec<String> {
        vec!["--lang=smt2".into()]
    }
    fn answer_result(&self, answer: &str, expected: &str) -> (&'static str, Option<&'static str>) {
        if answer == expected {
            ("満たす", None)
        } else {
            ("反する", None)
        }
    }
    fn first_answer_line(&self, stdout: &[u8]) -> Option<FirstLine> {
        let pos = stdout.iter().position(|&b| b == b'\n')?;
        let line = String::from_utf8_lossy(&stdout[..pos]).trim().to_string();
        Some(FirstLine {
            answer: if line == "unsat" || line == "sat" {
                Some(line)
            } else {
                None
            },
            newline_at: pos,
        })
    }
    fn decode_end(&self, stdout: &[u8], exit_code: Option<i32>, _: bool, expected: &str) -> End {
        let text = String::from_utf8_lossy(stdout).trim().to_string();
        if exit_code == Some(0) && (text == "unsat" || text == "sat") {
            let (tr, tlh) = self.answer_result(&text, expected);
            End {
                started: true,
                tool_result: tr.to_string(),
                abnormal_exit: false,
                unreadable_output: false,
                stopped_by: None,
                time_limit_hit: tlh.map(String::from),
            }
        } else {
            End {
                started: true,
                tool_result: "なし".into(),
                abnormal_exit: exit_code != Some(0),
                unreadable_output: exit_code == Some(0),
                stopped_by: None,
                time_limit_hit: None,
            }
        }
    }
    fn split_answer(&self, _: &str) -> Option<(String, String)> {
        None
    }
    fn read_witness(&self, _: &str, _: &str) -> Result<Witness, String> {
        Err("unsupported".into())
    }
    fn replay_query(&self, _: &str, _: &[WitnessAssert]) -> Option<String> {
        None
    }
}

#[test]
fn adapter_registry_accepts_new_solver_without_modifying_scheduler() {
    let mut reg = AdapterRegistry::with_defaults();
    assert!(reg.get("z3").is_some());
    reg.register(Arc::new(DummyCvc5Adapter));
    let custom = reg.get("cvc5-dummy").unwrap();
    let spec = make_spec("custom-1", false, "unsat");
    let mut sm = ExecutionStateMachine::new(&spec, custom.as_ref());
    assert!(!sm.on_stdout(b"unsat\n"));
    let out = sm.finish(Some(0), None, ProcessStats::default());
    assert_eq!(classify_check(&out.end).unwrap(), "成功");
}
