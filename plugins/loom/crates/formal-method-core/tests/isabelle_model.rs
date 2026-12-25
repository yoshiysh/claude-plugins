//! #431: `isabelle-hol` のモデルと計画の照合。帰納的に定義した到達集合の性質（`fixtures/isabelle/`）を例に、
//! `select-method` → `check-model` → `plan-skeleton` → `check-plan` が同じ対象定理・ROOT・入力版を指すことを確かめる。
//! Isabelle は走らせない（実行は `isabelle_run.rs`）。
mod common;

use common::{assert_conforms, assert_input_error_value, call};
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};

const FILES: [(&str, &str); 3] = [
    ("ROOT", include_str!("fixtures/isabelle/ROOT")),
    (
        "Loom_Reach_Def.thy",
        include_str!("fixtures/isabelle/Loom_Reach_Def.thy"),
    ),
    (
        "Loom_Reach.thy",
        include_str!("fixtures/isabelle/Loom_Reach.thy"),
    ),
];
const MAIN: &str = "Loom_Reach.thy";
const STATEMENT: &str = r#""n \<in> reach \<Longrightarrow> even n""#;

fn at(name: &str) -> String {
    format!("out/models/m1/{name}")
}

fn facts() -> Value {
    json!({ "kind": "inductive_property", "state_space": "unbounded", "certificate": "none", "smt_expressible": false })
}

/// モデルの性質（対象定理と入力版）と、入力の本文。
struct Case {
    property: Value,
    texts: Value,
}

impl Case {
    fn new() -> Self {
        Self::with(|_, text| text.to_string())
    }

    /// 本文を変え、digest も変えた後の本文に合わせる（版は正しく、内容だけが違う例）。
    fn with(edit: impl Fn(&str, &str) -> String) -> Self {
        let mut texts = json!({});
        let mut files = Vec::new();
        for (name, text) in FILES {
            let text = edit(name, text);
            files.push(json!({ "ref": at(name), "digest": sha256_bytes(text.as_bytes()) }));
            texts[at(name)] = json!(text);
        }
        let property = json!({
            "id": "mp1", "inventory_property_ids": ["p1"], "query_ref": at(MAIN), "facts": facts(),
            "isabelle": { "session": "Loom_Reach", "theorem": "reach_even", "statement": STATEMENT, "files": files }
        });
        Self { property, texts }
    }

    fn replace(file: &str, from: &str, to: &str) -> Self {
        Self::with(|name, text| {
            if name != file {
                return text.to_string();
            }
            assert!(text.contains(from), "{file} に {from} が無い");
            text.replace(from, to)
        })
    }

    fn edit(f: impl Fn(&mut Value, &mut Value)) -> Self {
        let mut c = Self::new();
        f(&mut c.property, &mut c.texts);
        c
    }

    fn model_input(&self) -> Value {
        json!({
            "model": { "model_id": "m1", "formalism": "isabelle-hol", "properties": [self.property] },
            "smt_files": self.texts
        })
    }

    /// `select-method` と `plan-skeleton` の出力をそのまま載せた計画。
    fn plan_input(&self) -> Value {
        let mut selected = facts();
        selected["id"] = json!("p1");
        let selections = call("select-method", &json!({ "properties": [selected] }));
        let s = &selections["selections"][0];
        let (query, target) = (&self.property["query_ref"], &self.property["isabelle"]);
        let skeleton = call(
            "plan-skeleton",
            &json!({
                "models": [{ "model_id": "m1", "formalism": s["formalism"], "properties": [{
                    "id": "mp1", "inventory_property_ids": ["p1"], "query_ref": query, "isabelle": target, "sanity": []
                }] }],
                "partitions": null, "excluded_property_ids": [],
                "targets": [{ "target_id": "mp1", "tool_time_limit_seconds": 60, "assumptions": [], "scope": "全ての n" }]
            }),
        );
        assert_conforms(&skeleton, "PlanSkeletonOutput");
        json!({
            "plan": {
                "selection": [{
                    "property_id": "p1",
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "isabelle" }],
                    "chosen": { "tool": s["adapter"], "formalism": s["formalism"], "guarantee": s["guarantee"],
                                "reason_code": s["reason_code"], "reason": "到達集合の帰納で示す" },
                    "facts": facts()
                }],
                "checks": skeleton["checks"], "sanity": [], "mutations": []
            },
            "models": [{ "id": "mp1", "model_id": "m1", "inventory_property_ids": ["p1"],
                         "query_ref": query, "isabelle": target }],
            "eligible": ["p1"], "property_ids": ["p1"], "smt_files": self.texts
        })
    }
}

fn keys(sub: &str, input: &Value) -> Vec<String> {
    let out = call(sub, input);
    let mut keys: Vec<String> = out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(out["ok"], json!(keys.is_empty()));
    keys.sort();
    keys
}

/// モデルと計画の照合の両方で、狙った欠陥だけが出る。
fn assert_only(case: &Case, want: &[&str]) {
    for (sub, input, label) in [
        ("check-model", case.model_input(), "mp1"),
        ("check-plan", case.plan_input(), "prop-mp1"),
    ] {
        let mut want: Vec<String> = want
            .iter()
            .map(|k| format!("isabelle-{k}:{label}"))
            .collect();
        want.sort();
        assert_eq!(keys(sub, &input), want, "{sub}");
    }
}

/// 照合の両方で文法の欠陥だけが出て、その文が `mentions` を全て含む。
fn assert_grammar(case: &Case, mentions: &[&str]) {
    assert_only(case, &["grammar"]);
    for (sub, input) in [
        ("check-model", case.model_input()),
        ("check-plan", case.plan_input()),
    ] {
        let defect = call(sub, &input)["defects"][0].clone();
        assert_eq!(defect["kind"], json!("syntax"), "{sub}");
        let text = defect["text"].as_str().unwrap();
        for m in mentions {
            assert!(text.contains(m), "{sub}: {m} が無い: {text}");
        }
    }
}

#[test]
fn an_inductive_property_passes_from_selection_to_plan() {
    let case = Case::new();
    assert_only(&case, &[]);
    assert_conforms(
        &call("check-model", &case.model_input()),
        "CheckModelOutput",
    );
    let plan = case.plan_input();
    assert_conforms(&plan["plan"]["selection"][0], "PlanSelection");
    let check = &plan["plan"]["checks"][0];
    assert_eq!(check["adapter"], json!("isabelle"));
    // 検査の入力は主の .thy と、残りの files の全て
    assert_eq!(
        check["input_refs"],
        json!([at(MAIN), at("ROOT"), at("Loom_Reach_Def.thy")])
    );
}

#[test]
fn missing_files_are_rejected() {
    for (name, _) in FILES {
        let case = Case::edit(|_, t| {
            t.as_object_mut().unwrap().remove(&at(name));
        });
        assert_only(&case, &[&format!("missing:{}", at(name))]);
    }
    // 契約の files から落とすと、版を照らせないまま使われる入力になる
    let drop = |i: usize| {
        Case::edit(move |p, _| {
            p["isabelle"]["files"].as_array_mut().unwrap().remove(i);
        })
    };
    assert_only(&drop(0), &["root"]);
    assert_only(&drop(1), &["theories", "import:Loom_Reach:Loom_Reach_Def"]);
}

#[test]
fn paths_outside_the_session_directory_are_rejected() {
    for path in [
        "/etc/ROOT",
        "out/models/m1/../m2/ROOT",
        "out/models/m2/ROOT",
        "out/models/m1/sub/ROOT",
        "out/models/m1/sub\\ROOT",
        "out/models/m1/./ROOT",
        "ROOT",
        "out/models/m1/ROOTS",
        "out/models/m1/.thy",
    ] {
        let case = Case::edit(|p, t| {
            t[path] = t[at("ROOT")].clone();
            p["isabelle"]["files"][0]["ref"] = json!(path);
        });
        assert_only(&case, &[&format!("path:{path}"), "root"]);
    }
    // theory の import と ROOT の `in` でも外を指せない
    for import in [
        "\"../Loom_Reach_Def\"",
        "\"$HOME/Loom_Reach_Def\"",
        "\"~/Loom_Reach_Def\"",
    ] {
        let case = Case::replace(MAIN, "imports Loom_Reach_Def", &format!("imports {import}"));
        let name = import.trim_matches('"');
        assert_only(&case, &[&format!("import:Loom_Reach:{name}")]);
    }
    // 外を指す名前の .thy を files に置き、ROOT・見出し・import を揃えても通らない
    // 点を含む名前の import は、他の session の修飾名と読む
    for (stem, import_rejected) in [("$HOME", true), ("..", true), ("~", true), ("A.B", false)] {
        let mut case = Case::with(|name, text| match name {
            "ROOT" => format!("{text}    \"{stem}\"\n"),
            MAIN => text.replace(
                "imports Loom_Reach_Def",
                &format!("imports Loom_Reach_Def \"{stem}\""),
            ),
            _ => text.to_string(),
        });
        let path = at(&format!("{stem}.thy"));
        let text = format!("theory \"{stem}\"\n  imports Main\nbegin\n\nend\n");
        case.property["isabelle"]["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "ref": path, "digest": sha256_bytes(text.as_bytes()) }));
        case.texts[&path] = json!(text);
        let (path, import) = (format!("path:{path}"), format!("import:Loom_Reach:{stem}"));
        let mut want = vec![path.as_str(), "theories"];
        if import_rejected {
            want.push(&import);
        }
        assert_only(&case, &want);
    }
}

/// model_id と、refs・query_ref・本文の場所を全て `id` に揃える（食い違いでは落ちない入力）。
fn relocated(input: &Value, id: &str) -> Value {
    let quoted = json!(id).to_string();
    let text = input
        .to_string()
        .replace(
            "out/models/m1/",
            &format!("out/models/{}/", &quoted[1..quoted.len() - 1]),
        )
        .replace(r#""model_id":"m1""#, &format!(r#""model_id":{quoted}"#));
    assert!(!text.contains("m1/") && !text.contains(r#""m1""#));
    serde_json::from_str(&text).unwrap()
}

#[test]
fn a_model_id_that_is_not_a_single_id_is_rejected_even_when_every_ref_agrees() {
    let case = Case::new();
    let (model, plan) = (case.model_input(), case.plan_input());
    for id in [
        "",
        ".",
        "..",
        "../outside",
        "a/b",
        "/outside",
        "a\\b",
        "..\\outside",
        "a b",
    ] {
        let k = keys("check-model", &relocated(&model, id));
        assert_eq!(k, ["isabelle-model-id:mp1"], "{id:?}");
        let k = keys("check-plan", &relocated(&plan, id));
        assert_eq!(k, ["isabelle-model-id:prop-mp1"], "{id:?}");
    }
    let mut missing = model.clone();
    missing["model"].as_object_mut().unwrap().remove("model_id");
    assert_eq!(keys("check-model", &missing), ["isabelle-model-id:mp1"]);
    // 点を含む id は 1 要素のまま
    for id in ["other", "m1.v2-a_b"] {
        assert!(keys("check-model", &relocated(&model, id)).is_empty());
        assert!(keys("check-plan", &relocated(&plan, id)).is_empty());
    }
}

#[test]
fn a_root_outside_the_accepted_form_is_rejected() {
    let root = FILES[0].1;
    for text in [
        root.replace("= HOL", "in \"../m2\" = HOL"),
        root.replace("= HOL", "= \"../foo\""),
        root.replace("= HOL", "= ../foo"),
        root.replace("= HOL", "= \"..\""),
        root.replace("= HOL", "= \"foo\\bar\""),
        root.replace("= HOL", "= \"$HOME\""),
        root.replace("= HOL", "= \"HOL-Library\""),
        root.replace("theories", "sessions \"HOL-Library\" (* 例 *)\n  theories"),
        root.replace("theories", "sessions \"../foo\"\n  theories"),
        root.replace(
            "theories",
            "sessions \"HOL-Library\" \"foo/bar\"\n  theories",
        ),
        root.replace("theories", "sessions \"..\"\n  theories"),
        root.replace("theories", "directories \"../m2\"\n  theories"),
        root.replace("theories", "options [quick_and_dirty]\n  theories"),
        root.replace("theories", "theories [quick_and_dirty]"),
        format!("{root}\nsession Other = HOL + theories Loom_Reach\n"),
        root.replace("Loom_Reach_Def\n    Loom_Reach\n", ""),
        format!("{root} (* 閉じない"),
        String::new(),
    ] {
        let case = Case::with(|name, t| match name {
            "ROOT" => text.clone(),
            _ => t.to_string(),
        });
        assert_only(&case, &["root"]);
    }
    let case = Case::with(|name, t| match name {
        "ROOT" => format!("(* 例 (* 入れ子 *) *)\n{t}"),
        _ => t.to_string(),
    });
    assert_only(&case, &[]);
}

/// session の名前を変え、主の theory に import を足す。
fn importing(session: &str, import: &str) -> Case {
    let mut case = Case::with(|name, text| match name {
        "ROOT" => text.replace("session Loom_Reach ", &format!("session {session} ")),
        MAIN => text.replace(
            "imports Loom_Reach_Def",
            &format!("imports Loom_Reach_Def {import}"),
        ),
        _ => text.to_string(),
    });
    case.property["isabelle"]["session"] = json!(session);
    case
}

#[test]
fn an_import_qualified_by_the_target_session_is_resolved_in_files() {
    for (session, import, accepted) in [
        ("Loom_Reach", "Loom_Reach.Loom_Reach_Def", true),
        ("Loom_Reach", "Loom_Reach.Extra", false),
        // HOL の theory を指すのは修飾の無い名前だけ
        ("Loom_Reach", "Main", true),
        ("Loom_Reach", "Complex_Main", true),
        ("Loom_Reach", "Pure", true),
        ("Loom_Reach", "Loom_Reach.Main", false),
        ("Loom_Reach", "Loom_Reach.Complex_Main", false),
        ("Loom_Reach", "Loom_Reach.Pure", false),
    ] {
        let case = importing(session, import);
        let rejected = format!("import:Loom_Reach:{import}");
        let want = (!accepted).then_some(rejected.as_str());
        assert_only(&case, want.as_slice());
    }
    // `.` を含む session は参照としては揃っていても、実行に使えない
    let dotted = importing("Loom.Reach", "Loom.Reach.Loom_Reach_Def");
    assert_grammar(&dotted, &["Loom.Reach"]);
    let missing = importing("Loom.Reach", "Loom.Reach.Extra");
    assert_only(&missing, &["import:Loom_Reach:Loom.Reach.Extra"]);
}

#[test]
fn mismatches_between_the_target_the_root_and_the_theories_are_rejected() {
    let set = |key: &'static str, value: &'static str| {
        Case::edit(move |p, _| p["isabelle"][key] = json!(value))
    };
    for (case, want) in [
        (set("session", "Other"), "session"),
        (set("theorem", "reach_odd"), "theorem"),
        (
            set("statement", "\"n \\<in> reach \\<Longrightarrow> odd n\""),
            "statement",
        ),
        // 証明の部分だけを命題として書いても通らない
        (set("statement", "by"), "statement"),
        (
            Case::edit(|p, _| p["query_ref"] = json!(at("ROOT"))),
            "query",
        ),
        (
            Case::replace("ROOT", "    Loom_Reach_Def\n", ""),
            "theories",
        ),
        (
            Case::replace("ROOT", "Loom_Reach_Def", "Loom_Reach_Def Extra"),
            "theories",
        ),
        (
            Case::replace(MAIN, "theory Loom_Reach\n", "theory Other\n"),
            "theory-name:Loom_Reach",
        ),
        (Case::replace(MAIN, "begin", ""), "theory:Loom_Reach"),
        (
            Case::replace(
                MAIN,
                "imports Loom_Reach_Def",
                "imports Loom_Reach_Def Extra",
            ),
            "import:Loom_Reach:Extra",
        ),
        // 命題を強める・仮定を足す
        (
            Case::replace(MAIN, "even n\"", "even n\" if \"n > 0\""),
            "statement",
        ),
        // 同名の宣言が 2 つあると、どちらを照らしたか定まらない
        (
            Case::replace(MAIN, "\nend", "\nlemma reach_even: \"True\" by simp\nend"),
            "theorem",
        ),
        // コメントと文章の中の宣言は定理でない
        (
            Case::replace(
                MAIN,
                "theorem reach_even",
                "(* theorem reach_even: \"x\" *) theorem other",
            ),
            "theorem",
        ),
        (
            Case::replace(
                MAIN,
                "theorem reach_even",
                "text \\<open>theorem reach_even: \"x\"\\<close> theorem other",
            ),
            "theorem",
        ),
    ] {
        assert_only(&case, &[want]);
    }
}

#[test]
fn whitespace_inside_quotes_is_part_of_the_statement() {
    let with = |in_theory: &str, in_target: &str| {
        let mut case = Case::replace(MAIN, STATEMENT, in_theory);
        case.property["isabelle"]["statement"] = json!(in_target);
        case
    };
    for (a, b) in [
        ("\"f ''a  b''\"", "\"f ''a b''\""),
        ("\"f ''a\tb''\"", "\"f ''a b''\""),
        ("\"f ''a\nb''\"", "\"f ''a b''\""),
        ("\"f '' a''\"", "\"f ''a''\""),
        // 名前の末尾の '' は文字列定数の始まりでない
        ("\"x'' = ''a  b''\"", "\"x'' = ''a b''\""),
        ("‹f ''a  b''›", "‹f ''a b''›"),
        ("\\<open>f ''a  b''\\<close>", "\\<open>f ''a b''\\<close>"),
    ] {
        assert_only(&with(a, b), &["statement"]);
        assert_only(&with(b, a), &["statement"]);
        assert_only(&with(a, a), &[]);
    }
}

#[test]
fn whitespace_outside_quotes_and_attributes_are_accepted() {
    let case = Case::replace(
        MAIN,
        "theorem reach_even: \"n",
        "lemma reach_even [simp]:\n  \"n",
    );
    assert_only(&case, &[]);
}

#[test]
fn a_proof_that_starts_without_a_space_ends_the_statement() {
    let mut case = Case::replace(
        MAIN,
        "  by (induct rule: reach.induct) auto",
        "proof-\n  assume \"n \\<in> reach\"\n  then show \"even n\" by (induct rule: reach.induct) auto\nqed",
    );
    assert_grammar(&case, &["`by`", "`apply"]);
    case.property["isabelle"]["statement"] = json!("\"n \\<in> reach \\<Longrightarrow> odd n\"");
    assert_only(&case, &["statement"]);
}

/// 対象定理の命題を、theory と契約の両方で同じものに変える。
fn stating(statement: &str) -> Case {
    let mut case = Case::replace(MAIN, STATEMENT, statement);
    case.property["isabelle"]["statement"] = json!(statement);
    case
}

#[test]
fn a_form_that_run_checks_refuses_is_a_defect_before_the_run() {
    const PROOF: &str = "by (induct rule: reach.induct) auto";
    const DEF: &str = "Loom_Reach_Def.thy";
    for (label, case, mentions) in [
        ("sorry", Case::replace(MAIN, PROOF, "sorry"), vec!["sorry"]),
        (
            "method",
            Case::replace(MAIN, PROOF, "by eval"),
            vec!["`eval`", "auto"],
        ),
        (
            "method argument",
            Case::replace(MAIN, PROOF, "by (induct taking: n)"),
            vec!["taking", "arbitrary"],
        ),
        (
            "attribute",
            Case::replace(MAIN, "reach_even:", "reach_even [code]:"),
            vec!["code", "simp"],
        ),
        (
            "command in another theory",
            Case::replace(DEF, "begin", "begin\nML \\<open>()\\<close>\n"),
            vec![DEF, "`ML`", "definition", "datatype", "lemma"],
        ),
        (
            "symbol in another theory",
            Case::replace(DEF, "0 \\<in> reach", "0 ∈ reach"),
            vec![DEF, "ASCII", "\\<in>"],
        ),
        (
            "import of another session",
            Case::replace(DEF, "imports Main", "imports Main \"HOL-Library.Multiset\""),
            vec!["HOL-Library.Multiset", "Complex_Main"],
        ),
        (
            "long statement",
            stating("fixes n assumes \"n \\<in> reach\" shows \"even n\""),
            vec!["assumes / shows は使えない"],
        ),
        (
            "quantifier inside",
            stating(
                "\"n \\<in> reach \\<Longrightarrow> (\\<And>m. m = m) \\<Longrightarrow> even n\"",
            ),
            vec!["\\<And>", "!!"],
        ),
        (
            "ascii quantifier inside",
            stating("\"n \\<in> reach \\<Longrightarrow> (!!m. m = m) \\<Longrightarrow> even n\""),
            vec!["\\<And>", "!!"],
        ),
    ] {
        println!("{label}");
        assert_grammar(&case, &mentions);
    }
}

#[test]
fn the_grammar_is_read_only_for_the_files_of_a_target_whose_references_agree() {
    // 確定後に変わった本文は、文法より先に版の違いとして返す
    let case = Case::edit(|_, t| {
        let text = t[at(MAIN)].as_str().unwrap().replace("by (", "sorry (");
        t[at(MAIN)] = json!(text);
    });
    assert_only(&case, &[&format!("digest:{}", at(MAIN))]);
    // 別のモデルの本文は、この対象の文法に入らない
    let case = Case::edit(|_, t| {
        t["out/models/m2/Other.thy"] = json!("theory Other imports Main begin ML \"()\" end");
    });
    assert_only(&case, &[]);
}

#[test]
fn contents_that_differ_from_the_recorded_version_are_rejected() {
    for (name, _) in FILES {
        let case = Case::edit(|_, t| {
            let text = t[at(name)].as_str().unwrap().to_string();
            t[at(name)] = json!(format!("{text}\n"));
        });
        assert_only(&case, &[&format!("digest:{}", at(name))]);
    }
}

#[test]
fn a_target_that_breaks_the_contract_is_rejected() {
    let mut inputs = Vec::new();
    for edit in [
        (|p: &mut Value| {
            p.as_object_mut().unwrap().remove("isabelle");
        }) as fn(&mut Value),
        |p| p["isabelle"] = Value::Null,
        |p| p["isabelle"]["theorem"] = json!(""),
        |p| p["isabelle"]["files"][0]["digest"] = json!("sha256:0"),
        |p| p["isabelle"]["extra"] = json!(1),
        |p| {
            p["isabelle"].as_object_mut().unwrap().remove("session");
        },
    ] {
        // 計画の検査は正しいまま、照らす相手（モデルの性質）だけを壊す
        let mut case = Case::new();
        let mut plan = case.plan_input();
        edit(&mut case.property);
        plan["models"][0]["isabelle"] = case.property.get("isabelle").cloned().unwrap_or_default();
        inputs.push(("check-model", case.model_input(), "isabelle-target:mp1"));
        inputs.push(("check-plan", plan, "isabelle-target:prop-mp1"));
    }
    for (sub, input, want) in inputs {
        assert_eq!(keys(sub, &input), [want], "{sub}");
    }
    assert_only(
        &Case::edit(|p, _| {
            let files = p["isabelle"]["files"].as_array_mut().unwrap();
            let first = files[0].clone();
            files.push(first);
        }),
        &[&format!("duplicate:{}", at("ROOT"))],
    );
}

#[test]
fn the_check_must_name_the_selected_adapter_and_every_input() {
    let input = Case::new().plan_input();
    let with = |edit: &dyn Fn(&mut Value)| {
        let mut i = input.clone();
        edit(&mut i);
        keys("check-plan", &i)
    };
    // 入力を落とす・足す
    let dropped = with(&|i| {
        i["plan"]["checks"][0]["input_refs"]
            .as_array_mut()
            .unwrap()
            .pop();
    });
    assert_eq!(dropped, ["isabelle-input:prop-mp1"]);
    let added = with(&|i| {
        i["plan"]["checks"][0]["input_refs"]
            .as_array_mut()
            .unwrap()
            .push(json!("q/x.thy"));
    });
    assert_eq!(added, ["isabelle-input:prop-mp1"]);
    // 別の検証器へ流す
    for other in ["z3", "tlc", "lean"] {
        let k = with(&|i| i["plan"]["checks"][0]["adapter"] = json!(other));
        assert!(k.contains(&"adapter-mismatch:prop-mp1:p1".into()), "{k:?}");
    }
    // 選択理由・手法・保証のどれかが表と違う
    for (field, value) in [
        ("reason_code", "certificate-lean"),
        ("formalism", "lean4"),
        ("guarantee", "範囲を限った検査"),
    ] {
        let k = with(&|i| i["plan"]["selection"][0]["chosen"][field] = json!(value));
        assert!(
            k.iter().any(|x| x == "selection-reason_code:p1"),
            "{field}: {k:?}"
        );
    }
    // sanity は z3 の SMT だけ
    let k = with(&|i| {
        i["plan"]["sanity"] = json!([{ "id": "s1", "model_property_id": "mp1", "input_refs": [at(MAIN)],
            "expected": "sat", "tool_time_limit_seconds": 30 }]);
    });
    assert!(k.contains(&"sanity-adapter:s1".into()), "{k:?}");
}

#[test]
fn facts_and_formalism_must_agree() {
    // 事実が lean4 を指す性質を isabelle-hol のモデルに置く
    let case = Case::edit(|p, _| p["facts"]["kind"] = json!("parametric_generality"));
    assert_eq!(
        keys("check-model", &case.model_input()),
        ["formalism-mismatch:mp1"]
    );
    // 帰納的性質を他の手法のモデルに置く
    for other in ["smt-lib", "tla+", "lean4"] {
        let mut input = Case::new().model_input();
        input["model"]["formalism"] = json!(other);
        let k = keys("check-model", &input);
        assert!(
            k.contains(&"formalism-mismatch:mp1".into()),
            "{other}: {k:?}"
        );
    }
}

/// 無界の証明を主張する性質は、素材が無くても、どの inventory の性質の証明かを書く。
#[test]
fn a_claiming_property_must_name_its_inventory_properties() {
    fn remove(p: &mut Value, key: &str) {
        p.as_object_mut().unwrap().remove(key);
    }
    type Edit = fn(&mut Value);
    let rows: [(&str, Edit, &[&str]); 5] = [
        ("欄がある", |_| {}, &[]),
        (
            "欄が無い",
            |p| remove(p, "inventory_property_ids"),
            &["obligation-property:mp1"],
        ),
        (
            "欄が空",
            |p| p["inventory_property_ids"] = json!([]),
            &["obligation-property:mp1"],
        ),
        (
            "主張せず、欄も無い",
            |p| {
                remove(p, "facts");
                remove(p, "inventory_property_ids");
            },
            &[],
        ),
        // 素材の申告を直してから照らす
        (
            "素材を読めず、欄も無い",
            |p| {
                remove(&mut p["facts"], "certificate");
                remove(p, "inventory_property_ids");
            },
            &["certificate-unreadable:mp1"],
        ),
    ];
    for (label, edit, want) in rows {
        let case = Case::edit(|p, _| edit(p));
        assert_eq!(keys("check-model", &case.model_input()), want, "{label}");
    }
}

#[test]
fn a_duplicated_property_id_is_reported_once_in_every_formalism() {
    for formalism in ["isabelle-hol", "lean4", "smt-lib", "tla+"] {
        let mut case = Case::new();
        // 手法との食い違いを混ぜない。無界の証明を主張しないので、どの性質の証明かも要らない
        let property = case.property.as_object_mut().unwrap();
        property.remove("facts");
        property.remove("inventory_property_ids");
        match formalism {
            "smt-lib" => {
                case.property["query_ref"] = json!("q/p.smt2");
                case.texts["q/p.smt2"] = json!("(assert (! true :named a))\n(check-sat)\n");
            }
            "tla+" => {
                case.property["query_ref"] = json!("q/Spec.tla");
                case.property["config_ref"] = json!("q/Spec.cfg");
                case.property["tla_property"] = json!("Inv");
                case.texts["q/Spec.tla"] = json!(
                    "---- MODULE Spec ----\nVARIABLE x\nSpec == x = 0 /\\ [][x' = x]_x\nInv == x = 0\n====\n"
                );
                case.texts["q/Spec.cfg"] = json!("SPECIFICATION Spec\nINVARIANT Inv\n");
            }
            "lean4" => {
                case.property["query_ref"] = json!("q/Goal.lean");
                case.property["lean_theorem"] = json!("goal");
                case.texts["q/Goal.lean"] = json!("theorem goal : 1 = 1 := rfl\n");
                case.texts["q/lean-toolchain"] = json!("leanprover/lean4:v4.36.0\n");
            }
            _ => {}
        }
        let mut input = case.model_input();
        input["model"]["formalism"] = json!(formalism);
        assert!(keys("check-model", &input).is_empty(), "{formalism}");
        input["model"]["properties"] = json!([case.property, case.property]);
        assert_eq!(
            keys("check-model", &input),
            ["model-prop-dup:mp1"],
            "{formalism}"
        );
    }
}

#[test]
fn a_model_does_not_mix_isabelle_with_other_formalisms() {
    let p = |id: &str, f: &str| json!({ "id": id, "source_ids": ["s1"], "formalizable": true, "formalism": f });
    let out = call(
        "partition-models",
        &json!({ "properties": [p("a", "isabelle-hol"), p("b", "lean4"), p("c", "isabelle-hol")], "previous": [] }),
    );
    let mut groups: Vec<Value> = out["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["property_ids"].clone())
        .collect();
    groups.sort_by_key(Value::to_string);
    assert_eq!(groups, [json!(["a", "c"]), json!(["b"])]);
    assert_input_error_value(
        "partition-models",
        &json!({ "properties": [p("a", "isabelle")], "previous": [] }),
    );
}
