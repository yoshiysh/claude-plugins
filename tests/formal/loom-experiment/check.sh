#!/bin/sh
# 実験で決まる問いの流れの形式モデル（LoomExperiment.tla）を TLC で検査する（plugins/loom/skills/verify/references/design.md「実験（#330）」）。
# 合否は次の 3 つだけで決まる。
#   normal    正しいモデルが、全ての不変条件と行き止まりの無さを満たす。
#   witness   正しいモデルで、証人（W_*）がそれぞれ破れる（その状態に届く道がある）。
#   mutant    規則を 1 つ外した変異（Mut）が、それぞれ対応する不変条件 1 つで落ちる。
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
cp "$here/LoomExperiment.tla" "$here/MC.tla" "$work/"
fails=0

run() {
  name=$1; mut=$2; shift 2
  {
    printf 'CONSTANTS\n  Mut = "%s"\nSPECIFICATION Spec\nINVARIANTS' "$mut"
    for i in "$@"; do printf ' %s' "$i"; done
    printf '\n'
  } > "$work/$name.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$work/meta-$name" -config "$name.cfg" MC.tla) > "$work/$name.log" 2>&1
}
ok() { echo "ok   $1"; }
ng() { echo "FAIL $1" >&2; tail -20 "$work/$2.log" >&2; fails=$((fails + 1)); }

ALL="TypeOK OnlyExperimentLabel HasEvidence OnlyDecided AnswerFromThisCycle InLog InReport ReportMatches NoEarlyRecall GoalFirst VerifyHaltFirst StaleClosed CorrectedStays DoneAllAnswered"
run normal none $ALL
if grep -q 'No error has been found' "$work/normal.log"; then ok "normal"; else ng "normal" normal; fi

for w in W_ExpDone W_UndecidedAsked W_ValueAsked W_GoalFirst W_Corrected W_BadRejected W_VerifyHalted W_ReaskedAfterFix W_StaleResultSkipped; do
  run "witness-$w" none "$w"
  if grep -q "Invariant $w is violated" "$work/witness-$w.log"; then ok "witness $w"; else ng "witness ${w}（届かない）" "witness-$w"; fi
done

for pair in nolabelcheck:OnlyExperimentLabel noevidence:HasEvidence undecidedasdecided:OnlyDecided nolog:InLog noreport:InReport stalereport:ReportMatches earlyrecall:NoEarlyRecall goaltoexp:GoalFirst calldespitehalt:VerifyHaltFirst staleopen:StaleClosed reask:CorrectedStays badasdecided:OnlyDecided staleapply:AnswerFromThisCycle donewithopen:DoneAllAnswered; do
  mut=${pair%%:*}; inv=${pair#*:}
  run "mutant-$mut" "$mut" "$inv"
  if grep -q "Invariant $inv is violated" "$work/mutant-$mut.log"; then ok "mutant $mut killed by $inv"; else ng "mutant ${mut}（${inv} で落ちない）" "mutant-$mut"; fi
done

# 活性（Live: 公平な動作のもとで、どの道も最後は complete に届く）。行き止まりの検査は切り、届かない道を時相の違反として見る。
runlive() {
  name=$1; mut=$2
  {
    printf 'CONSTANTS\n  Mut = "%s"\nSPECIFICATION FairSpec\nPROPERTY Live\n' "$mut"
  } > "$work/$name.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -deadlock -workers auto -metadir "$work/meta-$name" -config "$name.cfg" MC.tla) > "$work/$name.log" 2>&1
}
runlive live-normal none
if grep -q 'No error has been found' "$work/live-normal.log"; then ok "liveness Live"; else ng "liveness Live" live-normal; fi
runlive live-nosettle nosettle
if grep -q 'Temporal properties were violated' "$work/live-nosettle.log"; then ok "mutant nosettle killed by Live"; else ng "mutant nosettle（Live で落ちない）" live-nosettle; fi
# 旧版の欠陥: 前の周の結果が契約に残るのを「台帳に無い id」として全体を拒むと、loom が呼び直し続けて進まない（循環。行き止まりでなく、状態が戻る）。
runlive live-stalereject stalereject
if grep -q 'Temporal properties were violated' "$work/live-stalereject.log"; then ok "mutant stalereject killed by Live（前の周の結果で呼び直しが循環する）"; else ng "mutant stalereject（Live で落ちない）" live-stalereject; fi

[ "$fails" -eq 0 ] || { echo "check.sh: $fails 件が合わない" >&2; exit 1; }
echo "check.sh: all passed"
