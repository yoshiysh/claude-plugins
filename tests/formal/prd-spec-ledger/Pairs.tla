---- MODULE Pairs ----
\* 性質 4: 回答どうし・回答と決定の組の列挙と裁定の輪は閉じる（#392 の設計 A1 と追補 F1・F2）。
\* 片側 a は回答が当たった問いだけ、他側 b はほかの回答が当たった問いと決定。組の裁定（回答が当たったものも）と answered_by はどちらの側にも入れない。
\* 組にするのは触れるもの（問いの targets と選んだ候補の flow_refs、決定の targets）が重なるとき。answer を put した呼び出しは
\* conflicts を返し、script は同じ cycle で裁定の無い組を 1 回で裁定させる。組の裁定は supersedes で決定を覆しうる（組が減る）。
\* 裁定に回した組（申告）は次の verifier が数え直した組と包含で照らす: 数え直した組のうち、申告にも裁定にも無いものがあれば不一致で段をやり直す。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Targets == {"x", "y", "z"}
Qs == {1, 2, 3}
Ds == {4}
AB == 5                       \* 目標から決めた answered_by の裁定
MaxId == 10
\* 問いの targets と、候補ごとの flow_refs。
QTargets == [q \in Qs |-> CASE q = 1 -> {"x"} [] q = 2 -> {"x"} [] OTHER -> {"z"}]
DTargets == {"y"}

VARIABLES answered, tch, rulings, abOn, ruled, nextId, phase, claimed, dead, ansRulings, fromRuling, stuck, lost
vars == <<answered, tch, rulings, abOn, ruled, nextId, phase, claimed, dead, ansRulings, fromRuling, stuck, lost>>

ASide == answered \cup (IF Mut = "aside" THEN ansRulings ELSE {})
SideB(a) ==
  ((answered \cup (Ds \ dead) \cup (IF Mut = "rulingside" THEN rulings ELSE {}) \cup (IF Mut = "abside" /\ abOn THEN {AB} ELSE {})) \ {a})
PairSet == UNION {{{a, b} : b \in SideB(a)} : a \in ASide}
Pairs == {p \in PairSet : \A a, b \in p : a # b => tch[a] \cap tch[b] # {}}

\* 照合: 包含（申告にも裁定にも無い組があれば不一致）。equalcheck は等号、nocheck は照らさない。
Mismatch ==
  CASE Mut = "equalcheck" -> Pairs # claimed
    [] Mut = "nocheck" -> FALSE
    [] OTHER -> (Pairs \ (claimed \cup ruled)) # {}

Init ==
  /\ answered = {}
  /\ tch = [i \in 1..MaxId |-> IF i \in Ds THEN DTargets ELSE IF i = AB THEN {"x"} ELSE {}]
  /\ rulings = {} /\ abOn = FALSE
  /\ ruled = {} /\ nextId = 6 /\ phase = "idle"
  /\ claimed = {} /\ dead = {} /\ ansRulings = {} /\ fromRuling = FALSE
  /\ stuck = FALSE /\ lost = {}       \* lost: 申告から漏らした組そのもの（{} は漏らしていない）

\* 回答を当てる resolver（3a・3a'・差し戻し）が answer を put する。選んだ候補の flow_refs も触れるものに入る。
AnswerPut(q, o) ==
  /\ phase = "idle" /\ q \notin answered
  /\ answered' = answered \cup {q}
  /\ tch' = [tch EXCEPT ![q] = QTargets[q] \cup o]
  /\ phase' = IF Mut = "flowonly" THEN "idle" ELSE "need"
  /\ fromRuling' = FALSE
  /\ UNCHANGED <<rulings, abOn, ruled, nextId, claimed, dead, ansRulings, stuck, lost>>

\* 組の裁定が question で、それに回答が当たる（answer の put なので同じ cycle で組を数え直す）。
AnswerRuling(r) ==
  /\ phase = "idle" /\ r \in rulings \ ansRulings
  /\ ansRulings' = ansRulings \cup {r}
  /\ phase' = "need" /\ fromRuling' = TRUE
  /\ UNCHANGED <<answered, tch, rulings, abOn, ruled, nextId, claimed, dead, stuck, lost>>

\* 依頼文の目標から決めた answered_by を書く（answer の put ではない）。
AnsweredBy ==
  /\ phase = "idle" /\ ~abOn
  /\ abOn' = TRUE
  /\ UNCHANGED <<answered, tch, rulings, ruled, nextId, phase, claimed, dead, ansRulings, fromRuling, stuck, lost>>

\* 同じ cycle の <段>-pairs: 裁定の無い組を 1 回で裁定し、数えた組を申告する。leak は申告から 1 組を漏らした（その組は裁定されない。run に 1 回まで）。
RulePairs(leak) ==
  /\ phase = "need" /\ nextId <= MaxId /\ (leak => lost = {})
  /\ LET un == Pairs \ ruled IN
     \E p \in (IF leak THEN un ELSE {{}}) :
       LET give == IF leak THEN un \ {p} ELSE un IN
       /\ ruled' = ruled \cup give
       /\ claimed' = IF leak THEN Pairs \ {p} ELSE Pairs
       /\ lost' = IF leak THEN p ELSE lost
       /\ IF give = {}
            THEN UNCHANGED <<tch, rulings, nextId>>
            ELSE /\ tch' = [tch EXCEPT ![nextId] = UNION {tch[e] : e \in UNION give}]
                 /\ rulings' = rulings \cup {nextId}
                 /\ nextId' = nextId + 1
  /\ phase' = "claimed" /\ stuck' = FALSE
  /\ UNCHANGED <<answered, abOn, dead, ansRulings, fromRuling>>

\* 組の裁定が supersedes で決定を覆す（組が減る。増えはしない）。
Supersede(d) ==
  /\ phase = "claimed" /\ d \in Ds \ dead
  /\ dead' = dead \cup {d}
  /\ UNCHANGED <<answered, tch, rulings, abOn, ruled, nextId, phase, claimed, ansRulings, fromRuling, stuck, lost>>

\* 次の verifier が同じ W で組を数え直し、申告と照らす。不一致なら段をやり直す（もう一度裁定に回る）。
Check ==
  /\ phase = "claimed"
  /\ stuck' = Mismatch
  /\ phase' = IF Mismatch THEN "need" ELSE "idle"
  /\ UNCHANGED <<answered, tch, rulings, abOn, ruled, nextId, claimed, dead, ansRulings, fromRuling, lost>>

Next ==
  \/ \E q \in Qs, o \in {{}, {"y"}} : AnswerPut(q, o)
  \/ \E r \in 6..MaxId : AnswerRuling(r)
  \/ AnsweredBy
  \/ \E leak \in BOOLEAN : RulePairs(leak)
  \/ \E d \in Ds : Supersede(d)
  \/ Check
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == answered \subseteq Qs /\ phase \in {"idle", "need", "claimed"} /\ nextId \in 6..(MaxId + 1) /\ dead \subseteq Ds /\ ansRulings \subseteq rulings
\* 回答を当てた後の裁定と照合を終えると、裁定の無い組は 0 になる。
Closed == phase = "idle" => Pairs \subseteq ruled
\* 組の裁定は組を増やさないので、裁定の輪は id を使い切る前に終わる（増やすと、照合のたびに段をやり直し続ける）。
Settles == ~(phase = "need" /\ nextId > MaxId)
\* 性質は照合の式（Mismatch）でなく、漏らした組そのもの（lost）から立てる。
\* 包含の照合が止めるのは、漏らした組が裁定の無いまま残るときだけ（申告にあって今は無い組、supersedes で消えた組では止めない）。
NoStall == stuck => (lost # {} /\ lost \in Pairs \ ruled)
\* 申告から漏れた組は必ず検出される: 照合を終えて idle に戻ったとき、漏らした組は消えたか裁定されている。
Detects == (phase = "idle" /\ lost # {}) => (lost \notin Pairs \/ lost \in ruled)
\* 組の裁定に回答が当たっても、新しい組は生まれない（その cycle の裁定は 1 回で閉じる）。
RulingAnswerAddsNoPair == (phase = "need" /\ fromRuling) => Pairs \subseteq ruled

\* 証人
W_Ruled == ruled = {}
W_AnswerDecisionPair == ~(\E p \in ruled : 4 \in p)
W_TwoRulings == Cardinality(rulings) < 2
W_Superseded == ~(dead # {} /\ phase = "idle" /\ ruled # {})
W_LeakDetected == ~stuck
W_RulingAnswered == ansRulings = {}
====
