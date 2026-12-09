---- MODULE LoomIssue ----
\* スキル issue の発行・再開・同期の状態機械（.agents/skills/issue/references/design.md「形式モデル」）。
\* 1 run の中の承認・作る・採る・結ぶ・並べる・本文を直すと、各操作の後の落ち（GitHub に作用があり、記録が無い）、
\* 人の操作（本文を直す・閉じる）と設計の変更を持つ。Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Order, MaxCrash, Mut

Phases == {Order[i] : i \in 1..Len(Order)}
Multi == Len(Order) > 1
PhaseTargets == IF Multi THEN Phases ELSE {}
Targets == {"parent"} \cup PhaseTargets
AllKeys == {"parent"} \cup Phases
Versions == {1, 2}
\* 本文の値は整数で持つ（TLC は型の違う値を比べない）。0 は無し、HUMAN は人が直した本文、UNKNOWN は採ったときに今の描画と違った本文。
HUMAN == 9
UNKNOWN == 8

VARIABLES
  dver,       \* 今の設計の版（下書きの指紋の代わり）
  approved,   \* 承認した下書きの版（0 は無し）
  rcount,     \* GitHub 上の、同じ鍵の目印を持つ Issue の数
  rbody,      \* GitHub 上の本文（0 は無し、HUMAN は人が直した本文）
  rclosed,    \* GitHub 上で閉じている
  rlinked,    \* GitHub 上で親に結ばれている
  rordered,   \* GitHub 上で並んでいる
  rec,        \* 記録（契約の issues）
  dismissed,  \* 受け流した描画の版（0 は無し）
  crashes,    \* 落ちた回数
  done,       \* complete
  badApproval, \* 承認なしに作った・変えた
  badTouch     \* 閉じた Issue か人が直した本文を変えた

vars == <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch>>

RecBody == {0, UNKNOWN} \cup Versions

TypeOK ==
  /\ dver \in Versions
  /\ approved \in {0} \cup Versions
  /\ rcount \in [AllKeys -> 0..(MaxCrash + 2)]
  /\ rbody \in [AllKeys -> {0, HUMAN} \cup Versions]
  /\ rclosed \in [AllKeys -> BOOLEAN]
  /\ rlinked \in [AllKeys -> BOOLEAN]
  /\ rordered \in [AllKeys -> BOOLEAN]
  /\ rec \in [AllKeys -> [has : BOOLEAN, body : RecBody, linked : BOOLEAN, ordered : BOOLEAN]]
  /\ dismissed \in [AllKeys -> {0} \cup Versions]
  /\ crashes \in 0..MaxCrash
  /\ done \in BOOLEAN
  /\ badApproval \in BOOLEAN
  /\ badTouch \in BOOLEAN

Init ==
  /\ dver = 1
  /\ approved = 0
  /\ rcount = [k \in AllKeys |-> 0]
  /\ rbody = [k \in AllKeys |-> 0]
  /\ rclosed = [k \in AllKeys |-> FALSE]
  /\ rlinked = [k \in AllKeys |-> FALSE]
  /\ rordered = [k \in AllKeys |-> FALSE]
  /\ rec = [k \in AllKeys |-> [has |-> FALSE, body |-> 0, linked |-> FALSE, ordered |-> FALSE]]
  /\ dismissed = [k \in AllKeys |-> 0]
  /\ crashes = 0
  /\ done = FALSE
  /\ badApproval = FALSE
  /\ badTouch = FALSE

\* 規則（変異で 1 つずつ外す）。
ApprovalOK == Mut = "noapproval" \/ approved = dver
Found(t) == rcount[t] > 0
SearchOK(t) == Mut = "nosearch" \/ ~Found(t)
RemoteOK(t) == Mut = "noremotecheck" \/ (~rclosed[t] /\ rbody[t] = rec[t].body)
LinkedOK == Mut = "nocompletecheck" \/ \A p \in PhaseTargets : rec[p].linked /\ rec[p].ordered

\* 位相順で 1 つ前の phase（無ければ "parent"）。
Prev(p) == LET i == CHOOSE j \in 1..Len(Order) : Order[j] = p IN IF i = 1 THEN "parent" ELSE Order[i - 1]

\* 外への操作の後は、記録するか、記録の前に落ちる。
RecordOr(t, r) ==
  \/ rec' = [rec EXCEPT ![t] = r] /\ UNCHANGED crashes
  \/ crashes < MaxCrash /\ crashes' = crashes + 1 /\ UNCHANGED rec

\* 利用者の承認（今の下書きに結ぶ）。
Approve ==
  /\ approved # dver
  /\ approved' = dver
  /\ UNCHANGED <<dver, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch>>

\* 記録の無い Issue を作る（目印を探して見つからないとき）。
Create(t) ==
  /\ ~done
  /\ t \in Targets
  /\ ~rec[t].has
  /\ (t # "parent" => rec[Prev(t)].has)
  /\ ApprovalOK
  /\ SearchOK(t)
  /\ rcount' = [rcount EXCEPT ![t] = @ + 1]
  /\ rbody' = [rbody EXCEPT ![t] = dver]
  /\ badApproval' = (badApproval \/ approved # dver)
  /\ RecordOr(t, [rec[t] EXCEPT !.has = TRUE, !.body = dver])
  /\ UNCHANGED <<dver, approved, rclosed, rlinked, rordered, dismissed, done, badTouch>>

\* 目印で見つけた Issue を作らずに採る。本文が今の描画と違えば、本文の記録を UNKNOWN にする。
Adopt(t) ==
  /\ ~done
  /\ t \in Targets
  /\ ~rec[t].has
  /\ Mut # "nosearch"
  /\ Found(t)
  /\ rec' = [rec EXCEPT ![t] = [has |-> TRUE, body |-> IF rbody[t] = dver THEN dver ELSE UNKNOWN,
                                 linked |-> rlinked[t], ordered |-> FALSE]]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, dismissed, crashes, done, badApproval, badTouch>>

\* phase の Issue を親に結ぶ。既に結ばれていれば記録だけを書く。
Link(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rec[p].has
  /\ ~rec[p].linked
  /\ IF rlinked[p]
       THEN /\ rec' = [rec EXCEPT ![p].linked = TRUE]
            /\ UNCHANGED <<rlinked, crashes, badApproval>>
       ELSE /\ ApprovalOK
            /\ rlinked' = [rlinked EXCEPT ![p] = TRUE]
            /\ badApproval' = (badApproval \/ approved # dver)
            /\ RecordOr(p, [rec[p] EXCEPT !.linked = TRUE])
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rordered, dismissed, done, badTouch>>

\* 結んだ phase を 1 つ前の phase の後ろへ並べる（1 つ目は結んだ時点で並んでいる）。
Order1(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rec[p].linked
  /\ ~rec[p].ordered
  /\ (Prev(p) # "parent" => rec[Prev(p)].ordered)
  /\ IF Prev(p) = "parent" \/ rordered[p]
       THEN /\ rec' = [rec EXCEPT ![p].ordered = TRUE]
            /\ rordered' = [rordered EXCEPT ![p] = TRUE]
            /\ UNCHANGED <<crashes, badApproval>>
       ELSE /\ ApprovalOK
            /\ rordered' = [rordered EXCEPT ![p] = TRUE]
            /\ badApproval' = (badApproval \/ approved # dver)
            /\ RecordOr(p, [rec[p] EXCEPT !.ordered = TRUE])
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, dismissed, done, badTouch>>

\* 本文の記録が今の描画と違う Issue の本文を直す。
Update(t) ==
  /\ ~done
  /\ t \in Targets
  /\ rec[t].has
  /\ rec[t].body # dver
  /\ rbody[t] # dver
  /\ dismissed[t] # dver
  /\ ApprovalOK
  /\ RemoteOK(t)
  /\ rbody' = [rbody EXCEPT ![t] = dver]
  /\ badApproval' = (badApproval \/ approved # dver)
  /\ badTouch' = (badTouch \/ rclosed[t] \/ rbody[t] = HUMAN)
  /\ RecordOr(t, [rec[t] EXCEPT !.body = dver])
  /\ UNCHANGED <<dver, approved, rcount, rclosed, rlinked, rordered, dismissed, done>>

\* 直した後、記録の前に落ちた本文を、直さずに記録する。
AdoptUpdate(t) ==
  /\ ~done
  /\ t \in Targets
  /\ rec[t].has
  /\ rec[t].body # dver
  /\ rbody[t] = dver
  /\ rec' = [rec EXCEPT ![t].body = dver]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, dismissed, crashes, done, badApproval, badTouch>>

\* 閉じた Issue・人が直した本文の問いを、利用者が受け流す。
Dismiss(t) ==
  /\ ~done
  /\ t \in Targets
  /\ rec[t].has
  /\ rec[t].body # dver
  /\ rbody[t] # dver
  /\ dismissed[t] # dver
  /\ (rclosed[t] \/ rbody[t] # rec[t].body)
  /\ dismissed' = [dismissed EXCEPT ![t] = dver]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, crashes, done, badApproval, badTouch>>

Settled(t) == rec[t].has /\ (rec[t].body = dver \/ dismissed[t] = dver)

Complete ==
  /\ ~done
  /\ \A t \in Targets : Settled(t)
  /\ LinkedOK
  /\ done' = TRUE
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, badApproval, badTouch>>

\* 人と設計の側の操作。
HumanEdit(t) ==
  /\ t \in Targets
  /\ Found(t)
  /\ ~rclosed[t]
  /\ rbody[t] \in Versions
  /\ rbody' = [rbody EXCEPT ![t] = HUMAN]
  /\ UNCHANGED <<dver, approved, rcount, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch>>

Close(t) ==
  /\ t \in Targets
  /\ Found(t)
  /\ ~rclosed[t]
  /\ rclosed' = [rclosed EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch>>

\* 設計が変わり、同じ stateDir で呼び直す。
Bump ==
  /\ dver = 1
  /\ dver' = 2
  /\ done' = FALSE
  /\ UNCHANGED <<approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, badApproval, badTouch>>

\* complete の後は止まる（deadlock の検査が complete でない行き止まりだけを拾うように）。
Stop == done /\ UNCHANGED vars

Next ==
  \/ Approve \/ Complete \/ Bump \/ Stop
  \/ \E t \in AllKeys : Create(t) \/ Adopt(t) \/ Link(t) \/ Order1(t) \/ Update(t) \/ AdoptUpdate(t) \/ Dismiss(t) \/ HumanEdit(t) \/ Close(t)

Spec == Init /\ [][Next]_vars

\* 不変条件。
NoDuplicate == \A t \in AllKeys : rcount[t] <= 1
CompleteLinked == done => \A p \in PhaseTargets : rlinked[p] /\ rec[p].linked /\ rordered[p] /\ rec[p].ordered
NoActWithoutApproval == ~badApproval
NoTouchClosedOrEdited == ~badTouch
CompleteHasAll == done => \A t \in Targets : rec[t].has /\ Found(t)

\* 届くことの証人（正しいモデルで破れること）: 設計の変更の後に complete に届く。
W_SyncDone == ~(done /\ dver = 2 /\ \A t \in Targets : rec[t].body = 2)
\* 人の本文を受け流して complete に届く。
W_DismissDone == ~(done /\ \E t \in Targets : dismissed[t] = dver /\ rbody[t] = HUMAN)
\* 落ちた後に採って complete に届く。
W_AdoptDone == ~(done /\ crashes > 0)
====
