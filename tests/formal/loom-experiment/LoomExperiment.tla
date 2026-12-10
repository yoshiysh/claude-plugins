---- MODULE LoomExperiment ----
\* loom の「実験で決まる問い」の流れ（docs/design/loom.md「実験で決まる問い（#330）」、plugins/loom/skills/design/references/design.md「実験で決まる問い（#330）」、plugins/loom/skills/verify/references/design.md「実験（#330）」）。
\* design が問いに種類（value・experiment）をつけて needs_input で止まる。goal の needs_input が残っていればそれを先に利用者へ返す。
\* experiment の問いだけを verify の実行役が動かし（decided か undecided）、design へ呼び直して答えにする。
\* 動かして決まらなかった問い・価値の問いは利用者が答える。実験の答えは判断ログと報告に残り、利用者は入れ直して直せる。
\* 入れ直し（--replace）は方式設計を差し戻して周を進め、前の周の答えの無い問いを閉じ、新しい周が出し直す（答え済みの問いは出し直さない）。
\* 答えにできない結果（bad）は undecided と同じに利用者へ返す（全体を拒まない）。verify の結果は周をまたいで契約に残り、前の周の結果は飛ばす。
\* verify が止まっていればその停止を先に返す。
\* Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。問いの真の種類は機械で判定できないので、
\* モデルは種類の札・結果・順序・記録の規則だけを扱う（札の誤りの限界は docs の「機械が防げない範囲」）。
EXTENDS Naturals, FiniteSets

CONSTANTS Mut

Q == 1..3
Labels == {"value", "experiment"}
Phases == {"halt", "verifying", "applied", "done"}
Sts == {"open", "answered_exp", "answered_user"}
Res == {"none", "decided", "undecided", "bad"}

VARIABLES
  phase,    \* halt（design が needs_input で止まっている）・verifying・applied（design に呼び直した直後）・done
  lab,      \* 問いの種類の札
  st,       \* 問いの状態
  res,      \* verify の実行役の結果（bad は形か登録の検査に落ちる結果）
  evid,     \* 根拠（証拠）が付いたか
  log,      \* 判断ログに載ったか
  rep,      \* 完了の報告に載るか
  queued,   \* verify へ渡した問い
  goalOpen, \* goal・方針の層の needs_input が残っているか
  goalWas,  \* 最初に goal の needs_input があったか
  cor,      \* 利用者が実験の答えを入れ直したか
  cyc,      \* 方式設計の周
  qcyc,     \* 問いを出した周
  fixed,    \* 利用者が入れ直した問い
  vhalt,    \* verify が止まっているか
  vh,       \* verify が止まった回数
  rc        \* 結果を出した周（0 は結果なし）。結果は周をまたいで残る

vars == <<phase, lab, st, res, evid, log, rep, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

TypeOK ==
  /\ phase \in Phases
  /\ lab \in [Q -> Labels] /\ st \in [Q -> Sts] /\ res \in [Q -> Res]
  /\ evid \in [Q -> BOOLEAN] /\ log \in [Q -> BOOLEAN] /\ rep \in [Q -> BOOLEAN]
  /\ queued \subseteq Q /\ goalOpen \in BOOLEAN /\ goalWas \in BOOLEAN /\ cor \in BOOLEAN
  /\ cyc \in 1..2 /\ qcyc \in [Q -> 1..2] /\ fixed \in [Q -> BOOLEAN] /\ vhalt \in BOOLEAN /\ vh \in 0..1 /\ rc \in [Q -> 0..2]

Init ==
  /\ phase = "halt"
  /\ lab \in [Q -> Labels]
  /\ st = [q \in Q |-> "open"] /\ res = [q \in Q |-> "none"]
  /\ evid = [q \in Q |-> FALSE] /\ log = [q \in Q |-> FALSE] /\ rep = [q \in Q |-> FALSE]
  /\ queued = {}
  /\ goalOpen \in BOOLEAN /\ goalWas = goalOpen /\ cor = FALSE
  /\ cyc = 1 /\ qcyc = [q \in Q |-> 1] /\ fixed = [q \in Q |-> FALSE] /\ vhalt = FALSE /\ vh = 0 /\ rc = [q \in Q |-> 0]

\* この周の問いに、この周の結果が付いているか。前の周の結果は契約に残るが、今の問いのものではない。
Fresh(q) == res[q] # "none" /\ rc[q] = qcyc[q]
StaleExists == \E q \in Q : res[q] # "none" /\ rc[q] # qcyc[q]
Candidates == {q \in Q : st[q] = "open" /\ ~Fresh(q) /\ (lab[q] = "experiment" \/ Mut = "nolabelcheck")}

\* 動かすのは experiment の札の、まだ結果の無い問いだけ。goal・verify が止まっているときはその停止を先に返す。
CallVerify ==
  /\ phase = "halt" /\ (~goalOpen \/ Mut = "goaltoexp") /\ (~vhalt \/ Mut = "calldespitehalt") /\ Candidates # {}
  /\ queued' = Candidates /\ phase' = "verifying"
  /\ UNCHANGED <<lab, st, res, evid, log, rep, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

Run(q) ==
  /\ phase = "verifying" /\ q \in queued /\ ~Fresh(q)
  /\ \E r \in {"decided", "undecided", "bad"} :
       /\ res' = [res EXCEPT ![q] = r]
       /\ rc' = [rc EXCEPT ![q] = qcyc[q]]
       /\ evid' = [evid EXCEPT ![q] = IF r = "decided" THEN (IF Mut = "noevidence" THEN FALSE ELSE TRUE) ELSE FALSE]
  /\ UNCHANGED <<phase, lab, st, log, rep, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh>>

\* verify が止まる（環境の失敗など）。止まっている間は実験の答えを入れない。
VerifyHalt ==
  /\ phase = "verifying" /\ vh = 0
  /\ phase' = "halt" /\ vhalt' = TRUE /\ vh' = 1 /\ queued' = {}
  /\ UNCHANGED <<lab, st, res, evid, log, rep, goalOpen, goalWas, cor, cyc, qcyc, fixed, rc>>

VerifyFix ==
  /\ phase = "halt" /\ vhalt
  /\ vhalt' = FALSE
  /\ UNCHANGED <<phase, lab, st, res, evid, log, rep, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vh, rc>>

Decides(q) == q \in queued /\ Fresh(q) /\ (res[q] = "decided" \/ (Mut = "undecidedasdecided" /\ res[q] = "undecided") \/ (Mut = "badasdecided" /\ res[q] = "bad"))

\* design の experiment コマンド。全ての問いのこの周の結果が出てから呼び直す。答えにできない結果（bad）は答えにせず利用者へ返す。
\* 前の周の結果は契約に残るが飛ばす。stalereject は、前の周の結果を「台帳に無い id」として全体を拒む（旧版）。loom は同じ結果で呼び直し続け、進まない。
Apply ==
  /\ phase = "verifying" /\ (\A q \in queued : Fresh(q) \/ Mut = "earlyrecall")
  /\ (~StaleExists \/ Mut # "stalereject")
  /\ st' = [q \in Q |-> IF Decides(q) THEN "answered_exp" ELSE st[q]]
  /\ log' = [q \in Q |-> IF Decides(q) /\ Mut # "nolog" THEN TRUE ELSE log[q]]
  /\ rep' = [q \in Q |-> IF Decides(q) /\ Mut # "noreport" THEN TRUE ELSE rep[q]]
  /\ phase' = "applied"
  /\ UNCHANGED <<lab, res, evid, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

\* 変異 staleapply: 結果を問いの id だけで突き合わせ、前の周の結果を今の周の問いの答えにする（周を結果の鍵に含めない版）。
\* 前の周に decided が出たまま答えにされず（verify の停止など）、入れ直しで問いが新しい周に出し直されると、古い結果が残る。
ApplyStale ==
  /\ Mut = "staleapply" /\ phase = "halt" /\ ~goalOpen /\ ~vhalt
  /\ \E q \in Q : st[q] = "open" /\ lab[q] = "experiment" /\ res[q] = "decided" /\ rc[q] # qcyc[q]
  /\ st' = [q \in Q |-> IF st[q] = "open" /\ lab[q] = "experiment" /\ res[q] = "decided" /\ rc[q] # qcyc[q] THEN "answered_exp" ELSE st[q]]
  /\ log' = [q \in Q |-> IF st[q] = "open" /\ lab[q] = "experiment" /\ res[q] = "decided" /\ rc[q] # qcyc[q] THEN TRUE ELSE log[q]]
  /\ rep' = [q \in Q |-> IF st[q] = "open" /\ lab[q] = "experiment" /\ res[q] = "decided" /\ rc[q] # qcyc[q] THEN TRUE ELSE rep[q]]
  /\ UNCHANGED <<phase, lab, res, evid, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

\* 旧版の拒否: 実装は呼び直し続ける（同じ状態に戻る）。
StaleRejectLoop ==
  /\ Mut = "stalereject" /\ phase = "verifying" /\ (\A q \in queued : Fresh(q)) /\ StaleExists
  /\ UNCHANGED vars

Settle ==
  /\ phase = "applied" /\ Mut # "nosettle"
  /\ phase' = "halt" /\ queued' = {}
  /\ UNCHANGED <<lab, st, res, evid, log, rep, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

UserAnswer(q) ==
  /\ phase = "halt" /\ st[q] = "open"
  /\ st' = [st EXCEPT ![q] = "answered_user"]
  /\ UNCHANGED <<phase, lab, res, evid, log, rep, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

UserGoal ==
  /\ phase = "halt" /\ goalOpen
  /\ goalOpen' = FALSE
  /\ UNCHANGED <<phase, lab, st, res, evid, log, rep, queued, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

\* 利用者が実験の答えを入れ直す。判断ログは履歴として残り、報告は入れ直した答えになる。方式設計が差し戻され、周が進む。
\* 前の周の答えの無い問いは閉じて、新しい周が出し直す（新しい札・結果なし）。答え済みの問いは出し直さない。
Correct(q) ==
  /\ phase = "halt" /\ st[q] = "answered_exp" /\ cyc < 2
  /\ \E nl \in [Q -> Labels] :
       /\ lab' = [r \in Q |-> IF st[r] = "open" /\ r # q /\ Mut # "staleopen" THEN nl[r] ELSE lab[r]]
       /\ qcyc' = [r \in Q |-> IF st[r] = "open" /\ r # q /\ Mut # "staleopen" THEN cyc + 1 ELSE qcyc[r]]
  /\ st' = [st EXCEPT ![q] = IF Mut = "reask" THEN "open" ELSE "answered_user"]
  /\ fixed' = [fixed EXCEPT ![q] = TRUE]
  /\ rep' = [rep EXCEPT ![q] = IF Mut = "stalereport" THEN rep[q] ELSE FALSE]
  /\ cor' = TRUE /\ cyc' = cyc + 1 /\ queued' = {}
  /\ UNCHANGED <<phase, log, goalOpen, goalWas, vhalt, vh, res, evid, rc>>

Complete ==
  /\ phase = "halt" /\ ~goalOpen /\ ~vhalt /\ (\A q \in Q : st[q] # "open" \/ Mut = "donewithopen")
  /\ phase' = "done"
  /\ UNCHANGED <<lab, st, res, evid, log, rep, queued, goalOpen, goalWas, cor, cyc, qcyc, fixed, vhalt, vh, rc>>

Stop == phase = "done" /\ UNCHANGED vars

Next ==
  \/ CallVerify \/ Apply \/ ApplyStale \/ StaleRejectLoop \/ Settle \/ UserGoal \/ VerifyHalt \/ VerifyFix \/ Complete \/ Stop
  \/ \E q \in Q : Run(q) \/ UserAnswer(q) \/ Correct(q)

Spec == Init /\ [][Next]_vars
\* verify の停止は環境の失敗で、起きるとは限らない（公平性を課さない）。
NextNoHalt ==
  \/ CallVerify \/ Apply \/ ApplyStale \/ StaleRejectLoop \/ Settle \/ UserGoal \/ VerifyFix \/ Complete \/ Stop
  \/ \E q \in Q : Run(q) \/ UserAnswer(q) \/ Correct(q)
FairSpec == Spec /\ WF_vars(NextNoHalt)

\* 不変条件。
OnlyExperimentLabel == \A q \in Q : st[q] = "answered_exp" => lab[q] = "experiment"
AnswerFromThisCycle == \A q \in Q : st[q] = "answered_exp" => rc[q] = qcyc[q]
HasEvidence == \A q \in Q : st[q] = "answered_exp" => evid[q]
OnlyDecided == \A q \in Q : st[q] = "answered_exp" => res[q] = "decided"
InLog == \A q \in Q : st[q] = "answered_exp" => log[q]
InReport == \A q \in Q : st[q] = "answered_exp" => rep[q]
ReportMatches == \A q \in Q : rep[q] => st[q] = "answered_exp"
NoEarlyRecall == phase = "applied" => \A q \in queued : Fresh(q)
GoalFirst == goalOpen => phase = "halt"
VerifyHaltFirst == vhalt => phase = "halt"
StaleClosed == \A q \in Q : st[q] = "open" => qcyc[q] = cyc
CorrectedStays == \A q \in Q : fixed[q] => st[q] = "answered_user"
DoneAllAnswered == phase = "done" => (~goalOpen /\ ~vhalt /\ \A q \in Q : st[q] # "open")

\* 活性: 公平な動作のもとで、どの道も最後は complete に届く（呼び直しが止まらない、行き止まりが無い）。
Live == <>(phase = "done")

\* 届くことの証人（正しいモデルで破れること）。
W_ExpDone == ~(phase = "done" /\ \E q \in Q : st[q] = "answered_exp")
W_UndecidedAsked == ~(phase = "done" /\ \E q \in Q : res[q] = "undecided" /\ st[q] = "answered_user")
W_ValueAsked == ~(phase = "done" /\ \E q \in Q : lab[q] = "value" /\ st[q] = "answered_user")
W_GoalFirst == ~(phase = "done" /\ goalWas)
W_Corrected == ~(phase = "done" /\ cor)
W_BadRejected == ~(phase = "done" /\ \E q \in Q : res[q] = "bad" /\ st[q] = "answered_user")
W_VerifyHalted == ~(phase = "done" /\ vh = 1)
W_StaleResultSkipped == ~(phase = "done" /\ cor /\ \E q \in Q : res[q] # "none" /\ rc[q] = 1 /\ qcyc[q] = 2)
W_ReaskedAfterFix == ~(phase = "done" /\ cor /\ \E q \in Q : qcyc[q] = 2)
====
