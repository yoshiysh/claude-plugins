---
name: verify
description: >
  利用者が固定した check コマンドの shell なし実行（run-checks）、成果物の通しの実行（e2e）と後片付け後の証拠ファイル照合、
  固定したテストの argv（--test）でのテストの検出力の確かめ（実装の前の実行 before と、実装の後の変異 mutants）、
  および audit が出した振る舞いの指摘の再現（repro）を行い、結果と証拠の参照を契約ファイル（out/verify/status.json）に返す検証専用のスキル。
  実行するものが無い成果物（文書だけ）は「実行の対象なし（not_applicable）」と開示する。
  「この実装に対して check と通しの実行をして証拠を残して」「audit が出した振る舞いの指摘を実際に動かして再現して」のような検証・再現の依頼と、
  loom が、実装の前のテストの実行（before）・実装の後の検証（full）・症状と指摘の再現の手を呼ぶときに使うこと
  （Use when running fixed check commands without shell, end-to-end verification with post-cleanup evidence checks, checking test power before and after implementation, or reproducing behavior audit findings）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、対象ファイルの網羅検査（loom:audit）、テストや実装の執筆・修正（loom:test・loom:implement）、振り返り（loom:retro）。
disable-model-invocation: true
user-invocable: false
---

# verify

check の実行（`run-checks`）、成果物の通しの実行（`e2e`）、テストの検出力（実装の前の実行 `before` と変異 `mutants`。`run-tests`）、および振る舞いの指摘の再現（`repro`）を担うスキル。
`out/verify/status.json`（`KIND.VERIFY_STATUS`）を出力する。

CLI の実体は `[SKILL_DIR]/scripts/verify-cli.mjs`（以下 `CLI` は `node [SKILL_DIR]/scripts/verify-cli.mjs` の略）。

## 手順

1. まだ台帳が無ければ `init` で開く。
   - check ＋ 通しの実行（既定 `--mode full`）:
     ```bash
     CLI init --state <stateDir> --repo <repoDir> [--check '["npm","test"]' ...]
     ```
   - テストの検出力を確かめる（`--test`。実装の前の実行は `--mode before`。`--mode before` は test の契約が `complete` でなければ拒む）:
     ```bash
     CLI init --state <stateDir> --repo <repoDir> --test '["npm","test"]' [--mode before] [--check '["npm","run","lint"]' ...]
     ```
   - 依頼の症状を設計の前に今の実装で確かめる（`--mode symptom`。#328。goal の再現の基準の症状を repro の段で流し、結果を `status.json` の `symptom` に返す。`--test` を付けて init すれば、同じ台帳で続けて `before` を頼める）。既にある台帳へは `CLI symptom --state <stateDir> [--measure <file>]`（測定の定義が無い台帳に固定する。違う定義は拒む）。
   - 実験で決まる問いを動かす（`--mode experiment`。#330。design の `status.json` の `experiments` の問いを、実行役 1 体が束ねて動かす。問いごとに `decided`（登録された選択肢のどれか・観測・根拠）か `undecided`（動かして決まらない）を `out/verify/experiments.json` に返す。プロトタイプは `stateDir/verify/experiment/` の下に置くよう役に指示する。repo を変えないことは機械で強制しない）。既にある台帳へは `CLI experiment --state <stateDir>`。細部は [references/design.md](references/design.md)。
   - 数値の基準（#329）は `init` に `--measure <file>`（JSON 配列 `[{"criterion":"AC1","argv":[...],"runs":5}]`。`runs` は既定 5・下限 5・上限 30）を足す。測定の argv は loom が利用者から受けて固定し、役は組み立てない。argv は最後の stdout の行に JSON `{value, unit, errors, work, config}` を出す。回数・ばらつき・エラー数・処理が走ったか・条件の一致を scripts が判定し（改善・悪化・差なし・判断不能）、`status.json` の `numeric` に返す。
   - 振る舞いの指摘の再現のみ（`--mode repro`）:
     ```bash
     CLI init --state <stateDir> --repo <repoDir> --mode repro [--phase <auditPhase>] [--file <findings.json>]
     ```
   - 既に `init` 済みの台帳へ後から指摘再現を足す場合:
     ```bash
     CLI repro --state <stateDir> [--phase <auditPhase>] [--file <findings.json>]
     ```
   - loom の段の再現（手 4 の再現の手。`next` の手の `repro_key` を `--key` に渡す）は `CLI stage-repro --state <stateDir> --repo <repoDir> --stage <stage> --run <n> --entry <n> --round <n> --key <repro_key>`。audit の follow-up の記録（`out/audit/stages/<stage>/followups-<run>-<entry>-<round>-4-llm.json`）の再現を待つ指摘を積み、台帳が無ければ作る。2 の `next` が `complete` で止まったら、同じ引数（`--repo` を除く）で `CLI write-findings` を流して段の記録と follow-up の記録を書く（`complete` の前と、`--key` が段の再現の鍵と違うときは拒む）。細部は [references/design.md](references/design.md#段の再現p2c)。
   - loom の段 `test` の実装の前の実行（手 4 の `before` の手）は `CLI stage-before --state <stateDir> --repo <repoDir> --stage test --run <n> --entry <n> --round <n> --test '["node","--test","--test-reporter=junit"]'`。テストの設計（`out/test/design.json`）から始めた test の契約が `complete` のときだけ受ける。台帳が無ければ作り、在れば `--test` の argv を固定する（別の argv が固定済みなら拒む）。argv は JUnit XML を stdout に出すものにする（出さなければ記録を拒む）。2 の `next` が `complete` で止まったら、同じ手の引数で `CLI write-findings --check before --state <stateDir> --stage test --run <n> --entry <n> --round <n>` を流して段の記録を書く。結果に確かめられない所があれば、理由を返して何も書かない。細部は [references/design.md](references/design.md#段の実装の前の実行)。
   - loom の段 `impl` の実装の後の実行（手 4 の `full` の手）は `CLI stage-full --state <stateDir> --repo <repoDir> --stage impl --run <n> --entry <n> --round <n> [--check <argv>]... [--test <argv>] [--measure <file>]`。定義は手の `verify` を全て渡す（`--check`・`--measure` は、渡し忘れると無いものとして流れ、loom が手を確定しない。ただし今の goal の版の基準値を測ってあれば、測った時と違う `--measure` は、省いた場合も拒む。`--test` は、台帳に固定してあれば省いてもその argv で流れる）。2 の `next` が `complete` で止まったら、同じ手の引数で `CLI write-findings --check full --state <stateDir> --stage impl --run <n> --entry <n> --round <n>` を流す。確かめられない所があれば、理由を返して何も書かない。細部は [references/design.md](references/design.md#段の実装の後の実行)。
   - 既にある台帳へ実装の前の実行か実装の後の検証を頼む場合は `CLI before --state <stateDir>`（test の契約が `complete` でなければ拒む）か `CLI full --state <stateDir>`。中断して pending が残っていても、`mode` が同じなら何も変えずに受けるので、続けて `next` を流せば開いている段から再開する（`mode` が違えば拒む）。テストの設計から始めた黒板では、この 2 つと `init` の `--mode before`・`full` を拒む。
   - `--check` は JSON 配列（argv）で指定し、繰り返し指定できる。実行は shell を経由せず `spawnSync` で行う。`full` は、implement が書いた依存と分離のテスト（`out/implement/status.json` の `boundary_test`）があれば `node --test <path>` も自動で流す。
   - 実コード直接検証の証拠（`out/fm-run/*/out/result.json`）が黒板に在る run では、`verify` が集めた check・テスト・e2e の証拠と形式証明の結果を混同せず、最終報告の 4 区分（`proved` と `tested`）へ分けて引き渡す。証明と独立レビューを通過した対象の CI 証明検査コマンド（`code_target.ci_command`）は `boundary_test` と同様に報告へ明記する（ライブラリ単体・計画のみ・証明のみの依頼では CI 組み込みを行わない）。
   - `--test` はテストの argv を 1 つだけ JSON 配列で指定する（形は `--check` と同じ）。実装の後は利用者の check の最後（`T1`）として repo のまま流れる。`--test` を渡すと、テストの argv を、実装の前に `1 + |T|` 回、実装の後に固定のファイル（設計の `pins`）を流すために `1 + |pins|` 回（`pins` があるときだけ）と、変異のために最大 `1 + 2MU` 回流す（`T` は書いたテストのファイルの数、`U` は code の単位の数、`M` は 1 単位の変異の上限 `MAX_MUTANTS_PER_UNIT`（`workflows/verify-run.js`）。1 回の時間を S とすると、それぞれ回数 × S。式の正本は [references/design.md](references/design.md#流す回数と上限)）。`run-tests` の始めに 1 回、repo の `.git` を除いた木を `stateDir` に写す。`--test` が無い run はテストの検出力を確かめず、`unseen` に開示する。
2. `CLI next --state <stateDir>` を流す。
   - `stop` が返ったら [止まったとき](#止まったとき) へ。
   - `step: "checks"` が返ったら `CLI run-checks --state <stateDir>` を流し、再度 `CLI next --state <stateDir>` へ戻る。
   - `step: "before"`・`step: "after"`（実装の後に固定のファイルを 1 つずつ流す。落ちれば `checks` 以降を流さず `complete`）・`step: "mutants"` が返ったら `CLI run-tests --state <stateDir>` を流し、その終了を待ってから再度 `CLI next --state <stateDir>` へ戻る（役は起動しない。待たずに `next` や次の `run-tests` を流すと、流している `run-tests` は記録できずに終わる）。`run-tests` は毎回新しい写しで流れ、後から始めた `run-tests`（か pending を作り直した `next`）があると、前のものは記録せずに終了状態 2 で返る（`next` から続ける）。終了状態 1（置き場の書き込みの誤り）なら原因を直して `next` から流し直す。
   - `step: "measure"` が返ったら `CLI run-measure --state <stateDir>` を流し、終了を待ってから `next` へ戻る（役は起動しない。基準側と変更後を交互に流す）。
   - `step: "e2e"`・`step: "power"`・`step: "repro"` が返ったら `args` をそのまま渡して下の Workflow を 1 回呼ぶ。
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
| `complete` | `out/verify/status.json`（`checks`・`e2e`・`before`・`mutants`・`repro` の結果と証拠の参照） | 実装が変わったか `CLI repro`・`CLI before`・`CLI full` を頼んだ後で `next` |
| `needs_input` | `reasons` と `questions`（試行上限 `attempts:<task>`） | `CLI answer --state <stateDir> --id <id> --text "<回答>"`（または `CLI dismiss --state <stateDir> --id <id> --reason "<理由>"`）を流して `next` |
| `limit` | 上限（`max_agents_total`）と理由 | `CLI config --state <stateDir> --max-agents-total <N>` の後で `next` |
| `blocked` | `cause`（`failure`、またはテストのファイルが test の契約の指紋と違うか、実装前の写しを用意できない `input`）と理由 | 原因を直して `next`（環境の失敗で増えた試行は再開時に戻る） |

ヒントは `CLI hint --state <stateDir> --text "..."` で追加でき、現在の状態は `CLI status --state <stateDir>` で参照できる。

## 出力

- `stateDir/verify/checks/<id>.log`: 各 `check` の標準出力・標準エラーのログ
- `stateDir/verify/evidence/*`: 通しの実行・指摘再現で残した証拠ファイル（後片付け後も実在し空でないことを CLI が照合）
- `stateDir/verify/pre-impl/`: 段の実装前の確認（`stage-before`）で、最初の `run-tests` が作る実装前の repo の写し（`.git` を除く。黒板に 1 つ）。確かめられなかった結果が残り、`out/implement/status.json` がまだ無ければ、次の `stage-before` の後の `run-tests` が取り直す。実装が始まった後は作り直せず、消すと `blocked` になるので消さない
- `stateDir/verify/work/<run>/`・`stateDir/verify/tests/<step>-<run>-<name>.log`: テストの argv を流す repo の写し（`run-tests` ごとの番号。次の `run-tests` の始めに消える）と、その実行ごとのログ
- `out/verify/status.json`（`KIND.VERIFY_STATUS`）: `mode`・`impl_key`・`checks`・`e2e`・`repro`・`before`（実装の前の実行の結果と落ちた理由。`before.pins` はそのときの固定のファイル）・`after`（実装の後の固定のファイルの結果）・`mutants`（変異ごとの `killed`・`survived`・`unattributed`）

## 役とモデル

`scripts/roles.json` が正本（`runner`: 既定 `sonnet` / `high`）。`init --roles <file>` で上書きできる。

## 参照

- [references/design.md](references/design.md): check の shell なし実行・e2e の後片付け後証拠照合・テストの検出力（#326）・振る舞いの指摘再現（repro）と契約出力。
