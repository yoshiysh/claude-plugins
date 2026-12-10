---- MODULE LoomExperiment ----
\* loom の「実験で決まる問い」の流れ（docs/design/loom.md「実験で決まる問い（#330）」、plugins/loom/skills/design/references/design.md）。
\* design が問いに種類（value・experiment）をつけて needs_input で止まる。goal の needs_input が残っていればそれを先に利用者へ返す。
\* experiment の問いだけを verify の実行役が動かし（decided か undecided）、design へ呼び直して答えにする。
\* 動かして決まらなかった問い・価値の問いは利用者が答える。実験の答えは判断ログと報告に残り、利用者は入れ直して直せる。
\* Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。問いの真の種類は機械で判定できないので、
\* モデルは種類の札・結果・順序・記録の規則だけを扱う（札の誤りの限界は docs の「機械が防げない範囲」）。
EXTENDS Naturals, FiniteSets

CONSTANTS Mut

Q == 1..2
Labels == {"value", "experiment"}
Phases == {"halt", "verifying", "applied", "done"}
Sts == {"open", "answered_exp", "answered_user"}
Res == {"none", "decided", "undecided"}

VARIABLES
  phase,    \* halt（design が needs_input で止まっている）・verifying・applied（design に呼び直した直後）・done
  lab,      \* 問いの種類の札
  st,       \* 問いの状態
  res,      \* verify の実行役の結果
  evid,     \* 根拠（証拠）が付いたか
  log,      \* 判断ログに載ったか
  rep,      \* 完了の報告に載るか
  queued,   \* verify へ渡した問い
  goalOpen, \* goal・方針の層の needs_input が残っているか
  goalWas,  \* 最初に goal の needs_input があったか
  cor       \* 利用者が実験の答えを入れ直したか

vars == <<phase, lab, st, res, evid, log, rep, queued, goalOpen, goalWas, cor>>

TypeOK ==
  /\ phase \in Phases
  /\ lab \in [Q -> Labels] /\ st \in [Q -> Sts] /\ res \in [Q -> Res]
  /\ evid \in [Q -> BOOLEAN] /\ log \in [Q -> BOOLEAN] /\ rep \in [Q -> BOOLEAN]
  /\ queued \subseteq Q /\ goalOpen \in BOOLEAN /\ goalWas \in BOOLEAN /\ cor \in BOOLEAN

Init ==
  /\ phase = "halt"
  /\ lab \in [Q -> Labels]
  /\ st = [q \in Q |-> "open"] /\ res = [q \in Q |-> "none"]
  /\ evid = [q \in Q |-> FALSE] /\ log = [q \in Q |-> FALSE] /\ rep = [q \in Q |-> FALSE]
  /\ queued = {}
  /\ goalOpen \in BOOLEAN /\ goalWas = goalOpen /\ cor = FALSE

Candidates == {q \in Q : st[q] = "open" /\ res[q] = "none" /\ (lab[q] = "experiment" \/ Mut = "nolabelcheck")}

\* 動かすのは experiment の札の、まだ結果の無い問いだけ。goal が止まっているときは goal を先に返す。
CallVerify ==
  /\ phase = "halt" /\ (~goalOpen \/ Mut = "goaltoexp") /\ Candidates # {}
  /\ queued' = Candidates /\ phase' = "verifying"
  /\ UNCHANGED <<lab, st, res, evid, log, rep, goalOpen, goalWas, cor>>

Run(q) ==
  /\ phase = "verifying" /\ q \in queued /\ res[q] = "none"
  /\ \E r \in {"decided", "undecided"} :
       /\ res' = [res EXCEPT ![q] = r]
       /\ evid' = [evid EXCEPT ![q] = IF r = "decided" THEN (IF Mut = "noevidence" THEN FALSE ELSE TRUE) ELSE FALSE]
  /\ UNCHANGED <<phase, lab, st, log, rep, queued, goalOpen, goalWas, cor>>

Decides(q) == q \in queued /\ (res[q] = "decided" \/ (Mut = "undecidedasdecided" /\ res[q] = "undecided"))

\* design の experiment コマンド。全ての問いの結果が出てから呼び直す。
Apply ==
  /\ phase = "verifying" /\ (\A q \in queued : res[q] # "none" \/ Mut = "earlyrecall")
  /\ st' = [q \in Q |-> IF Decides(q) THEN "answered_exp" ELSE st[q]]
  /\ log' = [q \in Q |-> IF Decides(q) /\ Mut # "nolog" THEN TRUE ELSE log[q]]
  /\ rep' = [q \in Q |-> IF Decides(q) /\ Mut # "noreport" THEN TRUE ELSE rep[q]]
  /\ phase' = "applied"
  /\ UNCHANGED <<lab, res, evid, queued, goalOpen, goalWas, cor>>

Settle ==
  /\ phase = "applied"
  /\ phase' = "halt" /\ queued' = {}
  /\ UNCHANGED <<lab, st, res, evid, log, rep, goalOpen, goalWas, cor>>

UserAnswer(q) ==
  /\ phase = "halt" /\ st[q] = "open"
  /\ st' = [st EXCEPT ![q] = "answered_user"]
  /\ UNCHANGED <<phase, lab, res, evid, log, rep, queued, goalOpen, goalWas, cor>>

UserGoal ==
  /\ phase = "halt" /\ goalOpen
  /\ goalOpen' = FALSE
  /\ UNCHANGED <<phase, lab, st, res, evid, log, rep, queued, goalWas, cor>>

\* 利用者が実験の答えを入れ直す（判断ログは履歴として残り、報告は入れ直した答えになる）。
Correct(q) ==
  /\ phase = "halt" /\ st[q] = "answered_exp"
  /\ st' = [st EXCEPT ![q] = "answered_user"]
  /\ rep' = [rep EXCEPT ![q] = IF Mut = "stalereport" THEN rep[q] ELSE FALSE]
  /\ cor' = TRUE
  /\ UNCHANGED <<phase, lab, res, evid, log, queued, goalOpen, goalWas>>

Complete ==
  /\ phase = "halt" /\ ~goalOpen /\ (\A q \in Q : st[q] # "open" \/ Mut = "donewithopen")
  /\ phase' = "done"
  /\ UNCHANGED <<lab, st, res, evid, log, rep, queued, goalOpen, goalWas, cor>>

Stop == phase = "done" /\ UNCHANGED vars

Next ==
  \/ CallVerify \/ Apply \/ Settle \/ UserGoal \/ Complete \/ Stop
  \/ \E q \in Q : Run(q) \/ UserAnswer(q) \/ Correct(q)

Spec == Init /\ [][Next]_vars

\* 不変条件。
OnlyExperimentLabel == \A q \in Q : st[q] = "answered_exp" => lab[q] = "experiment"
HasEvidence == \A q \in Q : st[q] = "answered_exp" => evid[q]
OnlyDecided == \A q \in Q : st[q] = "answered_exp" => res[q] = "decided"
InLog == \A q \in Q : st[q] = "answered_exp" => log[q]
InReport == \A q \in Q : st[q] = "answered_exp" => rep[q]
ReportMatches == \A q \in Q : rep[q] => st[q] = "answered_exp"
NoEarlyRecall == phase = "applied" => \A q \in queued : res[q] # "none"
GoalFirst == goalOpen => phase = "halt"
DoneAllAnswered == phase = "done" => (~goalOpen /\ \A q \in Q : st[q] # "open")

\* 届くことの証人（正しいモデルで破れること）。
W_ExpDone == ~(phase = "done" /\ \E q \in Q : st[q] = "answered_exp")
W_UndecidedAsked == ~(phase = "done" /\ \E q \in Q : res[q] = "undecided" /\ st[q] = "answered_user")
W_ValueAsked == ~(phase = "done" /\ \E q \in Q : lab[q] = "value" /\ st[q] = "answered_user")
W_GoalFirst == ~(phase = "done" /\ goalWas)
W_Corrected == ~(phase = "done" /\ cor)
====
