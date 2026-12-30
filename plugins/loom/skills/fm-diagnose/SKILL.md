---
name: fm-diagnose
description: >
  fm-run の原因分類段（状態空間 7: causes）を担う内部スキル。確定済みの契約ファイルと対象ファイルから、
  反例・未対応組合せ・問い・証明（成功でない isabelle・lean・verus・lemmascript の検査と、ポテンシャルの候補・補題の検査）の各主題を 5 つの原因区分（要求の不足・形式モデルの欠陥・分類処理の欠陥・対象が性質を満たさない・原因未確認）へ根拠付きで分類し、
  formal-method-core validate-contract で検証して out/causes.json を確定する。作成側の作業記録は読まず、修正提案や対象・成果物の修正は行わない。
  対象外: 抽出・モデル化・分割・計画・ソルバ実行・独立確認・修正実施（Use internally when classifying counterexamples, uncovered combinations, questions, and unsuccessful proofs into out/causes.json）.
disable-model-invocation: true
user-invocable: false
---

# fm-diagnose（原因分類）

作成側とは分離した別モデル（呼び出し元の router が割り当てる）で、反例（`counterexample`）・未対応組合せ（`combination`）・問い（`question`）・証明（`proof`）の各主題について、確定済みの契約ファイルと対象ファイルの一次資料を根拠に原因を 5 区分へ分類し、`out/causes.json`（`$defs/ContractCauses`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力（資料分離 INV-V5）

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力（許可） | `out/request.json`, `out/manifest.json`, `out/inventory.json`, `out/models/*.json`, `out/plan.json`, `out/checks/*.json`, `out/reviews/*.json` | 確定済みの契約ファイル（反例・再実行結果・`combinations`・`questions` を含む） |
| 入力（許可） | `out/models/*.smt2`, `out/models/<model_id>/` の `ROOT`・`.thy` | モデルの `query_ref`・`isabelle.files` が参照する検証 query・theory |
| 入力（許可） | tla+ の `.tla`・`.cfg`（`out/plan.json` の検査の `input_refs` が参照するもの。補助の `.tla` を含む） | TLC が読む仕様と設定 |
| 入力（許可） | alloy の `.als`（`out/plan.json` の検査の `input_refs` が参照するもの） | Alloy が読むモデル |
| 入力（許可） | asp の `.lp`（`out/plan.json` の検査の `input_refs` が参照するもの） | clingo が読む事実と規則 |
| 入力（許可） | lean4 の `.lean`・`lean-toolchain`（`out/plan.json` の検査の `input_refs` が参照するもの） | Lean が読む定理と版 |
| 入力（許可） | verus の `.rs`（`out/plan.json` の検査の `input_refs` が参照するもの） | Verus が読む実コードと仕様注釈 |
| 入力（許可） | lemmascript の `.ts`・`.mts`（同上） | LemmaScript が読む実コードと `//@` の仕様注釈 |
| 入力（許可） | 対象ファイル（`out/request.json` の `scope` の範囲のみ） | 出所を確認するための一次資料 |
| 出力 | `out/causes.json` | 原因分類と問いの契約（`$defs/ContractCauses`） |

**受け取らない・読まないもの（資料分離）**: 作成側の作業記録（`worklog.json` 等）・返り値・会話履歴・`attempts/`・`calls/`・`decisions.tsv`。

## 使う Rust サブコマンド（`formal-method-core`）

1. `validate-contract`: 組み立てた `out/causes.json` が `$defs/ContractCauses` に適合することを検証する。

## 5 つの原因区分

主題の種類（`counterexample` / `combination` / `question` / `proof`）と原因は別の軸として扱う。判定が `反例` の補題（z3）は、記録が `proof` を持っていても `counterexample` にし、`対象が性質を満たさない` も選べる。`proof` はそれを除き、isabelle・lean・verus・lemmascript の検査と、ポテンシャルの候補・補題の検査（z3）のうち、記録が `proof` を持ち `成功` でないもの（記録の `proof.result`）で、根拠に出典の条項とモデルの箇所を挙げる。`成功` した検査は主題にしない（空虚な前提など、定理と出典の対応の誤りは `fidelity` の指摘として報告に出る）。変異（`out/plan.json` の `mutations[]`）の記録の `反例` は、検査が違反を見つけられなかったことで、性質に反する例ではないので主題にしない。証明の失敗は命題が偽であることを示さない（候補が落ちても上界が偽とは限らない。落ちた義務の名前は `proof.detail` にある）ので、`proof` を `対象が性質を満たさない` にしない。出典に照らしてモデルの欠落（遷移条件の落とし・出典に無い前提など）を示せれば `形式モデルの欠陥`、証明の不足か命題の偽かを決められなければ `原因未確認` にする。`library_missing` は道具の側の理由（image に証明用のライブラリが無い）で、直す段が無く、対象やモデルの欠陥を示さないので `原因未確認` にする。

| 原因 | 選ぶ根拠 |
|---|---|
| `要求の不足` | 対象の要求に判定へ必要な決まりが無いことを出所の文で示せる |
| `形式モデルの欠陥` | モデルまたは `inventory` が出所の要求を正しく表していない・遷移を落としたことを出所とモデル箇所で示せる |
| `分類処理の欠陥` | 組合せや反例を分ける処理の誤りを示せる |
| `対象が性質を満たさない` | モデルが出所を正しく表しており、反例が対象の要求どおりの振る舞いで性質に反することを示せる |
| `原因未確認` | 根拠が足りない、または複数原因を同等に支える根拠しか無く決められない |

## 束詰めと上限半減

- 主題の束分割（上限・半減規則・終了条件は [共通義務の束詰めと上限半減の定数](../../references/common-obligations.md#束詰めと上限半減の定数) が正本）、呼び出し期限の監視、期限内に 1 件も確定できずに閉じた際の上限半減・再分割は呼び出し元の router が担う。
- 複数束に分かれる場合は各束の分類結果を統合したうえで、最終的に `out/causes.json` を `validate-contract` で検証し 1 回で確定する。

## 手順

1. 許可された確定済み契約ファイル・参照 query・対象ファイルの依頼範囲を読む。
2. 各主題について、退けた原因とその理由・選んだ原因・根拠（出所とモデルの箇所）を整理し、`causes` の 1 要素に書く。
   - `subject`: `{ "kind": <主題の種類>, "check_id": <検査 id> }`。検査でない主題は `check_id` の代わりに `id` を書く（`render` が読む欄）。
   - `cause`: 選んだ原因。`evidence`: `{ "source": { "target_id", "file", "span" } }`（出所）と `{ "model": <モデルの箇所> }` の配列。`rejected`: `{ "cause", "reason" }` の配列。`missing_evidence`: 不足する根拠（無ければ `null`）。
3. `cause` が `要求の不足` の主題に限り、不足する判断・影響する性質または遷移・2 つ以上の選択肢を持つ問いを `questions` に記録する（他の原因では問いを増やさない）。
4. 根拠が足りない場合は決め打ちせず `原因未確認` とし、不足する根拠を `missing_evidence` に書く。
5. `meta.input_digests` に参照した契約ファイルの指紋を載せ、`formal-method-core validate-contract` で `$defs/ContractCauses` への適合を確認してから `out/causes.json` を確定する。

## 禁止

- 修正案の提示・対象ファイルや前段契約ファイルの修正を行わない。
- モデルや分類処理の欠陥を `要求の不足` へ付け替えない。
- 作成側の作業記録や会話を読まない。検証ツールを実行しない。
