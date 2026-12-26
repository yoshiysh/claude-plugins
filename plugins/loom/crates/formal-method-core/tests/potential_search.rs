//! #477: `find-potential` は線形のポテンシャルの候補か、候補が無い理由を返す。
//! 候補の合否は決めない。誤った候補が `検証済み` にならないことは、`run-checks` と `aggregate` まで通して確かめる。
//! 実物の z3 のテストは `LOOM_REQUIRE_CONTAINER=1` のときだけ流す。
#![cfg(unix)]
mod common;
#[allow(dead_code)]
#[path = "common/potential.rs"]
mod potential;

use common::container::{Envs, absent, call_with, real_image};
use common::{assert_conforms, assert_input_error_value, call};
use potential::*;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const PASSES_LOW: &str = "(<= pass (- (* 4 (+ 1 contN)) 1))";
const STEPS_LOW: &str = "(<= k (+ U0 (* 3 B) (* 2 A) C))";
/// 答えを待つ余地を残した、返答を試すだけの上限。
const LIMIT: u64 = 30;

// ---- 補助 ----

fn bound(model: &Value) -> String {
    let bound = &model["properties"][0]["potential"]["bound"];
    bound.as_str().unwrap().into()
}

/// 候補を探す前のモデル。検査しない query の欄も持たない。
fn before_search(model: &Value) -> Value {
    edited(model.clone(), |m| {
        for key in ["potential", "query_ref", "clauses", "sanity"] {
            remove(property(m), key);
        }
        property(m)["facts"]["certificate"] = json!("none");
    })
}

fn search_input(model: &Value, bound: &str) -> Value {
    json!({ "model": before_search(model), "bound": bound, "time_limit_seconds": LIMIT })
}

fn search(input: &Value, envs: &Envs) -> Value {
    call_with("find-potential", input, envs, "FindPotentialOutput")
}

/// 見つかった候補。
fn found(input: &Value, envs: &Envs) -> Value {
    let out = search(input, envs);
    assert_eq!(out["reason"], Value::Null, "{out}");
    assert_conforms(&out["potential"], "PotentialProof");
    assert_eq!(out["potential"]["bound"], input["bound"], "{out}");
    out["potential"].clone()
}

fn assert_not_found(label: &str, input: &Value, envs: &Envs, reason: &str) {
    let out = search(input, envs);
    assert_eq!(out["reason"], json!(reason), "{label}: {out}");
    assert_eq!(out["potential"], Value::Null, "{label}: {out}");
    let detail = out["detail"].as_str().unwrap();
    assert!(!detail.trim().is_empty(), "{label}: {out}");
}

fn with_candidate(model: &Value, candidate: Value) -> Value {
    edited(model.clone(), |m| *potential(m) = candidate)
}

/// 宣言された実数の全てに `value` を答える、偽の z3 の返答。
fn every_real_is(value: &str) -> String {
    format!(
        "echo sat; echo '('; printf '%s\\n' \"$INPUT\" | /usr/bin/tr ')' '\\n' | \
         /usr/bin/sed -n 's|.*(declare-const \\([^ ]*\\) Real$|(define-fun \\1 () Real {value})|p'; \
         echo ')'"
    )
}

/// 係数と offset の全てに `value` を答える偽の z3 が返させる候補。
fn found_with_every_real(model: &Value, value: &str) -> Value {
    let s = Stage::fake("search-reals");
    s.auxiliary(&every_real_is(value));
    found(&search_input(model, &bound(model)), &s.envs)
}

fn offsets(candidate: &Value) -> Vec<(&str, i64)> {
    let all = candidate["offsets"].as_array().unwrap().iter();
    all.map(|o| (o["state"].as_str().unwrap(), o["offset"].as_i64().unwrap()))
        .collect()
}

fn selected_reason(model: &Value) -> Value {
    let mut facts = model["properties"][0]["facts"].clone();
    facts["id"] = json!("p1");
    let out = call("select-method", &json!({ "properties": [facts] }));
    out["selections"][0]["reason_code"].clone()
}

// ---- モデル ----

/// steps の状態を、日本語と空白を含む名前にしたもの。
fn renamed_steps() -> Value {
    let text = steps().to_string().replace("\"Running\"", "\"実行 中\"");
    serde_json::from_str(&text).unwrap()
}

/// パス数のモデルで、ゲート数の上界を示す。
fn gates() -> Value {
    edited(passes(), |m| {
        potential(m)["bound"] = json!("(<= gates (+ 7 (* 3 contN)))")
    })
}

/// 状態が 1 つで、変数 x とほかの 1 つを持つモデル。候補は持たせない（`potential` は上界だけ）。
fn one_state(other: &str, initial: &str, step: Value, bound: &str) -> Value {
    edited(steps(), |m| {
        m["state_machine"] = json!({ "states": ["S"], "events": ["go"], "initial": "S",
            "variables": [{ "id": "x", "sort": "Int" }, { "id": other, "sort": "Int" },
                { "id": "N", "sort": "Int" }],
            "inputs": [], "initial_condition": initial, "forbidden": [],
            "transitions": [{ "id": "go", "from": "S", "to": "S", "event": "go",
                "guard": step["guard"], "updates": step["updates"] }] });
        *potential(m) = json!({ "bound": bound });
    })
}

/// x を 2 減らすごとに k が 1 増える。不変条件は `k + x/2 <= N` だけなので、係数は整数に直さないと書けない。
fn halving() -> Value {
    one_state(
        "k",
        "(and (= k 0) (>= N 0) (= x (* 2 N)))",
        json!({ "guard": "(>= x 2)", "updates": [{ "var": "x", "term": "(- x 2)" },
            { "var": "k", "term": "(+ k 1)" }] }),
        "(<= k N)",
    )
}

/// x に y を写す。`x <= 10` は `y <= 10` と一緒でなければ保たれない。
fn two_inequalities() -> Value {
    one_state(
        "y",
        "(and (= x 0) (<= y 10) (= N 0))",
        json!({ "guard": "true", "updates": [{ "var": "x", "term": "y" }] }),
        "(<= x 10)",
    )
}

// ---- 見つかる・見つからない（実物の z3） ----

#[test]
fn real_z3_verifies_a_found_candidate_from_the_selection_to_the_aggregate() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    for (label, model) in [
        ("手数", steps()),
        ("パス数", passes()),
        ("ゲート数", gates()),
        ("日本語の状態名", renamed_steps()),
        ("分数の係数", halving()),
    ] {
        let reason = selected_reason(&before_search(&model));
        assert_eq!(reason, json!("bound-needs-certificate"), "{label}");
        let candidate = found(&search_input(&model, &bound(&model)), &z3.envs);
        let model = with_candidate(&model, candidate);
        assert_eq!(selected_reason(&model), json!("certificate-smt"), "{label}");

        let checked = check_model(
            &model,
            json!({ query_ref(&model): obligation_query(&model) }),
        );
        assert_eq!(checked["ok"], json!(true), "{label}: {checked}");
        let s = Stage::real("search-pipeline", &z3);
        s.place_proved(&model);
        s.put_plan(&plan(&[&model], vec![claim("p1")]));
        s.run(json!({}));
        let record = s.record(&check_id(&model));
        assert_eq!(
            record["proof"]["result"],
            json!("proved"),
            "{label}: {record}"
        );
        s.assert_verified(label, &["p1"]);
    }
}

#[test]
fn real_z3_finds_no_candidate_for_a_bound_this_search_cannot_show() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let two = two_inequalities();
    for (label, model, bound) in [
        ("手数の上界が 1 小さい", steps(), STEPS_LOW.to_string()),
        ("パス数の上界が 1 小さい", passes(), PASSES_LOW.to_string()),
        ("2 本の不等式が要る", two.clone(), bound(&two)),
    ] {
        assert_not_found(
            label,
            &search_input(&model, &bound),
            &z3.envs,
            "no-candidate",
        );
    }
}

// ---- z3 の答えの読み方（偽の z3） ----

#[test]
fn an_answer_without_a_candidate_becomes_its_reason() {
    let huge = every_real_is(&format!("{}.0", "9".repeat(60)));
    for (label, reply, reason) in [
        ("unsat", "echo unsat", "no-candidate"),
        ("timeout", "echo timeout", "time-limit"),
        ("unknown", "echo unknown", "no-answer"),
        ("異常終了", "exit 3", "no-answer"),
        ("答えでない出力", "echo hello", "no-answer"),
        (
            "途中で切れたモデル",
            "echo sat; echo '((define-fun'",
            "no-answer",
        ),
        ("桁あふれ", huge.as_str(), "no-answer"),
    ] {
        let s = Stage::fake("search-reason");
        s.auxiliary(reply);
        let model = steps();
        let input = search_input(&model, &bound(&model));
        assert_not_found(label, &input, &s.envs, reason);
    }
}

#[test]
fn a_silent_z3_is_stopped_at_the_time_limit() {
    let mut s = Stage::fake("search-silent");
    s.auxiliary("/bin/sleep 60");
    s.tune(|rt| rt.set("entry_limit", "1"));
    let model = steps();
    let mut input = search_input(&model, &bound(&model));
    input["time_limit_seconds"] = json!(1);
    let started = Instant::now();
    assert_not_found("応答しない z3", &input, &s.envs, "time-limit");
    let elapsed = started.elapsed();
    assert!(elapsed < Duration::from_secs(20), "{elapsed:?}");
    s.runtime().assert_settled("応答しない z3");
}

/// 探索の上限は道具の時間だけに掛かる。コンテナの起動が上限より長くても、答えを待つ。
#[test]
fn a_slow_start_is_not_charged_to_the_search() {
    let mut s = Stage::fake("search-slow-start");
    s.auxiliary("echo unsat");
    s.tune(|rt| rt.set("start_delay_ms", "4500"));
    let model = steps();
    let mut input = search_input(&model, &bound(&model));
    input["time_limit_seconds"] = json!(1);
    assert_not_found("起動が遅い", &input, &s.envs, "no-candidate");
    s.runtime().assert_settled("起動が遅い");
}

/// 実行環境の失敗とメモリ不足では、書かれた答えを受け取らない。
#[test]
fn an_answer_of_a_broken_start_is_not_used() {
    let oom = "at_ms={now}\nexit_code=0\noom_kill=1\ntimed_out=0\npeak_bytes=1\ncpu_ms=1\n";
    for (label, finished) in [("終わりの記録が無い", "none"), ("メモリ不足", oom)] {
        let mut s = Stage::fake("search-broken");
        s.auxiliary("echo unsat");
        s.tune(|rt| rt.set("finished", finished));
        let model = steps();
        let input = search_input(&model, &bound(&model));
        assert_not_found(label, &input, &s.envs, "no-answer");
    }
}

#[test]
fn a_missing_z3_is_reported() {
    let model = steps();
    let input = search_input(&model, &bound(&model));
    let mut s = Stage::fake("search-missing");
    s.tune(|rt| rt.set("image", "missing"));
    assert_not_found("z3 の image が無い", &input, &s.envs, "tool-unavailable");
    let none = absent(&s.dir);
    assert_not_found("実行環境が無い", &input, &none, "tool-unavailable");
}

/// z3 が答える分数は、比を保った整数にする。どの答えも同じ値なので、直した後の offset も全て等しい。
#[test]
fn a_fractional_answer_becomes_an_integer_candidate() {
    for (value, offset) in [("(/ 1.0 2.0)", 1), ("(- 0.5)", -1)] {
        let base = renamed_steps();
        let candidate = found_with_every_real(&base, value);
        let want = ["実行 中", "Done", "Halted"].map(|s| (s, offset));
        assert_eq!(offsets(&candidate), want, "{value}: {candidate}");
        let model = with_candidate(&base, candidate);
        let checked = check_model(
            &model,
            json!({ query_ref(&model): obligation_query(&model) }),
        );
        assert_eq!(checked["ok"], json!(true), "{value}: {checked}");
    }
}

// ---- 入力 ----

#[test]
fn a_form_outside_the_scope_is_refused_without_z3() {
    type Edit = fn(&mut Value);
    let rows: [(&str, Edit); 7] = [
        ("変数どうしの積", |m| {
            transition(m, "halt")["guard"] = json!("(>= (* u d) 0)")
        }),
        ("or", |m| {
            transition(m, "halt")["guard"] = json!("(or (>= u 0) (>= d 0))")
        }),
        ("配列", |m| {
            transition(m, "halt")["guard"] = json!("(>= (select u 0) 0)")
        }),
        ("sort が Real", |m| {
            m["state_machine"]["variables"][0]["sort"] = json!("Real")
        }),
        ("guard が無い", |m| {
            remove(transition(m, "halt"), "guard")
        }),
        ("上界が等式", |m| {
            potential(m)["bound"] = json!("(= k U0)")
        }),
        ("上界に宣言の無い記号", |m| {
            potential(m)["bound"] = json!("(<= k zz)")
        }),
    ];
    let s = Stage::fake("search-form");
    for (label, edit) in rows {
        let model = edited(steps(), edit);
        let input = search_input(&model, &bound(&model));
        assert_not_found(label, &input, &s.envs, "unsupported-form");
        assert!(s.runtime().starts().is_empty(), "{label}: z3 を起動した");
    }
}

#[test]
fn the_time_limit_is_one_to_sixty_seconds() {
    let s = Stage::fake("search-limit");
    s.auxiliary("echo unsat");
    let model = steps();
    let with_limit = |limit: Option<u64>| {
        let mut input = search_input(&model, &bound(&model));
        match limit {
            Some(n) => input["time_limit_seconds"] = json!(n),
            None => remove(&mut input, "time_limit_seconds"),
        }
        input
    };
    for (limit, given) in [(Some(1), 1), (Some(60), 60), (None, 60)] {
        s.forget();
        assert_not_found("範囲の中", &with_limit(limit), &s.envs, "no-candidate");
        assert_eq!(s.time_limits(), [given], "{limit:?}");
    }
    for limit in [0, 61] {
        assert_input_error_value("find-potential", &with_limit(Some(limit)));
    }
}

// ---- 誤った候補 ----

/// 全ての係数と offset を 1 にした、steps の誤った候補。
fn wrong_steps() -> Value {
    let model = steps();
    let candidate = found_with_every_real(&model, "1.0");
    assert!(offsets(&candidate).iter().all(|o| o.1 == 1), "{candidate}");
    with_candidate(&model, candidate)
}

/// 誤った候補は証明の失敗になり、反例にも `検証済み` にもならない。
fn assert_never_verified(s: &Stage, model: &Value) {
    s.put_plan(&plan(&[model], vec![claim("p1")]));
    s.run(json!({}));
    let record = s.record(&check_id(model));
    assert_eq!(record["verdict"], json!("実行失敗"), "{record}");
    assert_eq!(record["proof"]["result"], json!("proof_failed"), "{record}");
    assert_eq!(record["counterexample"], Value::Null, "{record}");
    s.assert_unproved("誤った候補", &["p1"]);
}

#[test]
fn a_wrong_candidate_is_returned_but_never_verified() {
    let model = wrong_steps();
    let s = Stage::fake("search-wrong");
    s.place_generated(&model, "echo sat");
    assert_never_verified(&s, &model);
}

#[test]
fn real_z3_rejects_a_wrong_candidate() {
    let Some(z3) = real_image("z3") else {
        return;
    };
    let model = wrong_steps();
    let s = Stage::real("search-wrong-real", &z3);
    s.place(&model, &obligation_query(&model));
    assert_never_verified(&s, &model);
}

// ---- 候補が無い性質 ----

/// 候補が無い性質は未実行として残り、同じモデルのふつうの性質の検証を妨げない。
#[test]
fn a_property_without_a_candidate_does_not_block_its_neighbour() {
    let facts = before_search(&steps())["properties"][0]["facts"].clone();
    let model = edited(steps(), |m| {
        remove(property(m), "potential");
        property(m)["facts"] = no_claim("p1")["facts"].clone();
        let bound =
            json!({ "id": "steps.bound", "inventory_property_ids": ["p2"], "facts": facts });
        push(&mut m["properties"], bound);
    });
    let s = Stage::fake("search-neighbour");
    s.auxiliary("echo unsat");
    let input = json!({ "model": model, "bound": STEPS_LOW });
    assert_not_found("上界が 1 小さい", &input, &s.envs, "no-candidate");
    s.auxiliary("echo sat");

    let initial = "q/steps-initial.smt2";
    let files = json!({ query_ref(&model): UNRELATED, initial: initial_query(&model) });
    let checked = check_model(&model, files.clone());
    assert_eq!(checked["ok"], json!(true), "{checked}");

    let unselected = json!({ "property_id": "p2", "facts": facts,
        "candidates": [{ "role": "検証器", "name": "z3" }],
        "chosen": { "tool": "none", "reason_code": "bound-needs-certificate",
            "reason": "上界の素材が見つからない" } });
    let plan = plan(&[&model], vec![no_claim("p1"), unselected]);
    let summary = json!({ "id": "steps.p", "model_id": "steps", "inventory_property_ids": ["p1"],
        "query_ref": query_ref(&model), "clause_names": ["obligations"] });
    let checked = call(
        "check-plan",
        &json!({ "plan": plan, "models": [summary], "eligible": ["p1", "p2"],
            "blocked": ["p2"], "property_ids": ["p1", "p2"], "smt_files": files }),
    );
    assert_eq!(checked["ok"], json!(true), "{checked}");

    s.place(&model, UNRELATED);
    s.answer(UNRELATED, "echo unsat");
    s.put_plan(&plan);
    s.run(json!({}));
    let verdict = s.record(&check_id(&model))["verdict"].clone();
    let mut input = s.aggregate_input(&[("p1", &[verdict.as_str().unwrap()]), ("p2", &[])]);
    input["properties"][1]["facts"]["no_suitable_tool"] = json!(true);
    let out = call("aggregate", &input);
    assert_eq!(
        out["properties"][0]["verdict"],
        json!(["検証済み"]),
        "{out}"
    );
    assert_eq!(out["properties"][1]["verdict"], json!(["未実行"]), "{out}");
}
