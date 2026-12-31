//! 照合モジュールの共通部品（`scripts/lib/checks/common.mjs` の Rust 移植 + 非再帰 Tarjan SCC）。

use crate::contract::validate_against_def;
use crate::sexpr::smt_violations;
use crate::storage::sha256_bytes;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// 正本（`checks/common.mjs`）と同じ形の欠陥 `{ key, kind, element, property, text }` を作る。
pub fn defect(
    kind: &str,
    key: String,
    text: String,
    element: Option<&str>,
    property: Option<&str>,
) -> Value {
    json!({
        "key": key,
        "kind": kind,
        "element": element,
        "property": property,
        "text": text,
    })
}

/// 1 つの性質の欠陥を `out` に足す関数。欠陥の key は「<渡した key>:<性質 id>」。
pub(crate) fn property_defects(pid: &str, out: &mut Vec<Value>) -> impl FnMut(&str, String) {
    move |key, text| {
        let text = format!("性質 {pid} の{text}");
        let key = format!("{key}:{pid}");
        out.push(defect("reference", key, text, None, None));
    }
}

/// 性質の `query_ref` の本文。拡張子が `extension` でないか、本文が無ければ `None`。
pub(crate) fn query_text<'a>(
    property: &Value,
    extension: &str,
    files: &'a BTreeMap<String, String>,
) -> Option<&'a str> {
    let query_ref = property["query_ref"].as_str()?;
    let text = files.get(query_ref)?;
    query_ref.ends_with(extension).then_some(text)
}

/// 実コードと別に証明を書くファイル。`text` は、本文が無ければ `None`。
pub(crate) struct ProofFile<'a> {
    pub path: &'a str,
    pub text: Option<&'a str>,
}

/// 実コードの検査の `code_target` を、契約・言語・検査するファイルの本文と照らす。`proof` を渡した言語だけが `spec_files` を使う。欠陥は `bad`（kind・key・文）に渡し、key は `prefix` で始める。
/// 契約に合わず、欄を読めないときだけ `None`。
pub(crate) fn check_code_target<'a>(
    property: &'a Value,
    source: Option<&str>,
    proof: Option<&ProofFile>,
    language: &str,
    prefix: &str,
    bad: &mut impl FnMut(&str, &str, String),
) -> Option<&'a Value> {
    let target = &property["code_target"];
    let problems = validate_against_def("CodeTarget", target);
    if !problems.is_empty() {
        let text = format!(
            "code_target が無い、または契約に合わない: {}",
            problems.join("; ")
        );
        bad("other", &format!("{prefix}-code-target"), text);
        return None;
    }
    if target["language"] != language {
        bad(
            "other",
            &format!("{prefix}-language"),
            format!("code_target.language は {language} でなければならない"),
        );
    }

    // 検査するのは query_ref の 1 ファイルだけなので、ほかのファイルを対象に書かせない
    let refs = target["source_files"].as_array()?;
    let own = refs.iter().find(|f| f["ref"] == property["query_ref"]);
    let specs = target["spec_files"].as_array().map_or(&[][..], |s| s);
    if own.is_none() || refs.len() != 1 || (proof.is_none() && !specs.is_empty()) {
        let unused = proof.map_or("（spec_files は使えない）", |_| "");
        bad(
            "reference",
            &format!("{prefix}-source-files"),
            format!(
                "code_target のファイルが、source_files の query_ref 1 つちょうどでない{unused}"
            ),
        );
    }
    if let Some(proof) = proof {
        check_proof_file(proof, specs, prefix, bad);
    }
    if let (Some(own), Some(source)) = (own, source)
        && own["digest"] != sha256_bytes(source.as_bytes()).as_str()
    {
        bad(
            "reference",
            &format!("{prefix}-digest"),
            "本文が code_target.source_files の digest と違う".to_string(),
        );
    }
    Some(target)
}

/// `spec_files` が `proof` 1 つちょうどで、本文が `digest` と合うこと。
fn check_proof_file(
    proof: &ProofFile,
    specs: &[Value],
    prefix: &str,
    bad: &mut impl FnMut(&str, &str, String),
) {
    let ProofFile { path, text } = proof;
    let Some(text) = text else {
        let missing = format!("証明ファイル {path} の本文が無い");
        return bad("reference", &format!("{prefix}-proof"), missing);
    };
    match specs {
        [own] if own["ref"] == *path => {
            if own["digest"] != sha256_bytes(text.as_bytes()).as_str() {
                bad(
                    "reference",
                    &format!("{prefix}-proof-digest"),
                    format!("証明ファイル {path} の本文が code_target.spec_files の digest と違う"),
                );
            }
        }
        _ => bad(
            "reference",
            &format!("{prefix}-spec-files"),
            format!("code_target.spec_files が、証明ファイル {path} 1 つちょうどでない"),
        ),
    }
}

/// `blank_comments` でコメントを空白に替えた本文。照らした本文と道具の読み方が食い違う文字があれば、その理由を返す。
pub(crate) fn ascii_source(
    source: &str,
    blank_comments: fn(&str) -> Result<String, String>,
) -> Result<String, String> {
    if source.replace("\r\n", "\n").contains('\r') {
        return Err("改行でない CR がある".to_string());
    }
    let text = blank_comments(source)?;
    let accepted = |c: char| c.is_ascii_graphic() || " \t\r\n".contains(c);
    match text.chars().find(|c| !accepted(*c)) {
        Some(c) => Err(format!(
            "コメントの外に、受けない文字 {c:?} がある（使えるのは ASCII だけ）"
        )),
        None => Ok(text),
    }
}

/// 語（英数字と `_` の並び）と、1 文字ずつの記号。
pub(crate) fn tokenize(text: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let mut rest = text.trim_start();
    while let Some(first) = rest.chars().next() {
        let in_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let len = if in_word(first) {
            rest.find(|c| !in_word(c)).unwrap_or(rest.len())
        } else {
            first.len_utf8()
        };
        let (token, after) = rest.split_at(len);
        tokens.push(token);
        rest = after.trim_start();
    }
    tokens
}

/// 計画の検査の `input_refs`。文字列でない要素があれば、数が合わないので `None`。
pub(crate) fn exact_input_refs(check: &Value) -> Option<Vec<&str>> {
    let refs = check["input_refs"].as_array()?;
    refs.iter().map(Value::as_str).collect()
}

/// 計画の検査の `input_refs` が文字列 1 つちょうどなら、その値。
pub(crate) fn sole_input_ref(check: &Value) -> Option<&str> {
    match exact_input_refs(check)?.as_slice() {
        [one] => Some(one),
        _ => None,
    }
}

/// `refs` が `pair` の 2 つちょうどか。順は問わない。
pub(crate) fn is_pair<'a>(mut pair: [&str; 2], refs: impl Iterator<Item = &'a str>) -> bool {
    let mut refs: Vec<&str> = refs.collect();
    pair.sort_unstable();
    refs.sort_unstable();
    refs == pair
}

/// z3 の検査が種別ごとに期待する答え。sanity は `sat`、性質・契約・合成は `unsat`。
pub(crate) fn expected_answer(kind: &str) -> &'static str {
    if kind == "sanity" { "sat" } else { "unsat" }
}

/// `smt_files` から `qref` を引き、欠落または SMT 違反があれば `smt_bad` と `out` に記録して `None` を返す。
/// 違反が無ければ本文（`Some(&str)`）を返す。
#[allow(clippy::too_many_arguments)]
pub fn check_smt_query<'a>(
    qref: &str,
    missing_key: String,
    missing_text: String,
    element: Option<&str>,
    smt_files: &'a BTreeMap<String, String>,
    smt_bad: &mut BTreeMap<String, Vec<String>>,
    out: &mut Vec<Value>,
) -> Option<&'a str> {
    let Some(text) = smt_files.get(qref) else {
        out.push(defect(
            "reference",
            missing_key,
            missing_text,
            element,
            None,
        ));
        smt_bad.insert(qref.to_string(), vec!["ファイルが無い".to_string()]);
        return None;
    };
    let viols = smt_violations(text);
    if !viols.is_empty() {
        smt_bad.insert(qref.to_string(), viols.clone());
        for v in viols {
            out.push(defect(
                "syntax",
                format!("smt:{qref}:{v}"),
                format!("{qref}: {v}"),
                element,
                None,
            ));
        }
        return None;
    }
    Some(text.as_str())
}

/// 非再帰 Tarjan SCC。`nodes` と隣接表 `adj` から強連結成分一覧を返す。
pub fn tarjan_scc(
    nodes: &[String],
    adj: &BTreeMap<String, BTreeSet<String>>,
) -> Vec<BTreeSet<String>> {
    let mut index: usize = 0;
    let mut idx: BTreeMap<String, usize> = BTreeMap::new();
    let mut low: BTreeMap<String, usize> = BTreeMap::new();
    let mut stack: Vec<String> = Vec::new();
    let mut on_stack: BTreeSet<String> = BTreeSet::new();
    let mut sccs: Vec<BTreeSet<String>> = Vec::new();

    for root in nodes {
        if idx.contains_key(root) {
            continue;
        }
        let succ: Vec<String> = adj
            .get(root)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        let mut work: Vec<(String, Vec<String>, usize)> = vec![(root.clone(), succ, 0)];
        idx.insert(root.clone(), index);
        low.insert(root.clone(), index);
        index += 1;
        stack.push(root.clone());
        on_stack.insert(root.clone());

        while let Some(frame) = work.last_mut() {
            if frame.2 < frame.1.len() {
                let h = frame.1[frame.2].clone();
                let g_name = frame.0.clone();
                frame.2 += 1;
                if !idx.contains_key(&h) {
                    idx.insert(h.clone(), index);
                    low.insert(h.clone(), index);
                    index += 1;
                    stack.push(h.clone());
                    on_stack.insert(h.clone());
                    let h_succ: Vec<String> = adj
                        .get(&h)
                        .map(|s| s.iter().cloned().collect())
                        .unwrap_or_default();
                    work.push((h, h_succ, 0));
                } else if on_stack.contains(&h) {
                    let cur_low = low[&g_name].min(idx[&h]);
                    low.insert(g_name, cur_low);
                }
                continue;
            }
            let (g_name, _, _) = work.pop().unwrap();
            if let Some(parent_frame) = work.last() {
                let p = parent_frame.0.clone();
                let new_low = low[&p].min(low[&g_name]);
                low.insert(p, new_low);
            }
            if low[&g_name] == idx[&g_name] {
                let mut comp = BTreeSet::new();
                while let Some(x) = stack.pop() {
                    on_stack.remove(&x);
                    let done = x == g_name;
                    comp.insert(x);
                    if done {
                        break;
                    }
                }
                sccs.push(comp);
            }
        }
    }
    sccs
}

/// 隣接表 `adj` 上で循環（大きさ 2 以上の SCC または自己ループ）に乗る全ノードの集合を返す。
pub fn cycle_nodes(nodes: &[String], adj: &BTreeMap<String, BTreeSet<String>>) -> BTreeSet<String> {
    let mut members = BTreeSet::new();
    for comp in tarjan_scc(nodes, adj) {
        if comp.len() > 1 {
            members.extend(comp);
        } else if let Some(v) = comp.iter().next()
            && adj.get(v).is_some_and(|s| s.contains(v))
        {
            members.insert(v.clone());
        }
    }
    members
}
