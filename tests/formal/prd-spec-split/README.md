# prd-spec 分割の受け入れモデル

prd-spec を単一責務のスキル群へ分ける設計が満たす不変条件 I1〜I8、起動数（C3）、既存スキルの実契約（環境、C7）を、設計より先に TLA+ で固定する。
作業契約は C1（不変条件）・C2（変異）・C3（起動数）・C7（環境）。旧 prd-spec の入れ子の再試行や段内の遷移は保存対象に含めない。

このモデルは、分割を設計した時点の契約の記録である。retro についての記述と、`retro-core.mjs`・`retro-cli.mjs`、ledger の層の写しと行き先の閉集合（`LAYER_MAP`・`ROUTE_LAYERS`・`target`）の行は、差し戻し先を決めていた旧い retro のもので、今のコードには無い。`prd-spec.js` を指す行も、#366 で消した旧 prd-spec のものである。今の retro は振り返るだけで、差し戻さない（[retro の詳細設計](../../../plugins/loom/skills/retro/references/design.md)）。

| ファイル | 役割 |
|---|---|
| `Acceptance.tla` | インターフェース変数、環境の静的な契約、I1〜I8・C3・環境に対する義務の性質。設計側の遷移は持たない |
| `Env.tla` | 環境モデル。audit の decide の全結果と、retro の収集・probe・行き先の決定を、コードの file:line から写した遷移（`AuditNext`、`RetroNext`） |
| `Reference.tla` / `.cfg` | 充足可能性の証拠（最小）。設計の答えではない。`Mut` 定数で変異に切り替わる |
| `check.sh` | Reference の全性質合格、必須の witness の到達、全変異の kill を 1 コマンドで確かめる |

## 実行

```bash
TLA2TOOLS=~/.local/share/tla/tla2tools.jar JAVA=java sh tests/formal/prd-spec-split/check.sh
```

`TLA2TOOLS` は必須、`JAVA` は既定が `java`。`PASS`/`KILLED` の行が並び、最後に `ALL OK`。生き残った変異や到達できない witness があれば `FAILED`（exit 1）。

## 不変条件と定義の対応

終端は `done`、`needs_input`（旧版の `blocked` はこの名前に統一した。上限に達して未検証が残る終端は loom.md:337 により needs_input）、`needs_answers`（利用者への停止、再開できる）。

| I | 内容 | 定義（Acceptance.tla） | 破る変異（Reference の `Mut`） |
|---|---|---|---|
| I1 | probe に合格していない hold は draft に届かない。回答で hold になった問いも probe を通ってから | `I1_HoldsProbedBeforeDraft`、`I1b_HeldNotDropped`（hold を黙って落とさない） | `draft_unprobed`、`drop_held` |
| I2 | probe に合格していない問いは提示されない | `I2_QuestionsProbedBeforeAsk`（hold に変わった問いは I1 が見る） | `pose_before_probe` |
| I3 | flow 書き込みの後、draft の前に独立の検証を通る | `I3_FlowVerifiedBeforeDraft` | `recount_noop` |
| I3b | 書き換わった・hold になった要素は probe を通り直すまで draft に届かない | `I3b_RewrittenReprobed` | `flow_keeps_verdict` |
| I4 | 利用者停止の合計は MAX_GATES 以下、数え漏れなし | `I4_GatesBounded`、`I4_GateCounted`（action property） | `gate_unbounded`、`gate_uncounted` |
| I5 | 全経路が有限で done / needs_input / needs_answers に着く。上限後に未検証が残れば done にしない | `I5_CyclesBounded`、`I5_DoneMeansAllVerified`、`I5_Terminates`（`~>`） | `no_limit`、`limit_done`（`I6_DoneSavedCurrent` も破る）、`spin`（周も起動も数えない再試行） |
| I6 | 保存は監査済みの版。done なら保存 digest = 現在の木 | `I6_SavedIsAudited`、`I6_DoneSavedCurrent` | `save_unaudited`、`save_stale` |
| I7 | framerOnly の符号は flow だけが直す。表に無い符号は needs_input | `I7_FramerOnlyByFlow`、`I7_UnknownCodeStops`、`I7_RaisedResolvedAtDone` | `framer_other`、`unknown_continue`、`skip_fix` |
| I8 | 回答の行が欠けた問いがある間は進まない（hold 由来も同じ） | `I8_NoProgressWithoutAnswers` | `resume_partial`、`hold_without_answer`（回答の行が無い問いを黙って hold にして進める） |
| C3 | Workflow の起動 1 回につき `runs` が 1 だけ増える。上界 `MaxRuns` は門ではなく、門なしで有限な状態空間の上で TLC が確かめる | `RunsBounded`、`RunsStep`（action property） | `audit_no_cap`（audit の段に上限が無い）、`premise_repeat`（前提確認を何度でも）で `RunsBounded`、`runs_double` で `RunsStep` |
| C7 | 前提確認の probe は同じ原因の鍵で閾値（2）回差し戻した後にだけ起こり、閾値に届いた鍵の差し戻しは確認の後 | `PremiseOnlyAfterThreshold`、`PremiseBeforeRework`（action property。1 回の retro で閾値をまたぐ分は実物も確認の前に足すので、閾値に届いている鍵への差し戻しだけを見る） | `premise_early`（差し戻し前に起こす）、`premise_skip`（飛ばして差し戻す） |
| C7 | `hist` は出来事ごとに +1（retro-core.mjs:358-360）。同じ鍵の出来事が 1 回の retro に 2 つあれば、その 1 回で閾値に届く | witness `WPremiseSecond`（前提確認が 2 回目の retro で起こる） | `hist_once`（鍵ごとに 1 回の retro で +1 だけの下近似）は `WPremiseSecond` を到達不能にする（`check.sh` の 2d） |
| C7 | 出来事の id は周を含み、再監査で同じ欠陥が出れば別の出来事として集め直す | witness `WRepeatRework`（同じ指摘が再監査で別の出来事として集め直され、もう一度行き先を決められる） | `collect_once`（二度集めない旧い理想化）は `WRepeatRework` を到達不能にする（`check.sh` の 2c） |
| C7 | audit が complete か上の層だけの needs_input のときだけ先へ進む | `AuditStopsRespected` | `audit_ni_other_continue`、`save_unaudited` |
| C7 | retro は確定指摘のすべてに probe を起動してから行き先を決める | `RetroProbedBeforeRoute` | `retro_skip_probe` |
| C7 | 行き先は閉集合の中で、原因の層より下流へ行かない | `RouteLandsInLayer` | `route_unconstrained`（方針の指摘を unit_impl へ） |
| C7 | goal・human の行き先があれば利用者へ返して止まる | `UserRoutesStop` | `ignore_goal_route` |

`check.sh` は、上界がきつい証拠（`MaxRuns` を 1 小さくすると `RunsBounded` が破れる）と、`collect_once` が `WRepeatRework` を消すことも確かめる。各変異で cfg の検査対象をその性質だけに絞り、「`Invariant X is violated`」（時相は `Action property X…`／`Temporal properties were violated`）が出ることを kill の条件にする。

witness（反例が出る = 到達できる）: `WDone`、`WNeedsInput`、`WGatesFull`、`WFramerFix`、`WAnsweredDone`、`WUnknown`、
`WConvDone`（問い → 保留 → probe → draft → done。**必須**。H2）、`WReworkDone`（差し戻しを経て再監査し done）、`WUpperProceed`（上の層・検証不能の needs_input を先へ進めて done）、`WUpperReworkDone`（差し戻しの後、再監査が上の層・検証不能で返っても先へ進んで done）、`WGoalStop`、`WRunsTight`（`runs` が `MaxRuns` に届く）、`WRepeatRework`（同じ指摘が再監査で別の出来事として集め直され、もう一度行き先を決められる）、`WPremise`（前提確認の probe が起こる）、`WPremiseSecond`（前提確認が 2 回目の retro で起こる）、`WAuditLimit`。性質が空虚に通っていないことの確認用。

## 環境モデル（Env.tla）の写し元

各遷移は実コードの条件を写す。`plugins/loom/skills/...` の相対で示す。`audit/` は行番号でなく関数名と止まる理由で引く（`decide` は `audit/scripts/audit-core.mjs` の段の決定）。

| 遷移・定義 | 写し元（file:line） | 内容 |
|---|---|---|
| `AuditNext` 段 | `audit/scripts/audit-core.mjs` の `decide` の `step`: plan（`--lenses` でも起動する。`planWanted`、`audit-cli.mjs` の `advance` の `plan_skipped`。計画役の落ちは試行の上限で止まる。S8 から、計画が既にある再計画では `--lenses` があっても `decide` の `attempts:plan` で止まる）、unit_verify、全文レビュー、file、probe（alias と global は別起動、`buildProbeQuery`） | 1 段 = Workflow 1 回。`auditSteps < MaxAuditSteps`（= `MaxAuditCycles × StagesPerCycle`）の間。起動を止める門は無い |
| `AuditNext` limit | 同 `decide` の「周の上限」（`DEFAULT_CONFIG.max_cycles`、周は `L.cycle - L.round_start`）、「起動数の上限」（`max_agents_total`） | いつでも起こりうる（上近似）。`auditOut = "limit"`、loom は止まって返す（needs_input） |
| `AuditNext` blocked | 同 `decide` の「進みの無い呼び出しが続いた」（失敗の連続）、「検査対象の単位が 0 件」、「読みを受け付けた単位が 1 つも無い」。対象の読み込みは `audit/scripts/audit-cli.mjs` の `currentAssets`（無いファイルは missing） | `auditOut = "blocked"` |
| `AuditNext` ni_other | 同 `decide` の「対象に受け持てる単位が無い目標の部分がある」、「計画の欠陥が巡で消えなかった」、試行の上限（`attempts:plan`・`attempts:unit_verify`。S8 から、計画の試行の上限は `--lenses` の再計画でも効く）、「計画役が利用者への質問を出した」 | 上の層以外の needs_input。loom は進めず止まる（`docs/design/loom.md` の受け取りの表、311-340） |
| `AuditNext` complete | 同 `decide` の `complete`。到達の条件は直前の「上の層（方針・要求）の指摘・群、または検証不能の指摘への判断が要る」の裏 | 確定指摘は下流の層（方式設計・詳細設計・実装）だけ。出来事 `<<f, 周>>` として集め（再監査で同じ欠陥が出れば別の出来事）、`audited` に `treeDigest` を入れ、retro へ |
| `AuditNext` ni_upper | 同 `decide` の「上の層（方針・要求）の指摘・群、または検証不能の指摘への判断が要る」 | 上の層（方針・要求）の確定指摘、または検証不能。loom は先へ進める（同上の表）。`audited` に入れ retro へ |
| `RetroNext`（収集） | `retro/scripts/retro-core.mjs:71-78`（`findings.confirmed` を `LAYER_MAP` で写して収集） | 出来事の id は周を含む（`:72` の `c${data.cycle}`）。`collected` は確定指摘のみ。検証不能は入らない |
| `RetroNext`（complete） | `retro/scripts/retro-cli.mjs:98-102` | 未処理の出来事が無ければ先へ（`save`） |
| `RetroNext`（probe） | `retro-cli.mjs:119-130`（未 probe の出来事すべてに `buildRetroQuery`）、`retro-core.mjs:136-139`（`dueEvents`）、`343-345` 付近のルート決定の前提 | `probed` に全部入れて Workflow 1 回。前に行き先は決めない（`RetroProbedBeforeRoute`） |
| `RetroNext`（前提確認） | `retro-cli.mjs:106-113`、`retro-core.mjs:297-310` | retro の開始時に `hist[k] >= PremiseThreshold`（2、`retro-core.mjs:17`）の鍵があれば起こる（`hist` は鍵ごとの差し戻し回数 = `route_history`）。retro の 1 回につき束ねて Workflow 1 回、鍵ごとに 1 度（`premised`）。この束が出来事を覆う（`probed`）。最初の retro は `hist` が空なので起きない。同じ鍵の指摘が 1 回の retro に 2 つあれば、その retro で閾値に届き、次の retro で起きる |
| `RetroNext`（行き先） | `retro-core.mjs:325-362`。行き先の閉集合は `ledger/scripts/contracts.mjs:222`（`target` の enum 7 つ） | `RouteAllowed` の範囲。goal・human は `needs_input`（337-347）。arch・unit_* は層のスキルを呼び直す（周 +1、起動 +1、版が変わるので `audit` へ戻す。`hist` を +1）。周の上限なら needs_input（loom.md:337）。notes だけなら `save` |
| `LayerMap`、`AuditLayers` | `ledger/scripts/canon.mjs:49-53`（5 層 → 目標・設計・実装、方針・要求 → 目標） | 静的な契約 |
| `RouteAllowed` | `retro-core.mjs:162-166`（`layerOf` は最上流の層を選ぶ）、`177-181`（`escalateLayer`: 実装 → 設計 → 目標）。層 4 つは `ledger/scripts/calls.test.mjs:405`（`ROUTE_LAYERS.length == 4`） | 行き先は原因の層から上流にしか動かない |
| probe の起動 | `probe/scripts/probe-cli.mjs:279-299`（`nextWaveOrHalt`: 時間・limit・rows の halt）、`workflows/probe-run.js:190-201`（波を順に流し、halt があれば新しい波を起動しない） | exam と judge の波は 1 Workflow の中で流れるので、probe の束の判定は 1 起動として数える |

### 抽象化した点

- audit の周（`MaxAuditCycles`、実物の `max_cycles` = 2）と、1 周の段の起動数（`StagesPerCycle`、plan・unit_verify・全文レビュー・file・probe の alias と global を数える）は別の定数。段は種類を区別せず「段」1 種にまとめ、1 回の audit で使える起動を `MaxAuditCycles × StagesPerCycle` までとした（上近似。実物の周は probe の取り込みで進む）。
- 失敗系（blocked・ni_other）は条件付きの実物を、いつでも起こる非決定の外乱にした（上近似）。limit（起動数 `max_agents_total` の上限を含む）もいつでも起こりうる非決定の結果にした（上近似。起動を止める門は無い）。
- 検証不能の指摘は ni_upper の条件にだけ使い、retro の収集には入れない（実物は確定指摘のみ収集）。
- 原因の鍵（実物は層・単位・原因の指紋・関門、retro-core.mjs:171-174）は定数 `KeyGroups`（`Fs` の分割。要素の集合そのものが鍵）で写す。同じ鍵に複数の指摘（出来事）が載りうる。`hist` は鍵ごとに、その retro で差し戻す出来事の数だけ足す。前提確認の条件 `hist[k] >= 2` と、retro の 1 回につき束ねて 1 回・1 鍵 1 度は鍵で見る。確認の結果で行き先が変わるところは、行き先を層の範囲で非決定にした（上近似）。
- 指摘の単位と test の有無による arch / unit_design / unit_test / unit_impl の振り分けは、層で許される行き先の集合 `RouteAllowed` に畳んだ。notes は audit の指摘の層からは出ない（進め方の出来事用）ので `RouteAllowed` に含めない。
- audit の通過（`audited`）は complete または ni_upper の返却時の `treeDigest`。再監査のたびに版が変わる前提（差し戻しで `treeDigest` が変わる）。

## インターフェース変数

設計者のモデルは `EXTENDS Env`（Env が Acceptance を EXTENDS）し、次の 25 変数を同じ名前と型で持つ。意味の原文は Acceptance.tla のコメント。

| 変数 | 意味 |
|---|---|
| `phase` | 文字列。`"done"` `"needs_input"` `"needs_answers"` が終端と停止。`"audit"` `"retro"` `"save"` は Env が使う |
| `cycles` | 周（再試行の辺と retro の差し戻し）の数 |
| `gates` | 利用者停止の数。`needs_answers` へ入る遷移で +1 |
| `verdict` | 各 hold・問いの `none`/`pass`/`fail`。独立した検証だけが `pass` にする |
| `inDraft` / `drafted` | draft に載った hold（held の問いを含む）/ draft を組み立てたか |
| `asked` / `answered` | 提示した問い / 回答の行が揃った問い |
| `held` | 回答で保留（hold）に変わった問い。以後は hold として probe と draft の対象（H2） |
| `rewritten` | 書き換え・生成された hold のうち probe を通り直していないもの |
| `flowDirty` | flow を書いて独立の検証をまだ通っていなければ TRUE |
| `raised` / `fixer` | flow-check が出した符号 / その符号を直した役 |
| `treeDigest` / `audited` / `savedDigest` | 現在の木の digest / audit が見た digest の集合 / 保存した版 |
| `runs` | 起動した Workflow の数（C3）。起動 1 回で +1。数えるだけで、止める門は無い |
| `auditOut` / `auditSteps` | audit の最後の結果 / 今の audit の周の段数（Env が管理） |
| `collected` / `probed` / `seen` | retro が収集した出来事 `<<f, 周>>` / probe を通した出来事 / 行き先を決めた出来事 |
| `hist` / `premised` | 原因の鍵（`KeyGroups` の要素）ごとの差し戻し回数 / 前提確認を済ませた鍵（retro の `route_history` と `premise_checks`） |
| `routeOf` | 指摘ごとの行き先（未決は `"none"`） |

定数: `Holds`、`Qs`（`Holds` と重なってよい）、`Codes`、`FramerOnly`、`Unknown`、`MaxGates`、`MaxCycles`、**`MaxRuns`**（起動数の上界。式の値を cfg に入れる。門ではない）、**`FPolicy` `FReq` `FArch` `FDetail` `FImpl`**、**`KeyGroups`**（原因の鍵ごとの指摘の集合の族。`Fs` の分割）（audit の確定指摘の集合。層ごと）。Env の定数: **`Mut`**（変異名。設計側は `"none"`）、**`MaxAuditCycles`**（audit の周の上限）、**`StagesPerCycle`**（1 周の段の起動数）。`MaxAuditSteps` は定数でなく `MaxAuditCycles * StagesPerCycle` の定義。`RunsOpen` は廃止した。

## 設計者のモデルの接続のしかた

1. `EXTENDS Env` し、25 変数すべてを状態に持つ。足りない内部変数は足してよいが、これらの意味は変えない。
2. 抽象化の対応を明示する。設計の各スキルの結果（probe の判定、静的再計数）を `verdict` / `flowDirty` / `audited` などの遷移に写す。
3. 利用者停止（settle の問い、goal の O<n>）は `phase' = "needs_answers"` への遷移で `gates` を 1 増やす。問いの提示は同じ遷移で `asked` を増やす。回答の保留は `held` と `rewritten` に入れ、`verdict` を `none` にする。
4. draft を組み立てて `phase' = "audit"`（`auditOut = "none"`、`auditSteps = 0`）にし、`Next` に `AuditNext` と `RetroNext` を含める。retro の後は `phase = "save"` で保存する。
5. 再試行の辺と差し戻しは `cycles` を増やし、上限で `needs_input` へ落とす。Workflow を起動する遷移は `runs` を 1 増やす。`MaxRuns` で起動を止めない（門を置かない）。
6. `Spec == Init /\ [][Next]_vars /\ WF_vars(Next)`。終端は `UNCHANGED vars` の遷移で閉じる。
7. cfg の `INVARIANTS` に `TypeOK` と `I1_`…`I8_`・`RunsBounded`・`AuditStopsRespected`・`RetroProbedBeforeRoute`・`RouteLandsInLayer`・`UserRoutesStop`・`PremiseOnlyAfterThreshold` を、`PROPERTIES` に `I4_GateCounted`、`I5_Terminates`、`RunsStep`、`PremiseBeforeRework` を並べる。`Reference.cfg` が見本。
8. 各 I を破る変異を足して kill を確かめる（Reference の `Mut` が見本）。

## Reference の範囲と限界

- 周: settle → probe →（fail なら再試行）→ 問いの提示（gate）→ 回答（保留を含む）→ probe → flow → 静的再計数 → next（draft または goal の gate）→ audit → retro →（差し戻しなら audit へ）→ save → done。定数は `Codes` 2 つ（c1・c3）、`FImpl = {fi, fj}` で `KeyGroups = {{fp}, {fi, fj}}`（fi と fj が同じ鍵）。状態数は distinct 14,529,643、generated 70,196,041、depth は 29 前後、約 22 分（12〜14 workers）。上限は `MaxGates` 2、`MaxCycles` 2、`MaxAuditCycles` 2、`StagesPerCycle` 1、`MaxRuns` 20。
- 起動数（C3）は門なしで数え、`RunsBounded` が上から確かめる。Reference の最大の `runs` は 20（`MaxRuns` = 19 では破れる）。この値は式 `6 + (A·S + 2) + C·max(2, A·S + 3)`（A = `MaxAuditCycles`、S = `StagesPerCycle`、C = `MaxCycles`）に一致する。6 = settle・probe・問いの保留後の probe・flow・再計数・draft、`A·S + 2` = 最初の audit と retro（前提確認 + probe）、`C` 本の周は front の再試行（settle + probe の 2）か差し戻し（再起動 1 + audit + retro = A·S + 3）。式は Reference の構造からの導出で、TLC が一致を確かめる。設計側の式は設計側の呼び出し点から導く。
- 範囲外: 方針・要求層の指摘への回答を audit が `answered` として受ける往復は写していない（retro が goal・human へ返して止まるところまで）。

## Design（設計のモデル）

`Design.tla` は `EXTENDS Env` で、Acceptance の 25 変数に設計固有の内部変数 10 個（`fails`・`form`・`und`・`chk`・`up`・`rc`・`sc`・`rep`・`hp`・`rs`）を足す。`Design.cfg` が定数と検査対象、`check-design.sh` が全検査（`TLA2TOOLS=... sh check-design.sh`。sandbox が `sh` を拒む環境では、同じ cfg を java で 1 性質ずつ流してよい）。

### 全体設計（先に固定した表。Design.tla はこの表を写す）

入口の構造: loom が唯一の router で、author は loom の mode（playbook）。並びは loom の scripts の mode モジュールの静的な並びで、author は状態も CLI も持たない。子スキルが止まったら、loom の既存の手順（`loom/SKILL.md` の手順 3）で、止まった子の CLI に `answer`・`config` を流し、同じ stateDir で loom の `next` に戻る。モデルは次の 4 つの表で固定する。

**(1) 状態変数**

| 変数 | 持ち主 | 意味 | 上限・不変 |
|---|---|---|---|
| `phase` | Acceptance | 並びのどこにいるか。`needs_input`・`needs_answers`・`done` が止まり | 停止中は並びの遷移が全て無効 |
| `runs` | Acceptance | 起動の数 | 上界 `MaxRuns`（`RunsBounded`）。再開で増えない |
| `cycles` | Acceptance | loom の周（retro の差し戻し。`L.cycle`、`loom-cli.mjs:134`） | `MaxCycles` = loom の `max_cycles`（`loom-core.mjs:12`・`cycleLimit` :125-126）。上限で `cycles#` の人間判断（`loom-cli.mjs:325`）。答えでの延長はモデルの外 |
| `sc` | Design | settle の周（settle の再試行・`flow` の直し・回答の再開・裁定の答え） | `MaxSettleCycles` = 子スキルの上限で、loom の config から渡す（audit の `AUDIT_LIMIT_KEYS`、`loom-core.mjs:14` と同じ型）。`cycles` とは別の数 |
| `gates` | Acceptance | 利用者への質問の停止の数 | 上限 `MaxGates` は `MaxSettleCycles` に等しい。門ではなく、`sc` の上限から導く（`I4_GatesBounded`） |
| `hp` | Design | 止まった子の戻り先。`none` は再開できない停止、`ruling` は settle の answer、他は loom の `next` で戻る phase（`audit` と起動段） | 停止中にだけ非 `none`（`D_HaltOnlyWhenStopped`） |
| `rep` | Design | 保存のとき、検証不能の一覧を報告に載せた | `ni_upper` で done なら TRUE（`D_UnverifiedReported`） |
| `rs` | Design | 最後の再開の種類（witness 用） | 性質に使わない |
| `fails`・`form`・`und`・`chk`・`up`・`rc` | Design | 連続不合格・問いの変換・undecided・前段の検査落ち・witness 用 | `D_TypeOK` |
| 他の Acceptance 変数 | Acceptance | 版・監査・指摘・履歴 | `Acceptance.tla` の表 |

**(2) 遷移**（loom の `decide`、`loom-core.mjs:311-` の順）

| 順 | loom の decide | モデルの遷移 | 備考 |
|---|---|---|---|
| 1 | 起動数 `max_agents_total` の上限 → `stop limit` | `BudgetLimit` + `Continue` | Workflow を起こす段の前でいつでも起こる（上近似）。config で上限を上げて `next`。`hp` に戻り先、数えた値は持ち越す |
| 2 | 未回答の人間判断（`openHuman`、:129）→ `needs_input` | `UserRoutes`（retro の `goal`・`human`）、Env の `cycles#` | 再開できない（`hp` = `none`）。回答の往復はモデルの外 |
| 3 | 保留中の rework | Env の `RetroNext` の rework 辺 | 差し戻しの再 draft。`cycles` +1 |
| 4 | 子スキルの停止（`halted_skill`）→ `answer`・`config` → `next` | `Continue`（audit の `limit`・`ni_other`、起動数の上限）、`RulingAnswer`（settle の hold・変換した問いの停止）、`Resume`（settle の問い） | 戻っても `runs`・`cycles`・`auditSteps`・`gates`・版を保つ（`StopReturnKeeps`）。`sc` は `Resume`・`RulingAnswer` だけ +1 |
| 5 | goal・mode の並び（静的） | `GoalRun` → `Triage` → `Flow0` → `Settle` → `Probe` → `AfterProbe` → `Pose` → `Flow` → `Recount` → `Draft` → audit → retro → `Save` | 検査落ちの再起動は `MaxCheckRework` まで。前段の順は goal → triage（設計文書の決定 15。`D_GoalFirst`）。decide の goal の再照合 `route:`・`baseline:` はモデルの外 |
| 完了 | `complete`（loom.md:319 の受け取り） | `Save` | `complete` と、検証不能だけの `ni_upper` は進める。後者は一覧を報告に載せる。draft が repo の受け持ちファイルと INDEX に直接書く（implement と同じ） |

再開できない停止（`hp` = `none`）: settle の周の上限、前段の検査落ちの上限、`Pose`・`Recount` の周の上限、表に無い符号、audit の `blocked`（`SKILL.md` の手順 3 で `blocked` は終了）、retro の `goal`・`human`、Env の loom の周の上限。

**(3) 不変条件・性質**

| 性質 | 内容 |
|---|---|
| `D_SettleCyclesBounded` | `sc` ≦ `MaxSettleCycles`（再開した後も） |
| `I5_CyclesBounded` / `I4_GatesBounded` | loom の周の上限（`MaxCycles`）。質問の停止の数の上限は `sc` の上限から導く（`MaxGates` = `MaxSettleCycles` を置き、門の条件 `GateOpen` は無い） |
| `RunsBounded` | `runs` ≦ `MaxRuns`。再開・裁定の後も破れない。`MaxRuns` − 1 では破れる（tightness） |
| `StopReturnKeeps` | 止まった状態から戻る遷移は数えた値を持ち越す。`sc` は回答の再開・裁定の答えだけ +1 |
| `D_GoalFirst` | goal は最初の起動で、triage の波は goal の 1 回と自分の検査落ちの再起動の後にだけある（`Init` の `phase` = `"goalrun"`）。変異 `triage_first`（triage → goal の旧い順）が破る |
| `D_HaltOnlyWhenStopped` | 戻り先は停止中にだけある |
| `AuditStopsRespected` | audit の `limit`・`ni_other`・`blocked` を飛ばして先へ進まない |
| `D_UnverifiedReported` | 検証不能だけの版を保存したら、一覧を報告に載せる（loom.md:319） |
| `D_UpperNotDone` | 上の層（方針・要求）の確定指摘は done に残らない（retro が `goal`・`human` へ写して止まる。loom の `openHuman` の型） |
| `D_HoldFailStops`・`D_ConvFailStops`・`D_UndecidedNotPass` | settle の止まる規則（既存） |
| `I1`〜`I8`・`C3` | Acceptance の受け入れ性質（既存） |

**(4) 変異と kill する性質**

対応の正本は設計文書（`docs/design/prd-spec-split.md`）の「停止規則」の表。`check-design.sh` の変異のループがその対応を実行する。ここには写さない。

廃止: `gate_unbounded`（門を外した。`I4_GatesBounded` が `sc` の上限から出る）、`ni_upper_save`（`ni_upper` は loom.md:319 に従い進めて保存する）。

### 設計の遷移と文書の呼び出し点

| 遷移 | 文書の呼び出し点 | runs |
|---|---|---|
| `GoalRun` | 前段の `goal`（最初の起動） | +1 |
| `Triage` | 前段の `triage` の波（goal の後）。検査落ちの再起動は `MaxCheckRework` まで（周を使わない）。超えたら `needs_input`（再開できない） | +1 |
| `Flow0` | 初稿の `flow` の波。`Triage` と同じ再起動 | +1 |
| `Settle` | `settle` の波（resolver 1 体） | +1 |
| `Probe` | probe 1 回（undecided は不合格） | +1（未検証があるとき） |
| `AfterProbe` | `settle` の CLI の取り込み。止まる規則 3 つ（hold・変換した問いは `hp` = `ruling` で再開できる。周の上限は再開できない）。`flow` の再計数の中の probe の不合格もここを通る | 0（周 +1） |
| `Pose` | 入口の質問の導出（静的）。周に余裕があるときだけ問う | 0 |
| `Flow` | `flow` の CLI check と、直すときだけ `flow` の波。符号の行き先は静的 | +1（書くとき） |
| `Recount` | `flow` の CLI の再計数。静的な再計数が落ちれば `flow` の波へ戻す（周 +1）。通れば書き換えた要素を probe 1 回 | +1（書き換えがあるとき） |
| `Draft` | `draft` の波 | +1 |
| `Gate` / `Resume` / `Answer` | goal の O<n>、settle の `answer`、回答のあとの再開（周 +1） | 0 |
| `BudgetLimit` / `Continue` / `RulingAnswer` | 起動数の上限、止まった子からの再開、settle の裁定の答え（周 +1） | 0 |
| `EnvAudit` / `EnvRetro` | Env の `AuditNext` / `RetroNext`（差し戻しの再 draft と前提確認の probe は Env） | Env が数える |
| `Save` | loom の `complete`。木が監査済みの版と一致すること。`ni_upper` も進め、報告に載せる | 0 |

### Design 固有の不変条件

表は上の「全体設計」の (3)(4)。旧 `D_UpperNotDone`（`phase = done` なら `auditOut = complete`）は loom.md:319 に合わせて、「done の `collected` に上の層の確定指摘が無い」に変えた。

受け入れの性質を破る変異は Reference と同じ名前（`pose_before_probe`、`no_limit`、`limit_done`、`spin`、`audit_no_cap`、`premise_repeat`、`premise_early`、`premise_skip` ほか）。`runs_unbounded` は廃止した（上界は `audit_no_cap`・`premise_repeat` が `RunsBounded` を破ることで示す）。`spin` は flow の再計数の再試行にも効く。
kill の判定は `check.sh` と同じ（cfg の検査対象をその性質だけにして、違反が出れば kill）。

### 定数と起動数（C3）

`Design.cfg`: `MaxGates` 2（= `MaxSettleCycles`。Acceptance の `I4_GatesBounded` のためだけに置く）、`MaxCycles` 2（loom の `max_cycles`）、`MaxSettleCycles` 2、`HaltPhases`（起動数の上限が止めうる段。前段・settle・`flow`・draft の前・retro の各系統の代表）、`MaxCheckRework` 0、`MaxAuditCycles` 1、`StagesPerCycle` 1、`MaxRuns` 26。`Holds` = {h1, h2}、`Qs` = {q1}、`Codes` = {c1, c2, c3}、`FImpl` = {fi}。状態数は 2,106,260 distinct（4 workers で約 2 分）。前段の検査落ち（`MaxCheckRework` 1）は状態数のため `Design.cfg` に入れず、witness（`WCheckRework`・`WFrontStop`）だけ 1 で流す。

起動数に固定の数値目標は置かない（C3 の再固定）。`MaxRuns` は式の値で、起動を止める門ではない。`check-design.sh` が `Design.cfg` の定数から式を計算し、`MaxRuns` と一致するか確かめる。

**式**: `W` = (3 + 2`R`) + (6 + `Sa`) + 4`SC` + `C` × (`Sa` + 3)
（`R` = `MaxCheckRework`、`Sa` = `MaxAuditCycles` × `StagesPerCycle`、`SC` = `MaxSettleCycles`、`C` = `MaxCycles`）

| 項 | 内訳 | 呼び出し点 |
|---|---|---|
| 3 + 2`R` | 前段: `goal`・`triage`・初稿の `flow` と、検査落ちの再起動（波ごとに `R` 回） | 前段 3 波（`prd-spec.js`。検査落ちの再起動は `MAX_CHECK_REWORK`） |
| 6 + `Sa` | 初回の通し: `settle` 1、probe 1、`flow` の書き換え 1、再計数の probe 1、`draft` 1、audit `Sa`、retro の probe 1 | `Sa` は文書の「起動数」の表（`Sa` = 29 + 4`K`）。実物の audit の段ごとの数は同表が引く audit-core.mjs |
| 4`SC` | `settle` の周ごと: `settle`・probe・`flow` の波・再計数の probe。周は draft の前だけで起こる（draft の後は loom の周）。再開（回答・裁定）は周を 1 つ使うだけで、起動数は足さない（`StopReturnKeeps`） | `SC` は子スキルの上限（loom の config から渡す。audit の `AUDIT_LIMIT_KEYS`、`loom-core.mjs:14` と同じ型） |
| `C` × (`Sa` + 3) | loom の周ごと（retro の差し戻し）: `draft` 1、audit `Sa`、retro の probe 1、前提確認の probe 1。差し戻しは `cycleLimit`（`max_cycles` = 2、`loom-core.mjs:12`・:125-126）に達すると `cycles#` の人間判断（`loom-cli.mjs:325`）で止まる。`L.cycle` は差し戻しごとに +1（`loom-cli.mjs:134`） | retro の前提確認: `retro-cli.mjs:106-113`、`retro-core.mjs:297-310`・358-360 |

起動数の上限 `max_agents_total`（`loom-core.mjs:316-319`）の停止と、止まった子の `answer`・`config` からの再開は、数えた値を持ち越すので式に項を足さない。旧式の「続きの run は +1」は、続きの run という概念をなくしたので消えた。

実物の値（`R` = 3、`Sa` = 33、`SC` = 2、`C` = 2）: 9 + 39 + 8 + 72 = **128**。

`check-design.sh` が、項ごとにその項だけが効く構成で上から（`MaxRuns` = W で `RunsBounded` が破れない）・下から（W − 1 で破れる）確かめる。

| 構成 | `R` | `Sa` | `SC` | `C` | W | 備考 |
|---|---|---|---|---|---|---|
| `Design.cfg` | 0 | 1 | 2 | 2 | 26 | 全性質が通る。上界（W に届かない。問いと単一の鍵では前提確認が起きない） |
| `tight-front` | 1 | 2 | 0 | 0 | 13 | 前段と `Sa` の項 |
| `tight-settle` | 0 | 1 | 2 | 0 | 18 | `4SC` の項 |
| `tight-combined` | 0 | 1 | 1 | 1 | 17 | `SC` と `C` の合成（前提確認なし。`P` = 0） |
| `tight-premise` | 0 | 1 | 0 | 2 | 18 | 前提確認の項（`C`）。同じ鍵に 2 つ（`fi`・`fj`）と別の鍵 1 つ（`fk`）。約 1,150 万 distinct、4 workers で数分 |
| `tight-halt` | 0 | 1 | 2 | 0 | 18 | 起動数の上限の停止を全段で許しても W を超えない |

`audit_no_cap`・`premise_repeat` は `tight-premise` の構成（W = 18）で `RunsBounded` を破る（門が無くても上界が効く証拠）。項が別の段階（前段 → settle の周 → draft → loom の周）で足し合わさるので、項ごとの確認と `tight-combined` で全体の式を代用している（全項を同時に動かす構成は、状態数が 1,000 万を超える）。


### 設計側の witness

`WDone`、`WNeedsInput`、`WGatesFull`、`WFramerFix`、`WAnsweredDone`、`WUnknown`、`WConvDone`（問い → 保留 → draft → done）、`WFormConv`、`WReworkDone`、`WUpperToRetro`、`WUpperSave`（検証不能だけの版を進めて保存し、一覧を報告に載せて done。旧 `WUpperReturn` の置き換え）、`WUpperReworkComplete`、`WGoalStop`、`WHoldStop`、`WConvStop`、`WUndecided`、`WRecountFail`、`WCheckRework`、`WFrontStop`、`WCapStop`（loom の周の上限で止まる）、`WSettleCapStop`（settle の周の上限で止まる）、`WRepeatRework`、`WPremise`、`WAuditLimit`、`WAuditResumed`・`WBudgetResumed`・`WRulingResumed`（止まった子を再開して done）、`WRulingStop`。`runs` が `MaxRuns` に届くことは、`MaxRuns` を 1 小さくして `RunsBounded` が破れる検査で見る。

`check-design.sh` は、変異 `collect_once` が `WRepeatRework` を到達不能にすることも確かめる（検査 2c）。

### 限界

- 方針・要求層の指摘への回答の往復と、loom の `cycles#` の答えによる周の延長、goal の再照合（`route:`・`baseline:`）は、モデルに無い。retro が `goal`・`human` へ返して `needs_input` で止まる。
- 前段の順は goal → triage（設計文書の決定 15）。モデルは `GoalRun` → `Triage` → `Flow0` の並びで、`D_GoalFirst` が順序を固定する。前段の各段の起動数は段ごとに閉じており（goal 1、triage・初稿の flow は各 1 + 検査落ちの再起動 `R` 以下）、順を直しても `MaxRuns` と状態数（2,106,260 distinct）は変わらない。
- `no_progress`、domain 評価の失敗による停止は、周の遷移と独立で、変異を置いていない。`budget` は `BudgetLimit` で上近似している。
- 変数は Holds 2・Qs 1・Codes 3 の小さい定数。
