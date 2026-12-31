#!/bin/sh
# 使い方:
#   verify.sh --elaborate <file>               <stem>.proof.lean を <stem>.proof.olean にする
#   verify.sh --check <file> <entry_symbol>    <stem>.proof.olean を検査する
#   verify.sh --version
# <file> は .ts か .mts。<stem> は、lsc と同じく .ts だけを落とした名前（fee.ts → fee、fee.mts → fee.mts）。
# 標準出力は JSON 1 つ。終了コードは、result が ok・checked のとき 0、ほかは 1、使い方の誤りは 2。
#   --elaborate: {"result":"ok|unsupported_syntax|proof_failed","detail":文字列か null}
#   --check:     {"result":"checked|unsupported_syntax|invalid_target|theorem_missing|statement_mismatch|proof_failed|no_evidence",
#                 "detail":文字列か null,"theorem":null か {"name","statement","axioms"}}
# どれにも決められない失敗では、JSON を書かずに 1 で終わる。
set -eu
export LEAN_ABORT_ON_PANIC=1
HERE=$(cd "$(dirname "$0")" && pwd)
LIBRARY=$HERE/library

# 途中の出力は log に集め、結果の JSON と混ぜない。
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
gen=$dir/gen log=$dir/log
mkdir "$gen"

# 受ける範囲の TypeScript なのに、変換器が生成した Lean が通らないときに、detail の先頭に付ける。
GENERATED='受ける範囲の TypeScript だが、生成した Lean が通らない。よくある原因と書き換え方:
- 関数の名前が Lean か Mathlib の名前と重なる（abs・max など）: 関数の名前を変える
- オブジェクトの直値を変数に入れている: 直値を直接 return するか、関数の引数に直接渡す
- 変数の宣言の直後の return が - で始まる（括弧で括っても同じ）: 式を変数に入れてから返す
Lean の説明:
'
hint=

# finish <result> [<detail のファイル>]。hint を detail の先頭に付ける。
finish() {
  node -e '
    const [hint, mode, result, file] = process.argv.slice(1);
    const text = file ? hint + require("fs").readFileSync(file, "utf8").trim() : "";
    const report = { result, detail: text ? text.slice(0, 4000) : null };
    if (mode === "--check") report.theorem = null;
    console.log(JSON.stringify(report));
  ' -- "$hint" "$mode" "$@"
  [ "$1" = ok ] || exit 1
  exit 0
}

# 終了コードと log から、道具が入力を拒んだのか、道具の側が壊れたのかを分ける。
refused_subset() { [ "$1" -eq 3 ]; }
# lsc は、拒否も自分の例外も「ERROR: 」と 1 で終える。分けられるのは、node の異常終了とファイルの読み書きの失敗だけ。
refused_lsc() { [ "$1" -eq 1 ] && ! grep -Eq '^(Node\.js v|ERROR: E[A-Z]+: )' "$log"; }
# lean が本文を拒むときは、必ずその位置を書く。
refused_lean() { [ "$1" -eq 1 ] && grep -Eq '^[^:]+:[0-9]+:[0-9]+: error' "$log"; }

# step <拒まれたときの result> <拒否かを見る関数> <command…>
step() {
  result=$1 refused=$2
  shift 2
  code=0
  "$@" >"$log" 2>&1 || code=$?
  [ "$code" -ne 0 ] || return 0
  if "$refused" "$code"; then finish "$result" "$log"; fi
  cat "$log" >&2
  exit 1
}

# 承認した TypeScript だけから、types と def の olean を作る。gen の中で流し、道具の説明に一時的な path を出さない。
generate() {
  cp "$work/$file" "$gen/"
  cd "$gen"
  echo '{"unread-annotations": "error"}' >lemmascript.json
  step unsupported_syntax refused_subset node "$HERE/subset.mjs" "$file" "$@"
  step unsupported_syntax refused_lsc node "$HERE/tools/dist/lsc.js" gen --backend=lean --config=lemmascript.json "$file"
  hint=$GENERATED
  for part in types def; do
    [ "$part" = types ] && [ ! -e "$stem.types.lean" ] && continue
    step unsupported_syntax refused_lean lean -o "$gen/$stem.$part.olean" "$stem.$part.lean"
  done
  hint=
}

mode=${1:-}
case $mode/$# in
  --version/1)
    echo "lemmascript $(node "$HERE/tools/dist/lsc.js" version)"
    exec lean --version
    ;;
  --elaborate/2 | --check/3) ;;
  *) echo "Usage: verify.sh --elaborate <file> | --check <file> <entry_symbol>" >&2; exit 2 ;;
esac
file=$(basename "$2")
stem=${file%.ts}
work=$(cd "$(dirname "$2")" && pwd)

if [ "$mode" = --elaborate ]; then
  export LEAN_PATH="$gen:$LIBRARY"
  generate
  cp "$work/$stem.proof.lean" .
  step proof_failed refused_lean lean -o "$gen/$stem.proof.olean" "$stem.proof.lean"
  cp "$stem.proof.olean" "$work/"
  finish ok
fi

export LEAN_PATH="$LIBRARY:$gen"
generate "$3"
code=0
lean --run "$HERE/Check.lean" "$(lean --print-libdir):$LEAN_PATH" "$stem" "$3" "$work/$stem.proof.olean" >"$log" || code=$?
# 検査器が最後まで動いたときだけ、その返答を渡す。
[ "$code" -le 1 ] || exit 1
cat "$log"
exit "$code"
