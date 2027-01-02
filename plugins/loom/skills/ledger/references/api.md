# ledger の詳細設計（S1）

loom の S1（Issue #276）の詳細設計。上位の判断は `docs/design/loom.md`（以下 loom.md）が正本で、この文書はそれを覆さない。loom.md が「下の層で決めるもの」とした、API の形・置き場の保証・契約ファイルのスキーマ・判断ログの形式・写しの区間・静的な検査の作り方をここで決める。

## 目次

- [ファイル構成](#ファイル構成)
- [公開 API](#公開-api)
- [移設元の写し先](#移設元の写し先)
- [置き場と、外へ書かないことの保証](#置き場と外へ書かないことの保証)
- [契約ファイル](#契約ファイル)
- [判断ログ](#判断ログ)
- [段・層・todo・指摘（P1）](#段層todo指摘p1)
- [run の記録（P2）](#run-の記録p2)
- [人が読む CLI](#人が読む-cli)
- [写しの正本と一致のテスト](#写しの正本と一致のテスト)
- [不変条件の静的な検査](#不変条件の静的な検査)
- [テストの置き場](#テストの置き場)
- [完了の条件](#完了の条件)
- [規模の見積もりと分割](#規模の見積もりと分割)

## ファイル構成

`scripts/` の直下に平らに置く（持ち主の導出が `skills/<name>/scripts/` の形を前提にするため。下の「置き場」）。拡張子は全て `.mjs` にする。`scripts/*.js` は quick_validate と公開の操作が Workflow script として扱うので、ledger は `.js` を置かない（Workflow を持たないため）。

| ファイル | 中身 | 兄弟が import してよいか |
|---|---|---|
| `scripts/api.mjs` | 公開 API の全て（下の各ファイルから選んで export する）と `SURFACE` | よい（唯一） |
| `scripts/store.mjs` | 持ち主の導出、path の照合、`writeAtomic`、lock、台帳の読み書き、写し、launcher、ヒント | いけない |
| `scripts/workspace.mjs` | workspace API（`openWorkspace` の手がかり。控え・退避・指紋・展開） | いけない |
| `scripts/calls.mjs` | 呼び出しの会計と claim・query・submit・ingest の枠、出来事、詰め合わせの線、書き込みの受け持ちの照合 | いけない |
| `scripts/contracts.mjs` | スキーマの小さな照合器、共通の欄、登録簿（`KIND` と種類ごとの置き場・スキーマ） | いけない |
| `scripts/log.mjs` | 判断ログの追記・打ち消し・読み出しとポインタの照合 | いけない |
| `scripts/runlog.mjs` | run の記録の核（共通の親・run ID・行・排他・未確定・生存期間・黒板の run の契約。下の「run の記録（P2）」） | いけない |
| `scripts/items.mjs` | 未解決事項の行の中身の照合と、行から今の関係を導く純関数（下の「未解決事項の行」） | いけない |
| `scripts/boundaries.mjs` | 設計の依存と分離を import の辺で照らす純関数と、対象の repo に残すテストの本文（design の [依存と分離の制約](../../design/references/design.md#依存と分離の制約)） | いけない |
| `scripts/board.mjs` | 黒板の導出の純関数（入りの番号・周の数・開いている指摘・並べ直しの回数・周の後に書くこと・鍵の整合。下の「段・層・todo・指摘（P1）」） | いけない |
| `scripts/canon.mjs` | `<ledger-checks>` と `<wave-loop>` の正本（下の「写しの正本」） | いけない（api.mjs が `<ledger-checks>` の値を再 export する） |
| `scripts/ledger-cli.mjs` | 人が読むだけの CLI（`status`・`log`）と兄弟の本文を出す `body`（下の「人が読む CLI」） | いけない |
| `scripts/*.test.mjs` | ledger 単体のテスト | — |

ledger の scripts が import するのは node の組込みと自分の scripts のファイルだけ（INV-1 は ledger 自身にも当たる）。外の package（ajv・acorn）は使わない。契約ファイルの照合器を手で書くのはこのため。

## 公開 API

`api.mjs` が export するものは次の 4 つの類だけで（bind は `openLedger`・`openWorkspace`・`readLatestOwn`）、`SURFACE`（`{ bind, read, kinds, pure }` の名前の配列）がその分類を持つ。静的な検査は `SURFACE` から書き込みの口と読み出しの口の名前を取り（名前を検査器に写さない）、ledger のテストは `api.mjs` の export の全てが `SURFACE` のどれか 1 つに入ることを照らす。

### bind: 持ち主に結んだ手がかり

`openLedger(metaUrl, stateDir, opts = {}) → Ledger`

- `metaUrl` から持ち主を導き（下の「置き場」）、`stateDir` を realpath にして、持ち主の置き場 `<stateDir>/<owner>/` と `<stateDir>/out/<owner>/` に結んだ手がかりを返す。スキル名の引数は無い（INV-2）。
- `opts`: `lockWaitMs`（既定 10000）・`staleIsBusy`（既定 false。true なら古い lock でも `busy: true` の拒否にする。古い lock の手で消す案内文はどちらでも出す。locate が写しで持っていた終了状態の差を引数にしたもの）・`createState`（既定 false。true のときだけ `stateDir` を自動作成する）・`outsideOf`（既定 null。指定されたディレクトリ配下へ symlink 経由を含めて入る `stateDir` を作成前に拒む）・`now`（既定 `Date.now`。テストで時刻を差し替える口。今の `COVERAGE_AUDIT_NOW_MS` のようなスキル名入りの環境変数を ledger は読まない。環境変数で差し替えたいスキルは、自分の名前の変数を読んでこの引数に渡す）・`stage`（既定は渡さない。`STAGE_IDS` のどれかを渡すと、手がかりの全ての置き場を段の置き場に結ぶ。それ以外の値は open で拒む。下の「段・層・todo・指摘（P1）」の「段の置き場」）。

`openWorkspace(metaUrl, stateDir, opts = {}) → Workspace`（#354。prd-spec-split の S1）

- `openLedger` と同じ持ち主・同じ `stateDir`（`opts` も同じ）に結んだ、文書の書き込みの手がかり。持ち主は `metaUrl` から導き、スキル名も呼び手も受けない（INV-2・INV-3(a)）。置き場の外は書かず読まない。`rel` の照合は「置き場」と同じ（絶対 path・`..`・symlink を通る path を拒む）。名前は下の「置き場」の名前の照合を通る。
- **workspace の予約。** workspace の名前は、最初の区切りが `tx`・`tmp`・`stages` のものと、名前そのものが `ledger.json`・`ledger.lock`・`ws.lock` のものを（大文字と小文字を区別せずに）拒む。名前の照合は控えを書く前に済ませる。読む操作（`sha`・`view`）も同じ照合を存在の確認より先に通し、`view` は自分の `tmp/` に展開した txt を書く（台帳は `Ledger` の操作が持つ。`stages` は段に結んだ workspace でも拒む。理由は下の「段・層・todo・指摘（P1）」の「予約の区切り `stages`」）。
- 段の token は `t<数>` か `t<数>r<数>`（プロンプトの「トークン:」の値をそのまま渡す）。控えは `<owner>/tx/<token>/<rel>.pre`（元の内容）か `.absent`（元が無かった印）。`put`・`del`・`backup`・`restore`・`stash`・`unstash` は `ws.lock` の中で流れる（`sha`・`view` は lock を取らない）。検証の拒否（`validate`・token・`rel`・後の token の控え・複数の `rel` のどれかが読めない）では、何も書かない（控えの作成は、全ての `rel` を照らした後に 1 度だけ行う）。`restore` は途中で落ちても流し直せば同じ結果になる。控えと `stash` はバイトのまま保つ。
- 判断を持たない。検証は呼ぶ側が `validate` で渡す（`load(validate)` と同じ型）。ID の文法の解析（`idsIn`・`ANY_ID_IN_TEXT` 相当）、台帳ごとのスキーマ、`reset`・`get`・`describe` は持たない（各スキルが持つか、使うスキルの PR（prd-spec-split の S 番号）で足す）。

| 操作 | 意味 |
|---|---|
| `put(rel, text, { token, validate })` | `validate(rel, text)` が問題の配列を返せば書かずに `{ ok: false, problems }`（配列でなければ `LedgerError`）。通れば、新しい token の最初の書き込みで他の token の控えを消し、後の token の控えがあれば書かずに `LedgerError`（`extra.later`）、控え（無ければ無い印）を取ってから atomic に書き、`{ ok: true, rel, sha }` |
| `del(rel, { token })` | 同じ控えの規則で消す。無いファイルは `.absent` だけ作る。`{ ok: true, rel, existed }` |
| `backup(token, rels)` | 書き手が Edit で書き `put` を通らないファイルの控えを、書く前に取る。一覧が空なら拒む |
| `restore(token)` | 控えを戻し（無い印は消す）、全部戻してから控えを消す（途中で落ちても流し直せば同じ結果）。控えが無く、後の段の token があれば、何も変えずに `pruned_by` に挙げる。`{ token, restored, files: [{ rel, before, after }], pruned_by }` |
| `stash(label, rels)`・`unstash(label, { token })` | 指定ファイル（無いことも）を `tmp/<label>/stash.json` に退避し、`unstash` が `token` の控えを取ってから戻して退避を消す。同じ label の二重の `stash`、退避の無い `unstash` は拒む。label は英数字と `. _ -` |
| `sha(rel, { absent = '' })` | バイトの指紋（`contentHash`）。無ければ `absent` の指紋（空の台帳の正規形を渡すと、あるものと無いものが同じ値になる） |
| `view(rel)` | object の JSON を、配列の要素（object）と欄を 1 行ずつに展開した txt を `tmp/view-<encodeURIComponent(rel)>.txt` に書き、`{ path, elements, lines, sha }`（`sha` は `sha(rel)` と同じ）。名前は `rel` から 1 対 1 に決まり、違う `rel` は違う名前になる |

実装は `scripts/workspace.mjs`（`makeWorkspace(store)`）。静的な処理（旧 `doc_check.mjs` の移植全体）の言語を Node（`.mjs`）にする理由は、読む・書く対象が ledger の API（Node）であることと、Workflow source と 1 つの写しを共有する関数が後続の移植先にあること（`loom.md` の「Workflow source の写し」）。この `workspace.mjs` 自身は写しの区間を持たない。

`readLatestOwn(metaUrl, parentDir, relFile, opts = {}) → { state, file, text } | null`

- `metaUrl` から持ち主を導き、持ち越し用の親置き場（`parentDir`）の直下で、持ち主の置き場に `relFile` を持つ run のうち辞書順で最後の `{ state, file, text }` を返す（存在しなければ `null`）。`opts.outsideOf` を渡すと、`parentDir` がその配下（symlink 経由を含む）にある場合に読む前に拒む。

`Ledger` の操作（run の記録を除き、どれも持ち主の置き場の中だけを読み書きする。run の記録（`out/run/` の 2 つの契約と stateDir の外の共通の親の下）を書く操作は下の「置き場」の表の最後の 2 行で、書き方は「run の記録（P2）」）:

| 操作 | 意味 |
|---|---|
| `withLock(fn, { name = 'ledger.lock' } = {})` | 自分の台帳の置き場の lock の中で `fn` を流す。取れなければ `lockWaitMs` で `LedgerError`（`busy: true`）。古い lock は奪わず、手で消す案内つきの拒否を返す（`staleIsBusy: true` のときは `busy: true` を付ける） |
| `init(L, { repo = null, after = null, status = null })` | 台帳 `ledger.json` を作る。既にあれば拒む。共通の枠（下）を照らす。台帳を作る前に `bindRun` で run の記録に結び、`after`・`status` の順と失敗の後片付けは下の「run の記録（P2）」の「境界の口」 |
| `load(validate)` | 台帳を読み、共通の枠と `validate(L)`（スキルが渡す。問題の文の配列を返す）で照らし、どちらかに問題があれば「新しい stateDir で init からやり直す」案内の `LedgerError` |
| `loadOrNull(validate)` | 台帳ファイルが無いときだけ `null` を返し、存在する場合は `load(validate)` と同じ照合で読む（JSON 破損や形式違反はそのまま投げる） |
| `save(L, { derive } = {})` | `derive(L)`（あれば。audit の `board` の写しをここで作る）→ `L.rev += 1` → atomic に書く |
| `writeSnap(text) → path` | `snap/<sha256 の先頭 16>.txt`。既にあって中身の hash が名前と違えば書き直す |
| `ownPath(rel) → path`・`ownExists(rel) → bool`・`readOwn(rel, { noFollow = false } = {})`・`writeOwn(rel, text)`・`linkOwn(srcRel, dstRel) → path`・`appendOwn(rel, line)` | 自分の台帳の置き場の中の任意のファイル（設計の写しなど）。`rel` の照合は下の「置き場」。`ownPath` は置き場内の検証済み絶対 path を返す（prompt や args に載せる用途で、`node:fs` へは渡さない）。`writeOwn` は一時のファイルから置き換え、既にある通常のファイルを置き換えるときはその mode（実行の bit を含む）を保つ（無ければ既定の mode）。`linkOwn` は置き場内の通常ファイルから `dstRel` へ hardlink（失敗時のみ copy）する。`readOwn` に `noFollow: true` を渡すと leaf が symlink や通常ファイルでない場合も拒む |
| `copyIn(srcAbs, dstRel, { exclude = [] } = {})`・`removeOwn(rel)` | 外のファイルか木を自分の置き場の `dstRel` へ写す・置き場の中のファイルか木を消す（#326。verify が repo の写しを作るため）。`dstRel`・`rel` の照合は `writeOwn` と同じ。`copyIn` はファイルの元の mode に所有者の読み書き（`0o600`）を、ディレクトリに所有者の読み書きと辿る権限（`0o700`）を足すだけにし（group・other と実行の bit は元のまま広げない。読み出し専用の元でも写しは所有者が書ける）、置き場に既にあるファイルは一時のファイルから置き換え、`exclude`（`srcAbs` からの相対 path）を写さず、realpath が `srcAbs` の木の中に解ける symlink だけを link として写す。写す link の中身は元の文字列でなく、link の置き場所（元の木の中の実体の親）から実体（realpath）への相対 path に置き換え、親そのものを指す link（`self -> .`）は空になるので `.` にする（空の target は symlink(2) が拒むため。元の文字列は、写しの中で字面どおりに解くと元の repo や写しの外を指しうるため。置き換えた path は写しの中の同じ位置の実体に解ける）。realpath が解けない symlink（壊れている・輪になっている・途中を辿れない）と木の外に解ける symlink が 1 つでもあれば何も写さずに `LedgerError`（`outside_link`）。1 つのファイルを写すときに `srcAbs` 自体が symlink なら `outside_link`。それ以外の元の読み出し（`lstat`・`readdir`・`readlink`・書く段での中身の読み出しを含む）の誤りは `LedgerError`（`unreadable: <srcAbs からの相対 path>`）に直す（元の形の誤りで、やり直しても変わらないため。途中まで写したものは残りうる）。置き場の側の書き込みの誤りは直さずに投げる。通常のファイル・ディレクトリ・symlink 以外（socket・FIFO など）は写さない。置き場が `srcAbs` の中にあれば拒む。どちらも path を返さない（置き場の中の path は `ownPath` から得る）。`removeOwn` は symlink を辿らず、消す前に木の中のディレクトリ（`lstat` でディレクトリのものだけ。link の先の権限は変えない）に所有者の書き込みと辿る権限を足し、無ければ何もしない |
| `ownDir(rel)` | 置き場の中のフォルダ `rel` を作る（役が mkdir せずに書けるように）。`rel` の照合は `writeOwn` と同じで、拒む名前では置き場も作らない。`rel` の区切りのどれかが symlink（置き場の中を指すものも）かディレクトリでなければ、`rel` を作らずに `LedgerError`。path を返さない（置き場の中の path は `ownPath` から得る） |
| `writeLauncher(cliPath, name) → path` | 役が最初の claim を流す入口を書き直す。`cliPath`（自分の CLI の絶対 path）と `name` は必須で、既定値を持たない（今の既定値は coverage-audit の CLI を指していた） |
| `resultPath(call, worker, taskId) → path` | `results/<call>/<worker>/<sha256(taskId) の先頭 16>.json`。他の操作と同じく置き場の照合を通る（置き場が無ければ作り、置き場そのものと途中の symlink が外へ出れば拒む）。返す前に親フォルダ `results/<call>/<worker>` を `ownDir` で作る（結果のファイルは作らない） |
| `addHint(text) → id`・`hints()` | `hints.jsonl` に `H<n>` で足す・読む。台帳が `stopped.stop === 'complete'` なら足さずに拒む |
| `ingest({ call, resultFile }, hooks)` | 呼び出しを閉じる枠（下の「呼び出しの枠」） |
| `claim(argv, hooks)`・`query(argv, hooks)`・`submit(argv, hooks)` | 担当の口の枠（同） |
| `attach(name, text) → { name, hash }` | 自分の `out/<owner>/<name>` に契約ファイルの添付を一時のファイルから置き換えて書き、中身の指紋（sha256 の先頭 16 桁）を返す。持ち主の種類が添付を持たない（登録簿の項に `attached: true` が無い）、`name` が `/` を含み `/` で終わらない正規の相対 path でない、途中のディレクトリか leaf が symlink（置き場の中を指すものも）なら書かずに拒む（下の「添付」） |
| `writeContract(file, data)` | 自分の `out/<owner>/<file>` に契約ファイルを書く。登録簿に (持ち主, file) の項が無いか、スキーマに合わなければ書かずに拒む（下の「契約ファイル」）。項の `place` と手がかりの段が合わない（`placement`）、`nameOf` を持つ種類で `file` が中身から導いた名前と違う、`sequence` を持つ種類で番号が同じ置き場の最大か次でない、のどれかでも書かずに拒む（下の「段・層・todo・指摘（P1）」）。添付を持つ種類は、`data.files` の全ての `{ name, hash }` が symlink を通らない通常のファイルで指紋が合うことを照らしてから書く（名前の重なりも拒む） |
| `removeContract(file)` | 自分の契約ファイルを消す（呼び出しを開くときに status を消す今の audit の扱いを、スキルが選んで使う）。`place` が手がかりの段と合わない種類と、`sequence` を持つ種類（todo。番号の抜けを作るため）は拒む |
| `log(entry) → seq` | 判断ログに 1 行足す。`entry` は `{ kind, decision, pointers, repo? }` だけを受ける（下の「判断ログ」） |
| `retract(seq, reason) → seq` | 自分が書いた行を打ち消す行を足す |
| `decide(L, entry) → { event, seq }` | 司令塔の判断を出来事と判断ログの行に対で載せる（下の「判断ログ」の `decide`） |
| `bindRun`・`record`・`finish`・`runBinding`・`setAttempt`・`unsettled`・`runOf`・`continueRun`・`ownRun`・`guard`・`settleOwn` | run の記録の束縛・手・終わりの口（下の「run の記録（P2）」の「境界の口」） |
| `writeRunFile(name, text)` | 自分の run の記録の場所にファイルを 1 つ書く（`own` の持ち主だけ。同じ「境界の口」） |

持ち主の導出と `stateDir` の在ることは `openLedger` で照らして拒み、置き場そのものの symlink は、その置き場に触れる最初の操作で拒む。必須の引数（`load` の `validate`、各枠の hook の関数、`writeLauncher` の `cliPath`・`name`、`lineOf` の `roleNames`、`submitCmd` の `cliPath`）が欠ければ `LedgerError`。`init`・`load`・`save` は lock を取らず（呼ぶ側が `withLock` で囲む）、`addHint` と `ingest`・`claim`・`submit` は自分で lock を取る。

手がかりは持ち主の名前と置き場の path を外へ出さない（`writeSnap` などが返す path は役の prompt に載せるためのもので、静的な検査はそれを `node:fs` に渡すことを INV-2 の違反にする）。

**台帳の共通の枠。** `load` と `init` が照らすのは、呼び出しの枠が読み書きする欄だけ: `version`（整数）・`rev`（整数）・`cycle`（1 以上の整数）・`pending`（null か object で `call_id` を持つ）・`calls`・`agents`・`events`（配列）・`fail_streak`（整数）・`wave_seq`（整数）・`hints_read`（配列）・`stopped`（null か `{ stop, reasons }`）。ほかの欄はスキルの `validate` が照らす。今の `load`（`ledger-cli.mjs:56`）の形式の検査のうち、目標の項目・計画・観点・意図・全文レビューなどの欄の検査は audit の欄なので、S3 で audit の `validate` に移る。

### read: 他のスキルの出力を読む

| 関数 | 意味 |
|---|---|
| `readContract(stateDir, kind, { file, stage } = {}) → object \| null` | 登録簿の `kind` の置き場の契約ファイルを読み、スキーマ（と `nameOf` を持つ種類は名前と中身）で照らす。無ければ null、合わなければ `LedgerError`（INV-4）。種類が名前の型（audit の `status-<label>.json`）のときは `file` が要る。`stage` は段の置き場の種類だけに渡し、平らな種類に渡す・段の種類に渡さないと `LedgerError`（下の「段・層・todo・指摘（P1）」の `placement`） |
| `listContracts(stateDir, kind, { stage } = {}) → [{ file, data }]` | 種類の名前の型に合う全ての契約ファイルを、同じ照合で読む |
| `readAttached(stateDir, kind, name) → { path, text }` | `kind` の契約の `files` に挙がった添付を、symlink を通らない通常のファイルで中身の指紋が契約の `hash` と等しいときだけ返す。契約が無い、添付を持たない種類、挙がっていない名前、指紋の不一致は `LedgerError`（下の「添付」） |
| `readLog(stateDir) → [row]` | 判断ログを読み、打ち消された行に `retracted_by` を付けて返す。行の `stage` は書いた手がかりの段（平らなら null）。人が読む写しで、ledger の外の scripts は参照しない（INV-4。下の「不変条件の静的な検査」） |
| `readFindings(stateDir) → [{ stage, file, data }]` | 全ての指摘の記録（下の「指摘の契約」） |
| `readFmRuns(stateDir) → [{ run_id, result, changed_targets, is_code, ci_commands, allowed_assumptions }]` | 黒板の `out/fm-run/<run_id>/` の契約の payload から報告に要る分を読む。`result` は無ければ null。`changed_targets` は検証した後に変わったか消えた対象の path（`manifest.json` が無ければ null）。`is_code` は、モデルが実コードの対象（`code_target`）を持つか、依頼が `code_verification` を持つか。別の run が `previous` に指す run と、どちらの契約も無いディレクトリは返さない。`out/fm-run` から先の path のどこかが symlink のとき、読めないとき、形が違うときは `LedgerError` |
| `readTodo(stateDir) → object \| null` | 今の run の todo（下の「todo の契約」） |
| `readRun(記録の場所)`・`listRuns(repo, { ref, env })`・`scanRuns(repo, { ref, env })`・`readParentRef(stateDir, { self })`・`readSelfRun(stateDir, owner)`・`runsParent(repo, { ref, env })`・`runRepoOf(raw, { flag })` | run の記録・run の一覧・読めない記録も返す一覧・親の参照・自分の束縛・共通の親・記録のための repo の照合（下の「run の記録（P2）」） |
| `inputTexts(stateDir) → string[]` | 引用の照合元の文: `TRIAGE` の `sources` が指すファイルの本文と、`GOAL` の `goalQuotes`（`GOAL` が無ければ足さない）。`TRIAGE` が無い、ファイルが無い、控えた `sha256` と違うときは `LedgerError`（triage の `init` からやり直す） |

読み出しは誰でも全ての契約ファイルを読める。書く口は無い。読み出しの引数の `kind` に渡してよいのは `KIND` の定数だけ（INV-3(b)。文字列の literal を渡すと検査が違反にする）。

### kinds: 契約の種類の定数

`KIND` は凍結した object。値は登録簿の鍵で、スキルはこの値を比べず、読み出しに渡すだけにする。登録する種類は「契約ファイル」の表のとおり。

### pure: ファイルに触れない関数と値

| 名前 | 意味 |
|---|---|
| `probeQueryKinds() → string[]` | 登録簿の項のうち `PROBE_QUERY_SCHEMA` を持つものの種類の一覧（凍結。今は `PROBE_QUERY`・`RETRO_QUERY`・`SETTLE_QUERY`）。probe が問いを読む口が、持ち主の名前を足さずにこの一覧を引くため（probe の `loadQuery` がこの一覧を引く。prd-spec-split の S5） |
| `goalVerified(goal, status) → boolean` | Goal が完了し、契約版が Lean の照合済み版と一致するかを返す |
| `goalSourceChanges(goal, status) → [{ key, path, old_sha, new_sha }]` | 確定した goal（`goalVerified`）の引用元のうち、確定した時点の指紋（goal の status の `verified_inputs`）から変わったもの。読めなくなった入力は `new_sha` が null。確定していない goal は空。確定した goal の status が `verified_inputs` を持たなければ、変化なしにせず `LedgerError` を投げる（スキーマが両方を揃えて求めるので、来るのは契約を飛ばして渡したときだけ）。比べは `readInputs` で、goal の `next` の読み直しと同じ比べを使う（ファイルを読む） |
| `GOAL_INPUT_KEYS`・`snapshotFile(file) → { text, sha }`・`readInputs(inputs) → { texts, changes, missing }` | goal の入力の欄（`goal`・`request`・`decisions`・`spec`・`criteria`・`constraints`）と、入力のファイルの本文と指紋（本文のバイト列の sha256 の 16 進 64 字）を同じバイト列から得る口。`readInputs` は `{ [key]: { path, sha } \| null }` を読み直し、本文・指紋の変わった入力（`{ key, path, old_sha, new_sha }`）・読めない入力（`{ key, path }`）に分ける（ファイルを読む） |
| `layerQuoteProblem(layer, quote, path, layerFiles, readText) → string \| null` | 指摘の引用が層の生成物のファイル（`layerFiles[layer]`）に逐語であるかの照合。`layerFiles` が無ければ null（照らさない）。引用元の `path` は要り、層のファイルに含まれ、かつそこに逐語で要る。`readText(path)` は文字列か null（読めない）を返し、読めない引用元は通さない。それ以外の値は `LedgerError`、例外はそのまま投げる（握らない）。audit の指摘を受ける全ての入口（ファイルの段・全文レビュー・probe の足した指摘の取り込みと `write-findings`）が、書き出す組（引用元の path と引用。全文レビューと probe は先頭の位置）でこの 1 つを使う。LLM の指摘を書くのは audit だけなので、loom の段 driver は照らさない |
| `pinSets(units) → { pins, pin_only }` | 設計の契約の `units` から、全ての単位の `pins` の和（重複を除き文字列の既定の順）と、単位の `T`（自分の `tests` から、どれかの単位の `test_uses` にあるものを除いたもの）が空でなく全て `pins` にある単位の `id`（文字列の既定の順）を返す。`units` が null か undefined なら空。意味の正本は test の [references/design.md](../../test/references/design.md#共有の判定ledger-の-pure)（#327） |
| `switchedTestFiles(units, testStatus) → [{ unit, path, hash }]` | test の status の各単位の `tests_hash` から、設計の契約の `units` のどれかの `test_uses` にあるファイルを除いたもの（`path` の順）。verify が実装の前に流す集合と、loom が test の手 4 の `before` の証拠に求める集合。どちらかの引数が null か undefined なら、その分を空と読む（#529） |
| `invariantIds(goal) → id[]` | goal の契約の `kind === 'invariant'` の基準の `id`（`criteria` の順）。goal が null なら空 |
| `unitInvariants(goal, unit) → [{ id, text }]` | goal が null か `unit.pins` が空なら空。それ以外は `kind === 'invariant'` で `id` が `unit.covers` にある基準の `id` と `text`（`criteria` の順） |
| `reproIds(goal, verifyStatus = null) → id[]` | goal の `kind === 'repro'` の基準の `id`（`criteria` の順）。`verifyStatus` があれば、その `symptom` の行で `goal_version` が goal の版と同じかつ `verdict === 'reproduced'` の基準だけ（#328） |
| `reproSets(units) → { repros }` | 設計の契約の `units` の再現のファイル（`repros`）の和（重複を除き文字列の既定の順）（#328） |
| `unitRepros(goal, unit) → [{ id, text, symptom }]` | goal が null か `unit.repros` が空なら空。それ以外は `kind === 'repro'` で `id` が `unit.covers` にある基準の `id`・`text`・`symptom.text`（#328） |
| `testDesigned(testStatus) → boolean`・`stageReadsTestDesign(stage) → boolean`・`TEST_DESIGN_SOURCES` | test の status がテストの設計から始めたものか、段の手が読む設計がテストの設計か、出どころの閉集合（`test`・`design`）。値がスキル名と同じ綴りなので、他のスキルは自分で比べずにこの判定を使う（INV-3(c)）。test だけは自分の名前なので、`--design-from` と台帳の `design_from` の値を自分で比べる |
| `testDesignAsDesign(testDesign) → object \| null` | テストの設計の契約を実装の設計の契約の形（`kind: 'code'`、`paths`・`depends_on` が空、`arch_file: null`）で返す |
| `assignTests(units, testDesign, testStatus = null) → { status, problems }` | テストの設計と test の status を、実装の設計の `units` に path で結ぶ。`status` は実装の単位の id の test の status（`tests` が全て完了した単位だけ `tests_for` が `design_hash`）、`problems` は割り当ての食い違い。出どころが実装の設計の status はそのまま返す。`testStatus` が null なら割り当てだけを照らす。意味の正本は test の [references/design.md](../../test/references/design.md#テストの設計の契約) |
| `coverIds(goal) → id[]` | 単位の `covers` に挙げられる id。基準と制約、どちらも無ければ目標の項。design の `cover_ids` と提出の照合、test の `design` の照合が使う |
| `SPEC_ID` | 仕様の ID の形 `[A-Z][A-Z0-9]*(-[A-Z0-9]+)*-<数>` の正規表現の断片（文字列。捕獲の括弧を持たない）。`specIdsOf` と `specDeclaration` が使う |
| `TRACE_KINDS`・`specDeclaration(line) → { id, kind, heading } \| null` | 印の種類（`状態遷移`・`組み合わせ`・`不変条件`）と、印付きの宣言行の読み取り。行頭か箇条書き・見出しの記号の直後の ID に印が続く形だけを読む |
| `markedSpecIdsOf(files, read?) → [{ id, kind, path, line, quote }]` | 印の付いた ID（同じ ID は印の付いた最初の行）。コードフェンスは解析せず、中の宣言行も数える。loom の design_trace と draft の `formal-model` が使う |
| `specIdsOf(files, read?) → [{ id, path, line, quote }]` | 仕様のファイルから、ID の宣言行を順に読む（同じ ID は最初の 1 つ）。宣言は、見出し・箇条書きの記号の直後の ID か、印（`[状態遷移]` 等）が続く行頭の ID（形は `SPEC_ID`）。本文の行頭の参照・表・コードフェンスの中は読まない。design と test の設計の照合が使う |
| `isPrdPlan(plan) → boolean`・`NO_FLOW` | TRIAGE の plan が PRD の段のもの（`docs` が 1 つ以上あり、全て `requirements/`）か。真なら settle と draft は `FLOW`・`FLOW_STATUS` を読まず、要素の無い `NO_FLOW` を使う。仕様の段の plan がこの形にならないことは triage の `stageProblems` が縛る |
| `repoDocOf(key) → string` | 文書のキー（`<種類>/<topic>`）の、repo の中の path（`docs/<種類>/<topic>.md`）。書く draft と、対象を照らす loom が使う |
| `decisionsDigest(decisions) → string` | `TRIAGE_DECISIONS` の `decisions` の版。flow と settle が status の `decisions_digest` に書き、settle と loom が今の決定と照らす |
| `boundaryRulesOf(design) → { files, unchecked }` | 設計の契約の `units`・`boundaries` から、JS/TS のファイルごとの規則 `files`（path → `{ allow, pure }`。`allow` は import してよい単位のファイル）と、照らせない言語の path `unchecked` を導く。`code` の単位だけを読む |
| `boundaryProblems(files, readText, { only?, except? }) → string[]` | `files` の規則に反する import と、無いファイルを、違反した相手の path か module の名前とともに返す。`readText(path)` は本文か null。`only` は照らす path、`except`（`[{ from, to }]`）は違反に数えない辺 |
| `mergeBoundaryRules(prevText, rules, exists) → { files, unchecked }` | 前に作ったテストの本文から、今の設計に無く `exists(path)` が真のファイルの規則を引き継ぐ。`prevText` が null なら `rules` のまま。生成の印が無いか規則を読めなければ `LedgerError` |
| `CORE_INSTALL` | `formal-method-core` を導入するコマンドの文字列。`resolveCoreBin` の理由と goal の理由が使う |
| `resolveCoreBin() → path` | `formal-method-core` の実行体を、`FORMAL_METHOD_CORE_BIN`・`PATH`・同じ plugin の crate の `target/release` の順に探す。無ければ導入のコマンドを添えて投げる。`FORMAL_METHOD_CORE_BIN` が実行できるファイルを指していなければ、他を探さずに投げる。goal と loom が使う |
| `crateTargetDir(crateName) → path` | 同梱 Rust crate（`plugins/loom/crates/<crateName>`）の build 出力先。`CARGO_TARGET_DIR` が指定されていれば Node の cwd 基準で絶対化し、checkout ごとの実パスハッシュを挟んで衝突を防ぐ |
| `resolveCrateBin(crateName) → path` | 同梱 Rust crate（`audit-graph`・`prd-graph` 等）の release 実行体を返す。無いか `Cargo.toml`・`Cargo.lock`・`src` より古ければ `cargo build --release --locked --target-dir <dir> --message-format=json` で作り直し、実際の出力パスをキャッシュして返す |
| `assertProcessOk(label, r)` | `spawnSync` の結果が失敗していれば error・stderr・signal・exit code をまとめて投げる |
| `runTest(argv, cwd, timeout) → { code, end, out, stdout }` | repo のテストを shell なしの子プロセスで流す。`NODE_TEST_CONTEXT` は渡さない。`error` か signal で終われば `code` は null で、`end` が終わり方。verify と implement が使う |
| `boundaryTestOf(rules, { path }) → string`・`BOUNDARY_MARK`・`isBoundaryTest(text) → boolean` | repo の `path` に置くテストの本文と、その先頭行の印、印があるかの判定。同じ規則からは同じ本文になる。照合の規則と限界の正本は design の [依存と分離の制約](../../design/references/design.md#依存と分離の制約) |
| `caseId(case) → string` | テストの設計のケースの契約の ID `TC-<番号>-<hash>`。hash は `spec_ids`（重複を除いて並べる）・`condition`・`expect`・`property` を、空白を揃えて作る（小文字の 16 進 6 桁）。`before`・`covers`・番号・単位は入れない |
| `caseFormProblems(units) → string[]` | テストの設計の単位の `partitions`・`cases` の形、単位の中の参照、テストのファイルの置き方と `before` の組み合わせの問題を全て返す。`id` は入力の形（`TC-<番号>`）だけを受ける。test の `design` の照合が使う |
| `caseCoverageProblems(units, { specIds, specTexts, goalTexts, designPath }) → [{ claim, path, quote }]` | 仕様の ID にケースがあること、単位の `covers` の id が今の仕様か goal に在ること、`range.quote` が出典にあること、範囲から要る値が揃うこと、数値の値を 2 つ以上持つ分け方に `range` があること、分け方の値をケースが覆うことの欠けを全て返す。`specTexts` は path から本文、`goalTexts` は goal の項の id から本文への Map。loom の `test_design` が使う。要る値の表は test の [references/design.md](../../test/references/design.md#分け方とケース) |
| `unitFileProblems(units, { coverIds, invariants, repros }) → string[]` | 実装の設計とテストの設計に共通の、単位とファイルの割り当ての規則。単位の `id`（`U<数>`）の形と重複、`paths`・`tests` が `isRel`・1 つのファイルに 1 つの単位・互いの祖先でないこと、`covers` が空でなく実在すること、`pins`・`repros` が自分の `tests` にあり、どの `test_uses` にも無く、両方に重ならず、持つ単位が該当の基準を `covers` に持つこと、`invariants`・`repros` の基準ごとに `pins`・`repros` を持つ単位（`doc` でない）があること。問題の文の配列を返し、壊れた形でも投げない。design の `archProblems` と test の `testDesignProblems` がこの 1 つを呼び、どちらか一方だけの規則は各スキルが持つ |
| `numericFailed(row) → boolean`・`numericMeasureProblems(raw) → string[]`・`NUMERIC_MIN_RUNS`・`NUMERIC_MAX_RUNS` | `numericFailed` は行が失敗か（`threshold` が `failed` か `verdict` が `regressed`。`numericAfterState` と verify の出来事が同じ式を使う）。`numericMeasureProblems` は `--measure` の goal に依らない形の検査（空でない配列、各要素が `criterion`（文字列）・`argv`（空でない文字列の配列）・`runs`（5〜30 の整数、省略は 5）だけを持つ）で、loom の init と verify の `--measure` の読みが共有する（#329） |
| `numericIds(goal) → id[]`・`numericPasses(row) → boolean` | goal の `kind === 'numeric'` の基準の `id`。`numericPasses` は verify の status の `numeric` の行が合格か（吟味が `sound`・`threshold` が `met`・`verdict` が `regressed` でも `inconclusive` でもない。`verdict` が null の create は閾値だけ）（#329） |
| `numericBaseState(goal, verifyStatus) → { sound, inconclusive: [{ id, reasons, review }], missing }` | 数値の基準を、`phase: 'base'` で `key` が goal の版の行が判断不能でない・判断不能・行が無いに分ける（#329） |
| `numericAfterState(goal, verifyStatus) → { failed: [{ id, row }], inconclusive: [{ id, reasons, row }], passed, missing }` | `phase: 'after'` で `key` が status の `impl_key` の行を、閾値を満たさない／悪化・判断不能（合格に数えない）・合格・行が無いに分ける（#329） |
| `contentHash(buf) → string` | 中身の指紋（sha256 の 16 進の先頭 16 字）。添付の `hash` と同じ式 |
| `LedgerError` | 拒否。`extra.busy` が true なら lock の待ち切れ。各スキルの CLI はこれを自分の終了状態（今の 2・3）に写す |
| `MAX_ATTEMPTS`（2）・`UNIT_MAX_BYTES`（500000） | 今の値のまま |
| `advice(recommendation, evidence, risk)`・`noAdvice(reason, evidence, risk?)`・`attemptsAdvice(what, statusRef)`・`reworkLimitAdvice(statusRef)`・`adviceProblems(q) → string[]`・`adviceOf(h) → 4 欄`・`roleAdvice(a, options) → { advice, problems }` | 問いの推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`。#379）を、静的に組む・照らす・役の提出から組む純粋関数。`advice` は推奨を持つ形、`attemptsAdvice(what, statusRef)` は試行上限の問いの助言（落ちた理由を出来事で確かめ、`what` を直してから answer で試行を戻す。risk は共通の文）、`noAdvice(reason, evidence, risk)` は `推奨なし（reason）`・`has_recommendation: false`・`risk` の既定は `不明` の形。`adviceProblems` は 1 つの問いの整合を照らす（下の規則）。`adviceOf(h)` は台帳に積んだ項から 4 欄だけを取り出し、欠く項（旧い台帳）は `LedgerError` で拒む。`roleAdvice(a, options)` は役の提出 `{ has_recommendation, recommendation, evidence, risk }` を、`options` を渡して照らしてから 4 欄に組む（`has_recommendation: false` の `recommendation` は理由として読み、`推奨なし（…）` に包む）。 |
| `PREVENT_LEVELS`・`preventionProblems(prev) → string[]` | 再発を止める提案の層の順（`structure`・`type`・`lint`・`test`・`doc`。上ほど強い。#332）と、probe の `prevention`（`{ level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }`）の形の照合（`level` が閉集合の中、`structure` より下は `why_not_higher` が要る、`deep_dig` が真なら `cheap_signal` が要る、`proposal`・`evidence_event` が空でない）。理由の文の配列を返し、投げない。probe の exam の照合と retro の取り込みが同じ 1 つを使う |
| `addEvent(L, { stage, kind, text, ref = null, unit = null }) → event` | 出来事を `L.events` に足す。形は 1 つに決める（下の「出来事の形」） |
| `lineOf(roles, roleNames) → bytes` | `roles` の `roleNames` の `context_tokens` の最小から線を導く（式は今の `ledger-core.mjs:38`）。`roleNames` は必須で、audit の役の名前の既定値を持たない |
| `packUnitsTo(ids, bytesOf, max)` | 今のまま（`ledger-core.mjs:673`） |
| `launchMismatches(P, agents)`・`unwrap(v)`・`claimRow(P, row)`・`sq(s)`・`submitCmd(stateDir, call, worker, cliPath)` | 今のまま。`submitCmd` の `cliPath` は必須 |
| `recordCall(L, P, res, failed)`・`closeCall(L, closeWave, info = {})` | 今の形。`closeWave` はスキルの波の締め（担当の試行の数え方はスキルの領域）を渡し、`closeWave(L, info)` で呼ぶ（`ingest` は `info` に今の `{ env, lost }` を渡す） |
| `pendingWorker(P, { call, worker })` | 開いた呼び出しとその worker の行を返し、閉じた・別の呼び出し・workers に無い worker は `LedgerError` で拒む（query・submit と同じ照合。audit の `principle` が写さず使う） |
| `waveProgress(P, progressOf)`・`noProgress(P, agents, progressOf)` | 段の名前を ledger が持たないよう、`progressOf(step)` が `'always'`・`'claims'`・`'submits'`・`'accepted'` のどれを進みとするかを返す（今の `FULL_REVIEW`・`'global'`・`READ_STEPS` の分岐を audit が渡す） |
| `hashFiles(files) → { [abs]: hash \| null }`・`outsideChanges(before, allowed)`・`freshFile(before, startedMs, file)` | 書き込みの受け持ちの照合（今の `build-cli.mjs:141`・`:631-643`）。repo のファイルだけを見る |
| `workflowSource(file, metaUrl)` | 今のまま（`ledger-core.mjs:11`）。自分の隣、なければ plugin の `workflows/` |
| `canon`・`norm`・`isRel`（repo からの相対 path の形）・`fenceMask`・`quoteProblem`・`QUOTE_MIN`・`QUOTE_RULE` | `canon.mjs` の `<ledger-checks>` の値の再 export |
| `quoteFound(quote, texts) → boolean` | 引用が `texts` のどれか 1 つに在るか。行番号と全ての空白を外した部分文字列で比べる。空の引用は false。字数の下限は無い |
| `goalQuotes(goal) → string[]` | `GOAL` のうち引用の照合元に入る文: `decisions` の `text` と、全ての `cites` の `quote`（基準の `symptom`・`fail` の分も） |
| `CRITERION_KINDS` | 受け入れ基準の種類の閉集合（`repro`・`invariant`・`numeric`・`none`）。種類ごとに、持つ欄の名前から欄の決まりへの object（欄 `fail` の決まりは op の閉集合 `ops`）。`GOAL_SCHEMA.criteria` もここから作る。種類の意味の文は持たない（goal の `goal-core.mjs` の `KIND_MEANINGS`） |
| `REQUEST_ROLES` | 依頼原文のまとまりの役割の閉集合（`outcome`・`constraint`・`background`・`instruction`）。`request.json` の `role` もここから作る。意味の文は持たない（goal の `goal-core.mjs` の `PART_ROLES`） |
| `GOAL_JUDGMENT_FIELDS` | goal の `answer --judgment` の欄の閉集合。欄の名前から形（`text` は空でない文字列、`list` は空でない文字列の配列）への object。`request.json` の `judgment` もここから作る |
| `UNCERTAINTY` | 単位の不確かさの段の閉集合（高い方から `['high', 'medium', 'low']`）。`DESIGN_SCHEMA.units[].uncertainty` の `enum` で、design の `checkArch` の入力と implement の並び（`implOrder`）が同じ配列を読む。意味の文は design のもの（#331） |
| `STAGE_IDS`・`STAGE_RANK`・`LAYER_IDS`・`LAYER_STAGE`・`STAGE_LAYERS`・`STAGE_DOC_KIND`・`FINDING_SEVERITIES`・`TODO_STATES`・`LOOM_CHECKS`・`VERIFY_CHECKS` | 段・段の順・層・指摘の重さ・todo の状態・指摘の check の名前の語彙（下の「段・層・todo・指摘（P1）」の「語彙」） |
| `UNIT_ID` | 単位の ID の型（`/^[A-Za-z0-9_-]+$/`）。`TRIAGE_SCHEMA`（`plan.units`・`units`）と `TRIAGE_STATUS_SCHEMA`（`units`）の `id` と、triage の `unitsFault` が同じ定数を使う（下の「契約ファイル」の `TRIAGE`） |
| `stageEntry`・`stageResets`・`stageRounds`・`openFindings`・`reordersSince`・`afterRound`・`findingsFile`・`followupsFile`・`beforeFile`・`afterFile`・`findingKey`・`boardProblems` | 黒板の導出（同「導出」。`followupsFile` は follow-up の記録、`beforeFile` は `VERIFY_BEFORE`、`afterFile` は `VERIFY_AFTER` の名前。下の「指摘の契約」） |
| `reopenGroundOf(rows) → (id, { evidence, versions }) → 'evidence' \| 'version' \| null` | 事項を開き直す根拠を、行を書かずに R4 と同じ判定で答える（下の「未解決事項の行」の「拒む行」） |
| `childAttempt(attemptId, base) → string` | 親の手の試行に結んだ子の試行の鍵（`attemptId` が null なら `-` を使う）。run の記録の子の行と、audit の呼び出しの記録が共有する（下の「試行の導き方」） |
| `checkRunRow(row)`・`unsettledOf`・`openHandsOf`・`childRowsOf`・`runTransition`・`failureClass`・`RUN_ROW_KINDS`・`RUN_ROW_CLASSES`・`RUN_END_STATES`・`RUN_POLICIES`・`RUN_REQUESTS`・`RECORD_RULES` | run の記録の行の形の照合（書かない。合わない行は `run_row_invalid` で投げる。履歴との照合はしない）・未確定・開いている手・手の子の行・生存期間・失敗の分類と語彙・持ち主ごとの記録の規則（下の「run の記録（P2）」） |

**出来事の形。** `{ id, cycle, stage, kind, text, ref, unit }`。`id` は `E<n>`（その台帳の通し番号。今の build の形）。今の audit の `E<周>-<n>` と build の `retro`・`test`・`layer` の欄は採らない。振り返った印と層は出来事に持たない。

**呼び出しの枠。** 今の `cmdIngest`・`cmdClaim`・`cmdQuery`・`cmdSubmit`（`ledger-cli.mjs:931`・`:1013`・`:1094`・`:1168`）のうち、どのスキルでも同じ手順だけを ledger に置き、領域の判断は hook で受ける。

| 枠 | ledger が行う | hook（スキルが渡す） |
|---|---|---|
| `ingest` | lock → `load(validate)` → `pending.call_id` の照合 → 結果のファイルの `unwrap` → 任意の `validateResult(pending, result)` で同じ読み取り結果を照合 → 次の波の起動の判定 → `noProgress` → `recordCall` → `hints_read` → `closeCall` → `save` | `validate`・`validateResult`（任意）・`progressOf`・`promote`（次の波を今の波にする）・`closeWave`・`derive` |
| `claim` | lock → `load` → 開いた呼び出しと worker の照合（`claimRow`）→ `take` の結果を返す → `save` | `validate`・`take(L, P, row)` |
| `query` | lock なしの `load` → 照合 → `inputs` の結果を返す | `validate`・`inputs(L, P, row, argv)` |
| `submit` | lock → `load` → 照合 → `resultPath` のファイルを読む → `accept` → `save` | `validate`・`accept(L, P, row, result)` |

枠の引数 `argv` は各スキルの CLI が解いた `{ call, worker, wave, model, effort, stage, task }` の object（値は文字列）で、CLI の引数の解き方はスキルが持つ。

- `ingest` は保存した台帳を返す。`claim`・`query`・`submit` は `take`・`inputs`・`accept` の返り値をそのまま返す。
- `claim` の照合は `claimRow`。`take` の第 3 引数はその返り値 `{ at, w }`（前の波・次の波の扱いはスキルが決める）。`query`・`submit` は、`call` が開いた呼び出しで、`worker` が今の波の行にあることを照らし、その行を第 3 引数に渡す。
- `submit` は `resultPath(call, worker, argv.task)` のファイルを読み、無いか JSON でなければ `null` を `accept` に渡す（欠けと崩れの数え方はスキルの領域）。
- `promote(L, P)` は記録した次の波の起動が結果にあるときだけ呼ぶ。

## 移設元の写し先

写した後も coverage-* の移設元は変えない（S10 まで動く）。

| 移設元 | 写し先 | 写さないもの・変える点と理由 |
|---|---|---|
| `coverage-audit/scripts/ledger-cli.mjs:56` `load` | `Ledger.load(validate)` | audit の欄の形式の検査は写さない（audit の領域。S3 で `validate` へ） |
| 同 `:73` `writeAtomic` | `store.mjs`（export しない） | 兄弟が任意の path に書く口を作らない |
| 同 `:82-85` `LAUNCHER`・`launcherText`・`writeLauncher` | `Ledger.writeLauncher(cliPath, name)` | `LAUNCHER` の名前と既定の CLI path は写さない（スキルごとに違う） |
| 同 `:91-134` lock | `Ledger.withLock` と `openLedger` の `lockWaitMs`・`staleIsBusy` | `LOCK_*` と `lockRefusal` は export しない |
| 同 `:135` `save` | `Ledger.save(L, { derive })` | `board(L)` は audit の `derive` に残す |
| 同 `:157` `writeSnap` | `Ledger.writeSnap` | — |
| 同 `:788` `closeCall` | `closeCall(L, closeWave, info = {})` | `closeWave`（`:729`）は担当の試行の数え方を持つので audit に残す |
| 同 `:852` `waveProgress`・`:923` `noProgress` | 同名（`progressOf` を受ける） | 段の名前の分岐を写さない |
| 同 `:892` `launchMismatches`・`:903` `recordCall`・`:914` `unwrap`・`:1001` `claimRow` | 同名 | `recordCall` の出来事は共通の形で書く |
| 同 `:973-975` `sq`・`resultPath`・`submitCmd` | `sq`・`Ledger.resultPath`・`submitCmd` | 既定の CLI path を写さない |
| 同 `:931`・`:1013`・`:1094`・`:1168`・`:1449` の各 `cmd*` | `Ledger.ingest`・`claim`・`query`・`submit`・`addHint` | 担当の取り方・入力・受理は hook（各スキル） |
| `coverage-audit/scripts/ledger-core.mjs:11` `workflowSource` | 同名 | `WORKFLOW_SOURCE` の解決はスキルが自分の source の名前で呼ぶ |
| 同 `:23` `MAX_ATTEMPTS` | 同名 | — |
| 同 `:38` `lineOf` | `lineOf(roles, roleNames)` | `READER_ROLES` の既定は写さない |
| 同 `:351` `addEvent`・`coverage-build/scripts/build-core.mjs:106` `addEvent` | `addEvent`（形は 1 つ） | 上の「出来事の形」 |
| 同 `:673` `packUnitsTo` | 同名 | — |
| `coverage-build/scripts/build-cli.mjs:141` `fileHash`・`:631` `outsideChanges`・`:639` `freshFile` | `hashFiles`・`outsideChanges`・`freshFile` | 台帳を引数に取らず、`before` と許す集合を受ける |
| `coverage-search/scripts/search-cli.mjs:63-128` | S1 では写さない | S8 が locate で `openLedger` の lock の引数に置き換える |

## 置き場と、外へ書かないことの保証

| path | 書く口 |
|---|---|
| `<stateDir>/<owner>/` | 手がかりの台帳・写し・launcher・結果・ヒント・`readOwn` などの操作 |
| `<stateDir>/out/<owner>/` | `writeContract`・`removeContract`・`attach`（添付を持つ種類の持ち主だけ） |
| `<stateDir>/<owner>/stages/<stage>/`・`<stateDir>/out/<owner>/stages/<stage>/` | 段に結んだ手がかり（`opts.stage`）の、上の 2 行と同じ操作（下の「段・層・todo・指摘（P1）」の「段の置き場」） |
| `<stateDir>/log.tsv`・`<stateDir>/log.lock` | `log`・`retract`・`decide` だけ |
| `<stateDir>/out/run/parent.json`・`<stateDir>/out/run/self-<owner>.json` | 手がかりの run の記録の口（`init`・`bindRun`・`setAttempt`・`continueRun`）だけ |
| `<根>/<名前>-<識別の元の sha256 の先頭 16 桁>/<run ID>/` の `rows.jsonl`・`run.lock`・`run.lock.<印の 16 進>`・`writeRunFile` の名前のファイル（根は下の「共通の親」の 3） | 手がかりの run の記録の口と呼び出しの枠（`init`・`bindRun`・`record`・`finish`・`settleOwn`・`continueRun`・`writeRunFile`・status の `writeContract`・`load`・`loadOrNull`・`ingest`・`claim`・`submit`）だけ |

stateDir の外に書くのは、最後の行の共通の親の下（親のディレクトリの作成を含む。下の「run の記録（P2）」）だけで、対象の repo の中には書かない。

**持ち主の導出。** `openLedger` は `metaUrl` を `fileURLToPath` と `realpathSync` で実体の path にし、末尾から辿って、親の親が `skills` である最初の `scripts` の 1 つ上のディレクトリ名を持ち主とする（`.agents/skills/<name>/scripts/`・`plugins/loom/skills/<name>/scripts/`・install 先の `.../loom/<版>/skills/<name>/scripts/` のどれでも同じ名前が取れ、symlink の `.agents/skills/<name>` も実体へ解ける）。次のどれかなら拒む。

- その形が見つからない（tests/ などのスキルの外の file からの呼び出し）。
- 持ち主の名前が `^[a-z0-9][a-z0-9-]*$` に合わないか、予約の名前（`out`・`ledger`）。`out` は契約ファイルの置き場と、`ledger` は台帳を持たない ledger 自身と重なるため。
- path に `skills/<名前>/scripts` の形が 2 つ以上ある（`skills/goal/scripts/skills/design/scripts/x.mjs` のように入れ子にすると、外側のスキルが内側の名前を名乗れるため）。

持ち主のディレクトリが ledger の兄弟か（realpath した親が同じか）は照らさない。照らすと、loom の 11 のスキルを一度に公開しない限り、公開した ledger から見て未公開の兄弟（`.agents/skills/` の実体）が全て拒まれる。一方で守れるものは INV-1 の静的な検査より多くない。loom のスキルが import してよいのは ledger の api.mjs だけで、持ち主は呼んだ file の位置からしか導かれず、別の plugin のスキルは同じ plugin の外なので相対 path の import が install 先で解けない。

**path の照合。** 置き場の中の名前（`rel`・契約ファイルの `file`）は、空でなく、絶対 path でなく、`\0` を含まず、`path.normalize` した結果に `..` の区切りを含まないものだけを受ける。書く前に、置き場の realpath と、書く先の存在する最も深い祖先の realpath を取り、後者が前者の中にあることを照らす（置き場の中の symlink から外へ出ない）。置き場そのもの（`<stateDir>/<owner>` と `<stateDir>/out/<owner>`。段に結んだ手がかりはその `stages/<stage>`）が symlink なら拒む。段に結ばない手がかりは、置き場の中の名前で最初の区切りが `stages` のものを拒む（下の「予約の区切り `stages`」）。`createState: true` を除き、`stateDir` が無ければ作らずに拒む（作るのは loom か利用者）。

**名前の照合。** 台帳の置き場の中の名前（平らな手がかり・段に結んだ手がかり・workspace の全ての入口）は、`\0`・絶対 path・`..` を含まず、最初の区切りが `^[A-Za-z0-9_-][A-Za-z0-9._-]*$` に合い末尾が `.` でないものに限る。予約はこの集合の中で大文字と小文字を区別せずに比べる。FS は大文字と小文字や Unicode の変種（`ſ`・合字・全角）を同じ実体として扱うことがあり、綴りの変換ではその同一視を写せないので、比べる名前の文字を ASCII に閉じて、同一視が綴りの比較と一致する範囲にする。2 つ目以降の区切りは縛らない（予約は全て置き場の直下に在る）。

**予約の区切り `stages`。** 段に結ばない手がかりは、最初の区切りが（大文字と小文字を区別せずに）`stages` の名前を拒む。段の置き場を平らな手がかりから書き換え・消さないため。

**書き込みの経路。** 名前の照合の後の書き込みも、symlink を辿って外へ出さない。

- atomic な書き込み（台帳・写し・launcher・契約ファイルなど）は、一時ファイルを乱数の接尾辞の名前で排他的に（`wx`）作ってから rename する。予測できる一時ファイルの名前に symlink を置かれても、外へ書かない。
- 台帳 `ledger.json` の読み書きも、上の path の照合を通す（`load` が symlink 越しに読まない）。
- `<stateDir>/log.tsv` も保証に含める。読み書きの前に lstat し、在って通常のファイルでなければ（symlink を含む）拒み、無ければ作る。追記は symlink を辿らない open（`O_NOFOLLOW`）で行う。`appendOwn` と `hints.jsonl` の追記も同じ open で行う。

**lock。** 台帳は持ち主の置き場の lock（既定 `ledger.lock`）で、判断ログは全てのスキルが追記する共有のファイルなので `<stateDir>/log.lock` で直列にする（通し番号を重ねないため）。lock の実装は今の `withLock` と同じ（`openSync` の `wx`、token、自分の token のときだけ消す）。

**持ち主の外へ書かないことを照らすテスト（INV-2 の実行の側）。** 一時ディレクトリに `skills/ledger/scripts/`（ledger の scripts の写し）と兄弟の fixture スキル 2 つを作り、各 fixture が全ての書き込みの操作を流した後に、`stateDir` の下で増えたファイルが `<stateDir>/<自分>/`・`<stateDir>/out/<自分>/`・`log.tsv`・`log.lock` の外に 1 つも無いことを照らす。`..`・絶対 path・置き場の中の外向きの symlink・予約の名前・スキルの外からの呼び出しを、それぞれ拒むことも照らす。fixture の file は、テストが計算した path を `import()` で読まず、`spawnSync(process.execPath, [fixture の path])` の子プロセスで流し、結果を標準出力の JSON で受ける（テストの file に計算した指定子の import を置かないため。INV-1 は式の指定子を違反にする）。持ち主の導出は、`.agents/skills/` の形・`plugins/loom/skills/` の形・symlink 越し・install 先の形の 4 つの fixture で同じ名前になることを照らす（loom.md「未確認の前提」の 1 行目の S1 の側）。

このテストの fixture は `init` に `repo` を渡さず、黒板に親の参照も無いので、単独の持ち主は共通の親を導けずに記録無しで続き、run の記録を書かない。run の記録の口が書く `out/run/` の 2 つの契約と、stateDir の外の共通の親の下の記録（上の表の最後の 2 行）は、run の記録のテスト（`run-bind.test.mjs` など）が `LOOM_RUNS_ROOT` を一時ディレクトリに向けて照らす。

## 契約ファイル

**照合器。** `contracts.mjs` に閉じた小さな照合器を置く。スキーマは次の形の値で、照合は問題（`{ path, why }`）の配列を返す。

| 型 | 書き方 |
|---|---|
| 文字列 | `{ type: 'string', min?: 1, enum?: [...], pattern?: RegExp }` |
| 整数・数 | `{ type: 'int', min?, enum?: [...] }`・`{ type: 'number' }` |
| 真偽・null | `{ type: 'bool' }`・`{ type: 'null' }` |
| 配列 | `{ type: 'array', items }` |
| object | `{ type: 'object', fields: { 名前: スキーマ }, optional?: [名前] }`。`fields` に無い欄は問題にする（閉じている） |
| どれか | `{ anyOf: [スキーマ, ...] }` |

**共通の欄（全てのスキルの status）。** loom.md の「停止の種類と理由・出来事・起動の記録と token・見ていないもの」を次の欄にする。

| 欄 | 形 |
|---|---|
| `schema` | 整数（S1 は 1 だけを受ける） |
| `cycle` | 1 以上の整数 |
| `stopped` | null（動いている）か `{ stop: 'complete' \| 'needs_input' \| 'blocked' \| 'limit' \| 'failed' \| 'cancelled', reasons: [文字列], cause?: 文字列 }`（`stop` の値は `contracts.mjs` の `STOP_KINDS`。loom の報告の `stop`（`REPORT_SCHEMA`）も同じ値を受ける。`failed`・`cancelled` を書くのは今は loom の playbook の run だけ） |
| `questions` | `[{ id, text, recommendation, has_recommendation, evidence, risk }]`（回答を待つ問い。回答は止まったスキルの CLI が受ける。推奨の 4 欄は全て必須で、欠くと status のスキーマが拒む。整合は下の「問いの推奨（#379）」） |
| `pending` | null か `{ call_id: 空でない文字列, step: 空でない文字列, wave: 1 以上の整数 }` |
| `events` | 出来事の配列（上の「出来事の形」） |
| `calls` | `[{ call_id: 空でない文字列, agents: 0 以上の整数, failed: 0 以上の整数, tokens: 0 以上の整数 \| null }]` |
| `agents_total` | 整数（loom が流れ全体の起動数を足す元） |
| `unseen` | `[{ what, why }]`（見ていないもの） |

**問いの推奨（#379）。** `questions` の各項は `id`・`text` に加えて推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`）を全て持ち、欠くと status のスキーマが拒む（閉じた object。`schema` の `refine` として `adviceProblems` を載せ、欄の整合も同じ照合で落とす）。loom の報告（`actions` の `child` 項）が写す元で、loom が推奨を作らないための欄。
- `has_recommendation: true`: `recommendation` は空でなく `推奨なし` で始まらない。`evidence` は空でない（現物への参照）。`risk` は空でなく `不明` でない（推奨を採るリスクを言えないなら推奨を持てない）。
- `has_recommendation: false`: `recommendation` は `推奨なし（理由）` の形（理由は空でない）。`evidence` は空でない。`risk` は空でない（分からなければ `不明`）。
- 役が書く問い（design の arch の `value`・audit の計画の質問）は、役が `{ has_recommendation, recommendation, evidence, risk }` を提出し、`roleAdvice` が `options` と照らす: 推奨を持つなら `recommendation` は `options` のどれかと逐語で一致する（選択肢に無い推奨を作らせない）。options が空か無いなら推奨は持てない（選べる物が無い）。持たないなら `recommendation` は理由として読み、`推奨なし（理由）` に包む（既に `推奨なし（理由）` の形なら包み直さない。半角の `推奨なし(理由)` も中身を取り出して全角で包み直す。理由が空の `推奨なし（）` は拒む）。settle の問いは本文を裁定の役が書くが、裁定の出力（`SETTLE_RESOLUTION.question`）に推奨の欄が無いので、今は `pendingQuestions` が理由つきの `推奨なし` を組む（役に 4 欄を出させるのは S9 の仕事）。コードが組む問いのうち、試行上限は `attemptsAdvice`、差し戻し上限は `reworkLimitAdvice`（推奨なし。理由と evidence の形は共通）が組み、それ以外（照合の失敗など）は `advice` か `noAdvice` でスキルのコードが書く。
- **欠いた問いは拒む。** 旧い台帳（4 欄を持たない問いを積んだもの）は status を書く時に `LedgerError` で止まり、移行は書かない（新しい stateDir でやり直す）。推奨なしに黙って落とすと、問いを出した役が書く約束が未達のまま見えなくなる。loom は子の status を `readContract` で読むので、欠いた status は読む時点で拒まれ、報告にも落とさない。

**スキル固有の欄の登録。** 登録簿は `contracts.mjs` が `REGISTRY` の名前で export する配列で（api.mjs は export しない。S1a の ledger の `contracts.test.mjs` が `./contracts.mjs` から読み、INV-3(a) のスキーマのテストを流す）、項は `{ kind, dir, file, schema, status, attached?, place?, nameOf?, sequence? }`（`status` は status の種類か、`attached` は添付を持つか。下の「添付」。`place`・`nameOf`・`sequence` は下の「段・層・todo・指摘（P1）」）。`file` は名前か名前の型（`status-<label>.json` のような正規表現）。status の項の `schema` は `statusSchema(固有の欄)` が共通の欄と固有の欄を 1 つの閉じた object にしたもの。固有の欄はそのスキルの段（S2〜S9）が登録簿に足す。`dir` を持つのは登録簿だけで、書く口は持ち主と `file` から項を引くので、スキルは種類の定数を書き込みに使わない。

**登録する種類。**

| `KIND` | 置き場 | スキーマ |
|---|---|---|
| `GOAL` | `out/goal/goal.json` | 下の goal の契約 |
| `GOAL_REQUEST` | `out/goal/request.json` | `GOAL_REQUEST_SCHEMA`（依頼原文 `text`・`sha`、まとまりの分類 `parts`、照合役の指摘を採らない判断 `judged`、拠った `goal_version`。`--parts` を渡した goal だけが書く。欄の意味は goal の [references/design.md](../../goal/references/design.md#依頼原文の分類)） |
| `LOOM_STATUS` | `out/loom/status.json` | `LOOM_STATUS_SCHEMA`（`playbook`・`skills`・`skipped_stages`（外した段）・`unverified`・`notes`。`mode`・`cycle_limit` は、過去の run の status を読むためだけに受ける。`mode` と `playbook` はちょうど一方を持つ。S9 で登録。実験で決めた問いの `experiments`（任意。`{ id, question, answer, observed, evidence }`）を #330 で足す。#334 が機械で読む。停止しているときだけ報告 `report`（任意。形は `REPORT_SCHEMA`。loom の [references/design.md](../../loom/references/design.md#報告の形334)）を持つ） |
| `GOAL_STATUS` | `out/goal/status.json` | 共通の status に、確定した goal の 2 欄を加える。Lean で照合済みの契約版 `verified_goal_version` と、確定した時点の入力の指紋 `verified_inputs`（`GOAL_INPUT_KEYS` の各欄が `{ path, sha }` か null。`request` は null を受けない。分類を渡した goal だけが任意の欄 `parts` を足す）。2 欄は両方あるか両方無いかで、片方だけの status はスキーマが拒む。読み手は `goalSourceChanges` で今の入力と比べる |
| `DESIGN_STATUS` | `out/design/status.json` | `DESIGN_STATUS_SCHEMA`（共通の status に、実験で決まる問いの `experiments`（`{ id, question, observation, outcomes }`）と `experiment_answers`（`{ id, question, answer, observed, evidence }`）を任意で足す。#330） |
| `PROBE_STATUS`・`RETRO_STATUS`・`LOCATE_STATUS` | `out/<skill>/status.json` | `statusSchema({})`（固有の欄は各段で足す） |
| `TEST_STATUS` | `out/test/status.json` | `TEST_STATUS_SCHEMA`（設計の出どころ `design_from` と、単位ごとの `design_hash`・`tests_for`・`tests_hash`。S6 で登録） |
| `TEST_DESIGN` | `out/test/design.json` | `TEST_DESIGN_SCHEMA`（テストの設計。単位ごとの `tests`・`pins`・`repros`・`test_uses`・`covers`・値の分け方 `partitions`・ケース `cases`（`id` は `caseId` の形）・`design_hash` と、これまでの版のテストの path `past_tests`。添付（`attached: true`）を持ち、`units[].file` はその名前。形は test の [references/design.md](../../test/references/design.md#テストの設計の契約)） |
| `IMPLEMENT_STATUS` | `out/implement/status.json` | `IMPLEMENT_STATUS_SCHEMA`（単位ごとの `design_hash`・`impl_for`・`impl_hash`。S6 で登録。`boundary_test` は書いて通した依存と分離のテストの `{ path, hash, unchecked }` か null） |
| `VERIFY_STATUS` | `out/verify/status.json` | `VERIFY_STATUS_SCHEMA`（`mode`・`impl_key`・`checks`・`e2e`・`repro`。S7 で登録。実装の前の実行の `before` と変異の `mutants` を #326 で足し、`mode` に `before` を足す。形は verify の [references/design.md](../../verify/references/design.md#テストの検出力326) の「契約」。`before.pins` と実装の後の段 `after` を #327 で足す。形は test の [references/design.md](../../test/references/design.md#振る舞いの固定327) の「契約の変更」） |
| `EXPERIMENT_RESULTS` | `out/verify/experiments.json` | `EXPERIMENT_RESULTS_SCHEMA`（`results: [{ id, status: decided / undecided, option, observed, summary, evidence }]`。#330。verify が書き、design の `experiment` が読む） |
| `AUDIT_STATUS` | `out/audit/status-<label>.json`（`label` は `^[a-z0-9_-]+$`） | `AUDIT_STATUS_SCHEMA`（audit 固有の欄を含む。S3 で登録。確定・検証不能の各指摘は任意の `principles`（`{ principle, changed }` の列）を持つ。#333） |
| `AUDIT_PHASE` | `out/audit/phase.json` | `AUDIT_PHASE_SCHEMA`（段・枠の指紋・開始記録。S3 で登録） |
| `PROBE_QUERY` | `out/audit/probe-query-<id>.json` | `PROBE_QUERY_SCHEMA`（audit が出す問いの束。S3 で登録。facts の項は任意の `basis`（`{ path, quote }`。照らす先の文）を持てる。audit が段の手で付けたときだけ出す。P2c） |
| `PROBE_ANSWER` | `out/probe/answer-<id>.json` | `PROBE_ANSWER_SCHEMA`（probe が返す答え。S3 で登録。`added_findings` の項は任意の `basis`（`{ path, quote }`。照らす先の文）を持てる。probe は形だけを照らして写し、層の照らす先との照合は audit が取り込みで行う。P2c） |
| `RETRO_QUERY` | `out/retro/probe-query-<id>.json` | `PROBE_QUERY_SCHEMA`（retro が出す問いの束。S4 で登録） |
| `DESIGN` | `out/design/design.json` | `DESIGN_SCHEMA`（方式設計・詳細設計・単位・境界の約束・写し・指紋。S5 で登録。添付（`attached: true`）を持ち、`files` は `out/design/` の写しの `[{ name, hash }]`、`arch_file`・`units[].file` はその名前（S12。[設計の写し](../../design/references/design.md#設計の写しoutdesign-と指紋s12)）。単位の固定のファイル `pins` を #327 で足す。単位の `uncertainty`（`UNCERTAINTY` のどれか）と `uncertain_about`（文字列）を #331 で足す（`version` に入れない）。`boundaries` は design の [依存と分離の制約](../../design/references/design.md#依存と分離の制約)。形は test の [references/design.md](../../test/references/design.md#振る舞いの固定327) の「契約の変更」） |
| `TRIAGE` | `out/triage/triage.json` | `TRIAGE_SCHEMA`（`plan`・`open`（ID は `O-T<数字>`）・`precedent`・`units`・`covers`・`plan_sha256`・`sources`（引用の照合元の入力の `kind`（`request`・`fixed`・`existing`）・`key`・`path`・`sha256`。`request` は 1 行で `key` を持たない）。S3 で登録。triage が書く。`plan.units` と `units` の `id` は `UNIT_ID`（`^[A-Za-z0-9_-]+$`）で、draft が置き場のファイル名 `result-<id>.json` に使うので名前の照合の文字の集合の部分集合に閉じる。`depends_on` は型で縛らず、triage が `units` の id に解けることを照らす） |
| `TRIAGE_DECISIONS` | `out/triage/decisions.json` | `TRIAGE_DECISIONS_SCHEMA`（決定の一覧。S3 で登録） |
| `TRIAGE_STATUS` | `out/triage/status.json` | `TRIAGE_STATUS_SCHEMA`（共通の status に `units`（`id` は `UNIT_ID`）・`covers`・`plan_sha256`・`fixed_sha`・`entry_digest`・`open_tbd`・`new_tbd`・`check_rework`・`check_findings`。S3 で登録） |
| `FLOW` | `out/flow/flow.json` | `FLOW_SCHEMA`（`kinds`・`closure`・`elements`・`open`（ID は `O-F<数字>`）。持てない欄は欄ごと消し、null は受けない。S4 で登録。flow が書く） |
| `FLOW_STATUS` | `out/flow/status.json` | `FLOW_STATUS_SCHEMA`（共通の status に `flow_digest`・`decisions_digest`・`resolutions_digest`・`rewritten`（直前の書き込みで中身が変わった要素の ID）・`restored`・`notices`・`findings`・`routes`・`lint`・`check_rework`・`phase`（draft・reflect・reframe・lint・done）。S4 で登録。S6b で `reflected`（回答を写し終えた問いの裁定の ID。任意）と phase の reflect・reframe を足した） |
| `SETTLE_RESOLUTIONS` | `out/settle/resolutions.json` | `SETTLE_RESOLUTIONS_SCHEMA`（`resolutions`（ID は `RS-<数字>`。ruling は `answered_by`・`precedent`・`internal`・`measured`・`method`・`question`・`hold`。`options` の行は、その候補を選んだときに覆す決定の ID を任意の `supersedes` に持つ）・`resolutions_digest`。S6 で登録。settle が書く） |
| `SETTLE_STATUS` | `out/settle/status.json` | `SETTLE_STATUS_SCHEMA`（共通の status に `limit`・`rounds`（settle の周）・`gates`・`bundles`・`phase`・`items`（項目の状態と連続失敗の回数。`kind` は `resolution`・`decision`・`element`・`pair`（矛盾しうる決定の組。`members` にメンバの ID））・`reflect`・`integrity` など。S6 で登録） |
| `SETTLE_QUERY` | `out/settle/probe-query-<束>.json` | `PROBE_QUERY_SCHEMA`（settle が probe にかける問いの束。S6 で登録。`probeQueryKinds()` が引く） |
| `LOOM_TODO` | `out/loom/todo-<run>.json` | `LOOM_TODO_SCHEMA`（run ごとの todo。下の「todo の契約」） |
| `LOOM_REVIEW` | `out/loom/review-<run>.json` | `LOOM_REVIEW_SCHEMA`（run ごとの review の対象。下の「review の対象の契約」） |
| `AUDIT_FINDINGS` | `out/audit/stages/<stage>/findings-<run>-<entry>-<round>-<hand>-<check>.json`（`check` は `llm`） | `FINDINGS_SCHEMA`（下の「指摘の契約」） |
| `VERIFY_FINDINGS` | `out/verify/stages/<stage>/findings-…-<check>.json`（`check` は `VERIFY_CHECKS`） | `FINDINGS_SCHEMA` |
| `LOOM_FINDINGS` | `out/loom/stages/<stage>/findings-…-<check>.json`（`check` は `LOOM_CHECKS`） | `FINDINGS_SCHEMA` |
| `AUDIT_FOLLOWUPS` | `out/audit/stages/<stage>/followups-<run>-<entry>-<round>-<hand>-<check>.json`（`check` は `llm`） | `FOLLOWUPS_SCHEMA`（下の「指摘の契約」の follow-up の記録。P2c で登録） |
| `VERIFY_FOLLOWUPS` | `out/verify/stages/<stage>/followups-…-<check>.json`（`check` は `repro`） | `FOLLOWUPS_SCHEMA`（同） |
| `DRAFT_STATUS` | `out/draft/status.json` | `DRAFT_STATUS_SCHEMA`（共通の status に `work`・`phase`（`write`・`audit`）・`runs`・`waves`・`wave`・`done`・`rework`・`docs`・`entry_digest`・`open_tbd`・`new_tbd`・`settled_written`・`revised`・`checks`・`undeclared`・`stray`・`tree_digest`・`audited_digest`・`resolutions_digest`・`integrity` と、段の run（`init --stage`）だけが持つ `stage`・`saved`（保存の結果）・`report`（事後報告）。S7 で登録。draft が書く） |
| `VERIFY_BEFORE` | `out/verify/stages/<stage>/before-<run>-<entry>-<round>.json` | `VERIFY_BEFORE_SCHEMA`（段の実装の前の実行で落ちたケースの行 `{ unit, id, path, name, state: fail か error, message }`。落ちたケースが無くても `rows: []` で書く。verify の `write-findings --check before` が書き、loom が手 4 の audit の参照に渡す） |
| `VERIFY_AFTER` | `out/verify/stages/<stage>/after-<run>-<entry>-<round>.json` | `VERIFY_AFTER_SCHEMA`（段の実装の後の実行が照らしたもの。`impl_key`、照らしたファイルの repo からの相対 path と指紋 `files`、流した定義 `checks`（利用者の `--check` だけ）・`test`・`measure`（`runs` は既定を補った値）、変異ごとの結果 `mutants`、判断不能の測定 `inconclusive`、確かめていないもの `unseen`。verify の `write-findings --check full` が書き、loom が手を確定する前と後に今の定義・ファイルと照らす） |
| `RUN_PARENT` | `out/run/parent.json` | `RUN_PARENT_SCHEMA`（子が結び付く親の参照。runlog.mjs だけが書く。下の「run の記録（P2）」） |
| `RUN_SELF` | `out/run/self-<owner>.json` | `RUN_SELF_SCHEMA`（持ち主ごとの自分の run の束縛。同） |

**goal の契約（`goal.json`）。**

| 欄 | 形 |
|---|---|
| `schema` | 整数（1 だけを受ける） |
| `text` | 空でない文字列（目標の冒頭の文） |
| `goal`・`constraints`・`decisions` | `[{ id: /^[A-Z][A-Z0-9]*\d$/, text: 空でない文字列, cites: [{ source: 'request' \| 'decisions' \| 'spec', quote: 空でない文字列 }] }]`（今の `parseCited` の項の形） |
| `criteria` | 上の項の形に、必須の `kind`（`CRITERION_KINDS` の鍵）とその種類の欄を足した閉じた形のどれか。欄は全て必須で、他の欄は持たない。`symptom` は `{ text: 空でない文字列, cites }`、`fail` は `{ op: CRITERION_KINDS の op, value: 数, unit: 空でない文字列, cites }`（`cites` は項と同じ形） |
| `sources` | `{ request: 空でない文字列, decisions: 空でない文字列 \| null, spec: 空でない文字列 \| null }`（引用元ごとの内容の sha256。版の指紋） |
| `version` | 空でない文字列（項と `sources` から作る指紋） |
| `unmet` | `[{ id: /^O\d+$/, outcome: 空でない文字列, quotes: [{ source: 'request' \| 'decisions' \| 'spec', quote: 空でない文字列 }] }]`（受け止められていない成果。`id` は利用者が回答で指す番号、`outcome` と `quotes` は照らす役が挙げた成果とその根拠の引用） |

`unmet` が 0 件であることを init で照らすのは audit で、ledger は形だけを照らす（ledger が goal の意味を持たないため）。

**INV-3(a) のスキーマのテスト。** 登録簿の `LOOM_STATUS` を除く全てのスキーマ（loom の status は止まったスキルとスキルごとの status への path を載せる、呼ぶ側の側の契約なので外す。loom の todo はこれに当たらないので辿る）を辿り、(1) 全ての object が閉じていること、(2) 欄の名前が「誰が」を表す語（`/(^|_)(by|caller)(_|$)/`。今の `checked_by` の形）を含まないこと、を照らす。API の側は、`api.mjs` の全ての関数の引数の名前に同じ語と `skill` が無いことを照らす。欄の名前を広く禁じたり `enum` の値にスキル名を禁じたりはしない。今の audit の status は事実の `origin` の欄と意図の種類 `goal` を持ち、S3 がそれを登録すると普通の語で落ちるため。名前を変えたすり抜けは、INV-2（他の台帳を開く口が無い）と INV-3(c)（そうした欄の値を兄弟の名前と比べれば当たる）が残りの経路を断つ。

**添付。** 契約ファイルに付けるファイル（設計の写しなど）を、契約と同じ `out/<owner>/` に置く。添付を持つ種類は登録簿の項の `attached: true` で決め、今は `DESIGN` と `TEST_DESIGN` だけ（[設計の写し](../../design/references/design.md#設計の写しoutdesign-と指紋s12)）。添付の名前は `/` を含み `/` で終わらない正規の相対 path で（契約ファイルの層と重ならず、同じファイルに 2 つの名前が付かない）、`attach` が書いて指紋を返し、その指紋を載せた契約を `writeContract` が書く前に、`readAttached` が読むときに、どちらも ledger が中身から計算し直して照らす。書く側の計算した指紋は信じない。添付を先、契約を後に書くので、途中で落ちても契約は合わない添付を指さない。契約に挙がらない古い添付は消さず、`readAttached` が拒むので読まれない。途中のディレクトリと leaf の symlink は、置き場の中を指すものも拒む（`within` の照合は在る最も深い祖先の実体しか見ないため、添付は全ての段を `lstat` で照らす）。照合が守るのは、照らした時点の中身だけ。読み手は解いた path だけを役に渡し、役が後で読むときには照らさない。`lstat` で照らしてから開くまでの間に leaf を symlink に替えられると辿る（書く側の `attach` も、照らしてから置き換えるまでの間は同じ。既にある `within` の照合と同じ型の窓）。stateDir は手元にあるので、どちらも閉じない。

## 判断ログ

`<stateDir>/log.tsv`。1 判断 1 行、追記だけ。本文を書かず、根拠はポインタで示す（loom.md「スキル ledger」の pstack の取り込み）。

| 列 | 中身 |
|---|---|
| `seq` | 1 からの通し番号（`log.lock` の中で最後の行 + 1） |
| `at` | ISO 8601 の時刻（`opts.now` から） |
| `skill` | 書いた手がかりの持ち主（引数ではない）。段に結んだ手がかりは `<owner>/<stage>`。`readLog` の行では `skill`（持ち主）と `stage`（段。無ければ null）に分ける |
| `kind` | `mode`・`answer`・`limit`・`dismiss`・`retract` のどれか |
| `decision` | 判断の短い文。タブ・改行を含まず 200 字まで |
| `pointers` | 空白で区切ったポインタ（1 つ以上。`entry.pointers` は文字列の配列で受け、各要素は空白・タブを含まない） |
| `retracts` | `retract` の行だけ、打ち消す行の `seq`。ほかは空 |

`log.tsv` は見出しの行を持たず、行末は `\n`（file の n 行目が `seq` n の行）。`readLog` の行の値は、`seq` が数、`pointers` が文字列の配列、`retracts`・`retracted_by` が数か null、ほかは文字列。

`skill` の列を置くのは、`id:` のポインタを書いた持ち主の台帳で解くため。契約ファイルではないので INV-3(a) の「欄を置かない」の外だが、これを読んで値を比べるコードは INV-3(c) の検査に当たる（読み出しの返す値が出どころになる）。

**`log(entry)` の入力。** `entry` は `{ kind, decision, pointers, repo? }` の object で、ほかの鍵があれば拒む。`kind` は `mode`・`answer`・`limit`・`dismiss` のどれか（`retract` は拒む）。`decision` は上の列の条件の文字列。`pointers` は 1 つ以上の文字列の配列で、`log:` のポインタを含めば拒む。`repo` は絶対 path の文字列で、`commit:` のポインタがあるときだけ要り、無いときに渡せば拒む。打ち消しの行と `log:` のポインタを書けるのは `retract()` だけにする（`log()` から打ち消しを書けると、持ち主の照合を通らない打ち消しが作れるため）。

**ポインタ。** 書くときに全てを照らし、1 つでも解けなければ行を書かずに拒む。

| 形 | 解ける条件 |
|---|---|
| `id:<id>` | 書いた手がかりの台帳の置き場の `ledger.json` か、契約の置き場（`out/<owner>/`。段に結んだ手がかりは段の置き場）の直下の契約ファイルの JSON のどこかに、`id` の欄の値が `<id>` の object がある（ledger は台帳の形を知らないので、`id` の欄を辿るだけにする。他のスキルの台帳は開かない） |
| `path:<絶対 path>` | その path が在る |
| `commit:<40 桁の hex>` | `log(entry)` の `entry.repo`（commit のポインタがあるときは必須）で `git cat-file -e <sha>^{commit}` が 0 で終わる |
| `log:<seq>` | 判断ログにその `seq` の行が在る（打ち消しの行だけが使う） |

**式文字の無害化（#332）。** 表計算で開かれると `= + - @` で始まるセルは式として実行される。書くとき、`decision`（`retract` の理由を含む）の先頭が `= + - @` のどれかなら `'` を前置して書く（200 字の数えは前置を除いた本文）。`readLog` は、`decision` の先頭が `= + - @` で前置の無い行を拒む（人が手で書き足した行も式として読まれないため）。`readLog` の返す `decision` は行のまま（前置を含む）。

**`decide(L, entry)`（#332）。** 司令塔の判断を、台帳の出来事と判断ログの行の両方に載せる。`entry` は `{ kind, decision, ref?, pointers?, repo? }`（`kind` は `log` と同じ 4 つ）。先に渡されたポインタを全て照らし（`id:` は保存前の `L` の中の id も解ける）、行の持ち主の `log.lock` の中で `log.tsv` を読み直し、(1) `addEvent(L, { stage: 'decision', kind: 'decision_<kind>', text: decision, ref })` (2) `save(L)` (3) 行の追記（`pointers: ['id:<出来事の id>', ...pointers]`）の順に行う。ロックを取れない・`log.tsv` が読めない・ポインタが解けない失敗は (1) の前に出て、呼び出し元が `L` に加えた変更も保存されない。出来事が先に台帳に載ってから行を書くので、行があって出来事が無い状態は作らない（出来事があって行が無い状態は、(2) の後の追記の入出力の失敗だけで起き、その `L` の変更は保存済み）。返り値は `{ event, seq }`。status の契約へ写すのは呼ぶ側（`events: L.events`）。retro はこの出来事を status から読み、`log.tsv` は読まない（INV-4）。

**打ち消し。** `retract(seq, reason)` は `kind: retract`、`retracts: seq`、`decision: reason`、`pointers: log:<seq>` の行を足す。打ち消せるのは、在って、`retract` の行でなく、まだ打ち消されていない、同じ持ち主かつ同じ段（平らどうしを含む）の手がかりが書いた行だけ。`readLog` は打ち消された行に `retracted_by` を付け、行は消さない。

**`readLog` の行の照合。** 読むときに各行を照らし、1 つでも合わなければ行の番号つきの `LedgerError` で拒む: 列が 7 つ、`seq` が 1 から欠けずに増える、`at` が ISO 8601、3 列目が `<持ち主>` か `<持ち主>/<STAGE_IDS のどれか>` の形、`kind` が 5 つのどれか、`decision` が空でない、`pointers` が 1 つ以上で各要素が 4 つの形のどれか、`retracts` が `retract` の行だけにあって前の在る行を指し、その行と同じ持ち主かつ同じ段で、二重に打ち消していない。ポインタが今も解けるかは読むときには照らさない（path は後で消えうるため。書くときに照らした）。この照合で見つかるのは形の崩れた書き換えだけで、形の合う手での書き換えは見つけない（指紋や署名は置かない。判断ログは人が辿るための記録で、改ざんを防ぐ層ではないため）。

書くのは司令塔の判断（playbook と段の選択・決まらないことの判断・回答・上限の変更・dismiss）だけで、役の提出は台帳にあるので写さない。司令塔の判断（loom の `loom-cli.mjs` の 3 種類・5 か所）は `decide` で書く（`tests/loom-report.test.mjs` が loom-cli に `H.log(` が無く、`H.decide(` が answer 1・limit 1・mode 3 であることを静的に確かめる）。design・goal・implement・test・verify・audit・probe の各 CLI が書く行は今も `log` を直に呼ぶ（`log` 自体は出来事を作らない。design・implement・test・verify・audit・probe は `human_*`・`config_updated` の出来事を別に残して行から指し、goal と audit の answer は `L.answers` の項を指す。`decision_<kind>` の出来事を作るのは `decide` だけで、retro が集めるのはこの種類だけ。移すかは各段が決める）。移すかは各段が決める）。`decide` の entry は `{ kind, decision, ref?, pointers?, repo? }`。transcript との照合は loom.md「未確認の前提」のまま S1 の外。

## 段・層・todo・指摘（P1）

loom の playbook（`docs/design/loom-playbook.md`）の土台。段を鍵にした置き場、指摘と todo の契約、黒板の導出を持つ。規則（周の上限・合格・並べ直しの上限と仕方・`check` の段の扱い）は持たない（それぞれの段を回す P が決める）。

### 語彙

`canon.mjs`（`<ledger-checks>` の区間の外）と `contracts.mjs` に置き、入れ子まで凍結する。

| 名前 | 値 | 意味 |
|---|---|---|
| `STAGE_IDS` | `check`・`analyze`・`prd`・`spec`・`test`・`impl` | 段の id。`check` 以外の段の上流から下流への順は `STAGE_RANK` が決める |
| `STAGE_RANK` | `analyze: 0`・`prd: 1`・`spec: 2`・`test: 3`・`impl: 4` | 段の上流から下流への順。段が持つ層の `LAYER_IDS` の位置の最小で並べたもの（`LAYER_STAGE` から導く）。`check` は層を持たないので鍵に無い |
| `LAYER_IDS` | `goal`・`analysis`・`prd`・`spec`・`test`・`design`・`impl` | 層（生成物）の id |
| `LAYER_STAGE` | `analysis→analyze`・`prd→prd`・`spec→spec`・`test→test`・`design→impl`・`impl→impl` | 層を作る段。`goal` はどの段も作らないので鍵に無い |
| `STAGE_LAYERS` | `LAYER_STAGE` から導く（`check` は `[]`、`impl` は `['design', 'impl']`） | 段が持つ層 |
| `STAGE_DOC_KIND` | `prd→requirements`・`spec→specifications` | 文書を書く段と、その段が書く文書の種類。`DRAFT_STATUS` の `stage` の値と、triage・draft・loom の段の判定が使う |
| `FINDING_SEVERITIES` | `block`・`high`・`medium`・`low`（重い順） | 指摘の重さ。`block` は機械検査の失敗と照らす先に照らせない欠陥、`high` は照らす先の項目を満たさない、`medium` は満たすが抜けか誤読の恐れ、`low` は意味の変わらない表現の欠陥。どの重さで何をするかは段を回す P が決める |
| `TODO_STATES`（`contracts.mjs`） | `pending`・`in_progress`・`passed`・`skipped` | todo の項目の状態 |
| `UNIT_ID`（`contracts.mjs`） | `/^[A-Za-z0-9_-]+$/` | triage の単位の ID の型（上の「契約ファイル」の `TRIAGE`） |
| `LOOM_CHECKS`・`VERIFY_CHECKS`（`contracts.mjs`） | 下の「書き手の登録」の表の `check` | loom・verify が書く指摘の `check` の名前。登録簿の名前の型と、loom の段の表が受ける機械検査（`playbooks.mjs`）が同じ値を使う |

旧い重さ（audit の `HIGH` など）は値も置き場も変えない。

### 段の置き場

同じスキルを 2 つの段で使うため、`openLedger`・`openWorkspace` の `opts.stage` で手がかりを段に結ぶ。結んだ手がかりは、触れる全ての path を段の置き場に置く。`A` は台帳の置き場（平ら `<state>/<owner>`、段 `<state>/<owner>/stages/<stage>`）、`O` は契約の置き場（平ら `<state>/out/<owner>`、段 `<state>/out/<owner>/stages/<stage>`）。

| 操作 | 触れる path |
|---|---|
| 台帳（`init`・`load`・`loadOrNull`・`save`）・`withLock`・`writeSnap`・`ownPath`・`ownExists`・`readOwn`・`writeOwn`・`linkOwn`・`copyIn` の行き先・`removeOwn`・`appendOwn`・`ownDir`・`writeLauncher`・`hints`・`addHint` | `A` の中（`init`・`load`・`loadOrNull` が書く run の記録は段に依らず、上の「置き場」の表の最後の 2 行の置き場） |
| `resultPath`（と、それを使う `claim`・`query`・`submit` と、役が書く結果） | `A/results/…` |
| `writeContract`・`removeContract`・`attach`・`checkAttached` | `O` の中（種類の置き場は `placement` が決める） |
| `ownJson`（判断ログの `id:` のポインタを解く元） | `A/ledger.json` と `O` の直下の `*.json` |
| workspace の全ての操作 | `A` の中（控え `A/tx/`・退避 `A/tmp/`・lock `A/ws.lock`） |
| `log`・`retract`・`decide` | `<state>/log.tsv`・`<state>/log.lock`（全ての段で共有。下の「判断ログの段」） |
| `readLatestOwn` | 平らな置き場だけ（段を受けない） |

- **段の値。** `STAGE_IDS` のどれかの文字列だけを受ける。それ以外（空・知らない id・`/` や `..` を含む・文字列でない・`null`）は open（読み出しでは呼び出し）で `LedgerError`。渡さなければ今のまま平らな置き場。持ち主は今のとおり `import.meta.url` からだけ導く（INV-2）。
- **予約の区切り `stages`。** 段に結ばない手がかりは、`A` と `O` の中の名前（台帳の置き場の名前（`ownDir` の `rel` を含む）・`withLock` と `writeLauncher` の `name`・`linkOwn` の元と先・添付の名前・`readLatestOwn` の `relFile`）で最初の区切りが `stages` のものを拒む。`store.mjs` は台帳の置き場の名前を受ける全ての操作を 1 つの関数に通し、置き場を作る前に照らす。名前の照合（最初の区切りの文字の集合と、その中で大文字と小文字を区別しない予約の照合。上の「置き場」の「名前の照合」）は、この `stages` と workspace の予約で `store.mjs` の 1 つの関数を使う。workspace は段に結んでも `stages/` を名前にしない。平らな workspace では段の置き場を指すため、段に結んだ workspace では `stages/x` は自分の段の中に収まるが、名前の集合を段の結び方に依らず 1 つにするため（平らと段で同じ文書の名前がそのまま通り、平らに移しても段の置き場を指さない）。読む `sha`・`view` も同じ。平らな手がかりの `removeOwn` は `stages` の木を指せず、段に結んだ手がかりの `removeOwn` は自分の段の `A` の外を指せない。
- **`copyIn` の元。** 段の `A` は平らな `A` の中にあるので、段に結んだ手がかりが平らな `A`（とその上）を元にすると「置き場が写す元の中にある」で拒む。
- **結果のファイル。** `resultPath` は `A` の照合を通るので、段ごとの台帳と結果の置き場が対になり、別の段の同じ呼び出しの id（台帳ごとに `C1` から振る）の結果を `submit` が読まない。平らな手がかりの値は今と同じ path。ふるまいの差は 2 つで、どちらも他の台帳の操作とそろう: `A` が無ければ作る（今は path を計算するだけだった）。`A` そのものの symlink と、`A/results` などの途中の symlink が置き場の外へ出るのを拒む（今は外を指す `results` でも path を返していた）。同じ置き場で台帳を作り直したときに古い結果を読む恐れは段の分離と別の問題で、段を回す P が決める（locate は `init` を使わずに `A/results/` へ書くので、`init` で `results` を拒む形は今の経路を壊しうる）。
- **段の入り直し。** 置き場は段で分け、同じ段の入り直し（並べ直しの後）では分けない。入りと周は指摘の契約の鍵が持つ。入り直した段のスキルが段の台帳をどう扱うかは、そのスキルを段に結ぶ P が決める。

**判断ログの段。** 行の 3 列目は、平らなら `<owner>`、段に結んだ手がかりなら `<owner>/<stage>`（列の数は 7 のまま。今の行はそのまま読める）。`readLog` は 3 列目を `/^(<持ち主の名前の形>)(?:\/(<STAGE_IDS>))?$/` で照らし、行の `skill`（持ち主）と `stage`（無ければ null）にする。打ち消せるのは持ち主と段の両方が同じ行だけで、`retract` と `readLog` の行の照合の両方が照らす（別の段の行を打ち消させない）。`id:` のポインタは書いた手がかりの `ownJson`（段の `A` と `O`）で解く。

**契約の置き場（`placement`）。** 登録簿の項の欄 `place` は、無し（平ら。今ある全ての種類）か `'staged'`（段の置き場だけ）。`contracts.mjs` の `placement(entry, stage)`（api.mjs は export しない）が置き場を決め、書く口（手がかりの段）と読む口（`readContract`・`listContracts`・`inspectKind` の `stage`）の全てが呼ぶ。

| `place` | 段なし | 段つき |
|---|---|---|
| 無し | `out/<dir>/` | `LedgerError` |
| `'staged'` | `LedgerError` | `out/<dir>/stages/<stage>/` |

平らな列挙は `file` の名前の型で絞り、`ownJson` は `.json` だけを読むので、`stages` のディレクトリを拾わない。今ある種類を段の流れで書く形（`place` に値を足すか）は、そのスキルを段に結ぶ P が決める。段の置き場に status を置くなら、そのとき人が読む CLI の `status` に段の置き場の列挙を足す。

**名前と中身・番号の照合。** 登録簿の項の欄 `nameOf`（`(data) => ファイル名`）を持つ種類は、`writeContract` がスキーマの後に `file === nameOf(data)` を照らし、違えば書かずに `LedgerError`。`readContract`・`listContracts`（とその上の `readFindings`・`readTodo`）も同じ照合で拒む（手で置かれたファイルのため）。1 つの書き手の誤りが黒板の全ての導出を止めないよう、誤りは書いた手がかりで止める。欄 `sequence`（ファイル名から番号を取る正規表現）を持つ種類は、`writeContract` が同じ置き場の番号の最大 `m`（無ければ 0）を読み、番号が `m`（今の run の書き直し）か `m + 1`（新しい run）のときだけ書く。`removeContract` は `sequence` を持つ種類を拒む（番号の抜けを作るため）。

### 指摘の契約

1 つの検査を 1 回流した結果を 1 ファイルにし、指摘が 0 件でも書く（周の数と開いている指摘を記録から導くため）。書き手は段に結んだ手がかりで書き（`place: 'staged'`）、段の鍵は置き場が持つ。

```
out/<書き手>/stages/<stage>/findings-<run>-<entry>-<round>-<hand>-<check>.json
```

名前は `findingsFile(data)`。書き手の種類ごとに名前の型を `^findings-[1-9]\d*-[1-9]\d*-[1-9]\d*-[24]-(<その書き手の check の名前>)\.json$` にし、書き手どうしの `check` の名前を重ねない（`board.test.mjs` の F6）。同じ段に同じ名前を 2 つの書き手が置けないので、指摘の鍵が黒板の中で一意になる。

**`FINDINGS_SCHEMA`。** `schema`（1）・`run`・`entry`・`round`（1 以上の整数。todo の run、段への入りの番号、入りの中の周）・`hand`（2 は設計レビュー、4 は検証）・`check`（`/^[a-z0-9][a-z0-9_]*$/`。スキル名でなく検査の名前）・`method`（`machine`・`llm`）・`findings`（空でよい）。項は閉じた `{ id: /^F[1-9]\d*$/, layer: LAYER_IDS, severity: FINDING_SEVERITIES, claim: 空でない, path: 空でない文字列か null, quote: 文字列 }`。各項の `id` は `F<添字+1>`、`method: 'llm'` の項は `path` が null でなく `quote` が空でない（LLM の指摘は欠陥の箇所を引用する。引用が層のファイルにあるかの照合はファイルを読む書き手（audit の `write-findings`）が `layerQuoteProblem` で持つ）。

任意の欄 `goal` は goal の項目ごとの判定で、`method: 'llm'` の記録だけが持つ（`machine` の記録が持てば拒む）。形は `{ version, items: [{ id, verdict, confirm, reason, findings }] }`。`version` は判定した goal の版、`verdict` は `supported`・`gap`・`undecided`、`confirm` は `agree`・`disagree`・`unverifiable` か null（判定の無い `undecided`）、`reason` は判定の要約（文字列）、`findings` は `gap` に足した指摘の鍵の配列（束ねた指摘は代表の鍵。follow-up の `key` と同じ値）。書く条件と読み方は loom の [完了の照合](../../loom/references/design.md#完了の照合)。

任意の欄 `case_coverage` は場合の照合の実施の記録で、`check: 'case_coverage'`・`method: 'machine'` の記録だけが持つ（#596。それより前の記録は持たないので、欄の無い記録を読む側は実施の状態を読めない旧い記録として扱い、合格と読まない）。指摘 0 件の記録だけでは未検査と合格を分けられないので、記録単独で次を戻せるようにする。形は `{ state, passed, cases, case_ids, failed_cases, excluded, manifest, request, targets, versions }`。

| 欄 | 中身 |
|---|---|
| `state` | `no_manifest`（`--cases` 無し）・`all_excluded`（依頼文の全ての節が対象外）・`no_targets`（段の層の対象のファイルが 1 つも無い）・`missing_targets`（段の層の対象か照らす先のファイルの一部が無い。照合は無いファイルを飛ばすので、指摘 0 件でも照合済みにしない）・`checked`（全てのファイルがあり、照合した） |
| `passed` | `state` が `checked` で `findings` が 0 件のときだけ真。ほかの状態は指摘 0 件でも偽 |
| `cases`・`case_ids`・`failed_cases` | 照らした場合の数と id、指摘のあった場合の id |
| `excluded` | 対象外の節 `{ source, reason }` |
| `manifest` | `{ path, digest }`（`digest` は場合と対象外の中身の 16 桁の指紋）。`no_manifest` のときだけ null |
| `request` | 依頼文の `{ path, sha256 }` |
| `targets` | 照らしたファイル `{ role, layer, path, sha256 }`。`role` は段の層の対象 `target` か照らす先 `basis`。無いファイルは `sha256` が null |
| `versions` | 確定の行と同じ `{ goal, basis, target, check }` |

改訂後の旧版は、`targets` の `sha256` を今のファイルと照らして読む（違えばその記録で今の版を合格にしない）。同じ周と手で照合をやり直すと同じ名前の記録を書き直す。

**書き手の登録。** 書き手は「検査を流した CLI」で、ledger を開くスキルでなければ契約を書けない。書き手の種類と `check` の名前は、その検査を書き始める P が検査の設計と一緒に登録する（登録の無い検査は記録を書けないので、その検査を使う段は登録するまで流せない）。今の登録:

| 種類 | 書き手 | `check` |
|---|---|---|
| `AUDIT_FINDINGS` | audit（LLM の検査） | `llm` |
| `VERIFY_FINDINGS` | verify（機械の検査） | `VERIFY_CHECKS`: `before`（実装の前に落ちること）・`full`（check・テスト・変異・測定）・`repro`（振る舞いの指摘の再現） |
| `LOOM_FINDINGS` | loom（段 driver の機械の検査。`record-hand` が書く） | `LOOM_CHECKS`: `test_ownership`・`design_spec`・`impl_ownership`・`impl_tests`・`case_coverage`（loom が場合から計算する）・`test_design`（loom がテストの設計の契約・仕様・goal から計算する）・`design_trace`（loom が仕様・trace・fm-run の証拠から計算する）・`analysis_design`・`analysis_evidence`（loom が分析の契約と証拠から計算する）・`goal_coverage`（loom が LLM の検査の記録の `goal` から計算する） |

triage・settle・flow・draft・probe・test・design・implement の検査と、流す CLI が未定の検査（fm-run を含む）は、書き始める P が登録する。

**follow-up の記録。** 合格を止める指摘（`docs/design/loom-playbook.md` の「共通の段」）にならない指摘は、段の記録に入れず、書き手の follow-up の記録に置く。段・周・手ごとに 1 ファイルで、項が 0 件でも書く。名前は `followups-<run>-<entry>-<round>-<hand>-<check>.json`（置き場は段の記録と同じ `place: 'staged'`）。スキーマは `FINDINGS_SCHEMA` でない `FOLLOWUPS_SCHEMA` なので、`readFindings`・段 driver・導出は読まない。読むのは loom の報告と、audit の記録の再現を待つ項を積む verify の `stage-repro`（`AUDIT_FOLLOWUPS`）。

**`FOLLOWUPS_SCHEMA`。** `schema`（1）・`run`・`entry`・`round`・`hand`（2・4）・`check`・`items`・`reproduced`（再現して段の記録へ移した follow-up の鍵。verify だけが埋め、audit は空）。項は閉じた `{ key, class, claim, layer: LAYER_IDS か null, severity: FINDING_SEVERITIES か null, path: 空でない文字列か null, quote, basis: { path, quote } か null, cause: 下の原因か null, command: 文字列か null, refused: { run_id, items: 事項の id の空でない配列, versions: { basis, target, check } } }`。`refused` は R4 で退けた理由（指摘が逆にしようとした決定の事項、照らした run、照らした手の版。版は null を持てる）で、`class` が `reopen_refused` の項だけが必ず持つ。`class` は `no_basis`（照らす先の文が無い）・`quote_mismatch`（対象か照らす先の引用が層のファイルと合わない）・`no_runnable`（動かせる物の無い手の振る舞いの指摘）・`awaiting_repro`（再現を待つ振る舞いの指摘）・`not_reproduced`（再現しなかった。`command` が実行した証拠）・`undetermined`（判定できなかった。`cause` が `not_applicable`・`no_command`・`exhausted`・`not_run`・`unverifiable`）・`proposal`（照らす先の文が求めていない追加の提案。振る舞いの提案も含み、再現を待たせない）・`reopen_refused`（原要求の全ての決定の単位の決定を同じ版・同じ照らす先の文で逆にする指摘。R4 で段の記録に書かない）。

| 種類 | 書き手 | `check` |
|---|---|---|
| `AUDIT_FOLLOWUPS` | audit（`write-findings`。段の手の LLM の検査） | `llm` |
| `VERIFY_FOLLOWUPS` | verify（`write-findings`。段の再現） | `repro` |

**`readFindings(stateDir) → [{ stage, file, data }]`。** `FINDINGS_SCHEMA` を持つ全ての種類の、`STAGE_IDS` の全ての段の置き場を `listContracts` と同じ照合で読む。並びは段（`STAGE_IDS` の順）、`run`・`entry`・`round`・`hand` の数の昇順、`check` の文字列の順（ファイル名の文字列の順だと 10 以上で崩れるため）。返り値に書き手を載せない（INV-3(a)）。

**指摘の鍵。** `<stage>/<ファイル名から .json を除いたもの>#<id>`（`findingKey(stage, file, id)`。例 `spec/findings-1-1-2-4-llm#F3`）。

`AUDIT_STATUS` の指摘は拡げない（書き手が複数で、INV-2 により 1 つの置き場には持ち主しか書けない）。

### todo の契約

`out/loom/todo-<run>.json`（`LOOM_TODO`。loom だけが書く）。1 つのファイルが 1 つの run の項目と並べ直しの記録を持ち、同じ黒板で続ける新しい run は `todo-<n+1>.json` を書いて playbook を選び直せる。

**`LOOM_TODO_SCHEMA`。** `schema`（1）・`playbook`（展開した playbook の id）・`run`（ファイル名の番号と同じ）・`items`（`[{ stage: STAGE_IDS, state: TODO_STATES, reason? }]`。playbook の段の順）・`reorders`（`[{ from, cause }]`。追記だけで、配列の順が起きた順）。`from` は `goal` を除く層の id（欠陥の層。playbook が同じ層からの並べ直しを層で数え、段から層は 1 つに決まらないため）、`cause` は指摘の鍵の配列。照らすもの: `items` が空でない、`stage` が重ならない、`check` 以外の段が `STAGE_RANK` の昇順に並ぶ（下の「導出」の「段の並び」）、`check` を含む `items` は `skipped` でない `check` 1 つだけ、`reason`（空でない）は `skipped` のときだけ持ち、そのときは必ず持つ、`cause` が空でなく重ならず各鍵が指摘の鍵の形、`LAYER_STAGE[from]` が `items` に在る（並べ直せない層の記録を書かせない）。`from` と `cause` が導出と合うかは `boardProblems` の B4 が照らす。

**`readTodo(stateDir)`。** 全ての `todo-*.json` を `listContracts` と同じ照合（名前と中身を含む）で読み、番号が 1 から抜けなく続いていなければ `LedgerError`、番号（数として）が最大のものを返す（無ければ null）。前の run の todo は `listContracts` で読める。前の run の書き換えと番号の抜けは、書く時の `sequence` の照合が拒む。

### review の対象の契約

`out/loom/review-<run>.json`（`LOOM_REVIEW`。loom の `expand-todo` だけが書く）。`run` は同じ run の todo の番号で、review でない run には無いので番号は飛ぶ。path は repo からの相対、`sha` は `hashFiles` の指紋。

| 欄 | 中身 |
|---|---|
| `schema`・`run` | `1` と run の番号 |
| `source` | `{ kind: pr・diff・path, value, base, head }`。`value` は `path` のとき path の配列、他は文字列。`base`・`head` は commit で、`head` は `path` のときだけ null |
| `targets` | 種類の決まった対象 `[{ path, sha, layer, rule }]`。`layer` は `goal` を除く層、`rule` は決めた規則（`explicit`・`contract`・`path`） |
| `refs` | 対象に無い上の層の参照 `[{ path, sha, layer }]`。`layer` は `prd`・`spec` |
| `undetermined`・`removed` | 種類を決められなかったファイルと、削除されたファイルの path |
| `checks` | 流す機械検査と再現 `[{ check, origins: [{ stage, hand }] }]`。`origins` は検査を持つ段と手 |
| `not_run` | 前提が欠けて流さない検査。`checks` の項に `reason` を足した形 |

`REPORT_SCHEMA` の任意の欄 `review`（`REPORT_REVIEW`）は、`source`・`undetermined`・`removed`・`not_run` をこの契約から写す。`unfinished` は文の配列で、audit の `AUDIT_STATUS`（`check` の手 4）の `unseen`・`undecided`・`full_review` から作り、未決の問いの主張と場所は `PROBE_QUERY` の同じ `id`・`key` の意図から引く。

### 導出

`board.mjs` の純関数。引数だけを読み、ファイルに触れない。入力は `todo = readTodo(stateDir)`（今の run）と `records = readFindings(stateDir)`（全ての run）で、`data.run === todo.run` の記録だけを見る。

指摘は、その層を作る段（持ち主）が後で周を回すまで、持ち主の段の開いている指摘に在る。置き換えるのは持ち主の段の後の周だけ。段の合否は、周の直後のその段の開いている指摘（自分の層の指摘）だけで決まり、上流・下流の層の指摘を数えない。周が終わると loom は `afterRound` の値を 1 回の書き込みで todo に書く（時点は下の「書く時点」）: 外した段が持ち主の指摘があればその段を戻し、上流の持ち主の指摘があれば並べ直し、持ち主の無い指摘があれば返す。

**用語。**

- **周。** 今の run で（段・入り・周の番号）が同じ記録の集まり。手 2・手 4、機械・LLM の記録を全て含む。
- **持ち主。** 指摘の持ち主は、その層を作る段 `LAYER_STAGE[layer]`。ただし今の todo の `items` に在るときに限る。在らなければ持ち主は無い（`goal`、`analyze` の無い playbook の `analysis`、playbook に無い段の層）。
- **上流・下流。** 周の段 `s` に対し、持ち主の `items` の位置が `s` より前なら上流、後なら下流、`s` 自身なら自分の層。

**段の並び。** `items` の位置（`idx`）に依る規則（上流と下流、`from` の選び方、`resets`）は、`items` が `STAGE_RANK` の順に並ぶことを todo のスキーマで縛り、`idx` の順が `STAGE_RANK` の順に一致するようにする。正本の上流と下流は生成物の層の順で、playbook（`create`・`fix`）の段は全てこの順に並ぶ。`items` の並びを自由にすると、同じ層の欠陥が todo によって上流にも下流にもなり、正本の規則と食い違う。

**不変条件。** 根拠は playbook の規則（周・合格・回し直し・並べ直し・2 周・同じ層から 2 回）と、利用者の決定（D1: 段の周で下流の層の指摘が出たら、今の段の合否に数えず下流の段へ持ち越し、その段に入るとき開いている指摘にする。D2: 持ち越し先の段が外されていたら、外さない段に戻す。D3: 同じ黒板で続ける新しい run は playbook を選び直せ、todo は run ごとに置く）。

| # | 不変条件 |
|---|---|
| I1 | 持ち主の在る指摘は、持ち主の段がその指摘の周より後に周を回すまで、持ち主の段の開いている指摘に在る。それより前には消えず、持ち主以外の段には開かない |
| I2 | 指摘を置き換えるのは、持ち主の段の後の周だけ（鮮度） |
| I3 | 段 `s` の周の直後、`s` の開いている指摘は、その周の指摘のうち自分の層のものに等しい。段の合否はこの値だけで決まり、上流・下流の層の指摘を数えない |
| I4 | 上流の持ち主の指摘を含む周（止まった周）は、その（段・入り）の最後の周になる。その直後に並べ直しがちょうど 1 つ続くか、run がそこで終わる（loom が手段を使い切ったとき、取り消したとき）。並べ直しを書くまでの間（probe を待つ間と一時停止）は、止まった周が最後の周のまま残る。止まった周と、それに続く並べ直しの間に、ほかの周は無い。並べ直しの `from` は、その周の上流の層のうち持ち主が最も上流のもの。`cause` は、その周の上流の層の指摘の鍵の全て |
| I5 | 持ち主の無い指摘を含む周は、run の最後の周になる（返す） |
| I6 | `skipped` の段は、開いている指摘を持たない |
| I7 | 入りの番号は 1 に、その段を戻した並べ直しの数を足したもの。戻すのは、`from` の持ち主の段とその下流の全ての段。周の数は今の入りの周の番号の最大。同じ層からの並べ直しの回数は、指定した位置より後の、`from` がその層の並べ直しの数 |
| I8 | 前の run の記録は、今の run の導出に効かない。新しい run は開いている指摘を持たずに始まる |
| I9 | 書き込みを終えた黒板では `boardProblems` が空になる。導出は下の定義域の黒板で値を持ち、外では値を決めない（投げない）。`boardProblems` は全ての入力で値を持ち、I4〜I6 と記録の形の崩れを番号つきで返す |

I5 のうち、下流の層の指摘でその層を作る段が playbook に無い場合は、正本にも D1〜D3 にも無い拡大である。指摘を落とす（I1 に反する）か、段を足す（playbook と todo の展開を利用者の決定なしに変える）か、返すかのうち、何も決めずに済み指摘も落とさないのは返すことなので、返す（`unplaceable`）。今の playbook（`create`・`fix`）では起きない。playbook を足す P が、この場合を起こす playbook を作るときに、改めて利用者に聞く。

**鮮度。** 指摘を出した段がその後に周を回しても、持ち主が別の段の指摘は置き換えない（I2）。周が前の周の指摘を置き換えてよいのは、その周の検証が設計で直した生成物を照らし直すからで、生成物を変えられるのはその層を作る段だけである。D1 は持ち越した指摘を持ち主の段が入る前に消す規則を持たない。上流の層の指摘は、並べ直しで持ち主の段が先に周を回すので、指摘を出した段が後の周を回すより前に置き換わる。失うもの: 指摘を出した段の後の周が同じ欠陥を再び出すと、持ち主の段は同じ欠陥を 2 つの鍵で開いて受け取る。どちらも持ち主の段の次の周で置き換わる。

**時刻。** 周の前後を記録と todo から導く。`idx(s)` は `todo.items` の中の段 `s` の位置。

- `resets(s)`: `todo.reorders` のうち `idx(LAYER_STAGE[r.from]) <= idx(s)` を満たすもの。配列の位置 `k` を付け、起きた順に並べる。
- `epoch(s, e)`: 段 `s` の入り `e` を作った並べ直しの位置。`e = 1` なら −1、`e ≥ 2` なら `resets(s)` の `e − 1` 番目の要素の `k`。
- `time(周) = (epoch(段, 入り), idx(段), 周の番号)` の辞書順。

この順は起きた順に等しい。並べ直し `k` の後の実行は `from` の持ち主の段から `items` の順に進み、その段とその下流の段の入りは `k` が作る。並べ直し `k + 1` を起こす周は `k` の後に起き、`k + 1` が戻す段より上流の段は `k + 1` の後には周を回さない。同じ `epoch` の中では `items` の順に段が回り、段の中では周の番号の順に回る。

**関数。**

| 関数 | 返り値 | 定義 |
|---|---|---|
| `stageEntry(todo, stage)` | int ≥ 1 か `null` | `items` に無ければ `null`。あれば `1 + resets(stage).length`（I7）。todo だけから決まる |
| `stageRounds(todo, records, stage)` | int ≥ 0 | 今の run・`stage`・今の入りの記録の `round` の最大。無ければ 0 |
| `stageResets(todo, stage)` | 位置の配列 | `resets(stage)` の各要素の位置 `k`。起きた順。`items` に無ければ空。入り `e ≥ 2` を作った並べ直しの位置は `stageResets(todo, stage)[e − 2]`（`epoch`） |
| `reordersSince(todo, layer, after = −1)` | 並べ直しの列 | `from === layer` で位置が `after` より大きい並べ直しを起きた順に。`after` を省けば全て |
| `openFindings(todo, records, stage)` | 指摘の項の配列 | 下の規則 |
| `afterRound(todo, records, stage)` | `{ kind: 'none', revive }`・`{ kind: 'reorder', from, cause, revive }`・`{ kind: 'unplaceable', layers, revive }` | 段の今の入りの最後の周の後に書くこと。下の規則 |
| `findingsFile({ run, entry, round, hand, check })` | ファイル名 | `findings-${run}-${entry}-${round}-${hand}-${check}.json` |
| `followupsFile({ run, entry, round, hand, check })` | ファイル名 | `followups-${run}-${entry}-${round}-${hand}-${check}.json`（`AUDIT_FOLLOWUPS`・`VERIFY_FOLLOWUPS` の `nameOf`） |
| `findingKey(stage, file, id)` | 指摘の鍵 | `${stage}/${file の .json を除く}#${id}` |
| `boardProblems(todo, records)` | `[{ code, text, keys }]` | 問題の項の配列。`code` は `'B1'`〜`'B6'`、`text` は人が読む文、`keys` は関わる指摘の鍵（B6 では外した段が持ち主の指摘の鍵の全て。ほかは空でよい）。下の表 |

**開いている指摘（`openFindings`）。** 段 `d` の開いている指摘は、今の run の指摘で、持ち主が `d` で、その指摘の周より `time` が大きい `d` の周が無いものの全て。並びは、出た周の `time`、`readFindings` の並び、ファイルの中の添字の順。項は `{ key, stage, run, entry, round, hand, check, method, id, layer, severity, claim, path, quote }`（`stage` は出た周の段）。この 1 つの規則から、周の直後の段の合否（I3）、並べ直しの原因と持ち越し（持ち主の段がまだ回っていないので開く）、外した段を戻した後（戻した段は周を回していないので持ち主の指摘が全て開く）が出る。経路ごとの場合分けは持たない。

**周の後（`afterRound`）。** `F` は `stage` の今の入りの最後の周の指摘とする（`stageRounds` が 0 なら空）。

1. `revive` を、`state` が `skipped` で今の run にその段が持ち主の指摘が 1 つでも在る段を、`items` の順に並べた列とする（I6）。上流・下流は問わない。並べ直しの欠陥の層の段も、持ち越す先の段（D2）も、この 1 つで戻す。
2. `F` に持ち主の無い層があれば `{ kind: 'unplaceable', layers, revive }` を返す（I5）。`layers` はその層の重ならない列を `LAYER_IDS` の順に並べたもの。
3. `F` に上流の持ち主の指摘があれば `{ kind: 'reorder', from, cause, revive }` を返す（I4）。`from` は上流の層のうち持ち主の `items` の位置が最小の層（同じ段の 2 層は `LAYER_IDS` の順で先のもの）。`cause` は `F` の中の上流の層の指摘の鍵を `F` の順に並べたもの。
4. それ以外は `{ kind: 'none', revive }` を返す。合否は `openFindings(todo, records, stage)` が空かどうかで決まる（I3）。重さの規則は P2 が持つ。

`from`・`cause` は記録と `items` の段の集合だけで決まり、`state` と `reorders` に依らないので、`boardProblems` が後から照らせる。`cause` は並べ直しの理由の記録で、開いている指摘は `cause` から導かない。

**鍵の整合（`boardProblems`）。** `S` は、上流の持ち主の指摘を含み、持ち主の無い指摘を含まない今の run の周の列（`time` の順）。`X` は、持ち主の無い指摘を含む周。全ての問題を返す。前の run の記録は照らさない（I8）。

| # | 問題にするもの | 不変条件 |
|---|---|---|
| B1 | 記録の段が `items` に無い。または記録の `entry` が `stageEntry` より大きい | I9（`epoch` が定まる） |
| B2 | 同じ（段・入り）の周の番号が 1 から抜けなく続いていない | I9 |
| B3 | `S` の周が、その（段・入り）の最後の周でない | I4 |
| B4 | 次のどれかに当たる。(i) `reorders.length` が `S.length` でも `S.length − 1` でもない。(ii) `k < min(reorders.length, S.length)` について、`S[k]` が「今の run の周のうち `epoch < k` のもの」の中で `time` が最大の周でない。(iii) 同じ `k` について、`reorders[k]` の `from` か `cause` の集合が、`afterRound` の手順 3 で `S[k]` から決まる値と違う（`cause` の鍵が記録に解けないときを含む）。(iv) `reorders.length = S.length − 1` なのに、`S` の最後の周が今の run の最後の周（`time` が最大）でない | I4 |
| B5 | `X` の周が、今の run の最後の周（`time` が最大）でない | I5 |
| B6 | `skipped` の段が持ち主の、今の run の指摘が在る | I6 |

**B4 と B5 の重なり。** B5 は「`X` の周が最後の周」だけを照らす。「`X` に周が 2 つ以上」は、2 つのうち 1 つが最後の周でないので B5 に当たる。「`X` が在るのに `reorders.length ≠ S.length`」は、`S.length` でも `S.length − 1` でもなければ B4 の (i)、`S.length − 1` なら B4 の (iv) が `S` の最後の周を run の最後の周と求めるが、`X` の周が最後の周（B5）で `X` は `S` に入らないので、両方は満たせず B4 か B5 に当たる。

B1 に当たる記録の周は `epoch` が定まらないので、`S`・`X`・B4 の (ii)・(iv)・B5 の「最後の周」の比べる相手から除く（定まらない値を比べず、1 つの崩れが余計な番号を出さないため）。B2・B3・B6 は `epoch` を使わないので、除かずに照らす。B4 の (ii) は I4 の「止まった周の直後に並べ直しが続く」と同じ: 並べ直し `k` の前に起きた周は `epoch < k` の周に等しく、`S[k]` がその最後の周であることが、間にほかの周が無いことになる。

**定義域と呼ぶ順。** `stageEntry`・`stageResets`・`reordersSince`・`findingsFile`・`findingKey`・`boardProblems` は、スキーマに合う全ての入力で値を持つ。`openFindings`・`stageRounds`・`afterRound` の定義域は、`boardProblems` が空の黒板（書き込みを終えた黒板）か、周の後の黒板（段 `s` の周の記録を書いた直後で、問題が B6 だけ、その B6 の `keys` が全てその周の指摘）。定義域の外では値を決めないが、スキーマに合う入力では投げない。loom の driver は次の順に呼ぶ。

1. 周を始める前（手 1 の前）に `boardProblems` を呼ぶ。空でなければ止まる（どう返すかは P2）。
2. 周の記録を全て書いた後に `boardProblems` を呼ぶ。周の後の黒板に当たらなければ止まる。当たれば `afterRound` を呼ぶ。
3. 下の書く時点の手順で todo を書く。書いた後の黒板は 1 の条件を満たす（I9）。

**書く時点。** I4〜I6 は書く側（loom）が保ち、書くのは周の後に進む先が決まった時だけ。2 で得た `afterRound(todo, records, s)` の値を 1 回の todo の書き込みで書く。`revive` だけを先に書かない。戻した段が止まった段より前に在ると、並べ直しの前にその段が進み、I4 が崩れるため。`check` の段には当てない（周の後に `afterRound` を呼ばず、指摘によらず `passed` にする）。

- どの返り値でも `revive` の段を `pending` にし、`reason` を消す（返して終わる run でも I6 を保つ）。
- `unplaceable` なら、ほかは変えずに返す。
- `reorder` なら、`{ from, cause }` を `reorders` に足し、`LAYER_STAGE[from]` とその下流の段のうち `skipped` でない段を `pending` にする。指摘の無い `skipped` の段は変えない。
- `reorder` で、同じ層からの並べ直しが上限に達しているとき（数え方と上限は loom の [段の並べ直し](../../loom/references/design.md#段の並べ直し)）は、probe が確定するまで todo を書かない。この間は、2 の「周の後の黒板」に当たる。確定した後は、次の手段があれば上の `reorder` を書き、無ければ `revive` だけを書いて返す。
- `none` なら、`openFindings(s)` で合否と回し直しを決める（2 周と軽い指摘の規則は P2）。

`boardProblems` が照らすのは `reorders` の列（B3〜B5）と、持ち主の指摘が在る段の `skipped`（B6）だけで、`in_progress`・`passed` の付け方と todo を展開するときの `skipped` は照らさない（P2 の todo の機械検査が持つ）。

段を回す P は、記録の `run` に `readTodo` の `run`、`entry` に `stageEntry(todo, stage)` を書く。段と層の値は兄弟のスキル名と同じ綴りを含むので（段の `test`、層の `goal`・`test`・`design`）、loom と ledger を除くスキルは literal と比べず、`opts.stage` と導出の引数へ渡すだけにする（INV-3(c)）。

## run の記録（P2）

loom・retro・単体スキルの全ての実行を、run ごとの追記だけの記録に残す。核は `scripts/runlog.mjs`（共通の親・run ID・行・排他・未確定・生存期間・黒板の run の契約）で、持ち主ごとの規則と手がかりの口は `api.mjs`、呼び出しの枠の行は `calls.mjs` が持つ。runlog.mjs は外部コマンド（git など）を使わない。書く口（`openRun`・`appendRun`・`writeRunContract`・`removeRunContract`）は api.mjs から export せず、スキルは手がかりの口（下の「境界の口」）だけで書く。

### 共通の親（不変条件）

`runsParent(start, { ref = null, env = process.env })` は、次の順で親を決める。何も作らない。

1. `ref`（`readParentRef` の返り値で `state` が `absent` でないもの）があれば `ref.parent`（参照の `run_dir` の親）。このときは置き場の根を照らさない。
2. `start` が null か空なら `LedgerError`（`cause: run_parent_unknown`）。
3. 置き場の根は、`env.LOOM_RUNS_ROOT` が空でない文字列ならその値（絶対 path でなければ `cause: run_record_failed`）、`env.NODE_TEST_CONTEXT`（`node --test` がテストの process に立て、子プロセスも継ぐ）が空でなければ `<os.tmpdir()>/loom-runs-node-test-<uid>`（uid の無い OS では `user`）、それ以外は `<os.homedir()>/.claude/loom-runs`。2 つ目は、`LOOM_RUNS_ROOT` を向けずに `node --test <ファイル>` を直接流しても本物のホームに書かないため。Node がこの変数を立てない流し方（`--test` の無い `node <ファイル>`・`--test-isolation=none`）と、変数を落として起動した子プロセスには効かないので、そこでは `LOOM_RUNS_ROOT` を一時ディレクトリに向ける。
4. 識別の元 `c` は、`realpath(start)` から祖先へ辿った最初の `.git` から導く共通の git ディレクトリの realpath。`.git` がディレクトリならそれ、ファイルなら 1 行目の `gitdir: <p>` の先 `g` の `commondir`（無ければ `g`）。根まで `.git` が無ければ `realpath(start)`。
5. 親は `<根>/<名前>-<sha256(c) の 16 進の先頭 16 桁>`。名前は `basename(c)`（それが `.git` ならその親の basename）の `[A-Za-z0-9._-]` 以外の字を `-` にしたもの（空なら `repo`）。

`start`・`.git`・`commondir`・共通の git ディレクトリ・置き場の根が読めない、`.git` ファイルの 1 行目が `gitdir:` でないときは `cause: run_record_failed`。親は stateDir の場所に依らず、対象の repo の外（既定は利用者のホームの下）に置く。根（在る最も近い祖先の realpath で、symlink も解く）が、`.git` を見つけた作業ツリー・共通の git ディレクトリ・（共通の git ディレクトリが `.git` なら）本体の作業ツリーのどれかの中にあれば、`cause: run_record_failed` で拒み、repo の中（作業ツリーにも `.git` の下にも）には書かない。記録が対象のファイルとして読まれず、repo の中身を変えないため。本体と worktree は同じ共通の git ディレクトリに解くので同じ親に並び、別の repo は名前が同じでも別の親になる。

### 記録の場所と run ID

記録は `<親>/<run ID>/rows.jsonl`。run ID は `<開始時刻の UTC の YYYYMMDDTHHMMSSmmm>Z-<乱数の 16 進 8 桁>`（`RUN_ID_RE`）。`openRun` は親を recursive で作り、`<親>/<run ID>` を recursive でない mkdir で作る。名前が既にあれば乱数を引き直し、3 回とも既にあれば失敗する。文字列の順が開始時刻の順になり、同時刻は run ID の順で並ぶ。

`openRun` は記録の場所の作成と受付の行（`seq` 1・`kind: accept`・`state: accepted`・`occurrence` 1・`run_kind`・`playbook`）の `wx` での書き込みと fsync を 1 つの開始とし、途中で失敗したら作りかけの記録の場所を消す。開始済みの印を残さないため。

### 行の欄

`rows.jsonl` の 1 行が 1 つの JSON。

| 欄 | 型 | 持つ行 |
|---|---|---|
| `run` | run ID | 全て |
| `seq` | 1 からの通し番号 | 全て |
| `at` | ISO 8601 の時刻 | 全て |
| `kind` | `RUN_ROW_KINDS` のどれか | 全て |
| `attempt`・`stage`・`subject` | 空でない文字列か null | 全て |
| `round` | 1 以上の整数か null | 全て |
| `occurrence` | 出来事の回（下の「同じ遷移と出来事の回」） | 全て |
| `state` | 空でない文字列（類 `item` は当てた後の状態） | 全て（確定の行も） |
| `versions` | `{ goal, basis, target, check }` | 全て（確定の行も） |
| `refs` | 文字列の配列（指摘や証拠への参照。既定 `[]`） | 全て（確定の行も） |
| `parent` | null か `{ run, attempt }`（`attempt` は文字列か null） | 全て |
| `item` | 種類ごとの object（下の「未解決事項の行」） | 類 `item` だけ |
| `run_kind`・`playbook` | 持ち主の名前・空でない文字列か null | `accept` だけ |
| `last_settled` | 最後の `settle` の行の `seq` か null | `end` だけ |

`versions` の鍵は goal・照らす先（`basis`）・対象（`target`）・検査条件（`check`）の版の 4 つで、ちょうどこの 4 つを持ち、各値は文字列か null。渡さなければ全て null。`record` は渡された値をそのまま残す。loom の段の手の版は `loom-cli.mjs` の `computeVersions` が作り、類 `item` の行に要る版は下の「未解決事項の行」にある。

### 行の種類

`RUN_ROW_KINDS` の値を `RUN_ROW_CLASSES` の類に分ける。

| 類 | 種類 |
|---|---|
| `accept`（受付） | `accept` |
| `hand`（手） | `start`・`settle`・`reject` |
| `stop`（停止） | `wait`（needs_input）・`block`（blocked）・`limit` |
| `resume`（再開） | `resume` |
| `event`（止めない出来事） | `rework`（差し戻し）・`redo`（上限に達してやり直しを積んだ）・`child`（子の受付・停止・終わり） |
| `item`（未解決事項） | `item`・`premise`・`split`・`resolve`・`reopen`・`hold`・`release` |
| `end`（終了） | `end` |

停止は `wait`・`block`・`limit` だけ。止めない出来事と未解決事項の行を停止に数えず、再開の対象にしない（`readRun` の `stopped` は最後の停止か再開の類の行が停止のときだけ真）。`end` の行の `state` は `RUN_END_STATES`（`complete`・`cancelled`・`failed`）のどれか。

### 同じ遷移と出来事の回

同一性の欄は `run`・`attempt`・`kind`・`stage`・`round`・`subject`・`occurrence` の 7 つ（類 `item` だけは下の「未解決事項の行」の再送の決まり）。

| 種類 | 必須の欄 |
|---|---|
| `start`・`settle`・`reject`・類 `item` | `attempt`・`stage`・`subject` |
| `wait`・`block`・`limit`・`rework`・`redo`・`child` | `subject` |
| `accept`・`resume`・`end` | なし |

`appendRun(dir, row, { policy, now, io, lockWaitMs = 10000 })` は排他の中で次を行う。

- 出来事の回は、全ての行の種類で、直前の `resume` の行の `seq`（無ければ 1）を runlog.mjs が入れる。呼び手は渡さない（`run`・`seq`・`at`・`occurrence`・`last_settled` を渡せば拒む）。再開の後に同じ手をもう一度行えば別の遷移になり、前の区間の `settle` ではその手を確定しない（`unsettledOf`）。
- 同一性の欄が全て等しい行が既にあれば、行を足さず `{ ok: true, seq: 既にある seq, duplicate: true }` を返す。`state`・`versions`・`refs`・`parent`・`at` は比べない。
- `resume` は、最後の停止か再開の類の行が停止のときだけ足す。停止していない run では足さず `{ ok: true, seq: 最後の resume の seq か null, duplicate: true }`。
- 終わった run（`end` の行がある）には足さず `{ ok: true, seq: end の行の seq, duplicate: true, ended: true }`。
- それ以外は最大の `seq` + 1 の行を `O_APPEND` で 1 回の write と fsync で足し、`{ ok: true, seq, duplicate: false }`。

必須の欄の欠け・知らない欄や種類・型の違い・`accept` の追記は、`policy` によらず書かずに `cause: run_row_invalid` で拒む。

### 排他

- 追記の 1 回の間だけ `<dir>/run.lock` を `wx` で作って印 `<pid> <ms> <乱数の 16 進 16 桁>` を書き、`finally` で中身が自分の印のときだけ消す。
- 既にある排他の持ち主の pid が死んでいる（`process.kill(pid, 0)` が `ESRCH`）ときだけ回収する。読んだ印 `m` で名前の決まる回収の排他 `<path>.<m の 16 進>` を同じ手順で取り、その中で読み直した印が `m` のときだけ消す。変わっていれば消さない。回収の排他も同じ手順でだけ消し、印を照らさずに消す補助の排他を置かない。形の読めない印は書きかけなので生きているとみなす。
- mtime の年齢では回収しない。生きた持ち主が長く書いている排他を奪うと、2 者が同じ記録に追記するため。
- 生きた持ち主の排他は 20 ms ごとに試し、`lockWaitMs`（既定 10000）で `cause: run_record_failed`（`busy: true`）の失敗にする。
- 改行で終わらない末尾の行は、強制終了で残った書きかけとして切り詰めてから足す。書き込みの失敗でも半端な行を残さない。

### 未確定と終わり

`unsettledOf(rows)` は、`start` の行のうち、その行より後ろに同じ `attempt`・`subject`・出来事の回（`occurrence`）の `settle` の行が無いものを `seq` の順に `{ attempt, subject, stage, round, at, seq }` で返す。担当の粒度は `attempt`（呼び出し）と `subject`（`<worker>:<task>`）の組。`reject` は確定に数えない。成否の欄を付けない。

`openHandsOf(rows)` は、同じ `attempt`・`subject` の最後の `start` の行が未確定の手を、その `seq` の順に `{ attempt, subject, stage, round, at, seq, from }` で返す（`seq`・`at` は最後の `start`、`from` は最初の `start` の `seq`）。再開の後に始め直した手では前の区間の `start` が `unsettledOf` に残り続けるので、手が閉じたかはこちらで見る。

`childRowsOf(rows, hand)` は、`openHandsOf` が返した手 `hand` の試行の下で `from` より後ろに書かれた子の行（`child`。受付の行を除く）を返す。`settleOwn` が `childOf` に渡す行と同じ。

`end` の行は `last_settled`（最後の `settle` の行の `seq` か null）を持つ。`readRun(dir) → { run_id, run_kind, started_at, rows, unsettled, stopped, ended, end, last_settled, tracked }`（`tracked` は下の「未解決事項の行」）。読めないときの cause は下の「持ち主ごとの記録の規則」の決め方による。改行の無い末尾の行は読み飛ばす。

### 未解決事項の行

未解決事項（要求 → 事項 → 前提 → 証拠）の関係を、run の記録の類 `item` の行に残す。契約の正本は `docs/design/loom-playbook.md` の「未解決事項と完了」。別の台帳や契約の種類は置かず、書く口は `record`、読む口は `readRun` の `tracked` と、R4 の根拠を書かずに照らす `reopenGroundOf`（下の「拒む行」）だけ。行の中身の照合と導出は `scripts/items.mjs` の純関数が持つ。

`subject` が事項か前提の id（この 2 つで 1 つの名前の空間）。呼び手は `state` を渡さず、追記のときに当てた後の状態（前提は `source`）が入る。今の状態は後の行で変わるので、`state` でなく `tracked` から読む。

| 種類 | `item` の欄 | 当てると | 遷移 |
|---|---|---|---|
| `item` | `{ requirement, quote, case?, needs? }` | 要求に結び付く事項を未解決で足す。`record` は、`requirement` が goal の契約の `goal`・`criteria` の id で、`quote` がその文に逐語であることを照らす | — |
| `item` | `{ needs }` | 在る未解決の事項の、依る前提・事項の一覧を置き換える | T2 |
| `premise` | `{ source, text, needs?, evidence?, reason? }` | 前提を足す。在る前提なら `reason` を要り、置き換えて依る先を失効させる。`refs` に出典 | T2・T9 |
| `split` | `{ children: [{ id, quote, case? }] }` | 子を足して分解済みにする。子の一覧は置き換え。在る id は状態を保ったまま子になる | T1 |
| `resolve` | `{ evidence }` | 解決にする。`versions` に照らす先・対象・検査条件の版 | T5・T6 |
| `reopen` | `{ reason, evidence? }` | 解決か分解済みを未解決に戻し、依る先を失効させる。`reason` が `evidence`・`version` なら、`versions` に `resolve` と同じ 3 つの版 | T9 |
| `hold` | `{ waits, action, resume }` | 未解決の事項を保留にする。`waits` は待つもの（`approval`: 明示の承認が要る外部操作、`evidence`: 足りない証拠）、`action` は実行しなかった操作か足りない証拠、`resume` は再開の条件 | T7 |
| `release` | `{ arrived }` | 保留を未解決に戻す。`refs` に揃ったもの（承認の回答など）の記録 | T8 |

- `case` は、同じ文のうち受け持つ場合。無ければ文の全体。
- `source` は `decision`（既存の決定）・`fact`（確かめた事実。`evidence` が要る）・`judgment`（自律判断）・`unverified`（未確認の事実）。証拠の足りない事実を `fact` に読み替えない。
- `evidence` の項は `{ kind, at, text }`。`quote` は照らす先の path と逐語の文、`observation` は確かめた場合と観測。証拠を持つ行は、確かめたときの `basis`・`check` の版を `versions` に持つ（`resolve` と、`reason` が `evidence`・`version` の `reopen` は `target` の版も要る）。証拠の記録や指摘の id は `refs` に置く。
- `reason` は `evidence`・`version`・`correction`（利用者の訂正。`refs` にその記録）。

**今の記録との写像。**

| 関係の表 | 記録 |
|---|---|
| 要求 | goal の契約（写さず `requirement` の id と引用で指す） |
| 事項・前提 | 類 `item` の行の `subject` |
| 証拠と版 | `resolve`・`reopen`・`premise` の行の `item.evidence`・`versions`・`refs` |
| 試行と反例（T3・T4） | 今の `start`・`settle`・`reject`・`rework` の行のまま。事項の状態は動かさず、`settle` を解決の証拠に読み替えない |

**拒む行。** `appendRun` が排他の中で今の行に当てて照らし、当てられない行は書かない。`policy` によらず投げる。

| `rule` | 拒むもの |
|---|---|
| R1 | 親子と「依る」の辺を合わせた循環。祖先と同じ `quote`・`case` の子 |
| R4 | `reason` に見合う変化の無い `reopen` と、在る前提の変更。`evidence` は、同じ `basis`・`check` の版でその id に照らしていない文か観測が 1 つ以上要る（前の引用の一部だけの引き直し、空白の違い、`refs` だけの違いは新しくない）。`version` は `basis`・`target`・`check` のどれかが前の値と違うこと。どちらかの行で null の版は変化に数えないので、版を渡さずに残した `split`・`premise` は `version` では変えられない（後で版の変化を根拠にするなら、その行に `versions` を渡しておく）。`correction` は、その id のどの種類の行の `refs` にもまだ無い `refs` が要る |
| T | 今の状態から起きない遷移（未解決の `reopen`、解決の `split` など） |

`reopenGroundOf(rows) → (id, { evidence, versions }) → 'evidence' | 'version' | null` は、行を書かずに R4 と同じ判定で、その証拠と版で事項を開き直す根拠を返す（両方あれば `evidence`、どちらも無ければ null。`correction` は答えない）。`rows` は `readRun` の `rows`、`evidence` は `reopen` の行の `item.evidence`、`versions` はその行の `versions` と同じ形。記録に無い id と、解決・分解済みでない事項は `reopen` の行と同じく拒む。audit の `write-findings` と loom の `record-hand --resolve` が使う。

`cause` は `run_item_refused` で、`extra.rule` に上の値を持つ。形の誤りと記録に無い id は `run_row_invalid`。言い換えた同じ問いと、観測の文面だけを変えた同じ反例は機械では分からず、独立した検証が見る。

**失効（T9）。** 失効は行を足さずに導く。変わったものに直接か間接に依る先だけを戻し、依らないものは証拠と版も変えない。

- 依る前提か事項が変わった事項は、解決・分解済みから未解決に戻る。前の子は、分け直すまで残件に残る。
- 子が変わっただけの親は、解決だけを外して分解済みに戻る。分解の根拠は変わっていないため。
- 依る先が変わった前提は `stale` になる。確かめ直しは同じ中身でも受け、`reason` は要らない。

**再送。** 類 `item` は 7 つの欄の同一性を使わない。対象の今の状態を決めた行と、`run`・`seq`・`at`・`occurrence`・`state`・`parent` のほかが全て同じ行だけを再送とする（要求からの登録は、同じ行が在ればいつでも）。7 つの欄だけで比べると、同じ段・周の 2 回目の開き直しや、失効の後の確かめ直しが黙って捨てられるため。

**`tracked`。** `{ items, premises, remaining }`。

- `items` の項: `{ id, state, requirement, attached, parents, children, needs, evidence, versions, refs, reopened, hold }`。`attached` は、要求から子を辿って届くか。`state` は `open`・`split`・`resolved`・`held`。`evidence`・`versions`・`refs` は解決のときだけ値を持つ。`reopened` は最後に戻った理由 `{ seq, reason, from }` で、失効なら `reason: dependency` と失効の元の id。`hold` は保留の間だけ `{ waits, action, resume, seq }`、ほかは null。保留は解決していないので `remaining` に残り、依る先の失効でも保留のまま。
- `premises` の項: `{ id, source, text, needs, evidence, versions, refs, stale }`。
- `remaining`: `attached` の事項のうち、解決でないものの id。
- 類 `item` の行の無い記録では null。事項を記録していないことを表し、残件が無いことではない。`complete` の `end` や `settle` から解決を補わない。

ここは関係の保存と R1・R4・T7・T8・T9 までを持つ。依る前提と子の状態に照らした解決の拒否（R2・R5）と条件付きの判定は `tracked` の `source`・`stale`・`children` と resolve の行の順から loom の最終確認（`completion.mjs`）が、同じ状態の再試行（R3）は #439 が段の driver で判定する（`tracked` は持たない）。材料は loom の run の記録だけで、差し戻しの行の反例の鍵（`cx:`）・照らす先の版（`ver:`）・検査条件の版（`chk:`）・移った手段（`means:`）と、probe の手の確定の行の前提（`premise:`）。この前提は類 `premise` の行に書かないので、R4・T9 の失効の対象にならない。`remaining` が空でない間（未解決・分解済み・保留が残る間）は完了にしない読み替えも、loom の最終確認が持つ。`tracked` の `remaining` が空でも run の完了とは限らない。

### 一覧

`listRuns(start, { ref, env }) → [{ run_id, dir, run_kind, started_at, last_seq, ended, unsettled }]` は、親の直下で `readRun` が通る記録の場所を、開始時刻の新しい順、同時刻は run ID の昇順で返す。通らないものは除く。親が読めなければ `[]` を返し、作らない。repo 単位の一覧や共有の索引は書かない。並行する run が同じファイルを書かず、索引の更新の競合と食い違いが起きないため。

`scanRuns(start, { ref, env }) → { runs, unreadable }` は、読めない記録を開示する読み手のための一覧。

- `runs` は `listRuns` と同じ項・同じ順。
- `unreadable` は、名前が run ID の形で `readRun` が通らない記録の場所の `{ run_id, dir, run_kind, started_at, cause, reason }`。並びの規則は `runs` と同じ。`run_kind` は 1 行目が正しい受付の行のときだけ値を持ち、ほかは null。`started_at` は run ID の時刻。
- 親が無ければ両方とも空で、作らない。在るのに列挙できなければ `run_record_failed` で投げる。

### 生存期間と失敗の分類

`runTransition(run, request)` の `run` は `readRun` の返り値か null、`request` は `RUN_REQUESTS` のどれか。

| request | null | 終わっていない | 終わった |
|---|---|---|---|
| `accept`（loom の入口の受付） | `open` | `append` | `ended` |
| `init`（retro・単体スキルの init の受付） | `open` | `append` | `open` |
| `resume`（再開・answer・再送） | `missing` | `append` | `ended` |
| `continue`（loom の終わった run の後の `expand-todo`） | `missing` | `append` | `open` |
| `end`（complete・取消・回復不能な失敗） | `missing` | `end` | `ended` |

| 返り値 | 呼び手がすること |
|---|---|
| `open` | 同じ親の下に新しい run を開く（前の run の記録は変えない） |
| `append` | 同じ run に追記する |
| `end` | 終了の行を書く |
| `ended` | 行を足さず、新しい run も開かず、終わったことを返す |
| `missing` | 続ける run が無い |

`failureClass({ unrecoverable = false })` は `unrecoverable` が true のときだけ `end`、それ以外（台帳や記録の読み書きの失敗を含む）は `blocked`。終えるのは呼び手が回復不能と明示したときだけで、読み書きの失敗は直した後に同じ run で続ける。

### 黒板の契約の 2 つの種類

| 種類 | 置き場 | 欄 |
|---|---|---|
| `KIND.RUN_PARENT` | `out/run/parent.json` | `{ schema: 1, owner, run_id, attempt_id: 空でない文字列か null, run_dir }`。子が結び付く親の参照。run を持つ全ての持ち主が書く 1 つの種類で、生きた run と今の試行を指す（開いたばかりで子を呼ぶ手の無い間は `attempt_id: null`） |
| `KIND.RUN_SELF` | `out/run/self-<owner>.json` | `{ schema: 1, owner, run_id, run_dir, repo: 空でない文字列か null }`。持ち主ごとの自分の run の束縛。`run_id` と `run_dir` は共に値を持つか共に null。共に null の形を書く口は無く、`readSelfRun` はその形を `run: null` で返すので、`bindRun` は自分の run が無いときと同じく新しい run を開く。名前と `owner` を `nameOf` で照らす |

`dir` の `run` は持ち主の名前でないので、スキルの `writeContract` では書けない（登録簿の項の `runlog: true` を `entryFor` が引かない）。書くのは runlog.mjs の `writeRunContract`・`removeRunContract` だけ。読むのは `readContract` でもよい。

`readParentRef(stateDir, { self = null })` の返り方:

| 返り値の `state` | 条件 |
|---|---|
| `absent` | 契約が無い（`{ state: 'absent' }` だけ） |
| `ended` | 参照の先の run に `end` の行がある |
| `self` | 終わっておらず、`run_id` が `self` と同じ |
| `live` | 終わっておらず、`run_id` が `self` と違う |
| （投げる） | 契約か参照の先の記録が読めない、`run_id` が記録の場所の run と違う（cause は下の「持ち主ごとの記録の規則」の決め方。`extra` に参照の `run_id` と、それが `self` と同じかの `self` を持つ） |

`absent` 以外は `{ state, owner, run_id, attempt_id, run_dir, parent }`（`parent` は `run_dir` の親）。`readSelfRun(stateDir, owner)` は契約が無ければ null、あれば `{ ...契約の欄, run }`（`run` は `run_id` が null なら null、あれば `readRun` の返り値）。先が読めない・`run_id` が違うときも同じ決め方で投げる。

### 持ち主ごとの記録の規則

`RECORD_RULES`（api.mjs の凍結した表）。項は `{ owners, refs, mode, policy, request }`。自分の run を持つ持ち主（loom・retro）は表の `mode: own` の項の `owners` から導き、表の外に名前の一覧を置かない。`owners: null` はそれ以外の全ての持ち主。

| 持ち主 | 親の参照の `state` | 束縛 `mode` | `policy` | 自分の run を開く求め |
|---|---|---|---|---|
| loom | `absent`・`self`・`live`・`ended` | `own` | `stop` | `accept` |
| retro | `absent`・`self`・`live`・`ended` | `own` | `stop` | `init` |
| それ以外 | `live` | `child`（親の run の子） | `stop` | — |
| それ以外 | `absent`・`self`・`ended` | `self`（単独の自分の run） | `try` | `init` |
| どれでも | 先が読めない | — | 投げる | — |

表は親の参照の 1 つの種類（`KIND.RUN_PARENT`）の `state` だけを読み、親が loom・retro・単独の単体スキルのどれかを見分けない。束縛は口を呼ぶたびに、自分の束縛の契約 → 親の参照 → 要るときだけ自分の run の記録、の順に読み直す（親の今の試行が変わるため）。

- 親の参照の先が読めないときは、どの持ち主でも投げて止める（別の run を作らない）。自分の束縛の契約が読めないときも `run_ref_broken` で投げる。
- loom・retro 以外の持ち主で、自分の run の記録（親の参照が自分の run を指すときの参照の先を含む）が `run_record_failed` で読めないときは、`try` の単独（`self`）として記録無しで続け、投げない。`run_ref_broken` のときは投げる。

`RUN_POLICIES` は `stop`（記録の失敗を投げる）と `try`（投げずに記録無しで続ける。開けなければ `openRun` は null、追記は `{ ok: false, error }`）。

| cause | 意味 |
|---|---|
| `run_record_failed` | 在る記録の場所や `rows.jsonl` を読み書きできない（排他の待ち切れ、記録の場所を作れない、`.git` を読めないを含む） |
| `run_ref_broken` | 参照の先が記録でない: 記録の場所か `rows.jsonl` が無い（`ENOENT`）、行が JSON でない、1 行目がその記録の場所の受付の行でない、未解決事項の行が書くときの形（証拠・版・当てた後の `state` を含む）でないか順に当てられない、参照の `run_id` が違う、黒板の契約が読めない |
| `run_parent_unknown` | repo のディレクトリも親の参照も無く、共通の親を導けない |
| `run_row_invalid` | 呼び手が渡した行や引数の誤り（`policy` によらず投げる） |
| `run_item_refused` | 未解決事項の行が、今の関係に当てられない（`extra.rule`。`policy` によらず投げる） |
| `run_ref_missing` | `own` の持ち主の自分の run の束縛が無い（`ownRun`） |

読み出し（`readRun`・`readParentRef`・`readSelfRun`）と追記（`appendRun`）は同じ 1 つの決め方で cause を付ける。読めるが書けない親の記録への追記は `run_record_failed`、消えた記録の場所は読み出しでも追記でも `run_ref_broken` になる。

### 境界の口

`openLedger` の手がかりの口。

- **`bindRun({ repo = null }) → { mode, run_id, attempt_id, run_dir, opened, ended }`。** 唯一の束縛の口。`init` が内で呼び、台帳を作らない CLI と前の台帳がある再初期化の分岐は直に呼ぶ。`repo` は null か、`runRepoOf` が受ける実在するディレクトリ（違えば何も書かずに `LedgerError`）。`runRepoOf(raw, { flag = '--repo' }) → realpath | null` は、記録のための repo の引数を照らす読む口（無ければ null、実在するディレクトリでなければ `flag` の名前つきの `LedgerError`）。
  - `child`: 親の記録に `{ kind: child, attempt: <親の attempt_id か ->/<owner>, subject: <owner>:accept, state: accepted, parent: { run, attempt } }` を `stop` で足す。
  - `own`・`self`: `runTransition(自分の run, 規則の求め)` が `append` なら何も書かない。`ended` なら何も書かずに `ended: true`（`accept` の求めの loom だけ。retro・単独の `init` は `open`）。`open` なら `openRun`（`start` は `repo` か束縛の `repo`、`ref` は親の参照）で開き、`RUN_SELF` と `RUN_PARENT`（`attempt_id: null`）を書く。書けなければ `end`（`state: failed`）を `try` で足し、2 つの契約を前の中身に戻す。`self` は、自分の run の記録が `run_record_failed` で読めない（記録無しの束縛）か `openRun` が null を返すとき、何も書かずに `run_id: null` を返す。自分の束縛と親の参照を書けないときも `run_id: null` を返すが、開いた記録の場所は受付の行と `end`（`state: failed`）の行を持って残る。
- **`init(L, { repo = null, after = null, status = null })`。** `bindRun({ repo })` → 台帳の `init(L)` → `after(L)` → `status`（`{ file, data: (L) => 中身 }`）があればその status を `writeContract` で書き、初期化の手の `start`・`settle`（`stage` は持ち主、`subject: init`、`state` は `started`・`initialized`）を `record` で足す、の順。`bindRun` が投げれば台帳を作らない。台帳の `init` の後の失敗では台帳を消し、この呼び出しで新しく書いた status も消す（前から在った status は消さない）。どこかが投げたとき、この呼び出しで run を開いていれば `end`（`state: failed`・`refs: [error:<message>]`）を `try` で足して 2 つの契約を前の中身に戻し、`child` なら親へ子の終わりの行（`failed`）を `try` で足し、元の例外を投げる（`LedgerError` でない例外は同じ message の `LedgerError`（`cause: init_failed`）に包む）。返り値は台帳の `init` のまま。
- **試行の導き方。** 呼び出しの枠は `call_id`、手を足す口は `<stage>:<round か ->:<subject>` を元にする。`own`・`self` はそのまま、`child` は `<親の attempt_id か ->/` を前に付け、`parent: { run: 親の run_id, attempt: 親の attempt_id }` を足す。呼び手は試行を渡さない。
- **`record(row) → { ok, recorded, seq, duplicate, ended, attempt }`。** `row` は `{ kind, stage, round, subject, state, versions, refs, item }` で、`kind` は `start`・`settle`・`reject`・`rework`・`redo`・`child` と類 `item` だけ。`item` は類 `item` だけが持ち、`state` は類 `item` では渡さない。`attempt` を渡す・知らない欄・`stage` か `subject` の欠けは、束縛を問わず `run_row_invalid`。`own`・`self` は `start` の前に、自分の run が停止していれば `{ kind: resume, state: resumed }` を同じ `policy` で足す。`child` は親の記録に足す。記録の無い束縛では `{ ok: true, recorded: false, seq: null, duplicate: false, ended: false, attempt }`、`stop`（`own`・`child`）の失敗は投げ、`try` の失敗は `{ ok: false, recorded: false, attempt }`、終わった run では `ended: true`・`recorded: false`。
- **`runBinding() → { mode, run_id, attempt_id, run_dir, ended, stopped }`。** 書かずに束縛を判定する。`own`・`self` の `attempt_id` は、親の参照が自分の run を指すときのその試行（ほかは null）。
- **`setAttempt(attempt)`。** `RUN_PARENT` を自分の run と `attempt` に書く（子を呼ぶ手ごと。他の持ち主が書き換えた後も自分の run に戻す）。`own` は親の参照を読まずに `ownRun()` の束縛から書き、書けなければ `run_record_failed` で投げる。`self` は自分の run があるときだけ書き、失敗を捨てる。`child` は何もしない。
- **`unsettled()`。** 束縛の run の `unsettled`。`child` は `attempt` が `<親の attempt_id か ->/` で始まるものだけ。記録の無い束縛は `[]`。
- **`runOf(owner)`。** `readSelfRun(stateDir, owner)` の `run` か null。
- **`own` の持ち主（loom・retro）だけの口。** ほかの持ち主が呼ぶと `LedgerError`。
  - `ownRun() → { run_id, run_dir, ended, stopped, end_state }`: 親の参照に頼らず自分の束縛から読む。束縛が無いか `run_id` が null なら `cause: run_ref_missing`、先が読めなければ読み出しの cause のまま投げる。
  - `guard(fn)`: `fn` が `run_record_failed`・`run_ref_broken`・`run_ref_missing`・`ledger_load` のどれかの cause で投げたら、次の手に進まず `{ ok: true, stop: 'blocked', cause, reasons: [message] }` を返す。ほかの例外はそのまま投げる。
  - `writeRunFile(name, text)`: 自分の run の記録の場所に、一時のファイルから置き換えて書く。`name` は `/^[a-z0-9_-]+\.json$/`（`rows.jsonl`・`run.lock` と重ならない）。名前の違いと終わった run は `LedgerError` で拒み、書けなければ `run_record_failed` で投げる。行は足さない。
  - `settleOwn({ peerOf, childOf })`: 自分の run の開いている手（`openHandsOf`）ごとに確定を探して `settle` の行（`versions` は最後の開始の行のもの）を `stop` で足す。`peerOf`・`childOf` の一方でも関数でなければ `LedgerError`。
    - `peerOf(hand)` が持ち主の名前を返せば、その持ち主の run が手の最初の開始より後に始まり、最後の終わりか停止の行の `state` が `complete` のときだけ、その行で確定する（`refs: [run:<run ID>]`）。
    - null なら `childOf({ hand, start, rows })` が返した行の全てで確定する（`refs` は行ごとの `child:<seq>`、`state` は `seq` が最後の行のもの）。`start` は最後の開始の行、`rows` は手の最初の開始より後の子の終わりか停止の行（`attempt` が `<手の attempt>/` で始まり、`subject` が `:accept` で終わらないもの）。どのスキルのどの行で終えたとみなすかは呼び手が決め、ledger はスキルの名前を持たない。
    - 見つからない手（`childOf` が `[]` を返した手を含む）は未確定のまま残す。追記の失敗は `run_record_failed` で投げる。
  - `load`・`loadOrNull` の失敗は、下の「終わりの口」の記録を試みた後、`cause: ledger_load` の `LedgerError` にして投げる。
- **`continueRun() → { opened, run_id? }`。** loom（規則の求めが `accept` の持ち主）だけ。終わった run の後の `expand-todo` が、この口で新しい run を開く（終わった後の `next` は何も書かない）。`runTransition(自分の run, continue)` が `open` なら同じ親の下に新しい run を開いて 2 つの契約を移し `{ opened: true, run_id }`、`append` なら `{ opened: false }`、`missing` と loom 以外は `LedgerError`。

### 呼び出しの枠の行

`ingest`・`claim`・`submit` の枠は、hook の後、`save` の前に、`bindRun` と同じ束縛と `policy` で行を足す（`query` は足さない）。`attempt` は試行の導き方の枠の値、`stage` は `argv.stage`（claim）か `pending.step`（どちらも文字列でなければ持ち主の名前）、`round` は `L.cycle`。

| 枠 | 足す条件 | kind | subject | state | refs |
|---|---|---|---|---|---|
| `claim` | `take` の返り値の `tasks`（配列）か単数の `task`（object）の、`id` が空でない文字列の各要素 | `start` | `<worker>:<task.id>` | `claimed` | `[task.result_path]`（文字列のときだけ） |
| `submit` | 結果のファイルが読め、`accept` の返り値の `ok` が true | `settle` | `<worker>:<task>` | `accepted` | `[結果のファイルの path]` |
| `submit` | 結果のファイルが読め、`ok` が true でない | `reject` | `<worker>:<task>` | `rejected` | 同じ |
| `ingest` | `closeCall` の後 | `settle` | `call` | `closed` | `[]` |

結果のファイルが無いか JSON でない `submit` は行を足さない（担当は未確定のまま残る）。`start` の前の再開は `record` と同じ。`ingest` は、run が終わっていなければ、その呼び出しの未確定の担当のうち、開始の行の後に同じ `attempt` と `subject` の `reject` の行が無く、開始の行の `refs` の最初の結果のファイルが通常のファイルで mtime が開始の行の `at` 以後のものを `{ kind: settle, state: recovered, refs: [その path] }` で確定し、ほかは未確定のまま残す。`stop` の追記の失敗は `save` の前に投げ、台帳はその操作の前のまま残る。`try` の失敗は捨て、`save` と返り値を変えない。

### 終わりの口

`finish({ stop, reasons = [], cause = null, refs = [], round = null }) → { ok, recorded, seq, duplicate, ended }`。`stop` は終える `complete`・`cancelled`・`failed` か、止める `needs_input`・`blocked`・`limit`。`h = sha16(JSON.stringify([stop, reasons, cause]))`。

| 束縛 | 終える | 止める |
|---|---|---|
| `own`・`self` | `{ kind: end, state: stop, refs }` | `{ kind: wait・block・limit, stage: 手がかりの段か持ち主, round, subject: <stop>:<h>, state: stop, refs }` |
| `child` | 親の記録に `{ kind: child, attempt: <親の attempt_id か ->/<owner>, subject: <owner>:<stop>:<h>, state: stop, refs }`（親を止めず終えない） | 同じ |

- 停止の行を書くのはこの口だけ。同じ `stop` の書き直しは同じ遷移なので足されない。記録の無い束縛では `recorded: false` を返す。
- REGISTRY の `status` が true の種類の `writeContract` は、保存の後に `data.stopped` があれば `finish({ stop, reasons, cause, refs: [status:<file>], round: 整数なら data.cycle })` を呼ぶ。status を書かない CLI は完了の口で `finish` を直に呼ぶ。保存の後の追記が失敗しても status は保存されたままで、同じ status の書き直しで書き直せる。
- `load`・`loadOrNull` が `busy` でない `LedgerError` を投げたら、`finish({ stop: blocked, reasons: [message], cause: ledger_load })` を `try` で試み、元の例外を投げる。持ち主を問わず、run を終えない（`own` は投げる例外の cause を `ledger_load` にする）。直した後の手の開始で再開の行が書かれ、同じ run で続く。

束縛の口を単体スキルの入口、終わりの口（と status の書き込み）を完了の口とする。各 CLI の `next` の停止の分岐はスキルごとに散らばるので、そこに手を入れず、全てのスキルが通る 2 つの口で単独の run の始まりと終わりを記録する。

## 人が読む CLI

`scripts/ledger-cli.mjs`。何も書かない。`status`・`log` の引数は `<command> --state <stateDir>` だけで、ほかの引数・未知のコマンド・`--state` の欠けは拒む。出力は標準出力の 1 つの JSON（2 字下げ）。

| コマンド | 出力（成功） |
|---|---|
| `status` | `{ ok: true, statuses: [{ kind, file, stopped, questions, pending, agents_total }], invalid: [{ kind, file, problems }] }`。登録簿の status の種類の全てを `listContracts`・`readContract` と同じ照合で読み、無い契約ファイルは載せない。`kind` は `KIND` の鍵の名前（`GOAL_STATUS` など） |
| `log` | `{ ok: true, rows: [{ seq, at, skill, stage, kind, decision, pointers, retracts, retracted_by }] }`。`readLog` の結果。`log.tsv` が無ければ `rows: []` |

| 場合 | 終了状態と出力 |
|---|---|
| 成功（`status` で `invalid` が空） | 0 |
| `status` でスキーマに合わない契約ファイルがある | 2。上の形のまま `ok: false` にし、`invalid` に載せる（合う契約ファイルは `statuses` に載せる。人が全体を見られるように、1 つの崩れで止めない） |
| `log` で行の照合に落ちる | 2。`{ ok: false, error }`（`error` は行の番号と理由） |
| stateDir が無い・引数の誤り | 2。`{ ok: false, error }` |
| それ以外の例外（`LedgerError` でない例外。`log.tsv` を読めないなど。`status` の読めない契約ファイルは `invalid` に載せる） | 1。`{ ok: false, error }` |

**`body <ディレクトリ名>`**（#341。形と理由は loom の [references/design.md](../../loom/references/design.md#入口と-playbook341) の「兄弟の本文の出し方」）。ledger の隣（`../`）のディレクトリの `SKILL.md` を読み、1 行目に `SKILL_DIR=<そのディレクトリの実体の絶対 path>`、続けて frontmatter を除いた本文（`[SKILL_DIR]` を 1 行目の path に置き換えたもの）を標準出力に書く（JSON でない）。名前が `^[a-z0-9-]+$` に合わない、ディレクトリか `SKILL.md` が無い、frontmatter が無い、出力が 30,000 字を超える、引数が 1 つでない、読み出しが例外を投げる（読めない `SKILL.md` など）場合は、標準出力に何も書かず、標準エラーに理由を 1 行書いて終了状態 2（上の表の終了状態 1 は `body` には無い）。名前を固定の一覧と比べない。

## 写しの正本と一致のテスト

**正本の置き場。** `scripts/canon.mjs` に 2 つの区間を置く。

- `// <ledger-checks>` 〜 `// </ledger-checks>`: `isStr`・`arr`・`isRel`・`canon`・`stripNums`・`norm`・`wholeLine`・`fenceMask`・`QUOTE_MIN`・`QUOTE_RULE`・`quoteProblem`。区間はモジュールの実行される文で、区間の後の `export { ... }` から api.mjs が再 export する（ledger の中に写しを 2 つ持たない）。
- `// <wave-loop>` 〜 `// </wave-loop>`: 呼ばれない `async function waveLoop(A, agent, parallel, phase, log, promptFor, agents, rowsOk) {` の本体に字下げなしで置く（構文は import で確かめ、実行はしない）。`rowsOk` は区間に宣言せず、loom.md のとおり引数にする。

`canon.mjs` は `export const meta` を持たず `.js` でもないので、公開の操作（`register_plugin.py` の `inspect_workflow_scripts` は `scripts/*.js` の `export const meta` だけを移す）と quick_validate（`scripts/*.js` を Workflow script として照らす）の対象にならない。

区間の外にも値を置く。`PREVENT_LEVELS` と、段・層・重さの語彙（`STAGE_IDS`・`STAGE_RANK`・`LAYER_IDS`・`LAYER_STAGE`・`STAGE_LAYERS`・`STAGE_DOC_KIND`・`FINDING_SEVERITIES`）は、使う Workflow source がまだ無いので区間に入れない（入れると 7 つの source に使わない写しを置くことになる）。Workflow が役の出力の層を照らすときに、同じファイルの中で区間へ移す。

**写しを持つ source。** loom のスキル（loom.md の決定 3 の 11 の名前のうち `.agents/skills/` に在るもの。ledger を除く）の Workflow source（未公開は `scripts/*.js` の `export const meta` を持つもの、公開後は `plugins/loom/workflows/<名前>-run.js`。loom の名前でない Workflow source は含めない）。

**一致のテスト（`tests/loom-copies.test.mjs`）。**

- 役を持つスキル（`scripts/roles.json` が在るスキル。静的に決まる）は、未公開の間は `scripts/` に Workflow source を 1 つ以上持つ。
- 全ての loom の Workflow source は `<wave-loop>` の印の行をそれぞれちょうど 1 つずつ、始まりを先に持ち、区間の行から行全体が `//` の注釈の行と `const rowsOk =` の宣言（と続く字下げの継続の行）を除いた本文が、正本の区間の本文と同じ文。
- `<ledger-checks>` の印を持つ source は、その区間が正本と同じ文。印を持たない source も持つ source も、区間の外のトップレベルに正本の区間が宣言する名前を宣言しない（違う写しを区間の外に置かせない）。
- 違反は source の path・区間・最初に違う行番号で返す。

## 不変条件の静的な検査

### parser を使う根拠

正規表現では足りない。scripts には、行の正規表現では誤る次の形がある。

| 形 | 正規表現で起きること |
|---|---|
| 複数行にまたがる import | 1 行ずつでは文を拾えない |
| `export { ... } from` の再 export | import の辺なのに import の正規表現に当たらない |
| 動的な `import()` | 静的な import の正規表現に当たらない |
| template literal の中の `import { writeFileSync } from 'node:fs'` | import ではないのに当たる |
| 正規表現の literal の中の引用符と、import の path の文字列との比較 | import ではないのに当たる |

INV-2 と INV-3 は、呼び出しの引数がどの式か・比較の両辺の値がどこから来たかという式の構造を読む。parser は、`tests/bp-script-shared.test.mjs` などが既に使う acorn（`plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime` に版を固定して置かれ、`make test` が前提の `runtime-deps` で入れる）を `createRequire` で読む。検査器を ledger の scripts に置かないのはこのため（別の plugin の package の import は INV-1 の違反で、配布物にも入る）。検査器は兄弟のスキルのファイルを読むので、どのみち loom.md の規則でリポジトリ直下の `tests/` に置く。

parse の option は `ecmaVersion: 'latest'`・`sourceType: 'module'`・`allowReturnOutsideFunction`・`allowAwaitOutsideFunction`・`allowHashBang`（Workflow source は関数の外に `await` と `return` を持つ）。

### 検査器の形

`tests/helpers/loom-inv.mjs` の `checkSkills({ skillsRoot, skills, ledger, invariants }) → [violation]`。

- `skills` は兄弟とみなすスキルのディレクトリ名、`ledger` は ledger のディレクトリ名か null（無いものとみなす）、`invariants` は当てる不変条件。
- 違反は `{ inv, file, line, end_line, reason, fix, key? }`。`file` は `skillsRoot` からの相対、`line` は違反の式か文の始まりの行。`reason` は何がなぜ違反か、`fix` は直し方の 1 文（下の各表）。
- 対象は各スキルの `scripts/` の下の全ての `.mjs`・`.js`（テストと fixture を含む。scripts の中の symlink のディレクトリは辿らない）。ledger のディレクトリには INV-1 だけを当てる（INV-2〜INV-4 は ledger を外す。ledger は置き場と種類の対応を持つ登録簿で、持ち主を `import.meta.url` からしか導かないことで縛る。loom.md の INV-3 の行）。INV-3 は loom（router）も外す。並びの表で下のスキルの名前を持つのが loom の責務で、呼ばれる側が呼ぶ側を知らないという禁止に当たらないため（loom.md の INV-3 の表の下の段落）。
- `inv` は `INV-1`・`INV-2`・`INV-3(a)`・`INV-3(b)`・`INV-3(c)`・`INV-4` のどれか。`invariants` は番号（`INV-3` なら (a)〜(c) の全て）で渡す。`end_line` は違反の式か文の終わりの行（4 行の import は始まりと終わりの行）。同じ `inv`・`file`・`line`（(a) は同じ `key`）の違反は 1 件にまとめ、`file`・`line`・`inv` の順に並べる。
- loom（router）はディレクトリ名 `loom` で見分ける。`SURFACE` の名前は、ledger の `api.mjs` を実行せずに AST から読む（`export const SURFACE` の object の literal）。`ledger` が null なら名前は無く、api.mjs の束縛を使う規則（INV-2 の `openLedger` と stateDir の出どころ、INV-3(b)）は当たらない。
- reason と fix の文は INV-1 の表と各規則の「直し方」の文を使う。表に文の無い規則は次の文にする: INV-2 の `openLedger` の参照は理由「呼び出しの callee 以外で参照する（別名・引数・object への格納は、呼ぶ file と持ち主の結びを切る）」、`node:fs` の path の引数は理由「stateDir の中を node:fs で直に開く」、INV-3(c) は理由「CLI の引数・契約ファイル・自分の台帳の欄から来た値（根）を兄弟のスキル名と比べる」、INV-3(a) は理由「呼ぶ側を表す値の入口（key）が兄弟のスキル名との比較の出どころになる」と直し方「呼ぶ側を示す引数・欄を置かない」、INV-3(b) は理由「種類の定数を読み出しの引数の外で使う」。

### INV-1 import

辺として拾うもの: `ImportDeclaration`・`source` を持つ `ExportNamedDeclaration` と `ExportAllDeclaration`・`ImportExpression`・`require(...)` と `createRequire(...)(...)` の呼び出し・`createRequire(...)` で初期化した束縛の呼び出し（`const req = createRequire(import.meta.url); req('x')`）。

これとは別に、loom のスキルの scripts では名前 `createRequire` の出現そのものを、束縛を問わず INV-1 の違反とする。数える出現は、識別子・import と export の specifier・分割代入の鍵・member の property・計算した member の文字列の literal（`m['createRequire']`）。理由「createRequire の名前を使う（loom のスキルは ledger の api.mjs と組込みの import で足り、createRequire を通る import は束縛を追っても漏れる）」、直し方「createRequire を使わず、静的な import で読む。別の package が要るテストはリポジトリ直下の tests/ へ移す」。束縛で見分けると、別名・再代入・object 越しの受け渡しのたびに追う形が増えて漏れるので、名前で落とす。

| 指定子 | 判定 |
|---|---|
| `node:` で始まり `isBuiltin` が真 | 許す |
| 自分のスキルのディレクトリの中へ解ける（realpath） | 許す |
| `<ledger>/scripts/api.mjs` へ解ける（ledger が null なら無い） | 名前つきの静的な import（`import { openLedger, KIND } from '../../ledger/scripts/api.mjs'`。`ImportSpecifier` だけで、別名 `as` も許す）だけを許す。namespace import（`import * as api`）・default import・動的な `import()`・`require`・再 export（`export ... from`）は、指定子が literal でも違反。理由「手がかりの口と種類の定数を名前で束縛しないと、INV-2 と INV-3(b) の検査が呼び出しを見つけられない」、直し方「api.mjs は名前つきの静的な import で読む」 |
| 上のどれでもない | 違反。理由「兄弟のスキルか外のファイルの import」、直し方「ledger の api.mjs が export する口を使うか、自分の scripts に置く。兄弟のファイルを読むテストはリポジトリ直下の tests/ へ移す」 |
| 文字列の literal でない（式・式を含む template） | 違反。理由「指定子を静的に照らせない」、直し方「文字列の literal で書く。一時ディレクトリの fixture は子プロセスで流す」 |

表の行は上から当てる。ただし `<ledger>/scripts/api.mjs` へ解ける指定子は、ledger 自身の file でも「自分のスキルの中」より先に api.mjs の行を当てる（ledger のテストも api.mjs を名前つきの静的な import で読む）。

INV-2・INV-3(b) は、api.mjs から名前つきで束縛した識別子（`as` の別名を含む）の参照で照らす。名前つき以外の形を INV-1 で断つので、`api.openLedger(new URL('../../goal/scripts/x.mjs', import.meta.url).href, dir)` のような形はそもそも INV-1 の違反になる。

### INV-2 台帳の持ち主

| 規則 | 判定 |
|---|---|
| `SURFACE.bind` の関数（ledger の api.mjs から import した `openLedger`・`openWorkspace`・`readLatestOwn`）の呼び出しの第 1 引数 | `import.meta.url`（`MetaProperty` の `.url`）そのものでなければ違反。直し方「第 1 引数に import.meta.url をそのまま書く。持ち主を引数で渡す関数を挟まない」 |
| 同じ関数の、呼び出しの callee 以外の参照（別名・引数に渡す・object に入れる） | 違反（呼ぶ file と持ち主の結びを切る経路のため） |
| `node:fs`・`node:fs/promises` の import の形 | 名前つきの静的な import（`ImportSpecifier`）だけを許す。default import・namespace import・動的な `import()`・`require`（`createRequire(...)` で初期化した束縛を含む）・`process.getBuiltinModule` と、`node:fs`・`node:fs/promises` の `promises`・`default` の名前つきの import（`import { default as fs }`。`promises.writeFile`・`fs.writeFileSync` のように object 越しに呼べる）は違反。理由「`fs.writeFileSync` のように object 越しに呼ぶと、path の引数の規則が呼び出しを見つけられない」、直し方「`import { writeFileSync } from 'node:fs'` の形で読む」。この規則を INV-1 でなく INV-2 に置くのは、coverage-* が `await import('node:fs')`（`coverage-audit/scripts/ledger.test.mjs:204`・`plan-roles.mjs:74`）を持ち、INV-1 の既知の結合との一致を変えないため |
| 名前つきで束縛した `node:fs`・`node:fs/promises` の関数（モジュールの export のうち `typeof` が `function` のもの。`constants` などの値は外す）の、呼び出しの callee 以外の参照（`const w = writeFileSync`・引数に渡す） | 違反。理由「別名・引数を通すと、path の引数の規則が呼び出しを見つけられない」、直し方「node:fs の関数は import した名前のまま、その場で呼ぶ」 |
| 名前つきで束縛した `node:fs`・`node:fs/promises` の関数の path の引数（`rename`・`copyFile`・`cp`・`symlink`・`link` は 2 つ目も） | 出どころが stateDir の値か、手がかりの操作の返す path なら違反。直し方「Ledger の操作か readContract を使う」 |

**stateDir の出どころ。** 旗の名前で決めない。`SURFACE.bind` の関数（`openLedger`・`openWorkspace`・`readLatestOwn`）の第 2 引数（`readLatestOwn` の `parentDir` を含む）と、`SURFACE.read` の関数（上の「read: 他のスキルの出力を読む」の表の全て）の第 1 引数に渡った式を stateDir とし（第 1 引数が stateDir でない `readRun` の記録の場所と、`listRuns`・`scanRuns`・`runsParent`・`runRepoOf` の repo のディレクトリも区別せずに含む）、(1) その式が識別子ならその束縛、(2) その式の出どころの CLI の印（下の追跡の `--<欄>`。旗の名前は問わない）を持つ全ての値、を stateDir の値とする。`node:path` の関数の返り値は引数の stateDir の値を受け継ぐ（`path.join(dir, 'x')`）。`+` の連結と式を含む template literal も、両辺・式の印を受け継ぐ（`dir + '/x'`）。今の検査器（`tests/helpers/loom-inv.mjs`）が `SURFACE.read` の全ての関数の第 1 引数を同じに扱うため。記録の場所は ledger の口だけで読むので守る範囲は変わらないが、repo のディレクトリを同じ値のまま `node:fs` に渡すと違反として拾われる。repo を stateDir と分けて扱うには、文書でなく検査器を変える。

### INV-3 呼ぶ側の名前

**(c) 比較。** 比較は `===`・`!==`・`==`・`!=` の二項式と、`switch` の判別式と `case` の値の組に限る。片方が名前の側で、もう片方の出どころが追跡の対象なら違反。

- 名前の側: 文字列の literal、式を持たない template literal、同じ file でそれらで初期化した `const` の識別子（1 段だけ解く）で、値が兄弟のスキル名（自分を除くディレクトリ名）か `loom:<兄弟の名前>` と文字列で等しいもの。部分一致は使わない。種類の定数（`KIND`）との比較は (b) の違反として拾う。
- 出どころの追跡（スキルの scripts の全ての file を 1 つの単位にした不動点）:
  - CLI: `process.argv` とそこから `slice` などで作った配列。その配列をそのまま渡した、同じスキルの関数の呼び出しの返り値を「解いた引数の object」とし、その object の欄の読み出し（`o['goal-checked']`・`o.phase`）に `--<欄>` の印を付ける。
  - 契約ファイル: `SURFACE.read` の関数の返り値（`contract:<種類>` の印）。
  - 自分の台帳の欄: 上の印の付いた値を object の literal の欄か代入で書いた欄の path（object の literal の入れ子の鍵の並び。今の `newLedger` の `goal: { checked_by: checkedBy }` は `goal.checked_by`）を記録し、欄の読み出しの鍵の並びの末尾がその path と等しい式に `field:<path>` の印を付ける。
  - 伝わる所（下の列挙に加え、`const` の object の分割代入は解いた引数の object の欄の印を受け、配列の分割代入（`const [, , cmd] = process.argv`・仮引数の配列の型）の要素は配列の要素と同じ印を受け、`+` の連結は両辺の印を受け継ぎ、式を含む template literal は式の印を受け継ぎ、契約ファイルの値の欄の読み出しは `contract:` の印を受け継ぐ）: `const`・`let` の初期化と識別子への代入、`??`・`||`・`&&`・三項の枝、同じスキルの関数への位置引数と object の分割代入の引数（`{ init: cmdInit, ... }[cmd](o)` の振り分けの表を含む）、仮引数の欄を返す関数の返り値（`need(o, 'state')` は `--state`）、`node:path` の関数の返り値。
  - 伝わらない所: callback の仮引数、`for...of` の変数、配列のメソッドの返り値、それ以外の関数の返り値、ほかのスキル。
- 自分の literal から書いた台帳の欄（audit の意図の種類 `'goal'` など）は出どころにしない。loom.md の INV-3 の中身（CLI の引数か契約ファイルから来た値を、兄弟のスキル名と比べない）を、台帳を経由した値まで追って照らす形。
- 直し方「呼ぶ側で振る舞いを変えず、振る舞いの違いを入力の性質（契約の欄の値・CLI の意味の引数）で受ける。比べる値は自分の literal から書いた自分の台帳の欄から取る」。

**(a) 欄。** loom のスキルについては上の「契約ファイル」のスキーマのテストで照らす。スキーマを持たない coverage-* に当てるときは、(c) の違反の出どころの根（CLI の欄の名前 `--<欄>`、台帳の欄の path）を (a) の違反として `key` に入れて返す（1 つの根は 1 件）。`file`・`line`・`end_line` は、その根を持つ最初の (c) の違反の位置。契約ファイルと `process.argv` の要素から来た値も (c) の出どころにするが、(a) の根にはしない。検査器はスキルを見分けず、loom のスキルにも同じ形で (a) を返す（(c) の違反と同時に出る）。

**(b) 種類の定数。** `SURFACE.kinds` の値（ledger の api.mjs から import した `KIND`）とその欄の参照で、`SURFACE.read` の関数の呼び出しの第 2 引数の位置にないものは違反。比較・代入・object への格納・書き込みの操作の引数を含む。直し方「種類の定数は読み出しの引数にだけ渡す。書き込みは自分の契約ファイルの名前で行う」。

### INV-4 契約

[loom.md の INV-4](../../../../../docs/design/loom.md#結合の禁止と不変条件) の行と、design の [設計の写し](../../design/references/design.md#設計の写しoutdesign-と指紋s12)（S12）が足した 2 つの規則。この表が規則の正本で、検査器の `TEXT.inv4` は理由と直し方の文をここから写す。ledger には当てない。

| 対象 | 規則 |
|---|---|
| api.mjs から名前つきで束縛した `readLog` の参照（`as` の別名と、呼び出しの callee 以外の参照を含む） | ledger の外の scripts で違反（loom も含む。テストのファイル `*.test.mjs` は自分の書いた判断ログの確認のために除く）。理由「判断ログは人が読む写しで、スキルが読む契約ファイルでない」、直し方「司令塔の判断は各スキルの status の出来事から読む」 |
| design の自分の置き場 `<stateDir>/design/docs` を指す文字列 | design の外の scripts で、文字列の literal・template の地の文の `design/docs`（`out/` の続きでないもの。呼び出しの引数で直前の引数が `'out'` のとき、`design/docs` で始まる文字列も当てない: `path.join(s, 'out', 'design/docs', 'U1.md')`）と、呼び出しの引数で文字列の literal `'design'` の直後に `'docs'` が並び、`'design'` の直前が `'out'` でないもの（`path.join(state, 'design', 'docs')`）を違反にする。理由「design の自分の置き場は契約でなく、照合していない設計書を読む」、直し方「契約の `files` の名前を `readAttached` で読む」 |

### 限界（検査が拾わない形）

INV-4: 文字列を組み立てる形（`'design' + '/docs'`、配列の `join`、離れた引数）、正規でない綴り（`'design//docs'`・`'design/./docs'`、引数の `'design/'`・`'./docs'`）、名前つきの定数を通す形（`path.join(s, DIR, 'docs')`）と、添付を `readAttached` を通さずに `node:fs` で読む形（INV-2 の stateDir の出どころの path で拾える範囲だけを拾う）は拾わない。INV-1: 名前 `createRequire` は束縛を問わず落とすので、自作の関数にこの名前を付けても当たる。`m['create' + 'Require']` のように名前を組み立てる形は拾わない。INV-3(c): `assert.equal`・`Object.is`・`Array.prototype.includes`・`Set.has`・`Map` の鍵による比較、callback と繰り返しの変数を通る値、同じ file の外で定めた名前の定数、ほかのスキルを経由する値。INV-2: `node:child_process` に path を渡す形（`spawnSync('cat', [path.join(dir, ...)])` など、子プロセスに stateDir の中を開かせる）、環境変数を通る path、stateDir の束縛とも CLI の印ともつながらない値（例：stateDir を文字列として台帳に書き、読み戻した値。`openLedger(import.meta.url, process.argv[2])` のように識別子でも解いた引数の object の欄でもない式を渡した stateDir も追えず、`writeFileSync(process.argv[2] + '/x')` は拾わない）。名前を変えたすり抜けはレビューが見る。拾わない形を広げないため、(a) のスキーマのテストと INV-2（呼ぶ側を示す欄も他の台帳を開く口も無い）が、比べる元の値そのものが入る経路を断つ。

## テストの置き場

`make test` の `test-node-other` は、`find -L .agents/skills -path '*/scripts/*.test.mjs'`（`SKILL_NODE_TEST_FILES`）と `find tests -name '*.test.mjs'`（`REPO_NODE_TEST_FILES`）の両方を流す（Makefile で確かめた）。`tests/` の `*.test.mjs` でないファイルは流れない。

| 段 | テスト | 置き場 | 理由 |
|---|---|---|---|
| S1a | 持ち主の導出・置き場の保証・lock・契約ファイルの読み書きと拒否・スキーマのテスト（INV-3(a)・INV-4）・判断ログ（`log(entry)` の入力の拒否と `readLog` の行の照合を含む）・呼び出しの枠・pure の関数・`SURFACE` の網羅 | ledger の `scripts/*.test.mjs` | ledger の自分のファイルと一時ディレクトリだけを読む。fixture の兄弟スキルはテストが一時ディレクトリに作り（ledger の scripts を写し、`../../ledger/scripts/api.mjs` を名前つきで import する file を書く）、子プロセスで流す |
| P1 | 段・層・todo・指摘の語彙、指摘と todo の契約、今の run、導出（`board.mjs`） | ledger の `scripts/board.test.mjs` | ledger の自分のファイルと一時ディレクトリだけを読む |
| #436 | 未解決事項の行の保存と再読込・拒否（R1・R4）・失効（T9）・旧い記録の読み方 | ledger の `scripts/items.test.mjs` | 一時ディレクトリの run の記録だけを読み書きする |
| P1 | 導出の不変条件（I1〜I9）と鍵の整合（B1〜B6）の性質のテスト | ledger の `scripts/board.property.test.mjs` | ファイルに触れない（純関数を生成した黒板で照らす） |
| P1 | 段の置き場の分離・予約・巻き込まないこと・契約の置き場の決定 | ledger の `scripts/stage.test.mjs` | 同上（INV-2 の実行の側は fixture を子プロセスで流す） |
| S1a | 人が読む CLI（`status`・`log` の出力の形と、上の表の終了状態の全ての場合） | ledger の `scripts/cli.test.mjs` | 一時ディレクトリの stateDir に契約ファイルと `log.tsv` を置き、CLI を子プロセスで流す |
| S1a | 写しの一致と、正本が今の文と同じこと | `tests/loom-copies.test.mjs` | 複数のスキルのファイルを読む |
| S1a | ledger に移す Workflow script が無いこと（`inspect_workflow_scripts` が空）と、公開後の形（`plugins/loom/skills/{ledger,<fixture>}`）で兄弟の import が解けること | `tests/loom-publish-layout.test.mjs` | 公開の操作のファイルを読む |
| S1b | 検査器の fixture（INV-1〜INV-3 と、S12 から INV-4 の当たるべき形と当たってはいけない形） | `tests/loom-inv.test.mjs`（fixture は一時ディレクトリに作る。表は `tests/helpers/loom-inv-fixtures.mjs`） | acorn を読む |
| S1b | 検査器を coverage-* に当てた結果と既知の結合の一覧の一致 | 同上 | coverage-* を読む |
| S1b | 実物の `.agents/skills/` の loom の名前のスキルに INV-1〜INV-3（S12 から INV-4 も）を当てて違反 0 件。兄弟の名前の集合（`skills`）には loom.md の決定 3 の 11 の名前を全て渡し（無いスキルとの比較も拾うため）、無いディレクトリは検査器が空として扱う（S1 で中身があるのは ledger だけ）。S2 以降もスキルが足されるたびに効く常設のテスト | 同上 | loom のスキルのファイルを読む |

ledger のテストの道具 `scripts/test-harness.mjs` は node の組込みだけを import し、テストとともに配布物に入る（公開済みのスキルも `scripts/*.test.mjs` と `scripts/bp/fixtures/harness.mjs` を配布物に持つ。読まれても何も書かない）。

fixture を一時ディレクトリに作るのは、リポジトリに置いた fixture の scripts が quick_validate・参照の検査・`*.test.mjs` の発見に拾われないようにするため。

## 完了の条件

1. （S1b）検査器を `{ skills: ['coverage-audit', 'coverage-build', 'coverage-search'], ledger: null, invariants: ['INV-1', 'INV-3'] }` で当てた結果が、次の集合と多くも少なくもなく一致する（loom.md「結合の禁止と不変条件」の一覧）。
   - INV-1（`file:始まりの行`。14 件）: `coverage-build/scripts/build-cli.mjs:14`（14-17 の 4 行の文）・`:18`、`build-core.mjs:6`・`:20`、`board-fixture.mjs:51`・`:52`、`waves.test.mjs:396`・`:422`・`:438`・`:460`・`:470`、`waves-review.test.mjs:12`・`:13`、`waves-audit.test.mjs:10`。
   - INV-3(c)（4 件）: `coverage-audit/scripts/ledger-cli.mjs:241`・`:614`・`:618`・`:813`。
   - INV-3(a)（`key`。2 件）: `--goal-checked`、`goal.checked_by`。
   - INV-3(b): 0 件。
   - 拾わないことも同じテストで照らす: `waves-audit.test.mjs:151`（path の文字列との比較）、`lock.test.mjs:35`（template literal の中の import の文）、`assert.equal(..., 'coverage-build')` の 4 か所（`coverage-build/scripts/build.test.mjs:381`・`:506`、`coverage-build/scripts/goal-spec.test.mjs:100`、`coverage-audit/scripts/reframe.test.mjs:83`）、テストの argv の `'--goal-checked', 'coverage-build'`、注釈の中の名前。
2. （S1b）INV-2 は coverage-* との一致に含めない。既知の一覧に INV-2 の行は無いため。ledger が無いとみなすと stateDir の出どころ（`openLedger` と読み出しの口の引数）が無いので path の引数の規則は当たらず、当たるのは `node:fs` の import の形の規則だけ（今の HEAD で `coverage-audit/scripts/ledger.test.mjs:204`・`plan-roles.mjs:74`、`coverage-build/scripts/lock.test.mjs:6` の 3 件）。件数は記録だけし、強さは fixture で示す（3）。
3. （S1b）検査器の fixture（loom の 11 の名前の兄弟と ledger を一時ディレクトリに作る）で、次が当たり、次が当たらない。
   - 当たる: 兄弟の scripts の import、ledger の api.mjs 以外の import、式の指定子、api.mjs の namespace import・default import・literal の指定子の動的な `import()`・`require`・再 export、`api.openLedger(new URL('../../goal/scripts/x.mjs', import.meta.url).href, dir)`、`import fs from 'node:fs'` と `import * as fs from 'node:fs'` と `await import('node:fs')`、`--dir` のような別の名前の旗で受けて `openLedger` の第 2 引数に渡した値から `path.join` で作った path を `writeFileSync` に渡す、`openLedger` に `import.meta.url` 以外を渡す・別名にする、`--state` から作った path を `writeFileSync` に渡す、CLI の引数を書いた自分の台帳の欄を `'design'` と比べる（614 の形）、CLI の引数を `'loom:goal'` と比べる（241 の形）、契約ファイルの値を `'test'` と比べる、`KIND.GOAL` を比べる・変数に入れる。
   - 当たらない（違反 0 件）: audit の意図の種類 `'goal'` を自分の literal で台帳に書いて比べる、段のラベル `'design'` を `status-${label}.json` と object の鍵にだけ使う、`import test from 'node:test'` と `test('design ...')`、`readContract(stateDir, KIND.GOAL)`、`openLedger(import.meta.url, stateDir)`。
4. （S1a）ledger のテストで、`api.mjs` の export にスキル名を受ける口が無いこと（INV-3(a) の API の側と `SURFACE` の網羅）、スキーマに合わない契約ファイルを `readContract`・`listContracts`・`writeContract` が拒み、登録簿に無い名前を `writeContract` が拒むこと（INV-4）、上の「置き場」と「判断ログ」の拒否の全てと、人が読む CLI の出力の形と終了状態の全ての場合を照らす。
5. （S1a）`tests/loom-copies.test.mjs` の正本と今の文の照合が通る。
6. （S1a と S1b のそれぞれの終わり）次の 2 つの出力がどちらも空（移設元は写す元で、S10 まで動く）。commit 前の差分だけを見ると、coverage-* を変えて commit した変更が空のまま通るので、main との分岐点からの差分で照らす。
   ```bash
   git diff --stat "$(git merge-base main HEAD)" -- .agents/skills/coverage-audit .agents/skills/coverage-build .agents/skills/coverage-search
   git status --porcelain -- .agents/skills/coverage-audit .agents/skills/coverage-build .agents/skills/coverage-search
   ```
7. （S1a と S1b のそれぞれの終わり）`make test` が通る（coverage-* の今のテストと、その段までの ledger のテストの両方）。
8. （S1b）実物の `.agents/skills/` の loom の名前のスキルに INV-1〜INV-3 を当てて違反が 0 件（ledger には INV-1 だけ。上の「検査器の形」）。

## 規模の見積もりと分割

**分割: (S1a) 台帳の土台・契約ファイル・判断ログ → (S1b) INV の静的な検査 の順に、この作業の中で続けて実装する（司令塔の判断）。** 各テストと完了の条件の属する段は、一覧の各行に付けた。

- S1b が S1a から知る必要があるのは `SURFACE` の名前（書き込みの口・読み出しの口・種類の定数）だけで、依存が細い。S1b は `tests/` と acorn だけで閉じ、ledger の実装の中身を読まない。
- S1a を先にするのは、S1b の常設のテスト（完了の条件 8）が本物の ledger の scripts に当たるため。
