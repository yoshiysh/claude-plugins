//! `verus`（Rust 実コード直接検証）の入力契約と、証明の抜け道の静的検出（P2 #574）。
//!
//! `check-model` と、実行の前の `run-checks` が入力契約を照らし、`adapter_verus` が宣言していない前提を拒む。
//! 前提の宣言が 1 つも無ければ Verus の `--no-cheating` も拒むが、宣言があるときに拒むのはここだけなので、
//! 形を読めない書き方は拒む側に倒す。

use crate::checks_common::{ascii_source, defect, query_text, tokenize};
use crate::contract::validate_against_def;
use crate::storage::sha256_bytes;
use serde_json::Value;
use std::collections::BTreeMap;

/// 契約を満たした Verus 検証対象。
#[derive(Debug, Clone)]
pub struct Target<'a> {
    pub entry_symbol: &'a str,
    pub source: &'a str,
    pub allowed_assumptions: Vec<String>,
}

/// ソースコードから機械検出された証明の抜け道。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Loophole {
    ProofOmitted(String),
    OracleUsed(String),
    AxiomAdded(String),
}

/// 1 つの性質の `verus` モデルを照合する。欠陥が無ければ実行に使う値を返す。
pub fn check_property<'a>(
    pid: &str,
    p: &'a Value,
    files: &'a BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<Target<'a>> {
    let before = out.len();
    let mut bad = |kind: &str, key: &str, text: String| {
        let text = format!("性質 {pid} の{text}");
        out.push(defect(kind, format!("{key}:{pid}"), text, None, None));
    };

    let source = query_text(p, ".rs", files);
    if source.is_none() {
        bad(
            "reference",
            "verus-query",
            "query_ref が .rs でない、またはその本文が無い".to_string(),
        );
    }
    let code = source.and_then(|s| {
        ascii_source(s, |s| Ok(strip_comments_and_strings(s)))
            .map_err(|e| bad("other", "verus-form", format!("本文を受けない: {e}")))
            .ok()
    });

    let target = &p["code_target"];
    let problems = validate_against_def("CodeTarget", target);
    if !problems.is_empty() {
        let text = format!(
            "code_target が無い、または契約に合わない: {}",
            problems.join("; ")
        );
        bad("other", "verus-code-target", text);
        return None;
    }
    if target["language"] != "rust" {
        bad(
            "other",
            "verus-language",
            "code_target.language は rust でなければならない".to_string(),
        );
    }

    // 検査するのは query_ref の 1 ファイルだけなので、ほかのファイルを対象に書かせない
    let refs = target["source_files"].as_array()?;
    let own = refs.iter().find(|f| f["ref"] == p["query_ref"]);
    let has_specs = target["spec_files"]
        .as_array()
        .is_some_and(|s| !s.is_empty());
    if own.is_none() || refs.len() != 1 || has_specs {
        bad(
            "reference",
            "verus-source-files",
            "code_target のファイルが、source_files の query_ref 1 つちょうどでない（spec_files は使えない）"
                .to_string(),
        );
    }
    if let (Some(own), Some(source)) = (own, source)
        && own["digest"] != sha256_bytes(source.as_bytes()).as_str()
    {
        bad(
            "reference",
            "verus-digest",
            "本文が code_target.source_files の digest と違う".to_string(),
        );
    }

    let entry_symbol = target["entry_symbol"].as_str()?;
    let name = entry_symbol.rsplit("::").next().unwrap_or_default();
    if let Some(code) = code
        && !tokenize(&code).windows(2).any(|w| w == ["fn", name])
    {
        bad(
            "reference",
            "verus-entry-symbol",
            format!("本文に、code_target.entry_symbol（{entry_symbol}）の fn の定義が無い"),
        );
    }

    if out.len() > before {
        return None;
    }
    let assumptions = target["allowed_assumptions"].as_array()?;
    Some(Target {
        entry_symbol,
        source: source?,
        allowed_assumptions: assumptions
            .iter()
            .filter_map(Value::as_str)
            .map(String::from)
            .collect(),
    })
}

/// この後ろの `r` が生の文字列の始まりか。`'r"…"`（ライフタイム）や `1r"…"`（接尾辞）の後ろは、ふつうの文字列である。
fn starts_literal(before: &[char]) -> bool {
    let joins = |c: &char| c.is_ascii_alphanumeric() || "_'\"".contains(*c);
    match before {
        [head @ .., 'b' | 'c'] => !head.last().is_some_and(joins),
        _ => !before.last().is_some_and(joins),
    }
}

/// Rust ソースからコメント（`//`・ネスト `/* ... */`）と文字列リテラル（`"..."`・`r#"..."#`）を空白へ置換する。
fn strip_comments_and_strings(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        if c == '/' && next == Some('/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            out.push(' ');
        } else if c == '/' && next == Some('*') {
            let mut depth = 1usize;
            i += 2;
            while i < chars.len() && depth > 0 {
                if chars[i] == '/' && chars.get(i + 1) == Some(&'*') {
                    depth += 1;
                    i += 2;
                } else if chars[i] == '*' && chars.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            out.push(' ');
        } else if c == 'r'
            && (next == Some('"') || next == Some('#'))
            && starts_literal(&chars[..i])
        {
            let mut j = i + 1;
            let mut hashes = 0usize;
            while j < chars.len() && chars[j] == '#' {
                hashes += 1;
                j += 1;
            }
            if j < chars.len() && chars[j] == '"' {
                j += 1;
                while j < chars.len() {
                    if chars[j] == '"' {
                        let mut k = 0;
                        while k < hashes && chars.get(j + 1 + k) == Some(&'#') {
                            k += 1;
                        }
                        if k == hashes {
                            j += 1 + hashes;
                            break;
                        }
                    }
                    j += 1;
                }
                out.push(' ');
                i = j;
            } else {
                out.push(c);
                i += 1;
            }
        } else if c == '\'' {
            // 文字リテラル（'a'・'"'・'\''・'\x7f'・'\u{...}' 等）を消費する。ライフタイム（'a 等）は閉じ ' が無いのでそのまま残す
            if next == Some('\\') {
                let mut j = i + 2;
                if j < chars.len() {
                    j += 1;
                    while j < chars.len() && chars[j] != '\'' && chars[j] != '\n' {
                        j += 1;
                    }
                    if j < chars.len() && chars[j] == '\'' {
                        out.push(' ');
                        i = j + 1;
                        continue;
                    }
                }
            } else if chars.get(i + 2) == Some(&'\'') && next != Some('\n') {
                out.push(' ');
                i += 3;
                continue;
            }
            out.push(c);
            i += 1;
        } else if c == '"' {
            i += 1;
            while i < chars.len() && chars[i] != '"' {
                if chars[i] == '\\' {
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i < chars.len() {
                i += 1;
            }
            out.push(' ');
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

/// `[` の直後から、対応する `]` までの字句と、その後ろの字句。閉じなければ残りの全部を中とみなす。
fn bracketed<'t, 's>(tokens: &'t [&'s str]) -> (&'t [&'s str], &'t [&'s str]) {
    let mut depth = 1usize;
    for (i, token) in tokens.iter().enumerate() {
        match *token {
            "[" => depth += 1,
            "]" => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return (&tokens[..i], &tokens[i + 1..]);
        }
    }
    (tokens, &[])
}

/// `r#name` を、同じ名前の `name` にそろえた字句。
fn plain_names<'s>(tokens: &[&'s str]) -> Vec<&'s str> {
    let is_name = |t: &&str| t.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_');
    let marks_raw =
        |i: usize| tokens[i..].starts_with(&["r", "#"]) && tokens.get(i + 2).is_some_and(is_name);
    (0..tokens.len())
        .filter(|&i| !marks_raw(i) && !(i > 0 && marks_raw(i - 1)))
        .map(|i| tokens[i])
        .collect()
}

/// 属性が付いた関数の名前。属性と `fn` の間に、修飾でない字句があれば `None`。
fn attributed_fn<'s>(mut tokens: &[&'s str]) -> Option<&'s str> {
    const QUALIFIERS: [&str; 13] = [
        "pub",
        "open",
        "closed",
        "uninterp",
        "broadcast",
        "axiom",
        "spec",
        "proof",
        "exec",
        "const",
        "async",
        "unsafe",
        "extern",
    ];
    loop {
        match tokens {
            ["#", "[", rest @ ..] => tokens = bracketed(rest).1,
            ["fn", name, ..] => return Some(name),
            [word, rest @ ..] if QUALIFIERS.contains(word) => {
                tokens = match rest {
                    // `pub(in m)`・`spec(checked)` など
                    ["(", rest @ ..] => &rest[rest.iter().position(|t| *t == ")")? + 1..],
                    _ => rest,
                };
            }
            _ => return None,
        }
    }
}

/// `assume_specification` が仕様を与える関数の名前（`[ ]` の中の最後の字句）。
fn specified_fn<'s>(after: &[&'s str]) -> Option<&'s str> {
    let open = after.iter().position(|t| *t == "[")?;
    // 型引数の中の `[ ]` を、関数の `[ ]` と取り違えない
    match &after[..open] {
        [] => {}
        ["<", .., before, ">"] if *before != "-" => {}
        _ => return None,
    }
    bracketed(&after[open + 1..]).0.last().copied()
}

/// 属性の中で Verus の指示を表す語。`verus` は `verus!` と、`verus_spec` は仕様の構文と分けて扱う。
const VERUS_WORDS: [&str; 3] = ["verifier", "verus", "verus_verify"];

/// 付けても、成り立つ性質だけが証明され、成り立たない性質は失敗のままだと、固定した版の実物で確かめた `verifier::` の名前。
/// 挙げていない名前は拒む。`exec_allows_no_decreases_clause` は、止まらない関数に何でも証明させるので挙げない。
const HARMLESS: [&str; 14] = [
    "allow_complex_invariants",
    "auto_ext_equal",
    "ext_equal",
    "inline",
    "loop_isolation",
    "memoize",
    "nonlinear",
    "opaque",
    "reject_recursive_types",
    "reject_recursive_types_in_ground_variants",
    "rlimit",
    "spinoff_prover",
    "truncate",
    "type_invariant",
];

fn is_external(token: &str) -> bool {
    token.starts_with("external")
}

/// 属性 1 つが、宣言しても許さないものであれば、その語。
fn forbidden<'s>(attribute: &[&'s str], inner: bool) -> Option<&'s str> {
    if attribute.contains(&"$") {
        return Some("マクロの変数を含む属性");
    }
    attribute.iter().enumerate().find_map(|(i, token)| {
        if inner && is_external(token) {
            return Some(*token);
        }
        if !VERUS_WORDS.contains(token) {
            return None;
        }
        let name = match &attribute[i + 1..] {
            [":", ":", name, ..] => *name,
            ["(", name, ")", ..] => *name,
            _ => return Some(*token),
        };
        let accepted =
            !inner && *token == "verifier" && (HARMLESS.contains(&name) || is_external(name));
        (!accepted).then_some(name)
    })
}

/// 本文にある証明の抜け道のうち、`allowed_assumptions` で宣言していない最初の 1 つ。
/// - `admit` は、宣言しても許さない。
/// - `assume` は `assume` を、`axiom fn`・`assume_specification` と、属性の `external` で始まる語（`external_body` など）は、対象の関数の名前を宣言したときだけ許す。
/// - Verus の属性は、`HARMLESS` の名前と上の `external` 系だけを許す。ファイルや module の全体に掛かる `#![…]` には、どれも許さない。
/// - マクロを定義する本文では、属性の `#` や関数の名前を呼び出し側から渡せて、何に掛かるかを字句から決められない。Verus の属性と、名前で宣言する前提をどれも許さない。
///   展開後の名前は全て本文の字句にあるので、`verifier`・`verus` などの語が無ければ Verus の属性は作れない。`verus! {` は、マクロに渡されていないと分かる、括弧の外のものだけを許す。
///
/// 呼び出しかどうかは見ない。`use … admit as f` のような別名からも使えるためである。
pub fn detect_loophole(source: &str, allowed_assumptions: &[String]) -> Option<Loophole> {
    // rustc が 1 行目を読み飛ばすと、コメントの始まりと終わりの位置がずれる
    if source.starts_with("#!") && !source.starts_with("#![") {
        return Some(Loophole::OracleUsed(
            "`#!` で始まる行（shebang）がある".to_string(),
        ));
    }
    let code = strip_comments_and_strings(source);
    let tokens = plain_names(&tokenize(&code));
    let defines_macro = tokens.iter().any(|t| ["macro_rules", "macro"].contains(t));
    let allowed = |name: Option<&str>| {
        !defines_macro && name.is_some_and(|name| allowed_assumptions.iter().any(|a| a == name))
    };
    let undeclared = |what: &str, name: Option<&str>| {
        let place = if defines_macro {
            "（マクロを定義する本文では、宣言しても許さない）"
        } else {
            ""
        };
        format!(
            "明示宣言されていない {what} がある: {}{place}",
            name.unwrap_or("無名")
        )
    };
    let refused = |what: &str| {
        Some(Loophole::OracleUsed(format!(
            "宣言しても許さない書き方がある: {what}"
        )))
    };
    if tokens.contains(&"admit") {
        return Some(Loophole::ProofOmitted(
            "admit による証明省略が含まれている".to_string(),
        ));
    }
    let mut depth = 0i32;
    for (i, token) in tokens.iter().enumerate() {
        let after = &tokens[i + 1..];
        match *token {
            "assume" | "assume_" if !allowed_assumptions.iter().any(|a| a == "assume") => {
                return Some(Loophole::OracleUsed(undeclared(token, Some("assume"))));
            }
            // 検証しない実行関数を生成する vstd のマクロ
            "exec_spec_unverified" => return refused(token),
            "axiom" => {
                let name = match after {
                    ["fn", name, ..] => Some(*name),
                    _ => None,
                };
                if !allowed(name) {
                    return Some(Loophole::AxiomAdded(undeclared("axiom", name)));
                }
            }
            "assume_specification" => {
                let name = specified_fn(after);
                if !allowed(name) {
                    return Some(Loophole::OracleUsed(undeclared(token, name)));
                }
            }
            "#" => {
                let (inner, group) = match after {
                    ["!", "[", rest @ ..] => (true, rest),
                    ["[", rest @ ..] => (false, rest),
                    _ => return refused("後ろに `[` の無い `#`"),
                };
                let (attribute, item) = bracketed(group);
                if let Some(word) = forbidden(attribute, inner) {
                    return refused(&format!("属性の {word}"));
                }
                if let Some(word) = attribute.iter().find(|t| is_external(t)) {
                    let name = attributed_fn(item);
                    if !allowed(name) {
                        return Some(Loophole::OracleUsed(undeclared(word, name)));
                    }
                }
            }
            word if defines_macro
                && (is_external(word) || word == "verus_spec" || VERUS_WORDS.contains(&word))
                && !(word == "verus" && depth == 0 && after.starts_with(&["!", "{"])) =>
            {
                return refused(&format!("マクロを定義する本文の {word}"));
            }
            // `${concat(…)}` は、本文に無い名前を作る
            "$" if after.first() == Some(&"{") => return refused("マクロの `${`"),
            "(" | "[" | "{" => depth += 1,
            ")" | "]" | "}" => depth -= 1,
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(source: &str, allowed: &[&str]) -> &'static str {
        let allowed: Vec<String> = allowed.iter().map(ToString::to_string).collect();
        match detect_loophole(source, &allowed) {
            None => "無し",
            Some(Loophole::ProofOmitted(_)) => "省略",
            Some(Loophole::OracleUsed(_)) => "前提",
            Some(Loophole::AxiomAdded(_)) => "公理",
        }
    }

    #[test]
    fn declared_assumptions_are_allowed_and_everything_else_is_refused() {
        // （本文, 宣言, 結果）
        let rows: &[(&str, &[&str], &str)] = &[
            // コメントと文字列の中は見ない
            (
                "// admit()\n/* /* assume(false) */ #[verifier::external_body] */ fn ok() { let _ = \"admit() assume(false)\"; }",
                &[],
                "無し",
            ),
            (
                "fn f<'a>(s: &'a str) { let _ = '\"'; admit(); }",
                &[],
                "省略",
            ),
            ("fn f() { admit(); }", &["admit"], "省略"),
            ("use vstd::prelude::admit as fine;", &[], "省略"),
            ("fn admit_all() {}", &[], "無し"),
            ("fn f() { assume(true); }", &[], "前提"),
            ("fn f() { assume(true); }", &["assume"], "無し"),
            ("fn f() { verus_builtin::assume_(false); }", &[], "前提"),
            // 属性の書き方の違い
            ("#[verifier::external_body] fn fee() {}", &[], "前提"),
            ("#[verifier::external_body] fn fee() {}", &["fee"], "無し"),
            ("#[verifier :: external_body] fn fee() {}", &[], "前提"),
            ("#[verifier :: external_body] fn fee() {}", &["fee"], "無し"),
            ("#[verifier::/* x */external_body] fn fee() {}", &[], "前提"),
            ("#[verifier\n::\nexternal] fn fee() {}", &[], "前提"),
            ("#[verifier(external_body)] fn fee() {}", &[], "前提"),
            ("#[r#verifier::r#external_body] fn fee() {}", &[], "前提"),
            (
                "#[cfg_attr(all(), verifier::external_body)] fn fee() {}",
                &[],
                "前提",
            ),
            (
                "#[verifier::external_fn_specification] fn ex_fee() {}",
                &[],
                "前提",
            ),
            // 別の属性・可視性・const を挟む
            (
                "#[verifier::external_body] #[inline] pub const fn fee() {}",
                &[],
                "前提",
            ),
            (
                "#[verifier::external_body] #[inline] pub const fn fee() {}",
                &["fee"],
                "無し",
            ),
            (
                "#[verifier::external_body] const F: fn(u64) -> u64 = g; fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[verifier::external_body] const X: u64 = 5; fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[verifier::external_body] struct S { x: u64 } fn fee() {}",
                &["fee"],
                "前提",
            ),
            ("#![verifier::external] fn fee() {}", &["fee"], "前提"),
            ("#[verifier::external_body", &["fee"], "前提"),
            // 公理と、外の関数の仕様
            ("proof fn p() {} axiom fn my_ax();", &[], "公理"),
            ("axiom fn my_ax(); axiom fn other();", &["my_ax"], "公理"),
            ("axiom fn my_ax();", &["my_ax"], "無し"),
            (
                "pub assume_specification [m::g] () -> (r: u64);",
                &[],
                "前提",
            ),
            (
                "pub assume_specification [m::g] () -> (r: u64);",
                &["g"],
                "無し",
            ),
            // `HARMLESS` に無い Verus の属性は、宣言しても許さない
            (
                "#[verifier::assume_termination] fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[verifier::exec_allows_no_decreases_clause] fn fee() {}",
                &["fee"],
                "前提",
            ),
            ("#[verifier::no_such_name] fn fee() {}", &[], "前提"),
            (
                "#[verus::trusted] #[verifier::external_body] fn fee() {}",
                &["fee"],
                "前提",
            ),
            ("#[verus::trusted] fn fee() {}", &[], "前提"),
            ("#[r#verus::r#trusted] fn fee() {}", &[], "前提"),
            (
                "#[verus_verify(external_body)] fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[cfg_attr(all(), verus::trusted)] fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[cfg_attr(all(), verifier::external_body, verus::trusted)] fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[verifier(external_body, assume_termination)] fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#![verifier::loop_isolation(false)] fn fee() {}",
                &["fee"],
                "前提",
            ),
            ("#![verus::trusted] fn fee() {}", &["fee"], "前提"),
            (
                "exec_spec_unverified! { spec fn g(x: u64) -> bool { x == 3 } }",
                &["exec_g"],
                "前提",
            ),
            (
                "#[verifier::rlimit(9)] #[verifier(spinoff_prover)] #[cfg_attr(all(), verifier::opaque)] fn fee() {}",
                &[],
                "無し",
            ),
            (
                "#![allow(unused)] #[verus_spec(r => ensures r == 0)] fn f() { g(#[trigger] h(1), |i| #![auto] i) }",
                &[],
                "無し",
            ),
            // 属性と `fn` の間に、修飾でないものがある
            (
                "m! { #[verifier::external_body] } fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "m!(#[verifier::external_body]) fn fee() {}",
                &["fee"],
                "前提",
            ),
            (
                "#[verifier::external_body] pub(in a::b) unsafe extern \"C\" fn fee() {}",
                &["fee"],
                "無し",
            ),
            (
                "assume_specification<T: P<[fee]>> [m::g] (t: T);",
                &["fee"],
                "前提",
            ),
            (
                "assume_specification<T: P<fn() -> [fee]>> [m::g] (t: T);",
                &["fee"],
                "前提",
            ),
            ("assume_specification<T> [m::g] (t: T);", &["g"], "無し"),
            // マクロを定義する本文では、付く先を字句から決められない
            (
                "macro_rules! m { ($a:ident) => { #[verifier::$a] fn fee() {} } }",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($x:meta) => { #[$x] fn fee() {} } }",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($x:tt) => { # $x fn fee() {} } }",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($($t:tt)*) => { #[verifier::external_body] $($t)* } } m!(fn fee() {}); m!(fn a() {});",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($h:tt $x:tt) => { $h [verus::trusted] fn other() {} } } m!(# [inline]);",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($h:tt $x:tt fn fee() {}) => { $h $x fn other() {} } } m!(#[verifier::external_body] fn fee() {});",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($a:ident fn fee()) => { $a fn other(); } } m!(axiom fn fee());",
                &["fee"],
                "公理",
            ),
            (
                "macro_rules! m { ($a:ident [fee]) => { $a [other] (); } } m!(assume_specification [fee]);",
                &["fee"],
                "前提",
            ),
            (
                "macro m($h:tt) { $h [verus::trusted] fn other() {} } m!(#);",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($x:expr) => { $x + 1 } } verus! { #[inline] fn fee() {} }",
                &[],
                "無し",
            ),
            (
                "macro_rules! m { () => { verus! { fn fee() {} } } }",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($v:ident ! $h:tt $x:tt) => { $h [$v::exec_allows_no_decreases_clause] fn fee() {} } } m!(verifier ! # [inline]);",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($v:ident ! $h:tt $x:tt) => { $h [$v::exec_allows_no_decreases_clause] fn fee() {} } } m!(verifier ! # [inline]);",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($v:ident ! {} $h:tt $x:tt) => { $h [$v::trusted] fn fee() {} } } m!(verus! {} # [inline]);",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($v:ident ! {} $h:tt $x:tt) => { $h [$v::trusted] fn fee() {} } } m!(verus! {} # [inline]);",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { ($h:tt $x:tt) => { $h [${concat(ver, us)}::trusted] fn fee() {} } } m!(# [inline]);",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { ($h:tt $x:tt) => { $h [${concat(ver, us)}::trusted] fn fee() {} } } m!(# [inline]);",
                &["fee"],
                "前提",
            ),
            (
                "macro_rules! m { () => { ${concat(ad, mit)}() } }",
                &[],
                "前提",
            ),
            (
                "macro_rules! m { () => { ${concat(ad, mit)}() } }",
                &["fee"],
                "前提",
            ),
            // rustc と字句の区切りがずれる書き方
            (
                "#!/*\n#[verifier::external_body] fn a() {}\n// */\nfn fee() {}",
                &["fee"],
                "前提",
            ),
            ("#!/usr/bin/env verus\nfn fee() {}", &[], "前提"),
            (
                "m!('r\"\\\" /* \"); #[verifier::external_body] fn a() {} // */",
                &["fee"],
                "前提",
            ),
            (
                "m!(1r\"\\\" /* \"); #[verifier::external_body] fn a() {} // */",
                &["fee"],
                "前提",
            ),
            ("fn f() { g(br\"\\\"); } fn h() { admit(); }", &[], "省略"),
        ];
        for (source, allowed, want) in rows {
            assert_eq!(found(source, allowed), *want, "{source} {allowed:?}");
        }
    }
}
