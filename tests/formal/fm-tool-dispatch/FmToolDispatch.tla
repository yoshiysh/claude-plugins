---- MODULE FmToolDispatch ----
\* fm-run の検査ごとの検証器の割り当てと、検証器が無いときの未実行の記録（#340）。
\* run-checks は、検査の adapter の検証器を準備し、準備できなければ実行せず `未実行` と理由を記録する。
\* 別の adapter に黙って流さず、記録を落とさず、性質を `検証済み` にせず、状態を `停止` にする。
\* 入力を 1 か所変えた変異の検査は、違反が出れば成功、出なければ反例と判定の向きを入れ替える（#474）。
\* z3 で流す候補の検査（ポテンシャルの義務）は、候補が落ちても反例にせず、前提が空の証明を成功にしない（#477）。z3 の補題も前提が空なら成功にしないが、違反は反例にする。
\* コンテナで動かす道具は、始めたのに終わりの記録が無いことがある。答えにせず、その記録は有効なまま残すが再利用しない。
\* 流す前に、計画の全検査（絞り込みの対象外も）の古い記録を消し、消せなければ何も流さずに止まる（#391）。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Adapters == {"z3", "tlc", "lean", "isabelle"}
Checks   == {"c1", "c2", "c3"}
\* found は、その検査を流せる検証器があること。tlc は java と jar の両方、lean は実行環境と lean-toolchain の版の image が見つかったときだけ
\* 道具が返す終わり方: 成功の根拠つきの正常終了・違反（反例）・読めない出力（終了コードと message が合わない）・検査ごとの時間の上限・
\* 終了コード 0 で今回の証明の根拠が無い（isabelle・lean。結果が無い・古い・対象の定理を証明していない）・結論は出るが、前提が空である（z3 の候補と補題の検査だけ）・
\* 始めたのに終わりの記録が無い（コンテナで動かす道具だけ）
Outs     == {"clean", "viol", "garbled", "limit", "noproof", "vacuous", "lost"}
\* 証明器の証明の失敗は反例でない
Provers == {"isabelle", "lean"}
\* コンテナで動かす道具
Containers == {"isabelle", "lean"}
\* 変異の検査になりうるのは c3 だけ（状態数を抑える）。変異を流せる adapter は z3 と tlc
MutationAdapters == {"z3", "tlc"}

\* prev: 残してはいけない成功の記録（いまの入力と違うか、契約と食い違う）が out/checks にある。sweepFailed: 掃除に失敗したことの履歴
\* c3Mutation: c3 が、入力を 1 か所変えた変異の検査（計画の mutations[]）であること。規則外しの定数 Mut とは別
\* c2Candidate: c2 が候補の検査であること（z3 だけ。状態数を抑えるため c2 だけがなりうる）
\* c1Kept: c1 に、いまの入力と image の結果である前回の記録があるときの、その終わり方（コンテナで動かす道具だけ。状態数を抑えるため c1 だけがもつ）
VARIABLES found, plan, st, ranOn, verdict, reason, phase, status, prop, outc, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept

vars == <<found, plan, st, ranOn, verdict, reason, phase, status, prop, outc, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

IsMutation(c) == c = "c3" /\ c3Mutation
IsCandidate(c) == c = "c2" /\ c2Candidate

\* 補題かどうかは変数に持たず、変異でも候補でもない z3 の検査が、補題の終わり方もするとみなす
OutsOf(c) ==
  (IF plan[c] \in Provers THEN Outs \ {"viol"} ELSE Outs \ {"noproof"})
    \ ((IF plan[c] = "z3" /\ ~IsMutation(c) THEN {} ELSE {"vacuous"})
        \cup (IF plan[c] \in Containers THEN {} ELSE {"lost"}))

TypeOK ==
  /\ found \in [Adapters -> BOOLEAN]
  /\ plan \in [Checks -> Adapters]
  /\ st \in [Checks -> {"pending", "ran", "recorded", "dropped", "skipped", "rejected", "excluded", "reused"}]
  /\ ranOn \in [Checks -> Adapters \cup {"none"}]
  /\ verdict \in [Checks -> {"none", "ok", "unrun", "failed", "cex", "timeout"}]
  /\ outc \in [Checks -> Outs \cup {"none"}]
  /\ reason \in [Checks -> BOOLEAN]
  /\ phase \in {"sweep", "running", "done", "halted"}
  /\ status \in {"none", "complete", "stopped"}
  /\ prop \in {"none", "verified", "unconfirmed"}
  /\ prev \in [Checks -> BOOLEAN]
  /\ sweepFailed \in BOOLEAN
  /\ c3Mutation \in BOOLEAN
  /\ c3Mutation => plan["c3"] \in MutationAdapters
  /\ c2Candidate \in BOOLEAN
  /\ c2Candidate => plan["c2"] = "z3"
  /\ c1Kept \in {"none", "clean", "lost"}

Init ==
  /\ found \in [Adapters -> BOOLEAN]
  /\ plan \in [Checks -> Adapters]
  \* excluded は絞り込み（only_check_ids・adapter）の対象外。1 つは対象に入る
  /\ st \in [Checks -> {"pending", "excluded"}]
  /\ \E c \in Checks : st[c] = "pending"
  /\ prev \in [Checks -> BOOLEAN]
  /\ sweepFailed = FALSE
  /\ c3Mutation \in BOOLEAN
  /\ c3Mutation => plan["c3"] \in MutationAdapters
  /\ c2Candidate \in BOOLEAN
  /\ c2Candidate => plan["c2"] = "z3"
  /\ c1Kept \in {"none", "clean", "lost"}
  /\ c1Kept # "none" => plan["c1"] \in Containers /\ st["c1"] = "pending" /\ ~prev["c1"]
  /\ ranOn = [c \in Checks |-> "none"]
  /\ verdict = [c \in Checks |-> "none"]
  /\ outc = [c \in Checks |-> "none"]
  /\ reason = [c \in Checks |-> FALSE]
  /\ phase = "sweep"
  /\ status = "none"
  /\ prop = "none"

\* 流す前の掃除。変異 sweeptarget は絞り込みの対象の検査だけを掃除する
Sweep ==
  /\ phase = "sweep"
  /\ prev' = [c \in Checks |-> Mut = "sweeptarget" /\ prev[c] /\ st[c] = "excluded"]
  /\ phase' = "running"
  /\ UNCHANGED <<found, plan, st, ranOn, verdict, reason, status, prop, outc, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

\* 消せない・ロックを取れない。何も流さずに止まる。変異 sweepcontinue は記録を残したまま流す
SweepFail ==
  /\ phase = "sweep" /\ \E c \in Checks : prev[c]
  /\ sweepFailed' = TRUE
  /\ IF Mut = "sweepcontinue"
       THEN phase' = "running" /\ UNCHANGED <<status, prop>>
       ELSE phase' = "halted" /\ status' = "stopped" /\ prop' = "unconfirmed"
  /\ UNCHANGED <<found, plan, st, ranOn, verdict, reason, outc, prev, c3Mutation, c2Candidate, c1Kept>>

\* 正常と違反の判定の向きを入れ替えるのは変異の検査だけ。変異 mutclean は入れ替えず、flipall は変異でない検査まで入れ替える
Flipped(c) == IF Mut = "mutclean" THEN FALSE
              ELSE IF Mut = "flipall" THEN TRUE
              ELSE IsMutation(c)

\* 道具の終わり方から検査の判定を決める。変異 garbledok・limitok・exitok・lostok は、読めない出力・時間切れ・終了コードだけの正常終了・終わりの記録の無い実行を成功にする。
\* 候補の検査の違反は、候補が帰納的でないことしか言わないので失敗にする。変異 candcex は反例にし、vacuousok は空の前提を成功にする
Judge(c, o) ==
  IF o = "clean" THEN (IF Flipped(c) THEN "cex" ELSE "ok")
  ELSE IF o = "viol" THEN (IF Flipped(c) THEN "ok"
                          ELSE IF IsCandidate(c) /\ Mut # "candcex" THEN "failed" ELSE "cex")
  ELSE IF o = "garbled" THEN (IF Mut = "garbledok" THEN "ok" ELSE "failed")
  ELSE IF o = "noproof" THEN (IF Mut = "exitok" THEN "ok" ELSE "failed")
  ELSE IF o = "lost" THEN (IF Mut = "lostok" THEN "ok" ELSE "failed")
  ELSE IF o = "vacuous" THEN (IF Mut = "vacuousok" THEN "ok" ELSE "failed")
  ELSE (IF Mut = "limitok" THEN "ok" ELSE "timeout")

RunWith(c, o) ==
  /\ phase = "running" /\ st[c] = "pending"
  /\ o \in OutsOf(c)
  /\ IF found[plan[c]]
       THEN /\ st' = [st EXCEPT ![c] = "ran"]
            /\ ranOn' = [ranOn EXCEPT ![c] = plan[c]]
            /\ outc' = [outc EXCEPT ![c] = o]
            /\ verdict' = [verdict EXCEPT ![c] = Judge(c, o)]
            /\ reason' = reason
       ELSE IF Mut = "fallback"
              \* 別の adapter（z3）へ黙って流す
              THEN /\ st' = [st EXCEPT ![c] = "ran"]
                   /\ ranOn' = [ranOn EXCEPT ![c] = "z3"]
                   /\ outc' = [outc EXCEPT ![c] = "clean"]
                   /\ verdict' = [verdict EXCEPT ![c] = "ok"]
                   /\ reason' = reason
            ELSE IF Mut = "droprecord"
              \* 記録を書かない
              THEN /\ st' = [st EXCEPT ![c] = "dropped"]
                   /\ UNCHANGED <<ranOn, verdict, reason, outc>>
            ELSE IF Mut = "asfailure"
              \* 実行失敗として数える（理由も残さない）
              THEN /\ st' = [st EXCEPT ![c] = "recorded"]
                   /\ verdict' = [verdict EXCEPT ![c] = "failed"]
                   /\ UNCHANGED <<ranOn, reason, outc>>
            ELSE IF Mut = "noreason"
              THEN /\ st' = [st EXCEPT ![c] = "recorded"]
                   /\ verdict' = [verdict EXCEPT ![c] = "unrun"]
                   /\ UNCHANGED <<ranOn, reason, outc>>
            ELSE /\ st' = [st EXCEPT ![c] = "recorded"]
                 /\ verdict' = [verdict EXCEPT ![c] = "unrun"]
                 /\ reason' = [reason EXCEPT ![c] = TRUE]
                 /\ UNCHANGED <<ranOn, outc>>
  /\ UNCHANGED <<found, plan, phase, status, prop, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

\* 入力を読めない・準備できない（TLC の .cfg が無い、lean の入力が契約と食い違う、isabelle の作業場所を作れないなど）検査は、記録を書かず skipped に入る。
\* 検証器の有無を見る前に決まるものがあるので、検証器を使えることを前提にしない。
\* 判定は付かない（未確認）ので、性質は検証済みにならず、状態は停止。変異 skipok は skipped に成功を付ける
Skip(c) ==
  /\ phase = "running" /\ st[c] = "pending"
  /\ st' = [st EXCEPT ![c] = "skipped"]
  /\ verdict' = [verdict EXCEPT ![c] = IF Mut = "skipok" THEN "ok" ELSE "none"]
  /\ UNCHANGED <<found, plan, ranOn, reason, phase, status, prop, outc, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

\* isabelle の入力を拒んだ検査（対象との食い違い・許可していない書き方）は、走らせずに未実行と結果の内訳を記録する。変異 rejectok は成功にする
Reject(c) ==
  /\ phase = "running" /\ st[c] = "pending" /\ found[plan[c]] /\ plan[c] = "isabelle"
  /\ st' = [st EXCEPT ![c] = "rejected"]
  /\ verdict' = [verdict EXCEPT ![c] = IF Mut = "rejectok" THEN "ok" ELSE "unrun"]
  /\ UNCHANGED <<found, plan, ranOn, reason, phase, status, prop, outc, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

\* 有効な前回の記録を再利用し、流さない。終わりの記録が無かった実行は入力だけでは決まらないので、再利用せずに流し直す。
\* 変異 reuselost は再利用する
Reuse(c) ==
  /\ phase = "running" /\ st[c] = "pending" /\ c = "c1"
  /\ c1Kept \in (IF Mut = "reuselost" THEN {"clean", "lost"} ELSE {"clean"})
  /\ st' = [st EXCEPT ![c] = "reused"]
  /\ outc' = [outc EXCEPT ![c] = c1Kept]
  /\ verdict' = [verdict EXCEPT ![c] = Judge(c, c1Kept)]
  /\ UNCHANGED <<found, plan, ranOn, reason, phase, status, prop, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

RunCheck(c) == (\E o \in Outs : RunWith(c, o)) \/ Skip(c) \/ Reject(c) \/ Reuse(c)

Unrunnable == \E c \in Checks : st[c] = "recorded" /\ reason[c]

\* 集約が読む判定。この run で判定が付かない検査は、out/checks に残る記録を読む
Eff(c) == IF verdict[c] = "none" /\ prev[c] THEN "ok" ELSE verdict[c]

\* 性質は、全ての検査が成功のときだけ検証済み（変異 unrunverified は未実行を、norecordverified は記録の無い検査を無視する。
\* trustgiven は渡された成功を信じ、記録の成功でない判定を足さない）
AllOk ==
  IF Mut = "unrunverified"
    THEN \A c \in Checks : Eff(c) \in {"ok", "unrun"}
    ELSE IF Mut = "norecordverified"
    THEN \A c \in Checks : Eff(c) \in {"ok", "none"}
    ELSE IF Mut = "trustgiven"
    THEN \A c \in Checks : Eff(c) # "none"
    ELSE \A c \in Checks : Eff(c) = "ok"

Aggregate ==
  /\ phase = "running"
  /\ \A c \in Checks : st[c] # "pending"
  /\ phase' = "done"
  \* 成功でない性質があれば停止（SP-FORMALMETHOD-015）。変異 nofailstop は未実行の記録だけを見る
  /\ status' = IF Mut = "nounrunnable" THEN "complete"
               ELSE IF Mut = "nofailstop" THEN (IF Unrunnable THEN "stopped" ELSE "complete")
               ELSE IF Unrunnable \/ ~AllOk THEN "stopped" ELSE "complete"
  /\ prop' = IF AllOk THEN "verified" ELSE "unconfirmed"
  /\ UNCHANGED <<found, plan, st, ranOn, verdict, reason, outc, prev, sweepFailed, c3Mutation, c2Candidate, c1Kept>>

Done == phase \in {"done", "halted"} /\ UNCHANGED vars

Next == Sweep \/ SweepFail \/ (\E c \in Checks : RunCheck(c)) \/ Aggregate \/ Done

Spec == Init /\ [][Next]_vars

\* ---- 不変条件 ----
\* 検査は計画した adapter でしか走らない
NoCrossAdapter == \A c \in Checks : ranOn[c] \in {"none", plan[c]}
\* 終わったとき、対象の全ての検査に記録か飛ばした理由がある
AllRecorded == phase = "done" => \A c \in Checks : st[c] \in {"ran", "recorded", "skipped", "rejected", "excluded", "reused"}
\* 準備できなかった検査は未実行
UnavailIsUnrun == \A c \in Checks : st[c] = "recorded" => verdict[c] = "unrun"
\* 準備できなかった検査は理由コードを持つ
UnavailHasReason == \A c \in Checks : st[c] = "recorded" => reason[c]
\* 準備できなかった検査があれば、状態は停止
UnavailStops == phase = "done" => (Unrunnable => status = "stopped")
\* 準備できなかった検査があれば、性質は検証済みにならない
UnavailNotVerified == phase = "done" => (Unrunnable => prop # "verified")

\* 道具が読めない出力を返した検査は成功にしない（終了コードと message の両方が合うときだけ成功）
GarbledNotOk == \A c \in Checks : verdict[c] = "ok" => outc[c] # "garbled"
\* 検査ごとの時間の上限に達した検査は成功にしない
LimitNotOk == \A c \in Checks : verdict[c] = "ok" => outc[c] # "limit"
\* 終了コード 0 でも、今回の証明の根拠が無い検査は成功にしない
NoProofNotOk == \A c \in Checks : verdict[c] = "ok" => outc[c] # "noproof"
\* 始めたのに終わりの記録が無い検査は成功にしない
LostNotOk == \A c \in Checks : verdict[c] = "ok" => outc[c] # "lost"
\* 終わりの記録が無かった実行の記録は再利用しない
LostNotReused == \A c \in Checks : st[c] = "reused" => outc[c] # "lost"
\* 判定の向き（両向き）。成功になるのは、変異の検査では違反が出たときだけ、変異でない検査では違反が出ていないときだけ
VerdictPolarity == \A c \in Checks : verdict[c] = "ok" => (IsMutation(c) <=> outc[c] = "viol")
\* 候補の検査は反例にならない（候補が落ちても、上界が偽だとは言えない）
CandidateNotCex == \A c \in Checks : IsCandidate(c) => verdict[c] # "cex"
\* 前提が空の検査は成功にしない
VacuousNotOk == \A c \in Checks : verdict[c] = "ok" => outc[c] # "vacuous"
\* 入力を拒んだ検査は未実行
RejectIsUnrun == \A c \in Checks : st[c] = "rejected" => verdict[c] = "unrun"

\* 成功でない性質があれば、状態は停止
NotOkStops == phase = "done" => (prop # "verified" => status = "stopped")
\* 飛ばした検査は判定を持たない
SkipNoVerdict == \A c \in Checks : st[c] = "skipped" => verdict[c] = "none"
\* 検証済みは、この run で得た成功（有効な記録の再利用を含む）だけから出す（残った古い成功を数えない）
StaleNotVerified == prop = "verified" => \A c \in Checks : verdict[c] = "ok"
\* 掃除に失敗したら、検査を 1 つも処理せずに停止し、性質は未確認
SweepFailHalts ==
  sweepFailed => /\ phase = "halted" /\ status = "stopped" /\ prop = "unconfirmed"
                 /\ \A c \in Checks : st[c] \in {"pending", "excluded"}

\* ---- 証人（破れる＝その状態に届く道がある） ----
W_Unavail  == ~(\E c \in Checks : st[c] = "recorded")
W_Ran      == ~(\E c \in Checks : st[c] = "ran")
W_Stop     == ~(phase = "done" /\ status = "stopped")
W_Complete == status # "complete"
W_Verified == prop # "verified"
W_TlcRan   == ~(\E c \in Checks : st[c] = "ran" /\ ranOn[c] = "tlc")
W_Viol     == ~(\E c \in Checks : outc[c] = "viol" /\ verdict[c] = "cex")
\* tlc の変異を検出して検証済みになる道と、検出できずに反例になって終わる道
W_MutationDetected == ~(c3Mutation /\ ranOn["c3"] = "tlc" /\ outc["c3"] = "viol" /\ verdict["c3"] = "ok" /\ prop = "verified")
W_MutationMissed   == ~(c3Mutation /\ ranOn["c3"] = "tlc" /\ outc["c3"] = "clean" /\ verdict["c3"] = "cex" /\ phase = "done")
\* 候補を証明して検証済みになる道と、候補が落ちて・前提が空で、失敗になって止まる道
W_CandidateProved  == ~(c2Candidate /\ outc["c2"] = "clean" /\ verdict["c2"] = "ok" /\ prop = "verified")
W_CandidateFailed  == ~(c2Candidate /\ outc["c2"] = "viol" /\ verdict["c2"] = "failed" /\ phase = "done" /\ status = "stopped")
W_CandidateVacuous == ~(c2Candidate /\ outc["c2"] = "vacuous" /\ verdict["c2"] = "failed" /\ phase = "done" /\ status = "stopped")
\* 補題の前提が空で失敗になって止まる道と、補題に反する値が反例になって止まる道
W_LemmaVacuous == ~(\E c \in Checks : ~IsCandidate(c) /\ outc[c] = "vacuous" /\ verdict[c] = "failed" /\ phase = "done" /\ status = "stopped")
W_LemmaRefuted == ~(\E c \in Checks : ranOn[c] = "z3" /\ outc[c] = "viol" /\ verdict[c] = "cex" /\ phase = "done" /\ status = "stopped")
W_Garbled  == ~(\E c \in Checks : verdict[c] = "failed")
\* 終わりの記録が無く失敗になって止まる道、その記録を流し直して検証済みになる道、成功の記録を再利用して検証済みになる道
W_Lost      == ~(\E c \in Checks : st[c] = "ran" /\ outc[c] = "lost" /\ verdict[c] = "failed" /\ phase = "done" /\ status = "stopped")
W_LostRerun == ~(c1Kept = "lost" /\ st["c1"] = "ran" /\ prop = "verified")
W_Reused    == ~(st["c1"] = "reused" /\ prop = "verified")
W_Limit    == ~(\E c \in Checks : verdict[c] = "timeout")
W_Skip     == ~(\E c \in Checks : st[c] = "skipped")
W_IsabelleSkip == ~(\E c \in Checks : st[c] = "skipped" /\ plan[c] = "isabelle")
W_IsabelleProved == ~(\E c \in Checks : ranOn[c] = "isabelle" /\ verdict[c] = "ok")
W_LeanProved == ~(\E c \in Checks : ranOn[c] = "lean" /\ verdict[c] = "ok")
W_NoProof  == ~(\E c \in Checks : outc[c] = "noproof")
W_Reject   == ~(\E c \in Checks : st[c] = "rejected")
W_Halted   == phase # "halted"
W_ExcludedDone == ~(phase = "done" /\ \E c \in Checks : st[c] = "excluded")
====
