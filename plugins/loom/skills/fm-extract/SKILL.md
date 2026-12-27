---
name: fm-extract
description: >
  fm-run の上流段（状態空間 1: inventory）を担う内部スキル。stateDir 内の out/request.json と out/manifest.json、
  および対象ファイルの指定範囲から、出所付きの要素・検証すべき性質・形式化可否・外部依存を抽出し、
  formal-method-core（schema-defs / check-inventory / check-verifiability）で照合して out/inventory.json を確定する。
  対象外: モデル化・依存グラフ分割・計画・ソルバ実行・独立確認・対象ファイルの編集（Use internally when extracting cited properties into out/inventory.json）.
disable-model-invocation: true
user-invocable: false
---

# fm-extract（性質の洗い出し）

`stateDir` に固定された依頼（`out/request.json`）と対象一覧（`out/manifest.json`）から、検証すべき要素と性質を出所付きで洗い出し、契約ファイル `out/inventory.json`（`$defs/ContractInventory`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力 | `out/request.json` | 受付済みの依頼・目標・範囲（`$defs/ContractRequest`） |
| 入力 | `out/manifest.json` | 対象ファイル一覧と指紋（`$defs/ContractManifest`） |
| 入力 | 対象ファイル | `manifest.json` が指すファイル（読む行は `request.json` の `scope` で決まる） |
| 入力 | 前の run の `out/inventory.json` | `manifest.json` に `previous` があるときだけ。`previous.state_dir` の下にある（性質の id を引き継ぐため） |
| 出力 | `out/inventory.json` | 確定した抽出結果契約（`$defs/ContractInventory`） |

## 使う Rust サブコマンド（`formal-method-core`）

1. `schema-defs`: `$defs` の定義を、参照先も含めて返す。
2. `check-inventory`: 下書きの形と参照を照らし、欠陥が無いときだけ `out/inventory.json` を書く。
3. `check-verifiability`: 確定した `out/inventory.json` の診断（`verifiability`）を、対象の行・手法の表・前の run の性質と照らす。

## 手順

1. `out/request.json` と `out/manifest.json` を読み、依頼の範囲（`scope` の `include` / `exclude`）を確認する。
2. `formal-method-core schema-defs` に `{"names":["CheckInventoryInput","IntakeRequest"]}` を渡し、下書きの形を得る。欄の意味は返った `description` に従う。
3. 対象ファイルの依頼された範囲を読み、以下を抽出して下書き（`draft`）にする。
   - **要素（`elements`）**: 要求・目標・状態・入力・出力・制約・出来事・結果を出所付きで列挙する。要求か説明か区別できない箇所は捨てずに要素として残す。
   - **性質（`properties`）**: 要素から検証すべき性質を作り、`source_ids` で 1 つ以上の要素に結び付ける。どの性質にも結ばれない要素を残さない。
   - **形式化可否**: 形式化できない性質は消さず、`formalizable: false`・`nonformal_reason`・`nonformal_method`（無ければ `null`）を記録する。
   - **外部依存（`external_dependencies`）**: 対象外のサービス・ライブラリ・他文書への依存を記録し、性質の前提へ混ぜない。
   - **問い（`questions`）**: 判断が要る不足は推測で埋めず問いにし、依存する性質を `blocked_by_question` に記録する。
   - **検証を妨げる構造（`verifiability`）**: 形式化する性質ごとに、検証を妨げる構造（`$defs/VerifiabilityGapCode`）が対象にあるかを見て、箇所・原因の層・改善案・扱いを `gaps` に書く。見たうえで無ければ `gaps` を空にする。書かないと、モデル化と検証器の実行を終えてから検証できないと分かる。
     - 不変条件が書かれていない目標も、性質として残して `invariant_missing` を付ける。消すと、確かめていない目標が結果に現れない。
     - `blocked` は、確かめる式（不変条件・上限の値など）か、起こりうる動きをモデルに書けないときだけ使う。部品の保証が書かれていない、状態の書き手が 1 つに決まらないだけなら、保証が無いものとして起こりうる動き（割り込み・順序の入れ替わり・失敗・重複）を全て許すモデルで確かめられるので `method` にする。成り立てば保証によらず成り立ち、破れれば反例がどの保証が要るかを示す。
     - `split` は、分割した検査で性質の全体を確かめられるときだけ使う。一部だけ確かめられるなら（目標が実装まで求めるのに、その実装が対象に無い場合を含む）、その部分を別の性質として足し、元の性質は `blocked` のまま残す。元の性質を狭めると、残りを確かめないまま成功になる。
     - `method` は、手法の選び方で扱えるときに使う（範囲を限った検査を含む）。
     - `state_space_bound_missing` には `facts` を付ける。大きさが分からないだけなら `state_space` は `unknown` にし、`unbounded` は有限化できないと分かるときだけ書く。`unbounded` にすると、範囲を限って検査できる性質まで止まる。`certificate` は、証明の素材が今は無くても、モデル化で作る見込みがあればその素材を書き（数量の上界のポテンシャルの候補は fm-model が探せる）、見込みが無いときだけ `none` にする。素材が無いことだけを理由に止めると、証明できる性質まで止まる。
   - **読めなかった箇所（`unread`）**: 依頼の範囲で読めなかった行を理由付きで記録する。
   - **前の run の性質**: `manifest.json` に `previous` があれば、前の `out/inventory.json` と読み比べ、同じ意味の性質には同じ id を使う。違う id にすると、残っている性質が抜けたと判定される。意味を弱めて同じ id を使わない。
4. `formal-method-core check-inventory` に下書きを渡す。`ok: false` なら `defects` を全て直して流し直す。`ok: true` なら契約は確定している。下書きをファイルに置くなら `stateDir` の直下に置き、標準入力へ流す。
5. `formal-method-core check-verifiability` に `state_dir` を渡す。`defects` があれば直して手順 4 からやり直す。`properties` に `status: "dropped"` があれば、その性質を元の id と `formalizable: true` で戻す（前の run で `formalizable: false` だった性質は、そのままの値で戻す）。対象から無くなっていて戻せなければ、そのまま返す（結果は `停止` になり、抜けたことが依頼元に見える）。

## 禁止

- 自分の `out/inventory.json` を確認済みと書かない（網羅確認は後段の独立確認と CLI が行う）。
- モデル記述・`.smt2` 生成・ソルバ実行を行わない。
- 他の状態空間の契約ファイルを書き換えない。
