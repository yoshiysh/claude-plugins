# test の詳細設計（S6）

loom の S6（Issue #281）のうち、実装より先にテストを書く段を担うスキル `test` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル test」「S6 test と implement」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`rework`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `test_writer` 1 役（`sonnet` / `high` / `context_tokens: 1000000`） |
| `test-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'test-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`WRITE_SCHEMA`・`shapeProblems` と `test_writer` の手引き |
| `scripts/test-core.mjs` | 台帳を読み書きしない処理（`syncDesign`・`testsTodo`・`submitWrite`・`applyRework`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/test-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`hashFiles`・`outsideChanges` を使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract(stateDir, KIND.DESIGN)` のみを使う（INV-2・INV-3）。

## 処理の流れ

1. **設計契約の同期**: `init` と `next` の冒頭で `readContract(stateDir, KIND.DESIGN)` を読み、`code` 単位の一覧と各 `design_hash` を台帳に同期する。`design_hash` が変わった単位は `tests_for !== design_hash` となり自動で再テスト対象になる。
2. **波の開始と変更照合**: `next` で波を開くとき、全単位の所有ファイル（`paths`・`tests`・`test_uses`）の現在ハッシュを `ledger` の `hashFiles` で `P.before` に記録する。`submit` と `closeWave` では `ledger` の `outsideChanges(P.before, allowed)` で波内の担当 `tests` ファイル以外の変更を検知し、1 件でもあれば `write_outside` イベントを残して拒否（または波内の受理を無効化）する（`test_uses` は許可集合に入らないため波内で変更すると拒否される）。
3. **共有 fixture と指紋の確定**: `submit` で受理された単位の `tests_for = u.design_hash` と `tests_hash` を記録し、`closeWave` で波終了時の最新 `tests_hash` を取り直す（同波内の別担当が共有 fixture を更新しても次段の実装で誤検知しないため）。
4. **契約の出力**: `out/test/status.json`（`KIND.TEST_STATUS`）は `init`・`next`・`ingest`・`rework`・`answer`・`dismiss`・`config` のたびに書き出す。`claim` と `submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。
5. **差し戻し（`rework`）**: 指定された単位の `tests_for` を `null` に戻し、`rounds += 1`、`max_unit_rounds` 超過時は `needs_input` で止める。

## テストの検出力（#326）

loom.md「スキル test」の、検出力を確かめるテストを実装より先に書く判断の、書く役の細部（Issue #326）。流して確かめるのは verify で、その仕組みは [verify の詳細設計](../../verify/references/design.md#テストの検出力326) が持つ。どのファイルを `tests`・`test_uses` に置くか（1 ファイル 1 役割、補助と期待の変わらない既存のテストは `test_uses`、置き場所と名前）は、test の役が書ける `inputs.paths` を決める方式設計の役の規則で、[design の詳細設計](../../design/references/design.md#テストのファイルの置き方326) が持つ。test の役も scripts も何も実行しない（`test-cli.mjs` は子プロセスを起こさず、ファイルの hash を取るだけ）。

### 書く規則（`GUIDES.tests` の手引き）

- 単位の公開の入口に具体的な入力を与え、期待値は設計のケースと基準から決め、利用者が観測できるもの（返り値・誤りの種類・読み返せる状態・外への効果）を確かめる。内部の関数や呼び出しの順・途中のデータを確かめない。振る舞いを壊す編集で落ち、内部だけを変える編集では通るテストにするため（出典 `skills/principle-test-behavior-not-implementation/SKILL.md` の 2 つの編集）。
- 今の手引きの「まだ実装が無いので、テストが落ちるのは正しい」は消す。落ちるかを確かめるのは verify で、書く役が落ちることを前提に書くと、何も確かめないテストを書いても手引きに合ってしまう。代わりに「実装の前に落ち、実装の後に振る舞いを壊す変異で落ちることを、verify が固定した argv で確かめる」と書く。
- **内部だけの変更で通る側は、この役の判断に置く**（loom.md の取り込みの表）。上の 1 つ目の規則で書き、実行では確かめない。verify の「限界」で確かめていないものとして宣言する。
- テストの argv は test に渡さない。書くファイルの path は設計が決めて `inputs.paths` で届き、どの道具の書式で書くかは repo の既存のテストと設計から読めるため。

### 契約と差し戻し

- test の契約（`out/test/status.json`）は変えない。単位ごとの `tests_hash` の `{ path, hash }` が、verify が結果を読む鍵（path）と、流したテストが提出したテストと同じことを照らす指紋（hash）を兼ねる。
- 実装の前に通ったファイル、実装の前にテストの欠陥（`defect`）で落ちていたファイル、変異が生き残った単位は、verify の出来事から retro を経て、今の `rework`（`tests_for` を戻し `rounds` を足す）で戻ってくる。差し戻しの回数は今の `max_unit_rounds` で止まる。ファイルの置き方の誤りは設計の層として design へ戻る。test の `submit` は検出力を照らさない（何も実行しないので照らせない）。

### 負例のテスト

| 置き場 | ケース | 期待 |
|---|---|---|
| `scripts/flow.test.mjs` | `test_writer` の prompt | 上の観測できる振る舞いの規則と verify が確かめる文があり、「テストが落ちるのは正しい」が無い |

### 実装で変えるもの

`workflows/test-run.js` の `GUIDES.tests` と、上のテスト。`SKILL.md` の「位置づけ」に、書いたテストの検出力は verify が確かめることを 1 行足す。
