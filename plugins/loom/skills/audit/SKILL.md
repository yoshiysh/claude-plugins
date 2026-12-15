---
name: audit
description: >
  固定した目標の契約（out/goal/goal.json）に照らして対象（設計・計画・要求・仕様・コード・テストなどのファイル）を観点ごとに網羅的に検査し、
  確かめた指摘（根拠の段と主張の種類つき）と見ていない所（見られなかった単位・判定できなかった意図・全文レビューの未読）を台帳と契約ファイルに残して返す検査専用のスキル。
  呼ぶ側を知らない。全体の段の意図の判定・確認・束ねは問いの束を契約ファイルに書いて loom:probe に委ね、答えを取り込んで確定する。
  「この設計・計画を観点ごとに漏れなく検査して」「この実装が固定した目標を満たすか網羅的に検査して」「前回の続きから変わったファイルだけ検査し直して」のように
  検査だけを求められたときと、loom が各段の検査を呼ぶときに使うこと
  （Use when auditing files against a fixed goal contract file by file with machine-checked evidence, without fixing them）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、目標の固定と照合（loom:goal）、修正・生成の実行、振り返りと差し戻し（loom:retro）、
  1 体で 1 回で済む小さな確認、このリポジトリの差分・PR のレビュー（repo-review）。
disable-model-invocation: true
---

# Audit

## 目次

- [位置づけ](#位置づけ)
- [前提（目標の契約）](#前提目標の契約)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [全体の段（probe を呼ぶ）](#全体の段probe-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 位置づけ

- 対象を直さず、何も生成せず、実行もしない検査専用のスキル。
- 目標の固定と照合は goal が行い、audit は契約の受理条件を下の「前提（目標の契約）」で確認する。
- 意図の判定・確認・束ねの探索グラフは probe が担い、audit は意図の生成規則・問いの束の生成・答えの取り込みと確定だけを持つ。
- 指摘ごとに「主張の種類（`doc_mismatch` / `behavior`）」と「根拠の段（1〜5。audit は実行しないため 1〜3 のみ）」を付ける。振る舞いの主張（`behavior`）で段 3 以下の確定指摘は `unverified: true` として開示し、実行による実証は verify に委ねる。

## 前提（目標の契約）

`init`・`reframe`・`next` は、`out/goal/goal.json` がスキーマに適合し、`unmet` が 0 件で、Goal が完了し、照合済み版が契約版と一致するときに進む。条件を満たさない場合は先に goal の本文を出して（下の「呼ぶ」）照合を済ませる。

## 手順

CLI は `node [SKILL_DIR]/scripts/audit-cli.mjs`（以下 `CLI`）。出力は JSON。

1. 台帳を作る（既にあり、段や枠を差し替えるなら `reframe`、続きなら 2 へ）。

   ```bash
   CLI init --state <stateDir> --target <file> [--target <file> ...] \
     [--context <file> ...] [--repo <dir>] [--lenses lenses.json] [--roles roles.json] \
     [--seeds seeds.json] [--max-cycles N] [--max-agents-total N] [--phase <段>] [--link <正規表現>]
   ```

   `--lenses` は観点の束 `{ "lenses": [{ id, name, procedure }], "rules": { "layers": [...], "text": "..." } }`（`rules` は任意。観点の配列だけの形は拒む）。`rules.layers` は指摘に付けてよい層、`rules.text` は束の全ての読み手に渡す共通の規則。文書（要求文書・仕様書）を監査する固定の観点は [references/doc-lenses.json](references/doc-lenses.json) で、そのまま `--lenses` に渡す（[文書の観点](references/design.md#文書の観点)）。

   枠を差し替えるときは `reframe` を使う（同じ段で `frame_sig` が同じなら `kept: true` で読みを持ち越す。`--lenses` を省けば観点と規則を保つ）。

   ```bash
   CLI reframe --state <stateDir> --phase <段> --target <file> [--target <file> ...] \
     [--context <file> ...] [--repo <dir>] [--lenses lenses.json] [--link <正規表現>]
   ```

   loom の段の流れから呼ばれたとき（P2）は、`--target`・`--context` の代わりに層ごとの対象を `--layer-target <層>=<表記>`（繰り返し）で渡し、`--stage <段> --loom-call <id>` を足す（`init`・`reframe` のどちらも。`--target`・`--context` と一緒に渡すと拒む）。表記は repo（今の run の `LOOM_RUN.repo`）からの相対 path・`attached:DESIGN:<名前>`・`contract:TEST_DESIGN`・`contract:GOAL` のどれかで、単位の path は表記のまま返る。役は層を受けた層から、重さを `block`・`high`・`medium`・`low` から返す。status に `loom_call` を書く。検査が `complete` で止まった後、`CLI record --state <stateDir> --phase <段> --stage <段> --loom-call <id>` が、その phase の確定の指摘のうち ledger の `classifyFindings` の `required` だけを指摘の記録（`out/audit/stages/<段>/findings-*-llm.json`）に書く。細部は [references/design.md](references/design.md#段の流れp2)。

2. `CLI next --state <stateDir>` を流す。
   - `stop` があれば「止まったとき」へ。
   - `step` が `plan`・`unit_verify`・`full_review`・`file` なら、下の「Workflow を呼ぶ」で `args` を 1 回流し、返り値を JSON ファイルに保存して `CLI ingest --state <stateDir> --call <call_id> --result <file>` を流す。
   - `step` が `probe` なら、下の「全体の段（probe を呼ぶ）」を実行する。
3. 2 に戻る。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が `stateDir` に結果のファイルを書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:audit-run",
  args: <next の出力の args をそのまま>
})
```

args を書き換えない。役は `claim`・`query`・`submit` で台帳と直接読み書きし、計画役は原則の本文を `principle` で読む。返り値は起動の記録と token だけ。

計画役には原則の索引（`principle_index`、「いつ使うか」の 1 行）が query で渡る。計画役は当てはまる原則の本文を `principle` で読み、読んだ原則だけを観点の `seeds` に挙げる（命令行・規則・拒否の条件は [原則の索引と観点の種](references/design.md#原則の索引と観点の種333) が正本）。

## 全体の段（probe を呼ぶ）

`next` が `{ step: 'probe', bundle_id, query_file, answer_file }` を返したら、`out/audit/<query_file>` を引数として probe の本文を出して（下の「呼ぶ」）従う。probe が `out/probe/<answer_file>` を書いたら、次の `CLI next --state <stateDir>` が自動で取り込む（明示的に取り込むなら `CLI import-probe --state <stateDir>`）。開いた名寄せ（`alias`）があるときは名寄せの束を先に流し、名寄せが閉じてから残りの意図と束ねの束を流す。

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| complete | 確かめた指摘（`claim_kind`・`evidence_level`・`unverified` つき）、参考、見られなかった単位（`skip`）、全文レビュー未読（`full_review.unread`）、判定できなかった意図（`undecided`）、群（`groups`） | 対象が変わったら同じ台帳で `next` |
| needs_input | `reasons` と `questions`（計画の質問・計画欠陥 `P<n>`・`target_gaps`・試行上限 `attempts:plan` / `attempts:unit_verify`・上の層の指摘/群・検証不能の指摘） | `CLI answer --state <stateDir> --id <id> --text "..."` を流して `next` |
| limit | 上限（`max_cycles` または `max_agents_total`）とここまでの結果 | `CLI config --state <stateDir> --max-cycles N` / `--max-agents-total N` の後で `next` |
| blocked | `cause`（`input`・`target`・`failure`）と理由 | 原因を直して `next` |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加できる。

## 出力

- `out/audit/status-<label>.json`（`KIND.AUDIT_STATUS`。`<label>` は `--phase`、未指定なら `default`。段の流れでは `loom_call` を持つ）
- `out/audit/stages/<段>/findings-<run>-<entry>-<round>-<hand>-llm.json`（段の流れの `record` だけ）
- `out/audit/phase.json`（`KIND.AUDIT_PHASE`）
- `out/audit/probe-query-<bundle_id>.json`（`KIND.PROBE_QUERY`）

## 役とモデル

役（`planner`・`unit_verifier`・`full_reviewer`・`file_reader`）のモデルと effort とその理由は `scripts/roles.json` が正本で、`init --roles <file>` で上書きできる。

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。

| 呼ぶ | 条件 |
|---|---|
| `goal` | 「前提（目標の契約）」の受理条件を満たさないとき |
| `probe` | `next` が `step: 'probe'` を返したとき |

## 参照

- [references/design.md](references/design.md): 詳細設計（台帳・CLI・波・probe 契約・根拠の 5 段階と主張の種類・完了の条件）。
