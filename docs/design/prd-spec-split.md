# prd-spec を責務ごとのスキルに分ける設計

plugin `loom` の `prd-spec` を、判断を要する責務ごとのスキルに分け、既存の loom のスキル（ledger・goal・audit・probe・retro）と結合する設計。
`docs/design/loom.md` と同じ形で書く。責務の境界の基準は loom.md「責務の境界の基準」が持つので、ここでは定義し直さず適用する。
境界は段の名前でなく、コードから読んだ事実の地図（[付録](#付録-事実の地図)）から引く。制御の周は TLA+ のモデル（`tests/formal/prd-spec-split/Design.tla`）で検査する。
この文書が引く repo のファイルの `file:line` は、commit 9592381 の行を指す。その後の main（#341 の router と playbook など）とのずれは、各 S の始めに関数名・定数名で引き直す。

P10（#366）で旧 `prd-spec` を削除した。本文の旧 `prd-spec` への `file:line` と「S12 まで残す」の記述は、当時の記録として残す。

入口 `author`・差し戻し・周の上限・S9 以降は [loom-playbook](loom-playbook.md) で改めた。author は作らず、`prd` と `spec` の段にする。S1〜S8b・S10 は済んだ記録としてそのまま残し、S9・S11・S12 は loom-playbook の P5・P9・P10 に移した（[実装の順序](#実装の順序)）。下の本文で author の並び・retro の行き先・loom の周を前提にした所は、改めた所に短く注記する。

## 依頼者の決定

1. `prd-spec` を、責務が 1 つのスキルに分ける。
2. 分けたスキルは plugin `loom` に置く。
3. 既存の loom のスキルと最初から結合する。ledger が台帳を持ち、audit が監査を、probe が独立した確認を行う。retro が改善の記録と選別（telemetry・goal_selector・usage）を持つ。prd-spec も台帳の規則（ledger の import・契約ファイル・INV）を受ける。
4. `references/` の 14 ファイルは、名前で呼ばれたときだけ読む原則の単位にする。loom の `SKILL.md` に「いつ使うか」の索引を置き、各役は当てはまる原則だけを読む。
5. 名前に `prd-` を付けない。要求文書と仕様書の両方を扱うため。既存の loom のスキル名とぶつけない。入口は loom の mode（playbook）にし、名前は `author` とする（決定 8）。loom-playbook.md で改めた: `author` は作らず、`prd`・`spec` の段にする（[変わるもの](loom-playbook.md#変わるもの) の 13）。

6. 検証・流れの反映・裁定は全部分ける。ただし分けて起動数が増えるなら設計の誤りとして作り直す（利用者の言葉は「全部分ける、ただしそんなに増える場合それ多分設計のミスな気がする」）。今の入れ子の再試行を波に機械的に写さず、loom 型に作り直す（[settle の周](#settle-の周)）。
7. 差し戻しは `loom.md` の「差し戻しの流れ」（311–340）に従う。retro が原因の層を決め、その層のスキルが原因の記述から作り直す。どのスキルの入力にも指摘の位置を置かない（`loom.md:338`）。loom-playbook.md で改めた: 指摘の層から loom が戻し先を決め、retro は差し戻さない（[差し戻し](loom-playbook.md#差し戻し)）。
8. 入口は loom の mode `author`（playbook）にする。並びは loom の `scripts/modes/author.mjs`、文章の手順は `playbooks/author.md`。author は CLI・台帳・`next`・状態を持たない。router は loom だけ（INV-3 の例外は広げない）。loom-playbook.md で改めた: mode `author` は作らない。並びは playbook の data（`create` の `prd` → `spec` → `test` → `impl`）が持つ（[goal・todo・playbook](loom-playbook.md#goaltodoplaybook)）。
9. `settle` が質問の導出と回答（`answer`）を持つ。止まった子スキルへは、loom の既存の手順（止まった子の CLI に `answer`・`config` を流し、同じ `stateDir` で `next` に戻る）で戻る。続きの run という概念は置かない。
10. 保存と INDEX は `draft` が持つ。implement と同じく repo の受け持ちファイルに直接書く。loom は成果物を書かない（`loom.md:144` のまま）。
11. principle の索引は loom の `SKILL.md` に置く。
12. 周の上限は 2 つで、どちらも 2。loom の `max_cycles`（retro の差し戻しの周。`cycles#` で延長できる）と、`settle` の周の上限（loom の config から渡す）。`MAX_GATES` は置かない。loom-playbook.md で改めた: 反復の上限は [利用者へ返すとき](loom-playbook.md#利用者へ返すとき) に一本化する（[変わるもの](loom-playbook.md#変わるもの) の 15）。
13. `quality-checklist.md` と `check_unlinked_prose.py` は消す。旧 run の先例は失う。
14. 検証不能だけが残った版は `loom.md:319` に合わせて進める（保存し、一覧を報告に出す）。
15. 全 mode は goal から始まる（loom-playbook.md で改めた: mode は消し、goal の後に todo を展開し、`prd` の段の中で triage を使う。triage は `prd` と `spec` の段ごとに分ける。[変わるもの](loom-playbook.md#変わるもの) の 12。起動を `max_agents_total` で数えることは残る）。goal は依頼者との合意（何を作り、何を満たせば終わりか）で、`decide` の goal の段（`loom-core.mjs` の `// 5. Step 1: goal`）は全 mode に共通のまま置く。author は goal → triage の順で、triage は goal の契約（`out/goal/goal.json`）を読んで論点を仕分け、文書の分け方と書き手の単位を決める（作るもの・満たすことは goal が持ち、triage は決めない）。loom の `init` は今どおり `--request` と `--goal`（司令塔が依頼文から書く goal.md の草案）を要る。triage の起動も loom の `max_agents_total` で数える（S8b。[S8b で分かったこと](#s8b-で分かったこと)）。

## 目次

- [背景](#背景)
- [パッケージと名前](#パッケージと名前)
- [責務の境界の基準の適用](#責務の境界の基準の適用)
- [検査の置き場](#検査の置き場)
- [settle の周](#settle-の周)
- [停止規則](#停止規則)
- [検証](#検証)
- [段からスキルへの対応](#段からスキルへの対応)
- [制御の持ち主](#制御の持ち主)
- [スキルの一覧](#スキルの一覧)
- [W の各ファイルの行き先](#w-の各ファイルの行き先)
- [契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖)
- [差し戻し](#差し戻し)
- [結合の禁止と不変条件](#結合の禁止と不変条件)
- [audit への結合](#audit-への結合)
- [probe への結合](#probe-への結合)
- [retro への結合](#retro-への結合)
- [成果物の置き場](#成果物の置き場)
- [原則の単位](#原則の単位)
- [静的な処理の置き場](#静的な処理の置き場)
- [スキル内の全ファイルの行き先](#スキル内の全ファイルの行き先)
- [Workflow source](#workflow-source)
- [関連する Issue](#関連する-issue)
- [外の参照の更新](#外の参照の更新)
- [起動数](#起動数)
- [変わる振る舞い](#変わる振る舞い)
- [移行](#移行)
- [実装の順序](#実装の順序)
- [未確認の前提](#未確認の前提)
- [やらないこと](#やらないこと)
- [利用者に聞くこと](#利用者に聞くこと)
- [付録 事実の地図](#付録-事実の地図)

## 結論

- 判断を要する責務を 4 スキルにする。仕分け（`triage`）、流れを閉じる（`flow`）、前提の裁定（`settle`）、書く（`draft`）。4 つは利用者が直接呼ばない内部スキルにする。#341 以降の router の索引の規則（索引から外れる内部スキルは fm-run が挙げた `loom:fm-*` だけ）にどう載せるかは、[未確認の前提](#未確認の前提)の 28。loom-playbook.md で改めた: 4 スキルは `prd`・`spec` の段の設計・生成の担当になる（[生成物と照らす先](loom-playbook.md#生成物と照らす先)）。
- （loom-playbook.md で改めた: 入口 `author` は作らず、往復は共通の段の driver が持つ。[共通の段](loom-playbook.md#共通の段)）4 スキルの間の往復は、loom が持つ。入口 `author` は loom の mode（playbook）で、並びは `loom/scripts/modes/author.mjs` の静的な表、文章の手順は `playbooks/author.md`。loom の `decide` が mode のモジュールへ並びを委ね（委ねる範囲は未確認の前提の 27。S9 の始めに決める）、`decide` に prd の分岐は混ぜない。goal は全 mode に共通の `decide` の段で、author の並びはその後の `triage` から始まる（author は goal → triage。決定 15）。`author` は CLI・台帳・`next`・状態を持たない（[入口](#入口author)）。`flow` と `settle` は互いを呼ばず、契約ファイルを残すだけにする。
- 制御は 1 本の周に作り直す。`settle` の波 → probe（1 回の Workflow の中で exam と judge）→ `flow` の波（要るときだけ）。旧の項目ごとの入れ子の再試行は写さない（[周](#settle-の周)）。
- 検査は波の外で行う。役は自分の検査を走らせない。検査は各スキルの CLI で、書いた役と別のプロセスが各 SKILL.md の手順から走らせる（loom の `next`（mode `author`。loom-playbook.md で改めた: 段の driver）は段を返すだけで、CLI を呼ばない）。旧 `flowCheck` の役は無くなり、検査は Workflow を起動しない（[検査の置き場](#検査の置き場)）。
- 停止規則は周の定義に埋め込み、TLC で確かめる。旧が持つ停止（書き直した hold の再不合格、変換後の問いの不合格、反映の周の枯渇、`finalHold`、probe の未決）は、全部「止まる」か「不合格として数える」かのどちらかに決めた。上限に達して残ったものを「全部 hold にして続ける」ことはしない（[停止規則](#停止規則)、[検証](#検証)）。
- 差し戻しは 1 本にする（loom-playbook.md で改めた: [差し戻し](loom-playbook.md#差し戻し)）。audit の結果は retro が層に写し、loom が retro の行き先から呼ぶスキルを引き（`pending_rework`）、層・単位・原因の記述だけを渡す（[差し戻し](#差し戻し)）。
- 質問の導出と回答は `settle` が持つ。保存と INDEX は `draft` が持ち、implement と同じく repo の受け持ちファイルに直接書く。loom は成果物を書かない（`loom.md:144`）。検証不能だけが残った版は `loom.md:319` に合わせて進める（保存し、一覧を報告に出す）。
- 周の上限は 2 つ（loom-playbook.md で改めた: 1 つの手段で 2 周の規則に一本化し、届いたら手段を変える）。loom の `max_cycles` = 2（retro の差し戻し。`cycles#` で延長）と、`settle` の周の上限 = 2（loom の config から渡す）。`MAX_GATES` は置かない。利用者停止の数の上限は `settle` の周の上限から導かれる（`I4_GatesBounded`。[検証](#検証)）。
- 要求・仕様の監査は audit の固定の観点にし、裁定とその確認は probe の問いの束にする。目標の契約は `loom:goal` を通して固定する。
- `doc_check.mjs`（4874 行）は無くす。workspace の読み書きは ledger の API に、静的な検査は各スキルの `scripts/` に移す。`formal-model` は `draft` の `scripts/` に置く。
- `references/` の 14 ファイルは、10 の原則（1 ファイル 1 原則）と、行き先が別の 4 つに分ける。
- 保存する文書の形（要求文書・仕様書・`.tbd.json`・INDEX）は変えない。
- 実装は 13 の PR（S1〜S12 と S8b）に分ける（loom-playbook.md で改めた: S9・S11・S12 は P5・P9・P10 へ移した）。旧 `prd-spec` は S12 まで今のまま動かし続け、新しいスキルは並べて足す（[移行](#移行)）。
- 起動数に固定の数値目標は置かない（依頼者の決定 6 の再固定）。1 回の run の最悪を、実際の呼び出し点から導いた式 1 つで文書に書き、その値を `Design.cfg` の `MaxRuns` に入れて TLC が上から確かめる。起動を止める門は置かない。式は W = (3 + 2`R`) + (6 + `Sa`) + 4`SC` + `C` × (`Sa` + 3)。実値（`R` = 3、`Sa` = 33、`SC` = 2、`C` = 2）で 128、典型は約 12 で、典型は S11 で測る。式は項ごとに 4 つの構成で、上から（W で `RunsBounded` が破れない）・下から（W − 1 で破れる）TLC が確かめ、止まった子スキルからの再開が W を超えないことも確かめた。実値の `Sa`・`R` はモデルより大きく、そこは式の外挿で、probe の答えの検証に失敗して例外を投げる経路など上界にならない経路は含めない（[起動数](#起動数)、[未確認の前提](#未確認の前提)の 19〜21）。

## 背景

`prd-spec` は 1 つのスキルが 13 の段（S0, 1, 2, 3, 3a, 3b, 4, 5, 6, 3a', 7, 8, 9。`plugins/loom/skills/prd-spec/SKILL.md:46-55`）を持つ。

| 塊 | 規模 | 根拠 |
|---|---|---|
| Workflow source `prd-spec.js` | 3207 行。純粋関数 67–739、段の関数 2359–3073、役の裁定・確認・収束の共有部 1105–2358 | `plugins/loom/workflows/prd-spec.js`（`// PURE_END` が 739 行） |
| `doc_check.mjs` | 4874 行。workspace モード 25（`WS_MODES`, 1827 行）と単体の検査 1（`runChecks`, 1442 行） | `scripts/doc_check.mjs` |
| 役の契約 `agent-contracts.md` | 882 行。9 つの役の節と W の書き手の表（113–129 行） | `schemas/agent-contracts.md` |

loom.md が決めた方向と食い違う点は次のとおり。

1. 1 つの Workflow が 12 の段を流し、1 回の起動に複数の責務の役が混ざる（[段からスキルへの対応](#段からスキルへの対応)）。loom.md は「Workflow の 1 回の起動は 1 つのスキルの波」と決める。
2. 往復の上限と停止理由が `prd-spec.js` の中に散る（[制御の持ち主](#制御の持ち主)）。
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
| `settle` | 内部 | 未決・組・指摘の裁定、質問の導出と回答（`answer`） |
| `draft` | 内部 | 要求文書・仕様書の本文と meta を書き、申告を返す。保存と INDEX も持つ |
| `author`（loom の mode。決定 8。loom-playbook.md で改めた: 作らない） | loom の mode（スキルを足さない） | 全 mode に共通の goal の段の後に、`triage` → `flow` → `settle` → `draft` → audit → retro を順に呼ぶ並び（`modes/author.mjs`）と文章の手順（`playbooks/author.md`） |

既存の名前（`loom, ledger, goal, design, test, implement, verify, audit, probe, retro, locate`。`tests/loom-copies.test.mjs:13`）と `fm-*` に当たらない。`author` は mode の名前で、スキル名ではない。

4 つを内部スキルにする理由は、description の競合を作らないため。利用者が呼ぶのは loom だけで、description と trigger の設計は 1 つで済む。`loom` の description に mode `author`（要求文書・仕様書の作成）を足し（loom-playbook.md で改めた: author は作らない。description は P10 で直す）、公開は S12 で行う（`loom.md` の「description の競合は loom で解く」と同じ型）。`goal/SKILL.md:9` の「対象外…（prd-spec）」は loom の mode `author` を指すように直す。

## 責務の境界の基準の適用

| 要素 | 判断を要するか | 置き場 |
|---|---|---|
| intake・flowFramer・resolver・writer | 要する | `triage`・`flow`・`settle`・`draft` |
| resolver-verifier | 要する（独立した確認） | probe（[probe への結合](#probe-への結合)） |
| implementer・grounding・crossDoc | 要する（固定した観点の監査） | audit（[audit への結合](#audit-への結合)） |
| flowCheck（`ROLE_OPTS` の `flowCheck`, `prd-spec.js:27-37`） | 要さない。Workflow が CLI を実行できないので、コマンドを走らせて stdout を写すために起動していた（`prd-spec.js:23-26` のコメント、`independentFlow` 1665–1692） | 役をやめる。CLI は各スキルの SKILL.md の手順（司令塔）が、書いた役と別のプロセスで実行する。loom の `next`（mode `author`。loom-playbook.md で改めた: 段の driver）は次の段を返すだけで、CLI を実行しない |
| `doc_check.mjs` の 25 モードと単体の検査 | 要さない | [静的な処理の置き場](#静的な処理の置き場) |
| telemetry・選別 | 要さない | retro の `scripts/` |

## 検査の置き場

決定: 役は自分の検査を波の中で走らせない。検査は全て各スキルの CLI（静的）で、波の外で、書いた役と別のプロセスが走らせる。走らせるのは各スキルの SKILL.md の手順（司令塔が CLI を呼ぶ）。loom の `next`（mode `author`。loom-playbook.md で改めた: 段の driver）は次の段（スキル名と段）を返すだけで、他のスキルの CLI を呼ばず、scripts は ledger の `api.mjs` だけを import する（INV-1。S4 で `flow` を作って確かめた。#352 のレビューの MEDIUM 6）。

- 理由。Workflow は CLI を実行できない。旧は、コマンドを走らせて stdout を写すためだけに `flowCheck` の役を起動していた（`prd-spec.js:23-26`、`independentFlow` 1665–1692）。波の外の CLI なら、役の起動が要らず、書いた役が結果を主張する余地も無い。
- 帰結。検査の CLI（plan の検査、flow の再計数、questions の導出、doc の lint、tree digest）は Workflow を 0 回起動する。起動数は、役が判断する波と probe だけで数える（[起動数](#起動数)）。
- probe は 1 回と数える。exam と judge は 1 回の Workflow の中の 2 つの波である（`probe-cli.mjs:279-299` が次の波を返し、`probe-run.js:190-201` が 1 つの run の中で流す）。

## settle の周

loom-playbook.md で改めた: settle の周の上限は、1 つの手段で 2 周の規則に一本化する（[変わるもの](loom-playbook.md#変わるもの) の 15）。`hold_failed`・`converted_failed` は answer で再開できるようにする（P5）。問いと周の上限で利用者を待つことは、自律判断と手段の切り替えに替える（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。下は S6a で実装した形の記録。

周は 2 つの数える器に分かれる。**`settle` の周**は、`settle` の再試行・`flow` の直し・回答のあとの再開・裁定の答えが使う（再試行の辺は全て 1 周を使う）。数える持ち主は `settle`（`SETTLE_STATUS`）で、上限は 2。loom の config から渡す（audit の `AUDIT_LIMIT_KEYS`、`loom-core.mjs:14` と同じ型）。**loom の周**は retro の差し戻しの周で、`L.cycle`（`loom-cli.mjs:134`）が数え、上限は `cycleLimit`（`loom-core.mjs:125-126`）の `max_cycles` = 2（`loom-core.mjs:12`）。上限に達すると `cycles#` の人間判断（`loom-cli.mjs:325`）で止まり、利用者が `answer` すれば延長される（延長はモデルの外）。初回の通しはどちらの周も使わない。初回の通しは、前段（`goal` → `triage` → 初稿の `flow`）と、続く `settle` → probe → `flow`（要るときだけ）→ `draft` → audit → retro。`settle` の周が上限に達してなお辺が要るときは `needs_input`（`cycle_limit`）で止まる（`loom.md:337`。残りを hold に変えて続けない。モデルはこの停止を再開できないものとして置く）。

**前段の波の起こし直し（周を使わない）。** 前段の波（`triage`・初稿の `flow`）は、波の外の CLI の検査が落ちたら、司令塔が SKILL.md の手順で同じ波を起こし直す（mode `author` の並びは同じ段を返す）。上限は `MAX_CHECK_REWORK`（3。`prd-spec.js:55`）で、超えたら `needs_input`（`check_rework`）。この起こし直しは周を使わないが、起動数には数える（[起動数](#起動数)）。モデルの `Triage`・`Flow0` が、検査落ちの再起動を `MaxCheckRework` まで選べる。

| 辺 | 起点 | 呼ぶもの | モデルの遷移 |
|---|---|---|---|
| settle の再試行 | probe に落ちた項目（未決を含む）。`flow` の再計数の中の probe の不合格も同じ | `settle` の波、probe | `AfterProbe` → `Settle` → `Probe` |
| flow の直し | `flow` の再計数が出した、`flow` の波でしか直せない符号か書き換えた要素。lint の差し戻し（下の lintOnce）も同じ辺 | `flow` の波。書き換えた要素があれば probe 1 回 | `Recount` → `Flow` → `Recount` |
| 利用者の回答の再開 | 回答がそろった（`settle` の `answer` のあと、loom の `next`） | `settle` の波、probe、必要なら `flow` の波 | `Resume` |
| 差し戻しの再 draft | retro が設計・実装の層（arch・unit_*）へ写した | `draft` の波、再監査、retro | Env の `RetroNext` の rework（loom の周。`pending_rework`） |

- 要素の再 probe は独立した辺でなく、`Recount` の中の probe 1 回（Workflow 1 回）で、書き換えた要素だけを束にする。この probe の結果は `settle` の取り込みと同じ規則（`AfterProbe`）を通る。合格なら draft へ。不合格・未決・答え無しは不合格として連続失敗に数え、hold が 2 回目に落ちれば `needs_input`、変換した問いが落ちても `needs_input`、そうでなければ周を 1 つ使って `settle` の波へ戻る。上限で残れば `needs_input`。未決を合格にする変異 `recount_undecided_pass` は `D_UndecidedNotPass` が kill する。
- 質問は、回答のあとの再開が `settle` の周を 1 つ使える間だけ出す。周の上限に達しているときは問わずに `needs_input` にする（最後の周で問わない。`ask_at_cap` が反証する）。利用者停止は必ず再開（`settle` の周 +1）を通るので、質問の停止の数は `settle` の周の上限以下になる。`MAX_GATES` は置かない。`I4_GatesBounded` が `settle` の周の上限から導かれることは、回答の再開が周を使わない変異 `resume_free` を kill することで確かめる（`Design.cfg` の `MaxGates` = `MaxSettleCycles` は `I4_GatesBounded` のためだけの定数で、門の条件は無い）。
- 方針・要求層の指摘は `settle` へ戻さず利用者へ返す（`loom.md:328`、[差し戻し](#差し戻し)）。

### 1 周の順序

初回の通しの前段は `goal` → `triage` → 初稿の `flow` の波で、`settle` が `FLOW` を読むので `settle` より前に要る。次の 1〜5 が周の中身。

1. `settle` の波が、検証前か不合格の項目をまとめて裁定する（resolver 1 体）。
2. probe が、裁定・決定・flow の要素を 1 つの束で検証する。結果は `settle` の CLI が項目の状態に機械的に写す（判断は無い）。
3. `settle` の CLI が、probe に通った問いだけを利用者への質問に導く（静的）。質問があれば `settle` が `needs_input` で止まり、loom が `halted_skill` として返す（`gates` を 1 増やす）。利用者の回答は `settle` の `answer` に流し、同じ `stateDir` で loom の `next` に戻る（`loom-core.mjs:333-343`、loom の `SKILL.md` の手順 3）。
4. 反映が要るとき、`flow` の波が裁定と回答を flow.json に書く。書き換えた要素の ID は `FLOW_STATUS.rewritten` に載る（持ち主は `flow` の CLI。検出は、書く前後の flow.json の要素ごとの digest の比較で、静的）。
5. `flow` の CLI が静的に再計数する。符号が無ければ、`FLOW_STATUS.rewritten` の要素を probe 1 回にかける。全て合格なら draft へ。不合格・未決があれば、`settle` の取り込みと同じ規則へ回す（上の表）。

`flow` が書き換えた要素の `verdict` を「未検証」に戻すのは、`settle` の CLI（`FLOW_STATUS.rewritten` を読み、自分の台帳の項目の状態を戻す）。`flow` は `settle` の台帳を書かない（INV-2）。hold・問いは、probe を通り直すまで draft に載らず、利用者にも聞かない（I3b、I1、I2）。

### 項目の状態

項目は `ruled`（裁定済み）→ probe の結果で `verified`／`failed(n)` になる。`n` は連続した不合格の回数で、合格すれば 0 に戻る。

- 1 回落ちた項目は、次の周の `settle` の波で再裁定される。
- 連続 2 回落ちた問いは、次の周で「変換」を指定される（問いを保持規則か別の問いに変える）。`form` が `conv` になる。
- 連続 2 回落ちた hold は止まる。

### flow の符号の行き先

旧 `prd-spec.js` の `FIXERS_BY_CODE` の表は `flow` の `scripts/flow-core.mjs` の `FIXERS` に移し、`flow` の CLI の `check` が符号ごとの行き先（`routes`）を返して `FLOW_STATUS.routes` に残す。値に呼び先のスキル名を入れない（INV-3(a)）。

| 値 | 意味 | 司令塔・mode `author` の扱い（静的） |
|---|---|---|
| `framer_only` | `flow` の波でしか直せない（旧 `framerOnly`: `FLOW_NOSOURCE`・`FLOW_DESTRUCTIVE_UNCONSTRAINED`・`FLOW_CASE_NOSOURCE` など） | `flow` の波へ回す。周を 1 つ使う。直した主体は `flow` に限る（I7） |
| `either` | 旧は裁定の台帳か flow のどちらで直してもよい | 判断を持たず、常に `flow` の波へ回す（周を 1 つ使う）。台帳で直るものは、`flow` の波が裁定を読んで反映した結果として再計数で消える。`settle` へ戻す辺は無い |
| `unknown` | 表に無い（旧 `prd-spec.js` の未知の符号の停止） | `flow` の CLI が `needs_input`（`unknown_code`）で止める。直った扱いにして続けない。`next` はこの停止を `FLOW_STATUS` から読むだけで、符号の行き先は判断しない |

### lintOnce の置き場

旧 `lintOnce`（`prd-spec.js` の `lintOnce`）は、lint を直す差し戻しの前に flow と open を控え（stash）、差し戻した結果が閉じなくなったら控えに戻す（unstash）。新しい置き場は `flow` の CLI で、波の外にある。

- 閉じた結果は先に `FLOW` に書く。lint の通知があれば `FLOW_STATUS.phase` を `lint` にし、`begin` が `purpose: lint` の波の入力（lint の一覧と今の `FLOW`）を返す。**閉じていない結果は `FLOW` に書かない**ので、書いた版がそのまま控えになる。別の控えのファイル（`tx/`）は要らず、`begin` が控えを取れずに波を呼ばない経路も無い。
- 同 CLI の `check` が、波の後に再計数し、閉じていなければ書かずに直す前の版を残す。残したら `FLOW_STATUS.restored` に印を付け、`notices` に理由を書く。閉じて lint が残っても止めない（`notices` に残す）。
- lint は止める規則ではなく通知（`notices`）。差し戻しは 1 回に限る（`phase` が `lint` → `done`）。
- lint を見る要素は、旧は「今の版に合格の検証が無い要素」。S4 には検証の記録が無かったので全要素を見た。S6b で、flow の CLI が `SETTLE_STATUS.items` を読んで、検証に通った要素（item が `verified` で、検証した版の digest が今の版と同じ）を `scope` から外す（`lintScope`。`checkFlow` の `scope` 引数）。settle の契約が無ければ全要素を見る。

### 独立した再計数の記録

旧は、別の agent が flow を数え直し、その主張と stdout のずれを `noteIntegrity` に記録した（`prd-spec.js:1687-1688`）。新設計は数えるのが CLI で、主張する役が無いので、このずれという種類の記録は無くなる。`integrity` に入るのは digest の照合の食い違いだけ（[照合の連鎖](#照合の連鎖)）。

## 停止規則

loom-playbook.md で改めた: loom の周・retro の行き先・`cycles#` にかかわる行は、1 つの手段で 2 周の規則と [利用者へ返すとき](loom-playbook.md#利用者へ返すとき) に置き換わる。settle と flow の CLI の停止は S6a・S4 で実装した記録として残す。

旧の停止を、周に固有のものとして 1 つずつ決めた。「モデルの変異」は、その規則を外すと TLC が反例を出す変異（`tests/formal/prd-spec-split/Design.tla` の `Mut`）。

| 旧の停止（`prd-spec.js`） | 新設計 | 持ち主 | モデルの変異 |
|---|---|---|---|
| 書き直した hold が再び落ちたら止まる（2113–2115、2127–2128） | 連続 2 回落ちた hold で `needs_input`（`hold_failed`） | `settle` の CLI | `hold_fail_continue`（`D_HoldFailStops`） |
| 問いに変換した後の不合格で止まる（1781–1785） | 変換した問い（`conv`）が落ちたら `needs_input`（`converted_failed`） | `settle` の CLI | `conv_fail_continue`（`D_ConvFailStops`） |
| 反映の周の枯渇で止まる（1987–1989） | 反映も `settle` の周で、`settle` の周の上限（2）で `needs_input`（`cycle_limit`）。差し戻しは loom の `max_cycles`（2）で `cycles#` の人間判断 | `settle`・loom | `no_settle_limit`・`ask_at_cap`（`D_SettleCyclesBounded`）、`no_limit`（`I5_CyclesBounded`）、`spin`（`I5_Terminates`） |
| `finalHold` は残りを hold に変えて `blocked` を返す（3016–3060） | 上限で残りがあれば `needs_input`。残りを hold に変えて続けることはしない（残りの一覧は報告に出す） | `settle`・loom | `limit_done`（`I5_DoneMeansAllVerified`・`I6_DoneSavedCurrent`） |
| probe の `undecided`、答えのファイルが無い停止（`probe-cli.mjs:149-157`） | 不合格と同じに数える（`fails` に足す）。合格にしない。理由（`undecided`・`no_answer`）は `SETTLE_STATUS` に残す。束全体が答え無しなら全項目が未決 | `settle` の CLI | `undecided_pass`（`D_UndecidedNotPass`） |
| 表に無い符号で止まる（旧 `prd-spec.js` の未知の符号の停止） | `needs_input`（`unknown_code`）。再開できない | `flow` の CLI（`FLOW_STATUS.stopped`。mode `author` は状態を持たないので、止めるのは符号を数える CLI） | `unknown_continue`（`I7_UnknownCodeStops`） |
| 回答の行が欠ければ止まる（`answersUnchecked` 2281–2292） | 欠けた ID を示して同じ停止にとどまる（`gates` は増やさない）。欠けたまま進まない | `settle` の `answer`（audit・goal の `answer` と同じ型。静的に回答の行を数え、欠けた id は拒む） | `resume_partial`（`I8_NoProgressWithoutAnswers`） |
| audit が上の層・検証不能で進めた版 | 検証不能だけの版は `loom.md:319` に合わせて進める。保存し、検証不能の一覧を報告（`out/loom/status.json`）に載せる。上の層（方針・要求）の確定指摘は retro が `goal`・`human` へ写して止まり、`done` に残らない | loom・`draft`・retro | `unverified_silent`（`D_UnverifiedReported`）、`ignore_goal_route`（`D_UpperNotDone`） |
| 利用者停止の上限（`MAX_GATES`） | 無くす。質問の停止の数は `settle` の周の上限から導かれる（上限で `needs_input`。質問を hold に変えて続けることはしない） | `settle` | `resume_free`（`I4_GatesBounded`、`StopReturnKeeps`）、`ruling_free`（`StopReturnKeeps`）、`gate_uncounted`（`I4_GateCounted`） |
| 子スキルの停止（audit の `limit`・上の層以外の `needs_input`・`blocked`、起動数の上限） | 止まった子の CLI に `answer`・`config` を流し、同じ `stateDir` で loom の `next` に戻る。`blocked` は loom の `blocked` で終える | loom | `halt_skip`・`audit_ni_other_continue`（`AuditStopsRespected`）、`resume_reset_audit`・`resume_reset_cycles`（`StopReturnKeeps`）、`halt_keep`（`D_HaltOnlyWhenStopped`） |

止まる規則は全て、止まる理由を止めたスキルの status の `stop_reason` に 1 つ書く。再開できるか否かは、共有の `statusSchema` に欄を足さず、止めたスキルの閉じた表が持つ（`flow` は `scripts/flow-core.mjs` の `CAUSES`。`check_rework`・`unknown_code` はどちらも `resumable: false`。回復は `init` からやり直す）。loom は `halted_skill` として上へ返す（`loom-core.mjs:333-343`）。再開できない停止（モデルの `hp` = `none`）は、`settle` の周の上限、前段の検査落ちの上限、`Pose`・`Recount` の周の上限、表に無い符号、audit の `blocked`、retro の `goal`・`human`、loom の周の上限。

### hold の指定の出どころ

旧 `holdOrders`（`prd-spec.js:1247`）は、連続失敗の回数だけでは導けない出どころを持つ。新設計は次のとおり決める。

| 旧の出どころ | 新設計 |
|---|---|
| 連続失敗の回数 | `settle` の CLI が、毎周の入力として項目の連続失敗の回数から導く（状態に持たない） |
| `holdLeft`（質問の上限による hold の指定。2134–2135、2517、2806、2811） | 無くす。`settle` の周の上限に達したら `needs_input`（上の表）。質問を hold に変えて続けない |
| `adopt`・`newHoldsInW`（resolver が指定外に作った hold を採る・書き直させる。1997–2012） | `settle` の CLI の取り込みが、指定の無い hold を不合格として扱い、連続失敗に足す。書き直しは次の周で行う。状態は持たない |

### 周の外の状態の持ち主

- 回答の行の計数と質問の導出は静的で、`settle` が持つ（`settle` は質問の導出と `answer` を持つ。loom の「止まった子の CLI へ回答」の型に合わせる）。
- `tree_digest` の持ち主は `draft` だけ（[照合の連鎖](#照合の連鎖)）。
- `integrity`（digest の照合の食い違い）は、照合して食い違いを記録するスキルが自分の status に書く。今書くのは `draft` だけ（writer の読んだ `resolutions_digest` の食い違い）。`FLOW_STATUS` に `integrity` の欄は無く、`settle` は `init` で空の配列を置くだけ。author は状態を持たない（[S10 で分かったこと](#s10-で分かったことretro)）。

## 検証

loom-playbook.md で改めた: 下のモデルは mode `author` の並び・retro の行き先・loom の周を写している。それらは作らない。モデルの前段の順（goal → triage）は今の設計と同じ。

TLA+ のモデル（`tests/formal/prd-spec-split/Design.tla`）は `Env.tla`（既存スキルの実契約。audit の `decide` の全結果、retro の probe と行き先、指摘の出来事の id に周を含めること）と合成し、`Acceptance.tla` の 25 変数と設計固有の内部変数 10 個（`fails`・`form`・`und`・`chk`・`up`・`rc`・`sc`・`rep`・`hp`・`rs`）で I1〜I8・I1b・I3b・`RunsBounded`・`RunsStep` と C7 の性質（`PremiseOnlyAfterThreshold`・`PremiseBeforeRework`）を検査する。設計固有の `D_HoldFailStops`・`D_ConvFailStops`・`D_UndecidedNotPass`・`D_SettleCyclesBounded`・`D_HaltOnlyWhenStopped`・`D_UnverifiedReported`・`D_UpperNotDone` と `StopReturnKeeps` は停止規則を直接守る。停止規則ごとの変異と、その変異を kill する性質の正本は[停止規則](#停止規則)の表で、`check-design.sh` がその対応を実行する。実行は `check-design.sh`（全性質）。変異と、それを kill すべき性質の組は、`check.sh` が 28 組、`check-design.sh` が 41 組を持つ。

モデルの対応: `GoalRun`・`Triage`・`Flow0`＝前段の波（検査落ちの再起動を `MaxCheckRework` まで）、`Settle`＝`settle` の波、`Probe`＝probe の 1 回、`AfterProbe`＝`settle` の CLI の取り込み（`flow` の再計数の中の probe の不合格もここを通る）、`Pose`＝`settle` の質問の導出、`Flow`＝`flow` の CLI check と波、`Recount`＝`flow` の CLI の再計数と書き換えた要素の probe、`Draft`＝`draft` の波、`Resume`・`RulingAnswer`・`Continue`＝止まった子の CLI への `answer`・`config` のあとの loom の `next`（`Resume` は `settle` の問い、`RulingAnswer` は `settle` の hold・変換した問い、`Continue` は audit の `limit`・`ni_other`・起動数の上限。`settle` の周は `Resume`・`RulingAnswer` だけ +1）、`EnvAudit`・`EnvRetro`＝Env の audit の `next` と retro（差し戻しの再 draft と前提確認の probe を含む）、`Save`＝保存（`complete` と検証不能だけの版で。検証不能の一覧を報告に載せる）。

起動数（C3）: 起動を止める門は無い（`RunsOpen` は無い）。`runs` は数えるだけで、`MaxRuns` は[起動数](#起動数)の式の値であり、TLC が `RunsBounded` を上から確かめる。`Design.cfg`（`R` = 0、`Sa` = 1、`SC` = 2、`C` = 2。式 26）は全性質を確かめ、届くことは項ごとの 4 つの構成（`tight-front`・`tight-settle`・`tight-combined`・`tight-premise`）で `MaxRuns` を 1 小さくすると `RunsBounded` が破れる検査で確かめる（結果は[起動数](#起動数)）。止まった子からの再開が W を超えないことも確かめる。

モデルは抽象で、次を持たない。項目ごとの細かい順序、保存する文書の中身。`MaxGates`（= `MaxSettleCycles` = 2）は `I4_GatesBounded` のためだけの定数で、門の条件ではない。変異 `resume_free`（回答の再開が周を使わない）が `I4_GatesBounded` と `StopReturnKeeps` で kill されることが、`MAX_GATES` を置かない根拠になる。モデルの定数は小さい値（`MaxCycles` = 2、`MaxSettleCycles` = 2、`MaxCheckRework` = 0、audit は 1 周 1 段）で、実値の式の値は[起動数](#起動数)の式に入れて求める。

モデルの外にある停止規則: `no_progress`（audit と `draft` の件数比較）、`budget`（loom が渡す残り。`BudgetLimit` で上近似）、domain 評価の失敗による `needs_input`（1603）。いずれも静的な比較か外から渡る値で、周の遷移と独立なので変異を置かない。実装の S9 のテストで直接守る。方針・要求層の指摘への回答の往復、loom の `cycles#` の答えによる周の延長、goal の再照合（`route:`・`baseline:`）もモデルに無い。前段の順は goal → triage（決定 15）で、モデルも `GoalRun` → `Triage` → `Flow0` の並び（`Init` の `phase` = `"goalrun"`）を持つ。`D_GoalFirst` が順を固定し、変異 `triage_first` が破る。前段の各段の起動数は段ごとに閉じており（goal 1、triage・初稿の flow は各 1 + 検査落ちの再起動 R 以下）、和は順序に依らない。

## 段からスキルへの対応

付録の地図から引いた。1 回の Workflow に 1 つのスキルの役だけが入るよう、役の単位で割る。

| 今の段（関数, 行） | 今の 1 回の流れに混ざる役 | 分けた後 |
|---|---|---|
| 1（`stage1` 2359） | flowCheck（reset）、intake | `triage` の波 1 回。reset と plan の検査は `triage` の CLI |
| 2（`stage2` 2404） | flowFramer、plan の検査 | `flow` の波 1 回（初稿）。検査は `flow` の CLI |
| 3・3a・3b・6（`stage3` 2457、`stageApply` 2486、`stage3b` 2524、`stage6` 2794） | resolver、verifier、flowFramer、flowCheck | [周](#settle-の周)。裁定は `settle`、検証は probe、反映は `flow` |
| 4（`stage4` 2630） | flowCheck（`4-backup`）、writer | `draft` の波（初稿）。控えは `draft` の CLI |
| 5・8（`stage5` 2717、`stage8` 2911） | implementer・grounding・crossDoc、追加の監査役 | audit（変えた単位の hash だけ読み直される） |
| 7（`stage7` 2853） | flowCheck（`7-backup`）、writer | `draft` の波（実装層の差し戻し。原因の記述から作り直す） |
| `finalHold`（3016） | resolver、flowCheck | 無くす。上限で `needs_input`（[停止規則](#停止規則)） |
| 9（`stage9` 3064） | 無し | `draft` の保存の CLI（保存と INDEX。repo の受け持ちファイルへ直接書く） |

## 制御の持ち主

loom-playbook.md で改めた: mode `author`・retro の行き先・loom の周を前提にした下の表は、共通の段の driver と、1 つの手段で 2 周の規則に置き換わる（[共通の段](loom-playbook.md#共通の段)、[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。

`loom.md:141-150`（スキル loom）と 311–340（差し戻しの流れ）の型にする。router は loom だけで、loom の `decide`（`loom-core.mjs:312-`）が契約から次を決める。mode `author` は並びの表（`modes/author.mjs`）を渡すだけで、状態を持たない。retro の差し戻しの周は loom が数え（`L.cycle`）、`settle` の周と単位ごとのやり直しは各スキルが数える。

止まった子スキルへの戻り方は、loom の既存の手順に従う（止まった子の CLI に `answer`・`config` を流し、同じ `stateDir` で loom の `next`。`loom-core.mjs:333-343`、loom の `SKILL.md` の手順 3）。本設計は専用の再開の命令を足さない。

| 上限・規則 | 今の置き場 | 持ち主 |
|---|---|---|
| `MAX_AUDIT_PASSES` = 4（54）、`MAX_SETTLE_ROUNDS` = 3（56） | `stage8` 3010、`settle` 1975 | 2 つの上限に分ける。retro の差し戻しの周は loom の `max_cycles` = 2（`loom-core.mjs:12`）、`settle` の周は `settle` の周の上限 = 2（loom の config から渡す）。初回の通しは数えない。[周](#settle-の周) |
| `MAX_GATES` = `2 + MAX_AUDIT_PASSES`（60） | `needsAnswers` 2218 | 無くす。質問の停止の数は `settle` の周の上限から導かれる（再開が周を使うので、利用者停止の数は周の上限以下）。goal の needs_input（`O<n>`）は loom の子の停止（`decide` の 4、childHalts）が `halted_skill` と `questions` として返す、方針・要求層は retro の `goal`・`human`（loom が返す） |
| `ASKS`・`canAsk` | 段ごと | `settle` が自分の周の残りから決める（周の上限に達していれば問わない） |
| `MAX_CHECK_REWORK` = 3（55） | 段ごと | 前段の波（`triage`・初稿の `flow`）の、波の外の CLI の検査落ちを数える。数えるのは各スキルの CLI（`flow` は `check` が落ちた検査ごとに数え、反映・組み直しの波の中でも波ごとに 0 から数える。周の勘定は settle（S6）と loom（S9））で、波を起こし直すのは司令塔が SKILL.md の手順で `begin` を呼び直すこと。loom の `next`（mode `author`）は段を返すだけで周を使わない。[周](#settle-の周) |
| `STOP_REASONS`（669） | `finish` 944 | 止めたスキルの status の `stop_reason`（loom が `halted_skill` で返す）。[停止規則](#停止規則)の理由を足す |
| `no_progress` | `stage8` と `stage7`（2872） | loom の `decide`（mode `author` の並びが渡す）。audit と `draft` の status の件数を静的に比べる |
| `budget` | loom が渡す残り | loom の予算の上限（`decide` の最初の分岐。`loom-core.mjs:315`、`max_agents_total`）。triage の起動も数える。author は持たない |
| `item_routes`・`routeRecurring` | `stage8` 2991 | 捨てる。再発は audit の持ち越しと retro の振り返りに任せる（決定 7） |
| `STAGE_KIND`・`boundary:kind`（678, 3167） | main loop | 要らない（1 回の Workflow は 1 スキルの波） |

`flow` と `settle` は互いを呼ばず、契約ファイルを残すだけにする。回答や裁定を flow.json に写す判断は `flow` の役が行い、反映する裁定は、`SETTLE_STATUS.reflect` が示す設計だったが、S6b では flow が `SETTLE_RESOLUTIONS` と `SETTLE_STATUS.items` から数える（[S6b で分かったこと](#s6b-で分かったことsettle-と-flow-の結び)。`reflect` は空のまま）。

### 再計算できない状態の行き先

旧の Workflow の変数のうち、再計算できないものの扱い。

| 今の状態（行） | 新設計 |
|---|---|
| `holdFails`（1094）、rework 済み・rehold 済み・convert 済み（1488）、`askVerifier` 再問（1478）、`settleRound` 回数、domain 評価失敗（1603） | 項目の連続失敗の回数（`settle` の台帳）と周の数に置き換える。domain 評価が修正後も落ちた項目は `needs_input`（今の 1603 の run 停止と同じ） |
| `holdOrders`（1247） | [hold の指定の出どころ](#hold-の指定の出どころ) |
| `entryState.holds`（1241）、`cycleKinds`（1309） | 裁定に周の印（`cycle`）を持たせ、今の周で増えた hold を導く |
| `wasQuestion`（1522）、`before`（1493） | 項目に前の周の種類（`prev_kind`）を持たせる |
| `entryDigest`（1516）、`framed.ledger`（1517） | 要らない。`FLOW_STATUS` の digest が持つ |
| `claimedIssues`（1792）・`ruleIssues`（1818）・`ruleUnruled`（1810） | 裁定の反映が要る箇所（`stale_refs`）は flow が契約から数える。矛盾しうる決定の組（`conflicts`）は `settle` が決定の `targets` から数え、項目 `pair` として持つ（PRD の段は flow を通らないため、flow に置かない） |
| `reflectFc`・`reflectLater`（1980） | flow の `reflectionOf`（`SETTLE_STATUS.reflect` は S6b でも空。反映が要る箇所は flow が契約から数える） |
| `gatePassed`（2202） | `SETTLE_STATUS.gates`（`settle` が質問の停止を数える） |
| `skipped`（1556） | 捨てる（probe が全件を検証する） |
| `answersFree`（2490） | 回答の行の計数を `settle` の CLI が持つ（回答の digest から導く） |
| 再計算できるもの: `carry`（reconcile 1116）、`seen`/`failedFlow`、`wrote`/`unchecked` | 状態に持たない。`unchecked` は digest の照合で置き換える（[照合の連鎖](#照合の連鎖)） |


## スキルの一覧

### triage

- 責務: 依頼の仕分け。決定の起票、作る文書の単位（plan）。
- 読む契約: 無し（loom の `init` の `--request` と過去の run の `TRIAGE_DECISIONS`・`SETTLE_RESOLUTIONS`）。書く契約: `TRIAGE`、`TRIAGE_DECISIONS`、`TRIAGE_STATUS`。
- 波: intake 1 体。plan の検査（波の外の CLI）が落ちたら、司令塔が SKILL.md の手順で波を起こし直す。数えるのは `triage` の CLI（`MAX_CHECK_REWORK`）。

### flow

- 責務: flow.json を作り、閉じる。flow.json を書く唯一のスキル。
- 読む契約: `TRIAGE`、`TRIAGE_DECISIONS`（S4 で実装）、`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`（S6b で足した。無ければ無いものとして扱う）。書く契約: `FLOW`、`FLOW_STATUS`。
- 波: flowFramer 1 体（初稿・検査落ちの直し・lint の直し。S6b で、裁定の反映 `reflect` と回答での組み直し `reframe` を足した）。初稿は `triage` の後・`settle` の前（`settle` が `FLOW` を読む）。CLI: `init`（triage が complete のとき `FLOW_STATUS` を作る）、`begin`（波の入力: `purpose`・指摘・今の版）、`check`（再計数・符号の行き先 `routes`・書き換えた要素 `rewritten`・lint の控えと戻し・`check_rework` の停止）。
- 契約: `FLOW` は `kinds`・`closure`・`elements`・`open`（ID は `O-F<n>`。`O-T` と別）を持ち、閉じた object で、持てない欄は欄ごと消す（null は受けない）。型ごとに持てない欄は旧の put の拒否に当たり、新は `check` の静的な検査（`FLOW_SHAPE`）で受ける。

### settle

- 責務: 未決・組・指摘の裁定。質問の導出と回答（`answer`）。数える持ち主は `settle` で、質問の停止の数と `settle` の周を持つ。
- 読む契約: `TRIAGE`（`open`）、`TRIAGE_DECISIONS`、`FLOW`（`open`）、`FLOW_STATUS`、`PROBE_ANSWER`。書く契約: `SETTLE_RESOLUTIONS`、`SETTLE_STATUS`（質問・`gates`・`settle` の周を含む）、`SETTLE_QUERY`（probe の問いの束）。
- 波: resolver 1 体。probe の答えは CLI が規則で項目の状態に写す。質問は probe に通った問いだけを CLI が静的に導き、`needs_input` で止まる。利用者の回答は `settle` の `answer` が行の数を数えて取り込み、欠けた id は拒む。

### draft

- 責務: 要求文書・仕様書の本文と meta を書き、申告を返す。`tree_digest` を持つ。保存と INDEX も持ち、implement と同じく repo の受け持ちファイル（`docs/`・INDEX・`tests/formal/<topic>/`）へ直接書く（`implement/SKILL.md:28,74`）。
- 読む契約: `TRIAGE`、`TRIAGE_DECISIONS`、`TRIAGE_STATUS`（complete と `fixed_sha`）、`FLOW`、`FLOW_STATUS`（complete と `resolutions_digest`）、`SETTLE_RESOLUTIONS`、`SETTLE_STATUS`（complete と `items`）。書く契約: `DRAFT_STATUS`（`tree_digest`・`audited_digest` を含む）。
- 波: writer（依存の波ごとに単位を並列）。保存・INDEX・`formal-model` の写しは波でなく `draft` の CLI（静的）。

### 入口（author）

loom-playbook.md で改めた: mode `author`、`modes/author.mjs`、`playbooks/author.md` は作らない。入口は router が選ぶ playbook で、4 スキルは `prd` と `spec` の段の設計（triage・flow・settle）と生成（draft）の担当になる（[goal・todo・playbook](loom-playbook.md#goaltodoplaybook)、[生成物と照らす先](loom-playbook.md#生成物と照らす先)）。flow は `spec` の段だけに置く。author 固有の契約を作らないこと、loom が成果物を書かず draft が書くことは変わらない。

### 目標の契約（goal）

司令塔が依頼文から goal.md の草案を書き、request とともに loom の `init` に `--request`・`--goal` で渡す（`init` が実在を確かめる）。`decide` の goal の段（全 mode に共通。決定 15。loom-playbook.md で改めた: goal を固定した後に todo を展開する）が `loom:goal` を呼び、goal の照合役が照らして固定する。goal は `stateDir` 内の入力を拒む（`goal-cli.mjs:123-127`）ので、request と草案は `stateDir` の外に置く。`O<n>`（受け止められていない成果を goal が利用者に問うもの）では goal が `needs_input` で止まり、loom の子の停止（`decide` の 4、childHalts）が `halted_skill` と `questions` として返す。利用者の答えは goal の `answer` に流して loom の `next` に戻る。`triage` は goal の後に呼ばれ、goal の契約（`out/goal/goal.json`）を読んで仕分ける。goal の入力は書かない。


## W の各ファイルの行き先

置き場は `loom.md` の「台帳の置き場と契約ファイル」の規則に従う。`<stateDir>/<skill>/` はそのスキルの台帳と写し、`<stateDir>/out/<skill>/` は契約ファイル。契約ファイルを書けるのはそのスキルの scripts だけ（ledger の API 越し。INV-2、`loom.md` の「結合の禁止と不変条件」）。`agent-contracts.md:113-129` の全行を載せる。

| W のファイル（今の書き手） | 新しい持ち主 | 置き場 | 備考 |
|---|---|---|---|
| `input.md`、`answers/g<n>.md`（司令塔） | loom と止まった子スキル | 依頼は loom の `init` の `--request`。回答は止まった子の台帳（`answer` が書く） | author 固有の契約は作らない。逐語は各台帳が持ち、他のスキルは読むだけ |
| `precedent.json`（司令塔が `precedent.py list`） | `triage` | `out/triage/precedent.json`（`TRIAGE` の欄 `precedent`） | 過去の run の `TRIAGE_DECISIONS`・`SETTLE_RESOLUTIONS` を、利用者が渡す過去の `stateDir` から ledger の読み出しで集める。分割前の run の W（旧形式）は読まない（`agent-work.md` の移行コードを書かない規則）。この結果として旧 run の先例は失われる |
| `decisions.json`（intake）、`plan.json`（intake） | `triage` | `out/triage/decisions.json`、`plan` は `out/triage/triage.json` の欄 `plan`（S3 で別ファイルにしない形に決めた） | 段 1 の後は誰も書かない |
| `open.json`（intake と flowFramer の 2 者） | 2 者に分ける | `out/triage/open.json`（triage 分。`TRIAGE` の欄 `open`）、`out/flow/open.json`（flow 分。`FLOW` の欄 `open`） | 書き手が 1 者になる。読む側（`settle`・`draft`）は 2 つを合わせ、どちらも `TRIAGE`・`FLOW` の読み出しで読む。`O-` の採番が衝突しないよう、書き手が接頭辞（`O-T`・`O-F`）を付ける（triage は intake が `O-T<数字>` で書き、CLI が形を検査する。S3 で決めた。flow は S4 で決める）。この ID の形が保存する文書に出ないかは未確認（未確認の前提の 8） |
| `flow.json`（flowFramer、3a・3a' の resolver） | `flow` | `out/flow/flow.json` | resolver の例外をやめる |
| `resolutions.json`（resolver） | `settle` | `out/settle/resolutions.json` | sha の照合は下の連鎖 |
| `verifications.json`（resolver-verifier） | `settle` | `<stateDir>/settle/`（台帳。probe の答えを CLI が取り込んで書く） | 検証する役が書くのでなく、`settle` の CLI が probe の答えを規則で写す |
| `questions.md`、`questions.json`（`doc_check questions` の導出物） | `settle` | `SETTLE_STATUS` の `questions`（新しい契約の種類は足さない）。md は `settle` の CLI が描く | `settle` の裁定と probe の合格から `settle` の CLI が静的に導く。2 ファイルの rename の片落ち（`agent-contracts.md` の W の節の末尾）は 1 契約になって消える |
| `report.md`（`doc_check report` の導出物） | loom の報告 | loom の `out/loom/status.json`（`loom.md:319`。検証不能の一覧を含む） | `SETTLE_RESOLUTIONS`・`AUDIT_STATUS` から導く。md の描画の持ち主は[未確認の前提](#未確認の前提)の 24 |
| `<kind>-<topic>.md`・`.meta.json`（単位の writer） | `draft` | 文書は repo の `docs/<kind>/<topic>.md`、meta は `draft` の台帳の `meta/`（loom-playbook.md の[変わるもの](loom-playbook.md#変わるもの) の 11） | 既存文書は repo の path にあるまま読み、`draft` の `init` が隣の `.tbd.json` を meta の `tbd` に写す |
| `<kind>-<topic>.tbd.json`（司令塔の `place`） | `draft` の `init` の入力 | `draft` の `init` の引数 | |
| `findings/r<n>-<役>-<文書>.json`（各監査役） | audit | audit の台帳と `status-<phase>.json`（`AUDIT_STATUS`） | `usage.py:185` の glob をやめる（[retro への結合](#retro-への結合)） |
| `checks/plan.json` | `triage` | `TRIAGE_STATUS` | |
| `checks/flow.json` | `flow` | `FLOW_STATUS` | |
| `conflicts.json` | `settle` | `SETTLE_STATUS`（`items` の `pair`） | |
| `checks/doc.json`・`doc` の lint | `draft` | `DRAFT_STATUS.checks` | |
| `checks/audited-<n>.snapshot.json`（監査役だけが保存） | audit の単位の hash | `AUDIT_STATUS.units[].hash` | [契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖) |
| `checks/diff-audited-<n>.json` | `draft` | `DRAFT_STATUS.undeclared` | 改稿前後の項目ごとの diff と writer の申告の静的な比較 |
| `checks/*.stray.json`、`tree-digest`（4336） | `draft` | `DRAFT_STATUS`（`stray`・`tree_digest`） | `tree_digest` の計算も保持も持ち主は `draft` だけ（loom の `scripts/` には置かない） |
| `tx/<token>/*` | ledger の workspace API | `<stateDir>/<skill>/tx/` | 台帳か本文の控えと戻し。各スキルが自分の置き場で持つ |
| `tmp/<label>/`（役の作業用） | 各スキル | `<stateDir>/<skill>/tmp/<label>/` | 片付けは ledger の API（`doc_check` の `--sweep` が持っていた仕事） |

保存先の `docs/` に書くのは `draft` の保存の CLI だけにする（loom は成果物を書かない。`loom.md:144`）。比較の単位は[照合の連鎖](#照合の連鎖)で決めた。

## 契約ファイルと照合の連鎖

REQUIRES の 12 のキー（`prd-spec.js:634-646`）が段ごとの state の必須欄を並べ、実際にはほかに `passed`・`failed_ids`・`missed`・`about`・`answered`・`new_tbd`・`open_tbd`・`superseded`・`deferred`・`covers`・`entry_digest`・`reframed`・`roles_by_item`・`resolutions_sha256`・`fixed_sha`・`tx`・`notices` などが流れる。全部の欄の生まれる所と使われる所は付録にある。欄の持ち主は次の表が唯一の正本で、付録は持ち主を書かない。同じ名前の欄を 2 者が生むもの（`open`、`open_tbd`、`new_tbd`）は、`open` と同じく持ち主ごとに別の契約の欄に分け、書き手を 1 者にする（読む側は両方を合わせる）。

| 欄 | 持ち主 | 契約 |
|---|---|---|
| `units`、`covers`、`plan_sha256` | `triage` | `TRIAGE`、`TRIAGE_STATUS` |
| `fixed_sha`、`entry_digest`（既存文書の基準。旧は司令塔の `resetEntry`（2312）が生む。`triage` の CLI の `init` に移す。ただし `entry_digest` は S3 で S7 の draft に送った（`TRIAGE_STATUS` には null で残す）。`fixed_sha` は S3 の `init`） | `triage` | `TRIAGE_STATUS` |
| `entry_digest`（S7。draft の `init` が既存文書の項目ごとの指紋から書く）、`open_tbd`・`new_tbd`（S7。初期値も draft の `init` が隣の `.tbd.json` から書く） | `draft` | `DRAFT_STATUS` |
| `open_tbd`、`new_tbd`（初期値。旧は `resetEntry`。S7 で draft に移した。`TRIAGE_STATUS` には空で残す）、`open`（triage 分）、`precedent` | `triage`（決定側） | `TRIAGE_STATUS`、`TRIAGE` |
| `flow_digest`、符号の行き先、`restored`、`rewritten`（書き換えた要素の ID）、`open`（flow 分） | `flow` | `FLOW_STATUS`、`FLOW` |
| `about`・`passed`・`failed_ids`・`holds`・`answered`・`superseded`・`missed`・`resolutions_sha256`・`deferred`・`reflect`・連続失敗の回数・不合格の理由 | `settle` | `SETTLE_RESOLUTIONS`、`SETTLE_STATUS` |
| `questions` | `settle` | `SETTLE_STATUS` |
| `open_tbd`、`new_tbd`（writer が増やす分。旧は `absorbWriter`）、`docs`・`settled_written`・`revised`・`undeclared`・`tree_digest`・`audited_digest` | `draft` | `DRAFT_STATUS` |
| `audit`・`pending` | audit | `AUDIT_STATUS` |
| `gate`・`gates`・`settle` の周 | `settle` | `SETTLE_STATUS` |
| retro の差し戻しの周（`cycles`） | loom | loom の台帳（`L.cycle`、`loom-cli.mjs:134`） |
| `pass`・`reframed`・`notices`・`tx`・`stop_reason`・`integrity` | 欄ごとに書いたスキルの status（`integrity` は照合したスキル。[未確認の前提](#未確認の前提)の 25） | 各スキルの `*_STATUS` |
| `report` | loom の報告 | `out/loom/status.json` |

登録は `contracts.mjs` の `REGISTRY`（`contracts.mjs` の 437-454 行）に、`dir` をスキル名にした項を足す。種類は `TRIAGE`・`TRIAGE_DECISIONS`・`TRIAGE_STATUS`・`FLOW`・`FLOW_STATUS`・`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`・`SETTLE_QUERY`・`DRAFT_STATUS`。author 固有の契約は置かない。`open.json`・`precedent.json` は独立した種類でなく、`TRIAGE`・`FLOW` の欄に載る。`entryFor`（同 463 行）が書く口を `(持ち主, file)` で引くので、持ち主と契約が 1 対 1 になる。種類は、そのスキルを作る S で、そのスキルといっしょに登録する（`SETTLE_QUERY` は `settle` を作る S6）。

INV-3(a)（`contracts.test.mjs:398-435`）は、`loom` 以外の全てのスキーマに、object を閉じ、欄の名前に `by`・`caller` の語を置かないことを要求する。上の契約は呼ぶ側や生成したスキルを示す欄を持たず、符号の行き先の値も呼び先のスキル名を持たない。

### 照合の連鎖

今の `unchecked`（`prd-spec.js:1073-1080`）は、最後の独立な `doc_check flow` より後に resolver が台帳を書いた印である。resolver は台帳の kind・`supersedes`・hold で、flow.json を変えずに flow の指摘と `stale_refs` を変える。つまり「裁定の台帳の版」と「flow を数えた版」の対応を、agent の呼び出しの前後関係で守っていた。分けた後は、版の対応を契約の digest で結ぶ。

- `SETTLE_RESOLUTIONS` は自分の digest（`resolutions_digest`）を持つ。
- `FLOW_STATUS` は、検査した時点の `flow_digest` と `resolutions_digest` と `decisions_digest` を持つ。`flow` の CLI が書く（書いた役と別のプロセスで、flow を数える）。
- loom の `next`（mode `author` の並び。loom-playbook.md で改めた: P5 で段の driver）は、`FLOW_STATUS.resolutions_digest` が今の `SETTLE_RESOLUTIONS` の digest と違えば、`flow` の再計数の段を返す。司令塔が SKILL.md の手順で `flow` の CLI の静的な再計数（旧 `doc_check flow --rulings`）を流す（`next` は CLI を実行しない）。波は起動しない。再計数が指摘を返すか、反映が要る箇所（閉じた未決を出典に持つ要素など）を数えたときだけ、次の周の `flow` の波に反映を回す（S6b で実装。指摘が 0 でも反映が要れば波に入る）。一致するまで `draft` も次の `settle` の波も呼ばない。
- `settle` が probe の答えを取り込むとき、問いの束に載せた `resolutions_digest` が今の台帳と違えば取り込みを拒む。旧 `--expect-resolutions`・`--expect-decisions` の照合（`agent-contracts.md:123,137-139`）と同じ働きを `settle` の CLI が持つ。
- `draft` は writer が読んだ `resolutions_digest` を `DRAFT_STATUS` に載せ、`draft` の CLI が今の台帳と照らす（旧 `absorbWriter` の `noteIntegrity`, 2606–2608）。

**監査した版が保存される保証。** `tree_digest` の持ち主は `draft` だけで、値の計算（旧 `tree-digest` 4336）も保持も `draft` の CLI が行う。loom は digest を持たない。
- mode `author` の並び（loom-playbook.md で改めた: P5 で `prd`・`spec` の段の driver が持つ）は audit が `complete` を返した後に、`draft` の CLI の `mark-audited` を呼ぶ。CLI は今の木の digest を計算し、`DRAFT_STATUS.audited_digest` に書く。
- `draft` の保存の CLI は、木の digest を計算し直し、`DRAFT_STATUS.tree_digest` と `audited_digest` の両方に一致するときだけ保存する（I6）。
- audit の `units[].hash` は segment 単位（`audit-cli.mjs:153` の `splitAssets`）で、`draft` は比べない。`loom.md:319` と同じく、保存の前に loom が audit の `next` を 1 回流す。変わった segment があれば audit が読み直し、無ければ持ち越して `complete` を返す。
- 旧 `audited-<n>` の snapshot と `diff --expect` は置き換わる。申告漏れ（`undeclared`）は `draft` の CLI が、改稿前後の項目ごとの diff（旧 `diff` 4302）と writer の申告を静的に比べ、周をまたいだ和を `DRAFT_STATUS.undeclared` に書く。追加の監査役の起動はしない（audit が変えた segment を全て読み直す）。

`integrity`（retro の selector の R4 が数える）は、上の照合が食い違った事実の一覧で、今書くのは `draft` の CLI だけ（writer の読んだ `resolutions_digest` が今の台帳と違う）。flow の版の食い違いは loom の `next` が再計数の段を返し、`settle` の取り込みの食い違いは記録せずに拒むので、どちらも `integrity` に残らない。retro は `DRAFT_STATUS` と `SETTLE_STATUS` の `integrity` の長さの和を数え、読む名前は変えない（[S10 で分かったこと](#s10-で分かったことretro)）。

## 差し戻し

loom-playbook.md で改めた: 差し戻しは [差し戻し](loom-playbook.md#差し戻し) が持つ。retro は行き先を決めず、`pending_rework`・`--units`・`cycles#` の経路は作らない。下は S8 までの実装を前提にした記録で、audit の停止の扱いのうち今も使うものは P5 で loom-playbook の規則に当て直す。

`loom.md:311-340` に従い、ここに写さない。author で決めるのは、audit の結果を受ける 1 本の経路と、各終端で loom が返す名前。方針・要求層の指摘は `loom.md:328` のとおり利用者へ返す。author の文書の層を読み替える例外は置かない（依頼者の決定 7）。設計層タグの付け替えもしない。

audit の結果（`Env.tla` の全集合。`audit-core.mjs:1026-1083`）と loom の扱い。

| audit の結果 | loom が返すもの | 次 |
|---|---|---|
| `complete` | 先へ進む | retro → 保存（`draft`）→ `done` |
| `needs_input`（上の層の確定指摘・検証不能） | 先へ進む（`loom.md:319` の受け取りの表と同じ。検証不能だけの版も進める） | retro が確定指摘を集めて probe し、方針・要求は `goal`、層・単位を決められないものは `human` の行き先で `needs_input`。検証不能だけなら、retro に集める指摘が無く、保存して進め、検証不能の一覧を報告に出す（下） |
| `blocked`（失敗の連続・対象 0 件・読みを受け付けた単位が無い） | loom の `blocked`（reason: `audit_blocked`。`stop_reason` は audit の status が持つ） | 利用者へ。保存しない |
| `limit`（周・起動数の上限） | loom の `limit`（reason: `audit_limit`） | 止まった audit の CLI に `config` で上限を足し（`AUDIT_LIMIT_KEYS`）、同じ `stateDir` で `next`。保存しない |
| 上の層以外の `needs_input`（対象の穴・計画の欠陥・試行の上限・計画の質問） | `needs_input`（reason: `audit_input`。`halted_skill` として返る） | 止まった audit の CLI に `answer` を流し、同じ `stateDir` で `next`（`loom-core.mjs:333-343`） |

- 経路は retro 1 本。audit の結果を retro が層に写し、`routes.json` に行き先と原因の記述を書く（retro は判断を probe に委ねる）。loom の `decide` が `routes.json` を `pending_rework` として読み、行き先から呼ぶ先を引く（`loom-core.mjs:327`）。
- 検証不能の指摘は retro が集めない（`retro-core.mjs:71`。確定指摘だけを集める）。検証不能だけが残った版（モデルの `ni_upper`）は `loom.md:319` に従い進める: `draft` が保存し、検証不能の指摘の一覧を loom の報告（`out/loom/status.json`）に載せる。載せる欄が `AUDIT_STATUS` に無ければ S8 で足す（未確認の前提 16）。モデルでは、保存のとき一覧を報告に載せること（`D_UnverifiedReported`。変異 `unverified_silent` が破る）と、done に上の層（方針・要求）の確定指摘が残らないこと（`D_UpperNotDone`。retro が `goal`・`human` へ写して止まる。変異 `ignore_goal_route` が破る）を守る。旧の `ni_upper_save`（上の層の `needs_input` を保存しない変異）は廃止した。

- **検証不能の指摘の答え方。** audit は、回答済みでない検証不能の指摘があるかぎり `needs_input` を返し続ける（`audit-core.mjs:1070-1080` の `!answered.has`）。利用者が答えるなら、止まった audit の CLI に `answer`（`--id --text`）を流し、同じ `stateDir` で loom の `next` に戻る。答えは audit の台帳に残り、audit は答え済みとして `complete` へ進める（`next` を流して `needs_input` が消えるか。持ち越しが成り立つかは確かめていない。未確認の前提 18）。答えなくても進む（上）。
- `loom.md:319` に従う（依頼者の決定 14）。

- 前提確認の probe は、同じ原因の鍵（`cause key`）で 2 回差し戻した後に限り、1 回の retro につき束ねて 1 回起動する（`retro-cli.mjs:106-113`、`retro-core.mjs:297-310`。閾値 `PREMISE_THRESHOLD` = 2）。鍵への加算は指摘（出来事）ごとに +1 で（`retro-core.mjs:358-360`）、鍵は層・単位・原因の指紋・関門で決まる（171-174）。同じ鍵の指摘が 1 回の retro に 2 つあれば、その 1 回で閾値に達し、次の retro で起きうる。単一の鍵に 1 つずつなら、3 回目の retro から起きうる。最初の 2 回の retro では起きないことは保証されない。Env の `PremiseOnlyAfterThreshold`・`PremiseBeforeRework` が守る。
- retro へ渡す単位。retro は行き先を単位の所属で決める（`retro-core.mjs:349-355`、`unitOfPath` 55-60）。mode `author` の並びは `retro init` の `--units`（`retro-cli.mjs:59`）に、文書ごとの単位の配列を渡す: `{id, paths, tests}`。`id` は文書の単位の名前（`<kind>-<topic>`）、`paths` はその文書の本文の path（audit の単位キーと同じ形。`path.relative(L.repo, abs)`）、`tests` は空。audit の指摘の `paths[0]` がこの `paths` のどれかに一致すれば、実装層の指摘は `unit_impl` になり `draft` へ戻る。一致しなければ `human` へ行き（`retro-core.mjs:355`）、差し戻しの辺は起きない。したがって単位の渡し忘れ・path の食い違いは、差し戻しを黙って利用者停止に変える。この一致を mode `author` のテスト（`modes/author.mjs` の fixture）で守る（S9）。設計層（`設計`）は文書の監査では使わない（audit の層の付け方）ので、実装層の指摘が直接 `unit_design`・`arch` へ行くことはない。ただし前提確認で前提が退けられると、実装層の行き先は設計層へ上がり（`escalateLayer`。`retro-core.mjs:177-179,330-331`）、`unit_design`・`arch` へ行く（349-350）。下の表がこの 2 つを `draft` で受けるので挙動は壊れない。

| retro の行き先 | loom の扱い |
|---|---|
| `goal` | 利用者へ止まる（`needs_input`）。方針・要求層の指摘がここへ来る。loom の人間判断（`needs_input`）として返し、利用者の判断を `goal` の入力にする |
| `human` | 利用者へ止まる（`needs_input`）。原因の層を決められないもの、前提が判定できなかったもの、実装層で単位が決まらないもの（上の単位の不一致）がここへ来る。要求層の指摘は `goal` へ行く（`retro-core.mjs:343-344`） |
| `arch`・`unit_design`・`unit_test`・`unit_impl` | loom が `pending_rework` として `draft` を呼び直す（loom の周 +1、再監査。`max_cycles` = 2 で `cycles#`）。原因の層・単位の記述から `draft` が直す文書と箇所を決める |
| `notes` | 報告だけ |

- 方針・要求層の回答の往復は、loom の人間判断（`needs_input`）として返し、利用者の判断を `goal` の入力にする。audit の `answer` の往復は、止まった子の CLI への `answer` と loom の `next` で足りる（上）。

- 方式設計・詳細設計の行き先は文書では `draft` に畳む（スキルが分かれていない）。
- 周は 2 種類を別の持ち主が数える（[周](#settle-の周)）。`settle` の周（再試行の辺は全て 1 周を使う）は `settle` が数え、上限 2 で `needs_input`。retro の差し戻しの周は loom が数え、`max_cycles` = 2 で `cycles#` の人間判断。単位ごとの作り直しは `draft` が数える。
- audit と retro の probe 呼び出しは各スキルの中の波で、loom は意識しない。起動数の勘定には入れる。

## 結合の禁止と不変条件

INV-1〜5 は `loom.md` の「結合の禁止と不変条件」 が正本。ここには写さず、新しいスキルが足す辺と変更だけを列挙する。

- INV-5 の呼び出しの向きの閉集合に足す辺（`loom.md` の「結合の禁止と不変条件」の INV-5 の表への追記）:
  - 足さない（loom-playbook.md で改めた: author は作らず、loom → 4 スキルの辺は段の担当として足す）。`author` は loom の mode で、loom の既存の辺（loom → 各スキル）に含まれる。`loom.md` の「結合の禁止と不変条件」の INV-5 の loom の行に `triage`・`flow`・`settle`・`draft` を足すだけ
  - `settle` → `probe`
  - `triage`・`flow`・`draft` → 無し（他のスキルを呼ばない。`flow` が裁定を読むのも `settle` が `flow` を読むのも、契約の読み出しで、呼び出しではない）
  - 既存の `audit` → `probe`、`audit` → `goal`、`retro` → `probe` は変えない。
- 誰が probe を呼ぶか。`loom.md` は probe を `audit`・`retro` が呼ぶ（`loom.md` の「結合の禁止と不変条件」の INV-5）と書くが、`probe` の節（`loom.md` の「判断：audit の全体の段は…`loom:probe` を呼び」）は呼ぶ側を知らないことを契約の欄で守ると書く。新しく `settle` も呼ぶので、呼ぶ側は「問いの束を書いて `loom:probe` を呼ぶスキルの SKILL.md の手順」とし、probe は呼ぶ側を導かない。loom が probe を呼ぶ案は採らない（loom は INV-5 の辺に probe を持たず、判断の確認の責務も持たないため）。
- INV-3(a): 上の契約に caller を名指す欄を置かない。probe の答えは `PROBE_ANSWER`（`dir: 'probe'`）に書かれ、`settle` は自分が書いた問いの `bundle_id` で引く。
- INV-3(c)・INV-1: 例外は広げない。router は loom だけで（`loom.md` の「入口と playbook（#341）」）、mode `author` は loom の中の並びの表（`modes/author.mjs`。loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す）で、loom が下のスキルの名前を持つ既存の例外の内側にある。名前を持つ表は loom の `scripts/` に収まるので、INV-3 の例外の範囲は変わらない。

- INV-1: 4 スキルは ledger の `api.mjs` だけを import する。旧 `doc_check.mjs` の関数を移すときも、兄弟の `scripts/` を import しない（`draft` と `flow` が同じ解析（`idsIn`・`ANY_ID_IN_TEXT`、`doc_check.mjs:33`）を使うときは、解析を ledger の純粋関数にするか、各自が持つ。ledger に置く場合は S1 で決める）。
- 検査の登録: `tests/helpers/loom-inv-fixtures.mjs` の `LOOM_NAMES`・`SIBLINGS`・`CASES` と `tests/loom-copies.test.mjs:13` の `LOOM_NAMES` に、`triage`・`flow`・`settle`・`draft` を足す（入口はスキルでなく mode なので足さない）。名前が普通の語（`flow`）なので、「誤って拾わないこと」（`loom.md` の INV の節）の fixture に `flow`・`draft` を足し、違反が 0 件であることを確かめる。

## audit への結合

運べるもの（コードで確認）:
- `--lenses` で観点を渡せる。ただし計画の段は飛ばない。`decide` は `planWanted` を見て計画役を起動し（`audit-core.mjs:1049,1010`）、`plan_skipped` が立つのは計画役の試行が上限に達した後だけ（`audit-cli.mjs:238,257-259`）。続いて `unit_verify` の段もある（`audit-core.mjs:1053`）。標準観点 S1（通読）は常に足される（29–31）。
- 単位（segment）の hash と持ち越しで、変わらない単位を読み直さない。
- 根拠の段と主張の種類の閉集合。全文レビュー（`full_reviewer`）。
- 指摘の `layer`（`contracts.mjs:96`。`AUDIT_LAYERS` は `canon.mjs:50`: 方針・要求・方式設計・詳細設計・実装）。route・direction・item・cause・blocking の欄は足さない（決定 7。`loom.md:264` は呼び手都合のスキーマ拡張を退ける）。
- 範囲を絞った再監査は、hash の持ち越しが賄う。変えた segment だけが読み直される（`audit-cli.mjs:153`）。旧 `roles_by_item`・`scopedAuditPlan`・`undeclaredByDoc`・`item_routes` は要らなくなる。

運べないもの（差分）と決め方:

| 差分 | 決め方 |
|---|---|
| 役ごとの排他な観点（1 つの欠陥を 1 つの観点だけが持つ） | `--lenses` で渡す観点（`id`・`name`・`procedure`）に、持たないものを `procedure` の文で書く。audit のスキーマは変えない |
| 観点ごとのモデル（旧 implementer・grounding は opus、crossDoc は sonnet） | audit の `roles.json` の役のモデルで賄う。観点ごとの差は付けない。文書の品質への影響は fixture では測れないので S11 で実測し、足りなければ「利用者に聞くこと」に上げる |
| cross-doc の全文書の同時読み | 全文書の同時読みは `full_reviewer`。cross-doc の見るもの（項目の間・必須の欠け・紐付け）は観点 `D3` の `procedure`。文書をまたぐ食い違いは、気づいた側の単位の前提（`premises`）として書き、probe の `subject`・`premise` の意図が照合する。引用は担当の単位からだけ（[S8 で分かったこと](#s8-で分かったことaudit)） |

**文書監査での layer の付け方。** `UPPER` は方針・要求（`audit-run.js:68`）。文書では次のように付けさせる（`doc-lenses.json` の束の規則 `rules.text` に書き、使える層は `rules.layers` が持つ）。
- 方針: 依頼の読み違い（goal の項目を満たさない）。
- 要求: 前提・決定・flow の誤り（旧 `origin` が `text` 以外のもの）。
- 実装: 本文の書き方の誤り（旧 `origin: text`）。
- 方式設計・詳細設計: 使わない。

**audit の停止。** [差し戻し](#差し戻し)が決める。loom の扱いは[差し戻し](#差し戻し)の表のとおり（`complete` は先へ。上の層以外の `needs_input`・`blocked`・`limit` は止めて返す。上の層・検証不能の `needs_input` は retro へ進める。検証不能だけの版は `loom.md:319` に従い保存して進め、一覧を報告に出す）。audit の probe 呼び出しは audit の中の波で、loom の `next` は意識しない。起動数の勘定には入れる。

`draft` の検査は audit が呼ばない。結果は `DRAFT_STATUS.checks` の契約で渡し、audit は `draft` の scripts を import も呼びもしない（INV-1、`loom.md` の「結合の禁止と不変条件」）。束の規則 `rules.text` に「機械で判定するもの（語尾・曖昧語・ID の参照・trace・判定表と流れの網羅）は指摘しない」と書く（全ての読み手に届く）。

## probe への結合

resolver-verifier の検証の対象は 4 種類（`agents/resolver-verifier.md:16-53`）。resolutions の裁定、decisions（intake の既定・先例・不変条件）、flow の要素の出典、自由記述の回答の対応づけ。これを `settle` が 1 つの問いの束にまとめて probe にかける。flow の要素と decisions の検証も `settle` の束に入れる理由は、確認の合否（旧 `verifications.json`）の持ち主を 1 つにするため。生成した `triage`・`flow` が自分の出力を判定しない。これに、`targets` を共有する決定の組（`pair`）を足す。別々の文から起こした決定どうしの矛盾は、1 件ずつ見ても見つからないため。

自由記述の回答は、候補の `label` と一致しない回答を指す。`answer` は裁定に写さず、次の周で resolver が当てはめ、書き直した裁定を束に入れる（「保留」のような文が、検証なしに決まった値にならない）。回答と決定の矛盾は、答えた後に組を増やすと最後の周で直せなくなるので、問う前に、候補と関係する決定を写しに並べて見る。

verdict の閉集合は、旧 verifier の fail の 5 種（`insufficient_grounds`・`value_as_method`・`not_reproduced`・`decidable`・`mapping`。`agents/resolver-verifier.md:16-53`）と合格を覆う。probe は問いごとの verdict の閉集合を問いが持つ（`probe-core.mjs:226` の `it.verdicts.includes(rep.verdict)`）ので、`settle` が次の集合を問いに載せる。

| verdict | 意味 | 旧 |
|---|---|---|
| `pass` | 合格 | pass |
| `insufficient_grounds` | 出典が無い・実在しない・値が出典に無い | `insufficient_grounds` |
| `value_as_method` | 価値の判断を方法論で決めた | `value_as_method` |
| `decidable` | 決まるのに問いか保持規則にした（出典を `source` に 1 つ） | `decidable` |
| `mapping` | 回答の当てはめが問いの範囲を超える | `mapping` |
| `conflict` | 同じ条件で両立しない（決定の組、候補か書き直した裁定と関係する決定） | `conflicts` の契約と resolver の裁定 |

`not_reproduced`（`measured` の evidence の file・line に同じ文字列があるか）は、命令の実行を要さず、ファイルの行を開いて文字列を照らすだけの静的な検査である。probe の `not_reproduced`（`contracts.mjs:339・349` の verify 側の verdict。コマンドを実行して再現するもの）とは別物で、同じ名前を使うと混ざる。行き先は `settle` の CLI の静的な検査（`measured` の evidence を取り込みの前に開いて照らす）にし、probe の verdict には入れない。この検査は旧名のまま `not_reproduced` と呼ばず、`evidence_not_found` に改める。

必要な変更:
- `REGISTRY`（`contracts.mjs:437-454`）に `SETTLE_QUERY`（`dir: 'settle'`、`file: /^probe-query-[a-z0-9_-]+\.json$/`、`PROBE_QUERY_SCHEMA`）を足す。今は `PROBE_QUERY` が `dir: 'audit'`（`contracts.mjs` の `kind: 'PROBE_QUERY'` の項）、`RETRO_QUERY` が `dir: 'retro'` で、持ち主が違う。登録は `settle` を作る S6 の PR で行う。
- （S5 で変更済み）`loadQuery` は変更前、`PROBE_QUERY` と `RETRO_QUERY` を名前で順に試していた。`settle` を足すと兄弟の名前を足す形になる。ledger が「問いの契約の種類の一覧」（`PROBE_QUERY_SCHEMA` を持つ項の一覧。S1 で `probeQueryKinds()` として export 済み）を export し、`loadQuery` がそれを引く形に変える（INV-3(c) を保つ）。
- 問いの束の facts は読めるファイルを指す（`PROBE_QUERY_SCHEMA` の `units` の `path`・`file`・`start`・`end`）。裁定と flow の要素は台帳の JSON なので、`settle` の CLI が検証用の写し（裁定ごとの本文・evidence・`answered_by` の回答の行）を `<stateDir>/settle/` に書き、`units` で指す。問いの `readable_files` は `{file, start, end}` を `existsSync` で読む（`probe-cli.mjs:93-96`）。audit も自分の `stateDir` の写し（`H.writeSnap`）を指す。`settle` も自分の `<stateDir>/settle/` に書いた写しを指し、他スキルの `stateDir` は指さない（`loom.md` の「台帳の置き場と契約ファイル」）。

probe の答えを適用するのは `settle` の CLI の機械的な規則にする。`verdict` が `pass` なら検証済み、それ以外は不合格として連続失敗の回数に 1 を足す。`undecided` と、答えのファイルが無い停止（needs_input・limit。`probe-cli.mjs:149-157`）も不合格として数え、合格にしない。理由（`undecided`・`no_answer`）は `SETTLE_STATUS` に残す。不合格の項目は次の周の `settle` の波で一括して再裁定される（その場の即時の差し戻しはしない。[settle の周](#settle-の周)）。判断を要する適用は無いので、生成した resolver が自分の検証を裁くことも、`settle` の役が probe の答えを解釈することも無い。sha の照合は[契約ファイルと照合の連鎖](#契約ファイルと照合の連鎖)のとおり。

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
- selector（旧 `goal_selector.py`）の入力の名前は変えない: `status`（R2）、`integrity_count`（R4）、`undeclared_count`（R5）。規則はこの 3 つにした（R1・R3・R6 を外した理由は [S10 で分かったこと](#s10-で分かったことretro)）。retro の `telemetry.mjs` が loom・draft・settle の status から欄を写し、件数も retro が数える（旧 `AUTHOR_STATUS` は作らない）。欄の名前を変えると選別が静かに外れるので、`tests/retro-telemetry-fields.test.mjs` が、`SOURCES` の path を登録簿の schema で配列をまたいで辿れることと、`how` が `length` なら辿った先が配列であることを照らす。
- `usage.py:185` は `W/findings/r*-*.json` を glob している。retro が他のスキルの W を直接 glob する形（INV-2・INV-4 に反する）はやめ、audit の `AUDIT_STATUS`（`status-<phase>.json`）の `findings.confirmed`・`findings.verdict_counts` を `listContracts` で読み、phase ごとに `findings.confirmed` の件数・layer ごとの件数・`findings.verdict_counts`・`saturation` を出す。数えられない列（blocking・当たった項目）は `usage` から外す（[変わる振る舞い](#変わる振る舞い)の 16）。
- `usage` が読む transcript（`agent-*.jsonl`）は ledger の外のデータで、引数で渡された path を読む。ledger を通さない読み出しは、transcript のような `stateDir` の外のファイルだけに限る（INV-2 は `stateDir` の中が対象）。
- 行き先の表（loom-playbook.md で改めた: retro の行き先は P8 で消し、差し戻しは loom が指摘の層から決める）: retro に層の表は無く、行き先は層と単位の所属で決まる（`retro-core.mjs:335-356`）。retro は変えない。author が渡す単位の形は[差し戻し](#差し戻し)の「retro へ渡す単位」のとおりで、`unit_*`・`arch` → `draft`、`goal`・`human` → 利用者は、loom の `decide` が `routes.json` から引く。

## 成果物の置き場

`loom.md` の「台帳の置き場と契約ファイル」 と INV-2（`loom.md` の「結合の禁止と不変条件」）に従い、自分の `<stateDir>/<skill>/` と `out/<skill>/` にだけ書く。他スキルが読む本文は repo の最終の path に書き、契約に path と指紋を載せる（[黒板と run](loom-playbook.md#黒板と-run)、P5）。

| 成果物 | 置き場 | 読む側 |
|---|---|---|
| loom の台帳（retro の差し戻しの周・止まった段・各スキルの `stateDir` の位置） | loom 自身の `<stateDir>/` の台帳（`loom-cli.mjs` の `init` が作る）。author は台帳を持たない | loom |
| 要求文書・仕様書の本文（作業中） | repo の `docs/<kind>/<topic>.md`（`draft` の writer が書く） | audit（`--target`）、`settle` の問いの束（`--context` でなく probe の `readable_files`） |
| 目標の入力（request・goal.md の草案） | `stateDir` の外（司令塔が依頼文から書き、loom の `init` に `--request`・`--goal` で渡す。goal は stateDir 内の入力を拒む: `goal-cli.mjs:123-127`） | `loom:goal` |
| probe に渡す裁定・決定の写し | 問いを書いた `settle` 自身の `<stateDir>/settle/`（audit が自分の snap を指すのと同じ型） | probe（`probe-cli.mjs:93-96`） |
| 契約ファイル | `out/<skill>/`（ledger の API 越し） | 他のスキル（`readContract`） |
| 保存した文書・INDEX・`tests/formal/` | `docs/`・`tests/formal/`（`draft` の保存の CLI だけが書く） | 利用者 |

## 原則の単位

置き場は `loom.md` の「スキル audit」の判断（計画役に原則の索引を観点の種として渡す。原則は plugin `loom` の中に 1 原則 1 ファイルで置き、索引は scripts が組む）に合わせる。原則はスキルにしない。判断を持たないスキルが増えるため。`plugins/loom/references/doc-principles/<名前>.md` に 1 ファイル 1 原則で置き、front matter に `use_when`（1 行）と `readers`（読む役）を持たせ、索引は loom の `scripts/` が front matter から組み、loom の `SKILL.md` に載せる（依頼者の決定 11。`SKILL.md` が長くなる費用は受け入れる）。同じ節の、audit の計画役に渡す設計の原則の集合（pstack の 11）は、対象の repo によらない設計と構造の原則で、これとは別の集合なので、置き場の親（`references/`）だけを共有し、ディレクトリを分ける。

`disable-model-invocation` は `fm-*` の内部スキルが使っている（`plugins/loom/README.md` の内部スキル fm-* の表）ので、repo の仕組みとして使える。ただしこれはスキルの frontmatter の値で、ファイルの原則には使わない。原則は SKILL.md を持たない単なるファイルなので、自動で起動する経路が無く、名前で読まれたときだけ読まれる。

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
| `permissions.md`（62） | loom の `playbooks/author.md` に取り込む（S9。論点 27 が未決なので S2 では置かない。loom-playbook.md で改めた: author を作らないので、行き先は P5 で決め直す） | mode `author`（原則でない。S0 の利用者の設定） |
| `telemetry.md`（80） | retro の `references/`（S10。公開済みの retro には S2 では置かない） | retro |
| `workflow-io.md`（260） | 各スキルの `references/` に分割（S3〜S9。行き先のスキルが未作成なので S2 では置かない） | 各スキルの設計 |
| `quality-checklist.md`（51） | 消す（依頼者の決定 13。行き先の表は S2、削除は S12） | 読む側が旧 `SKILL.md` の「`references/` の表」の 1 行だけ |

S2 で複製するのは原則の 10 ファイルだけ（`tests/loom-doc-principles.test.mjs` が、旧 14 ファイルが全て複製か担当の S に振られていること、複製の本文が旧と同じ（名前の置き換えと下の 2 か所の追加を除く）ことを検査する）。残る 4 つは行き先が未作成のスキル・playbook・公開済みの retro なので、担当の S だけを固定して置かない。front matter（`use_when`・`readers`）の検査は `plugins/loom/skills/loom/scripts/doc-principles.mjs`（索引を組む側が同じ読み取りを使う）。

**複製に残る旧 prd-spec 固有の参照の書き換えは、参照先を作る S が持つ。** 複製の本文は旧と同じに保つので、次の参照が 10 ファイルに残る。S2 のテストは `doc-principles/<名前>.md` の参照だけを見るので、これらは拾わない。

| 残る参照 | 置かれたファイル | 書き換える S |
|---|---|---|
| `scripts/doc_check.mjs` の呼び出し（`plan`・`index`・`put`・`questions`・`answers`・`report` と `ST-*` の名前） | `citation`・`req-writing`・`trace-ids`・`doc-split`・`doc-kinds`・`doc-structure`・`domain-check`・`io-example` | その検査を移す S（plan は S3、questions・answers は S6、`ST-*` の検査は S7 で draft の `scripts/doc-checks.mjs` に写した。put・index・report は S9、S9 で通しを確かめる。原則の本文が旧 `doc_check.mjs` を指す参照（`req-writing.md`・`citation.md`・`trace-ids.md`・`doc-kinds.md`）は、旧が S12 まで残り参照が今も正しいので、旧を消す S12 で張り替える（原則の本文から内部スキルの scripts のパスを指さない）） |
| `schemas/role-map.md`（`req-writing.md`。移行で消すと決めたもの）・`schemas/agent-contracts.md` | `req-writing`・`doc-structure`・`domain-check`・`question-policy`・`trace-ids` | 起草を持つ S7 と、役の契約を持つ S3〜S8。置き換え先が決まらないものは S12 で消す前に洗い出す |
| `prd-spec.js` の返り値（`open_tbd`） | `trace-ids` | S9（`author` の返り値と INDEX の「未解決」。loom-playbook.md で改めた: P5 で `prd`・`spec` の段の報告と INDEX に当て直す） |
| `workflow-io` §3 | `io-example` | S3〜S9（行き先のスキルの `references/`） |
| `[SKILL_DIR]`・`SKILL.md` | `fixed-premises`・`io-example`・`trace-ids` | S3・S9 |

S12 で旧 prd-spec を消す前に、`doc-principles/` に `schemas/`・`scripts/doc_check.mjs`・`[SKILL_DIR]`・`prd-spec.js`・`workflow-io`・`role-map.md` が 1 つも残らないことを検査で確かめる（S12 の完了の確認に足す）。

**`doc-kinds` は 1 原則のまま 1 ファイルに置く（前提 9 の確認）。** 節ごとの読み手は分かれる（§4・§5・§7 は draft と audit の implementer、§11.1 は triage・flow・draft と grounding、§11.4 は triage・settle・draft と implementer、§11.7 は cross-doc、§10 は citation と組）。それでも割らない。理由は 3 つ。(1) 役は元から節だけを読む（350 行を超えるファイルを全体で Read しない規約。`agent-contracts.md` の「`references/` は指された節だけを読む」）ので、595 行を全部読むことは起きない。(2) 節の番号が外から引かれている: 旧の役の指示・契約・`doc_check` のメッセージが §4・§5・§7・§11.1〜§11.7 を 50 行余り（節を指すもの 47 行）で引き、割ると番号が変わって全て書き換える。(3) §11 は「要求文書と仕様書の線」の正本で、読み手が重ならない節の塊は §1・§2・§3・§6・§8・§9 と §11.3・§11.5・§11.6・§11.8（どの役の指示・契約からも直接は引かれない背景）だけで、割る単位にならない。代わりに `doc-kinds.md` の先頭に「節ごとの読む役」の表を足した（`doc-kinds.md` への追加はこの表だけ。節を引く側が何の判定にどの節を読むかが分かる）。`document-structure.md`（450 行）も 350 行を超えるが、同じ規約で節単位に読まれるので割らない。割る判断が変わるのは、節単位の読みが守られない実測が出たときだけ。

`check_unlinked_prose.py`（94 行）は、読む側が `quality-checklist.md` の項目 12 だけ（本文の項目 12 の判定方法と、その表の下の補助の段落）。両方を消す（S12）。#12 の較正の知見（候補の 89% が偽陽性で、過剰なのは反復される定型句だけ）は、S2 で `req-writing.md` の §7 に項目「冗長な記述の見分け」として 1 段落で移した（旧 §7 に「冗長な記述」という見出しは無いので、項目として足した。消す script は名指ししない）。

**`quality-checklist.md` の項目の数。** 設計の初版は「12 項目」と書いたが、本表は #1〜#14 で、#12 の後ろに空行があって表が切れて見えるだけである。そのほかに仕様書側の S1〜S6 がある。行き先の表は全 20 項目で作る（12 だけで作ると、S12 で消したとき #13・#14・S1〜S6 の行き先が無くなる）。

### quality-checklist の項目の行き先

行き先の種別は 3 つ。**静的な検査**は `draft` の `scripts/` の `doc`（旧 `doc_check doc` の `ST-*`）、**audit の観点**は implementer・grounding・cross-doc の `procedure`（S8）、**原則の本文**は `doc-principles/`。「旧の機械検査」は、旧が「機械」と書いていた項目に `doc_check.mjs` の実在する検査があるかを `grep` で確かめた結果。

| # | 項目 | 行き先 | 旧の機械検査 |
|---|---|---|---|
| 1 | 全要求文が 4 語尾のいずれかで終わる | 静的な検査 `ST-MODAL-`、原則 `req-writing.md` §1 | 有（`ST-MODAL-`） |
| 2 | 禁止曖昧語が 0 件 | 静的な検査 `ST-AMBIGUOUS-`、原則 `req-writing.md` §2 | 有（`ST-AMBIGUOUS-`） |
| 3 | 条件付き要求文が EARS 5 パターンに一致する | 原則 `req-writing.md` §2.5、audit の implementer（「複数の解釈が成り立つ」） | 無（旧も目視） |
| 4 | 数量に単位・境界・上下限・超過時挙動の 4 点 | 原則 `req-writing.md` §2.6、audit の implementer | 無（旧も目視） |
| 5 | 全項目に ID があり、仕様項目→要求 ID の紐付けが 100% | 静的な検査 `ST-ORPHAN-REQ-`・`ST-ORPHAN-SPEC-`・`ST-DANGLING-`、原則 `trace-ids.md` §1–3、audit の cross-doc（紐付けの意味） | 有 |
| 6 | 要求文書に仕様書へ回すもの・内部の実現の選択が無い | 原則 `doc-kinds.md` §11・§5、audit の implementer（要求文書の問い、§11.4 の順） | 無（旧も目視） |
| 7 | スコープ外の節が非空 | 原則 `doc-structure.md` §1、audit の cross-doc（必須の欠け） | **無**（旧は「機械（見出し照合）」と書くが検査が無い。S7 で audit の観点に決めた（[S7 で分かったこと](#s7-で分かったことdraft)）） |
| 8 | 全要求に trace の根拠があり、引用が実在し、認められた根拠原本以外の出所が無い | 静的な検査 `ST-NO-EVIDENCE-`・`ST-REQ-NO-ORIGIN-`、audit の grounding、原則 `question-policy.md`・`fixed-premises.md`・`doc-kinds.md` §11.1 | 有 |
| 9 | 必須の内容項目・常設章が揃い、対象外は明記されている | 原則 `doc-structure.md` §1・§2・§3・§7、audit の cross-doc（必須の欠け） | **無**（旧は「見出し照合」と書くだけで、`doc_check` に検査が無い。S7 で audit の観点に決めた） |
| 10 | 本文が規範だけで、決まっていない論点は保持規則の形 | 静的な検査 `ST-NON-NORMATIVE-`、原則 `doc-structure.md` §4 | 有 |
| 11 | 改修案件で、保持すべき既存挙動が明示されている | 原則 `req-writing.md` §7、audit の cross-doc（`D3` の必須の欠け。S8 で足した） | 無（旧も目視） |
| 12 | 期待挙動を規定しない冗長記述が無い | 原則 `req-writing.md` §7「冗長な記述の見分け」（較正の知見）、audit の implementer（`relax`）。script は消す（S12） | 補助の script のみ。失格にしない |
| 13 | 文脈ゼロの読者が各要求文を一意に解釈できる | 原則 `req-writing.md`、audit の implementer（「複数の解釈が成り立つ」「用語が定義されていない」） | 無（旧も目視） |
| 14 | 内容が文書の定義した価値と整合する | 原則 `doc-kinds.md` §4、audit の implementer（項目自身の目的に対する過不足） | 無（旧も目視） |
| S1 | 各仕様項目に検証方法が明記されている | 原則 `req-writing.md` §8、audit の cross-doc（紐付けの意味。検証方法が分かる形か） | **無**（旧は「機械（表と突合）」と書くが検査が無い。S7 で audit の観点に決めた） |
| S2 | 定義した全入力に invalid 時の応答 | 原則 `req-writing.md` §8、audit の implementer（分岐が足りない） | 無（旧も目視） |
| S3 | 状態×イベントの未定義の組が 0 または明記 | 静的な検査 `ST-STATE-`、原則 `doc-structure.md` §6 | 有 |
| S4 | 外部境界ごとにインタフェース記述 | 原則 `req-writing.md` §8、audit の implementer（前提の形が無い） | 無（旧も目視） |
| S5 | 仕様書にコード・擬似コード・特定実装の指定が無い | 原則 `doc-kinds.md` §5（上限）、audit の implementer（書きすぎは `relax`） | 無（旧も目視） |
| S6 | 残った未確定事項が返り値側にだけあり、解消条件を持つ | 静的な検査 `ST-TBD-NORESOLVE-`、原則 `trace-ids.md` §4 | 有 |

表が示す穴は 4 つで、どれも旧から続くもの: #7・S1 は旧が「機械」と書いた検査が実在しない、#9 は旧が「見出し照合」と書くだけで `doc_check` に検査が無い（いずれも audit の観点と原則の本文で見ていた）、#11 は audit の観点に行が無かった。S2 は新しい検査を足さず、行き先の事実だけを残す。#7・#9・S1 は S7 で audit の観点に決めた（[S7 で分かったこと](#s7-で分かったことdraft)）。#11 は S8 で `D3` の必須の欠けに入れた（[S8 で分かったこと](#s8-で分かったことaudit)）。

「採点の規律」の節（四値 pass・fail・not-applicable・not-checked と、引用の無い fail を受け取らない、採点の材料に W の記録を含める）は項目でなく採点者への指示である。行き先は、新しい設計では audit の指摘の形（根拠の段と主張の種類。`out/audit` の契約）と `not_checked` の別配列（旧 `agent-contracts.md` の `ST-NOTCHECKED-`）が同じ役を持つので、複製しない。

呼ばれ方。役の起動プロンプトが原則名を挙げ、役はその原則だけを読む。報告に、適用した原則名と、それで変わった判断を対で書かせる（#268 の 1。「読まずに適用したことにする」の防止）。本文は写さない。loom の `SKILL.md` の索引は、scripts が組んだ表（原則名・1 行の用途・読む役）を載せる。索引の本文を手で保たず、`doc-principles/` の front matter から導くので、原則の追加で索引が古くならない。

## 静的な処理の置き場

`doc_check.mjs` の 25 モードと単体の検査は判断を要さない。言語は決定的な処理の第 1 候補が Rust だが（`docs/design/skill-design-patterns.md:98-110`）、Node（`.mjs`）にする。理由は、読む・書く対象が ledger の API（Node）であること、Workflow source と 1 つの写しを共有する関数があること（`<ledger-checks>` の区間。`loom.md` の「Workflow source の写し」）。この理由を S1 の PR に記録する。解析の重い部分は既に Rust（`prd-graph`）に出ている。

| モード（関数, 行） | 置き場 |
|---|---|
| `put`・`del`・`backup`・`restore`・`stash`・`unstash`・`reset`・`sha`・`get`・`view`・`describe`（`wsPut` 3047、`wsDel` 3103、`wsBackup` 2281、`wsStash` 2304、`wsRestore` 2328、`wsReset` 2372、`wsSha` 2893、`wsView` 2911、`wsGet` 2933） | ledger の workspace API（`openWorkspace`）。持ち主は `import.meta.url` から導く |
| `plan`（3987）、`place`（2515）の取り込み | `triage` の `scripts/`。`place` の本文の配置は `draft` の `init` |
| `flow`（3837） | `flow` の `scripts/` |
| `conflicts`（3950） | `settle` の `scripts/`（`conflictGroups`） |
| `questions`（3165）、`answers`（3141） | `settle` の `scripts/`（質問の静的な導出と回答の行の計数。`answer` の取り込み） |
| `doc`（4036）、`snapshot`（4279）、`diff`（4302）、`runChecks`（1442）、`lintResult`（3723） | `draft` の `scripts/` |
| `index`（4406）、`report`（3216） | `draft` の `scripts/`（保存と INDEX を `draft` が持つ。`report` の md の描画の持ち主は未確認の前提の 24） |
| `contract`（4185。役の契約の節を渡す） | 各スキルの `references/` の節構成に置き換える。`CONTRACT_SECTIONS`（`doc_check.mjs` の 4132–4147 行付近）が持つ「役ごとに読む節」は各役の prompt の節の参照になる |
| `formal-model`（`wsFormalModel` 4485–4716） | `draft` の `scripts/formal-model.mjs`（下） |

`formal-model` は fm-run に移さない。fm-run は PRD・仕様書の作成やレビューを対象外とし（`fm-run/SKILL.md` の description の対象外）、対象を変えない。`wsFormalModel` は、保存する仕様書から TLA+ のモデルと有界のモデル検査の入力を書き出す静的な生成器（判断を持たない）で、保存の段（`tests/formal/<topic>/` への写し。`SKILL.md` の保存の手順）と同じ時点で動き、保存は `draft` が持つので、`draft` の `scripts/` に置く（loom は成果物を書かない。`loom.md:144`）。#260 の「`formal-model` の警告」は、この置き場で行う。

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
| `SKILL.md` | loom の `playbooks/author.md`（流れ・中継・S0。判断の手順は各スキルへ。原則の索引は loom の `SKILL.md`） | mode `author`（loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す） のテスト（`modes/author.mjs` の遷移の fixture。新） |
| `agents/intake.md`（78） | `triage/agents/` | `triage.test.mjs`（新） |
| `agents/flow-framer.md`（121） | `flow/agents/` | `flow.test.mjs`（新） |
| `agents/resolver.md`（160） | `settle/agents/` | `settle.test.mjs`（新） |
| `agents/resolver-verifier.md`（59） | `settle/references/` の問いの手引きに写す（probe の問いの `guide` 文の元）。役としては消す | `settle.test.mjs` の問いの束の fixture |
| `agents/writer.md`（128） | `draft/agents/` | `draft.test.mjs`（新） |
| `agents/implementer.md`（71）・`grounding.md`（62）・`cross-doc.md`（54） | audit の固定の観点 `audit/references/doc-lenses.json` の `procedure`。排他は各観点の「見ないもの」だけが持ち、別の表は作らない（`audit/references/design.md` の「文書の観点」） | `audit` の固定の観点の fixture（S8） |
| `agents/flow-check.md`（28） | 消す（役をやめる） | — |
| `schemas/role-map.md`（46） | 消す。責務の宣言は各スキルの `SKILL.md`、書き手は `REGISTRY` | `loom-inv.test.mjs`（INV-2・INV-4） |
| `schemas/agent-contracts.md`（882） | 各スキルの `references/`（役の節）、`contracts.mjs`（形）、`doc-principles/`（観点の守備範囲は audit の `references/`） | `contracts.test.mjs` |
| `scripts/doc_check.mjs`（4874） | [静的な処理の置き場](#静的な処理の置き場) | 下のテストの移し先 |
| `scripts/prd-graph`（23） | `draft`・`flow` の `scripts/` | `tests/` の prd-graph の呼び出しの検査 |
| `scripts/precedent.py`（107） | `triage/scripts/precedent.mjs` | `test_usage_and_precedent.py` の precedent 部を移す |
| `scripts/goal_selector.py`・`skill_telemetry.py`・`usage.py` | retro の `scripts/` | `test_goal_selector.py`・`test_skill_telemetry.py`・`test_usage_and_precedent.py` の usage 部を移す |
| `scripts/check_unlinked_prose.py` | 消す（依頼者の決定 13） | `tests/prose.py` と共に消す |
| `references/*`（14） | [原則の単位](#原則の単位) | `tests/prd-spec-request-words.test.mjs`（`doc-split` を読む） |
| `evals/evals.json` | loom の `evals/`（mode `author`（loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す） の項。`evals.json` へ移し、期待を今の流れに合わせた） | loom の evals |
| （`evals/trigger-evals.json`） | #341 で router の `loom/evals/trigger-evals.json` へ移り、prd-spec には無い。router の trigger-evals に mode `author`（loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す） の trigger を足す。内部スキルの 4 つは trigger を持たない | trigger-evals の実行 |
| `agents/openai.yaml`（`allow_implicit_invocation: false`） | 消す。新しい 4 スキルにも同じ `agents/openai.yaml` を置く（無いと `tests/loom-router.test.mjs` が `openai-missing` で落とす） | `tests/loom-router.test.mjs` |
| `tests/prd_script.py`（`PRD_PATH` が `workflows/prd-spec.js`） | 各 Workflow source の node の harness（audit の `test-harness.mjs` と同じ型）に置き換える | 各スキルの `*-run` の純粋関数のテスト |
| `tests/test_prd_pure.py`・`test_prd_stages.py`・`test_run_each.py`・`test_launch_reasons.py`・`test_prompt_budget.py`・`test_workflow_meta.py`・`stages_client.py` | 各 Workflow source の node のテストに分ける（段の遷移の列は mode `author`（loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す） の並びのテストへ） | 同上 |
| `tests/test_doc_check.py`・`test_doc_check_workspace.py`・`test_lint.py`・`test_formal_checks.py`・`test_ledger.py`・`test_ledger_read.py`・`test_ownership.py`・`test_structural_findings.py`・`test_normative_feedback.py`・`test_single_responsibility.py`・`test_permissions.py`・`doc_check_client.py`・`doc_check_worker.mjs`・`node_worker.py`・`fixtures/` | 対応するモードの移し先のテストへ分ける（workspace は ledger、plan は triage、flow は flow、doc・lint は draft、formal は入口）。`test_ownership.py`・`test_single_responsibility.py` は所有の強制が ledger の API に移るので、`workspace.test.mjs`（新、ledger）の所有の検査に置き換える | 各スキルの node テスト |
| `tests/test_request_words.py` | 根のテスト `tests/prd-spec-request-words.test.mjs` に統合 | 同左 |

各テストの分け先は名前から引いた。`test_doc_check.py` が 1 ファイルで plan・flow・doc を混ぜている可能性は、各 S の始めにテスト関数を分類して確かめる（未確認の前提の 10）。外のテスト `tests/test_prd_spec_codex_runner.py` は `:14`（`test_prd_stages` の import）と `:66`（`loom:prd-spec-run` の名前）も更新する（[外の参照の更新](#外の参照の更新)）。

## Workflow source

「Workflow の 1 回の起動は 1 つのスキルの波」に従い `prd-spec.js` を割る。範囲は関数単位で、新しい制御（[settle の周](#settle-の周)）に合わせて切る。1105–2358 の共有部は、項目ごとの逐次の再試行（`ruleAndVerify` 1513–1615、`fixFailed` 1634、`convertFailed`、`reholdFailed` 2110–2129、`verifyLeft` 2022、`settle` 1975）を持つので、移さない関数を明示する。

| 新しい source | 取る関数（行） | 取らない関数 |
|---|---|---|
| `triage-run.js` | `stage1` 2359 の intake 部、`header`、plan の差し戻しの数え（`rework`） | `resetEntry` 2312（`triage` の CLI の `init` に。`fixed_sha` は S3。`entry_digest`・初期の `open_tbd`・`new_tbd` は S7 の draft に送った） |
| `flow-run.js` | `stage2` 2404、`frameFlow` 1866、`stage3b` の組み直し部 2524–、`settleRound` 2057 の flowFramer 呼び出し部（裁定・回答の反映） | `reflection`・`reflects`（反映が要るかは flow の `begin` が `reflectionOf` で契約から数える。`SETTLE_STATUS.reflect` は空のまま。S6b） |
| `settle-run.js` | `resolverPrompt`、`absorbResolver` 1310、`ruleUnruled`（未裁定の一括裁定） | `ruleAndVerify`・`fixFailed`・`convertFailed`・`reholdFailed`・`verifyLeft`・`adopt`・`settle`・`independentFlow`・`askVerifier`・`absorbVerifier`（検証と再試行は probe と項目の状態遷移、再計数は flow の CLI に置き換わる） |
| `draft-run.js` | `writerPrompt` 2586、`stage4` 2630、`stage7` 2853 の writer 部、`absorbWriter` | `backupDocs`（CLI）、`scopedAuditPlan`・`undeclaredByDoc`（捨てる） |
| audit | `stage5`・`stage8` の監査役は audit の既存の `audit-run.js` に置き換わり、移す関数は無い | 全て |
| mode `author`（loom-playbook.md で改めた: author は作らず、P5 の段と playbook に当て直す）・`settle`・`draft`（Workflow なし） | `stage9`（`draft` の保存）、`needsAnswers` の質問導出 2218（静的）、`answersUnchecked`（回答の行の計数）、`finalHold` 3016（無くす。上限で `needs_input`）、`enterFromDisk` 3131、`restoreEntry` 3101、loop 3165–3207 の規則（`modes/author.mjs` の表にする） | `STAGE_KIND`・`BOUNDARIES` |

純粋関数の `// PURE_END`（739）までは、使うものを各 source に置くか、`<ledger-checks>` の区間の写し（`loom.md` の「Workflow source の写し」）にする。`prd_script.py`（`plugins/loom/skills/prd-spec/tests/prd_script.py`）は各 source の node の harness（audit の `test-harness.mjs` と同じ型）に置き換える。切り方は S3〜S7 の各 PR で関数ごとに数え直して確定し、切れない関数が出たら該当 S で止めて報告する（未確認の前提 1）。

## 関連する Issue

### #260（仕様書の形式検証容易性）

`gh issue view 260` の内容は、非決定要素の境界の分離・状態空間の有界性・不変条件の明記を、仕様書の検査項目と監査の観点へ足す案で、`doc_check.mjs formal-model` に欠落の警告を足す案も含む。対象のパス（`plugins/workflow/skills/prd-spec/`）は古く、今は `plugins/loom/skills/prd-spec/`。

分割での扱い:

- 書き方は `doc-principles/doc-structure.md` の §2.5（境界と上限）と §6（不変条件）、監査は `doc-lenses.json` の `D1`（境界と上限）と `D3`（不変条件）が持つ。loom は `prd`・`spec` の手 4 と、文書を対象にした `review` で、この束を audit に渡す。
- `draft` の `scripts/formal-model.mjs` は、図と印だけから決まる「モデルが確かめていないこと」を警告として返す。保存は止めない。欠けの指摘と差し戻しは監査が持つ。

### #268（pstack の改善提案）

| Issue の項 | 分割での扱い |
|---|---|
| 1 二段階読み込み | [原則の単位](#原則の単位)がこれに当たる（1 ファイル 1 原則、索引は scripts が組む、適用した原則名と変わった判断を対で報告） |
| 2 worker への共通ルール伝播 | 起動プロンプトの引継ぎは `docs/guidelines/agent-work.md` の「子 agent へ明示して引き継ぐ」が持つ。各 Workflow の役の prompt がそれに従うだけで、新しい仕組みは足さない |
| 3 ブラインド評価と 2 回目の構造化 | 分割の範囲外 |
| 4 根拠の 5 段階 | audit の根拠の段（`audit/references/design.md:93`）が既に持つ。3 観点が audit に載ると同じ尺度を使う |
| 5 判断ログ・要約 | ledger の判断ログ（`ledger/references/api.md` の「判断ログ」）が、`settle` の裁定と質問の記録を受ける |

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
| `docs/guidelines/repository-operations.md`（2。83–84 行） | `prd-spec` の「## 実行環境」を loom の同じ節（mode `author`）に（loom-playbook.md で改めた: author は作らない。P10 で直す先を決め直す） |
| `README.md`（1。17 行） | 収録スキルの記述 |
| `plugins/loom/README.md`（7。7, 25, 38, 48, 50, 78, 79 行） | 新しいスキルの一覧・説明、内部スキルの表（27–31 行）に 4 つ |
| `plugins/loom/.claude-plugin/plugin.json`（4 行）、`plugins/loom/.codex-plugin/plugin.json`（4, 10, 11 行） | 説明と prompt |
| `plugins/loom/skills/goal/SKILL.md`（9 行） | 「対象外…（prd-spec）」を loom の mode `author` に（loom-playbook.md で改めた: author は作らない。P10 で直す先を決め直す） |
| `plugins/loom/skills/prd-spec/schemas/agent-contracts.md` の `fail_kinds` の閉集合（`not_reproduced` を `evidence_not_found` に改める。probe の `not_reproduced` と混ざるため） | 外の参照: `prd-spec.js` の同名の閉集合・`tests/` の同名の検査も同時に直す。移行は S2 でなく S6 で、旧の側は触らない（settle の新しい集合だけを改める） |
| `plugins/loom/skills/ledger/references/api.md`（305 行） | `prd-spec` の Workflow source を写しの検査から外す記述を、新しい source を対象にする記述に |
| `plugins/workflow/skills/review-document/SKILL.md`（10, 378 行）、`references/criteria.md`（33 行）、`plugins/workflow/README.md`（4, 38 行） | 「prd-spec から呼ばれる」を loom の mode `author` に（loom-playbook.md で改めた: author は作らない。P10 で直す先を決め直す） |
| `.github/workflows/verification.yml`（131–132 行） | prd-graph の toolchain。crate の path が変わらないので文言だけ |
| `.gitignore`（13–14 行） | workspace の path を `stateDir` に変えるなら直す |
| `.agents/skills/manage-marketplace-plugin/scripts/check_references.py`（101 行） | 参照の許可の記述 |
| `docs/design/loom.md` | `:38` の「11 のスキル」、`:68`（台帳の規則を課さない）、`:69` の「11 のスキルは…公開した」を、新しいスキルの数と決定 3 に合わせて直す |
| `docs/design/coverage-ledger-method.md`（12）、`skill-design-patterns.md`、`develop-plugin.md`（412 行）、`develop-skills-redesign.md`（444 行） | 名前と場所の記述だけを直す。設計判断の記録は書き換えない |
| `plugins/loom/crates/prd-graph/`（Cargo.lock・Cargo.toml・src・tests） | 変えない（crate の名前はスキルの名前でない） |

`develop-skills-redesign.md:444` は、`make test` の時間の約 96% が `prd-spec` の unittest と記している。分割でテストが各スキルの node テストに分かれる。EDR による spawn と fs の上限（メモリの `edr-spawn-fs-throughput-cap`）が総時間を決めるので、分割後の時間は S11 で測る。

## 起動数

起動数に固定の数値目標は置かない（依頼者の決定 6 の再固定）。この節は、1 回の run の最悪を、実際の呼び出し点から導いた式 1 つで持つ。式の値は `Design.cfg` の `MaxRuns` に入り、TLC が `RunsBounded` を上から確かめる（起動を止める門は無い）。典型の値は S11 で測り、この節に書き戻す。loom-playbook.md で改めた: 式の `C`（loom の周）と `SC`（settle の周）は 1 つの手段で 2 周の規則に置き換わる。周は事項と手段の組ごとに数え、手段を変えると段の周の総数は 2 を超え得るので、`C`・`SC` を 2 に固定した上界は使えない。全体を抑えるのは実行予算（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。式は P9（旧 S11）で測り直すときに組み直す。式で導けない場合は、上界でないと書いて[未確認の前提](#未確認の前提)に移す（C3 の判断）。

数え方は `runs`（Workflow 1 回 = 1）。検査の CLI は 0 回、probe は exam と judge を含めて 1 回、役の波は 1 波 1 回（前段の波は検査落ちで起こし直すたびに 1 回）、audit の `next` が返す段 1 つは 1 回、retro の確定指摘の probe は束ねて 1 回、retro の前提確認の probe は retro ごとに高々 1 回。hold の文面を書く波は `settle` の波が兼ね、その検証は次の probe が兼ねるので、別の波として数えない。audit の段 1 つは、実物では波を `maxAgents` = 24 行まで連ねて流せる（`audit-run.js:15`）。モデルは段 1 つを 1 回と数える（下の `K` で束の数を別に持つ）。

定数。`R` = `MAX_CHECK_REWORK`（設計値 3。モデルでは `MaxCheckRework`）、`SC` = `settle` の周の上限（2。loom の config から渡す。モデルでは `MaxSettleCycles`）、`C` = loom の `max_cycles`（2。モデルでは `MaxCycles`）、`Sa` = audit が 1 回の監査で起動する段の数の上界（導出は下の表）、`K` = ファイルの段の波の数 = ⌈束の数 / 24⌉。モデルでは `Sa` = `MaxAuditSteps` = `MaxAuditCycles` × `StagesPerCycle`（`Acceptance.tla`）。

呼び出し点ごとの起動数。

| 呼び出し点 | 含む Workflow 実行 | 起動数（最悪） |
|---|---|---|
| 前段（1 度だけ。周を使わない。triage も `max_agents_total` で数える） | `goal` 1、`triage` 1 + 検査落ちの起こし直し `R` 以下、初稿の `flow` 1 + 起こし直し `R` 以下 | 3 + 2`R` |
| 初回の通し | `settle` 1 + probe 1 + `flow` の書き換え 1 + 書き換えの再 probe 1 + `draft` 1 + audit `Sa` + retro の確定指摘の probe 1。初回の通しでは `flow` を直す周を使わないので、`flow` の書き換えと再 probe の +2 をこの行に足す。最初の retro では `route_history` が空なので前提確認は起きない | 6 + `Sa` |
| `settle` の周（draft の前だけ） | `settle` 1 + probe 1 + `flow` の波 1 + 書き換えの再 probe 1。再開（回答・裁定の答え）は周を 1 つ使うだけで、起動数は足さない（`StopReturnKeeps`） | 4`SC`（周ごとに 4） |
| loom の周（retro の差し戻しの再 draft） | `draft` 1 + audit `Sa` + retro の確定指摘の probe 1 + 前提確認の probe 1。前提確認は、この retro の開始時に `hist` が閾値 2 に届いている鍵があるときだけ起きる（`retro-cli.mjs:106-113` が最初に判定し、`retro-core.mjs:297-310`。`PREMISE_THRESHOLD` = 2 は `:17`）。鍵ごとに 1 度（`premise_checks`）、1 回の retro で鍵を束ねて 1 回。`hist` の加算は出来事ごとに +1（`:358-360`）で、同じ鍵の指摘が 1 回の retro に 2 つあれば、最初の差し戻しの retro 1 回で閾値に届き、次の retro で起きる。`L.cycle` は差し戻しごとに +1（`loom-cli.mjs:134`）で、`max_cycles` = 2 に達すると `cycles#` の人間判断（`loom-cli.mjs:325`）で止まる。`cycles#` で延長すると 1 回ごとに `Sa` + 3 が足される（式の外） | `C` × (`Sa` + 3) |
| 検査の CLI（flow の再計数、質問の導出、lint、tree digest） | 0 | 0 |

前提確認の項の導出。問いの無い run では retro は最初の 1 回と、差し戻しの周ごとに 1 回で、合わせて `C` + 1 回。最初の retro は `hist` が 0 で起きないので、起きうるのは残りの `C` 回で、各 retro で高々 1 回（束ねて 1 回）。したがって前提確認は `C` 回以下で、すべてが loom の周（再 draft）に乗る。`C` − 1 では上界にならない。2 周とも前提確認が起きる構成（鍵 `{fi, fj}` は最初の retro で閾値に届き、別の鍵 `{fk}` は 2 回目の retro で届く）があり、`C` − 1 は上界でなかった。止まった子から `next` で戻っても、数えた値は台帳が持ち越すので、式に例外は足さない。

導出（単一の式。モデルの README と同じ）。`settle` の周と loom の周は別の上限で数え、起動数は次の和になる。

`W` = (3 + 2`R`) + (6 + `Sa`) + 4`SC` + `C` × (`Sa` + 3)

`MAX_GATES` は置かない。質問の停止の数は `settle` の周の上限から導かれる（`I4_GatesBounded`。変異 `resume_free` を kill することが根拠）。

`Sa` は audit の 1 回の呼び出しの段数の上界で、実物の `decide`（`audit-core.mjs:1026-1083`）と `cmdSubmit`・`closeWave` から次のとおり導く。段の順は plan → unit_verify → 全文レビュー → file → probe（`:1049,1053,1061,1064,1068`）。

| 段 | 起動数の上界 | 根拠（file:line。`audit-core.mjs` を core、`audit-cli.mjs` を cli と書く） |
|---|---|---|
| 計画（`plan`） | 6 | 受理した計画は 3 回まで。2 回目以降の受理のたびに `plan_round` が +1（cli:728。最初の受理は `if (L.plan)` が偽で増えない）、止める条件は `plan_round > PLAN_ROUNDS` の厳密な `>`（core:1040、`PLAN_ROUNDS` = 1 は :16）で、`plan_round` が 2 になる 3 回目の受理で欠陥が残れば止まる。落ちた提出は `MAX_ATTEMPTS` = 2（cli:718-719、core:1043。`ledger/scripts/calls.mjs:9`）で、2 回目の落ちで止まる。S8 から試行は計画を受け入れるたびに 0 に戻り（`audit-cli.mjs` の計画の受理）、再計画でも `--lenses` に関わらず止まる（`decide` の `attempts:plan`）ので、止まらずに続く落ちは受理ごとに 1。3 + 3 |
| 観点の検証（`unit_verify`） | 4 | 受理した計画ごとに 1 回（core:1053）= 3。落ちた提出は累計 2 回目で止まる（cli:754-755、core:1046）ので、続く落ちは 1。3 + 1 |
| 全文レビュー | 2 | 試行 `MAX_ATTEMPTS` = 2（cli:405。core:1061） |
| ファイルの段 | 2`K` | 束 1 つあたり試行 2（cli:419,632,652）。1 回の段が並べる束は `maxAgents` = 24 まで（cli:236-256 の `stageRows`、`audit-run.js:15`）なので、束の数が 24 を超えると `K` = ⌈束の数 / 24⌉ 回に分かれる |
| 名前の統合の probe | 4 | alias 1 + global 2 + group 1（core:1068）。非 alias の取り込みで周が +1（core:1001-1004）、周の上限 `max_cycles` = 2（core:19,1031） |
| 進みの無い呼び出し | 13 + 2`K` | `fail_streak` は呼び出しの締めで更新され（`ledger/scripts/calls.mjs:80`）、probe の段は戻さない。連続 `MAX_FAIL_STREAK` = 2 で `blocked`（core:17,1030）。進みのある段（plan・unit_verify・全文レビュー・file = 12 + 2`K`）の間に 1 回ずつ、最後に 1 回挟めるので、進みのある段の数 + 1。これが成り立つのは、進みの無い呼び出しが起動の失敗（役が返らない）で数えられる範囲に限る。plan・unit_verify（進みの判定は `'accepted'`）と全文レビュー（`'always'`）の段で、役が担当を取らずに返る場合は除く（`ok` は返り値の有無だけで立ち、`fail_streak` は進まない。`audit-run.js` の `launch`、`calls.mjs` の `noProgress`、`audit-cli.mjs` の `progressOf`）。その経路は #345 で試行に数えるようにし、上の段の行の「落ちた提出」と同じ上限で止まる（未確認の前提 21） |

`Sa` = 6 + 4 + 2 + 2`K` + 4 + (13 + 2`K`) = 29 + 4`K`。`K` = 1（束が 24 以下）で 33。モデルでは種類別に持たず、`MaxAuditSteps` = `MaxAuditCycles` × `StagesPerCycle`。

実値（`R` = 3、`K` = 1、`Sa` = 33、`SC` = 2、`C` = 2）の最悪。

`W` = (3 + 6) + (6 + 33) + 4 × 2 + 2 × (33 + 3) = 9 + 39 + 8 + 72 = **128**。

周の上限は loom の `max_cycles` = 2 と `settle` の周の上限 2 に固定した（依頼者の決定 12）。値は上界で、典型は約 12（下）。

`Design.cfg` の `MaxRuns` は 26（`R` = 0、`Sa` = 1、`SC` = 2、`C` = 2 を式に入れた値。3 + 7 + 8 + 8）。`check-design.sh` が `Design.cfg` の定数から式を計算し、`MaxRuns` と一致するか確かめる。起動数の上限（`max_agents_total`）の停止と、止まった子の `answer`・`config` からの再開は数えた値を持ち越すので、式に項を足さない。TLC で次を確かめた（`-workers 4`。実行記録は `gate10-accept.log`・`gate10b-design.log`）。

| 構成 | `R` | `Sa` | `SC` | `C` | W | 結果 |
|---|---|---|---|---|---|---|
| `Design.cfg` の全性質 | 0 | 1 | 2 | 2 | 26 | 全性質が通る。上界で、W には届かない（問いと単一の鍵では前提確認が起きない） |
| `tight-front` | 1 | 2 | 0 | 0 | 13 | `MaxRuns` = 13 で `RunsBounded` が通り、12 で破れる。前段と `Sa` の項 |
| `tight-settle` | 0 | 1 | 2 | 0 | 18 | 18 で通り、17 で破れる。`4SC` の項 |
| `tight-combined` | 0 | 1 | 1 | 1 | 17 | 17 で通り、16 で破れる。`SC` と `C` の合成（前提確認なし） |
| `tight-premise` | 0 | 1 | 0 | 2 | 18 | 18 で通り、17 で破れる。前提確認の項。同じ鍵に 2 つ（`fi`・`fj`）と別の鍵 1 つ（`fk`）。約 1,150 万 distinct、数分 |

`audit_no_cap`・`premise_repeat` は `tight-premise` の構成で `RunsBounded` を破る（門が無くても上界が効く証拠）。項が別の段階（前段、`settle` の周、draft、loom の周）で足し合わさるので、項ごとの確認と `tight-combined` で全体の式を代用している（全項を同時に動かす構成は、状態数が 1,000 万を超える）。

止まった子スキルからの再開（`HaltPhases` の全段で起動数の上限の停止を許し、再開する構成。`tight-halt`: `R` = 0、`Sa` = 1、`SC` = 2、`C` = 0、W = 18）は、W を超えない（`resuming from halts does not exceed W`）。再開しても `runs`・周・`auditSteps`・`gates`・版は保たれる（`StopReturnKeeps`。変異 `resume_reset_audit`・`resume_reset_cycles` が kill される）。

- 典型（フィードバックなしの 1 回通し）は、前段 3 + `settle` 1 + probe 1 + `draft` 1 + audit 6（計画・検証・ファイル・全文レビュー・alias と global）= 12。retro の確定指摘があれば +1、`flow` の書き換えがあれば +2。典型の起動数と audit の段数は S8・S11 で測る（未確認の前提 12）。
- 式の `Sa` は上界で、実際に起動する段数は audit の `decide` が決める。実測が上界を超えたら式の定数を直す。
- 上界でない場合（C3 の判断。式に入れず、[未確認の前提](#未確認の前提)の 20・21 に移した）: unit_verify の欠陥を受けて計画をやり直すとき、`needPlan` が偽（`--lenses`）だと計画の落ちを数える上限（core:1043）が効かないので、落ちの連続は `max_agents_total` = 600（core:19,1032）まで続きうること（audit の欠陥の疑い。20）。plan・unit_verify・全文レビューの段で役が担当を取らずに返る経路（21）と、probe の答えの検証に失敗して例外を投げる経路（cli:321 の `next`、cli:381 の `import-probe`）の起動数、ファイルの段で他の役が提出する一方、担当を取らないまま返らない役がある経路（21）。前提 20 は S8 で直したので、上界の外の経路ではなくなった（計画が既にあれば `--lenses` でも `decide` の `attempts:plan` で止まる。[S8 で分かったこと](#s8-で分かったことaudit)）。前提 21 のうち担当を取らずに返る経路は、ファイルの段も含めて #345 で直し、上界の外の経路ではなくなった。残るのは probe の例外の経路と、ファイルの段の返らない役の経路。
- 旧は段 3 で 120〜198 回、段 6 で 338〜556 回の起動だった（検証役の調べ）。旧の flowCheck の起動（司令塔の reset・`independentFlow`・ゲートの回答の検査・`4-backup`・`7-backup`・questions の検査）は全て無くなる。

## 変わる振る舞い

保存する文書の形は変えない。次は変わる。

1. 検証に落ちた項目の即時の 1 回の直しは、次の周の一括再裁定になる。
2. 落ちた項目の変換（問い・保持規則）は、同じ波の中でなく、連続失敗 2 回目の周で起きる。
3. flow への反映は、裁定のたびでなく周に 1 回の波にまとまる。
4. 項目の検証役の種類分け（要素・変換後の問い）は、probe の 1 つの束にまとまる。
5. 差し戻しの上限は、`MAX_AUDIT_PASSES`（4 回の通し）と `MAX_SETTLE_ROUNDS`（3）から、2 つの上限に分ける。retro の差し戻しの周は loom の `max_cycles` = 2（`cycles#` で延長）、`settle` の周は `settle` の周の上限 = 2（初回の通しは数えない）。`MAX_GATES`（旧は 6）は無くす。loom-playbook.md で改めた: 2 つの上限は 1 つの手段で 2 周の規則に一本化し、届いたら手段を変える。
6. 上限に達して残った項目を hold に変えて続ける `finalHold` を無くす。上限で `needs_input` になり、残りは報告に出る。
7. 利用者停止の上限に達したとき、質問を hold に変えて続ける `holdLeft` を無くす。`needs_input` になる。
8. probe の未決と、答えのファイルが無い停止は不合格として数える。
9. `flowCheck` の役を無くす。flow の独立した再計数は CLI で、書いた役と別のプロセスが走らせる。主張と stdout のずれの記録（`integrity` の 1 種）は無くなる。
10. 表に無い符号は `needs_input`（旧と同じ）。flow の波でしか直せない符号は flow の波だけが直す（旧と同じ）。
11. 回答の行が欠ければ同じ停止にとどまる（旧は停止。`gates` を増やさない）。
12. 方針・要求層の確定指摘は retro が `goal`・`human` に写して利用者へ返す（`loom.md:328`）。旧の route・direction・`routeRecurring`・追加の監査役（`undeclaredByDoc`）・`scopedAuditPlan` は無くす。
13. 方針・要求層の指摘は、利用者へ `needs_input` で返す。検証不能の指摘だけが残った版は `loom.md:319` に従い保存して進み、一覧を報告に出す。
14. 質問は周にまとめて 1 停止で出し（質問のまとめ）、最後の周では問わない。
15. audit の `blocked`・`limit`・上の層以外の `needs_input` は、止まった子として loom が返す。`limit`・`needs_input` は止まった子の CLI に `config`・`answer` を流して同じ `stateDir` で `next` に戻る。
16. retro の行き先の決め方は変えない（`loom.md:328` のとおり）。retro の `usage` は `AUDIT_STATUS` の既存の欄で数え、数えられない列は外す。
17. 旧 run の先例（`precedent.py`）は読めなくなる。
18. 原則の索引は loom の `SKILL.md` に載り、scripts が front matter から組む。`quality-checklist.md` と `check_unlinked_prose.py` は消える（依頼者の決定 13）。
19. `evidence_not_found`（旧 `not_reproduced`）は `settle` の静的な検査に改名する。
20. audit の観点ごとのモデル差は付かない（`roles.json` の役のモデルで賄う）。
21. loom-playbook.md で改めた: 作業ディレクトリは使わない。文書は `draft` の writer が repo の `docs/` に直接書き、`draft` の保存の CLI は監査した版の INDEX・`.tbd.json`・形式モデルだけを書く。
22. 利用者への最初の質問（`collecting`）は、旧が初稿の監査の後に開いていた（`prd-spec.js:57, 2204-2208`）のに対し、`draft` の前（`settle` の probe の後）に出る。質問の回答を受けてから本文を書く。
23. 入口は loom の mode `author` になる（loom-playbook.md で改めた: router が選ぶ playbook の `prd`・`spec` の段になる）。利用者の入口は loom で、author 専用の CLI・台帳・`continue` は無い。止まったら止まった子の CLI に `answer`・`config` を流し、同じ `stateDir` で loom の `next` に戻る。
24. 質問の導出と `answer` は `settle` が持つ（旧は司令塔）。保存と INDEX は `draft` が持つ。
25. 検証不能だけが残った版の保存と報告は `loom.md:319` に合わせる。
26. 変換した裁定（連続 2 回落ちた問いを、保持規則か別の問いに変えたもの）が検証に落ちたら、1 回で `needs_input`（`converted_failed`）になる。旧は変換先が hold のとき、書き直しをもう 1 回させてから止めていた（停止点が 1 回早くなる。モデルの `D_ConvFailStops` は変えない）。

## 移行

旧 `prd-spec` は S12 まで今のまま動かす。新しいスキルは並べて足す。S2 の原則は、`doc-principles/` に新しい写しを作り、旧 `references/` は S12 まで残す（移動でなく複製。移した部品は S12 まで旧と新の 2 か所に存在する）。入口は新しいスキルでなく loom の mode `author` で、S8b の後の S9 で loom に足す（`modes/author.mjs`、`playbooks/author.md`、`SKILL.md` の索引）。loom-playbook.md で改めた: author は作らず、`prd`・`spec` の段と `create` の playbook を P5 で足す。loom は公開済みなので、S9〜S11 の間に mode を `MODES`（`loom-core.mjs:7`）と description に載せて公開するかは、未確認の前提の 26。公開するまでの間は mode のテストを `modes/author.mjs` を直接呼ぶ形で行う。内部の 4 スキル（`triage`・`flow`・`settle`・`draft`）は `disable-model-invocation: true` で、description の競合を避ける。4 スキルの実体は `plugins/loom/skills/<name>/` にある。S12 の PR で旧 `prd-spec` を消し、loom の description（mode `author` の trigger）と、`loom`・`goal` の対象外の書き換えを同じ PR で行う。旧の `doc_check` を薄い層にして ledger の API に委譲する案は採らない。workspace の場所 W が `stateDir` 配下に移り、旧 `prd-spec.js` が W に直接書く箇所（1066 行）が壊れるため。旧の動作を保つ検査は、旧のまま S12 まで通す。S12 で旧のスキル・Workflow source・テストと外の参照を 1 度に消す。

## 実装の順序

依存の順に並べる。route・direction は新設計に持ち込まないので、S6・S7 は audit に依存しない。1 行目が目的、各 S は 1 つの PR。

loom-playbook.md で改めた: S9・S11・S12 は作らず、[loom-playbook の実装の順序](loom-playbook.md#実装の順序) の P5（旧 S9。#363 の中身）・P9（旧 S11）・P10（旧 S12）に移した。この文書の本文が S9・S11・S12 で行うとした作業は、それぞれ P5・P9・P10 で行う。

| S | 目的 | 完了の確認 |
|---|---|---|
| S1 | ledger の workspace API（所有を強制する put・del・backup・restore・stash・unstash・sha・view）と、問いの契約の種類の一覧を足す | `workspace.test.mjs`（新）と INV の検査 |
| S2 | 原則の複製（`doc-principles/`、14 ファイルの行き先。旧 `references/` は S12 まで残す）。`doc-kinds` が 1 原則に収まるかを確かめる | 原則の front matter の検査、`quality-checklist.md` の全 20 項目（#1〜#14・S1〜S6）の行き先の表 |
| S3 | `triage`（intake、plan の検査、precedent の Node 化）と `TRIAGE*` の登録 | `triage.test.mjs`（新） |
| S4 | `flow`（flow の波、`check`・`begin`、`FIXERS_BY_CODE`・lintOnce の移し先）と `FLOW*` の登録 | `flow.test.mjs`（新。検査・符号ごとの行き先・前提 2 の fixture）、`tests/flow-cli.test.mjs`（新。CLI の流れ。前段 triage の契約を置くので、複数スキルのファイルを読むテストは tests/ に置く INV-1 に従う） |
| S5 | probe の拡張（問いの契約の種類の一覧を `loadQuery` が引く。verdict の閉集合） | `probe` のテスト |
| S6a | `settle` 本体（resolver の波、取り込み、項目の状態、`SETTLE_*` の 3 種の登録）。停止規則と hold の指定の導出を実装する | `settle.test.mjs`（新）、`tests/settle-cli.test.mjs`（新。停止規則の fixture。TLC の変異に対応） |
| S6b | `settle` と `flow` の結び（flow の反映と組み直しの purpose、lint の `scope`、前提 2 の `SETTLE_RESOLUTIONS` 形での fixture、triage の先例の読み出しへの `SETTLE_RESOLUTIONS`）。S6a に依存する。S6b は実装済み（[S6b で分かったこと](#s6b-で分かったことsettle-と-flow-の結び)） | `flow.test.mjs` の追加、`tests/flow-cli.test.mjs` の追加、先例の読み出しのテスト |
| S7 | `draft`（writer の波、`tree_digest`・`audited_digest`、stray、undeclared）。S7 は実装済み（[S7 で分かったこと](#s7-で分かったことdraft)） | `draft.test.mjs`（新）、`tests/draft-cli.test.mjs`（新） |
| S8 | audit の拡張（文書の観点・排他の表・layer の付け方）。S8 は実装済み（[S8 で分かったこと](#s8-で分かったことaudit)） | audit の固定の観点の fixture、検証不能の `answer` のあと同じ `stateDir` の audit を `next` で続けて `needs_input` が消える fixture |
| S8b | triage の起動を `max_agents_total` で数える。triage の CLI が intake の起動を `agents_total` に数え（`next` が intake の手を返して開いた起動ごとに 1。`next` 無しの流し直しは数えない）、loom が `readSnapshot` と `totalAgents` で合計に入れる（停止の伝播は S9）。S8b は実装済み（[S8b で分かったこと](#s8b-で分かったこと)） | 既存の loom のテストで create・update・review の振る舞いが変わらないこと、triage の起動が合計に数えられること |
| S9 | loom-playbook.md で改めた: mode `author` は作らない。前の版の S9 の主なもの（triage に goal の契約を読ませること、settle の answer、draft の保存・INDEX・formal-model）は P5 へ移した（S9-1）。残りの `Design.tla` の前段の順序の直し、`settle` の問いの推奨の 4 欄（#379）、止まった子からの戻りと数えた値の持ち越しの fixture（[未確認の前提](#未確認の前提)の 18・22）も P5 へ移した | P5 の完了の確認 |
| S10 | retro（telemetry・selector・usage の Node 化。retro の行き先の決め方は変えない）。S10 は実装済み（[S10 で分かったこと](#s10-で分かったことretro)） | retro のテスト、`goal_selector` の入力の欄の検査 |
| S11 | 起動数と時間の測定。loom-playbook.md で改めた: P9 へ移した | P9 の完了の確認 |
| S12 | loom-playbook.md で改めた: P10 へ移した。旧 prd-spec の削除、loom の description と公開の記述の更新、[外の参照の更新](#外の参照の更新)。router の索引（`loom/SKILL.md` の `## playbook`・`## 呼ぶ`）と、それを数えるテストと記述（`plugins/loom/README.md` のスキルの数、`ledger/scripts/cli.test.mjs` の `BODY_NAMES`、`tests/loom-router.test.mjs` の `PLAYBOOKS`、`ALLOWED_EDGES`）から `prd-spec` を消し、4 スキルを未確認の前提の 28 で決めた形で載せる | `make check`（P10） |

### S3 で分かったこと（triage）

- **行番号は古い。** この文書が引く旧実装の `file:line` は旧コミット（9592381）の行で、いまの実装の行とずれる。S3 は節の名前で旧実装を引き、行番号を実装の根拠にしない。
- **`entry_digest`・引き継ぐ TBD は S7 へ。** 設計は triage の `init` に持たせたが、項目ごとの指紋と TBD の抜き出しは既存文書の本文の解析（`itemDigests`）が要り、文書を扱う draft（S7）の仕事になる。S3 は `fixed_sha`（固定の文書の sha256）だけを控え、`entry_digest` は null、`open_tbd`・`new_tbd` は空で `TRIAGE_STATUS` に置く。
- **`plan.json` は別ファイルにしない。** `plan` は `TRIAGE` の欄として持ち、`units`・`covers`（閉じた object で書くため `{key, covers}` の配列）・`plan_sha256` を並べる。
- **`by` の欄は落とした。** 旧の open の `by`（書き手）は INV-3(a)（`by`・`caller` の欄名を契約に置かない）に当たるので持たない。
- **`PLAN_DOCS` を足した。** 旧 stage1 の「文書のキーの形・固定の文書は単位に入れない・既存文書はどれかの単位に入れる」を plan の検査の符号にした。
- **`check_rework` の持ち主。** 設計レビューの未解決の指摘（`check_rework` の停止の持ち主。#352 のレビューの MEDIUM）は、triage の CLI が持つ。`ingest` が落ちを数え、`MAX_CHECK_REWORK`（3）を超えたら `needs_input`（`check_rework`）に止める。往復の再起動は司令塔が SKILL.md の手順で行う（`next` は段を返す。S9）。
- **波の型は簡素にした。** intake は `next` が返す `result` に JSON を 1 つ書き、`ingest` が取り込む。claim・query・submit の形への揃えは S9 で loom の `next` に合わせる。triage の起動を `max_agents_total` に数えるのは S8b（S3 は数えない）。
- **旧形式の先例は読まない。** `precedent.py` の `convert`（旧 W の変換）は移さない。旧の run の決定は失われると設計も書いている。`SETTLE_RESOLUTIONS` の読み出しは S6b で足した（S3 は `TRIAGE_DECISIONS` だけ）。
- **loom-core の子の一覧は広げない。** 設計レビューの未解決の指摘（loom-core の子の一覧を広げるか。#352 のレビューの MEDIUM）は S3 の範囲の外（triage は未公開の内部スキルで、router は `plugins/loom/skills` だけを走査する）。
- **旧の数との食い違い。** 旧 `plan` の観点は 10、`MAX_CHECK_REWORK` は 3 で、設計の数と一致した。食い違いは見つからなかった。
- **旧の写しは S12 まで凍結する（依頼者の決定）。** `triage-core.mjs` の plan の検査・`unitWaves`・`domainAspects` は旧 `doc_check.mjs`・`prd-spec.js` の写しで、S12 まで新旧が並ぶ。その間、旧の該当部分は直さない（修正が要れば新の triage 側で行い、旧は S12 で消す）。照合のテストは置かない。
- **配置。** `.agents/skills/triage/` に実体、`.claude/skills/triage` に symlink。router・plugin の登録は S12。`LOOM_NAMES`（INV の fixture と `loom-copies.test.mjs`）に `triage` を足した。

### S4 で分かったこと（flow）

- **MEDIUM 6（`next` が flow の CLI を走らせるか）。** 走らせない。`flow` の CLI は自己完結（`init`・`begin`・`check`）で、loom の `next`（S9）は `{ skill: 'flow', stage }` を返すだけ、司令塔が SKILL.md の手順で CLI を呼ぶ。loom の scripts は ledger の `api.mjs` だけを import し（INV-1）、conductor は成果物を書かない（`loom.md` の「minimal router」）。[検査の置き場](#検査の置き場)・[制御の持ち主](#制御の持ち主)を直した。
- **MEDIUM 2（非再開の停止、flow の分）。** `check_rework` と `unknown_code` はどちらも再開できない。`FLOW_STATUS.stopped` に `needs_input` と `cause` を書くのは flow の CLI で、再開の可否は `scripts/flow-core.mjs` の閉じた表 `CAUSES` が持つ。`statusSchema`（共有）は変えない。回復は `init` からやり直す（`unknown_code` は符号の表と文面を直してから）。停止規則の表の持ち主を、状態を持たない mode `author` から flow の CLI に直した。`check_rework` は落ちた `check` ごとに数える。周の勘定は settle（S6）と loom（S9）。
- **前提 2（3a・3a' の書き込みを flowFramer が賄えるか）。** 純関数の水準で確かめた。fixture は出典の差し替え（`{open}` → `{decision}`）・判断の値と枝と case の追加・`obtain` を `may_fail` に切り替えて持てなくなる `obtain_source` を欄ごと消す・要素の追加と削除。どれも書き換えた要素だけが `rewritten` に入り（削除した要素は入らない）、指摘は 0 になる。`null` を送って消す旧の put の流儀は新では受けず、欄が無いことが「消した」状態。崩れなかった。
- **`O-F<n>` の形。** `flow` の open の ID は `O-F<数字>`。形の検査は CLI（`O-T` の triage と同じ置き場）で、外れた結果は拒む（終了コード 2、回数に数えない）。契約のスキーマにも同じ形を置いた。
- **put の拒否は静的な検査へ。** 旧 `LEDGERS.flow.cases` の「型ごとに持てない欄」は、全体を書き直す形では put が無いので `FLOW_SHAPE` の指摘にした。
- **契約の型は文字列のまま。** `type`・`effect`・`obtain` は閉じた集合の検査ではなく、`flow-core.mjs` の符号（`FLOW_EFFECT_MISSING` など）が指摘にする。スキーマの enum にすると、指摘でなく形の誤りになり、fix が失われる。
- **lint の範囲。** [lintOnce の置き場](#lintonce-の置き場)に書いた（S4 は全要素）。
- **旧の写しは S12 まで凍結する（依頼者の決定）。** `flow-core.mjs` の検査は旧 `doc_check.mjs` の `flow*Compact` と `prd-spec.js` の `FIXERS_BY_CODE` の写し。旧は直さず、照合のテストも置かない。文面は新しい置き場（`FLOW`・`flow.json`）に合わせて書き直した。文書の `flow_refs` を見る符号（`FLOW_UNKNOWN_REF`・`FLOW_UNATTACHED`）は文書を読む draft（S7）に回す。
- **配置。** `.agents/skills/flow/` に実体、`.claude/skills/flow` に symlink。`LOOM_NAMES`・`surface.test.mjs` の KIND の一覧・`api.md` の登録の一覧に足した。router・plugin の登録は S12。
- **欄名 `constrained_by` は `constraints` にした。** INV-3(a)（契約の欄名に「誰が」を表す語を置かない）の走査が `by` を含む欄名を拒む。旧 flow の欄 `constrained_by` は、新の `FLOW` では `constraints`（縛る決定・不変条件の ID の配列）で持つ。意味は変えない。

### S5 で分かったこと（probe）

- **`loadQuery` は一覧を引く。** `probeQueryKinds()` の順に `readContract` を呼び、持ち主の名前を持たない。同じ file が複数の持ち主にあれば一覧の順（今は audit が先）で最初のものを読む。今の振る舞いと同じで、`settle` の `SETTLE_QUERY` を S6 で登録すれば probe は変えずに読める。
- **verdict の閉集合は問いが持ち、probe は形だけを照らす。** 判定が集合の中にあるかは既にあった（`checkExamResult`）。S5 は集合の形（空・重複・非空文字列・`undecided`）を `init` で拒む `verdictsProblems` を足した。settle の集合（`pass`・`insufficient_grounds`・`value_as_method`・`decidable`・`mapping`）は probe に書かず、S6 の `settle` が問いに載せる。`not_reproduced` は集合の外で拒まれる（`evidence_not_found` として settle の静的な検査に置く）。
- **確認の要否は `drop` に結びつく。** `sample` は判定 `drop`、または exam が `added_findings` を返したときに確認が走る（`drop` を持たない集合でも `added_findings` が返れば起動する）。起動数を固定したい問いは `all` か `none` を指定する。`settle` の問いが確認の起動を増やさないよう `none` を使える（起動数は S6・S11 で数える）。
- **未確認の前提 6 は崩れなかった。** 上の表に書いた。probe の変更は S5 の範囲に収まり、既存の呼び手（audit・retro）の問いは変えずに通る（`core.test.mjs` の `verdictsProblems` が旧の集合 7 種と settle の集合の形を固定し、`flow.test.mjs` が audit・retro の両方の持ち主で `init` が通ることを固定）。
- **PR #352 の MEDIUM 6 件のうち S5 にかかるものは無い。** 1（tightness）・4（`I4_GatesBounded`）は形式モデル、2（再開できない停止、settle の分）は S6、3（goal の問い）・5（loom-core の子の一覧）は S9、6 は S4 で解消済み。
- **入力ファイルの作法は変えていない。** S5 は新しい入力のファイルを足さないので、goal・triage の `rejectInside` は適用しない。`--query` は今の単独実行の入口のまま。

### S6a で分かったこと（settle）

- **範囲の分け方（依頼者の決定）。** S6 は大きすぎるので S6a（settle 本体と契約の登録）と S6b（flow との結び）に割る。S6a は settle だけで閉じる: `SETTLE_RESOLUTIONS`・`SETTLE_STATUS`・`SETTLE_QUERY` の登録、CLI（`init`・`begin`・`ingest`・`absorb`）、resolver の指示、停止規則の fixture。flow の反映・組み直しの purpose・lint の `scope`・前提 2 の `SETTLE_RESOLUTIONS` 形の fixture・triage の先例の読み出しは S6b。質問の導出と `answer` は S9。
- **前提 1 は崩れなかった。** 共有部（`resolveCycle`・`ruleAndVerify`）が持ち越す状態は、`SETTLE_RESOLUTIONS`（裁定。周の印 `cycle` を持つ）と `SETTLE_STATUS`（`items` の `state`・`fails`・`form`・`prev_kind`・`reason`、`rounds`・`gates`・`bundle`（静的な落ちの控え `static_failed` を含む））に全て置けた。`holdLeft`・`adopt`・`newHoldsInW` は持たない（指定の無い hold は取り込みが不合格に数え、hold の指定は毎周の入力として `ordersOf` が連続失敗の回数から導く）。
- **前提 15。** 上に書いたとおり、停止点が変わるのは変換先が hold の経路だけで、依頼者が設計の表どおり（1 回で止める）を選んだ。fixture（`tests/settle-cli.test.mjs`）は、hold の 2 回連続（`hold_failed`）・変換した裁定の 1 回（`converted_failed`）・周の上限（`cycle_limit`）・最後の周では問わない（`ask_at_cap`）・`undecided`／答え無しの不合格（`undecided_pass`）に対応する。
- **前提 14（settle の分）。** 取り込みは判断を持たない: `pass` 以外の verdict・`undecided`・判定の欠け・確認の不一致・答えのファイルが無い停止は、全て不合格として連続失敗に足し、理由（`no_answer`・`undecided`・`unconfirmed` など）を `SETTLE_STATUS.items[].reason` に残す。答えが無いときは既定では拒み、`--missing true` のときだけ答え無しの不合格として数える。
- **MEDIUM 2（非再開の停止、settle の分）。** `hold_failed`・`converted_failed`・`cycle_limit` は再開できず、`question`（回答待ち）だけが再開できる。flow と同じく、止める理由は `SETTLE_STATUS.stopped.cause`、再開の可否は `settle-core.mjs` の閉じた表 `CAUSES`（共有の `statusSchema` は変えない）。
- **MEDIUM 4（`I4_GatesBounded`）。** `gates`（質問の停止の回数）を `SETTLE_STATUS` に持ち、検証を通った問いが回答を待つ停止の 1 回ごとに数える。上限は周の上限が兼ねる（最後の周では問わない）。主張の文面がモデルの範囲より広い問題の見直しは、再開が周を使う側（`answer`）を足す S9 で行う。
- **周の数え方。** モデルと同じく、初回の波は数えない。`rounds` は 0 から始め、落ちた項目が残れば再試行で `rounds + 1`。`rounds` が上限に達してなお落ちた項目が残れば `cycle_limit`。上限 2 なら、初回の波に再試行が 2 回（計 3 波）で、既定の上限でも `converted_failed`（初回・再試行 1 回で問いが 2 回落ち、再試行 2 回目の変換が落ちる）と `hold_failed` に届く（fixture で固定）。
- **静的な検査。** 旧 `not_reproduced` は `evidence_not_found` に改め、`measured` の evidence を取り込みの前に開いて文字列を照らす（命令は実行しない）。指定の無い hold は `unordered_hold`。どちらも検証の起動を使わず不合格に数える。
- **古い答えの取り込み。** probe の答えは持ち主が probe で、`init` では消せない。束の ID は run ごとに振り直すので、`applyAnswer` が判定の `key`（項目の中身の digest から決まる意図の鍵）を照らし、合わなければ不合格（`stale_answer`）に数える。
- **run の印。** `init` ごとに `run` の印を作り、束の ID の先頭に入れる。同じ入力で `init` し直しても、前の run の答え（key は同じ）を拾わない。
- **種類が変わった裁定の連続失敗。** モデルは hold の連続 2 回だけを数える（`Holds` は固定集合）。種類（`form`）が変わった裁定は連続失敗を 0 から数え直す（問いの 1 回落ち → 指定外の hold は、hold の 1 回目）。変換した裁定（`conv`）は 1 回で止まるので影響しない。
- **落ちた決定・要素。** 書き直さず、裁定で覆す（`supersedes` か `about.decision`・`about.element`）。覆う裁定が無い結果は `ingest` が拒む。
- **照合の連鎖。** 束に載せた `resolutions_digest`・`decisions_digest` が `absorb` の時点の台帳と違えば取り込まない。決定・flow の要素の項目は digest で今の内容と照らし、変わっていれば検証前に戻す（flow の `rewritten` と同じ事実を、settle の側で digest から導く）。
- **入力のファイル。** `init` の入力は `stateDir` の中を拒む。`ingest --result` は拒まない（`begin` が返す `result` が `stateDir` の中なので、triage・flow と同じ）。probe にかける写しは `<stateDir>/settle/` の下に書き、`readable_files` で指す（前提 6）。
- **配置。** `.agents/skills/settle/` に実体、`.claude/skills/settle` に symlink。`LOOM_NAMES`・`surface.test.mjs` の KIND の一覧・`api.md` の登録の一覧に足した。


### S6b で分かったこと（settle と flow の結び）

- **前提 2 は崩れなかった。** S4 の fixture（出典の差し替え・判断の値と枝と case の追加・`obtain` の切り替え・要素の追加と削除）を、実際の裁定の形（`SETTLE_RESOLUTIONS` の `RS-n`。出典は `{decision: RS-n}`）で流した（`flow.test.mjs`、実際の契約で `tests/flow-cli.test.mjs`）。裁定の写しは flowFramer が `FLOW` を書き直す 1 つの書き込みで足り、`SETTLE_*` と `FLOW` を同じ書き込みで変える必要は無い。settle の契約は flow が書かない（テストで契約ファイルのバイトが変わらないことを確かめた）。検証に通っていない `RS-n` は出典に使えず `FLOW_SOURCE_UNKNOWN` になる。CLI のテストが置く裁定は settle の `resolutionProblems` を通る形（`tests/helpers/settle-seed.mjs` が照らす）。`flow.test.mjs` の純関数の fixture は欄を最小にした写しで、その照合は受けない。
- **回答は `answer`（S9）が足す欄。** settle の取り込みは問いの裁定が `answer` を持つのを拒む（`resolutionProblems` の `question` の `never`）。`SETTLE_RESOLUTIONS` のスキーマには `answer` があり、flow は回答が書かれた後の形（`ruling: question` と `answer`）を読む。回答を書く `answer` コマンドを足す S9 は、この形で書く（flow の `reframe` の入力はそれ）。S6b の時点では、回答つきの裁定は fixture が直接置くだけで、本物の run には現れない。
- **何を写すかは flow が数える。** 反映の対象は、検証に通った裁定で閉じた未決を出典か `constraints` に持つ要素（`left`・`constraint`）、覆された決定・落ちた決定を出典に持つ要素（`stale`）、検証に落ちた要素（`verdicts`: 直し方を決めた裁定あり、`redo`: 無し）、回答を持つ問いの裁定で、まだ写していないもの（`answers`）。`checkFlow` は閉じた未決が残る出典を検出しない（未決は実在する）ので、静的に数える `reflectionOf` が要る。`SETTLE_STATUS.reflect` は S6a が空で書くだけで、誰も満たさない。S6b も満たさず、flow が `SETTLE_RESOLUTIONS` と `SETTLE_STATUS.items` から数える（settle の契約の形は変えていない）。S9 の `next` は、この欄を使わず flow の `begin`（再計数）を呼ぶか、欄を満たすか捨てるかを決める。
- **波は新しい遷移ではない。** complete の `flow` に対し、`begin` が `FLOW_STATUS.resolutions_digest` と今の `SETTLE_RESOLUTIONS.resolutions_digest` を比べ、違えば静的に数え直す（`Design.tla` の `Recount`）。指摘も反映も無ければ digest を記録して complete のまま。あれば `flow` の波（`Flow`）に入る。新しいコマンドは足さず、`begin` が再入する。波の中の検査落ちの直しは `check_rework` を波ごとに 0 から数える。
- **波は写し終えるまで閉じない。** `checkFlow` は、閉じた未決が出典に残る版も、覆された決定を出典に持つ版も数えない（未決・決定は実在する）。そのまま閉じると、反映が失われたまま `resolutions_digest` が一致し、次の再計数でも拾われない。旧 `doc_check flow` の `open_only`・`stale_refs`・`failed_current` に当たる行を、波の中の `check` が `FLOW_REFLECT_LEFT`（`framer_only`）として数える。直しの回数に数え、上限（3 回）で `needs_input`（`check_rework`）。`reflectionOf` の行のフィールド名は、呼び出し元を指すと読まれない `rulings`（その箇所を決めた裁定の ID）にした。
- **未決を閉じる裁定。** 検証に通った裁定のうち、値を決めたものだけ。回答待ちの問い（`answer` の無い `question`）と保持規則（`hold`）は、検証に通っても出典・未決を閉じるもの・覆す側のどれにもならない（決まっていない値が決まった顔で flow に入る。旧 `flow-framer.md` と旧 `prd-spec.js` の「回答待ちの問いでも保持規則でもない」と同じ線）。settle が `question` で止まっている間は、再計数は波を起こさない。
- **purpose は 2 つ。** `reflect`（裁定を写す）と `reframe`（`reflect` に加えて、回答で組み直す）。`reframe` は未反映の回答（`FLOW_STATUS.reflected` に無い問いの裁定）があるときだけ。波の中の検査落ちは `rework`。`FLOW_STATUS` に任意の `reflected` を足し、`phase` に `reflect`・`reframe` を足した（flow の契約。settle の契約は変えていない）。
- **lint の範囲。** 検証に通った要素（item が `verified` で、検証した版の digest が今の版と同じ）を外す。flow が書き換えた要素は settle が同期するまで古い digest を持つので範囲に戻る。`elementDigests`（flow）と `digestOf`（settle）は同じ値（`tests/flow-cli.test.mjs` で固定）。
- **`rewritten` は波の中で積む。** 波の中で検査落ちを挟んでも、書き換えた要素の記録が消えないよう、前の記録との和集合にする（lint の差し戻しが閉じなかったときは前の記録を残す）。
- **先例。** triage の先例の読み出しに過去の `SETTLE_RESOLUTIONS` を足した（`kind: resolution`）。検証の合否は見ずに全部並べる（旧 `precedent.py` と同じ。選ぶのは intake）。利用者の回答に由来する裁定（回答を持つ裁定・`answered_by`）だけ `source: input`、ほかは `source` を付けない。intake は `source: input` の行だけを先例に使う。`topicOf` は settle から import せず（INV-1）、同じ意味を写した。

### S7 で分かったこと（draft）

- **範囲（依頼者の決定）。** 1 つの PR で進め、S9 との境界は「検査と導出だけ」。draft は CLI（`init`・`begin`・`ingest`・`check`・`tree-digest`・`mark-audited`・`rework`）と writer の指示（`agents/writer.md`）、`DRAFT_STATUS` の登録を持つ。保存の CLI（`put`）、INDEX と `report` の md の描画、`formal-model` の写しは S9 に残す。
- **入口。** `init` は triage・flow・settle が complete で、`FLOW_STATUS.resolutions_digest` が今の `SETTLE_RESOLUTIONS` の digest と一致するときだけ受ける（違えば flow の再計数が先）。文書のキーは `plan.docs` にあり、固定の文書は `TRIAGE_STATUS.fixed_sha` と sha が一致すること。入力は stateDir の外（`rejectInside`）。既存文書は repo の path にあるまま読み（P5）、隣の `.tbd.json` を meta の `tbd` に写す。`entry_digest`（旧 `resetEntry` の項目ごとの指紋、`itemDigests`）と `open_tbd`・`new_tbd` は draft の `init` が `DRAFT_STATUS` に書く。`TRIAGE_STATUS` の同名の欄は形を変えず、null・空のまま残す（前段の契約の形を変えない）。
- **波。** `TRIAGE` の `units` の `depends_on` から波を組む（`wavesOf`。知らない依存先と循環は拒む）。`begin` が今の波の writer の入力（根拠の写しは自分の台帳の `ctx/`、組み立て済みの `check`・`tree_digest` のコマンド）を返し、`ingest` が単位ごとの返り値（`unit`・`changed_items`・`resolutions_digest`）と meta を照らして取り込む。最後の波を取り込むと `phase` を `audit`、`runs` を +1 にし、件数・`tree_digest`・`stray`・`undeclared` を書く（`Reference.tla` の `Draft`）。
- **`tree_digest`・`audited_digest`。** 木の digest は `docs/` の文書形の名前の本文と meta の全部から作る（meta の trace の変更も入る）。`mark-audited` は今の木が `tree_digest` と同じときだけ `audited_digest` を書く（Env の audit の出口の `audited ∪ {treeDigest}`）。保存（S9）は `tree_digest = audited_digest` のときだけ受ける。
- **stray と undeclared。** `stray` は plan のキーから導いた名前（`<kind>-<topic>.md`・`.meta.json`・`.tbd.json`）の外のファイル。P5 で文書を repo の path に書く形にし、木は plan のキーの文書だけを読むので、`stray` は常に空（契約の欄だけが残る）。`undeclared` は監査した木からの項目の差のうち writer が申告しなかったもので、監査した木があるとき（改稿の周）だけ数え、周をまたいで積む（[S10 で分かったこと](#s10-で分かったことretro)）。
- **MEDIUM 5（PR #352）。** draft の分は解消した: 差し戻しを受ける `rework`（`--unit`・`--cause` か `--file`）を足した。受けるのは `audit` の段だけ（モデルの差し戻しは retro の後。書く段の途中の差し戻しはモデルに無いので足さない）。単位は TRIAGE の ID か文書の単位の名前 `<kind>-<topic>` で受け、差し戻した単位だけで波を組み直す。loom-core の子の一覧（起動数・停止・差し戻しの行き先）を draft へ広げる配線は S9。
- **`ST-*`・`FLOW_UNKNOWN_REF`・`FLOW_UNATTACHED`。** 旧 `doc_check.mjs` の純粋な部分を `scripts/doc-checks.mjs` に写した（旧は S12 まで凍結し、照合のテストは置かない）。文面と注記が指す旧 references の名前は `doc-principles/<新名>.md` に直した。flow の trace の参照の検査 2 つは draft が文書を読むときに走らせる。prd-graph の wrapper は draft の `scripts/` に置き、crate は loom のものを使う。
- **品質チェックリスト #7・#9・S1 は audit の観点にする（静的な検査にしない）。** 理由: (1) 章の名前は固定の見出しの照合に向かない。`doc-structure.md` §7 の分割では、持たない章を「対象外」と 1 行で書く。(2) 案件ごとに条件付きの章があり、見出しの有無だけでは欠けと対象外を分けられない。(3) 検証方法（S1）は判断として選んだ方法を書くもので、機械で決める決定表が無い。いずれも audit の cross-doc の「必須の欠け」「紐付けの意味」で見る（S8）。
- **固定かどうかの正本と、根拠にしない決定。** 文書が固定かどうかは `plan.docs` の `fixed` が決め、meta の `fixed`（writer が書ける）は検査に使わない。食い違いは `ingest` が拒み、`check` が返す。根拠にしない決定（writer の `invalid_decisions`、写しの検査と prd-graph が外す決定）は、覆された決定と検証に落ちた決定の和（旧 `invalidIds` と同じ。落ちた決定は `about.decision` だけで覆われ `supersedes` に出ないことがある）。覆す側は検証に通り値を決めた裁定だけ（flow の `usableOf` と同じ線）で、draft の中では `standingOf` 1 か所が持つ（PR #389 のレビュー）。
- **writer の役の契約。** 旧 `agents/writer.md`、`schemas/agent-contracts.md` の §writer・「共通の約束」・「現物と既存実装の扱い」、`schemas/role-map.md` の writer の行の理由を `agents/writer.md` に移した。参照先は `doc-principles/` の名前。改稿の手順の「改稿前の digest と比べる」は、`begin` が文書ごとに `base_digest`（前の周の `DRAFT_STATUS.docs[].digest`）を渡して保った。
- **S9 に残すもの。** 保存（`put`）・INDEX・`report` の md、`formal-model`、`no_progress`、loom の `pending_rework` から `rework` への配線、loom-core の子の一覧。writer が固定の文書を書き換えたことの機械の検出（今は `fixed` の文書を件数から外すだけで、writer.md の指示で禁じる）。`sync-bp-criteria` は S12。


### S8 で分かったこと（audit）

- **形（依頼者の決定 (A)、2026-12-14）。** 文書の観点は audit が持つ固定の束 `audit/references/doc-lenses.json` の 3 観点（`D1` implementer・`D2` grounding・`D3` cross-doc）にし、`--lenses` の束に共通の規則 `rules`（使える層と規則の文）を足す。理由になった現物の事実は 4 つ。(1) ファイルの段の担当は単位だけを渡され、`--context` の単位を渡されなかった（`audit-cli.mjs` の `cmdClaim` の file の分岐）。(2) 全文レビューは全ての単位と context を読むが観点を受けない（`cmdQuery` の全文レビューの分岐。ヒントも渡らない）。(3) 標準観点 `S1` は常に足され、指摘の `layer` は `AUDIT_LAYERS` のどれでも受けていた（`findingFieldProblems`）。上の層（方針・要求）の確定指摘は `decide` が `needs_input` にする。(4) 決定 7 で `AUDIT_FINDING` に route・direction・item・cause・blocking を足さない。だから層の付け方と指摘しないものは、指摘の欄でなく、束の規則としてファイルの段・全文レビュー・probe の全ての読み手へ配り、使える層はファイルの段と全文レビューの submit が静的に拒み、probe の取り込みでは外の層を使わない（下の HIGH の直し）。担当には context を参照として渡す。`AUDIT_FINDING`・`AUDIT_STATUS`・`PROBE_QUERY` のスキーマは変えていない。
- **`--lenses` は 1 つの形にした。** `{ lenses, rules? }` だけを受け、観点の配列だけの旧い形は拒む。旧い形を書いていたのは audit のテストのほかに loom の `loom-cli.mjs` の audit の段（`lenses-<段>.json`）で、同じ PR で新しい形に直した。`rules` は台帳の `lens_rules` に持ち、`frame_sig`・観点の指紋・全文レビューの `sig` に入れる。単位の読みの版には context の単位の hash も入れ、context か規則が変われば読み直す。詳細は `audit/references/design.md` の「観点の束」「文書の観点」。
- **使わない層は `rules.layers` が持つ。** `rules.text` は probe の手引きにも足されるので、手引きに使わない層の名前を出さないよう、文には書かずに `rules.layers` だけで外した。`rules.layers` = 方針・要求・実装で、方式設計・詳細設計は束から外した（上の「文書監査での layer の付け方」のとおり）。
- **前提 20 は欠陥だった。** `--lenses` で unit_verify の欠陥のあと計画役の提出が落ち続けると、止めるのは `max_agents_total` だけだった。`needPlan` が偽なので `decide` の `attempts:plan` が効かず、計画が既にあるので `plan_skipped` も立たない。落ちた担当は 1 呼び出しの中で次の波として起こし直され、計画役の返り値はあるので `fail_streak` も進まない。直す前の fixture では、既定の上限で計画役が 599 体まで起動した。直し方: 計画が既にある（再計画）ときは、`needPlan` によらず計画の落ちが試行の上限に達したら `needs_input`（`attempts:plan` を再利用し、`answer` で試行を戻す）。初回の計画で `--lenses` があるときの `plan_skipped` は変えない。直した後は計画役 2 体で止まる（`lenses.test.mjs` の前提 20）。
- **品質チェックリスト #11 も cross-doc の必須の欠けに入れた。** #7・#9・S1（[S7 で分かったこと](#s7-で分かったことdraft)）に加え、#11（改修の案件で保持すべき既存の挙動の明示）も `D3` の「必須の欠け」に置いた。どれも観点の `procedure` の文で、静的な検査にはしない。
- **排他は観点の「見ないもの」だけが持つ。** 旧の「観点の守備範囲（排他）」の表は別に作らず、各観点の `procedure` の「見ないもの（どの観点が持つか）」に分けて書いた。読み手に届くのは `procedure` だけなので、別の表は届かず、2 か所が離れる。計画役が足す観点と `S1` は排他の外で全体を見る（限界）。
- **probe の答えは層を理由に拒まない（独立検証の HIGH）。** probe は答えを出し直す経路を持たないので、層で拒むと `next` が同じ答えを取り込もうとして落ち続ける（`rules` の無い run でも、判定の層が自由文なら落ちる退行になる）。そこで、判定の `layer`・`confirm.layer`・`added_findings` の `layer` が使える層の外なら、その値を使わない。指摘が自分の層を持てばその層だけで決め、判定・confirm の層に下りるのは指摘の層が無い静的な指摘だけ（外の層を判定の層に置き換えると、別の層、たとえば上の層で確定しうる。再検証の MEDIUM）。指摘の層が決まらなければ確定にせず、参照に理由「使える層の外」で開示する。群の層が外なら群を取り込まず出来事に残し、その鍵は束ねない扱いにして群の問いを出し直さない。ファイルの段と全文レビューの submit は出し直しの経路があるので、今までどおり拒む。あわせて、受け入れた計画で計画の試行を 0 に戻し（初回の落ちが再計画の上限を食わない）、全文レビューの sig にも context の hash を入れた。
- **readers と出典の食い違いは残した。** `doc-lenses.json` の出典と doc-principles の front matter の `readers` は一致しない: `doc-structure` と `req-writing` は `D3`（cross-doc）の出典だが `readers` に `audit:cross-doc` が無い。`doc-kinds` §10 は `D2`（grounding）の出典に足した。`readers` は原則を読む役の索引で、ファイルの段の読み手は原則の本文を読まない（`procedure` が自己完結）ので、`readers` は変えていない。
- **S9 に残すもの: author が triage の計画を context に渡す。** `D3` の境界の抜け（計画の関心事）と必須カテゴリ（計画の `required_categories`）は、計画が context にあるときだけ見る（無ければ見ず、見なかった旨を notes に書く）。mode `author` が audit を呼ぶとき、triage の計画を `--context` に渡す必要がある。渡さなければこの 2 つは誰も見ない。
- **PR #352 の MEDIUM 6 件はどれも S8 にかからない。** 1（tightness）・4（`I4_GatesBounded`）は形式モデル、2 は S6 で解消、3・5 は S9、6 は S4 で解消済み。
- **典型の audit の起動数（実測）。** alias の無い 1 文書で、Workflow 1 回（計画役・観点の検証役・全文レビュー・読む役の 4 体）と probe 1 束（global が群も束ねる）。alias があれば probe は 2 束（[未確認の前提](#未確認の前提)の 19・21）。#345 の経路（役が claim せずに返る）は流していない。
- **観点ごとのモデルの品質は fixture では測れない。** 観点ごとのモデルの差は付けず（`roles.json` の役のモデル）、文書の品質への影響は S11 の実測で見る。足りなければ「利用者に聞くこと」に上げる。

### S8b で分かったこと

- **決定 15 を改めた（依頼者の決定、2026-12-14）。** 前の版の「author は triage → goal から始まり、`init` は `--goal` を要さず、goal を `decide` の固定の段から外す」は記録の誤りで、全 mode が goal から始まり、author は goal → triage にした。理由は 3 つ。(1) 目標が無いと triage は論点を絞る基準を持たない（今の intake は依頼文・固定の前提・先例・既定だけで仕分ける）。(2) intake が案件の要求そのものを扱うと goal の責務と重なる。(3) 他の 4 mode は goal → 設計で、author だけ逆にする理由は旧 prd-spec の段 1 の形しか無い。帰結として、`--goal` の任意化・台帳の検査（`validateLedger`）の緩和・goal の段の `needs_input` は行わない。未確認の前提 27 の後半は S8b に要らなくなり、S9 の始めに決める。
- **コードの変更は 2 つ。** (1) triage の CLI が intake の起動を `agents_total` に数える。`next` が intake の手を返すと起動を開いた印を立て、印があるときの `ingest` だけを intake 1 体として数えて印を消す（拒否・検査落ち・complete のどの経路でも同じ）。拒否のあと直した結果を `next` 無しで流し直しても数えず、`init` のやり直しは `agents_total` を引き継いで印を消す。S3 の triage は `agents_total` を 0 に置くだけで数えていなかった（loom が読むだけでは合計に入らない。PR #398 のレビューで分かった）。最初に考えた「`ingest` ごとに 1」は、流し直しを二重に数え、`init` のやり直しで 0 に戻っていたので改めた。限界: `next` で開いたまま `ingest` されない起動（intake が結果を書かずに終わる）は数えない。[起動数](#起動数)の表の `triage` 1 + `R` は通常の流れの数で、拒否された起動は呼ぶ側の誤りとして式の外で数える。(2) loom の `readSnapshot` に `TRIAGE_STATUS` を足し、`totalAgents` に入れた。子の停止の一覧（childHalts の `CHILD_LIST`）には入れない。停止の伝播は author を足す S9 で、`flow`・`settle`・`draft` の起動数（PR #352 の MEDIUM 5）も S9。`readSnapshot` は mode に依らず `out/triage/status.json` を読むので、スキーマに合わない triage の status が stateDir にあると create・update・review の `next` も `readContract` の拒否で止まる。今は triage を呼ぶ mode が無く、同じ stateDir で triage を別に流したときだけ起き、mode で読み分けるかは author を足す S9 で決める。
- **triage は goal の入力を書かない。** 前の版の[目標の契約](#目標の契約goal)は「`triage` が `goal/` に request・decisions・goal.md を書く」としていたが、S3 の triage（`.agents/skills/triage/`）は goal.md も goal の入力も書かない（scripts と `agents/intake.md` に goal の語が無い）。決定を改めたので、この記述は誤りとして消した。triage に goal の契約を読ませる変更（intake の仕分けの順序、SKILL.md の description の「loom の mode author が並びの先頭で呼ぶ」）は S9。
- **goal の問いは openHuman で止まらない（PR #352 の MEDIUM 3）。** 前の版は「`O<n>` は loom の人間判断（`openHuman`）として止まる」としていたが、実際は goal が `needs_input` で止まり、loom の子の停止（`decide` の 4、childHalts）が `halted_skill` と `questions` として返す。[目標の契約](#目標の契約goal)と `MAX_GATES` の行を直した。
- **plan mode の計画は goal の引用元にならない。** plan mode（Claude Code 等）の計画は `--input` として渡り、goal と design の方式設計の役が読む。goal の項目の引用元にはならない（goal の SKILL.md の `--context` は path の照合にだけ使う）。S8b では変えない。
- **形式モデルの前段の順序。** `tests/formal/prd-spec-split/Design.tla` は前段を `GoalRun` → `Triage` → `Flow0` の順で持つ（[検証](#検証)）。前段の各段の起動数は段ごとに閉じており（goal 1、`triage`・初稿の `flow` は各 1 + 検査落ちの再起動 `R` 以下）、和は順序に依らない。


### S10 で分かったこと（retro）

- **規則は R2・R4・R5（依頼者の決定、2026-12-14）。** R1（blocking を残して終わる）は、新の指摘に blocking が無く（決定 7）、指摘を残して周の上限に達した run は loom が `needs_input` で止まるので R2 に含まれる。R3（裁定漏れ）は、`settle` の `ingest` が裁定の無い open を拒む（`settle-cli.mjs` の `ingestList`）ので、漏れた結果は取り込まれず、漏れたまま契約に残る状態が無い。R6（開いた TBD）は、旧の規則表自身が正常経路でもあると書いており、徴候でない。R2 は `LOOM_STATUS.stopped.stop` が complete 以外（blocked・limit・needs_input）で当たる。新しい status の欄は足していない。
- **前提 25 の結果。** 名前（`status`・`integrity_count`・`undeclared_count`）は変えずに済んだ。出どころは `LOOM_STATUS`・`DRAFT_STATUS`・`SETTLE_STATUS` で、表は `telemetry.mjs` の `SOURCES`。`tests/retro-telemetry-fields.test.mjs` が、`RULES` の欄が `SOURCES` の鍵にあること、`SOURCES` の各 path が `REGISTRY` の schema で配列をまたいで辿れること、`how` が `length` なら辿った先が配列であることを静的に照らす。
- **前提 17 はテストで固定した。** retro の `flow.test.mjs` の「前提の確認は 2 回の差し戻しの後に 1 回だけ」の 3 件（holds・refuted・判定できない）が、同じ retro の中で同じ原因の鍵の前提の問いを 2 度出さないことを固定する。
- **`integrity` を書くのは今 `draft` だけ。** 中身は writer の読んだ `resolutions_digest` の食い違い。`FLOW_STATUS` に `integrity` の欄は無く、`settle` は `init` で空を置くだけ。[周の外の状態の持ち主](#周の外の状態の持ち主)と[照合の連鎖](#照合の連鎖)の記述を現物に合わせて直した。
- **記録は 1 run 1 件。** `record` は stateDir の今の契約を写す。旧の leg ごとの記録と合算は、契約の値が再開をまたいで累積するので二重に数える。止まっていない loom は記録しない。起動数は `LOOM_STATUS.agents_total`。token は記録に持たず、`usage` が transcript から出す。tool call の数は持たない。
- **規則が読まない欄は記録に持たない（依頼者の方針: 要らないものは外す）。** 旧 `skill_telemetry.py` の `extract` と `record` の欄のうち、落としたのは `gate`・`terminal`・`question_count`・`holds_count`・`hold_drafts_count`・`open_tbd_count`（R6 を外したため）・`missed_count`・`notices_count`・`remaining_blocking_count`・`carried_blocking_count`・`pass_count`・`rerouted_count`・`skipped_count`・`total_tokens`・`total_tool_calls`・`run_id`・`source_file` で全部。`stop_reason` は規則が読まないが残した: R2 に当たった run の止まった理由を人が読むため。費用の対照は `agent_count` と `usage` の token で見る。
- **draft の `undeclared` を run を通じた和にした（依頼者の決定）。** S7 の draft は周ごとに上書きしていたので、1 回の記録では最後の周の申告漏れしか R5 に届かなかった。波を書き終えた時点で、前の値と今の周の申告漏れの和（文書ごとに項目の和集合）を書く。初稿の周は前の値を残す。欄と形は変えていない。旧も周をまたいで和を取っていた（`prd-spec.js:3172-3173`）。
- **S9 へ渡す前提（2 つ）。** (a) R4・R5 の積み上げは draft の `init` で空に戻るので、1 つの run で draft の `init` は 1 回だけであること。goal・human へ戻って上流をやり直すときに draft を `init` し直すかは S9 の並びで決める。(b) `mark-audited` を経ずに `rework` すると、次の周の申告漏れを前の前の監査した木と比べ、申告済みの変更を漏れに数えうる（積むので run の終わりまで残る）。CLI は順を強制していないので、S9 の並びで `mark-audited` → `rework` の順を守る。
- **対象の名前は `author`。** 在庫の置き場と環境変数（`SKILL_TELEMETRY_DIR`・`SKILL_KAIZEN_DIR`）は旧と同じ。旧の在庫は形が違うので読まない。
- **usage。** 母集団の鍵は stateDir の絶対パス（旧は W）。指摘は `AUDIT_STATUS` の phase ごとに、確定の件数・layer ごとの件数・`verdict_counts`・`saturation` を出す。旧の blocking と当たった項目の列は外した（[変わる振る舞い](#変わる振る舞い)の 16）。出力は常に JSON。
- **旧の写しは S12 まで凍結（依頼者の決定）。** 旧の 3 本との照合のテストは置かない。置き場は公開済みの retro（plugin loom）の `scripts/` と `references/telemetry.md`。

## 未確認の前提

| # | 前提 | 確かめ方 |
|---|---|---|
| 1 | `settle`・`flow` の波に分けても、`resolveCycle`・`ruleAndVerify` の 1105–2358 行の共有部を、状態を持ち越さずに割れること | S6a で確かめた（[S6a で分かったこと](#s6a-で分かったことsettle)）: 持ち越す状態は全て契約の欄（`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`）に行き先があり、波の間を `next` がつなぐ設計は見直さない |
| 2 | 回答を当てる 3a・3a' の flow.json の書き込みを、`flow` の flowFramer の反映の仕事で全て賄えること | S4 で確かめた（部分。下の「S4 で分かったこと」）: 出典の差し替え・判断の値と枝と case の追加・`obtain` の切り替え・要素の追加と削除は、flowFramer が `flow` の結果を書き直す 1 つの書き込みで賄える（`flow.test.mjs` の前提 2(a)〜(d)。CLI の流れは前段の契約を置くので `tests/flow-cli.test.mjs`（INV-1））。resolver が `SETTLE_*` と `FLOW` を同じ書き込みで変える必要は見つからなかった。S6b で確かめた（実際の裁定の形 `RS-n` で同じ fixture を流した。[S6b で分かったこと](#s6b-で分かったことsettle-と-flow-の結び)）。崩れなかった |
| 4 | 文書監査の `layer` の付け方で audit の停止が過剰に起きないこと | S8 で確かめた（部分。[S8 で分かったこと](#s8-で分かったことaudit)）: 固定の文書の観点（`doc-lenses.json`）の run で、`layer` 実装の確定指摘は止めずに `complete`、要求の確定指摘だけが `needs_input` で止まる。使える層の外（方式設計・詳細設計）の指摘はファイルの段と全文レビューの submit が拒み、probe の答えの外の層は使わずに参照（理由「使える層の外」）へ回し、probe の手引きは使える層だけを並べる（`lenses.test.mjs`）。読み手が層を正しく付けるかは fixture では測れず、S11 の実測に残す |
| 6 | probe の問いの `units`・`readable_files` が、問いを書いたスキル自身の `stateDir` のファイルを指して読めること | S5 で確かめた（[S5 で分かったこと](#s5-で分かったことprobe)）: `readable_files[].file` の絶対 path をそのまま開くので、`<stateDir>/settle/` の写しを指して読める。probe に path の制約は無い |
| 7 | `loom:goal` が repo のファイルでない作成対象（まだ無い文書）の依頼を受理すること | P5（旧 S9）の fixture |
| 8 | `O-T`・`O-F` の接頭辞が、保存する文書に ID として出ないこと | S3 で確かめた（部分）: 保存する文書の側（`plugins/loom/references/doc-principles/`）には `O-T`・`O-F` の ID が出ない（grep 0 件）。保存形（INDEX・文書本体）を作る draft の側は S7 で確かめた: 項目 ID・参照・TBD の抽出（`ID_IN_TEXT`・`TBD_ID_IN_TEXT`）は `O-` を拾わず、本文に `O-T1`・`O-F1` を書いても項目・参照・snapshot の key にならず、`LINT-OPEN-ID-` の lint だけが出る（`draft.test.mjs`）。INDEX は S9。triage の CLI は、intake が書く `O-T<数字>` を検査する（採番は intake、接頭辞の検査は CLI） |
| 9 | `prd-and-spec.md`（595 行）が 1 ファイル 1 原則に収まるか、節で割る必要があるか | S2 で確かめ済み: 1 ファイルのまま割らない（[原則の単位](#原則の単位)。節単位に読まれ、節の番号が 50 行余りで引かれる）。節ごとの読む役の表を足した |
| 10 | 各 python テストの内訳（1 ファイルに複数のモードの検査が混ざる可能性） | 各 S の始めにテスト関数を分類する |
| 11 | `agents/*.md` の本文と `evals/*.json` の中身（見出しと検証の節しか読んでいない） | 各 S の始めに読む |
| 12 | 起動数の実測値。特に 1 周の resolver の 1 体で未裁定の全項目を処理できる大きさ | S11 |
| 13 | 作業ディレクトリが repo の外のとき、audit の単位キー（`path.relative(L.repo, abs)`。`audit-cli.mjs` の `currentAssets`）が `../` を含んでも検査が通ること | S8 で確かめた: 単位キーが `../outside/spec.md` の対象で、ファイルの段・probe・`complete` まで通り、確定指摘の `paths` も同じキーを持つ（`flow.test.mjs` の前提 13）。崩れなかった |
| 14 | `prd-spec.js` の 1105–1487・1640–1975・2060–2358 のうち、`independentFlow`・`frameFlow` 内部・`checkQuestions`・`answersUnchecked` の本文は表の行き先が関数名と呼び出し点からの推定。`lintOnce` は 1896–1932 を読んだ | S6a で settle の分を読んだ（[S6a で分かったこと](#s6a-で分かったことsettle)）。`answersUnchecked`・`checkQuestions` は質問の導出と `answer` の側で S9 に、`independentFlow`・`frameFlow` 内部は S6b で読んだ（旧 `frameFlow` の反映の分類 left・constraint・verdicts・stale・redo と、回答での組み直しを `reflectionOf` と `reflect`・`reframe` に移した。found（audit の指摘）は audit の指摘を flow が読まない設計なので移していない） |
| 15 | 連続失敗 2 回で hold・変換へ進める規則が、旧の「rework 1 回 → rehold → convert」の失敗の数え方（rework が 1 回の直し、rehold が 2 回目）と同じ停止点になること | S6a で旧の関数と並べて数えた: hold・問い・裁定が落ち続ける経路は同じ停止点（理由だけが違う）。**変換先が hold の経路だけ、新は 1 回早く止まる**（依頼者の決定: 設計の表どおり、変換した裁定が落ちたら 1 回で `converted_failed`。旧は変換後の hold をもう 1 回書き直させていた）。「変わる振る舞い」の 26 に書いた |
| 16 | 検証不能の指摘の一覧を報告に出すのに、`AUDIT_STATUS` の指摘が `paths`・`layer` を持ち、検証不能の一覧を読めること | S8 で確かめた: `AUDIT_STATUS.findings.unverifiable` が検証不能の一覧で、各指摘は `paths`（配列）・`layer`・`dropped` を持つ（`audit-core.mjs` の `dedupeFindings`、`contracts.mjs` の `AUDIT_FINDING`）。答えた後も一覧から消えない（`flow.test.mjs` の完了の条件 (b)） |
| 17 | retro の前提確認の probe が、同じ原因の鍵で 2 回差し戻した後に限り、1 回の retro につき高々 1 回であること（起動数の式の前提）。`retro-cli.mjs:106-113`・`retro-core.mjs:297-310` を読んで確かめた | S10 で確かめた（[S10 で分かったこと](#s10-で分かったことretro)）: retro の `flow.test.mjs` の「前提の確認は 2 回の差し戻しの後に 1 回だけ」の 3 件（holds・refuted・判定できない）が、答えを取り込んだ後の同じ原因の鍵の出来事で前提を問い直さないことを固定する |
| 18 | 検証不能の指摘に利用者が答えたあと、止まった audit の CLI の `answer` と loom の `next`（同じ `stateDir`）で、audit が続けて `needs_input` が消えること。`audit-core.mjs` の `decide` の `!answered.has` で答え済みとして `complete` へ進む想定 | S8 で audit の分を確かめた: 検証不能の指摘 1 件で `needs_input` に止まり、その id に `answer` を流すと、同じ `stateDir` の `next` が `complete` を返す（`flow.test.mjs` の完了の条件 (b)）。loom の `next` からの戻りは P5（旧 S9）の fixture |
| 19 | 起動数の式の値（最悪 128。`R` = 3、`Sa` = 33、`SC` = 2、`C` = 2）。TLC が最大に届くと確かめたのは 4 つの小さい構成（`tight-front` 13・`tight-settle` 18・`tight-combined` 17・`tight-premise` 18）で、実値は式の外挿。`Sa` の内訳（plan 6・unit_verify 4・全文レビュー 2・file 2`K`・probe 4・進みの無い呼び出し 13 + 2`K`）は実物を読んで導いたが、実行して数えていない。probe の 4（alias 1・global 2・group 1）は最も確かめが浅い | S8 で典型の経路を数えた（[S8 で分かったこと](#s8-で分かったことaudit)）: alias の無い 1 文書で、Workflow 1 回（plan・unit_verify・全文レビュー・file の 4 体が 1 回の呼び出しの波として連なる）と probe 1 束（global が群も束ねる）。alias があれば probe は 2 束（alias・global。`flow.test.mjs` の名寄せの fixture）。どちらも典型の経路で、最悪の値（式の外挿）は S11 の実測 |
| 20 | unit_verify の欠陥を受けて計画をやり直すとき、`--lenses`（`needPlan` が偽）だと計画の落ちを数える上限（`audit-core.mjs` の `decide` の `attempts:plan`）が効かず、落ちの連続の上限が `max_agents_total` = 600 だけの可能性。`--lenses` でも最初の計画の落ちは 2 回までで `plan_skipped` になる（`audit-cli.mjs` の `advance`）が、skip の後は `planWanted` が偽で効かない。author は排他の観点を `--lenses` で渡す設計（上の差分の表）なので、これは通常の経路。上界でないので式に入れていない（C3 の判断）。audit の欠陥の疑い | S8 で欠陥を確かめ、audit 側で直した（[S8 で分かったこと](#s8-で分かったことaudit)）: 計画が既にあるときは `--lenses` があっても、計画の落ちが試行の上限に達したら `needs_input`（`attempts:plan`）で止まる。fixture は `max_agents_total` = 60 で計画役が 2 体のうちに止まることを固定する（`lenses.test.mjs` の前提 20）。上界の外の経路ではなくなった |
| 21 | plan・unit_verify・全文レビューの段で、役が claim せずに返る経路。`ok` は返り値の有無で立ち（`audit-run.js` の `<wave-loop>`）、試行は claim があるときだけ増え（`audit-cli.mjs` の `closeWave`）、進みの判定は 'accepted'・'always' なので `fail_streak` が戻り（`calls.mjs:80,107`、`audit-cli.mjs` の `progressOf`）、止まるのは `max_agents_total` = 600 だけ。役への指示「claim が終了状態 2 で拒まれたら error を notes に書いて終える」（`audit-run.js` の `loop`）どおりの終わり方でも起きる。既存の audit の欠陥で、Issue #345（`--lenses` の有無によらない）。あわせて、probe の答えの検証に失敗して例外を投げる経路（`audit-cli.mjs` の `cmdNext`・`cmdImportProbe`）の起動数と、ファイルの段で他の役が提出する一方、担当を取らないまま返らない役がある経路の起動数も式に入れていない | 担当を取らずに返る経路は #345 で直した: `closeWave` が取らずに返った起動も試行に数え、plan・unit_verify は 2 体で `needs_input`、全文レビューは 2 体で失敗の開示に止まる。ファイルの段で一部の役だけが取らないときは、その役の単位の試行に数え、2 回で開示する（`unclaimed.test.mjs`）。取らずに返る経路は、どの段でも上界の外の経路ではなくなった。式に入れずに残るのは 2 つ。probe の答えの検証の例外の経路と、ファイルの段で他の役が提出する一方、担当を取らないまま返らない（throw した）役がある経路。後者の単位は試行に数えず読み直すので、起動数は `2K` を超え、残りの単位の数で決まる範囲まで増えうる |
| 22 | 止まった子からの再開で、数えた値（`runs`・周・`auditSteps`・`gates`・版）が台帳に持ち越されること。モデルは `StopReturnKeeps` で保つが、実物の loom の台帳が `settle` の周と audit の段数を持ち越すかは読んでいない | P5（旧 S9）の fixture。loom-playbook.md で回数は契約から導くので、持ち越しは導出の正しさに置き換わる |
| 24 | `report.md` の描画の持ち主（loom の報告か `draft` の `scripts/`）。loom は成果物を書かない（`loom.md:144`）ので、報告の md を repo へ置くのは `draft` | P5（旧 S9） |
| 25 | 旧 `AUTHOR_STATUS` の `integrity`・`missed`・`undeclared`・`gates`・`pass` を retro の選別（R1〜R5）が読む元を、各スキルの status に分けて retro が集められること。`goal_selector.py` の入力の名前を変えずに済むか | S10 で確かめた（[S10 で分かったこと](#s10-で分かったことretro)）: 名前（`status`・`integrity_count`・`undeclared_count`）は変えずに済んだ。出どころは `LOOM_STATUS`・`DRAFT_STATUS`・`SETTLE_STATUS` で、新しい status の欄は足していない。規則は R2・R4・R5 にし、`missed`・`gates`・`pass` は読まない。`tests/retro-telemetry-fields.test.mjs` が `RULES` の欄と `SOURCES` の鍵、`SOURCES` の path（配列をまたいで辿る）と登録簿の schema、`how` が `length` の欄が配列であることを静的に照らす |
| 26 | S9〜S11 の間、mode `author` を loom の `MODES` と description に載せずに、公開済みの loom を変えないで足せること | loom-playbook.md で要らなくなった（author は作らず、mode も P7 で消す） |
| 27 | author を mode と playbook のどちらとして扱うか、`decide` が並びを mode のモジュールへ委ねる範囲 | loom-playbook.md で要らなくなった（author は作らず、並びは playbook の data、段は共通の driver が回す。[共通の段](loom-playbook.md#共通の段)） |
| 28 | 4 スキル（`triage`・`flow`・`settle`・`draft`）を router の索引にどう載せるか。#341 以降、索引から外れる内部スキルは fm-run が挙げた `loom:fm-*` だけで（`tests/helpers/loom-entry.mjs` の `checkIndex`）、`disable-model-invocation: true` は router 以外の全スキルが持つ。playbook の行にするか、内部スキルの判定を fm- 以外へ広げるか | P10（旧 S12）の前に決め、P10 の更新対象に入れる。loom-playbook.md で、router の索引は playbook の data から導き、単体の依頼は今の単体の索引のまま扱う（[goal・todo・playbook](loom-playbook.md#goaltodoplaybook)）ので、4 スキルを単体の索引に載せるかの問いとして残る |

番号 3・5 は否定済みになり、下の表へ移した。23 は欠番（PR #352 の版で既に行が無く、元の前提と解消の根拠を辿れない。前の版は決定 15 で解消したとしていたが、決定 15 は改めた）。番号は変えない。27・28 は PR #352 のレビューで出た設計の未決。

### 否定済みの前提

読んで確かめ、設計に取り込んだ。

| 旧い前提 | 事実 | 設計の扱い |
|---|---|---|
| audit の 1 周の起動は 3 段で、`--lenses` を渡せば計画役と観点の検証役を飛ばせる | 計画の段は `--lenses` でも起動し、`unit_verify` の段・alias と global の probe があり、audit の中の周も `max_cycles` = 2 まで回る（`audit-core.mjs:19,817,1001-1004,1049-1068`） | [起動数](#起動数)の `Sa` を実物から数える |
| retro の probe は、層・原因の判断が要るときだけで、実装層の差し戻しでは起きない | 確定指摘は層によらず全て probe にかける（`retro-cli.mjs:116-130`） | 確定指摘の probe を 1 回と数える（[起動数](#起動数)） |
| retro の層の表に author の単位の行を足せる | retro に層の表は無く、行き先は単位の所属で決まる（`retro-core.mjs:349-355`） | retro は変えず、mode `author` の並びが `--units` に文書の単位を渡す（[差し戻し](#差し戻し)） |

## やらないこと

- 保存する文書の形（要求文書・仕様書・`.tbd.json`・INDEX）を変える。
- 旧形式を読む互換のコードを書く（旧 run の先例を読む移行コードも書かない）。
- 旧の項目ごとの逐次の再試行（rework 1 回 → rehold → convert → `fixFailed` → `verifyLeft` → `settleRound`）を、波に機械的に写す。
- audit の `AUDIT_FINDING` に route 系の欄や `item`・`cause` を足す。`routeRecurring` を残す。
- 上限に達して残ったものを全部 hold にして続ける。
- 4 つの内部スキルを利用者が直接呼ぶ入口にする。
- 目標の契約を `loom:goal` の外で作る。audit の goal の検証を迂回する。
- `formal-model` を fm-run に移す、または fm-run の対象を PRD・仕様書へ広げる。
- 原則をスキルにする。
- Issue #260・#268 を閉じる、または範囲を決める。
- ブラインド評価（#268 の 3）を分割の中で行う。
- 旧 `doc_check` を薄い層にして移行する。

## 利用者に聞くこと

無し。

過去に聞いた項目は、依頼者が 2026-12-09 に全て決めた（本文の決定 8〜15）。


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

| 欄 | 最初の代入の行 | 生む段 | 使う所 |
|---|---|---|--- |
| `units`・`covers`・`plan_sha256` | 2398–2400 | 1 | 2 以降の全段、`specOnly`・`writesSpec` |
| `fixed_sha`・`entry_digest`・`open_tbd`・`new_tbd` | 2324・2326・2329・2330 | 入口の `resetEntry` | 全段（固定の文書の照合） |
| `flow_digest` | 1888・1916・1926 | 2・3・3a・3b・6 | 3 以降の全段 |
| `about`・`passed`・`failed_ids`・`questions`・`holds`・`answered`・`superseded`・`missed`・`resolutions_sha256`・`deferred` | 1108・1118・1119・1111・1132・1318・1320・1322・1533・1323・2220 | 3・3a・3b・6・3a' | 3 以降、`finish` の返り値 |
| `gate`・`gates` | 2230・2228 | `needsAnswers` | 3a・3b・3a' |
| `reframed` | 2525 | 3b | 3a（`defersReflection`） |
| `docs`・`settled_written`・`revised`・`undeclared` | 2603・1141（2641・2729・2897）・2907・2901・2968 | 4・7・8 | 5〜8、`finish` |
| `audit`・`pending`・`tree_digest` | 2754・2781・2711・2755 | 5・8 | 6〜9 |
| `pass` | 2718 | 5・8 | 8 |
| `notices`・`integrity` | 1483・985 | 全段 | `finish`、`goal_selector` |
| `tx` | 3179 | loop | `restore`・`backup` の token |
