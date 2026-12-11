//! #340: 検証器の発見（`probe-tools`）。z3・TLC（tla2tools.jar と java）・Lean を、いまの環境にあるものだけで探す。
//! 導入はしない。見つからない・使えないときは閉集合の理由コードで返し、`run-checks` がその adapter の検査を未実行にする。

use crate::adapter_z3::{Z3Adapter, find_executable};
use crate::error::InputError;
use crate::methods::{ADAPTER_LEAN, ADAPTER_TLC, ADAPTER_Z3};
use crate::schema;
use crate::solver::{PreparedTool, SolverAdapter};
use crate::types;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const ALL: [&str; 3] = [ADAPTER_Z3, ADAPTER_TLC, ADAPTER_LEAN];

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

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// 検証器の版を読むために実行体を起こす。環境は渡した変数だけにする。出力は（標準出力, 標準error）。
fn run_version(
    exe: &Path,
    args: &[&str],
    envs: &[(&str, String)],
    cwd: Option<&Path>,
) -> Result<(String, String), String> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("起動できない（{e}）"))?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = child
                    .wait_with_output()
                    .map_err(|e| format!("出力を読めない（{e}）"))?;
                let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
                if !status.success() {
                    return Err(first_line(&stderr)
                        .or_else(|| first_line(&stdout))
                        .unwrap_or_else(|| format!("終了コード {:?}", status.code())));
                }
                return Ok((stdout, stderr));
            }
            Ok(None) => {
                if start.elapsed() >= PROBE_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("版の確認が時間切れになった".to_string());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(e) => return Err(format!("終了を待てない（{e}）")),
        }
    }
}

fn first_line(s: &str) -> Option<String> {
    s.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

fn probe_z3(env: &ToolEnv) -> AdapterStatus {
    if find_executable("z3", env.path.as_deref().or(Some(""))).is_none() {
        return AdapterStatus::unavailable(
            ADAPTER_Z3,
            "executable_not_found",
            "PATH に z3 の実行体が見つからない".to_string(),
        );
    }
    match Z3Adapter.prepare(None) {
        Ok(tool) => AdapterStatus {
            adapter: ADAPTER_Z3,
            available: true,
            executable: Some(tool.executable.display().to_string()),
            version: Some(tool.version),
            unavailable_reason: None,
        },
        Err(e) => AdapterStatus::unavailable(ADAPTER_Z3, "version_unreadable", e),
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
        Some(p) if is_executable(p) => Some(p.clone()),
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
    match run_version(&java, &["-version"], &[], None) {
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
        .find(|c| is_executable(c))
}

fn probe_lean(env: &ToolEnv, lean_dir: Option<&Path>) -> AdapterStatus {
    let Some(exe) = find_lean(env) else {
        return AdapterStatus::unavailable(
            ADAPTER_LEAN,
            "executable_not_found",
            "PATH・ELAN_HOME/bin・~/.elan/bin に lean の実行体が見つからない".to_string(),
        );
    };
    // elan の shim は HOME・ELAN_HOME から toolchain を引き、cwd の lean-toolchain を読む
    let mut envs: Vec<(&str, String)> = Vec::new();
    if let Some(p) = &env.path {
        envs.push(("PATH", p.clone()));
    }
    if let Some(h) = &env.home {
        envs.push(("HOME", h.display().to_string()));
    }
    if let Some(e) = &env.elan_home {
        envs.push(("ELAN_HOME", e.display().to_string()));
    }
    match run_version(&exe, &["--version"], &envs, lean_dir) {
        Ok((out, _)) => match parse_lean_version(&out) {
            Some(version) => AdapterStatus {
                adapter: ADAPTER_LEAN,
                available: true,
                executable: Some(exe.display().to_string()),
                version: Some(version),
                unavailable_reason: None,
            },
            None => AdapterStatus::unavailable(
                ADAPTER_LEAN,
                "version_unreadable",
                "lean の版を読めない".to_string(),
            ),
        },
        Err(e) => AdapterStatus::unavailable(
            ADAPTER_LEAN,
            "version_unreadable",
            format!("lean の版を読めない: {e}"),
        ),
    }
}

/// 指定の adapter（無指定は全て）を探す。順序は z3・tlc・lean に固定する。
pub fn probe(adapters: Option<&[String]>, lean_dir: Option<&Path>) -> Vec<AdapterStatus> {
    let env = ToolEnv::from_process();
    ALL.iter()
        .filter(|id| adapters.is_none_or(|a| a.iter().any(|x| x == *id)))
        .map(|id| match *id {
            ADAPTER_Z3 => probe_z3(&env),
            ADAPTER_TLC => probe_tlc(&env),
            _ => probe_lean(&env, lean_dir),
        })
        .collect()
}

/// run-checks 用。TLC・Lean は見つかっても、この版の run-checks に実行 adapter が無いので使えない（`adapter_not_implemented`）。
pub fn probe_for_run(adapter: &str) -> AdapterStatus {
    let ids = [adapter.to_string()];
    let mut status = probe(Some(&ids), None)
        .into_iter()
        .next()
        .unwrap_or_else(|| {
            AdapterStatus::unavailable(
                ADAPTER_LEAN,
                "executable_not_found",
                format!("未知の adapter: {adapter}"),
            )
        });
    if status.available {
        status.available = false;
        status.unavailable_reason = Some(UnavailableReason {
            code: "adapter_not_implemented",
            detail: format!(
                "{} は見つかったが、run-checks にこの adapter の実行がまだ無い",
                status.adapter
            ),
        });
    }
    status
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
