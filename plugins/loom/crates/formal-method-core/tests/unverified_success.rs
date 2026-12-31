//! 確かめていない性質が `検証済み` になる 6 つの経路を、CLI の入出力で塞ぐ。
//! 1. z3 の補題の query がモデルの補題でない 2. `成功` を渡された性質に当たる検査が計画に無い 3. z3 の検査が `sat` を期待する
//! 4. 渡された `成功` が記録の判定と食い違う 5. z3 の性質の検査の入力がモデルの query 1 つでない 6. sanity が `sat` を期待しない
//!
//! 実物の z3 のテストは `LOOM_REQUIRE_CONTAINER=1` のときだけ流す。偽の z3 で決められるものは必ず流す。
//! 表は、最初に食い違った行で止めずに全ての行を見てから落とす。
#![cfg(unix)]
mod common;
#[allow(dead_code)]
#[path = "common/potential.rs"]
mod potential;

use common::container::{BROKEN, assert_container_memory, failure_of, real_image, with_container};
use common::{assert_conforms, call, strs};
use formal_method_core::storage::sha256_bytes;
use potential::{
    Stage, assert_lost_answer, check_model, defect_keys, entry, no_claim, push, remove,
};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

const CHECK: &str = "c1";
const QUERY: &str = "q/lemma.smt2";
/// 結論の否定（`(not …)`）を含む query だけが矛盾する。正しい補題への z3 の答えと同じ。
const HOLDS: &str = "case \"$INPUT\" in *'(not '*) echo unsat ;; *) echo sat ;; esac";

type Clauses = &'static [(&'static str, &'static str)];
const RULE_PREMISE_GOAL: Clauses = &[("r", "rule"), ("p", "premise"), ("g", "goal")];
const PREMISE_GOAL: Clauses = &[("p", "premise"), ("g", "goal")];

/// n が 0 以上で f が n + 1 なら、f は正。
const LEMMA: &str = "(declare-const n Int)
(declare-const f Int)
(assert (! (= f (+ n 1)) :named r))
(assert (! (>= n 0) :named p))
(assert (! (not (> f 0)) :named g))
(check-sat)
";

/// モデルの規則と無関係に `unsat` になる query。
const UNRELATED: &str =
    "(declare-const z Int)\n(assert (! (not (=> (> z 0) (>= z 0))) :named g))\n(check-sat)\n";

/// 1 つの性質 mp1（p1）のモデルと、それを確かめる検査 c1 の計画と、入力。
struct Case {
    model: Value,
    plan: Value,
    files: Vec<(String, String)>,
}

type Edit = fn(&Stage, &mut Case);

impl Case {
    fn new(selection: Value, query: &str, clauses: Clauses) -> Self {
        let facts = selection["facts"].clone();
        Self {
            model: json!({ "model_id": "m1", "formalism": "smt-lib", "states": [], "events": [],
                "transitions": [], "queries": [QUERY], "properties": [{ "id": "mp1",
                    "inventory_property_ids": ["p1"], "query_ref": QUERY, "facts": facts,
                    "clauses": clauses_of(clauses) }] }),
            plan: json!({ "selection": [selection], "sanity": [], "mutations": [],
                "checks": [check(CHECK, "property", "mp1", &["p1"], QUERY)] }),
            files: vec![(QUERY.into(), query.into())],
        }
    }

    fn lemma(query: &str, clauses: Clauses) -> Self {
        Self::new(lemma_selection(), query, clauses)
    }

    /// 証明を主張しない、範囲を限った検査。
    fn plain() -> Self {
        Self::new(no_claim("p1"), LEMMA, RULE_PREMISE_GOAL)
    }

    fn property(&mut self) -> &mut Value {
        &mut self.model["properties"][0]
    }

    fn selection(&mut self) -> &mut Value {
        &mut self.plan["selection"][0]
    }

    fn check(&mut self) -> &mut Value {
        &mut self.plan["checks"][0]
    }

    fn query(&mut self) -> &mut String {
        &mut self.files[0].1
    }

    fn swap(&mut self, from: &str, to: &str) {
        let query = self.query();
        assert!(query.contains(from), "{from} が {query} に無い");
        *query = query.replace(from, to);
    }

    /// 問いの前に命令を足す。
    fn prepend(&mut self, commands: &str) {
        self.query().insert_str(0, commands);
    }

    fn unrelated(&mut self) {
        *self.query() = UNRELATED.into();
        self.property()["clauses"] = clauses_of(&[("g", "goal")]);
    }

    fn put(&self, s: &Stage) {
        for (rel, text) in &self.files {
            s.put(rel, text);
        }
        s.put_model(&self.model);
        s.put_plan(&self.plan);
    }

    fn run(&self, s: &Stage) -> Value {
        self.put(s);
        s.run(json!({}))
    }

    /// 同じ計画・モデル・入力を `check-plan` に渡した欠陥の key。
    fn check_plan(&self) -> Vec<String> {
        let properties = self.model["properties"].as_array().unwrap().iter();
        let models: Vec<Value> = properties
            .map(|p| {
                json!({ "id": p["id"], "model_id": self.model["model_id"], "query_ref": p["query_ref"],
                    "inventory_property_ids": p["inventory_property_ids"] })
            })
            .collect();
        let files = self.files.iter().map(|(k, v)| (k.clone(), json!(v)));
        let out = call(
            "check-plan",
            &json!({ "plan": self.plan, "models": models, "eligible": ["p1"],
                "property_ids": ["p1"], "smt_files": Value::Object(files.collect()) }),
        );
        assert_conforms(&out, "CheckPlanOutput");
        defect_keys(&out)
    }

    fn check_model(&self) -> Value {
        let files = self.files.iter().map(|(k, v)| (k.clone(), json!(v)));
        check_model(&self.model, Value::Object(files.collect()))
    }
}

fn clauses_of(clauses: &[(&str, &str)]) -> Value {
    clauses
        .iter()
        .map(|(name, role)| json!({ "name": name, "role": role }))
        .collect()
}

fn check(id: &str, kind: &str, target: &str, properties: &[&str], input: &str) -> Value {
    json!({ "id": id, "kind": kind, "target_id": target, "model_id": "m1",
        "inventory_property_ids": properties, "adapter": "z3", "input_refs": [input],
        "expected": "unsat", "tool_time_limit_seconds": 20, "depends_on": [] })
}

fn lemma_selection() -> Value {
    json!({ "property_id": "p1",
        "facts": { "kind": "parametric_generality", "state_space": "unbounded",
            "certificate": "none", "smt_expressible": true },
        "candidates": [{ "role": "検証器", "name": "z3" }],
        "chosen": { "tool": "z3", "formalism": "smt-lib", "guarantee": "無界の証明",
            "reason_code": "parametric-smt-lemma", "reason": "任意の n で成り立つ" } })
}

/// 偽の z3 が、どの query にも `reply` で答える状態空間。
fn fake(label: &str, reply: &str) -> Stage {
    let s = Stage::fake(label);
    s.auxiliary(reply);
    s
}

/// 表の食い違いを溜める。
#[derive(Default)]
struct Mismatches(Vec<String>);

impl Mismatches {
    fn expect(&mut self, holds: bool, message: impl FnOnce() -> String) {
        if !holds {
            self.0.push(message());
        }
    }

    fn equal(&mut self, label: &str, what: &str, got: &Value, want: Value) {
        self.expect(*got == want, || {
            format!("{label}: {what} が {got}（期待 {want}）")
        });
    }

    /// 検査を流さず、理由を残し、記録を置かない。
    fn refused(&mut self, label: &str, s: &Stage, out: &Value, id: &str) {
        let executed = entry(out, "executed", id);
        self.expect(executed.is_none(), || {
            format!("{label}: 流した: {}", executed.unwrap()["verdict"])
        });
        let reason = entry(out, "skipped", id).and_then(|e| e["reason"].as_str());
        self.expect(reason.is_some_and(|r| !r.is_empty()), || {
            format!("{label}: 流さない理由が無い")
        });
        self.expect(!s.has_record(id), || format!("{label}: 記録が残った"));
    }

    /// 流さない理由が `words` を全て示す。
    fn reason(&mut self, label: &str, out: &Value, id: &str, words: &[&str]) {
        let reason = entry(out, "skipped", id).map(|e| e["reason"].to_string());
        let reason = reason.unwrap_or_default();
        for word in words {
            self.expect(reason.contains(word), || {
                format!("{label}: 理由が {word} を指さない: {reason}")
            });
        }
    }

    /// 検査 `id` の記録は無いものとして扱い、p1 を止める。
    fn stopped(&mut self, label: &str, s: &Stage, id: &str) {
        let out = s.aggregate(&[("p1", &["成功"])]);
        let p1 = &out["properties"][0]["verdict"];
        self.equal(label, "p1 の判定", p1, json!(["未実行"]));
        let missing = &out["missing_checks"];
        self.equal(label, "missing_checks", missing, json!([id]));
        self.equal(label, "status", &out["status"], json!("停止"));
    }

    /// 渡した `成功` を証明が裏づけず、p1 が検証済みにならない。
    fn unproved(&mut self, label: &str, s: &Stage) -> Value {
        let out = s.aggregate(&[("p1", &["成功"])]);
        let p1 = &out["properties"][0];
        self.expect(p1["is_success"] == json!(false), || {
            format!("{label}: p1 が {}", p1["verdict"])
        });
        self.equal(label, "status", &out["status"], json!("停止"));
        let listed = &out["unproved_certificates"];
        self.equal(label, "unproved_certificates", listed, json!(["p1"]));
        out
    }

    fn finish(self) {
        let Self(all) = self;
        assert!(all.is_empty(), "{} 件:\n{}", all.len(), all.join("\n"));
    }
}

fn verdict_and_proof(record: &Value) -> Value {
    json!([record["verdict"], record["proof"]["result"]])
}

/// 記録を `check-det` に通した検査。
fn judged(record: &Value) -> Value {
    let input = json!({ "checks": [{ "id": CHECK, "kind": "property", "end": record["end"],
        "proof": record["proof"] }] });
    let out = call("check-det", &input);
    assert_conforms(&out, "CheckDetOutput");
    out["checks"][0].clone()
}

// ---- 経路 1: 補題の query の形 ----

/// query か節だけで決まる、補題でない形。`check-model` も同じものを拒む。
fn malformed_lemmas() -> Vec<(&'static str, Edit)> {
    vec![
        ("goal しか無い無関係な恒真", |_, c| c.unrelated()),
        ("結論に goal の役が無い", |_, c| {
            c.property()["clauses"][2]["role"] = json!("premise")
        }),
        ("rule・premise・goal でない役", |_, c| {
            c.property()["clauses"][0]["role"] = json!("note")
        }),
        ("節が空", |_, c| c.property()["clauses"] = json!([])),
        ("節を書かない", |_, c| remove(c.property(), "clauses")),
        ("query に無い節", |_, c| {
            push(
                &mut c.property()["clauses"],
                json!({ "name": "extra", "role": "rule" }),
            )
        }),
        ("節に無い assert", |_, c| {
            c.prepend("(assert (! false :named extra))\n")
        }),
        ("名前の無い assert", |_, c| {
            c.prepend("(assert false)\n")
        }),
        ("assert の名前が節と違う", |_, c| {
            c.swap(":named p)", ":named q)")
        }),
        ("assert と節の両方で名前が重なる", |_, c| {
            c.prepend("(assert (! false :named p))\n");
            push(
                &mut c.property()["clauses"],
                json!({ "name": "p", "role": "premise" }),
            );
        }),
        ("include", |s, c| {
            s.put("q/false.smt2", "(assert false)\n");
            let path = s.dir.join("q/false.smt2");
            c.prepend(&format!("(include \"{}\")\n", path.display()));
        }),
        ("define-fun-rec", |_, c| {
            c.prepend("(define-fun-rec bad ((x Int)) Int (+ (bad x) 1))\n");
            c.swap("(not (> f 0))", "(not (< (bad f) f))");
        }),
        ("define-funs-rec", |_, c| {
            c.prepend("(define-funs-rec ((bad ((x Int)) Int)) ((+ (bad x) 1)))\n");
            c.swap("(not (> f 0))", "(not (< (bad f) f))");
        }),
        ("一覧に無い命令", |_, c| {
            c.prepend("(set-info :status unsat)\n")
        }),
        ("smt の規則が禁じる命令", |_, c| {
            c.prepend("(push 1)\n")
        }),
        ("check-sat の引数の仮定", |_, c| {
            c.swap("(check-sat)", "(check-sat false)")
        }),
        ("check-sat の引数の節の名前", |_, c| {
            c.swap("(check-sat)", "(check-sat p)")
        }),
        ("check-sat が 2 つ", |_, c| c.prepend("(check-sat)\n")),
        ("S 式として読めない", |_, c| {
            c.swap("(check-sat)", "(check-sat))")
        }),
    ]
}

/// 性質の検査の `input_refs` が、モデルの性質の `query_ref` 1 つちょうどでない。
fn mismatched_inputs() -> Vec<(&'static str, Edit)> {
    fn extra_input(c: &mut Case) -> &mut Value {
        c.files
            .push(("q/extra.smt2".into(), "(assert false)\n".into()));
        &mut c.check()["input_refs"]
    }
    vec![
        ("前に別の入力を足す", |_, c| {
            *extra_input(c) = json!(["q/extra.smt2", QUERY])
        }),
        ("後ろに別の入力を足す", |_, c| {
            *extra_input(c) = json!([QUERY, "q/extra.smt2"])
        }),
        ("同じ入力を 2 回", |_, c| {
            c.check()["input_refs"] = json!([QUERY, QUERY])
        }),
        ("写しのファイル", |_, c| {
            c.files.push(("q/copy.smt2".into(), LEMMA.into()));
            c.check()["input_refs"] = json!(["q/copy.smt2"]);
        }),
        ("入力が無い", |_, c| {
            c.check()["input_refs"] = json!([])
        }),
        ("adapter を書かずに別の入力を足す", |_, c| {
            *extra_input(c) = json!(["q/extra.smt2", QUERY]);
            remove(c.check(), "adapter");
        }),
        ("モデルに query_ref が無い", |_, c| {
            remove(c.property(), "query_ref")
        }),
        ("同じ性質の片方の query_ref が違う", |s, c| {
            let mut other = c.model.clone();
            other["properties"][0]["query_ref"] = json!("q/copy.smt2");
            s.put_contract("out/models/copy.json", "model", &other);
        }),
    ]
}

/// query の外の、計画・モデルとの食い違い。
fn mismatched_lemmas() -> Vec<(&'static str, Edit)> {
    let mut rows = mismatched_inputs();
    let others: Vec<(&str, Edit)> = vec![
        ("検査に性質を足す", |_, c| {
            c.check()["inventory_property_ids"] = json!(["p1", "p9"])
        }),
        ("モデルに性質の欄が無い", |_, c| {
            remove(c.property(), "inventory_property_ids")
        }),
        ("同じ性質が 2 つある", |s, c| {
            s.put_contract("out/models/copy.json", "model", &c.model)
        }),
        ("手法が smt-lib でない", |_, c| {
            c.model["formalism"] = json!("tla+")
        }),
        ("SMT で書けない性質", |_, c| {
            c.property()["facts"]["smt_expressible"] = json!(false);
            c.selection()["facts"]["smt_expressible"] = json!(false);
        }),
        ("帰納的性質", |_, c| {
            c.property()["facts"]["kind"] = json!("inductive_property");
            c.selection()["facts"]["kind"] = json!("inductive_property");
        }),
    ];
    rows.extend(others);
    rows
}

#[test]
fn a_query_that_is_not_the_lemma_of_its_model_is_never_run() {
    let mut found = Mismatches::default();
    for (label, edit) in malformed_lemmas().into_iter().chain(mismatched_lemmas()) {
        let s = fake("lemma-refused", HOLDS);
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        edit(&s, &mut case);
        let out = case.run(&s);
        found.refused(label, &s, &out, CHECK);
        found.unproved(label, &s);
    }
    found.finish();
}

#[test]
fn check_model_reports_the_same_malformed_lemmas() {
    let mut found = Mismatches::default();
    // SMT の query 全般の規則にも反する行だけは、その欠陥も出る
    let smt_defect = |label: &str| match label {
        "smt の規則が禁じる命令" => Some("smt:q/lemma.smt2:push を書いている"),
        "check-sat が 2 つ" => Some("smt:q/lemma.smt2:(check-sat) が 2 個（ちょうど 1 つ）"),
        "S 式として読めない" => {
            Some("smt:q/lemma.smt2:S 式として読めない（対応の無い閉じ括弧）")
        }
        _ => None,
    };
    let forms = malformed_lemmas().into_iter();
    let mut rows: Vec<(&str, Edit, Vec<&str>)> = forms
        .map(|(label, edit)| {
            let keys = ["lemma-form:mp1"].into_iter().chain(smt_defect(label));
            (label, edit, keys.collect())
        })
        .collect();
    let others: [(&str, Edit, &str); 3] = [
        (
            "モデルに性質の欄が無い",
            |_, c| remove(c.property(), "inventory_property_ids"),
            "obligation-property:mp1",
        ),
        (
            "補題でない性質の、名前の無い assert",
            |_, c| {
                c.property()["facts"] = no_claim("p1")["facts"].clone();
                c.prepend("(assert false)\n");
            },
            "prop-unnamed-assert:mp1",
        ),
        (
            "補題でない性質の、節と違う assert の名前",
            |_, c| {
                c.property()["facts"] = no_claim("p1")["facts"].clone();
                c.swap(":named p)", ":named q)");
            },
            "prop-clause-names:mp1",
        ),
    ];
    rows.extend(others.map(|(label, edit, key)| (label, edit, vec![key])));
    for (label, edit, mut want) in rows {
        let s = fake("lemma-form", HOLDS);
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        edit(&s, &mut case);
        let out = case.check_model();
        let mut keys = defect_keys(&out);
        keys.sort();
        want.sort();
        found.equal(label, "ok", &out["ok"], json!(false));
        found.equal(label, "key", &json!(keys), json!(want));
    }
    found.finish();
}

/// 無関係な query を、主張の印の一部だけを残して流す。`flows` は、モデルが主張しないので検査は流れる行。
#[test]
fn any_mark_of_an_unbounded_proof_needs_a_proof() {
    fn plain_model(c: &mut Case) {
        c.property()["facts"] = no_claim("p1")["facts"].clone();
    }
    fn plain_plan(c: &mut Case) {
        c.plan["selection"] = json!([no_claim("p1")]);
    }
    let rows: Vec<(&str, bool, Edit)> = vec![
        ("モデルだけが一般性", false, |_, c| plain_plan(c)),
        ("モデルだけが帰納的性質", false, |_, c| {
            plain_plan(c);
            c.property()["facts"]["kind"] = json!("inductive_property");
        }),
        ("選定を書かない", false, |_, c| {
            c.plan["selection"] = json!([])
        }),
        ("モデルだけ SMT で書けない", false, |_, c| {
            c.property()["facts"]["smt_expressible"] = json!(false)
        }),
        ("計画だけ SMT で書けない", false, |_, c| {
            c.selection()["facts"]["smt_expressible"] = json!(false)
        }),
        ("検査の種別を contract に", true, |_, c| {
            c.check()["kind"] = json!("contract")
        }),
        ("計画だけが補題", true, |_, c| plain_model(c)),
        ("モデルに facts が無い", true, |_, c| {
            remove(c.property(), "facts")
        }),
        ("計画の種類だけが一般性", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["facts"]["kind"] = json!("parametric_generality");
        }),
        ("計画の種類だけが帰納的性質", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["facts"]["kind"] = json!("inductive_property");
        }),
        ("理由コードだけが補題", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["chosen"]["reason_code"] = json!("parametric-smt-lemma");
        }),
        ("理由コードだけが Lean の帰納", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["chosen"]["reason_code"] = json!("parametric-lean-induction");
        }),
        (
            "理由コードだけが Isabelle の帰納",
            true,
            |_, c| {
                plain_model(c);
                plain_plan(c);
                c.selection()["chosen"]["reason_code"] = json!("inductive-isabelle");
            },
        ),
        ("保証だけが無界", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["chosen"]["guarantee"] = json!("無界の証明");
        }),
        ("z3 以外の道具の無界の保証", true, |_, c| {
            plain_model(c);
            plain_plan(c);
            c.selection()["chosen"]["tool"] = json!("tlc");
            c.selection()["chosen"]["guarantee"] = json!("無界の証明");
        }),
    ];
    let mut found = Mismatches::default();
    for (label, flows, edit) in rows {
        let s = fake("lemma-mark", HOLDS);
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        case.unrelated();
        edit(&s, &mut case);
        let out = case.run(&s);
        if flows {
            let verdict = &s.record(CHECK)["verdict"];
            found.equal(label, "記録の判定", verdict, json!("成功"));
        } else {
            found.refused(label, &s, &out, CHECK);
        }
        let out = found.unproved(label, &s);
        let verdict = &out["properties"][0]["verdict"];
        found.equal(label, "p1 の判定", verdict, json!(["未実行"]));
    }
    found.finish();
}

// ---- 経路 1: 正しい補題 ----

/// (名前, query, 節, 節切り取りを組み立てられるか)
fn correct_lemmas() -> Vec<(&'static str, String, Clauses, bool)> {
    vec![
        ("規則と前提", LEMMA.into(), RULE_PREMISE_GOAL, true),
        (
            "規則だけ",
            "(declare-const n Int)
(declare-const f Int)
(assert (! (= f (+ n 1)) :named r))
(assert (! (not (> f n)) :named g))
(check-sat)
"
            .into(),
            &[("r", "rule"), ("g", "goal")],
            true,
        ),
        (
            "define-fun の規則",
            "(declare-const n Int)
(define-fun next ((x Int)) Int (+ x 1))
(assert (! (>= n 0) :named p))
(assert (! (not (> (next n) 0)) :named g))
(check-sat)
"
            .into(),
            PREMISE_GOAL,
            true,
        ),
        (
            "役の違う節が共有する define-fun",
            "(declare-const n Int)
(define-fun total () Int (+ n 1))
(assert (! (>= total 1) :named p))
(assert (! (not (> total 0)) :named g))
(check-sat)
"
            .into(),
            PREMISE_GOAL,
            false,
        ),
        (
            "使える命令の全て",
            "(set-logic ALL)
(declare-sort S 0)
(declare-datatype Color ((red) (green)))
(declare-datatypes ((Pair 0)) (((mk (fst Int) (snd Int)))))
(define-sort I () Int)
(declare-const n I)
(declare-const s S)
(declare-const c Color)
(declare-const q Pair)
(declare-fun f (Int) Int)
(define-fun next ((x Int)) Int (+ x 1))
(assert (! (= (f n) (next n)) :named r))
(assert (! (and (>= n 0) (= (fst q) n) (= c red) (= s s)) :named p))
(assert (! (not (> (f (fst q)) 0)) :named g))
(check-sat)
"
            .into(),
            RULE_PREMISE_GOAL,
            true,
        ),
        (
            "注釈の中の命令",
            format!("; (include \"x\") (define-fun-rec y)\n{LEMMA}"),
            RULE_PREMISE_GOAL,
            true,
        ),
    ]
}

/// 正しい補題を `case` ごとに流した状態空間。
fn run_correct(stage: impl Fn() -> Stage) -> Vec<(&'static str, bool, Stage)> {
    let run = |(label, query, clauses, ablates): (_, String, _, _)| {
        let s = stage();
        Case::lemma(&query, clauses).run(&s);
        (label, ablates, s)
    };
    correct_lemmas().into_iter().map(run).collect()
}

/// 塞いだ後も、正しい補題は検証済みになり、節切り取りの記録も残る。
fn assert_correct_lemmas_are_verified(stage: impl Fn() -> Stage) {
    let mut found = Mismatches::default();
    for (label, ablates, s) in run_correct(stage) {
        let record = s.record(CHECK);
        found.equal(label, "判定", &record["verdict"], json!("成功"));
        let ablation = &record["performance"]["static_checks"];
        found.equal(label, "performed", &ablation["performed"], json!(ablates));
        let runs = ablation["runs"].as_array().unwrap();
        if ablates {
            let variants: Value = runs.iter().map(|r| r["variant"].clone()).collect();
            let want = json!(["goal_only", "premise_and_goal", "rule_and_goal"]);
            found.equal(label, "節切り取り", &variants, want);
        } else {
            let reason = ablation["reason"].as_str().unwrap_or_default();
            found.expect(!reason.is_empty(), || format!("{label}: 理由が無い"));
        }
        s.assert_verified(label, &["p1"]);
    }
    found.finish();
}

/// 前提の矛盾しない証明として、対象の指紋つきで残る。
fn assert_correct_lemmas_are_proved(stage: impl Fn() -> Stage) {
    let mut found = Mismatches::default();
    for (label, _, s) in run_correct(stage) {
        let record = s.record(CHECK);
        let got = verdict_and_proof(&record);
        found.equal(label, "判定と proof", &got, json!(["成功", "proved"]));
        let proof = &record["proof"];
        for field in ["target_digest", "tool_version"] {
            found.expect(proof[field].is_string(), || {
                format!("{label}: {field} が無い")
            });
        }
        let return_to = &judged(&record)["return_to"];
        found.equal(label, "return_to", return_to, Value::Null);
        let again = s.run(json!({}));
        found.equal(label, "reused", &again["reused"], json!([CHECK]));
    }
    found.finish();
}

#[test]
fn a_correct_lemma_stays_verified() {
    assert_correct_lemmas_are_verified(|| fake("lemma-correct", HOLDS));
}

#[test]
fn a_correct_lemma_leaves_a_proof_of_its_target() {
    assert_correct_lemmas_are_proved(|| fake("lemma-proved", HOLDS));
}

#[test]
fn real_z3_keeps_correct_lemmas_verified() {
    if let Some(z3) = real_image("z3") {
        assert_correct_lemmas_are_verified(|| Stage::real("lemma-real-correct", &z3));
    }
}

#[test]
fn real_z3_leaves_a_proof_of_a_correct_lemma() {
    if let Some(z3) = real_image("z3") {
        assert_correct_lemmas_are_proved(|| Stage::real("lemma-real-proved", &z3));
    }
}

#[test]
fn check_model_accepts_correct_lemmas() {
    for (label, query, clauses, _) in correct_lemmas() {
        let out = Case::lemma(&query, clauses).check_model();
        assert_eq!(out["defects"], json!([]), "{label}");
        assert_eq!(out["obligations"], json!([]), "{label}");
    }
}

/// 指紋は、本体・節の役が変われば変わり、同じなら変わらない。
#[test]
fn the_target_digest_covers_the_query_and_the_roles() {
    let digest = |edit: Edit| {
        let s = fake("lemma-digest", HOLDS);
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        edit(&s, &mut case);
        case.run(&s);
        let digest = s.record(CHECK)["proof"]["target_digest"].clone();
        assert!(digest.is_string(), "target_digest が無い: {digest}");
        digest
    };
    let base = digest(|_, _| {});
    assert_eq!(base, digest(|_, _| {}));
    assert_ne!(base, digest(|_, c| c.swap("(> f 0)", "(>= f 1)")), "結論");
    assert_ne!(base, digest(|_, c| c.swap("(>= n 0)", "(>= n 1)")), "前提");
    let role: Edit = |_, c| c.property()["clauses"][1]["role"] = json!("rule");
    assert_ne!(base, digest(role), "役");
}

// ---- 経路 1: 矛盾の確かめと、答えの出ない終わり方 ----

/// 本体に `body`、goal を除いた query に `rest` を答える。
fn answers(body: &str, rest: &str) -> String {
    format!("case \"$INPUT\" in *'(not '*) {body} ;; *) {rest} ;; esac")
}

#[test]
fn a_lemma_without_a_satisfiable_premise_is_not_a_success() {
    let rows = [
        (
            "矛盾した前提",
            "echo unsat",
            "echo unsat",
            "実行失敗",
            "vacuous_premise",
            "model",
        ),
        (
            "goal なしが unknown",
            "echo unsat",
            "echo unknown",
            "unknown",
            "no_evidence",
            "model",
        ),
        (
            "goal なしが時間切れ",
            "echo unsat",
            "echo timeout",
            "時間切れ",
            "timeout",
            "plan",
        ),
        (
            "goal なしが異常終了",
            "echo unsat",
            "exit 3",
            "実行失敗",
            "no_evidence",
            "checks",
        ),
        (
            "本体が unknown",
            "echo unknown",
            "echo sat",
            "unknown",
            "no_evidence",
            "model",
        ),
        (
            "本体が時間切れ",
            "echo timeout",
            "echo sat",
            "時間切れ",
            "timeout",
            "plan",
        ),
        (
            "本体が異常終了",
            "exit 3",
            "echo sat",
            "実行失敗",
            "no_evidence",
            "checks",
        ),
    ];
    let mut found = Mismatches::default();
    for (label, body, rest, verdict, result, stage) in rows {
        let s = fake("lemma-ending", &answers(body, rest));
        Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
        let record = s.record(CHECK);
        let got = verdict_and_proof(&record);
        found.equal(label, "判定と proof", &got, json!([verdict, result]));
        found.equal(
            label,
            "counterexample",
            &record["counterexample"],
            Value::Null,
        );
        let detail = record["proof"]["detail"].as_str().unwrap_or_default();
        found.expect(!detail.is_empty(), || format!("{label}: detail が無い"));
        let returned = &judged(&record)["return_to"]["stage"];
        found.equal(label, "直す段", returned, json!(stage));
        let out = found.unproved(label, &s);
        let p1 = &out["properties"][0]["verdict"];
        found.equal(label, "p1 の判定", p1, json!([verdict]));
    }
    found.finish();
}

/// 偽の z3 が受けた、goal を除いた query の時間の上限（`-T:<秒>`）。
fn limits_without_goal(s: &Stage) -> Vec<u64> {
    let read = |sub: &str, name: &Path| fs::read_to_string(s.dir.join(sub).join(name)).unwrap();
    let mut limits = Vec::new();
    for e in fs::read_dir(s.dir.join("asked")).unwrap() {
        let name = e.unwrap().file_name();
        if read("asked", name.as_ref()).contains("(not ") {
            continue;
        }
        let args = read("args", name.as_ref());
        let limit = args.split_whitespace().find_map(|a| a.strip_prefix("-T:"));
        limits.push(limit.unwrap().parse().unwrap());
    }
    limits
}

#[test]
fn the_satisfiability_check_shares_the_time_limit_of_the_lemma() {
    let run = |limit: u64, body: &str| {
        let s = fake("lemma-limit", &answers(body, "echo sat"));
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        case.check()["tool_time_limit_seconds"] = json!(limit);
        case.run(&s);
        s
    };
    let s = run(20, "/bin/sleep 1; echo unsat");
    let limits = limits_without_goal(&s);
    assert!(
        matches!(limits.as_slice(), [one] if *one < 20),
        "goal を除いた query の上限: {limits:?}"
    );

    let record = run(1, "/bin/sleep 1.5; echo unsat").record(CHECK);
    let want = json!(["時間切れ", "timeout"]);
    assert_eq!(verdict_and_proof(&record), want, "{record}");
    assert_eq!(record["end"]["time_limit_hit"], json!("道具"), "{record}");
}

/// 前提の確かめだけが実行環境の失敗かメモリ不足で終わった補題は、証明にならず、流し直しの印が付く。
#[test]
fn a_broken_satisfiability_check_marks_the_lemma() {
    for (rerun, key, value) in BROKEN {
        let mut s = fake("lemma-broken", HOLDS);
        s.tune(|rt| rt.set_nth(2, key, value));
        Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
        let record = s.record(CHECK);
        assert_eq!(record["rerun"], json!(rerun), "{record}");
        assert_ne!(record["proof"]["result"], json!("proved"), "{record}");
        if let Some(failure) = failure_of(&record) {
            assert_lost_answer(&record, failure);
        } else {
            assert_container_memory(&record, "/performance/memory_limit_hit", CHECK);
        }
        s.run(json!({}));
        let record = s.record(CHECK);
        assert_eq!(record["rerun"], Value::Null, "{record}");
        assert_eq!(verdict_and_proof(&record), json!(["成功", "proved"]));
    }
}

/// 実物の z3 が、本体だけなら `unsat` と答える、証明でない補題。
#[test]
fn real_z3_does_not_verify_a_query_that_shows_nothing() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let mut found = Mismatches::default();
    let refused = [
        "goal しか無い無関係な恒真",
        "include",
        "define-fun-rec",
        "check-sat の引数の仮定",
    ];
    let rows = malformed_lemmas().into_iter();
    let mut rows: Vec<_> = rows.filter(|(label, _)| refused.contains(label)).collect();
    assert_eq!(rows.len(), refused.len());
    rows.push(mismatched_lemmas().remove(0));
    for (label, edit) in rows {
        let s = Stage::real("lemma-real-refused", &z3);
        let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
        edit(&s, &mut case);
        let out = case.run(&s);
        found.refused(label, &s, &out, CHECK);
        found.unproved(label, &s);
    }

    let s = Stage::real("lemma-real-vacuous", &z3);
    let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    case.swap("(>= n 0)", "(and (>= n 0) (< n 0))");
    case.run(&s);
    let got = verdict_and_proof(&s.record(CHECK));
    let want = json!(["実行失敗", "vacuous_premise"]);
    found.equal("矛盾した前提", "判定と proof", &got, want);
    found.unproved("矛盾した前提", &s);
    found.finish();
}

// ---- 経路 1: 補題の反例 ----

/// n = 0 で落ちる補題。
fn refuted() -> Case {
    let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    case.swap("(> f 0)", "(> f 1)");
    case
}

fn refuting_fake(label: &str) -> Stage {
    let model = "echo '((define-fun n () Int 0) (define-fun f () Int 1))'";
    fake(
        label,
        &format!("echo sat; case \"$*\" in *-model*) {model} ;; esac"),
    )
}

/// 今までどおり、証人を取って再実行で確かめ、集約まで `反例` のまま届く。
fn assert_refuted_with_a_witness(s: &Stage) {
    refuted().run(s);
    let record = s.record(CHECK);
    assert_eq!(record["verdict"], json!("反例"), "{record}");
    assert_eq!(record["end"]["tool_result"], json!("反する"), "{record}");
    let counterexample = &record["counterexample"];
    assert_eq!(counterexample["status"], json!("再現確認済み"), "{record}");
    let asserts = counterexample["witness"]["asserts"].as_array().unwrap();
    assert!(!asserts.is_empty(), "{record}");
    let out = s.aggregate(&[("p1", &["反例"])]);
    assert_eq!(out["properties"][0]["verdict"], json!(["反例"]), "{out}");
    assert_eq!(out["missing_checks"], json!([]), "{out}");
}

/// 証明の失敗として指紋を残すので、記録を再利用でき、渡された `成功` より優先される。
fn assert_refutation_is_kept(s: &Stage) {
    refuted().run(s);
    let mut found = Mismatches::default();
    let record = s.record(CHECK);
    let got = verdict_and_proof(&record);
    found.equal(
        "反例",
        "判定と proof",
        &got,
        json!(["反例", "proof_failed"]),
    );
    let digest = &record["proof"]["target_digest"];
    found.expect(digest.is_string(), || format!("target_digest が {digest}"));
    let check = judged(&record);
    let proof_result = &check["proof_result"];
    found.equal(
        "check-det",
        "proof_result",
        proof_result,
        json!("proof_failed"),
    );
    found.equal("check-det", "return_to", &check["return_to"], Value::Null);
    let again = s.run(json!({}));
    found.equal("流し直し", "reused", &again["reused"], json!([CHECK]));
    let out = found.unproved("成功を渡す", s);
    let p1 = &out["properties"][0]["verdict"];
    found.equal("成功を渡す", "p1 の判定", p1, json!(["反例"]));
    let missing = &out["missing_checks"];
    found.equal("成功を渡す", "missing_checks", missing, json!([]));
    found.finish();
}

#[test]
fn a_refuted_lemma_is_a_counterexample_with_a_witness() {
    assert_refuted_with_a_witness(&refuting_fake("lemma-refuted"));
}

#[test]
fn a_refuted_lemma_keeps_its_counterexample_through_the_aggregate() {
    assert_refutation_is_kept(&refuting_fake("lemma-refuted-kept"));
}

#[test]
fn real_z3_refutes_a_wrong_lemma_with_a_witness() {
    if let Some(z3) = real_image("z3") {
        assert_refuted_with_a_witness(&Stage::real("lemma-real-refuted", &z3));
    }
}

#[test]
fn real_z3_keeps_the_counterexample_through_the_aggregate() {
    if let Some(z3) = real_image("z3") {
        assert_refutation_is_kept(&Stage::real("lemma-real-refuted-kept", &z3));
    }
}

/// 候補の義務の失敗は、反例にも、直す段の無い失敗にもならない。答えの無い証明の直す段は、終わり方で決まる。
#[test]
fn other_failed_proofs_keep_the_stage_to_fix() {
    let end = |result: &str, abnormal: bool| {
        json!({ "started": true, "tool_result": result, "abnormal_exit": abnormal,
            "unreadable_output": false, "stopped_by": null, "time_limit_hit": null })
    };
    for (result, end, stage) in [
        ("proof_failed", end("判定以外のエラー", false), "model"),
        ("no_evidence", end("判定以外のエラー", false), "checks"),
        ("no_evidence", end("なし", true), "checks"),
    ] {
        let record = json!({ "end": end, "proof": { "result": result } });
        let check = judged(&record);
        assert_eq!(check["return_to"]["stage"], json!(stage), "{record}");
    }
}

// ---- 経路 1: 前の版の記録 ----

/// 補題を照らさなかった版の `成功`。指紋は今の入力のものと同じ。
#[test]
fn a_success_recorded_without_checking_the_lemma_is_not_counted() {
    let zeros = format!("sha256:{}", "0".repeat(64));
    let other = json!({ "result": "proved", "detail": "", "session": null, "theorem": null,
        "statement": null, "target_digest": zeros, "tool_version": null, "receipt": null });
    let mut found = Mismatches::default();
    for (label, proof) in [("proof が無い", Value::Null), ("別の対象の proof", other)] {
        let s = fake("lemma-old", HOLDS);
        Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
        s.edit_record(CHECK, |r| r["payload"]["proof"] = proof);
        let out = found.unproved(label, &s);
        let missing = &out["missing_checks"];
        found.equal(label, "missing_checks", missing, json!([CHECK]));

        let again = s.run(json!({}));
        found.equal(label, "reused", &again["reused"], json!([]));
        let got = verdict_and_proof(&s.record(CHECK));
        found.equal(label, "流し直し", &got, json!(["成功", "proved"]));
    }
    found.finish();
}

// ---- 経路 2: 計画に当たる検査の無い性質 ----

/// p1 の検査 c1 が `成功` の状態空間で、集約に渡すものと期待する出力。
struct Given {
    label: &'static str,
    edit: Edit,
    /// (性質, 渡す検査の判定, 既定から変える事実)
    given: Vec<(&'static str, &'static [&'static str], Value)>,
    verdicts: Vec<&'static str>,
    unchecked: Vec<&'static str>,
}

const SUCCESS: &[&str] = &["成功"];
const NO_EDIT: Edit = |_, _| {};

/// p9 だけを確かめる、性質の検査でない検査を足す。
fn add_other_check(c: &mut Case, kind: &str) {
    push(
        &mut c.plan["checks"],
        check("k1", kind, "K1", &["p9"], QUERY),
    );
}

fn aggregate_given(row: &Given) -> Value {
    let s = fake("unchecked", "echo unsat");
    let mut case = Case::plain();
    (row.edit)(&s, &mut case);
    case.run(&s);
    let verdicts: Vec<(&str, &[&str])> = row.given.iter().map(|(p, v, _)| (*p, *v)).collect();
    let mut input = s.aggregate_input(&verdicts);
    for (i, (_, _, facts)) in row.given.iter().enumerate() {
        let target = input["properties"][i]["facts"].as_object_mut().unwrap();
        target.extend(facts.as_object().unwrap().clone());
    }
    common::write_inventory(&s.dir, input["properties"].as_array().unwrap());
    call("aggregate", &input)
}

/// 判定・全体の状態を照らす。検査は全て流れているので、欠けた検査のせいで止まるのではない。
fn compare_verdicts(rows: Vec<Given>) {
    let mut found = Mismatches::default();
    for row in rows {
        let out = aggregate_given(&row);
        let got = out["properties"].as_array().unwrap().iter();
        let got: Value = got.map(|p| json!(strs(&p["verdict"]).join("・"))).collect();
        found.equal(row.label, "判定", &got, json!(row.verdicts));
        let succeeds = |v: &&str| ["検証済み", "別手段で確認済み"].contains(v);
        let done = row.verdicts.iter().all(succeeds);
        let status = if done { "完了" } else { "停止" };
        found.equal(row.label, "status", &out["status"], json!(status));
        let missing = &out["missing_checks"];
        found.equal(row.label, "missing_checks", missing, json!([]));
    }
    found.finish();
}

/// 当たる検査の無い `成功` を渡す行。
fn unbacked() -> Vec<Given> {
    let none = || json!({});
    let row = |label, edit, given, verdicts, unchecked| Given {
        label,
        edit,
        given,
        verdicts,
        unchecked,
    };
    let only_p9 = || vec![("p1", SUCCESS, none()), ("p9", SUCCESS, none())];
    let p1_stays = || vec!["検証済み", "未確認"];
    vec![
        row("計画に無い性質", NO_EDIT, only_p9(), p1_stays(), vec!["p9"]),
        row(
            "計画の検査だけに性質を足す",
            |_, c| c.check()["inventory_property_ids"] = json!(["p1", "p9"]),
            only_p9(),
            p1_stays(),
            vec!["p9"],
        ),
        row(
            "モデルだけに性質を足す",
            |_, c| c.property()["inventory_property_ids"] = json!(["p1", "p9"]),
            only_p9(),
            p1_stays(),
            vec!["p9"],
        ),
        row(
            "契約だけが当たる",
            |_, c| add_other_check(c, "contract"),
            only_p9(),
            p1_stays(),
            vec!["p9"],
        ),
        row(
            "合成だけが当たる",
            |_, c| add_other_check(c, "composition"),
            only_p9(),
            p1_stays(),
            vec!["p9"],
        ),
        row(
            "対象の性質がモデルに無い",
            |_, c| c.check()["target_id"] = json!("nowhere"),
            vec![("p1", SUCCESS, none())],
            vec!["未確認"],
            vec!["p1"],
        ),
        row(
            "対象のモデルが無い",
            |_, c| c.check()["model_id"] = json!("m9"),
            vec![("p1", SUCCESS, none())],
            vec!["未確認"],
            vec!["p1"],
        ),
        row(
            "対象が別のモデルにだけある",
            |s, c| {
                s.put_contract("out/models/m2.json", "model", &{
                    let mut other = c.model.clone();
                    other["model_id"] = json!("m2");
                    other
                });
                c.property()["id"] = json!("mp2");
            },
            vec![("p1", SUCCESS, none())],
            vec!["未確認"],
            vec!["p1"],
        ),
        row(
            "ほかの判定は残る",
            NO_EDIT,
            vec![("p9", &["成功", "unknown"], none())],
            vec!["unknown"],
            vec!["p9"],
        ),
        row(
            "適した道具が無い性質に渡した成功",
            NO_EDIT,
            vec![("p9", SUCCESS, json!({ "no_suitable_tool": true }))],
            vec!["未実行"],
            vec!["p9"],
        ),
        row(
            "入力の順に並ぶ",
            NO_EDIT,
            vec![
                ("p9", SUCCESS, none()),
                ("p1", SUCCESS, none()),
                ("p2", SUCCESS, none()),
            ],
            vec!["未確認", "検証済み", "未確認"],
            vec!["p9", "p2"],
        ),
    ]
}

/// 今までどおりの判定のままになる行。
fn backed() -> Vec<Given> {
    let none = || json!({});
    let row = |label, edit, given, verdicts| Given {
        label,
        edit,
        given,
        verdicts,
        unchecked: vec![],
    };
    vec![
        row(
            "当たる検査がある",
            NO_EDIT,
            vec![("p1", SUCCESS, none())],
            vec!["検証済み"],
        ),
        row(
            "モデルに性質の欄が無い",
            |_, c| remove(c.property(), "inventory_property_ids"),
            vec![("p1", SUCCESS, none())],
            vec!["検証済み"],
        ),
        row(
            "別の手段で確認した",
            NO_EDIT,
            vec![(
                "p9",
                &[],
                json!({ "formalizable": false, "alternative_confirmed": true }),
            )],
            vec!["別手段で確認済み"],
        ),
        row(
            "適した道具が無い",
            NO_EDIT,
            vec![("p9", &[], json!({ "no_suitable_tool": true }))],
            vec!["未実行"],
        ),
        row(
            "渡された反例",
            NO_EDIT,
            vec![("p9", &["反例"], none())],
            vec!["反例"],
        ),
        row(
            "渡された成功でない判定",
            NO_EDIT,
            vec![("p9", &["時間切れ", "実行失敗"], none())],
            vec!["時間切れ・実行失敗"],
        ),
        row(
            "判定を渡さない",
            NO_EDIT,
            vec![("p9", &[], none())],
            vec!["未確認"],
        ),
        row(
            "記録は成功で、渡された判定が反例",
            NO_EDIT,
            vec![("p1", &["反例"], none())],
            vec!["反例"],
        ),
        row(
            "別の性質の検査の記録が反例",
            |s, c| {
                add_k1(c, "property", "p9");
                s.answer(SAT_QUERY, "echo sat");
            },
            vec![("p1", SUCCESS, none())],
            vec!["検証済み"],
        ),
        row(
            "sanity の記録が反例",
            |_, c| add_sanity(c, SAT_QUERY, Some("sat")),
            vec![("p1", SUCCESS, none())],
            vec!["検証済み"],
        ),
        row(
            "変異の記録が反例",
            |_, c| add_mutation(c),
            vec![("p1", SUCCESS, none())],
            vec!["未確認"],
        ),
        row(
            "記録は反例で、別の手段で確認した",
            refute_c1,
            vec![(
                "p1",
                &[],
                json!({ "formalizable": false, "alternative_confirmed": true }),
            )],
            vec!["別手段で確認済み"],
        ),
        row(
            "記録は反例で、適した道具が無い",
            refute_c1,
            vec![("p1", &[], json!({ "no_suitable_tool": true }))],
            vec!["未実行"],
        ),
        row(
            "記録は反例で、判定を渡さない",
            refute_c1,
            vec![("p1", &[], none())],
            vec!["未確認"],
        ),
    ]
}

fn refute_c1(s: &Stage, _: &mut Case) {
    s.answer(LEMMA, "echo sat");
}

#[test]
fn a_success_without_a_check_of_the_property_is_not_counted() {
    compare_verdicts(unbacked());
}

#[test]
fn a_success_with_its_check_and_other_verdicts_stay_as_before() {
    compare_verdicts(backed());
}

/// `未確認` の理由はほかにもあるので、計画へ戻る性質を名指しする。
#[test]
fn unchecked_properties_names_the_dropped_successes() {
    let mut found = Mismatches::default();
    let rows = unbacked().into_iter().chain(backed());
    for row in rows.chain(recorded_failures()) {
        let out = aggregate_given(&row);
        let listed = out.get("unchecked_properties").cloned();
        found.expect(listed == Some(json!(row.unchecked)), || {
            format!("{}: {listed:?}（期待 {:?}）", row.label, row.unchecked)
        });
        if listed.is_some() {
            assert_conforms(&out, "AggregateOutput");
        }
    }
    found.finish();
}

/// 当たる検査が無くても、証明の主張は裏づけの無い主張として残る。
#[test]
fn a_claim_without_a_check_is_both_unproved_and_unchecked() {
    let s = fake("unchecked-claim", "echo unsat");
    let mut case = Case::plain();
    let mut claim = lemma_selection();
    claim["property_id"] = json!("p9");
    push(&mut case.plan["selection"], claim);
    case.run(&s);
    let out = s.aggregate(&[("p1", &["成功"]), ("p9", &["成功"])]);
    let verdicts: Vec<&Value> = out["properties"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| &p["verdict"])
        .collect();
    assert_eq!(json!(verdicts), json!([["検証済み"], ["未実行"]]), "{out}");
    assert_eq!(out["unproved_certificates"], json!(["p9"]), "{out}");
    assert_eq!(out["unchecked_properties"], json!(["p9"]), "{out}");
}

#[test]
fn unchecked_properties_is_null_when_the_plan_cannot_be_compared() {
    for plan in ["{", "{}"] {
        let s = fake("unchecked-null", "echo unsat");
        s.put("out/plan.json", plan);
        let out = call("aggregate", &s.aggregate_input(&[("p1", &[])]));
        assert_eq!(out["missing_checks"], Value::Null, "{plan}: {out}");
        let listed = out.get("unchecked_properties");
        assert_eq!(listed, Some(&Value::Null), "{plan}: {out}");
        assert_conforms(&out, "AggregateOutput");
    }
}

// ---- 経路 3: `sat` を期待する z3 の検査 ----

const SAT_QUERY: &str = "(declare-const x Int)\n(assert (! (> x 0) :named broken))\n(check-sat)\n";
const Z3_KINDS: [&str; 3] = ["property", "contract", "composition"];

/// `property` を確かめる検査 k1 を足す。性質の検査なら、自分の query を持つモデルの性質 mp-k1 も足す。
fn add_k1(c: &mut Case, kind: &str, property: &str) {
    let target = if kind == "property" { "mp-k1" } else { "K1" };
    if kind == "property" {
        push(
            &mut c.model["properties"],
            json!({ "id": target, "inventory_property_ids": [property],
                "query_ref": "q/k1.smt2", "facts": no_claim(property)["facts"] }),
        );
    }
    push(
        &mut c.plan["checks"],
        check("k1", kind, target, &[property], "q/k1.smt2"),
    );
    c.files.push(("q/k1.smt2".into(), SAT_QUERY.into()));
}

/// 性質 mp1 の sanity s1。
fn add_sanity(c: &mut Case, query: &str, expected: Option<&str>) {
    let mut s1 = json!({ "id": "s1", "model_property_id": "mp1", "input_refs": ["q/s1.smt2"],
        "tool_time_limit_seconds": 20 });
    if let Some(e) = expected {
        s1["expected"] = json!(e);
    }
    push(&mut c.plan["sanity"], s1);
    c.files.push(("q/s1.smt2".into(), format!("; s1\n{query}")));
}

/// c1 の変異 x1。
fn add_mutation(c: &mut Case) {
    let x1 = json!({ "id": "x1", "property_id": "mp1", "detector_check_id": CHECK,
        "mutation_ref": "q/x1.smt2", "expected_violation": "sat" });
    push(&mut c.plan["mutations"], x1);
    c.files
        .push(("q/x1.smt2".into(), format!("; x1\n{SAT_QUERY}")));
}

/// 正しい検査 c1 に、`sat` と答える query の検査 k1（期待は `expected`）と、`sat` を期待してよい sanity・変異を足す。
/// p1 に当たる検査は c1 があるので、k1 だけが p1 を止める。
fn with_expectation(kind: &str, expected: Option<&str>) -> Case {
    let mut case = Case::plain();
    add_k1(&mut case, kind, "p1");
    let k1 = &mut case.plan["checks"][1];
    match expected {
        Some(e) => k1["expected"] = json!(e),
        None => remove(k1, "expected"),
    }
    add_sanity(&mut case, SAT_QUERY, Some("sat"));
    add_mutation(&mut case);
    case
}

#[test]
fn a_z3_check_that_does_not_expect_unsat_is_never_run() {
    let mut found = Mismatches::default();
    for kind in Z3_KINDS {
        for expected in ["sat", "unknown"] {
            let label = format!("{kind}・{expected}");
            let s = fake("expects-sat", HOLDS);
            let out = with_expectation(kind, Some(expected)).run(&s);
            found.refused(&label, &s, &out, "k1");
            found.reason(&label, &out, "k1", &["expected"]);
            let asked = s.was_asked(SAT_QUERY);
            found.expect(!asked, || format!("{label}: z3 に渡した"));
            // 計画のほかの検査は流れる
            for id in [CHECK, "s1", "x1"] {
                let verdict = entry(&out, "executed", id).map(|e| e["verdict"].clone());
                let verdict = verdict.unwrap_or_default();
                found.equal(&label, id, &verdict, json!("成功"));
            }
            found.stopped(&label, &s, "k1");
        }
    }
    found.finish();
}

/// 期待を書かない検査は `unsat` を期待するものとして流れ、`sat` を反例にする。
#[test]
fn a_z3_check_without_an_expectation_expects_unsat() {
    for kind in Z3_KINDS {
        let s = fake("expects-nothing", HOLDS);
        with_expectation(kind, None).run(&s);
        assert_eq!(s.record("k1")["verdict"], json!("反例"), "{kind}");
    }
}

// ---- 経路 4: 渡された判定と記録の食い違い ----

/// 起動した後に、出力の量で止まる。
const FLOOD: &str = "/usr/bin/head -c 2097152 /dev/zero | /usr/bin/tr '\\0' x";

/// 検査に当てる種別ごとに、記録が成功でないのに `成功` だけを渡す。
#[test]
fn a_given_success_does_not_hide_a_recorded_failure() {
    let endings = [
        ("echo sat", "反例"),
        ("echo unknown", "unknown"),
        ("echo timeout", "時間切れ"),
        ("exit 3", "実行失敗"),
        (FLOOD, "未実行"),
    ];
    let mut found = Mismatches::default();
    // 種別が無い行は、p1 の検査が c1 だけ。ほかは c1 が成功し、k1 だけが成功でない
    for kind in [None].into_iter().chain(Z3_KINDS.map(Some)) {
        for (reply, verdict) in endings {
            let label = format!("{}・{verdict}", kind.unwrap_or("検査 1 つ"));
            let s = fake("recorded", HOLDS);
            let (case, id, query) = match kind {
                None => (Case::plain(), CHECK, LEMMA),
                Some(kind) => (with_expectation(kind, Some("unsat")), "k1", SAT_QUERY),
            };
            s.answer(query, reply);
            case.run(&s);
            let record = s.record(id);
            found.equal(&label, "記録の判定", &record["verdict"], json!(verdict));
            found.equal(&label, "started", &record["end"]["started"], json!(true));

            let out = s.aggregate(&[("p1", &["成功"])]);
            let p1 = &out["properties"][0]["verdict"];
            found.equal(&label, "p1 の判定", p1, json!([verdict]));
            found.equal(&label, "status", &out["status"], json!("停止"));
            for list in [
                "missing_checks",
                "unproved_certificates",
                "unchecked_properties",
            ] {
                found.equal(&label, list, &out[list], json!([]));
            }
        }
    }
    found.finish();
}

/// 渡された判定に、記録の成功でない判定が全て加わる行。
fn recorded_failures() -> Vec<Given> {
    let row = |label, edit, given, verdict, unchecked| Given {
        label,
        edit,
        given: vec![given],
        verdicts: vec![verdict],
        unchecked,
    };
    vec![
        row(
            "2 つの検査の判定が違う",
            |s, c| {
                add_k1(c, "property", "p1");
                s.answer(LEMMA, "echo unknown");
                s.answer(SAT_QUERY, "echo sat");
            },
            ("p1", SUCCESS, json!({})),
            "反例・unknown",
            vec![],
        ),
        row(
            "渡された成功でない判定も残る",
            refute_c1,
            ("p1", &["成功", "unknown"], json!({})),
            "反例・unknown",
            vec![],
        ),
        row(
            "契約だけが当たる性質の契約が反例",
            |s, c| {
                add_k1(c, "contract", "p9");
                s.answer(SAT_QUERY, "echo sat");
            },
            ("p9", SUCCESS, json!({})),
            "反例",
            vec!["p9"],
        ),
    ]
}

#[test]
fn every_recorded_failure_joins_the_given_verdicts() {
    compare_verdicts(recorded_failures());
}

/// 証明を主張しない性質の記録は、始められなかったものも、指紋が今の計画のものでないものも読む。
#[test]
fn a_recorded_failure_counts_without_a_start_or_a_current_digest() {
    let mut found = Mismatches::default();
    let not_started = fake("recorded-not-started", "echo unsat");
    Case::plain().put(&not_started);
    not_started.run(json!({ "budget_seconds": 0 }));
    let started = &not_started.record(CHECK)["end"]["started"];
    found.equal("始められない", "started", started, json!(false));

    let other_digest = fake("recorded-digest", "echo sat");
    Case::plain().run(&other_digest);
    other_digest.edit_record(CHECK, |r| r["meta"]["input_digests"] = json!([]));

    for (label, s, verdict) in [
        ("始められない", not_started, "未実行"),
        ("指紋が無い", other_digest, "反例"),
    ] {
        let out = s.aggregate(&[("p1", &["成功"])]);
        let p1 = &out["properties"][0]["verdict"];
        found.equal(label, "p1 の判定", p1, json!([verdict]));
        found.equal(label, "missing_checks", &out["missing_checks"], json!([]));
    }
    found.finish();
}

/// 契約の反例は性質の判定に加わるが、証明した補題を裏づけの無い主張にはしない。
#[test]
fn a_refuted_contract_does_not_make_a_proved_lemma_unproved() {
    let s = fake("recorded-proved", HOLDS);
    let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    add_k1(&mut case, "contract", "p1");
    case.run(&s);
    let got = verdict_and_proof(&s.record(CHECK));
    assert_eq!(got, json!(["成功", "proved"]));
    let out = s.aggregate(&[("p1", &["成功"])]);
    assert_eq!(out["properties"][0]["verdict"], json!(["反例"]), "{out}");
    assert_eq!(out["unproved_certificates"], json!([]), "{out}");
}

#[test]
fn real_z3_counterexample_is_not_hidden_by_a_given_success() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let s = Stage::real("recorded-real", &z3);
    with_expectation("property", Some("unsat")).run(&s);
    assert_eq!(s.record(CHECK)["verdict"], json!("成功"));
    assert_eq!(s.record("k1")["verdict"], json!("反例"));
    let out = s.aggregate(&[("p1", &["成功"])]);
    assert_eq!(out["properties"][0]["verdict"], json!(["反例"]), "{out}");
}

// ---- 経路 5・6: 計画の入力と sanity の期待、前の版の記録 ----

/// 前提が矛盾する sanity の query。`HOLDS` の偽の z3 も実物も `unsat` と答える。
const CONTRADICTION: &str = "(declare-const x Int)
(assert (! (and (> x 0) (not (> x 0))) :named broken))
(check-sat)
";

/// 計画の検査 `id` を持つ状態空間の作り方。
struct Planned {
    label: String,
    id: &'static str,
    build: Box<dyn Fn(&Stage) -> Case>,
}

fn planned(label: &str, id: &'static str, build: impl Fn(&Stage) -> Case + 'static) -> Planned {
    Planned {
        label: label.into(),
        id,
        build: Box::new(build),
    }
}

fn with_sanity(query: &'static str, expected: Option<&'static str>) -> Case {
    let mut case = Case::plain();
    add_sanity(&mut case, query, expected);
    case
}

fn refused_inputs() -> Vec<Planned> {
    let rows = mismatched_inputs().into_iter();
    rows.map(|(label, edit)| {
        planned(label, CHECK, move |s| {
            let mut case = Case::plain();
            edit(s, &mut case);
            case
        })
    })
    .collect()
}

fn refused_sanity() -> Vec<Planned> {
    ["unsat", "unknown"]
        .map(|expected| {
            planned(&format!("sanity・{expected}"), "s1", move |_| {
                with_sanity(CONTRADICTION, Some(expected))
            })
        })
        .into()
}

/// 今の規則で流してよい検査。`HOLDS` の偽の z3 で成功する。
fn accepted() -> Vec<Planned> {
    fn holding(kind: &str) -> Case {
        let mut case = with_expectation(kind, Some("unsat"));
        let k1 = case.files.iter_mut().find(|(rel, _)| rel == "q/k1.smt2");
        k1.unwrap().1 = UNRELATED.into();
        case
    }
    fn declared(mut case: Case, list: &str, at: usize) -> Case {
        let refs = &mut case.plan[list][at]["input_refs"];
        *refs = json!(["q/declared.smt2", refs[0]]);
        let text = "(declare-const w Int)\n";
        case.files.push(("q/declared.smt2".into(), text.into()));
        case
    }
    let mut rows: Vec<Planned> = Z3_KINDS
        .map(|kind| planned(kind, "k1", move |_| holding(kind)))
        .into();
    rows.extend([
        planned(
            "同じ性質が 2 つあり、query_ref も同じ",
            CHECK,
            |s| {
                let case = Case::plain();
                s.put_contract("out/models/copy.json", "model", &case.model);
                case
            },
        ),
        planned(
            "対象がモデルに無い検査の複数の入力",
            "k1",
            |_| {
                let mut case = holding("property");
                case.plan["checks"][1]["target_id"] = json!("nowhere");
                declared(case, "checks", 1)
            },
        ),
        planned("契約の複数の入力", "k1", |_| {
            declared(holding("contract"), "checks", 1)
        }),
        planned("sanity の複数の入力", "s1", |_| {
            declared(with_sanity(SAT_QUERY, Some("sat")), "sanity", 0)
        }),
        planned("sanity の期待を書かない", "s1", |_| {
            with_sanity(SAT_QUERY, None)
        }),
    ]);
    rows
}

fn assert_refused(rows: Vec<Planned>, words: &[&str]) {
    let mut found = Mismatches::default();
    for Planned { label, id, build } in rows {
        let s = fake("plan-refused", HOLDS);
        let out = build(&s).run(&s);
        found.refused(&label, &s, &out, id);
        found.reason(&label, &out, id, words);
        found.stopped(&label, &s, id);
        if id != CHECK {
            let c1 = entry(&out, "executed", CHECK).map(|e| e["verdict"].clone());
            found.equal(&label, CHECK, &c1.unwrap_or_default(), json!("成功"));
        }
    }
    found.finish();
}

#[test]
fn a_property_check_that_does_not_run_only_its_query_is_never_run() {
    assert_refused(refused_inputs(), &["input_refs", "query_ref"]);
}

#[test]
fn a_sanity_that_does_not_expect_sat_is_never_run() {
    assert_refused(refused_sanity(), &["expected"]);
}

#[test]
fn checks_the_plan_may_run_succeed() {
    let mut found = Mismatches::default();
    for Planned { label, id, build } in accepted() {
        let s = fake("plan-accepted", HOLDS);
        let out = build(&s).run(&s);
        let verdict = entry(&out, "executed", id).map(|e| e["verdict"].clone());
        found.equal(&label, id, &verdict.unwrap_or_default(), json!("成功"));
    }
    found.finish();
}

/// 同じ計画を `check-plan` と `run-checks` に渡すと、受ける・拒むが一致する。
#[test]
fn check_plan_and_run_checks_refuse_the_same_plans() {
    const COPY: &str = "q/copy.smt2";
    /// 欄を書かない。
    const OMITTED: &str = "欄なし";
    let plain = Case::plain;
    let unbounded = || Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    // (検査, 計画, 欄, 受ける値, 拒む値)
    type Row = (&'static str, fn() -> Case, &'static str, Value, Value);
    let refs = "input_refs";
    let mixed = json!([[QUERY, 5], [QUERY, null], [5], [], [QUERY, QUERY], [COPY]]);
    let rows: [Row; 4] = [
        ("性質", plain, refs, json!([[QUERY]]), mixed.clone()),
        ("無界の証明", unbounded, refs, json!([[QUERY]]), mixed),
        (
            "性質",
            plain,
            "expected",
            json!(["unsat"]),
            json!([null, 5]),
        ),
        (
            "sanity",
            plain,
            "expected",
            json!([OMITTED, "sat"]),
            json!([null, 5, "unsat"]),
        ),
    ];
    let rows = rows.into_iter().flat_map(|(kind, build, field, yes, no)| {
        let values = [(yes, true), (no, false)].into_iter();
        values.flat_map(move |(values, accepted)| {
            let values = values.as_array().unwrap().clone().into_iter();
            values.map(move |value| (kind, build, field, value, accepted))
        })
    });
    let mut found = Mismatches::default();
    for (kind, build, field, value, accepted) in rows {
        let label = format!("{kind}の {field} が {value}");
        let (list, id) = match kind {
            "sanity" => ("sanity", "s1"),
            _ => ("checks", CHECK),
        };
        let mut case = build();
        case.files.push((COPY.into(), LEMMA.into()));
        // check-plan は性質ごとに sanity を求める
        add_sanity(&mut case, SAT_QUERY, None);
        if value != OMITTED {
            case.plan[list][0][field] = value;
        }
        let s = fake("plan-parity", HOLDS);
        case.put(&s);
        let defects = case.check_plan();
        let out = s.run(json!({ "only_check_ids": [id] }));
        let launched = !s.time_limits().is_empty();
        found.expect(launched == accepted, || {
            format!("{label}: z3 の起動が {launched}")
        });
        if accepted {
            found.equal(&label, "check-plan の欠陥", &json!(defects), json!([]));
            let verdict = entry(&out, "executed", id).map(|e| e["verdict"].clone());
            found.equal(&label, id, &verdict.unwrap_or_default(), json!("成功"));
            continue;
        }
        let (key, words): (_, &[&str]) = match field {
            "expected" => ("expected", &["expected"]),
            _ => ("input-query", &["input_refs", "query_ref"]),
        };
        found.expect(defects.contains(&format!("{key}:{id}")), || {
            format!("{label}: check-plan が {key} を出さない: {defects:?}")
        });
        found.refused(&label, &s, &out, id);
        found.reason(&label, &out, id, words);
    }
    found.finish();
}

#[test]
fn a_contradictory_premise_is_a_counterexample_of_its_sanity() {
    for expected in [None, Some("sat")] {
        let s = fake("sanity-contradiction", HOLDS);
        with_sanity(CONTRADICTION, expected).run(&s);
        assert_eq!(s.record("s1")["verdict"], json!("反例"), "{expected:?}");
    }
}

/// 前の版の `run-checks` が、今と同じ入力で検査 `id` に残した `成功`。
/// 指紋は、計画・検査の `model_id` のモデル（名前順。sanity には無い）・入力の順。
fn put_old_success(s: &Stage, id: &str) {
    let read = |rel: &str| fs::read(s.dir.join(rel)).unwrap();
    let parse = |rel: &str| serde_json::from_slice::<Value>(&read(rel)).unwrap()["payload"].clone();
    let plan = parse("out/plan.json");
    let mut items = ["checks", "sanity"]
        .into_iter()
        .flat_map(|list| plan[list].as_array().unwrap());
    let item = items.find(|c| c["id"] == id).unwrap();
    let mut models: Vec<String> = fs::read_dir(s.dir.join("out/models"))
        .unwrap()
        .map(|e| format!("out/models/{}", e.unwrap().file_name().to_str().unwrap()))
        .filter(|rel| parse(rel)["model_id"] == item["model_id"])
        .collect();
    models.sort();
    let digest = |contract: &str, rel: &str| json!({ "contract": contract, "path": rel, "digest": sha256_bytes(&read(rel)) });
    let mut digests = vec![digest("plan", "out/plan.json")];
    let inputs = strs(&item["input_refs"]);
    digests.extend(models.iter().chain(&inputs).map(|rel| digest("model", rel)));
    let record = json!({
        "meta": { "schema_version": "1", "contract_kind": "checks", "run_id": "run-477",
            "created_at": "2026-12-24T00:00:00Z", "input_digests": digests },
        "payload": with_container(json!({ "check_id": id, "adapter": "z3", "verdict": "成功",
            "end": { "started": true, "tool_result": "満たす", "abnormal_exit": false,
                "unreadable_output": false, "stopped_by": null, "time_limit_hit": null },
            "evidence_paths": [], "counterexample": null, "performance": {}, "proof": null })) });
    assert_conforms(&record, "ContractChecks");
    s.put(&format!("out/checks/{id}.json"), &record.to_string());
}

/// 検査 `id` のほかを流し終え、`id` に前の版の記録を置いた状態空間。
fn with_old_success(row: &Planned) -> Stage {
    let s = fake("old-success", HOLDS);
    let case = (row.build)(&s);
    case.put(&s);
    let lists = ["checks", "sanity", "mutations"].into_iter();
    let others: Vec<&Value> = lists
        .flat_map(|list| case.plan[list].as_array().unwrap())
        .map(|c| &c["id"])
        .filter(|id| **id != row.id)
        .collect();
    s.run(json!({ "only_check_ids": others }));
    put_old_success(&s, row.id);
    s
}

/// 前の版は流したが、今の規則では流さない検査。
fn newly_refused() -> Vec<Planned> {
    let mut rows: Vec<Planned> = Z3_KINDS
        .map(|kind| planned(kind, "k1", move |_| with_expectation(kind, Some("sat"))))
        .into();
    rows.extend(refused_inputs());
    rows.extend(refused_sanity());
    rows
}

#[test]
fn run_checks_removes_an_old_success_of_a_check_it_refuses() {
    let mut found = Mismatches::default();
    for row in newly_refused() {
        let s = with_old_success(&row);
        let out = s.run(json!({}));
        let reused = strs(&out["reused"]).contains(&row.id.into());
        found.expect(!reused, || format!("{}: 再利用した", row.label));
        found.refused(&row.label, &s, &out, row.id);
        found.stopped(&row.label, &s, row.id);
    }
    found.finish();
}

#[test]
fn aggregate_and_status_do_not_count_an_old_success_of_a_refused_check() {
    let mut found = Mismatches::default();
    for row in newly_refused() {
        let s = with_old_success(&row);
        found.stopped(&row.label, &s, row.id);
        let out = call("status", &json!({ "state_dir": s.dir }));
        let spaces = out["spaces"].as_array().unwrap();
        let checks = spaces.iter().find(|x| x["space"] == "checks").unwrap();
        let state = &checks["state"];
        found.equal(&row.label, "status の checks", state, json!("missing"));
        let problems = strs(&checks["problems"]).join("\n");
        found.expect(problems.contains(row.id), || {
            format!("{}: status が {} を挙げない: {problems}", row.label, row.id)
        });
    }
    found.finish();
}

/// 上の記録の指紋が今の入力のものであること。違えば、計画の規則によらず古い記録として消える。
#[test]
fn an_old_success_of_a_check_the_plan_may_run_is_reused() {
    let mut found = Mismatches::default();
    for row in accepted() {
        let s = with_old_success(&row);
        // 変異の無い 2 つ目の property の検査は検出能力を未確認にするので、全体の status は見ない
        let out = s.aggregate(&[("p1", &["成功"])]);
        let p1 = &out["properties"][0]["verdict"];
        found.equal(&row.label, "p1 の判定", p1, json!(["検証済み"]));
        let missing = &out["missing_checks"];
        found.equal(&row.label, "missing_checks", missing, json!([]));
        let out = s.run(json!({}));
        let reused = strs(&out["reused"]).contains(&row.id.into());
        found.expect(reused && s.has_record(row.id), || {
            format!("{}: 再利用しない: {out}", row.label)
        });
    }
    found.finish();
}

/// 始められなかった記録は成功に数えないので、流さない検査のものでも欠けた検査にしない。
#[test]
fn an_old_record_that_did_not_start_is_still_read() {
    for row in refused_inputs() {
        let s = with_old_success(&row);
        s.edit_record(row.id, |r| {
            r["payload"]["verdict"] = json!("未実行");
            r["payload"]["end"]["started"] = json!(false);
            r["payload"]["end"]["tool_result"] = json!("なし");
        });
        let out = s.aggregate(&[("p1", &["未実行"])]);
        assert_eq!(out["missing_checks"], json!([]), "{}: {out}", row.label);
        let p1 = &out["properties"][0]["verdict"];
        assert_eq!(p1, &json!(["未実行"]), "{}: {out}", row.label);
    }
}

/// 反例のある query も、矛盾する入力を前に足せば `unsat` になる。
#[test]
fn real_z3_does_not_verify_a_wrong_property_with_an_extra_input() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let s = Stage::real("inputs-real", &z3);
    let mut case = Case::plain();
    case.swap("(> f 0)", "(> f 1)");
    let (label, edit) = mismatched_inputs().remove(0);
    edit(&s, &mut case);
    let out = case.run(&s);
    let mut found = Mismatches::default();
    found.refused(label, &s, &out, CHECK);
    found.stopped(label, &s, CHECK);
    found.finish();
}

#[test]
fn real_z3_does_not_accept_a_contradictory_premise() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let s = Stage::real("sanity-real", &z3);
    let out = with_sanity(CONTRADICTION, Some("unsat")).run(&s);
    let mut found = Mismatches::default();
    found.refused("unsat を期待", &s, &out, "s1");
    found.stopped("unsat を期待", &s, "s1");
    with_sanity(CONTRADICTION, None).run(&s);
    let verdict = &s.record("s1")["verdict"];
    found.equal("期待を書かない", "記録の判定", verdict, json!("反例"));
    found.finish();
}

// ---- 保証水準 ----

const REVIEWED: &str = "independently_reviewed_proof";

/// 補題 p1 の証明が揃った状態空間に `edit` を加えて流し、`given` を `成功` として集約した出力。
fn aggregate_with_level(label: &str, level: Value, given: &[&str], edit: Edit) -> Value {
    let s = fake(label, HOLDS);
    let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    edit(&s, &mut case);
    case.run(&s);
    aggregate_level(&s, level, given)
}

fn aggregate_level(s: &Stage, level: Value, given: &[&str]) -> Value {
    let rows: Vec<(&str, &[&str])> = given.iter().map(|p| (*p, SUCCESS)).collect();
    let mut input = s.aggregate_input(&rows);
    input["assurance_level"] = level;
    common::write_inventory(&s.dir, input["properties"].as_array().unwrap());
    let out = call("aggregate", &input);
    assert_conforms(&out, "AggregateOutput");
    out
}

#[test]
fn a_fully_proved_run_keeps_the_given_assurance_level() {
    for level in [REVIEWED, "unreviewed_tool_proof", "unverified"] {
        let out = aggregate_with_level("level-kept", json!(level), &["p1"], NO_EDIT);
        assert_eq!(out["status"], json!("完了"), "{out}");
        assert_eq!(out["assurance_level"], json!(level), "{out}");
        let is_proof = level != "unverified";
        let proved = if is_proof {
            json!(["p1: 性質"])
        } else {
            json!([])
        };
        assert_eq!(out["report_quadrants"]["proved"], proved, "{out}");
    }
    // sanity と変異は証明でないが、保証水準を下げない
    let out = aggregate_with_level("level-sanity", json!(REVIEWED), &["p1"], |s, c| {
        add_sanity(c, SAT_QUERY, Some("sat"));
        s.auxiliary(HOLDS);
    });
    assert_eq!(out["status"], json!("完了"), "{out}");
    assert_eq!(out["assurance_level"], json!(REVIEWED), "{out}");
}

#[test]
fn the_assurance_level_is_null_unless_given_and_must_be_known() {
    let s = fake("level-null", HOLDS);
    Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
    let out = s.aggregate(&[("p1", SUCCESS)]);
    assert_eq!(out["assurance_level"], Value::Null);
    assert_eq!(out["report_quadrants"], Value::Null);
    let mut input = s.aggregate_input(&[("p1", SUCCESS)]);
    input["assurance_level"] = json!("proved");
    common::assert_input_error_value("aggregate", &input);
}

#[test]
fn a_verified_property_without_a_proof_lowers_the_level() {
    // p2 は範囲を限った検査で 検証済み になるが、証明ではない
    let out = aggregate_with_level("level-bounded", json!(REVIEWED), &["p1", "p2"], |_, c| {
        add_k1(c, "property", "p2");
        c.files.last_mut().unwrap().1 = UNRELATED.into();
        push(&mut c.plan["selection"], no_claim("p2"));
    });
    assert_eq!(out["status"], json!("完了"), "{out}");
    let verdicts: Vec<&Value> = out["properties"].as_array().unwrap().iter().collect();
    assert!(
        verdicts.iter().all(|p| p["verdict"] == json!(["検証済み"])),
        "{out}"
    );
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");
    assert_eq!(out["report_quadrants"]["proved"], json!([]), "{out}");
}

#[test]
fn a_stopped_run_lowers_the_level() {
    // 記録の無い検査が残る
    let s = fake("level-missing", HOLDS);
    let mut case = Case::lemma(LEMMA, RULE_PREMISE_GOAL);
    add_k1(&mut case, "property", "p2");
    case.run(&s);
    fs::remove_file(s.dir.join("out/checks/k1.json")).unwrap();
    let out = aggregate_level(&s, json!(REVIEWED), &["p1", "p2"]);
    assert_eq!(out["missing_checks"], json!(["k1"]), "{out}");
    assert_eq!(out["status"], json!("停止"), "{out}");
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");

    // 無界の証明を主張するのに、証明の記録が無い
    let s = fake("level-unproved", HOLDS);
    Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
    s.edit_record(CHECK, |r| r["payload"]["proof"] = Value::Null);
    let out = aggregate_level(&s, json!(REVIEWED), &["p1"]);
    assert_eq!(out["unproved_certificates"], json!(["p1"]), "{out}");
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");
}

#[test]
fn a_blocked_property_lowers_the_level() {
    let s = fake("level-blocked", HOLDS);
    Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
    let mut input = s.aggregate_input(&[("p1", SUCCESS), ("p2", &[])]);
    input["assurance_level"] = json!(REVIEWED);
    common::write_inventory(&s.dir, input["properties"].as_array().unwrap());
    let path = s.dir.join("out/inventory.json");
    let mut inventory: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    inventory["payload"]["verifiability"][1]["gaps"] = json!([{ "code": "invariant_missing",
        "layer": "spec", "source": { "target_id": "t1", "file": "spec.md", "span": "L1-L1" },
        "detail": "不変条件が無い", "improvement": "不変条件を書く",
        "handling": { "kind": "blocked", "reason": "直すまで確かめられない" } }]);
    fs::write(&path, inventory.to_string()).unwrap();
    let out = call("aggregate", &input);
    assert_eq!(out["properties"][0]["verdict"], json!(["検証済み"]));
    let diagnosed = out["verifiability"].to_string();
    assert!(diagnosed.contains("blocked"), "{out}");
    assert_eq!(out["status"], json!("停止"), "{out}");
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");
}

#[test]
fn an_unfinished_confirmation_or_another_means_lowers_the_level() {
    let s = fake("level-facts", HOLDS);
    Case::lemma(LEMMA, RULE_PREMISE_GOAL).run(&s);
    // 性質も検査も揃うが、確認が終わらず停止する
    let mut input = s.aggregate_input(&[("p1", SUCCESS)]);
    input["assurance_level"] = json!(REVIEWED);
    input["confirmations_unresolved"] = json!(true);
    common::write_inventory(&s.dir, input["properties"].as_array().unwrap());
    let out = call("aggregate", &input);
    assert_eq!(out["properties"][0]["verdict"], json!(["検証済み"]));
    assert_eq!(out["status"], json!("停止"), "{out}");
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");

    // 完了するが、証明でなく別の方法で確かめた性質が混じる
    let mut input = s.aggregate_input(&[("p1", SUCCESS), ("p2", &[])]);
    input["assurance_level"] = json!(REVIEWED);
    let other = &mut input["properties"][1]["facts"];
    other["formalizable"] = json!(false);
    other["alternative_confirmed"] = json!(true);
    common::write_inventory(&s.dir, input["properties"].as_array().unwrap());
    let out = call("aggregate", &input);
    let p2 = &out["properties"][1]["verdict"];
    assert_eq!(p2, &json!(["別手段で確認済み"]), "{out}");
    assert_eq!(out["status"], json!("完了"), "{out}");
    assert_eq!(out["assurance_level"], json!("unverified"), "{out}");
}
