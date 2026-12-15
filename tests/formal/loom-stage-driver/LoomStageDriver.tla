---- MODULE LoomStageDriver ----
\* loom P2 の段の driver（stageStep）の状態遷移の形式モデル。
\* 規則は docs/specifications/loom-p2-*.md、理由は docs/design/loom-p2-stage-driver.md（README の対応表で仕様の ID と結ぶ）。
\* driver の 1 回の step は Decide(fid) の純関数で、黒板（drv・ends・endSnap）と返り値（ret）を 1 度に書く。
\* 子・利用者・対象の編集は環境の行動で、非決定に選ぶ。
\* 定数 Mut は規則を 1 つ外す変異（none が正しいモデル）。
\* 定数 Scope は環境が起こせることの組（README「探索の範囲」）。全てを 1 つの探索に入れると 10 分で終わらなかったため分ける。
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Mut, Scope

ASSUME Scope \in {"flow", "stops", "runs", "recall"}

Stages == <<"test", "impl">>
NS == Len(Stages)
MaxRuns  == IF Scope = "runs" THEN 2 ELSE 1
MaxEdits == IF Scope = "recall" THEN 2 ELSE 0   \* 照らす対象の指紋が変わる回数（2 回で周 2 の呼び直しに届く）
MaxAsks  == IF Scope = "stops" THEN 1 ELSE 0    \* needs_input で止まる回数
Inputs   == {"i1", "i2"}

\* LLM の検査が返す指摘（1 件に畳む）。light は medium・low、heavy は block・high、goal は層 goal、
\* up は上流の層、unpl は持ち主の無い層、bad は path が渡した対象に無い記録。
LLMOut == CASE Scope = "flow" -> {"none", "light", "heavy", "goal", "up", "unpl", "bad"}
            [] Scope = "runs" -> {"none", "heavy", "up"}
            [] Scope = "stops" -> {"none", "light", "heavy", "up"}
            [] OTHER -> {"none", "light", "heavy"}
NrOK == Scope \in {"flow", "recall", "stops"} \* 再現の要る振る舞いの指摘
StopsOK == Scope = "stops"         \* 子の止まり（needs_input・limit・blocked）と CLI の失敗
PremiseOK == Scope = "stops"       \* goal・refs の版の変化
GoalAfterEndOK == Scope = "runs"   \* end の後の goal の版の変化（違う goal の版の expand を拒むことを照らす）
FrameOK == Scope = "recall"        \* 作り直した枠の変化

\* 手の表（SD「手の表」）。sk は終わりの判定と止まりを読む子の status（none は status を読まない）。
P(h, p, k) == [hand |-> h, part |-> p, sk |-> k]
PartsOf(s) ==
  IF s = "test"
  THEN << P(1, "design", "test"), P(2, "machine", "none"), P(2, "llm", "a_t2"), P(2, "record", "none"),
          P(3, "generate", "test"),
          P(4, "machine", "verify"), P(4, "machine", "none"), P(4, "llm", "a_t4"), P(4, "record", "none") >>
  ELSE << P(1, "design", "design"), P(2, "machine", "none"), P(2, "llm", "a_i2"), P(2, "record", "none"),
          P(3, "generate", "implement"),
          P(4, "machine", "verify"), P(4, "llm", "a_i4"), P(4, "repro", "verify"), P(4, "record", "none") >>
Skills == {"test", "design", "implement", "verify", "a_t2", "a_t4", "a_i2", "a_i4"}
Stops  == {"needs_input", "limit", "blocked"}
RecordParts == {"machine", "record"}

Idx(s) == DOMAIN PartsOf(s)
FirstOf(s, h) == CHOOSE i \in Idx(s) : PartsOf(s)[i].hand = h /\ \A j \in Idx(s) : j < i => PartsOf(s)[j].hand # h
IdxPart(s, h, p) == CHOOSE i \in Idx(s) : PartsOf(s)[i].hand = h /\ PartsOf(s)[i].part = p
HasRepro(s, h) == \E i \in Idx(s) : PartsOf(s)[i].hand = h /\ PartsOf(s)[i].part = "repro"
MachCount(s, h) == Cardinality({i \in Idx(s) : PartsOf(s)[i].hand = h /\ PartsOf(s)[i].part = "machine"})
PartsInHand(s, h) == Cardinality({i \in Idx(s) : PartsOf(s)[i].hand = h})
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
KSet(k) == IF k = "none" THEN {} ELSE {k}

NoCall == [id |-> 0, si |-> 0, round |-> 0, idx |-> 0, hand |-> 0, part |-> "-", sk |-> "none", sig |-> 0]
NoStatus == [call |-> 0, st |-> "none", grun |-> 0]
NoRes == [f |-> {}, nr |-> FALSE, ro |-> "-"]
NoRec == [id |-> 0, run |-> 0, f |-> {}]
NoEnd == [kind |-> "none", reason |-> "-"]
NoRet == [a |-> "none", id |-> 0, stop |-> "-", reason |-> "-", disc |-> FALSE]
NoSnap == [end |-> NoEnd, ret |-> NoRet, nid |-> 0]
EmptyPass == [sigs |-> {}, machFail |-> FALSE, machIssued |-> 0, llm |-> {}, nr |-> FALSE, repro |-> 0,
              left |-> FALSE, conf |-> FALSE, count |-> 0, recorded |-> {}]
InitDrv(nid) == [si |-> 1, round |-> 0, cur |-> NoCall, nextId |-> nid, firstId |-> nid,
                 todo |-> [i \in 1..NS |-> "pending"], pass |-> EmptyPass, rH2 |-> {}, hands |-> {},
                 frames |-> [i \in 1..NS |-> 9], fUsed |-> [i \in 1..NS |-> {}], nrLeft |-> FALSE]
NoConcl == [r |-> 0, heavy |-> FALSE]
InitGh == [dup |-> FALSE, maxIssued |-> 0, mis |-> FALSE, stale |-> FALSE, short |-> FALSE,
           failedId |-> 0, concl |-> NoConcl,
           staleSeen |-> FALSE, recalls |-> FALSE, recallMid |-> FALSE, machEnd |-> FALSE,
           r2pass |-> FALSE, genLight |-> FALSE, rejected |-> FALSE, afterEnd |-> FALSE,
           repro |-> FALSE, run2 |-> FALSE, dupKey |-> FALSE, recallLimit |-> FALSE,
           failedDone |-> FALSE, failedAfterDone |-> FALSE, goalRejected |-> FALSE]

VARIABLES
  run, runInput, runGoal, runRef,   \* LOOM_RUN の入力と、expand の時の goal・refs の版
  goalVer, refVer, frameNow, sigNow, edits,   \* 環境: goal・refs の版、作り直した枠、照らす対象の指紋
  st,       \* 子の status の loom_call と止まり（run をまたいで残る）
  res,      \* 最後に流した子の検査の結果（LLM の指摘、再現の結果）
  rec,      \* 最後に書いた指摘の記録（call の id と中身）
  childInput, ranRuns, asks,   \* 子の台帳が init の時に受けた入力、子が流れた run、問いの回数
  drv,      \* driver が LOOM_RUN と todo に書くもの（calls は cur と pass に畳む）
  ends,     \* run ごとの LOOM_RUN.end
  endSnap,  \* end を書いた時の end・返り値・次の id（幽霊）
  ret,      \* 最後の step の返り値
  gh        \* 幽霊（不変条件と証人のための記録）

envVars == <<run, runInput, runGoal, runRef, goalVer, refVer, frameNow, sigNow, edits>>
childVars == <<st, res, rec, childInput, ranRuns, asks>>
drvVars == <<drv, ends, endSnap, ret, gh>>
vars == <<envVars, childVars, drvVars>>

Init ==
  /\ run = 1
  /\ runInput = [r \in 1..MaxRuns |-> IF r = 1 THEN "i1" ELSE "-"]
  /\ runGoal = [r \in 1..MaxRuns |-> 0]
  /\ runRef = [r \in 1..MaxRuns |-> 0]
  /\ goalVer = 0 /\ refVer = 0 /\ frameNow = 0
  /\ sigNow = [h \in {2, 4} |-> 0] /\ edits = 0
  /\ st = [k \in Skills |-> NoStatus] /\ res = NoRes /\ rec = NoRec
  /\ childInput = "-" /\ ranRuns = {} /\ asks = 0
  /\ drv = InitDrv(1)
  /\ ends = [r \in 1..MaxRuns |-> NoEnd]
  /\ endSnap = [r \in 1..MaxRuns |-> NoSnap]
  /\ ret = NoRet
  /\ gh = InitGh

\* ---------------- driver の核（step の純関数） ----------------
CallRet(c) == [a |-> "call", id |-> c.id, stop |-> "-", reason |-> "-", disc |-> FALSE]
StopRet(stop, reason, d) ==
  [a |-> "stop", id |-> 0, stop |-> stop, reason |-> reason,
   disc |-> IF Mut = "nodisclose" THEN FALSE ELSE d.nrLeft]
Out(d, r, e, g) == [d |-> d, r |-> r, e |-> e, g |-> g]
EndO(d, g, kind, reason) ==
  Out(d, StopRet(IF kind = "complete" THEN "complete" ELSE "return", reason, d), [kind |-> kind, reason |-> reason], g)

\* 部分を返す。id は黒板の最大の次（規則 1）。sig はその時の照らす対象の指紋。
Issue(d, g, idx, fresh) ==
  LET s  == Stages[d.si]
      pt == PartsOf(s)[idx]
      id == d.nextId
      sig == IF pt.hand \in {2, 4} THEN sigNow[pt.hand] ELSE 0
      c  == [id |-> id, si |-> d.si, round |-> d.round, idx |-> idx, hand |-> pt.hand, part |-> pt.part, sk |-> pt.sk, sig |-> sig]
      p0 == IF fresh THEN EmptyPass ELSE d.pass
      p1 == [p0 EXCEPT !.sigs = @ \cup (IF pt.hand \in {2, 4} THEN {sig} ELSE {}),
                       !.count = @ + 1,
                       !.machIssued = @ + (IF pt.part = "machine" THEN 1 ELSE 0),
                       !.repro = @ + (IF pt.part = "repro" THEN 1 ELSE 0)]
      d2 == [d EXCEPT !.cur = c, !.nextId = id + 1, !.pass = p1, !.fUsed[d.si] = @ \cup {d.frames[d.si]},
                      !.hands = IF fresh THEN @ \cup {pt.hand} ELSE @]
      staleSt == pt.sk \in Skills /\ st[pt.sk].st = "complete" /\ st[pt.sk].grun < run
      g2 == [g EXCEPT !.dup = g.dup \/ id <= g.maxIssued,
                      !.dupKey = g.dupKey \/ (fresh /\ pt.hand \in d.hands),
                      !.maxIssued = IF id > g.maxIssued THEN id ELSE g.maxIssued,
                      !.staleSeen = g.staleSeen \/ staleSt,
                      !.repro = g.repro \/ pt.part = "repro",
                      !.run2 = g.run2 \/ run = 2,
                      !.genLight = g.genLight \/ (pt.part = "generate" /\ d.rH2 = {"light"} /\ d.round = 2)]
  IN Out(d2, CallRet(c), ends[run], g2)

\* 周を始める。入りの周 1 で枠を書き、後の周で作り直した枠が違えば frame_changed（SD「枠の固定」）。
StartRound(d, g, i, r) ==
  IF r > 1 /\ frameNow # d.frames[i] /\ Mut # "replaceframe"
  THEN EndO(d, g, "limit", "frame_changed")
  ELSE LET d1 == [d EXCEPT !.si = i, !.round = r, !.rH2 = {}, !.hands = {},
                           !.frames[i] = IF r = 1 \/ Mut = "replaceframe" THEN frameNow ELSE @,
                           !.todo[i] = "in_progress"]
       IN Issue(d1, g, FirstOf(Stages[i], 1), TRUE)

\* 指摘が無い（か開示して合格）とき: 手 2 なら手 3、手 4 なら段を passed にし次の pending の段へ。
Proceed(d, g, h) ==
  IF h = 2 THEN Issue(d, g, FirstOf(Stages[d.si], 3), TRUE)
  ELSE LET d1 == [d EXCEPT !.todo[d.si] = "passed"]
           nxt == {j \in 1..NS : d1.todo[j] = "pending"}
       IN IF nxt = {} THEN EndO(d1, g, "complete", "-") ELSE StartRound(d1, g, Min(nxt), 1)

\* 周の後（SD「周の後」）。F はその周の記録の指摘。
AfterRound(d, g, h, F) ==
  IF "goal" \in F THEN EndO(d, g, "goal", "goal_layer")
  ELSE IF "unpl" \in F THEN EndO(d, g, "limit", "unplaceable")
  ELSE IF "up" \in F
       THEN IF Mut = "returnnoend" THEN Out(d, StopRet("return", "upstream", d), ends[run], g)
            ELSE EndO(d, g, "limit", "upstream")
  ELSE LET open == F \cap {"light", "heavy"}
           g1 == [g EXCEPT !.concl = [r |-> d.round, heavy |-> "heavy" \in open]]
       IN IF open = {} THEN Proceed(d, g1, h)
          ELSE IF Mut = "generateanyway" /\ h = 2 THEN Proceed(d, g1, h)
          ELSE IF d.round = 1 THEN StartRound(d, g1, d.si, 2)
          ELSE IF "heavy" \notin open THEN Proceed(d, [g1 EXCEPT !.r2pass = TRUE], h)
          ELSE IF Mut = "noroundlimit" THEN Proceed(d, g1, h)
          ELSE IF Mut = "round3" THEN StartRound(d, g1, d.si, 3)
          ELSE EndO(d, g1, "limit", "round_limit")

\* 手 2・4 の部分が全て終わった（SP-LOOMP2DRIVER-026）: 呼び直し → bad_record → afterRound。
\* 呼び直しは周を 1 つ使う（SP-LOOMP2DRIVER-005）: 周 1 なら周 2 の手 1、周 2 なら round_limit。
HandDone(d, g) ==
  LET s == Stages[d.si]
      h == d.cur.hand
      anyStale == \E x \in d.pass.sigs : x # sigNow[h]
      recall == IF Mut = "lastsigonly" THEN d.cur.sig # sigNow[h] ELSE anyStale
  IN IF recall
     THEN LET gr == [g EXCEPT !.recalls = TRUE, !.recallMid = g.recallMid \/ d.cur.sig = sigNow[h]]
          IN IF Mut = "recallsameround" THEN Issue(d, gr, FirstOf(s, h), TRUE)
             ELSE IF d.round = 2 THEN EndO(d, [gr EXCEPT !.recallLimit = TRUE], "limit", "round_limit")
             ELSE StartRound(d, gr, d.si, 2)
     ELSE LET PF == (IF d.pass.machFail THEN {"heavy"} ELSE {}) \cup d.pass.recorded
              g1 == [g EXCEPT !.stale = g.stale \/ anyStale,
                              !.short = g.short \/ d.pass.machIssued < MachCount(s, h),
                              !.machEnd = g.machEnd \/ (d.pass.machFail /\ d.pass.count = MachCount(s, h))]
              d1 == IF h = 2 THEN [d EXCEPT !.rH2 = PF] ELSE d
              F == IF h = 2 THEN PF ELSE d.rH2 \cup PF
          IN IF "bad" \in PF THEN EndO(d1, g1, "limit", "bad_record") ELSE AfterRound(d1, g1, h, F)

\* 手の中の順（SD「手の中の順と周の終わり」）。
Advance(d, g) ==
  LET c == d.cur
      s == Stages[d.si]
      h == c.hand
  IN CASE h \in {1, 3} -> Issue(d, g, c.idx + 1, TRUE)
       [] c.part = "machine" ->
            LET nx == PartsOf(s)[c.idx + 1] IN
            IF Mut = "stopfirstmachine" /\ d.pass.machFail THEN HandDone(d, g)
            ELSE IF nx.part = "machine" THEN Issue(d, g, c.idx + 1, FALSE)
            ELSE IF d.pass.machFail /\ Mut # "llmafterfail" THEN HandDone(d, g)
            ELSE Issue(d, g, c.idx + 1, FALSE)
       [] c.part = "llm" ->
            IF HasRepro(s, h) /\ d.pass.nr /\ d.pass.repro = 0
            THEN Issue(d, g, IdxPart(s, h, "repro"), FALSE)
            ELSE Issue(d, g, IdxPart(s, h, "record"), FALSE)
       [] c.part = "repro" ->
            IF d.pass.left /\ (Mut = "reprountil" \/ (Mut = "reproagain" /\ d.pass.repro < 2))
            THEN Issue(d, g, IdxPart(s, h, "repro"), FALSE)
            ELSE Issue(d, g, IdxPart(s, h, "record"), FALSE)
       [] OTHER -> HandDone(d, g)

\* 部分が終わった。結果を手の集計に足して次へ。valid は「その id をこの run で子が実際に流した」（幽霊）。
Done(d, g, valid) ==
  LET c == d.cur
      s == Stages[d.si]
      p == d.pass
      p1 == CASE c.part = "machine" -> [p EXCEPT !.machFail = @ \/ rec.f # {}]
              [] c.part = "llm"     -> [p EXCEPT !.llm = res.f, !.nr = res.nr]
              [] c.part = "repro"   -> [p EXCEPT !.left = res.ro = "unverified", !.conf = res.ro = "confirmed"]
              [] c.part = "record"  -> [p EXCEPT !.recorded = rec.f]
              [] OTHER -> p
      nl == d.nrLeft \/ (c.part = "llm" /\ res.nr /\ ~HasRepro(s, c.hand))
                     \/ (c.part = "repro" /\ res.ro = "unverified")
      d1 == [d EXCEPT !.pass = p1, !.nrLeft = nl]
  IN Advance(d1, [g EXCEPT !.mis = g.mis \/ ~valid])

StopHandle(d, g, k) ==
  CASE k = "needs_input" ->
         Out(d, StopRet("needs_input", "-", d),
             IF Mut = "inputwritesend" THEN [kind |-> "limit", reason |-> "needs_input"] ELSE ends[run], g)
    [] k = "limit" -> EndO(d, g, "limit", "child_limit")
    [] OTHER -> EndO(d, g, "limit", "child_blocked")

Repeat(d, g) == Out(d, CallRet(d.cur), ends[run], g)

\* 今の呼び出しの終わりを規則 1 で決める。
Progress(d, g) ==
  LET c == d.cur
      ss == IF c.sk \in Skills THEN st[c.sk] ELSE NoStatus
  IN IF c.part \in RecordParts
     THEN IF rec.id = c.id THEN Done(d, g, rec.run = run)
          ELSE IF ss.call = c.id /\ ss.st \in Stops THEN StopHandle(d, g, ss.st)
          ELSE Repeat(d, g)
     ELSE IF Mut = "staleok" /\ ss.st = "complete" THEN Done(d, g, ss.call = c.id /\ ss.grun = run)
          ELSE IF ss.call = c.id /\ ss.st = "complete" THEN Done(d, g, ss.grun = run)
          ELSE IF ss.call = c.id /\ ss.st \in Stops THEN StopHandle(d, g, ss.st)
          ELSE Repeat(d, g)

\* 今の呼び出しの部分が規則 1 で終わっている（その run で子が流した）。
CurDone ==
  LET c == drv.cur IN
  IF c.part \in RecordParts THEN rec.id = c.id /\ rec.run = run
  ELSE st[c.sk].call = c.id /\ st[c.sk].grun = run /\ st[c.sk].st = "complete"

\* step --failed fid（SP-LOOMP2DRIVER-025）。部分が終わっていれば --failed の無い step と同じ。
FailedO(fid) ==
  LET c == drv.cur
      ss == IF c.sk \in Skills THEN st[c.sk] ELSE NoStatus
  IN IF CurDone /\ Mut # "failedafterdone" THEN Progress(drv, [gh EXCEPT !.failedAfterDone = TRUE])
     ELSE IF ss.call = fid /\ ss.st \in Stops THEN StopHandle(drv, gh, ss.st)
     ELSE EndO(drv, [gh EXCEPT !.failedId = fid, !.failedDone = CurDone], "limit", "child_failed")

AfterEndO == Out(drv, endSnap[run].ret, ends[run], [gh EXCEPT !.afterEnd = TRUE])

Decide(fid) ==
  IF ends[run] # NoEnd /\ Mut # "stepafterend" THEN AfterEndO
  ELSE IF goalVer # runGoal[run] THEN EndO(drv, gh, "limit", "goal_changed")
  ELSE IF refVer # runRef[run] THEN EndO(drv, gh, "limit", "ref_changed")
  ELSE IF ends[run] # NoEnd THEN AfterEndO
  ELSE IF drv.cur = NoCall THEN StartRound(drv, gh, 1, 1)
  ELSE IF fid # 0 /\ fid # drv.cur.id /\ Mut # "failedanyid" THEN Out(drv, ret, ends[run], gh)
  ELSE IF fid # 0 THEN FailedO(fid)
  ELSE Progress(drv, gh)

Write(o) ==
  /\ drv' = o.d /\ ret' = o.r /\ gh' = o.g
  /\ ends' = [ends EXCEPT ![run] = o.e]
  /\ endSnap' = IF ends[run] = NoEnd /\ o.e # NoEnd
                THEN [endSnap EXCEPT ![run] = [end |-> o.e, ret |-> o.r, nid |-> o.d.nextId]]
                ELSE endSnap
  /\ UNCHANGED <<envVars, childVars>>

Step == Write(Decide(0))

\* 呼ぶ側が子の CLI の失敗を知らせる。渡す id は今の呼び出しか、同じ run の 1 つ前の呼び出し。
\* 子が部分を終えてから CLI が 0 以外で終わることもあるので、部分が終わった後の知らせも起こす。
StepFailed ==
  /\ StopsOK
  /\ drv.cur # NoCall
  /\ \E fid \in {drv.cur.id, drv.cur.id - 1} :
       /\ fid >= drv.firstId
       /\ Write(Decide(fid))

\* ---------------- 環境: 子・利用者・対象の編集 ----------------
Ran == /\ ranRuns' = ranRuns \cup {run}
       /\ childInput' = IF childInput = "-" THEN runInput[run] ELSE childInput

ChildIdle(c) ==
  IF c.part \in RecordParts
  THEN /\ ~(rec.id = c.id /\ rec.run = run)
       /\ ~(c.sk \in Skills /\ st[c.sk].call = c.id /\ st[c.sk].grun = run /\ st[c.sk].st \in Stops)
  ELSE ~(st[c.sk].call = c.id /\ st[c.sk].grun = run /\ st[c.sk].st # "answered")

Stat(c, s) == [call |-> c.id, st |-> s, grun |-> run]
\* 子の止まり。needs_input は MaxAsks 回まで。
StopTo(c) ==
  \E s \in Stops :
    /\ StopsOK
    /\ s = "needs_input" => asks < MaxAsks
    /\ st' = [st EXCEPT ![c.sk] = Stat(c, s)]
    /\ asks' = asks + (IF s = "needs_input" THEN 1 ELSE 0)
    /\ UNCHANGED <<res, rec>>

\* audit record は classifyFindings の required だけを書く（LLM の required と、再現で確かめた指摘）。
RecordSet(p) ==
  p.llm \cup (IF p.conf THEN {"heavy"} ELSE {})
  \cup (IF Mut = "recordleftover" /\ p.left THEN {"nr"} ELSE {})

ChildRun ==
  LET c == drv.cur IN
  /\ ends[run] = NoEnd /\ c # NoCall /\ ret = CallRet(c) /\ ChildIdle(c)
  /\ Ran
  /\ \/ /\ c.part = "machine"
        /\ \/ /\ \E f \in {{}, {"heavy"}} : rec' = [id |-> c.id, run |-> run, f |-> f]
              /\ UNCHANGED <<st, res, asks>>
           \/ c.sk = "verify" /\ StopTo(c)
     \/ /\ c.part = "record"
        /\ rec' = [id |-> c.id, run |-> run, f |-> RecordSet(drv.pass)]
        /\ UNCHANGED <<st, res, asks>>
     \/ /\ c.part = "llm"
        /\ \/ /\ \E k \in LLMOut, nr \in BOOLEAN :
                   /\ nr => (NrOK /\ k \in {"none", "light", "heavy"})
                   /\ res' = [f |-> KSet(k), nr |-> nr, ro |-> "-"]
              /\ st' = [st EXCEPT ![c.sk] = Stat(c, "complete")]
              /\ UNCHANGED <<rec, asks>>
           \/ StopTo(c)
     \/ /\ c.part = "repro"
        /\ \/ /\ \E ro \in {"confirmed", "refuted", "unverified"} : res' = [f |-> {}, nr |-> FALSE, ro |-> ro]
              /\ st' = [st EXCEPT ![c.sk] = Stat(c, "complete")]
              /\ UNCHANGED <<rec, asks>>
           \/ StopTo(c)
     \/ /\ c.part \in {"design", "generate"}
        /\ \/ /\ st' = [st EXCEPT ![c.sk] = Stat(c, "complete")]
              /\ UNCHANGED <<res, rec, asks>>
           \/ StopTo(c)
  /\ UNCHANGED <<envVars, drvVars>>

\* 利用者が子の CLI の answer・dismiss で答える。子は同じ呼び出しを続ける。
Answer ==
  /\ ends[run] = NoEnd /\ drv.cur # NoCall
  /\ drv.cur.sk \in Skills
  /\ st[drv.cur.sk].call = drv.cur.id /\ st[drv.cur.sk].st = "needs_input"
  /\ st' = [st EXCEPT ![drv.cur.sk].st = "answered"]
  /\ UNCHANGED <<envVars, res, rec, childInput, ranRuns, asks, drvVars>>

\* 照らす対象が手の途中で変わる（手 2・4 の部分の間を含む）。
Edit ==
  /\ edits < MaxEdits /\ ends[run] = NoEnd /\ drv.cur.hand \in {2, 4}
  /\ sigNow' = [sigNow EXCEPT ![drv.cur.hand] = @ + 1]
  /\ edits' = edits + 1
  /\ UNCHANGED <<run, runInput, runGoal, runRef, goalVer, refVer, frameNow, childVars, drvVars>>

ChangeFrame ==
  /\ FrameOK /\ frameNow = 0 /\ ends[run] = NoEnd /\ drv.cur # NoCall
  /\ frameNow' = 1
  /\ UNCHANGED <<run, runInput, runGoal, runRef, goalVer, refVer, sigNow, edits, childVars, drvVars>>

\* goal の契約は end の後にも変わりうる（end の後の step が何も書かないことを照らすため）。
ChangeGoal ==
  /\ PremiseOK \/ (GoalAfterEndOK /\ ends[run] # NoEnd)
  /\ goalVer = 0 /\ drv.cur # NoCall
  /\ goalVer' = 1
  /\ UNCHANGED <<run, runInput, runGoal, runRef, refVer, frameNow, sigNow, edits, childVars, drvVars>>

ChangeRef ==
  /\ PremiseOK /\ refVer = 0 /\ ends[run] = NoEnd /\ drv.cur # NoCall
  /\ refVer' = 1
  /\ UNCHANGED <<run, runInput, runGoal, runRef, goalVer, frameNow, sigNow, edits, childVars, drvVars>>

\* 同じ黒板で新しい run を始める（SP-LOOMP2RUN-007・009・023）。前の run と入力か goal の版が違えば拒む。
Expand ==
  /\ ends[run] # NoEnd /\ run < MaxRuns
  /\ \E inp \in Inputs :
       LET badInput == inp # runInput[run] /\ Mut # "acceptinput"
           badGoal == goalVer # runGoal[run] /\ Mut # "acceptgoal"
       IN
       IF badInput \/ badGoal
       THEN /\ gh' = [gh EXCEPT !.rejected = TRUE, !.goalRejected = gh.goalRejected \/ badGoal]
            /\ UNCHANGED <<envVars, childVars, drv, ends, endSnap, ret>>
       ELSE /\ run' = run + 1
            /\ runInput' = [runInput EXCEPT ![run + 1] = inp]
            /\ runGoal' = [runGoal EXCEPT ![run + 1] = goalVer]
            /\ runRef' = [runRef EXCEPT ![run + 1] = refVer]
            /\ drv' = InitDrv(IF Mut = "resetids" THEN 1 ELSE drv.nextId)
            /\ ret' = NoRet
            /\ gh' = [gh EXCEPT !.concl = NoConcl]
            /\ UNCHANGED <<goalVer, refVer, frameNow, sigNow, edits, childVars, ends, endSnap>>

Next == Step \/ StepFailed \/ ChildRun \/ Answer \/ Edit \/ ChangeFrame \/ ChangeGoal \/ ChangeRef \/ Expand

Spec == Init /\ [][Next]_vars

\* ---------------- 不変条件 ----------------
CurStage == Stages[drv.cur.si]

\* 性質 1: 周の上限
RoundsAtMost2 == drv.round <= 2
RoundLimitStops == (gh.concl.r = 2 /\ gh.concl.heavy) => ends[run] = [kind |-> "limit", reason |-> "round_limit"]
\* 生成しない周（周 2 の軽い指摘だけは開示して手 3 へ。README「SD の食い違いと穴」）
NoGenerateAfterOwnFindings ==
  (drv.cur # NoCall /\ drv.cur.part = "generate")
    => (drv.rH2 = {} \/ (drv.round = 2 /\ "heavy" \notin drv.rH2))

\* 性質 2: 止まり方
StopsHaveEnd ==
  /\ (ret.a = "stop" /\ ret.stop \in {"return", "complete"}) => ends[run] # NoEnd
  /\ (ret.a = "stop" /\ ret.stop = "needs_input") => ends[run] = NoEnd
EndStable ==
  ends[run] # NoEnd =>
    /\ ends[run] = endSnap[run].end
    /\ ret = endSnap[run].ret
    /\ drv.nextId = endSnap[run].nid

\* 性質 3: 呼び出しの id
IdsUnique == ~gh.dup
DoneOnlyRan == ~gh.mis
FailedOnlyCurrent == ends[run].reason = "child_failed" => gh.failedId = drv.cur.id
\* 前の run と違う入力の拒み（子は init の時の入力を持ち続ける）
ChildInputMatches == run \in ranRuns => runInput[run] = childInput
\* 1 つの黒板の run は全て同じ goal の版で始まる（goal を直したら新しい黒板）
RunGoalSame == \A r \in 1..run : runGoal[r] = runGoal[1]
\* 部分が終わった後の --failed を child_failed にしない
FailedOnlyUndone == ~gh.failedDone

\* 性質 4: 再現（pass は 1 つの鍵の手の返し。呼び直しは周を進めるので、鍵ごとに手の返しは 1 つ）
ReproOnce == drv.pass.repro <= 1
OneReturnPerKey == ~gh.dupKey
PassBounded == drv.cur # NoCall => drv.pass.count <= PartsInHand(CurStage, drv.cur.hand)
NoUnprovenInRecord == "nr" \notin rec.f
UnprovenDisclosed == (ret.a = "stop" /\ drv.nrLeft) => ret.disc

\* 性質 5: 呼び直しと枠
NoStaleConclusion == ~gh.stale
FrameFixed == \A i \in 1..NS : Cardinality(drv.fUsed[i]) <= 1

\* 性質 6: 機械が先
MachineFirst == (drv.cur # NoCall /\ drv.cur.part \in {"llm", "repro", "record"}) => ~drv.pass.machFail
AllMachinesRun == ~gh.short

\* ---------------- 証人（破れる＝その状態に届く道がある） ----------------
EndIs(r) == ends[run].reason = r
W_RoundLimit == ~EndIs("round_limit")
W_Round2Pass == ~gh.r2pass
W_GenerateRound2Light == ~gh.genLight
W_Complete == ~(ends[run].kind = "complete")
W_Upstream == ~EndIs("upstream")
W_GoalLayer == ~EndIs("goal_layer")
W_Unplaceable == ~EndIs("unplaceable")
W_BadRecord == ~EndIs("bad_record")
W_Repro == ~gh.repro
W_ReproLeftDisclosed == ~(ret.a = "stop" /\ ret.disc)
W_MachineEnd == ~gh.machEnd
W_NeedsInput == ~(ret.a = "stop" /\ ret.stop = "needs_input")
W_AnsweredComplete == ~(asks = 1 /\ ends[run].kind = "complete")
W_AfterEnd == ~gh.afterEnd
W_ChildFailed == ~EndIs("child_failed")
W_ChildLimit == ~EndIs("child_limit")
W_ChildBlocked == ~EndIs("child_blocked")
W_GoalChanged == ~EndIs("goal_changed")
W_RefChanged == ~EndIs("ref_changed")
W_StaleStatus == ~gh.staleSeen
W_Run2Call == ~gh.run2
W_InputRejected == ~gh.rejected
W_Recall == ~gh.recalls
W_RecallMid == ~gh.recallMid
W_FrameChanged == ~EndIs("frame_changed")
W_RecallLimit == ~gh.recallLimit
W_FailedAfterDone == ~gh.failedAfterDone
W_GoalRejected == ~gh.goalRejected
====
