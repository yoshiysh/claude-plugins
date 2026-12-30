//! 検証器をコンテナで動かす 1 回の起動（設計「検証器のコンテナ」）を、Isabelle の検査で `run-checks` に通す。
//! 偽の実行環境で、終わり方の分類・停止・計測・記録の有効性と流し直し・無いときの扱いを確かめる。
//! 証明の結果の突き合わせと、実物の image は `isabelle_run.rs`。
#![cfg(unix)]
mod common;

use common::container::{
    Envs, Runtime, STALE, absent, failure_of, fingerprint, fingerprint_of, is_selected, prepare,
    prepare_image, run_with, version_of,
};
use common::isabelle::{Case, DIR, builds, fake, fake_tool, script};
use common::{assert_conforms, assert_input_error, temp_path, write_inventory};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const RECORD: &str = "out/checks/c1.json";
const FAILS: &str = "echo '*** Failed to finish proof'; exit 1";
/// 設計は「有限」とだけ定める。偽の実行環境は、これより長く待たせる。
const FINITE: Duration = Duration::from_secs(120);

/// 1 検査の state_dir。
fn state(label: &str, limit: u64) -> PathBuf {
    let dir = temp_path(label);
    fs::create_dir_all(dir.join(DIR)).unwrap();
    let dir = dir.canonicalize().unwrap();
    let mut case = Case::reach();
    case.limit = limit;
    case.write(&dir);
    dir
}

fn run_checks(dir: &Path, envs: &Envs, extra: Value) -> Value {
    let mut req = json!({ "state_dir": dir, "now": "2026-12-26T00:00:01Z" });
    let extra = extra.as_object().unwrap().clone();
    req.as_object_mut().unwrap().extend(extra);
    let mut envs = envs.clone();
    envs.push(("ISABELLE_LEAK", "1".into()));
    let o = run_with(&["run-checks"], &req.to_string(), &envs);
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "RunChecksOutput");
    out
}

fn record(dir: &Path) -> Value {
    let rec: Value = serde_json::from_slice(&fs::read(dir.join(RECORD)).unwrap()).unwrap();
    assert_conforms(&rec, "ContractChecks");
    rec["payload"].clone()
}

/// 流して、記録の payload を読む。
fn run(dir: &Path, rt: &Runtime) -> Value {
    run_checks(dir, &rt.envs(), json!({}));
    record(dir)
}

/// 記録から見る終わり方。
#[derive(Debug, PartialEq)]
struct Outcome {
    verdict: String,
    proof: String,
    started: bool,
    rerun: Value,
    limit: Value,
    out_of_memory: bool,
}

fn outcome(p: &Value) -> Outcome {
    let hit = &p["performance"]["memory_limit_hit"];
    assert!(hit.is_null() || hit["detected_by"] == "実行側", "{hit}");
    failure_of(p);
    Outcome {
        verdict: p["verdict"].as_str().unwrap().into(),
        proof: p["proof"]["result"].as_str().unwrap_or("-").into(),
        started: p["end"]["started"].as_bool().unwrap(),
        rerun: p["rerun"].clone(),
        limit: p["end"]["time_limit_hit"].clone(),
        out_of_memory: !hit.is_null(),
    }
}

fn want(verdict: &str, proof: &str, rerun: Value) -> Outcome {
    Outcome {
        verdict: verdict.into(),
        proof: proof.into(),
        started: true,
        rerun,
        limit: Value::Null,
        out_of_memory: false,
    }
}

fn proved() -> Outcome {
    want("成功", "proved", Value::Null)
}

fn not_started() -> Outcome {
    Outcome {
        started: false,
        ..want("未実行", "-", json!("runtime_failure"))
    }
}

/// 終わりの記録が無い。
fn unfinished() -> Outcome {
    want("実行失敗", "no_evidence", json!("runtime_failure"))
}

fn out_of_memory() -> Outcome {
    Outcome {
        out_of_memory: true,
        ..want("未実行", "not_finished", json!("memory"))
    }
}

fn timed_out(by: &str) -> Outcome {
    Outcome {
        limit: json!(by),
        ..want("時間切れ", "timeout", Value::Null)
    }
}

/// 正常な「終わった」記録の 1 項目を替えたもの。空の値は行を消す。
fn finished(changes: &[(&str, &str)]) -> String {
    let mut lines = vec![
        ("at_ms", "{now}"),
        ("exit_code", "{exit}"),
        ("oom_kill", "0"),
        ("timed_out", "0"),
        ("peak_bytes", "1048576"),
        ("cpu_ms", "12"),
    ];
    for (key, value) in changes {
        match lines.iter_mut().find(|(k, _)| k == key) {
            Some(line) => line.1 = value,
            None => lines.push((key, value)),
        }
    }
    lines
        .iter()
        .filter(|(_, v)| !v.is_empty())
        .map(|(k, v)| format!("{k}={v}\n"))
        .collect()
}

// ---- 結果は、上から順に、最初に合った行で決める ----

struct Row {
    label: &'static str,
    /// 道具の終わり方。`receipt proved` は、今回の実行の根拠を書いてから終わる。
    tool: &'static str,
    conf: Vec<(&'static str, String)>,
    want: Outcome,
}

const OOM_UNKNOWN: &str = "メモリ不足を見分けられず、終了コード 1";

/// `run-checks` が止めない終わり方の全ての行。上の行に合うものは、下の行なら成功になる根拠も持たせる。
fn rows() -> Vec<Row> {
    let row = |label, tool, conf: &[(&'static str, &str)], want| Row {
        label,
        tool,
        conf: conf.iter().map(|(k, v)| (*k, v.to_string())).collect(),
        want,
    };
    let ended = |label, tool, changes: &[(&str, &str)], want| Row {
        label,
        tool,
        conf: vec![("finished", finished(changes))],
        want,
    };
    const PROVED: &str = "receipt proved";
    const PROVED_THEN_FAILED: &str = "receipt proved; exit 1";
    let oom = ("oom_kill", "1");
    vec![
        // 1 行目: 「始めた」が無い
        row(
            "client の失敗",
            PROVED,
            &[("fail_start", "daemon exploded")],
            not_started(),
        ),
        row(
            "始めたが無く、終わったがある",
            PROVED,
            &[("skip_started", "1")],
            not_started(),
        ),
        // 2 行目: メモリ不足。終了コードより先に見る
        ended(
            "メモリ不足で、終了コード 0",
            PROVED,
            &[oom],
            out_of_memory(),
        ),
        ended(
            "メモリ不足で、子だけが止められた",
            FAILS,
            &[oom],
            out_of_memory(),
        ),
        ended(
            "メモリ不足で、道具が止められた",
            "receipt proved; kill -9 $$",
            &[oom],
            out_of_memory(),
        ),
        // 4 行目: 「終わった」が無いか、無いものとして扱う
        row(
            "終わったが無い",
            PROVED,
            &[("finished", "none")],
            unfinished(),
        ),
        row(
            "途中で client が切れた",
            "receipt proved; sleep 60",
            &[("client_drops", "1")],
            unfinished(),
        ),
        // 止めている間に書かれた「終わった」は、道具が途中で終わった跡かもしれない
        row(
            "client が切れ、止めている間に終了コード 1 で終わった",
            "receipt proved; sleep 60",
            &[
                ("client_drops", "1"),
                ("finished_on_kill", &finished(&[("exit_code", "1")])),
            ],
            unfinished(),
        ),
        row("空の終わった", PROVED, &[("finished", "")], unfinished()),
        ended("欠けた key", PROVED, &[("cpu_ms", "")], unfinished()),
        ended(
            "終了コードの無い終わった",
            PROVED,
            &[("exit_code", "")],
            unfinished(),
        ),
        ended("知らない key", PROVED, &[("extra", "1")], unfinished()),
        ended(
            "数でない終了コード",
            PROVED,
            &[("exit_code", "ok")],
            unfinished(),
        ),
        ended("負の oom_kill", PROVED, &[("oom_kill", "-1")], unfinished()),
        ended(
            "0 と 1 でない timed_out",
            PROVED,
            &[("timed_out", "2")],
            unfinished(),
        ),
        ended(
            "unknown でも数でもない最大メモリ",
            PROVED,
            &[("peak_bytes", "many")],
            unfinished(),
        ),
        ended(
            "壊れた記録のメモリ不足",
            PROVED,
            &[oom, ("extra", "1")],
            unfinished(),
        ),
        // 5 行目: 入口の時間切れ。終了コードで判定しない
        ended(
            "入口の時間切れで、終了コード 0",
            PROVED,
            &[("timed_out", "1")],
            timed_out("道具"),
        ),
        ended(
            "入口の時間切れで、終了コード 1",
            FAILS,
            &[("timed_out", "1")],
            timed_out("道具"),
        ),
        // 6 行目: 終了コードと出力を、今の規則で判定する
        row("正常", PROVED, &[], proved()),
        row(
            "client だけが失敗した",
            PROVED,
            &[("client_exit", "125")],
            proved(),
        ),
        row(
            "client だけが成功した",
            PROVED_THEN_FAILED,
            &[("client_exit", "0")],
            want("実行失敗", "proof_failed", Value::Null),
        ),
        ended(
            "読めない計測値",
            PROVED,
            &[
                ("oom_kill", "unknown"),
                ("peak_bytes", "unknown"),
                ("cpu_ms", "unknown"),
            ],
            proved(),
        ),
        // メモリ不足を見分けられないと、失敗が証明のせいとは限らない
        ended(OOM_UNKNOWN, FAILS, &[("oom_kill", "unknown")], unfinished()),
        ended(
            "メモリ不足を見分けられず、入口の時間切れ",
            FAILS,
            &[("oom_kill", "unknown"), ("timed_out", "1")],
            timed_out("道具"),
        ),
    ]
}

#[test]
fn the_first_matching_row_decides_how_a_start_ended() {
    let mut wrong = Vec::new();
    for row in rows() {
        let dir = state("row", 300);
        let mut rt = fake(&dir, row.tool);
        for (key, value) in &row.conf {
            rt = rt.set(key, value);
        }
        let p = run(&dir, &rt);
        let got = outcome(&p);
        if got != row.want {
            wrong.push(format!(
                "{}: {got:?}\n  期待 {:?}\n  {p}",
                row.label, row.want
            ));
        } else if row.label == OOM_UNKNOWN && !p["proof"].to_string().contains("メモリ不足") {
            wrong.push(format!("{}: 理由に無い: {}", row.label, p["proof"]));
        }
        // 実行環境が答えるなら、止められないのはもう無いから
        assert_eq!(p["container"]["leftover"], Value::Null, "{}", row.label);
        rt.assert_settled(row.label);
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 入口が時間の上限で止めたことと、メモリ不足が重なる。メモリ不足の行が先に合う。
#[test]
fn running_out_of_memory_comes_before_the_limit_of_the_entry() {
    let dir = state("oom-and-limit", 300);
    let text = finished(&[("oom_kill", "2"), ("timed_out", "1")]);
    let p = run(&dir, &fake(&dir, "receipt proved").set("finished", &text));
    let got = outcome(&p);
    assert!(got.out_of_memory, "{got:?}");
    assert_eq!(got.rerun, json!("memory"));
    assert_ne!(got.verdict, "成功");
}

/// 3 行目: `run-checks` が止めた。止めた後に見つけたメモリ不足も残し、終わり方は先に止めた理由のままにする。
#[test]
fn a_stop_by_the_runner_keeps_its_reason_even_when_memory_ran_out() {
    let oom = finished(&[("oom_kill", "1")]);
    for (label, limit, budget, by) in [
        ("tool-limit", 1, json!({}), "道具"),
        (
            "caller-limit",
            300,
            json!({ "budget_seconds": 3 }),
            "依頼元",
        ),
    ] {
        for memory in [false, true] {
            let dir = state(label, limit);
            let mut rt = fake(&dir, "receipt proved; sleep 60");
            if memory {
                rt = rt.set("finished_on_kill", &oom);
            }
            run_checks(&dir, &rt.envs(), budget.clone());
            let mut want = timed_out(by);
            if memory {
                want.rerun = json!("memory");
                want.out_of_memory = true;
            }
            assert_eq!(outcome(&record(&dir)), want, "{label}");
            rt.assert_settled(label);
        }
    }
}

/// 起動の途中で依頼元の上限に達し、止めた直後に「始めた」が書かれる。道具の結果は使わない。
#[test]
fn a_start_interrupted_by_the_caller_has_not_started() {
    let dir = state("late-caller", 300);
    let rt = fake(&dir, "receipt proved").set("start_after_kill", "1");
    let began = Instant::now();
    run_checks(&dir, &rt.envs(), json!({ "budget_seconds": 3 }));
    let p = record(&dir);
    assert!(began.elapsed() < FINITE);
    assert_eq!(p["verdict"], json!("未実行"), "{p}");
    assert_eq!(p["end"]["started"], json!(false), "{p}");
    assert!(p["proof"].is_null(), "{p}");
    // 依頼元の期限は、実行環境の失敗ではない。道具の実行中の期限（`caller-limit`）と同じ
    assert_eq!(p["rerun"], Value::Null, "{p}");
    assert_eq!(failure_of(&p), None);
    rt.assert_settled("late-caller");
}

/// 起動の時間の上限で止めた直後に「始めた」が書かれる。掛かる時間は、実装の上限の値で決まる。
#[test]
fn a_start_over_the_startup_limit_has_not_started_even_if_the_mark_appears() {
    let dir = state("late-startup", 300);
    let rt = fake(&dir, "receipt proved").set("start_after_kill", "1");
    let began = Instant::now();
    let p = run(&dir, &rt);
    assert!(began.elapsed() < FINITE, "起動の上限が効いていない");
    assert_eq!(outcome(&p), not_started());
    rt.assert_settled("late-startup");
}

// ---- 記録に残すもの ----

#[test]
fn the_record_names_the_runtime_and_the_image() {
    for kind in ["docker", "container"] {
        let dir = state(kind, 300);
        let rt = Runtime::install(&dir, kind, &fake_tool(&dir, "receipt proved"));
        let p = run(&dir, &rt);
        assert_eq!(outcome(&p), proved(), "{kind}: {p}");
        let c = &p["container"];
        assert_eq!(c["runtime"], json!(kind));
        assert_eq!(c["fingerprint"], json!(fingerprint()));
        let image = format!("loom-isabelle:{}", &fingerprint()[..16]);
        assert_eq!(c["image"], json!(image));
        assert_eq!(c["digest"], json!(format!("sha256:{}", "d".repeat(64))));
        assert_eq!(c["leftover"], Value::Null);
        assert_eq!(p["proof"]["tool_version"], json!(version_of("isabelle")));
        rt.assert_settled(kind);
    }
}

/// 道具の標準エラーだけを根拠のファイルに残し、client の警告を混ぜない。client の失敗の理由は捨てない。
#[test]
fn the_errors_of_the_tool_and_of_the_client_stay_apart() {
    let dir = state("stderr", 300);
    let p = run(&dir, &fake(&dir, "echo tool-error >&2; receipt proved"));
    let text = fs::read_to_string(dir.join("out/checks/c1.stderr.txt")).unwrap();
    assert_eq!(text, "tool-error\n", "{p}");

    let dir = state("client-error", 300);
    let rt = fake(&dir, "receipt proved").set("fail_start", "daemon exploded");
    let out = run_checks(&dir, &rt.envs(), json!({}));
    assert!(out.to_string().contains("daemon exploded"), "{out}");
}

/// 道具の上限は「始めた」から数える。道具の時間はコンテナの時計の差、準備の時間はホストの時計で測る。
#[test]
fn the_startup_is_not_charged_to_the_tool() {
    let dir = state("times", 1);
    let text = finished(&[
        ("at_ms", "1004321"),
        ("peak_bytes", "7340032"),
        ("cpu_ms", "321"),
    ]);
    let rt = fake(&dir, "receipt proved")
        .set("start_delay_ms", "1500")
        .set("started_at_ms", "1000000")
        .set("finished", &text);
    let p = run(&dir, &rt);
    assert_eq!(outcome(&p), proved(), "{p}");
    let startup = p["container"]["startup_ms"].as_u64().unwrap();
    assert!((1500..60_000).contains(&startup), "{startup}");
    let perf = &p["performance"];
    assert_eq!(perf["elapsed_ms"]["value"], json!(4321));
    assert_eq!(perf["cpu_time_ms"]["value"], json!(321));
    assert_eq!(perf["peak_rss_bytes"]["value"], json!(7340032));
}

#[test]
fn values_the_entry_could_not_read_are_not_zero() {
    let dir = state("unknown", 300);
    let text = finished(&[("peak_bytes", "unknown"), ("cpu_ms", "unknown")]);
    let p = run(&dir, &fake(&dir, "receipt proved").set("finished", &text));
    for key in ["peak_rss_bytes", "cpu_time_ms"] {
        assert_eq!(
            p["performance"][key]["status"],
            json!("取得できず"),
            "{key}"
        );
    }
}

/// 起動ごとに名前と置き場が分かれ、入口には検査の上限の秒が渡り、接続に要る変数は client に届く。
#[test]
fn every_start_has_its_own_name_and_result_directory() {
    let dir = state("twice", 7);
    let rt = fake(&dir, "receipt proved");
    let mut envs = rt.envs();
    envs.push(("DOCKER_HOST", "unix:///somewhere".into()));
    for _ in 0..2 {
        run_checks(&dir, &envs, json!({ "force": true }));
    }
    let starts = rt.starts();
    let [a, b] = starts.as_slice() else {
        panic!("2 回起動していない: {:?}", rt.calls());
    };
    assert_ne!(a.name, b.name);
    assert_ne!(a.result_dir, b.result_dir);
    assert_eq!((a.limit, b.limit), (7, 7));
    assert_eq!(a.memory, b.memory);
    assert_eq!(a.docker_host, "unix:///somewhere");
    rt.assert_settled("twice");
}

/// メモリ不足の記録の上限は、実行環境に渡した値である。
#[test]
fn the_recorded_memory_limit_is_the_one_given_to_the_runtime() {
    let dir = state("memory-limit", 300);
    let text = finished(&[("oom_kill", "1")]);
    let rt = fake(&dir, "receipt proved").set("finished", &text);
    let p = run(&dir, &rt);
    let hit = &p["performance"]["memory_limit_hit"];
    assert_eq!(hit["limit_bytes"], json!(rt.starts()[0].memory), "{p}");
}

// ---- 止め方 ----

/// 止めるのに失敗しても、効くまで繰り返す。
#[test]
fn a_stop_that_fails_at_first_is_repeated_until_it_works() {
    let dir = state("kill-retry", 1);
    let rt = fake(&dir, "receipt proved; sleep 300").set("kill", "fail:3");
    let p = run(&dir, &rt);
    assert_eq!(outcome(&p), timed_out("道具"));
    assert_eq!(p["container"]["leftover"], Value::Null, "{p}");
    assert!(rt.kills(&rt.starts()[0].name) >= 4);
    rt.assert_settled("kill-retry");
}

/// 止められないコンテナを残して有限の時間で戻り、名前を記録に残す。
fn assert_leftover(label: &str, (key, value): (&str, &str), want: Outcome) {
    let dir = state(label, 1);
    let rt = fake(&dir, "receipt proved; sleep 300").set(key, value);
    let began = Instant::now();
    let p = run(&dir, &rt);
    assert!(
        began.elapsed() < FINITE,
        "{label}: 止めるのに掛ける時間の上限が無い"
    );
    assert_eq!(outcome(&p), want, "{label}");
    let name = &rt.starts()[0].name;
    assert_eq!(rt.alive(), [name.as_str()], "{label}: 残っているはず");
    assert_eq!(p["container"]["leftover"], json!(name), "{label}: {p}");
    assert_eq!(rt.violations(), "", "{label}");
}

#[test]
fn a_container_that_cannot_be_stopped_is_named_in_the_record() {
    assert_leftover("kill-never", ("kill", "never"), timed_out("道具"));
}

#[test]
fn a_stop_command_that_never_returns_does_not_hold_the_run() {
    assert_leftover("kill-hang", ("kill", "hang"), timed_out("道具"));
}

/// client が終わり、実行環境も答えない。もう無いとは確かめられない。
#[test]
fn a_container_lost_with_its_runtime_is_named_in_the_record() {
    assert_leftover("crash", ("crash", "run"), unfinished());
}

// ---- 無いとき ----

fn detail(p: &Value) -> String {
    p["unavailable_reason"]["detail"].as_str().unwrap().into()
}

/// 流さずに `未実行` と理由を残し、image を作らず、ローカルの isabelle へも切り替えない。
#[test]
fn a_missing_runtime_or_image_is_recorded_with_the_command_that_fixes_it() {
    for (label, kind, mode, code, fixes) in [
        (
            "no-runtime",
            "docker",
            "",
            "executable_not_found",
            "container",
        ),
        (
            "down-docker",
            "docker",
            "down",
            "dependency_missing",
            "docker",
        ),
        (
            "down-apple",
            "container",
            "down",
            "dependency_missing",
            "container",
        ),
        ("hang", "docker", "hang", "dependency_missing", "docker"),
        (
            "no-image",
            "docker",
            "missing",
            "dependency_missing",
            "prepare-image",
        ),
        (
            "no-image-apple",
            "container",
            "missing",
            "dependency_missing",
            "prepare-image",
        ),
    ] {
        let dir = state(label, 300);
        let rt = Runtime::install(&dir, kind, &fake_tool(&dir, "receipt proved"));
        let (rt, mut envs) = match mode {
            "" => (rt, absent(&dir)),
            _ => {
                let rt = rt.set("image", mode);
                let envs = rt.envs();
                (rt, envs)
            }
        };
        let (local, called) = (dir.join("local"), dir.join("local-called"));
        fs::create_dir_all(&local).unwrap();
        let body = format!(
            "echo x > '{}'; echo {}",
            called.display(),
            version_of("isabelle")
        );
        script(&local.join("isabelle"), &body);
        envs[1].1 = local.display().to_string();

        let began = Instant::now();
        let out = run_checks(&dir, &envs, json!({}));
        assert!(began.elapsed() < FINITE, "{label}");
        let p = record(&dir);
        assert_eq!(out["ok"], json!(false), "{label}");
        assert_eq!(p["verdict"], json!("未実行"), "{label}");
        assert_eq!(p["end"]["started"], json!(false), "{label}");
        assert_eq!(p["unavailable_reason"]["code"], json!(code), "{label}: {p}");
        let detail = detail(&p).to_lowercase();
        assert!(detail.contains(fixes), "{label}: {fixes} が無い: {detail}");
        assert_eq!((&p["container"], &p["rerun"]), (&Value::Null, &Value::Null));
        assert!(!called.exists(), "{label}: ローカルの isabelle を起こした");
        assert!(rt.starts().is_empty(), "{label}: 起動した");
        let built = rt.calls().iter().any(|c| c.starts_with("build "));
        assert!(!built, "{label}: 検査の途中で image を作った");
        assert_eq!(rt.violations(), "", "{label}");
    }
}

#[test]
fn an_image_is_built_only_when_it_is_absent() {
    let dir = temp_path("prepare");
    for kind in ["docker", "container"] {
        let rt = Runtime::install(&dir.join(kind), kind, "exit 1").set("image", "missing");
        for built in [true, false] {
            let before = rt.calls().len();
            let out = prepare_image(&rt.envs());
            assert_eq!(out["adapter"], json!("isabelle"));
            assert_eq!(out["built"], json!(built), "{kind}: {out}");
            let print = out["fingerprint"].as_str().unwrap();
            assert!(print.len() == 64 && print.bytes().all(|b| b.is_ascii_hexdigit()));
            assert_eq!(
                out["image"],
                json!(format!("loom-isabelle:{}", &print[..16]))
            );
            assert_eq!(print, fingerprint(), "材料だけで決まる");
            assert!(out["runtime"].as_str().unwrap().ends_with(kind), "{out}");
            let calls = rt.calls().split_off(before);
            assert_eq!(
                calls.iter().any(|c| c.starts_with("build ")),
                built,
                "{calls:?}"
            );
        }
        assert_eq!(rt.violations(), "");
    }
    // 無い builder は既定で作らせる。有無か大きさを読めなければ、作り直させないよう build しない
    for (label, answer, builds) in [
        ("none", "[]", true),
        ("fail", "fail", false),
        ("unreadable", "[{}]", false),
    ] {
        let rt = Runtime::install(&dir.join(label), "container", "exit 1")
            .set("image", "missing")
            .set("builder", answer);
        let input = json!({ "adapter": "isabelle" }).to_string();
        let o = run_with(&["prepare-image"], &input, &rt.envs());
        assert_eq!(o.code == Some(0), builds, "{label}: {}", o.stderr);
        assert_eq!(o.stderr.contains("builder"), !builds, "{}", o.stderr);
        let calls = rt.calls();
        let built = calls.iter().any(|c| c.starts_with("build "));
        assert_eq!(built, builds, "{label}: {calls:?}");
        assert_eq!(rt.violations(), "", "{label}");
    }
    assert_input_error("prepare-image", r#"{"adapter":"coq"}"#);
}

/// 道具ごとに別の image を作る。Lean の版は、省けば対応する版になる。
#[test]
fn every_tool_has_its_own_image() {
    let lean = json!({ "adapter": "lean" });
    let [z3, tlc, alloy, clingo, verus] =
        ["z3", "tlc", "alloy", "clingo", "verus"].map(|id| json!({ "adapter": id }));
    let pinned = json!({ "adapter": "lean", "version": version_of("lean") });
    let evidence = json!({ "adapter": "check-evidence" });
    assert_eq!(fingerprint_of(&lean), fingerprint_of(&pinned));
    let prints: BTreeSet<String> = [&lean, &evidence, &z3, &tlc, &alloy, &clingo, &verus]
        .map(fingerprint_of)
        .into_iter()
        .chain([fingerprint().to_string()])
        .collect();
    assert_eq!(prints.len(), 8, "{prints:?}");

    let dir = temp_path("prepare-each");
    let rt = Runtime::with_images(&dir, "docker", "exit 1", "")
        .unset("images")
        .set("image", "missing");
    let mut made = Vec::new();
    for (input, first) in [
        (&lean, true),
        (&pinned, false),
        (&evidence, true),
        (&z3, true),
        (&tlc, true),
        (&alloy, true),
        (&clingo, true),
        (&verus, true),
    ] {
        for built in [first, false] {
            let out = prepare(input, &rt.envs());
            let (adapter, print) = (input["adapter"].as_str().unwrap(), fingerprint_of(input));
            assert_eq!(out["adapter"], json!(adapter));
            assert_eq!(out["fingerprint"], json!(print));
            assert_eq!(
                out["image"],
                json!(format!("loom-{adapter}:{}", &print[..16]))
            );
            assert_eq!(out["built"], json!(built), "{out}");
            if built {
                made.push(out["image"].as_str().unwrap().to_string());
            }
        }
    }
    let builds: Vec<String> = rt.calls();
    let builds: Vec<&String> = builds.iter().filter(|c| c.starts_with("build ")).collect();
    assert_eq!(builds.len(), made.len(), "{builds:?}");
    for (call, image) in builds.iter().zip(&made) {
        assert!(call.contains(image.as_str()), "{image}: {call}");
    }
    assert_eq!(rt.violations(), "");
}

/// 作れない組は、実行環境に触る前に入力の誤りにする。
#[test]
fn prepare_image_refuses_a_version_it_has_no_image_for() {
    let dir = temp_path("prepare-refused");
    let rt = Runtime::with_images(&dir, "docker", "exit 1", "");
    let lean = version_of("lean");
    let prefixed = format!("v{lean}");
    for (adapter, version, says) in [
        ("lean", "4.35.0", &["4.35.0", lean][..]),
        ("lean", &prefixed, &[]),
        ("isabelle", version_of("isabelle"), &[]),
        ("check-evidence", version_of("check-evidence"), &[]),
        ("z3", version_of("z3"), &[]),
        ("tlc", version_of("tlc"), &[]),
        ("alloy", version_of("alloy"), &[]),
        ("clingo", version_of("clingo"), &[]),
        ("verus", version_of("verus"), &[]),
    ] {
        let input = json!({ "adapter": adapter, "version": version }).to_string();
        let o = run_with(&["prepare-image"], &input, &rt.envs());
        assert_eq!(o.code, Some(2), "{input}: {}{}", o.stdout, o.stderr);
        for word in says {
            assert!(o.stderr.contains(word), "{input}: {}", o.stderr);
        }
        assert_eq!(rt.calls(), [""; 0], "{input}");
    }
    {
        let adapter = "lemmascript";
        let input = json!({ "adapter": adapter }).to_string();
        let o = run_with(&["prepare-image"], &input, &rt.envs());
        assert_eq!(o.code, Some(2), "{input}: {}{}", o.stdout, o.stderr);
        assert!(
            o.stderr.contains(&format!("{adapter} の image は無い")),
            "{input}: {}",
            o.stderr
        );
        assert!(!o.stderr.contains("Lean"), "{input}: {}", o.stderr);
        assert_eq!(rt.calls(), [""; 0], "{input}");
    }
}

// ---- 流し直しと、記録の有効性 ----

/// 印の付いた記録（理由、道具、挙動）。
fn marked() -> [(
    &'static str,
    &'static str,
    &'static str,
    String,
    &'static str,
); 2] {
    let oom = finished(&[("oom_kill", "1")]);
    [
        (
            "runtime_failure",
            "receipt proved",
            "finished",
            "none".into(),
            "実行失敗",
        ),
        (
            "memory",
            "receipt proved; sleep 60",
            "finished_on_kill",
            oom,
            "時間切れ",
        ),
    ]
}

/// 印のある記録を作り、その実行環境とともに返す。
fn with_marked_record(
    rerun: &str,
    tool: &str,
    conf: (&str, &str),
    verdict: &str,
) -> (PathBuf, Runtime) {
    let dir = state(rerun, if verdict == "時間切れ" { 1 } else { 300 });
    claim(&dir);
    let rt = fake(&dir, tool).set(conf.0, conf.1);
    let p = run(&dir, &rt);
    assert_eq!(
        (&p["rerun"], &p["verdict"]),
        (&json!(rerun), &json!(verdict)),
        "{p}"
    );
    (dir, rt)
}

fn edit(dir: &Path, rel: &str, change: impl FnOnce(&mut Value)) {
    let path = dir.join(rel);
    let mut v: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    change(&mut v["payload"]);
    fs::write(&path, serde_json::to_vec_pretty(&v).unwrap()).unwrap();
}

/// 性質 p1 の無界の証明を主張させる。集約は、主張する性質の検査の記録を、有効なときだけ読む。
fn claim(dir: &Path) {
    let facts = json!({ "kind": "inductive_property", "state_space": "unbounded",
        "certificate": "inductive_invariant", "smt_expressible": true });
    edit(dir, "out/models/m1.json", |m| {
        m["properties"][0]["facts"] = facts.clone();
        m["properties"][0]["inventory_property_ids"] = json!(["p1"]);
    });
    edit(dir, "out/plan.json", |p| {
        p["selection"][0]["facts"] = facts;
        p["checks"][0]["inventory_property_ids"] = json!(["p1"]);
    });
}

/// 実行環境の無い環境での集約。
fn aggregate(dir: &Path, verdicts: &[&str]) -> Value {
    let property = json!({ "id": "p1", "facts": { "check_verdicts": verdicts,
        "formalizable": true, "depends_on_question": false, "correspondence": true,
        "meaning_confirmed": true, "deterministic_confirmed": true, "composition_applies": false,
        "composition_confirmed": false, "detection_performed": false, "detection_confirmed": false,
        "alternative_confirmed": false, "no_suitable_tool": false } });
    write_inventory(dir, std::slice::from_ref(&property));
    let input = json!({ "state_dir": dir, "properties": [property],
        "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
        "all_records_saved": true, "detection_unconfirmed": 0, "has_counterexample": false,
        "has_unrunnable": false });
    let o = run_with(&["aggregate"], &input.to_string(), &absent(dir));
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "AggregateOutput");
    out
}

#[test]
fn a_marked_record_is_run_again_and_a_settled_one_is_reused() {
    for (rerun, tool, key, value, verdict) in marked() {
        let (dir, _failed) = with_marked_record(rerun, tool, (key, &value), verdict);
        let rt = fake(&dir, "receipt proved");
        let out = run_checks(&dir, &rt.envs(), json!({}));
        assert_eq!(out["reused"], json!([]), "{rerun}: {out}");
        let p = record(&dir);
        assert_eq!(outcome(&p), proved(), "{rerun}: {p}");
    }
    for (label, tool, want) in [
        ("proved", "receipt proved", proved()),
        ("failed", FAILS, proof_failed()),
    ] {
        let dir = state(label, 300);
        let rt = fake(&dir, tool);
        assert_eq!(outcome(&run(&dir, &rt)), want, "{label}");
        let out = run_checks(&dir, &rt.envs(), json!({}));
        assert_eq!(out["reused"], json!(["c1"]), "{label}: {out}");
        assert_eq!(builds(&dir), 1, "{label}: 流し直した");
    }
}

fn proof_failed() -> Outcome {
    want("実行失敗", "proof_failed", Value::Null)
}

/// 印は流し直すかだけを決める。記録は集約で読まれ、実行環境が無くても `未実行` で上書きされない。
#[test]
fn a_marked_record_stays_valid_while_it_cannot_be_run_again() {
    for (rerun, tool, key, value, verdict) in marked() {
        let (dir, _failed) = with_marked_record(rerun, tool, (key, &value), verdict);
        let before = fs::read(dir.join(RECORD)).unwrap();
        run_checks(&dir, &absent(&dir), json!({}));
        assert!(
            fs::read(dir.join(RECORD)).unwrap() == before,
            "{rerun}: 上書きした"
        );
        let out = aggregate(&dir, &[verdict]);
        assert_eq!(out["missing_checks"], json!([]), "{rerun}: {out}");
        assert_eq!(
            out["properties"][0]["verdict"],
            json!([verdict]),
            "{rerun}: {out}"
        );
    }
}

/// 流し直しを頼まれても、理由を問わず始められなければ前回の結果を残し、理由と、止められなかったコンテナを知らせる。
#[test]
fn a_forced_run_that_cannot_start_keeps_the_previous_result() {
    for (label, key, value, budget, dependent) in [
        (
            "force-fail",
            "fail_start",
            "daemon exploded",
            json!({}),
            false,
        ),
        ("force-crash", "crash", "start", json!({}), false),
        (
            "force-caller-limit",
            "start_after_kill",
            "1",
            json!({ "budget_seconds": 3 }),
            false,
        ),
        // c1 は、始められなかった c0 に依存する
        (
            "force-dependency",
            "fail_start",
            "daemon exploded",
            json!({}),
            true,
        ),
    ] {
        let dir = state(label, 300);
        claim(&dir);
        if dependent {
            edit(&dir, "out/plan.json", |p| {
                let mut first = p["checks"][0].clone();
                first["id"] = json!("c0");
                p["checks"][0]["depends_on"] = json!(["c0"]);
                p["checks"].as_array_mut().unwrap().push(first);
            });
        }
        let p = run(&dir, &fake(&dir, "receipt proved"));
        assert_eq!(outcome(&p), proved(), "{label}: {p}");
        let before = fs::read(dir.join(RECORD)).unwrap();
        let rt = fake(&dir, "receipt proved")
            .set("start_after_kill", "1")
            .set(key, value);
        let past = rt.starts().len();
        let mut extra = budget;
        extra["force"] = json!(true);
        let out = run_checks(&dir, &rt.envs(), extra);
        let starts = rt.starts();
        assert_eq!(starts.len(), past + 1, "{label}: 起動を試みていない");
        assert!(
            fs::read(dir.join(RECORD)).unwrap() == before,
            "{label}: 上書きした: {}",
            record(&dir)
        );
        let skipped = out["skipped"].as_array().unwrap();
        let of_check = skipped.iter().find(|s| s["check_id"] == "c1");
        let reason = of_check.expect(label)["reason"].as_str().unwrap();
        assert!(!reason.is_empty(), "{label}");
        let left = key == "crash";
        assert_eq!(rt.alive().len(), usize::from(left), "{label}");
        assert_eq!(
            reason.contains(&starts[past].name),
            left,
            "{label}: {reason}"
        );
        assert_eq!(rt.violations(), "", "{label}");
    }
}

/// 前回も `未実行` なら残す結果は無いので、始められなかった今回の理由に書き換える。
#[test]
fn a_run_that_cannot_start_replaces_a_record_that_never_ran() {
    let dir = state("not-run-twice", 300);
    run_checks(&dir, &absent(&dir), json!({}));
    assert!(record(&dir)["container"].is_null());
    let rt = fake(&dir, "receipt proved").set("fail_start", "daemon exploded");
    let p = run(&dir, &rt);
    assert_eq!(p["verdict"], json!("未実行"), "{p}");
    assert!(p["container"].is_object(), "前回の記録のまま: {p}");
    assert!(failure_of(&p).unwrap().contains("daemon exploded"), "{p}");
}

fn with_proof(label: &str) -> PathBuf {
    let dir = state(label, 300);
    claim(&dir);
    let p = run(&dir, &fake(&dir, "receipt proved"));
    assert_eq!(outcome(&p), proved(), "{p}");
    dir
}

/// 別の image の結果は、流す対象の外でも、実行環境が無くても、流す前に消える。集約も読まない。
#[test]
fn a_record_of_another_image_is_removed_and_never_counted() {
    let narrowed = json!({ "adapter": "z3" });
    let dir = with_proof("same-image");
    run_checks(&dir, &absent(&dir), narrowed.clone());
    assert_eq!(outcome(&record(&dir)), proved(), "同じ image の記録は残す");
    let out = aggregate(&dir, &["成功"]);
    assert_eq!(
        out["properties"][0]["verdict"],
        json!(["検証済み"]),
        "{out}"
    );

    for (label, change) in STALE {
        let dir = with_proof("other-image");
        edit(&dir, RECORD, change);
        let out = aggregate(&dir, &["成功"]);
        assert_eq!(out["missing_checks"], json!(["c1"]), "{label}: {out}");
        assert_eq!(
            out["properties"][0]["is_success"],
            json!(false),
            "{label}: {out}"
        );

        let out = run_checks(&dir, &absent(&dir), narrowed.clone());
        assert!(!dir.join(RECORD).exists(), "{label}: 消していない");
        let skipped = out["skipped"].as_array().unwrap();
        assert!(
            skipped.iter().any(|s| s["check_id"] == "c1"),
            "{label}: {out}"
        );
    }
}

/// 起動しなかった検査の `null` は、今の入力の記録として残る。
#[test]
fn the_record_of_a_check_that_was_never_launched_stays() {
    let dir = state("never-launched", 300);
    run_checks(&dir, &absent(&dir), json!({}));
    let p = record(&dir);
    assert_eq!(
        (&p["verdict"], &p["container"]),
        (&json!("未実行"), &Value::Null)
    );
    let before = fs::read(dir.join(RECORD)).unwrap();
    run_checks(&dir, &absent(&dir), json!({ "adapter": "z3" }));
    assert!(fs::read(dir.join(RECORD)).unwrap() == before);
}

// ---- 偽の実行環境そのもの。取り決めの引数で直接起動する ----

const FAKE_PRINT: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Direct {
    dir: PathBuf,
    rt: Runtime,
    image: &'static str,
}

impl Direct {
    fn new(kind: &str, image: &'static str, tool: &str) -> Self {
        let dir = temp_path("direct");
        fs::create_dir_all(dir.join("work")).unwrap();
        let dir = dir.canonicalize().unwrap();
        let rt = Runtime::with_images(&dir, kind, tool, &format!("{image} {FAKE_PRINT} 1.2.3"));
        Self { dir, rt, image }
    }

    /// 取り決めの `run` の引数。
    fn args(&self, name: &str) -> Vec<String> {
        let (work, result) = (self.dir.join("work"), self.dir.join("result"));
        let _ = fs::remove_dir_all(&result);
        fs::create_dir_all(&result).unwrap();
        let id = |flag: &str| {
            let out = Command::new("id").arg(flag).output().unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let own = if self.rt.exe.ends_with("container") {
            "--progress none"
        } else {
            "--memory-swap 4831838208b --pull never"
        };
        let (w, r) = (work.display(), result.display());
        let own_mounts = match self.image {
            "isabelle" => {
                format!("--volume {w}:{w} --env HOME={w}/home --env USER_HOME={w}/home")
            }
            "lean" | "tlc" | "alloy" | "clingo" => format!("--volume {w}:{w}"),
            _ => String::new(),
        };
        format!(
            "run --rm -i --name {name} --network none --memory 4831838208b {own} \
             --volume {r}:{r} {own_mounts} --user {}:{} loom-{}:{} 30 {r} build x",
            id("-u"),
            id("-g"),
            self.image,
            &FAKE_PRINT[..16],
        )
        .split_whitespace()
        .map(String::from)
        .collect()
    }

    fn call(&self, args: &[String]) -> std::process::Output {
        let mut cmd = Command::new(&self.rt.exe);
        cmd.args(args).output().unwrap()
    }

    fn result(&self, name: &str) -> String {
        fs::read_to_string(self.dir.join("result").join(name)).unwrap_or_default()
    }
}

#[test]
fn the_fake_runtime_follows_the_agreed_launch() {
    for kind in ["docker", "container"] {
        let d = Direct::new(
            kind,
            "isabelle",
            "echo \"$@\"; echo err >&2; env >&2; exit 7",
        );
        let out = d.call(&d.args("n1"));
        assert_eq!(d.rt.violations(), "", "{kind}");
        assert_eq!(out.status.code(), Some(7), "{kind}: {out:?}");
        assert_eq!(String::from_utf8_lossy(&out.stdout), "build x\n");
        assert!(d.result("started").starts_with("at_ms="));
        assert!(d.result("finished").contains("exit_code=7\noom_kill=0\n"));
        assert!(d.result("stderr").starts_with("err\n"));
        assert!(d.result("stderr").contains("PATH=/usr/bin:/bin\n"));
        assert_eq!(d.rt.alive(), [""; 0]);

        let inspect = ["image", "inspect", "loom-isabelle:0123456789abcdef"].map(String::from);
        let out = d.call(&inspect);
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        let labels = if kind == "docker" {
            v[0]["Config"]["Labels"].clone()
        } else {
            v[0]["variants"][2]["config"]["config"]["Labels"].clone()
        };
        assert_eq!(labels["loom.image.fingerprint"], json!(FAKE_PRINT), "{v}");
        assert_eq!(labels["loom.tool.version"], json!("1.2.3"), "{v}");
        let other = ["image", "inspect", "loom-isabelle:ffffffffffffffff"].map(String::from);
        assert_eq!(d.call(&other).status.code(), Some(1));
    }
}

/// client の標準入力がそのまま道具に届き、道具ごとの mount と環境変数で動く。
#[test]
fn the_fake_runtime_gives_the_input_to_the_tool() {
    for image in ["lean", "tlc", "alloy", "clingo", "z3", "check-evidence"] {
        let d = Direct::new("docker", image, "cat; env >&2");
        let args = d.args("n1");
        let input = "{\"text\":\"引用\\r\\n\"}\n\n末尾";
        fs::write(d.dir.join("input"), input).unwrap();
        let stdin = fs::File::open(d.dir.join("input")).unwrap();
        let out = Command::new(&d.rt.exe).args(&args).stdin(stdin).output();
        assert_eq!(d.rt.violations(), "", "{image}");
        assert_eq!(String::from_utf8(out.unwrap().stdout).unwrap(), input);
        assert!(!d.result("stderr").contains("HOME="), "{image}");
        let started = &d.rt.starts()[0];
        assert_eq!(started.image, format!("loom-{image}:{}", &FAKE_PRINT[..16]));
    }
}

#[test]
fn the_fake_runtime_refuses_a_launch_that_breaks_the_agreement() {
    let changes: [(&str, &str, &str); 9] = [
        ("network", "--network none ", ""),
        ("memory", "--memory 4831838208b", "--memory 4294967296b"),
        ("swap", "--memory-swap 4831838208b ", ""),
        ("pull", "--pull never", "--pull always"),
        ("path", "--env HOME=", "--env PATH=/bin --env HOME="),
        ("root", "--user ", "--user 9"),
        ("image", "loom-isabelle:0", "loom-isabelle:1"),
        ("limit", " 30 ", " 0 "),
        ("unknown", "--rm ", "--rm --privileged "),
    ];
    for (label, from, to) in changes {
        let d = Direct::new("docker", "isabelle", "exit 0");
        let line = d.args("n1").join(" ");
        assert!(line.contains(from), "{label}");
        let args: Vec<String> = line
            .replacen(from, to, 1)
            .split_whitespace()
            .map(String::from)
            .collect();
        assert_eq!(d.call(&args).status.code(), Some(125), "{label}");
        assert_ne!(d.rt.violations(), "", "{label}");
        assert!(d.rt.starts().is_empty(), "{label}");
    }
}

/// 実物の image を使うテストは、`make test-<道具>` が選ぶ名前でなければ、普段の実行で失敗する。
#[test]
fn a_test_of_a_real_image_must_have_a_name_that_is_selected() {
    for (adapter, thread, want) in [
        ("z3", "real_z3_proves", true),
        ("z3", "gate::real_z3_proves", true),
        ("z3", "main", true),
        ("z3", "a_found_candidate_is_verified", false),
        ("z3", "real_tlc_proves", false),
        ("z3", "a_real_z3_proves", false),
        ("lean", "real_proves", false),
        ("alloy", "real_alloy_proves", true),
        ("alloy", "real_tlc_proves", false),
        ("clingo", "real_clingo_proves", true),
        ("verus", "real_verus_proves", true),
        ("isabelle", "real_proves", true),
        ("isabelle", "a_theory_is_proved", false),
    ] {
        assert_eq!(is_selected(adapter, thread), want, "{adapter} {thread}");
    }
    // 入口が照合を通す。このテストの名前は選ばれない
    let entered = std::thread::Builder::new()
        .name("a_found_candidate_is_verified".into())
        .spawn(|| common::container::real_image("z3").is_some())
        .unwrap();
    assert!(entered.join().is_err(), "名前を照らしていない");
}

/// 起動の番号を付けた挙動は、その起動だけに効く。上限の指定があれば、入口が道具を止める。
#[test]
fn the_fake_runtime_can_change_one_start_only() {
    let mut d = Direct::new("docker", "z3", "sleep 1; exit 3");
    d.rt =
        d.rt.set_nth(2, "finished", "none")
            .set_nth(3, "entry_limit", "1");
    let mut endings = Vec::new();
    for name in ["n1", "n2", "n3"] {
        let mut args = d.args(name);
        let at = args.iter().position(|a| a == "30").unwrap();
        args[at] = if name == "n3" { "1" } else { "30" }.into();
        if name == "n3" {
            let tool = d.dir.join("runtime/image/tool");
            common::executable::write_executable(&tool, "#!/bin/sh\nsleep 60\n");
        }
        d.call(&args);
        let finished = d.result("finished");
        let line = |key: &str| {
            let found = finished.lines().find(|l| l.starts_with(key));
            found.unwrap_or("-").to_string()
        };
        endings.push([line("exit_code"), line("timed_out")]);
    }
    let want = [
        ["exit_code=3", "timed_out=0"],
        ["-", "-"],
        ["exit_code=137", "timed_out=1"],
    ];
    assert_eq!(endings, want.map(|e| e.map(String::from)));
    assert_eq!(d.rt.violations(), "");
}

/// client を殺してもコンテナは残り、`kill` は道具が始まってから、別のセッションの子ごと止める。
#[test]
fn only_the_kill_command_stops_a_fake_container() {
    let tool = "perl -MPOSIX -e 'POSIX::setsid(); sleep 60' &\necho $! > \"$HOME/../child\"\nwait";
    let d = Direct::new("docker", "isabelle", tool);
    let rt = &d.rt;
    fs::write(d.dir.join("runtime/conf/start_delay_ms"), "700").unwrap();
    fs::create_dir_all(d.dir.join("work/home")).unwrap();
    let mut client = Command::new(&rt.exe).args(d.args("n1")).spawn().unwrap();
    let kill = ["kill", "n1"].map(String::from);
    let wait_for = |what: &str, ready: &dyn Fn() -> bool| {
        let until = Instant::now() + Duration::from_secs(20);
        while !ready() {
            assert!(Instant::now() < until, "{what} を待ちきれない");
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    wait_for("起動", &|| !rt.alive().is_empty());
    assert_eq!(
        d.call(&kill).status.code(),
        Some(1),
        "始まる前には止まらない"
    );
    let child = d.dir.join("work/child");
    wait_for("道具", &|| {
        fs::read_to_string(&child).is_ok_and(|t| t.ends_with('\n'))
    });
    client.kill().unwrap();
    client.wait().unwrap();
    assert_eq!(rt.alive(), ["n1"]);
    assert_eq!(d.call(&kill).status.code(), Some(0));
    assert_eq!(rt.alive(), [""; 0]);
    let pid = fs::read_to_string(&child).unwrap();
    let alive = || {
        let out = Command::new("kill").args(["-0", pid.trim()]).output();
        out.unwrap().status.success()
    };
    wait_for("子の停止", &|| !alive());
    assert_eq!(d.result("finished"), "", "止めたコンテナは記録を書かない");
}
