---
name: fm-decompose
description: >
  fm-run の上流段（状態空間 3: partitions）を担う内部スキル。確定済みの out/models/*.json・out/mapping.json・out/request.json から、
  formal-method-core（derive-graph / partition-assemble / check-compose / validate-contract）を使って依存グラフと分割候補を導出し、
  候補ごとの採否・境界の前提/保証・部分契約・合成条件を設計・照合して out/partitions.json を確定する。
  対象外: 性質抽出・モデル本体作成・計画・ソルバ実行・独立確認（Use internally when deciding decomposition candidates, boundaries, and composition conditions into out/partitions.json）.
disable-model-invocation: true
user-invocable: false
---

# fm-decompose（依存グラフ分割と合成条件）

確定済みの形式モデル（`out/models/*.json`）から依存グラフと分割候補を導出し、候補ごとの採否・境界の前提/保証・部分契約・合成条件を定めて `out/partitions.json`（`$defs/ContractPartitions`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力 | `out/request.json` | 依頼・既知の要求と制約（`$defs/ContractRequest`） |
| 入力 | `out/models/*.json` | 確定済みの形式モデルと query（`$defs/ContractModel`） |
| 入力 | `out/mapping.json` | 確定済みの対応表（`$defs/ContractMapping`） |
| 出力 | `out/partitions.json` | 確定した分割・境界・合成条件契約（`$defs/ContractPartitions`） |
| 出力 | `out/partitions/*.smt2` | 部分契約・合成条件の検証 query（分割を採用する場合） |

## 使う Rust サブコマンド（`formal-method-core`）

1. `derive-graph`: モデルと `.smt2` から変数・遷移・SMT 記号の依存グラフと SCC 分割候補（`candidates`）・導き方（`criteria`）を決定的に導く。
2. `partition-assemble`: 分割の下書き（`PartitionsDraft`）と候補・グラフから、部分の定義と境界の向き・共有記号を決定的に組み立てる。
3. `check-compose`: 全候補の採否網羅・跨ぐ辺の境界対応・前提の非循環・契約と合成条件の query 構文を機械照合する。
4. `validate-contract`: 組み立てた `out/partitions.json` が `$defs/ContractPartitions` に適合することを検証する。

## 手順

1. `out/request.json`・`out/models/*.json`・`out/mapping.json` を読む（前段の作業記録は読まない）。
2. `formal-method-core derive-graph` を実行し、依存グラフと分割候補 `candidates` を得る。
3. 候補が 1 つ以下または分割を採らない場合は、`adopted: false` として全候補の採否理由を記録し、`boundaries`・`contracts`・`composition_conditions` を空配列にする。候補が 0 件（状態機械の無いモデルなど）なら `decisions` も空配列にし、候補を作らない。
4. 分割を採る場合は、以下を設計する。
   - **採否（`decisions`）**: 全候補 ID ごとに `adopted` と理由を書く。候補の ID やノード集合を書き換えない。
   - **境界（`boundaries`）**: 採った 2 候補を跨ぐ全ての辺ごとに、`assumption`・`guarantee`・`assumption_basis`・`responsible`（保証側部分の契約 ID）を書く。`assumption_basis` は `他の部分の保証`・`依頼の既知の要求・制約`・`確認できない前提` のいずれかにし、循環を作らない。
   - **部分契約（`contracts`）と合成条件（`composition_conditions`）**: 親の性質（`derived_from`）ごとに部分契約と「契約の連言 ∧ ¬全体の性質」の合成条件 query を書く。query は末尾に `(check-sat)` を 1 つ置き、禁止コマンドと並列設定を書かない。
5. `formal-method-core partition-assemble` で `Partitions` を組み立て、`formal-method-core check-compose` で照合する。欠陥（`ok: false`）があれば修正して再照合する。
6. `payload` に、`derive-graph` の `criteria`・`ok: true` になった `check-compose` の `correspondence`・分割全体を採る、または採らない理由 `reason`（候補が 0 件でも書く）も載せる。`meta.input_digests` に参照した前段契約の指紋を載せ、`formal-method-core validate-contract` で `$defs/ContractPartitions` への適合を確認してから `out/partitions.json` を確定する。

## 禁止

- 分割候補の ID やノード集合を独自に作り直さない（`derive-graph` の結果に従う）。
- 前提が互いの保証だけで支え合う循環を残さない。循環を避けられない候補は採らない。
- 自分の分割を確認済みと書かない。検証ツールを実行しない。
