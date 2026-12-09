# issue の詳細設計（S12 の 3）

loom の S12 のうち、固定した目標と設計から親の GitHub Issue と phase ごとの sub-issue を作り、設計が変われば同期するスキル `issue` の詳細設計。上位の判断は `docs/design/loom-issue.md`（以下 loom-issue.md）の「スキル issue」が正本で、この文書はそれを覆さない。ledger の契約・添付は ledger の `references/api.md`（以下 api.md）が正本。

この文書は loom-issue.md が「下の層で決めるもの」とした、op の名前と入出力、契約のスキーマ、本文の見出しと目印、repo の指定、長さの上限を決める。

## 目次

- [ファイル構成](#ファイル構成)
- [CLI](#cli)
- [前提の照合](#前提の照合)
- [本文の描き方](#本文の描き方)
- [承認](#承認)
- [発行の手順と記録](#発行の手順と記録)
- [再開](#再開)
- [同期](#同期)
- [止まり方](#止まり方)
- [契約ファイル](#契約ファイル)
- [GitHub の口](#github-の口)
- [形式モデル](#形式モデル)
- [テスト](#テスト)
- [公開までの置き場](#公開までの置き場)

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`answer`・`dismiss`・`status`）と、承認を利用者から受けること |
| `agents/openai.yaml` | Codex で暗黙の呼び出しから外す（`policy.allow_implicit_invocation: false`） |
| `references/design.md` | この文書 |
| `scripts/issue-core.mjs` | 台帳と GitHub に触れない処理: 前提の照合、本文の描画、絶対 path の置き換え、下書きの指紋、次の 1 手の決定、台帳と契約の形 |
| `scripts/issue-cli.mjs` | CLI。`openLedger(import.meta.url, stateDir)` で台帳と契約を読み書きし、`readContract`・`readAttached` で goal と design を読み、`gh api` を呼ぶ |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | テスト（下の「テスト」） |

- 役（Workflow・`roles.json`）を持たない。本文は scripts が契約から描く（loom-issue.md の判断）。
- 兄弟のコードは `../../ledger/scripts/api.mjs` だけを読む（INV-1）。goal と design の契約は `readContract(stateDir, KIND.GOAL)` などの読み出しの口だけで読む（INV-3(b)）。

## CLI

CLI は `node scripts/issue-cli.mjs <op> --state <stateDir> ...`。出力は JSON 1 つ。

| op | 引数 | すること |
|---|---|---|
| `init` | `--state`・`--repo <owner>/<name>` | 前提を照らし、台帳を作る。run の目印（`marker`）と始めの時刻（`since`）を決める |
| `next` | `--state` | 前提を照らし直し、下書きを描き、承認があれば残りの操作を 1 つずつ流す。止まった形を返す |
| `answer` | `--state`・`--id approve`・`--text <下書きの指紋>` | 承認を記録する。`--text` が今の下書きの指紋と違えば拒む |
| `dismiss` | `--state`・`--id <問いの id>`・`--reason <文>` | 閉じた Issue・人が直した本文・消えた phase の問いを、その Issue を変えずに受け流す |
| `status` | `--state` | `out/issue/status.json` を返す |

- `--repo` は `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` に合う形だけを受ける。GitHub の host は `gh` の既定に任せる。
- ラベル・マイルストーン・担当者・Projects は付けない（loom-issue.md「利用者に聞くこと」1 の既定）。

## 前提の照合

`init` と毎回の `next` は、次のどれかが成り立てば拒む（`init` は投げ、`next` は `blocked`（`cause: "precondition"`））。

- goal の契約が無い、または `goalVerified` が偽。
- goal の契約の `unmet` が空でない。
- design の status が `complete` でない。
- design の契約の `goal_version` が goal の契約の `version` と違う。
- design の契約の `files` のどれかを `readAttached` が拒む（指紋の不一致、symlink、置き場の外）。

## 本文の描き方

本文は `issue-core.mjs` の `render(goal, design, docs)` が描く。`docs` は `files` の名前から写しの中身への対応で、CLI が `readAttached` で読んで渡す。

- phase の並び: `landings` を依存の位相順に並べる。同じ位置では `landings` に書かれた順。
- 親（鍵 `parent`）: 題は goal の `text` の 1 行目（120 字で切る）。本文は「目標」「受け入れ基準」（種類つき）「制約」「phase」（順・目的・依存する phase）「境界の約束」（`contracts` の主題・作り手・使い手）。
- phase（鍵 `phase:<id>`）: 題は `<id>: <purpose>`。本文は「目的」「依存する phase」「単位」（責務・`paths`・`tests`・`covers` の基準の本文）「詳細設計」（単位の写しの中身）「確かめ方」。
  - 確かめ方は、phase の単位の `covers` にある基準ごとのチェックボックス 1 つ。種類と、種類の欄（再現は `symptom.text`、数値は `fail` の `op`・`value`・`unit`）を写す。その下にテストのファイルを並べる。数値の基準があれば、測り方と基準値は phase の run で固定して verify が測る、と 1 文で注記する。
  - 依存する phase の Issue は `{{phase:<id>}}` の置き場で描き、作るときに `#<番号>` へ置き換える。依存先は位相順で先にできている。
- phase が 1 つなら親だけを作る。このとき親の本文の末尾に、その phase の本文（目的を除く）を足す。
- 目印: 本文の最後の行を `<!-- loom-issue <marker> <鍵> -->` にする。
- 絶対 path: 本文の中の `/` で始まる path の語を、最後の要素（ファイルの名前）に置き換える。置き換えの後に絶対 path の形が残れば、下書きを書かず `blocked`（`cause: "absolute_path"`）。
- 長さ: GitHub の本文の上限（65536 字）を超える本文があれば `blocked`（`cause: "too_long"`）。本文を分けない。

## 承認

- 下書きの指紋は、鍵ごとの題と置き場のままの本文を並べた JSON の `contentHash`（api.md「添付」と同じ式）。
- 承認は台帳の `approved`（指紋）に持つ。`next` は、作る・本文を変える操作が残っていて、`approved` が今の下書きの指紋と違えば、`out/issue/draft.json` に下書きを書いて `needs_input`（問い `approve`）で止まる。goal か design の版、`landings_version` が変われば下書きの指紋が変わるので、前の承認はそのまま無効になる。
- `answer --id approve --text <指紋>` だけが承認を書く。司令塔は、利用者の answer を中継したときだけこれを流す（loom.md「スキル loom」の回答の規則）。

## 発行の手順と記録

承認が今の下書きと合うとき、`next` は残りの操作を次の順に 1 つずつ流し、1 つ終えるたびに台帳と `out/issue/issue.json` を書く。

1. 親を作る（無ければ）。
2. phase を位相順に、それぞれ「作る → 親に結ぶ → 並べる」。phase が 1 つなら phase の Issue を作らない。
3. 本文が変わった Issue の本文を直す（[同期](#同期)）。

- 並べる: 位相順で 2 つ目からの phase を、1 つ前の phase の sub-issue の後ろに置く（`after_id`）。1 つ目は先頭に置く（`before_id`。同期で先頭に phase が増えたとき）。並べる前に親の sub-issue の一覧を読み、既にその位置にあれば呼ばずに記録する。
- 1 つの操作の記録は `{ number, id, body_hash, linked, ordered }` の対応する欄。`body_hash` は置き場を番号に置き換えた後の本文の `contentHash`。
- 全ての Issue があり、phase の Issue が全て結ばれて並び、本文の指紋が今の描画と合う（か、その Issue の問いを受け流した）とき `complete`。

## 再開

- 記録の無い Issue を作る前に、目印を探す。親は repo の Issue の一覧（`state=all`、`since` より後）から、phase はまず親の sub-issue の一覧から、無ければ repo の一覧から探す。search の API は使わない。
- 見つかれば作らずに採る（番号・id・本文の指紋を記録し、親の sub-issue の一覧にあれば結んだとも記録する）。
- 結ぶ前に親の sub-issue の一覧を見て、既にあれば結んだと記録する。
- 本文を直す前に今の本文を読み、今の描画の指紋と同じなら直さずに記録する（直した後、記録の前に落ちた場合）。

## 同期

同じ `stateDir` で `next` を呼び直すと、今の契約から描き直し、記録と照らす。

| 状況 | 扱い |
|---|---|
| 記録の無い鍵（新しい phase） | 承認の後に作る |
| 開いている Issue で、描画の指紋が記録と違い、GitHub の今の本文の指紋が記録と同じ | 承認の後に本文を直す |
| GitHub の今の本文の指紋が記録とも今の描画とも違う（人が直した） | 直さず `needs_input`（問い `edited:<鍵>`） |
| 閉じた Issue で、描画の指紋が記録と違う | 直さず `needs_input`（問い `closed:<鍵>`） |
| 記録にあって今の `landings` に無い phase | 触らず `needs_input`（問い `removed:<鍵>`） |
| phase が 1 から 2 以上に増えた | 親を直し、phase の Issue を作って結ぶ |

- `edited`・`closed`・`removed` の問いは `dismiss` で受け流す。受け流しは「鍵と、その時の描画の指紋」に結び、描画が変われば問い直す。
- 閉じる・開き直す・消す操作は持たない。

## 止まり方

| 形 | 条件 |
|---|---|
| `complete` | 上の完了の条件 |
| `needs_input` | 承認が無いか古い（問い `approve`）、または `edited`・`closed`・`removed` の問いが受け流されずに残る |
| `blocked` | 前提の照合の失敗（`precondition`）、絶対 path（`absolute_path`）、長さ（`too_long`）、`gh` の失敗（`gh_failed`）、sub-issue の口が無い（`sub_issues_unavailable`。404 か 403） |

- `blocked` の後の呼び直しは、記録の残りから続ける。
- 1 回の `next` で流す操作の数に上限を置かない（操作ごとに記録するので、途中で止まっても失わない）。

## 契約ファイル

ledger の登録簿に 3 つの種類を足す（持ち主 `issue`）。

| 種類 | file | 中身 |
|---|---|---|
| `ISSUE` | `issue.json` | `repo`・`marker`・拠った `goal_version`・`design_version`・`landings_version`・`approved`（指紋か null）・`issues`（鍵ごとの `number`・`id`・`body_hash`・`linked`・`ordered`・`state`） |
| `ISSUE_DRAFT` | `draft.json` | `hash`・拠った版・`items`（鍵ごとの `title`・`body`（置き場のまま）・`op`（`create`・`update`・`keep`）・`number`） |
| `ISSUE_STATUS` | `status.json` | status の共通の欄だけ |

## GitHub の口

`gh api` だけを使う（REST）。sub-issue の口は REST の `sub_issues` を使い、loom-issue.md が挙げた GraphQL の `addSubIssue`・`reprioritizeSubIssue` と同じ操作をする。

| 操作 | 呼び出し |
|---|---|
| 作る | `POST repos/{o}/{r}/issues`（`title`・`body`） |
| 読む | `GET repos/{o}/{r}/issues/{n}` |
| 本文を直す | `PATCH repos/{o}/{r}/issues/{n}`（`body`） |
| 一覧 | `GET repos/{o}/{r}/issues?state=all&since=<since>&per_page=100`（pull request を除く） |
| sub-issue の一覧 | `GET repos/{o}/{r}/issues/{親}/sub_issues?per_page=100` |
| 結ぶ | `POST repos/{o}/{r}/issues/{親}/sub_issues`（`sub_issue_id`） |
| 並べる | `PATCH repos/{o}/{r}/issues/{親}/sub_issues/priority`（`sub_issue_id` と `after_id` か `before_id`） |

- 一覧は 1 ページ（100 件）だけを読む。`since` で絞るので、run の間に 100 件より多くの Issue が更新された repo では目印を見落とす。この限界は SKILL.md に書く。
- 本物の repo での通しと、作った直後の Issue が一覧に返ることは未確認（loom-issue.md「未確認の前提」）。

## 形式モデル

`tests/formal/loom-issue/` に、1 run の中の承認・作る・採る・結ぶ・並べる・本文を直すと、各操作の後の落ち、人の操作（本文を直す・閉じる）と設計の変更を TLA+ で書く。

- 不変条件: 二重に作らない（`NoDuplicate`）、結ばれない phase を残して complete にしない（`CompleteLinked`）、承認の前に作らない・変えない（`NoActWithoutApproval`）、閉じた Issue と人が直した本文を変えない（`NoTouchClosedOrEdited`）。
- 変異: 定数 `Mut` で 1 つずつ規則を外し、それぞれが対応する不変条件で落ちることを `check.sh` が確かめる。complete に届くことも確かめる。
- 範囲: phase 2 つ、落ち 2 回、設計の変更 1 回。GitHub の一覧の遅れ、`gh` の失敗の種類、answer が利用者から来たことはモデルの外で、fixture とレビューで見る。

## テスト

- `scripts/render.test.mjs`: 描画（並び・置き場・目印・確かめ方・phase 1 つ・絶対 path・長さ）。
- `scripts/flow.test.mjs`: `gh` を PATH の差し替えに置いた通し（`scripts/fake-gh.cjs`）。偽の `gh` は 1 つの node のファイルで、状態を JSON のファイル（環境変数 `GH_FAKE_STATE` の path）に持ち、その `faults` で「操作の後に失敗を返す」（作用はある）と「作用なしに失敗する」を注入する。
- 子 process の数を抑えるため、通しの run は 1 つの fixture の中で状況をつなげて確かめる。

## 公開までの置き場

S12 の 3 は `.agents/skills/issue/` に実体で置き、公開しない。router の `plan`、索引の行、呼び出し候補から隠す設定の照合、公開は S12 の 4 で入れる（公開済みの loom が未公開の issue を呼ぶ期間を作らないため、loom の plan の行と公開を同じ PR にする）。
