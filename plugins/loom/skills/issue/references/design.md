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

- `--repo` は ledger の `GH_REPO_RE`（`<owner>/<name>`）に合う形だけを受ける。GitHub の host は `gh` の既定に任せる。
- ラベル・マイルストーン・担当者・Projects は付けない（loom-issue.md「利用者に聞くこと」1 の既定）。

## 前提の照合

`init` と毎回の `next` は、次のどれかが成り立てば拒む（`init` は投げ、`next` は `blocked`（`cause: "precondition"`））。条件の正本は `issue-core.mjs` の `preconditionProblems`・`landingProblems` と `issue-cli.mjs` の `readInputs` で、ここはその要約。

- goal か design の契約が無い、読めない、または `goalVerified` が偽。
- goal の契約の `unmet` が空でない。
- design の status が `complete` でない。
- design の契約の `goal_version` が goal の契約の `version` と違う。
- design の契約の `files` のどれかを `readAttached` が拒む（指紋の不一致、symlink、置き場の外）。
- `landings` が空、phase の依存先が `landings` に無い、phase の単位が `units` に無い、依存が輪になっている。

## 本文の描き方

本文は `issue-core.mjs` の `render(goal, design, docs)` が描く。`docs` は `files` の名前から写しの中身への対応で、CLI が `readAttached` で読んで渡す。

- phase の並び: `landings` を依存の位相順に並べる。同じ位置では `landings` に書かれた順。
- 親（鍵 `parent`）: 題は goal の `text` の 1 行目（120 字で切る）。本文は「目標」「受け入れ基準」（種類つき）「制約」「phase」（順・目的・依存する phase）「境界の約束」（`contracts` の主題・作り手・使い手）。
- phase（鍵 `phase:<id>`）: 題は `<id>: <purpose>`。本文は「目的」「依存する phase」「単位」（責務・`paths`・`tests`・`covers` の基準の本文）「詳細設計」（単位の写しの中身）「確かめ方」。
  - 確かめ方は、phase の単位の `covers` にある基準ごとのチェックボックス 1 つ。種類と、種類の欄（再現は `symptom.text`、数値は `fail` の `op`・`value`・`unit`）を写す。その下にテストのファイルを並べる。数値の基準があれば、測り方と基準値は phase の run で固定して verify が測る、と 1 文で注記する。
  - 依存する phase の Issue は `{{phase:<id>}}` の置き場で描き、作るときに `#<番号>` へ置き換える。依存先は位相順で先にできている。
- phase が 1 つなら親だけを作る。このとき親の本文の末尾に、その phase の本文（目的を除く）を足す。
- 目印: 本文の最後の行を `<!-- loom-issue <marker> <鍵> -->` にする。
- 絶対 path: 作業ツリーの外とみなす root（`issue-core.mjs` の `ROOTS`）の 1 つで始まり、その後に 1 段以上続く path の語を、最後の要素（ファイルの名前）に置き換える。
  - 語は `issue-core.mjs` の `ABS_RE` のとおりに切る（英数字などの直後は語の始まりにしない。`file://` の前置きを含める。空白・引用符・括弧・句読点で終える）。
  - 最後の要素が `Users`・`home` の直下（`/Users/<名前>`・`/mnt/c/Users/<名前>`）なら利用者名なので、`（絶対 path）` に置き換える。
  - 語の途中の root（`/api/home/feed`・`/static/media/x.png`）、root で始まらない `/` の語（`/healthz`）、root だけの語（`/run`）は変えない。
  - 次のどちらかなら下書きを書かず `blocked`（`cause: "absolute_path"`）。置き換えの後に、語の始まりの root か、http(s) 以外の URL の中（`vscode://file/Users/…`）の root が残る。置き換えの前に、`Users`・`home` の直下の名前に空白が続く（`/Users/John Smith`。置き換えると名前の後半が残る。名前の後に空白と文が続く `/Users/alice は…` も止める）。
  - 限界: 列挙に無い root の下の path（`/data/…`・`/usr/…`）と Windows の path（`C:\Users\…`）は置き換えず本文に残る（loom-issue.md の本文の判断のとおり）。
  - root だけの語（`/tmp/`）は path を指さないので、変えず止めもしない。
- 長さ: GitHub の本文の上限（65536 字）を超える本文があれば `blocked`（`cause: "too_long"`）。本文を分けない。

## 承認

- 下書きの指紋は、拠った goal・design の版と `landings_version`、鍵ごとの題と置き場のままの本文を並べた JSON の `contentHash`（api.md「添付」と同じ式）。版が変われば中身が同じでも指紋が変わり、前の承認は無効になる。操作（`op`・`link`・`reorder`）は指紋に入れない（落ちた後の呼び直しで操作が減っても、承認を取り直さないため）。
- 承認は台帳の `approved`（指紋）に持つ。`next` は、作る・本文を直す・親に結ぶ・sub-issue の並びで動かす操作が 1 つでも残っていて、`approved` が今の下書きの指紋と違えば、`out/issue/draft.json` に下書きを書いて `needs_input`（問い `approve`）で止まる。
- 承認の相手は `draft.json` に書いた下書きだけ。台帳の `draft` は `draft.json` を書いた後に更新するので、描いた後に GitHub を読めず止まっても、出力の `draft_hash` と `answer` が照らす指紋は利用者に見せた前の下書きのまま。
- 承認の前に GitHub を読む（記録のある Issue の本文と状態、sub-issue の並び）。操作を決めるのに要るため。GitHub を変える呼び出しは承認の後だけ。
- `answer --id approve --text <指紋>` だけが承認を書く。司令塔は、利用者の answer を中継したときだけこれを流す（loom.md「スキル loom」の回答の規則）。

## 発行の手順と記録

承認が今の下書きと合うとき、`next` は残りの操作を次の順に 1 つずつ流し、1 つ終えるたびに台帳と `out/issue/issue.json` を書く。

1. 記録の無い親と phase を、位相順に作る（[再開](#再開)の目印を先に探す）。phase が 1 つなら phase の Issue を作らない。
2. 親の sub-issue の一覧を読み、その中に無い phase を結ぶ。結んだ後の一覧を読み直し、phase の相対の順が位相順と違えば並べる。
3. 本文が変わった Issue と、採った本文が今の描画と違う Issue を照らし、直すものだけ直す（[同期](#同期)）。

- 結ぶ・並べるは、台帳の `linked`・`ordered` でなく GitHub の今の sub-issue の一覧から決める。人が外した・並べ替えた sub-issue も、既にある phase の位相順が変わった場合も、承認した下書きのとおりに戻す。
- 並べる: 位相順で 1 つ目の phase を先頭に（`before_id`）、2 つ目からを 1 つ前の phase の後ろに（`after_id`）置く。既にその位置にあれば呼ばない。人が足した他の sub-issue は動かさない（1 つ目が先頭へ動くときだけ、その後ろになる）。手順は `issue-core.mjs` の `orderMoves`。
- 1 つの操作の記録は `{ number, id, body_hash, linked, ordered }` の対応する欄。`body_hash` は置き場を番号に置き換えた後の本文の `contentHash`。`linked`・`ordered` は最後の `next` で揃えた結果の写しで、判断には使わない。
- 全ての Issue があり、本文の指紋が今の描画と合い（か、その Issue の問いを受け流し）、GitHub の今の sub-issue の一覧に全ての phase が位相順に並ぶとき `complete`。sub-issue の一覧は完了の前に読み直す。手順の上では 2 で揃っているので、ここで合わなければ手順の誤りか、同じ時に人が並びを変えたとして終了状態 1 で止まる（止まり方の 3 つの形の外）。

## 再開

- 記録の無い Issue を作る前に、目印を探す。親は repo の Issue の一覧（`state=all`、`since` より後）から、phase はまず親の sub-issue の一覧から、無ければ repo の一覧から探す。search の API は使わない。
- 見つかれば作らずに採る（番号・id を記録する）。本文の指紋は、採った本文が今の描画と同じならその指紋を、違えば `null`（不明）を記録する。不明の本文は、作った後に人が直したのか、落ちた後に設計が変わったのかを見分けられないので、人が直した本文と同じに扱い、直さず `edited:<鍵>` を問う（`LoomIssue.tla` の `Adopt`）。
- 結ぶ・並べるは毎回 GitHub の一覧から決めるので、結んだ後・並べた後に落ちても、呼び直しで二重に結ばない。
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
| phase が 2 以上から 1 に減った | 親を直し（phase の本文が親に入る）、phase の Issue は触らず `needs_input`（問い `removed:<鍵>`。`landings` に残る phase は「親の本文へ入った」と問う） |
| 既にある phase の位相順が変わった、人が sub-issue を並べ替えた | 承認の後に並べ直す（下書きの `reorder`） |
| 人が phase の sub-issue を親から外した | 承認の後に結び直す（下書きの `link`）。下書きが承認したものと同じなら、承認を取り直さずに戻す |

- 題は同期しない。作った後は本文だけを直す（PATCH は `body` だけ）。landing の `purpose` や goal の `text` の 1 行目が変わっても、GitHub の題は作った時のまま残る。人が題を直していても上書きしないため。`draft.json` の題は今の描画で、作る Issue にだけ使う。
- `edited`・`closed` の問いは `dismiss` で受け流す。受け流しは「鍵と、その時の描画の指紋」に結び、描画が変われば問い直す。
- `removed` の問いの受け流しは鍵だけに結ぶ。一度受け流した phase は、`landings` に戻ってからまた消えても問い直さない（消えた phase の描画は無く、結ぶ指紋が無いため）。
- 閉じる・開き直す・消す操作は持たない。

## 止まり方

| 形 | 条件 |
|---|---|
| `complete` | 上の完了の条件 |
| `needs_input` | 承認が無いか古い（問い `approve`）、または `edited`・`closed`・`removed` の問いが受け流されずに残る |
| `blocked` | 前提の照合の失敗（`precondition`）、絶対 path（`absolute_path`）、長さ（`too_long`）、`gh` の失敗（`gh_failed`）、sub-issue の口が無い（`sub_issues_unavailable`。sub-issue の口の 404 か 403。rate limit の 403 は `gh_failed`） |

- `answer`・`dismiss` で問いが残らなくなれば、止まり（`needs_input`）を外す（status の `stopped` が null）。外さないと、呼ぶ側（loom の plan）が同じ止まりを拾い続けて `next` に届かない。
- `blocked` の後の呼び直しは、記録と GitHub の今の状態（Issue の本文と状態、親の sub-issue の一覧）から残りの操作を決めて続ける。
- `sub_issues_unavailable` は、口の有無が親を作るまで読めないため、親を作った後に止まる。親の Issue だけが残り、呼び直しても親を作り直さず同じ所で止まる。
- 1 回の `next` で流す操作の数に上限を置かない（操作ごとに記録するので、途中で止まっても失わない）。

## 契約ファイル

ledger の登録簿に 3 つの種類を足す（持ち主 `issue`）。

| 種類 | file | 中身 |
|---|---|---|
| `ISSUE` | `issue.json` | `repo`・`marker`・最後に `complete` まで同期した `goal_version`・`design_version`・`landings_version`（まだなら `-`）・`approved`（指紋か null）・`issues`（鍵ごとの `number`・`id`・`body_hash`（採った本文が描画と違えば null）・`linked`・`ordered`・`state`） |
| `ISSUE_DRAFT` | `draft.json` | `hash`・拠った版・`items`（鍵ごとの `title`・`body`（置き場のまま）・`op`（`create`・`update`・`keep`）・`number`・`link`（親に結ぶ）・`reorder`（sub-issue の並びで動かす）） |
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
- `since` は `init` の時刻の 1 日前にする。手元の時計が GitHub より進んでいても、作った直後の Issue を一覧から落とさないため。
- 偽の `gh` の一覧は `since`・`state`・`per_page` を見ずに全件を返す。一覧の 1 ページの限界と並びの順は、テストでは見えない。
- 本物の repo での通しと、作った直後の Issue が一覧に返ることは未確認（loom-issue.md「未確認の前提」）。sub-issue の一覧が並び（priority）の順で返ることも、GitHub の文書に書かれておらず未確認。`orderMoves` と完了の照合はこの順を前提にする。
- 人が phase の Issue を別の親へ移していると、結ぶ呼び出しは 422 で拒まれうる（`replace_parent` を付けない）。`gh_failed` で止まり、呼び直しても同じなので、利用者が戻す。

## 形式モデル

`tests/formal/loom-issue/` に、1 run の中の承認・作る・採る・結ぶ・並べる・本文を直すと、各操作の後の落ち、人の操作（本文を直す・閉じる・親から外す・並べ替える）と設計の変更を TLA+ で書く。結ぶ・並べると完了の照合は GitHub の今の並びから決める。

- 不変条件・証人・変異と探索の範囲は `tests/formal/loom-issue/README.md` が正本。不変条件は loom-issue.md の完了の条件の 4 つ（二重に作らない、結ばれない phase を残して complete にしない、承認の前に作らない・変えない、閉じた Issue と人が直した本文を変えない）を含む。
- GitHub の一覧の遅れ、`gh` の失敗の種類、answer が利用者から来たことはモデルの外で、fixture とレビューで見る。
- `check.sh` は `TLA2TOOLS` の jar の sha256 を `versions.mk` と照らしてから流す。

## テスト

- `scripts/render.test.mjs`: 描画（並び・置き場・目印・確かめ方・phase 1 つ・絶対 path の表・長さ）、下書きの指紋、`orderMoves` の全ての並べ替えからの収束。
- `scripts/flow.test.mjs`: `gh` を PATH の差し替えに置いた通し（`scripts/fake-gh.cjs`）。偽の `gh` は 1 つの node のファイルで、状態を JSON のファイル（環境変数 `GH_FAKE_STATE` の path）に持ち、その `faults` で「操作の後に失敗を返す」（作用はある）と「作用なしに失敗する」を注入する（`create`・`update`・`link`・`order` と、読むだけの `get`）。
- 完了の前の sub-issue の読み直しは手順の誤りへの守りで、それだけを外した変異を落とすテストは無い（偽の `gh` に、2 の後の sub-issue の一覧の読み出しで並びを変える注入を足せば書けるが、足していない）。
- 子 process の数を抑えるため、通しの run は 1 つの fixture の中で状況をつなげて確かめる。

## 問いの推奨（#379）

`questions` の各項は ledger の推奨の 4 欄を持つ（api.md「問いの推奨」）。`approve` は `noAdvice`（承認は下書きを確かめた利用者の判断）、直さない問い（人の手で直された・閉じた Issue・今の landings に無い `removed:*`）は `noAdvice`（人の編集を上書きするかは利用者の判断）。台帳の `L.questions` の項が 4 欄を持ち、`statusOf` が写す。欠く台帳は拒む（移行は書かない）。
