//! Isabelle の検査の補助: 計画とモデルの契約、結果ファイルを書く偽の isabelle、PATH の実物の isabelle。
use formal_method_core::storage::sha256_bytes;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// モデルの入力を置く、state_dir からの相対パス。
pub const DIR: &str = "out/models/m1";

/// 計画とモデルの契約を持つ 1 検査の state_dir。
pub struct Case {
    pub session: String,
    pub main: String,
    pub theorem: String,
    pub statement: String,
    pub files: BTreeMap<String, String>,
    pub limit: u64,
}

impl Case {
    pub fn write(&self, dir: &Path) {
        fs::create_dir_all(dir.join(DIR)).unwrap();
        for (name, text) in &self.files {
            fs::write(dir.join(DIR).join(name), text).unwrap();
        }
        let refs: Vec<String> = self.files.keys().map(|n| format!("{DIR}/{n}")).collect();
        let files: Vec<Value> = self
            .files
            .iter()
            .map(|(n, t)| json!({ "ref": format!("{DIR}/{n}"), "digest": sha256_bytes(t.as_bytes()) }))
            .collect();
        let meta = |kind: &str| {
            json!({ "schema_version": "1", "contract_kind": kind, "run_id": "run-432",
                    "input_digests": [], "created_at": "2026-12-22T00:00:00Z" })
        };
        let model = json!({
            "meta": meta("model"),
            "payload": { "model_id": "m1", "formalism": "isabelle-hol", "states": [], "events": [],
                "transitions": [], "queries": [],
                "properties": [{ "id": "mp1", "query_ref": format!("{DIR}/{}.thy", self.main),
                    "isabelle": { "session": self.session, "theorem": self.theorem,
                                  "statement": self.statement, "files": files } }] }
        });
        let plan = json!({
            "meta": meta("plan"),
            "payload": {
                "selection": [{ "property_id": "p1",
                    "candidates": [{ "role": "検証器", "name": "z3" }, { "role": "検証器", "name": "isabelle" }],
                    "chosen": { "tool": "isabelle", "formalism": "isabelle-hol", "guarantee": "無界の証明",
                                "reason_code": "inductive-isabelle", "reason": "帰納的な集合" } }],
                "checks": [{ "id": "c1", "kind": "property", "target_id": "mp1", "model_id": "m1",
                    "adapter": "isabelle", "input_refs": refs, "expected": "unsat",
                    "tool_time_limit_seconds": self.limit, "depends_on": [] }],
                "sanity": [], "mutations": [] }
        });
        for (rel, doc) in [("out/models/m1.json", model), ("out/plan.json", plan)] {
            fs::write(dir.join(rel), serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
        }
    }
}

pub fn script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, format!("#!/bin/sh\n{body}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// 偽の isabelle。`version` に答え、`build` では渡された環境と session を確かめてから `then` を実行する。
/// `$nonce`・`$target`・`$receipt` は生成された検査 theory から読む。`receipt <status>` が結果を書く。
pub fn fake(dir: &Path, then: &str) -> String {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    script(
        &bin.join("isabelle"),
        &format!(
            r#"[ "$1" = version ] && {{ echo Isabelle2026; exit 0; }}
bad() {{ echo "*** fake: $1"; exit 9; }}
[ "$1" = build ] || bad command
echo "$*" | grep -q 'quick_and_dirty=false' || bad options
for a; do session=$a; done
work=$(dirname "$session")
[ "$HOME" = "$work/home" ] && [ "$USER_HOME" = "$HOME" ] || bad home
[ -z "$(ls -A "$HOME")" ] || bad 'home not empty'
[ -z "${{ISABELLE_LEAK:-}}" ] || bad environment
grep -q '= HOL +' "$session/ROOT" || bad ROOT
grep -q Loom_Check_Target "$session/ROOT" || bad checker
thy=$session/Loom_Check_Target.thy
nonce=$(sed -n 's/.*val nonce = "\(.*\)";/\1/p' "$thy")
target=$(sed -n 's/.*val target = "\(.*\)";/\1/p' "$thy")
receipt() {{ printf 'loom-isabelle-receipt 1\nnonce=%s\ntarget=%s\nstatus=%s\ndetail=\n' "$nonce" "$target" "$1" > "$work/receipt.txt"; }}
echo 'Running S ...'
echo x >> '{}'
{then}"#,
            dir.join("builds").display()
        ),
    );
    format!("{}:/usr/bin:/bin", bin.display())
}

pub fn builds(dir: &Path) -> usize {
    fs::read_to_string(dir.join("builds")).map_or(0, |s| s.lines().count())
}

/// PATH の実物の isabelle。`LOOM_REQUIRE_ISABELLE=1` なら、無いことを失敗にする。
pub fn real_isabelle() -> Option<(PathBuf, String)> {
    let path = std::env::var("PATH").unwrap_or_default();
    let exe = path
        .split(':')
        .map(|d| Path::new(d).join("isabelle"))
        .find(|p| p.is_file());
    let required = std::env::var("LOOM_REQUIRE_ISABELLE").is_ok_and(|v| v == "1");
    assert!(exe.is_some() || !required, "PATH に isabelle が無い");
    if exe.is_none() {
        eprintln!("isabelle が無いので、実物のテストを飛ばす");
    }
    exe.map(|e| (e, path))
}
