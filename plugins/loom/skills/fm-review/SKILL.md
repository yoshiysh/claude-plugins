---
name: fm-review
description: >
  fm-run の確認段（状態空間 6: reviews）を担う内部スキル。作成側と分離した別モデルで、
  観点（extraction / fidelity / composition / nonformal など差し替え・追加可能な観点）ごとに独立確認を行い、
  formal-method-core（omission-candidates / review-tally / validate-contract）を使って out/reviews/*.json を確定する。
  作成側の作業記録や会話履歴は受け取らない。
  対象外: 抽出・モデル化・分割・計画・ソルバ実行・成果物の修正（Use internally when running aspect-based independent review into out/reviews/*.json）.
disable-model-invocation: true
user-invocable: false
---

# fm-review（観点別の独立確認）

作成側とは独立した別モデル（呼び出し元の router が別モデルを割り当て、`reviewer_model` に記録する）で、確定済みの契約ファイルと対象ファイルを観点（`aspect`）ごとに照合し、`out/reviews/<aspect>.json`（2 段階・複数系統時は `out/reviews/<stage>--<aspect>--<model_family>.json`、`$defs/ContractReviews`）を確定する。

共通の義務（読む範囲・書く場所・禁止事項・秘密値の扱い）は [共通義務](../../references/common-obligations.md) に従う。

## 入力と出力（資料分離 INV-V5）

| 区分 | パス（`stateDir` 相対） | 説明 |
|---|---|---|
| 入力（許可） | `out/request.json`, `out/manifest.json`, `out/inventory.json`, `out/models/*.json`, `out/mapping.json`, `out/partitions.json`, `out/plan.json`, `out/checks/*.json` | 観点ごとに必要な確定済み契約ファイルのみ |
| 入力（許可） | `out/models/*.smt2`, `out/partitions/*.smt2`, `out/models/<model_id>/` の `ROOT`・`.thy` | 上記契約の `query_ref`・`isabelle.files` 等が参照する検証 query・theory（`fidelity` / `composition` 観点） |
| 入力（許可） | tla+ の `.tla`・`.cfg`（`out/plan.json` の検査の `input_refs` が参照するもの。補助の `.tla` を含む） | TLC が読む仕様と設定（`fidelity` 観点） |
| 入力（許可） | alloy の `.als`（`out/plan.json` の検査の `input_refs` が参照するもの） | Alloy が読むモデル（`fidelity` 観点） |
| 入力（許可） | asp の `.lp`（`out/plan.json` の検査の `input_refs` が参照するもの） | clingo が読む事実と規則（`fidelity` 観点） |
| 入力（許可） | lean4 の `.lean`・`lean-toolchain`（`out/plan.json` の検査の `input_refs` が参照するもの） | Lean が読む定理と版（`fidelity` 観点） |
| 入力（許可） | verus の `.rs`（`out/plan.json` の検査の `input_refs` が参照するもの） | Verus が読む実コードと仕様注釈（`fidelity` 観点） |
| 入力（許可） | lemmascript の `.ts`・`.mts` と `.proof.lean`（同上） | LemmaScript が読む実コードと `//@` の仕様注釈、Lean の証明（`fidelity` 観点） |
| 入力（許可） | 対象ファイル（`out/request.json` の `targets` のうち `scope` の範囲のみ。`callsite` 観点の呼び出し元ファイルも、ここに入っているものだけ） | `out/manifest.json` で指紋固定された出所照合用の一次資料 |
| 入力（許可） | 前の run の `out/inventory.json`（`out/manifest.json` の `previous.state_dir` の下。`previous` があるときだけ） | 前の run からの性質の弱まりを見る（`extraction` 観点）。`stateDir` の外なので `passed_inputs` には記録しない |
| 出力 | `out/reviews/<aspect>.json`（2 段階・複数系統時は `out/reviews/<stage>--<aspect>--<model_family>.json`） | 観点ごとの独立確認契約（`$defs/ContractReviews`） |

**受け取らない・読まないもの（資料分離）**: 作成側の作業記録（`worklog.json` 等）・返り値・会話履歴・`attempts/`・`calls/`・`decisions.tsv`。`passed_inputs`（`$defs/InputDigest` 配列）には受け取った前段契約ファイル（`contract`, `path`, `digest`）のみを記録する（対象ファイルの指紋は `out/manifest.json` 契約を経由して固定される）。

## 使う Rust サブコマンド（`formal-method-core`）

1. `omission-candidates`: `fidelity` 観点で、モデル・対応表・節のいずれにも現れない `inventory` 要素の漏れ候補を決定的に導く。
2. `review-tally`: 確認項目（`items`）と指摘（`findings`）から、観点全体の `result`（`成り立つ`・`成り立たない`・`確認できず`）を決定的に集計する。
3. `validate-contract`: 組み立てた `out/reviews/*.json` が `$defs/ContractReviews` に適合することを検証する。

## 観点の一覧と拡張口

各観点は互いに独立しており、観点ごとの入力契約と `out/reviews/*.json` のみで閉じる。新しい観点の追加や差し替えは他スキルや他観点へ影響しない。

| `aspect` | 主な入力契約 | 確認する点 |
|---|---|---|
| `extraction` | `request`, `manifest`, `inventory`, 対象ファイル | 要求・目標・状態・制約の洗い出し漏れ（`omission`）・過剰追加（`addition`）・行範囲不一致・`formalizable: false` の妥当性・書かれている遷移や条件を問いに変えた箇所。下の診断と前の run の点 |
| `fidelity` | `request`, `manifest`, `inventory`, `models`, `mapping`, `plan`, `checks`, 手法ごとの入力（`.smt2`、`.tla`・`.cfg`、`.als`、`.lp`、`ROOT`・`.thy`、`.lean`、`.rs`、`.ts`・`.mts`）, 対象ファイル | 出所とモデルの量化・否定・条件・順序・単位・例外の一致、`forbidden` / `uncovered` の出所整合、`:named` 節の役（`rule`/`premise`/`goal` と参照 `define-fun` 本体）、保証範囲と公平性前提、`omission-candidates` の確認、静的確認の判断項目（`judgments`）。下の手法ごとの点 |
| `composition` | `request`, `models`, `partitions`, `checks`, query（`.smt2`） | 跨ぐ辺の前提・保証の意味の一致、前提の出どころの妥当性、合成条件 query の妥当性 |
| `nonformal` | `request`, `manifest`, `inventory`, 対象ファイル（モデルは読まない） | 形式化できない性質に対する `nonformal_method` の適用と妥当性 |
| `callsite` | `request`, `manifest`, `inventory`, `models`, `plan`, `checks`, 対象ファイル（呼び出し元を含む） | 対象関数単体が仕様を満たしていても、呼び出し元が前提を満たさない値（例: 値引き前金額）を渡していないか、仕様通りに動いても開発者の意図に反する反例がないか。対象に呼び出し元が 1 つも無いか、対象の中で辿れない呼び出し元があれば、その項目を `確認できず` にする。結果が示すのは対象に入っている呼び出し元だけ |

`extraction` で足す点（`check-verifiability` が照らすのは形・行の範囲・手法の表・id の有無だけで、意味は見ない）:

- 診断（`inventory` の `verifiability`）の妥当性。対象にある妨げを見落としていない、`split` で性質の全体を確かめられる、`method` の手法（範囲を限った検査を含む）で扱える、`blocked` に理由がある、改善案が原因の層と箇所に合う。見落としと誤った `split` は、確かめていない性質を成功に見せる。
- `manifest` に `previous` があれば、前の run と同じ id の性質が、前提の追加・範囲の縮小・結論の弱まりで変わっていない。変わっていれば、直したのではなく別の性質を確かめている。

`fidelity` で手法によらず足す点:

- 扱いが `split` の妨げを持つ性質は、分けた部分が合わせて元の性質の全体を覆い、部分ごとにモデルの性質と検査があること。一部だけを検査した成功は、元の性質の成功に見える（分割したかはコードでは照らせない）。

`fidelity` で手法ごとに足す点:

- **smt-lib の補題**（パラメータに対する一般性）: 規則・前提・結論が出典のものであり、出典に無い前提でパラメータの範囲を狭めていないこと。規則・前提の節を 1 つずつ query で読み、結論を導くのに要るか、結論と無関係でないかも自分で見る（`成功` が示すのは、query の形が合い、書かれた規則・前提が矛盾せず、そこから結論が出ることまでで、無関係な補題も `成功` になりうるため）。検査の記録の `performance.static_checks` は、規則か前提を役ごとにまとめて除いた結果だけを示し、同じ役のどの節が要らないかは示さない。`performed: false` なら役ごとの結果も無い。どちらも、要らない節が無いことの根拠にしない。
- **smt-lib のポテンシャルの候補**（性質が `potential` を持つもの）: `state_machine` に出典の遷移の漏れが無く（外した遷移は、対応表の `範囲外` の理由が妥当か）、`initial_condition` と `potential.bound` が出典の初期状態と上界に合うこと（義務はモデルから機械が作るので、モデルに無い遷移や違う上界は検査に現れないため）。
- **isabelle-hol**: 定理の `statement` の前提と結論が出典の条項に対応し、出典に無い前提・両立しない前提（空虚な仮定）が無いこと（isabelle の検査には sanity が無く、空虚な前提でも `成功` になるため）。
- **lean4**: 対象定理の命題（Lean が読んだ形は検査の記録の `proof.statement`）と、命題が使う `.lean` の定義が出典の条項に対応し、出典に無い前提・両立しない前提が無いこと（lean の検査にも sanity が無いため）。
- **verus**: 対象の関数の `requires`・`ensures` が出典の条項に対応し、出典に無い前提・両立しない前提が無く、`ensures` が弱すぎないこと。`allowed_assumptions` の前提が妥当で、検査した `.rs` が対象の実コードと同じであること（verus の検査にも sanity が無く、仕様が空でも `成功` になるため）。
- **lemmascript**: 対象の関数の `//@ requires`・`//@ ensures` と、検査した本文と対象の実コードの一致を、verus と同じ点で見ること。引数の `//@ type <名前> nat` も、0 以上という前提として読む。本文と契約が読む全ての配列の添字について、0 以上かつ長さ未満と言えるかを 1 つずつ見る。本文の添字は、読む位置で成り立つ条件（`requires`、ループの `invariant` と条件、`if`・先に抜ける `return`・`&&`・`||`・`?:` の条件）から、契約の式の添字は、その式の前件と `requires`・ほかの `ensures` から判断する。言えない添字があれば、`成功` でも契約が誤りうる。小数・2^53 を超える数を契約が除いているかも見る（どちらも理由は [LemmaScript の判定の限界](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#契約と不変条件coreschemajson)）。
- **alloy**: `alloy_check` の `assert` と `alloy_premise` の `pred` が出典の性質とその前提を写し、`sig`・多重度・`fact` が出典に無い形で構造を狭めていないこと（式の意味は機械が照らさず、変異も無いため）。
- **asp**: `.lp` の事実の一覧（漏れと余分）・規則・`clingo_example` の違反の例が出典と合い、例が、違反に至る経路のうち書き誤りの起きやすいもの（繰り返したどる規則など）を通ること（機械が確かめるのは、例の通る 1 つの経路で違反が起きることだけのため）。
- **tla+**: 次の点を見る。どれが外れても、TLC は出典と違うものを検査して `成功` になりうる。`tla_property` と cfg の名前の対応は `check-model` が照らすので、ここでは見ない。
  - `tla_property` の定義（EXTENDS 先を含む）が、出典の性質を写している。
  - 状態だけの条件は `INVARIANT` に、時間にわたる条件は `PROPERTY` に置いている（状態だけの条件をそのまま `PROPERTY` に置くと、初期状態しか検査されない）。
  - `Init`・`Next`・公平性が出典と合う。
  - cfg の定数の値・置換・`CONSTRAINT`・`ACTION_CONSTRAINT`・`VIEW`・`SYMMETRY` が、出典に無い形で検査の範囲を狭めていない。
  - 到達できる状態が無い、条件の前提が一度も成り立たないなどで、中身を検査しないまま `成功` になっていない。

## 2 段階・異系統独立確認と保存名規約（P4 #576）

`out/plan.json` に `review_policy` が指定されているとき（実コード直接検証や高リスク対象）は、以下に従う。

- **2 段階の実行**: `review_stage: "pre_plan"`（計画承認前の仕様・具体例・前提レビュー）と `review_stage: "post_proof"`（証明後の仕様・実コード・証明・`callsite` レビュー）の 2 段階で確認する。`pre_plan` では検査の記録（`out/checks/`）がまだ無いので、それを要る項目を作らない。段階ごとの必須の観点と系統の数え方は `$defs/ReviewPolicy` が正本。
- **系統の記録**: `reviewer_model` の系統を `payload.model_family` に、段階を `payload.review_stage` に記録する。系統の単位と値は `$defs/ModelFamily` が正本で、列挙に無い値は契約に適合しない。
- **保存名規約**: 従来の単一レビューは `out/reviews/<aspect>.json`、2 段階・複数系統のレビューは上書きを避けるため `out/reviews/<stage>--<aspect>--<model_family>.json` に確定する。

## 束詰めと上限半減

- 入力束の分割（上限・半減規則・終了条件は [共通義務の束詰めと上限半減の定数](../../references/common-obligations.md#束詰めと上限半減の定数) が正本）、呼び出し期限の監視、および期限内に 1 件も確定できずに閉じた際の上限半減・再分割は呼び出し元の router が担う。
- 本スキルは渡された 1 束（または 1 観点）について評価を完結させ、結果を契約ファイルへ確定する。

## 手順

1. 確認対象の `aspect` に応じた確定済み契約ファイル・参照 query・対象ファイルの指定範囲だけを受け取り、受け取った契約ファイルの指紋を `passed_inputs` に記録する。
2. `fidelity` 観点では `formal-method-core omission-candidates` を実行し、モデルの漏れ候補を得る。
3. 観点ごとの項目を評価し、各項目に `{ ref, result }`（`成り立つ`・`成り立たない`・`確認できず`）を `items` に、確定した指摘と根拠を `findings` に（各指摘は対象の項目の `ref` を持つ）、静的確認の判断項目への回答を `judgments` に記録する。根拠が不足するか範囲外文脈が要る項目は推測せず `確認できず` とする。
4. `formal-method-core review-tally` で `items` と `findings` から観点の `result` を決定的に算出する。
5. `meta.input_digests` と `payload`（`aspect`, `reviewer_model`, `passed_inputs`, `items`, `findings`, `judgments`, `result`。`review_policy` がある場合は `review_stage`, `model_family` も含む）を組み立て、`formal-method-core validate-contract` で `$defs/ContractReviews` への適合を確認してから `out/reviews/<aspect>.json`（2 段階・複数系統時は `out/reviews/<stage>--<aspect>--<model_family>.json`）を確定する。

## 禁止

- 作成側と同一モデルで起動されたまま自己確認を進めない（別モデル割り当ては呼び出し元 router が担保し、`reviewer_model` に実モデル名を記録する）。作成側の作業記録や会話を読まない。
- 確認対象の契約（`inventory`, `model`, `mapping`, `partitions`, `plan`）や対象ファイルを修正しない。
- 検証ツールを実行しない。他観点の判定を混ぜない。
