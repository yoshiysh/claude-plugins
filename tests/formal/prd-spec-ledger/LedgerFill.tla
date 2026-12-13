---- MODULE LedgerFill ----
\* 性質 1: 台帳を埋める輪（段 5・8 の 1 回の監査）は有限回で「埋まる」か「減らずに止まる」で終わる（#392 の設計 B4）。
\* 監査役は渡された空きのうち任意の部分を checked_items に挙げる（正直さはモデルの外）。記録の後に空きが残れば、
\* 残りだけを渡し直す（cover<k>）。空きが減らなければ止まり、渡し直しは MAX_CHECK_REWORK 回までにする。
\* 定数 Mut は規則を外す変異（none が正しいモデル）。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Items == {"i1", "i2", "i3"}
MaxRework == 3

VARIABLES gaps, k, phase
vars == <<gaps, k, phase>>

Init ==
  /\ gaps \in SUBSET Items
  /\ k = 0
  /\ phase = "audit"

\* 監査役を空きに当てて記録する（k 回目。0 が最初の監査、1 以上が cover<k>）。
Audit ==
  /\ phase = "audit"
  /\ \E c \in SUBSET gaps :
       LET left == gaps \ c IN
       /\ gaps' = left
       /\ k' = IF Mut = "nostop" THEN (k + 1) % (MaxRework + 2) ELSE k + 1
       /\ phase' =
            IF left = {} /\ Mut # "fillearly" THEN "filled"
            ELSE IF Mut = "fillearly" /\ Cardinality(left) < Cardinality(gaps) THEN "filled"
            ELSE IF Mut # "nostop" /\ Cardinality(left) >= Cardinality(gaps) THEN "stuck"
            ELSE IF Mut # "nostop" /\ k >= MaxRework THEN "stuck"
            ELSE "audit"

Next == Audit \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK == gaps \subseteq Items /\ k \in 0..(MaxRework + 1) /\ phase \in {"audit", "filled", "stuck"}
\* 埋まったと言うのは空きが 0 のときだけ。止まるのは空きが残るときだけ。
FilledMeansNoGaps == phase = "filled" => gaps = {}
StuckHasGaps == phase = "stuck" => gaps # {}
\* 渡し直しは MAX_CHECK_REWORK 回まで（最初の監査を含めて MaxRework + 1 回）。
ReworkBounded == k <= MaxRework + 1
\* 輪は必ず終わる。
Terminates == <>(phase \in {"filled", "stuck"})

\* 証人
W_Filled == phase # "filled"
W_Stuck == phase # "stuck"
W_FilledAfterCover == ~(phase = "filled" /\ k >= 2)
====
