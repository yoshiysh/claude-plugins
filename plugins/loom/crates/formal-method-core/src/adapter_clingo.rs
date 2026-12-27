//! clingo（事実と規則からの導出を調べる、解集合プログラミングの処理系）の adapter（設計「clingo の実行」）。判定の表の正本はこのファイル。
//!
//! 規則の書き忘れや名前の誤りがあると、違反は何があっても導かれず「違反なし」に見える。
//! そのため、違反の例を足さない答えに違反が無く、足した答えに違反があるときだけ成功にする。

use crate::adapter_isabelle::{ended, unfinished, unproved_end};
use crate::checks_clingo::{EXAMPLE_CHOICE, Target};
use crate::methods::ADAPTER_CLINGO;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, SolverAdapter, TOOL_OUTPUT_MAX_BYTES, ToolJob, fresh_work_dir,
};
use crate::verdict::End;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const SPEC_FILE: &str = "model.lp";
/// 答えがあり、最後まで調べた（10 と 20 の和）。
const EXHAUSTED: i32 = 30;

/// 1 回の実行の入力。
#[derive(Debug, Clone)]
pub struct ClingoJob {
    pub work_dir: PathBuf,
    violation: String,
}

/// 新しい作業ディレクトリに、照らした本文を置く。
pub fn stage(work_dir: &Path, target: Target) -> Result<ClingoJob, String> {
    let fail = |e: std::io::Error| format!("clingo の作業ディレクトリを作れない: {e}");
    let work_dir = fresh_work_dir(work_dir).map_err(fail)?;
    fs::write(work_dir.join(SPEC_FILE), &target.text).map_err(fail)?;
    Ok(ClingoJob {
        work_dir,
        violation: target.violation,
    })
}

/// 違反の例を足さない答えと、足した答えの、それぞれの違反。
struct Answers {
    plain: Vec<String>,
    with_example: Vec<String>,
}

fn predicate(atom: &str) -> &str {
    atom.split_once('(').map_or(atom, |(name, _)| name)
}

/// 答えがこの 2 つちょうどでないか、出力するはずの無い述語があれば `None`。
fn read_answers(stdout: &[u8]) -> Option<Answers> {
    // 標準出力は上限で切られる。切った残りが、正しい JSON に見えることがある
    if stdout.len() >= TOOL_OUTPUT_MAX_BYTES {
        return None;
    }
    let out: Value = serde_json::from_slice(stdout).ok()?;
    let [call] = out["Call"].as_array()?.as_slice() else {
        return None;
    };
    let [first, second] = call["Witnesses"].as_array()?.as_slice() else {
        return None;
    };
    let read = |answer: &Value| -> Option<(bool, Vec<String>)> {
        let mut atoms: Vec<String> = serde_json::from_value(answer["Value"].clone()).ok()?;
        let shown = atoms.len();
        atoms.retain(|a| a != EXAMPLE_CHOICE);
        Some((atoms.len() < shown, atoms))
    };
    match (read(first)?, read(second)?) {
        ((false, plain), (true, with_example)) | ((true, with_example), (false, plain)) => {
            Some(Answers {
                plain,
                with_example,
            })
        }
        _ => None,
    }
}

fn not_performed(reason: &str) -> Value {
    json!({ "performed": false, "reason": reason, "runs": [] })
}

pub struct ClingoAdapter;

impl SolverAdapter for ClingoAdapter {
    fn id(&self) -> &'static str {
        ADAPTER_CLINGO
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Clingo(job)) = &spec.job else {
            return Vec::new();
        };
        vec![
            "--outf=2".to_string(),
            "--warn=all".to_string(),
            "0".to_string(),
            job.work_dir.join(SPEC_FILE).display().to_string(),
        ]
    }

    /// 最後まで調べた実行の判定を、2 つの答えから決める。
    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        let Some(ToolJob::Clingo(job)) = &spec.job else {
            return;
        };
        if unfinished(outcome).is_some() || outcome.exit_code != Some(EXHAUSTED) {
            return;
        }
        let Some(answers) = read_answers(&outcome.stdout) else {
            return;
        };
        let mut shown = answers.plain.iter().chain(&answers.with_example);
        if shown.any(|a| predicate(a) != job.violation) {
            return;
        }
        if !answers.plain.is_empty() {
            outcome.end = ended("反する");
            return;
        }
        let mut reasons = Vec::new();
        if answers.with_example.is_empty() {
            reasons.push("違反の例を足しても違反が導かれず、違反の規則が働くことを示せない");
        }
        if !outcome.stderr.is_empty() {
            reasons.push("clingo が標準エラーに警告か情報を出した（記録にある）。書き誤りで何も調べていないことがある");
        }
        if reasons.is_empty() {
            outcome.end = ended("満たす");
            return;
        }
        outcome.end = ended("判定以外のエラー");
        outcome.static_checks = Some(not_performed(&reasons.join("。")));
    }

    fn decode_end(
        &self,
        _stdout: &[u8],
        exit_code: Option<i32>,
        _with_model: bool,
        _expected: &str,
    ) -> End {
        unproved_end(exit_code, EXHAUSTED)
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    /// 例を足さない答えの違反。再実行での確認は無い。
    fn counterexample(&self, stdout: &[u8]) -> Option<Value> {
        let derived = read_answers(stdout)?.plain;
        Some(json!({
            "status": "clingo の反例",
            "violated": predicate(derived.first()?),
            "derived": derived,
        }))
    }

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some(
            "違反の例を足すと違反が導かれることは、同じ実行で確かめた。clingo の検査には節の切り取りと変異が無い。検出能力は未確認"
                .to_string(),
        )
    }
}
