//! ソルバ実行の adapter 境界（`SolverAdapter` トレイトとレジストリ、FM-4 #295）。
//!
//! 新しい検証器は、このトレイトを実装して `AdapterRegistry::with_defaults()` に登録すると、スケジューラと
//! 起動を変えずに流せる。image の材料は `container.rs`、検証器の発見は `tools.rs`、入力の照合と実行の準備は `run_checks.rs` に足す。

use crate::adapter_alloy::{AlloyAdapter, AlloyJob};
use crate::adapter_clingo::{ClingoAdapter, ClingoJob};
use crate::adapter_isabelle::{IsabelleAdapter, IsabelleJob, ProofReport};
use crate::adapter_lean::{LeanAdapter, LeanJob};
use crate::adapter_lemmascript::{LemmaScriptAdapter, LemmaScriptJob};
use crate::adapter_verus::{VerusAdapter, VerusJob};
use crate::adapter_z3::Z3Adapter;
use crate::container::ContainerRun;
use crate::verdict::End;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

/// 道具の標準出力の最大保持バイト数（cli-contract.md `TOOL_OUTPUT_MAX_BYTES` = 1 MiB）。
pub const TOOL_OUTPUT_MAX_BYTES: usize = 1_048_576;

/// 1 回の実行（道具と全ての子孫）のメモリの上限（4 GiB）。
pub const MEMORY_LIMIT_BYTES: u64 = 4 * 1024 * 1024 * 1024;

/// 1 回のソルバ実行仕様。
#[derive(Debug, Clone)]
pub struct ExecutionSpec {
    pub execution_id: String,
    pub kind: String,
    pub query: String,
    pub with_model: bool,
    pub expected: String,
    pub tool_time_limit_seconds: u64,
    /// 単調時計による絶対期限（全実行で共有する）。`None` は依頼元上限なし。
    pub deadline: Option<Instant>,
    /// 標準入力で query を渡さない adapter（TLC・Alloy・clingo・Lean・Isabelle・Verus・LemmaScript）の入力。z3 は `None`。
    pub job: Option<ToolJob>,
}

/// ファイルを作業ディレクトリに置いて実行する adapter の 1 回分の入力。
#[derive(Debug, Clone)]
pub enum ToolJob {
    Tlc(TlcJob),
    Alloy(AlloyJob),
    Clingo(ClingoJob),
    Lean(LeanJob),
    Isabelle(IsabelleJob),
    Verus(VerusJob),
    LemmaScript(LemmaScriptJob),
}

impl ToolJob {
    pub fn work_dir(&self) -> &Path {
        match self {
            Self::Tlc(j) => &j.work_dir,
            Self::Alloy(j) => &j.work_dir,
            Self::Clingo(j) => &j.work_dir,
            Self::Lean(j) => &j.work_dir,
            Self::Isabelle(j) => &j.work_dir,
            Self::Verus(j) => &j.work_dir,
            Self::LemmaScript(j) => &j.work_dir,
        }
    }
}

/// TLC の 1 回分の入力（#383）。
#[derive(Debug, Clone)]
pub struct TlcJob {
    /// 実行ごとの作業ディレクトリ（絶対パス）。入力を元のファイル名で写し、`tmp`・`states` を置く。
    pub work_dir: PathBuf,
    /// 仕様の `.tla` のファイル名（`work_dir` 直下）。
    pub spec_file: String,
    /// 設定の `.cfg` のファイル名（`work_dir` 直下）。
    pub config_file: String,
}

/// `-model` 出力から検出した先頭答え行の情報。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirstLine {
    /// 認識された答え文字列（例: `"sat"`, `"unsat"`, `"unknown"`, `"timeout"`）。答えでない行なら `None`。
    pub answer: Option<String>,
    /// その行末の改行バイト位置。
    pub newline_at: usize,
}

/// 証人の 1 記号固定。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WitnessAssert {
    pub symbol: String,
    pub term: String,
}

/// 証人の抽出結果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Witness {
    pub asserts: Vec<WitnessAssert>,
    pub unfixed: Vec<String>,
}

/// メモリの上限に当たった記録。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MemoryLimitHit {
    /// `"実行側"`（コンテナの入口の記録で分かった） | `"道具"`（道具が自分の上限で終わった）
    pub detected_by: &'static str,
    pub limit_bytes: u64,
}

/// プロセス実行の資源・時間計測値（取得できなかった値は `None` → 出力時に「取得できず」）。
#[derive(Debug, Clone, Default, Serialize)]
pub struct ProcessStats {
    pub elapsed_ms: Option<u64>,
    pub cpu_time_ms: Option<u64>,
    pub peak_rss_bytes: Option<u64>,
    pub memory_limit_hit: Option<MemoryLimitHit>,
}

/// 1 回の実行結果。
#[derive(Debug, Clone)]
pub struct ExecutionOutcome {
    pub execution_id: String,
    pub end: End,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: Option<i32>,
    /// `"none"` | `"truncated"` | `"stopped_after_answer"`
    pub model_cut: &'static str,
    pub start_failure: Option<String>,
    pub not_started_reason: Option<&'static str>,
    pub stats: ProcessStats,
    /// 証明する検査（Lean・Isabelle・Verus・LemmaScript、ポテンシャルの義務の z3）の結果の内訳。
    pub proof: Option<ProofReport>,
    /// 実行の中で済ませた静的確認（ポテンシャルの義務の前提の確かめ）。
    pub static_checks: Option<Value>,
    /// コンテナで起動した実行の記録。起動を試みなかった実行では `None`。
    pub container: Option<ContainerRun>,
}

impl ExecutionOutcome {
    /// 始めなかったか、始められなかった実行。
    pub fn not_started(
        execution_id: &str,
        reason: Option<&'static str>,
        start_failure: Option<String>,
    ) -> Self {
        Self {
            execution_id: execution_id.to_string(),
            end: End::not_started(),
            stdout: Vec::new(),
            stderr: Vec::new(),
            exit_code: None,
            model_cut: "none",
            start_failure,
            not_started_reason: reason,
            stats: ProcessStats::default(),
            proof: None,
            static_checks: None,
            container: None,
        }
    }
}

/// 節の切り取りを行わなかったときの `static_checks`。
pub(crate) fn not_performed(reason: &str) -> Value {
    json!({ "performed": false, "reason": reason, "runs": [] })
}

/// 作業ディレクトリを空で作り直し、正規化したパスを返す。
pub(crate) fn fresh_work_dir(work_dir: &Path) -> std::io::Result<PathBuf> {
    if work_dir.exists() {
        fs::remove_dir_all(work_dir)?;
    }
    fs::create_dir_all(work_dir)?;
    work_dir.canonicalize()
}

/// ソルバ adapter の抽象境界。答えの行と証人の読み方は、答えを標準出力の 1 行で返す道具（z3）だけが持つ。
pub trait SolverAdapter: Send + Sync {
    /// adapter の識別子（例: `"z3"`）。
    fn id(&self) -> &'static str;

    /// 実行仕様からコマンドライン引数を組み立てる。
    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String>;

    /// 道具に渡す環境変数。他は image のもの。
    fn envs_for(&self, _spec: &ExecutionSpec) -> Vec<(String, String)> {
        Vec::new()
    }

    /// 実行の後、終わり方を確定する（Lean・Isabelle・Verus・LemmaScript は証明の根拠を、Alloy は `receipt.json` を、clingo は 2 つの答えを読み、TLC は変異の判定の向きを入れ替える）。
    fn settle(&self, _spec: &ExecutionSpec, _outcome: &mut ExecutionOutcome) {}

    /// 答え文字列と期待値から `(tool_result, time_limit_hit)` を導く。
    fn answer_result(
        &self,
        _answer: &str,
        _expected: &str,
    ) -> (&'static str, Option<&'static str>) {
        ("判定できない", None)
    }

    /// 標準出力バイト列から最初の空でない行が答え行かを見る（改行未到達なら `None`）。
    fn first_answer_line(&self, _stdout: &[u8]) -> Option<FirstLine> {
        None
    }

    /// 道具が自分で終了したときの `End` を決める（標準エラーは読まない）。
    fn decode_end(
        &self,
        stdout: &[u8],
        exit_code: Option<i32>,
        with_model: bool,
        expected: &str,
    ) -> End;

    /// `-model` 出力を `(answer, model_text)` に分ける。
    fn split_answer(&self, _stdout_text: &str) -> Option<(String, String)> {
        None
    }

    /// モデル出力から証人を抽出する。
    fn read_witness(&self, _model_text: &str, _query_text: &str) -> Result<Witness, String> {
        Err(format!("{} は証人を返さない", self.id()))
    }

    /// 証人の固定 assert を元の query に挿入した再実行 query を作る。
    fn replay_query(&self, _query_text: &str, _asserts: &[WitnessAssert]) -> Option<String> {
        None
    }

    /// 道具自身には時間の上限の flag が無く、検査ごとの `tool_time_limit_seconds` を呼び出し側が強制する adapter か。
    /// `true` のとき、上限に達したら実行を止め、`判定できない`＋道具の時間切れとして記録する。z3 は `-T:` で自分が止まる。
    fn enforces_tool_limit(&self) -> bool {
        false
    }

    /// 道具が自分のメモリの上限を使い切って終わったなら、その記録。
    fn own_memory_limit_hit(
        &self,
        _stdout: &[u8],
        _exit_code: Option<i32>,
    ) -> Option<MemoryLimitHit> {
        None
    }

    /// 反例のとき、標準出力から契約の `counterexample` を作る（z3 は証人の再実行で別に作るので `None`）。
    fn counterexample(&self, _stdout: &[u8]) -> Option<Value> {
        None
    }

    /// 検査の性能記録に足す、道具ごとの観測値（TLC の状態数など）。無ければ `None`。
    fn extra_performance(&self, _stdout: &[u8]) -> Option<Value> {
        None
    }

    /// 成功した性質に節の切り取り（静的確認）を当てられない理由。当てられる adapter は `None`。
    /// `mutation_ids` は、計画でその検査を検出器とする変異。
    fn no_static_check_reason(&self, _mutation_ids: &[&str]) -> Option<String> {
        None
    }

    /// 性能記録の `build_ms` に出す「該当なし」の理由（ビルドを持つソルバは上書きできる）。
    fn build_not_applicable_reason(&self) -> &'static str {
        "ビルドを持たない"
    }
}

/// 登録済み `SolverAdapter` の一覧。
pub struct AdapterRegistry {
    adapters: BTreeMap<&'static str, Arc<dyn SolverAdapter>>,
}

impl AdapterRegistry {
    /// 既定の adapter 群（Z3・TLC・Alloy・clingo・Lean・Isabelle・Verus・LemmaScript）を登録したレジストリを作る。
    pub fn with_defaults() -> Self {
        let mut reg = Self {
            adapters: BTreeMap::new(),
        };
        reg.register(Arc::new(Z3Adapter));
        reg.register(Arc::new(crate::adapter_tlc::TlcAdapter));
        reg.register(Arc::new(AlloyAdapter));
        reg.register(Arc::new(ClingoAdapter));
        reg.register(Arc::new(LeanAdapter));
        reg.register(Arc::new(IsabelleAdapter));
        reg.register(Arc::new(VerusAdapter));
        reg.register(Arc::new(LemmaScriptAdapter));
        reg
    }

    /// 新しい adapter を登録する。
    pub fn register(&mut self, adapter: Arc<dyn SolverAdapter>) {
        self.adapters.insert(adapter.id(), adapter);
    }

    pub fn get(&self, id: &str) -> Option<Arc<dyn SolverAdapter>> {
        self.adapters.get(id).cloned()
    }

    pub fn ids(&self) -> Vec<&'static str> {
        self.adapters.keys().copied().collect()
    }
}
