//! #477: ポテンシャルの候補の義務をモデルから作り、z3 で全て確かめたものだけを上界の証明にする。
//! 確かめていないものが `検証済み` になる経路を、`check-model`・`run-checks`・`aggregate` の入出力で塞ぐ。
//! 実物の z3 のテストは z3 が無ければ `SKIP` を出して抜ける。経路を塞ぐテストは偽の z3 で必ず流す。
#![cfg(unix)]
mod common;
#[path = "common/potential.rs"]
mod potential;

use common::isabelle::{Case, fake as fake_isabelle};
use common::lean::{Example, Stage as LeanStage};
use common::tlc::fake_tlc_env;
use common::{
    MANIFEST_DIR, assert_conforms, assert_input_error_value, call, run_env, strs, temp_path,
};
use potential::*;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

/// 手数の上界の右辺と、それを 1 小さくしたもの。
const STEPS_LIMIT: &str = "(+ U0 (* 3 B) (* 2 A) C 1)";
const STEPS_LOW: &str = "(+ U0 (* 3 B) (* 2 A) C)";
/// パス数の上界の右辺と、それを 1 小さくしたもの。
const PASSES_LIMIT: &str = "(* 4 (+ 1 contN))";
const PASSES_LOW: &str = "(- (* 4 (+ 1 contN)) 1)";

const STEPS_CHECK: &str = "prop-steps.p";
const PASSES_CHECK: &str = "prop-passes.p";

type Edit = fn(&mut Value);

/// steps の正しい証明を流し終えた状態空間と、その計画。
fn proved_steps(label: &str) -> (Stage, Value) {
    let s = Stage::fake(label);
    let model = steps();
    s.place_generated(&model, "echo unsat");
    let plan = plan(&[&model], vec![claim("p1")]);
    s.put_plan(&plan);
    s.run(json!({}));
    s.assert_verified(&format!("{label}: 書き換える前"), &["p1"]);
    s.forget();
    (s, plan)
}

/// `check-model` を通さず、モデルに `query` を付けて流した状態空間。どの query も z3 は `unsat` と答える。
fn unchecked(label: &str, model: &Value, query: &str, selection: Value) -> (Stage, Value) {
    let s = Stage::fake(label);
    s.auxiliary("echo unsat");
    s.place(model, query);
    s.put_plan(&plan(&[model], vec![selection]));
    let out = s.run(json!({}));
    (s, out)
}

/// 検査を流さず、理由を残し、記録を置かない。
fn assert_refused(label: &str, s: &Stage, out: &Value, id: &str) {
    assert!(entry(out, "executed", id).is_none(), "{label}: {out}");
    let skipped = entry(out, "skipped", id).unwrap_or_else(|| panic!("{label}: {out}"));
    let reason = skipped["reason"].as_str().unwrap();
    assert!(!reason.is_empty(), "{label}: {out}");
    assert!(!s.has_record(id), "{label}: 拒んだ検査の記録が残った");
}

fn proof_pair(record: &Value) -> (&str, &str) {
    let verdict = record["verdict"].as_str().unwrap();
    (verdict, record["proof"]["result"].as_str().unwrap_or("-"))
}

/// 義務の名前のうち、`detail` に出てくるもの。
fn named_in(detail: &str, model: &Value) -> Vec<String> {
    let names = strs(&obligation(model)["names"]);
    let words: BTreeSet<&str> = detail
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == ':' || c == '_'))
        .collect();
    let mentioned = names.into_iter().filter(|n| words.contains(n.as_str()));
    mentioned.collect()
}

// ---- 義務の生成 ----

#[test]
fn every_transition_and_state_has_an_obligation() {
    let steps_names = [
        "init",
        "tr:resolve",
        "tr:divide",
        "tr:reopen",
        "tr:switch",
        "tr:complete",
        "tr:halt",
        "bound:Running",
        "bound:Done",
        "bound:Halted",
    ];
    let passes_names = [
        "init",
        "tr:ask",
        "tr:next",
        "tr:converge",
        "tr:stop_final",
        "tr:stop_await",
        "tr:answer_empty",
        "tr:answer_decided",
        "bound:loop",
        "bound:await",
        "bound:stopped",
        "bound:done",
        "bound:final",
    ];
    for (model, names) in [(steps(), &steps_names[..]), (passes(), &passes_names[..])] {
        let made = obligation(&model);
        assert_eq!(made["property_id"], json!(property_id(&model)));
        assert_eq!(made["query_ref"], json!(query_ref(&model)));
        let mut got = strs(&made["names"]);
        got.sort();
        let mut want = names.to_vec();
        want.sort_unstable();
        assert_eq!(got, want);
    }
}

#[test]
fn the_query_is_one_named_assertion_and_one_check() {
    for model in [steps(), passes()] {
        let query = obligation_query(&model);
        for (part, count) in [
            ("(assert ", 1),
            (":named obligations", 1),
            ("(check-sat)", 1),
        ] {
            assert_eq!(query.matches(part).count(), count, "{part}: {query}");
        }
        assert!(query.ends_with("(check-sat)\n"), "{query:?}");
    }
}

#[test]
fn check_model_accepts_only_the_generated_query() {
    let model = steps();
    let at = query_ref(&model);
    let query = obligation_query(&model);
    let accepted = check_model(&model, json!({ at.as_str(): query }));
    assert_eq!(accepted["ok"], json!(true), "{accepted}");

    for (label, text) in [
        ("末尾の改行が 2 つ", format!("{query}\n")),
        ("末尾の改行が無い", query.trim_end().to_string()),
        ("注釈を足した", format!("; 手で直した\n{query}")),
        ("無関係な query", UNRELATED.to_string()),
        (
            "別のモデルの query",
            obligation_query(&edited(steps(), |m| {
                swap(
                    &mut transition(m, "divide")["guard"],
                    "(<= e 2)",
                    "(<= e 1)",
                );
            })),
        ),
    ] {
        let out = check_model(&model, json!({ at.as_str(): text }));
        assert_eq!(out["ok"], json!(false), "{label}");
        let keys = defect_keys(&out);
        assert!(
            keys.contains(&"obligation-query:steps.p".into()),
            "{label}: {keys:?}"
        );
    }

    let absent = check_model(&model, json!({}));
    assert_eq!(defect_keys(&absent), [format!("query-missing:{at}")]);
}

#[test]
fn a_model_without_a_claim_has_no_obligation() {
    let model = edited(steps(), |m| {
        remove(property(m), "potential");
        property(m)["facts"] = no_claim("p1")["facts"].clone();
    });
    let out = check_model(&model, json!({ query_ref(&model): UNRELATED }));
    assert_eq!(out["ok"], json!(true), "{out}");
    assert_eq!(out["obligations"], json!([]), "{out}");
}

/// 主張するモデルの性質は、どの手法でも、どの inventory の性質の主張かを書く。
#[test]
fn a_claiming_property_must_name_its_inventory_properties() {
    let base = steps();
    let at = query_ref(&base);
    let query = obligation_query(&base);
    for edit in [
        (|m| remove(property(m), "inventory_property_ids")) as Edit,
        |m| property(m)["inventory_property_ids"] = json!([]),
    ] {
        let out = check_model(&edited(steps(), edit), json!({ at.as_str(): query }));
        let keys = defect_keys(&out);
        assert!(
            keys.contains(&"obligation-property:steps.p".into()),
            "{keys:?}"
        );
    }

    let lean = LeanStage::new("potential-lean-ids", vec![Example::proved("goal")]);
    let general = edited(lean_facts(), |f| {
        f["kind"] = json!("parametric_generality");
        f["certificate"] = json!("none");
    });
    let unreadable = edited(general.clone(), |f| remove(f, "certificate"));
    // 素材の申告を読めない性質は、それを直してから照らす
    for (label, facts, when_named, when_unnamed) in [
        ("素材", lean_facts(), None, "obligation-property:goal"),
        (
            "素材の無い一般性",
            general,
            None,
            "obligation-property:goal",
        ),
        (
            "読めない素材",
            unreadable,
            Some("certificate-unreadable:goal"),
            "certificate-unreadable:goal",
        ),
    ] {
        let mut model = lean.model();
        property(&mut model)["facts"] = facts;
        let named = defect_keys(&check_model(&model, lean.texts()));
        assert_eq!(named, Vec::from_iter(when_named), "{label}");
        remove(property(&mut model), "inventory_property_ids");
        let unnamed = defect_keys(&check_model(&model, lean.texts()));
        assert_eq!(unnamed, [when_unnamed], "{label}");
    }
}

/// `certificate` の読めない `facts`。素材の主張とみなすが、直すのは申告の書き方で、義務の形ではない。
fn unreadable_facts() -> [(&'static str, Edit); 3] {
    [
        ("certificate が無い", |m| {
            remove(&mut property(m)["facts"], "certificate")
        }),
        ("certificate が null", |m| {
            property(m)["facts"]["certificate"] = Value::Null
        }),
        ("facts が null", |m| property(m)["facts"] = Value::Null),
    ]
}

#[test]
fn an_unreadable_certificate_is_its_own_defect() {
    for (label, edit) in unreadable_facts() {
        for has_candidate in [true, false] {
            let label = format!("{label}・候補 {has_candidate}");
            let model = edited(steps(), |m| {
                edit(m);
                if !has_candidate {
                    remove(property(m), "potential");
                }
            });
            let out = check_model(&model, json!({ query_ref(&model): UNRELATED }));
            let keys = defect_keys(&out);
            assert!(
                keys.contains(&"certificate-unreadable:steps.p".into()),
                "{label}: {keys:?}"
            );
            assert!(
                !keys.iter().any(|k| k.starts_with("obligation-form:")),
                "{label}: {keys:?}"
            );
        }
    }
}

/// 候補は smt-lib のモデルでしか照らされない。ほかの手法に書くと、集約だけが止まり続ける。
#[test]
fn a_candidate_in_a_model_of_another_formalism_is_a_defect() {
    for formalism in ["tla+", "lean4", "isabelle-hol"] {
        let model = edited(steps(), |m| m["formalism"] = json!(formalism));
        let keys = defect_keys(&check_model(&model, json!({})));
        assert!(
            keys.contains(&"obligation-form:steps.p".into()),
            "{formalism}: {keys:?}"
        );
    }
}

// ---- 対象の形 ----

fn guard(m: &mut Value, id: &str, text: &str) {
    transition(m, id)["guard"] = json!(text);
}

fn variable(m: &mut Value, id: &str) {
    let variables = &mut m["state_machine"]["variables"];
    push(variables, json!({ "id": id, "sort": "Int" }));
}

/// 受け取る基本形（steps）から 1 箇所だけ変え、義務を作れない理由になるもの。
fn refused_forms() -> Vec<(&'static str, Edit)> {
    vec![
        // 欄の欠け
        ("guard が無い", |m| {
            remove(transition(m, "halt"), "guard")
        }),
        ("updates が無い", |m| {
            remove(transition(m, "halt"), "updates")
        }),
        ("from が無い", |m| remove(transition(m, "halt"), "from")),
        ("to が無い", |m| remove(transition(m, "halt"), "to")),
        ("遷移の id が無い", |m| {
            remove(transition(m, "halt"), "id")
        }),
        ("term が無い", |m| {
            remove(&mut transition(m, "halt")["updates"][0], "term")
        }),
        ("initial_condition が無い", |m| {
            remove(&mut m["state_machine"], "initial_condition")
        }),
        ("initial が無い", |m| {
            remove(&mut m["state_machine"], "initial")
        }),
        ("states が無い", |m| {
            remove(&mut m["state_machine"], "states")
        }),
        ("transitions が無い", |m| {
            remove(&mut m["state_machine"], "transitions")
        }),
        ("variables が無い", |m| {
            remove(&mut m["state_machine"], "variables")
        }),
        ("inputs が無い", |m| {
            remove(&mut m["state_machine"], "inputs")
        }),
        ("state_machine が無い", |m| remove(m, "state_machine")),
        ("potential が無い", |m| remove(property(m), "potential")),
        ("bound が無い", |m| remove(potential(m), "bound")),
        ("inequality が無い", |m| {
            remove(potential(m), "inequality")
        }),
        ("offsets が無い", |m| remove(potential(m), "offsets")),
        ("non_negative が無い", |m| {
            remove(potential(m), "non_negative")
        }),
        ("potential に知らない欄", |m| {
            potential(m)["note"] = json!("x")
        }),
        // 重なりと衝突
        ("状態が重なる", |m| {
            push(&mut m["state_machine"]["states"], json!("Done"))
        }),
        ("遷移の id が重なる", |m| {
            let halt = transition(m, "halt").clone();
            push(&mut m["state_machine"]["transitions"], halt);
        }),
        ("変数が重なる", |m| variable(m, "u")),
        ("入力が重なる", |m| {
            push(
                &mut m["state_machine"]["inputs"],
                json!({ "id": "e", "sort": "Int" }),
            )
        }),
        ("変数と入力が同じ名前", |m| variable(m, "e")),
        ("節名と同じ変数", |m| variable(m, "obligations")),
        // 名前と sort
        ("数字で始まる名前", |m| variable(m, "9x")),
        ("記号を含む名前", |m| variable(m, "x-y")),
        ("空白を含む名前", |m| variable(m, "x y")),
        ("ASCII でない名前", |m| variable(m, "数")),
        ("空の名前", |m| variable(m, "")),
        ("予約語 and", |m| variable(m, "and")),
        ("予約語 Int", |m| variable(m, "Int")),
        ("予約語 true", |m| variable(m, "true")),
        ("入力の名前が予約語", |m| {
            push(
                &mut m["state_machine"]["inputs"],
                json!({ "id": "ite", "sort": "Int" }),
            )
        }),
        ("変数の sort が Real", |m| {
            m["state_machine"]["variables"][0]["sort"] = json!("Real")
        }),
        ("変数の sort が無い", |m| {
            remove(&mut m["state_machine"]["variables"][0], "sort")
        }),
        ("入力の sort が Bool", |m| {
            m["state_machine"]["inputs"][0]["sort"] = json!("Bool")
        }),
        // 参照
        ("from が states に無い", |m| {
            transition(m, "halt")["from"] = json!("Nowhere")
        }),
        ("to が states に無い", |m| {
            transition(m, "halt")["to"] = json!("Nowhere")
        }),
        ("initial が states に無い", |m| {
            m["state_machine"]["initial"] = json!("Nowhere")
        }),
        ("更新先が宣言に無い", |m| {
            transition(m, "halt")["updates"][0]["var"] = json!("zz")
        }),
        ("更新先が入力", |m| {
            transition(m, "halt")["updates"][0]["var"] = json!("e")
        }),
        ("同じ変数を 2 回更新", |m| {
            push(
                &mut transition(m, "halt")["updates"],
                json!({ "var": "k", "term": "k" }),
            )
        }),
        ("guard に宣言の無い記号", |m| {
            guard(m, "halt", "(>= zz 0)")
        }),
        ("term に宣言の無い記号", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("(+ zz 1)")
        }),
        ("初期条件に宣言の無い記号", |m| {
            swap(
                &mut m["state_machine"]["initial_condition"],
                "(= k 0)",
                "(= k zz)",
            )
        }),
        ("上界に宣言の無い記号", |m| {
            potential(m)["bound"] = json!("(<= k zz)")
        }),
        ("候補に宣言の無い記号", |m| {
            swap(&mut potential(m)["inequality"], "(+ k u", "(+ k zz")
        }),
        ("非負の変数が宣言に無い", |m| {
            push(&mut potential(m)["non_negative"], json!("zz"))
        }),
        ("非負と主張する入力", |m| {
            push(&mut potential(m)["non_negative"], json!("e"))
        }),
        // 入力を使えない欄
        ("初期条件に入力", |m| {
            swap(
                &mut m["state_machine"]["initial_condition"],
                "(= k 0)",
                "(= k e)",
            )
        }),
        ("上界に入力", |m| {
            swap(&mut potential(m)["bound"], "C 1)", "C e)")
        }),
        ("候補に入力", |m| {
            swap(&mut potential(m)["inequality"], "(+ k u", "(+ k e")
        }),
        // offsets
        ("offset の足りない状態", |m| {
            potential(m)["offsets"].as_array_mut().unwrap().truncate(2)
        }),
        ("offset の重なる状態", |m| {
            push(
                &mut potential(m)["offsets"],
                json!({ "state": "Done", "offset": 0 }),
            )
        }),
        ("states に無い状態の offset", |m| {
            push(
                &mut potential(m)["offsets"],
                json!({ "state": "Nowhere", "offset": 0 }),
            )
        }),
        ("整数でない offset", |m| {
            potential(m)["offsets"][0]["offset"] = json!(0.5)
        }),
        ("文字列の offset", |m| {
            potential(m)["offsets"][0]["offset"] = json!("1")
        }),
        // 条件の形
        ("or", |m| guard(m, "halt", "(or (>= u 0) (>= d 0))")),
        ("not", |m| guard(m, "halt", "(not (>= u 1))")),
        ("=>", |m| guard(m, "halt", "(=> (>= u 1) (>= d 1))")),
        ("条件の ite", |m| {
            guard(m, "halt", "(ite (>= u 1) true true)")
        }),
        ("let", |m| guard(m, "halt", "(let ((x u)) (>= x 0))")),
        ("distinct", |m| guard(m, "halt", "(distinct u d)")),
        ("false", |m| guard(m, "halt", "false")),
        ("変数だけの条件", |m| guard(m, "halt", "u")),
        ("3 引数の比較", |m| guard(m, "halt", "(<= 0 u 5)")),
        ("1 引数の比較", |m| guard(m, "halt", "(>= u)")),
        ("引数の無い and", |m| guard(m, "halt", "(and)")),
        ("空の guard", |m| guard(m, "halt", "")),
        ("閉じていない guard", |m| guard(m, "halt", "(>= u 0")),
        // 項の形
        ("項の ite", |m| {
            guard(m, "halt", "(>= (ite (>= u 1) u 0) 0)")
        }),
        ("div", |m| guard(m, "halt", "(>= (div u 2) 0)")),
        ("mod", |m| guard(m, "halt", "(>= (mod u 2) 0)")),
        ("select", |m| guard(m, "halt", "(>= (select u 0) 0)")),
        ("関数の適用", |m| guard(m, "halt", "(>= (u 1) 0)")),
        ("変数どうしの積", |m| {
            guard(m, "halt", "(>= (* u d) 0)")
        }),
        ("式を挟んだ変数の積", |m| {
            guard(m, "halt", "(>= (* (+ u 1) 2 (- d 1)) 0)")
        }),
        ("負の字面", |m| guard(m, "halt", "(>= u -3)")),
        ("小数", |m| guard(m, "halt", "(>= u 1.5)")),
        ("term の積", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("(* k k)")
        }),
        ("term が条件", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("(>= k 0)")
        }),
        ("初期条件の or", |m| {
            m["state_machine"]["initial_condition"] = json!("(or (= k 0) (= u 0))")
        }),
        // 上界と候補の形
        ("上界が等式", |m| {
            swap(&mut potential(m)["bound"], "(<= k", "(= k")
        }),
        ("上界が 2 つ", |m| {
            potential(m)["bound"] = json!("(and (<= k U0) (<= u U0))")
        }),
        ("上界が true", |m| potential(m)["bound"] = json!("true")),
        ("候補が <", |m| {
            swap(&mut potential(m)["inequality"], "(<= (+", "(< (+")
        }),
        ("候補が >=", |m| {
            swap(&mut potential(m)["inequality"], "(<= (+", "(>= (+")
        }),
        ("候補が 2 つ", |m| {
            potential(m)["inequality"] = json!("(and (<= k U0) (<= u U0))")
        }),
        // 読み方で意味が変わる書き方（テスト 13）
        ("guard に 2 つの式", |m| guard(m, "halt", "true false")),
        ("term に 2 つの式", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("(+ k 1) k")
        }),
        ("初期条件に 2 つの式", |m| {
            let text = format!("{} false", m["state_machine"]["initial_condition"]);
            m["state_machine"]["initial_condition"] = json!(text.replace('"', ""));
        }),
        ("上界に 2 つの式", |m| {
            potential(m)["bound"] = json!("(<= k U0) (<= k 0)")
        }),
        ("候補に 2 つの式", |m| {
            potential(m)["inequality"] = json!("(<= k U0) (<= k 0)")
        }),
        ("guard の属性", |m| {
            guard(m, "halt", "(! (>= u 0) :named g)")
        }),
        ("term の属性", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("(! (+ k 1) :named t)")
        }),
        ("guard を閉じて assert を足す", |m| {
            guard(m, "halt", "true) (assert false")
        }),
        ("|…| の名前", |m| guard(m, "halt", "(>= |u| 0)")),
        ("|…| に式を隠した guard", |m| {
            guard(m, "halt", "(>= |u 0) (assert false| 0)")
        }),
        ("|…| に式を隠した term", |m| {
            transition(m, "halt")["updates"][0]["term"] = json!("|(+ k 1)|")
        }),
        // 契約の最上位との食い違い（テスト 13）
        ("最上位だけにある遷移", |m| {
            let mut all = m["state_machine"]["transitions"].clone();
            let mut extra = all[0].clone();
            extra["id"] = json!("ghost");
            push(&mut all, extra);
            m["transitions"] = all;
        }),
        ("state_machine だけにある遷移", |m| {
            let mut all = m["state_machine"]["transitions"].clone();
            all.as_array_mut().unwrap().pop();
            m["transitions"] = all;
        }),
        ("最上位だけにある状態", |m| {
            m["states"] = json!(["Running", "Done", "Halted", "Ghost"]);
        }),
        ("state_machine だけにある状態", |m| {
            m["states"] = json!(["Running", "Done"]);
        }),
    ]
}

#[test]
fn a_model_outside_the_supported_form_is_a_defect() {
    let at = query_ref(&steps());
    let query = obligation_query(&steps());
    let mut accepted = Vec::new();
    for (label, edit) in refused_forms() {
        let out = check_model(&edited(steps(), edit), json!({ at.as_str(): query }));
        let keys = defect_keys(&out);
        if out["ok"] == json!(true) || !keys.contains(&"obligation-form:steps.p".into()) {
            accepted.push(format!("{label}: {keys:?}"));
        }
        // 欠けた義務で作った query を渡さない
        if out["obligations"] != json!([]) {
            accepted.push(format!("{label}: 義務を返した"));
        }
    }
    assert!(accepted.is_empty(), "\n{}", accepted.join("\n"));
}

/// 拒み過ぎないこと。どれも対象の形の中。
#[test]
fn a_model_inside_the_supported_form_has_an_obligation() {
    let rows: [(&str, Edit); 10] = [
        ("<", |m| guard(m, "halt", "(< u 5)")),
        (">", |m| guard(m, "halt", "(> u 5)")),
        ("=", |m| guard(m, "halt", "(= u d)")),
        ("定数の因子が 2 つ", |m| {
            guard(m, "halt", "(>= (* 2 u 3) 0)")
        }),
        ("入れ子の and", |m| {
            guard(m, "halt", "(and (and (>= u 0) (>= d 0)) true)")
        }),
        ("符号の反転", |m| guard(m, "halt", "(>= u (- 3))")),
        ("3 引数の差", |m| guard(m, "halt", "(>= (- u d 1) 0)")),
        ("更新の無い遷移", |m| {
            transition(m, "halt")["updates"] = json!([])
        }),
        ("上界が <", |m| {
            swap(&mut potential(m)["bound"], "(<= k", "(< k")
        }),
        ("最上位の状態と遷移が同じ", |m| {
            m["states"] = m["state_machine"]["states"].clone();
            m["transitions"] = m["state_machine"]["transitions"].clone();
        }),
    ];
    for (label, edit) in rows {
        let made = obligation(&edited(steps(), edit));
        assert_eq!(made["names"].as_array().unwrap().len(), 10, "{label}");
    }
}

/// 義務に入らない動きを書いた、`state_machine` と遷移の知らない欄。
fn unknown_fields() -> [(&'static str, Edit); 5] {
    [
        ("state_machine の havoc", |m| {
            m["state_machine"]["havoc"] = json!(["u"])
        }),
        ("state_machine の initial_states", |m| {
            m["state_machine"]["initial_states"] = json!(["Running", "Done"])
        }),
        ("遷移の effects", |m| {
            transition(m, "halt")["effects"] = json!([{ "var": "u", "term": "(+ u 1)" }])
        }),
        ("遷移の havoc", |m| {
            transition(m, "halt")["havoc"] = json!(["u"])
        }),
        ("遷移の綴りの誤り", |m| {
            transition(m, "halt")["update"] = json!([])
        }),
    ]
}

#[test]
fn an_unknown_field_of_a_claiming_model_is_a_defect_and_is_not_run() {
    for (label, edit) in unknown_fields() {
        let model = edited(steps(), edit);
        let query = obligation_query(&steps());
        let checked = check_model(&model, json!({ query_ref(&model): query }));
        let keys = defect_keys(&checked);
        assert!(
            keys.contains(&"obligation-form:steps.p".into()),
            "{label}: {keys:?}"
        );
        assert_eq!(checked["obligations"], json!([]), "{label}");

        let (s, out) = unchecked("potential-unknown-field", &model, &query, claim("p1"));
        assert_refused(label, &s, &out, STEPS_CHECK);
        s.assert_unproved(label, &["p1"]);
    }
}

#[test]
fn an_unknown_field_of_a_model_without_a_claim_is_accepted() {
    for (label, edit) in unknown_fields() {
        let model = edited(silent_model(), edit);
        let checked = check_model(&model, json!({ query_ref(&model): UNRELATED }));
        assert_eq!(checked["ok"], json!(true), "{label}: {checked}");
        let (s, _) = unchecked("potential-plain-field", &model, UNRELATED, no_claim("p1"));
        s.assert_verified(label, &["p1"]);
    }
}

/// 義務には使わないが、組み合わせの網羅が読む欄。
#[test]
fn the_fields_of_the_combination_table_do_not_change_the_obligations() {
    let plain = edited(steps(), |m| {
        let machine = m["state_machine"].as_object_mut().unwrap();
        for key in ["events", "forbidden", "uncovered"] {
            machine.remove(key);
        }
        for t in machine["transitions"].as_array_mut().unwrap() {
            remove(t, "event");
        }
    });
    let full = edited(steps(), |m| {
        let cell = json!([{ "from": "Done", "event": "resolve", "grounds": "終わっている" }]);
        m["state_machine"]["forbidden"] = cell;
        let cell =
            json!([{ "from": "Halted", "event": "resolve", "missing_info": "書かれていない" }]);
        m["state_machine"]["uncovered"] = cell;
    });
    assert!(full["state_machine"]["events"].is_array());
    assert_eq!(obligation_query(&full), obligation_query(&plain));
}

/// S 式の木。`and`・`or`・`+` は入れ子をほどいて並べ替え、設計が決めていない並びと括り方の違いを消す。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Tree {
    Leaf(String),
    Node(Vec<Tree>),
}

fn trees(text: &str) -> Vec<Tree> {
    let spaced = text.replace('(', " ( ").replace(')', " ) ");
    let mut open = vec![Vec::new()];
    for word in spaced.split_whitespace() {
        match word {
            "(" => open.push(Vec::new()),
            ")" => {
                let done = canonical(open.pop().unwrap());
                open.last_mut().unwrap().push(done);
            }
            _ => open.last_mut().unwrap().push(Tree::Leaf(word.into())),
        }
    }
    assert_eq!(open.len(), 1, "括弧が閉じていない: {text}");
    open.remove(0)
}

fn canonical(items: Vec<Tree>) -> Tree {
    let Some(Tree::Leaf(op)) = items.first() else {
        return Tree::Node(items);
    };
    let head = Tree::Leaf(op.clone());
    if !["and", "or", "+"].contains(&op.as_str()) {
        return Tree::Node(items);
    }
    let mut parts = Vec::new();
    for item in items.into_iter().skip(1) {
        match item {
            Tree::Node(inner) if inner.first() == Some(&head) => {
                parts.extend(inner.into_iter().skip(1))
            }
            other => parts.push(other),
        }
    }
    parts.sort();
    parts.insert(0, head);
    Tree::Node(parts)
}

/// 2 つの状態で offset が 1 と -1、遷移が入力 e を使って x と y を入れ替える、証明を目的としないモデル。
fn tiny() -> Value {
    edited(steps(), |m| {
        m["state_machine"] = json!({ "states": ["A", "B"], "events": ["go"], "initial": "A",
            "variables": [{ "id": "x", "sort": "Int" }, { "id": "y", "sort": "Int" }],
            "inputs": [{ "id": "e", "sort": "Int" }], "initial_condition": "(= x 4)",
            "forbidden": [], "transitions": [{ "id": "go", "from": "A", "to": "B", "event": "go",
                "guard": "(>= e 2)", "updates": [{ "var": "x", "term": "(- y e)" },
                    { "var": "y", "term": "x" }] }] });
        *potential(m) = json!({ "bound": "(<= x 7)", "inequality": "(<= (+ x (* 3 y)) 9)",
            "offsets": [{ "state": "A", "offset": 1 }, { "state": "B", "offset": -1 }],
            "non_negative": ["y"] });
    })
}

/// 義務の意味を z3 なしで固定する。期待する式は設計の D2・D3 から手で書いた。
#[test]
fn the_query_states_exactly_the_designed_obligations() {
    let expected = "
        (or
          (and (= x 4)
               (not (and (<= (+ (+ x (* 3 y)) 1) 9) (>= y 0))))
          (and (and (and (<= (+ (+ x (* 3 y)) 1) 9) (>= y 0)) (>= e 2))
               (not (and (<= (+ (+ (- y e) (* 3 x)) (- 1)) 9) (>= x 0))))
          (and (and (<= (+ (+ x (* 3 y)) 1) 9) (>= y 0))
               (not (<= x 7)))
          (and (and (<= (+ (+ x (* 3 y)) (- 1)) 9) (>= y 0))
               (not (<= x 7))))";
    let mut got = trees(&obligation_query(&tiny()));
    let check = got.pop();
    let assertion = got.pop();
    got.sort();
    let mut declared = trees("(declare-const x Int) (declare-const y Int) (declare-const e Int)");
    declared.sort();
    assert_eq!(got, declared);
    let named = format!("(assert (! {expected} :named obligations)) (check-sat)");
    let mut want = trees(&named);
    assert_eq!(check, want.pop());
    assert_eq!(assertion, want.pop());
}

#[test]
fn a_negative_offset_is_written_as_a_negation() {
    let query = obligation_query(&shifted_offsets());
    assert!(query.contains("(- 1)"), "{query}");
    assert!(!query.contains("-1"), "{query}");
}

/// 同じ候補を、offset を 1 ずつ下げて書いたもの（Done・Halted が -1）。
fn shifted_offsets() -> Value {
    edited(steps(), |m| {
        swap(&mut potential(m)["inequality"], "(+ k u", "(+ 1 k u");
        for (i, offset) in [0, -1, -1].into_iter().enumerate() {
            potential(m)["offsets"][i]["offset"] = json!(offset);
        }
    })
}

/// 注釈は本文に残らない（拒むか、注釈の無いものと同じ query になる）。
#[test]
fn comments_never_reach_the_query() {
    let plain = obligation_query(&steps());
    for (label, text) in [
        ("行末の注釈", "(>= c 1) ; 残り予算"),
        ("注釈に隠した式", "(>= c 1) ; ) (assert false)"),
    ] {
        let model = edited(steps(), |m| guard(m, "switch", text));
        let out = check_model(&model, json!({ query_ref(&model): plain }));
        let refused = defect_keys(&out).contains(&"obligation-form:steps.p".into());
        let same = out["obligations"][0]["query"] == json!(plain);
        assert!(refused || same, "{label}: {out}");
    }
}

// ---- 実物の z3 ----

/// select-method → check-model → plan-skeleton → check-plan を通した計画を置く。
fn plan_through_the_cli(s: &Stage, model: &Value) -> Value {
    let p = &model["properties"][0];
    let mut asked = p["facts"].clone();
    asked["id"] = json!("p1");
    let selected = call("select-method", &json!({ "properties": [asked] }));
    let chosen = &selected["selections"][0];
    assert_eq!(chosen["reason_code"], json!("certificate-smt"), "{chosen}");
    let selection = json!({ "property_id": "p1", "facts": p["facts"],
        "candidates": [{ "role": "検証器", "name": "z3" }],
        "chosen": { "tool": chosen["adapter"], "formalism": chosen["formalism"],
            "guarantee": chosen["guarantee"], "reason_code": chosen["reason_code"],
            "reason": "各遷移で上界を保つ" } });

    let sanity_ref = p["sanity"][0]["query_ref"].as_str().unwrap();
    let files = json!({ query_ref(model): obligation_query(model),
        sanity_ref: initial_query(model) });
    let checked = check_model(model, files.clone());
    assert_eq!(checked["ok"], json!(true), "{checked}");
    let plan = plan(&[model], vec![selection]);
    let checked = check_plan(model, &plan, files);
    assert_eq!(checked["ok"], json!(true), "{checked}");
    s.put_plan(&plan);
    plan
}

fn check_plan(model: &Value, plan: &Value, files: Value) -> Value {
    let p = &model["properties"][0];
    let summary = json!({ "id": p["id"], "model_id": model["model_id"],
        "inventory_property_ids": p["inventory_property_ids"], "query_ref": p["query_ref"],
        "clause_names": ["obligations"] });
    call(
        "check-plan",
        &json!({ "plan": plan, "models": [summary], "eligible": ["p1"],
            "property_ids": ["p1"], "smt_files": files }),
    )
}

/// 選定から集約まで通し、正しい候補が `検証済み` になる。
fn assert_pipeline_verifies(s: &Stage, model: &Value) {
    s.place_proved(model);
    plan_through_the_cli(s, model);
    s.run(json!({}));
    let record = s.record(&check_id(model));
    assert_eq!(proof_pair(&record), ("成功", "proved"), "{record}");
    let static_checks = record["performance"]["static_checks"].to_string();
    for name in strs(&obligation(model)["names"]) {
        assert!(static_checks.contains(&format!("premise:{name}")), "{name}");
    }
    let verdict = record["verdict"].as_str().unwrap();
    let out = s.aggregate(&[("p1", &[verdict])]);
    assert_eq!(
        out["properties"][0]["verdict"],
        json!(["検証済み"]),
        "{out}"
    );
    assert_eq!(out["status"], json!("完了"), "{out}");
    assert_eq!(out["unproved_certificates"], json!([]), "{out}");
}

#[test]
fn a_correct_candidate_is_verified_from_the_selection_to_the_aggregate() {
    for model in [steps(), passes()] {
        assert_pipeline_verifies(&Stage::fake("potential-pipeline"), &model);
    }
}

#[test]
fn real_z3_verifies_the_correct_candidates() {
    let Some(z3) = real_z3_or_skip("potential: 正しい候補") else {
        return;
    };
    for model in [steps(), passes(), shifted_offsets(), swapping()] {
        assert_pipeline_verifies(&Stage::real("potential-real", &z3), &model);
    }
}

/// x と y を入れ替える遷移。更新を順に代入すると両方が同じ値になり、候補が落ちる。
fn swapping() -> Value {
    edited(steps(), |m| {
        m["state_machine"] = json!({ "states": ["S"], "events": ["swap"], "initial": "S",
            "variables": [{ "id": "x", "sort": "Int" }, { "id": "y", "sort": "Int" }],
            "inputs": [], "initial_condition": "(and (= x 0) (= y 10))", "forbidden": [],
            "transitions": [{ "id": "swap", "from": "S", "to": "S", "event": "swap",
                "guard": "true", "updates": [{ "var": "x", "term": "y" },
                    { "var": "y", "term": "x" }] }] });
        *potential(m) = json!({ "bound": "(<= x 10)", "inequality": "(<= (+ x y) 10)",
            "offsets": [{ "state": "S", "offset": 0 }], "non_negative": ["x", "y"] });
    })
}

fn lower_steps_candidate(m: &mut Value) {
    swap(&mut potential(m)["inequality"], STEPS_LIMIT, STEPS_LOW);
}

fn lower_steps_bound(m: &mut Value) {
    swap(&mut potential(m)["bound"], STEPS_LIMIT, STEPS_LOW);
}

fn lower_passes_bound(m: &mut Value) {
    swap(&mut potential(m)["bound"], PASSES_LIMIT, PASSES_LOW);
}

fn assert_real_failure(label: &str, z3: &Path, model: &Value, want: (&str, &[&str])) {
    let s = Stage::real("potential-real-failed", z3);
    s.place(model, &obligation_query(model));
    s.put_plan(&plan(&[model], vec![claim("p1")]));
    s.run(json!({}));
    let record = s.record(&check_id(model));
    let (result, names) = want;
    assert_eq!(
        proof_pair(&record),
        ("実行失敗", result),
        "{label}: {record}"
    );
    assert_eq!(record["counterexample"], Value::Null, "{label}");
    let detail = record["proof"]["detail"].as_str().unwrap();
    assert_eq!(named_in(detail, model), names, "{label}: {detail}");
    s.assert_unproved(label, &["p1"]);
}

#[test]
fn real_z3_names_the_obligations_a_wrong_candidate_breaks() {
    let Some(z3) = real_z3_or_skip("potential: 誤った候補") else {
        return;
    };
    let rows: [(&str, Value, &[&str]); 8] = [
        (
            "b の係数が 2",
            edited(steps(), |m| {
                swap(&mut potential(m)["inequality"], "(* 3 b)", "(* 2 b)")
            }),
            &["tr:divide"],
        ),
        (
            "手数の上界だけ 1 小さい",
            edited(steps(), lower_steps_bound),
            &["bound:Done", "bound:Halted"],
        ),
        (
            "手数の上界と候補が 1 小さい",
            edited(steps(), |m| {
                lower_steps_bound(m);
                lower_steps_candidate(m);
            }),
            &["init"],
        ),
        (
            "パス数の上界だけ 1 小さい",
            edited(passes(), lower_passes_bound),
            &[
                "bound:loop",
                "bound:await",
                "bound:stopped",
                "bound:done",
                "bound:final",
            ],
        ),
        (
            "パス数の上界と候補が 1 小さい",
            edited(passes(), |m| {
                lower_passes_bound(m);
                swap(&mut potential(m)["inequality"], PASSES_LIMIT, PASSES_LOW);
            }),
            &["tr:next"],
        ),
        (
            "Running の offset が 0",
            edited(steps(), |m| potential(m)["offsets"][0]["offset"] = json!(0)),
            &["tr:complete", "tr:halt"],
        ),
        (
            "c の非負を主張しない",
            edited(steps(), |m| {
                let listed = potential(m)["non_negative"].as_array_mut().unwrap();
                listed.retain(|v| v != "c");
            }),
            &["bound:Running", "bound:Done", "bound:Halted"],
        ),
        (
            "負になる変数を非負と主張する",
            edited(steps(), |m| {
                variable(m, "z");
                let initial = &mut m["state_machine"]["initial_condition"];
                swap(initial, "(= k 0)", "(= k 0) (= z 0)");
                push(
                    &mut transition(m, "resolve")["updates"],
                    json!({ "var": "z", "term": "(- z 1)" }),
                );
                push(&mut potential(m)["non_negative"], json!("z"));
            }),
            &["tr:resolve"],
        ),
    ];
    for (label, model, names) in rows {
        // 義務の名前の並びは設計が決めていないので、check-model の順で比べる
        let order = strs(&obligation(&model)["names"]);
        let mut names = names.to_vec();
        names.sort_by_key(|n| order.iter().position(|o| o == n));
        assert_real_failure(label, &z3, &model, ("proof_failed", &names));
    }
}

/// 決して起きない遷移。
fn dead_transition(m: &mut Value) {
    guard(m, "complete", "(and (= u 0) (>= u 1))");
}

#[test]
fn real_z3_does_not_accept_an_empty_premise() {
    let Some(z3) = real_z3_or_skip("potential: 空の前提") else {
        return;
    };
    let contradictory = edited(steps(), |m| {
        let initial = &mut m["state_machine"]["initial_condition"];
        swap(initial, "(>= U0 0)", "(>= U0 0) (< U0 0)");
    });
    for (label, model, name) in [
        ("矛盾した初期条件", contradictory, "init"),
        (
            "決して起きない遷移",
            edited(steps(), dead_transition),
            "tr:complete",
        ),
    ] {
        assert_real_failure(label, &z3, &model, ("vacuous_premise", &[name]));
    }
}

// ---- 実行と判定（偽の z3） ----

/// divide の guard に固有の定数を置く。divide の義務の query だけがこの数を含む。
const MARK: &str = "70707";

fn marked_steps() -> Value {
    edited(steps(), |m| {
        swap(
            &mut transition(m, "divide")["guard"],
            "(<= e 2)",
            "(<= e 70707)",
        );
    })
}

/// 本体に `body`、divide の義務の確かめに `marked`、ほかの確かめに `other` を返して流す。
fn run_marked(label: &str, body: &str, marked: &str, other: &str, extra: Value) -> Stage {
    let s = Stage::fake(label);
    let model = marked_steps();
    s.place_generated(&model, body);
    s.auxiliary(&format!(
        "case \"$INPUT\" in *{MARK}*) {marked} ;; *) {other} ;; esac"
    ));
    s.put_plan(&plan(&[&model], vec![claim("p1")]));
    s.run(extra);
    s
}

#[test]
fn a_body_that_holds_needs_every_premise_to_be_satisfiable() {
    let rows = [
        ("全て sat", "echo sat", ("成功", "proved")),
        ("空の前提", "echo unsat", ("実行失敗", "vacuous_premise")),
    ];
    for (label, marked, want) in rows {
        let s = run_marked(
            "potential-premise",
            "echo unsat",
            marked,
            "echo sat",
            json!({}),
        );
        let record = s.record(STEPS_CHECK);
        assert_eq!(proof_pair(&record), want, "{label}: {record}");
        assert_eq!(record["counterexample"], Value::Null, "{label}");
    }
}

#[test]
fn the_empty_premise_is_named_and_returned_to_the_model() {
    let s = run_marked(
        "potential-vacuous",
        "echo unsat",
        "echo unsat",
        "echo sat",
        json!({}),
    );
    let record = s.record(STEPS_CHECK);
    let detail = record["proof"]["detail"].as_str().unwrap_or_default();
    assert_eq!(named_in(detail, &marked_steps()), ["tr:divide"], "{record}");
    assert_eq!(record["end"]["tool_result"], json!("判定以外のエラー"));
    s.assert_unproved("空の前提", &["p1"]);

    let det = call(
        "check-det",
        &json!({ "checks": [{ "id": STEPS_CHECK, "kind": "property", "end": record["end"],
            "proof": record["proof"] }] }),
    );
    let check = &det["checks"][0];
    assert_eq!(check["proof_result"], json!("vacuous_premise"));
    assert_eq!(check["return_to"]["stage"], json!("model"));
}

#[test]
fn an_unfinished_premise_check_is_not_a_success() {
    for (label, marked, want) in [
        ("unknown", "echo unknown", ("unknown", "no_evidence")),
        ("時間切れ", "echo timeout", ("時間切れ", "timeout")),
        ("異常終了", "exit 3", ("実行失敗", "no_evidence")),
        (
            "z3 の誤り",
            "echo '(error \"line 1\")'; exit 1",
            ("実行失敗", "no_evidence"),
        ),
    ] {
        let s = run_marked(
            "potential-unfinished",
            "echo unsat",
            marked,
            "echo sat",
            json!({}),
        );
        let record = s.record(STEPS_CHECK);
        assert_eq!(proof_pair(&record), want, "{label}: {record}");
        let detail = record["proof"]["detail"].as_str().unwrap_or_default();
        assert_eq!(named_in(detail, &marked_steps()), ["tr:divide"], "{label}");
        s.assert_unproved(label, &["p1"]);
    }
}

#[test]
fn a_broken_candidate_is_a_failed_proof_and_not_a_counterexample() {
    let s = run_marked(
        "potential-broken",
        "echo sat",
        "echo sat",
        "echo unsat",
        json!({}),
    );
    let record = s.record(STEPS_CHECK);
    assert_eq!(
        proof_pair(&record),
        ("実行失敗", "proof_failed"),
        "{record}"
    );
    assert_eq!(record["end"]["tool_result"], json!("判定以外のエラー"));
    assert_eq!(record["counterexample"], Value::Null);
    let detail = record["proof"]["detail"].as_str().unwrap();
    assert_eq!(named_in(detail, &marked_steps()), ["tr:divide"], "{detail}");
    s.assert_unproved("誤った候補", &["p1"]);
}

/// 本体が答えられなかったときも、終わり方と入力の指紋を `proof` に残す。
#[test]
fn a_body_without_an_answer_keeps_its_ending_in_the_proof() {
    let proved = run_marked(
        "potential-proved",
        "echo unsat",
        "echo sat",
        "echo sat",
        json!({}),
    );
    let digest = proved.record(STEPS_CHECK)["proof"]["target_digest"].clone();
    assert!(digest.is_string(), "{digest}");
    for (reply, verdict, result) in [
        ("echo unknown", "unknown", "no_evidence"),
        ("echo timeout", "時間切れ", "timeout"),
        ("exit 3", "実行失敗", "no_evidence"),
    ] {
        let s = run_marked("potential-body", reply, "echo sat", "echo sat", json!({}));
        let record = s.record(STEPS_CHECK);
        assert_eq!(proof_pair(&record), (verdict, result), "{reply}: {record}");
        assert_eq!(record["proof"]["target_digest"], digest, "{reply}");
    }
}

/// 検査の時間の上限は、本体と確かめの合計に当たる。
#[test]
fn the_premise_checks_share_the_time_limit_of_the_check() {
    let model = steps();
    let run = |label: &str, limit: u64, body: &str| {
        let s = Stage::fake(label);
        s.place_generated(&model, body);
        let mut plan = plan(&[&model], vec![claim("p1")]);
        check_mut(&mut plan, STEPS_CHECK)["tool_time_limit_seconds"] = json!(limit);
        plan["sanity"] = json!([]);
        s.put_plan(&plan);
        s.run(json!({}));
        s
    };

    let s = run("potential-limit", 20, "/bin/sleep 2; echo unsat");
    assert_eq!(s.record(STEPS_CHECK)["verdict"], json!("成功"));
    let mut limits = s.time_limits();
    limits.sort_unstable();
    assert_eq!(limits.pop(), Some(20), "本体の上限");
    assert!(!limits.is_empty(), "前提を確かめていない");
    assert!(limits.iter().all(|l| *l <= 18), "{limits:?}");

    let s = run("potential-used-up", 1, "/bin/sleep 2; echo unsat");
    let record = s.record(STEPS_CHECK);
    assert_eq!(proof_pair(&record), ("時間切れ", "timeout"), "{record}");
    assert_eq!(record["end"]["time_limit_hit"], json!("道具"));
}

#[test]
fn the_elapsed_time_includes_the_premise_checks() {
    let s = run_marked(
        "potential-elapsed",
        "echo unsat",
        "/bin/sleep 1; echo sat",
        "echo sat",
        json!({}),
    );
    let record = s.record(STEPS_CHECK);
    let elapsed = record["performance"]["elapsed_ms"]["value"].as_u64();
    assert!(elapsed.unwrap() >= 1000, "{record}");
}

#[test]
fn the_requester_deadline_stops_the_premise_checks() {
    // 依頼元の 4 秒のうち、検査に使えるのは 3 秒
    let s = run_marked(
        "potential-deadline",
        "echo unsat",
        "echo sat",
        "/bin/sleep 20; echo sat",
        json!({ "budget_seconds": 4, "only_check_ids": [STEPS_CHECK] }),
    );
    let record = s.record(STEPS_CHECK);
    assert_eq!(proof_pair(&record), ("時間切れ", "timeout"), "{record}");
    assert_eq!(record["end"]["time_limit_hit"], json!("依頼元"), "{record}");
}

/// 後の検査は、前提の確かめまで済んだ判定を見て始まる。
#[test]
fn a_dependent_check_waits_for_the_premise_checks() {
    for (marked, verdict) in [("echo sat", "成功"), ("echo unsat", "未実行")] {
        let s = Stage::fake("potential-dependent");
        let model = marked_steps();
        s.place_generated(&model, "echo unsat");
        s.auxiliary(&format!(
            "case \"$INPUT\" in *{MARK}*) {marked} ;; *) echo sat ;; esac"
        ));
        s.put("q/after.smt2", "; after\n(check-sat)\n");
        s.answer("; after\n(check-sat)\n", "echo unsat");
        let mut plan = plan(&[&model], vec![claim("p1")]);
        let after = json!({ "id": "after", "kind": "contract", "target_id": "K1",
            "model_id": "steps", "inventory_property_ids": ["p1"],
            "input_refs": ["q/after.smt2"], "expected": "unsat",
            "tool_time_limit_seconds": 30, "depends_on": [STEPS_CHECK] });
        push(&mut plan["checks"], after);
        s.put_plan(&plan);
        s.run(json!({}));
        assert_eq!(s.record("after")["verdict"], json!(verdict), "{marked}");
    }
}

// ---- 主張と query の食い違い ----

/// `facts` の種類と素材だけを変えた、主張する選定。
fn claim_of(kind: &str, certificate: &str) -> Value {
    let mut selection = claim("p1");
    selection["facts"]["kind"] = json!(kind);
    selection["facts"]["certificate"] = json!(certificate);
    selection
}

const MATERIALS: [(&str, &str); 4] = [
    ("quantity_bound", "potential"),
    ("quantity_bound", "interval_composition"),
    ("safety", "inductive_invariant"),
    ("liveness", "ranking"),
];

/// 素材を主張し、`potential` のほかは候補を持たないモデル。
fn claiming_model(kind: &str, certificate: &str) -> Value {
    edited(steps(), |m| {
        property(m)["facts"] = claim_of(kind, certificate)["facts"].clone();
        if certificate != "potential" {
            remove(property(m), "potential");
        }
    })
}

/// 素材を主張しないモデル。
fn silent_model() -> Value {
    edited(steps(), |m| {
        remove(property(m), "potential");
        remove(property(m), "facts");
    })
}

#[test]
fn check_model_reports_a_claim_whose_query_ignores_the_transitions() {
    for (kind, certificate) in MATERIALS {
        let model = claiming_model(kind, certificate);
        let out = check_model(&model, json!({ query_ref(&model): UNRELATED }));
        assert_eq!(out["ok"], json!(false), "{certificate}: {out}");
        let keys = defect_keys(&out);
        let want = if certificate == "potential" {
            "obligation-query:steps.p"
        } else {
            "formalism-mismatch:steps.p"
        };
        assert!(keys.contains(&want.into()), "{certificate}: {keys:?}");
    }
}

#[test]
fn run_checks_and_aggregate_refuse_an_unrelated_query_without_check_model() {
    for (kind, certificate) in MATERIALS {
        let model = claiming_model(kind, certificate);
        for (place, selection) in [
            ("モデルと計画", claim_of(kind, certificate)),
            ("モデルだけ", no_claim("p1")),
        ] {
            let label = format!("{certificate}・{place}");
            let (s, out) = unchecked("potential-unrelated", &model, UNRELATED, selection);
            assert_refused(&label, &s, &out, STEPS_CHECK);
            assert!(!s.was_asked(UNRELATED), "{label}: z3 に渡した");
            s.assert_unproved(&label, &["p1"]);
        }
    }
}

/// 主張しないモデルの検査は流れるが、計画の主張の証明には数えない。
#[test]
fn a_claim_only_in_the_plan_is_not_proved_by_a_plain_check() {
    let with = |edit: fn(&mut Value)| {
        let mut selection = no_claim("p1");
        edit(&mut selection);
        selection
    };
    let mut rows: Vec<(String, Value)> = MATERIALS
        .iter()
        .map(|(kind, c)| (format!("選定の全体・{c}"), claim_of(kind, c)))
        .collect();
    rows.extend([
        (
            "素材だけ".to_string(),
            with(|s| s["facts"]["certificate"] = json!("potential")),
        ),
        (
            "certificate-smt だけ".to_string(),
            with(|s| s["chosen"]["reason_code"] = json!("certificate-smt")),
        ),
        (
            "certificate-lean だけ".to_string(),
            with(|s| s["chosen"]["reason_code"] = json!("certificate-lean")),
        ),
        (
            "無界の証明だけ".to_string(),
            with(|s| s["chosen"]["guarantee"] = json!("無界の証明")),
        ),
        (
            "理由コードの無い無界の証明".to_string(),
            with(|s| {
                s["chosen"]["guarantee"] = json!("無界の証明");
                remove(&mut s["chosen"], "reason_code");
            }),
        ),
    ]);
    for (label, selection) in rows {
        let (s, _) = unchecked("potential-plan-only", &silent_model(), UNRELATED, selection);
        assert_eq!(s.record(STEPS_CHECK)["verdict"], json!("成功"), "{label}");
        let out = s.assert_unproved(&label, &["p1"]);
        assert_eq!(out["missing_checks"], json!([]), "{label}");
        assert_eq!(
            out["properties"][0]["verdict"],
            json!(["未実行"]),
            "{label}"
        );
    }
}

/// モデルの側の主張の印は、どれか 1 つで足りる。
#[test]
fn any_mark_of_a_claim_in_the_model_blocks_a_plain_check() {
    let rows: [(&str, Edit); 5] = [
        ("potential だけ", |m| remove(property(m), "facts")),
        ("素材だけ", |m| remove(property(m), "potential")),
        ("certificate の無い facts", |m| {
            remove(property(m), "potential");
            remove(&mut property(m)["facts"], "certificate");
        }),
        ("文字列でない certificate", |m| {
            remove(property(m), "potential");
            property(m)["facts"]["certificate"] = Value::Null;
        }),
        ("null の facts", |m| {
            remove(property(m), "potential");
            property(m)["facts"] = Value::Null;
        }),
    ];
    for (label, edit) in rows {
        let model = edited(steps(), edit);
        let (s, out) = unchecked("potential-mark", &model, UNRELATED, no_claim("p1"));
        assert_refused(label, &s, &out, STEPS_CHECK);
        s.assert_unproved(label, &["p1"]);
    }
}

/// 流さない理由も、義務の形ではなく申告の書き方を指す。
#[test]
fn run_checks_blames_the_unreadable_certificate() {
    for (label, edit) in unreadable_facts() {
        let model = edited(steps(), |m| {
            edit(m);
            remove(property(m), "potential");
        });
        let (s, out) = unchecked("potential-unreadable", &model, UNRELATED, no_claim("p1"));
        assert_refused(label, &s, &out, STEPS_CHECK);
        let skipped = entry(&out, "skipped", STEPS_CHECK).unwrap();
        let reason = skipped["reason"].as_str().unwrap();
        assert!(reason.contains("certificate"), "{label}: {reason}");
    }
}

/// 証明を主張しない性質は、今までどおり検証済みになる。補題は unverified_success.rs が見る。
#[test]
fn a_property_without_a_claim_is_verified_as_before() {
    let selection = no_claim("p1");
    let model = edited(silent_model(), |m| {
        property(m)["facts"] = selection["facts"].clone();
    });
    let (s, _) = unchecked("potential-plain", &model, UNRELATED, selection);
    s.assert_verified("範囲を限った検査", &["p1"]);
}

/// 種類を `parametric_generality` に変えるだけで、素材の申告が補題の `無界の証明` に届かない。
#[test]
fn a_parametric_claim_with_a_material_is_never_proved_by_an_unrelated_query() {
    for has_candidate in [true, false] {
        let model = edited(steps(), |m| {
            property(m)["facts"]["kind"] = json!("parametric_generality");
            if !has_candidate {
                remove(property(m), "potential");
            }
        });
        let checked = check_model(&model, json!({ query_ref(&model): UNRELATED }));
        assert_eq!(checked["ok"], json!(false), "{checked}");

        for material in ["potential", "none"] {
            let label = format!("候補 {has_candidate}・計画の素材 {material}");
            let selection = edited(claim_of("parametric_generality", material), |s| {
                s["chosen"]["reason_code"] = json!("parametric-smt-lemma");
            });
            let (s, out) = unchecked("potential-parametric", &model, UNRELATED, selection);
            assert_refused(&label, &s, &out, STEPS_CHECK);
            s.assert_unproved(&label, &["p1"]);
        }
    }
}

/// 状態の列挙は、素材の主張の証明に数えない。
#[test]
fn a_tlc_success_does_not_prove_a_claim() {
    let s = Stage::fake("potential-tlc");
    let original = Path::new(MANIFEST_DIR).join("tests/fixtures/tlc/mutation/original");
    for name in ["Counter.tla", "Counter.cfg"] {
        let text = fs::read_to_string(original.join(name)).unwrap();
        s.put(&format!("q/{name}"), &text);
    }
    let model = json!({ "model_id": "m1", "formalism": "tla+", "states": [], "events": [],
        "transitions": [], "queries": [], "properties": [{ "id": "mp1",
            "inventory_property_ids": ["p1"], "query_ref": "q/Counter.tla",
            "config_ref": "q/Counter.cfg", "tla_property": "Inv",
            "facts": claim("p1")["facts"] }] });
    s.put_model(&model);
    s.put_plan(
        &json!({ "selection": [claim("p1")], "sanity": [], "mutations": [],
        "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
            "inventory_property_ids": ["p1"], "adapter": "tlc",
            "input_refs": ["q/Counter.tla", "q/Counter.cfg"], "expected": "unsat",
            "tool_time_limit_seconds": 30, "depends_on": [] }] }),
    );
    let java = s.dir.join("bin/java");
    let reply = format!(
        "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = -version ] && {{ echo 'openjdk version \"17.0.9\" 2023-10-17' >&2; exit 0; }}; done\n/bin/cat '{MANIFEST_DIR}/tests/fixtures/tlc/ok.out'\n"
    );
    s.put("bin/java", &reply);
    fs::set_permissions(&java, fs::Permissions::from_mode(0o755)).unwrap();
    s.put("tla2tools.jar", "PK");
    s.run_with(&fake_tlc_env(&java, &s.dir.join("tla2tools.jar")));
    assert_eq!(s.record("c1")["verdict"], json!("成功"));
    s.assert_unproved("tlc", &["p1"]);
}

// ---- 流す前の照合 ----

/// 正しい証明の後で 1 箇所だけ変え、流し直したときに拒むもの。引数は状態空間・モデル・計画。
type Tamper = fn(&Stage, &mut Value, &mut Value);

#[test]
fn run_checks_refuses_a_claim_that_no_longer_matches_its_model() {
    let rows: Vec<(&str, Tamper)> = vec![
        ("expected が sat", |s, m, p| {
            // 義務が破れた答えを `成功` にする
            s.answer(&obligation_query(m), "echo sat");
            check_mut(p, STEPS_CHECK)["expected"] = json!("sat");
        }),
        ("検査の性質が空", |_, _, p| {
            check_mut(p, STEPS_CHECK)["inventory_property_ids"] = json!([])
        }),
        ("検査に性質を足す", |s, _, p| {
            // 診断の関門で止まらず、モデルとの照合まで届かせる
            let known =
                ["p1", "p9"].map(|id| json!({ "id": id, "facts": { "formalizable": true } }));
            common::write_inventory(&s.dir, &known);
            check_mut(p, STEPS_CHECK)["inventory_property_ids"] = json!(["p1", "p9"])
        }),
        ("入力を足す", |s, _, p| {
            s.put("q/extra.smt2", "(assert false)\n");
            let refs = &mut check_mut(p, STEPS_CHECK)["input_refs"];
            *refs = json!(["q/extra.smt2", refs[0]]);
        }),
        ("別のファイルを流す", |s, m, p| {
            s.put("q/copy.smt2", &obligation_query(m));
            check_mut(p, STEPS_CHECK)["input_refs"] = json!(["q/copy.smt2"]);
        }),
        ("query が無関係", |s, m, _| {
            s.put(&query_ref(m), UNRELATED)
        }),
        ("query に改行を足す", |s, m, _| {
            s.put(&query_ref(m), &format!("{}\n", obligation_query(m)))
        }),
        ("モデルの遷移だけを変える", |_, m, _| {
            swap(
                &mut transition(m, "divide")["guard"],
                "(<= e 2)",
                "(<= e 3)",
            )
        }),
        ("モデルの遷移を足す", |_, m, _| {
            let mut extra = transition(m, "switch").clone();
            extra["id"] = json!("extra");
            push(&mut m["state_machine"]["transitions"], extra);
        }),
        ("候補を消す", |_, m, _| {
            remove(property(m), "potential")
        }),
        ("モデルの性質が空", |_, m, _| {
            property(m)["inventory_property_ids"] = json!([])
        }),
        ("モデルの性質を書かない", |_, m, _| {
            remove(property(m), "inventory_property_ids")
        }),
        ("手法が smt-lib でない", |_, m, _| {
            m["formalism"] = json!("lean4")
        }),
        ("同じ性質が 2 つある", |s, m, _| {
            s.put_contract("out/models/copy.json", "model", m)
        }),
        ("対象の形の外", |_, m, _| {
            guard(m, "halt", "(or (>= u 0) (>= d 0))")
        }),
    ];
    for (label, tamper) in rows {
        let (s, mut plan) = proved_steps("potential-tampered");
        let mut model = steps();
        tamper(&s, &mut model, &mut plan);
        s.put_model(&model);
        s.put_plan(&plan);
        let out = s.run(json!({}));
        assert_refused(label, &s, &out, STEPS_CHECK);
        s.assert_unproved(label, &["p1"]);
    }
}

// ---- 再開 ----

/// 記録の proof を、前の版の CLI や別の query のもののように変える。
fn old_records() -> [(&'static str, Edit); 3] {
    [
        ("proof が無い", |r| r["payload"]["proof"] = Value::Null),
        ("別の義務の proof", |r| {
            r["payload"]["proof"]["target_digest"] = json!(format!("sha256:{}", "0".repeat(64)))
        }),
        ("target_digest の無い proof", |r| {
            r["payload"]["proof"]["target_digest"] = Value::Null
        }),
    ]
}

#[test]
fn aggregate_does_not_count_a_success_recorded_without_the_obligations() {
    for (label, edit) in old_records() {
        for reruns_others in [false, true] {
            let label = format!("{label}・ほかの検査を流す {reruns_others}");
            let (s, _) = proved_steps("potential-old");
            s.edit_record(STEPS_CHECK, edit);
            if reruns_others {
                s.run(json!({ "only_check_ids": ["sanity-steps.p-1"] }));
            }
            let out = s.assert_unproved(&label, &["p1"]);
            assert_eq!(out["missing_checks"], json!([STEPS_CHECK]), "{label}");
        }
    }
}

#[test]
fn status_reports_an_old_record_of_a_claim() {
    let (s, _) = proved_steps("potential-status");
    let checks = || {
        let out = call("status", &json!({ "state_dir": s.dir }));
        let spaces = out["spaces"].as_array().unwrap();
        let found = spaces.iter().find(|x| x["space"] == "checks").unwrap();
        found.clone()
    };
    assert_eq!(checks()["state"], json!("fresh"), "{}", checks());
    s.edit_record(STEPS_CHECK, old_records()[0].1);
    let found = checks();
    assert_eq!(found["state"], json!("missing"), "{found}");
    assert!(
        found["problems"].to_string().contains(STEPS_CHECK),
        "{found}"
    );
}

#[test]
fn run_checks_reuses_only_a_record_of_the_same_obligations() {
    let (s, _) = proved_steps("potential-reuse");
    let again = s.run(json!({}));
    assert!(strs(&again["reused"]).contains(&STEPS_CHECK.into()));
    for (label, edit) in old_records() {
        s.edit_record(STEPS_CHECK, edit);
        let out = s.run(json!({}));
        assert!(entry(&out, "executed", STEPS_CHECK).is_some(), "{label}");
        let record = s.record(STEPS_CHECK);
        assert_eq!(proof_pair(&record), ("成功", "proved"), "{label}");
        s.assert_verified(label, &["p1"]);
    }
}

/// 証明の後でモデル・query・計画だけが変わり、`run-checks` を通らずに集約へ来る。
#[test]
fn aggregate_does_not_count_a_proof_of_older_inputs() {
    let rows: [(&str, Tamper); 5] = [
        ("モデルの遷移", |s, m, _| {
            swap(
                &mut transition(m, "divide")["guard"],
                "(<= e 2)",
                "(<= e 3)",
            );
            s.put_model(m);
        }),
        ("モデルの上界", |s, m, _| {
            lower_steps_bound(m);
            s.put_model(m);
        }),
        ("query", |s, m, _| s.put(&query_ref(m), UNRELATED)),
        ("query が無い", |s, m, _| {
            fs::remove_file(s.dir.join(query_ref(m))).unwrap()
        }),
        ("計画の expected", |s, _, p| {
            check_mut(p, STEPS_CHECK)["expected"] = json!("sat");
            s.put_plan(p);
        }),
    ];
    for (label, tamper) in rows {
        let (s, mut plan) = proved_steps("potential-stale");
        tamper(&s, &mut steps(), &mut plan);
        s.assert_unproved(label, &["p1"]);
    }
}

// ---- 計画の書き換え ----

/// 書き換えた計画を流し直し、記録を新しくしてから集約する。
fn rerun_with(s: &Stage, plan: &Value) {
    s.put_plan(plan);
    s.run(json!({}));
}

/// 証明した検査の種別・対象を変えるか、検査を抜く。どれも、欠けた検査としては見つからない。
fn hiding_edits() -> [(&'static str, Edit); 3] {
    [
        ("kind を contract に", |p| {
            check_mut(p, STEPS_CHECK)["kind"] = json!("contract")
        }),
        ("target_id を無い id に", |p| {
            check_mut(p, STEPS_CHECK)["target_id"] = json!("nowhere")
        }),
        ("検査と sanity を抜く", |p| {
            drop_check(p, STEPS_CHECK);
            let sanity = p["sanity"].as_array_mut().unwrap();
            sanity.retain(|x| x["model_property_id"] != "steps.p");
        }),
    ]
}

#[test]
fn a_plan_that_hides_the_check_of_a_claim_is_not_verified() {
    for (label, edit) in hiding_edits() {
        for keeps_selection in [true, false] {
            let label = format!("{label}・選定を残す {keeps_selection}");
            let (s, mut plan) = proved_steps("potential-hidden");
            edit(&mut plan);
            if !keeps_selection {
                plan["selection"] = json!([]);
            }
            rerun_with(&s, &plan);
            let out = s.assert_unproved(&label, &["p1"]);
            assert_eq!(out["missing_checks"], json!([]), "{label}");
        }
    }
}

/// p1 の steps と p2 の passes を両方証明した状態空間。
fn two_properties(label: &str) -> (Stage, Value) {
    let s = Stage::fake(label);
    let models = [steps(), covering(passes(), &["p2"])];
    for m in &models {
        s.place_generated(m, "echo unsat");
    }
    let plan = plan(&[&models[0], &models[1]], vec![claim("p1"), claim("p2")]);
    rerun_with(&s, &plan);
    s.assert_verified(&format!("{label}: 書き換える前"), &["p1", "p2"]);
    (s, plan)
}

/// p1 の検査を、p2 の正しい証明へ向ける。
#[test]
fn the_proof_of_another_property_does_not_prove_a_claim() {
    for ids in [json!(["p1"]), json!(["p2"]), json!(["p1", "p2"])] {
        let (s, mut plan) = two_properties("potential-redirected");
        let passes_refs = check_mut(&mut plan, PASSES_CHECK)["input_refs"].clone();
        let check = check_mut(&mut plan, STEPS_CHECK);
        check["target_id"] = json!("passes.p");
        check["model_id"] = json!("passes");
        check["input_refs"] = passes_refs;
        check["inventory_property_ids"] = ids.clone();
        rerun_with(&s, &plan);
        let out = s.aggregate(&[("p1", &["成功"]), ("p2", &["成功"])]);
        assert_eq!(out["properties"][0]["is_success"], json!(false), "{ids}");
        let listed = strs(&out["unproved_certificates"]);
        assert!(listed.contains(&"p1".into()), "{ids}: {out}");
    }
}

/// p1 の検査に p2 を書き足し、p2 の検査を抜く。
#[test]
fn a_check_does_not_prove_a_claim_its_model_does_not_make() {
    let (s, mut plan) = two_properties("potential-borrowed");
    drop_check(&mut plan, PASSES_CHECK);
    let sanity = plan["sanity"].as_array_mut().unwrap();
    sanity.retain(|x| x["model_property_id"] != "passes.p");
    check_mut(&mut plan, STEPS_CHECK)["inventory_property_ids"] = json!(["p1", "p2"]);
    rerun_with(&s, &plan);
    s.assert_unproved("別の性質を足す", &["p1", "p2"]);
}

/// 同じ p1 を主張する steps と passes。
fn two_claims(label: &str, steps_body: &str) -> (Stage, Value) {
    let s = Stage::fake(label);
    let models = [steps(), passes()];
    s.place_generated(&models[0], steps_body);
    s.place_generated(&models[1], "echo unsat");
    let plan = plan(&[&models[0], &models[1]], vec![claim("p1")]);
    rerun_with(&s, &plan);
    (s, plan)
}

/// 片方の正しい証明が、もう片方の抜けを隠さない。
#[test]
fn every_model_property_that_claims_needs_its_own_proof() {
    for (label, edit) in hiding_edits() {
        let (s, mut plan) = two_claims("potential-two-claims", "echo unsat");
        s.assert_verified("両方とも証明した", &["p1"]);
        edit(&mut plan);
        rerun_with(&s, &plan);
        assert_eq!(s.record(PASSES_CHECK)["verdict"], json!("成功"), "{label}");
        let out = s.assert_unproved(label, &["p1"]);
        assert_eq!(out["missing_checks"], json!([]), "{label}");
    }
}

// ---- 集約 ----

/// 渡された `成功` より、今の記録の判定を使う。
#[test]
fn aggregate_uses_the_recorded_verdict_of_a_claim() {
    let s = Stage::fake("potential-recorded");
    let model = steps();
    s.place_generated(&model, "echo sat");
    rerun_with(&s, &plan(&[&model], vec![claim("p1")]));
    let out = s.assert_unproved("性質が 1 つ", &["p1"]);
    assert_eq!(
        out["properties"][0]["verdict"],
        json!(["実行失敗"]),
        "{out}"
    );

    let (s, _) = two_claims("potential-one-failed", "echo sat");
    assert_eq!(s.record(PASSES_CHECK)["verdict"], json!("成功"));
    let out = s.assert_unproved("片方だけ成功", &["p1"]);
    assert_eq!(
        out["properties"][0]["verdict"],
        json!(["実行失敗"]),
        "{out}"
    );
}

/// z3 が無くて始められなかった記録は、欠けた記録ではなく 未実行 として読む。
#[test]
fn a_claim_not_run_without_z3_is_recorded_and_not_missing() {
    let s = Stage::fake("potential-no-z3");
    let model = steps();
    s.place_generated(&model, "echo unsat");
    s.put_plan(&plan(&[&model], vec![claim("p1")]));
    let out = s.without_z3().run(json!({}));
    assert_not_started("z3 が無い", &s, &out, &["未実行"]);
}

/// 始められなかった候補の検査は、検証器が動いたしるしの `proof` を持たず、理由を残し、証明に数えない。
/// `verdicts` は p1 の判定。
fn assert_not_started(label: &str, s: &Stage, out: &Value, verdicts: &[&str]) {
    let executed = entry(out, "executed", STEPS_CHECK).unwrap_or_else(|| panic!("{label}: {out}"));
    assert!(executed["not_started_reason"].is_string(), "{label}: {out}");
    assert_eq!(executed["proof"], Value::Null, "{label}: {out}");
    let record = s.record(STEPS_CHECK);
    assert_eq!(record["verdict"], json!("未実行"), "{label}: {record}");
    assert_eq!(record["end"]["started"], json!(false), "{label}: {record}");
    assert_eq!(record["proof"], Value::Null, "{label}: {record}");
    let out = s.assert_unproved(label, &["p1"]);
    assert_eq!(out["missing_checks"], json!([]), "{label}: {out}");
    let verdict = &out["properties"][0]["verdict"];
    assert_eq!(*verdict, json!(verdicts), "{label}: {out}");
}

/// 始められなかった候補の検査を、force なしの次の実行が流して証明する。
fn assert_proved_next(label: &str, s: &Stage) {
    let out = s.run(json!({}));
    assert!(
        entry(&out, "executed", STEPS_CHECK).is_some(),
        "{label}: {out}"
    );
    assert_eq!(
        proof_pair(&s.record(STEPS_CHECK)),
        ("成功", "proved"),
        "{label}"
    );
    s.assert_verified(label, &["p1"]);
}

#[test]
fn a_claim_not_started_for_the_budget_has_no_proof_and_runs_next_time() {
    let s = Stage::fake("potential-no-budget");
    let model = steps();
    s.place_generated(&model, "echo unsat");
    s.put_plan(&plan(&[&model], vec![claim("p1")]));
    let out = s.run(json!({ "budget_seconds": 0 }));
    assert_not_started("依頼元の期限", &s, &out, &["未実行"]);
    assert_proved_next("依頼元の期限", &s);
}

#[test]
fn a_claim_not_started_for_its_dependency_has_no_proof_and_runs_next_time() {
    let s = Stage::fake("potential-failed-dependency");
    let model = steps();
    s.place_generated(&model, "echo unsat");
    let mut plan = plan(&[&model], vec![claim("p1")]);
    let before = json!({ "id": "before", "kind": "contract", "target_id": "K1",
        "model_id": "steps", "inventory_property_ids": ["p1"],
        "input_refs": ["q/before.smt2"], "expected": "unsat",
        "tool_time_limit_seconds": 30, "depends_on": [] });
    push(&mut plan["checks"], before);
    check_mut(&mut plan, STEPS_CHECK)["depends_on"] = json!(["before"]);
    s.put_plan(&plan);
    let depend_on = |query: &str, reply: &str| {
        s.put("q/before.smt2", query);
        s.answer(query, reply);
    };
    depend_on("; broken\n(check-sat)\n", "echo sat");
    let out = s.run(json!({}));
    // 依存先の契約も p1 に当たるので、その反例も加わる
    assert_not_started("依存先の失敗", &s, &out, &["反例", "未実行"]);
    depend_on("; fixed\n(check-sat)\n", "echo unsat");
    assert_proved_next("依存先の失敗", &s);
}

/// どの性質の主張か分からないモデルは、検査で得たどの成功も止める。
#[test]
fn a_claim_without_an_inventory_property_stops_every_success() {
    let (s, mut plan) = two_properties("potential-unnamed");
    s.put_model(&edited(steps(), |m| {
        remove(property(m), "inventory_property_ids")
    }));
    drop_check(&mut plan, STEPS_CHECK);
    plan["selection"] = json!([claim("p2")]);
    let sanity = plan["sanity"].as_array_mut().unwrap();
    sanity.retain(|x| x["model_property_id"] != "steps.p");
    rerun_with(&s, &plan);
    assert_eq!(s.record(PASSES_CHECK)["verdict"], json!("成功"));
    let out = s.aggregate(&[("p2", &["成功"])]);
    assert_eq!(out["properties"][0]["verdict"], json!(["未実行"]), "{out}");
    assert_eq!(out["status"], json!("停止"), "{out}");
}

#[test]
fn aggregate_cannot_compare_with_a_broken_model() {
    let (s, _) = proved_steps("potential-broken-model");
    s.put(
        "out/models/broken.json",
        &json!({ "payload": { "model_id": "broken" } }).to_string(),
    );
    assert_input_error_value("aggregate", &s.aggregate_input(&[("p1", &["成功"])]));
    let out = s.aggregate(&[("p1", &[])]);
    assert_eq!(out["missing_checks"], Value::Null, "{out}");
    assert_eq!(out["unproved_certificates"], Value::Null, "{out}");
    assert_eq!(out["status"], json!("停止"), "{out}");
}

// ---- 変異 ----

/// 遷移を変えたモデルから作った query を変異にし、違反を検出する。
fn assert_mutation_is_detected(s: &Stage) {
    let model = steps();
    s.place_proved(&model);
    // 分割が 3 つまで増えると、b の係数 3 では足りない
    let mutated = obligation_query(&edited(steps(), |m| {
        swap(
            &mut transition(m, "divide")["guard"],
            "(<= e 2)",
            "(<= e 3)",
        );
    }));
    s.put("q/mutated.smt2", &mutated);
    if s.is_fake() {
        s.answer(&mutated, "echo sat");
    }
    let mut plan = plan(&[&model], vec![claim("p1")]);
    plan["mutations"] = json!([{ "id": "mut-divide", "property_id": "steps.p",
        "detector_check_id": STEPS_CHECK, "mutation_ref": "q/mutated.smt2",
        "expected_violation": "sat" }]);
    let files = json!({ "q/steps.smt2": obligation_query(&model),
        "q/steps-initial.smt2": initial_query(&model), "q/mutated.smt2": mutated });
    let checked = check_plan(&model, &plan, files);
    assert_eq!(checked["ok"], json!(true), "{checked}");

    rerun_with(s, &plan);
    assert_eq!(s.record("mut-divide")["verdict"], json!("成功"));
    s.assert_verified("変異あり", &["p1"]);
    let out = s.aggregate(&[("p1", &["成功"])]);
    assert_eq!(
        out["properties"][0]["detection"],
        json!({ "status": "検出を確認", "mutation_ids": ["mut-divide"] })
    );
}

#[test]
fn a_mutated_transition_confirms_the_detection() {
    assert_mutation_is_detected(&Stage::fake("potential-mutation"));
}

#[test]
fn real_z3_detects_a_mutated_transition() {
    if let Some(z3) = real_z3_or_skip("potential: 変異") {
        assert_mutation_is_detected(&Stage::real("potential-real-mutation", &z3));
    }
}

// ---- Lean・Isabelle の証明 ----

fn lean_facts() -> Value {
    json!({ "kind": "quantity_bound", "state_space": "unbounded", "certificate": "potential",
        "smt_expressible": false })
}

fn proof_claim(facts: Value, tool: &str, formalism: &str, code: &str) -> Value {
    json!({ "property_id": "p1", "facts": facts,
        "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": tool }],
        "chosen": { "tool": tool, "formalism": formalism, "guarantee": "無界の証明",
            "reason_code": code, "reason": "全ての大きさで成り立つことを示す" } })
}

/// 契約の payload を書き換える。
fn edit_contract(dir: &Path, rel: &str, f: impl FnOnce(&mut Value)) {
    let path = dir.join(rel);
    let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    f(&mut doc["payload"]);
    fs::write(path, doc.to_string()).unwrap();
}

/// 証明した検査 `id` は検証済みのまま、記録の指紋が今の入力と違えば数えない。
fn assert_counts_only_the_current_proof(s: &Stage, id: &str) {
    assert_eq!(proof_pair(&s.record(id)), ("成功", "proved"));
    s.assert_verified(id, &["p1"]);
    s.edit_record(id, old_records()[1].1);
    s.assert_unproved(id, &["p1"]);
}

/// p1 を主張する Lean の定理と、それを確かめる検査。計画は `checked` の性質を確かめると書き、それぞれの証明を選ぶ。
fn proved_lean(label: &str, checked: &[&str]) -> Stage {
    let lean = LeanStage::new(label, vec![Example::proved("goal")]);
    edit_contract(&lean.dir, "out/models/m1.json", |m| {
        property(m)["facts"] = lean_facts();
        property(m)["inventory_property_ids"] = json!(["p1"]);
    });
    let selection: Vec<Value> = checked
        .iter()
        .map(|p| {
            let mut s = proof_claim(lean_facts(), "lean", "lean4", "certificate-lean");
            s["property_id"] = json!(p);
            s
        })
        .collect();
    edit_contract(&lean.dir, "out/plan.json", |p| {
        p["selection"] = json!(selection);
        p["checks"][0]["inventory_property_ids"] = json!(checked);
    });
    lean.run(&lean.direct(common::lean::VERSION));
    Stage::of_dir(&lean.dir)
}

#[test]
fn a_lean_proof_of_a_claim_stays_verified() {
    let s = proved_lean("potential-lean", &["p1"]);
    assert_counts_only_the_current_proof(&s, "prop-goal");
}

/// 定理が証明されても、モデルが主張しない性質の証明には数えない。
#[test]
fn a_lean_proof_does_not_prove_a_property_its_model_does_not_claim() {
    let s = proved_lean("potential-lean-borrowed", &["p1", "p2"]);
    assert_eq!(proof_pair(&s.record("prop-goal")), ("成功", "proved"));
    s.assert_unproved("別の性質を足す", &["p1", "p2"]);
}

#[test]
fn an_isabelle_proof_of_a_claim_stays_verified() {
    let fixture = |name: &str| {
        let path = Path::new(MANIFEST_DIR).join("tests/fixtures/isabelle");
        fs::read_to_string(path.join(name)).unwrap()
    };
    let case = Case {
        session: "Loom_Reach".into(),
        main: "Loom_Reach".into(),
        theorem: "reach_even".into(),
        statement: r#""n \<in> reach \<Longrightarrow> even n""#.into(),
        files: ["ROOT", "Loom_Reach_Def.thy", "Loom_Reach.thy"]
            .map(|n| (n.to_string(), fixture(n)))
            .into(),
        limit: 60,
    };
    let dir = temp_path("potential-isabelle");
    fs::create_dir_all(&dir).unwrap();
    let dir = dir.canonicalize().unwrap();
    case.write(&dir);
    let facts = json!({ "kind": "inductive_property", "state_space": "unbounded",
        "certificate": "inductive_invariant", "smt_expressible": true });
    let selection = proof_claim(
        facts.clone(),
        "isabelle",
        "isabelle-hol",
        "inductive-isabelle",
    );
    edit_contract(&dir, "out/models/m1.json", |m| {
        property(m)["facts"] = facts;
        property(m)["inventory_property_ids"] = json!(["p1"]);
    });
    edit_contract(&dir, "out/plan.json", |p| {
        p["selection"] = json!([selection]);
        p["checks"][0]["inventory_property_ids"] = json!(["p1"]);
    });
    let path = fake_isabelle(&dir, "receipt proved");
    let input = json!({ "state_dir": dir, "now": "2026-12-24T00:00:01Z" });
    let out = run_env(&["run-checks"], &input.to_string(), &[("PATH", &path)]);
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
    let out: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&out, "RunChecksOutput");
    assert_counts_only_the_current_proof(&Stage::of_dir(&dir), "c1");
}
