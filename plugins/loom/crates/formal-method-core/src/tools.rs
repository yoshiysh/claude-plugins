//! #340: 検証器の発見（`probe-tools`）。z3・TLC（tla2tools.jar と java）・Lean・Isabelle を、いまの環境にあるものだけで探す。
//! 導入はしない。見つからない・使えないときは閉集合の理由コードで返し、`run-checks` がその adapter の検査を未実行にする。

use crate::adapter_z3::{Z3Adapter, find_executable, is_executable_file, run_probe};
use crate::checks_lean::{TOOLCHAIN_FILE, pinned_version, version_key};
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
    elan_home: Option<PathBuf>,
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
            elan_home: var("ELAN_HOME").map(PathBuf::from),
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

/// `Lean (version 4.12.0, ...)` から `4.12.0`。
fn parse_lean_version(text: &str) -> Option<String> {
    let rest = text.trim().strip_prefix("Lean (version ")?;
    let v = rest.split([',', ')']).next()?.trim();
    (!v.is_empty()).then(|| v.to_string())
}

fn find_lean(env: &ToolEnv) -> Option<PathBuf> {
    if let Some(p) = find_executable("lean", env.path.as_deref().or(Some(""))) {
        return Some(p);
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(e) = &env.elan_home {
        dirs.push(e.join("bin"));
    }
    if let Some(h) = &env.home {
        dirs.push(h.join(".elan/bin"));
    }
    dirs.into_iter()
        .map(|d| d.join("lean"))
        .find(|c| is_executable_file(c))
}

/// elan の shim は版の表示だけでも toolchain をダウンロードしうるので、起こさずに隣の `elan` で見分ける。
fn is_elan_shim(lean: &Path) -> bool {
    let beside_elan = |p: &Path| p.with_file_name("elan").exists();
    beside_elan(lean) || lean.canonicalize().is_ok_and(|p| beside_elan(&p))
}

/// elan に入っている toolchain の（版, lean の実行体）。版の順。
fn installed_leans(env: &ToolEnv) -> Vec<(String, PathBuf)> {
    let default_home = || env.home.as_ref().map(|h| h.join(".elan"));
    let Some(home) = env.elan_home.clone().or_else(default_home) else {
        return Vec::new();
    };
    let mut found: Vec<(String, PathBuf)> = fs::read_dir(home.join("toolchains"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let version = name.strip_prefix("leanprover--lean4---v")?;
            version_key(version)?;
            let exe = entry.path().join("bin/lean");
            is_executable_file(&exe).then(|| (version.to_string(), exe))
        })
        .collect();
    found.sort_by_key(|(version, _)| version_key(version));
    found
}

/// shim の代わりに直接使う lean。`version` が無ければ、入っている正式版のうち最新。
fn toolchain_lean(env: &ToolEnv, version: Option<&str>) -> Result<PathBuf, String> {
    let installed = installed_leans(env);
    let wanted = installed.iter().rev().find(|(v, _)| match version {
        Some(want) => v == want,
        None => !v.contains("-rc"),
    });
    if let Some((_, exe)) = wanted {
        return Ok(exe.clone());
    }
    let versions: Vec<&str> = installed.iter().map(|(v, _)| v.as_str()).collect();
    Err(format!(
        "要る Lean（{}）が elan に入っていない（入っている版: {}）。この CLI はダウンロードしない",
        version.unwrap_or("正式版"),
        if versions.is_empty() {
            "なし".to_string()
        } else {
            versions.join("、")
        }
    ))
}

/// `version` の lean を使えるか。`version` が無ければ版を問わない。
fn lean_status(env: &ToolEnv, version: Option<&str>) -> AdapterStatus {
    let Some(found) = find_lean(env) else {
        return AdapterStatus::unavailable(
            ADAPTER_LEAN,
            "executable_not_found",
            "PATH・ELAN_HOME/bin・~/.elan/bin に lean の実行体が見つからない".to_string(),
        );
    };
    let exe = if is_elan_shim(&found) {
        toolchain_lean(env, version)
    } else {
        Ok(found)
    };
    let checked = exe.and_then(|exe| {
        let (out, _) = run_version(&exe, &["--version"], &[])
            .map_err(|e| format!("lean の版を読めない: {e}"))?;
        let got = parse_lean_version(&out).ok_or("lean の版を読めない")?;
        match version {
            Some(want) if want != got => Err(format!(
                "要る Lean は {want} だが、{} は {got}。この CLI はダウンロードしない",
                exe.display()
            )),
            _ => Ok((exe, got)),
        }
    });
    match checked {
        Ok((exe, got)) => AdapterStatus {
            adapter: ADAPTER_LEAN,
            available: true,
            executable: Some(exe.display().to_string()),
            version: Some(got),
            unavailable_reason: None,
        },
        Err(detail) => AdapterStatus::unavailable(ADAPTER_LEAN, "version_unreadable", detail),
    }
}

/// run-checks が、検査の `lean-toolchain` の版で lean を解決する。
pub fn probe_lean_version(version: &str) -> AdapterStatus {
    lean_status(&ToolEnv::from_process(), Some(version))
}

/// `lean_dir` に `lean-toolchain` があれば、その版に限る。
fn probe_lean(env: &ToolEnv, lean_dir: Option<&Path>) -> AdapterStatus {
    let file = match lean_dir {
        Some(dir) if find_lean(env).is_some() => dir.join(TOOLCHAIN_FILE),
        _ => return lean_status(env, None),
    };
    let problem = match fs::read_to_string(&file) {
        Ok(text) => match pinned_version(&text) {
            Some(version) => return lean_status(env, Some(version)),
            None => "固定した版でない".to_string(),
        },
        Err(e) if e.kind() == ErrorKind::NotFound => return lean_status(env, None),
        Err(e) => format!("読めない: {e}"),
    };
    AdapterStatus::unavailable(
        ADAPTER_LEAN,
        "version_unreadable",
        format!("{} が{problem}", file.display()),
    )
}

fn probe_isabelle(env: &ToolEnv) -> AdapterStatus {
    let Some(exe) = find_executable("isabelle", env.path.as_deref().or(Some(""))) else {
        return AdapterStatus::unavailable(
            ADAPTER_ISABELLE,
            "executable_not_found",
            "PATH に isabelle の実行体が見つからない".to_string(),
        );
    };
    let mut envs: Vec<(&str, String)> = Vec::new();
    if let Some(p) = &env.path {
        envs.push(("PATH", p.clone()));
    }
    if let Some(h) = &env.home {
        envs.push(("HOME", h.display().to_string()));
    }
    let version = run_version(&exe, &["version"], &envs).and_then(|(out, _)| {
        first_line(&out)
            .filter(|l| l.starts_with("Isabelle"))
            .ok_or_else(|| "isabelle version の出力が版でない".to_string())
    });
    match version {
        Ok(version) => AdapterStatus {
            adapter: ADAPTER_ISABELLE,
            available: true,
            executable: Some(exe.display().to_string()),
            version: Some(version),
            unavailable_reason: None,
        },
        Err(e) => AdapterStatus::unavailable(
            ADAPTER_ISABELLE,
            "version_unreadable",
            format!("isabelle の版を読めない: {e}"),
        ),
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
            ADAPTER_ISABELLE => probe_isabelle(&env),
            _ => probe_lean(&env, lean_dir),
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
