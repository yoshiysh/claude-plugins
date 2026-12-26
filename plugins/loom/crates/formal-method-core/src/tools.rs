//! #340: 検証器の発見（`probe-tools`）。z3・TLC（tla2tools.jar と java）と、Lean・Isabelle の image を、いまの環境にあるものだけで探す。
//! 導入も image の作成もしない。見つからない・使えないときは閉集合の理由コードで返し、`run-checks` がその adapter の検査を未実行にする。

use crate::adapter_z3::{Z3Adapter, find_executable, is_executable_file, run_probe};
use crate::checks_lean::{TOOLCHAIN_FILE, pinned_version};
use crate::container::{PreparedImage, find_image, lean_versions};
use crate::error::InputError;
use crate::methods::{ADAPTER_ISABELLE, ADAPTER_LEAN, ADAPTER_TLC, ADAPTER_Z3};
use crate::schema;
use crate::solver::{PreparedTool, SolverAdapter};
use crate::types;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
pub const ALL: [&str; 4] = [ADAPTER_Z3, ADAPTER_TLC, ADAPTER_LEAN, ADAPTER_ISABELLE];

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProbeToolsInput {
    adapters: Option<Vec<String>>,
    lean_dir: Option<String>,
}

#[derive(Debug, Serialize)]
struct ProbeToolsOutput {
    tools: Vec<AdapterStatus>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UnavailableReason {
    pub code: &'static str,
    pub detail: String,
}

/// `$defs/AdapterStatus`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdapterStatus {
    pub adapter: &'static str,
    pub available: bool,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub unavailable_reason: Option<UnavailableReason>,
}

impl AdapterStatus {
    /// 準備できた z3（run-checks が実行に使う）。
    pub fn available_z3(tool: &PreparedTool) -> Self {
        Self {
            adapter: ADAPTER_Z3,
            available: true,
            executable: Some(tool.executable.display().to_string()),
            version: Some(tool.version.clone()),
            unavailable_reason: None,
        }
    }

    /// z3 を準備できなかったときの状態。`prepare` の理由が「見つからない」なら実行体なし、他は版を読めない。
    pub fn z3_failure(reason: String) -> Self {
        let code = if reason.contains("見つからない") {
            "executable_not_found"
        } else {
            "version_unreadable"
        };
        Self::unavailable(ADAPTER_Z3, code, reason)
    }

    fn unavailable(adapter: &'static str, code: &'static str, detail: String) -> Self {
        Self {
            adapter,
            available: false,
            executable: None,
            version: None,
            unavailable_reason: Some(UnavailableReason { code, detail }),
        }
    }
}

/// 探索に効く環境変数。空文字は未設定と同じ扱い。
struct ToolEnv {
    path: Option<String>,
    home: Option<PathBuf>,
    tla2tools: Option<PathBuf>,
    java: Option<PathBuf>,
}

fn var(name: &str) -> Option<String> {
    env::var(name).ok().filter(|v| !v.is_empty())
}

impl ToolEnv {
    fn from_process() -> Self {
        Self {
            path: var("PATH"),
            home: var("HOME").map(PathBuf::from),
            tla2tools: var("TLA2TOOLS").map(PathBuf::from),
            java: var("JAVA").map(PathBuf::from),
        }
    }
}

/// 検証器の版を読むために実行体を起こす。環境は渡した変数だけにする。出力は（標準出力, 標準error）。
fn run_version(
    exe: &Path,
    args: &[&str],
    envs: &[(&str, String)],
) -> Result<(String, String), String> {
    let out = run_probe(exe, args, envs, PROBE_TIMEOUT, "")?;
    if !out.success {
        return Err(first_line(&out.stderr)
            .or_else(|| first_line(&out.stdout))
            .unwrap_or_else(|| format!("終了コード {:?}", out.code)));
    }
    Ok((out.stdout, out.stderr))
}

fn first_line(s: &str) -> Option<String> {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

fn probe_z3() -> AdapterStatus {
    match Z3Adapter.prepare(None) {
        Ok(tool) => AdapterStatus::available_z3(&tool),
        Err(e) => AdapterStatus::z3_failure(e),
    }
}

/// tla2tools.jar の場所。`TLA2TOOLS` を指していれば、そこに無くても既定の場所へ黙って切り替えない。
fn tlc_jar(env: &ToolEnv) -> Result<PathBuf, String> {
    if let Some(p) = &env.tla2tools {
        return if p.is_file() {
            Ok(p.clone())
        } else {
            Err(format!(
                "TLA2TOOLS が指す tla2tools.jar が無い: {}",
                p.display()
            ))
        };
    }
    if let Some(home) = &env.home {
        let p = home.join(".local/share/tla/tla2tools.jar");
        if p.is_file() {
            return Ok(p);
        }
    }
    Err("tla2tools.jar が見つからない（TLA2TOOLS か ~/.local/share/tla/tla2tools.jar）".to_string())
}

/// run-checks が TLC の実行に使う tla2tools.jar（`TLA2TOOLS`、無ければ `~/.local/share/tla/tla2tools.jar`）。
pub fn tlc_jar_path() -> Result<PathBuf, String> {
    tlc_jar(&ToolEnv::from_process())
}

/// `openjdk version "17.0.9" ...` から `17.0.9` を取り出す。取れなければ先頭行をそのまま返す。
fn parse_java_version(text: &str) -> Option<String> {
    let line = first_line(text)?;
    match line.split('"').nth(1) {
        Some(v) if !v.is_empty() => Some(v.to_string()),
        _ => Some(line),
    }
}

fn probe_tlc(env: &ToolEnv) -> AdapterStatus {
    if let Err(detail) = tlc_jar(env) {
        return AdapterStatus::unavailable(ADAPTER_TLC, "executable_not_found", detail);
    }
    let java = match &env.java {
        Some(p) if is_executable_file(p) => Some(p.clone()),
        Some(_) => None,
        None => find_executable("java", env.path.as_deref().or(Some(""))),
    };
    let Some(java) = java else {
        return AdapterStatus::unavailable(
            ADAPTER_TLC,
            "dependency_missing",
            "TLC の実行に要る java が見つからない（JAVA か PATH）".to_string(),
        );
    };
    match run_version(&java, &["-version"], &[]) {
        Ok((out, err)) => match parse_java_version(&err).or_else(|| parse_java_version(&out)) {
            Some(version) => AdapterStatus {
                adapter: ADAPTER_TLC,
                available: true,
                executable: Some(java.display().to_string()),
                version: Some(version),
                unavailable_reason: None,
            },
            None => AdapterStatus::unavailable(
                ADAPTER_TLC,
                "version_unreadable",
                "java の版を読めない".to_string(),
            ),
        },
        Err(e) => AdapterStatus::unavailable(
            ADAPTER_TLC,
            "version_unreadable",
            format!("java の版を読めない: {e}"),
        ),
    }
}

/// `lean-toolchain` が固定する版。ファイルが無ければ `None`。
fn read_pin(file: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(file) {
        Ok(text) => match pinned_version(&text) {
            Some(version) => Ok(Some(version.to_string())),
            None => Err(format!("{} が固定した版でない", file.display())),
        },
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{} を読めない: {e}", file.display())),
    }
}

/// `lean_dir` に `lean-toolchain` があれば、その版に限る。無ければ、image がある版のうち最新。
fn probe_lean(lean_dir: Option<&Path>) -> AdapterStatus {
    let pinned = lean_dir.map_or(Ok(None), |dir| read_pin(&dir.join(TOOLCHAIN_FILE)));
    let versions = match pinned {
        Ok(Some(version)) => vec![version],
        Ok(None) => lean_versions(),
        Err(detail) => {
            return AdapterStatus::unavailable(ADAPTER_LEAN, "version_unreadable", detail);
        }
    };
    let mut found: Vec<_> = versions
        .iter()
        .map(|v| find_image(ADAPTER_LEAN, Some(v)))
        .collect();
    let first = found.iter().position(Result::is_ok).unwrap_or(0);
    image_status(ADAPTER_LEAN, &found.swap_remove(first))
}

/// コンテナで動かす adapter の状態。`executable` は実行環境の実行体、`version` は image の label。
pub fn image_status(
    adapter: &'static str,
    found: &Result<PreparedImage, UnavailableReason>,
) -> AdapterStatus {
    match found {
        Ok(image) => AdapterStatus {
            adapter,
            available: true,
            executable: Some(image.executable().display().to_string()),
            version: Some(image.version.clone()),
            unavailable_reason: None,
        },
        Err(r) => AdapterStatus::unavailable(adapter, r.code, r.detail.clone()),
    }
}

/// 指定の adapter（無指定は全て）を探す。順序は `ALL` に固定する。
pub fn probe(adapters: Option<&[String]>, lean_dir: Option<&Path>) -> Vec<AdapterStatus> {
    let env = ToolEnv::from_process();
    ALL.iter()
        .filter(|id| adapters.is_none_or(|a| a.iter().any(|x| x == *id)))
        .map(|id| match *id {
            ADAPTER_Z3 => probe_z3(),
            ADAPTER_TLC => probe_tlc(&env),
            ADAPTER_ISABELLE => image_status(ADAPTER_ISABELLE, &find_image(ADAPTER_ISABELLE, None)),
            _ => probe_lean(lean_dir),
        })
        .collect()
}

/// run-checks が 1 つの adapter を準備する。
pub fn probe_for_run(adapter: &str) -> AdapterStatus {
    let ids = [adapter.to_string()];
    probe(Some(&ids), None)
        .into_iter()
        .next()
        .unwrap_or_else(|| {
            AdapterStatus::unavailable(
                ADAPTER_LEAN,
                "executable_not_found",
                format!("未知の adapter: {adapter}"),
            )
        })
}

/// `SolverAdapter::prepare` の、z3 でない adapter の共通の中身。
pub fn prepare(adapter: &str) -> Result<PreparedTool, String> {
    let status = probe_for_run(adapter);
    match (status.executable, status.version) {
        (Some(exe), Some(version)) => Ok(PreparedTool {
            adapter_id: adapter.to_string(),
            executable: exe.into(),
            version,
            elapsed_ms: 0,
        }),
        _ => Err(status
            .unavailable_reason
            .map_or_else(|| format!("{adapter} を使えない"), |r| r.detail)),
    }
}

pub fn run_probe_tools(input: Value) -> Result<Value, InputError> {
    if !input.is_object() {
        return Err(InputError::new("入力が JSON オブジェクトでない"));
    }
    let input: ProbeToolsInput = types::parse(input)?;
    if let Some(list) = &input.adapters {
        for a in list {
            schema::check_enum("AdapterId", a)?;
        }
    }
    let lean_dir = input.lean_dir.as_deref().map(Path::new);
    let tools = probe(input.adapters.as_deref(), lean_dir);
    types::output(&ProbeToolsOutput { tools })
}
