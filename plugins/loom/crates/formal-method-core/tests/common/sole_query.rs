//! `query_ref` 1 つだけを読む検証器（Alloy・clingo）に共通の補助: 1 つの性質のモデルと計画、`check-model`・`check-plan` の照合、
//! 1 つの検査を持つ state_dir。
use super::container::{Envs, Runtime, call_with};
use super::{assert_conforms, call, temp_path};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::PathBuf;

/// 検証器と、それに当てる 1 つの性質 p1。
pub struct Tool {
    pub adapter: &'static str,
    pub formalism: &'static str,
    /// 性質の事実の `kind` と、選定の理由コード。
    pub kind: &'static str,
    pub reason_code: &'static str,
    /// 性質の `query_ref`。
    pub query: &'static str,
    /// 性質の、検証器ごとの 2 つの欄。
    pub fields: [(&'static str, &'static str); 2],
}

impl Tool {
    pub fn check_id(&self) -> String {
        format!("c-{}", self.adapter)
    }

    /// モデルの性質 p1。
    pub fn property(&self) -> Value {
        let mut p = json!({ "id": "p1", "inventory_property_ids": ["inv-p1"],
                            "query_ref": self.query });
        for (field, value) in self.fields {
            p[field] = json!(value);
        }
        p
    }

    /// 性質 p1 を確かめる計画の検査。
    pub fn check(&self) -> Value {
        json!({ "id": self.check_id(), "kind": "property", "target_id": "p1", "model_id": "m1",
                "inventory_property_ids": ["inv-p1"], "adapter": self.adapter,
                "input_refs": [self.query], "expected": "unsat", "assumptions": [],
                "scope": "書いた範囲", "tool_time_limit_seconds": 60, "depends_on": [] })
    }

    /// 性質 inv-p1 の手法の選定。
    fn selection(&self) -> Value {
        json!({ "property_id": "inv-p1",
            "candidates": [{ "role": "検証器", "name": "z3" },
                           { "role": "検証器", "name": self.adapter }],
            "facts": { "kind": self.kind, "state_space": "small",
                       "certificate": "none", "smt_expressible": false },
            "chosen": { "tool": self.adapter, "formalism": self.formalism,
                        "guarantee": "範囲を限った検査", "reason_code": self.reason_code,
                        "reason": "この種類の性質に向く" } })
    }

    fn plan(&self, check: &Value, mutations: &Value) -> Value {
        json!({ "selection": [self.selection()], "checks": [check], "sanity": [],
                "mutations": mutations })
    }

    pub fn check_model(&self, property: &Value, files: &Value) -> Value {
        let out = call(
            "check-model",
            &json!({ "model": { "model_id": "m1", "formalism": self.formalism,
                                "properties": [property] },
                     "smt_files": files }),
        );
        assert_conforms(&out, "CheckModelOutput");
        assert_eq!(out["smt_bad"], json!({}), "SMT として読んだ");
        out
    }

    /// 本文だけを替えた性質 p1 の `check-model`。
    pub fn check_source(&self, source: &str) -> Value {
        self.check_model(&self.property(), &json!({ self.query: source }))
    }

    /// 基準の本文を受け、`rows` を全て拒み、どの欠陥も性質を指す。
    pub fn assert_all_refused(&self, source: &str, rows: Vec<(String, Value)>) {
        let base = self.check_source(source);
        assert!(is_accepted(&base), "基準のモデルを拒んだ: {base}");
        let mut wrong = Vec::new();
        for (label, out) in rows {
            if is_accepted(&out) {
                wrong.push(format!("{label}: 受けた"));
            } else if !out["defects"].to_string().contains("p1") {
                wrong.push(format!("{label}: 性質を指さない: {}", out["defects"]));
            }
        }
        assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
    }

    /// `plan-skeleton` と `check-plan` が、検査に `query_ref` だけを渡し、変異を置かせない。
    pub fn assert_plan_gives_only_the_query(&self, source: &str) {
        let skeleton = call(
            "plan-skeleton",
            &json!({
                "models": [{ "model_id": "m1", "formalism": self.formalism, "properties": [{
                    "id": "p1", "inventory_property_ids": ["inv-p1"], "query_ref": self.query,
                    "sanity": [] }] }],
                "partitions": null, "excluded_property_ids": [],
                "targets": [{ "target_id": "p1", "tool_time_limit_seconds": 60,
                              "assumptions": [], "scope": "書いた範囲" }] }),
        );
        assert_conforms(&skeleton, "PlanSkeletonOutput");
        assert_eq!(skeleton["checks"][0]["adapter"], json!(self.adapter));
        assert_eq!(skeleton["checks"][0]["input_refs"], json!([self.query]));

        let other = format!("q/other-{}", self.query.trim_start_matches("q/"));
        let check_plan = |refs: &Value, mutations: Value| {
            let mut check = self.check();
            check["input_refs"] = refs.clone();
            let out = call(
                "check-plan",
                &json!({
                    "plan": self.plan(&check, &mutations),
                    "models": [{ "id": "p1", "model_id": "m1",
                        "inventory_property_ids": ["inv-p1"], "query_ref": self.query }],
                    "eligible": ["inv-p1"], "property_ids": ["inv-p1"],
                    "smt_files": { self.query: source, &other: source } }),
            );
            assert_conforms(&out, "CheckPlanOutput");
            out
        };
        let own = json!([self.query]);
        let good = check_plan(&own, json!([]));
        assert!(is_accepted(&good), "{good}");
        let key = format!("{}-input:{}", self.adapter, self.check_id());
        for refs in [
            json!([]),
            json!([other]),
            json!([self.query, other]),
            json!([self.query, self.query]),
        ] {
            let out = check_plan(&refs, json!([]));
            let found = out["defects"].as_array().unwrap().iter();
            assert!(
                found.clone().any(|d| d["key"] == json!(key)),
                "{refs}: {out}"
            );
        }
        let mutation = json!([{ "id": "mut-p1", "property_id": "p1",
            "detector_check_id": self.check_id(), "mutation_ref": other,
            "expected_violation": "sat" }]);
        assert!(!is_accepted(&check_plan(&own, mutation)), "変異を受けた");
    }
}

pub fn is_accepted(out: &Value) -> bool {
    let accepted = out["defects"] == json!([]);
    assert_eq!(out["ok"], json!(accepted), "{out}");
    accepted
}

pub fn static_checks(record: &Value) -> String {
    record["performance"]["static_checks"].to_string()
}

/// 1 つの性質と検査を持つ state_dir。偽の道具の返答と跡は `fake` に置く。
pub struct QueryStage {
    pub dir: PathBuf,
    tool: &'static Tool,
}

impl QueryStage {
    pub fn new(tool: &'static Tool, label: &str, source: &str) -> Self {
        let dir = temp_path(label);
        for d in ["q", "out/models", "fake"] {
            fs::create_dir_all(dir.join(d)).unwrap();
        }
        let dir = dir.canonicalize().unwrap();
        let stage = Self { dir, tool };
        stage.write_source(source);
        stage.write_model(&tool.property());
        stage.write_check(&tool.check());
        stage
    }

    pub fn write_source(&self, source: &str) {
        fs::write(self.dir.join(self.tool.query), source).unwrap();
    }

    pub fn write_model(&self, property: &Value) {
        let payload = json!({ "model_id": "m1", "formalism": self.tool.formalism, "states": [],
            "events": [], "transitions": [], "queries": [], "properties": [property] });
        self.write_contract("out/models/m1.json", "model", payload);
    }

    pub fn write_check(&self, check: &Value) {
        let payload = self.tool.plan(check, &json!([]));
        self.write_contract("out/plan.json", "plan", payload);
    }

    /// 検査の `input_refs` に、`query_ref` のほかのファイルを足す。
    pub fn add_input(&self) {
        let other = "q/other";
        fs::copy(self.dir.join(self.tool.query), self.dir.join(other)).unwrap();
        let mut check = self.tool.check();
        check["input_refs"] = json!([self.tool.query, other]);
        self.write_check(&check);
    }

    fn write_contract(&self, rel: &str, kind: &str, payload: Value) {
        let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind,
            "run_id": "run-1", "input_digests": [], "created_at": "2026-12-27T00:00:00Z" },
            "payload": payload });
        fs::write(self.dir.join(rel), doc.to_string()).unwrap();
    }

    /// 偽の道具に渡された引数か本文の写し。
    pub fn passed(&self, name: &str) -> String {
        fs::read_to_string(self.dir.join("fake").join(name)).unwrap()
    }

    pub fn run(&self, envs: &Envs) -> Value {
        let input = json!({ "state_dir": self.dir, "now": "2026-12-27T00:00:01Z" });
        let out = call_with("run-checks", &input, envs, "RunChecksOutput");
        let work = self.dir.join("work").join(self.tool.adapter);
        let left = fs::read_dir(work).map_or(0, |d| d.count());
        assert_eq!(left, 0, "作業ディレクトリが残った");
        out
    }

    fn record_path(&self) -> PathBuf {
        let id = self.tool.check_id();
        self.dir.join(format!("out/checks/{id}.json"))
    }

    /// 検査の記録の payload。
    pub fn record(&self) -> Value {
        let bytes = fs::read(self.record_path()).unwrap_or_else(|e| panic!("記録が無い: {e}"));
        let record: Value = serde_json::from_slice(&bytes).unwrap();
        assert_conforms(&record, "ContractChecks");
        record["payload"].clone()
    }

    /// 記録の指紋を、今の入力のものへ書き換える。
    fn stamp_current_digests(&self) {
        let path = self.record_path();
        let mut record: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for d in record["meta"]["input_digests"].as_array_mut().unwrap() {
            let input = self.dir.join(d["path"].as_str().unwrap());
            d["digest"] = json!(sha256_bytes(&fs::read(input).unwrap()));
        }
        fs::write(path, record.to_string()).unwrap();
    }

    /// 成功の後の `change` で形を外れた入力は、流す前の照合で止まり、前の成功も残らない。
    pub fn assert_refused_after(&self, label: &str, rt: &Runtime, change: impl FnOnce()) {
        self.run(&rt.envs());
        assert_eq!(self.record()["verdict"], json!("成功"), "{label}");
        change();
        // 指紋を今の入力に合わせ、消す理由を照合だけにする
        self.stamp_current_digests();
        let out = self.run(&rt.envs());
        assert_eq!(out["executed"], json!([]), "{label}: {out}");
        assert_eq!(out["reused"], json!([]), "{label}: {out}");
        let reason = out["skipped"][0]["reason"].as_str().unwrap_or_default();
        assert!(!reason.is_empty(), "{label}: {out}");
        assert_eq!(rt.starts().len(), 1, "{label}: 起動した");
        assert!(!self.record_path().exists(), "{label}: 前の成功が残った");
    }

    /// image が無ければ `未実行` にし、ほかの検証器で代えない。
    pub fn assert_not_run_without_the_image(&self) {
        let others = [("z3", "echo unsat"), ("tlc", "exit 0")];
        let rt = Runtime::of(&self.dir, &others);
        self.run(&rt.envs());
        let r = self.record();
        assert_eq!(r["verdict"], json!("未実行"), "{r}");
        let reason = &r["unavailable_reason"];
        assert_eq!(reason["code"], json!("dependency_missing"), "{r}");
        let detail = reason["detail"].as_str().unwrap();
        let fix = format!(r#"{{"adapter":"{}"}}"#, self.tool.adapter);
        assert!(detail.contains(&fix), "{detail}");
        assert!(rt.starts().is_empty(), "コンテナを起動した");
    }

    /// 検査ごとの時間の上限を 1 秒にして流し、止まることを確かめる。`rt` の道具は 20 秒待つ。
    pub fn assert_stopped_by_the_time_limit(&self, rt: &Runtime) {
        let mut check = self.tool.check();
        check["tool_time_limit_seconds"] = json!(1);
        self.write_check(&check);
        let began = std::time::Instant::now();
        self.run(&rt.envs());
        assert!(began.elapsed().as_secs() < 15, "上限で止めていない");
        let r = self.record();
        assert_eq!(r["verdict"], json!("時間切れ"), "{r}");
        assert_eq!(r["end"]["time_limit_hit"], json!("道具"), "{r}");
        rt.assert_settled("limit");
    }

    /// `実行失敗` の記録か、流さなかった理由がある。
    pub fn assert_no_success(&self, label: &str, out: &Value) {
        if self.record_path().exists() {
            let r = self.record();
            assert_eq!(r["verdict"], json!("実行失敗"), "{label}: {r}");
        } else {
            let reason = out["skipped"][0]["reason"].as_str().unwrap_or_default();
            assert!(!reason.is_empty(), "{label}: {out}");
        }
    }
}
