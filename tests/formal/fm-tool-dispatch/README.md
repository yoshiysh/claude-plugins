# fm-tool-dispatch の形式モデル

fm-run の `run-checks` が、検査ごとに検証器（adapter）を割り当て、準備できない検証器の検査を `未実行` と理由で記録して止まる流れの形式モデル（#340）。#383 で tlc の実行（道具の終わり方の分類と検査ごとの時間の上限）を足した。設計は [検証の分割の設計「手法の選定と検証器の発見（#340）」](../../../docs/design/verification-split.md)。

| ファイル | 中身 |
|---|---|
| `FmToolDispatch.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
TLA2TOOLS="$PWD/tools/formal/tla2tools.jar" tests/formal/fm-tool-dispatch/check.sh
```

`make formal-fm-tool-dispatch`（`make check` に含む）と CI の `formal-fm-tool-dispatch` job も同じ検査を流す。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。TLA+ の文字列は ASCII しか書けないので、判定は `ok`・`unrun`・`failed`・`cex`・`timeout`、状態は `complete`・`stopped`、性質は `verified`・`unconfirmed` と書く。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `NoCrossAdapter` | 検査は計画した adapter でしか走らない | `fallback`（準備できないとき z3 へ黙って流す） |
| `RanOnlyImplemented` | 実行 adapter の無い検証器では走らない（lean・isabelle は見つかっても未実装。z3・tlc は実装済み） | `runnotimpl` |
| `AllRecorded` | 終わったとき、全ての検査に記録がある | `droprecord` |
| `UnavailIsUnrun` | 準備できなかった検査は `未実行` | `asfailure`（実行失敗として数える） |
| `UnavailHasReason` | 準備できなかった検査は理由コードを持つ | `noreason` |
| `UnavailStops` | 準備できなかった検査があれば状態は `停止` | `nounrunnable` |
| `UnavailNotVerified` | 準備できなかった検査があれば性質は `検証済み` にならない | `unrunverified` |
| `GarbledNotOk` | 道具が読めない出力（終了コードと message が合わない）を返した検査は成功にしない（#383） | `garbledok` |
| `NotOkStops` | 成功でない性質（反例・実行失敗・時間切れ・飛ばした検査）があれば、状態は停止（SP-FORMALMETHOD-015） | `nofailstop` |
| `SkipNoVerdict` | 入力を準備できずに飛ばした検査（記録なし）は判定を持たない | `skipok` |
| `LimitNotOk` | 検査ごとの時間の上限に達した検査は成功にしない（#383） | `limitok` |

証人 `W_*` は、準備できず記録された検査・走った検査・`停止`・`完了`・`検証済み` の各状態に届く道があること、見つかっても未実装の検証器（lean・isabelle）が未実行になる道、tlc が走る道、道具が違反・読めない出力・時間切れを返して `cex`・`failed`・`timeout` になる道があることを示す。

## 探索の範囲とモデルの外

- 検査は 3 つ、adapter は `z3`・`tlc`・`lean`・`isabelle`、各 adapter の見つかる・見つからないと検査ごとの計画 adapter の全ての組。実行 adapter があるのは `z3` と `tlc`（`lean` は #384、`isabelle` は #432）。道具の終わり方は 4 通り（正常・違反・読めない出力・時間切れ）を検査ごとに選ぶ。性質は 1 つで、3 つの検査の全てに依存する。
- 飛ばした検査（`skipped`）は、実行できると判定した後に TLC の入力を準備・照合できなかった検査（`.cfg` が無い、入力がモデルの契約の `query_ref`・`config_ref` と違う、契約に性質が無いなど）で、`out/checks/<id>.json` を書かず `run-checks` の `skipped` に理由を残す。ただしモデルの契約との食い違い（契約に性質が無い場合を含む）は、前回の記録があれば先に消す（消せなければ理由にそれを書く）。このとき検証器が無い環境では `skipped` でなく `未実行` の記録を書く（`executed` に出る）。判定は付かない（`Skip`・`NotOkStops`）。記録の無い検査を性質の判定へどう入れるかは `aggregate` に渡す `check_verdicts` を作る呼び出し側の導出で、モデルの外（`has_unrunnable` と同じ扱い）。
- モデルの外（テストは `plugins/loom/crates/formal-method-core/` の `tests/` と `src/`）: 検証器の探し方（`PATH`・`TLA2TOOLS`・`ELAN_HOME` の順と理由コードの種類。`tool_probe.rs`）、未実行の記録が再利用されないことと、`force` が契約と合う本物の結果を消さないこと（`tool_unavailable.rs`。契約と食い違う記録は消える）、`has_unrunnable` を呼び出し側が `unavailable_reason` から立てること（fm-run の SKILL の手順。`tool_unavailable.rs` は `aggregate` に真を渡したときの `停止` だけを確かめ、導出は確かめない）、sanity と変異が z3 だけで走ること（`check-plan` が他の adapter の性質への配置を欠陥にする。`method_plan.rs`）、`max_checks`・`budget_seconds` による打ち切り、依存する検査の連鎖、判定の 6 値の優先順（`verdict.rs`）。
