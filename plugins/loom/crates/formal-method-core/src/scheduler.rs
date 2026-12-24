//! 依存グラフ並列スケジューラと実行状態機械（`scripts/lib/scheduler.mjs` の Rust 移植、FM-4 #295）。
//!
//! - 依存先が一覧に無い / 依存先の判定が `"成功"` でない / 循環依存 / 中断時は、始めずに `NOT_STARTED_END` とする（D1）。
//! - 同一実行内での自動リトライは行わない（新 D4）。
//! - `ExecutionStateMachine` はイベント順序（`stdout` / `deadline` / `abort` / `close`）の決定的な単体検証にも使える。

use crate::solver::{
    ExecutionOutcome, ExecutionSpec, ProcessStats, SolverAdapter, TOOL_OUTPUT_MAX_BYTES,
};
use crate::verdict::{End, classify_check};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;

/// 依存情報付きの実行タスク。
#[derive(Debug, Clone)]
pub struct ScheduledExecution {
    pub spec: ExecutionSpec,
    pub depends_on: Vec<String>,
}

/// 1 実行のイベント順序決定機（`scheduler.mjs` の `runExecution` の純粋状態機械）。
pub struct ExecutionStateMachine<'a> {
    spec: &'a ExecutionSpec,
    adapter: &'a dyn SolverAdapter,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    decided: Option<End>,
    answer: Option<String>,
    first_line_seen: bool,
    model_cut: &'static str,
    kill_requested: bool,
}

impl<'a> ExecutionStateMachine<'a> {
    pub fn new(spec: &'a ExecutionSpec, adapter: &'a dyn SolverAdapter) -> Self {
        Self {
            spec,
            adapter,
            stdout: Vec::new(),
            stderr: Vec::new(),
            decided: None,
            answer: None,
            first_line_seen: false,
            model_cut: "none",
            kill_requested: false,
        }
    }

    pub fn kill_requested(&self) -> bool {
        self.kill_requested
    }

    /// 標準出力チャンクを受理する。上限超過で停止を要する場合 `true` を返す。
    pub fn on_stdout(&mut self, bytes: &[u8]) -> bool {
        if self.decided.is_some() {
            return false;
        }
        let room = TOOL_OUTPUT_MAX_BYTES.saturating_sub(self.stdout.len());
        let keep = bytes.len().min(room);
        if keep > 0 {
            self.stdout.extend_from_slice(&bytes[..keep]);
        }
        let overflow = bytes.len() > room;
        if self.spec.with_model
            && !self.first_line_seen
            && let Some(fl) = self.adapter.first_answer_line(&self.stdout)
        {
            self.first_line_seen = true;
            if let Some(ans) = fl.answer
                && fl.newline_at < TOOL_OUTPUT_MAX_BYTES
            {
                self.answer = Some(ans);
            }
        }
        if overflow {
            if self.spec.with_model && self.answer.is_some() {
                self.model_cut = "truncated";
            } else {
                self.decided = Some(End::stopped("その他", None, true));
                self.kill_requested = true;
                return true;
            }
        }
        false
    }

    pub fn on_stderr(&mut self, bytes: &[u8]) {
        self.stderr.extend_from_slice(bytes);
    }

    /// 期限到達イベント（`deadline`）。停止を要する場合 `true` を返す。
    pub fn on_deadline(&mut self) -> bool {
        self.on_stop_event(true)
    }

    /// 道具自身の時間の上限（`tool_time_limit_seconds`）に達したイベント。道具が上限を持たない adapter だけ呼ばれる。
    /// 判定できないまま止めた実行として確定する（`時間切れ`）。
    pub fn on_tool_limit(&mut self) -> bool {
        if self.decided.is_some() {
            return false;
        }
        self.decided = Some(End {
            started: true,
            tool_result: "判定できない".to_string(),
            abnormal_exit: false,
            unreadable_output: false,
            stopped_by: None,
            time_limit_hit: Some("道具".to_string()),
        });
        self.kill_requested = true;
        true
    }

    /// 外部中断イベント（`abort`）。停止を要する場合 `true` を返す。
    pub fn on_abort(&mut self) -> bool {
        self.on_stop_event(false)
    }

    fn on_stop_event(&mut self, is_deadline: bool) -> bool {
        if self.decided.is_some() {
            return false;
        }
        if self.spec.with_model
            && let Some(ans) = self.answer.clone()
        {
            if self.model_cut == "none" {
                self.model_cut = "stopped_after_answer";
            }
            let (tr, tlh) = self.adapter.answer_result(&ans, &self.spec.expected);
            self.decided = Some(End {
                started: true,
                tool_result: tr.to_string(),
                abnormal_exit: false,
                unreadable_output: false,
                stopped_by: None,
                time_limit_hit: tlh.map(String::from),
            });
        } else if is_deadline {
            self.decided = Some(End::stopped("時間", Some("依頼元"), false));
        } else {
            self.decided = Some(End::stopped("その他", None, false));
        }
        self.kill_requested = true;
        true
    }

    /// プロセス終了イベントで最終 `ExecutionOutcome` を確定する。
    pub fn finish(
        self,
        exit_code: Option<i32>,
        start_failure: Option<String>,
        stats: ProcessStats,
    ) -> ExecutionOutcome {
        if let Some(failure) = start_failure {
            return ExecutionOutcome {
                execution_id: self.spec.execution_id.clone(),
                end: End::not_started(),
                stdout: self.stdout,
                stderr: self.stderr,
                exit_code,
                model_cut: "none",
                start_failure: Some(failure),
                not_started_reason: None,
                stats,
                proof: None,
                static_checks: None,
            };
        }
        let end = self.decided.unwrap_or_else(|| {
            self.adapter.decode_end(
                &self.stdout,
                exit_code,
                self.spec.with_model,
                &self.spec.expected,
            )
        });
        ExecutionOutcome {
            execution_id: self.spec.execution_id.clone(),
            end,
            stdout: self.stdout,
            stderr: self.stderr,
            exit_code,
            model_cut: self.model_cut,
            start_failure: None,
            not_started_reason: None,
            stats,
            proof: None,
            static_checks: None,
        }
    }
}

fn not_started_outcome(id: &str, why: &'static str) -> ExecutionOutcome {
    ExecutionOutcome {
        execution_id: id.to_string(),
        end: End::not_started(),
        stdout: Vec::new(),
        stderr: Vec::new(),
        exit_code: None,
        model_cut: "none",
        start_failure: None,
        not_started_reason: Some(why),
        stats: ProcessStats::default(),
        proof: None,
        static_checks: None,
    }
}

/// 依存関係と並列度上限の下で実行一覧を並列実行し、`execution_id -> ExecutionOutcome` を返す。
/// `precomputed_verdicts` には既存契約から再利用済みの検査の判定を渡せる。
pub fn run_executions<F>(
    executions: Vec<ScheduledExecution>,
    concurrency: Option<usize>,
    precomputed_verdicts: &BTreeMap<String, String>,
    abort_flag: Arc<AtomicBool>,
    runner: F,
) -> BTreeMap<String, ExecutionOutcome>
where
    F: Fn(&ExecutionSpec, &Arc<AtomicBool>) -> ExecutionOutcome + Send + Sync,
{
    let all_ids: BTreeSet<String> = executions
        .iter()
        .map(|e| e.spec.execution_id.clone())
        .chain(precomputed_verdicts.keys().cloned())
        .collect();
    let independent = executions
        .iter()
        .filter(|e| e.depends_on.is_empty())
        .count();
    let host_par = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let limit = match concurrency {
        Some(c) => c.max(1),
        None => host_par.min(independent.max(1)).max(1),
    };

    let mut waiting: BTreeMap<String, ScheduledExecution> = executions
        .into_iter()
        .map(|e| (e.spec.execution_id.clone(), e))
        .collect();
    let mut outcomes: BTreeMap<String, ExecutionOutcome> = BTreeMap::new();
    let mut verdicts: BTreeMap<String, String> = precomputed_verdicts.clone();

    thread::scope(|scope| {
        let (tx, rx) = mpsc::channel::<(String, ExecutionOutcome)>();
        let mut running = 0usize;
        let runner_ref = &runner;

        loop {
            let mut progressed = true;
            while progressed {
                progressed = false;
                let keys: Vec<String> = waiting.keys().cloned().collect();
                for id in keys {
                    let Some(task) = waiting.get(&id) else {
                        continue;
                    };
                    let absent = task.depends_on.iter().any(|d| !all_ids.contains(d));
                    let all_deps_done = task.depends_on.iter().all(|d| verdicts.contains_key(d));
                    if !absent && !all_deps_done {
                        continue;
                    }
                    let dep_failed = task
                        .depends_on
                        .iter()
                        .any(|d| verdicts.get(d).map(String::as_str) != Some("成功"));
                    let aborted = abort_flag.load(Ordering::Acquire);
                    if absent || dep_failed || aborted {
                        waiting.remove(&id);
                        let why = if aborted { "aborted" } else { "dependency" };
                        let out = not_started_outcome(&id, why);
                        let v = classify_check(&out.end).unwrap_or("実行失敗").to_string();
                        verdicts.insert(id.clone(), v);
                        outcomes.insert(id, out);
                        progressed = true;
                        continue;
                    }
                    if running >= limit {
                        continue;
                    }
                    let task = waiting.remove(&id).unwrap();
                    running += 1;
                    let tx_c = tx.clone();
                    let abort_c = Arc::clone(&abort_flag);
                    let id_c = id.clone();
                    scope.spawn(move || {
                        let out = runner_ref(&task.spec, &abort_c);
                        let _ = tx_c.send((id_c, out));
                    });
                    progressed = true;
                }
            }

            if running == 0 {
                // 何も動いておらず待ちが残る場合は循環依存。残りを始めずに確定する。
                if !waiting.is_empty() {
                    let remaining: Vec<String> = waiting.keys().cloned().collect();
                    for id in remaining {
                        waiting.remove(&id);
                        let out = not_started_outcome(&id, "dependency");
                        let v = classify_check(&out.end).unwrap_or("実行失敗").to_string();
                        verdicts.insert(id.clone(), v);
                        outcomes.insert(id, out);
                    }
                }
                break;
            }

            match rx.recv() {
                Ok((id, out)) => {
                    running -= 1;
                    let v = classify_check(&out.end).unwrap_or("実行失敗").to_string();
                    verdicts.insert(id.clone(), v);
                    outcomes.insert(id, out);
                }
                Err(_) => break,
            }
        }
    });

    outcomes
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter_z3::Z3Adapter;
    use crate::solver::{AdapterRegistry, FirstLine, PreparedTool, Witness, WitnessAssert};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::AtomicUsize;
    use std::time::{Duration, Instant};

    fn make_spec(id: &str, with_model: bool, expected: &str) -> ExecutionSpec {
        ExecutionSpec {
            execution_id: id.to_string(),
            kind: if with_model { "property" } else { "contract" }.to_string(),
            query: "(check-sat)\n".to_string(),
            with_model,
            expected: expected.to_string(),
            tool_time_limit_seconds: 30,
            deadline: Some(Instant::now() + Duration::from_secs(10)),
            job: None,
        }
    }

    #[test]
    fn state_machine_handles_close_deadline_abort_and_overflow() {
        let z3 = Z3Adapter;

        // close → unsat / expected unsat → 満たす
        let spec = make_spec("c1", false, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        assert!(!sm.on_stdout(b"unsat\n"));
        let out = sm.finish(Some(0), None, ProcessStats::default());
        assert_eq!(out.end.tool_result, "満たす");
        assert_eq!(classify_check(&out.end).unwrap(), "成功");

        // close → timeout → 判定できない・道具
        let spec = make_spec("c2", false, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        assert!(!sm.on_stdout(b"timeout\n"));
        let out = sm.finish(Some(0), None, ProcessStats::default());
        assert_eq!(out.end.tool_result, "判定できない");
        assert_eq!(out.end.time_limit_hit.as_deref(), Some("道具"));
        assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");

        // close → (error と exit 1 → 判定以外のエラー
        let spec = make_spec("c3", false, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        assert!(!sm.on_stdout(b"(error \"unknown constant\")\n"));
        let out = sm.finish(Some(1), None, ProcessStats::default());
        assert_eq!(out.end.tool_result, "判定以外のエラー");
        assert!(!out.end.abnormal_exit);
        assert_eq!(classify_check(&out.end).unwrap(), "実行失敗");

        // deadline が答え行より先 → 時間・依頼元
        let spec = make_spec("c4", true, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        assert!(sm.on_deadline());
        assert!(sm.kill_requested());
        let out = sm.finish(None, None, ProcessStats::default());
        assert_eq!(out.end.stopped_by.as_deref(), Some("時間"));
        assert_eq!(out.end.time_limit_hit.as_deref(), Some("依頼元"));
        assert_eq!(classify_check(&out.end).unwrap(), "時間切れ");

        // with_model で答え行の後に deadline → 答え確定 & stopped_after_answer
        let spec = make_spec("c5", true, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        assert!(!sm.on_stdout(b"sat\n(define-fun x () Int "));
        assert!(sm.on_deadline());
        let out = sm.finish(None, None, ProcessStats::default());
        assert_eq!(out.end.tool_result, "反する");
        assert_eq!(out.end.stopped_by, None);
        assert_eq!(out.model_cut, "stopped_after_answer");
        assert_eq!(classify_check(&out.end).unwrap(), "反例");

        // with_model で答え行の後に 1 MiB 超過 → truncated
        let spec = make_spec("c6", true, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        let mut huge = b"sat\n".to_vec();
        huge.resize(TOOL_OUTPUT_MAX_BYTES + 128, b'a');
        assert!(!sm.on_stdout(&huge));
        let out = sm.finish(Some(0), None, ProcessStats::default());
        assert_eq!(out.model_cut, "truncated");
        assert_eq!(out.stdout.len(), TOOL_OUTPUT_MAX_BYTES);
        assert_eq!(classify_check(&out.end).unwrap(), "反例");

        // 答え行なしで 1 MiB 超過 → unreadable_output + その他で停止
        let spec = make_spec("c7", false, "unsat");
        let mut sm = ExecutionStateMachine::new(&spec, &z3);
        let huge = vec![b'x'; TOOL_OUTPUT_MAX_BYTES + 10];
        assert!(sm.on_stdout(&huge));
        assert!(sm.kill_requested());
        let out = sm.finish(None, None, ProcessStats::default());
        assert!(out.end.unreadable_output);
        assert_eq!(out.end.stopped_by.as_deref(), Some("その他"));
        assert_eq!(classify_check(&out.end).unwrap(), "未実行");

        // start_failure は始めていない実行
        let spec = make_spec("c8", false, "unsat");
        let sm = ExecutionStateMachine::new(&spec, &z3);
        let out = sm.finish(None, Some("ENOENT".into()), ProcessStats::default());
        assert!(!out.end.started);
        assert_eq!(out.start_failure.as_deref(), Some("ENOENT"));
        assert_eq!(classify_check(&out.end).unwrap(), "未実行");
    }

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
                thread::sleep(Duration::from_millis(15));
                active_c.fetch_sub(1, Ordering::SeqCst);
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
                    proof: None,
                    static_checks: None,
                }
            },
        );

        assert!(peak.load(Ordering::SeqCst) <= 2);
        assert_eq!(classify_check(&outcomes["A"].end).unwrap(), "成功");
        assert_eq!(classify_check(&outcomes["B"].end).unwrap(), "成功");
        assert_eq!(classify_check(&outcomes["C"].end).unwrap(), "反例");
        assert!(!outcomes["D"].end.started);
        assert_eq!(outcomes["D"].not_started_reason, Some("dependency"));
        assert!(!outcomes["E"].end.started);
        assert_eq!(outcomes["E"].not_started_reason, Some("dependency"));
        assert!(!outcomes["CYC1"].end.started);
        assert_eq!(outcomes["CYC1"].not_started_reason, Some("dependency"));
        assert!(!outcomes["CYC2"].end.started);
        assert_eq!(outcomes["CYC2"].not_started_reason, Some("dependency"));
    }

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
        fn answer_result(
            &self,
            answer: &str,
            expected: &str,
        ) -> (&'static str, Option<&'static str>) {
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
        fn decode_end(
            &self,
            stdout: &[u8],
            exit_code: Option<i32>,
            _: bool,
            expected: &str,
        ) -> End {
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
}
