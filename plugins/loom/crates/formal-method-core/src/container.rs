//! 検証器をコンテナで動かす（設計「検証器のコンテナ」）。image の材料と指紋、実行環境の選択、image の用意、1 回の起動。
//!
//! 道具の終わり方は、client の終了コードではなく、image の入口（`entry.sh`）が結果の置き場に書く記録で決める。

use crate::checks_lean::{pinned_version, version_key};
use crate::error::InputError;
use crate::methods::{
    ADAPTER_ALLOY, ADAPTER_CLINGO, ADAPTER_ISABELLE, ADAPTER_LEAN, ADAPTER_LEMMASCRIPT,
    ADAPTER_TLC, ADAPTER_VERUS, ADAPTER_Z3,
};
use crate::scheduler::ExecutionStateMachine;
use crate::schema;
use crate::solver::{
    ExecutionOutcome, ExecutionSpec, MEMORY_LIMIT_BYTES, MemoryLimitHit, ProcessStats,
    SolverAdapter,
};
use crate::storage::sha256_bytes;
use crate::tools::UnavailableReason;
use crate::types;
use crate::verdict::End;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const TOOLS: &str = include_str!("../../../containers/tools.json");
const ENTRY: &str = include_str!("../../../containers/entry.sh");
const ISABELLE_DOCKERFILE: &str = include_str!("../../../containers/isabelle/Dockerfile");
const Z3_DOCKERFILE: &str = include_str!("../../../containers/z3/Dockerfile");
const TLC_DOCKERFILE: &str = include_str!("../../../containers/tlc/Dockerfile");
const ALLOY_DOCKERFILE: &str = include_str!("../../../containers/alloy/Dockerfile");
const CLINGO_DOCKERFILE: &str = include_str!("../../../containers/clingo/Dockerfile");
const LEAN_DOCKERFILE: &str = include_str!("../../../containers/lean/Dockerfile");
const VERUS_DOCKERFILE: &str = include_str!("../../../containers/verus/Dockerfile");
const LEMMASCRIPT_DOCKERFILE: &str = include_str!("../../../containers/lemmascript/Dockerfile");
/// 検証の手順・受ける TypeScript の検査・証明の検査器。build の context の `lemmascript/src` に置く。
const LEMMASCRIPT_SOURCES: [(&str, &str); 3] = [
    (
        "verify.sh",
        include_str!("../../../containers/lemmascript/verify.sh"),
    ),
    (
        "Check.lean",
        include_str!("../../../containers/lemmascript/Check.lean"),
    ),
    (
        "subset.mjs",
        include_str!("../../../containers/lemmascript/subset.mjs"),
    ),
];
const EVIDENCE_DOCKERFILE: &str = include_str!("../../../containers/check-evidence/Dockerfile");
const LEAN_TOOLCHAIN: &str = include_str!("../../../lean/lean-toolchain");
/// check-evidence のソース。build の context の `check-evidence/src` に置く。
/// `lake-manifest.json` は git の管理外で、依存 package も無いので入れない。
const EVIDENCE_SOURCES: [(&str, &str); 4] = [
    ("Evidence.lean", include_str!("../../../lean/Evidence.lean")),
    ("Main.lean", include_str!("../../../lean/Main.lean")),
    ("lakefile.toml", include_str!("../../../lean/lakefile.toml")),
    ("lean-toolchain", LEAN_TOOLCHAIN),
];

/// goal の引用を照合する道具。計画の検査の adapter ではない。
pub const CHECK_EVIDENCE: &str = "check-evidence";

const RUNTIME_ENV: &str = "LOOM_CONTAINER_RUNTIME";
const VERSION_LABEL: &str = "loom.tool.version";
/// コンテナのメモリの上限。道具の 4 GiB に、実行環境の分の余裕を足す。
const MEMORY_BYTES: u64 = MEMORY_LIMIT_BYTES + 512 * 1024 * 1024;
const QUERY_LIMIT: Duration = Duration::from_secs(10);
const STARTUP_LIMIT: Duration = Duration::from_secs(30);
const STOP_LIMIT: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_millis(5);
/// 実行環境の失敗で流し直す検査の `rerun`。
const RUNTIME_FAILURE: &str = "runtime_failure";
const GIB: u64 = 1024 * 1024 * 1024;

#[cfg(unix)]
unsafe extern "C" {
    fn getuid() -> u32;
    fn getgid() -> u32;
    fn kill(pid: i32, sig: i32) -> i32;
}

// ---- 材料 ----

#[derive(Deserialize)]
struct Archive {
    url: String,
    sha256: String,
}

/// 1 つの image の材料。
struct Materials {
    tool: &'static str,
    version: String,
    dockerfile: &'static str,
    /// tools.json の、その道具（版を選べる道具ではその版）の値。
    source: Value,
    files: &'static [(&'static str, &'static str)],
    /// 作成に要る空き容量。キャッシュの無い build での、公式アーカイブ・builder のキャッシュ・image の合計から。
    build_free_bytes: u64,
}

fn tools() -> Value {
    serde_json::from_str(TOOLS).expect("tools.json は JSON")
}

impl Materials {
    /// `version` は、版を選べる道具（lean）でだけ使う。image を持たない道具と、正本に無い版では `None`。
    fn of(tool: &str, version: Option<&str>) -> Option<Self> {
        let lean = |version: &str| {
            let source = tools()[ADAPTER_LEAN][version].take();
            (!source.is_null()).then_some(source)
        };
        let single = |tool: &'static str, dockerfile, free_gib: u64| {
            let source = tools()[tool].take();
            Some(Self {
                tool,
                version: source["version"].as_str()?.to_string(),
                dockerfile,
                source,
                files: &[],
                build_free_bytes: free_gib * GIB,
            })
        };
        match tool {
            ADAPTER_Z3 => single(ADAPTER_Z3, Z3_DOCKERFILE, 2),
            ADAPTER_TLC => single(ADAPTER_TLC, TLC_DOCKERFILE, 3),
            ADAPTER_ALLOY => single(ADAPTER_ALLOY, ALLOY_DOCKERFILE, 3),
            ADAPTER_CLINGO => single(ADAPTER_CLINGO, CLINGO_DOCKERFILE, 2),
            ADAPTER_ISABELLE => single(ADAPTER_ISABELLE, ISABELLE_DOCKERFILE, 10),
            ADAPTER_VERUS => single(ADAPTER_VERUS, VERUS_DOCKERFILE, 4),
            ADAPTER_LEMMASCRIPT => Some(Self {
                files: &LEMMASCRIPT_SOURCES,
                ..single(ADAPTER_LEMMASCRIPT, LEMMASCRIPT_DOCKERFILE, 21)?
            }),
            ADAPTER_LEAN => Some(Self {
                tool: ADAPTER_LEAN,
                version: version?.to_string(),
                dockerfile: LEAN_DOCKERFILE,
                source: lean(version?)?,
                files: &[],
                build_free_bytes: 13 * GIB,
            }),
            CHECK_EVIDENCE => Some(Self {
                tool: CHECK_EVIDENCE,
                version: own_lean_version().to_string(),
                dockerfile: EVIDENCE_DOCKERFILE,
                source: lean(own_lean_version())?,
                files: &EVIDENCE_SOURCES,
                build_free_bytes: 6 * GIB,
            }),
            _ => None,
        }
    }

    fn fingerprint(&self) -> String {
        let mut materials = vec![json!(self.dockerfile), json!(ENTRY), self.source.clone()];
        if !self.files.is_empty() {
            materials.push(json!(self.files));
        }
        let digest = sha256_bytes(json!(materials).to_string().as_bytes());
        // image の名前に使うので、`sha256:` を付けない
        digest.trim_start_matches("sha256:").to_string()
    }
}

/// check-evidence をビルドする Lean の版。
fn own_lean_version() -> &'static str {
    pinned_version(LEAN_TOOLCHAIN).expect("plugins/loom/lean/lean-toolchain は版を固定する")
}

/// 対応する Lean の版。新しい順。
pub fn lean_versions() -> Vec<String> {
    let known = tools();
    let mut versions: Vec<String> = known[ADAPTER_LEAN]
        .as_object()
        .into_iter()
        .flat_map(|by_version| by_version.keys().cloned())
        .collect();
    versions.sort_by_key(|v| std::cmp::Reverse(version_key(v)));
    versions
}

/// 今の材料の image の指紋。`version` は lean の版。
pub fn fingerprint(adapter: &str, version: Option<&str>) -> Option<String> {
    Materials::of(adapter, version).map(|m| m.fingerprint())
}

fn unsupported_lean(version: &str) -> String {
    format!(
        "Lean {version} には対応していない（対応する版: {}）",
        lean_versions().join("、")
    )
}

fn image_name(adapter: &str, fingerprint: &str) -> String {
    format!("loom-{adapter}:{}", &fingerprint[..16])
}

/// image の platform の表記での、このホストの arch。
fn arch() -> &'static str {
    match env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        other => other,
    }
}

// ---- 実行環境 ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Docker,
    Container,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Container => "container",
        }
    }
}

#[derive(Debug, Clone)]
struct Runtime {
    exe: PathBuf,
    kind: Kind,
}

/// PATH の絶対パスのディレクトリから、実行できるファイルを探す。
fn find_executable(name: &str) -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| is_executable_file(p))
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    meta.is_file()
}

struct Reply {
    success: bool,
    stdout: String,
    stderr: String,
}

/// client に渡す環境変数。接続と、build の経過の表示に要るものだけにする。
fn client_envs() -> impl Iterator<Item = (OsString, OsString)> {
    env::vars_os().filter(|(k, _)| {
        k.to_str().is_some_and(|k| {
            ["PATH", "HOME", "NO_COLOR", "BUILDKIT_COLORS"].contains(&k) || k.starts_with("DOCKER_")
        })
    })
}

impl Runtime {
    /// 環境変数が指すもの、無ければ PATH の docker、container の順。指したものが無いとき、他へ切り替えない。
    fn find() -> Result<Self, String> {
        let exe = match env::var_os(RUNTIME_ENV).filter(|v| !v.is_empty()) {
            Some(named) => {
                let path = PathBuf::from(named);
                if !path.is_absolute() || !is_executable_file(&path) {
                    return Err(format!(
                        "{RUNTIME_ENV} が実行体の絶対パスを指していない: {}（docker か container の実行体を指すか、設定を消す）",
                        path.display()
                    ));
                }
                path
            }
            None => [Kind::Docker, Kind::Container]
                .iter()
                .find_map(|k| find_executable(k.name()))
                .ok_or_else(|| {
                    format!(
                        "コンテナの実行環境が見つからない（PATH に docker か container を入れるか、{RUNTIME_ENV} で指す）"
                    )
                })?,
        };
        let kind = if exe.file_name().is_some_and(|n| n == Kind::Container.name()) {
            Kind::Container
        } else {
            Kind::Docker
        };
        Ok(Self { exe, kind })
    }

    fn client(&self) -> Command {
        let mut cmd = Command::new(&self.exe);
        cmd.env_clear().envs(client_envs());
        cmd
    }

    /// client を流して答えを待つ。起動できないか、`limit` までに戻らなければ `Err`。
    fn ask(&self, args: &[&str], limit: Duration) -> Result<Reply, String> {
        let label = format!("{} {}", self.exe.display(), args.join(" "));
        let mut cmd = self.client();
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        own_group(&mut cmd);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("{label} を起動できない（{e}）"))?;
        let stdout = drain(child.stdout.take());
        let stderr = drain(child.stderr.take());
        let until = Instant::now() + limit;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if Instant::now() < until => thread::sleep(POLL),
                _ => break None,
            }
        };
        if status.is_none() {
            end_client(&mut child);
        }
        let text = |h: thread::JoinHandle<Vec<u8>>| {
            String::from_utf8_lossy(&h.join().unwrap_or_default()).into_owned()
        };
        let (stdout, stderr) = (text(stdout), text(stderr));
        let status = status.ok_or_else(|| format!("{label} が応答しない"))?;
        Ok(Reply {
            success: status.success(),
            stdout,
            stderr,
        })
    }

    fn inspect(&self, image: &str, limit: Duration) -> Result<Inspected, String> {
        let reply = self.ask(&["image", "inspect", image], limit)?;
        if !reply.success {
            return Ok(Inspected::Absent(reply.stderr.trim().to_string()));
        }
        let read = serde_json::from_str(&reply.stdout)
            .ok()
            .and_then(|v| self.read_image(&v));
        Ok(match read {
            Some((version, digest)) => Inspected::Found { version, digest },
            None => Inspected::Absent(format!(
                "この環境（{}）の image の版と digest を読めない",
                arch()
            )),
        })
    }

    /// `image inspect` の答えから（版の label, digest）。
    fn read_image(&self, answer: &Value) -> Option<(String, String)> {
        let image = &answer[0];
        let (labels, digest) = match self.kind {
            Kind::Docker => (&image["Config"]["Labels"], &image["Id"]),
            Kind::Container => {
                let own = image["variants"]
                    .as_array()?
                    .iter()
                    .map(|v| &v["config"])
                    .find(|c| c["architecture"] == arch())?;
                (
                    &own["config"]["Labels"],
                    &image["configuration"]["descriptor"]["digest"],
                )
            }
        };
        let version = labels[VERSION_LABEL].as_str()?;
        Some((version.to_string(), digest.as_str()?.to_string()))
    }

    /// Apple の container は、今の builder と違う CPU・メモリを渡すと（無指定の既定値でも）builder を作り直し、
    /// 利用者のほかの build のキャッシュを消す。今の値をそのまま渡し、読めなければ build しない。
    fn builder_size(&self) -> Result<Vec<String>, String> {
        if self.kind == Kind::Docker {
            return Ok(Vec::new());
        }
        let status = self
            .ask(&["builder", "status", "--format", "json"], QUERY_LIMIT)
            .map_err(|e| format!("builder の CPU・メモリを読めないので build しない: {e}"))?;
        let unread = || {
            format!(
                "builder の CPU・メモリを読めないので build しない: {}{}",
                status.stdout, status.stderr
            )
        };
        if !status.success {
            return Err(unread());
        }
        let status: Value = serde_json::from_str(&status.stdout).map_err(|_| unread())?;
        if status.as_array().is_some_and(Vec::is_empty) {
            return Ok(Vec::new());
        }
        let size = &status[0]["configuration"]["resources"];
        match (size["cpus"].as_u64(), size["memoryInBytes"].as_u64()) {
            (Some(cpus), Some(memory)) => Ok(vec![
                "--cpus".into(),
                cpus.to_string(),
                "--memory".into(),
                format!("{memory}b"),
            ]),
            _ => Err(unread()),
        }
    }

    /// 材料を一時ディレクトリに書き出して image を作る。作成の経過は標準エラーに出す。
    fn build(&self, made_of: &Materials, image: &str, fingerprint: &str) -> Result<(), String> {
        let archive_of = |source: &Value| -> Result<Archive, String> {
            serde_json::from_value(source["archives"][arch()].clone())
                .map_err(|e| format!("tools.json の {} の配布物を読めない: {e}", arch()))
        };
        let archive = archive_of(&made_of.source)?;
        let fail = |e: std::io::Error| format!("image の材料を書き出せない: {e}");
        let context = TempDir::create("loom-image").map_err(fail)?;
        let own = context.0.join(made_of.tool);
        let file = own.join("Dockerfile");
        fs::create_dir_all(own.join("src")).map_err(fail)?;
        fs::write(&file, made_of.dockerfile).map_err(fail)?;
        for (name, text) in made_of.files {
            fs::write(own.join("src").join(name), text).map_err(fail)?;
        }
        fs::write(context.0.join("entry.sh"), ENTRY).map_err(fail)?;

        let mut cmd = self.client();
        cmd.arg("build").args(self.builder_size()?);
        cmd.args(["--platform", &format!("linux/{}", arch())]);
        for (key, value) in [
            ("VERSION", made_of.version.as_str()),
            ("URL", &archive.url),
            ("SHA256", &archive.sha256),
            ("FINGERPRINT", fingerprint),
        ] {
            cmd.args(["--build-arg", &format!("{key}={value}")]);
        }
        if made_of.tool == ADAPTER_LEMMASCRIPT {
            let lean = archive_of(&made_of.source["lean"])?;
            let commit = |name: &str| {
                let commit = made_of.source["library"][name]["commit"].as_str();
                commit.ok_or_else(|| format!("tools.json の {name} の commit を読めない"))
            };
            for (key, value) in [
                ("LEAN_URL", lean.url.as_str()),
                ("LEAN_SHA256", lean.sha256.as_str()),
                ("LEMMASCRIPT_COMMIT", commit("lemmascript")?),
                ("VELVET_COMMIT", commit("velvet")?),
            ] {
                cmd.args(["--build-arg", &format!("{key}={value}")]);
            }
        }
        cmd.args(["--tag", image]).arg("--file").arg(file);
        let status = cmd
            .arg(&context.0)
            .stdin(Stdio::null())
            .stdout(std::io::stderr())
            .status()
            .map_err(|e| format!("{} を起動できない（{e}）", self.exe.display()))?;
        if !status.success() {
            return Err(format!("{image} を作れない（{status}）"));
        }
        Ok(())
    }
}

enum Inspected {
    Found { version: String, digest: String },
    Absent(String),
}

/// image を置く場所の空き容量。実行環境に聞く共通の方法が無いので、既定の置き場で見る。
fn free_bytes(kind: Kind) -> Option<u64> {
    let docker = Path::new("/var/lib/docker");
    let place = if kind == Kind::Docker && docker.exists() {
        docker.to_path_buf()
    } else {
        env::var_os("HOME").map_or_else(|| "/".into(), PathBuf::from)
    };
    let out = Command::new("/bin/df")
        .arg("-Pk")
        .arg(place)
        .env_clear()
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let kib: u64 = text
        .lines()
        .nth(1)?
        .split_whitespace()
        .nth(3)?
        .parse()
        .ok()?;
    kib.checked_mul(1024)
}

// ---- 用意 ----

/// 用意済みの image と、それを動かす実行環境。
#[derive(Debug, Clone)]
pub struct PreparedImage {
    runtime: Runtime,
    image: String,
    fingerprint: String,
    digest: String,
    pub version: String,
}

impl PreparedImage {
    pub fn executable(&self) -> &Path {
        &self.runtime.exe
    }
}

/// 今の材料の image を探す。作らない。`version` は lean の版。
pub fn find_image(
    adapter: &str,
    version: Option<&str>,
) -> Result<PreparedImage, UnavailableReason> {
    let missing = |code, detail| UnavailableReason { code, detail };
    let runtime = Runtime::find().map_err(|e| missing("executable_not_found", e))?;
    let Some(made_of) = Materials::of(adapter, version) else {
        return Err(match version {
            Some(v) if adapter == ADAPTER_LEAN => missing(
                "version_unreadable",
                format!(
                    "{}。モデルの lean-toolchain を対応する版に書き換える",
                    unsupported_lean(v)
                ),
            ),
            _ => missing("dependency_missing", format!("{adapter} の image は無い")),
        });
    };
    let fingerprint = made_of.fingerprint();
    let image = image_name(adapter, &fingerprint);
    let why = match runtime.inspect(&image, QUERY_LIMIT) {
        Ok(Inspected::Found { version, digest }) => {
            return Ok(PreparedImage {
                runtime,
                image,
                fingerprint,
                digest,
                version,
            });
        }
        Ok(Inspected::Absent(why)) | Err(why) => why,
    };
    let exe = runtime.exe.display();
    let wanted = version.map_or_else(String::new, |v| format!(",\"version\":\"{v}\""));
    Err(missing(
        "dependency_missing",
        format!(
            "{exe} から image {image} を使えない: {why}。{} が動いていることを確かめ、image が無ければ echo '{{\"adapter\":\"{adapter}\"{wanted}}}' | formal-method-core prepare-image で作る",
            runtime.kind.name()
        ),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PrepareImageInput {
    adapter: String,
    version: Option<String>,
}

/// `prepare-image`。今の材料の image が無ければ作る。
pub fn run_prepare_image(input: Value) -> Result<Value, InputError> {
    let PrepareImageInput { adapter, version } = types::parse(input)?;
    schema::check_enum("ImageTool", &adapter)?;
    let version = match version {
        Some(_) if adapter != ADAPTER_LEAN => {
            return Err(InputError::new(format!("{adapter} の版は選べない")));
        }
        Some(v) => v,
        None => own_lean_version().to_string(),
    };
    let made_of = Materials::of(&adapter, Some(&version)).ok_or_else(|| {
        InputError::new(if adapter == ADAPTER_LEAN {
            unsupported_lean(&version)
        } else {
            format!("{adapter} の image は無い")
        })
    })?;
    let fingerprint = made_of.fingerprint();
    let runtime = Runtime::find().map_err(InputError::new)?;
    let image = image_name(&adapter, &fingerprint);
    let present = |r| matches!(r, Inspected::Found { .. });
    let built = !present(
        runtime
            .inspect(&image, QUERY_LIMIT)
            .map_err(InputError::new)?,
    );
    if built {
        if let Some(free) = free_bytes(runtime.kind).filter(|f| *f < made_of.build_free_bytes) {
            let gib = |b: u64| b as f64 / GIB as f64;
            return Err(InputError::new(format!(
                "空き容量が足りないので {image} を作らない（空き {:.1} GiB、要るのは約 {:.0} GiB）",
                gib(free),
                gib(made_of.build_free_bytes)
            )));
        }
        let made = runtime.build(&made_of, &image, &fingerprint);
        made.map_err(InputError::new)?;
        if let Inspected::Absent(why) = runtime
            .inspect(&image, QUERY_LIMIT)
            .map_err(InputError::new)?
        {
            return Err(InputError::new(format!("作った {image} を使えない: {why}")));
        }
    }
    Ok(json!({
        "adapter": adapter,
        "image": image,
        "fingerprint": fingerprint,
        "runtime": runtime.exe,
        "built": built,
    }))
}

// ---- 1 回の起動 ----

/// コンテナで起動した実行の記録（`$defs/ContainerRun`）。
#[derive(Debug, Clone, Serialize)]
pub struct ContainerRun {
    runtime: &'static str,
    image: String,
    fingerprint: String,
    digest: String,
    startup_ms: Value,
    pub leftover: Option<String>,
    /// 次の `run-checks` で流し直す理由。
    #[serde(skip)]
    pub rerun: Option<&'static str>,
    /// 実行環境の失敗で、道具の結果が無い理由（始まらなかったか、結果を決められない）。
    pub failure: Option<String>,
}

impl ContainerRun {
    /// 同じ検査の続きの起動の、流し直す理由・失敗の理由・残ったコンテナを、まだ無ければ引き継ぐ。
    pub fn absorb(&mut self, next: Option<&ContainerRun>) {
        let Some(next) = next else { return };
        self.rerun = self.rerun.or(next.rerun);
        if self.failure.is_none() {
            self.failure.clone_from(&next.failure);
        }
        if self.leftover.is_none() {
            self.leftover.clone_from(&next.leftover);
        }
    }

    /// 続きの起動の準備が、入力によらない理由で失敗した。
    pub(crate) fn fail(&mut self, failure: String) {
        self.rerun.get_or_insert(RUNTIME_FAILURE);
        self.failure.get_or_insert(failure);
    }
}

/// 入口が書いた「終わった」記録。
#[derive(Debug, PartialEq, Eq)]
struct Finished {
    at_ms: u64,
    exit_code: i32,
    /// 読めなかった値は `None`。
    oom_kill: Option<u64>,
    timed_out: bool,
    peak_bytes: Option<u64>,
    cpu_ms: Option<u64>,
}

impl Finished {
    /// 知らない key・欠けた key・壊れた値があれば、記録は無いものとして扱う。
    fn parse(text: &str) -> Option<Self> {
        let mut fields = BTreeMap::new();
        for line in text.lines() {
            let (key, value) = line.split_once('=')?;
            if fields.insert(key, value).is_some() {
                return None;
            }
        }
        let measured = |v: &str| match v {
            "unknown" => Some(None),
            n => n.parse().ok().map(Some),
        };
        let finished = Self {
            at_ms: fields.remove("at_ms")?.parse().ok()?,
            exit_code: fields.remove("exit_code")?.parse().ok()?,
            oom_kill: measured(fields.remove("oom_kill")?)?,
            timed_out: match fields.remove("timed_out")? {
                "0" => false,
                "1" => true,
                _ => return None,
            },
            peak_bytes: measured(fields.remove("peak_bytes")?)?,
            cpu_ms: measured(fields.remove("cpu_ms")?)?,
        };
        fields.is_empty().then_some(finished)
    }
}

/// `started` の時刻（コンテナの時計）。
fn read_started(result: &Path) -> Option<u64> {
    let text = fs::read_to_string(result.join("started")).ok()?;
    text.trim_end().strip_prefix("at_ms=")?.parse().ok()
}

/// 起動ごとに重ならない名前。
fn unique_name(prefix: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{}-{nanos:x}-{n}", std::process::id())
}

/// 使い終わると中身ごと消える一時ディレクトリ。
struct TempDir(PathBuf);

impl TempDir {
    fn create(prefix: &str) -> std::io::Result<Self> {
        let path = env::temp_dir().join(unique_name(prefix));
        fs::create_dir(&path)?;
        // mount はホストと同じパスに置くので、symlink を含まない形にする
        Ok(Self(path.canonicalize()?))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn own_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = cmd;
}

/// client を子ごと終わらせる。コンテナは止まらない。
fn end_client(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(group) = i32::try_from(child.id()) {
        unsafe { kill(-group, 9) };
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn drain(pipe: Option<impl Read + Send + 'static>) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    })
}

impl PreparedImage {
    fn run_args(
        &self,
        name: &str,
        result: &Path,
        spec: &ExecutionSpec,
        adapter: &dyn SolverAdapter,
    ) -> Vec<String> {
        let memory = format!("{MEMORY_BYTES}b");
        let mut args: Vec<String> = ["run", "--rm", "-i", "--name", name, "--network", "none"]
            .into_iter()
            .chain(["--memory", &memory])
            .chain(match self.runtime.kind {
                Kind::Docker => vec!["--memory-swap", &memory, "--pull", "never"],
                Kind::Container => vec!["--progress", "none"],
            })
            .map(String::from)
            .collect();
        let work = spec.job.as_ref().map(|j| j.work_dir());
        for dir in [Some(result), work].into_iter().flatten() {
            args.extend(["--volume".into(), format!("{0}:{0}", dir.display())]);
        }
        for (key, value) in adapter.envs_for(spec) {
            args.extend(["--env".into(), format!("{key}={value}")]);
        }
        #[cfg(unix)]
        {
            // root で書いた置き場は、ホストの利用者が消せない
            let (uid, gid) = unsafe { (getuid(), getgid()) };
            args.extend(["--user".into(), format!("{uid}:{gid}")]);
        }
        args.push(self.image.clone());
        args.push(spec.tool_time_limit_seconds.max(1).to_string());
        args.push(result.display().to_string());
        args.extend(adapter.args_for(spec));
        args
    }

    /// 名前を指定してコンテナを止め、client を終わらせる。止められなければ `false`。
    /// 起動の途中では止める指示が失敗するので、効くまで繰り返す。
    /// client が終わった後の失敗は、実行環境が応答しているときだけ、コンテナがもう無いことを示す。
    fn stop(&self, name: &str, client: &mut Child) -> bool {
        let until = Instant::now() + STOP_LIMIT;
        let exited = |client: &mut Child| !matches!(client.try_wait(), Ok(None));
        let stopped = loop {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break false;
            }
            let ended = exited(client);
            match self.runtime.ask(&["kill", name], left) {
                Ok(reply) if reply.success => break true,
                Ok(_) => {}
                Err(_) => break false,
            }
            let left = until.saturating_duration_since(Instant::now());
            if ended && let Ok(Inspected::Found { .. }) = self.runtime.inspect(&self.image, left) {
                break true;
            }
            thread::sleep(Duration::from_millis(50));
        };
        while stopped && !exited(client) && Instant::now() < until {
            thread::sleep(POLL);
        }
        end_client(client);
        stopped
    }

    /// 1 回の実行を新しいコンテナで起動し、入口の記録・時間の上限・出力の上限を適用して完了まで待つ。
    pub fn run(
        &self,
        spec: &ExecutionSpec,
        adapter: &dyn SolverAdapter,
        abort_flag: &Arc<AtomicBool>,
    ) -> ExecutionOutcome {
        if let Some(reason) = interrupted(spec, abort_flag) {
            return ExecutionOutcome::not_started(&spec.execution_id, Some(reason), None);
        }
        let launched = TempDir::create("loom-result")
            .map_err(|e| format!("結果の置き場を作れない（{e}）"))
            .and_then(|result| {
                let name = unique_name(&format!("loom-{}", adapter.id()));
                let mut cmd = self.runtime.client();
                cmd.args(self.run_args(&name, &result.0, spec, adapter))
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                own_group(&mut cmd);
                let client = cmd
                    .spawn()
                    .map_err(|e| format!("{} を起動できない（{e}）", self.runtime.exe.display()))?;
                Ok((result, name, client))
            });
        match launched {
            Ok((result, name, client)) => {
                self.watch(spec, adapter, abort_flag, &result.0, &name, client)
            }
            Err(failure) => {
                let mut outcome =
                    ExecutionOutcome::not_started(&spec.execution_id, None, Some(failure.clone()));
                outcome.container = Some(self.record(None, None, Some(failure)));
                outcome
            }
        }
    }

    /// 起動の記録。`failure` があるときだけ、実行環境の失敗として流し直す印を付ける。
    fn record(
        &self,
        startup: Option<Duration>,
        leftover: Option<String>,
        failure: Option<String>,
    ) -> ContainerRun {
        ContainerRun {
            runtime: self.runtime.kind.name(),
            image: self.image.clone(),
            fingerprint: self.fingerprint.clone(),
            digest: self.digest.clone(),
            startup_ms: startup.map_or_else(|| json!("取得できず"), |d| json!(millis(d))),
            leftover,
            rerun: failure.as_ref().map(|_| RUNTIME_FAILURE),
            failure,
        }
    }

    /// 起動した client を終わりまで見て、置き場の記録から終わり方を決める。
    fn watch(
        &self,
        spec: &ExecutionSpec,
        adapter: &dyn SolverAdapter,
        abort_flag: &Arc<AtomicBool>,
        result: &Path,
        name: &str,
        mut client: Child,
    ) -> ExecutionOutcome {
        let launched = Instant::now();
        // 標準入力へ query を書いて閉じる（broken pipe は無視）
        if let Some(mut stdin) = client.stdin.take() {
            let query = spec.query.clone().into_bytes();
            thread::spawn(move || {
                let _ = stdin.write_all(&query);
            });
        }
        let stderr = drain(client.stderr.take());
        let stdout = client.stdout.take();
        let machine = Mutex::new(ExecutionStateMachine::new(spec, adapter));

        // 「始めた」を見た時刻（ホストの時計）と、始まる前に止めた理由
        let mut seen: Option<Instant> = None;
        let mut given_up: Option<(Option<&'static str>, Option<String>)> = None;
        let mut ended: Option<Instant> = None;
        let mut dropped = false;
        let mut stopped = true;
        thread::scope(|scope| {
            scope.spawn(|| {
                let Some(mut out) = stdout else { return };
                let mut chunk = [0u8; 8192];
                while let Ok(n @ 1..) = out.read(&mut chunk) {
                    machine.lock().unwrap().on_stdout(&chunk[..n]);
                }
            });
            loop {
                if seen.is_none() && read_started(result).is_some() {
                    seen = Some(Instant::now());
                }
                if !matches!(client.try_wait(), Ok(None)) {
                    // 入口が終わりを記録していなければ、client だけが終わってコンテナが残っていることがある
                    // その道具の出力は途中で切れている。止めるまでに始まりや終わりが記録されても、結果にしない
                    if !result.join("finished").exists() {
                        dropped = true;
                        if read_started(result).is_none() {
                            given_up = Some((None, None));
                        }
                        stopped = self.stop(name, &mut client);
                    }
                    break;
                }
                if ended.is_none() && result.join("finished").exists() {
                    ended = Some(Instant::now());
                }
                let must_stop = match seen {
                    // 道具は終わっている。コンテナの片付けに掛かる時間を、道具の上限にも依頼元の期限にも数えない
                    _ if ended.is_some() => ended.is_some_and(|at| at.elapsed() >= STOP_LIMIT),
                    None => {
                        given_up = match interrupted(spec, abort_flag) {
                            Some(reason) => Some((Some(reason), None)),
                            None if launched.elapsed() >= STARTUP_LIMIT => Some((
                                None,
                                Some(format!(
                                    "コンテナが {} 秒で始まらない",
                                    STARTUP_LIMIT.as_secs()
                                )),
                            )),
                            None => None,
                        };
                        given_up.is_some()
                    }
                    Some(at) => {
                        let mut machine = machine.lock().unwrap();
                        let limit = Duration::from_secs(spec.tool_time_limit_seconds);
                        if adapter.enforces_tool_limit() && at.elapsed() >= limit {
                            machine.on_tool_limit();
                        }
                        match interrupted(spec, abort_flag) {
                            Some("deadline") => machine.on_deadline(),
                            Some(_) => machine.on_abort(),
                            None => {}
                        }
                        machine.kill_requested()
                    }
                };
                if must_stop {
                    stopped = self.stop(name, &mut client);
                    break;
                }
                thread::sleep(POLL);
            }
        });

        let client_error = String::from_utf8_lossy(&stderr.join().unwrap_or_default())
            .trim()
            .to_string();
        let leftover = (!stopped).then(|| name.to_string());
        let startup = seen.map(|at| at - launched);
        let started = read_started(result).filter(|_| given_up.is_none());
        let Some(started_ms) = started else {
            let (reason, failure) = given_up.unwrap_or_default();
            let failure = failure.or_else(|| {
                reason
                    .is_none()
                    .then(|| "コンテナで道具が始まらなかった".to_string())
            });
            let failure = failure.map(|f| format!("{f}: {client_error}"));
            let mut outcome =
                ExecutionOutcome::not_started(&spec.execution_id, reason, failure.clone());
            outcome.container = Some(self.record(None, leftover, failure));
            return outcome;
        };

        let mut machine = machine.into_inner().unwrap();
        machine.on_stderr(&fs::read(result.join("stderr")).unwrap_or_default());
        let finished = fs::read_to_string(result.join("finished"))
            .ok()
            .and_then(|text| Finished::parse(&text))
            .filter(|f| !dropped || f.oom_kill.is_some_and(|n| n > 0));
        // 終わったのを見る前に始まって終わった道具では、終わりを見た時刻までを起動とみなす
        let startup = startup.unwrap_or_else(|| launched.elapsed());
        let mut stats = ProcessStats {
            elapsed_ms: seen.map(|at| millis(at.elapsed())),
            ..ProcessStats::default()
        };
        let mut out_of_memory = false;
        let mut failure = None;
        match &finished {
            Some(f) => {
                stats.elapsed_ms = f.at_ms.checked_sub(started_ms);
                stats.peak_rss_bytes = f.peak_bytes;
                stats.cpu_time_ms = f.cpu_ms;
                if f.oom_kill.is_some_and(|n| n > 0) {
                    machine.on_memory_limit();
                    stats.memory_limit_hit = Some(MemoryLimitHit {
                        detected_by: "実行側",
                        limit_bytes: MEMORY_BYTES,
                    });
                    out_of_memory = true;
                } else if f.timed_out {
                    machine.on_tool_limit();
                } else if f.oom_kill.is_none() && f.exit_code != 0 && !machine.kill_requested() {
                    machine.on_lost();
                    failure = Some(format!(
                        "メモリ不足を見分けられないので、終了コード {} を道具の結果にしない",
                        f.exit_code
                    ));
                }
            }
            None if !machine.kill_requested() => {
                machine.on_lost();
                failure = Some(format!("終わりの記録が無い: {client_error}"));
            }
            None => {}
        }
        let mut outcome = machine.finish(finished.map(|f| f.exit_code), stats);
        if outcome.stats.memory_limit_hit.is_none() {
            outcome.stats.memory_limit_hit =
                adapter.own_memory_limit_hit(&outcome.stdout, outcome.exit_code);
        }
        let mut run = self.record(Some(startup), leftover, failure);
        if out_of_memory {
            run.rerun = Some("memory");
        }
        outcome.container = Some(run);
        adapter.settle(spec, &mut outcome);
        outcome
    }
}

/// 依頼元の期限か中断。
fn interrupted(spec: &ExecutionSpec, abort_flag: &AtomicBool) -> Option<&'static str> {
    if abort_flag.load(Ordering::Acquire) {
        return Some("aborted");
    }
    let over = spec.deadline.is_some_and(|d| Instant::now() >= d);
    over.then_some("deadline")
}

fn millis(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

/// 道具は始まったが、その結果を決められない実行の終わり方。
pub(crate) fn lost_end() -> End {
    End {
        abnormal_exit: true,
        ..crate::adapter_isabelle::ended("なし")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_supported_arch_has_an_archive_with_a_digest() {
        let own = [
            ADAPTER_Z3,
            ADAPTER_TLC,
            ADAPTER_ALLOY,
            ADAPTER_CLINGO,
            ADAPTER_ISABELLE,
            ADAPTER_VERUS,
            ADAPTER_LEMMASCRIPT,
            CHECK_EVIDENCE,
        ]
        .map(|tool| Materials::of(tool, None));
        let leans = lean_versions();
        let leans = leans
            .iter()
            .map(|v| Materials::of(ADAPTER_LEAN, Some(v.as_str())));
        for made_of in own.into_iter().chain(leans).map(Option::unwrap) {
            for arch in ["arm64", "amd64"] {
                let label = format!("{} {} {arch}", made_of.tool, made_of.version);
                let archive = made_of.source["archives"][arch].clone();
                let archive: Archive = serde_json::from_value(archive).expect(&label);
                assert!(archive.url.starts_with("https://"), "{label}");
                assert!(archive.url.contains(&made_of.version), "{label}");
                assert_eq!(archive.sha256.len(), 64, "{label}");
            }
        }
    }

    /// 版・commit・検査の手順のどれを変えても、前の image を使わない。
    #[test]
    fn the_lemmascript_fingerprint_covers_everything_in_the_image() {
        let current = || Materials::of(ADAPTER_LEMMASCRIPT, None).unwrap();
        let before = current().fingerprint();
        for at in [
            "/version",
            "/archives/amd64/sha256",
            "/lean/version",
            "/lean/archives/arm64/sha256",
            "/library/lemmascript/commit",
            "/library/velvet/commit",
        ] {
            let mut made_of = current();
            *made_of.source.pointer_mut(at).expect(at) = json!("0".repeat(64));
            assert_ne!(made_of.fingerprint(), before, "{at}");
        }
        let names: Vec<&str> = current().files.iter().map(|(name, _)| *name).collect();
        assert_eq!(names, ["verify.sh", "Check.lean", "subset.mjs"]);
        for i in 0..names.len() {
            let mut files = current().files.to_vec();
            files[i].1 = "changed";
            let made_of = Materials {
                files: files.leak(),
                ..current()
            };
            assert_ne!(made_of.fingerprint(), before, "{}", names[i]);
        }
    }

    #[test]
    fn a_finished_record_with_a_repeated_key_is_no_record() {
        let good = "at_ms=9\nexit_code=0\noom_kill=unknown\ntimed_out=0\npeak_bytes=1\ncpu_ms=2\n";
        assert!(Finished::parse(good).is_some());
        assert_eq!(Finished::parse(&format!("{good}exit_code=1\n")), None);
    }
}
