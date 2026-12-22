//! #435: 完了の安全性と条件付き停止性の Isabelle 証明を、実物の `fm run-checks` で再現する。
//! fixture は実行時に読む。実物の Isabelle が無ければ飛ばし、`LOOM_REQUIRE_ISABELLE=1` では失敗にする。
#![cfg(unix)]
mod common;

use common::isabelle::real_isabelle;
use common::{MANIFEST_DIR, assert_conforms, run_env};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const DIR: &str = "out/models/m1";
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

fn write_case(dir: &Path, files: &[(String, String)], stmt: &str) {
    fs::create_dir_all(dir.join(DIR)).unwrap();
    for (n, t) in files {
        fs::write(dir.join(DIR).join(n), t).unwrap();
    }
    let refs: Vec<String> = files.iter().map(|(n, _)| format!("{DIR}/{n}")).collect();
    let digests: Vec<Value> = files
        .iter()
        .map(|(n, t)| json!({ "ref": format!("{DIR}/{n}"), "digest": sha256_bytes(t.as_bytes()) }))
        .collect();
    let meta = |kind: &str| {
        json!({ "schema_version": "1", "contract_kind": kind, "run_id": "run-435",
                "input_digests": [], "created_at": "2026-12-23T00:00:00Z" })
    };
    let model = json!({ "meta": meta("model"), "payload": { "model_id": "m1", "formalism": "isabelle-hol",
        "states": [], "events": [], "transitions": [], "queries": [],
        "properties": [{ "id": "mp1", "query_ref": format!("{DIR}/{NAME}.thy"),
            "isabelle": { "session": NAME, "theorem": THEOREM, "statement": stmt, "files": digests } }] } });
    let plan = json!({ "meta": meta("plan"), "payload": {
        "selection": [{ "property_id": "p1",
            "candidates": [{ "role": "検証器", "name": "isabelle" }],
            "chosen": { "tool": "isabelle", "formalism": "isabelle-hol", "guarantee": "無界の証明",
                        "reason_code": "inductive-isabelle", "reason": "完了の安全性と条件付き停止性" } }],
        "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
            "adapter": "isabelle", "input_refs": refs, "expected": "unsat",
            "tool_time_limit_seconds": 600, "depends_on": [] }],
        "sanity": [], "mutations": [] } });
    for (rel, doc) in [("out/models/m1.json", model), ("out/plan.json", plan)] {
        fs::write(dir.join(rel), serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
    }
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
    let files: Vec<(String, String)> = FILES
        .iter()
        .map(|n| (n.to_string(), read_fixture(n)))
        .collect();
    let stmt = fixed_statement();
    assert_eq!(statement(&files[1].1), stmt, "theory の命題が固定値と違う");
    let dir = fresh_dir();
    write_case(&dir, &files, &stmt);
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
