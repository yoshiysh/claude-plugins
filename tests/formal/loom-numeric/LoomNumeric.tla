---- MODULE LoomNumeric ----
\* loom の数値の基準の流れ（plugins/loom/skills/verify/references/design.md「数値の判定（#329）」、docs/design/loom.md）。
\* update の設計の前に基準側の行を作り（goal の版の鍵）、判断不能なら人が受け流すまで設計へ進まない。
\* 実装の後に今の実装の鍵の行を作り、閾値に当たる・悪化は retro へ差し戻し、判断不能は人が受け流すまで complete にしない。
\* Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。create（基準側の測定なし）はモデルの外。
EXTENDS Naturals

CONSTANTS Mut

MaxImpl == 3
Verdicts == {"improved", "nodiff", "regressed", "inconclusive"}

VARIABLES
  phase,  \* "base"（設計の前）・"impl"（設計から実装の後）・"complete"・"blocked"
  gver,   \* goal の版
  impl,   \* 実装の鍵（差し戻しのたびに上がる）
  brow,   \* 基準側の行 [key, st]（key 0 は無し、st は none / sound / inconclusive）
  disB,   \* 基準側の判断不能を受け流した goal の版（0 は無し）
  arow,   \* 実装の後の行 [key, v, thr, rev]
  disA    \* 実装の後の判断不能を受け流した実装の鍵（0 は無し）

vars == <<phase, gver, impl, brow, disB, arow, disA>>

NoRow == [key |-> 0, v |-> "none", thr |-> "met", rev |-> "sound"]

TypeOK ==
  /\ phase \in {"base", "impl", "complete", "blocked"}
  /\ gver \in 1..2
  /\ impl \in 1..MaxImpl
  /\ brow.key \in 0..2 /\ brow.st \in {"none", "sound", "inconclusive"}
  /\ disB \in 0..2
  /\ arow.key \in 0..MaxImpl /\ arow.v \in Verdicts \cup {"none"} /\ arow.thr \in {"met", "failed"} /\ arow.rev \in {"sound", "unsound"}
  /\ disA \in 0..MaxImpl

Init ==
  /\ phase = "base" /\ gver = 1 /\ impl = 1
  /\ brow = [key |-> 0, st |-> "none"] /\ disB = 0
  /\ arow = NoRow /\ disA = 0

\* 吟味が sound でない行は判断不能と同じに扱う。
Inconc == arow.v = "inconclusive" \/ arow.rev = "unsound"
Failed == arow.thr = "failed" \/ arow.v = "regressed"

GoalBump ==
  /\ phase = "base" /\ gver = 1
  /\ gver' = 2
  /\ UNCHANGED <<phase, impl, brow, disB, arow, disA>>

RunBase ==
  /\ phase = "base" /\ brow.key # gver
  /\ \E s \in {"sound", "inconclusive"} : brow' = [key |-> gver, st |-> s]
  /\ UNCHANGED <<phase, gver, impl, disB, arow, disA>>

DismissB ==
  /\ phase = "base" /\ brow.key = gver /\ brow.st = "inconclusive"
  /\ disB' = gver
  /\ UNCHANGED <<phase, gver, impl, brow, arow, disA>>

BaseKeyOK == IF Mut = "nobasekey" THEN brow.key # 0 ELSE brow.key = gver
BaseStOK == IF Mut = "nobasehalt" THEN TRUE ELSE (brow.st = "sound" \/ disB = gver)

ToImpl ==
  /\ phase = "base" /\ BaseKeyOK /\ BaseStOK
  /\ phase' = "impl"
  /\ UNCHANGED <<gver, impl, brow, disB, arow, disA>>

RunAfter ==
  /\ phase = "impl" /\ arow.key # impl
  /\ \E v \in Verdicts, th \in {"met", "failed"}, r \in {"sound", "unsound"} :
       arow' = [key |-> impl, v |-> v, thr |-> th, rev |-> r]
  /\ UNCHANGED <<phase, gver, impl, brow, disB, disA>>

DismissA ==
  /\ phase = "impl" /\ arow.key = impl /\ Inconc /\ ~Failed
  /\ disA' = impl
  /\ UNCHANGED <<phase, gver, impl, brow, disB, arow>>

\* 閾値に当たる・悪化は retro へ差し戻し、実装がやり直される（鍵が上がる）。上限では blocked。
Rework ==
  /\ phase = "impl" /\ arow.key = impl /\ Failed
  /\ IF impl < MaxImpl THEN (impl' = impl + 1 /\ UNCHANGED phase) ELSE (phase' = "blocked" /\ UNCHANGED impl)
  /\ UNCHANGED <<gver, brow, disB, arow, disA>>

\* 差し戻しでなくても実装は変わる（audit の指摘の直しなど）。そのとき古い行は今の実装の行ではない。
ImplChange ==
  /\ phase = "impl" /\ impl < MaxImpl
  /\ impl' = impl + 1
  /\ UNCHANGED <<phase, gver, brow, disB, arow, disA>>

AfterKeyOK == IF Mut = "noafterkey" THEN arow.key # 0 ELSE arow.key = impl
AfterVerdictOK == IF Mut = "noverdictcheck" THEN TRUE ELSE ~Failed
AfterJudgedOK == IF Mut = "noafterhalt" THEN TRUE ELSE (~Inconc \/ disA = impl)

Complete ==
  /\ phase = "impl" /\ AfterKeyOK /\ AfterVerdictOK /\ AfterJudgedOK
  /\ phase' = "complete"
  /\ UNCHANGED <<gver, impl, brow, disB, arow, disA>>

Stop == phase \in {"complete", "blocked"} /\ UNCHANGED vars

Next == GoalBump \/ RunBase \/ DismissB \/ ToImpl \/ RunAfter \/ DismissA \/ Rework \/ ImplChange \/ Complete \/ Stop

Spec == Init /\ [][Next]_vars

\* 不変条件。
BaseKeyFresh == phase # "base" => brow.key = gver
BaseSoundOrDismissed == phase # "base" => (brow.st = "sound" \/ disB = gver)
DoneAfterFresh == phase = "complete" => arow.key = impl
DoneNotFailed == phase = "complete" => ~Failed
DoneNotUnjudged == phase = "complete" => (~Inconc \/ disA = impl)

\* 届くことの証人（正しいモデルで破れること）。
W_Improved == ~(phase = "complete" /\ arow.v = "improved" /\ arow.rev = "sound")
W_DismissedDone == ~(phase = "complete" /\ Inconc /\ disA = impl)
W_ReworkDone == ~(phase = "complete" /\ impl > 1)
W_BaseDismissed == ~(phase = "impl" /\ brow.st = "inconclusive" /\ disB = gver)
W_GoalBumped == ~(phase = "impl" /\ gver = 2)
W_Blocked == ~(phase = "blocked")
====
