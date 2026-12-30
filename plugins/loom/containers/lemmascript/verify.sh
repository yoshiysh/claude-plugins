#!/bin/sh
# 使い方:
#   verify.sh --elaborate <file.ts>               <stem>.proof.lean を <stem>.proof.olean にする
#   verify.sh --check <file.ts> <entry_symbol>    <stem>.proof.olean を検査する
#   verify.sh --version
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

# finish <result> [<detail のファイル>]
finish() {
  node -e '
    const [mode, result, file] = process.argv.slice(1);
    const text = file ? require("fs").readFileSync(file, "utf8").trim() : "";
    const report = { result, detail: text ? text.slice(0, 4000) : null };
    if (mode === "--check") report.theorem = null;
    console.log(JSON.stringify(report));
  ' -- "$mode" "$@"
  [ "$1" = ok ] || exit 1
  exit 0
}

# step <失敗のときの result> <command…>。終了コード 1 だけを、道具が拒んだと読む。
step() {
  failed=$1
  shift
  code=0
  "$@" >"$log" 2>&1 || code=$?
  case $code in
    0) ;;
    1) finish "$failed" "$log" ;;
    *) cat "$log" >&2; exit 1 ;;
  esac
}

# 承認した .ts だけから、types と def の olean を作る。gen の中で流し、道具の説明に一時的な path を出さない。
generate() {
  cp "$work/$stem.ts" "$gen/"
  cd "$gen"
  echo '{"unread-annotations": "error"}' >lemmascript.json
  step unsupported_syntax node "$HERE/subset.mjs" "$stem.ts" "$@"
  step unsupported_syntax node "$HERE/tools/dist/lsc.js" gen --backend=lean --config=lemmascript.json "$stem.ts"
  for part in types def; do
    [ "$part" = types ] && [ ! -e "$stem.types.lean" ] && continue
    step unsupported_syntax lean -o "$gen/$stem.$part.olean" "$stem.$part.lean"
  done
}

mode=${1:-}
case $mode/$# in
  --version/1)
    echo "lemmascript $(node "$HERE/tools/dist/lsc.js" version)"
    exec lean --version
    ;;
  --elaborate/2 | --check/3) ;;
  *) echo "Usage: verify.sh --elaborate <file.ts> | --check <file.ts> <entry_symbol>" >&2; exit 2 ;;
esac
stem=$(basename "$2" .ts)
work=$(cd "$(dirname "$2")" && pwd)

if [ "$mode" = --elaborate ]; then
  export LEAN_PATH="$gen:$LIBRARY"
  generate
  cp "$work/$stem.proof.lean" .
  step proof_failed lean -o "$gen/$stem.proof.olean" "$stem.proof.lean"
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
