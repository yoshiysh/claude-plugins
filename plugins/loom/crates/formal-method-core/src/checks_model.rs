//! モデル化の照合（`scripts/lib/checks/model.mjs` の Rust 移植、`check-model` サブコマンド）。
//! 状態遷移の整合性、状態×出来事の 3 区分分類（`matrixGen` と同形）、SMT query の構文・`:named` 節照合を行う。

use crate::checks_common::{check_smt_query, defect as make_defect};
use crate::error::InputError;
use crate::lemma::{Lemma, is_lemma};
use crate::obligations::{
    self, Obligations, claims_proof, unreadable_certificate, uses_certificate,
};
use crate::sexpr::{parse_forms, top_assert_names};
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

fn defect(kind: &str, key: String, text: String) -> Value {
    make_defect(kind, key, text, None, None)
}

/// 出現順を保ちつつ重複を除く。
fn dedup_preserve_order(xs: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for x in xs {
        if seen.insert(x.clone()) {
            out.push(x.clone());
        }
    }
    out
}

/// 性質に残した選定の事実（`facts`）から表で引いた手法が、モデルの手法と違えば欠陥にする。
/// 選定（fm-plan）がモデル化（fm-model）より後で、手法がモデルに黙って食い違うのを、計画の前に見つける。
fn facts_formalism_defect(pid: &str, p: &Value, formalism: &str, out: &mut Vec<Value>) {
    let Some(f) = p.get("facts").filter(|f| f.is_object()) else {
        return;
    };
    let Some(code) = crate::methods::reason_of_facts(f) else {
        return;
    };
    if let Some((want, _)) = crate::methods::method_of(code)
        && want != formalism
    {
        out.push(defect(
            "other",
            format!("formalism-mismatch:{pid}"),
            format!("性質 {pid} の事実からは手法が {want}（{code}）だが、モデルは {formalism}"),
        ));
    }
}

/// 素材を主張する smt-lib の性質の義務を作り、`query_ref` の本文が生成した query と同じことを確かめる。
/// 作れたら `obligations` の 1 件を返す。
fn check_obligations(
    model: &Value,
    pid: &str,
    p: &Value,
    files: &BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<Value> {
    let made: Obligations = match obligations::build(model, p) {
        Ok(made) => made,
        Err(problems) => {
            out.push(defect(
                "other",
                format!("obligation-form:{pid}"),
                format!("性質 {pid} の義務を作れない: {}", problems.join("、")),
            ));
            return None;
        }
    };
    let query_ref = p.get("query_ref").and_then(Value::as_str);
    let problem = match query_ref.map(|r| (r, files.get(r))) {
        None => Some(format!("性質 {pid} の query_ref が無い")),
        Some((r, Some(text))) if *text != made.query => Some(format!(
            "性質 {pid} の query {r} が、モデルから作った query（出力の obligations）と 1 文字でも違う"
        )),
        // ファイルが無いことは query-missing が示す
        Some(_) => None,
    };
    if let Some(text) = problem {
        out.push(defect("reference", format!("obligation-query:{pid}"), text));
    }
    Some(json!({
        "property_id": pid,
        "query_ref": query_ref?,
        "query": made.query,
        "names": made.names(),
    }))
}

/// 補題の `query_ref` の本文が、書かれた規則・前提から結論を問う形であることを確かめる。
fn check_lemma(pid: &str, p: &Value, files: &BTreeMap<String, String>, out: &mut Vec<Value>) {
    let problem = match p["query_ref"].as_str() {
        None => Some("query_ref が無い".to_string()),
        // ファイルが無いことは query-missing が示す
        Some(r) => files.get(r).and_then(|text| Lemma::read(p, text).err()),
    };
    if let Some(problem) = problem {
        out.push(defect(
            "other",
            format!("lemma-form:{pid}"),
            format!("性質 {pid} の補題の query を証明に使えない: {problem}"),
        ));
    }
}

/// `check-model` サブコマンド。
pub fn run_check_model(input: Value) -> Result<Value, InputError> {
    let parsed: CheckModelInput = types::parse(input)?;
    let model = &parsed.model;
    let mut out: Vec<Value> = Vec::new();
    let mut smt_bad: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut made_obligations: Vec<Value> = Vec::new();

    let combinations = if let Some(sm) = model.get("state_machine").and_then(Value::as_object) {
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

        let transitions = sm
            .get("transitions")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut tr_ids = BTreeSet::new();
        for tr in &transitions {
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

        let forbidden = sm
            .get("forbidden")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let uncovered = sm
            .get("uncovered")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        // 正本 matrixGen（checks/model.mjs:182-196）と同一の cells 生成
        let mut cells = Vec::new();
        for state in dedup_preserve_order(&states) {
            for event in dedup_preserve_order(&events) {
                let trs: Vec<&Value> = transitions
                    .iter()
                    .filter(|t| {
                        t["from"].as_str() == Some(state.as_str())
                            && t["event"].as_str() == Some(event.as_str())
                    })
                    .collect();
                if !trs.is_empty() {
                    let grounds = format!(
                        "遷移 {}",
                        trs.iter()
                            .map(|t| format!(
                                "{}（条件 {}）",
                                t["id"].as_str().unwrap_or(""),
                                t["guard"].as_str().unwrap_or("")
                            ))
                            .collect::<Vec<_>>()
                            .join("・")
                    );
                    let tids: Vec<&str> = trs.iter().filter_map(|t| t["id"].as_str()).collect();
                    cells.push(json!({
                        "state": state,
                        "event": event,
                        "class": "許される",
                        "grounds": grounds,
                        "transition_ids": tids,
                    }));
                    continue;
                }
                let fb: Vec<&Value> = forbidden
                    .iter()
                    .filter(|f| {
                        f["from"].as_str() == Some(state.as_str())
                            && f["event"].as_str() == Some(event.as_str())
                    })
                    .collect();
                if !fb.is_empty() {
                    let raw_srcs: Vec<String> = fb
                        .iter()
                        .filter_map(|f| f.get("source_ids").and_then(Value::as_array))
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect();
                    let srcs = dedup_preserve_order(&raw_srcs);
                    cells.push(json!({
                        "state": state,
                        "event": event,
                        "class": "禁止された",
                        "grounds": format!("禁止の出所 {}", srcs.join("・")),
                        "transition_ids": [],
                    }));
                    continue;
                }
                let un = uncovered.iter().find(|u| {
                    u["from"].as_str() == Some(state.as_str())
                        && u["event"].as_str() == Some(event.as_str())
                });
                let grounds = match un.and_then(|u| u.get("missing_info").and_then(Value::as_str)) {
                    Some(info) => format!("不足する情報: {info}"),
                    None => "不足する情報: 許される遷移も禁止の出所も定められていない".to_string(),
                };
                cells.push(json!({
                    "state": state,
                    "event": event,
                    "class": "対応できていない",
                    "grounds": grounds,
                    "transition_ids": [],
                }));
            }
        }
        json!({ "applicable": true, "cells": cells })
    } else {
        let reason = model
            .get("no_state_machine_reason")
            .and_then(Value::as_str)
            .unwrap_or("状態遷移を持たない");
        json!({ "applicable": false, "reason": reason })
    };

    if let Some(props) = model.get("properties").and_then(Value::as_array) {
        let mut prop_ids = BTreeSet::new();
        let formalism = model
            .get("formalism")
            .and_then(Value::as_str)
            .unwrap_or(crate::methods::FORMALISM_SMT);
        for p in props {
            let pid = p["id"].as_str().unwrap_or("");
            let unreadable = unreadable_certificate(p);
            if let Some(problem) = unreadable {
                out.push(defect(
                    "other",
                    format!("certificate-unreadable:{pid}"),
                    format!("性質 {pid} の {problem}"),
                ));
            } else {
                facts_formalism_defect(pid, p, formalism, &mut out);
            }
            if !prop_ids.insert(pid.to_string()) {
                out.push(defect(
                    "other",
                    format!("model-prop-dup:{pid}"),
                    format!("モデルの性質 id {pid} が重なる"),
                ));
            }
            if formalism != crate::methods::FORMALISM_SMT && p.get("potential").is_some() {
                out.push(defect(
                    "other",
                    format!("obligation-form:{pid}"),
                    format!("性質 {pid} の potential は smt-lib のモデルの欄で、{formalism} のモデルでは義務を作らない"),
                ));
            }
            // 申告を読めない性質は、素材を使うかが決まってから照らす
            let readable = unreadable.is_none();
            if readable && claims_proof(p) && obligations::inventory_property_ids(p).is_none() {
                out.push(defect(
                    "reference",
                    format!("obligation-property:{pid}"),
                    format!("無界の証明で示す性質 {pid} に、どの性質の証明かを示す inventory_property_ids が無い"),
                ));
            }
            if formalism == crate::methods::FORMALISM_TLA {
                // tla+ のモデルに SMT の構文・節の照合は当てない
                crate::checks_tla::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_ISABELLE {
                let subject = crate::checks_isabelle::Subject {
                    label: pid,
                    element: None,
                    model_id: model["model_id"].as_str().unwrap_or(""),
                    query_ref: p.get("query_ref").and_then(Value::as_str),
                    target: p.get("isabelle"),
                };
                crate::checks_isabelle::check(&subject, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_ALLOY {
                crate::checks_alloy::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_ASP {
                crate::checks_clingo::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_LEAN {
                crate::checks_lean::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_VERUS {
                crate::checks_verus::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism == crate::methods::FORMALISM_LEMMASCRIPT {
                crate::checks_lemmascript::check_property(pid, p, &parsed.smt_files, &mut out);
                continue;
            }
            if formalism != crate::methods::FORMALISM_SMT {
                continue;
            }
            let uses_certificate = readable && uses_certificate(p);
            let is_lemma = readable && !uses_certificate && is_lemma(p);
            if uses_certificate {
                made_obligations.extend(check_obligations(
                    model,
                    pid,
                    p,
                    &parsed.smt_files,
                    &mut out,
                ));
            } else if is_lemma {
                check_lemma(pid, p, &parsed.smt_files, &mut out);
            }
            if let Some(qref) = p.get("query_ref").and_then(Value::as_str)
                && let Some(text) = check_smt_query(
                    qref,
                    format!("query-missing:{qref}"),
                    format!("性質 {pid} の query {qref} が無い"),
                    None,
                    &parsed.smt_files,
                    &mut smt_bad,
                    &mut out,
                )
                // 補題の節の名前は check_lemma が照らす
                && !is_lemma
                && let Some(clauses) = p.get("clauses").and_then(Value::as_array)
                && let Ok(assert_names) = top_assert_names(text)
            {
                if assert_names.iter().any(Option::is_none) {
                    out.push(defect(
                        "syntax",
                        format!("prop-unnamed-assert:{pid}"),
                        format!("{qref} に (assert (! <項> :named <name>)) の形でないトップレベル assert がある"),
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

    Ok(json!({
        "ok": out.is_empty(),
        "defects": out,
        "combinations": combinations,
        "smt_bad": smt_bad,
        "obligations": made_obligations,
    }))
}
