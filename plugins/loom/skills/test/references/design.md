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

- **書く口。** `design` が `--file` の JSON を照らし、`out/test/design.json`（`TEST_DESIGN`）と単位の文書の添付 `docs/<id>.md` を書く。照合は `testDesignProblems` の 1 か所。`--spec`（繰り返し可）を渡すと、`covers` に挙げられる id に仕様の ID（ledger の `specIdsOf`）を足す。goal の基準も残すので、振る舞い不変・再現の基準と、`--spec` の無い呼び出しはそのまま通る。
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
- 実装の前に通ったファイルは、段 `test` の手 4 の指摘として手 1 へ戻る。直し方は loom の [SKILL.md](../../loom/SKILL.md) の `test` の手 3（設計を流し直すか、`rework` で `tests_for` を戻す）。差し戻しの回数は `max_unit_rounds` でも止まる。test の `submit` は検出力を照らさない（何も実行しないので照らせない）。

### 負例のテスト

| 置き場 | ケース | 期待 |
|---|---|---|
| `scripts/flow.test.mjs` | `test_writer` の prompt | 上の観測できる振る舞いの規則と verify が確かめる文があり、「テストが落ちるのは正しい」が無い |

### 実装で変えるもの

`workflows/test-run.js` の `GUIDES.tests` と、上のテスト。`SKILL.md` の「位置づけ」に、書いたテストの検出力は verify が確かめることを 1 行足す。

## 振る舞いの固定（#327）

loom.md「スキル test」の、振る舞いを変えない変更で今の振る舞いを固定するテストを実装より先に書く判断の細部（Issue #327）。この節を #327 の詳細設計の正本にし、design・verify の design.md はこの節を指して、自分の持ち場の変更だけを書く。#326 の仕組み（固定したテストの argv、写し、`run-tests`、`before_reported`、`T1`）を使い、並行する仕組みは作らない。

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
| 固定のファイルの強さ（振る舞いを変える編集で落ちるか） | verify の実行役（変異を選ぶ）と scripts（流す） | #326 の実装の後の変異を、固定のファイルを持つ単位にも当てる。`T` が全て固定のファイルの単位で生き残っても出来事は残さず、結果に残す |
| 緑の記録が今の中身のものか（同じテストか） | verify の scripts | 段の `before` を、テストのファイルの指紋が今と同じ結果だけで記録する（[段の実装の前の実行](../../verify/references/design.md#段の実装の前の実行)） |
| 型検査と lint を固定に数えない | 構造 | 固定は `--test` の argv の結果だけで決まり、`--check` の結果を読まない。`--test` が無ければ段の `before` を記録できない |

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

- **役割の持ち主は設計の契約の 1 か所。** 固定のファイルの path は、test の役が書ける `inputs.paths` を決める方式設計の役が、#326 の「1 つのファイルに 1 つの役割」の規則で先に割り当てる。役割も同じ所で決めれば、振る舞い不変の基準に固定のファイルがあるかを方式設計の提出のときに静的に照らせる。verify は設計の契約（`KIND.DESIGN`）を読む。`--design-from test` で始めた run では、持ち主はテストの設計の契約（`KIND.TEST_DESIGN`）になる。verify の段の手はそれを読み、実装の設計は割り当てをそれに合わせる（合わない提出は拒まれる）（[テストの設計の契約](#テストの設計の契約)）。
- **`before.results` の `ok` の意味。** verify が持つ期待で決める欄のまま、期待を 2 つにする。固定のファイル（`before.pins` にある path）は `code === 0` で `ok: true`、それ以外は #326 のまま `code !== 0` で `ok: true`。どちらも `code: null` なら `ok: null`。
- `before.pins` を行ごとの役割の欄にしない。`before` の新しさ（下の verify の CLI）にも同じ集合が要り、1 つの欄で両方に使えるため。設計の差し戻しで同じ中身のファイルの役割が変わっても、`before.pins` が今の設計の `pins` と違えば `before` は古く、流し直しになる。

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
- 5 つ目が「特性テストの有無」の静的な照合で、照らす所はここ 1 か所にする。拒まれた提出は今の `attempts` で方式設計の役がやり直す。

**`GUIDES.arch` の変更。** #326 の 1 つ目の規則「`T` に入るのは今回の変更で期待が変わるテストだけ」を次に置き換える。
- `T` に入るのは、今回の変更で期待が変わるテスト（設計のケースのテスト）と、振る舞い不変（`kind: 'invariant'`）の基準を固定する新しいテスト（固定のファイル）だけで、1 つのファイルに 1 つの役割のテストだけを置く。固定のファイルは `pins` にも挙げる。
- 振る舞い不変の基準を `covers` に持つ単位は、その基準の範囲の今の振る舞いを固定するテストのファイルを 1 つ以上、`tests` と `pins` に置く。期待の変わらない既存のテスト（今の `test_uses` の規則）は固定のファイルの代わりにならない。既存のテストは実装と別の担当が今回書いたものでなく、固定の範囲を基準から選んでいないため。

`unitFileProblems` の照合で手引きの文を写さない（agent-work「役割と正本を構造で守る」）。

### test の変更

- **`query` の `inputs`。** `unit` に `pins`（その単位の固定のファイル）を足し、`invariants: [{ id, text }]`（`pins` が空でない単位では、goal の契約の基準のうち `kind === 'invariant'` で、その単位の `covers` にあるもの。`pins` が空の単位では空の配列。verify の e2e の `query` の `invariants` と同じ規則）を足す。test の CLI は `readContract(stateDir, KIND.GOAL)` で goal の契約を読む（INV-3 (b) の、種類の定数を読み出しの API に渡す形）。固定の範囲は基準の本文が言い（goal の詳細設計の「`invariant` に欄を置かない」）、今の `covers` の id だけでは役に届かないため。goal の契約が無いとき（loom の外で test を単独で呼んだとき）は、`invariants` を空の配列にして query を拒まない。設計の契約の `pins` は design が goal の契約を照らした後にしか書かれないので、loom の流れでは goal の契約は必ずある。
- **`GUIDES.tests` に足す規則。**
  - `inputs.unit.pins` のファイルには、`inputs.invariants` の基準の本文が言う範囲の、今の実装の振る舞いを固定するテストを書く。期待値は今の実装を読んで、今の実装が返すものにする（設計のケースから決めない）。単位の公開の入口に具体的な入力を与え、利用者が観測できるものを確かめる規則（#326）はそのまま当てる。
  - 固定のファイルは今の実装で通り、実装の後も通ることを、verify が固定した argv で確かめる。型検査と lint は固定に数えない。
  - 差し戻し（`causes`）が固定のファイルを名指さない限り、固定のファイルを書き換えない。期待値は今の実装から取るもので、実装に合わせて書き換えると、振る舞いの変化を見逃すため。
  - `inputs.cases` があるとき（テストの設計から始めたとき）だけ、上の規則に例外が 2 つある。どちらも既存のテストの本文と期待値は変えない。今の本文が今のケースの条件をそのまま確かめているなら、名前の ID だけを今のケースの ID に付け替える。確かめられないなら、足りない `before: pass` のケースのテストを足す（期待値は今の実装から取る）。
  - 例外を `cases` があるときに限るのは、段の `before` が実装前の写しで流し直して緑の記録を取り直すため。例外が無いと、ケースの ID が変わった固定のファイルは未収集の指摘を直せない。
- `submitWrite` は変えない。固定のファイルは `tests` に入るので、今の「受け持ちのテストファイルが存在しない」の照合で、書かなければ拒まれる。test の役も scripts も何も実行しない（#326 のまま）。

### verify の変更

**実装の前（`before`）。** #326 の表の 2 の行の期待を、`f` が `before.pins` にあれば終了コード 0、無ければ 0 以外にする。`before.pins` は流すときの設計の `pins` の和。

| `f` | 終了コード | `ok` | 出来事 |
|---|---|---|---|
| 固定のファイル | 0 | `true` | なし |
| 固定のファイル | 0 以外 | `false` | `test_failed`（`stage: 'before'`、`unit`・`ref: f`、本文「固定のテストが今の実装で落ちた: `<f>`」） |
| 固定のファイル | 無い | `null` | なし。`unseen` に #326 の「終了コードが無い」 |
| それ以外 | — | #326 のまま | #326 のまま |

- 出来事を `{ path, hash }` ごとに 1 回だけ残す規則（`before_reported`）はそのまま当てる。本文は役割ごとに固定の文に分け、run ごとに変わる値を含めない。固定のファイルが赤いことと変わるケースのテストが通ったことを、本文で分けられるようにするため。
- `next` で `before` が待ちになる条件に「`before.pins` が今の設計の `pins` の和と違う」を足す（今は `before` が null か `before.tests_hash` が test の契約と違うとき）。
- **落ちた理由（`reasons`）は固定のファイルに出さない。** 判定の要るファイルは #326 の条件に「`before.pins` に無い」を足したもの。固定のファイルの行への判定は「判定の要らない行」として提出を拒む。固定のファイルは実装の前に通るのが期待で、落ちた理由を問う行が無い。

**実装の後（`full`）の段 `after`。** 並びを `after → checks → e2e → mutants → repro` にする。`after` は、`mode` が `full` で、テストの argv があり、設計の `pins` が空でなく、`after` が null か `after.key` が今の `impl_key` でないときに待ちになる。テストの argv が無く設計の `pins` が空でないときは待ちにせず、`after: null` のまま `checks` へ進み、`unseen` に「テストの argv が無いので、固定のテストを実装の後に流していない」を載せる（#326 の、argv が無いときに実行をせず `unseen` に載せる形。verify を単独で呼んだときだけ当たる）。scripts だけが `run-tests` で流す（pending の `step: 'after'`）。写し・番号・指紋の照合・記録を最後に 1 回は #326 の `run-tests` のまま。

| 順 | 写しの状態 | 読むこと |
|---|---|---|
| 1 | `T` を全て除く | 比べる元。0 以外か終了コードが無ければ `after.readable: false` で終わる |
| 2 | 固定のファイル `f` だけを戻す（`f` ごとに、path の順） | 0 なら `ok: true`。0 以外なら `ok: false` と出来事 `verify_failed`（`stage: 'after'`、`unit` は `f` を `tests` に持つ単位、`ref: f`、本文「固定のテストが実装の後に落ちた: `<f>`」）。終了コードが無ければ `ok: null` で `unseen` |

- **`ok: false` が 1 件でもあれば `checks` 以降を流さず `complete` する**（`checks` が落ちたら `e2e` へ進まない今の形と同じ）。`T1` も同じ理由で落ち、同じ失敗を `unit` の無い `check_failed` としてもう 1 件残すだけのため。
- `readable: false` と `ok: null` は止めずに `checks` へ進む。実装の後には `T1`（固定のファイルを含む全てのテスト）という別の緑の証拠があり、`T1` が落ちれば失敗が残るため。
- 出来事の種類は `verify_failed` を使う。落ちた原因は実装の側にあるため（`test_failed` はテストの側）。`stage` は `'after'` にし、実装の前の失敗と分ける。
- `after` の結果は `mutants` と同じく `impl_key` で古くなり、実装が変われば流し直す。流した中身が test の契約の固定のファイルと同じことは、#326 の `run-tests` の流す前と後の照合（テストのファイルの hash と test の契約、`impl_key` と pending の鍵）が保つ。

**変異（`mutants`）と固定のファイル。** #326 の変異を、固定のファイルも単位の `T` に入ったまま当てる。Issue の完了の条件（特性テストが無いと implement に進めない、振る舞いを変えた実装が差し戻される）は固定のファイルの強さを含まないので、弱さを見つけたときは記録に残して開示する。
- **`T` が全て固定のファイルの単位で、変異が生き残ったとき。** verify は `verdict: 'survived'` のまま記録し（verdict の閉集合は増やさない）、出来事を残さない。
- **`T` に変わるケースのテストも持つ単位。** #326 のまま `survived` と出来事 `test_failed` を残す。test の `rework` では、test の役は固定のファイルを書き換えず、変わるケースのテストを強める。
- **変異の選び方。** 固定のファイルを持つ単位では、実行役は `invariants`（その単位の `covers` にある振る舞い不変の基準の本文）の範囲の、観測できる振る舞いを壊す最小の編集を選ぶ（#326 の「設計のケースの観測できる振る舞いを壊す編集」に足す）。e2e の `query` の `inputs.tests.units[]`（#326 の変異を当てる単位の一覧）の各単位に `invariants: [{ id, text }]` を足して渡す。`inputs.design.units` には足さない（設計の契約の写しで、goal の値を混ぜない）。固定のファイルを持たない単位は空の配列。verify も goal の契約を `readContract(stateDir, KIND.GOAL)` で読み、無ければ全ての単位で空の配列にして query を拒まない。
- **固定のファイルを持つ単位は変異を 1 件以上要る。** テストの argv があるとき、`T` に固定のファイルを持つ単位の変異が 0 件の提出は拒む（argv が無ければ #326 のとおり `mutants` は空で、この照合はしない）。固定のファイルを持つ単位には実装の前から観測できる振る舞いがあり、当てる先がある。拒み続ければ #326 の `MAX_ATTEMPTS` で verify が止まる。

**足さない案との比較。** `after` は、L4 が #326 の仕組みに足す唯一の段。足さない案は、実装の後の緑を `T1` だけで確かめる形で、`T1` は argv 全体の 1 回の実行なので出来事に `unit` を持てない。どの単位のどの固定のファイルが落ちたかが契約に残らない。足す案は #326 の `run-tests` の表を同じ形でもう 1 つ使うだけで、役は 0 体、流す回数は `1 + |pins|`。「実装の後も緑」がファイルと hash つきで verify の契約に残る。

### loom の扱い

- goal に振る舞い不変の基準があれば、`expand-todo` は段 `test` を外す指定を拒む。
- 段 `test` の手 4 の `before` が、固定のファイルを実装前の写しで流す。落ちれば層 `test` の指摘になり、段の手 1 へ戻る。終了コードが無いか比べる元を読めなければ記録できず、直して流し直すまで段は進まない（[段の実装の前の実行](../../verify/references/design.md#段の実装の前の実行)）。
- 段 `impl` の手 4 の `full` が、`after` で固定のファイルを流す。落ちれば層 `impl` の指摘で差し戻る。固定のファイルが在るのに比べる元を読めなければ記録を拒む（[段の実装の後の実行](../../verify/references/design.md#段の実装の後の実行)）。
- 生き残った変異は、単位の種類によらず差し戻さず、報告で開示する。

### 共有の判定（ledger の pure）

#327 の判定のうち、複数のスキルが同じ答えを要るものは、ledger の公開 API の pure の関数 4 つに置く。同じ照合を 2 つのスキルに書かないため。`goalVerified`・`CRITERION_KINDS` と同じ類で、実体は `ledger/scripts/api.mjs`、名前は `SURFACE.pure` に足し、意味は `ledger/references/api.md` の pure の表に書く。どれも引数だけを読み、ファイルも台帳も読まず、投げない。

| 名前 | 引数 | 返り値 |
|---|---|---|
| `pinSets(units)` | 設計の契約の `units`。各単位の `id`・`tests`・`pins`・`test_uses` を読む。無い配列の欄は空、`units` が null か undefined なら空の配列と読む | `{ pins, pin_only }`。`pins` は全ての単位の `pins` の和（重複を除き、文字列の既定の順）。`pin_only` は、単位の `T`（自分の `tests` から、どれかの単位の `test_uses` にあるものを除いたもの）が空でなく全て `pins` にある単位の `id`（文字列の既定の順） |
| `switchedTestFiles(units, testStatus)` | 設計の契約の `units`（`test_uses` を読む）と、test の契約（各単位の `id`・`tests_hash` を読む）。null か undefined なら、その分を空と読む | `[{ unit, path, hash }]`。`tests_hash` のファイルから、どれかの単位の `test_uses` にあるものを除いたもの（`path` の順） |
| `invariantIds(goal)` | goal の契約か null | `kind === 'invariant'` の基準の `id`（`criteria` の順）。goal が null なら空の配列 |
| `unitInvariants(goal, unit)` | goal の契約か null と、設計の契約の単位（`pins`・`covers` を読む） | `[{ id, text }]`。goal が null か `unit.pins` が空なら空の配列。それ以外は `kind === 'invariant'` で `id` が `unit.covers` にある基準を、`criteria` の順に `id` と `text` だけで |

- **`T` の正本は設計の契約。** `pin_only` は設計の `units[].tests`・`test_uses` から作る。どのファイルが単位のテストかは方式設計が割り当て、test の契約の `tests_hash` は割り当てられたファイルの指紋を記録するだけで所属を決めないため。`switchedTestFiles` は hash の要る所（verify の `switchedTests` を通した `before`・`after`・変異の流し方と、loom が `before` の証拠に求めるファイルとケース）に使い、`pin_only` の判定には使わない。
- **外側の条件も関数に入れる。** 「`invariants` は `pins` を持つ単位だけで空でない」は test と verify が同じに要る規則なので、`goal && pins.length ? … : []` も `unitInvariants` が持つ。呼ぶ側は goal の契約を `readContract(stateDir, KIND.GOAL)` で読み（無ければ null）、そのまま渡す。
- **verify の比べる元。** `runBefore` と `runAfter` の前半（`T` を全て除いた写しを流し、0 以外なら `why` を返す）は、verify-cli の中の 1 つの関数にまとめ、両方がそれを呼ぶ。verify の中だけのことで、ledger には置かない。
- **テスト。** `ledger/scripts/surface.test.mjs` の `EXPECTED.pure` に 4 つの名前を足し、各関数の返り値を上の表のとおりに照らすケースを足す。
  - `pinSets`：`pins` の重複を除くことと順、`test_uses` にあるファイルを `T` から除くこと、`T` が空の単位と `T` の一部だけが `pins` の単位は `pin_only` に入らないこと、`units` が null。
  - `switchedTestFiles`：`test_uses` にあるファイルを除くこと、`path` の順、単位と `hash` を付けること、`units` か test の契約が null。
  - `invariantIds`：goal が null、`invariant` 以外の種類を除くこと。
  - `unitInvariants`：goal が null、`pins` が空、`covers` に無い基準を除くこと、`id`・`text` 以外の欄を持たないこと。

### 拒否と停止の一覧

| どこで | 条件 | 結果 |
|---|---|---|
| design の `submit`（方式設計） | `unitFileProblems` の上の拒否 | 提出を拒み `attempts` を増やす |
| test の `submit` | 固定のファイルを書かない | 今の「受け持ちのテストファイルが存在しない」で拒む |
| verify の `submit`（e2e の `reasons`） | 固定のファイルの行への判定 | 提出を拒む |
| verify の `submit`（e2e の `mutants`） | `T` に固定のファイルを持つ単位の変異が 0 件 | 提出を拒む |
| loom の `expand-todo` | goal に振る舞い不変の基準があるのに段 `test` を外す | 拒む |
| verify の `next` | `after` に `ok: false` | `checks` 以降を流さず `complete` |

### 限界

この節の仕組みで確かめないものは次で、ここ 1 か所で宣言する。
- **固定のファイルの強さ。** 固定のファイルは実装の前に通るのが期待なので、argv に拾われないファイルや何も確かめないファイルも実装の前には緑に見える。強さは実装の後の変異で初めて確かめる。`T` が固定のファイルだけの単位では、変異が生き残れば開示するだけで直さない。`T` に変わるケースのテストと固定のファイルの両方を持つ単位（混ざった単位）では、固定のファイル自体の強さは確かめない。変異は単位ごとに判定するので、変わるケースのテストが変異を落とせば `killed` になり、何も確かめない固定のファイルでも complete に届く。混ざった単位の振る舞いは、変わるケースのテストの変異で確かめる。Issue の完了の条件は固定のファイルの強さを含まないので、この穴は受け入れる。変異の強さ（選んだ変異が固定の範囲を覆うか）は実行役の判断で、静的に照らさない。
- **何を固定したか。** 固定の範囲が基準の本文の範囲を覆うかは test の役の判断で、静的に照らさない。
- **戻す先の単位。** `after` の出来事の `unit` は固定のファイルを `tests` に持つ単位で、振る舞いを変えた原因が別の単位の実装なら、その単位の実装の差し戻しでは直らない。implement の `max_unit_rounds` で止まる。
- **読む単位はファイル。** 1 つの固定のファイルの中の一部のテストだけが落ちても、ファイルとして赤になる（#326 の限界と同じ）。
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

**通しのテスト。** 段の手での通しは `tests/loom-test-stage.test.mjs` と `tests/loom-full-stage.test.mjs` が確かめる。

**契約の変更が波及する既存のテスト。** `DESIGN_SCHEMA` の `units[].pins`、`ARCH_SCHEMA` の必須の `pins`、`VERIFY_STATUS_SCHEMA` の `before.pins` と `after` を足すと、設計の契約・方式設計の結果・verify の status を手で組む既存のテストの fixture は読み出しか形の照合で拒まれる。`unitFields` に `pins` が入るので、全ての単位の `design_hash` も変わる。次の fixture と偽の役の結果に `pins`（空の配列）・`before.pins`・`after: null` を足し、`design_hash` を手で書いた所は計算し直す。後方互換は書かない（agent-work）。
- design：`scripts/test-harness.mjs`・`core.test.mjs`・`flow.test.mjs`
- test：`scripts/test-harness.mjs`・`flow.test.mjs`
- implement：`scripts/test-harness.mjs`・`flow.test.mjs`
- verify：`scripts/test-harness.mjs`・`flow.test.mjs`
- ledger：`scripts/contracts.test.mjs`
- loom：`tests/loom-*.test.mjs` と retro・audit のテストのうち設計の契約か verify の status を組むもの（実装の段で `grep -rln "test_uses\|mutants:" plugins/loom tests` で数え直す）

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
| 各スキル | `SKILL.md` | verify：手順の `after` と出力の `before.pins`・`after`、回数の式に `1 + \|pins\|`。test：位置づけに固定のファイルを書くこと。design：方式設計の出力に `pins` |
| テスト | 上の「テストのケース」の置き場 | 上の表 |

### 却下した案

| 案 | 却下の理由 |
|---|---|
| 役割を test の契約のファイルごとの欄に置く（#326 の verify の design.md で予定した形） | path は方式設計の役が書く前に割り当て、test の役は割り当てられた path しか書けない。役割を test の役が後から付けると、振る舞い不変の基準に固定のファイルが無いことが、test の後の verify まで分からず、直すのに設計の差し戻しが要る。設計の契約に置けば方式設計の提出で拒め、test の契約も変わらない |
| 実装の後の緑を `T1` だけで確かめる | `T1` の失敗は `unit` を持てず、どの単位の実装を直すかが残らない（上の「足さない案との比較」） |
| `after` で落ちても `checks` を流す | 同じ失敗が `unit` の無い `check_failed` としてもう 1 件残るだけ |
| 固定のファイルを、単位の実装のファイルを除いた写しで流し、落ちることを実装の前に確かめる（固定のファイルの検出力） | argv に拾われないファイルと実装に触れないファイルは見つかるが、何も確かめないファイルは見つからず、単位の `paths` が新しいファイルだけのときは誤って拒む。実装の後の変異が同じ穴を単位ごとに見つけるので、流す回数を足さずに限界で宣言する |
| 実装の前に、実装の前の実装へ変異を当てて固定のファイルの強さを確かめる | 変異を選ぶ役が実装の前にいない。実行役を実装の前に起動すると、設計に `pins` がある run ごとに ＋1 体で、L1 の見積もり（増分 0）を越える。完了の条件にも要らない |
| 変異を scripts が機械的に作る（演算子や値の置き換え） | 対象の言語ごとの構文の扱いが scripts に要り、観測できる振る舞いを壊す編集かの判断ができない |
| 固定のファイルを `test_uses` に置く | test の役は `tests` しか書けず、`test_uses` のファイルは verify が個別に読まない |
| 固定のテストを書く段か役を足す | L1 の見積もり（増分 0）を越える。既にある test の役が同じ波で書ける |
| goal に固定の範囲の欄を足す | goal の詳細設計が「`invariant` に欄を置かない。変えない範囲は基準の本文が言い、どう固定するかは test の役が決める」と決めている |

### 未確認の前提

- test の役は何も実行しないので、固定のファイルの期待値を今の実装を読んで決める。初めの提出で今の実装で通る割合は確かめていない。

## 再現のテスト（#328）

loom.md「スキル test」「スキル verify」「スキル loom」の、不具合の修正で症状を先に再現し、同じ再現で直ったことを示す判断の細部（Issue #328）。この節を #328 の詳細設計の正本にし、design・verify・loom・goal の design.md はこの節を指して、自分の持ち場の変更だけを書く。#326・#327 の仕組み（固定したテストの argv、写し、`run-tests`、`before`、`after`、`pins`）を使い、並行する仕組みは作らない。新しく足すのは、設計の前に症状を示す段（`symptom`）と、再現のファイル（`repros`）の役割だけである。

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
| 修正の前に落ちたという記録が今の中身のものか | verify の scripts | 段の `before` を、テストのファイルの指紋が今と同じ結果だけで記録する |
| 再現のファイルが修正の後に通るか（同じ再現で直ったか） | verify の scripts | `after` の対象を `pins` ∪ `repros` に広げる。1 つずつ流し、落ちたら出来事 `verify_failed` を残す |
| 修正の後に通った記録が今の実装のものか | verify と loom の scripts | 段の `full` の記録（`VERIFY_AFTER`）のファイルの指紋を、手の確定と完了の前に今の repo と照らす |
| 症状が起きなかった基準の扱い | loom の scripts | `fix` の段 `analyze`。症状を動かして起きなかった（`command` のある `not_reproduced`）なら層 `goal` の指摘で run を `failed` で終える（loom の [fix.md](../../loom/references/fix.md#未再現の症状)） |
| 未再現の開示 | verify の scripts が `unseen` に入れる | `unseen` の `what` が基準、`why` の先頭が `未再現:` |

役は足さない。`symptom` の実行役は再現の基準があるときだけ 1 体（基準が複数でも 1 体が全てを担当する。#326 以前の `repro` の段と同じ）で、L1 の見積もり（loom.md「起動数への影響」の「設計の前の実行」の行）の範囲に収まる。再現のファイルの `before` は #326 の `1 + |T|` に含まれ、`after` は `1 + |pins ∪ repros|` 回になる。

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
- **未再現の読み方。** `not_reproduced` は、役が引き金の合成・条件の絞り込み・計測を試し尽くしても起きなかったこと（goal の「決定 5」）。`not_applicable` は実行できる対象が無いこと。どちらも `reproduced` でないので、修正を必須の成果に数えず（再現のファイルを要らなくし、修正の後の合格に数えず）、`unseen` に未再現として載せる。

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
- `statusOf`：`symptom` の行を出し、`repro` の行からは `origin: 'symptom'` を外す。`unseen` に、未再現の `symptom` の項目を `what` を基準、`why` の先頭を `未再現:` として入れる。
- `ledgerProblems`：mode の閉集合に `symptom` を足す。

### loom の扱い

- 症状の段は、`fix` の段 `analyze` の手 3 で流す。判定ごとの扱いは loom の [fix.md](../../loom/references/fix.md) が持つ。`create` は症状の段を持たないので `reproIds` が空になり、再現のファイルの役割を割り当てない。
- goal に再現の基準があれば、`expand-todo` は段 `test` を外す指定を拒む。
- 段 `test` の手 4 の `before` で再現のファイルが実装の前に通れば、層 `test` の指摘になり手 1 へ戻る（症状を示さないテストでは進めない）。
- 段 `impl` の手 4 の `full` の `after` で再現のファイルが落ちれば、層 `impl` の指摘で差し戻る（直らない変更を通さない）。

### 共有の判定（ledger の pure）

複数のスキルが同じ答えを要るものを、ledger の公開 API の pure に置く（`pinSets` と同じ類。実体は `ledger/scripts/api.mjs`、名前は `SURFACE.pure`、意味は `ledger/references/api.md`）。引数だけを読み、投げない。

| 名前 | 返すもの |
|---|---|
| `reproIds(goal, verifyStatus = null)` | 引数が goal だけなら、goal の `kind: 'repro'` の基準の id。`verifyStatus` があれば、その `symptom` の行で `goal_version` が goal の版と同じかつ `verdict === 'reproduced'` の基準の id だけ |
| `reproSets(units)` | `{ repros }`。`repros` の和（path の順） |
| `unitRepros(goal, unit)` | `repros` を持つ単位の、`covers` にある再現の基準の `{ id, text, symptom }` |

### 拒否と停止の一覧

| 場面 | 結果 |
|---|---|
| `symptom` の項目の提出が `repro` の段の形か証拠の照合に合わない | 提出を拒む（`rejected_output`）。試行上限で `needs_input` |
| 方式設計が再現の基準に `repros` を置かない、`repros` が `tests` に無い など | 方式設計の提出を拒む |
| 再現のファイルが修正の前に通った | 段 `test` の指摘。手 1 へ戻る |
| 再現のファイルが修正の後に落ちた | 段 `impl` の指摘。差し戻る |
| 再現のファイルの修正の後の結果を確かめられない | 段の `full` の記録を拒む |
| 症状が起きなかった | `fix` の段 `analyze` の判定（上の「loom の扱い」） |

### 限界

- 症状が起きたことは実行役の判断で、scripts が照らすのは証拠のファイルが実在し空でないことまで（既存の `repro` と同じ）。実行役が症状の面を取り違えても scripts は見つけない。再現のテストが同じ面を見ていることも、test の役の判断に残る（goal の詳細設計の決定と同じ）。変異で検出力は確かめるが、症状の面との一致は確かめない。
- `symptom` の行は goal の版に結ぶので、goal を直した後は流し直す（design の途中で版が変わる run は新しい stateDir でやり直す）。
- create では修正前の失敗の証拠を取らない。
- 実装の後の再現は `after` のテストが担い、実装の後の実行役による再現（`repro` の段）は audit の指摘のためのまま。「同じ再現で直った」は、テストの argv が示す。

### テストのケース

- ledger：`reproIds`・`reproSets`・`unitRepros` の入出力と投げないこと、`SURFACE.pure` への登録、`DESIGN_SCHEMA` の `repros`、`VERIFY_STATUS_SCHEMA` の `mode`・`symptom`。
- design：上の表の各行を拒む。`reproIds` が空なら `repros` を要求しない。
- test：`query` が `repros` と症状を渡す。
- verify：`symptom` の mode の台帳が基準を足す。提出が受け入れられると行が出る。`not_reproduced` は `unseen`。goal の版で鍵を結ぶ。`after` が `repros` を流し、落ちたら `ok: false`。
- 通し（`tests/loom-full-stage.test.mjs`）：再現の基準つきの `fix` が、修正前の失敗と修正後の成功の記録を持って complete になる。実装の後も落ちれば差し戻る。

### 変えるファイル

- ledger：`api.mjs`（pure）、`contracts.mjs`（スキーマ）、`references/api.md`、`surface.test.mjs`、`contracts.test.mjs`。
- design：`design-core.mjs`（`unitFields`）、`design-cli.mjs`（`reproIds` の導出）、`workflows/design-run.js`（`ARCH_SCHEMA`・`GUIDES.arch`）。拒否は ledger の `unitFileProblems`。
- test：`test-cli.mjs`（`query`）、`workflows/test-run.js`（`GUIDES.tests`）、`test-core.mjs`（単位の写し）。
- verify：`verify-core.mjs`、`verify-cli.mjs`、`workflows/verify-run.js`（`GUIDES.repro`）。

### 却下した案

| 案 | 却下の理由 |
|---|---|
| 症状の段を新しい役か新しい契約にする | 実行役の `repro` の段が同じ形（基準 1 件に 1 件の結果と、後片付けの後も残る証拠）を既に持つ。鍵だけが違う |
| `symptom` の結果の鍵を実装の指紋のままにする | 実装の前には指紋が無く、実装の後に鍵が合わず、「修正前の失敗」の証拠が実装の後に古くなる |
| 再現のファイルを `pins` に入れる | `pins` は修正の前に通ることが期待で、再現のファイルは落ちることが期待。役割が逆で、`before` の期待も、固定のファイルの読みも壊れる |
| 再現のファイルを test の契約の欄にする | #327 と同じ理由（方式設計の提出で拒むために、設計の契約が持ち主） |
| 再現のファイルの修正の後の通りを `T1` だけで確かめる | #327 と同じ。`T1` の失敗は `unit` を持てず、どの単位の実装を直すかが残らない |
| create でも症状を示す段を流す | 起こす症状を持つ今の実装が無い（loom.md） |

### 未確認の前提

- 実行役が症状の面（利用者が見た経路）で再現するか、test の役が同じ面でテストを書くかは、確かめていない。面の取り違えは再現のファイルが修正の前に通るか、落ちたまま通らない（差し戻し）ことで見つかるが、両方とも取り違えると見つからない。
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
