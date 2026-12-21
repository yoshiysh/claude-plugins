# Isabelle/HOL の動作確認

Linux x86_64 と macOS arm64 向けの [Isabelle](https://isabelle.in.tum.de/) の公式配布物を使う。版・配布名・SHA-256 は [check.sh](check.sh) を正とする。bash、curl、shasum、tar と展開先の空き容量が必要。ダウンロードは約 1.4 GB。

リポジトリのルートで実行する。

```sh
export ISABELLE_CACHE="$(mktemp -d)"
time make setup-isabelle
make formal-isabelle
time make setup-isabelle
make formal-isabelle
```

初回に実行環境を展開し、再実行では保存済みのアーカイブを再照合して同じ展開先を使う。変数を省くと保存先は ~/.cache/loom-isabelle。自分だけが書き込める場所を使う。版の更新時は両 OS のハッシュも更新する。展開先はハッシュごとに分かれる。取得したアーカイブはハッシュが合ったときだけ保存する。保存済みのアーカイブが破損した場合は、エラーに出たファイルを取り除いてから再導入する。

CI は Linux x86_64 だけで、導入、Loom_Smoke の証明、偽の補題の拒否を確かめる。macOS arm64 は配布物とハッシュを固定しているが、証明と拒否の検査は最後まで確認していない。CI がキャッシュするのはアーカイブだけで、スクリプトの内容が変わると取得し直す。

検査単体ではダウンロードしない。未導入なら setup の案内とともに失敗する。導入後は毎回 Loom_Smoke を再ビルドし、自然数の加算を証明する。続いて一時セッションで偽の補題を試す。ログに証明失敗の診断と対象ファイルがあり、最後に False lemma rejected が出れば成功。これは環境の動作確認に限る。任意のモデルの検査は #432 で扱う。

macOS で Gatekeeper の確認が表示された場合は、配布元と署名を確認してから OS の画面で判断する。拒否した場合は版確認が終了コード 137 で停止することがある。
