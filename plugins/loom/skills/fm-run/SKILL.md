---
name: fm-run
description: >
  検証の対象（要求文書・仕様書・コード・状態遷移）と目標を受け取り、形式手法で確かめられる性質の抽出・モデル化・分割・計画・ソルバ実行・独立確認・原因分類・判定集約を、
  状態空間ごとの内部スキル群と Rust コア（formal-method-core）で順に実行し、検証できた範囲・反例・原因・未検証・記録への参照を構造化した結果として返す。
  「この要求を形式検証して」「この状態遷移に抜けや到達できない終点が無いか機械的に確かめて」
  「この制約が矛盾しないか SMT で確かめて」「別のスキルから対象と目標の JSON を渡すので検証結果を返して」
  「止まった fm-run の run を再開して／結果を見せて」といった依頼なら使うこと
  （Use when formally verifying requirements, specifications, code, or state machines with an SMT-based pipeline）。
  対象外: 単体テストの作成、通常のコードレビュー、PRD・仕様書の作成やレビュー、形式手法の一般的な説明や道具の比較の質問、
  対象の修正、法令・規格への適合の認証。
disable-model-invocation: true
user-invocable: false
---

# fm-run

依頼元（人または別のスキル）から対象と目標を受け取り、状態空間 0〜8 の契約ファイル（`out/*.json`）と `formal-method-core`（Rust CLI）を介して、形式手法で確かめられた範囲と確かめられなかった範囲を区別した結果を返す薄い router スキルである。

振る舞いの正本は仕様 [`docs/specifications/formal-method.md`](https://github.com/yoshiysh/claude-plugins/blob/main/docs/specifications/formal-method.md)、アーキテクチャの正本は [`docs/design/verification-split.md`](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md)、契約スキーマおよび全サブコマンド入出力型の正本は [core.schema.json](references/core.schema.json)、共通義務および束詰め定数の正本は [共通義務](../../references/common-obligations.md) である。

このスキルは対象を変更しない。結果だけで、利用者の意図への適合や対象の実装との一致を断定しない。

## 役と境界

| 役 | 実体 | すること | しないこと |
|---|---|---|---|
| router（司令塔） | このスキルを読む session | 依頼の受付・状態空間 0〜8 の順次実行・再開判定・別モデル割り当て・束詰めと上限半減・結果提示 | 判定の書き換え・台帳の手編集・対象の変更・担当役の代行 |
| Rust コア CLI | `formal-method-core` | 受付（`intake`）・鮮度判定（`status`）・台帳/判断ログ・各種決定的照合・ソルバ並列実行（`run-checks`）・判定集約（`check-det`/`aggregate`/`render`） | 意味の判断 |
| 内部スキル群 | `fm-extract`・`fm-model`・`fm-decompose`・`fm-plan`・`fm-review`・`fm-diagnose` | 各状態空間の判断作業を行い、契約ファイルを `validate-contract` で検証して確定する（`inventory` は `check-inventory` が書く） | 自己確認・ソルバ直接実行・他スキル参照・呼ぶ側依存分岐 |

## 依頼の受け方（SP-FORMALMETHOD-001）

依頼の項目は 5 つ（対象 `targets`・目標 `goals`・既知の要求 `known_requirements`・検証範囲 `scope`・時間の上限 `time_limit_seconds`）とする。形は `$defs/IntakeRequest` に従う。

1. **別のスキルが依頼 JSON を渡したとき**: 依頼 JSON を書き換えずに `intake` 入力の `request` 欄へ入れて呼ぶ。
2. **人が自然文で頼んだとき**: 文に書かれた値だけで依頼の下書きを作り、依頼元に確認を得てから `intake` を呼ぶ。文に無い任意の項目・時間上限・範囲を推測で補わない。
3. **対象か目標を特定できないとき**: `intake` を呼ばず、足りない項目（対象の場所・目標の文・矛盾の解消）を尋ねて終える。作業ツリーのファイルを推測で対象に選ばない。
   - 呼び出し元の確認（`callsite` 観点）を求められたら、確かめる呼び出し元のファイルも `targets` に要る。`scope` は `targets` の中を絞る欄で、対象を足せない（`scope.include` を使うなら、呼び出し元もそこに挙げる）。人の依頼では、`intake` の前に作業ツリーで対象の名前を検索し、見つけた呼び出し元の候補を示して、`targets` に入れるかを尋ねる（答えなしに足さない）。別のスキルの依頼 JSON には足さない。
4. **既存 `stateDir` の再開・結果確認を頼まれたとき**: `formal-method-core status` で確定済み状態空間と指紋鮮度を確認する。`stateDir` が示されていなければどの run かを尋ねる。

## 実行環境と CLI の呼び方

Rust 実行体 `formal-method-core` と、検証器を動かすコンテナの実行環境（Docker か Apple の `container`）が必要である。実行体は環境変数 `FORMAL_METHOD_CORE_BIN` または `PATH` から探す。無ければ同じ plugin の crate から導入する。

```bash
cargo install --locked --path [SKILL_DIR]/../../crates/formal-method-core
```

すべてのサブコマンドは標準入力に 1 つの JSON を渡し、標準出力の 1 行の JSON を受け取る（入力誤りは標準エラーに 1 行出して exit 2）。各サブコマンドの厳密な入出力型は [core.schema.json](references/core.schema.json) の `$defs/<PascalCase>Input` / `$defs/<PascalCase>Output` に従う。

`intake` 呼び出し時は、一意な `run_id`（例: `run-<UTC日時>-<乱数>`）を採番し、`state_dir`（下の置き場）・`workspace`（作業ツリー根）・`request`（依頼 JSON）・`created_at`（ISO 8601 時刻）を包んで渡す。

```bash
formal-method-core intake <<'JSON'
{"state_dir":"<state_dir>","run_id":"<run_id>","workspace":"<workspace>","request":{...},"created_at":"<ISO8601>"}
JSON
```

### 状態の置き場

| 呼ばれ方 | `state_dir` |
|---|---|
| loom の run から（呼び手が loom の stateDir を渡す） | `<loom の stateDir>/out/fm-run/<run_id>`（黒板の中。絶対 path で渡す） |
| 単独で（黒板が無い） | `.formal-method/runs/<run_id>`（作業ツリー根から） |

- loom の段から呼ばれたのに loom の stateDir が分からなければ、作業ツリーに置かずに呼び手へ尋ねる。結果を返すときは `state_dir` を絶対 path で示す（loom の `design_trace` の `evidence` に写すため）。
- 置き場には run ごとのディレクトリだけを置き、一覧のファイルは作らない（run は置き場を列挙して導く）。
- 前からある `.formal-method/runs/<run_id>` の run は、その path のまま `status` で読み、再開する。黒板へ移したり消したりしない。
- `intake` は、ディレクトリの対象を読むとき、`.formal-method`・この run の `state_dir`・黒板の `fm-run` の置き場を外す（`manifest` の `excluded` に載る）。

## 状態空間 0〜8 の実行手順

1 つの検証作業は `stateDir`（[状態の置き場](#状態の置き場)）で管理する。各段の開始前・再開判定・停止判断は `formal-method-core decision-log`（`action: "append"`）で `decisions.tsv` に記録する。

| # | 状態空間 | 契約ファイル（`stateDir` 相対） | 実行主体（router が呼ぶもの） |
|---|---|---|---|
| 0 | `request` / `manifest` | `out/request.json`, `out/manifest.json` | `formal-method-core intake` |
| 1 | `inventory` | `out/inventory.json` | `/loom:fm-extract` |
| 2 | `model` / `mapping` | `out/models/*.json`, `out/mapping.json` | `/loom:fm-model` |
| 3 | `partitions` | `out/partitions.json` | `/loom:fm-decompose` |
| 4 | `plan` | `out/plan.json` | `/loom:fm-plan` |
| 5 | `checks` | `out/checks/*.json` | `formal-method-core run-checks`（依頼に `time_limit_seconds` があれば `budget_seconds` に必ず引き継ぐ） |
| 6 | `reviews` | `out/reviews/<aspect>.json`（2 段階・複数系統時は `out/reviews/<stage>--<aspect>--<model_family>.json`） | `/loom:fm-review`（`pre_plan` は[段 5 の前](#計画承認前の独立レビューと承認ゲート段-4-と段-5-の間)） |
| 7 | `causes` | `out/causes.json` | `/loom:fm-diagnose` |
| 8 | `result` | `out/result.json`, `report.md` | `formal-method-core check-det` → `aggregate` → `render` → `validate-contract(result)` で確定保存 |

### 検証を妨げる構造の診断（段 1 の後）

段 1 の後と再開時に `formal-method-core check-verifiability` へ `state_dir` を渡し、段 2 以降へ進める性質を決める。

- `ok: false` なら段 1 へ戻して直す。
- 段 2〜5 で検証するのは `proceed` の性質だけにする。`blocked` の性質が計画に残ると、`run-checks` が何も流さずに拒む。形式化しない性質（`formalizable: false`）は、これまでどおり段 6 で確かめる。
- `proceed` が 0 件で、形式化しない性質も無ければ、段 2〜7 のうち段 6 の `extraction` だけを流し、段 8 で `停止` の結果を組み立てる（誤った `blocked` を確かめる段が他に無い）。形式化しない性質があれば、その対応表と確認に要る段も流す。
- 段 8 では、`blocked` の性質も `aggregate` の `properties` に渡す。`aggregate` は `blocked` の性質と、前の run から抜けた性質と、渡されなかった性質を成功に数えない。出力の `verifiability` は `result.verifiability` にそのまま写す（`render` が箇所・原因の層・改善案を出す）。写さないと、依頼元はどこを直せばよいか分からない。`null` は診断と照らせなかったことなので、`result.unverified` に載せる。
- 依頼元が対象を直した後の再検証は、新しい `run_id` と `state_dir` で始め、`intake` の `previous_state_dir` に前の run の `state_dir` を渡す。渡さないと、直す代わりに消した性質に気づけない。

### 計画承認前の独立レビューと承認ゲート（段 4 と段 5 の間）

`out/plan.json` に `review_policy` があり `lightweight_unreviewed` が `false` で、`stages` に `pre_plan` があるときに行う。証明の後に回すと、誤った仕様のまま証明を作る。

1. [別モデルの割り当て](#独立確認段-6と原因分類段-7の-router-責務)に従い、`/loom:fm-review` を `review_stage: "pre_plan"` で起動する。観点は `extraction` が必須で、渡すのは段 0〜4 の契約と対象ファイル（検査の記録はまだ無い）。
2. `formal-method-core status` の `reviews` が `invalid` でなく、`problems` に `pre_plan` の不足が無いことを確かめる。差し戻した後は、段 6 まで作り直せない `post_proof` の古い記録で `stale` になるが、`pre_plan` の不足が無ければ進んでよい。`next_space` は `checks` を先に示すので、不足の判断に使わない。不足があれば、足りない系統のレビューを起動する。
3. `pre_plan` の[有効な記録](#独立確認段-6と原因分類段-7の-router-責務)を `check-det` の `reviews` に渡す（`review_policy` は渡さない）。全ての `result` が `成り立つ` なら手順 4 に進む。
4. `成り立たない` があれば、段 5 に進まず、出力の `return_to` の段（`null` なら指摘の対象の段）へ戻して直し、1 からやり直す。`確認できず` が残るか、直しても同じ指摘が残るなら、[レビューが揃わないとき](#独立確認段-6と原因分類段-7の-router-責務)に従う。
5. **計画承認ゲート（`approval_gate`）**: `out/plan.json` に `approval_gate` がある場合、`pre_plan` レビュー通過後に `approval_gate.status` を `"ready_to_prove"` として仕様・具体例・事前事後条件の注釈（`spec_annotated_only: true` の間は関数本体を変えない）を利用者へ提示し、明示的な承認を得る。承認前に司令塔が自分で `approved` にしない。利用者の承認を得たら `approval_gate` を `{"status": "approved", "spec_annotated_only": false, "approved_at": "<ISO8601>"}` に更新して `validate-contract` で確定してから段 5 へ進む。`run-checks` は `approval_gate.status` が `"approved"` でない計画を機械的に拒む。
6. **軽量パス（`lightweight_unreviewed: true`）**: 単一の純粋関数など小規模・低リスクな対象で計画書と独立レビューを省く場合は、`pre_plan` と承認ゲート待ちを経ずに段 5 へ進める。段 8 の `check-det`・`aggregate`・`render` が保証水準を `unreviewed_tool_proof` として出力し、独立レビュー済み証明（`independently_reviewed_proof`）と厳格に区別する。

### 内部スキル（`disable-model-invocation: true`）の起動方法

1. 実行環境がスキル明示呼び出しをサポートする場合は、上表の内部スキルを明示呼び出しし、`stateDir` のパスのみを渡す。Claude Code では、利用者の発言にその内部スキルの `/name` が別の語として無い限り、`disable-model-invocation: true` のスキルをモデルが呼ぶと止められる。
2. `disable-model-invocation: true` の制約によりスキル直接呼び出しができないとき（上の Claude Code の場合と、Codex 等）は、代替経路として router が対象内部スキルの `SKILL.md` を明示参照する独立 subagent を起動し、同じ `stateDir` の契約ファイルのみを受け渡して実行する。

### 検証器の実行環境（#340）

- 手法と検証器は性質ごとに fm-plan が表（`select-method`）で選び、`out/plan.json` の `selection` と各検査の `adapter` に理由つきで残る。検証器（`z3`・`tlc`・`alloy`・`clingo`・`lean`・`isabelle`・`verus`・`lemmascript`）は、`run-checks` が image の取得も作成もせず、今ある image だけを使う。準備が要るときは、利用者に確かめてから検査の前に行う。
- 段 5 の前に `formal-method-core probe-tools` で検証器の有無を見て、利用者へ先に示してよい（`run-checks` は結果に `adapters` を返す）。
- 検査の検証器が無いとき、`run-checks` はその検査を実行せず `未実行` の記録に `unavailable_reason` を付ける。段 8 の `check-det` に渡す検査の記録のうち `unavailable_reason` が null でないものが 1 件でもあれば、`aggregate` の `has_unrunnable` を `true` にする（状態は `停止`、未検証に「実行できない検査」が残る）。fm-plan が手法を選べないとした性質（`out/plan.json` の `selection[].chosen.tool` が `"none"`）は、検査が無く `no_suitable_tool: true` で `未実行` になる。`force: true` で流し直して検証器が無くても、指紋が同じで判定が `未実行` でない記録は上書きしない。ただし `run-checks` は流す前に、計画の全検査（`only_check_ids`・`adapter` の対象外も）の記録のうち、壊れている（読めないかスキーマに合わない）ものと、指紋がいまの入力と違うものと、今の image の結果でないものと、入力を読めない・モデルの契約と食い違う・`expected` が種別に合わないのに `未実行` でないものを、残さずに消す。1 つでも消せなければ、何も流さずに exit 2 で止まる。
- 段 4 で `check-plan` が `adapter-mismatch` を返して計画を確定できなかったときは、段 4 の途中停止として扱い、結果の未検証に「選定された手法のモデルを作れない」と性質を挙げる。表が `smt-lib` のモデルで足りる性質（SMT で書ける安全性・小さい数量の上界）を `z3` に選ぶので、TLC の image の無い環境の素材の無い安全性では起きない。`tla+` を選んだのにモデルが `smt-lib` のままのときに起きる。
- 別の手法・別の検証器へ黙って切り替えない。検査は Docker か Apple の `container` の中で走り（実行環境は `LOOM_CONTAINER_RUNTIME` に実行体の絶対 path で指せる）、実行環境か image が無ければ `未実行` と理由コードで `停止` する。image は `echo '{"adapter":"z3"}' | formal-method-core prepare-image` で作る（`tlc`・`alloy`・`clingo`・`lean`・`isabelle`・`verus`・`lemmascript` も同じ）。要る空きは z3 と clingo が約 2 GB、tlc と alloy が約 3 GB、lean が約 13 GB（取得は約 0.6 GB）、isabelle が約 10 GB（取得は約 1.4 GB）、verus が約 4 GB、lemmascript が約 21 GB（作成に約 12 分）なので、利用者に確かめてから流す。1 回の起動に約 0.6 秒掛かり、`budget_seconds` に含まれる。TLC の終わり方は終了コードと message の両方で分類し、一致しない出力は `実行失敗`、検査ごとの時間の上限（`tool_time_limit_seconds`）に達すれば `時間切れ`。`alloy` は、反例が無く、前提が成り立つ構造が範囲にあったときだけ `成功` になる（[判定の表](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#alloy-の実行)）。`clingo` は、違反が導かれず、違反の例を足すと導かれ、標準エラーに何も出ないときだけ `成功` になる（[判定の表](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#clingo-の実行)）。`isabelle` は、対象の定理を今回の実行で証明した根拠があるときだけ `成功` になる。それ以外の理由は記録の `proof.result`（`$defs/ProofResult`）に、`proof` か記録そのものが無い場合は [実行の判定の表](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#isabelle-の実行432) に示す場所に残る。`lean` は、`lean-toolchain` が固定する版の image を使う。対応しない版なら `version_unreadable` になるので、fm-model で `lean-toolchain` を理由の示す版に書き換える。対象の定理を許した公理だけで証明した証拠があるときだけ `成功` になる。それ以外の理由は同じく `proof.result` に、`proof` か記録が無い場合は表の下に示す場所に残る（[判定の表](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#lean-の実行384)）。`verus` は、対象の関数を、宣言した前提だけで検証した記録があるときだけ `成功` になる。それ以外の理由は `proof.result` に残る（[判定](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#契約と不変条件coreschemajson)）。`lemmascript` は、対象の契約と同じ命題を、標準の公理だけで証明した記録があるときだけ `成功` になる。証明を作る起動と検査する起動の 2 回で、時間の上限は合計に掛かる。それ以外の理由は `proof.result` に残る（同じ節の「LemmaScript の判定」）。
- 段 8 の `check-det` には、isabelle・lean・verus・lemmascript の検査と、ポテンシャルの候補と補題の検査（z3）の記録の `proof` と `evidence_paths` も渡し、出力の `checks` を `result.checks` にそのまま載せる。`proof` を持つ `成功` でない検査には直す段と流し直す手順（`return_to`。`反例` の補題では `null`）が付き、`render` がログの場所と並べて示す。`timeout` の段は、依頼元の上限なら `request`、検査の上限なら `plan` になる。`proof` の無い検査には付かないので、理由は上の判定の表に示す場所から読む。証明の失敗は反例ではないので、`counterexamples` と `has_counterexample` に入れない。判定が `反例` の補題は、`proof` を持っていても反例として入れる。
- 段 8 の `check-det` の `reviews` には、[有効な記録](#独立確認段-6と原因分類段-7の-router-責務)ごとに payload の `aspect`・`result`・`findings`（2 段階・複数系統時は `review_stage`・`model_family` も）を渡し、出力の `meaning` を `result.confirmations.meaning` にそのまま載せる。`成り立たない` なら直す段（`extraction`・`callsite` は `inventory`、`fidelity` は `model`）と流し直す手順（`return_to`）が付き、`render` が `## 確認` に示す。検査の判定と原因（`causes`）は変えない。性質の `meaning_confirmed` は、手法によらず、`extraction` と、そのモデルの `fidelity` の記録がどちらもあり、該当する全ての記録（段階・系統が違うものも）の `result` が `成り立つ` のときだけ真にする（検査の `成功` は、モデルが出典の性質を写すことを示さず、診断の見落としと性質の弱まりは `extraction` でしか分からないため）。次のどれかに当たれば、`aggregate` の `confirmations_unresolved` を真にする。`aggregate` はレビューの結果を受け取らないので、真にしないと、確かめていない run が `完了` になる。
  - `extraction` の記録が無いか、`result` が `成り立つ` でない `extraction` の記録がある（形式化しない性質だけの run でも同じ）。
  - `callsite` の確認を求められたのに記録が無いか、`result` が `成り立つ` でない `callsite` の記録がある。
  - `review_policy_check.satisfied` が `false` である。軽量パス（`lightweight_unreviewed` が `true`）は、独立レビューを求めず保証水準で区別するので除く。
- `out/plan.json` に `review_policy` があれば、段 8 の `check-det` にそのまま渡し、出力の `review_policy_check.assurance_level` を `aggregate` の `assurance_level` に渡し、`missing` を `result.unverified` に載せる。`result.assurance_level` には `aggregate` の出力の値を写す。`check-det` の値は渡した検査しか見ないので、停止した run や一部しか証明していない run でも証明済みになりうる。
- `callsite` を確かめたら、`targets` の外の呼び出し元は確かめていないことを `result.unverified` に載せる。確認役は対象の外を読めず、残っていても気づけない。
- 助言 `check-state-count-first` の付いた性質を確かめる `kind: property` の検査だけは、記録に `state_estimate` を持つ（契約・合成・sanity・変異の検査には無い）。`count` が状態数（`exhausted` が `false` なら下限）、`reason` が見積もれなかった理由、`properties[].agrees` が計画の判断と合うか。判定の入力ではないので、`check-det`・`aggregate` には渡さず、`検証済み` の根拠にしない。`agrees` が `false` の食い違いは `run-checks` の出力の `performance.findings` にも候補つきで出るので、`result.performance` の `findings` に写して依頼元に示す。再利用した検査（出力の `reused`）の食い違いはそこに出ないので、記録の `state_estimate.properties[].agrees` を読んで同じく示す。この run の計画と判定は変えない。
- `out/partitions.json` の `adopted` を `check-det` の `partitions_adopted` と `aggregate` の `composition_applies` に、payload をそのまま `result.decomposition` に渡す。
- 段 8 の `aggregate` の `check_verdicts` には、契約・合成を含む `checks[]` の記録の判定をそのまま渡す。記録と食い違えば、記録の `成功` でない判定が足される。
- 段 8 の `aggregate` には `state_dir` を渡し、出力の `missing_checks`（計画にあるのに有効な記録の無い検査）を `result.unverified` に載せる。`aggregate` は、欠けた検査が当たる性質に `未実行` を足して判定する。載せないと、依頼元には `未実行` になった理由の検査が分からない。`null` は計画を照らせなかったことなので、そのことを載せる。
- 同じ出力の `unproved_certificates`（無界の証明を主張するのに、証明した検査が揃わない性質の id）も `result.unverified` に載せる。これらの性質は `検証済み` にならない。証明が揃わないことだけを表すので、戻る段はその検査の記録の理由（`unavailable_reason`・`proof.result`・時間の上限）と、始められなかった検査なら `run-checks` の出力の理由（`not_started_reason`・`start_failure`、前回の結果を残したなら `skipped`）で決める。流し直しても残り、どちらにも理由が無ければ、計画かモデルの直しが要るので、段 5 を繰り返さない。`null` は計画を照らせなかったことなので、そのことを載せる。直し方と検査の結果の読み方は、設計の [「ポテンシャルの義務」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#ポテンシャルの義務477) と [「補題の照合」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#補題の照合) にある。
- 同じ出力の `unchecked_properties`（当たる検査が計画に無いので、渡した `成功` を数えなかった性質の id）も `result.unverified` に載せる。流し直しても変わらないので、段 4 に戻ってその性質の `kind: property` の検査を足す。検査があるのに、対象のモデルの性質が `out/models` に無いか、その `inventory_property_ids` の欄にその性質が無ければ段 2 に戻る（欄そのものが無ければ、計画の値で決まる）。`null` は計画を照らせなかったことなので、そのことを載せる。
- 段 8 の `aggregate` は、変異による検出能力を計画と記録から導く（規則は [設計の「TLC の実行」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#tlc-の実行383) の「検出能力の導出」）。
  - 出力の `properties[].detection` を `result.properties[].detection` に写す。変異の無い性質を別の方法で確認したときだけ、`status` を `別の方法で確認` に置き換えてよい。
  - 入力の `detection_unconfirmed` には、変異の無い性質のうち、別の方法でも確認できなかったものだけを数える。変異のある性質は `aggregate` が足すので、数えると二重になる。
  - 変異の判定は、性質の `check_verdicts` にも `has_counterexample` にも入れない。変異の `反例` は「検査が違反を見つけられなかった」ことで、性質に反する例ではない。

### 再開と再利用（新 D4）

- 実行前または途中再開時は `formal-method-core status` を呼び、各状態空間の契約ファイルが存在し `input_digests` が前段の現在指紋と一致するかを判定する。
- 指紋が一致して確定済みの状態空間は再利用してスキップし、未完了または指紋が変化した最初の状態空間から実行を再開する。
- 確定済み `out/plan.json` がある場合は、上流をやり直さずに `formal-method-core run-checks` のみを単独実行・再実行できる（同一 `run-checks` 内の自動リトライは行わない）。
- `status` の checks が `missing` なら、`problems` に挙がった検査の記録が無いので、段 5 を流し直す。`max_checks` で `skipped` になった検査は、流し直すたびに進む。それ以外の理由で `skipped` になる検査だけが同じ理由で残るなら、段 5 を繰り返さず、段 8 で `停止` の結果を組み立てる（モデルの契約との食い違いなどは流し直しても直らず、同じ段を回り続ける）。
- `status` の `reviews` の `problems` に独立レビューの不足があれば（`missing` でも `stale` でも）、挙がった段階・観点のレビューを起動する。
- `next_space` が `checks` でも、計画が `pre_plan` のレビューを求めるなら、先に[段 4 と段 5 の間の手順](#計画承認前の独立レビューと承認ゲート段-4-と段-5-の間)を行う（`status` は `checks` を先に示すので、そのまま進むと飛ばす）。
- `status` の checks が `invalid` で、計画から検査を取り出せないと `problems` にあれば、段 4 へ戻って計画を直す。直せなければ、`check_verdicts` を空にして `aggregate` を呼び、`停止` の結果を組み立てる（計画と照らせない判定は、欠けた検査を見落とすので拒まれる）。

### 独立確認（段 6）と原因分類（段 7）の router 責務

- **別モデルの割り当て**: `/loom:fm-review` と `/loom:fm-diagnose` は、上流（段 1〜4）の作成側とは分離した別モデルで起動し、実モデル名を `reviewer_model` に記録させる。`out/plan.json` に `review_policy` がある場合は、段階（`pre_plan` は段 5 の前、`post_proof` は段 6）と観点の組ごとに、`author_model_family` と異なる系統（`$defs/ModelFamily`）を `min_distinct_model_families` 以上起動する。必須の観点は `$defs/ReviewPolicy` が正本。作成側と同じ系統のレビューは数えられず、足りなければ `review_policy_check` が不足として返す。段 1〜4 は 1 つの系統のモデルで作り、計画の `author_model_family` と食い違えば段 4 に戻して直す（食い違うと、作成側のレビューが独立と数えられる）。
- **有効な記録**: `out/reviews/*.json` のうち、`status` の `problems` に指紋の不一致か契約違反が挙がっていないもの。それ以外は前の入力を見た結果なので、`check-det` に渡さない。古い記録は消さない（保存した記録は利用者の指示まで残す）。系統を替えてやり直して残った古い記録は、不足が無ければ `status` を止めない。
- **レビューが揃わないとき**: 使える系統が `min_distinct_model_families` に足りないか、起動し直しても同じ不足が残るなら、繰り返さない（段 4 と段 5 の間でも、段 6 と再開でも同じ）。段 8 で `停止` の結果を組み立て、不足を `result.unverified` に載せる。作成側の系統や、違う系統名の記録で埋めない。
- **資料分離（INV-V5）**: `/loom:fm-review` と `/loom:fm-diagnose` には、確定済み契約ファイル（`out/*.json`）・参照 query（`.smt2`）・theory（`out/models/<model_id>/` の `ROOT`・`.thy`）・`out/manifest.json` の `previous.state_dir` にある前の run の `out/inventory.json`（あれば。`/loom:fm-review` だけ）・lean4 の `.lean`・`lean-toolchain`・tla+ の `.tla`・`.cfg`・alloy の `.als`・asp の `.lp`・verus の `.rs`・lemmascript の `.ts`・`.mts`・`.proof.lean`（`out/plan.json` の検査の `input_refs` が参照するもの）・対象ファイルの指定範囲（`callsite` 観点の呼び出し元は、`targets` に入れて指紋を固定したものだけ）のみを渡す。作成側の作業記録・会話履歴・`decisions.tsv` は渡さない。
- **束詰めと上限半減**: 1 束の上限・半減規則・終了条件は [共通義務の束詰めと上限半減の定数](../../references/common-obligations.md#束詰めと上限半減の定数)（`UNIT_MAX_BYTES`）に従い、router が分割・期限監視・半減再分割を行う。

## 停止・保存不可時の扱い

- **時間上限・途中停止**: 依頼に `time_limit_seconds` がある場合は段 5 の `run-checks` に `budget_seconds` として渡す。上限超過や途中停止時は、確定済みの `out/*.json` から `check-det`・`aggregate`・`render` を呼んで `停止` の結果を組み立て、`validate-contract`（`expected_space: "result"`）を通して `out/result.json` と `report.md` を保存して返す。検査の記録は、今の計画とモデルで流した `run-checks` が exit 0 で終わったときだけ、計画にある検査の分を渡す。それ以外では、前の入力で得た成功が `検証済み` に数えられうる。
- **保存先に全く書けない場合（AC-13）**: `intake` が保存失敗を検出して標準出力へ返した `ac13_fallback: true` の `停止` 結果 JSON（SP-FORMALMETHOD-003 の全項目と `records.unsaved` を含む）をそのまま本文で返す。実行途中で保存不能になった場合も、手元の確定済み事実から `aggregate` / `render` で組み立てた `停止` 結果を本文で返す。

## 結果の提示（SP-FORMALMETHOD-003）

段 8 で `check-det` → `aggregate` → `render` を通して確定した `out/result.json`（`validate-contract` 済み）への参照と `render` 出力の Markdown 要約（`report.md`）を依頼元へ提示する。実コード直接検証または `review_policy` を持つ run では、`result.assurance_level`（`aggregate` の出力値）と `result.report_quadrants`（`proved`・`tested`・`assumptions`・`out_of_scope` の 4 区分）を `out/result.json` に載せて `render` へ渡し、保証水準（特に軽量パス `unreviewed_tool_proof` と本証明 `independently_reviewed_proof` の区別）と 4 区分を明示する。結果の数値・判定・未検証項目・反例・原因・問い・保証水準・4 区分を router の裁量で書き換えたり省略したりしない。
