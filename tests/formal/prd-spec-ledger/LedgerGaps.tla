---- MODULE LedgerGaps ----
\* 性質 2: digest が変わった（項目, 役）と --reread の（項目, 役）は、記録の前に必ず空きになる。関係の無い項目は空きにならない（#392 の設計 B2・B3）。
\* 項目の監査 digest = 自身の本文と trace（ver）＋本文が名指す項目（1 hop）の版＋trace が引く裁定の値と verdict（gv）。
\* changed は設計が「読み直すべき」とする項目の正本（編集した項目・それを名指す項目・引いた裁定を変えた項目）で、digest の計算とは別に持つ。
EXTENDS Naturals, FiniteSets

CONSTANT Mut

Items == {"a", "b", "c"}
Roles == {"im", "gr"}
Rows == Items \X Roles
\* b の本文は a を名指す（1 hop）。c の trace は裁定 g を引く。
Refs == [i \in Items |-> IF i = "b" THEN {"a"} ELSE {}]
Cites == {"c"}
MaxVer == 1
MaxRound == 3
None == [d |-> <<>>, rd |-> 0]

VARIABLES ver, gv, row, n, reread, changed
vars == <<ver, gv, row, n, reread, changed>>

Digest(i) ==
  CASE Mut = "global" -> <<ver, gv>>
    [] OTHER ->
       << ver[i],
          IF Mut = "nohop" THEN <<>> ELSE [j \in Refs[i] |-> ver[j]],
          IF i \in Cites /\ Mut # "noground" THEN gv ELSE 99 >>

Recorded(x) == row[x] # None
Gap(x) ==
  \/ ~Recorded(x)
  \/ row[x].d # Digest(x[1])
  \/ (x \in reread /\ row[x].rd < n /\ Mut # "noreread")

Init ==
  /\ ver = [i \in Items |-> 0]
  /\ gv = 0
  /\ row = [x \in Rows |-> None]
  /\ n = 1
  /\ reread = {}
  /\ changed = {}

\* writer が項目の本文か trace を書き換える。
Edit(i) ==
  /\ ver[i] < MaxVer
  /\ ver' = [ver EXCEPT ![i] = @ + 1]
  /\ changed' = changed \cup {i} \cup {j \in Items : i \in Refs[j]}
  /\ UNCHANGED <<gv, row, n, reread>>

\* 根拠の裁定の値か verdict が変わる。
EditGround ==
  /\ gv < 1
  /\ gv' = gv + 1
  /\ changed' = changed \cup Cites
  /\ UNCHANGED <<ver, row, n, reread>>

\* 前のパスの指摘の（項目, 役）を読み直しに挙げる（--reread）。
SetReread(s) ==
  /\ s \subseteq {x \in Rows : Recorded(x)}
  /\ reread' = s
  /\ UNCHANGED <<ver, gv, row, n, changed>>

\* 空きを監査役が全部読んで記録する（--record）。
Record ==
  /\ n < MaxRound
  /\ row' = [x \in Rows |-> IF Gap(x) THEN [d |-> Digest(x[1]), rd |-> n] ELSE row[x]]
  /\ n' = n + 1
  /\ reread' = {}
  /\ changed' = {}
  /\ UNCHANGED <<ver, gv>>

Next ==
  \/ \E i \in Items : Edit(i)
  \/ EditGround
  \/ \E s \in SUBSET Rows : SetReread(s)
  \/ Record
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == ver \in [Items -> 0..MaxVer] /\ gv \in 0..1 /\ n \in 1..MaxRound /\ reread \subseteq Rows /\ changed \subseteq Items
\* 読み直すべき（項目, 役）は空き。
ChangedAreGaps == \A x \in Rows : (x[1] \in changed \/ x \in reread) => Gap(x)
\* 記録した行のうち、読み直す理由の無いものは空きでない。
NoSpuriousGaps == \A x \in Rows : (Recorded(x) /\ Gap(x)) => (x[1] \in changed \/ x \in reread)

\* 証人: 1 hop だけで空きになる・裁定だけで空きになる・読み直しだけで空きになる。
W_HopGap == ~(ver["b"] = 0 /\ Recorded(<<"b", "im">>) /\ Gap(<<"b", "im">>))
W_GroundGap == ~(ver["c"] = 0 /\ Recorded(<<"c", "gr">>) /\ Gap(<<"c", "gr">>))
W_RereadGap == ~(\E x \in reread : Recorded(x) /\ row[x].d = Digest(x[1]) /\ Gap(x))
====
