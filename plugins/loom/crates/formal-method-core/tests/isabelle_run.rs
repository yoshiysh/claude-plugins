//! #432: Isabelle の実行 adapter を `run-checks` に通す。偽の実行環境と偽の isabelle で、隔離・結果の突き合わせ・理由の区別・
//! 記録の再利用を決定的に確かめ、用意済みの image があれば同じ経路を実物でも流す（`real_`）。
//! image の無い環境では実物のテストを飛ばす。`LOOM_REQUIRE_CONTAINER=1`（CI）では、無ければ失敗にする。
//! 起動ごとの終わり方の分類・停止・記録の有効性は `container_run.rs`。
#![cfg(unix)]
mod common;

use common::container::{Envs, absent, run_with};
use common::isabelle::{Case, DIR, RealImage, STATEMENT, builds, fake, real_isabelle, script};
use common::{assert_conforms, temp_path};
use formal_method_core::adapter_isabelle::{Admitted, ProofResult, stage};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = temp_path(prefix);
    fs::create_dir_all(dir.join(DIR)).unwrap();
    dir.canonicalize().unwrap()
}

impl Case {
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

/// `run-checks` を流す。呼ばれたら跡を残す偽の z3 とローカルの isabelle を PATH の先頭に置き、
/// 別の検証器やローカルの道具へ流れないことを毎回確かめる。
/// `ISABELLE_LEAK` は、client にも偽の isabelle にも渡っていないことを確かめる変数。
fn run_output(dir: &Path, envs: &Envs) -> Value {
    let trap = dir.join("trap");
    let called = dir.join("trap-called");
    fs::create_dir_all(&trap).unwrap();
    for tool in ["z3", "isabelle"] {
        let body = format!("echo {tool} >> '{}'\necho Isabelle2026", called.display());
        script(&trap.join(tool), &body);
    }
    let mut envs = envs.clone();
    for (_, path) in envs.iter_mut().filter(|(k, _)| *k == "PATH") {
        *path = format!("{}:{path}", trap.display());
    }
    envs.push(("ISABELLE_LEAK", "1".into()));
    let req = json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-22T00:00:01Z" });
    let o = run_with(&["run-checks"], &req.to_string(), &envs);
    assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
    let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
    assert_conforms(&out, "RunChecksOutput");
    assert!(!called.exists(), "ローカルの検証器を起こした");
    let left = fs::read_dir(dir.join("work/isabelle")).map_or(0, |d| d.count());
    assert_eq!(left, 0, "作業ディレクトリが残った");
    out
}

/// `run-checks` を流し、検査の記録を読む。
fn run(dir: &Path, envs: &Envs) -> Ran {
    let out = run_output(dir, envs);
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    assert_conforms(&rec, "ContractChecks");
    assert!(rec["payload"]["counterexample"].is_null());
    Ran {
        out,
        payload: rec["payload"].clone(),
    }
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
        // `quick_and_dirty=false` の build が `sorry` を拒むときの誤り（実物の文は real_ のテストが確かめる）
        (
            "sorry-refused",
            "echo '*** Cheating requires interactive or quick_and_dirty mode!'; exit 1",
            ("実行失敗", "proof_omitted"),
        ),
        (
            "killed",
            "receipt proved; kill -9 $$",
            ("実行失敗", "proof_failed"),
        ),
    ] {
        let dir = temp_dir(label);
        Case::reach().write(&dir);
        let rt = fake(&dir, then);
        let r = run(&dir, &rt.envs());
        assert_eq!(r.pair(), want, "{label}: {}", r.payload);
        rt.assert_settled(label);
        assert_eq!(builds(&dir), 1, "{label}: 1 回だけ流す");
        assert_eq!(r.out["ok"], json!(true), "{label}");
    }
}

#[test]
fn the_record_ties_the_theorem_inputs_and_log_together() {
    let dir = temp_dir("record");
    Case::reach().write(&dir);
    let r = run(&dir, &fake(&dir, "receipt proved").envs());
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
    // 計画、モデルの契約、session の全ての入力
    assert_eq!(rec["meta"]["input_digests"].as_array().unwrap().len(), 5);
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
        let r = run(&dir, &fake(&dir, "receipt proved").envs());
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
    let out = run_output(&dir, &fake(&dir, "receipt proved").envs());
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
    let r = run(&dir, &fake(&dir, "receipt proved").envs());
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
        let rt = fake(&dir, "receipt proved");
        assert_eq!(run(&dir, &rt.envs()).pair(), ("成功", "proved"));
        change(&dir);
        let r = run(&dir, &rt.envs());
        assert_eq!(r.pair(), want, "{label}");
        assert_eq!(builds(&dir), runs, "{label}");
    }
}

#[test]
fn without_isabelle_the_check_is_unavailable_and_a_changed_target_loses_its_proof() {
    let dir = temp_dir("absent");
    let mut case = Case::reach();
    case.write(&dir);
    let r = run(&dir, &absent(&dir));
    assert_eq!(r.pair(), ("未実行", "-"));
    assert_eq!(
        r.payload["unavailable_reason"]["code"],
        json!("executable_not_found")
    );
    assert_eq!(
        run(&dir, &fake(&dir, "receipt proved").envs()).pair(),
        ("成功", "proved")
    );
    assert_eq!(
        run(&dir, &absent(&dir)).pair(),
        ("成功", "proved"),
        "同じ対象の証明は残す"
    );
    case.statement = r#""n \<in> reach \<Longrightarrow> odd n""#.into();
    case.write(&dir);
    assert_eq!(run(&dir, &absent(&dir)).pair(), ("未実行", "-"));
}

/// 入力を拒んだ `未実行` の記録は再利用しない。検証器が無くなれば、その理由の記録に替わる。
#[test]
fn a_refused_record_is_not_reused_when_isabelle_is_gone() {
    let dir = temp_dir("refused-then-absent");
    let mut case = Case::reach();
    case.theorem = "absent".into();
    case.write(&dir);
    let refused = run(&dir, &fake(&dir, "receipt proved").envs());
    assert_eq!(refused.pair(), ("未実行", "theorem_missing"));
    let out = run_output(&dir, &absent(&dir));
    assert_eq!(out["reused"], json!([]), "{out}");
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    assert_eq!(
        rec["payload"]["unavailable_reason"]["code"],
        json!("executable_not_found"),
        "{rec}"
    );
}

/// 対象外の `未実行` は、証明の記録（proof）が無くても、入力を拒んだものでも、今の入力の記録なら残す。
#[test]
fn a_narrowed_run_keeps_the_not_run_record_of_an_isabelle_check() {
    let mut refused = Case::reach();
    refused.theorem = "absent".into();
    for (label, case, want) in [
        ("unavailable", Case::reach(), ("未実行", "-")),
        ("refused", refused, ("未実行", "theorem_missing")),
    ] {
        let dir = temp_dir(&format!("narrow-{label}"));
        case.write(&dir);
        let envs = match label {
            "refused" => fake(&dir, "receipt proved").envs(),
            _ => absent(&dir),
        };
        assert_eq!(run(&dir, &envs).pair(), want, "{label}");
        let rec = dir.join("out/checks/c1.json");
        let before = fs::read(&rec).unwrap();
        let req = json!({ "state_dir": dir, "adapter": "z3" });
        let o = run_with(&["run-checks"], &req.to_string(), &absent(&dir));
        assert_eq!(o.code, Some(0), "{label}: {}", o.stderr);
        assert_eq!(fs::read(&rec).unwrap(), before, "{label}");
    }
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
    let rt = fake(&dir, &then);
    let r = run(&dir, &rt.envs());
    assert_eq!(r.pair(), ("時間切れ", "timeout"));
    rt.assert_settled("limit");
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
        VacuousPremise,
        NoEvidence,
        Timeout,
        NotFinished,
    ];
    let schema: Value =
        serde_json::from_str(&fs::read_to_string(common::SCHEMA_PATH).unwrap()).unwrap();
    assert_eq!(json!(all), schema["$defs"]["ProofResult"]["enum"]);
}

// ---- 実物の image ----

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
    let Some(real) = real_isabelle() else {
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
        let r = run(&dir, &real.envs);
        let secs = started.elapsed().as_secs_f32();
        println!("| {label} | {} | {} | {secs:.1} |", r.verdict(), r.result());
        if r.pair() != want {
            let log = fs::read_to_string(dir.join("out/checks/c1.stdout.txt")).unwrap_or_default();
            wrong.push(format!("{label}: 期待 {want:?}\n{}\n{log}", r.payload));
        }
        if label == "inductive_set" {
            fs::write(dir.join(DIR).join("Loom_Reach.thy"), "changed").unwrap();
            let r = run(&dir, &real.envs);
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
    let r = run(&dir, &absent(&dir));
    let code = r.payload["unavailable_reason"]["code"].as_str();
    println!("| 未導入 | {} | {} | - |", r.verdict(), code.unwrap_or("-"));
    assert_eq!(code, Some("executable_not_found"));
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 取り決めの形で起動した、実物のコンテナの 1 回分。
struct Launched {
    exit: Option<i32>,
    stdout: String,
    stderr: String,
    finished: BTreeMap<String, String>,
}

/// 実物の image の入口を、置き場 `<dir>/result` と作業ディレクトリ `<dir>/work` で直接起動する。
fn launch(real: &RealImage, dir: &Path, memory: &str, limit: u32, tool: &[&str]) -> Launched {
    let (result, work) = (dir.join("result"), dir.join("work"));
    for d in [result.clone(), work.join("home")] {
        fs::create_dir_all(d).unwrap();
    }
    let id = |flag: &str| {
        let out = Command::new("id").arg(flag).output().unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    let name = format!(
        "loom-test-{}-{}",
        std::process::id(),
        dir.file_name().unwrap().to_str().unwrap()
    );
    let apple = real.runtime.file_name().is_some_and(|n| n == "container");
    let home = work.join("home").display().to_string();
    let mut cmd = Command::new(&real.runtime);
    cmd.args(["run", "--rm", "-i", "--name", &name]).args([
        "--network",
        "none",
        "--memory",
        memory,
    ]);
    if apple {
        cmd.args(["--progress", "none"]);
    } else {
        cmd.args(["--memory-swap", memory, "--pull", "never"]);
    }
    for d in [&result, &work] {
        cmd.arg("--volume").arg(format!("{0}:{0}", d.display()));
    }
    cmd.args(["--env", &format!("HOME={home}")])
        .args(["--env", &format!("USER_HOME={home}")])
        .args(["--user", &format!("{}:{}", id("-u"), id("-g"))]);
    // 入口だけを確かめる起動は、道具を sh に替える
    if tool[0] == "-c" {
        cmd.args(["--env", "LOOM_TOOL=/bin/sh"]);
    }
    cmd.args([&real.image, &limit.to_string()])
        .arg(&result)
        .args(tool);
    let out = cmd.stdin(Stdio::null()).output().unwrap();
    let read = |name: &str| fs::read_to_string(result.join(name)).unwrap_or_default();
    assert!(read("started").starts_with("at_ms="), "{out:?}");
    Launched {
        exit: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: read("stderr"),
        finished: read("finished")
            .lines()
            .map(|l| l.split_once('=').unwrap())
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    }
}

/// 上限のメモリ（4608 MiB）。Isabelle の build の最大は 2.2 GB。
const MEMORY: &str = "4831838208b";

/// 入力の文法を通さずに検査 theory だけへ渡し、文法が見逃しても成功にならないことを実物で確かめる。
#[test]
fn real_checker_theory_rejects_what_the_grammar_would_have_stopped() {
    let Some(real) = real_isabelle() else {
        return;
    };
    let cases = [
        (
            "true",
            r#"theorem goal: "1 + 1 = (2::nat)" by simp"#,
            "status=proved",
        ),
        (
            "missing",
            r#"theorem other: "1 + 1 = (2::nat)" by simp"#,
            "status=theorem_missing",
        ),
        (
            "other",
            r#"theorem goal: "1 + 1 = (2::int)" by simp"#,
            "status=statement_mismatch",
        ),
        (
            "oracle",
            r#"theorem goal: "1 + 1 = (2::nat)" by eval"#,
            "status=oracle_used",
        ),
        (
            "axiom",
            r#"axiomatization where cheat: "False" theorem goal: "1 + 1 = (2::nat)" using cheat by simp"#,
            "status=axiom_added",
        ),
        // build が拒むので、検査 theory まで進まない
        (
            "sorry",
            r#"theorem goal: "1 + 1 = (2::nat)" sorry"#,
            "*** Cheating requires interactive or quick_and_dirty mode!",
        ),
    ];
    let mut wrong = Vec::new();
    println!("| 検査 theory へ直接渡した例 | 終了コード | 根拠 |\n|---|---|---|");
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
        stage(&dir.join("work"), admitted, "real").unwrap();
        let session = dir.join("work/session").display().to_string();
        let args = [
            "build",
            "-o",
            "quick_and_dirty=false",
            "-o",
            "skip_proofs=false",
            "-D",
        ];
        let tool = [&args[..], &[session.as_str()]].concat();
        let out = launch(&real, &dir, MEMORY, 300, &tool);
        let receipt = fs::read_to_string(dir.join("work/receipt.txt")).unwrap_or_default();
        println!("| {label} | {:?} | {want} |", out.exit);
        let text = if label == "sorry" {
            &out.stdout
        } else {
            &receipt
        };
        let ok = out.exit == Some(0);
        if !text.lines().any(|l| l.trim_end() == want) || ok == (label == "sorry") {
            wrong.push(format!(
                "{label}: 期待 {want}、終了コード {:?}\n{receipt}\n{}\n{}",
                out.exit, out.stdout, out.stderr
            ));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 入口の契約。道具の終わり方が「終わった」記録と終了コードに出て、外のネットワークへの経路は無い。
#[test]
fn real_entry_records_how_the_tool_ended() {
    let Some(real) = real_isabelle() else {
        return;
    };
    let run = |label: &str, memory: &str, limit: u32, script: &str| {
        launch(&real, &temp_dir(label), memory, limit, &["-c", script])
    };
    let script =
        "echo out; echo err >&2; tail -n +2 /proc/net/route >&2; : > \"$HOME/../w\"; exit 7";
    let exits = run("entry-exit", MEMORY, 60, script);
    assert_eq!(exits.exit, Some(7));
    assert_eq!((&*exits.stdout, &*exits.stderr), ("out\n", "err\n"));
    let keys: Vec<&str> = exits.finished.keys().map(String::as_str).collect();
    let want = [
        "at_ms",
        "cpu_ms",
        "exit_code",
        "oom_kill",
        "peak_bytes",
        "timed_out",
    ];
    assert_eq!(keys, want);
    let value = |l: &Launched, k: &str| l.finished[k].clone();
    assert_eq!(value(&exits, "exit_code"), "7");
    assert_eq!(value(&exits, "timed_out"), "0");
    // メモリ不足を見分けられない実行環境は、対応に入れない
    assert_eq!(value(&exits, "oom_kill"), "0");

    let slow = run("entry-limit", MEMORY, 1, "sleep 120");
    assert_eq!(value(&slow, "timed_out"), "1");

    // 上限を超えた道具だけが止められ、入口は記録を残す
    let memory = run("entry-memory", "268435456b", 60, "tail /dev/zero");
    let killed: u64 = value(&memory, "oom_kill").parse().unwrap();
    assert!(killed >= 1, "{:?}", memory.finished);
    assert_eq!(value(&memory, "timed_out"), "0");
    assert_ne!(memory.exit, Some(0));
}
