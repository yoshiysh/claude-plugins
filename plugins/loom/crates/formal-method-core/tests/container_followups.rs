//! 1 つの検査のために何回も起動する z3 で、起動の数・時間の数え方・流し直しの印・前の版の記録を確かめる。
//! 2 回目より後の起動は、義務の確かめ・反例の再実行・節の切り取り。1 回の起動の終わり方の分類は `container_run.rs`。
#![cfg(unix)]
mod common;
#[allow(dead_code)]
#[path = "common/potential.rs"]
mod potential;

use common::container::{
    BROKEN, STALE, absent, assert_container_memory, failure_of, run_with, version_of,
};
use common::strs;
use potential::*;
use serde_json::{Value, json};

/// 検査 1 つを流す状態空間。
struct Followed {
    s: Stage,
    id: &'static str,
    /// 本体を含む起動の数。
    starts: usize,
    verdict: &'static str,
}

impl Followed {
    fn run(&self, extra: Value) -> Value {
        let mut extra = extra;
        extra["only_check_ids"] = json!([self.id]);
        self.s.run(extra)
    }

    fn record(&self) -> Value {
        self.s.record(self.id)
    }
}

/// 義務の証明。本体の後に、義務ごとの前提を確かめる。
fn obligations() -> Followed {
    let s = Stage::fake("followed-obligations");
    let model = steps();
    s.place_generated(&model, "echo unsat");
    s.put_plan(&plan(&[&model], vec![claim("p1")]));
    Followed {
        s,
        id: "prop-steps.p",
        starts: 1 + strs(&obligation(&model)["names"]).len(),
        verdict: "成功",
    }
}

/// 節が 3 つの query を 1 つの性質の検査で流す。
fn plain(label: &str, query: &str, reply: &str, starts: usize, verdict: &'static str) -> Followed {
    let s = Stage::fake(label);
    let clauses = [("p", "premise"), ("r", "rule"), ("g", "goal")]
        .map(|(name, role)| json!({ "name": name, "role": role }));
    s.put_model(
        &json!({ "model_id": "m1", "formalism": "smt-lib", "states": [], "events": [],
        "transitions": [], "queries": ["q/a.smt2"], "properties": [{ "id": "mp1",
            "inventory_property_ids": ["p1"], "query_ref": "q/a.smt2", "clauses": clauses }] }),
    );
    s.put("q/a.smt2", query);
    s.answer(query, reply);
    s.put_plan(
        &json!({ "selection": [no_claim("p1")], "sanity": [], "mutations": [],
        "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
            "inventory_property_ids": ["p1"], "input_refs": ["q/a.smt2"], "expected": "unsat",
            "tool_time_limit_seconds": 30, "depends_on": [] }] }),
    );
    Followed {
        s,
        id: "c1",
        starts,
        verdict,
    }
}

/// 成功した性質。本体の後に、節を切り取った 3 つを流す。
fn cuts() -> Followed {
    let query = "(declare-const a Int)\n(assert (! (>= a 0) :named p))\n\
                 (assert (! (>= a 1) :named r))\n(assert (! (< a 0) :named g))\n(check-sat)\n";
    plain("followed-cuts", query, "echo unsat", 4, "成功")
}

/// 反例。本体の後に、証人を入れた query を流し直す。
fn replay() -> Followed {
    let query = "(declare-const x Int)\n(assert (! (>= x 0) :named p))\n\
                 (assert (! (>= x 1) :named r))\n(assert (! (> x 2) :named g))\n(check-sat)\n";
    let model = "echo '((define-fun x () Int 42))'";
    let reply = format!("echo sat; case \"$*\" in *-model*) {model} ;; esac");
    plain("followed-replay", query, &reply, 2, "反例")
}

type Build = fn() -> Followed;
/// 2 回目の起動の役目、検査、その起動のメモリの超過を残す欄。
const FOLLOWED: [(&str, Build, &str); 3] = [
    ("義務の確かめ", obligations, "/performance/memory_limit_hit"),
    (
        "反例の再実行",
        replay,
        "/counterexample/replay_memory_limit_hit",
    ),
    (
        "節の切り取り",
        cuts,
        "/performance/static_checks/runs/0/memory_limit_hit",
    ),
];

/// 1 回の起動に 1 つのコンテナを使う。z3 の版は image の版。
#[test]
fn every_question_to_z3_is_its_own_container() {
    for (label, build, _) in FOLLOWED {
        let c = build();
        c.run(json!({}));
        let (record, starts) = (c.record(), c.s.runtime().starts());
        assert_eq!(record["verdict"], json!(c.verdict), "{label}: {record}");
        assert_eq!(record["rerun"], Value::Null, "{label}: {record}");
        assert_eq!(starts.len(), c.starts, "{label}");
        if c.id == "prop-steps.p" {
            let version = &record["proof"]["tool_version"];
            assert_eq!(*version, json!(version_of("z3")), "{label}: {record}");
        }
        c.s.runtime().assert_settled(label);
    }
}

/// 本体が答えても、後の起動が実行環境の失敗かメモリ不足で終われば印が付き、次に流し直される。
#[test]
fn a_broken_follow_up_marks_the_check_and_it_runs_again() {
    for (label, build, memory) in FOLLOWED {
        for (rerun, key, value) in BROKEN {
            let at = format!("{label}・{rerun}・{key}");
            let mut c = build();
            c.s.tune(|rt| rt.set_nth(2, key, value));
            c.run(json!({}));
            let record = c.record();
            assert_eq!(record["rerun"], json!(rerun), "{at}: {record}");
            assert!(record["container"].is_object(), "{at}: {record}");
            assert_eq!(record["container"]["leftover"], Value::Null, "{at}");
            assert_ne!(record["proof"]["result"], json!("proved"), "{at}");
            if let Some(failure) = failure_of(&record) {
                assert!(
                    key != "fail_start" || failure.contains(value),
                    "{at}: {failure}"
                );
                if c.id == "prop-steps.p" {
                    assert_lost_answer(&record, failure);
                }
            }

            if rerun == "memory" {
                assert_container_memory(&record, memory, &at);
            }

            // 流せる環境が無い間は、判定の出た記録を `未実行` で上書きしない
            if record["verdict"] != json!("未実行") {
                c.s.run_with(json!({}), &absent(&c.s.dir));
                assert_eq!(c.record(), record, "{at}: 上書きした");
            }

            let out = c.run(json!({}));
            assert!(entry(&out, "executed", c.id).is_some(), "{at}: {out}");
            let record = c.record();
            assert_eq!(record["rerun"], Value::Null, "{at}: {record}");
            assert_eq!(record["verdict"], json!(c.verdict), "{at}: {record}");
            let out = c.run(json!({}));
            assert_eq!(out["reused"], json!([c.id]), "{at}: {out}");
        }
    }
}

#[test]
fn the_first_broken_start_gives_the_reason() {
    let [lost, memory, not_started] = BROKEN;
    for (first, second, not_started_first) in [
        (not_started, memory, true),
        (memory, not_started, true),
        (not_started, lost, true),
        (lost, not_started, false),
    ] {
        let mut c = cuts();
        c.s.tune(|rt| {
            rt.set_nth(2, first.1, first.2)
                .set_nth(3, second.1, second.2)
        });
        c.run(json!({}));
        let record = c.record();
        assert_eq!(record["rerun"], json!(first.0), "{record}");
        // 理由も、理由のある起動の最初の 1 つ
        let got = record["container"]["failure"].as_str().unwrap();
        assert_eq!(got.contains("daemon exploded"), not_started_first, "{got}");
    }
}

/// 後の起動で止められずに残ったコンテナも、本体の記録に名前が出る。
#[test]
fn a_container_left_by_a_follow_up_is_named_in_the_record() {
    let mut c = cuts();
    c.s.auxiliary("sleep 60; echo sat");
    c.s.tune(|rt| rt.set_nth(2, "crash", "run"));
    c.run(json!({}));
    let record = c.record();
    let name = &c.s.runtime().starts()[1].name;
    assert_eq!(record["container"]["leftover"], json!(name), "{record}");
    assert_eq!(record["rerun"], json!("runtime_failure"), "{record}");
}

// ---- 時間 ----

/// 続きの起動が検査の上限より長くても、残り時間は減らず、検査の時間にも入らない。
#[test]
fn a_slow_start_is_not_charged_to_the_rest_of_the_check() {
    let mut c = obligations();
    c.s.limit_checks(5);
    c.s.tune(|rt| rt.set_nth(2, "start_delay_ms", "7000"));
    c.run(json!({}));
    let record = c.record();
    assert_eq!(record["verdict"], json!("成功"), "{record}");
    let limits = c.s.time_limits();
    assert!(limits.len() > 2, "{limits:?}");
    // 道具はどれも、すぐに答えている
    assert!(limits.iter().all(|l| (3..=5).contains(l)), "{limits:?}");
    let elapsed = record["performance"]["elapsed_ms"]["value"].as_u64();
    assert!(elapsed.unwrap() < 5000, "{record}");
}

/// 依頼元の期限は、続きの起動も含めて切る。期限がどの時点で来ても、実行環境の失敗の印と理由は付かない。
#[test]
fn the_requester_deadline_includes_the_start_of_a_follow_up() {
    for (label, nth, key, value, starts) in [
        // 本体の片付けの間に期限が過ぎる
        ("続きの起動の直前", 1, "linger_ms", "5000", 1),
        ("続きの起動の途中", 2, "start_after_kill", "1", 2),
        ("続きの道具の実行中", 2, "start_delay_ms", "0", 2),
    ] {
        let mut c = obligations();
        c.s.auxiliary("sleep 60; echo sat");
        c.s.tune(|rt| rt.set_nth(nth, key, value));
        c.run(json!({ "budget_seconds": 4 }));
        let record = c.record();
        assert_eq!(c.s.runtime().starts().len(), starts, "{label}");
        assert_eq!(record["verdict"], json!("時間切れ"), "{label}: {record}");
        let hit = &record["end"]["time_limit_hit"];
        assert_eq!(*hit, json!("依頼元"), "{label}: {record}");
        assert_eq!(record["rerun"], Value::Null, "{label}: {record}");
        assert_eq!(failure_of(&record), None, "{label}");
        c.s.runtime().assert_settled(label);
    }
}

/// `formal-method-core` は z3 の上限を強制しない。入口が止めた記録で時間切れと読む。
#[test]
fn a_z3_stopped_by_the_entry_is_a_timeout() {
    let query = "(declare-const a Int)\n(check-sat)\n";
    let mut c = plain("followed-entry", query, "sleep 60", 1, "時間切れ");
    c.s.tune(|rt| rt.set("entry_limit", "1"));
    c.s.limit_checks(1);
    c.run(json!({}));
    let record = c.record();
    assert_eq!(record["verdict"], json!(c.verdict), "{record}");
    assert_eq!(record["end"]["time_limit_hit"], json!("道具"), "{record}");
    assert_eq!(record["rerun"], Value::Null, "{record}");
}

// ---- 前の版の記録と入力 ----

/// 切り替え前の z3 の記録は、流す対象の外でも、実行環境が無くても消える。
#[test]
fn a_z3_record_from_before_the_image_is_removed() {
    let narrowed = || json!({ "adapter": "tlc" });
    let c = cuts();
    c.run(json!({}));
    let none = absent(&c.s.dir);
    c.s.run_with(narrowed(), &none);
    assert!(c.s.has_record(c.id), "今の image の記録は残す");
    for (label, change) in STALE {
        c.run(json!({ "force": true }));
        // 契約に合わない形も書くので、schema と照らさずに書く
        let path = c.s.dir.join("out/checks/c1.json");
        let mut old: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        change(&mut old["payload"]);
        std::fs::write(&path, old.to_string()).unwrap();
        let out = c.s.run_with(narrowed(), &none);
        assert!(!c.s.has_record(c.id), "{label}: 消していない");
        assert!(entry(&out, "skipped", c.id).is_some(), "{label}: {out}");
    }
}

/// 実行体を差し替える入力は無い。渡されたら、起動せずに拒む。
#[test]
fn the_tool_cannot_be_replaced_by_an_input() {
    let c = cuts();
    let search = json!({ "model": steps(), "bound": "(<= k 1)" });
    let run = json!({ "state_dir": c.s.dir });
    for (sub, input) in [("run-checks", run), ("find-potential", search)] {
        for value in [json!("/bin/sh"), Value::Null] {
            let mut input = input.clone();
            input["executable_override"] = value;
            let out = run_with(&[sub], &input.to_string(), &c.s.envs);
            assert_eq!(out.code, Some(2), "{sub}: {}", out.stdout);
            assert!(out.stderr.contains("executable_override"), "{}", out.stderr);
        }
    }
    assert!(c.s.runtime().calls().is_empty(), "実行環境を呼んだ");
}
