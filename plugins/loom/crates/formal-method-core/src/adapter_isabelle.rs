//! Isabelle/HOL の adapter（#432）。許可した入力だけを書き直して隔離した場所で build し、
//! 対象定理・命題・oracle・公理を、adapter が生成した検査 theory で確かめる。
//!
//! 成功の根拠は検査 theory が書く結果ファイルで、終了コードではない。`isabelle build` は検査をせずに 0 で
//! 終わることがある（ビルド済みの記録など）ので、終了コード 0・今回の実行の番号・今回の入力の指紋・
//! `status=proved` が揃ったときだけ成功にする。証明の失敗は命題の反例ではないので `反例` にしない。
//!
//! 検査 theory の ML へ渡す文字列は、文字コードの列か 16 進だけで埋め込む。入力の字句は ML の本文に入らない。

use crate::checks_isabelle::{HOL_THEORIES, ROOT, Subject, check_references};
use crate::isabelle_source::{rewrite_target, theory_name};
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, FirstLine, PreparedTool, SolverAdapter, ToolJob, Witness,
    WitnessAssert,
};
use crate::storage::sha256_bytes;
use crate::types::IsabelleTarget;
use crate::verdict::End;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ISABELLE_ID: &str = "isabelle";
/// 検査 theory の名前。入力の theory には使わせない。
pub(crate) const CHECKER: &str = "Loom_Check_Target";
const RECEIPT_HEAD: &str = "loom-isabelle-receipt 1";
/// `quick_and_dirty=false` の build が `sorry` を拒んだときの誤り。
const SORRY_REFUSED: &str = "Cheating requires interactive or quick_and_dirty mode!";
pub(crate) const DETAIL_MAX_CHARS: usize = 300;

/// `$defs/ProofResult`。検査の判定（6 値）では区別できない理由を分ける。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProofResult {
    Proved,
    TheoremMissing,
    StatementMismatch,
    ProofOmitted,
    OracleUsed,
    AxiomAdded,
    StaleInput,
    StaleResult,
    InvalidTarget,
    UnsupportedSyntax,
    ProofFailed,
    /// 前提が決して成り立たず、何も示していない義務・補題（z3 だけ）。
    VacuousPremise,
    NoEvidence,
    Timeout,
    NotFinished,
}

/// 成功しなかった証明の検査や、成り立たない確認を直す段（`$defs/StateSpace`）と、流し直す手順。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct ReturnTo {
    pub stage: &'static str,
    pub rerun: &'static str,
}

const RAISE_REQUEST_LIMIT: ReturnTo = ReturnTo {
    stage: "request",
    rerun: "依頼の time_limit_seconds を大きくして依頼し直す",
};
const FIX_MODEL: ReturnTo = ReturnTo {
    stage: "model",
    rerun: "fm-model で証明の本文・対象定理・入力版（ポテンシャルの候補の検査では候補・遷移・初期条件、補題の検査では query と clauses）を直して確定し、status で再開する段を確かめてから流し直す",
};
const FIX_PLAN: ReturnTo = ReturnTo {
    stage: "plan",
    rerun: "fm-plan で tool_time_limit_seconds を見直して計画を確定し、run-checks を流し直す",
};
const RERUN_CHECKS: ReturnTo = ReturnTo {
    stage: "checks",
    rerun: "検証器（Isabelle・Lean は image と実行環境、z3 は導入）と作業場所を確かめ、run-checks を force: true で流し直す",
};

impl ProofResult {
    /// 直す段。証明の失敗は命題が偽であることを示さないので、どの理由も対象の欠陥（反例）へは送らない。
    /// 対象の本文が原因になりうる理由はモデル、時間の上限は上限を決めた側（依頼元なら依頼、他は計画）、今回の実行の根拠が無いものは実行へ戻す。
    /// 検証器が決められないと答えたものは、流し直しても変わらないのでモデルへ戻す。
    /// 反例のある失敗は対象が性質を満たさないこともあり、原因は fm-diagnose が決めるので段を付けない。
    pub fn return_to(self, end: &End) -> Option<ReturnTo> {
        use ProofResult::*;
        match self {
            Proved => None,
            ProofFailed if end.tool_result == "反する" => None,
            NoEvidence if end.tool_result == "判定できない" && end.time_limit_hit.is_none() => {
                Some(FIX_MODEL)
            }
            TheoremMissing | StatementMismatch | ProofOmitted | OracleUsed | AxiomAdded
            | StaleInput | InvalidTarget | UnsupportedSyntax | ProofFailed | VacuousPremise => {
                Some(FIX_MODEL)
            }
            Timeout if end.time_limit_hit.as_deref() == Some("依頼元") => {
                Some(RAISE_REQUEST_LIMIT)
            }
            Timeout => Some(FIX_PLAN),
            StaleResult | NoEvidence | NotFinished => Some(RERUN_CHECKS),
        }
    }
}

/// Isabelle を起こす前に拒んだ理由。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejection {
    pub result: ProofResult,
    pub detail: String,
}

impl Rejection {
    pub fn new(result: ProofResult, detail: impl Into<String>) -> Self {
        Self {
            result,
            detail: detail.into(),
        }
    }
}

/// `$defs/ProofReport`。証明する検査（Isabelle・Lean、ポテンシャルの候補と補題の z3）の記録に残す、対象と結果の対応。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProofReport {
    pub result: ProofResult,
    pub detail: String,
    pub session: Option<String>,
    pub theorem: Option<String>,
    pub statement: Option<String>,
    /// 対象と全ての入力の指紋。検証器を起こしていなければ無い。
    pub target_digest: Option<String>,
    pub tool_version: Option<String>,
    /// 検証器が返した根拠の文（Isabelle は検査 theory の結果ファイル、Lean は公理の文）。
    pub receipt: Option<String>,
}

impl ProofReport {
    pub fn rejected(r: &Rejection) -> Self {
        Self {
            result: r.result,
            detail: r.detail.clone(),
            session: None,
            theorem: None,
            statement: None,
            target_digest: None,
            tool_version: None,
            receipt: None,
        }
    }
}

/// `out/models` の性質が持つ対象。
#[derive(Debug, Clone)]
pub struct ModelTarget {
    pub model_id: String,
    pub query_ref: Option<String>,
    pub target: Value,
}

/// 実行してよいと確かめた対象。`theories` は書き直した本文。
#[derive(Debug, Clone)]
pub struct Admitted {
    pub session: String,
    /// 対象定理のある theory。
    pub theory: String,
    pub theorem: String,
    pub statement: String,
    pub theories: BTreeMap<String, String>,
    pub target_digest: String,
}

/// 1 回の実行の場所と、結果ファイルを今回のものと確かめる値。
#[derive(Debug, Clone)]
pub struct IsabelleJob {
    pub work_dir: PathBuf,
    pub nonce: String,
    pub tool_version: String,
    pub admitted: Admitted,
}

impl IsabelleJob {
    fn session_dir(&self) -> PathBuf {
        self.work_dir.join("session")
    }

    fn home(&self) -> PathBuf {
        self.work_dir.join("home")
    }

    fn receipt(&self) -> PathBuf {
        self.work_dir.join("receipt.txt")
    }
}

/// 参照の照合（`checks_isabelle`）の欠陥を理由へ写す。複数あれば、版の違い、ROOT の形、他の欠陥の順に先のものを返す。
fn rejection_of(defects: &[Value]) -> Option<Rejection> {
    let result = |d: &Value| {
        let key = d["key"].as_str().unwrap_or("");
        let head = key.split(':').next().unwrap_or("");
        match head {
            "isabelle-digest" => (0, ProofResult::StaleInput),
            // ROOT の欠落は kind が reference
            "isabelle-root" if d["kind"] == "syntax" => (1, ProofResult::UnsupportedSyntax),
            "isabelle-theorem" => (3, ProofResult::TheoremMissing),
            "isabelle-statement" => (4, ProofResult::StatementMismatch),
            _ => (2, ProofResult::InvalidTarget),
        }
    };
    let first = defects.iter().min_by_key(|d| result(d).0)?;
    Some(Rejection::new(
        result(first).1,
        first["text"].as_str().unwrap_or(""),
    ))
}

/// 検査の入力がモデルの対象と一致し、許可した文法だけで書かれていることを確かめる。
/// `files` は検査の `input_refs` を読んだ本文。照合は確定後の変更を見つけるため、実行のたびにやり直す。
pub fn admit(
    label: &str,
    model: &ModelTarget,
    files: &BTreeMap<String, String>,
) -> Result<Admitted, Rejection> {
    let invalid = |detail: String| Rejection::new(ProofResult::InvalidTarget, detail);
    let mut defects = Vec::new();
    let subject = Subject {
        label,
        element: None,
        model_id: &model.model_id,
        query_ref: model.query_ref.as_deref(),
        target: Some(&model.target),
    };
    let target = check_references(&subject, files, &mut defects);
    if let Some(r) = rejection_of(&defects) {
        return Err(r);
    }
    let target: IsabelleTarget =
        target.ok_or_else(|| invalid(format!("{label} の対象を読めない")))?;
    if files.len() != target.files.len() {
        return Err(invalid(format!(
            "{label} の input_refs がモデルの isabelle.files と一致しない"
        )));
    }
    let (statement, theories) = rewrite_target(&target, files)?;
    let theory = model
        .query_ref
        .as_deref()
        .and_then(theory_name)
        .ok_or_else(|| invalid(format!("{label} の query_ref が .thy でない")))?;
    Ok(Admitted {
        target_digest: sha256_bytes(
            json!([model.model_id, model.query_ref, model.target])
                .to_string()
                .as_bytes(),
        ),
        session: target.session,
        theory: theory.to_string(),
        theorem: target.theorem,
        statement,
        theories,
    })
}

/// 文字列を ML の式にする。中身は数字と `,` だけになる。
fn ml_text(s: &str) -> String {
    let codes: Vec<String> = s.bytes().map(|b| b.to_string()).collect();
    format!("(text [{}])", codes.join(","))
}

/// 対象の祖先にある HOL の theory に無い公理のうち、次の 3 つ以外を追加の公理とする。名前の形は根拠にしない。
/// - 定義: `Defs` が定義として記録した公理。
/// - typedef（datatype も使う）: HOL の `Typedef` の登録が、その型・Rep・Abs の公理として挙げる公理。
///   登録は、代表の集合が空でない証明の後にだけ作られる。
/// - 登録された型の arity: 型宣言が作る「引数が HOL の基底の sort なら、その型も同じ sort」という命題そのもの。
///
/// 型引数の sort の制約と、typedef の集合が空でない条件は前提として付くので、形は結論で見る。
/// HOL の祖先は短い名前で引くが、入力の theory には HOL の名前を使わせない（`rewrite_target`）ので、取り違えない。
/// Main は ML の `Typedef` のためだけに import する。statement・定理・公理は対象の theory で読むので、
/// Main を import しない theory でも読みは変わらない。
fn checker_theory(job: &IsabelleJob) -> String {
    let a = &job.admitted;
    format!(
        r#"theory {CHECKER}
  imports Main "{theory}"
begin

ML \<open>
val _ =
  let
    val text = String.implode o map Char.chr;
    val nonce = "{nonce}";
    val target = "{target}";
    val thy = Context.get_theory {{long = true}} \<^theory> {long_theory};
    val ctxt = Proof_Context.init_global thy;

    val known =
      {HOL_THEORIES:?}
      |> map_filter (try (Context.get_theory {{long = false}} thy))
      |> maps (map #1 o Theory.all_axioms_of)
      |> Symtab.make_set;
    val defined =
      Theory.defs_of thy
      |> Defs.all_specifications_of
      |> maps #2
      |> map_filter #def
      |> Symtab.make_set;
    fun is_typedef name prop =
      (case Logic.strip_imp_concl prop of
        Const ("HOL.Trueprop", _) $ (Const ("Typedef.type_definition", _) $
            Const (rep, Type ("fun", [Type (t, _), _])) $ Const (abs, _) $ _) =>
          Typedef.get_info_global thy t |> exists (fn ((info, _): Typedef.info) =>
            #axiom_name info = name andalso #Rep_name info = rep andalso #Abs_name info = abs)
      | _ => false);
    fun is_typedef_arity prop =
      (case try Logic.dest_of_class (Logic.strip_imp_concl prop) of
        SOME (Type (t, args), c) =>
          Object_Logic.get_base_sort ctxt = SOME [c] andalso
          not (null (Typedef.get_info_global thy t)) andalso
          Defs.plain_args args andalso
          eq_set (op aconv)
            (Logic.strip_imp_prems prop, map (fn arg => Logic.mk_of_class (arg, c)) args)
      | _ => false);
    val added_axioms =
      Theory.all_axioms_of thy
      |> filter_out (fn (name, prop) =>
          Symtab.defined known name orelse Symtab.defined defined name orelse
          is_typedef name prop orelse is_typedef_arity prop)
      |> map #1;

    fun same_prop th =
      (case try (Syntax.read_prop ctxt) {statement} of
        NONE => false
      | SOME prop =>
          null (Thm.hyps_of th) andalso
          Pattern.equiv thy (Logic.varify_global prop, Thm.prop_of th));

    val (status, detail) =
      (case try (Global_Theory.get_thms thy) {name} of
        SOME [th] =>
          if not (same_prop th) then ("statement_mismatch", "")
          else
            (case map (#1 o #1) (Thm_Deps.all_oracles [th]) of
              [] => if null added_axioms then ("proved", "") else ("axiom_added", commas added_axioms)
            | oracles =>
                if member (op =) oracles "Pure.skip_proof" then ("proof_omitted", commas oracles)
                else ("oracle_used", commas oracles))
      | _ => ("theorem_missing", ""));
  in
    File.write (Path.explode {receipt})
      (cat_lines
        ["{RECEIPT_HEAD}", "nonce=" ^ nonce, "target=" ^ target,
          "status=" ^ status, "detail=" ^ detail] ^ "\n")
  end;
\<close>

end
"#,
        theory = a.theory,
        long_theory = ml_text(&format!("{}.{}", a.session, a.theory)),
        nonce = job.nonce,
        target = a.target_digest,
        statement = ml_text(&a.statement),
        name = ml_text(&format!("{}.{}", a.theory, a.theorem)),
        receipt = ml_text(&job.receipt().display().to_string()),
    )
}

fn new_nonce(work_dir: &Path) -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let n = COUNT.fetch_add(1, Ordering::Relaxed);
    let seed = format!("{}-{nanos}-{n}-{}", std::process::id(), work_dir.display());
    sha256_bytes(seed.as_bytes())
}

/// 新しい作業ディレクトリに session を生成する。入力の ROOT は写さない。
/// `HOME` も実行ごとに新しくし、利用者の設定・登録済み session・過去のビルドの記録を読ませない。
pub fn stage(
    work_dir: &Path,
    admitted: Admitted,
    tool_version: &str,
) -> Result<IsabelleJob, String> {
    let fail = |e: std::io::Error| format!("Isabelle の作業ディレクトリを作れない: {e}");
    if work_dir.exists() {
        fs::remove_dir_all(work_dir).map_err(fail)?;
    }
    fs::create_dir_all(work_dir).map_err(fail)?;
    let work_dir = work_dir.canonicalize().map_err(fail)?;
    let path = work_dir.display().to_string();
    if !path.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
        || path.contains(['\\', '$', ':', '"', '\'', '~'])
    {
        return Err(format!(
            "Isabelle が扱えない文字が state_dir のパスにある: {path}"
        ));
    }
    let job = IsabelleJob {
        nonce: new_nonce(&work_dir),
        tool_version: tool_version.to_string(),
        work_dir,
        admitted,
    };
    fs::create_dir(job.session_dir()).map_err(fail)?;
    fs::create_dir(job.home()).map_err(fail)?;
    let mut root = format!("session \"{}\" = HOL +\n  theories\n", job.admitted.session);
    let checker = checker_theory(&job);
    let theories = job
        .admitted
        .theories
        .iter()
        .map(|(n, b)| (n.as_str(), b.as_str()))
        .chain([(CHECKER, checker.as_str())]);
    for (name, body) in theories {
        root.push_str(&format!("    \"{name}\"\n"));
        fs::write(job.session_dir().join(format!("{name}.thy")), body).map_err(fail)?;
    }
    fs::write(job.session_dir().join(ROOT), root).map_err(fail)?;
    Ok(job)
}

/// 結果ファイルから今回の実行の結果を読む。
fn read_receipt(text: &str, job: &IsabelleJob) -> (ProofResult, String) {
    let lines: Vec<&str> = text.lines().collect();
    let [RECEIPT_HEAD, nonce, target, status, detail] = lines.as_slice() else {
        return (
            ProofResult::NoEvidence,
            "検査 theory の結果を読めない".to_string(),
        );
    };
    if nonce.strip_prefix("nonce=") != Some(job.nonce.as_str())
        || target.strip_prefix("target=") != Some(job.admitted.target_digest.as_str())
    {
        return (
            ProofResult::StaleResult,
            "検査 theory の結果が今回の実行・入力のものでない".to_string(),
        );
    }
    let result = match status.strip_prefix("status=") {
        Some("proved") => ProofResult::Proved,
        Some("theorem_missing") => ProofResult::TheoremMissing,
        Some("statement_mismatch") => ProofResult::StatementMismatch,
        Some("proof_omitted") => ProofResult::ProofOmitted,
        Some("oracle_used") => ProofResult::OracleUsed,
        Some("axiom_added") => ProofResult::AxiomAdded,
        _ => ProofResult::NoEvidence,
    };
    let detail = detail.strip_prefix("detail=").unwrap_or(detail);
    (result, detail.chars().take(DETAIL_MAX_CHARS).collect())
}

/// 失敗した build の理由。Isabelle が出した誤りの行（`*** …`）から、`sorry` の拒否と他の失敗を分ける。
fn failed_build(outcome: &ExecutionOutcome) -> (ProofResult, String) {
    let errors: Vec<String> = [&outcome.stdout, &outcome.stderr]
        .iter()
        .flat_map(|b| {
            String::from_utf8_lossy(b)
                .lines()
                .filter_map(|l| l.strip_prefix("*** ").map(str::to_string))
                .collect::<Vec<_>>()
        })
        .collect();
    if errors.iter().any(|l| l.trim_end() == SORRY_REFUSED) {
        return (ProofResult::ProofOmitted, SORRY_REFUSED.to_string());
    }
    let detail = errors
        .into_iter()
        .next()
        .unwrap_or_else(|| format!("isabelle build の終了コード {:?}", outcome.exit_code));
    (
        ProofResult::ProofFailed,
        detail.chars().take(DETAIL_MAX_CHARS).collect(),
    )
}

/// 終わる前に止まった実行の結果。
pub(crate) fn unfinished(end: &End) -> Option<(ProofResult, String)> {
    if end.time_limit_hit.is_some() {
        return Some((ProofResult::Timeout, "時間の上限に達した".to_string()));
    }
    end.stopped_by.as_ref()?;
    Some((
        ProofResult::NotFinished,
        "検証器が終わる前に止めた".to_string(),
    ))
}

/// 起動した実行の結果。始まらなかった実行は `settle` に来ない（`PreparedImage::run`）。
fn judge(
    outcome: &ExecutionOutcome,
    receipt: Option<&str>,
    job: &IsabelleJob,
) -> (ProofResult, String) {
    if let Some(r) = unfinished(&outcome.end) {
        return r;
    }
    if outcome.end.abnormal_exit {
        let lost = outcome.container.as_ref().and_then(|c| c.lost.as_deref());
        return (
            ProofResult::NoEvidence,
            lost.unwrap_or_default()
                .chars()
                .take(DETAIL_MAX_CHARS)
                .collect(),
        );
    }
    if outcome.exit_code != Some(0) {
        return failed_build(outcome);
    }
    match receipt {
        Some(text) => read_receipt(text, job),
        None => (
            ProofResult::NoEvidence,
            "終了コードは 0 だが、検査 theory の結果が無い".to_string(),
        ),
    }
}

pub(crate) fn ended(tool_result: &str) -> End {
    End {
        started: true,
        tool_result: tool_result.to_string(),
        abnormal_exit: false,
        unreadable_output: false,
        stopped_by: None,
        time_limit_hit: None,
    }
}

/// 終了コードだけの読み。成功は `settle` が根拠を確かめて決める。
pub(crate) fn unproved_end(exit_code: Option<i32>) -> End {
    let mut end = ended("なし");
    match exit_code {
        Some(0) => end.unreadable_output = true,
        Some(_) => end = ended("判定以外のエラー"),
        None => end.abnormal_exit = true,
    }
    end
}

pub struct IsabelleAdapter;

impl SolverAdapter for IsabelleAdapter {
    fn id(&self) -> &'static str {
        ISABELLE_ID
    }

    fn prepare(&self, _executable_override: Option<&Path>) -> Result<PreparedTool, String> {
        crate::tools::prepare(ISABELLE_ID)
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Isabelle(job)) = &spec.job else {
            return Vec::new();
        };
        [
            "build",
            "-o",
            "quick_and_dirty=false",
            "-o",
            "skip_proofs=false",
            "-D",
        ]
        .into_iter()
        .map(String::from)
        .chain([job.session_dir().display().to_string()])
        .collect()
    }

    /// 設定の場所。`PATH` は image のものを使う。
    fn envs_for(&self, spec: &ExecutionSpec) -> Vec<(String, String)> {
        let Some(ToolJob::Isabelle(job)) = &spec.job else {
            return Vec::new();
        };
        let home = job.home().display().to_string();
        vec![
            ("HOME".to_string(), home.clone()),
            ("USER_HOME".to_string(), home),
        ]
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
        let Some(ToolJob::Isabelle(job)) = &spec.job else {
            return;
        };
        let receipt = fs::read(job.receipt())
            .ok()
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        let (result, detail) = judge(outcome, receipt.as_deref(), job);
        match result {
            ProofResult::Proved => outcome.end = ended("満たす"),
            ProofResult::TheoremMissing
            | ProofResult::StatementMismatch
            | ProofResult::ProofOmitted
            | ProofResult::OracleUsed
            | ProofResult::AxiomAdded => outcome.end = ended("判定以外のエラー"),
            _ => {}
        }
        let a = &job.admitted;
        outcome.proof = Some(ProofReport {
            result,
            detail,
            session: Some(a.session.clone()),
            theorem: Some(format!("{}.{}", a.theory, a.theorem)),
            statement: Some(a.statement.clone()),
            target_digest: Some(a.target_digest.clone()),
            tool_version: Some(job.tool_version.clone()),
            receipt,
        });
    }

    fn split_answer(&self, _stdout_text: &str) -> Option<(String, String)> {
        None
    }

    fn read_witness(&self, _model_text: &str, _query_text: &str) -> Result<Witness, String> {
        Err("Isabelle の証明の失敗は反例でない".to_string())
    }

    fn replay_query(&self, _query_text: &str, _asserts: &[WitnessAssert]) -> Option<String> {
        None
    }

    fn enforces_tool_limit(&self) -> bool {
        true
    }

    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        Some("Isabelle の検査には節の切り取り（sanity・変異）が無い。検出能力は未確認".to_string())
    }

    fn build_not_applicable_reason(&self) -> &'static str {
        "証明の検査と session の build を分けて測れない"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::solver::ProcessStats;
    use crate::verdict::classify_check;

    fn admitted(statement: &str) -> Admitted {
        Admitted {
            session: "S".into(),
            theory: "T".into(),
            theorem: "goal".into(),
            statement: statement.into(),
            theories: BTreeMap::from([("T".to_string(), "theory T begin end".to_string())]),
            target_digest: "d".repeat(64),
        }
    }

    fn job() -> IsabelleJob {
        IsabelleJob {
            work_dir: "/w".into(),
            nonce: "a1".into(),
            tool_version: "Isabelle2026".into(),
            admitted: admitted("P"),
        }
    }

    fn outcome(end: End, exit_code: Option<i32>, stdout: &str) -> ExecutionOutcome {
        ExecutionOutcome {
            execution_id: "c".into(),
            end,
            stdout: stdout.into(),
            stderr: Vec::new(),
            exit_code,
            model_cut: "none",
            start_failure: None,
            not_started_reason: None,
            stats: ProcessStats::default(),
            proof: None,
            static_checks: None,
            container: None,
        }
    }

    fn receipt(nonce: &str, target: &str, status: &str) -> String {
        format!("{RECEIPT_HEAD}\nnonce={nonce}\ntarget={target}\nstatus={status}\ndetail=x\n")
    }

    #[test]
    fn exit_code_and_receipt_are_both_needed_for_a_proof() {
        use ProofResult::*;
        let d = "d".repeat(64);
        let good = receipt("a1", &d, "proved");
        let cases: [(&str, Option<i32>, Option<String>, ProofResult); 11] = [
            ("proved", Some(0), Some(good.clone()), Proved),
            ("no receipt", Some(0), None, NoEvidence),
            ("empty", Some(0), Some(String::new()), NoEvidence),
            (
                "unknown status",
                Some(0),
                Some(receipt("a1", &d, "ok")),
                NoEvidence,
            ),
            (
                "old run",
                Some(0),
                Some(receipt("a0", &d, "proved")),
                StaleResult,
            ),
            (
                "other input",
                Some(0),
                Some(receipt("a1", "e", "proved")),
                StaleResult,
            ),
            (
                "missing",
                Some(0),
                Some(receipt("a1", &d, "theorem_missing")),
                TheoremMissing,
            ),
            (
                "oracle",
                Some(0),
                Some(receipt("a1", &d, "oracle_used")),
                OracleUsed,
            ),
            (
                "axiom",
                Some(0),
                Some(receipt("a1", &d, "axiom_added")),
                AxiomAdded,
            ),
            (
                "exit 1 with a good receipt",
                Some(1),
                Some(good.clone()),
                ProofFailed,
            ),
            ("lost", None, Some(good), NoEvidence),
        ];
        for (label, exit, text, want) in cases {
            let end = IsabelleAdapter.decode_end(b"", exit, false, "unsat");
            assert_ne!(
                classify_check(&end).unwrap(),
                "成功",
                "{label}: 終了コードだけ"
            );
            let (got, _) = judge(&outcome(end, exit, ""), text.as_deref(), &job());
            assert_eq!(got, want, "{label}");
        }
    }

    #[test]
    fn a_run_stopped_after_it_started_is_not_finished_even_with_a_good_receipt() {
        let proved = receipt("a1", &"d".repeat(64), "proved");
        let end = End::stopped("その他", None, false);
        let (got, _) = judge(&outcome(end, None, ""), Some(&proved), &job());
        assert_eq!(got, ProofResult::NotFinished);
    }

    #[test]
    fn a_failed_build_reports_the_first_isabelle_error() {
        let log = "Running S ...\nS FAILED\n*** Failed to finish proof (line 2)\n*** goal\n";
        let end = IsabelleAdapter.decode_end(b"", Some(1), false, "unsat");
        let (r, detail) = judge(&outcome(end, Some(1), log), None, &job());
        assert_eq!(r, ProofResult::ProofFailed);
        assert_eq!(detail, "Failed to finish proof (line 2)");
    }

    #[test]
    fn a_build_that_refuses_sorry_is_an_omitted_proof() {
        let d = "d".repeat(64);
        let proved = receipt("a1", &d, "proved");
        let refused = format!("S FAILED\n*** {SORRY_REFUSED}\n*** At command \"sorry\"\n");
        let quoted = format!("S FAILED\n*** Undefined fact: \"{SORRY_REFUSED}\"\n");
        for (log, want) in [
            (refused, ProofResult::ProofOmitted),
            (quoted, ProofResult::ProofFailed),
        ] {
            let end = IsabelleAdapter.decode_end(b"", Some(1), false, "unsat");
            let (got, _) = judge(&outcome(end, Some(1), &log), Some(&proved), &job());
            assert_eq!(got, want, "{log}");
        }
    }

    #[test]
    fn input_text_never_reaches_the_ml_source() {
        let mut j = job();
        j.admitted.statement = r#"x \<close> ML \<open>OS.Process.exit" *) "#.to_string();
        let out = checker_theory(&j);
        assert!(!out.contains("OS.Process"), "{out}");
        assert_eq!(out.matches("\\<close>").count(), 1, "{out}");
    }
}
