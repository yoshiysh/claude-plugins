# Isabelle/HOL の検査

## run-checks の検査

`run-checks` が Isabelle の検査をどう判定するかは、次で確かめる。ローカルの Isabelle は使わない。cargo と、コンテナの実行環境（Docker か Apple の `container`）が要る。image が無ければ `prepare-image` で作る（約 1.4 GB を取得し、約 10 GB の空きが要る）。

```sh
make test-isabelle
```

成功・定理欠落・別命題・`sorry`・追加の公理・古い入力・時間切れ・実行環境なしの判定と理由を、表で出す。入力の文法を通さずに検査用の theory へ直接渡す例も流し、文法が見逃しても成功にならないことを確かめる。定員の例（[fixture](../../../plugins/loom/crates/formal-method-core/tests/fixtures/isabelle-capacity)）は受付から報告まで CLI で通し、正常・遷移条件の落とし・空虚な仮定・構文の誤り・`sorry` の判定と直す段を表で出す。loom の完了の安全性と条件付き停止性の証明（`Loom_Convergence`）も流す（[詳細](../loom-unresolved/README.md#isabelle-での証明435)）。実行環境が無ければ、飛ばさずに失敗する。判定の規則は [設計](../../../docs/design/verification-split.md#isabelle-の実行432)、対象の例は [fixture](../../../plugins/loom/crates/formal-method-core/tests/fixtures/isabelle)。
