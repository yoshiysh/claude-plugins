# #443 の検証報告（配布・移行・基準版再生・別枠の診断）

実モデルの 18 回の行は [results.json](results.json)、集計は `python3 tests/loom-convergence/score.py tests/loom-convergence/results.json` で再現する。

## 対象の版

- 旧版（基準）: `13a0d69b`
- 新版: `5e5cf0f5`

## 基準版の再生

`git archive 13a0d69b` で展開した木に README の「再生」の `replay.py` を流し、`baseline.json` と `diff` して差分なし（exit 0）。固定入力と基準値は #428 のときから変わっていない。

## Claude Code での配布物

- CLI 2.1.354。`--setting-sources project --strict-mcp-config --plugin-dir` で同じ版の `research`・`workflow`・`loom` の 3 つだけを指定した。
- 旧版（回 0）と新版（回 1）の stream-json の `init.plugins` に、それぞれの展開先の 3 plugin が載ることを確認した（loom 0.1.4、research 0.1.5、workflow は旧 0.7.3・新 0.7.4）。

### 別枠の追加診断（比較の集計に含めない）

新版の 3 ケースを 1 回ずつ実パスに展開して実行した。`make lean-bin` で作った `check-evidence` を同じ `lean/.lake/build/bin` に置いた。

- 3 回とも `result` まで到達（`end_turn`）。
- 3 回とも prd の手 1 で終わり、triage・settle は起きていない。
- 原因は既知の未統合: `plugins/loom/skills/loom/references/design.md:128` のとおり、prd・spec の手を実行するスキル（triage・flow・settle・draft）は P5（#363）まで無く、`next` は手 1 を返すだけ。本 PR では補完しない。

この結果は「新版が設計まで完走する」ことの証拠にならない。#427 の完了条件と #365（P9）の測定は未達のまま閉じない。

## Codex での配布物

- Codex CLI 0.179.0、新規の `CODEX_HOME` で `codex plugin marketplace add <repo>` と `codex plugin add loom@yoshiysh-claude-plugins` を実行し、cache に loom 0.1.4 が入った。
- cache の配布物と別 dir の `plugins/loom` を symlink で結び、`tests/` を写して `LOOM_RUNS_ROOT` を空の一時 dir にして次を実行。
  - `node --test tests/loom-{case-coverage,completion,design-trace}.test.mjs`: 114 件、pass 112・fail 0・skip 2。
  - skip は core の実行ファイルが要る検査。`FORMAL_METHOD_CORE_BIN` を `make core-bin` の release に向けて design-trace だけ再実行: 26 件 pass、skip 0。
- Codex でのモデル生成は実行していない。配布物の静的な読み込みと単体テストだけの確認。

## 既存状態の読み込み（移行）

手順:

1. 旧版の `loom-cli.mjs init --mode create --state <作成済みの dir> --repo <空の repo> --request <file> --goal <file>` で状態を作る（`ok: true`、`cycle: 1`、`cycle_limit: 2`）。
2. Codex の配布物の CLI で `status --state <同じ dir>` を実行する。`ok: true`、`cycle: 1`、`mode: create`、決定 `E1`（mode=create）を読み込めた。

限界: 確認したのは init 直後（cycle 1、呼出 0）の状態だけ。途中まで進んだ run や質問待ちの状態からの再開、新版の段への継続実行は確かめていない。旧版の `mode` は P7（#418）で削除予定で、その後の互換は別途確かめる。

## Isabelle

`git archive 5e5cf0f5` の木で WSL 上の `make formal-isabelle test-isabelle` が成功。成功・証明失敗・時間切れと、未実行として拒否する各理由（`theorem_missing`・`proof_omitted`・`axiom_added`・`unsupported_syntax`・`invalid_target`・`executable_not_found` など）が期待どおり分類された。macOS での実行は本報告に含めない。

## 実モデルの比較（18 回）

### 固定条件と再現との差異

- モデルが README の固定条件（両版とも `qwen4-35b-a3b-compact`）と違う。この 18 回は固定条件の比較とは別の集計で、固定条件での結果は本報告に無い。変更の理由は #427・#428・#443 に記録が無い。
- 各回の最後の `result.modelUsage` に載ったモデルは次のとおり。session 全体の値なので、どの子がどのモデルかはこの値からは分からない。
  - 旧版 9 回: すべて `claude-opus-5-5` と `claude-sonnet-5`。
  - 新版 9 回: 8 回は `claude-opus-5-5` と `claude-sonnet-5`、1 回（F-020 の初回）は `claude-opus-5-5` だけ。
- prompt は、実測当時の `run_models.py` と同じコマンドで渡した。今の `run_models.py` は、子に node の絶対 path のコマンドも許す（[コンテナ化の後の実測](#コンテナ化の後の-f-020-の実測2-回) の 1 回目の原因）。この許可は 18 回には無かった。親は `claude-opus-5-5`（effort low）、Workflow の子は各版の指定のまま。各回は空の作業先から、5 並列。
- 実測は配布直後の木でビルドなし。実測時は展開先を symlink 経由で参照したが、再現スクリプトは path を resolve する。

### ケース別

成功数は 3 回中。秒・tokens は合計。参考定価は `results.json` の `list_cost_usd`（`costBasis` が `list`）の合計で実費ではない。実費 `cost_usd` は全回欠測。

| 版 | ケース | 成功 | 起動 | 親 turn | 秒 | tokens | 参考定価 USD |
|---|---|---|---|---|---|---|---|
| 旧 | F-020 | 0/3 | 19 | 22 | 1870 | 9,623,511 | 10.09 |
| 旧 | reversal | 0/3 | 20 | 25 | 1885 | 10,654,123 | 10.59 |
| 旧 | question | 0/3 | 18 | 26 | 1883 | 9,587,979 | 10.23 |
| 旧 | 合計 | 0/9 | 57 | 73 | 5637 | 29,865,613 | 30.91 |
| 新 | F-020 | 0/3 | 5 | 116 | 557 | 5,740,728 | 3.28 |
| 新 | reversal | 0/3 | 6 | 127 | 599 | 6,753,477 | 3.65 |
| 新 | question | 0/3 | 7 | 132 | 889 | 8,149,860 | 4.46 |
| 新 | 合計 | 0/9 | 18 | 375 | 2044 | 20,644,065 | 11.38 |

### 結果の読み方

- `status` と `artifact` は停止理由の分類で、版を伏せた独立評価の結果ではない。誰が付けたかは記録に無い。
- 全 18 回で PRD・仕様書は作られなかった（`artifact: false`）。版を伏せた独立評価は対象 0 件で実施できず、`major` は全回 `null`。重大件数は比較できない。
- 旧版 9 回は `workflow_stopped`: Workflow の task_notification が stopped で終わり、各回約 600 秒。原因は断定していない。
- 新版 8 回は `lean_missing`: Lean の検証器（ビルド成果物）が無く進めなかった。
- 新版 F-020 の 1 回（初回）だけ `path`: 展開先の symlink の実体を別の path と判断して停止した。
- 起動・秒・参考定価の差は失敗の仕方の差で、収束の比較にはならない。

### 判断

完了条件は未達。#427 と #365 は閉じない。本測定は #365 と共有できる。P5 の後、ビルド済みの木で同じ条件で測り直す。

## ローカル検証

- `make test`: 初回は prd-graph の実行ファイルが無く 1 件失敗した。再実行で 4 群とも通過した。
- `make portability`・`make check` は成功。Loom の env_build に指摘が 1 件ある。
- `22af4de2` の時点で、最後の集計の修正後に、比較関連の単体テスト 36 件と `make references` が合格した。

## 範囲と限界

- 実モデルの比較は両版とも成果物が無く、品質（重大欠陥）の比較は未実施。旧版削除（#366）や既定の切り替えは判断しない。
- 記録の全文と環境固有の path は載せない。

## コンテナ化の後の F-020 の実測（2 回）

2026-12-26 に、[検証器のコンテナ](../../docs/design/verification-split.md#検証器のコンテナ2026-12-25-の利用者の決定)の実装の順 5 として、新版の F-020 だけを 2 回流した。上の 18 回とは版も回数も違うので、`results.json` の集計には入れない。

**結果**: 道具の不足では止まらなくなった。ただし、2 回とも PRD と仕様書は作られず、成功の条件は満たさない。

- 版は `6d0bc844`。親は `claude-opus-5-5`（effort low）、CLI 2.1.357、macOS。`run_models.py` の `run` を使った。
- 先に、`formal-method-core` と `prd-graph` を release で build し、`check-evidence`・z3・TLC の image を `prepare-image` で用意した。
- 計測値は `metrics.py` の `measure_log` による。

| 回 | 止まった所 | 起動 | 親 turn | 秒 | tokens | 参考定価 USD |
|---|---|---|---|---|---|---|
| 1 | 目標の固定。子のコマンドが許可待ちで拒まれた | 2 | 38 | 151 | 1,805,858 | 1.37 |
| 2 | `prd` の段の手 2（設計の監査）。周の上限 2 に達した | 27 | 156 | 2012 | 20,541,723 | 11.62 |

**1 回目の原因**: `run_models.py` が子に許すのは `Bash(node:*)` だったが、loom の CLI は node を絶対 path で書いたコマンドを子に渡す（`process.execPath`）ので、規則に当たらなかった。2 回目の前に、実行する PC の node の絶対 path を許可に足した。

**2 回目に確かめられたこと**
- 目標の引用の照合（`check-evidence`）がコンテナで通り、目標が確定した。z3・TLC・Lean・Isabelle を使う手には届いていない。`prd-graph` を使う文書の生成（手 3）にも届いていない。
- 3 つの分岐（稼働中・確認できない・停止を確認）は設計に固定され、場合の網羅の機械検査は 2 周とも指摘 0 件だった。

**2 回目に止まった経過**
- 監査の 1 周目で、段を止める指摘が 1 件出た（「同一処理」の基準を自律で決めた根拠と仮定が残っていない）。設計をやり直した 2 周目の監査で、MEDIUM が 5 件確定した。中身は 2 点で、停止を確認した分岐にだけ根拠の参照が無いことと、同名で引数の違う処理が稼働中のときの結果が決まっていないこと。
- 監査は周の上限で止まり、上限を上げる判断は利用者に委ねられている。親は起動数の残りも足りないと見て終えた。親が申告した起動数は約 31 で、上の表の計測値とは数え方が違う。
- run の記録では、2 回の監査に約 20 分かかり、全体（約 34 分）の 6 割を占めた。監査の対象は、設計の契約 3 ファイル（計 288 行）だった。
