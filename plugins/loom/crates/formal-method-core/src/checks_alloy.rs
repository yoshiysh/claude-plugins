//! `alloy` のモデルの入力の形（設計「Alloy の実行」の「入力」と「扱わないもの」）。
//! `check-model` と、流す前の `run-checks` が今の本文で照らす。式の構文と型は見ず、Alloy に決めさせる。
//!
//! 流すのは、ここで照らした本文（コメントを空白に替えたもの）だけ。Alloy とコメントの読み方が違っても、照合から漏れた宣言は流れない。

use crate::checks_common::{ascii_source, property_defects, query_text};
use serde_json::Value;
use std::collections::BTreeMap;

/// 流す本文に足す、前提の確かめの `run` の名前。
pub const PREMISE_RUN: &str = "loom_premise";

/// Alloy が `open` なしで読む `util/integer` の名前と、整数を含む集合。
const IMPLICIT_INTEGER: &[&str] = &[
    "add", "plus", "sub", "minus", "mul", "div", "rem", "negate", "eq", "gt", "lt", "gte", "lte",
    "zero", "pos", "neg", "nonpos", "nonneg", "signum", "int2elem", "elem2int", "max", "min",
    "next", "prev", "prevs", "nexts", "larger", "smaller", "univ", "iden",
];

const REFUSED_WORDS: [(&str, &[&str]); 6] = [
    (
        "整数・個数",
        &["Int", "int", "sum", "seq", "integer", "Integer"],
    ),
    ("整数に届く", IMPLICIT_INTEGER),
    ("文字列", &["String"]),
    (
        "状態の変化",
        &[
            "var",
            "always",
            "eventually",
            "after",
            "until",
            "releases",
            "historically",
            "once",
            "before",
            "since",
            "triggered",
            "steps",
        ],
    ),
    ("他のファイル", &["module", "open", "enum"]),
    ("check のほかの command", &["run"]),
];
/// 数・文字列・時相の演算子と、`fun/max` のような名前の `/`、Alloy が名前に使う `$`。
const REFUSED_SYMBOLS: [char; 6] = ['#', '"', '\'', ';', '/', '$'];

/// 契約を満たした入力。
#[derive(Debug, Clone)]
pub struct Target {
    pub check: String,
    /// `check` の本文。Alloy は `receipt.json` の `source` に写す。
    pub check_source: String,
    pub run_source: String,
    /// Alloy に渡す本文。
    pub text: String,
}

/// コメントを空白に替える。改行は残す。
fn blank_comments(source: &str) -> Result<String, String> {
    let mut out = String::with_capacity(source.len());
    let mut rest = source;
    while let Some(c) = rest.chars().next() {
        let len = if rest.starts_with("//") || rest.starts_with("--") {
            rest.find('\n').unwrap_or(rest.len())
        } else if let Some(body) = rest.strip_prefix("/*") {
            body.find("*/").ok_or("閉じていないコメントがある")? + 4
        } else {
            out.push(c);
            rest = &rest[c.len_utf8()..];
            continue;
        };
        let (comment, after) = rest.split_at(len);
        out.extend(comment.chars().map(|c| if c == '\n' { c } else { ' ' }));
        rest = after;
    }
    Ok(out)
}

fn is_word(token: &str) -> bool {
    token.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
}

/// 語（英数字と `_` の並び）と、1 文字ずつの記号。
fn tokenize(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut rest = text.trim_start();
    while let Some(first) = rest.chars().next() {
        let in_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let len = if in_word(first) {
            rest.find(|c| !in_word(c)).unwrap_or(rest.len())
        } else {
            first.len_utf8()
        };
        let (token, after) = rest.split_at(len);
        tokens.push(token);
        rest = after.trim_start();
    }
    tokens
}

/// 宣言した全ての sig の名前。名前の並びを読めなければ `None`。
fn signatures<'a>(tokens: &[&'a str]) -> Option<Vec<&'a str>> {
    let mut names = Vec::new();
    for at in (0..tokens.len()).filter(|&i| tokens[i] == "sig") {
        let mut next = at + 1;
        loop {
            names.push(*tokens.get(next).filter(|t| is_word(t))?);
            match *tokens.get(next + 1)? {
                "," => next += 2,
                "{" | "extends" | "in" | "=" => break,
                _ => return None,
            }
        }
    }
    Some(names)
}

/// 波括弧の外の `let`（macro）があるか。
fn has_macro(tokens: &[&str]) -> bool {
    let mut depth = 0_i64;
    tokens.iter().any(|t| {
        match *t {
            "{" => depth += 1,
            "}" => depth -= 1,
            _ => {}
        }
        *t == "let" && depth <= 0
    })
}

/// `keyword name { … }` がちょうど 1 つで、引数が無く、本文が空でないか。
fn has_sole_block(tokens: &[&str], keyword: &str, name: &str) -> bool {
    let mut found = (0..tokens.len())
        .filter(|&i| tokens[i] == keyword && tokens.get(i + 1).is_some_and(|t| *t == name));
    found.next().is_some_and(|at| {
        found.next().is_none()
            && tokens.get(at + 2) == Some(&"{")
            && tokens.get(at + 3).is_some_and(|t| *t != "}")
    })
}

/// 本文を照らし、流す本文を作る。
fn read(source: &str, check: &str, premise: &str) -> Result<Target, Vec<(&'static str, String)>> {
    let text = ascii_source(source, blank_comments).map_err(|e| vec![("alloy-form", e)])?;

    let mut problems = Vec::new();
    let tokens = tokenize(&text);
    for (what, words) in REFUSED_WORDS {
        if let Some(word) = tokens.iter().find(|t| words.contains(t)) {
            problems.push(("alloy-unsupported", format!("{what}の {word} は使えない")));
        }
    }
    if let Some(symbol) = text.chars().find(|c| REFUSED_SYMBOLS.contains(c)) {
        problems.push(("alloy-unsupported", format!("記号 {symbol} は使えない")));
    }
    if tokens.contains(&PREMISE_RUN) {
        let text = format!("名前 {PREMISE_RUN} は、足す run が使う");
        problems.push(("alloy-unsupported", text));
    }

    let (declarations, command) = tokens.split_at(tokens.len().saturating_sub(4));
    let scope = match command {
        ["check", name, "for", n] if *name == check => Some(*n),
        _ => None,
    };
    let scope = scope.filter(|n| !n.starts_with('0') && n.parse::<u32>().is_ok());
    let labeled = declarations.last() == Some(&":");
    if scope.is_none() || labeled || declarations.contains(&"check") {
        problems.push((
            "alloy-check",
            format!("本文が、ただ 1 つの command「check {check} for <1 以上の数>」で終わらない"),
        ));
    }
    if declarations
        .iter()
        .any(|t| t.starts_with(|c: char| c.is_ascii_digit()))
    {
        let text = "check の範囲のほかに数がある".to_string();
        problems.push(("alloy-unsupported", text));
    }
    if has_macro(&tokens) {
        let text = "波括弧の外の let は使えない（同名の pred より先に使われる）".to_string();
        problems.push(("alloy-unsupported", text));
    }
    if !has_sole_block(&tokens, "assert", check) {
        let text = format!("本文が空でない assert {check} {{ … }} がちょうど 1 つでない");
        problems.push(("alloy-check", text));
    }
    if !has_sole_block(&tokens, "pred", premise) {
        problems.push((
            "alloy-premise",
            format!("引数が無く本文が空でない pred {premise} {{ … }} がちょうど 1 つでない"),
        ));
    }
    let signatures = signatures(&tokens);
    if signatures.is_none() {
        problems.push(("alloy-form", "sig の名前を読めない".to_string()));
    }
    let (Some(scope), Some(signatures), true) = (scope, signatures, problems.is_empty()) else {
        return Err(problems);
    };

    let every: String = signatures
        .iter()
        .map(|s| format!("some {s} and "))
        .collect();
    let run_source = format!("run {PREMISE_RUN} {{ {every}{premise} }} for {scope}");
    Ok(Target {
        check: check.to_string(),
        check_source: format!("check {check} for {scope}"),
        text: format!("{text}\n{run_source}\n"),
        run_source,
    })
}

/// 1 つの性質の alloy モデルを照らす。欠陥が無ければ、実行に使う値を返す。
pub fn check_property(
    pid: &str,
    p: &Value,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<Target> {
    let mut bad = property_defects(pid, out);
    let mut name = |field: &str| {
        let own = p[field]
            .as_str()
            .filter(|n| is_word(n) && tokenize(n) == [*n]);
        if own.is_none() {
            let text = format!(" {field} が無い、または ASCII の英数字と _ の名前でない");
            bad("alloy-name", text);
        }
        own
    };
    let (check, premise) = (name("alloy_check"), name("alloy_premise"));
    let source = query_text(p, ".als", files);
    if source.is_none() {
        let text = " query_ref が .als でない、またはその本文が無い".to_string();
        bad("alloy-query", text);
    }
    match read(source?, check?, premise?) {
        Ok(target) => Some(target),
        Err(problems) => {
            for (key, text) in problems {
                bad(key, format!("本文: {text}"));
            }
            None
        }
    }
}
