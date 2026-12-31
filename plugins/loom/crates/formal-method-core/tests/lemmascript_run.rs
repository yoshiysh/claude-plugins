//! LemmaScript（TypeScript → Lean 4 実コード直接検証）を `run-checks` に通す（P3 #575）。偽のコンテナで、2 つの起動の受け渡し・判定・
//! 流す前の照合を確かめ、`LOOM_REQUIRE_CONTAINER=1` なら `fixtures/lemmascript` の全ケースを実物の image でも流す（`real_lemmascript_`）。
#![cfg(unix)]
mod common;

use common::container::{
    BROKEN, Envs, Runtime, absent, assert_container_memory, call_with, failure_of, real_image,
    version_of,
};
use common::lean::install_trap;
use common::{MANIFEST_DIR, assert_conforms, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

const QUERY: &str = "src/shipping.ts";
const PROOF: &str = "src/shipping.proof.lean";
const FEE: &str = "//@ requires total >= 0\n//@ ensures total >= 50 ==> \\result === 0\nexport function calcFee(total: number): number { return total >= 50 ? 0 : 5; }\n";
const FEE_PROOF: &str = "import LemmaScript\nprove_correct calcFee by loom_solve\n";
/// 偽の elaborate が作る olean の中身。
const OLEAN: &str = "olean of the proof";

/// 検査する 1 組の入力。
struct Input<'a> {
    source: &'a str,
    proof: &'a str,
    query: &'a str,
    entry: &'a str,
    time_limit: u64,
}

const INPUT: Input = Input {
    source: FEE,
    proof: FEE_PROOF,
    query: QUERY,
    entry: "calcFee",
    time_limit: 10,
};

impl Input<'_> {
    fn proof_ref(&self) -> String {
        format!("{}.proof.lean", self.query.trim_end_matches(".ts"))
    }

    fn property(&self) -> Value {
        let file = |path: &str, text: &str| json!({ "ref": path, "digest": sha256_bytes(text.as_bytes()) });
        json!({
            "id": "mp1",
            "inventory_property_ids": ["p1"],
            "query_ref": self.query,
            "facts": facts(),
            "code_target": {
                "language": "typescript",
                "source_files": [file(self.query, self.source)],
                "spec_files": [file(&self.proof_ref(), self.proof)],
                "entry_symbol": self.entry,
                "allowed_assumptions": []
            }
        })
    }

    fn setup(&self, name: &str) -> PathBuf {
        let dir = temp_path(name);
        for d in ["out/models", "src"] {
            fs::create_dir_all(dir.join(d)).unwrap();
        }
        fs::write(dir.join(self.query), self.source).unwrap();
        fs::write(dir.join(self.proof_ref()), self.proof).unwrap();
        self.write_model(&dir);
        common::allow_lightweight(&dir);
        write_contract(&dir, "out/plan.json", "plan", &self.plan());
        dir
    }

    fn write_model(&self, dir: &Path) {
        let model = json!({ "model_id": "m1", "formalism": "lemmascript", "states": [], "events": [],
                            "transitions": [], "queries": [], "properties": [self.property()] });
        write_contract(dir, "out/models/m1.json", "model", &model);
    }

    fn plan(&self) -> Value {
        json!({
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" },
                               { "role": "検証器", "name": "lemmascript" }],
                "chosen": {
                    "tool": "lemmascript",
                    "formalism": "lemmascript",
                    "guarantee": "無界の証明",
                    "reason_code": "code-lemmascript",
                    "reason": "TypeScript 実コード直接検証"
                },
                "facts": facts()
            }],
            "checks": [{
                "id": "c-ls",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "adapter": "lemmascript",
                "inventory_property_ids": ["p1"],
                "input_refs": [self.query, self.proof_ref()],
                "expected": "unsat",
                "assumptions": [],
                "scope": "全ての入力",
                "tool_time_limit_seconds": self.time_limit,
                "depends_on": []
            }],
            "sanity": [],
            "mutations": [],
            "review_policy": common::lightweight_policy()
        })
    }
}

fn facts() -> Value {
    json!({ "kind": "code_contract", "state_space": "unbounded", "certificate": "none",
            "smt_expressible": false, "target_language": "typescript" })
}

fn write_contract(dir: &Path, rel: &str, kind: &str, payload: &Value) {
    let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind,
        "run_id": "run-lemmascript-test", "input_digests": [],
        "created_at": "2026-12-30T00:00:00Z" }, "payload": payload });
    fs::write(dir.join(rel), doc.to_string()).unwrap();
}

fn read_record(dir: &Path) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-ls.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v["payload"].clone()
}

fn run_with(dir: &Path, envs: &Envs, extra: &Value) -> Value {
    let mut req = json!({ "state_dir": dir, "now": "2026-12-30T00:00:01Z" });
    let extra = extra.as_object().unwrap().clone();
    req.as_object_mut().unwrap().extend(extra);
    let out = call_with("run-checks", &req, envs, "RunChecksOutput");
    let left = fs::read_dir(dir.join("work/lemmascript")).map_or(0, |d| d.count());
    assert_eq!(left, 0, "作業ディレクトリが残った");
    out
}

fn run_checks(dir: &Path, envs: &Envs) -> Value {
    run_with(dir, envs, &json!({}))
}

fn runtime(dir: &Path, script: &str) -> Runtime {
    Runtime::of(&dir.join("rt"), &[("lemmascript", script)])
}

fn outcome(payload: &Value) -> (&str, &str) {
    (
        payload["verdict"].as_str().unwrap_or("無し"),
        payload["proof"]["result"].as_str().unwrap_or("無し"),
    )
}

/// 1 回目（elaborate）と 2 回目（check）の本文。`$file` は `.ts`、`$olean` は証明の olean。
fn steps(elaborate: &str, check: &str) -> String {
    format!(
        "file=\"$2\"; olean=\"${{2%.ts}}.proof.olean\"\n\
         case \"$1\" in\n--elaborate)\n{elaborate}\n;;\n--check)\n{check}\n;;\nesac"
    )
}

fn reply(out: &Value, exit: i32) -> String {
    format!("cat <<'OUT'\n{out}\nOUT\nexit {exit}")
}

fn elaborated() -> String {
    let ok = reply(&json!({ "result": "ok", "detail": null }), 0);
    format!("printf '{OLEAN}' >\"$olean\"\n{ok}")
}

fn checked(name: &str, axioms: &[&str]) -> Value {
    json!({ "result": "checked", "detail": null,
            "theorem": { "name": name, "statement": "0 ≤ total → …", "axioms": axioms } })
}

fn proved() -> String {
    reply(&checked("calcFee.spec", &["propext"]), 0)
}

fn refused(result: &str) -> Value {
    json!({ "result": result, "detail": "道具の説明", "theorem": null })
}

// ---- 2 つの起動 ----

/// 検査の起動が見るのは、承認した `.ts` と、証明の側が作った olean だけ。
#[test]
fn the_proof_is_built_and_checked_in_separate_containers() {
    for (label, query) in [("ts", QUERY), ("mts", "src/shipping.mts")] {
        let input = Input { query, ..INPUT };
        let dir = input.setup(&format!("ls-ok-{label}"));
        let seen = dir.join("seen");
        fs::create_dir_all(&seen).unwrap();
        let look = |step: &str| {
            format!(
                "echo \"$*\" >'{0}/{step}.args'; ls \"$(dirname \"$2\")\" >'{0}/{step}.ls'; cp \"$2\" '{0}/{step}.ts'",
                seen.display()
            )
        };
        // 証明の側は、自分の場所の .ts を書き換え、余分なファイルを残せる
        let elaborate = format!(
            "{}\ncat \"${{2%.ts}}.proof.lean\" >'{}/proof'; echo evil >\"$file\"; echo x >\"$(dirname \"$2\")/extra\"\n{}",
            look("elaborate"),
            seen.display(),
            elaborated()
        );
        let check = format!(
            "{}\ncp \"$olean\" '{}/olean'\n{}",
            look("check"),
            seen.display(),
            proved()
        );
        let rt = runtime(&dir, &steps(&elaborate, &check));
        run_checks(&dir, &rt.envs());
        let rec = read_record(&dir);
        assert_eq!(outcome(&rec), ("成功", "proved"), "{label}: {rec}");
        assert_eq!(rec["proof"]["theorem"], json!("calcFee"));
        assert_eq!(rec["proof"]["statement"], json!("0 ≤ total → …"));
        assert_eq!(
            rec["proof"]["receipt"],
            json!("theorem=calcFee.spec, axioms=[propext]")
        );
        assert_eq!(
            rec["proof"]["tool_version"],
            json!(version_of("lemmascript"))
        );
        assert_eq!(rec["counterexample"], Value::Null);
        let checks = rec["performance"]["static_checks"].to_string();
        assert!(checks.contains("検出能力は未確認"), "{label}: {rec}");
        // 使った CPU 時間は 2 つの起動の合計
        assert_eq!(
            rec["performance"]["cpu_time_ms"]["value"],
            json!(24),
            "{rec}"
        );

        let read = |name: &str| fs::read_to_string(seen.join(name)).unwrap();
        let file = query.trim_start_matches("src/");
        let stem = file.trim_end_matches(".ts");
        let first = read("elaborate.args");
        let first = first
            .trim()
            .strip_prefix("--elaborate ")
            .unwrap()
            .to_string();
        let second = read("check.args");
        let second = second.trim().strip_prefix("--check ").unwrap();
        let second = second.strip_suffix(" calcFee").unwrap();
        let place = |path: &str| Path::new(path).parent().unwrap().to_path_buf();
        assert!(first.ends_with(&format!("/{file}")), "{first}");
        assert!(second.ends_with(&format!("/{file}")), "{second}");
        assert!(
            !place(&first).starts_with(place(second)),
            "{first} {second}"
        );
        assert!(
            !place(second).starts_with(place(&first)),
            "{first} {second}"
        );
        let mut want = [file.to_string(), format!("{stem}.proof.lean")];
        want.sort();
        assert_eq!(read("elaborate.ls").lines().collect::<Vec<_>>(), want);
        let mut want = [file.to_string(), format!("{stem}.proof.olean")];
        want.sort();
        assert_eq!(read("check.ls").lines().collect::<Vec<_>>(), want);
        assert_eq!(
            (read("elaborate.ts"), read("check.ts")),
            (FEE.into(), FEE.into())
        );
        assert_eq!(
            (read("proof"), read("olean")),
            (FEE_PROOF.into(), OLEAN.into())
        );
        assert_eq!(rt.starts().len(), 2);
        rt.assert_settled(label);
    }
}

/// 証明の側は標準出力も偽造できるので、検査へ進める返答のほかは、何を書いても失敗になる。
#[test]
fn a_failed_elaboration_is_never_checked() {
    let forged = checked("calcFee.spec", &[]);
    let ok = json!({ "result": "ok", "detail": null });
    let said = |result: &str| json!({ "result": result, "detail": "道具の説明" });
    let place = |make: &str| format!("{make}\n{}", reply(&ok, 0));
    for (label, script, want) in [
        (
            "証明の失敗",
            reply(&said("proof_failed"), 1),
            "proof_failed",
        ),
        (
            "変換できない構文",
            reply(&said("unsupported_syntax"), 1),
            "unsupported_syntax",
        ),
        (
            "検査の返答の偽造",
            format!("printf x >\"$olean\"\n{}", reply(&forged, 0)),
            "no_evidence",
        ),
        (
            "ok なのに終了コード 1",
            format!("printf x >\"$olean\"\n{}", reply(&ok, 1)),
            "no_evidence",
        ),
        (
            "失敗なのに終了コード 0",
            reply(&said("proof_failed"), 0),
            "no_evidence",
        ),
        (
            "使い方の誤り",
            "echo usage >&2; exit 2".to_string(),
            "no_evidence",
        ),
        (
            "欄が欠けた出力",
            format!(
                "printf x >\"$olean\"\n{}",
                reply(&json!({ "result": "ok" }), 0)
            ),
            "no_evidence",
        ),
        (
            "出力が無い",
            "printf x >\"$olean\"".to_string(),
            "no_evidence",
        ),
        ("olean が無い", place(":"), "no_evidence"),
        (
            "olean が symlink",
            place("printf x >\"$file.x\"; ln -s \"$file.x\" \"$olean\""),
            "no_evidence",
        ),
        (
            "olean がディレクトリ",
            place("mkdir \"$olean\""),
            "no_evidence",
        ),
        ("olean が FIFO", place("mkfifo \"$olean\""), "no_evidence"),
        (
            "olean が大きすぎる",
            place("truncate -s 67108865 \"$olean\""),
            "no_evidence",
        ),
    ] {
        let dir = INPUT.setup("ls-elaborate");
        let rt = runtime(&dir, &steps(&script, &proved()));
        run_checks(&dir, &rt.envs());
        let rec = read_record(&dir);
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
        assert_eq!(rec["counterexample"], Value::Null, "{label}");
        let detail = rec["proof"]["detail"].as_str().unwrap();
        assert!(!detail.is_empty(), "{label}: {rec}");
        assert_eq!(rt.starts().len(), 1, "{label}: 検査を起動した");
        rt.assert_settled(label);
    }
}

#[test]
fn only_a_checked_target_theorem_is_a_success() {
    let mut without = checked("calcFee.spec", &[]);
    without.as_object_mut().unwrap().remove("detail");
    let mut extra = checked("calcFee.spec", &[]);
    extra["success"] = json!(true);
    let mut no_theorem = checked("calcFee.spec", &[]);
    no_theorem["theorem"] = Value::Null;
    let mut rows = vec![
        (
            "別の定理",
            reply(&checked("other.spec", &[]), 0),
            "no_evidence",
        ),
        (
            "契約でない定理",
            reply(&checked("calcFee", &[]), 0),
            "no_evidence",
        ),
        ("定理が無い", reply(&no_theorem, 0), "no_evidence"),
        (
            "公理",
            reply(&checked("calcFee.spec", &["propext", "My.ax"]), 0),
            "axiom_added",
        ),
        (
            "sorry",
            reply(&checked("calcFee.spec", &["My.ax", "sorryAx"]), 0),
            "proof_omitted",
        ),
        (
            "終了コード",
            reply(&checked("calcFee.spec", &[]), 1),
            "no_evidence",
        ),
        (
            "失敗なのに終了コード 0",
            reply(&refused("proof_failed"), 0),
            "no_evidence",
        ),
        ("欄が欠けた出力", reply(&without, 0), "no_evidence"),
        ("知らない欄", reply(&extra, 0), "no_evidence"),
        (
            "1 回目の形の返答",
            reply(&json!({ "result": "ok", "detail": null }), 0),
            "no_evidence",
        ),
        (
            "JSON の前の行",
            format!("echo lean: warning\n{}", proved()),
            "no_evidence",
        ),
        ("出力が無い", "exit 0".to_string(), "no_evidence"),
    ];
    for result in [
        "unsupported_syntax",
        "invalid_target",
        "theorem_missing",
        "statement_mismatch",
        "proof_failed",
        "no_evidence",
    ] {
        rows.push((result, reply(&refused(result), 1), result));
    }
    for (label, script, want) in rows {
        let dir = INPUT.setup("ls-check");
        let rt = runtime(&dir, &steps(&elaborated(), &script));
        run_checks(&dir, &rt.envs());
        let rec = read_record(&dir);
        assert_eq!(outcome(&rec), ("実行失敗", want), "{label}: {rec}");
        assert_eq!(rec["counterexample"], Value::Null, "{label}");
        assert_eq!(rt.starts().len(), 2, "{label}");
    }
}

#[test]
fn the_standard_axioms_are_accepted() {
    let dir = INPUT.setup("ls-axioms");
    let standard = ["propext", "Classical.choice", "Quot.sound"];
    let check = reply(&checked("calcFee.spec", &standard), 0);
    run_checks(&dir, &runtime(&dir, &steps(&elaborated(), &check)).envs());
    let rec = read_record(&dir);
    assert_eq!(outcome(&rec), ("成功", "proved"), "{rec}");
}

// ---- 起動の失敗と時間 ----

/// どちらの起動が実行環境の失敗かメモリ不足で終わっても、成功にせず、次に流し直す。
#[test]
fn a_broken_start_marks_the_check_and_it_runs_again() {
    for nth in [1, 2] {
        for (rerun, key, value) in BROKEN {
            let at = format!("{nth}・{rerun}・{key}");
            let dir = INPUT.setup("ls-broken");
            let rt = runtime(&dir, &steps(&elaborated(), &proved())).set_nth(nth, key, value);
            run_checks(&dir, &rt.envs());
            let rec = read_record(&dir);
            assert_eq!(rec["rerun"], json!(rerun), "{at}: {rec}");
            assert_ne!(rec["verdict"], json!("成功"), "{at}: {rec}");
            assert_ne!(rec["proof"]["result"], json!("proved"), "{at}: {rec}");
            let not_started = nth == 1 && key == "fail_start";
            assert_eq!(rec["end"]["started"], json!(!not_started), "{at}: {rec}");
            assert_eq!(rec["proof"].is_null(), not_started, "{at}: {rec}");
            assert_eq!(rt.starts().len(), nth, "{at}");
            if let Some(failure) = failure_of(&rec) {
                assert!(
                    key != "fail_start" || failure.contains(value),
                    "{at}: {rec}"
                );
            }
            if rerun == "memory" {
                assert_container_memory(&rec, "/performance/memory_limit_hit", &at);
            }

            run_checks(&dir, &rt.envs());
            let rec = read_record(&dir);
            assert_eq!(outcome(&rec), ("成功", "proved"), "{at}: {rec}");
            assert_eq!(rec["rerun"], Value::Null, "{at}: {rec}");
            let out = run_checks(&dir, &rt.envs());
            assert_eq!(out["reused"], json!(["c-ls"]), "{at}: {out}");
        }
    }
}

#[test]
fn a_container_left_by_either_start_is_named_in_the_record() {
    for nth in [1, 2] {
        let dir = INPUT.setup("ls-leftover");
        let slow = "sleep 60".to_string();
        let script = if nth == 1 {
            steps(&slow, &proved())
        } else {
            steps(&elaborated(), &slow)
        };
        let rt = runtime(&dir, &script).set_nth(nth, "crash", "run");
        run_checks(&dir, &rt.envs());
        let rec = read_record(&dir);
        let name = &rt.starts()[nth - 1].name;
        assert_eq!(rec["container"]["leftover"], json!(name), "{nth}: {rec}");
        assert_eq!(rec["rerun"], json!("runtime_failure"), "{nth}: {rec}");
        assert_eq!(outcome(&rec), ("実行失敗", "no_evidence"), "{nth}: {rec}");
    }
}

/// 証明を作り終えても、コンテナが残っていれば olean を差し替えられるので、検査へ進まない。
#[test]
fn a_finished_elaboration_whose_container_stays_is_not_checked() {
    let dir = INPUT.setup("ls-lingering");
    let rt = runtime(&dir, &steps(&elaborated(), &proved()))
        .set_nth(1, "linger_ms", "60000")
        .set_nth(1, "kill", "never");
    run_checks(&dir, &rt.envs());
    let rec = read_record(&dir);
    assert_eq!(rt.starts().len(), 1, "{rec}");
    assert_eq!(outcome(&rec), ("実行失敗", "no_evidence"), "{rec}");
    assert_eq!(
        rec["container"]["leftover"],
        json!(rt.starts()[0].name),
        "{rec}"
    );
    assert_eq!(rec["rerun"], json!("runtime_failure"), "{rec}");
    assert!(failure_of(&rec).is_some(), "{rec}");
}

/// 上限は 2 つの起動の合計に掛かる。
#[test]
fn both_starts_share_the_time_limit() {
    let wait = |seconds: u64, then: &str| format!("sleep {seconds}\n{then}");
    for (label, elaborate, check, starts) in [
        ("1 回目", wait(30, &elaborated()), proved(), 1),
        ("2 回目", wait(2, &elaborated()), wait(30, &proved()), 2),
    ] {
        let input = Input {
            time_limit: 4,
            ..INPUT
        };
        let dir = input.setup("ls-timeout");
        let rt = runtime(&dir, &steps(&elaborate, &check));
        let began = std::time::Instant::now();
        run_checks(&dir, &rt.envs());
        assert!(
            began.elapsed().as_secs() < 25,
            "{label}: 上限で止めていない"
        );
        let rec = read_record(&dir);
        assert_eq!(outcome(&rec), ("時間切れ", "timeout"), "{label}: {rec}");
        assert_eq!(
            rec["end"]["time_limit_hit"],
            json!("道具"),
            "{label}: {rec}"
        );
        assert_eq!(rec["rerun"], Value::Null, "{label}: {rec}");
        let limits: Vec<u64> = rt.starts().iter().map(|s| s.limit).collect();
        assert_eq!(limits.len(), starts, "{label}: {limits:?}");
        assert_eq!(limits[0], 4, "{label}: {limits:?}");
        assert!(
            limits[1..].iter().all(|l| (1..=2).contains(l)),
            "{label}: {limits:?}"
        );
        rt.assert_settled(label);
    }
}

#[test]
fn the_requester_deadline_includes_both_starts() {
    for (label, nth, key, value, starts) in [
        ("1 回目の片付けの間", 1, "linger_ms", "5000", 1),
        ("2 回目の始まる前", 2, "start_after_kill", "1", 2),
        ("2 回目の途中", 2, "start_delay_ms", "0", 2),
    ] {
        let input = Input {
            time_limit: 60,
            ..INPUT
        };
        let dir = input.setup("ls-deadline");
        let rt = runtime(&dir, &steps(&elaborated(), "sleep 60")).set_nth(nth, key, value);
        run_with(&dir, &rt.envs(), &json!({ "budget_seconds": 4 }));
        let rec = read_record(&dir);
        assert_eq!(rt.starts().len(), starts, "{label}");
        assert_eq!(outcome(&rec), ("時間切れ", "timeout"), "{label}: {rec}");
        assert_eq!(
            rec["end"]["time_limit_hit"],
            json!("依頼元"),
            "{label}: {rec}"
        );
        assert_eq!(rec["rerun"], Value::Null, "{label}: {rec}");
        assert_eq!(failure_of(&rec), None, "{label}");
        rt.assert_settled(label);
    }
}

#[test]
fn lemmascript_without_image_records_not_run_and_never_runs_local_lsc() {
    let dir = INPUT.setup("ls-no-image");
    let bin = dir.join("local-bin");
    let trap = dir.join("local-lsc-called");
    fs::create_dir_all(&bin).unwrap();
    install_trap(&bin.join("lsc"), &trap);

    let mut envs = absent(&dir);
    envs.push(("PATH", bin.to_string_lossy().into_owned()));
    let out = run_checks(&dir, &envs);
    assert_eq!(out["ok"], json!(false));
    let rec = read_record(&dir);
    assert_eq!(rec["verdict"], json!("未実行"));
    assert!(rec["unavailable_reason"].is_object());
    assert!(!trap.exists(), "ローカルの lsc を起動してはならない");
}

// ---- 入力の照合 ----

/// 証明の本文だけが変わっても、前の成功を使わずに流し直す。
#[test]
fn a_changed_proof_is_checked_again() {
    let dir = INPUT.setup("ls-new-proof");
    let rt = runtime(&dir, &steps(&elaborated(), &proved()));
    run_checks(&dir, &rt.envs());
    let before = read_record(&dir);
    let input = Input {
        proof: "import LemmaScript\nprove_correct calcFee by simp\n",
        ..INPUT
    };
    fs::write(dir.join(PROOF), input.proof).unwrap();
    input.write_model(&dir);
    let out = run_checks(&dir, &rt.envs());
    assert_eq!(out["reused"], json!([]), "{out}");
    assert_eq!(rt.starts().len(), 4);
    let after = read_record(&dir);
    assert_eq!(outcome(&after), ("成功", "proved"), "{after}");
    let digest = |rec: &Value| rec["proof"]["target_digest"].clone();
    assert_ne!(digest(&before), digest(&after));
}

/// `check-model` の後で変わった入力は、LemmaScript を起こす前に拒む。
#[test]
fn lemmascript_never_runs_an_input_that_differs_from_the_contract() {
    fn refs(dir: &Path, refs: Value) {
        let mut plan = INPUT.plan();
        plan["checks"][0]["input_refs"] = refs;
        write_contract(dir, "out/plan.json", "plan", &plan);
    }
    type Change = fn(&Path);
    let rows: [(&str, &str, Change); 6] = [
        ("本文が変わった", "digest", |dir| {
            fs::write(dir.join(QUERY), format!("{FEE}// 追記\n")).unwrap();
        }),
        ("証明が変わった", "digest", |dir| {
            fs::write(dir.join(PROOF), format!("{FEE_PROOF}-- 追記\n")).unwrap();
        }),
        ("証明を渡さない", "2 つちょうど", |dir| {
            refs(dir, json!([QUERY]))
        }),
        ("同じ入力が 2 つ", "2 つちょうど", |dir| {
            refs(dir, json!([QUERY, QUERY]))
        }),
        ("余分な入力", "2 つちょうど", |dir| {
            refs(dir, json!([QUERY, PROOF, "out/plan.json"]))
        }),
        ("文字列でない要素", "2 つちょうど", |dir| {
            refs(dir, json!([QUERY, PROOF, 1]))
        }),
    ];
    for (label, reason, change) in rows {
        let dir = INPUT.setup("ls-changed");
        change(&dir);
        let rt = runtime(&dir, &steps(&elaborated(), &proved()));
        let out = run_checks(&dir, &rt.envs());
        let skipped = out["skipped"][0]["reason"].as_str().unwrap_or_default();
        assert!(skipped.contains(reason), "{label}: {out}");
        assert!(rt.starts().is_empty(), "{label}: 起動した");
        assert!(!dir.join("out/checks/c-ls.json").exists(), "{label}");
    }
}

#[test]
fn check_plan_requires_the_source_and_its_proof() {
    let found = |refs: &Value| {
        let mut plan = INPUT.plan();
        plan["checks"][0]["input_refs"] = refs.clone();
        let out = call(
            "check-plan",
            &json!({ "plan": plan, "models": [{ "id": "mp1", "model_id": "m1",
                "inventory_property_ids": ["p1"], "query_ref": QUERY, "extra_refs": [PROOF] }],
                "eligible": ["p1"], "property_ids": ["p1"], "smt_files": {} }),
        );
        assert_conforms(&out, "CheckPlanOutput");
        let defects = out["defects"].as_array().unwrap().iter();
        let keys = defects.map(|d| d["key"].as_str().unwrap().to_string());
        keys.collect::<Vec<_>>()
    };
    for refs in [json!([QUERY, PROOF]), json!([PROOF, QUERY])] {
        assert_eq!(found(&refs), [""; 0], "{refs}");
    }
    for refs in [
        json!([]),
        json!([QUERY]),
        json!([QUERY, QUERY]),
        json!([QUERY, "src/other.proof.lean"]),
        json!([QUERY, PROOF, 1]),
    ] {
        let keys = found(&refs);
        assert!(
            keys.contains(&"lemmascript-input:c-ls".to_string()),
            "{refs}: {keys:?}"
        );
    }
}

fn model_defects(property: &Value, source: &str, proof: Option<&str>) -> Vec<String> {
    let query = property["query_ref"].as_str().unwrap();
    let mut files = json!({ query: source });
    if let Some(proof) = proof {
        files[format!("{}.proof.lean", query.trim_end_matches(".ts"))] = json!(proof);
    }
    let out = call(
        "check-model",
        &json!({
            "model": { "model_id": "m1", "formalism": "lemmascript", "states": [], "events": [],
                       "transitions": [], "queries": [], "properties": [property] },
            "smt_files": files
        }),
    );
    let defects = out["defects"].as_array().unwrap().iter();
    defects
        .map(|d| d["key"].as_str().unwrap().replace(":mp1", ""))
        .collect()
}

/// 本文の字句は見ない。受ける範囲は image の中の検査が決める。
#[test]
fn check_model_accepts_ordinary_typescript() {
    for (query, entry, source) in [
        (QUERY, "calcFee", FEE),
        ("src/shipping.mts", "calcFee", FEE),
        (
            QUERY,
            "mid",
            "// 中点\nexport function mid(a: number, b: number): number { return (a + b) / 2; // 注\n}\n",
        ),
        (QUERY, "calcFee", "/* `${` */ const 送料 = /a\\/b/;"),
    ] {
        let input = Input {
            source,
            query,
            entry,
            ..INPUT
        };
        let keys = model_defects(&input.property(), source, Some(FEE_PROOF));
        assert_eq!(keys, [""; 0], "{query}: {source}");
    }
}

#[test]
fn check_model_rejects_invalid_lemmascript_property() {
    let base = INPUT.property();
    let edit = |pointer: &str, value: Value| {
        let mut p = base.clone();
        *p.pointer_mut(pointer).unwrap() = value;
        p
    };
    let file = base["code_target"]["source_files"][0].clone();
    let proof = base["code_target"]["spec_files"][0].clone();
    let other = json!({ "ref": "src/other.ts", "digest": file["digest"] });
    let other_proof = json!({ "ref": "src/other.proof.lean", "digest": proof["digest"] });
    let without = |at: &str, key: &str| {
        let mut p = base.clone();
        let object = p.pointer_mut(at).unwrap().as_object_mut().unwrap();
        object.remove(key).unwrap();
        p
    };
    let renamed = |query| Input { query, ..INPUT }.property();
    let (files, specs) = ("/code_target/source_files", "/code_target/spec_files");
    for (label, p, want) in [
        (
            "拡張子",
            edit("/query_ref", json!("src/shipping.rs")),
            "lemmascript-query",
        ),
        (
            "言語",
            edit("/code_target/language", json!("rust")),
            "lemmascript-language",
        ),
        (
            "code_target が無い",
            without("", "code_target"),
            "lemmascript-code-target",
        ),
        (
            "別のファイル",
            edit(files, json!([other])),
            "lemmascript-source-files",
        ),
        (
            "余分なファイル",
            edit(files, json!([file, other])),
            "lemmascript-source-files",
        ),
        (
            "証明が無い",
            without("/code_target", "spec_files"),
            "lemmascript-spec-files",
        ),
        (
            "別の証明",
            edit(specs, json!([other_proof])),
            "lemmascript-spec-files",
        ),
        (
            "余分な証明",
            edit(specs, json!([proof, other_proof])),
            "lemmascript-spec-files",
        ),
        (
            "前提の宣言",
            edit("/code_target/allowed_assumptions", json!(["propext"])),
            "lemmascript-assumptions",
        ),
        (
            "引数に見えるファイル名",
            renamed("src/-x.ts"),
            "lemmascript-file-name",
        ),
        (
            "空白のあるファイル名",
            renamed("src/a b.ts"),
            "lemmascript-file-name",
        ),
        (
            ". で始まるファイル名",
            renamed("src/.fee.ts"),
            "lemmascript-file-name",
        ),
        (
            ".. で始まるファイル名",
            renamed("src/..fee.ts"),
            "lemmascript-file-name",
        ),
        (
            "名前の無いファイル",
            renamed("src/.ts"),
            "lemmascript-file-name",
        ),
    ] {
        let found = model_defects(&p, FEE, Some(FEE_PROOF));
        assert!(found.iter().any(|k| k == want), "{label}: {found:?}");
    }
    for entry in [
        "--elaborate",
        "a..b",
        "Fee.calc",
        "$fee",
        "送料",
        "2nd",
        "a b",
    ] {
        let p = edit("/code_target/entry_symbol", json!(entry));
        let found = model_defects(&p, FEE, Some(FEE_PROOF));
        assert_eq!(found, ["lemmascript-entry-symbol"], "{entry}");
    }
    for (label, source, proof, want) in [
        (
            "本文が違う",
            "function calcFee() {}",
            Some(FEE_PROOF),
            "lemmascript-digest",
        ),
        (
            "証明の本文が違う",
            FEE,
            Some("sorry"),
            "lemmascript-proof-digest",
        ),
        ("証明の本文が無い", FEE, None, "lemmascript-proof"),
    ] {
        assert_eq!(model_defects(&base, source, proof), [want], "{label}");
    }
}

// ---- 実物の image ----

/// `fixtures/lemmascript/<case>/case.json` の `result` は、公理の合否まで決めた最後の値。`detail` は、理由の説明に入る語（省ける）。
#[test]
fn real_lemmascript_fixtures_have_the_expected_results() {
    let Some(real) = real_image("lemmascript") else {
        return;
    };
    let root = Path::new(MANIFEST_DIR).join("tests/fixtures/lemmascript");
    let mut cases: Vec<PathBuf> = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_dir())
        .collect();
    cases.sort();
    let mut wrong = Vec::new();
    let mut proved = 0;
    println!("| 例 | 判定 | 理由 | ms |\n|---|---|---|---|");
    for case in &cases {
        let label = case.file_name().unwrap().to_str().unwrap();
        let read = |name: &str| fs::read_to_string(case.join(name)).unwrap();
        let spec: Value = serde_json::from_str(&read("case.json")).unwrap();
        let [entry, file, want] =
            ["entry", "file", "result"].map(|key| spec[key].as_str().unwrap());
        let (query, source) = (format!("src/{file}"), read(file));
        let stem = file.trim_end_matches(".ts");
        let proof = read(&format!("{stem}.proof.lean"));
        let input = Input {
            source: &source,
            proof: &proof,
            query: &query,
            entry,
            time_limit: 300,
        };
        let dir = input.setup("ls-real");
        let out = run_checks(&dir, &real.envs);
        if out["executed"] == json!([]) {
            wrong.push(format!("{label}: 流していない: {out}"));
            continue;
        }
        let rec = read_record(&dir);
        let got = outcome(&rec);
        let elapsed = &rec["performance"]["elapsed_ms"]["value"];
        println!("| {label} | {} | {} | {elapsed} |", got.0, got.1);
        let verdict = if want == "proved" {
            "成功"
        } else {
            "実行失敗"
        };
        proved += usize::from(want == "proved");
        if got != (verdict, want) {
            wrong.push(format!("{label}: {want} でない: {}", rec["proof"]));
        }
        let detail = rec["proof"]["detail"].as_str().unwrap_or_default();
        if !detail.contains(spec["detail"].as_str().unwrap_or_default()) {
            wrong.push(format!("{label}: 説明が違う: {detail}"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
    assert!(
        proved > 0 && proved < cases.len(),
        "証明できる例とできない例の両方が要る"
    );
}
