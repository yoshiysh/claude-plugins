//! #383: `check-model` が `tla+` のモデルを SMT として読まず、TLA+ の静的な食い違いと、
//! 選定の事実とモデルの手法の食い違いを実行の前に見つける。
//! #390: 性質の `tla_property` と、cfg が TLC に検査させる名前がちょうど一致することを照らす。
mod common;

use common::{assert_conforms, call};
use serde_json::{Value, json};

const SPEC: &str = "---- MODULE Spec ----\nEXTENDS Naturals\nVARIABLE x\nInit == x = 0\nNext == x' = (x + 1) % 3\nSpec == Init /\\ [][Next]_x\nInv == x \\in 0..2\nOther == x < 3\nTriv == TRUE\nLive == <>(x = 2)\n====\n";
const CFG: &str = "SPECIFICATION Spec\nINVARIANT Inv\n";

fn input(tla: &str, cfg: &str, tla_property: &str) -> Value {
    json!({
        "model": { "model_id": "m1", "formalism": "tla+", "properties": [
            { "id": "p1", "query_ref": "q/Spec.tla", "config_ref": "q/Spec.cfg", "tla_property": tla_property }
        ] },
        "smt_files": { "q/Spec.tla": tla, "q/Spec.cfg": cfg }
    })
}

fn keys(out: &Value) -> Vec<String> {
    out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["key"].as_str().unwrap().to_string())
        .collect()
}

/// 各行の欠陥の key（末尾の `:p1` を除く）が、順序によらず期待とちょうど一致する。
/// 落ちた行を全て示すため、最後にまとめて判定する。
fn assert_defects<L: std::fmt::Display>(rows: Vec<(L, Value, &[&str])>) {
    let mut wrong = Vec::new();
    for (label, input, want) in rows {
        let out = call("check-model", &input);
        assert_conforms(&out, "CheckModelOutput");
        let mut got = keys(&out);
        let mut want: Vec<String> = want.iter().map(|k| format!("{k}:p1")).collect();
        got.sort();
        want.sort();
        if got != want || out["ok"] != json!(want.is_empty()) {
            wrong.push(format!(
                "{label}\n    期待 {want:?}\n    実際 {got:?}（ok: {}）",
                out["ok"]
            ));
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

#[test]
fn a_well_formed_tla_model_has_no_defect_and_is_not_read_as_smt() {
    let out = call("check-model", &input(SPEC, CFG, "Inv"));
    assert_conforms(&out, "CheckModelOutput");
    assert!(keys(&out).is_empty(), "{:?}", keys(&out));
    assert!(out["smt_bad"].as_object().unwrap().is_empty());
}

#[test]
fn tla_static_mismatches_are_defects() {
    let mut no_cfg = input(SPEC, CFG, "Inv");
    no_cfg["smt_files"]
        .as_object_mut()
        .unwrap()
        .remove("q/Spec.cfg");
    let other_module = SPEC.replace("MODULE Spec", "MODULE Other");
    let unterminated = SPEC.trim_end().trim_end_matches('=');
    assert_defects(vec![
        (
            "MODULE 名がファイル名と違う",
            input(&other_module, CFG, "Inv"),
            &["tla-module-name"],
        ),
        (
            "終端が無い",
            input(unterminated, CFG, "Inv"),
            &["tla-terminator"],
        ),
        (
            "宣言した名前が .tla に無い",
            input(SPEC, "SPECIFICATION Spec\nINVARIANT Nope\n", "Nope"),
            &["tla-undefined:Nope"],
        ),
        (
            "SPECIFICATION も INIT+NEXT も無い",
            input(SPEC, "INVARIANT Inv\n", "Inv"),
            &["tla-cfg-spec"],
        ),
        (
            "検査する性質が無い",
            input(SPEC, "SPECIFICATION Spec\n", "Inv"),
            &["tla-cfg-property"],
        ),
        ("cfg が無い", no_cfg, &["config-missing"]),
    ]);
}

/// `SPECIFICATION Spec` の後に `rest` を続けた cfg を、宣言した名前 `declared` と照らす。
fn checked(rest: &str, declared: &str) -> Value {
    input(SPEC, &format!("SPECIFICATION Spec\n{rest}\n"), declared)
}

#[test]
fn the_names_checked_by_the_cfg_are_exactly_the_declared_property() {
    let rows: [(&str, &str, &[&str]); 13] = [
        ("INVARIANT Inv", "Inv", &[]),
        ("INVARIANTS\n  Inv", "Inv", &[]),
        ("PROPERTY Live", "Live", &[]),
        ("PROPERTIES Live", "Live", &[]),
        ("INVARIANT Inv CHECK_DEADLOCK FALSE", "Inv", &[]),
        ("CHECK_DEADLOCK FALSE INVARIANT Inv", "Inv", &[]),
        ("INVARIANT Inv\nINVARIANT Inv", "Inv", &[]),
        // 定義済みの別の名前だけを検査する。違反しても、しなくても、この性質の結果にならない
        (
            "INVARIANT Other",
            "Inv",
            &["tla-property-missing", "tla-property-extra:Other"],
        ),
        ("INVARIANT Inv Other", "Inv", &["tla-property-extra:Other"]),
        (
            "INVARIANT Inv\nPROPERTY Live",
            "Inv",
            &["tla-property-extra:Live"],
        ),
        (
            "INVARIANT Inv\nPROPERTY Live",
            "Live",
            &["tla-property-extra:Inv"],
        ),
        (
            "INVARIANT Inv Nope",
            "Inv",
            &["tla-property-extra:Nope", "tla-undefined:Nope"],
        ),
        (
            "CHECK_DEADLOCK FALSE INVARIANT Other\nINVARIANT Inv",
            "Inv",
            &["tla-property-extra:Other"],
        ),
    ];
    assert_defects(
        rows.map(|(cfg, declared, want)| {
            (format!("{declared}: {cfg}"), checked(cfg, declared), want)
        })
        .into(),
    );
}

#[test]
fn a_property_without_a_declared_name_is_a_defect() {
    let with = |edit: fn(&mut Value)| {
        let mut inp = checked("INVARIANT Inv", "Inv");
        edit(&mut inp["model"]["properties"][0]);
        inp
    };
    assert_defects(vec![
        (
            "欄が無い",
            with(|p| {
                p.as_object_mut().unwrap().remove("tla_property");
            }),
            &["tla-property-name"],
        ),
        (
            "空",
            with(|p| p["tla_property"] = json!("")),
            &["tla-property-name"],
        ),
    ]);
}

#[test]
fn name_mismatches_are_reported_together_with_the_other_defects() {
    let mut inp = input(SPEC, "INVARIANT Nope\nCONSTANT Inv <- Triv\n", "Inv");
    let text = inp["smt_files"]["q/Spec.cfg"].clone();
    inp["smt_files"]["q/Renamed.cfg"] = text;
    inp["model"]["properties"][0]["config_ref"] = json!("q/Renamed.cfg");
    assert_defects(vec![(
        "全ての照合が同時に破れる",
        inp,
        &[
            "tla-config-name",
            "tla-cfg-spec",
            "tla-undefined:Nope",
            "tla-property-missing",
            "tla-property-extra:Nope",
            "tla-property-replaced",
        ],
    )]);
}

#[test]
fn cfg_comments_are_read_as_tlc_reads_them() {
    // 期待は TLC 2.19 の実行で確かめた読み方（設計の「観測した事実」と D3）
    let rows: [(&str, &[&str]); 9] = [
        (
            "(* NoSuchName は説明の語\n   Another *)\nINVARIANT Inv",
            &[],
        ),
        // 行コメントの中の `(*` はブロックコメントを始めない
        (
            "\\* (* old\nINVARIANT Other\n\\* *)\nINVARIANT Inv",
            &["tla-property-extra:Other"],
        ),
        ("INVARIANT Inv \\* INVARIANT Other", &[]),
        // ブロックコメントの中の `\*` は行コメントを始めない
        ("(* \\* *) INVARIANT Inv", &[]),
        ("(* \\*) INVARIANT Inv", &[]),
        // 入れ子は深さを数え、閉じなければ残り全部がコメント
        ("(* old (* a *) INVARIANT Inv", &["tla-cfg-property"]),
        ("(* old (* a *) *) INVARIANT Inv", &[]),
        // コメントは語の区切りになる
        (
            "CHECK_DEADLOCK FALSE(**)INVARIANT Other INVARIANT Inv",
            &["tla-property-extra:Other"],
        ),
        ("INVARIANT(**)Inv", &[]),
    ];
    assert_defects(
        rows.map(|(cfg, want)| (cfg, checked(cfg, "Inv"), want))
            .into(),
    );
}

#[test]
fn a_cfg_constant_that_replaces_the_declared_property_is_a_defect() {
    const REPLACED: &[&str] = &["tla-property-replaced"];
    let rows: [(&str, &[&str]); 15] = [
        ("CONSTANT Inv <- Triv", REPLACED),
        ("CONSTANT Inv<-Triv", REPLACED),
        ("CONSTANT Inv\n  <-\n  Triv", REPLACED),
        ("CONSTANT Inv = TRUE", REPLACED),
        ("CONSTANT Inv=TRUE", REPLACED),
        ("CONSTANT\n  Inv\n  =\n  TRUE", REPLACED),
        ("CONSTANTS N = 3 Inv <- Triv", REPLACED),
        ("CONSTANTS\n  N=3\n  Inv<-Triv", REPLACED),
        ("CHECK_DEADLOCK FALSE CONSTANT Inv <- Triv", REPLACED),
        // 宣言した名前が右辺に出るだけなら、検査する式は変わらない
        ("CONSTANT K <- Inv", &[]),
        ("CONSTANT K<-Inv", &[]),
        ("CONSTANT K = Inv", &[]),
        ("CONSTANTS K <- Inv N = 3", &[]),
        // 名前の一部だけが同じ
        ("CONSTANT MyInv<-Triv", &[]),
        ("CONSTANT Inv2 <- Triv", &[]),
    ];
    // 節の順序で結果が変わらない
    assert_defects(
        rows.iter()
            .flat_map(|&(cfg, want)| {
                [
                    format!("INVARIANT Inv\n{cfg}"),
                    format!("{cfg}\nINVARIANT Inv"),
                ]
                .map(|cfg| (cfg.clone(), checked(&cfg, "Inv"), want))
            })
            .collect(),
    );
}

#[test]
fn a_cfg_that_tlc_may_stop_reading_is_a_defect() {
    // TLC 2.19 は読めない文字があると、そこで読むのをやめ、後ろの INVARIANT を検査しないまま成功する
    const TEXT: &[&str] = &["tla-cfg-text"];
    let rows: [(&str, &[&str]); 22] = [
        ("SPECIFICATION Spec;\nINVARIANT Inv", TEXT),
        ("SPECIFICATION Spec\n検査する範囲\nINVARIANT Inv", TEXT),
        ("SPECIFICATION Spec\nINVARIANT\u{3000}Inv", TEXT),
        ("SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"a", TEXT),
        // 次の行で閉じても、1 行で閉じない文字列。欠陥は cfg ごとに 1 件
        (
            "SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"a\nb\";",
            TEXT,
        ),
        // ほかの照合は続ける
        (
            "SPECIFICATION Spec;\nINVARIANT Other",
            &[
                "tla-cfg-text",
                "tla-property-missing",
                "tla-property-extra:Other",
            ],
        ),
        (
            "SPECIFICATION Spec \\* 範囲; \"\n(* 説明; \" *)\nINVARIANT Inv",
            &[],
        ),
        ("SPECIFICATION\tSpec\r\nINVARIANT Inv\r\n", &[]),
        (
            "SPECIFICATION Spec\nCONSTANT N = \"src/(*.rs)\"\nINVARIANT Inv",
            &[],
        ),
        (
            "SPECIFICATION Spec\nCONSTANT N = \"a INVARIANT b\"\nINVARIANT Inv",
            &[],
        ),
        (
            "SPECIFICATION Spec\nCONSTANT N = \"a Inv = b\"\nINVARIANT Inv",
            &[],
        ),
        (
            "SPECIFICATION Spec\nCONSTANT N = \"range;\"\nINVARIANT Inv",
            &[],
        ),
        (
            "SPECIFICATION Spec\nCONSTANT N = {a, b}\nINVARIANT Inv",
            &[],
        ),
        // TLC は文字列の中の漢字の一部を読めずに落ちる
        (
            "SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"承認\"",
            TEXT,
        ),
        (
            "SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"a`b\"",
            TEXT,
        ),
        (
            "SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"a\nb\"",
            TEXT,
        ),
        // `<` と `-` は `<-` の形だけを受ける。TLC は負の数で止まる
        ("SPECIFICATION Spec\nCONSTANT N < x\nINVARIANT Inv", TEXT),
        ("SPECIFICATION Spec\nCONSTANT N = -1\nINVARIANT Inv", TEXT),
        ("SPECIFICATION Spec\nCONSTANT N < - x\nINVARIANT Inv", TEXT),
        ("SPECIFICATION Spec\nCONSTANT N <- [M]x\nINVARIANT Inv", &[]),
        // 文字列の中の記号をコメントの始まりと読むと、後ろの余分な名前を見落とす
        (
            "SPECIFICATION Spec\nCONSTANT N = \"(*\"\nINVARIANT Other\nINVARIANT Inv",
            &["tla-property-extra:Other"],
        ),
        // 閉じた文字列の後ろは、同じ行でも文字列の外
        (
            "SPECIFICATION Spec\nINVARIANT Inv\nCONSTANT N = \"a\";",
            TEXT,
        ),
    ];
    assert_defects(
        rows.map(|(cfg, want)| (cfg, input(SPEC, cfg, "Inv"), want))
            .into(),
    );

    // 文字列の中の `\` は受けない。TLC は `\"` で文字列を閉じず、1 つ目の例の Other を検査する。
    // その後ろの読み方は決めていないので、ほかの欠陥は見ない
    for constant in [
        r#"N = "\" (* " INVARIANT Other \* *)"#,
        r#"N = "\\*" INVARIANT Other"#,
    ] {
        let cfg = format!("SPECIFICATION Spec\nCONSTANT {constant}\nINVARIANT Inv\n");
        let got = keys(&call("check-model", &input(SPEC, &cfg, "Inv")));
        assert!(
            got.contains(&"tla-cfg-text:p1".to_string()),
            "{constant}: {got:?}"
        );
    }

    // 文は最初の文字と、元の cfg での行番号（複数行のコメントも数える）を示す
    let cfg = "SPECIFICATION Spec\n(* a\nb\nc\nd *)\n\nINVARIANT Inv;\n。\n";
    let out = call("check-model", &input(SPEC, cfg, "Inv"));
    let text = out["defects"][0]["text"].as_str().unwrap();
    assert!(text.contains(';') && text.contains('7'), "{text}");
}

#[test]
fn a_property_whose_facts_give_another_formalism_than_the_model_is_a_defect() {
    // SMT で書ける素材なしの安全性は smt-lib（finite-smt）。tla+ のモデルに置くと食い違い
    let mut inp = input(SPEC, CFG, "Inv");
    inp["model"]["properties"][0]["facts"] = json!({ "kind": "safety", "state_space": "small", "certificate": "none", "smt_expressible": true });
    assert!(keys(&call("check-model", &inp)).contains(&"formalism-mismatch:p1".to_string()));
    // SMT で書けない安全性は tla+（finite-tlc）。食い違わない
    inp["model"]["properties"][0]["facts"]["smt_expressible"] = json!(false);
    assert!(
        !keys(&call("check-model", &inp))
            .iter()
            .any(|k| k.starts_with("formalism-"))
    );
    // smt-lib のモデルに活性（tla+）を置くと食い違い
    let mut smt = json!({
        "model": { "model_id": "m1", "formalism": "smt-lib", "properties": [
            { "id": "p1", "facts": { "kind": "liveness", "state_space": "small", "certificate": "none", "smt_expressible": false } }
        ] }
    });
    assert!(keys(&call("check-model", &smt)).contains(&"formalism-mismatch:p1".to_string()));
    smt["model"]["formalism"] = json!("tla+");
    assert!(
        !keys(&call("check-model", &smt))
            .iter()
            .any(|k| k.starts_with("formalism-"))
    );
}
