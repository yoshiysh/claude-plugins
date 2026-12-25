---
name: router
description: >
  loom の入口の router。文書でもプログラムでも、通しの依頼に、作る・直す・作らずに確かめて指摘を返す・実装せず目標と設計を固定して phase ごとの GitHub Issue にする、のどれかの流れを 1 つ選び、
  目標の固定から設計・テスト先行・実装・検証・網羅検査までを回す。
  通しでない単体の依頼は索引（playbook）の兄弟スキルの本文を出して振り分ける（振り返り retro は明示依頼時のみ単体で呼ぶ）。
  「この機能を設計からレビューまで通して作って」「このスキルや実装を目標に合わせて直して（文書とコードが混ざってよい）」
  「この実装が目標を満たすか確かめて、指摘を返して」「この作業を PR ごとの計画にして親 Issue と sub-issue に起こして」のような通しの依頼と、
  目標の固定・設計だけ・テストだけ・実装だけ・検証と再現・網羅の検査・問いの検証・振り返り・用語からのファイルの特定・
  固定した設計からの Issue の作成と同期・loom の stateDir の status の読み出し・要求文書（PRD・要件定義）と仕様書の作成とレビュー・要求や状態遷移の形式検証（SMT）の依頼で使うこと
  （Use when building, updating, or reviewing documents or code end-to-end, planning work into phased GitHub issues without implementing it, or for one step of that flow: goal, design, tests, implementation, verification, audit, probe, retro, locating files, PRD and specification writing, or SMT-based formal verification）。
  対象外: 1 体で 1 回で済む小さな変更、このリポジトリの差分・PR のレビュー（repo-review）。
---

# loom

目標の固定から設計・テスト・実装・検証・網羅検査までを、単一責務のスキル群で通し実行する minimal router（振り返り `retro` は自動起動せず、明示依頼時のみ単体で呼ぶ）。
司令塔は依頼から playbook か mode を選び、CLI の `next` が返すスキルの本文を出して順に従うだけで、成果物を自分で書かない。

CLI の実体は `[SKILL_DIR]/scripts/loom-cli.mjs`（以下 `CLI` は `node [SKILL_DIR]/scripts/loom-cli.mjs` の略）。詳細は [references/design.md](references/design.md)。

## 振り分け

1. 依頼が通しの依頼（目標の固定から、作る・直す・確かめる・計画にするまでを続けて求めるもの）なら、次のどれかに進む。
   - 実装せずに計画と Issue にする依頼（`plan`）、利用者が mode を名指しした依頼、既に mode で始めた `stateDir` の続きは、下の「手順」（mode の run）。
   - 既に playbook で始めた `stateDir` の続きは、`init` をせず、同じ `stateDir` の `CLI next` から続ける。
   - それ以外は `CLI playbooks` を流し、出力の `when` に当たるものを 1 つ選んで、下の「playbook の run を始める」に進む。どの `when` にも当たらなければ最も近いものを選び、選んだ理由を利用者に伝える。`id` と `when` の正本は CLI の出力で、ここに写さない。
2. そうでなく、「## playbook」の行の「いつ使うか」に当たるなら、その名前の本文を「## 呼ぶ」の `body` のコマンドで出し、その手順に従う。
3. どちらにも当たらなければ、当てはまる流れが無いと返して終える。

- 兄弟の本文は「## 呼ぶ」の `body` のコマンドで出す。出力の 1 行目 `SKILL_DIR=<path>` がその兄弟のディレクトリで、本文の相対のリンク（`references/design.md` など）と兄弟の CLI の path はこの path から解く。
- `body` が拒まれるか終了コードが 0 以外なら、本文を推測で補わず Read でも読まず、その段で止めて、出せなかった名前・拒まれたか失敗したかと CLI の理由の行・通すための allow rule（plugin の README の、呼ぶ側のディレクトリを固定した形。流したコマンドを名前の手前までそのまま使い、名前だけを `*` にして `Bash(` と `)` で囲んだもの）を報告する。

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する（上の「振り分け」）。

| 呼ぶ | 役割 |
|---|---|
| `goal` | 目標・受け入れ基準・制約の固定と照合（`out/goal/goal.json`） |
| `design` | 方式設計・詳細設計の作成と差し戻しのやり直し（`out/design/design.json`） |
| `test` | 設計に基づくテストの先行執筆とやり直し（`out/test/status.json`） |
| `implement` | 設計とテストに基づく依存順の実装とやり直し（`out/implement/status.json`） |
| `verify` | 固定 check 実行・通し実行（e2e）・テストの検出力（`--test` のときの実装の前の実行と変異）・振る舞い指摘の再現（`out/verify/status.json`） |
| `audit` | 固定した目標と観点に基づく段ごとの網羅検査（`out/audit/status-<phase>.json`） |
| `issue` | 承認した下書きのとおりの親 Issue と phase ごとの sub-issue の作成と同期（`out/issue/issue.json`） |

## playbook

ここに載せるのは単体の依頼の索引で、通しの依頼の playbook（`CLI playbooks`）とは別のもの。依頼が通しの依頼でなく、行の「いつ使うか」に当たるときだけ、その名前で `body` を流して従う。

| playbook | いつ使うか |
|---|---|
| `goal` | 作業の前に目標・受け入れ基準・制約だけを固定する、または引用元が変わった目標を照らし直すとき |
| `design` | 固定した目標から方式設計と詳細設計だけを作る、または指摘の原因に沿ってやり直すとき |
| `test` | 設計から実装より先にテストだけを書く、または設計に合わせて書き直すとき |
| `implement` | 設計とテストに合わせて実装だけを依存の順にする、または原因に沿って作り直すとき |
| `verify` | check と通しの実行で証拠を残す、テストの検出力を確かめる、振る舞いの指摘を再現するだけのとき |
| `audit` | 目標に照らした網羅的な検査だけで、振り返りや修正が要らないとき |
| `retro` | 検査や実行の失敗を振り返り、どの層から直すかだけを返すとき |
| `probe` | 問いの束（意図の一覧）を単独で探索グラフにかけて検証するとき |
| `locate` | 依頼の用語（設計書・仕様書の語）が指す実装のファイルを、対応表を根拠に特定するとき |
| `ledger` | loom の stateDir の各スキルの status と判断ログを読むとき、loom のスキルの scripts を書く・直すとき |
| `prd-spec` | 要求文書（PRD・要件定義）や仕様書を作る、またはレビューするとき |
| `fm-run` | 要求・仕様・コード・状態遷移を形式手法（SMT）で検証するとき、止まった fm-run の run を再開するか結果を見るとき |
| `issue` | 照合済みの目標と完了した設計から phase ごとの Issue だけを作る、または GitHub の側の変更を含めて Issue を設計に同期し直すとき |

## mode と並び

| mode | 並び |
|---|---|
| `create` | `goal` → `design` → `audit(design)` → `test` → `verify(before)`（`--test` があるときだけ。設計の `pins` が変わったときも流し直す）→ `implement` → `verify(full)` → `audit(impl)` → `verify(repro)` |
| `update` | `goal` → `audit(baseline)` → `verify(symptom)`（goal に再現か数値の基準があるときだけ。症状が起きなければ `needs_input` で問う） → `design` → `audit(design)` → `test` → `verify(before)`（`--test` があるときだけ。設計の `pins` が変わったときも流し直す）→ `implement` → `verify(full)` → `audit(impl)` → `verify(repro)` |
| `review` | `goal` → `audit(review)` → `verify(repro)`（実行可能な対象のとき） |
| `plan` | `goal` → `design` → `audit(design)` → `issue`（実装しない。test・implement・verify を呼ばない） |

- `retro` は自動起動しない（利用者が明示的に振り返りを依頼したときだけ「## playbook」から呼ぶ）。`create`・`update`・`plan` で `audit(design)`・`audit(impl)` に問題があるとき、または `verify(before)`・`verify(full)` が失敗したときは、`retro` を呼ばず `blocked` で停止して報告する。
- 振る舞い不変（`kind: "invariant"`）の基準の固定のファイル（設計の `pins`）は、実装の前と後に今の中身の緑の記録が無ければ `blocked`（`cause: "pin_not_green"`）で止まる。固定のファイルだけの単位で変異が生き残れば、`needs_input`（項目 `mutants:<unit>:<key>`。受け入れるなら `CLI dismiss` か `CLI answer`）で利用者に返す（[test の詳細設計](../test/references/design.md#振る舞いの固定327)）。
- 再現（`kind: "repro"`）の基準は、`update` で実行できるとき設計の前に `verify(symptom)` で今の実装の症状を確かめる。症状が起きたら、設計の再現のファイル（`repros`）が実装の前に落ち（赤）、実装の後に通る（緑）記録が無ければ `blocked`（`cause: "repro_not_red"` / `"repro_not_green"`）。`--test` が無ければ `repro_without_test`。症状が起きなかった基準は `needs_input` で問い（`answer`・`dismiss` で受け入れる）、報告の `notes` に「未再現」と開示する。
- `update` の `audit(baseline)` は、目標・方針の層の指摘が出た場合は `design` に進まず `needs_input` で利用者へ返し、それ以外の指摘は `baseline_file` として `design` へ渡す。
- `review` は直さず、`retro` も自動起動せず、`audit(review)` と `verify(repro)` の指摘・未実証を報告して完了する。
- `plan` は `audit(design)` を通した後に `issue` が今の目標と設計の版で `complete` になれば完了する。phase ごとの実装は、Issue ごとに新しい `stateDir` で `create`・`update` の run を始める（[references/design.md](references/design.md#mode-plans12-の-4)）。

## 手順

mode の run の手順。1 の任意の入力（`--measure`・`--test` など）の説明と、3 の停止の扱いは、playbook の run にも当てる。

1. 依頼から `mode`（`create` / `update` / `review` / `plan`）・対象 repo・依頼文（`request.md`）・目標（`goal.md`）・対象ファイル（`--target`。`update` / `review` では必須、`create`・`plan` では任意）・任意入力（`--decisions` / `--spec` / `--criteria` / `--constraints` / `--input` / `--check` / `--test`）と作業ツリー外の `stateDir` を定める。
   - `--measure <file>`（JSON 配列 `[{"criterion":<基準の id>,"argv":[...],"runs":<回数>}]`）は数値の基準（`kind: "numeric"`）の測り方の argv を基準ごとに固定する。goal に数値の基準があるのに無い（または一部の基準しか無い）と、goal の直後に `blocked`（`cause: "numeric_without_measure"`）で止まる。`plan` は受けない。`update` は設計の前に `verify(symptom)` で基準側を測り、判断不能なら `needs_input`（`numeric:<基準の id>:<版>`。`answer`・`dismiss` で受け入れる）。実装の後は閾値に当たる・悪化なら `blocked`（`cause: "numeric_failed"`）、判断不能は `needs_input`、今の実装の行が無ければ `blocked`（`cause: "numeric_missing"`）。verify の `init` へは `measure` のファイルを `--measure` で渡す。
   - `--test '<JSON 配列>'` はテストの argv を 1 つだけ固定する（任意）。playbook の run で段 `test` を流すなら、手 4 の `before` に渡すのと同じ、JUnit XML を stdout に出す argv にする。渡すと verify がテストの検出力を確かめる。流す回数と時間は verify の本文（`body verify`）の手順の `--test` の文を見て、渡すかを決める。渡すとき（`--measure` を渡すときも）`stateDir` が repo の中なら `init` が拒む。goal に振る舞い不変（`kind: "invariant"`）の基準があれば `create`・`update` では必須で、無ければ goal の直後に `blocked`（`cause: "invariant_without_test"`）で止まる。
   - `plan` では `--issue-repo <owner>/<name>`（Issue を作る GitHub の repo）を利用者に確かめて必ず渡す。`plan` は `--check`・`--test`・`--no-exec` を受けない。
2. `CLI init --state <stateDir> --mode <mode> --repo <repo> --request <request.md> --goal <goal.md> [--target <file> ...] [任意オプション]` を流す（判断ログに mode 選択が記録される）。
   - `init` は goal を固めるより前に run の記録の場所を開き、受付と開始を記録する（置き場と共通の親の導き方は [ledger の references/api.md](../ledger/references/api.md#run-の記録p2) の「run の記録」）。記録の場所か受付の行を書けないと、`init` は台帳も記録も何も残さずに終了状態 2 で終わる。run を開いた後に status か開始の行で落ちると、台帳・status・束縛は残らず、その run の記録に受付と終了（`failed`）が残って終了状態 2 で終わる。
   - 主な任意オプション: `--no-exec`（実行できない対象で `verify(repro)` を省き未実証として開示）、`--max-cycles <N>`、`--max-agents-total <N>`、`--max-unit-rounds <N>`、`--audit-max-cycles <N>`、`--audit-max-agents-total <N>`。一覧は [references/design.md](references/design.md)。
3. `CLI next --state <stateDir>` を流し、`stop` が返るまで繰り返す（現在の全体状態は `CLI status --state <stateDir>` で参照できる）。
   - `action: "call"`:
     - 返された `max_agents_total`（`design`・`test`・`implement`・`verify`・`audit` に付与。`goal`・`retro`・`issue` はこの引数を持たない）を、子スキルの `init --max-agents-total <N>`（初期化済みなら `config --max-agents-total <N>`）で反映したうえで、返された `skill` の本文を `body` で出し、その手順に従う。`verify(mode: "repro")` を終えたら `CLI mark-repro --state <stateDir> --phase <phase> --key <repro_key>` を流す。
     - `design` の停止に、まだ答えも `undecided` も無い実験の問いがあり、他の子が止まっていないとき、mode の run の `next` は利用者へ返さず `call` を返す（#330。playbook の run では返さない。出口は「playbook の run で決まらないこと」の 5。価値の問いが混ざっていても先に実験を流し、済んだ後に残る価値の問いを `needs_input` で返す）。`skill: verify`・`mode: experiment` は verify の `command`（`init` か `experiment`）で始めて `next` を `complete` まで回し、`skill: design`・`mode: experiment` は design の CLI の `experiment --state <stateDir>` を流してから `CLI next` に戻る。goal の停止と、実験で決まらなかった問い・価値の問いは従来どおり `needs_input`。答えは loom の status の `experiments` と報告の `notes` に載る。
     - `issue` は返された `command` で始める。`init` なら `--state <stateDir> --repo <返された repo>` を渡し、issue の手順のとおり `next` を回す。
     - `verify` は返された `command` で始める。`init` なら `--mode <mode>`・`--repo`・`checks` の各 `--check`・`test` があれば `--test` を渡し・`measure` があれば（返り値の `measure` はファイルの path）`--measure` を渡し、`before`・`full`・`symptom` なら verify の CLI のその名前のコマンドを流してから、verify の手順のとおり `next` を `complete` まで回す（中断の後も同じ `command` が返り、verify は開いている段から再開する）。
   - `action: "rework"`: 返された `skill` の CLI に `rework --state <stateDir> --file <file>` を流し、成功したら `CLI mark-reworked --state <stateDir> --skill <skill>` を流す。
   - `stop: "needs_input"`:
     - `halted_skill` がある場合は、止まったスキルの CLI へ利用者の回答（`answer` / `dismiss`）を流してから `CLI next` に戻る（playbook の run では、先に「playbook の run で決まらないこと」の 5 で問いを分ける）。
     - issue の `approve` では `out/issue/draft.json` の題・本文・操作を利用者に見せ、利用者が承認したときだけ `answer --id approve --text <draft_hash>` を流す。司令塔が自分で承認しない。`<draft_hash>` は `out/issue/draft.json` の `hash`（issue の `approve` の問いの文にも載る）。答えて問いが残らなければ issue の止まりが外れ、`CLI next` が issue を続きから呼ぶ。
     - `loom` 自身の項目では、`baseline:*`・`route:*`（目標・方針の層）は先に goal の本文の CLI（例: `goal answer --id decisions ...`）で利用者の判断を引用元へ反映してから `CLI answer` を流し、続く `goal next` で再照合させる。`cycles#<n>` は続けるなら `CLI answer`、打ち切るなら `CLI dismiss` を流して `CLI next` に戻る。
   - `stop: "limit"`: 利用者が上限を引き上げて続ける場合は `CLI config --state <stateDir> --max-agents-total <N>`（必要に応じて `--max-cycles`・`--audit-max-*` も更新。`halted_skill` がある場合は止まった子スキルの `config` も更新して再開する）を流してから `CLI next` に戻る。続けない場合は「報告」の形で報告して終える。
   - `stop: "blocked"` で `cause` が `run_record_failed`（記録に追記できない）・`run_ref_missing`（`out/run/self-loom.json` が無い）・`run_ref_broken`（束縛の先の記録を読めない）・`ledger_load`（台帳を読めない）のとき（`next`・`answer`・`dismiss`・`config` が返す）: 記録できない間は次の手に進まない。この返り値は `report` を持たない。
     - `run_record_failed`・`run_ref_missing`・`run_ref_broken`: 記録の場所と `out/run/` を直す（消えたものは書き戻す）。同じ命令を流し直すと、同じ run の続きに記録して進む。
     - `ledger_load`（台帳が無い・JSON として読めない・形式が合わない）: 台帳を元の中身に書き戻せるなら、書き戻して同じ命令を流し直す。同じ stateDir の同じ run で続く。書き戻せなければ `reasons` の案内に従う（台帳が無ければ init を先に流す。壊れていれば新しい stateDir で init からやり直す）。
   - `ended: true`（終わった run の後の `next` が終わりと同じ停止を返した）: 何も記録せず、行も run も増えない。答えや入力を足してから `CLI next` を流すと loom が判断し直し、終わりと違う結果なら同じ黒板の新しい run で続く。
   - `stop: "complete"` / `"blocked"`: 「報告」の形で報告して終える。`plan` の `complete` は返された `issues`（親と phase の Issue の番号）と `issue_repo` も報告する。`halted_skill` が issue の `blocked`（`gh_failed` など）なら、利用者が原因を直した後に issue の CLI の `next` を流して止まりを解き、`CLI next` に戻って続けられる。

## playbook の run を始める

1. 依頼文を利用者の言葉のまま `request.md` に置き、goal の本文を `body` で出して「入力を作る」のとおり `goal.md`・`parts.json`（依頼文の分類）などを作る。どの解釈でも成果どうしが両立しないときだけ、固定する前に利用者へ返す。
2. `CLI init --state <stateDir> --playbook <id> --repo <repo> --request <request.md> --goal <goal.md> --parts <parts.json> [任意オプション]` を流す。`--parts` は必須で、mode の run は受けない。
3. `CLI next` が返す `args` を全て goal の `init` に渡し、goal の本文の手順で `complete` まで回す。返り値に `judged` があれば、goal の合意に添えて利用者に伝える。`needs_input` の `O<n>` は次のとおり分ける。
   - 背景か実行指示に分類したまとまりだけを根拠にする成果（問いの文がそう言う）は、司令塔が goal の本文の「分類への指摘」のとおり決める。
   - ほかの `O<n>` は利用者へ返す。
4. `CLI next` が `expand_todo` を返したら `CLI expand-todo --state <stateDir> [--skip <stage>:<理由> ...]` を流す。成果か制約のまとまりの言葉が複数の意味に読めるときは、選んだ解釈をその直後に「playbook の run で決まらないこと」の 1 の `--judgment` で記録する。
5. 以後は `CLI next` が返す手に従う。

`init --playbook`・`expand-todo` の引数の全体と、`next` が返した手の返り値の渡し先・`record-hand --stage` での確定は、[references/design.md の「CLI オプションとコマンド」](references/design.md#cli-オプションとコマンド) の `init` の項と「playbook の run だけ」の項を読む。

PR・差分・パスを直さずに確かめる run は `CLI init --playbook review` に `--pr <番号>`・`--diff <範囲>`・`--target <path>`（繰り返せる）のどれか 1 種類を付けて始める。goal の出どころ、上の層の参照の渡し方、手ごとの流し方は、[同じ節](references/design.md#cli-オプションとコマンド) の「`review` の run」の項を読む。

依頼が複数の分岐（条件と結果の組）を持つときは、`init --playbook` に `--cases <manifest.json>` が要る。manifest の形と `init` が拒む条件は、[references/design.md の「CLI オプションとコマンド」](references/design.md#cli-オプションとコマンド) の `init` の項を読む。`--cases` を渡さない run の `case_coverage` は指摘 0 件でも未検査で、分岐を確かめた扱いにしない。

## playbook の run で決まらないこと

`CLI init --playbook <id>` で始めた run では、問いを利用者へ返して待たない（例外は、手を担う子のスキルの上限の問いなど、下の 5 で利用者へ返すと決めたもの）。決まらないことは自分で決めて進め、決め方と影響を記録に残す。欄の正本は [references/design.md](references/design.md) の `record-hand` の項。事項と判断の記録（下の `--judgment`・`--hold`・`--release`・`--resolve`・`correct`・`approve`）は、`expand-todo` で今の run の todo を展開した後だけ受ける。

`prd`・`spec` の段の手 1（triage・flow・settle）と手 3（draft）の流し方、settle の止まりを自律判断で答えて続ける手順、監査した版の保存の時機は [references/create.md](references/create.md) を読む。`fix` の `analyze` の段（分析の設計と既存の分析の契約、未再現の症状の返し）は [references/fix.md](references/fix.md) を読む。

`test` の段の手は次のとおり流す（各スキルの本文は `body` で出す）。

- 手 1: test の `design`。仕様の段の生成物があれば `--spec <仕様>` を付け、単位の `covers` に仕様の ID を挙げる。単位は値の分け方とケースを持つ。仕様に印（`[状態遷移]`・`[組み合わせ]`・`[不変条件]`）の付いた ID があれば、続けて fm-run を流して対応表を書く（下の `design_trace`）。`record-hand` の `--target-files` に、契約 `out/test/design.json`・単位の文書・対応表を渡す。
- 手 2 の `test_design` と `design_trace` は loom が計算する（`--findings-file` を渡さない）。
- 手 3: test の `init --design-from test`（初回だけ）と `next`。ケースを改めたら手 1 の `design` を流し直す。並べ直しで `test` に入り直したときは、仕様が変わっていることがあるので、手 1 で必ず `design` を流し直す。test の `rework` は、設計が変わらず（流し直しても同じだったときを含む）テストだけを直すときと、手 4 の指摘がテストの欠陥も含むときに、`design` を流し直すならその後、`next` の前に流す（流さないと、書き直す単位が無いか、指摘の理由が担当に届かない）。
- 手 4 の `before`: verify の `stage-before` から `next` を `complete` まで回し、`write-findings --check before`。ケースと実行を突き合わせるので、`--test` の argv は JUnit XML を stdout に出すものにする（node は `["node","--test","--test-reporter=junit"]`、pytest は `["python3","-m","pytest","--junitxml=/dev/stdout"]`。argv は後から変えられない）。拒まれたら記録を手で書かず、理由を直して流し直す。

`impl` の手 4 の `impl_tests` では、`out/implement/status.json` の `boundary_test` があれば、その `path` を `node --test <path>` で repo でも流す。このファイルは implement のコードが書くので、`impl_ownership` で受け持ち外の変更に数えない。repo の CI が拾うかは loom には分からないので、報告に `path` を載せ、拾わないならこの命令を足すと伝える。

最後の段の手 4 の最後の `goal_coverage` は、goal の項目が満たされたかを loom が計算する。次のとおり流す。

1. 手の `instructions`（まだ報告していない実行指示）ごとに、`run_dir` の記録から根拠の行を探し、`CLI record-hand --state <stateDir> --instruction '{"id":…,"met":true|false,"rows":[<seq>],"note":"<結果>"}'` を流す。根拠の行が無ければ `met: true` にしない。申告しなかった指示は「確かめていない」と報告に出る。
2. `CLI record-hand` で手を確定する（`--findings-file` を渡さない）。
3. `blocked`（`cause: "insufficient_evidence"`）なら手は確定していない。`reasons` の手順（audit、在れば再現、`goal_coverage` の順）で流し直す。流し直しても同じ項目が判定できなければ、繰り返さず報告して止まる。

LLM の手（手 2・手 4）の返り値の `audit` に `lenses_file` があれば、audit の `init`・`reframe` の `--lenses` に渡し、`context_files` の各 path を `--context` に渡す。束が空（`{ "lenses": [] }`）でも省かない（省くと `reframe` が前の手の観点を保つ）。同じ理由で、`lenses_file` の無い手の `reframe` は `--lenses` に空の束を明示する。

`test`・`impl` の手 2 の `design_trace` の証拠を作るときは、fm-run に loom の stateDir を絶対 path で渡し、証拠を黒板の `out/fm-run/<run_id>` に置かせる。手順は、[references/design.md の「設計と証拠の対応」](references/design.md#設計と証拠の対応design_trace) を読む。

1. 根拠は次の順に集め、最初に決まった段で `CLI record-hand --state <stateDir> --judgment '<JSON>'` を流す（`{ id, question, step, chosen, grounds, ... }`）。
   - `step: "decision"`：決定の記録・goal の原文に答えがある。
   - `step: "investigation"`・`"experiment"`：調べるか試して分かる技術の問い。`evidence` と `versions`（`basis`・`check`）が要る。
   - `step: "judgment"`：それでも決まらない、方針や価値の指定が無い問い。1 つ選び、`rejected`（退けた案）・`assumptions`（置いた仮定）・`impact`（仮定が外れたときに変わる事項）を 1 つ以上書く。`affects` に、その判断に依る事項の id を並べる。
2. 判断は利用者の回答として記録せず、goal も変えない。loom 自身の `CLI answer` に判断を書かない（子の問いへ渡すときは 5 の文面で利用者の回答と区別する）。判断は報告の `disclosures` の先頭（条件付きの complete では、条件付きの事項の行の次）に出る。`record-hand --question` は拒まれる。
3. 利用者が判断を直したときだけ、その言葉で `CLI correct --state <stateDir> --id <判断の id> --text '<本人の訂正>'` を流す。司令塔が訂正を作らない。依る事項だけが未解決に戻り（返り値の `reopened`）、同じ run で続く。
4. 承認が要る外部操作（merge・公開・削除・外への送信）は実行しない。`CLI record-hand --state <stateDir> --hold '{"id":…,"requirement":"<goal の項か受け入れ基準の id>","quote":"<その文の逐語>","waits":"approval","action":…,"resume":…}'` で保留にし（`requirement`・`quote` は、記録に無い事項では必須）、`CLI next` で独立な手を続ける。自分では得られない証拠は `waits: "evidence"` で保留にする。
5. 手を担う子のスキルが止まるか、未解決が残ったまま段が尽きると止まる。complete にはならない。
   - `halted_skill` がある停止：手を担う子のスキルが止まったので、その手は確定していない。`limit` は「手順」3 の `halted_skill` の扱いに従う。`blocked` は報告して終えず、`reasons` の原因を直し、そのスキルの本文の手順で止まりを解いてから `CLI next` に戻る。利用者の判断が要る原因なら報告して待つ。`needs_input` は問いごとに分ける。
     - `design` の実験で決まる問い（`out/design/status.json` の `experiments` にある）：利用者に聞かずに動かして決める。verify を `init --mode experiment`（台帳があれば `experiment`）で始めて `complete` まで回し、design の CLI の `experiment --state <stateDir>` で答えを取り込み、design の `next` を `complete` まで回してから `CLI next` に戻る。残る問いで止まれば次の項に従う。
     - 価値の問い：利用者に聞かずに 1 の順で決めて `--judgment` で記録し、その子の CLI の `answer --state <stateDir> --id <問いの id> --text '自律判断（利用者の回答ではない。loom の判断 <判断の id>）: <選んだ案>'` で渡す。記録だけでは子の止まりは解けない。全ての問いに答えたら、その子の `next` を `complete` まで回してから `CLI next` に戻る。当たるのは次の 2 つ。
       - `design` の価値の問いと、実験で決まらなかった問い（`experiments` に無く、id が `rounds:`・`attempts:` で始まらない）。
       - `audit` の計画役の質問（audit の status の `reasons` が「計画役が利用者への質問を出した」）。
     - 渡した判断を利用者が後で直したら、渡した先で分ける。
       - `design`：3 の `correct` を流し、その言葉を design の `answer --replace true` で入れ直して `complete` まで回す。同じ run で直せるのは、続く検査の手（`impl` なら手 2）を始める前まで。それより後は、続けて `CLI record-hand --state <stateDir> --cancel` → `CLI expand-todo` で新しい run を始める。`complete`・`failed` で終わった run では `correct` は拒まれるので、入れ直した後に `CLI expand-todo` で始める（loom の前の判断は引き継がれない）。
       - `audit`：新しい stateDir で始め、出し直された質問に利用者の言葉で答える。同じ stateDir では、新しい run でも audit が前の答えを使い続ける。
     - `settle` の問い：止まっても `CLI next` は停止を返さず同じ手を返す。自律判断での答え方と、利用者へ返す周の上限の止まりは [references/create.md](references/create.md) の「手 1」に従う。
     - 上限の問い（`rounds:*`・`attempts:*`）、`audit` の計画の欠陥と、受け持てる単位が無い目標の部分、ほかの子の問い：利用者へ返し、「手順」3 の `halted_skill` の扱いに従う。
     - goal の誤り（利用者が `judged` の判断を直したときを含む）：`CLI record-hand --state <stateDir> --cancel --reason '<誤り>'` で run を終えて利用者へ返す。利用者が goal を直したら（分類が変わるなら `parts.json` も）、新しい stateDir で始める。
   - `needs_input`：承認待ちと、未解決の子を待つ分解済みの親だけが残る。保留の操作を利用者に見せ、利用者が明示に承認したときだけ、`questions` の文の `CLI approve --state <stateDir> --id <事項> --hold <seq>` を流す。否認や曖昧な返事なら何も流さず、保留のまま報告する。`answer` では承認できない。承認しても操作は実行されず、事項が未解決に戻るだけ。
   - 承認の後に操作をするのは利用者か、利用者が許した手順。司令塔は承認を自分で書かない。操作の結果を観測したら `CLI record-hand --state <stateDir> --resolve '{"id":…,"evidence":[…],"versions":{…},"refs":[…]}'` で解決を記録し、`CLI next` に戻る。
   - `blocked`（`cause: "insufficient_evidence"`）：`reasons` が原因と出口を示す。
     - 未解決・証拠待ち・子が全て解決した分解済みの親が残る：証拠が揃った保留は `CLI record-hand --state <stateDir> --release '{"id":…,"arrived":…,"refs":[…]}'` で未解決に戻し、確かめた事項は `--resolve` で解決する。その後の `CLI next` で同じ run が続き、全て解決すれば complete になる。
     - 解決が R2・R5 に当たる（`reasons` に規則の番号）：新しく確かめた証拠で `--resolve` を流し直し、`CLI next` に戻る。前の解決と同じ証拠では直らない（同じ中身の再送は受理されても何も変わらず、ほかは拒まれる）。返り値の `reopened` は、これで未解決に戻った、その事項に依る事項なので、続けて解決する。未確認の前提に依る解決は、この run の記録では直せないので報告して止まる。
     - 合格した段の版ずれか手の欠け、または全ての段の合格の後に満たされたと言えなくなった goal の項目（`resume` に照らし直す検査の位置）：`next` を流し直しても進まない。`CLI record-hand --state <stateDir> --cancel` の後、取り消す前と同じ `--skip`・`--artifact` で `CLI expand-todo` を流し、新しい run で全ての段を流し直す。事項・判断・保留は引き継がれる。承認待ちの保留は、新しい `questions` の値で `approve` する。
6. 段が停滞すると、`next` は終わる返しでなく `hand: "probe"` の手を返す。停滞は次のどれか。同じ手段の 2 周目（段の入りごとに、版が変わっても手段ごとに数える）も重い指摘が残ったとき（`cut: "round_limit"`）、事項・手段・前提・照らす先と検査条件の版・重い指摘の反例の集合が、前に失敗した周と全て同じ周で落ちたとき（`cut: "same_state"`。指摘の id の違い、引用のある指摘の文面の違い、生成物の版だけの違いは同じ状態。引用の無い指摘は主張の文面で比べる）、同じ上の層の欠陥で、その層を作る段の今の手段のまま 3 回目の並べ直しが要るとき（`cut: "reorder_limit"`）。
   - 段が上の層の指摘で止まると、loom はその層を作る段から後を未着手に戻し、同じ `next` でその段の手 1 を返す（2 回目までは probe を挟まない）。`reorder_limit` の probe の `stage` は止まった段でなく、欠陥の層を作る段になる。規則は [design.md の「段の並べ直し」](references/design.md#段の並べ直し)。
   - 手の `probe` は、loom が書いた問いの束（`bundle_id`・`query_file`）、答えの置き場（`answer_file`）、残りの実行予算（`max_agents_total`）、probe の子の状態（`phase`）、手順（`steps`）を持つ。`steps` のとおり、同じ stateDir で probe の CLI を流す。probe の起動数は run の合計に入る。
   - loom の予算切れ（`limit`）の後は、loom の `config` で予算を足してから `next` で同じ束の手を受け取り直す。
   - probe が complete で止まったら、`CLI record-hand --state <stateDir> --stage <stage> --entry <entry> --round <round> --hand probe [--skip-means <手段>:<理由> ...]` を流し（`stage`・`entry`・`round` は probe の手の値をそのまま渡す）、`CLI next` に戻る。前提・判定・観測の引用は呼び手が書かず、record-hand が probe の答えから取り込む。`--probe-result` は省いてよく、渡すと答えの判定と違えば拒む。当てはまらない手段は理由つきで飛ばす。
   - record-hand が拒んだら理由を報告し、`CLI next` が返す `steps` に従う。`phase` の意味と拒む条件の全体は [design.md](references/design.md#cli-オプションとコマンド)。
   - 次の `next` は、単純化（`simplify`）→ 代替案（`alternative`）→ 再分解（`redecompose`）のうち、まだ使っておらず飛ばしてもいない手段の手 1 を返す。手 1 の `means` に今の手段と直前の probe の前提・結果が載るので、その手段で設計し直す。
   - 手段を使い切ると `failed`（`cause: "means_exhausted"`）で終わる。retro は呼ばない。予算切れの `limit` は `resume`（再開点の段・入り・周・手と手段の履歴）を返し、上限を足した後の `next` が同じ手から続ける。予算切れでは周の数と手段の履歴を戻さない。並べ直しで入り直した段は、周を 1 から数え直し、手段の履歴は続く。
7. mode（`--mode`）の run では、価値の問いは今も `needs_input` で返る（mode を外すまで）。

## 報告

`next` が停止を返すとき、出力と `out/loom/status.json` の `report`（`CLI status` も同じ）が報告の骨組みで、停止の種類（値は [ledger の references/api.md](../ledger/references/api.md#契約ファイル) の共通の欄の `stopped`）によらず同じ形になる。利用者へは次の順で、`report` を書き換えずに伝える。形の正本は [references/design.md](references/design.md#報告の形334)。

1. `headline` を 1 文で。
2. `asked`（`create`・`update` と、playbook の `create`・`fix`）: 頼まれたことごとに 1 行。`id`・`text`・`state`（`met`・`unmet`・`unverified`・`pending`）と `result`。`met` 以外を `met` のように言い換えない。
3. `actions`: 利用者にしか決められない判断だけ。各項で、`ask`・`recommendation`・`impact`・`evidence`・`risk`・`answer_with` を省かずに伝える。`recommendation` が「推奨なし」の項に推奨を作らない。子スキルの問い（`kind: "child"`）の推奨・根拠・リスクは問いを出した子が書いたものをそのまま伝え、loom は作らない。子が `推奨なし（理由）` を書いた項だけを推奨なしとして伝える。
4. `disclosures`: 返った並びのまま伝える（並びと各行の意味は [references/design.md](references/design.md#報告の形334) の「開示」）。
5. `review`（playbook `review` の `complete`）: 次を落とさず 1 件ずつ伝え、件数だけで済ませない。どれも直していないことを添える。
   - `findings`: 層・重さ・主張・ファイル。
   - `followups`: 未実証の指摘。実証された指摘と分ける。
   - `unfinished`: 確かめ切れなかったもの。
   - `undetermined`・`removed`: 種類の決まらないファイルと、削除されたファイル。
   - `not_run`: 流せなかった検査と理由。
6. 自分でできる作業（実験で決まる問い・`action` の返り値）は報告に含めず、流してから報告する。
