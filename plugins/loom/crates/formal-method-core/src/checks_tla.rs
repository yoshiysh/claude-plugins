//! `check-model` の `tla+` 向けの静的な照合（#383）。`run-checks` も実行の前に今の本文でやり直す。TLC を走らせずに、実行の前に分かる食い違いだけを見る:
//! モジュール名とファイル名・終端・cfg の `SPECIFICATION`/`INIT`+`NEXT`・cfg が挙げる `INVARIANT`/`PROPERTY` の定義・
//! その名前と性質の `tla_property` の一致（#390。別の名前の違反が、この性質の反例として扱われるのを防ぐ）。
//! 構文の正しさそのものは TLC の parse（実行時の `判定以外のエラー`）に任せる。

use crate::checks_common::defect;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// cfg の節の見出し（行のどこに出ても、直前の節はそこで終わる）。
const CFG_KEYWORDS: &[&str] = &[
    "SPECIFICATION",
    "INIT",
    "NEXT",
    "INVARIANT",
    "INVARIANTS",
    "PROPERTY",
    "PROPERTIES",
    "CONSTANT",
    "CONSTANTS",
    "CONSTRAINT",
    "CONSTRAINTS",
    "ACTION_CONSTRAINT",
    "ACTION_CONSTRAINTS",
    "SYMMETRY",
    "VIEW",
    "ALIAS",
    "POSTCONDITION",
    "CHECK_DEADLOCK",
];

fn stem(path: &str) -> &str {
    let file = path.rsplit('/').next().unwrap_or(path);
    file.rsplit_once('.').map_or(file, |(s, _)| s)
}

/// `---- MODULE <name> ----` の name。
fn module_name(text: &str) -> Option<&str> {
    text.lines().find_map(|l| {
        let t = l.trim_start_matches('-').trim_start();
        let rest = t.strip_prefix("MODULE")?;
        let name = rest.trim().trim_end_matches('-').trim();
        (!name.is_empty()).then_some(name)
    })
}

fn has_terminator(text: &str) -> bool {
    text.lines()
        .any(|l| l.trim_end().len() >= 4 && l.trim_end().chars().all(|c| c == '='))
}

/// `.tla` 群が定義する名前（`Name ==`・`Name(args) ==`）。
fn defined_names(files: &BTreeMap<String, String>) -> BTreeSet<&str> {
    let mut out = BTreeSet::new();
    for (path, text) in files {
        if !path.ends_with(".tla") {
            continue;
        }
        for line in text.lines() {
            let t = line.trim_start();
            let t = t.strip_prefix("LOCAL ").map_or(t, str::trim_start);
            let end = t
                .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                .unwrap_or(t.len());
            if end == 0 {
                continue;
            }
            let (name, rest) = t.split_at(end);
            let rest = rest.trim_start();
            let rest = if rest.starts_with('(') {
                rest.find(')').map_or("", |i| rest[i + 1..].trim_start())
            } else {
                rest
            };
            if rest.starts_with("==") {
                out.insert(name);
            }
        }
    }
    out
}

#[derive(Default)]
struct Cfg {
    specification: bool,
    init: bool,
    next: bool,
    /// `INVARIANT`・`PROPERTY` が挙げる名前。
    named: BTreeSet<String>,
    /// `CONSTANT` の `<-`・`=` の左辺。
    assigned: BTreeSet<String>,
    /// 最初の受けない文字と、その行番号。
    unread: Option<(char, usize)>,
}

fn parse_cfg(text: &str) -> Cfg {
    let (words, unread) = cfg_words(text);
    let mut cfg = Cfg {
        unread,
        ..Cfg::default()
    };
    let mut section = "";
    let mut words = words.into_iter().peekable();
    while let Some(word) = words.next() {
        if CFG_KEYWORDS.contains(&word) {
            section = word;
            match section {
                "SPECIFICATION" => cfg.specification = true,
                "INIT" => cfg.init = true,
                "NEXT" => cfg.next = true,
                _ => {}
            }
            continue;
        }
        match section {
            "INVARIANT" | "INVARIANTS" | "PROPERTY" | "PROPERTIES" => {
                cfg.named.insert(word.to_string());
            }
            "CONSTANT" | "CONSTANTS" if matches!(words.peek(), Some(&("<-" | "="))) => {
                cfg.assigned.insert(word.to_string());
            }
            _ => {}
        }
    }
    cfg
}

/// TLC の変異が置き換える、検出器の `input_refs` の位置。ファイル名が同じ `.tla` か `.cfg` がちょうど 1 つのときだけ決まる。
/// MODULE 名と cfg の同名の制約で、変異もファイル名を変えられないので、名前で決める。
pub(crate) fn mutated_input<'a>(
    mutation_ref: &str,
    detector_refs: impl IntoIterator<Item = &'a str>,
) -> Option<usize> {
    let file_name = |path: &str| path.rsplit('/').next().unwrap_or(path).to_string();
    let name = file_name(mutation_ref);
    if !(name.ends_with(".tla") || name.ends_with(".cfg")) {
        return None;
    }
    let mut same = detector_refs
        .into_iter()
        .enumerate()
        .filter(|(_, r)| file_name(r) == name);
    let (at, _) = same.next()?;
    same.next().is_none().then_some(at)
}

/// 1 つの性質の tla+ モデルを照らす。`query_ref` が `.tla`、`config_ref` が `.cfg`。
pub fn check_property(
    pid: &str,
    p: &Value,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) {
    let mut bad = |kind: &str, key: &str, text: String| {
        out.push(defect(kind, format!("{key}:{pid}"), text, None, None));
    };
    let declared = p
        .get("tla_property")
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty());
    if declared.is_none() {
        bad(
            "reference",
            "tla-property-name",
            format!("性質 {pid} に tla_property（cfg の INVARIANT か PROPERTY に書く名前）が無い"),
        );
    }
    let qref = p.get("query_ref").and_then(Value::as_str);
    let Some(qref) = qref.filter(|q| q.ends_with(".tla")) else {
        bad(
            "reference",
            "tla-query-ref",
            format!("性質 {pid} の query_ref が無い、または .tla でない"),
        );
        return;
    };
    match files.get(qref) {
        None => bad(
            "reference",
            "query-missing",
            format!("性質 {pid} の仕様 {qref} が無い"),
        ),
        Some(text) => {
            if module_name(text) != Some(stem(qref)) {
                bad(
                    "syntax",
                    "tla-module-name",
                    format!(
                        "{qref} の MODULE 名がファイル名（{}）と合わない",
                        stem(qref)
                    ),
                );
            }
            if !has_terminator(text) {
                bad(
                    "syntax",
                    "tla-terminator",
                    format!("{qref} に終端の ==== が無い"),
                );
            }
        }
    }
    let cref = p.get("config_ref").and_then(Value::as_str);
    let Some(cref) = cref.filter(|c| c.ends_with(".cfg")) else {
        bad(
            "reference",
            "tla-config-ref",
            format!("性質 {pid} の config_ref が無い、または .cfg でない"),
        );
        return;
    };
    if stem(qref) != stem(cref) {
        bad(
            "reference",
            "tla-config-name",
            format!(
                "性質 {pid} の config_ref {cref} は query_ref {qref} と同じ名前でない（TLC は cfg と同名の .tla を主に走らせる）"
            ),
        );
    }
    let Some(cfg_text) = files.get(cref) else {
        bad(
            "reference",
            "config-missing",
            format!("性質 {pid} の設定 {cref} が無い"),
        );
        return;
    };
    let cfg = parse_cfg(cfg_text);
    if let Some((ch, line)) = cfg.unread {
        bad(
            "syntax",
            "tla-cfg-text",
            format!(
                "{cref} の {line} 行目の {ch:?} は、cfg の値や記号として受けない（TLC はそこで黙って読むのをやめ、後ろの性質を検査しないことがある）。説明はコメントに書き、文字列は 1 行で閉じ、\\ と ` を除く ASCII の印字文字と空白だけにする"
            ),
        );
    }
    if !(cfg.specification || (cfg.init && cfg.next)) {
        bad(
            "syntax",
            "tla-cfg-spec",
            format!("{cref} に SPECIFICATION も、INIT と NEXT の組も無い"),
        );
    }
    if cfg.named.is_empty() {
        bad(
            "other",
            "tla-cfg-property",
            format!("{cref} に INVARIANT も PROPERTY も無く、検査する性質が無い"),
        );
    }
    if let Some(declared) = declared {
        if !cfg.named.is_empty() && !cfg.named.contains(declared) {
            bad(
                "reference",
                "tla-property-missing",
                format!("{cref} の INVARIANT・PROPERTY に、性質 {pid} の {declared} が無い"),
            );
        }
        for name in cfg.named.iter().filter(|n| *n != declared) {
            bad(
                "reference",
                &format!("tla-property-extra:{name}"),
                format!("{cref} が、性質 {pid} の {declared} でない {name} も検査する"),
            );
        }
        if cfg.assigned.contains(declared) {
            bad(
                "reference",
                "tla-property-replaced",
                format!("{cref} の CONSTANT が {declared} を置き換え、.tla の定義が検査されない"),
            );
        }
    }
    let defined = defined_names(files);
    for name in &cfg.named {
        if !defined.contains(name.as_str()) {
            bad(
                "reference",
                &format!("tla-undefined:{name}"),
                format!("{cref} が挙げる {name} が .tla に定義されていない"),
            );
        }
    }
}

/// cfg を語の列にする。TLC の字句の読み方を全ては写さず、同じに読めると確かめた書き方だけを受け、
/// 外れた最初の文字と行番号を返す。TLC は読めない文字で黙って読むのをやめ、性質を検査せず成功するため。
/// ブロックコメントは入れ子になり、閉じなければ残り全部がコメント。その中の `\*` は行コメントを始めない。
fn cfg_words(text: &str) -> (Vec<&str>, Option<(char, usize)>) {
    let mut words = Vec::new();
    let mut unread = None;
    let mut depth = 0usize;
    let mut rest = text;
    while let Some(ch) = rest.chars().next() {
        let mut len = ch.len_utf8();
        if rest.starts_with("(*") {
            depth += 1;
            len = 2;
        } else if depth > 0 {
            if rest.starts_with("*)") {
                depth -= 1;
                len = 2;
            }
        } else if rest.starts_with("\\*") {
            len = rest.find(['\n', '\r']).unwrap_or(rest.len());
        } else if let Some(word) = leading_word(rest) {
            words.push(word);
            len = word.len();
        } else if !matches!(ch, ' ' | '\t' | '\n' | '\r') && unread.is_none() {
            let read = &text[..text.len() - rest.len()];
            unread = Some((ch, read.matches('\n').count() + 1));
        }
        rest = &rest[len..];
    }
    (words, unread)
}

/// 先頭の名前・数・記号・1 行で閉じる文字列。
fn leading_word(text: &str) -> Option<&str> {
    let name = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(text.len());
    let len = if name > 0 {
        name
    } else if text.starts_with("<-") {
        2
    } else if text.starts_with(['=', '[', ']', '{', '}', ',']) {
        1
    } else {
        let body = text.strip_prefix('"')?;
        // TLC は `\"` を閉じと読まず、文字列の中の漢字の一部も読めない
        let end = body
            .find(|c: char| matches!(c, '"' | '\\' | '`') || !(c.is_ascii_graphic() || c == ' '))?;
        if !body[end..].starts_with('"') {
            return None;
        }
        end + 2
    };
    Some(&text[..len])
}
