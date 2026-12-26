//! 偽のコンテナ実行環境（`fake-runtime.pl`）の置き場と、起動の跡の読み取り。
//! `LOOM_CONTAINER_RUNTIME` で指す。Docker は無くてよい。
use super::executable::write_executable;
use super::{assert_conforms, run_env, temp_path};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};

/// 実行体に渡す環境変数。
pub type Envs = Vec<(&'static str, String)>;

pub fn run_with(args: &[&str], stdin: &str, envs: &Envs) -> super::Output {
    let envs: Vec<(&str, &str)> = envs.iter().map(|(k, v)| (*k, v.as_str())).collect();
    run_env(args, stdin, &envs)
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
        let images = format!("isabelle {} Isabelle2026", fingerprint());
        Self::with_images(dir, kind, tool, &images)
    }

    /// `images` は、ある image の表（1 行に「道具 指紋 版」）。
    pub fn with_images(dir: &Path, kind: &str, tool: &str, images: &str) -> Self {
        let root = dir.join("runtime");
        let _ = fs::remove_dir_all(root.join("conf"));
        for d in ["bin", "conf", "image", "state/containers"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        let exe = root.join("bin").join(kind);
        write_executable(&exe, include_str!("fake-runtime.pl"));
        write_executable(&root.join("image/tool"), &format!("#!/bin/sh\n{tool}\n"));
        let rt = Self { root, exe };
        rt.set("images", images)
    }

    /// 挙動を指定する。鍵は `fake-runtime.pl` の `conf`。
    pub fn set(self, key: &str, value: &str) -> Self {
        fs::write(self.root.join("conf").join(key), value).unwrap();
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
    let out = run_with(&["prepare-image"], &input.to_string(), envs);
    assert_eq!(out.code, Some(0), "{input} が失敗: {}", out.stderr);
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_conforms(&v, "PrepareImageOutput");
    v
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
