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
