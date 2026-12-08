# loom

目標を固定して作る・直す・確かめる作業のスキル群（設計は [loom](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/loom.md)）。
次の 3 つを収録する。

- 目標の固定から設計・テスト・実装・検証・検査・振り返りまでを、台帳（ledger）を経糸に 1 スキル 1 責務で回すスキル群。router `loom` が流れを進め、各スキルは呼ぶ側を知らずに単独でも使える（旧 coverage-build・coverage-audit・coverage-search を分けたもの）
- 要求文書・仕様書を日本語で作成・レビューする prd-spec（plugin `workflow` から移した）
- 要求・仕様・コードを形式手法（SMT 等）で機械的に検証する fm-run（旧 formal-method）と内部スキル fm-*（旧 plugin `verification` から移した）。状態空間ごとの契約ファイル（`out/*.json`）と Rust 実行体（`crates/formal-method-core`）を介して、router と 6 つの内部スキルが連携する

## 収録スキル

| スキル | 呼び出し | 区分 | 役割 |
|---|---|---|---|
| `loom` | `/loom:loom` | 通常入口 | 目標の固定から差し戻しまでの流れを進める router |
| `goal` | `/loom:goal` | 通常入口 | 引用で照らせる目標・受け入れ基準・制約を固定する |
| `design` | `/loom:design` | 通常入口 | 目標の契約から方式設計・詳細設計を作り、照合する |
| `test` | `/loom:test` | 通常入口 | 設計の契約からテストを実装より先に書く |
| `implement` | `/loom:implement` | 通常入口 | 設計とテストの契約から実装する |
| `verify` | `/loom:verify` | 通常入口 | 固定した検査の実行と end-to-end の検証をする |
| `audit` | `/loom:audit` | 通常入口 | 対象を目標に照らして観点ごとに網羅的に検査する |
| `probe` | `/loom:probe` | 通常入口 | 問いの束を探索グラフ（仮説・検証・束ね）で調べる |
| `retro` | `/loom:retro` | 通常入口 | 悪かった出来事を振り返り、欠陥を原因の層へ戻す |
| `locate` | `/loom:locate` | 通常入口 | 依頼の用語から対象 repo のファイルを特定する |
| `ledger` | `/loom:ledger` | 通常入口 | 各スキルの scripts が import する台帳の土台。stateDir の status と判断ログを読む |
| `prd-spec` | `/loom:prd-spec` | 通常入口 | 要求文書・仕様書を日本語で作成・レビューする |
| `fm-run` | `/loom:fm-run` | 通常入口（router） | 依頼を受け、状態空間 0〜8 の契約と内部スキル・Rust コアを順に実行して結果を返す |
| `fm-extract` | 内部スキル | `disable-model-invocation: true` | 対象から出所付きの要素・性質・外部依存を抽出し `out/inventory.json` を確定する |
| `fm-model` | 内部スキル | `disable-model-invocation: true` | 性質を形式モデルと対応表へ写し `out/models/*.json`・`out/mapping.json` を確定する |
| `fm-decompose` | 内部スキル | `disable-model-invocation: true` | 依存グラフの分割候補の採否・境界契約・合成条件を決め `out/partitions.json` を確定する |
| `fm-plan` | 内部スキル | `disable-model-invocation: true` | 道具選定・時間上限・変異を設計し、単体検証済みの `out/plan.json` を確定する |
| `fm-review` | 内部スキル | `disable-model-invocation: true` | 作成側と分離した別モデルで観点別の独立確認を行い `out/reviews/*.json` を確定する |
| `fm-diagnose` | 内部スキル | `disable-model-invocation: true` | 反例・未対応組合せ・問いの原因を 5 区分へ分類し `out/causes.json` を確定する |

## 使い方

```
/loom:loom <依頼内容>
/loom:prd-spec <依頼内容>
/loom:fm-run <依頼内容>
```

fm-run の実行には `z3` と Rust 実行体 `formal-method-core` が必要です（plugin ルート基準で導入できます）。

```bash
cargo install --locked --path crates/formal-method-core
```

prd-spec の run には、doc_check が使う Rust の CLI `crates/prd-graph` が要ります。初回に `skills/prd-spec/scripts/prd-graph` が cargo で作るので、Rust の toolchain（`crates/prd-graph/Cargo.toml` の `rust-version` 以上）と、初回の依存の取得に使う crates.io への接続が要ります。Codex の runner の worker はネットワークが無いので、host が事前に build します（`skills/prd-spec/SKILL.md` の「実行環境」）。

Workflow を呼ぶスキル（loom の流れの goal・design・test・implement・verify・audit・probe・locate と、それらを呼ぶ router の loom、prd-spec）は、native の Workflow が無い Codex では plugin `workflow` の runner を使います。Codex の manifest は依存を宣言できないので、Codex では plugin `workflow` も手で install します（Claude Code は `dependencies` から導入されます）。

詳細なフローは各 `skills/<name>/SKILL.md` を参照してください。

### Goal の Lean 検証器

Goal CLI は入力本文の指紋を計算し、引用と本文は正規化して Lean に渡します。Lean は正規化した本文に引用が含まれ、渡された指紋と契約の参照版が一致することを確かめます。Goal CLI は公開直前に入力ファイルを読み直して指紋を照合します。`goal` または Goal を呼ぶ `loom` を実行する前に、[Elan](https://lean-lang.org/install/manual/) を導入し、リポジトリの `plugins/loom` またはインストール済み Loom プラグインのルートから次を実行してください。

```sh
(cd lean && elan run --install "$(cat lean-toolchain)" lake build)
```

リポジトリのルートでは `make lean-bin` でもビルドできます。固定版は `lean/lean-toolchain` から読みます。検証器は `lean/.lake/build/bin/check-evidence` に生成されます。インストール先が読み取り専用の場合は、同じ版の `lean/` を書き込み可能な場所でビルドし、検証器の絶対パスを `LOOM_EVIDENCE_CHECKER_BIN` に設定してください。

検証器を単独で使うときは、次のように標準入力へ JSON を渡します。成功時は終了コード 0 と `{"ok":true}`、引用の拒否時は終了コード 1 と項目 ID・理由を含む JSON、不正な入力形式では終了コード 2 と標準エラーを返します。

```sh
lean/.lake/build/bin/check-evidence <<'JSON'
{"sources":[{"id":"request","version":"v1","text":"結果を保存する"}],"items":[{"id":"item-1","cites":[{"source":"request","version":"v1","quote":"結果を保存する"}]}]}
JSON
```

設計や検査を単独で再開するときは、更新済みの Goal で `next` を実行し、契約の照合を済ませてから使ってください。router の `loom` は設計・検査を呼ぶ前にこの確認を行います。

## 構成

- `skills/`: 各スキルの実体（リポジトリ内の `.agents/skills/<name>` がここへの相対シンボリックリンク）
- `references/common-obligations.md`: fm-* の内部スキル共通の義務の正本
- `workflows/`: 名前付き workflow。`<name>-run.js` は各スキルが `loom:<name>-run` で、`prd-spec.js` は `prd-spec` が `/loom:prd-spec-run` で呼ぶ段の制御の script
- `crates/prd-graph/`: `prd-spec` の doc_check が静的な検査と、既存の文書を改訂する run の影響の範囲に使う Rust の CLI
- `crates/formal-method-core/`: 受付・契約検証・照合・依存グラフ・Z3 並列実行（`run-checks`）・判定集約・報告生成を担う Rust クレート
- `lean/`: 引用元と版を照合する Lean の証明と単独で実行できる検証 CLI
