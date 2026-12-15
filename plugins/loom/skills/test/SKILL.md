---
name: test
description: >
  設計の契約（out/design/design.json）にある code 単位の詳細設計とケースから、実装より先に実装と別の担当（test_writer）がテストファイルだけを書き、
  受け持ち外の変更を ledger の照合で拒んで各単位のテスト指紋を契約ファイル（out/test/status.json）に返すテスト執筆専用のスキル。
  設計の指紋（design_hash）が変わった単位や rework で差し戻された単位だけを書き直す。
  loom の段の流れでは、仕様（--spec）から先にテストの設計（out/test/test-design.json）を書き、そのファイルごとにテストを書いて機械検査の記録を返す。
  「この設計から実装より先にテストを書いて」「この単位のテストを設計に合わせて書き直して」のようなテスト執筆だけの依頼と、
  loom がテストの段を呼ぶときに使うこと
  （Use when writing unit tests ahead of implementation from a design contract with strict owned-file verification）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、設計書の作成（loom:design）、実装の執筆（loom:implement）、check や通しの実行（loom:verify）。
disable-model-invocation: true
---

# Test

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [参照](#参照)

## 位置づけ

- `out/design/design.json`（`KIND.DESIGN`）の `code` 単位だけを対象にし、実装より先に実装と別の担当・別モデル（`test_writer`）でテストを書く。
- 受け持ちの `tests` ファイル以外の変更は `ledger` の `outsideChanges` で検知し、`write_outside` として拒否する。
- 設計の指紋（`design_hash`）が変わると `tests_for !== design_hash` となり自動で再テスト対象になる。
- 書いたテストの検出力（実装の前に落ち、実装の後に振る舞いを壊す変異で落ちること）は、このスキルでなく verify が固定したテストの argv で流して確かめる。このスキルは何も実行しない。
- 設計の単位の `pins`（振る舞い不変の基準を固定するファイル）には、基準の本文が言う範囲の今の実装の振る舞いを固定するテストを書く（期待値は今の実装から決める）。
- loom の段の流れ（`init --spec`）では、設計の契約を使わず、`test_designer` が仕様と goal の基準からテストの設計（`out/test/test-design.json`）を先に書き、`test_writer` はそのファイルごとにケースの SP の ID をテストに書く。詳細は [references/design.md の段の流れ](references/design.md#段の流れp2)。

## 手順

CLI は `node [SKILL_DIR]/scripts/test-cli.mjs`（以下 `CLI`）。出力は JSON。

1. **初期化**: `CLI init --state <stateDir> --repo <repo>` を流す（必要に応じて `--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>`）。`out/design/design.json` が無い場合は拒否する。
2. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'tests'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop` があれば「[止まったとき](#止まったとき)」に従う。
3. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 2 に戻る。
4. **差し戻し（必要時）**: テストの欠陥で差し戻されたら `CLI rework --state <stateDir> --unit <id> --cause <text>`（または `--file <json>`）を流し、手順 2 に戻る。

loom の段の流れでは、loom の driver が返す子のコマンドをそのまま流し、その後は手順 2・3 を止まるまで回す。

- `CLI init --state <stateDir> --repo <repo> --spec <仕様> --stage <段> --loom-call <id>`: テストの設計から始める（設計の契約を求めない）。
- `CLI restart --state <stateDir> --step plan|write [--stage <段>] --loom-call <id>`: `plan` はテストの設計を、`write` はテストの執筆を始め直す。開いた呼び出しは結果を取り込まずに閉じる。
- `CLI check --state <stateDir> --stage <段> --loom-call <id>`: 呼び出しの項の検査（`cases` か `ids`）を流し、指摘の記録を書く。Workflow は呼ばない。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が repo のテストファイルと `stateDir` に書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:test-run",
  args: <next の出力の args をそのまま>（step が plan でも tests でも同じ）
})
```

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| `complete` | `out/test/status.json`（全 `code` 単位の `tests_for`・`tests_hash`。段の流れの `plan` では `out/test/test-design.json`） | 設計が変わったか `CLI rework` の後で `next`（段の流れは loom の次の呼び出し） |
| `needs_input` | `reasons` と `questions`（試行上限 `attempts:<unit>`・`attempts:plan`・`max_unit_rounds` 超過 `rounds:<unit>#<cycle>`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`）と理由 | 原因を直して `next`（環境の失敗で増えた試行は再開時に戻る） |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- repo 上の各 `code` 単位のテストファイル（`u.tests`）
- `out/test/status.json`（`KIND.TEST_STATUS`）: 各 `code` 単位の `design_hash`・`tests_for`・`tests_hash`・`rounds`。段の流れの単位はテストの設計のファイルで、`loom_call` に呼び出しの id を持つ
- 段の流れ: `out/test/test-design.json`（`KIND.TEST_DESIGN`）と、`check` の指摘の記録（`out/test/stages/<段>/findings-*-cases.json`・`*-ids.json`）

## 役とモデル

`scripts/roles.json` が正本（`test_designer`・`test_writer`: 既定 `sonnet` / `high`）。`init --roles <file>` で上書きできるが、同じ盲点を持ち込まないよう実装役（`implementer`）と別モデルの組を崩さないこと。

## 参照

- [references/design.md](references/design.md): テスト執筆の波・受け持ち外変更の照合・共有 fixture 時の指紋再取得・差し戻しと `max_unit_rounds`・段の流れ（テストの設計・`restart`・`check`）。
