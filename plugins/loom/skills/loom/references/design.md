# loom router 詳細設計（S9）

`docs/design/loom.md` の「スキル loom」・「S9 loom」・「入口と playbook（#341）」を具体化する router の詳細設計。公開名は `loom:router`（frontmatter の `name: router`）で、ディレクトリ名は `loom` のまま（[入口と playbook](#入口と-playbook341)）。

## 目次
- [責務の境界](#責務の境界)
- [受理の判定（`classifyFindings`）](#受理の判定classifyfindings)
- [CLI オプションとコマンド](#cli-オプションとコマンド)
- [設計と証拠の対応（design_trace）](#設計と証拠の対応design_trace)
- [audit の観点と参照](#audit-の観点と参照)
- [差し戻しと周の上限](#差し戻しと周の上限)
- [段の並べ直し](#段の並べ直し)
- [完了の照合](#完了の照合)
- [判断ログ](#判断ログ)
- [description の競合解消](#description-の競合解消)
- [入口と playbook（#341）](#入口と-playbook341)
- [圧縮の後の規則（#342）](#圧縮の後の規則342)
- [テストの検出力（#326）](#テストの検出力326)
- [mode plan（S12 の 4）](#mode-plans12-の-4)
- [報告の形（#334）](#報告の形334)

## 責務の境界

- `loom` は minimal router であり、成果物・設計書・テスト・実装を自分で書かず、Workflow source（`.js`）も持たない。
- 静的に決まる処理（mode ごとの並び、検査の段と枠・観点 `AUDIT_FRAMES`、受理の判定、起動数の合計、周の上限、差し戻し計画の生成、判断ログの記録）は `scripts/loom-core.mjs` と `scripts/loom-cli.mjs` に置く。
- 子スキルの結果を読む経路は `ledger` の契約ファイル（`readContract` / `listContracts`）だけに限り、`loom` 自身が書く契約ファイルは `out/loom/status.json` のみとする（INV-4）。子スキルへの入力は呼び出し引数と `loom` の置き場に書いた入力ファイル（`lenses-*.json`・`baseline-findings.json`・`rework-*.json`）の絶対パスで渡す。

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
- run の中では goal を照らし直さない（`pre_check` は無い）。goal の引用元が変わっても照合へ戻らず、報告で開示する。`audit` には `repo`・`goal.version` を含む枠指紋と `phase.json` の一致による `next` 継続判定を、`update` の `design` には `loom` 置き場へ書き出した `baseline_file`（絶対パス）を渡す。`design` 完了後に目標の版が変わった場合は、`design` が既存台帳で目標の版を差し替えられないため `blocked`（`cause: 'goal_changed'`）で止める。
- `retro` は自動起動しない（明示的な振り返り依頼のときだけ単体の playbook から呼ぶ）。必須の欠陥・`unseen`・`undecided` のいずれかが残る `audit(design)`・`audit(impl)`、または「落ちた」`verify(full)`、実装の前に通ったテストを残した `verify(before)` の後は、`retro` を呼ばず `blocked`（`audit_design_failed`・`audit_impl_failed`・`verify_failed`・`verify_before_failed`、または固定・再現・数値の専用 cause）で止める。設計や実装を修正した後に `next` を呼ぶと、止まった時点の版・指紋との差分を検知して `audit` / `verify` を再実行する。`update` の `audit(baseline)` は目標・方針の層の指摘なら利用者へ返し、それ以外は `baseline_file` として `design` へ渡す。
- 流れ全体の起動数上限（`max_agents_total`、既定 400）は全子スキルの合計（`audit` は 1 台帳の累積のため最大値。単体実行の `retro` は数えない）で数え、`design`・`test`・`implement`・`verify`・`audit` への呼び出し時に `childUsed + max(0, max_agents_total - totalAgents)` を `max_agents_total` として渡す（`goal`・`issue` は `--max-agents-total` 引数を受けない）。

## CLI オプションとコマンド

- `playbooks`: 引数なし（`--state` も受けない）。`playbooks.mjs` の data から導いた `{ ok, playbooks: [{ id, when, stages }] }` を返す。router が通しの依頼に当てる索引で、依頼が `when` に当たるかは router の判断（機械が確かめるのは `init` での id の実在だけ）。
- `init`: `--state`, `--repo`, `--request`, `--goal`（以上必須）と、`--mode (create|update|review|plan)` か `--playbook <id>`（`scripts/playbooks.mjs` の `PLAYBOOKS` の id）のちょうど一方、`--parts <parts.json>`（playbook の run では必須、mode の run は拒む。依頼原文の分類で、goal を呼ぶ返り値の `args.parts` にそのまま載せる。照合は goal の `init` が行う。形は goal の [依頼原文の分類](../../goal/references/design.md#依頼原文の分類)）、`--layer-files <JSON>`（`{ <層>: [path, ...] }`。層は ledger の `LAYER_IDS`。`--layer-files` に `spec` の層が無いときだけ、`--spec` のファイルがその層になる）、`--target*`（`update`/`review` は必須、`create`・`plan` は任意）、`--decisions`, `--spec`, `--criteria`, `--constraints`, `--input*`, `--cases <manifest.json>`（下記）, `--check*`, `--test`（#326。JSON 配列の argv を 1 つ。渡すと `stateDir` が repo の中なら拒む）, `--no-exec`, `--measure <file>`（#329。数値の基準の測り方。形と扱いは SKILL.md の init の手順と [数値の基準](#数値の基準329)）, `--max-cycles`, `--max-agents-total`, `--max-unit-rounds`, `--audit-max-cycles`, `--audit-max-agents-total`, `--issue-repo`（`plan` だけ。必須。[mode plan](#mode-plans12-の-4)）, `--pr`・`--diff`（playbook `review` だけ。下の「`review` の run」）。
  - `--cases <manifest.json>`: `--request` の依頼文から場合（条件と結果の組）を固定する manifest のファイルの path。playbook の run だけが受け、mode の run は拒む。形は `{ cases: [{ id, item, when, then, grounds, source }], excluded: [{ source, reason }] }`（`cases` は 1 件以上、`excluded` は省ける）。依頼文の全ての節（。！？と改行で切った空でない文）を、分岐（`cases`）か理由付きの対象外（`excluded`）の出典 `source` で覆う。`source`・`when`・`then` の照合は空白を除いて行う。`init` は次を拒む。
    - ファイルが無いか JSON として読めない。上の形に無い鍵がある
    - `id` が `^[A-Za-z0-9][\w./-]*$` でないか重複する。`grounds` がこの形の ID の配列でない。`item`・`when`・`then`・`source`・`reason` が空でない文字列でない
    - `source` が依頼文のちょうど 1 節と一致しない（節をまたぐ・節の一部）。同じ節が分岐と対象外の両方にある。どの出典にも覆われない節がある
    - `when`・`then` がその分岐の出典の節に逐語で無い
    - `grounds` の ID が、出典の節の依頼文の原文（空白を除く前）に完全な ID で無い（`source` に在るだけでは受けない。空白を除くと同じになる節が複数あれば、どれか 1 つの原文に在ればよい）
  - 完全な ID は、直前に英数字・`_`・`.`・`/`・`-` が無く、直後にも英数字・`_`・`/`・`-` が無いもの。直後の `.` の連なりは、その後に英数字・`_`・`/`・`-` が続くときだけ ID の続きとみなす。
  - 対象外の節は理由とともに報告に出す。その意味は loom が判じないので、独立のレビューで確かめる。
- 進行・設定・照会: `next`, `mark-reworked`, `mark-repro`, `answer`, `dismiss`, `config`（`stop: "limit"` 後に上限を引き上げて再開する口）, `status`。
- 手の確定と子の停止（`next`。規則は stage-driver.mjs の `settlingRows`・`haltedHand`）:
  - `next` は、手を担うスキルの全てが、その手の間に `complete` で終え、今の status も `complete` のときだけ手を確定する。手を担うスキルは、mode と goal の手では開始の行の `skill:`、playbook の手では段の data から決まる。別のスキルの `complete`、止まった子、やり直し中の子（status の `stopped` が null）では確定しない。mode の `audit` だけは `isAuditDone` の `needs_input` も終えたと数える。loom の機械検査と `probe` の手は `record-hand` だけが確定する。
  - playbook の run で、開いている手を担うスキルがその手の間に `complete` 以外で止まったままなら、`next` は手を返さず停止を返す。停止の決め方は mode の子の停止と同じ（`haltStop`。`needs_input`・`limit` はそのまま、ほかは `blocked`）で、`halted_skill`・`questions` と手の位置（`stage`・`entry`・`round`・`hand`・`subject`）を添える。`audit` は手の `phase`（`<stage>-h<hand>`）の status だけを見る。
  - 止まりが解けた後の `next` は、子が `complete` なら手を確定して先へ進み、まだなら同じ `subject` の手を返す。
  - 既知の制約: loom が status を読まないスキル（`locate`・`flow`・`settle`・`draft`）は最後の行だけで決めるので、止まっても停止を返さず同じ手を返す。また、同じ再開の区間で `complete` → 停止 → 同じ理由の `complete` と進むと、2 回目の `complete` の行は再送として捨てられて確定しない。出口は `record-hand`（`settle` の問いは、先に [create.md](create.md) の「手 1」の手順で答える）。
  - 既知の制約: `design` が実験で決まる問い（status の `experiments`）で止まっても、playbook の `next` は mode の決定 4.5（[実験で決まる問い](#実験で決まる問い330)）の `call` を返さず、`needs_input`（`halted_skill` は `design`）を返す。報告の行動項目にもその問いは出ない。出口は、呼び手が verify の `experiment`・design の `experiment`・design の `next` を順に流すこと（手順は SKILL.md の「playbook の run で決まらないこと」の 5）。
  - 既知の制約: design と audit の台帳には自律判断を区別する欄が無く、司令塔が渡した自律判断も利用者の回答と同じ形で残る（design の出来事は `human_answer`、audit は枠の決定と制約）。答えの文面（「自律判断（利用者の回答ではない。loom の判断 <判断の id>）: <選んだ案>」）で区別する。
  - 既知の制約: design へ渡した判断を同じ run で直せるのは、続く検査の手を始める前まで。その後に手 1 の成果物が変わっても、`next` は生成の手へ戻らず（手 3 は照らす先の版だけを見る）、成果物を `--target-files` で登録していなければ確定済みの検査も流し直さない。audit の台帳は同じ `phase` の答えを run をまたいで保ち、入れ直す口も無いので、audit の判断は新しい stateDir でしか直せない（手順は SKILL.md の「playbook の run で決まらないこと」の 5）。
- playbook の run だけ（`--playbook` で初期化した台帳）: `expand-todo --state <stateDir> [--playbook <id>] [--skip <stage>:<理由> ...] [--artifact <層> ...] [--layer-files <JSON>] [--pr <番号> | --diff <範囲> | --target <path> ...]`（対象の 3 つは `review` の展開だけ。goal が確定して `unmet` が空のとき、今の run の todo を展開する。goal の契約 `request.json` が無いか、その `goal_version` が今の goal と違えば、分類せずに固定した goal なので拒む（新しい stateDir で始める）。`request.json` の `judged`（照合役の指摘を採らない判断）は 1 件 1 行で台帳の `notes` に足し、報告の開示に出す。終わった run の後なら同じ黒板に新しい run を開く。todo を展開した直前の run が取り消しで終わっていれば、todo の展開より前に、その run の未解決事項の行を同じ中身・同じ順で新しい run へ記録し直す。途中で終われば次の `expand-todo` が残りだけを足し、新しい run の行が写し元の先頭と違えば拒む。`complete`・`failed` の後は引き継がない）、`record-hand --state <stateDir> --stage <stage> --hand <1-4> --subkind <subkind> [--entry <n>] [--round <n>] [--check <name>] [--method machine|llm] [--findings-file <file>] [--target-files <JSON>] [--layer-files <JSON>]`（`next` が返した手を確定する。`--round` を省くと driver と同じ数え方で今の周を使う。`--target-files` は検査の手の対象（手 1 は手 2、手 3 は手 4 の対象。渡さなければ段の層のファイル）、`--layer-files` は後の段の照らす先になる層のファイル（`--target-files` だけでは入らない）。段の data が `generator.seal` を持つ段（`prd`・`spec`）の手 3 は、手 4 の対象が 1 つも無いか、draft の `work` の `docs/` の外にあれば拒む。`--findings-file` を受けるのは loom の機械検査（ledger の `LOOM_CHECKS`）の手 2・4 だけで、その手では要る（指摘の JSON 配列を書いたファイルの path。指摘が無ければ中身を `[]` にする）。ただし `case_coverage`（`prd`・`spec` の手 2・4）は loom が `init` の `--cases` で固定した場合（形と拒む条件は `init` の項）と手の対象のファイルから指摘を計算するので `--findings-file` を拒み、返り値に `case_coverage: { findings, checked }` を載せる（`--cases` が無ければ `checked: false` の 0 件で、報告に未検査と開示する）。場合の行は id・条件・結果・完全な ID の根拠を同じ行に持ち、別の場合の条件か別の結果を持たないこと（同じ結果は許す）を照らす。照らす先の層（`spec` なら PRD）にある問題はその層の path・quote で層をそこへ帰し、段だけの問題は段の層に残す。`test_design`（`test` の手 2）は、テストの設計の契約の分け方とケースを仕様と goal に照らして loom が計算し、`--findings-file` を拒み、返り値に `test_design: { findings, spec_ids }` を載せる（指摘は層 `test`・`block`）。契約が無いか壊れていれば拒む。単位の `covers` に今の仕様にも goal にも無い id があれば指摘にし、仕様から消えた要求のケースを残したまま合格させない。仕様に ID の宣言行が無ければ、仕様の ID ごとのケースの有無のほかを照らし、notes に未検査と開示する。`design_trace`（`test`・`impl` の手 2）も loom が計算して `--findings-file` を拒み、返り値に `design_trace: { findings, required, rework }` を載せる。手順は [設計と証拠の対応](#設計と証拠の対応design_trace) に置く。`analysis_design`（`analyze` の手 2）と `analysis_evidence`（`analyze` の手 4）も loom が `out/analyze/` の契約・verify の症状の行・証拠のファイルから計算して `--findings-file` を拒む。契約の形と判定は [fix.md](fix.md) に置く。`goal_coverage`（最後の段の手 4 の最後）も loom が計算して `--findings-file` を拒む。`next` の手は `instructions`（まだ報告していない実行指示の `[{ id, quote }]`）と `run_dir`、判定できない項目が残るときは `undetermined`（理由と流し直しの手順の文の配列）を持つ。判定と出口は [完了の照合](#完了の照合) に置く。それ以外の check の指摘は audit の `write-findings` か verify が書くので拒む。確定した検査の手の記録が黒板に無ければ、次の `next` は指摘 0 件と読まずに `blocked`（`cause: "insufficient_evidence"`）で止まり、書き手が記録を書いた後の `next` が同じ run で先へ進む。手 1 の返り値は `inputs: { analysis, update_targets }` を持つ。`analysis` は既存の分析（照らす先にしない）、`update_targets` は段の層の既存の生成物（更新の対象）で、どちらも `{ path, sha256 }` の配列。手 2・4 の LLM の手の返り値は `audit: { phase, stage_hand }` を持ち、呼び手はそれを audit の `init`・`reframe` の `--phase`・`--stage-hand` に渡す。段の data が観点を持つ手では `lenses_file`・`context_files` も持つ（[audit の観点と参照](#audit-の観点と参照)）。`phase` は `<stage>-h<hand>`、`stage_hand` は枠 `frame`（照らす先と検査条件の版）・動かせる物があるか `runnable`・goal の本文の名前 `goal_text_rel`・層ごとの照らす先 `basis` と対象 `targets`・印 `goal_rows`（[判定の出どころ](#判定の出どころ)）。段の data が再現を持つ手 4 では LLM の後に `check: "repro"` の手が来て、返り値の `repro_key`（`<run>:<stage>:<entry>:<round>:4:<basis>:<target>:<check>`）を verify の `stage-repro`・`write-findings` の `--key` に渡す。audit と verify の follow-up の記録は報告の開示に出る）、`record-hand --judgment <JSON>`（問いで止まらずに進む。`{ id, question, step, chosen, grounds, rejected?, assumptions?, impact?, affects?, evidence?, versions? }`。`step` は根拠を集めた段で、既存の決定 `decision`・調査 `investigation`・実験 `experiment`・どれでも決まらず選んだ `judgment` の順に試す。`decision` は前提の `source: decision`、調査と実験は `fact`（ledger の規則で `evidence` と `versions` の `basis`・`check` が要る）、`judgment` は `judgment` で記録し、`judgment` は退けた案・仮定・外れたときの影響 `impact` を 1 つ以上要る。`affects` の未解決の事項をその前提に依らせる。判断は台帳の `judgments` に置き、利用者の回答 `answers` には書かず、報告の `disclosures` に出す（位置は「開示」）。`--judgment`・`--hold`・`--release`・`--resolve` と `correct`・`approve` は、今の run の todo を展開する前は何も書かずに拒む。取り消した run の事項は todo を展開した直前の run から引き継ぐので、展開前の run に足した事項は消えてしまうため。`--cancel`・`--insufficient-evidence` は展開前も受ける）、`record-hand --hold <JSON>`（明示の承認が要る外部操作（merge・公開・削除・外部への送信）か足りない証拠を、実行せずに事項の保留にする。`{ id, waits: approval|evidence, action, resume, requirement?, quote?, case? }`。記録に無い事項は `requirement`・`quote` を渡すとここで足す。既に在る事項に `requirement`・`quote`・`case` のどれかを渡すと、渡した欄だけを記録と照らし、違えば拒む。分解で足した子は照らす要求の記録を持たないので、どれかを渡せば拒む。どれも渡さなければ照らさない。保留しても run は止まらず、`next` は独立な手を返し続ける。全ての段が終わっても `tracked` の `remaining` が空でなければ complete にしない。残りが承認待ちの保留と、未解決の子を待つ分解済みの親だけなら `needs_input`（`questions` に保留の事項と承認の token）、未解決・証拠待ちの保留・子が全て解決した分解済みの親が 1 つでも残れば `blocked`（`cause: "insufficient_evidence"`、`reasons` に事項ごとの次の手）で返す）、`approve --state <stateDir> --id <事項> --hold <seq>`（本人の明示の承認だけを記録する。`<seq>` は `questions` の文に載る保留の行の seq で、今の保留と違えば拒む。保留を未解決に戻すだけで外部操作は実行しない（返り値 `executed: false`）。`answer` は保留の事項を拒み、否認も承認の文も保留を解かない。承認しないときは何も流さず保留のまま）、`record-hand --release <JSON>`（証拠待ちの保留だけを解く。`{ id, arrived, refs }`。`refs` は揃った証拠の記録で 1 件以上要る。承認待ちには使えない）、`record-hand --resolve <JSON>`（未解決か分解済みの事項を今の版を確かめた証拠で解決する。`{ id, evidence, versions, refs }`。`versions` の鍵は `goal`・`basis`・`target`・`check` のちょうど 4 つで、`basis`・`target`・`check` は空でない文字列、`goal` は null でもよい。ledger の T5 の検査をそのまま通す。R2・R5 は全ての段を終えた後の最終確認が照らす（照らした記録（`refs`）が自律判断か未確認の前提の id だけ、照らした検査が流れていないか判定できなかった（follow-up の `undetermined`・`awaiting_repro`・`cause: not_run`。再現を待つ項は、下の「開示」と同じ規則で verify の記録が扱っていれば数えない。引き継いだ解決は、取り消した run の follow-up とも照らす）、証拠の goal の版が今の版と違う、未確認か失効した前提に依る、子が解決する前に親を解決にした（親の resolve の行が子の行より前）、のどれかで complete にせず `blocked`（`cause: "insufficient_evidence"`）。全て通り、依る前提に自律判断があれば、条件付きの complete で、見出しと `disclosures` の先頭に事項と判断を出す。最終確認は事項より先に、合格した段の今の入りの最後の周の検査（手 2・手 4）を今の `basis`・`target`・`check` の版と照らし直し、版が変わったか、後ろの手が確定していなければ同じ `cause` の `blocked` で止まる。続けて goal の項目を照らし直す（[完了の前の門](#完了の前の門)）。`resume` は古い検査の位置を示すだけで、`next` は読まない。段は戻さず、`next` を流し直しても同じ停止になる。出口は `--cancel` の後の `expand-todo`）。解決済みの事項に渡すと、ledger の `reopenGroundOf` が根拠（前の解決で照らしていない証拠か、`basis`・`target`・`check` の版の変化）を認めたときだけ、`reopen` の行を足してから解決し直す。根拠が無ければ拒み、同じ中身の再送は行を足さずに通す。返り値 `resolved` の `reopened` に、開き直しで未解決に戻った他の事項を並べる。R2・R5 の `blocked` はこれで直す。失効した前提に依るときは、先に同じ id の `--judgment` で確かめ直す。未確認の前提は CLI の口から置き換えられないので、この run の記録では直せない。外部操作の後の観測もこれで記録する）、`record-hand --instruction <JSON>`（実行指示を満たしたかの申告。`{ id, met, rows, note }`。`rows` は今の run の記録の行の `seq` で、`met: true` には 1 つ以上要る。`note` は結果の 1 文。同じ `id` は後の申告で置き換わる。返り値は `instruction: <id>`。todo の展開前と `review` では拒む。照らす範囲は [実行指示](#実行指示)）、`record-hand --stage <stage> --hand probe [--entry <n>] [--round <n>] [--probe-result refuted|held] [--skip-means <手段>:<理由> ...]`（`next` が返した probe の手を確定する。`next` の probe の手は `cut`（`round_limit`・`same_state`・`reorder_limit`）・`trial`（打ち切った手段・前提・周・重い指摘の反例。`reorder_limit` での形は「[段の並べ直し](#段の並べ直し)」）・`means` と、`probe: { bundle_id, query_file, answer_file, max_agents_total, phase, steps }` を持つ。束は loom の置き場の `probe-query-<bundle>.json` で、意図 `I1` 1 つ（判定は `refuted`・`held`、確認は別モデルが全て行う）、読む物は段の照らす先と設計・生成物のファイル、事実は反例。束の id は段・入り・周・最初の開始の行・照らす先と検査条件の今の版（周の手 2・4 ごとに computeVersions で計算し直した版。確定した行に残った版ではない）・run_id に結び、発行と取り込みが同じ式で計算する。`phase` は束を出した時点の probe の周と今の status から導く probe の子の状態で、`fresh`（未 init。init から）・`running`（init 済みの途中。init せず next から）・`limit`（probe の config で上限を足して next から）・`complete`（record-hand だけ）・`retry`（complete だが record-hand が受けない答え。理由を `steps` に載せ、init から流し直すか `--insufficient-evidence`）・`stopped`・`other_pending`（別の束の未回収の呼び出し。報告して止まる）。`complete` と `retry` は、record-hand が答えの採否に使うのと同じ判定で分ける。probe の status は束の id を持たないので、init 済みかは束を出した後に probe の周が進んだかで判じる。probe の手は子の停止の行では確定せず（`settleOwn` の対象から外す）、record-hand だけが確定する。`max_agents_total` は probe の今の起動数に run の残りの予算を足した値で、probe の起動数は run の合計に入る。確定は呼び手の申告でなく、同じ stateDir の probe の status と `out/probe/answer-<bundle>.json` から取り込む。拒むのは、手段を打ち切った周の probe の手が始まっていないとき、束を出した後に照らす先か検査条件の版が変わったとき（古い版の束の結果は使わない）、status が complete でないとき、束を出した後に probe の周が増えていないとき（前の probe の流用）、起動数が増えていないとき（役を起動していない）、この束の答え（`bundle_id` が束の id と同じもの）が無いとき、`I1` が undecided か判定が無いか `refuted`・`held` でないとき、確認が `agree` でないとき、前提（summary）か引用（quote）が空のとき、引用が束の読む物・反例のどれにも逐語で無いとき（照合は ledger の `quoteProblem` で、probe が引用を受理するときと同じ正規化）、`--probe-result` が答えの判定と違うとき。確定の行の refs は `probe:<判定>`・`premise:<1 文>`・`bundle:<束>`・`evidence:<答えの path>#<指紋>`・`confirm:agree`・`skip:<手段>:<理由>`。次の `next` はまだ使っておらず飛ばしてもいない手段（`simplify`→`alternative`→`redecompose`）の手 1 を返し、段の中で移った手段は差し戻しの行の `means:<手段>` に載る（並べ直しで移った手段は「[段の並べ直し](#段の並べ直し)」のとおり導く）。使った手段と `initial` は飛ばせない。残りが無ければ `failed`（`cause: "means_exhausted"`）。予算切れの `limit` は `resume`（段・入り・周・手と手段の履歴）を返す）、`record-hand --question` は受けない（根拠と選んだ案の無い問いでは止まらない）、`correct --state <stateDir> --id <判断の id> --text <訂正>`（本人の訂正。判断の前提を `reason: correction` で置き換え、その前提に依る事項だけを未解決に戻して返り値の `reopened` に並べる。終わった run の判断は訂正できない。取り消した run から引き継いだ判断は、新しい run で訂正できる）、`record-hand --insufficient-evidence [--reason <文>]`・`--cancel [--reason <文>]`（証拠不足・取消で run を止める）。
- `review` の run（`--playbook review`。対象を直さずに確かめ、欠陥を層つきで返す）:
  - 対象は次のちょうど 1 種類を `init` に渡す。`init` は黒板を作る前に 1 度解いて、解けなければ拒む。`expand-todo` が解き直し、契約 `out/loom/review-<run>.json`（形は ledger の [review の対象の契約](../../ledger/references/api.md#review-の対象の契約)）に書いて、返り値の `review` に載せる。終わった run の後に別の対象を確かめるときは、`expand-todo --playbook review` に新しい対象を渡す（省けば台帳の対象）。

    | 引数 | 基点 | 対象のファイル |
    |---|---|---|
    | `--pr <番号>` | base と head の merge-base | 基点から head までの差分（`gh` で base と head を読む） |
    | `--diff A..B` | A | A から B までの差分 |
    | `--diff A...B` | A と B の merge-base | 基点から B までの差分 |
    | `--target <path>` | HEAD | ファイルはそのまま。ディレクトリは追跡するファイルと、無視されない未追跡のファイル |

  - audit と verify は作業ツリーを読むので、差分と PR では、追跡するファイルの作業ツリーが B・head と違えば拒む。その版を checkout した worktree を `--repo` に渡す。`--repo` は git のトップに限る（下位だけを見ると、範囲の外の変更が開示なしに落ちる）。loom は checkout しない。`--pr` は手元に無い base・head の commit を fetch し、`--diff` は手元で解ける版だけを受ける。改名は削除と追加に数え、削除したファイルは `removed` に出す。
  - 種類は、review に渡した `--layer-files`、台帳の `prd`・`spec`（次の項）、黒板の設計とテストの設計の契約、path の規則（`docs/requirements/**/*.md` は `prd`、`docs/specifications/**/*.md` は `spec`、コードの拡張子はテストの名前かディレクトリなら `test`、他は `impl`）の順に、先に当たったもので決める。どれにも当たらないファイルと、symlink・submodule は検査せず `undetermined` に出す。
  - 上の層の参照は `--layer-files` の `prd`・`spec` で渡す。対象に無いファイルを渡せるのはこの 2 つの層だけ。review に渡した `--layer-files` は台帳の `review_layer_files` に持ち、他の playbook の run と共有する `layer_files` に書かない。同じ黒板の次の review は引き継ぎ、渡し直した層だけを置き換える。渡していない層は、台帳の `layer_files` の `prd`・`spec` と `sources.spec` を参照にする（渡した層に挙げた path は、渡した層に数える）。台帳のほかの層（前の run の実装など）は使わない。参照が読めなければ拒むので、その層を渡し直す（空の配列なら参照から外す）。`--spec` は goal が全項目を受け止める材料になるので拒む。層を持たない参照は `--input` で渡すと、goal の固定の材料になる（照らす先にはならない）。
  - goal は create と同じく goal のスキルで固定する。`--request` には、goal の文書があればそれを、無ければ依頼文を渡し、`--goal` にはそこからの引用つきの項目を書く。
  - 段は `check` 1 つで、検証の手 4 だけを 1 周流す。検査は、対象の層を作る段の `checks`（層 `design` は手 2、他は手 4）から導き、同じ名前は 1 つの手にまとめる。前提（`playbooks.mjs` の `CHECK_NEEDS`）が始める前から欠けている検査は流さず、理由つきで `not_run` に出す。`next` が返した手は次のとおり流す。

    | `check` | 流し方 |
    |---|---|
    | `case_coverage`・`design_trace`・`analysis_evidence` | `record-hand` だけ（loom が由来の段ごとに計算する。`analysis_evidence` は、対象の `analysis` の層が黒板の `out/analyze/analysis.json` だけのときに流す） |
    | `test_ownership`・`impl_ownership`・`design_spec` | 他の段と同じく照らし、`record-hand --findings-file` に渡す |
    | `impl_tests` | verify の `full` を使わず、`init` に渡した `--check`・`--test` の argv を呼び手が repo で直に流し、implement の契約に `boundary_test` があれば `node --test <path>` も流し、落ちたものを `--findings-file` に渡す（全て通れば `[]`）。`full` は設計の契約から結果の鍵を作るので、契約の無い黒板では古い結果を返し得る |
    | `llm` | audit の `init`・`reframe` に `audit.phase`・`audit.stage_hand` を渡し、`audit.target` の各 path を `--target`、`audit.context` と `audit.context_files` の各 path を `--context`、`audit.lenses_file` を `--lenses` にする。`complete` の後に `write-findings` |
    | `repro` | 他の段と同じ（`stage-repro` から `write-findings --check repro` まで） |

  - 参照も audit の対象に入れる（audit は担当の単位からしか対象の文を引けないため）。層の照らす先は段の表の `basis` で、ファイルの無い層だけをその層自身の照らす先に置き換え、最後は goal の本文に着く（仕様が無くテストだけ在る PR でも、実装を PRD か goal に照らす）。対象でも照らす先でもあるファイルは `stage_hand.shared` に載せる。
  - 指摘の数・層・重さによらず、全ての手を流せば `complete` で終わる。周の上限・差し戻し・並べ直し・手段の切り替え・完了の最終確認（未解決の事項と、合格した段の照らし直し）は通らない。結果は報告の `review`（[報告の形](#報告の形334)）を読む。
  - 対象か参照が `expand-todo` の後に変わると、`next` と `record-hand` は `blocked`（`cause: "insufficient_evidence"`）を返す。元に戻せば続き、変わった版を確かめるなら `record-hand --cancel` の後に `expand-todo` を流す。run の途中で対象を差し替える口は無い（`record-hand` は `--layer-files`・`--target-files` を拒む）。記録の欠け・子の停止・`--insufficient-evidence` も他の段と同じく止まり、どれも報告に指摘を載せない。
  - 別の playbook の run を取り消し、引き継ぐ事項が残っているときは、`review` に切り替えられない（引き継ぎは直前から続く取り消しだけを見るので、間に挟むと事項を失う）。
  - 限界:
    - 再現の有無は手に 1 つなので、`impl`・`test` の対象があると、`prd`・`spec` の層の振る舞いの指摘も再現を待つ区分に入る。
    - 変化を見るのは契約に載ったファイルだけ。`expand-todo` の後にディレクトリへ足したファイルは対象に入らず、止まりもしない。
    - git の `assume-unchanged` を付けたファイルの変更は、作業ツリーと対象の版の照合が検知しない。
    - `stateDir` を `--target` のディレクトリの中に置くと、黒板のファイルが `undetermined` に混ざる。


## 設計と証拠の対応（design_trace）

`test` と `impl` の手 2 で、仕様の印の付いた ID ごとに設計の単位・性質・fm-run の証拠が揃っているかを loom が照らす。照らす設計と指摘の層は段の data の `trace` が持つ。`review` の `check` は、層 `design` を作る `impl` の手 2 のものを使う。

| 段 | 設計の契約 | 単位の文書 | 指摘の層 |
|---|---|---|---|
| `test` | `out/test/design.json` | `out/test/docs/<単位>.md` | `test` |
| `impl` | `out/design/design.json` | `out/design/docs/<単位>.md` | `design` |

段 `test` の指摘を層 `design` にすると、後の段の指摘として持ち越され、反例が残ったまま `test` が合格する。

1. 精緻化の要る印は仕様の書き手が付ける（`[不変条件]` を付ける基準は doc-principles の `doc-structure.md` §6）。行頭か、箇条書き（`-`・`*`）・見出し（`#`〜`######`）の記号の直後に ID を書き、その直後に `[状態遷移]`・`[組み合わせ]`・`[不変条件]` のどれかを置く（例 `#### SP-PAY-001 [不変条件] 返金`）。ID は大文字英数字の区画をハイフンでつなぎ、連番で終える（`RF-1`・`SP-PAY-001`）。印を含むのにこの形で読めない行（表の行・番号付きリスト・太字の ID・題の後の印・印に触れるだけの文など）は照らさず、全ての行の path と行番号を報告の notes に未検査と開示する（合否は変えない）。印の付いた ID も読めない印も無ければ fm-run を流さず指摘 0 件とし、理由を段の名前と一緒に notes に残す。
2. fm-run の対象は、仕様のファイルと、その ID を受け持つ単位の文書（上の表）の 2 つにする。fm-run を呼ぶときは loom の stateDir を絶対 path で渡し、証拠の stateDir を黒板の `<loom の stateDir>/out/fm-run/<run_id>` に置かせる（作業ツリーの `.formal-method` に置かせない）。性質の出典（quote）は仕様のその ID の宣言行（印の付いた行）から取る。宣言が見出しなら、その項目の本文（次の見出しの形の行か次の印付きの宣言行の直前まで。コードフェンスの中の `# …` の行でも終わる）に丸ごと収まる出典でもよい。範囲より後ろの本文を使うときは、宣言行を含む span を出典にする。それ以外の、span が宣言行を含まない証拠（ID を参照するだけの別の行の証明）は通らない。
3. 対応表は手 1 の対象の JSON（`schema: "loom.design_trace/1"`、`rows: [{ spec_id, unit, property, evidence, design_hash }]`）。`evidence` は fm-run の stateDir（fm-run が返す絶対 path の `state_dir`）で、絶対パスか、対応表のファイルがあるディレクトリからの相対パスで書く（fm-run の相対の stateDir は作業ディレクトリ基準なので、そのまま写せない）。`design_hash` は設計の契約（上の表）の単位から写す。証拠の代わりに理由だけを書いた行は受けない。同じ `spec_id`・`unit`・`property` の行を重ねると block にする。`rows` が配列でないか行が object でなければ block にする。設計は表に書かず、loom は run の黒板の契約と添付（方式の文書と単位の文書の `files` の hash）だけを使う。証拠の検査の入力と結果、設計と文書が変わると検査の版が変わる。
4. 差し戻し: 指摘は上の表の層の block になる。path は問題の種類で決まり、対応表の行の問題（単位の文書を照らせないときを含む）は対応表、run の設計を照らせない問題は仕様、対応表が無い問題は方式の文書（段 `test` では契約のファイル）、証拠の問題は単位の文書を指す。段 `test` では test の `design` を流し直し、新しい証拠を取る。段 `impl` では、やり直す先は path でなく `rework` で決まる。返り値の `design_trace.rework`（`{ arch, units, causes }`）をそのままファイルに書いて `design rework --state <stateDir> --file <file>` に渡すと、原因の単位と依存元だけがやり直しになる。差し戻しの後の fm-run には、前の証拠の stateDir を `previous_state_dir` で渡す（渡さないと、直す代わりに性質を消した証拠が通る）。単位に帰せない問題（表・行・設計・方式の文書の欠け）は `arch: true` にする。
5. 未証明（反例・未完了・`検証済み` でない・sanity の失敗・古い証拠）も block として手 1 に戻す。同じ指摘が続けば、段の停滞と probe の経路（[差し戻しと周の上限](#差し戻しと周の上限)）で手段を切り替える。

## audit の観点と参照

段の data（`playbooks.mjs`）の `lenses` か `docLenses` を持つ LLM の手（`prd`・`spec`・`test`・`impl` の手 2・手 4 と `check` の手 4）で、`next` は `audit` に 2 つの欄を足す。どちらも絶対 path で、観点ごとに audit を増やさず 1 回の呼び出しに載せる。

- **`lenses_file`。** 観点の束 `{ lenses: [{ id, name, procedure }], rules? }` を loom の置き場に書いたもの。`docLenses` の手（`prd`・`spec` の手 4）の束は、audit の `references/doc-lenses.json` の `lenses` と `rules`。空の束も渡す（audit の `reframe` は `--lenses` を省くと前の手の観点を保つため）。`review` では、対象の層を作る手の観点をつないだ束になる。`rules` は束の全ての観点の層を絞るので、対象が文書だけのときに入れる。文書以外も対象なら `rules` を入れず、文書の観点の `procedure` の前に当てる単位を文書に限る文を、後ろに `rules.text` を付ける。
- **`context_files`。** 段の data の `lenses` が空でない手だけが中身を持つ（`docLenses` だけの手では空）。`prd`・`spec` の手 2 と `impl` の手 4 は前の手の観点を消すための空の束なので、`context_files` も空になる。
  - `test` の手 4: 段の設計（手 1 の `--target-files`）と、今の run の最も新しい入り・周の before の記録（ledger の `VERIFY_BEFORE`）。
  - `design_trace` を流す手: 対応表の行が指す fm-run の証拠のうち、`out/inventory.json`・`out/mapping.json`・`out/result.json`・`out/models/*.json` と、`out/plan.json` の `checks`・`sanity` の `input_refs`（モデルの本体）。
  - 手の対象にあるファイルは除く。参照にも渡すと、audit が対象として読まないため。
- **版。** 参照の中身は LLM の手の `versions.target` に、観点と `rules` の中身は `versions.check` に入る。参照が変われば計画を保って読み直し、観点が変われば計画からやり直す。

## 差し戻しと周の上限

- `retro` が書き出した `out/retro/routes.json` を `planFromRoutes` で次の先へ振り分ける。
  - `arch` / `unit_design` → `design rework --file <rework-*.json>`
  - `unit_test` → `test rework --file <rework-*.json>`
  - `unit_impl` → `implement rework --file <rework-*.json>`
  - `goal` / `human` → `loom` の `human` 項目として `needs_input` で利用者へ返す
  - `notes` → `L.notes` へ記録する
- 差し戻しがあり `L.cycle >= cycleLimit(L)` の場合は（実装の前の関門の差し戻しを除く。「[テストの検出力（#326）](#テストの検出力326)」の「周を使わない」）`L.pending_redo` に保留し、`cycles#<cycle>` で `needs_input` 停止する。`answer` で周の上限を +1 して保留を当て、`dismiss` で周を進めずに保留を打ち切る。
- `stale_sigs` に差し戻し時点の `verify`・`audit` 契約の指紋を記録し、子スキルの `cycle` 番号に依存せず新しい実行結果と旧結果を区別する。

## 段の並べ直し

playbook の run だけに当てる。規則の正本は `docs/design/loom-playbook.md` の「差し戻し」・「goal・todo・playbook」の並べ直し・「利用者へ返すとき」の「手段を変える」。導出と todo を書く時点は ledger の [api.md](../../ledger/references/api.md#導出) が正本。ここは driver（`stage-driver.mjs`）と CLI（`loom-cli.mjs`）の手順を決める。

以下、止まった段を `s`、`afterRound` が返す欠陥の層を `from`、それを作る段を `D`（`LAYER_STAGE[from]`）とする。

**周の終わりの順（`evaluateRoundEnd`）。** `unplaceable`（層 `goal` と、作る段が playbook に無い層。今のまま `failed`）→ `reorder` → 段の中の合否と手段の打ち切り、の順に見る。1 つの周に `s` 自身の層の指摘と上の層の指摘があれば、2 周目でも並べ直しだけを行い、`s` の手段は打ち切らない。`s` の指摘は開いたまま残り、`s` の次の入りの手 1 に渡る。

`reorder` のときは次のとおり返す。

| 場合 | 返り値 |
|---|---|
| `D` の今の手段での `from` からの並べ直しが `MAX_REORDERS_PER_MEANS`（`playbooks.mjs` に置く。2）に満たない | `action: "round_end"`、`outcome: "reorder"`、`from`・`cause`・`revive` |
| 達していて、`D` の今の入りの最後の周に、確定した並べ直しの probe（下の「probe の手」の subject を持つもの）が無い | `action: "hand"`、`hand: "probe"`、`cut: "reorder_limit"`、`stage: D`。todo は変えない |
| 達していて並べ直しの probe が確定し、残る手段がある | 1 行目と同じ。`switch: { from, to, premise, probe }`（段の中の切り替えと同じ形）を添える |
| 達していて並べ直しの probe が確定し、残る手段が無い | `outcome: "stop"`、`stop: "failed"`、`cause: "means_exhausted"`。`reasons` に `D`・`from`・使った手段・飛ばした手段・probe の結果を書く。`revive` は今の止まりと同じく添え、`reorders` は増えない |

指摘の重さは見ない。上の層の指摘は軽くても段を止めるため。`upstream_finding` は、どこからも返さなくなるので `CAUSE_ADVICE` からも消す。

**書き込み（`nextPlaybookHand`）。** `outcome: "reorder"` では次の順に行い、同じ `next` の中で判断を続ける。

1. 差し戻しの出来事の行を足す（`kind: "rework"`、`stage: s`、`round` は止まった周、`subject: "e<s の入り>:<s>:reorder:round-<周>"`、`state: "reorder"`、`refs` は `from:<層>` と `cause` の鍵）。subject を `e<入り>:<段>:round-` で始めない。始めると周の数え（`currentRoundFor`）に入る。この行は履歴のためで、導出には使わない。
2. `applyRoundEnd` の値を 1 回で todo に書く。`revive` の段と、`D` 以降の `skipped` でない段を `pending` にし、`{ from, cause }` を `reorders` の末尾に足す。

2 の前に途中で終わったら、次の `next` は同じ記録から同じ判断に至り、行の再送は ledger が重複させない。2 の後なら、`D` の入りが 1 つ増えているので `D` の手 1 から続き、同じ周の並べ直しを 2 度書かない。行を先に書くのは、2 の後では止まった周を判断し直さず、行を足せないため。

**手段の履歴（`meansTrail({ todo, runRows, stage })`）。** 段ごとに、入り 1 から今の入り（`stageEntry`）までを順にたどって導く。履歴も回数も、別の欄に持たない。

- 入り 1 は `initial` から始まる。入りの中の周と切り替えは、今のとおり差し戻しの行（`round-<周>`）から読む。
- 入り `e + 1` の始まりの手段と前提は、入り `e` の終わりのものと同じ。ただし、入り `e + 1` を作った並べ直し（位置は `stageResets(todo, stage)[e − 1]`）の `from` がこの段の層で、入り `e` の最後の周（`currentRoundFor(runRows, stage, e)`）に確定した並べ直しの probe があれば、手段を移したと読む。移る先は、その probe までに使っても飛ばしてもいない `MEANS` の先頭で、前提はその probe の前提。段の中の打ち切りの probe は、この判定に使わない。確定の後に対象の版が変わると、同じ周が流し直されて合格し、最後の周に残り得るため。
- 周は入りごとに数え直す。今の手段の周数は、今の入りで今の手段に移った後の差し戻しの行だけを数える。同じ状態の判定（`trialState`）は行の入りを使うので、入りの中だけで比べる。probe の照合は（打ち切りの種類, 入り, 周）で行い、差し戻しの行の `means:` の前提は段の中の打ち切りの probe から取る。
- 返り値に、今の手段が始まった入り `since` を足す。`used` は同じ手段を 1 度だけ載せる。

今の手段での並べ直しは `reordersSince(todo, from, after)` の列で、上限の判定も probe の `stopped` もこの列から取る。`after` は、`D` の入り `since` を作った並べ直しの位置（`since` が 1 なら −1）。手段を移した並べ直しは `after` 自身なので数えない。段の中で手段を移したときも、同じ式で 0 に戻る。

有限の手で尽きる根拠: 手段は 4 つで、段の中の打ち切りも並べ直しの打ち切りも、その段の手段を 1 つ使い、並べ直しでも戻らない。1 つの層からの並べ直しは、手段ごとに 2 回と、手段を移す 3 回の、合わせて 11 回を超えない。層は有限なので段の入りも有限で、入りの中の周は手段ごとに 2 周まで。

**probe の手（`cut: "reorder_limit"`）。** `D` の今の入りと最後の周に結ぶ。subject は `e<入り>:<D>:probe:reorder:round-<周>` とし、段の中の打ち切りの `e<入り>:<段>:probe:round-<周>` と分ける。開始と確定の行の subject だけで、どちらの打ち切りの probe かが決まる。`record-hand` は、todo でその段が `passed` なら並べ直しの、`in_progress` なら段の中の subject を使う（`next` が probe を返すのはこの状態だけ）。束の id は最初の開始の行に結ぶので、同じ入りと周でも 2 種類の束と答えは別になる。`peerOf` は、どちらの subject も probe の手として扱う。読む物（`D` の照らす先・設計・生成物）、束の id、`record-hand --stage <D> --hand probe`、`--skip-means`、確定の条件は、段の中の打ち切りと同じ。違うのは次の点だけ。

- `trial` は `{ means, premise, stopped, counterexamples }`。`stopped` は、今の手段で数えた並べ直しと今回の、止まった周の `{ stage, entry, round }` の列（段の中の打ち切りの `rounds` の代わり）。`counterexamples` は、それらの `cause` の指摘のうち層が `from` のもので、`counterexampleKey` が同じものは古い方の 1 件だけ残す。
- 問いの文面と `ask` は「周 … で失敗した」の代わりに、`stopped` の周で `D` の生成物の欠陥が見つかったことを書く。
- 待つ間、`D` は `passed`、`s` は `in_progress` のまま。`next` は同じ束の手を返し、予算切れの `limit` も今と同じ形で `resume` を返す。

**前の入りの結果。** 手の subject・指摘の記録・`repro_key` は入りを含むので、新しい入りでは全ての手を流し直す。軽い指摘と follow-up の開示は、報告が、`entry` が今の todo でのその段の `stageEntry` と等しい項だけを出す。並べ直した段の前の合格は、もう今の結果でないため。audit の検証の枠は、版が同じ間は 2 周目と同じく保たれる。

**既知の制約。**

- `prd`・`spec` の手を実行する triage・flow・settle・draft は plugin loom の内部スキルとして収録した（triage は `--stage` で段ごとに分け、flow は `spec` の段だけで流す）。settle と draft は plan の文書が要求文書だけの段（`prd`）では FLOW を読まない。ただし triage・settle・draft の契約はまだ段を鍵にした置き場でなく、同じ黒板で `spec` の段の triage が `prd` の段の契約を上書きする（並べ直しで `prd` に戻るときは triage から流し直す）。
- `test` の段の手 4 の `before` は、黒板に 1 つの実装前の写しで流す。並べ直しで入り直しても写しは変わらない。写しが無いまま実装が始まった黒板では `blocked` で止まる。残る限界は verify の [段の実装の前の実行](../../verify/references/design.md#段の実装の前の実行) が持つ。
- 外した段を戻すとき、その段の照らす先が黒板にあるかは照らさない。照らす先の無い段では、文書の不一致の指摘が全て follow-up になり、合格を止めない。
- 指摘の無い外した段は、上流を並べ直しても外したまま残る。直した上流に照らされないまま `complete` になり得る。外した段と理由は報告に出る。
- 手段を使い切ったときか `unplaceable` のとき、`revive` を todo に書いた後、停止の記録の前に途中で終わると、次の `next` は止まらずに戻した段を進める。
- 並べ直しをまたぐ同じ状態は判定しない。同じ反例で並べ直しても 2 回までは続き、3 回目で打ち切る。
- probe の確定後に `s` の対象か検査条件の版が変わって周を流し直し、また `D` の層で止まったときは、同じ probe の結果で次の手段へ移る。

形式検査（TLC）は足さない。`tests/formal` のモデルは段の並べ直しを表しておらず、上の有限性は導出の式から出る。記録の整合は `boardProblems` が照らす。`board.property.test.mjs` の生成は、同じ層の 3 回目で run を終える形から、3 回目で終える枝と、手段を移して続ける枝の両方を持つ形に直し、同じ層の 3〜11 回目の並べ直しの後も導出と `boardProblems` が合うことを照らす。

## 完了の照合

`create` と `fix` の run は、todo の全ての段が合格か外したになり、goal の全ての項目（`goal` と `criteria`）が、外していない段のうち最後の段までで満たされたときだけ完了する。`review` と mode の run には当てない。

対応の連鎖（goal → PRD → 仕様 → テスト → 実装）のうち、段の間の対応とテストが実装で通ることは、各段の合格が持つ（`test_design`・`before`・`impl_tests`・`repro` などの検査が通らなければ合格しない）。それだけでは決まらない「goal の項目が満たされたか」を、最後の段の audit の項目ごとの判定で照らす。

### 判定の出どころ

段の手の audit は、goal の項目ごとに `supported`・`gap` を判定し、別の確認役が `agree`・`disagree`・`unverifiable` を返す。新しい役は足さず、`write-findings` がこの判定を LLM の検査の記録の `goal` に写す（形は ledger の [指摘の契約](../../ledger/references/api.md#指摘の契約)）。

loom は `create`・`fix` の段の手 4 の `stage_hand` にだけ印 `goal_rows: true` を付ける。次の 4 つと `goal` の書き出しは、この印があるときだけ働く。印の無い手 2・`review`・mode の audit は変わらない。

- 案内: 項目が、対象と、照らす先として読む上の層までで満たされるかを判定する。この手の前の機械検査は通っているので、その結果が見えないことだけを理由に判定を避けない。
- 案内: 対象の中身でなく作業の進め方を言う項目は `gap` とし、層 `goal` の指摘を足す（[分類の誤り](#分類の誤り)）。項目は正しいが対象に足りない欠けは、対象の層の指摘にする（層 `goal` にすると run が終わる）。層 `goal` の指摘は、位置が goal の本文だけでも「参照のみ」に落とさない。
- 支えの事実を挙げない `supported` は、対象の読みが変われば無効にする。
- 同じ枠の `reframe` は、`supported` かつ `agree` でない goal の判定と、goal の `undecided` を捨てる。1 件でも捨てたら、対象が変わったときの `refresh` と同じ後始末（開いた束・停止・問いを消し、周の開始を進める）をする。

loom は項目ごとに、段の今の入りの最後の周の手 4 の記録を、上から順に当てて読む。

| 記録 | 状態 |
|---|---|
| 記録が無い、goal の版が違う、項目の行が無い | `undetermined` |
| `supported` かつ `agree` | `met` |
| `gap` かつ `agree` で、`findings` に再現をまだ扱っていない `awaiting_repro` がある（`reproHandled` が偽） | `undetermined` |
| `gap` かつ `agree` で、`findings` が 1 つ以上あり、全てが `not_reproduced` か `reopen_refused` | `undetermined`（反証された欠けで作り直さない） |
| 残りの `gap` かつ `agree` | `unmet` |
| 基準の種類が `numeric`・`none` で、`undecided` か確認が `unverifiable` | `unverified`（この run に確かめる手段が無い。完了を止めず開示する） |
| それ以外 | `undetermined` |

### 照らす手

最後の段の手 4 の最後（`machine:repro` の後）に、loom が計算する検査 `goal_coverage` を足す。最後の段は、外していない段のうち playbook の並びで最後のもの（`verifyOnly` の段を除く）で、`next` と `record-hand` のたびに todo から導く。段の data には書かない（`review` の `check` は段の data から検査を導くので、混ざらない）。段の data を読む判断は、全てこの導いた data を使う。

| 項目の状態 | `record-hand` の結果 |
|---|---|
| `unmet` が 1 つ以上 | `unmet` の項目ごとに重さ `block` の指摘を書いて手を確定する |
| `unmet` が無く `undetermined` がある | 手を確定せず `blocked`（`cause: "insufficient_evidence"`） |
| 全て `met` か `unverified` | 指摘 0 件で手を確定する |

- 指摘は `path` が goal の本文、`quote` が項目の逐語、`claim` が項目の id と判定の理由。引用が同じなら同じ反例と数えるので、理由の言い換えで手段の上限を逃れない。
- 指摘の後は、段の指摘と同じ規則（回し直し・並べ直し・手段の切り替え）で続く。手段を使い切れば `failed`（`means_exhausted`）で、報告の `asked` が満たされない項目を示す。この返しが未達。
- 最後の段は、上限の周で手 2 が軽い指摘だけのときも、そこで合格させず手 3・4 へ進む（生成物を控える段と同じ扱い）。合格した段の照らし直し（`staleAuditStop`）も、最後の段では手 4 まで見る。
- `insufficient_evidence` の出口は、同じ手の引数で次を順に流し直すこと。`next` と停止の `reasons` がこの手順を示す。
  1. audit の `reframe` から `write-findings` まで。
  2. 段に再現の手があれば、同じ `repro_key` で verify の `stage-repro` から `write-findings` まで。
  3. `goal_coverage` の `record-hand`。
- 流し直した `write-findings` も、根拠の無い開き直しの拒否（R4）を LLM の手の版で当てる。後から始まった `goal_coverage` や再現の手の版は使わない。版の取り方の正本は audit の [段の手（P2c）](../../audit/references/design.md#段の手p2c)の「開き直しの規則 R4」。
- 検査の版は、照らした入りと周の項目ごとの状態と goal の版から作る。

### 開き直す層

`unmet` の項目を、外していない `prd`・`spec` の順に見て、その段でも同じ項目が `unmet` なら、その段の層の指摘にする（並べ直し）。どちらも `unmet` でなければ最後の段の層（`impl` の段は `impl`）にする（回し直し）。上の段の `undetermined`・`unverified` は、上の層の欠陥の証拠に数えない。`test` は、テストにできない項目が欠けになるので見ない。`analysis` は goal からの連鎖に入らないので見ない。

### 完了の前の門

全ての段が終わった後、loom は同じ判定をもう一度行う。`met`・`unverified` でない項目があれば完了にせず `insufficient_evidence` で止まる。段は合格していて手を記録し直せないので、出口は合格した段の版ずれと同じ（`record-hand --cancel` の後に `expand-todo`）。`expand-todo` は、`create`・`fix` で、goal を満たす成果を作る段（`prd`・`spec`・`test`・`impl`）を全て外す指定を拒む。

### 報告

`create`・`fix` の報告の `asked` は、goal の項目を 1 項ずつ載せる。`met` は `met`、`unmet` は `unmet`、`unverified` と `undetermined` は `unverified`、まだ照らしていなければ `pending`。実装の後の測定が合格した記録の無い `numeric` の基準は、`met` でも `unverified` と出す。`unverified` の項目と、この記録の無い `numeric` の基準は開示にも出す。

### 実行指示

役割が `instruction` のまとまりは goal の項目でないので、完了の条件に入らない。`next` は `goal_coverage` の手に、まだ報告していない実行指示の `id` と原文、run の記録の場所を付ける。司令塔は `record-hand --instruction '{"id":…,"met":true|false,"rows":[<seq>],"note":…}'` で、根拠にした run の記録の行を挙げる。loom は、まとまりが実行指示であることと行が今の run に在ることを照らす（`met: true` には 1 行以上）。行の中身が指示を満たすかは照らさない。報告は、実行指示ごとに原文と結果を開示に出す。記録が無ければ「確かめていない」と出し、run は止めない。

### 分類の誤り

- 実行指示を成果か制約に分類して項目にした場合: 案内に従う層 `goal` の指摘は、依頼文からの `basis` と `claim_kind: doc_mismatch` を持つときに段の記録に入り、既存の `goal_layer_finding` で run を終える。この形にならない場合は[限界](#限界)のとおり。
- 成果を実行指示に分類した場合: 完了の照合では見つからない。原文が開示に出るので、利用者が気づける。

### 限界

- 判定は audit の読みによる。goal の `constraints` は項目でないので照らさない。
- 作業の進め方を誤って項目にしても、`goal_layer_finding` で終わらないことがある。
  - 確認役が層 `goal` の指摘に `agree` しなければ、項目は `undetermined` になり `insufficient_evidence` で止まる（確認役は 2 つの文が食い違うかで判じるので、起こりうる）。種類が `numeric`・`none` の基準で確認が `unverifiable` なら `unverified` で、開示して完了を止めない。
  - `agree` しても、指摘が段の記録に入らなければ（`basis` が無い、引用が合わない、`claim_kind` が `doc_mismatch` でない）、項目は普通の欠けと同じに扱う。`unmet` なら[開き直す層](#開き直す層)の規則で、上の段の並べ直しか最後の段の回し直しに流れる。
- `numeric` の基準は測定の結果で完了を止めない。playbook の run には実装の後の測定の手が無く、記録が在って不合格でも報告に出すだけになる。
- `prd`・`spec` の段の欠けは、最後の段まで進んでから並べ直しになる。
- `impl` を外して最後の段が `test` になる todo では、テストにも上の層にも表せない項目は `unmet` になり、未達で終わる。

## 判断ログ

`init`（mode 選択）・`answer`・`dismiss`・`config` の司令塔の判断を `ledger` の `H.decide(L, ...)` で、出来事（種類 `decision_<kind>`）と判断ログの行を対にして記録する。

## description の競合解消

- Claude Code でモデルが読む description は router だけ（#341）。Codex で隠したスキルの description が文脈から外れるかは未確認で、残りうる（下の「未確認の前提」）。router の description が、通しの依頼（作る・直す・確かめる・計画にする）と、索引の playbook に振り分ける単体の依頼の両方の入口になる。
- 兄弟の description は利用者の `/` の一覧にだけ出る。兄弟はそれぞれ単一責務の依頼だけを書き、依頼例の重複を持たない（router の依頼例とも重ねない）。loom の流れの 11 の兄弟（goal・design・test・implement・verify・audit・probe・retro・locate・ledger・issue）は、通しの依頼（`loom:router`）を対象外として明記する。prd-spec と fm-run は loom の流れの外の単体の依頼だけを持つので、この対象外を書かない。

## 入口と playbook（#341）

loom.md の [入口と playbook（#341）](../../../../../docs/design/loom.md#入口と-playbook341) の細部。方式の判断・一次の事実・退けた案は loom.md が持ち、ここでは SKILL.md と CLI の形・許可・テスト・実装で変えるものを決める。

### 兄弟の本文の出し方

- 兄弟の本文は、ledger の CLI の `body` のコマンドで出す：`node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <ディレクトリ名>`。`[SKILL_DIR]` は、そのコマンドを書いた SKILL.md のスキルのディレクトリ（今の各スキルの `node [SKILL_DIR]/scripts/...` と同じ書き方）。司令塔はその出力の手順に従う。
- `body` の出力（静的に決まるので CLI が組む）：
  - 1 行目は `SKILL_DIR=<兄弟のディレクトリの実体の絶対 path>`。
  - 続けて兄弟の SKILL.md の frontmatter を除いた本文。本文の中の `[SKILL_DIR]` は 1 行目の path に置き換えて出す。相対のリンク（`references/design.md` など）は 1 行目の path から解く（router の手順の頭に 1 文で書く）。
  - 出力は Bash の結果に全文が載る大きさに収める。Bash の結果に載るのは既定で約 30,000 字までで、超えた分はセッションのディレクトリのファイルに置かれ、モデルは Read で読み直す（[tools-reference](https://code.claude.com/docs/en/tools-reference) の Output limits）。そうなると作業ディレクトリの外の Read の経路に戻るので、`body` の出力の上限を 30,000 字とし、超える本文は出さずに終了コード 0 以外で返す（止まる）。今の最大は prd-spec の SKILL.md の 15,053 字（2026-12-09 に `wc -m` で測った）で、`[SKILL_DIR]` の置き換えで増える分を足しても半分ほど。上限はテスト F で照らし、超えたら本文を references に分ける（best-practices の段階的開示）。
  - 引数は `^[a-z0-9-]+$` に合い、ledger の隣（`../`）にそのディレクトリと `SKILL.md` があるときだけ受ける。それ以外は終了コード 0 以外で、理由を 1 行で返す。名前を固定の一覧と比べない（ディレクトリを読んで決める）。
- 使う所：router の並びの 7（goal・design・test・implement・verify・audit・issue）と playbook の 13、audit・design → goal、audit・retro → probe。どの SKILL.md も「呼ぶ」の節の頭に上のコマンドを 1 回書き、表には名前だけを書く。
- 名前つき Workflow の呼び出し（`Workflow({ name: "loom:<name>-run" })`）と、Workflow の役に渡す `skillDir` は変えない。Skill tool を通らないため。

### 許可

- `body` は Bash の `node` の呼び出しで、今の loom の流れが段ごとに流している各スキルの CLI（`node [SKILL_DIR]/scripts/<x>-cli.mjs`）と同じ種類の許可で通る。#341 は新しい種類の許可を足さない。足す allow rule は呼ぶ側ごとの 4 つで、今 loom の各スキルの CLI を規則で通している利用者は、これを足す（README に書く）。作業ディレクトリの外のファイルを Read で読む経路を作らない（[permissions](https://code.claude.com/docs/en/permissions)：file tool の読み取りは作業ディレクトリと追加のディレクトリの外では確認が要り、`permissions.blockReadsOutsideWorkingDirectories` が真なら拒まれる）。
- **allow rule の形。** Bash の規則はコマンドの文字列の全体に当てて照らし、`*` は空白を含む任意の文字列に当たり、規則の中のどこにも置ける（[permissions](https://code.claude.com/docs/en/permissions) の Wildcard patterns と Compound commands）。流れるコマンドは `node <呼ぶスキルのディレクトリ>/../ledger/scripts/ledger-cli.mjs body <名前>` で、呼ぶ側（router・audit・design・retro と、`body` で出された本文の中の行）ごとに `<呼ぶスキルのディレクトリ>` が変わる。そこで規則は呼ぶ側のディレクトリ（`loom`・`audit`・`design`・`retro`）を固定した 4 つにし、`*` は末尾の引数にだけ置く：`Bash(node <plugin の skills の絶対 path>/<呼ぶ側>/../ledger/scripts/ledger-cli.mjs body *)`。`<plugin の skills の絶対 path>` は install 先の実体の path で、`body` の 1 行目の `SKILL_DIR=` もこの下の実体の path を出すので、`body` で出した本文の中の行（audit・design・retro の行）もその呼ぶ側の規則に当たる。
  - コマンドの文字列を 1 つにする案は退ける。`[SKILL_DIR]` は呼ぶ側のディレクトリを指す書き方で（今の各スキルの CLI と同じ）、ledger の path を 1 つに書くには SKILL.md に別の置き換えの記法を足すか、モデルに path を正規化させることになり、後者はモデルの読みに残る。
  - path の区画に `*` を置く案（呼ぶ側の 1 区画を `*` にした 1 つの規則）は退ける。`*` は空白・区切りの `/`・`..` を含む任意の文字列に当たるので、`node <skills>/../../<repo>/x.js /../ledger/scripts/ledger-cli.mjs body a` のように、install 先の外の JS を流すコマンドにも当たる。create と update では implement が repo に JS を書くので、実際に起こりうる。
  - 末尾の `*` は `body` の引数にだけ当たる。流すファイルは規則の固定の部分（install 先の ledger の CLI）で決まり、引数は CLI が `^[a-z0-9-]+$` で照らす。複合のコマンドは部分ごとに照らされるので、`&&` などで別のコマンドを足した形には当たらない。
  - 照らし方はテストの C の行（`body` の行の形と、規則に当たること）。
- `allowed-tools` は置かない（loom.md の退けた案）。今の loom のスキルも置いていない。
- **許可が得られないとき。** `body` が拒まれるか、終了コードが 0 以外のときは、司令塔は本文を推測で補わず、Read でも読まず、その段で止めて報告する。報告には、出せなかった名前、拒まれたか失敗したかと CLI の理由の行、通すための allow rule（上の「allow rule の形」の 1 つ。`<plugin の skills の絶対 path>` は `SKILL_DIR=` の行か、呼ぶ側のディレクトリの親から埋める）を載せる。この止まり方を router の SKILL.md の手順に 1 文で書き、audit・design・retro の「呼ぶ」の節は「本文を出せなければ止まって報告する」とだけ書く。各スキルの CLI が拒まれたときの今の止まり方と同じ扱い。
- **完了の条件に数えない。** 許可の確認の出方とモデルが `body` の出力に従うことは、Claude Code の許可の仕組みとモデルの振る舞いで、#341 の完了の条件に数えない（利用者の決定、2026-12-09）。手作業の transcript の確かめも置かない。上の「許可が得られないとき」の止まり方は SKILL.md の規則として置く。

### Codex で隠す

- router を除く 19 のスキルに `agents/openai.yaml` を置き、`policy.allow_implicit_invocation: false` にする（[build-skills](https://learn.chatgpt.com/docs/build-skills)：置き場はスキルのディレクトリの `agents/openai.yaml`、既定は `true`、`false` なら Codex は依頼から暗黙には呼ばず、`$skill` の明示の呼び出しは残る）。中身は `policy` の 1 区画だけにし、`interface` と `dependencies` は置かない（どの欄が必須かは文書に無く、要るのは暗黙の呼び出しを止めることだけ）。
- router には置かない（既定の `true` のまま）。
- 置き場は `plugins/loom/skills/<dir>/agents/openai.yaml`。Codex の marketplace（`.agents/plugins/marketplace.json` の `./plugins/loom`）と `.codex-plugin/plugin.json` は変えない。`.agents/skills/<dir>` は symlink なので同じファイルが見える。前例は `plugins/notion/skills/notion-organize-knowledge/agents/openai.yaml`（`true` の例）。
- prd-spec は `agents/` に役の手引き（`*.md`）を持つ。`openai.yaml` はその隣に置き、`*.md` を数える既存の検査（role-map との照合など）に入らないことをテストの担当が確かめる。fm-run は `agents/` を持たないので新しく作る。
- Codex でも兄弟の本文は `body` で出す（node を流すだけ）。

### 名前つき Workflow の meta

利用者の決定（2026-12-09）：#341 の中で、Workflow 9 本の `meta.description` と `whenToUse` を最小にし、呼び出し候補に残る文字を減らす。縮めた形は、Workflow の書き方の正本（[skill-writing-guide](../../../../skill-creator/skills/skill-creator-best-practices/references/skill-writing-guide.md#meta-の任意フィールドと-agent-の-opts) の `whenToUse`：args が無いと落ちる script は、どのスキルから呼ぶかと「直接は起動しない」を書く）から外れない形にする。

- 名前で呼ぶのに要るのは `meta.name`（`<plugin>:<meta.name>` で解く）と、空でない literal の `meta.description` だけ。Claude Code は `meta` を `name` と `description` を持つ literal の object にすることを求め、literal でない値を含むと `/<name>` を補完から外す（[workflows](https://code.claude.com/docs/en/workflows) の Edit a saved script。description が無いときの振る舞いは書かれていない）。workflow plugin の runner は `meta requires name and description` で拒む（`dynamic-workflow-runner/scripts/runtime/source.mjs:38`）。
- そこで `meta.name`・`phases`・`requirements`・`limits` は変えず、`meta.description` を `'<呼ぶスキルのディレクトリ名> の波を流す'`、`whenToUse` を `'<呼ぶスキルのディレクトリ名> から呼ぶ。直接は起動しない'` の 1 文ずつにする（例 `'goal の波を流す'` と `'goal から呼ぶ。直接は起動しない'`）。9 本はどれも args の波の行か workspace を要るので、全てに `whenToUse` を置く（今は prd-spec.js だけが持つ）。prd-spec.js の今の `whenToUse` にある呼び直しの手順は、prd-spec の SKILL.md の「## 中継」が正本で、写しだったので落とす。
- 残る文字は 9 本で 286 字（前は 1,085 字。2026-12-09 に、前は `git show origin/main:plugins/loom/workflows/<f>.js`、後は今のファイルの description と whenToUse の文字数を足した）。`phases` の `detail` は承認と進みの表示に出るもので、2026-12-09 の session の候補一覧には出ていなかった（一覧に出たのは description と whenToUse）。
- 既存の検査との関係：`tests/workflow-callers.test.mjs` は名前と Codex の分類だけを照らし、description を見ないので変えない。`tests/workflow-source-native-meta.test.mjs` と各スキルの meta のテスト（`loom-locate-workflow.test.mjs` など）は name・phases・requirements・limits を照らし、description を見ないので変えない。runner の `source.mjs` の空でない description の要求は満たす。

### router の SKILL.md の形

| 節 | 中身 |
|---|---|
| frontmatter | `name: router`、description（下の条件）。`disable-model-invocation`・`user-invocable`・`allowed-tools` は置かない |
| 手順の頭 | 依頼を通しか単体に振り分ける段。通しなら `CLI playbooks` から選ぶか、`plan`・名指し・続きのときだけ mode の手順、単体の索引（`## playbook`）に当たれば `body <名前>` の出力に従う。どちらにも当たらなければ、当てはまる流れが無いと返す。続けて `body` の書き方・出力の 1 行目の読み方・出せないときの止まり方を 1 文ずつ |
| `## 呼ぶ`（見出しの文は今のまま） | 並びの段のスキル 7（goal・design・test・implement・verify・audit・issue。`retro` は自動起動しないため含めない）の行。表の 1 列目の見出しは `呼ぶ`（2 列目の見出しは今のまま）、1 列目の値はディレクトリ名を backtick で囲んだもの（`` `goal` ``）。audit・design・retro の `## 呼ぶ` も同じ形。CLI の `next` が返す `skill` の値がこの 1 列目の名前で、`body` に渡す |
| `## playbook` | 索引。表の見出しの行は `\| playbook \| いつ使うか \|`。1 行が 1 playbook で、1 列目はディレクトリ名を backtick で囲んだもの、2 列目は 1 文。行は router と fm-run の内部スキルを除く `plugins/loom/skills/` の全てのディレクトリ（goal・design・test・implement・verify・audit・retro・probe・locate・ledger・prd-spec・fm-run・issue の 13）。依頼が通しの依頼でなく、行の「いつ使うか」に当たるときだけ、その名前で `body` を流して従う |

description の条件：
- 1,024 字以内（[best-practices](../../../../skill-creator/skills/skill-creator-best-practices/references/best-practices.md) の必須ルール）。要の用途を前に置く。
- 通しの依頼の例と、索引の playbook の入口になる語（目標の固定・設計だけ・テストだけ・実装だけ・検証と再現・網羅の検査・問いの検証・振り返り・ファイルの特定・status の読み出し・要求文書と仕様書・形式検証）を含む。prd-spec と fm-run の今の description が取っていた依頼（PRD・要件定義・仕様書・形式検証・SMT の語を含む依頼）を落とさない。依頼例を「」で書くときは兄弟の依頼例と同じ文にしない（E の重複の照合）。
- `対象外:` を持つ（1 体で 1 回で済む小さな変更、このリポジトリの差分・PR のレビュー）。
- 語を含むかは静的なテストにしない。語が並んでいることは、その依頼で router が選ばれることの代理の指標でしかないため（[skill-design-patterns](../../../../../docs/design/skill-design-patterns.md#機械で確かめる) の、代理の指標を根拠にしない行）。選ばれることは trigger の eval で確かめる（[best-practices](../../../../skill-creator/skills/skill-creator-best-practices/references/best-practices.md) §6「description 最適化ループ」）。prd-spec の `evals/trigger-evals.json` を router の `evals/trigger-evals.json` に移し、13 の playbook と 4 つの mode のそれぞれに選ばれるべき依頼を 1 つ以上足す（移したのは #341 の「実装で変えるもの」。その表の数は当時の 12 と 3）。移すときは全ての行のラベルを router の立場で判じ直す。prd-spec の負例でも、loom の別の playbook や mode に当たる依頼は router の正例になる（例：「仕様書どおりに UserService クラスを実装して」は prd-spec には負例、router には implement か create に振り分ける正例）。router の負例として残すのは、loom のどの流れにも当たらない依頼（description の `対象外:` に当たるものを含む）だけ。eval は LLM の実行なので `make test` には入れず、description を変えたときに流す。

兄弟の frontmatter は `disable-model-invocation: true` を足すだけで、description は残す（利用者の `/` の一覧に出る。リポジトリの規則で必須）。description の中の「（loom）」は「（loom:router）」にする。

### 隠したスキルを利用者が直接呼ぶ

`/loom:audit` などは今のまま呼べる（`disable-model-invocation` は利用者の呼び出しを止めない）。呼ばれた audit が probe を使う所は `body probe` で出すので、利用者の発言に `/loom:probe` が無くても止まらない。`/loom:loom` は無くなり、別名を置かない。

### 破壊的な変更と移行

- `/loom:loom` と、モデルによる `loom:<兄弟>` の呼び出しが無くなる。移行の手順と別名は書かない（[agent-work](../../../../../docs/guidelines/agent-work.md#最小の成果を同じファイルで育てる)）。
- `stateDir` の置き場・契約ファイル・台帳の形は変わらない（ディレクトリ名を変えないため）。前の版で作った `stateDir` はそのまま読める。これは互換のための作業でなく、変えないことの結果。
- 圧縮の後の振る舞いは変わる。Skill tool で読み込んだ本文は、圧縮の後に先頭の 5,000 tokens まで（全体で 25,000 tokens まで、新しく呼んだものから）付け直される（[skills の Skill content lifecycle](https://code.claude.com/docs/en/skills)）。`body` の出力（Bash の結果）は、[context-window](https://code.claude.com/docs/en/context-window) の What survives compaction の表に行が無く、付け直されると書かれていない。Read したファイルは最大 5 つが読み直されるが、Bash の結果はこれに当たらない。今は兄弟の本文も付け直されるが、#341 の後に付け直されるのは router の本文だけになる。playbook の本文は hook で戻す（[圧縮の後の規則](#圧縮の後の規則342)）。
- plugin の version は公開の操作（`manage-marketplace-plugin`）で上げる。

### テストで示す振る舞い

照らすのは `tests/loom-router.test.mjs`（複数のスキルのファイルを読むので、配布物に入らない直下の `tests/`）と、ledger の `body` は `plugins/loom/skills/ledger/scripts/cli.test.mjs`。検査は、スキルのディレクトリを引数に取る関数にし、本物の木で正例を、fixture の木で負例を流す（新しい検査が落ちることを入れる前に示す規則）。

**走査の範囲（C と E で同じ）。** plugin `loom` の、全ての `SKILL.md` の本文（frontmatter の後）、`skills/*/scripts/*.mjs`（`*.test.mjs` を除く）、`workflows/*.js`。E はこれに `plugins/loom/README.md`・直下の `README.md`・2 つの `plugin.json`・2 つの marketplace の定義を足す。`references/*.md` と `docs/` は数えない。設計の文書は名前を経緯と fixture の説明として持つため（このファイルも）。実行中に読まれうる references の呼び出しの文は「実装で変えるもの」で直し、照合はレビューで見る。fm-run は C の本文の照合から外す（下の「未決」の 1。外したことはテストの中に理由つきで書く）。

**A. 隠していること（frontmatter）**

| 入力 | 期待 |
|---|---|
| 本物の `plugins/loom/skills/` | `disable-model-invocation: true` を持たないスキルがちょうど 1 つで、その `name` が `router`。`user-invocable: false` を持つスキルが無い |
| fixture：兄弟の 1 つから `disable-model-invocation: true` を外す | そのスキル名を挙げて落ちる |
| fixture：兄弟の 1 つを `user-invocable: false` だけにする | 隠れていない（description が残る）として落ちる |
| fixture：兄弟の 1 つに `user-invocable: false` を足す（両方の欄） | 利用者の呼び出しを失うとして落ちる |
| fixture：router に `disable-model-invocation: true` を足す | 入口が隠れたとして落ちる |
| fixture：`plugins/loom/skills/` に frontmatter の欄の無い新しいスキルを足す | そのスキル名を挙げて落ちる |
| 本物の `plugins/loom/skills/`（Codex） | router を除く全てのスキルが `agents/openai.yaml` を持ち、`policy` の `allow_implicit_invocation` が `false`。router の `agents/openai.yaml` は無い |
| fixture：兄弟の 1 つの `agents/openai.yaml` を消す | そのスキル名を挙げて落ちる |
| fixture：兄弟の 1 つの値を `true` にする | 落ちる |
| fixture：`policy` の外（`interface` の下など）に `allow_implicit_invocation: false` を書く | 落ちる（区画を見て読む） |
| fixture：router に `allow_implicit_invocation: false` の `agents/openai.yaml` を置く | 入口が隠れたとして落ちる |
| fixture：新しいスキルを足し、`agents/openai.yaml` を置かない | そのスキル名を挙げて落ちる |

**B. 索引と実在の 1 対 1**

| 入力 | 期待 |
|---|---|
| 本物の router の SKILL.md | `## playbook` の行の名前の集合が、`plugins/loom/skills/` のディレクトリから `loom`（router）と、fm-run の SKILL.md が内部スキルとして挙げる名前（`loom:fm-*`）を除いた集合と等しい。どの行も「いつ使うか」が空でない。どの行の名前でも `body` が終了コード 0 で本文を出す |
| fixture：locate の行を消す | 足りない名前 `locate` を挙げて落ちる |
| fixture：実在しない `foo` の行を足す | 余る名前 `foo` を挙げて落ちる |
| fixture：`fm-extract` の行を足す | 内部スキルとして落ちる |
| fixture：同じ名前の行が 2 つ | 重複として落ちる |
| fixture：「いつ使うか」が空 | 落ちる |
| fixture：skills に新しいディレクトリ `bar` を足し、索引に足さない | 足りない名前 `bar` を挙げて落ちる |

**C. 兄弟を読む形（INV-5 と呼び出しの文）**

| 入力 | 期待 |
|---|---|
| 本物の全ての SKILL.md | `## 呼ぶ` の 1 列目の名前から作ったグラフが、今の許した辺（router → 7（goal・design・test・implement・verify・audit・issue）、audit → goal・probe、retro → probe、design → goal）に含まれ、循環が無い。router の辺はちょうど 7。`## 呼ぶ` を持つ SKILL.md は節の中に `ledger-cli.mjs body` の行を持つ |
| 本物の `scripts/loom-core.mjs` | `decide` が返しうる `skill` の値（ソースの `skill: '<名前>'` の literal の集合）が、全て router の `## 呼ぶ` の行にある |
| 本物の走査の範囲（上） | 自分以外のスキルの公開名を指す `loom:<名前>` が無い。`loom:<名前>-run` のような Workflow の名前は数えない。scripts を含めるのは CLI の止まりの文も、workflows を含めるのは役の prompt も、読み手が従うため |
| 本物の走査の範囲 | 兄弟の `SKILL.md` を Read で読ませる path（`../<名前>/SKILL.md`）が無い |
| 本物の全ての SKILL.md と `plugins/loom/README.md` | `ledger-cli.mjs body` を含む行のコマンドが全て `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body ` で始まる。`[SKILL_DIR]` をそのスキルのディレクトリの実体の絶対 path に置き換えたコマンドが、README に書いた allow rule（呼ぶ側ごとの 4 つ）の `<plugin の skills の絶対 path>` を `plugins/loom/skills` の実体の絶対 path に置き換えた規則のどれかに当たる（規則の `*` を任意の文字列として照らす）。どの規則も `*` を末尾の引数にだけ持つ |
| fixture：audit の本文の `body` の行を `node [SKILL_DIR]/scripts/../../ledger/scripts/ledger-cli.mjs body probe` にする | `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body ` で始まらないとして落ちる（呼ぶ側を固定した規則にも当たらない） |
| fixture：README の allow rule を router の `Bash(node <plugin の skills の絶対 path>/loom/../ledger/scripts/ledger-cli.mjs body *)` だけにする | audit・design・retro の行が当たらないとして落ちる |
| fixture：README の allow rule に、path の区画を `*` にした `Bash(node <plugin の skills の絶対 path>/*/../ledger/scripts/ledger-cli.mjs body *)` を置く | 末尾の引数の外に `*` があるとして落ちる（install 先の外の JS を流すコマンドにも当たるため） |
| fixture：audit の本文に「`loom:probe` を呼ぶ」 | 落ちる（隠したスキルを Skill tool で呼ぶ形が残る） |
| fixture：audit の scripts の拒否の文に「先に loom:goal の next を実行する」 | 落ちる |
| fixture：workflows の役の prompt に「`loom:audit` を呼ぶ」 | 落ちる |
| fixture：router の本文に `[SKILL_DIR]/../goal/SKILL.md` を読む文 | 落ちる（Read の経路） |
| fixture：`## 呼ぶ` の行が今の `` `loom:goal` `` の形 | 名前の形でないとして落ちる |
| fixture：probe の `## 呼ぶ` に `` `audit` `` | 許した辺の外として落ちる |
| fixture：goal → design と design → goal | 循環として落ちる |

**D. 通しの流れが変わらないこと**

- create・update・review の並びと差し戻し、実装の前の関門を照らす今のテスト（`tests/loom-router.test.mjs`・`tests/loom-verify.test.mjs`）と、audit を単体で流す今のテスト（`tests/loom-audit-probe.test.mjs`）が、期待を変えずに通る。#341 が scripts で変えるのは、止まりの文の文言と ledger の `body` の追加だけで、並び・契約・Workflow を変えないので、これらが同じ結果を返すことが、流れが変わらないことの機械の証拠になる。書き直すのは、表の形が変わる INV-5 の照合（C）と、文言を照らす 5 か所の期待の文（「実装で変えるもの」）だけ。
- C の 2 行目（`decide` の `skill` の値が全て `## 呼ぶ` の表にある）と B の `body` の実行で、CLI が返す段から出す本文が欠けないことを照らす。

**E. 入口の description と参照**

| 入力 | 期待 |
|---|---|
| router の description | 1,024 字以内で、`対象外:` を持つ。今の依頼例の重複の照合（`LOOM_NAMES` の 12）を、router を含めて通る |
| 走査の範囲（E の分） | `loom:loom` が 0 件 |

**F. ledger の `body`**

| 入力 | 期待 |
|---|---|
| `body audit` | 終了コード 0。1 行目が `SKILL_DIR=` と audit のディレクトリの実体の絶対 path。続く本文が audit の SKILL.md の frontmatter の後と、`[SKILL_DIR]` を置き換えたことを除いて一致し、`[SKILL_DIR]` が残らない。frontmatter の行（`name:`・`description:`）を含まない |
| `body` を `.agents/skills/ledger` の symlink 越しの path と `plugins/loom/skills/ledger` の path の両方から流す | 1 行目の path が同じ実体を指す |
| 13 の playbook と `loom` の全ての名前 | どれも終了コード 0 |
| `body foo`（無いディレクトリ） | 終了コード 0 以外、理由の 1 行、本文を出さない |
| `body ../x`・`body /etc`・`body audit/..`・`body Audit`・引数なし | 終了コード 0 以外、本文を出さない |
| fixture：`SKILL.md` の無いディレクトリ | 終了コード 0 以外 |
| 13 の playbook と `loom` の全ての名前 | 出力が 30,000 字以下 |
| fixture：frontmatter の後が 30,001 字の `SKILL.md` | 終了コード 0 以外、本文を出さない |

**G. 名前つき Workflow の meta**

| 入力 | 期待 |
|---|---|
| 本物の `plugins/loom/workflows/*.js` | どの `meta.description` も `^([a-z0-9-]+) の波を流す$` に、どの `whenToUse` も `^([a-z0-9-]+) から呼ぶ。直接は起動しない$` に合い、2 つの名前が同じで、そのディレクトリが `plugins/loom/skills/` にあり、そのスキルの SKILL.md が `loom:<meta.name>` の名前の呼び出しを持つ。`meta.name` の集合が今の 9 つ（`workflow-callers.test.mjs` の 8 と `prd-spec-run`）と等しい |
| fixture：description を長い文に戻す | 落ちる |
| fixture：`whenToUse` を消す | 落ちる（書き方の正本の要求） |
| fixture：description と `whenToUse` の名前が違う | 落ちる |
| fixture：description と whenToUse が `audit` なのに audit の SKILL.md に `loom:goal-run` の呼び出しが無い | 食い違いとして落ちる |
| fixture：description を空にする | 落ちる（runner の要求とも合わない） |

**テストに含めないこと。** モデルが `body` の出力に従うこと、許可の確認の出方は、仕組みの側の振る舞いなので、テストにも完了の条件にもしない（上の「許可」）。

### 実装で変えるもの

| ファイル | 変えること |
|---|---|
| `plugins/loom/skills/ledger/scripts/ledger-cli.mjs` | `body` のコマンドを足す（上の出力と拒否） |
| `plugins/loom/skills/ledger/SKILL.md`・`references/api.md` | 人が使う入口に `body` を足す（CLI の節と、description の「人が使う入口は … 読むだけの CLI に限る」の文） |
| `plugins/loom/skills/loom/SKILL.md` | `name: router`、description（上の条件）、手順の頭、`## 呼ぶ` の表を名前の形に、`## playbook` の索引、手順の中の `loom:goal`・「対応するスキルを実行する」を `body` で出して従う形に |
| 兄弟 12（goal・design・test・implement・verify・audit・retro・probe・locate・ledger・prd-spec・fm-run）の `SKILL.md` | frontmatter に `disable-model-invocation: true`。description の「（loom）」を「（loom:router）」に |
| `audit`・`design`・`retro` の `SKILL.md` | `## 呼ぶ` の表を名前の形に、節の頭に `body` の行と出せないときの止まり方。本文の `loom:goal`・`loom:probe` の呼び出しを `body` で出して従う形に |
| `audit/scripts/audit-cli.mjs:85`・`:87`、`design/scripts/design-cli.mjs:136`、`implement/scripts/implement-core.mjs:198` | 止まりの文の `loom:goal`・`loom:test` をディレクトリ名（`goal`・`test`）にする。今の文を照らす `audit/scripts/cli.test.mjs:27`・`:33`・`:52` と `design/scripts/flow.test.mjs:21`・`:27` の期待の文も合わせる |
| `audit/references/design.md:22`・`:82`、`retro/references/design.md:9`・`:15`・`:22`、`goal/references/design.md:316` | `loom:goal`・`loom:probe` の呼び出しの文を `body` で出して従う形に |
| 兄弟の本文（`audit`・`design`・`locate`・`implement`・`test`・`verify`・`retro`・`probe` のうち本文に `loom:<スキル名>` がある所） | スキル名の言及をディレクトリ名にする（C の 3 行目） |
| router を除く 18 のスキル | `agents/openai.yaml` を足す（`policy:` の下に `allow_implicit_invocation: false` だけ） |
| `plugins/loom/workflows/*.js`（9 本） | `meta.description` を `'<呼ぶスキル> の波を流す'` に、`whenToUse` を `'<呼ぶスキル> から呼ぶ。直接は起動しない'` にする（prd-spec.js は置き換え、ほかの 8 本は足す） |
| `prd-spec/evals/trigger-evals.json` | router の `evals/trigger-evals.json` に移し、全ての行のラベルを router の立場で判じ直し、12 の playbook と 3 つの mode に選ばれるべき依頼を足す |
| `locate/evals/evals.json`・`fm-run/evals/evals.json`・`prd-spec/evals/evals.json` | 「<スキル> が発動し」の期待を「router が <playbook> に振り分け」に直す。手順と出力の期待は変えない |
| `docs/design/verification-split.md:103` | fm-run の `disable-model-invocation` の欄を `true`（`loom:router` の playbook）に |
| `plugins/loom/README.md` | 収録スキルの表（router だけを通常入口、ほかは playbook として `disable-model-invocation: true` と書く）、使い方を `/loom:router` に。`body` の allow rule（「許可」の「allow rule の形」の 1 つ）を書く |
| `plugins/loom/.claude-plugin/plugin.json`・`plugins/loom/.codex-plugin/plugin.json`・`README.md`（直下） | 「router loom」を「router（`loom:router`）」に（2 つの plugin.json の共通欄は L2 が一致を照らす） |
| `tests/loom-router.test.mjs`・`plugins/loom/skills/ledger/scripts/cli.test.mjs` | A〜G の検査を足し、INV-5 の照合を名前の形で読むように書き直す |
| `docs/design/loom.md`・このファイル | この設計（済み） |

変えないもの：上の外の `scripts/`、`workflows/` の meta の description と whenToUse の外、`.agents/skills/` の symlink、fm-* の 6 つ（既に隠している）。`tests/verification-inv.test.mjs` の `routerSkills: ['fm-run']` は fm-run に `disable-model-invocation` を求めないだけで、持つことを拒まないので変えない。

### 未決（利用者の判断が要る）

#341 の完了の条件を止めない。Workflow の description・Codex・手作業の確かめの 3 つは利用者が決めた（2026-12-09。上の各節）。

1. **fm-run から内部スキルを呼ぶ経路 1。** fm-run の SKILL.md の「内部スキルの起動方法」の経路 1（`/loom:fm-*` を明示して呼ぶ）は、一次の文書によれば、利用者の発言にその名前が無い限り Claude Code が止める。経路 2（内部スキルの SKILL.md を参照する subagent）で動くので #341 の流れは止まらないが、毎回 1 度止められてから経路 2 に移る。`docs/design/verification-split.md` の未確認の前提（内部スキルの明示の呼び出しが機能するか）にも答えが出た。別の Issue で経路 2 を既定にするか。

### 未確認の前提

| 前提 | 確かめ方 | 偽なら |
|---|---|---|
| `permissions.blockReadsOutsideWorkingDirectories` は file tool と読み取り専用の Bash のコマンドに効き、`node` で流す CLI が自分の置き場のファイルを読むことは止めない（文書はこの設定を file tool の読み取りと読み取り専用のコマンドについて述べる） | 仕組みの側の振る舞いで、テストにしない | 今の各スキルの CLI も同じ置き場の scripts を node で流すので、#341 の前から止まっている。README に追加のディレクトリの設定を書く |
| sandbox を有効にした環境で、`node` が install 先のファイルを読める | 仕組みの側の振る舞いで、テストにしない | 同上 |
| Codex が plugin の中のスキルの `agents/openai.yaml` を読む（文書は plugin の中のスキルについて述べない。リポジトリの前例は notion の 1 件） | 仕組みの側の振る舞いで、テストにしない | Codex では隠れない。Claude Code の側は変わらない |
| Codex で `allow_implicit_invocation: false` のスキルの description が文脈から外れる（文書は暗黙に呼ばないことだけを述べる） | 同上 | 呼ばれないが、description の文字は文脈に残る |

## 圧縮の後の規則（#342）

圧縮の後に、router の本文は Claude Code が付け直す。`body` で出した playbook の本文は Bash の結果なので消える。plugin の hook（`hooks/hooks.json` と `hooks/playbook-memory.mjs`）がこれだけを戻す。

| 決めること | 判断 | 理由 |
|---|---|---|
| 記録 | `PostToolUse`（Bash）で、`body` が実際に出した本文の `SKILL_DIR=` の行から名前を取り、`${CLAUDE_PLUGIN_DATA}/playbooks/<session_id>` に 1 行足す。subagent（`agent_id` がある）は除く | 拒まれた・失敗した `body` を数えない。会話の transcript は形式が内部のもので版ごとに変わると文書にあるので読まない。ledger の CLI は何も書かないまま保つ |
| 戻す時 | `SessionStart` の `compact` | 圧縮の後の文脈に足せる。`PreCompact` の出力は要約への指示になり、本文は残らない |
| 戻すもの | 新しく読んだ順に、丸ごと入る本文。入らない名前は `body` のコマンドだけを挙げる。本文は途中で切らない。2 本は別のプロセスが出すので、片方が欠けるか組が違うときに気づけるよう、各本の見出しに組の名前と出し直し方を書く | 索引と path だけでは、読み直すまで規則が効かない |
| 上限 | 1 つの hook の出力の字数と本数を `playbook-memory.mjs` の `PART_LIMIT` と `PARTS` で決める。`[SKILL_DIR]` は展開しない | Claude Code は 1 つの出力が 10,000 字を超えると本文をファイルに置く。今の本数で最長の prd-spec まで入る。path を展開しないのは、量を install 先に依らせないため |
| router | 戻さない。最後の節まで文脈に無ければ `body loom` で出すよう 1 行で伝える | Claude Code 2.1.357 は 19,628 字の router の本文を全て付け直した。文書は各スキルの先頭の 5,000 tokens までとするので、版や本文の長さで欠けうる |
| 失敗 | 終了状態 0 で何も出さない。記録の無いセッションにも出さない | 利用者の作業を止めない |

router だけを使い `body` を流していない会話には何も出さない。fork した会話は `session_id` が変わるので、fork の前の記録は引き継がない。loom の作業が終わった会話でも、圧縮のたびに戻す（終わりを hook からは決められないので、頭の文で続きの作業に限ると伝える）。

テストは `tests/loom-playbook-memory.test.mjs`。実際の圧縮では次のように確かめる。

1. `claude --plugin-dir plugins/loom` で router を呼び、`body goal` を 1 回出させて `/compact` を流す。
2. ツールを使わずに答えるよう頼み、goal の本文の後ろにだけある規則（例: 照合役の提出が試行の上限まで落ちたときの問いの id）を聞く。
3. `hooks/` を除いた写しで同じことをすると、goal の規則は答えられない。

## テストの検出力（#326）

loom.md「スキル loom」の並びの「verify（実装の前のテストの実行）」と、「verify が落ちた後に retro」の細部（Issue #326）。実装の前の実行と変異の中身は [verify の詳細設計](../../verify/references/design.md#テストの検出力326) が持つ。

### テストの argv

`init` に `--test '<JSON 配列>'`（任意、1 つ）を足し、台帳の `test`（argv か null）に持つ。形の照らし方は `--check` と同じ。`--test` があれば `openLedger(import.meta.url, stateDir, { outsideOf: repo })` で開き、`stateDir` が repo の中なら拒む（verify が repo を写すと自分を写すため。照らすのはここ 1 か所）。verify を `init` で開くときに、呼び出しの引数の `test` として渡す（test には渡さない。test の詳細設計）。無い run では、実装の前の関門を飛ばし、`complete` の報告の `notes` に verify の `unseen` が載る（下の「報告」）。ただし goal に振る舞い不変の基準があれば、create と update は goal の直後に `blocked`（`cause: 'invariant_without_test'`）で止まる（#327。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。

### 実装の前の関門（`decide` の 10 と 11 の間）

次の全てが成り立つときだけ、test の後・implement の前に verify の実装の前の実行を呼ぶ。#327 の固定のファイルが設計にある run も同じ。

| 条件 | 理由 |
|---|---|
| test が今の設計の版で `complete` | 流すテストが揃ってから |
| `L.test` がある | 無ければ流すものが無い |
| implement の status が無い（implement が一度も始まっていない） | 実装を書いた後の repo では「実装の前」を作れない。設計の差し戻しの 2 周目でも、前の周の実装が repo に残る |

- **新しさ。** verify の status の `before.tests_hash` が、test の status の全ての単位の `tests_hash` の和（path の順）と等しく、`before.pins` が設計の契約の全ての単位の `pins` の和（path の順。#327、[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）と等しく、verify の status が `complete` なら新しい。等しくなければ `{ action: 'call', skill: 'verify', mode: 'before' }`。呼び出しの引数は、台帳が無ければ `command: 'init'`（`mode: 'before'`・`test`・`checks`）、あれば `command: 'before'`。
- **関門。** 新しい `before` の、`ok: false` で `hash` が今の test の契約と同じ行を「通った行」と呼ぶ。retro を呼ぶかは、verify が残した実装の前の出来事（status の `events` のうち `stage: 'before'` のもの）の id の集合で決める。verify は通ったファイルの出来事を `{ path, hash }` ごとに 1 回だけ残す（verify の詳細設計の「実装の前の実行」）ので、retro がまだ取り込んでいない出来事があることと、その集合が前に retro を呼んだときから変わったことが同じになる。
  - 通った行があり、`retro_done['verify:before']` が今の出来事の id の集合の指紋と違えば、retro（`gate: 'verify:before'`）を呼び、戻す先を当てる（今の `audit:design` と同じ形）。当てたとき（`apply_routes`）に、その指紋を `retro_done['verify:before']` に置く。retro は新しい出来事だけを取り込む（前の出来事は取り込み済み）。
  - 同じなら、retro を呼び直さずに implement へ進む（利用者への項目は `answer`・`dismiss` の後）。#327 の固定のファイルは例外で、緑の記録が無ければ進まず `blocked`（`cause: 'pin_not_green'`）で止まる（`pinGaps`。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。差し戻しの後も同じ中身のまま通ったファイル、前の中身に戻したファイル、別のファイルの書き直しで中身が変わらなかったファイルは、新しい出来事を持たないのでここに入る。
  - loom の台帳に足す欄は無い（`retro_done` は今の欄）。
  - 退けた案：
    - 通った行の `{ path, hash }` の集合の指紋を鍵にする案。`{a, b}` で関門を通した後に `b` を書き直して落ちるようにすると、集合が `{a}` に変わって retro を呼ぶが、取り込む出来事が無く、retro は前の `routes.json`（`b` の戻し）を返し、loom が古い戻しをもう一度当てるので退けた。
    - loom の台帳に関門を通した `{ path, hash }` を持つ案（前の版の `before_gated`）。loom が呼ばないと決めても、verify が `before` の流し直しごとに残す出来事を、retro が次の関門（実装の後の `verify` を含む）で取り込み、同じファイルを `unit_test` へ戻すので退けた。判断を verify の出来事の有無 1 つに揃え、loom はその id を読むだけにした。
    - テストの和の指紋を鍵にする案。実装の後に別の単位のテストが差し戻されると和が変わり、下の開示が消えるので退けた。
  - **開示。** 通った行のうち、`retro_done['verify:before']` が今の出来事の id の集合の指紋と同じとき（関門の retro を経た後）のものごとに、loom の status の `unseen` に `{ what: <path>, why: '実装の前に落ちなかったまま進んだ' }` を載せ、`complete` の報告の `notes` にも「実装の前に落ちなかったまま進んだ: `<path>`」を載せる（詰まらせずに、受理されていないことを利用者に開示する）。verify は実装が始まった後に `before` を流し直さず、実装の後の出来事は `stage` が違うので、実装の後に test の契約の和が変わっても、中身の変わらないファイルの開示は残る。中身が変わったファイルは `hash` が合わずに外れ、実装の後に書き直したテストとして verify の `unseen` に載る。
- **差し戻しの行き先。** 実装の前の実行の出来事は `test_failed` だけ（実装の前に通った、またはテストの欠陥で落ちた）で、retro は戻す先を `unit_test`・`unit_design`・`arch`・目標か利用者のどれかにする（`unit_impl` と `notes` にはならない。verify の詳細設計「出来事と retro」）。update でケースが今の実装で既に満たされているときは、probe が設計の層と判じれば design がケースを直し、目標の層なら利用者に返る。テストの層と判じて書き直しても通り続ければ、出来事の本文が固定なので同じ原因の鍵で 2 回落ち、3 回目の retro が前提を確かめて上の層か利用者へ上げる。
- **周を使わない。** この関門の `apply_routes` は、`L.cycle >= cycleLimit(L)` の照合（`cycles#` の保留）と `L.cycle += 1` をせずに差し戻しを積む。既定の `max_cycles: 2` では周を使う差し戻しが run 全体で 1 回しか当たらず、実装の前の差し戻しが実装の後の差し戻しの分を食い、上の前提の確かめ（2 回落ちた後）にも届かないため。止めるのは、差し戻されたスキルの `max_unit_rounds`（test の `rounds:<unit>#<cycle>`、design の `rounds:<id>#<cycle>`・`rounds:arch#<cycle>`）の `needs_input` で、目標と利用者への戻しは今の `needs_input`。差し戻しのたびに差し戻されたスキルの `rounds` が 1 つ増え、上限で止まるので、周を使わなくても上限を越えて回る経路は無い。retro の前提の確かめ（2 回落ちた後の 3 回目）は既定の `max_unit_rounds: 2` の 3 回目の差し戻しより前に来るので届く。
- test の rework でテストの指紋が変わると、関門は次の `next` でもう一度実装の前の実行を呼ぶ。
- `before.readable` が偽なら関門を通さず implement へ進む（読めないことは verify の `unseen` に載る）。設計に #327 の固定のファイルがあれば、同じく `pin_not_green` で止まる。
- **verify の台帳にテストの argv が無いとき。** loom に `--test` があっても、verify の台帳が `--test` 無しで開かれていると（前の run の `stateDir` を使った、手で `init` した）、verify の `before` は流さずに `before: null` で `complete` する。新しさの照合は満たされないので、loom が同じ呼び出しを繰り返す。verify の status が `complete`・`mode: 'before'`・`before: null` のときは、呼び直さずに `blocked`（`cause: 'verify_without_test'`、理由「verify の台帳にテストの argv が無い。新しい stateDir でやり直す」）で止める。verify の台帳の argv は後から変えられない（`init` だけが受ける）ので、やり直しでは直らないため。
- **中断の後の再開。** verify の `before`・`full` は、pending があっても `mode` が同じなら何も変えずに受ける（verify の詳細設計の CLI）。loom は中断の前と同じ `command`（`before`・`full`）を返し、続く verify の `next` が開いている段から再開する。loom 側で verify の pending を読んで `command: 'next'` を返す案は、verify の台帳の中を loom が読むことになるので退けた。

### 実装の後の verify

- `vFullDone` は `checks.key` か `e2e.key` か `after.key`（#327。固定のファイルが実装の後に落ちると `checks` を流さずに `complete` するため）が null でないこと。実装の前の実行は `checks`・`e2e`・`after` を書かないので、実装の前の結果を full が済んだと読まない。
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
| `mutants.results` に `survived`（`mutants.key` が今の `impl_key`）。#327 の、`T` が全て固定のファイルの単位のものを除く | 落ちた | 同上 |
| `mutants.results` に、`T` が全て固定のファイルの単位の `survived`（#327） | 落ちていない | retro を呼ばず `needs_input`（項目 `mutants:<unit>:<key>`。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)） |
| `after.results` に `ok: false`（`after.key` が今の `impl_key`。#327） | 落ちた | 同上 |
| `reason.verdict` が `intended` か `environment`、`before.results` の `ok: null`（終了コードが無い。時間切れ・signal・起動の誤り）、`mutants.results` の `unattributed`、`mutants.readable` が偽、`after.readable` が偽か `after.results` の `ok: null` | 落ちていない（`environment`・終了コードが無いこと・`unattributed`・読めないことは `unseen` で開示）。ただし #327 の固定のファイルの実装の前の `ok: null`・`readable: false` は `pin_not_green` で止まる（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)） | — |

`verifyHasFailure` は上の「今の `verify` の関門」の 5 行（`after` は #327）を status の欄と test の status で読み、出来事は数えない。実装の前の行は実装の前の関門だけが読む。

### 報告

`complete` で止まるとき、verify の status の `unseen` を 1 件 1 行の文にして報告の `notes` に足す（`LOOM_STATUS_SCHEMA` は変えない）。テストの argv が無いこと、結果を読めなかったこと、写せなかったこと、変異を当てていない単位（#327 の固定のファイルを持つ単位は 0 件を拒むので入らない）、`unattributed` の変異、実装の後に書き直したテスト（#327 の固定のファイルは `pin_not_green` で止まるので入らない）、`after` を読めなかったこと（#327）が、利用者に届く。#327 の、`T` が全て固定のファイルの単位で生き残った変異は `notes` でなく `needs_input` の項目で届く。報告の形は [報告の形（#334）](#報告の形334)。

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
| `stateDir` が repo の中で `--test` か `--measure` つきの `init`（どちらも verify が repo を写す） | `outsideOf` で拒む |
| `--measure` の形の誤り（空・`argv` が空・`runs` が 5〜30 の整数でない・知らない欄） | `init` で拒む（ledger の `numericMeasureProblems`。verify の `--measure` の読みと共有。goal との照合だけ verify） |
| 実装の後に verify の台帳がある | `command: 'full'` |
| `complete` で verify の `unseen` がある | 報告の `notes` に載る |


**本物の retro を通す行（`tests/loom-verify.test.mjs`）。** `loom-router.test.mjs` は retro の harness を持たないので、retro が取り込む出来事と `routes.json` を確かめる行は、本物の test・verify・retro・loom の CLI を通す通しのテストに置く。

| 流れ | 期待 |
|---|---|
| `a` で関門を通した後、`b` が新しい中身で `ok: false` になり、retro（`gate: 'verify:before'`）を呼ぶ | retro が取り込むのは `b` の出来事だけで、`routes.json` に `a` の単位が無く、`a` の単位の test の `rounds` は増えない |
| `a` が通った行のまま関門を経て実装へ進み、実装の後の verify が落ちて retro（`gate: 'verify'`）を呼ぶ | 本物の retro が `a` の出来事を取り込み直さず、`routes.json` に `a` の単位の `unit_test` が無い（実装の後の失敗の出来事だけ） |

### 実装で変えるもの

`scripts/loom-core.mjs`（`decide` の関門の鍵と開示、`verify_without_test` の停止、`verifyHasFailure`、報告の `notes`、`buildStatus` の `unseen`）、`scripts/loom-cli.mjs`（`--test` と `outsideOf`、verify の呼び出しの引数、`verify:before` の `apply_routes` で周を使わない分岐）、`SKILL.md`（`--test` の受け方。回数と時間は verify の SKILL.md を指す）、上のテスト。`--test` を渡さない run の並びは変わらない。

## mode plan（S12 の 4）

[issue と plan](../../../../../docs/design/loom-issue.md#mode-plan) の細部。方式の判断（計画だけを成果物にする、plan を別のスキルにしない、phase ごとの実装は新しい `stateDir` の create・update で始める）は loom-issue.md が持ち、ここでは CLI と `decide` の形を決める。

- `init`：`--mode plan` は `--issue-repo <owner>/<name>`（Issue を作る GitHub の repo。ledger の ISSUE の契約の `repo` と同じ形）を必須にし、台帳の `issue_repo` に固定する。`--check`・`--test`・`--no-exec` は拒む（実装と検証は phase ごとの run で行う）。plan でない mode の `--issue-repo` も拒む。`--target` は create と同じく任意で、goal の入力に渡す。
- 範囲：plan でない run は、同じ `stateDir` で issue を単体で流した結果（`out/issue/`）を読まない（CLI の `readSnapshot`。core の `decide`・`buildStatus` も `scopeSnap` で同じ範囲に絞る）。issue の止まりや壊れたファイルが create・update の流れを止めない。
- 並び：goal → design（create の型。`baseline_file` を渡さない）→ audit(design)（問題があれば `blocked`（`audit_design_failed`）で止める。`retro` は自動起動しない）→ issue。検査を外す経路は無い（`--audit-phases` は廃止）。
- 振る舞い不変の基準の関門（`invariant_without_test`）は plan では通らない。plan はテストの argv を受けないので、通すと振る舞い不変の基準を持つ全ての plan が止まる。
- issue の呼び出し：`decide` が `{ skill: 'issue' }` を返し、CLI は `command`（台帳が無ければ `init`、あれば `next`）・`repo`（`issue_repo`）を付ける。issue は役を持たないので `max_agents_total` を渡さない。issue の `needs_input`（`approve` と `edited:`・`closed:`・`removed:`）・`blocked` は、ほかの子と同じく `halted_skill` で上へ返す。`approve` の `answer` は利用者が下書きを見て承認したときだけ、その `draft_hash` で流す（司令塔が自分で承認しない）。
- 止まる条件：issue の status が `complete` で、issue の契約の `goal_version`・`design_version`・`landings_version` が今の goal と design の版・phase の指紋と同じなら `complete` で止まり、親と phase の Issue の番号を返す。どれかが違えば issue を `next` で呼び直して同期させる。test・implement・verify は呼ばない。issue の台帳の `repo` が台帳の `issue_repo` と違えば（同じ stateDir で issue を単体で別の repo へ流した後など）、子の止まりを返す前に `blocked`（`cause: issue_repo_mismatch`）で止まる。issue の `next` は repo を受けず自分の台帳の repo に作るため。新しい stateDir でやり直す。
- 止まりの後の再開：issue の `answer`・`dismiss` は、問いが残らなければ issue の止まりを外す。外れた後の `CLI next` は issue を `next` で呼び直す。issue の `blocked`（`gh_failed` など）は、利用者が原因を直してから issue の CLI の `next` を流して止まりを解き、`CLI next` に戻る。
- 限界：今の版で `complete` のまま呼び直しても issue を呼ばないので、GitHub の側で人が変えた本文・並び・閉じた Issue は plan の `next` では拾わない。拾うときは issue を単体（playbook）で `next` から呼び直す。

## 再現のテスト（#328）

設計の正本は test の [再現のテスト（#328）](../../test/references/design.md#再現のテスト328)。loom の変更だけをここに書く。

- **症状の段（7.5）。** `update`・実行できる・goal に `kind: 'repro'` の基準がある、のとき、baseline の後・design の前に `verify(symptom)` を呼ぶ。今の goal の版の行が `status.symptom` に無い間だけ呼ぶ。`verify` が `symptom` で `complete` したのに行が無ければ `blocked`（`cause: 'symptom_missing'`）。`review`・`plan`・`create` は流さない（`create` は報告の `notes` に書く）。
- **症状が起きたのに `--test` が無い** → `blocked`（`cause: 'repro_without_test'`）。
- **症状が起きなかった基準** → `symptom_halt`（`needs_input`。項目の id は `symptom:<基準>:<goal の版>`）。`pin_mutants_halt` と同じく、`answer`・`dismiss` のどちらも受け入れとして数え、設計へ進む。受け入れた基準は修正の再現を求めず、報告の `notes` に「未再現」と開示する（loom.md 決定 5 の「受け入れを開示する」）。
- **赤の記録（10.7）。** 設計の `repros` の各ファイルに、実装の前の `before` で 0 以外（`ok: true`）かつ今の中身の hash の行が無ければ `blocked`（`cause: 'repro_not_red'`）で止める（`retro` は自動起動しない）。
- **緑の記録（12.6）。** 今の `impl_key` の `after` に、`repros` の各ファイルの `ok: true` の行が無ければ `blocked`（`cause: 'repro_not_green'`）で止める（`retro` は自動起動しない）。

## 数値の基準（#329）

`--measure` の束ね・門（`numeric_without_measure`・`numeric_halt`・`numeric_missing`）・設計の前と実装の後の扱いは docs/design/loom.md と [verify の「数値の判定（#329）」](../../verify/references/design.md#数値の判定329)。形式モデルは `tests/formal/loom-numeric/`。

## 実験で決まる問い（#330）

正本は docs/design/loom.md の [実験で決まる問い（#330）](../../../../../docs/design/loom.md#実験で決まる問い330)。loom の変更だけをここに書く。

- **決定の 4 の手前（4.5。mode の run の `decide` だけ）。** 先頭の停止が design の `needs_input` で、design の status の `experiments` に項があるとき、他の子が止まっていなければ、次の 2 つのどちらかを返す（`halted_skill` の `needs_input` を利用者に返さない）。
  - verify の `out/verify/experiments.json` が、`experiments` の全ての `id` を含まない → `{ action: 'call', skill: 'verify', mode: 'experiment' }`（`init` か `experiment` から始め、`next` から流す）。
  - 含む → `{ action: 'call', skill: 'design', mode: 'experiment' }`（司令塔が design の `experiment --state <stateDir>` を流す）。
- 他の子（verify を含む）が止まっているときは、その停止をそのまま返す（実験の実行が壊れたまま黙って進めない）。
- `value` の問いだけ・`undecided` の問いだけが残るときは `experiments` が空なので、従来どおり `needs_input` で `halted_skill` を返す。
- **status。** `experiments`（`{ id, question, answer, observed, evidence }`）を design の status の `experiment_answers` から作る。loom は保存しない。完了の報告の `notes` に 1 行ずつ載せる。
- SKILL.md に 2 つの行動の司令塔の手順を書く。

## 報告の形（#334）

正本は docs/design/loom.md の [スキル loom](../../../../../docs/design/loom.md#スキル-loom)。loom の変更だけをここに書く。

**射影であること。** 報告は `decide` の結果と契約ファイルから `scripts/loom-report.mjs` の `buildReport(L, snap, d)` が組む純粋な射影で、状態も遷移も停止の条件も足さない。`next` が停止を返すとき台帳の `report` に保存し、`status.json`（`LOOM_STATUS` の任意の欄 `report`）と `CLI status` と `next` の出力に同じものを載せる。停止していないとき（`answer`・`dismiss` の後など）は `report` を持たない。項の種類・状態・必須の欄と形は ledger の `contracts.mjs`（`REPORT_ACTION_KINDS`・`ASKED_STATES`・`REPORT_SCHEMA`）にある。

**形。**

| 欄 | 中身 |
|---|---|
| `stop` | 停止の種類。値は ledger の [references/api.md](../../ledger/references/api.md#契約ファイル) の共通の欄の `stopped` と同じ（`REPORT_SCHEMA.stop`） |
| `headline` | 1 文。何が止まって何を待つか（待つものが無ければそう書く） |
| `asked` | 頼まれたことごとに 1 項: `{ id, kind, text, state, result }`。`create`・`update` と、playbook の `create`・`fix` だけ。`review` と `plan` は `[]` |
| `actions` | 利用者にしかできない判断だけ。止めている項（`needs_input`・`limit`・`blocked`）と止めない項（`complete` の review の human と `prevent`）は同じ報告に混ざらないので、出た順のまま並べる（並べ替えは持たない） |
| `disclosures` | 判断を求めないが利用者が知るべき事実。中身と並びは下の「開示」 |
| `review` | playbook `review` の `complete` だけ。下の「確かめた結果」 |

**確かめた結果（`review`）。** 見出しは指摘の件数と、直していないこと、確かめ切れなかった件数を言う。

| 欄 | 中身 |
|---|---|
| `source` | 対象の種類・値・基点・head |
| `findings` | 実証された指摘 `{ check, id, layer, severity, claim, path, quote }`。`layer` は欠陥の在る層で、対象の層と限らない |
| `followups` | 未実証の指摘の文。`disclosures` の follow-up の行と同じ形で、`review` では `disclosures` に重ねない |
| `undetermined`・`removed` | 種類を決められず確かめていないファイルと、削除されて読めないファイル |
| `not_run` | 流せなかった検査と、由来の段・手、理由。指摘が 0 件でも、ここに在る検査は確かめていない |
| `unfinished` | 始めた LLM の検査が確かめ切れなかったものの文。読み終えなかった単位（ファイルと行、または全文レビュー）と、判定を決められなかった問い（主張とファイル）に、理由を付ける |

**頼まれたこと（`asked`）。** 単位は goal の項（`goal`）と受け入れ基準（`criteria`）。`state` は閉集合 `met`・`unmet`・`unverified`・`pending`。playbook の run の決め方は「完了の照合」の [報告](#報告) に置き、下の決め方は mode の run のもの。
- `met`: 完了のときだけ。基準の種類に応じた確かめを通した。`repro` は症状が起きて実装の後の緑の記録がある（`symptomState`）。`numeric` は `numericAfterState` の `passed`。`invariant` は complete まで進んだ（固定のテストの緑の記録は complete の前提）。
- `unmet`: `numeric` で閾値を満たさない・悪化（完了のとき、または `numeric_failed` で止まったときだけ。完了前の停止では今の実装の測定と言えない（rework の後の古い行かもしれない）ので `pending`）。
- `unverified`: 確かめていない。`repro` で症状が起きないまま受け入れた、`numeric` が判断不能、`kind: none`（確かめる手段を持たない基準。`none` は常にここ）、goal の項で設計のどの単位の `covers` にも無いもの、`repro` の症状の段を流していない run が完了したとき（`create` と `--no-exec` の `update` は症状の段を流さないので、`repro` の基準を含む run の complete は必ずここになる）。goal の項・`invariant` の `met` の根拠は、設計の `covers` と complete まで進んだこと（設計の関門が `pins` の無い設計を拒み、complete が `pin_not_green` でないことを求める）。
- `pending`: 停止のため、まだ確かめていない。
`result` は 1 行の理由で、状態の元（`symptomState` の行・`numericAfterState`・`covers`）を言葉にしたもの。

**行動項目（`actions`）の欄。** `{ id, kind, blocking, ask, recommendation, has_recommendation, impact, evidence, risk, answer_with }` を全て持ち、欠けるとスキーマが拒む。
- `ask`: 利用者が決めること 1 文。`recommendation`: 推奨。CLI が根拠を示せないとき（予算・価値の判断）は `推奨なし（理由）` と書き、`has_recommendation: false`。もっともらしい推奨を作らない。`impact`: 答えた場合と打ち切った場合に起きること。`evidence`: status の path・出来事・数値など現物への参照。`risk`: 推奨を採るリスク。分からないときは `不明` と書く。`answer_with`: 答えを流すコマンド。
- `kind` は ledger の `REPORT_ACTION_KINDS` が取りうる全てで、問いが持つ種類（`approval`）、id の接頭辞（`cycles#`・`baseline:`・`route:`・`symptom:`・`numeric:`・`mutants:`）、停止の種類（`limit`・`blocked`・`failed`）のどれかから決める。ここに書き写さない。注釈が要るのは次の 4 つ。
  - `approval`: 承認待ちの保留。事項の id は任意で、loom の問いの接頭辞と同じ形もあり得るので、問いを作る所が種類を持たせ、id から推測しない。`status.json` の `questions` もこの項から作る。
  - `child`: 子スキルの問い。`halted_skill` がある所でだけ作るので、他の種類と混ざらない。
  - `retro`: retro の `human` の項。id は集めた出来事の id で形は一定でない（`audit:<phase>:c<n>:<fid>`・`<関門>:c<n>:<id>`・`--events` の生の id）。接頭辞が無い id をこれに分類する。create・update は `L.human` に積まれて `CLI answer` で答える。review の complete は積まないので `CLI answer` では答えられず、`answer_with` にそう書く。
  - `prevent`: retro の再発を止める提案。
- 既知の限界: 同じ出来事が `retro` と `route:<出来事の id>` の 2 項で `L.human` に積まれるのは #334 より前からの挙動（`planFromRoutes`）で、報告はそれを 2 項のまま出す。`CLI answer` 自体は goal を照らし直さない（再照合は、`route` の答え方の `goal answer` が goal の契約を取り下げたときだけ、続く `next` が goal を呼び直して起きる）。
- **loom が組む項**（`cycles`・`baseline`・`route`・`symptom`・`numeric`・`mutants`・`limit`・`blocked`・`retro`・`prevent`・`failed`・`approval`）の欄は loom-advice.mjs の `ACTION_ADVICE` と loom-report.mjs の `CAUSE_ADVICE`（静的な表）が持つ。`blocked` の cause は loom の `decide` が返す 12 個が全て表にあり、子の cause は汎用の文になる。表と `decide` の cause・`human` の id の接頭辞の網羅は、ソースを読むテストで示す。
- **子スキルの問い**（`halted_skill` の `questions`）は `{ id, text, recommendation, has_recommendation, evidence, risk }` を全て持つ（ledger の api.md「問いの推奨（#379）」。#378 までは `{ id, text }` だけで、子の項は常に推奨なしだった）。報告は 4 欄を **そのまま写す**（`recommendation`・`has_recommendation`・`risk`。`evidence` は `<status_path>: <問いの evidence>`。問いの evidence が既に `status_path` で始まるときは付け足さない）。`ask`・`answer_with` は止まった子の skill 名を入れた文、`impact` は skill 名を含まない静的な文。loom は推奨を作らず、欠いた問いは `buildReport` が `adviceOf`（ledger）で `LedgerError` を投げて止まる（子の status は ledger のスキーマが先に拒むので、来るのは契約を飛ばして呼んだときだけ）。推奨を持たない問い（価値判断など）は子が `推奨なし（理由）` を書き、報告の `has_recommendation` が false になる。loom 自身の `status.json` の `questions` も同じ 4 欄を持ち、loom の項は報告の項と同じ組み立て（`loom-advice.mjs` の `humanAction`）の結果から 4 欄を取り出す。
- **含めないもの。** 実験で決まる問い（`design` の `experiments`。mode の run では `next` が `call` を返し停止しない。playbook の run では停止し、出口は「手の確定と子の停止」）、保留中の `rework`、`action:` の返り値、自分でできる作業。experiment の id の問いが子の `questions` に混ざっても行動項目から外す。
- **`prevent`。** retro の `prevent` は、採るかを決めるのが利用者（loom.md の「誤りの類を高い所で止める」）なので、止めない行動項目（`blocking: false`）にする。`recommendation` は retro の `proposal`、`evidence` は出来事の id と同じ原因の差し戻しの回数、`impact` はレベルと「loom は当てない」、`risk` は `不明`。`review` と `plan` の complete にも出す（これまで `notes` は create・update の complete だけで、review の complete は出さなかった）。`notes` の 1 行は従来のまま残す（#332 の決定を覆さない）が、`disclosures` では重ねない。
- **blocked。** Issue は complete・needs_input・limit を挙げるが、blocked も利用者が新しい stateDir でやり直すか子の原因を直すかを決めるので、同じ形の行動項目にする。

**開示（`disclosures`）。** 並びの正本はこの段落で、各行の文言は `loom-report.mjs` の `buildReport` が正本（ここに写さない）。`buildReport` はこの順に組む。
1. 条件付きで完了した事項と、依る自律判断（条件付きの complete だけ）。
2. 回答を待たずに決めた判断と、本人が訂正した判断（playbook の run だけ）。
3. 確かめていない goal の項目と、実装の後の測定が合格した記録の無い `numeric` の基準（playbook の `create`・`fix` だけ）。
4. 実行指示の原文と結果（playbook の `create`・`fix` だけ）。
5. playbook で外した段と理由（playbook の run だけ）。
6. 同じ手段の 2 周目の軽い指摘（`medium`・`low` だけが残って開示して合格した段の、今の入りの指摘。playbook の run だけ）。
7. follow-up（audit と verify の follow-up の記録のうち、段の今の入りの項。前の入りの項は記録にだけ残る。段・周・手と区分ごとに 1 行。再現を待つ項は、同じ入り・周の verify の記録が扱っていれば出さず、扱っていなければ「判定できなかった（再現が流れていない）」と出す。playbook の run だけ）。
8. goal の引用元の変化（goal が確定した時点の指紋から変わった入力と、読めなくなった入力。比べは ledger の `goalSourceChanges`。mode の run にも出る）。
9. review の戻す先（`routes` の各項。`human`・`goal`・`notes` への戻しは行動項目か `notes` の行に出るので重ねない。`asked` を持たない review の成果そのもの）。
10. `notes`（`prevent` の行を除く）。
11. `unverified`。

`reportNotes` に、受け入れた未再現の症状の行（`再現の基準 <id> は症状が起きないまま進めた（未再現）`。SKILL.md と上の「再現のテスト（#328）」が約束し、これまで書かれていなかった）を足す。`next` の停止の出力は、これまで complete だけが `notes` を載せたが、停止の種類によらず `report` を載せる。

**形式検査を足さない理由。** 遷移も停止の条件も増やさない純粋な射影なので TLA+ の模型の対象が無い。代わりに `tests/loom-report.test.mjs` が、停止の種類ごとの性質（欄の全てが埋まる・並び・experiment と rework を含めない・`asked` の全項が状態の閉集合に入る）と、ソースを読んだ網羅（cause の全て・human の id の接頭辞の全てに表の項がある）を示す。`decide` に手を入れたら、この判断を見直す。

**#379 でも形式検査を足さない。** 子の問いの欄（推奨の 4 欄）を足すだけで、状態・遷移・停止の条件・戻し先は増えない（`needs_input` で止まる条件は変えない）。TLA+ の模型の対象が無いので、欄の整合（`adviceProblems`）・役の提出の照合（`roleAdvice`）・欠いた問いの拒否・報告への写しを、ledger の advice.test.mjs・各スキルのテスト・tests/loom-question-advice.test.mjs・tests/loom-report.test.mjs が示す。
