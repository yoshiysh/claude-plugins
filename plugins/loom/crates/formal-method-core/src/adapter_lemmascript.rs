//! LemmaScript（TypeScript → Lean 4 実コード直接検証）の adapter（P3 #575）。
//!
//! `/opt/lemmascript/verify.sh --check <file>` をコンテナ内で実行し、
//! 終了コード・構造化 JSON 出力・抜け道検出（`sorry`・`admit`・未宣言 `assume`・未宣言 `trusted`/`external`・未許可公理・`lean-toolchain` 版不一致・非対応 TS 構文）を組み合わせて決定的に判定する。

use crate::adapter_isabelle::{
    DETAIL_MAX_CHARS, ProofReport, ProofResult, ended, unfinished, unproved_end,
};
use crate::checks_lemmascript::{Loophole, Target, detect_loophole};
use crate::methods::ADAPTER_LEMMASCRIPT;
use crate::solver::{ExecutionOutcome, ExecutionSpec, SolverAdapter, ToolJob, fresh_work_dir};
use crate::storage::sha256_bytes;
use crate::verdict::End;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const STANDARD_LEAN_AXIOMS: [&str; 3] = ["propext", "Classical.choice", "Quot.sound"];
const SORRY_AXIOM: &str = "sorryAx";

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

/// 1 回の LemmaScript 実行の入力。
#[derive(Debug, Clone)]
pub struct LemmaScriptJob {
    pub work_dir: PathBuf,
    file: PathBuf,
    tool_version: String,
    admitted: Admitted,
}

/// 新しい作業ディレクトリに検証対象の `.ts` ファイルを配置する。
pub fn stage(
    work_dir: &Path,
    admitted: Admitted,
    tool_version: &str,
) -> Result<LemmaScriptJob, String> {
    let fail = |e: std::io::Error| format!("LemmaScript の作業ディレクトリを作れない: {e}");
    let work_dir = fresh_work_dir(work_dir).map_err(fail)?;
    let file = work_dir.join("target.ts");
    fs::write(&file, &admitted.source).map_err(fail)?;
    Ok(LemmaScriptJob {
        work_dir,
        file,
        tool_version: tool_version.to_string(),
        admitted,
    })
}

#[derive(Debug, Deserialize)]
struct LemmaScriptOutput {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    verified: u64,
    #[serde(default)]
    errors: u64,
    #[serde(default)]
    unsupported_syntax: bool,
    #[serde(default)]
    has_sorry: bool,
    #[serde(default)]
    toolchain_mismatch: bool,
    #[serde(default)]
    axioms: Vec<String>,
    #[serde(default)]
    error_message: Option<String>,
}

fn parse_output(stdout: &[u8]) -> Option<LemmaScriptOutput> {
    let text = std::str::from_utf8(stdout).ok()?.trim();
    if text.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<LemmaScriptOutput>(text) {
        return Some(parsed);
    }
    for line in text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.starts_with('{')
            && let Ok(parsed) = serde_json::from_str::<LemmaScriptOutput>(trimmed)
        {
            return Some(parsed);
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

fn judge(
    outcome: &ExecutionOutcome,
    job: &LemmaScriptJob,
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

    let Some(res) = parse_output(&outcome.stdout) else {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            format!(
                "lemmascript の構造化出力を読めない (exit={:?})",
                outcome.exit_code
            )
        } else {
            excerpt
        };
        return (ProofResult::NoEvidence, detail, false, None);
    };

    let receipt = Some(format!(
        "verified={}, errors={}, success={}, unsupported_syntax={}, has_sorry={}, axioms=[{}]",
        res.verified,
        res.errors,
        res.success,
        res.unsupported_syntax,
        res.has_sorry,
        res.axioms.join(", ")
    ));

    if res.toolchain_mismatch {
        let detail = res
            .error_message
            .unwrap_or_else(|| "Lean 4 の lean-toolchain 版が一致しない".to_string());
        return (ProofResult::InvalidTarget, detail, false, receipt);
    }

    if res.has_sorry || res.axioms.iter().any(|a| a == SORRY_AXIOM) {
        return (
            ProofResult::ProofOmitted,
            "Lean 4 検証で sorry / sorryAx が検出された".to_string(),
            false,
            receipt,
        );
    }

    let unauthorized_axioms: Vec<&str> = res
        .axioms
        .iter()
        .map(String::as_str)
        .filter(|a| {
            !STANDARD_LEAN_AXIOMS.contains(a)
                && !job.admitted.allowed_assumptions.iter().any(|ok| ok == a)
        })
        .collect();
    if !unauthorized_axioms.is_empty() {
        return (
            ProofResult::AxiomAdded,
            format!(
                "未許可の Lean 公理を使用している: {}",
                unauthorized_axioms.join(", ")
            ),
            false,
            receipt,
        );
    }

    if res.unsupported_syntax {
        let detail = res
            .error_message
            .or_else(|| {
                let s = stderr_excerpt(&outcome.stderr);
                (!s.is_empty()).then_some(s)
            })
            .unwrap_or_else(|| "LemmaScript が変換できない TypeScript 構文を含む".to_string());
        return (ProofResult::UnsupportedSyntax, detail, false, receipt);
    }

    if res.errors > 0 {
        let detail = res
            .error_message
            .or_else(|| {
                let s = stderr_excerpt(&outcome.stderr);
                (!s.is_empty()).then_some(s)
            })
            .unwrap_or_else(|| format!("{} 件の検証条件が満たされなかった", res.errors));
        return (ProofResult::ProofFailed, detail, true, receipt);
    }

    if outcome.exit_code != Some(0) || !res.success {
        let excerpt = stderr_excerpt(&outcome.stderr);
        let detail = if excerpt.is_empty() {
            format!(
                "lemmascript が成功で終了しなかった (exit={:?}, success={})",
                outcome.exit_code, res.success
            )
        } else {
            excerpt
        };
        return (ProofResult::NoEvidence, detail, false, receipt);
    }

    if res.verified == 0 {
        return (
            ProofResult::TheoremMissing,
            "検証された関数が 0 件のため証明完了とみなせない".to_string(),
            false,
            receipt,
        );
    }

    (ProofResult::Proved, String::new(), false, receipt)
}

pub struct LemmaScriptAdapter;

impl SolverAdapter for LemmaScriptAdapter {
    fn id(&self) -> &'static str {
        ADAPTER_LEMMASCRIPT
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::LemmaScript(job)) = &spec.job else {
            return Vec::new();
        };
        vec!["--check".to_string(), job.file.display().to_string()]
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
        let Some(ToolJob::LemmaScript(job)) = &spec.job else {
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

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some(
            "LemmaScript の検査には節の切り取り（sanity・変異）が無い。検出能力は未確認"
                .to_string(),
        )
    }

    fn counterexample(&self, stdout: &[u8]) -> Option<Value> {
        let res = parse_output(stdout)?;
        (res.errors > 0 && !res.unsupported_syntax && !res.has_sorry && !res.toolchain_mismatch)
            .then(|| {
                json!({
                    "kind": "lemmascript_verification_error",
                    "verified": res.verified,
                    "errors": res.errors,
                    "detail": res.error_message,
                })
            })
    }
}
