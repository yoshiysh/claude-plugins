//! #383: TLC の実行 adapter を `run-checks` に通す。偽のコンテナで動く偽の java（実物の TLC の出力を返す）で、
//! 作業ディレクトリ・分類・反例・時間の上限を決定的に確かめ、`LOOM_REQUIRE_CONTAINER=1` なら同じ経路を実物の image でも流す（`real_`）。
#![cfg(unix)]
mod common;

use common::container::{
    BROKEN, Envs, Runtime, STALE, absent, call_with, failure_of, real_image, run_with as run_core,
};
use common::tlc::fake_tlc;
use common::{MANIFEST_DIR, Output, assert_conforms, call};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm-tlc-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(dir.join("out/models")).unwrap();
    fs::create_dir_all(dir.join("q")).unwrap();
    dir
}

fn fixture(name: &str) -> PathBuf {
    Path::new(MANIFEST_DIR)
        .join("tests/fixtures/tlc")
        .join(name)
}

/// 計画の入力から、モデルの契約（out/models）の tla+ の性質を書く。cfg は最初の .cfg、query はそれと同名の .tla。
/// 性質の名前は、実物の仕様（Reference.tla）なら RunsBounded、`stage_inputs` の仕様なら Inv。
fn write_model(dir: &Path, refs: &[&str]) {
    let stem = |s: &str| {
        s.rsplit('/')
            .next()
            .unwrap()
            .rsplit_once('.')
            .unwrap()
            .0
            .to_string()
    };
    let cfg = refs
        .iter()
        .find(|r| r.ends_with(".cfg"))
        .copied()
        .unwrap_or("q/Spec.cfg");
    let query = refs
        .iter()
        .find(|r| r.ends_with(".tla") && stem(r) == stem(cfg))
        .copied()
        .unwrap_or("q/Spec.tla");
    let model = json!({
        "meta": { "schema_version": "1", "contract_kind": "model", "run_id": "run-383",
                  "input_digests": [], "created_at": "2026-12-11T00:00:00Z" },
        "payload": { "model_id": "m1", "formalism": "tla+", "states": [], "events": [],
            "transitions": [], "queries": [],
            "properties": [{ "id": "mp1", "query_ref": query, "config_ref": cfg,
                "tla_property": if stem(cfg) == "Reference" { "RunsBounded" } else { "Inv" } }] }
    });
    fs::write(
        dir.join("out/models/m1.json"),
        serde_json::to_vec(&model).unwrap(),
    )
    .unwrap();
}

fn write_plan(dir: &Path, refs: &[&str], limit: u64) {
    write_model(dir, refs);
    let plan = json!({
        "meta": { "schema_version": "1", "contract_kind": "plan", "run_id": "run-383",
                  "input_digests": [], "created_at": "2026-12-11T00:00:00Z" },
        "payload": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                            "reason_code": "finite-tlc", "reason": "状態機械の網羅" }
            }],
            "checks": [{
                "id": "c-tlc", "kind": "property", "target_id": "mp1", "model_id": "m1",
                "inventory_property_ids": ["p1"],
                "adapter": "tlc", "input_refs": refs, "expected": "unsat",
                "tool_time_limit_seconds": limit, "depends_on": []
            }],
            "sanity": [],
            "mutations": []
        }
    });
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec_pretty(&plan).unwrap(),
    )
    .unwrap();
}

/// 偽の TLC。作業ディレクトリの `mode.txt` の指す出力と終了コードを返し、起動のたびに `java-runs` へ跡を残す。
/// `mode.txt` の 1 行目が出力の fixture 名、2 行目が終了コード、3 行目（任意）が待つ秒数。
fn tlc(dir: &Path) -> Runtime {
    let body = format!(
        "echo run >> '{}'\n\
         {{ read out; read code; read wait; }} < \"$work/mode.txt\"\n\
         [ -n \"$wait\" ] && sleep \"$wait\"\n\
         cat \"{}/$out\"\n\
         exit \"$code\"",
        dir.join("java-runs").display(),
        fixture("").display()
    );
    fake_tlc(dir, &body)
}

fn stage_inputs(dir: &Path, mode: &str) {
    fs::write(
        dir.join("q/Spec.tla"),
        "---- MODULE Spec ----\nInv == TRUE\n====\n",
    )
    .unwrap();
    fs::write(
        dir.join("q/Spec.cfg"),
        "SPECIFICATION Spec\nINVARIANT Inv\n",
    )
    .unwrap();
    fs::write(dir.join("q/mode.txt"), mode).unwrap();
}

fn input(dir: &Path, extra: &Value) -> Value {
    let mut req = json!({ "state_dir": dir, "now": "2026-12-11T00:00:01Z" });
    for (k, v) in extra.as_object().unwrap() {
        req[k] = v.clone();
    }
    req
}

fn run_with(dir: &Path, envs: &Envs, extra: Value) -> Value {
    call_with("run-checks", &input(dir, &extra), envs, "RunChecksOutput")
}

fn record(dir: &Path) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-tlc.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v
}

fn fake_run(prefix: &str, mode: &str, limit: u64) -> (PathBuf, Value, Runtime) {
    let dir = temp_dir(prefix);
    stage_inputs(&dir, mode);
    write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla", "q/mode.txt"], limit);
    let rt = tlc(&dir);
    let out = run_with(&dir, &rt.envs(), json!({}));
    (dir, out, rt)
}

#[test]
fn a_clean_tlc_run_is_a_success_without_the_clause_cutting_checks() {
    let (dir, out, rt) = fake_run("ok", "ok.out\n0\n", 30);
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["adapter"], json!("tlc"));
    let r = record(&dir);
    assert_eq!(r["payload"]["adapter"], json!("tlc"));
    assert_eq!(r["payload"]["verdict"], json!("成功"));
    assert!(r["payload"]["counterexample"].is_null());
    // sanity・変異が無いことを黙らず記録する
    let sc = &r["payload"]["performance"]["static_checks"];
    assert_eq!(sc["performed"], json!(false));
    assert!(sc["reason"].as_str().unwrap().contains("検出能力は未確認"));
    // 状態数を性能に残す
    assert_eq!(
        r["payload"]["performance"]["tlc"]["distinct_states"],
        json!(4)
    );
    // メモリの上限に当たらなかったことも記録する
    let performance = r["payload"]["performance"].as_object().unwrap();
    assert_eq!(performance.get("memory_limit_hit"), Some(&Value::Null));
    assert!(memory_finding(&out).is_none(), "{out}");
    // 作業ディレクトリは残さない
    assert!(
        !dir.join("work/tlc")
            .read_dir()
            .is_ok_and(|mut d| d.next().is_some())
    );
    rt.assert_settled("ok");
}

#[test]
fn a_violation_is_a_counterexample_with_the_trace_and_no_replay() {
    let (dir, out, _rt) = fake_run("viol", "inv.out\n12\n", 30);
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("反例"));
    let cx = &r["payload"]["counterexample"];
    assert_eq!(cx["status"], json!("TLC のトレース"));
    assert_eq!(cx["violated"], json!("Inv"));
    assert_eq!(cx["trace"].as_array().unwrap().len(), 4);
    assert_eq!(out["executed"][0]["verdict"], json!("反例"));
}

#[test]
fn an_unclassifiable_tlc_output_never_becomes_a_success() {
    // 終了コード 0 でも成功の message が無い出力と、違反の終了コードで違反の message が無い出力
    for (mode, tag) in [("inv.out\n0\n", "zero"), ("ok.out\n12\n", "twelve")] {
        let (dir, _, _rt) = fake_run(tag, mode, 30);
        let r = record(&dir);
        assert_eq!(r["payload"]["verdict"], json!("実行失敗"), "{tag}");
        assert!(
            r["payload"]["end"]["unreadable_output"] == json!(true),
            "{tag}"
        );
    }
    // 行き止まり・仕様の誤り・設定の誤りは違反でも成功でもない
    for (mode, tag) in [
        ("dead.out\n11\n", "dead"),
        ("syn.out\n150\n", "syn"),
        ("undef.out\n151\n", "undef"),
    ] {
        let (dir, _, _rt) = fake_run(tag, mode, 30);
        let r = record(&dir);
        assert_eq!(r["payload"]["verdict"], json!("実行失敗"), "{tag}");
        assert!(r["payload"]["counterexample"].is_null(), "{tag}");
    }
}

#[test]
fn the_per_check_tool_time_limit_stops_tlc_and_is_recorded_as_a_timeout() {
    let started = std::time::Instant::now();
    let (dir, out, rt) = fake_run("limit", "ok.out\n0\n20\n", 1);
    assert!(started.elapsed().as_secs() < 15, "上限で止めていない");
    rt.assert_settled("limit");
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("時間切れ"));
    assert_eq!(r["payload"]["end"]["time_limit_hit"], json!("道具"));
    assert_eq!(r["payload"]["end"]["tool_result"], json!("判定できない"));
    let findings = out["performance"]["findings"].to_string();
    assert!(findings.contains("finding-tool-time-limit"), "{findings}");
}

fn memory_finding(out: &Value) -> Option<&Value> {
    let findings = out["performance"]["findings"].as_array().unwrap();
    findings
        .iter()
        .find(|f| f["id"] == json!("finding-memory-limit"))
}

/// heap の枯渇は実行失敗になり、理由が検査の記録と findings に残る。終了コード 3 だけでは枯渇と記録しない。
#[test]
fn a_tlc_run_that_exhausts_its_heap_fails_and_records_the_memory_limit() {
    // limit_bytes は heap の値（4 GiB の 3/4）
    let hit = json!({ "detected_by": "道具", "limit_bytes": 3_221_225_472_u64 });
    for (tag, mode, expected) in [
        ("oom", "oom.out\n3\n", hit),
        ("exit3", "ok.out\n3\n", Value::Null),
    ] {
        let (dir, out, _rt) = fake_run(tag, mode, 30);
        let r = record(&dir);
        assert_eq!(r["payload"]["verdict"], json!("実行失敗"), "{tag}");
        assert!(r["payload"]["counterexample"].is_null(), "{tag}");
        let performance = r["payload"]["performance"].as_object().unwrap();
        assert_eq!(
            performance.get("memory_limit_hit"),
            Some(&expected),
            "{tag}"
        );
        // heap は入力で決まるので、流し直す印を付けない
        assert_eq!(r["payload"]["rerun"], Value::Null, "{tag}");
        let finding = memory_finding(&out);
        assert_eq!(finding.is_some(), !expected.is_null(), "{tag}: {out}");
        if let Some(f) = finding {
            assert!(f["evidence"].as_str().unwrap().contains("c-tlc"), "{f}");
        }
    }
}

#[test]
fn a_tlc_broken_by_its_container_is_marked_and_run_again() {
    let verdicts = ["実行失敗", "未実行", "未実行"];
    for ((rerun, key, value), verdict) in BROKEN.into_iter().zip(verdicts) {
        let dir = temp_dir(rerun);
        stage_inputs(&dir, "ok.out\n0\n");
        write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla", "q/mode.txt"], 30);
        let rt = tlc(&dir).set(key, value);
        run_with(&dir, &rt.envs(), json!({}));
        let p = record(&dir)["payload"].clone();
        assert_eq!(
            (&p["verdict"], &p["rerun"]),
            (&json!(verdict), &json!(rerun)),
            "{p}"
        );
        let hit = &p["performance"]["memory_limit_hit"]["detected_by"];
        let want = if rerun == "memory" {
            json!("実行側")
        } else {
            Value::Null
        };
        assert_eq!(*hit, want, "{p}");
        failure_of(&p);

        let out = run_with(&dir, &rt.unset(key).envs(), json!({}));
        assert_eq!(
            out["executed"][0]["verdict"],
            json!("成功"),
            "{rerun}: {out}"
        );
        assert_eq!(record(&dir)["payload"]["rerun"], Value::Null, "{rerun}");
    }
}

#[test]
fn inputs_that_cannot_make_a_tlc_job_are_skipped_with_a_reason() {
    let dir = temp_dir("nocfg");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/mode.txt"], 30);
    let rt = tlc(&dir);
    let out = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(out["executed"], json!([]));
    assert!(
        out["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains(".cfg")
    );
    assert!(!dir.join("out/checks/c-tlc.json").exists());
}

#[test]
fn without_the_image_the_check_is_not_run_and_no_other_verifier_takes_its_place() {
    let dir = temp_dir("noimage");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla", "q/mode.txt"], 30);
    // z3 の image はある
    let rt = Runtime::of(&dir, &[("z3", "echo unsat")]);
    let out = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(out["ok"], json!(false));
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("未実行"));
    assert_eq!(r["payload"]["adapter"], json!("tlc"));
    let reason = &r["payload"]["unavailable_reason"];
    assert_eq!(reason["code"], json!("dependency_missing"));
    let detail = reason["detail"].as_str().unwrap();
    assert!(detail.contains(r#"{"adapter":"tlc"}"#), "{detail}");
    assert!(rt.starts().is_empty(), "コンテナを起動した");
}

fn real_run(prefix: &str, cfg: &str) -> Option<(PathBuf, Value)> {
    let real = real_image("tlc")?;
    let dir = temp_dir(prefix).canonicalize().unwrap();
    let spec = Path::new(MANIFEST_DIR).join("../../../../tests/formal/prd-spec-split");
    for f in ["Reference.tla", "Env.tla", "Acceptance.tla"] {
        fs::copy(spec.join(f), dir.join("q").join(f)).unwrap();
    }
    fs::copy(fixture(cfg), dir.join("q/Reference.cfg")).unwrap();
    write_plan(
        &dir,
        &[
            "q/Reference.cfg",
            "q/Reference.tla",
            "q/Env.tla",
            "q/Acceptance.tla",
        ],
        120,
    );
    let v = run_with(&dir, &real.envs, json!({}));
    Some((dir, v))
}

#[test]
fn real_tlc_proves_the_shrunken_prd_spec_split_model() {
    let Some((dir, out)) = real_run("real-ok", "prd_small.cfg") else {
        return;
    };
    assert_eq!(out["ok"], json!(true), "{out}");
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("成功"), "{r}");
    assert!(
        r["payload"]["performance"]["tlc"]["distinct_states"]
            .as_u64()
            .unwrap()
            > 1000
    );
}

#[test]
fn real_tlc_finds_the_runs_bound_violation_with_a_trace() {
    let Some((dir, _)) = real_run("real-viol", "prd_viol.cfg") else {
        return;
    };
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("反例"), "{r}");
    let cx = &r["payload"]["counterexample"];
    assert_eq!(cx["violated"], json!("RunsBounded"));
    assert!(cx["trace"].as_array().unwrap().len() > 1);
}

/// `n` 要素の関数を初期状態に持つ仕様。TLC は 1 要素に 4 バイトの配列を先に取る。
fn big_spec(n: u32) -> String {
    format!(
        "---- MODULE Spec ----\nEXTENDS Naturals\nVARIABLE x\n\
         Init == x = [i \\in 1..{n} |-> 0]\n\
         Next == UNCHANGED x\nSpec == Init /\\ [][Next]_x\nInv == TRUE\n====\n"
    )
}

/// 終わらない仕様。
const ENDLESS: &str = "---- MODULE Spec ----\nEXTENDS Naturals\nVARIABLE x\n\
     Init == x = 0\nNext == x' = x + 1\nSpec == Init /\\ [][Next]_x\nInv == TRUE\n====\n";

#[test]
fn real_tlc_that_exhausts_its_heap_or_time_ends_as_the_fake_does() {
    let Some(real) = real_image("tlc") else {
        return;
    };
    let run = |label: &str, spec: &str, limit: u64| {
        let dir = temp_dir(label).canonicalize().unwrap();
        stage_inputs(&dir, "");
        fs::write(dir.join("q/Spec.tla"), spec).unwrap();
        write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla"], limit);
        run_with(&dir, &real.envs, json!({}));
        record(&dir)["payload"].clone()
    };
    // 4 GB の配列は 3 GiB の heap に入らない
    let heap = run("real-heap", &big_spec(1_000_000_000), 120);
    assert_eq!(heap["verdict"], json!("実行失敗"), "{heap}");
    let hit = &heap["performance"]["memory_limit_hit"];
    assert_eq!(hit["detected_by"], json!("道具"), "{heap}");
    assert_eq!(heap["rerun"], Value::Null, "{heap}");

    let endless = run("real-endless", ENDLESS, 5);
    assert_eq!(endless["verdict"], json!("時間切れ"), "{endless}");
    assert_eq!(endless["end"]["time_limit_hit"], json!("道具"), "{endless}");
    assert_eq!(endless["rerun"], Value::Null, "{endless}");
}

/// heap の上限より先にコンテナのメモリが尽きると、入口が記録に残す。`run-checks` の heap はコンテナの上限より小さく、
/// この終わり方を入力では起こせないので、入口を小さい上限で直接起動する。
#[test]
fn real_tlc_stopped_by_the_container_memory_leaves_a_record() {
    let Some(real) = real_image("tlc") else {
        return;
    };
    let dir = temp_dir("real-memory").canonicalize().unwrap();
    let work = dir.join("work");
    fs::create_dir_all(work.join("tmp")).unwrap();
    fs::write(work.join("Spec.tla"), big_spec(400_000_000)).unwrap();
    fs::write(work.join("Spec.cfg"), "SPECIFICATION Spec\nINVARIANT Inv\n").unwrap();
    let at = |rel: &str| work.join(rel).display().to_string();
    let (tmp, states) = (format!("-Djava.io.tmpdir={}", at("tmp")), at("states"));
    let (cfg, spec) = (at("Spec.cfg"), at("Spec.tla"));
    let tool = [
        "-XX:+UseParallelGC",
        "-Xmx3g",
        "-XX:+ExitOnOutOfMemoryError",
        &tmp,
        "-cp",
        "/opt/tla/tla2tools.jar",
        "tlc2.TLC",
        "-tool",
        "-workers",
        "1",
        "-metadir",
        &states,
        "-config",
        &cfg,
        &spec,
    ];
    let ended = real.launch(&dir, "536870912b", 300, &[], &tool);
    let killed: u64 = ended.finished["oom_kill"].parse().unwrap();
    assert!(killed >= 1, "{:?}", ended.finished);
    assert_eq!(ended.finished["timed_out"], "0");
    assert_ne!(ended.exit, Some(0));
}

/// 標準の経路: `plan-skeleton` の出力の検査をそのまま計画に載せ、`run-checks` に通す。
/// tla+ の性質の `.cfg` はモデルの `config_ref`、補助 `.tla` は `extra_refs` で検査の `input_refs` に届く。
#[test]
fn the_skeleton_output_runs_through_run_checks_with_the_models_config_ref() {
    let dir = temp_dir("skeleton");
    stage_inputs(&dir, "ok.out\n0\n");
    let skeleton = common::call(
        "plan-skeleton",
        &json!({
            "models": [{ "model_id": "m1", "formalism": "tla+", "properties": [{
                "id": "mp1", "inventory_property_ids": ["P1"], "query_ref": "q/Spec.tla",
                "config_ref": "q/Spec.cfg", "extra_refs": ["q/mode.txt"], "sanity": [] }] }],
            "targets": [{ "target_id": "mp1", "tool_time_limit_seconds": 30, "assumptions": [], "scope": "s" }],
            "excluded_property_ids": []
        }),
    );
    let check = skeleton["checks"][0].clone();
    assert_eq!(check["adapter"], json!("tlc"));
    assert_eq!(
        check["input_refs"],
        json!(["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"])
    );
    let refs: Vec<String> = serde_json::from_value(check["input_refs"].clone()).unwrap();
    let refs: Vec<&str> = refs.iter().map(String::as_str).collect();
    write_plan(&dir, &refs, 30);
    let mut plan: Value =
        serde_json::from_slice(&fs::read(dir.join("out/plan.json")).unwrap()).unwrap();
    plan["payload"]["checks"][0] = {
        let mut c = check;
        c["id"] = json!("c-tlc");
        c
    };
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec(&plan).unwrap(),
    )
    .unwrap();
    let rt = tlc(&dir);
    let out = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(out["executed"][0]["verdict"], json!("成功"), "{out}");
    assert_eq!(record(&dir)["payload"]["adapter"], json!("tlc"));
}

/// 計画段で、TLC の検査に .cfg や性質の補助の入力が届いていなければ欠陥にする（実行時の skipped に落とさない）。
#[test]
fn check_plan_rejects_a_tlc_check_without_its_cfg_or_extra_inputs() {
    let plan = |refs: Value| {
        json!({
            "plan": {
                    "selection": [{ "property_id": "p1",
                        "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                        "facts": { "kind": "safety", "state_space": "small", "certificate": "none", "smt_expressible": false },
                        "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                                    "reason_code": "finite-tlc", "reason": "x" } }],
                    "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                        "inventory_property_ids": ["p1"],
                        "adapter": "tlc", "input_refs": refs, "expected": "unsat",
                        "tool_time_limit_seconds": 30, "depends_on": [] }],
                    "sanity": [], "mutations": [] },
            "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"],
                "query_ref": "q/Spec.tla", "config_ref": "q/Spec.cfg", "extra_refs": ["q/Aux.tla"] }],
            "blocked": [], "eligible": ["p1"], "property_ids": ["p1"],
            "smt_files": { "q/Spec.tla": "MODULE Spec", "q/Spec.cfg": "SPECIFICATION Spec" }
        })
    };
    let keys = |v: &Value| -> Vec<String> {
        v["defects"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|d| d["key"].as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };
    // 別の cfg（照らしていない値）を載せる計画は、cfg が 1 つでも欠陥
    let other = common::call(
        "check-plan",
        &plan(json!(["q/Spec.tla", "q/Aux.tla", "q/Other.cfg"])),
    );
    assert!(
        keys(&other)
            .iter()
            .any(|x| x.starts_with("input-config:c1")),
        "{:?}",
        keys(&other)
    );
    let bad = common::call("check-plan", &plan(json!(["q/Spec.tla"])));
    let k = keys(&bad);
    assert!(k.iter().any(|x| x.starts_with("tlc-input:c1")), "{k:?}");
    assert!(k.iter().any(|x| x.starts_with("input-extra:c1")), "{k:?}");
    let good = common::call(
        "check-plan",
        &plan(json!(["q/Spec.tla", "q/Spec.cfg", "q/Aux.tla"])),
    );
    let k = keys(&good);
    assert!(
        !k.iter().any(|x| x.starts_with("tlc-input")
            || x.starts_with("input-extra")
            || x.starts_with("input-config")),
        "{k:?}"
    );
}

/// cfg と query_ref の名前が違えば、TLC は別の .tla を主に走らせるので、計画段で欠陥にする。
#[test]
fn check_plan_rejects_a_config_whose_name_differs_from_the_query() {
    let v = common::call(
        "check-plan",
        &json!({
            "plan": { "selection": [{ "property_id": "p1",
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                    "facts": { "kind": "safety", "state_space": "small", "certificate": "none", "smt_expressible": false },
                    "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                                "reason_code": "finite-tlc", "reason": "x" } }],
                "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                    "inventory_property_ids": ["p1"],
                    "adapter": "tlc", "input_refs": ["q/Ref.tla", "q/Env.cfg"], "expected": "unsat",
                    "tool_time_limit_seconds": 30, "depends_on": [] }],
                "sanity": [], "mutations": [] },
            "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"],
                "query_ref": "q/Ref.tla", "config_ref": "q/Env.cfg" }],
            "blocked": [], "eligible": ["p1"], "property_ids": ["p1"],
            "smt_files": { "q/Ref.tla": "MODULE Ref", "q/Env.cfg": "SPECIFICATION Spec" }
        }),
    );
    assert!(
        v["defects"].to_string().contains("tlc-main:c1"),
        "{}",
        v["defects"]
    );
}

/// 計画の cfg が、check-model が照らしたモデルの config_ref と違えば、TLC を走らせず skipped にする（別の cfg で成功を出さない）。
#[test]
fn a_cfg_other_than_the_models_config_ref_is_never_run() {
    let dir = temp_dir("othercfg");
    stage_inputs(&dir, "ok.out\n0\n");
    fs::write(dir.join("q/Other.cfg"), "SPECIFICATION Spec\n").unwrap();
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    // 計画の cfg だけを別のものへ差し替える（モデルの契約は Spec.cfg のまま）
    let mut plan: Value =
        serde_json::from_slice(&fs::read(dir.join("out/plan.json")).unwrap()).unwrap();
    plan["payload"]["checks"][0]["input_refs"] = json!(["q/Spec.tla", "q/Other.cfg", "q/mode.txt"]);
    fs::write(
        dir.join("out/plan.json"),
        serde_json::to_vec(&plan).unwrap(),
    )
    .unwrap();
    let rt = tlc(&dir);
    let out = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(out["executed"], json!([]), "{out}");
    assert!(
        out["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("モデルの契約"),
        "{out}"
    );
    assert!(!dir.join("out/checks/c-tlc.json").exists());
}

#[test]
fn check_model_rejects_a_tlc_config_whose_name_differs_from_the_query() {
    let files = json!({ "q/Ref.tla": "---- MODULE Ref ----\nInv == TRUE\nSpec == TRUE\n====\n",
                        "q/Env.cfg": "SPECIFICATION Spec\\nINVARIANT Inv\n".replace("\\n", "\n") });
    let out = common::call(
        "check-model",
        &json!({ "model": { "model_id": "m1", "formalism": "tla+", "properties": [
            { "id": "p1", "query_ref": "q/Ref.tla", "config_ref": "q/Env.cfg" }] }, "smt_files": files }),
    );
    assert!(
        out["defects"].to_string().contains("tla-config-name"),
        "{}",
        out["defects"]
    );
}

/// モデルの契約に性質（config_ref）が無い TLC の検査は、走らせず skipped にする（照らす正本が無い）。
#[test]
fn a_tlc_check_whose_property_is_not_in_the_model_contract_is_never_run() {
    let dir = temp_dir("nomodel");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    let rt = tlc(&dir);
    let out = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(out["executed"], json!([]), "{out}");
    assert!(
        out["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("out/models"),
        "{out}"
    );
}

/// models[].config_ref が無い tla+ の検査は、cfg の一致を照らせないので欠陥にする。
#[test]
fn check_plan_rejects_a_tlc_check_whose_model_has_no_config_ref() {
    let v = common::call(
        "check-plan",
        &json!({
            "plan": { "selection": [{ "property_id": "p1",
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "tlc" }],
                    "facts": { "kind": "safety", "state_space": "small", "certificate": "none", "smt_expressible": false },
                    "chosen": { "tool": "tlc", "formalism": "tla+", "guarantee": "範囲を限った検査",
                                "reason_code": "finite-tlc", "reason": "x" } }],
                "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                    "inventory_property_ids": ["p1"],
                    "adapter": "tlc", "input_refs": ["q/Ref.tla", "q/Ref.cfg"], "expected": "unsat",
                    "tool_time_limit_seconds": 30, "depends_on": [] }],
                "sanity": [], "mutations": [] },
            "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"], "query_ref": "q/Ref.tla" }],
            "blocked": [], "eligible": ["p1"], "property_ids": ["p1"],
            "smt_files": { "q/Ref.tla": "MODULE Ref", "q/Ref.cfg": "SPECIFICATION Spec" }
        }),
    );
    assert!(
        v["defects"].to_string().contains("tlc-config-missing:c1"),
        "{}",
        v["defects"]
    );
}

/// 既に成功の記録がある TLC の検査でも、モデルの契約の config_ref が変われば再利用せず skipped にする。
#[test]
fn a_recorded_success_is_not_reused_once_the_model_contract_changes() {
    let dir = temp_dir("reuse");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let rt = tlc(&dir);
    let first = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    // 計画と入力ファイルはそのまま、モデルの性質の config_ref だけを変える
    let path = dir.join("out/models/m1.json");
    let mut model: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    model["payload"]["properties"][0]["config_ref"] = json!("q/Other.cfg");
    fs::write(&path, serde_json::to_vec(&model).unwrap()).unwrap();
    let second = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert_eq!(second["executed"], json!([]), "{second}");
    assert!(
        second["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("モデルの契約"),
        "{second}"
    );
    // 古い成功の記録は残さない（status・集約が使わないように）
    assert!(!dir.join("out/checks/c-tlc.json").exists(), "{second}");
}

/// TLC が使えない環境でも、モデルの契約と合わない検査の古い成功は再利用されず、記録も残らない。
#[test]
fn a_stale_success_is_not_reused_when_tlc_is_unavailable_and_the_model_changed() {
    let dir = temp_dir("reuse_unavail");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let rt = tlc(&dir);
    let first = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    let path = dir.join("out/models/m1.json");
    let mut model: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    model["payload"]["properties"][0]["config_ref"] = json!("q/Other.cfg");
    fs::write(&path, serde_json::to_vec(&model).unwrap()).unwrap();
    let second = run_with(&dir, &absent(&dir), json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert_eq!(second["executed"][0]["verdict"], "未実行", "{second}");
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-tlc.json")).unwrap()).unwrap();
    assert_eq!(
        rec["payload"]["unavailable_reason"]["code"],
        json!("executable_not_found"),
        "{rec}"
    );
    assert!(!rec.to_string().contains("\"成功\""), "{rec}");
}

/// 契約に性質が無くなった検査の古い成功は、検証器の有無にかかわらず記録から消える（TLC があるとき）。
#[test]
fn a_stale_success_is_removed_when_the_model_no_longer_has_the_property() {
    let dir = temp_dir("noprop");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let rt = tlc(&dir);
    let first = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    let second = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert!(
        second["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("out/models"),
        "{second}"
    );
    assert!(!dir.join("out/checks/c-tlc.json").exists(), "{second}");
}

/// 同じ状況で TLC が無いときは、古い成功ではなく未実行の記録に置き換わる。
#[test]
fn a_stale_success_becomes_not_run_when_tlc_is_unavailable_and_the_property_is_gone() {
    let dir = temp_dir("noprop_unavail");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let rt = tlc(&dir);
    let first = run_with(&dir, &rt.envs(), json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    let second = run_with(&dir, &absent(&dir), json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert_eq!(second["executed"][0]["verdict"], "未実行", "{second}");
    let rec = fs::read_to_string(dir.join("out/checks/c-tlc.json")).unwrap();
    assert!(!rec.contains("\"成功\""), "{rec}");
}

/// 計画に 2 つの検査を持つ状態: `c-tlc`（モデル m1 の性質 mp1）と `c-other`（モデル m2 の性質 mp2）。入力は同じ。
struct Stage {
    dir: PathBuf,
    rt: Runtime,
}

impl Stage {
    fn new(prefix: &str) -> Self {
        let dir = temp_dir(prefix);
        stage_inputs(&dir, "ok.out\n0\n");
        write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
        edit(&dir.join("out/plan.json"), |plan| {
            let mut other = plan["payload"]["checks"][0].clone();
            other["id"] = json!("c-other");
            other["model_id"] = json!("m2");
            other["target_id"] = json!("mp2");
            plan["payload"]["checks"]
                .as_array_mut()
                .unwrap()
                .push(other);
        });
        let rt = tlc(&dir);
        let s = Self { dir, rt };
        s.add_model("m2.json", "m2", "mp2", "q/Spec");
        s
    }

    /// tla+ のモデルを足す。性質 `prop` は `<stem>.tla` と `<stem>.cfg` を指す。
    fn add_model(&self, file: &str, model_id: &str, prop: &str, stem: &str) {
        let path = self.dir.join("out/models").join(file);
        fs::copy(self.dir.join("out/models/m1.json"), &path).unwrap();
        edit(&path, |m| {
            m["payload"]["model_id"] = json!(model_id);
            m["payload"]["properties"] = json!([{ "id": prop,
                "query_ref": format!("{stem}.tla"), "config_ref": format!("{stem}.cfg"),
                "tla_property": "Inv" }]);
        });
    }

    /// `c-tlc` のモデルの契約だけを変え、計画の入力と食い違わせる。`c-other` は変わらない。
    fn break_contract(&self) {
        edit(&self.dir.join("out/models/m1.json"), |m| {
            m["payload"]["properties"][0]["config_ref"] = json!("q/Other.cfg");
        });
    }

    fn raw(&self, extra: Value) -> Output {
        let input = input(&self.dir, &extra).to_string();
        run_core(&["run-checks"], &input, &self.rt.envs())
    }

    fn run(&self, extra: Value) -> Value {
        run_with(&self.dir, &self.rt.envs(), extra)
    }

    /// 実行環境の無い環境で流す。
    fn run_without_tlc(&self, extra: Value) -> Value {
        run_with(&self.dir, &absent(&self.dir), extra)
    }

    /// `ids` だけを流して成功の記録を作る。
    fn succeed(&self, ids: &[&str]) {
        let out = self.run(json!({ "only_check_ids": ids }));
        let done = out["executed"].as_array().unwrap();
        assert_eq!(done.len(), ids.len(), "{out}");
        assert!(done.iter().all(|e| e["verdict"] == "成功"), "{out}");
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("out/checks/{id}.json"))
    }

    fn bytes(&self, id: &str) -> Vec<u8> {
        fs::read(self.record_path(id)).unwrap()
    }

    /// TLC を起こした回数。
    fn java_runs(&self) -> usize {
        fs::read_to_string(self.dir.join("java-runs")).map_or(0, |t| t.lines().count())
    }

    /// `status` の checks の `state` と `problems`。
    fn status(&self) -> (String, String) {
        let v = call("status", &json!({ "state_dir": self.dir }));
        let spaces = v["spaces"].as_array().unwrap();
        let checks = spaces.iter().find(|s| s["space"] == "checks").unwrap();
        (
            checks["state"].as_str().unwrap().to_string(),
            checks["problems"].to_string(),
        )
    }

    /// 今の入力から、`c-tlc` の記録が持つはずの指紋: 計画 → `model_id` が m1 の全モデル（名前順） → input_refs。
    fn digests(&self) -> Value {
        let mut models: Vec<String> = fs::read_dir(self.dir.join("out/models"))
            .unwrap()
            .map(|e| format!("out/models/{}", e.unwrap().file_name().to_string_lossy()))
            .filter(|rel| read(&self.dir.join(rel))["payload"]["model_id"] == "m1")
            .collect();
        models.sort();
        let plan = read(&self.dir.join("out/plan.json"));
        let refs = common::strs(&plan["payload"]["checks"][0]["input_refs"]);
        std::iter::once(("plan", "out/plan.json".to_string()))
            .chain(models.into_iter().chain(refs).map(|r| ("model", r)))
            .map(|(contract, path)| {
                let digest = sha256_bytes(&fs::read(self.dir.join(&path)).unwrap());
                json!({ "contract": contract, "path": path, "digest": digest })
            })
            .collect()
    }

    /// `c-tlc` の成功の記録の指紋を、今の入力のものへ書き換える。
    fn stamp_current_digests(&self) {
        edit(&self.record_path("c-tlc"), |r| {
            assert_eq!(r["payload"]["verdict"], json!("成功"));
            r["meta"]["input_digests"] = self.digests();
        });
    }
}

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn edit(path: &Path, change: impl FnOnce(&mut Value)) {
    let mut v = read(path);
    change(&mut v);
    fs::write(path, serde_json::to_vec_pretty(&v).unwrap()).unwrap();
}

/// `skipped` にあるその検査の理由。
fn skip_reason<'a>(out: &'a Value, id: &str) -> Option<&'a str> {
    let skipped = out["skipped"].as_array().unwrap();
    let s = skipped.iter().find(|s| s["check_id"] == id)?;
    s["reason"].as_str().filter(|r| !r.is_empty())
}

/// 古い記録を消せなければ、検査を 1 つも走らせずに止まる。
#[test]
fn a_stale_record_that_cannot_be_deleted_stops_the_run_before_any_check() {
    use std::os::unix::fs::PermissionsExt;
    let s = Stage::new("undeletable");
    s.succeed(&["c-tlc"]);
    s.break_contract();
    let (before, runs) = (s.bytes("c-tlc"), s.java_runs());
    let checks = s.dir.join("out/checks");
    fs::set_permissions(&checks, fs::Permissions::from_mode(0o555)).unwrap();
    // 記録の無い c-other は、止まらなければ流れる
    let out = s.raw(json!({}));
    fs::set_permissions(&checks, fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(s.java_runs(), runs, "止まらずに TLC を起こした");
    assert_eq!(out.code, Some(2), "{}", out.stdout);
    assert!(
        out.stderr.contains("out/checks/c-tlc.json"),
        "{}",
        out.stderr
    );
    assert_eq!(s.bytes("c-tlc"), before);
    assert_eq!(s.status().0, "stale");
}

/// モデルの一覧を読めないことを、モデルが無いことと取り違えて有効な記録を消さない。
#[test]
fn an_unreadable_models_directory_stops_the_run_and_keeps_the_valid_record() {
    use std::os::unix::fs::PermissionsExt;
    let s = Stage::new("models-unreadable");
    s.succeed(&["c-tlc"]);
    let (before, runs) = (s.bytes("c-tlc"), s.java_runs());
    let models = s.dir.join("out/models");
    fs::set_permissions(&models, fs::Permissions::from_mode(0o000)).unwrap();
    let out = s.raw(json!({}));
    fs::set_permissions(&models, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(s.record_path("c-tlc").exists(), "有効な記録を消した");
    assert_eq!(s.bytes("c-tlc"), before);
    assert_eq!(out.code, Some(2), "{}", out.stdout);
    assert!(out.stderr.contains("out/models"), "{}", out.stderr);
    assert_eq!(s.java_runs(), runs);
}

/// 別の実行がロックを持つ間は、古い記録を消さず、検査も走らせずに止まる。
#[test]
fn a_held_lock_stops_the_run_and_keeps_the_stale_record() {
    let s = Stage::new("locked");
    s.succeed(&["c-tlc"]);
    s.break_contract();
    let (before, runs) = (s.bytes("c-tlc"), s.java_runs());
    let lock = s.dir.join("state.lock");
    fs::write(&lock, format!("pid={}\n", std::process::id())).unwrap();
    let out = s.raw(json!({}));
    assert_eq!(s.java_runs(), runs, "止まらずに TLC を起こした");
    assert_eq!(out.code, Some(2), "{}", out.stdout);
    assert!(out.stderr.contains("c-tlc"), "{}", out.stderr);
    assert_eq!(s.bytes("c-tlc"), before);
    assert!(lock.exists(), "他の実行のロックを消した");
}

/// 消す記録が無ければロックは要らない。再利用だけの run は、ロック中でも通る。
#[test]
fn a_run_that_only_reuses_records_does_not_need_the_lock() {
    let s = Stage::new("lockfree");
    s.succeed(&["c-tlc", "c-other"]);
    let lock = format!("pid={}\n", std::process::id());
    fs::write(s.dir.join("state.lock"), lock).unwrap();
    let out = s.run(json!({}));
    assert_eq!(out["reused"], json!(["c-tlc", "c-other"]), "{out}");
}

/// 流す検査を絞っても、対象外の古い記録と壊れた記録は消え、`skipped` に出る。
#[test]
fn a_narrowed_run_still_deletes_stale_records_of_the_other_checks() {
    let garble = |s: &Stage| fs::write(s.record_path("c-tlc"), "{").unwrap();
    type Change<'a> = &'a dyn Fn(&Stage);
    let cases: [(&str, Change, Value); 3] = [
        (
            "ids",
            &Stage::break_contract,
            json!({ "only_check_ids": ["c-other"] }),
        ),
        (
            "adapter",
            &Stage::break_contract,
            json!({ "adapter": "z3" }),
        ),
        ("broken", &garble, json!({ "only_check_ids": ["c-other"] })),
    ];
    for (label, change, extra) in cases {
        let s = Stage::new(&format!("narrow-{label}"));
        s.succeed(&["c-tlc"]);
        change(&s);
        let out = s.run(extra);
        assert!(!s.record_path("c-tlc").exists(), "{label}: {out}");
        assert!(skip_reason(&out, "c-tlc").is_some(), "{label}: {out}");
        if label == "adapter" {
            // 対象外の adapter の検証器は探さない
            let probed = out["adapters"].as_array().unwrap();
            assert!(probed.iter().all(|a| a["adapter"] != "tlc"), "{out}");
        }
    }
}

/// 絞った run は、対象外の有効な記録に触れない。契約と食い違う検査の `未実行` も、今の入力の記録なら残す。
#[test]
fn a_narrowed_run_keeps_the_valid_records_of_the_other_checks() {
    for (label, broken, verdict) in [
        ("success", false, "成功"),
        ("not-run", false, "未実行"),
        ("refused", true, "未実行"),
    ] {
        let s = Stage::new(&format!("keep-{label}"));
        if broken {
            s.break_contract();
        }
        let only = json!({ "only_check_ids": ["c-tlc"] });
        if verdict == "未実行" {
            s.run_without_tlc(only);
        } else {
            s.run(only);
        }
        assert_eq!(record(&s.dir)["payload"]["verdict"], verdict, "{label}");
        let before = s.bytes("c-tlc");
        let out = s.run(json!({ "only_check_ids": ["c-other"] }));
        assert_eq!(s.bytes("c-tlc"), before, "{label}");
        assert_eq!(skip_reason(&out, "c-tlc"), None, "{label}: {out}");
    }
}

/// モデルの契約の cfg が変わり、計画の指す古い cfg も無くなった検査は、入力を読めなくても古い成功を残さない。
#[test]
fn a_success_is_deleted_when_its_old_cfg_is_gone_too() {
    let s = Stage::new("cfggone");
    s.succeed(&["c-tlc"]);
    s.break_contract();
    fs::remove_file(s.dir.join("q/Spec.cfg")).unwrap();
    let out = s.run(json!({ "only_check_ids": ["c-tlc"] }));
    assert!(!s.record_path("c-tlc").exists(), "{out}");
    assert!(skip_reason(&out, "c-tlc").is_some(), "{out}");
}

/// `check-model` の後で cfg・仕様・性質の名前が変わり、性質を検査しなくなった入力は流さず、前の成功も残さない（#390）。
#[test]
fn an_input_that_stopped_checking_the_property_after_check_model_is_never_run() {
    let cfg = "q/Spec.cfg";
    for (label, rel, text, reason) in [
        (
            "renamed",
            cfg,
            "SPECIFICATION Spec\nINVARIANT Other\n",
            "Inv が無い",
        ),
        (
            "extra",
            cfg,
            "SPECIFICATION Spec\nINVARIANT Inv Other\n",
            "Other も検査する",
        ),
        (
            "replaced",
            cfg,
            "SPECIFICATION Spec\nCONSTANT Inv = TRUE\nINVARIANT Inv\n",
            "置き換え",
        ),
        (
            "unread",
            cfg,
            "SPECIFICATION Spec\n;\nINVARIANT Inv\n",
            "受けない",
        ),
        (
            "undefined",
            "q/Spec.tla",
            "---- MODULE Spec ----\n====\n",
            "定義されていない",
        ),
    ] {
        let s = Stage::new(&format!("changed-{label}"));
        s.succeed(&["c-tlc"]);
        let runs = s.java_runs();
        fs::write(s.dir.join(rel), text).unwrap();
        // 照合の無い版が残した誤った成功と同じく、指紋は今の入力に合わせる（消す理由を照合だけにする）
        s.stamp_current_digests();
        let out = s.run(json!({ "only_check_ids": ["c-tlc"] }));
        assert_eq!(out["executed"], json!([]), "{label}: {out}");
        let skipped = skip_reason(&out, "c-tlc").unwrap_or_default();
        assert!(skipped.contains(reason), "{label}: {out}");
        assert_eq!(s.java_runs(), runs, "{label}");
        assert!(!s.record_path("c-tlc").exists(), "{label}: {out}");
    }

    let s = Stage::new("changed-name");
    edit(&s.dir.join("out/models/m1.json"), |m| {
        m["payload"]["properties"][0]
            .as_object_mut()
            .unwrap()
            .remove("tla_property");
    });
    let out = s.run(json!({ "only_check_ids": ["c-tlc"] }));
    let skipped = skip_reason(&out, "c-tlc").unwrap_or_default();
    assert!(skipped.contains("tla_property"), "{out}");
}

/// 切り替え前の TLC の記録は、流す対象の外でも、実行環境が無くても消える。
#[test]
fn a_tlc_record_from_before_the_image_is_removed() {
    for (label, change) in STALE {
        let s = Stage::new("before-image");
        s.succeed(&["c-tlc", "c-other"]);
        edit(&s.record_path("c-tlc"), |r| change(&mut r["payload"]));
        let out = s.run_without_tlc(json!({ "adapter": "z3" }));
        assert!(!s.record_path("c-tlc").exists(), "{label}: 消していない");
        assert!(skip_reason(&out, "c-tlc").is_some(), "{label}: {out}");
        assert!(
            s.record_path("c-other").exists(),
            "{label}: 今の image の記録を消した"
        );
    }
}

/// 別のモデルが同じ id の性質を持っても、計画の `model_id` の性質で判断する。
#[test]
fn the_same_property_id_in_another_model_does_not_change_the_result() {
    let s = Stage::new("samename");
    s.succeed(&["c-tlc"]);
    let before = s.bytes("c-tlc");
    s.add_model("m3.json", "m3", "mp1", "q/Other");
    let only = json!({ "only_check_ids": ["c-tlc"] });
    let out = s.run(only.clone());
    assert_eq!(out["reused"], json!(["c-tlc"]), "{out}");
    assert_eq!(s.bytes("c-tlc"), before);
    // 記録の無い状態から流しても成功する
    fs::remove_file(s.record_path("c-tlc")).unwrap();
    let out = s.run(only);
    assert_eq!(out["executed"][0]["verdict"], json!("成功"), "{out}");
}

/// 記録の指紋は、計画・同じ `model_id` のモデルの契約の全て・入力の順。下の食い違いのテストの対で、
/// 同じ作り方の記録は、契約と合っていれば再利用される。
#[test]
fn a_handwritten_success_with_the_current_digests_is_reused() {
    let s = Stage::new("handwritten");
    s.add_model("m0.json", "m1", "mp-unused", "q/Spec");
    s.succeed(&["c-tlc"]);
    assert_eq!(record(&s.dir)["meta"]["input_digests"], s.digests());
    // モデルを契約と合うまま変え、指紋を書き直す
    edit(&s.dir.join("out/models/m1.json"), |m| {
        m["meta"]["created_at"] = json!("2026-12-12T00:00:00Z");
    });
    s.stamp_current_digests();
    let out = s.run(json!({ "only_check_ids": ["c-tlc"] }));
    assert_eq!(out["reused"], json!(["c-tlc"]), "{out}");
}

/// 指紋が今の入力と同じでも、契約と食い違う検査の成功は使わず、残さない。
#[test]
fn a_success_that_contradicts_the_contract_is_dropped_even_with_the_current_digests() {
    for (label, has_tlc, only) in [
        ("tlc", true, "c-tlc"),
        ("no-tlc", false, "c-tlc"),
        ("narrowed", true, "c-other"),
    ] {
        let s = Stage::new(&format!("contradict-{label}"));
        s.succeed(&["c-tlc"]);
        s.break_contract();
        s.stamp_current_digests();
        let only = json!({ "only_check_ids": [only] });
        let out = if has_tlc {
            s.run(only)
        } else {
            s.run_without_tlc(only)
        };
        assert_eq!(out["reused"], json!([]), "{label}: {out}");
        if has_tlc {
            assert!(!s.record_path("c-tlc").exists(), "{label}: {out}");
            assert!(skip_reason(&out, "c-tlc").is_some(), "{label}: {out}");
        } else {
            let r = record(&s.dir);
            assert_eq!(r["payload"]["verdict"], json!("未実行"), "{label}");
            assert_eq!(
                r["payload"]["unavailable_reason"]["code"],
                json!("executable_not_found"),
                "{label}"
            );
        }
    }
}

/// 成功の直後の記録は fresh。モデル・入力のどちらが変わっても stale。stateDir の外を指す指紋は fresh にしない。
#[test]
fn status_follows_the_model_and_the_inputs_of_a_tlc_record() {
    let s = Stage::new("status");
    s.succeed(&["c-tlc", "c-other"]);
    let (state, problems) = s.status();
    assert_eq!(state, "fresh", "{problems}");

    let good = s.bytes("c-tlc");
    let outside = s.dir.with_extension("outside");
    fs::write(&outside, "x").unwrap();
    let name = outside.file_name().unwrap().to_str().unwrap();
    for path in [format!("../{name}"), outside.display().to_string()] {
        edit(&s.record_path("c-tlc"), |r| {
            r["meta"]["input_digests"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "contract": "model", "path": path, "digest": sha256_bytes(b"x") }));
        });
        assert_ne!(s.status().0, "fresh", "{path}");
        fs::write(s.record_path("c-tlc"), &good).unwrap();
    }

    for rel in ["out/models/m1.json", "q/Spec.cfg"] {
        let before = fs::read(s.dir.join(rel)).unwrap();
        fs::write(s.dir.join(rel), [&before[..], b"\n"].concat()).unwrap();
        let (state, problems) = s.status();
        assert_eq!(state, "stale", "{rel}");
        assert!(problems.contains(rel), "{rel}: {problems}");
        fs::write(s.dir.join(rel), before).unwrap();
    }
}
