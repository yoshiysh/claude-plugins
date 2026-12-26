//! `check-evidence`: goal の引用の照合（Lean で証明した検証器）を、コンテナで 1 回動かす。
//! 照合の論理は Lean が正本なので、ここでは道具の答えをそのまま返すことと、使えなかった・終わらなかった理由を分けることだけを見る。
//! 実物の照合は `plugins/loom/lean/check-evidence.test.mjs` が確かめる。
#![cfg(unix)]
mod common;

use common::container::{Envs, Runtime, absent, fingerprint_of, run_with};
use common::lean::{VERSION, install_trap};
use common::{assert_conforms, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

const FIX: &str = r#"{"adapter":"check-evidence"}"#;

fn runtime(dir: &Path, kind: &str, tool: &str) -> Runtime {
    let print = fingerprint_of(&json!({ "adapter": "check-evidence" }));
    Runtime::with_images(
        dir,
        kind,
        tool,
        &format!("check-evidence {print} {VERSION}"),
    )
}

fn input() -> Value {
    json!({ "sources": [{ "id": "request", "version": "v1", "text": "依頼の本文" }],
            "items": [{ "id": "G1", "cites": [{ "source": "request", "version": "v1", "quote": "本文" }] }] })
}

/// 答えか失敗の、ちょうど片方。ローカルの検証器があっても使わない。
fn check(dir: &Path, input: &Value, envs: &Envs) -> Value {
    let (local, trap) = (dir.join("local"), dir.join("local-called"));
    install_trap(&local.join("check-evidence"), &trap);
    let mut envs = envs.clone();
    envs[1].1 = local.display().to_string();
    envs.push((
        "LOOM_EVIDENCE_CHECKER_BIN",
        local.join("check-evidence").display().to_string(),
    ));
    let o = run_with(&["check-evidence"], &input.to_string(), &envs);
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "CheckEvidenceOutput");
    assert_ne!(out["answer"].is_null(), out["failure"].is_null(), "{out}");
    assert!(!trap.exists(), "ローカルの検証器を起こした");
    out
}

fn failure(out: &Value) -> (&str, &str) {
    let of = |key: &str| {
        let value = out["failure"][key].as_str();
        value.unwrap_or_else(|| panic!("失敗でない: {:.200}", out.to_string()))
    };
    (of("code"), of("detail"))
}

/// 道具が自分で終われば、終了コードが何でも、その出力をそのまま返す。client の警告と終了コードは混ぜない。
#[test]
fn whatever_the_tool_answers_is_returned_as_it_is() {
    let dir = temp_path("answers");
    for (i, (exit, stdout, stderr)) in [
        (0, r#"{"ok":true}"#, ""),
        (
            1,
            r#"{"ok":false,"item":"G1","reason":"unknown source"}"#,
            "",
        ),
        (2, "", "Invalid evidence input"),
        (70, "not JSON", "x"),
    ]
    .into_iter()
    .enumerate()
    {
        let tool = format!("cat >/dev/null; echo '{stdout}'; echo '{stderr}' >&2; exit {exit}");
        let kind = ["docker", "container"][i % 2];
        let rt = runtime(&dir.join(exit.to_string()), kind, &tool).set("client_exit", "3");
        let out = check(&dir, &input(), &rt.envs());
        assert_eq!(
            out["answer"],
            json!({ "exit_code": exit, "stdout": format!("{stdout}\n"), "stderr": format!("{stderr}\n") }),
        );
        assert_eq!(rt.starts().len(), 1);
        rt.assert_settled(kind);
    }
}

/// 引用の良し悪しは Lean が決める。空の引用・知らない引用元・改行・引用符も、変えずに渡す。
#[test]
fn the_input_reaches_the_tool_unchanged() {
    let dir = temp_path("input");
    let cite = |source: &str, version: &str, quote: &str| json!({ "source": source, "version": version, "quote": quote });
    let long = "長い本文".repeat(100_000);
    let input = json!({
        "sources": [
            { "id": "request", "version": "v1", "text": "1 行目\r\n\t\"引用符\" \\ '一重' $HOME\u{0}\u{1f600}\n\n" },
            { "id": "spec", "version": "", "text": long },
        ],
        "items": [
            { "id": "G1", "cites": [cite("request", "v1", "1 行目\r\n\t\"引用符\""), cite("missing", "v0", "")] },
            { "id": "AC1.symptom", "cites": [] },
        ],
    });
    let got = dir.join("got");
    let rt = runtime(&dir, "docker", &format!("cat > '{}'", got.display()));
    let out = check(&dir, &input, &rt.envs());
    assert_eq!(out["answer"]["exit_code"], json!(0), "{out}");
    let got: Value = serde_json::from_slice(&fs::read(got).unwrap()).unwrap();
    assert!(got == input, "渡した入力と違う");

    let empty = json!({ "sources": [], "items": [] });
    check(&dir, &empty, &rt.envs());
    rt.assert_settled("input");
}

fn finished(oom_kill: &str) -> String {
    format!(
        "at_ms={{now}}\nexit_code={{exit}}\noom_kill={oom_kill}\ntimed_out=0\npeak_bytes=1\ncpu_ms=1\n"
    )
}

/// 名前、道具、挙動、失敗のコード（空ならどのコードでもよい）。
type Row = (
    &'static str,
    &'static str,
    Vec<(&'static str, String)>,
    &'static str,
);

fn rows() -> Vec<Row> {
    let ok = "cat >/dev/null; echo '{\"ok\":true}'";
    let failed = "cat >/dev/null; echo '{\"ok\":true}'; exit 1";
    vec![
        // 起動の 3 秒も道具の 3.5 秒も、単独なら 5 秒に収まる
        (
            "slow-start-and-tool",
            "sleep 3.5; echo '{\"ok\":true}'",
            vec![("start_delay_ms", "3000".into())],
            "time_limit",
        ),
        (
            "endless",
            "echo '{\"ok\":true}'; exec sleep 60",
            vec![],
            "time_limit",
        ),
        (
            "not-started",
            ok,
            vec![("fail_start", "daemon exploded".into())],
            "runtime_failure",
        ),
        (
            "no-end",
            ok,
            vec![("finished", "none".into())],
            "runtime_failure",
        ),
        (
            "unknown-memory",
            failed,
            vec![("finished", finished("unknown"))],
            "runtime_failure",
        ),
        ("memory", ok, vec![("finished", finished("1"))], "memory"),
        (
            "too-long",
            "cat >/dev/null; head -c 1200000 /dev/zero | tr '\\0' x",
            vec![],
            "",
        ),
    ]
}

/// 終わらなかった照合を、答えにも引用の拒否にもしない。
#[test]
fn a_check_that_did_not_finish_is_a_failure() {
    let dir = temp_path("failures");
    let run = |dir: PathBuf, (label, tool, conf, want): Row| {
        let mut rt = runtime(&dir, "docker", tool);
        for (key, value) in &conf {
            rt = rt.set(key, value);
        }
        let began = Instant::now();
        let out = check(&dir, &input(), &rt.envs());
        assert!(began.elapsed() < Duration::from_secs(30), "{label}");
        let (code, detail) = failure(&out);
        assert!(want.is_empty() || code == want, "{label}: {out}");
        assert!(!detail.is_empty(), "{label}");
        if label == "not-started" {
            assert!(detail.contains("daemon exploded"), "{detail}");
        }
        rt.assert_settled(label);
    };
    thread::scope(|scope| {
        for row in rows() {
            let dir = dir.join(row.0);
            fs::create_dir_all(&dir).unwrap();
            scope.spawn(|| run(dir, row));
        }
    });
}

/// 用意が無いときは、直し方を添えて、image を作らずに返す。
#[test]
fn a_missing_runtime_or_image_is_a_failure_with_the_way_to_fix_it() {
    let dir = temp_path("unready");
    let out = check(&dir, &input(), &absent(&dir));
    let (code, detail) = failure(&out);
    assert_eq!(code, "executable_not_found");
    assert!(detail.contains("container"), "{detail}");

    for mode in ["missing", "down"] {
        let rt = runtime(&dir.join(mode), "docker", "exit 0").set("image", mode);
        let out = check(&dir, &input(), &rt.envs());
        let (code, detail) = failure(&out);
        assert_eq!(code, "dependency_missing", "{mode}");
        assert!(detail.contains(FIX), "{mode}: {detail}");
        assert!(detail.contains("prepare-image"), "{mode}: {detail}");
        assert!(rt.starts().is_empty(), "{mode}");
        assert!(!rt.calls().iter().any(|c| c.starts_with("build ")));
        assert_eq!(rt.violations(), "", "{mode}");
    }
}

#[test]
fn an_input_of_another_shape_is_an_input_error() {
    let dir = temp_path("shape");
    let rt = runtime(&dir, "docker", "exit 0");
    let without = |change: fn(&mut Value)| {
        let mut v = input();
        change(&mut v);
        v.to_string()
    };
    for text in [
        r#"{"items":"#.to_string(),
        "[]".into(),
        without(|v| {
            v.as_object_mut().unwrap().remove("sources");
        }),
        without(|v| v["sources"][0]["text"] = json!(1)),
        without(|v| {
            v["items"][0].as_object_mut().unwrap().remove("cites");
        }),
        without(|v| v["items"][0]["cites"][0]["quote"] = Value::Null),
    ] {
        let o = run_with(&["check-evidence"], &text, &rt.envs());
        assert_eq!(o.code, Some(2), "{text}: {}", o.stderr);
        assert_eq!(o.stdout, "", "{text}");
        assert!(rt.starts().is_empty(), "{text}: 起動した");
    }
}
