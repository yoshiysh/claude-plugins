#!/bin/sh
# loom P2 の段の driver の状態遷移の形式モデル（LoomStageDriver.tla）を TLC で検査する（docs/design/loom-p2-stage-driver.md）。
# 合否は次の 3 つだけで決まる。
#   normal    正しいモデルが、どの Scope でも全ての不変条件と行き止まりの無さを満たす。
#   witness   正しいモデルで、証人（W_*）がそれぞれ破れる（その状態に届く道がある）。
#   mutant    規則を 1 つ外した変異（Mut）が、それぞれ対応する不変条件 1 つで落ちる。
# Scope は環境が起こせることの組（README「探索の範囲」）。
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
cp "$here/LoomStageDriver.tla" "$here/MC.tla" "$work/"
fails=0

run() {
  name=$1; mut=$2; scope=$3; shift 3
  {
    printf 'CONSTANTS\n  Mut = "%s"\n  Scope = "%s"\nSPECIFICATION Spec\nINVARIANTS' "$mut" "$scope"
    for i in "$@"; do printf ' %s' "$i"; done
    printf '\n'
  } > "$work/$name.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$work/meta-$name" -config "$name.cfg" MC.tla) > "$work/$name.log" 2>&1
}
ok() { echo "ok   $1"; }
ng() { echo "FAIL $1" >&2; tail -20 "$work/$2.log" >&2; fails=$((fails + 1)); }

ALL="RoundsAtMost2 RoundLimitStops NoGenerateAfterOwnFindings StopsHaveEnd EndStable IdsUnique DoneOnlyRan FailedOnlyCurrent ChildInputMatches RunGoalSame FailedOnlyUndone ReproOnce OneReturnPerKey PassBounded NoUnprovenInRecord UnprovenDisclosed NoStaleConclusion FrameFixed MachineFirst AllMachinesRun"
for scope in flow stops runs recall; do
  run "normal-$scope" none "$scope" $ALL
  if grep -q 'No error has been found' "$work/normal-$scope.log"; then ok "normal $scope"; else ng "normal $scope" "normal-$scope"; fi
done

# 証人: scope:W_*
for pair in \
  flow:W_RoundLimit flow:W_Round2Pass flow:W_GenerateRound2Light flow:W_Complete flow:W_Upstream \
  flow:W_GoalLayer flow:W_Unplaceable flow:W_BadRecord flow:W_Repro flow:W_ReproLeftDisclosed flow:W_MachineEnd \
  stops:W_NeedsInput stops:W_AnsweredComplete stops:W_AfterEnd stops:W_ChildFailed stops:W_ChildLimit \
  stops:W_ChildBlocked stops:W_GoalChanged stops:W_RefChanged \
  stops:W_FailedAfterDone \
  runs:W_StaleStatus runs:W_Run2Call runs:W_InputRejected runs:W_GoalRejected \
  recall:W_Recall recall:W_RecallMid recall:W_FrameChanged recall:W_RecallLimit; do
  scope=${pair%%:*}; w=${pair#*:}
  run "witness-$w" none "$scope" "$w"
  if grep -q "Invariant $w is violated" "$work/witness-$w.log"; then ok "witness $w ($scope)"; else ng "witness ${w}（届かない）" "witness-$w"; fi
done

# 変異: Mut:不変条件:scope
for triple in \
  round3:RoundsAtMost2:flow noroundlimit:RoundLimitStops:flow generateanyway:NoGenerateAfterOwnFindings:flow \
  inputwritesend:StopsHaveEnd:stops returnnoend:StopsHaveEnd:flow stepafterend:EndStable:stops \
  resetids:IdsUnique:runs resetids:DoneOnlyRan:runs staleok:DoneOnlyRan:flow \
  failedanyid:FailedOnlyCurrent:stops failedafterdone:FailedOnlyUndone:stops \
  acceptinput:ChildInputMatches:runs acceptgoal:RunGoalSame:runs \
  reproagain:ReproOnce:flow reprountil:PassBounded:flow recordleftover:NoUnprovenInRecord:flow nodisclose:UnprovenDisclosed:flow \
  lastsigonly:NoStaleConclusion:recall replaceframe:FrameFixed:recall recallsameround:OneReturnPerKey:recall \
  llmafterfail:MachineFirst:flow stopfirstmachine:AllMachinesRun:flow; do
  mut=${triple%%:*}; rest=${triple#*:}; inv=${rest%%:*}; scope=${rest#*:}
  run "mutant-$mut-$inv" "$mut" "$scope" "$inv"
  if grep -q "Invariant $inv is violated" "$work/mutant-$mut-$inv.log"; then ok "mutant $mut killed by $inv ($scope)"; else ng "mutant ${mut}（${inv} で落ちない）" "mutant-$mut-$inv"; fi
done

[ "$fails" -eq 0 ] || { echo "check.sh: $fails 件が合わない" >&2; exit 1; }
echo "check.sh: all passed"
