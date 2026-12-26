# goal の詳細設計（S2）

loom の S2（Issue #277）の詳細設計。上位の判断は `docs/design/loom.md`（以下 loom.md）の「スキル goal」「台帳の置き場と契約ファイル」「Workflow source の写し」が正本で、この文書はそれを覆さない。ledger の API・契約ファイルの照合器・不変条件の検査は ledger の `references/api.md`（以下 api.md）が正本。受け入れ基準の種類（Issue #325）は「[受け入れ基準の種類](#受け入れ基準の種類)」で決め、他の節はその節が足す行だけを持つ。

## 目次

- [ファイル構成](#ファイル構成)
- [台帳](#台帳)
- [CLI](#cli)
- [次の 1 手](#次の-1-手)
- [役と波](#役と波)
- [回答](#回答)
- [契約ファイル](#契約ファイル)
- [受け入れ基準の種類](#受け入れ基準の種類)
- [依頼原文の分類](#依頼原文の分類)
- [照合の正本と写し](#照合の正本と写し)
- [目標に書くことの規則の置き場](#目標に書くことの規則の置き場)
- [移設元の写し先](#移設元の写し先)
- [ledger の変更](#ledger-の変更)
- [テストの置き場](#テストの置き場)
- [同じ入力で同じ結果になることの照らし方](#同じ入力で同じ結果になることの照らし方)
- [完了の条件](#完了の条件)
- [規模の見積もりと分割](#規模の見積もりと分割)

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。入力の作り方（目標に書くことの規則の唯一の置き場）・手順・停止と回答 |
| Workflow source `goal-run.js`（未公開の間は `scripts/` の下、公開後は plugin の `workflows/`） | Workflow source。`meta`（`name: 'goal-run'`）、`// <checks>` 区間（`<ledger-checks>` の写し・`<goalmap>` の正本・`OUTCOMES_SCHEMA` と結果の形の照合 `shapeProblems`）、役の手引き、`promptFor`、`rowsOk`、`<wave-loop>` の写し |
| `scripts/goal-core.mjs` | 台帳を読み書きしない処理: `<checks>` 区間の読み込み（`C`）、`framePathProblems`、`decisionItems`、版の指紋、契約と status の組み立て、台帳の固有の欄の形の照合、基準の欄と種類の照合（「受け入れ基準の種類」）、分類の照合（「依頼原文の分類」）。export は `C`（`parseCited`・`citeSources`・`CITE_MIN`・`CITE_RULE`・`citeProblem`・`checkCited`・`checkGoalMap`・`goalGaps`・`readGoalFiles`・`OUTCOMES_SCHEMA`・`shapeProblems`）と `framePathProblems` ほか CLI が使う関数 |
| `scripts/goal-cli.mjs` | CLI。export は `main`（テストと同じ process から呼ぶ）と `runMain`（stateDir の入口が呼ぶ）。引数の解析、`openLedger(import.meta.url, stateDir)` の手がかりでの台帳の読み書き、入力ファイルの読み込み、ledger の呼び出しの枠への hook |
| `scripts/roles.json` | 役 `goal_checker` のモデル・effort・理由（今の coverage-build の値: sonnet・medium） |
| `scripts/test-harness.mjs` | goal のテストの道具（下の「テストの置き場」） |
| `scripts/*.test.mjs` | goal 単体のテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` だけを名前つきの静的な import で読む（INV-1）。`isStr`・`arr` は api.mjs が export しないので、`<goalmap>` が使う `norm`・`isStr`・`arr` は CLI も Workflow も `<checks>` 区間の `<ledger-checks>` の写しから取る。
- `goal-cli.mjs`・`goal-core.mjs` は Workflow source を相対 path で読まず、api.mjs の `workflowSource('goal-run.js', import.meta.url)` で探す（公開で `workflows/` へ移っても解ける。repository-operations「plugin 間でスキルは共有できない」の 3 つ目の条件）。
- `meta.name` は `goal-run`。スキル名 `goal` と重ねない（best-practices §13「script の置き場」）。

## 台帳

`openLedger(import.meta.url, stateDir)` の手がかりで `<stateDir>/goal/ledger.json` を読み書きする。共通の枠（api.md「台帳の共通の枠」）に次の欄を足し、`load(validate)` の `validate` が形を照らす。

| 欄 | 形と意味 |
|---|---|
| `repo` | 絶対 path。path の照合の基準 |
| `targets`・`contexts` | 絶対 path の配列 |
| `texts` | `{ goal, request, decisions, spec, criteria, constraints }`。今効いている本文（`goal`・`request`・`decisions`・`spec` は前後の空白を除く。`decisions`・`spec` は無ければ null。`criteria`・`constraints` は項目から作った本文）。`--parts` があるときだけ、`original`（依頼文のファイルの文字列そのまま）と `parts`（parts.json の文字列）を足す |
| `parts` | `--parts` があるときだけ。位置を付けたまとまり `[{ id, role, start, end, quote }]` |
| `items` | `{ goal, criteria, constraints }`。`readGoalFiles` が返した項目 `{ id, text, cites }`。基準の項目は、書かれた欄 `fields: [{ name, text, cites }]` も持つ（「受け入れ基準の種類」） |
| `inputs` | `{ goal, request, decisions, spec, criteria, constraints }` の各値が `{ path, sha } \| null`。受け付けた時のファイルの path と生のバイトの sha256。`next` が変化を照らすのはこれだけ。`--parts` があるときだけ `parts` を足す |
| `match` | `{ done: bool, unmet: [{ id, outcome, quotes }], answered: ['O<n>'], kinds: [{ id, kind }] }`。照合役の提出を受理したら `done` が真。`answered` は答えた `O<n>` の id（下の「回答」）。`kinds` は照合役が基準ごとに付けた種類で、`match` を戻すと空になる。`--judgment` で答えたら `judged`（「依頼原文の分類」）を足す |
| `task` | `{ claimed: bool, done: bool }`。今の呼び出しの照合の担当 |
| `attempts` | 照合役の提出が照合に落ちた回数（整数） |
| `answers` | `[{ id: 'N<n>', target, path \| null }]`。受け付けた回答（判断ログの `id:` のポインタが解ける先） |
| `roles` | `roles.json` と `--roles` を合わせた値 |
| `questions` | `next` が止まったときの問い（`O<n>`・`attempts:goal`・`criteria`）。各項は `{ id, text }` に ledger の推奨の 4 欄を足した形（#379。`O<n>`・`criteria` は `noAdvice`: 受け止める項目の中身・基準の値の出どころは利用者の言葉でしか決まらない。`attempts:goal` は `advice`）。status の `questions` に写し、呼び出しを開くときと回答を受け付けたときに空にする |

`texts` と `inputs` を分けるのは、回答で台帳の本文だけが変わったとき（`O<n>` への回答が決定の記録に行を足すなど）、ファイルの hash と本文を比べると毎回変化に見えるため。本文が台帳だけのものになったら、その `inputs` の値を null にし、以後の変化は回答で受ける。

## CLI

`node goal-cli.mjs <command> --state <stateDir> ...`。出力は標準出力の 1 つの JSON。コマンドの振り分けは名前から関数への表で引き、コマンド名や回答の id を兄弟のスキル名と比べない（INV-3(c)）。

| コマンド | 引数 | 成功の出力 |
|---|---|---|
| `init` | `--goal --request`（必須）、`--parts --decisions --spec --criteria --constraints`、`--target`・`--context`（複数可）、`--repo`（無ければ cwd）、`--roles` | `{ ok, state }`。台帳と `status.json` を作る |
| `next` | — | 止まるなら `{ stop, reasons, questions, cause?, problems?, missing?, version?, judged? }`、照合の呼び出しを開くなら `{ step: 'goal', call_id, args, estimate_agents: 1 }` |
| `ingest` | `--call --result` | `{ ok, rejected }`（`rejected` はこの呼び出しで照合に落ちた提出の理由） |
| `claim` | `--call --worker --wave --model --effort --stage` | 担当 `{ ok, task: { id: 'goal', query_cmd, result_path, submit_cmd } }` か `{ ok, done: true }` |
| `query` | `--call --worker`（`--task` は受けて使わない） | `{ ok, task: 'goal', inputs }`（`inputs` は照合役の入力。下の「役と波」） |
| `submit` | `--call --worker --task` | `{ ok, problems, dropped }` |
| `answer` | `--id`、`--file` か `--text` か `--judgment` | `{ ok, next: 'next を流す' }` |
| `status` | — | `status.json` と同じ中身（書かない） |

**init。** 次のどれかに当たれば、台帳を作らずに拒む。
- `stateDir` が無い・既に台帳がある。
- 入力・対象・参照のファイルが読めない（`stop: 'blocked'`・`cause: 'input'`・`missing`）。
- 入力ファイル（goal・request・parts・decisions・spec・criteria・constraints）の `path.resolve` か `realpathSync` が `path.resolve(stateDir)` の中にある（`stateDir` を `node:fs` に渡さずに照らす。INV-2 の静的な検査が `stateDir` の値を `node:fs` の引数に取ることを違反にするため。`stateDir` を symlink で渡したときに見逃す形は限界として残る）。
- `readGoalFiles`・`framePathProblems`・`fieldProblems`（欄の照合。「受け入れ基準の種類」）・分類の照合（「依頼原文の分類」）の問題（`problems`）。`next` と `answer` の照らし直しも同じ照合を使う。

**終了状態。** 成功 0。拒否（`LedgerError` と CLI の拒否）は 2 で `{ ok: false, error, ...extra }`（`problems`・`missing`・`stop`・`cause` は extra）。lock の待ち切れ（`busy`）は 3。それ以外の例外は 1。今の coverage-* の CLI と同じ写し方で、今のテストの `{ code: 2, problems }` の照らし方をそのまま使える。

**呼び方。** `main(argv)` は同期で `{ code, output }` を返し、標準出力に書かない（テストは同じ process で呼ぶ）。直接起動されたときと stateDir の入口（`writeLauncher` が書く `runMain` の呼び出し）からは、`runMain` が `output` を 1 行の JSON で書き、`code` を終了状態にする。`next` が止まったときの終了状態は 0（止まるのは正しい結果で、拒否でない）。`init` の読めない入力は台帳を作らない拒否なので 2。受けない引数と値の無い旗は 2 で拒む。

**`--roles`。** `roles.json` の役ごとの値に、`--roles` のファイルの同じ役の値を浅く重ねる（`{ ...既定[役], ...上書き[役] }`）。`roles.json` に無い役の名前と、重ねた後の `model`・`effort` が空の役は 2 で拒む。ファイルが JSON として読めないとき、ファイル全体が object でない（null・配列・文字列など）とき、役の値が object でない（文字列・null など。既定の値を残したまま黙って受けない）ときも 2 で拒む。

**判断ログ。** 受け付けた `answer` だけを `log({ kind: 'answer', decision: 'answer <id>', pointers: ['id:N<n>'] })` で 1 行書く（台帳を保存した後。ポインタが解けるため）。照合役の提出は台帳にあるので写さない。

## 次の 1 手

`next` は lock の中で、上から最初に当たる行で決める。止まるときは `L.stopped` に入れて保存し、`status.json` を書く。

| 順 | 条件 | 結果 |
|---|---|---|
| 1 | 開いた呼び出しがある | 同じ `call_id` の `args` を返す（Workflow が落ちたら `next` からやり直せば続きになる） |
| 2 | `inputs` の path のどれかが読めない | 契約を取り下げて `blocked`・`cause: 'input'` |
| 3 | 現行入力の指紋が一致する一方で、台帳の本文と入力本文が一致しない | 契約を取り下げて `blocked`・`cause: 'input'`。新しい stateDir で `init` する |
| 3' | `inputs` のどれかの sha が今のファイルと違う | 変わったファイルを読み直し（台帳の本文を出発点に、sha が違う受け付けた入力だけを読み直した本文で上書きする。この読み直しは `answer` も使う）、`readGoalFiles`・`framePathProblems`・`fieldProblems` で照らす。通らなければ台帳の本文を変えず、`goal.json` を消して `blocked`・`cause: 'input'`（理由は `problems`）。通れば本文・項目・`inputs` を差し替え、`match`・`task`・`attempts` を戻し、`goal.json` を消し、出来事 `sources_changed` を足して 4 へ |
| 4 | `fail_streak` が 2 以上 | `blocked`・`cause: 'failure'`。止めるときに `fail_streak` を 0 に戻す（原因を直した次の `next` が呼び出しを開き直す） |
| 4' | `match.done` で `answered` がある | `match`・`task`・`attempts` を戻して 7・8 へ（答えた全ての回答を 1 回の照合で受ける） |
| 4'' | `match.done` で、`kinds` の種類と書かれた欄が合わない基準（種類に要る欄が無い・種類に無い欄がある）がある | 契約を取り下げて書かずに `needs_input`。`questions` は `{ id: 'criteria', text: 合わない基準ごとの種類・足りない欄・余る欄と答え方 }`（推奨の 4 欄は `noAdvice`）の 1 件だけ（`unmet` は直した後の照合で出し直される）。`attempts` は増やさない（「受け入れ基準の種類」） |
| 5 | `match.done` | 契約を取り下げ、Goal CLI が入力本文の指紋を算出し、引用と本文は既存の引用規則で正規化して、`formal-method-core check-evidence` を通して Lean の検証器のコンテナに渡す。Lean は正規化した本文に引用が含まれ、渡された指紋と契約の参照版が一致することを確かめる。Goal CLI は入力ファイルを再読込して手順 2・3・3' の確認を行う。入力が変われば照合を開き直す。Lean が引用を拒否したら `blocked`・`cause: 'input'`、実行体か検証器を使えない、期限までに終わらない、または応答が不正なら `blocked`・`cause: 'failure'`。成功したら 6 へ |
| 6 | 5 の照合に成功 | `goal.json`（分類があれば、その直前に `request.json`）を書き、照合済み版を status に記録する。`unmet` が 0 件なら `complete`、残るなら `needs_input`。`questions` は `unmet` の各件 `{ id: 'O<n>', text: 成果と引用 }` に推奨の 4 欄（`noAdvice`）を足した形 |
| 7 | `attempts` が `MAX_ATTEMPTS`（ledger の 2）以上 | `needs_input`。`questions` は `{ id: 'attempts:goal', text }` に推奨の 4 欄（`advice`）を足した形 |
| 8 | それ以外 | 照合の呼び出しを開く（下の「役と波」） |

引用元の変化を照らすのは goal の `next` だけで、audit と design は引用元を開かない（loom.md「スキル goal」）。読み直しと sha の比べは ledger の `readInputs` で、確定した goal の引用元の変化を報告で開示する loom も、status の `verified_inputs` を ledger の `goalSourceChanges` で同じ比べにかける（loom は照らし直さない）。audit と design が古い目標で進まないことは、契約を取り下げるときに照合済み版の記録も消すことと、下流が Goal の完了と照合済み版を確認することで保つ。

## 役と波

1 回の呼び出しは役 `goal_checker` の 1 行の 1 つの波だけを流す。

- **開く。** `pending` を `{ call_id: 'C<n>', step: 'goal', wave_id: 1, workers: [行], launched: [{ id: 1, step: 'goal', workers: [行] }], next: null, claims: 0, submits: 0, accepted: 0, hints: [], args, events_at }` にする（`args` は下の args で、`next` の 1 が同じ値を返す。`events_at` は開いた時の出来事の数で、`ingest` がこの呼び出しの `rejected_output` を `rejected` に返す）。行は `{ id: 'W1', role: 'goal_checker', model, effort, stage: 'goal' }`（model と effort は台帳の `roles` から写す）。`writeLauncher(goal-cli.mjs の絶対 path, 'goal-cli.mjs')` で役の入口を書き直す。`args` は `{ state, callId, wave: { id: 1, rows: [行] }, cli: 入口の path }`（`<wave-loop>` が照らすのは `state`・`callId`・`wave` だけで、`cli` は `promptFor` が claim の命令に使う）。
- **claim**（`Ledger.claim` の `take`）: `task.done` か `match.done` なら `{ done: true }`。それ以外は `task.claimed` を真にし、`P.claims` を 1 増やし、担当（`result_path` は `Ledger.resultPath(call, 'W1', 'goal')`、`submit_cmd` は `submitCmd(state, call, 行, 入口の path)`、`query_cmd` は `submit_cmd` と同じ形で `submit` を `query` に替えたもの、つまり `[process.execPath, 入口の path, 'query', '--state', state, '--call', call, '--worker', 'W1']` の各要素を `sq` で囲んで空白でつないだ文）を返す。次の波は作らない。`submit_cmd` は ledger の `submitCmd` のままで `--task` を持たず、役が末尾に `--task <task の id>` を足して流す（手順の文に書く）。役の prompt の claim の命令は 1 行の `node <sq(cli)> claim --state <sq(state)> --call <sq(callId)> --worker <sq(行の id)> --wave <sq(波の id)> --model <sq> --effort <sq> --stage <sq>` で、値は args と行から埋める。
- **query**（`inputs`）: `{ goal: texts.goal, items, criteria, constraints, request, decisions, spec?, item_ids, kind_meanings, parts?, role_meanings? }`。`items`・`criteria`・`constraints` は `{ id, text }`（`criteria` は書かれた欄 `fields: [{ name, text, cites }]` も載せる。欄が利用者の言葉に忠実かを照合役が判断するため）、`kind_meanings` は `[{ kind, means }]`（種類は ledger の `CRITERION_KINDS` の鍵、意味の文は goal-core.mjs の `KIND_MEANINGS`。提出の `kinds` と名前を分ける）、`item_ids` は目標・基準・制約の全ての id、`spec` は在るときだけ。今の build の照合役の入力（`build-cli.mjs` の `inputsOf` の `goal`）から、照合に使わない `mode`・`repo`・`writing`・`hints` を除いたもの。
- **submit**（`accept`）: 最初に、取っていない（`task.claimed` が偽）か出し終えた（`task.done` が真）担当の提出を終了状態 2 で拒む。拒んだ提出は `P.submits` に数えず、台帳を変えない。それ以外は `P.submits` を 1 増やしてから照らす（結果が無い・照合に落ちる提出も提出に数える）。結果の形を `OUTCOMES_SCHEMA` で、中身を `checkGoalMap(result, item_ids, citeSources(texts))` と種類の照合（「受け入れ基準の種類」の提出の照合）で照らす。問題があれば `attempts` を 1 増やし、出来事 `rejected_output` を足し、`attempts` が上限に達したら `task.done` を真にして `{ ok: false, problems, dropped: true }`、達しなければ `{ ok: false, problems, dropped: false }`（同じ体が直して出し直す）。通れば `match = { done: true, unmet: goalGaps(result) に O1 から id を振ったもの, answered: [], kinds: result.kinds }`（台帳の `match` の形に揃え、`answered` を空で持つ）、`task.done` を真にし、`P.accepted` を 1 増やして `{ ok: true }`。結果が無いか JSON でなければ `['結果のファイルが無いか JSON でない']` を問題として同じ扱い。
- **ingest** の hook: `progressOf` は `'submits'`。ledger は `P.claims`・`P.submits`・`P.accepted` を自分では増やさず（`noProgress`・`recordCall` は読むだけ）、上の `take` と `accept` が増やすので、受け付けた提出（照合に落ちたものを含み、冒頭で拒んだものを除く）が 1 つでもある呼び出しは環境の失敗に数えず `fail_streak` を 0 に戻し、提出が無い呼び出しだけが `fail_streak` を増やす。照合に落ちて呼び出しを開き直す流れは、`fail_streak` でなく `attempts` で止まる（`attempts:goal` の needs_input）。`promote` は何もしない（次の波を記録しないので呼ばれない。必須の hook なので関数は渡す）。`closeWave` は `task.claimed` を偽に戻す（担当を次の呼び出しに残す）。`derive` は渡さない。

**役の手引き。** `goal-run.js` の `GUIDES.goal_checker` に今の build の `BUILD_GUIDES.goal_checker` の文（照合しないことの範囲を含む）と `CITE_RULE` を置き、claim → query → 結果を書く → submit → claim の手順の文を足す。今の文の「項目が依頼に無いものを足したか・範囲を狭めたか・手順かは判定しない」は項目の本文についての文に限り、基準の欄は例外として成果の引用と照らす、と #325 で書き足す（「受け入れ基準の種類」の「欄が利用者の言葉に忠実か」）。手引きにも args にも依頼文・項目の本文を載せず、役が query で引く。

**上限。** 起動は 1 呼び出し 1 体で、照合に落ちた提出の上限（`attempts`）と環境の失敗の上限（`fail_streak`）で止まるので、起動数の上限の欄を持たない。各呼び出しの起動の記録は ledger の `recordCall` が `agents`・`calls` に残し、status の `agents_total` で loom が合計する。

## 回答

`answer` は lock の中で照らし、通らなければ台帳を変えずに拒む。受け付けたら `answers` に足し、`goal.json` を消して保存し、判断ログに 1 行書く。

照らす本文は、台帳の本文を出発点に、sha が違う受け付けた入力だけを読み直した本文（`next` の 3 と同じ読み直し）に回答を当てたもの。引用元の変化で `blocked` になった後も、新しい引用元の文言を引く直しを受けられる。通ったら、読み直した入力の sha も台帳に入れ、出来事 `sources_changed` を足す（回答が `inputs` を決める欄は除く）。

`O<n>` への回答は照合の結果（`unmet`）を捨てず、答えた id を `answered` に足す。並んだ問いに続けて答えられ、同じ id への二度目の回答だけを拒む。照合のやり直しは次の `next` が呼び出しを開くときに 1 回だけ行う（成果 1 件ごとに照合役を起動し直さない）。`O<n>` への回答は残りの問いを `questions` に残し、問いが無くなったら `stopped` を null にする。ほかの回答は `questions` を空にし `stopped` を null にする。

| id | 受け付けの照合 | 当てる中身 |
|---|---|---|
| `goal`・`criteria`・`constraints`・`decisions`・`spec` | `--file` か `--text`（どちらか 1 つ）。差し替えた本文で `readGoalFiles`・`framePathProblems`・`fieldProblems` を照らす | 本文と項目を差し替え、`--file` なら `inputs[id] = { path, sha }`、`--text` なら null。`match`・`task`・`attempts` を戻す |
| `O<n>`（今の `unmet` にあり、まだ答えていない id だけ） | `--text` が要る | 決定の記録に `- O<n> への利用者の回答: <text>`（改行は空白に）を足し、その行の全体を引く制約（本文も引用も `O<n> への利用者の回答: <text>`）を、目標・基準・制約の id に無い最小の `A<n>` で足す（今の build の `freeAnswerId`）。足した本文を `readGoalFiles` で照らし、通らなければ（回答の文が `〔`・`〕` を含んで引用の形を崩すなど）台帳を変えずに拒む。`inputs.decisions`・`inputs.constraints` を null。`answered` に id を足す（`match` は戻さない） |
| 除外からの成果の `O<n>` | `--judgment` が要る（「依頼原文の分類」） | その 1 件を `match.unmet` から `match.judged` へ移す。照合はやり直さない |
| `attempts:goal` | `--text` が要る | `attempts` を 0、`task` を戻す |

`request` は回答で変えない（依頼文は利用者の言葉で、変わったら `next` の変化の照合が受ける）。

`next` の 4'' の問い（id `criteria`）は、上の表の `criteria` の行でそのまま受ける。直し方は 2 つで、問いの文に両方と次の順と結果を書く。
- 欄を足す：値が依頼文・決定の記録・仕様に無ければ、1 段目で利用者の言葉を決定の記録に足して `answer --id decisions --file` で流し、2 段目でその行を引く欄を足した基準を `answer --id criteria --file` で流す。1 段目を受け付けた時点で `match` が戻って問いは消える。2 段目が拒まれた（引用が逐語でないなど）まま `next` を流すと、照合役を 1 体起動し直し、同じ基準でまた 4'' の問いになる。
- 欄を外すか基準の本文を直す：直した基準を `answer --id criteria --file` で流す。
利用者の言葉をそのまま `answer --id criteria --text` で渡すと基準の全文の差し替えになる。どの回答も `match` を戻すので、種類は次の照合で付け直す。

他のスキルが利用者に返した目標・方針の層の問い（audit の上の層の指摘）への回答は、goal がその問いの id を知らないので id では受けない。loom（S9）が利用者の言葉の行を足した決定の記録を作り、`answer --id decisions --file` で流す。足した行を引く項目が無ければ照合役が受け止められていない成果として返し、`O<n>` の回答か項目の直しで受ける。dismiss は持たない（goal の問いはどれも直すか答えるもので、直さずに進める先が無い）。

## 契約ファイル

**`out/goal/goal.json`**（`KIND.GOAL`）。`next` の 5 が成功した後、6 で `writeContract('goal.json', …)` が書く。

| 欄 | 中身 |
|---|---|
| `schema` | 1 |
| `text` | `texts.goal` |
| `goal`・`constraints` | `items` の各項目 `{ id, text, cites }` |
| `criteria` | `contractOf` が、`items.criteria` の各項目に `match.kinds` の種類を合わせ、台帳の `fields` を名前つきの欄に写した `{ id, text, cites, kind, ...種類の欄 }`（`fail` は値を `{ op, value, unit }` に解く。「受け入れ基準の種類」の契約の形）。種類と欄は `version` の対象に入る（後段の確かめ方を変えるため） |
| `decisions` | `decisionItems(texts.decisions)`: 決定の記録の `- ` の各行を `{ id, text, cites: [] }` にする。`id` は行頭の id（`parseCited` と同じ形）か `K<n>`、`text` は id を除いた行の本文をそのまま（引用の末尾を引用として切り出さない。利用者の言葉の末尾の `〔…〕` を引用元の閉集合に入らない引用として読み、スキーマで落とさないため）。本文が空の行（`- ` だけの行と、`- K1:` のように行頭の id だけで本文が空の行）は引用元の 1 件にもならず、載せると契約のスキーマが空の本文を拒むので、契約に載せずに飛ばす（init と answer は拒まない）。飛ばした行の id は利用者の id に数えず、飛ばした行は `K<n>` を消費しない。自動の id は、利用者が書いた行頭の id と重ならない最小の `K<n>` を、行の順に振る（`freeAnswerId` と同じ形）。決定の記録が無ければ `[]` |
| `sources` | `{ request, decisions, spec }`: `texts` の各本文の sha256（無ければ null） |
| `version` | `sha256(canon({ text, goal, criteria, constraints, decisions, sources }))`（`canon` は api.mjs）。設計と検査が拠った目標を照らす指紋 |
| `unmet` | `match.unmet`（`{ id: 'O<n>', outcome, quotes }`。この形は下の「ledger の変更」）。`quotes` は `goalGaps` の成果の引用を `{ source, quote }` に絞ったもの。`checkGoalMap` が引用 0 件の成果を拒むので、受理した提出から作る `quotes` は空にならない（契約のスキーマは `[]` を拒まず、空でないことは照合の側が守る） |

受け止められていない成果が 0 件であることは audit の init が照らし（api.md）、goal は形だけを守る。0 件でない契約も書くのは、読む側の 0 件の照合を、契約が無いことでなく中身で照らすため。

**`out/goal/status.json`**（`KIND.GOAL_STATUS`）。`init`・`next`・`ingest`・`submit`・`answer` が台帳を保存するたびに書く（`ingest` と `submit` は ledger の枠が台帳を保存した後に書く）。`claim` は status に写る欄を変えないので書かない。共通の欄は `stopped`（`next` の停止）、`questions`（`O<n>`・`attempts:goal`・`criteria`）、`pending`（`{ call_id, step, wave: wave_id }`）、`events`、`calls`（`{ call_id, agents, failed, tokens }`）、`agents_total`（`agents` の数）、`unseen`（`[]`。入力は全文を読む）、`cycle`（1。goal は周を持たない）。契約の公開後は `verified_goal_version` に照合済みの契約版を、`verified_inputs` にその時点の `inputs`（入力ごとの `{ path, sha }` か null）を記録する。契約を取り下げるときはこの 2 つの欄を先に消す。

## 受け入れ基準の種類

loom.md「スキル goal」の、受け入れ基準に種類（再現・振る舞い不変・数値・種類なし）を持たせる判断の細部（Issue #325）。静的に決まるもの（閉集合・種類ごとの欄・1 つの種類で成り立たない欄の組・欄の行と `fail` の文法・引用の有無）はスキーマとコードが照らす。判断（どの種類か、欄が利用者の言葉に忠実か）は照合役が行う。各種類を確かめる処理は L4〜L6（#327・#328・#329）が決め、この節は後段が読む欄の名前と意味までを決める。

### 閉集合と欄

| 種類 | 意味（照合役が選ぶ手がかり。goal-core.mjs の `KIND_MEANINGS`） | 欄（全て必須で、他の欄は持たない） |
|---|---|---|
| `repro` | 今起きている不具合が、変更の後に起きなくなることを求める | `symptom` |
| `invariant` | 変更の前と後で、今の振る舞いが変わらないことを求める | なし |
| `numeric` | 測った数値が、決めた値を越えないことを求める | `fail` |
| `none` | 上のどれでもない | なし |

| 欄 | 意味 | 契約での形 |
|---|---|---|
| `symptom` | 今起きている誤った振る舞い。正しい振る舞いは基準の本文が言う | `{ text, cites }` |
| `fail` | 失敗とする値（合否の閾値）。測った値 v が `v op value` なら失敗 | `{ op: '<' \| '<=' \| '>' \| '>=', value: 数, unit: 書いたままの文字列, cites }` |

- 欄（`fields`）を持つのは基準の項目だけ。目標・制約・決定の記録の項目は今の閉じた `CITED` の形のままで、欄の行があれば拒む。
- 欄には引用（`cites`）を 1 つ以上付ける。引用は項目と同じく、引用元に逐語であることを `checkCited` と #335 の Lean の検査が照らす。欄の値（`symptom` の文・`fail` の数と単位）がその引用に忠実かは静的に照らさず、照合役が判断する（下の「欄が利用者の言葉に忠実か」）。
- 「目標には利用者の達成したいことだけを書く」とは両立させる。欄は形の上では確かめ方に近いが、利用者が言った症状と失敗とする値を引用つきで写すもので、利用者が言っていない値は needs_input で利用者に問う。
- 指標（何を測るか）は基準の本文が言い、欄にしない。`invariant` に範囲の欄を置かないのと同じく、本文と同じことを 2 度書くことになり、測定の argv との対応は基準の id で取る（下の 3 点の答えの 1）。#325 の「数値の指標」はこの本文が担う。
- 1 つの基準に種類は 1 つ。不具合の解消と数値の両方を求める依頼は、基準を 2 つに分けて書く。
- 種類は基準（criteria）にだけ付け、目標と制約には付けない（loom.md の判断の範囲）。確かめたい振る舞い不変は、制約でなく基準に書く。
- `invariant` に欄を置かない。変えない範囲は基準の本文が言い、どう固定するかは test の役が決める（#327）。

### 書き方と照合の置き場

criteria.md では、基準の行の直後に欄の行を足す。欄の行は、行頭の半角空白 2 字以上（タブは使わない）、`- `、英小文字だけの欄の名前、半角の `:` か全角の `：`、空でない値、行末の引用 `〔<引用元>: <引用>〕` の順に書く。欄の行は基準の行か別の欄の行の直後に置き、間に空行や見出しを挟めば、その欄の行は付けずに拒む。`fail` の値は全体が `^(<op>)\s*(-?\d+(?:\.\d+)?)\s*([^\s\d.,\-]\S*)$` に合うこと（`<op>` は `CRITERION_KINDS` の op の集合を長い順に `|` でつないで組み立てる。今は `<=|>=|<|>`。半角の数、数字と `.`・`,`・`-` で始まらない空白の無い単位）。

```text
- AC3: 一覧の表示にかかる時間を 200 ms 以内にする 〔request: 一覧の表示を 200 ms 以内にしてほしい〕
  - fail: > 200 ms 〔request: 一覧の表示を 200 ms 以内にしてほしい〕
```

| 何を | どこで | 落ちたとき |
|---|---|---|
| 閉集合・種類ごとの欄・`fail` の op の閉集合 | 正本は ledger の `CRITERION_KINDS`（意味の文は持たない）。`GOAL_SCHEMA.criteria` もここから作る（「ledger の変更」） | — |
| 欄の行を直前の項目の `fields` に付ける。欄の引用の照合（`checkCited` の規則を欄にも当て、値が空の欄・引用の無い欄・逐語でない引用を拒む）、目標・制約・決定の記録と項目より前の欄と、空行・見出しを挟んだ欄の拒否 | `<goalmap>` の `parseCited`・`readGoalFiles`（欄の名前は知らない） | init・answer・next の読み直しが `problems` で拒む |
| 欄の名前が閉集合にあるか、同じ欄の重なり、1 つの種類で成り立たない欄の組（どの種類の欄の集合にも含まれない組。今の閉集合では `symptom` と `fail` の同居）、`fail` の文法 | goal-core.mjs（`CRITERION_KINDS` を読む） | 同上 |
| 欄の本文の path | `framePathProblems`（欄の本文も照らす） | 同上 |
| どの種類か | 照合役。結果の `kinds: [{ id, kind }]` | — |
| 欄が利用者の言葉に忠実か | 照合役。結果の `outcomes`（今の形のまま） | 6 の `needs_input`（`unmet` の `O<n>`） |
| 提出の形：`kinds` が無い、閉集合の外の種類、基準の id の抜けと重なり、基準でない id（目標・制約・実在しない id） | submit（goal-core.mjs） | `attempts` を増やす |
| 照合役の種類と書かれた欄が合うか（種類に要る欄が無い・種類に無い欄がある） | next の 4''（goal-core.mjs） | `needs_input`（問い `criteria` の 1 件だけ）。契約を書かず、`attempts` を増やさない |
| 欄の引用が引用元に逐語であるか | `checkCited` と、#335 の `checkEvidence`（Lean に渡す項目に `{ id: '<基準の id>.<欄>', cites }` を足す） | 既存の経路 |
| 台帳の `fields` を契約の名前つきの欄に写す（`fail` の値を `{ op, value, unit }` に解く） | `contractOf`（goal-core.mjs） | — |

**欄が利用者の言葉に忠実か。** 照合役は今も、利用者が求める成果ごとにそれを受け止める項目を挙げている（`outcomes` の `items`）。この判断に欄を含め、基準の欄が成果の引用と食い違う（例：依頼は 200 ms、`fail` は `> 20 ms`）なら、その基準はその成果を受け止めていないとし、他の項目が受け止めていても `items` を空にし、`outcome` の文に食い違う基準の id と欄の名前を書く（手引き `GUIDES.goal_checker` の文）。手引きの「範囲を狭めたかは判定しない」は項目の本文についての文で、基準の欄はその例外として成果の引用と照らす、と手引きに書く。結果は今の `unmet` の経路で、`O<n>` の問いになり、成果の引用は契約の `unmet` に載って Lean の検査を通る。
- `unmet` に載せられることは現物で確かめた。`goalGaps` は `items` が空の成果を返し（`goal-run.js` の `<goalmap>`）、`goal-cli.mjs` の submit（`accept`）がそれを `unmet` の `O<n>` にし、`goal-cli.mjs` の `checkEvidence` は `contract.unmet` の引用を Lean に渡す項目に含める。新しい状態・欄・問いの種類が要らないので、4'' でなくこの経路を使う。
- 「他の項目が受け止めていても `items` を空にする」のは、`O<n>` への回答が足す制約 `A<n>` で成果が受け止められ、食い違う基準が直らないまま `complete` になるのを防ぐため。この場合は基準を直す（`answer --id criteria`）まで同じ成果が `unmet` に戻る。抜け道を利用者に示すため、問いの文（`unmetQuestions`）はそのままで、`outcome` の文が食い違う基準と欄を名指し、SKILL.md の「止まったとき」の `O<n>` の行に次の文を足す：「成果の文が基準の欄の食い違いを名指すときは、`O<n>` に答えず、その基準の欄を直して `answer --id criteria --file` で流す」。契約のスキーマに欄は足さない。

**照合役に渡すもの。** `query` の基準には書かれた欄を `fields: [{ name, text, cites }]` で載せる（忠実かを判断するため）。種類の意味は `kind_meanings: [{ kind, means }]` で渡し、提出の `kinds` と名前を分ける。手引きは、種類を基準の本文と依頼文・決定の記録・仕様から選び、書かれた欄に合わせないことを言う。種類と欄の食い違いは照合役の誤りに数えず（4''）、合わせる圧力を作らないので、loom.md の「種類を付けるのは照合役」が、項目を書いた司令塔の欄で決まる名目にならない。

- 種類と欄の食い違いを照合役の誤り（`attempts`）にしないのは、どちらが誤りかを CLI が決められず、引用元に無い値は照合役のやり直しでも埋まらないため。利用者が欄を足すか、欄を外すか基準の本文を直すかを選ぶ（「回答」）。
- 4'' の問いは `criteria` の 1 件だけにする。`unmet` は、直した後の照合で出し直される。4'' のまま `next` を流しても `match.done` は真のままなので、照合役を起動せずに同じ問いを返す。
- 食い違いがある間は契約を書かない。種類ごとの欄をスキーマで縛るので食い違う基準は契約の形にならず、読む側は契約が無いこと（`goalVerified` が偽）で止まる。`unmet` のような中身の件数の照合を読む側に足さない。
- 閉集合を `goal-run.js` に写さない（`OUTCOMES_SCHEMA` は `kinds` を必須の配列にするだけで種類の値を持たず、`parseCited` は欄の名前を知らない）。照合役には `query` で渡し、照合は CLI が ledger の定数で行う。同じ値を 2 か所に書かないため（agent-work「役割と正本を構造で守る」）。`KIND_MEANINGS` の鍵の集合が `CRITERION_KINDS` の鍵と同じことは goal のテストで照らす。
- `itemsText` は欄を同じ形で戻す。#335 の `sameStoredText` が、欄つきの criteria を不一致と見ないため。
- `kind` は契約の必須の欄で、`none` は付けた種類の 1 つ。欄が無いことを `none` と読まない。`kind` の無い契約はスキーマで、`match.kinds` の無い台帳は `ledgerProblems` で拒む（後方互換を書かない。agent-work）。今の stateDir は `init` からやり直す。
- 種類と欄の照合を Lean に置かない。閉じた有限のスキーマの照合で、contracts.mjs の `check`（閉じた object と `anyOf`）が既に持つ形であり、Lean に移すとスキーマが 2 か所になる。Lean は引用の健全さだけを受け持ち、欄の引用もその対象に入れる。

### 限界

この節の照合で確かめないものは次の 3 つで、ここ 1 か所で宣言する。
- **op の向き。** `fail` の op が利用者の言葉の向き（超えたら失敗か、下回ったら失敗か）と合うかは、照合役の判断に任せ、静的には照らさない。
- **相対の閾値。** 基準値に対する相対の閾値（例：今より 20% 遅くしない）は `fail` に書かない。相対の依頼は `fail` を書かずにおき、4'' の needs_input で利用者に絶対値を問う。相対の閾値は goal に書かない。verify の判定は絶対の閾値 `fail` と基準側との比較（差がばらつきより小さければ差なし）を別に持つ（#329、verify の references/design.md「数値の判定（#329）」）。
- **単位の意味。** `unit` は書いたままの文字列で契約に持ち、正規化（NFKC など）も同義語の同一視（`ms` とミリ秒）もしない。測定の出力の `unit` との突き合わせは verify が文字列の完全一致で照らし、違えば判断不能にする（#329）。

### 後段が読む欄

| 読む側 | 読む欄 | 使い方（決める Issue） |
|---|---|---|
| loom の scripts | `kind` | update で `repro` か `numeric` の基準があれば、設計の前の verify を並べる（loom.md「スキル loom」の update の並び。#328・#329） |
| design の役 | 基準の全ての欄（`kind`・`symptom`・`fail`） | 今の `design-cli.mjs` が契約の `criteria` をそのまま役の入力に渡す形を変えず、種類と欄も渡す。設計が数値の閾値や直す症状を知らずに方式を選ばないため。design の照合は種類を見ない（変えない） |
| design の scripts | `kind: 'invariant'` | 振る舞い不変の基準ごとに、固定のファイル（`pins`）を持つ単位があるかを方式設計の提出で照らす（#327。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)） |
| test の役 | `kind: 'invariant'` と本文 | 今の振る舞いを固定するテストを書く（#327） |
| loom の scripts | `kind: 'invariant'` | create・update で `--test` が無ければ goal の直後に止める（#327） |
| test の役 | `kind: 'repro'`、`symptom` と本文 | 症状で落ち、本文の振る舞いで通る再現のテストを書く（#328） |
| verify の実行役 | `symptom` | 設計の前に症状を起こして示す。試し尽くしても起きなければ needs_input（決定 5。#328） |
| verify の scripts | `kind: 'repro'` | 固定したテストの argv で、実装の前と後の結果を照らす（#328）。#327 の前後の照合の期待（実装の前も後も通る）は種類でなく設計の `pins` で決まる |
| verify の scripts と実行役 | `kind: 'invariant'` と本文 | e2e の `query` が、固定のファイルを持つ単位の covers にある振る舞い不変の基準を `inputs.tests.units[].invariants` で渡し、実行役が変異を基準の範囲で選ぶ（#327） |
| verify の scripts と実行役 | `fail` と本文 | 基準の id で対応づけた固定の測定の argv の結果を `fail` で判定し、実行役が吟味する（#329） |

### Issue のコメントの 3 点への答え

1. **必須項目の中身。** 上の表のとおり。挙がった候補のうち、次は欄にしない。
   - 数値の指標：基準の本文が言う（上の「閉集合と欄」）。
   - 再現の手順：一次は再現を自分で起こすことを求め（`skills/poteto-mode/playbooks/bug-fix.md` の 1 節）、起こす手を試し尽くすのは verify の実行役（決定 5）。利用者に手順を求めると、言っていない手順を問う needs_input が増える。利用者が言った手順は `symptom` の本文と引用に入る。
   - 再現の面（利用者が症状を見た経路）：`symptom` の引用が言う。別の欄にすると言っていない面を問う needs_input が増え、面に届くかは test の役の判断に残す（loom.md、#328）。
   - 測り方の argv：goal に書かせない。loom が run の始めに利用者から受けて固定し、verify に渡す（loom.md「スキル verify」）。基準との対応は測定の argv の側が基準の id を持つ形にし、形（`--measure` の JSON 配列 `[{criterion, argv, runs}]`）と、`numeric` の基準に argv が無いときの扱い（blocked の `numeric_without_measure`）は #329 で決めた（verify の references/design.md「数値の判定（#329）」）。理由は、(a) 合否は人間が固定した argv だけで決め、役にコマンドを組み立てさせない（skill-design-patterns）が、criteria.md を書くのは利用者でなく司令塔であること、(b) argv は確かめ方で、目標には利用者の達成したいことだけを書くこと。
2. **後段が種類を読んで確かめる内容。** 上の「後段が読む欄」。
3. **基準値は測った今の値で、合否の閾値ではない。** 一次の `skills/poteto-mode/playbooks/multi-phase-plan.md` の手順 4 は、指標・測り方・先に測る基準・失敗とする値を別のものとして挙げる。loom.md 決定 6 の「基準値」はこのうち先に測る基準で、update で設計の前に verify が測って吟味し、verify の出力に置く（#329）。goal に置くのは合否の閾値 `fail` だけで、利用者の言葉から引く。
   - ノイズの床（繰り返しのばらつき）も測って決まる値なので verify に置く（`skills/principle-explain-the-number/SKILL.md`）。
   - 測る最低回数も verify（#329）に置き、goal の欄にしない。一次の `skills/benchmark-checklist/SKILL.md` は各側を 5 回以上交互に測ることを測り方の規則として挙げており、利用者の達成したいことでなく、測定の argv と同じく run の始めに固定する側の事柄だから。
   - 基準値に対する相対の閾値は扱わない（#329 の決着。`fail` は絶対値のまま、基準側との比べは verify が範囲の重なりで判定する）。create には基準値が無いため。

### 負例のテスト

テストは実装より先に、実装と別の担当が書く。種類（4）× 書かれた欄（`symptom`・`fail` の有無の 4 通り）の 16 通りは閉じた有限の対象なので、全数を列挙し、期待を値で書く（skill-design-patterns の全数列挙の規則）。

| 書かれた欄 | `repro` | `invariant` | `numeric` | `none` |
|---|---|---|---|---|
| なし | 4'' | 受理 | 4'' | 受理 |
| `symptom` | 受理 | 4'' | 4'' | 4'' |
| `fail` | 4'' | 4'' | 受理 | 4'' |
| `symptom`・`fail` | init で拒む（種類を付ける前なので、種類によらず 1 件） | | | |

受理は 4 通り、4'' の needs_input は 8 通り、init・answer・next の読み直しで拒むのは 1 件（種類によらない 4 通り）。4'' では、問い `criteria` が 1 件だけで、契約が無く、`attempts` が増えないことを、status の出来事 `rejected_output` が増えないことと問いに `attempts:goal` が無いことで照らす。

| 置き場 | ケース | 期待 |
|---|---|---|
| `scripts/goalmap.test.mjs` | 欄の行が直前の基準の `fields` に付く（半角の `:` と全角の `：`、下げが半角空白 2 字と 4 字） | 付く |
| `scripts/goalmap.test.mjs` | 項目より前の欄、目標・制約・決定の記録の欄、基準の行との間に空行か見出しを挟んだ欄、値が空の欄（`  - symptom: 〔request: …〕`）、下げが 1 字かタブ、欄の名前に英小文字でない字、引用の無い欄、逐語でない欄、`CITE_MIN` 未満の引用 | `problems` |
| `scripts/cli.test.mjs`（init・answer・next の読み直し） | 閉集合の外の欄の名前（`metric` を含む）、同じ欄の重なり、`symptom` と `fail` の同居、`fail` の文法（`200 ms`・`> ms`・`> 200`・`> ２００ ms`・`> 1,000 ms`・`> 200 .ms`・`> 200 -ms`）、欄の本文の path が対象・参照の外 | 終了状態 2 か `blocked`（`cause: 'input'`）と `problems`。台帳を作らない・本文を変えない |
| `scripts/cli.test.mjs` | `fail` の文法に合う値（`> 200 ms`・`< -5 °C`・`>= 0.5 s`・`> 200 ミリ秒`） | 受け、`unit` は書いたままの文字列で契約に出る |
| `scripts/cli.test.mjs` | 欄つきの criteria で init し、入力を変えずに `next` | `inconsistent` にならない |
| `scripts/cli.test.mjs`（submit） | `kinds` が無い、閉集合の外の種類、基準の id の抜け・重なり、目標・制約・実在しない id への種類 | `attempts` が増え、上限で `attempts:goal` |
| `scripts/cli.test.mjs`（submit と next） | 上の表の受理 4 通りと 4'' の 8 通り | 表のとおり。4'' では問い `criteria` に基準・種類・足りない欄・余る欄が載り、`unmet` があっても `O<n>` の問いは載らない |
| `scripts/cli.test.mjs` | 4'' の後に回答せずに `next` を 2 回流す | 照合の呼び出しを開かず（`step` が無く、起動の記録が増えない）、同じ問い `criteria` を返す |
| `scripts/cli.test.mjs` | 偽の照合役が、`fail` の食い違う基準を成果の `items` から外して返す | `needs_input`、問い `O<n>`、契約の `unmet` にその成果と引用が載る |
| `scripts/cli.test.mjs` | 上の `O<n>` の問いの文が、`outcome` に書かれた基準の id と欄の名前を含む。続けて、その基準の `fail` を直して `answer --id criteria --file` で流し、次の照合で偽の照合役が成果をその基準で受け止めて返す | 問いの文に基準と欄が載り、直した後は `complete` に進み、`A<n>` の制約が増えない |
| `scripts/cli.test.mjs` | 4'' の後に欄を直して `answer --id criteria --file` し、照合役が同じ種類を返す。受理の後の `answer --id O<n>`・引用元の変化の後に、照合役が別の種類を返す | 次の照合で付けた種類が契約の `criteria` に出る |
| `scripts/cli.test.mjs` | `fail` の値が `{ op, value, unit }` に解かれて契約に出る | `contractOf` の写し |
| `scripts/cli.test.mjs` | Lean の検証器の偽物（`LOOM_CONTAINER_RUNTIME` の偽の実行環境）が欄の項 `AC<n>.fail`・`AC<n>.symptom` を拒む | `blocked`・`cause: 'input'`、契約を書かない |
| `scripts/cli.test.mjs` | 種類だけが違う 2 つの照合 | 契約の `version` が違う |
| `scripts/cli.test.mjs` | `KIND_MEANINGS` の鍵と `CRITERION_KINDS` の鍵 | 同じ集合 |
| `scripts/flow.test.mjs` | 役の prompt と `query` の `inputs` | prompt に種類の値の写しが無く、`kind_meanings` が `inputs` で届き、基準に `fields` が載る。手引きに、欄の食い違いで `items` を空にして `outcome` に基準と欄を書く文、「判定しない」が項目の本文に限られ基準の欄は例外とする文、種類を欄に合わせない文がある |
| `ledger/scripts/contracts.test.mjs` | `kind` の無い基準、閉集合の外の `kind`、`repro` に `symptom` が無い、`numeric` に `fail` が無い、`fail.value` が数でない、`fail.op` が閉集合の外、`none` に `symptom` がある、目標・制約・決定の記録の項目に種類の欄がある | 読み出しが拒む |
| `ledger/scripts/contracts.test.mjs` | 種類ごとの正しい形 | 受ける |

実装の段で変えるファイルは、`goal-run.js`（`parseCited`・`readGoalFiles`・`OUTCOMES_SCHEMA`・`GUIDES.goal_checker`）、`scripts/goal-core.mjs`・`goal-cli.mjs`、`SKILL.md` の「入力を作る」（欄の書き方と例）と「止まったとき」（問い `criteria` と、上の `O<n>` の行に足す文）、上のテスト、「ledger の変更」の表のファイル。

### #325 の完了の条件

この節の変更（#325）の完了は、次の全てで判定する。下の「完了の条件」の 1・6・7 と「同じ入力で同じ結果になることの照らし方」は S2 の移行のときのもので、#325 の判定には使わない。
1. 上の負例のテスト（16 通りと置き場ごとの表）が全て通る。
2. 「ledger の変更」の表に挙げた fixture と偽の照合役の結果を `kind`・`kinds` つきに直した ledger・audit・design・goal のテストが通る。
3. goal の `scripts/*.test.mjs`、`tests/loom-inv.test.mjs`（INV-1〜INV-3）、`tests/loom-copies.test.mjs` が通る。
4. `make test` が通る。

## 依頼原文の分類

`init --parts <parts.json>`（Issue #415）で、依頼文の全体をまとまりに分けた分類を受ける。書き方と役割の見分け方は SKILL.md の「依頼文の分類」、役割の閉集合の正本は ledger の `REQUEST_ROLES`、意味の文は goal-core.mjs の `PART_ROLES` が持つ。渡さない run では、台帳・status・`query`・契約に分類の欄が無い。

### 機械の照合

位置（`start`・`end`。JS の文字列の添字で、`end` は含まない）は書かせず、`parseParts` が原文を先頭から走査して付ける。`id` は並びの順に `P1`、`P2`、…。

| 拒むもの | 判定 |
|---|---|
| 形の誤り・未分類 | 閉じた形でない、`parts` が空、`role` が閉集合に無い、`quote` が空 |
| 原文の抜け | まとまりの前か後ろに、どのまとまりにも入らない空白でない文字がある |
| 引用のずれ | `quote`（前後の空白を除く）が原文に逐語で無いか、前のまとまりの終わりより後ろに無い |
| 原文にない項目の追加 | 項目の `request` の引用に、成果か制約のまとまり 1 つの内側に収まらないものがある |
| 対応漏れ | 成果のまとまりの内側を引く目標・基準が無い。制約のまとまりの内側を引く制約・基準が無い |

- 内側に収まるかは、空白を全て除いて原文と比べ、原文の位置へ戻した出現で見る。同じ文が複数あれば、どれかの出現が収まればよい。
- 追加と対応漏れは、まとまりの位置が全て決まったときだけ照らす。`decisions`・`spec` の引用と、基準の欄の引用は使わない（欄が背景を引くのは正しいことがあるため）。
- 制約を基準でも受けるのは、振る舞い不変が基準の種類だから。
- まとまり 1 つの全体は、`citeSources` の「引用元の 1 件の全体」に数え、`CITE_MIN` 未満でも引ける。

### 照合役の指摘

`query` に `parts`（`id`・`role`・`quote`）と `role_meanings` を載せる。照合役の結果の形は変えず、誤分類の指摘は `outcomes` から静的に導く。`request` の引用がまとまり（役割は問わない）1 つの内側に収まらない提出は拒む。

**除外からの成果**は、引用が全て `request` で、背景か実行指示のまとまりの内側にだけ出現する成果（`excludedParts`）。照合役が `items` を付けていても `match.unmet` に入れ、`O<n>` で問う。照合役が今の項目で足りると判じても、分類の誤りは消えないため。

### 指摘を採らない判断

除外からの成果の `O<n>` だけが `answer --judgment` を受ける。欄は `chosen`・`rejected`・`grounds`・`assumptions`・`impact` で、loom の `--judgment` の同じ名前の欄と意味を合わせ、全て必須。欄の正本は ledger の `GOAL_JUDGMENT_FIELDS`。

- `--text` は拒む。分類が背景のままなので、照合をやり直しても同じ問いが戻る。
- `--text` の回答（`match.answered`）の照合を待つ間は `--judgment` を拒む。やり直しで消える判断を受けないため。
- 決定の記録・制約には入れない。利用者の決定と読まれないようにするため。
- 照合をやり直すと `judged` は消える。今の照合の指摘への判断だから。
- `complete` の返り値に `judged` を、理由の文に件数を載せる（1 件以上あるとき）。

### 契約 `out/goal/request.json`

`KIND.GOAL_REQUEST`。`{ schema: 1, goal_version, text, sha, parts: [{ id, role, start, end, quote }], judged: [{ id, outcome, quotes, parts, judgment }] }`。`text` は依頼文のファイルの文字列そのまま、`sha` は status の `verified_inputs.request.sha` と同じ値。`goal.json` の形と `version` の計算は分類の有無で変わらない。

### 分類の限界

- 役割が意味として正しいかは機械で判じない。照合役が指摘するのは漏れた成果・制約だけで、実行指示を成果に分類した誤りは検出しない。
- 項目の本文が実行指示の内容を言い、引用は成果だけを引くとき、機械は拒めない。
- 照合役が 1 つの成果に、成果のまとまりと除外したまとまりの引用を並べると、除外からの成果に数えない。
- 依頼文の行頭に行番号（`N| `）があるとき、番号を除いて行をまたぐ引用は位置へ戻せないので拒む。

## 照合の正本と写し

`<goalmap>`（`parseCited`・`citeSources`・`CITE_MIN`・`CITE_RULE`・`citeProblem`・`checkCited`・`checkGoalMap`・`goalGaps`・`readGoalFiles`）の正本は `goal-run.js` の `<checks>` 区間の中の 1 か所にする。CLI は `goal-core.mjs` で区間を `new Function` で読み込んで使い、写しを持たない（今の各 core の形。loom.md「Workflow source の写し」）。

- `<goalmap>` は ledger の写しの区間（`<wave-loop>`・`<ledger-checks>`）ではない。loom のスキルで目標の照合を持つのは goal だけなので、写しは無く、一致のテストも要らない。
- 移設のときに今の文から変えたのは 2 点だけ。`readGoalFiles` の第 2 引数 `{ checkedBy }` とその分岐を除く（照合済みの印は loom.md の結論で廃した結合で、goal は常に照らす）。区間の頭の注釈を goal の文にする。#325 では、このほかに `parseCited`・`readGoalFiles` に基準の欄の読み取りと照合を足す（「受け入れ基準の種類」）。#415 では、`citeSources`・`readGoalFiles` にまとまり、`goalGaps` に除外からの成果の判定を受ける任意の引数を足す（「依頼原文の分類」）。それ以外の文（規則の文・照合の式・問題の文）は変えない。
- `<goalmap>` が使う `norm`・`isStr`・`arr` は、同じ `<checks>` 区間に置く `<ledger-checks>` の写しの名前を使う（`tests/loom-copies.test.mjs` は、区間の外のトップレベルに正本の区間の名前を宣言する source を落とす）。
- `framePathProblems`（`PATH_TOKEN`・`pathWords` を含む）は Workflow が使わないので `goal-core.mjs` に置く。#325 で、基準の欄の本文も照らすようにした（「受け入れ基準の種類」）。

今の coverage-* の `<goalmap>` の 2 つの写しと `tests/coverage-build-goalmap.test.mjs` は S10 まで変えない。

## 目標に書くことの規則の置き場

「目標には利用者の達成したいことだけを書く」は、goal の `SKILL.md` の「入力を作る」の 1 か所に置く。目標のファイルを書くのは goal を読む司令塔だけで、router・audit・design の SKILL.md は契約が無ければ goal の本文を ledger の CLI の `body` で出して従うので、規則の文を持たない（持てば写しになる）。照合役は手段か否かを判定しない（今の照合役と同じ範囲）。この規則は判断なので静的な検査に置かない。

## 移設元の写し先

| 移設元 | 写し先 | 変える点 |
|---|---|---|
| `coverage-build/scripts/build-step.js:294-386`・`coverage-audit/scripts/coverage-audit.js:202-294` `<goalmap>` | `goal-run.js` の `<checks>` | `checkedBy` を除く |
| `build-step.js:388` `GOAL_SCHEMA`（役の結果の形） | `goal-run.js` の `OUTCOMES_SCHEMA` | 名前だけ（ledger の契約の `GOAL_SCHEMA` と取り違えない） |
| `build-step.js:499` `BUILD_GUIDES.goal_checker` | `goal-run.js` の `GUIDES.goal_checker` | — |
| `coverage-build/scripts/build-core.mjs:287-293` `submitGoal` | `goal-cli.mjs` の submit の `accept` | 試行と `unmet` の id を足す |
| `coverage-audit/scripts/ledger-cli.mjs:182` `framePathProblems` | `goal-core.mjs` | — |
| `build-cli.mjs:378` `cmdInit` の目標の部分・`ledger-cli.mjs:219` `frameText` | `goal-cli.mjs` の `init` | `--mode`・`--check`・`--input` を持たない。参照は `--context`。`--repo` は省けば cwd |
| `build-cli.mjs:1060` `cmdAnswer` の `goal`・`criteria`・`constraints`・`decisions`・`spec` と回答から制約を作る部分（`freeAnswerId`） | `goal-cli.mjs` の `answer` | 回答から制約を作るのは `O<n>` への回答だけ |
| `build-cli.mjs:914` `inputsOf` の照合役の入力 | `goal-cli.mjs` の query の `inputs` | `mode`・`repo`・`writing`・`hints` を除く |
| `coverage-build/roles.json` の `goal_checker` | `scripts/roles.json` | — |
| coverage-audit の計画役が兼ねる照合（`coverage-audit.js:405` の手引きの段落、`ledger-cli.mjs:1320-1332`） | goal の照合役の 1 か所 | 計画役の側は写さない（S3 で audit から除く） |

## ledger の変更

ledger の契約スキーマを更新する。

| 変更 | 置き場 | 理由 |
|---|---|---|
| `GOAL_SCHEMA.unmet` の項を `{ text, why }` から `{ id: /^O\d+$/, outcome: 空でない文字列, quotes: [{ source: 'request' \| 'decisions' \| 'spec', quote: 空でない文字列 }] }` にする | `ledger/scripts/contracts.mjs`、`references/api.md` の「goal の契約」の `unmet` の行、`scripts/contracts.test.mjs` の goal の契約の fixture | 照合の結果（`goalGaps` の `{ outcome, quotes }`）を、引用を文字列に潰さずに運ぶ。受け止められていない成果ごとの回答（`O<n>`）の id と、利用者に示す根拠の引用が契約から読めるようにする。欄の名前は INV-3(a) のスキーマのテストの語（`by`・`caller`）を含まない |
| `CRITERION_KINDS`（種類の閉集合・種類ごとの欄・`fail` の op の閉集合だけ。意味の文は持たない）を足し、api.mjs が export する（`SURFACE.pure`）。`GOAL_SCHEMA.criteria` を、目標・制約・決定の記録と共有する `CITED` から分け、種類ごとの閉じた形の `anyOf` にする（`kind` は必須） | `ledger/scripts/contracts.mjs`・`api.mjs`、`references/api.md` の「goal の契約」の行と export の表、`scripts/contracts.test.mjs`・`surface.test.mjs`。基準を持つ契約の fixture：ledger の `scripts/test-harness.mjs` の `validGoal`、audit・design の `scripts/test-harness.mjs`。偽の照合役の結果（`kinds` が要る）：goal の `scripts/test-harness.mjs`・`cli.test.mjs`・`flow.test.mjs`（`goalmap.test.mjs` は `checkGoalMap` を直に呼ぶので壊れない）。goal の `scripts/cli.test.mjs` の、complete で書いた契約の `criteria` を deepEqual で照らすケース（`kind` が要る） | 種類の閉集合と欄の正本を、契約のスキーマを持つ ledger の 1 か所にする。goal の CLI・照合役の入力・後段（loom・test・verify）が同じ定数を読み、写しを作らない。意味の文は判断の手がかりで goal のものなので goal-core.mjs の `KIND_MEANINGS` に置き、api.md の「ledger が goal の意味を持たない」を保つ（「受け入れ基準の種類」） |

`GOAL_STATUS` に任意の `verified_goal_version` と `verified_inputs` を持つ（上の「契約ファイル」）。下流は Goal の完了、照合済み版の一致、`unmet` の件数を確認する。

## テストの置き場

テストは実装より先に、実装と別の担当が書く。INV-1 により goal の `scripts/` の中のテストは coverage-* を読めないので、今の実装と比べるテストは `tests/` に置く。

| テスト | 置き場 | 中身 |
|---|---|---|
| 依頼原文の分類 | `scripts/parts.test.mjs` | 機械の照合の拒否と境目、除外からの成果、判断の回答、契約 `request.json`、`--parts` を渡さない run が変わらないこと |
| 照合の関数 | `scripts/goalmap.test.mjs` | `<checks>` を読み込んだ `C` の関数に、移設元のケースの入力と期待を値で写して照らす |
| CLI | `scripts/cli.test.mjs` | init の受理と拒否、path の照合、`stateDir` の中の入力の拒否（`stateDir` の中に入力ファイルを置くのは道具の関数の中だけで行い、その道具を使うテストは、同じテストの中で `readContract` などの読み出しの口に `stateDir` を渡さない。INV-2 の検査が読み出しの口に渡した値を `stateDir` とみなし、それを `node:fs` に渡すことを違反にするため）、決定の記録の空の行と行頭の id と重ならない `K<n>`、回答、引用元の変化（`next` の 2・3）、契約ファイルの形（`readContract(stateDir, KIND.GOAL)` と `KIND.GOAL_STATUS` で読む） |
| 流れ | `scripts/flow.test.mjs` | 本物の `goal-run.js` を native と同じ注入で流し、偽の役が claim・query・submit を CLI で流す。成果の受け止め・偽の引用・実在しない id・試行の上限・提出がある呼び出しは `fail_streak` を増やさない（照合に 1 回落ちて呼び出しを開き直しても blocked にならず、2 回落ちたら `attempts:goal` の needs_input になる）・提出の無い呼び出しが 2 回続けば blocked（failure）・仕様の受け渡し・役の prompt に載る規則の文・`CITE_MIN` を変えると prompt が変わること・`O<n>` への回答 |
| 道具 | `scripts/test-harness.mjs` | 一時ディレクトリ、入力ファイルを `stateDir` の外の兄弟のディレクトリに置く `setup`、`main` を呼ぶ `cli`、Workflow を流す `drive` |
| 今の実装との突き合わせ | `tests/loom-goal-parity.test.mjs` | 下の節。coverage-* を読むので S10 で coverage-* と一緒に消す |
| 不変条件 | `tests/loom-inv.test.mjs`（既存の常設のテスト） | goal の scripts の全ての file に INV-1〜INV-3 を当てて違反 0 件 |
| 写し | `tests/loom-copies.test.mjs`（既存） | `goal-run.js` の `<wave-loop>` と `<ledger-checks>` が正本と同じ文 |

goal のテストは台帳の中を開かず、CLI の出力と読み出しの口（`readContract`・`readLog`）だけで振る舞いを照らす（INV-2: `stateDir` の値を `node:fs` に渡さない。`stateDir` の `mkdirSync` は道具の中だけで行い、テストの file は `stateDir` を、CLI の引数、読み出しの口（`readContract`・`readLog`）、`stateDir` の中に入力を置く道具の関数（`putInState`・`linkIntoState`）にだけ渡す）。

## 同じ入力で同じ結果になることの照らし方

coverage-* を変えずに、同じ入力を両方に流して比べる。比べるのは照合の結果（受理か拒否・問題の文・受け止められていない成果）で、台帳の形と停止の名前の違い（build の `stuck: ['goal']` と goal の `attempts:goal`、`goal_gaps` と `unmet`）は対応表で写してから比べる。

**写すケース**（`scripts/*.test.mjs` に値で写し、`tests/loom-goal-parity.test.mjs` で両方に流す）。

| 移設元 | ケース |
|---|---|
| `coverage-build/scripts/goal-spec.test.mjs` | 25・33・41・58・79 |
| `coverage-audit/scripts/goal-spec.test.mjs` | 29・37・48・67・101 |
| `coverage-build/scripts/build.test.mjs` | 285・307・320・337・388。365・468 は質問への回答を `O<n>` への回答に置き換えて写す（制約の引用が決定の記録の行であること、`A<n>` が既にある id と重ならないこと） |
| `coverage-build/scripts/waves-audit.test.mjs` | 108・122・136（`--input` を `--context` に置き換える） |
| `coverage-audit/scripts/frame-paths.test.mjs` | 53・61・71・79 |
| `tests/coverage-build-goalmap.test.mjs` | 83（規則の文が prompt に載る）・88（規則の文が区間の 1 か所にあり、`CITE_MIN` を変えると prompt の字数が変わる）・110（`citeProblem` の受け付けと拒否）。照合役の側だけを写す |

写さないもの: build の goal-spec の 94（coverage-audit の台帳へ仕様を渡す。検査への受け渡しは S3）、audit の goal-spec の 84（`--goal-checked` と reframe。goal は照合済みの印を持たない）、frame-paths の 88（同じ）、build.test.mjs の 376（検査への照合済みの印の受け渡し）、`tests/coverage-build-goalmap.test.mjs` の 22・103（2 つの写しの一致。goal の写しは 1 つ）。

**今の 2 つの実装が食い違う点と goal の選択。**

| 点 | build | audit | goal | 写すケース |
|---|---|---|---|---|
| `--repo` | 必須 | 省けば cwd | 省けば cwd | frame-paths の 79 |
| 読む材料・参照の旗 | `--input` | `--context` | `--context`（path の照合の問題の文は両方とも `--context` と書くので、文は変わらない） | waves-audit の 122 は `--context` で流す |
| 受け止められていない成果の id | 無い | 無い | `O<n>`（`goalGaps` の並びの順に 1 から） | 比べるときは id を除いて `{ outcome, quotes }` の並びで比べる |
| 決定の記録の本文が空の行 | 受ける | 受ける | 受ける（契約の `decisions` には載せない） | 突き合わせの init のケースに含め、終了状態と `problems` が同じこと、goal の契約の `decisions` に空の項目が無いことを照らす |

**突き合わせのテスト（`tests/loom-goal-parity.test.mjs`）。**
1. 関数: coverage-build の `WORKFLOW_SOURCE` と goal の `goal-run.js` の `<checks>` 区間をそれぞれ `new Function` で読み込み、写したケースの入力（依頼文・決定の記録・仕様・目標・基準・制約の本文と、照合役の返り値）で `parseCited`・`citeSources`・`citeProblem`・`checkCited`・`checkGoalMap`・`goalGaps`・`readGoalFiles`（第 2 引数なし）の返り値が `deepEqual`、`CITE_RULE` と `CITE_MIN` が同じ値。`framePathProblems` は coverage-audit の export と goal の `goal-core.mjs` の export に同じ項目と対象・参照を渡して同じ配列。
2. init: 写したケースの入力ファイルで、coverage-audit の CLI の `init`（`--goal-checked` なし。audit は `--target` が要るので、両方に同じ対象を渡す）と goal の `init` の終了状態と `problems` が同じ。build から写したケースは coverage-build の `init --mode create`（`--input X` は goal では `--context X`）と比べる。
3. 照合の流れ: 同じ照合役の返り値（成果を全て受け止める・受け止めない成果がある・偽の引用・実在しない id）で、coverage-build を目標の照合の段の停止まで流した結果と goal の `next` の結果が対応表どおり。

| coverage-build | goal |
|---|---|
| `goal.checked` が真で次の段へ進む | `complete`、`goal.json` の `unmet` が `[]` |
| `needs_input` の `goal_gaps` | `needs_input`、`goal.json` の `unmet` から id を除いた並びが `goal_gaps` と同じ、`questions` の id が `O1`… |
| `needs_input` の `stuck: ['goal']`、出来事 `rejected_output` の文 | `needs_input`、`questions` が `attempts:goal`、`status.json` の出来事 `rejected_output` の文が同じ問題を含む |

## 完了の条件

1. `tests/loom-goal-parity.test.mjs` の 1〜3 が通る。
2. goal の `scripts/*.test.mjs` が通る（写したケースを含む）。
3. `tests/loom-inv.test.mjs` の常設のテスト（実物の `.agents/skills/` の loom の名前のスキルに INV-1〜INV-3 を当てて違反 0 件）が、goal を含めて通る。
4. `tests/loom-copies.test.mjs` が `goal-run.js` について通る（役を持つので Workflow source があり、`<wave-loop>` と `<ledger-checks>` が正本と同じ文）。
5. 上の「ledger の変更」を当てた ledger のテストが通る（`unmet` の新しい形を受け、`{ text, why }` の形を拒む）。
6. 次の 2 つの出力がどちらも空（coverage-* は S10 まで動く。commit した変更も拾うよう、main との分岐点からの差分で照らす）。
   ```bash
   git diff --stat "$(git merge-base main HEAD)" -- .agents/skills/coverage-audit .agents/skills/coverage-build .agents/skills/coverage-search
   git status --porcelain -- .agents/skills/coverage-audit .agents/skills/coverage-build .agents/skills/coverage-search
   ```
7. `make test` が通る（coverage-* の今のテスト、ledger のテスト、goal のテストの全て）。
8. 受け入れ基準の種類（#325）：「[#325 の完了の条件](#325-の完了の条件)」の全て。#325 の判定には、この節の 1・6・7 を使わない。

## 規模の見積もりと分割

| ファイル | 行数の目安 |
|---|---|
| `goal-run.js` | 260（`<ledger-checks>` 55・`<goalmap>` 90・`<wave-loop>` 45 を含む） |
| `scripts/goal-core.mjs` | 150 |
| `scripts/goal-cli.mjs` | 320 |
| `scripts/roles.json` | 3 |
| `scripts/test-harness.mjs` | 110 |
| `scripts/goalmap.test.mjs`・`cli.test.mjs`・`flow.test.mjs` | 120・320・260 |
| `tests/loom-goal-parity.test.mjs` | 260 |
| ledger の変更（`contracts.mjs`・`contracts.test.mjs`・`api.md`） | 20 |

新しいファイル 9 つ（SKILL.md と設計を除く）、変える ledger のファイル 3 つ、合わせて約 1800 行。

**分割しない。** 照合の正本・CLI・Workflow は同じ台帳と `<checks>` 区間を共有し、分けると片方だけでは完了の条件（突き合わせのテストと INV の常設のテスト）を照らせない。順序は、ledger の変更 → テスト（別の担当が先に書く）→ 実装 の 1 つの作業にする。ledger の変更は小さく goal の外に閉じるので、テストの担当が書き始める前に当てる。
