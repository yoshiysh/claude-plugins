# audit の詳細設計（S3）

loom の S3（Issue #278）の詳細設計。上位の判断は `docs/design/loom.md`（以下 loom.md）の「スキル audit」「スキル probe」「台帳の置き場と契約ファイル」「Workflow source の写し」が正本で、この文書はそれを覆さない。ledger の API・契約ファイルの照合器・不変条件の検査は ledger の `references/api.md`（以下 api.md）が正本。

## 目次

- [ファイル構成](#ファイル構成)
- [台帳](#台帳)
- [CLI](#cli)
- [次の 1 手と波](#次の-1-手と波)
- [全体の段と probe の契約](#全体の段と-probe-の契約)
- [根拠の 5 段階と主張の種類](#根拠の-5-段階と主張の種類)
- [回答・設定・ヒント](#回答設定ヒント)
- [原則の索引と観点の種（#333）](#原則の索引と観点の種333)
- [契約ファイルと ledger の変更](#契約ファイルと-ledger-の変更)
- [移設元から除くもの](#移設元から除くもの)
- [テストと完了の条件](#テストと完了の条件)

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。goal 契約の受理条件を満たさないときは goal の本文を先に ledger の CLI の `body` で出して従うこと、手順（`init`/`reframe`/`next`/`ingest`/probe の本文を出して従うこと）、Workflow 呼び出し、止まったとき、出力、役とモデル |
| `references/design.md` | この文書 |
| `audit-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'audit-run'`）。`// <checks>` 区間（`<ledger-checks>` の正本写し・根拠と主張の閉集合・計画と観点検証と束ねの照合）、役の手引き（`plan`・`unit_verify`・`full_review`・`file` の 4 段のみ）、`promptFor`、`rowsOk`、`<wave-loop>` の正本写し |
| `scripts/roles.json` | `planner`・`unit_verifier`・`full_reviewer`・`file_reader` の 4 役のみ（`global_judge`・`confirmer` は S4 `probe` へ移る） |
| `scripts/audit-core.mjs` | 台帳を読み書きしない処理: `<checks>` の読み込み（`C`）、単位分割・持ち越し・`checkFileResult`・`factsOf`・`staticFacts`・`board`（意図生成と確定の規則）・`deriveFindings`・`sameLocationPairs`・`fullReviewScope`・`decide`・`buildProbeQuery`・`applyProbeAnswer`・`statusOf`・`ledgerProblems` |
| `scripts/audit-cli.mjs` | CLI（`main` と `runMain`）。`openLedger(import.meta.url, stateDir)` だけで読み書きし、`readContract(stateDir, KIND.GOAL)`・`readContract(stateDir, KIND.PROBE_ANSWER, { file })` で他スキルの契約を読む |
| `scripts/test-harness.mjs` | audit のテストの道具（一時ディレクトリ、goal 契約 fixture の作成、`main` 呼び出し、Workflow 実行、probe 答え fixture の作成） |
| `scripts/*.test.mjs` | audit 単体のテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` だけを名前つきの静的な import で読む（INV-1）。
- Workflow source の場所は `workflowSource('audit-run.js', import.meta.url)` で解決する。
- `stateDir` に由来する path を `node:fs` に直接渡さない（INV-2）。写しと入口は `H.writeSnap`・`H.writeLauncher`、契約ファイルは `H.writeContract` / `H.removeContract` / `readContract` を使う。`next` は `args` をファイルへ書かず、台帳の `L.pending.args` と JSON の出力で返す。
- CLI 引数や契約ファイルから来た値を兄弟スキル名と比較しない（INV-3(c)）。probe の答えからは `intent_id` で自分の台帳の意図を引く。

## 台帳

`openLedger(import.meta.url, stateDir)` の手がかりで `<stateDir>/audit/ledger.json` を読み書きする。共通の枠（api.md「台帳の共通の枠」）に次の固有の欄を足し、`load(validate)` の `validate` が形を照らす。

- `repo`・`targets`・`contexts`・`link`・`seeds`
- `phase`（`string | null`。`--phase` のラベル。値で分岐しない）・`phase_start`（`{ cycle, agents, events, reframes }`）・`phase_records`（`[{ phase, confirmed, unverifiable, groups, events }]`）・`round_start`
- `goal`: `{ version, text, items, criteria, constraints, decisions }`（`out/goal/goal.json` から取り込んだ写し。`checked_by`・`checked`・`problems` は持たない）
- `user_lenses`・`lenses`（標準観点 `S1` + 利用者の観点 + 計画の観点。振り返り観点 `R1〜R4` は持たない）
- `plan`・`plan_history`・`plan_defects`・`target_gaps`・`plan_round`・`plan_verdicts`・`plan_attempts`・`plan_skipped`・`defect_seq`
- `assets`（単位。status と問いの束では `units` として出力する。`retro` フラグは持たない）
- `full_review`
- `facts`・`static`（`--link` の静的検査の事実）
- `probe`: `{ pending_bundle: { id, stage_label, query_file, answer_file, intent_ids } | null, imported: [bundle_id], undecided: [{ id, key, kind, reason }], groups: [{ id, layer, root_cause, keys }], saturation: [{ cycle, confirmed, groups }], rounds: int }`
- `findings`・`groups`（`save` の `derive` で `board(L)` から同期する写し）
- `questions`・`answers`・`config`（`{ max_cycles, max_agents_total }`。`workers` は持たない）・`roles`・`run_records`

## CLI

`node audit-cli.mjs <command> --state <stateDir> ...`。出力は標準出力の 1 つの JSON。コマンドの振り分けは名前から関数への表で行う。

| コマンド | 引数 | 責務 |
|---|---|---|
| `init` | `--state`・`--target`（複数可・必須）・`--context`（複数可）・`--repo`・`--lenses`・`--roles`・`--seeds`・`--max-cycles`・`--max-agents-total`・`--phase`・`--link` | `readContract(stateDir, KIND.GOAL)` で `out/goal/goal.json` を読む。無い場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒む。対象・参照の実在を確認し、台帳・`out/audit/phase.json`・`out/audit/status-<label>.json` を書く |
| `reframe` | `--state`・`--phase`（必須）・`--target`（複数可・必須）・`--context`（複数可）・`--repo`・`--lenses`・`--link` | `out/goal/goal.json` を再読込して `init` と同じ受理条件を確認し、枠を差し替える。同じ段で `frame_sig`（`goal.version` + 利用者の観点 + `link`）が同じなら `kept: true` で読みを持ち越し、異なれば今の段の記録を `phase_records` へ退避して段を始め直す。`phase.json` を更新し、`status-<label>.json` を書き直す |
| `next` | `--state` | `init` と同じ条件で目標契約を照合し、現在の監査が使う目標の版との一致を確かめる。開いた呼び出しがあれば同じ `args` を返す。`probe.pending_bundle` があり、対応する `out/probe/answer-<id>.json` が存在すれば自動で取り込む。対象を読み直して持ち越しを同期し、`decide(L)` に従う: 停止なら `status-<label>.json` を書いて返す / Workflow の段（`plan`・`unit_verify`・`full_review`・`file`）なら呼び出しを開いて `args` を返す / 全体の段（`probe`）なら問いの束を `out/audit/probe-query-<id>.json` に書いて `{ step: 'probe', bundle_id, query_file, answer_file }` を返す |
| `ingest` | `--state`・`--call`・`--result` | `H.ingest` で呼び出しを閉じ、未提出の試行を数え、`status-<label>.json` を更新する |
| `import-probe` | `--state`・`--bundle`（任意。省けば `pending_bundle.id`） | `readContract(stateDir, KIND.PROBE_ANSWER, { file })` で probe の答えを読み、検証して `L.facts`・`L.probe` に取り込む |
| `claim` | `--state`・`--call`・`--worker`・`--wave`・`--model`・`--effort`・`--stage` | `H.claim` で担当を渡す。担当が尽きたら次波（`next_wave`）または `halt`（`stop`/`time`/`limit`/`rows`）を返す |
| `query` | `--state`・`--call`・`--worker`・`--task` | `H.query` で担当の入力を返す（`file` は拒否、`full_review` は目標と範囲のみ、`plan`/`unit_verify` はそれぞれの入力） |
| `principle` | `--state`・`--call`・`--worker`・`--name` | 計画の段の worker に、原則 `<name>` の本文を返し、読んだ記録を今の波の worker ごとに台帳へ残す。呼び出し・worker・段（`plan` だけ）・名前の型と実在を拒む（[原則の索引と観点の種（#333）](#原則の索引と観点の種333)） |
| `submit` | `--state`・`--call`・`--worker`・`--task`（`submit_cmd` の末尾に役が足す） | `H.submit` で担当の結果を照合して台帳へ取り込む（`plan`・`unit_verify`・`full_review`・`file`） |
| `answer` | `--state`・`--id`・`--text` | 計画の質問・`P<n>`（計画欠陥 / `target_gaps`）・上の層の指摘/群・検証不能・`attempts:<key>` への回答を受け、判断ログに 1 行書く。目標自体の修正（`goal`/`criteria`/`constraints`/`decisions`/`spec`）は受けない（`loom:goal` の責務） |
| `config` | `--state`・`--max-cycles`・`--max-agents-total` | 上限を更新し、判断ログに 1 行書く |
| `hint` | `--state`・`--text` | `H.addHint` でヒントを足す |
| `status` | `--state` | 今の段の status（`status-<label>.json` と同じ中身）を返す |

- 終了状態: 成功 0、拒否（`LedgerError`・引数誤り）2、lock 待ち切れ（`busy`）3、その他例外 1。
- 契約ファイル名: `status-<label>.json` の `<label>` は `L.phase || 'default'`（`^[a-z0-9_-]+$`。`--phase` が型に合わなければ init/reframe で拒む）。

## 次の 1 手と波

段の順は `plan` → `unit_verify` → `full_review` → `file` → `probe`（全体の段）。`retro` は持たない。

- `plan`: 観点の計画と欠陥の見直しのみ（目標の照合は行わない）。`PLAN_ROUNDS = 1`（2 巡）。
- `unit_verify`: 観点の閉じた問い（Q1〜Q3）の検証。
- `full_review`: 読む範囲の単位を観点に縛られずに目標だけで読む。`claim_kind` と `evidence_level`（1〜3）を付ける。
- `file`: 詰め合わせの単位を全ての観点で読む。`claim_kind` と `evidence_level`（1〜3）を付ける。
- `probe`: ファイルの段が完了した後に開いた意図があれば、問いの束を契約ファイルに書いて probe の本文を出して従う手を返す（Workflow の波には入れない）。

## 全体の段と probe の契約

意図の種類と生成規則（`board(L)`）は audit が持ち、意図の判定・確認・束ねの実行は probe が持つ（loom.md「スキル probe」）。

1. **名寄せの束を先に流す**: 開いた `alias` 意図がある間は、`alias` 意図だけの問いの束（`verify.mode: 'none'`、`group.enabled: false`）を書き出す。
2. **残りの束を流す**: `alias` が全て閉じた後に開いた意図（`subject`・`premise`・`finding`・`goal`）があれば、意図ごとの判定手引き・判定の閉集合・確かめる要否（`verify.mode`: `all` は全ての判定で確認必須、`sample` は `drop` 判定時のみ確認必須〔audit 側で HIGH 全件＋1/4 抜き取り済み〕、`none` は確認不要）・`same_location`・`omitted_ids`・`readable_files` を束ね、束ねる指定（`group.enabled: true`）を付けて 1 つの問いの束を書き出す。
3. **呼ぶ側を示す欄を置かない（INV-3(a)）**: 問いの束のスキーマに `caller`・`by` や呼ぶ側のスキル名を示す欄を置かない。
4. **答えの取り込み**: `out/probe/answer-<bundle_id>.json` を `readContract(stateDir, KIND.PROBE_ANSWER, { file })` で読み、各 `judgment` を `intent_id` で自分の台帳の意図に結び、判定事実・追加指摘・確認結果（`agree`/`disagree`/`unverifiable` と、あれば `claim_kind`・`evidence_level` の訂正）・`undecided`・`groups` を取り込む。取り込んだ後に `board(L)` を再評価して確定指摘・参考・検証不能を導出する。

## 根拠の 5 段階と主張の種類

loom.md「スキル audit」の pstack 知見の取り込み:

- **根拠の段（`evidence_level`）**: 閉集合 `1..5`（1: 言っただけ、2: 行を指した、3: 起きないことを手順で示した、4: 実行した、5: 動いている成果物で再現した）。audit は対象を実行しないため、`file`・`full_review`・probe の追加指摘で受理する上限は `1..3`（4・5 は拒否する）。`--link` の静的検査の事実は `claim_kind: 'doc_mismatch'`, `evidence_level: 2` とする。
- **主張の種類（`claim_kind`）**: 閉集合 `['doc_mismatch', 'behavior']`（`doc_mismatch`: 文書の食い違い、`behavior`: 振る舞いの主張）。読む役が付け、確認役（`confirm`）が確かめて必要なら訂正する。
- **未実証の開示（`unverified`）**: 確定した指摘のうち `claim_kind === 'behavior' && evidence_level < 4` のものに `unverified: true` を付け、`doc_mismatch`（段 2 以上）は `unverified: false` とする。`loom` は `unverified: true` の振る舞いの指摘を `verify` へ回して再現させる。

## 回答・設定・ヒント

- `answer --id <id> --text <text>`:
  - 計画の質問（`Q<n>`）・計画の欠陥（`P<n>`）・`target_gaps`（`P<n>`）: 利用者の回答を `L.goal.decisions` と制約 `A<n>` に足し、`P<n>` なら計画を 1 巡だけ追加する。
  - 上の層の指摘・群・検証不能の指摘: `L.answers` に記録して `needs_input` から進める。
  - `attempts:<key>`（`plan`・`unit_verify`）: 試行回数を 0 に戻す。
  - 受け付け後、`H.log({ kind: 'answer', decision: 'answer <id>', pointers: ['id:<answerId>'] })` を判断ログに書く。
- `config`: `--max-cycles`・`--max-agents-total` を更新し、`H.log({ kind: 'limit', ... })` を判断ログに書く。
- `hint`: `H.addHint(text)`。

**問いの推奨（#379）。** 計画の質問（`questions`）は `{ id, question, why_value_judgment, options, has_recommendation, recommendation, evidence, risk }`。推奨を持つなら `recommendation` は `options` のどれかと逐語で一致し、根拠を示せなければ `has_recommendation: false` と理由（CLI が `推奨なし（理由）` に包む。ledger の api.md「問いの推奨」）。コードが組む問い（`P<n>` の計画欠陥・受け皿の無い目標・上の層の指摘/群・検証不能）は `noAdvice` で理由を書く（上の層の判断と検証不能の受け入れは利用者の判断）。`attempts:*` は `advice`（落ちた理由を出来事で確かめて answer で試行を戻す）。status の `questions` は常に 4 欄を持つ。

## 原則の索引と観点の種（#333）

上位の判断は loom.md「スキル audit」の原則の 2 つの判断。pstack の poteto-mode は、原則を「いつ使うか」の索引で選び、当てはまる原則の本文を読んでから使う 2 段で渡す。audit は同じ形を計画役に渡す。静的なもの（原則の集合、索引、観点の種の写し、指摘の対の形）は scripts と契約が持ち、役は判断（どの原則が当てはまるか、それで判断がどう変わったか）だけを書く。

### 置き場と索引

- 原則は `plugins/loom/references/audit-principles/<名前>.md` の 1 原則 1 ファイル。名前は拡張子を除いたファイル名（小文字・数字・`-`）。先頭の front matter は `use_when`（いつ使うかの 1 行、120 字以内）だけで、本文は 6,000 字以内。原則を足すのはファイル 1 つで、コードもテストも変えない（形が合わないファイルは索引にも本文にも出ない）。
- 読み取りと索引は `scripts/principles.mjs`（import は `node:` の組み込みだけ。INV-1）。front matter の読み取りは loom の `doc-principles.mjs` と別の実装で、`use_when` の 1 行だけを読み、列 `[a, b]` と続き行の専用の拒否は持たない（兄弟のスキルどうしは import できない INV-1 のため。文法の正本を ledger の公開 API に寄せるのは別の変更で、2 か所の文法が離れることは限界）。plan の `query` が `principle_index`（`{ name, use_when }` の列）を渡す。テストは `LOOM_AUDIT_PRINCIPLES_DIR` で置き場を差し替える。

### 読んだ記録

役は原則の本文を `principle` コマンドだけで読む。コマンドは本文を返すと同時に、台帳の `pending.principle_reads[worker]` に名前を残す。記録は波が替わるときに空にする（前の波で読んだ原則で、計画をやり直す次の波が挙げることを許さない）。`principle` は `--wave` を取らず、記録は今の波の worker の行に入る（同じ呼び出しの前の波の役が遅れて呼ぶ抜けは、`submit` も同じ枠に乗るので残る。限界）。「読んだ」は「CLI が本文を出した」で、役が本文を理解したかは機械では確かめられない（限界）。

### 計画の観点の種

計画の観点は任意の `seeds`（`{ principle, changed }` の列）を持てる。`principle` は索引にある名前で、今の波の同じ worker が `principle` コマンドで読んだものに限る。`changed` はその原則を当てて観点の手順や目的がどう変わったかの 1 文。重複・未知のキー・空の `changed`・索引に無い名前・この波で読んでいない名前は、どれか 1 つでも当たれば計画の `submit` が拒む（`checkPlan` の `checkSeeds`）。`seeds` は観点の指紋（`lensSetVersion`）にも観点の検証の鍵（`unitKey`）にも入れない（観点の手順だけが同一性なので、原則だけが変わっても読みは持ち越し、検証の波も開かない。限界）。利用者の観点（`--lenses`）は `seeds` を持てず、`init`・`reframe` が拒む。

### ファイルの段の指摘

ファイルの段の観点には `principles`（種の名前の列）を渡す。指摘は任意の `principle` と `changed` の対を持てて、`principle` はその観点の `seeds` にある名前に限り、どちらか片方だけは拒む。全文レビューと probe の `added_findings` は対を書けない（原則を読む段ではない）。ファイルの段の役は原則の本文を読まない（名前だけを渡される）ので、指摘の `changed` は計画役が書いた対の文を当てる以外は自分の判断で、本文に照らした確かさは機械では確かめられない（限界）。「読んだ」の関門は計画役の読みに掛かる。拒むのは `findingFieldProblems`（`principleSeeds` が null なら対のキーを拒む）。

### 出力の対

指摘（`AUDIT_FINDING`）に任意の `principles`（`{ principle, changed }` の列）を足す。指摘が対を書けばその 1 件、書かなければ観点の `seeds` を写す（静的な写し）。名寄せした指摘は対を重複なく合わせる。無ければ空。

### 起動数

役は増えない。原則を読むのは CLI の呼びで、計画役と読む役の台数も変わらない（`principles.test.mjs`）。+0 体で、L1 の見積りの範囲に収まる。

### 形式検査

読んだ記録の状態機械（波ごとの記録、波の切替で空にする、受理の関門）を `tests/formal/loom-audit-principles/` の TLA+ に落とし、規則を 1 つずつ外した変異で落ちることを `make formal-loom-audit-principles`（`make check` に含む）と CI で確かめる。

### 限界

- 「読んだ」は CLI が本文を出した事実で、理解ではない。
- `changed` が本当に判断を変えたかは機械で確かめられない（形と非空だけ）。
- 利用者の観点（`--lenses`）は `seeds` を持てない（計画役の観点だけ）。
- 原則の本文の変更は `frame_sig` に入らず、読みの持ち越しを妨げない。

## 契約ファイルと ledger の変更

S3 の範囲で `ledger/scripts/contracts.mjs`（および `ledger/references/api.md`・`ledger/scripts/contracts.test.mjs`・`ledger/scripts/cli.test.mjs`・`ledger/scripts/test-harness.mjs`）に以下を登録・更新する。全ての object は閉じ、欄の名前に `/(^|_)(by|caller)(_|$)/` を含めない（INV-3(a)）。

| `KIND` | 置き場 | 概要 |
|---|---|---|
| `AUDIT_STATUS` | `out/audit/status-<label>.json` | 共通欄 + `phase`・`goal_version`・`units`・`context`・`coverage`・`skip`・`full_review`・`findings`（`verdict_counts`・`layer_counts`・`confirmed`・`unverifiable`。各指摘は任意の `principles`）・`references`・`groups`・`intents`・`undecided`・`phases`・`saturation`・`calibration`・`metrics` |
| `AUDIT_PHASE` | `out/audit/phase.json` | `{ schema: 1, phase, frame_sig, phase_start: { cycle, agents, events, reframes } }` |
| `PROBE_QUERY` | `out/audit/probe-query-<id>.json` | 問いの束（`schema`・`bundle_id`・`stage_label`・`group`・`units`・`facts`・`intents`） |
| `PROBE_ANSWER` | `out/probe/answer-<id>.json` | 答えの契約（`schema`・`bundle_id`・`judgments`・`undecided`・`groups`） |

## 移設元から除くもの

- `--goal-checked`・`checked_by`・目標ファイル群の直接入力・`framePathProblems`・`<goalmap>`・計画役の目標照合（S2 `goal` へ移設済み）
- `retro` 段・`RETRO_LENSES`（R1〜R4）・`retroAssets`・`retroTodo`・`retro_findings`・`events_not_in_retro`（S4 `retro` へ一本化）
- `global_judge`・`confirmer` の Workflow 起動と `INTENT_ROLE` / `INTENT_ROWS` / `config --workers` / `intent_attempts` / `bundle_caps`（S4 `probe` へ移設）
- `coverage-build` 向けの内部 export（`closeCall` 等は `ledger` へ移設済み）

## テストと完了の条件

1. `audit` の scripts に `checked_by`・`goal-checked`・探索グラフの試行/束機構・`retro` が無いこと。
2. 契約が無いか `unmet` が残る場合に `init` を拒むこと。Lean の照合済み版がない場合に `init`・`reframe`・`next` を拒み、Goal が未完了なら照合済み版が一致しても `reframe` を拒むこと。
3. 根拠の段（1〜3 受理、4〜5 拒否）と主張の種類（`doc_mismatch` / `behavior`、確認役の訂正、`unverified` の導出）がテストで通ること。
4. 問いの束（名寄せ先行 → 残り＋束ね）に呼ぶ側を示す欄が無いこと、fixture の `out/probe/answer-<id>.json` を取り込んで確定指摘・参考・検証不能・群・`undecided` を正しく導出できること。
5. `coverage-audit` の検査のテストのうち、目標の照合・振り返り・全体の段の役を除くものが `audit` のテストとして通ること。
6. `tests/loom-inv.test.mjs`（INV-1〜INV-3）・`tests/loom-copies.test.mjs`（`<wave-loop>`・`<ledger-checks>` の一致）・`make test`・`make portability`・`make check` が全て通ること。
7. `coverage-audit`・`coverage-build`・`coverage-search` を一切変更しないこと。
