//! テストの補助。実行体を黒箱として起動し、出力を schema の `$defs` と照らす（DD-10）。
//! lib の API は仕様に無いので、入力の digest の計算（`isabelle.rs`）のほかは呼ばない。
#![allow(dead_code)]

#[cfg(unix)]
pub mod alloy;
#[cfg(unix)]
pub mod clingo;
#[cfg(unix)]
pub mod container;
#[cfg(unix)]
pub mod executable;
#[cfg(unix)]
pub mod isabelle;
#[cfg(unix)]
pub mod lean;
#[cfg(unix)]
pub mod lemmascript;
#[cfg(unix)]
pub mod sole_query;
pub mod temp;
#[cfg(unix)]
pub mod tlc;
#[cfg(unix)]
pub mod verus;

pub use temp::temp_path;

use serde_json::Value;
use std::io::Write;
use std::process::{Command, Stdio};

pub const BIN: &str = env!("CARGO_BIN_EXE_formal-method-core");
pub const SCHEMA_PATH: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../skills/fm-run/references/core.schema.json"
);
pub const MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");

pub const SUBCOMMANDS: [&str; 28] = [
    "partition-models",
    "plan-skeleton",
    "partition-assemble",
    "mapping-rows",
    "omission-candidates",
    "review-tally",
    "complete-return",
    "intake",
    "validate-contract",
    "status",
    "ledger",
    "decision-log",
    "schema-defs",
    "check-inventory",
    "check-verifiability",
    "check-model",
    "derive-graph",
    "check-compose",
    "check-plan",
    "check-det",
    "aggregate",
    "render",
    "select-method",
    "probe-tools",
    "find-potential",
    "prepare-image",
    "check-evidence",
    "approve-plan",
];

pub struct Output {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i32>,
}

pub fn run(args: &[&str], stdin: &str) -> Output {
    run_env(args, stdin, &[])
}

pub fn run_env(args: &[&str], stdin: &str, envs: &[(&str, &str)]) -> Output {
    let mut cmd = Command::new(BIN);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().expect("実行体を起動できる");
    {
        let mut si = child.stdin.take().expect("stdin");
        // 実行体が先に終わると書き込みが失敗しうるので、誤りは無視する
        let _ = si.write_all(stdin.as_bytes());
    }
    let out = child.wait_with_output().expect("実行体の終わりを待てる");
    Output {
        stdout: String::from_utf8(out.stdout).expect("stdout は UTF-8"),
        stderr: String::from_utf8(out.stderr).expect("stderr は UTF-8"),
        code: out.status.code(),
    }
}

/// サブコマンドを呼び、exit 0・stdout が末尾に改行を持つ 1 行の JSON であることを確かめて返す。
pub fn call(sub: &str, input: &Value) -> Value {
    let out = run(&[sub], &input.to_string());
    assert_eq!(out.code, Some(0), "{sub} の exit: stderr={}", out.stderr);
    assert!(out.stdout.ends_with('\n'), "{sub} の stdout は改行で終わる");
    let body = &out.stdout[..out.stdout.len() - 1];
    assert!(!body.contains('\n'), "{sub} の stdout は 1 行");
    serde_json::from_str(body).expect("stdout は JSON")
}

/// 同じ入力を 2 回流して、標準出力のバイト列が一致することを確かめる（SP-264-005）。
pub fn assert_deterministic(sub: &str, input: &Value) {
    let text = input.to_string();
    let a = run(&[sub], &text);
    let b = run(&[sub], &text);
    assert_eq!(a.code, Some(0), "{sub}: {}", a.stderr);
    assert_eq!(a.stdout, b.stdout, "{sub} の出力は入力だけで決まる");
}

/// 入力の誤り: exit 2・stdout は空・stderr に理由の 1 行（SP-264-005）。
pub fn assert_input_error(sub: &str, stdin: &str) {
    let out = run(&[sub], stdin);
    assert_eq!(out.code, Some(2), "{sub} は入力 {stdin} を拒む");
    assert_eq!(out.stdout, "", "{sub} は誤りのとき stdout に何も出さない");
    let msg = out.stderr.trim_end_matches('\n');
    assert!(!msg.is_empty(), "{sub} は理由を stderr に出す");
    assert!(!msg.contains('\n'), "{sub} の理由は 1 行: {msg}");
}

pub fn assert_input_error_value(sub: &str, input: &Value) {
    assert_input_error(sub, &input.to_string());
}

pub fn schema() -> Value {
    let text = std::fs::read_to_string(SCHEMA_PATH).expect("core.schema.json を読める");
    serde_json::from_str(&text).expect("core.schema.json は JSON")
}

/// `x-core.roles.<name>.value`。実行体が選ぶ値を、テストも同じ名前で引く。
pub fn role(name: &str) -> String {
    schema()["x-core"]["roles"][name]["value"]
        .as_str()
        .unwrap_or_else(|| panic!("x-core.roles.{name}.value が無い"))
        .to_string()
}

pub fn text(name: &str) -> String {
    schema()["x-core"]["texts"][name]
        .as_str()
        .unwrap_or_else(|| panic!("x-core.texts.{name} が無い"))
        .to_string()
}

/// 検査が 0 件の計画と、妨げの無い性質 p1 の inventory を持つ状態空間。`aggregate` に、記録を照らさない判定を渡すテストが使う。
pub fn state_with_empty_plan() -> std::path::PathBuf {
    let dir = temp_path("empty-plan");
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let plan = serde_json::json!({
        "meta": { "schema_version": "1", "contract_kind": "plan", "run_id": "r",
            "input_digests": [], "created_at": "2026-12-24T00:00:00Z" },
        "payload": { "selection": [], "checks": [], "sanity": [], "mutations": [] }
    });
    std::fs::write(dir.join("out/plan.json"), plan.to_string()).unwrap();
    write_inventory(
        &dir,
        &[serde_json::json!({ "id": "p1", "facts": { "formalizable": true } })],
    );
    dir
}

fn write_contract(dir: &std::path::Path, rel: &str, kind: &str, payload: Value) {
    let doc = serde_json::json!({
        "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "r",
            "input_digests": [], "created_at": "2026-12-24T00:00:00Z" },
        "payload": payload
    });
    let path = dir.join(rel);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, doc.to_string()).unwrap();
}

/// `out/plan.json` の `property` の検査の対象を持つモデルを置く。
/// 計画だけを書くテストで、検査をモデルの性質に当てる。`query_ref` は検査の最初の入力。ほかの種別の検査の対象は足さない。
pub fn put_models_of_plan(dir: &std::path::Path, formalism: &str) {
    use std::collections::{BTreeMap, BTreeSet};
    let bytes = std::fs::read(dir.join("out/plan.json")).expect("計画を読める");
    let plan: Value = serde_json::from_slice(&bytes).expect("計画は JSON");
    // model_id → 性質の id → (query_ref, 確かめる inventory の性質（計画に欄が無ければ None）)
    type Property = (Value, Option<BTreeSet<String>>);
    let mut models: BTreeMap<&str, BTreeMap<&str, Property>> = BTreeMap::new();
    for c in plan["payload"]["checks"].as_array().unwrap() {
        if c["kind"] != "property" {
            continue;
        }
        let properties = models.entry(c["model_id"].as_str().unwrap()).or_default();
        let query = &c["input_refs"][0];
        let (query_ref, ids) = properties
            .entry(c["target_id"].as_str().unwrap())
            .or_insert_with(|| (query.clone(), None));
        assert_eq!(query_ref, query, "同じ性質の検査の query が違う: {c}");
        if let Some(own) = c.get("inventory_property_ids") {
            ids.get_or_insert_default().extend(strs(own));
        }
    }
    for (model_id, properties) in models {
        let properties: Vec<Value> = properties
            .into_iter()
            .map(|(id, (query_ref, ids))| {
                let mut property = serde_json::json!({ "id": id, "query_ref": query_ref });
                if let Some(ids) = ids {
                    property["inventory_property_ids"] = serde_json::json!(ids);
                }
                property
            })
            .collect();
        let payload = serde_json::json!({ "model_id": model_id, "formalism": formalism,
            "states": [], "events": [], "transitions": [], "queries": [],
            "properties": properties });
        write_contract(
            dir,
            &format!("out/models/{model_id}.json"),
            "model",
            payload,
        );
    }
}

/// 利用者が軽量パスを許した依頼を置き、それに合う計画の `review_policy` を返す。
pub fn allow_lightweight(dir: &std::path::Path) -> Value {
    let request = serde_json::json!({ "targets": [{ "id": "t1" }], "goals": [{ "id": "g1" }],
        "code_verification": { "review_policy": { "lightweight_unreviewed": true } } });
    write_contract(dir, "out/request.json", "request", request);
    lightweight_policy()
}

pub fn lightweight_policy() -> Value {
    serde_json::json!({ "author_model_family": "anthropic", "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2, "require_callsite_check": true,
        "lightweight_unreviewed": true })
}

/// 性質ごとに、当たる検査だけの計画と、そのモデル・`成功` の記録を置く。`aggregate` に `成功` を渡すテストが使う。
pub fn put_successful_checks(dir: &std::path::Path, properties: &[&str]) {
    let checks: Vec<Value> = properties
        .iter()
        .map(|p| {
            serde_json::json!({ "id": format!("c-{p}"), "kind": "property",
                "target_id": format!("m-{p}"), "model_id": "m1", "inventory_property_ids": [p],
                "input_refs": [format!("{p}.smt2")], "expected": "unsat",
                "tool_time_limit_seconds": 10, "depends_on": [] })
        })
        .collect();
    let plan = serde_json::json!({ "selection": [], "checks": checks, "sanity": [],
        "mutations": [] });
    write_contract(dir, "out/plan.json", "plan", plan);
    put_models_of_plan(dir, "smt-lib");
    for p in properties {
        let record = container::with_container(serde_json::json!({ "check_id": format!("c-{p}"),
            "adapter": "z3", "verdict": "成功", "end": {}, "evidence_paths": [], "performance": {} }));
        write_contract(dir, &format!("out/checks/c-{p}.json"), "checks", record);
    }
}

/// 性質 p1 に当たる検査の `成功` の記録と、妨げの無い p1 の inventory を持つ状態空間。
pub fn state_with_checked_p1() -> std::path::PathBuf {
    let dir = temp_path("checked");
    put_successful_checks(&dir, &["p1"]);
    write_inventory(
        &dir,
        &[serde_json::json!({ "id": "p1", "facts": { "formalizable": true } })],
    );
    dir
}

/// `aggregate` に渡す性質（id と facts.formalizable）だけを持ち、どれも妨げの無い inventory と、対象の無い manifest を置く。
/// 渡さない性質が inventory にあると、集約から漏れた性質として停止になる。
pub fn write_inventory(dir: &std::path::Path, properties: &[Value]) {
    let kept: Vec<Value> = properties
        .iter()
        .map(|p| {
            serde_json::json!({ "id": p["id"], "source_ids": ["e1"], "statement": "性質",
                "formalizable": p["facts"]["formalizable"], "nonformal_reason": null })
        })
        .collect();
    let diagnosed: Vec<Value> = properties
        .iter()
        .map(|p| serde_json::json!({ "property_id": p["id"], "gaps": [] }))
        .collect();
    let digest = format!("sha256:{}", "0".repeat(64));
    for (kind, payload) in [
        (
            "manifest",
            serde_json::json!({ "targets": [], "document_rules_digest": digest }),
        ),
        (
            "inventory",
            serde_json::json!({ "elements": [], "properties": kept, "external_dependencies": [],
                "questions": [], "scanned": [], "verifiability": diagnosed }),
        ),
    ] {
        let doc = serde_json::json!({ "meta": { "schema_version": "1", "contract_kind": kind,
            "run_id": "r", "input_digests": [], "created_at": "2026-12-24T00:00:00Z" },
            "payload": payload });
        std::fs::write(dir.join(format!("out/{kind}.json")), doc.to_string()).unwrap();
    }
}

/// 値が `$defs/<def_name>` に合うこと（required が全てあり、properties に無い欄が無い）。
pub fn assert_conforms(value: &Value, def_name: &str) {
    let s = schema();
    let node = &s["$defs"][def_name];
    assert!(node.is_object(), "$defs/{def_name} が無い");
    if let Err(e) = check(&s, node, value, def_name) {
        panic!("{def_name} に合わない: {e}\n値: {value}");
    }
}

fn resolve<'a>(root: &'a Value, node: &'a Value) -> &'a Value {
    let mut cur = node;
    while let Some(r) = cur.get("$ref").and_then(Value::as_str) {
        let name = r
            .strip_prefix("#/$defs/")
            .unwrap_or_else(|| panic!("未対応の $ref {r}"));
        cur = &root["$defs"][name];
    }
    cur
}

fn type_allows_null(node: &Value) -> bool {
    match node.get("type") {
        Some(Value::String(t)) => t == "null",
        Some(Value::Array(ts)) => ts.iter().any(|t| t == "null"),
        _ => false,
    }
}

fn check(root: &Value, node: &Value, value: &Value, at: &str) -> Result<(), String> {
    let node = resolve(root, node);
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(branches)) = node.get(key) {
            let mut errs = Vec::new();
            for b in branches {
                let b = resolve(root, b);
                if value.is_null() && type_allows_null(b) {
                    return Ok(());
                }
                match check(root, b, value, at) {
                    Ok(()) => return Ok(()),
                    Err(e) => errs.push(e),
                }
            }
            return Err(format!("{at}: どの枝にも合わない ({})", errs.join(" / ")));
        }
    }
    if value.is_null() && type_allows_null(node) {
        return Ok(());
    }
    if let (Some(Value::Object(props)), Some(obj)) = (node.get("properties"), value.as_object()) {
        if let Some(Value::Array(req)) = node.get("required") {
            for r in req {
                let r = r.as_str().unwrap_or_default();
                if !obj.contains_key(r) {
                    return Err(format!("{at}: 必須の欄 {r} が無い"));
                }
            }
        }
        for (k, v) in obj {
            match props.get(k) {
                None => return Err(format!("{at}: 未知の欄 {k}")),
                Some(p) => check(root, p, v, &format!("{at}.{k}"))?,
            }
        }
        return Ok(());
    }
    if node.get("properties").is_some() && !value.is_object() {
        return Err(format!("{at}: object でない"));
    }
    if let (Some(items), Some(arr)) = (node.get("items"), value.as_array()) {
        for (i, v) in arr.iter().enumerate() {
            check(root, items, v, &format!("{at}[{i}]"))?;
        }
    }
    Ok(())
}

/// 文字列の配列を Vec<String> にする。
pub fn strs(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap_or_else(|| panic!("配列でない: {v}"))
        .iter()
        .map(|x| {
            x.as_str()
                .unwrap_or_else(|| panic!("文字列でない: {x}"))
                .to_string()
        })
        .collect()
}
