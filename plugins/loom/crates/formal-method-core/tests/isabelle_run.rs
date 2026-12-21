//! #432: Isabelle の実行 adapter を `run-checks` に通す。偽の isabelle で、隔離・結果の突き合わせ・理由の区別・
//! 記録の再利用を決定的に確かめ、実物の Isabelle があれば同じ経路を実物でも流す。
//! 実物の無い環境では実物のテストを飛ばす。`LOOM_REQUIRE_ISABELLE=1`（CI）では、無ければ失敗にする。
#![cfg(unix)]
mod common;

use common::{MANIFEST_DIR, assert_conforms, run_env};
use formal_method_core::adapter_isabelle::{Admitted, IsabelleAdapter, ProofResult, stage};
use formal_method_core::process::run_process;
use formal_method_core::solver::{ExecutionSpec, ToolJob};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DIR: &str = "out/models/m1";
const STATEMENT: &str = r#""n \<in> reach \<Longrightarrow> even n""#;

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm-isa-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(dir.join(DIR)).unwrap();
    dir.canonicalize().unwrap()
}

fn fixture(name: &str) -> String {
    fs::read_to_string(
        Path::new(MANIFEST_DIR)
            .join("tests/fixtures/isabelle")
            .join(name),
    )
    .unwrap()
}

/// 計画とモデルの契約を持つ 1 検査の state_dir。既定は #431 の例（帰納的に定義した集合）。
struct Case {
    session: String,
    main: String,
    theorem: String,
    statement: String,
    files: BTreeMap<String, String>,
    limit: u64,
}

impl Case {
    fn reach() -> Self {
        Self {
            session: "Loom_Reach".into(),
            main: "Loom_Reach".into(),
            theorem: "reach_even".into(),
            statement: STATEMENT.into(),
            files: ["ROOT", "Loom_Reach_Def.thy", "Loom_Reach.thy"]
                .map(|n| (n.to_string(), fixture(n)))
                .into(),
            limit: 300,
        }
    }

    /// 主の theory の証明を差し替える。
    fn proof(mut self, proof: &str) -> Self {
        self.edit("by (induct rule: reach.induct) auto", proof);
        self
    }

    fn edit(&mut self, from: &str, to: &str) {
        let text = self.files.get_mut("Loom_Reach.thy").unwrap();
        assert!(text.contains(from), "{from} が fixture に無い");
        *text = text.replace(from, to);
    }

    fn write(&self, dir: &Path) {
        for (name, text) in &self.files {
            fs::write(dir.join(DIR).join(name), text).unwrap();
        }
        let refs: Vec<String> = self.files.keys().map(|n| format!("{DIR}/{n}")).collect();
        let files: Vec<Value> = self
            .files
            .iter()
            .map(|(n, t)| json!({ "ref": format!("{DIR}/{n}"), "digest": sha256_bytes(t.as_bytes()) }))
            .collect();
        let meta = |kind: &str| {
            json!({ "schema_version": "1", "contract_kind": kind, "run_id": "run-432",
                    "input_digests": [], "created_at": "2026-12-22T00:00:00Z" })
        };
        let model = json!({
            "meta": meta("model"),
            "payload": { "model_id": "m1", "formalism": "isabelle-hol", "states": [], "events": [],
                "transitions": [], "queries": [],
                "properties": [{ "id": "mp1", "query_ref": format!("{DIR}/{}.thy", self.main),
                    "isabelle": { "session": self.session, "theorem": self.theorem,
                                  "statement": self.statement, "files": files } }] }
        });
        let plan = json!({
            "meta": meta("plan"),
            "payload": {
                "selection": [{ "property_id": "p1",
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "isabelle" }],
                    "chosen": { "tool": "isabelle", "formalism": "isabelle-hol", "guarantee": "無界の証明",
                                "reason_code": "inductive-isabelle", "reason": "帰納的な集合" } }],
                "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                    "adapter": "isabelle", "input_refs": refs, "expected": "unsat",
                    "tool_time_limit_seconds": self.limit, "depends_on": [] }],
                "sanity": [], "mutations": [] }
        });
        for (rel, doc) in [("out/models/m1.json", model), ("out/plan.json", plan)] {
            fs::write(dir.join(rel), serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
        }
    }
}

struct Ran {
    out: Value,
    payload: Value,
}

impl Ran {
    fn verdict(&self) -> &str {
        self.payload["verdict"].as_str().unwrap()
    }

    fn result(&self) -> &str {
        self.payload["proof"]["result"].as_str().unwrap_or("-")
    }

    fn pair(&self) -> (&str, &str) {
        (self.verdict(), self.result())
    }
}

/// `isabelle` のある `bin` を PATH の先頭に置いて `run-checks` を流す。
/// 呼ばれたら跡を残す偽の z3 を PATH に置き、別の検証器へ流れないことを毎回確かめる。
/// `ISABELLE_LEAK` は、偽の isabelle が渡っていないことを確かめる変数。
fn run_output(dir: &Path, path: &str) -> Value {
    let trap = dir.join("trap");
    let called = dir.join("z3-called");
    fs::create_dir_all(&trap).unwrap();
    script(
        &trap.join("z3"),
        &format!("echo x > '{}'", called.display()),
    );
    let path = format!("{}:{path}", trap.display());
    let req = json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-22T00:00:01Z" });
    let env = [("PATH", path.as_str()), ("ISABELLE_LEAK", "1")];
    let o = run_env(&["run-checks"], &req.to_string(), &env);
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "RunChecksOutput");
    assert!(!called.exists(), "isabelle の検査で z3 を起こした");
    let left = fs::read_dir(dir.join("work/isabelle")).map_or(0, |d| d.count());
    assert_eq!(left, 0, "作業ディレクトリが残った");
    out
}

/// `run-checks` を流し、検査の記録を読む。
fn run(dir: &Path, path: &str) -> Ran {
    let out = run_output(dir, path);
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    assert_conforms(&rec, "ContractChecks");
    assert!(rec["payload"]["counterexample"].is_null());
    Ran {
        out,
        payload: rec["payload"].clone(),
    }
}

fn script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// 偽の isabelle。`version` に答え、`build` では渡された環境と session を確かめてから `then` を実行する。
/// `$nonce`・`$target`・`$receipt` は生成された検査 theory から読む。`receipt <status>` が結果を書く。
fn fake(dir: &Path, then: &str) -> String {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    script(
        &bin.join("isabelle"),
        &format!(
            r#"[ "$1" = version ] && {{ echo Isabelle2026; exit 0; }}
bad() {{ echo "*** fake: $1"; exit 9; }}
[ "$1" = build ] || bad command
echo "$*" | grep -q 'quick_and_dirty=false' || bad options
for a; do session=$a; done
work=$(dirname "$session")
[ "$HOME" = "$work/home" ] && [ "$USER_HOME" = "$HOME" ] || bad home
[ -z "$(ls -A "$HOME")" ] || bad 'home not empty'
[ -z "${{ISABELLE_LEAK:-}}" ] || bad environment
grep -q '= HOL +' "$session/ROOT" || bad ROOT
grep -q Loom_Check_Target "$session/ROOT" || bad checker
thy=$session/Loom_Check_Target.thy
nonce=$(sed -n 's/.*val nonce = "\(.*\)";/\1/p' "$thy")
target=$(sed -n 's/.*val target = "\(.*\)";/\1/p' "$thy")
receipt() {{ printf 'loom-isabelle-receipt 1\nnonce=%s\ntarget=%s\nstatus=%s\ndetail=\n' "$nonce" "$target" "$1" > "$work/receipt.txt"; }}
echo 'Running S ...'
echo x >> '{}'
{then}"#,
            dir.join("builds").display()
        ),
    );
    format!("{}:/usr/bin:/bin", bin.display())
}

fn builds(dir: &Path) -> usize {
    fs::read_to_string(dir.join("builds")).map_or(0, |s| s.lines().count())
}

#[test]
fn a_proof_needs_the_checker_result_of_this_run_and_not_just_exit_zero() {
    for (label, then, want) in [
        ("proved", "receipt proved", ("成功", "proved")),
        ("silent", "exit 0", ("実行失敗", "no_evidence")),
        (
            "old-run",
            "nonce=old; receipt proved",
            ("実行失敗", "stale_result"),
        ),
        (
            "old-input",
            "target=old; receipt proved",
            ("実行失敗", "stale_result"),
        ),
        (
            "missing",
            "receipt theorem_missing",
            ("実行失敗", "theorem_missing"),
        ),
        (
            "other",
            "receipt statement_mismatch",
            ("実行失敗", "statement_mismatch"),
        ),
        ("oracle", "receipt oracle_used", ("実行失敗", "oracle_used")),
        (
            "omitted",
            "receipt proof_omitted",
            ("実行失敗", "proof_omitted"),
        ),
        ("axiom", "receipt axiom_added", ("実行失敗", "axiom_added")),
        (
            "failed",
            "receipt proved; echo '*** Failed'; exit 1",
            ("実行失敗", "proof_failed"),
        ),
        (
            "killed",
            "receipt proved; kill -9 $$",
            ("実行失敗", "proof_failed"),
        ),
    ] {
        let dir = temp_dir(label);
        Case::reach().write(&dir);
        let r = run(&dir, &fake(&dir, then));
        assert_eq!(r.pair(), want, "{label}: {}", r.payload);
        assert_eq!(builds(&dir), 1, "{label}: 1 回だけ流す");
        assert_eq!(r.out["ok"], json!(true), "{label}");
    }
}

#[test]
fn the_record_ties_the_theorem_inputs_and_log_together() {
    let dir = temp_dir("record");
    Case::reach().write(&dir);
    let r = run(&dir, &fake(&dir, "receipt proved"));
    let p = &r.payload["proof"];
    assert_eq!(p["session"], json!("Loom_Reach"));
    assert_eq!(p["theorem"], json!("Loom_Reach.reach_even"));
    assert_eq!(p["statement"], json!(STATEMENT.trim_matches('"')));
    assert_eq!(p["tool_version"], json!("Isabelle2026"));
    let target = p["target_digest"].as_str().unwrap();
    assert!(p["receipt"].as_str().unwrap().contains(target));
    assert_eq!(
        r.payload["evidence_paths"],
        json!(["out/checks/c1.stdout.txt"])
    );
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    // 計画と、session の全ての入力
    assert_eq!(rec["meta"]["input_digests"].as_array().unwrap().len(), 4);
}

/// Isabelle を起こす前に拒む入力。偽の isabelle は、呼ばれれば成功を返す。
fn rejected_cases() -> Vec<(&'static str, Case, &'static str)> {
    let with = |f: &dyn Fn(&mut Case)| {
        let mut c = Case::reach();
        f(&mut c);
        c
    };
    vec![
        (
            "missing",
            with(&|c| c.theorem = "absent".into()),
            "theorem_missing",
        ),
        (
            "other",
            with(&|c| c.statement = r#""n \<in> reach \<Longrightarrow> odd n""#.into()),
            "statement_mismatch",
        ),
        ("sorry", Case::reach().proof("sorry"), "proof_omitted"),
        (
            "axiom",
            with(&|c| {
                c.edit("begin", "begin\naxiomatization where cheat: \"False\"\n");
                c.edit("by (induct rule: reach.induct) auto", "using cheat by simp");
            }),
            "axiom_added",
        ),
        (
            "ml",
            with(&|c| c.edit("begin", "begin\nML ‹OS.Process.exit OS.Process.success›\n")),
            "unsupported_syntax",
        ),
        (
            "tactic",
            Case::reach().proof("by (tactic \"all_tac\")"),
            "unsupported_syntax",
        ),
        (
            "parent",
            with(&|c| {
                let root = c.files.get_mut("ROOT").unwrap();
                *root = root.replace("= HOL +", "= \"HOL-Library\" +");
            }),
            "unsupported_syntax",
        ),
        (
            "root-sessions",
            with(&|c| {
                let root = c.files.get_mut("ROOT").unwrap();
                *root = root.replace("theories", "sessions \"HOL-Library\"\n  theories");
            }),
            "unsupported_syntax",
        ),
        (
            "root-options",
            with(&|c| {
                let root = c.files.get_mut("ROOT").unwrap();
                *root = root.replace("theories", "options [quick_and_dirty]\n  theories");
            }),
            "unsupported_syntax",
        ),
        // ROOT の形の誤りは、定理の欠落と重なっても先に返る
        (
            "root-sessions-and-missing",
            with(&|c| {
                c.theorem = "absent".into();
                let root = c.files.get_mut("ROOT").unwrap();
                *root = root.replace("theories", "sessions \"HOL-Library\"\n  theories");
            }),
            "unsupported_syntax",
        ),
        (
            "no-root",
            with(&|c| {
                c.files.remove("ROOT").unwrap();
            }),
            "invalid_target",
        ),
        (
            "session-name",
            with(&|c| {
                c.session = "Loom-Reach".into();
                let root = c.files.get_mut("ROOT").unwrap();
                *root = root.replace("session Loom_Reach", "session \"Loom-Reach\"");
            }),
            "invalid_target",
        ),
    ]
}

#[test]
fn unsafe_or_mismatched_inputs_are_recorded_without_starting_isabelle() {
    for (label, case, want) in rejected_cases() {
        let dir = temp_dir(label);
        case.write(&dir);
        let r = run(&dir, &fake(&dir, "receipt proved"));
        assert_eq!(r.pair(), ("未実行", want), "{label}: {}", r.payload);
        assert!(r.payload["unavailable_reason"].is_null(), "{label}");
        assert_eq!(
            r.out["executed"][0]["not_started_reason"],
            json!("rejected")
        );
        assert_eq!(builds(&dir), 0, "{label}: Isabelle を起こした");
    }
}

fn replace(dir: &Path, rel: &str, from: &str, to: &str) {
    let text = fs::read_to_string(dir.join(rel)).unwrap();
    assert!(text.contains(from), "{from} が {rel} に無い");
    fs::write(dir.join(rel), text.replace(from, to)).unwrap();
}

#[test]
fn a_state_dir_isabelle_cannot_read_leaves_no_record() {
    let dir = temp_dir("日本語");
    Case::reach().write(&dir);
    let out = run_output(&dir, &fake(&dir, "receipt proved"));
    assert!(!dir.join("out/checks/c1.json").exists());
    let skipped = out["skipped"].as_array().unwrap();
    assert_eq!(skipped.len(), 1, "{out}");
    assert_eq!(skipped[0]["check_id"], json!("c1"));
    let reason = skipped[0]["reason"].as_str().unwrap();
    assert!(reason.contains("state_dir"), "{reason}");
    assert_eq!(out["executed"], json!([]));
    assert_eq!(builds(&dir), 0);
}

#[test]
fn a_check_that_never_started_has_a_record_without_a_proof() {
    let dir = temp_dir("dependency");
    Case::reach().write(&dir);
    let (from, to) = ("\"depends_on\": []", "\"depends_on\": [\"c0\"]");
    replace(&dir, "out/plan.json", from, to);
    let r = run(&dir, &fake(&dir, "receipt proved"));
    assert_eq!(r.verdict(), "未実行");
    assert!(r.payload["proof"].is_null());
    assert!(r.payload["unavailable_reason"].is_null());
    assert_eq!(
        r.out["executed"][0]["not_started_reason"],
        json!("dependency")
    );
    assert_eq!(builds(&dir), 0);
}

#[test]
fn an_old_proof_does_not_survive_a_changed_target() {
    type Change = fn(&Path);
    let changes: [(&str, Change, (&str, &str), usize); 9] = [
        ("same", |_| {}, ("成功", "proved"), 1),
        (
            "input",
            |d| {
                let p = d.join(DIR).join("Loom_Reach.thy");
                let t = fs::read_to_string(&p).unwrap();
                fs::write(&p, t + "\n").unwrap();
            },
            ("未実行", "stale_input"),
            1,
        ),
        (
            "removed",
            |d| fs::remove_file(d.join(DIR).join("Loom_Reach_Def.thy")).unwrap(),
            ("未実行", "stale_input"),
            1,
        ),
        // 計画も .thy も同じで、モデルの対象だけが変わる
        (
            "theorem",
            |d| {
                let p = d.join("out/models/m1.json");
                let t = fs::read_to_string(&p).unwrap();
                fs::write(&p, t.replace("\"reach_even\"", "\"absent\"")).unwrap();
            },
            ("未実行", "theorem_missing"),
            1,
        ),
        (
            "statement-spacing",
            |d| {
                let p = d.join("out/models/m1.json");
                let t = fs::read_to_string(&p).unwrap();
                fs::write(&p, t.replace("even n\\\"\"", "even n\\\" \"")).unwrap();
            },
            ("成功", "proved"),
            2,
        ),
        // 計画の model_id だけが変わり、target_id と入力は m1 のものを指したまま
        (
            "plan-model",
            |d| {
                replace(
                    d,
                    "out/plan.json",
                    "\"model_id\": \"m1\"",
                    "\"model_id\": \"m2\"",
                )
            },
            ("未実行", "invalid_target"),
            1,
        ),
        // 別のモデルが同じ id の性質を持っても、計画の model_id の対象を取る
        (
            "same-property-in-another-model",
            |d| {
                fs::copy(d.join("out/models/m1.json"), d.join("out/models/m2.json")).unwrap();
                replace(
                    d,
                    "out/models/m2.json",
                    "\"model_id\": \"m1\"",
                    "\"model_id\": \"m2\"",
                );
                replace(d, "out/models/m2.json", "\"reach_even\"", "\"absent\"");
            },
            ("成功", "proved"),
            1,
        ),
        // 同じ model_id と性質の組が 2 つあると、どちらの対象か決まらない
        (
            "duplicate-model",
            |d| {
                fs::copy(d.join("out/models/m1.json"), d.join("out/models/m2.json")).unwrap();
            },
            ("未実行", "invalid_target"),
            1,
        ),
        (
            "duplicate-property",
            |d| {
                let p = d.join("out/models/m1.json");
                let mut m: Value = serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
                let props = m["payload"]["properties"].as_array_mut().unwrap();
                props.push(props[0].clone());
                fs::write(&p, m.to_string()).unwrap();
            },
            ("未実行", "invalid_target"),
            1,
        ),
    ];
    for (label, change, want, runs) in changes {
        let dir = temp_dir(label);
        Case::reach().write(&dir);
        let path = fake(&dir, "receipt proved");
        assert_eq!(run(&dir, &path).pair(), ("成功", "proved"));
        change(&dir);
        let r = run(&dir, &path);
        assert_eq!(r.pair(), want, "{label}");
        assert_eq!(builds(&dir), runs, "{label}");
    }
}

#[test]
fn without_isabelle_the_check_is_unavailable_and_a_changed_target_loses_its_proof() {
    let dir = temp_dir("absent");
    let mut case = Case::reach();
    case.write(&dir);
    let r = run(&dir, "/usr/bin:/bin");
    assert_eq!(r.pair(), ("未実行", "-"));
    assert_eq!(
        r.payload["unavailable_reason"]["code"],
        json!("executable_not_found")
    );
    assert_eq!(
        run(&dir, &fake(&dir, "receipt proved")).pair(),
        ("成功", "proved")
    );
    assert_eq!(
        run(&dir, "/usr/bin:/bin").pair(),
        ("成功", "proved"),
        "同じ対象の証明は残す"
    );
    case.statement = r#""n \<in> reach \<Longrightarrow> odd n""#.into();
    case.write(&dir);
    assert_eq!(run(&dir, "/usr/bin:/bin").pair(), ("未実行", "-"));
}

fn alive(pid: &str) -> bool {
    Command::new("kill")
        .args(["-0", pid])
        .output()
        .unwrap()
        .status
        .success()
}

#[test]
fn a_time_limit_stops_the_prover_even_in_its_own_process_group() {
    let dir = temp_dir("limit");
    let mut case = Case::reach();
    case.limit = 1;
    case.write(&dir);
    let pid = dir.join("pid");
    // Isabelle は証明のプロセスを別のセッションで起こす
    let then = format!(
        "receipt proved\nperl -MPOSIX -e 'POSIX::setsid(); open F, \">\", \"{}\"; print F $$; close F; sleep 15' &\nwait",
        pid.display()
    );
    let started = Instant::now();
    let r = run(&dir, &fake(&dir, &then));
    assert_eq!(r.pair(), ("時間切れ", "timeout"));
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid = fs::read_to_string(&pid).unwrap();
    let until = Instant::now() + Duration::from_secs(5);
    while alive(&pid) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(!alive(&pid), "証明のプロセス {pid} が残った");
}

#[test]
fn the_proof_results_are_the_ones_in_the_schema() {
    use ProofResult::*;
    let all = [
        Proved,
        TheoremMissing,
        StatementMismatch,
        ProofOmitted,
        OracleUsed,
        AxiomAdded,
        StaleInput,
        StaleResult,
        InvalidTarget,
        UnsupportedSyntax,
        ProofFailed,
        NoEvidence,
        Timeout,
        NotFinished,
    ];
    let schema: Value =
        serde_json::from_str(&fs::read_to_string(common::SCHEMA_PATH).unwrap()).unwrap();
    assert_eq!(json!(all), schema["$defs"]["ProofResult"]["enum"]);
}

// ---- 実物の Isabelle ----

/// PATH の実物の isabelle。`LOOM_REQUIRE_ISABELLE=1` なら、無いことを失敗にする。
fn real_isabelle() -> Option<(PathBuf, String)> {
    let path = std::env::var("PATH").unwrap_or_default();
    let exe = path
        .split(':')
        .map(|d| Path::new(d).join("isabelle"))
        .find(|p| p.is_file());
    let required = std::env::var("LOOM_REQUIRE_ISABELLE").is_ok_and(|v| v == "1");
    assert!(exe.is_some() || !required, "PATH に isabelle が無い");
    if exe.is_none() {
        eprintln!("isabelle が無いので、実物のテストを飛ばす");
    }
    exe.map(|e| (e, path))
}

const TREE: &str = r#"theory Loom_Tree
  imports Main
begin

datatype 'a tree = Leaf | Node "'a tree" 'a "'a tree"

primrec mirror :: "'a tree \<Rightarrow> 'a tree" where
  "mirror Leaf = Leaf"
| "mirror (Node l x r) = Node (mirror r) x (mirror l)"

fun size_of :: "'a tree \<Rightarrow> nat" where
  "size_of Leaf = 0"
| "size_of (Node l x r) = Suc (size_of l + size_of r)"

definition same :: "'a tree \<Rightarrow> bool" where
  "same t = (mirror (mirror t) = t)"

lemma twice [simp]: "mirror (mirror t) = t"
  by (induct t) simp_all

theorem mirror_same: "same t \<and> size_of (mirror t) = size_of t"
  unfolding same_def
  apply (induct t)
  apply auto
  done

end
"#;

#[test]
fn real_isabelle_separates_every_outcome() {
    let Some((_, path)) = real_isabelle() else {
        return;
    };
    let tree = Case {
        session: "Loom_Tree".into(),
        main: "Loom_Tree".into(),
        theorem: "mirror_same".into(),
        statement: r#""same t \<and> size_of (mirror t) = size_of t""#.into(),
        files: [
            ("ROOT", "session Loom_Tree = HOL + theories Loom_Tree\n"),
            ("Loom_Tree.thy", TREE),
        ]
        .map(|(n, t)| (n.to_string(), t.to_string()))
        .into(),
        limit: 300,
    };
    let mut limited = Case::reach();
    limited.limit = 1;
    let mut cases = vec![
        ("inductive_set", Case::reach(), ("成功", "proved")),
        ("datatype", tree, ("成功", "proved")),
        (
            "wrong-proof",
            Case::reach().proof("by simp"),
            ("実行失敗", "proof_failed"),
        ),
        ("time-limit", limited, ("時間切れ", "timeout")),
    ];
    for (label, case, want) in rejected_cases() {
        cases.push((label, case, ("未実行", want)));
    }
    println!("| 例 | 判定 | 理由 | 秒 |\n|---|---|---|---|");
    let mut wrong = Vec::new();
    for (label, case, want) in cases {
        let dir = temp_dir(label);
        case.write(&dir);
        let started = Instant::now();
        let r = run(&dir, &path);
        let secs = started.elapsed().as_secs_f32();
        println!("| {label} | {} | {} | {secs:.1} |", r.verdict(), r.result());
        if r.pair() != want {
            let log = fs::read_to_string(dir.join("out/checks/c1.stdout.txt")).unwrap_or_default();
            wrong.push(format!("{label}: 期待 {want:?}\n{}\n{log}", r.payload));
        }
        if label == "inductive_set" {
            fs::write(dir.join(DIR).join("Loom_Reach.thy"), "changed").unwrap();
            let r = run(&dir, &path);
            println!(
                "| 証明後の入力の変更 | {} | {} | - |",
                r.verdict(),
                r.result()
            );
            assert_eq!(r.pair(), ("未実行", "stale_input"));
        }
    }
    let dir = temp_dir("absent-real");
    Case::reach().write(&dir);
    let r = run(&dir, "/usr/bin:/bin");
    let code = r.payload["unavailable_reason"]["code"].as_str();
    println!("| 未導入 | {} | {} | - |", r.verdict(), code.unwrap_or("-"));
    assert_eq!(code, Some("executable_not_found"));
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 入力の文法を通さずに検査 theory だけへ渡し、文法が見逃しても成功にならないことを実物で確かめる。
#[test]
fn real_checker_theory_rejects_what_the_grammar_would_have_stopped() {
    let Some((exe, _)) = real_isabelle() else {
        return;
    };
    let cases = [
        (
            "true",
            r#"theorem goal: "1 + 1 = (2::nat)" by simp"#,
            ProofResult::Proved,
        ),
        (
            "missing",
            r#"theorem other: "1 + 1 = (2::nat)" by simp"#,
            ProofResult::TheoremMissing,
        ),
        (
            "other",
            r#"theorem goal: "1 + 1 = (2::int)" by simp"#,
            ProofResult::StatementMismatch,
        ),
        (
            "oracle",
            r#"theorem goal: "1 + 1 = (2::nat)" by eval"#,
            ProofResult::OracleUsed,
        ),
        (
            "axiom",
            r#"axiomatization where cheat: "False" theorem goal: "1 + 1 = (2::nat)" using cheat by simp"#,
            ProofResult::AxiomAdded,
        ),
        (
            "sorry",
            r#"theorem goal: "1 + 1 = (2::nat)" sorry"#,
            ProofResult::ProofOmitted,
        ),
    ];
    let mut wrong = Vec::new();
    println!("| 検査 theory へ直接渡した例 | 理由 | 詳細 |\n|---|---|---|");
    for (label, body, want) in cases {
        let dir = temp_dir(label);
        let admitted = Admitted {
            session: "Loom_Bypass".into(),
            theory: "Bypass".into(),
            theorem: "goal".into(),
            statement: "1 + 1 = (2::nat)".into(),
            theories: BTreeMap::from([(
                "Bypass".to_string(),
                format!("theory Bypass imports Main begin\n{body}\nend\n"),
            )]),
            target_digest: sha256_bytes(body.as_bytes()),
        };
        let job = stage(&dir.join("work"), admitted, "real").unwrap();
        let spec = ExecutionSpec {
            execution_id: label.into(),
            kind: "property".into(),
            query: String::new(),
            with_model: false,
            expected: "unsat".into(),
            tool_time_limit_seconds: 300,
            deadline: None,
            job: Some(ToolJob::Isabelle(job)),
        };
        let abort = Arc::new(AtomicBool::new(false));
        let out = run_process(&exe, &spec, &IsabelleAdapter, &abort);
        let proof = out.proof.unwrap();
        println!("| {label} | {:?} | {} |", proof.result, proof.detail);
        if proof.result != want {
            let log = String::from_utf8_lossy(&out.stdout).into_owned();
            wrong.push(format!("{label}: 期待 {want:?}、実際 {proof:?}\n{log}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
