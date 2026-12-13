#!/bin/sh
# prd-spec の監査の台帳・続きの経路・組の裁定の形式モデル（#392 の設計の性質 1〜4）を TLC で検査する。
# 合否は次の 3 つだけで決まる。
#   normal    正しいモデルが、全ての不変条件（と性質 1 の終わること）を満たす。
#   witness   正しいモデルで、証人（W_*）がそれぞれ破れる（その状態に届く道がある）。
#   mutant    規則を 1 つ外した変異（Mut）が、それぞれ対応する不変条件か性質 1 つで落ちる。
set -u
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
root=$(CDPATH= cd -- "$here/../../.." && pwd)
jar=${TLA2TOOLS:?TLA2TOOLS に版を固定した tla2tools.jar の絶対パスを渡す（make setup-formal が tools/formal/ に置く）}
[ -f "$jar" ] || { echo "check.sh: tla2tools.jar が無い: $jar" >&2; exit 1; }
expected_jar=$(sed -n 's/^TLA2TOOLS_SHA256 := //p' "$root/versions.mk")
[ -n "$expected_jar" ] || { echo 'check.sh: versions.mk に TLA2TOOLS_SHA256 が無い' >&2; exit 1; }
actual_jar=$(shasum -a 256 "$jar" | cut -d ' ' -f 1)
[ "$actual_jar" = "$expected_jar" ] || { echo "check.sh: tla2tools.jar の sha256 が versions.mk と違う" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
cp "$here"/*.tla "$work/"
fails=0

# run <名前> <モデル> <Mut> <INVARIANTS> [PROPERTIES]
run() {
  name=$1; model=$2; mut=$3; invs=$4; props=${5:-}
  {
    printf 'CONSTANTS\n  Mut = "%s"\nSPECIFICATION Spec\n' "$mut"
    [ -n "$invs" ] && printf 'INVARIANTS %s\n' "$invs"
    [ -n "$props" ] && printf 'PROPERTIES %s\n' "$props"
  } > "$work/$name.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$work/meta-$name" -config "$name.cfg" "MC_$model.tla") > "$work/$name.log" 2>&1
}
ok() { echo "ok   $1"; }
ng() { echo "FAIL $1" >&2; tail -20 "$work/$2.log" >&2; fails=$((fails + 1)); }
states() { sed -n 's/^\([0-9]*\) states generated, \([0-9]*\) distinct states found.*/\1 generated, \2 distinct/p' "$work/$1.log" | tail -1; }

normal() {
  model=$1; invs=$2; props=${3:-}
  run "normal-$model" "$model" none "$invs" "$props"
  if grep -q 'No error has been found' "$work/normal-$model.log"; then ok "normal ${model}（$(states "normal-$model")）"; else ng "normal $model" "normal-$model"; fi
}
witness() {
  model=$1; shift
  for w in "$@"; do
    run "witness-$model-$w" "$model" none "$w"
    if grep -q "Invariant $w is violated" "$work/witness-$model-$w.log"; then ok "witness $model $w"; else ng "witness $model ${w}（届かない）" "witness-$model-$w"; fi
  done
}
# mutant <モデル> <mut:不変条件> ... 。性質（時相）で落とす変異は <mut:@性質>。
mutant() {
  model=$1; shift
  for pair in "$@"; do
    mut=${pair%%:*}; what=${pair#*:}
    case $what in
      @*) run "mutant-$model-$mut" "$model" "$mut" "" "${what#@}"
          if grep -q 'Temporal properties were violated' "$work/mutant-$model-$mut.log"; then ok "mutant $model $mut killed by ${what#@}"; else ng "mutant $model ${mut}（${what#@} で落ちない）" "mutant-$model-$mut"; fi ;;
      *)  run "mutant-$model-$mut" "$model" "$mut" "$what"
          if grep -q "Invariant $what is violated" "$work/mutant-$model-$mut.log"; then ok "mutant $model $mut killed by $what"; else ng "mutant $model ${mut}（${what} で落ちない）" "mutant-$model-$mut"; fi ;;
    esac
  done
}

# 性質 1: 台帳を埋める輪は有限回で終わる。
normal LedgerFill "TypeOK FilledMeansNoGaps StuckHasGaps ReworkBounded" Terminates
witness LedgerFill W_Filled W_Stuck W_FilledAfterCover
mutant LedgerFill nostop:@Terminates fillearly:FilledMeansNoGaps

# 性質 2: 変わった（項目, 役）と --reread は空き、関係の無い項目は空きでない。
normal LedgerGaps "TypeOK ChangedAreGaps NoSpuriousGaps"
witness LedgerGaps W_HopGap W_GroundGap W_RereadGap
mutant LedgerGaps nohop:ChangedAreGaps noground:ChangedAreGaps noreread:ChangedAreGaps global:NoSpuriousGaps

# 性質 3: 続きの経路は決定の無いままパスを足さず、cont_n ごとに上限が有限。
normal Continue "TypeOK PassBound GateBound GateNamesUnique NoPassWithoutDecision"
witness Continue W_Continued W_Stopped W_AskAfterContinue
mutant Continue emptyadds:NoPassWithoutDecision emptycontinues:PassBound reusegate:GateNamesUnique nocontn:PassBound

# 性質 4: 組の列挙と裁定の輪は閉じる。
normal Pairs "TypeOK Closed Settles NoStall Detects RulingAnswerAddsNoPair"
witness Pairs W_Ruled W_AnswerDecisionPair W_TwoRulings W_Superseded W_LeakDetected W_RulingAnswered
mutant Pairs rulingside:Settles abside:Closed flowonly:Closed equalcheck:NoStall nocheck:Detects aside:RulingAnswerAddsNoPair

[ "$fails" -eq 0 ] || { echo "check.sh: $fails 件が合わない" >&2; exit 1; }
echo "check.sh: all passed"
