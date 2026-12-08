# prd-spec を責務ごとのスキルに分ける設計

plugin `loom` の `prd-spec` を、判断を要する責務ごとのスキルに分け、既存の loom のスキル（ledger・goal・audit・probe・retro）と結合する設計。
`docs/design/loom.md` と同じ形で書く。責務の境界の基準は loom.md「責務の境界の基準」が持つので、ここでは定義し直さず適用する。
境界は段の名前でなく、コードから読んだ事実の地図（[付録](#付録-事実の地図)）から引く。

## 依頼者の決定

1. `prd-spec` を、責務が 1 つのスキルに分ける。
2. 分けたスキルは plugin `loom` に置く。
3. 既存の loom のスキルと最初から結合する。ledger が台帳を持ち、audit が監査を、probe が独立した確認を行う。retro が改善の記録と選別（telemetry・goal_selector・usage）を持つ。prd-spec も台帳の規則（ledger の import・契約ファイル・INV）を受ける。
4. `references/` の 14 ファイルは、名前で呼ばれたときだけ読む原則の単位にする。入口のスキルに「いつ使うか」の索引を置き、各役は当てはまる原則だけを読む。
5. 名前に `prd-` を付けない。要求文書と仕様書の両方を扱うため。既存の loom のスキル名とぶつけない。入口（今の `prd-spec`）を残すか、改名するか、loom の mode にするかは比較して推奨を決め、「利用者に聞くこと」に置く。

6. 検証・流れの反映・裁定は全部分ける。ただし分けて起動数が増えるなら設計の誤りとして作り直す（利用者の言葉は「全部分ける、ただしそんなに増える場合それ多分設計のミスな気がする」）。今の入れ子の再試行を波に機械的に写さず、loom 型に作り直す（[settle の周](#settle-の周)）。目標の起動数を守る。
7. 差し戻しは `loom.md` の「差し戻しの流れ」（311–340）に従う。retro が原因の層を決め、その層のスキルが原因の記述から作り直す。どのスキルの入力にも指摘の位置を置かない（`loom.md:338`）。

## 目次

- [結論](#結論)
- [背景](#背景)
- [パッケージと名前](#パッケージと名前)
- [責務の境界の基準の適用](#責務の境界の基準の適用)
- [段からスキルへの対応](#段からスキルへの対応)
- [制御ループの持ち主](#制御ループの持ち主)
- [settle の周](#settle-の周)
- [成果物の置き場](#成果物の置き場)
- [差し戻しと audit の停止](#差し戻しと-audit-の停止)
- [スキルの一覧](#スキルの一覧)
- [W の各ファイルの行き先](#w-の各ファイルの行き先)
- [契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖)
- [結合の禁止と不変条件](#結合の禁止と不変条件)
- [audit への結合](#audit-への結合)
- [probe への結合](#probe-への結合)
- [retro への結合](#retro-への結合)
- [原則の単位](#原則の単位)
- [静的な処理の置き場](#静的な処理の置き場)
- [スキル内の全ファイルの行き先](#スキル内の全ファイルの行き先)
- [Workflow source](#workflow-source)
- [起動数への影響](#起動数への影響)
- [関連する Issue](#関連する-issue)
- [外の参照の更新](#外の参照の更新)
- [実装の順序](#実装の順序)
- [未確認の前提](#未確認の前提)
- [やらないこと](#やらないこと)
- [利用者に聞くこと](#利用者に聞くこと)
- [付録 事実の地図](#付録-事実の地図)

## 結論

- 判断を要する責務を 4 スキルにする。仕分け（`triage`）、流れを閉じる（`flow`）、前提の裁定（`settle`）、書く（`draft`）。4 つは `fm-*` と同じ内部スキル（`disable-model-invocation: true`。`plugins/loom/README.md:27-31`）にする。
- 4 スキルの間の往復（裁定と flow の組み直し、改稿と監査の輪、利用者への質問）は、入口が持つ。入口は `next` を持つ router で、CLI の `next` が次に呼ぶスキルを返す（保存の段を持つ点は loom と違う。[入口](#入口author)）。`flow` と `settle` は互いを呼ばず、契約ファイルを残すだけにする。
- 要求・仕様の監査は audit の固定の観点にし、裁定とその確認は probe の問いの束にする。目標の契約は `loom:goal` を通して固定し、audit の検証を迂回しない。
- `doc_check.mjs`（4874 行）は無くす。workspace の読み書きは ledger の API に、静的な検査は各スキルの `scripts/` に移す。`formal-model` は fm-run に移さず、入口の `scripts/` に置く。
- `references/` の 14 ファイルは、10 の原則（1 ファイル 1 原則）と、行き先が別の 4 つに分ける。原則は移すだけで複製しない。
- 保存する文書の形（要求文書・仕様書・`.tbd.json`・INDEX）は変えない。`docs/` に書くのは入口だけにする。
- 実装は 12 の PR に分ける。旧 `prd-spec` は最後の PR まで動かし続けるが、移した部品は旧からも新の 1 か所を読む形にして、二重に持たない。

## 背景

`prd-spec` は 1 つのスキルが 13 の段（S0, 1, 2, 3, 3a, 3b, 4, 5, 6, 3a', 7, 8, 9。`plugins/loom/skills/prd-spec/SKILL.md:46-55`）を持つ。

| 塊 | 規模 | 根拠 |
|---|---|---|
| Workflow source `prd-spec.js` | 3207 行。純粋関数 67–739、段の関数 2359–3073、役の裁定・確認・収束の共有部 1105–2358 | `plugins/loom/workflows/prd-spec.js`（`// PURE_END` が 739 行） |
| `doc_check.mjs` | 4874 行。workspace モード 25（`WS_MODES`, 1827 行）と単体の検査 1（`runChecks`, 1442 行） | `scripts/doc_check.mjs` |
| 役の契約 `agent-contracts.md` | 882 行。9 つの役の節と W の書き手の表（113–129 行） | `schemas/agent-contracts.md` |

loom.md が決めた方向と食い違う点は次のとおり。

1. 1 つの Workflow が 12 の段を流し、1 回の起動に複数の責務の役が混ざる（[段からスキルへの対応](#段からスキルへの対応)）。loom.md は「Workflow の 1 回の起動は 1 つのスキルの波」と決める。
2. 往復の上限と停止理由が `prd-spec.js` の中に散る（[制御ループの持ち主](#制御ループの持ち主)）。
3. 台帳の規則を受けていない。`loom.md:68` は「台帳の規則はこれらに課さない」と書く。決定 3 でこの一文を改める（S12）。
4. 監査の役と裁定の確認の役が audit・probe と別に作られている。
5. telemetry と改善候補の選別が `prd-spec/scripts/` にある。

`plugins/loom/skills/` の他のスキルで、`prd-spec` の出力（`docs/specifications`・`.tbd.json`・INDEX）を契約として読むものは無い（grep で確かめた。`fm-run` が `docs/specifications/formal-method.md` を参照するだけ）。保存形を変えない限り、分割は他のスキルに波及しない。

## パッケージと名前

公開済みのスキルは `plugins/<plugin>/skills/<name>/` が実体で、`.agents/skills/<name>` が相対 symlink（`docs/guidelines/repository-operations.md` の「配置と配布」）。新しいスキルは `.agents/skills/<name>/` に実体を置いて作り、`manage-marketplace-plugin` で既存の plugin `loom` に足す。

| 名前 | 公開の種類 | 責務 |
|---|---|---|
| `triage` | 内部 | 依頼の仕分け。決定の起票、作る文書の単位（plan） |
| `flow` | 内部 | flow.json を作り、閉じる |
| `settle` | 内部 | 未決・組・指摘の裁定、利用者への質問の導出 |
| `draft` | 内部 | 要求文書・仕様書の本文と meta を書き、申告を返す |
| 入口（[利用者に聞くこと](#利用者に聞くこと) 1） | 公開 | 上の 4 つと goal・audit・retro を順に呼ぶ router。S0 と保存 |

既存の名前（`loom, ledger, goal, design, test, implement, verify, audit, probe, retro, locate`。`tests/loom-copies.test.mjs:13`）と `fm-*` に当たらない。以下、入口の名前は仮に `author` と書く。

4 つを内部スキルにする理由は、description の競合を作らないため。利用者が直接呼ぶのは入口だけで、description と trigger の設計は 1 つで済む。`loom` の description の対象外に「要求文書・仕様書の作成（author）」を、`author` の対象外に「目標の固定から差し戻しまでの通しの依頼（loom）」を書く（`loom.md` の「description の競合は loom で解く」と同じ型）。`goal/SKILL.md:9` の「対象外…（prd-spec）」も直す。

## 責務の境界の基準の適用

| 要素 | 判断を要するか | 置き場 |
|---|---|---|
| intake・flowFramer・resolver・writer | 要する | `triage`・`flow`・`settle`・`draft` |
| resolver-verifier | 要する（独立した確認） | probe（[probe への結合](#probe-への結合)） |
| implementer・grounding・crossDoc | 要する（固定した観点の監査） | audit（[audit への結合](#audit-への結合)） |
| flowCheck（`ROLE_OPTS` の `flowCheck`, `prd-spec.js:27-37`） | 要さない。Workflow が CLI を実行できないので、コマンドを走らせて stdout を写すために起動していた（`prd-spec.js:23-26` のコメント、`independentFlow` 1665–1692） | 役をやめる。CLI を router か各スキルの SKILL.md の手順が、書いた役と別のプロセスで実行する |
| `doc_check.mjs` の 25 モードと単体の検査 | 要さない | [静的な処理の置き場](#静的な処理の置き場) |
| telemetry・選別 | 要さない | retro の `scripts/` |

## 段からスキルへの対応

付録の地図から引いた。1 回の Workflow に 1 つのスキルの役だけが入るよう、役の単位で割る。裁定と検証と流れの反映は、今は 1 つの関数が項目ごとに逐次で往復している（`ruleAndVerify` 1513–1615、`settle` 1975、`verifyLeft` 2022、`settleRound` 2057）。これを波の間の契約で結ぶ（[settle の周](#settle-の周)）。

| 今の段（関数, 行） | 今の 1 回の流れに混ざる役 | 分けた後 |
|---|---|---|
| 1（`stage1` 2359） | flowCheck（reset）、intake | `triage` の波 1 回。reset と plan の検査は `triage` の CLI |
| 2（`stage2` 2404） | flowFramer、plan の検査 | `flow` の波 1 回（初稿） |
| 3（`stage3` 2457） | resolver、verifier、flowFramer（`settleRound`）、flowCheck | settle の周（settle → probe → flow） |
| 3a・3a'（`stageApply` 2486） | resolver（回答を当て flow.json も書く）、verifier、flowFramer、flowCheck | settle の周。回答の当てはめは `settle`、flow への反映は `flow` |
| 3b（`stage3b` 2524） | flowFramer（組み直し）、resolver、verifier | `flow` の波（組み直し）→ settle の周 |
| 4（`stage4` 2630） | flowCheck（`4-backup`）、writer | `draft` の波（初稿）。控えは `draft` の CLI |
| 5（`stage5` 2717） | implementer・grounding・crossDoc | audit |
| 6（`stage6` 2794 → `decide` 2829） | resolver、verifier、flowFramer、flowCheck | settle の周（入力が audit の要求・方針層の指摘） |
| 7（`stage7` 2853） | flowCheck（`7-backup`）、writer | `draft` の波（差し戻し。原因の記述から作り直す） |
| 8（`stage8` 2911） | 監査役と追加の監査役 | audit（変えた単位の hash だけ読み直される） |
| `finalHold`（3016） | resolver、flowCheck | `settle` の保持規則への変換（周の最後の状態遷移）で表す |
| 9（`stage9` 3064） | 無し | 入口の保存の CLI |

## 制御ループの持ち主

`loom.md:141-150`（スキル loom）と 311–340（差し戻しの流れ）の型にする。入口の CLI の `next` が契約から次を決める。周は入口が数え、単位ごとのやり直しは各スキルが数える。

| 上限・規則 | 今の置き場 | 持ち主 |
|---|---|---|
| `MAX_AUDIT_PASSES` = 4（54）の `pass` | `stage8` 3010 | 入口（`AUTHOR_STATUS.pass`） |
| `MAX_GATES` = `2 + MAX_AUDIT_PASSES`（60） | `needsAnswers` 2218 | 入口。利用者を止めた回数に、goal の needs_input（`O<n>`）と audit の needs_input（上の層の指摘・検証不能）も数える |
| `ASKS`・`canAsk` | 段ごと | 入口が `next` で決めて `settle` の入力 `allow_questions` で渡す |
| `MAX_SETTLE_ROUNDS` = 3（56） | `settle` 1975 | 入口が持つ「settle の周」の上限（既定 3）。項目ごとの回数でなく周の回数 |
| `MAX_CHECK_REWORK` = 3（55） | 段ごと | 各スキルが自分の波の中の検査落ちを数える |
| `STOP_REASONS`（669）`pass_limit`・`no_progress`・`budget`・`upstream_gap` | `finish` 944 | 入口（`AUTHOR_STATUS.stop_reason`） |
| `no_progress` | `stage8` と `stage7`（2872。blocking が残り改稿対象が無い） | 入口。audit の status と draft の status の件数を静的に比べる。`stage7` 側の条件も同じ比較に入れる |
| `budget` | loom が渡す残り | 入口は loom から呼ばれない（`loom.md:254` の辺に loom→author は無い）。入口の `init` が `--budget` を引数で受ける（既定は無制限）。loom から呼ぶ辺は足さない |
| `item_routes`・`routeRecurring` | `stage8` 2991 | 捨てる。再発は audit の持ち越しと retro の振り返りに任せる（決定 7） |
| `STAGE_KIND`・`boundary:kind`（678, 3167） | main loop | 要らなくなる（1 回の Workflow は 1 スキルの波） |

`flow` と `settle` は互いを呼ばず、契約ファイルを残すだけにする。`FLOW_PATCH` は作らない。回答や裁定を flow.json に写す判断は `flow` の役が行い、反映する裁定の ID は `SETTLE_STATUS.reflect` が示す。

## settle の周

利用者の決定 6 に従い、今の入れ子（rework 1 回 → rehold → convert → `fixFailed` → `verifyLeft` → `settleRound` 最大 3 回を項目ごとに逐次）を写さない。今の起動数を数えると、段 3 で 120〜198 回、段 6 で 338〜556 回になる（検証役の調べ）。新しい設計は 1 周を次の 3 つの波にする。

1. `settle` の波（resolver）。未裁定または不合格の全項目を 1 回でまとめて裁定する。
2. probe（`settle` の SKILL.md の手順が問いの束を書いて呼ぶ。1 回の Workflow の中で exam の波と judge の波が回る: `probe-core.mjs:170-185` の `decide` が `exam`→`judge`→（`plan`）→（`group`）の順に返す）。裁定と決定と flow の要素を束で検証する。
3. `flow` の波。回答か裁定の反映が要るときだけ。

その後で入口の `next` が契約から次を決める（収束、次の周、利用者への質問、保持規則への変換）。

**目標の起動数（守る値）。** 1 段あたり、典型は 3〜4 回、最悪は周の上限 × 3 に probe 以外の一括反映 1 回を足した程度（上限 3 なら 10 前後。それ以上は設計の誤りとして作り直す）。数え方は[起動数への影響](#起動数への影響)。

**項目の状態遷移。** 再試行を項目の状態として ledger に置く。状態は `ruled` → `verified`／`failed(n)` → 周を重ねて `hold`（保持規則に変換）か `question`（聞ける段のみ）。`failed` の連続回数が 2 になった項目は次の周の resolver の入力で変換を指定される。周の上限に達した項目は、残りを全て `hold` にして終わる（今の `finalHold`）。

**今の再計算できない状態の行き先。** 検証役の調べによる一覧に、新設計での扱いを決めた。

| 今の状態（行） | 新設計 |
|---|---|
| `holdFails`（1094） | 項目の連続失敗回数として `settle` の ledger に置く |
| `holdOrders`（1247） | 要らない。連続失敗回数と `allow_questions` から resolver の入力を CLI が毎周導く |
| `entryState.holds`（1241） | 要らない。裁定に周の印（`cycle`）を持たせ、今の周で増えた hold を導く |
| `cycleKinds`（1309） | 同上（`cycle` の印から導く） |
| `wasQuestion`（1522）、`before`（1493） | 項目に前の周の種類（`prev_kind`）を持たせる |
| `entryDigest`（1516）、`framed.ledger`（1517） | 要らない。`FLOW_STATUS` の digest が持つ |
| rework 済み・rehold 済み・convert 済み（1488）・`askVerifier` 再問（1478）・`rewriteHolds` 済み・`settleRound` 回数・domain 評価失敗（1603） | コード位置の印は全て項目の状態と周の数に置き換える。domain 評価が修正後も落ちた項目は `blocked` 状態にし、入口の `next` が `blocked` で止める（今の 1603 の run 停止と同じ） |
| `claimedIssues`（1792）・`ruleIssues`（1818）・`ruleUnruled`（1810） | flow の静的な指摘（`conflicts`・`stale_refs`）は `FLOW_STATUS` に載り、次の周の `settle` の入力の未決になる。状態は持たない |
| `reflectFc`・`reflectLater`（1980） | `SETTLE_STATUS.reflect`（反映が要る裁定の ID。3a は 3b へ持ち越す） |
| `gatePassed`（2202） | `AUTHOR_STATUS.gates` |
| `skipped`（1556） | 捨てる（probe が全件を検証するので「変化なしで飛ばす」判断が要らない） |
| `answersFree`（2490） | 回答ファイルの digest から入口が導く |
| 再計算できるもの: `carry`（reconcile 1116）、`seen`/`failedFlow`、`wrote`/`unchecked`、`claimedIssues` | 状態に持たない。`unchecked` は digest の照合で置き換える（[照合の連鎖](#照合の連鎖)） |

**変わる振る舞い。**
- 検証に落ちた項目の即時の 1 回の直しは、次の周の一括再裁定になる。
- 落ちた項目の変換（問い・保持規則）は、同じ波の中でなく、連続失敗 2 回目の周で起きる。
- flow への反映は、裁定のたびでなく周に 1 回の波にまとまる。
- 項目の検証役の細かい種類分け（要素の検証・変換後の問いの再検証）は、probe の 1 つの束にまとまる。
- 保存する文書の形は変えない。

## スキルの一覧

### triage

- 責務: 依頼（`input` と回答）を、確定・決定・未決に仕分け、作る文書の単位（plan）を決める。
- 判断: 依頼語から作成対象を決める（原則 `doc-split`）。決定を起票する（`agents/intake.md`）。
- 所有する値: 決定 `D-`（decisions）、`open.json` の triage 分の `O-`、plan（`units`・`docs`・`covers`）。段 1 の後は誰も書かない（`agent-contracts.md:113-129` の `decisions.json`・`plan.json` の行）。
- 読む契約: 入口の入力（`AUTHOR_INPUT`）。
- 書く契約: `TRIAGE`（plan）、`TRIAGE_DECISIONS`（決定）、`TRIAGE_STATUS`（plan の検査の結果と `plan_sha256`。`plan_sha256` は CLI が plan 本文から計算して書き、agent は写さない）。
- 静的な処理: `plan`（`wsPlan` 3987）、`place` の一部、`precedent.py`（先例の収集。[W の各ファイルの行き先](#w-の各ファイルの行き先)）。
- 使う原則: `doc-kinds`、`doc-split`、`question-policy`、`fixed-premises`。

### flow

- 責務: 項目から flow.json（流れとマス）を作り、閉じているかを検査する。回答で組み直し、裁定を反映する。
- 判断: 流れの分岐・マスの欠け・未決の起票（`agents/flow-framer.md`）。flowFramer の 3 つの仕事（初稿、`3b-reframe` の組み直し、`<段>-settle` の裁定の反映。`workflow-io.md` §4）を 1 つの役で受ける。
- 所有する値: flow.json、flow が起票する `O-`（`out/flow/open.json`）。
- 読む契約: `TRIAGE`、`TRIAGE_DECISIONS`、`SETTLE_RESOLUTIONS`（反映する裁定）、`SETTLE_ANSWERS`（組み直しの入力の回答）。
- 書く契約: `FLOW`（flow.json）、`FLOW_STATUS`。`FLOW_STATUS` は CLI が書き、`flow_digest`、`doc_check flow --rulings` 相当の検査結果（`open_ids`・`pair_keys`・`stale_refs`・`codes`）、検査した時点の裁定の digest（`resolutions_digest`）を持つ（[契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖)）。
- 静的な処理: `flow`（`wsFlow` 3837）、`conflicts`（`wsConflicts` 3950）、lint、domain 軸の観点（`domainAspects` `doc_check.mjs:3977`）。
- `FLOW_PATCH` は作らない。今の 3a・3a' は resolver が回答を当てて flow.json を書く例外（`ownsFlowOf` 737 行付近）で、flowFramer の仕事と同じ（`stage3b` が 3a の裁定を `reflectLines` で組み直しと同時に写す。`prd-spec.js:2520-2540`）。反映する裁定の ID を `SETTLE_RESOLUTIONS` から読んで書くのは役の判断なので、静的なパッチにせず `flow` の役が行う。flow.json の書き手は `flow` だけになる。
- 使う原則: `domain-check`、`doc-kinds`、`fixed-premises`。

### settle

- 責務: 未決・組・決定が要る指摘・新しい TBD を裁定し、回答を台帳に当て、決められないものを質問か保持規則にする。
- 判断: 裁定の種類（`agents/resolver.md` の「裁定の種類」）、質問の要否（`question-policy`）。
- 所有する値: resolutions（`RS-`）、検証の合否（旧 `verifications.json`）、`questions`、`holds`、`about`・`answered`・`superseded`・`missed`。
- 読む契約: `TRIAGE`、`TRIAGE_DECISIONS`、`FLOW`、`FLOW_STATUS`、audit の要求層の指摘・検証不能（入口が未決として渡すもの）、`AUTHOR_INPUT`（回答）。
- 書く契約: `SETTLE_RESOLUTIONS`、`SETTLE_QUESTIONS`、`SETTLE_STATUS`。
- 呼ぶスキル: `probe`（裁定の確認）。確認を `settle` の役にしない。
- 静的な処理: `questions`・`answers`・`report` の導出（3165・3141・3216 行）、決定の台帳の規則（`agent-contracts.md:137` の「決定の台帳」の規則の検査）、sha の照合。
- 使う原則: `question-policy`、`citation`、`doc-kinds`、`domain-check`。

### draft

- 責務: 要求文書と仕様書の本文と meta を書く。差し戻しの原因の記述から作り直す。
- 判断: 本文に書く内容。決定の台帳にない規範を作らない（`agents/writer.md`）。
- 置き場: audit の `--target` は repo のファイルで、stateDir 内の入力は goal が拒む（`audit-cli.mjs:135-155` の `resolveFiles`、`goal-cli.mjs:123-127` の `rejectInside`）。implement も repo 上の受け持ちファイルに書く（`implement/SKILL.md:74`）。これに揃え、`draft` は 作業ディレクトリ `<work>/docs/`（入口が `--work` で渡す。`stateDir` の隣で repo の外。audit は `path.resolve(repo, p)` で絶対 path も受けるので repo 内に置く必要が無い: `audit-cli.mjs:135-139`。implement は専用の作業ディレクトリを持たず repo の受け持ちファイルに書くので `.gitignore` の追加も要らない）に本文を書く。他スキルの `<stateDir>/<skill>/` には置かない（`loom.md:276`、INV-2）。`docs/` へ書くのは入口の保存だけ。
- 読む契約: `TRIAGE`、`TRIAGE_DECISIONS`、`FLOW`、`SETTLE_RESOLUTIONS`、retro の `routes.json`（原因の層と原因の記述）。
- 書く契約: `DRAFT_STATUS`（文書の digest・申告・`undeclared`・単体の検査の結果・読んだ `resolutions_digest`）。
- 差し戻し: 入力は原因の記述の一覧だけで、指摘の位置・項目キーは受け取らない（`loom.md:338`）。どの文書のどの箇所を直すかは writer の判断。再監査の範囲は audit の hash の持ち越しが決める。
- 静的な処理: `doc`・`lint`・`snapshot`・`diff`・`runChecks`・`prd-graph`・`backup`・`restore`・`init`（既存文書を作業ディレクトリへ写す）。
- 使う原則: `doc-structure`、`req-writing`、`io-example`、`trace-ids`、`citation`、`doc-kinds`。

### 入口（author）

- 責務: S0（workspace・許可）、router（CLI の `next`）、保存、事後報告の導出。
- 成果物を書く点: `loom.md:144` は loom が成果物を書かない router だと言う。入口は router である一方、保存の段で `docs/`・INDEX・Issue・`tests/formal/<topic>/` を書く。この点で loom と型が違うので、「loom 型」でなく「`next` を持つ router に、保存の段を足したもの」と呼ぶ。保存の段は判断を持たない静的な処理だけ。案 C（loom の mode）を退ける理由は、成果物を書く責務を loom に入れると `loom.md:144` が崩れるため。
- 所有する値: `AUTHOR_INPUT`、`AUTHOR_STATUS`、保存先の `docs/`、INDEX、`report`、`tests/formal/`。
- 呼ぶスキル: `triage`・`flow`・`settle`・`draft`・`goal`・`audit`・`retro`。

### 目標の契約（goal）

`audit` の `init` は `out/goal/goal.json` が契約に適合し `unmet` が 0 件で、照合済み版が契約版と一致することを要求する（`audit/SKILL.md:38`、`audit-cli.mjs:84-87`）。Lean の照合が入る（#335、`goal/SKILL.md:62,78`）。`loom.md:539` が目標の照合を goal の外に置かないと決める。したがって `loom:goal` を通し、迂回しない。

- 入力を作るのは `triage`。goal の入力の逐語の引用（`〔request: …〕`）の選定は判断なので、入口にさせない。`triage` の intake 役が、依頼から `goal.md`（`- G1: … 〔request: …〕`）を書く。要求文書は `docs[].covers` が `[]` で（`agent-contracts.md:317,328`）、目標の項目は plan の文書の `concern` から作る。`goal.md`・`request.md`・`decisions.md` は 作業ディレクトリ（`<work>/goal/`）に置く（stateDir の外。`goal-cli.mjs:123-127`）。
- 入口が `loom:goal` を呼ぶ。goal の `needs_input`（`O<n>`。`goal/SKILL.md:105`）は利用者への質問で、`MAX_GATES` に数える。回答は `answer` で goal に流す。
- 実行環境: goal は Lean の検証器のビルドを前提にする（`goal/SKILL.md:62`）。入口の SKILL.md の「実行環境と権限」に、Lean のビルドと `plugins/loom/README.md` の導入手順を足し、`repository-operations.md` の `prd-spec` の節（83–84 行）を更新する。

## W の各ファイルの行き先

置き場は loom.md:276-285 の規則に従う。`<stateDir>/<skill>/` はそのスキルの台帳と写し、`<stateDir>/out/<skill>/` は契約ファイル。契約ファイルを書けるのはそのスキルの scripts だけ（ledger の API 越し。INV-2, `loom.md:251`）。`agent-contracts.md:113-129` の全行を載せる。

| W のファイル（今の書き手） | 新しい持ち主 | 置き場 | 備考 |
|---|---|---|---|
| `input.md`、`answers/g<n>.md`（司令塔） | 入口 | `out/author/input.json`（`AUTHOR_INPUT`）、回答は `answers` の配列 | 逐語を JSON の文字列で持つ。他のスキルは読むだけ |
| `precedent.json`（司令塔が `precedent.py list`） | `triage` | `out/triage/precedent.json` | 過去の run の `TRIAGE_DECISIONS`・`SETTLE_RESOLUTIONS` を、利用者が渡す過去の `stateDir` から ledger の読み出しで集める。分割前の run の W（旧形式）は読まない（`agent-work.md` の移行コードを書かない規則）。この結果として旧 run の先例は失われる |
| `decisions.json`（intake）、`plan.json`（intake） | `triage` | `out/triage/decisions.json`、`out/triage/plan.json` | 段 1 の後は誰も書かない |
| `open.json`（intake と flowFramer の 2 者） | 2 者に分ける | `out/triage/open.json`（triage 分）、`out/flow/open.json`（flow 分） | 書き手が 1 者になる。読む側（`settle`・`draft`）は 2 つを合わせる。`O-` の採番が衝突しないよう、書き手の CLI が接頭辞（`O-T`・`O-F`）を付ける。この ID の形が保存する文書に出ないかは未確認（未確認の前提の 6） |
| `flow.json`（flowFramer、3a・3a' の resolver） | `flow` | `out/flow/flow.json` | resolver の例外をやめる |
| `resolutions.json`（resolver） | `settle` | `out/settle/resolutions.json` | sha の照合は下の連鎖 |
| `routes.json`（resolver。段 6 のみ） | なくなる | — | audit の要求層の指摘は `settle` の入力の未決になる（[audit への結合](#audit-への結合)）。`routes.json` の名前は retro の差し戻し先の契約（`loom.md:334`）が使うので、混同しないよう `settle` は同名を持たない |
| `verifications.json`（resolver-verifier） | `settle` | `<stateDir>/settle/`（台帳。probe の答えを CLI が取り込んで書く） | 検証する役が書くのでなく、`settle` の CLI が probe の答えを規則で写す |
| `questions.md`、`questions.json`（`doc_check questions` の導出物） | `settle` | `out/settle/questions.json`。md は入口が `questions.json` から描く | 導出物。2 ファイルの rename の片落ち（`agent-contracts.md` の W の節の末尾）は 1 契約になって消える |
| `report.md`（`doc_check report` の導出物） | 入口 | `out/author/report.json`。md は入口が描く | `SETTLE_RESOLUTIONS`・`AUDIT_STATUS` から導く |
| `<kind>-<topic>.md`・`.meta.json`（単位の writer） | `draft` | `<work>/docs/`（入口が `--work` で渡す、repo の外の作業ディレクトリ） | `docs/` へは書かない。audit の `--target` が repo のファイルを要るため（`audit-cli.mjs:135-155`）、`<stateDir>/draft/` には置かない。既存文書と `.tbd.json` は入口の引数で渡し、`draft` の `init` が作業ディレクトリへ写して `.tbd.json` を meta の `tbd` に写す |
| `<kind>-<topic>.tbd.json`（司令塔の `place`） | `draft` の `init` の入力 | 入口の引数 | |
| `findings/r<n>-<役>-<文書>.json`（各監査役） | audit | audit の台帳と `status-<phase>.json`（`AUDIT_STATUS`） | `usage.py:185` の glob をやめる（[retro への結合](#retro-への結合)） |
| `checks/plan.json` | `triage` | `TRIAGE_STATUS` | |
| `checks/flow.json`・`conflicts.json` | `flow` | `FLOW_STATUS` | |
| `checks/doc.json`・`doc` の lint | `draft` | `DRAFT_STATUS.checks` | |
| `checks/audited-<n>.snapshot.json`（監査役だけが保存） | audit の単位の hash | `AUDIT_STATUS.units[].hash` | [契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖) |
| `checks/diff-audited-<n>.json` | `draft` | `DRAFT_STATUS.undeclared` | 改稿前後の項目ごとの diff と writer の申告の静的な比較 |
| `checks/*.stray.json`、`tree-digest` | `draft`（stray）、入口（保存前の tree digest） | | |
| `tx/<token>/*` | ledger の workspace API | `<stateDir>/<skill>/tx/` | 台帳か本文の控えと戻し。各スキルが自分の置き場で持つ |
| `tmp/<label>/`（役の作業用） | 各スキル | `<stateDir>/<skill>/tmp/<label>/` | 片付けは ledger の API（`doc_check` の `--sweep` が持っていた仕事） |

保存先の `docs/` に書くのは入口の保存の CLI だけにする。比較の単位は[照合の連鎖](#照合の連鎖)で決めた。

## 契約ファイルと照合の連鎖

REQUIRES の 12 のキー（`prd-spec.js:634-646`）が段ごとの state の必須欄を並べ、実際にはほかに `passed`・`failed_ids`・`missed`・`about`・`answered`・`new_tbd`・`open_tbd`・`superseded`・`deferred`・`covers`・`entry_digest`・`reframed`・`roles_by_item`・`resolutions_sha256`・`fixed_sha`・`tx`・`notices` などが流れる。全部の欄の生まれる所と使われる所は付録にある。欄の行き先は次のとおり。

| 欄 | 持ち主 | 契約 |
|---|---|---|
| `units`、`covers`、`plan_sha256` | `triage` | `TRIAGE`、`TRIAGE_STATUS` |
| `fixed_sha`、`entry_digest`、`open_tbd`、`new_tbd`（`resetEntry` 2312 が決める入口の基準） | `draft`（既存文書の基準）、`triage`（決定側） | `DRAFT_STATUS`、`TRIAGE_STATUS` |
| `flow_digest` | `flow` | `FLOW_STATUS` |
| `about`・`passed`・`failed_ids`・`questions`・`holds`・`answered`・`superseded`・`missed`・`resolutions_sha256`・`deferred` | `settle` | `SETTLE_RESOLUTIONS`・`SETTLE_QUESTIONS`・`SETTLE_ROUTES`・`SETTLE_STATUS` |
| `audit`・`pending`・`tree_digest` | audit と入口 | `AUDIT_STATUS`、`AUTHOR_STATUS` |
| `docs`・`settled_written`・`revised`・`undeclared` | `draft` | `DRAFT_STATUS` |
| `gate`・`gates`・`pass`・`reframed`・`integrity`・`notices`・`tx` | 入口 | `AUTHOR_STATUS` |

登録は `contracts.mjs` の `REGISTRY`（333–348 行）に、`dir` をスキル名にした項を足す。`entryFor`（353 行）が書く口を `(持ち主, file)` で引くので、持ち主と契約が 1 対 1 になる。種類は、そのスキルを作る S で、そのスキルといっしょに登録する（先に登録すると、入口の名前が未決のうちに `dir` を決めることになる）。

INV-3(a)（`contracts.test.mjs:345-353`）は、`loom` 以外の全てのスキーマに、object を閉じ、欄の名前に `by`・`caller` の語を置かないことを要求する。上の契約はこれに従い、呼ぶ側や生成したスキルを示す欄を持たない。

### 照合の連鎖

今の `unchecked`（`prd-spec.js:1073-1080`）は、最後の独立な `doc_check flow` より後に resolver が台帳を書いた印である。resolver は台帳の kind・`supersedes`・hold で、flow.json を変えずに flow の指摘と `stale_refs` を変える。印は `issue`（1180 行）で付き、1190 行で消え、`independentFlow`（1665–1692）が別の agent に flow を数え直させ、`exitViolation`（3074–3086）が段の出口で残りを違反にする。つまり「裁定の台帳の版」と「flow を数えた版」の対応を、agent の呼び出しの前後関係で守っていた。

分けた後は、版の対応を契約の digest で結ぶ。

- `SETTLE_RESOLUTIONS` は自分の digest（`resolutions_digest`）を持つ。
- `FLOW_STATUS` は、検査した時点の `flow_digest` と `resolutions_digest` と `decisions_digest` を持つ。`flow` の CLI が書く（書いた役と別のプロセスで、flow を数える）。
- 入口の `next` は、`FLOW_STATUS.resolutions_digest` が今の `SETTLE_RESOLUTIONS` の digest と違えば、`flow` の CLI の静的な再計数（旧 `doc_check flow --rulings`。`prd-spec.js:1673` が静的に呼ぶ）を流す。波は起動しない。再計数が指摘を返したときだけ、次の周の `flow` の波に反映を回す。一致するまで `draft` も次の `settle` の波も呼ばない。
- `settle` が probe の答えを取り込むとき、問いの束に載せた `resolutions_digest` が今の台帳と違えば取り込みを拒む。旧 `--expect-resolutions`・`--expect-decisions` の照合（`agent-contracts.md:123,137-139`）と同じ働きを、`settle` の CLI が持つ。
- `draft` は writer が読んだ `resolutions_digest` を `DRAFT_STATUS` に載せ、入口が今の台帳と照らす（旧 `absorbWriter` の `noteIntegrity`, 2606–2608）。

**監査した版が保存される保証。** 比較の単位が違う 2 つを使い分ける。
- 入口の検査は木単位。`DRAFT_STATUS.tree_digest`（作業ディレクトリの全文書の digest。旧 `tree-digest` 4336）を、audit を呼んだ時点で `AUTHOR_STATUS.audited_tree` に控える。保存の前に、今の `tree_digest` と一致しなければ保存しない。
- audit の `units[].hash` は segment 単位（`audit-cli.mjs:153` の `splitAssets`）で、入口は比べない。`loom.md:319` と同じく、保存の前に入口が audit の `next` を 1 回流す。変わった segment があれば audit が読み直し、無ければ持ち越して `complete` を返す。
- 旧 `audited-<n>` の snapshot と `diff --expect` は、上の 2 つに置き換わる。申告漏れ（`undeclared`）は `draft` の CLI が、改稿前後の項目ごとの diff（旧 `diff` 4302）と writer の申告を静的に比べて `DRAFT_STATUS.undeclared` に書く。入口はこれを retro に渡す記録とし、追加の監査役の起動はしない（audit が変えた segment を全て読み直すため）。

`integrity`（`goal_selector.py:72` の R4 が数える）は、上の照合が食い違った事実の一覧として `AUTHOR_STATUS.integrity` に入口の `next` が書く。名前を変えない（[retro への結合](#retro-への結合)）。

## 結合の禁止と不変条件

INV-1〜5 は `loom.md:248-254` が正本。ここには写さず、新しいスキルが足す辺と変更だけを列挙する。

- INV-5 の呼び出しの向きの閉集合に足す辺（`loom.md:254` の表への追記）:
  - `author` → `triage`・`flow`・`settle`・`draft`・`goal`・`audit`・`retro`
  - `settle` → `probe`
  - `triage`・`flow`・`draft` → 無し（他のスキルを呼ばない。`flow` が裁定を読むのも `settle` が `flow` を読むのも、契約の読み出しで、呼び出しではない）
  - 既存の `audit` → `probe`、`audit` → `goal`、`retro` → `probe` は変えない。
- 誰が probe を呼ぶか。`loom.md` は probe を `audit`・`retro` が呼ぶ（`loom.md:254`）と書くが、`probe` の節（`loom.md` の「判断：audit の全体の段は…`loom:probe` を呼び」）は呼ぶ側を知らないことを契約の欄で守ると書く。新しく `settle` も呼ぶので、呼ぶ側は「問いの束を書いて `loom:probe` を呼ぶスキルの SKILL.md の手順」とし、probe は呼ぶ側を導かない。入口が probe を呼ぶ案は採らない（入口は INV-5 の辺に probe を持たず、判断の確認の責務も持たないため）。
- INV-3(a): 上の契約に caller を名指す欄を置かない。probe の答えは `PROBE_ANSWER`（`dir: 'probe'`）に書かれ、`settle` は自分が書いた問いの `bundle_id` で引く。
- INV-3(c)・INV-1: router（`author`）は並びの表で下のスキルの名前を持つ。これは loom だけに認めた例外（`loom.md:257`）と同じ理由で、例外を `author` に広げる必要がある。広げるかは[利用者に聞くこと](#利用者に聞くこと) 2。広げない場合は、`AUTHOR_STATUS` にスキル名を入れず、`next` の標準出力だけが名前を持つ形にする。
- INV-1: 4 スキルは ledger の `api.mjs` だけを import する。旧 `doc_check.mjs` の関数を移すときも、兄弟の `scripts/` を import しない（`draft` と `flow` が同じ解析（`idsIn`・`ANY_ID_IN_TEXT`、`doc_check.mjs:33`）を使うときは、解析を ledger の純粋関数にするか、各自が持つ。ledger に置く場合は S1 で決める）。
- 検査の登録: `tests/helpers/loom-inv-fixtures.mjs` の `LOOM_NAMES`・`SIBLINGS`・`CASES` と `tests/loom-copies.test.mjs:13` の `LOOM_NAMES` に、`triage`・`flow`・`settle`・`draft`・入口の名前を足す。名前が普通の語（`flow`）なので、「誤って拾わないこと」（`loom.md` の INV の節）の fixture に `flow`・`draft` を足し、違反が 0 件であることを確かめる。

## audit への結合

運べるもの（コードで確認）:
- `--lenses` で観点を渡すと計画役を飛ばせる（`audit-core.mjs:1009` の `needPlan = !L.user_lenses.length`）。標準観点 S1（通読）は常に足される（29–31）。
- 単位（segment）の hash と持ち越しで、変わらない単位を読み直さない。
- 根拠の段と主張の種類の閉集合。全文レビュー（`full_reviewer`）。
- 指摘の `layer`（`contracts.mjs:96`。`AUDIT_LAYERS` は `canon.mjs:50`: 方針・要求・方式設計・詳細設計・実装）。route・direction・item・cause・blocking の欄は足さない（決定 7。`loom.md:264` は呼び手都合のスキーマ拡張を退ける）。
- 範囲を絞った再監査は、hash の持ち越しが賄う。変えた segment だけが読み直される（`audit-cli.mjs:153`）。旧 `roles_by_item`・`scopedAuditPlan`・`undeclaredByDoc`・`item_routes` は要らなくなる。

運べないもの（差分）と決め方:

| 差分 | 決め方 |
|---|---|
| 役ごとの排他な観点（1 つの欠陥を 1 つの観点だけが持つ） | `--lenses` で渡す観点（`id`・`name`・`procedure`）に、持たないものを `procedure` の文で書く。audit のスキーマは変えない |
| 観点ごとのモデル（旧 implementer・grounding は opus、crossDoc は sonnet） | audit の `roles.json` の役のモデルで賄う。観点ごとの差は付けない。文書の品質への影響は S8 で実測し、足りなければ「利用者に聞くこと」に上げる |
| cross-doc の全文書の同時読み | `full_reviewer`（観点に縛られず全単位を 1 体で読む）が受け持つ。観点としての cross-doc は置かない |

**文書監査での layer の付け方。** `UPPER` は方針・要求（`audit-run.js:68`）。文書では次のように付けさせる（観点の `procedure` に書く）。
- 方針: 依頼の読み違い（goal の項目を満たさない）。
- 要求: 前提・決定・flow の誤り（旧 `origin` が `text` 以外のもの）。
- 実装: 本文の書き方の誤り（旧 `origin: text`）。
- 方式設計・詳細設計: 使わない。

**audit の停止。** 確定した方針・要求層の指摘・群と検証不能で、audit は `needs_input` で止まる（`audit-core.mjs:1070–1080`）。全体の段で probe も呼ぶ（1068）。入口の扱い:
- 方針層は、`loom.md` の差し戻しの表（「方針・要求（目標） → 利用者」）どおり利用者に聞く。`MAX_GATES` に数える。
- 要求層と検証不能は、まず `settle` の入力にする（指摘の主張を未決として渡し、`settle` が根拠から裁定するか、聞ける段なら質問にする）。`settle` の裁定を audit の `answer`（`--id --text`）に流す。`settle` が質問にしたものだけが `MAX_GATES` に数える。audit の停止の意味は変えない。
- audit の probe 呼び出しは audit の中の波で、入口の `next` は意識しない。起動数の勘定には入れる。

`draft` の検査は audit が呼ばない。結果は `DRAFT_STATUS.checks` の契約で渡し、audit は `draft` の scripts を import も呼びもしない（INV-1、`loom.md:250`）。観点の `procedure` には「機械で判定するもの（語尾・曖昧語・ID の参照・trace・判定表と流れの網羅）は指摘しない」と書く。

## 成果物の置き場

`loom.md:276-285` と INV-2（251）に従い、自分の `<stateDir>/<skill>/` と `out/<skill>/` にだけ書く。他スキルが読む本文は repo のファイルにする。根拠は、loom で implement の成果物を audit が読む経路（implement は repo の `u.paths` に書き `out/implement/status.json` に指紋を返す: `implement/SKILL.md:74-75`。audit は `--target` の repo ファイルを読む: `audit-cli.mjs:135-155`）。

| 成果物 | 置き場 | 読む側 |
|---|---|---|
| 要求文書・仕様書の本文（作業中） | `<work>/docs/`（`draft` が書く） | audit（`--target`）、`settle` の問いの束（`--context` でなく probe の `readable_files`） |
| 目標の入力（request・decisions・goal.md） | `<work>/goal/`（`triage` が書く。goal は stateDir 内の入力を拒む: `goal-cli.mjs:123-127`） | `loom:goal` |
| probe に渡す裁定・決定の写し | 問いを書いた `settle` 自身の `<stateDir>/settle/`（audit が自分の snap を指すのと同じ型） | probe（`probe-cli.mjs:93-96`） |
| 契約ファイル | `out/<skill>/`（ledger の API 越し） | 他のスキル（`readContract`） |
| 保存した文書・INDEX・`tests/formal/` | `docs/`・`tests/formal/`（入口の保存の CLI だけが書く） | 利用者 |

## 差し戻しと audit の停止

`loom.md:311-340` に従う。audit の結果は retro が読み、原因の層を決めて `routes.json` に戻す先を書く。入口の `next` が層から呼ぶスキルを引く（要求→`settle`、実装→`draft`、方針→利用者。方式設計・詳細設計は文書では使わない）。呼ばれたスキルへの入力は原因の記述で、指摘の位置は渡さない（`loom.md:338`）。`draft` は原因の記述から、直す文書と箇所を自分で決めて作り直す。再監査の範囲は audit の hash の持ち越しが決める。周は入口が数え、単位ごとの作り直しは `draft` が数える（上限で `needs_input`）。audit の停止の扱いは[audit への結合](#audit-への結合)。retro の層の表に文書の行を足す必要があるかは未確認の前提 11。

## probe への結合

resolver-verifier の検証の対象は 4 種類（`agents/resolver-verifier.md:16-53`）。resolutions の裁定、decisions（intake の既定・先例・不変条件）、flow の要素の出典、自由記述の回答の対応づけ。これを `settle` が 1 つの問いの束にまとめて probe にかける。flow の要素と decisions の検証も `settle` の束に入れる理由は、確認の合否（旧 `verifications.json`）の持ち主を 1 つにするため。生成した `triage`・`flow` が自分の出力を判定しない。

verdict の閉集合は、旧 verifier の fail の 5 種（`insufficient_grounds`・`value_as_method`・`not_reproduced`・`decidable`・`mapping`。`agents/resolver-verifier.md:16-53`）と合格を覆う。probe は問いごとの verdict の閉集合を問いが持つ（`probe-core.mjs:226` の `it.verdicts.includes(rep.verdict)`）ので、`settle` が次の集合を問いに載せる。

| verdict | 意味 | 旧 |
|---|---|---|
| `pass` | 合格 | pass |
| `insufficient_grounds` | 出典が無い・実在しない・値が出典に無い | `insufficient_grounds` |
| `value_as_method` | 価値の判断を方法論で決めた | `value_as_method` |
| `decidable` | 決まるのに問いか保持規則にした（出典を `source` に 1 つ） | `decidable` |
| `mapping` | 回答の当てはめが問いの範囲を超える | `mapping` |

`not_reproduced`（`measured` の evidence の file・line に同じ文字列があるか）は、命令の実行を要さず、ファイルの行を開いて文字列を照らすだけの静的な検査である。probe の `not_reproduced`（`contracts.mjs:310` の verify 側の verdict。コマンドを実行して再現するもの。実行は verify だけ、`loom.md:199-200`）とは別物で、同じ名前を使うと混ざる。行き先は `settle` の CLI の静的な検査（`measured` の evidence を取り込みの前に開いて照らす）にし、probe の verdict には入れない。この検査は旧名のまま `not_reproduced` と呼ばず、`evidence_not_found` に改める。

必要な変更:
- `REGISTRY`（`contracts.mjs:333-348`）に `SETTLE_QUERY`（`dir: 'settle'`、`file: /^probe-query-[a-z0-9_-]+\.json$/`、`PROBE_QUERY_SCHEMA`）を足す。今は `PROBE_QUERY` が `dir: 'audit'`（343 行）、`RETRO_QUERY` が `dir: 'retro'` で、持ち主が違う。
- `probe-cli.mjs:71` の `loadQuery` は、`PROBE_QUERY` と `RETRO_QUERY` を名前で順に試す。`settle` を足すと兄弟の名前を足す形になる。ledger が「問いの契約の種類の一覧」（`PROBE_QUERY_SCHEMA` を持つ項の一覧）を export し、`loadQuery` がそれを引く形に変える（INV-3(c) を保つ）。
- 問いの束の facts は読めるファイルを指す（`PROBE_QUERY_SCHEMA` の `units` の `path`・`file`・`start`・`end`）。裁定と flow の要素は台帳の JSON なので、`settle` の CLI が検証用の写し（裁定ごとの本文・evidence・`answered_by` の回答の行）を `<stateDir>/settle/` に書き、`units` で指す。問いの `readable_files` は `{file, start, end}` を `existsSync` で読む（`probe-cli.mjs:93-96`）。audit も自分の `stateDir` の写し（`H.writeSnap`）を指す。`settle` も自分の `<stateDir>/settle/` に書いた写しを指し、他スキルの `stateDir` は指さない（`loom.md:276`）。

probe の答えを適用するのは `settle` の CLI の機械的な規則にする。`verdict` が `pass` なら検証済み、それ以外なら不合格として項目の状態を `failed(n)` に更新する。不合格の項目は次の周の `settle` の波で一括して再裁定される（その場の即時の差し戻しはしない。[settle の周](#settle-の周)）。判断を要する適用は無いので、生成した resolver が自分の検証を裁くことも、`settle` の役が probe の答えを解釈することも無い。sha の照合は[契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖)のとおり。

## retro への結合

retro は status の `events` を集めて probe にかけ、戻す先を `routes.json` に書く（`retro/SKILL.md:24`）。`prd-spec` から移すのは、その流れと別の仕事、スキル自体の run の実測の記録と改善候補の選別。retro の `scripts/` に静的な処理だけを足す（retro は判断の役を持たない）。

| ファイル | 行 | 行き先 |
|---|---|---|
| `skill_telemetry.py` | 349 | retro の `scripts/telemetry.mjs` |
| `goal_selector.py` | 232 | retro の `scripts/selector.mjs` |
| `usage.py` | 357 | retro の `scripts/usage.mjs` |
| `telemetry.md` | 80 | retro の `references/` |
| `precedent.py` | 107 | `triage` の `scripts/precedent.mjs` |

Python を Node に移す理由は、読む契約を ledger の `readContract` で読む（INV-4）ために、ledger の API（Node）を import する必要があるため。ledger を呼べない Python に契約を読ませる経路は、ledger の外で `stateDir` を開くことになり INV-2 に反する。移植の費用（約 940 行とテスト）は S10 に含める。言語を Rust にしない理由は、ledger と既存の scripts が Node で、読む契約が ledger の API 越しだから。

契約の保ち方:
- `goal_selector.py` の入力の名前は変えない: `status`（R2）、`missed_count`（R3）、`integrity_count`（R4。`goal_selector.py:72`）、`undeclared_count`（R5）ほか（R1 の欄は `goal_selector.py` の先頭で確認する）。retro は `AUTHOR_STATUS`（`status`・`stop_reason`・`integrity[]`・`missed[]`・`undeclared{}`・`gates`・`pass`）から読み、件数は retro が数える。欄の名前を変えると R1〜R5 の選別が静かに外れる。
- `usage.py:185` は `W/findings/r*-*.json` を glob している。retro が他のスキルの W を直接 glob する形（INV-2・INV-4 に反する）はやめ、audit の `AUDIT_STATUS`（`status-<phase>.json`）の `findings.confirmed`・`findings.verdict_counts` と、新しい `item`・`severity` の欄を `readContract` で読む。`usage` の「指摘の件数・blocking の件数・当たった項目」はこの契約から数える。
- telemetry が読む transcript（`agent-*.jsonl`、`usage.py:206`）は ledger の外のデータで、引数で渡された path を読む。ledger を通さない読み出しは、transcript のような `stateDir` の外のファイルだけに限る（INV-2 は `stateDir` の中が対象）。

## 原則の単位

置き場は `loom.md:209-210`（原則は plugin `loom` の中に 1 原則 1 ファイルで置き、索引は scripts が組む）に合わせる。原則はスキルにしない。判断を持たないスキルが増えるため。`plugins/loom/references/doc-principles/<名前>.md` に 1 ファイル 1 原則で置き、front matter に `use_when`（1 行）と `readers`（読む役）を持たせ、索引は入口の CLI（`author principles`）が front matter から組む。`loom.md:210` の audit の計画役に渡す設計の原則の集合（pstack の 11）は、対象の repo によらない設計と構造の原則で、これとは別の集合なので、置き場の親（`references/`）だけを共有し、ディレクトリを分ける。

`disable-model-invocation` は `fm-*` の内部スキルが使っている（`plugins/loom/README.md:27-31`）ので、repo の仕組みとして使える。ただしこれはスキルの frontmatter の値で、ファイルの原則には使わない。原則は SKILL.md を持たない単なるファイルなので、自動で起動する経路が無く、名前で読まれたときだけ読まれる。

14 ファイルの行き先:

| ファイル（行） | 行き先 | 読む役 |
|---|---|---|
| `prd-and-spec.md`（595） | `doc-principles/doc-kinds.md` | triage・flow・settle・draft・audit の 3 観点 |
| `fixed-premises.md`（37） | `doc-principles/fixed-premises.md` | triage・flow |
| `document-structure.md`（450） | `doc-principles/doc-structure.md` | draft |
| `document-splitting.md`（159） | `doc-principles/doc-split.md` | triage |
| `requirement-writing-rules.md`（277） | `doc-principles/req-writing.md` | draft・audit の implementer 観点 |
| `io-example.md`（126） | `doc-principles/io-example.md` | draft |
| `traceability.md`（139） | `doc-principles/trace-ids.md` | draft・audit の cross-doc 観点 |
| `domain-analysis.md`（93） | `doc-principles/domain-check.md` | flow・settle |
| `question-policy.md`（123） | `doc-principles/question-policy.md` | triage・settle |
| `citation-policy.md`（97） | `doc-principles/citation.md` | settle・draft・audit の grounding 観点 |
| `permissions.md`（62） | 入口の `references/` | 入口（原則でない。S0 の利用者の設定） |
| `telemetry.md`（80） | retro の `references/` | retro |
| `workflow-io.md`（260） | 各スキルの `references/` に分割 | 各スキルの設計 |
| `quality-checklist.md`（51） | 消す | 読む側が `SKILL.md:236` の表の 1 行だけ |

`doc-kinds`（595 行）は 1 ファイル 1 原則に収まるかを S2 で確かめる。`prd-and-spec.md` は §1〜§11 の節に分かれ、節ごとに読む役が違う（`agent-contracts.md` が §5・§7・§11.7 を引く）。節ごとの読み手が分かれるなら、節ごとに複数の原則に割る（未確認の前提の 7）。

`check_unlinked_prose.py`（94 行）は、読む側が `quality-checklist.md` の項目 12 だけ（`quality-checklist.md:24,29`）。両方を消す。#12 の較正の知見（候補の 89% が偽陽性で、過剰なのは反復される定型句だけ）は `req-writing.md` の「冗長な記述」の節（旧 §7）に 1 段落で移す。消す前に、`quality-checklist.md` の 12 項目の全てに行き先（doc_check の検査・audit の観点・原則の本文）があることを S2 で表にして確かめる。

呼ばれ方。役の起動プロンプトが原則名を挙げ、役はその原則だけを読む。報告に、適用した原則名と、それで変わった判断を対で書かせる（#268 の 1。「読まずに適用したことにする」の防止）。本文は写さない。入口の SKILL.md の索引は、`author principles` が組んだ表（原則名・1 行の用途・読む役）を載せる。索引の本文を手で保たず、`doc-principles/` の front matter から導くので、原則の追加で索引が古くならない。

## 静的な処理の置き場

`doc_check.mjs` の 25 モードと単体の検査は判断を要さない。言語は決定的な処理の第 1 候補が Rust だが（`docs/design/skill-design-patterns.md:98-110`）、Node（`.mjs`）にする。理由は、読む・書く対象が ledger の API（Node）であること、Workflow source と 1 つの写しを共有する関数があること（`<ledger-checks>` の区間。`loom.md` の「Workflow source の写し」）。この理由を S1 の PR に記録する。解析の重い部分は既に Rust（`prd-graph`）に出ている。

| モード（関数, 行） | 置き場 |
|---|---|
| `put`・`del`・`backup`・`restore`・`stash`・`unstash`・`reset`・`sha`・`get`・`view`・`describe`（`wsPut` 3047、`wsDel` 3103、`wsBackup` 2281、`wsStash` 2304、`wsRestore` 2328、`wsReset` 2372、`wsSha` 2893、`wsView` 2911、`wsGet` 2933） | ledger の workspace API（`openWorkspace`）。持ち主は `import.meta.url` から導く |
| `plan`（3987）、`place`（2515）の取り込み | `triage` の `scripts/`。`place` の本文の配置は `draft` の `init` |
| `flow`（3837）、`conflicts`（3950） | `flow` の `scripts/` |
| `questions`（3165）、`answers`（3141） | `settle` の `scripts/` |
| `doc`（4036）、`snapshot`（4279）、`diff`（4302）、`runChecks`（1442）、`lintResult`（3723） | `draft` の `scripts/` |
| `tree-digest`（4336）、`index`（4406）、`report`（3216） | 入口の `scripts/` |
| `contract`（4185。役の契約の節を渡す） | 各スキルの `references/` の節構成に置き換える。`CONTRACT_SECTIONS`（`doc_check.mjs` の 4132–4147 行付近）が持つ「役ごとに読む節」は各役の prompt の節の参照になる |
| `formal-model`（`wsFormalModel` 4485–4716） | 入口の `scripts/formal-model.mjs`（下） |

`formal-model` は fm-run に移さない。fm-run は PRD・仕様書の作成やレビューを対象外とし（`fm-run/SKILL.md` の description の対象外）、対象を変えない。`wsFormalModel` は、保存する仕様書から TLA+ のモデルと有界のモデル検査の入力を書き出す静的な生成器（判断を持たない）で、保存の段（`tests/formal/<topic>/` への写し。`SKILL.md` の保存の手順）と同じ時点で動くので、入口の `scripts/` に置く。#260 の「`formal-model` の警告」は、この置き場で行う。

`doc_check.mjs` が実行時に読む次のものは移し先を決める。

| 読むもの | 移し先 |
|---|---|
| `schemas/agent-contracts.md`（`CONTRACT_FILE` 4118、`OWNERSHIP` 4119） | 各スキルの `references/` に役の節を分ける。W の書き手の表は[W の各ファイルの行き先](#w-の各ファイルの行き先)の表と `REGISTRY` に置き換える（所有は ledger の API が強制する） |
| `references/domain-analysis.md` の `^## 2\. `（3973、`domainAspects` 3977） | `flow` の `scripts/` が `doc-principles/domain-check.md` を読む |
| `scripts/prd-graph`（`GRAPH_BIN` 2444。wrapper は `../../../crates/prd-graph` を相対で引く） | `draft` の `scripts/` と `flow` の `scripts/` が、それぞれ wrapper を持つ（wrapper は 23 行で、`CRATE_DIR` の相対 path を直す）。crate は `plugins/loom/crates/prd-graph` のまま。crate の名前は決定 5 の対象（スキルの名前）に入らないので変えない |
| `references/prd-and-spec.md` §11.1 を指すメッセージ（256・425・982・3562 行） | `doc-kinds` の同じ節を指す |

`CARRY_SUFFIX`・`carryPathOf`・`carryShapeOk`（`tools/sync-bp-criteria.mjs:7` が import する）は `draft` の `scripts/` に移し、この import を更新する。

## スキル内の全ファイルの行き先

`git ls-files plugins/loom/skills/prd-spec` は 82 ファイル。種類ごとの行き先と、各完了条件を支えるテストを書く（テストの名前の `新` は、その S で作るもの）。

| ファイル | 行き先 | 支えるテスト |
|---|---|---|
| `SKILL.md` | 入口の `SKILL.md`（流れ・中継・保存。判断の手順は各スキルへ） | 入口の `author-cli.test.mjs`（新） |
| `agents/intake.md`（78） | `triage/agents/` | `triage.test.mjs`（新） |
| `agents/flow-framer.md`（121） | `flow/agents/` | `flow.test.mjs`（新） |
| `agents/resolver.md`（160） | `settle/agents/` | `settle.test.mjs`（新） |
| `agents/resolver-verifier.md`（59） | `settle/references/` の問いの手引きに写す（probe の問いの `guide` 文の元）。役としては消す | `settle.test.mjs` の問いの束の fixture |
| `agents/writer.md`（128） | `draft/agents/` | `draft.test.mjs`（新） |
| `agents/implementer.md`（71）・`grounding.md`（62）・`cross-doc.md`（54） | audit の観点の `procedure` と排他の表（`audit/references/` の文書観点の節） | `audit` の固定の観点の fixture（S8） |
| `agents/flow-check.md`（28） | 消す（役をやめる） | — |
| `schemas/role-map.md`（46） | 消す。責務の宣言は各スキルの `SKILL.md`、書き手は `REGISTRY` | `loom-inv.test.mjs`（INV-2・INV-4） |
| `schemas/agent-contracts.md`（882） | 各スキルの `references/`（役の節）、`contracts.mjs`（形）、`doc-principles/`（観点の守備範囲は audit の `references/`） | `contracts.test.mjs` |
| `scripts/doc_check.mjs`（4874） | [静的な処理の置き場](#静的な処理の置き場) | 下のテストの移し先 |
| `scripts/prd-graph`（23） | `draft`・`flow` の `scripts/` | `tests/` の prd-graph の呼び出しの検査 |
| `scripts/precedent.py`（107） | `triage/scripts/precedent.mjs` | `test_usage_and_precedent.py` の precedent 部を移す |
| `scripts/goal_selector.py`・`skill_telemetry.py`・`usage.py` | retro の `scripts/` | `test_goal_selector.py`・`test_skill_telemetry.py`・`test_usage_and_precedent.py` の usage 部を移す |
| `scripts/check_unlinked_prose.py` | 消す | `tests/prose.py` と共に消す |
| `references/*`（14） | [原則の単位](#原則の単位) | `tests/prd-spec-request-words.test.mjs`（`doc-split` を読む） |
| `evals/evals.json` | 入口の `evals/` | 入口の evals |
| `evals/trigger-evals.json` | 入口の `evals/`。内部スキルの 4 つは trigger を持たない | trigger-evals の実行 |
| `tests/prd_script.py`（`PRD_PATH` が `workflows/prd-spec.js`） | 各 Workflow source の node の harness（audit の `test-harness.mjs` と同じ型）に置き換える | 各スキルの `*-run` の純粋関数のテスト |
| `tests/test_prd_pure.py`・`test_prd_stages.py`・`test_run_each.py`・`test_launch_reasons.py`・`test_prompt_budget.py`・`test_workflow_meta.py`・`stages_client.py` | 各 Workflow source の node のテストに分ける（段の遷移の列は入口の `next` のテストへ） | 同上 |
| `tests/test_doc_check.py`・`test_doc_check_workspace.py`・`test_lint.py`・`test_formal_checks.py`・`test_ledger.py`・`test_ledger_read.py`・`test_ownership.py`・`test_structural_findings.py`・`test_normative_feedback.py`・`test_single_responsibility.py`・`test_permissions.py`・`doc_check_client.py`・`doc_check_worker.mjs`・`node_worker.py`・`fixtures/` | 対応するモードの移し先のテストへ分ける（workspace は ledger、plan は triage、flow は flow、doc・lint は draft、formal は入口）。`test_ownership.py`・`test_single_responsibility.py` は所有の強制が ledger の API に移るので、`workspace.test.mjs`（新、ledger）の所有の検査に置き換える | 各スキルの node テスト |
| `tests/test_request_words.py` | 根のテスト `tests/prd-spec-request-words.test.mjs` に統合 | 同左 |

各テストの分け先は名前から引いた。`test_doc_check.py` が 1 ファイルで plan・flow・doc を混ぜている可能性は、各 S の始めにテスト関数を分類して確かめる（未確認の前提の 8）。外のテスト `tests/test_prd_spec_codex_runner.py` は `:14`（`test_prd_stages` の import）と `:66`（`loom:prd-spec-run` の名前）も更新する（[外の参照の更新](#外の参照の更新)）。

## Workflow source

「Workflow の 1 回の起動は 1 つのスキルの波」に従い `prd-spec.js` を割る。範囲は関数単位で、新しい制御（[settle の周](#settle-の周)）に合わせて切る。1105–2358 の共有部は、項目ごとの逐次の再試行（`ruleAndVerify` 1513–1615、`fixFailed` 1634、`convertFailed`、`reholdFailed` 2110–2129、`verifyLeft` 2022、`settle` 1975）を持つので、移さない関数を明示する。

| 新しい source | 取る関数（行） | 取らない関数 |
|---|---|---|
| `triage-run.js` | `stage1` 2359 の intake 部、`header`、plan の差し戻しの数え（`rework`） | `resetEntry` 2312（CLI の `init` に） |
| `flow-run.js` | `stage2` 2404、`frameFlow` 1866、`stage3b` の組み直し部 2524–、`settleRound` 2057 の flowFramer 呼び出し部（裁定・回答の反映） | `reflection`・`reflects`（反映が要るかは `SETTLE_STATUS.reflect` から入口が決める） |
| `settle-run.js` | `resolverPrompt`、`absorbResolver` 1310、`ruleUnruled`（未裁定の一括裁定）、`needsAnswers` の質問導出部 2218、`finalHold` 3016 の hold 変換部 | `ruleAndVerify`・`fixFailed`・`convertFailed`・`reholdFailed`・`verifyLeft`・`adopt`・`settle`・`independentFlow`・`askVerifier`・`absorbVerifier`（検証と再試行は probe と項目の状態遷移、再計数は flow の CLI に置き換わる） |
| `draft-run.js` | `writerPrompt` 2586、`stage4` 2630、`stage7` 2853 の writer 部、`absorbWriter` | `backupDocs`（CLI）、`scopedAuditPlan`・`undeclaredByDoc`（捨てる） |
| audit | `stage5`・`stage8` の監査役は audit の既存の `audit-run.js` に置き換わり、移す関数は無い | 全て |
| 入口（Workflow なし） | `stage9`、`enterFromDisk` 3131、`restoreEntry` 3101、loop 3165–3207 の規則（`next` の表にする） | `STAGE_KIND`・`BOUNDARIES` |

純粋関数の `// PURE_END`（739）までは、使うものを各 source に置くか、`<ledger-checks>` の区間の写し（`loom.md` の「Workflow source の写し」）にする。`prd_script.py`（`plugins/loom/skills/prd-spec/tests/prd_script.py`）は各 source の node の harness（audit の `test-harness.mjs` と同じ型）に置き換える。切り方は S3〜S7 の各 PR で関数ごとに数え直して確定し、切れない関数が出たら該当 S で止めて報告する（未確認の前提 1）。

## 起動数への影響

起動する Workflow の回数と agent の数を、呼び出し点から数える。数は S11 で実測し、この表に書き戻す。守る値は、settle の周で 1 段あたり典型 3〜4 回、最悪でも周の上限 × 4（上限 3 なら 12）。超えたら設計の誤りとして作り直す。

| 呼び出し点 | Workflow の起動 | agent の数 |
|---|---|---|
| `triage` | 1（plan の検査落ちの差し戻しで最大 +3） | intake 1 |
| `goal` | 1〜（`goal/SKILL.md` の照合の波。needs_input の回答のたび +1） | 照合役 1 |
| `flow` 初稿 | 1 | flowFramer 1 |
| settle の周（1 周） | `settle` 1、probe 1（`settle` が束で呼ぶ）、`flow` 1（反映が要るときだけ）。計 2〜3 | resolver 1、probe の exam 1・judge 1、flowFramer 1（0〜1）。計 3〜4 |
| settle の周の回数 | 典型 1（段 3）。要る分だけ最大 3（段 3・3a・3b・6 を合わせて周の上限は段ごと） | 周ごとに上の値 |
| `draft` | 初稿 1、差し戻しごと +1 | writer: 単位の数 `U`（依存の波ごとに並列） |
| audit | 1 回の `next` の連鎖で、ファイルの段・全文レビューの段・probe の段（`audit-core.mjs:1068`）の波。計 3 前後。再監査は変えた segment の分だけ | `file_reader` は segment の数に比例（hash の持ち越しで減る）、`full_reviewer` 1、probe の exam・judge 各 1。計画役と観点の検証役は起動しない（`--lenses`。`audit-core.mjs:1009`） |
| retro | 0（Workflow なし）。probe を呼ぶ分 +1 | probe の exam・judge 各 1 |

今の段 3 は 120〜198 回、段 6 は 338〜556 回、1 段 1 回の Workflow だった（検証役の調べ）。新設計は段 3 が周あたり 2〜3 回、段 6 も同じで、周の上限 3 のときの最悪は 9 回に足し算の端数を加えた 12 以内。flowCheck の起動（入口の reset・`independentFlow`・ゲートの回答の検査・`4-backup`・`7-backup`・questions の検査）は全て無くなる。Workflow の起動回数は、今の 1 run（段をまたぐ）から波ごとの 1 回に増えるが、agent の数は検証役の逐次再試行が無くなる分減る。

## 関連する Issue

### #260（仕様書の形式検証容易性）

`gh issue view 260` の内容は、非決定要素の境界の分離・状態空間の有界性・不変条件の明記を、仕様書の検査項目と監査の観点へ足す案で、`doc_check.mjs formal-model` に欠落の警告を足す案も含む。対象のパス（`plugins/workflow/skills/prd-spec/`）は古く、今は `plugins/loom/skills/prd-spec/`。

分割での扱い: 項目の追加先は、`quality-checklist.md`（消す）でなく `doc-principles/req-writing.md` と `doc-principles/doc-structure.md`、audit の観点（implementer 相当・cross-doc 相当の `procedure`）と、`draft` の静的な検査になる。`formal-model` の警告は入口の `scripts/formal-model.mjs` で行う。分割の PR は「関係する」と書き、Issue を閉じる語を使わない。閉じるかは決めない。

### #268（pstack の改善提案）

| Issue の項 | 分割での扱い |
|---|---|
| 1 二段階読み込み | [原則の単位](#原則の単位)がこれに当たる（1 ファイル 1 原則、索引は scripts が組む、適用した原則名と変わった判断を対で報告） |
| 2 worker への共通ルール伝播 | 起動プロンプトの引継ぎは `docs/guidelines/agent-work.md` の「子 agent へ明示して引き継ぐ」が持つ。各 Workflow の役の prompt がそれに従うだけで、新しい仕組みは足さない |
| 3 ブラインド評価と 2 回目の構造化 | 分割の範囲外 |
| 4 根拠の 5 段階 | audit の根拠の段（`audit/references/design.md:93`）が既に持つ。3 観点が audit に載ると同じ尺度を使う |
| 5 判断ログ・要約 | ledger の判断ログ（`ledger/references/api.md` の「判断ログ」）が、入口の判断と `settle` の裁定の記録を受ける |

閉じるかは決めない。

## 外の参照の更新

`git grep -c` で、`prd-spec`・`prd_spec`・`prd_script`・`doc_check`・`prd-and-spec`・`quality-checklist`・`check_unlinked_prose`・`goal_selector`・`skill_telemetry`・`prd-graph`・`loom:prd` のいずれかを含む tracked file を、prd-spec 自身（`plugins/loom/skills/prd-spec`・`plugins/loom/workflows/prd-spec.js`）と記録（`.claude/`・`docs/trials`・`workflow-runs`・`docs/requirements`・`docs/specifications`）を除いて数えた。全数は 36 ファイルで、更新が要るものは次のとおり。

| パス | 更新 |
|---|---|
| `tools/sync-bp-criteria.mjs`（7, 124 行） | `CARRY_SUFFIX` などの import 先を `draft` の `scripts/` に |
| `tests/bp-criteria-copy.test.mjs`（1） | 同じ関数への依存を確かめて直す |
| `plugins/skill-creator/skills/skill-creator-best-practices/references/criteria/design/skill-design-patterns.md`（1） | 名前と場所の記述だけを直す |
| `plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/NAMED.md`（8。43–81, 146 行） | 「prd-spec request」の節を新しい Workflow の名前（`triage-run` ほか）に |
| `tests/test_prd_spec_codex_runner.py`（7。13・14・15・24・30・66 行） | `prd_script` の取り出し（`:13,15,24`）、`test_prd_stages` の import（`:14`）、`Workflow({name:'loom:prd-spec-run'})`（`:30`）と名前（`:66`）を新しい名前に |
| `tests/workflow-callers.test.mjs`（4。135–136, 200–201 行） | 呼び出し元の検査と、`loom:prd-spec-run` の例外を新しい名前に |
| `tests/workflow-source-native-meta.test.mjs`（1。25 行） | source の一覧に新しい 4 つを足し、`prd-spec.js` を外す |
| `tests/prd-spec-request-words.test.mjs`（2。7, 11 行） | `doc-split` の原則を読む |
| `tests/repo-review-workflow.test.mjs`（2。602, 609 行） | `references/prd-and-spec.md` の path を `doc-principles/doc-kinds.md` に |
| `tests/loom-copies.test.mjs`（3。13, 84, 213 行） | `LOOM_NAMES` に足し、`prd-spec.js` の除外の記述を消す |
| `tests/formal/prd-spec/README.md`（3） | モデルの置き場の名前を直す（モデルが `prd-spec` の状態機械を表すので、新しい構成に合わせて書き直すかは S12 で決める） |
| `REVIEW.md`（2。16, 38 行） | `prd-and-spec.md` の path を新しい path に |
| `docs/guidelines/repository-operations.md`（2。83–84 行） | `prd-spec` の「## 実行環境」を入口の同じ節に |
| `README.md`（1。17 行） | 収録スキルの記述 |
| `plugins/loom/README.md`（7。7, 25, 38, 48, 50, 78, 79 行） | 新しいスキルの一覧・説明、内部スキルの表（27–31 行）に 4 つ |
| `plugins/loom/.claude-plugin/plugin.json`（4 行）、`plugins/loom/.codex-plugin/plugin.json`（4, 10, 11 行） | 説明と prompt |
| `plugins/loom/skills/goal/SKILL.md`（9 行） | 「対象外…（prd-spec）」を入口の名前に |
| `plugins/loom/skills/prd-spec/schemas/agent-contracts.md` の `fail_kinds` の閉集合（`not_reproduced` を `evidence_not_found` に改める。probe の `not_reproduced` と混ざるため） | 外の参照: `prd-spec.js` の同名の閉集合・`tests/` の同名の検査も同時に直す。移行は S2 でなく S6 で、旧の側は触らない（settle の新しい集合だけを改める） |
| `plugins/loom/skills/ledger/references/api.md`（305 行） | `prd-spec` の Workflow source を写しの検査から外す記述を、新しい source を対象にする記述に |
| `plugins/workflow/skills/review-document/SKILL.md`（10, 378 行）、`references/criteria.md`（33 行）、`plugins/workflow/README.md`（4, 38 行） | 「prd-spec から呼ばれる」を入口の名前に |
| `.github/workflows/verification.yml`（131–132 行） | prd-graph の toolchain。crate の path が変わらないので文言だけ |
| `.gitignore`（13–14 行） | workspace の path を `stateDir` に変えるなら直す |
| `.agents/skills/manage-marketplace-plugin/scripts/check_references.py`（101 行） | 参照の許可の記述 |
| `docs/design/loom.md` | `:38` の「11 のスキル」、`:68`（台帳の規則を課さない）、`:69` の「11 のスキルは…公開した」を、新しいスキルの数と決定 3 に合わせて直す |
| `docs/design/coverage-ledger-method.md`（12）、`skill-design-patterns.md`、`develop-plugin.md`（412 行）、`develop-skills-redesign.md`（444 行） | 名前と場所の記述だけを直す。設計判断の記録は書き換えない |
| `plugins/loom/crates/prd-graph/`（Cargo.lock・Cargo.toml・src・tests） | 変えない（crate の名前はスキルの名前でない） |

`develop-skills-redesign.md:444` は、`make test` の時間の約 96% が `prd-spec` の unittest と記している。分割でテストが各スキルの node テストに分かれる。EDR による spawn と fs の上限（メモリの `edr-spawn-fs-throughput-cap`）が総時間を決めるので、分割後の時間は S11 で測る。

## 実装の順序

各 S は独立した PR にし、テストを緑のまま保つ。新しいスキルを並べて作り、旧 `prd-spec` は S12 まで動かす。旧が動き続ける経路は 1 つに決める。

- S2 で原則だけを `git mv` し、旧の参照を全て新 path に直す。直す参照の全数: `agents/*.md` の `references/` 参照 32、`schemas/agent-contracts.md` 29、`prd-spec.js` 11（W の path の直書きの例 1066 行を含む）、`doc_check.mjs`（`DOMAIN` 3973、§11.1 を指す文言 256・425・982・3562）、`SKILL.md` の表、`tests/prd-spec-request-words.test.mjs`、`REVIEW.md:16,38`、`tests/repo-review-workflow.test.mjs:602,609`。これらは S2 の完了条件の `git grep` で 0 件にする。
- それ以外のコード（`doc_check.mjs`・`prd-spec.js`・python テスト）は S12 まで旧のまま残し、新しいスキルは移植したコードを各 S で新規に持つ。S12 までの間、移植した部品が旧と新で 2 か所に存在する期間ができる。これは一時的な足場で、互換のためのコードではないが、「原則を複製しない」とは別の話なので、[利用者に聞くこと](#利用者に聞くこと) 5 に置く。

保存する文書の形は変えない。依存の順に並べる。route・direction は決定 7 で消えたので、S6・S7 は audit に依存しない。

| S | 依存 |
|---|---|
| S1 ledger の workspace API | なし |
| S2 原則の移動 | なし |
| S3 triage | S1, S2 |
| S4 flow | S1, S2, S3 |
| S5 probe の拡張 | S1 |
| S6 settle | S1, S2, S5（flow の契約は S4 の `FLOW`・`FLOW_STATUS` の登録だけを読む） |
| S7 draft | S1, S2, S4, S6 |
| S8 audit の固定観点 | S1, S7（観点の `procedure` が文書の形を引くため） |
| S9 入口と goal の結合 | S3〜S8 |
| S10 retro | S1, S9 |
| S11 起動数と時間の測定 | S10 |
| S12 旧 prd-spec の削除と参照の更新 | S11 |

### S1 ledger の workspace API

- やること: `put`・`del`・`backup`・`restore`・`stash`・`unstash`・`reset`・`sha`・`get`・`view`・`describe` を、ledger の `openWorkspace(import.meta.url, stateDir)` の API として移す（旧 `doc_check.mjs` の同名の関数を **移す**。写さない）。旧 `doc_check.mjs` の同名モードは、ledger の API を呼ぶ薄い層に変える。契約の種類の登録は、そのスキルの S で行う。解析の共有関数（`idsIn`・`ANY_ID_IN_TEXT`）を ledger に置くかを決める。非 Rust の理由を記録する。
- 完了の条件: `ledger/scripts/workspace.test.mjs`（新）が、旧 `test_doc_check_workspace.py`・`test_ledger.py`・`test_ledger_read.py` の検査を移した形で通る。旧 `make test` の `prd-spec` のテストが緑のまま。持ち主を `import.meta.url` から導くことと、他の持ち主のファイルを開けないことを、`loom-inv.test.mjs` の INV-2 の fixture で確かめる。
- 依存: なし。

### S2 原則の移動

- やること: [原則の単位](#原則の単位)の表のとおり 10 の原則を `plugins/loom/references/doc-principles/` に **git mv** し、front matter を足す。旧 `prd-spec` の `SKILL.md` の表、`doc_check.mjs` の `DOMAIN`（3973 行）、`tests/prd-spec-request-words.test.mjs`、`REVIEW.md:16,38`、`tests/repo-review-workflow.test.mjs:602,609` を新しい path に直す。`quality-checklist.md` の 12 項目の行き先の表を作り、全項目に行き先があることを確かめてから、`quality-checklist.md` と `check_unlinked_prose.py` を消す。
- 完了の条件: 旧 `prd-spec` のテストが緑。`doc-principles/` 配下の全ファイルが front matter（`use_when`・`readers`）を持つことと、14 ファイルの全てに行き先があることを、node のテストで確かめる。旧 path の参照が repo に残らない（`git grep`）。
- 依存: なし。

### S3 triage

- やること: `triage` を `.agents/skills/` に作る。`TRIAGE`・`TRIAGE_DECISIONS`・`TRIAGE_STATUS`・`out/triage/open.json` を `REGISTRY` に登録する。`plan` と `precedent` を移し、`plan_sha256` を CLI が書く。`triage-run.js` を作る。
- 完了の条件: fixture の依頼で、`triage` の CLI が旧 `doc_check plan` と同じ `units`・`covers`・`content_sha256` を返す（plan.json の fixture を旧と新に流して比べる node のテスト）。plan の検査に落ちる fixture（循環・未知の依存・固定の文書が単位に入る・既存文書が単位に無い。`stage1` 2380–2396 の 4 つの `blocked`）が拒まれる。`plan_sha256` を壊した fixture で、次のスキルが拒むこと。
- 依存: S1, S2。

### S4 flow

- やること: `flow` を作る。`FLOW`・`FLOW_STATUS`・`out/flow/open.json` を登録し、`flow`・`conflicts` と lint を移す。`FLOW_STATUS` に `flow_digest`・`resolutions_digest`・`decisions_digest` を持たせる。`flow-run.js` に 3 つの波（初稿・組み直し・反映）を作る。
- 完了の条件: 旧 `doc_check flow` と同じ出力を fixture の flow.json で返す。`flow` の CLI の `check`（静的な再計数）に、台帳の digest が違う `FLOW_STATUS` と今の台帳を渡すと、再計数して新しい `FLOW_STATUS` を返す（入口の `next` には依存しない）。裁定の `kind`・`supersedes`・hold だけが変わって flow.json が変わらない fixture（旧 `unchecked` の事例）で、`stale_refs` の変化を `FLOW_STATUS` が拾う。
- 依存: S1, S2, S3。

### S5 probe の拡張

- やること: `SETTLE_QUERY` を `REGISTRY` に足す。`probe-cli.mjs:71` の `loadQuery` を、ledger が export する問いの契約の種類の一覧を引く形に変える。問いの `verdicts` の閉集合に上の 5 値を渡せることを確かめる。
- 完了の条件: probe の既存のテスト（`probe/scripts/core.test.mjs`・`flow.test.mjs`）が緑のまま、`settle` を持ち主とする問いの束を `loadQuery` が読む fixture が通る。`probe-cli.mjs` が兄弟のスキルの名前の文字列を含まない（INV-3(c) の静的な検査）。
- 依存: S1。

### S6 settle

- やること: `settle` を作る。`SETTLE_RESOLUTIONS`・`SETTLE_QUESTIONS`・`SETTLE_STATUS` を登録し、`questions`・`answers` の導出と台帳の規則の検査を移す。項目の状態遷移（`ruled`・`verified`・`failed(n)`・`hold`・`question`・`blocked`、`prev_kind`、`cycle` の印）を ledger に持ち、probe の答えを取り込む規則（`verdict` → 状態の更新、`resolutions_digest` の照合、`evidence_not_found` の静的な検査）を CLI に作る。1 周の起動が resolver 1・probe 1 に収まることを守る。`settle-run.js` を作る。
- 完了の条件: 旧 `test_ledger.py`・`test_ownership.py` の台帳の規則の検査を移した node のテストが通る。probe の答えの fixture（5 つの verdict を 1 件ずつ）で、不合格が次の周の一括再裁定の入力になり、連続失敗 2 回の項目が変換の指定を受けること、周の上限に達した項目が全て `hold` になること、`resolutions_digest` が違う答えが拒まれること。`flow.json` を書く経路が `settle` に無いこと（`settle` の scripts が `FLOW` を書く API を呼ばないことを静的に検査）。
- 依存: S1, S2, S5, S4（`FLOW`・`FLOW_STATUS` の登録）。

### S7 draft

- やること: `draft` を作る。`DRAFT_STATUS` を登録し、`doc`・`lint`・`snapshot`・`diff`・`runChecks`・`backup`・`restore`・`init`・`undeclared` の検出を移す。`prd-graph` の wrapper を `draft` に持つ。`CARRY_SUFFIX` などを移して `tools/sync-bp-criteria.mjs:7` を更新する。`draft-run.js` を作る。
- 完了の条件: 旧 `test_lint.py`・`test_structural_findings.py`・`test_normative_feedback.py`・`test_doc_check.py` の doc・lint の検査を移したテストが通る。`undeclared` の fixture（writer の申告に無い項目が変わった本文）で `DRAFT_STATUS.undeclared` が出る。`tools/sync-bp-criteria.mjs` の既存のテストが緑。
- 依存: S1, S2, S4, S6。

### S8 audit の拡張

- やること: 文書用の観点（`--lenses` に渡す `procedure`。持たないものを文で書く）と、layer の付け方（方針・要求・実装）を audit の `references/` に書く。audit のコードとスキーマは変えない（決定 7）。コードの変更が要ると分かったら、この S で止めて「利用者に聞くこと」に上げる。
- 完了の条件: audit の既存のテスト（`cli.test.mjs`・`core.test.mjs`・`flow.test.mjs`）が緑。`--lenses` を渡した fixture で、計画役が起動せず（`needPlan` が偽）、観点の排他の文が `file_reader` の prompt に載る。1 文書を変えた再 `init`/`reframe` で、変えた segment だけが読み直され、他は `carried` になる。要求層の確定指摘で `needs_input` になり、`answer` で続く（`audit-core.mjs:1070-1080`）。
- 依存: S1, S7。

### S9 入口と goal の結合

- やること: 入口を作る。`AUTHOR_INPUT`・`AUTHOR_STATUS` を登録する。`next` の表（付録の段の遷移を、新しい周の遷移に置き換えたもの）、`goal` の呼び出し（入力は `triage` が書く）、retro の `routes.json` の層から呼び直すスキルへの対応表、保存（`docs/`・INDEX・Issue。`tree_digest` の照合と保存前の audit `next`）、`formal-model` の移動（`formal-model.mjs`）、`principles` の索引、S0 の `place` と permissions を作る。
- 完了の条件: `author-cli.test.mjs`（新）が、契約の組（`TRIAGE_STATUS`・`FLOW_STATUS`・`SETTLE_STATUS`・`DRAFT_STATUS`・`AUDIT_STATUS` を値で作った fixture）から、`next` が次のスキル・停止の種類・`stop_reason`（`pass_limit`・`no_progress`・`budget`・`upstream_gap`。`stage7` の `no_progress` 2872 を含む）を返すことを確かめる（旧の遷移の列と同じ結果を返すことは、旧 `stage3`・`stage6`・`stage8` が止まる条件の fixture で確かめるが、起動数と再試行は新設計に従う）。上限（`MAX_GATES`・`MAX_AUDIT_PASSES`・`MAX_SETTLE_ROUNDS`）に達した状態の fixture で、`needs_input`・`blocked`（`stop_reason`）・hold のどれで終わるかを確かめる。`formal-model.mjs` は旧 `test_formal_checks.py` の検査を移して通る。goal が文書だけの依頼を受理するか、`goal-cli.mjs:123-127` のとおり `<work>/goal/` が stateDir の外で受理されるかを fixture の依頼で確かめる（受理しなければ、この S で止めて「利用者に聞くこと」に上げる）。
- 依存: S3〜S8。

### S10 retro

- やること: `skill_telemetry.py`・`goal_selector.py`・`usage.py` を Node に移植し、retro の `scripts/` に置く。`AUTHOR_STATUS` と `AUDIT_STATUS` を `readContract` で読む。入力の名前（`status`・`missed_count`・`integrity_count`・`undeclared_count` ほか）を変えない。
- 完了の条件: 旧 `test_goal_selector.py`・`test_skill_telemetry.py`・`test_usage_and_precedent.py` の usage 部を移した node のテストが通り、同じ入力で同じ候補を選ぶ。retro の scripts が `W/findings` を glob しないこと（`readContract` の外で `stateDir` を開かないことの静的な検査）。
- 依存: S1, S9。

### S11 起動数と時間の測定

- やること: 同じ依頼で旧と新を流し、retro の `usage` で起動数と tokens を比べる。`make test` の時間を測る。[起動数への影響](#起動数への影響)の式に実測値を書き戻す。
- 完了の条件: 実測値を文書に書く。旧より起動が増えた役は理由を書く。
- 依存: S10。

### S12 旧 prd-spec の削除と参照の更新

- やること: `plugins/loom/skills/prd-spec/` と `plugins/loom/workflows/prd-spec.js` を消す。[外の参照の更新](#外の参照の更新)の全行を直す。`manage-marketplace-plugin` で plugin `loom` の登録を更新する。`loom.md` の `:38`・`:68`・`:69` と INV の表を直す。
- 完了の条件: `git grep` で旧名の参照が、記録の文書を除いて残らない。`make check` が通る。
- 依存: S11。

## 未確認の前提

| # | 前提 | 確かめ方 |
|---|---|---|
| 1 | `settle`・`flow` の波に分けても、`resolveCycle`・`ruleAndVerify` の 1105–2358 行の共有部を、状態を持ち越さずに割れること。この共有部の状態（`seen`・`wrote`・`unchecked`・`holdFails`・`holdOrders`）が Workflow の変数で、契約に出していない | S6 で共有部を関数ごとに読み、持ち越す状態を契約の欄に落とせるか確かめる。落とせなければ、この設計の「波の間を入口の `next` がつなぐ」を見直す |
| 2 | 回答を当てる 3a・3a' の flow.json の書き込みを、`flow` の flowFramer の反映の仕事で全て賄えること（`agents/flow-framer.md` の「裁定の反映」「回答での組み直し」の範囲） | S4 で、3a・3a' の resolver が書いている flow の変更を fixture で比べる |
| 3 | 文書監査の `layer` の付け方（方針・要求・実装）で audit の `UPPER` 停止が過剰に起きないこと | S8 の fixture と S11 の実測 |
| 4 | probe の問いに載せる `units`・`readable_files` が、問いを書いたスキル自身の `stateDir` のファイルを指して読めること（audit と同じ型） | S5 で probe の `units` の path の制約を読む |
| 5 | `loom:goal` が repo のファイルでない作成対象（まだ無い文書）の依頼を受理すること（`--target` が無い goal） | S9 の fixture |
| 6 | `O-T`・`O-F` の接頭辞が、保存する文書に ID として出ないこと | S3 で保存形と `agent-contracts.md` の `O-` の使われ方を grep する |
| 7 | `prd-and-spec.md`（595 行）が 1 ファイル 1 原則に収まるか、節（§1〜§11）で割る必要があるか | S2 で節ごとの読み手を確かめる |
| 8 | 各 python テストの内訳（1 ファイルに複数のモードの検査が混ざる可能性） | 各 S の始めにテスト関数を分類する |
| 9 | 付録の段の地図のうち、`frameFlow`（1866）・`verifyLeft`（2022）・`resolveCycle`（1492）・`ruleAndVerify`（1513）の中で読み書きする W のファイルの細部。段の関数の冒頭と契約の表から引いた | S6 で関数ごとに確かめる |
| 10 | `agents/*.md` の本文のうち、見出しと検証の節（resolver-verifier）しか読んでいないもの。`evals/*.json` の中身 | 各 S の始めに読む |
| 11 | retro の `routes.json` の層から呼ぶスキルへの対応（要求→`settle`、実装→`draft`）を入口の表に持てること。retro 側の層の表（`loom.md:326-334`）の変更が要るか | S9・S10 で retro の `SKILL.md` を読む |
| 12 | 起動数の実測値。特に settle の周あたりの resolver の 1 体で未裁定の全項目を処理できる大きさ | S11 |
| 13 | 作業ディレクトリが repo の外にあるとき、audit の単位キー（`path.relative(L.repo, abs)`。`audit-cli.mjs:146`）が `../` を含んでも検査が通ること | S8 の fixture |
| 14 | `prd-spec.js` の 1105–1487・1640–1975・2060–2358 は関数の一覧と、`settle`・`verifyLeft`・`settleRound`・`ruleAndVerify`・`convertFailed` の冒頭を読んだ。`independentFlow`・`lintOnce`・`frameFlow` 内部・`checkQuestions`・`answersUnchecked` の本文は未読で、表の行き先は関数名と呼び出し点からの推定 | S6 で関数ごとに読む |

## やらないこと

- 保存する文書の形（要求文書・仕様書・`.tbd.json`・INDEX）を変える。
- 旧形式を読む互換のコードを書く（旧 run の先例を読む移行コードも書かない。旧 run の先例は失われる）。
- 旧の項目ごとの逐次の再試行（rework 1 回→rehold→convert→`fixFailed`→`verifyLeft`→`settleRound`）を、波に機械的に写す。
- audit の `AUDIT_FINDING` に `route`・`direction`・`item`・`cause` を足す。`routeRecurring` を残す。
- 4 つの内部スキルを利用者が直接呼ぶ入口にする。trigger の競合を増やさない。
- 目標の契約を `loom:goal` の外で作る。audit の goal の検証を迂回する。
- `formal-model` を fm-run に移す、または fm-run の対象を PRD・仕様書へ広げる。
- 原則をスキルにする。
- Issue #260・#268 を閉じる、または範囲を決める。
- ブラインド評価（#268 の 3）を分割の中で行う。

## 利用者に聞くこと

1. **入口の名前と置き方。** 決定 5 が求める比較。
   - 案 A: 名前を `prd-spec` のまま残す。外の参照の更新が最小で済む。ただし決定 5 の「`prd-` を付けない」に反する。
   - 案 B: `author` などの新しい名前に改名する。決定 5 に合い、`triage`・`flow`・`settle`・`draft` の上に立つ router として読める。外の参照の全行の更新が要る。
   - 案 C: loom の mode にする。loom の router と `next` を使えるので、INV-3 の例外を広げずに済む。ただし loom は目標の固定から差し戻しまでの流れの router で、成果物を書かない（`loom.md:144`）。保存（`docs/`・INDEX・Issue）と `formal-model` の書き出しを loom に入れると、この前提が崩れる。入口が成果物を書くこと自体は案 B・A でも変わらないが、loom の外に置けば loom の「成果物を書かない」は守られる。
   - 推奨は案 B。名前は `author`。
2. **INV-3 の例外を入口に広げることの承認。** `loom.md:256` は、INV-3 の目的（呼ばれる側が呼ぶ側を知る結合の禁止）に当たらないので、下のスキルの名前を持つ loom を例外にしている。入口が下位スキルの名前を持つのも、呼ぶ側が呼ばれる側を知るだけで目的に反しない。この理解で例外を広げてよいか承認を求める。
   - 案 A: 例外を入口に広げる（推奨）。loom と同じ理由で、loom.md の INV の節と `contracts.test.mjs:345-353` の対象（`loom` を除く）に入口を足す。
   - 案 B: 広げない（承認されない場合）。`AUTHOR_STATUS` にスキル名を入れず、`next` の標準出力だけが名前を持つ。静的な検査（INV-3(c)）が入口の名前の比較を拾うかを S9 で確かめる必要があり、拾えば結局例外が要る。
3. **`quality-checklist.md` と `check_unlinked_prose.py` を消すこと。** 読む側が無いことは確かめた（`quality-checklist.md:24,29` が唯一）。消すと、過剰な記述（項目 12）の候補を機械で列挙する手段が無くなる。
   - 案 A: 消す（推奨）。候補の 89% が偽陽性で FAIL に使われておらず、較正の知見は `req-writing.md` に残る。
   - 案 B: 残して `draft` の `scripts/` に移す。
4. **旧 run の先例を失うこと。** 分割前の run の W（旧形式）を `triage` の先例として読む移行コードを書かないと決めた（`agent-work.md` の移行コードを書かない規則）。先例は新しい run の `TRIAGE_DECISIONS`・`SETTLE_RESOLUTIONS` から集める。
   - 案 A: 失う（推奨）。分割後の run から先例が溜まる。
   - 案 B: 旧形式の先例を 1 回だけ新形式の契約に変換する単発の道具を、`S12` までに別の PR で作る。

5. **移植したコードを S12 まで旧と新で 2 か所に持つこと。** 旧 `prd-spec` を S12 まで動かすので、`doc_check.mjs` などの移植先のコードは、旧と新の両方に存在する期間ができる。
   - 案 A: 受け入れる（推奨）。各 S で新しいスキルを旧と並べて検証でき、S12 で旧を丸ごと消す。
   - 案 B: 旧が新を読む形にする（旧 `doc_check` の関数を新の ledger に委譲）。重複は無いが、旧の動作を保つ検査を各 S で重ねて通す費用が増える。

## 付録 事実の地図

> 旧 `prd-spec.js` の事実の地図で、移行元の記録。route 系の欄（`routes`・`roles_by_item`・`item_routes`・`applied_routes`）と `scopedAuditPlan` は決定 7 で新設計に持ち込まない。

段の関数ごとに、呼ぶ役・読み書きする W のファイル・生む／使う state の欄・上限と停止理由を並べる。行は `plugins/loom/workflows/prd-spec.js`、W の書き手は `schemas/agent-contracts.md:113-129`、段と起動の条件は `references/workflow-io.md` §4（179–209 行）による。state の欄は `state.<欄> =` の最初の代入の行を `grep` で引いた。

### 段ごとの地図

| 段（関数, 行） | 呼ぶ役 | 読む W | 書く W | 生む state 欄 | 使う state 欄 | 上限・停止 |
|---|---|---|---|---|---|---|
| 1（`stage1` 2359） | flowCheck（入口の `reset`。`resetEntry` 2312）、intake（`header('intake','1')` 2364） | `input.md`、`precedent.json`（2365）、既存文書 | `plan.json`、`decisions.json`、`open.json`（2371）、`checks/plan.json` | `units` 2398、`plan_sha256` 2399、`covers` 2400。`resetEntry` が `fixed_sha` 2324、`entry_digest` 2326、`open_tbd` 2329、`new_tbd` 2330 | — | `MAX_CHECK_REWORK`（plan の差し戻し）。blocked: plan が不合格、単位が循環、キーの形、固定の文書が単位に入る、既存文書が単位に無い（2380–2396） |
| 2（`stage2` 2404） | flowFramer（`header('flowFramer','2')` 2408、`frameFlow` 1866） | `input.md`、`decisions.json`、`precedent.json`、`open.json`（2409） | `flow.json`、`open.json`（追記）、`checks/flow.json`・`conflicts.json`・`plan.json` | `flow_digest`（`frameFlow` 内 1888・1916・1926）、`framed`（局所） | `plan_sha256`（2406 で消す）、`units`、`covers` | `MAX_CHECK_REWORK`、lint の差し戻し 1 回。blocked: flow が閉じない、plan が intake の版と違う（`noteIntegrity`） |
| 3（`stage3` 2457） | `resolveCycle('3')` 1492 → `ruleAndVerify` 1513: resolver、verifier（`3v`）、flowFramer（`settle` 1975 → `settleRound` 2057 の `flow-framer:<段>-settle`）、flowCheck（`independentFlow` 1665） | `input.md`、`decisions.json`、`open.json`、`flow.json`、`checks/conflicts.json`、`precedent.json` | `resolutions.json`、`verifications.json`、`flow.json`（settle の flowFramer）、`questions.*`（導出） | `about` 1108・1314、`passed` 1118・1376、`failed_ids` 1119・1377、`questions` 1111・1136・1316、`holds` 1132・1319、`answered` 1318、`superseded` 1320、`routes` 1322、`resolutions_sha256` 1323、`missed` 1533、`gate`・`gates`（`needsAnswers` 2228・2230） | `flow_digest`、`units` | `MAX_SETTLE_ROUNDS`、`MAX_CHECK_REWORK`、`ASKS[3]`（`canAsk`: `MAX_GATES`）。`needs_answers`（`3a`）か次の段（`new` は 4、`existing` は 5） |
| 3a・3a'（`stageApply` 2486） | flowCheck（`g<n>-answers`。`answersUnchecked`）、resolver（回答を当て、flow.json も書く。`ownsFlowOf` 737 付近）、verifier、flowFramer（`settle`） | `answers/g<n>.md`、`flow.json`、`resolutions.json` | `flow.json`、`resolutions.json`、`verifications.json` | `answered` 1498・1544、`deferred` 2220（`needsAnswers`）、`holds`、`questions` | `gate`、`gates`、`questions`、`about`（3a'は `audit`・`pending`・`pass`・`settled_written`） | `ASKS`。`reflectLater` のとき 3b へ。`MAX_GATES` に達したら `holdLeft` で保持規則 |
| 3b（`stage3b` 2524） | flowFramer（`flow-framer:3b-reframe`）、flowCheck（`checkQuestions`）、resolver（`resolveCycle('3b')`）、verifier | `input.md`、`answers/*`、`open.json`、`flow.json` | `flow.json`、`resolutions.json`、`verifications.json` | `reframed` 2525、`resolutions_sha256`（`framed.ledger`） | `questions`（回答待ち）、`reflectFc`（局所） | `MAX_SETTLE_ROUNDS`、`ASKS['3b']`。`needs_answers`（`3a`） |
| 4（`stage4` 2630） | flowCheck（`4-backup`。`backupDocs`）、writer（`unitWaves` の波ごとに並列） | `input.md`、`decisions.json`、`resolutions.json`、`flow.json`、依存先の文書 | `<kind>-<topic>.md`・`.meta.json`、`tx/<token>/` の控え | `docs` 2603、`open_tbd` 2604、`new_tbd` 2605（`absorbWriter`）、`settled_written` 2641 | `units`、`flow_digest`、`resolutions_sha256` | blocked: 応答しない単位。`noteIntegrity`: writer が読んだ `resolutions.json` が最新と違う（2606–2608） |
| 5（`stage5` 2717） | implementer・grounding（文書ごと）、crossDoc（全文書。指名の 1 体が `doc`・`snapshot --save audited-<n>`・`tree-digest` を実行） | 全文書、`plan.json`、`flow.json` | `findings/r<n>-<役>-<文書>.json`、`checks/audited-<n>.snapshot.json`、`checks/doc.json` | `pass` 2718、`audit` 2754、`tree_digest` 2755、`pending` 2781（`setPending`）、`settled_written` 2729（`existing`）、`notices`。`reframed` は 2727 で消す | `units`、`flow_digest` | blocked: 基準（`audited-<n>`）が返らない、固定の文書が動いた（`fixedMoved`）、入口が動いた（`entryMoved`） |
| 6（`stage6` 2794 → `decide` 2829） | `resolveCycle('6')`: resolver、verifier、flowFramer、flowCheck | 指摘（route が `decision`）、`new_tbd`、`flow.json`、`resolutions.json` | `resolutions.json`、`verifications.json`、`flow.json` | `new_tbd`（2803 で空に）、`holds`、`questions`、`routes` 1322、`item_routes`（経路）、`answered` | `pending`、`pass`、`audit`、`settled_written` | `ASKS[6]`（`MAX_GATES`）。`needs_answers("3a'", '7')`。再発した項目は `hold` |
| 7（`stage7` 2853） | flowCheck（`7-backup`）、writer（変更のある単位だけ） | 指摘の束、`resolutions.json`、`checks/doc.json` | 文書・meta、`tx/<token>/` | `applied_routes` 2901、`settled_written` 2897、`revised` 2907、`docs`・`open_tbd`・`new_tbd` | `pending`、`routes`、`settled_written` | 何も無ければ 9 へ。blocking が残れば `finalHold('no_progress')` |
| 8（`stage8` 2911） | grounding・implementer・crossDoc（`scopedAuditPlan`）、追加の implementer・grounding（`undeclaredByDoc`）。指名の 1 体が `diff --against audited-<n> --expect`・`snapshot --save audited-<n+1>`・`doc`・`tree-digest` を実行 | 変えた文書、`checks/audited-<n>.snapshot.json` | `findings/…`、`checks/audited-<n+1>.snapshot.json`、`checks/diff-audited-<n>.json` | `undeclared` 2968、`audit` 2969、`tree_digest` 2970、`pending`、`notices`、`pass`（3010 で増やす） | `revised`、`roles_by_item`、`pending`、`item_routes` | `MAX_AUDIT_PASSES`（`pass_limit`）、進展なし（`no_progress`）。0 件なら 9。残れば 6 |
| `finalHold`（3016） | resolver（`resolver:final`）、flowCheck（`independentFlow`） | `resolutions.json`、`flow.json`、指摘 | `resolutions.json`（hold）、`flow.json` | `unchecked`（印） | `pending`、`item_routes` | `stop_reason`: `pass_limit`・`no_progress`。`next_args` の無い blocked（`finish` 944） |
| 9（`stage9` 3064） | 無し | — | （`report.md` は司令塔が導出） | — | `tree_digest`、`units` | `finish('done')` |
| 段を回す loop（3165–3207） | — | — | — | `tx` 3179、`ranKind` | `STAGE_KIND`（678）、`BOUNDARIES`、`budgetOut` | `exitViolation`（3074）、`questionsDrift`（3091）、`newHoldsInW`、`STOP_REASONS`（669） |

### state の欄の地図（REQUIRES の 12 キーと、実際に流れるもの）

`REQUIRES`（634–646 行）のキーは `1`・`2`・`3`・`3a`・`3b`・`4`・`5`・`6`・`3a'`・`7`・`8`・`9` の 12 で、値は段に入るときに state に要る欄の一覧。段ごとの要求は、2 が `units`・`plan_sha256`、3・4・5 が `units`・`flow_digest`、3a・3b が `units`・`flow_digest`・`gate`・`gates`・`questions`、6・7 が `units`・`flow_digest`・`audit`・`pending`・`pass`・`settled_written`、3a' が 6・7 の欄に `gate`・`gates`・`questions`、8 が 6・7 の欄に `revised`、9 が `units`・`tree_digest`。

| 欄 | 最初の代入の行 | 生む段 | 使う所 | 分けた後の持ち主 |
|---|---|---|---|---|
| `units`・`covers`・`plan_sha256` | 2398–2400 | 1 | 2 以降の全段、`specOnly`・`writesSpec` | `triage` |
| `fixed_sha`・`entry_digest`・`open_tbd`・`new_tbd` | 2324・2326・2329・2330 | 入口の `resetEntry` | 全段（固定の文書の照合） | `draft`（文書側）、`triage`（決定側） |
| `flow_digest` | 1888・1916・1926 | 2・3・3a・3b・6 | 3 以降の全段 | `flow` |
| `about`・`passed`・`failed_ids`・`questions`・`holds`・`answered`・`superseded`・`missed`・`resolutions_sha256`・`deferred` | 1108・1118・1119・1111・1132・1318・1320・1322・1533・1323・2220 | 3・3a・3b・6・3a' | 3 以降、`finish` の返り値 | `settle` |
| `gate`・`gates` | 2230・2228 | `needsAnswers` | 3a・3b・3a' | 入口 |
| `reframed` | 2525 | 3b | 3a（`defersReflection`） | 入口 |
| `docs`・`settled_written`・`revised`・`undeclared` | 2603・1141（2641・2729・2897）・2907・2901・2968 | 4・7・8 | 5〜8、`finish` | `draft` |
| `audit`・`pending`・`tree_digest` | 2754・2781・2711・2755 | 5・8 | 6〜9 | audit（`AUDIT_STATUS`）と入口 |
| `pass` | 2718 | 5・8 | 8 | 入口 |
| `notices`・`integrity` | 1483・985 | 全段 | `finish`、`goal_selector` | 入口 |
| `tx` | 3179 | loop | `restore`・`backup` の token | 各スキルの ledger の workspace API |
