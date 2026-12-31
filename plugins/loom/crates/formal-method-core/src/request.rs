//! 依頼の検査と正規化（`scripts/lib/request.mjs` の Rust 移植、SP-FORMALMETHOD-001）。

use crate::contract::validate_against_def;
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Serialize)]
pub struct RequestProblem {
    pub request_code: &'static str,
    pub item: Value,
    pub field: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct TargetFileMeta {
    pub workspace_path: Option<String>,
    pub text: bool,
    pub lines: usize,
}

#[derive(Debug, Clone)]
pub struct TargetFilesIndex {
    pub files: BTreeMap<String, TargetFileMeta>,
}

fn problem(code: &'static str, detail: impl Into<String>, field: Option<String>) -> RequestProblem {
    RequestProblem {
        request_code: code,
        item: Value::Null,
        field,
        detail: detail.into(),
    }
}

fn problem_with_item(
    code: &'static str,
    detail: impl Into<String>,
    item: Value,
    field: Option<String>,
) -> RequestProblem {
    RequestProblem {
        request_code: code,
        item,
        field,
        detail: detail.into(),
    }
}

fn esc_pointer(k: &str) -> String {
    k.replace('~', "~0").replace('/', "~1")
}

pub fn is_valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn is_valid_sha256(s: &str) -> bool {
    let Some(hex) = s.strip_prefix("sha256:") else {
        return false;
    };
    hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn is_valid_file_path(s: &str) -> bool {
    if s.is_empty() || s.starts_with('/') || s.ends_with('/') || s.contains('\\') {
        return false;
    }
    s.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

pub fn parse_span(s: &str) -> Option<(usize, usize)> {
    let rest = s.strip_prefix('L')?;
    let (a, b) = rest.split_once("-L")?;
    if a.is_empty() || b.is_empty() {
        return None;
    }
    if !a.bytes().all(|c| c.is_ascii_digit()) || !b.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let from: usize = a.parse().ok()?;
    let to: usize = b.parse().ok()?;
    if from >= 1 && to >= from {
        Some((from, to))
    } else {
        None
    }
}

fn is_valid_revision(s: &str) -> bool {
    !s.is_empty()
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

fn collect_unknown(
    obj: &Map<String, Value>,
    known: &[&str],
    at: &str,
    unknown_keys: &mut Vec<String>,
) {
    for k in obj.keys() {
        if !known.contains(&k.as_str()) {
            unknown_keys.push(format!("{at}/{}", esc_pointer(k)));
        }
    }
}

fn check_id(val: Option<&Value>, at: &str, problems: &mut Vec<RequestProblem>) {
    match val.and_then(Value::as_str) {
        Some(s) if !s.is_empty() => {
            if !is_valid_id(s) {
                problems.push(problem(
                    "shape_invalid",
                    "識別子に使えない文字がある",
                    Some(at.to_string()),
                ));
            }
        }
        _ => problems.push(problem(
            "shape_invalid",
            "識別子が空でない文字列でない",
            Some(at.to_string()),
        )),
    }
}

fn check_source_ref(
    val: &Value,
    at: &str,
    problems: &mut Vec<RequestProblem>,
    unknown_keys: &mut Vec<String>,
) {
    let Some(obj) = val.as_object() else {
        problems.push(problem(
            "shape_invalid",
            "出所が object でない",
            Some(at.to_string()),
        ));
        return;
    };
    collect_unknown(obj, &["target_id", "file", "span"], at, unknown_keys);
    check_id(obj.get("target_id"), &format!("{at}/target_id"), problems);
    match obj.get("file").and_then(Value::as_str) {
        Some(f) if is_valid_file_path(f) => {}
        _ => problems.push(problem(
            "shape_invalid",
            "file が FilePath でない",
            Some(format!("{at}/file")),
        )),
    }
    match obj.get("span").and_then(Value::as_str) {
        Some(sp) if parse_span(sp).is_some() => {}
        _ => problems.push(problem(
            "shape_invalid",
            "span が L<開始>-L<終了> でない",
            Some(format!("{at}/span")),
        )),
    }
}

fn check_pointer(
    val: &Value,
    at: &str,
    problems: &mut Vec<RequestProblem>,
    unknown_keys: &mut Vec<String>,
) {
    let Some(obj) = val.as_object() else {
        problems.push(problem(
            "shape_invalid",
            "Pointer が object でない",
            Some(at.to_string()),
        ));
        return;
    };
    match obj.get("kind").and_then(Value::as_str) {
        Some("target" | "goal" | "known_requirement") => {
            collect_unknown(obj, &["kind", "id"], at, unknown_keys);
            check_id(obj.get("id"), &format!("{at}/id"), problems);
        }
        Some("location") => {
            collect_unknown(
                obj,
                &["kind", "target_id", "file", "span"],
                at,
                unknown_keys,
            );
            check_id(obj.get("target_id"), &format!("{at}/target_id"), problems);
            match obj.get("file").and_then(Value::as_str) {
                Some(f) if is_valid_file_path(f) => {}
                _ => problems.push(problem(
                    "shape_invalid",
                    "file が FilePath でない",
                    Some(format!("{at}/file")),
                )),
            }
            if let Some(sp) = obj.get("span")
                && !sp.as_str().is_some_and(|s| parse_span(s).is_some())
            {
                problems.push(problem(
                    "shape_invalid",
                    "span が L<開始>-L<終了> でない",
                    Some(format!("{at}/span")),
                ));
            }
        }
        _ => problems.push(problem(
            "shape_invalid",
            "Pointer の kind が target・goal・known_requirement・location のどれでもない",
            Some(format!("{at}/kind")),
        )),
    }
}

fn check_statements(
    list: Option<&Value>,
    at: &str,
    missing_code: Option<&'static str>,
    problems: &mut Vec<RequestProblem>,
    unknown_keys: &mut Vec<String>,
) {
    let Some(val) = list else {
        if let Some(code) = missing_code {
            problems.push(problem(
                code,
                format!("{} が無い", &at[1..]),
                Some(at.to_string()),
            ));
        }
        return;
    };
    let Some(arr) = val.as_array() else {
        problems.push(problem("shape_invalid", "配列でない", Some(at.to_string())));
        return;
    };
    if arr.is_empty()
        && let Some(code) = missing_code
    {
        problems.push(problem(
            code,
            format!("{} が空", &at[1..]),
            Some(at.to_string()),
        ));
        return;
    }
    for (i, item) in arr.iter().enumerate() {
        let p = format!("{at}/{i}");
        let Some(obj) = item.as_object() else {
            problems.push(problem("shape_invalid", "object でない", Some(p)));
            continue;
        };
        collect_unknown(obj, &["id", "text", "source"], &p, unknown_keys);
        check_id(obj.get("id"), &format!("{p}/id"), problems);
        if !obj
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            problems.push(problem(
                "shape_invalid",
                "text が空でない文字列でない",
                Some(format!("{p}/text")),
            ));
        }
        if let Some(src) = obj.get("source") {
            check_source_ref(src, &format!("{p}/source"), problems, unknown_keys);
        }
    }
}

pub fn check_request_shape(req: &Value) -> (Vec<RequestProblem>, Vec<String>) {
    let mut problems = Vec::new();
    let mut unknown_keys = Vec::new();
    let Some(obj) = req.as_object() else {
        problems.push(problem(
            "shape_invalid",
            "依頼が object でない",
            Some(String::new()),
        ));
        return (problems, unknown_keys);
    };
    collect_unknown(
        obj,
        &[
            "targets",
            "goals",
            "known_requirements",
            "scope",
            "time_limit_seconds",
            "code_verification",
        ],
        "",
        &mut unknown_keys,
    );

    match obj.get("targets") {
        None => problems.push(problem(
            "target_missing",
            "対象が無い",
            Some("/targets".to_string()),
        )),
        Some(v) if !v.is_array() => problems.push(problem(
            "shape_invalid",
            "対象が配列でない",
            Some("/targets".to_string()),
        )),
        Some(v) => {
            let arr = v.as_array().unwrap();
            if arr.is_empty() {
                problems.push(problem(
                    "target_missing",
                    "対象が空",
                    Some("/targets".to_string()),
                ));
            } else {
                for (i, t) in arr.iter().enumerate() {
                    let p = format!("/targets/{i}");
                    let Some(tobj) = t.as_object() else {
                        problems.push(problem("shape_invalid", "対象が object でない", Some(p)));
                        continue;
                    };
                    collect_unknown(
                        tobj,
                        &["id", "location", "revision", "content_hash"],
                        &p,
                        &mut unknown_keys,
                    );
                    check_id(tobj.get("id"), &format!("{p}/id"), &mut problems);
                    match tobj.get("location") {
                        None => problems.push(problem(
                            "shape_invalid",
                            "location が無い",
                            Some(format!("{p}/location")),
                        )),
                        Some(lv) if !lv.as_str().is_some_and(|s| !s.is_empty()) => {
                            problems.push(problem(
                                "shape_invalid",
                                "location が空でない文字列でない",
                                Some(format!("{p}/location")),
                            ))
                        }
                        _ => {}
                    }
                    if let Some(rv) = tobj.get("revision")
                        && !rv.as_str().is_some_and(is_valid_revision)
                    {
                        problems.push(problem(
                            "shape_invalid",
                            "revision が git の版の名前でない",
                            Some(format!("{p}/revision")),
                        ));
                    }
                    if let Some(ch) = tobj.get("content_hash")
                        && !ch.as_str().is_some_and(is_valid_sha256)
                    {
                        problems.push(problem(
                            "shape_invalid",
                            "content_hash が Sha256 でない",
                            Some(format!("{p}/content_hash")),
                        ));
                    }
                }
            }
        }
    }

    check_statements(
        obj.get("goals"),
        "/goals",
        Some("goal_missing"),
        &mut problems,
        &mut unknown_keys,
    );
    if obj.contains_key("known_requirements") {
        check_statements(
            obj.get("known_requirements"),
            "/known_requirements",
            None,
            &mut problems,
            &mut unknown_keys,
        );
    }

    if let Some(scope_val) = obj.get("scope") {
        if let Some(s) = scope_val.as_object() {
            collect_unknown(s, &["include", "exclude"], "/scope", &mut unknown_keys);
            match s.get("include").and_then(Value::as_array) {
                Some(inc) if !inc.is_empty() => {
                    for (i, x) in inc.iter().enumerate() {
                        check_pointer(
                            x,
                            &format!("/scope/include/{i}"),
                            &mut problems,
                            &mut unknown_keys,
                        );
                    }
                }
                _ => problems.push(problem(
                    "shape_invalid",
                    "include が空でない配列でない",
                    Some("/scope/include".to_string()),
                )),
            }
            match s.get("exclude").and_then(Value::as_array) {
                Some(exc) => {
                    for (i, x) in exc.iter().enumerate() {
                        let p = format!("/scope/exclude/{i}");
                        let Some(xobj) = x.as_object() else {
                            problems.push(problem("shape_invalid", "object でない", Some(p)));
                            continue;
                        };
                        collect_unknown(xobj, &["item", "reason"], &p, &mut unknown_keys);
                        if let Some(item) = xobj.get("item") {
                            check_pointer(
                                item,
                                &format!("{p}/item"),
                                &mut problems,
                                &mut unknown_keys,
                            );
                        } else {
                            problems.push(problem(
                                "shape_invalid",
                                "Pointer が object でない",
                                Some(format!("{p}/item")),
                            ));
                        }
                        match xobj.get("reason") {
                            None => {
                                let item = xobj
                                    .get("item")
                                    .filter(|v| v.is_object())
                                    .cloned()
                                    .unwrap_or(Value::Null);
                                problems.push(problem_with_item(
                                    "exclude_without_reason",
                                    "除外の項目に理由が無い",
                                    item,
                                    Some(format!("{p}/reason")),
                                ));
                            }
                            Some(rv) if !rv.as_str().is_some_and(|s| !s.is_empty()) => {
                                problems.push(problem(
                                    "shape_invalid",
                                    "reason が空でない文字列でない",
                                    Some(format!("{p}/reason")),
                                ));
                            }
                            _ => {}
                        }
                    }
                }
                None => problems.push(problem(
                    "shape_invalid",
                    "exclude が配列でない",
                    Some("/scope/exclude".to_string()),
                )),
            }
        } else {
            problems.push(problem(
                "shape_invalid",
                "scope が object でない",
                Some("/scope".to_string()),
            ));
        }
    }

    if let Some(tl) = obj.get("time_limit_seconds") {
        let valid =
            tl.as_i64().is_some_and(|n| n >= 1) && tl.as_f64().is_some_and(|f| f.fract() == 0.0);
        if !valid {
            problems.push(problem(
                "time_limit_invalid",
                "時間の上限が 1 以上の整数でない",
                Some("/time_limit_seconds".to_string()),
            ));
        }
    }
    if let Some(conditions) = obj.get("code_verification") {
        for detail in validate_against_def("CodeVerification", conditions) {
            problems.push(problem(
                "shape_invalid",
                detail,
                Some("/code_verification".to_string()),
            ));
        }
    }

    for (key, at, kind_name) in [
        ("targets", "/targets", "target"),
        ("goals", "/goals", "goal"),
        (
            "known_requirements",
            "/known_requirements",
            "known_requirement",
        ),
    ] {
        let Some(arr) = obj.get(key).and_then(Value::as_array) else {
            continue;
        };
        let mut seen = BTreeSet::new();
        for (i, item) in arr.iter().enumerate() {
            let Some(id) = item
                .as_object()
                .and_then(|o| o.get("id"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen.insert(id.to_string()) {
                problems.push(problem_with_item(
                    "duplicate_id",
                    format!("{key} の id {id} が重なる"),
                    json!({ "kind": kind_name, "id": id }),
                    Some(format!("{at}/{i}/id")),
                ));
            }
        }
    }

    (problems, unknown_keys)
}

/// workspace からの path を書いた `file` に対し、書くべき `path` を示す文。当たるファイルが無ければ空。
pub fn path_hint<'a>(
    mut files: impl Iterator<Item = (&'a str, Option<&'a str>)>,
    file: &str,
) -> String {
    files
        .find(|(_, workspace_path)| *workspace_path == Some(file))
        .map(|(path, _)| format!("。file には path の {path} を書く"))
        .unwrap_or_default()
}

pub fn check_pointers(
    req: &Value,
    targets: &BTreeMap<String, Option<TargetFilesIndex>>,
) -> Vec<RequestProblem> {
    let mut problems = Vec::new();
    let Some(obj) = req.as_object() else {
        return problems;
    };
    let has_id = |key: &str, id: &str| -> bool {
        obj.get(key).and_then(Value::as_array).is_some_and(|arr| {
            arr.iter().any(|x| {
                x.as_object()
                    .and_then(|o| o.get("id"))
                    .and_then(Value::as_str)
                    == Some(id)
            })
        })
    };

    let check_loc = |target_id: &str, file: &str, span: Option<&str>| -> Option<String> {
        if !has_id("targets", target_id) {
            return Some(format!("依頼に無い対象 {target_id} を指す"));
        }
        let Some(Some(t)) = targets.get(target_id) else {
            return None;
        };
        let Some(f) = t.files.get(file) else {
            let files = t.files.iter();
            let hint = path_hint(
                files.map(|(path, f)| (path.as_str(), f.workspace_path.as_deref())),
                file,
            );
            return Some(format!(
                "対象 {target_id} の集まりに無いファイル {file} を指す{hint}"
            ));
        };
        let sp = span?;
        if !f.text {
            return Some(format!("バイナリか読めないファイル {file} の行を指す"));
        }
        match parse_span(sp) {
            Some((_, to)) if to <= f.lines => None,
            _ => Some(format!(
                "ファイル {file} の行数（{}）を超える範囲 {sp} を指す",
                f.lines
            )),
        }
    };

    for (key, at) in [
        ("goals", "/goals"),
        ("known_requirements", "/known_requirements"),
    ] {
        if let Some(arr) = obj.get(key).and_then(Value::as_array) {
            for (i, item) in arr.iter().enumerate() {
                if let Some(src) = item.get("source").and_then(Value::as_object) {
                    let tid = src.get("target_id").and_then(Value::as_str).unwrap_or("");
                    let file = src.get("file").and_then(Value::as_str).unwrap_or("");
                    let span = src.get("span").and_then(Value::as_str);
                    if let Some(why) = check_loc(tid, file, span) {
                        problems.push(problem_with_item(
                            "pointer_unresolved",
                            format!("出所が{why}"),
                            json!({ "kind": "location", "target_id": tid, "file": file, "span": span }),
                            Some(format!("{at}/{i}/source")),
                        ));
                    }
                }
            }
        }
    }

    let mut check_ptr = |p: &Value, at: String| {
        let Some(po) = p.as_object() else {
            return;
        };
        match po.get("kind").and_then(Value::as_str) {
            Some("location") => {
                let tid = po.get("target_id").and_then(Value::as_str).unwrap_or("");
                let file = po.get("file").and_then(Value::as_str).unwrap_or("");
                let span = po.get("span").and_then(Value::as_str);
                if let Some(why) = check_loc(tid, file, span) {
                    problems.push(problem_with_item(
                        "pointer_unresolved",
                        why,
                        p.clone(),
                        Some(at),
                    ));
                }
            }
            Some(kind @ ("target" | "goal" | "known_requirement")) => {
                let id = po.get("id").and_then(Value::as_str).unwrap_or("");
                let key = match kind {
                    "target" => "targets",
                    "goal" => "goals",
                    _ => "known_requirements",
                };
                if !has_id(key, id) {
                    problems.push(problem_with_item(
                        "pointer_unresolved",
                        format!("依頼に無い {kind} {id} を指す"),
                        p.clone(),
                        Some(at),
                    ));
                }
            }
            _ => {}
        }
    };

    if let Some(scope) = obj.get("scope").and_then(Value::as_object) {
        if let Some(inc) = scope.get("include").and_then(Value::as_array) {
            for (i, p) in inc.iter().enumerate() {
                check_ptr(p, format!("/scope/include/{i}"));
            }
        }
        if let Some(exc) = scope.get("exclude").and_then(Value::as_array) {
            for (i, x) in exc.iter().enumerate() {
                if let Some(item) = x.get("item") {
                    check_ptr(item, format!("/scope/exclude/{i}/item"));
                }
            }
        }
    }

    problems
}

pub fn normalize_request(req: &Value, fixed_by_id: &BTreeMap<String, Value>) -> Value {
    let norm_stmt = |s: &Value| -> Value {
        let mut m = Map::new();
        m.insert("id".into(), s["id"].clone());
        m.insert("text".into(), s["text"].clone());
        if let Some(src) = s.get("source").and_then(Value::as_object) {
            m.insert(
                "source".into(),
                json!({
                    "target_id": src["target_id"],
                    "file": src["file"],
                    "span": src["span"],
                }),
            );
        }
        Value::Object(m)
    };
    let norm_ptr = |p: &Value| -> Value {
        if p.get("kind").and_then(Value::as_str) == Some("location") {
            let mut m = Map::new();
            m.insert("kind".into(), json!("location"));
            m.insert("target_id".into(), p["target_id"].clone());
            m.insert("file".into(), p["file"].clone());
            if let Some(sp) = p.get("span") {
                m.insert("span".into(), sp.clone());
            }
            Value::Object(m)
        } else {
            json!({ "kind": p["kind"], "id": p["id"] })
        }
    };

    let targets: Vec<Value> = req["targets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            let id = t["id"].as_str().unwrap();
            let mut m = Map::new();
            m.insert("id".into(), t["id"].clone());
            m.insert("location".into(), t["location"].clone());
            if let Some(r) = t.get("revision") {
                m.insert("revision".into(), r.clone());
            }
            if let Some(h) = t.get("content_hash") {
                m.insert("content_hash".into(), h.clone());
            }
            if let Some(fixed) = fixed_by_id.get(id) {
                m.insert("fixed".into(), fixed.clone());
            }
            Value::Object(m)
        })
        .collect();

    let goals: Vec<Value> = req["goals"]
        .as_array()
        .unwrap()
        .iter()
        .map(norm_stmt)
        .collect();
    let known_requirements: Vec<Value> = req
        .get("known_requirements")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(norm_stmt).collect())
        .unwrap_or_default();

    let scope = if let Some(s) = req.get("scope").and_then(Value::as_object) {
        let include: Vec<Value> = s["include"]
            .as_array()
            .unwrap()
            .iter()
            .map(norm_ptr)
            .collect();
        let exclude: Vec<Value> = s["exclude"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| json!({ "item": norm_ptr(&x["item"]), "reason": x["reason"] }))
            .collect();
        json!({ "include": include, "exclude": exclude })
    } else {
        let mut include = Vec::new();
        for t in req["targets"].as_array().unwrap() {
            include.push(json!({ "kind": "target", "id": t["id"] }));
        }
        for g in req["goals"].as_array().unwrap() {
            include.push(json!({ "kind": "goal", "id": g["id"] }));
        }
        json!({ "include": include, "exclude": [] })
    };

    let mut out = Map::new();
    out.insert("targets".into(), Value::Array(targets));
    out.insert("goals".into(), Value::Array(goals));
    out.insert(
        "known_requirements".into(),
        Value::Array(known_requirements),
    );
    out.insert("scope".into(), scope);
    if let Some(tl) = req.get("time_limit_seconds") {
        out.insert("time_limit_seconds".into(), tl.clone());
    }
    if let Some(cv) = req.get("code_verification") {
        out.insert("code_verification".into(), cv.clone());
    }
    Value::Object(out)
}
