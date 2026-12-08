# loom

目標を固定して作る・直す・確かめる作業のスキル群（設計は [loom](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/loom.md)）。
現在は次の 2 つを収録する。

- 要求文書・仕様書を日本語で作成・レビューする prd-spec（plugin `workflow` から移した）
- 要求・仕様・コードを形式手法（SMT 等）で機械的に検証する formal-method と内部スキル fm-*（旧 plugin `verification` から移した）。状態空間ごとの契約ファイル（`out/*.json`）と Rust 実行体（`crates/formal-method-core`）を介して、router と 6 つの内部スキルが連携する

## 収録スキル

| スキル | 呼び出し | 区分 | 役割 |
|---|---|---|---|
| `prd-spec` | `/loom:prd-spec` | 通常入口 | 要求文書・仕様書を日本語で作成・レビューする |
| `formal-method` | `/loom:formal-method` | 通常入口（router） | 依頼を受け、状態空間 0〜8 の契約と内部スキル・Rust コアを順に実行して結果を返す |
| `fm-extract` | 内部スキル | `disable-model-invocation: true` | 対象から出所付きの要素・性質・外部依存を抽出し `out/inventory.json` を確定する |
| `fm-model` | 内部スキル | `disable-model-invocation: true` | 性質を形式モデルと対応表へ写し `out/models/*.json`・`out/mapping.json` を確定する |
| `fm-decompose` | 内部スキル | `disable-model-invocation: true` | 依存グラフの分割候補の採否・境界契約・合成条件を決め `out/partitions.json` を確定する |
| `fm-plan` | 内部スキル | `disable-model-invocation: true` | 道具選定・時間上限・変異を設計し、単体検証済みの `out/plan.json` を確定する |
| `fm-review` | 内部スキル | `disable-model-invocation: true` | 作成側と分離した別モデルで観点別の独立確認を行い `out/reviews/*.json` を確定する |
| `fm-diagnose` | 内部スキル | `disable-model-invocation: true` | 反例・未対応組合せ・問いの原因を 5 区分へ分類し `out/causes.json` を確定する |

## 使い方

```
/loom:prd-spec <依頼内容>
/loom:formal-method <依頼内容>
```

formal-method の実行には `z3` と Rust 実行体 `formal-method-core` が必要です（plugin ルート基準で導入できます）。

```bash
cargo install --locked --path crates/formal-method-core
```

prd-spec の run には、doc_check が使う Rust の CLI `crates/prd-graph` が要ります。初回に `skills/prd-spec/scripts/prd-graph` が cargo で作るので、Rust の toolchain（`crates/prd-graph/Cargo.toml` の `rust-version` 以上）と、初回の依存の取得に使う crates.io への接続が要ります。Codex の runner の worker はネットワークが無いので、host が事前に build します（`skills/prd-spec/SKILL.md` の「実行環境」）。Codex で prd-spec を使うには plugin `workflow`（runner）も install します（Claude Code は `dependencies` から導入されます）。

詳細なフローは `skills/prd-spec/SKILL.md` と `skills/formal-method/SKILL.md` を参照してください。

## 構成

- `skills/`: 各スキルの実体（リポジトリ内の `.agents/skills/<name>` がここへの相対シンボリックリンク）
- `references/common-obligations.md`: fm-* の内部スキル共通の義務の正本
- `workflows/prd-spec.js`: `prd-spec` が名前 `/loom:prd-spec-run` で呼ぶ段の制御の script（名前付き workflow）
- `crates/prd-graph/`: `prd-spec` の doc_check が静的な検査と、既存の文書を改訂する run の影響の範囲に使う Rust の CLI
- `crates/formal-method-core/`: 受付・契約検証・照合・依存グラフ・Z3 並列実行（`run-checks`）・判定集約・報告生成を担う Rust クレート
