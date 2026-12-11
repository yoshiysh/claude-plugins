//! `check-model` の `tla+` 向けの静的な照合（#383）。TLC を走らせずに、実行の前に分かる食い違いだけを見る:
//! モジュール名とファイル名・終端・cfg の `SPECIFICATION`/`INIT`+`NEXT`・cfg が挙げる `INVARIANT`/`PROPERTY` の定義。
//! 構文の正しさそのものは TLC の parse（実行時の `判定以外のエラー`）に任せる。

use crate::checks_common::defect;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// cfg の節の見出し（これが行頭に出たら、直前の節の名前の並びは終わる）。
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

struct Cfg {
    specification: bool,
    init: bool,
    next: bool,
    named: Vec<String>,
}

fn parse_cfg(text: &str) -> Cfg {
    let mut cfg = Cfg {
        specification: false,
        init: false,
        next: false,
        named: Vec::new(),
    };
    let mut collecting = false;
    let text = strip_block_comments(text);
    for raw in text.lines() {
        let line = raw.split("\\*").next().unwrap_or("").trim();
        let mut words = line.split_whitespace().peekable();
        let Some(&first) = words.peek() else { continue };
        if CFG_KEYWORDS.contains(&first) {
            words.next();
            collecting = false;
            match first {
                "SPECIFICATION" => cfg.specification = true,
                "INIT" => cfg.init = true,
                "NEXT" => cfg.next = true,
                "INVARIANT" | "INVARIANTS" | "PROPERTY" | "PROPERTIES" => collecting = true,
                _ => {}
            }
        }
        if collecting {
            cfg.named.extend(words.map(str::to_string));
        }
    }
    cfg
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
    let stem = |s: &str| {
        let f = s.rsplit('/').next().unwrap_or(s);
        f.rsplit_once('.').map_or(f, |(a, _)| a).to_string()
    };
    if let Some(qref) = p.get("query_ref").and_then(Value::as_str)
        && stem(qref) != stem(cref)
    {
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
    let defined = defined_names(files);
    for name in cfg.named {
        if !defined.contains(name.as_str()) {
            bad(
                "reference",
                &format!("tla-undefined:{name}"),
                format!("{cref} が挙げる {name} が .tla に定義されていない"),
            );
        }
    }
}

/// `(* … *)` のブロックコメントを除く（改行は残し、行の並びを変えない）。入れ子は TLC の cfg に無い。
fn strip_block_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut depth = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if !depth && ch == '(' && chars.peek() == Some(&'*') {
            chars.next();
            depth = true;
        } else if depth && ch == '*' && chars.peek() == Some(&')') {
            chars.next();
            depth = false;
        } else if !depth || ch == '\n' {
            out.push(ch);
        }
    }
    out
}
