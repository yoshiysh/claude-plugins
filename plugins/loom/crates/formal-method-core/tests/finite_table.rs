//! #530: 有限の状態・入力・許可条件の表を、fm-model が渡す形のモデルとして既存の経路
//! （`check-model` → `select-method` → `plan-skeleton` → `run-checks` → `aggregate`）へ流す。
//! 表の写し誤り（許されるが到達できない組・遷移先の競合・禁止と重なる遷移）が反例になり、
//! 人が直した表では解消することを確かめる。どちらを正とするかは決めず、直した表は人が書いた別の例である。
//! z3 は PATH にある手元の実行体を偽のコンテナ実行環境から起動し、無ければその検査を飛ばす。
//! 記録の `container` 欄は偽の実行環境の値で、`containers/tools.json` が固定する版の image で流した証拠ではない。
#![cfg(unix)]
mod common;
#[allow(dead_code)]
#[path = "common/potential.rs"]
mod potential;

use common::container::{RealImage, Runtime, absent};
use common::{MANIFEST_DIR, assert_conforms, call, temp_path};
use potential::Stage;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

const PROPERTIES: [&str; 3] = ["reach", "unique", "forbid"];

/// 反例の記録の証人で、`symbol` に z3 が与えた値。再現の確認まで済んだ証人だけを読む。
fn witness(record: &Value, symbol: &str) -> String {
    let ce = &record["counterexample"];
    assert_eq!(ce["status"], json!("再現確認済み"), "{record}");
    let asserts = ce["witness"]["asserts"].as_array().unwrap();
    let hit = asserts.iter().find(|a| a["symbol"] == symbol);
    let hit = hit.unwrap_or_else(|| panic!("証人に {symbol} が無い: {record}"));
    hit["term"].as_str().unwrap().to_string()
}

/// 置いた model.json と query は、隣の `gen.py` が表から書き出したものと 1 文字も違わない。
/// 表を直したのに query が追従しない食い違いを、z3 を流す前に見つける。
#[test]
fn the_fixtures_are_what_the_generator_writes() {
    let root = Path::new(MANIFEST_DIR).join("tests/fixtures/finite-table");
    let out = temp_path("finite-gen");
    let status = std::process::Command::new("python3")
        .arg("-I")
        .arg(root.join("gen.py"))
        .arg(&out)
        .status();
    let Ok(status) = status else {
        eprintln!("python3 が無いので、生成器との照合を飛ばす");
        return;
    };
    assert!(status.success());
    for variant in ["flawed", "fixed"] {
        let mut files = vec!["model.json".to_string()];
        files.extend(PROPERTIES.iter().map(|p| format!("q/{p}.smt2")));
        for f in files {
            let want = fs::read_to_string(out.join(variant).join(&f)).unwrap();
            let got = fs::read_to_string(root.join(variant).join(&f)).unwrap();
            assert!(got == want, "{variant}/{f} が gen.py の出力と違う");
        }
    }
}

fn fixture_dir(variant: &str) -> PathBuf {
    Path::new(MANIFEST_DIR)
        .join("tests/fixtures/finite-table")
        .join(variant)
}

fn model(variant: &str) -> Value {
    let bytes = fs::read(fixture_dir(variant).join("model.json")).unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

/// モデルの `query_ref` ごとの本文。
fn queries(variant: &str) -> Vec<(String, String)> {
    let m = model(variant);
    let props = m["properties"].as_array().unwrap();
    props
        .iter()
        .map(|p| {
            let r = p["query_ref"].as_str().unwrap().to_string();
            let file = Path::new(&r).file_name().unwrap();
            let text = fs::read_to_string(fixture_dir(variant).join("q").join(file)).unwrap();
            (r, text)
        })
        .collect()
}

fn check_model(variant: &str) -> Value {
    let files: serde_json::Map<String, Value> = queries(variant)
        .into_iter()
        .map(|(r, t)| (r, json!(t)))
        .collect();
    let out = call(
        "check-model",
        &json!({ "model": model(variant), "smt_files": files }),
    );
    assert_conforms(&out, "CheckModelOutput");
    out
}

fn cell<'a>(out: &'a Value, state: &str, event: &str) -> &'a Value {
    let cells = out["combinations"]["cells"].as_array().unwrap();
    cells
        .iter()
        .find(|c| c["state"] == state && c["event"] == event)
        .unwrap_or_else(|| panic!("組 ({state}, {event}) が無い: {out}"))
}

/// 原文 `source.md` が定める ID。
fn source_ids() -> BTreeSet<String> {
    let path = Path::new(MANIFEST_DIR).join("tests/fixtures/finite-table/source.md");
    let text = fs::read_to_string(path).unwrap();
    text.lines()
        .filter_map(|l| l.strip_prefix("- "))
        .filter_map(|l| l.split(':').next())
        .map(String::from)
        .collect()
}

#[test]
fn the_models_keep_the_source_ids() {
    let known = source_ids();
    for variant in ["flawed", "fixed"] {
        let m = model(variant);
        let sm = &m["state_machine"];
        let mut used = BTreeSet::new();
        for t in sm["transitions"].as_array().unwrap() {
            used.extend(common::strs(&t["source_ids"]));
        }
        for f in sm["forbidden"].as_array().unwrap() {
            used.extend(common::strs(&f["source_ids"]));
        }
        for p in m["properties"].as_array().unwrap() {
            used.extend(common::strs(&p["inventory_property_ids"]));
        }
        let unknown: Vec<_> = used.difference(&known).collect();
        assert!(unknown.is_empty(), "{variant}: 原文に無い ID {unknown:?}");
        let reqs: BTreeSet<_> = known
            .iter()
            .filter(|i| i.starts_with("REQ-"))
            .cloned()
            .collect();
        let missing: Vec<_> = reqs.difference(&used).collect();
        assert!(missing.is_empty(), "{variant}: 運ばれない要求 {missing:?}");
    }
}

/// 表の分類は遷移のある組を `許される` にするので、禁止と重なる T7 は分類だけでは見えない。
/// その組は SMT の性質 `forbid` が確かめる。
#[test]
fn check_model_accepts_both_tables_but_does_not_see_the_forbidden_overlap() {
    let flawed = check_model("flawed");
    assert_eq!(flawed["ok"], json!(true), "{flawed}");
    let overlap = cell(&flawed, "Done", "start");
    assert_eq!(overlap["class"], json!("許される"), "{overlap}");
    assert_eq!(overlap["transition_ids"], json!(["T7"]), "{overlap}");
    // 競合する 2 つの遷移は同じ組に並ぶだけで、欠陥にはならない
    let conflict = cell(&flawed, "Running", "finish");
    assert_eq!(
        conflict["transition_ids"],
        json!(["T4", "T5"]),
        "{conflict}"
    );
    // 許される組の分類は到達できるかを見ない
    assert_eq!(cell(&flawed, "Held", "release")["class"], json!("許される"));

    let fixed = check_model("fixed");
    assert_eq!(fixed["ok"], json!(true), "{fixed}");
    let forbidden = cell(&fixed, "Done", "start");
    assert_eq!(forbidden["class"], json!("禁止された"), "{forbidden}");
    assert_eq!(
        forbidden["grounds"],
        json!("禁止の出所 REQ-6"),
        "{forbidden}"
    );
}

/// 有限にできない表（上界の無い計数）は手法を選ばず、理由を返す。
#[test]
fn an_unbounded_table_is_out_of_scope_with_a_reason() {
    let input = json!({ "properties": [
        { "id": "reach", "kind": "safety", "state_space": "small", "certificate": "none",
          "smt_expressible": true },
        { "id": "counter", "kind": "safety", "state_space": "unbounded", "certificate": "none",
          "smt_expressible": true } ] });
    let out = call("select-method", &input);
    assert_conforms(&out, "SelectMethodOutput");
    let [finite, unbounded] = out["selections"].as_array().unwrap().as_slice() else {
        panic!("{out}");
    };
    assert_eq!(finite["adapter"], json!("z3"), "{out}");
    assert_eq!(finite["guarantee"], json!("範囲を限った検査"), "{out}");
    assert_eq!(unbounded["formalism"], json!(null), "{out}");
    assert_eq!(
        unbounded["reason_code"],
        json!("unbounded-needs-certificate"),
        "{out}"
    );
}

/// fm-plan が `select-method` と `plan-skeleton` で作る計画。仮定 ASM-1 と展開の段数を対象に残す。
fn plan(variant: &str) -> Value {
    let m = model(variant);
    let props = m["properties"].as_array().unwrap();
    let facts = json!({ "kind": "safety", "state_space": "small", "certificate": "none",
        "smt_expressible": true });
    let mut selection = Vec::new();
    let mut summaries = Vec::new();
    let mut targets = Vec::new();
    for p in props {
        let mut f = facts.clone();
        f["id"] = p["id"].clone();
        let chosen = call("select-method", &json!({ "properties": [f] }));
        let s = &chosen["selections"][0];
        selection.push(json!({ "property_id": p["id"], "facts": facts,
            "candidates": [{ "role": "検証器", "name": "z3" }],
            "chosen": { "tool": s["adapter"], "formalism": s["formalism"],
                "guarantee": s["guarantee"], "reason_code": s["reason_code"],
                "reason": "有限の表を状態数の段まで展開して確かめる" } }));
        summaries.push(
            json!({ "id": p["id"], "inventory_property_ids": p["inventory_property_ids"],
            "query_ref": p["query_ref"], "sanity": [] }),
        );
        targets.push(json!({ "target_id": p["id"], "tool_time_limit_seconds": 30,
            "assumptions": ["ASM-1: 入力 n は 0 以上 2 以下", "展開は状態数 - 1 = 4 段"],
            "scope": "表の 5 状態・6 出来事と ASM-1 の入力" }));
    }
    let skeleton = call(
        "plan-skeleton",
        &json!({ "models": [{ "model_id": m["model_id"], "formalism": "smt-lib",
            "properties": summaries }], "partitions": null, "excluded_property_ids": [],
            "targets": targets }),
    );
    json!({ "selection": selection, "checks": skeleton["checks"],
        "sanity": skeleton["sanity"], "mutations": [] })
}

fn place(stage: &Stage, variant: &str) {
    stage.put_model(&model(variant));
    for (r, text) in queries(variant) {
        stage.put(&r, &text);
    }
    stage.put_plan(&plan(variant));
}

fn check_id(property: &str) -> String {
    format!("prop-{property}")
}

/// 手元の z3 を道具にした偽のコンテナ実行環境。無ければ `None`。
fn local_z3(dir: &Path) -> Option<(Runtime, RealImage)> {
    let path = std::env::var_os("PATH")?;
    let z3 = std::env::split_paths(&path)
        .map(|d| d.join("z3"))
        .find(|p| p.is_file())?;
    let rt = Runtime::of(dir, &[("z3", &format!("exec '{}' \"$@\"", z3.display()))]);
    let image = RealImage {
        runtime: rt.exe.clone(),
        image: String::new(),
        envs: rt.envs(),
    };
    Some((rt, image))
}

/// 原文の要求ごとに、その ID を運ぶ検査の記録の判定を `aggregate` へ渡す（router の段 8 と同じ写し方）。
fn aggregate(stage: &Stage, variant: &str, records: &[Value]) -> Value {
    let m = model(variant);
    let mut by_req: std::collections::BTreeMap<String, Vec<String>> = Default::default();
    for (prop, record) in m["properties"].as_array().unwrap().iter().zip(records) {
        assert_eq!(
            record["check_id"],
            json!(check_id(prop["id"].as_str().unwrap()))
        );
        for req in common::strs(&prop["inventory_property_ids"]) {
            let verdict = record["verdict"].as_str().unwrap().to_string();
            by_req.entry(req).or_default().push(verdict);
        }
    }
    let rows: Vec<(String, Vec<&str>)> = by_req
        .iter()
        .map(|(k, v)| (k.clone(), v.iter().map(String::as_str).collect()))
        .collect();
    let rows: Vec<(&str, &[&str])> = rows
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_slice()))
        .collect();
    let mut input = stage.aggregate_input(&rows);
    let verdicts: Vec<&str> = records
        .iter()
        .map(|r| r["verdict"].as_str().unwrap())
        .collect();
    input["has_counterexample"] = json!(verdicts.contains(&"反例"));
    let unrunnable = records.iter().any(|r| !r["unavailable_reason"].is_null());
    input["has_unrunnable"] = json!(unrunnable);
    common::write_inventory(stage.dir.as_path(), input["properties"].as_array().unwrap());
    let out = call("aggregate", &input);
    assert_conforms(&out, "AggregateOutput");
    out
}

/// 集約の性質ごとの判定（性質の id → 判定）。
fn verdicts_of(out: &Value) -> Vec<(String, Value)> {
    let props = out["properties"].as_array().unwrap();
    props
        .iter()
        .map(|p| (p["id"].as_str().unwrap().to_string(), p["verdict"].clone()))
        .collect()
}

fn run_variant(label: &str, variant: &str) -> Option<(Stage, Vec<Value>)> {
    let dir = temp_path(label);
    fs::create_dir_all(&dir).unwrap();
    let Some((_rt, z3)) = local_z3(&dir) else {
        eprintln!("PATH に z3 が無いので、{label} を飛ばす");
        return None;
    };
    let stage = Stage::real(label, &z3);
    place(&stage, variant);
    stage.run(json!({}));
    let records = PROPERTIES
        .iter()
        .map(|p| stage.record(&check_id(p)))
        .collect();
    Some((stage, records))
}

/// 計画の検査が、原文の ID と仮定 ASM-1 をそのまま運ぶ。
#[test]
fn the_plan_carries_the_source_ids_and_the_assumption() {
    for variant in ["flawed", "fixed"] {
        let m = model(variant);
        let p = plan(variant);
        for prop in m["properties"].as_array().unwrap() {
            let id = check_id(prop["id"].as_str().unwrap());
            let checks = p["checks"].as_array().unwrap();
            let c = checks
                .iter()
                .find(|c| c["id"] == id.as_str())
                .unwrap_or_else(|| panic!("{p}"));
            assert_eq!(
                c["inventory_property_ids"], prop["inventory_property_ids"],
                "{c}"
            );
            assert_eq!(c["adapter"], json!("z3"), "{c}");
            let asm = c["assumptions"].to_string();
            assert!(asm.contains("ASM-1"), "{c}");
        }
    }
}

#[test]
fn local_z3_finds_the_three_table_errors_and_the_fixed_table_resolves_them() {
    let Some((flawed, records)) = run_variant("finite-flawed", "flawed") else {
        return;
    };
    for (p, r) in PROPERTIES.iter().zip(&records) {
        assert_eq!(r["verdict"], json!("反例"), "{p}: {r}");
    }
    // 到達できない組: Held は 4 段で到達せず、T6 自体は条件を満たしうる
    let reach = &records[0];
    assert_eq!(witness(reach, "r4_Held"), "false", "{reach}");
    assert_eq!(witness(reach, "e_T6"), "true", "{reach}");
    assert_eq!(witness(reach, "r4_Paused"), "true", "{reach}");
    // 遷移先の競合: ASM-1 の範囲の n で T4（Done）と T5（Paused）が同時に許される
    let unique = &records[1];
    assert_eq!(witness(unique, "g_T4"), "true", "{unique}");
    assert_eq!(witness(unique, "g_T5"), "true", "{unique}");
    assert!(
        ["1", "2"].contains(&witness(unique, "n").as_str()),
        "{unique}"
    );
    // 禁止と重なる遷移: 到達できる Done で T7 が許される
    let forbid = &records[2];
    assert_eq!(witness(forbid, "r4_Done"), "true", "{forbid}");
    assert_eq!(witness(forbid, "e_T7"), "true", "{forbid}");
    let out = aggregate(&flawed, "flawed", &records);
    assert_eq!(out["status"], json!("停止"), "{out}");
    // 原文の要求の id で返り、どの要求も反例を含む検査に当たる
    let reqs: Vec<String> = verdicts_of(&out).into_iter().map(|(id, _)| id).collect();
    assert_eq!(
        reqs,
        ["REQ-1", "REQ-2", "REQ-3", "REQ-4", "REQ-5", "REQ-6"],
        "{out}"
    );
    for (id, v) in verdicts_of(&out) {
        assert!(v.to_string().contains("反例"), "{id}: {out}");
    }

    let Some((fixed, records)) = run_variant("finite-fixed", "fixed") else {
        return;
    };
    for (p, r) in PROPERTIES.iter().zip(&records) {
        assert_eq!(r["verdict"], json!("成功"), "{p}: {r}");
    }
    let out = aggregate(&fixed, "fixed", &records);
    assert_eq!(out["status"], json!("完了"), "{out}");
    assert_eq!(out["unchecked_properties"], json!([]), "{out}");
    for (id, v) in verdicts_of(&out) {
        assert_eq!(v, json!(["検証済み"]), "{id}: {out}");
    }
}

/// 実行環境が無ければ検査を流さず、`未実行` と理由を残す。成功にも反例にも数えない。
#[test]
fn without_a_runtime_the_checks_are_unrunnable_not_verified() {
    let label = "finite-unrunnable";
    let dir = temp_path(label);
    fs::create_dir_all(&dir).unwrap();
    let envs = absent(&dir);
    let stage = Stage::of_dir(&dir);
    place(&stage, "fixed");
    stage.run_with(json!({}), &envs);
    let mut records = Vec::new();
    for p in PROPERTIES {
        let r = stage.record(&check_id(p));
        assert_eq!(r["verdict"], json!("未実行"), "{p}: {r}");
        assert!(r["unavailable_reason"].is_object(), "{p}: {r}");
        records.push(r);
    }
    let out = aggregate(&stage, "fixed", &records);
    assert_eq!(out["status"], json!("停止"), "{out}");
    for (id, v) in verdicts_of(&out) {
        assert_eq!(v, json!(["未実行"]), "{id}: {out}");
    }
}
