---
name: retro
description: >
  audit と目標〜検証の 5 スキル（goal・design・test・implement・verify）の status 契約と、loom の司令塔の判断の出来事（文脈の事実）からまだ振り返っていない悪かった出来事・指摘・群を集めて loom:probe にかけ、
  受理した原因から戻す先の層と単位を静的に決めて契約ファイル（out/retro/routes.json）を返す振り返り専用のスキル。
  同じ原因の鍵・同じ関門での差し戻しが 2 回落ちた場合は、3 回目の差し戻しを書かずに前提を確かめる問いを loom:probe にかける。
  「この検査や実行の失敗を振り返って、どの層から直すべきか返して」のような明示的な振り返りの依頼で使うこと（loom の通し実行からは自動起動しない）
  （Use when collecting unreviewed failure events, running root-cause exploration via probe, checking repeated-premise failures, and routing fixes to the responsible layer）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、対象の検査（loom:audit）、探索グラフの実行そのもの（loom:probe）、ファイルの修正。
disable-model-invocation: true
---

# Retro

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [出力](#出力)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 位置づけ

- `retro` は判断の役（Workflow）を持たない。振り返り（`retro-cli.mjs` の `next` の流れ）は出来事の収集・原因の層への静的な写し・同じ前提の再発検出だけを行い、判断は全て probe に委ねる。
- これと別の CLI（`telemetry.mjs`・`selector.mjs`・`usage.mjs`）が、run の実測の記録・改善候補の選別・費用と時間の集計を持つ（[references/telemetry.md](references/telemetry.md)）。
- 振り返った出来事の印と差し戻し履歴は `retro` 自身の台帳に持ち、他のスキルの台帳は書き換えない。
- 司令塔の判断（loom の status の `decision_` の出来事）は悪かった出来事に数えず、文脈の事実として問いに添える。原因が判断なら層は 進め方 で、出来事を覆う事実が全てそうなら `notes` に行く（条件は [references/design.md](references/design.md) の「判断の出来事」）。
- 支持した原因には、再発を止める提案（`routes.json` の `prevent`）を添える。戻し先は変えず、loom は当てずに報告に載せる。

## 手順

CLI は `node [SKILL_DIR]/scripts/retro-cli.mjs`（以下 `CLI`）。出力は JSON。

1. 台帳を作る（既にあれば 2 へ）。

   ```bash
   CLI init --state <stateDir> [--units units.json] [--events events.json]
   ```

2. `CLI next --state <stateDir>` を流す。
   - `stop: 'complete'` なら `out/retro/routes.json` に戻す先が書かれている。
   - `step: 'probe'` なら、`out/retro/<query_file>` を引数として probe の本文を出して（下の「呼ぶ」）従う。
3. probe が `out/probe/<answer_file>` を書いたら、次の `CLI next --state <stateDir>` が自動で取り込む（明示的に取り込むなら `CLI import-probe --state <stateDir>`）。
4. 2 に戻る。

## 出力

- `out/retro/routes.json`（`KIND.RETRO_ROUTES`）
- `out/retro/probe-query-<bundle_id>.json`（`KIND.RETRO_QUERY`）
- `out/retro/status.json`（`KIND.RETRO_STATUS`）

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。

| 呼ぶ | 条件 |
|---|---|
| `probe` | `next` が `step: 'probe'` を返したとき（通常の原因探索、または同じ原因の 3 回目の差し戻し前の前提検証） |

## 参照

- [references/design.md](references/design.md): 出来事の収集・`layerOf`・前提の検証（`attack-the-premise`）・`routes.json` の契約。
- [references/telemetry.md](references/telemetry.md): スキル実行の実測の記録（`telemetry.mjs`）・改善候補の選別（`selector.mjs`）・1 run の費用と時間（`usage.mjs`）。
