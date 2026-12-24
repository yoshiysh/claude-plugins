//! Lean 4 の adapter（#384）。対象定理を検査する行を本文の末尾に足し、`lean --json` の message で判定する。
//!
//! 成功の根拠は足した行への返答で、終了コードではない。証明の失敗は命題の反例ではないので `反例` にしない。

use crate::adapter_isabelle::{
    DETAIL_MAX_CHARS, ProofReport, ProofResult, ended, unfinished, unproved_end,
};
use crate::checks_lean::Target;
use crate::methods::ADAPTER_LEAN;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, FirstLine, PreparedTool, SolverAdapter, ToolJob, Witness,
    WitnessAssert,
};
use crate::storage::sha256_bytes;
use crate::verdict::End;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

/// 対象と同じ命題を、対象で証明する定理の名前。
const CHECKER: &str = "Loom_Check_Target";
const STANDARD_AXIOMS: [&str; 3] = ["propext", "Classical.choice", "Quot.sound"];
const SORRY_AXIOM: &str = "sorryAx";
/// `sorry` を使った宣言に Lean が付ける message の kind。
const SORRY_KIND: &str = "hasSorry";

/// 実行してよいと確かめた対象。
#[derive(Debug, Clone)]
pub struct Admitted {
    pub theorem: String,
    pub source: String,
    pub version: String,
    pub target_digest: String,
}

impl Admitted {
    pub fn new(model_id: &str, property: &Value, target: &Target) -> Self {
        let key = json!([model_id, property, target.source, target.version]).to_string();
        Self {
            theorem: target.theorem.to_string(),
            source: target.source.to_string(),
            version: target.version.to_string(),
            target_digest: sha256_bytes(key.as_bytes()),
        }
    }
}

/// 1 回の実行の入力。
#[derive(Debug, Clone)]
pub struct LeanJob {
    pub work_dir: PathBuf,
    file: PathBuf,
    /// 足した 1 行目の、ファイルの中の行番号（1 から数える）。
    tail_line: usize,
    admitted: Admitted,
}

impl LeanJob {
    fn target_line(&self) -> usize {
        self.tail_line + 1
    }

    fn statement_line(&self) -> usize {
        self.tail_line + 2
    }

    fn axioms_line(&self) -> usize {
        self.tail_line + 3
    }
}

/// 本文の末尾に、対象を検査する 4 行を足す。足した 1 行目の行番号も返す。
/// - 1 行目: 書きかけの末尾の誤りを受ける。
/// - 2 行目: 対象が証明された命題であることを kernel に確かめさせる（命題でない `def`・`unsafe` を落とす）。
/// - 3 行目: 対象そのものの命題を記録する（2 行目の定理は、開いたままの `variable` で前提が増えることがある）。
/// - 4 行目: `pp.fullNames` が無いと、自分で足した `My.propext` が標準の `propext` と同じ表示になりうる。
fn checked_source(source: &str, theorem: &str) -> (String, usize) {
    let mut text = source.to_string();
    if !text.ends_with('\n') {
        text.push('\n');
    }
    let tail_line = text.matches('\n').count() + 1;
    text.push_str(&format!(
        "section\n\
         theorem _root_.{CHECKER} : type_of% @_root_.{theorem} := @_root_.{theorem}\n\
         #check @_root_.{theorem}\n\
         set_option pp.fullNames true in #print axioms _root_.{CHECKER}\n"
    ));
    (text, tail_line)
}

/// 新しい作業ディレクトリに、検査する 1 ファイルを置く。
pub fn stage(work_dir: &Path, admitted: Admitted) -> Result<LeanJob, String> {
    let fail = |e: std::io::Error| format!("Lean の作業ディレクトリを作れない: {e}");
    if work_dir.exists() {
        fs::remove_dir_all(work_dir).map_err(fail)?;
    }
    fs::create_dir_all(work_dir).map_err(fail)?;
    let work_dir = work_dir.canonicalize().map_err(fail)?;
    let file = work_dir.join("Check.lean");
    let (text, tail_line) = checked_source(&admitted.source, &admitted.theorem);
    fs::write(&file, text).map_err(fail)?;
    Ok(LeanJob {
        work_dir,
        file,
        tail_line,
        admitted,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Severity {
    Information,
    Warning,
    Error,
}

#[derive(Debug, Deserialize)]
struct Position {
    line: usize,
}

/// `lean --json` の 1 行。
#[derive(Debug, Deserialize)]
struct Message {
    severity: Severity,
    pos: Position,
    kind: String,
    data: String,
}

/// 標準出力の全ての行を message として読む。読めない行が 1 つでもあれば `None`。
fn read_messages(stdout: &[u8]) -> Option<Vec<Message>> {
    let text = std::str::from_utf8(stdout).ok()?;
    text.lines()
        .map(|line| serde_json::from_str(line).ok())
        .collect()
}

/// その行への information の文。ちょうど 1 つのときだけ返す。
fn answer(messages: &[Message], line: usize) -> Option<&str> {
    let mut found = messages
        .iter()
        .filter(|m| m.severity == Severity::Information && m.pos.line == line);
    let first = found.next()?;
    found.next().is_none().then_some(first.data.as_str())
}

/// `#print axioms` の文の、宣言の名前と公理。並びは長いと改行で折り返される。
fn read_axioms(text: &str) -> Option<(&str, Vec<&str>)> {
    let text = text.strip_prefix('\'')?;
    if let Some(name) = text.strip_suffix("' does not depend on any axioms") {
        return Some((name, Vec::new()));
    }
    let (name, axioms) = text
        .strip_suffix(']')?
        .split_once("' depends on axioms: [")?;
    Some((name, axioms.split(',').map(str::trim).collect()))
}

/// 起動した実行の結果。条件は順に当て、最初に合ったものが結果になる。`messages` は読めなければ `None`。
fn judge(
    outcome: &ExecutionOutcome,
    messages: Option<&[Message]>,
    job: &LeanJob,
) -> (ProofResult, String) {
    if let Some(r) = unfinished(&outcome.end) {
        return r;
    }
    let no_evidence = |detail: &str| (ProofResult::NoEvidence, detail.to_string());
    let Some(messages) = messages.filter(|_| outcome.stderr.is_empty()) else {
        return no_evidence("lean の出力に、message として読めないものがある");
    };
    let (target, statement, axioms) = (job.target_line(), job.statement_line(), job.axioms_line());
    let error = |at: &dyn Fn(usize) -> bool| {
        let mut errors = messages.iter().filter(|m| m.severity == Severity::Error);
        let found = errors.find(|m| at(m.pos.line))?;
        Some(found.data.chars().take(DETAIL_MAX_CHARS).collect())
    };
    if let Some(e) = error(&|line| !(target..=axioms).contains(&line)) {
        return (ProofResult::ProofFailed, e);
    }
    if let Some(e) = error(&|line| line == axioms) {
        return (ProofResult::TheoremMissing, e);
    }
    if let Some(e) = error(&|_| true) {
        return (ProofResult::InvalidTarget, e);
    }
    let used = answer(messages, axioms).and_then(read_axioms);
    let uses_sorry = used
        .as_ref()
        .is_some_and(|(_, names)| names.contains(&SORRY_AXIOM));
    if uses_sorry || messages.iter().any(|m| m.kind == SORRY_KIND) {
        return (ProofResult::ProofOmitted, "sorry を使っている".to_string());
    }
    if outcome.exit_code != Some(0) {
        return no_evidence(&format!("lean の終了コード {:?}", outcome.exit_code));
    }
    let (Some(_), Some((name, names))) = (answer(messages, statement), used) else {
        return no_evidence("足した行への返答が、命題と公理の 1 つずつでない");
    };
    if name != CHECKER {
        let detail = format!("検査用の定理が {name} になり、対象を確かめられない");
        return (ProofResult::InvalidTarget, detail);
    }
    let added: Vec<&str> = names
        .into_iter()
        .filter(|n| !STANDARD_AXIOMS.contains(n))
        .collect();
    if !added.is_empty() {
        return (ProofResult::AxiomAdded, added.join(", "));
    }
    (ProofResult::Proved, String::new())
}

pub struct LeanAdapter;

impl SolverAdapter for LeanAdapter {
    fn id(&self) -> &'static str {
        ADAPTER_LEAN
    }

    fn prepare(&self, _executable_override: Option<&Path>) -> Result<PreparedTool, String> {
        crate::tools::prepare(ADAPTER_LEAN)
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Lean(job)) = &spec.job else {
            return Vec::new();
        };
        vec!["--json".to_string(), job.file.display().to_string()]
    }

    fn answer_result(
        &self,
        _answer: &str,
        _expected: &str,
    ) -> (&'static str, Option<&'static str>) {
        ("判定できない", None)
    }

    fn first_answer_line(&self, _stdout: &[u8]) -> Option<FirstLine> {
        None
    }

    fn decode_end(
        &self,
        _stdout: &[u8],
        exit_code: Option<i32>,
        _with_model: bool,
        _expected: &str,
    ) -> End {
        unproved_end(exit_code)
    }

    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        let Some(ToolJob::Lean(job)) = &spec.job else {
            return;
        };
        let messages = read_messages(&outcome.stdout);
        let (result, detail) = judge(outcome, messages.as_deref(), job);
        match result {
            ProofResult::Proved => outcome.end = ended("満たす"),
            ProofResult::Timeout | ProofResult::NotFinished | ProofResult::NoEvidence => {}
            _ => outcome.end = ended("判定以外のエラー"),
        }
        let said = |line: usize| answer(messages.as_deref()?, line).map(String::from);
        outcome.proof = Some(ProofReport {
            result,
            detail,
            session: None,
            theorem: Some(job.admitted.theorem.clone()),
            statement: said(job.statement_line()),
            target_digest: Some(job.admitted.target_digest.clone()),
            tool_version: Some(job.admitted.version.clone()),
            receipt: said(job.axioms_line()),
        });
    }

    fn split_answer(&self, _stdout_text: &str) -> Option<(String, String)> {
        None
    }

    fn read_witness(&self, _model_text: &str, _query_text: &str) -> Result<Witness, String> {
        Err("Lean の証明の失敗は反例でない".to_string())
    }

    fn replay_query(&self, _query_text: &str, _asserts: &[WitnessAssert]) -> Option<String> {
        None
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some("Lean の検査には節の切り取り（sanity・変異）が無い。検出能力は未確認".to_string())
    }
}
