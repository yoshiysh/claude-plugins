//! LemmaScript の 1 つの検査を、証明を olean にする起動と、それを検査する起動の 2 つで流す（P3 #575）。
//! 時間の上限は 2 つの起動の道具の時間の合計に掛け、起動の失敗・残ったコンテナ・メモリの超過は、どちらで起きても検査の記録に残す。

use crate::adapter_isabelle::ProofResult;
use crate::adapter_lemmascript::{Judged, LemmaScriptJob, judge_elaborate};
use crate::container::PreparedImage;
use crate::obligation_run::{follow_up_end, remaining_seconds, tool_time_limit};
use crate::solver::{ExecutionOutcome, ExecutionSpec, ProcessStats, SolverAdapter, ToolJob};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

/// 両方が分かるときだけ、2 つの値をまとめる。
fn both(a: Option<u64>, b: Option<u64>, join: fn(u64, u64) -> u64) -> Option<u64> {
    a.zip(b).map(|(a, b)| join(a, b))
}

fn joined(first: ProcessStats, second: ProcessStats) -> ProcessStats {
    ProcessStats {
        elapsed_ms: both(first.elapsed_ms, second.elapsed_ms, u64::saturating_add),
        cpu_time_ms: both(first.cpu_time_ms, second.cpu_time_ms, u64::saturating_add),
        peak_rss_bytes: both(first.peak_rss_bytes, second.peak_rss_bytes, u64::max),
        memory_limit_hit: first.memory_limit_hit.or(second.memory_limit_hit),
    }
}

/// 検査の起動へ進めない。入力だけでは決まらない理由（`rerun`）なら、次の run-checks で流し直す。
fn unchecked(
    mut elaborated: ExecutionOutcome,
    job: &LemmaScriptJob,
    why: String,
    rerun: bool,
) -> ExecutionOutcome {
    if rerun && let Some(run) = &mut elaborated.container {
        run.fail(why.clone());
    }
    elaborated.proof = Some(job.report(Judged::new(ProofResult::NoEvidence, why)));
    elaborated
}

/// `spec` の `job` は、証明を olean にする起動の入力。
pub(crate) fn run(
    image: &PreparedImage,
    spec: &ExecutionSpec,
    job: &LemmaScriptJob,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
) -> ExecutionOutcome {
    let mut elaborated = image.run(spec, adapter, abort_flag);
    if !elaborated.end.started || judge_elaborate(&elaborated).is_err() {
        return elaborated;
    }
    let spent_ms = elaborated.stats.elapsed_ms.unwrap_or(0);
    let Some(seconds) = remaining_seconds(spec, spent_ms) else {
        elaborated.end = tool_time_limit();
        let judged = Judged::unfinished(&elaborated);
        elaborated.proof = judged.map(|j| job.report(j));
        return elaborated;
    };
    // 残ったコンテナは、まだ olean を差し替えられる
    let leftover = elaborated.container.as_ref();
    let leftover = leftover.and_then(|run| run.leftover.as_deref());
    if let Some(name) = leftover {
        let why = format!("証明を作ったコンテナ {name} を止められないので、証明を検査しない");
        return unchecked(elaborated, job, why, true);
    }
    let olean = match job.read_olean() {
        Ok(olean) => olean,
        Err(why) => return unchecked(elaborated, job, why, false),
    };
    let check_job = match job.stage_check(&olean) {
        Ok(check_job) => check_job,
        Err(why) => return unchecked(elaborated, job, why, true),
    };
    let check = ExecutionSpec {
        tool_time_limit_seconds: seconds,
        job: Some(ToolJob::LemmaScript(check_job)),
        ..spec.clone()
    };
    let mut checked = image.run(&check, adapter, abort_flag);

    let mut container = elaborated.container;
    if let Some(run) = &mut container {
        run.absorb(checked.container.as_ref());
    }
    checked.container = container;
    if checked.end.started {
        checked.stats = joined(elaborated.stats, checked.stats);
    } else {
        // 検査そのものは、証明を olean にした起動で始まっている
        checked.end = follow_up_end(&checked);
        checked.not_started_reason = None;
        checked.start_failure = None;
        checked.stats = elaborated.stats;
        let judged = Judged::unfinished(&checked);
        checked.proof = judged.map(|j| job.report(j));
    }
    checked
}
