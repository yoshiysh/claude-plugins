# retro の詳細設計（S4）

loom の S4（Issue #279）のうち、振り返りと層への差し戻し・前提の検証を担うスキル `retro` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル retro」「差し戻しの流れ」「S4 probe と retro」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`import-probe`）・probe の本文を ledger の CLI の `body` で出して従うこと・出力 |
| `references/design.md` | この文書 |
| `scripts/retro-core.mjs` | 出来事の収集・`coveredBy`・`layerOf`・層と単位への静的な写し・同じ前提の差し戻し回数検出（`attack-the-premise`）・問いの束と `routes.json` の組み立て |
| `scripts/retro-cli.mjs` | CLI（`init`・`next`・`import-probe`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` / `listContracts` のみを使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- `retro` は判断の役（Workflow・`roles.json`）を持たない。判断は全て probe に委ねる（probe の本文を ledger の CLI の `body` で出して従う）。

## 処理の流れ

1. **出来事の収集**: `init` または `next` が、`listContracts(stateDir, KIND.AUDIT_STATUS)` と目標〜検証の 5 スキル（`GOAL_STATUS`・`DESIGN_STATUS`・`TEST_STATUS`・`IMPLEMENT_STATUS`・`VERIFY_STATUS`）の status 契約（および単独実行用の `--events <json>`）から、まだ振り返っていない出来事（`seen_events` に無いもの）を集める。`PROBE_STATUS`・`LOCATE_STATUS`・`LOOM_STATUS` は、自分で呼んだ `probe` や司令塔の失敗を再収集する再帰を避けるため自動収集の対象外とする。audit の群 id は `c<周>:<段>:<群の id>` で修飾して重ねない。指摘の先頭の path を `--units <json>`（design 契約相当の単位一覧）と照らして単位とテスト可否を結ぶ。他のスキルの status の出来事は層 `実装` で取り込み、種類 `test_failed`（verify の実装の前の実行と検出力。#326）だけを `test: true`（戻す先 `unit_test`）、他を `test: false` にする。
2. **前提の検証（`attack-the-premise`）**: 同じ原因の鍵（`<layer>|<unit or arch>|<cause_key_or_text_sig>|<gate>`）で既に 2 回差し戻しが落ちて 3 回目が来た出来事に対しては、3 回目の差し戻しを書かず、`stage_label: 'premise_check'` の問いの束を `out/retro/probe-query-<id>.json`（`KIND.RETRO_QUERY`）に書いて `{ step: 'probe', mode: 'premise', bundle_id, query_file, answer_file }` を返す。
   - `probe` が `verdict: 'refuted'` かつ確認役が `agree` を返した場合、その原因の差し戻しは出さず、上の層（`実装` → `設計`、`設計` → `目標`）または利用者（`human`）へ返す。判定無し・確認役の `disagree`（`holds` / `refuted` 問わず対称）・`unverifiable` の場合は `undecided` として `holds` に倒さず 3 回目の差し戻しを止め、`human` へ返す。
3. **通常の振り返り**: 未振り返りの出来事を事実にして `out/retro/probe-query-<id>.json`（`intents: []`）を書き、`{ step: 'probe', mode: 'retro', bundle_id, query_file, answer_file }` を返して probe に原因探索を委ねる（司令塔が probe の本文を ledger の CLI の `body` で出して従う）。
4. **層への写しと出力**: `out/probe/answer-<id>.json`（`KIND.PROBE_ANSWER`）を取り込み、受理した原因から `layerOf`（監査の層より下に下げない）で層を決め、`out/retro/routes.json`（`KIND.RETRO_ROUTES`）を書く。
   - 戻し先 `target` は `'arch' | 'unit_design' | 'unit_test' | 'unit_impl' | 'goal' | 'notes' | 'human'` の閉集合とし、次の段の選定は呼び出し元に委ねる。
