# implement の詳細設計（S6）

loom の S6（Issue #281）のうち、設計とテストに合わせて依存順に実装する段を担うスキル `implement` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル implement」「S6 test と implement」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`rework`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `implementer` 1 役（`opus` / `medium` / `context_tokens: 1000000`） |
| `implement-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'implement-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`WRITE_SCHEMA`・`shapeProblems` と `implementer` の手引き |
| `scripts/implement-core.mjs` | 台帳を読み書きしない処理（`syncContracts`・`implPending`・`depsDone`・`implTodo`・`submitWrite`・`applyRework`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/implement-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`hashFiles`・`outsideChanges` を使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract`（`KIND.DESIGN`・`KIND.TEST_STATUS`・`KIND.TEST_DESIGN`）のみを使う（INV-2・INV-3）。

## 処理の流れ

1. **設計・テスト契約の同期**: `init` と `next` の冒頭で `KIND.DESIGN` と `KIND.TEST_STATUS` を読み（テストの設計から始めた run では、ledger の `assignTests` で test の status を実装の単位に結び、割り当ての食い違いがあれば `init` は拒否、`next` は `stop: 'blocked', cause: 'test'`。[test の詳細設計](../../test/references/design.md#テストの設計の契約)）、全単位の `uncertainty`（並びだけに使う。`design_hash` に入らず、変わっても再実装にしない）と `design_hash` と `code` 単位の `tests_for`・`tests_hash` を同期する。`code` 単位で `tests_hash` が実装時の `impl_tests` から変わった場合は、同じ `design_hash` でも `impl_for` を戻して再実装対象にする。`tests_for !== design_hash` の単位が残っている場合は `init` で拒否（`next` では `stop: 'blocked', cause: 'test'`）し、`next` ではさらに全 `code` 単位のテストファイル現在ハッシュと `tests_hash` の食い違いも `stop: 'blocked', cause: 'test'` で止める。
2. **依存順の波と同一波内進行**: `implPending(L)`（#331: `implOrder` が並べる。依存の順を守る範囲で、`uncertainty` が高い単位とその前提を先に置く。優先度は自分と、推移的に依存する未実装の単位の最も高い段、次に自分の段、次に id の自然順。決定は docs/design/loom.md の「方式設計の対案と不確かな単位を先に（#331）」）の束への詰めは id の自然順の従来のまま（`packUnitsTo`。並びで詰め方を変えると上限に当たるとき束が増えて起動が増えるため）で、束どうしの順と束の中の順だけを `implOrder` に合わせる。`ids.some(id => depsDone(L, L.units[id]))` を満たす束だけ worker 行を起こす。`claim` では自分の束のうち `depsDone` を満たす単位だけを返し、依存元が `submit` で受理された後の再 `claim` で同じ波のまま下流単位を受け取れる。
3. **受け持ち外変更・テストファイル変更の二重拒否**:
   - 波の開始時に全所有ファイルのハッシュを `ledger` の `hashFiles` で `P.before` に記録する。
   - `submit` と `closeWave` で `ledger` の `outsideChanges(P.before, allowed)` により波内の `paths` 以外の変更を検知し、`write_outside` として拒否する。
   - さらに `submit` と `closeWave` で、`u.tests` の現在ハッシュを `KIND.TEST_STATUS` の `u.tests_hash` と照合し、1 ファイルでも異なれば拒否する（波をまたいだ改変も検知）。
4. **契約の出力**: `out/implement/status.json`（`KIND.IMPLEMENT_STATUS`）は `init`・`next`・`ingest`・`rework`・`answer`・`dismiss`・`config` のたびに書き出す。`claim` と `submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。
5. **差し戻し（`rework`）**: 指定された単位の `impl_for` を `null` に戻し（テストは維持）、`rounds += 1`、`max_unit_rounds` 超過時は `needs_input` で止める。理由（`causes`）は最後の `rework` のものだけを持ち、次の担当の入力に渡す。
   - 引き継がない: 書き直しが受理された後に設計かテストが変わったら、その同期で理由は失効し、設計が元の版に戻っても復元しない。担当は `causes` があるとその原因を除くように受け持ち全体を作り直すので、残すと、前の設計・テストに対する理由のために作り直しが広がる。
   - 残す: 失効していない理由は、受理の前に設計かテストが変わったとき、提出が拒否されたか未提出のとき、受理が波の終わりに無効になったとき（後の波でのテストの改変を含む）も次の担当に渡す。理由を渡した書き直しに、有効な受理がまだ無いため。
   - ここでの受理は、ファイルの存在と変更範囲・テストの指紋の照合を通ったことで、欠陥が直ったことの検証ではない。直っていなければ、次の `rework` が新しい理由を渡す。

## 注釈だけの実装

`config.annotate_only`（`init`・`config` の `--annotate-only`。既定は `false`）が `true` の間は、担当の入力の `annotate_only` でそのことを伝え、注釈と具体例だけを書かせる。

- 全単位を書き終えても `complete` にせず、`blocked`（`cause: 'annotate_only'`）で止める。本体の無い実装を、後の段が完了と読まないため。
- 値を変えると全単位の `impl_for` を戻す。欠陥の差し戻しではないので `rounds` は増やさず、`max_unit_rounds` に数えない。呼び出しが開いている間は変えられない。
- **限界**: 担当が本体を変えていないことは機械で照らさない。注釈を書くファイルと本体のファイルが同じで、指紋では分けられないため。計画のレビューと利用者の確認が見る。

## 依存と分離の照合

規則・引き継ぎ・限界の正本は [design の詳細設計](../../design/references/design.md#依存と分離の制約)。照らす規則は、`boundaries.test` に前のテストがあれば引き継いだ後のもの。

- **`submit`。** 提出した単位のファイルだけを照らし、違反なら拒む（担当がその場で直せる）。設計の側の誤りで直せなければ、試行の上限の問いが出口になる。
- **`next`、担当を起動する前。** 前のテストを引き継げなければ `blocked`（`cause: 'boundary_test'`）。担当には直せないため。
- **`next`、`complete` を返す前。** 次の順に見る。
  1. 全体を照らし、違反した単位だけを `applyRework` で戻す。違反が続けば `max_unit_rounds` の問いで止まるので、停止は既存の上限が保証する。
  2. 引き継いだ規則だけの違反は、戻す単位が無いので `blocked`（`cause: 'boundary_test'`）。
  3. テストを書き、`node --test <path>` で 1 度流す。通らなければ書く前に戻して `blocked`（同じ `cause`）。照合の規則は 1 と同じなので、落ちるのは、テストの置き場が symlink の先で、テストから repo の根を導けないときなど、流し方の側の理由。先に書かないのは、実装の前にテストを流す検査が、まだ無いファイルで落ちるため。
- **status。** `boundary_test` は `complete` の間だけ値を持つ。
- 担当がこのテストを変えたら、受け持ち外の変更として拒む。

## 問いの推奨（#379）

`questions` の各項は ledger の推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`。api.md「問いの推奨」）を持つ。`attempts:<unit>` は `advice`、差し戻し上限の `rounds:*` は `noAdvice`。状態も停止の条件も増やさない（status の `questions` の欄が増えるだけ）。欠く台帳は拒む（移行は書かない）。
