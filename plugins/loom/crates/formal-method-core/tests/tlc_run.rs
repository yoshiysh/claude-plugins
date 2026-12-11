//! #383: TLC の実行 adapter を `run-checks` に通す。偽の java（実物の TLC の出力を返す）で、実行体の見つけ方・
//! 作業ディレクトリ・分類・反例・時間の上限を決定的に確かめ、実物の TLC があれば同じ経路を実物でも流す。
mod common;

use common::{MANIFEST_DIR, assert_conforms, run_env};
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
            "properties": [{ "id": "mp1", "query_ref": query, "config_ref": cfg }] }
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

#[cfg(unix)]
fn make_executable(p: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let mut perm = fs::metadata(p).unwrap().permissions();
    perm.set_mode(0o755);
    fs::set_permissions(p, perm).unwrap();
}

/// 偽の java。`-version` には版を返し、TLC の起動には、作業ディレクトリの `mode.txt` の指す出力と終了コードを返す。
/// `mode.txt` の 1 行目が出力の fixture 名、2 行目が終了コード、3 行目（任意）が待つ秒数。
#[cfg(unix)]
fn fake_java(dir: &Path) -> PathBuf {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let java = bin.join("java");
    let script = format!(
        "#!/bin/sh\n\
         for a in \"$@\"; do [ \"$a\" = -version ] && {{ echo 'openjdk version \"17.0.9\" 2023-10-17' >&2; exit 0; }}; done\n\
         while [ $# -gt 0 ]; do [ \"$1\" = -config ] && cfg=\"$2\"; shift; done\n\
         d=$(dirname \"$cfg\")\n\
         {{ read out; read code; read wait; }} < \"$d/mode.txt\"\n\
         [ -n \"$wait\" ] && sleep \"$wait\"\n\
         cat \"{}/$out\"\n\
         exit \"$code\"\n",
        fixture("").display()
    );
    fs::write(&java, script).unwrap();
    make_executable(&java);
    java
}

fn stage_inputs(dir: &Path, mode: &str) {
    fs::write(dir.join("q/Spec.tla"), "---- MODULE Spec ----\n====\n").unwrap();
    fs::write(
        dir.join("q/Spec.cfg"),
        "SPECIFICATION Spec\nINVARIANT Inv\n",
    )
    .unwrap();
    fs::write(dir.join("q/mode.txt"), mode).unwrap();
}

fn run_with(dir: &Path, java: &Path, jar: &Path, extra: Value) -> Value {
    let mut req = json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-11T00:00:01Z" });
    for (k, v) in extra.as_object().unwrap() {
        req[k] = v.clone();
    }
    let bin = java.parent().unwrap().to_string_lossy().to_string();
    let j = jar.to_string_lossy().to_string();
    let out = run_env(
        &["run-checks"],
        &req.to_string(),
        &[
            ("PATH", &bin),
            ("HOME", &bin),
            ("TLA2TOOLS", &j),
            ("JAVA", ""),
            ("ELAN_HOME", ""),
        ],
    );
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, "RunChecksOutput");
    v
}

fn record(dir: &Path) -> Value {
    let v: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-tlc.json")).unwrap()).unwrap();
    assert_conforms(&v, "ContractChecks");
    v
}

fn fake_run(prefix: &str, mode: &str, limit: u64) -> (PathBuf, Value) {
    let dir = temp_dir(prefix);
    stage_inputs(&dir, mode);
    write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla", "q/mode.txt"], limit);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let out = run_with(&dir, &java, &jar, json!({}));
    (dir, out)
}

#[cfg(unix)]
#[test]
fn a_clean_tlc_run_is_a_success_without_the_clause_cutting_checks() {
    let (dir, out) = fake_run("ok", "ok.out\n0\n", 30);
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
    // 作業ディレクトリは残さない
    assert!(
        !dir.join("work/tlc")
            .read_dir()
            .is_ok_and(|mut d| d.next().is_some())
    );
}

#[cfg(unix)]
#[test]
fn a_violation_is_a_counterexample_with_the_trace_and_no_replay() {
    let (dir, out) = fake_run("viol", "inv.out\n12\n", 30);
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("反例"));
    let cx = &r["payload"]["counterexample"];
    assert_eq!(cx["status"], json!("TLC のトレース"));
    assert_eq!(cx["violated"], json!("Inv"));
    assert_eq!(cx["trace"].as_array().unwrap().len(), 4);
    assert_eq!(out["executed"][0]["verdict"], json!("反例"));
}

#[cfg(unix)]
#[test]
fn an_unclassifiable_tlc_output_never_becomes_a_success() {
    // 終了コード 0 でも成功の message が無い出力と、違反の終了コードで違反の message が無い出力
    for (mode, tag) in [("inv.out\n0\n", "zero"), ("ok.out\n12\n", "twelve")] {
        let (dir, _) = fake_run(tag, mode, 30);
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
        let (dir, _) = fake_run(tag, mode, 30);
        let r = record(&dir);
        assert_eq!(r["payload"]["verdict"], json!("実行失敗"), "{tag}");
        assert!(r["payload"]["counterexample"].is_null(), "{tag}");
    }
}

#[cfg(unix)]
#[test]
fn the_per_check_tool_time_limit_stops_tlc_and_is_recorded_as_a_timeout() {
    let started = std::time::Instant::now();
    let (dir, out) = fake_run("limit", "ok.out\n0\n20\n", 1);
    assert!(started.elapsed().as_secs() < 15, "上限で止めていない");
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("時間切れ"));
    assert_eq!(r["payload"]["end"]["time_limit_hit"], json!("道具"));
    assert_eq!(r["payload"]["end"]["tool_result"], json!("判定できない"));
    let findings = out["performance"]["findings"].to_string();
    assert!(findings.contains("finding-tool-time-limit"), "{findings}");
}

#[cfg(unix)]
#[test]
fn inputs_that_cannot_make_a_tlc_job_are_skipped_with_a_reason() {
    let dir = temp_dir("nocfg");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let out = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(out["executed"], json!([]));
    assert!(
        out["skipped"][0]["reason"]
            .as_str()
            .unwrap()
            .contains(".cfg")
    );
    assert!(!dir.join("out/checks/c-tlc.json").exists());
}

#[cfg(unix)]
#[test]
fn without_the_jar_the_check_is_not_run_and_no_other_verifier_takes_its_place() {
    let dir = temp_dir("nojar");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.cfg", "q/Spec.tla", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    // java はあるが jar が無い（TLA2TOOLS が存在しない場所）
    let out = run_with(&dir, &java, &dir.join("absent.jar"), json!({}));
    assert_eq!(out["ok"], json!(false));
    let r = record(&dir);
    assert_eq!(r["payload"]["verdict"], json!("未実行"));
    assert_eq!(r["payload"]["adapter"], json!("tlc"));
    assert_eq!(
        r["payload"]["unavailable_reason"]["code"],
        json!("executable_not_found")
    );
}

/// 実物の TLC。jar と java が見つかる環境だけで流す（CI に TLC が無くても通す。無いときは理由を出して飛ばす）。
fn real_tlc() -> Option<(PathBuf, PathBuf)> {
    let jar = std::env::var_os("TLA2TOOLS")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|h| Path::new(&h).join(".local/share/tla/tla2tools.jar"))
        })?;
    if !jar.is_file() {
        return None;
    }
    let java = [
        "/usr/bin/java",
        "/opt/homebrew/bin/java",
        "/usr/local/bin/java",
    ]
    .iter()
    .map(PathBuf::from)
    .find(|p| p.is_file())?;
    Some((java, jar))
}

fn real_run(prefix: &str, cfg: &str) -> Option<(PathBuf, Value)> {
    let Some((java, jar)) = real_tlc() else {
        eprintln!("SKIP {prefix}: TLC（java と tla2tools.jar）がこの環境に無い");
        return None;
    };
    let dir = temp_dir(prefix);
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
    let out = run_env(
        &["run-checks"],
        &json!({ "state_dir": dir.to_string_lossy(), "now": "2026-12-11T00:00:01Z" }).to_string(),
        &[
            ("PATH", &java.parent().unwrap().to_string_lossy()),
            ("TLA2TOOLS", &jar.to_string_lossy()),
            ("JAVA", &java.to_string_lossy()),
        ],
    );
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, "RunChecksOutput");
    Some((dir, v))
}

#[cfg(unix)]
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

#[cfg(unix)]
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

/// 標準の経路: `plan-skeleton` の出力の検査をそのまま計画に載せ、`run-checks` に通す。
/// tla+ の性質の `.cfg` はモデルの `config_ref`、補助 `.tla` は `extra_refs` で検査の `input_refs` に届く。
#[cfg(unix)]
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
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let out = run_with(&dir, &java, &jar, json!({}));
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
#[cfg(unix)]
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
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let out = run_with(&dir, &java, &jar, json!({}));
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
#[cfg(unix)]
#[test]
fn a_tlc_check_whose_property_is_not_in_the_model_contract_is_never_run() {
    let dir = temp_dir("nomodel");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let out = run_with(&dir, &java, &jar, json!({}));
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
#[cfg(unix)]
#[test]
fn a_recorded_success_is_not_reused_once_the_model_contract_changes() {
    let dir = temp_dir("reuse");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let first = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    // 計画と入力ファイルはそのまま、モデルの性質の config_ref だけを変える
    let path = dir.join("out/models/m1.json");
    let mut model: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    model["payload"]["properties"][0]["config_ref"] = json!("q/Other.cfg");
    fs::write(&path, serde_json::to_vec(&model).unwrap()).unwrap();
    let second = run_with(&dir, &java, &jar, json!({}));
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
#[cfg(unix)]
#[test]
fn a_stale_success_is_not_reused_when_tlc_is_unavailable_and_the_model_changed() {
    let dir = temp_dir("reuse_unavail");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let first = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    let path = dir.join("out/models/m1.json");
    let mut model: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    model["payload"]["properties"][0]["config_ref"] = json!("q/Other.cfg");
    fs::write(&path, serde_json::to_vec(&model).unwrap()).unwrap();
    fs::remove_file(&jar).unwrap();
    let second = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert_eq!(second["executed"][0]["verdict"], "未実行", "{second}");
    let rec: Value =
        serde_json::from_slice(&fs::read(dir.join("out/checks/c-tlc.json")).unwrap()).unwrap();
    assert!(
        rec["payload"].to_string().contains("未実行")
            || rec.to_string().contains("unavailable_reason"),
        "古い成功が残ってはならない: {rec}"
    );
    assert!(!rec.to_string().contains("\"成功\""), "{rec}");
}

/// 契約に性質が無くなった検査の古い成功は、検証器の有無にかかわらず記録から消える（TLC があるとき）。
#[cfg(unix)]
#[test]
fn a_stale_success_is_removed_when_the_model_no_longer_has_the_property() {
    let dir = temp_dir("noprop");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let first = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    let second = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert!(
        second["skipped"][0]["reason"].as_str().is_some(),
        "{second}"
    );
    assert!(!dir.join("out/checks/c-tlc.json").exists(), "{second}");
}

/// 同じ状況で TLC が無いときは、古い成功ではなく未実行の記録に置き換わる。
#[cfg(unix)]
#[test]
fn a_stale_success_becomes_not_run_when_tlc_is_unavailable_and_the_property_is_gone() {
    let dir = temp_dir("noprop_unavail");
    stage_inputs(&dir, "ok.out\n0\n");
    write_plan(&dir, &["q/Spec.tla", "q/Spec.cfg", "q/mode.txt"], 30);
    let java = fake_java(&dir);
    let jar = dir.join("tla2tools.jar");
    fs::write(&jar, b"PK").unwrap();
    let first = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(first["executed"].as_array().unwrap().len(), 1, "{first}");
    fs::remove_file(dir.join("out/models/m1.json")).unwrap();
    fs::remove_file(&jar).unwrap();
    let second = run_with(&dir, &java, &jar, json!({}));
    assert_eq!(second["reused"], json!([]), "{second}");
    assert_eq!(second["executed"][0]["verdict"], "未実行", "{second}");
    let rec = fs::read_to_string(dir.join("out/checks/c-tlc.json")).unwrap();
    assert!(!rec.contains("\"成功\""), "{rec}");
}
