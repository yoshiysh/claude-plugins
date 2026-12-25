//! テストが起動する実行ファイルの書き込み。
use std::path::Path;
use std::process::Command;

/// `path` に本文を書いて実行権限を付ける。
///
/// `fs::write` で書くと、書き込みの fd がこのプロセスに一瞬載る。その間に別のテストのスレッドが fork すると、
/// 子が exec するまで fd の写しが残り、Linux ではこのファイルの起動が ETXTBSY で落ちる。だから子プロセスに書かせる。
pub fn write_executable(path: &Path, body: &str) {
    let status = Command::new("/bin/sh")
        .args(["-c", r#"printf %s "$2" > "$1" && /bin/chmod 755 "$1""#])
        .arg("sh")
        .arg(path)
        .arg(body)
        .status()
        .unwrap();
    assert!(status.success(), "{} を書けない: {status}", path.display());
}
