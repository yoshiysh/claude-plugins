#!/bin/sh
# Design が I1〜I8 と設計固有の D_ を満たし、各変異がその性質の反例で kill されることを確かめる。
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ -f /opt/loom/entry.sh ] || { cd "$base" && exec ../in-image.sh tlc ./check-design.sh; } # image の外なら入り直す
tmp=$(mktemp -d "${TMPDIR:-/tmp}/prd-spec-design.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail=0

# run NAME MUT KIND(invariants|properties) LIST [MAXRUNS [NOQ=1: Qs を {} にする [RWORK: MaxCheckRework を上書き [SC3=1: settle の周を 3・Holds を {h1} にする]]]]] -> $tmp/NAME.log
run() {
  name=$1 mut=$2 kind=$3 list=$4 maxruns=${5:-} noq=${6:-} rwork=${7:-} sc3=${8:-}
  d=$tmp/$name; mkdir -p "$d/tmp" "$d/states"
  cp "$base/Acceptance.tla" "$base/Env.tla" "$base/Design.tla" "$d/"
  sed "s/Mut = \"none\"/Mut = \"$mut\"/; /^INVARIANTS /d; /^PROPERTIES /d" "$base/Design.cfg" > "$d/c.cfg"
  if [ -n "$maxruns" ]; then sed -i.bak "s/MaxRuns = [0-9]*/MaxRuns = $maxruns/" "$d/c.cfg"; fi
  if [ "$noq" = 1 ]; then sed -i.bak "s/Qs = {q1}/Qs = {}/" "$d/c.cfg"; fi
  if [ -n "$rwork" ]; then sed -i.bak "s/MaxCheckRework = [0-9]*/MaxCheckRework = $rwork/" "$d/c.cfg"; fi
  if [ "$sc3" = 1 ]; then sed -i.bak "s/MaxSettleCycles = [0-9]*/MaxSettleCycles = 3/; s/MaxGates = [0-9]*/MaxGates = 3/; s/Holds = {h1, h2}/Holds = {h1}/" "$d/c.cfg"; fi
  if [ "$kind" = invariants ]; then echo "INVARIANTS $list" >> "$d/c.cfg"; else echo "PROPERTIES $list" >> "$d/c.cfg"; fi
  status=0
  (cd "$d" && /opt/java/bin/java -Djava.io.tmpdir="$d/tmp" -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC -workers 1 \
    -metadir "$d/states" -config c.cfg Design.tla) > "$tmp/$name.log" 2>&1 || status=$?
}

# 起動数の最悪 W（README の Design の「定数と起動数」。導出の call site もそこ）:
#   W = (3+2R) + (6+Sa) + 4*SC + C*(Sa+3)
#   R = MaxCheckRework、Sa = MaxAuditCycles*StagesPerCycle、SC = MaxSettleCycles（settle の周）、C = MaxCycles（loom の周）
# 前提確認の probe は loom の周ごとに高々 1 回、合わせて C 回以下。鍵の hist（出来事ごとに加算）が閾値に届いて起こる（同じ鍵に 2 つの指摘があれば 1 周で届き、単独の鍵でも周をまたいで届く）。
# P はその構成で前提確認が届く回数（0..C）。届かない C-P 回分を C*(Sa+3) から引くので、wmax は C*(Sa+2)+P を返す。
wmax() { echo $(( (3 + 2*$1) + (6 + $2) + 4*$3 + $4*($2 + 2) + $5 )); }

# runcfg NAME MUT INVARIANTS MAXRUNS R Sa SC C SHAPE(small|reach) HALT(none|all) -> $tmp/NAME.log
# 上界の構成を小さく切る。small: Holds 1・問い無し・Codes 1・FImpl {fi}。reach: 同じ鍵に 2 つ（fi・fj）と別の鍵 1 つ（fk）。
# HALT=none は起動数の上限の停止（BudgetLimit）を外す（状態数を抑える）。MaxGates は MaxSettleCycles に等しい。
runcfg() {
  name=$1 mut=$2 inv=$3 maxruns=$4 r=$5 sa=$6 sc=$7 c=$8 shape=$9 halt=${10}
  d=$tmp/$name; mkdir -p "$d/tmp" "$d/states"
  cp "$base/Acceptance.tla" "$base/Env.tla" "$base/Design.tla" "$d/"
  if [ "$shape" = reach ]; then farch='{fi, fj, fk}' fimpl='{}' groups='{{fi, fj}, {fk}}'; else farch='{}' fimpl='{fi}' groups='{{fi}}'; fi
  if [ "$halt" = all ]; then hset='{"triage", "goalrun", "flow0", "settle", "probe", "flow", "recount", "next", "retro"}'; else hset='{}'; fi
  cat > "$d/c.cfg" <<CFG_END
SPECIFICATION Spec
CONSTANTS
  Holds = {h1}
  Qs = {}
  Codes = {c1}
  FramerOnly = {c1}
  Unknown = {}
  FPolicy = {}
  FReq = {}
  FArch = $farch
  FDetail = {}
  FImpl = $fimpl
  KeyGroups = $groups
  MaxGates = $sc
  MaxCycles = $c
  MaxSettleCycles = $sc
  HaltPhases = $hset
  MaxCheckRework = $r
  MaxAuditCycles = $sa
  StagesPerCycle = 1
  MaxRuns = $maxruns
  Mut = "$mut"
INVARIANTS $inv
CFG_END
  status=0
  (cd "$d" && /opt/java/bin/java -Djava.io.tmpdir="$d/tmp" -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC -workers 4 \
    -metadir "$d/states" -config c.cfg Design.tla) > "$tmp/$name.log" 2>&1 || status=$?
}

# tight NAME R Sa SC C SHAPE P [HALT]: W を計算し、上から（W で破れない）と下から（W-1 で破れる）を確かめる。
tight() {
  tn=$1 tr=$2 tsa=$3 tsc=$4 tc=$5 tshape=$6 tp=$7 thalt=${8:-none}
  tw=$(wmax "$tr" "$tsa" "$tsc" "$tc" "$tp")
  runcfg "$tn-above" none "TypeOK RunsBounded" "$tw" "$tr" "$tsa" "$tsc" "$tc" "$tshape" "$thalt"
  if grep -F 'Model checking completed. No error has been found.' "$tmp/$tn-above.log" > /dev/null; then
    echo "PASS $tn: RunsBounded holds at W=$tw (R=$tr Sa=$tsa SC=$tsc C=$tc; $(grep 'distinct states found' "$tmp/$tn-above.log" | tail -1))"
  else echo "FAIL $tn: RunsBounded does not hold at W=$tw"; tail -20 "$tmp/$tn-above.log" || true; fail=1; fi
  runcfg "$tn-below" none RunsBounded "$((tw - 1))" "$tr" "$tsa" "$tsc" "$tc" "$tshape" "$thalt"
  if grep -F "Invariant RunsBounded is violated" "$tmp/$tn-below.log" > /dev/null; then
    echo "PASS $tn: MaxRuns=$((tw - 1)) violates RunsBounded (W=$tw is reached)"
  else echo "FAIL $tn: W=$tw is not reached"; fail=1; fi
}

# 1. Design は全性質を満たす（MaxRuns は Design.cfg の定数から式で計算した W と一致していること）
cv() { sed -n "s/^  $1 = \\([0-9]*\\).*/\\1/p" "$base/Design.cfg"; }
mr=$(cv MaxRuns)
w_cfg=$(wmax "$(cv MaxCheckRework)" "$(( $(cv MaxAuditCycles) * $(cv StagesPerCycle) ))" "$(cv MaxSettleCycles)" "$(cv MaxCycles)" "$(cv MaxCycles)")
if [ "$mr" = "$w_cfg" ]; then echo "PASS Design.cfg MaxRuns=$mr equals W(R,Sa,SC,C)"
else echo "FAIL Design.cfg MaxRuns=$mr differs from W=$w_cfg"; fail=1; fi
if [ "$(cv MaxGates)" = "$(cv MaxSettleCycles)" ]; then echo "PASS MaxGates equals MaxSettleCycles (I4 is derived from the settle cycle cap; no gate guard)"
else echo "FAIL MaxGates differs from MaxSettleCycles"; fail=1; fi
all_inv=$(sed -n 's/^INVARIANTS //p' "$base/Design.cfg")
all_prop=$(sed -n 's/^PROPERTIES //p' "$base/Design.cfg")
d=$tmp/dsg; mkdir -p "$d/tmp" "$d/states"
cp "$base/Acceptance.tla" "$base/Env.tla" "$base/Design.tla" "$base/Design.cfg" "$d/"
status=0
(cd "$d" && /opt/java/bin/java -Djava.io.tmpdir="$d/tmp" -XX:+UseParallelGC -cp /opt/tla/tla2tools.jar tlc2.TLC -workers 4 \
  -metadir "$d/states" -config Design.cfg Design.tla) > "$tmp/dsg.log" 2>&1 || status=$?
if [ "$status" = 0 ] && grep -F 'Model checking completed. No error has been found.' "$tmp/dsg.log" > /dev/null; then
  echo "PASS design: $all_inv $all_prop ($(grep 'distinct states found' "$tmp/dsg.log" | tail -1))"
else
  echo "FAIL design (exit=$status)"; tail -30 "$tmp/dsg.log" || true; fail=1
fi

# 2. 到達性の証拠（非空虚性）: 反例が出る = その状態へ到達できる、を期待する。
#    再開の witness は Mut = track（rs を記録する。挙動は変えない）。前段の検査落ちの witness は MaxCheckRework = 1 で流す。
for w in WDone WNeedsInput WGatesFull WFramerFix WAnsweredDone WUnknown WConvDone WFormConv WReworkDone WUpperToRetro WUpperSave WUpperReworkComplete WGoalStop WHoldStop WConvStop WUndecided WRecountFail WCapStop WSettleCapStop WRepeatRework WPremise WAuditLimit WRulingStop; do
  run "w-$w" none invariants "$w"
  if grep -F "Invariant $w is violated" "$tmp/w-$w.log" > /dev/null; then echo "PASS witness $w reachable"
  else echo "FAIL witness $w unreachable"; fail=1; fi
done
for w in WCheckRework WFrontStop; do
  run "w-$w" none invariants "$w" "" "" 1
  if grep -F "Invariant $w is violated" "$tmp/w-$w.log" > /dev/null; then echo "PASS witness $w reachable (MaxCheckRework=1)"
  else echo "FAIL witness $w unreachable"; fail=1; fi
done
# WRulingResumed は問い無し（Qs = {}）で流す。問いがあると、周を使い切った後に問えず needs_input になる。
for w in WAuditResumed WBudgetResumed WRulingResumed; do
  if [ "$w" = WRulingResumed ]; then noq=1; else noq=; fi
  run "w-$w" track invariants "$w" "" "$noq"
  if grep -F "Invariant $w is violated" "$tmp/w-$w.log" > /dev/null; then echo "PASS witness $w reachable (resume reaches done)"
  else echo "FAIL witness $w unreachable"; fail=1; fi
done

# 2b. W の導出（上界の式）が実際の最大と一致する。式の項ごとに、その項だけが効く構成で上から・下から確かめる。
#     項は互いに別の段階（settle の周は draft の前、loom の周は draft の後、前段は最初）で足し合わさる。
#     R・Sa の項: R=1・Sa=2（SC=0・C=0）。SC の項: SC=2（R=0・Sa=1・C=0）。SC と C の合成（前提確認なし）: SC=1・C=1。
#     前提確認の項: C=2（SC=0）で同じ鍵に 2 つの指摘（約 1,150 万状態、4 workers で数分）。
tight tight-front 1 2 0 0 small 0
tight tight-settle 0 1 2 0 small 0
tight tight-combined 0 1 1 1 small 0
tight tight-premise 0 1 0 2 reach 2
# 再開しても最大は増えない: 起動数の上限の停止（全段）と audit の limit・ni_other の再開を許した構成でも、W で破れない。
runcfg tight-halt none "TypeOK RunsBounded" "$(wmax 0 1 2 0 0)" 0 1 2 0 small all
if grep -F 'Model checking completed. No error has been found.' "$tmp/tight-halt.log" > /dev/null; then echo "PASS resuming from halts does not exceed W ($(grep 'distinct states found' "$tmp/tight-halt.log" | tail -1))"
else echo "FAIL resuming from halts exceeds W"; tail -20 "$tmp/tight-halt.log" || true; fail=1; fi

# 2c. collect_once（同じ指摘を二度集めない旧い理想化）は、同じ原因の鍵で 2 回差し戻す経路を消す。
run gone-collect_once collect_once invariants WRepeatRework
if grep -F "Invariant WRepeatRework is violated" "$tmp/gone-collect_once.log" > /dev/null; then echo "FAIL collect_once still reaches WRepeatRework"; fail=1
elif grep -F 'Model checking completed. No error has been found.' "$tmp/gone-collect_once.log" > /dev/null; then echo "PASS collect_once hides WRepeatRework"
else echo "FAIL collect_once run did not complete"; tail -15 "$tmp/gone-collect_once.log" || true; fail=1; fi

# 2d. 門の無い変異は、上界の構成で RunsBounded を破る（audit_no_cap: audit の周を止めない、premise_repeat: 前提確認を何度も起こす）。
for m in audit_no_cap premise_repeat; do
  runcfg "reach-$m" "$m" RunsBounded "$(wmax 0 1 0 2 2)" 0 1 0 2 reach none
  if grep -F "Invariant RunsBounded is violated" "$tmp/reach-$m.log" > /dev/null; then echo "KILLED $m by RunsBounded (premise config)"
  else echo "SURVIVED $m against RunsBounded (premise config)"; fail=1; fi
done

# 3. 変異: 変異名:その変異が破る性質。cfg はその性質だけを検査する。
for pair in \
  draft_unprobed:I1_HoldsProbedBeforeDraft \
  drop_held:I1b_HeldNotDropped \
  pose_before_probe:I2_QuestionsProbedBeforeAsk \
  recount_noop:I3_FlowVerifiedBeforeDraft \
  flow_keeps_verdict:I3b_RewrittenReprobed \
  resume_free:I4_GatesBounded \
  gate_uncounted:I4_GateCounted \
  no_limit:I5_CyclesBounded \
  spin:I5_Terminates \
  limit_done:I5_DoneMeansAllVerified \
  save_unaudited:I6_SavedIsAudited \
  save_stale:I6_SavedIsAudited \
  framer_other:I7_FramerOnlyByFlow \
  unknown_continue:I7_UnknownCodeStops \
  skip_fix:I7_RaisedResolvedAtDone \
  resume_partial:I8_NoProgressWithoutAnswers \
  hold_without_answer:I8_NoProgressWithoutAnswers \
  premise_early:PremiseOnlyAfterThreshold \
  premise_skip:PremiseBeforeRework \
  recount_undecided_pass:D_UndecidedNotPass \
  runs_double:RunsStep \
  audit_ni_other_continue:AuditStopsRespected \
  halt_skip:AuditStopsRespected \
  retro_skip_probe:RetroProbedBeforeRoute \
  route_unconstrained:RouteLandsInLayer \
  ignore_goal_route:UserRoutesStop \
  ignore_goal_route:D_UpperNotDone \
  hold_fail_continue:D_HoldFailStops \
  conv_fail_continue:D_ConvFailStops \
  undecided_pass:D_UndecidedNotPass \
  no_settle_limit:D_SettleCyclesBounded \
  ask_at_cap:D_SettleCyclesBounded \
  halt_keep:D_HaltOnlyWhenStopped \
  triage_first:D_GoalFirst \
  unverified_silent:D_UnverifiedReported \
  resume_free:StopReturnKeeps \
  ruling_free:StopReturnKeeps \
  resume_reset_audit:StopReturnKeeps \
  resume_reset_cycles:StopReturnKeeps; do
  mut=${pair%%:*} prop=${pair#*:}
  case $prop in
    I4_GateCounted|I5_Terminates|RunsStep|PremiseBeforeRework|StopReturnKeeps) kind=properties; msg='Temporal properties were violated' ;;
    *) kind=invariants; msg="Invariant $prop is violated" ;;
  esac
  # 変換した問いの失敗は、settle の周が 2 回落ちた後（周 3 つ目）にだけ起こる。この変異だけ周を 3 にする。
  sc3=; if [ "$mut" = conv_fail_continue ]; then sc3=1; fi
  run "m-$mut-$prop" "$mut" "$kind" "$prop" "" "" "" "$sc3"
  if grep -F -e "$msg" -e "Action property $prop is violated" "$tmp/m-$mut-$prop.log" > /dev/null; then
    echo "KILLED $mut by $prop"
  else
    echo "SURVIVED $mut against $prop"; tail -15 "$tmp/m-$mut-$prop.log" || true; fail=1
  fi
done
if [ "$fail" = 0 ]; then echo 'ALL OK'; else echo 'FAILED' >&2; exit 1; fi
