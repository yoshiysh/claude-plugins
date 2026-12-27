//! clingo の実行（設計「clingo の実行」）を `run-checks` に通す。偽のコンテナで動く偽の clingo（実物の出力を返す）で、
//! 渡す本文・判定・時間の上限・流す前の照合を確かめ、`LOOM_REQUIRE_CONTAINER=1` なら実物の image でも流す（`real_clingo_`）。
#![cfg(unix)]
mod common;

use common::clingo::{CLINGO, MODEL, Stage, edited, fixture};
use common::container::real_image;
use common::sole_query::static_checks;
use serde_json::{Value, json};

/// 実物の出力の、答えの並びを変えたもの。
fn with_answers(name: &str, change: impl FnOnce(&mut Vec<Value>)) -> String {
    let mut out: Value = serde_json::from_str(&fixture(name)).unwrap();
    change(out["Call"][0]["Witnesses"].as_array_mut().unwrap());
    out.to_string()
}

/// `n` 番目の答えに述語を足したもの。
fn with_atom(n: usize, atom: &str) -> String {
    with_answers("good.json", |a| {
        a[n]["Value"].as_array_mut().unwrap().push(json!(atom));
    })
}

struct Row {
    label: &'static str,
    out: String,
    err: String,
    exit: i32,
    verdict: &'static str,
    /// 読めない出力とする行。
    unreadable: bool,
    /// `static_checks` に残る語。
    reason: &'static str,
}

fn rows() -> Vec<Row> {
    let row = |label, out: String, exit, verdict| Row {
        label,
        out,
        err: String::new(),
        exit,
        verdict,
        unreadable: false,
        reason: "",
    };
    let answered = |label, out, verdict| row(label, out, 30, verdict);
    let unreadable = |label, out: String| Row {
        unreadable: true,
        ..row(label, out, 30, "実行失敗")
    };
    let failed = |label, name: &str, exit| row(label, fixture(name), exit, "実行失敗");
    let good = fixture("good.json");
    vec![
        answered("違反なし・例で違反", good.clone(), "成功"),
        answered(
            "答えの順が逆",
            with_answers("good.json", |a| a.reverse()),
            "成功",
        ),
        answered("違反・例で違反", fixture("viol.json"), "反例"),
        answered(
            "違反・例では違反なし",
            with_answers("viol.json", |a| a[1]["Value"] = json!(["loom_example"])),
            "反例",
        ),
        Row {
            reason: "例",
            ..answered("例でも違反なし", fixture("nobase.json"), "実行失敗")
        },
        Row {
            err: fixture("undef.err"),
            reason: "標準エラー",
            ..answered("標準エラーあり", good.clone(), "実行失敗")
        },
        Row {
            err: fixture("undef.err"),
            ..answered("違反と標準エラー", fixture("viol.json"), "反例")
        },
        // 読めない出力
        unreadable("空", String::new()),
        unreadable("途中で切れた", good[..good.len() / 2].into()),
        unreadable("object でない", "[]".into()),
        unreadable("答えの欄が無い", "{}".into()),
        // 正しい JSON の後の空白なので、途中で切って読むと成功に見える。共通の上限で止まる
        Row {
            unreadable: true,
            ..answered("大きすぎる", good.clone() + &" ".repeat(8 << 20), "未実行")
        },
        unreadable("答えが無い", with_answers("good.json", Vec::clear)),
        unreadable(
            "例を足さない答えだけ",
            with_answers("good.json", |a| a.truncate(1)),
        ),
        unreadable(
            "例を足した答えだけ",
            with_answers("good.json", |a| {
                a.remove(0);
            }),
        ),
        unreadable(
            "答えが 3 つ",
            with_answers("good.json", |a| a.push(a[0].clone())),
        ),
        unreadable(
            "例を足さない答えが 2 つ",
            with_answers("good.json", |a| a[1] = a[0].clone()),
        ),
        unreadable(
            "例を足した答えが 2 つ",
            with_answers("good.json", |a| a[0] = a[1].clone()),
        ),
        unreadable("知らない述語", with_atom(0, "reach(a,b)")),
        unreadable("違反の名前で始まる別の述語", with_atom(0, "badly(a)")),
        unreadable("例を足した答えの、知らない述語", with_atom(1, "dep(p,q)")),
        // 30 以外は、出力の中身によらない
        Row {
            err: fixture("var.err"),
            ..failed("構文の誤り", "var.json", 65)
        },
        failed("途中で終わった", "good.json", 10),
        failed("終了コード 0", "good.json", 0),
        failed("終了コード 10 と違反", "viol.json", 10),
        failed("メモリ不足", "good.json", 33),
        failed("止められた", "good.json", 137),
    ]
}

/// 判定の表の各行。`成功` は、最後まで調べ、例を足したときだけ違反が起き、標準エラーが空の行だけ。
#[test]
fn the_exit_code_and_the_two_answers_decide_the_verdict_together() {
    let mut wrong = Vec::new();
    for row in rows() {
        let label = row.label;
        let s = Stage::new("row", MODEL);
        s.reply(&row.out, &row.err, &format!("exit {}", row.exit));
        let rt = s.container();
        s.run(&rt.envs());
        let r = s.record();
        let violated = row.verdict == "反例";
        if r["verdict"] != row.verdict
            || row.unreadable && r["end"]["unreadable_output"] != json!(true)
            || r["counterexample"].is_null() == violated
            || !static_checks(&r).contains(row.reason)
        {
            wrong.push(format!("{label}: {r}"));
        }
        assert_eq!(rt.starts().len(), 1, "{label}: 1 回の起動で流す");
        rt.assert_settled(label);
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// 反例は、例を足さない答えの違反だけを写す。`成功` は、確かめたことと確かめていないことを書く。
#[test]
fn the_record_shows_the_derived_violations_and_what_was_not_checked() {
    let s = Stage::new("violated", MODEL);
    s.reply(&fixture("viol.json"), "", "exit 30");
    s.run(&s.container().envs());
    let mut found = s.record()["counterexample"].clone();
    assert_eq!(found["status"], json!("clingo の反例"), "{found}");
    assert_eq!(found["violated"], json!("bad"), "{found}");
    let derived = found["derived"].as_array_mut().unwrap();
    derived.sort_by_key(Value::to_string);
    assert_eq!(*derived, [json!("bad(a)"), json!("bad(b)")]);

    let s = Stage::new("kept", MODEL);
    s.run(&s.container().envs());
    let r = s.record();
    for want in ["違反の例", "切り取り", "変異", "検出能力は未確認"] {
        assert!(static_checks(&r).contains(want), "{want}: {r}");
    }
}

/// 流すのは、コメントを空白に替えた本文の末尾に、選択・例の規則・`#show` だけを足したもの。
#[test]
fn the_launched_text_has_no_comments_and_ends_with_the_example() {
    let bare = edited("bad(X) :- reach(X,X).", "bad :- reach(X,X).");
    for (model, show) in [(MODEL, "#showbad/1."), (&bare, "#showbad/0.")] {
        // 最後のコメントに改行が無くても、足す行を飲み込まない
        let source = format!("% 依存 ghost(a).\n{} % 終わり", model.trim_end());
        let s = Stage::new("launched", &source);
        s.run(&s.container().envs());
        let ran: String = s.passed("ran.lp").split_whitespace().collect();
        let kept: String = model.split_whitespace().collect();
        let mut tail = ran
            .strip_prefix(&kept)
            .unwrap_or_else(|| panic!("コメントのほかを変えた: {ran}"))
            .to_string();
        for want in [
            "{loom_example}.",
            "dep(p,q):-loom_example.",
            "dep(q,p):-loom_example.",
            show,
            "#showloom_example/0.",
        ] {
            assert_eq!(tail.matches(want).count(), 1, "{want}: {ran}");
            tail = tail.replacen(want, "", 1);
        }
        assert_eq!(tail, "", "ほかの文を足した: {ran}");

        let args = s.passed("args");
        let args: Vec<&str> = args.split_whitespace().collect();
        let [out, warn, all, spec] = args[..] else {
            panic!("{args:?}")
        };
        assert_eq!([out, warn, all], ["--outf=2", "--warn=all", "0"]);
        assert!(spec.ends_with("/model.lp"), "{spec}");
    }
}

#[test]
fn the_time_limit_of_the_check_stops_clingo() {
    let s = Stage::new("limit", MODEL);
    // 止める前に、成功に見える出力がある
    s.reply(&fixture("good.json"), "", "sleep 20");
    s.assert_stopped_by_the_time_limit(&s.container());
}

/// `check-model` の後で変わった入力は、流す前に照らし直す。
#[test]
fn an_input_changed_after_check_model_is_checked_again_before_the_launch() {
    type Change = fn(&Stage);
    let refused: [(&str, Change); 4] = [
        ("source", |s| {
            s.write_source(&format!("{MODEL}:- dep(X,X).\n"))
        }),
        ("second-rule", |s| {
            s.write_source(&format!("{MODEL}bad(X) :- dep(X,X).\n"));
        }),
        ("example", |s| {
            let mut p = CLINGO.property();
            p["clingo_example"] = json!("reach(p,p).");
            s.write_model(&p);
        }),
        ("extra-input", |s| s.add_input()),
    ];
    for (label, change) in refused {
        let s = Stage::new(label, MODEL);
        s.assert_refused_after(label, &s.container(), || change(&s));
    }
}

#[test]
fn without_the_image_the_check_is_not_run_and_no_other_verifier_takes_its_place() {
    Stage::new("no-image", MODEL).assert_not_run_without_the_image();
}

// ---- 実物 ----

/// 事実が 2 つに分かれて残り、例外が効くモデル。
const EXCEPTIONS: &str = "% 例外: vip は免除\nuser(u). user(v). no_mfa(v). vip(v).
exempt(U) :- vip(U).
bad(U) :- user(U), no_mfa(U), not exempt(U). % 終わり";

#[test]
fn real_clingo_accepts_correct_rules_and_finds_a_violation() {
    let Some(real) = real_image("clingo") else {
        return;
    };
    let cyclic = edited("dep(a,b).", "dep(a,b). dep(b,a).");
    // 例外の事実を消すと、v が違反になる
    let unexempt = EXCEPTIONS.replace("vip(v).", "vip(u).");
    let mfa = "user(z). no_mfa(z).";
    let dep = "dep(p,q). dep(q,p).";
    for (label, source, example, derived) in [
        ("到達", MODEL, dep, &[][..]),
        ("例外つき", EXCEPTIONS, mfa, &[]),
        ("閉路", &cyclic, dep, &["bad(a)", "bad(b)"]),
        ("例外が無い", &unexempt, mfa, &["bad(v)"]),
    ] {
        let s = Stage::new("real", source);
        let mut p = CLINGO.property();
        p["clingo_example"] = json!(example);
        s.write_model(&p);
        s.run(&real.envs);
        let mut r = s.record();
        if derived.is_empty() {
            assert_eq!(r["verdict"], json!("成功"), "{label}: {r}");
        } else {
            assert_eq!(r["verdict"], json!("反例"), "{label}: {r}");
            let found = r["counterexample"]["derived"].as_array_mut().unwrap();
            found.sort_by_key(Value::to_string);
            assert_eq!(json!(found), json!(derived), "{label}");
        }
    }
}

/// どれも違反は導かれないので、確かめを省くと成功に見える。
#[test]
fn real_clingo_never_accepts_rules_that_show_nothing() {
    let Some(real) = real_image("clingo") else {
        return;
    };
    for (label, source, reason) in [
        (
            "基底の書き忘れ",
            edited("reach(X,Y) :- dep(X,Y).\n", ""),
            "例",
        ),
        (
            "述語の書き誤り",
            edited(
                "bad(X) :- reach(X,X).",
                "bad(X) :- reach(X,X), not exmpt(X).",
            ),
            "標準エラー",
        ),
    ] {
        let s = Stage::new("real-nothing", &source);
        s.run(&real.envs);
        let r = s.record();
        assert_eq!(r["verdict"], json!("実行失敗"), "{label}: {r}");
        assert!(static_checks(&r).contains(reason), "{label}: {r}");
    }
}

/// 頭の変数が条件に無い規則は、書き方の決まりには合うが、clingo が終了コード 65 で拒む。
#[test]
fn real_clingo_never_accepts_a_rule_it_cannot_ground() {
    let Some(real) = real_image("clingo") else {
        return;
    };
    let source = edited("bad(X) :- reach(X,X).", "bad(X) :- reach(Y,Y).");
    let s = Stage::new("real-unsafe", &source);
    let out = s.run(&real.envs);
    s.assert_no_success("unsafe", &out);
}
