# design の詳細設計（S5）

loom の S5（Issue #280）のうち、方式設計・詳細設計とその照合・描画・差し戻しを担うスキル `design` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル design」「S5 design」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`rework`・`answer`・`dismiss`）・Workflow 呼び出し・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `architect`・`unit_designer` の 2 役 |
| `design-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'design-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、方式設計・詳細設計の照合（`checkArch`・`checkSpec`・`ARCH_INVARIANTS`・`LINK_PATTERN`・`VAGUE_WORDS`・`ARCH_SCHEMA`・`SPEC_SCHEMA`・`shapeProblems`）と 2 役の手引き |
| `scripts/design-core.mjs` | 台帳を読み書きしない処理（単位と契約の導出・`designHash`・`renderDesign`・`dependents`・`applyRework`・`submitArch`・`submitSpec`・`decide`・`designContractOf`・`statusOf`・`ledgerProblems`） |
| `scripts/design-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` だけで読み書きする |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通し・照合テスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約ファイル・描画ファイルは `openLedger` の口（`writeOwn`・`writeContract` 等）と `readContract` のみを使う（INV-2）。
- 現状検査の指摘は `--baseline <file>` で入力として受け、`audit` の status は読まない。下流（`test`・`implement`）を知らず、設計の指紋（`design_hash`）だけを公開する（INV-3）。

## 処理の流れ

1. **初期化（`init`）**: `readContract(stateDir, KIND.GOAL)` で目標契約を読み、存在しない場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒否する。`next` でも照合し、初期化時の目標の版と一致することを確かめる。目標・基準・制約・決定・入力ファイル・対象ファイル・任意の `--baseline <file>` を台帳に記録する。
2. **方式設計（`arch`）**: `architect` 1 体が単位一覧（`units`）・境界の約束（`contracts`）・写し（`copies`）・phase（`landings`）・入力読了申告（`inputs_read`/`inputs_not_read`）・価値判断の質問（`questions`）を提出する。`shapeProblems(rep, ARCH_SCHEMA)` → `checkArch(rep, ctx)` → repo 上の既存ディレクトリ衝突・`inputs_read` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理する。
3. **詳細設計（`spec`）**: `need_design: true` の単位を `lineOf(roles, ['unit_designer'])` と `packUnitsTo` で束ね、`unit_designer` が担当ごとに 1 単位の詳細設計を提出する。`shapeProblems(rep, SPEC_SCHEMA)` → `checkSpec(rep, unit, { rowIds, readable })` → `premises` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理し、`design_hash` を更新する。
4. **描画と契約書出**: 方式設計・詳細設計の更新後、`renderDesign(L)` で `_architecture.md` と各 `<U>.md` を `H.writeOwn('docs/<file>', md)` へ書き出す。`out/design/status.json`（`KIND.DESIGN_STATUS`）は `init`・`ingest` と台帳を保存する各コマンドのたびに書き、`out/design/design.json`（`KIND.DESIGN`）は全単位の設計が完了した `complete` のときだけ書く。再設計や `rework` に戻ったときは古い `out/design/design.json` を `H.removeContract` で削除する。下流はディレクトリ走査ではなく `out/design/design.json` の `files` を正本として読む。
5. **差し戻し（`rework`）と `max_unit_rounds`**:
   - `--layer arch`（または `--file` で `arch: true`）: `L.need_arch = true`、`L.arch_rounds += 1`、`L.arch_causes` を記録。`arch_rounds > max_unit_rounds` なら `human`（`rounds:arch#<cycle>`）を積んで `needs_input` で止める。
   - `--layer unit --unit <id>`（または `--file` で `units: [...]`）: 該当単位と推移的依存元（`dependents(L, id)`）に `need_design = true`、`rounds += 1`、`causes` を記録。`rounds > max_unit_rounds` なら `human`（`rounds:<id>#<cycle>`）を積んで `needs_input` で止める。
   - `answer` / `dismiss` で `rounds:arch#<cycle>`・`rounds:<id>#<cycle>` を受けると該当カウンタを 0 に戻し、判断ログに記録する。

## テストのファイルの置き方（#326）

verify が、実装の前と変異の実行で、test の契約の `tests` のファイルを 1 つずつ写しに置いて結果を読むための、方式設計の役の規則（Issue #326。読み方は [verify の詳細設計](../../verify/references/design.md#テストの検出力326)）。`tests`・`test_uses` の path を決めるのは方式設計の役で、test の役は `inputs.paths`（`tests`）しか書けないので、規則はここに置く。

**`GUIDES.arch` に足す規則。** 今の「変更で落ちうる既存のテストは、それを tests か test_uses に持つ単位（持ち主）を決める」の行を、次の 4 つに置き換える。

| 規則 | 理由 |
|---|---|
| `T`（`tests` のうち、どの単位の `test_uses` にも無いもの）に入るのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、#327 の固定のファイル（`pins`）だけで、1 つのファイルに 1 つの役割のテストだけを置く | verify は `T` のファイルごとに、固定のファイルでなければ「実装の前に落ちる」を、固定のファイルなら「実装の前に通る」を求める。期待の変わらない既存のテストが入ると実装の前に通り、差し戻しが空回りする。#327 の固定のテストと #328 の再現のテストは別のファイルにする。固定のファイルの規則（`pins` と `checkArch` の拒否）は [test の詳細設計](../../test/references/design.md#振る舞いの固定327) |
| 今回の変更で期待が変わらない既存のテストは、`tests` に置かず、落ちうる単位（持ち主）の `test_uses` に置く | `test_uses` のファイルは verify が常に写しに置き、個別に読まない。持ち主を決める今の理由（持ち主の無いテストは誰も直さない）はそのまま |
| ケースのテストでない補助（fixture・共有の関数）は、持ち主の単位の `tests` に置き、使う全ての単位（持ち主を含む）の `test_uses` にも挙げる | 補助を他のファイルと独立に除くと、ケースのテストが補助の欠けで落ち、落ちた理由を読み違える。`test_uses` にあれば常に置かれる（今の `checkArch` は自分の `tests` を `test_uses` に挙げることを拒まない） |
| `tests` のファイルは、repo の既存のテストの置き場所と名前の慣習（固定したテストの argv がファイルの置き場所と名前だけで拾う所）に置く | verify は argv を変えず、写しに置くファイルを変えて結果を読む。拾われないファイルは実装の前に通り、空振りとして見つかる |

- #326 では照合（`checkArch`）は変えない。どのテストの期待が変わるかは判断で、静的に照らせないため（#327 の固定のファイルの拒否は [test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。
- 手引きが守られなかったとき（期待の変わらないテストを `tests` に置いた、拾われない所に置いた）は、verify の実装の前の実行が `ok: false` の出来事を残し、retro の probe が設計の層と判じて `unit_design`・`arch` の差し戻しで直る。

**実装で変えるもの。** `workflows/design-run.js` の `GUIDES.arch`。`scripts/flow.test.mjs` に、`architect` の prompt が上の 4 つの規則の文を持ち、置き換えた前の行を持たないことを照らすケースを足す。

## phase（着地の束。S12）

方式設計の役が単位を phase にまとめ、scripts が照らす（上位の判断は [loom の issue と plan](../../../../../docs/design/loom-issue.md#design-の-phase)）。phase は 1 つの PR として着地させる単位の束で、issue が親の Issue と sub-issue に写す。audit の段（`--phase`・`phase.json`）と混ざらないよう、役の返り値・台帳・契約の欄の名前は `landings`、id は `L<数>` にする。文書の地の文では phase と呼ぶ。

**役の返り値（`ARCH_SCHEMA`）。** `landings: [{ id, purpose, depends_on, units }]` を必須にする。`purpose` は phase の目的の 1 文、`depends_on` は先に着地していなければならない phase の id、`units` は含む単位の id。

**照合（`checkArch`）。** 次のどれかに当たれば方式設計を受理しない。

| 規則 | 理由 |
|---|---|
| `landings` が配列でない、0 件 | phase は mode によらず毎回書く |
| id が `L<数>` でない、重複する。`purpose` が空。`units` が 0 件 | issue は id で Issue と対応づけ、目的を本文に写す |
| `units` に実在しない単位、同じ phase の中で重複する単位、2 つの phase に入る単位がある。どの phase にも入らない単位がある | 全ての単位がちょうど 1 つの phase に入る |
| `depends_on` に実在しない phase・自分自身がある、依存が閉路を作る | 着地の順は依存のグラフの位相順で、閉路があると決まらない |
| 単位の `depends_on` の先が、同じ phase にも、自分の phase が推移的に依存する phase にも無い | 依存先が無いまま着地する PR を作らない。互いに依存しない phase は trunk から独立に分かれてよい |

- 単位の依存の閉包の検査（既にある「逆向きの依存」の検査）は変えない。phase の規則はそれに足す。
- `test_uses` の持ち主は、既にある検査で自分の依存の閉包にあり、依存の辺ごとに phase が届くので、届く phase に必ずある。別の規則を足さない（境界の約束と同じ理由）。持ち主の無い `test_uses` は照らさない。
- 形の誤り（どの phase にも入らない単位など）があっても、phase の依存が実在する限り閉路を照らし、1 回の提出で返す。閉路は、閉路に入る phase の並びで報告する。閉路があるときは phase の届く先が定まらないので、単位の依存先の到達は閉路を直した次の提出で照らす。
- 写し（`copies`）の正本・写し・照らすテストの持ち主の phase は照らさない。照らすテストを持つ単位が正本を `test_uses` に挙げるかは今も照らしておらず、phase だけ照らしても効かないため。
- 境界の約束の使う単位は作る単位に依存するので（既にある検査）、約束は単位の依存の規則で phase にも効く。別の規則を足さない。
- やり直しで id を保つことは、前の `_architecture.md`（`previous`）に phase の表を描き、`GUIDES.arch` で求める。前の id が消えたかは照らさない。phase を消す・統合するのは正しい判断でありうるため。消えた id は issue の同期が needs_input で利用者に返す。

**台帳と描画。** `submitArch` は `L.arch.landings` に返り値の `landings` を写す。`renderDesign` は `_architecture.md` の単位の表の後に `## phase（着地の束）` の表（id・目的・依存する phase・単位）を描く。`ledgerProblems` は `arch` があるとき `arch.landings` が配列でなければ壊れた台帳として拒む。

**契約。** `design.json` に `landings`（`[{ id, purpose, depends_on, units }]`。役の書いた順）と `landings_version`（`landings` の正規化した JSON の sha256 の先頭 16 桁）を足し、`DESIGN_SCHEMA` で必須にする。`version` の計算には入れない。束ね方だけの変更で test・implement を古いと判じさせないため。issue は `version` と `landings_version` の両方に結ぶ。

**`GUIDES.arch` に足す規則。**
- 単位を phase（1 つの PR として単独で着地させる束）にまとめ、phase ごとに目的を 1 文で書き、先に着地していなければならない phase を `depends_on` に挙げる。互いに依存しない phase は依存を付けず、独立に着地させる。
- 単位の依存先と、テストが前提にするファイルの持ち主は、同じ phase か、依存する phase に置く。
- 前の方式設計（previous）に phase があれば、同じ束の phase は同じ id を保つ。

**実装で変えるもの。** `workflows/design-run.js` の `ARCH_SCHEMA`・`checkArch`・`ARCH_INVARIANTS`・`GUIDES.arch`、`scripts/design-core.mjs` の `submitArch`・`renderDesign`・`designContractOf`・`ledgerProblems`、`ledger/scripts/contracts.mjs` の `DESIGN_SCHEMA` と `ledger/references/api.md` の契約の欄、design の契約を作るテストの fixture（design・test・implement・verify の `scripts/test-harness.mjs` と、`tests/loom-router.test.mjs`・`tests/loom-verify.test.mjs`）、`SKILL.md` の出力の記述。

**テストで示すこと（`scripts/core.test.mjs`・`scripts/flow.test.mjs`）。**
- `checkArch` が、上の表の各行に当たる方式設計をそれぞれ拒み、互いに依存しない 2 つの phase を持つ方式設計と、依存する phase の単位に依存する単位を持つ方式設計を通す。
- `designContractOf` の `landings_version` が束ね方の変更で変わり、`version` は変わらない。単位の変更で `version` が変わる。
- `_architecture.md` に phase の表が描かれる。
- `architect` の prompt が phase の規則の文を持つ。
