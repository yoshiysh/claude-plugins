# implement の詳細設計（S6）

loom の S6（Issue #281）のうち、設計とテストに合わせて依存順に実装する段を担うスキル `implement` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル implement」「S6 test と implement」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`rework`、段の流れの `restart`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `implementer` 1 役（`opus` / `medium` / `context_tokens: 1000000`） |
| `implement-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'implement-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`WRITE_SCHEMA`・`shapeProblems` と `implementer` の手引き |
| `scripts/implement-core.mjs` | 台帳を読み書きしない処理（`syncContracts`・`implPending`・`depsDone`・`implTodo`・`submitWrite`・`applyRework`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/implement-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`restart`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`hashFiles`・`outsideChanges` を使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract(stateDir, KIND.DESIGN)`・`readContract(stateDir, KIND.TEST_STATUS)` のみを使う（INV-2・INV-3）。

## 処理の流れ

1. **設計・テスト契約の同期**: `init` と `next` の冒頭で `KIND.DESIGN` と `KIND.TEST_STATUS` を読み、全単位の `uncertainty`（並びだけに使う。`design_hash` に入らず、変わっても再実装にしない）と `design_hash` と `code` 単位の `tests_for`・`tests_hash` を同期する。`code` 単位で `tests_hash` が実装時の `impl_tests` から変わった場合は、同じ `design_hash` でも `impl_for` を戻して再実装対象にする。`tests_for !== design_hash` の単位が残っている場合は `init` で拒否（`next` では `stop: 'blocked', cause: 'test'`）し、`next` ではさらに全 `code` 単位のテストファイル現在ハッシュと `tests_hash` の食い違いも `stop: 'blocked', cause: 'test'` で止める。
2. **依存順の波と同一波内進行**: `implPending(L)`（#331: `implOrder` が並べる。依存の順を守る範囲で、`uncertainty` が高い単位とその前提を先に置く。優先度は自分と、推移的に依存する未実装の単位の最も高い段、次に自分の段、次に id の自然順。決定は docs/design/loom.md の「方式設計の対案と不確かな単位を先に（#331）」）の束への詰めは id の自然順の従来のまま（`packUnitsTo`。並びで詰め方を変えると上限に当たるとき束が増えて起動が増えるため）で、束どうしの順と束の中の順だけを `implOrder` に合わせる。`ids.some(id => depsDone(L, L.units[id]))` を満たす束だけ worker 行を起こす。`claim` では自分の束のうち `depsDone` を満たす単位だけを返し、依存元が `submit` で受理された後の再 `claim` で同じ波のまま下流単位を受け取れる。
3. **受け持ち外変更・テストファイル変更の二重拒否**:
   - 波の開始時に全所有ファイルのハッシュを `ledger` の `hashFiles` で `P.before` に記録する。
   - `submit` と `closeWave` で `ledger` の `outsideChanges(P.before, allowed)` により波内の `paths` 以外の変更を検知し、`write_outside` として拒否する。
   - さらに `submit` と `closeWave` で、`u.tests` の現在ハッシュを `KIND.TEST_STATUS` の `u.tests_hash` と照合し、1 ファイルでも異なれば拒否する（波をまたいだ改変も検知）。
4. **契約の出力**: `out/implement/status.json`（`KIND.IMPLEMENT_STATUS`）は `init`・`next`・`ingest`・`rework`・`answer`・`dismiss`・`config` のたびに書き出す。`claim` と `submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。
5. **差し戻し（`rework`）**: 指定された単位の `impl_for` を `null` に戻し（テストは維持）、`rounds += 1`、`max_unit_rounds` 超過時は `needs_input` で止める。


## 段の流れ（P2）

loom の playbook の `impl` の段の手 3（[P2 の詳細設計](../../../../../docs/design/loom-p2-stage-driver.md)が正本）。分かれ目はテストの設計の契約（`KIND.TEST_DESIGN`）の有る無しで、段の名前と比べない（INV-3(c)）。無ければ上の「処理の流れ」のまま（mode の流れ。P7 まで残す）。

- **テストが揃ったか。** `TEST_STATUS` の単位はテストのファイルで、設計の単位と id が合わない。単位の `tests` の全ての path が `TEST_STATUS` のどれかの単位の `tests_hash` に指紋を持てば揃ったとし、`tests_for` に設計の指紋を置く。指紋は path ごとに `TEST_STATUS` から取り、実装時の `impl_tests` との比べ方は mode の流れと同じ。
- **`init --loom-call <id>`。** 揃っていない単位があっても拒まない（`next` が `blocked`（`cause: 'test'`）で返し、loom が段の結果として扱う）。
- **`restart [--loom-call <id>]`。** 開いた呼び出しを結果を取り込まずに閉じ（ledger の `dropCall`。id は `calls` に残し、次の呼び出しに同じ id を振らない）、環境の失敗の止まりを戻し、契約から同期し直し、`--loom-call` を status に書く。設計の指紋かテストの指紋が変わった単位は同期で実装し直しに戻る。`rework` と違ってやり直しの回数を数えない（上限は loom の段の 2 周）。

## 問いの推奨（#379）

`questions` の各項は ledger の推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`。api.md「問いの推奨」）を持つ。`attempts:<unit>` は `advice`、差し戻し上限の `rounds:*` は `noAdvice`。状態も停止の条件も増やさない（status の `questions` の欄が増えるだけ）。欠く台帳は拒む（移行は書かない）。
