---- MODULE LoomIssue ----
\* スキル issue の発行・再開・同期の状態機械（plugins/loom/skills/issue/references/design.md「形式モデル」）。
\* 1 run の中の承認・作る・採る・結ぶ・並べる・本文を直すと、各操作の後の落ち（GitHub に作用があり、記録が無い）、
\* 人の操作（本文を直す・閉じる・親から外す・並べ替える）と設計の変更を持つ。
\* 結ぶ・並べるは記録でなく GitHub の今の並び（rlinked・rordered）から決め、完了もそれで照らす。Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。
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
  badTouch,    \* 閉じた Issue か人が直した本文を変えた
  unlinked,    \* 人が sub-issue を外したことがある（証人のための履歴）
  adopted      \* 目印で Issue を採ったことがある（証人のための履歴）

vars == <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

\* HUMAN は変異 noadoptunknown（採った本文をそのまま記録する）でだけ記録に入る。
RecBody == {0, UNKNOWN, HUMAN} \cup Versions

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
  /\ unlinked \in BOOLEAN
  /\ adopted \in BOOLEAN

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
  /\ unlinked = FALSE
  /\ adopted = FALSE

\* 規則（変異で 1 つずつ外す）。
ApprovalOK == Mut = "noapproval" \/ approved = dver
Found(t) == rcount[t] > 0
SearchOK(t) == Mut = "nosearch" \/ ~Found(t)
RemoteOK(t) == Mut = "noremotecheck" \/ (~rclosed[t] /\ rbody[t] = rec[t].body)
\* 完了の照合は GitHub の今の並びを読み直して行う。変異は記録だけを見る。
LinkedOK == IF Mut = "nocompletecheck" THEN \A p \in PhaseTargets : rec[p].linked /\ rec[p].ordered
                                        ELSE \A p \in PhaseTargets : rlinked[p] /\ rordered[p]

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
  /\ UNCHANGED <<dver, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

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
  /\ UNCHANGED <<dver, approved, rclosed, rlinked, rordered, dismissed, done, badTouch, unlinked, adopted>>

\* 目印で見つけた Issue を作らずに採る。本文が今の描画と違えば、本文の記録を UNKNOWN にする（変異は GitHub の本文をそのまま記録する）。
Adopt(t) ==
  /\ ~done
  /\ t \in Targets
  /\ ~rec[t].has
  /\ Mut # "nosearch"
  /\ Found(t)
  /\ rec' = [rec EXCEPT ![t] = [has |-> TRUE, body |-> IF Mut = "noadoptunknown" THEN rbody[t] ELSE IF rbody[t] = dver THEN dver ELSE UNKNOWN,
                                 linked |-> rlinked[t], ordered |-> FALSE]]
  /\ adopted' = TRUE
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, dismissed, crashes, done, badApproval, badTouch, unlinked>>

\* phase の Issue を親に結ぶ。GitHub の今の sub-issue に無いときだけ結ぶ（記録の linked は見ない）。
Link(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rec[p].has
  /\ ~rlinked[p]
  /\ ApprovalOK
  /\ rlinked' = [rlinked EXCEPT ![p] = TRUE]
  /\ badApproval' = (badApproval \/ approved # dver)
  /\ RecordOr(p, [rec[p] EXCEPT !.linked = TRUE])
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rordered, dismissed, done, badTouch, unlinked, adopted>>

\* 結ばれた phase を、位相順で 1 つ前の phase の後ろ（1 つ目は先頭）へ動かす。GitHub の今の並びが既にそうなら動かさない。
Order1(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rlinked[p]
  /\ ~rordered[p]
  /\ (Prev(p) # "parent" => rordered[Prev(p)])
  /\ ApprovalOK
  /\ rordered' = [rordered EXCEPT ![p] = TRUE]
  /\ badApproval' = (badApproval \/ approved # dver)
  /\ RecordOr(p, [rec[p] EXCEPT !.ordered = TRUE])
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, dismissed, done, badTouch, unlinked, adopted>>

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
  /\ UNCHANGED <<dver, approved, rcount, rclosed, rlinked, rordered, dismissed, done, unlinked, adopted>>

\* 直した後、記録の前に落ちた本文を、直さずに記録する。
AdoptUpdate(t) ==
  /\ ~done
  /\ t \in Targets
  /\ rec[t].has
  /\ rec[t].body # dver
  /\ rbody[t] = dver
  /\ rec' = [rec EXCEPT ![t].body = dver]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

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
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, crashes, done, badApproval, badTouch, unlinked, adopted>>

Settled(t) == rec[t].has /\ (rec[t].body = dver \/ dismissed[t] = dver)

Complete ==
  /\ ~done
  /\ \A t \in Targets : Settled(t)
  /\ LinkedOK
  /\ done' = TRUE
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, badApproval, badTouch, unlinked, adopted>>

\* 人と設計の側の操作。
HumanEdit(t) ==
  /\ t \in Targets
  /\ Found(t)
  /\ ~rclosed[t]
  /\ rbody[t] \in Versions
  /\ rbody' = [rbody EXCEPT ![t] = HUMAN]
  /\ UNCHANGED <<dver, approved, rcount, rclosed, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

Close(t) ==
  /\ t \in Targets
  /\ Found(t)
  /\ ~rclosed[t]
  /\ rclosed' = [rclosed EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rlinked, rordered, rec, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

\* 人が sub-issue を親から外す（run の中で。complete の後の操作は次の run の前の状態として Bump の後に起きる）。
Unlink(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rlinked[p]
  /\ rlinked' = [rlinked EXCEPT ![p] = FALSE]
  /\ rordered' = [rordered EXCEPT ![p] = FALSE]
  /\ unlinked' = TRUE
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rec, dismissed, crashes, done, badApproval, badTouch, adopted>>

\* 人が並べ替えるか、設計の変更で位相順が変わり、phase の位置がずれる。
Shuffle(p) ==
  /\ ~done
  /\ p \in PhaseTargets
  /\ rordered[p]
  /\ rordered' = [rordered EXCEPT ![p] = FALSE]
  /\ UNCHANGED <<dver, approved, rcount, rbody, rclosed, rlinked, rec, dismissed, crashes, done, badApproval, badTouch, unlinked, adopted>>

\* 設計が変わり、同じ stateDir で呼び直す。
Bump ==
  /\ dver = 1
  /\ dver' = 2
  /\ done' = FALSE
  /\ UNCHANGED <<approved, rcount, rbody, rclosed, rlinked, rordered, rec, dismissed, crashes, badApproval, badTouch, unlinked, adopted>>

\* complete の後は止まる（deadlock の検査が complete でない行き止まりだけを拾うように）。
Stop == done /\ UNCHANGED vars

Next ==
  \/ Approve \/ Complete \/ Bump \/ Stop
  \/ \E t \in AllKeys : Create(t) \/ Adopt(t) \/ Link(t) \/ Order1(t) \/ Update(t) \/ AdoptUpdate(t) \/ Dismiss(t) \/ HumanEdit(t) \/ Close(t)
     \/ Unlink(t) \/ Shuffle(t)

Spec == Init /\ [][Next]_vars

\* 不変条件。
NoDuplicate == \A t \in AllKeys : rcount[t] <= 1
CompleteLinked == done => \A p \in PhaseTargets : rlinked[p] /\ rordered[p]
NoActWithoutApproval == ~badApproval
NoTouchClosedOrEdited == ~badTouch
CompleteHasAll == done => \A t \in Targets : rec[t].has /\ Found(t)

\* 届くことの証人（正しいモデルで破れること）: 設計の変更の後に complete に届く。
W_SyncDone == ~(done /\ dver = 2 /\ \A t \in Targets : rec[t].body = 2)
\* 人の本文を受け流して complete に届く。
W_DismissDone == ~(done /\ \E t \in Targets : dismissed[t] = dver /\ rbody[t] = HUMAN)
\* 落ちた後に採って complete に届く。
W_AdoptDone == ~(done /\ adopted)
\* 人が外した sub-issue を結び直して complete に届く。
W_RelinkDone == ~(done /\ unlinked)
====
