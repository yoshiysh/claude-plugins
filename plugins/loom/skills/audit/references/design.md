# audit の詳細設計（S3）

loom の S3（Issue #278）の詳細設計。上位の判断は `docs/design/loom.md`（以下 loom.md）の「スキル audit」「スキル probe」「台帳の置き場と契約ファイル」「Workflow source の写し」が正本で、この文書はそれを覆さない。ledger の API・契約ファイルの照合器・不変条件の検査は ledger の `references/api.md`（以下 api.md）が正本。

## 目次

- [ファイル構成](#ファイル構成)
- [台帳](#台帳)
- [CLI](#cli)
- [次の 1 手と波](#次の-1-手と波)
- [観点の束（`--lenses`）](#観点の束--lenses)
- [文書の観点](#文書の観点)
- [呼び出しの記録](#呼び出しの記録)
- [全体の段と probe の契約](#全体の段と-probe-の契約)
- [根拠の 5 段階と主張の種類](#根拠の-5-段階と主張の種類)
- [回答・設定・ヒント](#回答設定ヒント)
- [原則の索引と観点の種（#333）](#原則の索引と観点の種333)
- [段の手（P2c）](#段の手p2c)
- [契約ファイルと ledger の変更](#契約ファイルと-ledger-の変更)
- [移設元から除くもの](#移設元から除くもの)
- [要求の数量と適用条件の比較](#要求の数量と適用条件の比較)
- [静的グラフの A/B ベンチマークと限界（#542）](#静的グラフの-ab-ベンチマークと限界542)
- [テストと完了の条件](#テストと完了の条件)

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。goal 契約の受理条件を満たさないときは goal の本文を先に ledger の CLI の `body` で出して従うこと、手順（`init`/`reframe`/`next`/`ingest`/probe の本文を出して従うこと）、Workflow 呼び出し、止まったとき、出力、役とモデル |
| `references/design.md` | この文書 |
| `references/doc-lenses.json` | 文書（要求文書・仕様書）を監査する固定の観点の束（[文書の観点](#文書の観点)） |
| `audit-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'audit-run'`）。`// <checks>` 区間（`<ledger-checks>` の正本写し・根拠と主張の閉集合・計画と観点検証と束ねの照合）、役の手引き（`plan`・`unit_verify`・`full_review`・`file` の 4 段のみ）、`promptFor`、`rowsOk`、`<wave-loop>` の正本写し |
| `scripts/roles.json` | `planner`・`unit_verifier`・`full_reviewer`・`file_reader` の 4 役のみ（`global_judge`・`confirmer` は S4 `probe` へ移る） |
| `scripts/audit-core.mjs` | 台帳を読み書きしない処理: `<checks>` の読み込み（`C`）、単位分割・持ち越し・`checkFileResult`・`factsOf`・`staticFacts`・`board`（意図生成と確定の規則）・`deriveFindings`・`sameLocationPairs`・`fullReviewScope`・`decide`・`buildProbeQuery`・`applyProbeAnswer`・`statusOf`・`traceOf`・`ledgerProblems` |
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
- `lens_rules`（`{ layers, text } | null`。`--lenses` の束の規則。`validate` が形を照らす。[観点の束](#観点の束--lenses)）
- `plan`・`plan_history`・`plan_defects`・`target_gaps`・`plan_round`・`plan_verdicts`・`plan_attempts`・`plan_skipped`・`defect_seq`
- `assets`（単位。status と問いの束では `units` として出力する。`retro` フラグは持たない）。読んだ単位の `read` は `lens_version`・`frame_version`・`context`（`[id, hash]` の列）・`hints`（文字列の列）を持ち、`validate` が `frames` に保存した読みも含めて形を照らす（[観点の束](#観点の束--lenses)の読み直しの規則が読む。id だけの `context` を持つ前の版の台帳は拒む）
- `full_review`
- `facts`・`static`（静的な事実。`--link` の検査と、グラフの静的リード）
- `graph_enabled`（`--graph`）・`graph`（`{ status: ok | partial | fallback | disabled, error, skipped_files, unindexed_files, neighbors, leads_by_path }`。`neighbors` が `null` なら `context` を絞らない）
- `probe`: `{ pending_bundle: { id, stage_label, query_file, answer_file, intent_ids } | null, imported: [bundle_id], undecided: [{ id, key, kind, reason }], groups: [{ id, layer, root_cause, keys }], saturation: [{ cycle, confirmed, groups }], rounds: int }`
- `findings`・`groups`（`save` の `derive` で `board(L)` から同期する写し）
- `questions`・`answers`・`config`（`{ max_cycles, max_agents_total }`。`workers` は持たない）・`roles`・`run_records`
- `traces`（閉じた呼び出しごとの記録。開いた呼び出しの分は `pending.trace`。[呼び出しの記録](#呼び出しの記録)）

## CLI

`node audit-cli.mjs <command> ...`。`candidates` 以外は `--state <stateDir>` を取る。出力は標準出力の 1 つの JSON。コマンドの振り分けは名前から関数への表で行う。

| コマンド | 引数 | 責務 |
|---|---|---|
| `candidates` | `--target`（複数可・必須。`.md` と、`crates/audit-graph/src/extract/code/mod.rs` の `EXTRACTORS` に登録した抽出器の拡張子）・`--previous`（複数可） | 台帳も目標も使わず、`crates/audit-graph`（`ir` / `extract` / `analyze` と CLI の入口 `main.rs`）で比較の候補だけを返す（読み方は `SKILL.md` の「比較候補だけを調べる」）。code fence の判定は ledger の `fenceMask` で行い、行ごとの印を渡す。release バイナリがソースより新しければ `cargo` を呼ばず直接実行する（`CARGO_TARGET_DIR` に対応）。`crates/prd-graph`（`draft` が本文を解析して作った事実 JSON を入力に取る）とは責務を分け、無状態スナップショットから統一 IR を構築する |
| `init` | `--state`・`--target`（複数可・必須）・`--context`（複数可）・`--repo`・`--lenses`・`--roles`・`--seeds`・`--max-cycles`・`--max-agents-total`・`--phase`・`--link`・`--stage-hand`（[段の手](#段の手p2c)）・`--graph`（`on`/`off`、既定 `on`） | `readContract(stateDir, KIND.GOAL)` で `out/goal/goal.json` を読む。無い場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒む。対象・参照の実在を確認し、台帳・`out/audit/phase.json`・`out/audit/status-<label>.json` を書く |
| `reframe` | `--state`・`--phase`（必須）・`--target`（複数可・必須）・`--context`（複数可）・`--repo`・`--lenses`・`--link`・`--stage-hand`（[段の手](#段の手p2c)）・`--graph`（`on`/`off`） | 開いた呼び出し（`pending`）があれば何も変えずに拒む（`next` が返す同じ `args` で Workflow を流し、`ingest` で閉じてから流し直す）。`out/goal/goal.json` を再読込して `init` と同じ受理条件を確認し、枠を差し替える。同じ段で `frame_sig`（`goal.version` + 利用者の観点 + 束の規則 + `link`。`--stage-hand` があれば `stage_hand.frame` も足す）が同じなら `kept: true` で読みを持ち越し、異なれば今の段の記録を `phase_records` へ退避して段を始め直す（段の手では、前の段・手の枠を `frames[<phase>]` に保存し、新しい段・手の保存した枠の指紋が一致すれば[枠](#段の手p2c)の規則で引き継ぐ）。`phase.json` を更新し、`status-<label>.json` を書き直す |
| `next` | `--state` | 開いた呼び出しがあれば、目標の版や対象の実在を照合する前に、台帳を変えず同じ `args` を返す（照合で拒むと、呼び出し中に目標や対象が変わったときに閉じられない）。Workflow の結果を失った後に流し直しても、記録済みの波を最後まで辿って `ingest` で閉じられる。開いた呼び出しが無ければ `init` と同じ条件で目標契約を照合し、現在の監査が使う目標の版との一致を確かめる。`probe.pending_bundle` があり、対応する `out/probe/answer-<id>.json` が存在すれば自動で取り込む。対象を読み直して持ち越しを同期し、`decide(L)` に従う: 停止なら `status-<label>.json` を書いて返す / Workflow の段（`plan`・`unit_verify`・`full_review`・`file`）なら呼び出しを開いて `args` を返す（`call_id`・`attempt`・`hand` を添える。開いた呼び出しを返し直すときも同じ値。[呼び出しの記録](#呼び出しの記録)） / 全体の段（`probe`）なら問いの束を `out/audit/probe-query-<id>.json` に書いて `{ step: 'probe', bundle_id, query_file, answer_file }` を返す |
| `ingest` | `--state`・`--call`・`--result` | 結果の callId と各波の起動記録（役・モデル・effort・段・成否の有無）を台帳と同じロックの中で照合する。欠落・重複・不一致があれば呼び出しを開いたまま拒む。`H.ingest` で呼び出しを閉じ、未提出の試行を数え、`status-<label>.json` を更新する |
| `import-probe` | `--state`・`--bundle`（任意。省けば `pending_bundle.id`） | `readContract(stateDir, KIND.PROBE_ANSWER, { file })` で probe の答えを読み、検証して `L.facts`・`L.probe` に取り込む |
| `claim` | `--state`・`--call`・`--worker`・`--wave`・`--model`・`--effort`・`--stage` | `H.claim` で担当を渡す。前の波の行には、担当を渡さずに記録済みの直後の波（`next_wave`）を返す。担当が尽きたら次波（`next_wave`）または `halt`（`stop`/`time`/`limit`/`rows`）を返す |
| `query` | `--state`・`--call`・`--worker`・`--task` | `H.query` で担当の入力を返す（`file` は拒否、`full_review` は目標と範囲と、あれば束の規則 `rules`、`plan`/`unit_verify` はそれぞれの入力） |
| `principle` | `--state`・`--call`・`--worker`・`--name` | 計画の段の worker に、原則 `<name>` の本文を返し、読んだ記録を今の波の worker ごとに台帳へ残す。呼び出し・worker・段（`plan` だけ）・名前の型と実在を拒む（[原則の索引と観点の種（#333）](#原則の索引と観点の種333)） |
| `submit` | `--state`・`--call`・`--worker`・`--task`（`submit_cmd` の末尾に役が足す） | `H.submit` で担当の結果を照合して台帳へ取り込む（`plan`・`unit_verify`・`full_review`・`file`） |
| `answer` | `--state`・`--id`・`--text` | 計画の質問・`P<n>`（計画欠陥 / `target_gaps`）・上の層の指摘/群・検証不能・`attempts:<key>` への回答を受け、判断ログに 1 行書く。目標自体の修正（`goal`/`criteria`/`constraints`/`decisions`/`spec`）は受けない（`loom:goal` の責務） |
| `config` | `--state`・`--max-cycles`・`--max-agents-total` | 上限を更新し、判断ログに 1 行書く |
| `hint` | `--state`・`--text` | `H.addHint` でヒントを足す |
| `status` | `--state` | 今の段の status（`status-<label>.json` と同じ中身）を返す |
| `trace` | `--state` | 書かずに、呼び出しの記録を返す（[呼び出しの記録](#呼び出しの記録)） |
| `write-findings` | `--state`・`--stage`・`--run`・`--entry`・`--round`・`--hand` | 段の手の台帳で、`next` が `complete` で止まった後でだけ流す（それ以外は何も書かずに拒む）。確認で残った指摘を、合格を止める指摘（段の記録 `AUDIT_FINDINGS`）と follow-up（`AUDIT_FOLLOWUPS`）に振り分けて書く（[段の手](#段の手p2c)） |

- 終了状態: 成功 0、拒否（`LedgerError`・引数誤り）2、lock 待ち切れ（`busy`）3、その他例外 1。
- 契約ファイル名: `status-<label>.json` の `<label>` は `L.phase || 'default'`（`^[a-z0-9_-]+$`。`--phase` が型に合わなければ init/reframe で拒む）。

## 次の 1 手と波

段の順は `plan` → `unit_verify` → `full_review` → `file` → `probe`（全体の段）。`retro` は持たない。

- `plan`: 観点の計画と欠陥の見直しのみ（目標の照合は行わない）。`PLAN_ROUNDS = 1`（2 巡）。
- `unit_verify`: 観点の閉じた問い（Q1〜Q3）の検証。
- `full_review`: 読む範囲の単位を観点に縛られずに目標だけで読む。`claim_kind` と `evidence_level`（1〜3）を付ける。
- `file`: 詰め合わせの単位を全ての観点で読む。`claim_kind` と `evidence_level`（1〜3）を付ける。担当は参照の単位（`context`）を照らす先として読めるので、詰める大きさは、線から、残りの単位に渡す `context` の和集合の合計を引いた残り（どう束ねても、担当の読む量が線を超えない。残りが単位 1 つに満たなくても 1 単位ずつは詰め、線を超える単位は今の扱いのまま 1 つで渡す）。グラフの使い方は次のとおり（`--graph on`。既定）。
  - `context` の絞り込み（`contextUnitsFor`）: 単位ごとに、`crates/audit-graph` の無向 1〜2 hop の近傍（`structure.file_neighbors`）のファイルへ絞る。同じファイルの他の単位、goal の本文、解析器が関連を知らないファイル（未対応の拡張子と、索引した定義の無いもの）、段の手での単位の層の照らす先（`basis_rel`）は、近傍でなくても残す。近傍に当たる `context` が 0 件のとき、対象の単位自身が解析器の知らないファイルのとき、解析が失敗したときは、全量を渡す。
  - 静的リード（`graphLeadsFromScan`）: アンカー切れ・数値齟齬・境界条件の相違と、`certainty` が `fact` の循環依存（定義の間の閉路だけ。ファイルの間の閉路は渡さない）・境界違反・KISS は、`L.static`（`probe` の照合意図）と `file` 段の `hints` の両方へ渡す。`lead` の循環依存・境界違反と、DRY・SSoT・YAGNI・層間孤立・要求の重複候補は `hints` だけへ渡す（誤検出が混じり、静的な事実への keep は確認役を通らずに確定するため）。事実は対象の単位に当たる最初の位置を起点にし、相手側の位置（`context` の単位も含む）を `locations` に入れる。id は主張と、各位置の path・名前・本文の hash から作る（アンカー切れの相手側は、リンク先のファイルの全単位）。事実が変われば、開いた問いの束は捨てて出し直す（`setStatic`）。
  - 開示: 解析の失敗は `graph_fallback`、未対応の拡張子は `graph_partial` として `events` に残す（エラーや 0 件を問題なしとしない）。
- 試行の数え方: 役が担当を取らずに返った起動も、取ったまま提出しなかった起動と同じに試行へ足す（`closeWave`）。`plan`・`unit_verify` で全ての役が返らないときと、`file` で提出が 1 つも無いときに、取られなかった担当は試行に足さず、`fail_streak` が数える（同じ呼び出しの前の波が進んでいれば、その 1 波は数えず、次の呼び出しから数える）。`file` で他の役が提出した波の、取らずに返らなかった役の単位も試行に足さず読み直す。提出のたびに残りの単位が減るか試行が増えるので、起動数は単位の数で決まる範囲で止まる。
- 計画の試行の停止: 試行は計画を受け入れるたびに 0 に戻す（初回の落ちが再計画の上限を食わない）。計画役の落ち（照合の落ちと、提出の無い起動）が `MAX_ATTEMPTS` に達したら、計画を立てる必要があるとき（`--lenses` が無い）か、計画が既にある（再計画）ときは `needs_input`（`attempts:plan`。`answer` で試行を戻す）。初回の計画で `--lenses` があるときだけは止めずに `plan_skipped` を立てて読み進める（呼ぶ側の観点だけで読める）。再計画で止めないと、落ちた計画役が 1 呼び出しの中で次の波として起こし直され、計画役の返り値はあるので `fail_streak` も進まず、止めるのが `max_agents_total` だけになる。
- `probe`: ファイルの段が完了した後に開いた意図があれば、問いの束を契約ファイルに書いて probe の本文を出して従う手を返す（Workflow の波には入れない）。

## 呼び出しの記録

呼び出しの費用を、呼ぶ側（loom の手、連携先の集計）が時刻や人数から推さずに結べるよう、手 → 呼び出し → 起動を既存の識別で結んだ記録を `trace` で返す（#597）。金額の計算と、実行面の外の利用量（proxy）との照合は呼ぶ側の責務で、audit は単独でも同じ記録を返す。

| 識別 | 値 | 元 |
|---|---|---|
| 手 `hand` | `{ owner, run_id, attempt }` か null | 呼び出しを開いた時の親の参照（`readParentRef`）。持ち主が audit 以外の生きた run のときだけ値を持つ。親の参照に試行が無ければ `attempt: null`（手を不明のまま残し、近い時刻の開始の行で補わない） |
| 呼び出し `attempt` | `link` が `child` なら `childAttempt(<手の attempt>, <call_id>)`、ほかは `call_id` | 式の正本は ledger の `childAttempt`（`ledger/scripts/api.mjs`。`audit-core.mjs` の `openTrace` が呼ぶ）。run の記録の呼び出しの枠の行（claim・submit・ingest）の `attempt` も同じ関数で作る。`call_id` は台帳の中で重ならない（同じ stateDir の `init` は拒まれる） |
| 起動 `id` | `<call_id>:<波>:<role>-<worker>` | 起動の記録（`L.agents`）の `call_id`・`wave`・`label`。同じ役・同じモデルの再起動も、同じ波に同時に起動した役も別の id になる |

- **親との結び付き `link`。** 呼び出しを開いた時の親の参照で決まる。
  - `child`: 持ち主が audit 以外の、終わっていない run を指す。`hand` を持つ。
  - `standalone`: 参照が無い、指す run が終わっている、または audit 自身の run を指す。`hand` は null。
  - `unreadable`: 参照か、その先の run の記録を読めない。親の有無が分からないので `hand` は null。
- **開く・閉じる。** `next` が呼び出しを開いた時に、手・呼び出しの試行・時刻・`phase`・`stage`・版（`goal`: 目標の版、`frame`: `stage_hand.frame`、`target`: 対象の単位の id と hash の指紋）を `pending.trace` に置き、`ingest` が締めた後に `traces` へ移す。閉じていない呼び出し（実行中か中断）は `state: open` で現れる。
- **担当の出入り。** 起動ごと（波・worker）に担当ごとの claim・受理・拒みの回数を数える。担当の終わりは `accepted`・`rejected`・`unsubmitted`（取ったが提出が無い）・`not_claimed`（取らずに返った）・`lost`（取らないまま起動が返らなかった）・`open`。出来事は種類ごとの数だけを持つ。
- **再試行 `retry`。** 同じ手・`phase`・段の同じ担当が後の起動に割り当てられ（claim したかは問わない）、直前の起動での終わりが `rejected`・`unsubmitted`・`not_claimed`・`lost` のどれかなら、`{ of: 直前の起動の id, reason: その終わり }` を付ける。拒まれた提出は、同じ起動が claim し直さずに直した結果を submit し直すので、`retry` にならず、その起動の拒みの回数に残る。
- **消費。** 実測は呼び出しごとの `tokens`（Workflow の `budget.spent()` の差）だけで、取り込んだ実行（`covers: ingested_execution`）の分。起動には割らず `usage: null` にする。`totals.tokens_known` は実測のある呼び出しだけを 1 度ずつ足し、実測の無い呼び出しは 0 にせず `calls_without_tokens`、欠けのある呼び出しは `calls_partial` に分ける。
- **消費の欠け `unknown`。**
  - `not_reported`: 実行面が消費を返さない。
  - `open`: 呼び出しが閉じていない。
  - `earlier_execution`: 流し直した Workflow が前の波を claim した。前の実行の消費は結果に無い。
  - `unmatched_claims`: 閉じた呼び出しに、提出で閉じる前に同じ担当が取り直された claim がある。前の実行の消費が欠けている可能性がある。同じ実行の中の取り直しとは区別できないので、欠けのある側に分ける。
- **持たないもの。** 本文・引用・出来事の文・path・結果のファイルの場所。担当は段と id の指紋で表す。
- **限界。**
  - 流し直しを検出できるのは、前の波が claim されたとき（`earlier_execution`）と、提出で閉じていない claim が取り直されたとき（`unmatched_claims`）だけ。今の波が呼び出しの最初の波のままで、前の実行が何も claim しなかった、claim した分を全て提出し終えていた、または提出が拒まれて止まった場合は見分けられず、`unknown` は空のまま前の実行の消費が欠ける。空の `unknown` は欠けが無い保証ではない。
  - 中断と実行中は見分けない（どちらも `open`）。
  - `tokens` は実行面の `budget.spent()` の差をそのまま持ち、単位（出力・cache の内訳を含むか）を audit は確かめていない。内訳と金額は呼ぶ側が実行面の記録から決める。
  - 全体の段（probe）の呼び出しは probe の台帳の記録で、この記録に入らない。run の記録では、同じ手の子の行として同じ式の `attempt` を持つ。audit と probe はそれぞれの台帳で `C1` から採番するので、同じ手の下では `attempt` が重なり得て、この鍵だけでは呼び出しを特定できない。呼び出しの枠の行は `stage` で区別する: audit は `plan`・`unit_verify`・`full_review`・`file`、audit の問いの束で動く probe は `exam`・`judge`。
  - 担当の再試行は担当の id で結び、本文の版では分けない。対象の本文が変わった後の読みも前の起動の再試行として結ぶ（呼び出しの `versions.target` が違う）。

## 観点の束（`--lenses`）

`--lenses` のファイルは `{ lenses: [{ id, name, procedure }], rules?: { layers, text } }` の 1 つの形。観点の配列だけの旧い形は `init`・`reframe` が拒む。`lenses: []` と `rules` だけの束も受ける。

- `rules.layers`: `LAYER_IDS` の空でない、重複の無い部分集合。指摘に付けてよい層。
- `rules.text`: 空でない文字列。束の全ての読み手に共通の規則（層の付け方、指摘しないもの）。
- 台帳は `lens_rules`（`{ layers, text } | null`）に持つ。`init` と、`--lenses` を渡した `reframe` が差し替え、`--lenses` を省いた `reframe` は観点と一緒に保つ。`frame_sig` と観点の指紋（`lensSetVersion`）に入れるので、規則が変われば段を始め直し、単位を読み直す。

**規則と context の配り方。** 規則は束の全ての読み手に届ける。読み手ごとに届く経路が違う。

| 読み手 | 届くもの |
|---|---|
| ファイルの段の担当（`claim` の task） | `rules`（規則か段の手があるときだけ）と `context`（参照の単位の `{ id, path, file, start, end }` の列） |
| 全文レビュー（`query` の inputs） | `rules`（規則か段の手があるときだけ）。`context` は今までどおり `units` に `context: true` で入る |
| probe（問いの束の判定手引き） | 使える層を並べた手引き（`added_findings` の要素と群の文）に、読み手に渡す `rules.text` を束の共通の規則として足す。段の手では、`finding`・`confirm` の文にも使える層の一覧だけを足す（層を持たない指摘の層は、この 2 つの判定で決まる）。`PROBE_QUERY` のスキーマは変えない（手引きの文は audit の持ち物） |

読み手に渡す `rules` は `rulesFor` の 1 か所で組む。段の手の無い台帳では `lens_rules` そのもの。段の手の台帳では `layers` を使える層（下）にし、`text` の末尾に使える層を言う文を足す（束の規則が無ければその文だけ）。全文レビューと probe には手の単位の層で「この手で付けてよい層は…だけ」、ファイルの段の担当には単位ごとの層で「この単位に付けてよい層は…だけ」と書く。束の文は層を名前で挙げうるので、文を書き換えずに、使える層を言う文で上書きする。台帳の `lens_rules` と `frame_sig` は束のまま保つ（対象が変わっても計画を保つ）。

単位の読みは、観点の指紋（`read.lens_version` = `lensSetVersion`）と、担当に渡した `context` の単位の `[id, hash]`（`read.context`）とグラフのヒントの指紋（`read.hints`）に依る（#598）。規則はその単位の担当に渡す形で入れ、段の手では手の使える層も入れる。手の使える層を入れるのは、問いの束の手引きがその層で組まれていて、変われば読み直しと一緒に開いた束を捨てるため。グラフを同期した後に `rereadStale`（判定は `readStale`）が、次のどれかに当たる読みだけを未読に戻す。

- 観点の指紋が変わった（手の使える層が変われば全ての単位、単位の規則だけが変わればその単位）。
- 読んだ時に渡した `context` の単位の中身が変わったか、消えた（読みの指摘はその本文を引きうる）。
- 今渡す `context` に、読んだ時に無かった単位が加わった（`--graph off`、近傍の増加、フォールバック）。減っただけなら読みを持ち越す。
- どれかの `context` の中身が読んだ時から変わり（`read.frame_version` が今の段の単位の版と違う）、かつ今渡すヒントに読んだ時に無かったものがある。ヒントだけの変化では読み直さない。対象を直すたびに、同じ値を共有する単位の DRY のヒントが変わり、多くの単位を読み直すことになるため。

`--graph off` では全ての単位に全ての `context` を渡すので、どの `context` が変わっても全ての単位を読み直す。グラフで絞ったときは、変わった `context` を渡していない単位の読みを持ち越す（渡す入力が同じ読みを流し直さない）。全文レビューの `sig` には規則と全ての `context` の hash を入れ、どの `context` が変わっても読み直す（グラフの候補に依らない経路）。全文レビューを開き直したときは、開いた問いの束を捨てる（単位の読みが残っても、新しい全文レビューの指摘を問いに入れるため）。

**使える層の静的な検査。** 指摘の `layer` は `lens_rules.layers`（無ければ `LAYER_IDS`）に限る（`usableLayers`）。段の手の台帳では、そのうち `targets_rel` に対象のファイルがある層だけに限る。照らす先（`basis_rel`）にだけある層は対象の文を引けず、提出の照合（[段の手](#段の手p2c)の受け付け）が必ず拒むので、候補にも出さない。照らす先を対象に昇格させない。手の使える層が空になる組は、`init`・`reframe` が読む役を起こす前に `blocked`（`input`）で拒み、台帳を変えない。使える層は今の `stage_hand` から毎回導くので、`reframe` で対象が変われば提出の照合も手引きも従い、手の使える層が変われば読んだ単位の全てと全文レビューを、単位の規則だけが変わればその単位を読み直す（観点の指紋と全文レビューの `sig` に入れる）。

ファイルの段では、使える層をさらに担当のファイルを対象に持つ層に絞る（`unitLayers`。`claim` の `rules` と `submit` の照合に同じ集合を使う）。提出は担当のファイルを層の対象と照らすので、ほかのファイルの層と、本文が `context` の単位にしかならない goal は必ず拒まれるため。全文レビューと probe は goal の本文やほかの単位を位置に指せるので、手の単位のままにする。単位の集合が空になっても、止めず読み飛ばさない。`layers: []` と、findings を書かず気づきを `references` に書き、`answer` に `found` を使わない旨を渡す（`guarantees`・`premises` は後段の照合に要る）。

- ファイルの段と全文レビューの `submit` は、外れた指摘を拒む（読み手が直して出し直す）。
- probe の答えは層を理由に拒まない。probe は答えを出し直す経路を持たず、拒むと `next` が同じ答えを取り込もうとして落ち続ける。代わりに、使える層の外の値を使わない。
  - 指摘（`added_findings` を含む）が自分の層を持てば、その層だけで決める。判定の `layer`・`confirm.layer` に下りるのは、指摘の層が無い（`--link` とグラフの静的な指摘）ときだけ。層が外なら層を決めず、確定にも検証不能にもせず参照に理由「使える層の外（…）」で開示する（層を書いていないときの「義務または層が未指定」と分ける）。判定の層が使える層でも、指摘の外の層をそれに置き換えない（置き換えると、上の層の判定のような別の層で確定しうる）。置き換えなかったことは参照の理由に残す。
  - 群の層が外なら、その群は取り込まずに出来事（`group_dropped`）に残し、鍵は束ねない扱いにする（群の問いは出し直さない）。上の層の判定には使える層の群だけが効く。群の形は `<checks>` の `checkGroups` が今までどおり照らす。
  - 層が使える層の外であることだけを理由に確定しなかった指摘の鍵は、群か `unassigned` に在ってもよい（確定を数える probe のコードは使える層で絞らない）。形を照らした後に群から除き、除いて空になった群は落とす。落とした群は出来事に残さない（指摘は参照に出る）。ほかの実在しない鍵・重複・元から空の群は拒む。
  - probe は束の中の意図からしか群の鍵を作らないので、前から確定していて持ち越した指摘があれば、答えの群は今回新しく確定した鍵だけで照らす。その群は全体を束ねていないので採用せず（`groups`・`saturation`・`grouped_sig` を変えない）、新しい確定が 1 件以上あれば、次の `next` が全ての確定の鍵を `group.keys` に明示した群の束を開く（無ければ、前の群がそのまま全体を束ねているので開かない）。
  - `rules` の無い run も同じで、層が使える層の外なら使わず、その指摘を参照に回す。

## 文書の観点

`references/doc-lenses.json` は、文書（要求文書・仕様書）を監査する固定の観点の束。旧 prd-spec の監査役 implementer・grounding・cross-doc の指示と、その契約（着手できるかの表・監査役の共通節・観点の守備範囲）から、観点の見るもの・見ないもの・判定の手順を移した。全てを移してはいない。落としたものと理由:
- 指摘の行き先と直し方を決める欄（旧の route・direction・blocking・origin・action・item_id）: 決定 7 で `AUDIT_FINDING` に足さない。行き先は audit の層（`layer`）と loom の差し戻しが決める。層の付け方は束の規則 `rules.text` に移した。
- 旧の作業場所（W）の path・指摘のファイルの形・`checked_items`・機械の検査（`doc_check`）との分担の表: audit は台帳と submit の照合で網羅を数え、機械の検査は draft が持つ（`rules.text` は機械で判定するものを指摘しないとだけ書く）。
- 旧の段番号と役の名前（writer・resolver・surveyor）に依る文: 新しい形に直すか落とした。

| id | name | 見るもの |
|---|---|---|
| `D1` | `implementer` | 1 項目の中: 着手できるか、項目自身の目的に対する過不足、曖昧さ、外の事情で変わる結果の境界と上限（仕様書だけ） |
| `D2` | `grounding` | 1 文の根拠: 根拠が実在し支えているか、捏造・出所の偽装・未決の断定・入力への違反 |
| `D3` | `cross-doc` | 項目の間: 矛盾・重複・用語の揺れ・上位の範囲・紐付けの意味と検証方法・必須の欠け・宣言漏れ・不変条件の欠けと破れ（仕様書だけ） |

- `name` は doc-principles の front matter の `readers`（`audit:implementer` など）と名前で対応する。`procedure` は自己完結に書き、原則の名前は出典として末尾に添えるだけ（ファイルの段の読み手は原則の本文を読めない）。
- `rules.layers` は 方針・要求・実装（使わない層は文に書かず `rules.layers` だけで外す。`rules.text` は probe の手引きにも足されるため）。`rules.text` が層の付け方（方針: 依頼の読み違い、要求: 前提・決定・流れの誤り、実装: 本文の書き方の誤り）と、指摘しないもの（機械で判定するもの、開いている TBD と保持規則）を持つ。
- 文書をまたぐ食い違いは、ファイルの段の読み手が気づいた側の単位の前提（`premises`）として書き、probe の `subject`・`premise` の意図が照合する。全文書の同時読みは全文レビュー（`full_reviewer`）が受け持つ。引用は担当の単位からだけ。

**排他を観点の「見ないもの」だけに置く理由。** 1 つの欠陥を 1 つの観点だけが出すための排他は、各観点の `procedure` の「見ないもの（どの観点が持つか）」だけが持ち、別の排他の表を作らない。読み手が受け取るのは観点の `procedure` だけなので、別の表は読み手に届かない。届かない表を正本にすると、表と `procedure` の 2 か所が離れる。

**限界。**
- 出典と doc-principles の `readers` は一致しない（`doc-structure`・`req-writing` は `D3` の出典だが `readers` に `audit:cross-doc` が無い。`doc-structure` は `D1` の出典でもあるが `audit:implementer` も無い）。`readers` は原則を読む役の索引で、ファイルの段の読み手は原則の本文を読まないので変えていない。
- 計画役が足す観点と標準観点 `S1` は排他の外で、全体を見る。同じ欠陥が文書の観点と重ねて出うる（probe の `finding` の意図と名寄せの指摘のまとめ方が受ける）。
- 観点ごとのモデルの差は付けない（`roles.json` の役のモデルで読む）。文書の品質への影響は fixture では測れない。

## 全体の段と probe の契約

意図の種類と生成規則（`board(L)`）は audit が持ち、意図の判定・確認・束ねの実行は probe が持つ（loom.md「スキル probe」）。

1. **名寄せの束を先に流す**: 開いた `alias` 意図がある間は、`alias` 意図だけの問いの束（`verify.mode: 'none'`、`group.enabled: false`）を書き出す。
2. **残りの束を流す**: `alias` が全て閉じた後に開いた意図（`subject`・`premise`・`finding`・`goal`）があれば、意図ごとの判定手引き・判定の閉集合・確かめる要否（`verify.mode`: `all` は全ての判定で確認必須、`sample` は `drop` 判定時のみ確認必須〔audit 側で HIGH 全件＋1/4 抜き取り済み〕、`none` は確認不要）・`same_location`・`omitted_ids`・`readable_files` を束ね、束ねる指定（`group.enabled: true`）を付けて 1 つの問いの束を書き出す。
3. **呼ぶ側を示す欄を置かない（INV-3(a)）**: 問いの束のスキーマに `caller`・`by` や呼ぶ側のスキル名を示す欄を置かない。
4. **答えの取り込み**: `out/probe/answer-<bundle_id>.json` を `readContract(stateDir, KIND.PROBE_ANSWER, { file })` で読み、各 `judgment` を `intent_id` で自分の台帳の意図に結び、判定事実・追加指摘・確認結果（`agree`/`disagree`/`unverifiable` と、あれば `claim_kind`・`evidence_level` の訂正）・`undecided`・`groups` を取り込む。取り込んだ後に `board(L)` を再評価して確定指摘・参考・検証不能を導出する。

## 根拠の 5 段階と主張の種類

loom.md「スキル audit」の pstack 知見の取り込み:

- **根拠の段（`evidence_level`）**: 閉集合 `1..5`（1: 言っただけ、2: 行を指した、3: 起きないことを手順で示した、4: 実行した、5: 動いている成果物で再現した）。audit は対象を実行しないため、`file`・`full_review`・probe の追加指摘で受理する上限は `1..3`（4・5 は拒否する）。静的な事実（`--link` の検査とグラフの静的リード）は `claim_kind: 'doc_mismatch'`, `evidence_level: 2` とする。
- **主張の種類（`claim_kind`）**: 閉集合 `['doc_mismatch', 'behavior']`（`doc_mismatch`: 文書の食い違い、`behavior`: 振る舞いの主張）。読む役が付け、確認役（`confirm`）が確かめて必要なら訂正する。
- **未実証の開示（`unverified`）**: 確定した指摘のうち `claim_kind === 'behavior' && evidence_level < 4` のものに `unverified: true` を付け、`doc_mismatch`（段 2 以上）は `unverified: false` とする。`loom` は `unverified: true` の振る舞いの指摘を `verify` へ回して再現させる。

## 回答・設定・ヒント

- `answer --id <id> --text <text>`:
  - 計画の質問（`Q<n>`）・計画の欠陥（`P<n>`）・`target_gaps`（`P<n>`）: 利用者の回答を `L.goal.decisions` と制約 `A<n>` に足し、`P<n>` なら計画を 1 巡だけ追加する。
  - 上の層の指摘・群・検証不能の指摘: `L.answers` に記録して `needs_input` から進める。
  - `attempts:<key>`（`plan`・`unit_verify`）: 試行回数を 0 に戻す（`attempts:plan` は初回の計画と再計画の両方の停止に使う）。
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

## 段の手（P2c）

全体の決定は `docs/design/loom-playbook.md` の「共通の段」。loom の段 driver が手 2・4 の LLM の手に載せる `audit: { phase, stage_hand }` を `--phase`・`--stage-hand` で受ける。`stage_hand` の値（層ごとの照らす先 `basis` と対象 `targets`、goal の本文の名前 `goal_text_rel`、枠 `frame`、`runnable`、任意の `shared`・`goal_rows`）は不透明な data として運び、段や層の名前で分岐しない。`--stage-hand` の無い台帳（単体の呼び出し）は、下の全てを通らない。

- **入り。** `basis`・`targets` の path を repo からの相対にして `basis_rel`・`targets_rel` を作り、読めなければ `blocked`（`input`）。goal の本文は、照合済みの goal の契約の文字列値を深さ優先で改行でつないだもの（`goalText`）で、stateDir を fs で読まない。
- **読む役。** 照らす先のファイルを context として読ませ（対象と重ねない）、goal の本文は `goal_text_rel` の名前の context の単位にする。`file`・`full_review` の prompt の末尾に「照らす先の文（段の手）」の節を足す。文書の不一致の指摘に `basis: { path, quote }` を付けてよく、`basis.quote` だけは context から引ける。path は指摘の層の照らす先に限る。
- **対象でも照らす先でもあるファイル（`shared`）。** 呼び手が path の配列で示したときだけ、その対象の単位を context としても渡す。path の重なりからは推さないので、`shared` の無い手の動きは変わらない。ファイルの段では、担当が受け持つ単位をその担当の context から除く。全文レビューでは、読む範囲に入った単位を重ねず、入らなかった単位だけを context として渡す。
- **受け付け。** 対象の文は `targets_rel`（`--layer-files` の代わり）で、照らす先の文は `basis_rel` で、どちらも `layerQuoteProblem` の 1 つで照らす（ファイルの段・全文レビュー・probe の足した指摘）。層の照らす先・対象が空なら照合を呼ばずに問題とする。対象の無い層は使える層から外し、ファイルの段では担当のファイルを対象に持つ層だけを候補に出す（[使える層の静的な検査](#観点の束--lenses)）。付けた basis が合わなければ提出ごと拒み、付けない指摘は受け付ける。basis は事実と probe の問いの facts に写し、AUDIT_STATUS には写さない。
- **必要性（`need`）。** 読む役（`file`・`full_review`）は basis を付けた指摘に `need` を付け、無ければ提出ごと拒む。`counterexample` は対象の文が照らす先の文に反する場合を示す指摘、`proposal` は照らす先の文が求めていないことを足す・改める提案。どちらも引用は同じく照らすので、2 つを分けるのはこの印だけで、印は格下げにだけ使う（`counterexample` でも照合の外れは段の記録に入らない）。`need` は事実にだけ写し、probe の問いと答えの契約（閉じた形）には写さない。probe の足した指摘は `need` を持たず、`counterexample` と同じに扱う（probe は 2 つの文が食い違うものだけを足す）。
- **probe。** facts に basis がある指摘は、2 つの文が本当に食い違うかで判じさせる。`finding` は食い違わなければ drop にする。`confirm` は前の判定に合わせ、keep と足した指摘への confirm は食い違わなければ disagree、drop への confirm は食い違うときだけ disagree にする。足す指摘に任意の `basis` と照らす先の一覧を渡す。`need` が `proposal` の事実は問いの facts に basis を写さない（照らす先の文に反しない提案を、食い違わないとして drop させない）。
- **decide。** 上の層・検証不能の `needs_input` を出さない（follow-up にする。層 goal の合格を止める指摘は loom の driver が返す）。
- **`write-findings` の振り分け。**

  | 指摘 | 行き先（follow-up の class） |
  |---|---|
  | 検証不能（`unverifiable`） | `undetermined`（`unverifiable`） |
  | basis があり `need` が `proposal`（振る舞いでも、引用の照合より先に分ける） | `proposal` |
  | 振る舞い、`runnable` | `awaiting_repro`（verify の段の再現が読む） |
  | 振る舞い、`runnable` でない | `no_runnable` |
  | 文書の不一致、basis が無いか層の照らす先が空 | `no_basis` |
  | 文書の不一致、対象か照らす先の引用が合わない | `quote_mismatch` |
  | 文書の不一致、両方が合う反例で、全ての決定の単位の決定を同じ版・同じ文で逆にする（R4） | `reopen_refused` |
  | 文書の不一致、両方が合う反例、上のどれでもない | 段の記録 |

  提案は実証の対象（再現を待つ項と段の記録）と混ぜない。振る舞いの提案を `awaiting_repro` にすると、verify の段の再現が積んで段の記録に昇格させうるため。書き出し全体を失敗させない。follow-up の記録を先に、段の記録を後に書く（段の記録の前に落ちれば、loom の driver が記録の無い手として止める）。
- **反例の写像（#437）。** 両方が合う反例は、原要求（`obligation`）・層・対象の path と文・観測した箇所（`locations` の単位と文）・照らす先の path と文の組に、probe の群（`groups`。同じ原因と判じた鍵の集まり）の id を足した鍵で 1 つに束ねる（言い回しだけ違う同じ反例を重ねない。重さは束ねた中で最も重いもの）。同じ文の組でも別の群の反例は別に残し、群に入らない反例は主張の文（`norm`）が同じときだけ束ねる。返り値の `mapped` に原要求・反例（対象の path と文、照らす先の文）・影響する事項・束ねた鍵を返す。影響する事項は、親の run（`readParentRef` の先の `readRun`）の `tracked` で、要求の id が原要求の事項と、その子孫・それらに依る事項（推移的）。版に依らないので、`reopen.state` が `no_versions`・`frame_mismatch` でも返す。記録が無い・読めない・事項を記録していない（`absent`・`unreadable`・`untracked`）ときは空。段の記録（`AUDIT_FINDINGS`）の形は変えない。
- **開き直しの規則 R4。** 全体の決定は `docs/design/loom-playbook.md` の「拒む規則」の R4。audit は記録を読むだけで、`reopen` の行を書かない（事項の状態を動かすのは loom）。この手の版は、親の run の、同じ段・周で `refs` に `hand:<手>` と `llm:` で始まる `subkind:` を持つ最後の `start` の行の `versions`（`basis`・`target`・`check`）で、その `basis|check` が `stage_hand.frame` と同じときだけ使う。決定の単位は原要求の事項とその子孫のうち、解決した事項と子の無い事項（分解しただけの親は子から決まるので数えない。証拠を持たない分解の行を単位にすると、どの文でも新しい証拠に見えて R4 が素通りになる）。依る事項は比べない（原要求の事項を開き直せば T9 で失効するので、依る事項の証拠で新しい反例を退けない）。解決した単位について、照らす先の文を証拠の `quote`（`at` は `basis.path`）にした開き直しの根拠を ledger の `reopenGroundOf` に聞く（比べ方の正本は ledger の [拒む行](../../ledger/references/api.md#未解決事項の行)）。新しい証拠も版の変化も無い単位を `mapped[].refused` に挙げる。全ての単位がそうであるときだけ `reopen_refused` にし、退けた理由（事項の id・run・版）を follow-up の項の `refused` に書いて loom の報告で開示する。未解決の単位か根拠のある単位が 1 つでもあれば段の記録に書く（子 A を同じ文で決めていても、未解決の子 B や別の文で決めた子 B への新しい反例は捨てない）。決定の単位が 0 件（原要求に結び付く事項が無い）なら、逆にする決定が無いので `checked` でも退けず段の記録に書く。`checked` は版を照らせたことだけを表す。親の参照が無い・読めない（`LedgerError`）、事項を記録していない（`tracked` が null）、この手の `start` の行が無いか `frame` と合わないときは R4 を当てず、今までどおり段の記録に書き、返り値の `reopen.state`（`absent`・`unreadable`・`untracked`・`no_versions`・`frame_mismatch`、当てたら `checked`）で開示する。
- **枠。** 枠の指紋（`frame_sig`）に `stage_hand.frame`（照らす先と検査条件の版）を足す（段の手でない呼び出しでは鍵を置かない）。`reframe` で段が変わるとき、前の段・手の計画（計画・観点・規則・欠陥・回答・goal の写し）を `frames[<phase>]` に写し、新しい段・手の写しの指紋（sig）が一致すれば引き継ぐ。手 2 と手 4 を交互に流しても、版が同じ間は観点を計画し直さず、観点の検証も流し直さない。写しには実行の状態も入れ、次の条件で引き継ぐ。sig が違えば何も引き継がない。

  | 引き継ぐもの | 条件 |
  |---|---|
  | 計画 | 対象の単位の集合 `[id, hash, 単位の版]`（単位の版は観点の指紋と全ての `context` の hash）が保存時と同じなら、閉じていない計画も引き継ぐ。違えば閉じた計画だけを引き継ぎ、閉じていなければ計画し直す |
  | 段の予算・周・計画の試行・probe の状態・判定の段の印（`phase_start.cycle`） | 対象の単位の集合が保存時と同じ。違えば対象を直した版の変更として、新しい予算と周で始める |
  | 単位の状態・読み・試行 | 単位の `hash` が保存時と同じ。読みの無い単位（試行上限の開示など）は、単位の版（観点の指紋と全ての `context` の hash）も同じ。戻した読みは `rereadStale` が上の規則で照らす |
  | 全文レビューの状態・試行 | 全文レビューの `sig` が保存時と同じ |
  | 環境の失敗の停止（`blocked`・`failure`）と連続数（`fail_streak`） | 常に。次の `next` が、失われた単位と全文レビューを開き直す。ほかの停止は引き継がず、`next` が判定し直す |

  戻った後に読むのは、引き継げなかった単位（依る入力が変わった読みを含む）と、保存時に未読だった単位。試行上限で開示した単位は、環境の失敗で失われたものを除いて読み直さない。
- **goal の判定の書き出し（`goal_rows`）。** `stage_hand` に `goal_rows: true` がある手だけ、`write-findings` が段の記録に `goal`（形は ledger の [指摘の契約](../../ledger/references/api.md#指摘の契約)）を書き、問いの案内・判定の有効さ・`reframe` での問い直し・層 goal の指摘の扱いを変える。変える中身と理由は loom の [判定の出どころ](../../loom/references/design.md#判定の出どころ) が正本。値は `true` だけを受け、印の無い手と、段の手でない呼び出しでは何も変わらない。
- **限界。** 層 analysis は照らす先が無いので、その文書の不一致は全て `no_basis` で合格を止めない。反例か提案かは読む役の `need` の判断で、機械では確かめない（引用の照合では分かれない）。印を誤って `counterexample` にした提案は段の記録に入る。R4 の比べ方は、事項の証拠の `at` が repo からの相対の path（`path.posix.normalize` した形）で、`basis.path` と同じ形であることを前提にする。言い換えか別の反例かは probe の群の判断に依り、機械では確かめない。同じ文の組で同じ原因の群に入った別の違反は 1 つに束なり、群に入らない言い換えは主張の文が違えば別に残る。R4 では、照らす先の別の文を引いて言い換えた同じ問いは新しい証拠に数え、退けない。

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

## 要求の数量と適用条件の比較

- 共通の 4 文字や識別子に加え、本文と対応表から得た要求→仕様の参照を比較する。期間の単位と値が双方とも一種類で、値が整数なら、1 日を 24 時間、1 週を 7 日として小さい単位に換算する。月・年、複合期間、小数、範囲外の整数は換算しない。「1時間30分」のように異なる単位の期間が、空白・強調の記号と、「と」「+」「および」「及び」のどれか一つまでだけを挟んで並ぶものと、「1時間半」のように単位の直後に「半」が付くもの（「半額」「半分」などの語は除く。「半」は単位の組に数えない）を複合期間とする。前の期間に続く部分は、「一時間三十分」のように九十九までの漢数字でも読む（「十分な」「十分に」は除く）。複合期間に使う単位の組が双方で違えば、その構成要素の値は比べず、単独で書いた値だけを同じ単位どうしで比べる。片側にその単位の単独の値が無ければ、その単位は比べない（「1時間30分」や「1時間半」と「80分」の食い違いは拾わない）。こうして残った同じ単位どうしの比較で、値が食い違っても候補を出さないのは、食い違う値が双方とも全て、相手が別の単位や複合期間の合計で述べた長さと等しいときだけ。そうでない値が一つでもあれば、同じ長さの無関係な期間と見分けられないので候補を出す。そのため、無関係な値の組が混じりうる。月・年や小数を含む期間の長さは求めない。双方の複合期間の単位の組が同じなら構成要素の値も比べるので、書き分けだけでも候補が出うる。そのとき「2時間半」と「2時間」のような「半」の有無だけの違いは拾わない。暦日と経過時間の違いは読み手が確認する。
- 「一週間」「二時間」のような一桁の漢数字と週間・時間の組も扱う。「一」は、直前の漢字が期間の前によく来る字（「約」「大」など）でなければ、「単一時間」のような語の一部とみなして読まない。一覧に無い字の後の期間は読み落とす。「二」〜「九」は、直前が漢数字か「数」「何」「第」のときだけ読まない。行か句読点の区切りの先頭（箇条書き・番号・見出し・強調の記号と項目 ID は飛ばす）に「旧版は」と明記した箇所は、次の区切りまで数量比較から除く。「（旧版は…）」や取り消し線、表の中の注記は、同じ区切りに現行の値が続くことがあるので除かない。原文は変えない。
- 同量で、各項目・節から読み取った数量が 1 回だけで、その単位（「7日間」の「間」と「1時間半」の「半」も含む）の直後に比較語があれば、以上、以下・以内、未満、超・超過の 4 区分で比べる。違う区分は境界条件の照合を probe に渡す。課金と免除のように別の動作を記す場合があり、矛盾とは決めない。
- 別文書の要求で数量が一致し、識別子か 2 種以上の 4 文字列を共有した組は近傍に加え、重複のヒントだけを渡す。DRY のヒントも判定には使わず、関数名の例示は 4 件までと残件数に絞る。

## 静的グラフの A/B ベンチマークと限界（#542）

非公開データに依存しない固定合成リポジトリ（文書＋Rust/TS/Python 多言語コード、9 種の注入欠陥＋ドメイン別参照文書）で、`node scripts/benchmark-audit-graph.mjs` と `tests/audit-graph-benchmark.test.mjs` により `--graph off` と `--graph on` の A/B 比較と `candidates` の検出再現率と、変更後の流し直しの手ごとの量を再現できる。

- **再現計測（固定合成ベンチマーク）**: 実測値は `node scripts/benchmark-audit-graph.mjs` の出力を正本とし、ここへ写さない。テストが固定するのは次の事実。
  - `candidates`: 注入 9 種（数値齟齬・アンカー切れ・N-hop 更新漏れ・DRY・SSoT・KISS・YAGNI・循環依存・層間孤立）を、検出箇所と注入箇所の完全一致で全件検出する。
  - `audit` 本番統合（`--graph off` vs `--graph on`）: 両者とも全単位の読みが受理され、`on` では単位ごとに列挙する参照（`context`）の延べの単位数・バイト数が減り、`file` 段の `hints` と `probe` の静的照合意図が増える。
  - 延べの減少は token の削減を示さない。この fixture では全単位が 1 担当に束ねられ、近傍に参照が無い単位へは全参照を渡すので、担当が読む参照の和集合（出力の `claimContextBytes`）は `on` でも減らない。
- **変更後の流し直し（#598）**: 出力の `changes` は、1 回目の監査の後に参照・対象を 1 つずつ変えて流し直したときの、手（`plan`・`unit_verify`・`full_review`・`file`・`probe`）ごとと全体の起動・担当・入力と出力のバイト・再試行・時間と、入力が同じ単位の受理済みの読みと一致した担当（`duplicateTasks`）を返す。入力のバイトは、担当が読む本文の範囲と task・問いの JSON で、参照は 1 回の claim で 1 度だけ数える。テストが固定するのは次の事実。
  - `off` は全ての単位に全ての参照を渡すので、参照のどれが変わっても全ての単位を読み直し、重複の担当は無い。
  - `on` は変わった参照を 1 回目に渡した単位だけを読み直し、重複の担当は無い。どの単位の近傍にも無い参照の変更で読み直すのは、近傍に参照が無く全参照を受け取る単位だけ。全文レビューは両方で読み直す。
  - 対象を 1 つ変えた流し直しはその単位だけを読み直し、何も変えない流し直しは何も起動しない。
  - 実モデルは呼ばないので、`usage` の消費は実行面の記録の無い呼び出しの数だけを返し、cache と金額は `null`（未測定）。実モデルでの測定は通常のテストに入れない。
- **静的解析の限界（`audit-graph` が機械的に決められない範囲）**:
  - **言い換え・意味的矛盾**: 同じ概念を異なる語彙や言い回しで書いた矛盾、要件の意図の解釈違いは機械抽出だけでは拾えない（LLM の `file`・`full_review`・`probe` の責務）。
  - **動的解決・マクロ展開**: 動的 import / `require` による依存、リフレクション、Rust マクロ展開後の定義、`.md` でも `EXTRACTORS` 登録の拡張子でもないファイルは静的グラフに含まれない。
  - **呼び出しの過大近似**: `call` は呼び先の単純名が一致する全ての定義に張り、型や trait の動的ディスパッチは解決しない。無関係な同名の定義との辺も混じる。
  - **候補ゼロ・エラーの扱い**: 静的解析の 0 件や解析エラー・部分解析（`graph_fallback`・`graph_partial`）は「問題なし」の根拠にせず、台帳と出来事に開示し、対象ファイル自体は全件読む。

## テストと完了の条件

1. `audit` の scripts に `checked_by`・`goal-checked`・探索グラフの試行/束機構・`retro` が無いこと。
2. 契約が無いか `unmet` が残る場合に `init` を拒むこと。Lean の照合済み版がない場合に `init`・`reframe` と、開いた呼び出しが無いときの `next` を拒み、Goal が未完了なら照合済み版が一致しても `reframe` を拒むこと。
3. 根拠の段（1〜3 受理、4〜5 拒否）と主張の種類（`doc_mismatch` / `behavior`、確認役の訂正、`unverified` の導出）がテストで通ること。
4. 問いの束（名寄せ先行 → 残り＋束ね）に呼ぶ側を示す欄が無いこと、fixture の `out/probe/answer-<id>.json` を取り込んで確定指摘・参考・検証不能・群・`undecided` を正しく導出できること。
5. `coverage-audit` の検査のテストのうち、目標の照合・振り返り・全体の段の役を除くものが `audit` のテストとして通ること。
6. `tests/loom-inv.test.mjs`（INV-1〜INV-3）・`tests/loom-copies.test.mjs`（`<wave-loop>`・`<ledger-checks>` の一致）・`make test`・`make portability`・`make check` が全て通ること。
7. `coverage-audit`・`coverage-build`・`coverage-search` を一切変更しないこと。
