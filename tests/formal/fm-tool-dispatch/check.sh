#!/bin/sh
# fm-run の検証器の割り当てと未実行の記録の形式モデル（FmToolDispatch.tla）を TLC で検査する（docs/design/verification-split.md「手法の選定と検証器の発見（#340）」）。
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
cp "$here/FmToolDispatch.tla" "$here/MC.tla" "$work/"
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

ALL="TypeOK NoCrossAdapter AllRecorded UnavailIsUnrun UnavailHasReason UnavailStops UnavailNotVerified GarbledNotOk LimitNotOk NoProofNotOk LostNotOk LostNotReused VerdictPolarity CandidateNotCex VacuousNotOk NotOkStops SkipNoVerdict RejectIsUnrun StaleNotVerified SweepFailHalts"
run normal none $ALL
if grep -q 'No error has been found' "$work/normal.log"; then ok "normal"; else ng "normal" normal; fi

for w in W_Unavail W_Ran W_Stop W_Complete W_Verified W_IsabelleProved W_LeanProved W_TlcRan W_Viol W_MutationDetected W_MutationMissed W_CandidateProved W_CandidateFailed W_CandidateVacuous W_LemmaVacuous W_LemmaRefuted W_Garbled W_NoProof W_Lost W_LostRerun W_Reused W_Limit W_Skip W_IsabelleSkip W_Reject W_Halted W_ExcludedDone; do
  run "witness-$w" none "$w"
  if grep -q "Invariant $w is violated" "$work/witness-$w.log"; then ok "witness $w"; else ng "witness ${w}（届かない）" "witness-$w"; fi
done

for pair in fallback:NoCrossAdapter droprecord:AllRecorded asfailure:UnavailIsUnrun noreason:UnavailHasReason nounrunnable:UnavailStops unrunverified:UnavailNotVerified garbledok:GarbledNotOk limitok:LimitNotOk nofailstop:NotOkStops skipok:SkipNoVerdict exitok:NoProofNotOk lostok:LostNotOk reuselost:LostNotReused mutclean:VerdictPolarity flipall:VerdictPolarity candcex:CandidateNotCex vacuousok:VacuousNotOk rejectok:RejectIsUnrun sweeptarget:StaleNotVerified norecordverified:StaleNotVerified trustgiven:StaleNotVerified sweepcontinue:SweepFailHalts; do
  mut=${pair%%:*}; inv=${pair#*:}
  run "mutant-$mut" "$mut" "$inv"
  if grep -q "Invariant $inv is violated" "$work/mutant-$mut.log"; then ok "mutant $mut killed by $inv"; else ng "mutant ${mut}（${inv} で落ちない）" "mutant-$mut"; fi
done

[ "$fails" -eq 0 ] || { echo "check.sh: $fails 件が合わない" >&2; exit 1; }
echo "check.sh: all passed"
