------------------------------ MODULE Reference ------------------------------
\* 充足可能性の証拠。loom 型の周: settle -> probe -> pose(問い) -> flow -> recount -> next -> draft -> audit(Env)
\* -> retro(Env) -> save -> done。設計の答えではない。Mut が "none" 以外なら、その性質だけを破る変異（README の表）。
EXTENDS Env

GateOpen == gates < MaxGates \/ M("gate_unbounded")
Known == Codes \ Unknown

Init ==
  /\ phase = "settle" /\ cycles = 0 /\ gates = 0 /\ runs = 0
  /\ verdict = [x \in Items |-> "none"]
  /\ inDraft = {} /\ asked = {} /\ answered = {} /\ held = {} /\ rewritten = {}
  /\ flowDirty = FALSE /\ drafted = FALSE
  /\ raised = {} /\ fixer = [c \in Codes |-> "none"]
  /\ treeDigest = "d1" /\ audited = {} /\ savedDigest = NoDigest
  /\ auditOut = "none" /\ auditSteps = 0
  /\ collected = {} /\ probed = {} /\ seen = {} /\ routeOf = [f \in Fs |-> "none"]
  /\ hist = [k \in Keys |-> 0] /\ premised = {}

Settle ==
  /\ phase = "settle"
  /\ runs' = runs + (IF M("runs_double") THEN 2 ELSE IF M("spin") THEN 0 ELSE 1)   \* settle の一括裁定: Workflow 1 回
  /\ IF M("pose_before_probe") /\ GateOpen
        THEN /\ asked' = Qs /\ gates' = gates + 1 /\ phase' = "needs_answers"
        ELSE /\ phase' = "probe" /\ UNCHANGED <<asked, gates>>
  /\ UNCHANGED <<cycles, verdict, inDraft, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Probe ==
  /\ phase = "probe"
  /\ LET none == {x \in Items : verdict[x] = "none"} IN
     \/ /\ none = {} /\ phase' = "afterProbe" /\ UNCHANGED <<verdict, rewritten, runs>>
     \/ /\ none # {} /\ runs' = runs + (IF M("spin") THEN 0 ELSE 1)     \* probe の束の判定: Workflow 1 回
        /\ \E r \in [none -> {"pass", "fail"}] :
             /\ verdict' = [x \in Items |-> IF x \in none THEN r[x] ELSE verdict[x]]
             /\ rewritten' = rewritten \ {x \in none : r[x] = "pass"}
        /\ phase' = "afterProbe"
  /\ UNCHANGED <<cycles, gates, inDraft, asked, answered, held, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

AfterProbe ==
  /\ phase = "afterProbe"
  /\ LET failed == {x \in Items : verdict[x] = "fail"} IN
     IF failed = {}
       THEN /\ phase' = "pose" /\ UNCHANGED <<cycles, verdict>>
       ELSE IF Retry
         THEN /\ cycles' = cycles + (IF M("spin") THEN 0 ELSE 1)
              /\ verdict' = [x \in Items |-> IF x \in failed THEN "none" ELSE verdict[x]]
              /\ phase' = "settle"
         ELSE /\ phase' = (IF M("limit_done") THEN "done" ELSE "needs_input")
              /\ UNCHANGED <<cycles, verdict>>
  /\ UNCHANGED <<gates, runs, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Pose ==
  /\ phase = "pose"
  /\ LET newQ == {q \in Qs : verdict[q] = "pass"} \ (asked \cup held) IN
     IF newQ = {}
       THEN /\ phase' = "flow" /\ UNCHANGED <<asked, gates>>
       ELSE IF GateOpen
         THEN /\ asked' = asked \cup newQ /\ gates' = gates + 1 /\ phase' = "needs_answers"
         ELSE /\ phase' = "needs_input" /\ UNCHANGED <<asked, gates>>
  /\ UNCHANGED <<cycles, runs, verdict, inDraft, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

\* 回答の行を足す。保留（hold）にした問いは hold に変わり、probe を通り直すまで verdict を none にする。
Answer ==
  /\ phase = "needs_answers"
  /\ \E S \in (SUBSET (asked \ answered)) \ {{}} : \E H \in SUBSET S :
       /\ answered' = answered \cup S /\ held' = held \cup H
       /\ verdict' = [x \in Items |-> IF x \in H THEN "none" ELSE verdict[x]]
       /\ rewritten' = rewritten \cup H
  /\ UNCHANGED <<phase, cycles, gates, runs, inDraft, asked, flowDirty, drafted, raised, fixer, treeDigest,
                 audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

\* 変異 hold_without_answer: 回答の行が無い問いを、黙って hold にして進める。
SilentHold ==
  /\ M("hold_without_answer") /\ phase = "needs_answers"
  /\ \E q \in asked \ answered :
       /\ held' = held \cup {q} /\ rewritten' = rewritten \cup {q}
       /\ verdict' = [verdict EXCEPT ![q] = "none"]
  /\ phase' = "probe"
  /\ UNCHANGED <<cycles, gates, runs, inDraft, asked, answered, flowDirty, drafted, raised, fixer, treeDigest,
                 audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Resume ==
  /\ phase = "needs_answers"
  /\ asked \subseteq answered \/ M("resume_partial")
  /\ phase' = "probe"     \* hold になった問いを probe にかける
  /\ UNCHANGED <<cycles, gates, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                 raised, fixer, treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen,
                 routeOf, hist, premised>>

\* flow-check の指摘（符号 c または none）を 1 つ受け、flowFramer か他の役が直す。flow を書けば flowDirty。
Flow ==
  /\ phase = "flow"
  /\ \/ \E c \in (Codes \ raised) \cup {"none"}, f \in {"flow", "other"}, wr \in BOOLEAN,
          h \in (Holds \cup held) \cup {"none"} :
          /\ (c \in FramerOnly /\ ~M("framer_other")) => f = "flow"
          /\ LET known == c \in Known
                 write == wr \/ (known /\ f = "flow")
             IN /\ runs' = runs + (IF write THEN 1 ELSE 0)    \* flowFramer: Workflow 1 回
                /\ raised' = IF c = "none" THEN raised ELSE raised \cup {c}
                /\ fixer' = IF known THEN (IF M("skip_fix") THEN fixer ELSE [fixer EXCEPT ![c] = f])
                            ELSE IF c \in Unknown /\ M("unknown_continue") THEN [fixer EXCEPT ![c] = "other"]
                            ELSE fixer
                /\ flowDirty' = (flowDirty \/ write)
                /\ rewritten' = IF write /\ h # "none" THEN rewritten \cup {h} ELSE rewritten
                /\ verdict' = IF write /\ h # "none" /\ ~M("flow_keeps_verdict")
                                THEN [verdict EXCEPT ![h] = "none"] ELSE verdict
                /\ phase' = IF c \in Unknown /\ ~M("unknown_continue") THEN "needs_input"
                            ELSE IF write \/ flowDirty THEN "recount" ELSE "next"
  /\ UNCHANGED <<cycles, gates, inDraft, asked, answered, held, drafted, treeDigest, audited, savedDigest,
                 auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

\* 静的な再計数（と、書き換わった要素の probe: Workflow 1 回）。通れば flowDirty を落とし none を pass にする。
Recount ==
  /\ phase = "recount"
  /\ LET need == IF rewritten # {} THEN 1 ELSE 0 IN
     \/ /\ runs' = runs + need
        /\ \/ /\ flowDirty' = (IF M("recount_noop") THEN flowDirty ELSE FALSE)
              /\ verdict' = IF M("draft_unprobed") THEN verdict
                            ELSE [x \in Items |-> IF verdict[x] = "none" THEN "pass" ELSE verdict[x]]
              /\ rewritten' = {}
              /\ phase' = "next" /\ UNCHANGED cycles
           \/ /\ IF Retry THEN /\ phase' = "flow" /\ cycles' = cycles + 1
                          ELSE /\ phase' = "needs_input" /\ UNCHANGED cycles
              /\ UNCHANGED <<flowDirty, verdict, rewritten>>
  /\ UNCHANGED <<gates, inDraft, asked, answered, held, drafted, raised, fixer, treeDigest, audited, savedDigest,
                 auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Draft ==
  /\ phase = "next"
  /\ Unresolved = {} \/ M("draft_unprobed")
  /\ ~flowDirty \/ M("recount_noop")
  /\ runs' = runs + 1       \* 下書きを組む役: Workflow 1 回
  /\ inDraft' = IF M("draft_unprobed") THEN Holds \cup held
                ELSE IF M("drop_held") THEN {h \in Holds : verdict[h] = "pass"}
                ELSE {h \in Holds \cup held : verdict[h] = "pass"}
  /\ drafted' = TRUE /\ \E d \in Digests : treeDigest' = d
  /\ phase' = "audit" /\ auditOut' = "none" /\ auditSteps' = 0
  /\ UNCHANGED <<cycles, gates, verdict, asked, answered, held, rewritten, flowDirty, raised, fixer, audited,
                 savedDigest, collected, probed, seen, routeOf, hist, premised>>

\* goal の O<n> に当たる、問いを伴わない利用者停止。
Gate ==
  /\ phase = "next" /\ GateOpen
  /\ gates' = gates + (IF M("gate_uncounted") THEN 0 ELSE 1)
  /\ phase' = "needs_answers"
  /\ UNCHANGED <<cycles, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised,
                 fixer, treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Save ==
  /\ phase = "save"
  /\ \/ /\ treeDigest \in audited \/ M("save_unaudited")
        /\ savedDigest' = treeDigest /\ phase' = "done" /\ UNCHANGED treeDigest
     \/ /\ M("save_stale")
        /\ \E d \in Digests \ {treeDigest} : treeDigest' = d /\ savedDigest' = d /\ phase' = "done"
  /\ UNCHANGED <<cycles, gates, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                 raised, fixer, audited, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

Terminal == phase \in {"done", "needs_input"} /\ UNCHANGED vars

Next == Settle \/ Probe \/ AfterProbe \/ Pose \/ Answer \/ SilentHold \/ Resume \/ Flow \/ Recount
        \/ Draft \/ Gate \/ AuditNext \/ RetroNext \/ Save \/ Terminal

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* 到達性の証拠（非空虚性）。反例が出れば（= 到達できれば）よい。
WDone == phase # "done"
WNeedsInput == phase # "needs_input"
WGatesFull == gates # MaxGates
WFramerFix == ~(phase = "done" /\ \E c \in FramerOnly : fixer[c] = "flow")
WAnsweredDone == ~(phase = "done" /\ asked # {})
WUnknown == ~(raised \cap Unknown # {})
WConvDone == ~(phase = "done" /\ held # {})                          \* 問い -> 保留 -> probe -> draft -> done（H2）
WReworkDone == ~(phase = "done" /\ \E f \in Fs : routeOf[f] \in Rework)   \* 差し戻しを経て再監査し done
WUpperProceed == ~(phase = "done" /\ auditOut = "ni_upper")          \* 上の層・検証不能の needs_input を先へ進めて done
WGoalStop == ~(phase = "needs_input" /\ \E f \in Fs : routeOf[f] \in UserRoutes)
WRunsTight == runs # MaxRuns   \* 参照モデルの最大の起動数に MaxRuns が届く（上界がきつい）
WRepeatRework == ~(\E e1, e2 \in seen : e1[1] = e2[1] /\ e1[2] < e2[2])   \* 同じ指摘が再監査で別の出来事として集め直され、もう一度行き先を決められる
WPremise == premised = {}                       \* 前提確認の probe が起こる
WPremiseSecond == ~(premised # {} /\ cycles = 1)   \* 前提確認が 2 回目の retro で起こる（同じ鍵の 2 つの出来事が 1 回の retro で閾値に届く）
WUpperReworkDone == ~(phase = "done" /\ auditOut = "ni_upper" /\ cycles >= 1)   \* 差し戻しの後、上の層・検証不能で止まらず先へ進んで done
WAuditLimit == auditOut # "limit"
=============================================================================
