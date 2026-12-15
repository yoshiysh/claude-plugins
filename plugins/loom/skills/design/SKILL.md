---
name: design
description: >
  固定した目標の契約（out/goal/goal.json）と入力ファイルから、方式設計（arch: 単位分割・境界の約束・写し・依存・phase）と
  単位ごとの詳細設計（spec: 仕様・受け入れ・振る舞い・分け方・ケース・前提・決めきらない語の照合）を独立した役で作り、
  設計書と契約ファイル（out/design/design.json）を返す設計専用のスキル。
  差し戻しの要求（方式設計または特定単位の詳細設計のやり直し）を rework で受け、該当単位と依存元の設計だけをやり直す。
  loom の段の流れでは、仕様（--spec）の ID を covers にし、テストの設計（out/test/test-design.json）のファイルを単位に受け持たせ、ケースは書かない。
  「この目標から方式設計と詳細設計を作って」「この単位の設計を指摘の原因に沿ってやり直して」のような設計だけの依頼と、
  loom が設計の段を呼ぶときに使うこと
  （Use when creating or reworking architecture and per-unit specifications from a fixed goal contract with mechanical shape and premise checks）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、目標の固定と照合（loom:goal）、設計書の網羅検査（loom:audit）、テストや実装の執筆（loom:test・loom:implement）。
disable-model-invocation: true
---

# Design

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 位置づけ

- 固定した目標の契約（`out/goal/goal.json`、受け止められていない成果が 0 件）を前提に、方式設計（`architect`）と詳細設計（`unit_designer`）の 2 段を流す。
- 現状の検査の指摘は `--baseline <file>` として入力で受け、`audit` の status は直接読まない。
- 差し戻しの要求は `rework` で受け、自分の台帳の単位にやり直しの印を付ける。下流（`test`・`implement`）は設計の指紋（`design_hash`）が変わったことで古いと分かるため、`design` は下流を知らない。

## 手順

CLI は `node [SKILL_DIR]/scripts/design-cli.mjs`（以下 `CLI`）。出力は JSON。

1. **目標契約の確認**: `out/goal/goal.json` があり、受け止められていない成果が 0 件で、Goal が完了し、照合済み版と契約版が一致することを確かめる。条件を満たさない場合は、先に goal の本文を出して（下の「呼ぶ」）照合を済ませる。
2. **初期化**: `CLI init --state <stateDir> --repo <repo>` を流す（必要に応じて `--input <path>`・`--target <path>`・`--baseline <file>`・`--mode create|update`・`--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>`）。
3. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'arch'` または `step: 'spec'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop` があれば「[止まったとき](#止まったとき)」に従う。
4. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 3 に戻る。
5. **差し戻し（必要時）**: 設計レビュー等で差し戻されたら `CLI rework --state <stateDir> --layer arch` または `--layer unit --unit <id> --cause <text>`（あるいは `--file <json>`）を流し、手順 3 に戻る。

loom の段の流れでは、loom の driver が返す子のコマンドをそのまま流し、その後は手順 3・4 を止まるまで回す。詳細は [references/design.md の段の流れ](references/design.md#段の流れp2)。

- `CLI init --state <stateDir> --repo <repo> --spec <仕様> --stage <段> --loom-call <id>`: テストの設計（`out/test/test-design.json`）が要る。開いている指摘を役に渡す。
- `CLI restart --state <stateDir> --stage <段> --loom-call <id>`: 方式設計から作り直す。開いた呼び出しは結果を取り込まずに閉じる。
- `CLI check --state <stateDir> --stage <段> --loom-call <id>`: 呼び出しの項の検査（`units`）を流し、指摘の記録を書く。Workflow は呼ばない。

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
  name: "loom:design-run",
  args: <next の出力の args をそのまま>
})
```

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| `complete` | `design_file`（`out/design/design.json`）と描画された設計書（`_architecture.md`・`<unit>.md`） | 設計の差し戻しがあれば `CLI rework` の後で `next` |
| `needs_input` | `reasons` と `questions`（方式設計の質問・試行上限 `attempts:arch` / `attempts:<unit>`・`max_unit_rounds` 超過 `rounds:*`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `needs_input`（experiment の問い） | `status.json` の `experiments`（動かして決まる問い）。loom が verify の `experiment` を流して `out/verify/experiments.json` ができたら、`CLI experiment --state <stateDir>` で答えを取り込む（`decided` は根拠つきの答え、`undecided` は利用者への問いのまま）。答えを直すには `CLI answer --state <stateDir> --id <id> --text "<答え>" --replace true`（方式設計が差し戻される） | `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`）と理由 | 原因を直して `next`（環境の失敗で増えた試行は再開時に戻る） |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- `out/design/design.json`（`KIND.DESIGN`）: 単位一覧（各単位の振る舞い不変の基準を固定するテストのファイル `pins` を含む）・境界の約束・写し・phase（`landings` と、`version` に入れない指紋 `landings_version`）・各単位の `design_hash`・設計書の写しの名前と指紋（`files`・`arch_file`・`units[].file`）・`link_pattern`
- `out/design/status.json`（`KIND.DESIGN_STATUS`）。段の流れでは `loom_call` に呼び出しの id を持つ
- 段の流れ: `check` の指摘の記録（`out/design/stages/<段>/findings-*-units.json`）
- `out/design/docs/_architecture.md`・`out/design/docs/<U>.md`: 完了のときに出す設計書の写し。ほかのスキルは ledger の `readAttached` で指紋を照らして読む
- `<stateDir>/design/docs/`: 描き直しのための design 自身の置き場（契約ではなく、ほかのスキルは読まない）

## 役とモデル

`scripts/roles.json` が正本（`architect`・`unit_designer`）。`init --roles <file>` で上書きできる。

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。

| 呼ぶ | いつ呼ぶか |
|---|---|
| `goal` | 「目標契約の確認」の条件を満たさないとき |

## 参照

- [references/design.md](references/design.md): 方式設計・詳細設計の照合規則、描画形式、指紋計算、差し戻しと `max_unit_rounds`。
