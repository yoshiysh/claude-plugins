# telemetry: スキル実行の実測を記録し、改善候補の選別と対照 run の判定に使う

配布スキル自身を改善の対象にするときの、実測の取り方と使い方。記録と判定は `scripts/telemetry.mjs`・`scripts/selector.mjs`・`scripts/usage.mjs` が持ち、この文書はその呼び出し手順だけを書く。実測を会話ログや記憶から取ると、run の詳細が session とともに消え、次の改善で同じ抽出を手でやり直すことになる。

## 単位: 1 run 1 件

`record` は、止まった loom の run 1 件を 1 件として記録する。`--state` の stateDir の今の契約から欄を写す。契約の値は再開をまたいで積み上がるので、再開ごとに記録して足し合わせると二重に数える。止まっていない run（`LOOM_STATUS` が無いか `stopped` が null）は記録せず exit 2 を返す。同じ `--label` を記録し直すには `--force` が要る。

欄と出どころは `telemetry.mjs` の `SOURCES` を正とする（ここには書き写さない）。

- 契約が無く、どの出どころも取れない欄は null（測っていない）。測って 0 と分ける。
- token は記録に持たず、`usage.mjs` が transcript から出す（[1 run の費用と時間](#1-run-の費用と時間)）。tool call の数は持たない。

記録するのは run を終えたとき（`complete`・`blocked`・`limit` で止まったか、再開しないと決めたとき）。問いの関門の `needs_input` で止まった途中の run を記録すると、正常に終わらない run（R2）に数えられる。記録した後に続けたなら、同じ `--label` を `--force` で記録し直す。

在庫の置き場は `SKILL_TELEMETRY_DIR`（既定 `~/.claude/skill-telemetry`）の `<skill>/<label>.json`。

## 前提

- 対象スキルの実行実測が在庫に 1 run 以上あること。無ければ、まず通常運転の run を `node [SKILL_DIR]/scripts/telemetry.mjs record --skill <対象> --label <名前> --state <stateDir>` で記録する。実測ゼロでは現状を事実として書けず、完了条件は現状を作る最小の試作から始まる。
- 記録と照合は `--input-ref`（同一入力で再実行できる入力一式の識別子）で結ぶ。これが無いと対照測定が組めない。

## 観測: 改善候補の選別

`node [SKILL_DIR]/scripts/selector.mjs select --skill <対象>` で在庫から候補を選び、pending 全件を一括で依頼者に示して、裁定（approved・rejected・done・superseded と理由）を `selector.mjs decide --goal <id> --status <裁定> --reason <理由>` で記録する。approved の statement を、そのまま改善の依頼として使う。selector は在庫の決定的な関数で、候補を発明しない。対象は `selector.mjs` の `PURPOSE_REFS` に登録したものだけで、規則は `RULES` を正とする。候補は `SKILL_KAIZEN_DIR`（既定 `~/.claude/skill-kaizen`）の `goals/` に書き、裁定済みは select で上書きしない。傾向を目視したいだけなら `telemetry.mjs summary --skill <対象>` を使う。

## 対照 run の判定

control（本体版）と treatment（staging 版）を、同一入力・独立ドラフト・対で発行する。互いの作業ファイルを共有させない（run 間の相互影響を断つため）。結果は両条件とも `telemetry.mjs record` で、同じ `--input-ref` を付けて記録する。判定は散文で読まず、script に返させる:

```bash
node [SKILL_DIR]/scripts/telemetry.mjs compare --skill <対象> \
  --control <本体版の label> --treatment <staging 版の label> \
  --criteria-file <run の前に固定した基準ファイル>
```

基準ファイルは `criteria{metric, higher_is_better, threshold}` を持つ JSON で、run の前に固定し、改変されていないことを呼び出し側が digest で照合する。指標・向き・閾値を CLI に手で書くと、差分を入れた本人が判定の時点で判定の仕方を選び直せてしまう。

`compare` が exit 2 で判定を返さない条件は `scripts/telemetry.mjs` の `criteriaOf`・`cmdCompare` を正とする（ここには書き写さない）。exit 2 は「差が無い」ではなく「測定が成立していない」なので、判定に進まず対照を組み直す。

## 1 run の費用と時間

`node [SKILL_DIR]/scripts/usage.mjs --state <stateDir> <transcript のディレクトリ>` が、agent ごとの label・model・run・ターン数・入力（cache read と creation。creation は 5 分と 1 時間の内訳に分ける）・最初のターンの同じ欄・壁時計、wf_ のディレクトリ（Workflow の Run）ごとの合計と最初の agent、合計と model ごとの合計、agent が動いていた時間の和を JSON で出す。指摘の件数は audit の status（phase ごと）から、確定した指摘の件数・layer ごとの件数・`verdict_counts`・`saturation` を出す。

resume は同じ Run のディレクトリに書くので、Run ごとの行は Workflow の呼び出しの複数回を含みうる。請求の重みで見た値は、model ごとに `--weights <model>=R,W5M,W1H` を繰り返して渡したときだけ、1 つの model の行（model ごとの合計・agent・その最初のターン）に出す。cache read の倍率も通常の入力の単価も model で違うので、model をまたぐ合計には出さない。model は transcript の `message.model` のまま書き、倍率の無い model が母集団にあれば失敗する。倍率は試走の時点の公式の料金表（`claude-api` スキルの pricing）から取り、script にもこの文書にも書き写さない（料金の改定でずれる）。

何を 1 run の agent として数えるか（空の transcript と、stateDir を参照しない別案件の transcript を除く）は script が持つ。数え方を呼ぶ人に任せると、同じ run が別の体数で報告され、run 同士を比べられない。
