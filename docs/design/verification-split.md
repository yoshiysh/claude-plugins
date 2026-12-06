# verification: formal-method を状態空間ごとのスキル群に分割し、決定的処理を Rust へ一本化する

`plugins/verification/skills/formal-method` が単一スキル内に抱える複数の責務（7 段・9 役の検証パイプライン、約 7,500 行の Node 実装、常駐 `run-daemon`・ファイル IPC・`salvage`）を解き、`verification` plugin 内で **状態空間ごとの多スキル化** と **決定的な処理の Rust（`formal-method-core`）への一本化** を行う方式設計である。

依頼元から見た振る舞いの正本は [仕様書: 形式手法による検証](../specifications/formal-method.md)（SP-FORMALMETHOD-001〜015、AC-01〜23）であり、本書は外部仕様を変更せず不変条件として維持する。契約ファイルと列挙の型の正本は [core.schema.json](../../plugins/verification/skills/formal-method/references/core.schema.json) の `$defs` とする。移行完了（FM-8）までの間、現行実装の設計正本は [architecture.md](../../plugins/verification/skills/formal-method/references/architecture.md) に残し、本書は新アーキテクチャの正本とする。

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
- [移行順序と並存戦略](#移行順序と並存戦略)
- [未確認の前提とやらないこと](#未確認の前提とやらないこと)

## 結論

| 決めること | 判断 |
|---|---|
| 配置と名前 | `plugins/verification/skills/` に router `formal-method` と内部スキル 6 つ（`fm-extract`・`fm-model`・`fm-decompose`・`fm-plan`・`fm-review`・`fm-diagnose`）を兄弟として置く。内部スキルは `disable-model-invocation: true` |
| 境界の基準 | 内容を読む判断（agent の役）が要る状態空間はスキル、入力から決定的に決まる処理とソルバ実行（`run-checks`）は Rust（`formal-method-core`）に置く |
| つなぎ方 | スキル間は `stateDir` 内の契約ファイル（`out/*.json`）と `formal-method-core` CLI だけでつなぐ。契約ファイルは全て `core.schema.json` の `$defs` で機械検証する |
| 結合の禁止 | 他スキルのファイル直接参照・呼ぶ側の名前に依存する分岐を禁じ、不変条件 INV-V1〜INV-V5 を静的検査とテストで照らす（[loom](loom.md#結合の禁止と不変条件) と同型） |
| 計画とソルバ | `out/plan.json` を独立した状態空間として固定し、Rust `check-plan` で単体検証する。ソルバ実行は `formal-method-core run-checks` に一本化し、`SolverAdapter` トレイトで将来ソルバを追加可能にする |
| D4 と実行基盤 | 確定済み状態空間の指紋が一致する限り再開・再利用・ソルバ再実行を許容し、常駐 `run-daemon`・ファイル IPC・`salvage` を廃止する |
| 移行 | FM-2〜FM-7 は現行の Node 実装と並存させ、FM-8 で router を切り替えて旧実装を撤去する |

## 現行の課題

現行の `plugins/verification/skills/formal-method` には、次の 3 種類の結合と肥大がある。

1. **ドメイン責務の同居**: 性質抽出・形式モデル化・依存グラフ分割・検証計画・Z3 実行・観点別独立確認（形式/非形式）・原因分類・性能比較の 7 段・9 役が単一スキル配下に同居している。手法やソルバを追加するたびに `formal-method` 本体の改修が必要になる。
2. **実行基盤とドメインの癒着**: 7 段を 1 回の長時間 run で回し切る（旧 D4）ために、常駐 `run-daemon`・ファイル IPC（`inbox/`・`requests/`・`responses/`）・プロセス生死判定・`salvage` を抱え、Node 実装が約 7,500 行（`run.mjs` 単体で 1,640 行）に達している。
3. **Node と Rust の二重管理**: #264 で `formal-method-core`（Rust、8 サブコマンド）を導入してバイナリが必須前提になった一方、照合（`checks/*.mjs`）・スキーマ検査（`schemas.mjs`）・Z3 実行（`scheduler.mjs`, `adapters/z3.mjs`）・判定集約（`verdict.mjs`, `result.mjs`）が Node 側に残っている。

## 状態空間の境界と契約ファイル

1 つの検証作業の状態は `stateDir`（既定: `.formal-method/runs/<run_id>/`）に置く。各状態空間は 1 種類の契約ファイルに対応し、全契約ファイルは共通ヘッダ `ContractMeta`（`schema_version`, `contract_kind`, `run_id`, `input_digests`, `created_at`）と固有の `payload` を持つ。正本は [core.schema.json](../../plugins/verification/skills/formal-method/references/core.schema.json) の `$defs` である。

```mermaid
flowchart TD
    Router["formal-method (Router)"]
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
| 1 | `inventory` | `out/inventory.json` | `ContractInventory` | `fm-extract` | `request`, `manifest` | 対象種別ごとの抽出規則 |
| 2a | `model` | `out/models/<model_id>.json` | `ContractModel` | `fm-model` | `inventory`, `manifest` | 手法別モデル化（SMT-LIB / TLA+ / Alloy 等） |
| 2b | `mapping` | `out/mapping.json` | `ContractMapping` | `fm-model` | `inventory`, `model` | 要求・性質・モデルの対応表 |
| 3 | `partitions` | `out/partitions.json` | `ContractPartitions` | `fm-decompose` | `model`, `mapping`, `request` | 分割戦略・合成規則 |
| 4 | `plan` | `out/plan.json` | `ContractPlan` | `fm-plan` | `model`, `mapping`, `partitions` | 道具候補・変異戦略・計画単体検証 |
| 5 | `checks` | `out/checks/<check_id>.json` | `ContractChecks` | Rust `run-checks` | `plan`, `model` | `SolverAdapter`（Z3 / cvc5 / TLC / Lean 等） |
| 6 | `reviews` | `out/reviews/<aspect>.json` | `ContractReviews` | `fm-review` | `request`, `manifest`, `inventory`, `model`, `mapping`, `partitions`, `plan`, `checks` | 確認観点の追加・差し替え |
| 7 | `causes` | `out/causes.json` | `ContractCauses` | `fm-diagnose` | `request`, `manifest`, `inventory`, `model`, `checks`, `reviews` | 診断規則の拡張 |
| 8 | `result` | `out/result.json`（表示: `report.md`） | `ContractResult` | Rust `aggregate` / `render` | `0〜7` の全契約 | 外部契約 SP-003 固定 |

### 補助ファイル（`stateDir` 直下）

- `ledger.json`: `formal-method-core` のみが更新する契約台帳（各契約ファイルの path・指紋・作成時刻・作業記録の参照）。
- `decisions.tsv`: append-only の判断ログ（型は `core.schema.json` の `$defs/DecisionLogEntry`：`ts`, `space`, `decision`, `why`, `evidence`, `result`）。router の段選択・再開判断・停止判断を 1 行ずつ記録する。
- `state.lock`: 短時間の書き込み排他用ロック（`formal-method-core` が atomic write の区間だけ取得・解放する）。

### 指紋による鮮度判定

各契約ファイルは、参照した前段の契約ファイルの SHA-256 指紋を `meta.input_digests[]` に記録する。ある状態空間を再開・再実行するかは、Rust CLI が「その状態空間の契約ファイルが存在し、スキーマに合致し、かつ `input_digests` が現在の前段契約ファイルの指紋と全て一致するか」で決定的に判定する。

## スキルと Rust コアの責務境界

判断（agent の役）を伴う責務だけをスキルにし、入力から決定的に決まる処理とソルバ実行はすべて Rust に置く。

### スキル一覧（`plugins/verification/skills/`）

| スキル | 公開名 | `disable-model-invocation` | 責務（1 文） | 使う Rust サブコマンド |
|---|---|---|---|---|
| `formal-method` | `verification:formal-method` | `false`（通常入口） | 依頼を受け、状態空間 0〜8 を順に実行（再開判定含む）して結果と報告を返す薄い router | `intake`, `status`, `run-checks`, `aggregate`, `render`, `ledger` |
| `fm-extract` | `verification:fm-extract` | `true` | 対象から性質・要素・外部参照を洗い出し、`out/inventory.json` を確定する | `extract-skeleton`, `check-inventory`, `validate-contract` |
| `fm-model` | `verification:fm-model` | `true` | 性質を形式モデルと対応表へ写し、`out/models/*.json` と `out/mapping.json` を確定する | `partition-models`, `mapping-rows`, `check-model`, `validate-contract` |
| `fm-decompose` | `verification:fm-decompose` | `true` | 依存グラフの分割候補の採否・境界契約・合成条件を決め、`out/partitions.json` を確定する | `derive-graph`, `partition-assemble`, `check-compose`, `validate-contract` |
| `fm-plan` | `verification:fm-plan` | `true` | 検査項目・道具選定・変異設計を決め、`out/plan.json` を単体検証可能な契約として確定する | `plan-skeleton`, `check-plan`, `validate-contract` |
| `fm-review` | `verification:fm-review` | `true` | 作成側と分離した別モデルで、抽出・忠実さ・合成・非形式の観点確認を行い `out/reviews/*.json` を確定する | `omission-candidates`, `review-tally`, `validate-contract` |
| `fm-diagnose` | `verification:fm-diagnose` | `true` | 反例・未対応組合せ・問いの原因を根拠付きで分類し、`out/causes.json` を確定する | `validate-contract` |

- ソルバ実行（状態空間 5）は判断を伴わないためスキルを作らず、Rust CLI の `run-checks` のみとする。
- 各内部スキルは共通義務（作成側の記録を読まない、対象を変更しない、範囲外を読まない）を共通規約ファイルの参照だけで継承し、本文を複製しない（`pstack` の参照単一責任の原則）。

### Rust コア（`plugins/verification/crates/formal-method-core`）

既存 8 サブコマンド（`partition-models`, `plan-skeleton`, `partition-assemble`, `mapping-rows`, `extract-skeleton`, `omission-candidates`, `review-tally`, `complete-return`）を維持しつつ、FM-2〜FM-4 で次のサブコマンド群を追加する。

| 追加段 | サブコマンド | 責務（旧 Node 実装からの移行元） |
|---|---|---|
| FM-2 | `intake`, `validate-contract`, `status`, `ledger`, `decision-log` | `intake.mjs`, `request.mjs`, `target-refs.mjs`, `secrets.mjs`, `storage.mjs`, `worklog.mjs` |
| FM-3 | `check-inventory`, `check-model`, `derive-graph`, `check-compose`, `check-plan`, `check-det`, `aggregate`, `render` | `sexpr.mjs`, `checks/*.mjs`, `verdict.mjs`, `result.mjs`, `stop-report.mjs`, `performance.mjs`, `render.mjs`, `schemas.mjs`, `assemble.mjs` |
| FM-4 | `run-checks` | `scheduler.mjs`, `process.mjs`, `clock.mjs`, `adapters/z3.mjs`（`SolverAdapter` トレイト境界を導入） |

## 結合の禁止と不変条件

スキル間は `out/*.json` の契約ファイルと `formal-method-core` CLI だけで接続する。次の不変条件を静的検査とテストで保証する。

| ID | 不変条件 | 機械検査の照らし方 |
|---|---|---|
| INV-V1 | **他スキル参照の禁止**: 内部スキル（`fm-*`）は他スキルのディレクトリ・台帳を直接参照せず、契約ファイルと `formal-method-core` のみを使う | スキル内の相対パス参照・スクリプトの import を静的走査し、他スキル配下への参照を違反とする |
| INV-V2 | **状態空間の単一所有者**: 各契約ファイル `out/<contract>` を書いてよいのは表の所有者 1 つだけとする | `formal-method-core` の契約書き込み API が所有者（`producer`）と `contract_kind` の対応を照合し、不一致を拒む |
| INV-V3 | **呼ぶ側を知らない**: 内部スキルの入力および契約スキーマ（`ContractMeta`・各 `Contract*`）に、呼ぶ側を示す欄（`caller`, `invoked_by`, `checked_by` 等）を置かない | `tests/schema.rs` で `core.schema.json` の全契約定義を検査し、禁止欄が存在しないことを保証する。内部スキル内の文字列比較も静的検査する |
| INV-V4 | **契約スキーマの強制**: 全ての契約ファイルは `core.schema.json` の `$defs` に合致しなければ書き込み・読み込みともに拒む | `formal-method-core` の単体テストで、欠損・余剰欄・型不一致の契約 JSON が全て拒否されることを確かめる |
| INV-V5 | **依存の向きと資料分離**: スキル呼び出しは `formal-method` → `{fm-extract, fm-model, fm-decompose, fm-plan, fm-review, fm-diagnose}` の一方向 DAG とし、循環と横の直接呼び出しを禁じる。`fm-review` と `fm-diagnose` は作成側の作業記録・会話を受け取らない | 各 `SKILL.md` の呼び出し宣言からグラフを導出して非循環を照合する。`fm-review` / `fm-diagnose` へ渡す資料一覧に作成側の作業記録が含まれないことをテストで照合する |

## D4 の改定と run-daemon の廃止

### D4 の改定

旧設計（`references/architecture.md`）の D4「再開・再利用・道具の再実行は持たない」を、次のとおり改定する。

- **新 D4**:
  1. **確定済み状態空間からの再開・再利用を許容する**: 前段の契約ファイルの指紋（`input_digests`）が一致する状態空間は確定済みとして再利用し、未完了または指紋が変化した状態空間から再開してよい。
  2. **計画単体の検証とソルバ再実行を許容する**: 確定済みの `out/plan.json` を入力として、`check-plan` による計画単体検証および `run-checks` によるソルバ再実行（別 adapter への差し替えを含む）を行ってよい。
  3. **同一実行内の自動リトライは引き続き持たない**: ソルバ実行の失敗・`unknown`・時間切れを同じ `run-checks` 呼び出しの中で黙ってやり直さない（SP-FORMALMETHOD-011 の判定を隠さないため）。

### `run-daemon`・ファイル IPC・`salvage` の廃止

旧設計で `run-daemon` が必要だった理由は、「1 回の run で 7 段すべてを連続実行し、ホストのコマンド時間上限を超える処理を background で保持し続ける」ためだった。

状態空間ごとの契約ファイル化と新 D4 により、各段は 1 つの状態空間の契約ファイルを atomic write で確定して終了する。そのため：
- 常駐 `run-daemon`、ファイル IPC（`inbox/`・`requests/`・`responses/`）、プロセス生死監視、`salvage` を廃止する。
- 長時間になり得る Z3 等の並列実行は、`formal-method-core run-checks` が Rust プロセス内で直接並列実行・タイムアウト制御（`std::time::Instant`）・プロセスグループ停止を行い、完了した検査ごとに `out/checks/<check_id>.json` を確定する。途中で時間上限に達した場合も、確定済みの `out/checks/*.json` と未実行の差分がそのまま状態空間に残るため、`salvage` なしで結果集約（`aggregate`）できる。

## 移行順序と並存戦略

親 Issue [#291](https://github.com/yoshiysh/claude-plugins/issues/291) の Sub Issue（FM-1〜FM-8）の順に進める。FM-2〜FM-7 の間は現行の `formal-method`（Node CLI）を壊さず並存させ、FM-8 で router を切り替えて旧 Node 実装・`run-daemon` を撤去する。

| Sub Issue | 対象 | 依存 |
|---|---|---|
| FM-1（#292） | 本方式設計、`core.schema.json` 契約定義追加、`tests/schema.rs` 検査 | なし |
| FM-2（#293） | 受付・対象固定・契約 I/O・台帳・判断ログの Rust 化 | FM-1 |
| FM-3（#294） | 照合・解析・判定集約・報告生成の Rust 移行（旧 #258 を統合） | FM-2 |
| FM-4（#295） | Z3 ソルバ実行・スケジューラの Rust 移行（`run-checks` + `SolverAdapter`） | FM-2 |
| FM-5（#296） | 上流スキル切り出し（`fm-extract`・`fm-model`・`fm-decompose`） | FM-3 |
| FM-6（#297） | 計画スキル切り出し（`fm-plan`）と計画単体検証・再実行の確立 | FM-3, FM-4 |
| FM-7（#298） | 下流スキル切り出し（`fm-review`・`fm-diagnose`） | FM-3 |
| FM-8（#299） | `formal-method` router 刷新・旧 `run-daemon`/Node 撤去・plugin 更新 | FM-5, FM-6, FM-7 |

## 未確認の前提とやらないこと

### 未確認の前提

| 前提 | 確かめ方 | 違ったときの扱い |
|---|---|---|
| `run-checks` の同期実行がホストの 1 コマンド時間上限内に収まる、または `run-checks` を分割呼び出しできる | FM-4 で大規模 `plan.json` の並列実行と `--budget-seconds` による途中確定・再開を計測する | `run-checks` に未実行チェックだけを進めるバッチ実行オプション（`--max-checks` / `--budget-seconds`）を持たせ、router から複数回呼ぶ |
| `formal-method-core` 単一バイナリへの集約後も `cargo build --release` の時間が開発・CI で実用範囲に収まる | FM-3 / FM-4 で `make test-rust` のビルド時間を計測する | クレート内の依存を最小限（`serde`, `serde_json`, `sha2` 等）に保ち、不要な重いクレートを入れない |
| 内部スキルに `disable-model-invocation: true` を付けたとき、Claude Code / Codex の双方で router からの明示呼び出しが機能する | FM-5〜FM-8 の統合確認で実測する | 制約がある runtime では router が各スキルの `SKILL.md` を明示参照して subagent / Workflow を起動する経路を定義する |

### やらないこと

- 外部仕様 [docs/specifications/formal-method.md](../specifications/formal-method.md) の SP-FORMALMETHOD-001〜015・AC-01〜23 を緩めない。
- `loom` plugin のスキルやスクリプトへ直接依存しない（plugin 間のコード共有禁止規約を守る）。
- 事前診断（#262 Verifiability Triage）や新ソルバ（TLA+ / Lean 4）の実装自体は本計画（FM-1〜FM-8）に含めない。本計画はそれらを後から差し込める境界と契約だけを整える。
