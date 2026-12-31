# verification: formal-method を状態空間ごとのスキル群に分割し、決定的処理を Rust へ一本化する

> 注記: formal-method と fm-* は、2026-12-08 に plugin `verification` から plugin `loom` へ移した。path と呼び出し名は今の置き場に直し、決定と経緯の文の「`verification` plugin」は当時の名前のまま残す。
> 注記: 同じ日に、利用者の判断で router を `formal-method` から `fm-run` に改名し、内部スキル `fm-*` と接頭辞を揃えた。決定 4 の文は当時のまま残し、それ以外の今の構成を述べる箇所は `fm-run` に直す。

`plugins/loom/skills/formal-method` が単一スキル内に抱える複数の責務（7 段・9 役の検証パイプライン、約 7,500 行の Node 実装、常駐 `run-daemon`・ファイル IPC・`salvage`）を解き、`verification` plugin 内で **状態空間ごとの多スキル化** と **決定的な処理の Rust（`formal-method-core`）への一本化** を行う方式設計である。

依頼元から見た振る舞いの正本は [仕様書: 形式手法による検証](../specifications/formal-method.md)（SP-FORMALMETHOD-001〜015・017、AC-01〜24）であり、本書は外部仕様を変更せず不変条件として維持する。契約ファイルと列挙の型の正本は [core.schema.json](../../plugins/loom/skills/fm-run/references/core.schema.json) の `$defs` とする。旧実装の設計正本だった `architecture.md` は FM-8 で撤去済みで、本書がアーキテクチャの正本である。

利用者が決めたこと（本書では変えない。以下「決定 N」で引く）:
1. `verification` plugin 内で多スキル化する。
2. 切り方の基準は「人が単独で呼ぶ単位」よりも **状態空間の区切り（契約ファイル）** と **後から手法・ソルバを追加・差し替えできる拡張単位** とする。
3. 検証計画（`out/plan.json`）は独立した状態空間として保持し、計画単体で検証およびソルバ実行の再実行ができる状態を保つ。
4. 内部スキルには他スキルとの名前衝突を避けるため `fm-` prefix を付け、`disable-model-invocation: true` とする。全体実行用の router スキル名は現行どおり `formal-method` とする。
5. 決定的な処理（受付・契約検証・照合・解析・依存グラフ・Z3 実行・静的確認・判定集約・報告生成）はすべて Rust クレート `formal-method-core` へ移行する。
6. 旧設計の D4（「再開・再利用・道具の再実行は持たない」）を見直し、確定済み状態空間からの再開・計画単体検証・ソルバ再実行を許容し、常駐 `run-daemon`・ファイル IPC・`salvage` を廃止する。

## 目次

- [結論](#結論)
- [現行の課題](#現行の課題)
- [状態空間の境界と契約ファイル](#状態空間の境界と契約ファイル)
- [スキルと Rust コアの責務境界](#スキルと-rust-コアの責務境界)
- [結合の禁止と不変条件](#結合の禁止と不変条件)
- [D4 の改定と run-daemon の廃止](#d4-の改定と-run-daemon-の廃止)
- [手法の選定と検証器の発見（#340）](#手法の選定と検証器の発見340)
  - [TLC の実行（#383）](#tlc-の実行383)
  - [Alloy の実行](#alloy-の実行)
  - [clingo の実行](#clingo-の実行)
  - [ポテンシャルの義務（#477）](#ポテンシャルの義務477)
  - [補題の照合](#補題の照合)
  - [実行のメモリの上限と隔離（#475）](#実行のメモリの上限と隔離475)
  - [検証器のコンテナ（2026-12-25 の利用者の決定）](#検証器のコンテナ2026-12-25-の利用者の決定)
- [事前診断（#409）](#事前診断409)
- [実コード直接検証（#572）](#実コード直接検証572)
- [移行順序と並存戦略](#移行順序と並存戦略)
- [未確認の前提とやらないこと](#未確認の前提とやらないこと)

## 結論

| 決めること | 判断 |
|---|---|
| 配置と名前 | `plugins/loom/skills/` に router `fm-run` と内部スキル 6 つ（`fm-extract`・`fm-model`・`fm-decompose`・`fm-plan`・`fm-review`・`fm-diagnose`）を兄弟として置く（決定 1・決定 4）。内部スキルは `disable-model-invocation: true` |
| 境界の基準 | 内容を読む判断（agent の役）が要る状態空間はスキル、入力から決定的に決まる処理とソルバ実行（`run-checks`）は Rust（`formal-method-core`）に置く（決定 2・決定 5） |
| つなぎ方 | スキル間は `stateDir` 内の契約ファイル（`out/*.json`）と `formal-method-core` CLI だけでつなぐ。契約ファイルは全て `core.schema.json` の `$defs` で機械検証する |
| 結合の禁止 | 他スキルのファイル直接参照・呼ぶ側の名前に依存する分岐を禁じ、不変条件 INV-V1〜INV-V5 を静的検査とテストで照らす（[loom](loom.md#結合の禁止と不変条件) と同じ原則） |
| 計画とソルバ | `out/plan.json` を独立した状態空間として固定し、Rust `check-plan` で単体検証する（決定 3）。検査のソルバ実行は `formal-method-core run-checks` に一本化し（判定を作らない候補探しの `find-potential` は別）、`SolverAdapter` トレイトで将来ソルバを追加可能にする（決定 2・決定 5） |
| 検証器の実行環境 | 検証器は道具ごとの image に入れ、`formal-method-core` がコンテナで起動する。ローカルの道具は探さない（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)） |
| D4 と実行基盤 | 確定済み状態空間の指紋が一致する限り再開・再利用・ソルバ再実行を許容し、常駐 `run-daemon`・ファイル IPC・`salvage` を廃止する（決定 6） |
| 移行 | FM-2〜FM-7 は現行の Node 実装と並存させ、FM-8 で router を切り替えて旧実装を撤去する |

## 現行の課題

現行の `plugins/loom/skills/formal-method` には、次の 3 種類の結合と肥大がある。

1. **ドメイン責務の同居**: 性質抽出・形式モデル化・依存グラフ分割・検証計画・Z3 実行・観点別独立確認（形式/非形式）・原因分類・性能比較の 7 段・9 役が単一スキル配下に同居している。手法やソルバを追加するたびに `formal-method` 本体の改修が必要になる。
2. **実行基盤とドメインの癒着**: 7 段を 1 回の長時間 run で回し切る（旧 D4）ために、常駐 `run-daemon`・ファイル IPC（`inbox/`・`requests/`・`responses/`）・プロセス生死判定・`salvage` を抱え、Node 実装が約 7,500 行（`run.mjs` 単体で 1,640 行）に達している。
3. **Node と Rust の二重管理**: #264 で `formal-method-core`（Rust、8 サブコマンド）を導入してバイナリが必須前提になった一方、照合（`checks/*.mjs`）・スキーマ検査（`schemas.mjs`）・Z3 実行（`scheduler.mjs`, `adapters/z3.mjs`）・判定集約（`verdict.mjs`, `result.mjs`）が Node 側に残っている。

## 状態空間の境界と契約ファイル

1 つの検証作業の状態は `stateDir` に置く。置き場は loom の run から呼ばれたか単独かで変わり、規則の正本は [fm-run の「状態の置き場」](../../plugins/loom/skills/fm-run/SKILL.md#状態の置き場) とする。各状態空間は 1 種類の契約ファイルに対応し、全契約ファイルは共通ヘッダ（`$defs/ContractMeta`）と固有の `payload` を持つ。欄の正本は [core.schema.json](../../plugins/loom/skills/fm-run/references/core.schema.json) の `$defs` であり、本書には欄を書き写さない。

```mermaid
flowchart TD
    Router["fm-run (Router)"]
    S0["0. request.json / manifest.json<br/>Rust: intake"]
    S1["1. inventory.json<br/>fm-extract + Rust: check-inventory"]
    S2["2. models/*.json / mapping.json<br/>fm-model + Rust: check-model"]
    S3["3. partitions.json<br/>fm-decompose + Rust: derive-graph / check-compose"]
    S4["4. plan.json ★単体検証可能<br/>fm-plan + Rust: check-plan"]
    S5["5. checks/*.json<br/>Rust: run-checks (Z3 等 SolverAdapter)"]
    S6["6. reviews/*.json<br/>fm-review + Rust: review-tally"]
    S7["7. causes.json<br/>fm-diagnose"]
    S8["8. result.json / report.md<br/>Rust: aggregate / render"]

    Router --> S0 --> S1 --> S2 --> S3 --> S4 --> S5 --> S6 --> S7 --> S8
```

### 状態空間の一覧

| # | `StateSpace` | 契約ファイル（`stateDir` 相対） | スキーマ定義（`$defs`） | 所有者（書く側） | 主な入力（`input_digests`） | 拡張ポイント |
|---|---|---|---|---|---|---|
| 0a | `request` | `out/request.json` | `ContractRequest` | Rust `intake` | 依頼 JSON | 外部契約 SP-001 固定 |
| 0b | `manifest` | `out/manifest.json` | `ContractManifest` | Rust `intake` | `request`、対象ファイル群 | 対象取得・指紋固定 |
| 1 | `inventory` | `out/inventory.json` | `ContractInventory` | Rust `check-inventory`（下書きは `fm-extract`） | `request`, `manifest` | 対象種別ごとの抽出規則 |
| 2a | `model` | `out/models/<model_id>.json` | `ContractModel` | `fm-model` | `inventory`, `manifest` | 手法別モデル化（SMT-LIB / TLA+ / Alloy / ASP 等） |
| 2b | `mapping` | `out/mapping.json` | `ContractMapping` | `fm-model` | `inventory`, `model` | 要求・性質・モデルの対応表 |
| 3 | `partitions` | `out/partitions.json` | `ContractPartitions` | `fm-decompose` | `model`, `mapping`, `request` | 分割戦略・合成規則 |
| 4 | `plan` | `out/plan.json` | `ContractPlan` | `fm-plan` | `model`, `mapping`, `partitions` | 道具候補・変異戦略・計画単体検証 |
| 5 | `checks` | `out/checks/<check_id>.json` | `ContractChecks` | Rust `run-checks` | `plan`, `model` | `SolverAdapter`（Z3 / cvc5 / TLC / Alloy / clingo / Lean 等） |
| 6 | `reviews` | `out/reviews/<aspect>.json`（2 段階・複数系統時は `out/reviews/<stage>--<aspect>--<model_family>.json`） | `ContractReviews` | `fm-review` | `request`, `manifest`, `inventory`, `model`, `mapping`, `partitions`, `plan`, `checks` | 確認観点の追加・差し替え |
| 7 | `causes` | `out/causes.json` | `ContractCauses` | `fm-diagnose` | `request`, `manifest`, `inventory`, `model`, `checks`, `reviews` | 診断規則の拡張 |
| 8 | `result` | `out/result.json`（表示: `report.md`） | `ContractResult` | Rust `aggregate` / `render` | `0〜7` の全契約 | 外部契約 SP-003 固定 |

### 補助ファイル（`stateDir` 直下）

- `ledger.json`: `formal-method-core` のみが更新する契約台帳（各契約ファイルの path・指紋・作成時刻・作業記録の参照）。
- `decisions.tsv`: append-only の判断ログ（型は `core.schema.json` の `$defs/DecisionLogEntry`：`ts`, `space`, `decision`, `why`, `evidence`, `result`）。router の段選択・再開判断・停止判断を 1 行ずつ記録する。
- `state.lock`: 短時間の書き込み排他用ロック（`formal-method-core` が atomic write の区間と、`run-checks` が流す前に古い記録を消す区間だけ取得・解放する。ソルバの実行中は持たない）。

### 指紋による鮮度判定

各契約ファイルは、参照した前段の契約ファイルの SHA-256 指紋を `meta.input_digests[]` に記録する。ある状態空間を再開・再実行するかは、Rust CLI が「その状態空間の契約ファイルが存在し、スキーマに合致し、かつ `input_digests` が現在の前段契約ファイルの指紋と全て一致するか」で決定的に判定する。

検査は 1 件ごとに記録のファイルを持つので、残った記録の指紋だけでは、記録の無い検査に気づけない。`status` と `aggregate` は、計画（`out/plan.json`）の検査・sanity・変異のうち、有効な記録が `out/checks/` に無いものを同じ計算で求める。

- `status` は checks を `missing` にし、欠けた検査の id を `problems` に並べる（`invalid`・`stale` のときも並べる）。計画から検査を取り出せなければ `invalid` にする。
- `aggregate` は、欠けた検査が当たる性質の判定に `未実行` を足し、id を `missing_checks` に返す。当たる性質は、計画の `checks[].inventory_property_ids`（`plan-skeleton` が書き、`check-plan` が同じ規則で照らす）に、その検査を `depends_on` で前提にする検査の値を（間接も）加えたもの。sanity と変異は、同じモデルの性質を確かめる検査の値を使う。
- 当たる性質を全ては引けない欠け（欠けた検査か、それを前提にする検査に値が無い）か、欠けた検査自身の値が `aggregate` に渡された性質のどれとも合わない欠けがあれば、`aggregate` は、検査の判定で成功になる残りの性質にも `未実行` を足し、状態を `停止` にする。検査が 0 件の性質（`別手段で確認済み`）は変えない。
- `aggregate` は同じ計画と有効な記録から、性質ごとの検出能力も導いて `properties[].detection` に返す。規則は「TLC の実行（#383）」の「検出能力の導出」に置く（検証器によらず同じ）。
- `aggregate` は、当たる検査が計画に無い性質に渡された `成功` を数えず、その性質の id を `unchecked_properties` に返す。当たる検査は `kind: property` の検査のうち、`inventory_property_ids` にその性質があり、対象のモデルの性質（`model_id`・`target_id`）が `out/models` にあるもの。モデルの性質に `inventory_property_ids` の欄があれば、そこにも同じ性質が要るので、計画だけに性質を足しても当たらない。この欄は無界の証明を主張しない性質では省けるので、無ければ計画の値で決め、計画だけに足した性質も当たる。契約・合成の検査だけでは当たらない。直すのは、計画に検査が無ければ fm-plan、モデルの性質に対応が無ければ fm-model。
- `aggregate` は、判定を渡された性質に、記録の判定のうち `成功` でないものを全て足す。呼び出し側が写し間違えても、反例や失敗が隠れないようにするためである。読むのは、計画の `checks[]` のうち自分の `inventory_property_ids` にその性質を持つ検査の、有効な記録。渡された判定は消さない。
  - 足さないもの: sanity と変異の記録の判定（`反例` でも、性質に反する例ではない）、`depends_on` でつながるだけの検査の記録の判定。
  - `check_verdicts` が空の性質には足さない。
- 計画を照らせないとき（`state_dir`・計画が無い、計画が壊れている）、`aggregate` は検査の判定を受け取らない。判定が全て空なら、途中停止の結果として集約する。`missing_checks` は、計画が無ければ `[]`、ほかは `null` で、`null` なら必ず `停止` にする。

**z3 の検査を流す条件**: 外れた検査は `run-checks` が流さず、理由を `skipped` に残す（z3 が無ければ `未実行` の記録を書く）。`check-plan` も欠陥にする。

| 検査 | 条件 | 外れたまま流すと | `check-plan` の欠陥 |
|---|---|---|---|
| 性質 | `input_refs` が、対象のモデルの性質の `query_ref` 1 つちょうど（対象が `out/models` に無ければ、`run-checks` は照らさない） | 足した入力が矛盾すると、性質によらず `成功` になる | `input-query:<検査 id>` |
| 性質・契約・合成 | `expected` が `unsat`（欄が無ければ、`run-checks` は `unsat` とみなす。`null` など文字列でない値は外れる） | 性質に反する値があるときに `成功` になる | `expected:<検査 id>` |
| sanity | `expected` が `sat`（欄が無ければ `sat` とみなす。文字列でない値は外れる） | 前提が矛盾するときに `成功` になる | `expected:<sanity id>` |

- **止まる計画と直し方**:
  - 性質の検査に別の入力を足した計画: 要る宣言や前提はモデルの query に書き、検査の `input_refs` は `query_ref` だけにする。モデルの性質に `query_ref` が無ければ、fm-model で書く。
  - `unsat` を期待しない検査: query を「前提 ∧ ¬性質」にして `unsat` を期待する。
  - `sat` を期待しない sanity: query を前提だけにして `sat` を期待する。
  - 前の版が流した、条件に外れる検査の記録: 有効な記録に数えないので、計画を直すまで欠けた検査になる。始められなかった記録は `未実行` として読む。
- **残る制約**:
  - sanity の記録が `反例` か、始められなかった `未実行` でも、`aggregate` は渡された `deterministic_confirmed: true` を信じる。
  - 契約・合成の検査の `input_refs` は分割の契約の `query_ref` と、sanity の `input_refs` は性質の前提と照らさない。
  - 範囲を限った検査の query の節は、`check-model` だけが照らす。`run-checks` は照らし直さない。その query の中の `(include …)` は `check-model` も見つけない。
  - 計画を条件に合うよう直しただけだと、直す前の入力や期待で残った `成功` の記録を `aggregate` が数え、`status` も欠けた検査に挙げない（状態は `stale`）。条件に合い、無界の証明を主張しない検査の記録は指紋を照らさずに数えるためで、直した後は `run-checks` を流す。
  - loom の `design-evidence.mjs` は、検査の `input_refs` に `query_ref` が含まれるかだけを見る。前の版で別の入力を足して流した証拠も受け入れる。
  - `inventory_property_ids` の無い検査の記録は、`反例` でも `aggregate` が性質の判定に足さない。`check-plan` は欄の無い計画を欠陥にする。

## スキルと Rust コアの責務境界

判断（agent の役）を伴う責務だけをスキルにし、入力から決定的に決まる処理とソルバ実行はすべて Rust に置く。

### スキル一覧（`plugins/loom/skills/`）

| スキル | 公開名 | `disable-model-invocation` | 責務（1 文） | 使う Rust サブコマンド |
|---|---|---|---|---|
| `fm-run` | `loom:fm-run` | `true`（`loom:router` の playbook） | 依頼を受け、状態空間 0〜8 を順に実行（再開判定含む）して結果と報告を返す薄い router | `intake`, `status`, `probe-tools`, `check-verifiability`, `run-checks`, `check-det`, `aggregate`, `render`, `ledger`, `decision-log` |
| `fm-extract` | `loom:fm-extract` | `true` | 対象から性質・要素・外部依存を洗い出し、`out/inventory.json` を確定する | `schema-defs`, `check-inventory`, `check-verifiability` |
| `fm-model` | `loom:fm-model` | `true` | 性質を形式モデルと対応表へ写し、`out/models/*.json` と `out/mapping.json` を確定する | `select-method`, `partition-models`, `mapping-rows`, `find-potential`, `check-model`, `probe-tools`, `check-verifiability`, `validate-contract` |
| `fm-decompose` | `loom:fm-decompose` | `true` | 依存グラフの分割候補の採否・境界契約・合成条件を決め、`out/partitions.json` を確定する | `derive-graph`, `partition-assemble`, `check-compose`, `validate-contract` |
| `fm-plan` | `loom:fm-plan` | `true` | 検査項目・道具選定・変異設計を決め、`out/plan.json` を単体検証可能な契約として確定する | `select-method`, `plan-skeleton`, `check-plan`, `check-verifiability`, `validate-contract` |
| `fm-review` | `loom:fm-review` | `true` | 作成側と分離した別モデルで、抽出・忠実さ・合成・非形式・呼び出し元の観点確認を行い `out/reviews/*.json` を確定する | `omission-candidates`, `review-tally`, `validate-contract` |
| `fm-diagnose` | `loom:fm-diagnose` | `true` | 反例・未対応組合せ・問い・証明の原因を根拠付きで分類し、`out/causes.json` を確定する | `validate-contract` |

- ソルバ実行（状態空間 5）は判断を伴わないためスキルを作らず、Rust CLI の `run-checks` のみとする（決定 5）。
- 各内部スキルが共通して守る義務（作成側の記録を読まない、対象を変更しない、範囲外を読まない）は、どの個別スキルにも属さない plugin 共通領域 `plugins/loom/references/common-obligations.md`（旧 `formal-method/references/agent-obligations.md` から移行。旧ファイルは FM-8 で撤去済み）に正本を置き、各スキルはそこを参照するだけで本文を複製しない（[文書規約](../guidelines/documentation.md)「値・列挙・契約は正本を参照する」および [#268](https://github.com/yoshiysh/claude-plugins/issues/268)）。`plugins/loom/skills/<other>/` を参照しないため INV-V1 と両立する。

### Rust コア（`plugins/loom/crates/formal-method-core`）

既存 7 サブコマンド（`partition-models`, `plan-skeleton`, `partition-assemble`, `mapping-rows`, `omission-candidates`, `review-tally`, `complete-return`）を維持しつつ、次のサブコマンド群を追加する。

| 追加段 | サブコマンド | 責務（旧 Node 実装からの移行元） |
|---|---|---|
| FM-2 | `intake`, `validate-contract`, `status`, `ledger`, `decision-log` | `intake.mjs`, `request.mjs`, `target-refs.mjs`, `secrets.mjs`, `storage.mjs`, `worklog.mjs` |
| FM-3 | `check-inventory`, `check-model`, `derive-graph`, `check-compose`, `check-plan`, `check-det`, `aggregate`, `render` | `sexpr.mjs`, `checks/*.mjs`, `verdict.mjs`, `result.mjs`, `stop-report.mjs`, `performance.mjs`, `render.mjs`, `schemas.mjs`, `assemble.mjs` |
| FM-4 | `run-checks` | `scheduler.mjs`, `process.mjs`, `clock.mjs`, `adapters/z3.mjs`（`SolverAdapter` トレイト境界を導入） |
| - | `schema-defs` | 移行元は無い。INV-V1 で `core.schema.json` を読めない内部スキルに `$defs` を渡す |

## 結合の禁止と不変条件

スキル間は `out/*.json` の契約ファイルと `formal-method-core` CLI だけで接続する。次の不変条件を静的検査とテストで保証する。

| ID | 不変条件 | 機械検査の照らし方 |
|---|---|---|
| INV-V1 | **他スキル参照の禁止**: 内部スキル（`fm-*`）は他スキルのディレクトリ（`plugins/loom/skills/<other>/`）や台帳を直接参照せず、契約ファイル、`plugins/loom/references/common-obligations.md`、および `formal-method-core` のみを使う | スキル内の相対パス参照・スクリプトの import を静的走査し、他スキル配下への参照を違反とする（FM-5 で導入、FM-8 で全スキル対象に拡大） |
| INV-V2 | **状態空間の単一所有者**: 各契約ファイル `out/<contract>` を書ける Rust サブコマンドを 1 対 1 に固定し（例: `check-inventory` は `inventory` のみ、`run-checks` は `checks` のみ）、呼び出し側の自己申告（`producer` 等）で書き込み先を切り替える汎用口を作らない | `formal-method-core` の各書き込みサブコマンドが固定の `StateSpace` だけを書く構造にし、単体テストで他の `out/<contract>` に書かれないことを確かめる（FM-2 で導入） |
| INV-V3 | **呼ぶ側を知らない**: 内部スキルの入力および契約スキーマ（`ContractMeta`・`DecisionLogEntry`・各 `Contract*`）に、呼ぶ側や生成したスキルを示す欄（`caller`, `invoked_by`, `checked_by`, `producer` 等）を置かない | `tests/schema.rs` で `core.schema.json` の全契約定義を `$ref`・入れ子まで再帰走査し、禁止欄が存在しないことを保証する（FM-1 で導入）。内部スキル内の文字列比較も静的検査する（FM-5 で導入） |
| INV-V4 | **契約スキーマの強制**: 全ての契約ファイルは `core.schema.json` の `$defs` に合致しなければ書き込み・読み込みともに拒む | `formal-method-core` の単体テストで、欠損・余剰欄（`payload` 含む）・型不一致の契約 JSON が全て拒否されることを確かめる（FM-2 で導入） |
| INV-V5 | **依存の向きと資料分離**: スキル呼び出しは `fm-run` → `{fm-extract, fm-model, fm-decompose, fm-plan, fm-review, fm-diagnose}` の一方向 DAG とし、循環と横の直接呼び出しを禁じる。`fm-review` と `fm-diagnose` は作成側の作業記録・会話を受け取らない | 各 `SKILL.md` の呼び出し宣言からグラフを導出して非循環を照合する（FM-5 で導入、FM-8 で全スキル対象に拡大）。`fm-review` / `fm-diagnose` へ渡す資料一覧に作成側の作業記録が含まれないことをテストで照合する（FM-7 で導入） |

## D4 の改定と run-daemon の廃止

### D4 の改定

旧設計（`references/architecture.md`）の D4「再開・再利用・道具の再実行は持たない」を、決定 6 に従い次のとおり改定する。

- **新 D4**:
  1. **確定済み状態空間からの再開・再利用を許容する**: 前段の契約ファイルの指紋（`input_digests`）が一致する状態空間は確定済みとして再利用し、未完了または指紋が変化した状態空間から再開してよい。
  2. **計画単体の検証とソルバ再実行を許容する**: 確定済みの `out/plan.json` を入力として、`check-plan` による計画単体検証および `run-checks` によるソルバ再実行（別 adapter への差し替えを含む）を行ってよい（決定 3）。
  3. **同一実行内の自動リトライは引き続き持たない**: ソルバ実行の失敗・`unknown`・時間切れを同じ `run-checks` 呼び出しの中で黙ってやり直さない（SP-FORMALMETHOD-011 の判定を隠さないため）。

### `run-daemon`・ファイル IPC・`salvage` の廃止

旧設計で `run-daemon` が必要だった理由は、「1 回の run で 7 段すべてを連続実行し、ホストのコマンド時間上限を超える処理を background で保持し続ける」ためだった。

状態空間ごとの契約ファイル化と新 D4（決定 6）により、各段は 1 つの状態空間の契約ファイルを atomic write（一時ファイル→fsync→rename）で確定して終了する。そのため常駐 `run-daemon`・ファイル IPC（`inbox/`・`requests/`・`responses/`）・プロセス生死監視・`salvage` を廃止し、旧 `salvage` が担っていた 3 つの経路は次のとおり置き換える。

- **時間上限に達した場合**: `formal-method-core run-checks` が Rust プロセス内で直接並列実行・タイムアウト制御（`std::time::Instant`）・プロセスグループ停止を行い、完了した検査ごとに `out/checks/<check_id>.json` を確定する。途中で時間上限に達した場合も、確定済みの `out/checks/*.json` と未実行の差分がそのまま状態空間に残るため、`aggregate` で `停止` の結果を組み立てられる。
- **保存先に全く書けない場合（AC-13）**: `intake` または `aggregate` が保存先への書き込み失敗を検出した時点で、契約ファイルへの保存を行わず、SP-FORMALMETHOD-003 の全項目と `records.unsaved` を持つ `停止` の結果 JSON を標準出力で直接返す。router はその本文をそのまま依頼元へ返す（参照ではなく本文で返す AC-13 の要件を満たす）。
- **処理の途中で異常終了した場合**: 契約ファイルの確定は atomic write のみで行うため、異常終了後も確定済みの `out/*.json` と `ledger.json` だけが残る（書きかけの一時ファイルは無視する）。router または利用者が `aggregate` を呼べば、確定済み契約ファイルの範囲から `停止` の結果を決定的に組み立てられる。

## 手法の選定と検証器の発見（#340）

手法と検証器を選ぶ段は、新しい内部スキルにせず、`fm-plan` の選定（`selection`）が表（`select-method`）を使って持つ。状態空間は増やさず、`out/plan.json` の `selection` と各検査の `adapter` に選定を記録する。

| 決める物 | 置き場 | 理由 |
|---|---|---|
| 手法（`formalism`）の閉集合 `smt-lib`・`tla+`・`alloy`・`asp`・`lean4`・`isabelle-hol`・`verus`・`lemmascript` | `core.schema.json` の `$defs/Formalism` | 字面は役の判断で変えさせない |
| 手法から adapter（`z3`・`tlc`・`alloy`・`clingo`・`lean`・`isabelle`・`verus`・`lemmascript`）への写像と選定の表 | `formal-method-core` の `methods.rs` | 写像は役の判断で変えさせない。schema の閉集合の全ての値に写像があることを `method_select.rs` が照らす |
| 性質の事実から手法を選ぶ表（`select-method`） | 同上 | 同じ事実なら同じ手法・保証・理由コードを返す。役は事実（種類・状態空間の大きさ・有限化・証明の素材・対象言語）の判断だけをする |
| 検証器の発見（`probe-tools`）と無いときの理由コード | `tools.rs` | image の探し方と理由を静的に固定し、黙って別手法にしない |

- **選定の表**: 性質の種類は `safety`・`liveness`・`quantity_bound`・`parametric_generality`・`inductive_property`・`relational_structure`・`rule_derivation`・`code_contract`。状態空間の大きさは `small`・`large`・`unbounded`・`unknown`。証明の素材は `none`・`inductive_invariant`・`ranking`・`potential`・`interval_composition`。
  0. 実コード直接検証（`code_contract`）は、対象言語（`target_language`）が `rust` なら `verus`（`code-verus`）、`typescript` なら `lemmascript`（`code-lemmascript`。どちらも無界の証明）。それ以外の言語または未指定は選べない（`unsupported-code-language`）。詳細は「[実コード直接検証（#572）](#実コード直接検証572)」。
  1. パラメータに対する一般性は、素材が無く、SMT の補題で書けるなら `smt-lib`（「[補題の照合](#補題の照合)」の形）、書けなければ `lean4`（どちらも無界の証明）。素材があれば 3 に従う。
  2. 帰納的に定義した集合・データの性質（`inductive_property`）は `isabelle-hol`（`inductive-isabelle`。無界の証明）。z3 は帰納をしないので、素材や SMT で書けるかによらず `smt-lib` に回さない。`lean4` でも書けるので `not_chosen` に `inductive-prefers-isabelle` を残す。
  3. 証明の素材があるなら、数量の上界で素材が `potential`、かつ「[ポテンシャルの義務（#477）](#ポテンシャルの義務477)」の形で書ける（`smt_expressible` が `true`）ときだけ `smt-lib`（`certificate-smt`）、それ以外は `lean4`（`certificate-lean`）。どちらも無界の証明。
  4. 素材が無く、数量の上界は、小さく有限化できるときだけ（範囲を限った検査。最大値の二分探索と全状態の列挙での最大値探しはしない）。SMT で書けるなら `smt-lib`（`bound-small-smt`）、書けなければ `tla+`（`bound-small-tlc`）。そうでなければ選べない（`bound-needs-certificate`）。
  5. 素材が無く、安全性と活性は、状態空間が無界でなければ（`small`・`large`・`unknown`）選べる。安全性で SMT で書けるなら `smt-lib`（`finite-smt`。有限の展開による範囲を限った検査）、書けない安全性と活性は `tla+`（`finite-tlc`）。無界なら選べない（`unbounded-needs-certificate`）。
  6. 素材が無く、ありうる関係の構造の全てで成り立つ性質（`relational_structure`）は、状態空間が無界でなければ `alloy`（`relational-alloy`。範囲を限った検査）。無界なら 5 と同じに選べない。SMT で書けるかによらず `alloy` にし、`not_chosen` に `tla+` と `smt-lib` を `relational-prefers-alloy` で残す（理由は [Alloy の実行](#alloy-の実行)）。要素の数によらず成り立つと言いたい性質は、この種類でなく `parametric_generality` にする。
  7. 素材が無く、具体的な事実の一覧と規則から、起きてはいけないことが導かれない性質（`rule_derivation`）は、状態空間が無界でなければ `asp`（`rules-clingo`。書いた事実の範囲を限った検査）。無界なら 5 と同じに選べない。SMT で書けるかによらず `asp` にし、`not_chosen` に `tla+` と `smt-lib` を `rules-prefer-clingo` で残す（理由は [clingo の実行](#clingo-の実行)）。状態が変わっていく性質と、計算や大小の比較が要る性質は `safety`、事実の一覧でなくありうる全ての構造について言う性質は `relational_structure` にする。
  選ばなかった手法は、選定の出力の `not_chosen`（手法と理由コード）に残す。SMT で書ける安全性・数量の上界は `tla+` を `smt-expressible-prefers-smt` で選ばない。TLC が要らず、CI のように検証器が z3 だけの環境でも `未実行` にならないためで、`tla+` の方が向く性質（SMT で書けない）は `tla+` に振る。黙って別の手法に切り替えない（`not_chosen` は `selection[].chosen.reason` に写す）。
  選べない性質は SP-FORMALMETHOD-007 に従い、`excluded_property_ids`・`blocked` に入れて検査を作らず、集約で `no_suitable_tool` として `未実行` にする。理由コードは `selection` に残る（結果へは運ばない）。
- **選定の記録**: `selection[]` は判断した事実（`facts`）を持つ。`check-plan` は事実から表で理由コードを引き直し、記録と違えば欠陥にする（役が表を上書きできない）。
- **手法の単位**: 手法を選ぶのは性質、adapter を割り当てるのはモデルなので、1 モデル 1 手法とする。選定（fm-plan）はモデル化（fm-model）より後なので、手法が決まる前にモデルが `smt-lib` に固定されていた（#386 の後退。素材の無い安全性を一律 `tla+` に振りながら、モデルは `smt-lib` だけで、`check-plan` が `adapter-mismatch` で計画全体を止めた）。順序は 2 つの直しで解く。
  - 表が `smt-lib` を選ぶ範囲を、fm-model が作れるモデルに合わせる（上の 4・5。SMT で書ける安全性・数量の上界）。
  - `tla+` が要る性質（SMT で書けない安全性・活性・小さい数量の上界。上の 4・5 の表が正本）は、fm-model が `select-method` を使って手法を先に決め、`tla+` のモデルを作る。`partition-models` は性質の `formalism` でもモデルを分け（1 モデル 1 手法）、`check-model` は `formalism` を見て `tla+` に SMT の検査を当てず、TLA+ 用の静的な照合（モジュール名・cfg の `SPECIFICATION`・`INVARIANT`/`PROPERTY` の名前の定義と `tla_property` との一致）と、性質の `facts` から引いた手法とモデルの `formalism` の一致を照らす。それでも食い違えば `adapter-mismatch` で計画を止める（最後の防壁）。
  `lean4` のモデルの作成・照合は「Lean の実行（#384）」の「入力」に従う。
- **sanity・変異**: sanity は z3 の SMT だけ、変異は z3 と tlc で走る。それ以外の adapter の性質に置いた計画は `check-plan` が欠陥にする。tlc の変異の流し方と、検出能力の導き方は「TLC の実行（#383）」に置く。
- **adapter の割り当て**: `plan-skeleton` はモデルの `formalism` から各検査の `adapter` を決める。`check-plan` は `selection[].chosen` の `tool`・`formalism`・`reason_code` の整合（写像と表）、`reason` の記録、検査の `adapter` と選定の一致を照らす。`z3` を候補に含める既存の検査（SP-FORMALMETHOD-007）は残す。
- **検証器の発見**: どの検証器も、コンテナの実行環境と image を探す（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。image は作らない。使えない理由は `executable_not_found`・`dependency_missing`・`version_unreadable` のどれかで返す。
- **無いときの扱い**: `run-checks` は検査の `adapter` ごとに道具を準備する。準備できない検査は、実行せず `未実行` の `ContractChecks`（`unavailable_reason` に理由コードと詳細）を書く。始められなかった `未実行` の記録は再利用しない。始められなかった理由（検証器・依存する検査・依頼元の上限など）は指紋に入らず、再利用すると理由が消えた後も流れないためである。起動した後に止めた `未実行`（出力の超過など）は、入力が同じならまた起きるので再利用する。image の指紋が違う記録は流す前に消し、実行環境の失敗かメモリ不足の印がある記録は残したまま流し直す（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。検証器が無いときも、指紋が同じで判定が `未実行` でない記録は上書きしない。起動した後に `未実行` になった記録は、始められなかった理由の `未実行` に置き換わりうる（古い記録は、「Isabelle の実行（#432）」の手順 1 の、流す前の掃除で消す）。別の adapter での代わりの実行はしない。`未実行` の検査は既存の集約（`check-det` → `aggregate`）で、性質が成功にならず、状態が `停止` になる。
- **形式モデル**: 検査ごとの adapter の割り当てと準備の成否から記録までの流れは `tests/formal/fm-tool-dispatch/` の TLA+ モデル（TLC、変異つき）で確かめ、`make check` と CI に入れる。

### TLC の実行（#383）

`run-checks` は `tlc` の検査を `TlcAdapter` で流す（z3 と同じ `ExecutionOutcome`・`classify_check`・`aggregate` に載る）。

- **入力**: 検査の `input_refs` は `.tla`（EXTENDS 先を含む）と `.cfg` を 1 つ。実行ごとの作業ディレクトリに元のファイル名のまま写し、`.cfg` と同じ名前の `.tla` を仕様にする。`state_dir` の外は参照できない。作業ディレクトリは `state_dir/work/tlc/<検査 id>-<pid>` で、実行後に消す。
- **コマンド**: image の `java` を `-XX:+UseParallelGC -Xmx<上限の 3/4> -XX:+ExitOnOutOfMemoryError -Djava.io.tmpdir=<作業>/tmp -Djdk.net.hosts.file=/etc/hosts -cp /opt/tla/tla2tools.jar tlc2.TLC -tool -workers 1 -metadir <作業>/states -config <cfg> <仕様>` で起動する。`jdk.net.hosts.file` が無いと、ネットワークの無いコンテナでホスト名を引くのに起動ごとに約 5 秒待つ（実測で 5.92 秒が 0.67 秒になった）。`-tool` は出力を番号つきの message に構造化し、`-workers 1` は反例を決定的にする。`-continue` は渡さない（最初の違反で止める。違反を全部出すと標準出力の上限（1 MiB）に当たり、どの不変条件の反例かも定まらない）。状態数の上限の flag は TLC に無い。上限は検査ごとの `tool_time_limit_seconds`（adapter が強制し、当たれば `判定できない`・道具＝`時間切れ`）と依頼元の時間、1 実行ごとのメモリ（[#475](#実行のメモリの上限と隔離475)）で掛け、状態数は `performance.tlc` に残す。
- **入力の一致**: 検査の `.cfg` は、`check-model` が照らしたモデルの性質の `config_ref` と同じ値を `plan-skeleton` の `config_ref`（補助の `.tla` は `extra_refs`）で受けて `input_refs` に写し、`check-plan` が `models[].config_ref` と `input_refs` の一致、cfg と `query_ref` の同名（`tlc-main`）、`.cfg` がちょうど 1 つ（`tlc-input`）、`models[].config_ref` の欠落（`tlc-config-missing`）を照らす。`check-model` は cfg と `query_ref` の同名（`tla-config-name`）を照らす。fm-plan が手で写す値だけに頼らないよう、`run-checks` も `out/models` の tla+ モデルの `query_ref`・`config_ref` を正本として `input_refs` との一致を照らし、違えば TLC を走らせず `skipped` にする。契約に性質が無い場合も食い違いに数え、前回の記録の扱いは「Isabelle の実行（#432）」の手順 1 の、流す前の掃除に従う。検証器があれば `skipped`、無ければ `未実行` の記録を書く。
- **性質との対応**: 性質は cfg に書く名前を `tla_property` に 1 つ持つ。`check-model` は、cfg の `INVARIANT`・`PROPERTY` の名前がそれとちょうど一致し、cfg の `CONSTANT` で置き換えられていないことを照らす（正本は `checks_tla.rs`）。名前が落ちたり置き換わったりすると性質を検査しないまま `成功` になり、余分な名前があるとその違反がこの性質の反例になるためである。cfg は確実に読める書き方だけを受け、外れれば欠陥（`tla-cfg-text`）にする。TLC は読めない文字があると黙って読むのをやめ、後ろの性質を検査せずに成功するためである。式の意味が出典と合うかは機械で決まらないので、fm-review の `fidelity` が、補助を含む `.tla` と `.cfg`（検査の `input_refs`）を読んで見る。`not_chosen` の `chosen.reason` への写しは照合しない（理由コードは facts から引き直して照らし済みで、モデルの忠実さと関係しない）。
- **実行前のやり直し**: `run-checks` は、`check-model` と同じ照合（`checks_tla.rs`）を今の `.tla`・`.cfg` の本文でやり直し、欠陥があれば上の「入力の一致」の食い違いと同じに扱う。`check-model` の後で cfg が変わると、性質を検査しないまま `成功` になるためである。
- **分類**（正本は `adapter_tlc.rs` の `classify` と、実物の TLC 2.19 の出力から採った fixture のテスト。ここは要旨）: 終了コードと message の両方を見る。成功は終了コード 0 かつ `2193`。反例は、不変条件・初期状態・時相・action property の違反の message と、それに合う終了コードのときだけ。一致しなければ成功にも反例にもせず、実行失敗（`unreadable_output`・`abnormal_exit`・`判定以外のエラー`）にする。行き止まりは違反として扱わない（宣言した性質の反例でない。cfg に `CHECK_DEADLOCK FALSE` を書く）。
- **反例**: `counterexample` に `status: "TLC のトレース"`・違反した名前・各状態（番号・ラベル・状態の文）を載せる。z3 のような再実行での確認は無い（TLC が反例を状態遷移として直接出す）。
- **sanity・節の切り取り**: 無い（SMT の `:named` 節の操作）。成功した `tlc` の性質は `static_checks.performed: false` と理由を記録する。理由には計画だけで決まること（その検査を検出器とする変異が無く検出能力は未確認か、どの変異の記録で決まるか）を書き、変異の結果は書かない。
- **性質の変異**: 仕様か cfg を 1 か所変えた検査を流し、元の検査がその違反を見つけるかを確かめる。
  - 計画の形: z3 と同じ `mutations[]` の欄を使う。`mutation_ref` は変えた `.tla` か `.cfg` 1 つで、時間の上限は検出器の検査の値を使う。`expected_violation` は、z3 でも tlc でも `sat`（違反が出る）だけにする。性質の検査は全て `unsat` を期待するので、変異の後の `unsat` は未検出であり、期待どおりの `成功` と記録すると検出に数えてしまうためである。`check-plan` はそれ以外を欠陥にし、`run-checks` は流さず（結果の残し方は「入力の一致」の食い違いと同じ）、`aggregate` は検出能力の導出で、残った記録を無いものとして扱う（`run-checks` を通らない再開では、古い記録が消えないため）。
  - 置き換え: 検出器の検査の `input_refs` のうち、`mutation_ref` とファイル名が同じ 1 つと置き換えて流す。MODULE 名と cfg の同名の制約があり、ファイル名を変えられないためである。`check-plan` は、本文が無い、`.tla`・`.cfg` でない、置き換え先がちょうど 1 つに決まらない変異を欠陥にする。
  - 流す前の照合: `run-checks` は、変異の本文を置き換えた元のファイルの本文とみなして、上の「入力の一致」「実行前のやり直し」と同じ照合に通す。性質名が cfg から落ちる・別の性質が加わる・主の `.tla`（`query_ref`）の MODULE 名が変わる変異は、別の検査になって検出能力を示さないので、流さない（結果の残し方は「入力の一致」の食い違いと同じ）。EXTENDS 先の補助の `.tla` の MODULE 名は照らさない。変わっていれば TLC が構文の誤りで止まり、検出に数えない。`check-plan` を通していない計画に備え、置き換え先が決まらない変異もここで拒む。
  - 判定の向き: 変異のときだけ向きを入れ替え、違反が出れば `成功`（検出）、出なければ `反例`（未検出）にする。構文の誤り・読めない出力・行き止まり・異常終了・時間切れは入れ替えず、上の「分類」のままにする（検出に数えない）。向きは検査が変異かどうかだけで決め、`expected` では決めない。tlc の性質の検査は `expected` を見ないので、`check-plan` を通していない計画の値で、違反が `成功` になるのを防ぐためである。
- **検出能力の導出**（検証器によらず同じ）: `aggregate` が計画と `out/checks/` の有効な記録から導く。役が写した `detection_*` の値に頼らず、再開しても同じ値になるようにするためである。`detection` は `status` と `mutation_ids`（計画の順）を持ち、計画を照らせなければ `null`。
  - 対象は、`inventory_property_ids` にその性質を含む `kind: property` の検査。1 つの検査の状態は、次のうち最初に当てはまるもの。
    1. その検査を検出器とする変異が無い: `検出能力未確認`
    2. 元の検査の有効な記録が `成功` でない（記録が無い場合を含む）: `検出能力未確認`
    3. 変異の記録に `反例` がある: `検出せず`
    4. 全ての変異の記録が `成功`: `検出を確認`
    5. それ以外（記録なし・実行失敗・時間切れ・未実行など）: `検出能力未確認`
  - 入力の `check_verdicts` が空の性質は、記録によらず `検出能力未確認` にする（変異があれば確認できなかったとし、`mutation_ids` は返す）。判定を渡すのは、今の計画とモデルで流した `run-checks` が exit 0 で終わったときだけなので、空なら残っている記録は前の入力のものでありうるためである。
  - 性質の `status` は、対象の検査のうち悪い方（`検出せず`、`検出能力未確認`、`検出を確認` の順に悪い）。対象の検査が無ければ `検出能力未確認`。
  - 集約への効かせ方: 変異が 1 つ以上ある性質では、入力の `detection_performed`・`detection_confirmed` を使わず、確認を行ったものとし、変異を持つ検査が全て `検出を確認` のときだけ確認できたとする。変異の無い検査はこれを偽にしないが、残れば `status` は `検出を確認` にならない。`aggregate` は、変異があって `status` が `検出能力未確認` の性質の数を、入力の `detection_unconfirmed` に足し、`完了` にしない。変異の無い性質は入力の値のまま使う。
- **変異の残る制約**: 確かめられるのは、流した変異の違反を検査が見つけることだけで、他の誤りも見つけるとは言えない。「1 か所だけ変えた」「性質の定義を変えていない」は機械で照らさない。性質の定義を `Inv == FALSE` に変えた変異は、必ず検出になる。fm-plan には規則の側を変えるよう指示するが、守られたかを確かめる段は無い（fm-review は変異のファイルを受け取らない）。SP-FORMALMETHOD-012 の、変異が出所の規則の制約を変えるかも、tlc では機械で照らさない。
- **状態数の見積り**（#473）: 助言 `check-state-count-first` の付いた性質を確かめる `kind: property` の検査の記録に、`state_estimate`（`$defs/StateEstimate`）を残す。
  - 読み方: 見積りのための実行は足さず、流した TLC の検査の出力から、最後の要約（`2199`）か途中経過（`2200`）の状態数を読む。列挙を終えたとするのは、時相の検査が `complete state space` に対して始まった（`2192`）か、判定が `成功` で未探索が 0 のときだけ。`2199` は違反で止まっても出るので根拠にしない。
  - 計画との照合: 列挙を終えれば `small`、検査の時間の上限で未探索が残れば `not_small`（無界と区別できないので `large` としない）とし、計画の `large` と比べる。食い違えば、`facts.state_space` を直す候補を `run-checks` の `performance.findings` に出し、router が依頼元に示す。fm-plan は後段の記録を読まない。その run の判定・計画・手法は変えない。計画を直すと指紋が変わり、記録も残らないためである。再利用した検査は `findings` に出ないので、正本は記録。
  - 見積もれないとき: `reason` に理由コード（`$defs/StateEstimateCode`）を残し、`facts` の判断のまま進む。z3 など状態を列挙しない検査は、検証器の有無によらず `not_tlc_check`。
  - 採らない案: 本番の前に短い上限で別に流す案は、run の中で計画を変えないので結果の使い先が無く、完走する仕様では同じ探索を 2 回する。計画段で流す案は、計画に書き戻すと指紋が変わって全ての記録が無効になる。TLC の `tlc2.TLC.stopAfter` は、未探索が残っても終了コード 0 と `2193` を返し、`成功` に分類されてしまう。
  - 制約: `skipped` の検査は記録が無いので見積りも無い。打ち切った検査の下限は最後の途中経過の値で、最大 60 秒ぶん古い。
- **形式モデル**: 検証器の割り当てと終わり方の分類（`tests/formal/fm-tool-dispatch`）に、tlc の実行・違反・読めない出力・時間切れを足し、読めない出力と時間切れを成功にする変異（`garbledok`・`limitok`）が落ちることを `make check` と CI で確かめる。性質の変異の判定の向きは不変条件 `VerdictPolarity`（変異の成功は違反が出たときだけ、変異でない検査は違反が出たら成功にしない）で確かめ、向きを入れ替えないモデルの変異 `mutclean` が落ちることも見る。検出能力の導出はモデルの外で、テストで照らす。
- **TLC が無い環境**: `未実行`＋理由コード（`executable_not_found`・`dependency_missing`）。`smt-lib` に切り替えない。SMT で書ける素材なしの安全性は表が先に `smt-lib` を選ぶので、検証器が z3 だけの環境でも止まらない。

### Apalache を足さない（#478）

記号的なモデル検査器 Apalache の adapter は足さない（2026-12-24 に利用者が確定）。

- **選べない性質は減らない**: Apalache の通常の検査は、長さを限った検査（既定 10 手）で、保証は `範囲を限った検査` になる。任意の長さを言うには帰納的不変条件を利用者が渡す必要があり、その素材があれば、表は `lean4` を選ぶ。素材の無い `unbounded-needs-certificate` は残る。帰納的不変条件による検査の保証は仕様に規定が無く、足すなら `範囲を限った検査` に当てるのが安全と見る（調査での判断）。
- **今の道具で扱えない実例が見つからない**: 一部の構成を検査していなかった 2 つのモデルを、fm-run を通さず TLC だけで扱えるかの点で調べた。
  - [loom-unresolved](../../tests/formal/loom-unresolved/README.md) の、子 2 つで保留と版の変化が重なる安全性（版の変化・反例の合計 1、予算切れ 1）は、写しを個別に流して完走した。子 2 つで版の変化が起きる進行（同 1、予算切れ 0、保留なし）も完走した。どちらも `check.sh` の構成には入れていない。保留も起きる進行は確かめていないが、公平性（`WF`・`SF`）を使うので Apalache でもそのままでは検査できない。
  - [prd-spec-split](../../tests/formal/prd-spec-split/README.md) の、全項を同時に動かす起動数の上界は流していない。同じモデルの約 1,150 万状態の構成が数分で終わるので、TLC で足りると見込む。fm-run の表が大きい数量の上界を `bound-needs-certificate` にするのは選定の方針で、検査器を足しても変わらない。
- **足す費用が大きい**: 既存の TLA+ モデルはそのままでは流せない。定数・変数と一部の演算子に型注釈が要り、型が合わない値はモデルの側を書き換える。公平性（`WF`・`SF`）と `ENABLED` は手で書き下す必要があり、再帰演算子は 0.23.1 以降は使えない（[公式の対応表](https://apalache-mc.org/docs/apalache/features.html)、2026-12-24 に確認。試したのは `WF` だけ）。

試した例は、上の loom-unresolved の安全性の構成（TLC で約 212 万状態）に型注釈を足し、record と組の形をそろえ、公平性などを外した写しである。TLC では元のモデルと状態数・深さが一致した。`WF` の行だけは、変数 1 つの別の小さなモデルで試した。Apalache は v0.63.0 を既定の設定で使った。

| 検査 | 結果 | 時間 |
|---|---|---|
| TLC（4 workers）、全状態（深さ 43） | 違反なし | 約 3 分 |
| Apalache、誤りを入れたモデル、5 手 | 反例 | 約 3 秒 |
| Apalache、正しいモデル、5 手 | 違反なし | 34 秒 |
| Apalache、正しいモデル、7 手 | 違反なし | 約 6 分 |
| Apalache、正しいモデル、10 手 | 9 分半で打ち切り、結果なし | — |
| Apalache、別の小さなモデル、`WF` を含む時相の性質 | 未対応のエラーで終了 | — |

TLC と Apalache は別の機械で流し、Apalache の 7 手と 10 手は並列に流したので、時間は目安である。fm-run の TLC は 1 worker なので、表より遅くなる。帰納的不変条件の検査と、設定の調整は試していない。

次を全て満たす性質が実際に出たら、採否を見直す。

- 安全性で、有限の範囲か限った長さの検査で足りる。
- TLC が時間の上限に当たり、z3 の有限の展開でも扱えない。
- 公平性・`ENABLED`・再帰演算子を使わない。

### Alloy の実行

関係の構造（依存・所有・権限・割り当てなど）について、ありうる全ての構造で成り立つかを、要素の数を限って確かめる。`run-checks` は `alloy` の検査を `AlloyAdapter` で流す。

**選ぶ理由**: 関係への量化、推移閉包、多重度を直接書け、要素を入れ替えただけの構造を省いて SAT で探す。TLC は構造を 1 つずつ列挙するので、要素が少し増えるだけで終わらない。z3 の有限の展開では、推移閉包を手で書き下すことになる。

| 問題（arm64 の Mac のコンテナで 1 回ずつ） | TLC | Alloy 6.2.0（sat4j） |
|---|---|---|
| 閉路の無い全ての依存関係に、依存の無い要素がある。要素 4 | 1 秒 | — |
| 同、要素 5 | 50 秒で打ち切り | 1 秒未満 |
| 同、要素 8 | — | 1 秒 |
| 具体的な 300 要素・約 900 辺の依存に閉路が無い | 1 秒 | 50 秒で打ち切り |

TLC のモデルは、全ての関係から閉路の無いものを選ぶ素直な書き方で、最適化は試していない。

**扱わないもの**（`check-model` が拒む）

- **整数と個数**（`Int`・`#`・`sum`・数字など）: 既定の幅が 4 bit で桁あふれするため。Alloy は `open` が無くても `util/integer` を読むので、それが定義する名前（`max`・`next`・`plus`・`gt` など。一覧の正本は `checks_alloy.rs`）、`fun/max` のような `/` の付く名前、整数を含む集合 `univ`・`iden` も拒む。数量は z3 で扱う。多重度は `one`・`lone`・`some`・`no`・`disj` で書く。
- **文字列**（`String`・`"`）: 本文に文字列が無いと `String` は空になり、それを持つ要素も作れず、何も調べずに通るため。
- **状態の変化**（`var`・`'`・`always` などの時相の演算子）: TLC と z3 で扱う。
- **他のファイルと、それを暗に読む書き方**（`module`・`open`・`enum`）: 流す本文を 1 ファイルで完結させるため。

具体的な大量の事実は静的に拒まないが、上の表のとおり遅いので `asp`（[clingo の実行](#clingo-の実行)）で扱う。

**入力**: 性質は `query_ref`（`.als` 1 つ）、`alloy_check`（確かめる `assert` の名前）、`alloy_premise`（性質が何かを言っている状況を書いた `pred` の名前）を持つ。検査の `input_refs` は `query_ref` 1 つちょうど。`.als` は次の形にする。

- `assert <alloy_check> { … }` と `pred <alloy_premise> { … }` を、1 つずつ持つ。どちらも本文が空でなく（空の `assert` は必ず成り立つ）、`pred` に引数は無い。
- 波括弧の外に `let` を書かない。同名の macro が `pred` より先に使われ、前提の確かめが別の式になるため。
- 本文は `check <alloy_check> for <N>` で終わる。N は 1 以上の数で、どの種類の要素も N 個以下の構造を全て調べる。`but`・`exactly`・`expect`・ラベル（`名前:`）は受けない。種類ごとの数を許すと、一部の構造を調べないまま `成功` になるためである。
- command はこの 1 つだけにする。`run` は書かない。

照合は、コメント（`//`・`--`・`/* */`）を空白に替えた本文で行う。流すのも、元のファイルではなくこの本文にする。コメントの読み方が Alloy と食い違って、照合から漏れた宣言が流れるのを防ぐためである。閉じていないコメント、単独の CR、コメントの外の ASCII でない文字は拒む。正本は `checks_alloy.rs` で、`run-checks` は流す前に今の本文でやり直す。

**前提の確かめ**: 前提が矛盾していると、どの `check` も通る。`run-checks` は写した本文の末尾に、同じ範囲の `run` を足す。中身は「宣言した全ての種類の要素が 1 つ以上あり、かつ `alloy_premise` が成り立つ」。書き手に `run` を書かせると、空の構造だけで満たせてしまうためである。

**実行と判定**（正本は `adapter_alloy.rs`）

`exec -s sat4j -t json -o <作業>/out <仕様>` で、`check` と足した `run` を 1 回の起動で流す。終了コードと、出力の `receipt.json` の両方を見る。Alloy は、前提が矛盾していても終了コード 0 で終わり、`check` を解けずに落ちたときは、`receipt.json` の上では反例なしと区別が付かず、終了コードだけが違う（どちらも実測）ためである。

| 終了コード | `check` の反例 | 足した `run` の例 | 判定 |
|---|---|---|---|
| 0 | 無い | ある | `成功`。ただし Alloy の警告があれば `実行失敗` |
| 0 | ある | どちらでも | `反例` |
| 0 | 無い | 無い | `実行失敗`。前提が成り立つ構造が範囲に無く、何も示していない |
| 0 | `receipt.json` が無い・読めない・大きすぎるか、command の名前・種類・本文が、流した 2 つとちょうど一致しない | | `実行失敗`（読めない出力） |
| 0 以外 | | | `実行失敗`（構文や型の誤り、異常終了） |

- **警告**: 「常に空の式」などの型の警告は、終了コードに表れず、標準エラーの `Warning` で始まる行の下に出る（実測）。書き誤りで何も調べていない印なので、`成功` にせず、理由を `static_checks` に残す。
- **記録**: 道具の標準出力は空なので、`settle` が `receipt.json` を標準出力の代わりに記録に入れる。反例は、そこから違反した構造を `counterexample` に写す。z3 のような再実行での確認は無い。前提が成り立たないときの理由は `static_checks` に残す。`成功` のときの `static_checks` には、前提の確かめを通ったことと、節の切り取りと変異が無いことの両方を書く。
- **上限**: Alloy に時間の上限の指定は無いので、TLC と同じく検査ごとの時間で止める。heap も TLC と同じ値にする。使い切ると、TLC と同じ終了コード 3 と標準出力の行で終わる（heap 64 MiB で実測）。
- **solver**: Java だけで動く `sat4j` に固定する。native の solver は arch ごとに有無が違う。

**既知の制約**

- 性質の変異は流せず、検出能力は未確認になる。節の切り取り（SP-FORMALMETHOD-012 の静的な確認）も、SMT の節の操作なので無い。
- `alloy_premise` が性質の前提を正しく写しているかと、式の意味が出典と合うかは、機械で決まらない。fm-review の `fidelity` が見る。
- どの種類の要素も同時に存在できる構造が要る。排他の種類を持つモデル（`no A or no B` など）は、正しくても `実行失敗` になるので、モデルを分ける。
- 種類ごとに数を変えられない。1 つの種類だけ多く要る性質は、N を全体で上げる。

### clingo の実行

具体的な事実の一覧（依存・権限・設定など）と、それに当てはめる規則から、起きてはいけないことが導かれないかを確かめる。規則には「反する事実が無ければ成り立つ」という例外を書ける。`run-checks` は `clingo` の検査（手法は `asp`、解集合プログラミング）を `ClingoAdapter` で流す。Prolog 系から 1 つ足すのは利用者の決定（2026-12-27）。

**選ぶ理由**: 事実と規則を、出典とほぼ同じ形で書ける。TLC でも確かめられるが、到達や例外を状態の変化として書き直すことになる。z3 では、事実に無いものを偽とする式を手で書くことになる。Alloy は具体的な大量の事実に向かない（[Alloy の実行](#alloy-の実行) の表の 4 行目）。

| 依存に閉路が無いこと（arm64 の Mac のコンテナで 1 回ずつ。1 要素から最大 3 辺） | TLC（2 worker） | clingo |
|---|---|---|
| 300 要素（TLC の書き方が違うので、Alloy の表とは比べられない） | 6 秒 | 1 秒未満 |
| 1000 要素 | 7 秒 | 1 秒 |
| 2000 要素 | 15 秒 | 1 秒 |

Prolog 系の他の処理系は選ばなかった（2026-12-27 に確認）。

| 処理系 | 理由 |
|---|---|
| [SWI-Prolog](https://github.com/SWI-Prolog/swipl-devel/releases) | 規則の順で止まらなくなることがあり、「導けない」を結論に使うには、止まることを別に示す必要がある |
| [Soufflé](https://github.com/souffle-lang/souffle/releases) | 公式の配布物が x86-64 だけ |

**入力**: 性質は次の 3 つを持つ。検査の `input_refs` は `query_ref` 1 つちょうど。

- `query_ref`: 事実と規則を書いた `.lp` 1 つ。
- `clingo_violation`: 起きてはいけないことの述語の名前。
- `clingo_example`: 違反の例。本文に足すと違反が起きる事実を、`.lp` と同じ書き方で並べた文字列（例: `dep(p,q). dep(q,p).`）。

`.lp` に書けるのは次の 2 つだけで、ほかは `check-model` が拒む。

- 事実 `述語(引数, …).` と、規則 `述語(引数, …) :- 条件, ….`。引数の無い述語は括弧を付けない。
- 条件は、述語、`not` を 1 つ付けた述語、`項 = 項`、`項 != 項` のどれか。

述語の名前と定数は ASCII の小文字で始まる英数字と `_`、変数は大文字で始まる英数字と `_`、`_` 1 文字だけは「何でもよい」を表す。`_x` のように `_` で始まる名前は、clingo が定数と読むので受けない。数は 9 桁以下の 10 進の整数で、余分な 0 は付けない。引数と項は、変数・`_`・定数・数のどれか 1 つにする。`not` は名前に使えず、`loom_example` は `run-checks` が使う。

| 拒む書き方 | 理由 |
|---|---|
| 計算・大小の比較・範囲（`X+1`・`X < 3`・`1..9`） | 32 bit で桁あふれしても警告が無い（実測）。数でない値への計算は、その規則を黙って外す。計算や大小の比較が要る性質は、`rule_derivation` でなく `safety` か `quantity_bound` として選び直す |
| 引数の中の括弧（`f(X)`） | 値が際限なく増え、終わらないことがある。計算と括弧が無ければ、値は本文に書いたものだけなので必ず止まる |
| 頭の無い規則、選択 `{ }`、`;`、`:`、`#` で始まる指示、頭に複数の述語 | 反する答えを消したり、答えを増やしたりする |
| 否定を通って自分に戻る規則（`a :- not b.` と `b :- not a.` など） | 答えが 1 つに決まらない。戻らなければ、答えは必ずちょうど 1 つになる。述語の名前ごとの依存で、引数の数を区別せずに見る |
| 文字列 `"…"`、`%* … *%` のコメント | 字句の読み方を単純に保つ。名前は小文字の識別子に直して書く |

加えて、次の形を求める。

- `clingo_violation` を頭に持つのは、条件を持つ規則ちょうど 1 つ。複数あると、違反の例がそのうち 1 つしか確かめないためである。違反の形が複数あれば、性質を分ける。
- `clingo_example` は、変数を含まない事実が 1 つ以上。使える述語は、本文に同じ引数の数の事実があり、条件つきの規則の頭には無いものだけ。途中の結論を例に書いて規則を飛ばすことと、本文に無い述語名を規則と例の両方に書き誤ることを防ぐ。

行のコメント `%` は空白に替え、流すのもこの本文にする（理由は Alloy と同じ）。単独の CR と、コメントの外の ASCII でない文字は拒む。正本は `checks_clingo.rs` で、流す前に今の本文でやり直す。

**違反の例の確かめ**: 規則の書き忘れや名前の誤りがあると、違反は何があっても導かれず、「違反なし」に見える。`run-checks` は本文の末尾に、選択 `{ loom_example }.`、例の事実ごとの規則 `<事実> :- loom_example.`、違反と `loom_example` だけを出力する `#show` を足す。答えは、例を足さないものと足したものの、ちょうど 2 つになる。

**実行と判定**（正本は `adapter_clingo.rs`）

`--outf=2 --warn=all 0 <本文>` で全ての答えを求める。標準出力の JSON と終了コードの両方を見る。

| 終了コード | 例を足さない答え | 例を足した答え | 判定 |
|---|---|---|---|
| 30（最後まで調べた） | 違反が無い | 違反がある | `成功`。ただし標準エラーに何か出ていれば `実行失敗` |
| 30 | 違反がある | どちらでも | `反例`。例を足さない答えの違反を `counterexample` に写す |
| 30 | 違反が無い | 違反が無い | `実行失敗`。違反の規則が働くことを示せず、何も示していない |
| 30 | JSON が読めないか、答えがこの 2 つちょうどでないか、`#show` に無い述語がある | | `実行失敗`（読めない出力） |
| 30 以外 | | | `実行失敗`（構文の誤り 65、メモリ不足 33 など） |

- **標準エラー**: 述語の書き誤りは、終了コードに表れず `info: atom does not occur in any rule head` とだけ出る（実測）。何も調べていない印なので `成功` にしない。
- **理由**: 例で違反が起きないことと標準エラーの出力は、`static_checks` に理由を残す。`成功` のときは、違反の例の確かめを通ったことと、節の切り取りと変異が無いことの両方を書く。
- **上限**: 検査ごとの時間とコンテナのメモリの上限で止める。

**既知の制約**

- 示すのは、書いた事実についてだけ。事実の一覧・規則・違反の例が出典と合うかは、fm-review の `fidelity` が見る。
- 事実も、それを頭に持つ規則も無い述語（引数の数が違えば別の述語）を条件に使うと、標準エラーに出るので `実行失敗` になる。`not` の条件なら、その条件だけを外す。`not` の無い条件なら、必ず成り立たないので、その規則を丸ごと外す。それが違反の規則なら、今の事実では起きようが無いので、検査を作らず `形式検証でない確認` に理由を残す。
- 例外の例外を 1 つの述語で書く形（`active` を `defeated` で決め、`defeated` を `active` で決める）は、否定を通って戻るので受けない。段ごとに別の述語に分ける。段の数が決まらなければ扱えないので、`形式検証でない確認` に残す。
- 違反の例が確かめるのは、違反に至る 1 つの経路だけ。途中の述語に規則が複数あるときは、書き誤りの起きやすい経路（繰り返したどるものなど）を通る例にする。どの経路を通るかは `fidelity` が見る。
- 導かれた違反が非常に多く、標準出力が共通の上限（1 MiB）を超えると、`反例` でなく `未実行` になる。
- 性質の変異は流せず、検出能力は未確認になる。

### Isabelle/HOL のモデルと計画（#431）

対象定理と入力の対応は、モデルの性質の `isabelle`（`$defs/IsabelleTarget`）に 1 度だけ持つ。`plan-skeleton` は `files` を検査の `input_refs` に写し、`check-plan` は同じ値で照合をやり直す。照合の規則は `checks_isabelle.rs` が正本。下の対応に欠陥が無ければ、`check-model` と `check-plan` は `run-checks` と同じ文法（`isabelle_source.rs`）も見て、外れた書き方を欠陥 `isabelle-grammar` にする。実行側だけが拒むと、fm-model が直せる段を過ぎてから `未実行` になるためである。

| 対応 | 照らすもの |
|---|---|
| 入力の場所 | `model_id` はパスの 1 要素の id（`.`・`..` は不可）。`files` は `out/models/<model_id>/` の直下の `ROOT` 1 つと `.thy` だけ。fm-model が書く場所なので、これより広い参照は要らない |
| 入力版 | 本文の SHA-256 と `digest`。Isabelle 自体の版と sha256 は契約に写さない。版の正本は [tools.json](../../plugins/loom/containers/tools.json)（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)） |
| session | `ROOT` の session 名と `theories`、`.thy` の theory 名と import |
| 対象定理 | `query_ref` の `.thy` にある宣言がちょうど 1 つで、命題が `statement` と一致する（引用の外の空白の違いは無視し、引用の中は空白も含めて同じであること） |

- **ROOT を `config_ref` に載せない**: `config_ref` は主の入力と同名であることを要求する（TLC の規則）ので、`ROOT` では必ず落ちる。
- **読めない形は拒む**: `.thy` と `ROOT` は字句だけを読む。受け付けない書き方は、正しい Isabelle でも欠陥にする。
- **照合の外**: 証明の成否と oracle は見ない。次の実行が確かめる。`sorry`・`axiomatization`・`locale` などは文法が拒む。

### Isabelle の実行（#432）

`run-checks` は `isabelle` の検査を `IsabelleAdapter`（`adapter_isabelle.rs`）で流す。`.thy` は信頼しない。Isabelle の theory は `ML` などで任意のコードを実行でき、終了コード 0 は対象の定理を証明したことを示さないためである。

1. **照らす**: `out/models` の対象と、いまの本文で上の照合をやり直す。前回の記録を消すか再利用するかを決めるより先に行う。`run-checks` は流す前に、計画の全検査（絞り込みの対象外も）の記録のうち、読めないかスキーマに合わないものと、`input_digests`（計画・モデルの契約・`input_refs`）がいまの入力と違うものと、今の image の結果でないもの（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）と、照合が拒むのに判定が `未実行` でないものを消す。1 つでも消せなければ、何も流さずに exit 2 で止まる。残った記録の再利用には、[無いときの扱い](#手法の選定と検証器の発見340) の条件に加えて、`proof.target_digest` が今の対象と同じことを求める。
2. **書き直す**: 許した字句だけを読み（`isabelle_source.rs` が正本。上の照合と共有する）、theory を書き直して実行する。元のファイルは実行しない。引用符の外に出る語は、許したコマンド・証明 method・属性だけで、他の名前は引用符で囲む。`ML`・`sorry`・`axiomatization`・`locale`・記法の変更・antiquotation・`eval`・`tactic`・HOL 以外の親や import は受けない。
3. **隔離する**: 実行ごとの作業ディレクトリ（`state_dir/work/isabelle/<検査 id>-<pid>`、実行後に消す）に、`HOL` を親にした `ROOT`、書き直した theory、検査用の theory を生成する。`HOME` も新しくし、利用者の設定と過去の build の記録を読ませない。コンテナの中で動かし、環境変数は `HOME`・`USER_HOME` だけを渡し、ネットワークにつながない（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。一時ファイルはコンテナの中の `/tmp` を使う。
4. **確かめる**: 検査用の theory が、対象定理の存在、命題と `statement` の一致、oracle、定義と typedef 以外に足された公理を調べ、実行ごとの番号と対象の指紋を付けて結果ファイルに書く。入力の文字列は文字コードの列で渡すので、ML の本文に入らない。

終了コードが 0 で、結果ファイルの番号と指紋が今回のもので、`proved` のときだけ `成功` にする。結果の内訳は記録の `proof.result`（`$defs/ProofResult`）に残す。

| 場合 | 判定 | `proof.result` |
|---|---|---|
| 対象の定理を証明した | 成功 | `proved` |
| 実行の前に拒んだ（確定後に変わった入力・定理欠落・別命題・`sorry`・公理の追加・対象の不備・許していない書き方） | 未実行 | `stale_input`・`theorem_missing`・`statement_mismatch`・`proof_omitted`・`axiom_added`・`invalid_target`・`unsupported_syntax` |
| 検査用の theory が拒んだ | 実行失敗 | `theorem_missing`・`statement_mismatch`・`proof_omitted`・`oracle_used`・`axiom_added` |
| build が失敗した | 実行失敗 | `proof_failed` |
| 終了コードは 0 だが、結果が無い・今回のものでない | 実行失敗 | `no_evidence`・`stale_result` |
| 始まったのに、終わりの記録が無い | 実行失敗 | `no_evidence` |
| 検査の時間の上限か依頼元の上限に達した | 時間切れ | `timeout` |
| 起動した後、他の理由で止めた | 未実行 | `not_finished` |
| 起動の前に終わった（依存する検査が成功でない・依頼元の上限に達していた・中断・プロセスを起動できない） | 未実行 | 無し（`run-checks` の出力の `not_started_reason` か `start_failure`） |
| 実行環境か image が無い | 未実行 | 無し（`unavailable_reason`） |
| 作業場所を用意できない・`max_checks` で飛ばした・道具が始まらず前回の、判定が `未実行` でない記録を残した | 記録を書かない（`run-checks` の `skipped` に理由） | 無し。`out/checks` に残る前回の記録は、いまの入力と指紋が同じ結果 |

- **反例にしない**: 証明の失敗は、命題が偽であることを示さない。
- **直す段**: `proof` を持つ `成功` でない検査は、`proof.result` ごとに直す段と流し直す手順を `check-det` の出力の `return_to` に持ち、`render` がログの場所と並べて示す（表は `adapter_isabelle.rs` の `ProofResult::return_to`）。対象の theory が原因になりうる理由はモデル、`timeout` は依頼元の上限なら依頼、検査の上限なら計画、今回の実行の根拠が無い理由は実行へ戻す。z3 が決められないと答えた `no_evidence` は、流し直しても変わらないのでモデルへ戻す。補題の `反例` は、対象が性質を満たさないこともあるので段を付けず、fm-diagnose が原因を決める。`proof` の無い検査には付かず、理由は上の表の場所から読む。遷移条件の落としと証明の不足はどちらも `proof_failed` で、区別は fm-diagnose が出典とモデルの照合で行う。
- **空虚な仮定**: 出典に無い前提や両立しない前提を置いた定理は証明でき、`成功` になる。検査は `成功` のままで、fm-diagnose の主題にもしない。この誤りを持つのは fm-review の `fidelity` 観点で、`成り立たない` なら性質は検証済みにならず（`meaning_confirmed` が偽）、`check-det` の `meaning` が直す段 model と流し直す手順を付け、`render` が `## 確認` に示す。
- **止め方**: 時間の上限では、名前を指定してコンテナごと止める（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。
- **限界**: 受けるのは 1 つの命題と、`by`・`apply … done` の証明だけ。Isar の構造化証明、`assumes … shows …`、対象の命題の `\<And>`・`!!`（位置を問わない）、ASCII 以外の記号は拒む。定義が意図どおりか（既存の名前と同じ名前の定義を含む）は見ない。sanity・変異は無い。
- **場所の限界**: `state_dir` の、symlink を解決した後の絶対パスに使えるのは ASCII の表示文字と空白で、`\ $ : " ' ~` は使えない（Isabelle がパスとして読めない）。`input_refs` は symlink をたどるので `state_dir` の外のファイルも読めるが、本文は契約の digest と照らし、実行するのは書き直した複製だけである。
- **検査**: 判定は `tests/isabelle_run.rs`、受付から報告までの通し（定員の例と、遷移条件の落とし・空虚な仮定・構文の誤り・`sorry`）は `tests/isabelle_pipeline.rs`、実物の Isabelle では [make test-isabelle](../../tests/formal/isabelle/README.md#run-checks-の検査)（CI は Linux x86_64）で確かめる。

### Lean の実行（#384）

`run-checks` は `lean` の検査を `LeanAdapter`（`adapter_lean.rs`）で流す。終了コード 0 は、対象の定理を公理の追加や `sorry` なしに証明したことを示さないので、Lean に対象の命題と公理を出させて確かめる。

- **入力**（正本は `checks_lean.rs`）: 性質は `query_ref`（`.lean` 1 つ）と `lean_theorem`（対象定理の完全修飾名）を持ち、`query_ref` と同じディレクトリの `lean-toolchain` が Lean の版を固定する。検査の `input_refs` はこの 2 つちょうどで、`check-plan` が照らす。`check-model` と、流す前の `run-checks` は、いまの本文で契約を照らし、食い違えば流さず `skipped` にする（TLC の「入力の一致」と同じ扱い）。構文・定理の有無・証明の成否は静的に見ず、Lean が決める。
- **発見**（正本は `tools.rs`）: 検査ごとに、`lean-toolchain` の版の image を使う。ローカルの Lean と elan は探さない。無いときの理由と `probe-tools` が返す版は [検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定) に従う。
- **コマンド**: `lean --json <作業>/<ファイル>`。`lake` は依存を取りに行くので使わない。環境変数は渡さない。作業ディレクトリは `state_dir/work/lean/<検査 id>-<pid>`。
- **確かめる**: `.lean` の本文の末尾に検査用の行を足し、対象が証明された命題であること、Lean が読んだ命題、依存する公理を出させる。許す公理は `propext`・`Classical.choice`・`Quot.sound` だけ。

結果の内訳は記録の `proof.result`（`$defs/ProofResult`）に、Lean が読んだ命題は `proof.statement` に残す。条件の優先順は `adapter_lean.rs` が正本。

| 場合 | 判定 | `proof.result` |
|---|---|---|
| 対象の定理を、許す公理だけで証明した | 成功 | `proved` |
| 本文に error がある | 実行失敗 | `proof_failed` |
| 対象の定理が無い | 実行失敗 | `theorem_missing` |
| 対象が証明された命題でない（`def`・`unsafe` など） | 実行失敗 | `invalid_target` |
| 対象が `sorry` に依存する（公理 `sorryAx`）か、Lean が `sorry` の message（`hasSorry`）を出した。対象が使わない宣言の `sorry` は、本文が `warn.sorry` を切ると拾わない | 実行失敗 | `proof_omitted` |
| 許す公理の外に依存する（`native_decide` を含む） | 実行失敗 | `axiom_added` |
| 出力を読めない・証拠が揃わない・終了コードが合わない | 実行失敗 | `no_evidence` |
| 時間の上限に達した | 時間切れ | `timeout` |
| 起動した後、他の理由で止めた | 未実行 | `not_finished` |

- **`proof` が無い場合**: 入力が契約と食い違えば記録を書かず、`run-checks` の `skipped` に理由が残る（要る版が無いだけなら、こちらが先に決まる）。コンテナ実行環境か、要る版の image が無ければ `未実行` の記録の `unavailable_reason` に残る。起動の前に終わった場合と作業場所を用意できない場合は、Isabelle の表と同じ。
- 証明の失敗を反例にしないことと、直す段（`return_to`）は Isabelle と同じに扱う。
- **限界**:
  - 1 ファイルで、使えるのは Lean 本体の `Init`・`Std` だけ（Mathlib や補助ファイルは使えない）。
  - 入力は信頼するコードとして扱う。`#eval` や macro で出力を偽る入力は防がない。コンテナで動かしても、この扱いは変わらない（「[実行のメモリの上限と隔離（#475）](#実行のメモリの上限と隔離475)」）。
  - `module` で始まるファイルは、証明が正しくても `invalid_target` になる。
  - 本文が `pp.all`・`pp.universes` を開いたままにすると、標準の公理も宇宙の引数つきで表示され、正しい証明が `axiom_added` になる。標準の公理と同じ短い名前の宣言（`My.propext` など）を持つ名前空間を開いたまま終わる本文でも、`_root_.propext` のように表示され、同じことが起きる。
  - 本文に `#exit` があると、足した行が読まれず `no_evidence` になる。直す段は実行（`checks`）と出るが、流し直しでは直らないので本文から除く。
  - 命題が出典の性質を写しているかは見ない。fm-review の `fidelity` が見る。
  - sanity・変異は無く、検出能力は未確認になる。

### ポテンシャルの義務（#477）

数量の上界は、ポテンシャルの候補をモデルに書けば、状態を列挙せずに z3 で示せる。候補が証明になっているかを役の申告に任せると、遷移と無関係な query でも `無界の証明` になる。そこで、確かめる義務は全てモデルから機械が作り、`check-model`・`run-checks`・`aggregate` が照らす。候補は、`find-potential` で探すか、役が書く。どちらの候補も同じ義務で確かめる。

状態ごとの不変条件は、候補 `(<= L R)` にその状態の `offset` を足した `L + offset <= R` と、`non_negative` の変数が 0 以上であることの連言である。義務は次の 3 種類で、1 つの query にまとめて流し、`unsat` なら全て成り立つ。義務ごとに検査を分けると、計画から 1 つ抜けても残りの成功だけで `検証済み` になりうるためである。

| 義務 | 前提 | 結論 |
|---|---|---|
| `init` | `initial_condition` | 初期状態の不変条件 |
| `tr:<遷移 id>` | 遷移元の不変条件と `guard` | 更新した後の、遷移先の不変条件 |
| `bound:<状態>` | その状態の不変条件 | `bound` |

**受ける形**: 変数と入力は `Int`。項は整数・変数・`+`・`-`・`*`（定数でない因子は 1 つまで）。条件は `true` か、2 引数の `<=`・`<`・`>=`・`>`・`=` と、その `and`。`bound` は `=` を除く比較 1 つ、候補は `(<= L R)` 1 つ。入力を使えるのは `guard` と `updates[].term` だけ。外れれば `check-model` が理由つきの欠陥 `obligation-form:<性質 id>` で返す。黙って読み飛ばすと、義務が欠けたまま証明になるためである。同じ理由で、`state_machine` と `transitions[]` に決められた欄以外（`effects`・`havoc` など）があるときも拒む。`potential` を書けるのは `smt-lib` のモデルだけである。

| 対象外 | 理由と行き先 |
|---|---|
| 変数どうしの積（値の決まらない定数を係数にする場合を含む）、`div`・`mod`、`or`・`not`・`ite`・`let`、配列・集合 | 義務を整数の線形の比較に限るため。`smt_expressible` を `false` にして `lean4` で示す |
| 2 本以上の不等式が要る候補（`non_negative` で足りるものを除く） | 候補は 1 本だけ受ける。同じく `lean4` で示す |
| `interval_composition`・`inductive_invariant`・`ranking` | 義務を機械で作れず、query が証明になっているかを照らせない。`lean4` で示し、証明は Lean が検査する |

**候補の探索（`find-potential`）**: `select-method` が `bound-needs-certificate` を返した性質について、fm-model がモデルと上界を渡して呼ぶ。入力も結果の書き先も fm-model のモデルであり、後の段で呼ぶと確定した契約を書き換えることになるためである。返すのは候補か、候補が無い理由だけで、合否は決めない。候補が誤っていても、`run-checks` が `proof_failed` にする。

係数・状態ごとの `offset`・0 以上と主張する変数を未知数にし、3 種類の義務が成り立つ条件を実数の線形の式で書いて、z3 に 1 回で解かせる。答えの分数は、分母を払って整数にする。義務の前提に置く不変条件の不等式は、使わないか、そのまま 1 回使うかに限る。何倍して使うかも未知数にすると、係数との積になり線形でなくなるためである。

受ける形は上と同じ（候補の欄は要らない）。次のものは、受ける形でも見つからない。候補を役が書けば、確かめることはできる。

| 見つからないもの | 理由 |
|---|---|
| 不変条件の不等式を、1 倍でない正の倍率で使うもの（値を倍にする更新など） | 上の限定のため |
| 整数だから成り立つもの（端数の切り捨てが要る） | 実数で解くため |
| 不等式を使わないと 0 以上と示せない変数 | 0 以上であることは、`non_negative` と `guard` だけから示すため |

候補が無ければ `reason` に理由が入る。理由ごとの次の手と、候補なしの性質の書き方は、[fm-model の手順](../../plugins/loom/skills/fm-model/SKILL.md#手法別formalismの拡張口) が正本。

| `reason` | 意味 |
|---|---|
| `unsupported-form` | 受ける形の外か、係数が大きすぎて計算できない。z3 は起動していない |
| `no-candidate` | この探し方では見つからない。上界が偽という意味ではない |
| `time-limit` | 時間の上限に達した |
| `no-answer` | z3 が答えを出さない、メモリの上限を超えた、答えを候補に直せない |
| `tool-unavailable` | z3 を使えない |

候補なしの性質は `bound-needs-certificate` のまま `未実行` にし、反例にはしない。検査しない query を作らせないため、証明や query の欄も書かせない。

時間の上限は 1〜60 秒で、省くと 60 秒。上限は z3 の探索に掛かり、コンテナの起動の時間は含まない。z3 が守らなければ、入口が止める。60 秒にしたのは、下の実測で、終わるものは 1 秒足らずで済み、終わらないものは長くしても終わる保証が無かったためである。測ったのは、カウンタを減らしながら次のカウンタを増やす合成モデルで、z3 5.5.0、手元で 1 回ずつ、起動の時間を含む。

| 変数／遷移 | 探索の時間 |
|---|---|
| 7／5 | 0.2 秒 |
| 12／10 | 0.2 秒 |
| 22／20 | 0.2 秒 |
| 22／100 | 0.3 秒 |
| 44／200 | 0.8 秒。上界の係数を 1 小さくすると、60 秒で時間切れ |

**実行と結果**: `run-checks` は流す前に、いまのモデルから query を作り直して照らす。`unsat` なら続けて、義務ごとに前提が成り立ちうることを確かめる。前提が矛盾する義務は、何も示さずに通るためである。検査の `tool_time_limit_seconds` は、この確かめも含めた合計に使うので、要る時間は義務の数に比例する（値の決め方は fm-plan が持つ）。

| 場合 | 判定 | `proof.result` |
|---|---|---|
| 全ての義務が成り立ち、どの前提も成り立ちうる | 成功 | `proved` |
| 成り立たない義務がある（名前は `proof.detail`） | 実行失敗 | `proof_failed` |
| 前提が決して成り立たない義務がある（矛盾した初期条件、不変条件が矛盾する状態、`guard` が遷移元の不変条件と両立しない遷移。名前は `proof.detail`） | 実行失敗 | `vacuous_premise` |
| z3 を起動した後、時間の上限に達した | 時間切れ | `timeout` |
| z3 が答えを出さない・異常終了など | それぞれの判定 | `no_evidence` |
| z3 を起動しなかった（z3 が無い・依頼元の期限・依存する検査が成功でない） | 未実行 | 無し。理由の場所は「Isabelle の実行（#432）」の表と同じ |
| モデル・計画・query が食い違う | 流さず、`run-checks` の `skipped` に理由が残る（z3 が無ければ `未実行`） | 無し |

- **反例にしない**: 候補が落ちたことは、上界が偽という意味ではない。候補が遷移で保たれないだけのこともあるので、`counterexample` は `null` にする。直すのは、まず候補（係数・`offset`・`non_negative`）と、出典と照らしたモデルの遷移である。
- **`vacuous_premise` の直し方**: 起きない遷移をモデルから外すか、候補か初期条件を直す。出典にある遷移を外したら、対応表に `範囲外` と理由で残す（fm-review の `fidelity` が見る）。見つけるのは前提の矛盾だけで、初期状態から届かないだけの状態や遷移は見つけない。
- **集約**: 無界の証明を主張する性質は、`check_verdicts` が `成功` でも、今の入力で証明した検査の記録が無ければ `検証済み` にしない。同じ性質を主張するモデルの性質が複数あれば、その全てに証明を求める。揃わない性質は `aggregate` の出力の `unproved_certificates` に載る。これは証明が揃わないことだけを表し、z3 が無い場合や上限に達した場合も載る。主張は次のどれか 1 つで成り立つ。1 つの欄を書き換えても外れないようにするためである。
  - モデルの性質が `potential` を持つ、`facts.certificate` が `none` 以外、または `facts.kind` が `parametric_generality`・`inductive_property`。
  - 計画の `selection` の `facts` が同じ値を持つ、または `chosen` の理由コードか保証が無界の証明を表す。
- **止まる計画と直し方**: `interval_composition`・`inductive_invariant`・`ranking` を `smt-lib` で流す計画、`potential` の欄か機械が作った query を持たない `potential` の計画、`quantity_bound` 以外の `potential` と、素材つきの `parametric_generality`・`inductive_property` を `smt-lib` で流す計画は、証明に数えない。
  - 止まる場所: 手法の違いは `check-model` の `formalism-mismatch` と `check-plan` の `selection-facts-mismatch` に出る。`run-checks` が流さないのは、モデルの性質が無界の証明を主張するとき。計画の `selection` だけが主張するときは流れるが、`aggregate` が `検証済み` にしない。
  - 直し方: 計画だけを書き換えても直らないので、fm-model からやり直し、モデルの性質に `facts` を書く。数量の上界なら候補を上の形で書く。形の外とほかの素材は `lean4`、`inductive_property` は `isabelle-hol` のモデルに作り直す。
- **残る制約**:
  - `find-potential` は、z3 が値を返さない係数と `offset` を 0 と読む。読めない形の値が一部だけ混ざった答えもこれと区別できず、`no-answer` でなく候補として返る。誤った候補は `run-checks` が落とす。
  - モデルが出典の遷移を全て写しているか、`bound` が性質の意味と合うかは機械で決まらない。fm-review の `fidelity` が見る。
  - payload の最上位の `transitions` は id だけを照らす。
  - 契約の JSON の 1 つのオブジェクトに同じキーを 2 回書くと、後の値だけが残る（全ての契約に共通）。

### 補題の照合

パラメータに対する一般性を z3 の補題（`parametric-smt-lemma`）で示すとき、query は役が書く。`unsat` は query の中の前提が矛盾していても出るので、答えだけでは証明にならない。`run-checks` は流す前に query の形を照らし、`unsat` の後に前提が成り立ちうることを確かめる。

**受ける形**: 1 つでも外れれば、`check-model` が欠陥 `lemma-form:<性質 id>` で返し、`run-checks` は流さない。

- 使える命令は `set-logic`・`declare-const`・`declare-fun`・`declare-sort`・`declare-datatype`・`declare-datatypes`・`define-sort`・`define-fun`・`assert`・引数の無い `check-sat`。再帰の定義（`define-fun-rec`・`define-funs-rec`）は、持ち込んだ矛盾が前提の確かめで見つからないので使えない。
- 全ての `assert` に名前があり、重ならず、`properties[].clauses` の名前と過不足なく一致する。
- 節の役は `rule`・`premise`・`goal` のどれかで、`goal`（結論の否定）と、それ以外の節が 1 つ以上ずつある。

`run-checks` は加えて、検査の対象と `inventory_property_ids` がモデルの性質と一致することを照らす。`input_refs` と `expected` の条件は「[指紋による鮮度判定](#指紋による鮮度判定)」の「z3 の検査を流す条件」にある。

**実行と結果**: 本体が `unsat` なら、`goal` の節を除いた query が `sat` になるかを続けて確かめる。`tool_time_limit_seconds` は 2 回の合計に使う。z3 を起動しなかったときと時間の上限に達したときは「ポテンシャルの義務（#477）」の表と同じ。

| 場合 | 判定 | `proof.result` |
|---|---|---|
| 結論が出て、規則・前提は成り立ちうる | 成功 | `proved` |
| 規則・前提を満たし、結論に反する値がある | 反例（証人つき） | `proof_failed` |
| 規則・前提が矛盾する | 実行失敗 | `vacuous_premise` |
| どちらかの query を z3 が決められない（直す段はモデル） | z3 の答えの判定 | `no_evidence` |
| どちらかの query で z3 が異常終了した（直す段は実行） | 実行失敗 | `no_evidence` |
| どちらかの query がメモリの上限を超えた（直す段は実行） | 「[実行のメモリの上限と隔離（#475）](#実行のメモリの上限と隔離475)」の規則 | `no_evidence`（時間の上限で止めていれば `timeout`） |

- **止まる計画と直し方**:
  - 形の外の query: `rule`・`premise` に前提を、`goal` に結論の否定を書き分ける。再帰の定義は、要る展開だけを `rule` に書くか、`lean4` で示す。
  - z3 が決められない query: `∀` の規則があると、正しい補題でも前提の確かめで止まることがある。補題に要る項へ具体化して `∀` を外すか、`smt_expressible` を `false` にして `lean4` で示す。
  - `smt-lib` のモデルのまま、`facts` から引いた手法が補題でもポテンシャルの義務でもない性質（`inductive_property` など）: `run-checks` は流さない。表の手法のモデルに作り直す。
  - 無界の証明を主張するモデルの性質（`lean4`・`isabelle-hol` も）に `inventory_property_ids` が無い: どの性質の証明か決まらないので、`check-model` が欠陥 `obligation-property:<性質 id>` で止める。`check-model` を通さずに流すと、証明できても集約で `停止` になり、`unproved_certificates` に載る。モデルの性質に欄を足す。
  - 前の版で `成功` と記録した補題: 前提の確かめが無いので数えない。`run-checks` が流し直す。
- **残る制約**:
  - 規則・前提・結論が出典のものか、出典に無い前提でパラメータの範囲を狭めていないかは機械で決まらない。もっともらしい規則を添えた無関係な補題も形は通る。fm-review の `fidelity` が見る。

### 実行のメモリの上限と隔離（#475）

防ぐのは、自分たちが作ったモデルの状態爆発などで、検証器が機械のメモリを使い切ること。OS の権限からの隔離が要るような、第三者のモデルの実行は対象にしない。検証器の入力は、利用者の権限で動く agent か利用者が作るためである。Isabelle の節の「`.thy` は信頼しない」は、証明していないものを成功にしないための話で、これとは別である。

**上限**

- **値**: 1 実行ごとに 4 GiB で固定し、コンテナのメモリの上限として、実行環境の分の余裕を足して渡す（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。値は定数にする（正本は `solver.rs` の `MEMORY_LIMIT_BYTES`）。標準出力の上限と同じく、入力の口は足さない。
- **測り方**: 上限の超過、最大メモリ、CPU 時間は、入口がコンテナの cgroup から読んで記録に残す。道具の全ての子孫を含む。
- **TLC の heap**: `-Xmx` を上限の 3/4（3 GiB）にする。指定しなければ、Java 21 の既定の最大 heap は、通常、コンテナのメモリの上限の [25%](https://docs.oracle.com/en/java/javase/21/docs/specs/man/java.html)（4.5 GiB なら約 1.1 GiB）で、上限の多くを使えないまま heap を使い切る。残りの 1/4 は heap の外の分に空ける。heap の外は、heap 256 MiB の実測で約 110 MiB だった。3 GiB では測っていない。

**超えたときの分類**

| 場合 | 判定 | `detected_by` |
|---|---|---|
| 入口がメモリ不足での停止を記録した | 答えが無かったときと同じ（下の規則） | `実行側` |
| TLC か Alloy が heap を使い切って自分で終わった | 実行失敗 | `道具` |

- 上限を超えた実行の出力は、道具の結果として受け取らない。`sat`・`unsat` を既に読んでいても、道具が同時に終わっていても捨て、答えが無かったときと同じ終わり方にする。結果を得る前に止めた実行になるので、判定は SP-FORMALMETHOD-011 の今の文のまま決まる。上限を超えた検査を `成功` にも `反例` にもしないことが、#475 の完了の条件だからである。
  - 先に別の理由で止めていれば、その理由の終わり方にする。依頼元の期限と道具の時間の上限なら `時間切れ`、中断と出力の上限なら `未実行`。
  - まだ止めていなければ `未実行`（`stopped_by: その他`）にする。
  - `memory_limit_hit` はどちらでも残す。
- 上限は環境に依存する内部の選択なので、仕様には書かない（PR-CONSUMER-033）。
- 上限を超えた検査の終わり方は、どれも判定のオラクル（`tests/formal/formal-method-spec/enum_table.txt`）に既にある状態で、判定も一致するので、足す状態は無い。
- `run-checks` が止めていない道具の失敗は、SP-FORMALMETHOD-011 のとおり `実行失敗` にする。
- TLC と Alloy には `-XX:+ExitOnOutOfMemoryError` を渡す。使い切ると終了コード 3 で終わり、標準出力に `Terminating due to java.lang.OutOfMemoryError` の行が残る。渡さないと、TLC は heap 64 MiB の実測で 120 秒たっても終わらず、`時間切れ` になって理由が失われる（渡すと 13 秒。TLC 2.19・Java 11）。

**記録**: 理由は検査の記録の `performance.memory_limit_hit` に残す。当たらなければ `null`、当たれば `detected_by` と `limit_bytes` を持つ。反例の再実行の記録では `replay_memory_limit_hit`、節の切り取りの記録では各実行の `memory_limit_hit` に残す。ポテンシャルの義務ごとの確かめと、補題の前提の確かめは検査の本体に数え、超過を `performance.memory_limit_hit` に残す。`run-checks` の `performance.findings` の `finding-memory-limit` は検査の本体の超過だけを数え、再実行と切り取りの超過はそれぞれの記録だけに残る。入口が記録したメモリ不足を含む記録は再利用されず、次の `run-checks` が流し直す。TLC か Alloy が自分の heap を使い切った記録は再利用されるので、流し直すには `force: true` を渡す。

**限界**

- 上限は 1 実行ごとなので、合計は最大で「上限 × 並列数」になる。24 GB の機械で 8 並列なら物理メモリを超えうる。下げるには既存の `concurrency` を使う。
- コンテナに固有の限界は、「検証器のコンテナ」の「既知の制約」にある。

**隔離を目的にした sandbox は入れない**

道具がファイルを書いたりコードを動かしたりする経路は実際にある。z3 は query の `(set-option :regular-output-channel "<ファイル>")` でファイルを書け（実測）、Lean は `#eval` からファイルを書ける（実測）。それでも、入力を作る側が既に同じ権限を持つので、隔離で防げるものは少ない。一方、隔離のためだけに入れるには、どの手段も費用が大きい。

| 手段 | OS | 費用と制約 |
|---|---|---|
| `sandbox-exec` | macOS | 追加の導入は要らないが、man に DEPRECATED とある |
| [bubblewrap](https://github.com/containers/bubblewrap) | Linux | 導入が要る。完成した方針は無く、守りは渡す引数で決まる。[Ubuntu 24.04](https://documentation.ubuntu.com/release-notes/24.04/) は非特権の user namespace を制限する |
| [Landlock](https://docs.kernel.org/userspace-api/landlock.html) | Linux | 使える制限が kernel の ABI で変わる（TCP は ABI 4 から、UDP は ABI 10 から） |
| コンテナ | 両方 | 実行環境と、検証器を入れた image が要る。隔離ではなく、導入の手間と版のずれを無くすために採用した（[検証器のコンテナ](#検証器のコンテナ2026-12-25-の利用者の決定)）。[Docker Desktop](https://docs.docker.com/desktop/setup/install/mac-permission-requirements/) は macOS では Linux の VM の中で動かす |

コンテナの採用で隔離も増えるが、第三者の作ったモデルを安全に流せるとは扱わない。そうしたモデルを受けるようになったら、守る範囲を決め直す。

### 検証器のコンテナ（2026-12-25 の利用者の決定）

検証器をローカルに導入しておく前提をやめ、道具ごとのコンテナで動かす。別の PC でも、同じ版の検証器を同じ手順で使えるようにするためである。利用者は、全ての検証器をコンテナにすること、道具ごとに分けること、Alpine などの軽量な image を基本にすることを決めた。「実測」は、2026-12-26 に arm64 の Mac（macOS 27.3）の `container` 1.8.0 で測った値を、「CI の実測」は、x86-64 の `ubuntu-latest` の Docker で測った値（実行の記録は [Isabelle](https://github.com/yoshiysh/claude-plugins/actions/runs/51825514479) と [Lean・check-evidence](https://github.com/yoshiysh/claude-plugins/actions/runs/51841695221)）を指す。

**構成**

```text
ホスト                                         コンテナ（起動ごとに作って消す）
fm-run ─→ formal-method-core ─┬─→ z3
                              ├─→ TLC
                              ├─→ Alloy
                              ├─→ clingo
                              ├─→ Lean（版ごとに image を分ける）
                              ├─→ Isabelle
                              ├─→ Verus
                              ├─→ LemmaScript
goal-cli.mjs ─→ 同上 ─────────┴─→ check-evidence
```

- **経路は 1 つ**: コンテナだけで動かし、ローカルの道具は探さない。両方を残すと、どちらで動いたかで版と結果が変わる。
- **コンテナ同士は通信しない**: 検証器は互いを呼ばず、起動と結果の集約は今と同じく `formal-method-core` が持つ。常駐するサービスも置かない。
- **起動の知識は `formal-method-core` に 1 つだけ置く**: `run-checks`（再実行・切り取り・義務の確かめを含む）・`find-potential`・check-evidence が、下の「1 回の起動」の同じ関数を使う。
- **コンテナ実行環境**: Docker と、Apple の [`container`](https://github.com/apple/container) に対応する。後者は、利用者の Mac にあるのがこれで、Docker は無いため。環境変数で実行体を指せばそれを、無ければ Docker、`container` の順に見つかったものを使い、使ったものを記録に残す。引数の形は、実行体のファイル名が `container` なら `container`、他は Docker とする。
- **テストの差し替え口は、この環境変数だけ**: 偽の実行環境を指せば、全ての道具を偽物にできる。入力や他の環境変数で、道具の実行体を差し替える口は置かない。
- **ホストに残る前提**: コンテナ実行環境、Node、`formal-method-core`、`prd-graph`。後の 2 つのビルドには今と同じく Rust の toolchain が要り、別の PC でもこの手間は残る。ビルド済みの実行体の配布は、公開を伴い、検証器のコンテナ化とは別に決められるので、この設計に含めない。

**image**

`plugins/loom/containers/<道具>/Dockerfile` に置く。loom の利用者に届くのは、この plugin のファイルだけだからである。版・取得元・sha256 は `plugins/loom/containers/tools.json` を正本とする。リポジトリ自身の形式モデルの検査（`tests/formal/`）も、`prepare-image` が用意する同じ image を使い（起動口は [in-image.sh](../../tests/formal/in-image.sh)）、版を二重に持たない。

| image | 実行時のベース | 中身と作り方 | ベースの理由 |
|---|---|---|---|
| z3 | Alpine | 公式の glibc 版の実行体と、それが要る共有ライブラリだけを、`debian:trixie-slim` の builder 段から写す | [Alpine 3.25 の package](https://pkgs.alpinelinux.org/packages?name=z3&branch=v3.25) は 5.4.1 で、固定した版と違う。glibc のライブラリを一緒に写せば、[公式の実行体](https://github.com/Z3Prover/z3/releases/tag/z3-5.3.3) が Alpine でも動く |
| TLC | Alpine | `jlink` で要る module に絞った Java 21 と `tla2tools.jar` | [公式の Java 21 の Alpine 版](https://hub.docker.com/_/eclipse-temurin/tags?name=21-jre-alpine) は amd64・arm64 の両方がある。17 の Alpine 版には arm64 が見当たらない |
| Alloy | Alpine | `jlink` で要る module に絞った Java 21 と `org.alloytools.alloy.dist.jar` | TLC と同じ |
| clingo | Alpine | [PyPI のソースの配布物](https://pypi.org/project/clingo/5.8.3/#files)（5.8.3）から、Python と Lua を外して静的にリンクした実行体を作る（arm64 の Mac で 35 秒、5.3 MB。実測） | 1 つの sha256 で両方の arch に使える。公式の GitHub の release に Linux の実行体が無く、PyPI の wheel は Python が要る。Alpine 3.25 の package（5.8.2）は、更新されると古い版を取れなくなる |
| Lean | `debian:trixie-slim` | 公式の Linux の配布物から、証明の確認に要らないものを外す | 公式の対応環境は [glibc 2.26 以上（x86-64）・2.27 以上（aarch64）](https://lean-lang.org/doc/reference/latest/platforms/)。musl 版は [提供しない判断](https://github.com/leanprover/lean4/issues/2931)。`debian:trixie-slim` の glibc は 2.41（実測） |
| check-evidence | `debian:trixie-slim` | Lean の builder 段で `lake build` し、実行体だけを写す | Lean でビルドするので glibc が要る。Lean の image と層を共有でき、要る共有ライブラリを全て持つ。より小さい busybox の glibc 版（39 MB。`debian:trixie-slim` では 67 MB）は、ビルドした時と別の版の glibc で動かすことになるので採らない |
| Isabelle | `debian:trixie-slim` と `libfontconfig1` | 公式の [`linux`・`linux_arm` のアーカイブ](https://isabelle.in.tum.de/website-Isabelle2026/dist/) から、`build` に要らないものを外す | musl への対応を確認できない。[公式の image](https://isabelle.in.tum.de/website-Isabelle2026/installation.html) も Ubuntu を使う |
| Verus | `rust:1.100.1-slim-trixie` | 公式の [Linux のアーカイブ](https://github.com/verus-lang/verus/releases) を展開する | Verus は、ビルドに使った版の Rust の toolchain（`librustc_driver` と rustup）が無いと動かない。固定した Verus の `version.json` が示す版が 1.100.1 なので、ベースの版は Verus の版と一緒に変える |
| LemmaScript | `node:26-trixie-slim` | [npm の配布物](https://www.npmjs.com/package/lemmascript)に、LemmaScript の commit の `package-lock.json` で依存を足す。Lean の配布物を展開し、LemmaScript の Lean ライブラリを、Velvet・Mathlib などの固定した commit のソースから `lake build` する。Mathlib のビルド済みキャッシュは、中身を照らす手段が無いので取得しない | 変換器が Node で動き、Lean に glibc が要る |

- **ベースより中身を削る**: `debian:trixie-slim` は圧縮後で約 29 MB（amd64）。Lean と Isabelle は展開後に GB の単位になるので、ベースを Alpine に替えても差は小さい。
- **TLC の Java の module**: image は 44.8 MB になった（圧縮された layer の合計。実測）。`tla2tools.jar` に Java 11 の `jdeps` を掛けると `java.base`・`java.desktop`・`java.logging`・`java.management`・`java.naming`・`java.rmi`・`java.security.sasl`・`jdk.attach`・`jdk.jfr`・`jdk.unsupported` が挙がった。この組を入れる。
- **Lean で外すもの**: `.a`・`.ilean`・clang・LLVM など、証明の確認に要らないもの。実測では、4.36.0 の配布物（圧縮 609 MB、展開後 3.2 GB）が、圧縮された layer の合計で 732 MB の image になった。`.ir`・`.sig` は、外すと `run_cmd` のコンパイルが失敗し、`.olean.server`・`.olean.private` は、無いと読み込めないので残す（どちらも macOS 版で確認）。
- **Lean の速さとメモリ**: 起動込みの実測で、`omega`・`simp` は 1.4 秒・最大 0.62 GB、`import Lean` での `run_cmd` と `grind` は 3.8 秒・2.4 GB、`bv_decide` は 1.7 秒・0.87 GB。どれもメモリの上限に収まる。`bv_decide` は動くが、許す公理の外に依存するので、`run-checks` では `axiom_added` になる。
- **Lean の版**: 1 つの image に 1 版だけを入れる。対応する版は 4.36.0 の 1 つにする。版ごとに image の作成と実物での確認が要るので、要る版が出てから足す。正本は最初から版をキーにし、行を足すだけで増やせる。check-evidence をビルドする版は [lean-toolchain](../../plugins/loom/lean/lean-toolchain) が決め、その版が正本にあることをテストで照らす。lemmascript の image には、固定した LemmaScript のライブラリに合う版を入れる。正本では `lemmascript` の `lean` に置き、`lean4` のモデルが選べる版にはしない。
- **Isabelle の HOL**: 配布物に入っている HOL の heap（arm64 で 292 MB）を使い、image を作るときに build しない。x86-64 でも、build せずに動いた（CI の実測）。
- **Isabelle で外すもの**: 証明の build に要らないものを外す。一覧の正本は [Dockerfile](../../plugins/loom/containers/isabelle/Dockerfile)。証明器は、外すと正しい証明が失敗しうるので残す。実測では、展開後 2.73 GB の配布物が 1.6 GB の image（snapshot）になり、ネットワークなし・4608 MiB・ホストの uid で正しい証明の build が通った。arm64 と x86-64 の image は、どちらも実物のテストで、正しい証明を通し、偽の補題・`sorry`・公理の追加を拒んだ。`libfontconfig1` が無いと `isabelle build` が `Fontconfig head is null` で失敗する。`curl` と `perl` は要らない。
- **z3 で写すもの**: 実行体と、`ldd` が挙げる共有ライブラリだけ。image は 22.6 MB になった（圧縮された layer の合計。実測）。
- **sha256**: 正本は [tools.json](../../plugins/loom/containers/tools.json)。Lean の値は GitHub の release が公表する digest で、arm64 は取得した物と一致した。Isabelle の arm64 の値は取得した物から計算したもので、配布元が公表する値とは照らしていない。
- **材料は `formal-method-core` に埋め込む**: image の材料の全て（Dockerfile・入口の script・版の正本と、image に入れる自前のソース。一覧は `container.rs` の `include_str!`）を、`core.schema.json` と同じく持つ。`cargo install` で plugin の外に置いた実行体だけでも、image を作れる。
- **指紋**: image ごとに、その image の材料だけから計算し、image の名前に含める。z3 の版を変えても Isabelle は作り直しにならず、plugin の更新で材料が変われば、前の image は使われない。
- **image の用意**: 各 PC で、`formal-method-core` の準備のコマンドを明示して作る。検査の途中で通信や長い build が始まるのを防ぐため、`run-checks` は取得も作成もしない。registry への公開は利用者の承認が要るので、後で判断する。

**1 回の起動**

`formal-method-core` は起動ごとに、新しい一時ディレクトリ（結果の置き場）と、重ならないコンテナの名前を作る。コンテナも置き場も終われば消す。検査の作業ディレクトリと分けるのは、作業ディレクトリの名前が `<検査 id>-<pid>` で起動ごとに分かれず、作業ディレクトリを持たない起動もあるためである。

image の入口の script は、道具を始める直前に「始めた」記録を、終わった後に「終わった」記録（終了コード・メモリ不足で止められたか・入口が時間の上限で止めたか・最大メモリ・CPU 時間）を、時刻つきで置き場に書く。最大メモリと CPU 時間は、Docker でもコンテナの中から読める（CI の実測）。読めない値は `取得できず` にする。

| 項目 | 決め方 |
|---|---|
| 標準入力・標準出力 | client を通す（z3 の query と、答えを読みながらの打ち切りは今と同じ） |
| 標準エラー | 道具の分は入口が置き場のファイルに書く。client の警告が混ざると、Lean の証明が根拠なしになる（`adapter_lean.rs` の `judge`）。client の標準エラーは、実行環境の失敗の理由として別に残す |
| mount | 置き場と、あれば検査の作業ディレクトリだけを、書き込み可能にする。作業ディレクトリはホストと同じ絶対パスに置き、adapter の引数を変えずに済ませる |
| 環境変数 | client には、接続に要るもの（`PATH`・`HOME`・`DOCKER_*` など）だけを渡す。コンテナの中には adapter が決めたものだけを渡し、`PATH` は image のものを使う |
| 利用者 | Linux ではホストの uid・gid で動かす。root で書くと、ホスト側で消せない。置き場・作業ディレクトリ・`HOME` に書ける（CI の実測） |
| ネットワーク | `--network none` でつながない（実測で、外に出られない） |
| メモリ | 今の 4 GiB に、実行環境の分の余裕を足した定数にする。Apple の `container` の[既定は 1 GiB](https://github.com/apple/container/blob/main/docs/resource-usage.md) で TLC の heap（3 GiB）にも足りないので、必ず指定する。Isabelle の `build` の最大は 2.2 GB（実測）。swap は使わせない（`container` の VM には swap が無い。Docker では [`--memory-swap` を `--memory` と同じ値](https://docs.docker.com/engine/containers/resource_constraints/)にする） |

結果は、上から順に、最初に合った行で決める。

| 置き場の記録 | 終わり方 |
|---|---|
| 「始めた」が無いか、起動の時間の上限で止めた | 始めていない `未実行`（`started: false`）。client の失敗と、起動の途中の中断も同じ。起動の上限で止めたか client が終わった後に「始めた」が書かれても、道具の結果は使わない |
| メモリ不足で止められた | 読んだ答えを捨て、`memory_limit_hit` を残す（[超えたときの分類](#実行のメモリの上限と隔離475) の `実行側`）。Isabelle では子だけが止められて証明の失敗に見えることがあるので、終了コードより先に見る |
| `formal-method-core` が止めた | 止めた理由で、今と同じに分類する |
| 「終わった」が無いか、書かれる前に client が終わった | `実行失敗`（異常終了）。道具の出力は途中かもしれないので、答えとして受け取らない。証明の検査の `proof.result` は `no_evidence` にし、`proof_failed` にしない |
| 入口が時間の上限で止めた | 道具の時間の上限に達したものとして `時間切れ` にし、終了コードで判定しない。z3 では `formal-method-core` が道具の上限を強制しないので、この記録が無いと `実行失敗` と読まれる |
| メモリ不足で止められたかを読めず、終了コードが 0 でない | `実行失敗`（異常終了）。メモリ不足かもしれないので、証明の失敗と確定しない。`proof.result` は `no_evidence` にして理由を書き、「流し直す失敗」の印を付ける |
| 上のどれでもない | 終了コードと出力を、今の adapter の規則で判定する |

- **流し直す失敗**: 検査の記録に関わる全ての起動（本体のほか、義務の確かめ・反例の再実行・LemmaScript の証明の検査など、同じ検査の続きの起動）のどれか 1 つでも、実行環境の失敗（依頼元の期限・中断で止めていないのに「始めた」が無いか、止めていないのに「終わった」が無いか、メモリ不足を見分けられずに 0 以外で終わった）か、入口が記録したメモリ不足で終わったら、その検査の記録に印を付け、次の `run-checks` で流し直す。どちらも入力だけでは決まらず、流し直せば通りうる。cgroup の [`oom_kill`](https://docs.kernel.org/admin-guide/cgroup-v2.html) は VM 全体の不足で止められた場合も数えるので、自分の上限を超えたのかは見分けられない。依頼元の期限・中断で止めた起動には、始まる前でも後でも印を付けない。TLC か Alloy が自分の heap を使い切った場合は入力で決まるので、印を付けない。印は流し直すかだけを決め、記録は有効なまま残る。集約は印を見ずに判定を読み、流し直しで道具が始まらなければ、理由（実行環境か image が無い・起動の失敗・期限・中断・依存する検査）を問わず、前回の、判定が `未実行` でない記録を `未実行` で上書きしない。起動した後に `未実行` になった記録（メモリ不足など）は、その理由の `未実行` に置き換えてよい。判定は同じで、環境が戻れば流し直されるためである。流す対象に入った後に始まらなかったときは、理由と、止められずに残ったコンテナがあればその名前を `run-checks` の `skipped` に出す。
- **続きの確かめ**: 義務や前提の確かめが始まらなかったときは、理由で分ける（`obligation_run.rs` の `ask`）。依頼元の期限は `時間切れ`、他の中断は `未実行`、起動の失敗は `実行失敗`（異常終了）。実行環境の失敗で答えが出なかったときは、`proof.result` を `no_evidence` にし、`proof.detail` にその理由を書いて、モデルの直しを案内しない。
- **時間**: 道具ごとの上限は「始めた」から数える。義務の確かめの残り時間と `elapsed_ms` も、道具の時間の合計で数える。起動には別の上限を置く。依頼元の上限は、起動も含めて今と同じ期限で切る。記録には、起動の時間を準備、道具の時間を検査として分けて残す（SP-FORMALMETHOD-013）。
- **止め方**: 名前を指定してコンテナを止める。起動の途中では効かないので、効くまで繰り返す（実測では 172 回目で効いた）。停止のコマンドが戻らない場合も含めて、止めるのに掛ける時間の全体に上限を置き、過ぎたら client を終わらせて戻り、残ったコンテナの名前を記録に残す。client が終わった後に停止が失敗したときは、実行環境が image の問い合わせに答えたときだけ、コンテナはもう無いとみなす。止めた後にも置き場を読み、メモリ不足の記録があれば上の順で優先する。
- **使い回さない**: 1 回の起動ごとに 1 つのコンテナを作る。起動は約 0.63 秒、動いているコンテナへの `exec` は 0.06 秒、z3 自体は多くの問題で約 10 ms（実測）なので、z3 では起動が時間のほとんどを占める。それでも使い回さないのは、入口が PID 1 である前提、起動ごとのメモリ不足の印と最大メモリ、並列でのメモリの上限、名前を指定した停止が崩れるためである。費用は起動の回数で見積もれる。成功した性質は 4 回（本体と節の切り取り 3）、反例は 2 回（本体と再実行）、義務の検査は 1 ＋ 義務の数。
- **入口の時間の上限**: `formal-method-core` が異常終了してもコンテナが残り続けないよう、入口も、道具の上限より少し長い上限で道具を止める。

**無いときと、版の記録**

- **無いとき**: `未実行` にし、今の理由コードで返す。コンテナ実行環境が無ければ `executable_not_found`、実行環境が応答しないか image が無ければ `dependency_missing`、モデルの `lean-toolchain` の版が正本に無いときだけ `version_unreadable`。応答しないことと image が無いことは版の問題ではなく、直し方（実行環境の起動か image の用意）も違うので、Lean でも `version_unreadable` にしない。理由の文に、直し方を入れる。別の手法やローカルの道具には切り替えない。
- **check-evidence**: `goal-cli.mjs` は `formal-method-core` のサブコマンドを呼ぶ。返り値は、道具の答え（終了コードと出力）と、使えなかった・異常終了した理由を別の欄にする。後者は goal の `blocked`（`cause: failure`）にし、用意の不足なら直し方も、それ以外は原因だけを理由に出す。引用の拒否（`cause: input`）とは混ぜない。5 秒の期限は、コンテナの起動も含めた全体に掛け、`formal-method-core` が持つ。node が先に打ち切ると、コンテナを止める処理も、原因と直し方の案内も失われるためである。node の側には、期限に停止と image の問い合わせの時間を足したより長い、保険の時間切れだけを置く。照合は起動込みで 0.74〜0.84 秒、最大 106 MB だった（実測）。Docker では、テスト 1 件あたり起動込みで 0.25〜0.38 秒だった（CI の実測）。
- **`probe-tools`**: 版は image の label から読み、コンテナは起動しない。`executable` は実行環境の実行体にする。Lean は、`lean_dir` に `lean-toolchain` があればその版、無ければ、image がある版のうち最新を返す。fm-model はこの版をモデルに書くので、流せる版だけを返す。
- **記録**: `out/checks/<id>.json` に、image の指紋を必須の欄で足す。起動しなかった検査では `null` にする。1 つの検査で何度も起動したときは本体の起動を記録し、残ったコンテナの名前だけは、本体に無ければ続きの起動の最初の 1 つを残す。実行環境の失敗で道具の結果が無い理由も、どの道具でも `container.failure` に同じ決め方で残す。使った実行環境と image の digest も残す。証明の検査が持つ `proof.tool_version` は、今のまま使う。
- **記録が有効か**: 今の照合（`run_checks.rs` の `reusable_verdict`）は入力の指紋だけを見るので、道具を替えても前の結果が残る。これに、image の指紋が今の材料から計算した値と同じことを足す。起動した検査の記録で指紋が違うもの（`null` のものと、欄の無いものを含む）は、入力の指紋が違う記録と同じに、流す前に消す。起動しなかった検査の `null` の `未実行` は、今のまま残す。この照合を使う集約と、判定が `未実行` でない記録を `未実行` で上書きしない規則は、有効かだけを見る。有効な記録のうち、上の「流し直す失敗」の印が無いものだけを再利用する。指紋は埋め込んだ材料だけで計算できるので、集約はコンテナを要しない。

**実装の順**

道具を切り替える PR は、その道具について、ローカルの探索と差し替え口の削除、偽の道具を使うテストの移行、CI、`SKILL.md` と README の導入の記述までを全て含める。後に残すと、文書かテストが無い経路を指す。

| 順 | 範囲 | 終わりの条件 |
|---|---|---|
| 1 | 起動の仕組み、記録と再利用の変更、Isabelle の切り替え。形式モデル [fm-tool-dispatch](../../tests/formal/fm-tool-dispatch/README.md) に「始めたが、終わりの記録が無い」終わり方と、その記録を再利用しないことを足す | 成功・証明の失敗・時間切れ・メモリ超過が、ローカルの実行と同じ判定になる。image が無ければ `未実行` になる |
| 2 | Lean と check-evidence の切り替え | 既存の Lean のテストと、goal の引用の照合がコンテナで通る |
| 3 | z3 と TLC の切り替え | 既存のテストがコンテナで通り、`tools.rs` にローカルの探索が残らない |
| 4 | リポジトリ自身の形式モデル（`tests/formal/`）の検査を同じ image に寄せ、ローカルへの道具の導入を無くす | `make check` が、ローカルの検証器なしで通る |
| 5 | 仕様策定の F-020 のケースを実モデルで流す（[#427](https://github.com/yoshiysh/claude-plugins/issues/427)） | 道具の不足で止まらない |
| 6 | [Alloy](#alloy-の実行) と [clingo](#clingo-の実行) を足す | 実物の Alloy と clingo で、正しいモデルが `成功`、反例のあるモデルが `反例` になり、前提の矛盾・構文の誤りが `成功` にならない |

検証器のテストは、偽物と実物に分ける。普段の `make test` は偽の実行環境で流し、コンテナも検証器も要らない。実物は `make test-lean`・`make test-z3`・`make test-tlc`・`make test-alloy`・`make test-clingo`・`make test-verus`・`make test-lemmascript` と、`verification.yml` の集約の job が合格を待つ job で確かめる（Isabelle は `make test-isabelle`）。照合の正しさの証明（[Evidence.lean](../../plugins/loom/lean/Evidence.lean)）は image を作るときの `lake build` が検査するので、普段のテストだけでは、証明が壊れても気付けない。そのため、これらの job の合格を merge の条件にする。

道具を足すときに変えるのは、Dockerfile、版の正本、`$defs/AdapterId` と `tools.rs` の `ALL`、`SolverAdapter` の実装、`run_checks.rs` の入力の照合、手法から adapter への写像（`methods.rs` と `$defs/Formalism`）。「1 回の起動」は変えない。

**既知の制約**

- コンテナの起動の時間が、z3 の時間より長い。性質 10 個の検査で 30 秒ほど、起動だけに掛かる。`concurrency` を上げても、Apple の `container` では縮まない（実測）。`budget_seconds` は起動も含めて切るので、その分を見込む。
- 検査の途中で実行環境が失われると、続きの起動ごとに、止めるのに掛ける時間の上限まで待つ。
- Docker Desktop と `container` は VM の中で動く。Docker Desktop は、全てのコンテナで VM 1 つのメモリを分け合うので、並列に流すと、ローカルなら通った検査がメモリ不足で `未実行` か `実行失敗` になりうる。`成功` や `反例` に変わることはない。避けるには `concurrency` を下げる。
- 一時ディレクトリ（`TMPDIR`）と検査の state dir は、実行環境に共有されている必要がある。`TMPDIR` が共有されていないと、記録がホストから見えず、道具は毎回「始まらなかった」になる。state dir が共有されていないと、道具が検査の入力を読めない。Colima は、[公式の設定](https://github.com/abiosoft/colima/blob/main/embedded/defaults/colima.yaml)によると既定でホームの下を共有するので、`TMPDIR` をホームの下に向ける（実機では確かめていない）。
- 4.36.0 以外の版に固定した既存の Lean のモデルは、`未実行` になる。流すには、モデルの `lean-toolchain` を対応する版に書き換える。
- goal だけを使う PC にも、`formal-method-core`（Rust でのビルドが要る）とコンテナ実行環境が要る。無ければ、goal は引用を照合できずに `blocked` で止まる。
- Lean がメモリの上限を超えた検査は、次の `run-checks` で流し直される。入力が原因なら同じ結果になるので、モデルか計画の検査を分ける。
- GitHub の `main` には、必須の検査の設定が無い（2026-12-26 に確認）。設定するまでは、CI の job が落ちても、GitHub は merge を止めない。
- 指紋が同じでも、別の PC で作った image は、ビルド時に取る OS の package の版と、digest で固定していないベースの image の中身だけ違いうる。
- 最初の image の作成には時間と空き容量が要る。Isabelle では、公式アーカイブが約 1.4 GB あり、builder のキャッシュは build 1 回で約 5.5 GB 増えた（実測）。CI では、image の作成からテストまでの `make test-isabelle` が 4 分 16 秒で、disk は約 8 GB 増えた（CI の実測）。LemmaScript では、Lean のライブラリをソースから作るので、4 CPU の amd64 で 713 秒掛かり（Lean の取得は cache 済み）、disk は Lean の取得を含めて約 17 GB 増え、image は 4.61 GB になった（実測）。CI では、image の作成から 65 例のテストまでの `make test-lemmascript` が 20〜22 分で、disk は約 16 GB 増えた（開始時の空きは 85 GB。CI の実測）。GitHub の文書に載る runner の storage（14 GB）では足りないので、空きが減れば、この job は build の前に止まる。
- image は x86-64 と arm64 の Linux だけに作る。

## 事前診断（#409）

モデル化と検証器の実行の前に、性質の検証を妨げる構造を、箇所・原因の層・改善案つきで返す。後の段で初めて分かると、モデル化と実行の費用を払った後で、直す場所の分からない「未検証」だけが残る。診断は `out/inventory.json` の `verifiability` に置き、欄と列挙は `core.schema.json` の `$defs/Verifiability` が正本。

| 決めるもの | 決める側 |
|---|---|
| どの妨げがあるか、原因の層、改善案、分割や手法の選び方で扱えるか | `fm-extract` |
| 診断の妥当性、前の run から性質の意味が弱まっていないか | `fm-review` の `extraction` |
| 扱い `split` の分割が、元の性質の全体を覆って検査されたか | `fm-review` の `fidelity` |
| 診断の欠け・重複・出典の行、手法の表との食い違い、進める性質と止める性質、前の run から抜けた性質 | `verifiability.rs`（`check-inventory`・`check-verifiability`・`run-checks`・`aggregate`） |

**止める規則。**

- 扱いが `blocked` の妨げを 1 つでも持つ性質だけを止める。分割や手法の選び方で扱える性質は進める。
- `state_space_bound_missing` は、性質の事実を手法の表（`methods.rs`）に当て、表が手法を返すのに `blocked` にした診断と、返さないのに `method` とした診断を欠陥にする。大きさが `unknown` の安全性は範囲を限って検査できるので止まらず、箇所と改善案だけが残る。
- `run-checks` は、計画に止めた性質があれば、検証器を準備せず記録も消さずに拒む。`only_check_ids` で絞っても計画の全体を見る。inventory の無い、計画だけの単独実行では照らさない。
- どの性質の検査かは、計画の `inventory_property_ids` と、対象のモデルの性質の値の両方で見る。sanity と変異は対象のモデルの性質の値か、同じ対象の検査の値で見る。どこからも引けない検査がある計画は拒む。計画の値だけを見ると、書き漏れた検査が検証器まで進む。
- inventory があれば、`run-checks` は、診断に欠陥がある（`check-verifiability` の `defects` が空でない）とき、inventory に無い性質を検査する計画、診断の項目が無い性質を検査する計画も拒む。診断を飛ばしたまま検証器へ進むと、見落とした妨げが成功に見える。
- `aggregate` は、止めた性質を入力の値によらず成功にしない。検査の判定に成功でないものがあればそれを残し、検査が無く適した手法も無い性質は `未実行`、ほかは `未確認` にする。渡されなかった性質も `未確認` で足す。ただし、対応表の行が全て `範囲外` の性質は、止めておらず、前の run で形式化していなければ足さない。`範囲外` はモデル化の役が書く値なので、前の run で形式化した性質まで除くと、直す代わりに外した性質が完了に見える。形式化の可否は inventory を正本とし、inventory で形式化できる性質は、入力が形式化しないとしても `別手段で確認済み` にしない。
- `aggregate` は、inventory か manifest を照らせないか、診断に欠陥があれば、検査の判定の有無によらず `停止` にする。
- 進める性質も形式化しない性質も無い run でも、`extraction` の確認だけは流す。誤って止めた診断を確かめる段が他に無い。`extraction` が `成り立たない` なら、`check-det` は直す段 `inventory` を返す。

判定の値と未達の理由は足さないので、外部仕様は変わらない。

**前の run との照合。** 直した後の run は、新しい `state_dir` で始めて `intake` に `previous_state_dir` を渡す。`intake` は前の run の性質を manifest の `previous` に固定する。前の run が引き継いでいた性質も足し、形式化の可否はどちらかが可なら可とするので、性質が抜けたまま止まった run を挟んでも消えない。今の inventory に無いか、形式化しなくなった性質は `dropped` として返し、`aggregate` が `停止` にする。

**採らない案。**

| 案 | 採らない理由 |
|---|---|
| 新しい状態空間を足す | 診断は性質と同じ対象を同じ時に読んで決まる。分けると、性質と診断の片方だけが古くなる |
| `fm-diagnose` に入れる | 検証器の後の原因の分類で、修正案を禁じている。実行の前には動かない |
| `run-checks` で止めた性質の検査だけを `skipped` にする | 流し直しても同じ検査が残り続け、計画の誤りが見えない |
| 証明の素材が無いだけで止める | 素材はモデル化の段で作れる。抽出の時点で無いことを理由にすると、証明できる性質まで止まる |

**制約。**

- 妨げの見落としと、同じ id のまま意味を弱めたことは、コードでは分からない。
- 扱い `split` の分割が実際に行われたかは機械で照らさず、`fidelity` の確認に任せる。
- 前の run の性質を対象から正当に外すときは、`previous_state_dir` を渡さずに新しく始める。
- 要求と仕様の文書監査の観点と `formal-model` の警告（#260）、設計で決めた依存・分離の制約を継続するテスト（#261）は、fm-run の外の経路なのでここでは扱わない。

## 実コード直接検証（#572）

従来の `fm-run` は抽象モデル（`smt-lib`・`tla+`・`alloy`・`asp`・`lean4`・`isabelle-hol`）を検証し、実コードとの一致は `fm-review` の `fidelity` 確認に委ねる。実コードに直接仕様を埋め込んで証明する経路（`code_contract`）を追加し、抽象モデルと実コードの乖離を機械的に閉じる（親 Issue #572、P1 #573）。

### 方針と非対象

- **PDD Kit 本体をラップしない**: GitHub Next / Microsoft Research の PDD Kit（v0.0.11）の CLI・プラグインへ直接依存せず、ローカル環境への自動ツールダウンロードも行わない。検証器は既存 6 種と同じく `plugins/loom/containers/` と `tools.json`（Docker / Apple `container` + SHA256 固定アーカイブ）で隔離実行する。
- **初期対象言語と拡張口**: 初期対象は Rust（`verus`）と TypeScript（`lemmascript` → Lean 4）の 2 言語（`$defs/CodeLanguage`）とする。C / C#（Pulse）等は初期スコープ外とし、同一の `$defs/CodeTarget`・`$defs/ProofResult` 契約で後から追加できる境界に留める。

### 責務境界

`fm-run` の「対象ファイルを変更しない」原則を維持し、コードの変更と検証器の実行・判定を分離する。

| 役割 | 実コード直接検証で担うこと | 担わないこと |
|---|---|---|
| `implement` | 仕様注釈（`requires`/`ensures` や `//@` コメント）・証明コードの執筆、計画承認後の実装修正。依頼が CI への組み込みを求めるときは、設計が受け持ちに入れた CI の設定 | 検証結果の自己判定、承認前の本体変更 |
| `verify` | 実装後の固定検査・テスト実行 | 仕様注釈・実装の修正、証明の結果の集約 |
| `loom` | 証明・テストの結果を最終報告の 4 区分へまとめること、計画の承認の待ち | 判定の書き換え、CI の設定の変更 |
| `fm-run` / `formal-method-core` | 性質の手法選定（`select-method`: `code_contract` + 言語 → `verus` / `lemmascript`）、コンテナ隔離での検証器実行、抜け道（未宣言の `admit`/`assume`/`sorry`/`external_body`/公理追加）の機械的拒否、契約検証と 4 区分・保証水準の集約 | 対象ソースコードの変更、ローカル検証器の起動 |
| `fm-review` / `audit` | 計画承認前（`pre_plan`）と証明後（`post_proof`）の 2 段階独立レビュー、異系統 2 モデル確認、呼び出し元（`callsite`）の仕様抜け・開発者意図との乖離検出 | 作成側と同一モデルでの自己確認、対象の変更 |

### 契約と不変条件（`core.schema.json`）

- **手法・アダプタ**: `$defs/Formalism`・`$defs/AdapterId`・`$defs/ImageTool` に `verus`・`lemmascript`、`$defs/PropertyKind` に `code_contract`、`$defs/MethodReasonCode` に `code-verus`・`code-lemmascript`・`unsupported-code-language` を定義する。非対応言語は入力エラーにせず `formalism: null` / `adapter: null`（`unsupported-code-language`）として未実行にする。
- **抜け道の機械的拒否**: `$defs/CodeTarget.allowed_assumptions` に明示宣言した外部前提を除き、証明していない前提の混入は `$defs/ProofResult`（`proof_omitted`・`oracle_used`・`axiom_added`）で拒否し、`成功` にしない。`admit`・`sorry` は、宣言しても拒否する。Verus で前提とみなす書き方の正本は、`checks_verus.rs` の `detect_loophole`。LemmaScript は前提の宣言を受けず、証明が依存する公理で決める（下の「LemmaScript の判定」）。次の 4 つは Verus の決まり。
  - 宣言が 1 つも無ければ Verus の `--no-cheating` も付け、Verus 自身にも拒ませる。宣言があるときは付けられず、`#[verus::trusted]` の付いた前提は `--no-cheating` でも通るので、字句の検出だけで足りるようにする。
  - 危険な属性を挙げると挙げ漏れが `成功` になるので、Verus の属性は、答えを変えないと実物で確かめた名前（`HARMLESS`）だけを許し、ほかは宣言しても拒否する。`external` で始まる属性は、付いた関数の名前を宣言すれば許す。版を変えたら `make test-verus` で確かめ直す。
  - 字句の検出は本文を展開しない。マクロは属性の `#` や関数の名前を呼び出し側から受け取れ、前提が何に付くかを字句から決められないので、マクロを定義する本文では Verus の属性と `axiom`・`assume_specification`・`external` 系をどれも許さない。展開後の名前が全て本文の字句にあることを頼りにするので、名前をつなげて作る `${concat(…)}` と、括弧の中（マクロの定義や引数、`mod` の中）の `verus!` も拒否する。1 行目が `#!` で始まり `#![` でない本文も、rustc が読み飛ばす範囲とコメントの範囲がずれるので拒否する。
  - **限界**: 宣言と照らすのは関数の path でなく最後の名前なので、`a::fee` のつもりの宣言は `b::fee` の前提も許す。vstd など外の crate が置く前提は見ない（検証しない関数を作る vstd の `exec_spec_unverified!` だけは拒否する）。
- **Verus の判定**: `成功` は、終了コード 0・`success`・`errors` が 0 で、`entry_symbol` の関数の項目が JSON の `function-breakdown` に `exec` か `proof` としてあり、その全てが成功しているときだけ付ける。ファイル全体の件数だけでは、対象が `verus!` の外にあるときや綴り違いのときに、別の関数の成功を対象の証明と取り違えるためである。再帰する `spec fn` も停止の検査だけで項目に載るが、契約の証明ではないので数えない。
  - `entry_symbol` は、検査するファイルを crate の根とした関数の path（例: ファイルの直下なら `calc_fee`、中の `mod shipping` にあれば `shipping::calc_fee`）。
  - 検証条件を証明できない（`errors` が 1 以上）ときは `実行失敗` の `proof_failed` で、`反例` にしない。Verus が返すのは件数と箇所だけで、反する入力を返さない。正しい性質でも、証明の手掛かりが足りなければ同じ結果になる（再帰関数の展開が要る `f(9) == 9` で `errors` が 1 になった。0.2026.12.27 の実測）。
  - 構文・型の誤りと、Verus が扱えない機能は `unsupported_syntax`。
  - **限界**: 検査するのは `query_ref` の 1 ファイルだけで、ほかのファイルを要る対象と `spec_files` は受けない。停止を示せない関数は扱えない（それを許す属性 `exec_allows_no_decreases_clause` は、止まらない関数に何でも証明させるので拒否する）。仕様（`requires`・`ensures`）が弱いことは検査では分からず、`fidelity` 観点が見る。
- **LemmaScript の判定**: 入力は、`//@` の契約を書いた `.ts`（か `.mts`）と、人が書いた証明ファイル（`spec_files`。`.ts` を落とした名前に `.proof.lean` を付けたもの）。証明ファイルは Lean が読む間に任意の処理を実行でき、olean も標準出力も偽造できるので、証明を作る起動と検査する起動を、コンテナと作業ディレクトリごと分ける。
  - 1 回目（`verify.sh --elaborate`）: 証明ファイルを olean にする。返答は失敗の理由にだけ使う。失敗するか、コンテナを止められずに残れば、2 回目は流さない。
  - 2 回目（`verify.sh --check`）: 承認した本文の `.ts` を置き直し、契約の Lean を作り直す。1 回目から受け取るのは証明の olean 1 つだけで、`run-checks` が通常ファイルで 64 MiB 以内のときだけ写す（そうでなければ `no_evidence`）。証明ファイルの本文は渡さず、利用者の Lean のコードを実行しない。検査器（[Check.lean](../../plugins/loom/containers/lemmascript/Check.lean)）が証明の定数を kernel に渡し直し、その後の環境だけから、命題が契約と一致するかと、依存する公理を読む。
  - `成功` の条件: 2 回目の返答が `checked` で終了コードが 0、定理の名前が `<entry_symbol>.spec`、公理が標準の 3 つ（`propext`・`Classical.choice`・`Quot.sound`）に収まること。`sorry` は `proof_omitted`、ほかの公理は `axiom_added`。出力は全体を 1 つの JSON として読み、欄が欠けるか、知らない欄があるか、終了コードが返答と合わなければ `no_evidence` にする。
  - 証明の失敗は `proof_failed` で、Verus と同じ理由で `反例` にしない。
  - 時間の上限は 2 つの起動の合計に掛ける。実行環境の失敗・メモリ不足・残ったコンテナは、どちらの起動で起きても検査の記録に残す。
  - 変換器は、読まない文や指示を黙って捨てたり、別の意味の Lean に写したりする。そこで、変換する前に構文木を調べ、受けると決めた TypeScript と `//@` のほかは `unsupported_syntax` にする。受ける範囲の正本は [subset.mjs](../../plugins/loom/containers/lemmascript/subset.mjs)。
  - `allowed_assumptions` は空でなければ `check-model` が欠陥にする。`.spec.lean` は、契約の Lean より先に読まれて意味を変えられるので受けない。補題は証明ファイルに書く。
  - **限界**:
    - 検査するのは `query_ref` の 1 ファイルだけで、受ける範囲の外にある多くの実コードは `unsupported_syntax` になる。
    - 受ける範囲の書き方でも、変換器が生成した Lean が通らず `unsupported_syntax` になるものがある。Lean・Mathlib と重なる関数の名前、変数に入れたオブジェクトの直値、変数の宣言の直後に `-` で始まる `return` は、[verify.sh](../../plugins/loom/containers/lemmascript/verify.sh) が検査の `detail` に書き換え方を出す。停止を示すのに `requires` が要る再帰と相互再帰には案内が無く、`detail` に続く Lean の説明から読み取る。
    - LemmaScript が TypeScript の意味を正しく Lean に写すことは信頼する。`number` は任意の大きさの整数として扱うので、小数の入力と 2^53 を超える計算は証明の外にある。
    - 配列の範囲外の読みは、TypeScript では `undefined` だが、Lean では、負の添字なら要素 0、長さ以上の添字なら既定値（数なら 0）になる。検査はこれを拒まないので、誤った契約も `成功` になりうる（`b[-1]` を返す本文に `\result === b[0]` を付けると、実物で証明できた）。本文と契約が読む全ての添字が範囲内かは、`fidelity` 観点が見る（見方は [fm-review](../../plugins/loom/skills/fm-review/SKILL.md)）。
    - 停止は契約の一部として検査する（止まらない `while` は `proof_failed`、止まらない再帰は `unsupported_syntax`）。示すのは、`requires` を満たす入力での、整数として扱った Lean の意味での停止である。
    - 契約が弱いことは検査では分からず、`fidelity` 観点が見る。引数の `//@ type n nat` は `n ≥ 0` の前提なので、契約の一部として読む。
    - 2 回目は証明の olean を Lean の形式のまま読むので、読み込みの不具合を突く壊れたファイルまでは防がない。
    - arm64 の image は build していない。
- **2 段階・異系統 2 モデルレビューと承認ゲート**: `$defs/ContractPlan.payload` に `review_policy`（`$defs/ReviewPolicy`）を、`$defs/ContractReviews.payload` に `review_stage`（`pre_plan` / `post_proof`）と `model_family` を持たせる。標準観点 `$defs/ReviewAspect` に `callsite` を加える。2 段階・複数系統のレビュー記録の保存ファイル名は、従来の単一レビュー（`out/reviews/<aspect>.json`）との両立・上書き回避のため `out/reviews/<stage>--<aspect>--<model_family>.json` とする（P4 #576 で確定）。
  - 作成側の系統は `review_policy.author_model_family` に置く。計画に残るので、再開した session でも復元できる。系統の値（`$defs/ModelFamily`）は閉じた列挙にし、表記の揺れで同じ系統が別に数えられるのを防ぐ。
  - 系統の数は段階と観点の組ごとに数える（必須の組は `$defs/ReviewPolicy`）。足し合わせると、2 系統が確かめた観点が 1 つも無くても充足に見える。
  - 段 8 の `check-det` は `review_policy_check` を返す。`satisfied` と `missing` はレビューの充足だけ、`assurance_level` は検査の成否との合成を表す（条件は schema の説明）。証明の無い・失敗した run を、レビューの充足だけで証明済みに見せないため。
  - run の保証水準は `aggregate` が決める（条件は `$defs/AggregateOutput` の説明）。`check-det` は渡された検査しか見ないので、止めた性質・記録の無い検査・範囲を限った検査が混じっても気づけない。
  - `status` は、軽量パスでない `review_policy` があれば、記録の足りない組を `problems` に挙げて `reviews` を `missing` にする。`pre_plan` の記録だけで `fresh` になると、再開したとき `post_proof` が飛ばされるため。レビューが成り立つかは見ない。
  - 指紋の合わないレビューは数えない。今の記録で足りていれば、系統を替えて残った古い記録では `stale` にせず、`problems` に示すだけにする。差し戻すと `post_proof` の記録も古くなり、段 5 の後まで作り直せないので、`fm-run` は `pre_plan` の不足だけを見て進む。古い記録は消さない（SP-FORMALMETHOD-014 が従う PR-BPDESIGNEDSKILL-034）。
  - 利用者の承認は計画に書かず、`approve-plan` が `out/approval.json`（`$defs/PlanApproval`）に計画の指紋と結んで書く。計画に書くと、承認で計画の指紋が変わり、計画を見たレビューが全て古くなる。`run-checks` は、承認が要るのに今の計画の承認が無ければ、検査の記録に触れる前に拒む。要る条件と手順の正本は [code-contract.md](../../plugins/loom/references/code-contract.md#計画の承認)。
  - 依頼の条件（`$defs/CodeVerification`）は `run-checks` と `approve-plan` が計画とモデルに照らし、依頼が述べない方針には標準の値を求める。計画の役が自分で軽量パスを選ぶか方針を弱めると、独立レビューと承認を利用者の知らないうちに省けるため。
  - `callsite` の不成立とレビューの不足は、`fm-run` が `aggregate` の `confirmations_unresolved` に渡して `完了` を止める。
  - **限界**: `model_family` と `author_model_family` は申告で、実際に動いたモデルとは照らさない。
- **`CodeTarget` の配置**: `$defs/CodeTarget` は `isabelle` と同じくモデルの性質の任意欄 `code_target` に置く（P2 #574 で確定）。
- **4 区分レポートと軽量パスの区別**: `$defs/ContractResult.payload` に `report_quadrants`（`proved` / `tested` / `assumptions` / `out_of_scope`）と `assurance_level`（`$defs/ProofAssuranceLevel`）を持たせ、`render`（`report.md`）と `loom` の最終報告（`out/loom/status.json` の `report`）の双方で出力する。`report_quadrants` は `aggregate` が状態空間から導き、`render` は、検証済みでない性質を `proved` に載せた結果を拒む。loom の報告は、検証した後に対象が変わった run を使わない（[報告の形](../../plugins/loom/skills/loom/references/design.md#報告の形334)）。軽量パス（`lightweight_unreviewed: true`）は `unreviewed_tool_proof` として記録し、`independently_reviewed_proof` と混同しない。

### 段階別の実現範囲（P1〜P6）

本節の目標設計は親 Issue #572 の段階に沿って実装する。今は `verus`・`lemmascript` のコンテナ定義とアダプタがあり、image が無ければ `probe-tools` / `run-checks` で理由付きの `未実行` になる。

| 段階 | 実現する範囲 |
|---|---|
| P1（#573、実装済み） | `core.schema.json` の契約・列挙定義、`methods.rs` の選定、`tools::ALL` による `未実行` 記録、`prepare-image` の未実装拒否、設計・仕様文書 |
| P2（#574、実装済み） | Verus コンテナと `adapter_verus.rs` / `checks_verus.rs`、抜け道検出、`$defs/CodeTarget` の配置確定（モデルの性質 `code_target` 欄） |
| P3（#575、実装済み） | LemmaScript・Lean・Lean のライブラリのコンテナと、`adapter_lemmascript.rs` / `lemmascript_run.rs` / `checks_lemmascript.rs`（証明ファイルを受ける入力契約、証明を作る起動と検査する起動の分離、命題と公理の照合）。残る限界は上の「LemmaScript の判定」 |
| P4（#576、実装済み） | `fm-review`・`audit` への `callsite` 観点・2 段階・異系統 2 モデルレビュー統合、保存名規約（`out/reviews/<stage>--<aspect>--<model_family>.json`）確定、`check-det` の `review_policy_check` と `status` による不足の検出、段 4 と段 5 の間の `pre_plan` レビューの手順 |
| P5（#577、実装済み） | 依頼の `code_verification` と `run-checks`・`approve-plan` による照合、計画の指紋に結んだ承認、`aggregate` の 4 区分の導出と `render` の出力、`implement` の `--annotate-only`、`loom` router・`implement`・`fm-plan`・`fm-run` への承認と軽量パスの統合、loom の報告（`out/loom/status.json` の `report`）の 4 区分・保証水準・CI の候補 |
| P6（#578、実装済み） | Rust（Verus）/ TypeScript（LemmaScript）固定サンプル（送料計算の境界誤り・呼び出し元クーポン値引き抜け・CI 回帰ブロック・4 区分報告）の通し検証テスト（`p6_code_verification_e2e.rs`・`tests/loom-p6-code-verification.test.mjs`）と、`plugins/loom/README.md`・設計文書の最終同期 |

## 移行順序と並存戦略

親 Issue [#291](https://github.com/yoshiysh/claude-plugins/issues/291) の Sub Issue（FM-1〜FM-8）の順に進める。FM-2〜FM-7 の間は現行の `formal-method`（Node CLI）を壊さず並存させ、FM-8 で router を切り替えて旧 Node 実装・`run-daemon` を撤去する。

| Sub Issue | 対象（導入する INV 検査を含む） | 依存 |
|---|---|---|
| FM-1（#292） | 本方式設計、`core.schema.json` 契約定義追加、`tests/schema.rs` 検査（**INV-V3 スキーマ再帰検査**） | なし |
| FM-2（#293） | 受付・対象固定・契約 I/O・台帳・判断ログの Rust 化（**INV-V2 単一書き込み先検査・INV-V4 契約スキーマ強制検査**、AC-13 標準出力返却経路） | FM-1 |
| FM-3（#294） | 照合・解析・判定集約・報告生成の Rust 移行（旧 #258 を統合） | FM-2 |
| FM-4（#295） | Z3 ソルバ実行・スケジューラの Rust 移行（`run-checks` + `SolverAdapter`） | FM-2 |
| FM-5（#296） | 上流スキル切り出し（`fm-extract`・`fm-model`・`fm-decompose`）と **INV-V1（他スキル参照禁止）・INV-V3（文字列比較）・INV-V5（呼び出し DAG）の静的検査** | FM-3 |
| FM-6（#297） | 計画スキル切り出し（`fm-plan`）と計画単体検証・再実行の確立 | FM-3, FM-4 |
| FM-7（#298） | 下流スキル切り出し（`fm-review`・`fm-diagnose`）と **INV-V5（資料分離）テスト** | FM-3 |
| FM-8（#299） | `formal-method` router 刷新・旧 `run-daemon`/Node 撤去・plugin 更新・**全スキル対象の INV-V1〜INV-V5 最終検査** | FM-5, FM-6, FM-7 |

## 未確認の前提とやらないこと

### 未確認の前提

| 前提 | 確かめ方 | 違ったときの扱い |
|---|---|---|
| `run-checks` の同期実行がホストの 1 コマンド時間上限内に収まる、または `run-checks` を分割呼び出しできる | FM-4 で大規模 `plan.json` の並列実行と `--budget-seconds` による途中確定・再開を計測する | `run-checks` に未実行チェックだけを進めるバッチ実行オプション（`--max-checks` / `--budget-seconds`）を持たせ、router から複数回呼ぶ |
| `formal-method-core` 単一バイナリへの集約後も `cargo build --release` の時間が開発・CI で実用範囲に収まる | FM-3 / FM-4 で `make test-rust` のビルド時間を計測する | クレート内の依存を最小限（`serde`, `serde_json`, `sha2` 等）に保ち、不要な重いクレートを入れない |
| 内部スキルに `disable-model-invocation: true` を付けたとき、Claude Code / Codex の双方で router からの明示呼び出しが機能する | Claude Code は偽と確かめた（2026-12-09）：[skills](https://code.claude.com/docs/en/skills) の文書によれば、利用者の発言にその `/name` が別の語として無いとき、モデルの呼び出しは止められる。Codex は FM-5〜FM-8 の統合確認で実測する | 制約がある runtime では router が各スキルの `SKILL.md` を明示参照して subagent / Workflow を起動する経路を定義する |

### やらないこと

- 外部仕様 [docs/specifications/formal-method.md](../specifications/formal-method.md) の SP-FORMALMETHOD-001〜015・017・AC-01〜24 を緩めない。
- `loom` plugin のスキルやスクリプトへ直接依存しない（plugin 間のコード共有禁止規約を守る）。
- 事前診断（#262 Verifiability Triage）や新ソルバ（TLA+ / Lean 4）の実装自体は本計画（FM-1〜FM-8）に含めない。本計画はそれらを後から差し込める境界と契約だけを整える。事前診断は、その後に「[事前診断（#409）](#事前診断409)」として足した。
