---- MODULE LoomRetro ----
\* loom/retro の「再発を止める提案」と「判断ログを出来事の源にする」流れの形式モデル（#332）。
\* 設計は docs/design/loom.md「retro」と plugins/loom/skills/retro/references/design.md「再発を止める提案（#332）」。
\* 定数 Mut は規則を 1 つ外す変異（none が正しいモデル）。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Causes == {"c1", "c2"}
Levels == {"structure", "type"}          \* 構造が最上位。それより下は why_not_higher が要る
Evs == {"valid", "invalid"}              \* 落ちたはずの過去の出来事が問いの出来事・判断の中にあるか
Layers == {"impl", "process"}            \* process は「進め方」の層
PrevNone == [lvl |-> "none"]
Prevs == {PrevNone} \cup [lvl: Levels, ev: Evs, why: BOOLEAN, dig: BOOLEAN, sig: BOOLEAN]
Props == [acc: BOOLEAN, layer: Layers, cites: BOOLEAN, prev: Prevs]

VARIABLES
  decEv,      \* 司令塔の判断の出来事が台帳にある
  decRow,     \* 判断ログの行がある
  failures,   \* 悪かった出来事の集合（判断は入らない）
  cause,      \* 原因ごとの取り込んだ判定（fin が偽なら未取り込み。真なら Props の 1 つ）
  routes,     \* 原因ごとの戻し先（none・rework・notes）
  prevent,    \* 原因ごとの再発を止める提案
  rec,        \* 提案に添えた「同じ原因の過去の差し戻し回数」
  hist        \* 差し戻した回数の合計（route_history）

vars == <<decEv, decRow, failures, cause, routes, prevent, rec, hist>>

Init ==
  /\ decEv = FALSE /\ decRow = FALSE
  /\ failures = {"f1"}
  /\ cause = [c \in Causes |-> [fin |-> FALSE]]
  /\ routes = [c \in Causes |-> "none"]
  /\ prevent = [c \in Causes |-> PrevNone]
  /\ rec = [c \in Causes |-> 0]
  /\ hist = 0

\* 判断は先に台帳の出来事にし、その後に判断ログの行を書く（decide の順）。
DecideEvent ==
  /\ ~decEv
  /\ decEv' = TRUE
  /\ failures' = IF Mut = "decisionasfailure" THEN failures \cup {"dec"} ELSE failures
  /\ UNCHANGED <<decRow, cause, routes, prevent, rec, hist>>

WriteRow ==
  /\ ~decRow
  /\ decEv \/ Mut = "rowfirst"
  /\ decRow' = TRUE
  /\ UNCHANGED <<decEv, failures, cause, routes, prevent, rec, hist>>

\* 提案の検査。受理する判定の提案だけを照らす（退けた判定の提案は取り込まない）。
Checked(pv) ==
  IF pv.lvl = "none" THEN TRUE
  ELSE (pv.ev = "valid" \/ Mut = "noevidencecheck")
       /\ (pv.lvl = "structure" \/ pv.why \/ Mut = "nowhy")
       /\ (~pv.dig \/ pv.sig \/ Mut = "nosignal")

Base(p) == IF ~p.acc THEN "none" ELSE IF p.layer = "process" THEN "notes" ELSE "rework"

Target(p) ==
  IF ~p.acc THEN "none"
  ELSE IF Mut = "preventasrework" /\ p.prev.lvl # "none" THEN "rework"
  ELSE IF Mut = "decisiontorework" /\ p.cites THEN "rework"
  ELSE Base(p)

\* probe の答えを 1 つ取り込む。判断を根拠に引くのは、台帳に判断がある（問いに添えた）ときだけ。
Ingest(c, p) ==
  /\ ~cause[c].fin
  /\ p.cites => decEv
  /\ (p.acc \/ Mut = "preventunaccepted") => Checked(p.prev)
  /\ cause' = [cause EXCEPT ![c] = [acc |-> p.acc, layer |-> p.layer, cites |-> p.cites, prev |-> p.prev, fin |-> TRUE]]
  /\ routes' = [routes EXCEPT ![c] = Target(p)]
  /\ prevent' = [prevent EXCEPT ![c] = IF p.acc \/ Mut = "preventunaccepted" THEN p.prev ELSE PrevNone]
  /\ rec' = [rec EXCEPT ![c] = IF Mut = "recafter" /\ Target(p) = "rework" THEN hist + 1 ELSE hist]
  /\ hist' = hist + (IF Target(p) = "rework" \/ (Mut = "notescounts" /\ Target(p) = "notes") THEN 1 ELSE 0)
  /\ UNCHANGED <<decEv, decRow, failures>>

Finished == /\ \A c \in Causes : cause[c].fin /\ decRow
Done == Finished /\ UNCHANGED vars

Next == DecideEvent \/ WriteRow \/ (\E c \in Causes, p \in Props : Ingest(c, p)) \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------- 不変条件 ----------------
TypeOK == /\ decEv \in BOOLEAN /\ decRow \in BOOLEAN /\ hist \in Nat /\ failures \subseteq {"f1", "dec"}

\* 判断ログの行は、対応する出来事が台帳にあるときだけある（出来事が先）。
RowHasEvent == decRow => decEv

\* 判断は悪かった出来事に数えない（文脈の事実として別に持つ）。
NoDecisionInFailures == "dec" \notin failures

\* 提案は受理した原因にしか付かない。
PreventOnlyAccepted == \A c \in Causes : prevent[c].lvl # "none" => (cause[c].fin /\ cause[c].acc)

\* 提案が落ちたはずの過去の出来事は、問いの出来事・判断の中にある。
PreventHasEvidence == \A c \in Causes : prevent[c].lvl # "none" => prevent[c].ev = "valid"

\* 構造より下の層を選ぶなら、上で止められない理由がある。
PreventHasWhy == \A c \in Causes : (prevent[c].lvl # "none" /\ prevent[c].lvl # "structure") => prevent[c].why

\* 深掘りが要った原因の提案は、安くて常に出す信号を持つ。
PreventHasSignal == \A c \in Causes : prevent[c].lvl # "none" => (prevent[c].dig => prevent[c].sig)

\* 提案は戻し先を変えない（戻し先は提案を無視した値）。
PreventKeepsRoute == \A c \in Causes : cause[c].fin => routes[c] = Base(cause[c])

\* 判断が原因で層が進め方なら、差し戻しでなく notes に行く。
DecisionToNotes == \A c \in Causes : (cause[c].fin /\ cause[c].acc /\ cause[c].cites /\ cause[c].layer = "process") => routes[c] = "notes"

\* 差し戻しの回数は差し戻した原因の数に等しい（notes は数えない）。
HistMatches == hist = Cardinality({c \in Causes : routes[c] = "rework"})

\* 提案に添える過去の回数は、その原因自身を数える前の値。
RecBeforeOwn == \A c \in Causes : rec[c] <= hist - (IF routes[c] = "rework" THEN 1 ELSE 0)

\* ---------------- 証人（破れる＝その状態に届く道がある） ----------------
W_Prevented == \A c \in Causes : prevent[c].lvl = "none"
W_DeepDig == \A c \in Causes : ~(prevent[c].lvl # "none" /\ prevent[c].dig)
W_LowerLevel == \A c \in Causes : prevent[c].lvl # "type"
W_DecisionNotes == \A c \in Causes : ~(cause[c].fin /\ cause[c].acc /\ cause[c].cites /\ routes[c] = "notes")
W_Rework == hist = 0
W_RowWritten == ~decRow
W_PreventAfterRework == \A c \in Causes : ~(prevent[c].lvl # "none" /\ rec[c] = 1)
====
