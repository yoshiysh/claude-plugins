//! `lemmascript`（TypeScript → Lean 4 実コード直接検証）の入力契約（P3 #575）。
//!
//! `check-model` と実行前の `run-checks` が、`code_target` を、実コードの `.ts` と、同じディレクトリの証明ファイルの本文に照合する。
//! 受ける TypeScript と `//@` の範囲、`entry_symbol` の契約の有無は、image の中の検査が決める。

use crate::checks_common::{ProofFile, check_code_target, defect, is_pair};
use serde_json::Value;
use std::collections::BTreeMap;

/// 契約を満たした LemmaScript 検証対象。
#[derive(Debug, Clone)]
pub struct Target<'a> {
    pub entry_symbol: &'a str,
    /// `.ts` の、ディレクトリを除いた名前。
    pub file_name: &'a str,
    /// `file_name` から `.ts` を落としたもの。道具が作るファイルの名前になる。
    pub stem: &'a str,
    pub source: &'a str,
    pub proof: &'a str,
}

/// LemmaScript が生成物の名前に使う、`.ts` を落とした名前。`foo.mts` はそのまま残る。
fn without_ts(path: &str) -> &str {
    path.strip_suffix(".ts").unwrap_or(path)
}

/// 証明ファイルは `query_ref` と同じディレクトリに置く。
fn proof_ref(query_ref: &str) -> String {
    format!("{}.proof.lean", without_ts(query_ref))
}

/// 検査の `input_refs` が `query_ref` と証明ファイルの 2 つちょうどか。
pub fn inputs_match(query_ref: &str, input_refs: &[&str]) -> bool {
    is_pair(
        [query_ref, &proof_ref(query_ref)],
        input_refs.iter().copied(),
    )
}

/// 引数と生成物の名前に、そのまま使えるか。
fn is_plain_stem(stem: &str) -> bool {
    !stem.is_empty()
        && !stem.starts_with('-')
        && stem
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// 識別子を `.` でつないだもの。関数の有無は見ない。
fn is_symbol(name: &str) -> bool {
    name.split('.').all(|part| {
        !part.is_empty()
            && !part.starts_with(|c: char| c.is_numeric())
            && part
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '$'))
    })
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

    let query = p["query_ref"]
        .as_str()
        .filter(|q| q.ends_with(".ts") || q.ends_with(".mts"))
        .and_then(|q| Some((q, files.get(q)?.as_str())));
    let Some((query_ref, source)) = query else {
        bad(
            "reference",
            "lemmascript-query",
            "query_ref が .ts / .mts でない、またはその本文が無い".to_string(),
        );
        return None;
    };
    let file_name = query_ref.rsplit('/').next().unwrap_or(query_ref);
    let stem = without_ts(file_name);
    if !is_plain_stem(stem) {
        bad(
            "other",
            "lemmascript-file-name",
            format!("ファイル名 {file_name:?} が、英数字と _ . - だけ（先頭は - 以外）でない"),
        );
    }

    let proof_path = proof_ref(query_ref);
    let proof = files.get(&proof_path).map(String::as_str);
    let proof_file = ProofFile {
        path: &proof_path,
        text: proof,
    };
    let target = check_code_target(
        p,
        Some(source),
        Some(&proof_file),
        "typescript",
        "lemmascript",
        &mut bad,
    )?;
    let entry_symbol = target["entry_symbol"].as_str()?;
    if !is_symbol(entry_symbol) {
        bad(
            "reference",
            "lemmascript-entry-symbol",
            format!("code_target.entry_symbol（{entry_symbol:?}）が関数の名前でない"),
        );
    }
    if target["allowed_assumptions"] != serde_json::json!([]) {
        bad(
            "other",
            "lemmascript-assumptions",
            "code_target.allowed_assumptions が空でない（標準の公理以外の前提は受けない）"
                .to_string(),
        );
    }

    if out.len() > before {
        return None;
    }
    Some(Target {
        entry_symbol,
        file_name,
        stem,
        source,
        proof: proof?,
    })
}
