# claude-plugins

Claude Code / Codex 向けの汎用スキル集。marketplace plugin として配布する。

## Plugins

| plugin | 内容 |
|---|---|
| `git` | commit メッセージ生成・PR 作成・ブランチ掃除 |
| `research` | 一次情報検証つき調査（search）・多角深掘り（dispatch）・URL 読み取り（url-reader） |
| `notion` | Notion の capture queue を根拠付きで整理・登録 |
| `skill-creator` | マルチエージェントでスキルを作成・評価・更新 |
| `workflow` | 文書レビュー（review-document）・PR 等の多観点レビューと指摘修正（pr-review / pr-review-fix）・Codex 向け Workflow 互換層 |
| `performance` | エージェント作業のトークン使用量の opt-in 計測と、品質を維持した改善候補の提示 |
| `claim-gate` | 不在・網羅型の断定に裏付けか手段スコープが無ければ排出前に差し戻す Stop hook（opt-in・既定 off） |
| `shunt` | 大きなファイルの読み込みとボイラープレート生成を Gemini worker へ委譲してトークンを節約する（`CLAUDE_PLUGINS_GEMINI_API_KEY` が必要） |
| `loom` | 目標を固定して作る・直す・確かめる作業のスキル群（router（`loom:router`）・goal・design・test・implement・verify・audit・probe・retro・locate・ledger・issue）、要求文書/仕様書の作成（prd-spec）、形式手法による検証（fm-run） |

各 plugin の詳細は `plugins/<plugin>/README.md`。

## インストール

```bash
claude plugin marketplace add https://github.com/yoshiysh/claude-plugins.git
claude plugin install <plugin>@yoshiysh-claude-plugins
```

Claude Code のセッション内なら `/plugin install <plugin>@yoshiysh-claude-plugins`。

Codex CLI では marketplace を追加し、必要な plugin を個別に install する。Codex は plugin の依存を自動で install しないため、使う plugin の `.claude-plugin/plugin.json` にある `dependencies` も確認して追加する（例: `notion` は `research` に依存する）。

```bash
codex plugin marketplace add yoshiysh/claude-plugins
codex plugin add notion@yoshiysh-claude-plugins
jq -r '.dependencies[]?' plugins/notion/.claude-plugin/plugin.json
codex plugin add research@yoshiysh-claude-plugins
```

他の plugin を使う場合は、同様に `.claude-plugin/plugin.json` の `dependencies` を `jq -r '.dependencies[]?' plugins/<plugin>/.claude-plugin/plugin.json` で調べ、各依存を `codex plugin add <dependency>@yoshiysh-claude-plugins` で追加する。

## License

[MIT](LICENSE)

## 開発

構成・作業ルール・検証は [AGENTS.md](AGENTS.md) を参照（`CLAUDE.md` はその symlink で、Claude Code と Codex は同じ内容を読む）。検証の入口は `make check`。

## self-hosted runner

GitHub Actions の self-hosted runner は `tools/` の 2 本で扱う。引数の詳細は各コマンドの `--help`。

| やりたいこと | コマンド |
|---|---|
| runner を設置して登録し、サービスとして常駐化する | `tools/provision-gh-runner --repo owner/repo --target wsl:HOST` |
| 同じリポジトリに 2 台目以降を足す | 上に `--dir actions-runner-2` のように設置先を付ける |
| 状態を見る | `tools/gh-runner-ctl --target wsl:HOST status` |
| 止まった runner を上げ直す | `tools/gh-runner-ctl --target wsl:HOST start` |
| 登録を解除する | `tools/provision-gh-runner --repo owner/repo --target wsl:HOST --remove` |

`provision-gh-runner` は何度実行してもよい。終了コードが 3 のときは、登録と起動はできたが常駐化できておらず、再起動で止まる。WSL では sudo のパスワードを 1 回入力すると常駐化まで進むので、対話できる端末から再実行する。

runner ホストに Docker や Node を入れるのは `ansible/runner-host.yml` の役割で、runner 自体の設置とは分けている。
