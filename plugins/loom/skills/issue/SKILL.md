---
name: issue
description: >
  照合済みの目標の契約（out/goal/goal.json）と完了した設計の契約（out/design/design.json の landings と設計の写し）から、
  親の GitHub Issue と phase ごとの sub-issue を、利用者が承認した下書きのとおりに作って結び、位相順に並べるスキル。
  同じ stateDir で呼び直すと、設計の変更を本文へ同期し、閉じた Issue・人が直した本文・消えた phase は変えずに問う。
  loom が計画（plan）の段を呼ぶときと、「この設計から phase ごとの Issue を作って」「設計の変更を Issue に反映して」のような依頼で使うこと
  （Use when turning a verified goal and a completed design's landings into a parent GitHub issue with ordered phase sub-issues, after user approval of the draft）。
  対象外: 目標の固定から差し戻しまでの通しの依頼と、計画から Issue までの通し（loom:router の plan）、決めきれない論点の裁定の Issue の起票（loom:prd-spec）、目標の固定（loom:goal）、設計の作成（loom:design）、Issue を閉じる・開き直す・消す操作、ラベル・マイルストーン・担当者・Projects の設定、gh の認証。
disable-model-invocation: true
---

# Issue

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [出力](#出力)
- [限界](#限界)
- [参照](#参照)

## 位置づけ

- 役（Workflow）を持たない。本文は scripts が goal と design の契約から描く。
- GitHub への書き込みは、利用者が承認した下書き（指紋で結ぶ）の Issue を、その下書きのとおりに作り・直し・結び・並べる操作だけ。承認は利用者から受け、自分で `answer` を作らない。
- 閉じる・開き直す・消す操作は持たない。

## 手順

CLI は `node [SKILL_DIR]/scripts/issue-cli.mjs`（以下 `CLI`）。出力は JSON。`gh` が認証済みであること。

1. 台帳を作る（既にあれば 2 へ）。`--repo` は Issue を作る repo。`--run-repo` は run を記録する repo のディレクトリ（GitHub の repo とは別）。

   ```bash
   CLI init --state <stateDir> --repo <owner>/<name> [--run-repo <dir>]
   ```

   - `--run-repo` が実在するディレクトリでなければ init は終了状態 2 で終わる。
   - 黒板の親の参照が生きた別の run を指せば、その run の子として親の記録に載り、記録の失敗では止まる（終了状態は 2。排他の待ち切れは 3）。
   - それ以外は自分の run に記録する。`--run-repo` が無くても、参照が終わった run か自分の run を指せばその run の置き場に開く。参照も `--run-repo` も無ければ記録されない。
   - 自分の run の記録が在るのに読み書きできない（`run_record_failed`）ときは、記録無しで続く。記録の場所や `rows.jsonl` が消えた・壊れた（`run_ref_broken`）ときは、単独でも終了状態 2 で止まる。
   - 規則の正本は [持ち主ごとの記録の規則](../ledger/references/api.md#持ち主ごとの記録の規則)。
   - 終了状態が 0 でない（JSON の `ok` が false）ときは、出力を報告して止まる。

2. `CLI next --state <stateDir>` を流し、`stop` で分ける。
   - `complete`: 全ての Issue があり、GitHub の今の sub-issue に位相順に並び、本文が今の設計と合う。ただし `dismiss` で受け流した `edited:`・`closed:` の Issue は、本文が古いまま（か人が直したまま）でも合うものとして数える。終わる。
   - `needs_input`: `questions` を見る。
     - `approve`: `out/issue/draft.json` の題・本文・操作（`op` の `create`・`update`・`keep`、親に結ぶ `link`、並びで動かす `reorder`）を利用者に示し、承認を受けたら `CLI answer --state <stateDir> --id approve --text <draft_hash>` を流して 2 に戻る。承認が無ければ止まる。
     - `edited:<鍵>`・`closed:<鍵>`・`removed:<鍵>`: その Issue を変えない問い。利用者が受け流すと決めたら `CLI dismiss --state <stateDir> --id <問いの id> --reason <理由>` を流して 2 に戻る。
   - `blocked`: `cause` と `reasons` を報告して止まる。`precondition` は goal か design をやり直す。`gh_failed` は原因を直してから 2 を呼び直せば、記録と GitHub の今の状態から残りの操作を決めて続く。`sub_issues_unavailable` はその repo で sub-issue が使えない（親の Issue だけが先にできている）。
   - 終了状態が 0 でない（JSON の `stop` が無い）: 出力を報告して止まる。完了の前の照合で GitHub の sub-issue の並びが合わなかった場合を含む。
3. 設計が変わったら 2 を呼び直す（同期）。

現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- `out/issue/issue.json`（`KIND.ISSUE`）: 鍵ごとの Issue の番号と記録
- `out/issue/draft.json`（`KIND.ISSUE_DRAFT`）: 承認を求める下書き
- `out/issue/status.json`（`KIND.ISSUE_STATUS`）

## 限界

- 再開で目印を探す一覧は 1 ページ（100 件）だけを読む。run の間に 100 件より多くの Issue が更新された repo では、落ちた後の再開で目印を見落として二重に作りうる。
- 落ちた後に目印で採った Issue の本文が今の設計と違えば、人が直した本文と同じに `edited:<鍵>` を問う（設計を変えただけでも問う）。
- 承認した下書きのままなら、人が外した・並べ替えた sub-issue は問わずに結び直し、並べ直す。
- 絶対 path は決まった root（`/Users`・`/home`・`/tmp` など）の下だけを置き換える。他の root の下の path と Windows の path は本文に残る。
- 人が phase の Issue を別の親の sub-issue へ移すと、結び直しが GitHub に拒まれうる（未確認）。拒まれれば `gh_failed` が続く。元の親へ戻すか、その phase を設計から外す。
- 同期は本文だけを直し、Issue の題は作った時のまま残る。
- 本物の repo での通しと、作った直後の Issue が一覧に返ること、sub-issue の一覧が並びの順で返ることは未確認。

## 参照

- [references/design.md](references/design.md): op・前提の照合・本文の描き方・承認・再開・同期・契約ファイル・GitHub の口。
