# loom P2: 共通の段の driver と `test`・`impl` の段

[loom: 共通の段と黒板で作り直す](loom-playbook.md)（以下「設計文書」）の P2 の詳細設計。この文書は、設計の理由と部品の構造だけを持つ。

| 正本 | 持つもの |
|---|---|
| [P2 の要求](../requirements/loom-p2.md)（`PR-LOOMP2-`） | P2 で利用者が得る結果 |
| [run の始め方と段の data](../specifications/loom-p2-run.md)（`SP-LOOMP2RUN-`） | `expand` と data の規則 |
| [段の driver](../specifications/loom-p2-driver.md)（`SP-LOOMP2DRIVER-`） | `step` の規則 |
| [子のスキルの入力と指摘の記録](../specifications/loom-p2-children.md)（`SP-LOOMP2CHILD-`） | 子と ledger の部品の規則 |
| `traceability.config.json` の `scenarios` | 各仕様項目のケースと期待の値 |
| ledger の [`api.md`](../../plugins/loom/skills/ledger/references/api.md)（以下 API） | 契約の形と関数の名前・引数 |

規則はここに写さず、仕様の ID で指す。設計文書と食い違う所は [設計文書から変えた点](#設計文書から変えた点) に挙げる。

用語は設計文書と同じにする（「周」の終わりは [設計文書から変えた点](#設計文書から変えた点) の 14 で変える）。

- **playbook**: 段の並び。
- **段**: 1 つの生成物を合格まで回す単位。
- **手**: 段の中の 1 設計・2 設計レビュー・3 生成・4 検証。
- **周**: 手 1 から始まる一巡。手 2 か手 4 の後で次の周へ進むとき（指摘が出たとき、または照らした対象が照らした後に変わったとき）、段が合格したとき、run を終えたときに終わる。周 2 で軽い指摘だけが出たときは、開示して同じ周を続ける（手 2 なら手 3 へ）。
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
- [テストの構造](#テストの構造)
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

規則は SP-LOOMP2DRIVER-001〜005 と SP-LOOMP2CHILD-001。

- **id を黒板の中で一意にする理由。** 子の台帳は run をまたいで残る。run ごとに振り直すと、前の run の子の status の `loom_call` と今の呼び出しを取り違える。
- **終わりを生成物の版で推し量らない理由。** 版は子が書き終えた後の結果で、どの呼び出しが書いたかを持たない。前の呼び出しの結果を今の呼び出しの終わりと読むと、流していない検査を流したことにする。
- **記録を書く部分と子を動かす部分を分ける理由。** 記録を書く部分は止まらずに記録を書くか拒むかで終わるので、記録の `call` だけで決まる。子を動かす部分は止まりうるので、子の status の `loom_call` で決める。止まりうる子（verify の `before`・`full` を含む）は status の `loom_call` も書き、今の呼び出しの止まりを特定できるようにする。
- **verify の記録と止まりを 1 つの呼び出しで排他にする理由（SP-LOOMP2CHILD-017）。** verify の `before`・`full` は記録を書く部分だが止まりうる。止まりと同じ呼び出しで記録を書くと、規則 1 では記録で部分が終わるので、driver は問いを中継せずに先へ進む。記録を complete の時だけ書けば、記録が在れば止まっておらず、止まっていれば記録が無いので、id で終わりを決めることと問いを中継することが両立する。
- **呼び直しで手の全ての返しを比べる理由。** 最後の呼び出しの `sig` だけと比べると、手の途中（前の部分の後、最後の部分を返す前）の変化を見落とす。前の部分は変わる前の対象を照らしたので、手の全ての部分が同じ対象を照らしたことにならない。機械の指摘で手を早く終えた時も同じに照らす。照らす前の対象への指摘で周の後を決めないため。
- **呼び直しに周を 1 つ使う理由（SP-LOOMP2DRIVER-005。2026-12-16 の利用者の決定）。** 周を使わずに同じ周の手を返し直すと、照らす対象が手の途中で変わり続ける間（並行の編集など）、driver は `end` を書かずに呼び直しを続け、止まるかが環境しだいになる。新しい上限は足さず、2 周の上限で止める。周 2 の呼び直しは周 3 を返せないので `round_limit` で終える。呼び直しは周の後の決め方を通さずに次の周の手 1 へ進む。周 1 の照らす前の対象への指摘は、周 2 の記録が出ると開いている指摘から外れる（API の「導出」の `openFindings`）。呼び直しは鍵（周を含む）を変えるので、1 つの鍵の手は 1 回だけ返る。照らす前の対象の記録が周の後の黒板の整合と食い違う点は未決（[未決](#未決)）。

### 2. 止まり方は 2 つだけ

規則は SP-LOOMP2DRIVER-006〜009・024・025・038。

| 止まり方 | `end` | run |
|---|---|---|
| 答えて続く問い（`stop: 'needs_input'`） | 書かない | 続く。答えは子の台帳＝黒板に残り、goal は変えない |
| 終わる返し（`stop: 'return'`）と完了（`stop: 'complete'`） | 必ず書く | 終わる |

- **`end` を書かない止まりを 1 つにする理由。** 止まったまま閉じない run を残さない。子の `limit`・`blocked`、前提の変化、黒板の崩れも終わる返しに入れる（[設計文書から変えた点](#設計文書から変えた点) の 5）。
- 終わる返しの後に利用者が選べるのは、同じ黒板で新しい run を始めることと、goal を直して新しい黒板で始めることの 2 つ。

### 3. 引用と path は、書き手が自分の path の空間で照らす

規則は SP-LOOMP2DRIVER-010・011、SP-LOOMP2CHILD-002・003。

- **書き手が照らす理由。** 記録を消せるのは持ち主だけ（INV-2）なので、driver は書いた後の記録を拒めない。添付と repo のファイルを照らす側と書く側で別々に解くと食い違う。
- **driver は path の所属だけを照らす。** 引用は書き手の照合を信じ、driver は自分が渡した表記に入るかだけを見る。全ての層に当て、例外を置かない。
- **`contract:` の本文を 1 つの直列化にする理由。** 照らす側と書く側の本文が食い違うと、契約のファイルに在る引用を拒み、無い引用を受ける。

## 手の表

部分の並びと各部分のコマンドは SP-LOOMP2DRIVER-012（`test`）・013（`impl`）、始めの選び方は SP-LOOMP2DRIVER-014。data の `STAGES` はこの表を data にしたもの（SP-LOOMP2RUN-001）。

### `test` の段

手 1 は `TEST_DESIGN` を作り、手 2 で仕様と goal に照らし、手 3 でテストを書き、手 4 で実装の前に流して照らす。`test` の段は実装を持たないので、再現の部分を置かない。

### `impl` の段

手 1 は `DESIGN` を作り、手 2 で仕様・テストの設計・goal に照らし、手 3 で実装し、手 4 で `full` と LLM と再現で照らす。`implement` には `--stage` を渡さない。implement は開いている指摘を設計の役へ渡す子でないため。

### 手の中の順と周の終わり

- **機械の部分を全て流す理由（SP-LOOMP2DRIVER-015）。** 1 つの機械検査の失敗で隠れる別の失敗を、同じ周で出す。
- **機械の指摘で手を終える理由（SP-LOOMP2DRIVER-016）。** 設計文書「機械が先」。機械で落ちる生成物を LLM に読ませない。
- **再現を 1 つの周（鍵）に 1 回にする理由（SP-LOOMP2DRIVER-017〜019）。** 新しい上限を足さない（設計文書「変わるもの」15）。再現は振る舞いの指摘を実装で確かめる手段なので、`impl` の手 4 だけに置く。再現の結果は同じ鍵のものだけを使う（SP-LOOMP2CHILD-025）。audit の指摘の id は役の出力の id で、`reframe` をまたいで重なりうるので、呼び直しの前の周の指摘に対する結果を今の指摘に当てないため。呼び直しは周を進めるので、鍵が同じことが「同じ手の返しの結果」と同じになる。
- **生成しない周（SP-LOOMP2DRIVER-020）。** 設計文書「設計に欠陥がある周では生成しない」。

## data: 段と playbook

置き場は `plugins/loom/skills/loom/scripts/playbook-data.mjs`。規則は SP-LOOMP2RUN-001〜006。

- **ledger の語彙を写さない理由（SP-LOOMP2RUN-004）。** 段・層・基準の種類・`check` の名前の正本は ledger の登録簿。写すと、片方だけを足したときに data が書き手の受けない名前を返す。
- **`dataProblems` を置く理由（SP-LOOMP2RUN-005）。** data を足すときの検査になる。
- **`INPUT_FLAGS` に `expand` の入力の全てを置く理由（SP-LOOMP2RUN-006）。** 前の run と比べる入力の集合を、ここから導いて 1 か所にする。段の `inputs` は、そのうち段を外さないときだけ要るものを引く。

## run を始める: 入力の固定と todo の展開

```
expand --state <stateDir> --playbook <id> --repo <repo>
       [--spec <path> ...] [--skip <段>=<理由> ...]
       [--check '<argv の JSON>' ...] [--test '<argv の JSON>'] [--measure <file>]
```

規則は SP-LOOMP2RUN-007〜022。

- **前の run と入力を比べる理由（SP-LOOMP2RUN-009）。** 子の台帳は run をまたいで残り、`init` の時の入力を持ち続ける（`restart`・`before`・`full` は読み直さない）。入力を変えた run を許すと、子は古い入力で動く。子の台帳を作り直さずに拒む（2026-12-16 の利用者の決定）。
- **前の run と goal の版を比べる理由（SP-LOOMP2RUN-023）。** 黒板は goal 1 つにつき 1 つで、goal を直したら新しい黒板で始める（設計文書「利用者へ返すとき」「黒板と run」）。子の台帳も `init` の時の goal の版を持ち、design は版が変わると拒む。違う版の run を許すと、子は古い goal で動くか途中で拒む。
- **todo の無い run を前の run にしない理由（SP-LOOMP2RUN-008）。** 前の `expand` が途中で落ちた run では `step` が流れておらず、どの子もその入力を受けていない。
- **書く順（SP-LOOMP2RUN-011）。** 判断ログ → `LOOM_RUN` → todo。どこで落ちても、run が外した段の行を欠いて始まらないため。

### 入力の契約（`LOOM_RUN`）

形の正本は API の `LOOM_RUN_SCHEMA`、値の決め方は SP-LOOMP2RUN-012〜015。

- **`measure` に定義の中身を持たせる理由。** 前の run と中身で比べ、verify に渡す値と比べる値を同じにする。写しのファイル `measure-<run>.json` は verify の `--measure` に渡す path のためにだけ置く。
- **`--spec` に symlink を受けない理由（SP-LOOMP2RUN-013）。** `refs` の path と指紋を、子が読むファイルと 1 対 1 にする。

### todo の展開

規則は SP-LOOMP2RUN-016〜021。外す判断は呼ぶ側（司令塔）が goal に照らして行い、loom は機械検査で照らすだけにする。外した段は ledger の判断ログの口 `log` で段ごとに 1 行を書く。`tests/loom-retro-prevent.test.mjs` が loom の `H.log` を禁じているのは mode の流れの前提なので、その照合の対象を mode の流れのコードに絞る。

## 子のスキルの入力

ケースを実装の設計からテストの設計へ移し（設計文書「変わるもの」17）、`test` の段を `impl` の段より先に回せるようにする。

### テストの設計（`TEST_DESIGN`）

形の正本は API の `TEST_DESIGN_SCHEMA`、規則は SP-LOOMP2CHILD-004・005。書く役は Workflow `test-run` の `test_designer`。人と audit は、この JSON をそのまま読む（写しの文書は作らない）。今の design の単位の `pins`・`repros` を、ファイルの `role` へ移す。テストのファイルに仕様の ID を書かせるのは、手 4 の `ids` で照らすため（2026-12-15 の利用者の決定）。

### 子の入力の前提

規則は SP-LOOMP2CHILD-006〜022。分かれ目は `init` では `--spec`、ほかのコマンドでは段の流れの台帳か `TEST_DESIGN` の在る無しで、段の名前と比べない（INV-3(c)）。段の名前と比べると、新しい段を足すたびに子を直す。

- **`restart` を台帳の無い子で拒む理由（SP-LOOMP2CHILD-015）。** `restart` は在る台帳を同期し直すコマンドで、台帳を作るのに要る `init` の入力（`--repo`・`--spec`）を受けない。
- **周 1 の `init` でも開いている指摘を渡す理由（SP-LOOMP2CHILD-016）。** 下流の段の周から持ち越された指摘や、`revive` の後の指摘が、周 1 から開いている。
- **`--layer-target` を `--target`・`--context` と一緒に受けない理由（SP-LOOMP2CHILD-019）。** 照らす先（仕様・goal）の欠陥も層つきで確かめた指摘にする。今の `--context` だけのファイルにある指摘は「参照のみ」になる。
- **verify と audit の CLI に足す引数**は SP-LOOMP2CHILD-017〜020。どれも渡さなければ今のまま動く（SP-LOOMP2CHILD-022）。
- **`claim_kind` の集合を段の data から `--claim-kind` で渡す理由（SP-LOOMP2RUN-001・SP-LOOMP2CHILD-019・039）。** `test` の段には再現できる実装が無いので、振る舞いという分類が当たらない（2026-12-16 の利用者の決定）。audit が段の名前と比べて集合を決めると INV-3(c) に当たり、段を足すたびに audit を直す。集合を段の data に置き、driver が渡す。
- **共通の部品**は SP-LOOMP2CHILD-023。driver と子、または子どうしが同じ値を要る導出を ledger の 1 つの関数に置く。片方だけを直すと、同じ呼び出しの完了や指摘の振り分けを、driver と子が違う値で判定するため。`runStagedCheck` は持ち主を呼ぶ側の `metaUrl` から導くので bind の類に置き、INV-2 を保つ。
- **`impl_key` のファイルの集合を `implFiles` にする理由（SP-LOOMP2CHILD-024）。** `impl_key` は「手 4 の検査の後に、この段が作るものが変わったか」を照らす指紋で、段が作るのは `DESIGN` の単位が持つファイルと `TEST_DESIGN` のファイルだけ。`test_uses` は単位が参照するだけで持たないファイルなので、入れると段の外の変化で手 4 を呼び直す。mode の流れは今の `impl_key` を変えないため `implFiles` を通さない。

### 仕様の ID

規則は SP-LOOMP2CHILD-026。今の写しを寄せる時期は次のとおり。
- draft の `doc-checks.mjs`: draft が loom の plugin に入る P5 で寄せる。今の draft は未公開で loom の plugin の外にあり、import できない。
- prd-spec の `doc_check.mjs`: P10 で消す（凍結中）。

## 指摘の記録

### 書く口

規則は SP-LOOMP2CHILD-027〜031。記録の欄を書き手に渡させず `call` の項から導くのは、driver が頼んでいない記録を書かせず、同じ鍵の記録を 1 つに保つため。引用と path を照らさないのは [規則 3](#3-引用と-path-は書き手が自分の-path-の空間で照らす) による。

### 書き手と `check` の名前

正本は ledger の登録簿。規則は SP-LOOMP2CHILD-032。段の流れの verify は `repro` の記録を書かない。再現の結果は audit の `record` が受理の判定で読む。

### 機械検査の指摘

規則は SP-LOOMP2CHILD-033〜038。層は設計文書「差し戻し」の「機械検査の指摘は、その検査を持つ生成物の層」に従う。1 件の単位を決めるのは、driver の判定は件数に依らないが、単位を決めないと同じ黒板から書く記録とその鍵が実装しだいで変わり、次の周の設計の役が受ける指摘に期待を置けないため。

### audit の `record`

規則は SP-LOOMP2CHILD-020・039・040。記録の重さを役の返した値のまま使い、旧い重さを小文字に直す変換を置かないのは、閉集合の外の値を黙って受けないため。`test` の段は振る舞いの指摘を返させない（[子の入力の前提](#子の入力の前提)）。

## 段の driver

### 部品

| 部品 | 置き場 | 責務 |
|---|---|---|
| 核 | `loom/scripts/stage-driver.mjs` | 純関数 `stageStep(snap) → 結果`、`todoProblems`、`dataProblems`。ファイルに触れない |
| CLI | `loom/scripts/loom-cli.mjs` の `expand`・`step` | 黒板を読んで `snap` を作り、核を呼び、todo と `LOOM_RUN` を書く |

`snap` は黒板（todo・記録・`LOOM_RUN`・goal）、子の契約と status、照らすものの今の指紋を持つ。返り値の形は SP-LOOMP2DRIVER-021。欄を閉じるのは、呼ぶ側（司令塔）が読む欄をそこだけにするため。

### 照らすものの指紋

値は SP-LOOMP2DRIVER-022。`test` の手 4 の鍵を repo からの相対 path にするのは、`implKey` の `files` と同じ形にし、repo の置き場所に依らない値にするため。

### 手の進め方

規則は SP-LOOMP2DRIVER-023〜029・048。todo と `LOOM_RUN` を値で書くのは、途中で落ちても次の `step` が同じ値を書き直せるようにするため。手の終わりに照らす順（呼び直し → 記録の path → 黒板 → 周の後）は、照らす前の対象の記録を path や周の判定に使わないため。

- **答えた後に子の `next` を返す理由（SP-LOOMP2DRIVER-006・014。2026-12-16 の利用者の決定）。** `answer` は止まりを外した子の台帳をそのまま続ける。始めのコマンド（`restart`・`reframe`・`before`・`full`）は台帳を同期し直し、test の `restart --step plan` は計画を作り直すので、答えを失う経路になる。子の status の `loom_call` が今の id で終わりも止まりも無いことは「子がその呼び出しを始めた」ことなので、答えた後と、止まる前の途中の `step` の両方で同じ `next` を返す。
- **終わった部分への `--failed` を普通の `step` と同じにする理由（SP-LOOMP2DRIVER-025）。** 子が complete や記録を書いてから CLI が 0 以外で終わると、`step` と `step --failed` で結果が分かれる。部分の終わりは id の証拠で決める（規則 1）ので、終わっていれば知らせより証拠を採る。
- **`step` の照らす順を 1 つに決める理由（SP-LOOMP2DRIVER-048）。** `end` の確かめを前提の比べより先に置かないと、`end` の後に goal や仕様が変わったとき終わりを書き直し、同じ問い合わせに同じ結果を返せない（PR-LOOMP2-019）。前提の比べを `--failed` より先に置くのは、前提が変わった run の子の失敗を `child_failed` にせず、前提の変化として返すため。

### 周の後

規則は SP-LOOMP2DRIVER-030〜037。周の数を持たずに記録から導くのは、数と記録が食い違う状態を作らないため。

### 終わる返しの理由

値の集合は API の `LOOM_RUN_SCHEMA`、使うときは SP-LOOMP2DRIVER-038。`upstream` は P3 で並べ直しが入るまでの暫定。

### 枠の固定

規則は SP-LOOMP2DRIVER-039。同じ（段・入り）の周の間で検査の枠が変わると、周 1 と周 2 の指摘を同じ物差しで比べられないため、差し替えずに止める。並べ直しで入り直したとき（P3）は新しい入りなので新しく書く。

### goal を照らし直さない

規則は SP-LOOMP2DRIVER-040・041。goal は run の中で変えない（意図 1）。契約の `sources` は引用元の本文の指紋で `version` に入っているので、引用元の変化は契約の書き直しを通して `goal_changed` で止まる。契約に映らない変化は loom からは見えない（引用元の path は goal の台帳にある）ので、そのことを毎回開示する。

### 開示

規則は SP-LOOMP2DRIVER-043。形は API の `REPORT_SCHEMA` の `disclosures`。外した段を先頭に出すのは、設計文書「todo の展開」の「報告の先頭」による。

## mode の流れとの両立

- 1 つの黒板では、どちらか一方だけを使う（SP-LOOMP2RUN-022）。
- 子の分かれ目は [子の入力の前提](#子の入力の前提)。

移行の間は、次のものが二重になる。

| 二重になるもの | 消す P |
|---|---|
| 流れを決めるコード: `decide` と `stageStep` | P7 |
| ケースの置き場: design の `cases` と `TEST_DESIGN` | P7 |
| 固定・再現のファイルの置き場: design の `pins`・`repros` と `TEST_DESIGN.files[].role` | P7 |
| `covers` が指すもの: goal の id と仕様の ID | P7 |
| 回数の上限: loom の `max_cycles`・`cycles#` と、段の 2 周 | P7 |
| 差し戻しの入口: 子の `rework` と `restart` | P7 |
| 受理の判定の再現の結果: mode の verify の status の全ての結果と、段の `reproResults` で選んだ結果 | P7 |
| `impl_key` のファイルの集合: mode の verify の `all_owned` と、段の `implFiles` | P7 |
| audit・verify の指摘: status の旧い形と、指摘の記録 | P7（設計文書の P7 の行に足す） |
| 仕様の ID の抽出: `specIds` と draft の写し | P5 |
| 仕様の ID の抽出: `specIds` と prd-spec の写し | P10 |

**pin だけの単位の変異の生き残り。** mode の流れは利用者に問う（#327）。段の流れは正本のとおり `full` の指摘にし、2 周で残れば `round_limit` で返す（SP-LOOMP2CHILD-037・SP-LOOMP2DRIVER-046）。

**段の流れの上限。** 同じ段の 2 周だけを反復の上限にする（設計文書「変わるもの」15、SP-LOOMP2DRIVER-046）。test・implement の `max_unit_rounds` は `rework` で数え、段の流れは `rework` を呼ばない（SP-LOOMP2DRIVER-047）ので当たらない。audit の `max_cycles` は 1 回の検証の中で読みが飽和するまで回す手順の上限で、回し直しの回数ではない。

## テストの構造

ケースと期待の値の正本は `traceability.config.json` の `scenarios` で、仕様の ID ごとに 4 つの分類（正常・回復・異常・境界）を持つ。当てない分類は理由を持つ。ケースの id は `P2-<群>-<番号>.<番号>` で、テストの名前の先頭に書く。テストの名前か本文に仕様の ID を書くと、`make traceability` が網羅を照らす。

**期待の値の決め方。** 期待は値そのものか、「入力を変えると変わる・変えないと変わらない」で書く。確かめる対象の関数で期待を作らない（testing.md）。指紋は固定の fixture の値を literal で持つ。

### 置き場

| 記号 | 置き場 | 何を動かすか |
|---|---|---|
| U | 純関数の単体（`stage-driver.test.mjs`、ledger の `*-p2.test.mjs`） | 核・ledger の pure を値で呼ぶ |
| C | 子の CLI の単体（各スキルの `p2-stage.test.mjs`） | 子の `main(argv)` と、その harness の `drive`（Workflow は `fakeAgent`） |
| W | driver の CLI の通し（`tests/loom-playbook.test.mjs`） | `expand`・`step` と偽物の子。記録を書く部分は本物の CLI |
| A | 一致の性質 | driver と子の実際の入口を同じ黒板で動かし、出た値を比べる。同じ関数を 2 回呼んで比べない（値がでたらめでも通るため） |
| FC | 偽物の契約 | 同じ黒板と呼び出しで、本物の子と偽物を動かして比べる |
| I | 本物の流れ | `step` が返した `command`・`args` を、そのまま本物の子の CLI に渡して回す |
| S | 静的な照合（`tests/loom-inv.test.mjs` など） | 静的であることそのものが目的のものだけ |

### 外部を切る所

| 外部 | 切る所 |
|---|---|
| LLM（Workflow の役） | 各スキルの harness の `fakeAgent`。Workflow の本文は `runWorkflow` で本物を流す |
| テストの実行（`--test`） | repo に置いた偽の道具 `tool.mjs` を `node` で流す（verify の harness の `TEST_ARGV`） |
| check（`--check`） | `["node","-v"]`（通る）・`["node","-e","process.exit(1)"]`（落ちる） |
| 実行の環境の失敗 | 在らない path の argv（`["/nonexistent/x"]`） |
| git・gh・ネットワーク | P2 の経路は呼ばない |

`node` は実行の環境そのものなので、外部のコマンドに数えない。

### 偽物の子の規則

- **偽物を置く所。** W で偽物を置くのは子を動かす部分（設計・LLM・再現・生成）だけにする。記録を書く部分は LLM を要さず決定的なので、本物の CLI で流す。本物の `audit record` の受理の判定と verify の status の `loom_call` を通すため。
- **受ける結果の集合。** 偽物は子とコマンドごとに受ける結果の集合を export し、集合の外の結果を受けたら投げる。集合は、本物の子で起こせる結果だけにする。W のケース（SP-LOOMP2DRIVER-024 など）が偽物に渡す結果は、この集合の中に限る。本物で起こせない止まり方を偽物に置くと、本物と違う振る舞いのまま driver のテストが通るため。
- **比べる欄。** FC は、同じ黒板と呼び出しから本物と偽物を別々の stateDir の写しで動かし、次を比べる。
  - 終了コードと、`out/<持ち主>/` の下に書いた契約のファイルの名前の集合。
  - status でない契約（`TEST_DESIGN`・`DESIGN`）は、ファイルのバイト。
  - status の契約は、driver の `snap` とほかの子が読む欄だけ: `stopped.stop`・`loom_call`・`questions[].id`、test の status の `design_version`・`units[].id`・`units[].tests_hash[]`、implement の status の `units[].impl_hash[]`、audit の確定の指摘の `{ id, layer, severity, claim_kind, evidence_level, paths }`、verify の再現の結果の `{ finding_id, verdict, evidence_level, loom_call }`。status の `events`・`calls`・`agents_total`・`cycle`・`pending`・`unseen`・時刻は比べない。
  - 偽物と harness の fixture の書き手が書く契約のファイルは、`contractText(data)` と同じバイトにする。
- **列で比べる。** 偽物の書いた status・契約の上で本物の記録を書く部分を流し、本物だけの列と同じ記録になることも比べる。偽物が後の本物の部分の入力として正しいことを確かめるため。

### mode の流れの退行

mode の流れの既存のテストは全て通り、main からの差分は次の「許す差分」だけにする（SP-LOOMP2CHILD-022）。

| ファイル | 許す差分 |
|---|---|
| ledger の `board.test.mjs` | F6 の表に `TEST_FINDINGS`・`DESIGN_FINDINGS` の行を足す |
| ledger の `surface.test.mjs` | `EXPECTED` と `KIND_KEYS`・`LEDGER_OPS` に P2 の export・種類・`writeFindings` を足す |
| ledger の `test-harness.mjs` | `validFindings` に `call` を足す |
| `tests/loom-retro-prevent.test.mjs` | `H.log` の照合を mode の流れのコードに絞る |
| 各子の `test-harness.mjs`、`tests/helpers/loom-inv*.mjs` | P2 の道具と、INV-3(b) の例外の fixture・検査を足す。今の道具の振る舞いは変えない |

## テストの計画

ケースは `traceability.config.json` の `scenarios` が持ち、各仕様書の「検証方法」の表が置き場とケースの id を引く。ケースの id は、削除したテストの設計の文書（commit `6fcb908d` の `docs/design/loom-p2-test-design.md`）と同じにしてあり、今あるテストとケースの対応はその文書で引ける。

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

7. **`FINDINGS_SCHEMA`。** 欄 `call` を足す。`run`・`entry`・`round`・`hand`・`check` は、書き手が渡さず `writeFindings` が `call` から導く。導出（`board.mjs`）は `call` を読まない。
8. **bind の類。** `writeFindings` を、段に結んだ Ledger のメソッドとして足す。
9. **登録簿。** `TEST_FINDINGS`・`DESIGN_FINDINGS`、`LOOM_RUN`、`TEST_DESIGN` を足す。status の共通の欄に `loom_call` を足す。`TEST_STATUS.design_version` は null を許す（`DESIGN` が無い `test` の段で、仮の値を入れないため）。
10. **pure の類。** 共通の部品（SP-LOOMP2CHILD-023）を足す。`classifyFindings` は loom から移し、引数を `(auditStatus, verifyStatus, run, key)` にする。`pinSets`・`reproSets` に `TEST_DESIGN` の形を受けさせる。指摘の種類の語彙 `CLAIM_KINDS` を語彙の行に足す（段の data と audit が読む）。
11. **「書く時点」の節。** 「P2 の driver は `reorder` を受けたら返し」を、上の 4 の扱いに書き直す。
12. **LLM の引用の照合の置き場。** 設計文書は「scripts は、引用がその層の生成物のファイルにあることを確かめる」とする。その照合を、書き手（audit）が自分の path の空間で行う形にする（[規則 3](#3-引用と-path-は書き手が自分の-path-の空間で照らす)）。
13. **テストの置き場。** 子のスキルに共通の部品の写しが無いことは、静的な照合でなく、driver と子を実際の入口から動かして値を比べる一致の性質（[テストの構造](#テストの構造) の A）で照らす。写しが無くても値が食い違う形（同じ値を別の入力から導く関数）は、静的な照合では拾えないため。

### 用語を直す点

14. **「周」の終わり。**
    - 設計文書は、周を「手 2 か手 4 で指摘が出たとき、または合格したときに終わる」とする。
    - P2 では、照らした対象が照らした後に変わったとき（呼び直し）も周を終えて次の周へ進む（2026-12-16 の利用者の決定）。周 2 の軽い指摘だけの手 2 は、開示して同じ周の手 3 へ進む（SP-LOOMP2DRIVER-035）。
    - P2 の PR で、設計文書の用語の「周」を、この文書の冒頭の用語の定義に直す。

## 利用者の判断が要る点

### 決めたこと（呼ぶ側の決定）

- **照らす ID の範囲。** 渡した仕様の、全ての `SP-` の ID を照らす。
- **run の中で仕様の指紋が変わったとき（2026-12-15 の利用者の決定）。** 止めて `ref_changed` で `end` を書く。利用者は `expand` で新しい run を始める。
- **テストのファイルに SP の ID を書かせる（2026-12-15 の利用者の決定）。** 手 4 の `ids` で照らす。
- **振る舞いの指摘の再現。** P2 に入れる。`impl` の手 4 で `full` → LLM → 再現 → 記録の順に流し、記録には受理の判定の `required` だけを入れる。
- **goal の引用元のファイルの変化。** 設計文書「変わるもの」9 に従い、照らし直さず確かめもしないことを毎回開示する。
- **run-2 の入力が前の run と違うとき（2026-12-16 の利用者の決定）。** 子の台帳を作り直さずに拒む（SP-LOOMP2RUN-009）。
- **答えた後に `step` が返すコマンド（2026-12-16 の利用者の決定）。** 同じ id で子の `next` を返す（SP-LOOMP2DRIVER-006・014）。
- **`test` の段の振る舞いの指摘（2026-12-16 の利用者の決定）。** `--stage test` の audit は `claim_kind` を `doc_mismatch` に限る（SP-LOOMP2RUN-001・SP-LOOMP2CHILD-039）。
- **呼び直しの上限（2026-12-16 の利用者の決定）。** 呼び直しも周を 1 つ使い、2 周の上限で止める。新しい上限は足さない（SP-LOOMP2DRIVER-005）。

### 未決

未決は各文書の `.tbd.json` が持つ。

- **呼び直した周の記録と周の後の黒板の整合**（TBD-SLOOMP2DRIVER-002）。照らす前の対象の周の記録が残り、上流・持ち主の無い層・外した段の指摘があると `boardProblems` が崩れと判定する。
- **PR-LOOMP2-011 の文面と呼び直しの上限**（TBD-RLOOMP2-002）。周 2 の呼び直しは、やり直さずに `round_limit` で終える。
