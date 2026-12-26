//! TLC を流すテストの補助。
use super::container::Runtime;
use std::path::Path;

/// 偽の java の本文の頭。渡された cfg の作業ディレクトリと、その名前（<検査 id>-<pid>）から検査の id を読む。
const HEAD: &str = r#"while [ $# -gt 0 ]; do [ "$1" = -config ] && cfg="$2"; shift; done
work=${cfg%/*}; name=${work##*/}; id=${name%-*}
"#;

/// TLC の image だけがある偽の実行環境。`body` は `$work`・`$id` を使う sh。
pub fn fake_tlc(dir: &Path, body: &str) -> Runtime {
    Runtime::of(dir, &[("tlc", &fake_java(body))])
}

/// 偽の java の本文。
pub fn fake_java(body: &str) -> String {
    format!("{HEAD}{body}")
}
