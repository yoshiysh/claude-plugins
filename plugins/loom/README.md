# loom

目標を固定して作る・直す・確かめる作業のスキル群（設計は [loom](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/loom.md)）。
次の 2 つを収録する。

- 目標の固定から設計・テスト・実装・検証・検査・振り返りまでを、台帳（ledger）を経糸に 1 スキル 1 責務で回すスキル群。router（`loom:router`）が流れを進め、要求文書・仕様書だけの作成・更新・レビューも同じ流れで受け、ほかの単体の依頼は索引（playbook）で兄弟のスキルへ振り分ける。各スキルは呼ぶ側を知らない（旧 coverage-build・coverage-audit・coverage-search を分けたもの）
- 要求・仕様・コードを形式手法（SMT 等）で機械的に検証する fm-run（旧 formal-method）と内部スキル fm-*（旧 plugin `verification` から移した）。状態空間ごとの契約ファイル（`out/*.json`）と Rust 実行体（`crates/formal-method-core`）を介して、fm-run（内部スキルの司令塔）と 6 つの内部スキルが連携する

## 収録スキル

| スキル | 呼び出し | 区分 | 役割 |
|---|---|---|---|
| `router`（ディレクトリ `loom`） | `/loom:router` | 通常入口 | 目標の固定から差し戻しまでの流れを進め、単体の依頼を playbook に振り分ける router |
| `goal` | router から | playbook | 引用で照らせる目標・受け入れ基準・制約を固定する |
| `design` | router から | playbook | 目標の契約から方式設計・詳細設計を作り、照合する |
| `test` | router から | playbook | 設計の契約からテストを実装より先に書く |
| `implement` | router から | playbook | 設計とテストの契約から実装する |
| `verify` | router から | playbook | 固定した検査の実行と end-to-end の検証をする |
| `audit` | router から | playbook | 対象を目標に照らして観点ごとに網羅的に検査する。軽い調査では[要求・仕様・コードの比較候補](skills/audit/SKILL.md#比較候補だけを調べる)も抽出できる |
| `probe` | router から | playbook | 問いの束を探索グラフ（仮説・検証・束ね）で調べる |
| `retro` | router から | playbook | 直近の複数の run を振り返り、悪かった出来事の原因と改善案を 1 つの報告にする |
| `locate` | router から | playbook | 依頼の用語から対象 repo のファイルを特定する |
| `ledger` | router から | playbook | 各スキルの scripts が import する台帳の土台。stateDir の status と判断ログ、兄弟の本文を読む |
| `triage` | 兄弟から | 内部スキル | create の `prd`・`spec` の段で、goal の契約と依頼文から段の論点を仕分け、文書の分割と writer の単位を決める |
| `flow` | 兄弟から | 内部スキル | `spec` の段で、対象システムの工程の流れを描き、出典と判定表の網羅を検査する |
| `settle` | 兄弟から | 内部スキル | 段の未決と検証前の決定を裁定で閉じ、probe で独立に検証する |
| `draft` | 兄弟から | 内部スキル | triage・flow・settle の契約を根拠に要求文書・仕様書を単位ごとに書き、文書を検査する |
| `fm-run` | router から | playbook（内部スキル fm-* の司令塔） | 依頼を受け、状態空間 0〜8 の契約と内部スキル・Rust コアを順に実行して結果を返す |
| `fm-extract` | 兄弟から | 内部スキル | 対象から出所付きの要素・性質・外部依存を抽出し `out/inventory.json` を確定する |
| `fm-model` | 兄弟から | 内部スキル | 性質を形式モデルと対応表へ写し `out/models/*.json`・`out/mapping.json` を確定する |
| `fm-decompose` | 兄弟から | 内部スキル | 依存グラフの分割候補の採否・境界契約・合成条件を決め `out/partitions.json` を確定する |
| `fm-plan` | 兄弟から | 内部スキル | 道具選定・時間上限・変異を設計し、単体検証済みの `out/plan.json` を確定する |
| `fm-review` | 兄弟から | 内部スキル | 作成側と分離した別モデルで観点別の独立確認を行い `out/reviews/*.json` を確定する |
| `fm-diagnose` | 兄弟から | 内部スキル | 反例・未対応組合せ・問い・証明の原因を 5 区分へ分類し `out/causes.json` を確定する |

入口は router だけで、router 以外は同梱する部品である。Claude Code では、router 以外に `disable-model-invocation: true` と `user-invocable: false` を置き、モデルの候補からも利用者の `/` の一覧からも外す（`/loom:audit` のように打っても実行されない）。名前付き Workflow 8 本（`/loom:<name>-run`）は `/` の一覧に残るが、各スキルが呼ぶ部品なので直接は起動しない。Codex では `agents/openai.yaml` で暗黙の呼び出しから外すが、`$skill` の明示の呼び出しは残り、description が文脈から外れるかは確かめていない（残りうる）。

## 使い方

```
/loom:router <依頼内容>
```

単体の依頼も router が playbook に振り分ける。使う playbook を決めているときは、`/loom:router audit で <依頼内容>` のように依頼文で名指す。

### 兄弟の本文を出す許可

router と、兄弟を使う audit・design・retro は、兄弟のスキルの本文を ledger の CLI の `body` で出して従う（Bash の `node` の実行。作業ディレクトリの外の Read は使わない）。各スキルの CLI を許可の規則で通しているなら、呼ぶ側ごとの次の 4 つを足す。`<plugin の skills の絶対 path>` は install 先の `skills` のディレクトリの実体の絶対 path に置き換える。path の区画を `*` にした 1 つの規則にはしない（`*` は空白と `..` を含む任意の文字列に当たり、install 先の外のファイルを `node` で流すコマンドにも当たる）。

```
Bash(node <plugin の skills の絶対 path>/loom/../ledger/scripts/ledger-cli.mjs body *)
Bash(node <plugin の skills の絶対 path>/audit/../ledger/scripts/ledger-cli.mjs body *)
Bash(node <plugin の skills の絶対 path>/design/../ledger/scripts/ledger-cli.mjs body *)
Bash(node <plugin の skills の絶対 path>/retro/../ledger/scripts/ledger-cli.mjs body *)
```

本文を出せない（拒まれた・終了コードが 0 以外）ときは、司令塔は本文を推測で補わずに止まり、出せなかった名前と理由と、呼ぶ側の上の規則を報告する。

### 会話の圧縮の後

`body` で出した playbook の本文は、会話の圧縮で消える。Claude Code では plugin の hook が、圧縮の後に新しく読んだものから上限の字数まで戻す（router の本文は Claude Code が付け直す）。loom の playbook を読んでいない会話には何も戻さない。記録は playbook の名前だけで、plugin のデータの置き場に会話ごとに持つ。仕組みは [router の詳細設計](skills/loom/references/design.md#圧縮の後の規則342) にある。

Codex も plugin の `hooks/hooks.json` を読み、hook は信頼を承認するまで流れない。Codex は文脈に載せる量の上限が Claude Code より小さく、長い本文は途中が欠けうる。loom の hook が Codex で働くかは確かめていない。hook の無い環境、承認していない環境、本文が戻らないか途中で欠けたときは、圧縮の後に router を呼び直し、続きの playbook の本文を `body` で出し直す。

fm-run と goal（goal を使う router を含む）の実行には、Rust 実行体 `formal-method-core` が必要です（plugin ルート基準で導入できます）。

```bash
cargo install --locked --path crates/formal-method-core
```

fm-run の検査（`z3`・`tlc`・`alloy`・`clingo`・`lean`・`isabelle`・`verus`・`lemmascript`）と、goal の引用の照合（`check-evidence`）は、Docker か Apple の [`container`](https://github.com/apple/container) の中で流します。ローカルに入れた検証器は使いません。使う PC ごとに、先に使うものの image を作ってください。

```bash
echo '{"adapter":"z3"}' | formal-method-core prepare-image
echo '{"adapter":"tlc"}' | formal-method-core prepare-image
echo '{"adapter":"alloy"}' | formal-method-core prepare-image
echo '{"adapter":"clingo"}' | formal-method-core prepare-image
echo '{"adapter":"check-evidence"}' | formal-method-core prepare-image
echo '{"adapter":"lean"}' | formal-method-core prepare-image
echo '{"adapter":"isabelle"}' | formal-method-core prepare-image
echo '{"adapter":"verus"}' | formal-method-core prepare-image
echo '{"adapter":"lemmascript"}' | formal-method-core prepare-image
```

| image | 使うとき | 取得 | 要る空き |
|---|---|---|---|
| `z3` | fm-run の `smt-lib` のモデル | 測っていない（image は 22.6 MB） | 約 2 GB |
| `tlc` | fm-run の `tla+` のモデル | 測っていない（image は 44.8 MB） | 約 3 GB |
| `alloy` | fm-run の `alloy` のモデル | 測っていない（image は 61.1 MB） | 約 3 GB |
| `clingo` | fm-run の `asp` のモデル | 測っていない（image は 6.5 MB。ソースから作り、arm64 の Mac で 41 秒） | 約 2 GB |
| `check-evidence` | goal | 約 0.6 GB | 約 6 GB |
| `lean` | fm-run の `lean4` のモデル | 約 0.6 GB（`check-evidence` を作った後は、builder のキャッシュを使う） | 約 13 GB |
| `isabelle` | fm-run の `isabelle-hol` のモデル | 約 1.4 GB | 約 10 GB |
| `verus` | fm-run の `verus` のモデル | 測っていない（Verus の配布物は圧縮で約 40 MB。ほかに Rust の image を取得する） | 約 4 GB |
| `lemmascript` | fm-run の `lemmascript` のモデル | 測っていない（Lean の配布物が約 0.6 GB。ほかに Node の image、npm の依存、Mathlib などのソースを取得する。image は 4.61 GB。Lean のライブラリをソースから作り、4 CPU の amd64 で、Lean の取得を除いて約 12 分） | 約 21 GB |

実行環境は、PATH の `docker`、`container` の順に使います。`LOOM_CONTAINER_RUNTIME` に実行体の絶対パスを入れると、それだけを使います。plugin の更新で材料が変わると、前の image は使われないので作り直してください。

一時ディレクトリ（`TMPDIR`。macOS の既定は `/var/folders` の下）と検査の state dir は、実行環境に共有されている必要があります。`TMPDIR` が共有されていないと、実行の記録を受け取れず、道具は毎回「始まらなかった」になります。state dir が共有されていないと、道具が検査の入力を読めません。Colima は、[公式の設定](https://github.com/abiosoft/colima/blob/main/embedded/defaults/colima.yaml)によると既定でホームの下を共有するので、`TMPDIR` をホームの下の既存のディレクトリに向けてください（実機では確かめていません）。

要求文書・仕様書を書く run には、draft の検査が使う Rust の CLI `crates/prd-graph` が要ります。初回に `skills/draft/scripts/prd-graph` が cargo で作るので、Rust の toolchain（`crates/prd-graph/Cargo.toml` の `rust-version` 以上）と、初回の依存の取得に使う crates.io への接続が要ります。`prd-graph` を流すのは draft の CLI です。CLI を流す環境にネットワークが無いか、plugin root に書けないときは、どちらもできる環境で run の前に次を流してください。binary が crate の source より新しければ、run の中では build しません。

```sh
cargo build --release --locked --manifest-path <plugin root>/crates/prd-graph/Cargo.toml
```

`audit` が使う Rust の CLI `crates/audit-graph` も同じ仕組みです（`candidates` コマンドと、`--graph on` の監査で利用します。`--graph` の既定が `on` なのは `init` だけで、`reframe` で省くと前の値を保ち、`next` は `--graph` を受けず台帳の値を使います）。Rust の toolchain（`crates/audit-graph/Cargo.toml` の `rust-version` 以上）と初回の依存取得に crates.io への接続が要ります。ネットワークが無いか plugin root に書けないときは、どちらもできる環境で run の前に、下のコマンドを流してください。`audit` の本体実行時にバイナリを作れない・実行できない場合は、参照（`context`）を絞らず全量渡しへフォールバックし、出来事 `graph_fallback` に残して監査を続けます（`--graph off` で明示的に無効化もできます）。

```sh
cargo build --release --locked --manifest-path <plugin root>/crates/audit-graph/Cargo.toml
```

`CARGO_TARGET_DIR` を使うときは plugin root への書き込みは要りません。上の `cargo build` の代わりに、ネットワークがあり出力先に書ける環境で、run と同じ plugin root と同じ `CARGO_TARGET_DIR`（絶対パス）のまま次を一度流してください。実行時は `<CARGO_TARGET_DIR>/audit-graph-<hash>/` の下を探し、hash は crate の実パスから決まるので、手で build した binary や別の場所の plugin で作った binary は使われません。

```sh
node <plugin root>/skills/audit/scripts/audit-cli.mjs candidates --target <任意の .md>
```

Workflow を呼ぶスキル（loom の流れの goal・design・test・implement・verify・audit・probe・locate と、それらを使う router）は、native の Workflow が無い Codex では plugin `workflow` の runner を使います。Codex の manifest は依存を宣言できないので、Codex では plugin `workflow` も手で install します（Claude Code は `dependencies` から導入されます）。

詳細なフローは各 `skills/<name>/SKILL.md` を参照してください。

### 実コード直接検証（Verus / LemmaScript）

`fm-run` と `loom:router` は、Rust（`verus`）および TypeScript（`lemmascript` → Lean 4）のソースコードに直接記述した事前・事後条件（`code_contract`）をコンテナ隔離で証明できます（手順の正本: [references/code-contract.md](references/code-contract.md)、設計正本: [verification-split.md](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#実コード直接検証572)）。

- **標準経路（計画承認＋2 段階独立レビュー）**: `implement --annotate-only true` で仕様・具体例・型/事前事後条件の注釈だけを先に作成し、`fm-run` の `pre_plan` 独立レビューと利用者承認（`formal-method-core approve-plan` が `out/approval.json` へ計画指紋付きで記録）を経てから本体を修正します。本体を書くと対象の指紋が変わり前の承認は効かないので、新しい run で `pre_plan` 独立レビューと利用者承認をもう一度経てから証明します（対象が 1 つも変わっていなければ、前の run の続きから証明します）。`formal-method-core run-checks` は未承認の計画を機械的に拒みます。証明後は作成側と異なる 2 系統以上のモデルで `fidelity`・`callsite`（呼び出し元の仕様抜け）を独立確認します。
- **軽量パスとの区別**: 利用者が独立レビューと承認の省略を明示的に許可した場合（依頼の `code_verification.review_policy.lightweight_unreviewed: true`）に限り軽量パスを実行でき、結果および `render` / `loom` 報告で `unreviewed_tool_proof` として独立レビュー済み証明（`independently_reviewed_proof`）と厳格に区別します。
- **CI 組み込みと 4 区分報告**: 固定した goal が求めるときのみ CI 設定へ組み込み、それ以外では独立レビュー通過後の `code_target.ci_command` を報告へ組み込み候補として開示します（計画のみ・証明のみの依頼ではソース本体や CI を変えません）。最終報告（`report.md` および `out/loom/status.json` の `report`）は「数学的に証明できた範囲」「テスト／E2E で確認した範囲」「証明の前提（Assumptions）」「仕様の範囲外（Out of Scope）」の 4 区分を出力します。
- **対応範囲と非対象**: 初期対応は Rust（単一ファイル）と TypeScript（`containers/lemmascript/subset.mjs` が受ける単一ファイルの構文範囲）です。C / C#（Pulse 等）や非対応構文は初期スコープ外で、未対応言語は `unsupported-code-language`（`未実行`）、非対応構文は `unsupported_syntax` として fail-closed に扱います。
- **固定サンプルの通し検証**: 送料計算（境界誤り `>` vs `>=` と、クーポン値引き前金額を渡す呼び出し元抜け）の固定サンプルは `crates/formal-method-core/tests/fixtures/code-verification/` にあります。確かめるのは、承認のゲート・差し戻し・4 区分の集約と、証明の成否です。`callsite` のレビュー結果はテストが固定値で与えるので、レビュアーが呼び出し元抜けを見つけることは確かめません。
  - 偽コンテナ（証明の成否もテストが決める）: plugin ルートで `cargo test --manifest-path crates/formal-method-core/Cargo.toml --test p6_code_verification_e2e`
  - 実コンテナ（検証器が証明の成否を決める）: このリポジトリの直下で `make test-verus`・`make test-lemmascript`（install した plugin の写しには `Makefile` が無い）

### Goal の Lean 検証器

Goal CLI は入力本文の指紋を計算し、引用と本文は正規化して Lean に渡します。Lean は正規化した本文に引用が含まれ、渡された指紋と契約の参照版が一致することを確かめます。Goal CLI は公開直前に入力ファイルを読み直して指紋を照合します。`goal` または Goal を使う router を実行する前に、上の手順で `formal-method-core` を導入し、`check-evidence` の image を作ってください。どちらかが無ければ、goal は直し方を示して `blocked` で止まります。インストール先が読み取り専用の場合は、`cargo install` に `--target-dir <書き込める場所>` を付けてください。image の作成は plugin のディレクトリに書き込みません。

検証器を単独で使うときは、次のように標準入力へ JSON を渡します。

```sh
formal-method-core check-evidence <<'JSON'
{"sources":[{"id":"request","version":"v1","text":"結果を保存する"}],"items":[{"id":"item-1","cites":[{"source":"request","version":"v1","quote":"結果を保存する"}]}]}
JSON
```

検証器が答えれば `answer` に終了コードと出力が入ります。引用を受ければ `exit_code` は 0、`stdout` は `{"ok":true}`、拒めば 1 と、項目 ID・理由を含む JSON です。検証器を使えないか、起動を含めて 5 秒で終わらなければ、`failure` に理由が入ります。

設計や検査を単独で再開するときは、更新済みの Goal で `next` を実行し、契約の照合を済ませてから使ってください。router は設計・検査に進む前にこの確認を行います。

### playbook の目録

`skills/loom/scripts/playbook-catalog.mjs` は、create・fix・review の段と手を版付きの JSON で返します。段ごとに成果の層と照らす先を、手ごとに検査、担うスキル、独立性、書く先を示します。

書く先は次の 3 つに分けて示します。

- `writes.target`: 設計・生成の手が書く成果の層
- `writes.designContracts`: 手 1 が書く設計の契約（黒板からの相対パス）
- `writes.evidence`: 検査の手は指摘の記録（`findings`）、`probe` は確定の行の refs（`settle_refs`）

段の並び、照らす先、検査、担うスキル、流し直す版（`rerunOn`）、`probe` の打ち切りの理由の値（`when`）などは、段の定義（`playbooks.mjs`）と `next` の決め方（`stage-driver.mjs`）から導きます。役割の名前、手の並び、成果の層と証拠をどの手が書くかの割り当て、`probe` の手、最後の段から `reorder_limit` を除く規則、独立性の要求などは、目録が直接書いています。

test と impl の検査の手の `requires` は、その検査が確かめるのに要る証拠です（他の段の手と設計・生成の手は `null`）。検査が読むものと、段が照らす先から導きます。手ごとの値は、外す段（`--skip`）と黒板に在る層（`--have`）で変わるので、`lookup` で確かめてください。

| 値 | 要る証拠 |
|---|---|
| `spec` | 仕様と手の対象だけ |
| `test_design` | テストの設計の契約かテストのファイル |
| `test_run` | テストを流した結果 |

`independence.separateContext` は、設計・生成の担当と別の context で検査することを LLM の検査の手に求める印です。実行者がそうしたかは確かめていません。`method` が `machine` の検査（`machine:repro` を含む）には要求を定めていないので `null` です。独立でなくてよいという判断ではありません。

```sh
node <plugin root>/skills/loom/scripts/playbook-catalog.mjs list
node <plugin root>/skills/loom/scripts/playbook-catalog.mjs lookup --schema 1 --playbook create --stage impl --hand 4
node <plugin root>/skills/loom/scripts/playbook-catalog.mjs lookup --schema 1 --playbook create --skip prd:既存 --skip spec:既存 --have prd --have spec
node <plugin root>/skills/loom/scripts/playbook-catalog.mjs lookup --schema 1 --playbook review --layer impl
# 断られる例: 再現（repro）の基準には test の段が要る（missing_prerequisite、終了コード 1）
node <plugin root>/skills/loom/scripts/playbook-catalog.mjs lookup --schema 1 --playbook create --skip test:無し --criterion repro
```

`lookup` は照会を厳密に扱います。次の場合は `ok: false` と理由のコードを返し、終了コード 1 で終わります。

| コード | 断る照会 |
|---|---|
| `unknown_schema` | 版（`--schema`）の指定が無いか、目録の版と違う |
| `unknown_playbook` | 未知の playbook |
| `stage_not_in_playbook` | playbook に無い段（`--stage`・`--skip`） |
| `undefined_hand` | 段に無い手 |
| `missing_prerequisite` | 照らす先が欠けているか、外せない段を外している |

引数の誤りは `bad_argument` で、終了コード 2 で終わります。次のものが当たります。

- `--layer`・`--have` の未知の層、`--criterion` の未知の種類
- `--skip` の形の誤り（`<stage>:<reason>` でない）、同じ段の重複、空の理由
- review 以外への `--layer`、`--stage` の無い `--hand`
- 未知のコマンド・引数、値の無い引数、`--playbook` の無い照会

限界:

- 目録は説明のためのものです。次の手を決めるのは `next` だけで、目録は経路を変えず、状態を読み書きせず、手を流しません。
- `check` の段には手 4 しかありません。どの検査を足すかは対象の層で決まり、`list` では層ごとに示します（`hand4DerivedByLayer`）。各検査の前提（`needs`、`CHECK_NEEDS`）は示しますが、目録は前提がそろっていると仮定し、実際の run の前提は調べません。
- `machine:goal_coverage` は、外していない最後の段にだけ付きます。
- `probe` は、周の終わりに手段を打ち切るときだけ現れます（`conditionalHands`）。`reorder_limit` は後ろの段の指摘で戻される段の理由なので、並びで最後の段には付きません。
- 生成物の控え（`onPass` の `mark-audited`）は手 3 ではなく、段の合格時に loom-cli が行います。
- Goal の基準の種類による段の保護は、`--criterion <kind>` で渡した種類だけで判定します（段ごとの `requiredForCriteria`）。実際の Goal は読みません。

### 外部から一手ずつ進める

`single-hand` は Goal を確定して `expand-todo` を済ませた run で使います。
`begin` は `next` と同じ判定で現在の一手を選びます。外部の呼び出し元がその手を実行し、`record` で結果を確定します。
どの操作も次の手を起動せず、周を進めません。

次は test の手1を開始する例です。プラグインのルートで `state` を既存の状態ディレクトリに設定してください。

```sh
cli=skills/loom/scripts/loom-cli.mjs
node "$cli" single-hand begin --state "$state" --stage test --hand 1 --subkind design --actor maker-a
# 応答の session を変数 session に設定し、指定された手だけを実行する
node "$cli" single-hand record --state "$state" --session "$session" --actor maker-a
node "$cli" single-hand resume --state "$state" --session "$session"
```

- `--stage`、`--hand`、`--subkind`、`--entry`、`--round` を指定すると、現在の手と違う場合に拒否します。
- `session` は run、手、試行を識別します。開始時の版と担い手は台帳に残ります。呼び出し元は作成者と検証者に別々の実行環境と一貫した `--actor` を割り当ててください。CLI は識別子を比較しますが、本人確認は行いません。
- 同じ `record` を再送しても確定行は一つです。結果の分類と指摘を確定時のまま返します。検査ごとの証拠は通常の `record-hand` と同じ形式です。検査の途中で `--target-files` や `--layer-files` を差し替えることはできません。
- 中断後は `resume` で確認してください。`recorded` は確定済み、`awaiting_record` は子の完了を確認済みで記録待ちです（検査の指摘の書き出しが済んでいなければ、`record` は `mismatch` で拒否します）。`begun` は開始済みで、外部の実行状況を確認する必要があります。開始を再送した場合も `action: resume` は新規の起動指示ではありません。
- `stale` は、入力の版が変わったか、`before` の実行証拠が欠けているか合わない状態です。`resume` の応答に `problems` が無ければ版の変化なので、元の版を復元するか、run を取り消して準備し直します。`problems` があれば実行証拠の問題で、続け方は「[test と impl の段](#test-と-impl-の段)」に示します。`superseded` は、今進める手がこの会話の手ではない状態です。前の手の成果物を変えたことが原因なら、元に戻せば続けられます。通常の `next` か `record-hand` で試行が移ったか確定したことが原因なら、通常の口で進めるか、run を取り消します。通常の `next` や `record-hand` と同じ手を並行して進めないでください。

| class | 意味 |
|---|---|
| `ok` | 開始、再開、または記録に成功 |
| `counterexample` | 対象の検査に重大な指摘がある |
| `question` | 子が質問で停止中。回答後に同じ試行を確認する |
| `stop` | 明示的な取消などによる停止 |
| `infra_error` | ロック競合、台帳の不整合など |
| `refused` | 版の不一致、自己監査、競合など。理由は、エラー終了なら `error`（種類を持つ拒否は `reason` にも）、`resume` が返す版の不一致・試行の交代・`before` の実行証拠の問題なら `state` に示す（実行証拠の問題の内容は `problems`） |

一度に扱えるのは一手です。`begin` が `round_end_pending` を返したら、`next --advance-only` を流してから `begin` し直してください。
`--advance-only` は周の終わりだけを処理し、次の手を開始も確定もせずに `action: advanced` とその位置を返します。`--advance-only` を付けない `next` は次の手まで開始するので、その手を `begin` できなくなります。
最後の段が合格したときは、単体の `next` と同じく最終判定まで行い、停止や完了を返します（完了なら run を終えます）。次が probe の手なら、単体の `next` で開始します。

起動数が上限に達すると `begin` は停止（`stop: limit`）を返しますが、開始済みの手の `resume` と `record` は続けられます。

明示的な取消は `record-hand --cancel` で行います。作成者が記録されていない手の自己監査は判別できないため、対になる検査は拒否します。

#### test と impl の段

impl の設計（`out/design/design.json`）を test の段より先に作っておいても（設計草稿先行）、impl の手 1 で記録した後に手 2 の `design_spec`・`design_trace`・LLM が改めて確かめます。手 4 には test 先行と同じ証拠が要ります。どの手にどの証拠が要るかは目録の `requires` で確かめられます。

草稿のテストの割り当て（`tests`・`pins`・`repros`・`test_uses`）は、後で test の段が作るテストの設計と合っている必要があります。impl の手 1 と手 2 はこの一致を確かめず、合わないまま進むと手 3 の implement の `init` で拒否されます。impl の手 1 を記録する前に、design の `next` を `complete` を返すまで流してください。`complete` を返す前に今のテストの設計と照らし、合わなければ方式設計からやり直します。

- 草稿を作った担い手は、その草稿を確かめる手を担えません（`self_audit`）。
- テストの設計が変わると、それに依存する test の手 4 は `superseded` になり、`next` は手 2 から照らし直します。仕様だけで確かめる impl の手 2 は、テストの設計の変化では失効しません。
- `single-hand record` は `before` の確定時に、該当する周の実行記録とテストの版・ケースを照合します。
- test の段を通した run では、合格した入りと周の `before` を `single-hand record` で確定していなければ、`single-hand` で実装の手 3 を開始も記録もできません（`stale`）。前の周の `before` は数えません。同じ周で確定し直したときは最後の `before` だけを見て、それが通常の `next`・`record-hand` での確定なら数えません。上限の周が手 2 の軽い指摘だけで合格し、手 4 を流していない場合も同じです。合格した段の `before` は `single-hand` では確定し直せないので、通常の `next` と `record-hand` で続けるか、`record-hand --cancel` で run を取り消して準備し直してください。
- 確定した `before` の実行記録は、`resume` と、実装の手 3 の開始時・記録時にも今のテストの設計と照らします（前の周で確定した `before` の `resume` は照らしません）。欠落や不一致があれば `stale` と `problems` を返します。
- 実行記録が欠けたり変わったりした場合は、記録を元に戻せば続けられます。`before` を確定する前なら、verify の `stage-before` と `write-findings --check before` を流し直しても続けられます。戻せなければ、run を取り消して準備し直してください。

限界:

- impl の照らす先（basis）はテストのファイルを含みます。そのため、テストのファイルが変わると、仕様だけで確かめる impl の手 2 も `stale` になります。
- 草稿を実際に誰が書いたかは判別しません。担い手は `--actor` の識別子だけで比べます。

#### PRD と仕様の段

`prd`・`spec` の手 1 と手 3 は、[create.md](skills/loom/references/create.md) の「手 1」「手 3」の手順で triage・flow・settle・draft を個別に流します。一手の間に別の手の手順を流さないでください。

- 手 3 の `record` には `--target-files` と `--layer-files` の両方を渡します（値は [create.md](skills/loom/references/create.md) の「通し」の 4）。`--layer-files` は省いても拒否されませんが、後の段がこの段の文書と照らさずに検査します。
- 手 3 の `record` は、draft がこの段で書いた文書（固定の文書を除く）を全て `--target-files` に含めないと `mismatch` で拒否します。部分修正の周も、手 4 は段の文書の全体を検査します。
- 手 4 の `record` は、draft の版と段が手 3 で結んだものから変わっていれば `stale` で拒否します。監査中に draft を流し直さないでください。
- 段が合格すると、`next --advance-only` が監査した版を `mark-audited` で控えます。続けて `single-hand finalize --state "$state" --stage <prd|spec>` を流してください。控えた版のまま `draft put` と `draft report` を流し、報告の写しを loom の台帳に残します。次の手は開始しません。
- 手 3 を `single-hand record` で記録した段は、`finalize` の前の `begin` を `needs_finalize` で拒否します。次の段の triage・settle・draft の `init` は前の段の裁定と報告を消すので、`begin` の後に流してください。
- 控えた版、段の印、triage の plan、settle の裁定のどれかが変わっていれば、`finalize` は何も保存せずに `stale` で拒否します。最後の段は run が終わった後も、次の `expand-todo` の前まで `finalize` できます。同じ版の再送は記録した結果を返します。
- ロック競合や書き込みの失敗で `draft put`・`draft report` を実行できなければ、`finalize` は `infra_error` を返します。原因を除いて `finalize` を流し直してください。
- 通常の `next` にはこの関門がありません。手 3 を通常の `record-hand` で記録した段も対象外なので、`single-hand` に切り替える前に create.md の「通し」の 6 に従って保存と報告を済ませてください。
- 手 3 を `single-hand record` で記録した段を `finalize` せずに、通常の `next` で次の段の triage・settle・draft の `init` を流すと、その段はもう `finalize` できず、`single-hand` には戻れません。通常の `next` で続けるか、`record-hand --cancel` で run を取り消して準備し直してください。

#### 対応版と移行

`single-hand`（`begin`・`record`・`resume`・`finalize`）と `next --advance-only` は、版の番号を 0.1.7 のまま追加しました。表示が 0.1.7 でも、install した時期によって有無が分かれます。版の番号では判別できないので、`single-hand` を流して確かめてください。「未知のコマンド: single-hand」で拒否されれば、その写しには無いので、通常の口を使ってください。

`next` と `record-hand` だけを使ってきた呼び手は、そのまま続けられます。`single-hand` は別の口で、通常の口の判定と記録を変えません。

`single-hand` へ移るのは、run の始めか、test の段を始める前にしてください。
- prd・spec を通常の口で記録した後に移るなら、先に保存と報告を済ませます（「[PRD と仕様の段](#prd-と仕様の段)」）。
- test の段を通常の口で通した run は移れません。理由と続け方は「[test と impl の段](#test-と-impl-の段)」に示します。
- 段の途中では移らないでください。担い手が記録されていない手は、対になる検査を `self_audit` で拒否します。

| 場面 | 通常の口 | `single-hand` |
|---|---|---|
| 手を始める | `next` が手を返し、開始する | `next --advance-only` で位置を知り、`begin` で開始する |
| 手を確定する | `record-hand` | `record`。作る手と検査の手で `--actor` を分ける |
| 周の終わり | `next` が処理する | `begin` が `round_end_pending` を返したら `next --advance-only` |
| 子の質問 | `next` が `stop: needs_input` と `halted_skill` を返す | `begin`・`resume`・`record` が `class: question` と同じ `halted_skill` を返す |
| 回答の後 | `next` が同じ手を返す。子が complete なら確定して次の手を返す | `record` で同じ手を確定する |
| 文書の段の保存 | prd・spec の段が合格するたびに、次へ進む前に create.md の「通し」の 6（保存・事後報告・`open_tbd` の控え） | 段が合格するたびに `finalize`。忘れて次の手を `begin` すると `needs_finalize` で拒否する（最後の段が合格して run が完了した後は、この拒否は出ない） |
| 手の間の版の変更 | `record-hand` は記録時の版で受ける。`next` は変わった版で手を選び直す（test の手 2 の間に仕様が変わると、手 1 を開き直す） | 開始時の版に結ぶ。`resume`・`record` は `stale`。`begin` は、今決まる手が開始した手と同じなら `stale`、別の手なら `conflict`。元に戻せば同じ手を確定できる |

#### 通常の口との比較の範囲

同じ run を両方の口で同じ固定の応答で流し、指摘・手・周・差し戻し先・証拠・起動数・停止が一致することを確かめています。対象は次のとおりです。
- create: test・impl の段の通し、反例、境界値の欠落、implement の質問の再開、手の間の版の変更と、prd・spec の段の通し（prd の差し戻しを含む）
- fix: analyze の段
- review: check の段

確かめていない範囲:

- 応答は固定です。実モデルの役の判断の質、問いの文の適否、起動数・費用・時間は測っていません。#365 の実モデルでの実測とは別です。
- create の prd から impl までを 1 つの run で続けた場合と、spec の段の差し戻しは、両方の口で比べていません。
- fix は analyze の段まで、review は `--no-exec` の LLM の手だけです。probe の手は `single-hand` が流さないので比べていません。
- 質問は implement の試行上限の問いだけです。flow や triage の検査の直しの上限による `needs_input` は問いを持たないので、どちらの口も質問として返しません。この停止の扱いは比べていません。
- 担い手の分離は `--actor` の識別子の比較だけです。

## 構成

- `hooks/`: 圧縮の後に playbook の本文を戻す hook
- `skills/`: 各スキルの実体（リポジトリ内の `.agents/skills/<name>` がここへの相対シンボリックリンク）
- `references/common-obligations.md`: fm-* の内部スキル共通の義務の正本
- `workflows/`: 名前付き workflow。`<name>-run.js` は各スキルが `loom:<name>-run` で呼ぶ段の制御の script
- `crates/prd-graph/`: `draft` が文書の静的な検査と、既存の文書を改訂する run の影響の範囲に使う Rust の CLI
- `crates/audit-graph/`: `audit` が使う Rust の CLI。`candidates` は要求・仕様・コードの比較候補の抽出に使い、`--graph on` の監査で参照の絞り込みと静的な検出に使う。実行体が無いか source より古ければ実行中に build し、作れなければ絞り込まずに監査を続けて出来事に残す
- `crates/formal-method-core/`: 受付・契約検証・照合・依存グラフ・Z3 並列実行（`run-checks`）・判定集約・報告生成を担う Rust クレート
- `lean/`: 引用元と版を照合する Lean の証明と検証 CLI（`check-evidence` の image の材料）
