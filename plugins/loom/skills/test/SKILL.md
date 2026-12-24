---
name: test
description: >
  実装の設計（out/design/design.json）の code 単位か、design コマンドで先に固定するテストの設計（out/test/design.json）の詳細設計とケースから、実装より先に実装と別の担当（test_writer）がテストファイルだけを書き、
  受け持ち外の変更を ledger の照合で拒んで各単位のテスト指紋を契約ファイル（out/test/status.json）に返すテスト執筆専用のスキル。
  設計の指紋（design_hash）が変わった単位や rework で差し戻された単位だけを書き直す。
  テストの設計（仕様の ID → 分け方 → ケース）を仕様に照らす機械検査 check-design も持つ。
  「この設計から実装より先にテストを書いて」「この単位のテストを設計に合わせて書き直して」のようなテスト執筆だけの依頼と、
  loom がテストの段を呼ぶときに使うこと
  （Use when writing unit tests ahead of implementation from a design contract with strict owned-file verification）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、実装の設計書の作成（loom:design）、実装の執筆（loom:implement）、check や通しの実行（loom:verify）。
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

- `out/design/design.json`（`KIND.DESIGN`）の `code` 単位か、`design` で書いたテストの設計 `out/test/design.json`（`KIND.TEST_DESIGN`）の単位を対象にし、実装より先に実装と別の担当・別モデル（`test_writer`）でテストを書く。
- 受け持ちの `tests` ファイル以外の変更は `ledger` の `outsideChanges` で検知し、`write_outside` として拒否する。
- 設計の指紋（`design_hash`）が変わると `tests_for !== design_hash` となり自動で再テスト対象になる。
- 書いたテストの検出力（実装の前に落ち、実装の後に振る舞いを壊す変異で落ちること）は、このスキルでなく verify が固定したテストの argv で流して確かめる。このスキルは何も実行しない。
- 設計の単位の `pins`（振る舞い不変の基準を固定するファイル）には、基準の本文が言う範囲の今の実装の振る舞いを固定するテストを書く（期待値は今の実装から決める）。

## 手順

CLI は `node [SKILL_DIR]/scripts/test-cli.mjs`（以下 `CLI`）。出力は JSON。

0. **テストの設計（実装の設計より先にテストを書くとき。loom の playbook の段 `test`）**: 設計の JSON を書き、`CLI design --state <stateDir> --repo <repo> --file <json> [--spec <仕様>...]` を流す。形は `{ "units": [{ "id": "U1", "title", "responsibility", "tests": [], "test_uses": [], "pins": [], "repros": [], "covers": [], "doc" }] }`（`covers` は goal の基準か制約の id。`--spec` を渡すと仕様の ID も挙げられ、`init --test-design` のケースがその単位へ渡る。渡さないと仕様の ID は拒む。`doc` はケースを書いた単位の文書の本文）。goal と合わない設計は、理由を返して何も書かずに拒む。直すときも同じコマンドで全体を出し直し、手順 2 へ進む（変えた単位だけが書き直しになる）。
0b. **テストの設計の検査（機械検査 `test_design`。必要時）**: `CLI check-design --spec <仕様> --design <テストの設計の JSON> --out <file>` を流す。台帳も設計の契約も要らない。`<file>` には指摘の配列（層 `test`）が書かれ、loom の `--findings-file` にそのまま渡せる。仕様の全ての ID にケースがあること、ケースの `covers` が分け方に実在し、分け方の全ての値を覆うこと、分け方の仕様の ID をケースが確かめることを、1 つの欠けで止めずに全て返す。形は [references/design.md](references/design.md) の「テストの設計」。

1. **初期化**: `CLI init --state <stateDir> --repo <repo>` を流す。0 で書いた設計から始めるときは `--design-from test` を付ける（既定は `design`。台帳に固定し、もう一方へは切り替わらない）。必要に応じて `--test-design <file>`（`check-design` を通したテストの設計。テストの担当は単位の `covers` の仕様の ID を確かめるケースを `inputs.cases` で受ける）・`--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>` を付ける。選んだ出どころの契約が無い場合は拒否する。
2. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'tests'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop` があれば「[止まったとき](#止まったとき)」に従う。
3. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 2 に戻る。
4. **差し戻し（必要時）**: テストの欠陥で差し戻されたら `CLI rework --state <stateDir> --unit <id> --cause <text>`（または `--file <json>`）を流し、手順 2 に戻る。ケースは init の `--test-design` で台帳に固定されるため、テストの設計を改めたら `check-design` を通した改訂を `--test-design <file>` で明示して渡す（付けなければ前のケースのまま）。ケースが変わる単位を全て `--unit` に含めないと拒む。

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
  args: <next の出力の args をそのまま>
})
```

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| `complete` | `out/test/status.json`（全 `code` 単位の `tests_for`・`tests_hash`） | 設計が変わったか `CLI rework` の後で `next` |
| `needs_input` | `reasons` と `questions`（試行上限 `attempts:<unit>`・`max_unit_rounds` 超過 `rounds:<unit>#<cycle>`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`）と理由 | 原因を直して `next`（環境の失敗で増えた試行は再開時に戻る） |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- repo 上の各 `code` 単位のテストファイル（`u.tests`）
- `out/test/design.json`（`KIND.TEST_DESIGN`。`design` を流したとき）: テストの設計の契約。単位の文書は `out/test/docs/<id>.md`
- `out/test/status.json`（`KIND.TEST_STATUS`）: 設計の出どころ `design_from` と、各 `code` 単位の `design_hash`・`tests_for`・`tests_hash`・`rounds`

## 役とモデル

`scripts/roles.json` が正本（`test_writer`: 既定 `sonnet` / `high`）。`init --roles <file>` で上書きできるが、同じ盲点を持ち込まないよう実装役（`implementer`）と別モデルの組を崩さないこと。

## 参照

- [references/design.md](references/design.md): テスト執筆の波・受け持ち外変更の照合・共有 fixture 時の指紋再取得・差し戻しと `max_unit_rounds`。
