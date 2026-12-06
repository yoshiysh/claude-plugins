//! SMT-LIB の S 式パーサと記号抽出（`scripts/lib/sexpr.mjs` の Rust 移植）。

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

/// トップレベルの S 式一覧をパースする（`start`/`end` は文字位置ではなく UTF-8 バイト位置、ASCII 範囲では一致）。
pub fn parse_forms(text: &str) -> Result<Vec<TopForm>, String> {
    let bytes = text.as_bytes();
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
                at: i,
                end: i + 1,
            });
            i += 1;
            continue;
        }
        if b == b')' {
            tokens.push(Token {
                kind: TokenKind::RParen,
                at: i,
                end: i + 1,
            });
            i += 1;
            continue;
        }
        if b == b'"' {
            let close =
                string_literal_close(bytes, i).ok_or_else(|| "閉じていない文字列".to_string())?;
            tokens.push(Token {
                kind: TokenKind::Atom(text[i..=close].to_string()),
                at: i,
                end: close + 1,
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
                at: i,
                end: close + 1,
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
            at: start,
            end: i,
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

/// `(! t :named n)` の `n` を集める。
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

/// トップレベルの `(assert ...)` から `:named` 名を抽出する。
pub fn top_assert_names(text: &str) -> Result<Vec<Option<String>>, String> {
    let forms = parse_forms(text)?;
    let mut out = Vec::new();
    for f in forms {
        if let SExpr::List(ref items) = f.node
            && matches!(items.first(), Some(SExpr::Atom(h)) if h == "assert")
        {
            let mut names = Vec::new();
            if let Some(body) = items.get(1) {
                named_in(body, &mut names);
            }
            out.push(names.into_iter().next());
        }
    }
    Ok(out)
}

/// `.smt2` の禁止オプション（並列設定など）と S 式構文を検査する。
pub fn smt_violations(text: &str) -> Vec<String> {
    let forms = match parse_forms(text) {
        Ok(f) => f,
        Err(e) => return vec![format!("S 式の構文誤り: {e}")],
    };
    let mut out = Vec::new();
    for f in &forms {
        if let SExpr::List(items) = &f.node
            && matches!(items.first(), Some(SExpr::Atom(h)) if h == "set-option")
            && let Some(SExpr::Atom(opt)) = items.get(1)
            && (opt.starts_with(":parallel") || opt == ":threads")
        {
            out.push(format!("並列設定のオプション {opt} は禁止"));
        }
    }
    out
}

/// `.smt2` に `(check-sat)` が含まれるか。
pub fn has_check_sat(text: &str) -> bool {
    let Ok(forms) = parse_forms(text) else {
        return false;
    };
    forms.iter().any(|f| {
        matches!(
            &f.node,
            SExpr::List(items) if matches!(items.first(), Some(SExpr::Atom(h)) if h == "check-sat")
        )
    })
}
