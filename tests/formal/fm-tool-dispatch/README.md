# fm-tool-dispatch の形式モデル

fm-run の `run-checks` が、検査ごとに検証器（adapter）を割り当て、準備できない検証器の検査を `未実行` と理由で記録して止まる流れの形式モデル（#340）。#383 で tlc の実行（道具の終わり方の分類と検査ごとの時間の上限）、#432 で isabelle の実行（証明の根拠の無い正常終了と、拒んだ入力）、#384 で lean の実行、#391 で流す前の古い記録の掃除と、掃除の失敗での停止、#474 で入力を 1 か所変えた変異の検査（計画の `mutations[]`）の判定の向き、#477 で z3 の候補の検査（ポテンシャルの義務）の判定を足した。z3 の補題の検査の判定も表す。[検証器のコンテナ](../../../docs/design/verification-split.md#検証器のコンテナ2026-12-25-の利用者の決定) で、始めたのに終わりの記録が無い終わり方と、その記録を再利用しないことを足した。設計は [検証の分割の設計「手法の選定と検証器の発見（#340）」](../../../docs/design/verification-split.md)。

| ファイル | 中身 |
|---|---|
| `FmToolDispatch.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/fm-tool-dispatch/check.sh
```

`make formal-fm-tool-dispatch`（`make check` に含む）と CI の `formal-fm-tool-dispatch` job も同じ検査を流す。TLC はコンテナの中で動く（[要るものと仕組み](../../../docs/guidelines/repository-operations.md#リポジトリ自身の形式モデルの検査)）。TLA+ の文字列は ASCII しか書けないので、判定は `ok`・`unrun`・`failed`・`cex`・`timeout`、状態は `complete`・`stopped`、性質は `verified`・`unconfirmed` と書く。

## 不変条件と変異

この文書の「変異（`Mut`）」はモデルの規則を 1 つ外したもの、「変異の検査」は `run-checks` が流す計画の `mutations[]` を指す。

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `NoCrossAdapter` | 検査は計画した adapter でしか走らない | `fallback`（準備できないとき z3 へ黙って流す） |
| `AllRecorded` | 終わったとき、絞り込みの対象の全ての検査に、記録か飛ばした理由がある | `droprecord` |
| `UnavailIsUnrun` | 準備できなかった検査は `未実行` | `asfailure`（実行失敗として数える） |
| `UnavailHasReason` | 準備できなかった検査は理由コードを持つ | `noreason` |
| `UnavailStops` | 準備できなかった検査があれば状態は `停止` | `nounrunnable` |
| `UnavailNotVerified` | 準備できなかった検査があれば性質は `検証済み` にならない | `unrunverified` |
| `GarbledNotOk` | 道具が読めない出力（終了コードと message が合わない）を返した検査は成功にしない（#383） | `garbledok` |
| `NoProofNotOk` | 終了コード 0 でも、今回の実行・入力で対象の定理を証明した根拠が無い検査は成功にしない（#432） | `exitok` |
| `LostNotOk` | 道具が始まったのに終わりの記録が無い検査は成功にしない | `lostok` |
| `LostNotReused` | 終わりの記録が無かった実行の記録は、有効でも再利用しない | `reuselost` |
| `VerdictPolarity` | 成功になるのは、変異の検査では違反が出たとき（検出）だけ、変異でない検査では違反が出ていないときだけ（#474） | `mutclean`（変異の検査でも向きを入れ替えない）、`flipall`（変異でない検査まで入れ替える） |
| `CandidateNotCex` | 候補の検査は `cex` にならない。候補が落ちても上界が偽だとは言えないので `failed` にする（#477） | `candcex` |
| `VacuousNotOk` | 結論が出ても、前提が空の候補（#477）・補題の検査は成功にしない | `vacuousok` |
| `RejectIsUnrun` | 入力を拒んだ isabelle の検査は `未実行`（#432） | `rejectok` |
| `NotOkStops` | 成功でない性質（反例・実行失敗・時間切れ・飛ばした検査）があれば、状態は停止（SP-FORMALMETHOD-015） | `nofailstop` |
| `SkipNoVerdict` | 飛ばした検査（記録なし）は判定を持たない | `skipok` |
| `LimitNotOk` | 検査ごとの時間の上限に達した検査は成功にしない（#383） | `limitok` |
| `StaleNotVerified` | 性質が `検証済み` なのは、全ての検査がこの run で成功した（有効な成功の記録の再利用を含む）ときだけ。残った古い成功を数えない（#391） | `sweeptarget`（絞り込みの対象の検査だけ掃除する）、`norecordverified`（記録の無い検査を数えずに集約する）、`trustgiven`（渡された成功を信じ、記録の成功でない判定を足さない） |
| `SweepFailHalts` | 掃除に失敗したら、検査を 1 つも処理せずに `停止` し、性質は `未確認`（#391） | `sweepcontinue`（記録を残したまま流す） |

証人 `W_*` は、掃除に失敗して止まる道、絞り込みの対象外の検査を残して終わる道、準備できず記録された検査・走った検査・`停止`・`完了`・`検証済み` の各状態に届く道があること、tlc が走る道、isabelle と lean がそれぞれ証明する道、証明の根拠なしに正常終了する道、isabelle の入力を拒む道・飛ばされる道、終わりの記録が無く `failed` になり `停止` で終わる道・その記録を流し直して `検証済み` になる道・成功の記録を再利用して `検証済み` になる道、道具が違反・読めない出力・時間切れを返して `cex`・`failed`・`timeout` になる道、tlc の変異の検査が違反を検出して性質が `検証済み` になる道と、検出できず `cex` になって終わる道、候補の検査が証明して性質が `検証済み` になる道と、候補が落ちて・前提が空で `failed` になり `停止` で終わる道、z3 の補題の前提が空で `failed` になる道と、違反が出て `cex` になる道があることを示す。

## 探索の範囲とモデルの外

- 検査は 3 つ、adapter は `z3`・`tlc`・`lean`・`isabelle`、各 adapter の見つかる・見つからないと検査ごとの計画 adapter の全ての組。`alloy` と `clingo` は変異の無い `tlc` と、`verus` と `lemmascript` は `lean` と同じ流れなので足さない。`lemmascript` の 2 つの起動は、合わせて 1 つの終わり方にする。道具の終わり方は、正常・読めない出力・時間切れと、`isabelle`・`lean` では証明の根拠の無い正常終了、他では違反、どの道具でも終わりの記録が無いことも、検査ごとに選ぶ。性質は 1 つで、3 つの検査の全てに依存する。変異の検査になりうるのは 1 つ（`c3`）だけで、その adapter は `z3` か `tlc`。古い成功の記録の有無と、絞り込みの対象か（1 つ以上は対象）も検査ごとに選ぶ。
- 有効な前回の記録を持ちうるのは、絞り込みの対象の `c1` だけで、終わり方は成功か、終わりの記録が無いことのどちらか。成功の記録は、再利用する道と流し直す道（`force`）のどちらもある。終わりの記録が無かった記録は再利用せず、流し直す道だけがある（`Reuse`）。
- 変異の検査の終わり方は、変異でない検査と同じ語で書く（`viol` は違反が出た、`clean` は出なかった）。z3 では道具の側が期待（`expected_violation`）と照らすが、モデルでは tlc と区別しない。
- 候補の検査になりうるのは 1 つ（`c2`）だけで、その adapter は `z3`。前提が空の終わり方（`vacuous`）は、変異でない z3 の検査が選ぶ。補題の検査を区別する変数は持たず、候補でない z3 の検査が補題の終わり方もするとみなす（補題でない z3 の検査には実装に無い道だが、`failed` になるだけで成功は増えない）。本体の query と義務ごとの前提の確かめは、合わせて 1 つの終わり方にする。候補の query を変えた変異の検査は、候補の検査ではなく変異の検査として扱う。
- 検出できなかった変異の検査は `cex` になり、`AllOk` を破るので、性質は `検証済み` にならない。`AllOk` に含めるのは、検出の確認が検証済みの条件に入ることの抽象である。実装では変異の判定を `check_verdicts` に入れず、`aggregate` が検出能力として導いて効かせる。変異の検査の無い性質の検出能力（役が渡す値で決まる）はモデルに無い。
- 掃除（`Sweep`・`SweepFail`）は 1 手で、古い記録が 1 つでもあれば失敗しうる。掃除に失敗した後に性質を `未確認` にするのは、`run-checks` が exit 0 で終わらなければ、呼び出し側が検査の記録を集約に渡さないこと（fm-run の SKILL の「時間上限・途中停止」）をモデルに置いた前提で、証明したことではない。
- 飛ばした検査（`skipped`）は、`out/checks/<id>.json` を書かず `run-checks` の `skipped` に理由を残す。判定は付かない（`Skip`・`NotOkStops`）。モデルは、どの adapter の検査も、検証器の有無によらず飛ばされうるとする。実装では次の順に決まる。
  1. 検証器の有無を見る前: isabelle 以外（z3・tlc・alloy・clingo・lean・verus・lemmascript）の入力を読めない。
  2. 検証器があるとき: tlc・alloy・clingo・lean・verus・lemmascript の入力か、z3 の性質の検査の入力がモデルの契約と食い違う（契約に性質が無い場合は、tlc・alloy・clingo・lean・verus・lemmascript だけ）、z3 の検査の期待が種別に合わない（性質・契約・合成は `unsat`、sanity は `sat`）、z3 か tlc の変異の期待（`expected_violation`）が `sat` でない、tlc の入力（`.cfg` など）か alloy・clingo・isabelle・lean・verus・lemmascript の作業場所を準備できない。検証器が無ければ、ここでは飛ばさず `未実行` の記録を書く（`executed` に出る）。ただし lean の契約との食い違いは、要る版の image が無くても、コンテナの実行環境があれば飛ばす。
- 集約は、この run で判定の付かない検査に `out/checks` の記録が残っていれば、その成功を読む（`Eff`）。`aggregate` は渡された判定に、記録の成功でない判定を足すので、モデルは全ての検査の判定を直接読む。呼び出し側が `check_verdicts` に何を写すかはモデルの外。記録も無い検査は、`aggregate` が計画と `out/checks` を照らして `未実行` に数える。どの性質に当たるかの対応はモデルの外（`missing_records.rs`）。
- 拒んだ検査（`rejected`）は、isabelle の入力が対象と食い違う・許可していない書き方を含む検査で、`未実行` と `proof` の内訳を記録する。検証器が無い環境では `recorded` になる。どの入力を拒むか、根拠をどう確かめるかはモデルの外（`src/isabelle_source.rs`・`src/adapter_isabelle.rs`・`tests/isabelle_run.rs`）。
- モデルの外（テストは `plugins/loom/crates/formal-method-core/` の `tests/` と `src/`）: メモリ不足の印と、判定が `未実行` でない記録を、道具が始まらなかったときに上書きしないこと（`container_run.rs`）、記録が古いかを決める指紋の計算、掃除のロックの排他（いずれも `tlc_run.rs`）、検証器の探し方（実行環境と image の順と、理由コードの種類。`tool_probe.rs`）、lean の版が検査ごとに違いうること（モデルの `found` は adapter ごとに 1 つ）、未実行の記録が再利用されないことと、`force` が契約と合い判定が `未実行` でない記録を消さないこと（`tool_unavailable.rs`。契約と食い違う記録は消える）、`has_unrunnable` を呼び出し側が `unavailable_reason` から立てること（fm-run の SKILL の手順。`tool_unavailable.rs` は `aggregate` に真を渡したときの `停止` だけを確かめ、導出は確かめない）、sanity は z3 だけ、変異の検査は z3 と tlc だけで走ること（`check-plan` が他の adapter の性質への配置を欠陥にする。`method_plan.rs`）、変異の検査の入力の置き換えと、性質ごとの検出能力（`検出を確認`・`検出せず`・`検出能力未確認`）を計画と記録から導く規則（`tlc_mutation.rs` の表のテスト）、候補の義務の生成と query の照合（`potential_bound.rs`）、補題の query の形の照合、無界の証明を主張する性質に証明した検査を求める集約、当たる検査の無い性質に渡された成功を除く集約、z3 の検査の入力と期待の照合（`unverified_success.rs`）、`max_checks`・`budget_seconds` による打ち切り、依存する検査の連鎖、判定の 6 値の優先順（`verdict.rs`）。
