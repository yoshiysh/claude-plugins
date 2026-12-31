//! ポテンシャルの義務（#477）と補題を z3 で流し、証明になったかを決める。
//! 候補が落ちても上界が偽とは限らないので `反例` にしない。補題に反する値は `反例` のまま返す。
//! 前提が決して成り立たない義務・補題は、何も示さずに通るので成功にしない。

use crate::adapter_isabelle::{DETAIL_MAX_CHARS, ProofReport, ProofResult, ended};
use crate::container::{ContainerRun, PreparedImage, lost_end};
use crate::lemma::Lemma;
use crate::obligations::Obligations;
use crate::solver::{ExecutionOutcome, ExecutionSpec, MemoryLimitHit, SolverAdapter};
use crate::verdict::{End, classify_check};
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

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

/// 答えの出なかった query の内訳。実行環境の失敗ならその理由を、他なら直し方 `advice` を付ける。
fn unanswered(end: &End, failure: Option<&str>, what: &str, advice: &str) -> (ProofResult, String) {
    let result = if end.time_limit_hit.is_some() {
        ProofResult::Timeout
    } else {
        ProofResult::NoEvidence
    };
    let detail = match failure {
        Some(why) => {
            let why: String = why.chars().take(DETAIL_MAX_CHARS).collect();
            format!("{what}（{why}）")
        }
        None => format!("{what}{advice}"),
    };
    (result, detail)
}

pub(crate) fn tool_time_limit() -> End {
    End {
        time_limit_hit: Some("道具".to_string()),
        ..ended("判定できない")
    }
}

/// 検査の上限のうち、`spent_ms` を使った後の残り（秒、切り上げ）。使い切っていれば `None`。
pub(crate) fn remaining_seconds(spec: &ExecutionSpec, spent_ms: u64) -> Option<u64> {
    let limit_ms = spec.tool_time_limit_seconds.saturating_mul(1000);
    let left = limit_ms.saturating_sub(spent_ms).div_ceil(1000);
    (left > 0).then_some(left)
}

/// 続きの起動の終わり方。始められなかったときも、検査は始まっているので、始めた検査の終わり方にする。
pub(crate) fn follow_up_end(out: &ExecutionOutcome) -> End {
    match out.not_started_reason {
        _ if out.end.started => out.end.clone(),
        Some("deadline") => End::stopped("時間", Some("依頼元"), false),
        Some(_) => End::stopped("その他", None, false),
        None => lost_end(),
    }
}

/// 続きの確かめ 1 回の結果。
struct Answer {
    end: End,
    elapsed_ms: Option<u64>,
    /// 実行環境の失敗で答えが無い理由。
    failure: Option<String>,
}

/// 1 つの検査の中で本体に続けて流す確かめ。時間の上限は、本体と合わせた道具の時間に掛ける。
struct FollowUp<'a> {
    image: &'a PreparedImage,
    spec: &'a ExecutionSpec,
    adapter: &'a dyn SolverAdapter,
    abort_flag: &'a Arc<AtomicBool>,
    /// 本体とここまでの確かめの、道具の時間の合計。コンテナの起動の時間は入れない。
    spent_ms: u64,
    /// 最初にメモリの上限に当たった確かめの記録。
    memory_limit_hit: Option<MemoryLimitHit>,
    /// 本体の起動の記録。確かめの起動の失敗を足す。
    container: Option<ContainerRun>,
}

impl FollowUp<'_> {
    /// `query` を流す。
    fn ask(&mut self, label: &str, query: &str, expected: &str) -> Answer {
        let Some(seconds) = remaining_seconds(self.spec, self.spent_ms) else {
            return Answer {
                end: tool_time_limit(),
                elapsed_ms: None,
                failure: None,
            };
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
        let out = self.image.run(&spec, self.adapter, self.abort_flag);
        self.spent_ms += out.stats.elapsed_ms.unwrap_or(0);
        if let Some(run) = &mut self.container {
            run.absorb(out.container.as_ref());
        }
        let end = follow_up_end(&out);
        if let Some(hit) = out.stats.memory_limit_hit {
            self.memory_limit_hit.get_or_insert(hit);
        }
        Answer {
            end,
            elapsed_ms: out.stats.elapsed_ms,
            failure: out.container.and_then(|c| c.failure),
        }
    }
}

/// 本体の query を流し、答えに応じて続きの確かめを流す。
/// `proof` は「検証器が動いた」しるしとして読まれるので、本体を起動しなかったときは付けない。
pub(crate) fn run(
    image: &PreparedImage,
    spec: &ExecutionSpec,
    adapter: &dyn SolverAdapter,
    abort_flag: &Arc<AtomicBool>,
    target: &ProofTarget,
) -> ExecutionOutcome {
    let mut outcome = image.run(spec, adapter, abort_flag);
    if !outcome.end.started {
        return outcome;
    }
    let mut follow_up = FollowUp {
        image,
        spec,
        adapter,
        abort_flag,
        spent_ms: outcome.stats.elapsed_ms.unwrap_or(0),
        memory_limit_hit: None,
        container: outcome.container.take(),
    };
    let failure = follow_up.container.as_ref().and_then(|c| c.failure.clone());
    let (result, detail) = match target {
        ProofTarget::Obligations(o) => {
            settle_obligations(&mut follow_up, o, &mut outcome, failure.as_deref())
        }
        ProofTarget::Lemma(l) => settle_lemma(&mut follow_up, l, &mut outcome, failure.as_deref()),
    };
    // 続きの確かめも検査の本体に数える（時間は合計、メモリの超過は最初の 1 件）
    if outcome.stats.memory_limit_hit.is_none() {
        outcome.stats.memory_limit_hit = follow_up.memory_limit_hit;
    }
    let spent_ms = follow_up.spent_ms;
    outcome.stats.elapsed_ms = outcome.stats.elapsed_ms.map(|_| spent_ms);
    outcome.container = follow_up.container;
    outcome.proof = Some(ProofReport {
        result,
        detail,
        session: None,
        theorem: None,
        statement: None,
        target_digest: Some(target.target_digest()),
        tool_version: Some(image.version.clone()),
        receipt: None,
    });
    outcome
}

fn settle_obligations(
    follow_up: &mut FollowUp<'_>,
    obligations: &Obligations,
    outcome: &mut ExecutionOutcome,
    failure: Option<&str>,
) -> (ProofResult, String) {
    match outcome.end.tool_result.as_str() {
        "満たす" => check_premises(follow_up, obligations, outcome),
        "反する" => {
            outcome.end = ended("判定以外のエラー");
            let detail = broken_obligations(follow_up, obligations);
            (ProofResult::ProofFailed, detail)
        }
        _ => unanswered(
            &outcome.end,
            failure,
            "義務をまとめた query に答えが出なかった",
            "",
        ),
    }
}

/// 答えの出なかった補題の直し方。
const LEMMA_UNANSWERED: &str = "（異常終了でなければ、∀ の規則を補題に要る項へ具体化するか、smt_expressible を false にして lean4 で示す）";

/// 本体が `unsat` なら、goal を除いた query が成り立ちうることを確かめ、検査の終わり方を確定する。
fn settle_lemma(
    follow_up: &mut FollowUp<'_>,
    lemma: &Lemma,
    outcome: &mut ExecutionOutcome,
    failure: Option<&str>,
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
            return unanswered(
                &outcome.end,
                failure,
                "補題の query に答えが出なかった",
                LEMMA_UNANSWERED,
            );
        }
    }
    let Answer { end, failure, .. } = follow_up.ask("without-goal", &lemma.without_goal, "sat");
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
            let settled = unanswered(
                &end,
                failure.as_deref(),
                "規則・前提が成り立ちうるかを確かめられなかった",
                LEMMA_UNANSWERED,
            );
            outcome.end = end;
            settled
        }
    }
}

/// 全ての義務が成り立ったとき、それぞれの前提が成り立ちうることを確かめ、検査の終わり方を確定する。
fn check_premises(
    follow_up: &mut FollowUp<'_>,
    obligations: &Obligations,
    outcome: &mut ExecutionOutcome,
) -> (ProofResult, String) {
    let mut runs = Vec::new();
    let mut vacuous = Vec::new();
    let mut unfinished: Option<(&str, Answer)> = None;
    for o in &obligations.each {
        let label = format!("premise:{}", o.name);
        let answer = follow_up.ask(&label, &o.premise_query, "sat");
        runs.push(json!({
            "variant": label,
            "verdict": classify_check(&answer.end).unwrap_or("実行失敗"),
            "end": answer.end,
            "elapsed_ms": answer.elapsed_ms,
        }));
        match answer.end.tool_result.as_str() {
            "満たす" => {}
            "反する" => vacuous.push(o.name.as_str()),
            _ => {
                unfinished.get_or_insert((&o.name, answer));
            }
        }
    }
    if !vacuous.is_empty() {
        outcome.end = ended("判定以外のエラー");
        let detail = format!("前提が決して成り立たない義務: {}", vacuous.join(", "));
        return (ProofResult::VacuousPremise, detail);
    }
    if let Some((name, answer)) = unfinished {
        let what = format!("前提が成り立ちうるかを確かめられなかった義務: {name}");
        let settled = unanswered(&answer.end, answer.failure.as_deref(), &what, "");
        outcome.end = answer.end;
        return settled;
    }
    outcome.static_checks = Some(json!({ "performed": true, "runs": runs }));
    let detail = "全ての義務が成り立ち、どの前提も成り立ちうる".to_string();
    (ProofResult::Proved, detail)
}

/// 成り立たない義務の名前。答えの出なかった義務は、落ちたかが分からないことを残す。
fn broken_obligations(follow_up: &mut FollowUp<'_>, obligations: &Obligations) -> String {
    let mut broken = Vec::new();
    let mut unknown = Vec::new();
    let mut failure = None;
    for o in &obligations.each {
        let label = format!("violation:{}", o.name);
        let answer = follow_up.ask(&label, &o.violation_query, "unsat");
        match answer.end.tool_result.as_str() {
            "満たす" => {}
            "反する" => broken.push(o.name.as_str()),
            _ => {
                unknown.push(o.name.as_str());
                failure = failure.or(answer.failure);
            }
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
    parts.extend(failure.map(|why| format!("実行環境の失敗: {why}")));
    if parts.is_empty() {
        return "成り立たない義務があるが、どれかは分からない".to_string();
    }
    parts.join("。")
}
