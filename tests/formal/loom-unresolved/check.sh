#!/bin/sh
# 未解決事項の遷移と停滞の形式モデル（LoomUnresolved.tla）を TLC で検査する（docs/design/loom-playbook.md「未解決事項と完了」）。
# 合否は次の 4 つだけで決まる。
#   safety    正しいモデルが、全ての不変条件と遷移の性質を満たし、進行中の行き止まりが無い。
#   live      正しいモデルが、F4・F5 の公平性の下で進行の性質を満たす。
#   witness   正しいモデルで、証人（W_*）がそれぞれ破れる（その状態に届くか、その遷移が起きる道がある）。
#   mutant    規則か公平性を 1 つ外した変異が、それぞれ対応する性質 1 つで落ちる（同じ構成の正しいモデルは通る）。
# 各実行は独立なので並列に流す。同時に流す数は JOBS（既定は CPU の数の半分）。
set -u
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

# 構成: 子 / 手段を 2 つ持つ事項 / 保留になり得る事項 / 版の変更・反例・訂正の上限 / 予算切れの上限
profile() {
  case $1 in
    twomeans) echo '{"C1","C2"}|{"C1"}|{}|1|0' ;;
    resume)   echo '{"C1","C2"}|{}|{}|1|1' ;;
    holds)    echo '{"C1","C2"}|{}|{"C1","I"}|0|1' ;;
    changes)  echo '{"C2"}|{}|{"I"}|2|0' ;;
    kids)     echo '{"C1","C2"}|{}|{}|0|1' ;;
    wait)     echo '{"C1"}|{}|{"C1","I"}|0|0' ;;
    switch)   echo '{"C1"}|{"C1"}|{"C1"}|0|0' ;;
    change)   echo '{"C2"}|{}|{}|1|0' ;;
    *) echo "check.sh: 構成が無い: $1" >&2; exit 1 ;;
  esac
}

# 1 件を流す: <種類> <構成> <変異> <SPECIFICATION> <見る性質>
if [ "${1:-}" = --one ]; then
  kind=$2; prof=$3; mut=$4; spec=$5; prop=$6
  name="$kind-$prof-$mut-$spec-$prop"
  p=$(profile "$prof") || exit 1
  IFS='|' read -r kids two hold chg pause <<P
$p
P
  workers=1
  case $prop in
    SAFETY) workers=2; check='INVARIANTS TypeOK EvidenceOK CondOK RetryOK ParentOK CompleteOK PauseOK
PROPERTIES ReopenOK LocalOK DependOK HistoryOK' ;;
    ReopenOK|LocalOK|DependOK|HistoryOK|W_Refilled|W_KeptSibling|W_Refuted) check="PROPERTIES $prop"; want="Action property $prop is violated" ;;
    Halt|NoStarve) check="PROPERTIES $prop"; want='Temporal properties were violated' ;;
    *) check="INVARIANTS $prop"; want="Invariant $prop is violated" ;;
  esac
  case $kind in safety|live) want='No error has been found' ;; esac
  # KEEP_WORK を再利用したとき、前回の cfg と出力を今回の結果と読まない。
  rm -f "$WORK/$name.cfg" "$WORK/$name.log" || exit 1
  # 並列の TLC が標準モジュールを同じ一時ディレクトリへ展開して競合しないよう、実行ごとに分ける。
  rm -rf "$WORK/tmp-$name" && mkdir "$WORK/tmp-$name" || exit 1
  printf 'CONSTANTS\n  Mut = "%s"\n  Kids = %s\n  TwoMeans = %s\n  HoldItems = %s\n  MaxChg = %s\n  MaxPause = %s\nSPECIFICATION %s\n%s\n' \
    "$mut" "$kids" "$two" "$hold" "$chg" "$pause" "$spec" "$check" > "$WORK/$name.cfg" || exit 1
  (cd "$WORK" && java -Djava.io.tmpdir="$WORK/tmp-$name" -Xmx1g -XX:+UseParallelGC -XX:ParallelGCThreads=2 -cp "$TLA2TOOLS" tlc2.TLC -workers "$workers" -metadir "$WORK/meta-$name" -config "$name.cfg" MC.tla) > "$WORK/$name.log" 2>&1
  if grep -q "$want" "$WORK/$name.log"; then
    states=$(sed -n 's/.* generated, \([0-9]*\) distinct.*/\1/p' "$WORK/$name.log" | tail -1)
    echo "ok   $kind $prof mut=$mut spec=$spec $prop distinct=$states"
  else
    { echo "FAIL $kind $prof mut=$mut spec=$spec ${prop}（期待: ${want}）"; tail -20 "$WORK/$name.log"; } >&2
    exit 1
  fi
  exit 0
fi

root=$(CDPATH= cd -- "$here/../../.." && pwd)
jar=${TLA2TOOLS:?TLA2TOOLS に版を固定した tla2tools.jar の絶対パスを渡す（make setup-formal が tools/formal/ に置く）}
[ -f "$jar" ] || { echo "check.sh: tla2tools.jar が無い: $jar" >&2; exit 1; }
expected_jar=$(sed -n 's/^TLA2TOOLS_SHA256 := //p' "$root/versions.mk")
[ -n "$expected_jar" ] || { echo 'check.sh: versions.mk に TLA2TOOLS_SHA256 が無い' >&2; exit 1; }
actual_jar=$(shasum -a 256 "$jar" | cut -d ' ' -f 1)
[ "$actual_jar" = "$expected_jar" ] || { echo "check.sh: tla2tools.jar の sha256 が versions.mk と違う" >&2; exit 1; }
if [ -n "${KEEP_WORK:-}" ]; then
  mkdir -p "$KEEP_WORK" && WORK=$(CDPATH= cd -- "$KEEP_WORK" && pwd) || exit 1
else
  WORK=$(mktemp -d) || exit 1
  trap 'rm -rf "$WORK"' EXIT INT TERM
fi
export WORK TLA2TOOLS
cp "$here/LoomUnresolved.tla" "$here/MC.tla" "$WORK/" || exit 1
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
JOBS=${JOBS:-$(( cpus > 3 ? cpus / 2 : 1 ))}

# 重いものを先に並べる。
cat > "$WORK/runs" <<'RUNS' || exit 1
safety twomeans none Base SAFETY
safety resume none Base SAFETY
safety holds none Base SAFETY
safety changes none Base SAFETY
live kids none Spec Halt
live change none Spec Halt
live wait none Spec Halt
live switch none Spec Halt
safety kids none Base SAFETY
safety wait none Base SAFETY
safety switch none Base SAFETY
safety change none Base SAFETY
mutant switch retry Spec Halt
mutant switch retry Base RetryOK
mutant switch reuse Spec Halt
mutant kids cycle Spec Halt
mutant kids flip Spec Halt
mutant kids flip Base ReopenOK
mutant kids early Base ParentOK
mutant kids sumonly Base EvidenceOK
mutant kids rundone Base CompleteOK
mutant kids forget Base HistoryOK
mutant change stale Base EvidenceOK
mutant change stalepass Base EvidenceOK
mutant change plain Base CondOK
mutant change wipe Base LocalOK
mutant change keepsplit Base DependOK
mutant change keeprefute Base DependOK
mutant wait pause Base PauseOK
mutant wait none SpecNoF5 NoStarve
mutant kids none SpecNoF4 Halt
witness kids none Base W_CompleteBySplit
witness change none Base W_CompleteUserJudge
witness kids none Base W_Unmet
witness wait none Base W_Needs
witness wait none Base W_Blocked
witness kids none Base W_LimitMidAttempt
witness kids none Base W_Refilled
witness switch none Base W_SecondMeans
witness wait none Base W_Supplied
witness change none Base W_StaleAttempt
witness twomeans none Base W_KeptSibling
witness kids none Base W_ParentCheckFails
witness wait none Base W_Polled
witness change none Base W_Refuted
RUNS
if xargs -P "$JOBS" -L 1 "$here/check.sh" --one < "$WORK/runs"; then
  echo "check.sh: all passed ($(wc -l < "$WORK/runs" | tr -d ' ') runs)"
else
  echo 'check.sh: 合わない実行がある' >&2; exit 1
fi
