---
name: verify
description: >
  利用者が固定した check コマンドの shell なし実行（run-checks）、成果物の通しの実行（e2e）と後片付け後の証拠ファイル照合、
  および audit が出した振る舞いの指摘の再現（repro）を行い、結果と証拠の参照を契約ファイル（out/verify/status.json）に返す検証専用のスキル。
  実行するものが無い成果物（文書だけ）は「実行の対象なし（not_applicable）」と開示する。
  「この実装に対して check と通しの実行をして証拠を残して」「audit が出した振る舞いの指摘を実際に動かして再現して」のような検証・再現の依頼と、
  loom が実装後の検証・指摘再現の段を呼ぶときに使うこと
  （Use when running fixed check commands without shell, end-to-end verification with post-cleanup evidence checks, or reproducing behavior audit findings）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom）、対象ファイルの網羅検査（loom:audit）、テストや実装の執筆・修正（loom:test・loom:implement）、振り返りと差し戻し（loom:retro）。
---

# verify

check の実行（`run-checks`）、成果物の通しの実行（`e2e`）、および振る舞いの指摘の再現（`repro`）を担うスキル。
`out/verify/status.json`（`KIND.VERIFY_STATUS`）を出力する。

CLI の実体は `[SKILL_DIR]/scripts/verify-cli.mjs`（以下 `CLI` は `node [SKILL_DIR]/scripts/verify-cli.mjs` の略）。

## 手順

1. まだ台帳が無ければ `init` で開く。
   - check ＋ 通しの実行（既定 `--mode full`）:
     ```bash
     CLI init --state <stateDir> --repo <repoDir> [--check '["npm","test"]' ...]
     ```
   - 振る舞いの指摘の再現のみ（`--mode repro`）:
     ```bash
     CLI init --state <stateDir> --repo <repoDir> --mode repro [--phase <auditPhase>] [--file <findings.json>]
     ```
   - 既に `init` 済みの台帳へ後から指摘再現を足す場合:
     ```bash
     CLI repro --state <stateDir> [--phase <auditPhase>] [--file <findings.json>]
     ```
   - `--check` は JSON 配列（argv）で指定し、繰り返し指定できる。実行は shell を経由せず `spawnSync` で行う。
2. `CLI next --state <stateDir>` を流す。
   - `stop` が返ったら [止まったとき](#止まったとき) へ。
   - `step: "checks"` が返ったら `CLI run-checks --state <stateDir>` を流し、再度 `CLI next --state <stateDir>` へ戻る。
   - `step: "e2e"` または `step: "repro"` が返ったら `args` をそのまま渡して下の Workflow を 1 回呼ぶ。
3. Workflow の返り値（`{ agents, tokens }`）を JSON ファイルに書いて `CLI ingest --state <stateDir> --call <call_id> --result <file>` を流し、2 に戻る。

## Workflow の呼び出し

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で `ingest` へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（実行役が成果物を実行し、`stateDir/verify/evidence/` へ証拠を書き出し後片付けを行うため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:verify-run",
  args: <next の出力の args をそのまま>
})
```

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| `complete` | `out/verify/status.json`（`checks`・`e2e`・`repro` の結果と証拠の参照） | 実装が変わったか `CLI repro` を追加した後で `next`（`checks.passed === false` や `e2e.outcome === 'failed'` は `retro` へ渡す） |
| `needs_input` | `reasons` と `questions`（試行上限 `attempts:<task>`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`）と理由 | 原因を直して `next`（環境の失敗で増えた試行は再開時に戻る） |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- `stateDir/verify/checks/<id>.log`: 各 `check` の標準出力・標準エラーのログ
- `stateDir/verify/evidence/*`: 通しの実行・指摘再現で残した証拠ファイル（後片付け後も実在し空でないことを CLI が照合）
- `out/verify/status.json`（`KIND.VERIFY_STATUS`）: `mode`・`impl_key`・`checks`・`e2e`・`repro`

## 役とモデル

`scripts/roles.json` が正本（`runner`: 既定 `sonnet` / `high`）。`init --roles <file>` で上書きできる。

## 参照

- [references/design.md](references/design.md): check の shell なし実行・e2e の後片付け後証拠照合・振る舞いの指摘再現（repro）と契約出力。
