//! Verus（Rust 実コード直接検証）の adapter（P2 #574）。
//!
//! `verus --output-json <file>` をコンテナ内で実行し、終了コード・構造化 JSON 出力・
//! 抜け道検出（`admit()` / 未宣言 `assume(...)` / 未宣言 `#[verifier::external_body]` / 未宣言 `axiom`）を組み合わせて決定的に判定する。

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

#[derive(Debug, Deserialize)]
struct VerusOutput {
    #[serde(rename = "verification-results")]
    verification_results: Option<VerificationResults>,
}

#[derive(Debug, Deserialize)]
struct VerificationResults {
    #[serde(rename = "encountered-vir-error", default)]
    encountered_vir_error: bool,
    #[serde(default)]
    success: bool,
    #[serde(default)]
    verified: u64,
    #[serde(default)]
    errors: u64,
}

fn parse_verus_json(stdout: &[u8]) -> Option<VerificationResults> {
    let text = std::str::from_utf8(stdout).ok()?.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<VerusOutput>(text)
        && let Some(vr) = parsed.verification_results
    {
        return Some(vr);
    }
    // 複数行出力の場合は末尾側から JSON オブジェクトを探す
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.starts_with('{')
            && let Ok(parsed) = serde_json::from_str::<VerusOutput>(trimmed)
            && let Some(vr) = parsed.verification_results
        {
            return Some(vr);
        }
    }
    None
}

fn stderr_excerpt(stderr: &[u8]) -> String {
    String::from_utf8_lossy(stderr)
        .trim()
        .chars()
        .take(DETAIL_MAX_CHARS)
        .collect()
}

/// 実行結果・構造化出力・抜け道検出から最終判定を決める。
/// 返り値: `(ProofResult, detail, is_counterexample, receipt)`。
fn judge(
    outcome: &ExecutionOutcome,
    job: &VerusJob,
) -> (ProofResult, String, bool, Option<String>) {
    if let Some((r, d)) = unfinished(outcome) {
        return (r, d, false, None);
    }
    if let Some(loophole) = detect_loophole(&job.admitted.source, &job.admitted.allowed_assumptions)
    {
        return match loophole {
            Loophole::ProofOmitted(d) => (ProofResult::ProofOmitted, d, false, None),
            Loophole::OracleUsed(d) => (ProofResult::OracleUsed, d, false, None),
            Loophole::AxiomAdded(d) => (ProofResult::AxiomAdded, d, false, None),
        };
    }

    let Some(vr) = parse_verus_json(&outcome.stdout) else {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            format!(
                "verus の構造化出力（verification-results）を読めない (exit={:?})",
                outcome.exit_code
            )
        } else {
            excerpt
        };
        return (ProofResult::NoEvidence, detail, false, None);
    };

    let receipt = Some(format!(
        "verified={}, errors={}, success={}, vir_error={}",
        vr.verified, vr.errors, vr.success, vr.encountered_vir_error
    ));

    if vr.encountered_vir_error {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            "Verus の VIR 変換エラー（非対応構文またはコンパイルエラー）".to_string()
        } else {
            excerpt
        };
        return (ProofResult::UnsupportedSyntax, detail, false, receipt);
    }

    if vr.errors > 0 {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            format!("{} 件の検証条件が満たされなかった", vr.errors)
        } else {
            excerpt
        };
        return (ProofResult::ProofFailed, detail, true, receipt);
    }

    if outcome.exit_code != Some(0) || !vr.success {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            format!(
                "verus が成功で終了しなかった (exit={:?}, success={})",
                outcome.exit_code, vr.success
            )
        } else {
            excerpt
        };
        return (ProofResult::NoEvidence, detail, false, receipt);
    }

    if vr.verified == 0 {
        return (
            ProofResult::TheoremMissing,
            "検証された関数が 0 件のため証明完了とみなせない".to_string(),
            false,
            receipt,
        );
    }

    (ProofResult::Proved, String::new(), false, receipt)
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
        vec!["--output-json".to_string(), job.file.display().to_string()]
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
        let (result, detail, is_counterexample, receipt) = judge(outcome, job);
        match result {
            ProofResult::Proved => outcome.end = ended("満たす"),
            ProofResult::ProofFailed if is_counterexample => {
                outcome.end = ended("反する");
            }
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
            receipt,
        });
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    fn counterexample(&self, stdout: &[u8]) -> Option<Value> {
        let vr = parse_verus_json(stdout)?;
        (vr.errors > 0 && !vr.encountered_vir_error).then(|| {
            json!({
                "kind": "verus_verification_error",
                "verified": vr.verified,
                "errors": vr.errors,
            })
        })
    }
}
