# audit の詳細設計（S3）

loom の S3（Issue #278）の詳細設計。上位の判断は `docs/design/loom.md`（以下 loom.md）の「スキル audit」「スキル probe」「台帳の置き場と契約ファイル」「Workflow source の写し」が正本で、この文書はそれを覆さない。ledger の API・契約ファイルの照合器・不変条件の検査は ledger の `references/api.md`（以下 api.md）が正本。

## 目次

- [ファイル構成](#ファイル構成)
- [台帳](#台帳)
- [CLI](#cli)
- [次の 1 手と波](#次の-1-手と波)
- [観点の束（`--lenses`）](#観点の束--lenses)
- [文書の観点](#文書の観点)
- [全体の段と probe の契約](#全体の段と-probe-の契約)
- [根拠の 5 段階と主張の種類](#根拠の-5-段階と主張の種類)
- [回答・設定・ヒント](#回答設定ヒント)
- [原則の索引と観点の種（#333）](#原則の索引と観点の種333)
- [段の流れ（P2）](#段の流れp2)
- [契約ファイルと ledger の変更](#契約ファイルと-ledger-の変更)
- [移設元から除くもの](#移設元から除くもの)
- [テストと完了の条件](#テストと完了の条件)

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。goal 契約の受理条件を満たさないときは goal の本文を先に ledger の CLI の `body` で出して従うこと、手順（`init`/`reframe`/`next`/`ingest`/probe の本文を出して従うこと）、Workflow 呼び出し、止まったとき、出力、役とモデル |
| `references/design.md` | この文書 |
| `references/doc-lenses.json` | 文書（要求文書・仕様書）を監査する固定の観点の束（[文書の観点](#文書の観点)） |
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
- `layer_targets`（`[{ layer, ref }] | null`）・`stage`・`loom_call`（段の流れだけ。[段の流れ（P2）](#段の流れp2)）
- `phase`（`string | null`。`--phase` のラベル。値で分岐しない）・`phase_start`（`{ cycle, agents, events, reframes }`）・`phase_records`（`[{ phase, confirmed, unverifiable, groups, events }]`）・`round_start`
- `goal`: `{ version, text, items, criteria, constraints, decisions }`（`out/goal/goal.json` から取り込んだ写し。`checked_by`・`checked`・`problems` は持たない）
- `user_lenses`・`lenses`（標準観点 `S1` + 利用者の観点 + 計画の観点。振り返り観点 `R1〜R4` は持たない）
- `lens_rules`（`{ layers, text } | null`。`--lenses` の束の規則。`validate` が形を照らす。[観点の束](#観点の束--lenses)）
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
| `init` | `--state`・`--target`（複数可・必須。段の流れでは代わりに `--layer-target`・`--stage`・`--loom-call`）・`--context`（複数可）・`--repo`・`--lenses`・`--roles`・`--seeds`・`--max-cycles`・`--max-agents-total`・`--phase`・`--link` | `readContract(stateDir, KIND.GOAL)` で `out/goal/goal.json` を読む。無い場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒む。対象・参照の実在を確認し、台帳・`out/audit/phase.json`・`out/audit/status-<label>.json` を書く |
| `reframe` | `--state`・`--phase`（必須）・`--target`（複数可・必須。段の流れでは `init` と同じく代わりの 3 つ）・`--context`（複数可）・`--repo`・`--lenses`・`--link` | `out/goal/goal.json` を再読込して `init` と同じ受理条件を確認し、枠を差し替える。同じ段で `frame_sig`（`goal.version` + 利用者の観点 + 束の規則 + `link`）が同じなら `kept: true` で読みを持ち越し、異なれば今の段の記録を `phase_records` へ退避して段を始め直す。`phase.json` を更新し、`status-<label>.json` を書き直す |
| `next` | `--state` | `init` と同じ条件で目標契約を照合し、現在の監査が使う目標の版との一致を確かめる。開いた呼び出しがあれば同じ `args` を返す。`probe.pending_bundle` があり、対応する `out/probe/answer-<id>.json` が存在すれば自動で取り込む。対象を読み直して持ち越しを同期し、`decide(L)` に従う: 停止なら `status-<label>.json` を書いて返す / Workflow の段（`plan`・`unit_verify`・`full_review`・`file`）なら呼び出しを開いて `args` を返す / 全体の段（`probe`）なら問いの束を `out/audit/probe-query-<id>.json` に書いて `{ step: 'probe', bundle_id, query_file, answer_file }` を返す |
| `ingest` | `--state`・`--call`・`--result` | `H.ingest` で呼び出しを閉じ、未提出の試行を数え、`status-<label>.json` を更新する |
| `import-probe` | `--state`・`--bundle`（任意。省けば `pending_bundle.id`） | `readContract(stateDir, KIND.PROBE_ANSWER, { file })` で probe の答えを読み、検証して `L.facts`・`L.probe` に取り込む |
| `claim` | `--state`・`--call`・`--worker`・`--wave`・`--model`・`--effort`・`--stage` | `H.claim` で担当を渡す。担当が尽きたら次波（`next_wave`）または `halt`（`stop`/`time`/`limit`/`rows`）を返す |
| `query` | `--state`・`--call`・`--worker`・`--task` | `H.query` で担当の入力を返す（`file` は拒否、`full_review` は目標と範囲と、あれば束の規則 `rules`、`plan`/`unit_verify` はそれぞれの入力） |
| `principle` | `--state`・`--call`・`--worker`・`--name` | 計画の段の worker に、原則 `<name>` の本文を返し、読んだ記録を今の波の worker ごとに台帳へ残す。呼び出し・worker・段（`plan` だけ）・名前の型と実在を拒む（[原則の索引と観点の種（#333）](#原則の索引と観点の種333)） |
| `record` | `--state`・`--phase`・`--stage`・`--loom-call`（全て必須） | 段の流れだけ。その phase の `complete` の status を ledger の `classifyFindings` で分け、`required` だけを指摘の記録に書く（[段の流れ（P2）](#段の流れp2)） |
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
- `file`: 詰め合わせの単位を全ての観点で読む。`claim_kind` と `evidence_level`（1〜3）を付ける。担当は参照の単位（`context`）を照らす先として読めるので、詰める大きさは線から `context` の合計を引いた残り（残りが単位 1 つに満たなくても 1 単位ずつは詰め、線を超える単位は今の扱いのまま 1 つで渡す）。
- 計画の試行の停止: 試行は計画を受け入れるたびに 0 に戻す（初回の落ちが再計画の上限を食わない）。計画役の提出の落ちが `MAX_ATTEMPTS` に達したら、計画を立てる必要があるとき（`--lenses` が無い）か、計画が既にある（再計画）ときは `needs_input`（`attempts:plan`。`answer` で試行を戻す）。初回の計画で `--lenses` があるときだけは止めずに `plan_skipped` を立てて読み進める（呼ぶ側の観点だけで読める）。再計画で止めないと、落ちた計画役が 1 呼び出しの中で次の波として起こし直され、計画役の返り値はあるので `fail_streak` も進まず、止めるのが `max_agents_total` だけになる。
- `probe`: ファイルの段が完了した後に開いた意図があれば、問いの束を契約ファイルに書いて probe の本文を出して従う手を返す（Workflow の波には入れない）。

## 観点の束（`--lenses`）

`--lenses` のファイルは `{ lenses: [{ id, name, procedure }], rules?: { layers, text } }` の 1 つの形。観点の配列だけの旧い形は `init`・`reframe` が拒む。`lenses: []` と `rules` だけの束も受ける。

- `rules.layers`: `AUDIT_LAYERS` の空でない、重複の無い部分集合。指摘に付けてよい層。
- `rules.text`: 空でない文字列。束の全ての読み手に共通の規則（層の付け方、指摘しないもの）。
- 台帳は `lens_rules`（`{ layers, text } | null`）に持つ。`init` と、`--lenses` を渡した `reframe` が差し替え、`--lenses` を省いた `reframe` は観点と一緒に保つ。`frame_sig` と観点の指紋（`lensSetVersion`）に入れるので、規則が変われば段を始め直し、単位を読み直す。

**規則と context の配り方。** 規則は束の全ての読み手に届ける。読み手ごとに届く経路が違う。

| 読み手 | 届くもの |
|---|---|
| ファイルの段の担当（`claim` の task） | `rules`（規則があるときだけ）と `context`（参照の単位の `{ id, path, file, start, end }` の列） |
| 全文レビュー（`query` の inputs） | `rules`（規則があるときだけ）。`context` は今までどおり `units` に `context: true` で入る |
| probe（問いの束の判定手引き） | 使える層を並べた手引き（`added_findings` の要素と群の文）に、`rules.text` を束の共通の規則として足す。`PROBE_QUERY` のスキーマは変えない（手引きの文は audit の持ち物） |

単位の読みの版（`read.lens_version`）は、観点の指紋に `context` の単位の hash を足したもの（`readVersion`）。`context` か規則が変われば対象の単位を読み直す。全文レビューの `sig` にも規則と `context` の hash を入れる。

**使える層の静的な検査。** 指摘の `layer` は `lens_rules.layers`（無ければ `AUDIT_LAYERS`）に限る（`usableLayers`）。

- ファイルの段と全文レビューの `submit` は、外れた指摘を拒む（読み手が直して出し直す）。
- probe の答えは層を理由に拒まない。probe は答えを出し直す経路を持たず、拒むと `next` が同じ答えを取り込もうとして落ち続ける。代わりに、使える層の外の値を使わない。
  - 指摘（`added_findings` を含む）が自分の層を持てば、その層だけで決める。判定の `layer`・`confirm.layer` に下りるのは、指摘の層が無い（`--link` の静的な指摘）ときだけ。層が外なら層を決めず、確定にも検証不能にもせず参照に理由「使える層の外（…）」で開示する（層を書いていないときの「義務または層が未指定」と分ける）。判定の層が使える層でも、指摘の外の層をそれに置き換えない（置き換えると、上の層の判定のような別の層で確定しうる）。置き換えなかったことは参照の理由に残す。
  - 群の層が外なら、その群は取り込まずに出来事（`group_dropped`）に残し、鍵は束ねない扱いにする（群の問いは出し直さない）。上の層の判定には使える層の群だけが効く。群の形は `<checks>` の `checkGroups` が今までどおり照らす。
  - `rules` の無い run も同じで、層が `AUDIT_LAYERS` の外なら使わない。S8 の前は、`added_findings` の層が `AUDIT_LAYERS` の外なら答え全体を拒んでいた（判定の層は照らさずに受けていた）。今はどちらも拒まず、その指摘を参照に回す。

## 文書の観点

`references/doc-lenses.json` は、文書（要求文書・仕様書）を監査する固定の観点の束。旧 prd-spec の監査役 implementer・grounding・cross-doc の指示と、その契約（着手できるかの表・監査役の共通節・観点の守備範囲）から、観点の見るもの・見ないもの・判定の手順を移した。全てを移してはいない。落としたものと理由:
- 指摘の行き先と直し方を決める欄（旧の route・direction・blocking・origin・action・item_id）: 決定 7 で `AUDIT_FINDING` に足さない。行き先は audit の層（`layer`）と loom の差し戻しが決める。層の付け方は束の規則 `rules.text` に移した。
- 旧の作業場所（W）の path・指摘のファイルの形・`checked_items`・機械の検査（`doc_check`）との分担の表: audit は台帳と submit の照合で網羅を数え、機械の検査は draft が持つ（`rules.text` は機械で判定するものを指摘しないとだけ書く）。
- 旧の段番号と役の名前（writer・resolver・surveyor）に依る文: 新しい形に直すか落とした。

| id | name | 見るもの |
|---|---|---|
| `D1` | `implementer` | 1 項目の中: 着手できるか、項目自身の目的に対する過不足、曖昧さ |
| `D2` | `grounding` | 1 文の根拠: 根拠が実在し支えているか、捏造・出所の偽装・未決の断定・入力への違反 |
| `D3` | `cross-doc` | 項目の間: 矛盾・重複・用語の揺れ・上位の範囲・紐付けの意味と検証方法・必須の欠け・宣言漏れ |

- `name` は doc-principles の front matter の `readers`（`audit:implementer` など）と名前で対応する。`procedure` は自己完結に書き、原則の名前は出典として末尾に添えるだけ（ファイルの段の読み手は原則の本文を読めない）。
- `rules.layers` は 方針・要求・実装（使わない層は文に書かず `rules.layers` だけで外す。`rules.text` は probe の手引きにも足されるため）。`rules.text` が層の付け方（方針: 依頼の読み違い、要求: 前提・決定・流れの誤り、実装: 本文の書き方の誤り）と、指摘しないもの（機械で判定するもの、開いている TBD と保持規則）を持つ。
- 文書をまたぐ食い違いは、ファイルの段の読み手が気づいた側の単位の前提（`premises`）として書き、probe の `subject`・`premise` の意図が照合する。全文書の同時読みは全文レビュー（`full_reviewer`）が受け持つ。引用は担当の単位からだけ。

**排他を観点の「見ないもの」だけに置く理由。** 1 つの欠陥を 1 つの観点だけが出すための排他は、各観点の `procedure` の「見ないもの（どの観点が持つか）」だけが持ち、別の排他の表を作らない。読み手が受け取るのは観点の `procedure` だけなので、別の表は読み手に届かない。届かない表を正本にすると、表と `procedure` の 2 か所が離れる。

**限界。**
- 出典と doc-principles の `readers` は一致しない（`doc-structure`・`req-writing` は `D3` の出典だが `readers` に `audit:cross-doc` が無い）。`readers` は原則を読む役の索引で、ファイルの段の読み手は原則の本文を読まないので変えていない。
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

- **根拠の段（`evidence_level`）**: 閉集合 `1..5`（1: 言っただけ、2: 行を指した、3: 起きないことを手順で示した、4: 実行した、5: 動いている成果物で再現した）。audit は対象を実行しないため、`file`・`full_review`・probe の追加指摘で受理する上限は `1..3`（4・5 は拒否する）。`--link` の静的検査の事実は `claim_kind: 'doc_mismatch'`, `evidence_level: 2` とする。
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

## 段の流れ（P2）

全体の決定は docs/design/loom-p2-stage-driver.md（「3 つの規則」の 3・「verify と audit の CLI に足す引数」・「audit の record」）。ここは audit の変更だけを書く。mode の流れ（`--target`・`--context`）は P7 まで残り、引数を渡さなければ今のまま動く。

- **引数。** `init`・`reframe` は `--stage <段>`・`--loom-call <id>`・`--layer-target <層>=<表記>`（繰り返し）を一緒に受ける。`--target`・`--context` と、`--lenses` の `rules` とは一緒に受けない（拒む）。層は `LAYER_IDS`、1 つの表記は 1 つの層にだけ置ける（記録の層を表記から導くため）。台帳は phase によらず 1 つで、無ければ `init`、あれば `reframe` を呼ぶのは呼ぶ側（loom の driver）。
- **表記と対象。** 全ての表記を解いた本文を検査の対象にし（参照の単位は無い）、単位の `path` は表記そのものにする。引用は今の ingest と同じ所で、表記を解いた本文の写しに `quoteProblem` で照らすので、確定の指摘の `paths` は受けた表記のまま返る。`next` のたびに解き直し、解けなければ `blocked`（`input`）、`init`・`reframe` では拒む。

  | 表記 | 解き方 |
  |---|---|
  | repo からの相対 path | 今の run の `LOOM_RUN.repo` の中のファイル（外を指せば拒む。loom の driver は `--repo` を渡さない。渡すなら同じ値でなければ拒む） |
  | `attached:DESIGN:<名前>` | `readAttached(stateDir, KIND.DESIGN, 名前)` の本文 |
  | `contract:TEST_DESIGN`・`contract:GOAL` | `readContract` の値を ledger の `contractText` で直列化した本文（`writeContract` が契約のファイルに書く本文と同じ） |

- **層と重さ。** 役には `rules`（`layers` は受けた層、`text` は層と表記の対応と重さの意味）と `severities`（`FINDING_SEVERITIES`）を渡し、`layer` と `severity` をこの閉集合で返させる。ファイルの段と全文レビューは、指摘の `layer` が引用を取った単位（全文レビューは最初の location）の表記の層でなければ拒む。status の旧い 5 層の `layer` は null にし、重さは今の欄 `severity` に持つ。
- **`record`。** その phase の status が `complete` のときだけ書く。記録の項は確定の指摘 1 つにつき `{ layer: paths[0] の表記の層, severity, claim, path: paths[0], quote }`。`severity` は役が `--stage` のときに返した `FINDING_SEVERITIES` の値をそのまま使い、旧い重さ（`HIGH` など）を小文字に読み替えない。`FINDING_SEVERITIES` に無い重さの指摘があれば、記録を書かずに拒む。再現の結果は、verify の status の `loom_call` が、記録の呼び出しと同じ（段・入り・周・手）の再現の呼び出し（`LOOM_RUN.calls` の `part: 'repro'`）のときだけ渡し、それ以外は渡さない（再現の部分を持たない手では、振る舞いの指摘は根拠の段 4 以上のときだけ `required` に入る）。記録は段に結んだ手がかりの `writeFindings({ call, method: 'llm', findings })` で書き、指摘が 0 件でも書く。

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
