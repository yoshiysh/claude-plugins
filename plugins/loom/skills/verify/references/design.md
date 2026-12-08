# verify の詳細設計（S7）

loom の S7（Issue #282）の検証スキル `verify` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル verify」「S7 verify」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`run-checks`・`ingest`・`repro`、#326 の `before`・`full`・`run-tests`）・Workflow 呼び出し・止まったとき・出力・役とモデル |
| `references/design.md` | この文書 |
| `scripts/roles.json` | `runner` 1 役（`sonnet` / `high` / `context_tokens: 1000000`） |
| `verify-run.js`（未公開の間は `scripts/`、公開後は plugin の `workflows/`） | Workflow source（`meta.name: 'verify-run'`）。`<ledger-checks>`・`<wave-loop>` の正本写し、`E2E_SCHEMA`（#326 で `reasons`・`mutants` を足す）・`REPRO_SCHEMA`・`shapeProblems` と実行役の手引き |
| `scripts/verify-core.mjs` | 台帳を読み書きしない処理（`parseCheckArgv`・`syncDesignInfo`・`addReproFindings`・`submitE2e`・`submitRepro`・`questionsOf`・`decide`・`statusOf`・`ledgerProblems`） |
| `scripts/verify-cli.mjs` | CLI（`init`・`next`・`run-checks`・`ingest`・`claim`・`query`・`submit`・`repro`・`before`・`full`・`run-tests`・`answer`・`dismiss`・`config`・`hint`・`status`）。`openLedger`・`readContract`・`listContracts`・`hashFiles` を使う。`before`・`full`・`run-tests` は「[テストの検出力（#326）](#テストの検出力326)」 |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- 兄弟のコードは `../../ledger/scripts/api.mjs` のみを名前つき静的 import（INV-1）。
- 台帳と契約は `openLedger(import.meta.url, stateDir)` と `readContract` / `listContracts` のみを使う（INV-2・INV-3）。
- `stateDir/verify/` 配下のログ書出と証拠ファイルの実在・非空照合は `H.writeOwn`・`H.readOwn` 経由で行い、`stateDir` を `node:fs` で直接触らない（INV-2）。#326 の写し（`stateDir/verify/work/`）も `H.copyIn`・`H.removeOwn`・`H.readOwn`・`H.writeOwn` だけで作り変える。

## 処理の流れ

1. **実装指紋の同期**: `init`・`repro`、および `pending` が無い（または `checks` 待ちの）ときの `next` 冒頭で `KIND.DESIGN` を読み、全所有ファイルの現在ハッシュから `impl_key` を算出する（設計契約が無い単独利用時は `null`）。`e2e` / `repro` の呼び出しが開いている間の `next` は同期せず同じ呼び出しを返し、再同期は `ingest` で閉じた後の `next` で行う。`impl_key` が前回実行時から変わると `checks`・`e2e`・`mutants`・`repro` は自動で再実行対象になる。実装の前の実行（`before`）は `impl_key` でなくテストの指紋で古さを決める（「[テストの検出力（#326）](#テストの検出力326)」）。
2. **check の実行（`run-checks`）**: `--check` で固定された argv 配列（空でない文字列配列）を lock の外で `spawnSync(argv[0], argv.slice(1), { cwd: repo, timeout: CHECK_TIMEOUT_MS, maxBuffer: 64MB })` により **shell なし** で流す。実行前後に `impl_key` が変わった場合はログを上書きせず `pending` を破棄して記録を拒否する（次の `next` で新しい `impl_key` から再開できる）。再確認を通ったログだけを `H.writeOwn('checks/<id>.log', out)` に保存し、終了コード非 0 があれば `check_failed` イベントを残す。`checks` が落ちた場合は `e2e` へ進まず `complete`（`checks.passed: false`）として返し、上流の `retro` に渡す。
3. **通しの実行（`e2e`）と後片付け後の証拠照合・repo 改変拒否**:
   - `checks` が全通過（または `--check` 未指定）なら `step: 'e2e'` を返し、実行役（`runner`）が成果物を利用者と同じ経路で通し実行して `stateDir/verify/evidence/` に証拠を残し、作業用一時資源を後片付けして `submit` する。
   - 波の開始時に `hashFiles` で全所有ファイルのハッシュを `P.before` に記録し、`submit` と `closeWave` で `outsideChanges(P.before, new Set())` により検証中の repo 改変を拒否する。
   - `outcome` が `passed` または `failed` のときは、`cleanup_done: true` と 1 件以上の証拠が必須で、CLI が各証拠パスを `evidence/` 配下の相対パスへ正規化して `H.readOwn(rel, { noFollow: true })` で**後片付け後も実在し空でない通常ファイルであること**を照合する。消えていれば受理しない。
   - 実行するものが無い成果物（文書だけ等）は `outcome: 'not_applicable'` として理由を添えて開示する。
   - `outcome === 'failed'` が受理された場合は `verify_failed` イベントを記録する。
4. **振る舞いの指摘の再現（`repro`）**:
   - `init --mode repro` または `repro` コマンドで、`KIND.AUDIT_STATUS`（または `--file`）にある `claim_kind === 'behavior'` かつ `evidence_level < 4` の確定指摘を取り込み、`step: 'repro'` で実行役が再現を試みる。
   - `verdict === 'reproduced'` のときは `evidence_level` が `4` または `5`、`command` 非空、`cleanup_done: true`、かつ 1 件以上の証拠が `H.readOwn(rel, { noFollow: true })` で実在・非空であることを照合する。`not_reproduced` / `not_applicable` は `evidence_level <= 3` であることを照合する。`impl_key` が変わると旧実装の結果は無効化され、再再現対象となる。
5. **契約の出力**: `out/verify/status.json`（`KIND.VERIFY_STATUS`）は `init`・`next`・`run-checks`・`run-tests`・`ingest`・`repro`・`before`・`full`・`answer`・`dismiss`・`config` で台帳を保存したときに書き出す。未回収の `pending` をそのまま返す `next`、追加が 0 件の `repro`、および `claim`・`submit` は書かず、`submit` で更新した結果は次の `ingest` で写る。

## テストの検出力（#326）

loom.md「スキル verify」の、実装の前のテストの実行とテストの検出力の細部（Issue #326）。test が実装より先に書いたテストが、実装の前に落ちること、実装の後に振る舞いを壊す変異で落ちることを確かめる。流す・記録する・照らすのは scripts、落ちた理由の判定と変異の選び方は実装の後の実行役（`runner`）で、役は足さない（loom.md「起動数への影響」の 0）。loom の並びと関門は [loom の詳細設計](../../loom/references/design.md#テストの検出力326)、テストのファイルの置き方（`tests` と `test_uses` の分け方）は [design の詳細設計](../../design/references/design.md#テストのファイルの置き方326) が持つ。

### 固定するテストの argv

- 利用者は run の始めにテストの argv を 1 つだけ固定する。loom の `init --test '<JSON 配列>'` で受け、loom が verify の `init --test` に渡す。形は `--check` と同じ（空でない文字列の配列、shell なし）。scripts は argv に path も旗も足さず、変えるのは `cwd` だけ。
- テストの argv が無い run では、この節の実行（実装の前の実行と変異）をせず、status の `unseen` に「テストの argv が無いので、テストの検出力を確かめていない」を載せる。
- 実装の後は、テストの argv を check の最後（id `T1`）として `run-checks` で repo のまま流す。落ちたら今の `check_failed` の経路に乗り、新しい失敗の経路を作らない。
- `stateDir` が repo の中にあると写しが自分を写すので、loom の `init --test` が `openLedger(import.meta.url, stateDir, { outsideOf: repo })` で先に拒む。verify は照らさず、単独で呼んで `stateDir` が repo の中なら `copyIn` の「置き場が `srcAbs` の中にあれば拒む」で `readable: false` になる（照らす所を増やさない）。

**verify の SKILL.md に書く文（利用者が `--test` を渡すかを決めるため。loom の SKILL.md はこの文を指す）。** 「`--test` を渡すと、テストの argv を、実装の前に `1 + |T|` 回、実装の後に変異のために最大 `1 + 6U` 回流す（`T` は書いたテストのファイルの数、`U` は code の単位の数。1 回の時間を S とすると、実装の前は `(1 + |T|)·S`、変異は `≦ (1 + 6U)·S`）。`run-tests` の始めに 1 回、repo の `.git` を除いた木を `stateDir` に写す。」

### 写しの置き場と INV-2

実装の前の実行と変異は、repo を変えずに `<stateDir>/verify/work/` の写しで流す。写しは run の `stateDir` と寿命が揃い、証拠のログと同じ置き場に残る。`run-tests` の始めに `H.removeOwn('work')` してから `H.copyIn(repo, 'work', { exclude: ['.git'] })` で作り直し、前の回の写しを使わない。

| 何を | どの口で |
|---|---|
| repo の木を写しへ取り込む・1 ファイルを戻す | ledger に足す `H.copyIn(srcAbs, dstRel, { exclude })`（下）。何も返さない |
| 写しからテストのファイルを除く・写しを消す | ledger に足す `H.removeOwn(rel)`（下） |
| 写しの path（`cwd` に渡す） | 既にある `H.ownPath('work')` |
| 変異を当てる | `H.readOwn` で写しの実装のファイルを読み、置き換えて `H.writeOwn` で書く（実装のファイルは文字列で扱える前提。「限界」） |
| テストの argv を流す | `spawnSync(argv[0], argv.slice(1), { cwd: H.ownPath('work'), timeout: CHECK_TIMEOUT_MS, maxBuffer: 64MB })` |
| ログ | `H.writeOwn('tests/<run の id>.log', out)` |

**ledger に足す口。** どちらも手がかり（`Ledger`）の操作で、`api.mjs` の export は増えず `SURFACE` は変わらない。api.md の「`Ledger` の操作」の表に足す。
- `copyIn(srcAbs, dstRel, { exclude = [] })`（返り値なし）：外のファイルか木を、自分の置き場の `dstRel` へ写す。`dstRel` の照合は `writeOwn` と同じ。実行の権限を保つ。`exclude` は `srcAbs` からの相対 path。自分の置き場が `srcAbs` の中にあれば拒む。symlink は、realpath が `srcAbs` の木の中に解けるものだけを link のまま写す。木の外に解ける symlink（外を指す、壊れている）が 1 つでもあれば、何も写さずに `LedgerError`（`outside_link: <srcAbs からの相対 path>`）で拒む。写しの中に外を指す link を作らず、ledger の「外へ書かない」保証の外へ子プロセスが書く経路を作らないため。path を返さないのは、INV-2 の静的な検査が「手がかりの操作の返す path」を `node:fs` に渡すことを違反にするとき、操作ごとに返す path を増やさないため。置き場の中の path は今の `ownPath` 1 つから得る。
- `removeOwn(rel)`：置き場の中のファイルか木を消す（無ければ何もしない）。照合は `writeOwn` と同じで、symlink を辿らない。

- `copyIn` が拒んだ回（`outside_link`、または置き場が repo の中）は、その実行（`before` か `mutants`）を `readable: false` にし、`unseen` に「repo を写せない: `<理由と path>`」を載せる。`blocked` にしない（利用者の repo の形で、やり直しても変わらず、合格にも失敗にも数えないため）。
- INV-2 の静的な検査は `node:fs` の関数の path の引数だけを見るので、`spawnSync` の `cwd` に `ownPath` を渡すことは検査の外にある。scripts が `stateDir` のファイルを開くのは上の ledger の口だけで、規則（ledger を通さずに `stateDir` のファイルを開かない）は守られる。テストの子プロセスが写しの中に書くのは scripts の書き込みでなく、INV-2 の実行のテスト（書いたファイルが自分の置き場の中だけ）にも写しの中として入る。
- 写しを `spawnSync('cp', ...)` で作らない。検査は通るが、ledger を通さずに `stateDir` へ書く抜け道になる。`writeOwn`（`String(text)` で書く）で写すと、バイナリのファイルと実行の権限が壊れる。写しを tmpdir に置く案は、写しの寿命が run と揃わず、ログと離れるので退けた。

### 各テストの結果の読み方

固定した argv の結果は、終了コードの 0 か 0 以外かだけで読む。どのテストのファイルの結果かは、写しに置くファイルを変えて流し、置いたファイルで決める。テストの道具ごとの出力の違いは扱わない（出力の形を読む案は、形ごとの parser と報告の旗・報告の path を利用者に固定させる必要があり、結果を契約の path に結ぶ欄が道具によって出ないので退けた）。

- **読む単位はファイル。** test の契約（`out/test/status.json`）の `code` 単位の `tests_hash` の `path` が鍵になる。切り替える集合 `T` は、全ての単位の `tests` の和から、どれかの単位の `test_uses` にあるファイルを除いたもの。`test_uses` にあるファイル（補助と、今回の変更で期待が変わらない既存のテスト）は常に写しに置き、個別には読まない。どのファイルを `tests` と `test_uses` のどちらに置くかは方式設計の役が決める（design の詳細設計）。
- **指紋で照らす。** 照らす集合は全ての単位の `tests` の和（= test の契約の `tests_hash` の鍵）だけ。`test_uses` の残り（実装のファイルと既存のテスト）は契約に hash が無いので照らさない（実装のファイルは `impl_key` が照らす）。`run-tests` は、lock の中で流す前に、repo のその集合の hash（`hashFiles`）が test の契約の `tests_hash` と一致し、`impl_key` が `pending` の鍵と同じことを照らす。違えば流さず、`blocked`（`cause: 'input'`、理由「テストのファイルが test の契約の指紋と違う」）で止まる。test の契約と repo が食い違ったままで、やり直しても直らないため。流した後に lock の中で同じ照合をし直し、違えば（流している間に repo が変わった）今の `run-checks` と同じく記録せずに `pending` を捨て、次の `next` から回復する。写しは `copyIn` で repo から作るので、照らすのは repo の側だけでよい。
- **比べる元。** `T` を全て除いた写しで流した結果を比べる元（baseline）にする。比べる元が 0 以外で終わったら、その実行の結果は読めないとし（`readable: false`）、個別の実行をせず、`unseen` に理由とログの path を載せる。合格にも失敗にも数えない。
- **記録は最後に 1 回。** 1 回の `run-tests` の全ての実行を流し終えてから、lock の中で記録する。途中で止まると、次の `run-tests` は始めからやり直す（「限界」）。

### 実装の前の実行（`before`）

| 順 | 写しの状態 | 読むこと |
|---|---|---|
| 1 | `T` を全て除く | 比べる元。0 以外か時間切れなら `readable: false` で終わる |
| 2 | `T` のうち 1 ファイル `f` だけを戻す（`f` ごとに、`T` の path の順） | `f` の終了コード。終わったら `f` を除く |

**時間切れ。** `spawnSync` の結果に `error`（`ETIMEDOUT` など）か `signal` があれば、その実行は終了コードを持たない（`code: null`）。scripts が静的に分かるので、`f` の行は `ok: null` にして `unseen` に「時間切れか signal で終わった: `<f>`」を載せ、出来事を残さず、落ちた理由も問わない。テストの欠陥と決められないものを差し戻しに使わないため。

- **規則。** L3 の `T` のファイルは全て、今回の変更で期待が変わる設計のケースのテストで、実装の前に落ちる（0 以外）ことを求める。合うものは `ok: true`。0 で通ったものは `ok: false` で、出来事 `test_failed`（`unit`・`ref: f`、本文「実装の前に通った: `<f>`」）を残す。#327 の固定のテストと #328 の再現のテストは、test の契約にファイルごとの役割の欄を足し、役割ごとの期待（固定は通る、再現は落ちる）をこの表の 2 の行に足すだけで同じ仕組みに載る。L3 では役割が 1 つしか無いので欄を足さない。
- **差し戻しの経路。** test は何も実行しないので、提出の時に検出力を照らして拒むことはできない（test の submit で拒む案はこのため退けた）。verify は出来事を残して `complete` で止まり、loom が実装の前の関門で retro を呼ぶ（[loom の詳細設計](../../loom/references/design.md#テストの検出力326)）。テストの欠陥か、ケースが今の実装で既に満たされているか、期待の変わらない既存のテストを `tests` に置いた（design の手引きに反した）かは、retro の probe が決める。後の 2 つは設計の層で、design の差し戻しで直る。verify はどれとも決めない。
- **create。** 実装のファイルがまだ無い（`hashFiles` は null を返し、`impl_key` は計算できる）ので、設計のケースのテストは import の失敗などで落ちるのが普通で、この実行は落ちた理由を確かめない。それでも、実装が無いのに通るファイル（固定した argv に拾われない、実装に触れない、何も確かめない）を空振りとして見つける。落ちた理由は実装の後に実行役が、このときのログを読んで判定する。
- **一度だけ。** loom は実装が始まる前（implement の status が無い間）だけこの実行を呼ぶ。実装の後に書き直したテストは実装の前の結果を持たず、変異だけで確かめる（「限界」）。

### 実装の後（`full`）の変異と落ちた理由

並びは今の `checks → e2e` に `mutants` を足して `checks → e2e → mutants → repro` にする。`e2e` の実行役（既にある 1 体）が同じ提出で次の 2 つを足し、`mutants` は scripts だけが流す。実行役に変異の結果を読ませる 2 回目の波は作らない（作ると 1 体増える）。

**落ちた理由（`reasons`）。** 実装の前の結果のうち、`readable` で、`ok: true`（0 以外の終了コードで落ちた）で、`hash` が今の test の契約のそのファイルの hash と同じで、まだ判定の無いファイルごとに 1 件、`{ path, verdict: 'intended' | 'defect' | 'environment', quote }` を出す。

| `verdict` | 意味 | 扱い |
|---|---|---|
| `intended` | 設計のケースの振る舞いが無いことで落ちた。create では、設計がその単位の `paths` に置く実装のモジュールや関数がまだ無いことによる import の失敗を含む | 記録だけ |
| `defect` | テストの欠陥で落ちた（構文の誤り、設計に無い path の import、テスト自身の fixture の誤り、期待値の誤り） | 出来事 `test_failed`（`unit`・`ref: path`、本文「実装の前にテストの欠陥で落ちた: `<path>`」）→ retro → test の差し戻し |
| `environment` | テストの外の環境で落ちた（依存の欠け、権限、外部の資源、写しの環境） | `unseen` に載せ、出来事を残さない |

- create の import の失敗を `intended` に数えるのは、実装より先に書いたテストは、実装が置かれるモジュールを import して落ちるのが設計どおりの落ち方で、それを数えないと create の設計のケースのテストは全て「落ちていない」になるため。実装が置かれない path の import は `defect`。
- `environment` を差し戻さないのは、テストを書き直しても直らず、正しい run が test の `max_unit_rounds` を使い切るため。時間切れは scripts が `code: null` で先に分けるので、実行役は判定しない。
- `quote` はそのファイルの実装の前のログに逐語であること（`<ledger-checks>` の `quoteProblem`）を CLI が照らす。

**変異（`mutants`）。** `code` 単位ごとに 0 件以上 `MAX_MUTANTS_PER_UNIT`（3）件以下の `{ unit, path, find, replace, why }` を出す。変異は、設計のケースの観測できる振る舞いを壊す最小の編集（誤った値、効果の抜けか重なり）で、`why` に壊すケースと振る舞いを書く。CLI が提出のときに照らすもの：`path` がその単位の `paths` にある（1 つのファイルは 1 つの単位だけが持ち、`tests` と重ならないので、テストのファイルには当たらない。依存先の単位の実装のファイルが `test_uses` に入っていても、持ち主の単位の変異として当てられる）。`find` が空でなく、repo のそのファイルにちょうど 1 回現れる。`replace` が `find` と違う。テストの argv が無いか実装の前の結果が読めないときは `reasons` が空、テストの argv が無いときは `mutants` が空。`T` のファイルを持つのに変異が 0 件の単位は、`unseen` に「単位 `<id>` に変異を当てていない」を載せる（当てる先が無い単位を拒むと、実行役の提出が `MAX_ATTEMPTS` まで拒まれ続けるため）。

**流し方（変異ごと）。** 先に変異を当てない写しで流し、0 以外か時間切れなら `mutants.readable: false`（写しが元と同じに動かない）として `unseen` に載せ、変異を流さない。

| 順 | 写しの状態 | 終了コード | 判定 |
|---|---|---|---|
| 1 | 変異を当て、全てのファイルを置く | 0 | `survived`。出来事 `test_failed`（`unit`、本文「変異が生き残った: `<unit>`」） |
| 1 | 同上 | 時間切れか signal | `unattributed` |
| 2 | 1 が 0 以外のとき、その単位の `T` のファイルを除く | 0 | `killed`（その単位のテストが落とした） |
| 2 | 同上 | 0 以外か時間切れ | `unattributed`（他のテストか、全てを落とす変異か、時間切れ。`unseen` に載せ、合格にも失敗にも数えない） |

各変異の後に、写しの実装のファイルと除いたファイルを `copyIn` で repo から戻す。全てのテストを落とす変異（構文の誤りなど）は 2 で `unattributed` になり、`killed` に数えない。その単位の `T` のファイルが 0 件なら 2 を流さず `unattributed` にする。

**内部だけの変更で通る側。** loom.md の取り込みの表のとおり、テストを書く役の判断に置き、実行では確かめない（[test の詳細設計](../../test/references/design.md#テストの検出力326)）。内部だけの編集が観測できる振る舞いを全て保つかはそれ自体が判断で、落ちても、テストが実装に縛られているのか編集が振る舞いを変えたのかを scripts が分けられないため。この性質は「限界」で確かめていないものとして宣言する。

### 契約（`out/verify/status.json`）

`VERIFY_STATUS_SCHEMA` を次のように変える（ledger の api.md「登録する種類」の `VERIFY_STATUS` の行も同じ）。

| 欄 | 形 |
|---|---|
| `mode` | `'before' \| 'full' \| 'repro'`（最後に頼まれた実行） |
| `before` | null か `{ tests_hash: [{ path, hash }], readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, hash, code: int \| null, log, ok: bool \| null, reason: null \| { verdict: 'intended' \| 'defect' \| 'environment', quote } }] }`（`code: null` は時間切れか signal） |
| `mutants` | null か `{ key, readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, why, verdict: 'killed' \| 'survived' \| 'unattributed', logs: [log] }] }` |

- `before.tests_hash` は実行に使った test の契約の `tests_hash` の和（path の順）。loom はこれと test の契約を比べて、実装の前の実行をもう一度呼ぶかを決める（同じ hash の関数を 2 つのスキルに書かない）。
- `before.results[].hash` は流したときのそのファイルの hash。実装が始まった後は実装の前の実行をし直さないので、test の差し戻しでファイルが変わっても古い結果が残る。読む側（loom の「落ちた」、実行役の `reasons`）は、`hash` が今の test の契約のそのファイルの hash と同じ結果だけを数える。
- `ok` は L3 では `code !== 0` と同じ（`code: null` なら null）だが、期待を持つのは verify で、loom が期待を導き直さないように欄で渡す（#327 で期待が 2 つになっても loom は変わらない）。
- `mutants.key` は流したときの `impl_key`。今の `checks.key`・`e2e.key` と同じく、実装が変わったら古い。
- 落ちた理由の判定は実装の前の結果に付ける（`before.results[].reason`）。判定するのは実装の後だが、判定の対象は実装の前のログで、そのファイルが変わらない限り実装が変わっても有効なため。
- 欄の名前 `before`・`mutants` は goal の基準の種類（`repro`・`invariant`・`numeric`・`none`）と重ならない。verify の今の `repro`（audit の振る舞いの指摘の再現）は #325 より前からの名前で、ここでは変えない。
- 実装の前の結果を `checks` に入れない。loom の `verifyHasFailure` と `vFullDone` が `checks` を実装の後の結果として読むので、期待どおりの失敗で retro が走り、実装の前に full が済んだと読まれる。

### CLI

| コマンド | 変わること |
|---|---|
| `init` | `--test`（任意、1 つ）を足す。`--mode` に `before` を足す。`stateDir` が repo の中かは照らさない（loom の `init --test` が照らす。単独で呼んだときは `copyIn` が拒み `readable: false`） |
| `before` | 既にある台帳に実装の前の実行を頼む（`repro` と同じ形）。`mode` を `before` にする。test の契約が無いか `complete` でなければ拒む |
| `full` | 既にある台帳に実装の後の検証を頼む。`mode` を `full` にする（実装の前の実行で台帳を開いた run のため） |
| `next` | `step: 'before'`・`step: 'mutants'` を返す。`decide` の順は `before` → `checks` → `e2e` → `mutants` → `repro`。`before` が待ちになるのは、`mode` が `before` で、テストの argv があり、`before` が null か `before.tests_hash` が今の test の契約の `tests_hash` の和と違うとき |
| `run-tests` | `pending` が `before` か `mutants` のとき、上の表のとおり流して記録する。`run-checks` と同じく lock の外で流す。流す前と後の照合は「各テストの結果の読み方」の「指紋で照らす」 |

`mutants` の `pending` は、`e2e` が受理され（`outcome` によらない）、`mutants.key` が今の `impl_key` でなく、テストの argv があるときに立つ。出来事は全て、`run-tests`（`before`・`mutants`）と `submit`（`reasons` の `defect`）で残す。

### 出来事と retro

出来事の種類は retro の閉集合に既にある `test_failed` だけを使い、`unit` を必ず付ける（1 つのファイルに結べるときは `ref` にその path）。本文は run ごとに変わる値（ログの path・変異の中身）を含めない固定の文にする。retro の `causeKeyOf` は他のスキルの出来事の鍵を本文の指紋で作るので、本文が変わると同じ失敗が別の原因に見え、同じ前提で 2 回落ちたら前提を確かめる仕組みが働かないため。ログと変異の中身は status の `results` に置く。

今の retro の `collectFromOtherStatuses`（`retro-core.mjs:105`）は、他のスキルの出来事を全て `test: false`・層 `実装` で取り込み、戻す先が `unit_impl` になる。#326 で、`kind === 'test_failed'` の出来事を `test: true` で取り込むように変える（[retro の詳細設計](../../retro/references/design.md#処理の流れ) の 1）。層は `実装` から probe の原因で上げられるだけなので、行き先は `unit_test`・`unit_design`・`arch`・目標か利用者のどれかで、`unit_impl` と `notes` にはならない。

### 流す回数と上限

テストの argv を流す回数は、実装の前が `1 + |T|`、変異が `1 + Σ（変異ごとに 1 か 2）≦ 1 + 2 × 3 × U`（`U` は code の単位の数）。どれも scripts の実行で、起動数に数えない。1 回ごとに `CHECK_TIMEOUT_MS` で切る（切れたときと signal で終わったときは `code: null` にし、0 以外とは読まない。「実装の前の実行」の「時間切れ」）。毎回の `run-tests` の前に `.git` を除いた repo の木を写す。反復は、実装の前の関門の差し戻しが test・design の `max_unit_rounds` で、実装の後の差し戻しがそれに加えて loom の周の上限で止まる（loom の詳細設計）。

### 限界

この節の仕組みで確かめないものは次で、ここ 1 か所で宣言する（skill-design-patterns「機械で確かめる」の、検出力を確かめていない検査を検証済みに数えない行）。
- **読む単位はファイルまで。** 1 つのファイルの中で 1 つのテストだけが空振りしても、他が落ちれば実装の前の実行では見えない。ケースごとの検出力は変異で確かめる。
- **道具がファイルの有無でテストを見つけること。** argv か設定がファイルを名指す道具、テストが 0 件で 0 以外を返す道具（create の比べる元）、テストのファイルを除くと他が壊れる道具は、比べる元が落ちて `readable: false` になる。
- **写しが元と同じに動くこと。** 絶対 path・`.git`・生成物・依存の置き場に頼るテストは、写しで違って動きうる。変異を当てない写しが落ちれば `readable: false` で開示する。repo の外を指す symlink がある repo は写さず、`readable: false` で開示する。
- **時間。** 写しの大きさ（依存の置き場を含む）と S は見積もっていない。記録は `run-tests` の最後に 1 回なので、途中で止まると始めからやり直す。
- **内部だけの変更で通ること。** テストを書く役の判断で、実行では確かめない。
- **実装の後に書き直したテスト。** 実装の前の結果を持たず（`hash` が合わず）、落ちた理由を判定しない。変異だけで確かめ、`unseen` に載せる。
- **実装のファイルは文字列として置き換えられること。** 当てる先の無い単位は変異 0 件として `unseen` に載る。

### Issue #326 の論点への答え

| 論点 | 答え |
|---|---|
| 実装の前の規則と差し戻しの経路 | 「実装の前の実行」の規則。提出は拒まず、出来事 → loom の実装の前の関門 → retro → test か design の rework（周は使わず、test・design の `max_unit_rounds` で止まる。loom） |
| 変異を当てる先と INV-2 | 「写しの置き場と INV-2」 |
| 内部だけの変更で通る側 | 「実装の後の変異と落ちた理由」の最後の段落。実行では確かめない |
| update で既に満たされているケース | verify は出来事を残すだけ。retro の probe が設計の層と判じれば `unit_design` でケースを直し、目標の層なら利用者に返る。テストの層と判じて書き直しても通り続ければ、同じ鍵で 2 回落ちた後に前提を確かめ、上の層か利用者へ上がる（loom）。期待の変わらない既存のテストは、そもそも `test_uses` に置いて `T` に入れない（design） |
| create で照合が何も確かめないこと | 空振り（実装が無いのに通る）は見つける。落ちた理由は実装の後に判定する（「実装の前の実行」の create） |
| 実行の権限と test の scripts | test の役も scripts も何も実行しない（loom.md「スキル test」、`test-cli.mjs` に子プロセスを起こす呼び出しは無い）。loom.md「スキル verify」の「実行の権限を verify だけに置く」は audit との対比の文で、固定した argv の実行を全て verify の scripts に集める次の文と合わせて、この節の実行も verify の scripts が持つ |
| 「verify が落ちた後に retro」の「落ちた」 | [loom の詳細設計](../../loom/references/design.md#verify-が落ちたの読み分け) で定義する |
| 固定した argv の結果から各テストの結果を指紋で読む方法 | 「各テストの結果の読み方」。道具ごとの出力の違いは扱わず、終了コードだけを読む |

**Issue 本文の「やること」と「完了の条件」。** ずれのある行は、設計の合格の後に Issue 本文を直す。

| Issue の項 | 満たす所 | Issue からのずれ |
|---|---|---|
| やること：実装より前に書いたテストを流し、意図した理由で落ちることを単位ごとに記録する | 「実装の前の実行」（流す・`ok`）と「落ちた理由」（`reasons`）。記録は `out/verify/status.json` の `before.results` | 落ちた理由を判定するのは実装の後の実行役（loom.md の決定）。Issue 本文を直す |
| やること：構文エラー・import の失敗・環境の不備は「落ちた」に数えない | 構文の誤りと設計に無い path の import は `defect`、環境は `environment`、時間切れは `code: null`。どれも `intended` に数えない | create で、設計が置く実装のモジュールが無いことによる import の失敗は `intended` に数える（「落ちた理由」の 1 つ目の理由）。Issue 本文を直す |
| やること：実装の後に、振る舞いを壊す変異でテストが落ちることを確かめる | 「実装の後の変異と落ちた理由」 | なし |
| やること：実装の前に落ちないテストと、変異で落ちないテストは差し戻す | 出来事 `test_failed` → retro → test の rework（loom の関門と、実装の後の `verify` の関門） | 提出の時に拒むのでなく、retro を通して差し戻す（test は何も実行しない。loom.md の決定）。Issue 本文を直す |
| 完了：実装の前に落ちないテストが受理されないことを、通しのテストで示す | 下の「通しのテスト」の 1。loom が implement へ進まず、test の rework に戻ることで示す | 「受理されない」を「implement へ進まず差し戻される」と読む。差し戻しの後も同じ中身のテストのまま（指紋が変わらない）なら、詰まらせずに implement へ進み、そのファイルを loom の `unseen` と報告に「実装の前に落ちなかったまま進んだ」と開示する（loom の詳細設計の「関門」）。Issue 本文を直す |
| 完了：変異で落ちないテストが検出されることを示す | 下の「通しのテスト」の 2 と、上の負例の `survived` | なし |
| 完了：落ちた理由の記録が `out/test/status.json` にある | `out/verify/status.json` の `before.results[].reason` | test は何も実行せず、流して判定するのは verify なので、記録は verify の契約に置く（loom.md の決定）。test の契約に置くと、verify が test の契約を書くことになり INV-2 に反する。Issue 本文を直す |

### 負例のテスト

テストは実装より先に、実装と別の担当が書く。テストの argv は `node` で書いた偽の道具（写しの中の `T` のファイルの有無と中身で終了コードを決める）にし、実際のテストの道具に頼らない。

**実装の前の実行（`verify/scripts/flow.test.mjs`）。**

| 写しの状態とファイル | 期待 |
|---|---|
| テストの argv が無い run で `before` | `complete`、`before: null`、`unseen` に「テストの argv が無い」、流さない |
| test の契約が無いか `complete` でない | `before` を拒む（終了状態 2） |
| 比べる元が 0 以外 | `before.readable: false`、`results` が空、`unseen` に理由、出来事なし、`complete` |
| `f` だけを置いて 0 以外 | `ok: true`、`hash` が契約の hash、出来事なし |
| `f` だけを置いて 0 | `ok: false`、出来事 `test_failed`（`unit`・`ref: f`） |
| `test_uses` にあるファイル（補助、期待の変わらない既存のテスト） | `results` に無く、全ての実行で写しにある |
| 流す前に repo の `T` の hash が契約と違う | 流さず `blocked`・`cause: 'input'` |
| 流している間に repo の実装かテストのファイルが変わる | 記録せず `pending` を捨て、`blocked` にならず、次の `next` から回復する |
| `before` の後に test の契約の `tests_hash` が変わる | 次の `before` で `step: 'before'` をもう一度返す |
| `before` の後に `full` | `before` の結果が残り、`step: 'checks'` が返る |
| `stateDir` が repo の中で `--test` つきの `init` を単独で流し、`before` を流す | `init` は受け、`copyIn` が拒んで `before.readable: false`、`unseen` に理由、`blocked` にならない |
| 前の回の写しに余分なファイルを置いてから `run-tests` | 写しが作り直され、余分なファイルが無い状態で流れる |
| repo の木の中を指す symlink | link のまま写り、流れる |
| repo の外を指す symlink か壊れた symlink | `readable: false`、`unseen` にその path、`blocked` にならない、写しに何も無い |
| 実行の後の repo | 変わっていない（`outsideChanges` が空） |
| 同じファイルが 2 回の実行で同じく通る（ログの path は違う） | 2 つの出来事の本文が同じ |
| `f` が時間切れ | `code: null`、`ok: null`、`unseen`、出来事なし |
| 比べる元が時間切れ | `readable: false` |

**実装の後（同）。**

| 入力 | 期待 |
|---|---|
| テストの argv（`T1`）が実装の後に落ちる | `checks.passed: false`、`e2e`・`mutants` に進まず `complete` |
| `reasons` に、判定の要るファイルの抜け・要らないファイル（`hash` が今の契約と違う結果を含む）・知らない path・閉集合の外の `verdict`・ログに逐語でない `quote` | 提出を拒む |
| `reasons` の `defect` | 出来事 `test_failed`（`unit`・`ref`） |
| `reasons` の `environment` | `unseen`、出来事なし |
| `reasons` に `code: null`（時間切れ）の行への判定 | 提出を拒む（判定の要らない行） |
| `mutants` が単位ごとに 4 件以上、`path` がその単位の `paths` の外、`find` が 0 回か 2 回以上現れる、`replace` が `find` と同じ、テストの argv が無いのに 1 件以上 | 提出を拒む |
| `path` が依存先の単位の `paths` で、別の単位の `test_uses` にもある | 持ち主の単位の変異として受ける |
| `T` のファイルを持つ単位に変異が 0 件 | 受け、`unseen` に「単位に変異を当てていない」 |
| 変異を当てない写しが 0 以外 | `mutants.readable: false`、`unseen`、変異を流さない |
| 1 が 0 | `survived`、出来事 `test_failed` |
| 1 が 0 以外、2 が 0 | `killed`、出来事なし |
| 1 が 0 以外、2 が 0 以外（全てを落とす変異を含む） | `unattributed`、`unseen`、出来事なし |
| 1 か 2 が時間切れ | `unattributed`、`unseen`、出来事なし |
| 変異の後の写し | 実装のファイルと `T` が repo と同じに戻る |
| 流している間に `impl_key` が変わる | 記録せず `pending` を捨て、次の `next` から回復する |

**ledger（`ledger/scripts/contracts.test.mjs`・`place.test.mjs`）。** `before`・`mutants` の欠け、`before.results` の `hash` の欠け、閉集合の外の `verdict`、`mode` の閉集合の外を読み出しが拒む。`copyIn` が木の中を指す symlink を link のまま写し、実行の権限を保ち、`exclude` を写さない。外を指す symlink・壊れた symlink があれば何も写さずに `outside_link` で拒む。`..`・絶対 path・置き場の中の外向きの symlink・置き場が `srcAbs` の中にある場合を拒む。`removeOwn` が置き場の外を消さず、無いものを消しても失敗しない。INV-2 の実行のテストに `copyIn`・`removeOwn` を足し、増えたファイルが自分の置き場の中だけであることを照らす。

**通しのテスト（`tests/loom-verify.test.mjs`）。** Issue の完了の条件を示す。偽のテストの道具（上と同じ）、偽の役（test_writer・runner・probe の役）で、loom の `next` から本物の test・verify・retro・loom の CLI を通す。
1. 実装の前に通るテスト：test_writer が、実装に触れず何も確かめないテストのファイルを書く。loom が verify の実装の前の実行を呼び、`ok: false` と出来事 `test_failed` が残り、loom が implement を呼ばずに retro（`gate: 'verify:before'`）を呼び、偽の probe がテストの層と判じると、`routes.json` が `unit_test`、loom が test の `rework` を返し、loom の `cycle` が増えない。test_writer が落ちるテストに書き直すと、実装の前の実行がもう一度流れ、`ok: true` で implement に進む。
2. 変異で落ちないテスト：実装の後、runner の変異で全てのテストが通る（`survived`）。verify の status に `survived` と出来事 `test_failed` が残り、loom が retro（`gate: 'verify'`）を呼び、`routes.json` が `unit_test` になる。

**retro（`retro/scripts/core.test.mjs`）。** 他のスキルの status の `test_failed` の出来事が `test: true` で取り込まれ、`unit` があれば `unit_test` に行く。同じ本文で 2 回落ちた後の 3 回目で前提を確かめる。

### 実装で変えるもの

- verify：`scripts/verify-core.mjs`・`verify-cli.mjs`（上の CLI・判定・照合）、`workflows/verify-run.js`（`E2E_SCHEMA` に `reasons`・`mutants`、`GUIDES.e2e` に理由の判定と変異の選び方、`MAX_MUTANTS_PER_UNIT`）、`SKILL.md`（手順の `before`・`full`・`run-tests`、`--test` と上の回数と時間の文、出力の `before`・`mutants`）。
- ledger：`contracts.mjs` の `VERIFY_STATUS_SCHEMA`、`store.mjs`・`api.mjs` の手がかりの `copyIn`・`removeOwn`、api.md の「`Ledger` の操作」と「登録する種類」。
- retro：`retro-core.mjs` の `collectFromOtherStatuses` で `kind === 'test_failed'` を `test: true` にする 1 行と、上のテスト。
- design：`workflows/design-run.js` の `GUIDES.arch`（design の詳細設計の「テストのファイルの置き方」）。

**実装で壊れる今のテストと fixture（`grep` で数えた）。**
- `plugins/loom/skills/verify/scripts/flow.test.mjs:91`・`:108`・`:130`・`:149`・`:158`・`:297`・`:304`：偽の実行役の `e2e` の提出に `reasons`・`mutants` が無い。
- `plugins/loom/skills/verify/scripts/test-harness.mjs:184`：既定の `e2e` の応答に同じ欄が無い。これを使う `tests/loom-verify.test.mjs` の今のケースも落ちる（同じファイルに上の通しのテストを足す）。
- `plugins/loom/skills/ledger/scripts/contracts.test.mjs:43`：verify の status の fixture に `before`・`mutants` が無い。
- `tests/loom-router.test.mjs:152`（`verifyContract`）：同上。
- 今の retro のテストは他のスキルの `test_failed` を使っていないので壊れない。
