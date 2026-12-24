//! TLC を流すテストの補助。
use super::run_env;
use serde_json::{Value, json};
use std::io::Write;
use std::path::{Path, PathBuf};

/// 偽の java と jar だけを使わせる環境（手元の検証器を見つけさせない）。
pub fn fake_tlc_env<'a>(java: &'a Path, jar: &'a Path) -> [(&'static str, &'a str); 5] {
    let bin = java.parent().unwrap().to_str().unwrap();
    [
        ("PATH", bin),
        ("HOME", bin),
        ("TLA2TOOLS", jar.to_str().unwrap()),
        ("JAVA", ""),
        ("ELAN_HOME", ""),
    ]
}

/// 実物の TLC に使う java を選ぶ。候補は `java`（JAVA）、次に `path` の各ディレクトリの java。使えるかは
/// `probe-tools` に聞く（macOS の /usr/bin/java は Java 本体が無くても実在する）。`jar` が None なら TLA2TOOLS は継承。
pub fn select_java(java: &str, path: &str, jar: Option<&Path>) -> Result<PathBuf, String> {
    let jar = jar.map(|j| j.to_string_lossy().into_owned());
    let probe = |candidate: &str| -> Value {
        let mut envs = vec![("JAVA", candidate), ("PATH", path)];
        if let Some(j) = &jar {
            envs.push(("TLA2TOOLS", j));
        }
        let out = run_env(&["probe-tools"], r#"{"adapters":["tlc"]}"#, &envs);
        assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
        serde_json::from_str::<Value>(out.stdout.trim_end()).unwrap()["tools"][0].clone()
    };
    let detail = |tool: &Value| {
        tool["unavailable_reason"]["detail"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let on_path = std::env::split_paths(path)
        .filter(|d| d.is_absolute())
        .map(|d| d.join("java"))
        .filter(|p| p.is_file());
    let mut reasons = Vec::new();
    for candidate in (!java.is_empty())
        .then(|| PathBuf::from(java))
        .into_iter()
        .chain(on_path)
    {
        let tool = probe(&candidate.to_string_lossy());
        if tool["available"] == json!(true) {
            return Ok(candidate);
        }
        // jar が無いのはどの候補でも同じ
        if tool["unavailable_reason"]["code"] == json!("executable_not_found") {
            return Err(detail(&tool));
        }
        reasons.push(format!("{}: {}", candidate.display(), detail(&tool)));
    }
    if reasons.is_empty() {
        return Err(detail(&probe("")));
    }
    Err(reasons.join(" / "))
}

/// 実物の TLC。jar と、`probe-tools` が使えると言う java がある環境だけで流す（CI に TLC が無くても通す）。
fn real_tlc() -> Result<PathBuf, String> {
    let var = |name| std::env::var(name).unwrap_or_default();
    select_java(&var("JAVA"), &var("PATH"), None)
}

/// `real_tlc` の java。無ければ理由を `SKIP` として標準エラーへ出し、`None` を返す。
pub fn real_tlc_or_skip(label: &str) -> Option<PathBuf> {
    real_tlc()
        .inspect_err(|reason| {
            // 成功したテストの eprintln! は libtest が捕まえて `cargo test -q` に出ないので、直接書く
            let _ = writeln!(std::io::stderr(), "SKIP {label}: {reason}");
        })
        .ok()
}
