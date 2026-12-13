---- MODULE Continue ----
\* 性質 3: blocked からの続きの経路は、新しい決定の無いままパスを足さない。続きの回数（cont_n）ごとにパスとゲートの上限が有限（#392 の設計 C）。
\* 改稿の輪（段 6→7→8）はパスを 1 つずつ足し、聞ける段はゲートを 1 つずつ開く。輪を出た blocked（pass_limit・no_progress）は、
\* 続ける ID があれば続きのゲート g<gates+1> を開いて止まる。回答が全部空なら止まり、決定があれば cont_n を 1 足して段 7 へ戻る。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

MaxPasses == 2      \* MAX_AUDIT_PASSES（実物は 4。探索のために縮める）
MaxGates == 2       \* MAX_GATES（実物は 2 + MAX_AUDIT_PASSES）
MaxCont == 2        \* 依頼者が続けると決める回数の探索の上限（実物に上限は無い。cont_n ごとの有限性を見る）

PassLimit(c) == MaxPasses * (1 + c)
GateLimit(c) == MaxGates + 2 * c

VARIABLES pass, gates, opens, opened, contN, phase, passAtStop
vars == <<pass, gates, opens, opened, contN, phase, passAtStop>>

Init ==
  /\ pass = 1 /\ gates = 0 /\ opens = 0 /\ opened = {}
  /\ contN = 0 /\ phase = "loop" /\ passAtStop = 0

\* 聞ける段（canAsk）が問いのゲートを開く。ゲートの名前は g<gates>。
Ask ==
  /\ phase = "loop" /\ gates < GateLimit(contN)
  /\ gates' = gates + 1 /\ opens' = opens + 1 /\ opened' = opened \cup {gates + 1}
  /\ UNCHANGED <<pass, contN, phase, passAtStop>>

\* blocking が残り、上限の前なので段 6→7→8 をもう 1 パス回す。
NextPass ==
  /\ phase = "loop" /\ pass < PassLimit(contN)
  /\ pass' = pass + 1
  /\ UNCHANGED <<gates, opens, opened, contN, phase, passAtStop>>

\* 収束して done。
Converge ==
  /\ phase = "loop"
  /\ phase' = "done"
  /\ UNCHANGED <<pass, gates, opens, opened, contN, passAtStop>>

\* 輪を出た blocked（pass_limit は上限で、no_progress は上限の前でも）。続ける ID が無いか、依頼者が続けないなら final。
StopNoContinue ==
  /\ phase = "loop"
  /\ phase' = "final"
  /\ UNCHANGED <<pass, gates, opens, opened, contN, passAtStop>>

\* 続ける ID があれば、続きのゲート g<gates+1> を開いて next_args（from 3a'）を付けて止まる。
StopWithContinue ==
  /\ phase = "loop" /\ contN < MaxCont
  /\ IF Mut = "reusegate"
       THEN gates' = gates /\ opened' = opened \cup {gates}
       ELSE gates' = gates + 1 /\ opened' = opened \cup {gates + 1}
  /\ opens' = opens + 1
  /\ phase' = "await" /\ passAtStop' = pass
  /\ UNCHANGED <<pass, contN>>

\* 続ける run の回答がどの ID も空: パスを足さずに next_args 無しの blocked で止まる。
AnswerEmpty ==
  /\ phase = "await"
  /\ CASE Mut = "emptyadds" -> phase' = "stopped" /\ pass' = pass + 1 /\ UNCHANGED contN
       [] Mut = "emptycontinues" -> phase' = "loop" /\ pass' = pass + 1 /\ UNCHANGED contN
       [] OTHER -> phase' = "stopped" /\ UNCHANGED <<pass, contN>>
  /\ UNCHANGED <<gates, opens, opened, passAtStop>>

\* 決定があれば answered_by にし、cont_n を 1 足して段 7 へ（改稿と監査のパスを 1 つ足す）。
AnswerDecided ==
  /\ phase = "await"
  /\ contN' = IF Mut = "nocontn" THEN contN ELSE contN + 1
  /\ pass' = pass + 1
  /\ phase' = "loop"
  /\ UNCHANGED <<gates, opens, opened, passAtStop>>

Next ==
  \/ Ask \/ NextPass \/ Converge \/ StopNoContinue \/ StopWithContinue \/ AnswerEmpty \/ AnswerDecided
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == pass \in Nat /\ gates \in Nat /\ contN \in 0..MaxCont /\ phase \in {"loop", "await", "stopped", "done", "final"}
\* パスの上限は MAX_AUDIT_PASSES × (1 + cont_n)。
PassBound == pass <= PassLimit(contN)
\* ゲートの上限は MAX_GATES + 2 × cont_n（続きのゲートを開いて回答を待つ間と、空の回答で止まった後は、そのゲートの 1 つを足す）。
GateBound == gates <= GateLimit(contN) + (IF phase \in {"await", "stopped"} THEN 1 ELSE 0)
\* ゲートの名前は衝突しない（開いた数と名前の数とゲートの数が同じ）。
GateNamesUnique == Cardinality(opened) = opens /\ opens = gates
\* 新しい決定の無いままパスを足さない（空の回答で止まった run のパスは止まった時と同じ）。
NoPassWithoutDecision == phase = "stopped" => pass = passAtStop

\* 証人
W_Continued == ~(contN = 1 /\ pass > PassLimit(0))
W_Stopped == phase # "stopped"
W_AskAfterContinue == ~(contN = 1 /\ gates > GateLimit(0) + 1)
====
