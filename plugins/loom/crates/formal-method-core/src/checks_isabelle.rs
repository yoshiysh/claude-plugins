//! `check-model`・`check-plan` の `isabelle-hol` 向けの静的な照合（#431）。Isabelle を走らせずに、
//! 対象定理・ROOT・`.thy`・入力版が同じものを指すこと（参照の照合）と、`run-checks` が実行を受ける書き方で
//! あること（文法。`isabelle_source`）を見る。証明が通るか、oracle に頼っていないかは実行（`adapter_isabelle`）が確かめる。
//! 字句として読めない・知らない形は欠陥にし、通す側に倒さない。

use crate::checks_common::defect;
use crate::contract::{multi_file_dir, validate_against_def};
use crate::isabelle_source::rewrite_target;
use crate::request::is_valid_id;
use crate::storage::sha256_bytes;
use crate::types::IsabelleTarget;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const ROOT: &str = "ROOT";
/// session の親（HOL）が既に持ち、修飾の無い import なら `files` に無くてよい theory。
pub(crate) const HOL_THEORIES: [&str; 3] = ["Main", "Complex_Main", "Pure"];
pub(crate) const THEOREM_COMMANDS: [&str; 4] = ["theorem", "lemma", "corollary", "proposition"];
/// 命題の終わり（証明の始まり）になる語。
const PROOF_STARTS: [&str; 11] = [
    "by",
    "proof",
    "apply",
    "using",
    "unfolding",
    "including",
    "supply",
    "subgoal",
    "sorry",
    "oops",
    "done",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Token {
    Word(String),
    /// `"…"` の中身。文字列定数（`''a  b''`）の空白は命題の一部で、`x''` のような名前もあり
    /// 字句だけでは定数の範囲が定まらないので、空白を書いたまま保つ。
    Quoted(String),
    /// `‹…›`・`\<open>…\<close>` の中身。空白は同じ理由で書いたまま保つ。
    Cartouche(String),
    Symbol(char),
}

impl Token {
    pub(crate) fn is_word(&self, w: &str) -> bool {
        matches!(self, Token::Word(x) if x == w)
    }

    /// 名前（語か引用符つきの名前）。
    fn name(&self) -> Option<&str> {
        match self {
            Token::Word(w) | Token::Quoted(w) => Some(w),
            _ => None,
        }
    }
}

/// パスの 1 要素として上の階層へ出ない id。`Id` の pattern は `.` と `..` を含むので除く。
fn is_single_id(s: &str) -> bool {
    is_valid_id(s) && !matches!(s, "." | "..")
}

/// `open` で始まる入れ子の区間の、中身と残り。閉じていなければ `None`。
fn nested<'a>(text: &'a str, opens: &[&str], closes: &[&str]) -> Option<(&'a str, &'a str)> {
    let first = opens.iter().find(|o| text.starts_with(**o))?.len();
    let mut at = first;
    let mut depth = 1;
    while depth > 0 {
        let rest = &text[at..];
        if let Some(c) = closes.iter().find(|c| rest.starts_with(**c)) {
            depth -= 1;
            if depth == 0 {
                return Some((&text[first..at], &rest[c.len()..]));
            }
            at += c.len();
        } else if let Some(o) = opens.iter().find(|o| rest.starts_with(**o)) {
            depth += 1;
            at += o.len();
        } else {
            at += rest.chars().next()?.len_utf8();
        }
    }
    None
}

/// `"` の直後から閉じる `"` までの中身と残り。
fn quoted(text: &str) -> Option<(String, &str)> {
    let mut out = String::new();
    let mut chars = text.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some((out, &text[i + 1..])),
            '\\' if text[i + 1..].starts_with(['"', '\\']) => out.push(chars.next()?.1),
            _ => out.push(c),
        }
    }
    None
}

/// 外側の構文の字句。コメントは除く。閉じない引用・コメントがあれば `None`。
pub(crate) fn tokenize(text: &str) -> Option<Vec<Token>> {
    const OPENS: [&str; 2] = ["‹", "\\<open>"];
    const CLOSES: [&str; 2] = ["›", "\\<close>"];
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        if c.is_whitespace() {
            rest = rest.trim_start();
        } else if rest.starts_with("(*") {
            rest = nested(rest, &["(*"], &["*)"])?.1;
        } else if OPENS.iter().any(|o| rest.starts_with(o)) {
            let (inner, after) = nested(rest, &OPENS, &CLOSES)?;
            out.push(Token::Cartouche(inner.to_string()));
            rest = after;
        } else if c == '"' {
            let (inner, after) = quoted(&rest[1..])?;
            out.push(Token::Quoted(inner));
            rest = after;
        } else if c.is_ascii_alphanumeric() || c == '_' {
            let end = rest
                .char_indices()
                .find(|(i, c)| {
                    let dotted =
                        *c == '.' && rest[i + 1..].starts_with(|n: char| n.is_ascii_alphanumeric());
                    !(c.is_ascii_alphanumeric() || matches!(c, '_' | '\'') || dotted)
                })
                .map_or(rest.len(), |(i, _)| i);
            out.push(Token::Word(rest[..end].to_string()));
            rest = &rest[end..];
        } else {
            out.push(Token::Symbol(c));
            rest = &rest[c.len_utf8()..];
        }
    }
    Some(out)
}

struct Session {
    name: String,
    theories: BTreeSet<String>,
}

/// 受け付ける ROOT の形。
const ROOT_FORM: &str = "session <名前> = HOL + theories <名前>…";

/// 受け付ける ROOT は `ROOT_FORM` の 1 つだけ。`in`・`directories`・`options`・`sessions` や他の親は、
/// 照らしていない場所の入力や証明の省略を持ち込めるので読まない。session の名前は id だけで、パスの形は読まない。
fn parse_root(text: &str) -> Option<Session> {
    let tokens = tokenize(text)?;
    let [session, name, eq, parent, plus, section, theories @ ..] = tokens.as_slice() else {
        return None;
    };
    if !session.is_word("session")
        || *eq != Token::Symbol('=')
        || !parent.is_word("HOL")
        || *plus != Token::Symbol('+')
        || !section.is_word("theories")
        || theories.is_empty()
    {
        return None;
    }
    Some(Session {
        name: name.name().filter(|n| is_single_id(n))?.to_string(),
        theories: theories
            .iter()
            .map(|t| t.name().map(String::from))
            .collect::<Option<_>>()?,
    })
}

/// `theory <名前> imports <名前>… begin` の名前と import。
fn parse_header(tokens: &[Token]) -> Option<(&str, Vec<&str>)> {
    let at = tokens.iter().position(|t| t.is_word("theory"))?;
    let name = tokens.get(at + 1)?.name()?;
    if !tokens.get(at + 2)?.is_word("imports") {
        return None;
    }
    let rest = &tokens[at + 3..];
    let end = rest.iter().position(|t| {
        ["keywords", "abbrevs", "begin"]
            .iter()
            .any(|w| t.is_word(w))
    })?;
    let imports = rest[..end]
        .iter()
        .map(Token::name)
        .collect::<Option<Vec<_>>>()?;
    (!imports.is_empty()).then_some((name, imports))
}

/// `<command> <name> [attributes] : <命題>` の命題。同じ名前の宣言を全て返す。
fn statements<'a>(tokens: &'a [Token], theorem: &str) -> Vec<&'a [Token]> {
    let mut out = Vec::new();
    for i in 0..tokens.len() {
        if !THEOREM_COMMANDS.iter().any(|c| tokens[i].is_word(c))
            || tokens.get(i + 1).and_then(Token::name) != Some(theorem)
        {
            continue;
        }
        let mut rest = &tokens[i + 2..];
        if rest.first() == Some(&Token::Symbol('[')) {
            let Some(close) = rest.iter().position(|t| *t == Token::Symbol(']')) else {
                continue;
            };
            rest = &rest[close + 1..];
        }
        if rest.first() != Some(&Token::Symbol(':')) {
            continue;
        }
        let body = &rest[1..];
        let end = body
            .iter()
            .position(|t| PROOF_STARTS.iter().any(|w| t.is_word(w)) || *t == Token::Symbol('.'))
            .unwrap_or(body.len());
        out.push(&body[..end]);
    }
    out
}

/// 1 つの対象の照合。`label` は欠陥の key に付ける id（check-model は性質、check-plan は検査）。
pub struct Subject<'a> {
    pub label: &'a str,
    pub element: Option<&'a str>,
    pub model_id: &'a str,
    pub query_ref: Option<&'a str>,
    pub target: Option<&'a Value>,
}

/// `check-model`・`check-plan` の入口。参照の照合と、それに欠陥が無いときだけ文法を見る
/// （版や定理が食い違う本文の書き方は、直す対象でないことがある）。
pub fn check(
    s: &Subject<'_>,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<IsabelleTarget> {
    let before = out.len();
    let target = check_references(s, files, out)?;
    if out.len() == before
        && let Err(r) = rewrite_target(&target, files)
    {
        out.push(defect(
            "syntax",
            format!("isabelle-grammar:{}", s.label),
            r.detail,
            s.element,
            None,
        ));
    }
    Some(target)
}

/// 対象定理と入力版を照らす。照合を通った形の対象を返す（形が読めなければ `None`）。
pub(crate) fn check_references(
    s: &Subject<'_>,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<IsabelleTarget> {
    let label = s.label;
    let mut bad = |kind: &str, key: &str, text: String| {
        out.push(defect(
            kind,
            format!("isabelle-{key}:{label}"),
            text,
            s.element,
            None,
        ));
    };
    let Some(raw) = s.target.filter(|t| !t.is_null()) else {
        bad(
            "reference",
            "target",
            format!("{label} に対象定理と入力版（isabelle）が無い"),
        );
        return None;
    };
    let problems = validate_against_def("IsabelleTarget", raw);
    let parsed = serde_json::from_value::<IsabelleTarget>(raw.clone()).ok();
    let Some(target) = parsed.filter(|_| problems.is_empty()) else {
        bad(
            "syntax",
            "target",
            format!(
                "{label} の isabelle が契約に合わない: {}",
                problems.join("; ")
            ),
        );
        return None;
    };

    // refs と query_ref を同じ外の場所に揃えると dir との照合は通るので、dir を作る前に拒む
    if !is_single_id(s.model_id) {
        bad(
            "reference",
            "model-id",
            format!("{label} の model_id {:?} が 1 要素の id でない", s.model_id),
        );
        return None;
    }
    let dir = format!(
        "{}/{}/",
        multi_file_dir("model").unwrap_or_default(),
        s.model_id
    );
    let mut seen = BTreeSet::new();
    let mut theories: BTreeMap<&str, &str> = BTreeMap::new();
    let mut declared: BTreeSet<&str> = BTreeSet::new();
    let mut root = None;
    for f in &target.files {
        let path = f.path.as_str();
        if !seen.insert(path) {
            bad(
                "other",
                &format!("duplicate:{path}"),
                format!("{path} が files に重なる"),
            );
            continue;
        }
        let name = path.strip_prefix(&dir).filter(|n| !n.contains(['/', '\\']));
        let stem = name
            .and_then(|n| n.strip_suffix(".thy"))
            .filter(|n| is_single_id(n) && !n.contains('.'));
        if name != Some(ROOT) && stem.is_none() {
            bad(
                "reference",
                &format!("path:{path}"),
                format!(
                    "{path} が session の場所（{dir} の直下の {ROOT} か、`.` の無い id の .thy）の外を指す"
                ),
            );
            continue;
        }
        declared.extend(stem);
        let Some(text) = files.get(path) else {
            bad(
                "reference",
                &format!("missing:{path}"),
                format!("入力 {path} が無い"),
            );
            continue;
        };
        if sha256_bytes(text.as_bytes()) != f.digest {
            bad(
                "reference",
                &format!("digest:{path}"),
                format!("{path} の内容が契約の入力版（digest）と違う"),
            );
        }
        match stem {
            Some(t) => {
                theories.insert(t, text);
            }
            None => root = Some(text),
        }
    }

    match root.map(|t| parse_root(t)) {
        None if !seen.contains(format!("{dir}{ROOT}").as_str()) => {
            bad("reference", "root", format!("files に {dir}{ROOT} が無い"))
        }
        None => {}
        Some(None) => bad(
            "syntax",
            "root",
            format!(
                "{dir}{ROOT} が `{ROOT_FORM}` の 1 つだけでない（options・in・directories・sessions と HOL 以外の親は使えない）"
            ),
        ),
        Some(Some(session)) => {
            if session.name != target.session {
                bad(
                    "reference",
                    "session",
                    format!(
                        "{ROOT} の session {} が対象の {} と違う",
                        session.name, target.session
                    ),
                );
            }
            let listed: BTreeSet<&str> = session.theories.iter().map(String::as_str).collect();
            if listed != declared {
                bad(
                    "reference",
                    "theories",
                    format!(
                        "{ROOT} の theories（{listed:?}）が files の .thy（{declared:?}）と一致しない"
                    ),
                );
            }
        }
    }

    let main = s
        .query_ref
        .and_then(|q| q.strip_prefix(&dir)?.strip_suffix(".thy"))
        .filter(|m| declared.contains(m));
    if main.is_none() {
        bad(
            "reference",
            "query",
            format!("{label} の query_ref が files の .thy でない"),
        );
    }
    for (stem, text) in &theories {
        let tokens = tokenize(text);
        let header = tokens.as_deref().and_then(parse_header);
        let (Some(tokens), Some((name, imports))) = (&tokens, header) else {
            bad(
                "syntax",
                &format!("theory:{stem}"),
                format!("{stem}.thy に `theory <名前> imports <名前>… begin` の見出しを読めない"),
            );
            continue;
        };
        if name != *stem {
            bad(
                "reference",
                &format!("theory-name:{stem}"),
                format!("{stem}.thy の theory 名 {name} がファイル名と違う"),
            );
        }
        for import in imports {
            // `<session>.<theory>` は、対象の session なら files から引く。他の session のものは文法が拒む
            let local = match import.rsplit_once('.') {
                Some((q, t)) if q == target.session => t,
                Some(_) if !import.contains(['/', '\\', '$', '~']) && !import.contains("..") => {
                    continue;
                }
                _ => import,
            };
            if !declared.contains(local) && !HOL_THEORIES.contains(&import) {
                bad(
                    "reference",
                    &format!("import:{stem}:{import}"),
                    format!(
                        "{stem}.thy の import {import} が files に無いか、session の場所の外を指す"
                    ),
                );
            }
        }
        if main != Some(*stem) {
            continue;
        }
        match statements(tokens, &target.theorem).as_slice() {
            [found] => {
                if tokenize(&target.statement).as_deref() != Some(*found) {
                    bad(
                        "reference",
                        "statement",
                        format!("定理 {} の命題が契約の statement と違う", target.theorem),
                    );
                }
            }
            found => bad(
                "reference",
                "theorem",
                format!(
                    "{stem}.thy に定理 {} の宣言がちょうど 1 つでない（{} 個）",
                    target.theorem,
                    found.len()
                ),
            ),
        }
    }
    Some(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_root_is_one_session_on_hol_with_only_theories() {
        for (root, ok) in [
            ("session S = HOL + theories T", true),
            ("session \"S-1\" = HOL + theories \"T\" U", true),
            ("session S = \"HOL-Library\" + theories T", false),
            ("session S = \"HOL\" + theories T", false),
            ("session S = HOL + sessions X theories T", false),
            ("session S = HOL + theories", false),
        ] {
            assert_eq!(parse_root(root).is_some(), ok, "{root}");
        }
    }
}
