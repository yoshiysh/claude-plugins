# create の prd・spec の段を流す

`CLI init --playbook create` で始めた run の、`prd`・`spec` の段の手 1（文書の設計）と手 3（文書の生成）の流し方。段の並び・手の意味・合格は [docs/design/loom-playbook.md](../../../../../docs/design/loom-playbook.md) の「共通の段」と「生成物と照らす先」、`next`・`record-hand` の欄は [design.md の「CLI オプションとコマンド」](design.md#cli-オプションとコマンド) が正本で、ここでは写さない。

## 前提

- `S` は loom の stateDir（絶対 path）、`R` は repo、`Q` は依頼文のファイル（どちらも `S` の外）。triage・flow・settle・draft・probe は全て同じ `S` に書き、互いの契約を ledger の `readContract` で読む。別の stateDir を使うと、loom の照合と draft の `mark-audited` が契約を見つけられない。
- 内部スキルの CLI は `node [SKILL_DIR]/../<名前>/scripts/<名前>-cli.mjs`（`[SKILL_DIR]` は loom のディレクトリ）。役（intake・flowFramer・resolver・writer）の起動の仕方と結果の形は、各スキルの本文を `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。本文の手順を言い換えない。
- 出力は JSON 1 行、拒否は終了コード 2 と stderr の理由。拒否は数えず、理由を直して同じコマンドを流す。

## 通し

1. `CLI init --state S --repo R --request Q --goal <goal> --parts <parts.json> --playbook create [--cases <manifest>] [--measure <file>]` → goal を固める → `CLI expand-todo --state S [--skip <stage>:<理由> ...]`。以後は `CLI next --state S` が返す手に従う。`prd` だけを外す run（`--skip prd`）は、照らす先の保存済みの要求文書を `init` か `expand-todo` の `--layer-files '{"prd":["R/docs/requirements/<topic>.md"]}'` で渡す（無ければ `expand-todo` が拒む。`--artifact prd` で通しても、照らす先は空のまま）。`prd`・`spec` を両方外す run は [SKILL.md の手順 4](../SKILL.md#手順) に従う。
2. `next` が `stage: prd|spec`・`hand: 1` を返したら、下の「手 1」を流して `CLI record-hand --state S --stage <stage> --hand 1 --subkind design` で確定する（渡す対象は未決。[既知の制約](#既知の制約)）。
3. 手 2・4（`method: machine|llm`）は `next` の返り値どおりに流す（LLM は `audit`。返り値の `audit` を `audit` の `--phase`・`--stage-hand`・`--lenses` に渡す）。手 2 は、手 1 の対象が無いと通せない（[既知の制約](#既知の制約)）。
4. `hand: 3` を返したら、下の「手 3」を流し、この段で draft が書いた文書を全て挙げて `CLI record-hand --state S --stage <stage> --hand 3 --subkind generate --target-files '["R/docs/<kind>/<topic>.md"]' --layer-files '{"<stage>":["R/docs/<kind>/<topic>.md"]}'` で確定する（`<kind>` は `prd` なら `requirements`、`spec` なら `specifications`）。2 つとも必須。
   - `--target-files` は手 4 が検査する対象。`R/docs` の外のファイルは拒む。
   - `--layer-files` は後の段が照らす先（`spec` の段は PRD、`test`・`impl` の段は仕様）。渡さなくても `record-hand` は拒まない。PRD を省くと、`spec` の段が照らす先の無いまま検査する。仕様を省くと、仕様の ID を `covers` に持つテストの設計が、`test` の段の `test_design` で「covers の <id> が今の仕様と goal に無い」と指摘される。この指摘は `design` を流し直しても消えないので、`record-hand` に `--layer-files '{"spec":[...]}'` を渡して直す。値は層ごとに置き換わるので、その層のファイルを全て並べる。
   - triage の `--fixed` で照らす先にする、この run が書いていない要求文書は、`prd` の段の手 3 の `--layer-files` の `prd` に、書いた文書と並べて渡す。loom は triage の契約から拾わないので、渡さないと `spec` の段の照らす先に入らない。`prd` の段の合格の後に足すと、手 1 の対象が無い今の手順では、完了の直前に `blocked`（`insufficient_evidence`）で止まる。
5. 段が合格する前に、driver が `draft mark-audited --state S` で監査した木を控える（段の data の `generator.seal`。呼び手は流さない）。控えられなければ `blocked`（`insufficient_evidence`）で止まり、`reasons` に戻し方が載る。
6. 段が合格したら、次の段の手 1 の前に `draft put --state S` で保存し、`draft report --state S` で事後報告を書く。`put` の `formal_models[].warnings` は段を止めず、利用者への報告に載せる。`DRAFT_STATUS` は 1 つなので、`spec` の段の `draft init` は `prd` の status を置き換える。`put` の前に次の段へ進むと、`prd` の監査した版を保存できなくなる。
7. 上の層の指摘で並べ直されたら、`next` が返す段の手 1 から同じ手順で入り直す（triage・flow・settle の `init` は前の契約を消して流し直せる）。

## 手 1: 文書の設計

段の data の `designer.skills` の順（`prd` は triage → settle、`spec` は triage → flow → settle）に、それぞれ `step: null` まで回す。

| スキル | コマンド |
|---|---|
| triage | `init --state S --stage <stage> --request Q [--fixed requirements/<topic>=<R の中の保存済みの要求文書> …] [--existing …] [--past …]` → `next` → intake → `ingest --result <result>` を繰り返す。`spec` は `--fixed` で照らす先の要求文書を 1 つ以上渡す。goal の契約は triage が `S` から読む |
| flow | `init --state S` → `begin` → flowFramer → `check --result <result>` を繰り返す（`spec` だけ） |
| settle | `init --state S [--limit <周の上限>]` → `begin` で分かれる。`resolver` は resolver → `ingest --result <result>`、`probe` は probe の本文（`body probe`）で `query` の束を `S` で流し → `absorb`、`null` は `stop` を読む |

`spec` の段は settle が `step: null` になった後、draft の前に `flow begin --state S` をもう一度流す。flow は今の settle の裁定で静的に再計数し、`step: null` なら draft へ、`flowFramer`（裁定の反映の波）なら上の flow の手順で `check` を `step: null` まで回してから draft へ進む。flow が読む settle は flow の `init` の後に始まった run だけで、前の段や前の run の裁定は出典にも再計数にも使わない。

settle の `needs_input` は、playbook の run では利用者へ返さない（[loom-playbook.md の「利用者へ返すとき」](../../../../../docs/design/loom-playbook.md#利用者へ返すとき)）。

- `hold_failed`・`converted_failed`・`question` で `SETTLE_STATUS.questions` に問いがある: 問いごとに、既存の決定 → 調査 → 実験 → 自分で選ぶの順に根拠を集め、`CLI record-hand --state S --judgment '<JSON>'` で記録する（欄は design.md の `record-hand --judgment`）。全ての問いの答えを `{ "answers": [{ "id", "text" }] }` で `S` の外に書き、`settle answer --state S --answers <file> --by judgment --ref judgment:<判断の id>` を流して `begin` に戻る。周の数（`rounds`）は持ち越し、答えた項目の連続失敗だけが 0 に戻る。
- `cycle_limit` と、周の余りが無い `hold_failed`・`converted_failed`（`questions` が空）: 答えでは再開できない（`answer` は拒む）。手 1 を確定せずに止まりを報告し、上限を上げた `settle init` からやり直すかを利用者が決める。
- 利用者が後から直すときは、止まっている間なら `settle answer --by user`（`--ref` は付けない）、判断を記録した後なら `CLI correct --state S --id <判断の id> --text <訂正>` で、その判断に依る事項だけを開き直す。

## 手 3: 文書の生成

`draft init --state S --repo R --request Q --stage <stage>` → `begin` → writer → `ingest --unit <単位> --result <result>` を `step: null` まで繰り返す。

- `--repo` は文書を `R` の `docs/<kind>/<topic>.md` に直接書き、meta は `S` の draft の置き場に置く。既存の文書は `R` の path から読む。
- `--stage prd` は要求文書を、`--stage spec` は仕様書を持つ単位だけを書く。同じ単位の他の種類の文書は writer に読むだけで渡る。
- 書いた木は手 4 の検査と audit が照らし、合格の前に driver が控える（上の 5）。控えた後に木を変えると `mark-audited`・`put` が拒む。

## 既知の制約

- 手 1 で段ごとに固定した設計の文書がまだ決まっていないので、`record-hand --hand 1` に渡す対象が無い。対象の決め方は未決。
  - `prd`・`spec` の手 2 の LLM の `audit` は対象が空で始められず、この手順だけでは段を最後まで流せない。`--cases` を付けた run では、その前の機械検査 `case_coverage` が対象 0 件のため全ての場合を欠けとし、LLM の手に届かない。
  - triage・settle の契約を対象に渡すと、`spec` の段がそれを書き換えるので、完了の直前に `blocked`（`insufficient_evidence`）で止まる。
  - 手 1 の対象が無いまま手 3 で `--layer-files` を渡すと、手 2 が生成済みの文書を対象に返り直す。
- 内部スキルの CLI は router の「## 呼ぶ」の辺に無く、`body` の allow rule にも当たらない。許可の規則で絞っている環境では、それぞれの CLI の実行に確認が要る。
- settle の周の余りが無い止まり（手 1 の 2 つ目の項）は、playbook の run でも利用者の判断を待つ（周の上限を自律判断で上げない）。
- draft の `no_progress`・`undeclared` は create の経路では働かない（[draft の手順 5](../../draft/SKILL.md#手順)）。
