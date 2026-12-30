//! LemmaScript（TypeScript → Lean 4 実コード直接検証）の adapter（P3 #575）。
//!
//! 1 つの `.ts` を image の `verify.sh` に検査させ、終了コード・JSON の出力・抜け道の検出（`checks_lemmascript`）から判定する。
//! 証明の失敗は、手掛かりが足りないだけの正しい性質でも起きるので `反例` にしない。
//! 成功には、対象の関数の定理の名前と、それが依存する公理の返答を求める。今の `verify.sh` はそれを出さないので、`成功` にならない。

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

/// `verify.sh --check` の標準出力（JSON 1 つ）。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    errors: u64,
    unsupported_syntax: bool,
    /// 生成された Lean が import するライブラリが image に無く、Lean を起動していない。
    missing_library: bool,
    has_sorry: bool,
    error_message: Option<String>,
    /// 証明された対象の定理。調べていなければ無い。
    theorem: Option<Theorem>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Theorem {
    name: String,
    axioms: Vec<String>,
}

/// 起動した実行の結果と理由。条件は順に当て、最初に合ったものが結果になる。`report` は読めなければ `None`。
fn judge(
    outcome: &ExecutionOutcome,
    report: Option<&Report>,
    job: &LemmaScriptJob,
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
    let said = |otherwise: &str| {
        let message = report.and_then(|r| r.error_message.as_deref());
        [message.unwrap_or_default().trim(), stderr.trim(), otherwise]
            .into_iter()
            .find(|text| !text.is_empty())
            .map(|text| text.chars().take(DETAIL_MAX_CHARS).collect())
            .unwrap_or_default()
    };
    let Some(report) = report else {
        return (
            ProofResult::NoEvidence,
            said("lemmascript の構造化出力を読めない"),
        );
    };
    if report.missing_library {
        let detail = "証明に要る Lean のライブラリ（LemmaScript）が image に無く、Lean を起動していない。流し直しても変わらない";
        return (ProofResult::LibraryMissing, detail.to_string());
    }
    if report.unsupported_syntax {
        return (
            ProofResult::UnsupportedSyntax,
            said("LemmaScript が本文を Lean に直せない"),
        );
    }
    let axioms = report.theorem.iter().flat_map(|t| &t.axioms);
    if report.has_sorry || axioms.clone().any(|a| a == SORRY_AXIOM) {
        return (ProofResult::ProofOmitted, "sorry を使っている".to_string());
    }
    if report.errors > 0 {
        return (ProofResult::ProofFailed, said("証明できない定理がある"));
    }
    if outcome.exit_code != Some(0) {
        return (
            ProofResult::NoEvidence,
            said("lemmascript が成功で終了しなかった"),
        );
    }
    if report.theorem.as_ref().map(|t| &t.name) != Some(&admitted.entry_symbol) {
        let detail = format!("{} を証明した記録が無い", admitted.entry_symbol);
        return (ProofResult::TheoremMissing, detail);
    }
    let added: Vec<&str> = axioms
        .map(String::as_str)
        .filter(|a| {
            !STANDARD_LEAN_AXIOMS.contains(a)
                && !admitted.allowed_assumptions.iter().any(|ok| ok == a)
        })
        .collect();
    if !added.is_empty() {
        return (ProofResult::AxiomAdded, added.join(", "));
    }
    (ProofResult::Proved, String::new())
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
        vec![
            "--check".to_string(),
            job.file.display().to_string(),
            job.admitted.entry_symbol.clone(),
        ]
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
            receipt: report
                .and_then(|r| r.theorem)
                .map(|t| format!("theorem={}, axioms=[{}]", t.name, t.axioms.join(", "))),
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
}
