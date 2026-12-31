---
name: fm-plan
description: >
  fm-run の計画段（状態空間 4: plan）を担う内部スキル。確定済みの out/inventory.json・out/models/*.json・out/mapping.json・out/partitions.json から、
  性質ごとの道具選定・検査対象ごとの時間上限と範囲・検出能力確認用の変異を設計し、
  formal-method-core（select-method / plan-skeleton / check-plan / check-verifiability / validate-contract）で単体検証を完結させて out/plan.json を確定する。
  確定した out/plan.json は単独で formal-method-core run-checks に渡して再現実行・再実行できる。
  対象外: 性質抽出・モデル本体作成・依存グラフ分割・ソルバ直接実行・独立確認（Use internally when authoring and standalone-verifying out/plan.json before running solver checks）.
disable-model-invocation: true
user-invocable: false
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
| 出力 | `out/mutations/*.smt2` | 検出能力確認用の変異 query ファイル（z3） |
| 出力 | `out/mutations/<変異 id>/<元のファイル名>` | 検出能力確認用に変えた `.tla` か `.cfg`（tlc） |

## 使う Rust サブコマンド（`formal-method-core`）

1. `select-method`: 性質ごとの事実（種類・状態空間の大きさ・SMT で書けるか・証明の素材）から、手法（`formalism`）・`adapter`・保証・理由コード・助言を決定的に返す。選べない性質は `adapter: null` と選べない側の理由コードを返す。
2. `plan-skeleton`: モデル・採択済み分割・対象ごとの時間上限から、検査（`checks`）・`sanity`・不足対象（`missing_targets`）の骨組みを決定的に組み立てる（変異は本スキルが設計する）。
3. `check-plan`: 道具選定の網羅・選定の記録（手法・理由コード・理由）の整合と、残した事実（`facts`）から表で引き直した理由コードとの一致・検査の `adapter` と選定の一致・ID 名前空間の一意性・依存グラフの非循環・`tool_time_limit_seconds` 上限・`sanity` 網羅・`input_refs`・変異（本文の有無・`expected_violation`、z3 は query の構文と `:named` 節一致、tlc は置き換え先）を単体で機械照合する。tlc の変異の cfg・仕様の中身は `run-checks` が流す前に照らす。
4. `validate-contract`: 組み立てた `out/plan.json` が `$defs/ContractPlan` に適合することを検証する。
5. `check-verifiability`: 直すまで検証しない性質（`blocked`）を得る。

## 手順

1. `out/inventory.json`・`out/models/*.json`・`out/mapping.json`・`out/partitions.json` を読む（前段の作業記録は読まない）。
2. 形式化できる必要な性質（問い依存を除く）ごとに `selection` を設計する。
   - 性質の事実（種類・状態空間の大きさ・SMT で書けるか・証明の素材）を判断し、`select-method` に渡して手法・`adapter`・理由コードを得る。表を役が上書きしない。`selection[]` には判断した事実を `facts` に、結果を `chosen`（`tool` は `adapter`、`formalism`・`guarantee`・`reason_code`・`reason`＝なぜその手法・検証器か。助言は `reason` に含める）に写す。`check-plan` が `facts` から表で引き直した理由コードと `reason_code` が違えば欠陥にする。
   - 数量の上界の素材が `potential` のとき、`smt_expressible` は「[ポテンシャルの義務](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#ポテンシャルの義務477) の対象の形で書けるか」と読む。モデルの性質が `potential` を持つなら、そのモデルの性質の `facts` を選定に写す（素材を `none` と判断すると、候補があるのに選べない性質になるため）。
   - 助言 `check-state-count-first` が付いても、計画段では状態数を数えず、`facts` の判断のまま計画を確定する。`run-checks` が TLC の検査の出力から状態数を読み（z3 など状態を列挙しない検査は理由 `not_tlc_check` だけを残し）、`out/checks/<検査 id>.json` の `payload.state_estimate` に記録する（検査は `checks[].inventory_property_ids` にその性質を含む `kind: property` のもの）。
   - モデルの `formalism` は fm-model が `facts` から決めたもので、検査の adapter はその手法の adapter になる（`smt-lib` は `z3`、`tla+` は `tlc`、`alloy` は `alloy`、`asp` は `clingo`、`isabelle-hol` は `isabelle`、`lean4` は `lean`、`verus` は `verus`、`lemmascript` は `lemmascript`）。fm-plan は手法を決めない。表が選んだ手法のモデルが無いと `adapter-mismatch` になり、fm-plan の中では直せない。計画を確定せず停止として報告し、未検証に残す。SMT で書ける安全性・小さい数量の上界は表が `z3` を選ぶので、TLC の無い環境でも止まらない（選ばなかった `tla+` は `select-method` の `not_chosen` に残るので、その理由コードを `chosen.reason` に写して「黙って切り替えない」記録にする。写しの照合は `check-plan` では行わない）。tla+ の検査の `.cfg` は、モデルの性質の `config_ref`（`check-model` が照らしたもの）を `plan-skeleton` の性質の `config_ref` に、補助 `.tla` は `extra_refs` に、そのまま渡して検査の `input_refs` に写す。`check-plan` の `models[]` にも同じ値を渡し、`config_ref` が `input_refs` に無い、または `query_ref` と同名でない（TLC は cfg と同名の `.tla` を主に走らせる）計画、`models[].config_ref` が無い tla+ の検査を欠陥にする。`run-checks` も `out/models` の値と照らし、違えば走らせない。
   - `alloy`・`asp`・`verus` の性質は `query_ref` だけを `plan-skeleton` に渡す（`extra_refs` は付けない）。`check-plan` は、検査の `input_refs` がその 1 つちょうどであることを照らす。
   - `isabelle-hol` の性質の `isabelle`（対象定理と入力版）は、`plan-skeleton` の性質と `check-plan` の `models[]` にそのまま渡し、`check-plan` の `smt_files` に全ての入力の本文を入れる。`check-plan` は `check-model` と同じ照合（書き方の文法を含む）を計画の時点の本文でやり直し（モデルの確定後に入力が変われば `isabelle-digest` で落ちる）、検査の `input_refs` が `isabelle.files` と過不足なく一致することも照らす。
   - `lean4` の性質は、`query_ref` と同じディレクトリの `lean-toolchain` を `extra_refs` に入れて `plan-skeleton` と `check-plan` の `models[]` に渡す。`check-plan` は、検査の `input_refs` が `.lean` と `lean-toolchain` の 2 つちょうどであることを照らす。
   - `lemmascript` の性質も同じで、`extra_refs` には、`query_ref` と同じディレクトリの証明ファイル（モデルの性質の `code_target.spec_files` の `ref`）を入れる。`check-plan` は、検査の `input_refs` がその 2 つちょうどであることを照らす。
   - 選べない性質（`adapter: null`・`chosen.tool: "none"`）は、`plan-skeleton` の入力 `excluded_property_ids` に入れて検査と sanity を作らせず、`check-plan` の入力 `blocked` にもその性質 id を入れる。モデルの性質に `query_ref` が無ければ、`plan-skeleton` と `check-plan` の `models` にその性質を渡さない（検査する query が無いため）。結果の集約では、その性質に `no_suitable_tool: true` を渡す（`未実行`。理由コードは `out/plan.json` の `selection` に残る）。
   - `check-verifiability` の出力の `blocked` にある性質は、`selection` を作らず、`check-plan` の `eligible` にも入れず、同じく `excluded_property_ids` と `check-plan` の `blocked` に入れる。検査を残すと、`run-checks` が計画の全体を拒んで何も流さない。
   - 検証器が実行環境にあるかは計画段で調べない（検証ツールを実行しない）。無い検証器の検査も計画には残し、`run-checks` が実行時に `未実行` と理由コードで止まる。導入を試みず、別の手法へ黙って切り替えない。
   - sanity は `z3` の検査の性質だけ、変異は `z3` と `tlc` の検査の性質だけに置く。それ以外に置いた計画は `check-plan` が欠陥にする。ポテンシャルの候補の性質では、モデルの性質の `sanity` をそのまま `plan-skeleton` に渡し、その query の本文を `check-plan` の `smt_files` に入れる（無いと `missing-sanity`・`input-missing` になる）。
   - 候補には実行基盤（`role: "実行基盤"`、Rust）と検証器（`role: "検証器"`、adapter ID `z3`・`tlc`・`alloy`・`clingo`・`lean`・`isabelle`・`verus`・`lemmascript`）を必ず含め、扱える性質・得られる保証・実行環境・検査範囲・見積りを書く（測れない値を `0` にしない）。
   - 性能比較を主張する場合だけ `performance_claim` と比較条件 `comparison_basis` を明記する。
3. 検査対象（モデルの性質・部分契約・合成条件）ごとに `tool_time_limit_seconds`（1 以上 `TOOL_TIME_LIMIT_MAX_S` 以下の整数秒）・前提（`assumptions`）・範囲（`scope`）を定める。ポテンシャルの候補の検査は義務ごとにも z3 を起こすので、上限に義務の数（1 ＋ 遷移の数 ＋ 状態の数）に比例した分（1 義務あたり約 0.1 秒）を足す。コンテナの起動の時間は上限に数えない。補題の検査は z3 を 2 回起こすので、2 回分を見込む。
   - 検査の `expected`（`unsat`）・`input_refs`・`inventory_property_ids` は `plan-skeleton` の出力のまま使う。z3 の検査の `expected` を変えると `run-checks` が流さない。z3 の `kind: property` の検査の `input_refs` は、モデルの性質の `query_ref` 1 つだけにする（`smt-lib` の性質には `extra_refs` を渡さない）。sanity の `expected` は書かないか `sat` にする。
   - `成功` を数えるのは、当たる `kind: property` の検査がある性質だけ。確かめる性質の id は検査の `inventory_property_ids` に要り、モデルの性質にも同じ欄があれば、そこにも要る。
4. 必要な性質ごとに検出能力確認用の変異（`mutations`）または作れない理由と代替手段（`unavailable`）を設計する。`alloy`・`clingo`・`isabelle`・`lean`・`verus`・`lemmascript` の検査の性質は変異を作れないので、`unavailable` に「変異は z3 と tlc の検査でしか実行できない」旨と、検出能力が未確認になることを書く。
   - 1 つの性質を複数の検査（`kind: property`）で確かめるなら、検査ごとにそれを検出器（`detector_check_id`）とする変異を置く。変異の無い検査が残ると、その性質の検出能力は未確認になる。
   - 変異の `expected_violation` は、z3 でも tlc でも `sat`（違反が出る）にする。
   - z3 の変異 query は元の性質 query と同じ `:named` 節名集合を保ち、`role: "rule"` の節の項だけを変更する。構文を壊す変異は作らない。
   - ポテンシャルの候補の性質は、上の `role: "rule"` の例外になる。節は `obligations`（`role: "goal"`）1 つなので、機械が作った query を写し、その中の遷移 1 つの前提か更新を変える。上界は変えない（規則を見る力と関係なく違反が出るため）。
   - z3 の変異は、末尾に `(check-sat)` を 1 つだけ置き、禁止コマンドと並列設定を書かない。
   - tlc の変異は、検出器の検査の `input_refs` にある `.tla` か `.cfg` を 1 つ写し、規則の側（遷移・初期状態・定数など）を 1 か所だけ変える。性質の定義と cfg の性質名は変えない。定義を変えると、検査の力と関係なく違反が出て検出に数えられうるが、これを機械で見つける段は無い。
   - tlc の変異は `out/mutations/<変異 id>/<元のファイル名>` に置いて `mutation_ref` に書く（ファイル名で置き換え先が決まる）。`check-plan` の `smt_files` に `mutation_ref` の path をキーにして本文を入れる。流し方・判定の向き・残る制約は [設計の「TLC の実行」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#tlc-の実行383) の「性質の変異」以下にある。
   - 変異 ID は性質 ID を含めて一意にし、`confirm-` で始めない。
5. `formal-method-core plan-skeleton`（モデルの `formalism` から各検査の `adapter` を決める）で `checks` と `sanity` の骨組みを組み立て、設計した `selection`・`mutations`・`unavailable` と合わせて `formal-method-core check-plan` で単体検証する。欠陥（`ok: false`）があればソルバ実行の前に修正して再照合する。
   - 骨組みの `checks[].inventory_property_ids`（検査が確かめる性質）は書き換えない。`aggregate` は記録の無い検査が当たる性質をこの値から引くので、違うと確かめていない性質が `検証済み` になる。`check-plan` は、`models` と `partitions` から同じ規則で引いた値と違う検査を欠陥にする。分割を採ったら、`plan-skeleton` に渡した `partitions` をそのまま `check-plan` にも渡す（無いと契約・合成の検査が欠陥になる）。
   - 実コード直接検証（`verus`・`lemmascript`）を含む計画では、`$defs/ReviewPolicy`（`review_policy`）と `$defs/ApprovalGate`（`approval_gate`）を `payload` に設定する。標準経路では `review_policy`（`author_model_family`、`stages: ["pre_plan", "post_proof"]`、`min_distinct_model_families: 2`、`require_callsite_check: true`、`lightweight_unreviewed: false`）と `approval_gate: { "status": "draft", "spec_annotated_only": true, "approved_at": null }` を置く。単一の純粋関数など小規模・低リスクで計画書と独立レビューを省く軽量パスでは `review_policy.lightweight_unreviewed: true` とし（`approval_gate` は省く）、報告上で `unreviewed_tool_proof` として本証明と厳格に区別する。
6. `meta.input_digests` に参照した前段契約の指紋を載せ、`formal-method-core validate-contract` で `$defs/ContractPlan` への適合を確認してから `out/plan.json` を確定する。

## 確定済み計画の単独実行・再実行

確定した `out/plan.json` は独立した状態空間であり、上流をやり直さずにそのまま `formal-method-core run-checks` へ渡して実行・再実行できる。

- **初回実行**: `state_dir` を指定して `formal-method-core run-checks` を呼ぶと、`out/plan.json`・`out/models/` および計画が参照する query / 変異ファイル（`input_refs`・`mutation_ref`）から全検査・`sanity`・変異を実行し、`out/checks/*.json` を確定する。
- **再利用と再開**: 同じ `out/plan.json` と入力指紋で再度 `run-checks` を呼ぶと確定済み検査は自動再利用され、残りの検査を進められる（`max_checks` / `budget_seconds` 指定可）。入力か image が変わった検査、記録が無い検査、始められずに `未実行` になった検査、記録の `rerun` が null でない検査は流し直す。それ以外は、起動した後に止めた `未実行` も再利用される。
- **再実行**: `force: true` を指定して `run-checks` を呼ぶことで、同一計画を再現性を持って再実行できる（検査と変異は、その検証器の image があるときだけ走る。`lean` は、`lean-toolchain` が固定する版の image が要る）。
- **検証器が無い環境**: 検査の `adapter` ごとに道具を準備し、準備できない検査は実行せず `未実行` の記録（`unavailable_reason` に理由コードと詳細）を書く。道具を用意して再度 `run-checks` を呼べば走る。

## 禁止

- 計画段階で検証ツールを実行しない（見積り計測のためにも動かさない）。
- 自分の計画を確認済みと書かない。
- 他の状態空間の契約ファイルや台帳を書き換えない。
