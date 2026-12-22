---- MODULE LoomUnresolved ----
\* 未解決事項の遷移と停滞（docs/design/loom-playbook.md「未解決事項と完了」の T1〜T9・R1〜R5・F1〜F5）。
\* 事項は親 P、その子 C1・C2、独立な I。driver は 1 手ずつ進める。Mut は規則を 1 つ外す変異の名前で、"none" が正しいモデル。
\* 予算切れ（Exhaust）は起き得るが公平性を置かない。予算で止まることを、進行の根拠に数えないため。
EXTENDS Naturals, FiniteSets

CONSTANTS Mut, MaxChg, MaxPause, Kids, TwoMeans, HoldItems

Items == {"P", "I"} \cup Kids
Premises == {"x", "j", "y"}   \* j は自律判断で決める前提
Prem == [i \in Items |-> CASE i = "C2" -> "j" [] i = "I" -> "y" [] OTHER -> "x"]
MeansOf(i) == IF i = "P" THEN {"m1", "split"} ELSE IF i \in TwoMeans THEN {"m1", "m2"} ELSE {"m1"}
MaxCex == 2
MaxRounds == 2                \* 同じ手段の周の上限（「手段を変える」）
ASSUME Kids # {} /\ Kids \subseteq {"C1", "C2"}
ASSUME TwoMeans \subseteq Items \ {"P"} /\ HoldItems \subseteq Items \cap {"C1", "I"}   \* C1 は承認待ち、I は証拠の不足で保留になり得る
NoRun == [i |-> "none"]
Polling == [i |-> "poll"]     \* 保留の事項を選び直しただけの手
Done == {"solved", "cond"}

VARIABLES
  st,       \* 事項の状態: open（未解決）・split（分解済み）・hold（保留）・solved（解決）・cond（条件付き）
  means,    \* 今の手段。使える手段が無ければ "none"
  used,     \* 打ち切った手段と、そのときの前提の版
  failed,   \* 失敗した試行の状態（手段・前提の版・根拠にした反例）
  cex,      \* 見つかっている反例の数
  evid,     \* 解決の証拠が確かめた前提の版
  bySplit,  \* P を子で解決しようとしている（子が必須の事項に入る）
  judge,    \* j の決め方: none・self（自律判断）・user（利用者の訂正）
  ver,      \* 前提の版
  got,      \* 足りないものが揃った事項
  running,  \* 始めて結果の出ていない試行
  run,      \* run・limit・needs・blocked・unmet・complete
  chg, pauses

Attempting == running \notin {NoRun, Polling}

vars == <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, running, run, chg, pauses>>

ViewAt(i, m, w) == IF m = "split" THEN <<w["x"], w["j"]>> ELSE <<w[Prem[i]]>>
View(i, m) == ViewAt(i, m, ver)
Avail(i, u, w) == {m \in MeansOf(i) : <<m, ViewAt(i, m, w)>> \notin u}
Pick(i, u, w) == IF Avail(i, u, w) = {} THEN {"none"} ELSE Avail(i, u, w)
Sig(i) == [m |-> means[i], v |-> View(i, means[i]), c |-> cex[i]]
Rounds(i) == Cardinality({s \in failed[i] : s.m = means[i] /\ s.v = View(i, means[i])})
\* R3。変異 retry は同じ状態の照合を外す。
Spent(i) == \/ Rounds(i) >= MaxRounds
            \/ Mut # "retry" /\ Sig(i) \in failed[i]

Basis(i) == {Prem[i]} \cup (IF i = "P" /\ bySplit THEN {Prem[k] : k \in Kids} ELSE {})
Snap(i) == {<<p, ver[p]>> : p \in Basis(i)}
SelfJudged(i) == "j" \in Basis(i) /\ judge = "self"

Live(i) == i \notin Kids \/ bySplit
Required == {i \in Items : Live(i)}
KidsDone == \A k \in Kids : st[k] \in Done
AllDone == \A i \in Required : st[i] \in Done
Ready(i) == Live(i) /\ \/ st[i] = "open" /\ means[i] # "none"
                       \/ i = "P" /\ st["P"] = "split" /\ KidsDone
Idle == run = "run" /\ running = NoRun

Init ==
  /\ st = [i \in Items |-> "open"]
  /\ means \in {f \in [Items -> {"m1", "split"}] : \A i \in Items : i # "P" => f[i] = "m1"}
  /\ used = [i \in Items |-> {}]
  /\ failed = [i \in Items |-> {}]
  /\ cex = [i \in Items |-> 0]
  /\ evid = [i \in Items |-> {}]
  /\ bySplit = FALSE
  /\ judge = "none"
  /\ ver = [p \in Premises |-> 0]
  /\ got = {}
  /\ running = NoRun
  /\ run = "run"
  /\ chg = 0 /\ pauses = 0

\* T1。子の解決は、依る版が変わっていなければ分け直しても残る。
Split ==
  /\ Idle /\ st["P"] = "open" /\ means["P"] = "split" /\ ~Spent("P")
  /\ st' = [st EXCEPT !["P"] = "split"]
  /\ bySplit' = TRUE
  /\ UNCHANGED <<means, used, failed, cex, evid, judge, ver, got, running, run, chg, pauses>>

\* T2。C2 は値の判断が要る。決めただけでは解決しない。
Decide(i) ==
  /\ Idle /\ i = "C2" /\ Live(i) /\ st[i] = "open" /\ means[i] # "none" /\ judge = "none"
  /\ judge' = "self"
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, ver, got, running, run, chg, pauses>>

\* 試行を始める。P が分解済みなら、子の合計でなく親の基準を確かめる試行（R5）。
Start(i) ==
  /\ Idle /\ Ready(i) /\ ~Spent(i)
  /\ st[i] = "open" => means[i] # "split"
  /\ i = "C2" => judge # "none"
  /\ running' = [i |-> i, sig |-> Sig(i), snap |-> Snap(i)]
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, run, chg, pauses>>

\* 試行の途中で依る版が変わったら、結果を使わない。
Current == running.snap = Snap(running.i) \/ Mut = "stalepass"

\* T5・T6
Pass ==
  LET i == running.i IN
  /\ st' = [st EXCEPT ![i] = IF SelfJudged(i) /\ Mut # "plain" THEN "cond" ELSE "solved"]
  /\ evid' = [evid EXCEPT ![i] = running.snap]
  /\ UNCHANGED <<means, used, failed, cex, bySplit>>

\* T3。親の確認が落ちたら T9（新しい反例）で P を未解決に戻し、この分け方を打ち切る。
Fail ==
  LET i == running.i IN
  /\ failed' = [failed EXCEPT ![i] = @ \cup {running.sig}]
  /\ \E c \in {cex[i], cex[i] + 1} : c \in 1..MaxCex /\ cex' = [cex EXCEPT ![i] = c]
  /\ IF st[i] = "split"
     THEN /\ st' = [st EXCEPT ![i] = "open"]
          /\ bySplit' = FALSE
          /\ used' = [used EXCEPT ![i] = @ \cup {<<"split", View(i, "split")>>}]
          /\ \E m \in Pick(i, used'[i], ver) : means' = [means EXCEPT ![i] = m]
     ELSE UNCHANGED <<st, bySplit, used, means>>
  /\ UNCHANGED evid

Finish ==
  /\ run = "run" /\ running # NoRun
  /\ running' = NoRun
  /\ IF Attempting /\ Current THEN Pass \/ Fail ELSE UNCHANGED <<st, means, used, failed, cex, evid, bySplit>>
  /\ UNCHANGED <<judge, ver, got, run, chg, pauses>>

\* T4。打ち切った手段へは、依る版が変わらない限り戻らない（F2）。変異 reuse は使い終えた記録を残さない。
Cut(i) ==
  /\ Idle /\ Live(i) /\ st[i] = "open" /\ means[i] # "none" /\ Spent(i)
  /\ LET now == used[i] \cup {<<means[i], View(i, means[i])>>} IN
     /\ used' = IF Mut = "reuse" THEN used ELSE [used EXCEPT ![i] = now]
     /\ \E m \in Pick(i, now, ver) : means' = [means EXCEPT ![i] = m]
  /\ UNCHANGED <<st, failed, cex, evid, bySplit, judge, ver, got, running, run, chg, pauses>>

\* 変異 early（R5）: 子の状態を見ずに、親の基準だけで解決する。
Early ==
  /\ Mut = "early" /\ Idle /\ st["P"] = "split"
  /\ st' = [st EXCEPT !["P"] = IF SelfJudged("P") THEN "cond" ELSE "solved"]
  /\ evid' = [evid EXCEPT !["P"] = Snap("P")]
  /\ UNCHANGED <<means, used, failed, cex, bySplit, judge, ver, got, running, run, chg, pauses>>
\* 変異 sumonly（R5）: 子の合計だけで解決し、親の基準を確かめた証拠が無い。
SumOnly ==
  /\ Mut = "sumonly" /\ Idle /\ st["P"] = "split" /\ KidsDone
  /\ st' = [st EXCEPT !["P"] = IF SelfJudged("P") THEN "cond" ELSE "solved"]
  /\ UNCHANGED <<means, used, failed, cex, evid, bySplit, judge, ver, got, running, run, chg, pauses>>
\* 変異 cycle（R1）: 子が親と同じ問いで、子を解く手が親へ戻り、また分ける。
Cycle ==
  /\ Mut = "cycle" /\ Idle /\ st["P"] = "split" /\ \E k \in Kids : st[k] = "open"
  /\ st' = [st EXCEPT !["P"] = "open"]
  /\ bySplit' = FALSE
  /\ UNCHANGED <<means, used, failed, cex, evid, judge, ver, got, running, run, chg, pauses>>
\* 変異 flip（R4）: 新しい証拠も版の変化も無く、前の結果を逆にするだけの指摘で開き直す。
Flip ==
  /\ Mut = "flip" /\ Idle /\ st["I"] \in Done
  /\ st' = [st EXCEPT !["I"] = "open"]
  /\ evid' = [evid EXCEPT !["I"] = {}]
  /\ UNCHANGED <<means, used, failed, cex, bySplit, judge, ver, got, running, run, chg, pauses>>

Step(i) == \/ Decide(i) \/ Start(i) \/ Cut(i)
           \/ i = "P" /\ (Split \/ Early \/ SumOnly \/ Cycle)
           \/ i = "I" /\ Flip

\* T7。試行が実行障害で終わったときもここに入る。揃ったものを再び不足にはしない（F3）。
Hold(i) ==
  /\ run = "run" /\ i \in HoldItems \ got /\ Live(i) /\ st[i] = "open" /\ means[i] # "none"
  /\ running.i \in {"none", i}
  /\ st' = [st EXCEPT ![i] = "hold"]
  /\ running' = NoRun
  /\ UNCHANGED <<means, used, failed, cex, evid, bySplit, judge, ver, got, run, chg, pauses>>

Wake == run' = IF run \in {"needs", "blocked"} THEN "run" ELSE run
Open == run \in {"run", "limit", "needs", "blocked"}

\* T8。揃うかは run の外で決まる。
Supply(i) ==
  /\ Open /\ st[i] = "hold"
  /\ st' = [st EXCEPT ![i] = "open"]
  /\ got' = got \cup {i}
  /\ Wake
  /\ UNCHANGED <<means, used, failed, cex, evid, bySplit, judge, ver, running, chg, pauses>>

\* 保留の事項を選び直すだけで進まない手。正しいモデルにも置く。これが続いても F5 があれば独立な事項は選ばれる。
Poll ==
  /\ Idle /\ (\E i \in Required : st[i] = "hold") /\ (\E i \in Items : Ready(i))
  /\ running' = Polling
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, run, chg, pauses>>

\* T9。S の事項を未解決に戻す。
Reopen(S) ==
  /\ st' = [i \in Items |-> IF i \in S /\ st[i] \in Done \cup {"split"} THEN "open" ELSE st[i]]
  /\ evid' = [i \in Items |-> IF i \in S THEN {} ELSE evid[i]]
  /\ bySplit' = (bySplit /\ "P" \notin S)
\* 子が開いたとき、子に依る P は分解済みでも解決でも開く。変異 m は、その経路で分解済みの P を開かない。
Upward(S, m) == S \cup (IF S \cap Kids # {} /\ bySplit /\ (Mut # m \/ st["P"] \in Done) THEN {"P"} ELSE {})

\* 前提の版の変化と、利用者による判断の訂正（j）。
Change(p) ==
  /\ Open /\ chg < MaxChg /\ (p = "j" => judge # "none")
  /\ ver' = [ver EXCEPT ![p] = @ + 1]
  /\ judge' = IF p = "j" THEN "user" ELSE judge
  /\ Reopen(CASE Mut = "stale" -> {}
              [] Mut = "wipe" -> Items
              [] OTHER -> Upward({i \in Items : Prem[i] = p}, "keepsplit"))
  /\ means' = [i \in Items |-> IF means[i] # "none" THEN means[i]
                               ELSE CHOOSE m \in Pick(i, used[i], ver') : TRUE]
  /\ chg' = chg + 1
  /\ Wake
  /\ UNCHANGED <<used, failed, cex, got, running, pauses>>

\* 解決した事項に新しい反例が出る。
Refute(i) ==
  /\ Idle /\ chg < MaxChg /\ Live(i) /\ st[i] \in Done /\ cex[i] < MaxCex
  /\ failed' = [failed EXCEPT ![i] = @ \cup {Sig(i)}]
  /\ cex' = [cex EXCEPT ![i] = @ + 1]
  /\ Reopen(Upward({i}, "keeprefute"))
  /\ chg' = chg + 1
  /\ UNCHANGED <<means, used, judge, ver, got, running, run, pauses>>

\* 予算切れ。試行の途中でも止まり、試行は未確定のまま残る。
Exhaust ==
  /\ run = "run" /\ pauses < MaxPause
  /\ run' = "limit" /\ pauses' = pauses + 1
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, running, chg>>
\* 利用者が予算を足す。手段の履歴と周を戻さない。
Refill ==
  /\ run = "limit" /\ run' = "run"
  /\ failed' = IF Mut = "forget" THEN [i \in Items |-> {}] ELSE failed
  /\ UNCHANGED <<st, means, used, cex, evid, bySplit, judge, ver, got, running, chg, pauses>>

\* run の判定の順のうち、1（complete）と 4・5（未達・保留だけ）。2 は Exhaust、3 はほかの手。
Reconcile ==
  /\ Idle /\ AllDone
  /\ run' \in {"complete", "unmet"}
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, running, chg, pauses>>
Stop ==
  /\ Idle /\ ~AllDone
  /\ \/ \A i \in Items : ~Ready(i)
     \/ Mut = "pause" /\ \E i \in Required : st[i] = "hold"
  /\ run' = CASE Mut = "rundone" -> "complete"
              [] \E i \in Required : st[i] = "open" /\ means[i] = "none" -> "unmet"
              [] \E i \in Required \cap {"C1"} : st[i] = "hold" -> "needs"
              [] OTHER -> "blocked"
  /\ UNCHANGED <<st, means, used, failed, cex, evid, bySplit, judge, ver, got, running, chg, pauses>>

Ended == run \notin {"run"} /\ UNCHANGED vars

Next == \/ \E i \in Items : Step(i) \/ Hold(i) \/ Supply(i) \/ Refute(i)
        \/ \E p \in Premises : Change(p)
        \/ Finish \/ Poll \/ Exhaust \/ Refill \/ Reconcile \/ Stop \/ Ended

Base == Init /\ [][Next]_vars
FairJudge == WF_vars(Reconcile) /\ WF_vars(Stop)
F4 == WF_vars(Finish)
F5(S) == \A i \in S : SF_vars(Step(i))
Spec == Base /\ FairJudge /\ F4 /\ F5(Items)
\* F4 を外す: 始めた試行が確定しない。
SpecNoF4 == Base /\ FairJudge /\ F5(Items)
\* F5 を I だけ外す: driver は何かの手を進め続けるが、I を選ぶとは限らない。
SpecNoF5 == Base /\ FairJudge /\ F4 /\ F5(Items \ {"I"}) /\ WF_vars(Next)

\* ---- 不変条件 ----
TypeOK ==
  /\ st \in [Items -> {"open", "split", "hold"} \cup Done]
  /\ \A i \in Items : means[i] \in MeansOf(i) \cup {"none"} /\ cex[i] \in 0..MaxCex
  /\ bySplit \in BOOLEAN /\ judge \in {"none", "self", "user"}
  /\ ver \in [Premises -> 0..MaxChg] /\ got \subseteq HoldItems
  /\ run \in {"run", "limit", "needs", "blocked", "unmet", "complete"}
  /\ chg \in 0..MaxChg /\ pauses \in 0..MaxPause
\* R2: 解決は、今の版を直接確かめた証拠を持つ。
EvidenceOK == \A i \in Items : st[i] \in Done => evid[i] = Snap(i)
\* 自律判断に依る解決だけが条件付き。
CondOK == \A i \in Items : st[i] \in Done => (st[i] = "cond" <=> SelfJudged(i))
\* R3: 失敗した試行と同じ状態を試さない。
RetryOK == Attempting => running.sig \notin failed[running.i]
\* R5: 分けて解決した親の子は、全て解決か条件付き。
ParentOK == st["P"] \in Done /\ bySplit => KidsDone
\* 完了の境目
CompleteOK == run = "complete" => AllDone
\* 進められる事項を残して、保留や未達で止まらない。
PauseOK == run \in {"needs", "blocked", "unmet"} => \A i \in Items : ~Ready(i)

\* ---- 遷移の性質 ----
\* R4: 開き直しには、前提の版の変化か、新しく記録した反例が要る。
ReopenOK == [][\A i \in Items : (st[i] \in Done \cup {"split"} /\ st'[i] = "open")
                 => ver' # ver \/ failed' # failed]_vars
\* T9: 変わった前提に依らない事項は変えない。
LocalOK == [][\A p \in Premises : ver'[p] # ver[p]
                 => \A i \in Items : p \notin Basis(i) => st'[i] = st[i]]_vars
\* T9: 依る前提の版が変わった事項と、開いた子に依る P は、解決・条件付き・分解済みから未解決になる。
DependOK == [][\A i \in Items :
                 /\ st[i] \in Done \cup {"split"}
                 /\ \/ \E p \in Basis(i) : ver'[p] # ver[p]
                    \/ i = "P" /\ bySplit /\ \E k \in Kids : st[k] \in Done /\ st'[k] = "open"
                 => st'[i] = "open"]_vars
\* 再開しても手段の履歴と周を戻さない。
HistoryOK == [][\A i \in Items : used[i] \subseteq used'[i] /\ failed[i] \subseteq failed'[i]]_vars

\* ---- 進行 ----
\* 有限の手で、終わるか一時停止する。complete に至ることは言わない。
Halt == <>[](run # "run")
\* 進められる事項は、進められるまま放置されない。
NoStarve == \A i \in Items : (run = "run" /\ Ready(i)) ~> (run # "run" \/ ~Ready(i))

\* ---- 証人（それぞれが破れることで、その状態に届くか、その遷移が起きることを示す）----
W_CompleteBySplit == ~(run = "complete" /\ bySplit /\ st["P"] = "cond" /\ st["I"] = "solved")
W_CompleteUserJudge == ~(run = "complete" /\ bySplit /\ judge = "user" /\ st["P"] = "solved")
W_Unmet == ~(run = "unmet" /\ ~AllDone)
W_Needs == ~(run = "needs")
W_Blocked == ~(run = "blocked")
W_LimitMidAttempt == ~(run = "limit" /\ Attempting)
W_SecondMeans == ~(st["C1"] = "solved" /\ means["C1"] = "m2")
W_Supplied == ~("I" \in got /\ st["I"] = "solved")
W_StaleAttempt == ~(run = "run" /\ Attempting /\ ~Current)
W_ParentCheckFails == ~(\E s \in failed["P"] : s.m = "split")
W_Polled == ~(running = Polling /\ Ready("I"))
\* 次の 3 つは 1 手の前後で見る。着いた状態だけでは、別の順の手で着いた場合と区別できないため。
\* 再開（limit を run に戻すのは Refill だけ）が、途中の試行をそのまま残す。
W_Refilled == [][~(/\ run = "limit" /\ run' = "run"
                   /\ Attempting /\ running' = running)]_vars
\* T9: 版の変化が、依る子を開き、依らない兄弟の解決と証拠を残す。
W_KeptSibling == [][~(/\ bySplit /\ ver'["x"] # ver["x"]
                      /\ st["C1"] \in Done /\ st'["C1"] = "open"
                      /\ st["C2"] \in Done /\ st'["C2"] = st["C2"] /\ evid'["C2"] = evid["C2"])]_vars
\* T9: 版の変化が無く、新しい反例だけで、解決した事項が開く。
W_Refuted == [][~(/\ st["I"] \in Done /\ st'["I"] = "open"
                  /\ ver' = ver /\ cex'["I"] > cex["I"])]_vars
====
