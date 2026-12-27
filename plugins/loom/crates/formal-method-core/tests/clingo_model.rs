//! `check-model` が `asp` のモデルの入力の形（設計「clingo の実行」の「入力」）を照らし、
//! `plan-skeleton`・`check-plan` が `query_ref` 1 つだけを検査に渡すこと。
//! 拒む例は受ける例から 1 か所だけ変える。欠陥の key は、頭の `clingo-` と性質の id だけを見る。
#![cfg(unix)]
mod common;

use common::clingo::{CLINGO, MODEL, edited};
use common::sole_query::is_accepted;
use serde_json::{Value, json};

/// 基準の下で全ての行が拒まれ、欠陥が clingo の照合のもの。
fn assert_refused(rows: Vec<(String, Value)>) {
    for (label, out) in &rows {
        for d in out["defects"].as_array().unwrap() {
            let key = d["key"].as_str().unwrap();
            assert!(key.starts_with("clingo-"), "{label}: {key}");
        }
    }
    CLINGO.assert_all_refused(MODEL, rows);
}

fn refused_sources(rows: &[(&str, String)]) {
    let rows = rows.iter();
    let rows = rows.map(|(label, source)| (label.to_string(), CLINGO.check_source(source)));
    assert_refused(rows.collect());
}

/// `MODEL` の後に `text` を足したもの。
fn added(text: &str) -> String {
    format!("{MODEL}{text}\n")
}

/// 本文・違反の述語・違反の例を替えた `check-model`。
fn check(source: &str, violation: &str, example: &str) -> Value {
    let mut p = CLINGO.property();
    p["clingo_violation"] = json!(violation);
    p["clingo_example"] = json!(example);
    CLINGO.check_model(&p, &json!({ CLINGO.query: source }))
}

#[test]
fn facts_and_rules_with_their_example_are_accepted() {
    let permissions = "role(alice,admin). role(bob,viewer).\ngrants(admin,delete).\n\
         can(U,P) :- role(U,R), grants(R,P).\nbad(U) :- can(U,delete), can(U,approve).\n";
    let exceptions = "user(u). user(v). no_mfa(v). vip(v).\nexempt(U) :- vip(U).\n\
         bad(U) :-\n  user(U), no_mfa(U),\n  not exempt(U).\n";
    let dep = "dep(p,q). dep(q,p).";
    let mut wrong = Vec::new();
    for (label, source, violation, example) in [
        ("到達", MODEL, "bad", dep),
        (
            "権限",
            permissions,
            "bad",
            "role(eve,root). grants(root,delete). grants(root,approve).",
        ),
        ("例外つき", exceptions, "bad", "user(z). no_mfa(z)."),
        (
            "= と != と何でもよい値",
            "own(a,b).\nbad(X) :- own(X,Y), own(Z,_), X = Z, Y != b.\n",
            "bad",
            "own(p,q).",
        ),
        (
            "引数の無い述語",
            "on.\nbad :- off, not on.\noff :- broken(_).\nbroken(a).\n",
            "bad",
            "broken(z).",
        ),
        (
            "数の端",
            "level(a,0). level(b,999999999).\nbad(X) :- level(X,7).\n",
            "bad",
            "level(z,7).",
        ),
        (
            "名前の一部だけが決まった語",
            "nothing(a). not_ok(a). loom_examples(a). aB_1(a).\nbad(X1) :- nothing(X1), not_ok(X1), aB_1(X1), not loom_examples(X1).\n",
            "bad",
            "nothing(z). not_ok(z). aB_1(z).",
        ),
        ("CRLF", &MODEL.replace('\n', "\r\n"), "bad", dep),
        ("末尾に改行が無い", MODEL.trim_end(), "bad", dep),
        (
            "コメントの中の、受けない書き方",
            &format!("% #show \"x\". {{ a }} :- X+1. 例\n{MODEL}% 終わり"),
            "bad",
            dep,
        ),
        ("改行のある例", MODEL, "bad", "dep(p,q).\ndep(q,p).\n"),
    ] {
        let out = check(source, violation, example);
        if !is_accepted(&out) {
            wrong.push(format!("{label}: {}", out["defects"]));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

#[test]
fn everything_but_plain_facts_and_rules_is_refused() {
    let rows = [
        // 計算・大小の比較・範囲
        "far(Z) :- dep(X,Y), Z = X+1.",
        "far(Z) :- dep(X,Y), Z = X-1.",
        "far(X*2) :- dep(X,Y).",
        "far(X) :- dep(X,Y), X < 3.",
        "far(X) :- dep(X,Y), X > 3.",
        "far(X) :- dep(X,Y), X <= 3.",
        "far(X) :- dep(X,Y), X >= 3.",
        "far(X) :- dep(X,Y), X == Y.",
        "level(1..9).",
        // 引数の中の括弧
        "deep(f(X)) :- dep(X,Y).",
        "deep(f(a)).",
        "deep((a,b)).",
        // 規則でない形
        ":- dep(X,X).",
        "{ pick(a) }.",
        "pick(X) : dep(X,Y).",
        "pick(X) ; drop(X) :- dep(X,Y).",
        "pick(a) | drop(a).",
        "pick(X), drop(X) :- dep(X,Y).",
        "pick(X) :- dep(X,Y) ; dep(Y,X).",
        "pick(X) :- dep(X,Y) : dep(Y,X).",
        "pick(a;b).",
        "not pick(X) :- dep(X,Y).",
        "-pick(a).",
        "pick(X) :- dep(X,Y), not not dep(Y,X).",
        "#show dep/2.",
        "#const n = 3.",
        "#include \"other.lp\".",
        // 字句
        "name(\"a\").",
        "%* pick(a). *%",
        "pick(_x).",
        "_pick(a).",
        "Pick(a).",
        "not(a).",
        "pick(not).",
        "pick(X) :- dep(X,_y).",
        "pick(1000000000).",
        "pick(007).",
        "pick(0x1f).",
        "pick(@f).",
        "loom_example.",
        "pick(X) :- dep(X,Y), not loom_example.",
        "節(a).",
        "pick(a).\u{3000}",
        // 終わっていない文
        "pick(a",
        "pick(a.",
        "pick a).",
        "pick(a)",
        "pick(X) :- dep(X,Y)",
        "pick(X) :- .",
        "pick(X) :- dep(X,Y), .",
        "pick().",
        "pick(a,).",
        ".",
    ];
    let mut sources: Vec<(&str, String)> = rows.map(|r| (r, added(r))).into();
    // CR は clingo の改行かもしれず、コメントの終わりが食い違う
    sources.push(("単独の CR", format!("% 説明\rhidden(a).\n{MODEL}")));
    sources.push(("末尾の単独の CR", format!("{MODEL}\r")));
    refused_sources(&sources);
}

/// 戻らなければ、答えは必ずちょうど 1 つになる。引数の数は区別しない。
#[test]
fn a_negation_that_comes_back_to_itself_is_refused() {
    refused_sources(&[
        (
            "2 つの規則",
            added("on(X) :- dep(X,Y), not off(X).\noff(X) :- dep(X,Y), not on(X)."),
        ),
        ("自分", added("on(X) :- dep(X,Y), not on(Y).")),
        (
            "間に否定の無い規則",
            added("on(X) :- dep(X,Y), not off(X).\noff(X) :- mid(X).\nmid(X) :- on(X)."),
        ),
        (
            "引数の数が違う",
            added("on(X) :- dep(X,Y), not on(X,Y).\non(X,Y) :- on(X), dep(X,Y)."),
        ),
    ]);
}

#[test]
fn the_violation_is_the_head_of_exactly_one_rule_with_conditions() {
    let rule = "bad(X) :- reach(X,X).";
    refused_sources(&[
        ("無い", edited(rule, "")),
        ("事実だけ", edited(rule, "bad(a).")),
        ("コメントの中", edited(rule, "% bad(X) :- reach(X,X).")),
        ("規則が 2 つ", added("bad(X) :- dep(X,X).")),
        ("事実もある", added("bad(z).")),
        ("空の本文", String::new()),
    ]);
    let example = "dep(p,q). dep(q,p).";
    let names = ["", "missing", "dep", "bad/1", "bad(X)", "Bad", "違反"];
    let mut rows: Vec<(String, Value)> = names
        .map(|name| (format!("述語 {name:?}"), check(MODEL, name, example)))
        .into();
    for field in ["clingo_violation", "clingo_example", "query_ref"] {
        let mut p = CLINGO.property();
        p.as_object_mut().unwrap().remove(field);
        let out = CLINGO.check_model(&p, &json!({ CLINGO.query: MODEL }));
        rows.push((format!("{field} が無い"), out));
    }
    let mut p = CLINGO.property();
    p["query_ref"] = json!("q/m.txt");
    let renamed = CLINGO.check_model(&p, &json!({ "q/m.txt": MODEL }));
    rows.push((".lp でない".into(), renamed));
    let absent = CLINGO.check_model(&CLINGO.property(), &json!({}));
    rows.push(("本文が無い".into(), absent));
    assert_refused(rows);
}

#[test]
fn the_example_is_made_of_facts_the_source_starts_from() {
    let mut rows: Vec<(String, Value)> = [
        "",
        " \n",
        "% dep(p,q).",
        // 事実でない
        "dep(X,q).",
        "dep(_,q).",
        "dep(p,q) :- dep(q,p).",
        "not dep(p,q).",
        "{ dep(p,q) }.",
        "dep(p,q+1).",
        "dep(p,q). #show.",
        "dep(p,q)",
        "dep(p,q",
        // 本文が事実として持たない述語
        "reach(p,p).",
        "bad(p).",
        "dep(p,p). bad(p).",
        "missing(p).",
        "dep(p).",
        "loom_example.",
    ]
    .map(|example| (format!("{example:?}"), check(MODEL, "bad", example)))
    .into();
    // 事実があっても、条件つきの規則の頭にもある述語は途中の結論
    let both = added("reach(c,d).");
    rows.push(("途中の結論".into(), check(&both, "bad", "reach(p,p).")));
    // コメントの中の事実は、本文に無い
    let hidden = added("% edge(a,b).");
    rows.push((
        "コメントの中の事実".into(),
        check(&hidden, "bad", "edge(p,q)."),
    ));
    assert_refused(rows);
}

#[test]
fn the_plan_gives_a_clingo_check_only_its_query_and_no_mutation() {
    CLINGO.assert_plan_gives_only_the_query(MODEL);
}
