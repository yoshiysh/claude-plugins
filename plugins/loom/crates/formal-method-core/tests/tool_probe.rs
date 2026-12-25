//! #340: `probe-tools`。検証器（z3・TLC・Lean・Isabelle）の発見。導入はせず、見つからない・使えない理由を閉集合の理由コードで返す。
//! 環境（PATH・HOME・TLA2TOOLS・JAVA・ELAN_HOME・LOOM_CONTAINER_RUNTIME）は黒箱の実行体へ環境変数で渡し、偽の実行体で全経路を確かめる。
//! elan の shim は版の表示だけでもダウンロードしうるので、呼ばれたら跡を残す偽物で、起こさないことを確かめる。
mod common;

#[cfg(unix)]
use common::container::Runtime;
#[cfg(unix)]
use common::executable::write_executable;
#[cfg(unix)]
use common::lean::{install_shim, install_version_only, pin, toolchain_exe};
use common::{assert_conforms, run_env, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(unix)]
fn script(path: &Path, body: &str) {
    write_executable(path, &format!("#!/bin/sh\n{body}\n"));
}

const Z3_OK: &str = "echo 'Z3 version 4.13.3 - 64 bit'";
const JAVA_OK: &str = "echo 'openjdk version \"17.0.9\" 2023-10-17' >&2";
const LEAN_OK: &str = "echo 'Lean (version 4.12.0, arm64-apple-darwin, commit abc, Release)'";

struct Env {
    bin: PathBuf,
    home: PathBuf,
    vars: Vec<(String, String)>,
}

impl Env {
    /// 何も入っていない環境（PATH は空の bin だけ、HOME は空）。
    fn empty(name: &str) -> Self {
        let root = temp_path(name);
        let bin = root.join("bin");
        let home = root.join("home");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&home).unwrap();
        Self {
            bin,
            home,
            vars: vec![],
        }
    }
    fn set(mut self, k: &str, v: &str) -> Self {
        self.vars.push((k.to_string(), v.to_string()));
        self
    }
    fn probe(&self, input: &Value) -> Value {
        let path = self.bin.to_string_lossy().to_string();
        let home = self.home.to_string_lossy().to_string();
        let mut envs: Vec<(&str, &str)> = vec![
            ("PATH", &path),
            ("HOME", &home),
            // 開発機の環境変数が結果を変えないよう、探索に効く変数は明示的に空にする
            ("TLA2TOOLS", ""),
            ("JAVA", ""),
            ("ELAN_HOME", ""),
            ("LOOM_CONTAINER_RUNTIME", ""),
        ];
        for (k, v) in &self.vars {
            envs.retain(|(ek, _)| ek != k);
            envs.push((k, v));
        }
        let out = run_env(&["probe-tools"], &input.to_string(), &envs);
        assert_eq!(out.code, Some(0), "stderr={}", out.stderr);
        let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
        assert_conforms(&v, "ProbeToolsOutput");
        v
    }
}

fn tool<'a>(out: &'a Value, id: &str) -> &'a Value {
    out["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["adapter"] == json!(id))
        .unwrap_or_else(|| panic!("{id} が無い"))
}

fn code(t: &Value) -> &str {
    t["unavailable_reason"]["code"].as_str().unwrap_or("")
}

#[cfg(unix)]
#[test]
fn nothing_installed_is_reported_as_unavailable_with_reasons() {
    // 検証器が 1 つも無い環境: 4 つとも available:false。何も導入せず、理由コードで返す
    let env = Env::empty("none");
    let out = env.probe(&json!({}));
    assert_eq!(out["tools"].as_array().unwrap().len(), 4);
    for id in ["z3", "tlc", "lean", "isabelle"] {
        let t = tool(&out, id);
        assert_eq!(t["available"], json!(false), "{id}");
        assert_eq!(t["version"], Value::Null);
        assert_eq!(code(t), "executable_not_found", "{id}");
        assert!(
            !t["unavailable_reason"]["detail"]
                .as_str()
                .unwrap()
                .is_empty()
        );
    }
}

#[cfg(unix)]
#[test]
fn z3_is_found_on_path_and_broken_z3_is_version_unreadable() {
    let env = Env::empty("z3");
    script(&env.bin.join("z3"), Z3_OK);
    let t = tool(&env.probe(&json!({ "adapters": ["z3"] })), "z3").clone();
    assert_eq!(t["available"], json!(true));
    assert_eq!(t["version"], json!("4.13.3"));
    assert!(t["executable"].as_str().unwrap().ends_with("/bin/z3"));
    assert_eq!(t["unavailable_reason"], Value::Null);

    // 動かない実行体は「ある」とは言わない
    let env = Env::empty("z3-broken");
    script(&env.bin.join("z3"), "exit 1");
    let t = tool(&env.probe(&json!({ "adapters": ["z3"] })), "z3").clone();
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "version_unreadable");
}

#[cfg(unix)]
#[test]
fn adapters_filter_limits_the_probe() {
    let env = Env::empty("filter");
    let out = env.probe(&json!({ "adapters": ["lean"] }));
    assert_eq!(out["tools"].as_array().unwrap().len(), 1);
    assert_eq!(out["tools"][0]["adapter"], json!("lean"));
}

#[cfg(unix)]
#[test]
fn tlc_needs_both_the_jar_and_java() {
    // jar だけ・java だけ・両方・読めない java の 4 経路
    let jar_env = |name: &str| {
        let e = Env::empty(name);
        let jar = e.home.join("tla2tools.jar");
        fs::write(&jar, b"PK").unwrap();
        let j = jar.to_string_lossy().to_string();
        (e.set("TLA2TOOLS", &j), jar)
    };
    // jar だけ（java が無い）
    let (e, _) = jar_env("tlc-nojava");
    let t = tool(&e.probe(&json!({ "adapters": ["tlc"] })), "tlc").clone();
    assert_eq!(code(&t), "dependency_missing");
    assert!(
        t["unavailable_reason"]["detail"]
            .as_str()
            .unwrap()
            .contains("java")
    );
    // java だけ（jar が無い）
    let e = Env::empty("tlc-nojar");
    script(&e.bin.join("java"), JAVA_OK);
    let t = tool(&e.probe(&json!({ "adapters": ["tlc"] })), "tlc").clone();
    assert_eq!(code(&t), "executable_not_found");
    assert!(
        t["unavailable_reason"]["detail"]
            .as_str()
            .unwrap()
            .contains("tla2tools.jar")
    );
    // 両方（TLA2TOOLS で指す）
    let (e, _) = jar_env("tlc-ok");
    script(&e.bin.join("java"), JAVA_OK);
    let t = tool(&e.probe(&json!({ "adapters": ["tlc"] })), "tlc").clone();
    assert_eq!(t["available"], json!(true), "{t}");
    assert!(t["version"].as_str().unwrap().contains("17.0.9"));
    assert!(t["executable"].as_str().unwrap().ends_with("/bin/java"));
    // 読めない java
    let (e, _) = jar_env("tlc-badjava");
    script(&e.bin.join("java"), "exit 3");
    let t = tool(&e.probe(&json!({ "adapters": ["tlc"] })), "tlc").clone();
    assert_eq!(code(&t), "version_unreadable");
}

#[cfg(unix)]
#[test]
fn tlc_jar_is_found_in_the_default_location_under_home() {
    // TLA2TOOLS が無ければ ~/.local/share/tla/tla2tools.jar
    let e = Env::empty("tlc-home");
    let dir = e.home.join(".local/share/tla");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("tla2tools.jar"), b"PK").unwrap();
    script(&e.bin.join("java"), JAVA_OK);
    let t = tool(&e.probe(&json!({ "adapters": ["tlc"] })), "tlc").clone();
    assert_eq!(t["available"], json!(true), "{t}");
    // TLA2TOOLS が指す先が無いときは、既定の場所へ黙って切り替えない
    let e2 = Env::empty("tlc-home2");
    let dir = e2.home.join(".local/share/tla");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("tla2tools.jar"), b"PK").unwrap();
    script(&e2.bin.join("java"), JAVA_OK);
    let missing = e2.home.join("nowhere.jar").to_string_lossy().to_string();
    let t = tool(
        &e2.set("TLA2TOOLS", &missing)
            .probe(&json!({ "adapters": ["tlc"] })),
        "tlc",
    )
    .clone();
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "executable_not_found");
}

#[cfg(unix)]
#[test]
fn lean_is_found_on_path_then_under_elan_home() {
    let e = Env::empty("lean-path");
    script(&e.bin.join("lean"), LEAN_OK);
    let t = tool(&e.probe(&json!({ "adapters": ["lean"] })), "lean").clone();
    assert_eq!(t["available"], json!(true), "{t}");
    assert_eq!(t["version"], json!("4.12.0"));
    // PATH に無く ELAN_HOME/bin にある
    let e = Env::empty("lean-elan");
    let elan = e.home.join("elanhome");
    fs::create_dir_all(elan.join("bin")).unwrap();
    script(&elan.join("bin/lean"), LEAN_OK);
    let ev = elan.to_string_lossy().to_string();
    let t = tool(
        &e.set("ELAN_HOME", &ev)
            .probe(&json!({ "adapters": ["lean"] })),
        "lean",
    )
    .clone();
    assert_eq!(t["available"], json!(true), "{t}");
    // PATH に無く ~/.elan/bin にある
    let e = Env::empty("lean-home");
    fs::create_dir_all(e.home.join(".elan/bin")).unwrap();
    script(&e.home.join(".elan/bin/lean"), LEAN_OK);
    let t = tool(&e.probe(&json!({ "adapters": ["lean"] })), "lean").clone();
    assert_eq!(t["available"], json!(true), "{t}");
}

#[cfg(unix)]
#[test]
fn a_lean_that_cannot_tell_its_version_is_unreadable_with_its_message() {
    // shim でない（隣に elan の無い）lean が失敗する。見つかっても使えない理由を、そのままの 1 行で返す
    let e = Env::empty("lean-broken");
    script(
        &e.bin.join("lean"),
        "echo 'error: broken installation.' >&2; exit 1",
    );
    let t = tool(&e.probe(&json!({ "adapters": ["lean"] })), "lean").clone();
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "version_unreadable");
    assert!(
        t["unavailable_reason"]["detail"]
            .as_str()
            .unwrap()
            .contains("broken installation")
    );
}

/// PATH に elan の shim があり、`versions` の toolchain が入った環境で lean を探す。
#[cfg(unix)]
fn probe_shim(name: &str, versions: &[&str], pinned: Option<&str>) -> (PathBuf, Value) {
    let e = Env::empty(name);
    let (elan, trap) = (e.home.join("elanhome"), e.home.join("shim-called"));
    install_shim(&e.bin, &trap);
    fs::create_dir_all(elan.join("toolchains/leanprover--lean4---stable/bin")).unwrap();
    fs::write(elan.join("toolchains/.DS_Store"), "").unwrap();
    for v in versions {
        install_version_only(&toolchain_exe(&elan, v), v);
    }
    let mut input = json!({ "adapters": ["lean"] });
    if let Some(v) = pinned {
        fs::write(e.home.join("lean-toolchain"), pin(v)).unwrap();
        input["lean_dir"] = json!(e.home);
    }
    let elan_home = elan.to_string_lossy().to_string();
    let t = tool(&e.set("ELAN_HOME", &elan_home).probe(&input), "lean").clone();
    let called = fs::read_to_string(trap).unwrap_or_default();
    assert!(called.is_empty(), "{name}: shim を起こした: {called}");
    (elan, t)
}

#[cfg(unix)]
#[test]
fn an_elan_shim_without_a_pin_gives_the_latest_installed_release() {
    // 版は数として比べ、正式版でない rc は選ばない
    let versions = ["4.9.0", "4.36.0", "4.35.2", "4.37.0-rc1"];
    let (elan, t) = probe_shim("lean-latest", &versions, None);
    assert_eq!(t["available"], json!(true), "{t}");
    assert_eq!(t["version"], json!("4.36.0"));
    assert_eq!(t["executable"], json!(toolchain_exe(&elan, "4.36.0")));

    let installed: [&[&str]; 2] = [&[], &["4.37.0-rc1"]];
    for versions in installed {
        let (_, t) = probe_shim("lean-no-release", versions, None);
        assert_eq!(t["available"], json!(false), "{versions:?}");
        assert_eq!(code(&t), "version_unreadable", "{versions:?}");
    }
}

#[cfg(unix)]
#[test]
fn an_elan_shim_with_a_lean_dir_gives_only_the_pinned_version() {
    let versions = ["4.35.0", "4.36.0", "4.37.0-rc1"];
    for pinned in ["4.35.0", "4.37.0-rc1"] {
        let (elan, t) = probe_shim("lean-pinned", &versions, Some(pinned));
        assert_eq!(t["available"], json!(true), "{t}");
        assert_eq!(t["version"], json!(pinned));
        assert_eq!(t["executable"], json!(toolchain_exe(&elan, pinned)));
    }
    // 入っていない版は、ほかの版で代えず、入れもしない
    let (_, t) = probe_shim("lean-pinned-absent", &versions, Some("4.34.0"));
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "version_unreadable");
    let detail = t["unavailable_reason"]["detail"].as_str().unwrap();
    for want in ["4.34.0", "4.35.0", "4.36.0", "ダウンロード"] {
        assert!(detail.contains(want), "{want}: {detail}");
    }
}

#[cfg(unix)]
#[test]
fn a_lean_that_is_not_a_shim_must_have_the_version_of_the_lean_dir() {
    let e = Env::empty("lean-direct");
    install_version_only(&e.bin.join("lean"), "4.36.0");
    let dir = e.home.join("proj");
    fs::create_dir_all(&dir).unwrap();
    let input = json!({ "adapters": ["lean"], "lean_dir": dir });
    let probe = |want: &str| {
        let t = tool(&e.probe(&input), "lean").clone();
        assert_eq!(code(&t), want, "{t}");
        assert_eq!(t["available"], json!(want.is_empty()), "{t}");
    };
    // lean-toolchain が無ければ、版を問わない
    probe("");
    fs::write(dir.join("lean-toolchain"), pin("4.36.0")).unwrap();
    probe("");
    fs::write(dir.join("lean-toolchain"), pin("4.35.0")).unwrap();
    probe("version_unreadable");
}

/// `kinds` の実行環境を PATH に置いた環境で isabelle を探す。`named` は `LOOM_CONTAINER_RUNTIME`。
#[cfg(unix)]
fn probe_isabelle(env: &Env, kinds: &[&str], named: &str) -> Value {
    let rts: Vec<Runtime> = kinds
        .iter()
        .map(|k| Runtime::install(&env.home.join(k), k, "exit 1"))
        .collect();
    for rt in &rts {
        let link = env.bin.join(rt.exe.file_name().unwrap());
        // 偽物は自分の path から置き場所を知るので、symlink でなく橋渡しを置く
        script(&link, &format!("exec '{}' \"$@\"", rt.exe.display()));
    }
    let trap = env.home.join("isabelle-called");
    script(
        &env.bin.join("isabelle"),
        &format!("echo x > '{}'; echo Isabelle2026", trap.display()),
    );
    let vars = Env {
        bin: env.bin.clone(),
        home: env.home.clone(),
        vars: vec![("LOOM_CONTAINER_RUNTIME".into(), named.into())],
    };
    let t = tool(
        &vars.probe(&json!({ "adapters": ["isabelle"] })),
        "isabelle",
    )
    .clone();
    assert!(!trap.exists(), "ローカルの isabelle を起こした");
    for rt in &rts {
        assert_eq!(rt.violations(), "");
        assert!(rt.starts().is_empty(), "版を読むためにコンテナを起動した");
    }
    t
}

#[cfg(unix)]
#[test]
fn isabelle_is_read_from_the_image_of_the_first_container_runtime() {
    // 環境変数で指したもの、Docker、container の順。版は image の label から読む
    for (name, kinds, want) in [
        ("rt-both", &["docker", "container"][..], "docker"),
        ("rt-apple", &["container"], "container"),
    ] {
        let env = Env::empty(name);
        let t = probe_isabelle(&env, kinds, "");
        assert_eq!(t["available"], json!(true), "{name}: {t}");
        assert_eq!(t["version"], json!("Isabelle2026"), "{name}");
        assert_eq!(t["executable"], json!(env.bin.join(want)), "{name}");
    }
    // ファイル名が container でなければ Docker の引数の形
    for kind in ["container", "podman"] {
        let env = Env::empty("rt-named");
        let named = Runtime::install(&env.home.join("elsewhere"), kind, "exit 1");
        let t = probe_isabelle(&env, &["docker"], named.exe.to_str().unwrap());
        assert_eq!(t["executable"], json!(named.exe), "{kind}: {t}");
        assert_eq!(t["version"], json!("Isabelle2026"), "{kind}");
        assert_eq!(named.violations(), "", "{kind}");
    }
}

#[cfg(unix)]
#[test]
fn a_named_container_runtime_that_is_absent_is_not_replaced_by_another() {
    let env = Env::empty("rt-named-absent");
    let missing = env.home.join("nowhere/docker");
    let t = probe_isabelle(&env, &["docker"], missing.to_str().unwrap());
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "executable_not_found");
}

#[cfg(unix)]
#[test]
fn relative_path_entries_are_ignored() {
    // 作業ツリーの相対パスの実行体を拾わない（z3 の既存の探し方と同じ）
    let e = Env::empty("relpath");
    script(&e.bin.join("z3"), Z3_OK);
    let out = run_env(
        &["probe-tools"],
        "{\"adapters\":[\"z3\"]}",
        &[("PATH", "bin"), ("HOME", e.home.to_str().unwrap())],
    );
    let v: Value = serde_json::from_str(out.stdout.trim_end()).unwrap();
    assert_eq!(tool(&v, "z3")["available"], json!(false));
}
