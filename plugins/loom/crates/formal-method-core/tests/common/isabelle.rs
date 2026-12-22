//! Isabelle の検査の補助: 結果ファイルを書く偽の isabelle と、PATH の実物の isabelle。
use std::fs;
use std::path::{Path, PathBuf};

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
