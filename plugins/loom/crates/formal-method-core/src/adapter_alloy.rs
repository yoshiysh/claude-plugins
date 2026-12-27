//! Alloy（関係の構造のモデル検査器）の adapter（設計「Alloy の実行」）。判定の表の正本はこのファイル。
//!
//! Alloy は、前提が矛盾していても終了コード 0 で終わる。`check` を解けずに落ちたときの `receipt.json` は、反例なしと同じに見える。
//! そのため、終了コードと、`check` と足した `run` の両方の結果がそろったときだけ成功にする。

use crate::adapter_isabelle::{ended, unfinished, unproved_end};
use crate::adapter_tlc::{HEAP_LIMIT_BYTES, own_heap_exhausted};
use crate::checks_alloy::{PREMISE_RUN, Target};
use crate::methods::ADAPTER_ALLOY;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, MemoryLimitHit, SolverAdapter, TOOL_OUTPUT_MAX_BYTES, ToolJob,
    fresh_work_dir,
};
use crate::verdict::End;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

/// image の中の jar（`containers/alloy/Dockerfile`）。
const JAR: &str = "/opt/alloy/alloy.jar";
const SPEC_FILE: &str = "model.als";

/// 1 回の実行の入力。
#[derive(Debug, Clone)]
pub struct AlloyJob {
    pub work_dir: PathBuf,
    target: Target,
}

impl AlloyJob {
    fn out_dir(&self) -> PathBuf {
        self.work_dir.join("out")
    }
}

/// 新しい作業ディレクトリに、照らした本文を置く。
pub fn stage(work_dir: &Path, target: Target) -> Result<AlloyJob, String> {
    let fail = |e: std::io::Error| format!("Alloy の作業ディレクトリを作れない: {e}");
    let work_dir = fresh_work_dir(work_dir).map_err(fail)?;
    fs::create_dir(work_dir.join("tmp")).map_err(fail)?;
    fs::write(work_dir.join(SPEC_FILE), &target.text).map_err(fail)?;
    Ok(AlloyJob { work_dir, target })
}

/// 大きすぎれば `None`。途中で切ると、別の結果に読めることがある。
fn read_receipt(path: &Path) -> Option<Vec<u8>> {
    let size = fs::metadata(path).ok()?.len();
    let fits = usize::try_from(size).is_ok_and(|n| n <= TOOL_OUTPUT_MAX_BYTES);
    fits.then(|| fs::read(path).ok()).flatten()
}

/// command に例（`check` では反例）があるか。流した command の記録でなければ `None`。
fn has_solution(command: &Value, kind: &str, name: &str, source: &str) -> Option<bool> {
    // コメントを空白に替えた分だけ、空白の数が違いうる
    let words = |text: &str| -> Vec<String> { text.split_whitespace().map(String::from).collect() };
    let ours = command["type"] == kind
        && command["name"] == name
        && words(command["source"].as_str()?) == words(source);
    if !ours {
        return None;
    }
    match command.get("solution") {
        None => Some(false),
        Some(found) => found.as_array().map(|a| !a.is_empty()),
    }
}

/// （`check` の反例があるか, 前提の例があるか）。流した 2 つとちょうど一致しなければ `None`。
fn read_answers(receipt: &[u8], target: &Target) -> Option<(bool, bool)> {
    let receipt: Value = serde_json::from_slice(receipt).ok()?;
    let commands = receipt["commands"].as_object()?;
    if commands.len() != 2 {
        return None;
    }
    let check = commands.get(&target.check)?;
    let run = commands.get(PREMISE_RUN)?;
    Some((
        has_solution(check, "check", &target.check, &target.check_source)?,
        has_solution(run, "run", PREMISE_RUN, &target.run_source)?,
    ))
}

/// 型の警告があるか。終了コードには表れず、標準エラーに `Warning`（複数なら `Warnings`）の見出しで出る。
fn has_warning(stderr: &[u8]) -> bool {
    String::from_utf8_lossy(stderr)
        .lines()
        .any(|l| l.starts_with("Warning"))
}

pub struct AlloyAdapter;

impl SolverAdapter for AlloyAdapter {
    fn id(&self) -> &'static str {
        ADAPTER_ALLOY
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Alloy(job)) = &spec.job else {
            return Vec::new();
        };
        let tmp = job.work_dir.join("tmp").display().to_string();
        vec![
            "-XX:+UseParallelGC".to_string(),
            format!("-Xmx{HEAP_LIMIT_BYTES}"),
            "-XX:+ExitOnOutOfMemoryError".to_string(),
            format!("-Djava.io.tmpdir={tmp}"),
            format!("-Duser.home={tmp}"),
            "-jar".to_string(),
            JAR.to_string(),
            "exec".to_string(),
            "-s".to_string(),
            "sat4j".to_string(),
            "-t".to_string(),
            "json".to_string(),
            "-o".to_string(),
            job.out_dir().display().to_string(),
            job.work_dir.join(SPEC_FILE).display().to_string(),
        ]
    }

    /// `receipt.json` を標準出力の代わりに記録に入れ、終了コード 0 の実行の判定を決める。
    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        let Some(ToolJob::Alloy(job)) = &spec.job else {
            return;
        };
        if unfinished(outcome).is_some() || outcome.exit_code != Some(0) {
            return;
        }
        let Some(receipt) = read_receipt(&job.out_dir().join("receipt.json")) else {
            return;
        };
        let answers = read_answers(&receipt, &job.target);
        outcome.stdout = receipt;
        match answers {
            None => {}
            Some((true, _)) => outcome.end = ended("反する"),
            Some((false, true)) if !has_warning(&outcome.stderr) => outcome.end = ended("満たす"),
            Some((false, premise_holds)) => {
                outcome.end = ended("判定以外のエラー");
                let reason = if premise_holds {
                    "Alloy が式の警告を出した（標準エラーの記録にある）。書き誤りで何も調べていないことがあるので、反例が無くても成功にしない"
                } else {
                    "全ての sig の要素があり、前提の pred が成り立つ構造が範囲に無いので、反例が無くても何も示していない"
                };
                outcome.static_checks = Some(json!({
                    "performed": false,
                    "reason": reason,
                    "runs": [],
                }));
            }
        }
    }

    fn decode_end(
        &self,
        _stdout: &[u8],
        exit_code: Option<i32>,
        _with_model: bool,
        _expected: &str,
    ) -> End {
        unproved_end(exit_code, 0)
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    fn own_memory_limit_hit(
        &self,
        stdout: &[u8],
        exit_code: Option<i32>,
    ) -> Option<MemoryLimitHit> {
        own_heap_exhausted(stdout, exit_code)
    }

    /// `settle` が標準出力に入れた receipt の、違反した構造。再実行での確認は無い。
    fn counterexample(&self, stdout: &[u8]) -> Option<Value> {
        let receipt: Value = serde_json::from_slice(stdout).ok()?;
        let mut commands = receipt["commands"].as_object()?.iter();
        let (name, check) = commands.find(|(_, c)| c["type"] == "check")?;
        Some(json!({
            "status": "Alloy の反例",
            "violated": name,
            "instances": check["solution"][0]["instances"],
        }))
    }

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some(
            "前提が成り立つ構造が範囲にあることは、足した run で確かめた。Alloy の検査には節の切り取りと変異が無い。検出能力は未確認"
                .to_string(),
        )
    }
}
