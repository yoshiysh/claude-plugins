---------------------------- MODULE Acceptance ----------------------------
\* prd-spec 分割の受け入れモデル。設計者のモデルは Env を EXTENDS（Env は Acceptance を EXTENDS する）して
\* 同じ変数名で状態を持つ。ここは I1〜I8・C3・環境の契約（C7）の性質と、環境の静的な契約だけを述べる。
\* 環境の遷移（audit の decide、retro の差し戻し）は Env.tla。設計側の遷移は書かない。
EXTENDS Naturals, FiniteSets

CONSTANTS
  Holds,       \* 保持規則（hold）の集合。draft に載りうる要素
  Qs,          \* 利用者への問いの集合。回答が「保留」なら hold に変わる（held）。Holds と重なってよい（H2）
  Codes,       \* flow-check の指摘の符号の集合
  FramerOnly,  \* flowFramer にしか直せない符号（FIXERS_BY_CODE の framerOnly）。Codes の部分集合
  Unknown,     \* 直し手の表に無い符号。Codes の部分集合で FramerOnly と素
  MaxGates,    \* 利用者への停止（needs_answers への遷移）の上限（MAX_GATES）
  MaxCycles,   \* 周（再試行の辺と、retro の差し戻し）の上限
  MaxRuns,     \* Workflow の起動数の上界（C3）。起動を止める門ではない。式の値を cfg に入れ、RunsBounded が TLC で上から確かめる
  FPolicy, FReq, FArch, FDetail, FImpl, \* audit の確定指摘の集合。原因の層ごと（AUDIT_LAYERS の 5 つ）
  KeyGroups    \* 原因の鍵ごとの指摘の集合の族（Fs の分割）。同じ鍵に複数の指摘（出来事）が載りうる（retro-core.mjs:171-174 causeKeyOf）

ASSUME /\ FramerOnly \subseteq Codes /\ Unknown \subseteq Codes /\ FramerOnly \cap Unknown = {}
       /\ MaxGates \in Nat /\ MaxCycles \in Nat /\ MaxRuns \in Nat
       /\ UNION KeyGroups = (FPolicy \cup FReq \cup FArch \cup FDetail \cup FImpl)
       /\ \A a, b \in KeyGroups : a = b \/ a \cap b = {}
       /\ FPolicy \cap FReq = {} /\ FPolicy \cap FArch = {} /\ FPolicy \cap FDetail = {} /\ FPolicy \cap FImpl = {}
       /\ FReq \cap FArch = {} /\ FReq \cap FDetail = {} /\ FReq \cap FImpl = {}
       /\ FArch \cap FDetail = {} /\ FArch \cap FImpl = {} /\ FDetail \cap FImpl = {}

VARIABLES
  phase,       \* 文字列。終端と停止は "done" "needs_input" "needs_answers" の 3 つだけが意味を持つ。"audit" "retro" "save" は Env が使う（下記）。他は自由
  cycles,      \* 使った周の数。再試行の辺と retro の差し戻し 1 本ごとに +1
  gates,       \* 使った利用者停止の数。phase が "needs_answers" へ入る遷移 1 回につき +1（再入や answer の追記では増やさない）
  verdict,     \* [Holds \cup Qs -> {"none","pass","fail"}]。probe（または再計数）による独立の判定。none は未検証。要素が書き換わったら none に戻す
  inDraft,     \* draft に届いた保持規則（SUBSET (Holds \cup Qs)）。held の問いも含む
  asked,       \* 利用者へ提示した問い（SUBSET Qs）。提示 = asked に入れて phase を "needs_answers" にする遷移
  answered,    \* 回答の行が揃った問い（SUBSET Qs）。asked の部分集合
  held,        \* 回答で保留（hold）に変わった問い（SUBSET Qs）。answered の部分集合。以後は hold として probe と draft の対象
  rewritten,   \* 書き換え・生成された hold（flow の書き換え、問いの hold 化）のうち、probe を通り直していないもの。入れる遷移で verdict を none か fail にし、probe の通過で出す
  flowDirty,   \* flow.json を書いた後、独立の検証（静的な再計数）をまだ通っていなければ TRUE。書く遷移で TRUE、検証の遷移で FALSE
  drafted,     \* draft（要求文書・仕様書の下書き）を組み立てたら TRUE
  raised,      \* flow-check が出した指摘の符号の集合（SUBSET Codes）
  fixer,       \* [Codes -> {"none","flow","other"}]。その符号を直した役。flow は flowFramer、other はそれ以外
  treeDigest,  \* 現在の draft の木の digest（Digests の要素）。draft が変わると別の値に変わる
  audited,     \* audit が見た（audited snapshot）digest の集合（SUBSET Digests）。audit が complete か needs_input(上の層) で返したとき treeDigest を入れる
  savedDigest, \* 保存した版の digest。未保存は NoDigest
  runs,        \* 起動した Workflow の数（C3）。Workflow を 1 回起動する遷移ごとに +1
  auditOut,    \* audit の next が最後に返した結果（Env.AuditNext が設定）。下の AuditResults
  auditSteps,  \* 今の audit の周で使った段の数（Env が管理。再監査のたびに 0 へ戻る）
  collected,   \* retro が収集した出来事 <<f, 周>> の集合（SUBSET Events）。id に周を含む（retro-core.mjs:72 の c${cycle}）ので、再監査で同じ指摘が出れば別の出来事
  probed,      \* retro が probe を通した出来事の集合（SUBSET collected）
  seen,        \* retro が行き先を決めた（受理した）出来事の集合（SUBSET probed）
  routeOf,     \* [Fs -> RetroRoutes \cup {"none"}]。決めた行き先（その原因の鍵で最後に決めたもの）。未決は "none"
  hist,        \* [Keys -> Nat]。原因の鍵ごとの差し戻しの回数。出来事ごとに +1（retro の route_history、retro-core.mjs:358-360）
  premised     \* SUBSET Keys。前提確認の probe を済ませた原因の鍵（premise_checks）

vars == <<phase, cycles, gates, verdict, inDraft, asked, answered, held, rewritten, flowDirty, drafted,
          raised, fixer, treeDigest, audited, savedDigest, runs, auditOut, auditSteps, collected, probed,
          seen, routeOf, hist, premised>>

Items == Holds \cup Qs
Keys == KeyGroups                      \* 原因の鍵（指摘の集合そのものを鍵にする）
KeyOf(f) == CHOOSE k \in KeyGroups : f \in k
PremiseThreshold == 2                  \* retro-core.mjs:17 PREMISE_THRESHOLD
Digests == {"d1", "d2", "d3"}
NoDigest == "none"
Stop == {"done", "needs_input", "needs_answers"}
Unresolved == {x \in Items : verdict[x] # "pass"}

\* ---- 環境の静的な契約（C7。写し元は README の表） ----
Fs == FPolicy \cup FReq \cup FArch \cup FDetail \cup FImpl
UpperFs == FPolicy \cup FReq
Events == Fs \X (0..(MaxCycles + 1))   \* 出来事。周の上限の 1 つ上までは型に含める（no_limit の変異のため）
AuditLayers == {"policy", "requirement", "arch", "detail", "impl"}   \* canon.mjs:49 AUDIT_LAYERS（方針・要求・方式設計・詳細設計・実装）
LayerOf(f) == IF f \in FPolicy THEN "policy" ELSE IF f \in FReq THEN "requirement"
              ELSE IF f \in FArch THEN "arch" ELSE IF f \in FDetail THEN "detail" ELSE "impl"
LayerMap == [l \in AuditLayers |->                                    \* canon.mjs:53 LAYER_MAP
  CASE l \in {"policy", "requirement"} -> "goal"
    [] l \in {"arch", "detail"} -> "design"
    [] OTHER -> "impl"]
RetroRoutes == {"arch", "unit_design", "unit_test", "unit_impl", "goal", "notes", "human"}  \* contracts.mjs:222（閉集合）
Rework == {"arch", "unit_design", "unit_test", "unit_impl"}            \* 層のスキルを呼び直す行き先
UserRoutes == {"goal", "human"}                                        \* retro-core.mjs:337-347: human に積み、利用者へ返す
\* retro-core.mjs:177-181 escalateLayer（実装 -> 設計 -> 目標）と layerOf の最上流選び（162-166）は、行き先を上流へしか動かさない。
RouteAllowed(f) ==
  CASE LayerMap[LayerOf(f)] = "goal" -> {"goal", "human"}
    [] LayerMap[LayerOf(f)] = "design" -> {"arch", "unit_design", "goal", "human"}
    [] OTHER -> {"unit_test", "unit_impl", "arch", "unit_design", "goal", "human"}
AuditResults == {"none", "complete", "ni_upper", "ni_other", "blocked", "limit"}

TypeOK ==
  /\ phase \in STRING
  /\ cycles \in Nat /\ gates \in Nat /\ runs \in Nat /\ auditSteps \in Nat
  /\ verdict \in [Items -> {"none", "pass", "fail"}]
  /\ inDraft \subseteq Items
  /\ asked \subseteq Qs /\ answered \subseteq asked /\ held \subseteq answered
  /\ rewritten \subseteq Items
  /\ flowDirty \in BOOLEAN /\ drafted \in BOOLEAN
  /\ raised \subseteq Codes
  /\ fixer \in [Codes -> {"none", "flow", "other"}]
  /\ treeDigest \in Digests
  /\ audited \subseteq Digests
  /\ savedDigest \in Digests \cup {NoDigest}
  /\ auditOut \in AuditResults
  /\ collected \subseteq Events /\ probed \subseteq collected /\ seen \subseteq probed
  /\ routeOf \in [Fs -> RetroRoutes \cup {"none"}]
  /\ hist \in [Keys -> Nat] /\ premised \subseteq Keys

\* I1 probe に合格していない保持規則は draft に届かない。回答で hold になった問いも、probe を通ってから届く。
I1_HoldsProbedBeforeDraft == \A h \in inDraft : verdict[h] = "pass"
\* I1b hold を黙って落とさない（保留にした問いは draft に載る）。
I1b_HeldNotDropped == drafted => held \subseteq inDraft

\* I2 probe に合格していない問いは利用者に提示されない（hold に変わった問いは I1 が見る）。
I2_QuestionsProbedBeforeAsk == \A q \in asked \ held : verdict[q] = "pass"

\* I3 flow.json を書いた後は、独立の検証を通るまで draft に進めない（draft がある間は未検証の書き込みが無い）。
I3_FlowVerifiedBeforeDraft == drafted => ~flowDirty
\* I3b 書き換わった・hold になった要素は、probe を通り直すまで pass と見なさず、draft にも載せない。
I3b_RewrittenReprobed ==
  /\ \A h \in rewritten : verdict[h] # "pass"
  /\ drafted => rewritten = {}
  /\ \A h \in inDraft : h \notin rewritten

\* I4 利用者への停止の合計は MAX_GATES 以下。数え漏れも禁じる（needs_answers へ入る遷移で必ず 1 増える）。
I4_GatesBounded == gates <= MaxGates /\ (phase = "needs_answers" => gates >= 1)
I4_GateCounted ==
  [][(phase' = "needs_answers" /\ phase # "needs_answers") => gates' = gates + 1
     /\ gates' \in {gates, gates + 1}]_vars

\* I5 全経路が有限で done / needs_input / needs_answers に着く。上限（周・起動数）に達して未検証が残るなら done にせず
\*    needs_input（loom.md:337）。
I5_CyclesBounded == cycles <= MaxCycles
I5_DoneMeansAllVerified == phase = "done" => Unresolved = {}
I5_Terminates == (phase \notin Stop) ~> (phase \in Stop)   \* 公平性（WF）の下で。設計者の Spec にも WF を付ける

\* I6 保存されるのは監査済みの版。done なら保存した digest は現在の木の digest と一致し、監査を通っている。
I6_SavedIsAudited == savedDigest # NoDigest => savedDigest \in audited
I6_DoneSavedCurrent == phase = "done" => (savedDigest = treeDigest /\ treeDigest \in audited)

\* I7 flowFramer にしか直せない符号は flow だけが直す。表に無い符号が出たら止まる（needs_input）。
I7_FramerOnlyByFlow == \A c \in FramerOnly : fixer[c] \in {"none", "flow"}
I7_UnknownCodeStops == (raised \cap Unknown # {}) => phase = "needs_input"
I7_RaisedResolvedAtDone == phase = "done" => \A c \in raised : fixer[c] # "none"

\* I8 回答の行が欠けた問いがあるあいだは進まない（停止しているか needs_input）。hold に変わった問いも、回答の行が先。
I8_NoProgressWithoutAnswers == (asked \ answered # {}) => phase \in {"needs_answers", "needs_input"}

\* C3 起動数。Workflow の起動 1 回につき runs が 1 だけ増える。上界 MaxRuns は門ではなく、門なしで有限な状態空間の上で TLC が確かめる。
RunsBounded == runs <= MaxRuns
RunsStep == [][runs' \in {runs, runs + 1}]_vars

\* C7 環境の契約（Env.tla が写した既存スキルの実契約）に対する設計側の義務。
\* audit が complete か、上の層・検証不能だけの needs_input を返したときだけ、loom は先へ進む（loom.md の受け取りの表）。
AuditStopsRespected == phase \in {"retro", "save", "done"} => auditOut \in {"complete", "ni_upper"}
\* retro は確定指摘のすべてに probe を起動してから行き先を決める（retro-core.mjs:71-78、retro-cli.mjs:98-102,119-130）。
RetroProbedBeforeRoute == seen \subseteq probed /\ probed \subseteq collected
\* 行き先は閉集合の中で、原因の層より下流へは行かない（方針・要求の指摘は目標か human だけ）。
RouteLandsInLayer == \A e \in seen : routeOf[e[1]] \in RouteAllowed(e[1]) /\ routeOf[e[1]] \in RetroRoutes
\* goal・human の行き先があれば利用者へ返して止まる（loom.md:311-340）。
\* 前提確認の probe は、同じ原因の鍵で PremiseThreshold 回差し戻した後にだけ起こり、3 回目の差し戻しの前に済んでいる（retro-core.mjs:17,297-310）。
PremiseOnlyAfterThreshold == \A k \in premised : hist[k] >= PremiseThreshold
\* 閾値に届いている鍵への差し戻しは、前提確認を済ませた後にだけ起こる（1 回の retro で閾値をまたぐ分は、実物も確認の前に足す）。
PremiseBeforeRework ==
  [][\A k \in Keys : (hist'[k] > hist[k] /\ hist[k] >= PremiseThreshold) => k \in premised]_vars
UserRoutesStop == (\E e \in seen : routeOf[e[1]] \in UserRoutes) => phase = "needs_input"
=============================================================================
