//! モデル化の照合（`scripts/lib/checks/model.mjs` の核心移植、`check-model` サブコマンド）。
//! 状態遷移の整合性、状態×出来事の 3 区分分類、SMT query の構文・`:named` 節照合を行う。

use crate::error::InputError;
use crate::sexpr::{parse_forms, smt_violations, top_assert_names};
use crate::types;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckModelInput {
    model: Value,
    #[serde(default)]
    smt_files: BTreeMap<String, String>,
}

fn defect(kind: &str, code: String, text: String) -> Value {
    json!({ "kind": kind, "code": code, "text": text })
}

/// `check-model` サブコマンド。
pub fn run_check_model(input: Value) -> Result<Value, InputError> {
    let parsed: CheckModelInput = types::parse(input)?;
    let model = &parsed.model;
    let mut out: Vec<Value> = Vec::new();
    let mut smt_bad: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut combinations_cells: Vec<Value> = Vec::new();

    if let Some(sm) = model.get("state_machine").and_then(Value::as_object) {
        let states: Vec<String> = sm
            .get("states")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let events: Vec<String> = sm
            .get("events")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            })
            .unwrap_or_default();
        let state_set: BTreeSet<&str> = states.iter().map(String::as_str).collect();
        let event_set: BTreeSet<&str> = events.iter().map(String::as_str).collect();
        let var_set: BTreeSet<String> = sm
            .get("variables")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.get("id").and_then(Value::as_str).map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        if let Some(init) = sm.get("initial").and_then(Value::as_str)
            && !state_set.contains(init)
        {
            out.push(defect(
                "reference",
                "sm-initial".into(),
                format!("初期状態 {init} が states に無い"),
            ));
        }

        let mut allowed_pairs: BTreeSet<(String, String)> = BTreeSet::new();
        let mut tr_ids = BTreeSet::new();
        if let Some(transitions) = sm.get("transitions").and_then(Value::as_array) {
            for tr in transitions {
                let tid = tr["id"].as_str().unwrap_or("");
                if !tr_ids.insert(tid.to_string()) {
                    out.push(defect(
                        "other",
                        format!("tr-dup:{tid}"),
                        format!("遷移の id {tid} が重なる"),
                    ));
                }
                let from = tr["from"].as_str().unwrap_or("");
                let to = tr["to"].as_str().unwrap_or("");
                let ev = tr["event"].as_str().unwrap_or("");
                if !state_set.contains(from) {
                    out.push(defect(
                        "reference",
                        format!("tr-from:{tid}"),
                        format!("遷移 {tid} の from {from} が states に無い"),
                    ));
                }
                if !state_set.contains(to) {
                    out.push(defect(
                        "reference",
                        format!("tr-to:{tid}"),
                        format!("遷移 {tid} の to {to} が states に無い"),
                    ));
                }
                if !event_set.contains(ev) {
                    out.push(defect(
                        "reference",
                        format!("tr-event:{tid}"),
                        format!("遷移 {tid} の event {ev} が events に無い"),
                    ));
                }
                if state_set.contains(from) && event_set.contains(ev) {
                    allowed_pairs.insert((from.to_string(), ev.to_string()));
                }
                if let Some(guard) = tr.get("guard").and_then(Value::as_str)
                    && let Err(e) = parse_forms(guard)
                {
                    out.push(defect(
                        "syntax",
                        format!("tr-guard:{tid}"),
                        format!("遷移 {tid} の guard が S 式でない: {e}"),
                    ));
                }
                if let Some(updates) = tr.get("updates").and_then(Value::as_array) {
                    for u in updates {
                        let uvar = u["var"].as_str().unwrap_or("");
                        if !var_set.contains(uvar) {
                            out.push(defect(
                                "reference",
                                format!("tr-update-var:{tid}:{uvar}"),
                                format!("遷移 {tid} の更新変数 {uvar} が variables に無い"),
                            ));
                        }
                        if let Some(term) = u.get("term").and_then(Value::as_str)
                            && let Err(e) = parse_forms(term)
                        {
                            out.push(defect(
                                "syntax",
                                format!("tr-update-term:{tid}:{uvar}"),
                                format!("遷移 {tid} の update term が S 式でない: {e}"),
                            ));
                        }
                    }
                }
            }
        }

        let mut forbidden_pairs: BTreeMap<(String, String), String> = BTreeMap::new();
        if let Some(forbs) = sm.get("forbidden").and_then(Value::as_array) {
            for f in forbs {
                let s = f["state"].as_str().unwrap_or("");
                let e = f["event"].as_str().unwrap_or("");
                let basis = f["basis"].as_str().unwrap_or("").to_string();
                forbidden_pairs.insert((s.to_string(), e.to_string()), basis);
            }
        }

        for s in &states {
            for e in &events {
                let key = (s.clone(), e.clone());
                let (status, basis) = if allowed_pairs.contains(&key) {
                    ("許される", "遷移が定義されている".to_string())
                } else if let Some(b) = forbidden_pairs.get(&key) {
                    ("禁止された", b.clone())
                } else {
                    (
                        "対応できていない",
                        "許される遷移も明示的な禁止も無い".to_string(),
                    )
                };
                combinations_cells.push(json!({
                    "state": s,
                    "event": e,
                    "status": status,
                    "basis": basis,
                }));
            }
        }
    }

    if let Some(props) = model.get("properties").and_then(Value::as_array) {
        let mut prop_ids = BTreeSet::new();
        for p in props {
            let pid = p["id"].as_str().unwrap_or("");
            if !prop_ids.insert(pid.to_string()) {
                out.push(defect(
                    "other",
                    format!("model-prop-dup:{pid}"),
                    format!("モデルの性質 id {pid} が重なる"),
                ));
            }
            if let Some(qref) = p.get("query_ref").and_then(Value::as_str) {
                match parsed.smt_files.get(qref) {
                    None => {
                        out.push(defect(
                            "reference",
                            format!("prop-query-missing:{pid}"),
                            format!("性質 {pid} の query {qref} が無い"),
                        ));
                        smt_bad.insert(qref.to_string(), vec!["ファイルが無い".to_string()]);
                    }
                    Some(text) => {
                        let viols = smt_violations(text);
                        if !viols.is_empty() {
                            smt_bad.insert(qref.to_string(), viols.clone());
                            for v in viols {
                                out.push(defect(
                                    "syntax",
                                    format!("smt:{qref}"),
                                    format!("{qref}: {v}"),
                                ));
                            }
                        } else if let Some(clauses) = p.get("clauses").and_then(Value::as_array)
                            && let Ok(assert_names) = top_assert_names(text)
                        {
                            if assert_names.iter().any(Option::is_none) {
                                out.push(defect(
                                    "syntax",
                                    format!("prop-unnamed-assert:{pid}"),
                                    format!("{qref} に :named の無いトップレベル assert がある"),
                                ));
                            }
                            let mut got: Vec<String> = assert_names.into_iter().flatten().collect();
                            got.sort();
                            let mut want: Vec<String> = clauses
                                .iter()
                                .filter_map(|c| c.get("name").and_then(Value::as_str))
                                .map(String::from)
                                .collect();
                            want.sort();
                            if got != want {
                                out.push(defect(
                                    "reference",
                                    format!("prop-clause-names:{pid}"),
                                    format!(
                                        "性質 {pid} の assert 名（{}）が clauses（{}）と一致しない",
                                        got.join(", "),
                                        want.join(", ")
                                    ),
                                ));
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(json!({
        "ok": out.is_empty(),
        "defects": out,
        "combinations": { "cells": combinations_cells },
        "smt_bad": smt_bad,
    }))
}
