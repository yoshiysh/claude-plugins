#!/bin/sh
# 全ての検証器の image の入口。使い方: entry.sh <上限秒> <置き場> <道具の引数…>
# 置き場に started・stderr・finished を書き、道具の終了コードで終わる。
set -u

refuse() {
  echo "loom entry: $1" >&2
  exit 64
}

# 下の kill -1 は、PID 1 以外から送ると、コンテナの外なら利用者の全プロセスを止める。
[ "$$" -eq 1 ] || refuse 'コンテナの PID 1 としてだけ動く'
[ "$#" -ge 2 ] || refuse '上限秒と置き場が要る'
limit=$1 out=$2
shift 2
case $limit in '' | 0 | *[!0-9]*) refuse "上限秒が正の整数でない: $limit" ;; esac
[ -n "${LOOM_TOOL:-}" ] || refuse 'LOOM_TOOL が無い'

# 起動からの時間（10 ミリ秒単位の値をミリ秒で）。busybox の date は秒より細かい時刻を返さない。
uptime_ms() {
  read -r up _ </proc/uptime
  # 小数の 08 などが 8 進と読まれないよう、頭に 1 を付けて引く
  echo $((${up%.*} * 1000 + (1${up#*.} - 100) * 10))
}
base_ms=$(($(date +%s) * 1000 - $(uptime_ms)))
now_ms() { echo $((base_ms + $(uptime_ms))); }

# cgroup の <file> の、<key> の行の値（key が空なら 1 行目）。読めなければ unknown。
cgroup() {
  value=unknown
  if [ -r "/sys/fs/cgroup/$1" ]; then
    while read -r key rest; do
      if [ -z "$2" ]; then value=$key; break; fi
      if [ "$key" = "$2" ]; then value=$rest; break; fi
    done <"/sys/fs/cgroup/$1"
  fi
  case $value in '' | *[!0-9]*) value=unknown ;; esac
  echo "$value"
}

# <後> - <前> を <単位> で割る。どちらかが unknown なら unknown。
since() {
  case "$1$2" in *unknown*) echo unknown ;; *) echo $((($1 - $2) / $3)) ;; esac
}

# 外から止められたときは finished を書かない。書くと、道具が自分で終わったと読まれる。
trap 'exit 143' TERM INT HUP

# 非対話の shell は & の標準入力を /dev/null に替えるので、別の番号で渡す。
exec 3<&0 </dev/null
: >"$out/stderr" || refuse "置き場に書けない: $out"
oom_before=$(cgroup memory.events oom_kill)
cpu_before=$(cgroup cpu.stat usage_usec)

{ echo "at_ms=$(now_ms)" >"$out/started.tmp" && mv "$out/started.tmp" "$out/started"; } ||
  refuse "置き場に書けない: $out"
"$LOOM_TOOL" "$@" <&3 3<&- 2>"$out/stderr" &
tool=$!
exec 3<&-

# 上限より 5 秒長く待つ。上限で止めるのは formal-method-core で、入口はその異常終了に備える。
# 道具の子孫は別の session に移ることがあるので、process group ではなく PID 1 以外の全てを止める。
(
  sleep $((limit + 5))
  : >"$out/limit_reached"
  kill -s KILL -- -1
) >/dev/null 2>&1 &
timer=$!

wait "$tool"
code=$?
at=$(now_ms)
kill -s KILL -- -1 2>/dev/null
wait "$timer" 2>/dev/null

# 上限と同時に自分で終わった道具は、時間切れにしない。
timed_out=0
if [ -e "$out/limit_reached" ] && [ "$code" -eq 137 ]; then timed_out=1; fi

cat >"$out/finished.tmp" <<EOF && mv "$out/finished.tmp" "$out/finished"
at_ms=$at
exit_code=$code
oom_kill=$(since "$(cgroup memory.events oom_kill)" "$oom_before" 1)
timed_out=$timed_out
peak_bytes=$(cgroup memory.peak '')
cpu_ms=$(since "$(cgroup cpu.stat usage_usec)" "$cpu_before" 1000)
EOF
exit "$code"
