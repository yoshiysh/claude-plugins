//! TLC（TLA+ のモデル検査器）の adapter（#383）。`java -cp tla2tools.jar tlc2.TLC -tool` の出力を分類する。
//!
//! 分類の正本はこのファイル。実物の TLC 2.19 の出力から採った `tests/fixtures/tlc/` の fixture で照らす。
//! `-tool` は出力を `@!@!@STARTMSG <code>:<class> @!@!@` … `@!@!@ENDMSG <code> @!@!@` の message に構造化する（class 1 が error、4 が状態）。
//!
//! 終わり方の対応（終了コードと message code の両方を見る。どちらかだけでは成功にも反例にもしない）:
//! - 終了コード 0 かつ `2193`（No error has been found）: `満たす`
//! - 終了コード 12 かつ `2110`・`2107`（不変条件の違反）、13 かつ `2116`（時相の違反）・`2112`（action property の違反）: `反する`
//! - 上の終了コードでも対応する message が無い、終了コード 0 でも `2193` が無い: `読めない出力`
//! - 他の非 0 で error（class 1）の message がある（前提の偽 2104・行き止まり 2114・仕様の誤り 3002・設定の誤り 2229・例外 1000 ほか）: `判定以外のエラー`
//! - 他の非 0 で error の message が無い: `異常終了`（heap を使い切った終了コード 3 を含む。`own_memory_limit_hit` が記録する）
//!
//! 行き止まり（`2114`）は宣言した性質の反例でないので違反として扱わない。cfg に `CHECK_DEADLOCK FALSE` を書く。
//! TLC には状態数の上限の flag が無いので、上限は検査ごとの時間の上限（`enforces_tool_limit`）で掛ける。

use crate::solver::{
    ExecutionOutcome, ExecutionSpec, FirstLine, MEMORY_LIMIT_BYTES, MemoryLimitHit, SolverAdapter,
    ToolJob, Witness, WitnessAssert,
};
use crate::verdict::End;
use serde_json::{Value, json};

pub const TLC_ID: &str = "tlc";

/// JVM の heap の上限。残りの 1/4 は heap の外の分に空ける。
pub(crate) const HEAP_LIMIT_BYTES: u64 = MEMORY_LIMIT_BYTES / 4 * 3;

/// image の中の tla2tools.jar（`containers/tlc/Dockerfile`）。
const JAR: &str = "/opt/tla/tla2tools.jar";

pub struct TlcAdapter;

/// `-tool` の message 1 件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Msg {
    pub code: u32,
    pub class: u32,
    pub body: String,
}

/// 標準出力から message を順に取り出す。message の外の行（SANY の経過など）は捨てる。
pub fn parse_messages(stdout: &[u8]) -> Vec<Msg> {
    let text = String::from_utf8_lossy(stdout);
    let mut out = Vec::new();
    let mut current: Option<(u32, u32, Vec<&str>)> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("@!@!@STARTMSG ") {
            let head = rest.split_whitespace().next().unwrap_or("");
            let parsed = head
                .split_once(':')
                .and_then(|(c, k)| Some((c.parse::<u32>().ok()?, k.parse::<u32>().ok()?)));
            current = parsed.map(|(c, k)| (c, k, Vec::new()));
        } else if line.starts_with("@!@!@ENDMSG ") {
            if let Some((code, class, body)) = current.take() {
                out.push(Msg {
                    code,
                    class,
                    body: body.join("\n"),
                });
            }
        } else if let Some((_, _, body)) = current.as_mut() {
            body.push(line);
        }
    }
    out
}

fn base_end() -> End {
    End {
        started: true,
        tool_result: "なし".to_string(),
        abnormal_exit: false,
        unreadable_output: false,
        stopped_by: None,
        time_limit_hit: None,
    }
}

/// 終了コードと message から `End` を決める（表は冒頭）。
pub fn classify(stdout: &[u8], exit_code: Option<i32>) -> End {
    let msgs = parse_messages(stdout);
    let has = |code: u32| msgs.iter().any(|m| m.code == code);
    let mut end = base_end();
    let verdict_for = |ok: bool| if ok { Some("満たす") } else { None };
    match exit_code {
        Some(0) => match verdict_for(has(2193)) {
            Some(v) => end.tool_result = v.to_string(),
            None => end.unreadable_output = true,
        },
        Some(12) => {
            if has(2110) || has(2107) {
                end.tool_result = "反する".to_string();
            } else {
                end.unreadable_output = true;
            }
        }
        Some(13) => {
            if has(2116) || has(2112) {
                end.tool_result = "反する".to_string();
            } else {
                end.unreadable_output = true;
            }
        }
        Some(_) if msgs.iter().any(|m| m.class == 1) => {
            end.tool_result = "判定以外のエラー".to_string();
        }
        _ => end.abnormal_exit = true,
    }
    end
}

/// `Invariant X is violated.` / `Invariant X is violated by the initial state:` の X。
fn violated_name(body: &str) -> Option<String> {
    let rest = body.trim_start().strip_prefix("Invariant ")?;
    let name = rest.split_whitespace().next()?;
    Some(name.to_string())
}

/// `marker` の直後の数（桁区切りの `,` を含む）を読む。
fn number_after(text: &str, marker: &str) -> Option<u64> {
    let at = text.find(marker)? + marker.len();
    let rest = &text[at..];
    let end = rest
        .find(|c: char| !(c.is_ascii_digit() || c == ','))
        .unwrap_or(rest.len());
    rest[..end].replace(',', "").parse().ok()
}

/// `marker` の直前の語の数を読む。途中経過の桁区切りは JVM のロケールに従う（`,`・`.`・U+202F など）ので、数字だけを拾う。
fn number_before(text: &str, marker: &str) -> Option<u64> {
    let head = &text[..text.find(marker)?];
    let word = head.rsplit(|c: char| c.is_ascii_whitespace()).next()?;
    let digits: String = word.chars().filter(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// TLC が最後に出した状態数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StateCounts {
    pub(crate) generated: u64,
    pub(crate) distinct: u64,
    pub(crate) left: u64,
    /// 状態の列挙を終えてからの時相の検査（2192）を始めた。
    pub(crate) complete: bool,
    /// 途中経過（2200）でなく、終わりの要約（2199）の値。
    pub(crate) summarized: bool,
}

/// 最後の要約（2199）か途中経過（2200）の状態数。
pub(crate) fn state_counts(stdout: &[u8]) -> Option<StateCounts> {
    let msgs = parse_messages(stdout);
    let last = msgs.iter().rfind(|m| matches!(m.code, 2199 | 2200))?;
    Some(StateCounts {
        generated: number_before(&last.body, " states generated")?,
        distinct: number_before(&last.body, " distinct states found")?,
        left: number_before(&last.body, " states left on queue")?,
        complete: msgs
            .iter()
            .any(|m| m.code == 2192 && m.body.contains("complete state space")),
        summarized: last.code == 2199,
    })
}

/// 自分の heap を使い切った JVM。`-XX:+ExitOnOutOfMemoryError` を付けると、終了コード 3 とこの行で終わる。
pub(crate) fn own_heap_exhausted(stdout: &[u8], exit_code: Option<i32>) -> Option<MemoryLimitHit> {
    let exhausted = exit_code == Some(3)
        && String::from_utf8_lossy(stdout)
            .lines()
            .any(|l| l.starts_with("Terminating due to java.lang.OutOfMemoryError"));
    exhausted.then_some(MemoryLimitHit {
        detected_by: "道具",
        limit_bytes: HEAP_LIMIT_BYTES,
    })
}

impl SolverAdapter for TlcAdapter {
    fn id(&self) -> &'static str {
        TLC_ID
    }

    fn args_for(&self, spec: &ExecutionSpec) -> Vec<String> {
        let Some(ToolJob::Tlc(job)) = &spec.job else {
            return Vec::new();
        };
        let wd = &job.work_dir;
        vec![
            "-XX:+UseParallelGC".to_string(),
            format!("-Xmx{HEAP_LIMIT_BYTES}"),
            "-XX:+ExitOnOutOfMemoryError".to_string(),
            format!("-Djava.io.tmpdir={}", wd.join("tmp").display()),
            // コンテナはホスト名を引けず、TLC が起動ごとに約 5 秒待つ
            "-Djdk.net.hosts.file=/etc/hosts".to_string(),
            "-cp".to_string(),
            JAR.to_string(),
            "tlc2.TLC".to_string(),
            "-tool".to_string(),
            "-workers".to_string(),
            "1".to_string(),
            "-metadir".to_string(),
            wd.join("states").display().to_string(),
            "-config".to_string(),
            wd.join(&job.config_file).display().to_string(),
            wd.join(&job.spec_file).display().to_string(),
        ]
    }

    /// 変異は違反が出れば検出（`満たす`）、出なければ未検出（`反する`）。
    /// 性質の検査は `expected` を照らさないので、`expected` では入れ替えない（計画の誤りで違反が成功になる）。
    fn settle(&self, spec: &ExecutionSpec, outcome: &mut ExecutionOutcome) {
        if spec.kind != "mutation" {
            return;
        }
        let swapped = match outcome.end.tool_result.as_str() {
            "反する" => "満たす",
            "満たす" => "反する",
            _ => return,
        };
        outcome.end.tool_result = swapped.to_string();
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
        stdout: &[u8],
        exit_code: Option<i32>,
        _with_model: bool,
        _expected: &str,
    ) -> End {
        classify(stdout, exit_code)
    }

    fn split_answer(&self, _stdout_text: &str) -> Option<(String, String)> {
        None
    }

    fn read_witness(&self, _model_text: &str, _query_text: &str) -> Result<Witness, String> {
        Err("TLC は証人でなくトレースを返す".to_string())
    }

    fn replay_query(&self, _query_text: &str, _asserts: &[WitnessAssert]) -> Option<String> {
        None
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

    fn no_static_check_reason(&self, mutation_ids: &[&str]) -> Option<String> {
        let detection = if mutation_ids.is_empty() {
            "検出能力は未確認".to_string()
        } else {
            format!("検出能力は変異 {} の記録で決まる", mutation_ids.join("・"))
        };
        Some(format!("TLC の検査には節の切り取りが無い。{detection}"))
    }

    /// 違反した性質と、状態のトレース（番号・ラベル・状態の文）。TLC が反例を状態遷移として直接出すので、再実行での確認は無い。
    fn counterexample(&self, stdout: &[u8]) -> Option<Value> {
        let msgs = parse_messages(stdout);
        let violation = msgs
            .iter()
            .find(|m| matches!(m.code, 2110 | 2107 | 2116 | 2112))?;
        let (kind, violated) = match violation.code {
            2116 => ("temporal", None),
            2112 => (
                "action",
                violation
                    .body
                    .trim_start()
                    .strip_prefix("Action property ")
                    .and_then(|r| r.split_whitespace().next())
                    .map(String::from),
            ),
            2107 => ("initial-state", violated_name(&violation.body)),
            _ => ("invariant", violated_name(&violation.body)),
        };
        let mut trace = Vec::new();
        let mut stuttering = false;
        // 初期状態の違反は 2217・2218 を出さず、状態が 2107 の本文の 2 行目以降にある
        if violation.code == 2107
            && let Some((_, state)) = violation.body.split_once('\n')
            && !state.trim().is_empty()
        {
            trace.push(json!({ "step": 1, "label": "<Initial predicate>", "state": state.trim() }));
        }
        for m in msgs.iter().filter(|m| matches!(m.code, 2217 | 2218)) {
            let (head, state) = m.body.split_once('\n').unwrap_or((m.body.as_str(), ""));
            let Some((step, label)) = head.split_once(':') else {
                continue;
            };
            let Ok(step) = step.trim().parse::<u64>() else {
                continue;
            };
            if m.code == 2218 {
                stuttering = true;
            }
            trace.push(json!({ "step": step, "label": label.trim(), "state": state.trim() }));
        }
        Some(json!({
            "status": "TLC のトレース",
            "kind": kind,
            "violated": violated,
            "stuttering": stuttering,
            "trace": trace,
        }))
    }

    /// 状態数と深さ（2199・2194 の message）。
    fn extra_performance(&self, stdout: &[u8]) -> Option<Value> {
        let counts = state_counts(stdout).filter(|c| c.summarized)?;
        let depth = parse_messages(stdout)
            .iter()
            .find(|m| m.code == 2194)
            .and_then(|m| number_after(&m.body, "is "));
        Some(json!({
            "states_generated": counts.generated,
            "distinct_states": counts.distinct,
            "depth": depth,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::verdict::classify_check;

    fn fixture(name: &str) -> &'static [u8] {
        match name {
            "ok" => include_bytes!("../tests/fixtures/tlc/ok.out"),
            "inv" => include_bytes!("../tests/fixtures/tlc/inv.out"),
            "invinit" => include_bytes!("../tests/fixtures/tlc/invinit.out"),
            "dead" => include_bytes!("../tests/fixtures/tlc/dead.out"),
            "live" => include_bytes!("../tests/fixtures/tlc/live.out"),
            "action" => include_bytes!("../tests/fixtures/tlc/action.out"),
            "undef" => include_bytes!("../tests/fixtures/tlc/undef.out"),
            "asm" => include_bytes!("../tests/fixtures/tlc/asm.out"),
            "syn" => include_bytes!("../tests/fixtures/tlc/syn.out"),
            "bad" => include_bytes!("../tests/fixtures/tlc/bad.out"),
            "missing" => include_bytes!("../tests/fixtures/tlc/missing.out"),
            "prd_ok" => include_bytes!("../tests/fixtures/tlc/prd_ok.out"),
            "prd_viol" => include_bytes!("../tests/fixtures/tlc/prd_viol.out"),
            other => panic!("fixture {other}"),
        }
    }

    /// (fixture, 実物の終了コード, 期待する検査の判定)
    const CASES: [(&str, i32, &str); 13] = [
        ("ok", 0, "成功"),
        ("prd_ok", 0, "成功"),
        ("inv", 12, "反例"),
        ("invinit", 12, "反例"),
        ("prd_viol", 12, "反例"),
        ("live", 13, "反例"),
        ("action", 13, "反例"),
        ("dead", 11, "実行失敗"),
        ("asm", 10, "実行失敗"),
        ("undef", 151, "実行失敗"),
        ("syn", 150, "実行失敗"),
        ("bad", 255, "実行失敗"),
        ("missing", 255, "実行失敗"),
    ];

    #[test]
    fn real_tlc_outputs_are_classified_by_exit_code_and_message() {
        for (name, code, verdict) in CASES {
            let end = classify(fixture(name), Some(code));
            assert_eq!(classify_check(&end).unwrap(), verdict, "{name}: {end:?}");
        }
    }

    #[test]
    fn an_exit_code_without_its_message_is_never_success_or_a_counterexample() {
        // 終了コード 0 でも成功の message が無い
        let end = classify(fixture("inv"), Some(0));
        assert!(
            end.unreadable_output && end.tool_result == "なし",
            "{end:?}"
        );
        // 違反の終了コードで違反の message が無い（成功の出力）
        for code in [12, 13] {
            let end = classify(fixture("ok"), Some(code));
            assert!(end.unreadable_output, "{code}: {end:?}");
        }
        // 終了コード 13（時相）に不変条件の message だけ
        let end = classify(fixture("inv"), Some(13));
        assert!(end.unreadable_output, "{end:?}");
        // 非 0 で error の message が無い: 異常終了。signal 終了（None）も同じ
        for code in [Some(1), Some(137), None] {
            let end = classify(b"no messages here\n", code);
            assert!(end.abnormal_exit, "{code:?}: {end:?}");
        }
        // 空の出力
        assert!(classify(b"", Some(0)).unreadable_output);
    }

    #[test]
    fn counterexamples_carry_the_violated_name_and_the_trace() {
        let cx = TlcAdapter.counterexample(fixture("inv")).unwrap();
        assert_eq!(cx["kind"], "invariant");
        assert_eq!(cx["violated"], "Inv");
        assert_eq!(cx["trace"].as_array().unwrap().len(), 4);
        assert_eq!(cx["trace"][0]["step"], 1);
        assert_eq!(cx["trace"][0]["label"], "<Initial predicate>");
        assert_eq!(cx["trace"][3]["state"], "x = 3");
        let cx = TlcAdapter.counterexample(fixture("invinit")).unwrap();
        assert_eq!(cx["kind"], "initial-state");
        assert_eq!(cx["violated"], "InvInit");
        assert_eq!(
            cx["trace"][0]["state"], "x = 0",
            "初期状態の違反も状態を残す"
        );
        let cx = TlcAdapter.counterexample(fixture("action")).unwrap();
        assert_eq!(cx["kind"], "action");
        assert_eq!(cx["violated"], "NoJump");
        let cx = TlcAdapter.counterexample(fixture("live")).unwrap();
        assert_eq!(cx["kind"], "temporal");
        assert_eq!(cx["violated"], Value::Null);
        assert_eq!(cx["stuttering"], true);
        // 違反の無い出力に反例は無い
        assert!(TlcAdapter.counterexample(fixture("ok")).is_none());
        assert!(TlcAdapter.counterexample(fixture("dead")).is_none());
    }

    #[test]
    fn state_counts_and_depth_are_read_from_the_summary_messages() {
        let p = TlcAdapter.extra_performance(fixture("ok")).unwrap();
        assert_eq!(p["states_generated"], 4);
        assert_eq!(p["distinct_states"], 4);
        assert_eq!(p["depth"], 4);
        let p = TlcAdapter.extra_performance(fixture("prd_ok")).unwrap();
        assert_eq!(p["distinct_states"], 318514);
        assert!(TlcAdapter.extra_performance(b"").is_none());
    }

    #[test]
    fn state_counts_are_read_from_the_last_progress_or_summary() {
        let progress = "@!@!@STARTMSG 2200:0 @!@!@\nProgress(152) at 2026-12-24 23:03:32: 1,751,271 states generated (1,751,271 s/min), 595,374 distinct states found (595,374 ds/min), 11,617 states left on queue.\n@!@!@ENDMSG 2200 @!@!@\n";
        // 書きかけの message は読まない
        let cut = format!("{progress}@!@!@STARTMSG 2200:0 @!@!@\nProgress(153) at");
        let want = StateCounts {
            generated: 1_751_271,
            distinct: 595_374,
            left: 11_617,
            complete: false,
            summarized: false,
        };
        assert_eq!(state_counts(cut.as_bytes()), Some(want));
        assert!(TlcAdapter.extra_performance(cut.as_bytes()).is_none());
        let live = state_counts(fixture("live")).unwrap();
        assert_eq!((live.generated, live.distinct, live.left), (4, 4, 0));
        assert!(live.complete && live.summarized);
        assert_eq!(state_counts(fixture("syn")), None);
    }

    #[test]
    fn progress_counts_are_read_with_the_digit_separators_of_any_locale() {
        let bodies = [
            "Progress(138) at 2026-12-24 23:28:20: 1,311,583 states generated (20,397,869 s/min), 446,780 distinct states found (6,948,367 ds/min), 9,586 states left on queue.",
            "Progress(138) at 2026-12-24 23:28:20: 1.311.583 states generated (20.397.869 s/min), 446.780 distinct states found (6.948.367 ds/min), 9.586 states left on queue.",
            "Progress(138) at 2026-12-24 23:28:20: 1\u{202f}311\u{202f}583 states generated (20\u{202f}397\u{202f}869 s/min), 446\u{202f}780 distinct states found (6\u{202f}948\u{202f}367 ds/min), 9\u{202f}586 states left on queue.",
        ];
        for body in bodies {
            let out = format!("@!@!@STARTMSG 2200:0 @!@!@\n{body}\n@!@!@ENDMSG 2200 @!@!@\n");
            let c = state_counts(out.as_bytes()).unwrap();
            let got = (c.generated, c.distinct, c.left);
            assert_eq!(got, (1_311_583, 446_780, 9_586), "{body}");
        }
        assert_eq!(
            number_before("no states generated", " states generated"),
            None
        );
    }

    #[test]
    fn the_command_line_uses_tool_mode_one_worker_and_a_work_directory_without_continue() {
        let spec = ExecutionSpec {
            execution_id: "c".into(),
            kind: "property".into(),
            query: String::new(),
            with_model: false,
            expected: "unsat".into(),
            tool_time_limit_seconds: 5,
            deadline: None,
            job: Some(ToolJob::Tlc(crate::solver::TlcJob {
                work_dir: "/w".into(),
                spec_file: "Spec.tla".into(),
                config_file: "Spec.cfg".into(),
            })),
        };
        let args = TlcAdapter.args_for(&spec);
        for want in [
            "-tool",
            "tlc2.TLC",
            JAR,
            "/w/Spec.tla",
            "/w/Spec.cfg",
            "/w/states",
        ] {
            assert!(args.iter().any(|a| a == want), "{want} が無い: {args:?}");
        }
        let at = args.iter().position(|a| a == "-workers").unwrap();
        assert_eq!(args[at + 1], "1");
        // JVM の引数はクラス名より前に置く。heap は上限 4 GiB の 3/4（単位の書き方は問わない）
        let class = args.iter().position(|a| a == "tlc2.TLC").unwrap();
        let jvm = &args[..class];
        let heap = jvm.iter().find_map(|a| a.strip_prefix("-Xmx")).unwrap();
        assert!(
            ["3221225472", "3145728k", "3072m", "3g"].contains(&heap),
            "{heap}"
        );
        assert!(jvm.iter().any(|a| a == "-XX:+ExitOnOutOfMemoryError"));
        assert!(jvm.iter().any(|a| a == "-Djdk.net.hosts.file=/etc/hosts"));
        // 最初の違反で止める（違反を全部出すと標準出力の上限に当たる）。行き止まりを違反にしない
        assert!(!args.iter().any(|a| a == "-continue"));
        assert!(!args.iter().any(|a| a == "-deadlock"));
        assert!(TlcAdapter.enforces_tool_limit());
    }
}
