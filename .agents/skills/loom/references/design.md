# loom router 詳細設計（S9）

`docs/design/loom.md` の「スキル loom」および「S9 loom」を具体化する router の詳細設計。

## 責務の境界

- `loom` は minimal router であり、成果物・設計書・テスト・実装を自分で書かず、Workflow source（`.js`）も持たない。
- 静的に決まる処理（mode ごとの並び、検査の段と枠・観点 `AUDIT_FRAMES`、受理の判定、起動数の合計、周の上限、差し戻し計画の生成、判断ログの記録）は `scripts/loom-core.mjs` と `scripts/loom-cli.mjs` に置く。
- 子スキルとのデータ受け渡しは `ledger` の契約ファイル（`readContract` / `listContracts` / `writeContract`）のみで行う（INV-1・INV-2・INV-4）。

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
- `audit`・`design` を呼ぶ前には `pre_check` で `goal next` による引用元変更検知を指示し、`audit` には `repo` と `phase.json` の枠一致による `next` 継続判定を、`update` の `design` には `loom` 置き場へ書き出した `baseline_file`（絶対パス）を渡す。
- 必須の欠陥・`unseen`・`undecided` のいずれかが残る `audit`、または `checks.passed === false` / `e2e.outcome === 'failed'` の `verify` の後は `retro` を呼ぶ。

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
