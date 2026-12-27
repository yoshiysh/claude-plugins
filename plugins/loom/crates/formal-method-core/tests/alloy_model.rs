//! `check-model` が `alloy` のモデルの入力の形（設計「Alloy の実行」の「入力」と「扱わないもの」）を照らし、
//! `plan-skeleton`・`check-plan` が `query_ref` 1 つだけを検査に渡すこと。
//! 欠陥の key は設計に無いので、拒む例は受ける例から 1 か所だけ変えて、欠陥が出ることで見る。
#![cfg(unix)]
mod common;

use common::alloy::{ALLOY, MODEL, edited};
use common::sole_query::is_accepted;
use serde_json::json;

fn refused_sources(rows: &[(&str, String)]) {
    let rows = rows.iter();
    let rows = rows.map(|(label, source)| (label.to_string(), ALLOY.check_source(source)));
    ALLOY.assert_all_refused(MODEL, rows.collect());
}

/// `MODEL` の `fact` の中の式を替えたもの。
fn with_fact(formula: &str) -> String {
    edited("no n: N | n in n.^d", formula)
}

#[test]
fn a_well_formed_alloy_model_has_no_defect() {
    let mut wrong = Vec::new();
    for (label, source) in [
        ("基準", MODEL.to_string()),
        ("範囲の下限", edited("for 4", "for 1")),
        ("2 桁の範囲", edited("for 4", "for 12")),
        ("CRLF", MODEL.replace('\n', "\r\n")),
        ("末尾に改行が無い", MODEL.trim_end().to_string()),
        (
            "check の後のコメントと空白",
            format!("{MODEL}  // 終わり\n-- x\n/* y */\n\n"),
        ),
        (
            "check の途中のコメント",
            edited("check A", "check /* 対象 */ A"),
        ),
        (
            "コメントの中の、受けない書き方",
            format!(
                "// open util/ordering[N] # 3 \"x\"\n-- run r {{}} for 0\n/* String\n var enum */\n{MODEL}"
            ),
        ),
        (
            "行のコメントの中の /*",
            format!("// /* 始まりではない\n{MODEL}"),
        ),
        (
            "受けない語を一部に含む名前",
            format!(
                "sig Opener, Interval, StringLike, variant, enumerator, runs, summary, modules, always_on {{}}\n{MODEL}"
            ),
        ),
        (
            "整数の道具の名前を一部に含む名前",
            format!("sig maxDepth, nextNode, plus_one, universe, identity {{}}\n{MODEL}"),
        ),
        (
            "式の中の let",
            edited("{ some d }", "{ let e = d | some e }").replace(
                "{ all n: N | n not in n.d }",
                "{ all n: N | let s = n.d | n not in s }",
            ),
        ),
        (
            "いろいろな sig と宣言",
            format!(
                "abstract sig Shape {{}}\nsig Box, Ball extends Shape {{ on: lone N }}\n\
                 one sig Root {{}}\nsig Part in N {{}}\nfun rest[n: N]: set N {{ n.d - n }}\n\
                 pred linked[a, b: N] {{ a in b.*d }}\n{MODEL}"
            ),
        ),
    ] {
        let out = ALLOY.check_source(&source);
        if !is_accepted(&out) {
            wrong.push(format!("{label}: {}", out["defects"]));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// 一部の構造を調べないまま成功になる範囲と、最後の `check` 1 つでない command。
#[test]
fn the_source_ends_with_one_check_over_the_whole_scope() {
    let command = |text: &str| edited("check A for 4", text);
    refused_sources(&[
        ("範囲が 0", command("check A for 0")),
        ("範囲が無い", command("check A")),
        ("負の範囲", command("check A for -1")),
        ("数でない範囲", command("check A for N")),
        ("but", command("check A for 4 but 3 N")),
        ("but exactly", command("check A for 4 but exactly 1 N")),
        ("exactly", command("check A for exactly 4 N")),
        ("種類だけの範囲", command("check A for 4 N")),
        ("expect", command("check A for 4 expect 0")),
        ("ラベル", command("foo: check A for 4")),
        ("check が無い", command("")),
        ("名前の無い check", command("check { some N } for 4")),
        (
            "別の assert の check",
            command("assert B { some N }\ncheck B for 4"),
        ),
        ("check が 2 つ", command("check A for 3\ncheck A for 4")),
        ("前に run", command("run some_edge for 4\ncheck A for 4")),
        ("後に run", command("check A for 4\nrun some_edge for 4")),
        ("後に宣言", command("check A for 4\nsig M {}")),
    ]);
}

#[test]
fn the_assertion_and_the_premise_are_declared_once() {
    let premise = |text: &str| edited("pred some_edge { some d }", text);
    refused_sources(&[
        ("assert が無い", edited("assert A {", "pred A {")),
        (
            "assert が 2 つ",
            edited("assert A {", "assert A { some N }\nassert A {"),
        ),
        ("空の assert", edited("{ all n: N | n not in n.d }", "{ }")),
        (
            "コメントだけの assert",
            edited("{ all n: N | n not in n.d }", "{ /* 後で */ }"),
        ),
        ("前提が無い", premise("")),
        (
            "前提が 2 つ",
            premise("pred some_edge { some d }\npred some_edge { some N }"),
        ),
        ("前提が fun", premise("fun some_edge: set N { N }")),
        ("[] の引数", premise("pred some_edge[n: N] { some n.d }")),
        ("() の引数", premise("pred some_edge(n: N) { some n.d }")),
        ("空の前提", premise("pred some_edge { }")),
        (
            "コメントだけの前提",
            premise("pred some_edge { /* 後で */ }"),
        ),
        (
            "コメントの中の assert",
            edited("assert A { all", "// assert A {}\nassert B { all"),
        ),
        (
            "コメントの中の前提",
            premise("-- pred some_edge { some d }"),
        ),
        (
            "コメントの中の check",
            edited("check A for 4", "/* check A for 4 */"),
        ),
    ]);

    let files = json!({ ALLOY.query: MODEL });
    let mut rows = Vec::new();
    for field in ["alloy_check", "alloy_premise"] {
        for value in ["", "Missing", "A for 4", "前提"] {
            let mut p = ALLOY.property();
            p[field] = json!(value);
            rows.push((
                format!("{field} = {value:?}"),
                ALLOY.check_model(&p, &files),
            ));
        }
    }
    for field in ["alloy_check", "alloy_premise", "query_ref"] {
        let mut p = ALLOY.property();
        p.as_object_mut().unwrap().remove(field);
        rows.push((format!("{field} が無い"), ALLOY.check_model(&p, &files)));
    }
    let mut p = ALLOY.property();
    p["query_ref"] = json!("q/m.txt");
    let renamed = json!({ "q/m.txt": MODEL });
    rows.push((".als でない".into(), ALLOY.check_model(&p, &renamed)));
    let absent = ALLOY.check_model(&ALLOY.property(), &json!({}));
    rows.push(("本文が無い".into(), absent));
    ALLOY.assert_all_refused(MODEL, rows);
}

#[test]
fn numbers_strings_time_and_other_files_are_refused() {
    let mut rows = vec![
        ("Int", format!("sig M {{ w: set Int }}\n{MODEL}")),
        ("#", with_fact("some N implies #N = #d")),
        ("sum", with_fact("some (sum n: N | n)")),
        ("数字", with_fact("1 = 1")),
        ("String", format!("sig M {{ name: String }}\n{MODEL}")),
        ("文字列", with_fact("no \"x\"")),
        ("var の sig", format!("var sig M {{}}\n{MODEL}")),
        ("var の欄", edited("{ d: set N }", "{ var d: set N }")),
        ("'", with_fact("d' = d")),
        (";", with_fact("some N ; some d")),
        ("module", format!("module m\n{MODEL}")),
        ("open", format!("open util/relation\n{MODEL}")),
        ("enum", format!("enum Color {{ Red, Blue }}\n{MODEL}")),
    ];
    for unary in [
        "always",
        "eventually",
        "after",
        "before",
        "historically",
        "once",
    ] {
        rows.push((unary, with_fact(&format!("{unary} some N"))));
    }
    for binary in ["until", "releases", "since", "triggered"] {
        rows.push((binary, with_fact(&format!("some N {binary} some d"))));
    }
    refused_sources(&rows);
}

/// Alloy は `open` が無くても `util/integer` を読む。`univ` と `iden` は整数を含む。
#[test]
fn names_that_reach_the_integers_are_refused() {
    let rows: Vec<(&str, String)> = [
        "max",
        "min",
        "next",
        "prev",
        "nexts",
        "prevs",
        "larger",
        "smaller",
        "add",
        "plus",
        "sub",
        "minus",
        "mul",
        "div",
        "rem",
        "negate",
        "eq",
        "gt",
        "lt",
        "gte",
        "lte",
        "zero",
        "pos",
        "neg",
        "signum",
        "int2elem",
        "elem2int",
        "fun/max",
        "fun/next",
        "integer/max",
        "this/N",
        "univ",
        "iden",
    ]
    .into_iter()
    .map(|name| (name, with_fact(&format!("some {name}"))))
    .collect();
    refused_sources(&rows);
}

/// 波括弧の外の `let` は macro になり、同名の `pred` より先に使われる。
#[test]
fn a_let_outside_the_braces_is_refused() {
    refused_sources(&[
        ("先頭", format!("let some_edge = no none\n{MODEL}")),
        ("引数つき", format!("let same[x] = x\n{MODEL}")),
        (
            "波括弧の本文",
            format!("let some_edge {{ no none }}\n{MODEL}"),
        ),
        (
            "宣言の間",
            edited("check A", "let some_edge = no none\ncheck A"),
        ),
    ]);
}

/// 照合の読み方と Alloy の読み方が食い違うと、照合から漏れた宣言が流れる。
#[test]
fn text_that_could_hide_a_declaration_is_refused() {
    let hidden = "run r {} for 4";
    refused_sources(&[
        ("単独の CR", format!("// 説明\rsig Hidden {{}}\n{MODEL}")),
        ("末尾の単独の CR", format!("{MODEL}\r")),
        ("閉じていないコメント", format!("{MODEL}/* 閉じない\n")),
        ("/*/ は閉じていない", format!("{MODEL}/*/\n")),
        (
            "// を含む /* */ の後",
            format!("/* // */ {hidden}\n{MODEL}"),
        ),
        (
            "入れ子に見えるコメントの後",
            format!("/* /* */ {hidden}\n{MODEL}"),
        ),
        (
            "行のコメントの次の行",
            format!("// /*\n{hidden}\n// */\n{MODEL}"),
        ),
        ("ASCII でない名前", format!("sig 節 {{}}\n{MODEL}")),
        ("全角の空白", edited("assert A", "assert\u{3000}A")),
        ("改行に見える文字", format!("sig M {{}}\u{2028}{MODEL}")),
    ]);
}

#[test]
fn the_plan_gives_an_alloy_check_only_its_query_and_no_mutation() {
    ALLOY.assert_plan_gives_only_the_query(MODEL);
}
