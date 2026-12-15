# loom P2: テストの設計

[P2 の詳細設計](loom-p2-stage-driver.md)（以下 SD）・[設計文書](loom-playbook.md)（以下 PB）の P2 の範囲・ledger の [api.md](../../plugins/loom/skills/ledger/references/api.md)（以下 API）の P2 の節から、P2 のテストのケースを導く。ケースは仕様の項目ごとに、入力の分割と境界から決め、今のテストの筋書きからは導かない。

- 出典の行は commit `ce28ff69` の行を指す（`SD:47` は SD の 47 行目）。
- 正本の文はここに写さず、行で指す。期待が正本で決まらない所は、推定で埋めずに [正本で決まらない所](#正本で決まらない所) に挙げる。
- 規約は [テスト](../guidelines/testing.md) に従う。外部のコマンド・ネットワーク・LLM には依らない（[外部を切る所](#外部を切る所)）。

## 目次
- [ケースの書き方](#ケースの書き方)
- [外部を切る所](#外部を切る所)
- [仕様の項目](#仕様の項目)
- [項目ごとのケース](#項目ごとのケース)
- [一致の性質](#一致の性質)
- [偽物の子の契約](#偽物の子の契約)
- [本物をつないだ流れ](#本物をつないだ流れ)
- [mode の流れの退行](#mode-の流れの退行)
- [今あるテストとの対応](#今あるテストとの対応)
- [網羅の表](#網羅の表)
- [正本どうしの食い違い](#正本どうしの食い違い)
- [正本で決まらない所](#正本で決まらない所)

## ケースの書き方

- **項目の ID** は `P2-<群>-<番号>`。群は `R`（3 つの規則）・`H`（手の表）・`D`（data）・`E`（`expand`）・`C`（子の入力）・`F`（指摘の記録）・`V`（driver）・`M`（mode）・`L`（ledger の P2）・`K`（PB の完了の確認）。
- **ケースの ID** は項目の ID に `.<番号>` を足す（例 `P2-R1-1.3`）。テストの名前の先頭にこの ID を書く（今の `K1a`・`O1` の流儀と同じ）。
- **観点** は testing.md の 4 つで、`正`（正常）・`準`（準正常）・`異`（異常）・`境`（境界）と書く。項目の表の「当てない観点」の欄に、当てない観点と理由を書く。
- **置き場（層）** は次の 7 つ。

| 記号 | 置き場 | 何を動かすか |
|---|---|---|
| U | 純関数の単体（`stage-driver.test.mjs`、ledger の `*-p2.test.mjs`） | 核・ledger の pure を値で呼ぶ |
| C | 子の CLI の単体（各スキルの `p2-stage.test.mjs`） | 子の `main(argv)` と、その harness の `drive`（Workflow は `fakeAgent`） |
| W | driver の CLI の通し（`tests/loom-playbook.test.mjs`） | `expand`・`step` と、[偽物の子](#偽物の子の契約)。記録を書く部分は本物の CLI |
| A | 一致の性質（`tests/loom-p2-agreement.test.mjs`。新しく足す） | driver と子の実際の入口を同じ黒板で動かし、出た値を比べる |
| FC | 偽物の契約（`tests/loom-p2-fake-contract.test.mjs`。新しく足す） | 同じ黒板と呼び出しで、本物の子と偽物を動かして比べる |
| I | 本物の流れ（`tests/loom-p2-flow.test.mjs`。新しく足す） | `step` が返した `command`・`args` を、そのまま本物の子の CLI に渡して回す |
| S | 静的な照合（`tests/loom-inv.test.mjs` など） | 静的であることそのものが目的のものだけ |

- **負例** は「拒む照合」の欄に、どの照合が拒むか（関数・スキーマ・CLI の照合の名前）を書く。終了コードと、書かないファイルも期待に書く。
- **期待値** は正本から決め、検査の対象の処理で作らない（testing.md）。同じ導出を ledger の関数で作り直して比べることはしない。指紋の値は、正本の式どおりに node の `crypto` から作るか、「入力を変えると変わる・変えないと変わらない」で書く。

## 外部を切る所

| 外部 | 切る所 | 今ある道具 |
|---|---|---|
| LLM（Workflow の役） | Workflow の `agent()` を、各スキルの harness の `fakeAgent`（役の出力を手で決める関数）にする。Workflow の本文は `runWorkflow` で本物を流す | 各スキルの `scripts/test-harness.mjs` の `runWorkflow`・`fakeAgent`・`drive` |
| テストの実行（`--test`） | repo に置いた偽の道具 `tool.mjs` を `node` で流す（`TEST_ARGV`）。`*.test.mjs` を import し、投げれば 1 で終わる | verify の harness の `TEST_ARGV`・`toolText`・`TESTS` |
| check（`--check`） | `["node","-v"]`（通る）・`["node","-e","process.exit(1)"]`（落ちる） | 今の verify のテストと同じ |
| 実行の環境の失敗 | 在らない path の argv（例 `["/nonexistent/x"]`）。spawn が失敗する | 新しい値。外部のコマンドは要らない |
| git・gh・ネットワーク | P2 の経路は呼ばない。呼ぶ子の経路があれば、その子の今の harness の切り方に従う | — |

`node` は実行の環境そのものなので、外部のコマンドに数えない（今の verify のテストと同じ扱い）。

## 仕様の項目

「当てない観点」は、その項目に当てない観点と理由。空欄は 4 つ全てに当てる。

### R: 3 つの規則

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-R1-1 | SD:47-48 | id は黒板の中で一意の `c<連番>`。前の run の `calls` の最大の次から振る | — |
| P2-R1-2 | SD:47、API:499 | `call` を返す前に `LOOM_RUN.calls` に `{ id, stage, entry, round, hand, part, check?, sig }` を足す | — |
| P2-R1-3 | SD:51-53 | 子は `--loom-call` の id を、記録の `call` か status の `loom_call` に残す | — |
| P2-R1-4 | SD:54-56 | 終わりの判定: 記録を書く部分は記録の `call`、子を動かす部分は status の complete と `loom_call` | — |
| P2-R1-5 | SD:57 | 前の id の complete は、まだ流していない呼び出し。同じ `call` を返す | 異: 拒む入力が無い（どの黒板でも値を返す） |
| P2-R1-6 | SD:58-59 | 呼び直し: 手 2・4 の部分が全て終わった時、その手の部分の呼び出し（最後に初めから返し直した後のもの）の `sig` のどれかが今の指紋と違えば、その手を初めから新しい id で返す。周は進めない | — |
| P2-R2-1 | SD:65 | 答えて続く問い: `end` を書かず run は続き、答えた後は同じ呼び出しが続く | — |
| P2-R2-2 | SD:66 | 終わる返しは `end` を必ず書く | — |
| P2-R2-3 | SD:68 | 全ての項目が `passed` か `skipped` なら `end`（`complete`）を書き `stop: 'complete'` | 異: 拒む入力が無い |
| P2-R2-4 | SD:70-72 | 終わる返しの後、同じ黒板で新しい run を始められる（playbook を選び直せる） | — |
| P2-R3-1 | SD:76、SD:110・115・124・128 | driver は LLM の部分ごとに、表の層ごとの表記を `--layer-target` で渡す | 準: 再試行・回復の経路が無い |
| P2-R3-2 | SD:77、SD:81-85 | audit は表記を自分で解いて `quoteProblem` で照らし、記録の `path` は受けた表記のまま | — |
| P2-R3-3 | SD:78 | driver は、LLM の記録の `path` がその層に渡した表記の集合に入るかだけを照らす。全ての層に当て、外れたら `bad_record` | — |
| P2-R3-4 | SD:79 | `contract:` の引用は `contractText` の本文で照らす | 準: 再試行の経路が無い |

### H: 手の表

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-H-1 | SD:104-116 | `test` の段の部分の順と、始めのコマンド・引数 | 異: 表は入力を拒まない（拒むのは E・F の照合） |
| P2-H-2 | SD:118-130 | `impl` の段の部分の順と、始めのコマンド・引数 | 異: 同上 |
| P2-H-3 | SD:99-102 | 子の台帳の在る無しで `init` と `restart`・`before`・`full`・`reframe` を分ける | 異: 同上 |
| P2-H-4 | SD:135 | 機械の部分は全て流す | 異: 同上 |
| P2-H-5 | SD:136 | 機械の記録に指摘があれば、その手の LLM・再現・記録を返さずに周を終える | 異: 同上 |
| P2-H-6 | SD:138-140 | `needsRepro` が空でないとき再現を返す | 異: 同上 |
| P2-H-7 | SD:141 | 再現は 1 つの手に 1 回だけ。後に残る `needsRepro` は記録に入れず開示 | 異: 同上 |
| P2-H-8 | SD:142 | 再現の部分は `impl` の手 4 だけ | 異: 同上 |
| P2-H-9 | SD:144-146 | `audit record` が記録に入れるのは `required` だけ。再現を持たない手では振る舞いの指摘は根拠の段 4 以上だけ | — |
| P2-H-10 | SD:148 | 手 2 に今の段の層の指摘が出た周では手 3 を返さない | 異: 同上 |

### D: data

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-D-1 | SD:159-165 | `STAGES` の `targets`・`parts`・`requires` の値 | 準: 値の表で経路が無い |
| P2-D-2 | SD:168 | `analyze`・`prd`・`spec`・`check` は `parts: null` | 準・異: 同上 |
| P2-D-3 | SD:170、PB:153-157 | `PLAYBOOKS` は 3 つで、項は `{ id, stages, when }` | 準・異: 同上 |
| P2-D-4 | SD:152 | 値は入れ子まで凍結 | 準・境: 凍結の有無の 2 値 |
| P2-D-5 | SD:154-157 | 段・層・基準の種類・`check` の名前は ledger から読み、写さない | 準: 経路が無い |
| P2-D-6 | SD:172-178 | `dataProblems` の条件 | 準: 経路が無い |
| P2-D-7 | SD:201 | `INPUT_FLAGS` は `expand` の入力の全て（`repo`・`spec`・`check`・`test`・`measure`）を持つ | 準・異: 値の表 |
| P2-D-8 | SD:166、SD:177 | 段の `inputs`（`[{ flag, when? }]`。`test` は `[{ flag: 'test' }]`、`impl` は `[{ flag: 'measure', when: 'numeric' }]`、ほかは `[]`）と、`dataProblems` の照合（`flag` は `INPUT_FLAGS`、`when` は `CRITERION_KINDS` の鍵） | 準: 経路が無い |

### E: run を始める

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-E-1 | SD:190-193 | 始めてよい黒板（goal の照合済み・mode の台帳が無い・前の run が無いか `end` を持つ） | — |
| P2-E-2 | SD:194-203 | 前の run と入力（spec の path の集合・`repo`・`check`・`test`・`measure` の中身）を比べ、違えば何も書かずに拒み、違う欄を全て `problems` に挙げる | — |
| P2-E-3 | SD:206 | 番号は前の run の次。`LOOM_RUN` があって同じ番号の todo が無ければ同じ番号で書き直す | — |
| P2-E-4 | SD:207-209 | 書く順は判断ログ → `LOOM_RUN` → todo。書き直しで同じ行を重ねない | — |
| P2-E-5 | SD:213-224 | `expand` が書く `LOOM_RUN` の欄 | — |
| P2-E-6 | SD:226 | `--spec` は repo の中の通常のファイルで、`SP-` の ID を 1 つ以上持つ | — |
| P2-E-7 | SD:227 | `--test` が要るかは外さない段の `inputs` から導く（`test` を外さないとき必須） | 準: 経路が無い |
| P2-E-8 | SD:227-228 | `--measure` が要るかは外さない段の `inputs` から導く（`numeric` の基準があり `impl` を外さないとき必須）。`measure-<n>.json` へ 1 回だけ写し、`step` は書かない | — |
| P2-E-9 | SD:232 | todo の展開（`pending`・`skipped` と `reason`、playbook の順） | 異: E-10〜12 が持つ |
| P2-E-10 | SD:238 | T1 | 準: 経路が無い |
| P2-E-11 | SD:239 | T2 | 準: 同上 |
| P2-E-12 | SD:240、PB:146-149 | T3 | 準: 同上 |
| P2-E-13 | SD:234、API:360 | 拒むと何も書かず終了コード 2、問題の全てを返す。外した段は判断ログに `kind: skip` で段ごとに 1 行 | — |
| P2-E-14 | SD:188-189、SD:200 | 「前の run」は todo を持つ最後の run。todo の無い run は前の run にしない。todo を持つ run が無ければ比べない | 準: 経路が無い |
| P2-E-15 | SD:198-199 | 比べるのは `LOOM_RUN` に書く値どうし。`repo` は realpath、spec の path はその `repo` からの相対にしてから比べる。集合で比べるのは spec の path だけで、`check` は argv の列として順も比べる | 準: 経路が無い |

### C: 子の入力

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-C-1 | SD:248-265 | `TEST_DESIGN` の欄（`version` は `files` と `spec` の canon の sha の 16 桁） | 準: 経路が無い |
| P2-C-2 | SD:268 | テストの名前か本文に、ケースの `covers` の SP の ID を書く（手 4 の `ids` が照らす） | 準: 同上 |
| P2-C-3 | SD:272 | 子の分かれ目は `TEST_DESIGN` の在る無しと引数だけで、段の名前と比べない（INV-3(c)） | 準・境: 静的な照合 |
| P2-C-4 | SD:276 | test `init` の行 | 準: 経路が無い |
| P2-C-5 | SD:277 | test の単位の行（`design_hash` はファイルの項の canon の sha の 16 桁） | 異: 拒む入力が無い |
| P2-C-6 | SD:278 | test `test_writer` の inputs の行 | 異: 同上 |
| P2-C-7 | SD:279 | design `init` の行 | 準: 経路が無い |
| P2-C-8 | SD:280 | implement の行（テストが揃ったか） | 準: 同上 |
| P2-C-9 | SD:281 | verify `syncState` の行 | 異: 拒む入力が無い |
| P2-C-10 | SD:282、SD:284 | `impl_key` の行 | 異: 同上 |
| P2-C-11 | SD:286、API:137・142 | `pinSets`・`reproSets` が `TEST_DESIGN` の `role` を受ける | 準・異: pure で経路と拒みが無い |
| P2-C-12 | SD:287・289、API:178 | `restart`: 止まりを外し、`loom_call` を書き、黒板から同期し直す。開いた呼び出しは `dropCall` で閉じる。test の `--step plan\|write` | — |
| P2-C-13 | SD:290-291 | `--stage`: `openFindings(todo, records, 段)` を設計の役へ渡す。周 1 の `init` でも渡す | 異: 拒む入力が無い |
| P2-C-14 | SD:292 | 段の流れは `rework` を呼ばない | 準・異・境: 返すコマンドの集合の性質 |
| P2-C-15 | SD:298 | verify `init`・`before`・`full` の `--stage`・`--loom-call`: 記録を書き、status の `loom_call` を書く | — |
| P2-C-16 | SD:299 | verify `repro` の `--loom-call`: status と再現の結果の各項に `loom_call`。指摘は `--phase` の audit の status から読み、再現するのはその鍵の `needsRepro`。空なら役を起動せず、結果を足さずに status を complete で書く | — |
| P2-C-17 | SD:300 | audit `init`・`reframe` の `--stage`・`--loom-call`・`--layer-target` | — |
| P2-C-18 | SD:301、SD:388 | audit `record`: `classifyFindings` の `required` を書く | — |
| P2-C-19 | SD:302 | test・design の `check` | — |
| P2-C-20 | SD:294 | 足す引数を渡さなければ今のまま動く | 異: 拒む入力が無い |
| P2-C-21 | SD:304-308 | 共通の部品: driver と子が両方要る導出は ledger の 1 つの関数だけが持つ | 準: [一致の性質](#一致の性質) で照らす |
| P2-C-22 | SD:309-310、API:174 | `implFiles(design, testDesign)`: `DESIGN` の単位の `paths` と `TEST_DESIGN` の path の和を、重ねずに文字列の既定の順で返す。null の引数は空。`test_uses` を入れない | 準・異: pure |
| P2-C-23 | SD:312、API:175 | `reproResults`: `loom_call` の項が `part: 'repro'` で鍵（段・入り・周・手）が一致する再現の結果。同じ指摘の id に複数あれば `calls` で後の id。`verifyStatus` が null なら空 | 異: pure |
| P2-C-24 | SD:316 | `--layer-target` は `--target`・`--context` と一緒に受けない。表記を解いた全てのファイルを検査の対象にする | 準: 経路が無い |
| P2-C-25 | SD:320-323、API:170 | `specIds`: 重ねずに出た順 | 準・異: pure |
| P2-C-26 | SD:288 | 台帳の無い子の `restart` は拒む（終了コード 2、何も書かない） | 準: 経路が無い |

### F: 指摘の記録

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-F-1 | SD:333 | 段に結ばない手がかりの `writeFindings` は `LedgerError` | 準・境: 2 値 |
| P2-F-2 | SD:335、API:464 | `call` の照合（`calls` に在る・段が同じ・記録を書く部分・`method` が部分の方法） | 準: 経路が無い |
| P2-F-3 | SD:336-340 | 記録の欄の導き方 | 異: F-2 が持つ |
| P2-F-4 | SD:341 | 同じ（run・entry・round・hand・check）の記録は書き直せる | 異: F-2 が持つ |
| P2-F-5 | SD:342 | 引用と path は照らさない（形は `FINDINGS_SCHEMA` が照らす） | 準: 経路が無い |
| P2-F-6 | SD:346-353、API:471-476 | 書き手と `check` の名前の表。P2 は verify の `repro` の記録を書かない | 準: 経路が無い |
| P2-F-7 | SD:363、SD:359 | `cases`: 仕様の ID がどのケースの `covers` にも無い（1 件は欠けた ID） | 準: 経路が無い（F-7〜F-18 で同じ。1 件の単位は SD:359 と表の列） |
| P2-F-8 | SD:364 | `cases`: `covers` の ID が仕様に無い | 同上 |
| P2-F-9 | SD:365 | `cases`: goal の `repro`・`invariant` の基準で、その `role` のファイルが無い | 同上 |
| P2-F-10 | SD:366 | `cases`: `path` が重なる | 同上 |
| P2-F-11 | SD:367 | `before`: `case`・`repro` のファイルが実装の前に通った | 同上 |
| P2-F-12 | SD:368 | `before`: `pin` のファイルが実装の前に落ちた | 同上 |
| P2-F-13 | SD:369 | `before`: 実装の前の結果を読めない | 同上 |
| P2-F-14 | SD:370 | `ids`: `TEST_DESIGN` のファイルが `TEST_STATUS` に指紋を持たない | 同上 |
| P2-F-15 | SD:371 | `ids`: ファイルの中身にケースの SP の ID が無い。一部だけ在るときも指摘（1 件はファイル、欠けた ID を全て `claim` に挙げる） | 同上 |
| P2-F-16 | SD:372 | `units`: 仕様の ID がどの単位の `covers` にも無い | 同上 |
| P2-F-17 | SD:373 | `units`: `TEST_DESIGN` の path が、ちょうど 1 つの code の単位の `tests` に無い | 同上 |
| P2-F-18 | SD:374 | `full`: check・実装の後のテスト・変異・通しの実行・数値・固定と再現のファイルの失敗 | 同上 |
| P2-F-19 | SD:376-380 | 指摘にしないもの（`before` の環境の失敗は verify の止まり、数値の判断不能は `needs_input`） | 境: 2 つの分岐だけ |
| P2-F-20 | SD:386 | audit は `--stage` のとき層と重さを閉集合で返させる。旧い 5 層の `layer` は null | 準: 経路が無い |
| P2-F-21 | SD:387 | 役の path はその層の表記のどれか。表記を解いたファイルで引用を照らし、通らない指摘を確かめた指摘にしない | 準: 同上 |
| P2-F-22 | SD:388 | `record` は `required` を書く。旧い重さを小文字に直さない | 準: 同上 |
| P2-F-23 | SD:389 | audit に `--repo` を渡さず、repo の根は `LOOM_RUN.repo` | 準・異: 同上 |

### V: 段の driver

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-V-1 | SD:405-410 | `step` の返り値の 3 つの形。欄はこれで閉じる（`reason` は `complete` では持たず、`from`・`cause` は `upstream` だけ）。拒むときの出力は `{ ok: false, error, problems? }` | 準: 経路が無い |
| P2-V-2 | SD:415-423 | 照らすものの指紋の表（5 行） | 準・異: 値の表 |
| P2-V-3 | SD:427 | 周の前の `boardProblems` が空でなければ `board` | 準: 経路が無い |
| P2-V-4 | SD:429-432 | 子の止まり（`needs_input`・`limit`・`blocked`） | — |
| P2-V-5 | SD:433 | `step --failed <id>` | — |
| P2-V-6 | SD:434-438 | 手 2・4 の部分が全て終わった時の照らす順（呼び直し → path → `boardProblems` → `afterRound`） | 準: 順の性質 |
| P2-V-7 | SD:439 | todo を書いてから `LOOM_RUN` を書く。値で書くので、落ちても次の `step` が同じ値を書き直す | — |
| P2-V-8 | SD:441 | 段を `in_progress` にするのは入りの周 1 の手 1 を返す時 | 異: 拒む入力が無い |
| P2-V-9 | SD:445 | 周の後、先に `revive` の段を `pending` にし `reason` を消す | 異: 同上 |
| P2-V-10 | SD:449 | `unplaceable` で `layers` に `goal` → 終わる返し 1（`goal_layer`） | 準: 経路が無い（V-10〜V-16 で同じ） |
| P2-V-11 | SD:450 | `unplaceable`、それ以外 → `unplaceable` | 同上 |
| P2-V-12 | SD:451、PB:129 | `reorder` → `upstream`。`from`・`cause` を返り値に載せ、`reorders` を書かない | 同上 |
| P2-V-13 | SD:452 | `none`・開いている指摘が無い → 手 2 なら手 3、手 4 なら `passed` と次の段、次が無ければ `complete` | 同上 |
| P2-V-14 | SD:453 | `none`・在る・周 1 → 周 2 の手 1 | 同上 |
| P2-V-15 | SD:454 | `none`・周 2・全て `medium`・`low` → 開示して合格 | 同上 |
| P2-V-16 | SD:455 | `none`・周 2・`block`・`high` が在る → `round_limit` | 同上 |
| P2-V-17 | SD:457 | 周の数は `stageRounds` から導く | 異: 拒む入力が無い |
| P2-V-18 | SD:459-477 | 終わる返しの `end.kind` と `reason` の列挙 | 準: 経路が無い |
| P2-V-19 | SD:481-486 | 枠を入りで `frames` に書き、同じ入りで変われば `frame_changed`、差し替えない | 準: 同上 |
| P2-V-20 | SD:491-492 | goal の契約の `version` が `goal_version` と違えば `goal_changed` | 準: 同上 |
| P2-V-21 | SD:490、SD:493 | run の中で goal の照合を呼ばない | 異: 拒む入力が無い |
| P2-V-22 | SD:472、SD:582 | `refs` の指紋が違えば `ref_changed` | 準: 経路が無い |
| P2-V-23 | SD:495-502 | `disclosures` の 4 つと順 | 異: 拒む入力が無い |
| P2-V-24 | SD:479 | 終わる返しの `findings` は開いている指摘 | 異: 同上 |
| P2-V-25 | SD:412 | `end` の後の `step`: `--failed` の有無によらず何も書かず、`end` から同じ終わる返しを返す。`findings`・`disclosures`・`from`・`cause` は黒板から導き直す | — |
| P2-V-26 | SD:413 | `--failed` の id: `end` が無く、渡した id が `calls` の最後の項でなければ、何も書かずに拒む（終了コード 2） | 準: 経路が無い |

### M: mode の流れとの両立

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-M-1 | SD:506 | mode の `init` は `LOOM_RUN` があれば拒み、`expand` は mode の台帳があれば拒む | 準: 経路が無い |
| P2-M-2 | SD:525 | pin だけの単位の変異の生き残りは `full` の指摘（層 `impl`・`block`）で、2 周残れば `round_limit` | 準: 経路が無い |
| P2-M-3 | SD:527-529 | 段の流れの上限は同じ段の 2 周だけ。`max_unit_rounds` に当たらない。audit の `max_cycles` は既定のまま渡し、止まれば `child_limit` | — |
| P2-M-4 | SD:39、SD:294 | mode の流れは今のまま動く | 異・境: 既存のテストが持つ |
| P2-M-5 | SD:285、SD:314、API:179 | mode の流れ: verify の `impl_key` は `implFiles` を通さず今の `all_owned`（`paths`・`tests`・`test_uses`）で作る。`classifyFindings` は `run`・`key` を null で呼び、再現の結果を全て使う | 準: 経路が無い |

### L: ledger の P2

| ID | 出典 | 項目 | 当てない観点 |
|---|---|---|---|
| P2-L-1 | API:454 | `FINDINGS_SCHEMA` の `call` | 準: 経路が無い |
| P2-L-2 | API:452、API:471-476 | 書き手ごとの名前の型が自分の `check` だけを受け、重ならない。`FINDING_CHECKS` は登録簿から導く | 準: 同上 |
| P2-L-3 | API:497-501 | `LOOM_RUN_SCHEMA` | 準: 同上 |
| P2-L-4 | API:505-510 | `TEST_DESIGN_SCHEMA` | 準: 同上 |
| P2-L-5 | API:284 | status の共通の欄 `loom_call`（任意） | 準: 同上 |
| P2-L-6 | API:303 | `TEST_STATUS.design_version` は null を受ける | 準: 同上 |
| P2-L-7 | API:172 | `CALL_ID` | 準: 同上 |
| P2-L-8 | API:173 | `PART_HANDS`・`PART_METHOD` | 準: 同上 |
| P2-L-9 | API:176 | `contractProblems` は投げずに問題の列を返し、`writeContract` と同じ照合 | 準: 同上 |
| P2-L-10 | API:177 | `contractText` は `writeContract` が書くバイトと同じ | 準・異: 同上 |
| P2-L-11 | API:178 | `dropCall` | — |
| P2-L-12 | API:179、SD:138・313 | `classifyFindings(auditStatus, verifyStatus, run, key)`（分け方は loom の references/design.md の「受理の判定」の表）。`run`・`key` は両方 null か両方を渡し、片方だけなら `LedgerError` | 準: 経路が無い |
| P2-L-13 | API:103-110 | `runStagedCheck`（照合を先に済ませ、外れたら `compute` を呼ばない。status の `loom_call` を書かない） | — |
| P2-L-14 | API:171 | `implKey` | 準・異: pure |
| P2-L-15 | API:360 | 判断ログの `kind` に `skip` | 準: 経路が無い |
| P2-L-16 | API:42 | `SURFACE` の分類（`runStagedCheck` は bind、P2 の pure） | 準・異・境: 静的な照合 |
| P2-L-17 | API:723 | INV-3(b) の例外: `contractProblems` の第 1 引数の `KIND` だけを許す | 準: 静的な照合 |
| P2-L-18 | API:327-330、API:442 | 登録簿に `TEST_FINDINGS`・`DESIGN_FINDINGS`・`LOOM_RUN`・`TEST_DESIGN`。`LOOM_RUN` は `nameOf`・`sequence` を持つ | 準: 経路が無い |

### K: PB の P2 の完了の確認

PB:263 の「完了の確認」の列。中身は SD の項目と同じ規則なので、項目は対応だけを持ち、ケースは対応先と共有する。

| ID | 出典 | 項目 | 対応する SD の項目 |
|---|---|---|---|
| P2-K-1 | PB:263 | テストが合格してから実装へ進む | V-13、H-5 |
| P2-K-2 | PB:263 | 指摘を設計へ戻す | V-14、V-15、H-10、C-13 |
| P2-K-3 | PB:263 | 2 周目で返す | V-15、V-16、R2-4 |
| P2-K-4 | PB:263、PB:146-149 | 外す段の負例（基準の種類が要る段を外した todo を拒む） | E-11、E-12、E-13 |

## 項目ごとのケース

列は「ケース・観点・入力（分割と境界）・期待・拒む照合・置き場」。黒板の既定は、goal の基準が `none` だけ、仕様 `docs/spec.md` が `SP-A-1`・`SP-A-2` の 2 つ、`create` で `prd`・`spec` を外す。

### R のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-R1-1.1 | 正・境 | 前の run が無い黒板の最初の `step` | `id` は `c1` | — | W |
| P2-R1-1.2 | 境 | run-1 の `calls` が `c1`〜`c3` で `end` 済み。run-2 の最初の `step` | `c4` | — | W・I |
| P2-R1-1.3 | 境（飛び番） | run-1 の `LOOM_RUN.calls` を `c1`・`c3`（`c2` が無い）で置き、`end` 済み | run-2 の最初は `c4`（件数 + 1 の `c3` ではない） | — | W |
| P2-R1-1.4 | 境（0 件） | run-1 の最大 `c5`。run-2 は最初の `step` で `goal_changed` になり `calls` が 0 件 | run-3 の最初は `c6` | — | W |
| P2-R1-1.5 | 異 | run-1 の子の status が `loom_call: c1`・complete のまま残る。run-2 の最初の呼び出しも test の設計 | run-2 の id は `c1` でない。続く `step` は同じ呼び出しを返す（前の run の status で終わったとしない） | 規則 1 の終わりの判定 | W・I（I-3） |
| P2-R1-1.6 | 正 | [本物の流れ](#本物をつないだ流れ) の全ての run | 全ての `run-*.json` の `calls[].id` が `CALL_ID` に合い、黒板の中で重ならない | — | I |
| P2-R1-2.1 | 正 | 各部分を返した直後の `LOOM_RUN` | `calls` の最後の項の `id`・`stage`・`round`・`hand`・`part` が返り値と等しく、`entry` は `stageEntry` の値 | — | W |
| P2-R1-2.2 | 境 | 部分の 6 種 | `check` は `machine`・`record` の項だけが持ち（`record` は `llm`）、他は持たない | `LOOM_RUN_SCHEMA` | W |
| P2-R1-2.3 | 準 | 終わっていない呼び出しで `step` を 2 回 | 同じ `id` を返し、`calls` の項数は増えない | — | W |
| P2-R1-3.1 | 正 | 記録を書く部分（test `check`、design `check`、verify `before`・`full`、audit `record`） | 記録の `call` が渡した id | — | C・FC |
| P2-R1-3.2 | 正 | 子を動かす部分（test・design・implement の `init`・`restart`、audit の `init`・`reframe`、verify の `repro`） | 子の status の `loom_call` が渡した id | — | C・FC |
| P2-R1-3.3 | 正 | verify `init --mode before`・`before`・`full` | 記録の `call` と status の `loom_call` の両方が渡した id（SD:298） | — | C・FC |
| P2-R1-3.4 | 異 | `--loom-call` に `C1`・`c0`・`c01`・`1`・空 | 各子が終了コード 2、記録も status も書かない | 子の引数の照合（`CALL_ID.pattern`） | C |
| P2-R1-4.1 | 正 | 機械の部分で、今の id の記録が在る | 次の部分を返す | — | W |
| P2-R1-4.2 | 境 | 機械の部分で、記録が無く、子の status が complete・`loom_call` が今の id | 同じ `call` を返す（記録を書く部分は status で終わらない） | 規則 1 | W |
| P2-R1-4.3 | 正 | 子を動かす部分で、status が complete・`loom_call` が今の id | 次の部分を返す | — | W |
| P2-R1-4.4 | 境 | 子を動かす部分で、status が complete で `loom_call` が無い | 同じ `call` を返す | 規則 1 | W |
| P2-R1-4.5 | 境 | 子を動かす部分で、今の id の記録だけが在る（status は前の id） | 同じ `call` を返す | 規則 1 | W |
| P2-R1-5.1 | 準 | 前の id の記録だけが在る | 同じ `call` を返す | — | W |
| P2-R1-5.2 | 準 | 前の id の status（complete）だけが在る | 同じ `call` を返す | — | W |
| P2-R1-5.3 | 境 | 前の run の id の status（R1-1.5 と同じ） | 同じ `call` を返す | — | W |
| P2-R1-6.1 | 正 | `impl` の手 4 の部分が全て終わった後に、`implFiles` のファイル（単位の `paths` の 1 つ）を変える | 手 4 の最初の部分（`full`）を新しい id で返す。`round` は同じ | — | W・I |
| P2-R1-6.2 | 正 | `test` の手 4 の後に `TEST_DESIGN` の path のファイルを変える | 手 4 の最初（`before`）を新しい id で返す | — | W |
| P2-R1-6.3 | 正 | `test` の手 2 の後に `TEST_DESIGN.version` が変わる | 手 2 の最初（`cases`）を新しい id で返す | — | W |
| P2-R1-6.4 | 正 | `impl` の手 2 の後に `DESIGN.version` が変わる | 手 2 の最初（`units`）を新しい id で返す | — | W |
| P2-R1-6.5 | 境 | `impl` の手 4 の後に、単位の `test_uses` だけにあるファイルを変える | 呼び直さず、周の後へ進む | — | W・A（A-1） |
| P2-R1-6.6 | 境 | 手の部分が全て終わり、何も変えない | 呼び直さない | — | W |
| P2-R1-6.7 | 準 | 6.1 の後、手 4 を流し終える | 同じ（run・entry・round・hand・check）の記録は 1 つで、`call` が新しい id | — | W |
| P2-R1-6.8 | 境 | 手の途中（最初の部分の後、最後の部分を返す前）に照らすものを変える | 手の部分が全て終わった時に呼び直す（前の部分の `sig` が今の指紋と違う） | — | W |
| P2-R1-6.9 | 境 | 6.8 で呼び直した後、照らすものを変えずに手を流し終える | 2 度目は呼び直さない（比べるのは返し直した後の呼び出しだけで、前の `sig` は比べない） | — | W |
| P2-R1-6.10 | 境 | 手の途中で照らすものを変え、最後の部分の前に元に戻す | 呼び直さない（全ての部分の `sig` が今の指紋と等しい） | — | W |
| P2-R2-1.1 | 正 | 子を動かす部分の status が `needs_input`・今の id | `stop: 'needs_input'`、`halted_skill` は子、`questions` は子の status の問い。`end` は null のまま | — | W・I（I-5） |
| P2-R2-1.2 | 準 | 1.1 の後、子の CLI の `answer` で答える | 次の `step` は同じ id の `call` を返す | — | W・I |
| P2-R2-1.3 | 準 | 1.1 の後、子の CLI の `dismiss` | 同上 | — | W |
| P2-R2-1.4 | 異 | 1.1 の状態で `expand` | 拒む（前の run が `end` を持たない） | E-1 | W |
| P2-R2-2.1 | 正 | V-18 の理由のそれぞれ | `end` が 1 回書かれ、返り値の `kind`・`reason` と等しい | — | W |
| P2-R2-3.1 | 正 | `test`・`impl` が両方合格 | `stop: 'complete'`、`end: { kind: 'complete' }` | — | W・I（I-1） |
| P2-R2-3.2 | 境 | goal が `none` だけで、`prd`・`spec`・`test`・`impl` を全て外す | 最初の `step` が `complete`。`calls` は空 | — | W |
| P2-R2-4.1 | 正 | 終わる返しの後に同じ入力で `expand` | `run-2.json`・`todo-2.json` を書き、終了コード 0 | — | W・I（I-3） |
| P2-R2-4.2 | 準 | 終わる返しの後に、`--skip` を変えた `expand`（入力の 5 つは同じ） | 書く（`--skip` と playbook は比べない） | — | W |
| P2-R3-1.1 | 正 | `test` の手 2 の LLM | `--layer-target` が `test=contract:TEST_DESIGN`・`spec=<仕様>`・`goal=contract:GOAL` の 3 つだけ | — | W |
| P2-R3-1.2 | 正・境 | `test` の手 4 の LLM。`TEST_DESIGN.files` が 1 つと 2 つ | `test=<各 path>`（ファイルの数だけ）・`test=contract:TEST_DESIGN`・`spec`・`goal` | — | W |
| P2-R3-1.3 | 正 | `impl` の手 2 の LLM。`DESIGN.files` が 2 つ | `design=attached:DESIGN:<各名前>`・`spec`・`test=contract:TEST_DESIGN`・`goal` | — | W |
| P2-R3-1.4 | 正 | `impl` の手 4 の LLM | `impl=<IMPLEMENT_STATUS の各 path>`・`spec`・`test=<各 path>`・`design=attached:…`・`goal` | — | W |
| P2-R3-1.5 | 境 | `--spec` を 2 つ渡した run | どの LLM の部分も `spec=` を 2 つ持つ | — | W |
| P2-R3-1.6 | 境 | `test` の段の LLM | `impl=`・`design=` を持たない | — | W |
| P2-R3-2.1 | 正 | 表記の 3 形（repo の path・`attached:DESIGN:<名前>`・`contract:TEST_DESIGN`）それぞれで、引用がその本文に在る役の出力 | 確かめた指摘になり、記録の `path` は受けた表記の文字のまま（絶対 path にしない） | — | C・A（A-10） |
| P2-R3-2.2 | 異 | 同じ 3 形で、引用が本文に無い | 確かめた指摘にしない | `quoteProblem` | C |
| P2-R3-2.3 | 異 | 役の path が、どの `--layer-target` にも無い | 確かめた指摘にしない | audit の path の照合 | C |
| P2-R3-2.4 | 異 | 役の path が、別の層の表記（層 `spec` の指摘に `contract:TEST_DESIGN`） | 確かめた指摘にしない | audit の path の照合 | C |
| P2-R3-3.1 | 正 | LLM の記録の `path` が、その層に渡した表記のどれか | `bad_record` にしない | — | W |
| P2-R3-3.2 | 異 | `path` が渡した表記のどれでもない | `bad_record` で `end` | driver の path の照合 | W |
| P2-R3-3.3 | 異 | `path` は別の層に渡した表記 | `bad_record` | 同上 | W |
| P2-R3-3.4 | 異 | 対象を渡していない層（`test` の段で層 `impl`） | `bad_record`（持ち越さない） | 同上 | W |
| P2-R3-3.5 | 境 | 層 `goal` の LLM の指摘で、`path` が `contract:GOAL` | `bad_record` にせず、`goal_layer` へ進む（例外を置かない規則の対照） | — | W |
| P2-R3-3.6 | 境 | 機械の記録の `path` が任意の文字列 | `bad_record` にしない（LLM の指摘だけに当てる） | — | W |
| P2-R3-4.1 | 正 | `contract:TEST_DESIGN` の引用を、契約のファイルのバイトから切り出す | 確かめた指摘になる | — | A（A-4） |
| P2-R3-4.2 | 異 | 同じ契約を別の直列化（2 字の字下げ）で書いたときにだけ現れる、改行と字下げを跨ぐ引用 | 確かめた指摘にしない | `quoteProblem` | A（A-4） |

### H のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-H-1.1 | 正 | 指摘 0 の `test` の段 | 部分の列が `設計・機械 cases・LLM・記録・生成・機械 before・機械 ids・LLM・記録`。各 `skill` と `command` が SD:108-116 の表のとおり | — | W |
| P2-H-1.2 | 正 | 1.1 の各 `args` | `--state`・`--stage test`（`test restart --step write` を除く）・`--loom-call <id>` を持つ。手 1 は `--repo`・`--spec`、手 2・4 の LLM・記録は `--phase test-h2`・`test-h4` | — | W |
| P2-H-1.3 | 正 | 1.1 の手 4 の `before` | `verify init` に `--mode before` と `LOOM_RUN` の `checks`・`test`・`measure` を渡す | — | W |
| P2-H-1.4 | 正 | 1.1 の `command`・`args` を本物の子の CLI に渡す | どれも終了コード 0（引数の形が本物と合う） | — | I（I-1） |
| P2-H-2.1 | 正 | 指摘 0 の `impl` の段（`needsRepro` が空） | `設計・機械 units・LLM・記録・生成・機械 full・LLM・記録`（再現は返らない） | — | W・I |
| P2-H-2.2 | 正 | 2.1 の各 `args` | `design init` は `--repo`・`--spec`、`implement` は `--stage` を持たない（SD:126）、`verify full` は `--stage impl` | — | W |
| P2-H-3.1 | 正 | 周 1 の手 1、test の台帳が無い | `test init` | — | W |
| P2-H-3.2 | 正 | 周 2 の手 1 | `test restart --step plan` | — | W |
| P2-H-3.3 | 正 | 手 3 | `test restart --step write` | — | W |
| P2-H-3.4 | 正・境 | `test` の手 4 の `before`、verify の台帳が無い（周 1）と在る（周 2） | `verify init --mode before`、`verify before` | — | W |
| P2-H-3.5 | 正 | 最初の LLM の部分と、2 つ目以降（phase が違っても） | `audit init`、`audit reframe` | — | W |
| P2-H-3.6 | 正 | `impl` の周 1・周 2 の手 1、手 3 | `design init`・`design restart`、`implement init`・`implement restart` | — | W |
| P2-H-3.7 | 境 | run-2 の最初（run-1 の子の台帳が全て在る） | `test restart --step plan`（`init` でない） | — | W・I（I-3） |
| P2-H-4.1 | 正 | 手 4 の `before` に指摘、`ids` は 0 | `ids` を返す | — | W |
| P2-H-4.2 | 境 | `before` は 0、`ids` に指摘 | `ids` を返し、その後 LLM を返さない | — | W |
| P2-H-4.3 | 境 | 両方に指摘 | 両方を返し、LLM を返さない | — | W |
| P2-H-5.1 | 正 | 手 2 の機械（`cases`）に指摘 | 手 2 の LLM・記録を返さず、周 2 の手 1 | — | W |
| P2-H-5.2 | 正 | `impl` の手 4 の `full` に指摘 | LLM・再現・記録を返さず、周 2 の手 1 | — | W |
| P2-H-5.3 | 境 | 機械の記録が指摘 0 件 | LLM を返す | — | W |
| P2-H-6.1 | 正 | `impl` の手 4 の audit の status に、振る舞いの指摘（根拠の段 2、再現の結果が無い） | 再現（`verify repro --phase impl-h4 --loom-call`）を返す | — | W・I（I-4） |
| P2-H-6.2 | 境 | 振る舞いの指摘の根拠の段 3 と 4 | 3 は再現を返し、4 は返さない | — | W |
| P2-H-6.3 | 境 | 文書の食い違いの指摘（根拠の段 2） | 再現を返さない（`needsRepro` に入らない） | — | W |
| P2-H-6.4 | 境 | 同じ鍵の再現の結果が既に在る | 再現を返さない | — | W |
| P2-H-6.5 | 境 | 再現の結果は在るが、`loom_call` が前の周の呼び出し | 再現を返す（`reproResults` が選ばない） | — | W・A（A-2） |
| P2-H-7.1 | 正 | 6.1 の後、再現の結果が `not_applicable` で `needsRepro` が残る | 再現を返し直さず記録を返す。その指摘は記録に入らず、`disclosures` の 2 に載る | — | W・I |
| P2-H-7.2 | 境 | 周 2 の手 4 で同じ振る舞いの指摘 | 周 2 でも再現を 1 回返す（周 1 の結果は鍵が違う） | — | W・I（I-4） |
| P2-H-8.1 | 境 | `test` の手 4 の LLM に振る舞いの指摘（根拠の段 2） | 再現を返さない。記録に入れず、開示の 2 に載る | — | W |
| P2-H-8.2 | 境 | `impl` の手 2 の LLM に同じ指摘 | 再現を返さない | — | W |
| P2-H-9.1 | 正 | 受理の判定の表の分け方の全ての組（下の A-2 の入力の組） | 記録の指摘は `required` の分だけ。`unverified`・`refuted`・`needsRepro` は入らない | — | C・A |
| P2-H-9.2 | 境 | `required` が 0 件 | 指摘 0 件の記録を書く | — | C |
| P2-H-9.3 | 境 | 再現を持たない手で、振る舞いの指摘の根拠の段 3 と 4 | 4 だけが記録に入る | — | C |
| P2-H-10.1 | 正 | 手 2 の記録に今の段の層の `high` | 手 3 を返さず、周 2 の手 1 | — | W |
| P2-H-10.2 | 境 | 周 1 の手 2 に今の段の層の `low` だけ | 手 3 を返さず、周 2 の手 1 | — | W |
| P2-H-10.3 | 境 | 周 2 の手 2 に今の段の層の `medium` だけ | 手 3 を返す（開示して合格。V-15） | — | W |

### D のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-D-1.1 | 正 | `STAGES` の `test`・`impl` | `targets` が `['spec']`・`['spec','test']`、`requires` がどちらも `repro`・`numeric`・`invariant` の 3 つ、`parts` が手の表の順 | — | U |
| P2-D-2.1 | 正 | `analyze`・`prd`・`spec`・`check` | `parts` が null | — | U |
| P2-D-3.1 | 正 | `PLAYBOOKS` | `create`・`fix`・`review` の 3 つで、`stages` が PB:153-157 の表のとおり | — | U |
| P2-D-4.1 | 正 | `STAGES`・`PLAYBOOKS` の全ての入れ子 | 凍結している | — | U |
| P2-D-5.1 | 正 | `targets`・`layers`・`requires`・`check` の全ての値 | `LAYER_IDS`・`CRITERION_KINDS` の鍵・`FINDING_CHECKS` の名前に在る | — | U |
| P2-D-5.2 | 異 | 登録簿の `check` の名前を 1 つ変えた写し（`FINDING_CHECKS` を差し替えた入力）で `dataProblems` | 空でない（data が登録簿から読む名前と食い違えば落ちる） | `dataProblems` | A（A-8） |
| P2-D-6.1 | 正 | 実の `STAGES`・`PLAYBOOKS` | `dataProblems` が空 | — | U |
| P2-D-6.2 | 異 | 1 つずつ崩した data（段が欠ける・段が重なる・知らない層・知らない基準・登録に無い `check`・手 2 の機械と LLM の入れ替え・手 4 の再現と記録の入れ替え・playbook の知らない段・`STAGE_RANK` の逆順・playbook の id の重なり） | どれも空でない | `dataProblems` | U |
| P2-D-6.3 | 境 | `check` の段を含む playbook（`review`） | `STAGE_RANK` の照合から `check` を除いて通る | — | U |
| P2-D-7.1 | 正 | `INPUT_FLAGS` | 5 つの入力を全て持つ（今の実装は `test`・`measure` だけで食い違う） | — | U |
| P2-D-8.1 | 正 | 実の `STAGES` の `inputs` | `test` が `[{ flag: 'test' }]`、`impl` が `[{ flag: 'measure', when: 'numeric' }]`、ほかが `[]` | — | U |
| P2-D-8.2 | 異 | `flag` が `INPUT_FLAGS` に無い・`when` が `CRITERION_KINDS` の鍵に無い data | `dataProblems` が空でない | `dataProblems` | U |

### E のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-E-1.1 | 正 | 照合済みの goal、mode の台帳が無い、run が無い | 終了コード 0 で `run-1.json`・`todo-1.json` を書く | — | W |
| P2-E-1.2 | 異 | goal の status に `verified_goal_version` が無い | 終了コード 2、`out/loom/` に何も書かず、判断ログに行が無い | `goalVerified` | W |
| P2-E-1.3 | 境 | `verified_goal_version` が goal の `version` と違う | 同上 | `goalVerified` | W |
| P2-E-1.4 | 異 | mode の台帳が在る | 同上 | mode の台帳の照合 | W |
| P2-E-1.5 | 異 | 前の run の `end` が null | 同上 | 前の run の `end` の照合 | W |
| P2-E-1.6 | 正 | 前の run が `end` を持つ | 書く | — | W |
| P2-E-2.1 | 異 | 前の run と `repo` だけが違う | 終了コード 2、`problems` に `repo` だけ。`run-2`・`todo-2`・`measure-2`・判断ログの行のどれも書かない | 前の run の入力の照合 | W・I |
| P2-E-2.2 | 異 | `spec` の path の集合だけが違う（足す・減らす・替える） | 同上で `problems` に `spec` | 同上 | W |
| P2-E-2.3 | 異 | `check` だけが違う | 同上で `check` | 同上 | W |
| P2-E-2.4 | 異 | `test` だけが違う（argv を変える、`null` と argv） | 同上で `test` | 同上 | W |
| P2-E-2.5 | 異 | `measure` の中身だけが違う | 同上で `measure` | 同上 | W |
| P2-E-2.6 | 異・境 | 5 つ全てが違う | `problems` に 5 つ全て | 同上 | W |
| P2-E-2.7 | 境 | `--spec` の順だけが違う | 書く（集合で比べる） | — | W |
| P2-E-2.8 | 境 | `--measure` のファイルの path は違い、中身が同じ | 書く | — | W |
| P2-E-2.9 | 境 | playbook と `--skip` だけが違う | 書く（比べない） | — | W |
| P2-E-2.10 | 異・境 | `--check` を 2 つ渡し、順だけが違う | 終了コード 2、`problems` に `check`、何も書かない | 前の run の入力の照合 | W |
| P2-E-2.11 | 準 | 同じ入力で run-2 を始め、最初の `step` | 子の台帳を作り直さない（`test restart` を返す。H-3.7） | — | W・I |
| P2-E-2.12 | 境 | `--repo` を、前の run の repo への symlink と、末尾に `/` を付けた path で渡す | 書く（realpath で比べる） | — | W |
| P2-E-2.13 | 境 | `--spec` を、前の run では repo からの相対、今は絶対 path で同じファイルに渡す | 書く（repo からの相対で比べる） | — | W |
| P2-E-2.14 | 正 | 前の run の `LOOM_RUN.repo`・`refs[].path` | `repo` が realpath、`refs[].path` が repo からの相対 | — | W |
| P2-E-3.1 | 正 | `run-1`・`todo-1` が在り `end` 済み | 番号 2 | — | W |
| P2-E-3.2 | 準 | `run-2.json` が在り `todo-2.json` が無い | 番号 2 で両方を書き直す | — | W |
| P2-E-3.3 | 境 | 3.2 で、`run-2.json` の入力が今の `expand` と違い、run-1 とは同じ | 書く（比べる相手は todo を持つ run-1。run-2 は書き直す） | — | W |
| P2-E-3.4 | 異 | 3.2 で、今の入力が run-1 と違う（run-2.json とは同じ） | 終了コード 2、`problems` に違う欄、何も書かない | 前の run の入力の照合 | W |
| P2-E-3.5 | 境 | `run-1.json` だけが在り（todo が無い）、今の入力がそれと違う | 比べず、番号 1 で書き直す（todo を持つ run が無い） | — | W |
| P2-E-4.1 | 準 | 判断ログに run 2 の外した段の行だけが在り、`run-2`・`todo-2` が無い | 番号 2 で書き、判断ログの同じ行を重ねない | — | W |
| P2-E-4.2 | 準 | 4.1 で `--skip` に段を 1 つ足す | 足した段の行だけを書く | — | W |
| P2-E-4.3 | 境 | 4.2 の後で `--skip` から段を外して書き直す | 残った行は消さない。`disclosures` の 1 は todo の `skipped` から導き、外した行は出ない | — | W |
| P2-E-5.1 | 正 | 既定の `expand` | `schema: 1`・`run`・`repo`（絶対 path）・`goal_version`（goal の `version`）・`refs: [{ layer: 'spec', path: 'docs/spec.md', hash: <中身の sha256 の 16 桁> }]`・`checks`・`test`・`calls: []`・`frames: {}`・`end: null` | — | W |
| P2-E-5.2 | 境 | `--spec` 2 つ、`--check` 2 つ | `refs` が 2 項、`checks` が 2 項 | — | W |
| P2-E-6.1 | 異 | `--spec` が repo の外 | 終了コード 2、何も書かない | `--spec` の照合 | W |
| P2-E-6.2 | 異 | `--spec` がディレクトリ | 同上 | 同上 | W |
| P2-E-6.3 | 境 | `--spec` が repo の中の symlink | 同上（通常のファイルでない） | 同上 | W |
| P2-E-6.4 | 異 | `SP-` の ID が 0 件、形の崩れた ID だけ（`SP-a-1`・`xSP-A-3`） | 同上 | `specIds` | W・A（A-9） |
| P2-E-6.5 | 境 | ID がちょうど 1 つ | 書く | — | W |
| P2-E-7.1 | 異 | `test` を外さず `--test` が無い | 終了コード 2、何も書かない | `--test` の照合 | W |
| P2-E-7.2 | 境 | `test` を外し `--test` が無い | 書き、`test` は null | — | W |
| P2-E-8.1 | 異 | `numeric` の基準、`impl` を外さない、`--measure` が無い | 終了コード 2、何も書かない | `--measure` の照合 | W |
| P2-E-8.2 | 境 | `numeric` の基準、`impl` を外す、`--measure` が無い | 書く | — | W |
| P2-E-8.3 | 正 | `--measure` を渡す | `out/loom/measure-<n>.json` が渡したファイルと同じ中身で、`LOOM_RUN.measure` がその path | — | W |
| P2-E-8.4 | 境 | 8.3 の後に `step` を 3 回 | `measure-<n>.json` の中身が変わらず、新しい `measure-*` が無い | — | W |
| P2-E-9.1 | 正 | `create` で `prd`・`spec` を外す | todo の `items` が `prd`（`skipped`・理由）・`spec`（同）・`test`（`pending`）・`impl`（`pending`） | — | W |
| P2-E-10.1 | 異 | 段が欠ける・順が違う・`skipped` に `reason` が無い todo | `todoProblems` が T1 | T1 | U |
| P2-E-11.1 | 異 | `prd`・`spec` を外し `refs` に `spec` が無い | T2 | T2 | U・W |
| P2-E-11.2 | 異 | `test` を外し `impl` を外さない | T2（`impl` の照らす先 `test` を作る段が無い） | T2 | U |
| P2-E-11.3 | 境 | 外す段が無い `create` | T2 を返さない（`spec` は `prd`、`test` は `spec` が作る） | — | U |
| P2-E-12.1 | 異 | 基準の種類 `repro`・`numeric`・`invariant` のそれぞれで、`test` を外す・`impl` を外す（6 つの組） | どれも T3 | T3 | U・W |
| P2-E-12.2 | 境 | 基準が `none` だけで `test`・`impl` を外す | T3 を返さない | — | U・W |
| P2-E-13.1 | 異 | T2 と T3 が両方外れる `expand` | 終了コード 2、`problems` に両方。ファイルと判断ログの行を書かない | `todoProblems` | W |
| P2-E-13.2 | 正 | `prd`・`spec` を外す `expand` | 判断ログに `kind: skip` の行が段ごとに 1 行（2 行）。`readLog` で読める | — | W |

### C のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-C-1.1 | 正 | test の役が出したテストの設計 | `TEST_DESIGN.version` が `files` と `spec` の canon の sha256 の 16 桁（期待値はテストで `createHash` から作る） | — | C |
| P2-C-1.2 | 異 | 役の出力のケースの id がファイルの id から作られていない（`TF2` に `TF1C1`） | `TEST_DESIGN` を書かない | `contractProblems` | C |
| P2-C-2.1 | 正 | テストのファイルにケースの ID が在る | `ids` の指摘 0 | — | C |
| P2-C-3.1 | 正 | P2 で足した全ての子のコード | INV-3(c) の違反 0 件 | INV-3(c) | S |
| P2-C-4.1 | 正 | `TEST_DESIGN`・`DESIGN` が無く `--spec` を渡す `test init` | 終了コード 0 | — | C |
| P2-C-4.2 | 正 | `DESIGN` が在り `--spec` を渡す | 終了コード 0（`DESIGN` を読まずに受ける） | — | C |
| P2-C-4.3 | 異 | `--spec` も `DESIGN` も無い | 終了コード 2（今のまま） | test `init` の照合 | C |
| P2-C-5.1 | 正 | `TEST_DESIGN` の 2 つのファイル | 単位の id が `TF1`・`TF2`、`design_version` が `TEST_DESIGN.version` | — | C |
| P2-C-5.2 | 正・境 | ファイルの項 2 つ。1 つの項だけを変える | `design_hash` がその項の canon の sha256 の 16 桁（期待値は `createHash` で作る）。変えた単位の `design_hash` だけが変わる | — | C |
| P2-C-6.1 | 正 | `test_writer` の query | `unit` がファイルの項、`design` が `TEST_DESIGN` | — | C |
| P2-C-7.1 | 正 | `TEST_DESIGN` が在り `--spec` を渡す `design init` | 単位の `covers` が SP の ID、単位の `tests` が `TEST_DESIGN` の path、`cases`・`pins`・`repros` を書かない | — | C |
| P2-C-7.2 | 異 | 仕様に SP の ID が無い | 終了コード 2 | `specIds` | C |
| P2-C-8.1 | 正 | 単位の `tests` の全ての path が `TEST_STATUS` に指紋を持つ | 実装の波を返す | — | C |
| P2-C-8.2 | 異 | 1 つでも指紋が無い | 実装の波を返さない | implement の揃いの照合 | C |
| P2-C-8.3 | 境 | `tests` が空の単位（`kind: doc`） | その単位は揃ったとする（全ての path が空集合） | — | C |
| P2-C-9.1 | 正 | `TEST_DESIGN` だけ | `units` は空、`all_owned` は `TEST_DESIGN` の path、固定・再現は `role` から | — | C |
| P2-C-9.2 | 正 | 両方 | `units` は `DESIGN`、`all_owned` は `DESIGN` の `paths` と `TEST_DESIGN` の path、固定・再現は `role` から（`DESIGN` の `pins` は使わない） | — | C |
| P2-C-10.1 | 正 | `TEST_DESIGN` だけ | `impl_key` は null | — | C |
| P2-C-10.2 | 正 | 両方 | A-1 の一致 | — | A |
| P2-C-11.1 | 正 | `role` が `pin`・`repro`・`case` の 3 つのファイルと、`pins` を持つ単位 | `pins` は単位の `pins` と `pin` の path の和（重ねず文字列の順）、`repros` は `repro` の path を含み、`case` は入らない | — | U |
| P2-C-11.2 | 境 | `testDesign` が null・`units` が null | その側は空 | — | U |
| P2-C-12.1 | 正 | 止まっている子（`blocked`）に `restart --loom-call c5` | 止まりが外れ、`loom_call` が `c5` | — | C |
| P2-C-12.2 | 準 | 開いた呼び出しが在る子に `restart` | 出来事 `call_dropped`、`pending` が null、閉じた id の遅れた結果は `ingest` が拒む | `ingest` | C |
| P2-C-12.3 | 正 | `restart` の前に `TEST_DESIGN` を変える | 単位が新しい `TEST_DESIGN` から作り直される | — | C |
| P2-C-12.4 | 正 | test `restart --step plan`・`--step write` | `next` が `test_designer`・`test_writer` を返す | — | C |
| P2-C-12.5 | 異 | test・design・implement の台帳の無い子に `restart`（test は `--step plan`・`write` の両方） | 終了コード 2、stateDir に何も書かない | `restart` の台帳の照合 | C |
| P2-C-13.1 | 正 | 開いている指摘が在る段の `restart --stage` | 設計の役の query に、その指摘の鍵か claim が現れる | — | C・A（A-3） |
| P2-C-13.2 | 境 | 開いている指摘が 0 件 | 指摘を渡さない | — | C |
| P2-C-13.3 | 境 | 後の周で置き換わった指摘、別の段の指摘 | 渡さない | — | A（A-3） |
| P2-C-13.4 | 境 | 周 1 の `init --stage` で、持ち越された指摘が開いている | 渡す | — | C |
| P2-C-14.1 | 正 | W と I の全ての筋書きで返った `command` | `rework` が 1 度も無い | — | W・I |
| P2-C-15.1 | 正 | verify `init --mode before --stage test --loom-call` | 記録 `test/findings-…-before`（`call`・`method: machine`）と status の `loom_call` | — | C・FC |
| P2-C-15.2 | 正 | verify `before`（台帳が在る周 2）、`full` | 同上（`full` は段 `impl`） | — | C・FC |
| P2-C-16.1 | 正 | verify `repro --phase impl-h4 --loom-call c7` | status の `loom_call` が `c7`、再現の結果の各項の `loom_call` が `c7`、`--file` を渡さずに指摘を読む | — | C・FC |
| P2-C-16.2 | 境 | `--loom-call` の鍵の `needsRepro` が空（振る舞いの指摘が根拠の段 4 だけ、または再現済み） | 役を起動せず、再現の結果を足さず、status が complete で `loom_call` が渡した id | — | C・FC |
| P2-C-16.3 | 境 | 同じ audit の phase に、別の周の鍵で再現済みの指摘と、今の鍵で未再現の指摘 | 今の鍵の未再現の指摘だけを再現する | — | C・A（A-2） |
| P2-C-17.1 | 正 | audit `init --stage --loom-call --layer-target …` | phase の status の `loom_call` | — | C・FC |
| P2-C-17.2 | 正 | 同じ台帳に `reframe` を新しい id で | status の `loom_call` が新しい id | — | C・FC |
| P2-C-18.1 | 正 | audit `record --phase test-h2 --stage test --loom-call` | 記録 `test/findings-…-2-llm` に `required` だけ | — | C |
| P2-C-19.1 | 正 | test `check`（手 2・手 4）、design `check` | 記録 `cases`・`ids`・`units`。status の `loom_call` は書かない | — | C・FC |
| P2-C-19.2 | 異 | `LOOM_RUN.calls` に無い id で `check` | 終了コード 2、記録を書かない | `runStagedCheck` | C |
| P2-C-20.1 | 正 | `--stage`・`--loom-call` を渡さない verify | 記録を書かない（今のまま） | — | C |
| P2-C-22.1 | 正 | 単位 2 つ（`paths` が重なる）と `TEST_DESIGN` の path 2 つ（1 つは単位の `tests` と同じ） | `implFiles` は重ねずに全てを並べ、`test_uses` の path を含まない | — | U |
| P2-C-22.2 | 境 | `DESIGN` が null | `TEST_DESIGN` の path だけ | — | U |
| P2-C-22.3 | 境 | `TEST_DESIGN` が null、両方 null | `DESIGN` の `paths` だけ、空 | — | U |
| P2-C-22.4 | 境 | `paths` に `b`・`a`・`a` | `['a', 'b']`（重ねず文字列の既定の順） | — | U |
| P2-C-23.1 | 正 | 同じ鍵の結果 1 つと、周・入り・段・手のどれか 1 つだけが違う鍵の結果 4 つ | 同じ鍵の 1 つだけを返す | — | U |
| P2-C-23.2 | 境 | 同じ指摘の id に 2 つ（`loom_call` が `c3` と `c9`、どちらも鍵が同じ） | `c9` の方（`calls` で後の id） | — | U |
| P2-C-23.3 | 境 | `loom_call` が `LOOM_RUN.calls` に無い結果 | 選ばない | — | U |
| P2-C-23.4 | 境 | 鍵は一致するが `loom_call` の項が `part: 'repro'` でない結果 | 選ばない | — | U |
| P2-C-23.5 | 境 | `verifyStatus` が null | 空 | — | U |
| P2-C-24.1 | 異 | `--layer-target` と `--target` | 終了コード 2 | audit の引数の照合 | C |
| P2-C-24.2 | 異 | `--layer-target` と `--context` | 終了コード 2 | 同上 | C |
| P2-C-24.3 | 正 | 層 `spec` の表記のファイルにある欠陥 | 確かめた指摘になる（参照のみにしない） | — | C |
| P2-C-25.1 | 正・境 | `SP-B-2 と SP-A-1、もう一度 SP-B-2。SP-AB12-10`、空の文、`xSP-A-3`・`SP-a-1`・`SP-A-`・`SP-1-1` | `['SP-B-2','SP-A-1','SP-AB12-10']`、空は `[]`、崩れた形は返さない | — | U |

C-21 のケースは [一致の性質](#一致の性質) の A-1〜A-13。

### F のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-F-1.1 | 異 | 段に結ばない手がかりで `writeFindings` | `LedgerError` | `writeFindings` の段の照合 | U |
| P2-F-2.1 | 異 | `call` が `calls` に無い | `LedgerError`、書かない | `writeFindings` の `call` の照合 | U |
| P2-F-2.2 | 異 | `call` の項の段が別 | 同上 | 同上 | U |
| P2-F-2.3 | 異 | `call` の部分が `design`・`llm`・`repro`・`generate` | 同上 | 同上（`PART_METHOD`） | U |
| P2-F-2.4 | 異 | `machine` の項に `method: 'llm'`、`record` の項に `method: 'machine'` | 同上 | 同上 | U |
| P2-F-2.5 | 異 | todo が無い・`LOOM_RUN` が無い | 同上 | 同上 | U |
| P2-F-2.6 | 異 | 持ち主が `check` の書き手でない（design の手がかりで `cases`） | 同上 | 登録簿の名前の型 | U |
| P2-F-3.1 | 正 | 指摘 2 つ | `run` が `readTodo` の `run`、`entry`・`round`・`hand`・`check` が `call` の項、`id` が `F1`・`F2`、`call` が渡した id。名前が `findingsFile` | — | U |
| P2-F-3.2 | 境 | `todo-2` の黒板 | `run: 2` | — | U |
| P2-F-3.3 | 境 | 指摘 0 件 | `findings: []` の記録を書く | — | U |
| P2-F-4.1 | 準 | 同じ鍵の記録を新しい id で | 1 つのファイルが置き換わり、`call` が新しい id | — | U |
| P2-F-4.2 | 境 | 同じ手で `check` だけが違う | 別のファイル | — | U |
| P2-F-5.1 | 正 | LLM の項の引用がどのファイルにも無い | 書ける | — | U |
| P2-F-5.2 | 異 | LLM の項の `path` が null、`quote` が空 | `LedgerError` | `FINDINGS_SCHEMA` | U |
| P2-F-6.1 | 正 | 登録簿 | `FINDING_CHECKS` が `TEST_FINDINGS: [cases, ids]`・`DESIGN_FINDINGS: [units]`・`VERIFY_FINDINGS: [before, full, repro]`・`AUDIT_FINDINGS: [llm]` | — | U |
| P2-F-6.2 | 境 | verify `repro` を流した後 | `findings-*-repro.json` が無い | — | C・FC |
| P2-F-7.1 | 正 | `covers` に `SP-A-2` が無い | 記録 `cases` に層 `test`・`block` の指摘が 1 件以上 | — | C |
| P2-F-7.2 | 境 | `--spec` が 2 つで、2 つ目の仕様の ID だけが欠ける | 同上 | — | C |
| P2-F-7.3 | 境 | 欠ける ID が 2 つ | 指摘が 2 件（欠けた ID ごと） | — | C |
| P2-F-8.1 | 正 | `covers` に `SP-A-9` | 同上の指摘 | — | C |
| P2-F-9.1 | 正 | `repro` の基準で `role: 'repro'` が無い、`invariant` の基準で `role: 'pin'` が無い（2 つの入力） | どちらも指摘 | — | C |
| P2-F-9.2 | 境 | `numeric`・`none` の基準だけ | 指摘 0 | — | C |
| P2-F-10.1 | 正 | 2 つのファイルの `path` が同じ | 指摘 | — | C |
| P2-F-11.1 | 正 | `case` のファイルが実装の前に通る、`repro` のファイルが通る（2 つの入力） | 記録 `before` に層 `test`・`block` | — | C |
| P2-F-11.2 | 境 | `case` が落ちる | 指摘にしない | — | C |
| P2-F-12.1 | 正 | `pin` が落ちる | 指摘 | — | C |
| P2-F-12.2 | 境 | `pin` が通る | 指摘にしない | — | C |
| P2-F-13.1 | 正 | 実装の前の結果を読めない（偽の道具が結果を残さずに終わる） | 指摘 | — | C |
| P2-F-14.1 | 正 | `TEST_STATUS` に指紋が無い | 記録 `ids` に指摘 | — | C |
| P2-F-15.1 | 正 | テストのファイルに SP の ID が 1 つも無い | 指摘 | — | C |
| P2-F-15.2 | 境 | ケースの `covers` の ID 2 つのうち 1 つだけがファイルに在る | 指摘 1 件で、`claim` に欠けた ID を挙げる | — | C |
| P2-F-15.3 | 境 | 2 つのファイルでそれぞれ ID が欠ける | 指摘 2 件（ファイルごと） | — | C |
| P2-F-16.1 | 正 | 単位の `covers` に `SP-A-2` が無い | 記録 `units` に層 `design`・`block` | — | C |
| P2-F-17.1 | 境 | `TEST_DESIGN` の path が code の単位の `tests` に 0 個・1 個・2 個 | 0 個と 2 個が指摘、1 個は指摘にしない | — | C |
| P2-F-17.2 | 境 | path が `kind: doc` の単位の `tests` にだけ在る | 指摘（code の単位に無い） | — | C |
| P2-F-18.1 | 正 | check が落ちる・実装の後にテストが落ちる・変異が生き残る・通しの実行が落ちる・数値が未達・固定のファイルが実装の後に落ちる（6 つの入力） | どれも記録 `full` に層 `impl`・`block` | — | C |
| P2-F-18.2 | 境 | 全て通る | 指摘 0 件の記録 | — | C |
| P2-F-19.1 | 異 | `before` の argv が在らない path | 記録を書かず verify が `blocked`。driver は `child_blocked` | — | C・W |
| P2-F-19.2 | 準 | 数値の判断不能 | verify が `needs_input`。driver は答えて続く問い | — | C・W |
| P2-F-20.1 | 異 | `--stage` のとき役が層 `要求`・重さ `HIGH` を返す | 受け付けない | audit の ingest の閉集合の照合 | C |
| P2-F-20.2 | 正 | `--stage` のとき | status の確定の指摘の旧い `layer` が null、層と重さは閉集合の値 | — | C |
| P2-F-21.1 | 異 | R3-2.2〜2.4 と同じ | 同じ | 同じ | C |
| P2-F-22.1 | 異 | 記録に写す重さが `HIGH`・`MEDIUM`・`Low` | 記録を書かず拒む（小文字に直さない） | `FINDINGS_SCHEMA` | C |
| P2-F-23.1 | 正 | `--repo` を渡さない `audit init` | repo の相対 path の表記を `LOOM_RUN.repo` で解く | — | C |

### V のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-V-1.1 | 正 | `call`・`needs_input`・`return`・`complete` の各返り値 | 鍵の集合が SD:405-408 の欄とちょうど等しい。`complete` は `reason` を持たず、`from`・`cause` は `upstream` だけが持つ | — | W |
| P2-V-1.2 | 異 | 拒む `expand`・`step` | 出力が `{ ok: false, error, problems? }` で、`action` を持たない | — | W |
| P2-V-2.1 | 正 | 手 1・3 の項 | `sig` が null | — | W |
| P2-V-2.2 | 正 | `test` の手 2 の項 | `sig` が `TEST_DESIGN.version` | — | W |
| P2-V-2.3 | 正 | `impl` の手 2 の項 | `sig` が `DESIGN.version` | — | W |
| P2-V-2.4 | 正・境 | `test` の手 4 の項。`TEST_DESIGN` の path のファイルを 1 つ変える／`TEST_DESIGN` に無いファイルを変える／repo を別の path に写して同じ黒板で流す | 1 つ目で `sig` が変わり、2 つ目と 3 つ目で変わらない（鍵が repo からの相対。SD:421） | — | W |
| P2-V-2.5 | 正 | `impl` の手 4 の項 | A-1 の一致 | — | A |
| P2-V-3.1 | 異 | 周の前の黒板で `boardProblems` が空でない（todo に無い段の記録を置く） | `board` で `end` | `boardProblems` | W |
| P2-V-4.1 | 正 | 子を動かす部分の 4 種のそれぞれで `needs_input` | 答えて続く問い | — | W |
| P2-V-4.2 | 異 | 同じ 4 種で `limit` | `child_limit` で `end` | — | W |
| P2-V-4.3 | 異 | 同じ 4 種で `blocked`、と verify `before` の `blocked` | `child_blocked` で `end` | — | W |
| P2-V-4.4 | 境 | 子の止まりの `loom_call` が前の id | 止まりとして扱わず、同じ `call` を返す | — | W |
| P2-V-5.1 | 異 | `step --failed <今の id>`、子の status に止まりが無い | `end` が `{ kind: 'limit', reason: 'child_failed' }`、返り値も同じ（API:501） | — | W・I（I-5） |
| P2-V-5.2 | 準 | `--failed`、status にその id の `needs_input` | `end` を書かず答えて続く問い | — | W |
| P2-V-5.3 | 異 | `--failed`、status にその id の `limit`・`blocked` | `child_limit`・`child_blocked` | — | W |
| P2-V-5.4 | 境 | `--failed`、status の止まりが前の id | `child_failed` | — | W |
| P2-V-5.5 | 異 | `end` が無く、`--failed` に前の id・知らない id | 終了コード 2、`LOOM_RUN` と todo のバイトが変わらない | `--failed` の id の照合 | W |
| P2-V-6.1 | 境 | 手 4 の後、照らすものが変わり、かつ記録の `path` が渡した表記に無い | `bad_record` でなく呼び直し | — | W |
| P2-V-6.2 | 境 | 記録の `path` が渡した表記に無く、かつ周の後の `boardProblems` が空でない | `bad_record` | — | W |
| P2-V-6.3 | 異 | 周の後の `boardProblems` が空でない | `board` で `end` | `boardProblems` | W |
| P2-V-7.1 | 準 | 周の後、todo を書いて `LOOM_RUN` を書く前に落ちた黒板（todo だけ新しい） | 次の `step` が同じ todo と、同じ次の呼び出しを書く | — | W |
| P2-V-7.2 | 準 | 何も変えずに `step` を 2 回 | 2 回とも同じ返り値で、黒板のバイトが変わらない | — | W |
| P2-V-8.1 | 正 | `expand` の直後と、最初の `step` の後 | `test` が `pending`、次に `in_progress` | — | W |
| P2-V-8.2 | 境 | `test` が `passed` になり `impl` の周 1 の手 1 を返した後 | `impl` が `in_progress` | — | W |
| P2-V-9.1 | 正 | 外した `spec` の段が持ち主の指摘（層 `spec`）が `test` の周に出る | その周の後に `spec` が `pending`、`reason` が無い（返して終わる周でも） | — | W |
| P2-V-10.1 | 正 | 周の記録に層 `goal` | `stop: 'return'`・`kind: 'goal'`・`reason: 'goal_layer'`、`end` も同じ | — | W |
| P2-V-11.1 | 正 | 層 `analysis`（`create` に `analyze` が無い） | `unplaceable` | — | W |
| P2-V-12.1 | 正 | `impl` の周に層 `test` | `upstream`。返り値に `from: 'test'`・`cause`、todo の `reorders` は空のまま | — | W |
| P2-V-13.1 | 正 | 手 2 が指摘 0 | 手 3 | — | W |
| P2-V-13.2 | 正 | `test` の手 4 が指摘 0 | `test` が `passed`、`impl` の周 1 の手 1 | — | W |
| P2-V-13.3 | 境 | `impl` の手 4 が指摘 0（次の段が無い） | `complete` | — | W |
| P2-V-14.1 | 境 | 周 1 の指摘が `block`・`high`・`medium`・`low` のそれぞれ（4 つの入力） | どれも周 2 の手 1 | — | W |
| P2-V-15.1 | 境 | 周 2 の手 4 が `medium` だけ・`low` だけ・`medium` と `low` | 合格し、`disclosures` の 3 に載る | — | W |
| P2-V-15.2 | 境 | 周 2 の手 2 が `medium` だけ | 手 3 へ（`passed` にしない） | — | W |
| P2-V-16.1 | 境 | 周 2 の指摘が `block` だけ・`high` だけ・`medium` の中に `high` が 1 つ | `round_limit` | — | W |
| P2-V-16.2 | 境 | 周 2 で返した後 | 周 3 の呼び出しを 1 度も返していない | — | W |
| P2-V-17.1 | 正 | 周 1 の記録の後の新しい周の項 | `round` が `stageRounds + 1` | — | W |
| P2-V-18.1 | 正 | 13 の理由のそれぞれ（どのケースが起こすかは網羅の表） | `end` の `kind`・`reason` が表のとおり。`complete` は `reason` を持たない | — | W |
| P2-V-18.2 | 異 | `prd` を外さない `create` | `no_stage` | — | W |
| P2-V-19.1 | 正 | 段に入った後の `LOOM_RUN.frames` | `<段>#<入り>` の鍵に `checks`（その段の部分の `check` の列）と `sig` | — | W |
| P2-V-19.2 | 異 | 同じ入りの周 2 の前に枠が変わる（作り方は U2） | `frame_changed` で `end`、`frames` は変わらない | 枠の照合 | W |
| P2-V-20.1 | 異 | run の途中で goal の契約の `version` が変わる | `goal_changed` | — | W |
| P2-V-20.2 | 境 | goal の status だけが変わり、契約の `version` は同じ | 止めない | — | W |
| P2-V-21.1 | 正 | run の途中で goal の status から `verified_goal_version` を消す | 止めずに次の呼び出しを返し、goal の子を呼ばない | — | W |
| P2-V-22.1 | 異 | run の途中で仕様の中身を変える | `ref_changed` | — | W |
| P2-V-22.2 | 境 | 仕様を同じ中身で書き直す | 止めない | — | W |
| P2-V-23.1 | 正 | 外した段と、開示して合格にした指摘がある返り値 | `disclosures` の先頭が外した段（todo の順）、その後に開示して合格の指摘、最後に goal の行 | — | W |
| P2-V-23.2 | 正 | 子の止まりで終わる返し・答えて続く問い・`complete` | どれも `disclosures` を持ち、先頭が外した段、goal の行を毎回持つ | — | W |
| P2-V-23.3 | 境 | run-1 の LLM の `unverified` が在り、run-2 で同じ phase を流す前 | run-2 の `disclosures` に run-1 の指摘が出ない | — | W |
| P2-V-23.4 | 正 | `refuted`（`not_reproduced`）と、再現の後も残る `needsRepro` | 開示の 2 に載り、記録に無い | — | W・I（I-4） |
| P2-V-24.1 | 正 | `round_limit` の返り値 | `findings` が `openFindings` の鍵と同じ集合 | — | W |
| P2-V-25.1 | 正 | `round_limit`・`upstream`・`complete` で終わった後に `step` | 何も書かず、`end` を書いた時と同じ返り値（`upstream` は `from`・`cause` も） | — | W |
| P2-V-25.2 | 境 | 終わった後に `step --failed <最後の id>`・`--failed <知らない id>` | どちらも拒まず、25.1 と同じ返り値 | — | W |
| P2-V-25.3 | 準 | `end` を書いた直後に落ちた黒板（返り値を受け取っていない）で `step` | 同じ終わる返し | — | W |

### M のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-M-1.1 | 異 | mode の台帳が在る黒板で `expand` | 終了コード 2、何も書かない | mode の台帳の照合 | W |
| P2-M-1.2 | 異 | `LOOM_RUN` が在る黒板で mode の `init` | 拒む | mode の `init` の照合 | W |
| P2-M-2.1 | 正 | 固定のファイルだけを持つ単位で変異が生き残る `full` | 記録 `full` に層 `impl`・`block`。問いにしない | — | C |
| P2-M-2.2 | 境 | 2.1 が周 2 でも残る | `round_limit` | — | W |
| P2-M-3.1 | 正 | audit が `max_cycles` で `limit` | `child_limit` | — | W・FC |
| P2-M-3.2 | 境 | 同じ段で設計を作り直す周 2 | test・implement の `max_unit_rounds` の止まりにならない（`rework` を呼ばない） | — | I |
| P2-M-4.1 | 正 | [mode の流れの退行](#mode-の流れの退行) の既存のテストと各スキルの harness の `git diff main...HEAD` | 全て通り、差分が下の「許す差分」の表の行だけ | 差分の照合（レビュー） | 既存 |
| P2-M-5.1 | 正 | mode の verify。単位に `test_uses` があり、そのファイルを変える | `impl_key` が変わる（`all_owned` が `test_uses` を含む） | — | C |
| P2-M-5.2 | 異・正 | `classifyFindings` に `run` だけ・`key` だけを渡す／両方 null | 前者は `LedgerError`、後者は verify の status の全ての結果で分ける | `classifyFindings` の引数の照合 | U |

### L のケース

| ケース | 観点 | 入力 | 期待 | 拒む照合 | 置き場 |
|---|---|---|---|---|---|
| P2-L-1.1 | 正・異 | `call` が `c1` と、`C1`・`c0`・`c01`・`1`・空 | 前者を書け、後者は `LedgerError` | `FINDINGS_SCHEMA` | U |
| P2-L-2.1 | 正・異 | 4 つの種類の名前の型に、全ての `check` の名前 | 自分の名前だけを受け、互いに重ならない | 登録簿の名前の型 | U |
| P2-L-3.1 | 正 | 正しい `LOOM_RUN` | 書いて同じ値で読める | — | U |
| P2-L-3.2 | 異 | `calls` の id の重なり・`part` と手の食い違い・`check` を持つ `llm`・`check` の無い `machine`・`refs` の `..`・`hash` の桁・`end` の知らない理由（1 つずつ） | `writeContract` が `LedgerError`、置き場を変えない | `LOOM_RUN_SCHEMA` | U |
| P2-L-3.3 | 正 | `end` の 4 つの形と、`limit` の 12 の理由（`child_failed` を含む） | 全て受ける（API:501） | — | U |
| P2-L-4.1 | 正・異 | 正しい `TEST_DESIGN` と、`role` の外の値・ケースの id の重なり・ファイルの id の重なり | 前者を受け、後者を拒む | `TEST_DESIGN_SCHEMA` | U |
| P2-L-4.2 | 境 | `path` が重なる・`covers` が仕様に無い | 受ける（`cases` が指摘にする） | — | U |
| P2-L-5.1 | 正・境 | `loom_call` を持つ status と持たない status | どちらも読める | — | U |
| P2-L-6.1 | 正・異 | `design_version` が null・空文字・欠ける | null だけを受ける | `TEST_STATUS_SCHEMA` | U |
| P2-L-7.1 | 正・異・境 | `c1`・`c9`・`c10`・`c123` と `c0`・`c01`・`C1`・`1`・空・`c`・`c1a`・` c1` | 前者だけを受ける | `CALL_ID.pattern` | U |
| P2-L-8.1 | 正 | `PART_HANDS`・`PART_METHOD` | API:173 の値で、凍結 | — | U |
| P2-L-9.1 | 正・異 | 正しい `LOOM_RUN` と、2 つの欄が崩れた `LOOM_RUN` | 空と、2 つ以上の文の配列（投げない） | — | U |
| P2-L-10.1 | 正 | `LOOM_RUN`・`TEST_STATUS`（入れ子と日本語） | `contractText(data)` が書いたファイルのバイトと同じ | — | U |
| P2-L-11.1 | 正 | 開いた呼び出しが在る台帳 | 波を締め、`pending` が null、`calls` に `agents: 0` の行、出来事 `call_dropped`、閉じた id を返す | — | U |
| P2-L-11.2 | 境 | 開いた呼び出しが無い | 何もせず null、`closeWave` を呼ばない | — | U |
| P2-L-11.3 | 異 | `closeWave` が関数でない | 台帳を変えずに `LedgerError` | `dropCall` の照合 | U |
| P2-L-12.1 | 正 | 受理の判定の表の全ての行（文書の食い違いの根拠の段 1・2、振る舞いの根拠の段 2・4、`unverified`、再現の結果 `reproduced`・`not_reproduced`・`not_applicable`） | `classifyFindings(audit, verify, run, 鍵)` で呼び、表のとおりに 4 つへ分かれる（API:179） | — | U |
| P2-L-12.2 | 境 | verify の status が無い | 振る舞いは根拠の段 4 以上だけが `required` | — | U |
| P2-L-13.1 | 正 | 段に結んだ黒板と今の run の `call` | `compute` を 1 回呼び、記録を書き、`{ call, check, findings }` を返す | — | U |
| P2-L-13.2 | 異 | `call` が無い・別の段・持ち主が書き手でない・todo が無い | `compute` を呼ばず書かずに `LedgerError` | `runStagedCheck` の照合 | U |
| P2-L-13.3 | 正・境 | `loom_call` を持つ status と持たない status | どちらの status も変えない | — | U |
| P2-L-14.1 | 正 | `{ design_version, files }` | `canon` の sha256 の 16 桁（期待値はテストで `createHash` から作る）。欄の順に依らない | — | U |
| P2-L-14.2 | 境 | `files` の 1 つの指紋・`design_version` を変える | 値が変わる | — | U |
| P2-L-15.1 | 正・異 | `log` に `kind: 'skip'`、`retract` | 前者を書き、後者を拒む | `log` の `kind` の照合 | U |
| P2-L-16.1 | 正 | `api.mjs` の export | `SURFACE` のどれか 1 つに入り、`runStagedCheck` は bind | — | S |
| P2-L-17.1 | 正・異 | `contractProblems(KIND.X, d)` と、第 2 引数の `KIND`・`contractText(KIND.X)`・別名の関数を通した `KIND` | 前者だけを許す | INV-3(b) | S |
| P2-L-18.1 | 正 | `KIND` | 4 つの種類を持つ | — | U |
| P2-L-18.2 | 異 | `run-3.json` を `run-1.json` の次に書く、中身の `run` とファイル名の番号が違う | `LedgerError` | `nameOf`・`sequence` | U |

## 一致の性質

driver と子が同じ値を導く所ごとに、両方を**それぞれの実際の入口から**動かし、出た値を比べる。同じ関数を 2 回呼んで比べることはしない（値がでたらめでも通るため）。

対象は SD:304-315 の共通の部品の 6 項と、SD:270-286 の子の入力の前提の表と固定・再現の判定から閉じて列挙した。A-11〜A-13 は子どうしが同じ値を導く所。

| ID | 導く値 | driver の側の入口 | 子の側の入口 | 出典 |
|---|---|---|---|---|
| A-1 | `impl` の手 4 の指紋（`implKey` と `implFiles`） | `step` が書く `LOOM_RUN.calls[]` の `impl` の手 4 の項の `sig` | verify `full` が書く status の `impl_key` | SD:282、SD:309-311、SD:422 |
| A-2 | 再現の結果の選び方と受理の判定（`reproResults`・`classifyFindings`） | `step` の再現を返すか（H-6）と `disclosures` の 2 | audit `record` が書く記録の指摘 | SD:138、SD:312-315、SD:500 |
| A-3 | 開いている指摘（`openFindings`） | 周の後の判定と、終わる返しの `findings` | test・design の `restart --stage` が役へ渡す指摘 | SD:290、SD:452-455 |
| A-4 | `contract:` の本文（`contractText`） | — （ledger の `writeContract` が書くバイト） | audit の引用の照合 | SD:79 |
| A-5 | 契約の照合（`contractProblems`） | — （ledger の `writeContract` の拒み） | test の `TEST_DESIGN` の組み立て | SD:305 |
| A-6 | 呼び出しの id の形（`CALL_ID`） | `step` が振る id、`LOOM_RUN_SCHEMA` | 5 つの子の `--loom-call` の照合、`FINDINGS_SCHEMA`、status の `loom_call` | SD:49、SD:306 |
| A-7 | 部分の表（`PART_HANDS`・`PART_METHOD`） | `dataProblems`、`LOOM_RUN_SCHEMA` | `writeFindings`（`runStagedCheck`・audit `record`・verify） | SD:49、SD:306 |
| A-8 | `check` の名前（`FINDING_CHECKS`） | data の `parts[].check` と `dataProblems` | 各書き手が書く記録の名前 | SD:157、SD:346 |
| A-9 | 仕様の ID（`specIds`） | `expand` の `--spec` の照合 | test `check cases`、design `check units`、test・design の `init --spec` | SD:226、SD:320-323 |
| A-10 | 層ごとの表記の集合 | `step` が渡す `--layer-target` と、`bad_record` の照合 | audit の path の照合 | SD:76-78 |
| A-11 | 子の台帳の開いた呼び出しを閉じる処理（`dropCall`） | — | test・design・implement の `restart` | SD:307 |
| A-12 | `check` の骨組み（`runStagedCheck`） | — | test `check`・design `check` | SD:308 |
| A-13 | 固定・再現のファイルの集合（`TEST_DESIGN` の `role`） | — | verify の `before`・`full`（`pinSets`・`reproSets`）と test `check cases`（基準の `role` のファイル） | SD:286、SD:365・368 |

各 A の項は、小さな有限の入力の組を全て列挙して（`board.property.test.mjs` の流儀）、次の 3 つを確かめる。

1. **等しい。** 同じ入力の組から、両側が同じ値を出す。
2. **関係する入力で変わる。** 値を決める欄を 1 つ変えると、両側とも値が変わる（でたらめな値・定数では通らない）。
3. **関係しない入力で変わらない。** 値を決めない欄を変えても、両側とも値が変わらない。

| ケース | 入力の組（全て列挙する） | 1 等しい | 2 変わる | 3 変わらない |
|---|---|---|---|---|
| P2-A-1.1 | 単位 1・2 つ × 単位の `paths` が重なる・重ならない × `TEST_DESIGN` の path が単位の `tests` と同じ・違う × `test_uses` が空・在る | `sig` と `impl_key` が等しい | `paths` のファイル・`TEST_DESIGN` の path のファイル・`DESIGN.version` のどれか 1 つを変えると両方が変わる | `test_uses` だけにあるファイル、`DESIGN`・`TEST_DESIGN` のどちらにも無い repo のファイルを変えても両方が変わらない |
| P2-A-1.2 | `DESIGN` が無い（`test` の段） | verify の `impl_key` が null | — | — |
| P2-A-2.1 | 指摘の種類 2 × 根拠の段 1〜4 × `unverified` の真偽 × 再現の結果（無い・`reproduced`・`not_reproduced`・`not_applicable`）× 結果の鍵（同じ・周違い・入り違い・段違い・手違い）× 同じ鍵の結果 1・2 つ | 記録の指摘の id の集合が、driver の `disclosures` の 2 に出ない指摘の集合と等しい。driver が再現を返す ⇔ 同じ鍵の `needsRepro` が空でない | 再現の結果の判定を 1 つ変えると、両側の振り分けが同じ向きに変わる | 鍵の違う結果を足しても、両側とも変わらない |
| P2-A-3.1 | 記録の周 1・2 × 層（今の段・別の段） × 後の周で置き換わる・残る | `restart --stage` が役へ渡す指摘の鍵の集合が、driver の終わる返しの `findings` の鍵と等しい | 今の段の層の指摘を 1 つ足すと両方に現れる | 別の段の層の指摘を足しても、`restart --stage` の側には現れない |
| P2-A-4.1 | `TEST_DESIGN`・`GOAL` × 引用（本物の書き手（test・goal の CLI が `writeContract` で）書いたファイルのバイトの部分・2 字の字下げの直列化だけに在る部分・どこにも無い文） | ファイルのバイトに在る引用だけを audit が確かめる | 契約の 1 つの欄を変えて書き直すと、前の本文だけに在った引用が通らなくなる | 同じ値で書き直しても、結果が変わらない |
| P2-A-5.1 | `TEST_DESIGN` を 1 か所ずつ崩した組（ケースの id・ファイルの id の重なり・`role` の外・`version` の桁） | test の組み立てが拒む ⇔ `writeContract` が拒む | 崩した欄を戻すと両方が受ける | `path` の重なり・`covers` の外の ID では両方とも受ける |
| P2-A-6.1 | 値 `c1`・`c10`・`c0`・`c01`・`C1`・`1`・空・`c1a` | `LOOM_RUN_SCHEMA`・`FINDINGS_SCHEMA`・status の `loom_call`・5 つの子の `--loom-call` が、どの値でも同じ受け入れを返す。I の筋書きで driver が振った全ての id が受かる | — | — |
| P2-A-7.1 | 部分 6 × 手 1〜4 × `method` 2 | `LOOM_RUN_SCHEMA` が受ける（部分・手）の組 = `dataProblems` が受ける組。`writeFindings` が受ける（部分・`method`）の組 = `PART_METHOD` の組 | — | — |
| P2-A-8.1 | data の全ての `check` | 各 `check` を返した呼び出しを本物の書き手に流すと、`FINDING_CHECKS` のその種類の名前の型に合う記録を書く | data の `check` を登録に無い名前に変えると、`dataProblems` が空でなく、書き手は書かない | — |
| P2-A-9.1 | 仕様の文（ID 0・1・2 つ、重なり、崩れた形、2 つの仕様のファイル） | `expand` が受ける ⇔ test・design の `init --spec` が受ける。`cases` と `units` が欠けているとする ID の集合が等しい（同じ `covers` を置く） | ID を 1 つ足すと、両方の欠ける集合に現れる | 崩れた形の ID を足しても変わらない |
| P2-A-10.1 | 表記の 3 形 × 層（渡した層・渡していない層・別の層の表記） | audit が確かめた指摘にして記録に書いた `path` は、driver の照合で `bad_record` にならない。audit が拒む path ⇔ driver が `bad_record` にする path | — | — |
| P2-A-11.1 | test・design・implement × 開いた呼び出しが在る・無い | 3 つの子の `restart` の後の台帳の `pending`・`calls` の最後の行・出来事が同じ形 | — | — |
| P2-A-12.1 | test・design の `check` × 照合の外れ方（`calls` に無い・別の段・書き手でない `check`・todo が無い） | どの外れ方でも、両方が終了コード 2 で書かない | — | — |
| P2-A-13.1 | `role` が `case`・`pin`・`repro` のファイル × goal の基準 `invariant`・`repro` の在る無し | `cases` が `invariant`（`repro`）の基準を満たすとするファイル ⇔ verify が固定（再現）のファイルとして流すファイル | ファイルの `role` を `pin` から `case` に変えると、`cases` が指摘を出し、verify が固定として扱わなくなる | `criteria` だけを変えても、どちらも変わらない |

## 偽物の子の契約

**偽物を置く所。** W の driver のテストで偽物を置くのは、子を動かす部分（設計・LLM・再現・生成）だけにする。記録を書く部分（`check`・`before`・`full`・`record`）は、LLM を要さず決定的なので、本物の CLI と各スキルの `drive` で流す。今の `world.complete` が記録を直に置いていることで、本物の `audit record` の受理の判定と、verify の status の `loom_call` を一度も通っていなかったため。

**偽物の置き場。** 偽物は `tests/helpers/loom-p2-children.mjs` に 1 つずつ置き、W と FC が同じものを import する。偽物は「結果」（止まり方・役の出力に当たる値）を受けて、子が書く契約・status を書く。

**受ける結果を閉じる。** 偽物のモジュールは、子とコマンドごとに受ける結果の集合を export し、集合の外の結果を受けたら投げる。FC はその集合の全てを回す。W の plan が FC で確かめていない結果を偽物に渡せると、今の `world.complete` と同じく、本物と違う振る舞いのまま driver のテストが通るため。

**確かめ方。** 同じ黒板と同じ呼び出しから、本物と偽物を別々の stateDir の写しで動かし、下の「比べるもの」を正規化して等しいことを確かめる。比べる欄は判断で選ばず、読み手から導く: 偽物が書く契約・status の欄のうち、driver の `step` の `snap`（`loom-cli.mjs` の `step` の読み）と、ほかの子が `readContract` で読む欄（implement が読む `TEST_STATUS`、verify が読む `TEST_STATUS`・`TEST_DESIGN`・`DESIGN`、audit が読む契約と添付、test `check ids` が読む `TEST_STATUS`）を、実装の時に grep で列挙して全て比べる。下の表はその最小の集合。

- 本物: 子の `main([command, ...args])` を呼び、続けて子の harness の `drive` を、子が止まるまで回す。Workflow の `agent()` は、偽物に渡したのと同じ結果を返す `fakeAgent` にする（ここで LLM を切る）。
- 偽物: 同じ `command`・`args` と結果を偽物に渡す。

| 比べるもの | 正規化 |
|---|---|
| 終了コード | そのまま |
| `out/<持ち主>/` の下に書いた契約のファイルの名前の集合 | 相対 path |
| status の `stopped.stop`・`loom_call`・`questions[].id` | そのまま |
| test の status の `design_version`・`units[].id`・`units[].tests_hash[]`（`path` と `hash`） | そのまま（指紋は repo の中身から決まるので落とさない） |
| implement の status の `units[].impl_hash[]` | そのまま |
| 契約のファイルのバイト | そのまま（本物は `contractText` の直列化。今の harness の `putContract`・`putTestDesign` は 2 字の字下げで書き、audit の `contract:` の引用の照合で本物と違う結果になる） |
| `TEST_DESIGN`・`DESIGN` の `files`・`units` の id と path | そのまま |
| audit の status の確定の指摘 | `{ id, layer, severity, claim_kind, evidence_level, paths }` に絞る |
| verify の status の `repro` | `{ finding_id, verdict, evidence_level, loom_call }` に絞る |

比べないもの: `events`・`calls`・`agents_total`・`cycle`・`pending`・`unseen`・時刻・役の文（`claim`・`quote` の文）。子の内部の台帳（`<stateDir>/<owner>/`）。

| ケース | 子とコマンド（手の表の行） | 結果の分割 | 列で比べる |
|---|---|---|---|
| P2-FC-1 | test `init`（`test` 手 1） | complete・`needs_input`・`limit` | — |
| P2-FC-2 | test `restart --step plan`（周 2 の手 1） | complete・`blocked` | `init` → `restart --step plan` |
| P2-FC-3 | test `restart --step write`（手 3） | complete（テストのファイルを書く）・`limit` | `init` → `restart plan` → `restart write` → `check`（手 4。本物どうしで、偽物の書いた status の上でも同じ記録になる） |
| P2-FC-4 | design `init`・`restart`（`impl` 手 1） | complete・`needs_input`（価値の問い） | `init` → `restart` |
| P2-FC-5 | implement `init`・`restart`（`impl` 手 3） | complete・`blocked` | `init` → `restart` |
| P2-FC-6 | audit `init`・`reframe`（LLM の部分） | 指摘 0・層と重さの各値の指摘 1 つ・振る舞いの指摘（根拠の段 2）・`limit` | `init`（test-h2）→ `reframe`（test-h4）→ `record`（本物） |
| P2-FC-7 | verify `repro`（`impl` 手 4） | `reproduced`・`not_reproduced`・`not_applicable` | `full`（本物）→ `repro` → audit `record`（本物） |

- FC-3 と FC-6・FC-7 の列は、偽物の書いた status・契約の上で本物の記録を書く部分を流し、本物だけの列と同じ記録になることも比べる。偽物が後の本物の部分の入力として正しいことを確かめるため。
- 偽物が `needs_input`・`limit`・`blocked` を出す結果は、本物で同じ止まり方を起こせる結果だけにする（起こし方は [外部を切る所](#外部を切る所) と、各スキルの今のテストの作り方: 試行の上限は `MAX_ATTEMPTS` の失敗の提出、`limit` は audit の飽和しない読み）。本物で起こせない止まり方は偽物にも置かない。
- `step --failed` の「止まりが在り、かつ終了コード 0 以外」を本物で起こせるかは FC-8 で確かめる。

| ケース | 確かめること |
|---|---|
| P2-FC-9 | 偽物のモジュールに、export した集合の外の結果を渡す | 投げる |
| P2-FC-10 | 偽物と、子の harness の fixture の書き手（`putContract`・`putTestDesign`・`putRecord`）が書く契約のファイル | バイトが `contractText(data)` と同じ |
| P2-FC-8 | 本物の子の CLI のうち、status に止まりを書いてから終了コード 0 以外で終わる経路が在るか（各子の今の拒みの経路を流して、status と終了コードを記録する）。在れば、その経路を V-5.2・V-5.3 の入力に使う。無ければ V-5.2・V-5.3 は偽物だけの入力になり、U1 に挙げたとおり本物の経路では確かめられない（そのとき偽物はこの結果を受ける集合に入れない）|

## 本物をつないだ流れ

`step` が返した `{ skill, command, args }` を、そのまま本物の子の `main([command, ...args])` に渡し、子の harness の `drive` を子が止まるまで回し、また `step` を呼ぶ。LLM は各スキルの `fakeAgent` で切り、テストの実行は `TEST_ARGV` の偽の道具で流す。どの筋書きでも、毎回の子の終了コード・子の status の `loom_call`・記録の `call` が `LOOM_RUN.calls` の項と合うことを確かめる。

| ケース | 筋書き | 期待 |
|---|---|---|
| P2-I-1 | test → impl の合格。役の出力: test の設計の役は 2 つの ID を 1 つのケースの `covers` に置く。執筆の役は `src/app.mjs` の `add` を確かめるテスト（実装の前に落ちる）を書く。実装の役は `add` を書く。audit の役は指摘 0 | 部分の列が H-1.1 と H-2.1 の列を続けたもの。どの子も終了コード 0。`stop: 'complete'`・`end: { kind: 'complete' }`。todo は `test`・`impl` が `passed`。A-1 の一致（`impl` の手 4 の `sig` と verify の `impl_key`）が成り立つ |
| P2-I-2a | test の 2 周目の返し。執筆の役が周 1・周 2 とも何も確かめないテストを書く | 両方の周の `before` の記録に層 `test`・`block`。周 2 の手 1 は `test restart --step plan --stage test` で、設計の役の query に周 1 の `before` の指摘が現れる。`round_limit` で `end`。`impl` の呼び出しを返さない |
| P2-I-2b | test の周 2 での合格。周 1 だけ何も確かめないテスト | 周 2 で合格し、`impl` の周 1 の手 1（`design init`）を返す |
| P2-I-2c | impl の 2 周目の返し。test は合格し、実装の役が周 1・周 2 とも誤った `add` を書く | 両方の周の `full` の記録に層 `impl`・`block`。周 2 の手 1 は `design restart --stage impl`、手 3 は `implement restart`、手 4 は台帳の在る verify への `full`、手 2 の LLM は `audit reframe`。どれも本物で終了コード 0。周 2 の後に `round_limit` で `end`。`test` は `passed` のまま |
| P2-I-3 | 2 つ目の run。I-2a の後 | (1) 5 つの入力を 1 つずつ変えた `expand` は終了コード 2 で、`run-2`・`todo-2`・`measure-2`・判断ログの行を書かない。(2) 同じ入力の `expand` は終了コード 0。(3) run-2 の最初の id は run-1 の最大の次で、`test restart --step plan`。run-1 の test の status（`loom_call` が run-1 の id）では終わったとしない。(4) 合格する役の出力で `complete` まで回る |
| P2-I-4 | 再現を 1 回だけ返す。`impl` の手 4 の audit の役が振る舞いの指摘（根拠の段 2、`src/app.mjs`）を返す。verify の再現の役は `not_applicable` を返す | `verify repro --phase impl-h4` を 1 回だけ返し、次は `audit record`。記録にその指摘が無く、`disclosures` の 2 に載る。変種: 再現の役が `reproduced` を返すと記録に入り（重さ `high`）、周 2 へ進み、周 2 の手 4 で再現をもう 1 回返す（H-7.2）。周 2 も `reproduced` なら記録に入り、`round_limit` で `end` |
| P2-I-5 | 子の失敗。(a) `test check`（手 2）を返された後、`TEST_DESIGN` を消してから本物の `test check` を流す（終了コード 2）。(b) design の役が価値の問いを出す | (a) `step --failed <id>` が `end: { kind: 'limit', reason: 'child_failed' }` を書く（X1）。(b) `needs_input`・`halted_skill: design`・`end` は null。design の `answer` の後、`step` が同じ id を返し、`complete` まで回る |

## mode の流れの退行

mode の流れのテストは、全て通り、main からの差分が次の「許す差分」だけであることを確かめる（P2-M-4.1）。P2 は retro-prevent の照合を狭め、子の harness も変えているので、「期待を変えない」を字面どおりには照らせないため、差分で照らす。

許す差分:

| ファイル | 許す差分 | 出典 |
|---|---|---|
| ledger の `board.test.mjs` | F6 の表に `TEST_FINDINGS`・`DESIGN_FINDINGS` の行を足す | SD:348-353、API:471-476 |
| ledger の `surface.test.mjs` | `EXPECTED` と `KIND_KEYS`・`LEDGER_OPS` に P2 の export・種類・`writeFindings` を足す | API:42、API:327-330 |
| ledger の `test-harness.mjs` | `validFindings` に `call` を足す | API:454 |
| `tests/loom-retro-prevent.test.mjs` | `H.log` の照合を mode の流れのコードに絞る（段の流れの `expand`・`step` を外す） | SD:234 |
| 各子の `test-harness.mjs`、`tests/helpers/loom-inv*.mjs` | P2 の道具（`p2Call`・`putBoard`・`testDesignP2` など）と、INV-3(b) の例外の fixture・検査を足す。今の道具の振る舞いは変えない | SD:294、API:723 |

| 既存のテスト | 保証すること |
|---|---|
| `tests/loom-router.test.mjs` | mode の `decide` の並び（create・update・review）、差し戻しと周の上限、受理の判定（mode の `classifyFindings` は `run`・`key` を null で呼ぶ。引数を 4 つにしたときの退行をここが拾う。M-5）、起動数の上限、判断ログ |
| `tests/loom-verify.test.mjs` | design → test → implement → verify の mode の実契約の連携。mode の `impl_key`（`implFiles` を通さない。M-5 の退行をここが拾う） |
| `tests/loom-test-implement.test.mjs` | mode の test・implement の連携（`tests_for === design_hash`） |
| `tests/loom-report.test.mjs` | mode の停止の報告の形 |
| `tests/loom-retro-prevent.test.mjs` | mode の流れの判断が `decide` で出来事と行の対になること（段の流れの `expand`・`step` を照合の外にする） |
| `tests/loom-inv.test.mjs` | P2 で足したコードを含む全ての loom のスキルで INV-1〜4 の違反が 0 件 |
| test の `flow.test.mjs`、design の `core`・`flow`・`alternatives`・`experiment`、implement の `flow`・`order`、verify の `flow`・`numeric-flow`・`numeric`・`experiment-flow`、audit の `cli`・`core`・`flow`・`lenses`・`principles` | 各子の mode の流れ（`--stage`・`--loom-call` を渡さない経路。C-20） |
| ledger の P1 のテスト（`board`・`board.property`・`stage`・`contracts`・`calls` ほか） | 段・層・指摘の導出と契約 |

## 今あるテストとの対応

「残す」は期待を変えない。「書き直す」は対応するケースの期待と置き場に合わせて直す。「消す」は対応するケースが代わる。

### `plugins/loom/skills/loom/scripts/stage-driver.test.mjs`

| テスト | 扱い | ケース |
|---|---|---|
| D1 | 残す | D-6.1 |
| D2 | 残す | D-4.1 |
| D3 | 残す | D-3.1 |
| D4 | 残す | D-1.1、D-2.1 |
| D5 | 残す | D-1.1、H-1.1（data の側） |
| D6 | 残す | D-1.1、H-2.1（data の側） |
| D7（10 の崩し） | 残す | D-6.2 |
| D8 | 残す | D-5.1 |
| T0・T0b | 残す | E-11.3、E-12.2 |
| T1（崩した todo） | 残す | E-10.1 |
| T2・T2b | 残す | E-11.1、E-11.2 |
| T3（崩した todo） | 残す | E-12.1 |
| T3b | 残す | E-12.2 |
| T4 | 残す | E-13.1（核の側） |

### `plugins/loom/skills/ledger/scripts/findings-p2.test.mjs`

| テスト | 扱い | ケース |
|---|---|---|
| G1 | 残す | F-6.1 |
| G2 | 残す | L-2.1 |
| G3 | 残す | L-18.1 |
| G4 | 残す | L-3.1 |
| G5（崩した run） | 書き直す（L-3.2 の崩しの全てに広げる） | L-3.2 |
| G6 | 書き直す（`child_failed` を足す。API:501） | L-3.3 |
| G7 | 残す | L-4.1 |
| G8（崩した設計） | 残す | L-4.1 |
| G9 | 残す | L-5.1 |
| F1・F2 | 残す | L-1.1 |
| W1 | 残す | F-1.1 |
| W2 | 残す | F-2.1 |
| W3 | 書き直す（部分と `method` の照合を足す） | F-2.2、F-2.3、F-2.4 |
| W3b | 残す | F-2.5 |
| W4 | 残す | F-3.1 |
| W4b | 残す | F-3.3 |
| W4c | 残す | F-3.2 |
| W5 | 残す | F-4.1 |
| W6 | 残す | F-5.2 |
| W7 | 残す | F-5.1 |
| P1 | 残す | C-25.1 |
| P2 | 残す | L-14.1、L-14.2 |
| P3 | 書き直す（鍵つきの `reproResults` で、別の周・入りの結果を選ばないことを足す） | L-12.1、C-23.1 |
| P3b | 書き直す（同上の引数の形） | L-12.2、H-9.3 |

### `plugins/loom/skills/ledger/scripts/common-p2.test.mjs`

| テスト | 扱い | ケース |
|---|---|---|
| C1・C1b | 残す | L-7.1 |
| C2・C3 | 残す | L-8.1 |
| C3b | 消す（A-7.1 が値の組で代わる） | A-7.1 |
| K1・K2 | 残す | L-9.1 |
| K3 | 書き直す（崩しの組を全て列挙する） | A-5.1 |
| K4 | 残す | C-1.2 |
| X1・X1b | 残す | L-10.1 |
| X2 | 残す | L-10.1 |
| S1・S1b | 残す | L-6.1 |
| R1・R1b・R6 | 残す | L-13.1 |
| R2・R3・R4・R5 | 残す | L-13.2 |
| R7・R7b | 残す | L-13.3 |
| D1 | 残す | L-11.1 |
| D2 | 残す | L-11.2 |
| D3 | 残す | C-12.2 |
| D4 | 残す | L-11.3 |

### 子の `scripts/p2-stage.test.mjs`

| テスト | 扱い | ケース |
|---|---|---|
| test TS1 | 残す | C-4.1、R1-3.2 |
| test TS1b | 残す | C-4.3 |
| test TS2 | 残す | C-12.4、R1-3.2 |
| test TS2b | 残す | C-13.1 |
| test TS3 | 残す | C-5.1 |
| test TS4（6 つの入力） | 残す | F-7.1、F-8.1、F-9.1、F-10.1 |
| test TS5（3 つの入力） | 残す | F-14.1、F-15.1、C-2.1 |
| test TS6 | 残す | C-19.2 |
| design DS1 | 残す | C-7.1、R1-3.2 |
| design DS2 | 残す | C-12.1 |
| design DS2b | 残す | C-13.1 |
| design DS3（入力の表） | 書き直す（0・1・2 個の境界と doc の単位を足す） | F-16.1、F-17.1、F-17.2 |
| implement IS1 | 残す | C-8.1 |
| implement IS2 | 残す | C-8.2 |
| implement IS3 | 残す | C-12.1 |
| audit AS1 | 残す | C-17.1 |
| audit AS2・AS2b | 残す | C-24.1、C-24.2 |
| audit AS3 | 残す | C-17.2 |
| audit AS4 | 書き直す（鍵つきの再現の結果で `required` を選ぶ） | C-18.1、H-9.1 |
| audit AS4b | 残す | H-9.2 |
| audit AS5（3 つの重さ） | 残す | F-22.1 |
| audit AS6 | 残す | F-23.1 |
| verify VS1 | 残す | C-9.1、C-10.1 |
| verify VS2 | 残す | F-11.1、F-11.2、F-12.1、F-12.2、R1-3.3 |
| verify VS3 | 書き直す（期待を `implFiles` の定義から手で作り、`test_uses` を変えても変わらないことを足す。一致は A-1） | C-9.2、A-1.1 |
| verify VS4 | 残す | F-18.1、R1-3.3 |
| verify VS4b | 残す | F-18.2 |
| verify VS5 | 書き直す（再現の結果の各項の `loom_call` を足す） | C-16.1 |
| verify VS6 | 残す | C-20.1 |

### `tests/loom-playbook.test.mjs`

偽物を [偽物の子の契約](#偽物の子の契約) の `tests/helpers/loom-p2-children.mjs` に置き換え、記録を書く部分を本物の CLI に替えるので、通しのテストは全て「書き直す」になる。期待は変えず、ケースの ID を名前に付け直す。

| テスト | 扱い | ケース |
|---|---|---|
| K1a | 書き直す | H-1.1、H-1.2、V-13.2、V-8.2 |
| K1b | 書き直す | H-4.1、H-5.2（`test` の手 4） |
| K2a | 書き直す | H-10.1、C-13.1 |
| K2b | 書き直す | H-10.3、V-15.2 |
| K2c | 書き直す | R3-3.4、R3-1.6 |
| K3a | 書き直す | V-16.1、R2-4.1 |
| K3b | 書き直す | V-15.1 |
| K3c | 書き直す | V-14.1 |
| K4a | 書き直す | E-12.2 |
| K4b（T3 の組） | 書き直す | E-12.1 |
| K4c | 書き直す | E-11.1 |
| K4d | 書き直す | E-13.1 |
| O1 | 書き直す | R1-5.1 |
| O2 | 書き直す | R1-5.2 |
| O3 | 書き直す | R1-4.1 |
| O4 | 書き直す | R1-6.1、R1-6.7 |
| O4b | 書き直す | R1-6.2 |
| O5 | 書き直す | V-19.2 |
| O6 | 書き直す | V-20.1 |
| O7 | 書き直す | V-22.1 |
| O8 | 書き直す | R2-1.1、R2-1.2 |
| O9（2 つの止まり） | 書き直す | V-4.2、V-4.3 |
| O10 | 書き直す | R3-3.2 |
| O10b | 書き直す | R3-3.1 |
| O11 | 書き直す | H-6.1 |
| O11b | 書き直す | H-6.2 |
| O11c | 書き直す | H-7.1 |
| O12 | 書き直す | V-23.4 |
| O13 | 書き直す | V-10.1 |
| O14 | 書き直す | V-9.1 |
| O15 | 書き直す | V-12.1 |
| O16 | 書き直す | E-3.2 |
| O17 | 書き直す | V-7.1 |
| O18 | 書き直す | H-5.1 |
| O19 | 書き直す | V-21.1 |
| O20 | 書き直す | V-23.1 |
| O20b | 書き直す | E-13.2 |
| O20c | 書き直す | E-13.1 |
| O20d | 書き直す | V-23.1 |
| O20e | 書き直す | V-23.2 |
| O21 | 書き直す | V-18.2 |
| O22 | 書き直す | V-3.1 |
| O23 | 書き直す | M-1.1、M-1.2 |
| O24 | 書き直す | E-1.2 |
| O24b | 書き直す | E-1.5 |
| O25 | 書き直す | E-7.1 |
| O25b | 書き直す | E-8.1 |
| O25c | 書き直す | E-6.4 |
| O26 | 書き直す | E-5.1、R1-1.1、V-2.1、V-2.2 |
| O26b | 書き直す | R1-1.2、R1-1.5 |
| O27 | 書き直す | R1-2.1、V-17.1 |
| O28 | 消す（値の一致 A-1 が代わる） | A-1.1 |
| O28b | 消す（A-7 が代わる） | A-7.1 |
| O28c | 消す（A-6 が代わる） | A-6.1 |
| O28d | 消す（A-11 が代わる） | A-11.1 |
| O28e | 消す（A-12 と A-8 が代わる） | A-12.1、A-8.1 |
| O28f | 消す（A-4・A-5 が代わる） | A-4.1、A-5.1 |

O28 系を消すのは API:750 に合う（一致の性質を `tests/loom-p2-agreement.test.mjs` に置き、子に写しが無いことの静的な照合は置かない）。

### `tests/loom-inv.test.mjs` と `tests/loom-retro-prevent.test.mjs` の P2 の分

| テスト | 扱い | ケース |
|---|---|---|
| loom-inv「完了の条件 3: contractProblems の第 1 引数の KIND は許し…」（fixture の 1 件） | 残す（静的であることが目的） | L-17.1 |
| loom-inv「完了の条件 8: 実物の .agents/skills/ の loom の名前のスキルに INV-1〜INV-4 を当てて違反 0 件」 | 残す（P2 のコードを対象に含む） | C-3.1 |
| loom-retro-prevent「loom の CLI の mode の流れは判断を H.log で直に書かず…」 | 残す（静的であることが目的。段の流れの `log` を照合の外に置く） | E-13.2、M-4.1 |

### 件数

| 扱い | 件数 |
|---|---|
| 残す | 90 |
| 書き直す | 61 |
| 消す | 7 |

数え方: ループで作るテストは 1 件と数える（D7・T1・T3・G5・G8・F2・TS4・TS5・DS3・AS5・K4b・O9）。名前を 2 つ並べた行（`C1・C1b` など）はそれぞれを 1 件と数える。

## 網羅の表

項目ごとのケース。全ての項目に 1 つ以上のケースが在る。「観点」は、その項目のケースが当たる観点の和で、当てない観点は [仕様の項目](#仕様の項目) の表に理由がある。

| 項目 | ケース | 観点 |
|---|---|---|
| R1-1 | R1-1.1〜1.6、A-6.1 | 正・異・境 |
| R1-2 | R1-2.1〜2.3 | 正・準・境 |
| R1-3 | R1-3.1〜3.4、FC-1〜10 | 正・異 |
| R1-4 | R1-4.1〜4.5 | 正・境 |
| R1-5 | R1-5.1〜5.3 | 準・境 |
| R1-6 | R1-6.1〜6.10、A-1.1 | 正・準・境 |
| R2-1 | R2-1.1〜1.4、I-5 | 正・準・異 |
| R2-2 | R2-2.1、V-25.1 | 正 |
| R2-3 | R2-3.1、R2-3.2、I-1 | 正・境 |
| R2-4 | R2-4.1、R2-4.2、I-3 | 正・準 |
| R3-1 | R3-1.1〜1.6 | 正・境 |
| R3-2 | R3-2.1〜2.4、A-10.1 | 正・異 |
| R3-3 | R3-3.1〜3.6、A-10.1 | 正・異・境 |
| R3-4 | R3-4.1、R3-4.2、A-4.1 | 正・異 |
| H-1 | H-1.1〜1.4、I-1 | 正 |
| H-2 | H-2.1、H-2.2、I-1 | 正 |
| H-3 | H-3.1〜3.7、I-2c、I-3 | 正・境 |
| H-4 | H-4.1〜4.3 | 正・境 |
| H-5 | H-5.1〜5.3 | 正・境 |
| H-6 | H-6.1〜6.5、A-2.1、I-4 | 正・境 |
| H-7 | H-7.1、H-7.2、I-4 | 正・境 |
| H-8 | H-8.1、H-8.2 | 境 |
| H-9 | H-9.1〜9.3、A-2.1 | 正・境 |
| H-10 | H-10.1〜10.3 | 正・境 |
| D-1 | D-1.1 | 正 |
| D-2 | D-2.1 | 正 |
| D-3 | D-3.1 | 正 |
| D-4 | D-4.1 | 正 |
| D-5 | D-5.1、D-5.2、A-8.1 | 正・異 |
| D-6 | D-6.1〜6.3 | 正・異・境 |
| D-7 | D-7.1 | 正 |
| D-8 | D-8.1、D-8.2、E-7.1、E-7.2、E-8.1、E-8.2 | 正・異・境 |
| E-1 | E-1.1〜1.6 | 正・異・境 |
| E-2 | E-2.1〜2.11、I-3 | 準・異・境 |
| E-3 | E-3.1〜3.5 | 正・準・異・境 |
| E-4 | E-4.1〜4.3 | 準・境 |
| E-5 | E-5.1、E-5.2 | 正・境 |
| E-6 | E-6.1〜6.5、A-9.1 | 異・境 |
| E-7 | E-7.1、E-7.2 | 異・境 |
| E-8 | E-8.1〜8.4 | 正・異・境 |
| E-9 | E-9.1 | 正 |
| E-10 | E-10.1 | 異 |
| E-11 | E-11.1〜11.3 | 異・境 |
| E-12 | E-12.1、E-12.2 | 異・境 |
| E-13 | E-13.1、E-13.2 | 正・異 |
| E-14 | E-3.3〜3.5 | 異・境 |
| E-15 | E-2.10、E-2.12〜2.14 | 正・異・境 |
| C-1 | C-1.1、C-1.2 | 正・異 |
| C-2 | C-2.1、F-15.1 | 正 |
| C-3 | C-3.1 | 正 |
| C-4 | C-4.1〜4.3 | 正・異 |
| C-5 | C-5.1、C-5.2 | 正・境 |
| C-6 | C-6.1 | 正 |
| C-7 | C-7.1、C-7.2 | 正・異 |
| C-8 | C-8.1〜8.3 | 正・異・境 |
| C-9 | C-9.1、C-9.2 | 正 |
| C-10 | C-10.1、C-10.2、A-1.1、A-1.2 | 正・境 |
| C-11 | C-11.1、C-11.2、A-13.1 | 正・境 |
| C-12 | C-12.1〜12.5、A-11.1 | 正・準・異 |
| C-13 | C-13.1〜13.4、A-3.1 | 正・境 |
| C-14 | C-14.1 | 正 |
| C-15 | C-15.1、C-15.2、FC-3 | 正 |
| C-16 | C-16.1〜16.3、FC-7 | 正・境 |
| C-17 | C-17.1、C-17.2、FC-6 | 正 |
| C-18 | C-18.1、H-9.1 | 正 |
| C-19 | C-19.1、C-19.2、A-12.1 | 正・異 |
| C-20 | C-20.1 | 正 |
| C-21 | A-1〜A-13 | 正・異・境 |
| C-22 | C-22.1〜22.4、A-1.1 | 正・境 |
| C-23 | C-23.1〜23.5、A-2.1 | 正・境 |
| C-24 | C-24.1〜24.3 | 正・異 |
| C-25 | C-25.1、A-9.1 | 正・境 |
| C-26 | C-12.5 | 異 |
| F-1 | F-1.1 | 異 |
| F-2 | F-2.1〜2.6 | 異 |
| F-3 | F-3.1〜3.3 | 正・境 |
| F-4 | F-4.1、F-4.2 | 準・境 |
| F-5 | F-5.1、F-5.2 | 正・異 |
| F-6 | F-6.1、F-6.2 | 正・境 |
| F-7 | F-7.1〜7.3 | 正・境 |
| F-8 | F-8.1 | 正 |
| F-9 | F-9.1、F-9.2、A-13.1 | 正・境 |
| F-10 | F-10.1 | 正 |
| F-11 | F-11.1、F-11.2 | 正・境 |
| F-12 | F-12.1、F-12.2、A-13.1 | 正・境 |
| F-13 | F-13.1 | 正 |
| F-14 | F-14.1 | 正 |
| F-15 | F-15.1〜15.3 | 正・境 |
| F-16 | F-16.1 | 正 |
| F-17 | F-17.1、F-17.2 | 境 |
| F-18 | F-18.1、F-18.2 | 正・境 |
| F-19 | F-19.1、F-19.2 | 準・異 |
| F-20 | F-20.1、F-20.2 | 正・異 |
| F-21 | F-21.1、R3-2.2〜2.4 | 異 |
| F-22 | F-22.1 | 異 |
| F-23 | F-23.1 | 正 |
| V-1 | V-1.1、V-1.2 | 正・異 |
| V-2 | V-2.1〜2.5、A-1.1 | 正・境 |
| V-3 | V-3.1 | 異 |
| V-4 | V-4.1〜4.4 | 正・異・境 |
| V-5 | V-5.1〜5.4、I-5、FC-8 | 準・異・境 |
| V-6 | V-6.1〜6.3 | 異・境 |
| V-7 | V-7.1、V-7.2 | 準 |
| V-8 | V-8.1、V-8.2 | 正・境 |
| V-9 | V-9.1 | 正 |
| V-10 | V-10.1 | 正 |
| V-11 | V-11.1 | 正 |
| V-12 | V-12.1 | 正 |
| V-13 | V-13.1〜13.3、I-1 | 正・境 |
| V-14 | V-14.1 | 境 |
| V-15 | V-15.1、V-15.2 | 境 |
| V-16 | V-16.1、V-16.2、I-2a、I-2c | 境 |
| V-17 | V-17.1 | 正 |
| V-18 | V-18.1、V-18.2 と下の理由の表 | 正・異 |
| V-19 | V-19.1、V-19.2 | 正・異 |
| V-20 | V-20.1、V-20.2 | 異・境 |
| V-21 | V-21.1 | 正 |
| V-22 | V-22.1、V-22.2 | 異・境 |
| V-23 | V-23.1〜23.4、I-4 | 正・境 |
| V-24 | V-24.1 | 正 |
| V-25 | V-25.1〜25.3 | 正・準・境 |
| V-26 | V-5.5 | 異 |
| M-1 | M-1.1、M-1.2 | 異 |
| M-2 | M-2.1、M-2.2 | 正・境 |
| M-3 | M-3.1、M-3.2 | 正・境 |
| M-4 | M-4.1 | 正 |
| M-5 | M-5.1、M-5.2、M-4.1 | 正・異 |
| L-1 | L-1.1 | 正・異 |
| L-2 | L-2.1 | 正・異 |
| L-3 | L-3.1〜3.3 | 正・異 |
| L-4 | L-4.1、L-4.2 | 正・異・境 |
| L-5 | L-5.1 | 正・境 |
| L-6 | L-6.1 | 正・異 |
| L-7 | L-7.1、A-6.1 | 正・異・境 |
| L-8 | L-8.1、A-7.1 | 正 |
| L-9 | L-9.1、A-5.1 | 正・異 |
| L-10 | L-10.1、A-4.1 | 正 |
| L-11 | L-11.1〜11.3、A-11.1 | 正・異・境 |
| L-12 | L-12.1、L-12.2、A-2.1 | 正・境 |
| L-13 | L-13.1〜13.3、A-12.1 | 正・異・境 |
| L-14 | L-14.1、L-14.2 | 正・境 |
| L-15 | L-15.1 | 正・異 |
| L-16 | L-16.1 | 正 |
| L-17 | L-17.1 | 正・異 |
| L-18 | L-18.1、L-18.2 | 正・異 |
| K-1 | V-13.2、H-5.2、I-1、I-2b | 正・異 |
| K-2 | V-14.1、V-15.2、H-10.1〜10.3、C-13.1 | 正・境 |
| K-3 | V-15.1、V-16.1、R2-4.1、I-2a、I-2c | 正・境 |
| K-4 | E-11.1、E-12.1、E-12.2、E-13.1 | 異・境 |

終わる返しの理由（V-18）を起こすケース:

| `reason` | ケース |
|---|---|
| `goal_layer` | V-10.1 |
| `round_limit` | V-16.1、I-2a、I-2c |
| `upstream` | V-12.1 |
| `no_stage` | V-18.2 |
| `unplaceable` | V-11.1 |
| `child_limit` | V-4.2、M-3.1 |
| `goal_changed` | V-20.1、R1-1.4 |
| `ref_changed` | V-22.1 |
| `frame_changed` | V-19.2 |
| `board` | V-3.1、V-6.3 |
| `bad_record` | R3-3.2〜3.4 |
| `child_blocked` | V-4.3、F-19.1 |
| `child_failed` | V-5.1、I-5 |

## 正本どうしの食い違い

無い。SD と API の食い違いは commit `ce28ff69` で API を SD に合わせて直した（`child_failed` は API:501、`classifyFindings` の 4 つの引数は API:179、`implFiles`・`reproResults` は API:174-175、O28 系の置き場は API:750）。

今の実装はまだ直っておらず、次のケースは今の実装では落ちるはず（実装の直しで通るもの）: V-5.1・I-5(a)・L-3.3・G6（`child_failed`）、L-12.1・M-5.2・A-2.1（`classifyFindings` の引数）、C-22・C-23・A-1.1（`implFiles`・`reproResults` の export）、D-8（`inputs`）、E-2.10・E-2.12〜2.14・E-3.3〜3.5（前の run と入力の比べ方）、V-25・V-5.5（`end` の後と `--failed` の拒み）、C-12.5（台帳の無い `restart`）、C-16.2（再現の対象が 0 件）。

## 正本で決まらない所

SD が書いていない所ではなく、SD の規則をテストでどう起こすかが決まらない所だけが残る。期待は SD で決まっているので保留しない。

| # | 所 | 決まらないこと | 扱い |
|---|---|---|---|
| U1 | 止まりが在り終了コード 0 以外 | V-5.2・V-5.3 の入力（子の status に今の id の止まりがあり、子は終了コード 0 以外）を本物の子で起こせるか | FC-8 で確かめる。起こせなければ V-5.2・V-5.3 は偽物だけの入力で、偽物はその結果を受ける集合に入れない |
| U2 | 枠を run の中で変える手段 | SD:484 の枠（LLM の部分に渡す枠の文と観点の指紋）を、run の中で変える正規の手段が無い | V-19.2 は `frames` か枠の元の値を fixture で置き換えて起こす（今の O5 と同じ） |
