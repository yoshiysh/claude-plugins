---- MODULE LoomOrder ----
\* loom の方式設計の対案の関門と、implement の単位の並び（plugins/loom/skills/design/references/design.md「方式設計の対案と不確かな単位（#331）」、
\* docs/design/loom.md「方式設計の対案と不確かな単位を先に（#331）」）。
\* 関門: 単位が 2 つ以上なら 2 案が異なること、1 つ以下なら案が無いことを満たす提出だけを受け、満たさなければ出し直しにする。
\* 並び: 依存の順を守り、準備ができた単位から、自分と推移的に依存する未実装の単位の最も高い不確かさ（eff）が高いものを選ぶ。
\*       同じなら自分の不確かさが高い方、それも同じなら id が小さい方。
\* Mut は規則を 1 つずつ外す変異の名前で、"none" が正しいモデル。
\* 抽象: 束・並列・波は無く 1 単位ずつ着手する（純関数 implOrder の貪欲な選び方と同じ。eff は依存先が着手しても変わらない）。
EXTENDS Naturals, FiniteSets

CONSTANTS Mut

N == 4
Units == 1..N

VARIABLES
  phase,    \* "arch"（関門の前）・"impl"
  gn,       \* 提出した単位の数（1..2。2 は「2 つ以上」）
  gopts,    \* 提出した案の数（0..2）
  gsame,    \* 2 案が同じ
  rejected, \* 関門が提出を 1 度でも拒んだ
  dep,      \* 単位ごとの依存先（自分より小さい id だけ）
  rk,       \* 単位ごとの不確かさ（0 low・1 medium・2 high）
  done,     \* 着手した（実装済みの）単位
  last,     \* 直前に選んだ単位（0 は無し）
  pre       \* 直前に選んだ時点の done

vars == <<phase, gn, gopts, gsame, rejected, dep, rk, done, last, pre>>

TypeOK ==
  /\ phase \in {"arch", "impl"}
  /\ gn \in 1..2 /\ gopts \in 0..2 /\ gsame \in BOOLEAN /\ rejected \in BOOLEAN
  /\ done \subseteq Units /\ last \in 0..N /\ pre \subseteq Units

Deps == {f \in [Units -> SUBSET Units] : \A v \in Units : \A d \in f[v] : d < v}

Init ==
  /\ phase = "arch"
  /\ gn \in 1..2 /\ gopts \in 0..2 /\ gsame \in BOOLEAN /\ rejected = FALSE
  /\ dep \in Deps /\ rk \in [Units -> 0..2]
  /\ done = {} /\ last = 0 /\ pre = {}

\* ---- 関門 ----
Valid == IF gn >= 2 THEN (gopts = 2 /\ ~gsame) ELSE gopts = 0

Accepts ==
  CASE Mut = "noalt"     -> TRUE
    [] Mut = "samealt"   -> IF gn >= 2 THEN gopts = 2 ELSE gopts = 0
    [] Mut = "oneunitalt" -> IF gn >= 2 THEN (gopts = 2 /\ ~gsame) ELSE TRUE
    [] OTHER             -> Valid

Gate ==
  /\ phase = "arch"
  /\ IF Accepts
       THEN /\ phase' = "impl" /\ UNCHANGED <<gn, gopts, gsame, rejected>>
       ELSE /\ rejected' = TRUE /\ UNCHANGED phase
            /\ gn' \in 1..2 /\ gopts' \in 0..2 /\ gsame' \in BOOLEAN
  /\ UNCHANGED <<dep, rk, done, last, pre>>

\* ---- 並び ----
RECURSIVE Dependents(_, _)
Dependents(u, k) ==
  IF k = 0 THEN {u}
  ELSE Dependents(u, k - 1) \cup {v \in Units : dep[v] \cap Dependents(u, k - 1) # {}}

SetMax(S) == CHOOSE m \in S : \A x \in S : x <= m

\* u と、u に推移的に依存する未実装の単位の最も高い不確かさ（d 時点の done で）
Eff(u, d) == SetMax({rk[v] : v \in Dependents(u, N) \ d})

Ready(d) == {u \in Units \ d : dep[u] \subseteq d}

Own(u) == rk[u]

\* 正しい選び方が許す単位
Best(d) ==
  LET R == Ready(d)
      E == SetMax({Eff(u, d) : u \in R})
      R1 == {u \in R : Eff(u, d) = E}
      O == SetMax({Own(u) : u \in R1})
      R2 == {u \in R1 : Own(u) = O}
  IN CHOOSE u \in R2 : \A x \in R2 : u <= x

\* 変異した選び方
Pick(d) ==
  CASE Mut = "nodeps"  -> LET P == Units \ d
                              O == SetMax({Own(u) : u \in P})
                              R2 == {u \in P : Own(u) = O}
                          IN CHOOSE u \in R2 : \A x \in R2 : u <= x
    [] Mut = "noeff"   -> LET R == Ready(d)
                              O == SetMax({Own(u) : u \in R})
                              R2 == {u \in R : Own(u) = O}
                          IN CHOOSE u \in R2 : \A x \in R2 : u <= x
    [] Mut = "lowfirst" -> LET R == Ready(d)
                               E == CHOOSE m \in {Eff(u, d) : u \in R} : \A x \in {Eff(u, d) : u \in R} : m <= x
                               R1 == {u \in R : Eff(u, d) = E}
                           IN CHOOSE u \in R1 : \A x \in R1 : u <= x
    [] Mut = "idonly"  -> LET R == Ready(d) IN CHOOSE u \in R : \A x \in R : u <= x
    [] OTHER           -> Best(d)

Start ==
  /\ phase = "impl" /\ done # Units
  /\ \/ Mut = "nodeps"
     \/ Ready(done) # {}
  /\ LET u == Pick(done) IN
       /\ done' = done \cup {u} /\ last' = u /\ pre' = done
  /\ UNCHANGED <<phase, gn, gopts, gsame, rejected, dep, rk>>

Finished == phase = "impl" /\ done = Units /\ UNCHANGED vars

Next == Gate \/ Start \/ Finished

Spec == Init /\ [][Next]_vars

\* ---- 不変条件 ----
\* 受理した方式設計は関門を満たす
GateOK == phase = "impl" => Valid

\* 着手した単位の依存先は全て着手済み
DepsOK == \A u \in done : dep[u] \subseteq done

\* 選んだ単位は、その時点で準備ができた単位の中で eff・自分の不確かさ・id の順に最良
GreedyOK ==
  last # 0 =>
    /\ last \in Ready(pre)
    /\ \A v \in Ready(pre) :
         \/ Eff(v, pre) < Eff(last, pre)
         \/ /\ Eff(v, pre) = Eff(last, pre)
            /\ \/ Own(v) < Own(last)
               \/ /\ Own(v) = Own(last) /\ last <= v

\* ---- 証人（正しいモデルで破れる = その状態に届く）----
W_Rejected == ~rejected
W_AcceptedMany == ~(phase = "impl" /\ gn = 2)
W_AcceptedOne == ~(phase = "impl" /\ gn = 1)
W_Reordered == ~(last # 0 /\ last # CHOOSE u \in Ready(pre) : \A x \in Ready(pre) : u <= x)
W_Pulled == ~(last # 0 /\ \E v \in Ready(pre) : Own(v) > Own(last))
W_AllDone == ~(done = Units)
====
