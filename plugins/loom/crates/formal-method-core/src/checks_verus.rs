//! `verus`（Rust 実コード直接検証）の入力契約と抜け道の静的検出（P2 #574）。
//!
//! `check-model` と実行前の `run-checks` が入力契約を照合し、
//! `adapter_verus` が `admit()`・未宣言の `assume(...)`・未宣言の `#[verifier::external_body]` / `#[verifier::external]`・未宣言の `axiom` を機械的に拒否する。

use crate::checks_common::defect;
use crate::contract::validate_against_def;
use serde_json::Value;
use std::collections::BTreeMap;

/// 契約を満たした Verus 検証対象。
#[derive(Debug, Clone)]
pub struct Target<'a> {
    pub entry_symbol: &'a str,
    pub query_ref: &'a str,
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

/// 検査の `input_refs` が `query_ref` 1 件ちょうどか。
pub fn inputs_match<'a>(query_ref: &str, mut input_refs: impl Iterator<Item = &'a str>) -> bool {
    input_refs.next() == Some(query_ref) && input_refs.next().is_none()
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
        out.push(defect(kind, format!("{key}:{pid}"), text, None, None));
    };

    let query_ref = p["query_ref"].as_str();
    let source = query_ref
        .filter(|q| q.ends_with(".rs"))
        .and_then(|q| files.get(q));
    if source.is_none() {
        bad(
            "reference",
            "verus-query",
            format!("性質 {pid} の query_ref が .rs でない、またはその本文が無い"),
        );
    }

    let mut entry_symbol: Option<&'a str> = None;
    let mut allowed_assumptions: Vec<String> = Vec::new();
    if let Some(ct) = p.get("code_target") {
        let problems = validate_against_def("CodeTarget", ct);
        if !problems.is_empty() {
            bad(
                "other",
                "verus-code-target",
                format!(
                    "性質 {pid} の code_target が契約に合わない: {}",
                    problems.join("; ")
                ),
            );
        } else {
            if ct["language"].as_str() != Some("rust") {
                bad(
                    "other",
                    "verus-language",
                    format!("性質 {pid} の code_target.language は rust でなければならない"),
                );
            }
            entry_symbol = ct["entry_symbol"].as_str().filter(|s| !s.is_empty());
            if let Some(arr) = ct["allowed_assumptions"].as_array() {
                allowed_assumptions = arr
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect();
            }
        }
    } else {
        entry_symbol = p["id"].as_str().filter(|s| !s.is_empty());
    }

    if entry_symbol.is_none() {
        bad(
            "reference",
            "verus-entry-symbol",
            format!("性質 {pid} の検証対象シンボル（code_target.entry_symbol または id）が無い"),
        );
    }

    if out.len() > before {
        return None;
    }

    Some(Target {
        entry_symbol: entry_symbol?,
        query_ref: query_ref?,
        source: source?.as_str(),
        allowed_assumptions,
    })
}

/// Rust ソースからコメント（`//`・ネスト `/* ... */`）と文字列リテラル（`"..."`・`r#"..."#`）を空白へ置換する。
pub fn strip_comments_and_strings(src: &str) -> String {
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

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// 語境界の `word` の直後に空白を挟んで `(` が続く呼び出しがあるか。
fn has_call(code: &str, word: &str) -> bool {
    code.match_indices(word).any(|(at, _)| {
        let before_ok = !code[..at].ends_with(is_ident_char);
        let rest = &code[at + word.len()..];
        let after_ok = !rest.starts_with(is_ident_char) && rest.trim_start().starts_with('(');
        before_ok && after_ok
    })
}

/// 語境界の `axiom fn <name>` を全件抽出する。
fn axiom_fn_targets(code: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (at, _) in code.match_indices("axiom") {
        if code[..at].ends_with(is_ident_char) {
            continue;
        }
        let rest = &code[at + "axiom".len()..];
        if rest.starts_with(is_ident_char) {
            continue;
        }
        let after = rest.trim_start();
        if let Some(after_fn) = after.strip_prefix("fn")
            && !after_fn.starts_with(is_ident_char)
        {
            let name: String = after_fn
                .trim_start()
                .chars()
                .take_while(|&c| is_ident_char(c))
                .collect();
            found.push(if name.is_empty() {
                "axiom fn".to_string()
            } else {
                name
            });
        }
    }
    found
}

/// `#[verifier::external_body]` または `#[verifier::external]` に続く同一アイテムヘッダ内（`{`・`;` を越える前）の `fn <name>` を抽出する。
fn external_body_targets(code: &str) -> Vec<(String, Option<String>)> {
    let mut found = Vec::new();
    for attr in ["verifier::external_body", "verifier::external"] {
        for (at, _) in code.match_indices(attr) {
            let rest = &code[at + attr.len()..];
            if rest.starts_with(is_ident_char) {
                continue;
            }
            // 属性の閉じ `]` の後から、次のアイテム本体境界（`{`・`;`）までだけを見る
            let after_bracket = rest.find(']').map_or(rest, |p| &rest[p + 1..]);
            let header_end = after_bracket
                .find(['{', ';'])
                .unwrap_or(after_bracket.len());
            let header = &after_bracket[..header_end];

            // 同一ヘッダ内に `fn` 以外のアイテム宣言が先に現れたら後続の `fn` 名は拾わない
            let fn_name = header.find("fn").and_then(|pos| {
                let before = &header[..pos];
                let after = &header[pos + 2..];
                if before.ends_with(is_ident_char) || after.starts_with(is_ident_char) {
                    return None;
                }
                let non_fn_item = [
                    "struct", "enum", "mod", "impl", "trait", "type", "const", "static",
                ]
                .iter()
                .any(|kw| {
                    before.match_indices(kw).any(|(p, _)| {
                        !before[..p].ends_with(is_ident_char)
                            && !before[p + kw.len()..].starts_with(is_ident_char)
                    })
                });
                if non_fn_item {
                    return None;
                }
                let name: String = after
                    .trim_start()
                    .chars()
                    .take_while(|&c| is_ident_char(c))
                    .collect();
                (!name.is_empty()).then_some(name)
            });
            found.push((attr.to_string(), fn_name));
        }
    }
    found
}

/// Verus ソース内の証明の抜け道を機械検出する。
/// - `admit()` は明示前提でも許可しない（常に `ProofOmitted`）。
/// - `assume(...)` は `allowed_assumptions` に `"assume"` が明示宣言されていない限り `OracleUsed`。
/// - `#[verifier::external_body]` / `#[verifier::external]` は対象関数名が `allowed_assumptions` に含まれない限り `OracleUsed`。
/// - `axiom fn <name>` は `<name>` が `allowed_assumptions` に含まれない限り `AxiomAdded`。
pub fn detect_loophole(source: &str, allowed_assumptions: &[String]) -> Option<Loophole> {
    let code = strip_comments_and_strings(source);
    if has_call(&code, "admit") {
        return Some(Loophole::ProofOmitted(
            "admit() による証明省略が含まれている".to_string(),
        ));
    }
    if has_call(&code, "assume") && !allowed_assumptions.iter().any(|a| a == "assume") {
        return Some(Loophole::OracleUsed(
            "明示宣言されていない assume(...) が含まれている".to_string(),
        ));
    }
    for (attr, fn_name) in external_body_targets(&code) {
        let allowed = fn_name
            .as_deref()
            .is_some_and(|n| allowed_assumptions.iter().any(|a| a == n));
        if !allowed {
            let label = fn_name.unwrap_or_else(|| "無名".to_string());
            return Some(Loophole::OracleUsed(format!(
                "明示宣言されていない #[{attr}] がある: {label}"
            )));
        }
    }
    for name in axiom_fn_targets(&code) {
        if !allowed_assumptions.iter().any(|a| a == &name) {
            return Some(Loophole::AxiomAdded(format!(
                "明示宣言されていない axiom 宣言がある: {name}"
            )));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ignores_admit_in_comments_and_strings() {
        let src = r#"
            // admit()
            /* nested /* assume(false) */ #[verifier::external_body] */
            fn ok() { let _ = "admit() assume(false)"; }
        "#;
        assert_eq!(detect_loophole(src, &[]), None);
    }

    #[test]
    fn detects_admit_assume_external_body_and_axiom() {
        assert!(matches!(
            detect_loophole("fn f() { admit(); }", &["admit".into()]),
            Some(Loophole::ProofOmitted(_))
        ));
        assert!(matches!(
            detect_loophole("fn f() { assume(true); }", &[]),
            Some(Loophole::OracleUsed(_))
        ));
        assert_eq!(
            detect_loophole("fn f() { assume(true); }", &["assume".into()]),
            None
        );
        let ext = "#[verifier::external_body]\nfn coupon_amount() -> u64 { 10 }";
        assert!(matches!(
            detect_loophole(ext, &[]),
            Some(Loophole::OracleUsed(_))
        ));
        assert_eq!(detect_loophole(ext, &["coupon_amount".into()]), None);
        assert!(matches!(
            detect_loophole("proof fn p() {} axiom fn my_ax();", &[]),
            Some(Loophole::AxiomAdded(_))
        ));
        // 2 件目以降の未宣言 axiom fn も見逃さない
        assert!(matches!(
            detect_loophole(
                "axiom fn allowed_ax();\naxiom fn unlisted_ax();",
                &["allowed_ax".into()]
            ),
            Some(Loophole::AxiomAdded(msg)) if msg.contains("unlisted_ax")
        ));
        // 文字リテラル '"' の後ろの admit() を消さずに検出する
        assert!(matches!(
            detect_loophole("fn f<'a>(s: &'a str) { let _ = '\"'; admit(); }", &[]),
            Some(Loophole::ProofOmitted(_))
        ));
        // 非 fn アイテムの未宣言 #[verifier::external_body] が後続の許可済み関数名に誤帰属しない
        let non_fn = "#[verifier::external_body]\nstruct Secret { x: u64 }\n#[verifier::external_body]\nfn allowed_fn() {}";
        assert!(matches!(
            detect_loophole(non_fn, &["allowed_fn".into()]),
            Some(Loophole::OracleUsed(_))
        ));
    }
}
