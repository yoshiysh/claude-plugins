---
name: flow
description: >
  triage が仕分けた決定と未決から、対象システムの工程の流れ（入力・工程・判断・出力）を 1 体の flowFramer に描かせ、
  各要素の出典・判断の判定表の網羅・失敗の行き先を静的に検査して、loom の stateDir に flow の契約（out/flow/flow.json・status.json）を書く内部スキル。
  loom の create の playbook の spec の段が triage の後で呼ぶ（prd の段では呼ばない）。利用者が直接呼ばない。
  対象外: 依頼の仕分け（triage）、前提の裁定（settle）、文書の執筆（draft）、通しの依頼（loom）。
disable-model-invocation: true
user-invocable: false
---

# Flow

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)

## 位置づけ

流れを描かずに項目を書くと、書かれなかった工程と分岐の値は文書のどこにも現れない。流れを初稿の前に閉じ、抜けを未決として前段で拾う。

- 静的に決まること（形・出典の実在・`{input}` の引用の照合・到達と行き先・判定表の網羅と一意・失敗の行き先・経緯の印・差し戻しの回数・符号の行き先・書き換えた要素の検出）は CLI が決める。
- 判断（何を工程と判断に分けるか・値の閉じ方・出典の選び方）は flowFramer 1 体が行う。
- 司令塔（このスキルを読む session）は CLI と flowFramer を流し、出力に手を加えない。
- **loom の `next` はこの CLI を呼ばない。** `next` は `spec` の段の手 1 を返し、この SKILL.md を読む司令塔が下の手順で CLI を呼ぶ（loom の scripts が import するのは ledger だけ）。
- flow は他のスキルを呼ばない。前段の契約（`TRIAGE`・`TRIAGE_DECISIONS`）と settle の契約（`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`。まだ無ければ無いものとして扱う）は ledger の `readContract` で読む。settle の契約は読むだけで書かない。

## 手順

CLI は `[SKILL_DIR]/scripts/flow-cli.mjs`。出力は JSON 1 行（拒否は終了コード 2 と stderr の理由）。

1. `init --state <stateDir>`。`TRIAGE_STATUS` が complete でないか、triage の単位に仕様書（`specifications/`）でない文書があれば（prd の段の triage）拒む。前の run の `FLOW` と控えを消し、`FLOW_STATUS` を作る。
2. `begin --state <stateDir>`。`step` が `flowFramer` なら 3 へ。`null` なら `stop` を読んで終わる。complete の flow に対しては、裁定の台帳の digest（`SETTLE_RESOLUTIONS.resolutions_digest`）が `FLOW_STATUS.resolutions_digest` と違うときだけ静的に数え直す（波を起こさない）。指摘も反映する箇所も無ければ digest を記録して complete のまま返し（`recount`）、あれば `reflect`・`reframe` の波に入る（設計文書「照合の連鎖」）。
3. flowFramer を 1 体起動する（[agents/flow-framer.md](agents/flow-framer.md)）。プロンプトに `begin` の `purpose`・`plan`・`decisions`・`open`・`writes_spec`・`findings`・`lint`・`sources`（依頼文と渡した文書の path）・`goal_quotes`（goal の決定の文と引用）・`flow`（`reflect`・`reframe` の波では `reflect`・`resolutions` も。flowFramer はこの 2 欄から写す箇所と決まった裁定を読む）と、結果を書く `result` のパスを渡す。flowFramer は `result` に JSON を 1 つ（`kinds`・`closure`・`elements`・`open`）書いて返る。結果は `begin` が返した `result` のパス（`stateDir` の `flow/` の中）に書き、そのまま `check --result` に渡す。
4. `check --state <stateDir> --result <result のパス>`。検査が落ちれば契約を書かず、指摘（`routes`: 符号・行き先・要素の ID）を返す。通れば `FLOW` を書く。スキーマに合わない結果（余分な欄・型の違い）も `FLOW_SHAPE` の指摘として同じ経路で差し戻し、回数に数える。
5. 2〜4 を、`begin` が `step: null` を返すまで繰り返す。`purpose` は `draft`（初稿）・`rework`（検査落ちの直し。前回の指摘つき）・`lint`（閉じた後の自己点検の直し）・`reflect`（検証に通った裁定を flow に写す。`reflect`・`resolutions` つき）・`reframe`（`reflect` に加えて、回答を持つ裁定で組み直す）。波の中で検査が落ちれば `rework` で直し、直しの回数は波ごとに数え直す。

lint（`LINT_*`）は止める規則ではなく通知で、閉じた流れに対して 1 回だけ直しを求める。直しが検査に落ちたら直す前の版が残り（`restored`）、直しが閉じて lint が残っても止めない（`notices` に残す）。lint が見る要素は、検証に通っていない要素（`SETTLE_STATUS.items` の要素が `verified` でない、または検証した版の digest が今の版と違う）だけ。settle の契約が無ければ全要素を見る。

## 止まったとき

停止の原因ごとの再開の可否は `scripts/flow-core.mjs` の `CAUSES` が持つ。どちらも再開できない（`init` からやり直す）。

| 止まり | 条件 | 次 |
|---|---|---|
| `needs_input`（`check_rework`） | 検査落ちが 3 回の直しでも通らない | 利用者に決定・未決を見直してもらい、`init` からやり直す |
| `needs_input`（`unknown_code`） | 符号の行き先の表（`FIXERS`）に無い符号が出た。直った扱いにして続けない | 符号の表と文面を直してから `init` からやり直す |
| 拒否（終了コード 2） | 結果が JSON でない・`open` の ID が `O-F<数字>` でない・前段が complete でない・spec の段の triage でない・triage の後に依頼文か渡した文書が変わった（triage の `init` からやり直す） | 理由は stderr。呼ぶ側が直して同じコマンドを流す（直しの回数に数えない） |

## 出力

契約ファイルは `stateDir/out/flow/` の下。読む側は ledger の `readContract` で読む。

| 種類 | ファイル | 中身 |
|---|---|---|
| `FLOW` | `flow.json` | `kinds`・`closure`・`elements`（id・type・kind・label と、型ごとの欄）・`open`（未決。ID は `O-F<n>`）。持てない欄は欄ごと消し、null は書かない |
| `FLOW_STATUS` | `status.json` | 停止の状態、`flow_digest`・`decisions_digest`、`rewritten`（直前の書き込みで中身が変わった要素の ID）、`resolutions_digest`（flow が最後に照らした裁定の台帳の digest。settle の契約が無いうちは null）、`reflected`（回答を flow に写し終えた裁定の ID）、`restored`・`notices`・`findings`・`routes`・`lint`・`check_rework`・`phase`（`draft`・`reflect`・`reframe`・`lint`・`done`） |

要素の型ごとに持てない欄がある（input は `branches`・`inputs`・`cases`・`effect`、step は `branches`・`inputs`・`cases`、decision は `next`・`effect`・`obtain`・`on_fail`・`obtain_source`、output は `branches`・`inputs`・`cases`・`effect`・`obtain`・`on_fail`・`obtain_source`。`may_fail` でなければ `on_fail`、`always` でなければ `obtain_source` も持てない）。持てない欄があれば `FLOW_SHAPE` で差し戻す。

## 役とモデル

| 役 | 指示 | 数 |
|---|---|---|
| flowFramer | [agents/flow-framer.md](agents/flow-framer.md) | 1（差し戻しのたびに 1 体起こし直す。上限は直し 3 回） |
