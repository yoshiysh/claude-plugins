//! `check-inventory`: 担当の下書きを受付の契約と照らし、欠陥が無いときだけ `out/inventory.json` を書く。

use crate::checks_common::defect;
use crate::contract::{validate_against_def, write_fixed_contract};
use crate::error::InputError;
use crate::ledger::register_contracts_in_ledger;
use crate::request::parse_span;
use crate::schema;
use crate::storage::{StateLock, StorageError};
use crate::types::{self, Pointer, Scanned, SourceRef};
use crate::verifiability::{self, load_contract, source_exists};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::Path;

const SPACE: &str = "inventory";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckInventoryInput {
    state_dir: String,
    created_at: String,
    draft: Value,
}

/// `$defs/InventoryDraft` のうち照合に使う欄。
#[derive(Deserialize)]
struct Draft {
    elements: Vec<Cited>,
    properties: Vec<Property>,
    external_dependencies: Vec<Cited>,
    questions: Vec<Cited>,
    unread: Vec<UnreadRange>,
}

/// id と出所を持つ項目。出所を省けるのは問いだけ。
#[derive(Deserialize)]
struct Cited {
    id: String,
    source: Option<SourceRef>,
}

#[derive(Deserialize)]
struct Property {
    id: String,
    source_ids: Vec<String>,
    formalizable: bool,
    nonformal_reason: Option<String>,
    #[serde(default)]
    blocked_by_question: Vec<String>,
}

#[derive(Deserialize)]
struct UnreadRange {
    target_id: String,
    file: String,
    span: Option<String>,
    reason: String,
}

/// manifest の対象のうち照合に使う欄。
#[derive(Deserialize)]
struct Target {
    id: String,
    files: Vec<TargetFile>,
}

#[derive(Deserialize)]
struct TargetFile {
    path: String,
    workspace_path: Option<String>,
    text: bool,
    lines: usize,
}

#[derive(Default, Deserialize)]
struct Scope {
    include: Vec<Pointer>,
    exclude: Vec<Excluded>,
}

#[derive(Deserialize)]
struct Excluded {
    item: Pointer,
}

/// `check-inventory` サブコマンド（状態空間 1 `inventory` の唯一の書き込み口: INV-V2）。
pub fn run_check_inventory(input: Value) -> Result<Value, InputError> {
    let input: CheckInventoryInput = types::parse(input)?;
    let state_dir = Path::new(&input.state_dir);
    let (request, request_digest) = load_contract(state_dir, "request")?;
    let (manifest, manifest_digest) = load_contract(state_dir, "manifest")?;
    let targets: Vec<Target> = types::parse(manifest["payload"]["targets"].clone())?;
    let scope: Option<Scope> = types::parse(request["payload"]["scope"].clone())?;

    let mut payload = input.draft;
    let malformed = validate_against_def("InventoryDraft", &payload);
    if !malformed.is_empty() {
        let defects = malformed
            .into_iter()
            .map(|text| defect("syntax", format!("draft:{text}"), text, None, None));
        return Ok(rejected(defects.collect()));
    }
    let draft: Draft = types::parse(payload.clone())?;
    let mut defects = reference_defects(&draft, &targets, &manifest);
    let diagnosed = types::parse(payload.clone())?;
    defects.extend(verifiability::defects(&diagnosed, &manifest));
    if !defects.is_empty() {
        return Ok(rejected(defects));
    }

    let scanned = scan(&targets, &scope.unwrap_or_default(), &draft.unread)?;
    payload["scanned"] = types::output(&scanned)?;
    if let Some(fields) = payload.as_object_mut() {
        fields.remove("unread");
    }
    let run_id = manifest["meta"]["run_id"].as_str().unwrap_or_default();
    let contract = json!({
        "meta": {
            "schema_version": schema::version(),
            "contract_kind": SPACE,
            "run_id": run_id,
            "input_digests": [
                { "contract": "request", "path": "out/request.json", "digest": request_digest },
                { "contract": "manifest", "path": "out/manifest.json", "digest": manifest_digest },
            ],
            "created_at": input.created_at,
        },
        "payload": payload,
    });
    let (path, digest) = write(state_dir, run_id, &input.created_at, &contract)
        .map_err(|e| InputError::new(e.message()))?;
    Ok(json!({ "ok": true, "defects": [], "contract": { "path": path, "digest": digest } }))
}

fn rejected(defects: Vec<Value>) -> Value {
    json!({ "ok": false, "defects": defects, "contract": null })
}

fn write(
    state_dir: &Path,
    run_id: &str,
    created_at: &str,
    contract: &Value,
) -> Result<(String, String), StorageError> {
    let _lock = StateLock::acquire(state_dir)?;
    let (path, digest) = write_fixed_contract(state_dir, SPACE, None, contract)?;
    register_contracts_in_ledger(state_dir, run_id, &[(SPACE, &path, &digest, created_at)])?;
    Ok((path, digest))
}

fn reference_defects(draft: &Draft, targets: &[Target], manifest: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let mut report = |kind: &str, key: String, text: String| {
        out.push(defect(kind, key, text, None, None));
    };

    let property_ids = draft.properties.iter().map(|p| p.id.as_str()).collect();
    for (name, label, ids) in [
        ("element", "要素", ids_of(&draft.elements)),
        ("property", "性質", property_ids),
        ("external", "外部依存", ids_of(&draft.external_dependencies)),
        ("question", "問い", ids_of(&draft.questions)),
    ] {
        let mut seen = BTreeSet::new();
        for id in ids.into_iter().filter(|id| !seen.insert(*id)) {
            let text = format!("{label}の id {id} が重なる");
            report("other", format!("{name}-dup:{id}"), text);
        }
    }

    for (name, label, items) in [
        ("element", "要素", &draft.elements),
        ("external", "外部依存", &draft.external_dependencies),
        ("question", "問い", &draft.questions),
    ] {
        for Cited { id, source } in items {
            if let Some(s) = source
                && !source_exists(manifest, s)
            {
                let why = missing_source(targets, &s.target_id, &s.file, Some(&s.span));
                let text = format!("{label} {id} の出所 {why}");
                report("reference", format!("{name}-source:{id}"), text);
            }
        }
    }
    for u in &draft.unread {
        let (target_id, file) = (&u.target_id, &u.file);
        let exists = match &u.span {
            Some(span) => {
                let source = SourceRef {
                    target_id: target_id.clone(),
                    file: file.clone(),
                    span: span.clone(),
                };
                source_exists(manifest, &source)
            }
            None => files_of(targets, target_id).any(|f| f.path == *file),
        };
        if !exists {
            let why = missing_source(targets, target_id, file, u.span.as_deref());
            let key = format!("unread-source:{target_id}:{file}");
            report("reference", key, format!("unread の {why}"));
        }
    }

    let elements: BTreeSet<&str> = ids_of(&draft.elements).into_iter().collect();
    let questions: BTreeSet<&str> = ids_of(&draft.questions).into_iter().collect();
    let mut bound = BTreeSet::new();
    for p in &draft.properties {
        let pid = &p.id;
        for sid in &p.source_ids {
            bound.insert(sid.as_str());
            if !elements.contains(sid.as_str()) {
                let text = format!("性質 {pid} の source_ids の {sid} が elements に無い");
                report("reference", format!("property-source:{pid}:{sid}"), text);
            }
        }
        for qid in &p.blocked_by_question {
            if !questions.contains(qid.as_str()) {
                let text =
                    format!("性質 {pid} の blocked_by_question の {qid} が questions に無い");
                report("reference", format!("property-question:{pid}:{qid}"), text);
            }
        }
        if !p.formalizable && p.nonformal_reason.as_deref().unwrap_or_default().is_empty() {
            let text = format!("形式化できない性質 {pid} に nonformal_reason が無い");
            report("other", format!("property-nonformal:{pid}"), text);
        }
    }
    for id in elements.difference(&bound) {
        let text = format!("要素 {id} がどの性質の source_ids にも無い");
        report("other", format!("element-unbound:{id}"), text);
    }
    out
}

fn ids_of(items: &[Cited]) -> Vec<&str> {
    items.iter().map(|i| i.id.as_str()).collect()
}

fn files_of<'a>(targets: &'a [Target], id: &str) -> impl Iterator<Item = &'a TargetFile> {
    let target = targets.iter().find(|t| t.id == id);
    target.into_iter().flat_map(|t| &t.files)
}

/// 出所が対象に無い理由。workspace からの path を書いていれば、使うべき `path` を示す。
fn missing_source(targets: &[Target], target_id: &str, file: &str, span: Option<&str>) -> String {
    let at = span.map_or_else(|| file.to_string(), |span| format!("{file}:{span}"));
    let missing = format!("{at} が manifest の対象 {target_id} のテキストの行に無い");
    let known = files_of(targets, target_id).any(|f| f.path == file);
    let meant =
        files_of(targets, target_id).find(|f| !known && f.workspace_path.as_deref() == Some(file));
    match meant {
        Some(f) => format!("{missing}。file には path の {} を書く", f.path),
        None => missing,
    }
}

/// 依頼の include から exclude と、担当が読めなかった箇所を引いた走査の記録。
fn scan(
    targets: &[Target],
    scope: &Scope,
    unread: &[UnreadRange],
) -> Result<Vec<Scanned>, InputError> {
    // 目標と既知の要求だけの include は場所を絞らない
    let everything = !scope.include.iter().any(is_place);
    let mut out = Vec::new();
    for target in targets {
        for file in &target.files {
            let row = |span: Option<String>, reason: Option<String>| Scanned {
                target_id: target.id.clone(),
                file: file.path.clone(),
                span,
                status: if reason.is_some() { "unread" } else { "read" }.to_string(),
                reason,
            };
            // 開始行と記録の組
            let mut rows = Vec::new();
            let mut skipped = BTreeSet::new();
            for u in unread {
                if u.target_id == target.id && u.file == file.path {
                    let (from, to) = lines_of(u.span.as_deref(), file)?;
                    skipped.extend(from..=to);
                    rows.push((from, row(u.span.clone(), Some(u.reason.clone()))));
                }
            }
            let excluded = spans_on(scope.exclude.iter().map(|x| &x.item), &target.id, file);
            let mut requested = spans_on(&scope.include, &target.id, file);
            if everything {
                requested.push(None);
            }
            if excluded.contains(&None) {
                requested.clear();
            }
            if !file.text {
                if rows.is_empty() && !requested.is_empty() {
                    let reason = schema::text("unread_non_text").to_string();
                    rows.push((1, row(None, Some(reason))));
                }
            } else if rows.is_empty() && excluded.is_empty() && requested.contains(&None) {
                rows.push((1, row(None, None)));
            } else {
                for span in excluded {
                    let (from, to) = lines_of(span, file)?;
                    skipped.extend(from..=to);
                }
                let mut lines = BTreeSet::new();
                for span in requested {
                    let (from, to) = lines_of(span, file)?;
                    lines.extend(from..=to);
                }
                for (from, to) in runs(lines.difference(&skipped)) {
                    rows.push((from, row(Some(format!("L{from}-L{to}")), None)));
                }
            }
            rows.sort_by_key(|(from, _)| *from);
            out.extend(rows.into_iter().map(|(_, row)| row));
        }
    }
    Ok(out)
}

fn is_place(p: &Pointer) -> bool {
    p.kind == "target" || p.kind == "location"
}

/// pointer がこのファイルを指す範囲（`None` はファイル全体）。指さなければ空。
fn spans_on<'a>(
    pointers: impl IntoIterator<Item = &'a Pointer>,
    target_id: &str,
    file: &TargetFile,
) -> Vec<Option<&'a str>> {
    let here = pointers.into_iter().filter(|p| match p.kind.as_str() {
        "target" => p.id.as_deref() == Some(target_id),
        "location" => {
            p.target_id.as_deref() == Some(target_id) && p.file.as_deref() == Some(&file.path)
        }
        _ => false,
    });
    here.map(|p| p.span.as_deref()).collect()
}

/// span の行をファイルの行数までに切る。`None` は全ての行。
fn lines_of(span: Option<&str>, file: &TargetFile) -> Result<(usize, usize), InputError> {
    let Some(span) = span else {
        return Ok((1, file.lines));
    };
    let (from, to) = parse_span(span)
        .ok_or_else(|| InputError::new(format!("{} の範囲 {span} を読めない", file.path)))?;
    Ok((from, to.min(file.lines)))
}

/// 昇順の行を、連続する範囲にまとめる。
fn runs<'a>(lines: impl Iterator<Item = &'a usize>) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    for &line in lines {
        match out.last_mut() {
            Some((_, to)) if *to + 1 == line => *to = line,
            _ => out.push((line, line)),
        }
    }
    out
}
