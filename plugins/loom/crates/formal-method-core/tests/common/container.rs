//! 偽のコンテナ実行環境（`fake-runtime.pl`）の置き場と、起動の跡の読み取り。
//! `LOOM_CONTAINER_RUNTIME` で指す。Docker は無くてよい。
//! 実物の image を使うテストの入口（`real_image`）もここに置く。
use super::executable::write_executable;
use super::{assert_conforms, run_env, temp_path};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};

/// 実行体に渡す環境変数。
pub type Envs = Vec<(&'static str, String)>;

pub fn run_with(args: &[&str], stdin: &str, envs: &Envs) -> super::Output {
    let envs: Vec<(&str, &str)> = envs.iter().map(|(k, v)| (*k, v.as_str())).collect();
    run_env(args, stdin, &envs)
}

/// `envs` の環境で成功した `sub` の出力。`output` は出力の `$defs` の名前。
pub fn call_with(sub: &str, input: &Value, envs: &Envs, output: &str) -> Value {
    let out = run_with(&[sub], &input.to_string(), envs);
    assert_eq!(out.code, Some(0), "{sub} が失敗: {}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, output);
    v
}

/// 実行環境がどこにも無い環境。PATH は空のディレクトリ（`/usr/bin` には docker がありうる）。
pub fn absent(dir: &Path) -> Envs {
    let empty = dir.join("no-tools");
    fs::create_dir_all(&empty).unwrap();
    vec![
        ("LOOM_CONTAINER_RUNTIME", String::new()),
        ("PATH", empty.display().to_string()),
    ]
}

/// 1 回の `run` の跡。
pub struct Started {
    pub name: String,
    pub result_dir: PathBuf,
    pub limit: u64,
    pub memory: u64,
    pub docker_host: String,
    pub image: String,
}

/// `<dir>/runtime` に置いた偽の実行環境。捨てるときに、残ったコンテナを止める。
pub struct Runtime {
    root: PathBuf,
    pub exe: PathBuf,
}

impl Runtime {
    /// `kind` は実行体のファイル名。`tool` は道具の本文（sh）。前の挙動の指定は消し、跡は残す。
    pub fn install(dir: &Path, kind: &str, tool: &str) -> Self {
        let images = format!("isabelle {} {}", fingerprint(), version_of("isabelle"));
        Self::with_images(dir, kind, tool, &images)
    }

    /// `images` は、ある image の表（1 行に「道具 指紋 版」）。
    pub fn with_images(dir: &Path, kind: &str, tool: &str, images: &str) -> Self {
        let root = dir.join("runtime");
        for d in ["conf", "image"] {
            let _ = fs::remove_dir_all(root.join(d));
        }
        for d in ["bin", "conf", "image", "state/containers"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        let exe = root.join("bin").join(kind);
        write_executable(&exe, include_str!("fake-runtime.pl"));
        write_executable(&root.join("image/tool"), &format!("#!/bin/sh\n{tool}\n"));
        let rt = Self { root, exe };
        let versions: String = tools()
            .keys()
            .map(String::as_str)
            .chain(["check-evidence"])
            .map(|id| format!("{id} {}\n", version_of(id)))
            .collect();
        rt.set("images", images).set("versions", &versions)
    }

    /// 偽の Docker に、`tools`（道具と、その本文）の今の image だけがある。
    pub fn of(dir: &Path, tools: &[(&str, &str)]) -> Self {
        let images: String = tools
            .iter()
            .map(|(id, _)| {
                let print = fingerprint_of(&json!({ "adapter": id }));
                format!("{id} {print} {}\n", version_of(id))
            })
            .collect();
        let rt = Self::with_images(dir, "docker", "exit 1", &images);
        for (id, body) in tools {
            let path = rt.root.join("image").join(id);
            write_executable(&path, &format!("#!/bin/sh\n{body}\n"));
        }
        rt
    }

    /// 挙動を指定する。鍵は `fake-runtime.pl` の `conf`。
    pub fn set(self, key: &str, value: &str) -> Self {
        fs::write(self.root.join("conf").join(key), value).unwrap();
        self
    }

    /// これからの `n` 回目（1 から）の起動だけの挙動を指定する。順に起動するテストで使う。
    pub fn set_nth(self, n: usize, key: &str, value: &str) -> Self {
        let dir = format!("conf/{}", self.starts().len() + n);
        fs::create_dir_all(self.root.join(&dir)).unwrap();
        fs::write(self.root.join(dir).join(key), value).unwrap();
        self
    }

    pub fn unset(self, key: &str) -> Self {
        let _ = fs::remove_file(self.root.join("conf").join(key));
        self
    }

    /// PATH には何も置かない。実行環境は `LOOM_CONTAINER_RUNTIME` だけで届く。
    pub fn envs(&self) -> Envs {
        let mut envs = absent(self.root.parent().unwrap());
        envs[0].1 = self.exe.display().to_string();
        envs
    }

    fn state(&self, name: &str) -> String {
        fs::read_to_string(self.root.join("state").join(name)).unwrap_or_default()
    }

    pub fn calls(&self) -> Vec<String> {
        self.state("calls").lines().map(String::from).collect()
    }

    pub fn starts(&self) -> Vec<Started> {
        self.state("runs")
            .lines()
            .map(|line| {
                let f: Vec<&str> = line.split('\t').collect();
                Started {
                    name: f[0].into(),
                    result_dir: f[1].into(),
                    limit: f[2].parse().unwrap(),
                    memory: f[3].parse().unwrap(),
                    docker_host: f[4].into(),
                    image: f[5].into(),
                }
            })
            .collect()
    }

    pub fn kills(&self, name: &str) -> usize {
        self.state(&format!("containers/{name}/kills"))
            .lines()
            .count()
    }

    /// 終わっても止められてもいないコンテナの名前。
    pub fn alive(&self) -> Vec<String> {
        let running = |s: &Started| {
            let c = self.root.join("state/containers").join(&s.name);
            c.join("pid").exists() && !c.join("done").exists()
        };
        let starts = self.starts();
        starts.into_iter().filter(running).map(|s| s.name).collect()
    }

    pub fn violations(&self) -> String {
        self.state("violations")
    }

    /// 取り決めどおりに呼ばれ、コンテナも置き場も残っていない。
    pub fn assert_settled(&self, label: &str) {
        assert_eq!(self.violations(), "", "{label}: 取り決めと違う呼び方");
        assert_eq!(self.alive(), [""; 0], "{label}: コンテナが残った");
        for s in self.starts() {
            assert!(!s.result_dir.exists(), "{label}: 置き場が残った");
        }
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        if !self.alive().is_empty() {
            let _ = Command::new(&self.exe).arg("reap").status();
        }
    }
}

/// Isabelle の `prepare-image` の出力。
pub fn prepare_image(envs: &Envs) -> Value {
    prepare(&json!({ "adapter": "isabelle" }), envs)
}

/// `prepare-image` の出力。
pub fn prepare(input: &Value, envs: &Envs) -> Value {
    call_with("prepare-image", input, envs, "PrepareImageOutput")
}

/// Isabelle の、今の材料の指紋（全桁）。
pub fn fingerprint() -> &'static str {
    static FINGERPRINT: OnceLock<String> = OnceLock::new();
    FINGERPRINT.get_or_init(|| fingerprint_of(&json!({ "adapter": "isabelle" })))
}

/// `prepare-image` の入力ごとの、今の材料の指紋（全桁）。どの指紋の image もある実行環境で流して読む。
/// build させないのは、空き容量の確認で止まらないようにするため。
pub fn fingerprint_of(input: &Value) -> String {
    static KNOWN: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());
    let key = input.to_string();
    if let Some(known) = KNOWN.lock().unwrap().get(&key) {
        return known.clone();
    }
    // 求める間は鍵を持たない。1 つの道具の失敗を、他の道具のテストに広げない
    let dir = temp_path("fingerprint");
    let rt = Runtime::with_images(&dir, "docker", "exit 1", "").unset("images");
    let out = prepare(input, &rt.envs());
    let print = out["fingerprint"].as_str().unwrap().to_string();
    KNOWN.lock().unwrap().insert(key, print.clone());
    print
}

/// image の材料（`tools.json`）。
fn tools() -> &'static serde_json::Map<String, Value> {
    static TOOLS: OnceLock<serde_json::Map<String, Value>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        let path = Path::new(super::MANIFEST_DIR).join("../../containers/tools.json");
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    })
}

/// 道具の版。image の材料（`tools.json`）から引く。Lean と引用の照合は、対応する版を複数持てるので `lean::VERSION`。
pub fn version_of(adapter: &str) -> &'static str {
    match adapter {
        "lean" | "check-evidence" => super::lean::VERSION,
        _ => {
            let tool = tools().get(adapter);
            let tool = tool.unwrap_or_else(|| panic!("tools.json に {adapter} が無い"));
            tool["version"].as_str().unwrap()
        }
    }
}

/// 検査の記録の payload に、今の image のコンテナで起動した検査の値を足す。
pub fn with_container(mut payload: Value) -> Value {
    let adapter = payload["adapter"].as_str().unwrap().to_string();
    let print = fingerprint_of(&json!({ "adapter": adapter }));
    payload["container"] = json!({ "runtime": "docker",
        "image": format!("loom-{adapter}:{}", &print[..16]), "fingerprint": print,
        "digest": format!("sha256:{}", "d".repeat(64)), "startup_ms": 1, "leftover": null,
        "failure": null });
    payload["rerun"] = Value::Null;
    payload
}

pub type Change = fn(&mut Value);

/// 起動した検査の記録の payload を変えたもの。どれも、今の image の結果ではない。
pub const STALE: [(&str, Change); 5] = [
    ("指紋が違う", |p| {
        p["container"]["fingerprint"] = json!("0".repeat(64))
    }),
    ("ローカルの道具の記録", |p| {
        p["container"] = Value::Null
    }),
    ("container の欄が無い", |p| {
        p.as_object_mut().unwrap().remove("container").unwrap();
    }),
    ("rerun の欄が無い", |p| {
        p.as_object_mut().unwrap().remove("rerun").unwrap();
    }),
    ("failure の欄が無い", |p| {
        let container = p["container"].as_object_mut().unwrap();
        container.remove("failure").unwrap();
    }),
];

/// 記録の `at`（JSON Pointer）に、コンテナの上限に当たったことが残っている。
pub fn assert_container_memory(record: &Value, at: &str, label: &str) {
    let by = record.pointer(at).map(|hit| &hit["detected_by"]);
    assert_eq!(by, Some(&json!("実行側")), "{label} {at}: {record}");
}

/// 流し直す失敗で終わる起動（`rerun` の値と、`conf` の鍵と値）。途中で失われる・メモリ不足・始まらない。
pub const BROKEN: [(&str, &str, &str); 3] = [
    ("runtime_failure", "finished", "none"),
    (
        "memory",
        "finished",
        "at_ms={now}\nexit_code={exit}\noom_kill=1\ntimed_out=0\npeak_bytes=1\ncpu_ms=1\n",
    ),
    ("runtime_failure", "fail_start", "daemon exploded"),
];

/// 実行環境の失敗で流し直す記録だけが、その理由を `container.failure` に持つ。返すのは理由。
pub fn failure_of(payload: &Value) -> Option<&str> {
    let failure = payload["container"]["failure"].as_str();
    let broken = payload["rerun"] == "runtime_failure";
    assert_eq!(failure.is_some_and(|f| !f.is_empty()), broken, "{payload}");
    failure
}

// ---- 実物の image ----

/// 実物の実行環境と、用意済みの image。
pub struct RealImage {
    pub runtime: PathBuf,
    pub image: String,
    pub envs: Envs,
}

/// `make test-<道具>` の絞り込みが、`thread` の名前のテストを選ぶか。1 スレッドで流すと名前は取れず、`main` になる。
/// Isabelle は、道具の名前の無いテストも `real_` で選ぶ。
pub fn is_selected(adapter: &str, thread: &str) -> bool {
    let prefix = match adapter {
        "isabelle" => "real_".to_string(),
        _ => format!("real_{adapter}_"),
    };
    let test = thread.rsplit("::").next().unwrap();
    thread == "main" || test.starts_with(&prefix)
}

/// `LOOM_REQUIRE_CONTAINER=1` のときだけ、実物の image を返す。用意済みの image が無ければ、作らずに失敗する。
/// どこでも流れないテストを普段の実行で見つけるため、名前は指定が無くても照らす。
pub fn real_image(adapter: &str) -> Option<RealImage> {
    let current = std::thread::current();
    let name = current.name().unwrap_or("main");
    assert!(
        is_selected(adapter, name),
        "{name}: 実物の {adapter} を使うテストの名前は real_{adapter}_ で始める"
    );
    if std::env::var("LOOM_REQUIRE_CONTAINER").is_ok_and(|v| v == "1") {
        let envs: Envs = vec![("PATH", std::env::var("PATH").unwrap_or_default())];
        // prepare-image は無い image を作ってしまうので、有無は probe-tools で見る
        let input = json!({ "adapters": [adapter] });
        let out = call_with("probe-tools", &input, &envs, "ProbeToolsOutput");
        let status = &out["tools"][0];
        assert_eq!(
            (&status["available"], &status["version"]),
            (&json!(true), &json!(version_of(adapter))),
            "実物の image を使えない: {status}"
        );
        let prepared = prepare(&json!({ "adapter": adapter }), &envs);
        assert_eq!(prepared["built"], json!(false), "image を作り直した");
        return Some(RealImage {
            runtime: status["executable"].as_str().unwrap().into(),
            image: prepared["image"].as_str().unwrap().into(),
            envs,
        });
    }
    eprintln!("LOOM_REQUIRE_CONTAINER=1 でないので、{adapter} の実物のテストを飛ばす");
    None
}

/// 取り決めの形で直接起動した、実物のコンテナの 1 回分。
pub struct Launched {
    pub exit: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub finished: BTreeMap<String, String>,
}

impl RealImage {
    /// image の入口を、置き場 `<dir>/result` と作業ディレクトリ `<dir>/work` で直接起動する。
    pub fn launch(
        &self,
        dir: &Path,
        memory: &str,
        limit: u32,
        env: &[(&str, &str)],
        tool: &[&str],
    ) -> Launched {
        let (result, work) = (dir.join("result"), dir.join("work"));
        for d in [&result, &work] {
            fs::create_dir_all(d).unwrap();
        }
        let id = |flag: &str| {
            let out = Command::new("id").arg(flag).output().unwrap();
            String::from_utf8(out.stdout).unwrap().trim().to_string()
        };
        let name = format!(
            "loom-test-{}-{}",
            std::process::id(),
            dir.file_name().unwrap().to_str().unwrap()
        );
        let apple = self.runtime.file_name().is_some_and(|n| n == "container");
        let mut cmd = Command::new(&self.runtime);
        cmd.args(["run", "--rm", "-i", "--name", &name]).args([
            "--network",
            "none",
            "--memory",
            memory,
        ]);
        if apple {
            cmd.args(["--progress", "none"]);
        } else {
            cmd.args(["--memory-swap", memory, "--pull", "never"]);
        }
        for d in [&result, &work] {
            cmd.arg("--volume").arg(format!("{0}:{0}", d.display()));
        }
        for (k, v) in env {
            cmd.arg("--env").arg(format!("{k}={v}"));
        }
        cmd.args(["--user", &format!("{}:{}", id("-u"), id("-g"))])
            .args([&self.image, &limit.to_string()])
            .arg(&result)
            .args(tool);
        let out = cmd.stdin(Stdio::null()).output().unwrap();
        let read = |name: &str| fs::read_to_string(result.join(name)).unwrap_or_default();
        assert!(read("started").starts_with("at_ms="), "{out:?}");
        Launched {
            exit: out.status.code(),
            stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
            stderr: read("stderr"),
            finished: read("finished")
                .lines()
                .map(|l| l.split_once('=').unwrap())
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }
}
