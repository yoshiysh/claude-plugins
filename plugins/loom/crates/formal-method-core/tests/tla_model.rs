//! #383: `check-model` が `tla+` のモデルを SMT として読まず、TLA+ の静的な食い違いと、
//! 選定の事実とモデルの手法の食い違いを実行の前に見つける。
mod common;

use common::{assert_conforms, call};
use serde_json::{Value, json};

const SPEC: &str = "---- MODULE Spec ----\nEXTENDS Naturals\nVARIABLE x\nInit == x = 0\nNext == x' = (x + 1) % 3\nSpec == Init /\\ [][Next]_x\nTypeOK == x \\in 0..2\nLive == <>(x = 2)\n====\n";
const CFG: &str = "SPECIFICATION Spec\nINVARIANT TypeOK\nPROPERTY Live\n";

fn input(tla: &str, cfg: &str, formalism: &str) -> Value {
    json!({
        "model": { "model_id": "m1", "formalism": formalism, "properties": [
            { "id": "p1", "query_ref": "q/Spec.tla", "config_ref": "q/Spec.cfg" }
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

#[test]
fn a_well_formed_tla_model_has_no_defect_and_is_not_read_as_smt() {
    let out = call("check-model", &input(SPEC, CFG, "tla+"));
    assert_conforms(&out, "CheckModelOutput");
    assert!(keys(&out).is_empty(), "{:?}", keys(&out));
    assert!(out["smt_bad"].as_object().unwrap().is_empty());
}

#[test]
fn tla_static_mismatches_are_defects() {
    // MODULE 名がファイル名と違う
    let out = call(
        "check-model",
        &input(&SPEC.replace("MODULE Spec", "MODULE Other"), CFG, "tla+"),
    );
    assert!(
        keys(&out).contains(&"tla-module-name:p1".to_string()),
        "{:?}",
        keys(&out)
    );
    // 終端が無い
    let out = call(
        "check-model",
        &input(SPEC.trim_end().trim_end_matches('='), CFG, "tla+"),
    );
    assert!(
        keys(&out).contains(&"tla-terminator:p1".to_string()),
        "{:?}",
        keys(&out)
    );
    // cfg が挙げる不変条件が定義されていない
    let out = call(
        "check-model",
        &input(SPEC, "SPECIFICATION Spec\nINVARIANT Nope\n", "tla+"),
    );
    assert!(
        keys(&out).contains(&"tla-undefined:Nope:p1".to_string()),
        "{:?}",
        keys(&out)
    );
    // SPECIFICATION も INIT+NEXT も無い
    let out = call("check-model", &input(SPEC, "INVARIANT TypeOK\n", "tla+"));
    assert!(
        keys(&out).contains(&"tla-cfg-spec:p1".to_string()),
        "{:?}",
        keys(&out)
    );
    // 検査する性質が無い
    let out = call("check-model", &input(SPEC, "SPECIFICATION Spec\n", "tla+"));
    assert!(
        keys(&out).contains(&"tla-cfg-property:p1".to_string()),
        "{:?}",
        keys(&out)
    );
    // cfg が無い
    let mut inp = input(SPEC, CFG, "tla+");
    inp["smt_files"]
        .as_object_mut()
        .unwrap()
        .remove("q/Spec.cfg");
    assert!(keys(&call("check-model", &inp)).contains(&"config-missing:p1".to_string()));
}

#[test]
fn a_property_whose_facts_give_another_formalism_than_the_model_is_a_defect() {
    // SMT で書ける素材なしの安全性は smt-lib（finite-smt）。tla+ のモデルに置くと食い違い
    let mut inp = input(SPEC, CFG, "tla+");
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

#[test]
fn a_cfg_block_comment_does_not_make_a_false_undefined_name() {
    let cfg = "(* NoSuchName は説明の語\n   Another *)\nSPECIFICATION Spec\nINVARIANT TypeOK\n";
    let out = call("check-model", &input(SPEC, cfg, "tla+"));
    assert!(keys(&out).is_empty(), "{:?}", keys(&out));
}
