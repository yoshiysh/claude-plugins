//! #435: 完了の安全性と条件付き停止性の Isabelle 証明を、実物の `fm run-checks` で再現する。
//! fixture は実行時に読む。実物の Isabelle が無ければ飛ばし、`LOOM_REQUIRE_ISABELLE=1` では失敗にする。
#![cfg(unix)]
mod common;

use common::isabelle::{Case, real_isabelle};
use common::{MANIFEST_DIR, assert_conforms, run_env};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const NAME: &str = "Loom_Convergence";
const THEOREM: &str = "convergence";
const FILES: [&str; 2] = ["ROOT", "Loom_Convergence.thy"];

fn fixture_dir() -> PathBuf {
    Path::new(MANIFEST_DIR).join("tests/fixtures/isabelle-convergence")
}

/// 証明対象の命題（引用符を含む 1 行）。theory から独立に固定し、弱い命題へのすり替えを検出する。
fn fixed_statement() -> String {
    let p = fixture_dir().join("statement.txt");
    let t = fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    let line = t.trim_end_matches(['\n', '\r']);
    assert!(!line.contains('\n'), "statement.txt は 1 行: {t:?}");
    assert!(
        line.starts_with('"') && line.ends_with('"'),
        "引用符を含む命題: {line}"
    );
    line.to_string()
}

fn read_fixture(name: &str) -> String {
    let p = fixture_dir().join(name);
    fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// 自分で作った空の一時ディレクトリ。既存のものは使わず、作れなければ名前を変えて作り直す。
fn fresh_dir() -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    for i in 0..100u32 {
        let d =
            std::env::temp_dir().join(format!("fm-isa-conv-{}-{nanos}-{i}", std::process::id()));
        match fs::create_dir(&d) {
            Ok(()) => return d,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => panic!("{}: {e}", d.display()),
        }
    }
    panic!("一意の一時ディレクトリを作れない");
}

/// `theorem convergence: "..."` の 1 行から命題（引用符を含む）を取る。
fn statement(thy: &str) -> String {
    let head = format!("theorem {THEOREM}:");
    let line = thy
        .lines()
        .map(str::trim)
        .find(|l| l.starts_with(&head))
        .unwrap_or_else(|| panic!("{head} の行が無い"));
    let rest = &line[head.len()..];
    let (a, b) = (rest.find('"').unwrap(), rest.rfind('"').unwrap());
    assert!(a < b, "命題が 1 行に閉じていない: {line}");
    rest[a..=b].to_string()
}

#[test]
fn statement_is_taken_from_the_single_theorem_line() {
    let thy = "theory X imports Main begin\n  theorem convergence: \"P \\<Longrightarrow> Q\"\n  by simp\nend\n";
    assert_eq!(statement(thy), r#""P \<Longrightarrow> Q""#);
}

#[test]
fn theory_states_the_fixed_statement() {
    assert_eq!(statement(&read_fixture(FILES[1])), fixed_statement());
}

#[test]
fn real_convergence_theory_is_proved_through_run_checks() {
    let Some((_, path)) = real_isabelle() else {
        return;
    };
    let case = Case {
        session: NAME.into(),
        main: NAME.into(),
        theorem: THEOREM.into(),
        statement: fixed_statement(),
        files: FILES.map(|n| (n.to_string(), read_fixture(n))).into(),
        limit: 600,
    };
    assert_eq!(
        statement(&case.files[FILES[1]]),
        case.statement,
        "theory の命題が固定値と違う"
    );
    let dir = fresh_dir();
    case.write(&dir);
    let req = json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-23T00:00:01Z" });
    let o = run_env(
        &["run-checks"],
        &req.to_string(),
        &[("PATH", path.as_str())],
    );
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "RunChecksOutput");
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    assert_conforms(&rec, "ContractChecks");
    let p = &rec["payload"];
    println!("| {NAME} | {} | {} |", p["verdict"], p["proof"]["result"]);
    assert_eq!(p["verdict"], "成功", "record={p}");
    assert_eq!(p["proof"]["result"], "proved", "record={p}");
}
