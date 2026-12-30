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
        } else if c == 'r' && (next == Some('"') || next == Some('#')) {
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

/// 属性が付いた関数の名前。`{`・`;` か、関数でない宣言が先に来れば `None`。
fn attributed_fn<'s>(mut tokens: &[&'s str]) -> Option<&'s str> {
    const OTHER_ITEMS: [&str; 7] = ["struct", "enum", "mod", "impl", "trait", "type", "static"];
    loop {
        match tokens {
            ["#", "[", rest @ ..] => tokens = bracketed(rest).1,
            ["fn", name, ..] => return Some(name),
            [] | ["{" | ";", ..] => return None,
            [word, ..] if OTHER_ITEMS.contains(word) => return None,
            [_, rest @ ..] => tokens = rest,
        }
    }
}

/// 本文にある証明の抜け道のうち、`allowed_assumptions` で宣言していない最初の 1 つ。
/// - `admit` は、宣言しても許さない。
/// - `assume` は `assume` を、`axiom fn`・`assume_specification` と、属性の `external` で始まる語（`external_body` など）は、対象の関数の名前を宣言したときだけ許す。
/// - ファイルや module の全体に掛かる `#![…]` の `external` 系は、対象の名前が無いので許さない。
///
/// 呼び出しかどうかは見ない。`use … admit as f` のような別名からも使えるためである。
pub fn detect_loophole(source: &str, allowed_assumptions: &[String]) -> Option<Loophole> {
    let code = strip_comments_and_strings(source);
    let tokens = tokenize(&code);
    let allowed =
        |name: Option<&str>| name.is_some_and(|name| allowed_assumptions.iter().any(|a| a == name));
    let undeclared = |what: &str, name: Option<&str>| {
        format!(
            "明示宣言されていない {what} がある: {}",
            name.unwrap_or("無名")
        )
    };
    if tokens.contains(&"admit") {
        return Some(Loophole::ProofOmitted(
            "admit による証明省略が含まれている".to_string(),
        ));
    }
    for (i, token) in tokens.iter().enumerate() {
        let after = &tokens[i + 1..];
        match *token {
            "assume" | "assume_" if !allowed(Some("assume")) => {
                return Some(Loophole::OracleUsed(undeclared(token, Some("assume"))));
            }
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
                let open = after.iter().position(|t| *t == "[");
                let name = open.and_then(|o| bracketed(&after[o + 1..]).0.last().copied());
                if !allowed(name) {
                    return Some(Loophole::OracleUsed(undeclared(token, name)));
                }
            }
            "#" => {
                let (inner, group) = match after {
                    ["!", "[", rest @ ..] => (true, rest),
                    ["[", rest @ ..] => (false, rest),
                    _ => continue,
                };
                let (attribute, item) = bracketed(group);
                let Some(word) = attribute.iter().find(|t| t.starts_with("external")) else {
                    continue;
                };
                let name = if inner { None } else { attributed_fn(item) };
                if !allowed(name) {
                    return Some(Loophole::OracleUsed(undeclared(word, name)));
                }
            }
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
        ];
        for (source, allowed, want) in rows {
            assert_eq!(found(source, allowed), *want, "{source} {allowed:?}");
        }
    }
}
