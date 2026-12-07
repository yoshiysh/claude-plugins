---
name: design
description: >
  固定した目標の契約（out/goal/goal.json）と入力ファイルから、方式設計（arch: 単位分割・境界の約束・写し・依存）と
  単位ごとの詳細設計（spec: 仕様・受け入れ・振る舞い・分け方・ケース・前提・決めきらない語の照合）を独立した役で作り、
  設計書と契約ファイル（out/design/design.json）を返す設計専用のスキル。
  差し戻しの要求（方式設計または特定単位の詳細設計のやり直し）を rework で受け、該当単位と依存元の設計だけをやり直す。
  「この目標から方式設計と詳細設計を作って」「この単位の設計を指摘の原因に沿ってやり直して」のような設計だけの依頼と、
  loom が設計の段を呼ぶときに使うこと
  （Use when creating or reworking architecture and per-unit specifications from a fixed goal contract with mechanical shape and premise checks）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom）、目標の固定と照合（loom:goal）、設計書の網羅検査（loom:audit）、テストや実装の執筆（loom:test・loom:implement）。
---

# Design

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 位置づけ

- 固定した目標の契約（`out/goal/goal.json`、受け止められていない成果が 0 件）を前提に、方式設計（`architect`）と詳細設計（`unit_designer`）の 2 段を流す。
- 現状の検査の指摘は `--baseline <file>` として入力で受け、`audit` の status は直接読まない。
- 差し戻しの要求は `rework` で受け、自分の台帳の単位にやり直しの印を付ける。下流（`test`・`implement`）は設計の指紋（`design_hash`）が変わったことで古いと分かるため、`design` は下流を知らない。

## 手順

1. **目標契約の確認**: `stateDir` に `out/goal/goal.json` が無い場合は、先に `loom:goal` を呼んで目標の契約を固定する。
2. **初期化**: `node [SKILL_DIR]/scripts/design-cli.mjs init --state <stateDir> --repo <repo>` を流す（必要に応じて `--input <path>`・`--target <path>`・`--baseline <file>`・`--mode create|update`・`--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>`）。
3. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'arch'` または `step: 'spec'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop: 'needs_input'` なら、質問（方式設計の質問・試行上限・`max_unit_rounds` 超過）を利用者へ伝え、回答を受けたら `CLI answer --state <stateDir> --id <id> --text <text>`（または `CLI dismiss --state <stateDir> --id <id> --reason <text>`）を流して `next` に戻る。
   - `stop: 'complete'` なら完了。`out/design/design.json` と描画された設計書（`_architecture.md`・`<unit>.md`）が最新化されている。
4. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 3 に戻る。
5. **差し戻し（必要時）**: 設計レビュー等で差し戻されたら `CLI rework --state <stateDir> --layer arch` または `--layer unit --unit <id> --cause <text>`（あるいは `--file <json>`）を流し、手順 3 に戻る。

## Workflow を呼ぶ

> **Codex**: `Workflow` ツールが環境にあれば、そのまま使う。無い環境では `dynamic-workflow-runner` スキルを読み、この `scriptPath` と `args` をそのまま渡して実行する。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が `stateDir` に結果のファイルを書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。

```js
Workflow({
  scriptPath: "[SKILL_DIR]/scripts/design-run.js",
  args: <next の出力の args をそのまま>
})
```

## 出力

- `out/design/design.json`（`KIND.DESIGN`）: 単位一覧・境界の約束・写し・各単位の `design_hash`・描画した設計書ファイルのパス一覧・`link_pattern`
- `out/design/status.json`（`KIND.DESIGN_STATUS`）
- `<stateDir>/design/docs/_architecture.md`・`<stateDir>/design/docs/<U>.md`: 描画した方式設計書・詳細設計書

## 役とモデル

`scripts/roles.json` が正本（`architect`・`unit_designer`）。`init --roles <file>` で上書きできる。

## 呼ぶ

| スキル | いつ呼ぶか |
|---|---|
| `loom:goal` | `stateDir` に `out/goal/goal.json` が無いとき |

## 参照

- [references/design.md](references/design.md): 方式設計・詳細設計の照合規則、描画形式、指紋計算、差し戻しと `max_unit_rounds`。
