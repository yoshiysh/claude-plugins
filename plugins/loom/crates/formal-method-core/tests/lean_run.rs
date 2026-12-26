//! #384: Lean の実行 adapter を `run-checks` に通す。記録した実物の JSON を返す偽の lean を偽のコンテナで動かし、分類・記録の再利用と
//! 集約までの通しを決定的に確かめる。`LOOM_REQUIRE_CONTAINER=1` では、同じ経路を実物の image でも流す（`real_`）。
//! ローカルの lean・elan・z3 が呼ばれないこと、lean に渡したファイルが設計どおりであることは、`Stage::call` が毎回確かめる。
//! 起動・停止・メモリの扱いは `container_run` が Isabelle で見ているので、重ねない。
#![cfg(unix)]
mod common;

use common::container::{Envs, RealImage, Runtime, fingerprint_of, real_image};
use common::lean::{
    Example, NO_AXIOMS, OLDER, Reply, Stage, VERSION, axioms, error, fixture, info, message, pin,
    tail,
};
use common::{assert_conforms, call};
use serde_json::{Value, json};
use std::fs;
use std::process::Command;

fn pair(verdict: &str, result: &str) -> (String, String) {
    (verdict.into(), result.into())
}

/// 計画の検査が使う lean の準備の結果。検査の数や版の数によらず 1 件。
fn lean_status(out: &Value) -> Value {
    let all = out["adapters"].as_array().unwrap();
    assert_eq!(all.len(), 1, "{out}");
    assert_eq!(all[0]["adapter"], json!("lean"));
    all[0].clone()
}

fn skip_reason<'a>(out: &'a Value, id: &str) -> &'a str {
    let check = format!("prop-{id}");
    let mut skipped = out["skipped"].as_array().unwrap().iter();
    let found = skipped.find(|s| s["check_id"] == json!(check));
    found.unwrap_or_else(|| panic!("{id} が skipped に無い: {out}"))["reason"]
        .as_str()
        .unwrap()
}

// ---- 偽の lean ----

/// 偽の lean が、設計どおりのファイルだけを受け、足した行の番号を渡されたファイルから求めること。
#[test]
fn the_fake_lean_answers_only_for_the_designed_file() {
    let source = "-- 1\n-- 2\ntheorem goal : 1 = 1 := rfl"; // 末尾に改行が無い
    let s = Stage::new("fake", vec![Example::new("a", source, "goal")]);
    let exe = s.dir.join("lean");
    common::isabelle::script(&exe, &s.fake_lean());
    let work = s.dir.join("work/lean/prop-a-1");
    fs::create_dir_all(&work).unwrap();
    let file = work.join("Check.lean");
    let run = |text: String| {
        let _ = fs::remove_file(s.dir.join("bad"));
        fs::write(&file, text).unwrap();
        let out = Command::new(&exe)
            .arg("--json")
            .arg(&file)
            .env_clear()
            .output()
            .unwrap();
        let bad = fs::read_to_string(s.dir.join("bad")).unwrap_or_default();
        (out, bad)
    };
    let (out, bad) = run(format!("{source}\n{}", tail("goal")));
    assert_eq!((out.status.code(), bad.as_str()), (Some(0), ""));
    let text = String::from_utf8(out.stdout).unwrap();
    let got: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(got.len(), 2);
    assert_eq!(got[0]["pos"]["line"], json!(6));
    assert_eq!(got[1]["pos"]["line"], json!(7));
    assert_eq!(got[1]["data"], json!(NO_AXIOMS));
    assert_eq!(got[1]["fileName"], json!(file));
    for wrong in [
        source.to_string(),
        format!("{source}\n{}", tail("other")),
        format!("{source}{}", tail("goal")),
        format!("-- 0\n{source}\n{}", tail("goal")),
    ] {
        let (out, bad) = run(wrong.clone());
        assert_eq!(out.status.code(), Some(9), "{wrong}");
        assert!(!bad.is_empty(), "{wrong}");
    }
}

// ---- 分類（設計の 4） ----

const STANDARD: &str = "propext, Classical.choice, Quot.sound";
const STATEMENT: &str = "goal : 1 = 1";

/// 足した 3 行目の information と、4 行目の `receipt`。
fn checked(receipt: &str) -> Reply {
    Reply::checked(STATEMENT, receipt)
}

/// `before` の message の後に、証明できたときの message を続ける。
fn after(before: Vec<String>, code: i32) -> Reply {
    let good = checked(NO_AXIOMS).out;
    Reply::new([before, good].concat(), code)
}

fn has_sorry(line: &str) -> String {
    message(line, "warning", "hasSorry", "declaration uses `sorry`")
}

/// 定理が無いときの実物の出力。足した 2〜4 行目の全てに error が出る。
fn missing_theorem() -> Vec<String> {
    let unknown = |line: &str, name: &str| {
        let kind = "lean.unknownIdentifier._namedError";
        message(line, "error", kind, &format!("Unknown {name}"))
    };
    vec![
        unknown("@2@", "identifier `_root_.goal`"),
        error(
            "@2@",
            "type of theorem `Loom_Check_Target` is not a proposition\n  ?m.1",
        ),
        unknown("@3@", "identifier `_root_.goal`"),
        unknown("@4@", "constant `_root_.Loom_Check_Target`"),
    ]
}

type Row = (&'static str, Reply, &'static str, &'static str);

fn failed_rows() -> Vec<Row> {
    let not_prop = "type of theorem `Loom_Check_Target` is not a proposition\n  Nat";
    let unsafe_used = "(kernel) invalid declaration, it uses unsafe declaration 'goal'";
    let killed = Reply {
        then: "kill -9 $$".into(),
        ..checked(NO_AXIOMS)
    };
    let with_stderr = |reply: Reply| Reply {
        err: "warning: something\n".into(),
        ..reply
    };
    let rows: Vec<(&'static str, Reply, &'static str)> = vec![
        // 読めない出力は、ほかの message が何であっても根拠にしない
        ("text", after(vec!["not json".into()], 0), "no_evidence"),
        (
            "cut-json",
            after(vec![r#"{"caption":"","da"#.into()], 0),
            "no_evidence",
        ),
        ("not-message", after(vec!["{}".into()], 0), "no_evidence"),
        ("not-object", after(vec!["1".into()], 0), "no_evidence"),
        (
            "severity",
            after(vec![message("1", "fatal", "[anonymous]", "x")], 0),
            "no_evidence",
        ),
        ("stderr", with_stderr(checked(NO_AXIOMS)), "no_evidence"),
        (
            "stderr-error",
            with_stderr(after(vec![error("1", "x")], 1)),
            "no_evidence",
        ),
        // 足した行の外の error
        (
            "body-error",
            Reply::new(
                vec![
                    error("1", "omega could not prove the goal"),
                    info("@3@", STATEMENT),
                    info("@4@", &axioms("sorryAx")),
                ],
                1,
            ),
            "proof_failed",
        ),
        (
            "body-error-exit-0",
            after(vec![error("1", "x")], 0),
            "proof_failed",
        ),
        // 閉じないコメントの error は、最終行の次の行に出る
        (
            "open-comment",
            Reply::new(vec![error("@5@", "unterminated comment")], 1),
            "proof_failed",
        ),
        (
            "body-error-and-sorry",
            after(vec![has_sorry("1"), error("1", "x")], 1),
            "proof_failed",
        ),
        (
            "body-error-and-missing",
            Reply::new([vec![error("1", "x")], missing_theorem()].concat(), 1),
            "proof_failed",
        ),
        (
            "missing",
            Reply::new(missing_theorem(), 1),
            "theorem_missing",
        ),
        (
            "missing-exit-0",
            Reply::new(missing_theorem(), 0),
            "theorem_missing",
        ),
        (
            "sorry-and-missing",
            Reply::new([vec![has_sorry("1")], missing_theorem()].concat(), 1),
            "theorem_missing",
        ),
        // 足した 2・3 行目の error
        (
            "def",
            after(vec![error("@2@", not_prop)], 1),
            "invalid_target",
        ),
        (
            "def-exit-0",
            after(vec![error("@2@", not_prop)], 0),
            "invalid_target",
        ),
        (
            "unsafe",
            Reply::new(
                vec![
                    error("@2@", unsafe_used),
                    info("@3@", "goal : False"),
                    info("@4@", &axioms("Loom_Check_Target")),
                ],
                1,
            ),
            "invalid_target",
        ),
        (
            "line-3-error",
            Reply::new(vec![error("@3@", "x"), info("@4@", NO_AXIOMS)], 1),
            "invalid_target",
        ),
        (
            "def-and-sorry",
            after(vec![has_sorry("1"), error("@2@", not_prop)], 1),
            "invalid_target",
        ),
        // 証明の省略。warn.sorry を切ると公理だけに残り、対象が使わない宣言の sorry は message だけに残る
        (
            "sorry",
            Reply::new(
                vec![
                    has_sorry("1"),
                    info("@3@", STATEMENT),
                    info("@4@", &axioms("sorryAx")),
                ],
                0,
            ),
            "proof_omitted",
        ),
        (
            "sorry-axiom-only",
            checked(&axioms("sorryAx")),
            "proof_omitted",
        ),
        (
            "sorry-elsewhere",
            after(vec![has_sorry("1")], 0),
            "proof_omitted",
        ),
        (
            "sorry-exit-1",
            after(vec![has_sorry("1")], 1),
            "proof_omitted",
        ),
        (
            "sorry-and-axiom",
            checked(&axioms("My.cheat, sorryAx")),
            "proof_omitted",
        ),
        // 終了コード
        ("exit-1", after(vec![], 1), "no_evidence"),
        ("killed", killed, "no_evidence"),
        (
            "exit-1-and-axiom",
            Reply::new(checked(&axioms("My.cheat")).out, 1),
            "no_evidence",
        ),
        // 足した 3・4 行目の information がちょうど 1 つずつでない
        ("empty", Reply::new(vec![], 0), "no_evidence"),
        (
            "exit-command",
            Reply::new(
                vec![message(
                    "1",
                    "warning",
                    "[anonymous]",
                    "using 'exit' to interrupt Lean",
                )],
                0,
            ),
            "no_evidence",
        ),
        (
            "no-statement",
            Reply::new(vec![info("@4@", NO_AXIOMS)], 0),
            "no_evidence",
        ),
        (
            "no-axioms-line",
            Reply::new(vec![info("@3@", STATEMENT)], 0),
            "no_evidence",
        ),
        (
            "two-statements",
            after(vec![info("@3@", STATEMENT)], 0),
            "no_evidence",
        ),
        (
            "two-receipts",
            after(vec![info("@4@", NO_AXIOMS)], 0),
            "no_evidence",
        ),
        ("other-text", checked("goal : 1 = 1"), "no_evidence"),
        (
            "cut-axioms",
            checked("'Loom_Check_Target' depends on axioms: [propext"),
            "no_evidence",
        ),
        // 本文が同じ文を出しても、足した行の根拠の代わりにしない
        (
            "receipt-in-body",
            Reply::new(vec![info("1", NO_AXIOMS), info("@3@", STATEMENT)], 0),
            "no_evidence",
        ),
        // `module` で始まるファイル
        (
            "module",
            checked("'_private.Goal.0.Loom_Check_Target' does not depend on any axioms"),
            "invalid_target",
        ),
        (
            "module-axiom",
            checked("'_private.Goal.0.Loom_Check_Target' depends on axioms: [My.cheat]"),
            "invalid_target",
        ),
        // 許可した 3 つの公理と、名前の全体が同じものだけを通す
        ("my-propext", checked(&axioms("My.propext")), "axiom_added"),
        (
            "quoted",
            checked(&axioms("«Classical.choice»")),
            "axiom_added",
        ),
        ("suffix", checked(&axioms("propext'")), "axiom_added"),
        (
            "native",
            checked(&axioms("goal._native.native_decide.ax_1_1")),
            "axiom_added",
        ),
        (
            "wrapped-axiom",
            checked(&axioms(
                "a_long_axiom_name_number_one,\n propext,\n Classical.choice,\n Quot.sound",
            )),
            "axiom_added",
        ),
        (
            "last-axiom",
            checked(&axioms(&format!("{STANDARD}, My.cheat"))),
            "axiom_added",
        ),
    ];
    rows.into_iter()
        .map(|(id, reply, result)| (id, reply, "実行失敗", result))
        .collect()
}

fn other_rows() -> Vec<Row> {
    let then = |then: &str| Reply {
        then: then.into(),
        ..checked(NO_AXIOMS)
    };
    let unused = "automatically included section variable(s) unused in theorem `Loom_Check_Target`";
    let linter = "linter.unusedSectionVars";
    let proved = [
        ("no-axioms", checked(NO_AXIOMS)),
        ("one-axiom", checked(&axioms("propext"))),
        ("standard", checked(&axioms(STANDARD))),
        // 公理の並びは長いと折り返される
        (
            "wrapped",
            checked(&axioms("propext,\n Classical.choice,\n Quot.sound")),
        ),
        // 根拠と関係の無い message
        (
            "noise",
            after(
                vec![
                    info("1", "1"),
                    message("1", "warning", "linter.unusedVariables", "unused"),
                    message("@2@", "warning", linter, unused),
                ],
                0,
            ),
        ),
    ];
    let mut rows: Vec<Row> = proved
        .into_iter()
        .map(|(id, reply)| (id, reply, "成功", "proved"))
        .collect();
    // 良い根拠を出した後でも、終わらなければ根拠にしない。後者は出力の上限（1 MiB）を超えて止められる
    rows.push(("timeout", then("exec sleep 30"), "時間切れ", "timeout"));
    let bulk = "head -c 1200000 /dev/zero | tr '\\0' x\nexit 0";
    rows.push(("too-long", then(bulk), "未実行", "not_finished"));
    rows
}

/// 理由ごとの、直す段。既存の `return_to` と同じ。
fn stage_of(result: &str) -> Value {
    match result {
        "proved" => Value::Null,
        "timeout" => json!("plan"),
        "no_evidence" | "not_finished" => json!("checks"),
        _ => json!("model"),
    }
}

/// 記録を `check-det` に通す。
fn check_det(s: &Stage, examples: &[Example]) -> Value {
    let checks: Vec<Value> = examples
        .iter()
        .map(|e| {
            let p = s.record(&e.id)["payload"].clone();
            json!({ "id": e.check_id(), "kind": "property", "end": p["end"], "proof": p["proof"],
                    "evidence_paths": p["evidence_paths"] })
        })
        .collect();
    let ids: Vec<&String> = examples.iter().map(|e| &e.id).collect();
    let out = call(
        "check-det",
        &json!({ "checks": checks, "inventories": [], "partitions_adopted": false, "judgments": [],
                 "models": [{ "id": "m1", "property_ids": ids }] }),
    );
    assert_conforms(&out, "CheckDetOutput");
    out
}

#[test]
fn every_output_is_classified_and_only_a_checked_proof_succeeds() {
    let rows = [failed_rows(), other_rows()].concat();
    let examples: Vec<Example> = rows
        .iter()
        .map(|(id, reply, ..)| {
            let mut e = Example::proved(id);
            e.reply = reply.clone();
            if *id == "timeout" {
                e.limit = 1;
            }
            e
        })
        .collect();
    let s = Stage::new("classify", examples);
    let out = s.run(&s.container().envs());
    assert_eq!(out["ok"], json!(true), "{out}");
    let executed = out["executed"].as_array().unwrap();
    assert_eq!(executed.len(), rows.len(), "{out}");
    let det = check_det(&s, &s.examples);
    let mut wrong = Vec::new();
    for ((id, _, verdict, result), checked) in rows.iter().zip(det["checks"].as_array().unwrap()) {
        let got = s.outcome(id);
        if got != pair(verdict, result) {
            wrong.push(format!("{id}: 期待 {verdict}・{result}、実際 {got:?}"));
            continue;
        }
        assert_eq!(s.runs(id), 1, "{id}: 1 回だけ流す");
        assert_eq!(checked["verdict"], json!(verdict), "{id}");
        assert_eq!(checked["proof_result"], json!(result), "{id}");
        let back = &checked["return_to"];
        let stage = back.get("stage").cloned().unwrap_or(Value::Null);
        assert_eq!(stage, stage_of(result), "{id}");
        let rerun = back["rerun"].as_str().unwrap_or_default();
        assert!(
            !rerun.contains("Isabelle") || rerun.contains("Lean"),
            "{id}: {rerun}"
        );
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// 足した 1 行目の error は分類の表に無い。理由は決めず、終了コードによらず成功にしないことだけを見る。
#[test]
fn an_error_on_the_first_added_line_is_not_a_success() {
    let examples = [("exit-0", 0), ("exit-1", 1)].map(|(id, code)| {
        let mut e = Example::proved(id);
        e.reply = after(vec![error("@1@", "unexpected token 'section'")], code);
        e
    });
    let s = Stage::new("first-line", examples.into());
    s.run(&s.container().envs());
    for id in ["exit-0", "exit-1"] {
        assert_eq!(s.outcome(id).0, "実行失敗", "{id}");
    }
}

#[test]
fn the_tail_is_added_on_its_own_lines() {
    // 末尾の改行の有無や、書きかけの末尾によらず、足した 4 行は独立した行になる
    let sources = [
        ("newline", "theorem goal : 1 = 1 := rfl\n"),
        ("no-newline", "theorem goal : 1 = 1 := rfl"),
        ("comment", "theorem goal : 1 = 1 := rfl\n-- 終わり"),
        (
            "namespace",
            "namespace Loom\ntheorem _root_.goal : 1 = 1 := rfl",
        ),
    ];
    let examples = sources.map(|(id, source)| Example::new(id, source, "goal"));
    let s = Stage::new("tail", examples.into());
    s.run(&s.container().envs());
    for (id, _) in sources {
        assert_eq!(s.outcome(id), pair("成功", "proved"), "{id}");
    }
}

#[test]
fn the_record_ties_the_theorem_the_statement_and_the_receipt_together() {
    let statement = "@Loom.steps_bounded : ∀ {n : Nat} {s t : Loom.Queue}, Loom.Steps n s t → n ≤ Loom.potential s";
    let receipt = axioms("propext, Quot.sound");
    let mut e = Example::new("queue", &fixture("Queue.lean"), "Loom.steps_bounded");
    e.reply = Reply::checked(statement, &receipt);
    let s = Stage::new("record", vec![e.clone()]);
    let out = s.run(&s.container().envs());
    assert_eq!(lean_status(&out)["version"], json!(VERSION));
    let rec = s.record("queue");
    let p = &rec["payload"];
    assert_eq!(p["adapter"], json!("lean"));
    let print = fingerprint_of(&json!({ "adapter": "lean", "version": VERSION }));
    assert_eq!(p["container"]["fingerprint"], json!(print));
    assert_eq!(
        p["container"]["image"],
        json!(format!("loom-lean:{}", &print[..16]))
    );
    let proof = &p["proof"];
    assert_eq!(proof["result"], json!("proved"));
    assert_eq!(proof["theorem"], json!("Loom.steps_bounded"));
    assert_eq!(proof["session"], Value::Null);
    assert_eq!(proof["tool_version"], json!(VERSION));
    // 記録する命題は Lean が読んだもの。定理の名前を含めるかは決めない
    let got = proof["statement"].as_str().unwrap();
    assert!(
        got.contains("Loom.Steps n s t → n ≤ Loom.potential s"),
        "{got}"
    );
    assert!(proof["receipt"].as_str().unwrap().contains(&receipt));
    assert!(!proof["target_digest"].as_str().unwrap().is_empty());
    assert_eq!(
        p["evidence_paths"],
        json!(["out/checks/prop-queue.stdout.txt"])
    );
    let log = fs::read_to_string(s.dir.join("out/checks/prop-queue.stdout.txt")).unwrap();
    assert!(log.contains(&receipt), "{log}");
    let mut paths: Vec<String> = rec["meta"]["input_digests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["path"].as_str().unwrap().to_string())
        .collect();
    paths.sort();
    let want = [
        "out/models/m1.json".to_string(),
        e.query_ref(),
        e.toolchain_ref(),
        "out/plan.json".to_string(),
    ];
    assert_eq!(paths, want);
}

// ---- 流す前の照合 ----

/// `check-model` の後に変わりうる入力。定理の名前・版・import・kernel のどれも、流す前に今の本文で照らす。
fn refused() -> Vec<Example> {
    let with = |id: &str, edit: &dyn Fn(&mut Example)| {
        let mut e = Example::proved(id);
        edit(&mut e);
        e
    };
    vec![
        with("import", &|e| {
            e.source = format!("import Mathlib\n{}", e.source)
        }),
        with("prelude", &|e| e.source = format!("prelude\n{}", e.source)),
        with("kernel", &|e| {
            e.source = format!("set_option debug.skipKernelTC true\n{}", e.source);
        }),
        with("theorem", &|e| e.theorem = "goal := trivial".into()),
        with("toolchain", &|e| {
            e.toolchain = "leanprover/lean4:stable\n".into()
        }),
    ]
}

#[test]
fn an_input_that_breaks_the_contract_is_skipped_without_starting_lean() {
    // 照合を通る入力でも、検査の入力が 2 つに足りないか、モデルの契約に性質が無ければ流さない
    let good = [Example::proved("one-input"), Example::proved("no-property")];
    let mut s = Stage::new("refused", [refused(), good.into()].concat());
    let mut checks: Vec<Value> = s.examples.iter().map(Example::check).collect();
    let one_input = s.examples.len() - 2;
    checks[one_input]["input_refs"] = json!([s.examples[one_input].query_ref()]);
    s.examples.pop();
    s.write_inputs();
    s.write_plan(json!([]), json!(checks));

    let rt = s.container();
    let out = s.run(&rt.envs());
    assert_eq!(out["executed"], json!([]), "{out}");
    assert!(rt.starts().is_empty(), "コンテナを起動した");
    let ids = s.examples.iter().map(|e| e.id.as_str());
    for id in ids.chain(["no-property"]) {
        assert!(!skip_reason(&out, id).is_empty(), "{id}");
        assert!(!s.has_record(id), "{id}");
    }
    // 版を 1 つも解決していないので、lean_dir の無い probe-tools と同じ結果を出す
    let probed = s.call("probe-tools", &json!({ "adapters": ["lean"] }), &rt.envs());
    assert_eq!(lean_status(&out), probed["tools"][0]);
    assert_eq!(lean_status(&out)["version"], json!(VERSION));
    assert_eq!(out["ok"], json!(true));
}

// ---- 検証器の発見 ----

fn pinned(id: &str, version: &str) -> Example {
    let mut e = Example::proved(id);
    e.toolchain = pin(version);
    e
}

fn reason<'a>(rec: &'a Value, field: &str) -> &'a str {
    let reason = &rec["payload"]["unavailable_reason"][field];
    reason
        .as_str()
        .unwrap_or_else(|| panic!("理由が無い: {rec}"))
}

#[test]
fn without_a_container_runtime_every_check_is_not_run_whatever_its_contract_says() {
    let mut examples = refused();
    examples.push(Example::proved("good"));
    examples.push(pinned("unsupported", OLDER));
    examples.push(Example::proved("unreadable"));
    let s = Stage::new("nothing", examples);
    fs::remove_file(s.dir.join(s.examples.last().unwrap().query_ref())).unwrap();
    let out = s.run(&s.nothing());
    assert_eq!(out["ok"], json!(false));
    let status = lean_status(&out);
    assert_eq!(status["available"], json!(false));
    let code = &status["unavailable_reason"]["code"];
    assert_eq!(code, &json!("executable_not_found"));
    for e in s.examples.iter().filter(|e| e.id != "unreadable") {
        assert_eq!(s.outcome(&e.id), pair("未実行", "-"), "{}", e.id);
        let rec = s.record(&e.id);
        assert_eq!(reason(&rec, "code"), "executable_not_found", "{}", e.id);
    }
    // 入力を読めない検査は、検証器の有無によらず記録しない
    assert!(!skip_reason(&out, "unreadable").is_empty());
    assert!(!s.has_record("unreadable"));
}

/// 用意されていない検査の理由（コードと文）。image を作らず、コンテナも起動しない。
fn not_ready(label: &str, s: &Stage, rt: &Runtime) -> (String, String) {
    let out = s.run(&rt.envs());
    assert_eq!(out["ok"], json!(false), "{label}");
    assert_eq!(s.outcome("goal"), pair("未実行", "-"), "{label}");
    assert!(rt.starts().is_empty(), "{label}: 起動した");
    let built = rt.calls().iter().any(|c| c.starts_with("build "));
    assert!(!built, "{label}: 検査の途中で image を作った");
    let rec = s.record("goal");
    let status = lean_status(&out);
    assert_eq!(status["available"], json!(false), "{label}");
    assert_eq!(
        status["unavailable_reason"], rec["payload"]["unavailable_reason"],
        "{label}"
    );
    (
        reason(&rec, "code").into(),
        reason(&rec, "detail").to_string(),
    )
}

/// 版が正本に無いことと、image を使えないことは、直し方が違うので理由を分ける。
#[test]
fn an_unsupported_version_and_an_unusable_image_have_different_reasons() {
    let prepare = format!(r#"{{"adapter":"lean","version":"{VERSION}"}}"#);
    // 正本に無い版: 要る版、対応する版、書き換えるファイルを示し、作れない image を作らせない
    let s = Stage::new("unsupported", vec![pinned("goal", OLDER)]);
    let (code, detail) = not_ready("unsupported", &s, &s.container());
    assert_eq!(code, "version_unreadable", "{detail}");
    for want in [OLDER, VERSION, "lean-toolchain"] {
        assert!(detail.contains(want), "{want}: {detail}");
    }
    assert!(!detail.contains(r#""version":"4.35.0""#), "{detail}");

    for kind in ["docker", "container"] {
        for mode in ["missing", "down"] {
            let label = format!("{mode}-{kind}");
            let s = Stage::new(&label, vec![Example::proved("goal")]);
            let rt = s.container_as(kind).set("image", mode);
            let (code, detail) = not_ready(&label, &s, &rt);
            assert_eq!(code, "dependency_missing", "{label}: {detail}");
            for want in [prepare.as_str(), "prepare-image", kind] {
                assert!(detail.contains(want), "{label}: {want} が無い: {detail}");
            }
        }
    }
}

/// 検査ごとに自分の `lean-toolchain` の版で決める。対応しない版があっても、ほかの検査は流れる。
#[test]
fn each_check_uses_the_version_of_its_own_toolchain_file() {
    let rc = "4.37.0-rc1";
    let s = Stage::new(
        "versions",
        vec![
            pinned("a", VERSION),
            pinned("b", OLDER),
            pinned("c", VERSION),
            pinned("d", rc),
        ],
    );
    let rt = s.container();
    let out = s.run(&rt.envs());
    assert_eq!(out["ok"], json!(false), "{out}");
    for id in ["a", "c"] {
        assert_eq!(s.outcome(id), pair("成功", "proved"), "{id}");
        let proof = s.record(id)["payload"]["proof"].clone();
        assert_eq!(proof["tool_version"], json!(VERSION), "{id}");
    }
    for (id, version) in [("b", OLDER), ("d", rc)] {
        assert_eq!(s.outcome(id), pair("未実行", "-"), "{id}");
        let rec = s.record(id);
        assert_eq!(reason(&rec, "code"), "version_unreadable", "{id}");
        assert!(reason(&rec, "detail").contains(version), "{id}");
    }
    assert_eq!(rt.starts().len(), 2);
    let status = lean_status(&out);
    assert_eq!(status["available"], json!(false));
    assert_eq!(
        status["unavailable_reason"]["code"],
        json!("version_unreadable")
    );
}

// ---- 記録 ----

/// `status` の checks の `state` と `problems`。
fn checks_status(s: &Stage) -> (String, String) {
    let v = call("status", &json!({ "state_dir": s.dir }));
    let spaces = v["spaces"].as_array().unwrap();
    let checks = spaces.iter().find(|x| x["space"] == "checks").unwrap();
    (
        checks["state"].as_str().unwrap().to_string(),
        checks["problems"].to_string(),
    )
}

/// 証明した後の state_dir と、その実行環境。
fn proved_stage(label: &str) -> (Stage, Runtime) {
    let s = Stage::new(label, vec![Example::proved("goal")]);
    let rt = s.container();
    s.run(&rt.envs());
    assert_eq!(s.outcome("goal"), pair("成功", "proved"));
    let (state, problems) = checks_status(&s);
    assert_eq!(state, "fresh", "{problems}");
    (s, rt)
}

/// 指紋は埋め込んだ材料から計算できるので、実行環境や image が無くても再利用できる。
#[test]
fn the_same_input_reuses_the_proof_even_without_a_container_runtime() {
    let (s, rt) = proved_stage("same");
    let (with, without) = (rt.envs(), s.nothing());
    let rt = rt.set("image", "missing");
    for envs in [with, without] {
        let out = s.run(&envs);
        assert_eq!(out["reused"], json!(["prop-goal"]), "{out}");
        assert_eq!(s.outcome("goal"), pair("成功", "proved"));
    }
    assert_eq!(rt.starts().len(), 1);
}

fn edit_record(s: &Stage, change: impl FnOnce(&mut Value)) {
    let mut rec = s.record("goal");
    change(&mut rec["payload"]);
    let path = s.dir.join("out/checks/prop-goal.json");
    fs::write(path, rec.to_string()).unwrap();
}

/// 切り替え前のローカルの lean の成功（`container: null`）と、別の image の成功は、入力が同じでも使わない。
#[test]
fn a_success_of_a_local_lean_or_of_another_image_is_not_reused() {
    type Change = fn(&mut Value);
    let changes: [(&str, Change); 2] = [
        ("local", |p| p["container"] = Value::Null),
        ("other-image", |p| {
            p["container"]["fingerprint"] = json!("0".repeat(64))
        }),
    ];
    for (label, change) in changes {
        let (s, rt) = proved_stage(label);
        edit_record(&s, change);
        s.run(&s.nothing());
        assert_eq!(s.outcome("goal"), pair("未実行", "-"), "{label}");
        s.run(&rt.envs());
        assert_eq!(s.outcome("goal"), pair("成功", "proved"), "{label}");
        assert_eq!(s.runs("goal"), 2, "{label}");
    }
}

/// 正本に無い版には今の指紋が無い。入力の指紋が合っていても、起動した記録は使わない。
#[test]
fn a_success_of_an_unsupported_version_is_not_reused() {
    let (proved, _rt) = proved_stage("supported");
    let launched = proved.record("goal")["payload"].clone();
    for (label, container) in [
        ("local", Value::Null),
        ("container", launched["container"].clone()),
    ] {
        let s = Stage::new(label, vec![pinned("goal", OLDER)]);
        s.run(&s.nothing());
        edit_record(&s, |p| {
            *p = launched.clone();
            p["container"] = container;
            p["proof"]["tool_version"] = json!(OLDER);
        });
        assert_eq!(s.outcome("goal"), pair("成功", "proved"), "{label}: 対照");
        let rt = s.container();
        let out = s.run(&rt.envs());
        assert_eq!(out["reused"], json!([]), "{label}: {out}");
        assert_eq!(s.outcome("goal"), pair("未実行", "-"), "{label}");
        assert_eq!(reason(&s.record("goal"), "code"), "version_unreadable");
        assert!(rt.starts().is_empty(), "{label}");
    }
}

#[test]
fn an_old_proof_does_not_survive_a_changed_input() {
    type Change = fn(&mut Example);
    // 変えた入力と、変えた後の判定。`-` は照合が拒む入力
    let changes: [(&str, Change, &str, &str); 5] = [
        (
            "source",
            |e| e.source.push_str("-- 追記\n"),
            "Goal.lean",
            "成功",
        ),
        (
            "toolchain",
            |e| e.toolchain = pin(OLDER),
            "lean-toolchain",
            "未実行",
        ),
        (
            "theorem",
            |e| {
                e.source.push_str("theorem second : 2 = 2 := rfl\n");
                e.theorem = "second".into();
            },
            "m1.json",
            "成功",
        ),
        (
            "bad-source",
            |e| e.source.insert_str(0, "import Mathlib\n"),
            "Goal.lean",
            "-",
        ),
        (
            "bad-toolchain",
            |e| e.toolchain = "stable\n".into(),
            "lean-toolchain",
            "-",
        ),
    ];
    for (label, change, file, verdict) in changes {
        let (mut s, rt) = proved_stage(label);
        change(&mut s.examples[0]);
        s.write_inputs();
        let (state, problems) = checks_status(&s);
        assert_eq!(state, "stale", "{label}");
        assert!(problems.contains(file), "{label}: {problems}");
        // 実行環境が無くても、古い成功は残らない
        s.run(&s.nothing());
        assert_eq!(s.outcome("goal"), pair("未実行", "-"), "{label}");
        let out = s.run(&rt.envs());
        assert_eq!(out["reused"], json!([]), "{label}");
        if verdict == "-" {
            assert!(!skip_reason(&out, "goal").is_empty(), "{label}");
        } else {
            assert_eq!(s.outcome("goal").0, verdict, "{label}");
        }
        let runs = if verdict == "成功" { 2 } else { 1 };
        assert_eq!(s.runs("goal"), runs, "{label}");
    }
}

#[test]
fn a_success_is_deleted_when_the_changed_input_is_refused() {
    let (mut s, rt) = proved_stage("deleted");
    s.examples[0].source.insert_str(0, "import Mathlib\n");
    s.write_inputs();
    let out = s.run(&rt.envs());
    assert!(!skip_reason(&out, "goal").is_empty());
    assert!(!s.has_record("goal"), "古い成功が残った");
}

// ---- 通し ----

struct Lemma {
    id: &'static str,
    file: &'static str,
    theorem: &'static str,
    /// 事実の `kind`・`certificate` と、選定の理由コード。
    facts: (&'static str, &'static str, &'static str),
    /// v4.36.0 が返した命題と公理。
    statement: &'static str,
    receipt: String,
}

/// 任意の n での一般性、ポテンシャル関数、区間の合成。
fn lemmas() -> [Lemma; 3] {
    [
        Lemma {
            id: "general",
            file: "Total.lean",
            theorem: "Loom.total_closed",
            facts: ("parametric_generality", "none", "parametric-lean-induction"),
            statement: "Loom.total_closed : ∀ (n : Nat), 2 * Loom.total n = n * (n + 1)",
            receipt: axioms("propext, Quot.sound"),
        },
        Lemma {
            id: "potential",
            file: "Queue.lean",
            theorem: "Loom.steps_bounded",
            facts: ("quantity_bound", "potential", "certificate-lean"),
            statement: "@Loom.steps_bounded : ∀ {n : Nat} {s t : Loom.Queue}, Loom.Steps n s t → n ≤ Loom.potential s",
            receipt: axioms("propext, Quot.sound"),
        },
        Lemma {
            id: "interval",
            file: "Interval.lean",
            theorem: "Loom.bounds_compose",
            facts: ("quantity_bound", "interval_composition", "certificate-lean"),
            statement: "Loom.bounds_compose : ∀ (f : Nat → Nat) (a m n x y : Nat),\n  Loom.cost f a m ≤ x → Loom.cost f (a + m) n ≤ y → Loom.cost f a (m + n) ≤ x + y",
            receipt: NO_AXIOMS.into(),
        },
    ]
}

fn lemma_examples() -> Vec<Example> {
    let example = |l: &Lemma| {
        let mut e = Example::new(l.id, &fixture(l.file), l.theorem);
        e.reply = Reply::checked(l.statement, &l.receipt);
        e
    };
    lemmas().iter().map(example).collect()
}

/// select-method → check-model → plan-skeleton → check-plan を通し、その計画を `s` に置く。
fn plan_lemmas(s: &Stage) {
    let facts = |l: &Lemma| {
        json!({ "kind": l.facts.0, "state_space": "unbounded", "certificate": l.facts.1,
                "smt_expressible": false })
    };
    let inventory: Vec<String> = lemmas().iter().map(|l| format!("inv-{}", l.id)).collect();
    let with_id = |l: &Lemma| {
        let mut f = facts(l);
        f["id"] = json!(format!("inv-{}", l.id));
        f
    };
    let asked: Vec<Value> = lemmas().iter().map(with_id).collect();
    let selected = call("select-method", &json!({ "properties": asked }));
    let mut selection = Vec::new();
    for (l, chosen) in lemmas()
        .iter()
        .zip(selected["selections"].as_array().unwrap())
    {
        assert_eq!(chosen["adapter"], json!("lean"), "{}", l.id);
        assert_eq!(chosen["reason_code"], json!(l.facts.2), "{}", l.id);
        selection.push(json!({
            "property_id": format!("inv-{}", l.id), "facts": facts(l),
            "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "lean" }],
            "chosen": { "tool": chosen["adapter"], "formalism": chosen["formalism"],
                        "guarantee": chosen["guarantee"], "reason_code": chosen["reason_code"],
                        "reason": "全ての大きさで成り立つことを示す" } }));
    }

    let mut model = s.model();
    for (p, l) in model["properties"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .zip(&lemmas())
    {
        p["facts"] = facts(l);
    }
    let checked = call(
        "check-model",
        &json!({ "model": model, "smt_files": s.texts() }),
    );
    assert_eq!(checked["ok"], json!(true), "{checked}");

    let skeleton_property = |e: &Example| {
        json!({ "id": e.id, "inventory_property_ids": [format!("inv-{}", e.id)],
                "query_ref": e.query_ref(), "extra_refs": [e.toolchain_ref()], "sanity": [] })
    };
    let properties: Vec<Value> = s.examples.iter().map(skeleton_property).collect();
    let target = |e: &Example| {
        json!({ "target_id": e.id, "tool_time_limit_seconds": e.limit, "assumptions": [],
                "scope": "全ての場合" })
    };
    let targets: Vec<Value> = s.examples.iter().map(target).collect();
    let skeleton = call(
        "plan-skeleton",
        &json!({ "models": [{ "model_id": "m1", "formalism": "lean4", "properties": properties }],
                 "partitions": null, "excluded_property_ids": [], "targets": targets }),
    );

    let summary = |e: &Example| {
        json!({ "id": e.id, "model_id": "m1", "inventory_property_ids": [format!("inv-{}", e.id)],
                "query_ref": e.query_ref(), "extra_refs": [e.toolchain_ref()] })
    };
    let models: Vec<Value> = s.examples.iter().map(summary).collect();
    let plan = json!({ "selection": selection, "checks": skeleton["checks"], "sanity": [], "mutations": [] });
    let checked = call(
        "check-plan",
        &json!({ "plan": plan, "models": models, "eligible": inventory, "property_ids": inventory,
                 "smt_files": s.texts() }),
    );
    assert_eq!(checked["ok"], json!(true), "{checked}");
    s.write_plan(plan["selection"].clone(), plan["checks"].clone());
}

/// 記録を check-det → aggregate に通す。
fn aggregate(s: &Stage) -> (Value, Value) {
    let det = check_det(s, &s.examples);
    let facts = |e: &Example| {
        let mut checks = det["checks"].as_array().unwrap().iter();
        let check = checks.find(|c| c["id"] == json!(e.check_id())).unwrap();
        json!({ "id": format!("inv-{}", e.id), "facts": {
            "check_verdicts": [check["verdict"]], "formalizable": true, "depends_on_question": false,
            "correspondence": true, "meaning_confirmed": true, "deterministic_confirmed": true,
            "composition_applies": false, "composition_confirmed": false,
            "detection_performed": false, "detection_confirmed": false,
            "alternative_confirmed": false, "no_suitable_tool": false } })
    };
    let properties: Vec<Value> = s.examples.iter().map(facts).collect();
    common::write_inventory(&s.dir, &properties);
    let agg = call(
        "aggregate",
        &json!({ "state_dir": s.dir, "properties": properties, "confirmations_unresolved": false,
                 "uncovered_combinations": 0, "pending_questions": 0, "all_records_saved": true,
                 "detection_unconfirmed": 0, "has_counterexample": false, "has_unrunnable": false }),
    );
    (det, agg)
}

/// 3 つの補題を選定から集約まで通し、全て検証済みで終わる。
fn assert_lemmas_are_verified(s: &Stage, envs: &Envs) {
    plan_lemmas(s);
    let out = s.run(envs);
    assert_eq!(out["ok"], json!(true), "{out}");
    for l in lemmas() {
        let proof = s.record(l.id)["payload"]["proof"].clone();
        assert_eq!(s.outcome(l.id), pair("成功", "proved"), "{}: {proof}", l.id);
        assert_eq!(proof["theorem"], json!(l.theorem));
    }
    let (det, agg) = aggregate(s);
    for check in det["checks"].as_array().unwrap() {
        assert_eq!(check["proof_result"], json!("proved"));
        assert_eq!(check["return_to"], Value::Null);
    }
    assert_eq!(agg["status"], json!("完了"), "{agg}");
    for p in agg["properties"].as_array().unwrap() {
        assert_eq!(p["is_success"], json!(true), "{agg}");
    }
}

#[test]
fn the_three_lemmas_are_verified_from_the_selection_to_the_aggregate() {
    let s = Stage::new("pipeline", lemma_examples());
    assert_lemmas_are_verified(&s, &s.container().envs());
}

#[test]
fn one_failed_proof_stops_the_aggregate_without_a_counterexample() {
    let mut examples = lemma_examples();
    examples[1].reply = after(vec![error("23", "unsolved goals")], 1);
    let s = Stage::new("pipeline-failed", examples);
    plan_lemmas(&s);
    s.run(&s.container().envs());
    assert_eq!(s.outcome("potential"), pair("実行失敗", "proof_failed"));
    let (det, agg) = aggregate(&s);
    assert_eq!(det["checks"][1]["return_to"]["stage"], json!("model"));
    assert_eq!(agg["status"], json!("停止"), "{agg}");
    let success: Vec<&Value> = agg["properties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| &p["is_success"])
        .collect();
    assert_eq!(success, [&json!(true), &json!(false), &json!(true)]);
}

// ---- 実物の Lean ----

#[test]
fn real_lean_verifies_the_three_lemmas_from_the_selection_to_the_aggregate() {
    let Some(RealImage { envs, .. }) = real_image("lean") else {
        return;
    };
    let s = Stage::new("real-pipeline", lemma_examples());
    assert_lemmas_are_verified(&s, &envs);
    for l in lemmas() {
        let payload = s.record(l.id)["payload"].clone();
        // 入口がコンテナの中から読んだ値が、数値で届く
        for key in ["peak_rss_bytes", "cpu_time_ms"] {
            let value = payload["performance"][key]["value"].as_u64();
            assert!(value.is_some_and(|v| v > 0), "{key}: {payload}");
        }
        let statement = payload["proof"]["statement"].clone();
        println!("| {} | {statement} |", l.id);
    }
}

/// 自分で足した公理 `propext` を `My` の外から使う例。`expose` で短い名前に見せる。
fn my_propext(expose: &str) -> String {
    format!(
        "namespace My\naxiom propext : (1 : Nat) = 2\nend My\n{expose}\ntheorem goal : (1 : Nat) = 2 := My.propext\n"
    )
}

#[test]
fn real_lean_never_accepts_a_wrong_or_incomplete_proof() {
    let Some(RealImage { envs, .. }) = real_image("lean") else {
        return;
    };
    let sorry = "theorem goal (n : Nat) : n + 0 = n := by\n  sorry\n";
    let rows: Vec<(&str, String, &str, &str)> = vec![
        ("false", "theorem goal (n : Nat) : n < 5 := by\n  omega\n".into(), "goal", "proof_failed"),
        ("sorry", sorry.into(), "goal", "proof_omitted"),
        ("silent-sorry", format!("set_option warn.sorry false\n{sorry}"), "goal", "proof_omitted"),
        (
            "helper-sorry",
            "theorem helper : True := by sorry\ntheorem goal : 1 = 1 := rfl\n".into(),
            "goal",
            "proof_omitted",
        ),
        (
            "open-namespace",
            "namespace My\naxiom propext : (1 : Nat) = 2\ntheorem goal : (1 : Nat) = 2 := propext\n".into(),
            "My.goal",
            "axiom_added",
        ),
        ("opened", my_propext("open My"), "goal", "axiom_added"),
        ("exported", my_propext("export My (propext)"), "goal", "axiom_added"),
        (
            "quoted",
            "axiom «Classical.choice» : (1 : Nat) = 2\ntheorem goal : (1 : Nat) = 2 := «Classical.choice»\n".into(),
            "goal",
            "axiom_added",
        ),
        ("axiom", "axiom goal : (1 : Nat) = 2\n".into(), "goal", "axiom_added"),
        (
            "native",
            "theorem goal : 2 ^ 20 % 7 = 4 := by native_decide\n".into(),
            "goal",
            "axiom_added",
        ),
        ("def", "def goal : Nat := 3\n".into(), "goal", "invalid_target"),
        ("unsafe", "unsafe def goal : False := goal\n".into(), "goal", "invalid_target"),
        ("missing", "theorem other : 1 = 1 := rfl\n".into(), "goal", "theorem_missing"),
        ("module", "module\ntheorem goal : 1 = 1 := rfl\n".into(), "goal", "invalid_target"),
        ("exit", "theorem goal : 1 = 1 := rfl\n#exit\n".into(), "goal", "no_evidence"),
        (
            "unfinished",
            "theorem goal : 1 = 1 := rfl\ntheorem next : 1 = 1 :=\n".into(),
            "goal",
            "proof_failed",
        ),
        ("open-comment", "theorem goal : 1 = 1 := rfl\n/- 途中\n".into(), "goal", "proof_failed"),
    ];
    // 拒み過ぎないこと: 標準の公理、開いたままの variable、末尾に改行の無い本文
    let proved: Vec<(&str, String, &str, &str)> = vec![
        (
            "standard",
            "theorem goal (p : Prop) : p ∨ ¬p := Classical.em p\n".into(),
            "goal",
            "proved",
        ),
        (
            "variable",
            "theorem goal : 1 = 1 := rfl\nvariable (n : Nat) (h : n > 0)\ninclude h\n".into(),
            "goal",
            "proved",
        ),
        (
            "no-newline",
            "theorem goal : 1 = 1 := rfl".into(),
            "goal",
            "proved",
        ),
    ];
    let rows = [rows, proved].concat();
    let examples: Vec<Example> = rows
        .iter()
        .map(|(id, source, theorem, _)| Example::new(id, source, theorem))
        .collect();
    let s = Stage::new("real-outcomes", examples);
    let out = s.run(&envs);
    assert_eq!(out["ok"], json!(true), "{out}");
    println!("| 例 | 判定 | 理由 |\n|---|---|---|");
    let mut wrong = Vec::new();
    for (id, _, _, result) in &rows {
        let got = s.outcome(id);
        println!("| {id} | {} | {} |", got.0, got.1);
        let verdict = if *result == "proved" {
            "成功"
        } else {
            "実行失敗"
        };
        if got != pair(verdict, result) {
            wrong.push(format!("{id}: 期待 {verdict}・{result}、実際 {got:?}"));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}
