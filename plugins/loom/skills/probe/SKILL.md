---
name: probe
description: >
  問いの束（意図の一覧、または意図が未生成の問い）を受け取り、探索グラフで意図の判定（exam）・別モデルによる確認と束ね（judge）を行い、
  答えの契約（out/probe/answer-{id}.json）を返す探索専用のスキル。誰が呼んだかを知らない。
  loom:audit の全体の段と loom:retro の振り返りから呼ばれるほか、単独で問いの検証を行うときにも使うこと
  （Use when running an exploration graph of hypothesis planning, batched examination, independent verification, and grouping on a query bundle without knowing the caller）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、対象ファイルの網羅検査（loom:audit）、複数の run の振り返り（loom:retro）。
disable-model-invocation: true
user-invocable: false
---

# Probe

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [参照](#参照)

## 位置づけ

- 問いの束だけを入力にし、呼ぶ側を知らない。
- 意図が無い問いのときだけ計画役（`probe_planner`）を起動し、意図がある問いでは `probe_examiner` と別モデルの `probe_verifier` だけを起動する。
- 試行上限に達した意図は `undecided` として開示して閉じ、他の意図を止めずに進める。

## 手順

CLI は `node [SKILL_DIR]/scripts/probe-cli.mjs`（以下 `CLI`）。出力は JSON。

1. 問いの束を読み込んで台帳を作る（または新しい束へ切り替える）。`--run-repo` は run を記録する repo のディレクトリ。

   ```bash
   CLI init --state <stateDir> --bundle <bundle_id> [--roles roles.json] [--max-agents-total N] [--run-repo <dir>]
   # 単独実行で stateDir の外の問いファイルを渡す場合:
   CLI init --state <stateDir> --query <query.json> [--roles roles.json] [--max-agents-total N] [--run-repo <dir>]
   ```

   - `--run-repo` が実在するディレクトリでなければ init は終了状態 2 で終わる。
   - 黒板の親の参照が生きた別の run を指せば、その run の子として親の記録に載り、記録の失敗では止まる（終了状態は 2。排他の待ち切れは 3）。
   - それ以外は自分の run に記録する。`--run-repo` が無くても、参照が終わった run か自分の run を指せばその run の置き場に開く。参照も `--run-repo` も無ければ記録されない。
   - 自分の run の記録が在るのに読み書きできない（`run_record_failed`）ときは、記録無しで続く。記録の場所や `rows.jsonl` が消えた・壊れた（`run_ref_broken`）ときは、単独でも終了状態 2 で止まる。
   - 規則の正本は [持ち主ごとの記録の規則](../ledger/references/api.md#持ち主ごとの記録の規則)。
   - 終了状態が 0 でない（JSON の `ok` が false）ときは、出力を報告して止まる。

2. `CLI next --state <stateDir>` を流す。
   - `stop` があれば終了（`complete` なら `out/probe/answer-<bundle_id>.json` が書かれている）。
   - `step` があれば下の「Workflow を呼ぶ」で `args` を流し、返り値を JSON ファイルに保存して `CLI ingest --state <stateDir> --call <call_id> --result <file>` を流す。
   - 終了状態が 0 でない（JSON の `stop` も `step` も無い）ときは、出力を報告して止まる。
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
  name: "loom:probe-run",
  args: <next の出力の args をそのまま>
})
```

## 出力

- `out/probe/answer-<bundle_id>.json`（`KIND.PROBE_ANSWER`）
- `out/probe/status.json`（`KIND.PROBE_STATUS`）

## 役とモデル

`scripts/roles.json` が正本（`probe_planner`・`probe_examiner`・`probe_verifier`）。`init --roles <file>` で上書きできるが、上書きするときも `probe_examiner` と `probe_verifier` の別モデルの組を崩さないこと。

## 参照

- [references/design.md](references/design.md): 探索グラフの遷移・束上限の半減・判定と確認の照合。
