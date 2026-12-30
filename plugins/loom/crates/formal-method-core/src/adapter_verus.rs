//! Verus（Rust 実コード直接検証）の adapter（P2 #574）。
//!
//! 1 つの `.rs` をライブラリとして検査させ、終了コード・JSON の出力・抜け道の検出（`checks_verus`）から判定する。
//! 証明の失敗は、手掛かりが足りないだけの正しい性質でも起きるので `反例` にしない。
//! ファイル全体の件数だけでは別の関数の成功と区別できないので、対象の関数の項目が成功していることを求める。

use crate::adapter_isabelle::{
    DETAIL_MAX_CHARS, ProofReport, ProofResult, ended, unfinished, unproved_end,
};
use crate::checks_verus::{Loophole, Target, detect_loophole};
use crate::methods::ADAPTER_VERUS;
use crate::solver::{ExecutionOutcome, ExecutionSpec, SolverAdapter, ToolJob, fresh_work_dir};
use crate::storage::sha256_bytes;
use crate::verdict::End;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

/// 実行してよいと確かめた対象。
#[derive(Debug, Clone)]
pub struct Admitted {
    pub entry_symbol: String,
    pub source: String,
    pub allowed_assumptions: Vec<String>,
    pub target_digest: String,
}

impl Admitted {
    pub fn new(model_id: &str, property: &Value, target: &Target) -> Self {
        let key = json!([
            model_id,
            property,
            target.source,
            target.allowed_assumptions
        ])
        .to_string();
        Self {
            entry_symbol: target.entry_symbol.to_string(),
            source: target.source.to_string(),
            allowed_assumptions: target.allowed_assumptions.clone(),
            target_digest: sha256_bytes(key.as_bytes()),
        }
    }
}

/// 1 回の Verus 実行の入力。
#[derive(Debug, Clone)]
pub struct VerusJob {
    pub work_dir: PathBuf,
    file: PathBuf,
    tool_version: String,
    admitted: Admitted,
}

/// 新しい作業ディレクトリに検証対象の `.rs` ファイルを配置する。
pub fn stage(work_dir: &Path, admitted: Admitted, tool_version: &str) -> Result<VerusJob, String> {
    let fail = |e: std::io::Error| format!("Verus の作業ディレクトリを作れない: {e}");
    let work_dir = fresh_work_dir(work_dir).map_err(fail)?;
    let file = work_dir.join("target.rs");
    fs::write(&file, &admitted.source).map_err(fail)?;
    Ok(VerusJob {
        work_dir,
        file,
        tool_version: tool_version.to_string(),
        admitted,
    })
}

/// `--no-cheating` で拒んだときの、標準エラーの文。
const CHEATING_REFUSED: &str = "not allowed with `--no-cheating`";

/// `--output-json --time-expanded` の標準出力のうち、判定に使う欄。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Report {
    verification_results: Counts,
    times_ms: Times,
}

/// 証明まで進まずに終わると、件数の欄と `Times::smt` は無い。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Counts {
    encountered_error: bool,
    encountered_vir_error: bool,
    success: bool,
    #[serde(default)]
    verified: u64,
    #[serde(default)]
    errors: u64,
}

#[derive(Debug, Deserialize)]
struct Times {
    smt: Option<Smt>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Smt {
    #[serde(default)]
    smt_run_module_times: Vec<Module>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Module {
    #[serde(default)]
    function_breakdown: Vec<Function>,
}

/// SMT に検証条件を渡した関数。`external_body` と本体の無い宣言は載らない。
/// 再帰する `spec fn` は、停止の検査だけで `spec` として載る。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Function {
    def_path: Option<String>,
    /// 欄の名前の末尾の `:` は、実物の出力のとおり。
    #[serde(rename = "mode:")]
    mode: Option<String>,
    success: bool,
}

impl Report {
    fn proves(&self, entry_symbol: &str) -> bool {
        let modules = self
            .times_ms
            .smt
            .iter()
            .flat_map(|s| &s.smt_run_module_times);
        let mut own = modules
            .flat_map(|m| &m.function_breakdown)
            .filter(|f| f.def_path.as_deref() == Some(entry_symbol))
            .filter(|f| matches!(f.mode.as_deref(), Some("exec" | "proof")))
            .peekable();
        own.peek().is_some() && own.all(|f| f.success)
    }
}

/// 起動した実行の結果と理由。条件は順に当て、最初に合ったものが結果になる。`report` は読めなければ `None`。
fn judge(
    outcome: &ExecutionOutcome,
    report: Option<&Report>,
    job: &VerusJob,
) -> (ProofResult, String) {
    if let Some(r) = unfinished(outcome) {
        return r;
    }
    let admitted = &job.admitted;
    match detect_loophole(&admitted.source, &admitted.allowed_assumptions) {
        Some(Loophole::ProofOmitted(d)) => return (ProofResult::ProofOmitted, d),
        Some(Loophole::OracleUsed(d)) => return (ProofResult::OracleUsed, d),
        Some(Loophole::AxiomAdded(d)) => return (ProofResult::AxiomAdded, d),
        None => {}
    }
    let stderr = String::from_utf8_lossy(&outcome.stderr);
    let said = |otherwise: &str| match stderr.trim() {
        "" => otherwise.to_string(),
        text => text.chars().take(DETAIL_MAX_CHARS).collect(),
    };
    let Some(report) = report else {
        return (
            ProofResult::NoEvidence,
            said("verus の構造化出力（verification-results）を読めない"),
        );
    };
    let counts = &report.verification_results;
    if stderr.contains(CHEATING_REFUSED) {
        return (ProofResult::OracleUsed, said(""));
    }
    if counts.encountered_vir_error || (counts.encountered_error && counts.errors == 0) {
        return (
            ProofResult::UnsupportedSyntax,
            said("Verus が本文を検証の形に直せない"),
        );
    }
    if counts.errors > 0 {
        return (ProofResult::ProofFailed, said("証明できない検証条件がある"));
    }
    if outcome.exit_code != Some(0) || !counts.success {
        return (
            ProofResult::NoEvidence,
            said("verus が成功で終了しなかった"),
        );
    }
    if !report.proves(&admitted.entry_symbol) {
        let detail = format!(
            "{} を検証した記録が無い（verus! の外・external・spec fn・本体の無い宣言か、path の違い）",
            admitted.entry_symbol
        );
        return (ProofResult::TheoremMissing, detail);
    }
    (ProofResult::Proved, String::new())
}

pub struct VerusAdapter;

impl SolverAdapter for VerusAdapter {
    fn id(&self) -> &'static str {
        ADAPTER_VERUS
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Verus(job)) = &spec.job else {
            return Vec::new();
        };
        // crate の種類が無いと、`fn main` の無いファイルを rustc が拒む
        let mut args = vec!["--output-json", "--time-expanded", "--crate-type=lib"];
        if job.admitted.allowed_assumptions.is_empty() {
            args.push("--no-cheating");
        }
        let file = job.file.display().to_string();
        args.into_iter().map(String::from).chain([file]).collect()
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

    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        let Some(ToolJob::Verus(job)) = &spec.job else {
            return;
        };
        let report: Option<Report> = serde_json::from_slice(&outcome.stdout).ok();
        let (result, detail) = judge(outcome, report.as_ref(), job);
        match result {
            ProofResult::Proved => outcome.end = ended("満たす"),
            ProofResult::Timeout | ProofResult::NotFinished | ProofResult::NoEvidence => {}
            _ => outcome.end = ended("判定以外のエラー"),
        }
        outcome.proof = Some(ProofReport {
            result,
            detail,
            session: None,
            theorem: Some(job.admitted.entry_symbol.clone()),
            statement: None,
            target_digest: Some(job.admitted.target_digest.clone()),
            tool_version: Some(job.tool_version.clone()),
            receipt: report.map(|r| {
                let c = r.verification_results;
                format!("verified={}, errors={}", c.verified, c.errors)
            }),
        });
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some("Verus の検査には節の切り取り（sanity・変異）が無い。検出能力は未確認".to_string())
    }
}
