//! `check-inventory`: 担当の下書きを受付の契約と照らし、欠陥が無いときだけ `out/inventory.json` を確定する。
//! `schema-defs`: 担当が下書きの形を引く口。
mod common;

use common::{
    assert_conforms, assert_deterministic, assert_input_error_value, call, schema, temp_path, text,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const SUB: &str = "check-inventory";
const INVENTORY: &str = "out/inventory.json";
const CREATED_AT: &str = "2026-12-25T01:00:00Z";

/// 受付を済ませた状態空間。対象は id の順でなく t2・t1・t3 の順。
/// t1 と t2 は同じ名前の `spec.md`（3 行と 5 行）、t3 はテキストでないファイルを含むディレクトリ。
fn begin(scope: Option<Value>) -> PathBuf {
    let ws = temp_path("inventory-ws");
    for (name, body) in [
        ("a/spec.md", &b"a1\na2\na3\n"[..]),
        ("b/spec.md", b"b1\nb2\nb3\nb4\nb5\n"),
        ("mix/blob.bin", b"\0\x01\n"),
        ("mix/note.md", b"n1\nn2\nn3\nn4\nn5\nn6\n"),
        ("mix/sub/deep.md", b"d1\nd2\n"),
    ] {
        let path = ws.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }
    let target = |id: &str, location: &str| json!({ "id": id, "location": location });
    let mut request = json!({
        "targets": [target("t2", "b/spec.md"), target("t1", "a/spec.md"), target("t3", "mix")],
        "goals": [{ "id": "g1", "text": "目標" }],
        "known_requirements": [{ "id": "r1", "text": "既知の要求" }] });
    if let Some(scope) = scope {
        request["scope"] = scope;
    }
    let dir = temp_path("inventory-state");
    let out = call(
        "intake",
        &json!({ "state_dir": dir, "run_id": "run-1", "workspace": ws, "request": request,
            "created_at": "2026-12-25T00:00:00Z" }),
    );
    assert_eq!(out["ok"], json!(true), "{out}");
    dir
}

fn source(target: &str, file: &str, span: &str) -> Value {
    json!({ "target_id": target, "file": file, "span": span })
}

fn element(id: &str, source: Value) -> Value {
    json!({ "id": id, "kind": "requirement", "text": format!("要素 {id}"), "source": source })
}

/// 欠陥の無い下書き。p1 は t1 と t2 の要素をまたぎ、p2 は形式化しないので診断を持たない。
fn draft() -> Value {
    json!({
        "elements": [element("e1", source("t1", "spec.md", "L1-L1")),
                     element("e2", source("t2", "spec.md", "L5-L5"))],
        "properties": [
            { "id": "p1", "source_ids": ["e1", "e2"], "statement": "2 つの仕様が矛盾しない",
              "formalizable": true, "nonformal_reason": null },
            { "id": "p2", "source_ids": ["e2"], "statement": "文が読みやすい", "formalizable": false,
              "nonformal_reason": "数で表せない", "nonformal_method": "人が読む",
              "blocked_by_question": ["q1"] }],
        "external_dependencies": [
            { "id": "x1", "text": "外部の決済", "source": source("t3", "sub/deep.md", "L1-L2") }],
        "questions": [
            { "id": "q1", "text": "読み手は誰か", "source": source("t1", "spec.md", "L2-L2") },
            { "id": "q2", "text": "出所の無い問い" }],
        "verifiability": [{ "property_id": "p1", "gaps": [{ "code": "shared_state", "layer": "spec",
            "source": source("t2", "spec.md", "L4-L5"), "detail": "詳細", "improvement": "改善案",
            "handling": { "kind": "split", "reason": "理由" } }] }],
        "unread": [] })
}

fn input(dir: &Path, draft: &Value) -> Value {
    json!({ "state_dir": dir, "created_at": CREATED_AT, "draft": draft })
}

fn check(dir: &Path, draft: &Value) -> Value {
    let out = call(SUB, &input(dir, draft));
    assert_conforms(&out, "CheckInventoryOutput");
    out
}

fn read(dir: &Path, rel: &str) -> Value {
    serde_json::from_slice(&fs::read(dir.join(rel)).unwrap()).unwrap()
}

/// 下書きを確定し、書かれた payload を返す。
fn confirm(label: &str, dir: &Path, draft: &Value) -> Value {
    let out = check(dir, draft);
    assert_eq!(out["ok"], json!(true), "{label}: {out}");
    assert_eq!(out["defects"], json!([]), "{label}");
    read(dir, INVENTORY)["payload"].clone()
}

/// 状態空間の全てのファイル。
fn snapshot(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            out.extend(snapshot(&path));
        } else {
            let body = fs::read(&path).unwrap();
            out.insert(path, body);
        }
    }
    out
}

/// 確定の前と後の状態空間。欠陥のある下書きは、どちらのファイルも変えない。
struct Stage([PathBuf; 2]);

impl Stage {
    fn new() -> Self {
        let written = begin(None);
        confirm("対照", &written, &draft());
        Self([begin(None), written])
    }

    /// 欠陥を返す。
    fn reject(&self, label: &str, draft: &Value) -> Vec<Value> {
        let [first, second] = self.0.each_ref().map(|dir| {
            let before = snapshot(dir);
            let out = check(dir, draft);
            assert!(before == snapshot(dir), "{label}: 状態空間が変わった");
            assert_eq!(out["ok"], json!(false), "{label}: {out}");
            assert_eq!(out["contract"], Value::Null, "{label}");
            out["defects"].as_array().unwrap().clone()
        });
        assert_eq!(first, second, "{label}: 既にある inventory によらない");
        assert!(!first.is_empty(), "{label}");
        first
    }
}

fn keys(defects: &[Value]) -> Vec<&str> {
    let mut keys: Vec<&str> = defects.iter().map(|d| d["key"].as_str().unwrap()).collect();
    keys.sort_unstable();
    keys
}

fn set(draft: &mut Value, pointer: &str, value: Value) {
    *draft
        .pointer_mut(pointer)
        .unwrap_or_else(|| panic!("{pointer} が下書きに無い")) = value;
}

fn remove(draft: &mut Value, pointer: &str, key: &str) {
    let object = draft.pointer_mut(pointer).unwrap().as_object_mut().unwrap();
    assert!(object.remove(key).is_some(), "{pointer}/{key}");
}

fn push(draft: &mut Value, list: &str, item: Value) {
    draft[list].as_array_mut().unwrap().push(item);
}

/// `list` の `i` 番目を、id も含めて写す。
fn repeat(draft: &mut Value, list: &str, i: usize) {
    let copy = draft[list][i].clone();
    push(draft, list, copy);
}

#[test]
fn a_clean_draft_becomes_the_contract_that_the_next_steps_accept() {
    let dir = begin(None);
    let before = snapshot(&dir);
    let out = check(&dir, &draft());
    assert_eq!(out["ok"], json!(true), "{out}");
    assert_eq!(out["defects"], json!([]));

    let digest_of = |rel: &str, space: &str| {
        let input = json!({ "path": dir.join(rel), "expected_space": space });
        let valid = call("validate-contract", &input);
        assert_eq!(valid["ok"], json!(true), "{rel}: {valid}");
        valid["digest"].clone()
    };
    let digest = digest_of(INVENTORY, "inventory");
    let written = json!({ "path": INVENTORY, "digest": digest });
    assert_eq!(out["contract"], written);

    let contract = read(&dir, INVENTORY);
    let mut meta = contract["meta"].clone();
    let digests = meta["input_digests"].as_array_mut().unwrap();
    digests.sort_by_key(|d| d["path"].to_string());
    let intake = read(&dir, "out/manifest.json")["meta"].clone();
    let from = |space: &str| {
        let rel = format!("out/{space}.json");
        json!({ "contract": space, "path": rel, "digest": digest_of(&rel, space) })
    };
    assert_eq!(
        meta,
        json!({ "schema_version": intake["schema_version"], "contract_kind": "inventory",
            "run_id": "run-1", "input_digests": [from("manifest"), from("request")],
            "created_at": CREATED_AT })
    );
    let mut payload = contract["payload"].clone();
    remove(&mut payload, "", "scanned");
    let mut expected = draft();
    remove(&mut expected, "", "unread");
    assert_eq!(payload, expected);

    let ledger = call("ledger", &json!({ "state_dir": dir }));
    assert_eq!(ledger["mismatches"], json!([]));
    let entries = ledger["entries"].as_array().unwrap();
    let entry = json!({ "contract_kind": "inventory", "path": INVENTORY, "digest": digest,
        "created_at": CREATED_AT });
    assert!(entries.contains(&entry), "{ledger}");
    assert_eq!(entries.len(), 3, "受付の登録を残す: {ledger}");
    let status = call("status", &json!({ "state_dir": dir }));
    let spaces = status["spaces"].as_array().unwrap();
    let inventory = spaces.iter().find(|s| s["space"] == json!("inventory"));
    assert_eq!(inventory.unwrap()["state"], json!("fresh"), "{status}");
    let diagnosed = call("check-verifiability", &json!({ "state_dir": dir }));
    assert_eq!(diagnosed["ok"], json!(true), "{diagnosed}");
    assert_eq!(diagnosed["proceed"], json!(["p1"]));

    // 書くのは inventory と台帳だけ
    let mut after = snapshot(&dir);
    assert!(after.remove(&dir.join(INVENTORY)).is_some());
    let ledger = dir.join("ledger.json");
    assert_ne!(after.get(&ledger), before.get(&ledger));
    after.insert(ledger.clone(), before[&ledger].clone());
    assert!(after == before, "他のファイルが変わった");

    // 契約は payload のどの欄が欠けても通らない
    for key in contract["payload"].as_object().unwrap().keys() {
        let mut lacking = contract.clone();
        remove(&mut lacking, "/payload", key);
        let input = json!({ "contract": lacking, "expected_space": "inventory" });
        assert_eq!(
            call("validate-contract", &input)["ok"],
            json!(false),
            "{key}"
        );
    }
}

#[test]
fn the_same_input_gives_the_same_output_and_contract() {
    let dir = begin(None);
    let clean = input(&dir, &draft());
    call(SUB, &clean);
    let first = snapshot(&dir);
    assert_deterministic(SUB, &clean);
    assert!(first == snapshot(&dir));
    let mut broken = draft();
    set(&mut broken, "/questions", json!([]));
    repeat(&mut broken, "elements", 0);
    assert_deterministic(SUB, &input(&dir, &broken));
}

/// 下書きを変える手続き。
type Edit = fn(&mut Value);

/// 行は（違反、欠陥の key が含む語、欠陥の数）。
const MALFORMED: [(Edit, &[&str], usize); 11] = [
    (
        |d| set(d, "/elements/0/kind", json!("other")),
        &["elements[0].kind"],
        1,
    ),
    (
        |d| remove(d, "/elements/1", "text"),
        &["elements[1]", "text"],
        1,
    ),
    // 廃止した欄
    (
        |d| d["elements"][1]["source"]["quote_hash"] = json!("sha256:0"),
        &["elements[1].source", "quote_hash"],
        1,
    ),
    (
        |d| set(d, "/properties/0/statement", json!("")),
        &["properties[0].statement"],
        1,
    ),
    (
        |d| set(d, "/properties/0/source_ids", json!([])),
        &["properties[0].source_ids"],
        1,
    ),
    (
        |d| remove(d, "/properties/1", "formalizable"),
        &["properties[1]", "formalizable"],
        1,
    ),
    // id・text・source が無い
    (
        |d| push(d, "external_dependencies", json!({})),
        &["external_dependencies[1]"],
        3,
    ),
    (
        |d| set(d, "/questions/0/text", json!("")),
        &["questions[0].text"],
        1,
    ),
    (
        |d| remove(d, "/verifiability/0", "gaps"),
        &["verifiability[0]", "gaps"],
        1,
    ),
    (
        |d| {
            set(
                d,
                "/unread",
                json!([{ "target_id": "t1", "file": "spec.md", "span": null }]),
            )
        },
        &["unread[0]", "reason"],
        1,
    ),
    // 走査範囲は CLI が作る
    (|d| d["scanned"] = json!([]), &["scanned"], 1),
];

#[test]
fn every_malformed_field_is_returned_at_once_before_the_references() {
    let stage = Stage::new();
    let of = |defects: &[Value], words: &[&str]| {
        keys(defects)
            .iter()
            .filter(|k| words.iter().all(|w| k.contains(w)))
            .count()
    };
    let assert_syntax = |label: &str, defects: &[Value], count: usize| {
        assert_eq!(defects.len(), count, "{label}: {defects:?}");
        for d in defects {
            assert_eq!(d["kind"], json!("syntax"), "{label}: {d}");
            let key = d["key"].as_str().unwrap();
            assert!(key.starts_with("draft:"), "{label}: {d}");
        }
    };
    // 参照の欠陥も持つが、形の違反があるうちは照らさない
    let mut all = draft();
    repeat(&mut all, "questions", 1);
    for (edit, words, count) in MALFORMED {
        let label = words.join(" ");
        let mut one = draft();
        edit(&mut one);
        let defects = stage.reject(&label, &one);
        assert_syntax(&label, &defects, count);
        assert_eq!(of(&defects, words), count, "{label}: {defects:?}");
        edit(&mut all);
    }
    let defects = stage.reject("全て", &all);
    let total = MALFORMED.iter().map(|(_, _, count)| count).sum();
    assert_syntax("全て", &defects, total);
    for (_, words, count) in MALFORMED {
        assert_eq!(of(&defects, words), count, "{words:?}: {defects:?}");
    }
    for not_object in [json!([]), json!("x"), Value::Null] {
        let label = not_object.to_string();
        assert_syntax(&label, &stage.reject(&label, &not_object), 1);
    }
}

#[test]
fn every_broken_reference_is_returned() {
    let bad_source = |pointer: &'static str, target: &str, file: &str, span: &str| {
        let bad = source(target, file, span);
        Box::new(move |d: &mut Value| set(d, pointer, bad.clone())) as Box<dyn Fn(&mut Value)>
    };
    let e1 =
        |target: &str, file: &str, span: &str| bad_source("/elements/0/source", target, file, span);
    let edit = |e: Edit| Box::new(e) as Box<dyn Fn(&mut Value)>;
    let unread = |target: &str, file: &str, span: Value| {
        let row = json!({ "target_id": target, "file": file, "span": span, "reason": "読めない" });
        Box::new(move |d: &mut Value| push(d, "unread", row.clone())) as Box<dyn Fn(&mut Value)>
    };
    let no_reason = |reason: Value| {
        Box::new(move |d: &mut Value| set(d, "/properties/1/nonformal_reason", reason.clone()))
            as Box<dyn Fn(&mut Value)>
    };
    // 行は（下書きの変え方、欠陥の key の全て）
    let cases = [
        (edit(|d| repeat(d, "elements", 0)), &["element-dup:e1"][..]),
        (edit(|d| repeat(d, "properties", 1)), &["property-dup:p2"]),
        (edit(|d| repeat(d, "questions", 0)), &["question-dup:q1"]),
        (
            edit(|d| repeat(d, "external_dependencies", 0)),
            &["external-dup:x1"],
        ),
        // t1 の spec.md は 3 行。同じ名前の t2 の 5 行とは照らさない
        (e1("t1", "spec.md", "L4-L4"), &["element-source:e1"]),
        (e1("t1", "spec.md", "L3-L4"), &["element-source:e1"]),
        (e1("t2", "spec.md", "L5-L6"), &["element-source:e1"]),
        (e1("t1", "no.md", "L1-L1"), &["element-source:e1"]),
        (e1("t9", "spec.md", "L1-L1"), &["element-source:e1"]),
        (e1("t3", "blob.bin", "L1-L1"), &["element-source:e1"]),
        (
            bad_source(
                "/external_dependencies/0/source",
                "t3",
                "sub/deep.md",
                "L2-L3",
            ),
            &["external-source:x1"],
        ),
        (
            bad_source("/questions/0/source", "t1", "spec.md", "L4-L4"),
            &["question-source:q1"],
        ),
        (
            unread("t1", "spec.md", json!("L3-L4")),
            &["unread-source:t1:spec.md"],
        ),
        (
            unread("t3", "no.md", json!(null)),
            &["unread-source:t3:no.md"],
        ),
        (
            unread("t9", "spec.md", json!(null)),
            &["unread-source:t9:spec.md"],
        ),
        (
            edit(|d| push(&mut d["properties"][0], "source_ids", json!("e9"))),
            &["property-source:p1:e9"],
        ),
        (
            edit(|d| set(d, "/properties/1/blocked_by_question", json!(["q1", "q9"]))),
            &["property-question:p2:q9"],
        ),
        (no_reason(json!(null)), &["property-nonformal:p2"]),
        (no_reason(json!("")), &["property-nonformal:p2"]),
        (
            edit(|d| {
                push(
                    d,
                    "elements",
                    element("e3", source("t1", "spec.md", "L2-L2")),
                )
            }),
            &["element-unbound:e3"],
        ),
        (
            edit(|d| set(d, "/verifiability", json!([]))),
            &["verifiability-missing:p1"],
        ),
        (
            bad_source("/verifiability/0/gaps/0/source", "t2", "spec.md", "L5-L6"),
            &["verifiability-source:p1:shared_state"],
        ),
        // 種類の違う欠陥が重なっても、最初の 1 件で止まらない
        (
            edit(|d| {
                repeat(d, "elements", 0);
                set(d, "/elements/1/source/span", json!("L6-L6"));
                push(
                    d,
                    "elements",
                    element("e3", source("t1", "spec.md", "L2-L2")),
                );
                set(d, "/properties/0/source_ids", json!(["e8", "e9"]));
                set(d, "/properties/1/nonformal_reason", json!(null));
                set(d, "/questions", json!([]));
                set(d, "/verifiability", json!([]));
            }),
            &[
                "element-dup:e1",
                "element-source:e2",
                "element-unbound:e1",
                "element-unbound:e3",
                "property-nonformal:p2",
                "property-question:p2:q1",
                "property-source:p1:e8",
                "property-source:p1:e9",
                "verifiability-missing:p1",
            ],
        ),
    ];
    let stage = Stage::new();
    for (edit, expected) in cases {
        let label = format!("{expected:?}");
        let mut broken = draft();
        edit(&mut broken);
        let defects = stage.reject(&label, &broken);
        let mut got = keys(&defects);
        // 重複した要素が未結合のとき、何件に数えるかは決めない
        got.dedup();
        assert_eq!(got, expected, "{defects:?}");
        for d in &defects {
            assert_ne!(d["kind"], json!("syntax"), "{label}: {d}");
        }
    }
}

#[test]
fn a_draft_at_the_boundary_is_accepted() {
    let cases: [(&str, Edit); 5] = [
        ("行数ちょうど", |d| {
            set(d, "/elements/0/source/span", json!("L1-L3"));
        }),
        ("種類が違えば同じ id でよい", |d| {
            set(d, "/external_dependencies/0/id", json!("e1"));
            set(d, "/questions/1/id", json!("p1"));
        }),
        ("外部依存・問いが無い", |d| {
            set(d, "/external_dependencies", json!([]));
            set(d, "/questions", json!([]));
            set(d, "/properties/1/blocked_by_question", json!([]));
        }),
        ("性質が 1 つの対象に閉じる", |d| {
            set(d, "/properties/0/source_ids", json!(["e1"]));
        }),
        ("妨げが無い", |d| {
            set(d, "/verifiability/0/gaps", json!([]))
        }),
    ];
    for (label, edit) in cases {
        let mut accepted = draft();
        edit(&mut accepted);
        let payload = confirm(label, &begin(None), &accepted);
        for (key, value) in payload.as_object().unwrap() {
            if key != "scanned" {
                assert_eq!(value, &accepted[key], "{label}: {key}");
            }
        }
    }
}

/// workspace からの path は受け付けず、manifest の `path` を示す。
#[test]
fn a_workspace_path_is_rejected_with_the_path_to_write() {
    let stage = Stage::new();
    for (target, wrong, right) in [
        ("t1", "a/spec.md", "spec.md"),
        ("t3", "mix/sub/deep.md", "sub/deep.md"),
    ] {
        let mut broken = draft();
        let bad = source(target, wrong, "L1-L1");
        for list in ["elements", "external_dependencies", "questions"] {
            set(&mut broken, &format!("/{list}/0/source"), bad.clone());
        }
        let mut unread = bad;
        unread["reason"] = json!("読めない");
        push(&mut broken, "unread", unread);
        let defects = stage.reject(wrong, &broken);
        let unread_key = format!("unread-source:{target}:{wrong}");
        assert_eq!(
            keys(&defects),
            [
                "element-source:e1",
                "external-source:x1",
                "question-source:q1",
                &unread_key
            ]
        );
        for d in &defects {
            // 正しい path は誤った path の一部なので、誤った方を除いてから探す
            let rest = d["text"].as_str().unwrap().replace(wrong, "");
            assert!(rest.contains(right), "{right} を示さない: {d}");
        }
    }
}

fn row(target: &str, file: &str, span: Option<&str>, reason: Option<&str>) -> Value {
    let status = if reason.is_some() { "unread" } else { "read" };
    json!({ "target_id": target, "file": file, "span": span, "status": status, "reason": reason })
}

/// 走査の記録は、依頼の include から exclude と担当の unread を引いた範囲。範囲外の対象とファイルは載せない。
#[test]
fn scanned_is_the_requested_scope_minus_the_unread_ranges() {
    let non_text = text("unread_non_text");
    let whole = |file| row("t3", file, None, None);
    let (t2, t1) = (
        || row("t2", "spec.md", None, None),
        || row("t1", "spec.md", None, None),
    );
    let blob = || row("t3", "blob.bin", None, Some(&non_text));
    let deep = || whole("sub/deep.md");
    let t3 = || vec![blob(), whole("note.md"), deep()];
    let all = || [vec![t2(), t1()], t3()].concat();
    // note.md の記録だけが変わる、全対象の記録
    let around = |rows: Vec<Value>| [vec![t2(), t1(), blob()], rows, vec![deep()]].concat();
    let location = |file: &str, span: Option<&str>| {
        let mut p = json!({ "kind": "location", "target_id": "t3", "file": file });
        if let Some(span) = span {
            p["span"] = json!(span);
        }
        p
    };
    let target = |id: &str| json!({ "kind": "target", "id": id });
    let goal = || json!({ "kind": "goal", "id": "g1" });
    let known = || json!({ "kind": "known_requirement", "id": "r1" });
    let scope = |include: Vec<Value>, exclude: Vec<Value>| {
        let exclude: Vec<Value> = exclude
            .iter()
            .map(|item| json!({ "item": item, "reason": "理由" }))
            .collect();
        Some(json!({ "include": include, "exclude": exclude }))
    };
    let include = |items: Vec<Value>| scope(items, vec![]);
    // 全対象から除く
    let exclude = |items: Vec<Value>| scope(vec![goal()], items);
    let note = |span| location("note.md", Some(span));
    let read = |span| row("t3", "note.md", Some(span), None);
    let unread = |span| row("t3", "note.md", span, Some("読めない"));

    // 行は（名前、依頼の範囲、担当が読めなかった t3 の file と span、走査の記録）
    type Case<'a> = (
        &'a str,
        Option<Value>,
        Vec<(&'a str, Option<&'a str>)>,
        Vec<Value>,
    );
    let cases: Vec<Case> = vec![
        ("範囲の指定が無い", None, vec![], all()),
        (
            "目標と既知の要求だけ",
            include(vec![goal(), known()]),
            vec![],
            all(),
        ),
        (
            "挙げない対象は範囲外",
            include(vec![target("t3"), goal()]),
            vec![],
            t3(),
        ),
        (
            "location の span",
            include(vec![note("L2-L3"), note("L5-L5")]),
            vec![],
            vec![read("L2-L3"), read("L5-L5")],
        ),
        (
            "隣り合う span",
            include(vec![note("L4-L5"), note("L2-L3")]),
            vec![],
            vec![read("L2-L5")],
        ),
        (
            "部分的に重なる span",
            include(vec![note("L2-L4"), note("L3-L5")]),
            vec![],
            vec![read("L2-L5")],
        ),
        (
            "span の無い location と別の対象",
            include(vec![location("sub/deep.md", None), target("t1")]),
            vec![],
            vec![t1(), deep()],
        ),
        (
            "同じファイルに span の有無が混ざる",
            include(vec![note("L2-L3"), location("note.md", None)]),
            vec![],
            vec![whole("note.md")],
        ),
        (
            "同じ対象の target と location",
            include(vec![note("L2-L3"), target("t3")]),
            vec![],
            t3(),
        ),
        (
            "テキストでない location",
            include(vec![location("blob.bin", None)]),
            vec![],
            vec![blob()],
        ),
        (
            "対象を除く",
            exclude(vec![target("t3")]),
            vec![],
            vec![t2(), t1()],
        ),
        (
            "ファイルを除く",
            exclude(vec![location("note.md", None), location("blob.bin", None)]),
            vec![],
            vec![t2(), t1(), deep()],
        ),
        (
            "行を除く",
            exclude(vec![note("L2-L3")]),
            vec![],
            around(vec![read("L1-L1"), read("L4-L6")]),
        ),
        (
            "location の span から行を除く",
            scope(vec![note("L2-L5")], vec![note("L1-L2"), note("L4-L4")]),
            vec![],
            vec![read("L3-L3"), read("L5-L5")],
        ),
        (
            "目標と既知の要求の除外は行を引かない",
            scope(vec![target("t3")], vec![goal(), known()]),
            vec![],
            t3(),
        ),
        (
            "除外と unread",
            exclude(vec![note("L1-L2")]),
            vec![("note.md", Some("L4-L4"))],
            around(vec![read("L3-L3"), unread(Some("L4-L4")), read("L5-L6")]),
        ),
        (
            "unread が先頭",
            None,
            vec![("note.md", Some("L1-L1"))],
            around(vec![unread(Some("L1-L1")), read("L2-L6")]),
        ),
        (
            "unread が末尾",
            None,
            vec![("note.md", Some("L6-L6"))],
            around(vec![read("L1-L5"), unread(Some("L6-L6"))]),
        ),
        (
            "unread が 2 つ",
            None,
            vec![("note.md", Some("L2-L2")), ("note.md", Some("L5-L5"))],
            around(vec![
                read("L1-L1"),
                unread(Some("L2-L2")),
                read("L3-L4"),
                unread(Some("L5-L5")),
                read("L6-L6"),
            ]),
        ),
        (
            "unread が全ての行",
            None,
            vec![("note.md", Some("L1-L6"))],
            around(vec![unread(Some("L1-L6"))]),
        ),
        (
            "unread がファイル全体",
            None,
            vec![("note.md", None)],
            around(vec![unread(None)]),
        ),
        (
            "span の中の unread",
            include(vec![note("L2-L5")]),
            vec![("note.md", Some("L3-L3"))],
            vec![read("L2-L2"), unread(Some("L3-L3")), read("L4-L5")],
        ),
        (
            "範囲外のファイルへの unread",
            include(vec![location("sub/deep.md", None)]),
            vec![("note.md", Some("L2-L3"))],
            vec![unread(Some("L2-L3")), deep()],
        ),
        (
            "テキストでないファイルへの unread",
            include(vec![location("blob.bin", None)]),
            vec![("blob.bin", None)],
            vec![row("t3", "blob.bin", None, Some("読めない"))],
        ),
    ];
    // 走査の記録だけを見る。テキストの行が範囲に無い行もあるので、出所を持たない下書きを使う
    let no_source = json!({ "elements": [], "properties": [], "external_dependencies": [],
        "questions": [], "verifiability": [], "unread": [] });
    let mut wrong = Vec::new();
    for (label, scope, ranges, expected) in cases {
        let mut given = no_source.clone();
        for (file, span) in ranges {
            let range = json!({ "target_id": "t3", "file": file, "span": span,
                "reason": "読めない" });
            push(&mut given, "unread", range);
        }
        let payload = confirm(label, &begin(scope), &given);
        if payload["scanned"] != json!(expected) {
            wrong.push(format!("{label}: {}", payload["scanned"]));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// 出所は、全ての行が依頼の範囲に入っていなければならない。
#[test]
fn every_source_lies_in_the_requested_scope() {
    // 範囲は t1 の全体と、note.md の L2-L3・L5-L5
    let location = |span: &str| json!({ "kind": "location", "target_id": "t3", "file": "note.md", "span": span });
    let dir = begin(Some(json!({
        "include": [{ "kind": "target", "id": "t1" }, location("L2-L2"), location("L3-L5")],
        "exclude": [{ "item": location("L4-L4"), "reason": "理由" }] })));
    // 列は（出所の場所、範囲外の key、manifest に無いときの key）
    let places = [
        (
            "/elements/0/source",
            "element-scope:e1",
            "element-source:e1",
        ),
        (
            "/external_dependencies/0/source",
            "external-scope:x1",
            "external-source:x1",
        ),
        (
            "/questions/0/source",
            "question-scope:q1",
            "question-source:q1",
        ),
        (
            "/verifiability/0/gaps/0/source",
            "gap-scope:p1:shared_state",
            "verifiability-source:p1:shared_state",
        ),
    ];
    let mut inside = draft();
    set(
        &mut inside,
        "/elements/1/source",
        source("t1", "spec.md", "L1-L1"),
    );
    for (place, _, _) in places {
        set(&mut inside, place, source("t1", "spec.md", "L1-L1"));
    }
    enum Expect {
        Accepted,
        OutOfScope,
        NotInManifest,
    }
    use Expect::{Accepted, NotInManifest, OutOfScope};
    let cases = [
        ("t1", "spec.md", "L1-L3", Accepted),
        ("t3", "note.md", "L2-L3", Accepted),
        ("t3", "note.md", "L5-L5", Accepted),
        // 挙げない対象とファイル
        ("t2", "spec.md", "L1-L1", OutOfScope),
        ("t3", "sub/deep.md", "L1-L1", OutOfScope),
        // 除外した行
        ("t3", "note.md", "L4-L4", OutOfScope),
        // 一部だけ範囲に入る
        ("t3", "note.md", "L1-L2", OutOfScope),
        ("t3", "note.md", "L3-L4", OutOfScope),
        ("t3", "note.md", "L2-L5", OutOfScope),
        ("t3", "note.md", "L5-L6", OutOfScope),
        // manifest に無い行は、範囲外でも範囲の欠陥を重ねない
        ("t1", "spec.md", "L3-L4", NotInManifest),
        ("t2", "spec.md", "L5-L6", NotInManifest),
    ];
    let before = snapshot(&dir);
    let reject = |label: &str, given: &Value, expected: &[&str]| {
        let out = check(&dir, given);
        assert_eq!(out["ok"], json!(false), "{label}: {out}");
        assert!(before == snapshot(&dir), "{label}: 状態空間が変わった");
        let defects = out["defects"].as_array().unwrap();
        assert_eq!(keys(defects), expected, "{label}");
        for d in defects {
            if d["key"].as_str().unwrap().contains("-scope:") {
                assert_eq!(d["kind"], json!("reference"), "{label}: {d}");
            }
        }
    };
    let mut accepted = Vec::new();
    let mut all_outside = inside.clone();
    for (target, file, span, expect) in cases {
        for (place, scope_key, source_key) in places {
            let label = format!("{place} {target}:{file}:{span}");
            let mut given = inside.clone();
            set(&mut given, place, source(target, file, span));
            match expect {
                Accepted => accepted.push((label, given)),
                OutOfScope => reject(&label, &given, &[scope_key]),
                NotInManifest => reject(&label, &given, &[source_key]),
            }
        }
    }
    for (place, _, _) in places {
        set(&mut all_outside, place, source("t2", "spec.md", "L1-L1"));
    }
    let mut all_keys = places.map(|(_, scope_key, _)| scope_key);
    all_keys.sort_unstable();
    reject("全て範囲外", &all_outside, &all_keys);
    for (label, given) in accepted {
        confirm(&label, &dir, &given);
    }
}

#[test]
fn a_state_without_a_readable_request_and_manifest_is_an_input_error() {
    let dir = begin(None);
    let clean = input(&dir, &draft());
    let assert_refused = |input: &Value| {
        let before = snapshot(&dir);
        assert_input_error_value(SUB, input);
        assert!(before == snapshot(&dir), "{input}");
    };
    for rel in ["out/request.json", "out/manifest.json"] {
        let path = dir.join(rel);
        let original = fs::read(&path).unwrap();
        for body in ["{", "{}"] {
            fs::write(&path, body).unwrap();
            assert_refused(&clean);
        }
        fs::remove_file(&path).unwrap();
        assert_refused(&clean);
        fs::write(&path, original).unwrap();
    }
    let mut unknown = clean.clone();
    unknown["scope"] = json!(null);
    assert_refused(&unknown);
    for key in ["state_dir", "created_at", "draft"] {
        let mut lacking = clean.clone();
        remove(&mut lacking, "", key);
        assert_refused(&lacking);
    }
    confirm("戻した後", &dir, &draft());
}

/// 担当は schema のファイルを読めないので、出力だけで下書きの形が全て分かること。
#[test]
fn schema_defs_returns_the_definitions_and_everything_they_refer_to() {
    let all = schema()["$defs"].clone();
    // 列は（引く名前、その定義から `$ref` で辿り着く定義の全件）
    let cases: [(&[&str], &[&str]); 5] = [
        (&["Span"], &[]),
        // 配列（anyOf）の中の参照
        (&["Pointer"], &["Id", "Span", "TargetFilePath"]),
        (
            &["CheckInventoryInput"],
            &[
                "Certificate",
                "ExternalDependency",
                "FilePath",
                "Id",
                "InventoryDraft",
                "InventoryElement",
                "InventoryProperty",
                "PropertyKind",
                "Question",
                "SourceRef",
                "Span",
                "StateSpaceSize",
                "TargetFilePath",
                "UnreadRange",
                "Verifiability",
                "VerifiabilityGap",
                "VerifiabilityGapCode",
            ],
        ),
        (
            &["IntakeRequest"],
            &[
                "CodeLanguage",
                "CodeVerification",
                "Digest",
                "Id",
                "Pointer",
                "RequestStatement",
                "RequestTarget",
                "ReviewStage",
                "SourceRef",
                "Span",
                "TargetFilePath",
            ],
        ),
        // 引いた名前どうしが参照し合い、同じ定義へ重ねて届く
        (
            &["SourceRef", "RequestStatement", "Span"],
            &["Id", "TargetFilePath"],
        ),
    ];
    for (names, reached) in cases {
        let input = json!({ "names": names });
        let out = call("schema-defs", &input);
        assert_conforms(&out, "SchemaDefsOutput");
        let expected: Map<String, Value> = names
            .iter()
            .chain(reached)
            .map(|name| (name.to_string(), all[name].clone()))
            .collect();
        assert_eq!(out["defs"], Value::Object(expected), "{names:?}");
        assert_deterministic("schema-defs", &input);
    }
    for names in [
        json!(["NoSuchDef"]),
        json!(["Span", "NoSuchDef"]),
        json!([]),
    ] {
        assert_input_error_value("schema-defs", &json!({ "names": names }));
    }
}
