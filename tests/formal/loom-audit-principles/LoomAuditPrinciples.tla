---- MODULE LoomAuditPrinciples ----
\* loom/audit の「原則の索引と観点の種」の読んだ記録の形式モデル（#333）。
\* 設計は plugins/loom/skills/audit/references/design.md「原則の索引と観点の種（#333）」。
\* 計画の段で原則を読んだ記録（波ごと）→ 計画の受理（読んだ原則だけを種に挙げる）→ ファイルの段の指摘（観点の種の原則だけを挙げる）。
\* 定数 Mut は規則を 1 つ外す変異（none が正しいモデル）。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Index == {"p1", "p2"}                      \* 索引にある原則
Names == Index \cup {"ghost"}              \* ghost は索引に無い名前
Waves == 1..2

VARIABLES
  step,       \* plan か file
  wave,       \* 今の波
  cur,        \* 今の波で読んだ原則（波が替わると空になる）
  wr,         \* 波ごとに読んだ原則の履歴（空にしない。検査のための証人）
  readStep,   \* 読みが起きた段の履歴
  acc,        \* 計画が受理されたか
  accWave,    \* 受理した波
  seeds,      \* 受理した計画の観点の種
  allSeeds,   \* これまでに受理した全ての波の種（前の波の指摘は前の波の種を持つ）
  rej,        \* 読んでいない・知らない原則で計画を拒んだことがあるか
  fcited,     \* ファイルの段で受理した指摘が挙げた原則
  frcited,    \* 全文レビューで受理した指摘が挙げた原則
  outp        \* 出力の指摘に載った原則

vars == <<step, wave, cur, wr, readStep, acc, accWave, seeds, allSeeds, rej, fcited, frcited, outp>>

Init ==
  /\ step = "plan" /\ wave = 1
  /\ cur = {} /\ wr = [w \in Waves |-> {}] /\ readStep = {}
  /\ acc = FALSE /\ accWave = 0 /\ seeds = {} /\ allSeeds = {} /\ rej = FALSE
  /\ fcited = {} /\ frcited = {} /\ outp = {}

\* principle コマンド。索引にある原則の本文を返して記録する。計画の段だけ。
Read(p) ==
  /\ (step = "plan" \/ Mut = "readanystep")
  /\ (p \in Index \/ Mut = "readany")
  /\ cur' = cur \cup {p}
  /\ wr' = [wr EXCEPT ![wave] = @ \cup {p}]
  /\ readStep' = readStep \cup {step}
  /\ UNCHANGED <<step, wave, acc, accWave, seeds, allSeeds, rej, fcited, frcited, outp>>

\* 計画の提出。種に挙げた原則が今の波で読んだ記録にあれば受理し、無ければ拒む。
SubmitPlan(s) ==
  /\ step = "plan" /\ ~acc
  /\ \/ /\ (s \subseteq cur \/ Mut = "noreadcheck")
        /\ acc' = TRUE /\ accWave' = wave /\ seeds' = s /\ allSeeds' = allSeeds \cup s /\ step' = "file"
        /\ UNCHANGED rej
     \/ /\ ~(s \subseteq cur) /\ ~(Mut = "noreadcheck")
        /\ rej' = TRUE
        /\ UNCHANGED <<acc, accWave, seeds, allSeeds, step>>
  /\ UNCHANGED <<wave, cur, wr, readStep, fcited, frcited, outp>>

\* 計画をやり直す次の波へ。読んだ記録は波ごと（空にする）。
Promote ==
  /\ acc /\ wave < 2 /\ step = "file"
  /\ wave' = wave + 1 /\ step' = "plan" /\ acc' = FALSE /\ seeds' = {}
  /\ cur' = IF Mut = "noreset" THEN cur ELSE {}
  /\ UNCHANGED <<wr, readStep, accWave, allSeeds, rej, fcited, frcited, outp>>

\* ファイルの段の指摘が原則を挙げる。観点の種にある原則だけ受理する。
FileFinding(p) ==
  /\ step = "file" /\ acc
  /\ (p \in seeds \/ Mut = "findinganyname")
  /\ fcited' = fcited \cup {p}
  /\ outp' = outp \cup {p}
  /\ UNCHANGED <<step, wave, cur, wr, readStep, acc, accWave, seeds, allSeeds, rej, frcited>>

\* 全文レビューの指摘は原則を挙げられない（原則を読む段ではない）。
FullReviewFinding(p) ==
  /\ step = "file" /\ acc
  /\ Mut = "fullreviewpair"
  /\ frcited' = frcited \cup {p}
  /\ UNCHANGED <<step, wave, cur, wr, readStep, acc, accWave, seeds, allSeeds, rej, fcited, outp>>

\* 静的な写し: 指摘が挙げなければ観点の種がそのまま出力に載る。
CopySeeds ==
  /\ step = "file" /\ acc
  /\ outp' = outp \cup seeds
  /\ UNCHANGED <<step, wave, cur, wr, readStep, acc, accWave, seeds, allSeeds, rej, fcited, frcited>>

\* 出力に種にない原則を載せる（変異のときだけ）。
LeakOut ==
  /\ Mut = "outany"
  /\ step = "file" /\ acc
  /\ \E p \in Index : outp' = outp \cup {p}
  /\ UNCHANGED <<step, wave, cur, wr, readStep, acc, accWave, seeds, allSeeds, rej, fcited, frcited>>

Next ==
  \/ \E p \in Names : Read(p)
  \/ \E s \in SUBSET Names : SubmitPlan(s)
  \/ Promote
  \/ \E p \in Names : FileFinding(p)
  \/ \E p \in Names : FullReviewFinding(p)
  \/ CopySeeds
  \/ LeakOut
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ step \in {"plan", "file"} /\ wave \in Waves
  /\ cur \subseteq Names /\ seeds \subseteq Names /\ allSeeds \subseteq Names /\ outp \subseteq Names
  /\ acc \in BOOLEAN /\ rej \in BOOLEAN

\* 受理した計画の種は、受理した波で読んだ原則にある（前の波の読みでは挙げられない）。
AcceptedWereRead == acc => seeds \subseteq wr[accWave]
\* 受理した計画の種は索引にある。
AcceptedKnown == acc => seeds \subseteq Index
\* 読みが起きるのは計画の段だけ。
ReadsOnlyInPlan == readStep \subseteq {"plan"}
\* ファイルの段の指摘が挙げた原則は、受理した計画の観点の種にある。
FindingCitesSeed == fcited \subseteq allSeeds
\* 全文レビューの指摘は原則を挙げない。
FullReviewNoPair == frcited = {}
\* 出力の原則は、受理した計画の種にある（種の外は載らない）。
OutputFromSeeds == outp \subseteq allSeeds

\* 証人: 次の状態に届く道がある（破れることを確かめる）。
W_Accepted == ~(acc /\ seeds # {})
W_Rejected == ~rej
W_Replanned == ~(wave = 2 /\ acc /\ seeds # {})
W_Cited == fcited = {}
W_Copied == outp = {}
====
