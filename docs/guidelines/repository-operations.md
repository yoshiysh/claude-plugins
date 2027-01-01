# リポジトリの運用

配置・配布・実行環境・検証の正本。作業の進め方は [agent-work.md](agent-work.md)、スキル設計は [best-practices](../../plugins/skill-creator/skills/skill-creator-best-practices/references/best-practices.md) を参照する。

## 配置と配布

スキル実体の置き場は「公開済みかどうか」で決まる。

- **公開済み（plugin に属する）**: 実体は `plugins/<plugin>/skills/<name>/`。`.agents/skills/<name>` はそこへの相対 symlink（`../../plugins/<plugin>/skills/<name>`）。
- **未公開・未登録**: 実体は `.agents/skills/<name>/`（symlink でないもの。`ls -F .agents/skills | grep -v '@$'` で列挙できる）。
- Claude からの参照: 公開済みスキルは marketplace `yoshiysh-claude-plugins` から plugin を install して読む（`.claude/skills` から公開済みスキルを参照しない）。未公開スキルだけを `.claude/skills/<name> -> ../../.agents/skills/<name>` の symlink で読む。install の実体は `~/.claude/plugins/cache/` への写しなので、checkout で編集した公開済みスキルは `tools/update-plugins` で marketplace と plugin を更新し、Claude Code を再起動するまで反映されない。
- Marketplace 定義: `.claude-plugin/marketplace.json`
- Marketplace 名: `yoshiysh-claude-plugins`
- 公開用 plugin: `plugins/<name>/`
- 公開済みスキルの Workflow script: `plugins/<plugin>/workflows/<f>.js`（実体。SKILL.md から `Workflow({ name: "<plugin>:<meta.name>" })` で呼ぶ）。`.agents/` からの参照は無い。テストは workflows/ に置かず（runner は workflows/ 直下の `.js` を全て source として読む）、スキルの `scripts/*.test.mjs`・`tests/` に置く。別 plugin のファイルを読むテストは配布物に入れず、リポジトリ直下の `tests/` に置く。

`manage-marketplace-plugin` で公開した瞬間に、`register_plugin.py` が実体を `plugins/` 側へ移し、`.agents/skills/<name>` を逆向き symlink に置き換える。初めて公開するスキルの Workflow script も同じ時に `plugins/<plugin>/workflows/` へ移り、callsite が名前の呼び出しに書き換わる。置き場の 2 段の規則は `plugins/skill-creator/skills/skill-creator-best-practices/references/best-practices.md` §13「script の置き場」を正とする。

### 実体が plugins/ 側にある理由

「`plugins/` 配下に symlink を作らない」はこれが理由: Codex は plugin サブツリーだけを取得して symlink を落とすため、`plugin.json` は読めても `skills/` が空のまま install される。実体を `plugins/` 側に置き、開発用の参照を `.agents/skills/` の symlink にしているのはこのため。

ディレクトリ名は実体名に揃える（公開名は frontmatter の `name` が担う。install 先のキャッシュはこのディレクトリ名で作られるため、`../<兄弟スキル>/` 参照を壊さないように名前を保つ）。

### plugin 間でスキルは共有できない

実体は常に 1 箇所。symlink が使えない以上、複数 plugin での共有はコピーになり drift するため禁止する（`register_plugin.py` が exit 4 で止める）。別 plugin のスキルが必要な場合は:

1. `.claude-plugin/plugin.json` の `dependencies` にその plugin を宣言する（Claude Code が同時 install する。Codex での扱いは本書「実行と環境」）。
2. 呼び出しは**スキル呼び出し**で行う。相手のファイルをパス参照したりスクリプトを直接実行したりしない（install 先では別ディレクトリに展開されるため解決しない）。
3. 呼び出し側の agent が自分で実行する必要がある手順書だけは、自前の `references/` に持つ。

実例: `notion-organize-knowledge` は `url-reader` をスキル呼び出し（`$url-reader`）で使い、`dependencies: ["research"]` を宣言し、caller 実行が必須な in-app Browser fallback protocol だけ自前の `references/in-app-browser-fallback.md` に持っている。

例外として、同じ plugin に収録するスキルの間では、相手の `scripts/` を相対 path（`../../<兄弟スキル>/scripts/<f>.mjs`）で import してよい。実体が 1 箇所のままで、install 先でも同じ plugin のサブツリーに並ぶため。条件は次の 3 つ。

- 両方のスキルを同じ plugin に入れる。公開の操作は相対 path の import を依存として検出しないので、公開する人が同じ plugin に収録する（別 plugin の実体を同梱しようとすれば exit 4 で止まる）。
- 公開した後も scripts の相対の位置が保たれる。ディレクトリ名を実体名のまま保ち（上の「実体が plugins/ 側にある理由」）、import する path を `skills/<name>/scripts/` の中に限る。
- Workflow script を `workflows/` へ移す公開の規則（本書「配置と配布」）と食い違わない。import する scripts（とその先）は、公開で移る Workflow script を自分からの相対 path で読まない。読むと移した後に解けず、公開の操作はその参照を見つけて exit 6 で止まる。

実例: `loom` の兄弟スキル（`goal`・`design`・`audit` など）の `scripts/` は、`ledger` の公開 API（`../../ledger/scripts/api.mjs`）だけを名前つき静的 import で読む。Workflow script を持つスキル（`goal`・`design`・`test`・`implement`・`verify`・`audit`・`probe`・`locate`）の core とテストの harness は、それぞれ `ledger` の `workflowSource` を呼んで Workflow script を、自分の隣（未公開）と plugin の `workflows/`（公開後）の順に探して読む。

### 収録スキル

一覧はこの文書に書き写さず、正本から毎回得る。

- plugin 一覧: `.claude-plugin/marketplace.json` の `plugins`
- plugin ごとのスキル: `ls plugins/<plugin>/skills`（スキルを持たない plugin もある）と各 plugin の `README.md`
- 開発用の参照一覧: `ls .agents/skills`
- 公開名: 各 `SKILL.md` frontmatter の `name`（`grep -m1 '^name:' plugins/*/skills/*/SKILL.md`）。呼び出し名は `<plugin>:<name>` になる。

frontmatter の `name` はディレクトリ名より優先される（plugin スキルの公式仕様）。呼び出し名を書くときはディレクトリ名から推測せず frontmatter を見る。

install 手順は `README.md` の「インストール」を参照。plugin の改名・削除で残骸になった旧 plugin は `tools/update-plugins` がカタログ照合で検出して uninstall する（新 plugin の install は手動）。

### 編集と登録

- 編集は `.agents/skills/<name>/` から行う（公開済みスキルは symlink 越しに `plugins/` の実体を触ることになる）。`.claude/skills/` には未公開スキルへの symlink だけを置き、実体を作らない。公開したら、そのスキルの symlink を `.claude/skills/` から手で外す（`register_plugin.py` は外さない。外し忘れと未公開スキルの張り忘れは `tests/test_claude_skills_links.py` が `make test` で検出する）。例外は公開済みの Workflow script で、`.agents/` から届く経路が無いので `plugins/<plugin>/workflows/` を直接編集する。
- 新規スキルは `.agents/skills/<name>/` に実体で作る。`plugins/` へ手で置かない（移動は `register_plugin.py` の仕事）。
- `plugins/` 配下に symlink を作らない。
- skill の `SKILL.md` は frontmatter の `name` と `description` を必ず持つ。
- 具体的な処理はできるだけ `scripts/` に寄せ、`SKILL.md` はフロー・分岐・完了条件を中心に保つ。
- plugin 登録時は `manage-marketplace-plugin` のスクリプトを使う。
- plugin author の既定値は `yoshiysh`。

### 版を上げる

Claude Code は、`plugin.json` の `version` が変わらない限り、導入済みの利用者へ更新を配らない（[公式の説明](https://code.claude.com/docs/en/plugins/loading)）。plugin の配布物を変える PR は、同じ PR で 2 つの `plugin.json` の `version` を上げる。既定は patch で、minor・major にするかは人が決める。

- CI の `plugin-versions` が `scripts/check_plugin_versions.py` で検査する。手元では `python3 scripts/check_plugin_versions.py origin/main` を、main を取り込んで commit した後に流す。
- スキルと crate の直下の `tests/`・`evals/` と、`*.test.mjs` だけの変更では、上げなくてよい。crate の `src/` の中のテストだけを変えたときは、path で見分けられないので上げる（範囲の正本は同 script の `is_user_visible`）。
- 並行する PR が同じ版へ上げていれば、後からマージする側がもう 1 つ上げる。見落とすと、マージ後の main の検査が落ちるので、版を上げる PR を出す。
- Renovate の変更は検査しない。次に版を上げたときに一緒に配られる。急いで配る更新は、版を上げる PR を別に出す。

### 配布時の注意

- `.claude-plugin/marketplace.json` の `name` を変えると `/plugin install <plugin>@<marketplace>` の marketplace 名も変わる。
- `plugin.json` は `.claude-plugin/` と `.codex-plugin/` の 2 箇所にある。両方を維持し、共通フィールドは `verify_install.py` の L2 が一致を検査する。専用フィールドは Claude の `dependencies`、Codex の `interface` で、逆側への混入を拒否する（[Codex 仕様](https://developers.openai.com/codex/plugins/build)に無いフィールドは `.codex-plugin/` 側に書かない）。登録処理は Codex の `interface` を生成し、既存の `interface` は再登録でも保持する。L2 の合格は Codex の表示スキーマに対する検証を含まない。
- **`.agents/skills/` を `find` で走査するときは `-L` を付ける。** 公開済みスキルは symlink なので、`find` は既定で中へ降りず、結果が静かに 0 件になる（`find -L .agents/skills -name '*.js'` のように書く）。同じ理由で `grep -r` も `-r` ではなく実体側（`plugins/`）か `-L` 相当の指定を使う。`make` の `$(wildcard .agents/skills/*/)` と Python の `Path.rglob` は symlink を辿るので影響を受けない。

## 実行と環境

未リリースのWorkflowは、install した plugin の写しではなく checkout の source から `Workflow({ scriptPath: "<checkout の絶対パス>/plugins/<plugin>/workflows/<f>.js", args })` で起動する。`Workflow({ name })` はinstall済みの写しへ解決されるため、開発中の変更を試す入口にはしない。

利用者向けの導入手順は [README.md](../../README.md#インストール) と各pluginのREADMEを正本とし、ここにコマンドを写さない。配布先では、Claude Codeのdependencies自動解決とCodexの手動依存導入の違いがある。Workflowを使うcallerは各SKILL.mdのactive callsite契約に従い、native Workflowを優先する。native Workflowがない環境で使う互換runnerはworkflow pluginに同梱され、利用側で必要になる。

共通 JavaScript runtime は信頼済み source の `scriptPath` と、信頼済み plugin root 内の source の
`meta.name` による名前付き呼び出しを受け付け、caller 名の許可リストを要求しない。
必要 capability・source 構文・host 権限と各 caller の互換性分類は引き続き検証する。
実行条件は `plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/README.md`、
旧 receipt 経路の分類は同 skill の `references/claude-workflow-compatibility.md` と各 caller の契約を正とする。
名前付き source の返り値は変えずに返す。返り値をどう続けるかは caller の契約に従う。

`performance` plugin は install しただけでは何も収集しない（opt-in）。有効化・境界・保存先は
`plugins/performance/references/native-hooks.md` を正とする。

- Workflow を使う caller スキルは native Workflow を優先し、それが無い Codex では caller SKILL.md の active callsite から `workflow:dynamic-workflow-runner` を透過利用する（runner を参照しているスキルは `grep -rl dynamic-workflow-runner plugins/*/skills | cut -d/ -f1-4 | sort -u | grep -v '/dynamic-workflow-runner$'` で列挙できる）。これは host-global interceptor ではないため、新たな Workflow caller には同じ native-first route 契約を追加する。
- runner は意味保存して実行できない graph を最初の execution agent の dispatch 前に拒否する。拒否の基準は `plugins/workflow/skills/dynamic-workflow-runner/references/claude-workflow-compatibility.md` の互換性基準を正とする。

Codex Desktop の Worktree を使う場合は、ローカル環境のセットアップスクリプトに
`scripts/worktree-setup.sh` を指定する。依存関係が未導入の Worktree だけが `npm ci` を実行し、runtime の
リポジトリ root の `.npmrc` の release age 設定で新しい package version を拒否する。`.worktreeinclude` には Worktree
へコピーするローカル設定（`.env` / `.env.local`）を列挙する。`.env` は秘密情報を含むため、追加するパスは
必要最小限に保つ。

### リポジトリ自身の形式モデルの検査

`tests/formal/` の検査は、下の検証器と同じ image の中で TLC と z3 を動かす。ローカルに要るのは、コンテナの実行環境（Docker か Apple の `container`）と Rust の toolchain で、z3 の検査は `python3` も使う。image が無ければ最初の検査が作る。

- 起動口は `tests/formal/in-image.sh` の 1 つ。リポジトリは読むだけで見せ、コンテナのメモリの上限は `FORMAL_MEMORY` で変える。
- `Makefile` の `FORMAL_CHECKS`・`bp-prd`・`loom-unresolved` は、`make formal-<名前>` か `tests/formal/<名前>/check.sh` で流す。正常・証人・変異のどれかが合わなければ落ちる。要求と z3 の出力の検査は `make formal-method-z3` で流す。
- `make check` が流すのは `FORMAL_CHECKS`、CI が流すのはそれに `bp-prd` と `method-z3` を足したもの。
- `loom-unresolved`・`prd-spec-split`・`develop`・`formal-method-spec` は、`make check` にも CI にも載せない。流し方は各ディレクトリにある。
- `make` を使わずに script を直接流すときは、先に `make core-bin` で `formal-method-core` を作る。
- CI の検査の一覧が `Makefile` と合うことと、検査の script が image の java と jar で TLC を起動することは、`tests/formal-tools-versions.test.mjs` が照らす。

### 検証器のコンテナ

fm-run と goal が使う検証器（z3・TLC・Alloy・clingo・Lean・Isabelle・Verus・LemmaScript・引用の検証器）はローカルに置かず、コンテナで動かす（[検証器のコンテナ](../design/verification-split.md#検証器のコンテナ2026-12-25-の利用者の決定)）。版・取得元・sha256 の正本は
`plugins/loom/containers/tools.json` で、goal の引用の検証器をビルドする版は `plugins/loom/lean/lean-toolchain` が決める。lemmascript の Lean のライブラリのうち、LemmaScript と Velvet は、commit を `tools.json`、取得元の URL を `containers/lemmascript/Dockerfile` が持つ。Mathlib などの URL と commit は、固定した LemmaScript の `lake-manifest.json` が持つ。

- 普段のテスト（`make test`）は偽の実行環境で流し、コンテナも検証器も要らない。
- 実物での確認: `plugins/loom/lean` か `plugins/loom/containers/{lean,check-evidence}` を変えたら `make test-lean`、`containers/isabelle` なら `make test-isabelle`、`containers/z3` なら `make test-z3`、`containers/tlc` なら `make test-tlc`、`containers/alloy` なら `make test-alloy`、`containers/clingo` なら `make test-clingo`、`containers/verus` なら `make test-verus`、`containers/lemmascript` なら `make test-lemmascript`、共通の `entry.sh`・`tools.json` なら全てを流す。照合の正しさの証明（`Evidence.lean`）は、image を作るときの `lake build` だけが検査する。
- fm-run の `lean4` のモデルが使う Lean の版: 検査するモデルの `.lean` と同じディレクトリの `lean-toolchain` が決める（`plugins/loom/lean/lean-toolchain` ではない）。詳細は [Lean の実行（#384）](../design/verification-split.md#lean-の実行384) を読む。

`.codex/hooks.json` の PostToolUse hook（matcher `Edit|Write|MultiEdit`）を適用する環境では、編集のたびに `make test` が実行される。

## 検証

`Makefile` が入口。対象スキルは `.agents/skills/*/` から毎回導出する（`.agents/skills/` に参照が無いスキルは検証対象に入らない）。

```bash
make test         # 合否ゲート: 参照・quick_validate・unittest・汎用 Node test・各 eval preflight
make portability  # 配布 portability の一覧（install 先で壊れる「書き方」の検出）
make check        # 上記 2 つと、リポジトリ自身の形式モデルの検査をまとめて。コンテナの実行環境が要る
make test-lean    # 実物の Lean と引用の検証器のテスト（lean_run の real_ と、node の `real: `）。Docker か Apple の container が要り、image が無ければ作る。make test は実物のテストを飛ばす
make test-isabelle # 実物の Isabelle のテスト。要るものと image の扱いは test-lean と同じ
make test-z3      # 実物の z3 のテスト（crate の real_z3 と、本物の z3 を使う node のテスト）。同上
make test-tlc     # 実物の TLC のテスト（crate の real_tlc）。同上
make test-alloy   # 実物の Alloy のテスト（crate の real_alloy）。同上
make test-clingo  # 実物の clingo のテスト（crate の real_clingo）。同上
make test-verus   # 実物の Verus のテスト（crate の real_verus）。同上
make test-lemmascript # 実物の LemmaScript のテスト（crate の real_lemmascript）。同上。image は Lean のライブラリをソースから作るので、最初は 10 分を超える
```

`make test` は `check_references.py`（参照先の実在チェック）を含み、存在しない参照先があれば exit 1 で落ちる。

`make portability` は合否ゲートではない。`check_portability.py` は blocker を検出しても exit 0 を返し、既知の false positive もあるため、出力の `BLOCKER` 行は人が読んで判断する。既知の false positive は `skills-audit.md` §4.1b を参照。

### 監査証拠の保存

再現に必要な独立レビュー記録・検証結果は、作業で指定した場所へ保存する。指定が無い場合は `workflow-runs/<作業名>/` を使う。正本文書・実装とは別の責務として、対象版の hash、実行条件と再生方法、期待値・観測結果、検証範囲と未検証部分を残す。コマンドや記録だけの成功を、対象全体の合格にしない。

認証情報を含めず、同じ証拠の正本を重複させない。成果物本文の別版コピーは作らず、変更履歴と理由は Git・PR に置く。実行時の絶対パスは履歴として保持できるが、再生手順は別環境の道具の場所を指定できるようにする。`.artifacts/verification/` の通常検査出力と、監査のために保存する証拠を区別する。保存する範囲は依頼と作業の目的から決める。

### 個別の検証

個別スキルだけを見るとき:

```bash
python3 .agents/skills/skill-creator-best-practices/scripts/quick_validate.py .agents/skills/<name> --verbose
python3 .agents/skills/manage-marketplace-plugin/scripts/check_portability.py --skill <name>
python3 .agents/skills/manage-marketplace-plugin/scripts/check_references.py --skill <name>
```

Marketplace 登録後の install 検証:

```bash
python3 .agents/skills/manage-marketplace-plugin/scripts/verify_install.py --plugin <plugin-name>
```

PR を ready にした後に足した差分は、push した後に、生成者とは別の fresh context で読み取り専用の検証役へ差分とテスト結果を渡し、`REVIEW.md` を基準に見させる（観点を分けるかは差分の大きさと種類で呼び出し側が決め、分けるときは検証役を観点ごとに立てる）。Claude Code では `.claude/agents/diff-verifier.md` を使い、Codex でも同じ条件で検証役を立てる。

`quick_validate.py` の成功だけでは全項目の合格ではない。検証者の有無・description の実発火など機械判定できない項目は `SKIP:` として毎回申告されるので、公開前の設計レビューで確認する。
