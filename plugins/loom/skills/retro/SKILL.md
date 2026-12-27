---
name: retro
description: >
  同じ repo の直近の複数の run の記録をまとめて読み、悪かった出来事の原因を loom:probe で確かめ、スキルと手順の改善案を 1 つの報告にする振り返り専用のスキル。
  完了・失敗・取消・入力待ちの run を横断し、足りない件数・読めない記録・欠けた証拠・未確定の試行も開示する。元の run と成果物は変えず、改善案も当てない。
  「直近の run を振り返って」「最近 3 回の実行で何が悪かったか、原因と改善案を出して」のような明示的な振り返りの依頼で使うこと（loom の通し実行からは自動起動しない）
  （Use when explicitly asked for a retrospective across recent loom runs: what went wrong, why, and how to improve the skills and procedures）。
  対象外: 目標の固定から検証までの通しの依頼（loom:router）、対象の検査（loom:audit）、探索グラフの実行そのもの（loom:probe）、run の再開や差し戻し、ファイルの修正。
disable-model-invocation: true
user-invocable: false
---

# Retro

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [報告の伝え方](#報告の伝え方)
- [呼ぶ](#呼ぶ)
- [参照](#参照)

## 位置づけ

- 1 回の振り返りで、対象の確定・分析・報告を 1 度だけ行う。
- 選んだ run の記録と黒板は読むだけにする。改善案を自分で当てず、元の run の再開・差し戻し・合否にも使わない。採るかは利用者が決める。
- 原因の判断は probe に委ね、自分で原因を足さない。

## 手順

CLI は `node [SKILL_DIR]/scripts/runs-cli.mjs`（以下 `CLI`）。出力は JSON。

1. 振り返り専用の空のディレクトリを作って `<stateDir>` とし、対象を固定する。

   ```bash
   CLI init --state <stateDir> --repo <repo> [--count <N>]
   ```

   - `--count` は振り返る run の件数（2 以上の整数。省くと 2）。利用者が件数を言ったときだけ渡す。
   - ほかの run が使った stateDir は渡さない（`init` が拒む）。
   - `init` は retro 自身の run の記録の場所を開く（置き場は [ledger の references/api.md](../ledger/references/api.md#run-の記録p2) の「run の記録」）。失敗は終了状態 2 で終わる。run を開く前の失敗では何も残さない。開いた後の失敗では、台帳・status・束縛は残らず、その run の記録に受付と終了（`failed`）が残る。どちらも原因を直して流し直す。

2. `CLI next --state <stateDir>` を流す。
   - `step: 'probe'` なら、同じ `<stateDir>` と返った `bundle_id` で probe の本文に従い（下の「呼ぶ」）、答えが書かれたら 2 を流し直す。probe が答えを書かずに止まったら、その停止の理由を利用者に伝えて止まる（`next` は同じ問いを返すだけなので、流し続けない）。
   - `stop: 'complete'` なら、`report` の path の JSON を読んで利用者に伝える（下の「報告の伝え方」）。
   - `stop: 'blocked'` なら、分析へ進まない。`cause` が `run_record_failed`（記録に書けない）・`run_ref_missing`（`out/run/self-retro.json` が無い）・`run_ref_broken`（束縛の先を読めない）のときは、記録の場所と `out/run/` を直して同じ命令を流し直すと、同じ run で続く。`ledger_load`（台帳を読めない）のときは、台帳を元の中身に書き戻せるなら書き戻して流し直し、できなければ新しい `<stateDir>` で 1 からやり直す。

## 報告の伝え方

- `conclusion` と、頼まれた件数・対象の件数・読めた件数を先に書く。
- 比較不能・不足・読めない記録・欠けた連番や証拠・未確定の試行・決まらなかった問いがあれば省かずに書く。省くと、利用者は確かめられなかったことを「問題なし」と読む。
- 原因と改善案には、根拠の run ID と連番を添える。改善案は `improvements` の順（強い止め方が先）に並べ、採らなかった提案は理由とともに書く。
- 最後に報告のファイルの path を示す。

## 呼ぶ

本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。

| 呼ぶ | 条件 |
|---|---|
| `probe` | `next` が `step: 'probe'` を返したとき |

## 参照

- [references/design.md](references/design.md): 対象の選び方・数える出来事・証拠・報告の決め方と、既知の制約。
- [references/telemetry.md](references/telemetry.md): 実行の実測の記録（`telemetry.mjs`）・改善候補の選別（`selector.mjs`）・1 run の費用と時間（`usage.mjs`）を頼まれたとき。
