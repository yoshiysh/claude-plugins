---- MODULE LoomNumeric ----
\* loom の playbook の、数値の基準の流れ（plugins/loom/skills/verify/references/design.md「段の実装の後の実行」）。
\* impl の手 4 の full が今の実装を測り、未達・悪化は差し戻し、判断不能は開示つきで完了する。
\* 今の実装の行が無ければ手は確定せず、確定した後に実装が変われば確定済みとみなさない。
\* Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。
EXTENDS Naturals

CONSTANTS Mut

MaxImpl == 3
Verdicts == {"improved", "nodiff", "regressed", "inconclusive"}

VARIABLES
  phase,    \* "impl"・"complete"・"blocked"
  impl,     \* 実装の鍵（差し戻しか、ほかの変更のたびに上がる）
  row,      \* 実装の後の測定の行 [key, v, thr, rev]（key 0 は無し）
  settled,  \* 確定した full の手 [key, row]（key は確定した時の実装。0 は無し）
  disc      \* 報告に判断不能の開示があるか

vars == <<phase, impl, row, settled, disc>>

NoRow == [key |-> 0, v |-> "nodiff", thr |-> "met", rev |-> "sound"]
Rows == [key : 0..MaxImpl, v : Verdicts, thr : {"met", "failed"}, rev : {"sound", "unsound"}]

TypeOK ==
  /\ phase \in {"impl", "complete", "blocked"}
  /\ impl \in 1..MaxImpl
  /\ row \in Rows
  /\ settled \in [key : 0..MaxImpl, row : Rows]
  /\ disc \in BOOLEAN

Init ==
  /\ phase = "impl" /\ impl = 1
  /\ row = NoRow /\ settled = [key |-> 0, row |-> NoRow]
  /\ disc = FALSE

\* 吟味が sound でない行は判断不能と同じに扱う。
Inconc(r) == r.v = "inconclusive" \/ r.rev = "unsound"
Failed(r) == r.thr = "failed" \/ r.v = "regressed"

\* 未達・悪化の行は、同じ実装のまま測り直せる。
RunAfter ==
  /\ phase = "impl" /\ (row.key # impl \/ Failed(row))
  /\ \E v \in Verdicts, th \in {"met", "failed"}, r \in {"sound", "unsound"} :
       row' = [key |-> impl, v |-> v, thr |-> th, rev |-> r]
  /\ UNCHANGED <<phase, impl, settled, disc>>

RowKeyOK == IF Mut = "norowkey" THEN row.key # 0 ELSE row.key = impl

Settle ==
  /\ phase = "impl" /\ settled.key # impl /\ RowKeyOK
  /\ settled' = [key |-> impl, row |-> row]
  /\ UNCHANGED <<phase, impl, row, disc>>

\* 確定した手が今も有効か。
SettledOK == settled.key # 0 /\ (Mut = "nosettledcheck" \/ settled.key = impl)

\* 未達・悪化は差し戻し、実装がやり直される（鍵が上がる）。上限では blocked。
Rework ==
  /\ phase = "impl" /\ SettledOK /\ Failed(settled.row)
  /\ IF impl < MaxImpl THEN (impl' = impl + 1 /\ UNCHANGED phase) ELSE (phase' = "blocked" /\ UNCHANGED impl)
  /\ UNCHANGED <<row, settled, disc>>

\* 差し戻しでなくても、確定の前にも後にも実装は変わりうる。
ImplChange ==
  /\ phase = "impl" /\ impl < MaxImpl
  /\ impl' = impl + 1
  /\ UNCHANGED <<phase, row, settled, disc>>

Complete ==
  /\ phase = "impl" /\ SettledOK
  /\ Mut = "noverdictcheck" \/ ~Failed(settled.row)
  /\ phase' = "complete"
  /\ disc' = (Mut # "nodisclose" /\ Inconc(settled.row))
  /\ UNCHANGED <<impl, row, settled>>

Stop == phase \in {"complete", "blocked"} /\ UNCHANGED vars

Next == RunAfter \/ Settle \/ Rework \/ ImplChange \/ Complete \/ Stop

Spec == Init /\ [][Next]_vars

\* 不変条件。
SettledRowFresh == settled.key # 0 => settled.row.key = settled.key
DoneNotFailed == phase = "complete" => ~Failed(settled.row)
DoneDisclosed == phase = "complete" => (Inconc(settled.row) => disc)
DoneSettledCurrent == phase = "complete" => settled.key = impl

\* 届くことの証人（正しいモデルで破れること）。
W_Improved == ~(phase = "complete" /\ settled.row.v = "improved" /\ settled.row.rev = "sound")
W_InconclusiveDone == ~(phase = "complete" /\ Inconc(settled.row) /\ disc)
W_ReworkDone == ~(phase = "complete" /\ impl > 1)
W_SettledStale == ~(phase = "impl" /\ settled.key # 0 /\ ~Failed(settled.row) /\ settled.key # impl)
W_Blocked == ~(phase = "blocked")
====
