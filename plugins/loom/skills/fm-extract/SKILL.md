---
name: fm-extract
description: >
  formal-method の上流段（状態空間 1: inventory）を担う内部スキル。stateDir 内の out/request.json と out/manifest.json、
  および対象ファイルの指定範囲から、出所付きの要素・検証すべき性質・形式化可否・外部依存を抽出し、
  formal-method-core（extract-skeleton / check-inventory / validate-contract）で照合して out/inventory.json を確定する。
  対象外: モデル化・依存グラフ分割・計画・ソルバ実行・独立確認・対象ファイルの編集（Use internally when extracting cited properties into out/inventory.json）.
disable-model-invocation: true
---

# fm-extract（性質の洗い出し）

`stateDir` に固定された依頼（`out/request.json`）と対象一覧（`out/manifest.json`）から、検証すべき要素と性質を出所付きで洗い出し、契約ファイル `out/inventory.json`（`$defs/ContractInventory`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力 | `out/request.json` | 受付済みの依頼・目標・範囲（`$defs/ContractRequest`） |
| 入力 | `out/manifest.json` | 対象ファイル一覧と指紋（`$defs/ContractManifest`） |
| 入力 | 対象ファイル | `manifest.json` が指すファイル（`spans` があればその行のみ） |
| 出力 | `out/inventory.json` | 確定した抽出結果契約（`$defs/ContractInventory`） |

## 使う Rust サブコマンド（`formal-method-core`）

1. `extract-skeleton`: 依頼範囲と対象から走査範囲（`scanned`）と外部参照候補の下書きを組み立てる。
2. `check-inventory`: 抽出した要素・性質・引用ハッシュ（`quote_hash`）・未結合要素・範囲カバレッジを機械照合する。
3. `validate-contract`: 組み立てた `out/inventory.json` が `$defs/ContractInventory` に適合することを検証する。

## 手順

1. `out/request.json` と `out/manifest.json` を読み、依頼の範囲（`include` / `exclude` / `spans`）を確認する。
2. `formal-method-core extract-skeleton` を実行し、走査対象のファイル・行範囲と外部 ID 参照の候補を得る。
3. 対象ファイルの指定範囲を読み、以下を抽出する。
   - **要素（`elements`）**: 要求・目標・状態・入力・出力・制約・出来事・結果を出所（`target_id`, `file`, `span`）付きで列挙する。要求か説明か区別できない箇所は捨てずに要素として残す。
   - **性質（`properties`）**: 要素から検証すべき性質を作り、`source_ids` で 1 つ以上の要素に結び付ける。どの性質にも結ばれない要素を残さない。
   - **形式化可否**: 形式化できない性質は消さず、`formalizable: false`・`nonformal_reason`・`nonformal_method`（無ければ `null`）を記録する。
   - **外部依存（`external_dependencies`）**: 対象外のサービス・ライブラリ・他文書への依存を記録し、性質の前提へ混ぜない。
   - **問い（`questions`）**: 判断が要る不足は推測で埋めず問いにし、依存する性質を `blocked_by_question` に記録する。
4. `formal-method-core check-inventory` に抽出結果と対象を渡して機械照合する。欠陥（`ok: false`）があれば修正して再照合する。
5. `meta`（`input_digests` に `out/request.json` と `out/manifest.json` の指紋を含む）と `payload` を組み立て、`formal-method-core validate-contract` で `$defs/ContractInventory` への適合を確認したうえで `out/inventory.json` を確定する。

## 禁止

- 自分の `out/inventory.json` を確認済みと書かない（網羅確認は後段の独立確認と CLI が行う）。
- モデル記述・`.smt2` 生成・ソルバ実行を行わない。
- 他の状態空間の契約ファイルを書き換えない。
