# Isabelle/HOL の動作確認

Linux x86_64 と macOS arm64 向けの [Isabelle](https://isabelle.in.tum.de/) の公式配布物を使う。版と、Linux x86_64 の URL・SHA-256 の正本は [tools.json](../../../plugins/loom/containers/tools.json)、macOS arm64 の SHA-256 の正本は [check.sh](check.sh)。bash、curl、shasum、tar と展開先の空き容量が必要。ダウンロードは約 1.4 GB。

リポジトリのルートで実行する。

```sh
export ISABELLE_CACHE="$(mktemp -d)"
time make setup-isabelle
make formal-isabelle
time make setup-isabelle
make formal-isabelle
```

初回に実行環境を展開し、再実行では保存済みのアーカイブを再照合して同じ展開先を使う。変数を省くと保存先は ~/.cache/loom-isabelle。自分だけが書き込める場所を使う。版の更新時は、tools.json の全ての arch と check.sh の macOS のハッシュも更新する。展開先はハッシュごとに分かれる。取得したアーカイブはハッシュが合ったときだけ保存する。保存済みのアーカイブが破損した場合は、エラーに出たファイルを取り除いてから再導入する。

CI は Linux x86_64 だけで、下の run-checks の検査と、導入、Loom_Smoke の証明、偽の補題の拒否を確かめる。macOS arm64 は配布物とハッシュを固定しているが、証明と拒否の検査は最後まで確認していない。CI がキャッシュするのはアーカイブだけで、check.sh か tools.json の内容が変わると取得し直す。

検査単体ではダウンロードしない。未導入なら setup の案内とともに失敗する。導入後は毎回 Loom_Smoke を再ビルドし、自然数の加算を証明する。続いて一時セッションで偽の補題を試す。ログに証明失敗の診断と対象ファイルがあり、最後に False lemma rejected が出れば成功。これは環境の動作確認に限る。

## run-checks の検査

`run-checks` が Isabelle の検査をどう判定するかは、次で確かめる。上の導入は要らず、ローカルの Isabelle は使わない。cargo と、コンテナの実行環境（Docker か Apple の `container`）が要る。image が無ければ `prepare-image` で作る（約 1.4 GB を取得し、約 10 GB の空きが要る）。

```sh
make test-isabelle
```

成功・定理欠落・別命題・`sorry`・追加の公理・古い入力・時間切れ・実行環境なしの判定と理由を、表で出す。入力の文法を通さずに検査用の theory へ直接渡す例も流し、文法が見逃しても成功にならないことを確かめる。定員の例（[fixture](../../../plugins/loom/crates/formal-method-core/tests/fixtures/isabelle-capacity)）は受付から報告まで CLI で通し、正常・遷移条件の落とし・空虚な仮定・構文の誤り・`sorry` の判定と直す段を表で出す。loom の完了の安全性と条件付き停止性の証明（`Loom_Convergence`）も流す（[詳細](../loom-unresolved/README.md#isabelle-での証明435)）。実行環境が無ければ、飛ばさずに失敗する。判定の規則は [設計](../../../docs/design/verification-split.md#isabelle-の実行432)、対象の例は [fixture](../../../plugins/loom/crates/formal-method-core/tests/fixtures/isabelle)。

macOS で Gatekeeper の確認が表示された場合は、配布元と署名を確認してから OS の画面で判断する。拒否した場合は版確認が終了コード 137 で停止することがある。
