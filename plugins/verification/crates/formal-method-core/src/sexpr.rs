//! SMT-LIB の S 式パーサ・記号抽出・SMT 規約検査（`sexpr.mjs`, `adapters/z3.mjs`, `ablation.mjs` の Rust 移植）。
//! `TopForm.start` / `end` は Node（JS 文字列の添字）と同じ UTF-16 コード単位の位置で返す。

use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SExpr {
    Atom(String),
    List(Vec<SExpr>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopForm {
    pub node: SExpr,
    pub start: usize,
    pub end: usize,
}

const RESERVED: [&str; 42] = [
    "assert",
    "and",
    "or",
    "not",
    "xor",
    "=>",
    "=",
    "distinct",
    "ite",
    "let",
    "forall",
    "exists",
    "true",
    "false",
    "+",
    "-",
    "*",
    "/",
    "div",
    "mod",
    "abs",
    "<",
    "<=",
    ">",
    ">=",
    "to_real",
    "to_int",
    "is_int",
    "select",
    "store",
    "Int",
    "Real",
    "Bool",
    "Array",
    "!",
    "named",
    "pattern",
    "as",
    "_",
    "declare-const",
    "declare-fun",
    "define-fun",
];

const FORBIDDEN_SMT_COMMANDS: [&str; 6] =
    ["get-model", "set-option", "push", "pop", "reset", "exit"];

/// 文字列リテラル（`bytes[start] == b'"'`）の閉じ引用符のバイト位置。`""` はエスケープ。
pub fn string_literal_close(bytes: &[u8], start: usize) -> Option<usize> {
    let mut j = start + 1;
    while j < bytes.len() {
        if bytes[j] == b'"' {
            if j + 1 < bytes.len() && bytes[j + 1] == b'"' {
                j += 2;
                continue;
            }
            return Some(j);
        }
        j += 1;
    }
    None
}

/// バイト位置から UTF-16 コード単位位置（JS 文字列の添字と同じ）への対応表を作る。
fn byte_to_utf16_table(text: &str) -> Vec<usize> {
    let mut table = vec![0usize; text.len() + 1];
    let mut u16_pos = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        let len_b = ch.len_utf8();
        for slot in &mut table[byte_idx..byte_idx + len_b] {
            *slot = u16_pos;
        }
        u16_pos += ch.len_utf16();
    }
    table[text.len()] = u16_pos;
    table
}

enum TokenKind {
    LParen,
    RParen,
    Atom(String),
}

struct Token {
    kind: TokenKind,
    at: usize,
    end: usize,
}

/// トップレベルの S 式一覧をパースする（`start`/`end` は JS と同じ UTF-16 コード単位位置）。
pub fn parse_forms(text: &str) -> Result<Vec<TopForm>, String> {
    let bytes = text.as_bytes();
    let u16_at = byte_to_utf16_table(text);
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b';' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'(' {
            tokens.push(Token {
                kind: TokenKind::LParen,
                at: u16_at[i],
                end: u16_at[i + 1],
            });
            i += 1;
            continue;
        }
        if b == b')' {
            tokens.push(Token {
                kind: TokenKind::RParen,
                at: u16_at[i],
                end: u16_at[i + 1],
            });
            i += 1;
            continue;
        }
        if b == b'"' {
            let close =
                string_literal_close(bytes, i).ok_or_else(|| "閉じていない文字列".to_string())?;
            tokens.push(Token {
                kind: TokenKind::Atom(text[i..=close].to_string()),
                at: u16_at[i],
                end: u16_at[close + 1],
            });
            i = close + 1;
            continue;
        }
        if b == b'|' {
            let mut close = None;
            let mut j = i + 1;
            while j < bytes.len() {
                if bytes[j] == b'|' {
                    close = Some(j);
                    break;
                }
                j += 1;
            }
            let close = close.ok_or_else(|| "閉じていない |記号|".to_string())?;
            tokens.push(Token {
                kind: TokenKind::Atom(text[i + 1..close].to_string()),
                at: u16_at[i],
                end: u16_at[close + 1],
            });
            i = close + 1;
            continue;
        }
        let start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && !matches!(bytes[i], b'(' | b')' | b';' | b'"')
        {
            i += 1;
        }
        tokens.push(Token {
            kind: TokenKind::Atom(text[start..i].to_string()),
            at: u16_at[start],
            end: u16_at[i],
        });
    }

    let mut forms = Vec::new();
    let mut stack: Vec<(Vec<SExpr>, usize)> = Vec::new();
    for tok in tokens {
        match tok.kind {
            TokenKind::LParen => stack.push((Vec::new(), tok.at)),
            TokenKind::RParen => {
                let (list, at) = stack
                    .pop()
                    .ok_or_else(|| "対応の無い閉じ括弧".to_string())?;
                if let Some((parent, _)) = stack.last_mut() {
                    parent.push(SExpr::List(list));
                } else {
                    forms.push(TopForm {
                        node: SExpr::List(list),
                        start: at,
                        end: tok.end,
                    });
                }
            }
            TokenKind::Atom(v) => {
                if let Some((parent, _)) = stack.last_mut() {
                    parent.push(SExpr::Atom(v));
                } else {
                    forms.push(TopForm {
                        node: SExpr::Atom(v),
                        start: tok.at,
                        end: tok.end,
                    });
                }
            }
        }
    }
    if !stack.is_empty() {
        return Err("閉じていない括弧".to_string());
    }
    Ok(forms)
}

/// 文字列リテラルの外の注釈（`;` から行末）を除く（`sexpr.mjs` の `stripComments`）。
pub fn strip_comments(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            let end = string_literal_close(bytes, i).unwrap_or(bytes.len().saturating_sub(1));
            out.extend_from_slice(&bytes[i..=end]);
            i = end + 1;
            continue;
        }
        if bytes[i] == b';' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_numeric_literal(s: &str) -> bool {
    let s = s.strip_prefix('-').unwrap_or(s);
    if s.is_empty() {
        return false;
    }
    if let Some((a, b)) = s.split_once('.') {
        !a.is_empty()
            && !b.is_empty()
            && a.bytes().all(|c| c.is_ascii_digit())
            && b.bytes().all(|c| c.is_ascii_digit())
    } else {
        s.bytes().all(|c| c.is_ascii_digit())
    }
}

fn not_symbol(a: &str) -> bool {
    a.is_empty()
        || RESERVED.contains(&a)
        || a.starts_with(':')
        || a.starts_with('#')
        || a.starts_with('"')
        || is_numeric_literal(a)
}

/// 項の中の記号を、現れた順に重複なく返す。`let`/`forall`/`exists` の束縛と呼び出し側の束縛を除く。
pub fn symbols_of(term: &SExpr, bound: &BTreeSet<String>, out: &mut Vec<String>) {
    let mut seen: BTreeSet<String> = out.iter().cloned().collect();
    visit_symbols(term, bound, &mut seen, out);
}

fn visit_symbols(
    node: &SExpr,
    scope: &BTreeSet<String>,
    seen: &mut BTreeSet<String>,
    out: &mut Vec<String>,
) {
    match node {
        SExpr::Atom(a) => {
            if !not_symbol(a) && !scope.contains(a) && seen.insert(a.clone()) {
                out.push(a.clone());
            }
        }
        SExpr::List(items) => {
            if items.is_empty() {
                return;
            }
            if let SExpr::Atom(binder) = &items[0]
                && matches!(binder.as_str(), "let" | "forall" | "exists")
                && let Some(SExpr::List(bindings)) = items.get(1)
            {
                let mut inner = scope.clone();
                for pair in bindings {
                    if let SExpr::List(p) = pair {
                        if binder == "let" {
                            if let Some(rhs) = p.get(1) {
                                visit_symbols(rhs, scope, seen, out);
                            }
                        } else {
                            for sort_expr in p.iter().skip(1) {
                                visit_symbols(sort_expr, scope, seen, out);
                            }
                        }
                        if let Some(SExpr::Atom(var_name)) = p.first() {
                            inner.insert(var_name.clone());
                        }
                    }
                }
                for body in items.iter().skip(2) {
                    visit_symbols(body, &inner, seen, out);
                }
                return;
            }
            for x in items {
                visit_symbols(x, scope, seen, out);
            }
        }
    }
}

/// `(! t :named n)` の `n` を集める（グラフ導出用）。
pub fn named_in(node: &SExpr, out: &mut Vec<String>) {
    if let SExpr::List(items) = node {
        if matches!(items.first(), Some(SExpr::Atom(h)) if h == "!") {
            for w in items.windows(2) {
                if let [SExpr::Atom(k), SExpr::Atom(v)] = w
                    && k == ":named"
                {
                    out.push(v.clone());
                }
            }
        }
        for x in items {
            named_in(x, out);
        }
    }
}

/// `(assert (! <項> ... :named <name>))` の形のときだけ名前を返す（`ablation.mjs` の `assertName`）。
fn assert_name(items: &[SExpr]) -> Option<String> {
    if items.len() != 2 {
        return None;
    }
    let SExpr::List(a) = &items[1] else {
        return None;
    };
    if !matches!(a.first(), Some(SExpr::Atom(h)) if h == "!") {
        return None;
    }
    a.iter()
        .skip(2)
        .zip(a.iter().skip(3))
        .find_map(|(k, v)| match (k, v) {
            (SExpr::Atom(k), SExpr::Atom(v)) if k == ":named" => Some(v.clone()),
            _ => None,
        })
}

/// トップレベルの `(assert ...)` から、正本形式 `(assert (! <項> :named <name>))` の名前だけを抽出する。
pub fn top_assert_names(text: &str) -> Result<Vec<Option<String>>, String> {
    let forms = parse_forms(text)?;
    let mut out = Vec::new();
    for f in forms {
        if let SExpr::List(ref items) = f.node
            && matches!(items.first(), Some(SExpr::Atom(h)) if h == "assert")
        {
            out.push(assert_name(items));
        }
    }
    Ok(out)
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn contains_word(haystack: &str, needle: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle.as_bytes();
    if nb.len() > hb.len() {
        return false;
    }
    for i in 0..=hb.len() - nb.len() {
        if &hb[i..i + nb.len()] == nb {
            let before_ok = i == 0 || !is_word_byte(hb[i - 1]);
            let after_ok = i + nb.len() == hb.len() || !is_word_byte(hb[i + nb.len()]);
            if before_ok && after_ok {
                return true;
            }
        }
    }
    false
}

/// 並列の設定（`parallel.enable`、`check-sat-using` と `par-or`/`par-then`）を検出する（`z3.mjs` の `parallelViolations`）。
pub fn parallel_violations(text: &str) -> Vec<String> {
    let t = strip_comments(text);
    let mut out = Vec::new();
    if t.contains("parallel.enable") {
        out.push("並列の設定 parallel.enable を書いている".to_string());
    }
    if t.contains("check-sat-using")
        && (contains_word(&t, "par-or") || contains_word(&t, "par-then"))
    {
        out.push("並列の設定 check-sat-using と par-or・par-then を書いている".to_string());
    }
    out
}

/// 担当が書く `.smt2` の規則を全て検査する（`z3.mjs` の `smtViolations` と同規則）。
pub fn smt_violations(text: &str) -> Vec<String> {
    let forms = match parse_forms(text) {
        Ok(f) => f,
        Err(e) => return vec![format!("S 式として読めない（{e}）")],
    };
    let mut out = Vec::new();
    let is_check_sat = |f: &TopForm| {
        matches!(
            &f.node,
            SExpr::List(items) if matches!(items.first(), Some(SExpr::Atom(h)) if h == "check-sat")
        )
    };
    let count = forms.iter().filter(|f| is_check_sat(f)).count();
    if count != 1 {
        out.push(format!("(check-sat) が {count} 個（ちょうど 1 つ）"));
    } else if !forms.last().is_some_and(is_check_sat) {
        out.push("(check-sat) が最後の form でない".to_string());
    }
    for f in &forms {
        match &f.node {
            SExpr::Atom(_) => out.push("top level に list でない form がある".to_string()),
            SExpr::List(items) => {
                if let Some(SExpr::Atom(cmd)) = items.first()
                    && FORBIDDEN_SMT_COMMANDS.contains(&cmd.as_str())
                {
                    out.push(format!("{cmd} を書いている"));
                }
            }
        }
    }
    out.extend(parallel_violations(text));
    out
}

/// `.smt2` に `(check-sat)` が含まれるか（構文誤り時は注釈除去後の文字列検索にフォールバック、`z3.mjs` と同じ）。
pub fn has_check_sat(text: &str) -> bool {
    match parse_forms(text) {
        Ok(forms) => forms.iter().any(|f| {
            matches!(
                &f.node,
                SExpr::List(items) if matches!(items.first(), Some(SExpr::Atom(h)) if h == "check-sat")
            )
        }),
        Err(_) => strip_comments(text).contains("(check-sat)"),
    }
}
