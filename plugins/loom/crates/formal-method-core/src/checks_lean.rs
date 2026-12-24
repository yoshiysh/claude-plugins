//! `lean4` のモデルの入力の契約（#384）。`check-model` と、実行の前の `run-checks` が今の本文で照らす。
//! 構文・定理の有無・証明の成否は静的に見ず、Lean に決めさせる。
//!
//! 本文は字句だけで見るので、コメントの中の語も欠陥になる。

use crate::checks_common::defect;
use serde_json::Value;
use std::collections::BTreeMap;

pub const TOOLCHAIN_FILE: &str = "lean-toolchain";
const TOOLCHAIN_PREFIX: &str = "leanprover/lean4:v";
/// import してよい module の先頭。どちらも Lean 本体に付いてくる。
const BUNDLED: [&str; 2] = ["Init", "Std"];

/// 契約を満たした入力。
pub struct Target<'a> {
    pub theorem: &'a str,
    pub source: &'a str,
    pub version: &'a str,
}

/// 版を順に比べる値。正式版は同じ番号の rc より後。`X.Y.Z` と `X.Y.Z-rcN` 以外は `None`。
pub fn version_key(version: &str) -> Option<([u64; 3], u64)> {
    let number = |s: &str| {
        let digits = s.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| s.parse::<u64>().ok()).flatten()
    };
    let (release, rc) = match version.split_once("-rc") {
        Some((release, n)) => (release, number(n)?),
        None => (version, u64::MAX),
    };
    let parts: Option<Vec<u64>> = release.split('.').map(number).collect();
    Some((parts?.try_into().ok()?, rc))
}

/// `lean-toolchain` の本文が固定する版。`stable` などの動く名前は `None`。
pub fn pinned_version(text: &str) -> Option<&str> {
    let mut lines = text.lines();
    let version = lines.next()?.strip_prefix(TOOLCHAIN_PREFIX)?;
    (lines.next().is_none() && version_key(version).is_some()).then_some(version)
}

/// `lean-toolchain` は `query_ref` と同じディレクトリに置く。
fn toolchain_ref(query_ref: &str) -> String {
    let dir = query_ref.rfind('/').map_or("", |i| &query_ref[..=i]);
    format!("{dir}{TOOLCHAIN_FILE}")
}

/// 検査の `input_refs` が `query_ref` と `lean-toolchain` の 2 つちょうどか。
pub fn inputs_match<'a>(query_ref: &str, input_refs: impl Iterator<Item = &'a str>) -> bool {
    let toolchain = toolchain_ref(query_ref);
    let mut want = [query_ref, toolchain.as_str()];
    let mut got: Vec<&str> = input_refs.collect();
    want.sort_unstable();
    got.sort_unstable();
    got == want
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// 本文に語として現れる `word` の、それぞれの直後の本文。
fn after_word<'a>(text: &'a str, word: &'a str) -> impl Iterator<Item = &'a str> {
    text.match_indices(word).filter_map(move |(at, _)| {
        let rest = &text[at + word.len()..];
        let whole = !text[..at].ends_with(is_word_char) && !rest.starts_with(is_word_char);
        whole.then_some(rest)
    })
}

/// 同梱の module だけを import しているか。`import` の直後が module の名前でなければ（間のコメントなど）通さない。
fn imports_only_bundled(source: &str) -> bool {
    after_word(source, "import").all(|rest| {
        let module = rest.trim_start().split(|c| !is_word_char(c)).next();
        module.is_some_and(|m| BUNDLED.contains(&m))
    })
}

fn is_plain_name(name: &str) -> bool {
    let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'\'';
    name.split('.')
        .all(|part| !part.is_empty() && part.bytes().all(plain))
}

/// 1 つの性質の lean4 モデルを照らす。欠陥が無ければ、実行に使う値を返す。
pub fn check_property<'a>(
    pid: &str,
    p: &'a Value,
    files: &'a BTreeMap<String, String>,
    out: &mut Vec<Value>,
) -> Option<Target<'a>> {
    let mut bad = |kind: &str, key: &str, text: String| {
        out.push(defect(kind, format!("{key}:{pid}"), text, None, None));
    };
    let theorem = p["lean_theorem"].as_str().filter(|n| is_plain_name(n));
    if theorem.is_none() {
        // 名前は検査用の行に差し込むので、名前以外の字句を入れさせない
        bad(
            "reference",
            "lean-theorem",
            format!(
                "性質 {pid} の lean_theorem（対象定理の完全修飾名）が無い、または ASCII の英数字と _・' を . でつないだ名前でない"
            ),
        );
    }
    let query_ref = p["query_ref"].as_str();
    let source = query_ref
        .filter(|q| q.ends_with(".lean"))
        .and_then(|q| files.get(q));
    if source.is_none() {
        bad(
            "reference",
            "lean-query",
            format!("性質 {pid} の query_ref が .lean でない、またはその本文が無い"),
        );
    }
    let version = query_ref
        .and_then(|q| files.get(&toolchain_ref(q)))
        .and_then(|text| pinned_version(text));
    if version.is_none() {
        bad(
            "reference",
            "lean-toolchain",
            format!(
                "性質 {pid} の query_ref と同じディレクトリに、{TOOLCHAIN_PREFIX}<X>.<Y>.<Z> の 1 行だけの {TOOLCHAIN_FILE} が無い"
            ),
        );
    }
    let source = source?;
    let own_imports = imports_only_bundled(source);
    // Init を読まない prelude のファイルは、標準の公理と同じ完全名の公理を足せる
    let has_prelude = after_word(source, "prelude").next().is_some();
    if !own_imports || has_prelude {
        bad(
            "reference",
            "lean-import",
            format!("性質 {pid} の本文に Init・Std の外の import か、prelude の語がある"),
        );
    }
    let skips_kernel = source.contains("skipKernelTC");
    if skips_kernel {
        bad(
            "other",
            "lean-kernel",
            format!("性質 {pid} の本文に、kernel の検査を省く skipKernelTC がある"),
        );
    }
    (own_imports && !has_prelude && !skips_kernel).then_some(Target {
        theorem: theorem?,
        source,
        version: version?,
    })
}
