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
