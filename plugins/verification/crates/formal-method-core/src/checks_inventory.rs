//! 洗い出しの照合（`scripts/lib/checks/coverage.mjs` の Rust 移植、`check-inventory` サブコマンド）。

use crate::checks_common::defect as make_defect;
use crate::error::InputError;
use crate::request::parse_span;
use crate::storage::sha256_bytes;
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetFileInput {
    path: String,
    text: bool,
    #[serde(default)]
    content: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetInput {
    id: String,
    content_hash: String,
    files: Vec<TargetFileInput>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckInventoryInput {
    inventory: Value,
    target: TargetInput,
    #[serde(default)]
    other_property_ids: BTreeMap<String, String>,
    #[serde(default)]
    other_element_ids: BTreeMap<String, String>,
    #[serde(default)]
    scope: Option<BTreeMap<String, Option<Vec<String>>>>,
}

fn defect(kind: &str, key: String, text: String) -> Value {
    make_defect(kind, key, text, None, None)
}

fn lines_of(text: &str) -> Vec<&str> {
    let trimmed = text.strip_suffix('\n').unwrap_or(text);
    if trimmed.is_empty() {
        if text.is_empty() {
            Vec::new()
        } else {
            vec![""]
        }
    } else {
        trimmed.split('\n').collect()
    }
}

fn scope_lines(want: Option<&[String]>, n: usize) -> Vec<usize> {
    let mut out = Vec::new();
    match want {
        Some(spans) => {
            for sp in spans {
                if let Some((from, to)) = parse_span(sp) {
                    for i in from..=to.min(n) {
                        out.push(i);
                    }
                }
            }
        }
        None => {
            for i in 1..=n {
                out.push(i);
            }
        }
    }
    out
}

/// `check-inventory` サブコマンド。
pub fn run_check_inventory(input: Value) -> Result<Value, InputError> {
    let parsed: CheckInventoryInput = types::parse(input)?;
    let inv = &parsed.inventory;
    let target = &parsed.target;
    let mut out: Vec<Value> = Vec::new();

    if inv.get("target_id").and_then(Value::as_str) != Some(target.id.as_str()) {
        out.push(defect(
            "reference",
            "inventory-target".into(),
            format!(
                "target_id {} が task の対象 {} と違う",
                inv.get("target_id").and_then(Value::as_str).unwrap_or(""),
                target.id
            ),
        ));
    }
    if inv.get("content_hash").and_then(Value::as_str) != Some(target.content_hash.as_str()) {
        out.push(defect(
            "other",
            "inventory-hash".into(),
            "content_hash が集まりの指紋と違う".into(),
        ));
    }

    let file_map: BTreeMap<&str, &TargetFileInput> =
        target.files.iter().map(|f| (f.path.as_str(), f)).collect();
    let scanned = inv
        .get("scanned")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    for f in &target.files {
        if let Some(sc) = &parsed.scope
            && !sc.contains_key(&f.path)
        {
            continue;
        }
        let want = parsed
            .scope
            .as_ref()
            .and_then(|sc| sc.get(&f.path))
            .and_then(|o| o.as_deref());
        let entries: Vec<&Value> = scanned
            .iter()
            .filter(|s| s.get("file").and_then(Value::as_str) == Some(f.path.as_str()))
            .collect();
        if entries.is_empty() {
            out.push(defect(
                "other",
                format!("scan-missing:{}", f.path),
                format!("scanned が {} を覆わない", f.path),
            ));
            continue;
        }
        if !f.text {
            continue;
        }
        let n = f.content.as_deref().map(|t| lines_of(t).len()).unwrap_or(0);
        let mut covered = BTreeSet::new();
        for e in entries {
            if e.get("status").and_then(Value::as_str) == Some("unread")
                && e.get("reason").is_none_or(Value::is_null)
            {
                out.push(defect(
                    "other",
                    format!("scan-reason:{}", f.path),
                    format!("{} の unread に理由が無い", f.path),
                ));
            }
            match e.get("span").and_then(Value::as_str) {
                None => {
                    for i in 1..=n {
                        covered.insert(i);
                    }
                }
                Some(sp) => match parse_span(sp) {
                    Some((from, to)) if to <= n => {
                        for i in from..=to {
                            covered.insert(i);
                        }
                    }
                    _ => out.push(defect(
                        "other",
                        format!("scan-span:{}:{sp}", f.path),
                        format!("{} の span {sp} が行数 {n} を超える", f.path),
                    )),
                },
            }
        }
        let need = scope_lines(want, n);
        if need.iter().any(|i| !covered.contains(i)) {
            out.push(defect(
                "other",
                format!("scan-lines:{}", f.path),
                format!("{} の全ての行を覆わない", f.path),
            ));
        }
    }

    let elements = inv
        .get("elements")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut ids = BTreeSet::new();
    for e in &elements {
        let eid = e["id"].as_str().unwrap_or("");
        if !ids.insert(eid.to_string()) {
            out.push(defect(
                "other",
                format!("element-dup:{eid}"),
                format!("要素の id {eid} が重なる"),
            ));
        } else if let Some(other_t) = parsed.other_element_ids.get(eid) {
            out.push(defect(
                "other",
                format!("element-dup:{eid}"),
                format!("要素の id {eid} が対象 {other_t} の inventory の要素と重なる"),
            ));
        }
        let src = &e["source"];
        if src.get("target_id").and_then(Value::as_str) != Some(target.id.as_str()) {
            out.push(defect(
                "reference",
                format!("element-target:{eid}"),
                format!(
                    "要素 {eid} の出所の target_id がこの対象 {} でない",
                    target.id
                ),
            ));
            continue;
        }
        let fpath = src.get("file").and_then(Value::as_str).unwrap_or("");
        let sp_str = src.get("span").and_then(Value::as_str).unwrap_or("");
        let f_text = file_map
            .get(fpath)
            .filter(|f| f.text)
            .and_then(|f| f.content.as_deref());
        let Some(text) = f_text else {
            out.push(defect(
                "reference",
                format!("element-source:{eid}"),
                format!("要素 {eid} の出所が対象に無い"),
            ));
            continue;
        };
        let Some((from, to)) = parse_span(sp_str) else {
            out.push(defect(
                "reference",
                format!("element-source:{eid}"),
                format!("要素 {eid} の出所が対象に無い"),
            ));
            continue;
        };
        let lines = lines_of(text);
        if to > lines.len() {
            out.push(defect(
                "reference",
                format!("element-source:{eid}"),
                format!("要素 {eid} の出所の行が範囲の外"),
            ));
            continue;
        }
        let quote = lines[from - 1..to].join("\n");
        let actual_hash = sha256_bytes(quote.as_bytes());
        if src.get("quote_hash").and_then(Value::as_str) != Some(actual_hash.as_str()) {
            out.push(defect(
                "other",
                format!("element-quote:{eid}"),
                format!("要素 {eid} の quote_hash が出所の行と一致しない"),
            ));
        }
    }

    if let Some(ext_deps) = inv.get("external_dependencies").and_then(Value::as_array) {
        for d in ext_deps {
            let Some(src) = d.get("source").and_then(Value::as_object) else {
                continue;
            };
            let did = d["id"].as_str().unwrap_or("");
            let fpath = src.get("file").and_then(Value::as_str).unwrap_or("");
            let sp_str = src.get("span").and_then(Value::as_str).unwrap_or("");
            let ok = src.get("target_id").and_then(Value::as_str) == Some(target.id.as_str())
                && file_map
                    .get(fpath)
                    .filter(|f| f.text)
                    .and_then(|f| f.content.as_deref())
                    .zip(parse_span(sp_str))
                    .is_some_and(|(t, (_, to))| to <= lines_of(t).len());
            if !ok {
                out.push(defect(
                    "reference",
                    format!("external-source:{did}"),
                    format!("外の依存 {did} の出所が対象 {} の行に無い", target.id),
                ));
            }
        }
    }

    let properties = inv
        .get("properties")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut prop_ids = BTreeSet::new();
    let mut bound = BTreeSet::new();
    for p in &properties {
        let pid = p["id"].as_str().unwrap_or("");
        if !prop_ids.insert(pid.to_string()) {
            out.push(defect(
                "other",
                format!("property-dup:{pid}"),
                format!("性質の id {pid} が重なる"),
            ));
        } else if let Some(other_t) = parsed.other_property_ids.get(pid) {
            out.push(defect(
                "other",
                format!("property-dup:{pid}"),
                format!("性質の id {pid} が対象 {other_t} の inventory の性質と重なる"),
            ));
        }
        if let Some(sids) = p.get("source_ids").and_then(Value::as_array) {
            for s in sids {
                if let Some(sid) = s.as_str() {
                    bound.insert(sid.to_string());
                    if !ids.contains(sid) {
                        out.push(defect(
                            "reference",
                            format!("property-source:{pid}:{sid}"),
                            format!("性質 {pid} の出所 {sid} が要素に無い"),
                        ));
                    }
                }
            }
        }
        if p.get("formalizable") == Some(&json!(false))
            && p.get("nonformal_reason").is_none_or(Value::is_null)
        {
            out.push(defect(
                "other",
                format!("property-nonformal:{pid}"),
                format!("形式化できない性質 {pid} に理由が無い"),
            ));
        }
    }

    for e in &elements {
        let eid = e["id"].as_str().unwrap_or("");
        if !bound.contains(eid) {
            out.push(defect(
                "other",
                format!("element-unbound:{eid}"),
                format!("要素 {eid} がどの性質の source_ids にも無い"),
            ));
        }
    }

    Ok(json!({
        "ok": out.is_empty(),
        "defects": out,
    }))
}
