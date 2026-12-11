---- MODULE FmToolDispatch ----
\* fm-run の検査ごとの検証器の割り当てと、検証器が無いときの未実行の記録（#340）。
\* run-checks は、検査の adapter の検証器を準備し、準備できなければ実行せず `未実行` と理由を記録する。
\* 別の adapter に黙って流さず、記録を落とさず、性質を `検証済み` にせず、状態を `停止` にする。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Adapters == {"z3", "tlc", "lean"}
Checks   == {"c1", "c2", "c3"}
\* 実行 adapter があるのは z3 だけ（tlc・lean は見つかっても adapter_not_implemented）
Impl     == {"z3"}

VARIABLES found, plan, st, ranOn, verdict, reason, phase, status, prop

vars == <<found, plan, st, ranOn, verdict, reason, phase, status, prop>>

Usable(a) == a \in Impl /\ found[a]

TypeOK ==
  /\ found \in [Adapters -> BOOLEAN]
  /\ plan \in [Checks -> Adapters]
  /\ st \in [Checks -> {"pending", "ran", "recorded", "dropped"}]
  /\ ranOn \in [Checks -> Adapters \cup {"none"}]
  /\ verdict \in [Checks -> {"none", "ok", "unrun", "failed"}]
  /\ reason \in [Checks -> BOOLEAN]
  /\ phase \in {"running", "done"}
  /\ status \in {"none", "complete", "stopped"}
  /\ prop \in {"none", "verified", "unconfirmed"}

Init ==
  /\ found \in [Adapters -> BOOLEAN]
  /\ plan \in [Checks -> Adapters]
  /\ st = [c \in Checks |-> "pending"]
  /\ ranOn = [c \in Checks |-> "none"]
  /\ verdict = [c \in Checks |-> "none"]
  /\ reason = [c \in Checks |-> FALSE]
  /\ phase = "running"
  /\ status = "none"
  /\ prop = "none"

\* 変異 runnotimpl: 実行 adapter の有無を見ず、見つかっただけで走らせる
UsableM(a) == IF Mut = "runnotimpl" THEN found[a] ELSE Usable(a)

RunCheck(c) ==
  /\ phase = "running" /\ st[c] = "pending"
  /\ IF UsableM(plan[c])
       THEN /\ st' = [st EXCEPT ![c] = "ran"]
            /\ ranOn' = [ranOn EXCEPT ![c] = plan[c]]
            /\ verdict' = [verdict EXCEPT ![c] = "ok"]
            /\ reason' = reason
       ELSE IF Mut = "fallback"
              \* 別の adapter（z3）へ黙って流す
              THEN /\ st' = [st EXCEPT ![c] = "ran"]
                   /\ ranOn' = [ranOn EXCEPT ![c] = "z3"]
                   /\ verdict' = [verdict EXCEPT ![c] = "ok"]
                   /\ reason' = reason
            ELSE IF Mut = "droprecord"
              \* 記録を書かない
              THEN /\ st' = [st EXCEPT ![c] = "dropped"]
                   /\ UNCHANGED <<ranOn, verdict, reason>>
            ELSE IF Mut = "asfailure"
              \* 実行失敗として数える（理由も残さない）
              THEN /\ st' = [st EXCEPT ![c] = "recorded"]
                   /\ verdict' = [verdict EXCEPT ![c] = "failed"]
                   /\ UNCHANGED <<ranOn, reason>>
            ELSE IF Mut = "noreason"
              THEN /\ st' = [st EXCEPT ![c] = "recorded"]
                   /\ verdict' = [verdict EXCEPT ![c] = "unrun"]
                   /\ UNCHANGED <<ranOn, reason>>
            ELSE /\ st' = [st EXCEPT ![c] = "recorded"]
                 /\ verdict' = [verdict EXCEPT ![c] = "unrun"]
                 /\ reason' = [reason EXCEPT ![c] = TRUE]
                 /\ UNCHANGED ranOn
  /\ UNCHANGED <<found, plan, phase, status, prop>>

Unrunnable == \E c \in Checks : st[c] = "recorded" /\ reason[c]

\* 性質は、全ての検査が成功のときだけ検証済み（変異 unrunverified は未実行を無視する）
AllOk ==
  IF Mut = "unrunverified"
    THEN \A c \in Checks : verdict[c] \in {"ok", "unrun"}
    ELSE \A c \in Checks : verdict[c] = "ok"

Aggregate ==
  /\ phase = "running"
  /\ \A c \in Checks : st[c] # "pending"
  /\ phase' = "done"
  /\ status' = IF Mut = "nounrunnable" THEN "complete"
               ELSE IF Unrunnable THEN "stopped" ELSE "complete"
  /\ prop' = IF AllOk THEN "verified" ELSE "unconfirmed"
  /\ UNCHANGED <<found, plan, st, ranOn, verdict, reason>>

Done == phase = "done" /\ UNCHANGED vars

Next == (\E c \in Checks : RunCheck(c)) \/ Aggregate \/ Done

Spec == Init /\ [][Next]_vars

\* ---- 不変条件 ----
\* 検査は計画した adapter でしか走らない
NoCrossAdapter == \A c \in Checks : ranOn[c] \in {"none", plan[c]}
\* 実行 adapter の無い検証器では走らない
RanOnlyImplemented == \A c \in Checks : ranOn[c] = "none" \/ ranOn[c] \in Impl
\* 終わったとき、全ての検査に記録がある
AllRecorded == phase = "done" => \A c \in Checks : st[c] \in {"ran", "recorded"}
\* 準備できなかった検査は未実行
UnavailIsUnrun == \A c \in Checks : st[c] = "recorded" => verdict[c] = "unrun"
\* 準備できなかった検査は理由コードを持つ
UnavailHasReason == \A c \in Checks : st[c] = "recorded" => reason[c]
\* 準備できなかった検査があれば、状態は停止
UnavailStops == phase = "done" => (Unrunnable => status = "stopped")
\* 準備できなかった検査があれば、性質は検証済みにならない
UnavailNotVerified == phase = "done" => (Unrunnable => prop # "verified")

\* ---- 証人（破れる＝その状態に届く道がある） ----
W_Unavail  == ~(\E c \in Checks : st[c] = "recorded")
W_Ran      == ~(\E c \in Checks : st[c] = "ran")
W_Stop     == status # "stopped"
W_Complete == status # "complete"
W_Verified == prop # "verified"
W_NotImplFound == ~(\E c \in Checks : st[c] = "recorded" /\ found[plan[c]] /\ plan[c] \notin Impl)
====
