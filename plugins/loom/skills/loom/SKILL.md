---
name: router
description: >
  loom の入口の router。文書でもプログラムでも、通しの依頼に、作る・直す・作らずに確かめて指摘を返す、のどれかの流れを 1 つ選び、
  目標の固定から設計・テスト先行・実装・検証・網羅検査までを回す。
  通しでない単体の依頼は索引（playbook）の兄弟スキルの本文を出して振り分ける（振り返り retro は明示依頼時のみ単体で呼ぶ）。
  「この機能を設計からレビューまで通して作って」「このスキルや実装を目標に合わせて直して（文書とコードが混ざってよい）」
  「この実装が目標を満たすか確かめて、指摘を返して」のような通しの依頼と、
  要求文書（PRD・要件定義）と仕様書だけの作成・更新・レビュー、目標の固定・設計だけ・テストだけ・実装だけ・検証と再現・網羅の検査・比較候補（要求・仕様・コードの矛盾・重複・更新漏れ・DRY 違反の疑い）の抽出・問いの検証・振り返り・用語からのファイルの特定・
  loom の stateDir の status の読み出し・要求や状態遷移の形式検証（SMT）の依頼で使うこと
  （Use when building, updating, or reviewing documents or code end-to-end, or for one step of that flow: goal, design, tests, implementation, verification, audit, probe, retro, locating files, PRD and specification writing, or SMT-based formal verification）。
  対象外: 1 体で 1 回で済む小さな変更、このリポジトリの差分・PR のレビュー（repo-review）。
---

# loom

目標の固定から設計・テスト・実装・検証・網羅検査までを、単一責務のスキル群で通し実行する minimal router（振り返り `retro` は自動起動せず、明示依頼時のみ単体で呼ぶ）。
司令塔は依頼から playbook を選び、CLI の `next` が返すスキルの本文を出して順に従うだけで、成果物を自分で書かない。

CLI の実体は `[SKILL_DIR]/scripts/loom-cli.mjs`（以下 `CLI` は `node [SKILL_DIR]/scripts/loom-cli.mjs` の略）。詳細は [references/design.md](references/design.md)。

## 振り分け

依頼が「## playbook」の表の名前を、使うスキルとして名指していれば（`audit で …` など）、下の判定より先に次のとおり扱う。利用者が使うスキルを決めているため。名指した playbook の本文は「## 呼ぶ」の `body` のコマンドで出す。

- 名指した playbook が作る成果を求めていなければ（`design で作業計画だけ作って` など）、名指しが無いものとして下の判定に進む。
- 求める成果が名指した playbook（2 つ以上なら合わせて）で足りるなら、下の判定をせず、依頼が求める実行の順に 1 つずつ従う。
- 足りない成果があれば、名指した分は単体の playbook として従い、残りの成果だけを下の判定に当てる。依頼が求める実行の順に進め、前の結果を後へ渡す（`fm-run` で確かめてから直す、作ってから `verify` で通しで動かす、など）。通しの流れと単体の `verify` は `stateDir` を分ける。
- ただし、名指した仕事を通しの流れが段として行うなら（作ったものや直したものの網羅検査を `audit` に求める、など）、別には流さず 1 の流れに任せ、そうした理由を利用者に伝える。`verify` の通しの実行、`audit` の比較候補の抽出、`retro` は流れが行わないので任せない。流れが必ず行うとは限らない仕事（仕様に印の付いた ID があるときだけ流れる `fm-run` など）も任せない。

求める成果が、作業の計画か、作業を分けた Issue だけの依頼には、下の 1・2 のどれも当てない。最も近い playbook を選ぶと、頼まれていない実装まで進むため。その流れは無いことと、`goal`（目標の固定）と `design`（設計）を、router を呼んで依頼文で「goal で …」と名指せば単体で頼めることを利用者に伝えて終える。それ以外は次の順に当てる。

1. 依頼が通しの依頼（目標の固定から、作る・直す・確かめるまでを続けて求めるもの）か、要求文書（PRD・要件定義）・仕様書だけを作る・更新する・確かめる依頼なら、次のどれかに進む。要求・仕様・コードの比較候補を挙げるだけの依頼（「## playbook」の `audit` の行）は、ここでなく 2 に当てる。
   - 既に始めた `stateDir` の続きは、`init` をせず、同じ `stateDir` の `CLI next` から続ける。
   - それ以外は `CLI playbooks` を流し、出力の `when` に当たるものを 1 つ選んで、下の「手順」に進む。どの `when` にも当たらなければ最も近いものを選び、選んだ理由を利用者に伝える。`id` と `when` の正本は CLI の出力で、ここに写さない。
   - 要求文書・仕様書だけの依頼は、作るなら `create`、既存の文書を更新するなら `fix`、直さずに確かめるなら `review`（`--target <文書>`）にする。`create`・`fix` では、求められていない段を手順 4 の `--skip` で外す。ただし、仕様書を書くのに `prd` を外せるのは、照らす先の要求文書が repo の `docs/requirements/` に在るときだけで、それを `--layer-files '{"prd":["<要求文書>"]}'` で渡す。無ければ `prd` を外さず、要求文書も作ることを利用者に伝えて進める。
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

## playbook

ここに載せるのは単体の依頼の索引で、通しの依頼の playbook（`CLI playbooks`）とは別のもの。どの行をいつ使うかは「## 振り分け」の規則に従う。

| playbook | いつ使うか |
|---|---|
| `goal` | 作業の前に目標・受け入れ基準・制約だけを固定する、または引用元が変わった目標を照らし直すとき |
| `design` | 固定した目標から方式設計と詳細設計だけを作る、または指摘の原因に沿ってやり直すとき |
| `test` | 設計から実装より先にテストだけを書く、または設計に合わせて書き直すとき |
| `implement` | 設計とテストに合わせて実装だけを依存の順にする、または原因に沿って作り直すとき |
| `verify` | check と通しの実行で証拠を残す、テストの検出力を確かめる、振る舞いの指摘を再現するだけのとき |
| `audit` | 目標に照らした網羅的な検査だけで、振り返りや修正が要らないとき、または要求・仕様・コードの比較候補（矛盾・重複・更新漏れ・DRY 違反の疑い）だけを挙げるとき |
| `retro` | 直近の複数の run を振り返り、悪かった出来事の原因と改善案の報告だけが要るとき |
| `probe` | 問いの束（意図の一覧）を単独で探索グラフにかけて検証するとき |
| `locate` | 依頼の用語（設計書・仕様書の語）が指す実装のファイルを、対応表を根拠に特定するとき |
| `ledger` | loom の stateDir の各スキルの status と判断ログを読むとき、loom のスキルの scripts を書く・直すとき |
| `fm-run` | 要求・仕様・コード・状態遷移を形式手法（SMT）で検証するとき、止まった fm-run の run を再開するか結果を見るとき |

## 手順

1. 依頼文を利用者の言葉のまま `request.md` に置き、goal の本文を `body` で出して「入力を作る」のとおり `goal.md`・`parts.json`（依頼文の分類）などを作る。どの解釈でも成果どうしが両立しないときだけ、固定する前に利用者へ返す。
2. `CLI init --state <stateDir> --playbook <id> --repo <repo> --request <request.md> --goal <goal.md> --parts <parts.json> [任意オプション]` を流す。`stateDir` は作業ツリーの外に置く。
   - `init` は goal を固めるより前に run の記録の場所を開き、受付と開始を記録する（置き場と共通の親の導き方は [ledger の references/api.md](../ledger/references/api.md#run-の記録p2) の「run の記録」）。記録の場所か受付の行を書けないと、`init` は台帳も記録も何も残さずに終了状態 2 で終わる。run を開いた後に status か開始の行で落ちると、台帳・status・束縛は残らず、その run の記録に受付と終了（`failed`）が残って終了状態 2 で終わる。
   - `--test '<JSON 配列>'` はテストの argv を 1 つだけ固定する。段 `test` を流すなら要る。手 4 の `before` がケースと実行を突き合わせるので、JUnit XML を stdout に出すものにする（node は `["node","--test","--test-reporter=junit"]`、pytest は `["python3","-m","pytest","--junitxml=/dev/stdout"]`）。後から変えられない。流す回数は verify の本文（`body verify`）の `--test` の文を見る。
   - `--measure <file>`（JSON 配列 `[{"criterion":<基準の id>,"argv":[...],"runs":<回数>}]`）は、数値の基準（`kind: "numeric"`）の測り方の argv を基準ごとに固定する。数値の基準の全てに要り、足りなければ `expand-todo` が拒む。実装の後の未達・悪化は `impl` の指摘として差し戻り、判断不能は報告で開示する。
   - `--test`・`--measure` を渡すとき、`stateDir` が repo の中なら `init` が拒む。
   - ほかの任意オプションは [references/design.md の「CLI オプションとコマンド」](references/design.md#cli-オプションとコマンド) の `init` の項を読む。
3. `CLI next` が返す `args` を全て goal の `init` に渡し、goal の本文の手順で `complete` まで回す。返り値に `judged` があれば、goal の合意に添えて利用者に伝える。`needs_input` の `O<n>` は次のとおり分ける。
   - 背景か実行指示に分類したまとまりだけを根拠にする成果（問いの文がそう言う）は、司令塔が goal の本文の「分類への指摘」のとおり決める。
   - ほかの `O<n>` は利用者へ返す。
4. `CLI next` が `expand_todo` を返したら `CLI expand-todo --state <stateDir> [--skip <stage>:<理由> ...] [--layer-files <JSON>]` を流す。
   - `create`・`fix` で照らす仕様書は、次のどれかで決める。`prd`・`spec` を外した run は PRD も仕様書も作らない。
     - 利用者が PRD か仕様書の作成・更新を求めている: その段を外さない（流し方と制約は [references/create.md](references/create.md)）。
     - 保存済みの仕様書に合わせて作る・直す: `prd`・`spec` を `--skip` で外し、仕様書を `--layer-files '{"spec":["<仕様書>"]}'` で渡す。
     - 保存済みの仕様書が無い: `prd`・`spec` を外し、goal の文書を `--layer-files '{"spec":["<goal.md>"]}'` で渡す。`test`・`impl` の検査は `spec` の層の文書に照らすので、空のままでは `expand-todo` が拒む。
   - 変えるものが文書だけなら `--skip test:<理由>` で `test` を外せる。再現・数値・振る舞い不変の基準があれば外せない。
   - 成果か制約のまとまりの言葉が複数の意味に読めるときは、選んだ解釈をその直後に「playbook の run で決まらないこと」の 1 の `--judgment` で記録する。
5. `CLI next --state <stateDir>` が返す手を流し、`stop` が返るまで繰り返す。手の返り値の渡し先と `record-hand --stage` での確定は、[references/design.md の「CLI オプションとコマンド」](references/design.md#cli-オプションとコマンド) を読む。今の全体の状態は `CLI status --state <stateDir>` で読める。
6. `stop` が返ったら「停止の扱い」に従い、続けられないか `complete` なら「報告」の形で報告して終える。

PR・差分・パスを直さずに確かめる run は `CLI init --playbook review` に `--pr <番号>`・`--diff <範囲>`・`--target <path>`（繰り返せる）のどれか 1 種類を付けて始める。goal の出どころ、上の層の参照の渡し方、手ごとの流し方は、[同じ節](references/design.md#cli-オプションとコマンド) の「`review` の run」の項を読む。

依頼が複数の分岐（条件と結果の組）を持つときは、`init` に `--cases <manifest.json>` が要る。manifest の形と `init` が拒む条件は、[references/design.md の「CLI オプションとコマンド」](references/design.md#cli-オプションとコマンド) の `init` の項を読む。`--cases` を渡さない run の `case_coverage` は指摘 0 件でも未検査で、分岐を確かめた扱いにしない。

### 停止の扱い

- `limit`：利用者が上限を上げて続けるなら `CLI config --state <stateDir> --max-agents-total <N>` を流して `CLI next` に戻る。`halted_skill` があれば、その子の `config` も上げて再開する。
- `halted_skill` がある停止：手を担う子のスキルが止まったので、その手は確定していない。`blocked` は報告して終えず、`reasons` の原因を直し、そのスキルの本文の手順で止まりを解いてから `CLI next` に戻る。利用者の判断が要る原因なら報告して待つ。`needs_input` は問いごとに分ける。
  - `design` の実験で決まる問い（`out/design/status.json` の `experiments` にある）：利用者に聞かずに動かして決める。verify を `init --mode experiment`（台帳があれば `experiment`）で始めて `complete` まで回し、design の CLI の `experiment --state <stateDir>` で答えを取り込み、design の `next` を `complete` まで回してから `CLI next` に戻る。残る問いで止まれば次の項に従う。
  - 価値の問い：利用者に聞かずに「playbook の run で決まらないこと」の 1 の順で決めて `--judgment` で記録し、その子の CLI の `answer --state <stateDir> --id <問いの id> --text '自律判断（利用者の回答ではない。loom の判断 <判断の id>）: <選んだ案>'` で渡す。記録だけでは子の止まりは解けない。全ての問いに答えたら、その子の `next` を `complete` まで回してから `CLI next` に戻る。当たるのは次の 2 つ。
    - `design` の価値の問いと、実験で決まらなかった問い（`experiments` に無く、id が `rounds:`・`attempts:` で始まらない）。
    - `audit` の計画役の質問（audit の status の `reasons` が「計画役が利用者への質問を出した」）。
  - 渡した判断を利用者が後で直したら、渡した先で分ける。
    - `design`：`correct` を流し、その言葉を design の `answer --replace true` で入れ直して `complete` まで回す。同じ run で直せるのは、続く検査の手（`impl` なら手 2）を始める前まで。それより後は、続けて `CLI record-hand --state <stateDir> --cancel` → `CLI expand-todo` で新しい run を始める。`complete`・`failed` で終わった run では `correct` は拒まれるので、入れ直した後に `CLI expand-todo` で始める（loom の前の判断は引き継がれない）。
    - `audit`：新しい stateDir で始め、出し直された質問に利用者の言葉で答える。同じ stateDir では、新しい run でも audit が前の答えを使い続ける。
  - `settle` の問い：止まっても `CLI next` は停止を返さず同じ手を返す。自律判断での答え方と、利用者へ返す周の上限の止まりは [references/create.md](references/create.md) の「手 1」に従う。
  - 上限の問い（`rounds:*`・`attempts:*`）、`audit` の計画の欠陥と、受け持てる単位が無い目標の部分、ほかの子の問い：利用者へ返し、その回答をその子の CLI の `answer`・`dismiss` で渡してから `CLI next` に戻る。
  - goal の誤り（利用者が `judged` の判断を直したときを含む）：`CLI record-hand --state <stateDir> --cancel --reason '<誤り>'` で run を終えて利用者へ返す。利用者が goal を直したら（分類が変わるなら `parts.json` も）、新しい stateDir で始める。
- `needs_input`：承認待ちと、未解決の子を待つ分解済みの親だけが残る。保留の操作を利用者に見せ、利用者が明示に承認したときだけ、`questions` の文の `CLI approve --state <stateDir> --id <事項> --hold <seq>` を流す。否認や曖昧な返事なら何も流さず、保留のまま報告する。承認しても操作は実行されず、事項が未解決に戻るだけ。
- 承認の後に操作をするのは利用者か、利用者が許した手順。司令塔は承認を自分で書かない。操作の結果を観測したら `CLI record-hand --state <stateDir> --resolve '{"id":…,"evidence":[…],"versions":{…},"refs":[…]}'` で解決を記録し、`CLI next` に戻る。
- `blocked`（`cause: "insufficient_evidence"`）：`reasons` が原因と出口を示す。
  - 未解決・証拠待ち・子が全て解決した分解済みの親が残る：証拠が揃った保留は `CLI record-hand --state <stateDir> --release '{"id":…,"arrived":…,"refs":[…]}'` で未解決に戻し、確かめた事項は `--resolve` で解決する。その後の `CLI next` で同じ run が続き、全て解決すれば complete になる。
  - 解決が R2・R5 に当たる（`reasons` に規則の番号）：新しく確かめた証拠で `--resolve` を流し直し、`CLI next` に戻る。前の解決と同じ証拠では直らない（同じ中身の再送は受理されても何も変わらず、ほかは拒まれる）。返り値の `reopened` は、これで未解決に戻った、その事項に依る事項なので、続けて解決する。未確認の前提に依る解決は、この run の記録では直せないので報告して止まる。
  - 合格した段の版ずれか手の欠け、または全ての段の合格の後に満たされたと言えなくなった goal の項目（`resume` に照らし直す検査の位置）：`next` を流し直しても進まない。`CLI record-hand --state <stateDir> --cancel` の後、取り消す前と同じ `--skip`・`--artifact` で `CLI expand-todo` を流し、新しい run で全ての段を流し直す。事項・判断・保留は引き継がれる。承認待ちの保留は、新しい `questions` の値で `approve` する。
- ほかの `cause` の `blocked`：「報告」の形で報告し、`actions` の `answer_with` のとおり続ける。
- `blocked`（`cause` が `run_record_failed`・`run_ref_missing`・`run_ref_broken`・`ledger_load`）：run の記録か台帳を読み書きできないので、次の手に進まない。この返り値は `report` を持たない。
  - `run_record_failed`（記録に追記できない）・`run_ref_missing`（`out/run/self-loom.json` が無い）・`run_ref_broken`（束縛の先の記録を読めない）：記録の場所と `out/run/` を直す（消えたものは書き戻す）。同じ命令を流し直すと、同じ run の続きに記録して進む。
  - `ledger_load`（台帳が無い・読めない・この版では続けられない形）：壊れた台帳を元の中身に書き戻せるなら、書き戻して同じ命令を流し直す。それ以外は `reasons` の案内に従う。
- `complete`・`failed`・`cancelled`：その run は終わった。その後の `CLI next` は `ended: true` と同じ停止を返すだけで、何も記録しない。同じ stateDir で続けるなら `CLI expand-todo` で新しい run を始める。goal を直すなら、新しい stateDir で始める。

## playbook の run で決まらないこと

問いを利用者へ返して待たない（例外は「停止の扱い」で利用者へ返すと決めたもの）。決まらないことは自分で決めて進め、決め方と影響を記録に残す。欄の正本は [references/design.md](references/design.md) の `record-hand` の項。事項と判断の記録（下の `--judgment`・`--hold`・`--release`・`--resolve`・`correct`・`approve`）は、`expand-todo` で今の run の todo を展開した後だけ受ける。

`prd`・`spec` の段の手 1（triage・flow・settle）と手 3（draft）の流し方、settle の止まりを自律判断で答えて続ける手順、監査した版の保存の時機は [references/create.md](references/create.md) を読む。`fix` の `analyze` の段（分析の設計と既存の分析の契約、未再現の症状の返し）は [references/fix.md](references/fix.md) を読む。

`test` の段の手は次のとおり流す（各スキルの本文は `body` で出す）。

- 手 1: test の `design`。`spec` の層の文書が仕様の ID を宣言していれば `--spec <文書>` を付け、単位の `covers` に仕様の ID を挙げる。宣言が無ければ（goal の文書など）付けず、goal の基準の id を挙げる。単位は値の分け方とケースを持つ。仕様に印（`[状態遷移]`・`[組み合わせ]`・`[不変条件]`）の付いた ID があれば、続けて fm-run を流して対応表を書く（下の `design_trace`）。`record-hand` の `--target-files` に、契約 `out/test/design.json`・単位の文書・対応表を渡す。
- 手 2 の `test_design` と `design_trace` は loom が計算する（`--findings-file` を渡さない）。
- 手 3: test の `init --design-from test`（初回だけ）と `next`。ケースを改めたら手 1 の `design` を流し直す。並べ直しで `test` に入り直したときは、仕様が変わっていることがあるので、手 1 で必ず `design` を流し直す。test の `rework` は、設計が変わらず（流し直しても同じだったときを含む）テストだけを直すときと、手 4 の指摘がテストの欠陥も含むときに、`design` を流し直すならその後、`next` の前に流す（流さないと、書き直す単位が無いか、指摘の理由が担当に届かない）。
- 手 4 の `before`: verify の `stage-before` から `next` を `complete` まで回し、`write-findings --check before`。拒まれたら記録を手で書かず、理由を直して流し直す。

`impl` の手 1 の design も、`--spec` と `covers` は `test` の手 1 と同じに決める。`--spec` を付けないときは、手 2 の `design_spec` の `--findings-file` に `[]` を渡す。

`impl` の手 4 の `full` は、verify の `stage-full` に、手の `verify` の定義（`checks` の各 argv を `--check`、`test`・`measure` は `null` でなければ `--test`・`--measure`）を全て渡して流す。`next` を `complete` まで回し、`write-findings --check full` で記録する。定義か、照らした後のファイルが違うと手は確定しない。その時は同じ手の定義で `stage-full` から流し直す。

依存と分離のテスト（`out/implement/status.json` の `boundary_test`）は `full` が流す。このファイルは implement のコードが書くので、`impl_ownership` で受け持ち外の変更に数えない。repo の CI が拾うかは loom には分からないので、報告に `path` を載せ、拾わないなら `node --test <path>` を CI に足すと伝える。

実コード直接検証（`code_contract`: `verus`・`lemmascript`）を伴う run では、次の 3 点を守る（正本: [verification-split.md の「実コード直接検証（#572）」](https://github.com/yoshiysh/claude-plugins/blob/main/docs/design/verification-split.md#実コード直接検証572)）。

- **計画承認ゲート**: 仕様・具体例・型/事前事後条件の注釈（`approval_gate.spec_annotated_only: true`）までを先に作成し、`fm-run` の `pre_plan` レビュー通過後、`CLI record-hand --hold`（`waits: "approval"`）で利用者承認を得るまで `implement` の関数本体修正へ進まない。承認を得て `approval_gate.status` を `"approved"` に更新してから証明・本体修正へ進む。
- **軽量パスの区別**: 単一の純粋関数など小規模・低リスクな対象で計画書・独立レビューを省く軽量パス（`review_policy.lightweight_unreviewed: true`）は、`out/loom/status.json` の `report.assurance_level` および報告上で `unreviewed_tool_proof` として明示し、`independently_reviewed_proof` と混同しない。
- **CI への証明検査組み込みとガード**: 証明と独立レビューを通過した後、対象モデルの `code_target.ci_command` を `boundary_test` と同様に CI へ組み込むか、報告の `disclosures` にコマンドとパスを明記する。ライブラリ単体・「計画のみ（`plan only`）」・「証明のみ」の依頼では、ソース本体変更や CI 組み込みを行わない。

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
2. 判断は利用者の回答として記録せず、goal も変えない。子の問いへ渡すときは「停止の扱い」の文面で利用者の回答と区別する。判断は報告の `disclosures` の先頭（条件付きの complete では、条件付きの事項の行の次）に出る。`record-hand --question` は拒まれる。
3. 利用者が判断を直したときだけ、その言葉で `CLI correct --state <stateDir> --id <判断の id> --text '<本人の訂正>'` を流す。司令塔が訂正を作らない。依る事項だけが未解決に戻り（返り値の `reopened`）、同じ run で続く。
4. 承認が要る外部操作（merge・公開・削除・外への送信）は実行しない。`CLI record-hand --state <stateDir> --hold '{"id":…,"requirement":"<goal の項か受け入れ基準の id>","quote":"<その文の逐語>","waits":"approval","action":…,"resume":…}'` で保留にし（`requirement`・`quote` は、記録に無い事項では必須）、`CLI next` で独立な手を続ける。自分では得られない証拠は `waits: "evidence"` で保留にする。
5. 段が停滞すると、`next` は終わる返しでなく `hand: "probe"` の手を返す。停滞は次のどれか。同じ手段の 2 周目（段の入りごとに、版が変わっても手段ごとに数える）も重い指摘が残ったとき（`cut: "round_limit"`）、事項・手段・前提・照らす先と検査条件の版・重い指摘の反例の集合が、前に失敗した周と全て同じ周で落ちたとき（`cut: "same_state"`。指摘の id の違い、引用のある指摘の文面の違い、生成物の版だけの違いは同じ状態。引用の無い指摘は主張の文面で比べる）、同じ上の層の欠陥で、その層を作る段の今の手段のまま 3 回目の並べ直しが要るとき（`cut: "reorder_limit"`）。
   - 段が上の層の指摘で止まると、loom はその層を作る段から後を未着手に戻し、同じ `next` でその段の手 1 を返す（2 回目までは probe を挟まない）。`reorder_limit` の probe の `stage` は止まった段でなく、欠陥の層を作る段になる。規則は [design.md の「段の並べ直し」](references/design.md#段の並べ直し)。
   - 手の `probe` は、loom が書いた問いの束（`bundle_id`・`query_file`）、答えの置き場（`answer_file`）、残りの実行予算（`max_agents_total`）、probe の子の状態（`phase`）、手順（`steps`）を持つ。`steps` のとおり、同じ stateDir で probe の CLI を流す。probe の起動数は run の合計に入る。
   - loom の予算切れ（`limit`）の後は、loom の `config` で予算を足してから `next` で同じ束の手を受け取り直す。
   - probe が complete で止まったら、`CLI record-hand --state <stateDir> --stage <stage> --entry <entry> --round <round> --hand probe [--skip-means <手段>:<理由> ...]` を流し（`stage`・`entry`・`round` は probe の手の値をそのまま渡す）、`CLI next` に戻る。前提・判定・観測の引用は呼び手が書かず、record-hand が probe の答えから取り込む。`--probe-result` は省いてよく、渡すと答えの判定と違えば拒む。当てはまらない手段は理由つきで飛ばす。
   - record-hand が拒んだら理由を報告し、`CLI next` が返す `steps` に従う。`phase` の意味と拒む条件の全体は [design.md](references/design.md#cli-オプションとコマンド)。
   - 次の `next` は、単純化（`simplify`）→ 代替案（`alternative`）→ 再分解（`redecompose`）のうち、まだ使っておらず飛ばしてもいない手段の手 1 を返す。手 1 の `means` に今の手段と直前の probe の前提・結果が載るので、その手段で設計し直す。
   - 手段を使い切ると `failed`（`cause: "means_exhausted"`）で終わる。retro は呼ばない。予算切れの `limit` は `resume`（再開点の段・入り・周・手と手段の履歴）を返し、上限を足した後の `next` が同じ手から続ける。予算切れでは周の数と手段の履歴を戻さない。並べ直しで入り直した段は、周を 1 から数え直し、手段の履歴は続く。

## 報告

`next` が停止を返すとき、出力と `out/loom/status.json` の `report`（`CLI status` も同じ）が報告の骨組みで、停止の種類（値は [ledger の references/api.md](../ledger/references/api.md#契約ファイル) の共通の欄の `stopped`）によらず同じ形になる。利用者へは次の順で、`report` を書き換えずに伝える。形の正本は [references/design.md](references/design.md#報告の形334)。

1. `headline` を 1 文で。
2. `asked`（`create`・`fix`）: 頼まれたことごとに 1 行。`id`・`text`・`state`（`met`・`unmet`・`unverified`・`pending`）と `result`。`met` 以外を `met` のように言い換えない。
3. `actions`: 利用者にしか決められない判断だけ。各項で、`ask`・`recommendation`・`impact`・`evidence`・`risk`・`answer_with` を省かずに伝える。`recommendation` が「推奨なし」の項に推奨を作らない。子スキルの問い（`kind: "child"`）の推奨・根拠・リスクは問いを出した子が書いたものをそのまま伝え、loom は作らない。子が `推奨なし（理由）` を書いた項だけを推奨なしとして伝える。
4. `disclosures`: 返った並びのまま伝える（並びと各行の意味は [references/design.md](references/design.md#報告の形334) の「開示」）。
5. `review`（`review` の `complete`）: 次を落とさず 1 件ずつ伝え、件数だけで済ませない。どれも直していないことを添える。
   - `findings`: 層・重さ・主張・ファイル。
   - `followups`: 未実証の指摘。実証された指摘と分ける。
   - `unfinished`: 確かめ切れなかったもの。
   - `undetermined`・`removed`: 種類の決まらないファイルと、削除されたファイル。
   - `not_run`: 流せなかった検査と理由。
6. 開いている TBD（`prd`・`spec` の段を流した run）: [references/create.md](references/create.md#通し) の 6 で控えた ID と件数を伝える。`spec` の段の控えは要求文書の TBD も含むので、段をまたいで同じ ID は 1 件に数える。1 件でも残れば、run が `complete` でも文書を完成と言わない。
7. 文書の事後報告（`prd`・`spec` の段が合格した run）: 同じ 6 で段ごとに控えた `report.md` の内容を、要約も書き換えもせずにそのまま見せ、`formal_models[].warnings` の控えを添える。「Issue の文案」があれば、起票してよいかを聞き、利用者が承認した文案だけを起票する。
8. 4 区分報告と保証水準（`report.report_quadrants`・`report.assurance_level` がある run）: `assurance_level`（特に `unreviewed_tool_proof` と `independently_reviewed_proof` の区別）と、`report_quadrants` の 4 区分（数学的に証明できた範囲 `proved`・テスト／E2E で確認した範囲 `tested`・証明の前提 `assumptions`・仕様の範囲外 `out_of_scope`）を書き換えずに伝える。
9. 自分でできる作業（実験で決まる問いなど）は報告に含めず、流してから報告する。
