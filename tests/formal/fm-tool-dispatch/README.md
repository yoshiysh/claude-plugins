# fm-tool-dispatch の形式モデル

fm-run の `run-checks` が、検査ごとに検証器（adapter）を割り当て、準備できない検証器の検査を `未実行` と理由で記録して止まる流れの形式モデル（#340）。設計は [検証の分割の設計「手法の選定と検証器の発見（#340）」](../../../docs/design/verification-split.md)。

| ファイル | 中身 |
|---|---|
| `FmToolDispatch.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
TLA2TOOLS="$PWD/tools/formal/tla2tools.jar" tests/formal/fm-tool-dispatch/check.sh
```

`make formal-fm-tool-dispatch`（`make check` に含む）と CI の `formal-fm-tool-dispatch` job も同じ検査を流す。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。TLA+ の文字列は ASCII しか書けないので、判定は `ok`・`unrun`・`failed`、状態は `complete`・`stopped`、性質は `verified`・`unconfirmed` と書く。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `NoCrossAdapter` | 検査は計画した adapter でしか走らない | `fallback`（準備できないとき z3 へ黙って流す） |
| `RanOnlyImplemented` | 実行 adapter の無い検証器では走らない（tlc・lean は見つかっても未実装） | `runnotimpl` |
| `AllRecorded` | 終わったとき、全ての検査に記録がある | `droprecord` |
| `UnavailIsUnrun` | 準備できなかった検査は `未実行` | `asfailure`（実行失敗として数える） |
| `UnavailHasReason` | 準備できなかった検査は理由コードを持つ | `noreason` |
| `UnavailStops` | 準備できなかった検査があれば状態は `停止` | `nounrunnable` |
| `UnavailNotVerified` | 準備できなかった検査があれば性質は `検証済み` にならない | `unrunverified` |

証人 `W_*` は、準備できず記録された検査・走った検査・`停止`・`完了`・`検証済み` の各状態に届く道があること、見つかっても未実装の検証器が未実行になる道があることを示す。

## 探索の範囲とモデルの外

- 検査は 3 つ、adapter は `z3`・`tlc`・`lean`、各 adapter の見つかる・見つからないと検査ごとの計画 adapter の全ての組。実行 adapter があるのは `z3` だけ。性質は 1 つで、3 つの検査の全てに依存する。
- モデルの外（テストは `plugins/loom/crates/formal-method-core/` の `tests/` と `src/`）: 検証器の探し方（`PATH`・`TLA2TOOLS`・`ELAN_HOME` の順と理由コードの種類。`tool_probe.rs`）、未実行の記録が再利用されないことと、`force` が本物の結果を消さないこと（`tool_unavailable.rs`）、`has_unrunnable` を呼び出し側が `unavailable_reason` から立てること（fm-run の SKILL の手順。`tool_unavailable.rs` は `aggregate` に真を渡したときの `停止` だけを確かめ、導出は確かめない）、sanity と変異が z3 だけで走ること（`check-plan` が `tlc`・`lean` の性質への配置を欠陥にする。`method_plan.rs`）、`max_checks`・`budget_seconds` による打ち切り、依存する検査の連鎖、判定の 6 値の優先順（`verdict.rs`）。
