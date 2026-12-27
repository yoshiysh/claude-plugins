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

1. `init --state <stateDir> --bundle <id>`（または単独実行の `--query <file>`）で問いの束を読む。`stateDir` 内の契約ファイルは、ledger の `probeQueryKinds()`（`PROBE_QUERY_SCHEMA` を持つ種類の一覧）の順に `readContract(stateDir, KIND[kind], { file })` で引いて読み、持ち主の名前は持たない（問いの持ち主が増えても probe は変わらない）。どの契約から読んだかを台帳に記録せず分岐もしない。同じ file が複数の持ち主にあれば一覧の順で最初のものを読む。
2. **計画の段（`plan`）**: 問いの束に `intents` が空のときだけ `probe_planner` を起動し、`facts` から仮説・見る対象を持つ意図を生成する。`DRY_ROUNDS = 2`（新しい結論が増えない巡の連続上限）または `RETRO_MAX_ROUNDS = 2` で終了。問いに `intents` が既にある場合（audit の全体の段など）は `plan` を起動しない。
3. **判定の段（`exam`）**: 開いた意図を `lineOf(roles, ['probe_examiner', 'probe_verifier'])`（初期値）から導くバイト上限に収まる束で `probe_examiner` へ渡す。引用は `readable_files` の本文に対して `quoteProblem` で照らし、`readable_files` が空のときは `basis`・`related` の事実の本文（`quote`・`claim`・`locations[].quote`）に対して照らす。1 件も提出せず失敗した 2 件以上の束は試行に数えず手放し、次の束の上限を半分にする（`bundle_cap` 半減）。1 件の束で未提出・照合落ちが `MAX_ATTEMPTS`（2）に達したら `undecided` として閉じて進める。
4. **確認・束ねの段（`judge`）**: `probe_verifier`（既定で `exam` と別モデル）が、確かめる要否（`verify.mode`: `all` なら全件、`sample` なら `drop` 判定時か exam が `added_findings` を返したとき、`none` は不要）に該当する判定と追加指摘を確認し、全ての意図が閉じて `group.enabled` が真なら確定指摘を根本原因で束ねる（`group.keys` が指定された束ね専用束では `plan` を起動せず束ねだけを実行する。`exam` で新規 `added_findings` が受理された場合は呼び出し側での ID 採番後に束ね直すためこの波の束ねを省く）。確認の引用が本文（または事実の本文）に逐語でなければ拒否せず `unverifiable` として受理する。
5. 全ての意図が閉じ（`undecided` 含む）、必要な確認と束ねが完了したら `out/probe/answer-<bundle_id>.json`（`KIND.PROBE_ANSWER`）と `out/probe/status.json`（`KIND.PROBE_STATUS`）を書いて `complete` で止まる。

## 再発を止める提案の依頼（#332）

問いに任意の欄 `prevention_guide`（文字列。呼ぶ側を示さない）を足す。あれば probe は、仮説の意図（`hypothesis`）の手引きにその文を足し、`exam` の役の結果に任意の欄 `prevention`（`{ level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }`）を許す。形は ledger の `preventionProblems` が照らし、`checkExamResult` が不正を問題として返す（その意図は再試行になる。余分な起動は足さない）。`prevention_guide` が無いとき、または仮説でない意図（loom の `premise`・audit の意図）に `prevention` が付いたときは拒む。通った `prevention` は答えの契約の判定の欄 `prevention`（任意）に写す。`prevention` は提案であって判定ではないので、`verdict`・確認役（`confirm`）の扱いは変えない。

## verdict の閉集合（prd-spec-split S5）

判定の閉集合は意図ごとに問いが持つ（`intents[].verdicts`）。probe は領域の語（settle の `pass`・`insufficient_grounds` など個別の集合）を知らず、呼ぶ側を判定しない（INV-3）。集合について照らすのは、形と集合内かどうかの次の 2 つだけ。ただし次の語は挙動に結びつく（下）。

- 集合の形（`init`。`--bundle`・`--query` の両方）: 空でない・重複がない・非空文字列だけ・probe の状態名 `undecided` を含まない。`undecided` は判定ではなく答えの `undecided` の配列の状態なので、判定の語に使うと混ざる。外れた問いは `init` が拒む（実行の途中で全件が拒まれて `undecided` になるより早く分かる）。
- 判定が集合の中にあること（`checkExamResult`）。集合の外（たとえば settle の問いに旧 verifier の `not_reproduced`）は拒んで再試行になる。

語に結びつく挙動（S6 で settle の集合を載せる実装者が依存に気づけるよう列挙する）: `verify.mode` の `sample` は判定 `drop`、または exam が `added_findings` を返したときに確認が走る（`needsConfirm`）。`drop` を持たない集合でも `added_findings` が返れば `sample` で確認が起動する。束ね（`groupTargetKeys`）は `finding` の意図の `keep`・`drop`、仮説の受理（`isAcceptedHypothesis`）は `refuted` で分岐する。仮説の意図の集合（`supported`・`refuted`）は plan が作るので probe 自身が持つ。起動数を固定したい問いは `all`（全件確認）か `none`（確認しない）を指定する（settle の問いは `none`・`all` を使う）。

### 問いの `units`・`readable_files` の置き場（未確認の前提 6）

`readable_files[].file` は絶対 path をそのまま `existsSync` で開き（`readReadableFile`）、`units[].path` は表示の名前で読みには使わない。問いを書いたスキル自身の `stateDir` の写し（audit の `writeSnap`、settle の `<stateDir>/settle/` の写し）を絶対 path で指せば読める。`stateDir` の内か外かを probe は制限しない。他のスキルの `stateDir` を指さない規則は書く側の規則（`loom.md` の「台帳の置き場と契約ファイル」）で、probe は検査しない。`flow.test.mjs` の「未確認の前提 6」が `<state>/settle/snap/` の写しを指す問いで固定する。

## 判定・確認の入力をまとめて読む

複数の担当を取った役は `query --from 1` で、その役が直近の `claim` で取った順に入力を読む。`next` は次の先頭の通し番号（1 始まり、末尾なら null）。手引きが逐語で同じ範囲で、`guide`（判定は `intent.guide`、確認は `confirm_guide`）と判定の `units` をページに一度だけ載せる。`items` は各担当の残りの入力。根拠や引用できる範囲は担当をまたいで混ぜない。ツール出力の肥大を避けるため `scripts/probe-cli.mjs` の `PAGE_BYTES` を目安に区切るが、1 件だけで超えても省略しない。単件の `query --task` でも全欄を取り直せる。束の上限・提出・照合・再試行は従来どおり。
