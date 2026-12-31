//! SP-264-003: schema を 1 つのファイルを正本にし、値を src に写さない。
mod common;

use common::{MANIFEST_DIR, SUBCOMMANDS, run_env, schema, strs, temp_path};
use serde_json::{Value, json};

const STAGE: [&str; 7] = [
    "受付",
    "洗い出し",
    "モデル化",
    "計画",
    "実行",
    "確認",
    "集約",
];
const CONFIRMATION_RESULT: [&str; 3] = ["成り立つ", "成り立たない", "確認できず"];
const ASSUMPTION_BASIS_KIND: [&str; 4] = [
    "他の部分の保証",
    "依頼の要求・制約",
    "共同不変条件",
    "確認できない前提",
];
const MAPPING_RELATION: [&str; 4] = ["形式化", "形式検証でない確認", "範囲外", "対応なし"];

fn pascal(sub: &str) -> String {
    sub.split('-')
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(f) => f.to_uppercase().chain(c).collect::<String>(),
                None => String::new(),
            }
        })
        .collect()
}

fn enum_of(s: &Value, name: &str) -> Vec<String> {
    strs(&s["$defs"][name]["enum"])
}

#[test]
fn defs_have_input_and_output_of_every_subcommand() {
    // 実行体の入出力の型は schema の $defs が正本（SP-264-003）
    let s = schema();
    for sub in SUBCOMMANDS {
        for suffix in ["Input", "Output"] {
            let name = format!("{}{suffix}", pascal(sub));
            assert!(s["$defs"][&name].is_object(), "$defs/{name} が無い");
        }
    }
}

#[test]
fn enums_equal_the_current_values() {
    // 値は今の schemas.mjs の値と同じ（Node もこの列挙を読む）
    let s = schema();
    assert_eq!(enum_of(&s, "Stage"), STAGE);
    assert_eq!(enum_of(&s, "ConfirmationResult"), CONFIRMATION_RESULT);
    assert_eq!(enum_of(&s, "AssumptionBasisKind"), ASSUMPTION_BASIS_KIND);
    assert_eq!(enum_of(&s, "MappingRelation"), MAPPING_RELATION);
}

/// image を作れる道具の集合は、計画の検査が使う道具の集合と別に持つ。
#[test]
fn check_evidence_has_an_image_but_is_not_an_adapter() {
    let s = schema();
    let sorted = |name: &str| {
        let mut values = enum_of(&s, name);
        values.sort();
        values
    };
    let adapters = [
        "alloy",
        "clingo",
        "isabelle",
        "lean",
        "lemmascript",
        "tlc",
        "verus",
        "z3",
    ];
    assert_eq!(sorted("AdapterId"), adapters);
    let tools = [
        "alloy",
        "check-evidence",
        "clingo",
        "isabelle",
        "lean",
        "lemmascript",
        "tlc",
        "verus",
        "z3",
    ];
    assert_eq!(sorted("ImageTool"), tools);
}

#[test]
fn x_core_has_the_fixed_fields() {
    // start と callCore が読む上限と名前
    let x = &schema()["x-core"];
    assert_eq!(x["binary"], json!("formal-method-core"));
    assert!(x["version"].is_string());
    // install は同じ plugin の写しにある crate を path で入れる（タグを公開しない）。版は crate の package.version と同じ
    assert_eq!(x["version"], json!(env!("CARGO_PKG_VERSION")));
    // タグの組み立てに使っていた値は使い手が無いので持たない
    assert!(
        x.get("repository").is_none(),
        "x-core.repository を持たない"
    );
    assert!(
        x.get("tag_prefix").is_none(),
        "x-core.tag_prefix を持たない"
    );
    assert_eq!(x["version_timeout_ms"], json!(5000));
    assert_eq!(x["call_timeout_ms"], json!(60000));
}

#[test]
fn roles_name_expected_values_of_their_enums() {
    // 実行体は列挙の位置でなく名前で値を選ぶ（並びを変えても意味が変わらない）
    let s = schema();
    let roles = s["x-core"]["roles"].as_object().expect("x-core.roles");
    let mut names: Vec<&str> = roles.keys().map(String::as_str).collect();
    names.sort();
    assert_eq!(
        names,
        [
            "basis_joint_invariant",
            "basis_known_req",
            "basis_other_part",
            "relation_nonformal",
            "result_fails",
            "result_holds",
            "result_unknown",
            "stage_aggregate",
            "stage_intake",
        ]
    );
    let expect = [
        (
            "relation_nonformal",
            "MappingRelation",
            "形式検証でない確認",
        ),
        ("basis_other_part", "AssumptionBasisKind", "他の部分の保証"),
        ("basis_known_req", "AssumptionBasisKind", "依頼の要求・制約"),
        (
            "basis_joint_invariant",
            "AssumptionBasisKind",
            "共同不変条件",
        ),
        ("result_holds", "ConfirmationResult", "成り立つ"),
        ("result_fails", "ConfirmationResult", "成り立たない"),
        ("result_unknown", "ConfirmationResult", "確認できず"),
        ("stage_intake", "Stage", "受付"),
        ("stage_aggregate", "Stage", "集約"),
    ];
    for (name, enum_name, value) in expect {
        let r = &roles[name];
        assert_eq!(r["enum"], json!(enum_name), "{name} の enum");
        assert_eq!(r["value"], json!(value), "{name} の value");
        assert!(
            enum_of(&s, enum_name).iter().any(|v| v == value),
            "{name} は列挙の値"
        );
    }
}

#[test]
fn texts_hold_the_fixed_sentences() {
    // 実行体が出す日本語の文は schema が持つ（SP-264-026）
    let t = &schema()["x-core"]["texts"];
    assert_eq!(t["unread_non_text"], json!("テキストでないファイル"));
    assert_eq!(t["worklog_schema"], json!("formal-method.worklog/1"));
}

fn rust_sources(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
    for e in std::fs::read_dir(dir).expect("src を読める") {
        let p = e.expect("entry").path();
        if p.is_dir() {
            rust_sources(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// .rs の本文から文字列リテラル（"…"・r"…"・r#"…"#）の中身を取り出す。コメントは飛ばす。
/// 日本語のコメントに「計画」などの語が出るのは値の写しではないので、リテラルだけを走査する。
fn string_literals(src: &str) -> Vec<String> {
    let b: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let next = b.get(i + 1).copied();
        if c == '/' && next == Some('/') {
            while i < b.len() && b[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && next == Some('*') {
            i += 2;
            while i + 1 < b.len() && (b[i] != '*' || b[i + 1] != '/') {
                i += 1;
            }
            i += 2;
        } else if c == 'r' && (next == Some('"') || next == Some('#')) {
            let mut j = i + 1;
            let mut hashes = 0;
            while j < b.len() && b[j] == '#' {
                hashes += 1;
                j += 1;
            }
            if j < b.len() && b[j] == '"' {
                let close = format!("\"{}", "#".repeat(hashes));
                let rest: String = b[j + 1..].iter().collect();
                let end = rest.find(&close).unwrap_or(rest.len());
                out.push(rest[..end].to_string());
                i = j + 1 + rest[..end].chars().count() + close.chars().count();
            } else {
                i += 1;
            }
        } else if c == '"' {
            let mut lit = String::new();
            i += 1;
            while i < b.len() && b[i] != '"' {
                if b[i] == '\\' {
                    i += 1;
                }
                if i < b.len() {
                    lit.push(b[i]);
                }
                i += 1;
            }
            out.push(lit);
            i += 1;
        } else if c == '\'' && next == Some('\\') {
            // 文字のリテラルの escape '\n'・'\''・'\"'
            i += 3;
            while i < b.len() && b[i] != '\'' {
                i += 1;
            }
            i += 1;
        } else if c == '\'' && b.get(i + 2) == Some(&'\'') {
            // 文字のリテラル 'x'（"を含みうる）
            i += 3;
        } else {
            i += 1;
        }
    }
    out
}

#[test]
fn string_literals_skip_comments() {
    // 走査の補助そのものの確かめ: コメントの語は拾わず、リテラルは拾う
    let src = "// \"c\"\nlet a = \"x\\\"y\"; /* \"d\" */ let b = r#\"z\"#; let q = '\"';";
    let lits = string_literals(src);
    assert_eq!(lits, ["x\"y", "z"]);
}

#[test]
fn src_does_not_copy_schema_values() {
    // 値を src に写すと、schema を直しても実行体が古い値を使い続ける（字句の走査）。
    // binary の名前も走査に含める: --version は env!("CARGO_PKG_NAME") で出せる
    let s = schema();
    let x = &s["x-core"];
    let mut forbidden: Vec<String> = Vec::new();
    for name in [
        "Stage",
        "ConfirmationResult",
        "AssumptionBasisKind",
        "MappingRelation",
    ] {
        forbidden.extend(enum_of(&s, name));
    }
    for r in x["roles"].as_object().expect("roles").values() {
        forbidden.push(r["value"].as_str().expect("value").to_string());
    }
    for t in x["texts"].as_object().expect("texts").values() {
        forbidden.push(t.as_str().expect("text").to_string());
    }
    forbidden.push(x["binary"].as_str().expect("x-core の文字列").to_string());
    let mut files = Vec::new();
    rust_sources(&std::path::Path::new(MANIFEST_DIR).join("src"), &mut files);
    assert!(!files.is_empty(), "src に .rs がある");
    for f in files {
        let body = std::fs::read_to_string(&f).expect("src を読める");
        for lit in string_literals(&body) {
            for v in &forbidden {
                // リテラル全体が値と同じものを写しと見なす（「確認」「計画」のような短い値を部分で禁じると、
                // 値でない日本語のエラーの文まで書けなくなる。固定の文は {id} を埋める前の形で比べる）
                assert!(lit != *v, "{} のリテラルに schema の値 {v}", f.display());
            }
        }
    }
}

#[test]
fn role_outside_its_enum_exits_2() {
    // 名前付きの対応が列挙と食い違う schema では、誤った値を出す前に止まる（DD-11）
    let mut s = schema();
    s["x-core"]["roles"]["result_holds"]["value"] = json!("列挙に無い値");
    let path = temp_path("broken-role.schema.json");
    std::fs::write(&path, s.to_string()).expect("一時の schema を書ける");
    let input = json!({ "findings": [], "items": [] }).to_string();
    let p = path.to_str().expect("path");
    let out = run_env(
        &["review-tally"],
        &input,
        &[("FORMAL_METHOD_CORE_SCHEMA_OVERRIDE", p)],
    );
    let _ = std::fs::remove_file(&path);
    assert_eq!(out.code, Some(2), "stderr={}", out.stderr);
    assert_eq!(out.stdout, "");
    assert!(!out.stderr.trim().is_empty());
}

#[test]
fn override_with_the_real_schema_still_works() {
    // 上のテストが override の効かない build で偶然 exit 2 になっていないことを確かめる
    let input = json!({ "findings": [], "items": [] }).to_string();
    let out = run_env(
        &["review-tally"],
        &input,
        &[("FORMAL_METHOD_CORE_SCHEMA_OVERRIDE", common::SCHEMA_PATH)],
    );
    assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
}

#[test]
fn state_space_contracts_exist_and_require_meta_and_payload() {
    // FM-1 (#292): 全ての StateSpace に対応する Contract<Pascal> 定義が $defs にあり、
    // 共通ヘッダ ContractMeta と payload を必須欄に持つことを確かめる
    let s = schema();
    let spaces = enum_of(&s, "StateSpace");
    assert_eq!(
        spaces,
        [
            "request",
            "manifest",
            "inventory",
            "model",
            "mapping",
            "partitions",
            "plan",
            "checks",
            "reviews",
            "causes",
            "result",
        ]
    );
    for space in &spaces {
        let name = format!("Contract{}", pascal(space));
        let def = s["$defs"][&name]
            .as_object()
            .unwrap_or_else(|| panic!("$defs/{name} が無い"));
        let required = strs(def.get("required").expect("required"));
        assert!(
            required.iter().any(|r| r == "meta"),
            "$defs/{name} に required.meta が無い"
        );
        assert!(
            required.iter().any(|r| r == "payload"),
            "$defs/{name} に required.payload が無い"
        );
        assert_eq!(
            def["properties"]["meta"]["$ref"],
            json!("#/$defs/ContractMeta"),
            "$defs/{name}.properties.meta は ContractMeta を参照する"
        );
        assert_eq!(
            def["additionalProperties"],
            json!(false),
            "$defs/{name} は additionalProperties: false"
        );
        assert_eq!(
            def["properties"]["payload"]["additionalProperties"],
            json!(false),
            "$defs/{name}.properties.payload は additionalProperties: false"
        );
    }
}

/// 型の欄の名前を、$ref の先と入れ子（items・anyOf ほか）まで辿って集める。
fn field_names(
    s: &Value,
    node: &Value,
    seen: &mut std::collections::HashSet<String>,
    out: &mut Vec<String>,
) {
    match node {
        Value::Object(m) => {
            if let Some(r) = m.get("$ref").and_then(Value::as_str) {
                let name = r.rsplit('/').next().expect("ref");
                if seen.insert(name.to_string()) {
                    field_names(s, &s["$defs"][name], seen, out);
                }
            }
            if let Some(p) = m.get("properties").and_then(Value::as_object) {
                for (k, v) in p {
                    out.push(k.clone());
                    field_names(s, v, seen, out);
                }
            }
            for (k, v) in m {
                if k != "properties" && k != "$ref" {
                    field_names(s, v, seen, out);
                }
            }
        }
        Value::Array(a) => {
            for v in a {
                field_names(s, v, seen, out);
            }
        }
        _ => {}
    }
}

#[test]
fn state_space_contracts_forbid_caller_fields_inv_v3() {
    // INV-V3: 呼ぶ側や生成したスキルを示す欄を ContractMeta・DecisionLogEntry・各契約定義
    // （$ref の先や入れ子を含む）に置かない
    let s = schema();
    let forbidden_keys = [
        "caller",
        "called_by",
        "invoked_by",
        "checked_by",
        "parent_skill",
        "caller_skill",
        "producer_skill",
        "from_skill",
    ];
    // 走査が $ref の先まで届いていることの自己検査と、ContractMeta に producer が無いことの確認
    // （ドメイン型 Boundary には依存辺の送り手としての producer があるため、producer 禁止はメタデータに限定する）
    let mut meta_fields = Vec::new();
    field_names(
        &s,
        &s["$defs"]["ContractMeta"],
        &mut std::collections::HashSet::new(),
        &mut meta_fields,
    );
    assert!(
        meta_fields.iter().any(|f| f == "digest"),
        "field_names が ContractMeta -> InputDigest.digest に届いていない"
    );
    assert!(
        !meta_fields.iter().any(|f| f == "producer"),
        "INV-V3 違反: $defs/ContractMeta に生成スキル欄 producer がある"
    );

    let mut targets = vec![
        "ContractMeta".to_string(),
        "DecisionLogEntry".to_string(),
        "CodeTarget".to_string(),
    ];
    for space in enum_of(&s, "StateSpace") {
        targets.push(format!("Contract{}", pascal(&space)));
    }
    for name in targets {
        let def = &s["$defs"][&name];
        assert!(def.is_object(), "$defs/{name} が無い");
        let mut out = Vec::new();
        field_names(&s, def, &mut std::collections::HashSet::new(), &mut out);
        for key in forbidden_keys {
            assert!(
                !out.iter().any(|f| f == key),
                "INV-V3 違反: $defs/{name}（$ref 含む）に禁止欄 {key} がある"
            );
        }
    }
}

#[test]
fn p1_code_verification_contracts_accept_valid_and_reject_invalid() {
    use formal_method_core::contract::validate_against_def;
    use formal_method_core::types::{ApprovalGate, CodeTarget, ReportQuadrants, ReviewPolicy};

    let digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let meta = |space: &str| {
        json!({
            "schema_version": "1",
            "contract_kind": space,
            "run_id": "run-p1-test",
            "input_digests": [],
            "created_at": "2026-12-30T00:00:00Z"
        })
    };

    // 正常例: CodeTarget / ReviewPolicy / ApprovalGate / ReportQuadrants が schema と Rust 型の両方に適合する
    let code_target = json!({
        "language": "rust",
        "source_files": [{ "ref": "src/shipping.rs", "digest": digest }],
        "entry_symbol": "shipping::calc_fee",
        "spec_files": [{ "ref": "docs/spec.md", "digest": digest }],
        "allowed_assumptions": ["coupon_service_valid_amount"],
        "ci_command": "formal-method-core run-checks"
    });
    assert!(
        validate_against_def("CodeTarget", &code_target).is_empty(),
        "valid CodeTarget"
    );
    let parsed_target: CodeTarget = serde_json::from_value(code_target).expect("CodeTarget parse");
    assert_eq!(parsed_target.language, "rust");

    let review_policy = json!({
        "author_model_family": "anthropic",
        "stages": ["pre_plan", "post_proof"],
        "min_distinct_model_families": 2,
        "require_callsite_check": true,
        "lightweight_unreviewed": false
    });
    assert!(
        validate_against_def("ReviewPolicy", &review_policy).is_empty(),
        "valid ReviewPolicy"
    );
    let parsed_policy: ReviewPolicy =
        serde_json::from_value(review_policy.clone()).expect("ReviewPolicy parse");
    assert_eq!(parsed_policy.min_distinct_model_families, 2);

    let approval_gate = json!({
        "status": "ready_to_prove",
        "spec_annotated_only": true,
        "approved_at": null
    });
    assert!(
        validate_against_def("ApprovalGate", &approval_gate).is_empty(),
        "valid ApprovalGate"
    );
    let parsed_gate: ApprovalGate =
        serde_json::from_value(approval_gate.clone()).expect("ApprovalGate parse");
    assert!(parsed_gate.spec_annotated_only);

    let quadrants = json!({
        "proved": ["注文額 50 ドル以上で送料無料（値引き後金額ベース）"],
        "tested": ["画面表示の送料が 0 ドルになることを E2E で確認"],
        "assumptions": ["クーポンサービスが有効な値引き額を返す"],
        "out_of_scope": ["ページの読み込み速度"]
    });
    assert!(
        validate_against_def("ReportQuadrants", &quadrants).is_empty(),
        "valid ReportQuadrants"
    );
    let parsed_quadrants: ReportQuadrants =
        serde_json::from_value(quadrants.clone()).expect("ReportQuadrants parse");
    assert_eq!(parsed_quadrants.proved.len(), 1);

    // 拡張された ContractPlan / ContractReviews / ContractResult が validate_against_def を通る
    let contract_plan = json!({
        "meta": meta("plan"),
        "payload": {
            "selection": [],
            "checks": [],
            "sanity": [],
            "mutations": [],
            "review_policy": review_policy.clone(),
            "approval_gate": approval_gate
        }
    });
    assert!(
        validate_against_def("ContractPlan", &contract_plan).is_empty(),
        "valid ContractPlan with review_policy & approval_gate"
    );

    let contract_review = json!({
        "meta": meta("reviews"),
        "payload": {
            "aspect": "callsite",
            "reviewer_model": "model-b",
            "model_family": "openai",
            "review_stage": "post_proof",
            "passed_inputs": [],
            "items": [{ "ref": "p.1", "result": "成り立つ" }],
            "result": "成り立つ"
        }
    });
    assert!(
        validate_against_def("ContractReviews", &contract_review).is_empty(),
        "valid ContractReviews with model_family & review_stage"
    );

    let contract_result = json!({
        "meta": meta("result"),
        "payload": {
            "status": "完了",
            "verified_scope": {},
            "properties": [],
            "checks": [],
            "models": [],
            "confirmations": { "deterministic": [], "meaning": [], "judgments": [] },
            "unverified": [],
            "counterexamples": [],
            "causes": [],
            "questions": [],
            "records": {},
            "performance": {},
            "report_quadrants": quadrants,
            "assurance_level": "independently_reviewed_proof"
        }
    });
    assert!(
        validate_against_def("ContractResult", &contract_result).is_empty(),
        "valid ContractResult with report_quadrants & assurance_level"
    );

    // 異常例: JSON Schema 制約（additionalProperties / minItems / minimum / enum / minLength）と Rust 型の拒否
    let unknown_field = json!({
        "language": "rust",
        "source_files": [{ "ref": "src/shipping.rs", "digest": digest }],
        "entry_symbol": "shipping::calc_fee",
        "allowed_assumptions": [],
        "extra_unexpected": true
    });
    assert!(!validate_against_def("CodeTarget", &unknown_field).is_empty());
    assert!(serde_json::from_value::<CodeTarget>(unknown_field).is_err());

    let empty_sources = json!({
        "language": "rust",
        "source_files": [],
        "entry_symbol": "shipping::calc_fee",
        "allowed_assumptions": []
    });
    assert!(!validate_against_def("CodeTarget", &empty_sources).is_empty());

    let bad_language = json!({
        "language": "python",
        "source_files": [{ "ref": "src/shipping.py", "digest": digest }],
        "entry_symbol": "calc_fee",
        "allowed_assumptions": []
    });
    assert!(!validate_against_def("CodeTarget", &bad_language).is_empty());

    let mut zero_families = review_policy.clone();
    zero_families["min_distinct_model_families"] = json!(0);
    assert!(!validate_against_def("ReviewPolicy", &zero_families).is_empty());

    let mut no_author = review_policy.clone();
    no_author
        .as_object_mut()
        .unwrap()
        .remove("author_model_family");
    assert!(!validate_against_def("ReviewPolicy", &no_author).is_empty());

    for family in ["OpenAI", " ", "gpt", "a/b"] {
        let mut unknown_family = contract_review.clone();
        unknown_family["payload"]["model_family"] = json!(family);
        assert!(!validate_against_def("ContractReviews", &unknown_family).is_empty());
        let mut unknown_author = review_policy.clone();
        unknown_author["author_model_family"] = json!(family);
        assert!(!validate_against_def("ReviewPolicy", &unknown_author).is_empty());
    }

    let bad_gate_status = json!({
        "status": "unknown_status",
        "spec_annotated_only": true
    });
    assert!(!validate_against_def("ApprovalGate", &bad_gate_status).is_empty());

    let empty_quadrant_item = json!({
        "proved": [""],
        "tested": [],
        "assumptions": [],
        "out_of_scope": []
    });
    assert!(!validate_against_def("ReportQuadrants", &empty_quadrant_item).is_empty());

    let missing_required = json!({
        "proved": ["x"],
        "tested": []
    });
    assert!(!validate_against_def("ReportQuadrants", &missing_required).is_empty());
    assert!(serde_json::from_value::<ReportQuadrants>(missing_required).is_err());

    // 列挙の確認: ReviewAspect に callsite、ProofAssuranceLevel に独立レビュー済みと未レビューの区別がある
    let s = schema();
    assert!(enum_of(&s, "ReviewAspect").iter().any(|v| v == "callsite"));
    assert_eq!(enum_of(&s, "ReviewStage"), ["pre_plan", "post_proof"]);
    assert_eq!(
        enum_of(&s, "ProofAssuranceLevel"),
        [
            "independently_reviewed_proof",
            "unreviewed_tool_proof",
            "tested_only",
            "unverified"
        ]
    );
}
