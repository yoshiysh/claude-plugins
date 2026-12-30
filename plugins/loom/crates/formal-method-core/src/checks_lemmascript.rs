//! `lemmascript`（TypeScript → Lean 4 実コード直接検証）の入力契約と抜け道の静的検出（P3 #575）。
//!
//! `check-model` と実行前の `run-checks` が入力契約（`code_target` 必須・単一 `source_files`・`digest` 一致・`entry_symbol` 存在）を照合し、
//! `adapter_lemmascript` が `//@` 仕様コメントおよびコード内の `sorry`・`admit`・未宣言の `assume`・未宣言の `trusted`/`external`・未宣言の `axiom` を機械的に拒否する。

use crate::checks_common::{ascii_source, defect, tokenize};
use crate::contract::validate_against_def;
use crate::storage::sha256_bytes;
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
        ascii_source(s, |s| Ok(strip_non_spec_comments_and_strings(s)))
            .map_err(|e| bad("other", "lemmascript-form", format!("本文を受けない: {e}")))
            .ok()
    });

    let target = &p["code_target"];
    let problems = validate_against_def("CodeTarget", target);
    if !problems.is_empty() {
        bad(
            "other",
            "lemmascript-code-target",
            format!(
                "code_target が無い、または契約に合わない: {}",
                problems.join("; ")
            ),
        );
        return None;
    }
    if target["language"] != "typescript" {
        bad(
            "other",
            "lemmascript-language",
            "code_target.language は typescript でなければならない".to_string(),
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
            "lemmascript-source-files",
            "code_target のファイルが、source_files の query_ref 1 つちょうどでない（spec_files は使えない）"
                .to_string(),
        );
    }
    if let (Some(own), Some(source)) = (own, source)
        && own["digest"] != sha256_bytes(source.as_bytes()).as_str()
    {
        bad(
            "reference",
            "lemmascript-digest",
            "本文が code_target.source_files の digest と違う".to_string(),
        );
    }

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

/// 直前の非空白文字から、`/` が正規表現リテラルの開始になりうるかを判定する。
fn can_start_regex(out: &str) -> bool {
    let trimmed = out.trim_end();
    let Some(last) = trimmed.chars().last() else {
        return true;
    };
    if matches!(
        last,
        '(' | '['
            | '{'
            | ','
            | ';'
            | ':'
            | '='
            | '?'
            | '!'
            | '&'
            | '|'
            | '^'
            | '~'
            | '+'
            | '-'
            | '*'
            | '%'
            | '<'
            | '>'
            | '\n'
    ) {
        return true;
    }
    let tail_word: String = trimmed
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    matches!(
        tail_word.as_str(),
        "return"
            | "throw"
            | "case"
            | "typeof"
            | "void"
            | "delete"
            | "in"
            | "instanceof"
            | "of"
            | "await"
            | "yield"
    )
}

/// TypeScript ソースから通常コメント（`//@` 仕様コメントは残す）・文字列リテラル・正規表現リテラルを空白へ置換する。
/// テンプレートリテラル `` `...${expr}...` `` の `${ ... }` 内は実コードとして保持する。
pub fn strip_non_spec_comments_and_strings(src: &str) -> String {
    let chars: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    // テンプレートリテラル `${ ... }` の入れ子ブレース深さスタック
    let mut tpl_braces: Vec<usize> = Vec::new();

    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();

        if c == '/' && next == Some('/') {
            if chars.get(i + 2) == Some(&'@') {
                out.push_str("//@");
                i += 3;
                while i < chars.len() && chars[i] != '\n' {
                    out.push(chars[i]);
                    i += 1;
                }
            } else {
                while i < chars.len() && chars[i] != '\n' {
                    i += 1;
                }
                out.push(' ');
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            if i + 1 < chars.len() {
                i += 2;
            } else {
                i = chars.len();
            }
            out.push(' ');
        } else if c == '/' && next != Some('/') && next != Some('*') && can_start_regex(&out) {
            // 正規表現リテラル `/.../`（文字クラス `[...]` 内の `/` とエスケープを考慮）
            let mut j = i + 1;
            let mut in_class = false;
            let mut closed = false;
            while j < chars.len() && chars[j] != '\n' {
                if chars[j] == '\\' {
                    j += 2;
                    continue;
                }
                if chars[j] == '[' {
                    in_class = true;
                } else if chars[j] == ']' {
                    in_class = false;
                } else if chars[j] == '/' && !in_class {
                    j += 1;
                    while j < chars.len() && chars[j].is_ascii_alphabetic() {
                        j += 1;
                    }
                    closed = true;
                    break;
                }
                j += 1;
            }
            if closed {
                out.push(' ');
                i = j;
            } else {
                out.push(c);
                i += 1;
            }
        } else if c == '"' || c == '\'' {
            let quote = c;
            i += 1;
            while i < chars.len() && chars[i] != quote {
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
        } else if c == '`' {
            // テンプレートリテラル本体を読み、`${` に出会ったらコード走査へ戻る
            i += 1;
            out.push(' ');
            while i < chars.len() {
                if chars[i] == '\\' {
                    i += 2;
                } else if chars[i] == '$' && chars.get(i + 1) == Some(&'{') {
                    tpl_braces.push(0);
                    out.push(' ');
                    i += 2;
                    break;
                } else if chars[i] == '`' {
                    i += 1;
                    break;
                } else {
                    i += 1;
                }
            }
        } else if c == '{' && !tpl_braces.is_empty() {
            if let Some(depth) = tpl_braces.last_mut() {
                *depth += 1;
            }
            out.push(c);
            i += 1;
        } else if c == '}' && !tpl_braces.is_empty() {
            if *tpl_braces.last().unwrap() == 0 {
                tpl_braces.pop();
                out.push(' ');
                i += 1;
                // テンプレートリテラルの続きへ戻る
                while i < chars.len() {
                    if chars[i] == '\\' {
                        i += 2;
                    } else if chars[i] == '$' && chars.get(i + 1) == Some(&'{') {
                        tpl_braces.push(0);
                        out.push(' ');
                        i += 2;
                        break;
                    } else if chars[i] == '`' {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
            } else {
                if let Some(depth) = tpl_braces.last_mut() {
                    *depth -= 1;
                }
                out.push(c);
                i += 1;
            }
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

fn has_word(code: &str, word: &str) -> bool {
    code.match_indices(word).any(|(at, _)| {
        !code[..at].ends_with(is_ident_char) && !code[at + word.len()..].starts_with(is_ident_char)
    })
}

/// 行頭だけでなく行中の `//@` 仕様コメントもすべて抽出する。
fn spec_lines(code: &str) -> Vec<&str> {
    code.lines()
        .filter_map(|line| line.split_once("//@").map(|(_, spec)| spec.trim()))
        .collect()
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
        let Some((_, spec)) = line.split_once("//@") else {
            continue;
        };
        let spec = spec.trim();
        let directive = ["trusted", "external"].into_iter().find(|d| {
            spec.strip_prefix(d)
                .is_some_and(|rest| !rest.starts_with(is_ident_char))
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
/// - `//@ ... axiom <name>` は `<name>` が `allowed_assumptions` に無い限り `AxiomAdded`。
pub fn detect_loophole(source: &str, allowed_assumptions: &[String]) -> Option<Loophole> {
    let code = strip_non_spec_comments_and_strings(source);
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
            /* //@ sorry */
            //@ requires total >= 0
            //@ ensures result == 0 || result == 5
            export function calcFee(total: number): number {
                const msg = "sorry assume(false) //@ sorry";
                const single = 'admit()';
                const tmpl = `//@ axiom bad`;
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
    }
}
