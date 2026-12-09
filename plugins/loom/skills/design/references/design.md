# design の詳細設計（S5）

loom の S5（Issue #280）のうち、方式設計・詳細設計とその照合・描画・差し戻しを担うスキル `design` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル design」「S5 design」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`rework`・`answer`・`dismiss`）・Workflow 呼び出し・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `architect`・`unit_designer` の 2 役 |
| `design-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'design-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、方式設計・詳細設計の照合（`checkArch`・`checkSpec`・`ARCH_INVARIANTS`・`LINK_PATTERN`・`VAGUE_WORDS`・`ARCH_SCHEMA`・`SPEC_SCHEMA`・`shapeProblems`）と 2 役の手引き |
| `scripts/design-core.mjs` | 台帳を読み書きしない処理（単位と契約の導出・`designHash`・`renderDesign`・`dependents`・`applyRework`・`submitArch`・`submitSpec`・`decide`・`designContractOf`・`statusOf`・`ledgerProblems`） |
| `scripts/design-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` だけで読み書きする |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通し・照合テスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約ファイル・描画ファイルは `openLedger` の口（`writeOwn`・`writeContract` 等）と `readContract` のみを使う（INV-2）。
- 現状検査の指摘は `--baseline <file>` で入力として受け、`audit` の status は読まない。下流（`test`・`implement`）を知らず、設計の指紋（`design_hash`）だけを公開する（INV-3）。

## 処理の流れ

1. **初期化（`init`）**: `readContract(stateDir, KIND.GOAL)` で目標契約を読み、存在しない場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒否する。`next` でも照合し、初期化時の目標の版と一致することを確かめる。目標・基準・制約・決定・入力ファイル・対象ファイル・任意の `--baseline <file>` を台帳に記録する。
2. **方式設計（`arch`）**: `architect` 1 体が単位一覧（`units`）・境界の約束（`contracts`）・写し（`copies`）・入力読了申告（`inputs_read`/`inputs_not_read`）・価値判断の質問（`questions`）を提出する。`shapeProblems(rep, ARCH_SCHEMA)` → `checkArch(rep, ctx)` → repo 上の既存ディレクトリ衝突・`inputs_read` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理する。
3. **詳細設計（`spec`）**: `need_design: true` の単位を `lineOf(roles, ['unit_designer'])` と `packUnitsTo` で束ね、`unit_designer` が担当ごとに 1 単位の詳細設計を提出する。`shapeProblems(rep, SPEC_SCHEMA)` → `checkSpec(rep, unit, { rowIds, readable })` → `premises` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理し、`design_hash` を更新する。
4. **描画と契約書出**: 方式設計・詳細設計の更新後、`renderDesign(L)` で `_architecture.md` と各 `<U>.md` を `H.writeOwn('docs/<file>', md)` へ書き出す。`out/design/status.json`（`KIND.DESIGN_STATUS`）は `init`・`ingest` と台帳を保存する各コマンドのたびに書き、`out/design/design.json`（`KIND.DESIGN`）は全単位の設計が完了した `complete` のときだけ書く。再設計や `rework` に戻ったときは古い `out/design/design.json` を `H.removeContract` で削除する。下流はディレクトリ走査ではなく `out/design/design.json` の `files` を正本として読む。
5. **差し戻し（`rework`）と `max_unit_rounds`**:
   - `--layer arch`（または `--file` で `arch: true`）: `L.need_arch = true`、`L.arch_rounds += 1`、`L.arch_causes` を記録。`arch_rounds > max_unit_rounds` なら `human`（`rounds:arch#<cycle>`）を積んで `needs_input` で止める。
   - `--layer unit --unit <id>`（または `--file` で `units: [...]`）: 該当単位と推移的依存元（`dependents(L, id)`）に `need_design = true`、`rounds += 1`、`causes` を記録。`rounds > max_unit_rounds` なら `human`（`rounds:<id>#<cycle>`）を積んで `needs_input` で止める。
   - `answer` / `dismiss` で `rounds:arch#<cycle>`・`rounds:<id>#<cycle>` を受けると該当カウンタを 0 に戻し、判断ログに記録する。

## テストのファイルの置き方（#326）

verify が、実装の前と変異の実行で、test の契約の `tests` のファイルを 1 つずつ写しに置いて結果を読むための、方式設計の役の規則（Issue #326。読み方は [verify の詳細設計](../../verify/references/design.md#テストの検出力326)）。`tests`・`test_uses` の path を決めるのは方式設計の役で、test の役は `inputs.paths`（`tests`）しか書けないので、規則はここに置く。

**`GUIDES.arch` に足す規則。** 今の「変更で落ちうる既存のテストは、それを tests か test_uses に持つ単位（持ち主）を決める」の行を、次の 4 つに置き換える。

| 規則 | 理由 |
|---|---|
| `T`（`tests` のうち、どの単位の `test_uses` にも無いもの）に入るのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、#327 の固定のファイル（`pins`）だけで、1 つのファイルに 1 つの役割のテストだけを置く | verify は `T` のファイルごとに、固定のファイルでなければ「実装の前に落ちる」を、固定のファイルなら「実装の前に通る」を求める。期待の変わらない既存のテストが入ると実装の前に通り、差し戻しが空回りする。#327 の固定のテストと #328 の再現のテストは別のファイルにする。固定のファイルの規則（`pins` と `checkArch` の拒否）は [test の詳細設計](../../test/references/design.md#振る舞いの固定327) |
| 今回の変更で期待が変わらない既存のテストは、`tests` に置かず、落ちうる単位（持ち主）の `test_uses` に置く | `test_uses` のファイルは verify が常に写しに置き、個別に読まない。持ち主を決める今の理由（持ち主の無いテストは誰も直さない）はそのまま |
| ケースのテストでない補助（fixture・共有の関数）は、持ち主の単位の `tests` に置き、使う全ての単位（持ち主を含む）の `test_uses` にも挙げる | 補助を他のファイルと独立に除くと、ケースのテストが補助の欠けで落ち、落ちた理由を読み違える。`test_uses` にあれば常に置かれる（今の `checkArch` は自分の `tests` を `test_uses` に挙げることを拒まない） |
| `tests` のファイルは、repo の既存のテストの置き場所と名前の慣習（固定したテストの argv がファイルの置き場所と名前だけで拾う所）に置く | verify は argv を変えず、写しに置くファイルを変えて結果を読む。拾われないファイルは実装の前に通り、空振りとして見つかる |

- 照合（`checkArch`）は変えない。どのテストの期待が変わるかは判断で、静的に照らせないため。
- 手引きが守られなかったとき（期待の変わらないテストを `tests` に置いた、拾われない所に置いた）は、verify の実装の前の実行が `ok: false` の出来事を残し、retro の probe が設計の層と判じて `unit_design`・`arch` の差し戻しで直る。

**実装で変えるもの。** `workflows/design-run.js` の `GUIDES.arch`。`scripts/flow.test.mjs` に、`architect` の prompt が上の 4 つの規則の文を持ち、置き換えた前の行を持たないことを照らすケースを足す。
