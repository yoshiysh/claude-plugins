------------------------------- MODULE Env -------------------------------
\* 既存スキル（audit・retro・ledger・probe）の実契約を写した環境モデル（作業契約 C7）。理想化しない。
\* 設計者のモデルは EXTENDS Env し、AuditNext と RetroNext を Next に含める。そのとき次が前提。
\*  - 設計側は draft を組み立てて phase を "audit" にする遷移で auditOut = "none"、auditSteps = 0 にする（Env の rework の再入は auditSteps だけを 0 に戻し、auditOut は前回の値のまま。audit の出口の遷移がどれも auditOut を書くので、後段が読む値は常に直近の audit の結果）。
\*  - audit と retro の後の保存は phase = "save" の遷移で行う（Env が retro の後に "save" へ進める）。
\*  - needs_input は終端。audit の blocked/limit/その他の needs_input と、周の上限は needs_input で返す。
\*  - 起動を止める門は無い。数えるだけで、上界 MaxRuns は RunsBounded が TLC で確かめる（作業契約 C3）。
\* 抽象化（README にも書く）:
\*  - audit の周（max_cycles、audit-core.mjs:19,1001-1004）と、周あたりの段の起動数は別の定数で写す。
\*    1 周の段は plan・unit_verify・全文レビュー・file・probe（alias と global は別起動）で StagesPerCycle 回まで
\*    （上近似。実物の周は probe の取り込みで進む）。1 回の audit で使える起動は MaxAuditCycles × StagesPerCycle まで。
\*  - 失敗系（blocked・ni_other）と limit（起動数 max_agents_total の上限 1032 を含む）は、いつでも起こりうる
\*    非決定の結果として扱う（実物は条件付き。上近似）。
\*  - 検証不能の指摘は ni_upper の条件にだけ使い、収集（確定指摘のみ）には入らない（retro-core.mjs:71）。
\*  - 原因の鍵は指摘の集合 KeyGroups の要素で写し、1 つの鍵に複数の指摘（出来事）が載りうる。hist は出来事ごとに足す。前提確認の probe は、その鍵で PremiseThreshold 回差し戻した後に、
\*    retro の 1 回につき束ねて 1 回、鍵ごとに 1 度（retro-cli.mjs:106-113、retro-core.mjs:17,297-310）。
\*  - 指摘の単位・test の有無による unit_* / arch の振り分けは、層で許される行き先の集合 RouteAllowed に畳む。
EXTENDS Acceptance

CONSTANTS
  Mut,            \* 変異の名前。設計側は "none" を置く
  MaxAuditCycles, \* audit の周の上限。audit-core.mjs:19 DEFAULT_CONFIG.max_cycles（= 2）、判定は 1001-1004 と decide 1031
  StagesPerCycle  \* audit の 1 周に起動できる段の数の上近似（plan 1049、unit_verify 1053、全文レビュー 1061、file 1064、probe alias・global 1068）

ASSUME MaxAuditCycles \in Nat /\ StagesPerCycle \in Nat
MaxAuditSteps == MaxAuditCycles * StagesPerCycle   \* 1 回の audit で使える段の起動数

M(x) == Mut = x
Retry == cycles < MaxCycles \/ M("no_limit")
Ev(f) == <<f, cycles>>   \* この周の出来事の id は周を含む（retro-core.mjs:72 `c${data.cycle}`）
\* 集める出来事。変異 collect_once は、同じ指摘を二度集めない（周を含めない旧い理想化）。
NewEv(C) == IF M("collect_once") THEN {Ev(f) : f \in {g \in C : \A e \in collected : e[1] # g}}
            ELSE {Ev(f) : f \in C}

\* audit-core.mjs:1026-1083 decide(L) の結果の全集合。
AuditNext ==
  /\ phase = "audit"
  /\ \/ \* 段（plan は --lenses でも起動する 1010,1049、audit-cli.mjs:238,257-259。unit_verify 1053、全文レビュー 1061、
        \* file 1064、probe は alias と global が別起動 817,1068）。Workflow 1 回。
        /\ (auditSteps < MaxAuditSteps \/ M("audit_no_cap"))
        /\ runs' = runs + 1 /\ auditSteps' = auditSteps + 1
        /\ UNCHANGED <<phase, cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty,
                       drafted, raised, fixer, treeDigest, audited, savedDigest, auditOut, collected, probed,
                       seen, routeOf, hist, premised>>
     \/ \* limit（周の上限 1031、起動数 max_agents_total の上限 1032）。いつでも起こりうる（上近似）。
        \* loom は止まって audit の停止を返す（loom.md の受け取りの表）。
        /\ phase' = "needs_input" /\ auditOut' = "limit"
        /\ UNCHANGED <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                       raised, fixer, treeDigest, audited, savedDigest, runs, auditSteps, collected, probed,
                       seen, routeOf, hist, premised>>
     \/ \* blocked（失敗の連続 1030、対象 0 件 1058、読みを受け付けた単位が無い 1065。入力は audit-cli.mjs:141-160）と、
        \* 上の層以外の needs_input（対象の穴 1037、計画の欠陥 1041、試行の上限 1044,1047、計画の質問 1052）。
        \E r \in {"blocked", "ni_other"} :
          /\ IF M("audit_ni_other_continue") /\ r = "ni_other" THEN phase' = "retro" ELSE phase' = "needs_input"
          /\ auditOut' = r
          /\ UNCHANGED <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                         raised, fixer, treeDigest, audited, savedDigest, runs, auditSteps, collected, probed,
                         seen, routeOf, hist, premised>>
     \/ \* complete（1083）。確定指摘は下流の層だけ（上の層の確定指摘・検証不能があれば 1080 で止まる）。
        \* 出来事の id は周を含む（retro-core.mjs:72）ので、再監査で同じ欠陥が出れば別の出来事として集める。
        \E C \in SUBSET (Fs \ UpperFs) :
          /\ collected' = collected \cup NewEv(C) /\ auditOut' = "complete"
          /\ audited' = audited \cup {treeDigest} /\ phase' = "retro"
          /\ UNCHANGED <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                         raised, fixer, treeDigest, savedDigest, runs, auditSteps, probed, seen, routeOf, hist, premised>>
     \/ \* needs_input（1070-1080）: 上の層（方針・要求）の確定指摘・群、または検証不能の指摘。loom は先へ進める。
        \E C \in SUBSET Fs, unver \in BOOLEAN :
          /\ (C \cap UpperFs # {}) \/ unver
          /\ collected' = collected \cup NewEv(C) /\ auditOut' = "ni_upper"
          /\ audited' = audited \cup {treeDigest} /\ phase' = "retro"
          /\ UNCHANGED <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                         raised, fixer, treeDigest, savedDigest, runs, auditSteps, probed, seen, routeOf, hist, premised>>
     \/ \* 変異 save_unaudited: audit を飛ばして保存へ。
        /\ M("save_unaudited") /\ phase' = "save"
        /\ UNCHANGED <<cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
                       raised, fixer, treeDigest, audited, savedDigest, runs, auditOut, auditSteps, collected,
                       probed, seen, routeOf, hist, premised>>

RetroKeep == UNCHANGED <<gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted, raised,
                         fixer, savedDigest, auditOut, collected>>

\* retro の next（retro-cli.mjs:98-130）と、routes の決定（retro-core.mjs:325-362）。
RetroNext ==
  /\ phase = "retro"
  /\ LET due == collected \ seen
         uncovered == due \ probed
         \* 前提確認が要る原因の鍵: 同じ鍵で PremiseThreshold 回差し戻され、まだ確認していない（retro-core.mjs:297-310）。
         premDue == IF M("premise_skip") THEN {}
                    ELSE {k \in Keys : (\E e \in due : KeyOf(e[1]) = k) /\ (hist[k] >= PremiseThreshold \/ M("premise_early"))
                                    /\ k \notin premised}
     IN \/ \* 未処理の出来事が無い: complete（retro-cli.mjs:98-102）。loom は先へ進む。
           /\ due = {} /\ phase' = "save"
           /\ RetroKeep /\ UNCHANGED <<cycles, treeDigest, audited, runs, auditSteps, probed, seen, routeOf,
                                       hist, premised>>
        \/ \* 前提確認の probe（retro-cli.mjs:106-113）。retro の 1 回につき束ねて Workflow 1 回、鍵ごとに 1 度。
           \* 3 回目の差し戻しの前に確かめる。この束が出来事を覆う（coveredBy）ので probed に入る。
           /\ premDue # {}
           /\ runs' = runs + 1
           /\ premised' = IF M("premise_repeat") THEN premised ELSE premised \cup premDue
           /\ probed' = probed \cup {e \in due : KeyOf(e[1]) \in premDue}
           /\ RetroKeep /\ UNCHANGED <<phase, cycles, treeDigest, audited, auditSteps, seen, routeOf, hist>>
        \/ \* 確定指摘のすべてに probe を起動する（retro-cli.mjs:119-130）。Workflow 1 回。前提確認が先（106-113）。
           /\ premDue = {} /\ uncovered # {}
           /\ runs' = runs + 1 /\ probed' = probed \cup uncovered
           /\ RetroKeep /\ UNCHANGED <<phase, cycles, treeDigest, audited, auditSteps, seen, routeOf, hist, premised>>
        \/ \* 変異 retro_skip_probe: probe を通さず行き先を決める。
           /\ M("retro_skip_probe") /\ uncovered # {} /\ due # {}
           /\ \E r \in [due -> RetroRoutes] :
                /\ \A e \in due : r[e] \in RouteAllowed(e[1])
                /\ routeOf' = [f \in Fs |-> IF \E e \in due : e[1] = f THEN r[CHOOSE e \in due : e[1] = f] ELSE routeOf[f]]
           /\ seen' = seen \cup due /\ phase' = "save"
           /\ RetroKeep /\ UNCHANGED <<cycles, treeDigest, audited, runs, auditSteps, probed, hist, premised>>
        \/ \* 行き先を決める（retro-core.mjs:325-362）。ROUTE の閉集合（contracts.mjs:222）、層で許される範囲。
           /\ due # {} /\ uncovered = {} /\ premDue = {}
           /\ \E r \in [due -> RetroRoutes] :
                /\ \A e \in due : r[e] \in RouteAllowed(e[1]) \/ M("route_unconstrained")
                /\ routeOf' = [f \in Fs |-> IF \E e \in due : e[1] = f THEN r[CHOOSE e \in due : e[1] = f] ELSE routeOf[f]]
                \* 出来事ごとに +1（retro-core.mjs:358-360）。同じ鍵の出来事が 1 回の retro に複数あれば、その分だけ足す。
                /\ LET n(k) == Cardinality({e \in due : KeyOf(e[1]) = k /\ r[e] \in Rework}) IN
                     hist' = [k \in Keys |-> hist[k] + (IF M("hist_once") THEN (IF n(k) > 0 THEN 1 ELSE 0) ELSE n(k))]
                /\ seen' = seen \cup due
                /\ IF (\E e \in due : r[e] \in UserRoutes) /\ ~M("ignore_goal_route")
                     THEN \* goal・human は利用者へ返して止まる（retro-core.mjs:337-347）。
                          /\ phase' = "needs_input"
                          /\ UNCHANGED <<cycles, treeDigest, audited, runs, auditSteps>>
                     ELSE IF \E e \in due : r[e] \in Rework
                       THEN \* 層のスキルを呼び直す（loom.md:337-340）。周と起動を 1 つ使い、版が変わるので再監査する。
                            IF Retry
                              THEN /\ cycles' = cycles + 1 /\ runs' = runs + 1 /\ auditSteps' = 0
                                   /\ \E d \in Digests \ {treeDigest} : treeDigest' = d
                                   /\ phase' = "audit" /\ UNCHANGED audited
                              ELSE /\ phase' = "needs_input"   \* 周の上限: needs_input（loom.md:337）
                                   /\ UNCHANGED <<cycles, treeDigest, audited, runs, auditSteps>>
                       ELSE /\ phase' = "save"     \* notes だけ
                            /\ UNCHANGED <<cycles, treeDigest, audited, runs, auditSteps>>
           /\ RetroKeep /\ UNCHANGED <<probed, premised>>
=============================================================================
