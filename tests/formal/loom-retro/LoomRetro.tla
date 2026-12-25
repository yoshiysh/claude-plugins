---- MODULE LoomRetro ----
\* loom/retro の「再発を止める提案」と「判断ログを出来事の源にする」流れの形式モデル（#332）。
\* 設計は docs/design/loom.md「retro」と plugins/loom/skills/retro/references/design.md「再発を止める提案（#332）」。
\* 定数 Mut は規則を 1 つ外す変異（none が正しいモデル）。
CONSTANT Mut

Causes == {"c1", "c2"}
Levels == {"structure", "type"}          \* 構造が最上位。それより下は why_not_higher が要る
Evs == {"valid", "invalid"}              \* 落ちたはずの過去の出来事が問いの事実（出来事・判断）の中にあるか
PrevNone == [lvl |-> "none"]
Prevs == {PrevNone} \cup [lvl: Levels, ev: Evs, why: BOOLEAN, dig: BOOLEAN, sig: BOOLEAN]
Props == [acc: BOOLEAN, prev: Prevs]

VARIABLES
  decEv,      \* 司令塔の判断の出来事が台帳にある
  decRow,     \* 判断ログの行がある
  failures,   \* 悪かった出来事の集合（判断は入らない）
  cause,      \* 原因ごとの取り込んだ判定（fin が偽なら未取り込み。真なら Props の 1 つ）
  prevent     \* 原因ごとの再発を止める提案

vars == <<decEv, decRow, failures, cause, prevent>>

Init ==
  /\ decEv = FALSE /\ decRow = FALSE
  /\ failures = {"f1"}
  /\ cause = [c \in Causes |-> [fin |-> FALSE]]
  /\ prevent = [c \in Causes |-> PrevNone]

\* 判断は先に台帳の出来事にし、その後に判断ログの行を書く（decide の順）。
DecideEvent ==
  /\ ~decEv
  /\ decEv' = TRUE
  /\ failures' = IF Mut = "decisionasfailure" THEN failures \cup {"dec"} ELSE failures
  /\ UNCHANGED <<decRow, cause, prevent>>

WriteRow ==
  /\ ~decRow
  /\ decEv \/ Mut = "rowfirst"
  /\ decRow' = TRUE
  /\ UNCHANGED <<decEv, failures, cause, prevent>>

\* 提案の検査。受理する判定の提案だけを照らす（退けた判定の提案は取り込まない）。
Checked(pv) ==
  IF pv.lvl = "none" THEN TRUE
  ELSE (pv.ev = "valid" \/ Mut = "noevidencecheck")
       /\ (pv.lvl = "structure" \/ pv.why \/ Mut = "nowhy")
       /\ (~pv.dig \/ pv.sig \/ Mut = "nosignal")

\* probe の答えを 1 つ取り込む。
Ingest(c, p) ==
  /\ ~cause[c].fin
  /\ (p.acc \/ Mut = "preventunaccepted") => Checked(p.prev)
  /\ cause' = [cause EXCEPT ![c] = [acc |-> p.acc, prev |-> p.prev, fin |-> TRUE]]
  /\ prevent' = [prevent EXCEPT ![c] = IF p.acc \/ Mut = "preventunaccepted" THEN p.prev ELSE PrevNone]
  /\ UNCHANGED <<decEv, decRow, failures>>

Finished == /\ \A c \in Causes : cause[c].fin /\ decRow
Done == Finished /\ UNCHANGED vars

Next == DecideEvent \/ WriteRow \/ (\E c \in Causes, p \in Props : Ingest(c, p)) \/ Done

Spec == Init /\ [][Next]_vars

\* ---------------- 不変条件 ----------------
TypeOK == /\ decEv \in BOOLEAN /\ decRow \in BOOLEAN /\ failures \subseteq {"f1", "dec"}

\* 判断ログの行は、対応する出来事が台帳にあるときだけある（出来事が先）。
RowHasEvent == decRow => decEv

\* 判断は悪かった出来事に数えない（文脈の事実として別に持つ）。
NoDecisionInFailures == "dec" \notin failures

\* 提案は受理した原因にしか付かない。
PreventOnlyAccepted == \A c \in Causes : prevent[c].lvl # "none" => (cause[c].fin /\ cause[c].acc)

\* 提案が落ちたはずの過去の出来事は、問いの事実（出来事・判断）の中にある。
PreventHasEvidence == \A c \in Causes : prevent[c].lvl # "none" => prevent[c].ev = "valid"

\* 構造より下の層を選ぶなら、上で止められない理由がある。
PreventHasWhy == \A c \in Causes : (prevent[c].lvl # "none" /\ prevent[c].lvl # "structure") => prevent[c].why

\* 深掘りが要った原因の提案は、安くて常に出す信号を持つ。
PreventHasSignal == \A c \in Causes : prevent[c].lvl # "none" => (prevent[c].dig => prevent[c].sig)

\* ---------------- 証人（破れる＝その状態に届く道がある） ----------------
W_Prevented == \A c \in Causes : prevent[c].lvl = "none"
W_DeepDig == \A c \in Causes : ~(prevent[c].lvl # "none" /\ prevent[c].dig)
W_LowerLevel == \A c \in Causes : prevent[c].lvl # "type"
W_RowWritten == ~decRow
====
