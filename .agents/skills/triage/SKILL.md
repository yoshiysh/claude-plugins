---
name: triage
description: >
  依頼文を読んで、執筆に要る論点を「確定・決定・未決」に仕分け、ドメインの 10 観点の判定・文書の分割・writer の単位（plan）を決定として起票し、
  plan の静的な検査を通して、loom の stateDir に triage の契約（out/triage/triage.json・decisions.json・status.json）を書く内部スキル。
  過去の run の決定と裁定は、利用者が渡す過去の stateDir から先例として集める。loom の mode author が並びの先頭で呼ぶ。利用者が直接呼ばない。
  対象外: 目標の固定（loom:goal）、流れ図の作成（flow）、前提の裁定（settle）、文書の執筆（draft）、通しの依頼（loom）。
disable-model-invocation: true
---

# Triage

## 目次

- [位置づけ](#位置づけ)
- [入力を作る](#入力を作る)
- [手順](#手順)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)

## 位置づけ

依頼の仕分けは 1 つの流れに 1 回だけ行い、後段（flow・settle・draft）は契約を読むだけにする。仕分けを後段がやり直すと、確定したはずの決定が段ごとにずれるため。

- 静的に決まること（結果の形・plan の検査・単位の依存の順・既存文書と単位の整合・先例の収集・差し戻しの回数）は CLI が決める。
- 判断（論点の仕分け・観点の判定・文書の分割・単位の切り方）は intake 1 体が行う。
- 司令塔（このスキルを読む session）は CLI と intake を流し、出力に手を加えない。仕分けの判定はしない。
- 往復（plan の検査が落ちたあとの intake の起こし直し）は loom の `next`（mode author）が `next` を呼び直して行う。この CLI は差し戻しの回数だけを数え、周は使わない。

## 入力を作る

依頼文と既存の文書のファイルを、`stateDir` の外に置く（CLI は `stateDir` の中の入力を拒む）。`stateDir` は先に作っておく。

| 引数 | 中身 |
|---|---|
| `--request` | 依頼文（必須） |
| `--fixed <文書のキー>=<ファイル>` | 改稿しない既存の文書（固定の要求文書・run の外の文書）。何度でも。sha256 を控え、どの単位にも入れさせない |
| `--existing <文書のキー>=<ファイル>` | 改稿する既存の文書。何度でも。どれかの単位に入れさせる |
| `--past <stateDir>` | 先例にする過去の run の stateDir。何度でも。決定（`TRIAGE_DECISIONS`）と裁定（`SETTLE_RESOLUTIONS`。検証の合否は見ない）を全部並べる（選ばない）。裁定の行は `kind: resolution`、利用者の回答に由来するものだけ `source: input` |

文書のキーは `requirements/<topic>`・`specifications/<topic>`（topic は英数字始まりで `.`・`_`・`-` を含められる）。分割前の run（旧 prd-spec の W）は先例として読まない。

## 手順

CLI は `[SKILL_DIR]/scripts/triage-cli.mjs`。出力は JSON 1 行（拒否は終了コード 2 と stderr の理由）。

1. `init --state <stateDir> --request <依頼文> [--fixed …] [--existing …] [--past …]`。前の run の契約（`TRIAGE`・`TRIAGE_DECISIONS`）を消し、`TRIAGE_STATUS` を作る。流し直せる。
2. `next --state <stateDir>`。`step` が `intake` なら 3 へ。`null` なら `stop`（`complete` か止まり）を読んで終わる。
3. intake を 1 体起動する（[agents/intake.md](agents/intake.md)）。プロンプトに、`next` の `request`・`existing`・`precedent`（先例の行そのもの。`from`・`id`・`kind`・`topic`・`value`・`source`）・`principles`・`rework`・`findings` と、結果を書く `result` のパスを渡す。intake は `result` に JSON を 1 つ書いて返る。intake を起動し直すときは、先に `next` を流す（起動数は `next` が開いた起動だけを数える）。
4. `ingest --state <stateDir> --result <result のパス>`。plan を検査し、通れば契約を書く（`stop: complete`）。落ちれば契約を書かず指摘（符号ごとの件数）を返し、`next` が前回の指摘つきで 3 を返す。契約のスキーマに合わない結果（欄の欠け・値違い・余分な欄）も `PLAN_SCHEMA` の指摘として同じ経路で差し戻し、回数に数える。
5. 2〜4 を、`next` が `step: null` を返すまで繰り返す。

plan の検査が落ちる符号: `PLAN_UNITS`（units の形（id は英数字と `_`・`-` だけ）・依存の循環・未知の依存）、`PLAN_ASPECT_UNKNOWN`・`PLAN_ASPECT_MISSING`・`PLAN_ASPECT_DUP`（10 観点の判定の欠け・重複・未知）、`PLAN_VERDICT`（三値以外）、`PLAN_UNASSESSED`（未評価の形）、`PLAN_REF`（該当・非該当が指す決定が無い）、`PLAN_INVARIANT_MISSING`（不可逆な操作があるのに不変条件が無い）、`PLAN_DOCS`（文書のキーの形・固定の文書が単位に入る・既存文書が単位に入らない）、`PLAN_SCHEMA`（契約のスキーマに合わない。理由は指摘の引数に並ぶ）。

## 止まったとき

| 止まり | 条件 | 次 |
|---|---|---|
| `needs_input`（`check_rework`） | plan の検査落ちが 3 回の直しでも通らない | 利用者に依頼文や既存文書を見直してもらい、`init` からやり直す。モデルは再開できない停止として扱う |
| `init` の拒否（終了コード 2） | 前の `status.json` がスキーマに合わず読めない（起動数を引き継げない） | 何も書き換えない。新しい `stateDir` でやり直す |
| 拒否（終了コード 2） | 結果が JSON でない・`decisions`/`open`/`plan` が無い・ID の重複や `O-T` の形違い・入力が `stateDir` の中・文書のキーの形 | 理由は stderr に出る。呼ぶ側が直して同じコマンドを流す（intake の直しではないので、差し戻しの回数に数えない）。`next` が開いた intake の起動は、この拒否でも 1 つ数える。`init` が無い・止まっている triage への `ingest` も拒み、何も書かず数えない |

## 出力

契約ファイルは `stateDir/out/triage/` の下。読む側は ledger の `readContract` で読み、ファイルを直接読まない。

| 種類 | ファイル | 中身 |
|---|---|---|
| `TRIAGE` | `triage.json` | `plan`（観点・分割・単位・自己完結の方針）、`open`（未決。ID は `O-T<n>`）、`precedent`（集めた先例）、`units`・`covers`・`plan_sha256` |
| `TRIAGE_DECISIONS` | `decisions.json` | 決定（`D-<n>`。`source` は input・default・precedent） |
| `TRIAGE_STATUS` | `status.json` | 停止の状態、`units`・`covers`・`plan_sha256`、固定の文書の `fixed_sha`、`open_tbd`・`new_tbd`・`entry_digest`、`check_rework`（差し戻しの回数）・`check_findings`、`agents_total`（`next` が開いた intake の起動を `ingest` ごとに 1 つ数える。拒否でも数え、直した結果の流し直しは数えない。`init` は引き継ぐ） |

`entry_digest`（既存文書の項目ごとの本文の指紋）と、既存文書から引き継ぐ開いている TBD（`open_tbd`・`new_tbd`）は、文書を読む draft が `DRAFT_STATUS` に書く。`TRIAGE_STATUS` の同名の欄は null と空の配列のまま残り、後から値は入らない（読む側は `DRAFT_STATUS` を読む）。

## 役とモデル

| 役 | 指示 | 数 |
|---|---|---|
| intake | [agents/intake.md](agents/intake.md) | 1（差し戻しのたびに 1 体起こし直す。上限は直し 3 回） |
