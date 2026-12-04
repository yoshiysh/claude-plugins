# workflow

業務フロー系スキル（要求文書・仕様書の生成と監査、
文書の言語化レビューと改稿）と、Codex 向けの Workflow 内部互換層を収録するプラグイン。

## 収録スキル

| スキル | 呼び出し | 説明 |
|---|---|---|
| `prd-spec` | `/workflow:prd-spec` | 要求文書・仕様書を日本語で作成・レビューする |
| `review-document` | `/workflow:review-document` | 文書の言語化レビューと改稿 |
| `pr-review` | `/workflow:pr-review` | PR、コード、skill、PRD、仕様書、README などを複数観点で網羅的にレビューする |
| `pr-review-fix` | `/workflow:pr-review-fix` | レビューで確定した指摘を安全に修正し、再レビューする |
| `dynamic-workflow-runner` | 内部専用 | caller skill が native Workflow 不在時に透過利用する compatibility layer |

## 使い方

```
/workflow:prd-spec <依頼内容>
```

詳細なフローは各 `skills/<name>/SKILL.md` を参照してください。

### dynamic-workflow-runner について

ユーザーが runner を直接呼ぶ必要はありません。対応済み caller skill が active callsite に到達し、
native Workflow が現在の tool inventory に無いときだけ、この runner を内部利用します。
runner は複数の caller が共通で使う実行面です。JavaScript runtime は、信頼済み source をパスで指定する
`Workflow({scriptPath,args})` と、信頼済み plugin の source 名で指定する `Workflow({name,args})` を受け付けます。
scriptPath 経路は source の固定ファイル名や caller 名の登録を要求しません。名前付き経路は信頼済み plugin root の
manifest の namespace と、`workflows/` 直下の JavaScript source の literal `meta.name` を照合します。
名前の許可リストや Codex 専用の source 登録表は要求しません。設定は [共通 adapter](skills/dynamic-workflow-runner/scripts/runtime/ADAPTER.md) と
[名前付き実行契約](skills/dynamic-workflow-runner/scripts/runtime/NAMED.md) を参照してください。

実行できる範囲は source の構文・必要 capability と caller が宣言する Codex の互換性分類・契約で決まります。
JavaScript runtime の条件は [runtime README](skills/dynamic-workflow-runner/scripts/runtime/README.md)、
旧 receipt 経路の互換性基準は [互換契約](skills/dynamic-workflow-runner/references/claude-workflow-compatibility.md#v1-で意味保存できない-graph) と
各 caller の SKILL.md を正とします。名前付き結果は source の値を保ち、続行方法は caller が決めます。
prd-spec はゲートの後に caller の next_args で再起動します。その設定と検証範囲は名前付き実行契約に記載しています。

Claude Code では caller plugin の `dependencies` から導入されます。Codex は plugin dependency を
自動導入しないため、対応済み caller plugin と `workflow` をそれぞれ一度 install してください。

新 runtime は信頼済み source を JavaScript として実行し、Codex SDK の fresh thread へ
`agent()` の exact prompt を渡します。モデル名と reasoning effort は明示的な対応表で指定します。
adapter は既定で read-only。明示設定で workspace-write と完全 commit hash 起点の独立 worktree を使用できます。
call 数・並行数・期限を制限しますが、厳密な token 上限ではありません。

導入だけで native Workflow が追加されるわけではありません。既存 caller の旧 receipt 経路は
まだ新 runtime へ自動移行していません。検証範囲は自動テストと、単一 agent による workspace
書込の live smoke です。一般的な sandbox 隔離保証、全 caller の live E2E、承認転送、
resume の live E2E は未検証です。workspace の検証範囲と上限は runtime の
[README](skills/dynamic-workflow-runner/scripts/runtime/README.md) を参照してください。
旧 manifest 手順は `skills/dynamic-workflow-runner/LEGACY.md` に隔離しています。

詳細なフローは `skills/dynamic-workflow-runner/SKILL.md` を参照してください。

## 構成

このプラグインの `skills/` 配下がスキルの実体です。
リポジトリ内の `.agents/skills/<name>` がここへの相対シンボリックリンクになっています。
`workflows/` 配下は名前付き workflow で、`workflows/prd-spec.js` は `prd-spec` が名前 `/workflow:prd-spec-run` で呼ぶ段の制御の script です。
`crates/` 配下は同梱の Rust の CLI です。`crates/prd-graph` は、`prd-spec` の doc_check が静的な検査と、既存の文書を改訂する run の影響の範囲に使います。初回に `skills/prd-spec/scripts/prd-graph` が cargo で作るので、`prd-spec` の run には Rust の toolchain（`crates/prd-graph/Cargo.toml` の `rust-version` 以上）と、初回の依存の取得に使う crates.io への接続が要ります。Codex の runner の worker はネットワークが無いので、host が事前に build します（`skills/prd-spec/SKILL.md` の「実行環境」）。
