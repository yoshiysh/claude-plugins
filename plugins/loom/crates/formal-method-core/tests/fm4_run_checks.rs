//! FM-4 (#295): `run-checks` サブコマンドの黒箱 CLI 統合テスト（DD-10 準拠）。
//! 内部モジュールの単体テストは各 `src/*.rs` の `#[cfg(test)]` に置き、ここでは実行体のみを呼ぶ。
mod common;

use common::{assert_conforms, assert_input_error_value, call};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm4-cli-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(unix)]
fn write_executable_script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, body).unwrap();
    let mut perms = fs::metadata(path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms).unwrap();
}

#[cfg(unix)]
#[test]
fn run_checks_executes_plan_composition_mutations_ablation_and_reuses() {
    let dir = temp_dir("e2e");
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join("q")).unwrap();

    // 偽 z3 スクリプト:
    // - -version → "Z3 version 4.13.3 - 64 bit"
    // - query の内容と -model 引数に応じて unsat / sat(+model) を返す
    let fake_z3 = dir.join("fake-z3.sh");
    write_executable_script(
        &fake_z3,
        r#"#!/bin/sh
WITH_MODEL=0
for a in "$@"; do
  if [ "$a" = "-version" ]; then
    echo "Z3 version 4.13.3 - 64 bit"
    exit 0
  fi
  if [ "$a" = "-model" ]; then
    WITH_MODEL=1
  fi
done
INPUT=$(/bin/cat)
case "$INPUT" in
  *"(= x 42)"*)
    echo "sat"
    ;;
  *"(= c 7)"*)
    echo "sat"
    ;;
  *"ce_goal"*)
    echo "sat"
    if [ "$WITH_MODEL" = "1" ]; then
      echo "("
      echo "  (define-fun x () Int 42)"
      echo ")"
    fi
    ;;
  *"comp_goal"*)
    echo "sat"
    if [ "$WITH_MODEL" = "1" ]; then
      echo "("
      echo "  (define-fun c () Int 7)"
      echo ")"
    fi
    ;;
  *"mut_unsat_marker"*)
    # prefix の共通宣言が引き継がれていれば unsat を返す
    case "$INPUT" in
      *"shared_decl"*)
        echo "unsat"
        ;;
      *)
        echo "sat"
        ;;
    esac
    ;;
  *"mut_sat_marker"*)
    echo "sat"
    ;;
  *"ok_rule"*)
    # ok_rule + ok_goal（rule_and_goal 含む）は unsat、それ以外は sat
    echo "unsat"
    ;;
  *"noclause_goal"*)
    echo "unsat"
    ;;
  *)
    echo "sat"
    ;;
esac
exit 0
"#,
    );

    // .smt2 ファイル群
    fs::write(
        dir.join("q/shared.smt2"),
        "(declare-const shared_decl Int)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/ok.smt2"),
        "(declare-const a Int)\n(assert (! (>= a 0) :named ok_premise))\n(assert (! (>= a 0) :named ok_rule))\n(assert (! (< a 0) :named ok_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/noclause.smt2"),
        "(declare-const a Int)\n(assert (! (< a 0) :named noclause_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/ce.smt2"),
        "(declare-const x Int)\n(assert (! (> x 0) :named ce_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/comp.smt2"),
        "(declare-const c Int)\n(assert (! (> c 0) :named comp_goal))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/san.smt2"),
        "(declare-const a Int)\n(assert (>= a 0))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/mut-sat.smt2"),
        "(declare-const a Int)\n(assert (! (>= a 0) :named mut_sat_marker))\n(check-sat)\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/mut-unsat.smt2"),
        "(assert (! (< shared_decl 0) :named mut_unsat_marker))\n(check-sat)\n",
    )
    .unwrap();

    // 正当な ContractModel（INV-V4 準拠）
    fs::write(
        dir.join("out/models/m1.json"),
        serde_json::to_vec_pretty(&json!({
            "meta": {
                "schema_version": "1",
                "contract_kind": "model",
                "run_id": "run-fm4",
                "input_digests": [],
                "created_at": "2026-12-06T00:00:00Z"
            },
            "payload": {
                "model_id": "m1",
                "formalism": "smt-lib",
                "states": [],
                "events": [],
                "transitions": [],
                "queries": ["q/ok.smt2"],
                "properties": [{
                    "id": "mp-ok",
                    "query_ref": "q/ok.smt2",
                    "clauses": [
                        { "name": "ok_premise", "role": "premise" },
                        { "name": "ok_rule", "role": "rule" },
                        { "name": "ok_goal", "role": "goal" }
                    ]
                }]
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // out/plan.json (ContractPlan)
    let plan_doc = json!({
        "meta": {
            "schema_version": "1",
            "contract_kind": "plan",
            "run_id": "run-fm4",
            "input_digests": [],
            "created_at": "2026-12-06T00:00:00Z"
        },
        "payload": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }],
                "chosen": { "tool": "z3" }
            }],
            "checks": [
                {
                    "id": "chk-ok",
                    "kind": "property",
                    "target_id": "mp-ok",
                    "model_id": "m1",
                    "input_refs": ["q/shared.smt2", "q/ok.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 15,
                    "depends_on": []
                },
                {
                    "id": "chk-noclause",
                    "kind": "property",
                    "target_id": "mp-noclause",
                    "model_id": "m1",
                    "input_refs": ["q/noclause.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 10,
                    "depends_on": []
                },
                {
                    "id": "chk-ce",
                    "kind": "property",
                    "target_id": "mp-ce",
                    "model_id": "m1",
                    "input_refs": ["q/ce.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 10,
                    "depends_on": []
                },
                {
                    "id": "chk-comp",
                    "kind": "composition",
                    "target_id": "comp-1",
                    "model_id": "m1",
                    "input_refs": ["q/comp.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 10,
                    "depends_on": []
                }
            ],
            "sanity": [{
                "id": "san-1",
                "model_property_id": "mp-ok",
                "input_refs": ["q/san.smt2"],
                "expected": "sat",
                "tool_time_limit_seconds": 10
            }],
            "mutations": [
                {
                    "id": "mut-sat",
                    "property_id": "mp-ok",
                    "detector_check_id": "chk-ok",
                    "mutation_ref": "q/mut-sat.smt2",
                    "expected_violation": "sat"
                },
                {
                    "id": "mut-unsat",
                    "property_id": "mp-ok",
                    "detector_check_id": "chk-ok",
                    "mutation_ref": "q/mut-unsat.smt2",
                    "expected_violation": "unsat"
                }
            ]
        }
    });
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan_doc).unwrap(),
    )
    .unwrap();

    // 1 回目実行（全 7 件: checks 4 + sanity 1 + mutations 2）
    let req = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": fake_z3.to_string_lossy(),
        "concurrency": 2,
        "now": "2026-12-06T00:00:01Z"
    });
    let out1 = call("run-checks", &req);
    assert_conforms(&out1, "RunChecksOutput");
    assert_eq!(out1["ok"], json!(true));
    assert_eq!(out1["tool_version"], json!("4.13.3"));
    assert_eq!(out1["executed"].as_array().unwrap().len(), 7);
    assert_eq!(out1["reused"].as_array().unwrap().len(), 0);

    // 1a. chk-ok: ContractChecks 適合 + 静的確認 3 変種すべてが期待値どおり（rule_and_goal は unsat→成功）
    let ok_contract: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/chk-ok.json")).unwrap()).unwrap();
    assert_conforms(&ok_contract, "ContractChecks");
    assert_eq!(ok_contract["payload"]["verdict"], json!("成功"));
    let sc = &ok_contract["payload"]["performance"]["static_checks"];
    assert_eq!(sc["performed"], json!(true));
    let runs = sc["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 3);
    for r in runs {
        assert_eq!(
            r["verdict"],
            json!("成功"),
            "ablation variant {} should succeed: {r}",
            r["variant"]
        );
    }

    // 1b. chk-noclause: 節情報が無い property 成功は黙って省かず performed: false + reason を記録
    let nc_contract: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/chk-noclause.json")).unwrap())
            .unwrap();
    assert_conforms(&nc_contract, "ContractChecks");
    assert_eq!(
        nc_contract["payload"]["performance"]["static_checks"]["performed"],
        json!(false)
    );
    assert!(
        nc_contract["payload"]["performance"]["static_checks"]["reason"]
            .as_str()
            .is_some()
    );

    // 1c. chk-ce (property) と chk-comp (composition): 両方とも -model 実行 & 証人再現確認済み
    for id in ["chk-ce", "chk-comp"] {
        let c: Value =
            serde_json::from_slice(&fs::read(dir.join(format!("out/checks/{id}.json"))).unwrap())
                .unwrap();
        assert_conforms(&c, "ContractChecks");
        assert_eq!(c["payload"]["verdict"], json!("反例"));
        assert_eq!(
            c["payload"]["counterexample"]["status"],
            json!("再現確認済み")
        );
        assert_eq!(
            c["payload"]["counterexample"]["replay_verdict"],
            json!("成功")
        );
    }

    // 1d. mutations: expected_violation=sat と expected_violation=unsat（検出器の前段 shared.smt2 引き継ぎ）の両方が成功
    for id in ["mut-sat", "mut-unsat"] {
        let m: Value =
            serde_json::from_slice(&fs::read(dir.join(format!("out/checks/{id}.json"))).unwrap())
                .unwrap();
        assert_conforms(&m, "ContractChecks");
        assert_eq!(m["payload"]["verdict"], json!("成功"), "mutation {id}: {m}");
    }

    // 2 回目実行（!force）: 指紋一致で全 7 件が reused になる（新 D4）
    let out2 = call("run-checks", &req);
    assert_conforms(&out2, "RunChecksOutput");
    assert_eq!(out2["executed"].as_array().unwrap().len(), 0);
    assert_eq!(out2["reused"].as_array().unwrap().len(), 7);

    // 3 回目実行（force: true + max_checks: 2）: 2 件だけ再実行し 5 件が skipped
    let req3 = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": fake_z3.to_string_lossy(),
        "force": true,
        "max_checks": 2,
        "now": "2026-12-06T00:00:02Z"
    });
    let out3 = call("run-checks", &req3);
    assert_conforms(&out3, "RunChecksOutput");
    assert_eq!(out3["executed"].as_array().unwrap().len(), 2);
    assert_eq!(out3["skipped"].as_array().unwrap().len(), 5);

    // 存在しない実行体指定 → prepare_error を返す（exit 0 で ok: false）
    let req_bad = json!({
        "state_dir": dir.to_string_lossy(),
        "executable_override": dir.join("missing-z3").to_string_lossy()
    });
    let out_bad = call("run-checks", &req_bad);
    assert_conforms(&out_bad, "RunChecksOutput");
    assert_eq!(out_bad["ok"], json!(false));
    assert!(out_bad["prepare_error"].is_string());

    // ContractModel 違反のモデルファイルを置くと INV-V4 で拒否される（exit 2）
    fs::write(
        dir.join("out/models/bad.json"),
        serde_json::to_vec_pretty(&json!({ "payload": { "model_id": "bad" } })).unwrap(),
    )
    .unwrap();
    assert_input_error_value("run-checks", &req);
    fs::remove_file(dir.join("out/models/bad.json")).unwrap();

    // 未知のフィールド・未知の adapter は入力エラー（exit 2）
    assert_input_error_value("run-checks", &json!({ "state_dir": ".", "extra": 1 }));
    assert_input_error_value(
        "run-checks",
        &json!({ "state_dir": dir.to_string_lossy(), "adapter": "unknown-solver" }),
    );

    let _ = fs::remove_dir_all(&dir);
}

/// z3 の検査 1 つ（性質 mp1）と sanity 1 つの記録。モデルの契約が変わると、モデルを読む検査だけが古くなる。
/// 別のモデルの同じ id の性質の節（clauses）は、静的確認に使わない。
#[cfg(unix)]
#[test]
fn a_z3_record_is_fresh_until_its_model_changes() {
    let dir = temp_dir("status");
    fs::create_dir_all(dir.join("out/models")).unwrap();
    let z3 = dir.join("fake-z3.sh");
    write_executable_script(
        &z3,
        "#!/bin/sh\n[ \"$1\" = -version ] && { echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }\necho unsat\n",
    );
    fs::write(
        dir.join("a.smt2"),
        "(assert (! false :named g))\n(check-sat)\n",
    )
    .unwrap();
    let write = |rel: &str, kind: &str, payload: Value| {
        let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "r",
            "input_digests": [], "created_at": "2026-12-06T00:00:00Z" }, "payload": payload });
        fs::write(dir.join(rel), doc.to_string()).unwrap();
    };
    let model = |id: &str, property: Value| {
        write(
            &format!("out/models/{id}.json"),
            "model",
            json!({ "model_id": id, "formalism": "smt-lib", "states": [], "events": [],
                "transitions": [], "queries": [], "properties": [property] }),
        );
    };
    model("m1", json!({ "id": "mp1", "query_ref": "a.smt2" }));
    model(
        "m2",
        json!({ "id": "mp1", "query_ref": "a.smt2", "clauses": [{ "name": "g", "role": "goal" }] }),
    );
    write(
        "out/plan.json",
        "plan",
        json!({
            "selection": [{ "property_id": "p1", "chosen": { "tool": "z3" },
                "candidates": [{ "role": "検証器", "name": "z3" }] }],
            "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                "input_refs": ["a.smt2"], "expected": "unsat", "tool_time_limit_seconds": 10,
                "depends_on": [] }],
            "sanity": [{ "id": "s1", "model_property_id": "mp1", "input_refs": ["a.smt2"],
                "expected": "unsat", "tool_time_limit_seconds": 10 }],
            "mutations": []
        }),
    );
    let run = || {
        call(
            "run-checks",
            &json!({ "state_dir": dir, "executable_override": z3 }),
        )
    };
    let checks = || {
        let v = call("status", &json!({ "state_dir": dir }));
        let spaces = v["spaces"].as_array().unwrap();
        spaces
            .iter()
            .find(|s| s["space"] == "checks")
            .unwrap()
            .clone()
    };
    let out = run();
    assert_eq!(out["executed"].as_array().unwrap().len(), 2, "{out}");
    let c1: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c1.json")).unwrap()).unwrap();
    assert_eq!(c1["payload"]["verdict"], json!("成功"));
    assert_eq!(checks()["state"], json!("fresh"), "{}", checks());
    let ablation = &c1["payload"]["performance"]["static_checks"];
    assert_eq!(ablation["performed"], json!(false), "{ablation}");

    model(
        "m1",
        json!({ "id": "mp1", "query_ref": "a.smt2", "scope": "s" }),
    );
    let stale = checks();
    assert_eq!(stale["state"], json!("stale"), "{stale}");
    let problems = stale["problems"].to_string();
    assert!(problems.contains("out/models/m1.json"), "{problems}");
    assert!(!problems.contains("s1.json"), "{problems}");
    let out = run();
    assert_eq!(out["reused"], json!(["s1"]), "{out}");
    assert_eq!(out["executed"][0]["check_id"], json!("c1"), "{out}");
}

/// 検査（id・種別・偽 z3 の答え・依存先）を並べた計画を作り、`run-checks` を呼ぶ関数を返す。
/// 答えは `unsat`（成功）・`sat`（反例）・`slow`（遅れて成功）・`flood`（答えずに 1 MiB を超えて出す）。
/// 出力は `executed` を `[id, 判定, 始めなかった理由]`、`skipped` を `[id, 理由]` に縮め、id 順に並べる。
#[cfg(unix)]
fn z3_plan(
    prefix: &str,
    checks: &[(&str, &str, &str, &[&str])],
) -> (PathBuf, impl Fn(Value) -> Value) {
    let dir = temp_dir(prefix);
    fs::create_dir_all(dir.join("out")).unwrap();
    let z3 = dir.join("fake-z3.sh");
    write_executable_script(
        &z3,
        r#"#!/bin/sh
[ "$1" = -version ] && { echo 'Z3 version 4.13.3 - 64 bit'; exit 0; }
case "$(/bin/cat)" in
  *"answer: slow"*) /bin/sleep 2; echo unsat ;;
  *"answer: flood"*) /usr/bin/head -c 2097152 /dev/zero | /usr/bin/tr '\0' x ;;
  *"answer: sat"*) echo sat ;;
  *) echo unsat ;;
esac
"#,
    );
    let planned: Vec<Value> = checks
        .iter()
        .map(|(id, kind, answer, depends_on)| {
            let query = format!("{id}.smt2");
            fs::write(
                dir.join(&query),
                format!("; answer: {answer}\n(check-sat)\n"),
            )
            .unwrap();
            json!({ "id": id, "kind": kind, "target_id": id, "model_id": "m1",
                "input_refs": [query], "expected": "unsat", "tool_time_limit_seconds": 10,
                "depends_on": depends_on })
        })
        .collect();
    let plan = json!({
        "meta": { "schema_version": "1", "contract_kind": "plan", "run_id": "r",
            "input_digests": [], "created_at": "2026-12-06T00:00:00Z" },
        "payload": {
            "selection": [{ "property_id": "p1", "chosen": { "tool": "z3" },
                "candidates": [{ "role": "検証器", "name": "z3" }] }],
            "checks": planned, "sanity": [], "mutations": []
        }
    });
    fs::write(dir.join("out/plan.json"), plan.to_string()).unwrap();

    let state_dir = dir.clone();
    let run = move |options: Value| {
        let mut input = json!({ "state_dir": state_dir, "executable_override": z3 });
        input
            .as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        let out = call("run-checks", &input);
        assert_conforms(&out, "RunChecksOutput");
        let rows = |list: &str, keys: &[&str]| {
            let mut rows: Vec<Vec<Value>> = out[list]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| keys.iter().map(|k| e[*k].clone()).collect())
                .collect();
            rows.sort_by_key(|r| r[0].to_string());
            rows
        };
        json!({
            "executed": rows("executed", &["check_id", "verdict", "not_started_reason"]),
            "reused": out["reused"],
            "skipped": rows("skipped", &["check_id", "reason"]),
        })
    };
    (dir, run)
}

#[cfg(unix)]
#[test]
fn a_check_not_started_for_its_dependency_runs_once_the_dependency_succeeds() {
    let (dir, run) = z3_plan(
        "dependency",
        &[
            ("k1", "contract", "unsat", &[]),
            ("comp", "composition", "unsat", &["k1"]),
        ],
    );
    let only_comp = run(json!({ "only_check_ids": ["comp"] }));
    assert_eq!(
        only_comp["executed"],
        json!([["comp", "未実行", "dependency"]]),
        "{only_comp}"
    );

    let all = run(json!({}));
    assert_eq!(
        all["executed"],
        json!([["comp", "成功", null], ["k1", "成功", null]]),
        "{all}"
    );

    let again = run(json!({}));
    assert_eq!(again["executed"], json!([]), "{again}");
    let mut reused: Vec<&str> = again["reused"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap())
        .collect();
    reused.sort_unstable();
    assert_eq!(reused, ["comp", "k1"], "{again}");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn a_check_not_started_for_the_budget_runs_without_the_budget() {
    let (dir, run) = z3_plan(
        "budget",
        &[
            ("a-slow", "contract", "slow", &[]),
            ("b-late", "contract", "unsat", &[]),
        ],
    );
    let short = run(json!({ "budget_seconds": 1, "concurrency": 1 }));
    assert_eq!(
        short["executed"][1],
        json!(["b-late", "未実行", "deadline"]),
        "{short}"
    );

    let unlimited = run(json!({}));
    assert!(
        unlimited["executed"]
            .as_array()
            .unwrap()
            .contains(&json!(["b-late", "成功", null])),
        "1 回目: {short}\n2 回目: {unlimited}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn a_check_stays_not_run_while_its_dependency_has_a_counterexample() {
    let (dir, run) = z3_plan(
        "counterexample",
        &[
            ("k1", "contract", "sat", &[]),
            ("comp", "composition", "unsat", &["k1"]),
        ],
    );
    let first = run(json!({}));
    assert_eq!(
        first["executed"],
        json!([["comp", "未実行", "dependency"], ["k1", "反例", null]]),
        "{first}"
    );

    let again = run(json!({}));
    assert!(
        again["reused"].as_array().unwrap().contains(&json!("k1")),
        "{again}"
    );
    let comp: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/comp.json")).unwrap()).unwrap();
    assert_eq!(comp["payload"]["verdict"], json!("未実行"), "{again}");
    let _ = fs::remove_dir_all(&dir);
}

/// 始められないと決まっている検査が、`max_checks` の枠を毎回取って後の検査を止めない。
#[cfg(unix)]
#[test]
fn a_check_that_cannot_start_does_not_hold_the_max_checks_slot() {
    let (dir, run) = z3_plan(
        "slot",
        &[
            ("k1", "contract", "sat", &[]),
            ("comp", "composition", "unsat", &["k1"]),
            ("c3", "contract", "unsat", &[]),
        ],
    );
    let runs: Vec<Value> = (0..3).map(|_| run(json!({ "max_checks": 1 }))).collect();
    let executed: Vec<&Value> = runs
        .iter()
        .flat_map(|r| r["executed"].as_array().unwrap())
        .collect();
    assert!(
        executed.contains(&&json!(["c3", "成功", null])),
        "{runs:#?}"
    );
    assert!(
        executed.contains(&&json!(["comp", "未実行", "dependency"])),
        "{runs:#?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn max_checks_picks_a_dependency_before_the_check_that_needs_it() {
    let (dir, run) = z3_plan(
        "order",
        &[
            ("comp", "composition", "unsat", &["k1"]),
            ("k1", "contract", "unsat", &[]),
        ],
    );
    let runs: Vec<Value> = (0..3).map(|_| run(json!({ "max_checks": 1 }))).collect();
    assert!(
        runs.iter().any(|r| r["executed"]
            .as_array()
            .unwrap()
            .contains(&json!(["comp", "成功", null]))),
        "{runs:#?}"
    );
    assert_eq!(runs[0]["executed"], json!([["k1", "成功", null]]));
    assert_eq!(runs[0]["skipped"], json!([["comp", "max_checks"]]));
    let _ = fs::remove_dir_all(&dir);
}

/// 起動した後に止めた 未実行 は、入力が同じならまた起きる。流し直すと `max_checks` の枠を毎回取る。
#[cfg(unix)]
#[test]
fn a_started_check_stopped_for_its_output_size_is_reused() {
    let (dir, run) = z3_plan(
        "flood",
        &[
            ("a-flood", "contract", "flood", &[]),
            ("b-next", "contract", "unsat", &[]),
        ],
    );
    let first = run(json!({ "max_checks": 1 }));
    assert_eq!(
        first["executed"],
        json!([["a-flood", "未実行", null]]),
        "{first}"
    );
    let flood: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/a-flood.json")).unwrap()).unwrap();
    assert_eq!(flood["payload"]["end"]["started"], json!(true), "{flood}");

    let second = run(json!({ "max_checks": 1 }));
    assert_eq!(second["reused"], json!(["a-flood"]), "{second}");
    assert_eq!(
        second["executed"],
        json!([["b-next", "成功", null]]),
        "{second}"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 依存先が `max_checks` で飛ばされた検査は、始められない検査ではなく、同じ理由で飛ばした検査として報告する。
#[cfg(unix)]
#[test]
fn a_check_whose_dependency_is_over_max_checks_is_skipped_for_the_same_reason() {
    let (dir, run) = z3_plan(
        "over-limit",
        &[
            ("k1", "contract", "unsat", &[]),
            ("k2", "contract", "unsat", &[]),
            ("comp", "composition", "unsat", &["k2"]),
        ],
    );
    let out = run(json!({ "max_checks": 1 }));
    assert_eq!(out["executed"], json!([["k1", "成功", null]]), "{out}");
    assert_eq!(
        out["skipped"],
        json!([["comp", "max_checks"], ["k2", "max_checks"]]),
        "{out}"
    );
    let _ = fs::remove_dir_all(&dir);
}
