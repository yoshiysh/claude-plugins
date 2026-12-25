# design の詳細設計（S5）

loom の S5（Issue #280）のうち、方式設計・詳細設計とその照合・描画・差し戻しを担うスキル `design` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル design」「S5 design」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`ingest`・`check-spec`・`rework`・`answer`・`dismiss`）・Workflow 呼び出し・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `architect`・`unit_designer` の 2 役 |
| `design-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'design-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、方式設計だけの規則と詳細設計の照合（`checkArch`・`checkSpec`・`ARCH_INVARIANTS`・`LINK_PATTERN`・`VAGUE_WORDS`・`ARCH_SCHEMA`・`SPEC_SCHEMA`・`shapeProblems`）と 2 役の手引き |
| `scripts/design-core.mjs` | 台帳を読み書きしない処理（単位と契約の導出・`designHash`・`renderDesign`・`dependents`・`applyRework`・`submitArch`・`submitSpec`・`decide`・`designContractOf`・`statusOf`・`ledgerProblems`） |
| `scripts/design-cli.mjs` | CLI（`init`・`next`・`ingest`・`claim`・`query`・`submit`・`check-spec`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` だけで読み書きする |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通し・照合テスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約ファイル・描画ファイルは `openLedger` の口（`writeOwn`・`writeContract` 等）と `readContract` のみを使う（INV-2）。
- 現状検査の指摘は `--baseline <file>` で入力として受け、`audit` の status は読まない。先に固定されたテストの設計の契約を除き、下流（`test`・`implement`）を知らず、設計の指紋（`design_hash`）だけを公開する（INV-3）。

## 処理の流れ

1. **初期化（`init`）**: `readContract(stateDir, KIND.GOAL)` で目標契約を読み、存在しない場合、`unmet` が残る場合、Goal が完了していない場合、または Lean の照合済み版と契約版が違う場合は拒否する。`next` でも照合し、初期化時の目標の版と一致することを確かめる。目標・基準・制約・決定・入力ファイル・対象ファイル・任意の `--baseline <file>` を台帳に記録する。
2. **方式設計（`arch`）**: `architect` 1 体が単位一覧（`units`）・境界の約束（`contracts`）・写し（`copies`）・phase（`landings`）・依存と分離の宣言（`boundaries`。[依存と分離の制約](#依存と分離の制約)）・方式の対案（`alternatives`。単位が 2 つ以上なら 2 案と選択。[方式設計の対案と不確かな単位（#331）](#方式設計の対案と不確かな単位331)）・入力読了申告（`inputs_read`/`inputs_not_read`）・方式設計の質問（`questions`。種類 `value`＝価値判断、`experiment`＝動かして決まる問い）を提出する。`shapeProblems(rep, ARCH_SCHEMA)` → `archProblems(rep, ctx)`（テストの設計と共通の割り当ての規則 `unitFileProblems`（ledger）と、方式設計だけの規則 `checkArch`）→ repo 上の既存ディレクトリ衝突・`inputs_read` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理する。テストの設計の契約（`out/test/design.json`）が在れば、役の入力の `test_design` に渡し、ledger の `assignTests` で割り当ての食い違いを拒む。このときだけ `code` の単位の `tests` の件数を問わない（1 つのテストのファイルを複数の単位が揃って満たすことも、1 つの単位が多くのテストを満たすこともあり、分け方はテストの設計が先に決めているため。[test の詳細設計](../../test/references/design.md#テストの設計の契約)）。
3. **詳細設計（`spec`）**: `need_design: true` の単位を `lineOf(roles, ['unit_designer'])` と `packUnitsTo` で束ね、`unit_designer` が担当ごとに 1 単位の詳細設計を提出する。`shapeProblems(rep, SPEC_SCHEMA)` → `checkSpec(rep, unit, { rowIds, readable, casesInTest })`（`casesInTest` は `--spec` を渡した run で真。ケースはテストの設計が持つので、`cases`・`partitions` が空でなければ拒む） → `premises` の逐語引用照合（`quoteProblem`）を全て通ったときのみ受理し、`design_hash` を更新する。
4. **描画と契約書出**: 方式設計・詳細設計の更新後、`renderDesign(L)` で `_architecture.md` と各 `<U>.md` を `H.writeOwn('docs/<file>', md)` へ書き出す。`out/design/status.json`（`KIND.DESIGN_STATUS`）は `init`・`ingest` と台帳を保存する各コマンドのたびに書き、`out/design/design.json`（`KIND.DESIGN`）は全単位の設計が完了した `complete` のときだけ、設計書を `H.attach` で `out/design/docs/` へ写した後に書く（[設計の写し](#設計の写しoutdesign-と指紋s12)）。再設計や `rework` に戻ったときは古い `out/design/design.json` を `H.removeContract` で削除する。下流はディレクトリ走査も `design/docs/` も読まず、`out/design/design.json` の `files` に挙がった写しを ledger の `readAttached` で指紋と照らして読む。
   - 完了の条件には、割り当てが今のテストの設計の契約と合うことも入る。提出の後に loom の並べ直しでテストの設計が変わることがあるので、`next` は `complete` を返す前に手順 2 と同じ `assignTests` で照らす。合わなければ、食い違いを理由（`arch_causes`）にして手順 5 の `--layer arch` と同じ差し戻しをし、続けて `arch` の波を返す（上限を超えれば `needs_input`）。`blocked` にしないのは、設計だけで直せるため。
5. **差し戻し（`rework`）と `max_unit_rounds`**:
   - `--layer arch`（または `--file` で `arch: true`）: `L.need_arch = true`、`L.arch_rounds += 1`、`L.arch_causes` を記録。`arch_rounds > max_unit_rounds` なら `human`（`rounds:arch#<cycle>`）を積んで `needs_input` で止める。
   - `--layer unit --unit <id>`（または `--file` で `units: [...]`）: 該当単位と推移的依存元（`dependents(L, id)`）に `need_design = true`、`rounds += 1`、`causes` を記録。`rounds > max_unit_rounds` なら `human`（`rounds:<id>#<cycle>`）を積んで `needs_input` で止める。
   - `answer` / `dismiss` で `rounds:arch#<cycle>`・`rounds:<id>#<cycle>` を受けると該当カウンタを 0 に戻し、判断ログに記録する。

## テストのファイルの置き方（#326）

verify が、実装の前と変異の実行で、test の契約の `tests` のファイルを 1 つずつ写しに置いて結果を読むための、方式設計の役の規則（Issue #326。読み方は [verify の詳細設計](../../verify/references/design.md#テストの検出力326)）。`tests`・`test_uses` の path を決めるのは方式設計の役で、test の役は `inputs.paths`（`tests`）しか書けないので、規則はここに置く。

**`GUIDES.arch` に足す規則。** 今の「変更で落ちうる既存のテストは、それを tests か test_uses に持つ単位（持ち主）を決める」の行を、次の 4 つに置き換える。

| 規則 | 理由 |
|---|---|
| `T`（`tests` のうち、どの単位の `test_uses` にも無いもの）に入るのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、#327 の固定のファイル（`pins`）と、#328 の再現のファイル（`repros`）だけで、1 つのファイルに 1 つの役割のテストだけを置く | verify は `T` のファイルごとに、固定のファイルでなければ「実装の前に落ちる」を、固定のファイルなら「実装の前に通る」を求める。期待の変わらない既存のテストが入ると実装の前に通り、差し戻しが空回りする。#327 の固定のテストと #328 の再現のテストは別のファイルにする。固定のファイルの規則（`pins` と ledger の `unitFileProblems` の拒否）は [test の詳細設計](../../test/references/design.md#振る舞いの固定327) |
| 今回の変更で期待が変わらない既存のテストは、`tests` に置かず、落ちうる単位（持ち主）の `test_uses` に置く | `test_uses` のファイルは verify が常に写しに置き、個別に読まない。持ち主を決める今の理由（持ち主の無いテストは誰も直さない）はそのまま |
| ケースのテストでない補助（fixture・共有の関数）は、持ち主の単位の `tests` に置き、使う全ての単位（持ち主を含む）の `test_uses` にも挙げる | 補助を他のファイルと独立に除くと、ケースのテストが補助の欠けで落ち、落ちた理由を読み違える。`test_uses` にあれば常に置かれる（今の照合は自分の `tests` を `test_uses` に挙げることを拒まない） |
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

## 設計の写し（`out/design/` と指紋。S12）

上位の判断は [loom の issue と plan](../../../../../docs/design/loom-issue.md#design-の-phase)。今は契約の `files`・`arch_file`・`units[].file` が design 自身の置き場 `<stateDir>/design/docs/` の絶対 path で、loom・test・implement・verify がその path をそのまま読む。`design/docs/` は `next` のたびに描き直すので、読む時点によっては契約の版より新しい、照合していない設計書を読む。完了の時点の写しを `out/design/` に置き、読み手は ledger の読み出しの口で、契約の指紋と照らしてから読む。

**添付（ledger）。** 契約ファイルと同じ `out/<owner>/` に、契約ファイルに付けるファイル（添付）を置く口を ledger に足す。口（`attach`・`writeContract` の指紋の照合・`readAttached`）の形、名前の規則、拒む場合と閉じない窓の正本は ledger の [references/api.md の「公開 API」と「契約ファイル」の「添付」](../../ledger/references/api.md#契約ファイル)。添付を持つ種類は今は `DESIGN` だけ。design の側で決めることは次のとおり。

- design は `attach` が返す指紋をそのまま契約に載せる。指紋は ledger が書く前と読むときに中身から計算し直すので、design は計算しない。
- 消えた単位の古い写し（`out/design/docs/U3.md`）は消さない。契約の `files` に挙がらないので `readAttached` が拒み、読まれない。
- 読み手は役の入力を組むたびに `readAttached` を呼ぶ。init で path を覚えるだけにすると、design が完了し直したときに照らしていない写しを役に渡すため。台帳に覚えるのは契約の名前（`docs/U1.md`）だけにする。

**契約の形（破壊的な変更。互換の口を置かない）。**

| 欄 | 今 | 変更後 |
|---|---|---|
| `files` | 絶対 path の配列 | `[{ name, hash }]`（`_architecture.md`、単位の順の `<U>.md`）。`name` は `out/design/` からの相対（`docs/_architecture.md`） |
| `arch_file` | 絶対 path | `docs/_architecture.md`（`files` に挙がる名前） |
| `units[].file` | 絶対 path | `docs/<U>.md`（`files` に挙がる名前） |

`version` の計算は今のまま（`units` は名前の `file` を含む）。写しの中身は `design_hash` と境界の約束が決めるので、指紋を `version` に足さない。

**design の変更。** `next` が `complete` で止まるとき、`renderDesign(L)` の全ての文書を `H.attach(attachedDoc(<鍵>), md)` で出し（鍵 `ARCH_KEY`・`unitKey(id)` と添付の名前 `attachedDoc` の規則は `design-core.mjs` に 1 つだけ置き、`arch_file`・`units[].file` も同じ規則で作る）、返った `{ name, hash }` を `designContractOf(L, files)` に渡して契約を作る（`docsDir` の引数をやめる）。`design/docs/` の自分の置き場は描き直しと `previous` のために今のまま使う。

**読み手の移し替え。**

| 読み手 | 今 | 変更後 |
|---|---|---|
| loom（`loom-cli.mjs` の設計の検査の対象） | `snap.design.files` | 各項の `readAttached(state, KIND.DESIGN, f.name).path` |
| test・implement（役の入力の `design`・`architecture`） | `u.file`・`L.arch_file` | `readAttached(state, KIND.DESIGN, u.file).path`・同じく `L.arch_file`。implement の `depends[].design` も同じ |
| verify（役の入力の `design.arch_file`・`design.units[].file`） | 台帳の値 | 同じく `readAttached` で解いた path に置き換えて渡す。設計の契約の無い run（loom の review mode の repro など）は `arch_file: null`・`units: []` のまま渡す |

**INV-4 の静的な検査。** loom.md の INV-4 の行は「ledger の外の scripts での `readLog` の参照を違反にする静的な検査」を挙げるが、`tests/helpers/loom-inv.mjs` は INV-1〜INV-3 しか持たない。INV-4 を足し、ledger の外での `readLog` の参照と、design の外での design の自分の置き場（`<stateDir>/design/docs`）の参照を違反にする。design の自分の置き場は契約でなく、照合していない設計書を読むことになるため。規則・理由・直し方・拾わない形の正本は ledger の [references/api.md の「INV-4 契約」](../../ledger/references/api.md#inv-4-契約)。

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

## 設計の写し（`out/design/` と指紋。S12）

上位の判断は [loom の issue と plan](../../../../../docs/design/loom-issue.md#design-の-phase)。今は契約の `files`・`arch_file`・`units[].file` が design 自身の置き場 `<stateDir>/design/docs/` の絶対 path で、loom・test・implement・verify がその path をそのまま読む。`design/docs/` は `next` のたびに描き直すので、読む時点によっては契約の版より新しい、照合していない設計書を読む。完了の時点の写しを `out/design/` に置き、読み手は ledger の読み出しの口で、契約の指紋と照らしてから読む。

**添付（ledger）。** 契約ファイルと同じ `out/<owner>/` に、契約ファイルに付けるファイル（添付）を置く口を ledger に足す。口（`attach`・`writeContract` の指紋の照合・`readAttached`）の形、名前の規則、拒む場合と閉じない窓の正本は ledger の [references/api.md の「公開 API」と「契約ファイル」の「添付」](../../ledger/references/api.md#契約ファイル)。添付を持つ種類は今は `DESIGN` だけ。design の側で決めることは次のとおり。

- design は `attach` が返す指紋をそのまま契約に載せる。指紋は ledger が書く前と読むときに中身から計算し直すので、design は計算しない。
- 消えた単位の古い写し（`out/design/docs/U3.md`）は消さない。契約の `files` に挙がらないので `readAttached` が拒み、読まれない。
- 読み手は役の入力を組むたびに `readAttached` を呼ぶ。init で path を覚えるだけにすると、design が完了し直したときに照らしていない写しを役に渡すため。台帳に覚えるのは契約の名前（`docs/U1.md`）だけにする。

**契約の形（破壊的な変更。互換の口を置かない）。**

| 欄 | 今 | 変更後 |
|---|---|---|
| `files` | 絶対 path の配列 | `[{ name, hash }]`（`_architecture.md`、単位の順の `<U>.md`）。`name` は `out/design/` からの相対（`docs/_architecture.md`） |
| `arch_file` | 絶対 path | `docs/_architecture.md`（`files` に挙がる名前） |
| `units[].file` | 絶対 path | `docs/<U>.md`（`files` に挙がる名前） |

`version` の計算は今のまま（`units` は名前の `file` を含む）。写しの中身は `design_hash` と境界の約束が決めるので、指紋を `version` に足さない。

**design の変更。** `next` が `complete` で止まるとき、`renderDesign(L)` の全ての文書を `H.attach('docs/<file>', md)` で出し、返った `{ name, hash }` を `designContractOf(L, files)` に渡して契約を作る（`docsDir` の引数をやめる）。`design/docs/` の自分の置き場は描き直しと `previous` のために今のまま使う。

**読み手の移し替え。**

| 読み手 | 今 | 変更後 |
|---|---|---|
| loom（`loom-cli.mjs` の設計の検査の対象） | `snap.design.files` | 各項の `readAttached(state, KIND.DESIGN, f.name).path` |
| test・implement（役の入力の `design`・`architecture`） | `u.file`・`L.arch_file` | `readAttached(state, KIND.DESIGN, u.file).path`・同じく `L.arch_file`。implement の `depends[].design` も同じ |
| verify（役の入力の `design.arch_file`・`design.units[].file`） | 台帳の値 | 同じく `readAttached` で解いた path に置き換えて渡す。設計の契約の無い run（loom の review mode の repro など）は `arch_file: null`・`units: []` のまま渡す |

**INV-4 の静的な検査。** loom.md の INV-4 の行は「ledger の外の scripts での `readLog` の参照を違反にする静的な検査」を挙げるが、`tests/helpers/loom-inv.mjs` は INV-1〜INV-3 しか持たない。INV-4 を足し、次の 2 つを違反にする。

| 規則 | 理由 | 直し方 |
|---|---|---|
| ledger の外の scripts（テストのファイル `*.test.mjs` は自分の書いた判断ログの確認のために除く。[loom.md の INV-4](../../../../../docs/design/loom.md#結合の禁止と不変条件)）で、api.mjs から import した `readLog` の参照 | 判断ログは人が読む写しで、スキルが読む契約ファイルでない | 司令塔の判断は各スキルの status の出来事から読む |
| design の外の scripts で、design の自分の置き場 `<stateDir>/design/docs` を指す文字列（literal・template の地の文の、`out/` の続きでない `design/docs`）と、文字列の literal の引数に `'design'` の直後に `'docs'` が並び、`'design'` の直前が `'out'` でない呼び出し（`path.join(state, 'design', 'docs')`） | design の自分の置き場は契約でなく、照合していない設計書を読む | 契約の `files` の名前を `readAttached` で読む |

ledger と、`invariants` に `INV-4` を含まない呼び出しには当てない。添付の置き場 `out/design/docs` は当てない（読み手のテストの fixture は design の代わりに添付と契約を手で置く）。添付を `readAttached` を通さずに読むことは、INV-2 の `node:fs` の path の規則が stateDir の出どころの path で拾う範囲だけを拾う。文字列を組み立てる形（`'design' + '/docs'`、配列の `join`）、正規でない綴り（`'design//docs'`・`'design/./docs'`、引数の `'design/'`・`'./docs'`）、名前つきの定数を通す形（`path.join(s, DIR, 'docs')`）、離れた引数は拾わず、レビューが見る。

**実装で変えるもの。** ledger の `contracts.mjs`（登録簿の `attached`、`DESIGN_SCHEMA` の `files`）・`store.mjs`（symlink を通らない添付の書き込みと読み出し）・`api.mjs`（`attach`・`readAttached` と `SURFACE`）・`references/api.md`、design の `design-core.mjs`（`designContractOf`）・`design-cli.mjs`（complete の添付）、loom・test・implement・verify の CLI、`tests/helpers/loom-inv.mjs`・`tests/helpers/loom-inv-fixtures.mjs`・`tests/loom-inv.test.mjs`、design の契約を作るテストの fixture（各 `test-harness.mjs`・`tests/loom-router.test.mjs`・`tests/loom-verify.test.mjs`。添付を書いてから契約を書く）。

**テストで示すこと。**
- ledger：`attach` と `writeContract` で書いた添付を `readAttached` が返す。挙がっていない名前・指紋の不一致・置き場の外を指す名前・leaf の symlink・途中のディレクトリ（`docs/`）の symlink・契約の無い種類・`attached` でない種類を `readAttached` が拒む。`attach` は symlink の途中と `attached` でない持ち主を拒み、`writeContract` は指紋の合わない・無い添付を挙げた契約を書かずに拒む。
- design：完了の契約の `files`・`arch_file`・`units[].file` が `out/design/` の名前を指し、`readAttached` が全てを返す。単位を消して完了し直すと、消えた単位の名前を `readAttached` が拒む。
- 読み手：loom の設計の検査の対象、test・implement・verify の役の入力の path が `out/design/` の写しを指す。写しを書き換えると、役の入力を組むところで拒む。
- INV-4：api.md の「INV-4 契約」の表の各形を fixture で違反にし、ledger と design 自身の参照、`readContract` だけを使う形は違反にしない。実物の loom のスキルに INV-1〜INV-4 を当てて違反 0 件。

## 実験で決まる問い（#330）

全体の決定（閉集合・流れ・答えの置き場・直し方）は docs/design/loom.md の [実験で決まる問い（#330）](../../../../../docs/design/loom.md#実験で決まる問い330)。ここは design の変更だけを書く。

- **問いの形。** arch の `questions` の各項は `kind: 'value' | 'experiment'` を必ず持つ。`value` は `why_value_judgment` を持ち、`experiment` は `observation`・`outcomes`（`[{ option, observed }]`）・`why_by_run` を持つ。種類に無い欄を持つ、`outcomes` の `option` が `options` と過不足なく 1 対 1 でない、`options` が 2 件未満か重複、観測・理由・予想される観測が空のどれかを `checkArch`（`design-run.js` の `<checks>`）が落とす。`kind` を持たない問いは今の版では通らない（移行は書かない）。
- **問いの推奨（#379）。** `value` の問いは `has_recommendation`・`recommendation`・`evidence`・`risk` を必ず持つ（`experiment` は持たない。動かして決める問いで、推奨を役に書かせない）。推奨を持つなら `recommendation` は `options` のどれかと逐語で一致し、`evidence` は入力・基準・制約の現物への参照、`risk` は推奨を採るリスク（`不明` は不可）。根拠を示せない問い（価値判断で材料が無いもの）は `has_recommendation: false` にして `recommendation` に理由を書く（CLI が `推奨なし（理由）` に包む）。もっともらしい推奨を作らせない。`submitArch` が `roleAdvice` で照らし、通らなければ提出を落とす。台帳の `L.human` の項は 4 欄を持ち、`questionsOf` が status の `questions` に写す。コードが積む項（`rounds:*` の上限）は `noAdvice`、`attempts:*` は `advice`（落ちた理由を出来事で確かめてから answer で試行を戻す）。`experiment` の問いは提出時に `noAdvice('動かして決める問いで、利用者に返す問いではない…')` を持つ（status の `experiments` に載る間は利用者に返さず、loom の報告にも出ない）。`undecided` になって利用者へ返る問いは、`noAdvice('実験で決まらなかった…')` に替える（事実に合わない理由を利用者に見せない）。欠く台帳は拒む（移行は書かない）。
- **台帳。** `L.human` の項に `kind` を持たせ、`experiment` は `observation`・`outcomes`・`options` も持つ。`reason` は `value` が `why_value_judgment`、`experiment` が `why_by_run`。`undecided` を受けた項は `undecided: true` を持ち、`experiments`（status の候補）から外れて利用者への問いに残る。
- **status。** `experiments`: 答えも `undecided` も無い `experiment` の問い `{ id, question, observation, outcomes }`。`experiment_answers`: `by: 'experiment'` の答え `{ id, question, answer, observed, evidence }`。契約は ledger の `DESIGN_STATUS_SCHEMA`。
- **CLI `experiment --state <stateDir>`。** 登録された verify の契約 `out/verify/experiments.json` を読む。`decided` は `option` が登録済みの `outcomes` の 1 つで、問いが開いている `experiment` のときだけ受け、答えを `{ target, kind: 'answer', text: option, by: 'experiment', observed, evidence }` として入れ、判断ログ（種類 `answer`、本文の先頭が `experiment <id> → <答え>（根拠: <path>）`。200 字で切るので答えと根拠を先頭に置く）に問い・答え・根拠を書く。`undecided` は項に印を付ける。結果が無い問いは何も変えない。答えにできない結果は拒まず、全体も止めない（全体を拒むと loom が同じ結果で呼び直し続けて進まない）。登録外の `option`・証拠の無い `decided` は `undecided` と同じに扱い、理由を event に残して利用者への問いにする（`rejected`）。台帳に無い id・`value` の問い・答え済みの問い・`undecided` 済みの問いは飛ばす（`skipped`。実験で `value` の問いに答えない最後の砦）。入れ直しで閉じた前の周の問い（`closed_human`）の結果も飛ばす。verify の契約は周をまたいで前の周の結果を残すので、飛ばさないと次の周で進まなくなる。
- **`answer --replace true`。** 答え済みの `id` の答えを `by` の無い通常の答えで上書きし、`applyRework({ arch: true })` で方式設計を差し戻す。`--replace` が無ければ答え済みの `id` は従来どおり拒む。上書きされた実験の答えは `experiment_answers` から消える。前の周の答えの無い問い（`value`・`experiment`）は台帳から閉じる（id は `closed_human` に残り、event と判断ログに書く）。新しい周の方式設計が出し直す。答え済みの問いは出し直さない: 方式設計の入力の `answers` に問いの文面を載せ、`submitArch` は、空白を正規化した文面が答え済みの問いと同じ問いを拒む（「答え済みの問いを出し直さない」。言い換えられると通る限界がある）。
- **呼び直し。** 答えを入れた後の `next` は、開いている項が無くなれば従来どおり arch 以降へ進む（`answers` は役の入力に載る）。

## 方式設計の対案と不確かな単位（#331）

全体の決定（対案の範囲・理由の形・試作を採らないこと・並びの規則）は docs/design/loom.md の [方式設計の対案と不確かな単位を先に（#331）](../../../../../docs/design/loom.md#方式設計の対案と不確かな単位を先に331)。ここは design の変更だけを書く。

- **対案。** arch の返り値に `alternatives: { options, chosen, lost_on, rejected_reason }` を必ず持たせる。単位が 2 つ以上なら `options` は `A`・`B` の 2 案（`id`・`summary`・`units`・`split`・`state_owner`・`ways`・`caller_knows`）、1 つ以下なら 0 件。`checkArch`（`design-run.js` の `<checks>`）が、案の数、id の重複、`chosen` が案にない、欄が空、2 案の `split` か `summary` が正規化して同じ、選んだ案の `units` が提出した単位の id の集合と違う、`lost_on` が空・重複・閉集合（`state_owner`・`ways`・`caller_knows`）の外、`rejected_reason` が空、のどれかを落とす。言い換えは通る限界がある。
- **置き場。** `submitArch` は `L.arch.alternatives` に入れ、`renderDesign` が `_architecture.md` の「方式の対案」の表に描く。`ledgerProblems` は台帳の形を確かめる。契約（`design.json`）には載せず、`design_hash` と `version` にも入れない。
- **不確かさ。** arch の各単位は `uncertainty`（ledger の `UNCERTAINTY`: `high`・`medium`・`low`）を必ず持ち、`high`・`medium` は `uncertain_about`（何が分からないか）が空でない。`low` は空でよい。`unitFields`・`design_hash`・契約の `version` に入れない（付け替えでテストと実装を古いと判じさせない）。契約の単位の欄としては持つ（`DESIGN_SCHEMA`）。閉集合は design の core（`submitArch`）が `checkArch` の ctx に渡し、役へは CLI が query の入力 `uncertainty_levels` で渡す（役の指示に写さない）。
- **起動数。** 増やさない。arch の波は architect の 1 行のまま（`alternatives.test.mjs`）。

## 依存と分離の制約

方式設計が決めた「単位の依存の向き」と「純粋な単位と I/O の分離」を、JS/TS の import の辺で照らす。照合の本体は ledger の `boundaries.mjs` の 1 か所で、対象の repo に残すテストにも同じ文を埋める（対象の repo は plugin を持たないため）。テストは `test` の役でなく implement のコードが作る。テストは設計より先に書かれるので役には書けず、規則は契約から決まるため。

**宣言。** 方式設計の提出と `DESIGN` の契約は `boundaries: { test, pure, reason, removes }` を持つ。

| 欄 | 中身 | 提出で拒むもの |
|---|---|---|
| `pure` | 結果が入力だけで決まり、I/O・時計・乱数・共有の可変状態を持たない `code` の単位の id | 重複、JS/TS のファイルを持つ `code` でない単位、JS/TS を持つ `pure` でない単位への推移的な依存 |
| `reason` | `pure` が空の理由 | `pure` が空なのに空 |
| `test` | 作るテストの path（repo からの相対の `.mjs`）。照らすものが無ければ空 | 形の違い、glob の記号（`node --test` が 1 件も流さずに成功で終わる）、要否との食い違い（下）、単位の `paths`・`tests`・`test_uses` との重なり、loom が作ったテストが別の path にある、同じ path のディレクトリか loom が作ったと読めないファイル |
| `removes` | この変更で外す既存の import `{ from, to }`。`to` は届く先の単位のファイルか `node:` を外した builtin の名前 | `from` が今の設計の `code` の単位の JS/TS のファイルでない（対応する辺は無くてもよい。差し戻しの後は既に消えていることがある） |

照らすものがあるのは、JS/TS のファイルを持つ `code` の単位が 2 つ以上あるか、1 つだけなら、それが `pure` か、loom が作ったテストが既にあるとき。このとき `test` は必須で、それ以外では空にする。

loom が作ったテスト（先頭行に印がある）は repo に 1 つだけ置く。別の path にも作ると、前のテストが古い規則のまま残るため。前のテストを使えないときの出口は、人がその `RULES` を直すか、ファイルを消すこと。

`pure` か否かは単位の `design_hash` に、`boundaries` の全体は契約の `version` に入る。

**規則。** ファイルごとに `allow`（同じ単位と、推移的な依存先の単位の JS/TS のファイル）と `pure` を持つ。

1. 単位のファイルが、`allow` に無い単位のファイルを直に import すれば違反。
2. `pure` のファイルから、`pure` でない単位のファイルか、許していない node の builtin に届けば違反。どの単位も持たない repo のファイルは、その先まで辿る。許す builtin は `boundaries.mjs` の `PURE_BUILTINS`。
3. 規則を持つファイルが無ければ違反。

`import type`・`export type` は数えず、`import { type X }` は設定によって実行時に残るので数える。

**引き継ぎ。** 前のテストがあれば、今の設計に無く repo に残るファイルの規則を残す。残したファイルと今の設計のファイルの間は、前の規則が決めていた向き（残したファイルから、前の `RULES` にあったファイルへ）だけを保ち、ほかの向きは許す。今の設計は残したファイルを依存に書けず、前の規則は新しいファイルを知らないため。`pure` の規則はどの向きにも効く。残したファイルの違反のうち、今の設計のファイルを `pure` に挙げ忘れたものは、その単位を `pure` に挙げて直す。ほかは今の設計の宣言では直せないので、人が `RULES` か import を直す。照らす規則は、下のどの時点でも引き継いだ後のもの。

**照らす時点。**

- 方式設計の提出: repo に既にあるファイルだけを照らし、`removes` の辺を除く。`depends_on` の漏れを、実装の前に見つける。結果は、ほかの提出の問題と一緒に返す。
- 実装の提出と完了、書いたテストの実行: [implement の詳細設計](../../implement/references/design.md#依存と分離の照合)。
- 実装の後: verify の `full` が check として流す。以後は repo のテストとして残る。

**限界。**

- JS/TS だけ。ほかの言語の path は、テストが skip として毎回出す。
- npm の package の中身、path の別名、workspace の名前、文字列でない動的な import は見ない。
- どの単位も持たないファイルを介した依存の逆向きは見ない。違反にすると、既存の再 export がある repo で設計が進まないため。直接の import を再 export 経由に書き換えた逆向きも見逃す。
- 引き継いだファイルと、後の設計が足したファイルの間は、どちらの向きの import も通る（引き継ぎ）。
- 型の位置の `import('./x').T` と `import type X = require('./x')` は、型だけでも import に数える。
- 時計・乱数・global（`fetch`・`process` など）と共有の状態は、字句では正しく判定できない。loom の観点 `boundary-fit` が設計を読んで見る。
- テストは名前によらず `node --test <path>` で流れる。repo のテストが別の runner なら、CI にこの命令を足す。
- loom が作ったテストを別の path から探すのは git の repo だけで、git が無視するファイルは探さない。
- phase を別々の PR で着地させるとき、後の phase のファイルが無い間は規則 3 で落ちる。テストは最後の phase に入れる。
- mode `plan` の Issue の本文には載らない。

## 仕様の ID を受け持つ（loom-playbook の変わるもの 17）

- `init --spec <file>` で仕様の ID（ledger の `specIdsOf`）を台帳の `spec_ids` に写す。`coverIdsOf` は仕様の ID と、goal の基準のうち `kind` が `invariant`・`repro` のもの（`pins`・`repros` の規則が読む）を返す。`--spec` が無ければ今の goal の基準・制約（無ければ goal の項目）を返す（旧 mode）。
- 仕様の run では、方式設計の query が `spec_ids`、詳細設計の query が `cases_in_test: true` を持ち、`checkSpec` は `cases`・`partitions` が空でない詳細設計を拒み、code の単位にケースを求めない。ケースは test のテストの設計が持つ。
- 機械検査 `design_spec` は `check-spec` が出す: 受け持ちの無い仕様の ID と、ID の形をしているが仕様に無い `covers` を指摘（層 `design`）にする。
