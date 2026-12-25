# test の詳細設計（S6）

loom の S6（Issue #281）のうち、実装より先にテストを書く段を担うスキル `test` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル test」「S6 test と implement」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`design`・`init`・`next`・`ingest`・`rework`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `test_writer` 1 役（`sonnet` / `high` / `context_tokens: 1000000`） |
| `test-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'test-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`WRITE_SCHEMA`・`shapeProblems` と `test_writer` の手引き |
| `scripts/test-core.mjs` | 台帳を読み書きしない処理（`testDesignProblems`・`testDesignContract`・`syncDesign`・`testsTodo`・`submitWrite`・`applyRework`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/test-cli.mjs` | CLI（`design`・`init`・`next`・`ingest`・`claim`・`query`・`submit`・`rework`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`hashFiles`・`outsideChanges` を使う |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract` のみを使う（INV-2・INV-3）。

## 処理の流れ

1. **設計契約の同期**: `init` と `next` の冒頭で、台帳に固定した出どころ（`design_from`）の設計の契約（`KIND.DESIGN` か `KIND.TEST_DESIGN`）を読み、`code` 単位の一覧と各 `design_hash` を台帳に同期する。`design_hash` が変わった単位は `tests_for !== design_hash` となり自動で再テスト対象になる。
2. **波の開始と変更照合**: `next` で波を開くとき、全単位の所有ファイル（`paths`・`tests`・`test_uses`）の現在ハッシュを `ledger` の `hashFiles` で `P.before` に記録する。`submit` と `closeWave` では `ledger` の `outsideChanges(P.before, allowed)` で波内の担当 `tests` ファイル以外の変更を検知し、1 件でもあれば `write_outside` イベントを残して拒否（または波内の受理を無効化）する（`test_uses` は許可集合に入らないため波内で変更すると拒否される）。
3. **共有 fixture と指紋の確定**: `submit` で受理された単位の `tests_for = u.design_hash` と `tests_hash` を記録し、`closeWave` で波終了時の最新 `tests_hash` を取り直す（同波内の別担当が共有 fixture を更新しても次段の実装で誤検知しないため）。
4. **契約の出力**: `out/test/status.json`（`KIND.TEST_STATUS`）は `init`・`next`・`ingest`・`rework`・`answer`・`dismiss`・`config` のたびに書き出す。`claim` と `submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。
5. **差し戻し（`rework`）**: 指定された単位の `tests_for` を `null` に戻し、`rounds += 1`、`max_unit_rounds` 超過時は `needs_input` で止める。ケースは設計の契約から読むので、`rework` では変えない。理由（`causes`）は最後の `rework` のものだけを持ち、書き直しの受理が確定するまで担当に渡し（設計が変わっても、受理が波の終わりに無効になっても残す）、確定した後の設計の変更には引き継がない。固定のファイルを名指した理由が残ると、解消した後の周でもその書き換えを許すため。

## テストの設計の契約

loom の playbook は、段 `test` を段 `impl`（実装の設計を作る）より先に流す。テストの設計を、実装の設計を待たずに固定するための契約（Issue #414）。

- **書く口。** `design` が `--file` の JSON を照らし、`out/test/design.json`（`TEST_DESIGN`）と単位の文書の添付 `docs/<id>.md` を書く。照合は `testDesignProblems` の 1 か所。`--spec`（繰り返し可）を渡すと、`covers` に挙げられる id に仕様の ID（ledger の `specIdsOf`）を足す。goal の基準も残すので、振る舞い不変・再現の基準と旧い呼び出しはそのまま通る。
  - 単位とファイルの割り当て（`id`・`tests`・`covers`・`pins`・`repros`）の規則は ledger の `unitFileProblems` にあり、方式設計の照合も同じものを呼ぶ。振る舞い不変の基準には `pins` を持つ単位、再現の基準には `repros` を持つ単位が要る。
  - `repros` を求める再現の基準は、design と同じ `reproIds`（症状が起きたと確かめたもの）。確かめていない再現の基準は、`covers` に挙げられるが `repros` は持てない。
  - `test_uses` には、どの単位も持たない既存のファイルも挙げられる。どの単位の `tests` にも repo にも無いファイルは拒む。
  - `tests` の path は、repo に既にあるディレクトリと、別の `tests` の path の祖先（`a` と `a/x`）を拒む。
  - 全ての基準に受け皿の単位があるかは照らさない。
- **分け方とケース。** 単位の `partitions`・`cases` は必須（[分け方とケース](#分け方とケース)）。ケースの正本はこの契約だけにする。
- **版。** `design_hash` は単位の全ての欄（分け方とケースを含む）と文書の指紋、`version` は goal の版と全ての単位の `design_hash` から決まる。`past_tests` は、これまでの版の `tests` に出た全ての path で、verify が実装の前の写しから除く。
- **出どころは固定。** `init --design-from test|design`（既定 `design`）で決め、台帳の `design_from` に持ち、status に出す。もう一方の契約だけが在っても切り替えない。途中で切り替えると、段 `impl` の後に段 `test` へ入り直したとき、テストの単位が台帳から消えるため。
- **実装の設計への接続。** 2 つの設計の単位の id は別のものを指すので、ledger の `assignTests` がテストのファイルの path で結ぶ。どの実装の単位にも割り当てられていないテスト、契約に無いテスト、`pins`・`repros`・`test_uses` の食い違いは問題として返す。design は提出の検査と完了の判定で、implement は `init` と `next` で同じ関数を通す。

## テストの検出力（#326）

loom.md「スキル test」の、検出力を確かめるテストを実装より先に書く判断の、書く役の細部（Issue #326）。流して確かめるのは verify で、その仕組みは [verify の詳細設計](../../verify/references/design.md#テストの検出力326) が持つ。どのファイルを `tests`・`test_uses` に置くか（1 ファイル 1 役割、補助と期待の変わらない既存のテストは `test_uses`、置き場所と名前）は、test の役が書ける `inputs.paths` を決める方式設計の役の規則で、[design の詳細設計](../../design/references/design.md#テストのファイルの置き方326) が持つ。test の役も scripts も何も実行しない（`test-cli.mjs` は子プロセスを起こさず、ファイルの hash を取るだけ）。

### 書く規則（`GUIDES.tests` の手引き）

- 単位の公開の入口に具体的な入力を与え、期待値は設計のケースと基準から決め、利用者が観測できるもの（返り値・誤りの種類・読み返せる状態・外への効果）を確かめる。内部の関数や呼び出しの順・途中のデータを確かめない。振る舞いを壊す編集で落ち、内部だけを変える編集では通るテストにするため（出典 `skills/principle-test-behavior-not-implementation/SKILL.md` の 2 つの編集）。
- 今の手引きの「まだ実装が無いので、テストが落ちるのは正しい」は消す。落ちるかを確かめるのは verify で、書く役が落ちることを前提に書くと、何も確かめないテストを書いても手引きに合ってしまう。代わりに「実装の前に落ち、実装の後に振る舞いを壊す変異で落ちることを、verify が固定した argv で確かめる」と書く。
- **内部だけの変更で通る側は、この役の判断に置く**（loom.md の取り込みの表）。上の 1 つ目の規則で書き、実行では確かめない。verify の「限界」で確かめていないものとして宣言する。
- テストの argv は test に渡さない。書くファイルの path は設計が決めて `inputs.paths` で届き、どの道具の書式で書くかは repo の既存のテストと設計から読めるため。

### 契約と差し戻し

- test の契約（`out/test/status.json`）は変えない。単位ごとの `tests_hash` の `{ path, hash }` が、verify が結果を読む鍵（path）と、流したテストが提出したテストと同じことを照らす指紋（hash）を兼ねる。
- 実装の前に通ったファイル、実装の前にテストの欠陥（`defect`）で落ちていたファイル、変異が生き残った単位は、verify の出来事から retro を経て、今の `rework`（`tests_for` を戻し `rounds` を足す）で戻ってくる。差し戻しの回数は今の `max_unit_rounds` で止まる。ファイルの置き方の誤りは設計の層として design へ戻る。test の `submit` は検出力を照らさない（何も実行しないので照らせない）。

### 負例のテスト

| 置き場 | ケース | 期待 |
|---|---|---|
| `scripts/flow.test.mjs` | `test_writer` の prompt | 上の観測できる振る舞いの規則と verify が確かめる文があり、「テストが落ちるのは正しい」が無い |

### 実装で変えるもの

`workflows/test-run.js` の `GUIDES.tests` と、上のテスト。`SKILL.md` の「位置づけ」に、書いたテストの検出力は verify が確かめることを 1 行足す。

## 振る舞いの固定（#327）

loom.md「スキル test」の、振る舞いを変えない変更で今の振る舞いを固定するテストを実装より先に書く判断の細部（Issue #327）。この節を #327 の詳細設計の正本にし、design・verify・loom の design.md はこの節を指して、自分の持ち場の変更だけを書く。#326 の仕組み（固定したテストの argv、写し、`run-tests`、`before_reported`、実装の前の関門、`T1`）を使い、並行する仕組みは作らない。

### 要求（Issue #327）

- goal の基準に `kind: 'invariant'`（[goal の詳細設計](../../goal/references/design.md#受け入れ基準の種類)）があるとき、構造を変える前に、今の実装に対する特性テストを、実装と別の担当が書く。
- その特性テストが今の実装で緑であることを記録する。
- 実装の後も、同じ特性テストが緑であることを完了の条件にする。
- 型検査と lint の通過は固定に数えない（Issue のコメント）。

完了の条件：振る舞い不変の基準で特性テストが無いと implement に進めないことをテストで示す。振る舞いを変えた実装が差し戻されることを通しのテストで示す。

### 決めたこと

この節では特性テストのファイルを「固定のファイル」と呼ぶ。固定のファイルの集合を `pins` とする。

| 何を | 誰が | どこで |
|---|---|---|
| どのファイルを固定のファイルにするか（path と役割） | 方式設計の役 | 設計の契約の単位の `pins`（`tests` の部分集合） |
| 振る舞い不変の基準ごとに固定のファイルがあるか | ledger の pure | `unitFileProblems`。無ければ方式設計とテストの設計の提出を拒む |
| 何を固定するか（基準の本文が言う範囲の、利用者が観測できる今の振る舞い） | test の役 | `GUIDES.tests` と、`query` が渡す `pins`・`invariants` |
| 固定のファイルが今の実装で緑か（実装の前） | verify の scripts | `before` の表の 2 の行。固定のファイルは終了コード 0 で `ok: true` |
| 固定のファイルが実装の後も緑か | verify の scripts | `full` に足す段 `after`。固定のファイルを 1 つずつ流す |
| 固定のファイルの強さ（振る舞いを変える編集で落ちるか） | verify の実行役（変異を選ぶ）と scripts（流す） | #326 の実装の後の変異を、固定のファイルを持つ単位にも当てる。`T` が全て固定のファイルの単位で生き残れば差し戻さず loom が利用者に問い、他の単位は #326 のまま test へ差し戻す |
| 固定のファイルだけで固めた単位の変異が生き残ったときの受け入れ | 利用者 | loom の `needs_input`（下の「変異と固定のファイル」） |
| 緑の記録が今の中身のものか（同じテストか） | loom の scripts | 実装を呼ぶ前と complete の前に、`before` の行の hash を今の test の契約の hash と照らす |
| 型検査と lint を固定に数えない | 構造 | 固定は `--test` の argv の結果だけで決まり、`--check` の結果を読まない。`--test` が無ければ止まる |

役は足さない。起動数の増分は 0 体で、L1 の見積もり（loom.md「起動数への影響」の「振る舞いの固定、再現のテスト」の行）と合う。増えるのは verify の scripts の実行で、実装の前は #326 の `1 + |T|` に含まれ（固定のファイルは `T` に入る）、実装の後は `after` の `1 + |pins|` 回が増える（設計に `pins` がある run だけ）。

### 契約の変更

| ファイル | 欄 | 形と意味 |
|---|---|---|
| 設計の契約（`out/design/design.json`。`DESIGN_SCHEMA`） | `units[].pins` | `list(text)`。その単位の `tests` のうち固定のファイル。無ければ空の配列 |
| design の `ARCH_SCHEMA`（`workflows/design-run.js`） | `units[].pins` | 必須の文字列の配列 |
| design の `unitFields` | `pins` | 足す。`design_hash` と契約の写しに入り、`pins` が変われば test は古くなる |
| verify の契約（`out/verify/status.json`。`VERIFY_STATUS_SCHEMA`） | `before.pins` | `list(text)`。その `before` を流したときの設計の `pins` の和（path の順）。行の期待がどちらだったかと、`before` の新しさを決める |
| 同 | `after` | null か `{ key, readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, hash, code: int \| null, log, ok: bool \| null }] }`。`key` は流したときの `impl_key` |
| test の契約（`out/test/status.json`） | — | 変えない |

- **役割の持ち主は設計の契約の 1 か所。** 固定のファイルの path は、test の役が書ける `inputs.paths` を決める方式設計の役が、#326 の「1 つのファイルに 1 つの役割」の規則で先に割り当てる。役割も同じ所で決めれば、振る舞い不変の基準に固定のファイルがあるかを方式設計の提出のときに静的に照らせる。verify と loom は設計の契約（`KIND.DESIGN`）を読む。`--design-from test` で始めた run では、持ち主はテストの設計の契約（`KIND.TEST_DESIGN`）になる。verify の段の手はそれを読み、実装の設計は割り当てをそれに合わせる（合わない提出は拒まれる）ので、`KIND.DESIGN` を読む loom も同じ役割を見る（[テストの設計の契約](#テストの設計の契約)）。
- **`before.results` の `ok` の意味。** verify が持つ期待で決める欄のまま、期待を 2 つにする。固定のファイル（`before.pins` にある path）は `code === 0` で `ok: true`、それ以外は #326 のまま `code !== 0` で `ok: true`。どちらも `code: null` なら `ok: null`。loom の `stayedBefore`（`ok === false` を読む）は変えない。
- `before.pins` を行ごとの役割の欄にしない。`before` の新しさ（下の verify の CLI）にも同じ集合が要り、1 つの欄で両方に使えるため。設計の差し戻しで同じ中身のファイルの役割が変わっても、`before.pins` が今の設計の `pins` と違えば `before` は古く、loom が流し直しを呼ぶ。

### design の変更

**方式設計の照合に足す拒否。** 規則は ledger の `unitFileProblems` に置く。design の `archProblems` の `ctx` に `invariantIds`（台帳の `L.goal.criteria` のうち `kind === 'invariant'` の id。design の台帳は goal の契約の基準を種類つきで持つ）を足す。`submitArch` は `invariantIds` を呼ぶ側の引数（`coverIds` と同じ形の 4 つ目の名前つき引数）で受けて `archProblems` に渡し、自分では `L.goal` を読まない。呼ぶ側の design の CLI は、ledger の `invariantIds(L.goal)`（下の「共有の判定」）で台帳から導いて渡す。引数が無ければ空の配列として扱う。

| 条件 | 問題の文 |
|---|---|
| `pins` が配列でない（`ARCH_SCHEMA` の形の照合） | 既にある形の問題 |
| `pins` に自分の `tests` に無い path がある（doc の単位は `tests` を持たないので、doc の単位の `pins` も拒まれる） | `<U>: pins が tests に無い: <path>` |
| `pins` の path がどれかの単位の `test_uses` にある | `<U>: pins の <path> が <V> の test_uses にある（固定のファイルは単独で流すため test_uses に置かない）` |
| `pins` が空でない単位の `covers` に、`invariantIds` の id が 1 つも無い | `<U>: pins を持つが、振る舞い不変の基準を covers に持たない` |
| `invariantIds` の id `c` ごとに、`covers` に `c` を持ち `pins` が空でない code の単位が無い | `振る舞い不変の基準 <c> を固定するテストのファイル（pins）を持つ単位が無い` |

- 4 つ目は、固定のファイルが「実装の前に通る」ことで #326 の検出力の照合を逃れる抜け道を塞ぐ。振る舞い不変の基準に効かない単位で、変わるケースのテストを固定のファイルと名乗らせない。
- 5 つ目が「特性テストの有無」の静的な照合で、照らす所はここ 1 か所にする。loom は設計の契約の `pins` が空なら固定の照合（`pinGaps`）を素通りするので、この保証は「設計の契約を書くのは design の CLI だけ」（INV-2。書く口は持ち主の design だけにある）に依存する。拒まれた提出は今の `attempts` で方式設計の役がやり直す。loom は設計の契約が `complete` になってから test に進むので、固定のファイルの無い設計で test と implement に進む経路は無い。

**`GUIDES.arch` の変更。** #326 の 1 つ目の規則「`T` に入るのは今回の変更で期待が変わるテストだけ」を次に置き換える。
- `T` に入るのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、振る舞い不変（`kind: 'invariant'`）の基準を固定する新しいテスト（固定のファイル）だけで、1 つのファイルに 1 つの役割のテストだけを置く。固定のファイルは `pins` にも挙げる。
- 振る舞い不変の基準を `covers` に持つ単位は、その基準の範囲の今の振る舞いを固定するテストのファイルを 1 つ以上、`tests` と `pins` に置く。期待の変わらない既存のテスト（今の `test_uses` の規則）は固定のファイルの代わりにならない。既存のテストは実装と別の担当が今回書いたものでなく、固定の範囲を基準から選んでいないため。

`unitFileProblems` の照合で手引きの文を写さない（agent-work「役割と正本を構造で守る」）。

### test の変更

- **`query` の `inputs`。** `unit` に `pins`（その単位の固定のファイル）を足し、`invariants: [{ id, text }]`（`pins` が空でない単位では、goal の契約の基準のうち `kind === 'invariant'` で、その単位の `covers` にあるもの。`pins` が空の単位では空の配列。verify の e2e の `query` の `invariants` と同じ規則）を足す。test の CLI は `readContract(stateDir, KIND.GOAL)` で goal の契約を読む（INV-3 (b) の、種類の定数を読み出しの API に渡す形）。固定の範囲は基準の本文が言い（goal の詳細設計の「`invariant` に欄を置かない」）、今の `covers` の id だけでは役に届かないため。goal の契約が無いとき（loom の外で test を単独で呼んだとき）は、`invariants` を空の配列にして query を拒まない。設計の契約の `pins` は design が goal の契約を照らした後にしか書かれないので、loom の流れでは goal の契約は必ずある。
- **`GUIDES.tests` に足す規則。**
  - `inputs.unit.pins` のファイルには、`inputs.invariants` の基準の本文が言う範囲の、今の実装の振る舞いを固定するテストを書く。期待値は今の実装を読んで、今の実装が返すものにする（設計のケースから決めない）。単位の公開の入口に具体的な入力を与え、利用者が観測できるものを確かめる規則（#326）はそのまま当てる。
  - 固定のファイルは今の実装で通り、実装の後も通ることを、verify が固定した argv で確かめる。型検査と lint は固定に数えない。
  - 差し戻し（`causes`）が固定のファイルを名指さない限り、固定のファイルを書き換えない。緑の記録は実装の前にしか取れず、実装が始まった後に書き換えた固定のファイルは緑の記録を持たないので、loom が止まるため。
  - `inputs.cases` があるとき（テストの設計から始めたとき）だけ、上の規則に例外が 2 つある。どちらも既存のテストの本文と期待値は変えない。今の本文が今のケースの条件をそのまま確かめているなら、名前の ID だけを今のケースの ID に付け替える。確かめられないなら、足りない `before: pass` のケースのテストを足す（期待値は今の実装から取る）。
  - 例外を `cases` があるときに限るのは、段の `before` が実装前の写しで流し直して緑の記録を取り直すため。mode にはこの取り直しが無い。例外が無いと、ケースの ID が変わった固定のファイルは未収集の指摘を直せない。
- `submitWrite` は変えない。固定のファイルは `tests` に入るので、今の「受け持ちのテストファイルが存在しない」の照合で、書かなければ拒まれる。test の役も scripts も何も実行しない（#326 のまま）。

### verify の変更

**実装の前（`before`）。** #326 の表の 2 の行の期待を、`f` が `before.pins` にあれば終了コード 0、無ければ 0 以外にする。`before.pins` は流すときの設計の `pins` の和。

| `f` | 終了コード | `ok` | 出来事 |
|---|---|---|---|
| 固定のファイル | 0 | `true` | なし |
| 固定のファイル | 0 以外 | `false` | `test_failed`（`stage: 'before'`、`unit`・`ref: f`、本文「固定のテストが今の実装で落ちた: `<f>`」） |
| 固定のファイル | 無い | `null` | なし。`unseen` に #326 の「終了コードが無い」 |
| それ以外 | — | #326 のまま | #326 のまま |

- 出来事を `{ path, hash }` ごとに 1 回だけ残す規則（`before_reported`）はそのまま当てる。本文は役割ごとに固定の文に分け、run ごとに変わる値を含めない。retro の原因の鍵が本文の指紋で作られ、固定のファイルが赤いことと変わるケースのテストが通ったことを同じ原因と数えないため。
- `next` で `before` が待ちになる条件に「`before.pins` が今の設計の `pins` の和と違う」を足す（今は `before` が null か `before.tests_hash` が test の契約と違うとき）。
- **落ちた理由（`reasons`）は固定のファイルに出さない。** 判定の要るファイルは #326 の条件に「`before.pins` に無い」を足したもの。固定のファイルの行への判定は「判定の要らない行」として提出を拒む。固定のファイルは実装の前に通るのが期待で、赤のままでは loom が implement に進まない（下の loom）ので、実装の後に落ちた理由を問う行が無い。

**実装の後（`full`）の段 `after`。** 並びを `after → checks → e2e → mutants → repro` にする。`after` は、`mode` が `full` で、テストの argv があり、設計の `pins` が空でなく、`after` が null か `after.key` が今の `impl_key` でないときに待ちになる。テストの argv が無く設計の `pins` が空でないときは待ちにせず、`after: null` のまま `checks` へ進み、`unseen` に「テストの argv が無いので、固定のテストを実装の後に流していない」を載せる（#326 の、argv が無いときに実行をせず `unseen` に載せる形。loom の流れでは `invariant_without_test` で先に止まるので、verify を単独で呼んだときだけ当たる）。scripts だけが `run-tests` で流す（pending の `step: 'after'`）。写し・番号・指紋の照合・記録を最後に 1 回は #326 の `run-tests` のまま。

| 順 | 写しの状態 | 読むこと |
|---|---|---|
| 1 | `T` を全て除く | 比べる元。0 以外か終了コードが無ければ `after.readable: false` で終わる |
| 2 | 固定のファイル `f` だけを戻す（`f` ごとに、path の順） | 0 なら `ok: true`。0 以外なら `ok: false` と出来事 `verify_failed`（`stage: 'after'`、`unit` は `f` を `tests` に持つ単位、`ref: f`、本文「固定のテストが実装の後に落ちた: `<f>`」）。終了コードが無ければ `ok: null` で `unseen` |

- **`ok: false` が 1 件でもあれば `checks` 以降を流さず `complete` する**（`checks` が落ちたら `e2e` へ進まない今の形と同じ）。`T1` も同じ理由で落ち、`unit` の無い `check_failed` を残すと、retro がそれを `human`（「どの単位のものか決まらない」。`retro-core.mjs` の戻す先の決め方）に回し、loom の `apply_routes` が `L.human` に積んで、`decide` の 2（`openHuman`）が rework より先に `needs_input` を返すため。
- `readable: false` と `ok: null` は止めずに `checks` へ進む。実装の後には `T1`（固定のファイルを含む全てのテスト）という別の緑の証拠があり、`T1` が落ちれば #326 の経路で止まるため。実装の前に止めるのは、そのとき他に緑の証拠が無いため（下の loom）。
- 出来事の種類は retro の閉集合に既にある `verify_failed` を使う。retro は `test_failed` だけを `test: true` で取り込むので、`verify_failed` は層 `実装` で、`unit` があれば `unit_impl` に戻る。`stage` を `'before'` にしない（loom の関門の鍵 `beforeEventIds` が `stage === 'before'` で集めるため）。
- `after` の結果は `mutants` と同じく `impl_key` で古くなり、実装が変われば流し直す。流した中身が test の契約の固定のファイルと同じことは、#326 の `run-tests` の流す前と後の照合（テストのファイルの hash と test の契約、`impl_key` と pending の鍵）が保つ。

**変異（`mutants`）と固定のファイル。** #326 の変異を、固定のファイルも単位の `T` に入ったまま当てる。Issue の完了の条件（特性テストが無いと implement に進めない、振る舞いを変えた実装が差し戻される）は固定のファイルの強さを含まないので、強さについて要るのは、弱さを見つけたときに黙って complete しないことだけにする。
- **`T` が全て固定のファイルの単位で、変異が生き残ったとき。** verify は `verdict: 'survived'` のまま記録し（verdict の閉集合は増やさない）、出来事を残さない。差し戻しても、書き直した固定のファイルは緑の記録を持たず `pin_not_green` で止まるだけで、流れの中で直らないため。出来事を残すと、retro が後の関門で取り込んで `unit_test` へ戻すので残さない。loom が `needs_input` で止め、利用者に返す（下の loom の表）。項目の本文には、単位と、生き残った変異（`path`・`why`）を載せる。利用者が受け入れるなら dismiss（今の `answered` は answer も同じく読む）で `complete` へ進み、受け入れないなら新しい stateDir でやり直す。
- **承認で進めることと `pin_not_green` の理由との関係。** この形では、固定のファイルは実装の前と後の両方で緑の記録を持っている。利用者が判断するのは、その上の変異という追加の証拠だけなので、承認で進めても、振る舞い不変を確かめないまま complete にはならない（`pin_not_green` を承認で進めない理由とは、確かめたものが違う）。
- **`T` に変わるケースのテストも持つ単位。** #326 のまま `survived` と出来事 `test_failed` を残して `unit_test` へ差し戻す。test の役は固定のファイルを書き換えず、変わるケースのテストを強める。
- **変異の選び方。** 固定のファイルを持つ単位では、実行役は `invariants`（その単位の `covers` にある振る舞い不変の基準の本文）の範囲の、観測できる振る舞いを壊す最小の編集を選ぶ（#326 の「設計のケースの観測できる振る舞いを壊す編集」に足す）。e2e の `query` の `inputs.tests.units[]`（#326 の変異を当てる単位の一覧）の各単位に `invariants: [{ id, text }]` を足して渡す。`inputs.design.units` には足さない（設計の契約の写しで、goal の値を混ぜない）。固定のファイルを持たない単位は空の配列。verify も goal の契約を `readContract(stateDir, KIND.GOAL)` で読み、無ければ全ての単位で空の配列にして query を拒まない。
- **固定のファイルを持つ単位は変異を 1 件以上要る。** テストの argv があるとき、`T` に固定のファイルを持つ単位の変異が 0 件の提出は拒む（argv が無ければ #326 のとおり `mutants` は空で、この照合はしない）。固定のファイルを持つ単位には実装の前から観測できる振る舞いがあり、当てる先がある。0 件を受けると、変異の証拠も問いも無いまま complete に届く。拒み続ければ #326 の `MAX_ATTEMPTS` で verify が止まり、loom が上へ返す。

**足さない案との比較。** `after` は、L4 が #326 の仕組みに足す唯一の段。足さない案は、実装の後の緑を `T1` だけで確かめる形で、`T1` は argv 全体の 1 回の実行なので出来事に `unit` を持てない。retro はそれを `human` に回すので、振る舞いを変えた実装は実装の層へ差し戻されず利用者に返り、どの固定のファイルが落ちたかも契約に残らない。足す案は #326 の `run-tests` の表を同じ形でもう 1 つ使うだけで、役は 0 体、流す回数は `1 + |pins|`。「実装の後も緑」がファイルと hash つきで verify の契約に残る。

### loom の変更

| 置き場（`decide`） | 条件 | 結果 |
|---|---|---|
| 6（review）の後・7 の前（goal の契約が照合済みになった直後） | mode が `create` か `update`、goal の契約に `kind === 'invariant'` の基準があり、`L.test` が無い | `blocked`（`cause: 'invariant_without_test'`、理由「振る舞い不変の基準（`<id>`…）があるのにテストの argv が無い。`--test` つきの新しい stateDir でやり直す」） |
| 10.5 の新しさ（実装の前だけ。#326 のまま implement の status が無い間） | 今の `fresh`（`before.tests_hash` が test の契約の和と等しい）に、`before.pins` が設計の契約の全ての単位の `pins` の和（path の順）と等しいことを足す | 等しくなければ verify（`mode: 'before'`）を呼ぶ。設計の差し戻しで同じ中身のファイルの役割だけが変わったときも、実装の前なら流し直して新しい期待で読む。実装の後は、固定のファイルがある run でも `before` を流し直さない（verify の「一度だけ」） |
| 10.5 の後・11 の前（実装の前と後の両方で毎回照らす） | 下の `pinGaps` が空でない | `blocked`（`cause: 'pin_not_green'`、理由は path ごとに 1 行） |
| 12 の `vFullDone` | `checks.key`・`e2e.key` に加えて `after.key` が null でないことも済みに数える | `after` が落ちて `checks` を流さずに `complete` した verify を、full が済んだと読む（読まないと loom が verify full を呼び続ける）。正本は loom の詳細設計の「実装の後の verify」 |
| `verifyHasFailure` | `after.key === impl_key` で `after.results` に `ok: false` がある。`mutants.results` の `survived` のうち、単位の `T` が全て設計の `pins` にあるものは数えない | 前者は落ちた（今の `verify` の関門で retro を呼ぶ）。後者は下の行 |
| 12 の verify の関門の後・13 の前 | `mutants.key === impl_key` で、`T` が全て設計の `pins` にある単位の `survived` があり、その項目 `mutants:<unit>:<mutants.key>` が `answered` でない | `{ action: 'pin_mutants_halt', items }` を返し、CLI が `L.human` に積む（今の `baseline_goal_halt` と同じ形）。`decide` の 2 が `needs_input` を返す。項目は `baseline_goal_halt` に倣い、単位ごとに `{ id: 'mutants:<unit>:<mutants.key>', reason, text }` にする。`reason` は固定の文「固定のテストだけの単位で変異が生き残った。受け入れるなら dismiss、受け入れないなら新しい stateDir でやり直す」、`text` は「単位 <unit>: 」の後に、生き残った変異ごとの「<path>（<why>）」を `; ` でつないだもの（`<path>` は変異の提出の repo からの相対 path、`<why>` は提出の文のまま。逆引用符は付けない）。変異が 1 件なら「単位 U1: src/app.mjs（戻り値を変える）」、2 件なら「単位 U1: src/app.mjs（戻り値を変える）; src/app.mjs（効果を抜く）」。`buildStatus` は今のまま `${reason}: ${text}` で出す |
| `passedBefore`（開示） | `stayedBefore` の path のうち、設計の `pins` に無いものだけ | 固定のファイルを「実装の前に落ちなかったまま進んだ」と開示しない（固定のファイルは赤のまま進まない） |

**`pinGaps(snap)`。** 設計の契約の全ての単位の `pins` の和の path `p` ごとに、次の表を上から見て最初に当たる行の `{ path: p, why }` を返す。どれにも当たらない `p` は返さない。照らすのは静的な値だけ。

| 当たること | `why`（固定の文） |
|---|---|
| verify の `before` が無いか、`p` が `before.pins` に無い | 実装の前に固定のテストとして流していない |
| `before.readable` が偽 | 実装の前の結果を読めない |
| `p` の行の `ok` が `null` | 実装の前の実行に終了コードが無い |
| `p` の行の `ok` が `false` で、`hash` が今の test の契約の `p` の hash と同じ | 今の実装で落ちた |
| `p` の行が無いか、`hash` が今の test の契約の `p` の hash と違う | 緑の記録の後に中身が変わった |

理由の行は「固定のテストに今の中身の緑の記録が無い: `<p>`（`<why>`）」で、最後に「新しい stateDir でやり直す」の 1 行を足す。

- **止める位置。** 10.5 の関門（`before` の新しさと、新しい出来事があれば retro）を先に通すので、固定のファイルが赤くて新しい出来事があれば、まず #326 のとおり retro が `unit_test` などへ戻す。同じ中身のまま赤い、出来事の無い（終了コードが無い・読めない）、実装が始まった後に中身が変わった（`before` を流し直さないので記録が無い）、のどれかなら、10.5 の後で止まる。#326 では同じ中身のまま通ったファイル・読めない実行は開示して implement へ進むが、固定のファイルではどれも「緑の記録が無い」なので進まない。
- **実装の後も同じ照合を当てる。** verify は実装が始まった後に `before` を流し直さない。実装の後に test の差し戻しで固定のファイルが書き換わると、`T1` と `after` は新しい中身で緑でも、それが実装の前の実装で緑だった記録は無いので、この照合で止める。#326 の「実装の後に書き直したテストは `unseen` に載せて進む」は固定のファイルには当てない。
- **`blocked` にする理由。** どの回答も、今の中身の固定のファイルの、実装の前の緑の記録を作れない（実装の前の repo は実装の後には残らない）。止めずに利用者の承認で進める口を作ると、振る舞い不変を確かめないまま `complete` になり、Issue の完了の条件に反する。回復の手は新しい stateDir でやり直すことだけで、#326 の `verify_without_test` と同じ文を理由に書く。`ok: null`・`readable: false` は、環境を直しても `before` の新しさ（`tests_hash` と `pins`）が変わらないので流し直されず、実装の後に書き換えた固定のファイルは、repo で元に戻しても test の契約の hash が戻らないため。止まりは状態から毎回決まり、台帳に止まりの印を持たない（今の `decide` の形）。
- **`invariant_without_test` を 7 の前に置く理由。** `pinGaps` だけでも `--test` の無い run は 10.5 の後で止まるので、この行は正しさのためでなく費用のため。goal の契約が照合済みになった時点で、design・audit・test の起動の前に止める。照らすのは argv の有無で、`pinGaps` の照合とは別の値。review は実装しないので照らさない。
- **create。** mode で分けない。create でも #326 の実装の前の実行があり、固定のファイルは今の repo（新しく作るファイルの外の、今ある振る舞い）で緑になれば進む。固定するものが今の repo に無ければ赤のまま出来事を残し、retro の probe が層を決める（多くは目標の層で利用者に返る）。

### 共有の判定（ledger の pure）

#327 の判定のうち、複数のスキルが同じ答えを要るものは、ledger の公開 API の pure の関数 3 つに置く。同じ照合を 2 つのスキルに書かないため（下の「却下した案」の「同じテストか」の行）。`goalVerified`・`CRITERION_KINDS` と同じ類で、実体は `ledger/scripts/api.mjs`、名前は `SURFACE.pure` に足し、意味は `ledger/references/api.md` の pure の表に書く。どれも引数だけを読み、ファイルも台帳も読まず、投げない。

| 名前 | 引数 | 返り値 | 置き換えるもの |
|---|---|---|---|
| `pinSets(units)` | 設計の契約の `units`。各単位の `id`・`tests`・`pins`・`test_uses` を読む。無い配列の欄は空、`units` が null か undefined なら空の配列と読む | `{ pins, pin_only }`。`pins` は全ての単位の `pins` の和（重複を除き、文字列の既定の順）。`pin_only` は、単位の `T`（自分の `tests` から、どれかの単位の `test_uses` にあるものを除いたもの）が空でなく全て `pins` にある単位の `id`（文字列の既定の順） | loom-core の `pinsUnion`・`pinOnlyUnits`（`snap.design` の `units` を渡す）、verify-core の `pinsOf`・`pinOnlyUnit`（`L.units` を渡す） |
| `invariantIds(goal)` | goal の契約か null | `kind === 'invariant'` の基準の `id`（`criteria` の順）。goal が null なら空の配列 | design-core の `invariantIdsOf`（design-cli が `invariantIds(L.goal)` を渡す）、loom-core の 6.5 の式 |
| `unitInvariants(goal, unit)` | goal の契約か null と、設計の契約の単位（`pins`・`covers` を読む） | `[{ id, text }]`。goal が null か `unit.pins` が空なら空の配列。それ以外は `kind === 'invariant'` で `id` が `unit.covers` にある基準を、`criteria` の順に `id` と `text` だけで | test-cli の `query` の `invariants`、verify-cli の e2e の `query` の `invariantsOf` |

- **`T` の正本は設計の契約。** `pin_only` は設計の `units[].tests`・`test_uses` から作る。どのファイルが単位のテストかは方式設計が割り当て、test の契約の `tests_hash` は割り当てられたファイルの指紋を記録するだけで所属を決めないため。loom は設計の契約を読み、verify の `L.units` も設計の契約の写しなので、両方が同じ入力を渡せる。2 つの元は test の契約が設計の割り当てどおりの間は同じ答えになるが、`before` の新しさの照合（`before.pins` と `pins`）と生き残りの扱い（出来事か `needs_input` か）が別の集合で決まらないよう、1 つに決める。verify の `switchedTests`（test の契約の `tests_hash` から `{ unit, path, hash }` を作る）は、hash の要る `before`・`after`・変異の流し方に残し、所属の判定には使わない。
- **外側の条件も関数に入れる。** 「`invariants` は `pins` を持つ単位だけで空でない」は test と verify が同じに要る規則なので、`goal && pins.length ? … : []` も `unitInvariants` が持つ。呼ぶ側は goal の契約を `readContract(stateDir, KIND.GOAL)` で読み（無ければ null）、そのまま渡す。
- **verify の比べる元。** `runBefore` と `runAfter` の前半（`T` を全て除いた写しを流し、0 以外なら `why` を返す）は、verify-cli の中の 1 つの関数にまとめ、両方がそれを呼ぶ。verify の中だけのことで、ledger には置かない。
- **テスト。** `ledger/scripts/surface.test.mjs` の `EXPECTED.pure` に 3 つの名前を足し、各関数の返り値を上の表のとおりに照らすケースを足す。
  - `pinSets`：`pins` の重複を除くことと順、`test_uses` にあるファイルを `T` から除くこと、`T` が空の単位と `T` の一部だけが `pins` の単位は `pin_only` に入らないこと、`units` が null。
  - `invariantIds`：goal が null、`invariant` 以外の種類を除くこと。
  - `unitInvariants`：goal が null、`pins` が空、`covers` に無い基準を除くこと、`id`・`text` 以外の欄を持たないこと。
  - 置き換えた側（design・test・verify・loom）は、今の振る舞いのまま既存のケースが通ることで確かめる。design の `core.test.mjs` の注記の `invariantIdsOf(L)` は `invariantIds(L.goal)` に読み替える。

### 拒否と停止の一覧

| どこで | 条件 | 結果 |
|---|---|---|
| design の `submit`（方式設計） | `unitFileProblems` の上の拒否 | 提出を拒み `attempts` を増やす |
| test の `submit` | 固定のファイルを書かない | 今の「受け持ちのテストファイルが存在しない」で拒む |
| verify の `submit`（e2e の `reasons`） | 固定のファイルの行への判定 | 提出を拒む |
| verify の `submit`（e2e の `mutants`） | `T` に固定のファイルを持つ単位の変異が 0 件 | 提出を拒む |
| loom の `next` | goal に振る舞い不変の基準があり `--test` が無い（create・update） | `blocked`（`invariant_without_test`） |
| loom の `next` | `pinGaps` が空でない | `blocked`（`pin_not_green`） |
| loom の `next` | `T` が全て固定のファイルの単位で変異が生き残り、受け入れの回答が無い | `needs_input`（項目 `mutants:<unit>:<key>`） |
| verify の `next` | `after` に `ok: false` | `checks` 以降を流さず `complete`。loom が `verify` の関門で retro を呼ぶ |

### 限界

この節の仕組みで確かめないものは次で、ここ 1 か所で宣言する。
- **固定のファイルの強さ。** 固定のファイルは実装の前に通るのが期待なので、argv に拾われないファイルや何も確かめないファイルも実装の前には緑に見える。強さは実装の後の変異で初めて確かめる。`T` が固定のファイルだけの単位では、変異が生き残れば直さず `needs_input` で利用者に上がる（受け入れれば complete）。`T` に変わるケースのテストと固定のファイルの両方を持つ単位（混ざった単位）では、固定のファイル自体の強さは確かめない。変異は単位ごとに判定するので、変わるケースのテストが変異を落とせば `killed` になり、何も確かめない固定のファイルでも complete に届く。混ざった単位の振る舞いは、変わるケースのテストの変異で確かめる。Issue の完了の条件は固定のファイルの強さを含まないので、この穴は受け入れる。変異の強さ（選んだ変異が固定の範囲を覆うか）は実行役の判断で、静的に照らさない。
- **何を固定したか。** 固定の範囲が基準の本文の範囲を覆うかは test の役の判断で、静的に照らさない。
- **戻す先の単位。** `after` の出来事の `unit` は固定のファイルを `tests` に持つ単位で、振る舞いを変えた原因が別の単位の実装なら、その単位の実装の差し戻しでは直らない。probe が層を `設計` へ上げるか、同じ原因の鍵で 2 回落ちた後の前提の確かめで上へ上がり、test・implement の `max_unit_rounds` と loom の周の上限で止まる。
- **読む単位はファイル。** 1 つの固定のファイルの中の一部のテストだけが落ちても、ファイルとして赤になる（#326 の限界と同じ）。
- **一時の誤りでのやり直し。** 実装の前の時間切れなど、やり直せば直る環境の誤りで固定のファイルが `ok: null` になっても、`pin_not_green` で止まり、新しい stateDir で goal からやり直す（design・test の起動を払い直す）。
- **実装の後の緑の証拠。** `after` を読めない（比べる元が落ちる・終了コードが無い）ときは、`T1` の全体の緑だけを証拠にし、`unseen` で開示する。

### テストのケース

テストは実装より先に、実装と別の担当が書く。偽のテストの道具と偽の役は #326 と同じもの（写しの中のファイルの有無と中身で終了コードを決める `node` の道具）を使う。

**design（`design/scripts/core.test.mjs` の `submitArch`、`design/scripts/flow.test.mjs`）。**

| ケース | 期待 |
|---|---|
| 振る舞い不変の基準 AC1 を `covers` に持つ U1 が `pins: [p]`、`p` が U1 の `tests` にある | 受ける。設計の契約の U1 に `pins: [p]` |
| AC1 を `covers` に持つ単位がどれも `pins` が空 | 拒む（「振る舞い不変の基準 AC1 を固定するテストのファイル（pins）を持つ単位が無い」） |
| AC1 を U1（`pins` が空）と U2（`pins: [p]`）が `covers` に持つ | 受ける |
| `pins` に自分の `tests` に無い path | 拒む |
| `pins` の path が別の単位の `test_uses` にある | 拒む |
| 振る舞い不変の基準を `covers` に持たない単位の `pins` が空でない（基準は AC1（`invariant`）と AC2（`none`）。U2 の `covers` を `['AC2']` だけにして `pins` を置き、AC1 は U1 が受ける） | 拒む |
| 振る舞い不変の基準が無く、全ての `pins` が空 | 受ける（#326 までと同じ） |
| `units[].pins` が無い提出 | 形の照合で拒む |
| 同じ単位で `pins` だけを変える | `design_hash` が変わる |
| `architect` の prompt | 上の `GUIDES.arch` の 2 つの文があり、置き換えた前の 1 つ目の規則の文が無い |
| 偽の architect が 1 回目は全ての単位を `pins: []` で、2 回目は AC1 を受ける単位に `pins` を置いて出す（flow。欄の欠けは上の「`units[].pins` が無い提出」の行が受け持つ） | 1 回目が `rejected_output` で `attempts` が増え、2 回目で受け、`complete` |

**test（`test/scripts/flow.test.mjs`）。**

| ケース | 期待 |
|---|---|
| `pins` を持つ単位の `query` | `inputs.unit.pins` が設計のとおり、`inputs.invariants` がその単位の `covers` にある振る舞い不変の基準の id と本文だけ |
| `pins` が空の単位の `query` | `inputs.unit.pins` と `inputs.invariants` が空の配列 |
| goal の契約が無いときの `query` | 拒まず、`inputs.invariants` が空の配列 |
| `test_writer` の prompt | 上の `GUIDES.tests` の 3 つの文がある |
| 固定のファイルを書かずに `submit` | 拒む（受け持ちのテストファイルが存在しない） |

**verify（`verify/scripts/flow.test.mjs`）。**

| ケース | 期待 |
|---|---|
| 固定のファイル `p` だけを置いて 0 | `ok: true`、出来事なし、`before.pins` に `p` |
| 固定のファイル `p` だけを置いて 0 以外 | `ok: false`、出来事 `test_failed`（`stage: 'before'`、`unit`・`ref: p`、本文「固定のテストが今の実装で落ちた: `p`」） |
| 同じ中身の `p` が 2 回の `before` で赤 | 出来事は 1 件 |
| `p` が signal で終わる | `ok: null`、出来事なし、`unseen` |
| 同じ run の変わるケースのテスト `f` が 0 以外 | `ok: true`（#326 のまま） |
| `before` の後に設計の `pins` だけが変わる（テストのファイルは同じ） | 次の `next` が `step: 'before'` を返す |
| e2e の `reasons` に固定のファイルの行への判定がある | 提出を拒む |
| e2e の `reasons` に固定のファイルの行が無い（変わるケースのファイルの判定はある） | 受ける |
| `full` で、`pins` があり `after` が null | `next` が `step: 'after'` を返し、`checks` より先 |
| `after` で `p` が 0 | `ok: true`、続けて `step: 'checks'` |
| `after` で `p` が 0 以外 | `ok: false`、出来事 `verify_failed`（`stage: 'after'`、`unit` は `p` を持つ単位、`ref: p`）、`checks` を流さず `complete`、`checks.key` が null |
| `after` の比べる元が 0 以外 | `after.readable: false`、`unseen`、`checks` へ進む |
| `after` で `p` が signal で終わる | `ok: null`、`unseen`、`checks` へ進む |
| `pins` が空の設計で `full` | `step: 'after'` を返さず、`after: null`（#326 と同じ並び） |
| テストの argv が無い台帳で `full` | `step: 'after'` を返さず、`checks` へ進む（#326 の順）。`after: null`、`unseen` に「テストの argv が無いので、固定のテストを実装の後に流していない」 |
| `after` の後に実装のファイルが変わる | 次の `next` が `step: 'after'` をもう一度返す |
| `after` を流している間に実装のファイルが変わる | 記録せず pending を捨て、次の `next` から回復する（#326 の `run-tests` と同じ） |
| `T` が固定のファイルだけの単位で、変異が生き残る | `verdict: 'survived'`、出来事を残さない |
| `T` に変わるケースのテストと固定のファイルを持つ単位で、変異が生き残る | `verdict: 'survived'`、出来事 `test_failed`（#326 のまま） |
| `T` が固定のファイルだけの単位で、変異が落ちる | `killed`（#326 のまま） |
| `T` に固定のファイルを持つ単位の変異が 0 件の e2e の提出 | 拒む |
| `T` に固定のファイルを持たない単位の変異が 0 件 | 受け、`unseen`（#326 のまま） |
| e2e の `query` の、固定のファイルを持つ単位 | `inputs.tests.units[]` のその単位の `invariants` が、その単位の振る舞い不変の基準の id と本文。固定のファイルを持たない単位は空の配列 |
| goal の契約が無い台帳で e2e の `query` | 拒まず、全ての単位の `invariants` が空の配列 |

**ledger（`ledger/scripts/contracts.test.mjs`）。** 設計の契約の `units[].pins` の欠けと配列でない値、verify の契約の `before.pins` の欠け、`after` の `key` の欠け・`results[].ok` の型の誤りを読み出しが拒む。正しい形は受ける。

**loom（`tests/loom-router.test.mjs`）。**

| 子の契約の状態 | 期待 |
|---|---|
| update、goal に振る舞い不変の基準、`--test` が無い、goal が照合済み | `blocked`（`invariant_without_test`）。design を呼ばない |
| create で同上 | 同上 |
| review で同上 | 止まらず、review の並びを進む |
| 振る舞い不変の基準が無く、`--test` が無い | #326 までと同じ（implement を呼ぶ） |
| 設計の `pins` が `[p]`、`before.pins` が `[p]`、`p` の行が `ok: true` で hash が今の test の契約と同じ | implement を呼ぶ |
| 同上で `p` の行が `ok: false`、`stage: 'before'` の新しい出来事 | retro（`gate: 'verify:before'`） |
| retro の後、`p` が同じ中身のまま `ok: false`（新しい出来事が無い） | `blocked`（`pin_not_green`、「今の実装で落ちた」）。implement を呼ばず、`p` を「実装の前に落ちなかったまま進んだ」と開示しない |
| `p` の行が `ok: null` | `blocked`（「実装の前の実行に終了コードが無い」）。retro を呼ばない |
| `before.readable: false` で設計に `pins` がある | `blocked`（「実装の前の結果を読めない」） |
| 実装の前で、`before.pins` が設計の `pins` と違う | verify（`mode: 'before'`）を呼ぶ |
| 実装の後、test の契約の `p` の hash が `before` の `p` の行の hash と違う | `blocked`（「緑の記録の後に中身が変わった」）。`before` を呼ばず、complete しない |
| 実装の後、固定のファイルがある run で、変わるケースのテストが test の差し戻しで書き直される | `before` を呼ばない（#326 のまま。そのテストは verify の `unseen` に載る） |
| 実装の後、設計の `pins` に `before.pins` に無い path がある | `blocked`（「実装の前に固定のテストとして流していない」） |
| 変わるケースのテスト `f` が同じ中身のまま `ok: false` で retro を経ており、固定のファイルは緑 | implement を呼び、`f` を開示する（#326 のまま） |
| verify の `after` に `ok: false`（`after.key` が今の `impl_key`）、`checks.key`・`e2e.key` が null、verify が `complete` | verify full を呼び直さず、retro（`gate: 'verify'`）を呼ぶ |
| 固定のファイルが緑、`after` が全て `ok: true`、`checks.passed: true`、他に落ちたものが無い | `complete` |
| 同上で、`T` が固定のファイルだけの単位の `mutants.results` に `survived` | retro を呼ばず `needs_input`（項目 `mutants:<unit>:<key>`、本文に `path`・`why`） |
| 同上で、その項目を dismiss した後 | `complete` |
| 同上で、その項目を answer した後 | `complete`（今の `answered` は answer も dismiss と同じく受け入れとして読む） |
| 同上の `needs_input` の status | 項目の `reason` が上の固定の文、`text` に単位と変異の `path`・`why` |
| 同上の後に実装が変わり（`mutants.key` が変わる）、また生き残る | 新しい項目で `needs_input` |
| `T` に変わるケースのテストも持つ単位の `survived` | retro（`gate: 'verify'`）。`needs_input` の項目を作らない |

**通しのテスト（`tests/loom-verify.test.mjs`）。** Issue の完了の条件を示す。#326 の通しのテストと同じ形で、goal（AC1 が `kind: 'invariant'`）と design の契約は fixture で置き（design の契約の単位に `pins`）、implement は実装のファイルと implement の status を置いて代える。偽のテストの道具と偽の役（test_writer・runner・probe）で、loom の `next` から本物の test・verify・retro・loom の CLI を通す。偽の probe は層を上げない答え（層 `実装` のまま）を返し、retro は出来事の種類で戻す先を決める（`test_failed` は `test: true` なので `unit_test`、`unit` つきの `verify_failed` は `unit_impl`）。流れは 1(a)、1(c)、1(d)→2、3、4 の 5 つで、それぞれ別の stateDir。1(d) は 1(c) と別の stateDir で同じ手順を (c) の rework まで進め、そこで書き直す。2 は 1(d) と同じ stateDir の続き。`verify` の関門の差し戻しは各流れで多くて 1 回なので、既定の `max_cycles: 2` の `cycles#` の保留には当たらない。
1. **特性テストが無いと implement に進めない。**
   - (a) `--test` 無しの update：goal の後に `blocked`（`invariant_without_test`）で、design・implement の status が無い。
   - (b) 固定のファイルが無い設計を拒むことは、本物の design の CLI を通す design の flow のテスト（上の design の表の最後の行）で示す。今の `tests/loom-verify.test.mjs` は design の契約を fixture で置き、design の CLI を駆動しないため。
   - (c) test_writer が今の実装で落ちる固定のファイルを書く。loom が verify の `before` を呼び、`ok: false` と出来事が残り、retro（`gate: 'verify:before'`）を呼ぶ。`test_failed` の出来事なので retro が `unit_test` に戻し、test の rework が返る。test_writer が同じ中身のままにすると、loom は `blocked`（`pin_not_green`）で、implement を呼ばない。
   - (d) (c) と同じ手順で test の rework が返った所（別の stateDir）で、test_writer が今の実装で通る中身に書き直すと、`before` がもう一度流れて `ok: true` になり、loom が implement を呼ぶ。
2. **振る舞いを変えた実装が差し戻される。** 1 の (d) の続きで、固定のファイルの確かめる振る舞いを変える実装のファイルと implement の status を置く。loom が verify の `full` を呼び、`after` で `ok: false`、出来事 `verify_failed`（`unit` は固定のファイルを持つ単位）が残り、`checks` は流れない。loom が retro（`gate: 'verify'`）を呼び、`routes.json` がその単位の `unit_impl` になり、`human` が無く、loom が implement の rework を返して complete しない。続けて振る舞いを戻した実装のファイルと implement の status を置くと、`after` が緑になり、`checks`（`T1`）を経て loom が `complete` に進む。
3. **固定のファイルだけの単位で変異が生き残ると、利用者に問う。** 2 と別の stateDir で、単位の `T` を固定のファイルだけにする（純粋な作り直し）。固定のファイルが実装の前に緑のまま実装へ進み、`after`・`checks` が緑で、偽の runner が生き残る変異を出す。verify は出来事を残さず、loom は retro を呼ばずに `needs_input`（項目 `mutants:<unit>:<key>`、本文に変異の `path`・`why`）で止まる。項目を dismiss すると `complete` に進む。
4. **実装の後に固定のファイルを書き換える。** 3 と別の stateDir で、単位の `T` に変わるケースのテストと固定のファイルの両方を置き、固定のファイルが実装の前に緑のまま実装へ進み、偽の runner が生き残る変異を出す（`survived`）。loom が retro（`gate: 'verify'`）を呼び、`test_failed` の出来事なので retro が `unit_test` に戻し、test の rework が返る。test_writer が固定のファイルを書き換えると、loom は `before` を呼ばず、`blocked`（`pin_not_green`、「緑の記録の後に中身が変わった」）で、complete しない。

**契約の変更が波及する既存のテスト。** `DESIGN_SCHEMA` の `units[].pins`、`ARCH_SCHEMA` の必須の `pins`、`VERIFY_STATUS_SCHEMA` の `before.pins` と `after` を足すと、設計の契約・方式設計の結果・verify の status を手で組む既存のテストの fixture は読み出しか形の照合で拒まれる。`unitFields` に `pins` が入るので、全ての単位の `design_hash` も変わる。次の fixture と偽の役の結果に `pins`（空の配列）・`before.pins`・`after: null` を足し、`design_hash` を手で書いた所は計算し直す。後方互換は書かない（agent-work）。`mutants.results[].verdict` の閉集合と loom の契約（`LOOM_STATUS_SCHEMA`）は変えず、固定のファイルだけの単位の生き残りは loom の台帳の `human` の項目（既にある形）で返すので、それらを組む fixture は直さない。
- design：`scripts/test-harness.mjs`・`core.test.mjs`・`flow.test.mjs`
- test：`scripts/test-harness.mjs`・`flow.test.mjs`
- implement：`scripts/test-harness.mjs`・`flow.test.mjs`
- verify：`scripts/test-harness.mjs`・`flow.test.mjs`
- ledger：`scripts/contracts.test.mjs`
- loom：`tests/loom-router.test.mjs`・`tests/loom-verify.test.mjs`、他の `tests/loom-*.test.mjs` と retro・audit のテストのうち設計の契約か verify の status を組むもの（実装の段で `grep -rln "test_uses\|mutants:" plugins/loom tests` で数え直す）

**#327 の完了の条件。** 次の全てで判定する。
1. 上の「テストのケース」の表と通しのテストが全て通る。
2. 上の波及する既存のテストを直したものが通る。
3. `tests/loom-inv.test.mjs`（INV-1〜INV-3。test が goal の契約を読むことを含む）と `tests/loom-copies.test.mjs` が通る。

### 変えるファイル

| スキル | ファイル | 変えること |
|---|---|---|
| ledger | `scripts/contracts.mjs`、`references/api.md`（「登録する種類」の `DESIGN`・`VERIFY_STATUS`） | `DESIGN_SCHEMA` の `units[].pins`、`VERIFY_STATUS_SCHEMA` の `before.pins`・`after` |
| ledger | `scripts/api.mjs`、`references/api.md`（pure の表） | pure の `pinSets`・`invariantIds`・`unitInvariants` と `SURFACE.pure` の名前（上の「共有の判定」） |
| design | `workflows/design-run.js` | `ARCH_SCHEMA` の `pins`、`GUIDES.arch`（拒否は ledger の `unitFileProblems`） |
| design | `scripts/design-core.mjs`・`design-cli.mjs` | `unitFields` の `pins`、`submitArch` の `ctx.invariantIds`（design-cli は ledger の `invariantIds(L.goal)` で導く。`invariantIdsOf` は持たない） |
| test | `workflows/test-run.js` | `GUIDES.tests` の 3 つの文 |
| test | `scripts/test-core.mjs` | `syncDesign` で設計の契約の単位の `pins` を台帳に写す（`query` は test の台帳を読むので、写さないと `pins` も `invariants` も空になる） |
| test | `scripts/test-cli.mjs` | `query` の `unit.pins` と `invariants`（goal の契約を読み、ledger の `unitInvariants` で作る） |
| verify | `workflows/verify-run.js` | `GUIDES.e2e` の、固定のファイルに `reasons` を出さない文と、固定のファイルを持つ単位の変異の選び方（`invariants` の範囲） |
| verify | `scripts/verify-core.mjs`・`verify-cli.mjs` | `syncDesignInfo` の `pins`、`before` の役割ごとの期待と出来事の本文、`before.pins` と `before` の新しさ、`reasons` の判定の要る行、段 `after`（`decide` の順・`run-tests` の pending・記録・出来事・落ちたら `checks` を流さない）、`T` が全て固定のファイルの単位の `survived` で出来事を残さないこと、e2e の `query` の `invariants`、固定のファイルを持つ単位の変異 0 件の拒否。固定のファイルの和と `T` が全て固定のファイルの単位は ledger の `pinSets(L.units)`、`invariants` は `unitInvariants` で作り、`pinsOf`・`pinOnlyUnit` は持たない。`runBefore`・`runAfter` の比べる元を 1 つの関数にする |
| loom | `scripts/loom-core.mjs` | `invariant_without_test`、10.5 の `fresh` に `before.pins` と設計の `pins` の和の照合、`pinGaps` と `pin_not_green`、`vFullDone` の `after.key`、`verifyHasFailure` の `after` と、`T` が全て固定のファイルの単位の `survived` を数えないこと、`pin_mutants_halt`、`passedBefore` の除外。固定のファイルの和と `T` が全て固定のファイルの単位は ledger の `pinSets`、6.5 は `invariantIds` で作り、`pinsUnion`・`pinOnlyUnits` は持たない |
| loom | `scripts/loom-cli.mjs` | `pin_mutants_halt` を `L.human` に積む（`baseline_goal_halt` と同じ形） |
| 各スキル | `SKILL.md` | loom：`--test` の項に「振る舞い不変の基準があれば必須」、並びの表の `verify(before)` の条件、止まりの 2 つの cause。verify：手順の `after` と出力の `before.pins`・`after`、回数の式に `1 + \|pins\|`。test：位置づけに固定のファイルを書くこと。design：方式設計の出力に `pins` |
| テスト | 上の「テストのケース」の置き場 | 上の表 |

**この設計の変更で直した他の文書。** `docs/design/loom.md` にこの節を指す決定を置いた。#326 の文のうち固定のファイルで成り立たなくなる次の文は、この節を指して直した。実装の段で変えるのは上の表のファイルだけ。
- design：「テストのファイルの置き方（#326）」の 1 つ目の規則の行と、「照合（`checkArch`）は変えない」の文（#326 に限る）。
- verify：「実装の前の実行」の規則（全ての `T` に落ちることを求める文）と、#327 を test の契約の役割の欄で載せるとした退けた案の文、「落ちた理由」の判定の要る行の条件、契約の表の `before`・`after` と `ok` の文、CLI の `next` の待ちの条件と `decide` の順、「流す回数と上限」の回数と時間、「限界」の実装の後に書き直したテストの行、「実装の後（`full`）の変異と落ちた理由」の並び（`after` が先に流れる）、「出来事と retro」の種類の文（`after` の `verify_failed` を例外にする）。
- loom：「テストの argv」の `--test` が無い run の文、関門の「同じなら implement へ進む」と「`before.readable` が偽なら implement へ進む」の文、「verify が落ちた」の読み分けの表、`vFullDone` の文。
- goal：「後段が読む欄」の表の、#327 の行の読む側（design の scripts・test の役・loom の scripts・verify の scripts と実行役が `kind: 'invariant'` を読む。verify の前後の照合の期待は種類でなく `pins` で決まる）。

### 却下した案

| 案 | 却下の理由 |
|---|---|
| 役割を test の契約のファイルごとの欄に置く（#326 の verify の design.md で予定した形） | path は方式設計の役が書く前に割り当て、test の役は割り当てられた path しか書けない。役割を test の役が後から付けると、振る舞い不変の基準に固定のファイルが無いことが、test の後の verify まで分からず、直すのに retro を経た設計の差し戻しが要る。設計の契約に置けば方式設計の提出で拒め、test の契約も変わらない |
| 実装の後の緑を `T1` だけで確かめる | `T1` の失敗は `unit` を持てず、retro が `human` に回すので、実装の層へ差し戻されない（上の「足さない案との比較」） |
| `after` で落ちても `checks` を流す | `unit` の無い `check_failed` が `human` を routes に混ぜ、loom が rework より先に `needs_input` で止まる |
| 固定のファイルを、単位の実装のファイルを除いた写しで流し、落ちることを実装の前に確かめる（固定のファイルの検出力） | argv に拾われないファイルと実装に触れないファイルは見つかるが、何も確かめないファイルは見つからず、単位の `paths` が新しいファイルだけのときは誤って拒む。実装の後の変異が同じ穴を単位ごとに見つけるので、流す回数を足さずに限界で宣言する |
| 固定のファイルだけの単位の生き残りを `survived_pins` として開示し、差し戻さずに complete する（前の版） | 何も確かめない固定のファイルが実装の前でも後でも緑なので、確かめないまま complete に届く。生き残りは強さが足りない証拠で、#326 は落とせない変異を最後は利用者へ上げる |
| 実装の前に、実装の前の実装へ変異を当てて固定のファイルの強さを確かめる | 変異を選ぶ役が実装の前にいない。実行役を実装の前に起動すると、設計に `pins` がある run ごとに ＋1 体で、L1 の見積もり（増分 0）を越える。完了の条件にも要らない |
| 変異を scripts が機械的に作る（演算子や値の置き換え） | 対象の言語ごとの構文の扱いが scripts に要り、観測できる振る舞いを壊す編集かの判断ができない |
| 実装の前の写し（`base`。単位の `paths` のファイルを `before` のたびに写し、実装の後に書き直した固定のファイルをその写しで流し直す。前の版） | 前提が誤っていた。implement が受け持ちの外の変更を照らすのは `L.all_owned`（全単位の `paths`・`tests`・`test_uses`）だけで、どの単位も持たないファイルの書き換えは拒まれないので、`paths` だけを戻した写しは実装の前の repo にならない。また Issue の完了の条件は固定のファイルの強さを含まず、弱さを直すための写し・実装の後の 10.5・`before` の流し直しは過剰だった |
| `T` が全て固定のファイルの単位の生き残りを `unit_test` へ差し戻す | 書き直した固定のファイルは緑の記録を持たず `pin_not_green` で止まり、書き直さなければ同じ中身で周の上限まで空回りする。どちらでも流れの中で直らない |
| `pin_not_green` を `needs_input` にし、利用者の承認（dismiss）で進める | 振る舞い不変を確かめないまま `complete` になり、Issue の完了の条件に反する |
| 緑の記録が無いとき、loom が verify の `before` を呼び直す | 環境の誤りや同じ中身の赤では結果が変わらず、同じ呼び出しを繰り返す。実装の後は repo が実装の前でない |
| 固定のファイルを `test_uses` に置く | test の役は `tests` しか書けず、`test_uses` のファイルは verify が個別に読まない |
| 固定のテストを書く段か役を足す | L1 の見積もり（増分 0）を越える。既にある test の役が同じ波で書ける |
| 「同じテストか」の照合を verify の契約の要約の欄にする | #326 で、`before` の行の hash と今の test の契約の hash の照合は loom が持つ形になっている（`stayedBefore`・`verifyHasFailure`）。同じ照合を 2 つのスキルに書かない |
| goal に固定の範囲の欄を足す | goal の詳細設計が「`invariant` に欄を置かない。変えない範囲は基準の本文が言い、どう固定するかは test の役が決める」と決めている |

### 未確認の前提

- test の役は何も実行しないので、固定のファイルの期待値を今の実装を読んで決める。初めの提出で今の実装で通る割合は確かめていない。赤なら 10.5 の関門の retro で差し戻され、test の `max_unit_rounds` で止まる。
- create で固定するものが今の repo に無いとき、retro の probe がその赤を目標の層と判じるかは probe の判断で、確かめていない。目標の層と判じなければ、test の差し戻しが `max_unit_rounds` まで回ってから止まる。
- update の `before` の写しが「今の実装」であることは、loom が implement の status が無い間だけ `before` を呼ぶこと（#326）に拠る。設計の差し戻しの 2 周目に足された固定のファイルは前の周の実装に対して流れないので `pin_not_green` で止まる。

## 再現のテスト（#328）

loom.md「スキル test」「スキル verify」「スキル loom」の、不具合の修正で症状を先に再現し、同じ再現で直ったことを示す判断の細部（Issue #328）。この節を #328 の詳細設計の正本にし、design・verify・loom・goal の design.md はこの節を指して、自分の持ち場の変更だけを書く。#326・#327 の仕組み（固定したテストの argv、写し、`run-tests`、`before`、`after`、`pins`、実装の前の関門）を使い、並行する仕組みは作らない。新しく足すのは、設計の前に症状を示す段（`symptom`）と、再現のファイル（`repros`）の役割だけである。

### 要求（Issue #328）

- goal の基準が `kind: 'repro'`（欄 `symptom`）のとき、設計の前に症状を再現し、起きたことを証拠として残す。
- 実装の後、同じ再現が成功することを完了の条件にする。
- 再現できないときは「未再現」として開示し、修正を必須の成果に数えない。
- 再現の証拠に辿れない変更（「効くかもしれない」変更）を差し戻せるようにする。

完了の条件：修正前の失敗と修正後の成功の両方の証拠が無いと complete にならないことを通しのテストで示す。未再現が報告に開示される。

### 決めたこと

この節では、再現のテストのファイルを「再現のファイル」、その集合を `repros` と呼ぶ。

| 何を | 誰が | どこで |
|---|---|---|
| 症状が今の実装で起きるか（修正前の失敗の証拠） | verify の実行役（1 体） | 設計の前の verify の段 `symptom`。基準ごとに 1 件、`reproduced`・`not_reproduced`・`not_applicable` と、再現のコマンド・証拠のファイル |
| 証拠が後片付けの後も残るか | verify の scripts | `symptom` の提出の照合。#326 以前の `repro` の段と同じ `validateEvidenceList`（`reproduced` は証拠が 1 件以上で、`evidence_dir` の中に実在） |
| どのファイルを再現のファイルにするか（path と役割） | 方式設計の役 | 設計の契約の単位の `repros`（`tests` の部分集合。`pins` と重ならない） |
| 症状が起きた再現の基準ごとに再現のファイルがあるか | ledger の pure | `unitFileProblems`。起きなかった基準（未再現）は要らない |
| 何を書くか（症状で落ち、基準の本文の振る舞いで通る） | test の役 | `GUIDES.tests` と、`query` が渡す `repros`・`symptoms` |
| 再現のファイルが修正の前に落ちるか（症状を示すか） | verify の scripts | #326 の `before`（`T` のファイルとして `code !== 0` が期待）。変更なし |
| 修正の前に落ちたという記録が今の中身のものか | loom の scripts | `reproGaps`。実装を呼ぶ前に照らし、無ければ止まる |
| 再現のファイルが修正の後に通るか（同じ再現で直ったか） | verify の scripts | `after` の対象を `pins` ∪ `repros` に広げる。1 つずつ流し、落ちたら #327 と同じく実装の層へ差し戻す |
| 修正の後に通った記録が今の実装のものか | loom の scripts | `reproGreenGaps`（今の `impl_key` の `after`）。complete の前に照らす |
| 症状が起きなかった基準の扱い | 利用者 | loom の `needs_input`（`symptom:<基準>:<goal の版>`）。dismiss（answer も同じ）で未再現として受け入れる。受け入れなければ新しい stateDir でやり直す |
| 未再現の開示 | verify の scripts が `unseen` に入れ、loom の scripts が報告の `notes` へ転記する | `unseen` の `what` が基準、`why` の先頭が `未再現:`。`notes` には `verify の確かめていないもの: <基準>: 未再現: …` の 1 行で出る |

役は足さない。`symptom` の実行役は update で再現の基準があるときだけ 1 体（基準が複数でも 1 体が全てを担当する。#326 以前の `repro` の段と同じ）で、L1 の見積もり（loom.md「起動数への影響」の「設計の前の実行」の行）の範囲に収まる。再現のファイルの `before` は #326 の `1 + |T|` に含まれ、`after` は `1 + |pins ∪ repros|` 回になる。

### 契約の変更

| ファイル | 欄 | 形と意味 |
|---|---|---|
| 設計の契約（`DESIGN_SCHEMA`） | `units[].repros` | `list(text)`。その単位の `tests` のうち再現のファイル。無ければ空の配列 |
| design の `ARCH_SCHEMA`・`unitFields` | `repros` | `pins` と同形。`design_hash` に入る |
| verify の契約（`VERIFY_STATUS_SCHEMA`） | `mode` | `symptom` を足す（`before`・`full`・`repro`・`symptom`） |
| 同 | `symptom` | `list({ criterion, goal_version, verdict, evidence_level, command, summary, evidence })`。基準ごとの最新の行。`goal_version` は流したときの goal の版で、版が変われば古い行として扱う |
| 同 | `after.results` | 対象に再現のファイルが入る。形は変えない |
| test の契約 | — | 変えない |

- **`symptom` は `repro` の段と同じ機械を使う。** 再現キューに `origin: 'symptom'` の項目（`id` は goal の基準の id、`claim` は基準の `symptom.text`）を足し、実行役は同じ `REPRO_SCHEMA` で返す。違うのは結果の鍵だけで、通常の項目の鍵は実装の指紋（`impl_key`）、`symptom` の項目は goal の版（`s:<版>`）にする。症状は実装が無い・変わる前の事実で、実装の指紋に結ぶと実装の後に古い扱いになるため。`symptom` の項目は mode が `symptom` のときだけ、それ以外の項目は mode が `symptom` でないときだけ、再現の対象になる。
- **`reproduced` の意味。** 通常の `repro`（実装の後の指摘の再現）と同じ形で、「`claim` が言う振る舞いが実際に起きた」を指す。`symptom` では「症状が今の実装で起きた」となり、修正前の失敗の証拠になる。`evidence_level` は 4 か 5（実行した）、証拠が実在すること、後片付けの完了も同じ照合を受ける。
- **未再現の読み方。** `not_reproduced` は、役が引き金の合成・条件の絞り込み・計測を試し尽くしても起きなかったこと（goal の「決定 5」）。`not_applicable` は実行できる対象が無いこと。どちらも `reproduced` でないので、修正を必須の成果に数えず（再現のファイルを要らなくし、修正の後の合格に数えず）、報告に未再現として開示する。ただし loom は、利用者が受け入れるまで進まない（上の表）。

### design の変更

規則は ledger の `unitFileProblems` に置く。design の `archProblems` の `ctx` に `reproIds`（症状が起きた再現の基準の id。ledger の `reproIds(goal, verifyStatus)` が決める）を足す。`submitArch` は `invariantIds` と同じ形の名前つき引数で受け、`L.goal` も verify の契約も自分では読まない。

| 条件 | 問題の文 |
|---|---|
| `repros` に自分の `tests` に無い path がある | `<U>: repros が tests に無い: <path>` |
| `repros` に `pins` と同じ path がある | `<U>: repros と pins の両方に挙がっている: <path>` |
| `repros` の path が、どの単位かの `test_uses` にある | `<U>: repros の <path> が <V> の test_uses にある（再現のファイルは単独で流すため test_uses に置かない）` |
| `repros` を持つが、`reproIds` の基準を `covers` に持たない | `<U>: repros を持つが、再現の基準を covers に持たない` |
| `reproIds` の基準で、`code` の単位の `covers` に含み `repros` を持つものが無い | `再現の基準 <id> の症状を再現するテストのファイル（repros）を持つ単位が無い` |

`GUIDES.arch` に、再現のファイルの割り当ての規則（`pins` と同じ 1 つのファイルに 1 つの役割、既存のテストは再現のファイルの代わりにならない）を足す。

### test の変更

- `query` が単位ごとの `repros` と、その単位の `covers` にある再現の基準ごとの `{ id, text, symptom, shown }` を渡す。`shown` は `symptom` の行の `command`・`summary`（役が見た症状の事実）。
- `GUIDES.tests`：`repros` のファイルには、基準の `symptom` を今の実装で再現し（`shown` を手がかりにする）、基準の本文が言う振る舞いのときに通るテストを書く。症状の面（利用者が見た経路）で観測し、内部の関数を直接呼んで済ませない。固定のファイルの規則「今の実装を読んで期待値を決める」は当てない（期待値は本文の振る舞いから決める）。

### verify の変更

- `symptom` の段：mode `symptom` の台帳が、goal の `kind: 'repro'` の基準を再現キューへ足す（`symptom` コマンド、または `init --mode symptom`）。claim・query・submit は `repro` の段と同じ。実行役の手引きに「`finding.origin` が `symptom` のとき、`claim` は依頼の症状で、今の実装で起きるかを確かめる。起きなければ引き金の合成・条件の絞り込み・計測を試してから `not_reproduced`」を足す。
- `after`：対象を `pins` ∪ `repros` にする。`before` の期待は変えない（`repros` は `T` のファイルなので `code !== 0` が `ok: true`）。
- `statusOf`：`symptom` の行を出し、`repro` の行からは `origin: 'symptom'` を外す。`unseen` に、未再現の `symptom` の項目を `what` を基準、`why` の先頭を `未再現:` として入れる（loom が `notes` に `verify の確かめていないもの: <基準>: 未再現: …` として転記する）。
- `ledgerProblems`：mode の閉集合に `symptom` を足す。

### loom の変更

| 並びの位置 | 条件 | 動き |
|---|---|---|
| 7 の後（baseline の後）、8 の前（design の前） | `update`・実行する run・goal に再現の基準があり、いずれかの基準で今の goal の版の `symptom` の行が無い | verify の mode `symptom` を呼ぶ |
| その直後 | 再現の基準が `reproduced` で、テストの argv が無い | `blocked`（`cause: 'repro_without_test'`）。design より前に止める |
| その直後 | 再現の基準が `not_reproduced`・`not_applicable` で、受け入れの答えが無い | `symptom_halt`（`needs_input`。項目の id は `symptom:<基準>:<goal の版>`） |
| 10.7（`pinGaps`（10.6）の次） | `reproduced` の基準の再現のファイルのうち、今の中身の「修正の前に落ちた」記録（`before` の行 `ok === true` で hash が今の test の契約と同じ）が無いもの | `blocked`（`cause: 'repro_not_red'`）。症状を示さないテストでは進めない |
| 12.6（`pin_mutants_halt`（12.5）の後、`audit(impl)` の前） | 再現のファイルのうち、今の実装の「修正の後に通った」記録（`after.key` が `impl_key`、行 `ok === true`、hash が今のもの）が無いもの | `blocked`（`cause: 'repro_not_green'`） |
| `verifyHasFailure` | `after` の行の `ok === false` | 変えない。再現のファイルは `after` の対象なので、直らない変更は retro を経て実装へ差し戻される（「効くかもしれない」変更の差し戻し） |

create（既存の実装が無い）は `symptom` を流さず、`reproduced` の基準を持たない。update の `--no-exec` も症状の段を流さないので、報告の notes に「--no-exec のため症状を流していない（修正の前後で同じ再現を示していない）」を残す。create の goal に再現の基準があっても、`reproIds` は空（verify の契約が無いか `symptom` が空）なので再現のファイルの役割は割り当てず、報告の `notes` に create では症状の段を流さないことを残す。review・plan は `symptom` を流さない。

### 共有の判定（ledger の pure）

複数のスキルが同じ答えを要るものを、ledger の公開 API の pure に置く（`pinSets` と同じ類。実体は `ledger/scripts/api.mjs`、名前は `SURFACE.pure`、意味は `ledger/references/api.md`）。引数だけを読み、投げない。

| 名前 | 返すもの |
|---|---|
| `reproIds(goal, verifyStatus = null)` | 引数が goal だけなら、goal の `kind: 'repro'` の基準の id。`verifyStatus` があれば、その `symptom` の行で `goal_version` が goal の版と同じかつ `verdict === 'reproduced'` の基準の id だけ |
| `symptomState(goal, verifyStatus)` | `{ reproduced: [id], unreproduced: [id], missing: [id] }`。`missing` は今の goal の版の行が無い基準 |
| `reproSets(units)` | `{ repros }`。`repros` の和（path の順） |
| `unitRepros(goal, unit)` | `repros` を持つ単位の、`covers` にある再現の基準の `{ id, text, symptom }` |

### 拒否と停止の一覧

| 場面 | 結果 |
|---|---|
| `symptom` の項目の提出が `repro` の段の形か証拠の照合に合わない | 提出を拒む（`rejected_output`）。試行上限で `needs_input` |
| 方式設計が再現の基準に `repros` を置かない、`repros` が `tests` に無い など | 方式設計の提出を拒む |
| 再現の基準が起きたのに `--test` が無い | `blocked: repro_without_test` |
| 再現のファイルが修正の前に通った | #326 の `before` の出来事 `test_failed` で retro が差し戻す。差し戻しを経ても赤の記録が無ければ `blocked: repro_not_red` |
| 再現のファイルが修正の後に落ちた | #327 と同じく retro を経て実装へ差し戻す |
| 再現のファイルの修正の後の通った記録が無い | `blocked: repro_not_green` |
| 症状が起きなかった | `needs_input`。dismiss（answer も同じ）で未再現として受け入れ、報告に開示する |

### 限界

- 症状が起きたことは実行役の判断で、scripts が照らすのは証拠のファイルが実在し空でないことまで（既存の `repro` と同じ）。実行役が症状の面を取り違えても scripts は見つけない。再現のテストが同じ面を見ていることも、test の役の判断に残る（goal の詳細設計の決定と同じ）。変異で検出力は確かめるが、症状の面との一致は確かめない。
- `symptom` の行は goal の版に結ぶので、goal を直した後は流し直す（`goal_changed` の既存の停止と同じく、design の途中で版が変わる run は新しい stateDir でやり直す）。
- create では修正前の失敗の証拠を取らない。
- 実装の後の再現は `after` のテストが担い、実装の後の実行役による再現（`repro` の段）は audit の指摘のためのまま。「同じ再現で直った」は、テストの argv が示す。

### テストのケース

- ledger：`reproIds`・`symptomState`・`reproSets`・`unitRepros` の入出力と投げないこと、`SURFACE.pure` への登録、`DESIGN_SCHEMA` の `repros`、`VERIFY_STATUS_SCHEMA` の `mode`・`symptom`。
- design：上の表の各行を拒む。`reproIds` が空なら `repros` を要求しない。
- test：`query` が `repros` と症状を渡す。
- verify：`symptom` の mode の台帳が基準を足す。提出が受け入れられると行が出る。`not_reproduced` は `unseen`。goal の版で鍵を結ぶ。`after` が `repros` を流し、落ちたら `ok: false`。
- loom：update で再現の基準があれば design の前に `symptom` を呼ぶ。`repro_without_test`・`symptom_halt`・`repro_not_red`・`repro_not_green`。complete の報告に未再現の `notes`。
- 通し（`tests/loom-verify.test.mjs` と同じ型）：修正前の失敗（赤の記録）と修正後の成功（`after`）の両方が無いと complete にならない。直らない変更は差し戻される。未再現が報告に出る。

### 変えるファイル

- ledger：`api.mjs`（pure）、`contracts.mjs`（スキーマ）、`references/api.md`、`surface.test.mjs`、`contracts.test.mjs`。
- design：`design-core.mjs`（`unitFields`）、`design-cli.mjs`（`reproIds` の導出）、`workflows/design-run.js`（`ARCH_SCHEMA`・`GUIDES.arch`）。拒否は ledger の `unitFileProblems`。
- test：`test-cli.mjs`（`query`）、`workflows/test-run.js`（`GUIDES.tests`）、`test-core.mjs`（単位の写し）。
- verify：`verify-core.mjs`、`verify-cli.mjs`、`workflows/verify-run.js`（`GUIDES.repro`）。
- loom：`loom-core.mjs`（`decide`・`reproGaps`・`reportNotes`）、`loom-cli.mjs`（呼び出しの引数・`symptom_halt`）。
- 文書：`docs/design/loom.md` の「#328 で決める」を、この節への参照に差し替える。goal・design・verify・loom の design.md の #328 を指す行。

### 却下した案

| 案 | 却下の理由 |
|---|---|
| 症状の段を新しい役か新しい契約にする | 実行役の `repro` の段が同じ形（基準 1 件に 1 件の結果と、後片付けの後も残る証拠）を既に持つ。鍵だけが違う |
| `symptom` の結果の鍵を実装の指紋のままにする | 実装の前には指紋が無く、実装の後に鍵が合わず、「修正前の失敗」の証拠が実装の後に古くなる |
| 再現のファイルを `pins` に入れる | `pins` は修正の前に通ることが期待で、再現のファイルは落ちることが期待。役割が逆で、`before` の期待も、`pinGaps` の読みも壊れる |
| 再現のファイルを test の契約の欄にする | #327 と同じ理由（方式設計の提出で拒むために、設計の契約が持ち主） |
| 未再現を complete にして開示だけにする | loom.md の決定 5（起こすための手を試し尽くしても再現しなければ needs_input で止め、complete にしない）に反する。受け入れた後は、開示と、修正を必須に数えないことで Issue の要求を満たす |
| 再現のファイルの修正の後の通りを `T1` だけで確かめる | #327 と同じ。`T1` の失敗は `unit` を持てず、実装の層へ差し戻されない |
| create でも症状を示す段を流す | 起こす症状を持つ今の実装が無い（loom.md） |

### 未確認の前提

- 実行役が症状の面（利用者が見た経路）で再現するか、test の役が同じ面でテストを書くかは、確かめていない。面の取り違えは再現のファイルが修正の前に通る（`repro_not_red`）か、落ちたまま通らない（差し戻し）ことで見つかるが、両方とも取り違えると見つからない。
- `symptom` の行の `evidence` を test の役が読めること（`evidence_dir` の写しの path）は、`query` が渡す path に拠り、実環境では確かめていない。

## 問いの推奨（#379）

`questions` の各項は ledger の推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`。api.md「問いの推奨」）を持つ。`attempts:<unit>` は `advice`、差し戻し上限の `rounds:*` は `noAdvice`。状態も停止の条件も増やさない（status の `questions` の欄が増えるだけ）。欠く台帳は拒む（移行は書かない）。

## 分け方とケース

テストの設計の契約の単位が持つ `partitions` と `cases`（Issue #414）。形の正本は ledger の `TEST_DESIGN_SCHEMA`、拒む条件の正本は `caseFormProblems`、仕様との照合の正本は `caseCoverageProblems`（どちらも [api.md](../../ledger/references/api.md)）。

```json
{ "partitions": [
    { "name": "size", "spec_id": "SP-N-1", "values": ["0", "1", "100", "101"],
      "range": { "type": "count", "min": 1, "max": 100, "quote": "件数は 1〜100" } },
    { "name": "kind", "spec_id": "SP-N-1", "values": ["新規", "更新"], "range": null }
  ],
  "cases": [
    { "id": "TC-1", "spec_ids": ["SP-N-1"], "covers": ["size=0", "kind=新規"], "condition": "件数 0", "expect": "拒む", "before": "fail", "property": null },
    { "id": "TC-2", "spec_ids": ["SP-N-1"], "covers": ["size=101", "kind=更新"], "condition": "件数 101", "expect": "拒む", "before": "fail", "property": null },
    { "id": "TC-9", "spec_ids": ["SP-N-1"], "covers": ["size=1", "size=100"], "condition": "範囲内の任意の件数", "expect": "受ける", "before": "fail",
      "property": { "statement": "範囲内なら常に受ける", "range": "1〜100", "runs": 100, "seed": "42" } }
  ] }
```

- **ケースの ID。** 入力には `TC-<番号>` を書き、番号は全単位を通して重ねない。`design` が契約に `TC-<番号>-<hash>` を書き、担当への入力・判定・指摘は全てこの ID を使う。hash は `spec_ids`・`condition`・`expect`・`property` から作るので、意味を変えたケースに前のテストは数えられない。`before`・`covers`・番号・単位は hash に入らない。
- **`before`。** 実装の前の期待。変える振る舞いは `fail`、今も成り立つ振る舞いは `pass`。
- **`range`。** 数値の範囲を持つ分け方だけが持ち、ほかは `null`。数値の値を 2 つ以上持つ分け方が `null` なら `test_design` が指摘する。片端が無ければ `min` か `max` を `null` にする。`quote` は `spec_id` の出典（仕様のファイルか goal の項の文）からそのまま写す。範囲から要る値は次のとおり。

  | `type` | 要る値 |
  |---|---|
  | `integer` | `min-1`・`min`・`max`・`max+1`、整数でない数値を 1 つ以上 |
  | `count`（個数・文字数） | `min-1`（0 以上のときだけ）・`min`・`max`・`max+1` |
  | `number` | `min`・`max`、`min` より小さい値と `max` より大きい値を 1 つ以上ずつ |

  順序の無い番号は `"HTTP 200"` のように数値でない値で書く。
- **`property`。** 性質ベースのテストだけが持つ。

**手 4 で実現できない組み合わせは `design` が拒む。** 単位の `tests` から、どれかの単位の `test_uses` にあるファイルを除いた残りを T とする。全単位の T が空の設計も拒む。

| 単位の T | 求めるもの |
|---|---|
| 空（補助だけの単位） | `cases`・`partitions` が空 |
| 空でない | `cases` が空でない |
| `pins` でないファイルを含む | `before: fail` が 1 つ以上 |
| `pins` のファイルを含む | `before: pass` が 1 つ以上 |
| 全て `pins` | `before: fail` が無い |

**担当への入力。** `query` は、`design_from` が `test` のときだけ `inputs.cases`・`inputs.partitions` に単位の分を渡す。担当はケースの ID をテストの名前に入れ、verify の `before` がそれを実行結果と突き合わせる（[verify の詳細設計](../../verify/references/design.md#段の実装の前の実行)）。

**限界。** 機械は、宣言した分け方と範囲だけを照らす。宣言から落ちた範囲、仕様と違う範囲の値や `type`、`"1 件"` のように数値でない値にして `range` を外した分け方、goal の ID にケースが無いことは見つけない。loom の段 `test` の手 2 の audit（観点 `case-derivation`）が仕様から必要なケースを導いて比べる。`covers` だけを変えたケースは ID が変わらず前のテストが数えられるので、手 4 の audit（観点 `test-oracle`）が見る。値は `Number()` で読むので、2^53 を超える整数の範囲は隣の境界値を区別できず、正しい設計を重複として拒むか、`max+1` の欠けを見逃す。
