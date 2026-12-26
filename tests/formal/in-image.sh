#!/bin/sh
# 道具（tlc か z3）の image の中で、コマンドを 1 つ流す。
# 使い方: tests/formal/in-image.sh <道具> [<変数>=<値> …] <コマンド> [<引数> …]
# リポジトリは同じ path に読むだけで見える。リポジトリの外から呼ぶと、今のディレクトリに同じ path で書ける。
# FORMAL_MEMORY: コンテナのメモリの上限（既定 8g。`-Xmx` の無い JVM の heap はこの 1/4）。
set -eu
[ "$#" -ge 2 ] || { echo '使い方: in-image.sh <道具> [<変数>=<値> …] <コマンド> [<引数> …]' >&2; exit 2; }
tool=$1; shift
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
core=${FORMAL_METHOD_CORE_BIN:-$root/plugins/loom/crates/formal-method-core/target/release/formal-method-core}
[ -x "$core" ] || { echo "in-image.sh: $core が無い。make core-bin で作る" >&2; exit 1; }

prepared=$(printf '{"adapter":"%s"}' "$tool" | "$core" prepare-image)
field() { printf '%s\n' "$prepared" | sed -n "s/.*\"$1\": *\"\([^\"]*\)\".*/\1/p"; }
image=$(field image) runtime=$(field runtime)
[ -n "$image" ] && [ -n "$runtime" ] || { echo "in-image.sh: prepare-image の答えを読めない: $prepared" >&2; exit 1; }

name=loom-formal-$tool-$$-$(date +%s)
memory=${FORMAL_MEMORY:-8g}
here=$(pwd -P)
# env を挟むのは、コマンドの前に変数を書けるようにするため
set -- --entrypoint /usr/bin/env "$image" "$@"
case $here/ in "$root"/*) ;; *) set -- --volume "$here:$here" "$@" ;; esac
# コンテナはホスト名を引けず、TLC が起動ごとに約 5 秒待つ
[ "$tool" != tlc ] || set -- --env JAVA_TOOL_OPTIONS=-Djdk.net.hosts.file=/etc/hosts "$@"
case ${runtime##*/} in
  # container の CPU の既定はホストより少ない。Docker は制限しないのが既定で、ホストより多い値を拒む
  container) set -- --progress none --cpus "$(getconf _NPROCESSORS_ONLN)" "$@" ;;
  *) set -- --memory-swap "$memory" --pull never "$@" ;;
esac

client=
# client を終わらせてもコンテナは止まらない。起動の途中では kill が失敗するので、効くか client が終わるまで繰り返す
stop() {
  trap '' HUP INT TERM
  tries=0
  while [ -n "$client" ] && [ "$tries" -lt 100 ]; do
    state=$(ps -o stat= -p "$client" || true)
    "$runtime" kill "$name" > /dev/null 2>&1 && break
    case $state in '' | Z*) break ;; esac
    tries=$((tries + 1)); sleep 0.1
  done
  [ "$tries" -lt 100 ] || { echo "in-image.sh: コンテナ $name を止められない" >&2; kill "$client" 2> /dev/null || true; }
  [ -z "$client" ] || wait "$client" 2> /dev/null || true
  exit "$1"
}
trap 'stop 129' HUP
trap 'stop 130' INT
trap 'stop 143' TERM

# trap を効かせるために背景で流して待つ。背景の標準入力は /dev/null になるので、元のものを明示してつなぐ
exec 3<&0
"$runtime" run --rm -i --name "$name" --network none --memory "$memory" --user "$(id -u):$(id -g)" \
  --volume "$root:$root:ro" --workdir "$here" "$@" <&3 3<&- &
client=$!
status=0
wait "$client" || status=$?
exit "$status"
