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
