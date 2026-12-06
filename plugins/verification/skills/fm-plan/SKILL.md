---
name: fm-plan
description: >
  formal-method の計画段（状態空間 4: plan）を担う内部スキル。確定済みの out/inventory.json・out/models/*.json・out/mapping.json・out/partitions.json から、
  性質ごとの道具選定・検査対象ごとの時間上限と範囲・検出能力確認用の変異を設計し、
  formal-method-core（plan-skeleton / check-plan / validate-contract）で単体検証を完結させて out/plan.json を確定する。
  確定した out/plan.json は単独で formal-method-core run-checks に渡して再現実行・再実行できる。
  対象外: 性質抽出・モデル本体作成・依存グラフ分割・ソルバ直接実行・独立確認（Use internally when authoring and standalone-verifying out/plan.json before running solver checks）.
disable-model-invocation: true
---

# fm-plan（検証計画の設計と単体検証）

確定済みの形式モデル（`out/models/*.json`）と分割（`out/partitions.json`）から、性質ごとの道具選定・検査対象ごとの時間上限と範囲・検出能力確認用の変異を設計し、計画単体で機械検証を完結させて `out/plan.json`（`$defs/ContractPlan`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力 | `out/inventory.json` | 確定済みの性質・問い依存情報（`$defs/ContractInventory`） |
| 入力 | `out/models/*.json` | 確定済みの形式モデルと query（`$defs/ContractModel`） |
| 入力 | `out/mapping.json` | 確定済みの対応表（`$defs/ContractMapping`） |
| 入力 | `out/partitions.json` | 確定済みの分割・境界契約・合成条件（`$defs/ContractPartitions`） |
| 出力 | `out/plan.json` | 単体検証済みの検証計画契約（`$defs/ContractPlan`） |
| 出力 | `out/mutations/*.smt2` | 検出能力確認用の変異 query ファイル |

## 使う Rust サブコマンド（`formal-method-core`）

1. `plan-skeleton`: モデル・採択済み分割・対象ごとの時間上限から、検査（`checks`）・`sanity`・不足対象（`missing_targets`）の骨組みを決定的に組み立てる（変異は本スキルが設計する）。
2. `check-plan`: 道具選定の網羅・ID 名前空間の一意性・依存グラフの非循環・`tool_time_limit_seconds` 上限・`sanity` 網羅・`input_refs` および変異 query の構文と `:named` 節一致を単体で機械照合する。
3. `validate-contract`: 組み立てた `out/plan.json` が `$defs/ContractPlan` に適合することを検証する。

## 手順

1. `out/inventory.json`・`out/models/*.json`・`out/mapping.json`・`out/partitions.json` を読む（前段の作業記録は読まない）。
2. 形式化できる必要な性質（問い依存を除く）ごとに `selection` を設計する。
   - 候補には実行基盤（`role: "実行基盤"`、Rust）と検証器（`role: "検証器"`、adapter ID `z3`）を必ず含め、扱える性質・得られる保証・実行環境・検査範囲・見積りを書く（測れない値を `0` にしない）。
   - 性能比較を主張する場合だけ `performance_claim` と比較条件 `comparison_basis` を明記する。
3. 検査対象（モデルの性質・部分契約・合成条件）ごとに `tool_time_limit_seconds`（1 以上 `TOOL_TIME_LIMIT_MAX_S` 以下の整数秒）・前提（`assumptions`）・範囲（`scope`）を定める。
4. 必要な性質ごとに検出能力確認用の変異（`mutations`）または作れない理由と代替手段（`unavailable`）を設計する。
   - 変異 query は元の性質 query と同じ `:named` 節名集合を保ち、`role: "rule"` の節の項だけを変更する。構文を壊す変異は作らない。
   - 期待する違反（`expected_violation`: `sat` または `unsat`）を実行前に固定し、末尾に `(check-sat)` を 1 つだけ置き、禁止コマンドと並列設定を書かない。
   - 変異 ID は性質 ID を含めて一意にし、`confirm-` で始めない。
5. `formal-method-core plan-skeleton` で `checks` と `sanity` の骨組みを組み立て、設計した `selection`・`mutations`・`unavailable` と合わせて `formal-method-core check-plan` で単体検証する。欠陥（`ok: false`）があればソルバ実行の前に修正して再照合する。
6. `meta.input_digests` に参照した前段契約の指紋を載せ、`formal-method-core validate-contract` で `$defs/ContractPlan` への適合を確認してから `out/plan.json` を確定する。

## 確定済み計画の単独実行・再実行

確定した `out/plan.json` は独立した状態空間であり、上流をやり直さずにそのまま `formal-method-core run-checks` へ渡して実行・再実行できる。

- **初回実行**: `state_dir` を指定して `formal-method-core run-checks` を呼ぶと、`out/plan.json`・`out/models/` および計画が参照する query / 変異ファイル（`input_refs`・`mutation_ref`）から全検査・`sanity`・変異を実行し、`out/checks/*.json` を確定する。
- **再利用と再開**: 同じ `out/plan.json` と入力指紋で再度 `run-checks` を呼ぶと確定済み検査は自動再利用され、指紋が変わった検査や未実行分だけを進められる（`max_checks` / `budget_seconds` 指定可）。
- **再実行**: `force: true` を指定して `run-checks` を呼ぶことで、同一計画を再現性を持って再実行できる（現行の登録済み adapter は `z3` のみ。将来の拡張で別 adapter へ切り替えて再実行する際も `force: true` を併用する）。

## 禁止

- 計画段階で検証ツールを実行しない（見積り計測のためにも動かさない）。
- 自分の計画を確認済みと書かない。
- 他の状態空間の契約ファイルや台帳を書き換えない。
