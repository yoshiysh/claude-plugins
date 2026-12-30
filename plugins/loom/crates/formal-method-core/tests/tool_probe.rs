//! #340: `probe-tools`。検証器（z3・TLC・Alloy・clingo・Lean・Isabelle・Verus）の発見。導入はせず、見つからない・使えない理由を閉集合の理由コードで返す。
//! 環境（PATH・HOME・LOOM_CONTAINER_RUNTIME）は黒箱の実行体へ環境変数で渡し、偽の実行環境で全経路を確かめる。
//! どの検証器も image だけを見る。ローカルの実行体は、呼ばれたら跡を残す偽物で、起こさないことを確かめる。
#![cfg(unix)]
mod common;

use common::container::{Runtime, version_of};
use common::executable::write_executable;
use common::lean::{OLDER, VERSION, images, install_local_lean, install_trap, pin};
use common::{assert_conforms, run_env, temp_path};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

fn script(path: &Path, body: &str) {
    write_executable(path, &format!("#!/bin/sh\n{body}\n"));
}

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
            // 開発機の環境変数が結果を変えないよう、明示的に空にする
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

#[test]
fn nothing_installed_is_reported_as_unavailable_with_reasons() {
    // 検証器が 1 つも無い環境: 8 つとも available:false。何も導入せず、理由コードで返す
    let env = Env::empty("none");
    let out = env.probe(&json!({}));
    assert_eq!(out["tools"].as_array().unwrap().len(), 8);
    for id in [
        "z3",
        "tlc",
        "lean",
        "isabelle",
        "alloy",
        "clingo",
        "verus",
        "lemmascript",
    ] {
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

/// ローカルの z3・java・clingo の罠を置いて、`adapter` を探す。
fn probe_with_traps(adapter: &str, named: &str) -> Value {
    let e = Env::empty("trapped");
    let trap = e.home.join("called");
    for name in ["z3", "java", "clingo"] {
        install_trap(&e.bin.join(name), &trap);
    }
    let out = e
        .set("LOOM_CONTAINER_RUNTIME", named)
        .probe(&json!({ "adapters": [adapter] }));
    assert!(!trap.exists(), "{adapter}: ローカルの道具を起こした");
    tool(&out, adapter).clone()
}

/// 実行体は実行環境のもの、版は image の label。TLC と Alloy の版は jar の版で、java の版ではない。
#[test]
fn tools_with_one_version_are_read_from_their_images() {
    assert_eq!(version_of("alloy"), "6.2.0");
    assert_eq!(version_of("clingo"), "5.8.3");
    for adapter in ["z3", "tlc", "alloy", "clingo"] {
        let rt = Runtime::of(&temp_path(adapter), &[(adapter, "exit 1")]);
        let t = probe_with_traps(adapter, rt.exe.to_str().unwrap());
        assert_eq!(t["available"], json!(true), "{t}");
        assert_eq!(t["version"], json!(version_of(adapter)));
        assert_eq!(t["executable"], json!(rt.exe));
        assert_eq!(t["unavailable_reason"], Value::Null);
        assert_eq!(rt.violations(), "", "{adapter}");
        assert!(rt.starts().is_empty(), "版を読むためにコンテナを起動した");
    }
}

#[test]
fn a_tool_that_cannot_run_is_reported_with_the_way_to_fix_it() {
    for adapter in ["z3", "tlc", "alloy", "clingo"] {
        for mode in ["missing", "down"] {
            let rt = Runtime::of(&temp_path(mode), &[(adapter, "exit 1")]).set("image", mode);
            let t = probe_with_traps(adapter, rt.exe.to_str().unwrap());
            assert_eq!(t["available"], json!(false), "{adapter} {mode}");
            assert_eq!(t["version"], Value::Null, "{adapter} {mode}");
            assert_eq!(code(&t), "dependency_missing", "{adapter} {mode}");
            let detail = t["unavailable_reason"]["detail"].as_str().unwrap();
            for want in ["prepare-image", &format!(r#"{{"adapter":"{adapter}"}}"#)] {
                assert!(detail.contains(want), "{adapter} {mode}: {detail}");
            }
        }
        // ローカルに道具があっても、実行環境の代わりにしない
        let t = probe_with_traps(adapter, "");
        assert_eq!(code(&t), "executable_not_found", "{adapter}");
    }
}

#[test]
fn adapters_filter_limits_the_probe() {
    let env = Env::empty("filter");
    let out = env.probe(&json!({ "adapters": ["lean"] }));
    assert_eq!(out["tools"].as_array().unwrap().len(), 1);
    assert_eq!(out["tools"][0]["adapter"], json!("lean"));
}

/// ローカルの lean と elan の罠を置いて lean を探す。`toolchain` は `lean_dir` に置く `lean-toolchain` の本文
/// （`None` なら `lean_dir` を渡さず、空なら file の無い `lean_dir` を渡す）。
fn probe_lean(rt: Option<&Runtime>, toolchain: Option<&str>) -> Value {
    let e = Env::empty("lean");
    let trap = e.home.join("lean-called");
    let (path, home, elan) = install_local_lean(&e.home.join("local"), &trap);
    let mut input = json!({ "adapters": ["lean"] });
    if let Some(text) = toolchain {
        input["lean_dir"] = json!(e.bin);
        if !text.is_empty() {
            fs::write(e.bin.join("lean-toolchain"), text).unwrap();
        }
    }
    let named = rt.map_or_else(String::new, |rt| rt.exe.display().to_string());
    let out = e
        .set("PATH", path.to_str().unwrap())
        .set("HOME", home.to_str().unwrap())
        .set("ELAN_HOME", elan.to_str().unwrap())
        .set("LOOM_CONTAINER_RUNTIME", &named)
        .probe(&input);
    assert!(!trap.exists(), "ローカルの lean を起こした");
    if let Some(rt) = rt {
        assert_eq!(rt.violations(), "");
        assert!(rt.starts().is_empty(), "版を読むためにコンテナを起動した");
    }
    tool(&out, "lean").clone()
}

/// image の label の版を返す。`lean_dir` に版が無ければ、image がある版のうち最新（対応する版は 1 つ）。
#[test]
fn lean_is_read_from_the_image_of_the_pinned_version() {
    let pinned = pin(VERSION);
    for kind in ["docker", "container"] {
        let rt = Runtime::with_images(&temp_path(kind), kind, "exit 1", &images());
        for toolchain in [None, Some(""), Some(pinned.as_str())] {
            let t = probe_lean(Some(&rt), toolchain);
            assert_eq!(t["available"], json!(true), "{kind} {toolchain:?}: {t}");
            assert_eq!(t["version"], json!(VERSION), "{kind} {toolchain:?}");
            assert_eq!(t["executable"], json!(rt.exe), "{kind} {toolchain:?}");
            assert_eq!(t["unavailable_reason"], Value::Null);
        }
    }
}

#[test]
fn a_lean_that_cannot_run_is_reported_with_the_way_to_fix_it() {
    let (pinned, older) = (pin(VERSION), pin(OLDER));
    let install = |mode: &str| {
        Runtime::with_images(&temp_path(mode), "docker", "exit 1", &images()).set("image", mode)
    };
    // 正本に無い版は、ほかの版の image で代えない
    let t = probe_lean(Some(&install("ok")), Some(&older));
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "version_unreadable");
    let detail = t["unavailable_reason"]["detail"].as_str().unwrap();
    for want in [OLDER, VERSION, "lean-toolchain"] {
        assert!(detail.contains(want), "{want}: {detail}");
    }
    for toolchain in [None, Some(pinned.as_str())] {
        for mode in ["missing", "down"] {
            let t = probe_lean(Some(&install(mode)), toolchain);
            assert_eq!(t["available"], json!(false), "{mode} {toolchain:?}");
            assert_eq!(code(&t), "dependency_missing", "{mode} {toolchain:?}");
            let detail = t["unavailable_reason"]["detail"].as_str().unwrap();
            let fix = format!(r#"{{"adapter":"lean","version":"{VERSION}"}}"#);
            assert!(detail.contains(&fix), "{mode} {toolchain:?}: {detail}");
        }
    }
    // ローカルに lean があっても、実行環境の代わりにしない
    for toolchain in [None, Some(pinned.as_str()), Some(older.as_str())] {
        let t = probe_lean(None, toolchain);
        assert_eq!(code(&t), "executable_not_found", "{toolchain:?}");
    }
}

/// `kinds` の実行環境を PATH に置いた環境で isabelle を探す。`named` は `LOOM_CONTAINER_RUNTIME`。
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
        &format!(
            "echo x > '{}'; echo {}",
            trap.display(),
            version_of("isabelle")
        ),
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
        assert_eq!(t["version"], json!(version_of("isabelle")), "{name}");
        assert_eq!(t["executable"], json!(env.bin.join(want)), "{name}");
    }
    // ファイル名が container でなければ Docker の引数の形
    for kind in ["container", "podman"] {
        let env = Env::empty("rt-named");
        let named = Runtime::install(&env.home.join("elsewhere"), kind, "exit 1");
        let t = probe_isabelle(&env, &["docker"], named.exe.to_str().unwrap());
        assert_eq!(t["executable"], json!(named.exe), "{kind}: {t}");
        assert_eq!(t["version"], json!(version_of("isabelle")), "{kind}");
        assert_eq!(named.violations(), "", "{kind}");
    }
}

#[test]
fn a_named_container_runtime_that_is_absent_is_not_replaced_by_another() {
    let env = Env::empty("rt-named-absent");
    let missing = env.home.join("nowhere/docker");
    let t = probe_isabelle(&env, &["docker"], missing.to_str().unwrap());
    assert_eq!(t["available"], json!(false));
    assert_eq!(code(&t), "executable_not_found");
}

/// 作業ツリーの相対パスの実行体を、実行環境として拾わない。
#[test]
fn relative_path_entries_are_ignored() {
    let e = Env::empty("relpath");
    let trap = e.home.join("called");
    install_trap(&e.bin.join("docker"), &trap);
    let cwd = std::env::current_dir().unwrap().canonicalize().unwrap();
    let up = "../".repeat(cwd.components().count() - 1);
    let bin = e.bin.canonicalize().unwrap();
    let relative = format!("{up}{}", bin.strip_prefix("/").unwrap().display());
    assert!(Path::new(&relative).join("docker").is_file(), "{relative}");
    let out = e
        .set("PATH", &relative)
        .probe(&json!({ "adapters": ["z3"] }));
    assert_eq!(code(tool(&out, "z3")), "executable_not_found");
    assert!(!trap.exists());
}
