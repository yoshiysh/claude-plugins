//! Alloy の実行（設計「Alloy の実行」）を `run-checks` に通す。偽のコンテナで動く偽の Alloy（実物の receipt を返す）で、
//! 渡す本文・判定・時間の上限・流す前の照合を確かめ、`LOOM_REQUIRE_CONTAINER=1` なら実物の image でも流す（`real_alloy_`）。
#![cfg(unix)]
mod common;

use common::alloy::{ALLOY, MODEL, Stage, edited, receipt, warned};
use common::container::real_image;
use common::sole_query::static_checks;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;

const PREMISE: &str = "loom_premise";

/// 実物の receipt の `commands` を変えたもの。
fn with(name: &str, change: impl FnOnce(&mut Value)) -> Option<String> {
    let mut v = receipt(name);
    change(&mut v["commands"]);
    Some(v.to_string())
}

fn as_is(name: &str) -> Option<String> {
    with(name, |_| ())
}

fn drop_command(commands: &mut Value, name: &str) -> Value {
    commands.as_object_mut().unwrap().remove(name).unwrap()
}

/// 前提の例だけを除く。この形の実物は無いので合成になる。
fn drop_premise_example(commands: &mut Value) {
    let run = commands[PREMISE].as_object_mut().unwrap();
    run.remove("solution").unwrap();
}

struct Row {
    label: &'static str,
    receipt: Option<String>,
    exit: i32,
    verdict: &'static str,
    /// `end.unreadable_output`。設計が決めない行は `None`。
    unreadable: Option<bool>,
}

fn rows() -> Vec<Row> {
    let row = |label, receipt, exit, verdict, unreadable| Row {
        label,
        receipt,
        exit,
        verdict,
        unreadable,
    };
    let answered = |label, receipt, verdict| row(label, receipt, 0, verdict, Some(false));
    let unreadable = |label, receipt| row(label, receipt, 0, "実行失敗", Some(true));
    let failed = |label, receipt, exit| row(label, receipt, exit, "実行失敗", None);
    let ok = receipt("ok.json").to_string();
    vec![
        answered("反例なし・例あり", as_is("ok.json"), "成功"),
        answered("反例・例あり", as_is("counterexample.json"), "反例"),
        answered(
            "反例・例なし",
            with("counterexample.json", drop_premise_example),
            "反例",
        ),
        failed("反例なし・例なし", with("ok.json", drop_premise_example), 0),
        // 読めない receipt
        unreadable("receipt が無い", None),
        unreadable("空", Some(String::new())),
        unreadable("途中で切れた", Some(ok[..ok.len() / 2].into())),
        unreadable("object でない", Some("[]".into())),
        unreadable("commands が無い", Some("{}".into())),
        // 正しい JSON の後の空白なので、途中で切って読むと成功に見える
        unreadable("大きすぎる", Some(ok.clone() + &" ".repeat(8 << 20))),
        // 流した 2 つとちょうど一致しない command
        unreadable("command が無い", with("ok.json", |c| *c = json!({}))),
        unreadable(
            "check が無い",
            with("ok.json", |c| {
                drop_command(c, "A");
            }),
        ),
        unreadable(
            "run が無い",
            with("ok.json", |c| {
                drop_command(c, PREMISE);
            }),
        ),
        unreadable(
            "余分な command",
            with("ok.json", |c| {
                c["B"] = c["A"].clone();
                c["B"]["name"] = json!("B");
            }),
        ),
        unreadable(
            "check の名前が違う",
            with("ok.json", |c| {
                c["B"] = drop_command(c, "A");
                c["B"]["name"] = json!("B");
            }),
        ),
        unreadable(
            "check の本文が違う",
            with("ok.json", |c| c["A"]["source"] = json!("check A for 3")),
        ),
        unreadable(
            "run の本文が違う",
            with("ok.json", |c| {
                c[PREMISE]["source"] = json!("run loom_premise {} for 4");
            }),
        ),
        unreadable(
            "check の種類が違う",
            with("ok.json", |c| c["A"]["type"] = json!("run")),
        ),
        unreadable(
            "run の種類が違う",
            with("ok.json", |c| c[PREMISE]["type"] = json!("check")),
        ),
        // 0 以外の終了コードは、receipt の中身によらない
        failed("解けずに落ちた check（実測）", as_is("unsolved.json"), 1),
        failed("終了コード 1 と反例", as_is("counterexample.json"), 1),
        failed("構文の誤り", None, 1),
        failed("止められた", as_is("ok.json"), 137),
    ]
}

/// 判定の表の各行。`成功` は、終了コード 0 で、反例が無く、前提の例がある行だけ。
#[test]
fn the_exit_code_and_the_receipt_decide_the_verdict_together() {
    let mut wrong = Vec::new();
    for row in rows() {
        let label = row.label;
        let s = Stage::new("row", MODEL);
        s.reply(row.receipt.as_deref(), &format!("exit {}", row.exit));
        let rt = s.container();
        s.run(&rt.envs());
        let r = s.record();
        let violated = row.verdict == "反例";
        // 反例は、違反した構造の要素を持つ
        let shown = r["counterexample"].to_string().contains("N$");
        let unreadable = &r["end"]["unreadable_output"];
        if r["verdict"] != row.verdict
            || row.unreadable.is_some_and(|want| *unreadable != want)
            || shown != violated
            || r["counterexample"].is_null() == violated
        {
            wrong.push(format!("{label}: {r}"));
        }
        assert_eq!(rt.starts().len(), 1, "{label}: 1 回の起動で流す");
        rt.assert_settled(label);
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

#[test]
fn the_record_keeps_the_receipt_and_says_what_the_premise_showed() {
    let s = Stage::new("kept", MODEL);
    s.run(&s.container().envs());
    let r = s.record();
    assert_eq!(r["verdict"], json!("成功"), "{r}");
    for want in ["前提", "切り取り", "検出能力は未確認"] {
        assert!(static_checks(&r).contains(want), "{want}: {r}");
    }
    let path = r["evidence_paths"][0].as_str().unwrap();
    let kept: Value = serde_json::from_slice(&fs::read(s.dir.join(path)).unwrap()).unwrap();
    assert!(kept["commands"][PREMISE].is_object(), "{kept}");

    let s = Stage::new("no-example", MODEL);
    s.reply(with("ok.json", drop_premise_example).as_deref(), "exit 0");
    s.run(&s.container().envs());
    let r = s.record();
    assert!(static_checks(&r).contains("前提"), "理由が無い: {r}");
}

/// 警告は終了コードにも receipt にも表れず、標準エラーにだけ出る。
#[test]
fn a_warning_of_alloy_turns_a_success_into_a_failure_with_a_reason() {
    for err in ["warning.err", "warnings.err"] {
        for (name, verdict) in [("ok.json", "実行失敗"), ("counterexample.json", "反例")] {
            let s = Stage::new("warned", MODEL);
            s.reply(as_is(name).as_deref(), &warned(err));
            s.run(&s.container().envs());
            let r = s.record();
            assert_eq!(r["verdict"], json!(verdict), "{err} {name}: {r}");
            let found = !r["counterexample"].is_null();
            assert_eq!(found, verdict == "反例", "{err} {name}: {r}");
            if !found {
                assert!(static_checks(&r).contains("警告"), "{err}: {r}");
            }
        }
    }
    // 警告の無い実行でも、標準エラーは空でない（実測）
    let s = Stage::new("not-warned", MODEL);
    let usual = "echo '[main] ERROR kodkod.solvers.api.NativeCode - findPlatform unknown' >&2\n\
                 echo '00. check A                        0       UNSAT' >&2; exit 0";
    s.reply(as_is("ok.json").as_deref(), usual);
    s.run(&s.container().envs());
    assert_eq!(s.record()["verdict"], json!("成功"));
}

/// `check` の名前が足す `run` と同じだと、receipt に `run` しか残らない（実測）。
#[test]
fn an_assertion_named_like_the_added_run_is_never_a_success() {
    let source = MODEL
        .replace("assert A", "assert loom_premise")
        .replace("check A", "check loom_premise");
    let s = Stage::new("same-name", &source);
    let mut p = ALLOY.property();
    p["alloy_check"] = json!(PREMISE);
    s.write_model(&p);
    let only_run = with("ok.json", |c| {
        drop_command(c, "A");
    });
    s.reply(only_run.as_deref(), "exit 0");
    let out = s.run(&s.container().envs());
    s.assert_no_success("", &out);
}

/// 流すのは、コメントを空白に替えた本文と、全ての種類と前提を求める同じ範囲の `run`。
#[test]
fn the_launched_text_has_no_comments_and_asks_for_every_signature() {
    let model = edited("for 4", "for 7");
    let source = format!(
        "// 図形 sig Ghost {{}}\nabstract sig Shape {{}}\nsig Box, Ball extends Shape {{}} -- 箱\n\
         /* sig Ghost {{}} */ one sig Root {{}}\nsig Part in N {{}}\n{model}"
    );
    let s = Stage::new("launched", &source);
    s.run(&s.container().envs());
    assert_eq!(s.record()["verdict"], json!("成功"));

    let ran = s.passed("ran.als");
    let (body, run) = ran.split_once("run loom_premise").expect(&ran);
    let text = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ");
    let kept = format!(
        "abstract sig Shape {{}} sig Box, Ball extends Shape {{}} one sig Root {{}} \
         sig Part in N {{}} {model}"
    );
    assert_eq!(text(body), text(&kept), "コメントのほかを変えた");
    assert!(text(run).ends_with("for 7"), "{run}");
    let asked: BTreeSet<&str> = run
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .collect();
    for name in ["N", "Shape", "Box", "Ball", "Root", "Part", "some_edge"] {
        assert!(asked.contains(name), "{name} を求めない: {run}");
    }

    let args = s.passed("args");
    let args: Vec<&str> = args.split_whitespace().collect();
    let spec = *args.last().unwrap();
    let out = spec.replace("/model.als", "/out");
    assert!(spec.ends_with("/model.als"), "{spec}");
    let want = ["exec", "-s", "sat4j", "-t", "json", "-o", &out, spec];
    assert!(args.ends_with(&want), "{args:?}");
    // TLC と同じ heap（4 GiB の 3/4）
    assert!(args.contains(&"-Xmx3221225472"), "{args:?}");
    assert!(args.contains(&"-XX:+ExitOnOutOfMemoryError"), "{args:?}");
}

/// heap の枯渇は、終了コード 3 と JVM の行がそろったときだけ記録する。
#[test]
fn an_exhausted_heap_is_recorded_as_a_memory_limit() {
    let said = "echo 'Terminating due to java.lang.OutOfMemoryError: Java heap space'; exit 3";
    let hit = json!({ "detected_by": "道具", "limit_bytes": 3_221_225_472_u64 });
    for (then, want) in [(said, hit), ("exit 3", Value::Null)] {
        let s = Stage::new("heap", MODEL);
        s.reply(None, then);
        s.run(&s.container().envs());
        let r = s.record();
        assert_eq!(r["verdict"], json!("実行失敗"), "{then}: {r}");
        assert_eq!(r["performance"]["memory_limit_hit"], want, "{then}: {r}");
    }
}

#[test]
fn the_time_limit_of_the_check_stops_alloy() {
    let s = Stage::new("limit", MODEL);
    // 止める前に、成功に見える receipt がある
    s.reply(as_is("ok.json").as_deref(), "sleep 20");
    s.assert_stopped_by_the_time_limit(&s.container());
}

/// `check-model` の後で変わった入力は、流す前に照らし直す。形を外れたら流さず、前の成功も残さない。
#[test]
fn an_input_changed_after_check_model_is_checked_again_before_the_launch() {
    type Change = fn(&Stage);
    let refused: [(&str, Change); 5] = [
        ("scope", |s| s.write_source(&edited("for 4", "for 0"))),
        ("command", |s| {
            s.write_source(&edited("check A", "run some_edge for 4\ncheck A"));
        }),
        ("string", |s| {
            s.write_source(&format!("sig M {{ name: String }}\n{MODEL}"));
        }),
        ("premise", |s| {
            let mut p = ALLOY.property();
            p["alloy_premise"] = json!("missing");
            s.write_model(&p);
        }),
        ("extra-input", |s| s.add_input()),
    ];
    for (label, change) in refused {
        let s = Stage::new(label, MODEL);
        s.assert_refused_after(label, &s.container(), || change(&s));
    }

    // 形を満たす変更は、新しい本文で流し直す
    let s = Stage::new("still-good", MODEL);
    let rt = s.container();
    s.run(&rt.envs());
    s.write_source(&edited("for 4", "for 5"));
    let out = s.run(&rt.envs());
    assert_eq!(out["executed"][0]["verdict"], json!("成功"), "{out}");
    assert!(s.passed("ran.als").contains("check A for 5"));
}

#[test]
fn without_the_image_the_check_is_not_run_and_no_other_verifier_takes_its_place() {
    Stage::new("no-image", MODEL).assert_not_run_without_the_image();
}

// ---- 実物 ----

/// 途中と後ろにコメントがある `check` で、receipt の本文との照合も実物に通す。
#[test]
fn real_alloy_proves_a_correct_model() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let commented = format!(
        "// 依存に閉路が無い\nabstract sig Shape {{}}\nsig Box, Ball extends Shape {{ on: lone N }}\n\
         sig Part in N {{}} -- 一部\n{} // 終わり\n",
        edited("check A for", "check /* 対象 */ A for").trim_end()
    );
    for (label, source) in [("最小", MODEL), ("コメントと種類", &commented)] {
        let s = Stage::new("real-ok", source);
        s.run(&real.envs);
        let r = s.record();
        assert_eq!(r["verdict"], json!("成功"), "{label}: {r}");
    }
}

#[test]
fn real_alloy_finds_a_counterexample() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let s = Stage::new("real-cex", &edited("no n: N | n in n.^d", "some N"));
    s.run(&real.envs);
    let r = s.record();
    assert_eq!(r["verdict"], json!("反例"), "{r}");
    assert!(r["counterexample"].to_string().contains("N$"), "{r}");
}

/// `check` だけなら反例なしになる、何も示していないモデル。
#[test]
fn real_alloy_never_accepts_a_premise_that_cannot_hold() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let acyclic = "no n: N | n in n.^d";
    for (label, source) in [
        ("矛盾する fact", edited(acyclic, "some N and no N")),
        (
            "成り立たない前提",
            edited("{ some d }", "{ some n: N | n in n.d }"),
        ),
        (
            "要素を作れない種類",
            format!("sig M {{}}\nfact {{ no M }}\n{MODEL}"),
        ),
        // 前提は空の構造で満たせる
        (
            "空だけの構造",
            edited(acyclic, "no N").replace("{ some d }", "{ no d }"),
        ),
    ] {
        let s = Stage::new("real-vacuous", &source);
        s.run(&real.envs);
        let r = s.record();
        assert_eq!(r["verdict"], json!("実行失敗"), "{label}: {r}");
        assert!(static_checks(&r).contains("前提"), "{label}: {r}");
    }
}

/// 静的な照合を通り、Alloy が誤りにするモデル。
#[test]
fn real_alloy_never_accepts_a_model_with_an_error() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let recursive = format!("fun f[n: N]: set N {{ n + f[n.d] }}\n{MODEL}");
    for (label, source) in [
        ("構文", edited("no n: N | n in n.^d", "no n: | n in")),
        ("無い名前", edited("no n: N | n in n.^d", "no Missing")),
        // `check` を解けずに落ち、receipt は反例なしに見える
        (
            "再帰する fun",
            recursive.replace("n not in n.d }", "n in f[n] }"),
        ),
    ] {
        let s = Stage::new("real-error", &source);
        s.run(&real.envs);
        let r = s.record();
        assert_eq!(r["verdict"], json!("実行失敗"), "{label}: {r}");
        assert!(r["counterexample"].is_null(), "{label}: {r}");
    }
}

/// 型の上で常に空の式を、常に成り立つ形で調べるモデル。
#[test]
fn real_alloy_never_accepts_a_model_with_a_warning() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let source = format!("sig M {{}}\n{MODEL}").replace("n not in n.d }", "no (n & M) }");
    let s = Stage::new("real-warning", &source);
    s.run(&real.envs);
    let r = s.record();
    assert_eq!(r["verdict"], json!("実行失敗"), "{r}");
    assert!(static_checks(&r).contains("警告"), "{r}");
}

/// 本文に文字列が無いと `String` は空で、それを持つ要素も作れない。照合が止めれば Alloy には届かない。
#[test]
fn real_alloy_never_accepts_a_model_with_strings() {
    let Some(real) = real_image("alloy") else {
        return;
    };
    let source = format!("sig M {{ name: one String }}\n{MODEL}");
    let s = Stage::new("real-string", &source);
    let out = s.run(&real.envs);
    s.assert_no_success("", &out);
}
