---
name: settle
description: >
  triage の未決・flow の未決と、検証を通っていない決定・要素の出典、両立しない決定の組を、裁定の種類のどれかで閉じ、probe で独立に検証して、
  通ったものだけを loom の stateDir に settle の契約（out/settle/resolutions.json・status.json）として残す内部スキル。
  loom の create の playbook の prd・spec の段が呼ぶ（spec は flow の後。prd は triage の後で、flow を通らない）。利用者が直接呼ばない。
  対象外: 依頼の仕分け（triage）、流れの描画（flow）、文書の執筆（draft）、独立した検証そのもの（probe）、通しの依頼（loom）。
disable-model-invocation: true
user-invocable: false
---

# Settle

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)

## 位置づけ

決めきれていない論点を、書く役が自分で合格扱いにすると、依頼者が決めていないことが仮置きとして文書に入る。裁定は書く役と別の検証（probe）を通ったものだけを使う。

- 静的に決まること（裁定の形・同じ論点の重複・指定の無い hold・evidence の実在・`answered_by` の引用の照合・target を共有する決定の組の列挙・項目の状態と連続失敗の回数・停止規則・probe の答えの取り込み）は CLI が決める。
- 判断（どの種類で閉じるか・値・問いの候補）は resolver、検証の判定は probe が行う。司令塔（この SKILL.md を読む session）は CLI と役を流し、出力に手を加えない。
- **loom の `next` はこの CLI を呼ばない。** `next` は `prd`・`spec` の段の手 1 を返し、司令塔が下の手順で CLI を呼ぶ（loom の scripts が import するのは ledger だけ）。
- settle は他のスキルを呼ばない。前段（`TRIAGE`・`TRIAGE_DECISIONS` と、仕様の段だけ `FLOW`）は `readContract` で読み、検証は問いの束（`SETTLE_QUERY`）を書いて、司令塔が probe を流す。probe の答え（`PROBE_ANSWER`）は `readContract` で読む。

## 手順

CLI は `[SKILL_DIR]/scripts/settle-cli.mjs`。出力は JSON 1 行（拒否は終了コード 2 と stderr の理由）。`init` の入力ファイルは `stateDir` の外に置く（中なら拒む）。`ingest --result` は `begin` が返す `result`（`stateDir` の中）をそのまま渡せる。

1. `init --state <stateDir> [--limit <周の上限>]`。`TRIAGE_STATUS` が complete でなければ拒む。仕様の段（`TRIAGE` の plan に要求文書以外がある）は `FLOW_STATUS` の complete も要る。PRD の段（plan の文書が `requirements/` だけ）は flow を通らず、残った `FLOW` も読まない。上限の既定は 2（loom の config から渡す）。検証する項目は、裁定・決定（既定・先例・不変条件）・flow の要素の出典と、`targets` を共有する決定の組（`pair`。出どころを問わない。同じ条件で両立するかを probe が見る）。返り値の `untargeted` は、`targets` が無く、組で見ていない決定の ID。
2. `begin --state <stateDir>`。`step` で分かれる。
   - `resolver`: 3 へ。裁定する物（`topics`）と、失敗した項目への指定（`orders`）を返す。どちらも無い周は CLI が自分で検証に進める。
   - `probe`: 5 へ。問いの束（`SETTLE_QUERY`）は書き済み。
   - `null`: `stop` を読んで終わる（下の「止まったとき」）。
3. resolver を 1 体起動する（[agents/resolver.md](agents/resolver.md)）。`begin` の出力をそのまま渡し、結果は `begin` が返した `result` のパスに書かせる（`{ "resolutions": [...] }`）。
4. `ingest --state <stateDir> --result <result のパス>`。結果の形の誤りは何も書かずに拒む（直しの回数に数えない）。`answered_by` の evidence に、依頼文・渡した文書・goal の引用・これまでの回答の文に逐語で在る `quote` が 1 件も無いときも同じ。通れば `SETTLE_RESOLUTIONS` を書き、`step` で分かれる。`probe` なら問いの束も書き済みで 5 へ。`resolver` なら検証に出す物が無く（束は無い）、2 に戻る。`null` なら `stop` を読んで終わる。指定の無い hold と、`measured` の evidence の不備（開けない・`line`／`quote` が無い・その行に `quote` が無い）は、検証を待たず不合格に数える（`measured`・`answered_by` 以外の evidence は静的には照らさず probe が見る）。
5. `step: probe` のときだけ、司令塔が問いの束（`query` が指す `probe-query-<束>.json`）で probe を同じ `stateDir` に流す。流し方は loom の [references/create.md](../loom/references/create.md)。
6. `absorb --state <stateDir>`。probe の答えを項目の状態に機械的に写し、停止規則を当てる。答えが無いときは拒む（答えを待たず「答え無しの不合格」として数えるなら `--missing true`）。
7. 2 に戻る。`begin` が `step: null` を返すまで繰り返す。
8. 再開できる `needs_input`（下の表）で止まったら、`SETTLE_STATUS.questions` の全ての問いへの答えを `{ "answers": [{ "id", "text" }] }` で `stateDir` の外に書き、`answer --state <stateDir> --answers <file> [--by user|judgment --ref <判断の記録>]` を流して 2 に戻る。問いは推奨の 4 欄（`has_recommendation`・`recommendation`・`evidence`・`risk`）を持つ。利用者の回答は `--by user`（既定）。playbook の段が利用者に返さず自律判断で進めたときは `--by judgment` と判断の記録の参照（`--ref`）を渡し、利用者の回答として扱わない。判断の集め方と記録は loom の [references/create.md](../loom/references/create.md)。`question` の停止で候補を選ぶときは、`SETTLE_RESOLUTIONS` の同じ `id` の `options` の `label` をそのまま `text` に書く。それ以外の文は自由記述として扱う（下の表の `question`）。欠けた問い・知らない id・周の余りが無い停止は何も書かずに拒む。

## 止まったとき

止まる理由は `SETTLE_STATUS.stopped.cause`、再開の可否は `scripts/settle-core.mjs` の `CAUSES` が持つ。

| 止まり | 条件 | 再開 |
|---|---|---|
| `needs_input`（`hold_failed`） | 保持規則が連続 2 回、検証に落ちた | 周が残っていればする。落ちた項目ごとの問い（`questions`）に裁定を答え、`answer` で次の周へ。落ちていた項目の連続失敗は 0 に戻り（RulingAnswer）、resolver は `answer` の指定でその裁定どおりに書き直す。周が残っていなければしない（`init` からやり直す） |
| `needs_input`（`converted_failed`） | 問いから変換した裁定が検証に落ちた（落ちた回数に猶予は無い） | 同上 |
| `needs_input`（`cycle_limit`） | 周の上限に達してなお、検証を通っていない項目が残る。または回答のあとの再開に使える周が無い | しない。残った項目を人が裁定するか、上限を上げて `init` からやり直す |
| `needs_input`（`question`） | 検証を通った問いが回答を待つ（`questions` に載る） | する。候補の `label` なら、`answer` がその `label` と候補の `supersedes` を問いの裁定に写して閉じる。自由記述は写さず、次の周で resolver が `answered_by` か `hold` に書き直し、probe が当てはめを確かめる（`hold` 以外の裁定には、CLI が回答の文を `answer` に残す） |
| 拒否（終了コード 2） | 結果の形の誤り・同じ論点の有効な裁定の重複・`answered_by` の引用が照合元に無い・`init` の入力が `stateDir` の中・束を作ったあとの台帳の変更・triage の後の入力の文書の変更 | 理由は stderr。呼ぶ側が直して同じコマンドを流す。引用の拒否は、理由を渡して resolver を起こし直す。同じ裁定が引用で 2 回続けて拒まれたときの扱いは loom の [references/create.md](../loom/references/create.md#手-1-文書の設計) |

周の上限は再試行の数で、初回の波は数えない（上限 2 なら計 3 波）。連続失敗は、合格で 0 に戻る。問いは 2 回落ちると次の周で変換（保持規則か別の問い）を指定される。`undecided`・答え無し・確認の不一致は合格に数えない。

## 出力

契約ファイルは `stateDir/out/settle/` の下。読む側は ledger の `readContract` で読む。

| 種類 | ファイル | 中身 |
|---|---|---|
| `SETTLE_RESOLUTIONS` | `resolutions.json` | `resolutions`（ID は `RS-<数字>`。`ruling`・`about`・`cycle` と、ruling ごとの欄）と自分の `resolutions_digest`。持てない欄は欄ごと消す |
| `SETTLE_STATUS` | `status.json` | 停止の状態、`limit`・`rounds`・`gates`・`phase`、`items`（`kind`・`id`・`state`・`fails`・`form`・`prev_kind`・`reason`。`pair` は `members` も）、問いの束の `bundle`、`reflect`・`integrity` |
| `SETTLE_QUERY` | `probe-query-<束>.json` | probe にかける問いの束（verdict は `pass`・`insufficient_grounds`・`value_as_method`・`decidable`・`mapping`・`conflict`。`verify.mode` は `none`） |

## 役とモデル

| 役 | 指示 | 数 |
|---|---|---|
| resolver | [agents/resolver.md](agents/resolver.md) | 波ごとに最大 1 体（初回＋再試行。上限 2 なら最大 3 体） |
| probe | 司令塔が流す（loom の [references/create.md](../loom/references/create.md)） | 波ごとに最大 1 束（同） |
