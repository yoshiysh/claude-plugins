---
name: fm-model
description: >
  fm-run の上流段（状態空間 2a: model / 2b: mapping）を担う内部スキル。確定済みの out/inventory.json と out/manifest.json から、
  formal-method-core（partition-models / mapping-rows / find-potential / check-model / check-verifiability / validate-contract）を使って形式モデル out/models/*.json、
  query ファイル、対応表 out/mapping.json を生成・照合して確定する。手法（formalism: smt-lib・tla+・alloy・asp・isabelle-hol・lean4）は性質ごとに select-method で引き、差し替え可能な拡張境界を持つ。
  対象外: 性質抽出・依存グラフ分割・計画・ソルバ実行・独立確認・対象ファイルの編集（Use internally when formalizing extracted properties into out/models/*.json and out/mapping.json）.
disable-model-invocation: true
user-invocable: false
---

# fm-model（形式モデル化と対応表）

確定済みの `out/inventory.json` の性質を、検証ツールで検査できる形式モデルと対応表へ写し、`out/models/<model_id>.json`（`$defs/ContractModel`）と `out/mapping.json`（`$defs/ContractMapping`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力 | `out/request.json` | 依頼・目標・既知の要求（`$defs/ContractRequest`） |
| 入力 | `out/manifest.json` | 対象ファイル一覧（`$defs/ContractManifest`） |
| 入力 | `out/inventory.json` | 確定済みの要素・性質・外部依存（`$defs/ContractInventory`） |
| 出力 | `out/models/<model_id>.json` | モデルごとの形式モデル契約（`$defs/ContractModel`） |
| 出力 | `out/models/<model_id>/*.smt2` 等 | 形式手法ごとの検証 query ファイル |
| 出力 | `out/mapping.json` | 要求・性質・モデルの対応表契約（`$defs/ContractMapping`） |

## 使う Rust サブコマンド（`formal-method-core`）

0. `select-method`: 性質の事実から手法（`formalism`）を引く（モデルを作る前に使う）。
1. `partition-models`: `inventory` の `source_ids` の連結成分から、モデル分割（`model_id` と担当する `property_ids`）を決定的に導く。
2. `mapping-rows`: モデルと `inventory` から対応表の骨組み行（`row_id` と出所 `location`）を決定的に導く。
3. `find-potential`: 数量の上界を示すポテンシャルの候補を探す（候補か、候補が無い理由を返す。合否は決めない）。
4. `check-model`: 状態遷移の整合性・状態×出来事の 3 区分分類・query 構文・`:named` 節一致を機械照合する。
5. `probe-tools`: `lean4` のモデルの `lean-toolchain` に書く、image のある Lean の版を得る。
6. `validate-contract`: `out/models/<model_id>.json`（`$defs/ContractModel`）と `out/mapping.json`（`$defs/ContractMapping`）の契約適合を検証する。
7. `check-verifiability`: 直すまで検証しない性質（`blocked`）を得る。

## 手法別（`formalism`）の拡張口

`ContractModel.payload.formalism` に使用する形式手法を明示し、モデル記述と query 生成を手法ごとに分離する。

- **既定手法 `smt-lib`（Z3 等 SMT ソルバ向け）**:
  - 状態遷移を持つ場合は `state_machine`（閉じた `states` / `events`、`variables`、SMT-LIB 項の `guard` / `updates`、出所付き `forbidden`、`uncovered`）を記述する。
  - 各性質の query は「前提 ∧ ¬性質」（`expected: "unsat"`）とし、トップレベル `assert` はすべて `(assert (! <項> :named <name>))` として `properties[].clauses` に役（`rule` / `premise` / `goal`）を対応付ける。
  - query の末尾に `(check-sat)` をちょうど 1 つ置き、`get-model`・`set-option`・`push`・`pop`・`reset`・`exit`・並列設定を書かない。
  - 有限化した場合は `assurance` を `範囲を限った検査` とし、境界変数（`scope_variables`）を明示する。
- **補題（`smt-lib`。パラメータに対する一般性を示す）**: 規則と前提を `rule`・`premise` の節に、結論の否定を `goal` の節に書く（どちらも 1 つ以上）。規則・前提は出典から取り、同時に成り立つものにする。`∀` の規則は z3 が決められないことがあるので、補題に要る項へ具体化する。受ける形・使える命令・結果の読み方は [設計の「補題の照合」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#補題の照合) が正本で、外れれば `check-model` が `lemma-form:<性質 id>` を返す。
- **ポテンシャルの候補（`smt-lib`。数量の上界を状態の列挙なしに示す）**: 候補は `find-potential` で探すか、自分で書く。どちらの候補も、初期状態・各遷移・上界で成り立つかを確かめる query（義務）を `check-model` が作る。受ける形・対象外の形・探索の理由コードの意味・結果の読み方は [設計の「ポテンシャルの義務」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#ポテンシャルの義務477) が正本。
  - `select-method` が `bound-needs-certificate` を返した性質は、`find-potential` で候補を探す。
    1. 下の欄を足した `state_machine` を書き、モデルの payload を `model`、示したい上界を `bound`（下の `potential.bound` と同じ形）に渡す。
    2. `potential` が返ったら、性質にそのまま写し、下のとおり `facts` を直して `select-method` を引き直す（`certificate-smt` になる）。続きは自分で書いた候補と同じ。
    3. `reason` が `unsupported-form` なら `detail` を読み、欄の漏れや名前の誤りはモデルを直して呼び直す。
    4. 候補が見つからず、自分でも書けなければ、`facts` を変えず、性質に `potential`・`query_ref`・`clauses`・`sanity`・`formalism` を書かない（`未実行` になる。上界が偽とは扱わない）。
  - 候補があるとき、`facts` は `kind: "quantity_bound"`・`certificate: "potential"` とし、`smt_expressible` は対象の形で書けるときだけ `true` にする。書けなければ `false` にする（`lean4` になる）。
  - `state_machine` に次を書く。式は SMT-LIB の文字列。欄は中身が無くても省略しない（`guard` は `"true"`、`updates`・`inputs` と下の `non_negative` は `[]`）。
    - `variables[]`: `{id, sort: "Int"}`。`updates` に書かない変数は、その遷移で変わらない。どの遷移でも更新しない変数は、値の決まっていない定数として使える。
    - `inputs[]`: `{id, sort: "Int"}`。遷移ごとに任意の値を取る入力。`guard` と `updates[].term` だけで使える。
    - `initial_condition`: 初期状態での変数の条件。
  - 性質に `potential` を書く。
    - `bound`: 示したい上界。線形の比較（`<=`・`<`・`>=`・`>`）1 つ。
    - `inequality`: 候補。`(<= L R)` 1 つ。
    - `offsets[]`: `{state, offset}`（整数）。`states` の全てに 1 つずつ書く。状態ごとの不変条件は `L + offset <= R` になる。
    - `non_negative[]`: 0 以上と主張する変数の id。全ての状態の不変条件に加わるので、各遷移と上界の義務の前提に使われ、初期状態と各遷移の後で成り立つことも確かめられる。
  - payload の最上位の `states`・`transitions` は、空にするか、`state_machine` と同じ id の集合にする。
  - `clauses` は `[{"name": "obligations", "role": "goal"}]` にする。
  - query は手で書かない。`check-model` の出力から `jq -j '.obligations[] | select(.property_id == "<性質 id>") | .query'` で取り出し、`query_ref` のファイルへ直接書き出し、`smt_files` に本文を入れて流し直す。1 文字でも違うと `obligation-query:<性質 id>` になる。`jq -r` は末尾に改行を足し、シェルの `$(...)` は末尾の改行を落とすので、読み戻しには `jq --rawfile` を使う。
  - `obligation-form:<性質 id>` が出たら、示された理由に従ってモデルか候補を直すか、手法を引き直す。
  - 性質の `sanity` に `[{"query_ref": …}]` を書き、`initial_condition` だけを assert した query をそのファイルに置く（`check-model` は見ない。fm-plan が計画に写す）。
- **拡張手法（`tla+` / `alloy` / `asp` / `isabelle-hol` / `lean4` / `verus` / `lemmascript`）**: `formalism` の閉集合は `$defs/Formalism` が正本。手法から検証器 adapter への写像は `methods.rs` が持ち、`plan-skeleton` がモデルの `formalism` から検査の `adapter` を決める。1 つのモデルは 1 つの `formalism` だけを持つので、`partition-models` は性質の `formalism`（入力の `properties[].formalism`、無ければ `smt-lib`）が違う性質を同じモデルにしない。モデルを作る前に、性質ごとに `select-method` へ事実を渡して手法を引き、性質の `facts` に残す。SMT で書ける安全性・小さい数量の上界は `smt-lib`（z3）、素材の無い活性・SMT で書けない安全性・SMT で書けない小さい数量の上界は `tla+`（TLC）、範囲の中の関係の構造（依存・所有・権限など）の全てで成り立つ性質は `alloy`、具体的な事実の一覧と規則から、起きてはいけないことが導かれない性質（`rule_derivation`）は `asp`（clingo）、帰納的に定義した集合・データの性質は `isabelle-hol`、ポテンシャルの候補があって対象の形で書ける数量の上界は `smt-lib`（上の「ポテンシャルの候補」）、それ以外の証明の素材がある性質と、SMT で書けないパラメータに対する一般性は `lean4`、Rust の実コードの関数が満たす契約（`code_contract`）は `verus`、TypeScript なら `lemmascript` になる。`check-model` は、性質の `facts` から表で引いた手法がモデルの `formalism` と違えば `formalism-mismatch` を返す。
  - `tla+` のモデルは、性質ごとに `query_ref`（主の `.tla`。MODULE 名はファイル名と同じ）と `config_ref`（`.cfg`。`SPECIFICATION`（または `INIT`・`NEXT`）と、検査する `INVARIANT` か `PROPERTY`）と `tla_property`（cfg の `INVARIANT` か `PROPERTY` に書く名前 1 つ）を持ち、主の `.tla` と `.cfg` は同じファイル名（拡張子だけ違う）にする（TLC は cfg と同名の `.tla` を主に走らせる）。補助の `.tla` は `extra_refs` として fm-plan が `plan-skeleton` に渡す。`config_ref` は fm-plan がそのまま `plan-skeleton` と `check-plan` に渡し、`check-plan` が検査の `input_refs` との一致を照らす。`check-model` が MODULE 名・終端行・cfg の必須項目・cfg の名前が定義済みか・cfg が検査する名前と `tla_property` の一致を静的に照合する（TLC は走らせない。正本は `formal-method-core` の `checks_tla.rs`）。デッドロックを違反にしないなら cfg に `CHECK_DEADLOCK FALSE` を書く。対応表（`out/mapping.json`）および契約ヘッダ（`ContractMeta`）の形式は手法に依存せず共通に保つ。
    - cfg が検査する名前は `tla_property` の 1 つだけにし、cfg の `CONSTANT` でその名前を置き換えない。ほかの名前を並べるとその違反がこの性質の反例になり、置き換えると別の式を検査して `成功` になる。
    - cfg では日本語をコメントの中だけに書く。TLC が読めない文字の後ろの性質は検査されないまま `成功` になるので、`check-model` が `tla-cfg-text` で止める。出たら、示された行の文字をコメントに移すか、受ける書き方に直す（受ける文字の正本は `checks_tla.rs`）。
    - `.tla` と `.cfg` の組は性質ごとに分け、共通部分は `EXTENDS` する補助の `.tla` に置く。
    - 1 つの性質に条件が複数あるときは、`.tla` の 1 つの定義に連言でまとめる（`clauses` は SMT の節の役なので使わない）。不変条件 `Inv` と活性をまとめるときは `[]Inv` として連言にし、`PROPERTY` に置く（`Inv` のままでは初期状態しか検査されない）。
  - `alloy` のモデルは、性質ごとに `query_ref`（`.als` 1 つ）と `alloy_check`（確かめる `assert` の名前）と `alloy_premise`（性質が何かを言っている状況を書いた `pred` の名前）を持つ。`.als` は `check <alloy_check> for <N>` で終え、`run` は書かない（前提が成り立つ構造があることは、`run-checks` が足す `run` で確かめる）。整数・個数・文字列・時相の演算子・他のファイルと、`next`・`max` など Alloy が暗に読む整数用の名前は使えない。Alloy が警告を出す式も `成功` にならない。具体的な大量の事実は遅いので `asp` で書く。受ける形は [設計](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#alloy-の実行)、正本は `formal-method-core` の `checks_alloy.rs` で、外れれば `check-model` が欠陥で返す。
  - `asp` のモデルは、性質ごとに `query_ref`（事実と規則を書いた `.lp` 1 つ）と `clingo_violation`（起きてはいけないことの述語の名前。頭に持つのは条件つきの規則 1 つだけ）と `clingo_example`（違反の例。本文に足すと違反が起きる事実を、`.lp` と同じ書き方で並べた文字列）を持つ。`.lp` に書けるのは事実と規則だけで、計算・大小の比較・引数の中の括弧・文字列と、否定を通って自分に戻る規則は使えない。受ける形は [設計](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#clingo-の実行)、正本は `formal-method-core` の `checks_clingo.rs` で、外れれば `check-model` が欠陥で返す。
    - 違反の例は、違反に至る 1 つの経路しか確かめない。途中の述語に規則が複数あるときは、書き誤りの起きやすい経路（繰り返したどるものなど）を通る例にする。
    - 事実も、それを頭に持つ規則も無い述語（引数の数が違えば別の述語）を条件に使うと `実行失敗` になる。`not` の条件ならその条件を、`not` の無い条件ならその規則を外す。違反の規則が外れるなら、検査を作らず `形式検証でない確認` に理由を残す。
  - `isabelle-hol` のモデルは、`out/models/<model_id>/` の直下に `ROOT` と `.thy` を置く。性質ごとに `query_ref`（対象定理のある `.thy`）と `isabelle`（`$defs/IsabelleTarget`。session・対象定理の名前と命題・全ての入力の `ref` と `digest`）を持つ。例は [fixture](https://github.com/yoshiysh/claude-plugins/tree/main/plugins/loom/crates/formal-method-core/tests/fixtures/isabelle)。受ける書き方の正本は `formal-method-core` の `isabelle_source.rs` と `checks_isabelle.rs`（`run-checks` が実行を受ける範囲と同じ）。外れた書き方は `check-model` が理由を付けて欠陥で返すので、直して流し直す。書き始めの骨子は次のとおり。
    - `HOL` だけを土台にする。`ROOT` は 1 つの session で、`files` の `.thy` を全て挙げる。
    - 命題は引用符で囲んだ 1 つで、記号は `\<in>` のように ASCII で書く。対象の命題には `\<And>`・`!!` を使えない。
    - 証明は `by` か `apply … done` で書く。
    - 対象定理は `theorem <名前>: <命題>` の形で 1 度だけ宣言し、`statement` に命題を引用符ごと、引用の中の空白・改行も変えずに写す。
    - 証明が通るか、oracle に頼っていないかは `check-model` では分からない。`run-checks` が確かめる。
  - `lean4` のモデルは、性質ごとに `query_ref`（対象定理のある `.lean` 1 つ）と `lean_theorem`（対象定理の名前。namespace を含む完全な名前）を持ち、`.lean` と同じディレクトリに `lean-toolchain` を置く。受ける書き方の正本は `formal-method-core` の `checks_lean.rs` で、外れれば `check-model` が欠陥で返す。
    - `lean-toolchain` は `leanprover/lean4:v<版>`（`<版>` は `X.Y.Z`）の 1 行にし、版は `formal-method-core probe-tools` が返す `lean` の版にする。対応しない版か image の無い版を書くと、`run-checks` は image を作らず `未実行` にする。`probe-tools` が版を返さないときは `未実行` になるので、`unavailable_reason` の `detail` が示すコマンドの版を（コンテナの実行環境が無ければ、loom の `containers/tools.json` の `lean` にある版を）書いてモデルを確定する。image を作ったら流し直す。
    - `.lean` は 1 ファイルで完結させ、import は `Init`・`Std` だけにする（Mathlib や補助ファイルは使えない）。
    - 1 つの性質は 1 つの定理にする。条件が複数あるときは、結論を連言でまとめる。
    - `sorry`・独自の公理・`native_decide` は使わない。対象の定理がどれかに依存すると、`run-checks` は `成功` にしない（[結果の内訳](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#lean-の実行384)）。証明が通るかは `check-model` では分からない。
  - `verus` のモデルは、性質ごとに `query_ref`（検査する `.rs` 1 つ。対象の実コードを変えずに state dir へ写したもの）と `code_target`（`$defs/CodeTarget`）を持つ。受ける形の正本は `formal-method-core` の `checks_verus.rs` で、外れれば `check-model` が欠陥で返す。
    - `source_files` は `query_ref` の 1 つだけにし、`digest` は写した本文の `sha256:<16 進>` にする。`spec_files` は使えない。
    - `entry_symbol` は、そのファイルを crate の根とした関数の path にする（ファイルの直下なら `calc_fee`、中の `mod shipping` にあれば `shipping::calc_fee`）。
    - `allowed_assumptions` には、証明せずに置く前提だけを書く（`assume` か、`external_body` などを付けた関数の名前）。関数は path でなく最後の名前で照らすので、同じ名前の関数は全て前提になる。
    - 次の本文は、宣言しても `成功` にならない。対象の実コードを書き換えて避けず、そのまま渡して `run-checks` の理由を報告する。正本は `checks_verus.rs` の `detect_loophole`。
      - `admit` という名前（証明の省略でない、同じ名前の関数も）。
      - `struct`・`impl`・`mod` など関数でないものに付けた `external` 系の属性と、本文の全体に掛かる `#![…]` の Verus の属性。
      - `#[verus::trusted]`・`assume_termination` など、答えを変えないと確かめていない Verus の属性。
      - マクロを定義する本文の中の、Verus の属性・`axiom`・`assume_specification`・`${…}` と、括弧の中（マクロの定義や引数、`mod` の中）の `verus!`。
      - `#!` で始まる 1 行目（`#![` は除く）。
    - 仕様注釈と証明は書かない（`implement` の役）。コメントと文字列の外に ASCII でない文字があるコードは、固定した版の Verus が異常終了するので受けない。
  - `lemmascript` のモデルは、性質ごとに `query_ref`（検査する `.ts` か `.mts` 1 つ。対象の実コードを変えずに state dir へ写したもの）と `code_target` を持ち、`query_ref` と同じディレクトリに証明ファイルを置く。受ける形の正本は `formal-method-core` の `checks_lemmascript.rs` で、外れれば `check-model` が欠陥で返す。
    - 証明ファイルの名前は、`query_ref` の `.ts` を落として `.proof.lean` を付けたもの（`fee.ts` なら `fee.proof.lean`、`fee.mts` なら `fee.mts.proof.lean`）。実コードと一緒にある証明を変えずに写す。無ければこの性質を検査できないので、その理由を報告する。ファイル名は英数字と `_`・`.`・`-` だけで、`-` と `.` から始めない。
    - `source_files` は `query_ref` の 1 つ、`spec_files` は証明ファイルの 1 つだけにし、どちらも `digest` は写した本文の `sha256:<16 進>` にする。`check-model` には両方の本文を渡す。
    - `entry_symbol` は、対象の関数の名前にする。`//@ ensures` の無い関数は検査できない。
    - `allowed_assumptions` は空にする。標準の公理のほかに依存する証明は `成功` にならない。
    - 受ける TypeScript と `//@` は一部だけで、外れた本文は `run-checks` で `unsupported_syntax` になる。対象の実コードを書き換えて避けず、理由を報告する（[LemmaScript の判定](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#契約と不変条件coreschemajson)）。
    - 仕様注釈と証明は書かない（`implement` の役）。

## 手順

1. `out/inventory.json`・`out/request.json`・`out/manifest.json` を読む（前段の作業記録は読まない）。`formal-method-core check-verifiability` の出力の `blocked` にある性質はモデルにせず、対応表に `対応なし` の行で残す（検証を妨げる構造が残るモデルの成功は、元の性質を確かめたことにならない）。
2. 残りの形式化する性質ごとに `formal-method-core select-method` へ事実を渡して手法を引き、性質の `facts` と `formalism` に残す。無界の証明で示す性質（証明の素材を使う、またはパラメータに対する一般性・`inductive_property`）には、手法によらず `inventory_property_ids` を書く。無いと、どの性質の証明か決まらず、`check-model` が `obligation-property:<性質 id>` を返す。素材が無ければ `certificate` を `none` と書く（欄を落とすと `certificate-unreadable:<性質 id>` になる）。続けて `formal-method-core partition-models` へ性質ごとに `id`・`source_ids`・`formalizable`・`formalism` だけを渡し、対象 `model_id` と担当 `property_ids` を決定する（手法が違う性質は別のモデルになる。`bound-needs-certificate` の性質は `formalism` を渡さず、既定の `smt-lib` のモデルに入れる）。
3. モデルごとに `formal-method-core mapping-rows` へ `out/inventory.json` の要素と、そのモデルが担当する性質をそのまま渡し、対応表の骨組みを得る。
4. モデルの `formalism` に従い（`smt-lib` は SMT-LIB の query（ポテンシャルの候補では `check-model` が作る query）、`tla+` は `.tla` と `.cfg`、`alloy` は `.als`、`asp` は `.lp`、`isabelle-hol` は `.thy` と `ROOT`、`lean4` は `.lean` と `lean-toolchain`、`verus` は `.rs`、`lemmascript` は `.ts` か `.mts` と `.proof.lean`）、モデル本体・query ファイル・`properties[].clauses`・対応表の下書き（形式化できない性質は `形式検証でない確認`、対応を作れないものは `対応なし`、扱わないものは `範囲外` として残す）を作成する。`bound-needs-certificate` の性質は、上の「ポテンシャルの候補」に従って候補を探す。
   - `verus`・`lemmascript` の `code_target` の `language` と `allowed_assumptions` は、`out/request.json` の `code_verification` に条件があればその範囲に収める。収まらなければ条件を広げず、問いにする。`ci_command` には、対象の repo で同じ証明を検査し、[実コードの検証の進め方](../../references/code-contract.md#ci-への組み込み)の条件を満たすコマンドを書く。決められなければ `null` にする。
5. `formal-method-core check-model` で照合し、欠陥（`ok: false`）があれば修正して再照合する。
6. `meta.input_digests` に参照した前段契約の指紋を載せ、`formal-method-core validate-contract` で `ContractModel` と `ContractMapping` の適合を検証してから `out/models/<model_id>.json` と `out/mapping.json` を確定する。

## 禁止

- 組合せを自力で「許される・禁止された・対応できていない」に分類しない（`check-model` が決定的に分類する）。
- 検証ツールで検査を実行しない（`probe-tools` で版を見るのと、`find-potential` で候補を探すのはよい。どちらも検査の判定を作らない）。自分のモデルを確認済みと書かない。
- 出所の量化・否定・順序が 2 通りに読める箇所を独断で決めず、問いにする。
