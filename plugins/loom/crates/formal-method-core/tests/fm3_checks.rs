//! FM-3 (#294): 決定的照合・解析・判定集約・報告生成（8 サブコマンド）の統合テスト。
mod common;

use common::{assert_conforms, assert_deterministic, assert_input_error_value, call};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn sha256_str(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    let d = h.finalize();
    let mut out = String::from("sha256:");
    for b in d {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[test]
fn derive_graph_builds_nodes_edges_and_scc_candidates_deterministically() {
    let input = json!({
        "models": [{
            "ref": "models/m1.json",
            "model": {
                "model_id": "m1",
                "state_machine": {
                    "variables": [
                        { "id": "x" },
                        { "id": "y" }
                    ],
                    "transitions": [
                        {
                            "id": "t1",
                            "guard": "(> x 0)",
                            "updates": [{ "var": "x", "term": "(+ x 1)" }]
                        },
                        {
                            "id": "t2",
                            "guard": "(> x 5)",
                            "updates": [{ "var": "y", "term": "(+ y 1)" }]
                        }
                    ]
                },
                "properties": [{
                    "id": "mp1",
                    "query_ref": "q/mp1.smt2",
                    "sanity": []
                }]
            }
        }],
        "smt_files": {
            "q/mp1.smt2": "(declare-const x Int)\n(assert (! (>= x 0) :named c1))\n(check-sat)\n"
        }
    });

    assert_deterministic("derive-graph", &input);
    let out = call("derive-graph", &input);
    assert_conforms(&out, "DeriveGraphOutput");
    assert_eq!(out["criteria"]["algorithm"], json!("writer-merge-scc/1"));
    // x/t1 と y/t2 の 2 候補に分かれ、t2 が x を読むので強さ 1 の辺で結ばれる
    let cands = out["candidates"].as_array().unwrap();
    assert_eq!(cands.len(), 2);
    assert_eq!(cands[0]["id"], json!("C1"));
    assert_eq!(cands[1]["id"], json!("C2"));
    assert_eq!(cands[0]["strength_to"][0]["edges"], json!(1));
}

#[test]
fn check_inventory_verifies_coverage_quotes_and_unbound_elements() {
    let content = "line1\nline2\n";
    let qhash = sha256_str("line1");
    let chash = sha256_str("dummy");

    let ok_input = json!({
        "inventory": {
            "target_id": "t1",
            "content_hash": chash,
            "scanned": [{ "file": "spec.md", "span": "L1-L2", "status": "read", "reason": null }],
            "elements": [{
                "id": "e1",
                "source": { "target_id": "t1", "file": "spec.md", "span": "L1-L1", "quote_hash": qhash }
            }],
            "properties": [{
                "id": "p1",
                "source_ids": ["e1"],
                "formalizable": true,
                "nonformal_reason": null
            }],
            "external_dependencies": []
        },
        "target": {
            "id": "t1",
            "content_hash": chash,
            "files": [{ "path": "spec.md", "text": true, "content": content }]
        }
    });
    assert_deterministic("check-inventory", &ok_input);
    let ok_out = call("check-inventory", &ok_input);
    assert_conforms(&ok_out, "CheckInventoryOutput");
    assert_eq!(ok_out["ok"], json!(true));

    // quote_hash 不一致と未結合要素を検出する
    let mut bad_input = ok_input.clone();
    bad_input["inventory"]["elements"][0]["source"]["quote_hash"] =
        json!("sha256:0000000000000000000000000000000000000000000000000000000000000000");
    bad_input["inventory"]["properties"] = json!([]);
    let bad_out = call("check-inventory", &bad_input);
    assert_eq!(bad_out["ok"], json!(false));
    let keys: Vec<&str> = bad_out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["key"].as_str())
        .collect();
    assert!(keys.iter().any(|k| k.starts_with("element-quote:")));
    assert!(keys.iter().any(|k| k.starts_with("element-unbound:")));
}

#[test]
fn check_model_classifies_combinations_and_validates_smt_clauses() {
    let input = json!({
        "model": {
            "model_id": "m1",
            "state_machine": {
                "states": ["idle", "run"],
                "events": ["start", "stop"],
                "initial": "idle",
                "variables": [{ "id": "x" }],
                "transitions": [{
                    "id": "tr1",
                    "from": "idle",
                    "to": "run",
                    "event": "start",
                    "guard": "(>= x 0)",
                    "updates": [{ "var": "x", "term": "(+ x 1)" }]
                }],
                "forbidden": [{
                    "from": "idle",
                    "event": "stop",
                    "source_ids": ["e-forbid"]
                }],
                "uncovered": [{
                    "from": "run",
                    "event": "stop",
                    "missing_info": "停止時の扱いが未定義"
                }]
            },
            "properties": [{
                "id": "mp1",
                "query_ref": "q/mp1.smt2",
                "clauses": [{ "name": "rule1" }]
            }]
        },
        "smt_files": {
            "q/mp1.smt2": "(declare-const x Int)\n(assert (! (>= x 0) :named rule1))\n(check-sat)\n"
        }
    });

    assert_deterministic("check-model", &input);
    let out = call("check-model", &input);
    assert_conforms(&out, "CheckModelOutput");
    assert_eq!(out["ok"], json!(true));
    assert_eq!(out["combinations"]["applicable"], json!(true));
    let cells = out["combinations"]["cells"].as_array().unwrap();
    assert_eq!(cells.len(), 4);
    assert!(cells.iter().any(|c| {
        c["state"] == "idle"
            && c["event"] == "start"
            && c["class"] == "許される"
            && c["transition_ids"] == json!(["tr1"])
    }));
    assert!(cells.iter().any(|c| {
        c["state"] == "idle"
            && c["event"] == "stop"
            && c["class"] == "禁止された"
            && c["grounds"] == "禁止の出所 e-forbid"
    }));
    assert!(cells.iter().any(|c| {
        c["state"] == "run"
            && c["event"] == "stop"
            && c["class"] == "対応できていない"
            && c["grounds"] == "不足する情報: 停止時の扱いが未定義"
    }));

    // state_machine 無しモデルでは applicable: false を返す
    let no_sm_in = json!({
        "model": {
            "model_id": "m2",
            "properties": [{
                "id": "mp2",
                "query_ref": "q/mp2.smt2",
                "clauses": [{ "name": "rule1" }]
            }]
        },
        "smt_files": {
            "q/mp2.smt2": "(assert (! true :named rule1))\n(check-sat)\n"
        }
    });
    let no_sm_out = call("check-model", &no_sm_in);
    assert_conforms(&no_sm_out, "CheckModelOutput");
    assert_eq!(no_sm_out["ok"], json!(true));
    assert_eq!(no_sm_out["combinations"]["applicable"], json!(false));
    assert!(no_sm_out["combinations"]["reason"].is_string());
}

#[test]
fn check_compose_detects_assumption_cycle_and_correspondence() {
    let graph = json!({
        "nodes": [
            { "id": "var:m1/x", "kind": "variable" },
            { "id": "var:m1/y", "kind": "variable" }
        ],
        "edges": [
            { "id": "read:var:m1/x->var:m1/y", "from": "var:m1/x", "to": "var:m1/y", "kind": "read" },
            { "id": "read:var:m1/y->var:m1/x", "from": "var:m1/y", "to": "var:m1/x", "kind": "read" }
        ]
    });
    let input = json!({
        "partitions": {
            "adopted": true,
            "decisions": [
                { "candidate_id": "C1", "adopted": true, "reason": "ok" },
                { "candidate_id": "C2", "adopted": true, "reason": "ok" }
            ],
            "parts": [
                { "id": "P1", "model_id": "m1", "owns_variables": ["x"], "transitions": [] },
                { "id": "P2", "model_id": "m1", "owns_variables": ["y"], "transitions": [] }
            ],
            "contracts": [
                { "id": "K1", "model_id": "m1", "part_id": "P1", "derived_from": "mp1", "query_ref": "q/k1.smt2" },
                { "id": "K2", "model_id": "m1", "part_id": "P2", "derived_from": "mp1", "query_ref": "q/k2.smt2" }
            ],
            "boundaries": [
                {
                    "edge_id": "read:var:m1/x->var:m1/y",
                    "producer": "P1",
                    "consumer": "P2",
                    "assumption_basis": { "kind": "他の部分の保証", "contract_id": "K1" },
                    "responsible": ["K1"]
                },
                {
                    "edge_id": "read:var:m1/y->var:m1/x",
                    "producer": "P2",
                    "consumer": "P1",
                    "assumption_basis": { "kind": "他の部分の保証", "contract_id": "K2" },
                    "responsible": ["K2"]
                }
            ],
            "composition_conditions": []
        },
        "candidates": [{ "id": "C1" }, { "id": "C2" }],
        "graph": graph,
        "models": [{ "id": "m1", "property_ids": ["mp1"] }],
        "smt_files": {
            "q/k1.smt2": "(check-sat)\n",
            "q/k2.smt2": "(check-sat)\n"
        }
    });

    assert_deterministic("check-compose", &input);
    let out = call("check-compose", &input);
    assert_conforms(&out, "CheckComposeOutput");
    assert_eq!(out["ok"], json!(false));
    assert!(
        out["defects"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["key"] == "assumption-cycle")
    );
    assert_eq!(
        out["correspondence"]["matched"].as_array().unwrap().len(),
        2
    );
}

#[test]
fn check_plan_detects_dependency_cycle_and_missing_sanity() {
    let input = json!({
        "plan": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }],
                "chosen": { "tool": "z3" }
            }],
            "checks": [
                {
                    "id": "chk1",
                    "kind": "property",
                    "target_id": "mp1",
                    "model_id": "m1",
                    "inventory_property_ids": ["p1"],
                    "input_refs": ["q/mp1.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 30,
                    "depends_on": ["chk2"]
                },
                {
                    "id": "chk2",
                    "kind": "property",
                    "target_id": "mp1",
                    "model_id": "m1",
                    "inventory_property_ids": ["p1"],
                    "input_refs": ["q/mp1.smt2"],
                    "expected": "unsat",
                    "tool_time_limit_seconds": 30,
                    "depends_on": ["chk1"]
                }
            ],
            "sanity": [],
            "mutations": []
        },
        "models": [{
            "id": "mp1",
            "model_id": "m1",
            "inventory_property_ids": ["p1"],
            "query_ref": "q/mp1.smt2",
            "clause_names": ["c1"]
        }],
        "eligible": ["p1"],
        "property_ids": ["p1"],
        "smt_files": {
            "q/mp1.smt2": "(assert (! true :named c1))\n(check-sat)\n"
        }
    });

    assert_deterministic("check-plan", &input);
    let out = call("check-plan", &input);
    assert_conforms(&out, "CheckPlanOutput");
    assert_eq!(out["ok"], json!(false));
    assert_eq!(out["cycle_members"], json!(["chk1", "chk2"]));
    assert_eq!(out["missing_sanity"], json!(["mp1"]));
}

#[test]
fn check_det_aggregate_and_render_work_end_to_end() {
    // 1. check-det
    let det_in = json!({
        "checks": [
            {
                "id": "chk1",
                "kind": "property",
                "end": {
                    "started": true,
                    "tool_result": "満たす",
                    "abnormal_exit": false,
                    "unreadable_output": false,
                    "stopped_by": null,
                    "time_limit_hit": null
                }
            },
            {
                "id": "chk2",
                "kind": "property",
                "end": {
                    "started": true,
                    "tool_result": "反する",
                    "abnormal_exit": false,
                    "unreadable_output": false,
                    "stopped_by": null,
                    "time_limit_hit": null
                }
            }
        ],
        "inventories": [{ "target_id": "t1" }],
        "models": [{ "id": "m1", "property_ids": ["mp1"] }],
        "partitions_adopted": true,
        "judgments": [{ "id": "j1", "model_property_id": "mp1" }]
    });
    assert_deterministic("check-det", &det_in);
    let det_out = call("check-det", &det_in);
    assert_conforms(&det_out, "CheckDetOutput");
    assert_eq!(det_out["checks"][0]["verdict"], json!("成功"));
    assert_eq!(det_out["confirmations"][0]["result"], json!("成り立つ"));
    assert_eq!(det_out["checks"][1]["verdict"], json!("反例"));
    assert_eq!(det_out["confirmations"][1]["result"], json!("成り立たない"));
    assert_eq!(det_out["review_units"].as_array().unwrap().len(), 3);

    // 2. aggregate
    let agg_in = json!({
        "state_dir": common::state_with_checked_p1(),
        "properties": [{
            "id": "p1",
            "facts": {
                "check_verdicts": ["成功"],
                "formalizable": true,
                "depends_on_question": false,
                "correspondence": true,
                "meaning_confirmed": true,
                "deterministic_confirmed": true,
                "composition_applies": false,
                "composition_confirmed": false,
                "detection_performed": true,
                "detection_confirmed": true,
                "alternative_confirmed": false,
                "no_suitable_tool": false
            }
        }],
        "confirmations_unresolved": false,
        "uncovered_combinations": 0,
        "pending_questions": 0,
        "all_records_saved": true,
        "detection_unconfirmed": 0,
        "has_counterexample": false,
        "has_unrunnable": false
    });
    assert_deterministic("aggregate", &agg_in);
    let agg_out = call("aggregate", &agg_in);
    assert_conforms(&agg_out, "AggregateOutput");
    assert_eq!(agg_out["status"], json!("完了"));
    assert_eq!(agg_out["unmet"], json!([]));
    assert_eq!(agg_out["properties"][0]["verdict"], json!(["検証済み"]));

    // 3. render
    let render_in = json!({
        "result": {
            "status": "完了",
            "properties": [{
                "id": "p1",
                "verdict": ["検証済み"],
                "check_ids": ["chk1"],
                "detection": { "status": "確認済み" }
            }],
            "checks": [{ "id": "chk1", "kind": "property", "verdict": "成功" }],
            "stop_report": Value::Null,
            "questions": []
        }
    });
    assert_deterministic("render", &render_in);
    let render_out = call("render", &render_in);
    assert_conforms(&render_out, "RenderOutput");
    let md = render_out["markdown"].as_str().unwrap();
    assert!(md.contains("状態: 完了"));
    assert!(md.contains("- p1: 検証済み（検査 1 件、検出能力 確認済み）"));
}

#[test]
fn fm3_subcommands_deny_unknown_fields() {
    assert_input_error_value("derive-graph", &json!({ "models": [], "extra": 1 }));
    assert_input_error_value("check-model", &json!({ "model": {}, "extra": 1 }));
    assert_input_error_value("check-det", &json!({ "extra": 1 }));
    assert_input_error_value("render", &json!({ "result": {}, "extra": 1 }));
}

#[test]
fn aggregate_rejects_unknown_check_verdict_fail_closed() {
    let agg_in = json!({
        "state_dir": common::state_with_empty_plan(),
        "properties": [{
            "id": "p1",
            "facts": {
                "check_verdicts": ["成功", "bogus"],
                "formalizable": true,
                "depends_on_question": false,
                "correspondence": true,
                "meaning_confirmed": true,
                "deterministic_confirmed": true,
                "composition_applies": false,
                "composition_confirmed": false,
                "detection_performed": true,
                "detection_confirmed": true,
                "alternative_confirmed": false,
                "no_suitable_tool": false
            }
        }],
        "confirmations_unresolved": false,
        "uncovered_combinations": 0,
        "pending_questions": 0,
        "all_records_saved": true,
        "detection_unconfirmed": 0,
        "has_counterexample": false,
        "has_unrunnable": false
    });
    assert_input_error_value("aggregate", &agg_in);
}

#[test]
fn check_det_supports_other_stop_reason_and_isolates_invalid_end() {
    let det_in = json!({
        "checks": [
            {
                "id": "chk-other",
                "kind": "property",
                "end": {
                    "started": true,
                    "tool_result": "なし",
                    "abnormal_exit": false,
                    "unreadable_output": false,
                    "stopped_by": "その他",
                    "time_limit_hit": null
                }
            },
            {
                "id": "chk-invalid",
                "kind": "property",
                "end": {
                    "started": false,
                    "tool_result": "満たす",
                    "abnormal_exit": false,
                    "unreadable_output": false,
                    "stopped_by": null,
                    "time_limit_hit": null
                }
            },
            {
                "id": "chk-ok",
                "kind": "property",
                "end": {
                    "started": true,
                    "tool_result": "満たす",
                    "abnormal_exit": false,
                    "unreadable_output": false,
                    "stopped_by": null,
                    "time_limit_hit": null
                }
            }
        ]
    });
    let det_out = call("check-det", &det_in);
    assert_conforms(&det_out, "CheckDetOutput");
    assert_eq!(det_out["checks"][0]["verdict"], json!("未実行"));
    assert_eq!(det_out["confirmations"][0]["result"], json!("確認できず"));
    assert_eq!(det_out["checks"][1]["verdict"], Value::Null);
    assert_eq!(det_out["confirmations"][1]["result"], json!("確認できず"));
    assert_eq!(det_out["checks"][2]["verdict"], json!("成功"));
    assert_eq!(det_out["confirmations"][2]["result"], json!("成り立つ"));
}

#[test]
fn derive_graph_uses_utf16_offsets_with_non_ascii_comments() {
    let smt =
        "; 日本語コメント\n(declare-const x Int)\n(assert (! (>= x 0) :named c1))\n(check-sat)\n";
    let expected_start = smt.find("(assert").unwrap();
    let expected_utf16: usize = smt[..expected_start].encode_utf16().count();
    let input = json!({
        "models": [{
            "ref": "models/m1.json",
            "model": {
                "model_id": "m1",
                "state_machine": {
                    "variables": [{ "id": "x" }],
                    "transitions": []
                },
                "properties": [{
                    "id": "mp1",
                    "query_ref": "q/mp1.smt2",
                    "sanity": []
                }]
            }
        }],
        "smt_files": {
            "q/mp1.smt2": smt
        }
    });
    let out = call("derive-graph", &input);
    assert_conforms(&out, "DeriveGraphOutput");
    let assert_node = out["graph"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == "smt:q/mp1.smt2#assert-1")
        .unwrap();
    let pointer = assert_node["location"]["pointer"].as_str().unwrap();
    assert!(
        pointer.starts_with(&format!("form:1:{expected_utf16}-")),
        "expected UTF-16 offset {expected_utf16}, got {pointer}"
    );
}

#[test]
fn check_model_detects_smt_violations_and_nested_named_asserts() {
    let input = json!({
        "model": {
            "model_id": "m1",
            "properties": [
                {
                    "id": "mp-nested",
                    "query_ref": "q/nested.smt2",
                    "clauses": [{ "name": "c1" }]
                },
                {
                    "id": "mp-bad-smt",
                    "query_ref": "q/bad.smt2",
                    "clauses": []
                }
            ]
        },
        "smt_files": {
            "q/nested.smt2": "(declare-const x Int)\n(assert (and (! (>= x 0) :named c1) true))\n(check-sat)\n",
            "q/bad.smt2": "(set-option :parallel.enable true)\n(push)\n(check-sat-using (par-or smt))\n(get-model)\n"
        }
    });
    let out = call("check-model", &input);
    assert_conforms(&out, "CheckModelOutput");
    assert_eq!(out["ok"], json!(false));
    let keys: Vec<&str> = out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["key"].as_str())
        .collect();
    assert!(
        keys.iter()
            .any(|k| k.starts_with("prop-unnamed-assert:mp-nested"))
    );
    assert!(keys.iter().any(|k| k.starts_with("smt:q/bad.smt2:")));
    let bad_smt_count = keys
        .iter()
        .filter(|k| k.starts_with("smt:q/bad.smt2:"))
        .count();
    assert!(
        bad_smt_count >= 3,
        "expected multiple SMT violations, got {keys:?}"
    );
}

#[test]
fn check_plan_verifies_mutations_sanity_and_empty_smt_files() {
    // 1. smt_files が空でも input_refs 欠落を検知し、sanity の input_refs 欠落も検知する
    let empty_smt_in = json!({
        "plan": {
            "selection": [{
                "property_id": "p1",
                "candidates": [{ "role": "検証器", "name": "z3" }],
                "chosen": { "tool": "z3" }
            }],
            "checks": [{
                "id": "chk1",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "inventory_property_ids": ["p1"],
                "input_refs": ["q/mp1.smt2"],
                "expected": "unsat",
                "tool_time_limit_seconds": 30,
                "depends_on": []
            }],
            "sanity": [{
                "id": "san1",
                "model_property_id": "mp1",
                "input_refs": ["q/san1.smt2"],
                "expected": "sat",
                "tool_time_limit_seconds": 30
            }]
        },
        "models": [{
            "id": "mp1",
            "model_id": "m1",
            "inventory_property_ids": ["p1"],
            "query_ref": "q/mp1.smt2",
            "clause_names": ["c1"]
        }],
        "eligible": ["p1"],
        "property_ids": ["p1"],
        "smt_files": {}
    });
    let empty_out = call("check-plan", &empty_smt_in);
    assert_conforms(&empty_out, "CheckPlanOutput");
    assert_eq!(empty_out["ok"], json!(false));
    let empty_keys: Vec<&str> = empty_out["defects"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|d| d["key"].as_str())
        .collect();
    assert!(empty_keys.contains(&"input-missing:chk1"));
    assert!(empty_keys.contains(&"input-missing:san1"));

    // 2. mutations の照合（missing / unnamed / names / checksat）と selection 欠陥の property
    let mut_in = json!({
        "plan": {
            "selection": [],
            "checks": [{
                "id": "chk1",
                "kind": "property",
                "target_id": "mp1",
                "model_id": "m1",
                "inventory_property_ids": ["p1"],
                "input_refs": ["q/prefix-checksat.smt2", "q/mp1.smt2"],
                "expected": "unsat",
                "tool_time_limit_seconds": 30,
                "depends_on": []
            }],
            "sanity": [{
                "id": "san1",
                "model_property_id": "mp1",
                "input_refs": ["q/san1.smt2"],
                "expected": "sat",
                "tool_time_limit_seconds": 30
            }]
        },
        "mutations": {
            "mutations": [
                {
                    "id": "mut-miss",
                    "property_id": "mp1",
                    "detector_check_id": "chk1",
                    "mutation_ref": "q/missing.smt2"
                },
                {
                    "id": "mut-bad",
                    "property_id": "mp1",
                    "detector_check_id": "chk1",
                    "mutation_ref": "q/mut-bad.smt2"
                }
            ]
        },
        "models": [{
            "id": "mp1",
            "model_id": "m1",
            "inventory_property_ids": ["p1"],
            "query_ref": "q/mp1.smt2",
            "clause_names": ["c1"]
        }],
        "eligible": ["p1"],
        "property_ids": ["p1"],
        "smt_files": {
            "q/prefix-checksat.smt2": "(declare-const x Int)\n(check-sat)\n",
            "q/mp1.smt2": "(assert (! true :named c1))\n(check-sat)\n",
            "q/san1.smt2": "(assert true)\n(check-sat)\n",
            "q/mut-bad.smt2": "(assert true)\n(assert (! false :named wrong))\n"
        }
    });
    let mut_out = call("check-plan", &mut_in);
    assert_conforms(&mut_out, "CheckPlanOutput");
    assert_eq!(mut_out["ok"], json!(false));
    let defects = mut_out["defects"].as_array().unwrap();
    let sel_def = defects
        .iter()
        .find(|d| d["key"] == "selection-count:p1")
        .unwrap();
    assert_eq!(sel_def["property"], json!("p1"));
    let keys: Vec<&str> = defects.iter().filter_map(|d| d["key"].as_str()).collect();
    assert!(keys.contains(&"mutation-missing:mut-miss"));
    assert!(keys.contains(&"mutation-unnamed:mut-bad"));
    assert!(keys.contains(&"mutation-names:mut-bad"));
    assert!(keys.contains(&"mutation-checksat:mut-bad"));
}

#[test]
fn check_det_gives_a_stage_only_to_a_failed_fidelity_or_extraction_review() {
    let reviews = json!([
        { "aspect": "fidelity", "result": "成り立たない", "findings": [{ "ref": "mp1" }] },
        { "aspect": "fidelity", "result": "確認できず" },
        { "aspect": "extraction", "result": "成り立たない", "findings": [{ "ref": "e1" }] },
        { "aspect": "extraction", "result": "確認できず" },
        { "aspect": "extraction", "result": "成り立つ" },
        { "aspect": "composition", "result": "成り立たない" }
    ]);
    let out = call("check-det", &json!({ "reviews": reviews }));
    assert_conforms(&out, "CheckDetOutput");
    let m = out["meaning"].as_array().unwrap();
    assert_eq!(m[0]["finding_refs"], json!(["mp1"]));
    assert_eq!(
        m[0]["return_to"],
        json!({ "stage": "model",
                "rerun": "fm-model でモデルの性質（前提・結論・条件）を出典の条項に合わせて直して確定し、status で再開する段を確かめてから流し直す" })
    );
    assert_eq!(m[1]["return_to"], Value::Null);
    assert_eq!(m[2]["finding_refs"], json!(["e1"]));
    assert_eq!(m[2]["return_to"]["stage"], json!("inventory"));
    let rerun = m[2]["return_to"]["rerun"].as_str();
    assert!(rerun.is_some_and(|r| !r.is_empty()), "{out}");
    for other in &m[3..] {
        assert_eq!(other["return_to"], Value::Null, "{other}");
    }
    assert_input_error_value(
        "check-det",
        &json!({ "reviews": [{ "aspect": "fidelity", "result": "bogus" }] }),
    );
}
