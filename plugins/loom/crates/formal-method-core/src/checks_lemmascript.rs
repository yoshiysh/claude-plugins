//! `lemmascript`（TypeScript → Lean 4 実コード直接検証）の入力契約と抜け道の静的検出（P3 #575）。
//!
//! `check-model` と実行前の `run-checks` が入力契約（`code_target` 必須・単一 `source_files`・`digest` 一致・`entry_symbol` 存在）を照合し、
//! `adapter_lemmascript` が、宣言していない前提と証明の省略（`detect_loophole`）を拒む。見るのは入力の字句だけで、生成された Lean の公理は見ない。

use crate::checks_common::{ascii_source, check_code_target, defect, tokenize};
use serde_json::Value;
use std::collections::BTreeMap;

/// 契約を満たした LemmaScript 検証対象。
#[derive(Debug, Clone)]
pub struct Target<'a> {
    pub entry_symbol: &'a str,
    pub source: &'a str,
    pub allowed_assumptions: Vec<String>,
}

/// ソースコード・`//@` 仕様コメントから機械検出された証明の抜け道。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Loophole {
    ProofOmitted(String),
    OracleUsed(String),
    AxiomAdded(String),
}

/// 1 つの性質の `lemmascript` モデルを照合する。欠陥が無ければ実行に使う値を返す。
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

    let query_ref = p["query_ref"].as_str();
    let source = query_ref
        .filter(|q| q.ends_with(".ts") || q.ends_with(".mts"))
        .and_then(|q| files.get(q))
        .map(String::as_str);
    if source.is_none() {
        bad(
            "reference",
            "lemmascript-query",
            "query_ref が .ts / .mts でない、またはその本文が無い".to_string(),
        );
    }
    let code = source.and_then(|s| {
        ascii_source(s, strip_non_spec_comments_and_strings)
            .map_err(|e| bad("other", "lemmascript-form", format!("本文を受けない: {e}")))
            .ok()
    });

    let target = check_code_target(p, source, "typescript", "lemmascript", &mut bad)?;
    let entry_symbol = target["entry_symbol"].as_str()?;
    let name = entry_symbol.rsplit('.').next().unwrap_or_default();
    if let Some(code) = code {
        let non_spec: String = code
            .lines()
            .map(|l| l.split("//@").next().unwrap_or(l))
            .collect::<Vec<_>>()
            .join("\n");
        let toks = tokenize(&non_spec);
        let declared = toks
            .windows(2)
            .any(|w| matches!(w[0], "function" | "const" | "let") && w[1] == name);
        if !declared {
            bad(
                "reference",
                "lemmascript-entry-symbol",
                format!("本文に、code_target.entry_symbol（{entry_symbol}）の関数・宣言が無い"),
            );
        }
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

/// 直前の字句から見た、次の `/` の読み方。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Slash {
    Regex,
    Division,
    /// 構文を解かないと決まらない（`)`・`}`・`>`・後置と区別できない `!`・`++`・`--` の後ろなど）。
    Unknown,
}

/// 識別子に使えず、後ろに式が続く語。`of`・`await`・`yield` は識別子に、`void` は型にもなるので、どちらとも決めない。
const BEFORE_EXPRESSION: [&str; 12] = [
    "return",
    "throw",
    "case",
    "typeof",
    "delete",
    "in",
    "instanceof",
    "new",
    "else",
    "do",
    "default",
    "extends",
];
const CONTEXTUAL: [&str; 4] = ["of", "await", "yield", "void"];

fn starts_with(chars: &[char], text: &str) -> bool {
    text.chars()
        .enumerate()
        .all(|(i, c)| chars.get(i) == Some(&c))
}

/// 正規表現・文字列の本体（始まりの記号の後ろ）を読み、終わりの記号の後ろまでの長さを返す。改行までに閉じなければ `None`。
fn literal_len(body: &[char], close: char) -> Option<usize> {
    let mut in_class = false;
    let mut i = 0;
    while let Some(&c) = body.get(i) {
        match c {
            '\n' => return None,
            '\\' if body.get(i + 1) == Some(&'\n') => return None,
            '\\' => i += 1,
            '[' if close == '/' => in_class = true,
            ']' => in_class = false,
            _ if c == close && !in_class => return Some(i + 1),
            _ => {}
        }
        i += 1;
    }
    None
}

/// テンプレートの本文を読み、閉じる `` ` `` か `${` の後ろまでの長さと、`${` で止まったかを返す。閉じなければ `None`。
fn template_len(body: &[char]) -> Option<(usize, bool)> {
    let mut i = 0;
    while let Some(&c) = body.get(i) {
        match c {
            '\\' => i += 1,
            '`' => return Some((i + 1, false)),
            '$' if body.get(i + 1) == Some(&'{') => return Some((i + 2, true)),
            _ => {}
        }
        i += 1;
    }
    None
}

/// TypeScript ソースから通常コメント（`//@` 仕様コメントは残す）・文字列リテラル・正規表現リテラルを空白へ置換する。
/// テンプレートリテラル `` `...${expr}...` `` の `${ ... }` 内は実コードとして保持する。
///
/// 読み違えると `//@` の指示がリテラルの中に隠れるので、字句だけで決められない本文は、理由を返して受けない。
pub fn strip_non_spec_comments_and_strings(src: &str) -> Result<String, String> {
    // TypeScript は `#!` の行を読み飛ばし、U+2028・U+2029 を改行として読む
    if src.starts_with("#!") {
        return Err("`#!` で始まる行（shebang）がある".to_string());
    }
    if src.contains(['\u{2028}', '\u{2029}']) {
        return Err("改行として読まれる U+2028・U+2029 がある".to_string());
    }
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut slash = Slash::Regex;
    // `...` でない `.` か `#` の直後の語の読み方。予約語でも名前になるが、`1.` の後ろでは名前か予約語かを決めない
    let mut member: Option<Slash> = None;
    let mut after_number = false;
    // テンプレートリテラル `${ ... }` の入れ子ブレース深さスタック
    let mut tpl_braces: Vec<usize> = Vec::new();
    let refuse = |at: usize, what: &str| {
        let line = chars[..at].iter().filter(|c| **c == '\n').count() + 1;
        Err(format!("{line} 行目: {what}"))
    };

    let in_word = |c: char| c.is_alphanumeric() || "_$\\".contains(c);

    while i < chars.len() {
        let c = chars[i];
        let rest = &chars[i..];
        let line_end = || i + rest.iter().position(|c| *c == '\n').unwrap_or(rest.len());

        if starts_with(rest, "//") {
            let end = line_end();
            if starts_with(rest, "//@") {
                out.extend(&chars[i..end]);
            } else {
                out.push(' ');
            }
            i = end;
            continue;
        }
        if starts_with(rest, "/*") {
            let Some(len) = rest[2..].windows(2).position(|w| w == ['*', '/']) else {
                return refuse(i, "ブロックコメントが閉じない");
            };
            if rest[2..2 + len].contains(&'\n') && slash == Slash::Division {
                slash = Slash::Unknown;
            }
            out.push(' ');
            i += len + 4;
            continue;
        }
        if c.is_whitespace() {
            // 型注釈などの後ろの改行で文が終わると、次の `/` は正規表現を始める
            if c == '\n' && slash == Slash::Division {
                slash = Slash::Unknown;
            }
            out.push(c);
            i += 1;
            continue;
        }

        let after_member = member.take();
        let number = std::mem::take(&mut after_number);
        if c == '/' {
            match slash {
                Slash::Regex => {
                    let Some(len) = literal_len(&rest[1..], '/') else {
                        return refuse(i, "正規表現が行の中で閉じない");
                    };
                    let flags = rest[1 + len..].iter().take_while(|c| in_word(**c));
                    i += 1 + len + flags.count();
                    out.push(' ');
                    slash = Slash::Division;
                }
                Slash::Division => {
                    out.push(c);
                    i += 1;
                    slash = Slash::Regex;
                }
                Slash::Unknown => {
                    let end = line_end();
                    let line: String = chars[i + 1..end].iter().collect();
                    let hides = line.contains(['"', '\'', '`'])
                        || line.contains("//")
                        || line.contains("/*")
                        || line.trim_end().ends_with(['.', '#'])
                        || (!tpl_braces.is_empty() && line.contains(['{', '}']));
                    if hides {
                        return refuse(
                            i,
                            "除算か正規表現かを決められない `/` の後ろに、引用符・コメントなどがある",
                        );
                    }
                    out.extend(&chars[i..end]);
                    i = end;
                }
            }
        } else if c == '"' || c == '\'' {
            let Some(len) = literal_len(&rest[1..], c) else {
                return refuse(i, "文字列が行の中で閉じない");
            };
            i += 1 + len;
            out.push(' ');
            slash = Slash::Division;
        } else if c == '`' || (c == '}' && tpl_braces.last() == Some(&0)) {
            if c == '}' {
                tpl_braces.pop();
            }
            let Some((len, opened)) = template_len(&rest[1..]) else {
                return refuse(i, "テンプレートが閉じない");
            };
            i += 1 + len;
            out.push(' ');
            slash = if opened {
                tpl_braces.push(0);
                Slash::Regex
            } else {
                Slash::Division
            };
        } else if in_word(c) {
            let word: String = rest.iter().take_while(|c| in_word(**c)).collect();
            after_number = c.is_ascii_digit();
            slash = if after_number {
                Slash::Division
            } else if let Some(reading) = after_member {
                reading
            } else if BEFORE_EXPRESSION.contains(&word.as_str()) {
                Slash::Regex
            } else if CONTEXTUAL.contains(&word.as_str()) {
                Slash::Unknown
            } else {
                Slash::Division
            };
            out.push_str(&word);
            i += word.chars().count();
        } else {
            let len = match () {
                () if starts_with(rest, "...") => 3,
                () if ["++", "--", "=>"].iter().any(|t| starts_with(rest, t)) => 2,
                () => 1,
            };
            slash = match c {
                '.' | '#' if len == 1 => {
                    member = Some(if number {
                        Slash::Unknown
                    } else {
                        Slash::Division
                    });
                    Slash::Division
                }
                '!' if slash == Slash::Regex => Slash::Regex,
                '+' | '-' if len == 2 => Slash::Unknown,
                ']' => Slash::Division,
                '.' | '(' | '[' | '{' | ',' | ';' | ':' | '=' | '?' | '&' | '|' | '^' | '~'
                | '+' | '-' | '*' | '%' | '<' => Slash::Regex,
                _ => Slash::Unknown,
            };
            if let Some(depth) = tpl_braces.last_mut() {
                match c {
                    '{' => *depth += 1,
                    '}' => *depth -= 1,
                    _ => {}
                }
            }
            out.extend(&rest[..len]);
            i += len;
        }
    }
    if !tpl_braces.is_empty() {
        return refuse(chars.len(), "テンプレートの `${` が閉じない");
    }
    // ここの読みが TypeScript と食い違うと、`assume`・`axiom`・`trusted` などの指示が、除去した部分に隠れる
    if src.matches("//@").count() != out.matches("//@").count() {
        return Err("`//@` が文字列・テンプレート・正規表現・ほかのコメントの中にある".to_string());
    }
    Ok(out)
}

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn has_word(code: &str, word: &str) -> bool {
    code.match_indices(word).any(|(at, _)| {
        !code[..at].ends_with(is_ident_char) && !code[at + word.len()..].starts_with(is_ident_char)
    })
}

/// 生の本文の `//@` の直後に書いた `directive`。`lsc` は `extern` を関数の全文から、`skip` を先頭のコメントの範囲から、どちらも生の文字列で探す。
/// 従うにはこの並びが本文に要るので、字句を読まずに探せば、`lsc` の読む範囲を全て含む。
fn has_raw_directive(source: &str, directive: &str) -> bool {
    source.split("//@").skip(1).any(|rest| {
        rest.trim_start_matches(|c: char| c.is_whitespace() && c != '\n' && c != '\r')
            .strip_prefix(directive)
            .is_some_and(|after| !after.starts_with(is_ident_char))
    })
}

/// 1 行の中の全ての `//@` の、次の `//@` か行末までの本文。
fn specs_in(line: &str) -> impl Iterator<Item = &str> {
    line.split("//@").skip(1).map(str::trim)
}

fn spec_lines(code: &str) -> Vec<&str> {
    code.lines().flat_map(specs_in).collect()
}

/// `//@` 仕様行内の `axiom <name>` を全件抽出する。
fn axiom_targets(specs: &[&str]) -> Vec<String> {
    let mut found = Vec::new();
    for line in specs {
        for (at, _) in line.match_indices("axiom") {
            if line[..at].ends_with(is_ident_char) {
                continue;
            }
            let rest = &line[at + "axiom".len()..];
            if rest.starts_with(is_ident_char) {
                continue;
            }
            let name: String = rest
                .trim_start()
                .chars()
                .take_while(|&c| is_ident_char(c))
                .collect();
            found.push(if name.is_empty() {
                "axiom".to_string()
            } else {
                name
            });
        }
    }
    found
}

/// `//@ trusted` / `//@ external` 直後の同一アイテムヘッダ内の `function <name>` を抽出する。
fn trusted_targets(code: &str) -> Vec<(String, Option<String>)> {
    let mut found = Vec::new();
    let lines: Vec<&str> = code.lines().collect();
    for (idx, line) in lines.iter().enumerate() {
        let directive = ["trusted", "external"].into_iter().find(|d| {
            specs_in(line).any(|spec| {
                spec.strip_prefix(d)
                    .is_some_and(|rest| !rest.starts_with(is_ident_char))
            })
        });
        let Some(directive) = directive else {
            continue;
        };
        let next_code = lines[idx + 1..]
            .iter()
            .map(|l| l.split("//@").next().unwrap_or(l).trim())
            .find(|l| !l.is_empty());
        let fn_name = next_code.and_then(|decl| {
            let header_end = decl.find(['{', ';']).unwrap_or(decl.len());
            let header = &decl[..header_end];
            header.find("function").and_then(|pos| {
                let before = &header[..pos];
                let after = &header[pos + "function".len()..];
                if before.ends_with(is_ident_char) || after.starts_with(is_ident_char) {
                    return None;
                }
                let name: String = after
                    .trim_start()
                    .chars()
                    .take_while(|&c| is_ident_char(c))
                    .collect();
                (!name.is_empty()).then_some(name)
            })
        });
        found.push((directive.to_string(), fn_name));
    }
    found
}

/// LemmaScript（TypeScript + `//@` 仕様コメント）内の証明の抜け道を機械検出する。
/// - `sorry` / `admit` は仕様コメント・コード本体のいずれでも（別名参照・型引数付き呼び出しを含むトークン単位）明示前提で許可しない（常に `ProofOmitted`）。
/// - `assume` は仕様コメント・コード本体のいずれでも `allowed_assumptions` に `"assume"` が無い限り `OracleUsed`。
/// - `//@ trusted` / `//@ external` は対象関数名が `allowed_assumptions` に無い限り `OracleUsed`。
/// - `//@ extern` / `//@ skip` は、宣言しても、コメントや文字列の中にあっても `OracleUsed`。どの関数に掛かるかを `lsc` は字句でなく構文木から決めるので、宣言した名前と照らせない。
/// - 字句だけで決められない本文は `OracleUsed`。
/// - `//@ ... axiom <name>` は `<name>` が `allowed_assumptions` に無い限り `AxiomAdded`。
pub fn detect_loophole(source: &str, allowed_assumptions: &[String]) -> Option<Loophole> {
    for (directive, effect) in [
        ("extern", "本体を検証せずに公理を置く"),
        ("skip", "文を検証のモデルから外す"),
    ] {
        if has_raw_directive(source, directive) {
            return Some(Loophole::OracleUsed(format!(
                "宣言しても許さない //@ {directive}（{effect}）がある"
            )));
        }
    }
    let code = match strip_non_spec_comments_and_strings(source) {
        Ok(code) => code,
        Err(e) => {
            return Some(Loophole::OracleUsed(format!(
                "本文の字句を決められない: {e}"
            )));
        }
    };
    let specs = spec_lines(&code);

    for line in &specs {
        if has_word(line, "sorry") {
            return Some(Loophole::ProofOmitted(
                "//@ 仕様コメント内に sorry による証明省略が含まれている".to_string(),
            ));
        }
        if has_word(line, "admit") {
            return Some(Loophole::ProofOmitted(
                "//@ 仕様コメント内に admit による証明省略が含まれている".to_string(),
            ));
        }
    }

    let code_body: String = code
        .lines()
        .map(|l| l.split("//@").next().unwrap_or(l))
        .collect::<Vec<_>>()
        .join("\n");
    let body_tokens = tokenize(&code_body);
    if body_tokens.contains(&"sorry") {
        return Some(Loophole::ProofOmitted(
            "コード本体に sorry が含まれている".to_string(),
        ));
    }
    if body_tokens.contains(&"admit") {
        return Some(Loophole::ProofOmitted(
            "コード本体に admit による証明省略が含まれている".to_string(),
        ));
    }

    let has_spec_assume = specs.iter().any(|l| has_word(l, "assume"));
    let has_body_assume = body_tokens.contains(&"assume");
    if (has_spec_assume || has_body_assume) && !allowed_assumptions.iter().any(|a| a == "assume") {
        return Some(Loophole::OracleUsed(
            "明示宣言されていない assume が含まれている".to_string(),
        ));
    }

    for (directive, fn_name) in trusted_targets(&code) {
        let allowed = fn_name
            .as_deref()
            .is_some_and(|n| allowed_assumptions.iter().any(|a| a == n));
        if !allowed {
            let label = fn_name.unwrap_or_else(|| "無名".to_string());
            return Some(Loophole::OracleUsed(format!(
                "明示宣言されていない //@ {directive} がある: {label}"
            )));
        }
    }

    for name in axiom_targets(&specs) {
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
    fn ignores_non_spec_comments_and_strings() {
        let src = r#"
            // sorry admit assume(false)
            /* sorry */
            //@ requires total >= 0
            //@ ensures result == 0 || result == 5
            export function calcFee(total: number): number {
                const msg = "sorry assume(false)";
                const single = 'admit()';
                const tmpl = `axiom bad`;
                return total >= 50 ? 0 : 5;
            }
        "#;
        assert_eq!(detect_loophole(src, &[]), None);
    }

    #[test]
    fn detects_sorry_admit_assume_trusted_external_and_multiple_axioms() {
        assert!(matches!(
            detect_loophole("//@ proof sorry\nexport function f() {}", &["sorry".into()]),
            Some(Loophole::ProofOmitted(_))
        ));
        assert!(matches!(
            detect_loophole("export function f() { admit(); }", &[]),
            Some(Loophole::ProofOmitted(_))
        ));
        assert!(matches!(
            detect_loophole("//@ assume x > 0\nexport function f(x: number) {}", &[]),
            Some(Loophole::OracleUsed(_))
        ));
        assert_eq!(
            detect_loophole(
                "//@ assume x > 0\nexport function f(x: number) {}",
                &["assume".into()]
            ),
            None
        );
        let trusted = "//@ trusted\nexport function couponDiscount(): number { return 10; }";
        assert!(matches!(
            detect_loophole(trusted, &[]),
            Some(Loophole::OracleUsed(_))
        ));
        assert_eq!(detect_loophole(trusted, &["couponDiscount".into()]), None);
        let external = "//@ external\nexport function extApi(): number { return 1; }";
        assert!(matches!(
            detect_loophole(external, &[]),
            Some(Loophole::OracleUsed(_))
        ));
        assert!(matches!(
            detect_loophole(
                "//@ axiom ok_ax\n//@ axiom bad_ax\nexport function f() {}",
                &["ok_ax".into()]
            ),
            Some(Loophole::AxiomAdded(msg)) if msg.contains("bad_ax")
        ));
        assert!(matches!(
            detect_loophole(
                "export function f() {\n//@ skip\ng(); }",
                &["skip".into(), "f".into(), "g".into()]
            ),
            Some(Loophole::OracleUsed(_))
        ));
    }

    /// `<<<<<<<` の行は `lsc` には空白なので、テンプレートとコメントの範囲が字句処理と食い違う。
    #[test]
    fn extern_and_skip_are_refused_wherever_they_are_written() {
        let allowed = ["f", "g", "extern", "skip", "f_spec", "g_spec"].map(String::from);
        for src in [
            "//@ extern\n//@ ensures \\result === 1\nfunction f(): number { return 2; }",
            "//@ extern g\nfunction f(): number { return 2; }",
            "/*\n//@ extern\n*/\nfunction f(): number { return 2; }",
            "/*\n//@ skip\n*/\nfunction f(): number { return 2; }",
            "function f(): string { return `\n//@ extern\n`; }",
            "function f(): string { return `\n//@ skip\n`; }",
            "function f(): number {\n//@ extern\nfunction g(): number { return 1; }\nreturn g(); }",
            "<<<<<<< `\n//@ extern\n=======\n>>>>>>> `\nfunction f(): number { return 2; }",
            "<<<<<<< `\n0;\n/* ` //@ requires x > 0 */ //@ extern\nconst f = (x: number): number => {\n//@ ensures \\result === 99\nreturn x; };",
            "<<<<<<< `\n0;\n/* ` //@ requires x > 0 */ //@ skip\nfunction f(): number { return 2; }",
            "//@ requires a //@ extern",
            "//@ requires a\r//@ extern\rfunction f(): number { return 2; }",
            "const s = '//@\textern';",
        ] {
            let found = detect_loophole(src, &allowed);
            assert!(
                matches!(found, Some(Loophole::OracleUsed(_))),
                "{src}: {found:?}"
            );
        }
    }

    #[test]
    fn words_that_only_contain_extern_or_skip_are_not_directives() {
        for src in [
            "//@ requires extern_ok",
            "//@ ensures skipped",
            "//@ extern_ok",
            "//@ skipped",
            "//@ requires extern",
            "//@\nextern",
        ] {
            assert_eq!(detect_loophole(src, &[]), None, "{src}");
        }
    }

    #[test]
    fn every_directive_on_a_line_is_read() {
        for directive in ["assume false", "trusted", "external", "axiom bad", "sorry"] {
            for before in ["", "<<<<<<< `\n0;\n/* ` "] {
                let src = format!(
                    "{before}//@ requires x > 0 */ //@ {directive}\nfunction f(): number {{ return 2; }}"
                );
                assert!(detect_loophole(&src, &[]).is_some(), "{src}");
            }
        }
    }

    #[test]
    fn a_directive_inside_a_removed_part_is_refused() {
        for src in [
            "/* //@ x */",
            "// a //@ x",
            "const y = 'a //@ x';",
            "const y = `a //@ x`;",
            "const y = `${a}//@ x`;",
            "const y = /[//@]/;",
        ] {
            let read = strip_non_spec_comments_and_strings(src);
            assert!(read.is_err(), "{src}: {read:?}");
        }
        let kept = "//@ requires a //@ ensures b";
        assert_eq!(
            strip_non_spec_comments_and_strings(kept).as_deref(),
            Ok(kept)
        );
    }

    #[test]
    fn detects_static_bypass_attempts() {
        // 1. テンプレートリテラル埋め込み `${admit()}`
        assert!(matches!(
            detect_loophole("export function f() { return `${admit()}`; }", &[]),
            Some(Loophole::ProofOmitted(_))
        ));
        // 2. 正規表現リテラル内のクォート `/'/` の後ろに書いた `//@ proof sorry`
        assert!(matches!(
            detect_loophole(
                "export function f() { const r = /'/;\n//@ proof sorry\nreturn r; }",
                &[]
            ),
            Some(Loophole::ProofOmitted(_))
        ));
        // 3. 同一行のコード末尾に書いた `//@ assume false`
        assert!(matches!(
            detect_loophole(
                "export function f() { const x = 1; //@ assume false\nreturn x; }",
                &[]
            ),
            Some(Loophole::OracleUsed(_))
        ));
        // 4. 別名参照 `const g = admit; g();` や型引数付き `admit<void>()`
        assert!(matches!(
            detect_loophole("export function f() { const g = admit; g(); }", &[]),
            Some(Loophole::ProofOmitted(_))
        ));
        assert!(matches!(
            detect_loophole("export function f() { admit<void>(); }", &[]),
            Some(Loophole::ProofOmitted(_))
        ));
        // 5. 字句の読み違いで、`//@` の指示が文字列か正規表現の中に見える
        for src in [
            "if (ok) /'/.test(s);\n//@ assume false\nconst t = 'x';",
            "const y = a! / 2; //@ axiom bad",
            "const y = a++ / 2; //@ axiom bad",
            "const y = \"a\" / 2; //@ axiom bad",
            "const y = `a` / 2; //@ axiom bad",
            "const y = /a/ / 2; //@ axiom bad",
            "const y = (a as Box<number>) / 2; //@ axiom bad",
            "const y = a as Box<number> / 2; //@ axiom bad",
            "const y = o.in / 2; //@ axiom bad",
            "const y = of / 2; //@ axiom bad",
            "const y = 1. in /'/; //@ assume false '",
            "const y = a as void / 2; //@ axiom bad",
            "const y = a as const / 2; //@ axiom bad",
            "const y = /a/in / 2; //@ axiom bad",
            "const y = (a) / b.\nin / 2; //@ axiom bad",
            "if (a) b(); else /'/.test(s); //@ assume false '",
            "let a: number\n/'/.test(s); //@ assume false '",
            "const y = `${/'/.test(s)}`; //@ assume false '",
            "const y = `${f(() => { if (ok) /}}/.test(s);\n//@ axiom bad\n})}`;",
            "if (ok) /re/\n/ 2; //@ axiom bad",
            "const y = 'a\n//@ axiom bad\n';",
            "const y = `a\n//@ axiom bad\n",
            "const y = `${a\n//@ axiom bad\n",
            "/* a\n//@ axiom bad\n",
            "#! /*\n//@ axiom bad\n/* */",
            "// a\u{2028}//@ axiom bad",
        ] {
            assert!(detect_loophole(src, &[]).is_some(), "{src}");
        }
    }

    #[test]
    fn ordinary_divisions_and_regexes_are_read() {
        for src in [
            "const y = a / 2; // 半分",
            "const y = xs[0] / 2; // 半分",
            "const y = 1. / 2; // 半分",
            "const y = 1.5 / 2; // 半分",
            "const y = \"a\".length / 2; // 半分",
            "const y = (a + b) / 2;",
            "const y = a! / 2;",
            "if (a / 2 > 1) { return b / 2; }",
            "const r = /['\"`]\\/[/]/g; // 引用符",
            "const r = /a/g / 2; // 半分",
            "return /'/.test(s) || !/\"/.test(s);",
            "xs.filter((s) => /'/.test(s));",
            "f(.../'/.exec(s));",
            "const y = `${a / 2}${/'/.test(s)}`;",
        ] {
            assert_eq!(detect_loophole(src, &[]), None, "{src}");
        }
    }
}
