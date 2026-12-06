//! 受付・対象取得・指紋固定・AC-13 フォールバック（`scripts/lib/intake.mjs` の Rust 移植 + `intake` サブコマンド）。

use crate::contract::write_fixed_contract;
use crate::error::InputError;
use crate::ledger::register_contracts_in_ledger;
use crate::request::{
    RequestProblem, TargetFileMeta, TargetFilesIndex, check_pointers, check_request_shape,
    is_valid_id, normalize_request,
};
use crate::storage::{StateLock, sha256_bytes};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
pub struct FetchedFile {
    pub path: String,
    pub abs_path: String,
    pub content_hash: String,
    pub text: bool,
    pub lines: usize,
}

#[derive(Debug, Clone)]
pub struct FetchedTarget {
    pub id: String,
    pub location: String,
    pub resolved_location: Option<String>,
    pub root: String,
    pub revision: Option<String>,
    pub content_hash: String,
    pub files: Vec<FetchedFile>,
    pub unread: Vec<Value>,
    pub excluded: Vec<String>,
}

pub fn is_text(bytes: &[u8]) -> bool {
    !bytes.contains(&0) && std::str::from_utf8(bytes).is_ok()
}

pub fn line_count(bytes: &[u8]) -> usize {
    let Ok(s) = std::str::from_utf8(bytes) else {
        return 0;
    };
    let trimmed = s.strip_suffix('\n').unwrap_or(s);
    if trimmed.is_empty() {
        if s.is_empty() { 0 } else { 1 }
    } else {
        trimmed.split('\n').count()
    }
}

pub fn collection_hash(files: &[FetchedFile]) -> String {
    let mut buf = Vec::new();
    for f in files {
        buf.extend_from_slice(f.path.as_bytes());
        buf.push(0);
        buf.extend_from_slice(f.content_hash.as_bytes());
        buf.push(b'\n');
    }
    sha256_bytes(&buf)
}

fn decode_file_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri
        .strip_prefix("file://")
        .or_else(|| uri.strip_prefix("FILE://"))?;
    let path_part = if let Some(after) = rest.strip_prefix("localhost/") {
        format!("/{after}")
    } else if rest.starts_with('/') {
        rest.to_string()
    } else {
        return None;
    };
    // 簡易 %XX デコード
    let mut out = Vec::with_capacity(path_part.len());
    let b = path_part.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(hex) = std::str::from_utf8(&b[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8(out).ok().map(PathBuf::from)
}

fn has_uri_scheme(s: &str) -> Option<&str> {
    let (scheme, _) = s.split_once("://")?;
    if !scheme.is_empty()
        && scheme.as_bytes()[0].is_ascii_alphabetic()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
    {
        Some(scheme)
    } else {
        None
    }
}

fn make_file_entry(rel: String, abs: &Path, bytes: Option<Vec<u8>>) -> FetchedFile {
    let abs_path = abs.to_string_lossy().into_owned();
    match bytes {
        None => FetchedFile {
            path: rel,
            abs_path,
            content_hash: "unreadable".to_string(),
            text: false,
            lines: 0,
        },
        Some(b) => {
            let text = is_text(&b);
            let lines = if text { line_count(&b) } else { 0 };
            FetchedFile {
                path: rel,
                abs_path,
                content_hash: sha256_bytes(&b),
                text,
                lines,
            }
        }
    }
}

fn finish_target(
    t: &Value,
    mut files: Vec<FetchedFile>,
    mut unread: Vec<Value>,
    mut excluded: Vec<String>,
    resolved_location: Option<String>,
    revision: Option<String>,
    root: PathBuf,
) -> Result<FetchedTarget, (&'static str, String)> {
    files.sort_by(|a, b| a.path.as_bytes().cmp(b.path.as_bytes()));
    for f in &files {
        if f.content_hash == "unreadable" {
            unread.push(json!({ "file": f.path, "reason": "読めないファイル" }));
        } else if !f.text {
            unread.push(json!({
                "file": f.path,
                "reason": "バイナリのファイル（NUL を含むか UTF-8 として読めない）"
            }));
        }
    }
    unread.sort_by(|a, b| {
        a["file"]
            .as_str()
            .unwrap_or("")
            .as_bytes()
            .cmp(b["file"].as_str().unwrap_or("").as_bytes())
    });
    excluded.sort_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
    let content_hash = collection_hash(&files);
    if let Some(expected) = t.get("content_hash").and_then(Value::as_str)
        && expected != content_hash
    {
        return Err((
            "revision_mismatch",
            "依頼の content_hash が集まりの指紋と一致しない".to_string(),
        ));
    }
    Ok(FetchedTarget {
        id: t["id"].as_str().unwrap_or("").to_string(),
        location: t["location"].as_str().unwrap_or("").to_string(),
        resolved_location,
        root: root.to_string_lossy().into_owned(),
        revision,
        content_hash,
        files,
        unread,
        excluded,
    })
}

fn run_git(cwd: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .ok()?;
    if out.status.success() {
        Some(out.stdout)
    } else {
        None
    }
}

fn fetch_revision(
    t: &Value,
    path: &Path,
    resolved_location: Option<String>,
) -> Result<FetchedTarget, (&'static str, String)> {
    let meta = fs::metadata(path).map_err(|_| ("target_unavailable", "location が無い".into()))?;
    let is_dir = meta.is_dir();
    let dir = if is_dir {
        path
    } else {
        path.parent().unwrap_or(path)
    };
    let rev = t["revision"].as_str().unwrap_or("");
    let top_raw = run_git(dir, &["rev-parse", "--show-toplevel"])
        .and_then(|b| String::from_utf8(b).ok())
        .ok_or((
            "revision_mismatch",
            "location が git の作業ツリーの外か、revision の版を取れない".into(),
        ))?;
    let top = fs::canonicalize(top_raw.trim()).unwrap_or_else(|_| PathBuf::from(top_raw.trim()));
    let commit = run_git(
        &top,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{rev}^{{commit}}"),
        ],
    )
    .and_then(|b| String::from_utf8(b).ok())
    .map(|s| s.trim().to_string())
    .ok_or((
        "revision_mismatch",
        "location が git の作業ツリーの外か、revision の版を取れない".into(),
    ))?;
    let real_path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let rel = real_path
        .strip_prefix(&top)
        .unwrap_or(Path::new(""))
        .to_string_lossy()
        .replace('\\', "/");
    let target_arg = if rel.is_empty() { "." } else { rel.as_str() };
    let listing = run_git(
        &top,
        &[
            "ls-tree",
            "-r",
            "-z",
            "--full-tree",
            &commit,
            "--",
            target_arg,
        ],
    )
    .ok_or(("revision_mismatch", "版の tree を読めない".into()))?;

    let mut files = Vec::new();
    let mut unread = Vec::new();
    for rec in listing.split(|&b| b == 0).filter(|s| !s.is_empty()) {
        let Ok(rec_str) = std::str::from_utf8(rec) else {
            continue;
        };
        let Some((head, full)) = rec_str.split_once('\t') else {
            continue;
        };
        let mut parts = head.split_whitespace();
        let (Some(mode), Some(obj_type), Some(sha)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let r = if is_dir {
            if !rel.is_empty() && full.len() > rel.len() {
                full[rel.len() + 1..].to_string()
            } else {
                full.to_string()
            }
        } else {
            Path::new(full)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| full.to_string())
        };
        if r.split('/').any(|seg| seg == ".git") {
            continue;
        }
        if obj_type == "commit" {
            unread.push(json!({
                "file": format!("{r}/"),
                "reason": "submodule（gitlink）の中身は版の tree に無いのでたどらない"
            }));
            continue;
        }
        if obj_type != "blob" {
            continue;
        }
        if mode == "120000" {
            unread.push(json!({ "file": r, "reason": "symbolic link はたどらない" }));
            continue;
        }
        let bytes = run_git(
            &top,
            &["cat-file", "--filters", &format!("{commit}:{full}")],
        )
        .ok_or((
            "target_unavailable",
            format!("revision の版のファイル {full}（blob {sha}）を読めない"),
        ))?;
        let abs = top.join(full);
        let wt = fs::read(&abs).ok();
        if wt.as_deref().map(sha256_bytes) != Some(sha256_bytes(&bytes)) {
            return Err((
                "revision_mismatch",
                format!("作業ツリーのファイル {full} の内容が revision の版と一致しない"),
            ));
        }
        files.push(make_file_entry(r, &abs, Some(bytes)));
    }
    if files.is_empty() && unread.is_empty() {
        return Err((
            "revision_mismatch",
            "版の tree に location の内容が無い".into(),
        ));
    }
    finish_target(
        t,
        files,
        unread,
        Vec::new(),
        resolved_location,
        Some(commit),
        path.to_path_buf(),
    )
}

#[allow(clippy::too_many_arguments)]
fn walk_dir(
    dir: &Path,
    rel: &str,
    real_ws_store: Option<&Path>,
    files: &mut Vec<FetchedFile>,
    unread: &mut Vec<Value>,
    excluded: &mut Vec<String>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        unread.push(json!({ "file": format!("{rel}/"), "reason": "ディレクトリを読めない" }));
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let p = entry.path();
        let r = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let Ok(st) = fs::symlink_metadata(&p) else {
            unread.push(json!({ "file": r, "reason": "読めない" }));
            continue;
        };
        if name == ".git" {
            excluded.push(if st.is_dir() { format!("{r}/") } else { r });
            continue;
        }
        if st.file_type().is_symlink() {
            unread.push(json!({ "file": r, "reason": "symbolic link はたどらない" }));
            continue;
        }
        if st.is_dir() {
            if let Some(store) = real_ws_store
                && fs::canonicalize(&p).ok().as_deref() == Some(store)
            {
                excluded.push(format!("{r}/"));
                continue;
            }
            walk_dir(&p, &r, real_ws_store, files, unread, excluded);
            continue;
        }
        if !st.is_file() {
            unread.push(json!({ "file": r, "reason": "通常のファイルでない" }));
            continue;
        }
        let bytes = fs::read(&p).ok();
        files.push(make_file_entry(r, &p, bytes));
    }
}

pub fn fetch_target(t: &Value, workspace: &Path) -> Result<FetchedTarget, (&'static str, String)> {
    let loc = t["location"].as_str().unwrap_or("");
    let mut path = if loc.starts_with("file://") || loc.starts_with("FILE://") {
        decode_file_uri(loc).ok_or((
            "target_unavailable",
            "file:// の URI を path にできない".to_string(),
        ))?
    } else if let Some(scheme) = has_uri_scheme(loc) {
        return Err(("target_unavailable", format!("扱えない URI: {scheme}")));
    } else {
        let p = PathBuf::from(loc);
        if p.is_absolute() {
            p
        } else {
            workspace.join(p)
        }
    };

    let mut st = fs::symlink_metadata(&path)
        .map_err(|_| ("target_unavailable", "location が無い".to_string()))?;
    let mut resolved_location = None;
    if st.file_type().is_symlink() {
        let canonical = fs::canonicalize(&path).map_err(|_| {
            (
                "target_unavailable",
                "location の symbolic link を解決できない".to_string(),
            )
        })?;
        resolved_location = Some(canonical.to_string_lossy().into_owned());
        path = canonical;
        st = fs::metadata(&path).map_err(|_| {
            (
                "target_unavailable",
                "location の symbolic link を解決できない".to_string(),
            )
        })?;
    }

    if t.get("revision").and_then(Value::as_str).is_some() {
        return fetch_revision(t, &path, resolved_location);
    }

    let real_ws_store = fs::canonicalize(workspace.join(".formal-method")).ok();
    let mut files = Vec::new();
    let mut unread = Vec::new();
    let mut excluded = Vec::new();

    if st.is_file() {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let bytes = fs::read(&path).ok();
        files.push(make_file_entry(name, &path, bytes));
    } else if st.is_dir() {
        if fs::read_dir(&path).is_err() {
            return Err(("target_unavailable", "根のディレクトリを読めない".into()));
        }
        walk_dir(
            &path,
            "",
            real_ws_store.as_deref(),
            &mut files,
            &mut unread,
            &mut excluded,
        );
    } else {
        return Err((
            "target_unavailable",
            "location がファイルでもディレクトリでもない".into(),
        ));
    }

    finish_target(t, files, unread, excluded, resolved_location, None, path)
}

fn workspace_rel_path(workspace: &Path, abs: &str) -> Option<String> {
    let ws = fs::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf());
    let p = fs::canonicalize(abs).unwrap_or_else(|_| PathBuf::from(abs));
    let rel = p.strip_prefix(&ws).ok()?;
    if rel.as_os_str().is_empty() {
        return None;
    }
    if rel
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::RootDir))
    {
        return None;
    }
    Some(rel.to_string_lossy().replace('\\', "/"))
}

fn now_iso_fallback() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("unix:{secs}")
}

/// AC-13: 保存先に全く書けない場合に、契約ファイルを残さず SP-FORMALMETHOD-003 の全項目を持つ
/// `停止` 結果 JSON を組み立てて返す。
fn build_ac13_stop_result(unsaved_reason: &str, targets: &[Value]) -> Value {
    let intake_stage = crate::schema::enum_values("Stage")
        .and_then(|v| v.first())
        .map(String::as_str)
        .unwrap_or("");
    json!({
        "status": "停止",
        "verified_scope": {
            "targets": targets,
            "include": [],
            "exclude": [],
            "external_assumptions": [],
            "unread": []
        },
        "properties": [],
        "checks": [],
        "models": [],
        "decomposition": null,
        "confirmations": {
            "deterministic": [],
            "meaning": [],
            "judgments": []
        },
        "unverified": [],
        "counterexamples": [],
        "causes": [],
        "questions": [],
        "records": {
            "saved": [],
            "unsaved": [
                { "kind": "request", "ref": "out/request.json", "reason": unsaved_reason },
                { "kind": "manifest", "ref": "out/manifest.json", "reason": unsaved_reason },
                { "kind": "ledger", "ref": "ledger.json", "reason": unsaved_reason }
            ]
        },
        "stop_report": {
            "stage": intake_stage,
            "reasons": [{ "code": "storage_unwritable", "detail": unsaved_reason }],
            "confirmed_scope": [],
            "unconfirmed_scope": [],
            "created_artifacts": [],
            "uncreated_artifacts": ["out/request.json", "out/manifest.json", "ledger.json"],
            "running_checks": [],
            "aborted_checks": [],
            "questions": [],
            "unsaved_records": ["out/request.json", "out/manifest.json", "ledger.json"]
        },
        "performance": {
            "environment": if std::env::var_os("CI").is_some() { "CI" } else { "ローカル" },
            "durations_ms": {},
            "agent_calls": {}
        }
    })
}

/// `intake` サブコマンド（状態空間 0a `request` と 0b `manifest` の唯一の書き込み口: INV-V2）。
pub fn run_intake(input: Value) -> Result<Value, InputError> {
    let obj = input
        .as_object()
        .ok_or_else(|| InputError::new("入力は object でなければならない"))?;
    let state_dir_str = obj
        .get("state_dir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| InputError::new("state_dir が空でない文字列でない"))?;
    let run_id = obj
        .get("run_id")
        .and_then(Value::as_str)
        .filter(|s| is_valid_id(s))
        .ok_or_else(|| InputError::new("run_id が有効な Id でない"))?;
    let workspace_str = obj
        .get("workspace")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| InputError::new("workspace が空でない文字列でない"))?;
    let req = obj
        .get("request")
        .ok_or_else(|| InputError::new("request が無い"))?;
    let created_at = obj
        .get("created_at")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(now_iso_fallback);

    let (mut problems, unknown_keys) = check_request_shape(req);
    let workspace = PathBuf::from(workspace_str);

    // 形の重大な欠陥が無ければ対象取得とポインタ解決を行う
    let mut fetched_targets: Vec<FetchedTarget> = Vec::new();
    let mut target_index: BTreeMap<String, Option<TargetFilesIndex>> = BTreeMap::new();
    let mut fixed_by_id: BTreeMap<String, Value> = BTreeMap::new();

    if problems.is_empty()
        && let Some(tarr) = req.get("targets").and_then(Value::as_array)
    {
        for (i, t) in tarr.iter().enumerate() {
            let tid = t["id"].as_str().unwrap_or("").to_string();
            match fetch_target(t, &workspace) {
                Ok(ft) => {
                    let mut idx_files = BTreeMap::new();
                    for f in &ft.files {
                        idx_files.insert(
                            f.path.clone(),
                            TargetFileMeta {
                                text: f.text,
                                lines: f.lines,
                            },
                        );
                    }
                    target_index.insert(tid.clone(), Some(TargetFilesIndex { files: idx_files }));
                    fixed_by_id.insert(
                        tid,
                        json!({
                            "content_hash": ft.content_hash,
                            "revision": ft.revision,
                            "resolved_location": ft.resolved_location,
                            "file_count": ft.files.len(),
                        }),
                    );
                    fetched_targets.push(ft);
                }
                Err((code, detail)) => {
                    target_index.insert(tid.clone(), None);
                    problems.push(RequestProblem {
                        request_code: code,
                        item: json!({ "kind": "target", "id": tid }),
                        field: Some(format!("/targets/{i}/location")),
                        detail,
                    });
                }
            }
        }
        problems.extend(check_pointers(req, &target_index));
    }

    if !problems.is_empty() {
        return Ok(json!({
            "ok": false,
            "ac13_fallback": false,
            "problems": problems,
            "unknown_keys": unknown_keys,
            "contracts": [],
            "result": Value::Null,
        }));
    }

    // document_rules_digest（指定があればファイルから、無ければ空バイト列の SHA-256）
    let doc_rules_digest = if let Some(p) = obj.get("document_rules_path").and_then(Value::as_str) {
        let bytes = fs::read(p)
            .map_err(|e| InputError::new(format!("document_rules_path を読めない: {e}")))?;
        sha256_bytes(&bytes)
    } else {
        sha256_bytes(b"")
    };

    let normalized_req = normalize_request(req, &fixed_by_id);
    let schema_ver = crate::schema::version().to_string();

    let request_contract = json!({
        "meta": {
            "schema_version": schema_ver,
            "contract_kind": "request",
            "run_id": run_id,
            "input_digests": [],
            "created_at": created_at,
        },
        "payload": normalized_req,
    });

    let request_bytes = serde_json::to_vec(&request_contract)
        .map_err(|e| InputError::new(format!("request 契約を JSON にできない: {e}")))?;
    let request_digest_preview = sha256_bytes(&request_bytes);

    let manifest_targets: Vec<Value> = fetched_targets
        .iter()
        .map(|ft| {
            let files: Vec<Value> = ft
                .files
                .iter()
                .map(|f| {
                    json!({
                        "path": f.path,
                        "abs_path": f.abs_path,
                        "workspace_path": workspace_rel_path(&workspace, &f.abs_path),
                        "content_hash": f.content_hash,
                        "text": f.text,
                        "lines": f.lines,
                    })
                })
                .collect();
            json!({
                "id": ft.id,
                "location": ft.location,
                "resolved_location": ft.resolved_location,
                "root": ft.root,
                "revision": ft.revision,
                "content_hash": ft.content_hash,
                "files": files,
                "unread": ft.unread,
                "excluded": ft.excluded,
            })
        })
        .collect();

    let manifest_contract = json!({
        "meta": {
            "schema_version": schema_ver,
            "contract_kind": "manifest",
            "run_id": run_id,
            "input_digests": [{
                "contract": "request",
                "path": "out/request.json",
                "digest": request_digest_preview,
            }],
            "created_at": created_at,
        },
        "payload": {
            "targets": manifest_targets,
            "document_rules_digest": doc_rules_digest,
        },
    });

    let state_dir = PathBuf::from(state_dir_str);
    let lock = match StateLock::acquire(&state_dir) {
        Ok(l) => l,
        Err(e) => {
            let res = build_ac13_stop_result(&e.message(), &manifest_targets);
            return Ok(json!({
                "ok": false,
                "ac13_fallback": true,
                "problems": [],
                "unknown_keys": unknown_keys,
                "contracts": [],
                "result": res,
            }));
        }
    };

    let req_write = write_fixed_contract(&state_dir, "request", None, &request_contract);
    let (req_path, req_digest) = match req_write {
        Ok(pair) => pair,
        Err(e) => {
            drop(lock);
            let res = build_ac13_stop_result(&e.message(), &manifest_targets);
            return Ok(json!({
                "ok": false,
                "ac13_fallback": true,
                "problems": [],
                "unknown_keys": unknown_keys,
                "contracts": [],
                "result": res,
            }));
        }
    };

    let man_write = write_fixed_contract(&state_dir, "manifest", None, &manifest_contract);
    let (man_path, man_digest) = match man_write {
        Ok(pair) => pair,
        Err(e) => {
            drop(lock);
            let res = build_ac13_stop_result(&e.message(), &manifest_targets);
            return Ok(json!({
                "ok": false,
                "ac13_fallback": true,
                "problems": [],
                "unknown_keys": unknown_keys,
                "contracts": [],
                "result": res,
            }));
        }
    };

    if let Err(e) = register_contracts_in_ledger(
        &state_dir,
        run_id,
        &[
            (
                "request",
                req_path.as_str(),
                req_digest.as_str(),
                &created_at,
            ),
            (
                "manifest",
                man_path.as_str(),
                man_digest.as_str(),
                &created_at,
            ),
        ],
    ) {
        drop(lock);
        let res = build_ac13_stop_result(&e.message(), &manifest_targets);
        return Ok(json!({
            "ok": false,
            "ac13_fallback": true,
            "problems": [],
            "unknown_keys": unknown_keys,
            "contracts": [],
            "result": res,
        }));
    }

    drop(lock);
    Ok(json!({
        "ok": true,
        "ac13_fallback": false,
        "problems": [],
        "unknown_keys": unknown_keys,
        "contracts": [
            { "contract_kind": "request", "path": req_path, "digest": req_digest },
            { "contract_kind": "manifest", "path": man_path, "digest": man_digest },
        ],
        "result": Value::Null,
    }))
}
