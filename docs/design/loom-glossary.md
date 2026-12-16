# loom の用語集

loom の設計と議論で使う語を、利用者が読んで分かる普通の英語にそろえる。利用者への説明では、この表の英語の語を使う。

- 正本の語は「英語の語」の列。日本語の語は、今の文書を読むための対応として残す。
- 定義は今の文書から取る。段・層・部分・重さの値の一覧は写さず、ledger の [api.md](../../plugins/loom/skills/ledger/references/api.md) の「語彙」と `contracts.mjs` の `PART_HANDS` を正本にする。
- 設計・仕様・コード・テストの語は、この用語集では置き換えない。
- `file:line` は、この用語集を足した commit の時点の行を指す。

## 用語

| 英語の語 | 今の日本語 | コードの識別子 | 定義 | 例 |
|---|---|---|---|---|
| goal | goal | `GOAL`（goal の契約）、`goal_version` | 利用者と合意した「何を作り、何を満たせば終わりか」。run の中では変えず、照らし直さない | 項目「応答を 200 ms 以内にする」と、種類 `numeric` の基準 |
| playbook | playbook | `playbook`（todo の欄）、`playbook-data.mjs` | 1 種類の仕事のやり方を、stage の並びとして持つ data | `create` は `prd` → `spec` → `test` → `impl` |
| run | run | `run`（`todo-<run>.json`・`run-<run>.json` の番号） | board の上で 1 つの playbook を todo の展開から流し、end を書くまで。question では終わらない。return の後に同じ board で続けると、番号を 1 つ増やした新しい run になる | run 1 が `round_limit` で return し、利用者が続けると選んで run 2 を始める |
| board | 黒板（stateDir） | `stateDir`、`boardProblems` | goal 1 つにつき 1 つ置く共有のディレクトリ。goal・todo・artifact の参照・finding・状態を置き、各 stage はここを直に読み書きして写しを作らない | `<stateDir>/out/loom/todo-1.json` |
| todo | todo | `LOOM_TODO`、`items`・`reorders` | run ごとに 1 つ置く、playbook の stage を項目に展開した表。項目ごとに状態（`pending`・`in_progress`・`passed`・`skipped`）を持ち、reorder の記録を追記する | `items: [{stage:'test',state:'passed'},{stage:'impl',state:'in_progress'}]` |
| stage | 段 | `stage`、`STAGE_IDS` | 1 つの artifact を、4 つの step で pass まで回す単位。stage ごとに違うのは、reference、設計と生成の担当、検査の道具だけ | `test` の stage はテストを作り、仕様に照らす |
| artifact | 生成物 | （共通の名前は無い。`refs`・`files` などに散る） | stage が作る物。PRD・仕様・テスト・実装の設計・実装・既存の分析 | `impl` の stage の artifact は実装のコード |
| layer | 層 | `layer`、`LAYER_IDS`、`LAYER_STAGE` | finding の欠陥を生んだ artifact の種類。どの stage がその layer を作るかは `LAYER_STAGE` が決め、`goal` を作る stage は無い | 層 `design` は `impl` の stage が作る |
| reference | 照らす先 | `refs`、`--layer-target` | stage の artifact を照らす、一つ上の layer の artifact | `test` の stage の reference は仕様のファイル |
| check against | 照らす | なし。`check` という名前はコードで別の 3 つに使う（下の「check」の行と `--check`） | artifact が reference を満たすかを、機械の検査か LLM で確かめること | テストを仕様に照らす |
| check | （検査の名前） | `check`（記録の欄・呼び出しの項）、`FINDING_CHECKS` | 1 つの機械の検査か LLM の検査の名前。1 回流すと record が 1 つできる。`check` の stage（review）と `--check`（`expand` の検査の argv）とは別の物 | `before`・`full`・`cases`・`ids`・`units`・`llm` |
| step | 手 | `hand`（普通の英語とずれる）。`loom-cli` のサブコマンド `step` は driver を 1 つ進める命令で、別の物 | stage の中の 1 設計・2 設計レビュー・3 生成・4 検証のどれか。step 2 と 4 だけが check を流して finding を出す | 「`impl` の round 1 の step 4」 |
| part | 部分 | `part`、`PART_HANDS` | step の中で driver が子のスキルへ頼む 1 つの仕事。種類と置ける step は `PART_HANDS` が決める | step 4 の `machine`（1 つの機械の検査）と `llm` |
| call | 呼び出し | `calls`、id `c<n>`、子の status の `loom_call`、記録の `call` | driver が 1 つの part を子のスキルへ頼む 1 回。id は board の全ての run の中で一意で、part が終わったかはこの id で決める | `c12` |
| round | 周 | `round` | stage の step 1 から始まる一巡。番号は stage の今の entry の中で 1 から数え、上限は 2。終わる時は文書の間で食い違う（[食い違い](#食い違い) の 1） | round 1 で finding が出て、round 2 の step 1 へ戻る |
| last round | 最後の周 | `stageRounds`、`afterRound` の `F` | stage の今の entry の record のうち、`round` の番号が最大の round。書いた時刻では決めない。stage をまたぐ前後は (reorder の位置, todo の中の stage の位置, round の番号) の辞書順で決まる（api.md「導出」の「時刻」） | `findings-1-1-2-4-llm.json` と `findings-1-1-1-4-full.json` があれば、最後の round は 2 |
| entry | 入り | `entry`、`stageEntry` | stage に入った回数の番号。1 に、その stage か上流の stage を `from` の持ち主にする reorder の数を足した値で、reorder でだけ増える。新しい run では todo が新しいので 1 に戻る。P2 は reorder を書かないので常に 1 | `spec` の欠陥で reorder した後の `test` は entry 2 |
| key | 鍵 | `findingKey`、`frames` の `<段>#<入り>` | 呼び出しの項では (stage, entry, round, step) の組で、driver は 1 つの key の step を 1 回だけ返す。finding の key は `<stage>/<記録のファイル名>#<id>` | `spec/findings-1-1-2-4-llm#F3` |
| record | 記録 | `FINDINGS_SCHEMA`、`findingsFile`、`writeFindings`。part の `record` と audit の `record` コマンドは、LLM の record を書く仕事の名前 | 1 つの check を 1 回流した結果の 1 ファイル。finding が 0 件でも書き、round の数と open finding はここから導く | `out/verify/stages/impl/findings-1-1-1-4-full.json` |
| finding | 指摘 | `findings[]`、id `F<n>` | artifact の欠陥を、欠陥を生んだ layer・severity・主張・箇所の引用とともに示すもの | `{id:'F1', layer:'impl', severity:'high', ...}` |
| severity | 重さ | `severity`、`FINDING_SEVERITIES` | finding の重さ。`block`・`high` は重い finding で、round 2 で残ると return する。`medium`・`low` だけなら開示して pass にする | `block`（機械の検査の失敗） |
| open finding | 開いている指摘 | `openFindings` | 今の run の finding のうち、owner の stage がその finding の round より後に round を回していないもの。stage の pass は、round の直後の open finding だけで決める | `impl` の step 4 で出た層 `test` の finding は、`test` の stage の open finding |
| owner stage | 持ち主（指摘の） | `owner`（`board.mjs` の内部の関数） | finding の layer を作る stage。今の todo に無ければ owner stage は無い（`goal` など） | 層 `design` の finding の owner stage は `impl` |
| owner skill | 持ち主（台帳・契約の） | `owner`（ledger の `metaUrl` から導く） | board の中の置き場に書けるただ 1 つのスキル。ほかのスキルは読むだけ（ledger の INV-2） | `out/verify/` の owner skill は verify |
| upstream / downstream | 上流・下流 | `upstream`（end の reason） | round の stage から見て、finding の owner stage が todo の中で前にあれば upstream、後にあれば downstream | `impl` の round で出た層 `spec` の finding は upstream |
| carry over | 持ち越し | （名前は無い。`openFindings` から導く） | downstream の layer の finding を今の stage の合否に数えず、owner stage が次に round を回すまで open finding として残すこと | `test` の round で出た層 `impl` の finding を `impl` へ持ち越す |
| reorder | 並べ直し | `reorders`、`reorderCount`、`afterRound` の `kind: 'reorder'` | upstream の finding で stage が止まったとき、その layer を作る stage と downstream の全ての stage を `pending` に戻し、`{ from, cause }` を todo に追記すること。同じ layer からは 2 回まで。P3 から | `{ from: 'spec', cause: ['impl/findings-1-1-1-4-llm#F2'] }` |
| revive | （外した段を）戻す | `afterRound` の `revive` | `skipped` の stage が owner の finding が今の run に在るとき、その stage を `pending` に戻すこと | 外した `spec` に層 `spec` の finding が出たら戻す |
| pass | 合格 | `passed` | stage の round の直後に、自分の layer の open finding が無いこと。round 2 で `medium`・`low` だけのときも、開示して pass にする | `test` が pass して `impl` へ進む |
| skip | 外す | `skipped`、`reason`、`expand --skip` | goal に照らして要らない stage を、todo の展開で理由つきで外すこと。goal の基準の種類が要る stage は外せない | `--skip prd=PRD は既にある` |
| re-check | 呼び直し | （名前は無い。`sig` の比べで決まる） | step 2・4 の part が全て終わった時に、照らした物の fingerprint が今の値と違えば、その step を照らし直すこと。round を使うか、どの call の fingerprint と比べるかは、仕様とコードで食い違う（[食い違い](#食い違い) の 2） | step 4 の後にテストのファイルが書き換わり、照らし直す |
| fingerprint | 指紋 | `sig`（呼び出しの項・`frames`。普通の英語とずれる）、`hash`（`refs`・`TEST_DESIGN.spec`） | 照らす物の中身から作る短い値。照らした後に中身が変わったかを、値の違いで知る | `refs[0].hash` の 16 桁の 16 進 |
| frame | 枠 | `frames`、`frame_changed` | (stage, entry) ごとに固定する check の名前の集合と、その fingerprint。同じ entry の round の間で変われば `frame_changed` で return する | `frames['impl#1'].checks` は `units`・`llm`・`full`・`llm` |
| contract | 契約 | `writeContract`・`readContract`、各 `*_SCHEMA` | スキーマを持ち、owner skill だけが board に書く JSON のファイル。ほかのスキルは写さずに直に読む | `LOOM_RUN`、`TEST_DESIGN`、指摘の record |
| driver | driver | `stage-driver.mjs` の `stageStep`、`loom-cli step` | board を読んで次に返すもの（call・question・return）を決め、todo と `LOOM_RUN` を書く loom の部品。stage ごとの分岐を持たない | `step` が `{ action: 'call', id: 'c3', ... }` を返す |
| end | 終わり | `end`（`LOOM_RUN` の欄） | run の終わりの記録。`complete`、`goal`、`limit` と reason のどれかで、書いた run はもう進まない | `{ kind: 'limit', reason: 'round_limit' }` |
| return | 終わる返し | `stop: 'return'`、`end.kind` が `goal`・`limit` | end を書いて run を終え、利用者へ返すこと。利用者は、残りを受け入れて同じ board で新しい run を始めるか、goal を直して新しい board で始めるかを選ぶ | round 2 に `high` が残り `round_limit` で返す |
| question | 答えて続く問い | `stop: 'needs_input'`、`questions`、子の `answer`・`dismiss` | end を書かずに止まり、利用者が答えると同じ run が同じ call の id で続く止まり方。goal で決まらない価値の問いだけがこれになる | design の `value` の問い |
| complete | 完了 | `stop: 'complete'`、`end.kind: 'complete'` | end を書いて run を終える止まり方のうち、playbook を終えたもの。条件は文書の間で違う（[食い違い](#食い違い) の 3） | `test` と `impl` が `passed` |
| disclosure | 開示 | `disclosures`（`REPORT_SCHEMA`） | 止めずに利用者へ知らせる事柄。報告の先頭に skip した stage を出す | round 2 で pass にした `low` の finding |
| child skill | 子のスキル | `skill`（呼び出しの返り値） | driver が part を頼むスキル。P2 では test・design・implement・verify・audit | `impl` の step 3 は implement |
| previous run | 前の run | （名前は無い） | board の run のうち、todo を持つ番号が最大の run。新しい run の入力と goal の版をこれと比べる | run 2 の `expand` は run 1 の `LOOM_RUN` と比べる |

## 候補から選んだ語

| 英語の語 | 候補 | 選んだ理由 |
|---|---|---|
| step（手） | step・phase・hand | 普通の英語で順の 1 つを指す語。phase は design の phase と `--audit-phases` に、hand は普通の英語で意味が通らない |
| round（周） | round・cycle・iteration・pass | コードの `round` と同じ。cycle は mode の流れの `cycles#`・`max_cycles` と、pass は合格と重なる |
| entry（入り） | entry・visit・attempt | コードの `entry` と同じで、stage に入った回を指す。attempt は同じ物のやり直しに読める |
| check against（照らす） | check against・evaluate・verify・review | 「何に対して」を目的語に取れる。verify と review はスキルと playbook の名前に重なる |
| board（黒板） | board・blackboard・state directory | コードの `boardProblems` と同じ。blackboard は設計の型の専門語で、state directory は置き場の実体の名前 |
| owner stage / owner skill（持ち主） | owner・producer・writer | 意味が 2 つあるので、語を分けて混同を防ぐ（[食い違い](#食い違い) の 4） |
| reorder（並べ直し） | reorder・rewind・restart from | コードの `reorders` と同じで、todo を書き換えることを指す。rewind は意味が近いが、名前を 2 つにする |
| re-check（呼び直し） | re-check・rerun・retry | やり直すのは照らす step（2・4）だけ。retry は失敗のやり直しに読める |
| fingerprint（指紋） | fingerprint・hash・signature | 変化を知るための値という使い道を言う。コードの `sig` は暗号の署名に読める |
| return（終わる返し） | return・exit・hand back | コードの `stop: 'return'` と同じ |
| question（答えて続く問い） | question・pause・input request | 利用者に見えるのは問いで、コードの `questions` と同じ |

## 食い違い

定義を 1 つに決めず、出典を並べる。

1. **round の終わり。**
   - `docs/design/loom-playbook.md:85` は「手 2 か手 4 で指摘が出たとき、または合格したとき」に終わるとする。
   - `docs/design/loom-p2-stage-driver.md:21` と `docs/requirements/loom-p2.md:18` は、照らした対象が照らした後に変わったとき（re-check）と、run を終えたときも終わりに足し、round 2 で軽い finding だけなら同じ round を続けるとする。
   - `docs/design/loom-p2-stage-driver.md:344-347` は、P2 の PR で設計文書の定義を直すとしており、まだ直っていない。
   - `plugins/loom/skills/ledger/references/api.md:521` は、round を「今の run で（段・入り・周の番号）が同じ記録の集まり」とする、記録の側の定義で、いつ終わるかを持たない。
2. **re-check が round を使うか。**
   - `docs/specifications/loom-p2-driver.md` の SP-LOOMP2DRIVER-005 と `docs/design/loom-p2-stage-driver.md:66` は、round を 1 つ使い、round 2 では `round_limit` で return するとする。
   - `plugins/loom/skills/loom/scripts/stage-driver.mjs:406-407` は、コメントが「周は進めない」で、同じ round のまま step の最初の part を返す。
   - 比べる fingerprint も違う。仕様と `docs/design/loom-p2-stage-driver.md:65` は step の全ての call の `sig` と比べ、`stage-driver.mjs:407` は最後の call の `sig` だけと比べる。
   - コードの最後の変更（commit 7a745d08）は、仕様の変更（commit ff4cb253）より前にある。
3. **complete の条件。**
   - `docs/specifications/loom-p2-driver.md` の SP-LOOMP2DRIVER-008 は、todo の全ての項目が `passed` か `skipped` になったら complete とする。
   - `docs/design/loom-playbook.md:168` は、それに加えて、goal の全ての項目が、skip しない stage が作る最も下の layer までで満たされることを条件にする。
   - `docs/design/loom-p2-stage-driver.md:49` は、この goal の照合を P3 に回している。

次の 2 つは、文書の間の矛盾ではなく、同じ語が 2 つ以上の物を指す多義。

4. **owner（持ち主）の 2 つの意味。**
   - `plugins/loom/skills/ledger/references/api.md:522` と `plugins/loom/skills/ledger/scripts/board.mjs:10` は、finding の持ち主を、その layer を作る stage とする。
   - `plugins/loom/skills/ledger/references/api.md:48` と `docs/design/loom-p2-stage-driver.md:84`（INV-2）は、台帳・契約の持ち主をスキルとする。
   - `docs/design/loom-playbook.md:113` の「持ち主だけが書き、ほかの段は契約を直に読む」は、スキルの意味の持ち主と stage を同じ文で並べている。
   - この用語集は、owner stage と owner skill の 2 語に分けた。
5. **`check` の 4 つの意味。** 段の id の `check`（review。`docs/design/loom-playbook.md:174`）、record の欄の `check`（検査の名前。`plugins/loom/skills/ledger/references/api.md:455`）、`expand --check`（機械の検査の argv。`docs/specifications/loom-p2-run.md:33`）、動詞の「照らす」。この用語集は、動詞を check against、検査の名前を check とし、段の `check` には英語の語を当てない。
