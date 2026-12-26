# create・fix の prd・spec の段を流す

`create` か `fix` の playbook で始めた run の、`prd`・`spec` の段の手 1（文書の設計）と手 3（文書の生成）の流し方。段の並び・手の意味・合格は [docs/design/loom-playbook.md](../../../../../docs/design/loom-playbook.md) の「共通の段」と「生成物と照らす先」、`next`・`record-hand` の欄は [design.md の「CLI オプションとコマンド」](design.md#cli-オプションとコマンド) が正本で、ここでは写さない。`fix` の `init` と `analyze` の段は [fix.md](fix.md) を読む。

## 前提

- `S` は loom の stateDir（絶対 path）、`R` は repo、`Q` は依頼文のファイル（どちらも `S` の外）。triage・flow・settle・draft・probe は全て同じ `S` に書き、互いの契約を ledger の `readContract` で読む。別の stateDir を使うと、loom の照合と draft の `mark-audited` が契約を見つけられない。
- 内部スキルの CLI は `node [SKILL_DIR]/../<名前>/scripts/<名前>-cli.mjs`（`[SKILL_DIR]` は loom のディレクトリ）。役（intake・flowFramer・resolver・writer）の起動の仕方と結果の形は、各スキルの本文を `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。本文の手順を言い換えない。
- 出力は JSON 1 行、拒否は終了コード 2 と stderr の理由。拒否は数えず、理由を直して同じコマンドを流す（例外は settle の引用の拒否。[手 1](#手-1-文書の設計)）。

## 通し

1. `CLI init --state S --repo R --request Q --goal <goal> --parts <parts.json> --playbook create [--cases <manifest>] [--measure <file>]` → goal を固める → `CLI expand-todo --state S [--skip <stage>:<理由> ...]`。以後は `CLI next --state S` が返す手に従う。`prd` だけを外す run（`--skip prd`）は、照らす先の保存済みの要求文書を `init` か `expand-todo` の `--layer-files '{"prd":["R/docs/requirements/<topic>.md"]}'` で渡す（無ければ `expand-todo` が拒む。`--artifact prd` で通しても、照らす先は空のまま）。`prd`・`spec` を両方外す run は [SKILL.md の手順 4](../SKILL.md#手順) に従う。
2. `next` が `stage: prd|spec`・`hand: 1` を返したら、下の「手 1」を流して `CLI record-hand --state S --stage <stage> --hand 1 --subkind design` で確定する（次の `next` に任せてもよい。条件は同じ）。手 2 の対象は、この手で作った契約（`triage.json`・`decisions.json`・`resolutions.json`、`spec` は `flow.json` も）に決まっているので、手 1・手 2 の `--target-files` は拒む。
3. 手 2・4（`method: machine|llm`）は `next` の返り値どおりに流す（LLM は `audit`。返り値の `audit` を `audit` の `--phase`・`--stage-hand`・`--lenses` に渡す）。段が開いている間に契約を書き換えると、手 2 が返り直す。
4. `hand: 3` を返したら、下の「手 3」を流し、この段で draft が書いた文書を全て挙げて `CLI record-hand --state S --stage <stage> --hand 3 --subkind generate --target-files '["R/docs/<kind>/<topic>.md"]' --layer-files '{"<stage>":["R/docs/<kind>/<topic>.md"]}'` で確定する（`<kind>` は `prd` なら `requirements`、`spec` なら `specifications`）。2 つとも必須。
   - `--target-files` は手 4 が検査する対象。`R/docs` の外のファイルは拒む。
   - `--layer-files` は後の段が照らす先（`spec` の段は PRD、`test`・`impl` の段は仕様）。渡さなくても `record-hand` は拒まない。PRD を省くと、`spec` の段が照らす先の無いまま検査する。仕様を省くと、仕様の ID を `covers` に持つテストの設計が、`test` の段の `test_design` で「covers の <id> が今の仕様と goal に無い」と指摘される。この指摘は `design` を流し直しても消えないので、`record-hand` に `--layer-files '{"spec":[...]}'` を渡して直す。値は層ごとに置き換わるので、その層のファイルを全て並べる。
   - triage の `--fixed` で照らす先にする、この run が書いていない要求文書は、`prd` の段の手 3 の `--layer-files` の `prd` に、書いた文書と並べて渡す。loom は triage の契約から拾わないので、渡さないと `spec` の段の照らす先に入らない。
5. 段が合格する前に、driver が `draft mark-audited --state S` で監査した木を控える（段の data の `generator.seal`。呼び手は流さない）。控えられなければ `blocked`（`insufficient_evidence`）で止まり、`reasons` に戻し方が載る。
6. 段が合格したら、次の段の手 1 の前に次を流し、結果を段ごとに `S` の外へ控える。次の段の triage・settle の `init` は裁定を、`draft init` は `report.md` と status を消すので、後からは保存も控え直しもできない。
   - `draft put --state S` で保存し、`formal_models[].warnings` を控える（段は止めない）。
   - `draft report --state S` で事後報告を書き、返り値の `path` のファイル（`report.md`）を写す。
   - `S/out/draft/status.json` の `open_tbd`（開いている TBD の ID）を控える。

   控えても利用者へは返さず、run を続ける。利用者に見せるのは、run が止まったときの [SKILL.md の「報告」](../SKILL.md#報告)。並べ直しで同じ段がまた合格したら、その段の控えを置き換える。
7. 上の層の指摘で並べ直されたら、`next` が返す段の手 1 から同じ手順で入り直す（triage・flow・settle の `init` は前の契約を消して流し直せる）。前の周・入り・run の契約が残っていても、流し直さなければ手 1 は確定しない。

## 手 1: 文書の設計

段の data の `designer.skills` の順（`prd` は triage → settle、`spec` は triage → flow → settle）に、それぞれ `step: null` まで回す。

手 1 の返り値のうち次の欄を、intake の起動 prompt に渡す（triage の CLI は受けない）。空の欄は渡さなくてよい。渡さないと、場合の行が決定に載らず、前の周の指摘も直らない。

| 欄 | 中身 |
|---|---|
| `inputs.cases` | `--cases` で固定した場合（`id`・`when`・`then`・`grounds`）。intake が決定の `value` に 1 行ずつ書き、手 2 の `case_coverage` がその `value` だけを行ごとに照らす |
| `open_findings` | 前の周か、後の段から戻された指摘 |
| `inputs.analysis` | `fix` の既存の分析（path と指紋） |

`inputs.update_targets` の既存の文書は、triage の `init` に `--existing <文書のキー>=<path>` で渡す。ただし、この run が書かない固定の要求文書は、ここに載っても `--existing` に入れず `--fixed` で渡す（`--existing` の文書は writer の単位に入れることが必須になり、両方に渡すと `init` が拒む）。

| スキル | コマンド |
|---|---|
| triage | `init --state S --stage <stage> --request Q [--fixed requirements/<topic>=<R の中の保存済みの要求文書> …] [--existing …] [--past …]` → `next` → intake → `ingest --result <result>` を繰り返す。`spec` は `--fixed` で照らす先の要求文書を 1 つ以上渡す。goal の契約は triage が `S` から読む |
| flow | `init --state S` → `begin` → flowFramer → `check --result <result>` を繰り返す（`spec` だけ） |
| settle | `init --state S [--limit <周の上限>]` → `begin` で分かれる。`resolver` は resolver → `ingest --result <result>`、`probe` は probe の本文（`body probe`）で `query` の束を `S` で流し → `absorb`、`null` は `stop` を読む |

`spec` の段は settle が `step: null` になった後、draft の前に `flow begin --state S` をもう一度流す。flow は今の settle の裁定で静的に再計数し、`step: null` なら draft へ、`flowFramer`（裁定の反映の波）なら上の flow の手順で `check` を `step: null` まで回してから draft へ進む。flow が読む settle は flow の `init` の後に始まった run だけで、前の段や前の run の裁定は出典にも再計数にも使わない。

手 1 は、段の data の `designer.skills` の全てがこの手の間に `complete` になって今も `complete` で、triage の plan がこの段のもので、settle（`spec` は flow も）が今の決定を、flow が今の裁定を読んでいるときだけ確定する。`record-hand` が拒んだら、理由の挙げたスキルとその後のスキルを流し直す。理由が flow の再計数なら、settle の後に flow を `init` からやり直していなければ `flow begin` だけを、やり直していれば settle を `init` から流し直してから `flow begin` を流す。

settle の `needs_input` は、playbook の run では利用者へ返さない（[loom-playbook.md の「利用者へ返すとき」](../../../../../docs/design/loom-playbook.md#利用者へ返すとき)）。

- `hold_failed`・`converted_failed`・`question` で `SETTLE_STATUS.questions` に問いがある: 問いごとに、既存の決定 → 調査 → 実験 → 自分で選ぶの順に根拠を集め、`CLI record-hand --state S --judgment '<JSON>'` で記録する（欄は design.md の `record-hand --judgment`）。`question` で候補を選ぶなら、`S/out/settle/resolutions.json` の同じ `id` の `options` の `label` をそのまま `text` に書き、理由は `--judgment` の記録に書く（`label` 以外の文は自由記述になり、書き直しと検証の周が増える）。同時に答える問いは、答えが互いに両立するように選ぶ。全ての問いの答えを `{ "answers": [{ "id", "text" }] }` で `S` の外に書き、`settle answer --state S --answers <file> --by judgment --ref judgment:<判断の id>` を流して `begin` に戻る。周の数（`rounds`）は持ち越し、答えた項目の連続失敗だけが 0 に戻る。
- `cycle_limit` と、周の余りが無い `hold_failed`・`converted_failed`（`questions` が空）: 答えでは再開できない（`answer` は拒む）。手 1 を確定せずに止まりを報告し、上限を上げた `settle init` からやり直すかを利用者が決める。
- 同じ裁定が、`answered_by` の引用が照合元に無いことで `settle ingest` に 2 回続けて拒まれた（引用の文が違っても数える）: 3 回目を流さず、手 1 を確定せずに報告する。
- 利用者が後から直すときは、止まっている間なら `settle answer --by user`（`--ref` は付けない）、判断を記録した後なら `CLI correct --state S --id <判断の id> --text <訂正>` で、その判断に依る事項だけを開き直す。

## 手 3: 文書の生成

`draft init --state S --repo R --request Q --stage <stage>` → `begin` → writer → `ingest --unit <単位> --result <result>` を `step: null` まで繰り返す。

- `--repo` は文書を `R` の `docs/<kind>/<topic>.md` に直接書き、meta は `S` の draft の置き場に置く。既存の文書は `R` の path から読む。
- `--stage prd` は要求文書を、`--stage spec` は仕様書を持つ単位だけを書く。同じ単位の他の種類の文書は writer に読むだけで渡る。
- 書いた木は手 4 の検査と audit が照らし、合格の前に driver が控える（上の 5）。控えた後に木を変えると `mark-audited`・`put` が拒む。

## 既知の制約

- `prd`・`spec` の合格の後に設計の契約が変わっても、run は気づかない（契約の置き場は段で分かれず、`spec` の段が `prd` の契約を置き換えるため）。`spec` の段から `prd` の手段を打ち切ったときの probe も、`prd` の設計として `spec` の契約を読む。合格した文書の変化は手 4 の照合が見る。
- 同じ手 1 の中で triage だけを流し直し、決定が同じまま未決（`open`）か plan だけが変わったときは、古い flow・settle のまま手 1 が確定する。triage を流し直したら、後のスキルも流し直す。
- intake に入力が届いたかは確かめない。`--cases` の run で場合が届かなければ、手 2 が欠けとして返す。
- 場合の行に、曖昧語（「など」「等」）・どの文書にも無い項目の形の ID（`PR-…`・`SP-…`）・開いている TBD の ID があると、draft の機械の検査が指摘する。指摘どおりに言い換えると、手 4 の `case_coverage` が欠けとして返す。回り続けはしない。逐語の行に戻せば draft の指摘が残っても段は合格し、毎周言い換えれば 8 周で `failed`（`means_exhausted`）で止まる（固定の応答で確認）。条件・結果の語は、`--cases` を書くときに `when`・`then` へ依頼文のその語を含まないひと続きの部分を選べば避けられる（語を抜いてつなげた文は `init` が拒む）。
- 内部スキルの CLI は router の「## 呼ぶ」の辺に無く、`body` の allow rule にも当たらない。許可の規則で絞っている環境では、それぞれの CLI の実行に確認が要る。
- settle の周の余りが無い止まり（手 1 の 2 つ目の項）は、playbook の run でも利用者の判断を待つ（周の上限を自律判断で上げない）。
- 引用の照合が確かめるのは、引用が原文に在ることだけ。引用が決定を支えるかは見ないので、短い引用は別の文脈の語でも通る。`--existing` の文書はこの run が書き換えるので、手 1 に戻ると、run が書いた文も引用できる。先例の `ref` と、`measured`・`answered_by` 以外の裁定の evidence は、実在を静的に見ない。
- 決定どうしの矛盾は、`targets` の言葉が同じ組だけを見る（違う言葉で書いたものは組にならない。`targets` の無い決定は settle の `init` の `untargeted` に出るだけ）。裁定どうし・裁定と決定・問いどうし・回答どうしと、settle の後に flow が反映した要素は、組として見ない。
- 裁定が別の裁定を `supersedes` で覆うと、覆された側が閉じていた未決も閉じた扱いのまま残る。
- settle の `cycle_limit` は、周の上限が既定の 2 のとき、組の矛盾を問いにしてその問いが 1 度落ちた、組の裁定が 2 度続けて落ちた、自由記述の書き直しが最後の周で落ちた、のどれでも起こる。候補の `label` で答えれば、最後のものには入らない。
- 引用の拒否が 2 回続いたら報告する規則は、コードは数えない。
- draft の `no_progress`・`undeclared` は create の経路では働かない（[draft の手順 5](../../draft/SKILL.md#手順)）。
