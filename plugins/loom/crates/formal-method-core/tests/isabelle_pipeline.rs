//! #433: 定員の例を、実行体の CLI で受付から報告まで通す。判断の段（fm-extract・fm-model・fm-review・fm-diagnose）の
//! 返す契約は固定の値で代え、決定的な段（intake・check-inventory・mapping-rows・check-model・derive-graph・
//! partition-assemble・check-compose・select-method・plan-skeleton・check-plan・run-checks・review-tally・check-det・
//! aggregate・render・validate-contract）を本物で流す。fm-decompose の採否も固定の値で代える。
//! 偽の isabelle で判定と診断の行き先を確かめ、実物があれば同じ経路を実物で流す（`real_`。CI は make test-isabelle）。
#![cfg(unix)]
mod common;

use common::isabelle::{builds, fake, real_isabelle};
use common::{MANIFEST_DIR, assert_conforms, call, run_env};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const RUN: &str = "run-433";
/// plan-skeleton が性質 mp1 に付ける検査の id。
const CHECK: &str = "prop-mp1";
/// 分割全体を採らない理由。候補が 0 件でも段 3 が書く。
const UNSPLIT: &str = "分割の候補が 1 つ以下で分けない";
const NOW: &str = "2026-12-22T00:00:00Z";
const MAIN: &str = "Loom_Capacity.thy";
const NAMES: [&str; 3] = ["ROOT", "Loom_Capacity_Def.thy", MAIN];
const STATEMENT: &str = r#""n \<in> booked cap \<Longrightarrow> n \<le> cap""#;
const PROOF: &str = "by (induct rule: booked.induct) auto";
const GUARD: &str = r#"| book: "n \<in> booked cap \<Longrightarrow> n < cap \<Longrightarrow> Suc n \<in> booked cap""#;
/// 要求の条項（spec.md の行）と、それを表す inventory の要素。
const CLAUSES: [(&str, usize); 4] = [("e1", 3), ("e2", 4), ("e3", 5), ("e4", 6)];

fn fixture(name: &str) -> String {
    fs::read_to_string(
        Path::new(MANIFEST_DIR)
            .join("tests/fixtures/isabelle-capacity")
            .join(name),
    )
    .unwrap()
}

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm-cap-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn meta(kind: &str) -> Value {
    json!({ "schema_version": "1", "contract_kind": kind, "run_id": RUN, "input_digests": [], "created_at": NOW })
}

/// fm-* の段が確定する前と同じく、`validate-contract` を通してから書く。
fn save(state: &Path, rel: &str, kind: &str, payload: Value) -> Value {
    let contract = json!({ "meta": meta(kind), "payload": payload });
    let v = call(
        "validate-contract",
        &json!({ "contract": contract, "expected_space": kind }),
    );
    assert_eq!(v["ok"], json!(true), "{rel}: {v}");
    fs::write(
        state.join(rel),
        serde_json::to_vec_pretty(&contract).unwrap(),
    )
    .unwrap();
    contract
}

fn keys(out: &Value) -> Vec<String> {
    out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect()
}

/// fm-model が書いた theory（定員の例から変えた形）。
struct Model {
    statement: String,
    files: Vec<(String, String)>,
}

impl Model {
    fn capacity() -> Self {
        Self {
            statement: STATEMENT.into(),
            files: NAMES.map(|n| (n.to_string(), fixture(n))).into(),
        }
    }

    fn edit(mut self, file: &str, from: &str, to: &str) -> Self {
        let text = &mut self.files.iter_mut().find(|(n, _)| n == file).unwrap().1;
        assert!(text.contains(from), "{from} が {file} に無い");
        *text = text.replace(from, to);
        self
    }

    /// 定理の命題を、主の theory と契約の両方で変える（契約と一致した別の命題）。
    fn stating(mut self, statement: &str) -> Self {
        self = self.edit(MAIN, STATEMENT, statement);
        self.statement = statement.into();
        self
    }

    /// R2 の遷移条件 `n < cap` を落とした例。
    fn without_guard() -> Self {
        Self::capacity().edit(
            "Loom_Capacity_Def.thy",
            GUARD,
            r#"| book: "n \<in> booked cap \<Longrightarrow> Suc n \<in> booked cap""#,
        )
    }

    /// 条項に無く、決して成り立たない前提。どの命題でも証明できてしまう。
    fn vacuous() -> Self {
        Self::capacity().stating(
            r#""n \<in> booked cap \<Longrightarrow> cap < 0 \<Longrightarrow> n \<le> cap""#,
        )
    }

    /// 引用の中の項の構文の誤り。字句の文法は通り、Isabelle が拒む。
    fn inner_syntax_error() -> Self {
        Self::capacity().stating(r#""n \<in> booked cap \<Longrightarrow> n \<le>""#)
    }

    /// 引用の外の構文の誤り（`where` の欠落）。
    fn outer_syntax_error() -> Self {
        Self::capacity().edit("Loom_Capacity_Def.thy", r#""nat" where"#, r#""nat""#)
    }

    fn unproven() -> Self {
        Self::capacity().edit(MAIN, PROOF, "sorry")
    }
}

/// 1 回の通し。`ws` に要求文書、`state` に契約と記録を置く。
struct Flow {
    dir: PathBuf,
    state: PathBuf,
    spec: String,
    inventory: Value,
    check_model: Value,
    check_plan: Value,
}

impl Flow {
    /// 段 0〜4: 受付・抽出の後、`model` で段 2〜4 を確定する。
    fn prepare(label: &str, model: &Model) -> Self {
        let dir = temp_dir(label);
        let (ws, state) = (dir.join("ws"), dir.join("state"));
        fs::create_dir_all(&ws).unwrap();
        let spec = fixture("spec.md");
        fs::write(ws.join("spec.md"), &spec).unwrap();

        // 段 0: intake
        let intake = call(
            "intake",
            &json!({ "state_dir": state.to_string_lossy(), "run_id": RUN, "workspace": ws.to_string_lossy(),
                     "created_at": NOW,
                     "request": { "targets": [{ "id": "t1", "location": "spec.md" }],
                                  "goals": [{ "id": "g1", "text": "予約数が定員を超えないことを証明する" }] } }),
        );
        assert_eq!(intake["ok"], json!(true), "{intake}");
        let manifest = read(&state.join("out/manifest.json"));
        let target = &manifest["payload"]["targets"][0];
        let content_hash = target["content_hash"].clone();

        // 段 1: fm-extract の返す inventory。条項の行と本文の指紋を出典に持つ。
        let lines: Vec<&str> = spec.lines().collect();
        let elements: Vec<Value> = CLAUSES
            .iter()
            .map(|(id, line)| {
                json!({ "id": id, "source": { "target_id": "t1", "file": "spec.md", "span": format!("L{line}-L{line}"),
                        "quote_hash": sha256_bytes(lines[line - 1].as_bytes()) } })
            })
            .collect();
        let properties = json!([{ "id": "p1", "source_ids": ["e1", "e2", "e3", "e4"], "formalizable": true,
                                  "nonformal_reason": null }]);
        let inventory = json!({ "target_id": "t1", "content_hash": content_hash, "elements": elements,
            "properties": properties, "external_dependencies": [],
            "scanned": [{ "file": "spec.md", "span": format!("L1-L{}", lines.len()), "status": "read", "reason": null }] });
        let ci = call(
            "check-inventory",
            &json!({ "inventory": inventory,
                     "target": { "id": "t1", "content_hash": content_hash,
                                 "files": [{ "path": "spec.md", "text": true, "content": spec }] } }),
        );
        assert_eq!(ci["ok"], json!(true), "{ci}");
        // 契約に残すのは要素と性質。対象と指紋は manifest が持つ
        let mut saved = inventory.clone();
        for k in ["target_id", "content_hash"] {
            saved.as_object_mut().unwrap().remove(k);
        }
        saved["verifiability"] = json!([{ "property_id": "p1", "gaps": [] }]);
        save(&state, "out/inventory.json", "inventory", saved);
        let mut flow = Self {
            dir,
            state,
            spec,
            inventory,
            check_model: Value::Null,
            check_plan: Value::Null,
        };
        flow.model(model);
        flow
    }

    /// 段 2〜4: モデル・対応表・分割・計画を、決定的な検査を通して確定する。直した後の流し直しも同じ state_dir で呼ぶ。
    fn model(&mut self, model: &Model) {
        let (state, inventory) = (&self.state, &self.inventory);
        let properties = &inventory["properties"];
        // 段 2: fm-model の返すモデルと theory、mapping-rows から作る対応表
        let mdir = state.join("out/models/m1");
        fs::create_dir_all(&mdir).unwrap();
        let mut texts = json!({});
        let mut files = Vec::new();
        for (name, text) in &model.files {
            fs::write(mdir.join(name), text).unwrap();
            let r = format!("out/models/m1/{name}");
            files.push(json!({ "ref": r, "digest": sha256_bytes(text.as_bytes()) }));
            texts[r] = json!(text);
        }
        let facts = json!({ "kind": "inductive_property", "state_space": "unbounded", "certificate": "none",
                            "smt_expressible": false });
        let query_ref = format!("out/models/m1/{MAIN}");
        let isabelle = json!({ "session": "Loom_Capacity", "theorem": "within_capacity",
                               "statement": model.statement, "files": files });
        let property = json!({ "id": "mp1", "inventory_property_ids": ["p1"], "query_ref": query_ref,
                               "facts": facts, "isabelle": isabelle });
        let check_model = call(
            "check-model",
            &json!({ "model": { "model_id": "m1", "formalism": "isabelle-hol", "properties": [property] },
                     "smt_files": texts }),
        );
        save(
            state,
            "out/models/m1.json",
            "model",
            json!({ "model_id": "m1", "formalism": "isabelle-hol", "states": [], "events": [], "transitions": [],
                    "queries": [], "properties": [property] }),
        );
        // mapping-rows は出典の位置だけを受け、本文の指紋は inventory が持つ
        let mut located = inventory["elements"].clone();
        for e in located.as_array_mut().unwrap() {
            e["source"].as_object_mut().unwrap().remove("quote_hash");
        }
        let mut rows = call(
            "mapping-rows",
            &json!({ "model_id": "m1", "properties": properties, "elements": located }),
        )["rows"]
            .clone();
        for row in rows.as_array_mut().unwrap() {
            row["relation"] = json!("形式化");
        }
        save(
            state,
            "out/mapping.json",
            "mapping",
            json!({ "rows": rows }),
        );

        // 段 3: fm-decompose は derive-graph の候補を作り直さず、全候補の採否を書いて partition-assemble と
        // check-compose を通す。性質 1 つの isabelle-hol のモデルには状態機械が無く、候補は 0 件で分割しない
        let model_payload = read(&state.join("out/models/m1.json"))["payload"].clone();
        let derived = call(
            "derive-graph",
            &json!({ "models": [{ "ref": "out/models/m1.json", "model": model_payload }], "smt_files": texts }),
        );
        assert_conforms(&derived, "DeriveGraphOutput");
        let candidates = derived["candidates"].clone();
        let decisions: Vec<Value> = candidates
            .as_array()
            .unwrap()
            .iter()
            .map(|c| json!({ "candidate_id": c["id"], "adopted": false, "reason": "性質が 1 つで分ける利点が無い" }))
            .collect();
        let graph_edges: Vec<Value> = derived["graph"]["edges"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| json!({ "id": e["id"], "from": e["from"], "to": e["to"], "kind": e["kind"] }))
            .collect();
        let assembled = call(
            "partition-assemble",
            &json!({ "candidates": candidates.as_array().unwrap().iter()
                         .map(|c| json!({ "id": c["id"], "nodes": c["nodes"] })).collect::<Vec<_>>(),
                     "graph_edges": graph_edges, "decisions": decisions, "boundaries": [] }),
        );
        let mut partitions = json!({ "graph": derived["graph"], "candidates": candidates, "decisions": decisions,
            "adopted": assembled["adopted"], "parts": assembled["parts"], "boundaries": assembled["boundaries"],
            "contracts": [], "composition_conditions": [] });
        let compose = call(
            "check-compose",
            &json!({ "partitions": partitions, "candidates": candidates, "graph": derived["graph"],
                     "models": [{ "id": "m1", "property_ids": ["mp1"] }], "smt_files": texts }),
        );
        assert_eq!(compose["ok"], json!(true), "{compose}");
        partitions["criteria"] = derived["criteria"].clone();
        partitions["correspondence"] = compose["correspondence"].clone();
        partitions["reason"] = json!(UNSPLIT);
        save(state, "out/partitions.json", "partitions", partitions);

        // 段 4: fm-plan は select-method と plan-skeleton の出力を写し、check-plan で確かめる
        let mut selected = facts.clone();
        selected["id"] = json!("p1");
        let s =
            call("select-method", &json!({ "properties": [selected] }))["selections"][0].clone();
        assert_eq!(s["adapter"], json!("isabelle"));
        let parts = read(&state.join("out/partitions.json"))["payload"].clone();
        let skeleton = call(
            "plan-skeleton",
            &json!({ "models": [{ "model_id": "m1", "formalism": s["formalism"], "properties": [{
                         "id": "mp1", "inventory_property_ids": ["p1"], "query_ref": query_ref,
                         "isabelle": isabelle, "sanity": [] }] }],
                     "partitions": { "parts": parts["parts"], "boundaries": parts["boundaries"],
                                     "contracts": parts["contracts"],
                                     "composition_conditions": parts["composition_conditions"] },
                     "excluded_property_ids": [],
                     "targets": [{ "target_id": "mp1", "tool_time_limit_seconds": 300, "assumptions": [],
                                   "scope": "全ての定員と予約数" }] }),
        );
        let plan = json!({
            "selection": [{ "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "isabelle" }],
                "chosen": { "tool": s["adapter"], "formalism": s["formalism"], "guarantee": s["guarantee"],
                            "reason_code": s["reason_code"], "reason": "到達する予約数の集合の帰納で示す" },
                "facts": facts }],
            "checks": skeleton["checks"], "sanity": [], "mutations": [] });
        let check_plan = call(
            "check-plan",
            &json!({ "plan": plan, "eligible": ["p1"], "property_ids": ["p1"], "smt_files": texts,
                     "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"],
                                  "query_ref": query_ref, "isabelle": isabelle }] }),
        );
        save(state, "out/plan.json", "plan", plan);
        self.check_model = check_model;
        self.check_plan = check_plan;
    }

    /// 段 5: run-checks。`path` の先頭に isabelle を置く。
    fn run_checks(&self, path: &str) -> Value {
        self.run_checks_within(path, None)
    }

    /// `budget_seconds` は依頼元の時間の上限。
    fn run_checks_within(&self, path: &str, budget_seconds: Option<u64>) -> Value {
        let mut req =
            json!({ "state_dir": self.state.to_string_lossy(), "now": "2026-12-22T00:00:01Z" });
        if let Some(b) = budget_seconds {
            req["budget_seconds"] = json!(b);
        }
        let o = run_env(&["run-checks"], &req.to_string(), &[("PATH", path)]);
        assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
        let out: Value = serde_json::from_str(o.stdout.trim_end()).unwrap();
        assert_conforms(&out, "RunChecksOutput");
        let rec = read(&self.state.join("out/checks/prop-mp1.json"));
        assert_conforms(&rec, "ContractChecks");
        rec
    }

    /// 段 6〜8: fm-review の fidelity と fm-diagnose の契約を確定し、check-det → aggregate → render で報告する。
    fn report(&self, rec: &Value, fidelity: &[(&str, &str)], causes: Value) -> Report {
        let items: Vec<Value> = fidelity
            .iter()
            .map(|(r, res)| json!({ "ref": r, "result": res }))
            .collect();
        let findings: Vec<Value> = fidelity
            .iter()
            .filter(|(_, res)| *res == "成り立たない")
            .map(|(r, _)| json!({ "ref": r }))
            .collect();
        fs::create_dir_all(self.state.join("out/reviews")).unwrap();
        let tally = call(
            "review-tally",
            &json!({ "items": items, "findings": findings }),
        )["result"]
            .clone();
        save(
            &self.state,
            "out/reviews/fidelity.json",
            "reviews",
            json!({ "aspect": "fidelity", "reviewer_model": "fixture", "passed_inputs": [], "items": items,
                    "findings": findings, "judgments": [], "result": tally }),
        );
        save(
            &self.state,
            "out/causes.json",
            "causes",
            json!({ "causes": causes, "questions": [] }),
        );

        let p = &rec["payload"];
        let partitions = read(&self.state.join("out/partitions.json"))["payload"].clone();
        let adopted = partitions["adopted"].as_bool().unwrap();
        let fidelity = read(&self.state.join("out/reviews/fidelity.json"))["payload"].clone();
        let det = call(
            "check-det",
            &json!({ "checks": [{ "id": CHECK, "kind": "property", "end": p["end"], "proof": p["proof"],
                                  "evidence_paths": p["evidence_paths"] }],
                     "inventories": [], "models": [{ "id": "m1", "property_ids": ["mp1"] }],
                     "partitions_adopted": adopted, "judgments": [],
                     "reviews": [{ "aspect": fidelity["aspect"], "result": fidelity["result"],
                                   "findings": fidelity["findings"] }] }),
        );
        assert_conforms(&det, "CheckDetOutput");
        let check = det["checks"][0].clone();
        let has_counterexample = !p["counterexample"].is_null();
        let agg = call(
            "aggregate",
            &json!({
                "state_dir": &self.state,
                "properties": [{ "id": "p1", "facts": {
                    "check_verdicts": [check["verdict"]], "formalizable": true, "depends_on_question": false,
                    "correspondence": true, "meaning_confirmed": fidelity["result"] == json!("成り立つ"),
                    "deterministic_confirmed": true, "composition_applies": adopted, "composition_confirmed": false,
                    "detection_performed": false, "detection_confirmed": false, "alternative_confirmed": false,
                    "no_suitable_tool": false } }],
                "confirmations_unresolved": false, "uncovered_combinations": 0, "pending_questions": 0,
                "all_records_saved": true, "detection_unconfirmed": 0,
                "has_counterexample": has_counterexample,
                "has_unrunnable": !p["unavailable_reason"].is_null() }),
        );
        let counterexamples: Vec<Value> = if has_counterexample {
            vec![p["counterexample"].clone()]
        } else {
            vec![]
        };
        let mut props = agg["properties"].clone();
        props[0]["check_ids"] = json!([CHECK]);
        let causes = read(&self.state.join("out/causes.json"))["payload"]["causes"].clone();
        let result = save(
            &self.state,
            "out/result.json",
            "result",
            json!({ "status": agg["status"], "verified_scope": {}, "properties": props, "checks": det["checks"],
                    "models": ["m1"], "decomposition": partitions,
                    "confirmations": { "deterministic": det["confirmations"], "meaning": det["meaning"],
                    "judgments": [] }, "unverified": agg["unmet"], "counterexamples": counterexamples,
                    "causes": causes, "questions": [], "records": {}, "stop_report": null, "performance": {} }),
        );
        let markdown = call("render", &json!({ "result": result["payload"] }))["markdown"]
            .as_str()
            .unwrap()
            .to_string();
        Report {
            check,
            agg,
            result: result["payload"].clone(),
            markdown,
        }
    }
}

struct Report {
    check: Value,
    agg: Value,
    result: Value,
    markdown: String,
}

impl Report {
    fn verified(&self) -> bool {
        self.agg["properties"][0]["is_success"] == json!(true)
    }

    /// 空虚な前提の証明。検査は成功のままで原因にも載せず、fidelity の指摘が完了を拒み、直す段と流し直し方を示す。
    fn assert_proved_but_stopped_by_fidelity(&self) {
        assert_eq!(self.check["verdict"], json!("成功"), "{}", self.check);
        assert_eq!(self.check["proof_result"], json!("proved"));
        assert_eq!(self.check["return_to"], Value::Null);
        assert_eq!(self.result["causes"], json!([]));
        assert_eq!(self.result["counterexamples"], json!([]));
        assert_eq!(self.agg["status"], json!("停止"), "{}", self.agg);
        assert!(!self.verified(), "空虚な前提の証明を検証済みにした");
        let m = &self.result["confirmations"]["meaning"][0];
        assert_eq!(m["aspect"], json!("fidelity"));
        assert_eq!(m["finding_refs"], json!(["mp1"]));
        assert_eq!(m["return_to"]["stage"], json!("model"));
        let rerun = m["return_to"]["rerun"].as_str().unwrap();
        for want in [
            &format!("{CHECK}（property）: 成功（proved）"),
            "## 確認",
            "- fidelity: 成り立たない（指摘: mp1）",
            &format!("直す段: model。{rerun}"),
            "## 未検証",
            "必要な性質が検証の成功でない",
        ] {
            assert!(self.markdown.contains(want), "{want}: {}", self.markdown);
        }
        assert!(!self.markdown.contains("## 原因"), "{}", self.markdown);
    }

    /// 証明が成功しなかったときの報告。反例と混同せず、直す段と流し直し方とログを示す。
    fn assert_sent_back(&self, verdict: &str, proof: &str, stage: &str) {
        assert_eq!(self.check["verdict"], json!(verdict), "{}", self.check);
        assert_eq!(self.check["proof_result"], json!(proof));
        assert_eq!(self.check["return_to"]["stage"], json!(stage));
        assert_ne!(self.check["verdict"], json!("反例"));
        assert_eq!(self.result["counterexamples"], json!([]));
        assert_eq!(self.agg["status"], json!("停止"));
        assert!(!self.verified());
        assert!(
            self.markdown
                .contains(&format!("{CHECK}（property）: {verdict}（{proof}）")),
            "{}",
            self.markdown
        );
        assert!(
            self.markdown.contains(&format!("直す段: {stage}")),
            "{}",
            self.markdown
        );
    }
}

/// fm-diagnose の契約。出典の条項とモデルの箇所を根拠に持つ。
fn cause(cause: &str, clause: &str, model_ref: &str, missing: Option<&str>) -> Value {
    json!([{ "subject": { "kind": "proof", "check_id": CHECK }, "cause": cause,
             "evidence": [{ "source": { "target_id": "t1", "file": "spec.md", "span": clause } },
                          { "model": model_ref }],
             "rejected": [{ "cause": "対象が性質を満たさない", "reason": "証明の失敗は命題が偽であることを示さない" }],
             "missing_evidence": missing }])
}

const OK: [(&str, &str); 1] = [("mp1", "成り立つ")];

#[test]
fn the_proof_is_traced_from_the_clauses_to_the_result() {
    let flow = Flow::prepare("ok", &Model::capacity());
    assert_eq!(flow.check_model["ok"], json!(true), "{}", flow.check_model);
    assert_eq!(flow.check_plan["ok"], json!(true), "{}", flow.check_plan);
    let rec = flow.run_checks(&fake(&flow.dir, "receipt proved"));
    let r = flow.report(&rec, &OK, json!([]));
    assert_eq!(r.check["verdict"], json!("成功"));
    assert_eq!(r.check["return_to"], Value::Null);
    assert_eq!(r.agg["status"], json!("完了"), "{}", r.agg);
    assert!(r.verified());

    // 条項 → inventory の要素と性質 → 対応表 → モデルの性質と対象定理 → 計画の検査 → 記録 → 結果
    let st = &flow.state;
    let lines: Vec<&str> = flow.spec.lines().collect();
    let inv = read(&st.join("out/inventory.json"))["payload"].clone();
    for (i, (id, line)) in CLAUSES.iter().enumerate() {
        let e = &inv["elements"][i];
        assert_eq!(e["id"], json!(id));
        assert_eq!(
            e["source"]["quote_hash"],
            json!(sha256_bytes(lines[line - 1].as_bytes()))
        );
    }
    assert_eq!(lines[5], "R4. 予約数は定員を超えない。");
    let rows = read(&st.join("out/mapping.json"))["payload"]["rows"].clone();
    let spans: Vec<&str> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["source"]["span"].as_str().unwrap())
        .collect();
    assert_eq!(spans, ["L3-L3", "L4-L4", "L5-L5", "L6-L6"]);
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .all(|r| r["property_id"] == json!("p1"))
    );
    let mp = read(&st.join("out/models/m1.json"))["payload"]["properties"][0].clone();
    assert_eq!(mp["inventory_property_ids"], json!(["p1"]));
    // 分割の段: 候補は derive-graph のままで全てに採否があり、不採用は計画と結果に渡る
    let parts = read(&st.join("out/partitions.json"));
    assert_conforms(&parts, "ContractPartitions");
    let parts = &parts["payload"];
    assert_eq!(parts["adopted"], json!(false));
    let ids = |v: &Value, k: &str| -> Vec<Value> {
        v.as_array().unwrap().iter().map(|x| x[k].clone()).collect()
    };
    assert_eq!(
        ids(&parts["decisions"], "candidate_id"),
        ids(&parts["candidates"], "id")
    );
    let node = &parts["graph"]["nodes"][0];
    assert_eq!(node["id"], json!("prop:m1/mp1"));
    assert_eq!(
        node["location"],
        json!({ "file": "out/models/m1.json", "pointer": "/properties/0" })
    );
    // 段 8 は段 3 の payload に何も足さない
    let d = &r.result["decomposition"];
    assert_eq!(d, parts);
    assert_eq!(d["candidates"], json!([]));
    assert_eq!(d["reason"], json!(UNSPLIT));
    assert_eq!(d["criteria"]["algorithm"], json!("writer-merge-scc/1"));
    assert!(d["correspondence"]["matched"].is_array(), "{d}");
    assert_eq!(
        r.result["confirmations"]["meaning"][0]["return_to"],
        Value::Null
    );
    let plan = read(&st.join("out/plan.json"))["payload"].clone();
    assert_eq!(plan["checks"][0]["target_id"], json!(mp["id"]));
    let proof = &rec["payload"]["proof"];
    assert_eq!(proof["theorem"], json!("Loom_Capacity.within_capacity"));
    assert_eq!(proof["statement"], json!(STATEMENT.trim_matches('"')));
    assert_eq!(r.result["properties"][0]["check_ids"], json!([CHECK]));
    assert!(
        r.markdown.contains("prop-mp1（property）: 成功（proved）"),
        "{}",
        r.markdown
    );
    assert!(
        r.markdown.contains("ログ: out/checks/prop-mp1.stdout.txt"),
        "{}",
        r.markdown
    );
}

#[test]
fn a_dropped_guard_is_an_unproven_model_not_a_counterexample_and_is_rerun_after_the_fix() {
    let flow = Flow::prepare("guard", &Model::without_guard());
    // 字句の文法と対応の照合は、遷移条件の欠落を見ない
    assert_eq!(flow.check_model["ok"], json!(true), "{}", flow.check_model);
    let rec = flow.run_checks(&fake(
        &flow.dir,
        "echo '*** Failed to finish proof'; exit 1",
    ));
    assert!(rec["payload"]["counterexample"].is_null());
    let r = flow.report(
        &rec,
        &[("mp1", "成り立たない")],
        cause(
            "形式モデルの欠陥",
            "L4-L4",
            "out/models/m1/Loom_Capacity_Def.thy の book",
            None,
        ),
    );
    r.assert_sent_back("実行失敗", "proof_failed", "model");
    assert_eq!(r.result["causes"][0]["subject"]["kind"], json!("proof"));
    assert!(
        r.markdown.contains("- proof prop-mp1: 形式モデルの欠陥"),
        "{}",
        r.markdown
    );

    // 直す段で遷移条件を戻し、同じ state_dir で流し直す
    let mut flow = flow;
    flow.model(&Model::capacity());
    assert_eq!(flow.check_model["ok"], json!(true), "{}", flow.check_model);
    let rec = flow.run_checks(&fake(&flow.dir, "receipt proved"));
    assert_eq!(builds(&flow.dir), 2, "直した対象を流し直していない");
    let r = flow.report(&rec, &OK, json!([]));
    assert!(r.verified());
}

#[test]
fn a_vacuous_assumption_is_proved_but_the_fidelity_review_stops_it() {
    let flow = Flow::prepare("vacuous", &Model::vacuous());
    assert_eq!(flow.check_model["ok"], json!(true), "{}", flow.check_model);
    let rec = flow.run_checks(&fake(&flow.dir, "receipt proved"));
    assert_eq!(rec["payload"]["proof"]["result"], json!("proved"));
    // 定理は証明されたまま。前提 `cap < 0` に出典の条項が無いことは fidelity の指摘として別に止める
    let r = flow.report(&rec, &[("mp1", "成り立たない")], json!([]));
    r.assert_proved_but_stopped_by_fidelity();
}

#[test]
fn a_syntax_error_inside_a_term_fails_the_build_and_is_sent_back_to_the_model() {
    let flow = Flow::prepare("inner", &Model::inner_syntax_error());
    assert_eq!(flow.check_model["ok"], json!(true), "{}", flow.check_model);
    let rec = flow.run_checks(&fake(&flow.dir, "echo '*** Inner syntax error'; exit 1"));
    let log = fs::read_to_string(flow.state.join("out/checks/prop-mp1.stdout.txt")).unwrap();
    assert!(log.contains("Inner syntax error"), "{log}");
    let r = flow.report(
        &rec,
        &OK,
        cause(
            "形式モデルの欠陥",
            "L6-L6",
            "out/models/m1/Loom_Capacity.thy の within_capacity",
            None,
        ),
    );
    r.assert_sent_back("実行失敗", "proof_failed", "model");
}

#[test]
fn an_outer_syntax_error_and_a_missing_proof_stop_before_isabelle_starts() {
    for (label, model, want) in [
        ("outer", Model::outer_syntax_error(), "unsupported_syntax"),
        ("sorry", Model::unproven(), "proof_omitted"),
    ] {
        let flow = Flow::prepare(label, &model);
        // fm-model が直せる段で欠陥になる
        assert!(
            keys(&flow.check_model)
                .iter()
                .any(|k| k.starts_with("isabelle-grammar")),
            "{label}: {}",
            flow.check_model
        );
        let rec = flow.run_checks(&fake(&flow.dir, "receipt proved"));
        assert_eq!(builds(&flow.dir), 0, "{label}: Isabelle を起こした");
        let r = flow.report(
            &rec,
            &OK,
            cause("形式モデルの欠陥", "L6-L6", "out/models/m1", None),
        );
        r.assert_sent_back("未実行", want, "model");
    }
}

#[test]
fn a_caller_time_limit_is_sent_back_to_the_request() {
    let flow = Flow::prepare("budget", &Model::capacity());
    let rec = flow.run_checks_within(&fake(&flow.dir, "sleep 30"), Some(5));
    assert_eq!(builds(&flow.dir), 1, "Isabelle を起こす前に終わった");
    assert_eq!(rec["payload"]["end"]["time_limit_hit"], json!("依頼元"));
    let r = flow.report(&rec, &OK, json!([]));
    r.assert_sent_back("時間切れ", "timeout", "request");
}

// ---- 直す段（check-det・render） ----

const RAISE_REQUEST_LIMIT: &str = "依頼の time_limit_seconds を大きくして依頼し直す";

/// 上限に達した側ごとの終わり方。`null` は道具の異常終了。
fn end(time_limit_hit: Value) -> Value {
    let (tool_result, abnormal, stopped_by) = match time_limit_hit.as_str() {
        Some("依頼元") => ("なし", false, json!("時間")),
        Some("道具") => ("判定できない", false, Value::Null),
        _ => ("なし", true, Value::Null),
    };
    json!({ "started": true, "tool_result": tool_result, "abnormal_exit": abnormal,
            "unreadable_output": false, "stopped_by": stopped_by, "time_limit_hit": time_limit_hit })
}

fn check_det(result: &str, time_limit_hit: Value) -> Value {
    let det = call(
        "check-det",
        &json!({ "checks": [{ "id": "c1", "kind": "property", "end": end(time_limit_hit),
                              "proof": { "result": result } }] }),
    );
    let check = det["checks"][0].clone();
    assert!(!check["verdict"].is_null(), "起こらない end: {check}");
    check
}

#[test]
fn a_timeout_at_the_caller_limit_returns_to_the_request() {
    let check = check_det("timeout", json!("依頼元"));
    assert_eq!(check["verdict"], json!("時間切れ"));
    assert_eq!(
        check["return_to"],
        json!({ "stage": "request", "rerun": RAISE_REQUEST_LIMIT })
    );
}

/// 上限に達した側で段が変わるのは timeout の依頼元だけ（上の test）。
#[test]
fn every_other_proof_result_keeps_its_stage_whoever_set_the_limit() {
    let stages = [
        ("proved", None),
        ("theorem_missing", Some("model")),
        ("statement_mismatch", Some("model")),
        ("proof_omitted", Some("model")),
        ("oracle_used", Some("model")),
        ("axiom_added", Some("model")),
        ("stale_input", Some("model")),
        ("invalid_target", Some("model")),
        ("unsupported_syntax", Some("model")),
        ("proof_failed", Some("model")),
        ("vacuous_premise", Some("model")),
        ("stale_result", Some("checks")),
        ("no_evidence", Some("checks")),
        ("not_finished", Some("checks")),
        ("timeout", Some("plan")),
    ];
    let schema = common::schema();
    let mut all: Vec<&str> = schema["$defs"]["ProofResult"]["enum"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut listed: Vec<&str> = stages.iter().map(|(r, _)| *r).collect();
    all.sort_unstable();
    listed.sort_unstable();
    assert_eq!(listed, all, "表に無い理由がある");

    for (result, stage) in stages {
        for hit in [Value::Null, json!("道具"), json!("依頼元")] {
            if result == "timeout" && hit == json!("依頼元") {
                continue;
            }
            let check = check_det(result, hit.clone());
            let rt = check.get("return_to").expect("proof があれば欄を持つ");
            let Some(stage) = stage else {
                assert!(rt.is_null(), "{result} × {hit}: {rt}");
                continue;
            };
            assert_eq!(rt["stage"], json!(stage), "{result} × {hit}");
            let rerun = rt["rerun"].as_str().unwrap();
            assert!(!rerun.is_empty(), "{result} × {hit}");
            assert_ne!(rerun, RAISE_REQUEST_LIMIT, "{result} × {hit}");
        }
    }
}

#[test]
fn a_check_without_a_proof_has_no_return_to() {
    for hit in [Value::Null, json!("道具"), json!("依頼元")] {
        // 記録の proof は、無い検査では null になる
        for proof in [None, Some(Value::Null)] {
            let mut item = json!({ "id": "c1", "kind": "property", "end": end(hit.clone()) });
            if let Some(p) = proof {
                item["proof"] = p;
            }
            let check = call("check-det", &json!({ "checks": [item] }))["checks"][0].clone();
            assert!(check.get("return_to").is_none(), "{hit}: {check}");
        }
    }
}

#[test]
fn render_writes_the_same_line_for_a_check_and_a_review() {
    let rt = |stage: &str| json!({ "stage": stage, "rerun": format!("{stage} を直す") });
    let markdown = call(
        "render",
        &json!({ "result": { "status": "停止", "properties": [],
            "checks": [
                { "id": "c1", "kind": "property", "verdict": "時間切れ", "proof_result": "timeout",
                  "return_to": rt("request"), "evidence_paths": ["c1.txt"] },
                { "id": "c2", "kind": "property", "verdict": "成功", "proof_result": "proved", "return_to": null },
                { "id": "c3", "kind": "property", "verdict": "反例" }],
            "confirmations": { "deterministic": [], "judgments": [], "meaning": [
                { "aspect": "fidelity", "result": "成り立たない", "finding_refs": ["mp1"], "return_to": rt("model") },
                { "aspect": "extraction", "result": "成り立つ", "finding_refs": [], "return_to": null }] } } }),
    )["markdown"]
        .as_str()
        .unwrap()
        .to_string();
    let want = "\
## 検査

- c1（property）: 時間切れ（timeout）
  - 直す段: request。request を直す
  - ログ: c1.txt
- c2（property）: 成功（proved）
- c3（property）: 反例

## 確認

- fidelity: 成り立たない（指摘: mp1）
  - 直す段: model。model を直す
- extraction: 成り立つ
";
    assert!(markdown.contains(want), "{markdown}");
}

// ---- 実物の Isabelle ----

#[test]
fn real_isabelle_runs_the_capacity_example_and_its_failures() {
    let Some((_, path)) = real_isabelle() else {
        return;
    };
    let cases = [
        ("capacity", Model::capacity(), ("成功", "proved")),
        (
            "dropped-guard",
            Model::without_guard(),
            ("実行失敗", "proof_failed"),
        ),
        ("vacuous", Model::vacuous(), ("成功", "proved")),
        (
            "inner-syntax",
            Model::inner_syntax_error(),
            ("実行失敗", "proof_failed"),
        ),
        (
            "outer-syntax",
            Model::outer_syntax_error(),
            ("未実行", "unsupported_syntax"),
        ),
        ("sorry", Model::unproven(), ("未実行", "proof_omitted")),
    ];
    println!("| 例 | 判定 | 理由 | 直す段 |\n|---|---|---|---|");
    let mut wrong = Vec::new();
    for (label, model, want) in cases {
        let flow = Flow::prepare(label, &model);
        let rec = flow.run_checks(&path);
        let p = &rec["payload"];
        let got = (
            p["verdict"].as_str().unwrap(),
            p["proof"]["result"].as_str().unwrap_or("-"),
        );
        let fidelity: &[(&str, &str)] = if label == "vacuous" {
            &[("mp1", "成り立たない")]
        } else {
            &OK
        };
        let r = flow.report(&rec, fidelity, json!([]));
        // 判定がずれたときは下の wrong にログ付きで残す
        if label == "vacuous" && got == want {
            r.assert_proved_but_stopped_by_fidelity();
        }
        println!(
            "| {label} | {} | {} | {} |",
            got.0, got.1, r.check["return_to"]["stage"]
        );
        if got != want || !p["counterexample"].is_null() || (label != "capacity" && r.verified()) {
            let log = fs::read_to_string(flow.state.join("out/checks/prop-mp1.stdout.txt"))
                .unwrap_or_default();
            wrong.push(format!("{label}: 期待 {want:?}\n{p}\n{log}"));
        }
        if label == "capacity" && !r.verified() {
            wrong.push(format!("capacity: 検証済みにならない {}", r.agg));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
