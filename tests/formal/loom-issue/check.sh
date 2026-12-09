#!/bin/sh
# スキル issue の形式モデル（LoomIssue.tla）を TLC で検査する（.agents/skills/issue/references/design.md「形式モデル」）。
# 合否は次の 3 つだけで決まる。
#   normal    phase 2 つと 1 つの正しいモデルが、全ての不変条件と行き止まりの無さを満たす。
#   witness   正しいモデルで、証人（W_*）がそれぞれ破れる（complete に届く道がある）。
#   mutant    規則を 1 つ外した変異（Mut）が、それぞれ対応する不変条件 1 つで落ちる。
set -u
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
jar=${TLA2TOOLS:-$HOME/.local/share/tla/tla2tools.jar}
[ -f "$jar" ] || { echo "check.sh: tla2tools.jar が無い: $jar（TLA2TOOLS で指す）" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT INT TERM
cp "$here/LoomIssue.tla" "$here/MC.tla" "$work/"
fails=0

# run <名前> <Order> <Mut> <不変条件…>: cfg を作って TLC を流し、出力を $work/<名前>.log に置く。
run() {
  name=$1; order=$2; mut=$3; shift 3
  {
    printf 'CONSTANTS\n  Order <- %s\n  MaxCrash = 2\n  Mut = "%s"\nSPECIFICATION Spec\nINVARIANTS' "$order" "$mut"
    for i in "$@"; do printf ' %s' "$i"; done
    printf '\n'
  } > "$work/$name.cfg"
  (cd "$work" && java -XX:+UseParallelGC -cp "$jar" tlc2.TLC -workers auto -metadir "$work/meta-$name" -config "$name.cfg" MC.tla) > "$work/$name.log" 2>&1
}
ok() { echo "ok   $1"; }
ng() { echo "FAIL $1" >&2; tail -20 "$work/$2.log" >&2; fails=$((fails + 1)); }

ALL="TypeOK NoDuplicate CompleteLinked NoActWithoutApproval NoTouchClosedOrEdited CompleteHasAll"
for order in Two One; do
  run "normal-$order" "$order" none $ALL
  if grep -q 'No error has been found' "$work/normal-$order.log"; then ok "normal $order"; else ng "normal $order" "normal-$order"; fi
done

for w in W_SyncDone W_DismissDone W_AdoptDone; do
  run "witness-$w" Two none "$w"
  if grep -q "Invariant $w is violated" "$work/witness-$w.log"; then ok "witness $w"; else ng "witness $w（届かない）" "witness-$w"; fi
done

for pair in nosearch:NoDuplicate noapproval:NoActWithoutApproval noremotecheck:NoTouchClosedOrEdited nocompletecheck:CompleteLinked; do
  mut=${pair%%:*}; inv=${pair#*:}
  run "mutant-$mut" Two "$mut" "$inv"
  if grep -q "Invariant $inv is violated" "$work/mutant-$mut.log"; then ok "mutant $mut killed by $inv"; else ng "mutant $mut（$inv で落ちない）" "mutant-$mut"; fi
done

[ "$fails" -eq 0 ] || { echo "check.sh: $fails 件が合わない" >&2; exit 1; }
echo "check.sh: all passed"
