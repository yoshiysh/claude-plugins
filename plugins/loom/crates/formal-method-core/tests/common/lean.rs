//! Lean の検査の補助: 計画とモデルの契約、記録した実物の JSON を返す偽の lean、呼ばれたら跡を残す elan の shim、
//! elan に入っている実物の toolchain。shim は版の表示だけでもダウンロードしうるので、どのテストでも呼ばせない。
use super::isabelle::script;
use super::{MANIFEST_DIR, assert_conforms, run_env};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 偽の toolchain の版。
pub const VERSION: &str = "4.36.0";
pub const OLDER: &str = "4.35.0";
/// `@1@`〜`@4@` は足した 4 行、`@5@` はファイルの最終行の次、数字は本文の行。
const TAIL: usize = 4;

pub fn pin(version: &str) -> String {
    format!("leanprover/lean4:v{version}\n")
}

/// 足す 4 行（設計の 3）。
pub fn tail(theorem: &str) -> String {
    format!(
        "section\n\
         theorem _root_.Loom_Check_Target : type_of% @_root_.{theorem} := @_root_.{theorem}\n\
         #check @_root_.{theorem}\n\
         set_option pp.fullNames true in #print axioms _root_.Loom_Check_Target\n"
    )
}

pub fn fixture(name: &str) -> String {
    let path = Path::new(MANIFEST_DIR)
        .join("tests/fixtures/lean")
        .join(name);
    fs::read_to_string(path).unwrap()
}

/// `lean --json` の 1 行（v4.36.0 の実物の形）。
pub fn message(line: &str, severity: &str, kind: &str, data: &str) -> String {
    format!(
        r#"{{"caption":"","data":{},"endPos":{{"column":6,"line":{line}}},"fileName":"@FILE@","isSilent":false,"keepFullRange":false,"kind":{},"pos":{{"column":0,"line":{line}}},"severity":{}}}"#,
        json!(data),
        json!(kind),
        json!(severity)
    )
}

pub fn info(line: &str, data: &str) -> String {
    message(line, "information", "[anonymous]", data)
}

pub fn error(line: &str, data: &str) -> String {
    message(line, "error", "[anonymous]", data)
}

pub const NO_AXIOMS: &str = "'Loom_Check_Target' does not depend on any axioms";

/// `#print axioms` の文。
pub fn axioms(names: &str) -> String {
    format!("'Loom_Check_Target' depends on axioms: [{names}]")
}

/// 偽の lean が 1 つの検査に返すもの。`then` は出力の後に実行する shell。
#[derive(Clone)]
pub struct Reply {
    pub out: Vec<String>,
    pub err: String,
    pub then: String,
}

impl Reply {
    pub fn new(out: Vec<String>, code: i32) -> Self {
        Self {
            out,
            err: String::new(),
            then: format!("exit {code}"),
        }
    }

    /// 足した 3・4 行目の information だけを返して正常に終わる。
    pub fn checked(statement: &str, receipt: &str) -> Self {
        Self::new(vec![info("@3@", statement), info("@4@", receipt)], 0)
    }
}

/// 1 つの性質と、その検査（id は `prop-<id>`）。
#[derive(Clone)]
pub struct Example {
    pub id: String,
    pub source: String,
    pub theorem: String,
    pub toolchain: String,
    pub limit: u64,
    pub reply: Reply,
}

impl Example {
    pub fn new(id: &str, source: &str, theorem: &str) -> Self {
        Self {
            id: id.into(),
            source: source.into(),
            theorem: theorem.into(),
            toolchain: pin(VERSION),
            limit: 60,
            reply: Reply::checked(&format!("{theorem} : 1 = 1"), NO_AXIOMS),
        }
    }

    /// 公理を使わずに証明できる最小の例。
    pub fn proved(id: &str) -> Self {
        Self::new(id, "theorem goal : 1 = 1 := rfl\n", "goal")
    }

    pub fn dir(&self) -> String {
        format!("out/models/m1/{}", self.id)
    }

    pub fn query_ref(&self) -> String {
        format!("{}/Goal.lean", self.dir())
    }

    pub fn toolchain_ref(&self) -> String {
        format!("{}/lean-toolchain", self.dir())
    }

    pub fn check_id(&self) -> String {
        format!("prop-{}", self.id)
    }

    pub fn property(&self) -> Value {
        json!({ "id": self.id, "inventory_property_ids": [format!("inv-{}", self.id)],
                "query_ref": self.query_ref(), "lean_theorem": self.theorem })
    }

    /// 計画の検査。`plan-skeleton` が作るものと同じ形。
    pub fn check(&self) -> Value {
        json!({ "id": self.check_id(), "kind": "property", "target_id": self.id, "model_id": "m1",
                "inventory_property_ids": [format!("inv-{}", self.id)], "adapter": "lean",
                "input_refs": [self.query_ref(), self.toolchain_ref()], "expected": "unsat",
                "assumptions": [], "scope": "全ての場合", "tool_time_limit_seconds": self.limit,
                "depends_on": [] })
    }
}

pub fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("fm-lean-{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap()
}

/// 呼ばれたら `trap` に跡を残して失敗する実行体。
pub fn install_trap(exe: &Path, trap: &Path) {
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    script(
        exe,
        &format!("echo \"$0 $*\" >> '{}'\nexit 1", trap.display()),
    );
}

/// elan の shim。隣の `elan` が見分けになる。
pub fn install_shim(bin: &Path, trap: &Path) {
    for name in ["elan", "lean", "lake"] {
        install_trap(&bin.join(name), trap);
    }
}

/// elan が toolchain を置く場所の lean。
pub fn toolchain_exe(elan_home: &Path, version: &str) -> PathBuf {
    elan_home.join(format!(
        "toolchains/leanprover--lean4---v{version}/bin/lean"
    ))
}

/// 版だけに答える lean。
pub fn install_version_only(exe: &Path, version: &str) {
    fs::create_dir_all(exe.parent().unwrap()).unwrap();
    script(
        exe,
        &format!("[ \"$*\" = --version ] || exit 9\n{}", say_version(version)),
    );
}

fn say_version(version: &str) -> String {
    format!(
        "echo 'Lean (version {version}, arm64-apple-darwin24.6.0, commit 611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9, Release)'"
    )
}

/// 検証器を探す環境。`path` に無いものは見つからない。
pub struct Machine {
    pub path: Vec<PathBuf>,
    pub home: PathBuf,
    pub elan_home: Option<PathBuf>,
}

/// 1 つのモデル m1 と計画を持つ state_dir。偽の lean の返答と跡も同じ場所に置く。
pub struct Stage {
    pub dir: PathBuf,
    pub examples: Vec<Example>,
}

impl Stage {
    pub fn new(label: &str, examples: Vec<Example>) -> Self {
        let stage = Self {
            dir: temp_dir(label),
            examples,
        };
        stage.write();
        stage
    }

    /// 入力・契約・偽の lean の返答を、今の `examples` から書き直す。
    pub fn write(&self) {
        self.write_inputs();
        let checks: Vec<Value> = self.examples.iter().map(Example::check).collect();
        self.write_plan(json!([]), json!(checks));
    }

    pub fn model(&self) -> Value {
        let properties: Vec<Value> = self.examples.iter().map(Example::property).collect();
        json!({ "model_id": "m1", "formalism": "lean4", "states": [], "events": [],
                "transitions": [], "queries": [], "properties": properties })
    }

    /// `check-model`・`check-plan` に渡す本文。
    pub fn texts(&self) -> Value {
        self.examples
            .iter()
            .flat_map(|e| {
                [
                    (e.query_ref(), json!(e.source)),
                    (e.toolchain_ref(), json!(e.toolchain)),
                ]
            })
            .collect::<serde_json::Map<_, _>>()
            .into()
    }

    pub fn write_inputs(&self) {
        for e in &self.examples {
            fs::create_dir_all(self.dir.join(e.dir())).unwrap();
            fs::write(self.dir.join(e.query_ref()), &e.source).unwrap();
            fs::write(self.dir.join(e.toolchain_ref()), &e.toolchain).unwrap();
            let r = self.dir.join("fake").join(e.check_id());
            fs::create_dir_all(&r).unwrap();
            fs::write(r.join("body"), &e.source).unwrap();
            fs::write(r.join("tail"), tail(&e.theorem)).unwrap();
            let out: String = e.reply.out.iter().map(|l| format!("{l}\n")).collect();
            fs::write(r.join("out"), out).unwrap();
            fs::write(r.join("err"), &e.reply.err).unwrap();
            fs::write(r.join("then"), &e.reply.then).unwrap();
        }
        self.write_contract("out/models/m1.json", "model", self.model());
    }

    pub fn write_plan(&self, selection: Value, checks: Value) {
        let payload =
            json!({ "selection": selection, "checks": checks, "sanity": [], "mutations": [] });
        self.write_contract("out/plan.json", "plan", payload);
    }

    fn write_contract(&self, rel: &str, kind: &str, payload: Value) {
        let doc = json!({
            "meta": { "schema_version": "1", "contract_kind": kind, "run_id": "run-384",
                      "input_digests": [], "created_at": "2026-12-24T00:00:00Z" },
            "payload": payload });
        fs::create_dir_all(self.dir.join("out/models")).unwrap();
        fs::write(self.dir.join(rel), serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
    }

    fn trap(&self) -> PathBuf {
        self.dir.join("trap")
    }

    /// 偽の lean。渡されたファイル（置き場所・元の本文・足した 4 行）を確かめてから、検査ごとの返答を出す。
    /// 食い違いは `bad` に残し、返答の失敗とは別に `run` が見つける。
    pub fn install_lean(&self, exe: &Path, version: &str) {
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        let dir = self.dir.display();
        let subst: String = (1..=TAIL + 1)
            .map(|i| format!(" -e \"s|@{i}@|$((n - {TAIL} + {i}))|g\""))
            .collect();
        script(
            exe,
            &format!(
                r#"PATH=/usr/bin:/bin
[ "$*" = --version ] && {{ echo {version} >> '{dir}/versions'; {say}; exit 0; }}
bad() {{ echo "$1" >> '{dir}/bad'; exit 9; }}
[ $# = 2 ] && [ "$1" = --json ] || bad "引数: $*"
file=$2
case $file in '{dir}'/work/lean/*/*) ;; *) bad "置き場所: $file" ;; esac
leaked=$(env | grep -E '^(HOME|ELAN_HOME|LEAN_[A-Z]*)=') && bad "環境変数を渡した: $leaked"
work=$(dirname "$file")
[ "$(ls -A "$work" | wc -l)" -eq 1 ] || bad "1 ファイルでない: $(ls -A "$work")"
id=$(basename "$work")
r='{dir}'/fake/${{id%-*}}
[ -d "$r" ] || bad "検査 id: $id"
n=$(awk 'END {{ print NR }}' "$file")
[ "$(tail -n {TAIL} "$file")" = "$(cat "$r/tail")" ] || bad "足した行: $(tail -n {TAIL} "$file")"
[ "$(head -n $((n - {TAIL})) "$file")" = "$(cat "$r/body")" ] || bad "本文: $id"
echo {version} >> "$r/runs"
sed{subst} -e "s|@FILE@|$file|g" "$r/out"
cat "$r/err" >&2
. "$r/then""#,
                say = say_version(version),
            ),
        );
    }

    /// shim でない lean が PATH にある環境。
    pub fn direct(&self, version: &str) -> Machine {
        let bin = self.dir.join("bin");
        self.install_lean(&bin.join("lean"), version);
        Machine {
            path: vec![bin],
            ..self.nothing()
        }
    }

    /// PATH に elan の shim があり、`versions` の toolchain が入っている環境。
    pub fn shim(&self, versions: &[&str]) -> Machine {
        let elan_home = self.dir.join("elan");
        install_shim(&elan_home.join("bin"), &self.trap());
        fs::create_dir_all(elan_home.join("toolchains")).unwrap();
        for v in versions {
            self.install_lean(&toolchain_exe(&elan_home, v), v);
        }
        Machine {
            path: vec![elan_home.join("bin")],
            elan_home: Some(elan_home),
            ..self.nothing()
        }
    }

    /// 実物の toolchain だけが入った環境。PATH の shim は偽物で、呼ばれたら落ちる。
    pub fn real(&self, elan_home: &Path) -> Machine {
        Machine {
            elan_home: Some(elan_home.to_path_buf()),
            ..self.shim(&[])
        }
    }

    /// lean の無い環境。
    pub fn nothing(&self) -> Machine {
        let home = self.dir.join("home");
        fs::create_dir_all(&home).unwrap();
        Machine {
            path: vec![],
            home,
            elan_home: None,
        }
    }

    pub fn call(&self, sub: &str, input: &Value, machine: &Machine) -> Value {
        // 別の検証器へ流れないことを、呼ばれたら跡を残す z3 で確かめる
        let traps = self.dir.join("traps");
        install_trap(&traps.join("z3"), &self.trap());
        let path: Vec<String> = std::iter::once(&traps)
            .chain(&machine.path)
            .map(|p| p.display().to_string())
            .chain(["/usr/bin".into(), "/bin".into()])
            .collect();
        let elan_home = machine.elan_home.as_ref();
        let env = [
            ("PATH", path.join(":")),
            ("HOME", machine.home.display().to_string()),
            (
                "ELAN_HOME",
                elan_home.map_or_else(String::new, |p| p.display().to_string()),
            ),
            ("LEAN_LEAK", "1".into()),
            ("LEAN_PATH", "/nonexistent".into()),
        ];
        let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
        let o = run_env(&[sub], &input.to_string(), &env);
        for (name, what) in [
            ("trap", "elan の shim か z3 を起こした"),
            ("bad", "lean への渡し方が設計と違う"),
        ] {
            let trace = fs::read_to_string(self.dir.join(name)).unwrap_or_default();
            assert!(trace.is_empty(), "{what}: {trace}");
        }
        assert_eq!(o.code, Some(0), "stderr={}", o.stderr);
        serde_json::from_str(o.stdout.trim_end()).unwrap()
    }

    pub fn run(&self, machine: &Machine) -> Value {
        let input = json!({ "state_dir": self.dir, "now": "2026-12-24T00:00:01Z" });
        let out = self.call("run-checks", &input, machine);
        assert_conforms(&out, "RunChecksOutput");
        let left = fs::read_dir(self.dir.join("work/lean")).map_or(0, |d| d.count());
        assert_eq!(left, 0, "作業ディレクトリが残った");
        out
    }

    pub fn has_record(&self, id: &str) -> bool {
        self.dir.join(format!("out/checks/prop-{id}.json")).exists()
    }

    /// 検査の記録（契約の全体）。
    pub fn record(&self, id: &str) -> Value {
        let path = self.dir.join(format!("out/checks/prop-{id}.json"));
        let bytes = fs::read(&path).unwrap_or_else(|e| panic!("{id} の記録が無い: {e}"));
        let rec: Value = serde_json::from_slice(&bytes).unwrap();
        assert_conforms(&rec, "ContractChecks");
        assert!(rec["payload"]["counterexample"].is_null(), "{id}: 反例");
        rec
    }

    /// 判定と `proof.result`（無ければ `-`）。
    pub fn outcome(&self, id: &str) -> (String, String) {
        let p = &self.record(id)["payload"];
        (
            p["verdict"].as_str().unwrap().into(),
            p["proof"]["result"].as_str().unwrap_or("-").into(),
        )
    }

    /// その検査を流した lean の版（流した順）。
    pub fn runs(&self, id: &str) -> Vec<String> {
        lines(&self.dir.join(format!("fake/prop-{id}/runs")))
    }

    /// `--version` に答えた lean の版（答えた順）。
    pub fn version_calls(&self) -> Vec<String> {
        lines(&self.dir.join("versions"))
    }
}

fn lines(path: &Path) -> Vec<String> {
    let text = fs::read_to_string(path).unwrap_or_default();
    text.lines().map(String::from).collect()
}

/// `plugins/loom/lean/lean-toolchain` の版と、それが入っている elan の場所。
/// `LOOM_REQUIRE_LEAN=1` なら、無いことを失敗にする。
pub fn real_lean() -> Option<(String, PathBuf)> {
    let file = Path::new(MANIFEST_DIR).join("../../lean/lean-toolchain");
    let text = fs::read_to_string(file).unwrap();
    let version = text.trim().strip_prefix("leanprover/lean4:v").unwrap();
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
    let elan_home = var("ELAN_HOME")
        .map(PathBuf::from)
        .or_else(|| var("HOME").map(|h| Path::new(&h).join(".elan")));
    let found = elan_home.filter(|h| toolchain_exe(h, version).is_file());
    let required = var("LOOM_REQUIRE_LEAN").is_some_and(|v| v == "1");
    assert!(
        found.is_some() || !required,
        "elan に Lean v{version} が入っていない"
    );
    if found.is_none() {
        eprintln!("elan に Lean v{version} が無いので、実物のテストを飛ばす");
    }
    found.map(|h| (version.to_string(), h))
}
