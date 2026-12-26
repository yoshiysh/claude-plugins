//! ポテンシャルの候補の検査の補助: 基本のモデル、計画、受けた query で答えを変える偽の z3、集約の入力。
use crate::common::container::{Envs, RealImage, Runtime, absent, call_with};
use crate::common::{MANIFEST_DIR, assert_conforms, call, strs, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

/// 遷移と無関係に `unsat` になる query。節名は生成した query と同じにし、本文の違いだけを残す。
pub const UNRELATED: &str = "(declare-const z Int)\n(assert (! (and (> z 0) (not (>= z 0))) :named obligations))\n(check-sat)\n";

/// 手数（`Loom_Convergence.thy` の `step` に手数 k を足し、w=2）。性質 steps.p が p1 を確かめる。
pub fn steps() -> Value {
    fixture("steps")
}

/// パス数（`Continue.tla`。実物どおり MaxPasses=4、続きの回数に上限を置かない）。性質 passes.p が p1 を確かめる。
pub fn passes() -> Value {
    fixture("passes")
}

fn fixture(name: &str) -> Value {
    let path = Path::new(MANIFEST_DIR).join(format!("tests/fixtures/potential/{name}.json"));
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

/// `f` で書き換えたモデル。
pub fn edited(mut model: Value, f: impl FnOnce(&mut Value)) -> Value {
    f(&mut model);
    model
}

pub fn property(model: &mut Value) -> &mut Value {
    &mut model["properties"][0]
}

pub fn potential(model: &mut Value) -> &mut Value {
    &mut model["properties"][0]["potential"]
}

pub fn transition<'a>(model: &'a mut Value, id: &str) -> &'a mut Value {
    let all = model["state_machine"]["transitions"].as_array_mut();
    all.unwrap()
        .iter_mut()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("遷移 {id} が無い"))
}

/// 文字列の欄の `from` を `to` に変える。`from` が無ければ、変種が基本形と同じになるので落とす。
pub fn swap(field: &mut Value, from: &str, to: &str) {
    let text = field.as_str().unwrap();
    assert!(text.contains(from), "{from} が {text} に無い");
    *field = json!(text.replace(from, to));
}

pub fn remove(object: &mut Value, key: &str) {
    let old = object.as_object_mut().unwrap().remove(key);
    assert!(old.is_some(), "{key} が無い");
}

pub fn push(list: &mut Value, item: Value) {
    list.as_array_mut().unwrap().push(item);
}

/// 確かめる inventory の性質を変える。
pub fn covering(model: Value, properties: &[&str]) -> Value {
    edited(model, |m| {
        property(m)["inventory_property_ids"] = json!(properties);
    })
}

pub fn property_id(model: &Value) -> String {
    model["properties"][0]["id"].as_str().unwrap().into()
}

pub fn query_ref(model: &Value) -> String {
    model["properties"][0]["query_ref"].as_str().unwrap().into()
}

/// `plan-skeleton` が付ける、モデルの性質の検査の id。
pub fn check_id(model: &Value) -> String {
    format!("prop-{}", property_id(model))
}

pub fn check_model(model: &Value, files: Value) -> Value {
    let out = call(
        "check-model",
        &json!({ "model": model, "smt_files": files }),
    );
    assert_conforms(&out, "CheckModelOutput");
    out
}

pub fn defect_keys(out: &Value) -> Vec<String> {
    let defects = out["defects"].as_array().unwrap().iter();
    defects
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect()
}

/// 答えが実行環境の失敗で出なかった証明の検査。道具の異常終了と読み、理由を書き、モデルの直しは案内しない。
pub fn assert_lost_answer(record: &Value, failure: &str) {
    assert_eq!(record["verdict"], json!("実行失敗"), "{record}");
    assert_eq!(record["end"]["abnormal_exit"], json!(true), "{record}");
    assert_eq!(record["proof"]["result"], json!("no_evidence"), "{record}");
    let detail = record["proof"]["detail"].as_str().unwrap();
    assert!(detail.contains(failure), "{detail}\n理由: {failure}");
    for advice in ["具体化", "lean4"] {
        assert!(!detail.contains(advice), "{detail}");
    }
}

/// `check-model` がモデルの性質に作った義務（`{property_id, query_ref, query, names}`）。
pub fn obligation(model: &Value) -> Value {
    let out = call("check-model", &json!({ "model": model, "smt_files": {} }));
    let made = out["obligations"].as_array().cloned().unwrap_or_default();
    let [one] = made.as_slice() else {
        panic!("check-model が性質 1 つの義務を返さない: {out}");
    };
    one.clone()
}

pub fn obligation_query(model: &Value) -> String {
    obligation(model)["query"].as_str().unwrap().into()
}

/// 初期条件だけを assert した sanity の query。
pub fn initial_query(model: &Value) -> String {
    let sm = &model["state_machine"];
    let variables = sm["variables"].as_array().unwrap().iter();
    let declared: String = variables
        .map(|v| format!("(declare-const {} Int)\n", v["id"].as_str().unwrap()))
        .collect();
    let initial = sm["initial_condition"].as_str().unwrap();
    format!("{declared}(assert (! {initial} :named initial))\n(check-sat)\n")
}

/// 素材を主張する選定。
pub fn claim(property_id: &str) -> Value {
    json!({ "property_id": property_id,
        "facts": { "kind": "quantity_bound", "state_space": "unbounded",
            "certificate": "potential", "smt_expressible": true },
        "candidates": [{ "role": "検証器", "name": "z3" }],
        "chosen": { "tool": "z3", "formalism": "smt-lib", "guarantee": "無界の証明",
            "reason_code": "certificate-smt", "reason": "各遷移で上界を保つ" } })
}

/// 素材を主張しない選定。
pub fn no_claim(property_id: &str) -> Value {
    json!({ "property_id": property_id,
        "facts": { "kind": "safety", "state_space": "small", "certificate": "none",
            "smt_expressible": true },
        "candidates": [{ "role": "検証器", "name": "z3" }],
        "chosen": { "tool": "z3", "formalism": "smt-lib", "guarantee": "範囲を限った検査",
            "reason_code": "finite-smt", "reason": "有限の展開で確かめる" } })
}

/// モデルの性質ごとの検査と sanity を `plan-skeleton` で作った計画。
pub fn plan(models: &[&Value], selection: Vec<Value>) -> Value {
    let mut targets = Vec::new();
    let summaries: Vec<Value> = models
        .iter()
        .map(|m| {
            let p = &m["properties"][0];
            targets.push(json!({ "target_id": p["id"], "tool_time_limit_seconds": 30,
                "assumptions": [], "scope": "全ての場合" }));
            json!({ "model_id": m["model_id"], "formalism": m["formalism"], "properties": [{
                "id": p["id"], "inventory_property_ids": p["inventory_property_ids"],
                "query_ref": p["query_ref"], "sanity": p["sanity"] }] })
        })
        .collect();
    let skeleton = call(
        "plan-skeleton",
        &json!({ "models": summaries, "partitions": null, "excluded_property_ids": [],
            "targets": targets }),
    );
    json!({ "selection": selection, "checks": skeleton["checks"],
        "sanity": skeleton["sanity"], "mutations": [] })
}

/// 計画のうち、id が `id` の検査。
pub fn check_mut<'a>(plan: &'a mut Value, id: &str) -> &'a mut Value {
    let checks = plan["checks"].as_array_mut().unwrap();
    checks.iter_mut().find(|c| c["id"] == id).unwrap()
}

pub fn drop_check(plan: &mut Value, id: &str) {
    let checks = plan["checks"].as_array_mut().unwrap();
    let before = checks.len();
    checks.retain(|c| c["id"] != id);
    assert_eq!(checks.len() + 1, before, "検査 {id} が無い");
}

/// 本文が登録した query と同じならその返答、違えば補助の返答をする偽の z3。
/// 本体・変異の query は登録し、義務ごとの確かめ（書き方は設計が決めていない）は補助で受ける。
const FAKE_Z3: &str = r#"INPUT=$(/bin/cat)
printf '%s\n' "$INPUT" > "$STATE/asked/$$"
printf '%s\n' "$*" > "$STATE/args/$$"
for q in "$STATE"/answers/*.query; do
  [ -f "$q" ] || continue
  [ "$INPUT" = "$(/bin/cat "$q")" ] || continue
  . "${q%.query}.reply"
  exit $?
done
. "$STATE/auxiliary""#;

/// 状態空間と、そこで使う z3 の実行環境。
pub struct Stage {
    pub dir: PathBuf,
    pub envs: Envs,
    fake: Option<Runtime>,
}

impl Stage {
    /// 偽の z3 を使う。登録の無い query には `sat` と答える（どの義務の前提も空でない）。
    pub fn fake(label: &str) -> Self {
        let dir = temp_path(label);
        for sub in ["asked", "args", "answers"] {
            fs::create_dir_all(dir.join(sub)).unwrap();
        }
        let z3 = FAKE_Z3.replace("$STATE", dir.to_str().unwrap());
        let rt = Runtime::of(&dir, &[("z3", &z3)]);
        let stage = Self {
            dir,
            envs: rt.envs(),
            fake: Some(rt),
        };
        stage.auxiliary("echo sat");
        stage
    }

    pub fn real(label: &str, z3: &RealImage) -> Self {
        let dir = temp_path(label);
        fs::create_dir_all(&dir).unwrap();
        Self {
            dir,
            envs: z3.envs.clone(),
            fake: None,
        }
    }

    /// 偽の実行環境の挙動を変える。
    pub fn tune(&mut self, change: impl FnOnce(Runtime) -> Runtime) {
        self.fake = self.fake.take().map(change);
    }

    pub fn runtime(&self) -> &Runtime {
        self.fake.as_ref().unwrap()
    }

    /// z3 を使わない検査を流し終えた状態空間を読む。
    pub fn of_dir(dir: &Path) -> Self {
        Self {
            dir: dir.into(),
            envs: absent(dir),
            fake: None,
        }
    }

    pub fn is_fake(&self) -> bool {
        self.fake.is_some()
    }

    pub fn without_z3(&self) -> Self {
        Self::of_dir(&self.dir)
    }

    pub fn put(&self, rel: &str, text: &str) {
        let path = self.dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    pub fn put_contract(&self, rel: &str, kind: &str, payload: &Value) {
        let doc = json!({ "meta": { "schema_version": "1", "contract_kind": kind,
            "run_id": "run-477", "input_digests": [], "created_at": "2026-12-24T00:00:00Z" },
            "payload": payload });
        self.put(rel, &doc.to_string());
    }

    pub fn put_model(&self, model: &Value) {
        let id = model["model_id"].as_str().unwrap();
        self.put_contract(&format!("out/models/{id}.json"), "model", model);
    }

    pub fn put_plan(&self, plan: &Value) {
        self.put_contract("out/plan.json", "plan", plan);
    }

    /// 計画の全ての検査の道具の上限を替える。
    pub fn limit_checks(&self, seconds: u64) {
        let path = self.dir.join("out/plan.json");
        let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        for check in doc["payload"]["checks"].as_array_mut().unwrap() {
            check["tool_time_limit_seconds"] = json!(seconds);
        }
        fs::write(path, doc.to_string()).unwrap();
    }

    /// モデルと、その query・sanity を置く。
    pub fn place(&self, model: &Value, query: &str) {
        self.put_model(model);
        self.put(&query_ref(model), query);
        let sanity = model["properties"][0]["sanity"][0]["query_ref"].as_str();
        self.put(sanity.unwrap(), &initial_query(model));
    }

    /// 生成した query を置き、偽の z3 に本体の答えを登録する。
    pub fn place_generated(&self, model: &Value, reply: &str) {
        let query = obligation_query(model);
        self.place(model, &query);
        self.answer(&query, reply);
    }

    /// 正しい候補の query を置く。偽の z3 には本体の `unsat` を登録する。
    pub fn place_proved(&self, model: &Value) {
        if self.is_fake() {
            self.place_generated(model, "echo unsat");
        } else {
            self.place(model, &obligation_query(model));
        }
    }

    /// 偽の z3 が `query` に返すもの（shell）。
    pub fn answer(&self, query: &str, reply: &str) {
        // 後で登録した答えを優先する（番号の小さい方が先に当たる）
        let count = fs::read_dir(self.dir.join("answers")).unwrap().count();
        let name = format!("answers/{:04}", 9999 - count);
        self.put(&format!("{name}.query"), query);
        self.put(&format!("{name}.reply"), &format!("{reply}\n"));
    }

    /// 偽の z3 が、登録の無い query に返すもの（shell。本文は `$INPUT`）。
    pub fn auxiliary(&self, reply: &str) {
        self.put("auxiliary", &format!("{reply}\n"));
    }

    /// 偽の z3 が受けた query を忘れる。
    pub fn forget(&self) {
        for sub in ["asked", "args"] {
            fs::remove_dir_all(self.dir.join(sub)).unwrap();
            fs::create_dir_all(self.dir.join(sub)).unwrap();
        }
    }

    fn logged(&self, sub: &str) -> Vec<String> {
        let entries = fs::read_dir(self.dir.join(sub)).unwrap();
        entries
            .map(|e| fs::read_to_string(e.unwrap().path()).unwrap())
            .collect()
    }

    /// 偽の z3 が `query` を受けたか。
    pub fn was_asked(&self, query: &str) -> bool {
        let query = query.trim_end();
        self.logged("asked").iter().any(|q| q.trim_end() == query)
    }

    /// 偽の z3 が受けた時間の上限（`-T:<秒>`）。
    pub fn time_limits(&self) -> Vec<u64> {
        let parse = |args: String| {
            let limit = args.split_whitespace().find_map(|a| a.strip_prefix("-T:"));
            limit.unwrap().parse().unwrap()
        };
        self.logged("args").into_iter().map(parse).collect()
    }

    pub fn run(&self, extra: Value) -> Value {
        self.run_with(extra, &self.envs)
    }

    /// 別の実行環境で流す。
    pub fn run_with(&self, extra: Value, envs: &Envs) -> Value {
        let mut input = json!({ "state_dir": self.dir, "now": "2026-12-24T00:00:01Z" });
        let extra = extra.as_object().unwrap().clone();
        input.as_object_mut().unwrap().extend(extra);
        call_with("run-checks", &input, envs, "RunChecksOutput")
    }

    fn record_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("out/checks/{id}.json"))
    }

    pub fn has_record(&self, id: &str) -> bool {
        self.record_path(id).exists()
    }

    /// 検査の記録の payload。
    pub fn record(&self, id: &str) -> Value {
        let bytes = fs::read(self.record_path(id))
            .unwrap_or_else(|e| panic!("検査 {id} の記録が無い: {e}"));
        let doc: Value = serde_json::from_slice(&bytes).unwrap();
        assert_conforms(&doc, "ContractChecks");
        doc["payload"].clone()
    }

    /// 検査の記録（契約の全体）を書き換える。
    pub fn edit_record(&self, id: &str, f: impl FnOnce(&mut Value)) {
        let path = self.record_path(id);
        let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        f(&mut doc);
        assert_conforms(&doc, "ContractChecks");
        fs::write(path, doc.to_string()).unwrap();
    }

    /// 渡した判定のほかは `検証済み` の条件を全て満たす集約の入力。
    pub fn aggregate_input(&self, properties: &[(&str, &[&str])]) -> Value {
        let facts = |(id, verdicts): &(&str, &[&str])| {
            json!({ "id": id, "facts": { "check_verdicts": verdicts, "formalizable": true,
                "depends_on_question": false, "correspondence": true, "meaning_confirmed": true,
                "deterministic_confirmed": true, "composition_applies": false,
                "composition_confirmed": false, "detection_performed": false,
                "detection_confirmed": false, "alternative_confirmed": false,
                "no_suitable_tool": false } })
        };
        let properties: Vec<Value> = properties.iter().map(facts).collect();
        json!({ "state_dir": self.dir, "properties": properties, "confirmations_unresolved": false,
            "uncovered_combinations": 0, "pending_questions": 0, "all_records_saved": true,
            "detection_unconfirmed": 0, "has_counterexample": false, "has_unrunnable": false })
    }

    pub fn aggregate(&self, properties: &[(&str, &[&str])]) -> Value {
        let input = self.aggregate_input(properties);
        crate::common::write_inventory(&self.dir, input["properties"].as_array().unwrap());
        let out = call("aggregate", &input);
        assert_conforms(&out, "AggregateOutput");
        out
    }

    /// どの性質にも `成功` を渡した集約。
    fn aggregate_successes(&self, properties: &[&str]) -> Value {
        let rows: Vec<(&str, &[&str])> = properties.iter().map(|p| (*p, &["成功"][..])).collect();
        self.aggregate(&rows)
    }

    pub fn assert_verified(&self, label: &str, properties: &[&str]) {
        let out = self.aggregate_successes(properties);
        for p in out["properties"].as_array().unwrap() {
            assert_eq!(p["verdict"], json!(["検証済み"]), "{label}: {out}");
        }
        assert_eq!(out["status"], json!("完了"), "{label}: {out}");
        assert_eq!(out["unproved_certificates"], json!([]), "{label}: {out}");
    }

    /// 渡した `成功` を証明が裏づけず、どの性質も `検証済み` にならない。集約の出力を返す。
    pub fn assert_unproved(&self, label: &str, properties: &[&str]) -> Value {
        let out = self.aggregate_successes(properties);
        for p in out["properties"].as_array().unwrap() {
            assert_eq!(p["is_success"], json!(false), "{label}: {out}");
        }
        assert_eq!(out["status"], json!("停止"), "{label}: {out}");
        let listed = out["unproved_certificates"].as_array();
        assert!(listed.is_some(), "{label}: {out}");
        let mut listed = strs(&out["unproved_certificates"]);
        listed.sort();
        assert_eq!(listed, properties, "{label}: {out}");
        out
    }
}

/// 列のうち、`check_id` が `id` のもの。
pub fn entry<'a>(out: &'a Value, list: &str, id: &str) -> Option<&'a Value> {
    let mut entries = out[list].as_array().unwrap().iter();
    entries.find(|e| e["check_id"] == id)
}
