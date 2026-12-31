---
name: implement
description: >
  設計の契約（out/design/design.json）とテストの契約（out/test/status.json）を受け取り、依存の順に受け持ちのファイルだけを実装する実装専用のスキル。
  受け持ち外の変更と、テストの担当が先に書いたテストファイルの変更を ledger の照合（outsideChanges と tests_hash）で拒み、
  各単位の実装指紋を契約ファイル（out/implement/status.json）に返す。
  設計の指紋（design_hash）が変わった単位や rework で差し戻された単位だけを書き直す。
  「設計とテストに合わせて依存の順に実装して」「この単位の実装を原因に沿って作り直して」のような実装だけの依頼と、
  loom が実装の段を呼ぶときに使うこと
  （Use when implementing units in dependency order from design and test contracts while rejecting test-file and out-of-scope edits）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、設計書の作成（loom:design）、テストの先行執筆（loom:test）、check や通しの実行（loom:verify）。
disable-model-invocation: true
user-invocable: false
---

# Implement

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [参照](#参照)

## 位置づけ

- `out/design/design.json`（`KIND.DESIGN`）と `out/test/status.json`（`KIND.TEST_STATUS`、`code` 単位があるとき必須。テストの設計から始めた run では、`out/test/design.json` とともにテストのファイルの path で実装の単位に結ぶ）を読み、依存の順（`depends_on`）に受け持ちのファイル（`u.paths`）だけを実装する。
- 受け持ち外のファイル変更は `ledger` の `outsideChanges` で拒否し、テストファイルの変更は `outsideChanges` と `out/test/status.json` の `tests_hash` の二重で拒否する。
- 設計の指紋（`design_hash`）が変わると `impl_for !== design_hash` となり自動で再実装対象になる。
- 実コード直接検証（`code_contract`: `verus`・`lemmascript`）を対象とする単位では、計画承認ゲート（`approval_gate.status === "approved"`）を通過する前（`spec_annotated_only: true`）は型・事前事後条件の注釈と具体例の作成にとどめ、関数本体を変更しない。承認後に証明コードと本体修正を実装する。証明と独立レビューを通過した後、ビルド／CI への証明検査組み込み（`code_target.ci_command`）を行うか、`boundary_test` と同様に CI へ追加すべきコマンドとパスを報告へ明記する。ライブラリ単体・「計画のみ（`plan only`）」・「証明のみ」の依頼では、ソース本体変更や CI 組み込みを行わない。

## 手順

CLI は `node [SKILL_DIR]/scripts/implement-cli.mjs`（以下 `CLI`）。出力は JSON。

1. **初期化**: `CLI init --state <stateDir> --repo <repo>` を流す（必要に応じて `--roles <file>`・`--max-unit-rounds <n>`・`--max-agents-total <n>`）。`out/design/design.json` が無い場合、または `code` 単位のテストが最新の `design_hash` で完了していない場合、テストの割り当てが設計と合わない場合は拒否する。
2. **次の 1 手**: `CLI next --state <stateDir>` を流す。
   - `step: 'implement'` なら、返った `args` をそのまま渡して Workflow を呼ぶ。
   - `stop` があれば「[止まったとき](#止まったとき)」に従う。
3. **結果の取り込み**: Workflow の返り値をファイルに書き、`CLI ingest --state <stateDir> --call <call_id> --result <file>` を流してから手順 2 に戻る。
4. **差し戻し（必要時）**: 実装の欠陥で差し戻されたら `CLI rework --state <stateDir> --unit <id> --cause <text>`（または `--file <json>`）を流し、手順 2 に戻る。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が repo の受け持ちファイルと `stateDir` に書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:implement-run",
  args: <next の出力の args をそのまま>
})
```

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| `complete` | `out/implement/status.json`（全単位の `impl_for`・`impl_hash`）と、書いて通した依存と分離のテスト `boundary_test`（`{ path, hash, unchecked }`。書くものが無ければ null） | 設計が変わったか `CLI rework` の後で `next` |
| `needs_input` | `reasons` と `questions`（試行上限 `attempts:<unit>`・`max_unit_rounds` 超過 `rounds:<unit>#<cycle>`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`・`test`・`input`・`boundary_test`）と理由 | 設計の契約（`out/design/design.json`）が無い（`input`）なら先に design を完了させて `next`。テスト未完了なら先に test を完了させ、テストファイルが `tests_hash` と食い違っているならテストを元に戻すか test で差し戻してから `next`。割り当ての食い違い（`reasons` に出る）なら、design で出し直すか test の設計を直してから `next`。環境失敗なら原因を直して `next`。`boundary_test` は、依存と分離のテストを引き継げないか、書いたテストが通らないとき。`reasons` が挙げるファイルを直して（使わないテストなら消して）`next` |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- repo 上の各単位の受け持ちファイル（`u.paths`）
- 設計の `boundaries.test` の path の、依存と分離のテスト（`next` が `complete` を返すときに書く。担当は書かない）
- `out/implement/status.json`（`KIND.IMPLEMENT_STATUS`）: 各単位の `design_hash`・`impl_for`・`impl_hash`・`rounds` と、`boundary_test`

## 役とモデル

`scripts/roles.json` が正本（`implementer`: 既定 `opus` / `medium`）。`init --roles <file>` で上書きできるが、同じ盲点を持ち込まないようテスト役（`test_writer`）と別モデルの組を崩さないこと。

## 参照

- [references/design.md](references/design.md): 依存順の波の制御・受け持ち外変更とテストファイル変更の二重拒否・差し戻しと `max_unit_rounds`。
