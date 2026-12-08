# loom router 詳細設計（S9）

`docs/design/loom.md` の「スキル loom」および「S9 loom」を具体化する router の詳細設計。

## 責務の境界

- `loom` は minimal router であり、成果物・設計書・テスト・実装を自分で書かず、Workflow source（`.js`）も持たない。
- 静的に決まる処理（mode ごとの並び、検査の段と枠・観点 `AUDIT_FRAMES`、受理の判定、起動数の合計、周の上限、差し戻し計画の生成、判断ログの記録）は `scripts/loom-core.mjs` と `scripts/loom-cli.mjs` に置く。
- 子スキルの結果を読む経路は `ledger` の契約ファイル（`readContract` / `listContracts`）だけに限り、`loom` 自身が書く契約ファイルは `out/loom/status.json` のみとする（INV-4）。子スキルへの入力は呼び出し引数と `loom` の置き場に書いた入力ファイル（`lenses-*.json`・`baseline-findings.json`・`retro-units.json`・`rework-*.json`）の絶対パスで渡す。

## 受理の判定（`classifyFindings`）

`audit` の `findings.confirmed` の各指摘は、`claim_kind`・`evidence_level` と `verify` の `repro` 結果から次の 4 類に分ける。

| `claim_kind` | 条件 | 分類 |
|---|---|---|
| `doc_mismatch` | `evidence_level >= 2` | 必須の欠陥（`required`） |
| `doc_mismatch` | `evidence_level < 2` | 未実証（`unverified`） |
| `behavior` | `verify.repro` で `reproduced` | 必須の欠陥（`required`） |
| `behavior` | `verify.repro` で `not_reproduced` | 解消（`refuted`） |
| `behavior` | `verify.repro` で `not_applicable` | 未実証（`unverified`） |
| `behavior` | `verify.repro` 未実施かつ `evidence_level >= 4 && !unverified` | 必須の欠陥（`required`） |
| `behavior` | 上記以外 | 再現待ち（`needsRepro`）かつ未実証（`unverified`） |

- `audit` の停止が `complete` または「全単位・全意図が完了し、残る `questions` が上の層の確定指摘・群・検証不能だけ」の `needs_input`（`isAuditDone`）であれば次へ進める。計画質問や試行上限などそれ以外の `needs_input`・`blocked`・`limit` はそのまま上へ返して止め、`out/loom/status.json` の `questions` にも子スキルの回答 ID を載せる。
- 保留中の差し戻しと子スキルの停止を処理した後、Goal 契約版の Lean 照合記録が無ければ `goal next` を呼ぶ。照合済みの版がそろうと後続の工程に進む。
- `audit`・`design` を呼ぶ前には `pre_check` で `goal next` による引用元変更検知を指示する（`goal next` が `complete` 以外を返した場合は、返された `audit` / `design` を実行せず `loom next` に戻って `goal` を先に完了させる）。`audit` には `repo`・`goal.version` を含む枠指紋と `phase.json` の一致による `next` 継続判定を、`update` の `design` には `loom` 置き場へ書き出した `baseline_file`（絶対パス）を渡す。`design` 完了後に目標の版が変わった場合は、`design` が既存台帳で目標の版を差し替えられないため `blocked`（`cause: 'goal_changed'`）で止める。
- 必須の欠陥・`unseen`・`undecided` のいずれかが残る `audit(design)`・`audit(impl)`、または `checks.passed === false` / `e2e.outcome === 'failed'` の `verify(full)` の後は `retro` を呼ぶ。`update` の `audit(baseline)` は `retro` に通さず、目標・方針の層の指摘なら利用者へ返し、それ以外は `baseline_file` として `design` へ渡す。
- 流れ全体の起動数上限（`max_agents_total`、既定 400）は全子スキルの合計（`audit` は 1 台帳の累積のため最大値）で数え、`design`・`test`・`implement`・`verify`・`audit` への呼び出し時に `childUsed + max(0, max_agents_total - totalAgents)` を `max_agents_total` として渡す（`goal`・`retro` は `--max-agents-total` 引数を受けない）。

## CLI オプションとコマンド

- `init`: `--state`, `--mode (create|update|review)`, `--repo`, `--request`, `--goal`（以上必須）、`--target*`（`update`/`review` は必須、`create` は任意）、`--decisions`, `--spec`, `--criteria`, `--constraints`, `--input*`, `--check*`, `--audit-phases`, `--no-exec`, `--max-cycles`, `--max-agents-total`, `--max-unit-rounds`, `--audit-max-cycles`, `--audit-max-agents-total`。
- 進行・設定・照会: `next`, `mark-reworked`, `mark-repro`, `answer`, `dismiss`, `config`（`stop: "limit"` 後に上限を引き上げて再開する口）, `status`。

## 差し戻しと周の上限

- `retro` が書き出した `out/retro/routes.json` を `planFromRoutes` で次の先へ振り分ける。
  - `arch` / `unit_design` → `design rework --file <rework-*.json>`
  - `unit_test` → `test rework --file <rework-*.json>`
  - `unit_impl` → `implement rework --file <rework-*.json>`
  - `goal` / `human` → `loom` の `human` 項目として `needs_input` で利用者へ返す
  - `notes` → `L.notes` へ記録する
- 差し戻しがあり `L.cycle >= cycleLimit(L)` の場合は `L.pending_redo` に保留し、`cycles#<cycle>` で `needs_input` 停止する。`answer` で周の上限を +1 して保留を当て、`dismiss` で周を進めずに保留を打ち切る。
- `stale_sigs` に差し戻し時点の `verify`・`audit` 契約の指紋を記録し、子スキルの `cycle` 番号に依存せず新しい実行結果と旧結果を区別する。

## 判断ログ

`init`（mode 選択）・`answer`・`dismiss`・`config` の司令塔の判断を `ledger` の `H.log(...)` で 1 行ずつ記録する。

## description の競合解消

- `loom` は「目標の固定から設計・実装・検証・振り返り・差し戻しまでの通し依頼」だけを受ける。
- 兄弟 10 スキルはそれぞれ単一責務の依頼だけを受け、全スキルの `description` に通し依頼（`loom`）を対象外として明記し、依頼例の重複を持たない。
