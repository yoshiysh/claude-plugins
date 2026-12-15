# loom P2: 共通の段の driver と `test`・`impl` の段

[loom: 共通の段と黒板で作り直す](loom-playbook.md)（以下「設計文書」）の P2 の詳細設計。正本は設計文書と、ledger の [段・層・todo・指摘（P1）](../../plugins/loom/skills/ledger/references/api.md#段層todo指摘p1)（以下「P1」）で、ここには写さず節で指す。食い違う所は [設計文書から変えた点](#設計文書から変えた点) に挙げる。

用語は設計文書と同じにする。

- **playbook**: 段の並び。
- **段**: 1 つの生成物を合格まで回す単位。
- **手**: 段の中の 1 設計・2 設計レビュー・3 生成・4 検証。
- **周**: 手 1 から始まり、手 2 か手 4 で指摘が出たとき、または合格したときに終わる。
- **呼び出し**: driver が手の 1 つの部分を子のスキルへ頼む 1 回。部分は、設計・1 つの機械検査・LLM の検査・再現・記録・生成のどれか。

## 目次
- [範囲](#範囲)
- [3 つの規則](#3-つの規則)
- [手の表](#手の表)
- [data: 段と playbook](#data-段と-playbook)
- [run を始める: 入力の固定と todo の展開](#run-を始める-入力の固定と-todo-の展開)
- [子のスキルの入力](#子のスキルの入力)
- [指摘の記録](#指摘の記録)
- [段の driver](#段の-driver)
- [mode の流れとの両立](#mode-の流れとの両立)
- [テストの計画](#テストの計画)
- [設計文書から変えた点](#設計文書から変えた点)
- [利用者の判断が要る点](#利用者の判断が要る点)

## 範囲

P2 を終えると、`create` の playbook を `prd`・`spec` を外して `test` → `impl` で実際に回せる。照らす先の仕様は、黒板に載せた既存の仕様のファイルにする。

| 入れる | 入れない（入れる P） |
|---|---|
| 段と playbook の data と、その形の検査 | router が playbook を選ぶ入口（P3）。P2 の入口は CLI の `expand` に playbook を名指しで渡す |
| run の入力の固定と todo の展開、todo の機械検査 | todo の並べ直し（P3） |
| ケースをテストの設計へ移すこと、design の `covers` を仕様の ID にすること | `analyze`・`prd`・`spec`・`check` の段の手（P4〜P6） |
| 指摘の記録の書き手（ledger の書く口、test・design・verify・audit） | 既存の対象で症状が起きるかを確かめること（`analyze` の段、P6）。P2 は、層 `goal` の指摘が来たときに返す側だけを持つ |
| 段の driver と、利用者へ返す 2 つの経路 | 完了の照合（P3）。run の終わりに retro を呼ぶこと（P8） |

mode の流れは P7 まで残り、P2 では段の流れと並ぶ。

## 3 つの規則

driver の全ての判定は、次の 3 つから導く。

### 1. 部分が終わったかは、呼び出しの id で決める

- **id を振る。** driver は `call` を返すたびに id を振り、`LOOM_RUN.calls` に `{ id, stage, entry, round, hand, part, check?, sig }` を足してから返す。
  - id は黒板の中で一意の `c<連番>`。番号は前の run の `calls` から続けて振る（run-2 の最初は run-1 の最大の次）。子の台帳は run をまたいで残るので、run ごとに振り直すと、前の run の子の status の `loom_call` と取り違えるため。
  - id の形の判定（`CALL_ID`）と、部分の表（`PART_HANDS`・`PART_METHOD`）は ledger の pure に 1 つずつ置き、driver と子のスキルが import する。
  - `sig` は、その時の照らすものの指紋（[照らすものの指紋](#照らすものの指紋)）。
- **id を残す。** 子は id を `--loom-call` で受け、次のどちらかに残す。
  - 指摘の記録の欄 `call`（P1 の `FINDINGS_SCHEMA` に足す）
  - 子の status の `loom_call`（status の共通の欄に足す）
- **終わったかの判定。** 次のときに、その部分が終わったとする。
  - 記録を書く部分（機械検査・記録）: `call` が今の呼び出しの id の記録が在る。
  - 子を動かす部分（設計・LLM・再現・生成）: 子の status が complete で、`loom_call` が今の呼び出しの id。
- **前の id の complete。** 前の id の complete は、まだ流していない呼び出しとみなし、同じ `call` を返す。生成物の版から後で推し量ることはしない。
- **呼び直し。** 手 2・4 の部分が全て終わった時、その手の部分の呼び出し（最後に初めから返し直した後のもの）の `sig` のどれかが今の照らすものの指紋と違えば、検査の後に対象が変わったことになる。そのときは、その手の部分を初めから新しい id で返し直す。周は進めない。
  - 最後の呼び出しの `sig` だけと比べると、手の途中（前の部分の後、最後の部分を返す前）の変化を見落とす。前の部分は変わる前の対象を照らしたので、手の全ての部分が同じ対象を照らしたことにならないため。

### 2. 止まり方は 2 つだけ

| 止まり方 | いつ | `end` | run |
|---|---|---|---|
| 答えて続く問い（`stop: 'needs_input'`） | 子が `needs_input` で止まった（design の価値の問い・`undecided`、verify の数値の判断不能など） | 書かない | 続く。利用者が子の CLI の `answer`・`dismiss` で答える（答えは子の台帳＝黒板に残り、goal は変えない）と、同じ呼び出しが続く |
| 終わる返し（`stop: 'return'`） | 下の [理由の表](#終わる返しの理由) のどれか | 必ず書く | 終わる |

全ての項目が `passed` か `skipped` になったときも、`end`（`kind: 'complete'`）を書いて `stop: 'complete'` を返す。

終わる返しの後に利用者が選べることは 2 つ。
- 同じ黒板で新しい run を始める（`expand` を流し直し、`run-<n+1>`・`todo-<n+1>` を書く。playbook を選び直せる）。
- goal を直して、新しい黒板で始める。

### 3. 引用と path は、書き手が自分の path の空間で照らす

- **driver が渡すもの。** driver は LLM の部分の呼び出しごとに、層ごとの対象（`--layer-target <層>=<表記>`）を args で渡す。
- **書き手が照らすもの。** audit は、受けた対象を自分で解いて読み、引用を `quoteProblem`（ledger の `canon.mjs`）で照らす。記録の `path` には、受けた表記をそのまま書く。
- **driver が照らすもの。** driver は、記録の `path` が、その指摘の層に自分が渡した表記の集合に入るかだけを照らす。全ての層の LLM の指摘に当て、例外を置かない。入らなければ終わる返し 2（`bad_record`）。
- **`contract:` の本文。** `contract:` の表記の引用は、ledger が契約のファイルを書くときと同じ直列化の本文で照らす。直列化の関数（`contractText(data)`）を ledger の pure に 1 つ置き、`writeContract` と audit の両方が使う。照らす側と書く側の本文が食い違わないため。

| 表記 | 指すもの | 解き方 |
|---|---|---|
| repo からの相対 path | repo のファイル | `LOOM_RUN.repo` で解く |
| `attached:<種類>:<名前>` | 黒板の契約の添付（`DESIGN` の `files`） | `readAttached` で解く |
| `contract:<種類>` | 黒板の契約のファイルそのもの（`TEST_DESIGN`・`GOAL`） | 種類の置き場で解く |

## 手の表

driver の正本はこの表で、ほかの節はここから導く。

記号は次のとおり。
- `S`: `--state <stateDir>`
- `C`: `--loom-call <id>`
- `G`: `--stage <段>`
- `T`: LLM の部分に渡す層ごとの対象（`--layer-target`）

「始め」は呼び出しを始める子のコマンドで、その後は子の `next` を、子が止まるまで子の手順のとおりに回す。

子の台帳の扱いは次のとおり。
- test・design・implement は、台帳が無ければ `init`、あれば `restart`。
- verify は、台帳が無ければ `init`、あれば表のコマンド（`before`・`full`・`repro`）。
- audit は、台帳（phase によらず 1 つ）が無ければ `init`、あれば `reframe`。

### `test` の段

| 手 | 部分 | 始め（子のコマンド） | 終わり（[規則 1](#1-部分が終わったかは呼び出しの-id-で決める)） |
|---|---|---|---|
| 1 | 設計 | `test init S --repo <repo> --spec <仕様> G C` か `test restart S --step plan G C` | test の status |
| 2 | 機械 `cases` | `test check S G C` | 記録 |
| 2 | LLM | `audit init`・`reframe`、`S --phase test-h2 G C T`。`T` は `test=contract:TEST_DESIGN`、`spec=<仕様>`、`goal=contract:GOAL` | audit の status |
| 2 | 記録 | `audit record S --phase test-h2 G C` | 記録 |
| 3 | 生成 | `test restart S --step write C` | test の status |
| 4 | 機械 `before` | `verify init S --repo <repo> --mode before <run の check・test・measure> G C` か `verify before S G C` | 記録 |
| 4 | 機械 `ids` | `test check S G C` | 記録 |
| 4 | LLM | `audit init`・`reframe`、`S --phase test-h4 G C T`。`T` は `test=<TEST_DESIGN の全ての path>`・`test=contract:TEST_DESIGN`、`spec=<仕様>`、`goal=contract:GOAL` | audit の status |
| 4 | 記録 | `audit record S --phase test-h4 G C` | 記録 |

### `impl` の段

| 手 | 部分 | 始め（子のコマンド） | 終わり |
|---|---|---|---|
| 1 | 設計 | `design init S --repo <repo> --spec <仕様> G C` か `design restart S G C` | design の status |
| 2 | 機械 `units` | `design check S G C` | 記録 |
| 2 | LLM | `audit init`・`reframe`、`S --phase impl-h2 G C T`。`T` は `design=attached:DESIGN:<files の各名前>`、`spec=<仕様>`、`test=contract:TEST_DESIGN`、`goal=contract:GOAL` | audit の status |
| 2 | 記録 | `audit record S --phase impl-h2 G C` | 記録 |
| 3 | 生成 | `implement init S --repo <repo> C` か `implement restart S C` | implement の status |
| 4 | 機械 `full` | `verify full S G C` | 記録 |
| 4 | LLM | `audit init`・`reframe`、`S --phase impl-h4 G C T`。`T` は `impl=<IMPLEMENT_STATUS の全ての path>`、`spec=<仕様>`、`test=<TEST_DESIGN の全ての path>`、`design=attached:DESIGN:<…>`、`goal=contract:GOAL` | audit の status |
| 4 | 再現 `repro` | `verify repro S --phase impl-h4 C`（流す条件は下） | verify の status |
| 4 | 記録 | `audit record S --phase impl-h4 G C` | 記録 |

### 手の中の順と周の終わり

**手 2・4 の順。** 表の上から下へ返す。
- 機械の部分は全て流す。1 つの機械検査の失敗で隠れる別の失敗を、同じ周で出すため。
- 機械の記録に指摘が 1 つでもあれば、その手の LLM・再現・記録を返さずに周を終える（設計文書「機械が先」）。

**再現を流す条件。** `classifyFindings(audit の status, verify の status, run, 鍵).needsRepro` が空でないとき、再現を返す。鍵はその手の段・入り・周・手。
- この関数は今の loom の関数で、ledger の pure の類へ移して共有する。再現の結果は `reproResults` で選ぶ（[共通の部品](#子のスキルの入力)）。
- `needsRepro` は、根拠の段が 4 未満で再現の結果が無い振る舞いの指摘。
- 再現は 1 つの手に 1 回だけ返す。それが complete した後に残る `needsRepro` は記録に入れず、未実証として開示する（[開示](#開示) の 2）。新しい上限は足さない（設計文書「変わるもの」15）。
- 再現の部分は `impl` の手 4 だけに置く（設計文書の検証の表で、振る舞いの指摘の再現は実装の検証にだけある）。

**記録に入れる指摘。** `audit record` が記録に入れるのは、同じ関数の `required` だけ。
- `unverified` と `refuted` は記録に入れない。開示は [開示](#開示) から導く。
- 再現の部分を持たない手では、再現の結果が無いので、振る舞いの指摘は根拠の段 4 以上のときだけ `required` に入る。

**生成しない周。** 手 2 の記録に今の段の層の指摘が出た周では、手 3 を返さない（設計文書「設計に欠陥がある周では生成しない」）。

## data: 段と playbook

置き場は `plugins/loom/skills/loom/scripts/playbook-data.mjs`。値は入れ子まで凍結する。

ledger から import し、写さないもの:
- 段・層・`LAYER_STAGE`: `STAGE_IDS`・`LAYER_IDS`・`LAYER_STAGE`
- 基準の種類: `CRITERION_KINDS`
- 書き手ごとの `check` の名前: 登録簿から導いた `FINDING_CHECKS`（ledger の pure に足す。`{ 種類: [check] }`）

`STAGES` は上の手の表を data にしたもの。段ごとに次の欄を持つ。

| 欄 | 中身 |
|---|---|
| `targets` | 照らす先の層。`test` は `['spec']`、`impl` は `['spec', 'test']` |
| `parts` | `[{ hand, part, skill, check?, layers? }]`。`part` は `design`・`machine`・`llm`・`repro`・`record`・`generate`。`layers` は LLM の部分に渡す対象の層 |
| `requires` | その段を外させない基準の種類。`test`・`impl` はどちらも `['repro', 'numeric', 'invariant']` |
| `inputs` | その段を外さないときに要る `expand` の入力。`[{ flag, when? }]`。`flag` は `INPUT_FLAGS` のどれか、`when` は `CRITERION_KINDS` の鍵で、goal にその種類の基準があるときだけ要る。`test` は `[{ flag: 'test' }]`、`impl` は `[{ flag: 'measure', when: 'numeric' }]`、ほかの段は `[]` |

- `analyze`・`prd`・`spec`・`check` は `parts: null`。
- `INPUT_FLAGS` は `expand` の入力の全て（`repo`・`spec`・`check`・`test`・`measure`）を持つ（[前の run と入力を比べる](#run-を始める-入力の固定と-todo-の展開)）。`inputs` は、そのうち段を外さないときだけ要るものを引く。`repo` は常に要り、`spec` が要るかは todo の T2 が照らすので、どの段の `inputs` にも置かない。
- `PLAYBOOKS` は設計文書の表と同じ 3 つ（`create`・`fix`・`review`）で、項は `{ id, stages, when }`。

`dataProblems(STAGES, PLAYBOOKS)` は純関数で、テストで空になることを照らす。一覧に data を足すときの検査になる。

- 段の id が `STAGE_IDS` に在って重ならない。`STAGES` は `STAGE_IDS` の全てを持つ。
- `targets`・`layers` は `LAYER_IDS` に在る。`requires` は `CRITERION_KINDS` の鍵に在る。
- `check` は `FINDING_CHECKS` のどれかの種類の名前に在る。手 2・4 の部分は、機械 → LLM → 再現 → 記録の順に並ぶ。
- `inputs` の `flag` は `INPUT_FLAGS` に、`when` は `CRITERION_KINDS` の鍵に在る。
- playbook の `stages` は `STAGES` に在り、`check` を除いて `STAGE_RANK` の昇順に並ぶ。`id` は重ならない。

## run を始める: 入力の固定と todo の展開

```
expand --state <stateDir> --playbook <id> --repo <repo>
       [--spec <path> ...] [--skip <段>=<理由> ...]
       [--check '<argv の JSON>' ...] [--test '<argv の JSON>'] [--measure <file>]
```

この節の「前の run」は、todo を持つ最後の run。todo の無い run（前の `expand` が途中で落ちたもの）では `step` が流れておらず、どの子もその入力を受けていないので、前の run にしない（下の「番号と書く順」の書き直しで置き換わる）。

**始めてよい黒板。** 次の 4 つを満たすときだけ始める。
- goal の契約が照合済み（ledger の `goalVerified`）。
- mode の台帳が無い。
- 前の run が無いか、`end` を持つ。
- 前の run があれば、入力が前の run の `LOOM_RUN` と同じ（下の「前の run と入力を比べる」）。

**前の run と入力を比べる。** 子の台帳は run をまたいで残り、`init` の時の入力を持ち続ける（`restart`・`before`・`full` は読み直さない）。入力を変えた run を許すと、子は古い入力で動くため。
- 比べる入力は、spec の path の集合・`repo`・`check`・`test`・`measure`。`measure` は写した定義の中身で比べる（path は run ごとに変わる）。
  - 比べるのは `LOOM_RUN` に書く値どうしで、子が受けるのもその値。`repo` は realpath、spec の path はその `repo` からの相対 path にしてから比べる（symlink や末尾の `/` だけが違う表記は、子が読むファイルが同じなので同じ入力）。
  - 集合として比べるのは spec の path だけ。`check` は argv の列として順も比べる（verify はその順に流し、子の台帳は `init` の時の順を持つ）。
  - todo を持つ run が無ければ比べない。
- 比べる集合は data の `INPUT_FLAGS` から導き、ここや CLI に並べ直さない。そのため `INPUT_FLAGS` は `expand` の入力の全て（`repo`・`spec`・`check`・`test`・`measure`）を持つ。段の `inputs` は、そのうち段が要るものを引く。
- 違えば、どのファイルも書く前に拒む（終了コード 2）。`problems` に違う欄を全て挙げる。
- 同じなら、残っている子の台帳をそのまま続けて使う。

**番号と書く順。**
- 番号は前の run の次。ただし、`LOOM_RUN` があって同じ番号の todo が無い（前の `expand` が途中で落ちた）ときは、同じ番号で両方を書き直す。
- 書く順は、判断ログ（外した段の行）→ `LOOM_RUN` → todo。どこで落ちても、run が外した段の行を欠いて始まらないため。
  - 書き直しのときは、同じ run の番号と段の行が判断ログに既にあれば書かず、無い行だけを書く。同じ行を重ねない。
  - 開示の 1 は todo の `skipped` から導くので、書き直しで `--skip` を変えて残った行は、開示に出ない。

### 入力の契約（`LOOM_RUN`）

`out/loom/run-<n>.json`。loom だけが書く。`nameOf`・`sequence` は todo と同じ形で登録する。

| 欄 | 中身 | 書く時点 |
|---|---|---|
| `schema`・`run` | 1、ファイル名の番号 | `expand` |
| `repo` | 対象の repo の絶対 path | `expand` |
| `goal_version` | goal の `version` | `expand` |
| `refs` | `[{ layer, path, hash }]`。黒板に載せた既存の生成物（P2 では `spec` だけ）。`path` は repo からの相対、`hash` は中身の sha の 16 桁 | `expand` |
| `checks`・`test`・`measure` | verify に渡す argv と測定の定義（今の mode の `init` と同じ形） | `expand` |
| `calls` | 呼び出しの列（[規則 1](#1-部分が終わったかは呼び出しの-id-で決める)）。追記だけ | driver |
| `frames` | `{ "<段>#<入り>": { checks, sig } }`（[枠の固定](#枠の固定)） | driver |
| `end` | `null` か `{ kind, reason }`。終わった時の呼び出しは `calls` の最後の項から導く | driver。1 回 |

- `--spec` は repo の中の通常のファイルで、`SP-` の ID を 1 つ以上持つ。
- `--test`・`--measure` が要るかは、外さない段の data の `inputs` から導く（`--test` は `test` の段を外さないとき、`--measure` は goal に `numeric` の基準があり `impl` を外さないとき）。
- 測定の定義は `expand` が 1 回だけ `out/loom/measure-<n>.json` に写し、`LOOM_RUN.measure` はその path を持つ。`step` の `snap` は読むだけで、黒板に書かない。`snap` は核に渡す読みの値で、書くのは [手の進め方](#手の進め方) の 5 だけにするため。

### todo の展開

`--skip` の無い段を `pending`、ある段を `skipped`（`reason` は渡した理由）にして、playbook の段の順に並べる。外す判断は呼ぶ側（司令塔）が goal に照らして行い、loom は機械検査で照らすだけにする。

`todoProblems(todo, playbook, goal, refs)` は純関数。1 つでも外れたら、どちらのファイルも書かずに拒む（終了コード 2、問題の全てを `problems` で返す）。外した段は、ledger の判断ログの口 `log`（台帳を作らずに 1 行を書く）で、段ごとに 1 行を書く。`tests/loom-retro-prevent.test.mjs` が loom の `H.log` を禁じているのは mode の流れの前提なので、その照合の対象を mode の流れのコードに絞る。

| # | 条件 | 拒む例 |
|---|---|---|
| T1 | 項目が playbook の段と同じ順で、全ての段がある。`skipped` は `reason` を持つ | `create` の todo に `impl` が無い |
| T2 | 外さない段の照らす先の層ごとに、その層を作る段が前に在って外していないか、`refs` にその層がある | `prd`・`spec` を外し、`--spec` を渡さない |
| T3 | goal の基準の `kind` が要る段を外していない | goal に `repro` の基準があるのに `test` を外す |

## 子のスキルの入力

ケースを実装の設計からテストの設計へ移し（設計文書「変わるもの」17）、`test` の段を `impl` の段より先に回せるようにする。

### テストの設計（`TEST_DESIGN`）

`out/test/test-design.json`（平らな置き場）。test のスキルが書く。書く役は新しい `test_designer`（Workflow `test-run` に足す）。人と audit は、この JSON をそのまま読む（写しの文書は作らない）。

| 欄 | 中身 |
|---|---|
| `schema`・`version` | 1。`version` は `files` と `spec` の canon の sha の 16 桁 |
| `goal_version` | 読んだ goal の版 |
| `spec` | `[{ path, hash }]`。書いた時の仕様 |
| `files` | 下の表の項の配列 |

`files` の項:

| 欄 | 中身 |
|---|---|
| `id` | `/^TF\d+$/` |
| `path` | テストのファイル |
| `role` | `'case'`・`'pin'`・`'repro'` のどれか |
| `criteria` | goal の基準の id の配列 |
| `cases` | `[{ id: '<ファイルの id>C<n>'（例 `TF1C2`）, covers: [SP の ID], condition, expect }]` |

- `pin` は振る舞い不変（`invariant`）の基準を固定するファイル、`repro` は再現（`repro`）の基準を固定するファイル。今の design の単位の `pins`・`repros` を、ここへ移す。期待値の決め方は今の test の文面のまま。
- 役は、テストの名前か本文に、ケースの `covers` の SP の ID を書く（手 4 の `ids` が照らす。2026-12-15 の利用者の決定）。

### 子の入力の前提

分かれ目は `TEST_DESIGN` の在る無しと CLI の引数（`--spec`・`--stage`）だけで、段の名前と比べない（INV-3(c)）。

| スキル | `TEST_DESIGN` があり `DESIGN` が無い | `TEST_DESIGN` と `DESIGN` がある | `TEST_DESIGN` が無い（mode） |
|---|---|---|---|
| test `init` | `--spec` で受け、`DESIGN` を求めない | 同左 | 今のまま（`DESIGN` が無ければ拒む） |
| test の単位 | `TEST_DESIGN.files`。単位の id はファイルの id。`design_hash` はファイルの項の canon の sha の 16 桁（`TEST_DESIGN.version` と同じ式）。`design_version` は `TEST_DESIGN.version` | 同左 | `DESIGN` の code の単位 |
| test `test_writer` の inputs | `unit` はファイルの項、`design` は `TEST_DESIGN` | 同左 | 今のまま |
| design `init` | — | `--spec` で受ける。`covers` は SP の ID。単位の `tests` が `TEST_DESIGN.files` の path を受け持つ。`cases`・`pins`・`repros` は書かない | 今のまま |
| implement | — | 単位の `tests` の全ての path が `TEST_STATUS` に指紋を持てば、テストが揃った | 今の `tests_for === design_hash` |
| verify `syncState` | `units` は空。`all_owned` は `TEST_DESIGN` の path。`pins`・`repros` は `role` から取る | `units` は `DESIGN`。`all_owned` は `DESIGN` の paths と `TEST_DESIGN` の path。`pins`・`repros` は `role` から取る | 今のまま |
| `impl_key` | `null` | `implKey({ design_version, files: implFiles(design, testDesign) })` | 同左の関数 `implKey`。`files` は今の `all_owned`（`implFiles` を通さない） |

- **`implKey` の置き場。** `implKey` と、そのファイルの集合を返す `implFiles` は ledger の pure の関数で、verify（今の `implKeyOf`）と loom の両方がこれを呼ぶ（[共通の部品](#子のスキルの入力)）。
  - mode の流れの verify は `implFiles` を呼ばず、今の `all_owned`（単位の `paths`・`tests`・`test_uses`）で `implKey` を作る。mode の `impl_key` を変えないためで、mode の loom は verify の `impl_key` と同じ値を自分で導かない（比べるのは verify の status の中の `key` どうし）ので、共通の部品の規則に当たらない。
- **固定・再現のファイルの判定。** ledger の `pinSets`・`reproSets` に `TEST_DESIGN` の形を受けさせ、1 か所に置く。
- **`restart`。** test・design・implement に足すコマンド。子の止まりを外し、`--loom-call` を status に書き、黒板の契約から同期し直す。
  - 台帳が無ければ拒む（終了コード 2、何も書かない）。`restart` は在る台帳を同期し直すコマンドで、台帳を作るのに要る `init` の入力（`--repo`・`--spec`）を受けないため。driver は台帳が無ければ `init` を返す（[手の表](#手の表)）。
  - test の `--step plan|write` は、テストの設計とテストの執筆のどちらを始めるかを決める。
- **`--stage`。** `init`・`restart` のどちらでも受ける。受けると `openFindings(todo, records, 段)` で開いている指摘を読み、作り直しの原因として設計の役に渡す。写したファイルは作らない。
  - 周 1 の `init` でも渡す。下流の段の周から持ち越された指摘（P1 の D1）や、`revive` の後の指摘が、周 1 から開いているため。
- **`rework`。** 今の `rework` は、段の流れでは呼ばない。

verify と audit の CLI に足す引数は次のとおり。どれも渡さなければ今のまま動く。

| スキル | コマンド | 足す引数 | 意味 |
|---|---|---|---|
| verify | `init`・`before`・`full` | `--stage`・`--loom-call` | 段に結んだ手がかりで、`before`・`full` の記録を `writeFindings` で書く。status の `loom_call` に id を書く |
| verify | `repro` | `--loom-call` | status の `loom_call` と、再現の結果の各項の `loom_call` に id を書く（`reproResults` が鍵を引くため）。指摘は `--phase` の audit の status から読み（`--file` は渡さない）、再現するのは `--loom-call` の項の鍵の `classifyFindings` の `needsRepro`。それが空なら、役を起動せず、結果を足さずに status（`loom_call` を含む）を complete で書く（指摘の記録を 0 件でも書くのと同じく、対象が 0 件の検査も終わった検査にする） |
| audit | `init`・`reframe` | `--stage`・`--loom-call`・`--layer-target <層>=<表記>`（複数） | 層と重さを閉集合で返させ、引用を表記を解いたファイルで照らす。status の `loom_call` に id を書く |
| audit | `record`（新） | `--phase`・`--stage`・`--loom-call` | その phase の status の `classifyFindings` の `required` を記録に書く |
| test・design | `check`（新） | `--stage`・`--loom-call` | 手の機械検査を流し、`writeFindings` で記録を書く |

- **共通の部品。** driver と子のスキルが両方とも要る導出は、ledger の pure の 1 つの関数だけが持つ。driver と子のスキルはそれを import し、写しも、同じ値を別の入力から導く関数も持たない。片方だけを直すと、同じ呼び出しの完了や指摘の振り分けを、driver と子が違う値で判定するため。次の 6 つを ledger に 1 つずつ置く。
  - 契約の照合で問題の列を返す pure の関数 `contractProblems(kind, data)`。test の `TEST_DESIGN` の照合（`planContract`）は、これに加えて goal の基準と相対 path の照合だけを持つ。
  - 呼び出しの id の判定 `CALL_ID` と、部分の表 `PART_HANDS`・`PART_METHOD`（pure）。
  - 子の台帳の開いた呼び出しを閉じる処理（`calls.mjs` の領分）。
  - `check` の骨組み（段に結んだ手がかりを開き、`call` を照らし、検査の関数の結果を `writeFindings` で書く）。test と design で同じ形なので、`calls.mjs` に `runStagedCheck(metaUrl, stateDir, { stage, call }, compute)` として置く。持ち主は呼ぶ側の `metaUrl` から導くので、INV-2 を保つ。status の `loom_call` は書かない。機械検査の部分の終わりは記録の `call` で決まり（[規則 1](#1-部分が終わったかは呼び出しの-id-で決める)）、status の `loom_call` は子を動かす部分の終わりの判定にだけ使うため。
  - `impl_key` のファイルの集合 `implFiles(design, testDesign) → [path]`（pure）。`DESIGN` の単位の `paths` と `TEST_DESIGN.files[].path` の和を、重ねずに文字列の既定の順で返す。null の引数は空として扱う（`DESIGN` が無ければ `TEST_DESIGN` の path だけ、`TEST_DESIGN` が無ければ `DESIGN` の `paths` だけ）。`implKey({ design_version, files: implFiles(design, testDesign) })` の形で、loom（手 4 の指紋と呼び直し）と verify（今の `implKeyOf`）の両方がこれを呼ぶ。
    - 集合は、段の流れの verify の `syncState` の `all_owned`（[子の入力の前提](#子のスキルの入力) の verify の行の `TEST_DESIGN` がある 2 列）と同じにする。`impl_key` は「手 4 の検査の後に、この段が作るものが変わったか」を照らす指紋で、段が作るのは `DESIGN` の単位が持つファイルと `TEST_DESIGN` のファイルだけだから。
    - 単位の `tests` は `TEST_DESIGN.files` の path を受け持つだけなので、`TEST_DESIGN` の path に含まれる。`test_uses` は単位が参照するだけで持たないファイルなので、入れると、段の外の変化で手 4 を呼び直す。今の loom の `stageSnap` が `tests`・`test_uses` を入れているのは、この理由で誤り。
  - 再現の結果の選び方 `reproResults(verifyStatus, run, { stage, entry, round, hand }) → [結果]`（pure）。verify の status の再現の結果のうち、`loom_call` の `LOOM_RUN.calls` の項が `part: 'repro'` で、段・入り・周・手の 4 つの欄で一致するものを返す。同じ指摘の id に複数あれば、`calls` で後の id のものを使う（呼び直しの後の結果）。`verifyStatus` が null なら空。
    - `classifyFindings(auditStatus, verifyStatus, run, key)` は、再現の結果をこの関数で選ぶ。audit の `record` が記録に入れる `required`、verify の `repro` が再現する `needsRepro`、driver の [再現を流す条件](#手の中の順と周の終わり) と [開示](#開示) の 2 の `unverified`・`refuted`・`needsRepro` は、同じ鍵で同じ関数を呼んで分ける。鍵は、子は `--loom-call` の id の、driver はその手の呼び出しの、`LOOM_RUN.calls` の項から取る（同じ手の部分は 4 つの欄が同じ）。
    - mode の流れは `run`・`key` を渡さない（null）。そのときは verify の status の再現の結果を全て使う（今の 2 つの引数の振る舞い）。mode の流れには `LOOM_RUN` が無く、P7 で消す（[mode の流れとの両立](#mode-の流れとの両立) の二重の表）。
    - 今の driver の `reproStatus`（段と手だけの鍵）と audit の `reproStatusFor` は、これに置き換えて消す。段と手だけでは、別の周や入りの再現の結果を取り違えるため。
- **`--layer-target` と `--target`・`--context`。** audit は `--layer-target` を受けると、全ての表記を解いたファイルを検査の対象にする。`--target`・`--context` は一緒に受けず、渡せば拒む。照らす先（仕様・goal）の欠陥も、層つきで確かめた指摘にするため。今の `--context` だけのファイルにある指摘は「参照のみ」になり、確かめた指摘にならない。

### 仕様の ID

`SP-` の ID の抽出を、ledger の pure に 1 つ置く。
- 関数は `specIds(text) → [id]`。重ねずに、出た順に返す。
- 正規表現は、今の `ID_IN_TEXT.specifications` と同じ `/\bSP-[A-Z][A-Z0-9]*-\d+\b/g`。
- 照らすのは、渡した仕様の全ての ID（呼ぶ側が決めた）。

今の写しを寄せる時期は次のとおり。
- draft の `doc-checks.mjs`: draft が loom の plugin に入る P5 で、この関数へ寄せる。今の draft は未公開で loom の plugin の外にあり、import できない。
- prd-spec の `doc_check.mjs`: P10 で消す（凍結中）。

## 指摘の記録

### 書く口

ledger の段に結んだ手がかり（`openLedger(…, { stage })`）に、メソッド `writeFindings({ call, method, findings })` を足す（bind の類）。段に結ばない手がかりで呼ぶと `LedgerError` にする。

- **`call` の照合。** `call` は `LOOM_RUN.calls` の、手がかりの段の項でなければならない。外れたら書かずに `LedgerError`（driver が頼んでいない記録を書かせない）。
- **記録の欄の導き方。**
  - `run`: `readTodo` の `run`
  - `entry`・`round`・`hand`・`check`: `call` の項から取る
  - 指摘の `id`: `F<添字+1>`
  - `call`: 渡した id
- **書き直し。** 同じ（run・entry・round・hand・check）の記録は書き直せる。呼び直しで、新しい id の記録に置き換えるため。
- **引用と path は照らさない。** 書く前に、書き手が自分で照らす（[規則 3](#3-引用と-path-は書き手が自分の-path-の空間で照らす)）。

### 書き手と `check` の名前

書き手の種類と `check` の名前の正本は、ledger の登録簿（`REGISTRY`）。loom は `FINDING_CHECKS` で読み、写しを持たない。P2 で登録簿に足すもの・使うものは次のとおり。

| 種類 | 書き手のコマンド | `check` | P2 での扱い |
|---|---|---|---|
| `TEST_FINDINGS` | test `check` | `cases`・`ids` | 新しく足す |
| `DESIGN_FINDINGS` | design `check` | `units` | 新しく足す |
| `VERIFY_FINDINGS` | verify `before`・`full` | `before`・`full` | P1 で登録済み。`repro` も登録済みだが、P2 は書かない（再現の結果は audit の記録が読む） |
| `AUDIT_FINDINGS` | audit `record` | `llm` | P1 で登録済み |

### 機械検査の指摘

層は、設計文書「差し戻し」の「機械検査の指摘は、その検査を持つ生成物の層」に従って静的に決める。重さは全て `block`。

1 件の指摘は、下の表の「1 件の単位」の 1 つに当たる。driver の判定（開いている指摘が在るか、重さ）は件数に依らないが、単位を決めないと、同じ黒板から書く記録とその鍵が実装しだいで変わり、次の周の設計の役が受ける指摘にも期待を置けないため。

| `check` | 指摘にするもの | 1 件の単位 | 層 |
|---|---|---|---|
| `cases` | 仕様の SP の ID で、どのケースの `covers` にも無いもの | 欠けた ID | `test` |
| `cases` | `covers` の ID が仕様に無い | 仕様に無い ID | `test` |
| `cases` | goal の `repro`・`invariant` の基準で、その `role` のファイルが無いもの | 基準 | `test` |
| `cases` | `path` が重なる | 重なった path | `test` |
| `before` | `case`・`repro` のファイルが実装の前に通った | ファイル | `test` |
| `before` | `pin` のファイルが実装の前に落ちた | ファイル | `test` |
| `before` | 実装の前の結果を読めない | 読めないファイル。実行そのものが無いか読めなければ 1 件 | `test` |
| `ids` | `TEST_DESIGN` のファイルが `TEST_STATUS` に指紋を持たない | ファイル | `test` |
| `ids` | ファイルの中身に、そのファイルのケースの SP の ID が無い。一部の ID だけが在るときも指摘にする（役は `covers` の全ての ID を書く） | ファイル（欠けた ID を全て `claim` に挙げる） | `test` |
| `units` | 仕様の SP の ID で、どの単位の `covers` にも無いもの | 欠けた ID | `design` |
| `units` | `TEST_DESIGN` の path で、ちょうど 1 つの code の単位の `tests` に無いもの | path | `design` |
| `full` | check の失敗、実装の後のテストの失敗（設計文書「差し戻し」の既定）、変異の生き残り、通しの実行の失敗、数値の基準の未達・悪化、固定・再現のファイルの実装の後の失敗 | 失敗した check の argv、落ちたファイル、生き残った変異、通しの実行、基準。結果を読めないときは読めない実行ごとに 1 件 | `impl` |

指摘にしないものと、その扱い:
- テストの受け持ちの照合: test の `ingest` の拒み（`write_outside`）に任せる。
- design の形と前提の照合: design の CLI の拒みに任せる。
- `before` の環境の失敗: verify の止まりになる。driver はこれを子の止まりとして扱う（終わる返し 2 の `child_blocked`）。
- 数値の判断不能: verify の `needs_input` になる（答えて続く問い）。

### audit の `record`

audit の `init`・`reframe` に `--stage`・`--loom-call`・`--layer-target` を足し、記録を書く `record` を足す。

- **層と重さ。** `--stage` を受けると、役に `LAYER_IDS` の層と `FINDING_SEVERITIES` の重さを閉集合で返させる。旧い 5 層の `layer` は null にし、旧い重さは今の欄のまま持つ。
- **path と引用。** 役が返す path は、その層の `--layer-target` の表記のどれか。audit はその表記を解いたファイルで引用を `quoteProblem` で照らし、通らない指摘を確かめた指摘にしない（今の ingest の照合と同じ所で拒む）。
- **記録。** `record` は `classifyFindings` の `required` を `writeFindings` に渡す。旧い重さ（`HIGH` など）を記録の重さに写すとき、小文字に直す変換は置かない。記録の重さは役が `--stage` のときに返した `FINDING_SEVERITIES` の値をそのまま使う。
- **`--repo`。** audit の `init`・`reframe` には `--repo` を渡さない。対象は `--layer-target` の表記で解き、repo の根は `LOOM_RUN.repo` から取る。

## 段の driver

### 部品

| 部品 | 置き場 | 責務 |
|---|---|---|
| 核 | `loom/scripts/stage-driver.mjs` | 純関数 `stageStep(snap) → 結果`、`todoProblems`、`dataProblems`。ファイルに触れない |
| CLI | `loom/scripts/loom-cli.mjs` の `expand`・`step` | 黒板を読んで `snap` を作り、核を呼び、todo と `LOOM_RUN` を書く |

`snap` が持つもの:
- 黒板: `todo`・`records`（`readFindings`）・`run`（`LOOM_RUN`）・`goal`
- 子の契約と status
- `sigs`: 照らすものの今の指紋

`step` の返り値は次の 3 つのどれか。
- `{ action: 'call', id, stage, round, hand, part, skill, command, args }`
- `{ action: 'stop', stop: 'needs_input', halted_skill, questions, disclosures }`
- `{ action: 'stop', stop: 'return' | 'complete', kind, reason, findings, disclosures }`。`reason` は `complete` では持たない。`upstream` のときだけ `from`・`cause` を足す（[周の後](#周の後)）。

欄はこれで閉じ、ほかの欄を持たない。呼ぶ側（司令塔）が読む欄を、ここで決めた所だけにするため。拒むとき（終了コード 2）の出力は、loom の CLI の共通の `{ ok: false, error, problems? }` で、返り値ではない。

- **`end` の後の `step`。** `LOOM_RUN.end` があれば、`--failed` の有無によらず何も書かず、`end` から同じ終わる返し（`complete` なら `stop: 'complete'`）を返す。`findings`・`disclosures`、`upstream` の `from`・`cause` は、黒板から同じ関数で導き直す（`afterRound` の `from`・`cause` は記録と `items` の段の集合だけで決まる）。黒板が変わっていなければ、`end` を書いた時と同じ返り値になる。`end` を書いた後に返り値を受け取る前に落ちても、呼ぶ側が `step` を呼び直せば同じ返り値を受けるため。
- **`--failed` の id。** `end` が無く、渡した id が `LOOM_RUN.calls` の最後の項（今の呼び出し）でなければ、何も書かずに拒む（終了コード 2）。`writeFindings` と同じく、driver が今頼んでいない呼び出しの知らせを受けないため。

### 照らすものの指紋

| 手 | 段 | 指紋 |
|---|---|---|
| 2 | `test` | `TEST_DESIGN.version` |
| 2 | `impl` | `DESIGN.version` |
| 4 | `test` | `TEST_DESIGN` の全ての path（repo からの相対）から、そのファイルの今の指紋（ledger の `hashFiles`）か null への object の `canon` の `contentHash`。鍵を相対 path にするのは `implKey` の `files` と同じ形にするため |
| 4 | `impl` | `implKey` |
| 1・3 | 全て | 照らすものが無いので `null` |

### 手の進め方

1. **周の前。** 手 1 を返す前に `boardProblems` を呼ぶ。空でなければ、終わる返し 2（`board`）。
2. **部分を返す。** [手の表](#手の表) の順に部分を返す。部分が終わったかは [規則 1](#1-部分が終わったかは呼び出しの-id-で決める) で決める。
3. **子の止まり。** 子が complete 以外で止まったら、止まり方で分ける。
   - `needs_input`: 答えて続く問いで中継する。
   - `limit`: 終わる返し 2（`child_limit`）。
   - `blocked`: 終わる返し 2（`child_blocked`）。
   - 子の CLI が終了コード 0 以外で終わったとき、呼ぶ側は `step --failed <呼び出しの id>` で知らせる。子の status に、その id の止まりがあれば、上と同じに扱う（`needs_input` は答えて続く問い）。止まりが無ければ、終わる返し 2（`child_failed`）。新しい上限は足さない。
4. **手 2・4 の部分が全て終わったとき。** 次の順に照らす。
   1. 呼び直し（[規則 1](#1-部分が終わったかは呼び出しの-id-で決める)）。
   2. 記録の `path` が渡した対象に入るか（[規則 3](#3-引用と-path-は書き手が自分の-path-の空間で照らす)）。外れたら、終わる返し 2（`bad_record`）。
   3. `boardProblems`。周の後の黒板（P1「定義域と呼ぶ順」）に当たらなければ、終わる返し 2（`board`）。
   4. `afterRound`。
5. **書く。** 下の表で決めた todo の変更を書き、続けて `LOOM_RUN`（次の呼び出しか `end`）を書く。todo は値で書くので、途中で落ちても次の `step` が同じ値を書き直す。

段を `in_progress` にするのは、その段の入りの周 1 の手 1 を返す時。

### 周の後

どの場合も、先に `revive` の段を `pending` にし、`reason` を消す（P1「書く時点」）。

| `afterRound` と開いている指摘 | 決めること |
|---|---|
| `unplaceable`、`layers` に `goal` を含む | 終わる返し 1（`goal_layer`） |
| `unplaceable`、それ以外 | 終わる返し 2（`unplaceable`） |
| `reorder` | 終わる返し 2（`upstream`）。`from`・`cause` を返り値に載せ、todo の並べ直しは書かない（P3 まで） |
| `none`、開いている指摘が無い | 手 2 なら手 3 へ。手 4 なら段を `passed` にし、次の `pending` の段の周 1 へ。次が無ければ `complete` |
| `none`、在る、周 1 | 周 2 の手 1 へ |
| `none`、周 2、全て `medium`・`low` | 開示して合格（手 2 なら手 3 へ、手 4 なら段を `passed`） |
| `none`、周 2、`block`・`high` が在る | 終わる返し 2（`round_limit`） |

周の数は `stageRounds` から導き、数を持たない。

### 終わる返しの理由

`end.kind` は `complete`・`goal`・`limit` の 3 つで、終わる返しはこのうち `goal`・`limit` を使う。`reason` は次の 2 つの列に分けて列挙する（`complete` は `reason` を持たない）。

| `kind` | 列 | `reason` | いつ |
|---|---|---|---|
| `goal` | — | `goal_layer` | 周の指摘に層 `goal` が在る（設計文書「利用者へ返すとき」の 1） |
| `limit` | 上限と未達 | `round_limit` | 周 2 が `block`・`high` で終わった |
| `limit` | 上限と未達 | `upstream` | 上の層の指摘で段が止まった（P3 までの暫定） |
| `limit` | 上限と未達 | `no_stage` | 手を持たない段に来た |
| `limit` | 上限と未達 | `unplaceable` | 持ち主の無い層（`goal` 以外）の指摘 |
| `limit` | 上限と未達 | `child_limit` | 子が `limit` で止まった（起動数の上限、audit の飽和の周） |
| `limit` | 前提の変化と崩れ | `goal_changed` | goal の契約の `version` が `goal_version` と違う |
| `limit` | 前提の変化と崩れ | `ref_changed` | `refs` の指紋が違う（2026-12-15 の利用者の決定） |
| `limit` | 前提の変化と崩れ | `frame_changed` | 同じ（段・入り）で枠が変わった |
| `limit` | 前提の変化と崩れ | `board` | `boardProblems` が空でない |
| `limit` | 前提の変化と崩れ | `bad_record` | 記録の `path` が渡した対象に無い |
| `limit` | 前提の変化と崩れ | `child_blocked` | 子が `blocked` で止まった |
| `limit` | 前提の変化と崩れ | `child_failed` | 子の CLI が終了コード 0 以外で終わり、status に止まりが無い |

`findings` は開いている指摘。開示は [開示](#開示) から導く。

### 枠の固定

段に入った時（入りの周 1 の手 1 の前）に、枠を `frames` に書く。
- 枠の中身: その段の部分の `check` の列と、LLM の部分に渡す枠の文と観点の指紋。
- 同じ（段・入り）の後の周で作り直した枠が違えば、終わる返し 2（`frame_changed`）にし、差し替えない。
- 並べ直しで入り直したとき（P3）は新しい入りなので、新しく書く。

### goal を照らし直さない

run の中では goal の照合を呼ばない（今の `pre_check` に当たるものを置かない）。
- **契約の版を比べる。** `step` は毎回、goal の契約の `version` を `LOOM_RUN.goal_version` と比べる。違えば、終わる返し 2（`goal_changed`）にする。goal は run の中で変えない（意図 1）ので、変わった契約に照らした記録と前の記録を混ぜないため。
- **引用元を比べない理由。** 契約の `sources` は引用元の本文の sha で、`version` に入っている。そのため `sources` の変化は、`goal_changed` で止まる。
- **契約に映らない変化は見ない。** 引用元のファイルが変わっても goal の契約を書き直していないときは、loom は照らし直さず、確かめもしない。引用元の path は goal の台帳にあり、loom は持たない。このことを、`disclosures` に毎回 1 行載せる。

### 開示

`disclosures` は `step` の返り値の欄で、毎回導き、写しを持たない。報告の契約の `disclosures`（`REPORT_SCHEMA`）と同じ形（文の配列）にする。導くものは次の 4 つで、この順に並べる（外した段を先頭に出す。設計文書「todo の展開」の「報告の先頭」）。

1. 外した段と理由。todo の `skipped` の項から取る。
2. 記録に入れなかった LLM の指摘。今の run の `calls` にある LLM の部分の phase だけを見て、その phase の status（`loom_call` が今の run の呼び出しの id のもの）で、`classifyFindings` の `unverified`・`refuted` に入ったもの。鍵は audit の `record` と同じく、その呼び出しの `calls` の項の段・入り・周・手から取る。 再現の後も `needsRepro` に残ったものを含む。
3. 開示して合格にした指摘。`passed` の段の `openFindings` のうち、`medium`・`low` のもの。
4. goal の引用元を run の中で照らし直していないこと。

## mode の流れとの両立

- 1 つの黒板では、どちらか一方だけを使う。mode の `init` は `LOOM_RUN` があれば拒み、`expand` は mode の台帳があれば拒む。
- 子の分かれ目は、[子の入力の前提](#子の入力の前提) の表のとおり。

移行の間は、次のものが二重になる。

| 二重になるもの | 消す P |
|---|---|
| 流れを決めるコード: `decide` と `stageStep` | P7 |
| ケースの置き場: design の `cases` と `TEST_DESIGN` | P7 |
| 固定・再現のファイルの置き場: design の `pins`・`repros` と `TEST_DESIGN.files[].role` | P7 |
| `covers` が指すもの: goal の id と仕様の ID | P7 |
| 回数の上限: loom の `max_cycles`・`cycles#` と、段の 2 周 | P7 |
| 差し戻しの入口: 子の `rework` と `restart` | P7 |
| 受理の判定の再現の結果: mode の verify の status の全ての結果（`classifyFindings` の `run`・`key` が null）と、段の `reproResults` で選んだ結果 | P7 |
| `impl_key` のファイルの集合: mode の verify の `all_owned`（`tests`・`test_uses` を含む）と、段の `implFiles` | P7 |
| audit・verify の指摘: status の旧い形と、指摘の記録 | P7（設計文書の P7 の行に足す） |
| 仕様の ID の抽出: `specIds` と draft の写し | P5 |
| 仕様の ID の抽出: `specIds` と prd-spec の写し | P10 |

**pin だけの単位の変異の生き残り。** mode の流れは、固定のファイルだけを持つ単位で変異が生き残ったとき、利用者に問う（#327）。段の流れはこの扱いを持たず、正本のとおり `full` の指摘（層 `impl`・`block`）にする。その結果、2 周で同じ生き残りが残れば `round_limit` で返る。

**段の流れの上限。** 段の流れでは同じ段の 2 周だけを、反復の上限にする（設計文書「変わるもの」15）。
- test・implement の `max_unit_rounds` は、`rework` で数える。段の流れは `rework` を呼ばないので、当たらない。
- audit の `max_cycles` は、1 回の検証の中で読みが飽和するまで回す手順の上限で、回し直しの回数ではない。今の既定のまま渡し、止まれば `child_limit` にする。

## テストの計画

テストは [P2 のテストの設計](loom-p2-test-design.md) から導く。ケース・負例・fixture の置き方はその文書が持ち、ここには写さない。

## 設計文書から変えた点

P2 の PR で、`loom-playbook.md` と P1 の `api.md` を直す。

### `loom-playbook.md` を直す点

1. **P5 にあるものを P2 へ移す。**
   - 移すもの: 「design の `covers` を仕様の ID にし、ケースをテストの設計へ移す」と、指摘の記録の書き手（test・design・audit・verify）。
   - 理由: 今の test は design のケースからテストを書くので、`test` の段を `impl` の段より先に回すには、移し替えが先に要る。P5 に置いたままでは回せない手順の誤り。
2. **P7 に、audit・verify の旧い形の指摘を消すことを足す。** 今は、どの P でも消さない。
3. **run の終わりの retro を P8 に移す。** 今の retro は戻す先を決める役で、意図 8 と食い違う。そのまま呼ばず、振り返りだけにする P8 で呼ぶ。P8 の行に足す。
4. **`upstream` を P3 までは終わる返しにする（暫定）。**
   - 並べ直しは P3 で入る。それまでは `end` を書いて返し、利用者が新しい run を始められるようにする。
   - 止まったまま閉じない run を残さないため。P3 でこの扱いを消す。
5. **止まり方を 2 つにそろえる。**
   - 設計文書「利用者へ返すとき」の 2 種類に、子の `limit`・`blocked` と前提の変化・黒板の崩れも入れる。
   - 終わる返しの 2 の列に「子の上限と止まり、前提の変化と崩れ」を足す。
   - `end` を書かない止まりは、答えて続く問いだけにする。
6. **症状の確かめを `analyze`（P6）に置く。**
   - P2 では流さず、層 `goal` の指摘を返す経路（変わるもの 8 の返す側）だけを持つ。
   - そのため P2 の playbook の流れでは、goal の再現の基準について、既存の対象で症状が起きるかを確かめない。確かめられるのは、再現のテストが実装の前に落ちることだけ。P6 の行に、症状の確かめが `fix` の playbook の `analyze` に入ることを明記する。

### P1 の `api.md` を直す点

7. **`FINDINGS_SCHEMA`。** 欄 `call` を足す（`/^c[1-9]\d*$/`）。
   - 「指摘の契約」の段落を書き直す。`run`・`entry`・`round`・`hand`・`check` は、書き手が渡さず `writeFindings` が `call` から導く。
   - 名前は今の `findingsFile` のまま。
   - 導出（`board.mjs`）は `call` を読まない。
8. **bind の類。** `writeFindings` を、段に結んだ Ledger のメソッドとして足す。
9. **登録簿。** `TEST_FINDINGS`・`DESIGN_FINDINGS`、`LOOM_RUN`、`TEST_DESIGN` を足す。status の共通の欄に `loom_call` を足す。`TEST_STATUS.design_version` は null を許す（`DESIGN` が無い `test` の段で、仮の値を入れないため）。`LOOM_RUN_SCHEMA` の `end` の `reason` は、[終わる返しの理由](#終わる返しの理由) の表の全て（`child_failed` を含む）にする。
10. **pure の類。**
    - 新しく足す: `FINDING_CHECKS`・`specIds`・`implKey`・`implFiles`・`reproResults`・`CALL_ID`・`PART_HANDS`・`PART_METHOD`・`contractProblems`・`contractText`。
    - `calls.mjs` に足す: 子の台帳の開いた呼び出しを閉じる処理、`runStagedCheck`。
    - loom から移す: `classifyFindings`。引数を `(auditStatus, verifyStatus, run, key)` にし、再現の結果を `reproResults` で選ぶ（`run`・`key` が null の mode の流れは今のまま）。
    - 受ける形を広げる: `pinSets`・`reproSets` に `TEST_DESIGN` の形を受けさせる。
11. **「書く時点」の節。** 「P2 の driver は `reorder` を受けたら返し」を、上の 4 の扱いに書き直す。
12. **LLM の引用の照合の置き場。**
    - 設計文書は「scripts は、引用がその層の生成物のファイルにあることを確かめる」とする。その照合を、書き手（audit）が自分の path の空間で行う形にする。
    - driver は path の所属だけを照らす。
    - 理由は 2 つある。記録を消せるのは持ち主だけ（INV-2）なので、書いた後には拒めない。添付と repo のファイルを、照らす側と書く側で別々に解くと食い違う。
13. **テストの置き場。** 子のスキルに共通の部品の写しが無いことは、静的な照合でなく、driver と子を実際の入口から動かして値を比べる一致の性質で照らす（[P2 のテストの設計](loom-p2-test-design.md) の「一致の性質」）。写しが無くても値が食い違う形（同じ値を別の入力から導く関数）は、静的な照合では拾えないため。

## 利用者の判断が要る点

### 決めたこと（呼ぶ側の決定）

- **照らす ID の範囲。** 渡した仕様の、全ての `SP-` の ID を照らす。
- **run の中で仕様の指紋が変わったとき（2026-12-15 の利用者の決定）。** 止めて、終わる返し 2（`ref_changed`）で `end` を書く。利用者は `expand` で新しい run を始める。
- **テストのファイルに SP の ID を書かせる（2026-12-15 の利用者の決定）。** 手 4 の `ids` で照らす。
- **振る舞いの指摘の再現。** P2 に入れる。`impl` の手 4 で `full` → LLM → 再現 → 記録の順に流し、記録には `classifyFindings` の `required` だけを入れる。
- **goal の引用元のファイルの変化。** 設計文書「変わるもの」9（run の中では照らし直さない。報告で開示する）に従い、照らし直さず確かめもしないことを、毎回 `disclosures` で開示する（[開示](#開示) の 4）。引用元の path は goal の台帳にあり、loom は持たないので、契約に映らない変化は loom からは見えない。

### 未決

- **run-2 の `expand` の入力が、残っている子の台帳に届かない。** `expand` で run-2 に渡した `--check`・`--test`・`--measure`・`--spec` は `LOOM_RUN` に入るが、run-1 から残る test・design・verify の台帳は `init` の時の値を持ち続け、`restart` や `before`・`full` では読み直さない。そのため run-2 で入力を変えても、子は古い入力で動く。
  - 推奨の「違う入力は拒む」で進め（[前の run と入力を比べる](#run-を始める-入力の固定と-todo-の展開)）、PR で利用者に確かめる。
