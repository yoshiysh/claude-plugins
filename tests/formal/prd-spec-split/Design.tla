------------------------------- MODULE Design -------------------------------
\* author（loom の mode）の周のモデル（docs/design/prd-spec-split.md の「settle の周」）。受け入れ側の Env（既存スキルの実契約）と合成する。
\* 入口は loom の decide（loom-core.mjs:311-）だけが router。author は loom の scripts の mode モジュールが持つ静的な並びで、状態も CLI も持たない。
\* Acceptance の 25 変数に、設計に固有の内部変数 10 個（fails・form・und・chk・up・rc・sc・rep・hp・rs）を足す。
\* Mut が "none" 以外なら、1 つの停止規則・不変条件だけを外す変異（一覧は README.md の Design の節の全体設計の表）。
\* 起動を止める門は無い（作業契約 C3）。runs は数えるだけで、上界 MaxRuns は RunsBounded が TLC で確かめる。
\*
\* 周は 2 つの数で、別々に上限を持つ:
\*   cycles（Acceptance）= loom の周。retro の差し戻し（Env の RetroNext）で +1。上限 MaxCycles（loom の max_cycles。cycleLimit、loom-core.mjs:125-126）
\*   sc（Design）        = settle の周。settle の再試行・flow の直し・回答の再開で +1。上限 MaxSettleCycles（子スキルの上限。loom の config から渡す）
\*
\* loom の decide の順序（loom-core.mjs:316-347）と、モデルの対応:
\*   1. 起動数の上限 -> stop limit              = BudgetLimit（起動しうる段の前でいつでも。hp に戻り先を残す）
\*   2. 未回答の人間判断 -> stop needs_input    = phase = needs_input で、hp が none（再開できない停止）。UserRoutes（retro の goal・human）、cycles#（Env の rework の上限）
\*   3. 保留中の rework                         = Env の RetroNext の rework 辺（差し戻しの再 draft）
\*   4. 子スキルの停止 -> stop + halted_skill   = needs_input / limit。止まった子の answer・config の後に Continue / RulingAnswer で同じ run に戻る
\*   5. goal の段と mode の並び（goal → triage。決定 15）（静的） = GoalRun 以下の遷移の phase の連鎖
\* 停止中（phase = needs_input）は、並びの遷移が全て無効（phase の条件）。戻れるのは Continue・RulingAnswer だけで、数えた値は持ち越す。
\*
\* 設計の遷移と、設計文書の呼び出し点との対応:
\*   GoalRun    = 前段の goal（loom:goal）の 1 回。最初に起動する段（D_GoalFirst）
\*   Triage     = 前段の triage の波（goal の後）。検査落ちの再起動は MAX_CHECK_REWORK まで（周を使わない）。超えたら needs_input（再開できない）
\*   Flow0      = flow の初稿の波。検査落ちの再起動は MAX_CHECK_REWORK まで。超えたら needs_input（再開できない）
\*   Settle     = settle の波（resolver 1 体。未決・不合格の項目をまとめて書き直す）。Workflow 1 回
\*   Probe      = probe 1 回（exam と judge は 1 Workflow の 2 波）。undecided・答えが無い停止は不合格
\*   AfterProbe = settle の CLI の取り込み（判断は無い）。止まる規則 3 つはここ。hold・変換した問いの失敗は settle の answer で再開できる（hp = ruling）
\*   Pose       = settle の問いの導出（静的）。probe に通った問いだけ、settle の周に余裕があるときだけ提示
\*   Flow       = flow の CLI check と、直すときだけ flow の波（1 体。flow.json を書く唯一の役）。符号の行き先は静的
\*   Recount    = flow の CLI の再計数。書き換えた要素があれば probe 1 回。不合格・undecided は AfterProbe へ
\*   Draft      = draft の波（1 体。repo の受け持ちファイルと INDEX に直接書く。tree_digest を持つ）
\*   Gate       = goal の O<n>（問いを伴わない利用者停止）
\*   Resume     = settle の answer が回答の行を数え（欠けた id は拒む）、そろえば loom の next で settle の周へ戻る
\*   BudgetLimit・Continue・RulingAnswer = 子の停止（limit・needs_input）と、answer・config からの再開
\*   AuditNext・RetroNext = Env（audit の decide 全結果、retro の probe と行き先）。差し戻しの再 draft は Env の rework
\*   Save       = loom の complete。draft が直接書いた木が、監査済みの版と一致することを報告する。検証不能だけの版も進め、一覧を報告に載せる（loom.md:319）
EXTENDS Env

CONSTANTS
  MaxCheckRework,   \* 前段の波の検査落ちの再起動の上限（MAX_CHECK_REWORK。triage-core.mjs・flow-core.mjs）
  HaltPhases,       \* 起動数の上限（BudgetLimit）が止めうる段。LaunchPhases の部分集合（{} で外す。状態数を抑える構成で使う）
  MaxSettleCycles   \* settle の周の上限。子スキルの上限で、loom の config から渡す（audit の --max-cycles と同じ型。loom-core.mjs:14）

VARIABLES
  fails,     \* [Items -> Nat] 連続した不合格の回数（合格で 0）。hold は 2 回目の不合格で止まる
  form,      \* [Qs -> {"base","conv"}] 連続 2 回落ちた問いは conv（変換して書き直した問い）になる
  und,       \* 直近の probe が undecided（判定できず）と答えた項目。不合格として扱い、合格にしない
  chk,       \* 前段の今の波の検査落ちの回数
  up,        \* audit が ni_upper を返したことがある（witness 用）
  rc,        \* 直近の probe が flow の再計数の中の probe だった（witness 用）
  sc,        \* settle の周の使用数（settle の再試行・flow の直し・回答の再開で +1。loom の周 cycles とは別）
  rep,       \* 保存したとき、検証不能の一覧を報告に載せた（検証不能だけの版を進めた場合に TRUE でなければならない）
  hp,        \* 止まった子の戻り先。"none" は再開できない停止（または停止中でない）、"ruling" は settle の answer、他は loom の next で戻る phase
  rs         \* 最後に再開した種類（witness 用。Mut = "track" のときだけ記録する。状態数を増やさないため）

ivars == <<fails, form, und, chk, up, rc, sc, rep, hp, rs>>
dvars == <<vars, ivars>>

\* loom の decide が起動数の上限（decide の 1）で止められる、Workflow を起こす段。
LaunchPhases == {"goalrun", "triage", "flow0", "settle", "probe", "flow", "recount", "next", "retro"}
ASSUME HaltPhases \subseteq LaunchPhases
HaltPoints == LaunchPhases \cup {"none", "ruling", "audit"}

Known == Codes \ Unknown
\* settle の周に余裕があるか。loom の周（Env の Retry）とは別の数。
SRetry == sc < MaxSettleCycles \/ M("no_settle_limit")
\* 質問は、回答のあとの再開が settle の周を 1 つ使える間だけ出す（最後の周で問わない）。利用者停止の数の上限は、この条件から導く（MAX_GATES は無い）。
CanAsk == SRetry \/ M("ask_at_cap")

Init ==
  /\ phase = (IF M("triage_first") THEN "triage" ELSE "goalrun") /\ cycles = 0 /\ gates = 0 /\ runs = 0
  /\ verdict = [x \in Items |-> "none"]
  /\ inDraft = {} /\ asked = {} /\ answered = {} /\ held = {} /\ rewritten = {}
  /\ flowDirty = FALSE /\ drafted = FALSE
  /\ raised = {} /\ fixer = [c \in Codes |-> "none"]
  /\ treeDigest = "d1" /\ audited = {} /\ savedDigest = NoDigest
  /\ auditOut = "none" /\ auditSteps = 0
  /\ collected = {} /\ probed = {} /\ seen = {} /\ routeOf = [f \in Fs |-> "none"]
  /\ hist = [k \in Keys |-> 0] /\ premised = {}
  /\ fails = [x \in Items |-> 0] /\ form = [q \in Qs |-> "base"] /\ und = {}
  /\ chk = 0 /\ up = FALSE /\ rc = FALSE
  /\ sc = 0 /\ rep = FALSE /\ hp = "none" /\ rs = "none"

\* Design の遷移が触らない Acceptance 変数。
Rest == <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised, fixer,
          treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised>>

\* 前段の波。検査（CLI）が落ちたら同じ波を起こし直す（MAX_CHECK_REWORK まで。波の中では検査しない）。
GoalRun ==
  /\ phase = "goalrun"
  /\ runs' = runs + 1 /\ phase' = (IF M("triage_first") THEN "flow0" ELSE "triage") /\ chk' = 0
  /\ UNCHANGED Rest /\ UNCHANGED <<fails, form, und, up, rc, sc, rep, hp, rs>>

Triage ==
  /\ phase = "triage"
  /\ runs' = runs + 1
  /\ \/ /\ phase' = (IF M("triage_first") THEN "goalrun" ELSE "flow0") /\ chk' = 0
     \/ /\ chk < MaxCheckRework /\ phase' = "triage" /\ chk' = chk + 1
     \/ /\ chk >= MaxCheckRework /\ phase' = "needs_input" /\ UNCHANGED chk
  /\ UNCHANGED Rest /\ UNCHANGED <<fails, form, und, up, rc, sc, rep, hp, rs>>

Flow0 ==
  /\ phase = "flow0"
  /\ runs' = runs + 1
  /\ \/ /\ phase' = "settle" /\ chk' = 0
     \/ /\ chk < MaxCheckRework /\ phase' = "flow0" /\ chk' = chk + 1
     \/ /\ chk >= MaxCheckRework /\ phase' = "needs_input" /\ UNCHANGED chk
  /\ UNCHANGED Rest /\ UNCHANGED <<fails, form, und, up, rc, sc, rep, hp, rs>>

Settle ==
  /\ phase = "settle"
  /\ runs' = runs + (IF M("runs_double") THEN 2 ELSE IF M("spin") THEN 0 ELSE 1)
  /\ form' = [q \in Qs |-> IF fails[q] >= 2 THEN "conv" ELSE form[q]]
  /\ fails' = [x \in Items |-> IF x \in Qs /\ fails[x] >= 2 THEN 0 ELSE fails[x]]
  /\ IF M("pose_before_probe") /\ CanAsk
        THEN /\ asked' = Qs /\ gates' = gates + 1 /\ phase' = "needs_answers"
        ELSE /\ phase' = "probe" /\ UNCHANGED <<asked, gates>>
  /\ UNCHANGED <<cycles, verdict, inDraft, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf,
                 hist, premised, und, chk, up, rc, sc, rep, hp, rs>>

\* probe 1 回。undecided（判定できない・答えが無い停止を含む）は不合格。変異 undecided_pass は合格にする。
Probe ==
  /\ phase = "probe"
  /\ LET none == {x \in Items : verdict[x] = "none"} IN
     \/ /\ none = {} /\ phase' = "afterProbe" /\ UNCHANGED <<verdict, rewritten, runs, und, rc>>
     \/ /\ none # {} /\ runs' = runs + (IF M("spin") THEN 0 ELSE 1)
        /\ \E r \in [none -> {"pass", "fail", "undecided"}] :
             LET v2 == [x \in Items |->
                          IF x \in none
                            THEN (IF r[x] = "pass" \/ (r[x] = "undecided" /\ M("undecided_pass")) THEN "pass" ELSE "fail")
                            ELSE verdict[x]]
             IN /\ verdict' = v2
                /\ rewritten' = rewritten \ {x \in none : v2[x] = "pass"}
                /\ und' = {x \in Items : (x \in none /\ r[x] = "undecided") \/ (x \notin none /\ x \in und)}
        /\ rc' = FALSE
        /\ phase' = "afterProbe"
  /\ UNCHANGED <<cycles, gates, inDraft, asked, answered, held, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf,
                 hist, premised, fails, form, chk, up, sc, rep, hp, rs>>

\* settle の CLI の取り込み。不合格は settle の周を 1 つ使って次の波へ戻す。止まる規則は 3 つ:
\*   hold が 2 回目に落ちたら止まる（hold_fail_continue で外す）。settle の answer（利用者の裁定）で再開できる（hp = ruling）
\*   変換した問いが落ちたら止まる（conv_fail_continue で外す）。同じく再開できる
\*   settle の周の上限に達して残れば needs_input（no_settle_limit、limit_done で外す）。上限は固定なので再開できない
\* flow の再計数の中の probe の不合格・undecided も、ここで同じ規則を通る。
AfterProbe ==
  /\ phase = "afterProbe"
  /\ LET failed == {x \in Items : verdict[x] = "fail"}
         holdStop == \E h \in Holds \cap failed : fails[h] + 1 >= 2
         convStop == \E q \in Qs \cap failed : form[q] = "conv"
         ruleStop == failed # {} /\ ((holdStop /\ ~M("hold_fail_continue")) \/ (convStop /\ ~M("conv_fail_continue")))
     IN /\ hp' = IF ruleStop THEN "ruling" ELSE hp
        /\ IF failed = {}
          THEN /\ phase' = "pose" /\ fails' = [x \in Items |-> 0]
               /\ UNCHANGED <<sc, verdict, und>>
          ELSE IF ruleStop
            THEN /\ phase' = "needs_input" /\ UNCHANGED <<sc, verdict, und, fails>>
            ELSE IF SRetry
              THEN /\ sc' = sc + (IF M("spin") THEN 0 ELSE 1)
                   /\ verdict' = [x \in Items |-> IF x \in failed THEN "none" ELSE verdict[x]]
                   /\ und' = und \ failed
                   /\ fails' = [x \in Items |-> IF x \in failed THEN fails[x] + 1 ELSE 0]
                   /\ phase' = "settle"
              ELSE /\ phase' = (IF M("limit_done") THEN "done" ELSE "needs_input")
                   /\ UNCHANGED <<sc, verdict, und, fails>>
  /\ UNCHANGED <<cycles, gates, runs, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf,
                 hist, premised, form, chk, up, rc, rep, rs>>

\* settle の問いの導出（静的）。probe に合格した問いだけを出し、1 回で 1 停止。settle の周に余裕が無ければ出さず needs_input。
Pose ==
  /\ phase = "pose"
  /\ LET newQ == {q \in Qs : verdict[q] = "pass"} \ (asked \cup held) IN
     IF newQ = {}
       THEN /\ phase' = "flow" /\ UNCHANGED <<asked, gates>>
       ELSE IF CanAsk
         THEN /\ asked' = asked \cup newQ /\ gates' = gates + (IF M("gate_uncounted") THEN 0 ELSE 1)
              /\ phase' = "needs_answers"
         ELSE /\ phase' = "needs_input" /\ UNCHANGED <<asked, gates>>
  /\ UNCHANGED <<cycles, runs, verdict, inDraft, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf,
                 hist, premised, ivars>>

\* settle の answer: 回答の行を足す。保留（hold）にした問いは hold に変わり、probe を通り直すまで verdict を none にする。
Answer ==
  /\ phase = "needs_answers"
  /\ \E S \in (SUBSET (asked \ answered)) \ {{}} : \E H \in SUBSET S :
       /\ answered' = answered \cup S /\ held' = held \cup H
       /\ verdict' = [x \in Items |-> IF x \in H THEN "none" ELSE verdict[x]]
       /\ rewritten' = rewritten \cup H
  /\ UNCHANGED <<phase, cycles, gates, runs, inDraft, asked, flowDirty, drafted, raised, fixer, treeDigest,
                 audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised, ivars>>

\* 変異 hold_without_answer: 回答の行が無い問いを、黙って hold にして進める。
SilentHold ==
  /\ M("hold_without_answer") /\ phase = "needs_answers"
  /\ \E q \in asked \ answered :
       /\ held' = held \cup {q} /\ rewritten' = rewritten \cup {q}
       /\ verdict' = [verdict EXCEPT ![q] = "none"]
  /\ phase' = "probe"
  /\ UNCHANGED <<cycles, gates, runs, inDraft, asked, answered, flowDirty, drafted, raised, fixer, treeDigest,
                 audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised, ivars>>

\* settle の answer が回答の行を数え（欠けた id は拒む。静的）、そろえば loom の next で settle の周へ戻る。
\* 再開は settle の周を 1 つ使う（問う前に CanAsk で確保済み）。変異 resume_partial は欠けたまま進む。resume_free は周を数えない。
Resume ==
  /\ phase = "needs_answers"
  /\ asked \subseteq answered \/ M("resume_partial")
  /\ sc' = sc + (IF M("resume_free") THEN 0 ELSE 1) /\ phase' = "settle"
  /\ UNCHANGED <<cycles, gates, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised,
                 fixer, treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen,
                 routeOf, hist, premised, fails, form, und, chk, up, rc, rep, hp, rs>>

\* flow の CLI check の指摘（符号 c または none）を 1 つ受ける。行き先は符号の表で静的に決まる（判断を持たない）:
\* 表にある符号（framer_only・either）は flow の波が直す。表に無い符号は needs_input。flow を書けば flowDirty。
Flow ==
  /\ phase = "flow"
  /\ \E c \in (Codes \ raised) \cup {"none"}, f \in {"flow", "other"}, wr \in BOOLEAN,
        h \in (Holds \cup held) \cup {"none"} :
        /\ (c \in Known /\ ~M("framer_other")) => f = "flow"
        /\ (c \notin Known) => f = "flow"
        /\ LET known == c \in Known
               write == wr \/ (known /\ f = "flow")
           IN /\ runs' = runs + (IF write /\ ~M("spin") THEN 1 ELSE 0)
              /\ raised' = IF c = "none" THEN raised ELSE raised \cup {c}
              /\ fixer' = IF known THEN (IF M("skip_fix") THEN fixer ELSE [fixer EXCEPT ![c] = f])
                          ELSE IF c \in Unknown /\ M("unknown_continue") THEN [fixer EXCEPT ![c] = "other"]
                          ELSE fixer
              /\ flowDirty' = (flowDirty \/ write)
              /\ rewritten' = IF write /\ h # "none" THEN rewritten \cup {h} ELSE rewritten
              /\ verdict' = IF write /\ h # "none" /\ ~M("flow_keeps_verdict")
                              THEN [verdict EXCEPT ![h] = "none"] ELSE verdict
              /\ phase' = IF c \in Unknown /\ ~M("unknown_continue") THEN "needs_input"
                          ELSE IF write \/ flowDirty THEN "recount" ELSE "next"
  /\ UNCHANGED <<cycles, gates, inDraft, asked, answered, held, drafted, treeDigest, audited, savedDigest,
                 auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised, ivars>>

\* flow の CLI の再計数（波の外）。静的な再計数が落ちれば flow の波へ戻す（settle の周 +1。上限で needs_input）。
\* 通れば、書き換えた要素を probe 1 回（Workflow 1 回）にかける。全て合格なら draft へ。
\* 不合格・undecided があれば、settle の取り込み（AfterProbe）と同じ規則へ（再試行は settle の周を使い、hold の連続失敗は止まる）。
Recount ==
  /\ phase = "recount"
  /\ \/ \* 静的な再計数が落ちる
        /\ IF SRetry THEN /\ phase' = "flow" /\ sc' = sc + (IF M("spin") THEN 0 ELSE 1)
                     ELSE /\ phase' = "needs_input" /\ UNCHANGED sc
        /\ UNCHANGED <<runs, flowDirty, verdict, rewritten, und, rc>>
     \/ \* 静的な再計数が通り、書き換えた要素が無い
        /\ rewritten = {}
        /\ flowDirty' = (IF M("recount_noop") THEN flowDirty ELSE FALSE)
        /\ phase' = "next" /\ UNCHANGED <<sc, runs, verdict, rewritten, und, rc>>
     \/ \* 静的な再計数が通り、書き換えた要素の probe
        /\ rewritten # {}
        /\ runs' = runs + (IF M("spin") THEN 0 ELSE 1)
        /\ flowDirty' = (IF M("recount_noop") THEN flowDirty ELSE FALSE)
        /\ \E r \in [rewritten -> {"pass", "fail", "undecided"}] :
             LET ok(x) == r[x] = "pass" \/ (r[x] = "undecided" /\ M("recount_undecided_pass"))
                 v2 == [x \in Items |-> IF x \in rewritten THEN (IF ok(x) THEN "pass" ELSE "fail") ELSE verdict[x]]
             IN /\ verdict' = IF M("draft_unprobed") THEN verdict ELSE v2
                /\ rewritten' = IF M("draft_unprobed") THEN {} ELSE {x \in rewritten : ~ok(x)}
                /\ und' = {x \in Items : (x \in rewritten /\ r[x] = "undecided") \/ (x \notin rewritten /\ x \in und)}
                /\ phase' = IF M("draft_unprobed") \/ (\A x \in rewritten : ok(x)) THEN "next" ELSE "afterProbe"
        /\ rc' = TRUE /\ UNCHANGED sc
  /\ UNCHANGED <<cycles, gates, inDraft, asked, answered, held, drafted, raised, fixer, treeDigest, audited, savedDigest,
                 auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised, fails, form, chk, up, rep, hp, rs>>

Draft ==
  /\ phase = "next"
  /\ Unresolved = {} \/ M("draft_unprobed")
  /\ ~flowDirty \/ M("recount_noop")
  /\ runs' = runs + 1
  /\ inDraft' = IF M("draft_unprobed") THEN Holds \cup held
                ELSE IF M("drop_held") THEN {h \in Holds : verdict[h] = "pass"}
                ELSE {h \in Holds \cup held : verdict[h] = "pass"}
  /\ drafted' = TRUE /\ \E d \in Digests : treeDigest' = d
  /\ phase' = "audit" /\ auditOut' = "none" /\ auditSteps' = 0
  /\ UNCHANGED <<cycles, gates, verdict, asked, answered, held, rewritten, flowDirty, raised, fixer, audited,
                 savedDigest, collected, probed, seen, routeOf, hist, premised, ivars>>

\* goal の O<n>（問いを伴わない利用者停止）。回答の行は goal の answer が数える（モデルの外。README の限界）。
Gate ==
  /\ phase = "next" /\ CanAsk
  /\ gates' = gates + (IF M("gate_uncounted") THEN 0 ELSE 1)
  /\ phase' = "needs_answers"
  /\ UNCHANGED <<cycles, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised,
                 fixer, treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen,
                 routeOf, hist, premised, ivars>>

\* HaltPhases は LaunchPhases の部分集合（Design.cfg は各系統の代表、上界に届く構成は {}）。
\* loom の decide の 1（起動数 max_agents_total の上限。loom-core.mjs:316-319）。Workflow を起こす段の前でいつでも起こりうる（上近似）。
\* 止まる前の状態と戻り先を残す。config で上限を上げて next に戻る（Continue）。
BudgetLimit ==
  /\ phase \in HaltPhases
  /\ phase' = "needs_input" /\ hp' = phase
  /\ UNCHANGED Rest /\ UNCHANGED <<runs, fails, form, und, chk, up, rc, sc, rep, rs>>

\* 止まった子の CLI に answer か config を流し、同じ stateDir で loom の next に戻る（loom/SKILL.md の手順 3）。
\* 数えた値（runs・cycles・sc・auditSteps・chk・gates・版）は持ち越す。上限は固定で、答えても上げない。
\* 変異: halt_skip は止まった audit の結果を使わずに先へ進む。halt_keep は戻っても戻り先を消さない。resume_reset_audit・resume_reset_cycles は戻るときに数を戻す。
Continue ==
  /\ phase = "needs_input" /\ hp \notin {"none", "ruling"}
  /\ phase' = IF M("halt_skip") /\ hp = "audit" THEN "retro" ELSE hp
  /\ hp' = (IF M("halt_keep") THEN hp ELSE "none")
  /\ auditOut' = IF hp = "audit" /\ ~M("halt_skip") THEN "none" ELSE auditOut
  /\ cycles' = IF M("resume_reset_cycles") THEN 0 ELSE cycles
  /\ auditSteps' = IF M("resume_reset_audit") /\ hp = "audit" THEN 0 ELSE auditSteps
  /\ rs' = IF ~M("track") THEN "none" ELSE IF hp = "audit" THEN "audit" ELSE "budget"
  /\ UNCHANGED <<gates, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, collected, probed, seen, routeOf, hist, premised,
                 fails, form, und, chk, up, rc, sc, rep>>

\* settle の answer: hold・変換した問いの連続失敗の停止（hp = ruling）に、利用者が裁定を答える。
\* 落ちた項目の連続失敗を 0 に戻して settle の周へ戻る。周を 1 つ使う（上限は固定。周が残っていなければ再開できない）。
\* 変異 ruling_free は周を数えず、上限も見ない。
RulingAnswer ==
  /\ phase = "needs_input" /\ hp = "ruling"
  /\ SRetry \/ M("ruling_free")
  /\ LET failed == {x \in Items : verdict[x] = "fail"} IN
       /\ verdict' = [x \in Items |-> IF x \in failed THEN "none" ELSE verdict[x]]
       /\ und' = und \ failed
       /\ fails' = [x \in Items |-> IF x \in failed THEN 0 ELSE fails[x]]
  /\ sc' = sc + (IF M("ruling_free") THEN 0 ELSE 1)
  /\ phase' = "settle" /\ hp' = "none" /\ rs' = (IF M("track") THEN "ruling" ELSE "none")
  /\ UNCHANGED <<cycles, gates, runs, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised, fixer,
                 treeDigest, audited, savedDigest, auditOut, auditSteps, collected, probed, seen, routeOf, hist,
                 premised, form, chk, up, rc, rep>>

\* loom の complete（保存）。audit が complete か、上の層・検証不能だけの needs_input（ni_upper）のときだけ。
\* 検証不能だけが残った版は進めて保存し、一覧を報告に載せる（loom.md:319 の受け取り）。上の層の確定指摘は retro が goal・human へ写して止まる（UserRoutes）。
\* 変異 unverified_silent は一覧を報告に載せない。
Save ==
  /\ phase = "save"
  /\ \/ /\ (treeDigest \in audited \/ M("save_unaudited"))
        /\ savedDigest' = treeDigest /\ phase' = "done" /\ UNCHANGED treeDigest
     \/ /\ M("save_stale")
        /\ \E d \in Digests \ {treeDigest} : treeDigest' = d /\ savedDigest' = d /\ phase' = "done"
  /\ rep' = IF M("unverified_silent") THEN FALSE ELSE auditOut = "ni_upper"
  /\ UNCHANGED <<cycles, gates, runs, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                 raised, fixer, audited, auditOut, auditSteps, collected, probed, seen, routeOf, hist, premised,
                 fails, form, und, chk, up, rc, sc, hp, rs>>

\* 環境の遷移（Env）。設計の内部変数は変えない（up は audit が ni_upper を返したら立てる。hp は audit の limit・ni_other の戻り先 audit）。
EnvAudit ==
  /\ AuditNext
  /\ up' = (up \/ auditOut' = "ni_upper")
  /\ hp' = (IF phase = "audit" /\ phase' = "needs_input" /\ auditOut' \in {"limit", "ni_other"} THEN "audit" ELSE hp)
  /\ UNCHANGED <<fails, form, und, chk, rc, sc, rep, rs>>
EnvRetro == RetroNext /\ UNCHANGED ivars

Terminal == phase \in {"done", "needs_input"} /\ UNCHANGED dvars

Next == GoalRun \/ Triage \/ Flow0 \/ Settle \/ Probe \/ AfterProbe \/ Pose \/ Answer \/ SilentHold \/ Resume
        \/ Flow \/ Recount \/ Draft \/ Gate \/ BudgetLimit \/ Continue \/ RulingAnswer \/ EnvAudit \/ EnvRetro \/ Save \/ Terminal

Spec == Init /\ [][Next]_dvars /\ WF_dvars(Next)

\* 設計に固有の不変条件。停止規則を外した変異がこれを破る。
D_TypeOK == fails \in [Items -> Nat] /\ form \in [Qs -> {"base", "conv"}] /\ und \subseteq Items
            /\ chk \in 0..MaxCheckRework /\ up \in BOOLEAN /\ rc \in BOOLEAN
            /\ sc \in Nat /\ rep \in BOOLEAN /\ hp \in HaltPoints /\ rs \in {"none", "audit", "ruling", "budget"}
D_HoldFailStops == \A h \in Holds : fails[h] >= 2 => phase = "needs_input"
D_ConvFailStops == \A q \in Qs : (form[q] = "conv" /\ fails[q] >= 1) => phase = "needs_input"
D_UndecidedNotPass == \A x \in und : verdict[x] # "pass"
\* settle の周の上限（loom の周の上限 I5_CyclesBounded とは別の数）。
D_SettleCyclesBounded == sc <= MaxSettleCycles
\* 再開できる停止は、停止中（needs_input）にだけ戻り先を持つ。
\* 前段の順（goal → triage。決定 15）。goal は最初の起動で、triage の波は goal の 1 回と自分の検査落ちの再起動の後にだけある。
D_GoalFirst == /\ (phase = "goalrun" => runs = 0)
               /\ (phase = "triage" => runs = 1 + chk)
D_HaltOnlyWhenStopped == hp # "none" => phase = "needs_input"
\* 上の層（方針・要求）の確定指摘は、retro が goal・human へ写して止まる。done に載らない（loom の openHuman の型）。
D_UpperNotDone == phase = "done" => \A e \in collected : e[1] \notin UpperFs
\* 検証不能だけが残った版を進めて保存したときは、一覧を報告に載せる（loom.md:319）。
D_UnverifiedReported == (phase = "done" /\ auditOut = "ni_upper") => rep
\* 止まった子から戻る遷移は、数えた値を持ち越す。settle の周は回答の再開・裁定の答えのときだけ +1。
StopReturnKeeps ==
  [][(phase \in {"needs_input", "needs_answers"} /\ phase' \notin {"needs_input", "needs_answers"})
     => /\ runs' = runs /\ cycles' = cycles /\ auditSteps' = auditSteps /\ gates' = gates /\ treeDigest' = treeDigest
        /\ chk' = chk /\ audited' = audited /\ collected' = collected /\ hist' = hist
        /\ sc' = sc + (IF phase = "needs_answers" \/ hp = "ruling" THEN 1 ELSE 0)]_dvars

\* 到達性の証拠（非空虚性）。反例が出れば（= 到達できれば）よい。
WDone == phase # "done"
WNeedsInput == phase # "needs_input"
WGatesFull == gates # MaxGates
WFramerFix == ~(phase = "done" /\ \E c \in FramerOnly : fixer[c] = "flow")
WAnsweredDone == ~(phase = "done" /\ asked # {})
WUnknown == ~(raised \cap Unknown # {})
WConvDone == ~(phase = "done" /\ held # {})                          \* 問い -> 保留 -> probe -> draft -> done（H2）
WFormConv == ~(\E q \in Qs : form[q] = "conv" /\ verdict[q] = "pass")   \* 2 回落ちて変換した問いが、変換した書き直しで合格する（settle の周が 2 回要るので、その後に問うには周が足りない。done までは行かない）
WReworkDone == ~(phase = "done" /\ \E f \in Fs : routeOf[f] \in Rework)
WUpperToRetro == ~(phase = "retro" /\ auditOut = "ni_upper")         \* 上の層・検証不能の needs_input を先（retro）へ進める
WUpperSave == ~(phase = "done" /\ auditOut = "ni_upper" /\ rep)      \* 検証不能だけの版を進めて保存し、一覧を報告に載せて done
WUpperReworkComplete == ~(phase = "done" /\ up /\ auditOut = "complete")   \* ni_upper の後、差し戻しを経て再監査が complete で done
WGoalStop == ~(phase = "needs_input" /\ \E f \in Fs : routeOf[f] \in UserRoutes)
WHoldStop == ~(phase = "needs_input" /\ \E h \in Holds : fails[h] = 1 /\ verdict[h] = "fail")
WConvStop == ~(phase = "needs_input" /\ \E q \in Qs : form[q] = "conv" /\ verdict[q] = "fail")
WUndecided == und = {}
WRecountFail == ~(phase = "afterProbe" /\ rc /\ \E x \in Items : verdict[x] = "fail")   \* 再計数の中の probe の不合格
WCheckRework == chk = 0                                              \* 前段の検査落ちで波を起こし直す
WFrontStop == ~(phase = "needs_input" /\ runs <= 2 + MaxCheckRework + 1 /\ chk >= MaxCheckRework /\ cycles = 0 /\ ~drafted)
WCapStop == ~(phase = "needs_input" /\ cycles = MaxCycles /\ hp = "none")          \* loom の周の上限（cycles#）で止まる
WSettleCapStop == ~(phase = "needs_input" /\ sc = MaxSettleCycles /\ hp = "none" /\ ~drafted)   \* settle の周の上限で止まる
WRepeatRework == \A k \in Keys : hist[k] < 2                       \* 同じ原因の鍵で 2 回差し戻す
WPremise == premised = {}
WAuditLimit == auditOut # "limit"
WAuditResumed == ~(rs = "audit" /\ phase = "done")                  \* audit の limit・ni_other を config・answer で再開して done
WBudgetResumed == ~(rs = "budget" /\ phase = "done")                \* 起動数の上限（decide の 1）を config で再開して done
WRulingResumed == ~(rs = "ruling" /\ phase = "done")                \* hold・変換した問いの停止を settle の answer で再開して done
WRulingStop == ~(phase = "needs_input" /\ hp = "ruling")             \* 再開できる settle の停止がある
=============================================================================
