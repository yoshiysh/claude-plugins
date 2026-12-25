//! ポテンシャルの義務（#477）と補題を z3 で流し、証明になったかを決める。
//! 候補が落ちても上界が偽とは限らないので `反例` にしない。補題に反する値は `反例` のまま返す。
//! 前提が決して成り立たない義務・補題は、何も示さずに通るので成功にしない。

use crate::adapter_isabelle::{ProofReport, ProofResult, ended};
use crate::lemma::Lemma;
use crate::obligations::Obligations;
use crate::process::run_process;
use crate::solver::{ExecutionOutcome, ExecutionSpec, MemoryLimitHit, SolverAdapter};
use crate::verdict::{End, classify_check};
use serde_json::json;
use std::cell::RefCell;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

/// z3 の答えを証明に数えるために、流す前に照らした対象。
pub enum ProofTarget {
    Obligations(Obligations),
    Lemma(Lemma),
}

impl ProofTarget {
    pub fn target_digest(&self) -> String {
        match self {
            Self::Obligations(o) => o.target_digest(),
            Self::Lemma(l) => l.target_digest(),
        }
    }
}

/// 答えの出なかった終わり方の内訳。
fn unanswered(end: &End) -> ProofResult {
    if end.time_limit_hit.is_some() {
        ProofResult::Timeout
    } else {
        ProofResult::NoEvidence
    }
}

fn tool_time_limit() -> End {
    End {
        time_limit_hit: Some("道具".to_string()),
        ..ended("判定できない")
    }
}

/// 1 つの検査の中で本体に続けて流す確かめ。時間の上限は本体と合わせて使う。
struct FollowUp<'a> {
    executable: &'a Path,
    spec: &'a ExecutionSpec,
    adapter: &'a dyn SolverAdapter,
    abort_flag: &'a Arc<AtomicBool>,
    started: Instant,
    /// 最初にメモリの上限に当たった確かめの記録。
    memory_limit_hit: RefCell<Option<MemoryLimitHit>>,
}

impl FollowUp<'_> {
    /// 上限の残り（秒、切り上げ）。使い切っていれば `None`。
    fn remaining_seconds(&self) -> Option<u64> {
        let limit = Duration::from_secs(self.spec.tool_time_limit_seconds);
        let left = limit.checked_sub(self.started.elapsed())?;
        let left = left.as_millis().div_ceil(1000);
        (left > 0).then(|| u64::try_from(left).unwrap_or(u64::MAX))
    }

    /// `query` の終わり方と所要時間。始められなかったときも、検査は始まっているので、始めた検査の終わり方にする。
    fn ask(&self, label: &str, query: &str, expected: &str) -> (End, Option<u64>) {
        let Some(seconds) = self.remaining_seconds() else {
            return (tool_time_limit(), None);
        };
        let spec = ExecutionSpec {
            execution_id: format!("{}-{label}", self.spec.execution_id),
            kind: "obligation".to_string(),
            query: query.to_string(),
            with_model: false,
            expected: expected.to_string(),
            tool_time_limit_seconds: seconds,
            deadline: self.spec.deadline,
            job: None,
        };
        let out = run_process(self.executable, &spec, self.adapter, self.abort_flag);
        if let Some(hit) = out.stats.memory_limit_hit {
            self.memory_limit_hit.borrow_mut().get_or_insert(hit);
        }
        let end = match out.not_started_reason {
            _ if out.end.started => out.end,
            Some("deadline") => End::stopped("時間", Some("依頼元"), false),
            Some(_) => End::stopped("その他", None, false),
            None => ended("判定以外のエラー"),
        };
        (end, out.stats.elapsed_ms)
    }
}

/// 本体の query を流し、答えに応じて続きの確かめを流す。
/// `proof` は「検証器が動いた」しるしとして読まれるので、本体を起動しなかったときは付けない。
pub(crate) fn run(
    executable: &Path,
    spec: &ExecutionSpec,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
    target: &ProofTarget,
    tool_version: &str,
) -> ExecutionOutcome {
    let follow_up = FollowUp {
        executable,
        spec,
        adapter,
        abort_flag,
        started: Instant::now(),
        memory_limit_hit: RefCell::new(None),
    };
    let mut outcome = run_process(executable, spec, adapter, abort_flag);
    if !outcome.end.started {
        return outcome;
    }
    let (result, detail) = match target {
        ProofTarget::Obligations(o) => settle_obligations(&follow_up, o, &mut outcome),
        ProofTarget::Lemma(l) => settle_lemma(&follow_up, l, &mut outcome),
    };
    // 続きの確かめも検査の本体に数える（時間は合計、メモリの超過は最初の 1 件）
    if outcome.stats.memory_limit_hit.is_none() {
        outcome.stats.memory_limit_hit = follow_up.memory_limit_hit.take();
    }
    outcome.stats.elapsed_ms = Some(follow_up.started.elapsed().as_millis() as u64);
    outcome.proof = Some(ProofReport {
        result,
        detail,
        session: None,
        theorem: None,
        statement: None,
        target_digest: Some(target.target_digest()),
        tool_version: Some(tool_version.to_string()),
        receipt: None,
    });
    outcome
}

fn settle_obligations(
    follow_up: &FollowUp<'_>,
    obligations: &Obligations,
    outcome: &mut ExecutionOutcome,
) -> (ProofResult, String) {
    match outcome.end.tool_result.as_str() {
        "満たす" => check_premises(follow_up, obligations, outcome),
        "反する" => {
            outcome.end = ended("判定以外のエラー");
            let detail = broken_obligations(follow_up, obligations);
            (ProofResult::ProofFailed, detail)
        }
        _ => (
            unanswered(&outcome.end),
            "義務をまとめた query に答えが出なかった".to_string(),
        ),
    }
}

/// 答えの出なかった補題の直し方。
const LEMMA_UNANSWERED: &str = "異常終了でなければ、∀ の規則を補題に要る項へ具体化するか、smt_expressible を false にして lean4 で示す";

/// 本体が `unsat` なら、goal を除いた query が成り立ちうることを確かめ、検査の終わり方を確定する。
fn settle_lemma(
    follow_up: &FollowUp<'_>,
    lemma: &Lemma,
    outcome: &mut ExecutionOutcome,
) -> (ProofResult, String) {
    match outcome.end.tool_result.as_str() {
        "満たす" => {}
        "反する" => {
            return (
                ProofResult::ProofFailed,
                "規則・前提を満たし、結論に反する値がある".to_string(),
            );
        }
        _ => {
            return (
                unanswered(&outcome.end),
                format!("補題の query に答えが出なかった（{LEMMA_UNANSWERED}）"),
            );
        }
    }
    let (end, _) = follow_up.ask("without-goal", &lemma.without_goal, "sat");
    match end.tool_result.as_str() {
        "満たす" => (
            ProofResult::Proved,
            "規則・前提から結論が出て、規則・前提は成り立ちうる".to_string(),
        ),
        "反する" => {
            outcome.end = ended("判定以外のエラー");
            let detail = "規則・前提が矛盾しており、何も示していない";
            (ProofResult::VacuousPremise, detail.to_string())
        }
        _ => {
            let result = unanswered(&end);
            outcome.end = end;
            let detail =
                format!("規則・前提が成り立ちうるかを確かめられなかった（{LEMMA_UNANSWERED}）");
            (result, detail)
        }
    }
}

/// 全ての義務が成り立ったとき、それぞれの前提が成り立ちうることを確かめ、検査の終わり方を確定する。
fn check_premises(
    follow_up: &FollowUp<'_>,
    obligations: &Obligations,
    outcome: &mut ExecutionOutcome,
) -> (ProofResult, String) {
    let mut runs = Vec::new();
    let mut vacuous = Vec::new();
    let mut unfinished: Option<(&str, End)> = None;
    for o in &obligations.each {
        let label = format!("premise:{}", o.name);
        let (end, elapsed_ms) = follow_up.ask(&label, &o.premise_query, "sat");
        runs.push(json!({
            "variant": label,
            "verdict": classify_check(&end).unwrap_or("実行失敗"),
            "end": end,
            "elapsed_ms": elapsed_ms,
        }));
        match end.tool_result.as_str() {
            "満たす" => {}
            "反する" => vacuous.push(o.name.as_str()),
            _ => {
                unfinished.get_or_insert((&o.name, end));
            }
        }
    }
    if !vacuous.is_empty() {
        outcome.end = ended("判定以外のエラー");
        let detail = format!("前提が決して成り立たない義務: {}", vacuous.join(", "));
        return (ProofResult::VacuousPremise, detail);
    }
    if let Some((name, end)) = unfinished {
        let detail = format!("前提が成り立ちうるかを確かめられなかった義務: {name}");
        let result = unanswered(&end);
        outcome.end = end;
        return (result, detail);
    }
    outcome.static_checks = Some(json!({ "performed": true, "runs": runs }));
    let detail = "全ての義務が成り立ち、どの前提も成り立ちうる".to_string();
    (ProofResult::Proved, detail)
}

/// 成り立たない義務の名前。答えの出なかった義務は、落ちたかが分からないことを残す。
fn broken_obligations(follow_up: &FollowUp<'_>, obligations: &Obligations) -> String {
    let mut broken = Vec::new();
    let mut unknown = Vec::new();
    for o in &obligations.each {
        let label = format!("violation:{}", o.name);
        let (end, _) = follow_up.ask(&label, &o.violation_query, "unsat");
        match end.tool_result.as_str() {
            "満たす" => {}
            "反する" => broken.push(o.name.as_str()),
            _ => unknown.push(o.name.as_str()),
        }
    }
    let mut parts = Vec::new();
    for (what, names) in [
        ("成り立たない義務", broken),
        ("成り立つか分からない義務", unknown),
    ] {
        if !names.is_empty() {
            parts.push(format!("{what}: {}", names.join(", ")));
        }
    }
    if parts.is_empty() {
        return "成り立たない義務があるが、どれかは分からない".to_string();
    }
    parts.join("。")
}
