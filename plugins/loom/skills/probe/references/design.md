# probe の詳細設計（S4）

loom の S4（Issue #279）のうち、探索グラフを担うスキル `probe` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル probe」「S4 probe と retro」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`）・Workflow 呼び出し・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `probe_planner`・`probe_examiner`・`probe_verifier` の 3 役 |
| `probe-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'probe-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、3 役（`plan`・`exam`・`judge`）の手引き（`checkGroups` と評価定数は `audit-run.js` と `tests/loom-copies.test.mjs` で一致を検査） |
| `scripts/probe-core.mjs` | 探索グラフの純粋ロジック（意図の状態遷移・束の詰め合わせと上限半減・判定と確認の照合・束ね照合・`DRY_ROUNDS` / `RETRO_MAX_ROUNDS`・答え契約 `answer-<id>.json` の組み立て） |
| `scripts/probe-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`config`・`hint`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` だけで読み書きする |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 問いの契約に呼ぶ側を示す欄を置かず、誰が呼んだかを判定しない（INV-3）。

## 探索グラフの流れ

1. `init --state <stateDir> --bundle <id>`（または単独実行の `--query <file>`）で問いの束を読む。`stateDir` 内の契約ファイルは `readContract(stateDir, KIND.PROBE_QUERY, { file })` または `readContract(stateDir, KIND.RETRO_QUERY, { file })` で読み、どちらから読んだかを台帳に記録せず分岐もしない。
2. **計画の段（`plan`）**: 問いの束に `intents` が空のときだけ `probe_planner` を起動し、`facts` から仮説・層・見る対象を持つ意図を生成する。`DRY_ROUNDS = 2`（新しい結論が増えない巡の連続上限）または `RETRO_MAX_ROUNDS = 2` で終了。問いに `intents` が既にある場合（audit の全体の段など）は `plan` を起動しない。
3. **判定の段（`exam`）**: 開いた意図を `lineOf(roles, ['probe_examiner', 'probe_verifier'])`（初期値）から導くバイト上限に収まる束で `probe_examiner` へ渡す。引用は `readable_files` の本文に対して `quoteProblem` で照らし、`readable_files` が空のときは `basis`・`related` の事実の本文（`quote`・`claim`・`locations[].quote`）に対して照らす。1 件も提出せず失敗した 2 件以上の束は試行に数えず手放し、次の束の上限を半分にする（`bundle_cap` 半減）。1 件の束で未提出・照合落ちが `MAX_ATTEMPTS`（2）に達したら `undecided` として閉じて進める。
4. **確認・束ねの段（`judge`）**: `probe_verifier`（既定で `exam` と別モデル）が、確かめる要否（`verify.mode`: `all` なら全件、`sample` なら `drop` 判定時、`none` は不要）に該当する判定と追加指摘を確認し、全ての意図が閉じて `group.enabled` が真なら確定指摘を根本原因で束ねる（`group.keys` が指定された束ね専用束では `plan` を起動せず束ねだけを実行する。`exam` で新規 `added_findings` が受理された場合は呼び出し側での ID 採番後に束ね直すためこの波の束ねを省く）。確認の引用が本文（または事実の本文）に逐語でなければ拒否せず `unverifiable` として受理する。
5. 全ての意図が閉じ（`undecided` 含む）、必要な確認と束ねが完了したら `out/probe/answer-<bundle_id>.json`（`KIND.PROBE_ANSWER`）と `out/probe/status.json`（`KIND.PROBE_STATUS`）を書いて `complete` で止まる。

## 再発を止める提案の依頼（#332）

問いに任意の欄 `prevention_guide`（文字列。呼ぶ側を示さない）を足す。あれば probe は、仮説の意図（`hypothesis`）の手引きにその文を足し、`exam` の役の結果に任意の欄 `prevention`（`{ level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }`）を許す。形は ledger の `preventionProblems` が照らし、`checkExamResult` が不正を問題として返す（その意図は再試行になる。余分な起動は足さない）。`prevention_guide` が無いとき、または仮説でない意図（`premise_check`・audit の意図）に `prevention` が付いたときは拒む。通った `prevention` は答えの契約の判定の欄 `prevention`（任意）に写す。`prevention` は提案であって判定ではないので、`verdict`・確認役（`confirm`）の扱いは変えない。
