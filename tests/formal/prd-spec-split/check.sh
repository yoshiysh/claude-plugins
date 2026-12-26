#!/bin/sh
# Reference が I1〜I8 を満たし、各変異がその不変条件の反例で kill されることを確かめる。
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f /opt/loom/entry.sh ] || { cd "$base" && exec ../in-image.sh tlc ./check.sh; } # image の外なら入り直す
tmp=$(mktemp -d "${TMPDIR:-/tmp}/prd-spec-split.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail=0

# run NAME MUT KIND(invariants|properties) LIST -> $tmp/NAME.log
run() {
  name=$1 mut=$2 kind=$3 list=$4 maxruns=${5:-}
  d=$tmp/$name; mkdir -p "$d/tmp" "$d/states"
  cp "$base/Acceptance.tla" "$base/Env.tla" "$base/Reference.tla" "$d/"
  sed "s/Mut = \"none\"/Mut = \"$mut\"/; /^INVARIANTS /d; /^PROPERTIES /d" "$base/Reference.cfg" > "$d/c.cfg"
  if [ -n "$maxruns" ]; then sed -i.bak "s/MaxRuns = [0-9]*/MaxRuns = $maxruns/" "$d/c.cfg"; fi
  if [ "$kind" = invariants ]; then echo "INVARIANTS $list" >> "$d/c.cfg"; else echo "PROPERTIES $list" >> "$d/c.cfg"; fi
  status=0
  (cd "$d" && /opt/java/bin/java -Djava.io.tmpdir="$d/tmp" -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC -workers 1 \
    -metadir "$d/states" -config c.cfg Reference.tla) > "$tmp/$name.log" 2>&1 || status=$?
}

# 1. Reference は全性質を満たす
all_inv=$(sed -n 's/^INVARIANTS //p' "$base/Reference.cfg")
all_prop=$(sed -n 's/^PROPERTIES //p' "$base/Reference.cfg")
d=$tmp/ref; mkdir -p "$d/tmp" "$d/states"
cp "$base/Acceptance.tla" "$base/Env.tla" "$base/Reference.tla" "$base/Reference.cfg" "$d/"
status=0
(cd "$d" && /opt/java/bin/java -Djava.io.tmpdir="$d/tmp" -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC -workers 2 \
  -metadir "$d/states" -config Reference.cfg Reference.tla) > "$tmp/ref.log" 2>&1 || status=$?
if [ "$status" = 0 ] && grep -F 'Model checking completed. No error has been found.' "$tmp/ref.log" > /dev/null; then
  echo "PASS reference: $all_inv $all_prop ($(grep 'distinct states found' "$tmp/ref.log" | tail -1))"
else
  echo "FAIL reference (exit=$status)"; tail -30 "$tmp/ref.log"; fail=1
fi

# 2. 到達性の証拠（非空虚性）: 反例が出る = その状態へ到達できる、を期待する
# WConvDone（問い -> 保留 -> probe -> done）は必須。Reference から外してはならない。
for w in WDone WNeedsInput WGatesFull WFramerFix WAnsweredDone WUnknown WConvDone WReworkDone WUpperProceed WUpperReworkDone WGoalStop WRunsTight WRepeatRework WPremise WPremiseSecond WAuditLimit; do
  run "w-$w" none invariants "$w"
  if grep -F "Invariant $w is violated" "$tmp/w-$w.log" > /dev/null; then echo "PASS witness $w reachable"
  else echo "FAIL witness $w unreachable"; fail=1; fi
done

# 2b. 上界がきつい（構成的でない）証拠: MaxRuns を 1 小さくすると RunsBounded が破れる。門は無いので、実際の最大の起動数だけが効く。
mr=$(sed -n 's/^  MaxRuns = \([0-9]*\).*/\1/p' "$base/Reference.cfg")
run tight 'none' invariants RunsBounded "$((mr - 1))"
if grep -F "Invariant RunsBounded is violated" "$tmp/tight.log" > /dev/null; then echo "PASS MaxRuns=$mr is tight (MaxRuns-1 violates RunsBounded)"
else echo "FAIL MaxRuns=$mr is not tight"; fail=1; fi

# 2c. 変異が到達性を消す: collect_once（同じ指摘を二度集めない旧い理想化）では、同じ原因の鍵で 2 回差し戻す経路に届かない。
run gone-collect_once collect_once invariants WRepeatRework
if grep -F "Invariant WRepeatRework is violated" "$tmp/gone-collect_once.log" > /dev/null; then echo "FAIL collect_once still reaches WRepeatRework"; fail=1
elif grep -F 'Model checking completed. No error has been found.' "$tmp/gone-collect_once.log" > /dev/null; then echo "PASS collect_once hides WRepeatRework"
else echo "FAIL collect_once run did not complete"; tail -15 "$tmp/gone-collect_once.log" || true; fail=1; fi

# 2d. 変異が到達性を消す: hist_once（鍵ごとに 1 回の retro で +1 だけ。出来事ごとに足さない下近似）では、
# 同じ鍵の 2 つの出来事が 1 回の retro で閾値に届く経路（前提確認が 2 回目の retro で起こる）に届かない。
run gone-hist_once hist_once invariants WPremiseSecond
if grep -F "Invariant WPremiseSecond is violated" "$tmp/gone-hist_once.log" > /dev/null; then echo "FAIL hist_once still reaches WPremiseSecond"; fail=1
elif grep -F 'Model checking completed. No error has been found.' "$tmp/gone-hist_once.log" > /dev/null; then echo "PASS hist_once hides WPremiseSecond"
else echo "FAIL hist_once run did not complete"; tail -15 "$tmp/gone-hist_once.log" || true; fail=1; fi

# 3. 変異: 変異名:その変異が破る性質。cfg はその性質だけを検査する。
for pair in \
  draft_unprobed:I1_HoldsProbedBeforeDraft \
  pose_before_probe:I2_QuestionsProbedBeforeAsk \
  recount_noop:I3_FlowVerifiedBeforeDraft \
  flow_keeps_verdict:I3b_RewrittenReprobed \
  drop_held:I1b_HeldNotDropped \
  gate_unbounded:I4_GatesBounded \
  audit_no_cap:RunsBounded \
  premise_repeat:RunsBounded \
  premise_early:PremiseOnlyAfterThreshold \
  premise_skip:PremiseBeforeRework \
  runs_double:RunsStep \
  audit_ni_other_continue:AuditStopsRespected \
  save_unaudited:AuditStopsRespected \
  retro_skip_probe:RetroProbedBeforeRoute \
  route_unconstrained:RouteLandsInLayer \
  ignore_goal_route:UserRoutesStop \
  hold_without_answer:I8_NoProgressWithoutAnswers \
  gate_uncounted:I4_GateCounted \
  no_limit:I5_CyclesBounded \
  limit_done:I5_DoneMeansAllVerified \
  limit_done:I6_DoneSavedCurrent \
  spin:I5_Terminates \
  save_unaudited:I6_SavedIsAudited \
  save_stale:I6_SavedIsAudited \
  framer_other:I7_FramerOnlyByFlow \
  unknown_continue:I7_UnknownCodeStops \
  skip_fix:I7_RaisedResolvedAtDone \
  resume_partial:I8_NoProgressWithoutAnswers; do
  mut=${pair%%:*} prop=${pair#*:}
  case $prop in
    I4_GateCounted|I5_Terminates|RunsStep|PremiseBeforeRework) kind=properties; msg='Temporal properties were violated' ;;
    *) kind=invariants; msg="Invariant $prop is violated" ;;
  esac
  run "m-$mut-$prop" "$mut" "$kind" "$prop"
  if grep -F -e "$msg" -e "Action property $prop is violated" "$tmp/m-$mut-$prop.log" > /dev/null; then
    echo "KILLED $mut by $prop"
  else
    echo "SURVIVED $mut against $prop"; tail -15 "$tmp/m-$mut-$prop.log"; fail=1
  fi
done
if [ "$fail" = 0 ]; then echo 'ALL OK'; else echo 'FAILED' >&2; exit 1; fi
