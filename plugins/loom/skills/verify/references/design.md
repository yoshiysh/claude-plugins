# verify の詳細設計（S7）

loom の S7（Issue #282）の検証スキル `verify` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル verify」「S7 verify」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`run-checks`・`ingest`・`repro`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `runner` 1 役（`sonnet` / `high` / `context_tokens: 1000000`） |
| `verify-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'verify-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`E2E_SCHEMA`・`REPRO_SCHEMA`・`shapeProblems` と実行役の手引き |
| `scripts/verify-core.mjs` | 台帳を読み書きしない処理（`parseCheckArgv`・`syncDesignInfo`・`addReproFindings`・`submitE2e`・`submitRepro`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/verify-cli.mjs` | CLI（`init`・`next`・`run-checks`・`ingest`・`claim`・`query`・`submit`・`repro`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`listContracts`・`hashFiles` を使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract` / `listContracts` のみを使う（INV-2・INV-3）。
- `stateDir/verify/` 配下のログ書出と証拠ファイルの実在・非空照合は `H.writeOwn`・`H.readOwn` 経由で行い、`stateDir` を `node:fs` で直接触らない（INV-2）。

## 処理の流れ

1. **実装指紋の同期**: `init`・`repro`、および `pending` が無い（または `checks` 待ちの）ときの `next` 冒頭で `KIND.DESIGN` を読み、全所有ファイルの現在ハッシュから `impl_key` を算出する（設計契約が無い単独利用時は `null`）。`e2e` / `repro` の呼び出しが開いている間の `next` は同期せず同じ呼び出しを返し、再同期は `ingest` で閉じた後の `next` で行う。`impl_key` が前回実行時から変わると `checks`・`e2e`・`repro` は自動で再実行対象になる。
2. **check の実行（`run-checks`）**: `--check` で固定された argv 配列（空でない文字列配列）を lock の外で `spawnSync(argv[0], argv.slice(1), { cwd: repo, timeout: CHECK_TIMEOUT_MS, maxBuffer: 64MB })` により **shell なし** で流す。実行前後に `impl_key` が変わった場合はログを上書きせず `pending` を破棄して記録を拒否する（次の `next` で新しい `impl_key` から再開できる）。再確認を通ったログだけを `H.writeOwn('checks/<id>.log', out)` に保存し、終了コード非 0 があれば `check_failed` イベントを残す。`checks` が落ちた場合は `e2e` へ進まず `complete`（`checks.passed: false`）として返し、上流の `retro` に渡す。
3. **通しの実行（`e2e`）と後片付け後の証拠照合・repo 改変拒否**:
   - `checks` が全通過（または `--check` 未指定）なら `step: 'e2e'` を返し、実行役（`runner`）が成果物を利用者と同じ経路で通し実行して `stateDir/verify/evidence/` に証拠を残し、作業用一時資源を後片付けして `submit` する。
   - 波の開始時に `hashFiles` で全所有ファイルのハッシュを `P.before` に記録し、`submit` と `closeWave` で `outsideChanges(P.before, new Set())` により検証中の repo 改変を拒否する。
   - `outcome` が `passed` または `failed` のときは、`cleanup_done: true` と 1 件以上の証拠が必須で、CLI が各証拠パスを `evidence/` 配下の相対パスへ正規化して `H.readOwn(rel, { noFollow: true })` で**後片付け後も実在し空でない通常ファイルであること**を照合する。消えていれば受理しない。
   - 実行するものが無い成果物（文書だけ等）は `outcome: 'not_applicable'` として理由を添えて開示する。
   - `outcome === 'failed'` が受理された場合は `verify_failed` イベントを記録する。
4. **振る舞いの指摘の再現（`repro`）**:
   - `init --mode repro` または `repro` コマンドで、`KIND.AUDIT_STATUS`（または `--file`）にある `claim_kind === 'behavior'` かつ `evidence_level < 4` の確定指摘を取り込み、`step: 'repro'` で実行役が再現を試みる。
   - `verdict === 'reproduced'` のときは `evidence_level` が `4` または `5`、`command` 非空、`cleanup_done: true`、かつ 1 件以上の証拠が `H.readOwn(rel, { noFollow: true })` で実在・非空であることを照合する。`not_reproduced` / `not_applicable` は `evidence_level <= 3` であることを照合する。`impl_key` が変わると旧実装の結果は無効化され、再再現対象となる。
5. **契約の出力**: `out/verify/status.json`（`KIND.VERIFY_STATUS`）は `init`・`next`・`run-checks`・`ingest`・`repro`・`answer`・`dismiss`・`config` で台帳を保存したときに書き出す。未回収の `pending` をそのまま返す `next`、追加が 0 件の `repro`、および `claim`・`submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。
