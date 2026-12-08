# loom router 詳細設計（S9）

`docs/design/loom.md` の「スキル loom」および「S9 loom」を具体化する router の詳細設計。

## 責務の境界

- `loom` は minimal router であり、成果物・設計書・テスト・実装を自分で書かず、Workflow source（`.js`）も持たない。
- 静的に決まる処理（mode ごとの並び、検査の段と枠・観点 `AUDIT_FRAMES`、受理の判定、起動数の合計、周の上限、差し戻し計画の生成、判断ログの記録）は `scripts/loom-core.mjs` と `scripts/loom-cli.mjs` に置く。
- 子スキルの結果を読む経路は `ledger` の契約ファイル（`readContract` / `listContracts`）だけに限り、`loom` 自身が書く契約ファイルは `out/loom/status.json` のみとする（INV-4）。子スキルへの入力は呼び出し引数と `loom` の置き場に書いた入力ファイル（`lenses-*.json`・`baseline-findings.json`・`retro-units.json`・`rework-*.json`）の絶対パスで渡す。

## 受理の判定（`classifyFindings`）

`audit` の `findings.confirmed` の各指摘は、`claim_kind`・`evidence_level` と `verify` の `repro` 結果から次の 4 類に分ける。

| `claim_kind` | 条件 | 分類 |
|---|---|---|
| `doc_mismatch` | `evidence_level >= 2` | 必須の欠陥（`required`） |
| `doc_mismatch` | `evidence_level < 2` | 未実証（`unverified`） |
| `behavior` | `verify.repro` で `reproduced` | 必須の欠陥（`required`） |
| `behavior` | `verify.repro` で `not_reproduced` | 解消（`refuted`） |
| `behavior` | `verify.repro` で `not_applicable` | 未実証（`unverified`） |
| `behavior` | `verify.repro` 未実施かつ `evidence_level >= 4 && !unverified` | 必須の欠陥（`required`） |
| `behavior` | 上記以外 | 再現待ち（`needsRepro`）かつ未実証（`unverified`） |

- `audit` の停止が `complete` または「全単位・全意図が完了し、残る `questions` が上の層の確定指摘・群・検証不能だけ」の `needs_input`（`isAuditDone`）であれば次へ進める。計画質問や試行上限などそれ以外の `needs_input`・`blocked`・`limit` はそのまま上へ返して止め、`out/loom/status.json` の `questions` にも子スキルの回答 ID を載せる。
- 保留中の差し戻しと子スキルの停止を処理した後、Goal 契約版の Lean 照合記録が無ければ `goal next` を呼ぶ。照合済みの版がそろうと後続の工程に進む。
- `audit`・`design` を呼ぶ前には `pre_check` で `goal next` による引用元変更検知を指示する（`goal next` が `complete` 以外を返した場合は、返された `audit` / `design` を実行せず `loom next` に戻って `goal` を先に完了させる）。`audit` には `repo`・`goal.version` を含む枠指紋と `phase.json` の一致による `next` 継続判定を、`update` の `design` には `loom` 置き場へ書き出した `baseline_file`（絶対パス）を渡す。`design` 完了後に目標の版が変わった場合は、`design` が既存台帳で目標の版を差し替えられないため `blocked`（`cause: 'goal_changed'`）で止める。
- 必須の欠陥・`unseen`・`undecided` のいずれかが残る `audit(design)`・`audit(impl)`、または「落ちた」`verify(full)`、新しい実装の前の出来事（`stage: 'before'`）を残した `verify(before)` の後は `retro` を呼ぶ（「落ちた」の読み分けは「[テストの検出力（#326）](#テストの検出力326)」）。`update` の `audit(baseline)` は `retro` に通さず、目標・方針の層の指摘なら利用者へ返し、それ以外は `baseline_file` として `design` へ渡す。
- 流れ全体の起動数上限（`max_agents_total`、既定 400）は全子スキルの合計（`audit` は 1 台帳の累積のため最大値）で数え、`design`・`test`・`implement`・`verify`・`audit` への呼び出し時に `childUsed + max(0, max_agents_total - totalAgents)` を `max_agents_total` として渡す（`goal`・`retro` は `--max-agents-total` 引数を受けない）。

## CLI オプションとコマンド

- `init`: `--state`, `--mode (create|update|review)`, `--repo`, `--request`, `--goal`（以上必須）、`--target*`（`update`/`review` は必須、`create` は任意）、`--decisions`, `--spec`, `--criteria`, `--constraints`, `--input*`, `--check*`, `--test`（#326。JSON 配列の argv を 1 つ。渡すと `stateDir` が repo の中なら拒む）, `--audit-phases`, `--no-exec`, `--max-cycles`, `--max-agents-total`, `--max-unit-rounds`, `--audit-max-cycles`, `--audit-max-agents-total`。
- 進行・設定・照会: `next`, `mark-reworked`, `mark-repro`, `answer`, `dismiss`, `config`（`stop: "limit"` 後に上限を引き上げて再開する口）, `status`。

## 差し戻しと周の上限

- `retro` が書き出した `out/retro/routes.json` を `planFromRoutes` で次の先へ振り分ける。
  - `arch` / `unit_design` → `design rework --file <rework-*.json>`
  - `unit_test` → `test rework --file <rework-*.json>`
  - `unit_impl` → `implement rework --file <rework-*.json>`
  - `goal` / `human` → `loom` の `human` 項目として `needs_input` で利用者へ返す
  - `notes` → `L.notes` へ記録する
- 差し戻しがあり `L.cycle >= cycleLimit(L)` の場合は（実装の前の関門の差し戻しを除く。「[テストの検出力（#326）](#テストの検出力326)」の「周を使わない」）`L.pending_redo` に保留し、`cycles#<cycle>` で `needs_input` 停止する。`answer` で周の上限を +1 して保留を当て、`dismiss` で周を進めずに保留を打ち切る。
- `stale_sigs` に差し戻し時点の `verify`・`audit` 契約の指紋を記録し、子スキルの `cycle` 番号に依存せず新しい実行結果と旧結果を区別する。

## 判断ログ

`init`（mode 選択）・`answer`・`dismiss`・`config` の司令塔の判断を `ledger` の `H.log(...)` で 1 行ずつ記録する。

## description の競合解消

- `loom` は「目標の固定から設計・実装・検証・振り返り・差し戻しまでの通し依頼」だけを受ける。
- 兄弟 10 スキルはそれぞれ単一責務の依頼だけを受け、全スキルの `description` に通し依頼（`loom`）を対象外として明記し、依頼例の重複を持たない。

## テストの検出力（#326）

loom.md「スキル loom」の並びの「verify（実装の前のテストの実行）」と、「verify が落ちた後に retro」の細部（Issue #326）。実装の前の実行と変異の中身は [verify の詳細設計](../../verify/references/design.md#テストの検出力326) が持つ。

### テストの argv

`init` に `--test '<JSON 配列>'`（任意、1 つ）を足し、台帳の `test`（argv か null）に持つ。形の照らし方は `--check` と同じ。`--test` があれば `openLedger(import.meta.url, stateDir, { outsideOf: repo })` で開き、`stateDir` が repo の中なら拒む（verify が repo を写すと自分を写すため。照らすのはここ 1 か所）。verify を `init` で開くときに、呼び出しの引数の `test` として渡す（test には渡さない。test の詳細設計）。無い run では、実装の前の関門を飛ばし、`complete` の報告の `notes` に verify の `unseen` が載る（下の「報告」）。

### 実装の前の関門（`decide` の 10 と 11 の間）

次の全てが成り立つときだけ、test の後・implement の前に verify の実装の前の実行を呼ぶ。

| 条件 | 理由 |
|---|---|
| test が今の設計の版で `complete` | 流すテストが揃ってから |
| `L.test` がある | 無ければ流すものが無い |
| implement の status が無い（implement が一度も始まっていない） | 実装を書いた後の repo では「実装の前」を作れない。設計の差し戻しの 2 周目でも、前の周の実装が repo に残る |

- **新しさ。** verify の status の `before.tests_hash` が、test の status の全ての単位の `tests_hash` の和（path の順）と等しく、verify の status が `complete` なら新しい。等しくなければ `{ action: 'call', skill: 'verify', mode: 'before' }`。呼び出しの引数は、台帳が無ければ `command: 'init'`（`mode: 'before'`・`test`・`checks`）、あれば `command: 'before'`。
- **関門。** 新しい `before` の、`ok: false` で `hash` が今の test の契約と同じ行を「通った行」と呼ぶ。retro を呼ぶかは、verify が残した実装の前の出来事（status の `events` のうち `stage: 'before'` のもの）の id の集合で決める。verify は通ったファイルの出来事を `{ path, hash }` ごとに 1 回だけ残す（verify の詳細設計の「実装の前の実行」）ので、retro がまだ取り込んでいない出来事があることと、その集合が前に retro を呼んだときから変わったことが同じになる。
  - 通った行があり、`retro_done['verify:before']` が今の出来事の id の集合の指紋と違えば、retro（`gate: 'verify:before'`）を呼び、戻す先を当てる（今の `audit:design` と同じ形）。当てたとき（`apply_routes`）に、その指紋を `retro_done['verify:before']` に置く。retro は新しい出来事だけを取り込む（前の出来事は取り込み済み）。
  - 同じなら、retro を呼び直さずに implement へ進む（利用者への項目は `answer`・`dismiss` の後）。差し戻しの後も同じ中身のまま通ったファイル、前の中身に戻したファイル、別のファイルの書き直しで中身が変わらなかったファイルは、新しい出来事を持たないのでここに入る。
  - loom の台帳に足す欄は無い（`retro_done` は今の欄）。
  - 退けた案：
    - 通った行の `{ path, hash }` の集合の指紋を鍵にする案。`{a, b}` で関門を通した後に `b` を書き直して落ちるようにすると、集合が `{a}` に変わって retro を呼ぶが、取り込む出来事が無く、retro は前の `routes.json`（`b` の戻し）を返し、loom が古い戻しをもう一度当てるので退けた。
    - loom の台帳に関門を通した `{ path, hash }` を持つ案（前の版の `before_gated`）。loom が呼ばないと決めても、verify が `before` の流し直しごとに残す出来事を、retro が次の関門（実装の後の `verify` を含む）で取り込み、同じファイルを `unit_test` へ戻すので退けた。判断を verify の出来事の有無 1 つに揃え、loom はその id を読むだけにした。
    - テストの和の指紋を鍵にする案。実装の後に別の単位のテストが差し戻されると和が変わり、下の開示が消えるので退けた。
  - **開示。** 通った行のうち、`retro_done['verify:before']` が今の出来事の id の集合の指紋と同じとき（関門の retro を経た後）のものごとに、loom の status の `unseen` に `{ what: <path>, why: '実装の前に落ちなかったまま進んだ' }` を載せ、`complete` の報告の `notes` にも「実装の前に落ちなかったまま進んだ: `<path>`」を載せる（詰まらせずに、受理されていないことを利用者に開示する）。verify は実装が始まった後に `before` を流し直さず、実装の後の出来事は `stage` が違うので、実装の後に test の契約の和が変わっても、中身の変わらないファイルの開示は残る。中身が変わったファイルは `hash` が合わずに外れ、実装の後に書き直したテストとして verify の `unseen` に載る。
- **差し戻しの行き先。** 実装の前の実行の出来事は `test_failed` だけ（実装の前に通った、またはテストの欠陥で落ちた）で、retro は戻す先を `unit_test`・`unit_design`・`arch`・目標か利用者のどれかにする（`unit_impl` と `notes` にはならない。verify の詳細設計「出来事と retro」）。update でケースが今の実装で既に満たされているときは、probe が設計の層と判じれば design がケースを直し、目標の層なら利用者に返る。テストの層と判じて書き直しても通り続ければ、出来事の本文が固定なので同じ原因の鍵で 2 回落ち、3 回目の retro が前提を確かめて上の層か利用者へ上げる。
- **周を使わない。** この関門の `apply_routes` は、`L.cycle >= cycleLimit(L)` の照合（`cycles#` の保留）と `L.cycle += 1` をせずに差し戻しを積む。既定の `max_cycles: 2` では周を使う差し戻しが run 全体で 1 回しか当たらず、実装の前の差し戻しが実装の後の差し戻しの分を食い、上の前提の確かめ（2 回落ちた後）にも届かないため。止めるのは、差し戻されたスキルの `max_unit_rounds`（test の `rounds:<unit>#<cycle>`、design の `rounds:<id>#<cycle>`・`rounds:arch#<cycle>`）の `needs_input` で、目標と利用者への戻しは今の `needs_input`。差し戻しのたびに差し戻されたスキルの `rounds` が 1 つ増え、上限で止まるので、周を使わなくても上限を越えて回る経路は無い。retro の前提の確かめ（2 回落ちた後の 3 回目）は既定の `max_unit_rounds: 2` の 3 回目の差し戻しより前に来るので届く。
- test の rework でテストの指紋が変わると、関門は次の `next` でもう一度実装の前の実行を呼ぶ。
- `before.readable` が偽なら関門を通さず implement へ進む（読めないことは verify の `unseen` に載る）。
- **verify の台帳にテストの argv が無いとき。** loom に `--test` があっても、verify の台帳が `--test` 無しで開かれていると（前の run の `stateDir` を使った、手で `init` した）、verify の `before` は流さずに `before: null` で `complete` する。新しさの照合は満たされないので、loom が同じ呼び出しを繰り返す。verify の status が `complete`・`mode: 'before'`・`before: null` のときは、呼び直さずに `blocked`（`cause: 'verify_without_test'`、理由「verify の台帳にテストの argv が無い。新しい stateDir でやり直す」）で止める。verify の台帳の argv は後から変えられない（`init` だけが受ける）ので、やり直しでは直らないため。
- **中断の後の再開。** verify の `before`・`full` は、pending があっても `mode` が同じなら何も変えずに受ける（verify の詳細設計の CLI）。loom は中断の前と同じ `command`（`before`・`full`）を返し、続く verify の `next` が開いている段から再開する。loom 側で verify の pending を読んで `command: 'next'` を返す案は、verify の台帳の中を loom が読むことになるので退けた。

### 実装の後の verify

- `vFullDone` は今のまま（`checks.key` か `e2e.key` が null でない）で、実装の前の実行は `checks`・`e2e` を書かないので、実装の前の結果を full が済んだと読まない。
- 呼び出しの引数は、台帳があれば `command: 'full'`（今の `next` から変える。実装の前の実行で台帳を開いた run で、verify の `mode` を `full` にするため）。

### 「verify が落ちた」の読み分け

loom.md の「verify が落ちた後に retro を呼ぶ」の「落ちた」は、verify の status が期待と食い違う結果を持つことを指し、テストの終了コードが 0 以外であることではない。実装の前の実行で設計のケースのテストが落ちるのは期待どおりで、「落ちた」に入らない。`before.results` の行は、`hash` が今の test の契約のそのファイルの hash と同じものだけを数える（test の差し戻しで変わったファイルの古い結果を、毎周「落ちた」と読まないため）。

| verify の status | 落ちたか | 関門 |
|---|---|---|
| `before.results` に `ok: false`（`hash` が今の契約と同じ） | 落ちた | 実装の前の関門 |
| `before.results` が全て `ok: true`、`before.readable` が偽、または `hash` が今の契約と違う行 | 落ちていない | — |
| `checks.passed === false`（テストの argv の `T1` を含む） | 落ちた | 今の `verify` の関門 |
| `e2e.outcome === 'failed'` | 落ちた | 同上 |
| `before.results[].reason.verdict === 'defect'`（`hash` が今の契約と同じ） | 落ちた | 同上 |
| `mutants.results` に `survived`（`mutants.key` が今の `impl_key`） | 落ちた | 同上 |
| `reason.verdict` が `intended` か `environment`、`before.results` の `ok: null`（終了コードが無い。時間切れ・signal・起動の誤り）、`mutants.results` の `unattributed`、`mutants.readable` が偽 | 落ちていない（`environment`・終了コードが無いこと・`unattributed`・読めないことは `unseen` で開示） | — |

`verifyHasFailure` は上の「今の `verify` の関門」の 4 行を status の欄と test の status で読み、出来事は数えない。実装の前の行は実装の前の関門だけが読む。

### 報告

`complete` で止まるとき、verify の status の `unseen` を 1 件 1 行の文にして報告の `notes` に足す（`LOOM_STATUS_SCHEMA` は変えない）。テストの argv が無いこと、結果を読めなかったこと、写せなかったこと、変異を当てていない単位、`unattributed` の変異、実装の後に書き直したテストが、利用者に届く。報告の形の全体は #334。

### 負例のテスト（`tests/loom-router.test.mjs`）

| 子の契約の状態 | 期待 |
|---|---|
| test が `complete`、implement の status が無い、`--test` あり、verify の status が無い | `skill: 'verify'`・`mode: 'before'`・`command: 'init'`、引数に `test` |
| 同上で verify の status があり `before` が null | `command: 'before'` |
| `--test` が無い | implement を呼ぶ |
| implement の status がある（`--test` あり、`before` が古い） | 実装の前の実行を呼ばず、implement か次の段へ進む |
| `before.tests_hash` が test の契約と等しく、全て `ok: true` | implement を呼ぶ |
| 同上で `ok: false` が 1 件、`stage: 'before'` の出来事が 1 件 | retro（`gate: 'verify:before'`）。戻す先を当てても `cycle` が増えず、`cycle` が `cycleLimit` に達していても `cycles#` で止まらず、出来事の id の集合が同じなら retro を呼ばない |
| retro の後、`before` が流し直され `ok: false` が同じ中身で残り、新しい出来事が無い | retro を呼び直さずに implement を呼び、loom の `unseen` と `complete` の `notes` に「実装の前に落ちなかったまま進んだ: `<path>`」が載る |
| 単位 U1・U2 のテスト `a`・`b` のうち `a` が通った行で関門を通した後、実装の後に U2 の `b` が test の差し戻しで書き直される（test の契約の和が変わる） | `a` の開示が loom の `unseen` と `complete` の `notes` に残る |
| 関門を通した `a` が、その後の test の差し戻しで中身が変わる | `a` の開示が消える（実装の前なら、新しい中身で関門にもう一度掛かる） |
| `a`・`b` が `ok: false` で関門を通した後、`b` が書き直されて `ok: true`、`a` が同じ中身で `ok: false`（新しい出来事が無い） | retro を呼ばずに implement を呼ぶ（古い `routes.json` を当て直さない） |
| `a` で関門を通した後、`b` が新しい中身で `ok: false`（新しい出来事が `b` の 1 件） | retro（`gate: 'verify:before'`）を呼ぶ |
| 書き直したファイルを前の中身に戻して `ok: false`（新しい出来事が無い） | retro を呼ばずに implement を呼び、そのファイルを開示する |
| verify の status が `complete`・`mode: 'before'`・`before: null`（verify の台帳に argv が無い） | `blocked`（`cause: 'verify_without_test'`）、verify を呼び直さない |
| 実装の前の関門の差し戻しが同じ単位で 3 回目 | test の `needs_input`（`rounds:<unit>#<cycle>`）を loom が上へ返す |
| `before.tests_hash` が test の契約と違う | 実装の前の実行をもう一度呼ぶ |
| `before.readable: false` | implement を呼ぶ |
| 実装の後、上の「読み分け」の表の各行 | 表のとおり retro を呼ぶか呼ばない |
| 実装の後、`reason.verdict: 'defect'` の行の `hash` が test の差し戻しの後の契約と違う | 落ちたと読まず、retro を呼ばない |
| `stateDir` が repo の中で `--test` つきの `init` | `outsideOf` で拒む |
| 実装の後に verify の台帳がある | `command: 'full'` |
| `complete` で verify の `unseen` がある | 報告の `notes` に載る |


**本物の retro を通す行（`tests/loom-verify.test.mjs`）。** `loom-router.test.mjs` は retro の harness を持たないので、retro が取り込む出来事と `routes.json` を確かめる行は、本物の test・verify・retro・loom の CLI を通す通しのテストに置く。

| 流れ | 期待 |
|---|---|
| `a` で関門を通した後、`b` が新しい中身で `ok: false` になり、retro（`gate: 'verify:before'`）を呼ぶ | retro が取り込むのは `b` の出来事だけで、`routes.json` に `a` の単位が無く、`a` の単位の test の `rounds` は増えない |
| `a` が通った行のまま関門を経て実装へ進み、実装の後の verify が落ちて retro（`gate: 'verify'`）を呼ぶ | 本物の retro が `a` の出来事を取り込み直さず、`routes.json` に `a` の単位の `unit_test` が無い（実装の後の失敗の出来事だけ） |

### 実装で変えるもの

`scripts/loom-core.mjs`（`decide` の関門の鍵と開示、`verify_without_test` の停止、`verifyHasFailure`、報告の `notes`、`buildStatus` の `unseen`）、`scripts/loom-cli.mjs`（`--test` と `outsideOf`、verify の呼び出しの引数、`verify:before` の `apply_routes` で周を使わない分岐）、`SKILL.md`（`--test` の受け方。回数と時間は verify の SKILL.md を指す）、上のテスト。今のテストは `--test` を渡さないので並びは変わらず、壊れるのは verify の status の fixture（`tests/loom-router.test.mjs:152` の `verifyContract` に `before`・`mutants` が無い）だけ。
