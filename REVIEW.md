# Review Guidelines

PR をレビューする AI 向けの指示。実装・テスト・文書の共通規約は `docs/guidelines/README.md`、作業の規則は `docs/guidelines/agent-work.md`、配布・実行の規則は `docs/guidelines/repository-operations.md`、スキル固有の基準は `plugins/skill-creator/skills/skill-creator-best-practices/references/best-practices.md`（以下 best-practices.md）が正本で、ここでは写さない。

## 読むもの

変更されたファイルの種類に応じて、該当する箇所を読んでから判断する。best-practices.md は全体を読まず、挙げた節を読む。

| 変更 | 読むもの |
|---|---|
| `plugins/*/skills/` `.agents/skills/` の `SKILL.md`・`agents/*.md`・`references/*.md` | `docs/guidelines/repository-operations.md`「配置と配布」、best-practices.md §1「SKILL.md の設計原則」・§2「description の設計」・§3「Sub-agent 設計」・§5「確定的処理はスクリプトに追い出す」・§10「チェックリスト（スキル公開前の確認）」・§11「Claude 5 世代の指示設計 — 世代共通の原則」・§12「制約の較正 — right altitude と代理指標の排除」 |
| Workflow script（best-practices.md §13「script の置き場」の置き場にある、先頭の文が `export const meta` の `.js`） | `docs/guidelines/javascript.md`・`docs/guidelines/testing.md`、best-practices.md §13「オーケストレーション層の決定化 — Workflow 実行型」 |
| スクリプト（`*.py` `*.mjs` `*.js` `*.sh`）とテスト（`tests/`・`plugins/*/skills/*/scripts/*.test.mjs`） | `docs/guidelines/README.md`・`docs/guidelines/testing.md`、JavaScript では `docs/guidelines/javascript.md`。`docs/guidelines/repository-operations.md`「配置と配布」「実行と環境」。バグとセキュリティを見る: `.agents/skills/` の走査、`subprocess` への文字列連結や `shell=True`、パスの組み立て、ゲートが依存する exit code |
| `plugins/*/.claude-plugin/plugin.json`・`plugins/*/.codex-plugin/plugin.json`・`.claude-plugin/marketplace.json` | `docs/guidelines/repository-operations.md`「配置と配布」「実行と環境」（2 つの `plugin.json` の同期、Claude 専用の `dependencies` と Codex 専用の `interface`、marketplace 名） |
| `plugins/` 配下の配置 | `docs/guidelines/repository-operations.md`「配置と配布」（`plugins/` 配下の symlink 禁止、実体の置き場、plugin 間のパス参照・スクリプト直接実行の禁止。plugin 間の利用はスキル呼び出しと `dependencies`） |
| `docs/requirements/*.md`（要求文書）・`docs/specifications/*.md`（仕様書） | `plugins/loom/skills/prd-spec/references/prd-and-spec.md` の、要求文書は §3「要求と仕様を分ける軸は 2 つある」（軸 B）・§4「目的側に書くもの」、仕様書は §5「手段側に書くもの」（とくに §5「どこまで書けば十分か（下限）」・§5「書きすぎとは何か（上限）」） |
| `*.md` | `docs/guidelines/documentation.md`。事実の誤り、存在しないファイルやコマンドへの参照、正本との重複 |
| 仕様・ケース計画・トレーサビリティの設定やツール | `docs/guidelines/testing.md` と `scripts/traceability/README.md`。仕様の状態・検証方法、ケースの不足、参照誤り、計測対象・除外の変更 |
| `.github/workflows/` | 権限が必要以上に広い、Secret の露出、SHA で固定していない Action |
| すべて | `docs/guidelines/README.md`、`docs/guidelines/agent-work.md`、`docs/design/skill-design-patterns.md`「配置の原則」「機械で確かめる」（agent-work が規則を置く層の順と新しい検査の検出力の証明の正本として指す） |

スキルを探すときは `plugins/` と、`.agents/skills/` のうち symlink でない entry（未公開スキルの実体）を検索する。`.agents/skills/` の公開済みスキルは `plugins/` の実体への symlink で、symlink を辿らない検索では中身が出ない（`docs/guidelines/repository-operations.md`「配置と配布」）。

`CLAUDE.md` と `.claude/skills/<name>` は `AGENTS.md` と `.agents/skills/<name>` への symlink なので、基底ブランチから戻された後も PR 側の実体を指す。`AGENTS.md` とスキルは実パス（`AGENTS.md`、`plugins/`、`.agents/skills/`）で読み、`CLAUDE.md`・`.claude/skills`・`.claude-pr/` 経由では読まない。PR がこの symlink 自体を変えたときは、その変更は差分（必要なら `.claude-pr/` のスナップショット）で確かめる。

レビュー方針は基底ブランチの `REVIEW.md` と、その基底ブランチで参照するガイドラインを使う。PR 内で変更された規約はレビュー対象として読み、その変更だけで同じ PR の不具合を免責しない。

## 観点

- **役割分担と正本の一意性**：スキル実体が `plugins/` と `.agents/skills/` の規則どおりの側にあるか。同じ値・列挙・上限が 2 箇所に書かれていないか。司令塔（SKILL.md 本体・オーケストレーター）が成果物の生成・修正・採点をしていないか。書き写しはいずれ食い違い、司令塔の手修正は欠陥を持ち込む
- **文書とコードの挙動の一致**：変更が文書（`SKILL.md`・`agents/*.md`・README・`docs/`）とコード・script の両方に及ぶとき、または変更された文書がコード・CLI・Workflow の挙動を説明するときは、この観点を必ず当てる。文書がコードの挙動を写していないか（写さずに正本のコードを指せないか）、写しているなら、変更後のコードと一致し欠けていないかを照らす。変更していない文書が変更したコードの挙動を古いまま写している場合も対象にする。これは上の「正本の一意性」のうち、写しが文書の側にある場合で、写しはコードの変更に追いつかず、読み手は古い挙動のまま動く
- **生成と検証の分離**：生成者が自分の成果物に合格を出す構造、単一視点だけの検証になっていないか。生成者には自分の欠陥が見えない
- **根本解決と対症療法**：注意書き・例外条項・監視だけで症状を塞ぎ、構造（正本参照・script による配達・型 / スキーマ検査）で防げる原因を残していないか。注意書きを読まない経路が一つでもあれば再発する。検査・テストを足す PR と、同じ前提の修正が同じ関門で繰り返される作業は、`docs/guidelines/agent-work.md` の「設計・実装・レビューを進める」「反復を収束させる」に照らす
- **不在・網羅の断定**：「〜は無い」「全て〜」「〜のみ」に、閉集合の全列挙・全文読み・形を変えた複数回の検索のいずれかの裏付けがあるか、手段でスコープされているか。裏付けの無い断定は検証済みとして下流の判断に使われる
- **スキル構造**：frontmatter の `name`・`description`、SKILL.md がフロー・分岐・完了条件に留まり処理を `scripts/` に寄せているか、参照の深さ。基準は上の表の best-practices.md の節
- **コメントと後方互換**：コードから読めない制約・根拠以外のコメント、旧形式の migration や fallback を新たに持ち込んでいないか。経緯は commit message / PR 本文に置くもので、互換層は合わない旧データを黙って通す。対象外の範囲は `docs/guidelines/agent-work.md`
- **検証の意味と範囲**：仕様とケース計画を照らし、正常・準正常・異常・境界の必要なケース、不適用理由、期待値と assertion が妥当か。ケース対応率や行・分岐・関数のカバレッジの高さだけで意味の網羅を合格にしない。機械検査は参照・実行・計測の整合を持ち、ケース選択と期待結果の意味はレビューが持つ。レポートの未計画・skip・未実行・未計測・除外を読み、通常ゲートの成功を全体完了と混同しない
- **要求文書・仕様書の責務**：判定の前に、その文書の主題・想定する利用者と利用場面・上位文書との関係を文書自身から特定し、その責務に照らして、上の表で読む prd-and-spec.md の基準で必要な内容の不足と書きすぎを見る。どちらの文書でも、書きすぎとする内部の実現の選択と、それに含めない外から観測できる振る舞いは §5「書きすぎとは何か（上限）」を正とする。語の表面（ある語が出ること）で判定しない。責務を確かめずに判定すると、必要な内容を書きすぎと誤り、責務外の内容を見逃す
- **構造と testability**：共通ガイドラインの責務・依存・副作用の境界が、振る舞いの独立検証を可能にしているか。抽象化や DRY の好みではなく、変更の波及や検証不能な契約を根拠に判断する
- **スクリプト**：バグ（境界値・off-by-one・None・例外の握りつぶし・競合）、セキュリティ、性能。設計の好みや書式は対象外

## 指摘の基準

- 指摘には根拠の `file:line` を付ける。名前やコメントからの推測で指摘しない
- 言語・ライブラリ・ツールの挙動についての主張（「この式は null でエラーになる」など）は、実行して確かめたか、使っている版の公式ドキュメントで確認できたものだけを書く。版ごとの文書が無いときは最新版で確かめ、そう書く。ドキュメントで確かめた指摘にはその URL を付ける。確かめられないなら書かない
- 公式ドキュメントの版: Node.js は変更に関係する `package.json`（例: `plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/package.json`）の `engines` のメジャー版（`nodejs.org/docs/latest-v<major>.x/api/`）。Python は版を固定していないので `docs.python.org/3/` を使い、そう書く。Claude Code・Codex・GitHub Actions は現行の文書を使う
- 指摘する前に、作者がそう書いた理由を考える。妥当な理由がありうるなら、断定せず質問の形で書く
- 参照先の不在や frontmatter の欠落も指摘の対象にする。CI の `make check` 成功だけでは意味やケースの十分性は保証されないので、機械検査の対象外もレビューする
- この PR が持ち込んでいない既存の問題は、重大なものだけを書き、既存の問題だと明記する

## 重大度

| 重大度 | 対象 |
|---|---|
| CRITICAL | 配布される skill / plugin が壊れる（参照切れ、symlink 経由での実体の破壊、install 先で解決しないパス参照）、セキュリティ欠陥 |
| HIGH | 正本が二重化して drift する設計、生成と検証が未分離、原因を残す対症療法、変更の意図に反する挙動を生む機能的なバグ |
| MEDIUM | スキル構造の違反、裏付けの無い不在・網羅の断定、命名規約の違反、ドキュメントの事実の誤りや食い違い |
| LOW | 冗長なコメント、誤字、テストの品質、軽微な改善 |

LOW は 1 回のレビューで 5 件まで。それを超えた分は件数だけを summary に書く。

## 出力

- 日本語で書く
- 指摘は変更行（差分で追加・削除された行）にインラインで付け、先頭に「重大度」の表の名前を `[HIGH]` のように角括弧で書く。全体の所見は summary に書く。変更されていない行の問題（変更で古くなった記述など）はインラインに付けられないので、summary に `path:line` で書く
- summary の冒頭に重大度ごとの件数を書く。指摘が無ければそう書く
- 読めなかったファイルがあれば summary に列挙する。網羅したかのように書かない
