//! LemmaScript（TypeScript → Lean 4 実コード直接検証）の adapter（P3 #575）。
//!
//! 証明ファイルは、elaborate の中で任意の処理を実行でき、olean も標準出力も偽造できる。そこで、証明を olean にする起動と、
//! その olean を検査する起動を、コンテナと作業ディレクトリごと分ける（続けて流すのは `lemmascript_run`）。
//! `成功` は検査の返答だけから決め、elaborate の返答は失敗の理由にだけ使う。
//! 証明の失敗は、手掛かりが足りないだけの正しい性質でも起きるので `反例` にしない。

use crate::adapter_isabelle::{ProofReport, ProofResult, ended, unfinished, unproved_end};
use crate::checks_lemmascript::Target;
use crate::methods::ADAPTER_LEMMASCRIPT;
use crate::solver::{ExecutionOutcome, ExecutionSpec, SolverAdapter, ToolJob, fresh_work_dir};
use crate::storage::sha256_bytes;
use crate::verdict::End;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const STANDARD_LEAN_AXIOMS: [&str; 3] = ["propext", "Classical.choice", "Quot.sound"];
const SORRY_AXIOM: &str = "sorryAx";
/// 記録に残す説明の長さ。`verify.sh` が付ける書き換え方の案内の後ろに、Lean の説明も残る長さにする。
const SAID_MAX_CHARS: usize = 1000;
/// 検査に渡す証明の olean の大きさの上限。
const OLEAN_MAX_BYTES: u64 = 64 * 1024 * 1024;

/// 実行してよいと確かめた対象。
#[derive(Debug, Clone)]
pub struct Admitted {
    entry_symbol: String,
    stem: String,
    file_name: String,
    source: String,
    proof: String,
    target_digest: String,
}

impl Admitted {
    pub fn new(model_id: &str, property: &Value, target: &Target) -> Self {
        let key = json!([
            model_id,
            property,
            target.file_name,
            target.source,
            target.proof
        ])
        .to_string();
        Self {
            entry_symbol: target.entry_symbol.to_string(),
            stem: target.stem.to_string(),
            file_name: target.file_name.to_string(),
            source: target.source.to_string(),
            proof: target.proof.to_string(),
            target_digest: sha256_bytes(key.as_bytes()),
        }
    }

    pub fn target_digest(&self) -> &str {
        &self.target_digest
    }

    fn olean(&self) -> String {
        format!("{}.proof.olean", self.stem)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Elaborate,
    Check,
}

/// 1 回の起動の入力。
#[derive(Debug, Clone)]
pub struct LemmaScriptJob {
    /// この起動だけに見せる場所。もう一方の起動の場所とは親だけを共有する。
    pub work_dir: PathBuf,
    step: Step,
    tool_version: String,
    admitted: Admitted,
}

fn unwritable(e: std::io::Error) -> String {
    format!("LemmaScript の作業ディレクトリを作れない: {e}")
}

/// `dir` の下に、証明を olean にする起動の場所を作り、`.ts` と証明ファイルを置く。
pub fn stage(dir: &Path, admitted: Admitted, tool_version: &str) -> Result<LemmaScriptJob, String> {
    let dir = fresh_work_dir(dir).map_err(unwritable)?;
    let work_dir = fresh_work_dir(&dir.join("elaborate")).map_err(unwritable)?;
    fs::write(work_dir.join(&admitted.file_name), &admitted.source).map_err(unwritable)?;
    let proof = format!("{}.proof.lean", admitted.stem);
    fs::write(work_dir.join(proof), &admitted.proof).map_err(unwritable)?;
    Ok(LemmaScriptJob {
        work_dir,
        step: Step::Elaborate,
        tool_version: tool_version.to_string(),
        admitted,
    })
}

impl LemmaScriptJob {
    /// 証明の側が作った olean の中身。通常ファイルでないか、上限より大きければ、その理由。
    pub(crate) fn read_olean(&self) -> Result<Vec<u8>, String> {
        let name = self.admitted.olean();
        let path = self.work_dir.join(&name);
        let unread = |e: std::io::Error| format!("証明の {name} を読めない: {e}");
        // symlink を辿らず、FIFO を開いて待たないよう、開く前に種類を見る
        let meta = fs::symlink_metadata(&path).map_err(unread)?;
        if !meta.is_file() {
            return Err(format!("証明の {name} が通常ファイルでない"));
        }
        let mut olean = Vec::new();
        fs::File::open(&path)
            .and_then(|f| f.take(OLEAN_MAX_BYTES + 1).read_to_end(&mut olean))
            .map_err(unread)?;
        if olean.len() as u64 > OLEAN_MAX_BYTES {
            return Err(format!(
                "証明の {name} が上限の {OLEAN_MAX_BYTES} bytes より大きい"
            ));
        }
        Ok(olean)
    }

    /// 検査する起動の場所を新しく作る。証明の側から渡すのは `olean` だけで、`.ts` は承認した本文を置き直す。
    pub(crate) fn stage_check(&self, olean: &[u8]) -> Result<Self, String> {
        let work_dir =
            fresh_work_dir(&self.work_dir.with_file_name("check")).map_err(unwritable)?;
        let admitted = &self.admitted;
        fs::write(work_dir.join(&admitted.file_name), &admitted.source).map_err(unwritable)?;
        fs::write(work_dir.join(admitted.olean()), olean).map_err(unwritable)?;
        Ok(Self {
            work_dir,
            step: Step::Check,
            ..self.clone()
        })
    }

    pub(crate) fn report(&self, judged: Judged) -> ProofReport {
        ProofReport {
            result: judged.result,
            detail: judged.detail,
            session: None,
            theorem: Some(self.admitted.entry_symbol.clone()),
            statement: judged.theorem.as_ref().map(|t| t.statement.clone()),
            target_digest: Some(self.admitted.target_digest.clone()),
            tool_version: Some(self.tool_version.clone()),
            receipt: judged
                .theorem
                .map(|t| format!("theorem={}, axioms=[{}]", t.name, t.axioms.join(", "))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Elaboration {
    Ok,
    UnsupportedSyntax,
    ProofFailed,
}

/// `verify.sh --elaborate` の標準出力（JSON 1 つ）。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ElaborateReport {
    result: Elaboration,
    /// `deserialize_with` は、欄が欠けた出力を拒むため。
    #[serde(deserialize_with = "Option::deserialize")]
    detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CheckResult {
    /// 命題が契約と一致し、kernel が証明を受けた。公理の合否は含まない。
    Checked,
    UnsupportedSyntax,
    InvalidTarget,
    TheoremMissing,
    StatementMismatch,
    ProofFailed,
    NoEvidence,
}

/// `verify.sh --check` の標準出力（JSON 1 つ）。
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckReport {
    result: CheckResult,
    #[serde(deserialize_with = "Option::deserialize")]
    detail: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    theorem: Option<Theorem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Theorem {
    name: String,
    statement: String,
    axioms: Vec<String>,
}

/// 1 回の起動から決めた結果。
pub(crate) struct Judged {
    result: ProofResult,
    detail: String,
    theorem: Option<Theorem>,
}

impl Judged {
    pub(crate) fn new(result: ProofResult, detail: impl Into<String>) -> Self {
        Self {
            result,
            detail: detail.into(),
            theorem: None,
        }
    }

    pub(crate) fn unfinished(outcome: &ExecutionOutcome) -> Option<Self> {
        unfinished(outcome).map(|(result, detail)| Self::new(result, detail))
    }
}

/// 道具の説明、標準エラー、`otherwise` のうち、最初の空でないもの。
fn said(detail: Option<&str>, outcome: &ExecutionOutcome, otherwise: &str) -> String {
    let stderr = String::from_utf8_lossy(&outcome.stderr);
    let found = [detail.unwrap_or_default().trim(), stderr.trim()]
        .into_iter()
        .find(|text| !text.is_empty());
    let text = found.unwrap_or(otherwise);
    text.chars().take(SAID_MAX_CHARS).collect()
}

/// 終わった起動の返答。読めないか、終了コードが `succeeded` の見立てと合わなければ `Err`。
fn read_report<T: DeserializeOwned>(
    outcome: &ExecutionOutcome,
    succeeded: impl Fn(&T) -> bool,
) -> Result<T, Judged> {
    if let Some(judged) = Judged::unfinished(outcome) {
        return Err(judged);
    }
    let no_evidence = |why: &str| Judged::new(ProofResult::NoEvidence, said(None, outcome, why));
    let report: T = serde_json::from_slice(&outcome.stdout)
        .map_err(|_| no_evidence("lemmascript の構造化出力を読めない"))?;
    let expected = if succeeded(&report) { 0 } else { 1 };
    if outcome.exit_code != Some(expected) {
        return Err(no_evidence("lemmascript の終了コードが返答と合わない"));
    }
    Ok(report)
}

/// 証明を olean にした起動が、検査へ進めるか。進めないときだけ、結果が決まる。
pub(crate) fn judge_elaborate(outcome: &ExecutionOutcome) -> Result<(), Judged> {
    let report: ElaborateReport =
        read_report(outcome, |r: &ElaborateReport| r.result == Elaboration::Ok)?;
    let (result, otherwise) = match report.result {
        Elaboration::Ok => return Ok(()),
        Elaboration::UnsupportedSyntax => (
            ProofResult::UnsupportedSyntax,
            "LemmaScript が本文を Lean に直せない",
        ),
        Elaboration::ProofFailed => (ProofResult::ProofFailed, "証明できない定理がある"),
    };
    let detail = said(report.detail.as_deref(), outcome, otherwise);
    Err(Judged::new(result, detail))
}

/// 検査した起動の結果。条件は順に当て、最初に合ったものが結果になる。
fn judge_check(outcome: &ExecutionOutcome, entry_symbol: &str) -> Judged {
    let report = match read_report(outcome, |r: &CheckReport| r.result == CheckResult::Checked) {
        Ok(report) => report,
        Err(judged) => return judged,
    };
    let refused = match report.result {
        CheckResult::Checked => None,
        CheckResult::UnsupportedSyntax => Some((
            ProofResult::UnsupportedSyntax,
            "LemmaScript が本文を Lean に直せない",
        )),
        CheckResult::InvalidTarget => Some((ProofResult::InvalidTarget, "対象の契約が無い")),
        CheckResult::TheoremMissing => Some((ProofResult::TheoremMissing, "対象の定理が無い")),
        CheckResult::StatementMismatch => Some((
            ProofResult::StatementMismatch,
            "定理の命題が対象の契約と違う",
        )),
        CheckResult::ProofFailed => Some((ProofResult::ProofFailed, "kernel が証明を受けない")),
        CheckResult::NoEvidence => Some((ProofResult::NoEvidence, "証明を検査できない")),
    };
    if let Some((result, otherwise)) = refused {
        return Judged {
            theorem: report.theorem,
            ..Judged::new(result, said(report.detail.as_deref(), outcome, otherwise))
        };
    }
    let wanted = format!("{entry_symbol}.spec");
    let Some(theorem) = report.theorem.filter(|t| t.name == wanted) else {
        let detail = format!("{wanted} を検査した記録が無い");
        return Judged::new(ProofResult::NoEvidence, detail);
    };
    let added: Vec<&str> = theorem
        .axioms
        .iter()
        .map(String::as_str)
        .filter(|a| !STANDARD_LEAN_AXIOMS.contains(a))
        .collect();
    let (result, detail) = if added.contains(&SORRY_AXIOM) {
        (ProofResult::ProofOmitted, "sorry を使っている".to_string())
    } else if !added.is_empty() {
        (ProofResult::AxiomAdded, added.join(", "))
    } else {
        (ProofResult::Proved, String::new())
    };
    Judged {
        theorem: Some(theorem),
        ..Judged::new(result, detail)
    }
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
        let file = job.work_dir.join(&job.admitted.file_name);
        let file = file.display().to_string();
        match job.step {
            Step::Elaborate => vec!["--elaborate".to_string(), file],
            Step::Check => vec![
                "--check".to_string(),
                file,
                job.admitted.entry_symbol.clone(),
            ],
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

    /// `満たす` にするのは、検査した起動の返答だけ。
    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        let Some(ToolJob::LemmaScript(job)) = &spec.job else {
            return;
        };
        let judged = match job.step {
            Step::Elaborate => judge_elaborate(outcome).err().unwrap_or_else(|| {
                Judged::new(ProofResult::NoEvidence, "証明をまだ検査していない")
            }),
            Step::Check => judge_check(outcome, &job.admitted.entry_symbol),
        };
        match judged.result {
            ProofResult::Proved => outcome.end = ended("満たす"),
            ProofResult::Timeout | ProofResult::NotFinished | ProofResult::NoEvidence => {}
            _ => outcome.end = ended("判定以外のエラー"),
        }
        outcome.proof = Some(job.report(judged));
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
