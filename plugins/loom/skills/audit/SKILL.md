---
name: audit
description: >
  固定した目標の契約（out/goal/goal.json）に照らして対象（設計・計画・要求・仕様・コード・テストなどのファイル）を観点ごとに網羅的に検査し、
  確かめた指摘（根拠の段と主張の種類つき）と見ていない所（見られなかった単位・判定できなかった意図・全文レビューの未読）を台帳と契約ファイルに残して返す検査専用のスキル。
  呼ぶ側を知らない。全体の段の意図の判定・確認・束ねは問いの束を契約ファイルに書いて loom:probe に委ね、答えを取り込んで確定する。
  目標の契約なしに、要求・仕様・コードの比較候補（矛盾・重複・更新漏れ・DRY 違反の疑い）だけを抽出することもできる（合否は出さない）。
  「この設計・計画を観点ごとに漏れなく検査して」「この実装が固定した目標を満たすか網羅的に検査して」「前回の続きから変わったファイルだけ検査し直して」のように
  検査だけを求められたとき、「要求どうしの重複や仕様の更新漏れの候補を挙げて」のように比較候補の抽出を直接求められたときと、loom が各段の検査を呼ぶときに使うこと
  （Use when auditing files against a fixed goal contract file by file with machine-checked evidence, without fixing them）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、目標の固定と照合（loom:goal）、修正・生成の実行、振り返り（loom:retro）、
  1 体で 1 回で済む小さな確認（比較候補の抽出は対象）、このリポジトリの差分・PR のレビュー（repo-review）。
disable-model-invocation: true
user-invocable: false
---

# Audit

## 目次

- [比較候補だけを調べる](#比較候補だけを調べる)
- [位置づけ](#位置づけ)
- [前提（目標の契約）](#前提目標の契約)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [全体の段（probe を呼ぶ）](#全体の段probe-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 比較候補だけを調べる

要求間の矛盾・重複、仕様の更新漏れ、コードの DRY 違反について、候補の抽出や軽い調査を求められたときは次を使う。網羅検査、合否判定、他の段からの監査依頼には下の通常手順を使い、候補で読む範囲を狭めない。

```bash
node [SKILL_DIR]/scripts/audit-cli.mjs candidates --target <現行.md> --target <現行のコード> [--previous <旧版.md> --previous <旧版のコード> ...]
```

- 同梱の解析器を実行する（release バイナリが無いか source より古いときだけ `cargo build` し、それ以外は直接実行する）。Rust の版は `[SKILL_DIR]/../../crates/audit-graph/Cargo.toml` の `rust-version` 以上。初回は依存の取得に crates.io への接続が要り、build は同梱 crate の `target/`（`CARGO_TARGET_DIR` で変更可）に書き込む。対象のコードは実行しない。各ファイルを別々の引数で渡す。コードとして渡せる拡張子は `[SKILL_DIR]/../../crates/audit-graph/src/extract/code/mod.rs` の `EXTRACTORS` に登録した抽出器のもので、対応外のファイルが 1 つでもあると全体が失敗する。要求と仕様は同じ版の中で ID を一意にする。任意の旧版は、直前の要求と仕様に加え、更新漏れを見たい設計書・README・コード・テストも渡す（変わっていないものも渡す。旧版がないと変わっていないと分からず、更新漏れの候補に出ない）。節はファイルと見出し、コードの定義はファイルと名前で旧版と対応づけるので、旧版は別のディレクトリに同じファイル名（同名のファイルが複数あれば、それより上のディレクトリ名も同じ）で置く。
- 出力は `candidates_only`。各 `pairs` は種類と `sites` のキー 2 個。各位置の `file` は `files` の 0 始まりの番号、行は 1 始まりで両端を含む。候補一覧だけならここで返す。意味の確認も求められたら両端の原文を読み、適用範囲・単位・同じ変更理由を持つかを照合し、根拠を付ける。
- Markdown から読む単位は次の 2 つ。見出しは行頭の `#` 1〜6 個の直後に空白がある行。
  - 項目: 見出しの先頭（項目見出しがない文書では行頭）の PR-AUTH-001・SP-AUTH-001 など。区間は、見出しの項目が次の同じか浅い見出し（`#` の数が同じか少ない見出し）の手前まで、行の項目がその行だけ。現行か旧版の入力に項目見出しがある ID は、一般見出しの下の行頭に出ても定義とせず参照として読む（見出しと行の両方で定義していても重複エラーにならない）。項目見出しが入力にない ID は、参照のつもりの行頭でも定義と読むので、同じ版で 2 回以上行頭に出ると重複として全体がエラーになる。ID の定義の書式（見出しか行か）が旧版と現行で違うと、一般見出しの下にある行の側は参照と読まれ、その項目は比べられないか `unresolved` に出る。
  - 一般見出し節: 設計書や README などの、項目でない見出し。区間は深さを問わず次の見出しの手前まで。中にある行の項目は節の本文に含めない。項目がある文書では、本文がない節と対応表だけの節を索引しない。最初の見出しより前は、対応表と行の項目を除いて読まない。
- code fence の中は見出し・項目・対応表・リンク・数値として読まず、本文としてだけ扱う。
- `pairs` の種類:
  - `prd`: 別ファイルの要求同士の連続 4 文字共有。
  - `trace`: 対応表（要求 ID・仕様項目 ID の列）や、仕様・一般見出し節の本文からの明示参照。`changed_pr_unchanged_sp` は、そのうち旧版と比べ要求だけ変わった組。
  - `doc_link`: ID の参照を伴わない Markdown リンク（`.md` / `#anchor`）。リンク先の範囲の代表 1 つとの組で示す。
  - `bridge`: 文書↔コードの橋。コードの定義の直前のコメントか定義の中（文字列も含む）にある ID、文書内のバッククォートの識別子（中身の全体が ASCII の英数字・`_`・`-`・`.` で、英字を含む 4 文字以上のもの）と同じ名前の定義、文書内のバッククォートのコードファイルパスから張る。パスは、名前だけか `./`・`../` 始まりなら文書のディレクトリから、ほかは文書のディレクトリとその上の各ディレクトリから探し、なければ末尾が一致するファイルが 1 つのときだけ採る。パスの組の相手は、そのファイルの代表の定義 1 つ（最初に索引した定義）。
  - `call`: 呼び出しと、呼び先の単純名が一致する定義の組。型もモジュールも解決しないので、同じ名前の無関係な定義との組も混じる。呼ぶ側は、関数・メソッド・テストと、初期化子で呼ぶ定数。
  - `import`: ファイル間の import / use / mod の依存。取り込んだ名前の定義（同名のメソッドも含む。`import` や `use` による再 export は、スコープを区別せず、そのファイルの同名の取り込みを全て元の定義まで辿る）と、取り込んだ名前を本文に単語として含む全ての定義（文字列やコメントの中も数える）の組で示し、import 文の位置は指さない。取り込み元に名前の定義が見つからないかファイル全体の取り込み（JS/TS の default import も、名前を探さないのでこれに当たる）なら、取り込み元は代表の定義 1 つで示す。取り込む側に名前を含む定義がないとき（デコレーターや属性だけで使う名前など）と、名前を束縛しない取り込み（副作用だけの import、`*`、`mod foo;`）では、取り込む側も代表の定義 1 つで示すので、そこから先の更新漏れは途切れるか、無関係な定義へ続くことがある。どちらかのファイルに索引した定義がなければ組は出ない。Rust の crate の根は、名前の定義も再 export も見つからなければ（glob の再 export やマクロ）組が出ない。
  - `stale_downstream`: `drift_paths` のうち 2-hop 以上の両端。
  - `dry`: 整数リテラル（単純な和・差も含む）を共有する関数・メソッド・テスト。
- `same_file_overlaps` は同一ファイル内で重複する項目・節の組。`requirement_overlaps` は別文書の要求で数量と用語が一致する組。対象・条件・例外が同じかを確かめる。
- `numeric_conflicts` は用語を共有する組や要求から仕様への明示参照で数量が異なる候補。単一の整数の期間は週・日・時間・分・秒・ミリ秒を細かい側の単位にそろえる。`bound_mismatches` は同量の境界表現が違う候補（位置 2 件、各位置の比較語の順）。同一の処理か、相補的な処理かを原文で照合する。
- `principles` は次の 4 原則の検出結果。`certainty` で計測事実（`fact`）と意味確認が必要な候補（`lead`）を区別する。どのルールも、テスト層と判定したコードの定義を対象から除く（`ssot_scattered_value` は、テスト以外のコードにもある値に限り、文書側の位置も示す）。
  - DRY（`lead`）: 関数・メソッドの間の整数の重複 `dry_magic_number`（定数の定義の値と自明値 `0`/`1`/`2` を除く。整数だけの四則の式は式全体の値で数える。ただし、負になる引き算や、JS/TS・Python の割り切れない `/` を含む式は、内側の計算できる式か個々の整数で数え、Rust のマクロの引数の中では個々の整数を数える）、6 文字以上の文字列リテラルの重複 `dry_string_literal`（頻出するものは除き、種類数を `ignored_common_strings` に示す）、正規化 AST 構造の重複 `dry_duplicate_structure`。
  - SSoT（`lead`）: 複数ファイルへの整数の分散 `ssot_scattered_value`、同名定数の重複定義 `ssot_duplicate_const`。
  - KISS（`fact`）: 循環的複雑度 `kiss_complexity`、ネスト深度 `kiss_nesting`（`else if` の連鎖は 1 段）、関数長 `kiss_function_length`、引数数 `kiss_parameter_count`（`self` などのレシーバを除く）の閾値超過。
  - YAGNI（`lead`）: どこからも使われない非公開の関数・メソッド・定数 `yagni_unreferenced`。使われているとみなすのは、名前が自分自身の外で同じファイルに現れる、そのファイルを取り込む（`mod` / `use` / `import`）ファイルに現れる、名前付きで取り込まれる、ほかのファイルから呼び出しかパス（`super::X`、`module._x`）で名指しされる、直前のコメントか定義の中（文字列も含む）にある ID か、文書のバッククォートの識別子で文書と結ばれる、のどれか。Rust では、マクロの書式文字列が捕捉する名前（`"{LIMIT}"`）と、属性に文字列で渡す名前やパス（`#[serde(default = "f")]`）も使用に数える。取り込まれただけ、または文書にパスを書かれただけのファイルの定義と、コメント・通常の文字列・オブジェクトのキー・Rust の構造体と TypeScript の interface のフィールド宣言に現れるだけの名前は、使われているとみなさない。常に除くのは、公開 API（JS/TS は `export` と、トップレベルの `module.exports`・`exports` が出す値の中の定義や、そのインスタンスのクラスも含む）、`main`、トレイトの宣言と実装のメソッド、JS/TS の `constructor` とオブジェクトリテラルのメソッド、名前で指せないもの（`_`・計算名・分割代入）。スコープは解決せず、テストからの利用も数えるので、同名のローカル変数がある定義や、テストだけが使う定義は漏れる。逆に、非公開の基底クラスのメソッドは、`export` した派生クラス経由でしか使われないと誤って出る。
- `structure` は構造・依存グラフの診断結果。どれも候補で、原文を確かめるまで確定としない。`node`・`dependent`・`dependency` は `sites` のキー。
  - `cycles`: 循環依存。`members` は、`scope` が `node` なら `sites` のキー、`file` なら `files` の 0 始まりの番号。文書どうしの相互のリンクや参照も含む。
  - `boundary_violations`: 実装からテストへの依存（`builtin:impl_depends_on_test`）。`candidates` は独自の禁止依存ルールを解析器へ渡さないので、0 件でもほかの層の境界を守っているとは言えない。
  - `cycles` と `boundary_violations` の `certainty` は、`fact` が明示の参照・リンク・`import` だけで成り立つもの、`lead` が `call`（単純名の一致）か `bridge`（ID・識別子・パスのどれから張ったかを区別しない）に頼るもの。`lead` には同じ名前の無関係な定義による誤検出が混じる。`import` は、ファイルの間では常に `fact`（Rust の `mod` 宣言も数えるので、`#[cfg(test)] mod tests;` と `use super::*` の往復も閉路に出る。Python の絶対 import は同名の無関係なファイルに結び付くことがある）。定義の間では、取り込んだ名前の定義が 1 つに決まり、取り込む側にもその名前を含む定義があるときだけ `fact` で、同名の定義が複数あるときと、代表の定義で示すときは `lead`。使う側は本文の単語で決まり、取り込んだ名前がコメント・文字列・同名のメソッドやプロパティとして現れるだけの定義も数えるので、定義の間の `fact` にも誤検出が残る。
  - `bottlenecks`: 変更が波及する層と項目・節・定義の数、結合度による上位の順位。`call` と `bridge` も数える。
  - `file_neighbors`: ファイルごとの、辺を無向に 1〜2 本辿って届くほかのファイル（キーも値も `files` の 0 始まりの番号。届くものが無ければ載らない）。`numeric_conflicts`・`bound_mismatches`・`requirement_overlaps` の両端と、索引した定義の無いファイルへのリンク・`import`、見出しの無いアンカーへのリンクも 1 本に数える。
  - `layer_orphans`: 層の間のつながりの欠落。`spec_without_impl_or_test` は実装にもテストにも届かない仕様項目、`impl_without_doc` は文書と直接は結ばれない公開の実装（呼び先に文書があっても出る。文書がパスだけを書いたファイルでは、代表の定義以外が出る）、`impl_without_test` はテストに届かない公開の実装。
- `drift_paths` は、旧版から変わった項目・節・コードの定義から、参照・リンク・`bridge`・`call`・`import` を辿って届く、変わっていない項目・節・定義とその経路。`bridge` は要求・仕様からはコードへだけ辿り、一般見出し節（設計書・README など）とは双方向に辿る。コードから節に入った後は、その節に依存する文書へだけ進み、節が挙げるほかのコードへは進まない。節がパスを書いたファイルは、どの定義の変更でも節に届く。リンクは、ファイル全体へのものならその全ての節、見出しへのものなら配下の節の変更でも辿る。自分のファイル全体へのリンクは辿らない。名前の定義が見つからない import とファイル全体の取り込みは、取り込み元のどの定義の変更でも辿る。`uncompared_files` は、旧版のどのファイルに当たるか一つに決まらず、節やコードの定義を旧版と比べなかった現行ファイル。旧版に同じ見出しがない節と、同じ名前の定義がないコードも比べない。同名の見出しや定義は出現順で対応づけるので、途中に足すと以降がずれ、別の節と比べる。
- `unindexed_files` は、項目・節・定義を 1 つも索引しなかったファイル（`files` の番号）。ほかのファイルとの関係はほとんど分からない。`skipped_files` は `candidates` では常に空（対応外の拡張子は全体の失敗になる）。
- `unresolved` は入力中に定義がない参照 ID。`unresolved_links` は解決できないリンクの位置と、理由（`file_not_in_targets` は `--target` に渡していないファイルで、実在することもある。`anchor_not_found` は渡したファイルにない見出しで、そのファイルの番号を `target_file` に示す）。
- 頻出する特徴は比較から除き、種類数だけを示す。`prd` の 4 文字は `ignored_common_grams`、`same_file_overlaps`・`numeric_conflicts`・`bound_mismatches`・`requirement_overlaps` の 4 文字は `ignored_common_doc_grams`、識別子は `ignored_common_identifiers`、`dry` の整数は `ignored_common_integers`。
- `indexed` は抽出した項目・一般見出し節・コードの定義（関数・メソッド・テスト・型・定数）の合計数。候補外は未確認。言い換え、暗黙の依存、異なる式、マクロ展開などは漏れ得る。コードでは、どの定義にも属さないトップレベルの文とそのコメント、`export … from`・`require`・動的 import、別名やパッケージ名での JS/TS の import、Rust の `#[path]`、クラスのフィールドの初期化子とデコレーターの中の呼び出し（フィールドに代入した関数の中は読む）を、定義・組・数値などの抽出では読まない。ただし `yagni_unreferenced` は、名前の使用をコメント以外の構文木全体から、公開かどうかをトップレベルの `export` などから判定するので、これらに現れる名前も数える。JS/TS と Python の分割代入は、束縛した名前ごとの定義にならない。Rust の crate は path だけから判断する。最も内側の `src` を根とし、`src/bin` の直下は 1 つずつ別の crate、`src` の外のファイルはそれ自身を根とみなすので、`src` という名前のディレクトリの下に置いたリポジトリの `tests/` などでは解決できない。ほかの crate（自分の library を含む）は、取り込む側のファイルより上のいずれかのディレクトリの直下にあり、ディレクトリ名が crate 名そのままか、crate 名の全ての `_` を `-` にした形のときだけ解決する。`apps/bar` から見た `libs/foo` のように直下にないものや、`Cargo.toml` の `name` だけが一致するものは組が出ない。Python の絶対 import は、上の各ディレクトリとその直下の `src` から探すので、同名の無関係なファイルに結び付くことがある。`from m import n` は、`m` に同名のメソッドがあると submodule `m.n` より先にそれを採る。候補ゼロや解析エラーを「問題なし」とせず、台帳や合格の根拠に使わない。

## 位置づけ

- 対象を直さず、何も生成せず、実行もしない検査専用のスキル。
- 目標の固定と照合は goal が行い、audit は契約の受理条件を下の「前提（目標の契約）」で確認する。
- 意図の判定・確認・束ねの探索グラフは probe が担い、audit は意図の生成規則・問いの束の生成・答えの取り込みと確定だけを持つ。
- 指摘ごとに「主張の種類（`doc_mismatch` / `behavior`）」と「根拠の段（1〜5。audit は実行しないため 1〜3 のみ）」を付ける。振る舞いの主張（`behavior`）で段 3 以下の確定指摘は `unverified: true` として開示し、実行による実証は verify に委ねる。

## 前提（目標の契約）

`init`・`reframe`・`next` は、`out/goal/goal.json` がスキーマに適合し、`unmet` が 0 件で、Goal が完了し、照合済み版が契約版と一致するときに進む（`next` が照合するのは、開いた呼び出しが無いときだけ。あれば照合の前に同じ `args` を返す）。条件を満たさない場合は先に goal の本文を出して（下の「呼ぶ」）照合を済ませる。

## 手順

CLI は `node [SKILL_DIR]/scripts/audit-cli.mjs`（以下 `CLI`）。出力は JSON。

1. 台帳を作る（既にあり、段や枠を差し替えるなら `reframe`、続きなら 2 へ）。

   ```bash
   CLI init --state <stateDir> --target <file> [--target <file> ...] \
     [--context <file> ...] [--repo <dir>] [--lenses lenses.json] [--roles roles.json] \
     [--seeds seeds.json] [--max-cycles N] [--max-agents-total N] [--phase <段>] [--link <正規表現>] [--graph on|off]
   ```

   `--lenses` は観点の束 `{ "lenses": [{ id, name, procedure }], "rules": { "layers": [...], "text": "..." } }`（`rules` は任意。観点の配列だけの形は拒む）。`rules.layers` は指摘に付けてよい層（`--stage-hand` では、そのうち手の対象のある層だけ。ファイルの段では、さらに担当のファイルを対象に持つ層だけ。[使える層](references/design.md#観点の束--lenses)）、`rules.text` は束の全ての読み手に渡す共通の規則。文書（要求文書・仕様書）を監査する固定の観点は [references/doc-lenses.json](references/doc-lenses.json) で、そのまま `--lenses` に渡す（[文書の観点](references/design.md#文書の観点)）。

   枠を差し替えるときは `reframe` を使う（同じ段で `frame_sig` が同じなら `kept: true` で読みを持ち越す。`--lenses` を省けば観点と規則を保つ）。

   ```bash
   CLI reframe --state <stateDir> --phase <段> --target <file> [--target <file> ...] \
     [--context <file> ...] [--repo <dir>] [--lenses lenses.json] [--link <正規表現>] [--graph on|off]
   ```

   `--graph`（`init` の既定は `on`。`reframe` で省けば前の指定を保つ）は同梱の `crates/audit-graph` を使って単位ごとの参照（`context`）を 1〜2 hop の近傍へ絞り込み、静的な検出結果を `file` 段の `hints` と `probe` の照合意図へ渡す（対象ファイル自体は削らず全件読む。解析失敗時は自動で全量 `context` にフォールバックし、`graph_fallback` として出来事に残す）。`--graph off` で無効化できる。

   loom の段の手（手 2・4 の LLM）から呼ぶときは、手の返り値の `audit.phase` を `--phase` に、`audit.stage_hand` を JSON で `--stage-hand` に渡す。`next` が `complete` で止まったら `CLI write-findings --state <stateDir> --stage <stage> --run <n> --entry <n> --round <n> --hand <2|4>` で、合格を止める反例を段の記録に、残り（追加の提案と、前の決定を新しい根拠なしに逆にする指摘を含む）を follow-up の記録に書く（`complete` の前は拒む。[段の手](references/design.md#段の手p2c)）。

2. `CLI next --state <stateDir>` を流す。
   - `stop` があれば「止まったとき」へ。
   - `step` が `plan`・`unit_verify`・`full_review`・`file` なら、下の「Workflow を呼ぶ」で `args` を 1 回流し、返り値を JSON ファイルに保存して `CLI ingest --state <stateDir> --call <call_id> --result <file>` を流す。
   - `step` が `probe` なら、下の「全体の段（probe を呼ぶ）」を実行する。
3. 2 に戻る。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が `stateDir` に結果のファイルを書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:audit-run",
  args: <next の出力の args をそのまま>
})
```

args を書き換えない。役は `claim`・`query`・`submit` で台帳と直接読み書きし、計画役は原則の本文を `principle` で読む。返り値は `callId`・起動の記録・token だけで、`ingest` が `callId` と起動の記録を台帳と照合する。

計画役には原則の索引（`principle_index`、「いつ使うか」の 1 行）が query で渡る。計画役は当てはまる原則の本文を `principle` で読み、読んだ原則だけを観点の `seeds` に挙げる（命令行・規則・拒否の条件は [原則の索引と観点の種](references/design.md#原則の索引と観点の種333) が正本）。

## 全体の段（probe を呼ぶ）

`next` が `{ step: 'probe', bundle_id, query_file, answer_file }` を返したら、`out/audit/<query_file>` を引数として probe の本文を出して（下の「呼ぶ」）従う。probe が `out/probe/<answer_file>` を書いたら、次の `CLI next --state <stateDir>` が自動で取り込む（明示的に取り込むなら `CLI import-probe --state <stateDir>`）。開いた名寄せ（`alias`）があるときは名寄せの束を先に流し、名寄せが閉じてから残りの意図と束ねの束を流す。

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| complete | 確かめた指摘（`claim_kind`・`evidence_level`・`unverified` つき）、参考、見られなかった単位（`skip`）、全文レビュー未読（`full_review.unread`）、判定できなかった意図（`undecided`）、群（`groups`） | 対象が変わったら同じ台帳で `next` |
| needs_input | `reasons` と `questions`（計画の質問・計画欠陥 `P<n>`・`target_gaps`・試行上限 `attempts:plan` / `attempts:unit_verify`・上の層の指摘/群・検証不能の指摘） | `CLI answer --state <stateDir> --id <id> --text "..."` を流して `next` |
| limit | 上限（`max_cycles` または `max_agents_total`）とここまでの結果 | `CLI config --state <stateDir> --max-cycles N` / `--max-agents-total N` の後で `next` |
| blocked | `cause`（`input`・`target`・`failure`）と理由 | 原因を直して `next` |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加できる。

## 出力

- `out/audit/status-<label>.json`（`KIND.AUDIT_STATUS`。`<label>` は `--phase`、未指定なら `default`）
- `out/audit/phase.json`（`KIND.AUDIT_PHASE`）
- `out/audit/probe-query-<bundle_id>.json`（`KIND.PROBE_QUERY`）
- `CLI trace --state <stateDir>` の標準出力: 手・呼び出し・起動の識別と呼び出しごとの消費の記録（本文を持たない。形は `references/design.md` の「呼び出しの記録」）

## 役とモデル

役（`planner`・`unit_verifier`・`full_reviewer`・`file_reader`）のモデルと effort とその理由は `scripts/roles.json` が正本で、`init --roles <file>` で上書きできる。

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。

| 呼ぶ | 条件 |
|---|---|
| `goal` | 「前提（目標の契約）」の受理条件を満たさないとき |
| `probe` | `next` が `step: 'probe'` を返したとき |

## 参照

- [references/design.md](references/design.md): 詳細設計（台帳・CLI・波・probe 契約・根拠の 5 段階と主張の種類・完了の条件）。
