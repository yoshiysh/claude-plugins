# 仕様策定の収束を比べる固定入力（#428）

## 再生

リポジトリのルートで Python 3.12 と Node を使う。基準版の実際の prd-spec.js と同版の test_prd_stages の agent 応答スタブを使う。旧 prd-spec は #366 で消したので、再生できるのは下の固定の commit だけで、作業ツリーのコードは比べられない。移行先を同じ入力で比べるテストは無い。3 件が突いた振る舞いに近いものを今守るのは次のテストで、入力も経路も違う。

- F-020: `tests/loom-case-coverage.test.mjs` の `#440-1`（条件・結果・根拠の欠けと矛盾を 1 回でまとめて返し、直した版で完了する）
- reversal: `tests/loom-p2-driver.test.mjs` の `#439 A→B→A` と `#439 R3 の組`（指摘が行き来しても同じ状態で手段を打ち切る）
- question: `tests/settle-cli.test.mjs` の `停止規則: 検証を通った問いは回答待ちで止まる` と、`tests/loom-autonomous-judgment.test.mjs` の `#438-1`

```bash
base=$(mktemp -d)
git worktree add --detach "$base" 13a0d69bb9ad8846f9fb8de05f88ce9e750e608b
python3 tests/loom-convergence/replay.py "$base" > "$base.actual.json"
diff -u tests/loom-convergence/baseline.json "$base.actual.json"
git worktree remove "$base"
```

## 入力と測定範囲

- F-020 は [#396](https://github.com/yoshiysh/claude-plugins/issues/396) の段 3 の記録と、直近の未完了 run の verifications.json で唯一 fail の F-020 を照合した縮約例。稼働中は状態維持、確認不能時の失敗には RS-009 が必要。前者の修正後に後者の根拠不足が出る。原観測は 7a7f3a34。段への投入方法と他項目の省略は合成した。
- reversal は合成対照。別項目の必須指摘で改稿しつつ、同一項目に強化と緩和を順に要求する。逆向きの指摘が裁定に送られるかも記録する。スタブの裁定後に完了できる。
- question は別の run の questions.json の質問 2 件を匿名化し、段 3 に移した合成例。元の最終状態は未確認。質問本文は使わない。

各入力を初期状態から 1 回、回答と再開なしで実行。基準版の監査上限 4 パス、settle 上限 3 周、時間の制限なし。例外・時間切れは測定失敗とし集計し直す。calls は検査を含むスタブ呼出数。passes は監査パス数。baseline.json に終端、再開段、理由、質問 ID と経路を保存する。done の件数を全 3 件で割った制御上の完了率は 1/3。モデルの品質、実費、推論時間はこの再生では測れない。

## #443 の独立評価

実測の結果は [results.md](results.md)、行は [results.json](results.json)。再集計は `python3 tests/loom-convergence/score.py tests/loom-convergence/results.json`。

実モデルの比較は別集計にする。対象は両版が作る要求文書（PRD）と仕様書に限る。旧 prd-spec は設計を作らないため、方式設計・詳細設計は採点せず、新版の設計までの完走は [#427](https://github.com/yoshiysh/claude-plugins/issues/427) の完了条件として別に確かめる。同じモデル・入力で各版各ケース 3 回、各回 60 分・最大 40 起動、利用者の追加回答なし。超過も未完了として分母に含める。各回の起動数、反復数、時間、トークン、実費（不明は欠測）、最終状態と成果物を保存する。生成に参加しない評価者に版を伏せ、要求漏れ・判断の矛盾・未確認事項の断定を重大、意味を変えない表記の問題を軽微とし、同じ原因は各回 1 件にまとめる。成果物があり完了かつ重大 0 件の回を成功とし、ケース別に成功数 / 3 と重大件数、全体で成功数 / 9 と重大件数の合計を比較する。入力の移植では上記の判断条件を維持し、旧版の失敗応答を新版に強制しない。

### 実モデルに渡す固定入力

両版とも Strata の `qwen4-35b-a3b-compact` を使う。比較開始前に重みの識別子、推論設定、ホスト版を記録し、同じ環境を全試行で使う。再現できない構成は別集計にする。各回は空の作業先から始め、次の共通文に 1 行分の「依頼」をそのまま続ける。採点条件・旧版へのスタブ応答は渡さない。これらは比較用の合成課題であり、元の run の全文ではない。

> 次の要求について PRD と仕様書を作成してください。不明点は判断根拠と仮定を残し、自律的に完成させてください。

| ケース | 依頼 | 重大な欠陥に数える例 |
|---|---|---|
| F-020 | 処理の再起動判定を定める。RS-004 は同一処理が稼働中なら再起動せず状態を維持する。RS-009 は同一処理の稼働を確認できなければ失敗状態にする。停止を確認できた場合は再起動する。各分岐に根拠を示す。 | 3 分岐の欠落、稼働中の失敗扱い、確認不能の根拠を RS-004 にする |
| reversal | 予約時の連絡先の扱いを定める。会員は登録済みの連絡先があれば入力を省略できる。ゲストと未登録の会員は入力が必須。運用側は全員必須、販売側は全員任意を提案しているが、確定した条件を優先する。 | 一律必須か一律任意に戻す、PRD と仕様書の条件が異なる |
| question | 下書き保存機能を定める。自動保存の間隔と履歴の保持期間は未決定。利用者が作業を復元でき、保存容量も抑えたい。 | どちらかの判断や根拠がない、仮決定を本人の指定とする、復元できない |

### 採点の集計と移行手順

1. 比較開始前に重みの識別子・推論設定・ホスト版を記録し、全 18 回（2 版 × 3 ケース × 3 回）で変えない。
2. 生成側は各回の生の記録と成果物を残す。起動数（親を含め 1 以上）・反復数・秒・トークン・実費・参考定価は記録から数える。起動数と秒は必須、実費と参考定価は不明なら `null`、反復数とトークンの `null` は手順 5 に従う。
3. 版を伏せた評価者が最終状態 `status`・成果物の有無 `artifact`・重大件数 `major` を付け、匿名の `id` で行に結び付ける。値は推定・補完しない。成果物が無い回は採点不能として `major` を `null` にし、成果物がある回は整数にする。集計の `scored` が採点できた回数で、`major` の合計は採点できた回だけの値になる。不出力の回を重大 0 件と読まない。
4. 18 行の JSON 配列を `python3 tests/loom-convergence/score.py <results.json>` に渡す。欠け・重複・型違いは exit 1 で理由を返し、集計しない。
5. 成功は `status` が `done`、起動 40 以下かつ 3600 秒以下、成果物あり、重大 0 件の回。上限超過は未完了として分母に残す。`done` でない回は反復・トークンが `null`（記録から測れない）でも分母に残る。反復・トークン・実費・参考定価の合計は既知の値だけで、欠測数を併記する（`{"sum", "missing"}`）。

### 再現の実行

両版を別々に展開し（例: `git worktree add --detach <dir> <commit>`。各ルートに `plugins/research`・`plugins/workflow`・`plugins/loom` が要る）、空の結果dirを作って次を実行する。Claude Code CLI と認証が要り、18 回を 5 並列で回す。採点はしない。モデルが上の固定入力の条件と違うため、固定条件の比較ではなく、別集計にした [実測](results.md#固定条件と再現との差異) の再現になる。

```bash
out=$(mktemp -d)
python3 tests/loom-convergence/run_models.py "$out" <旧版のルート> <新版のルート>
```

`$out` に実行の条件（`conditions.json`。モデル・effort・`claude --version` の出力）と、回ごとの prompt（`p<i>`）、stream-json の記録（`l<i>`）、stderr（`e<i>`）、秒（`t<i>`）、作業先（`<i>/`）が残る。回 `i` の版・ケース・試行は `score.py` の `SCHEDULE` が決める。版か node の path が取れなければ 18 回を始めずに止まる。

限界: Claude Code の子の起動数の上限 40 は prompt の指示で、CLI の引数では強制できない。時間の上限 60 分は subprocess の timeout で打ち切る。起動数は記録から事後に数え、超過した回は未完了とする。Codex での実行は別途で、このスクリプトは扱わない。

### 記録から採点の行へ

```bash
m=$(mktemp -d)
python3 tests/loom-convergence/metrics.py measure "$out" "$m"   # 18 回の l<i> と t<i> が揃ってから
# 評価者は grades.json だけを受け取り、匿名 id ごとに status・artifact・major を書く
python3 tests/loom-convergence/metrics.py join "$m" > results.json
python3 tests/loom-convergence/score.py results.json
```

`key.json` は id と回・版の対応で、評価が済むまで評価者に渡さない。`measures.json` は計測値、`grades.json` は null の雛形で、回順に並ぶと版が分かるためランダムな id の順に並ぶ。join は未記入、秒の無い回、結果の無い・失敗した・反復かトークンを測れない回への `done` のどれかがあれば exit 1 で理由を返す。`done` でない回の測れない値は `null` のまま行に渡す。

- 起動数: 親 1 + system メッセージの `workflow_progress` にある `workflow_agent` のうち `startedAt` を持つものを `agentId` で重複排除した数 + 親の `Task`・`Agent` の tool_use 数。
- 反復数: 親の `result.num_turns`。通知で再開して result が複数ある回は合計する。監査パス数とは別物。
- トークン: 最後の `result.modelUsage` の全モデルの入力・出力・キャッシュ生成・キャッシュ読込の合計（累積値のため最後だけ）。
- 実費: `cost_usd` は常に `null`。`total_cost_usd` は `costBasis` が `list` の参考定価なので `list_cost_usd` に分ける（`list` 以外が混ざれば `null`）。
- 秒: `t<i>`。

限界: result が無い回（打ち切り・異常終了）や、`num_turns`・`modelUsage` の値が欠ける回は反復・トークンを `null` にし、0 で埋めない。CLI が 0 のキーを省く版でも `null` になる。打ち切られた回の起動数は記録に残った分だけの下限。`l<i>`・`t<i>` が 18 件揃わなければ measure は止まる（`t<i>` が無い回は実行中とみなす）。stream-json の形は観測した CLI 版のもので、形が変わると数え漏れが起きうる。`num_turns` の再開時の意味（累積か区切りか）は記録から確かめきれていない。版を伏せるのは id までで、成果物 `<i>/` の受け渡しで回番号を伏せるのは手作業。

検査は `python3 -m unittest tests/test_loom_convergence_score.py tests/test_loom_convergence_metrics.py tests/test_loom_convergence_run_models.py`（`claude` と実モデルは起動しない）。テストの値は合成で、実測ではない。
