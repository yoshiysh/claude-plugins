---
name: design
description: >
  固定した目標の契約（out/goal/goal.json）と入力ファイルから、方式設計（arch: 単位分割・境界の約束・写し・依存）と
  単位ごとの詳細設計（spec: 仕様・受け入れ・振る舞い・前提・決めきらない語の照合。仕様を渡さないときは分け方・ケースも）を独立した役で作り、
  設計書と契約ファイル（out/design/design.json）を返す設計専用のスキル。
  差し戻しの要求（方式設計または特定単位の詳細設計のやり直し）を rework で受け、該当単位と依存元の設計だけをやり直す。
  「この目標から方式設計と詳細設計を作って」「この単位の設計を指摘の原因に沿ってやり直して」のような設計だけの依頼と、
  loom が設計の段を呼ぶときに使うこと
  （Use when creating or reworking architecture and per-unit specifications from a fixed goal contract with mechanical shape and premise checks）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、目標の固定と照合（loom:goal）、設計書の網羅検査（loom:audit）、テストや実装の執筆（loom:test・loom:implement）。
disable-model-invocation: true
user-invocable: false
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
- 先に書かれたテストの設計（`out/test/design.json`）が在れば、方式設計の役の入力に加える。テストの割り当てはその契約から取り、合わない提出を拒む。完了の時にも照らし、後からテストの設計が変わっていれば、方式設計からやり直す。
- 仕様（spec の段の生成物）を `--spec <file>` で渡すと、単位の `covers` は仕様の ID（見出しか箇条書きの記号の直後、または印 `[状態遷移]` 等が続く行頭の `SP-AUTH-001` の形。コードフェンスの中と表は読まない）から選び、仕様の全ての ID をどれかの単位が受け持つ。ケースと分け方は詳細設計に置かず、テストの設計（`test` の `design`）が持つ。goal の不変・再現の基準も、仕様の ID に加えて、受け持つ単位（`covers` に挙げ、`pins`・`repros` を持つ）が必ず要る。`--spec` を渡さないときは goal の基準・制約を受け持ち、詳細設計がケースを持つ。
- 差し戻しの要求は `rework` で受け、自分の台帳の単位にやり直しの印を付ける。下流（`test`・`implement`）は設計の指紋（`design_hash`）が変わったことで古いと分かるため、先に固定されたテストの設計の契約を除き、`design` は下流を知らない。
- 実コード直接検証（`code_contract`: `verus`・`lemmascript`）を対象とする単位では、詳細設計に仕様・具体例・事前事後条件の境界と、標準の計画承認ゲート（`spec_annotated_only: true` で注釈のみ先に作成し承認後に本体修正）か軽量パス（単一の純粋関数など小規模・低リスク対象。`unreviewed_tool_proof` 扱い）の区別、および CI 組み込み用コマンド（`ci_command`、計画のみ・証明のみ・ライブラリ単体では不要）を明記する。

## 手順

CLI は `node [SKILL_DIR]/scripts/design-cli.mjs`（以下 `CLI`）。出力は JSON。

1. **目標契約の確認**: `out/goal/goal.json` があり、受け止められていない成果が 0 件で、Goal が完了し、照合済み版と契約版が一致することを確かめる。条件を満たさない場合は、先に goal の本文を出して（下の「呼ぶ」）照合を済ませる。
2. **初期化**: `CLI init --state <stateDir> --repo <repo>` を流す（必要に応じて `--spec <path>`（繰り返し可）・`--input <path>`・`--target <path>`・`--mode create|update`・`--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>`）。
3. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'arch'` または `step: 'spec'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop` があれば「[止まったとき](#止まったとき)」に従う。
4. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 3 に戻る。
5. **仕様の受け持ちの検査（機械検査 `design_spec`）**: 完了の後、`CLI check-spec --state <stateDir> --out <file>`（仕様が変わったら `--spec <path>` で渡し直す）を流す。`<file>` には受け持ちの無い仕様の ID と仕様に無い `covers` の指摘の配列（層 `design`）が書かれ、loom の `--findings-file` にそのまま渡せる。
6. **差し戻し（必要時）**: 設計レビュー等で差し戻されたら `CLI rework --state <stateDir> --layer arch` または `--layer unit --unit <id> --cause <text>`（あるいは `--file <json>`）を流し、手順 3 に戻る。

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

- `out/design/design.json`（`KIND.DESIGN`）: 単位一覧（各単位の振る舞い不変の基準を固定するテストのファイル `pins` を含む）・境界の約束・写し・依存と分離の宣言（`boundaries`）・各単位の `design_hash`・設計書の写しの名前と指紋（`files`・`arch_file`・`units[].file`）・`link_pattern`
- `out/design/status.json`（`KIND.DESIGN_STATUS`）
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
