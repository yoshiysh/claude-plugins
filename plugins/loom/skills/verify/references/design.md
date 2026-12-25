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

1. **実装指紋の同期**: `init`・`repro`、および `pending` が無いか scripts の段（`checks`・`before`・`after`・`mutants`）の待ちのときの `next` 冒頭で `KIND.DESIGN` を読み、全所有ファイルの現在ハッシュと、implement の契約の `boundary_test` の `hash`（あれば）から `impl_key` を算出する（設計契約が無い単独利用時は `null`）。`e2e` / `repro` の呼び出しが開いている間の `next` は同期せず同じ呼び出しを返し、再同期は `ingest` で閉じた後の `next` で行う。`impl_key` が前回実行時から変わると `checks`・`e2e`・`after`・`mutants`・`repro` は自動で再実行対象になる（`after` は #327。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。実装の前の実行（`before`）は `impl_key` でなくテストの指紋で古さを決める（「[テストの検出力（#326）](#テストの検出力326)」）。
2. **check の実行（`run-checks`）**: `--check` で固定された argv 配列（空でない文字列配列）を lock の外で `spawnSync(argv[0], argv.slice(1), { cwd: repo, timeout: CHECK_TIMEOUT_MS, maxBuffer: 64MB })` により **shell なし** で流す（環境変数 `NODE_TEST_CONTEXT` は渡さない）。implement の契約に `boundary_test` があれば、`full` の check の最後に `node --test <path>`（id `B1`）を足す（[依存と分離の制約](../../design/references/design.md#依存と分離の制約)）。実行前後に `impl_key` が変わった場合はログを上書きせず `pending` を破棄して記録を拒否する（次の `next` で新しい `impl_key` から再開できる）。再確認を通ったログだけを `H.writeOwn('checks/<id>.log', out)` に保存し、終了コード非 0 があれば `check_failed` イベントを残す。`checks` が落ちた場合は `e2e` へ進まず `complete`（`checks.passed: false`）として返す。
3. **通しの実行（`e2e`）と後片付け後の証拠照合・repo 改変拒否**:
   - `checks` が全通過（または流す check が無い）なら `step: 'e2e'` を返し、実行役（`runner`）が成果物を利用者と同じ経路で通し実行して `stateDir/verify/evidence/` に証拠を残し、作業用一時資源を後片付けして `submit` する。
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
- 実装の後は、テストの argv を利用者の check の最後（id `T1`）として `run-checks` で repo のまま流す。落ちたら今の `check_failed` の経路に乗り、新しい失敗の経路を作らない。
- `stateDir` が repo の中にあると写しが自分を写すので、loom の `init --test`・`init --measure` が `openLedger(import.meta.url, stateDir, { outsideOf: repo })` で先に拒む（測定も repo を `numeric/base`・`numeric/after` へ写す）。verify は照らさず、単独で呼んで `stateDir` が repo の中なら `copyIn` の「置き場が `srcAbs` の中にあれば拒む」で `readable: false` になる（照らす所を増やさない）。

**利用者が `--test` を渡すかを決めるための文。** verify の SKILL.md の `--test` の項に、流す回数と時間（式は下の「流す回数と上限」）と、`run-tests` ごとに repo を写すことを書く。loom の SKILL.md はその項を指す。

### 写しの置き場と INV-2

実装の前の実行と変異は、repo を変えずに `<stateDir>/verify/work/<run>/` の写しで流す（`run` は `run-tests` ごとの番号。下の「同時に流さない」）。写しは run の `stateDir` と寿命が揃い、証拠のログと同じ置き場に残る。`run-tests` の始めに自分より前の番号の写し（`work/<k>`、`k < run`）を `H.removeOwn` で消し（消せなくても止めない。下の「写せないとき」）、`H.copyIn(repo, 'work/<run>', { exclude: ['.git'] })` で作り、前の回の写しを使わない。

| 何を | どの口で |
|---|---|
| repo の木を写しへ取り込む・1 ファイルを戻す | ledger に足す `H.copyIn(srcAbs, dstRel, { exclude })`（下）。何も返さない |
| 写しからテストのファイルを除く・写しを消す | ledger に足す `H.removeOwn(rel)`（下） |
| 写しの path（`cwd` に渡す） | 既にある `H.ownPath('work/<run>')` |
| 変異を当てる | `H.readOwn` で写しの実装のファイルを読み、置き換えて `H.writeOwn` で書く（実装のファイルは文字列で扱える前提。「限界」）。`writeOwn` は既にある通常のファイルを置き換えるとき、その mode（実行の bit を含む）を保つので、テストが直接実行するファイルへの変異も実行できるまま流れる（mode が落ちると `EACCES` で落ち、`killed` と読み違えるため）。verify から `chmod` を呼ぶ案は、scripts が `node:fs` で `stateDir` に触れ INV-2 に反するので退けた |
| テストの argv を流す | `spawnSync(argv[0], argv.slice(1), { cwd: H.ownPath('work/<run>'), timeout: CHECK_TIMEOUT_MS, maxBuffer: 64MB })` |
| ログ | `H.writeOwn('tests/<step>-<run>-<name>.log', out)`（記録の lock の中で書く） |

**ledger に足す口。** どちらも手がかり（`Ledger`）の操作で、`api.mjs` の export は増えず `SURFACE` は変わらない。api.md の「`Ledger` の操作」の表に足す。
- `copyIn(srcAbs, dstRel, { exclude = [] })`（返り値なし）：外のファイルか木を、自分の置き場の `dstRel` へ写す。`dstRel` の照合は `writeOwn` と同じ。`exclude` は `srcAbs` からの相対 path。自分の置き場が `srcAbs` の中にあれば拒む。
  - **権限。** ファイルは元の mode に所有者の読み書き（`0o600`）を足すだけにし、group と other の bit は元のまま（元より広げない）、実行の bit も元のままにする。ディレクトリは元の mode に所有者の読み書きと辿る権限（`0o700`）を足す。目的は所有者が書けることだけで、git が追わない `0o600` のファイル（`.env`・鍵）を写しで group や other に読める形にしないため。置き場に既にあるファイルは、一時のファイルに写してから置き換える（`writeOwn` と同じ）。元の読み書きの bit を写すと、repo の読み出し専用のファイルが写しでも書けず、変異の書き込みと `copyIn` での戻しが毎回失敗するため。読み出し専用であることに頼るテストは写しで違って動く（「限界」）。
  - **symlink。** realpath が `srcAbs` の木の中に解けるものだけを link として写し、link の中身は、元の木の中の link の親（実体）から realpath への相対 path に置き換える。元の文字列をそのまま写すと、元の側の realpath が木の中でも、写しの中で字面どおりに解いたときに元の repo を指す（ルートで止まる余分な `..` の後に repo の絶対 path が続く形）か、写しの外を指す（`../<repo の名前>/x` の形）ため。置き換えた path は、元の木の中の 2 つの実体の間の相対 path（link の親そのものを指すときは空になるので `.`）で、写しは木の形（ディレクトリ・link の位置）をそのまま写すので、写しの中で同じ位置の実体に解ける（`exclude` で除いた先なら、写しの中で壊れた link になり、外は指さない）。realpath が解けない link（壊れている、輪になっている、途中を辿れない）と木の外に解ける link は、どれも「木の中の実体に解けない link」として、1 つでもあれば何も写さずに `LedgerError`（`outside_link: <srcAbs からの相対 path>`）で拒む。写しの中に外を指す link を作らず、ledger の「外へ書かない」保証の外へ子プロセスが書く経路を作らないため。link を辿って実体を写す案は、同じ実体が 2 回写り、link であることに頼るテストが変わって動くので退けた。木の中の link を拒んで `readable: false` にする案は、依存の置き場の link のような普通の repo を読めなくするので退けた。
  - **1 つのファイルを写すとき。** `srcAbs` 自体が symlink なら、木の文脈が無く木の中に解けるかを決められないので `outside_link` で拒む。変異と戻しは通常のファイルだけに当てる（変異の提出で `path` が repo で symlink なら拒む。下の「変異」）。`T` のファイルが symlink なら、除いた後の戻しが拒まれ、その実行は `readable: false` になる（「限界」）。写しの中の書き込みは一時のファイルからの置き換えで、link を辿らないので、変異が link の先の実体に残ることはない。
  - **誤り。** realpath 以外の元の読み出し（`lstat`・`readdir`・`readlink`・書く段の中身の読み出しを含む）の誤りは `LedgerError`（`unreadable: <相対 path>`）に直し、置き場の側の書き込みの誤りは直さずに投げる（下の「写せないとき」）。通常のファイル・ディレクトリ・symlink 以外（socket・FIFO など）は写さない（テストの道具がファイルとして読むものでないため。写さないことは開示しない）。
  - path を返さないのは、INV-2 の静的な検査が「手がかりの操作の返す path」を `node:fs` に渡すことを違反にするとき、操作ごとに返す path を増やさないため。置き場の中の path は今の `ownPath` 1 つから得る。
- `removeOwn(rel)`：置き場の中のファイルか木を消す（無ければ何もしない）。照合は `writeOwn` と同じで、symlink を辿らない。消す前に、木の中のディレクトリに所有者の書き込みと辿る権限を足す（テストの道具が写しの中に残した読み出し専用のディレクトリで、消すことが毎回失敗しないため）。権限を足すのは `lstat` でディレクトリのものだけで、symlink は辿らず、その先（置き場の外を含む）の権限を変えない。

- **写せないとき。** 読み分けは「やり直して変わるか」で決める。やり直しても変わらない誤りを「終了状態 1 で pending を残す」側に置くと、`next` と `run-tests` が同じ所で回り続けるので、そちらには置かない。
  - `copyIn` が `LedgerError` で拒んだ回（`outside_link`、`unreadable`、または置き場が repo の中）は、利用者の repo の形で、やり直しても変わらない。その実行（`before` か `mutants`）を `readable: false` にし、`unseen` に「repo を写せない: `<理由と path>`」を載せる。`blocked` にしない（合格にも失敗にも数えないため）。
  - 置き場の側の書き込みの誤り（容量、置き場の権限）は `LedgerError` でなく、`run-tests` は終了状態 1 で終わり、台帳（pending と結果）を変えない。次の `run-tests` は新しい番号の写しで始めからやり直す（直る環境の誤りを `readable: false` に固めないため）。写しの中の権限は上の `copyIn` と `removeOwn` が揃えるので、repo の形やテストの道具の残したもので、この側に毎回落ちることはない。
  - 始めに前の写しを消すこと（自分より前の番号の `work/<k>` ごとの `removeOwn`）の誤りは、止めずに新しい写しで流す。前の写しは新しい番号の写しの結果に入らず、消せないのは置き場の掃除だけの問題なため（残ることは「限界」）。消すのは自分より前の番号だけで、後の番号の写しは消さない。後の番号は自分より後に始めた `run-tests`（記録する側）が使っていて、`work` の全体を消すと、先に番号を取った `run-tests` が後から始めたものの写しを流している途中で消し、後のものが壊れた写しの結果を記録しうるため。
- **同時に流さない。** `run-tests` は、流す前の lock の中で台帳の `test_seq` を 1 つ増やし、その番号を pending の `run` に置き、写しを `work/<run>` に作る。記録の lock の中では、先に pending の `run` が自分の番号であることを照らし、違えば記録せずに終了状態 2（「後から始めた `run-tests` か `next` が pending を置き換えた」）で返り、pending には触れない（後から始めたものの pending を捨てないため）。番号が自分のときだけ、続けて指紋（テストのファイルと `impl_key`）を照らし直す。後から始めたものが勝ち、前のものは流し終えても記録しない。
  - 写しを `run-tests` ごとに分けるのは、写しが 1 つだと、同時に流れる 2 つ目や、中断された `run-tests` の生き残った子プロセスが、新しい回の写しを書き換え、壊れた写しの結果が記録されうるため。番号の違う写しには、前の回の子プロセスは書かない。
  - `next` が pending を作り直したとき（実装のファイルが変わって鍵が変わった）、新しい pending は `run` を持たないので、流れている `run-tests` は記録しない。`next` が鍵の同じ pending を返すときは `run` を変えない。
  - 中断の後は、次の `run-tests` が新しい番号で始め、引き継ぎの判定は要らない。
  - 退けた案：pending に流している process の印（pid と始めた時刻）を置き、生きている間は終了状態 3 で拒む案は、`next` が pending を作り直すと印が消える、中断された `run-tests` の子プロセスは生き残って写しに書く、pid の使い回しで生きていると読み続ける、の 3 つの穴があり、番号と写しを分ける形はどれも生きているかを照らさずに消すので退けた。lock を流す間ずっと持つ案は、中断で lock のファイルが残ると手で消すまで再開できないので退けた。
  - 写しの path は、`run-tests` の出力の `work`（`work/<run>`、置き場からの相対 path）と台帳の pending の `run` で分かる。写しは次の `run-tests` の始めまで残る。
- INV-2 の静的な検査は `node:fs` の関数の path の引数だけを見るので、`spawnSync` の `cwd` に `ownPath` を渡すことは検査の外にある。scripts が `stateDir` のファイルを開くのは上の ledger の口だけで、規則（ledger を通さずに `stateDir` のファイルを開かない）は守られる。テストの子プロセスが写しの中に書くのは scripts の書き込みでなく、INV-2 の実行のテスト（書いたファイルが自分の置き場の中だけ）にも写しの中として入る。
- 写しを `spawnSync('cp', ...)` で作らない。検査は通るが、ledger を通さずに `stateDir` へ書く抜け道になる。`writeOwn`（`String(text)` で書く）で写すと、バイナリのファイルが壊れ、新しく作るファイルに元の実行の権限が付かない（`writeOwn` が保つのは置き換える前の写しの mode だけ）。写しを tmpdir に置く案は、写しの寿命が run と揃わず、ログと離れるので退けた。

### 各テストの結果の読み方

固定した argv の結果は、終了コードの 0 か 0 以外かだけで読む。どのテストのファイルの結果かは、写しに置くファイルを変えて流し、置いたファイルで決める。テストの道具ごとの出力の違いは扱わない（出力の形を読む案は、形ごとの parser と報告の旗・報告の path を利用者に固定させる必要があり、結果を契約の path に結ぶ欄が道具によって出ないので退けた）。

- **読む単位はファイル。** test の契約（`out/test/status.json`）の `code` 単位の `tests_hash` の `path` が鍵になる。切り替える集合 `T` は、全ての単位の `tests` の和から、どれかの単位の `test_uses` にあるファイルを除いたもの。`test_uses` にあるファイル（補助と、今回の変更で期待が変わらない既存のテスト）は常に写しに置き、個別には読まない。どのファイルを `tests` と `test_uses` のどちらに置くかは方式設計の役が決める（design の詳細設計）。
- **指紋で照らす。** 照らす集合は全ての単位の `tests` の和（= test の契約の `tests_hash` の鍵）だけ。`test_uses` の残り（実装のファイルと既存のテスト）は契約に hash が無いので照らさない（実装のファイルは `impl_key` が照らす）。`run-tests` は、lock の中で流す前に、repo のその集合の hash（`hashFiles`）が test の契約の `tests_hash` と一致し、`impl_key` が `pending` の鍵と同じことを照らす。テストのファイルの hash が違えば流さず、`blocked`（`cause: 'input'`、理由「テストのファイルが test の契約の指紋と違う」）で止まる。test の契約と repo が食い違ったままで、やり直しても直らないため。テストのファイルの hash は同じで `impl_key` だけが違えば（`next` の後に実装のファイルが変わった）、`blocked` にせず、`run-checks` と同じく pending を捨てて終了状態 2 で返し、次の `next` が新しい `impl_key` から始める（実装の変化はやり直しで直るため）。流した後に lock の中で、`run` の番号（「同時に流さない」）を先に照らしてから同じ照合をし直し、違えば（流している間に repo が変わった）今の `run-checks` と同じく記録せずに `pending` を捨て、次の `next` から回復する。写しは `copyIn` で repo から作るので、照らすのは repo の側だけでよい。
- **比べる元。** `T` を全て除いた写しで流した結果を比べる元（baseline）にする。比べる元が 0 以外で終わったら、その実行の結果は読めないとし（`readable: false`）、個別の実行をせず、`unseen` に理由とログの path を載せる。合格にも失敗にも数えない。
- **記録は最後に 1 回。** 1 回の `run-tests` の全ての実行を流し終えてから、lock の中で記録する。途中で止まると、次の `run-tests` は始めからやり直す（「限界」）。

### 実装の前の実行（`before`）

| 順 | 写しの状態 | 読むこと |
|---|---|---|
| 1 | `T` を全て除く | 比べる元。0 以外か終了コードが無ければ `readable: false` で終わる |
| 2 | `T` のうち 1 ファイル `f` だけを戻す（`f` ごとに、`T` の path の順） | `f` の終了コード。終わったら `f` を除く |

**終了コードが無いとき。** `spawnSync` の結果に `error` か `signal` があれば、その実行は終了コードを持たない（`code: null`）。時間切れ（`CHECK_TIMEOUT_MS`）、signal での終わり、起動の誤り（`ENOENT`）、出力の上限（`ENOBUFS`）がここに入る。scripts が静的に分かるので、`f` の行は `ok: null` にして `unseen` に載せ、出来事を残さず、落ちた理由も問わない。テストの欠陥と決められないものを差し戻しに使わないため。`unseen` の文は「終了コードが無い（`<終わり方>`）: `<f>`」で、終わり方は `error` があればその `error.code`、無ければ `signal` をそのまま載せる（`error` と `signal` が両方あるときは `error.code`）。比べる元と変異の `unattributed` の文も同じ形にする。終わり方は台帳だけに持ち、契約（`code: null`）の形は変えない。上限の `CHECK_TIMEOUT_MS`（30 分）は変えず、外から変える口を足さない。
- 時間切れを名指す分岐（`error.code === 'ETIMEDOUT'` を「時間切れ」と読む）を置かない。Node の文書は `spawnSync` が時間切れで返す `error.code` を定めておらず、分岐の正しさを実際の実行で確かめるには上限を外から変える口が要るため。分ける関数を単体で試す案は、文書に無い形を入力に置いて、その形を読むことしか確かめないので退けた。時間切れを見分けないことは「限界」で宣言する。

- **規則。** 固定のファイルでない `T` のファイルは、今回の変更で期待が変わる設計のケースのテストで、実装の前に落ちる（0 以外）ことを求める。#327 の固定のファイル（設計の `pins`）は逆に、実装の前に通る（0）ことを求める（期待・出来事の本文・`before.pins` は [test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。以下この項は固定のファイルでないファイルの規則。合うものは `ok: true`。0 で通ったものは `ok: false` で、出来事 `test_failed`（`unit`・`ref: f`、本文「実装の前に通った: `<f>`」）を残す。
- **出来事はファイルの中身ごとに 1 回。** `ok: false` の出来事は、その `{ path, hash }` で初めて通ったときだけ残す。残した `{ path, hash }` は verify の台帳の `before_reported` に記録の lock の中で足し（記録しなかった `run-tests` は何も足さない）、同じ中身で次の `before` でも通ったときは出来事を残さない。流し直すたびに残すと、振り返りが 1 つの失敗を何度も数えるため。書き直して中身が変わったファイルが通れば、新しい `{ path, hash }` で同じ本文の出来事を残す。前の中身に戻したファイルは出来事を残さない。
  - #327 の固定のテストは、役割を test の契約でなく設計の契約の `pins` で受け、この表の 2 の行に期待（固定は通る）を足して同じ仕組みに載る（役割を設計の契約に置く理由は [test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。#328 の再現のテストは設計の契約の `repros` で受け、`after` が `pins ∪ repros` を流す（[test の詳細設計](../../test/references/design.md#再現のテスト328)）。
- **差し戻しの経路。** test は何も実行しないので、提出の時に検出力を照らして拒むことはできない（test の submit で拒む案はこのため退けた）。verify は出来事を残して `complete` で止まり、loom が実装の前の関門で `blocked` にする（[loom の詳細設計](../../loom/references/design.md#テストの検出力326)）。テストの欠陥か、ケースが今の実装で既に満たされているか、期待の変わらない既存のテストを `tests` に置いた（design の手引きに反した）かは、verify は決めない。後の 2 つは設計の層で、design の差し戻しで直る。
- **create。** 実装のファイルがまだ無い（`hashFiles` は null を返し、`impl_key` は計算できる）ので、設計のケースのテストは import の失敗などで落ちるのが普通で、この実行は落ちた理由を確かめない。それでも、実装が無いのに通るファイル（固定した argv に拾われない、実装に触れない、何も確かめない）を空振りとして見つける。落ちた理由は実装の後に実行役が、このときのログを読んで判定する。
- **一度だけ。** loom は実装が始まる前（implement の status が無い間）だけこの実行を呼ぶ。#327 の固定のファイルがある run でも同じで、実装の後に書き直した固定のファイルは緑の記録を持たないので loom が `pin_not_green` で止める（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。実装の後に書き直したテストは実装の前の結果を持たず、変異だけで確かめる（「限界」）。

### 実装の後（`full`）の変異と落ちた理由

並びは今の `checks → e2e` に `mutants` を足して `checks → e2e → mutants → repro` にする。#327 で、設計に `pins` がありテストの argv がある run では、その前に `after` が流れる（`after → checks → e2e → mutants → repro`。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。`e2e` の実行役（既にある 1 体）が同じ提出で次の 2 つを足し、`mutants` は scripts だけが流す。実行役に変異の結果を読ませる 2 回目の波は作らない（作ると 1 体増える）。

**落ちた理由（`reasons`）。** 実装の前の結果のうち、`readable` で、`before.pins` に無い（#327 の固定のファイルでない）ファイルの行で、`ok: true`（0 以外の終了コードで落ちた）で、`hash` が今の test の契約のそのファイルの hash と同じで、まだ判定の無いファイルごとに 1 件、`{ path, verdict: 'intended' | 'defect' | 'environment', quote }` を出す。

| `verdict` | 意味 | 扱い |
|---|---|---|
| `intended` | 設計のケースの振る舞いが無いことで落ちた。create では、設計がその単位の `paths` に置く実装のモジュールや関数がまだ無いことによる import の失敗を含む | 記録だけ |
| `defect` | テストの欠陥で落ちた（構文の誤り、設計に無い path の import、テスト自身の fixture の誤り、期待値の誤り） | 出来事 `test_failed`（`unit`・`ref: path`、本文「実装の前にテストの欠陥で落ちた: `<path>`」）。loom が `verify_failed` で止まる |
| `environment` | テストの外の環境で落ちた（依存の欠け、権限、外部の資源、写しの環境） | `unseen` に載せ、出来事を残さない |

- create の import の失敗を `intended` に数えるのは、実装より先に書いたテストは、実装が置かれるモジュールを import して落ちるのが設計どおりの落ち方で、それを数えないと create の設計のケースのテストは全て「落ちていない」になるため。実装が置かれない path の import は `defect`。
- `environment` を差し戻さないのは、テストを書き直しても直らず、正しい run が test の `max_unit_rounds` を使い切るため。終了コードが無い実行は scripts が `code: null` で先に分けるので、実行役は判定しない。
- `quote` はそのファイルの実装の前のログに逐語であること（`<ledger-checks>` の `quoteProblem`）を CLI が照らす。

**変異（`mutants`）。** `T` のファイルを持つ単位ごとに 0 件以上 `MAX_MUTANTS_PER_UNIT`（値の正本は `workflows/verify-run.js`）件以下の `{ unit, path, find, replace, why }` を出す。変異は、設計のケースの観測できる振る舞いを壊す最小の編集（誤った値、効果の抜けか重なり）で、`why` に壊すケースと振る舞いを書く。#327 の固定のファイルを持つ単位では、その単位の振る舞い不変の基準（e2e の `query` の `invariants`）の範囲の観測できる振る舞いを壊す編集も選び、その単位の変異は 1 件以上要る（0 件の提出を拒む）。`T` が全て固定のファイルの単位の `survived` は出来事を残さず、loom が利用者に問う（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。CLI が提出のときに照らすもの：`unit` が `T` のファイルを持つ単位である（`T` を持たない単位の変異は、2 を流せず `unattributed` か、差し戻しても書き直すテストの無い `survived` にしかならないため。拒む）。`path` がその単位の `paths` にある（1 つのファイルは 1 つの単位だけが持ち、`tests` と重ならないので、テストのファイルには当たらない。依存先の単位の実装のファイルが `test_uses` に入っていても、持ち主の単位の変異として当てられる）。repo のそのファイルが通常のファイル（symlink でない）で、`find` が空でなく、そのファイルにちょうど 1 回現れる（重なる出現も数える。本文 `aaa` に `find` が `aa` なら 2 回で、拒む。当てる所が 1 つに決まらないため）。`replace` が `find` と違う。テストの argv が無いか実装の前の結果が読めないときは `reasons` が空、テストの argv が無いときは `mutants` が空。`T` のファイルを持つのに変異が 0 件の単位は、`unseen` に「単位 `<id>` に変異を当てていない」を載せる（当てる先が無い単位を拒むと、実行役の提出が `MAX_ATTEMPTS` まで拒まれ続けるため）。

**流し方（変異ごと）。** 先に変異を当てない写しで流し、0 以外か終了コードが無ければ `mutants.readable: false`（写しが元と同じに動かない）として `unseen` に載せ、変異を流さない。

| 順 | 写しの状態 | 終了コード | 判定 |
|---|---|---|---|
| 1 | 変異を当て、全てのファイルを置く | 0 | `survived`。出来事 `test_failed`（`unit`、本文「変異が生き残った: `<unit>`」）。#327 で単位の `T` が全て固定のファイルなら出来事を残さない（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)） |
| 1 | 同上 | 終了コードが無い | `unattributed` |
| 2 | 1 が 0 以外のとき、その単位の `T` のファイルを除く | 0 | `killed`（その単位のテストが落とした） |
| 2 | 同上 | 0 以外か終了コードが無い | `unattributed`（他のテストか、全てを落とす変異か、終了コードが無い。`unseen` に載せ、合格にも失敗にも数えない） |

各変異の後に、写しの実装のファイルと除いたファイルを `copyIn` で repo から戻す。全てのテストを落とす変異（構文の誤りなど）は 2 で `unattributed` になり、`killed` に数えない。（変異の単位は提出の時に `T` を持つ単位に限るので、2 で除くファイルは必ず 1 件以上ある。）

**内部だけの変更で通る側。** loom.md の取り込みの表のとおり、テストを書く役の判断に置き、実行では確かめない（[test の詳細設計](../../test/references/design.md#テストの検出力326)）。内部だけの編集が観測できる振る舞いを全て保つかはそれ自体が判断で、落ちても、テストが実装に縛られているのか編集が振る舞いを変えたのかを scripts が分けられないため。この性質は「限界」で確かめていないものとして宣言する。

### 契約（`out/verify/status.json`）

`VERIFY_STATUS_SCHEMA` を次のように変える（ledger の api.md「登録する種類」の `VERIFY_STATUS` の行も同じ）。

| 欄 | 形 |
|---|---|
| `mode` | `'before' \| 'full' \| 'repro'`（`init --mode`・`before`・`full` で最後に頼まれた実行。`repro` コマンドは再現を足すだけで `mode` を変えない） |
| `before` | null か `{ tests_hash: [{ path, hash }], pins: [path], readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, hash, code: int \| null, log, ok: bool \| null, reason: null \| { verdict: 'intended' \| 'defect' \| 'environment', quote } }] }`（`code: null` は終了コードが無い実行。「実装の前の実行」の「終了コードが無いとき」） |
| `mutants` | null か `{ key, readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, why, verdict: 'killed' \| 'survived' \| 'unattributed', logs: [log] }] }` |
| `after`（#327） | null か `{ key, readable: bool, baseline: { code: int \| null, log }, results: [{ unit, path, hash, code: int \| null, log, ok: bool \| null }] }`。実装の後に固定のファイルを 1 つずつ流した結果（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)） |

- `before.tests_hash` は実行に使った test の契約の `tests_hash` の和（path の順）。loom はこれと test の契約を比べて、実装の前の実行をもう一度呼ぶかを決める（同じ hash の関数を 2 つのスキルに書かない）。
- `before.results[].hash` は流したときのそのファイルの hash。実装が始まった後は実装の前の実行をし直さないので、test の差し戻しでファイルが変わっても古い結果が残る。読む側（loom の「落ちた」、実行役の `reasons`）は、`hash` が今の test の契約のそのファイルの hash と同じ結果だけを数える。
- `ok` は、`before.pins` に無いファイルでは `code !== 0`、`before.pins` にある #327 の固定のファイルでは `code === 0` と同じ（どちらも `code: null` なら null）。期待を持つのは verify で、loom が期待を導き直さないように欄で渡す。`before.pins` はその `before` を流したときの設計の `pins` の和で、行の期待と `before` の新しさを決める。
- `mutants.key` は流したときの `impl_key`。今の `checks.key`・`e2e.key` と同じく、実装が変わったら古い。
- 落ちた理由の判定は実装の前の結果に付ける（`before.results[].reason`）。判定するのは実装の後だが、判定の対象は実装の前のログで、そのファイルが変わらない限り実装が変わっても有効なため。
- 欄の名前 `before`・`mutants` は goal の基準の種類（`repro`・`invariant`・`numeric`・`none`）と重ならない。verify の今の `repro`（audit の振る舞いの指摘の再現）は #325 より前からの名前で、ここでは変えない。
- 実装の前の結果を `checks` に入れない。loom の `verifyHasFailure` と `vFullDone` が `checks` を実装の後の結果として読むので、期待どおりの失敗で loom が止まり、実装の前に full が済んだと読まれる。

### CLI

| コマンド | 変わること |
|---|---|
| `init` | `--test`（任意、1 つ）を足す。`--mode` に `before` を足す。`--mode before` は、`before` と同じく test の契約が無いか `complete` でなければ拒む（拒まないと、流すものが無いまま `complete` になり、実装の前の実行をしたと読まれるため）。`stateDir` が repo の中かは照らさない（loom の `init --test`・`--measure` が照らす。単独で呼んだときは `copyIn` が拒み `readable: false`） |
| `before` | 既にある台帳に実装の前の実行を頼む（`repro` と同じ形）。`mode` を `before` にする。test の契約が無いか `complete` でなければ拒む。pending があるとき、`mode` が既に `before` なら何も変えずに受け（中断の後の再開。続く `next` が開いている段を返す）、違えば拒む |
| `full` | 既にある台帳に実装の後の検証を頼む。`mode` を `full` にする（実装の前の実行で台帳を開いた run のため）。pending の扱いは `before` と同じ（`mode` が既に `full` なら受ける） |
| `next` | `step: 'before'`・`step: 'after'`・`step: 'mutants'` を返す。`decide` の順は `before` → `after` → `checks` → `e2e` → `mutants` → `repro`。`before` が待ちになるのは、`mode` が `before` で、テストの argv があり、`before` が null か `before.tests_hash` が今の test の契約の `tests_hash` の和と違うか `before.pins` が今の設計の `pins` の和と違うとき。`after` の待ちの条件と、`after` に `ok: false` があれば `checks` 以降を流さないことは [test の詳細設計](../../test/references/design.md#振る舞いの固定327) |
| `run-tests` | `pending` が `before`・`after`・`mutants` のどれかのとき、上の表（`after` は [test の詳細設計](../../test/references/design.md#振る舞いの固定327)）のとおり流して記録する。`run-checks` と同じく lock の外で流す。流す前と後の照合は「各テストの結果の読み方」の「指紋で照らす」。pending の `run` が自分の番号でなくなっていれば記録せず終了状態 2（「写しの置き場と INV-2」の「同時に流さない」）。置き場の書き込みの誤りは終了状態 1 で台帳を変えない。出力に写しの `work` を載せる |

`mutants` の `pending` は、`e2e` が受理され（`outcome` によらない）、`mutants.key` が今の `impl_key` でなく、テストの argv があるときに立つ。出来事は全て、`run-tests`（`before`・`after`・`mutants`）と `submit`（`reasons` の `defect`）で残す。

### 出来事

**出来事の `stage`。** `stage: 'before'` を持つのは、`run-tests` が実装の前の実行で残す `test_failed`（「実装の前に通った」と、#327 の「固定のテストが今の実装で落ちた」）だけ（loom の関門がこの集合を読む）。#327 の実装の後の段 `after` が残す `verify_failed` は `stage: 'after'`（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。変異の `survived` は `stage: 'mutants'`、`reasons` の `defect` は `stage: 'e2e'`（e2e の提出で残すため）。今の出来事は変えない（`check_failed` は `stage: 'checks'`、`verify_failed` は `stage: 'e2e'`、`write_outside` は開いていた波の `step`（`e2e` か `repro`））。

#326 で残す出来事の種類は `test_failed` だけを使い、`unit` を必ず付ける（1 つのファイルに結べるときは `ref` にその path）。例外は #327 の `after` が残す `verify_failed`（`stage: 'after'`。`unit` と `ref` を同じに付ける。[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。本文は run ごとに変わる値（ログの path・変異の中身）を含めない固定の文にする。ログと変異の中身は status の `results` に置く。

### 流す回数と上限

テストの argv を流す回数は、実装の前が `1 + |T|`、実装の後の `after`（#327）が `1 + |pins ∪ repros|`（どちらも空なら 0。#328 で `repros` を足した）、変異が `1 + Σ（変異ごとに 1 か 2）≦ 1 + 2 × MAX_MUTANTS_PER_UNIT × U`（`U` は code の単位の数）。1 回の時間を S とすると、実装の前は `(1 + |T|)·S`、実装の後の `after` は `(1 + |pins|)·S`、変異はその回数 × S 以下。回数と時間の式の正本はこの節で、verify の SKILL.md はここを要約して利用者に示す。どれも scripts の実行で、起動数に数えない。1 回ごとに `CHECK_TIMEOUT_MS` で切る（切れたときを含め終了コードが無ければ `code: null` にし、0 以外とは読まない。「実装の前の実行」の「終了コードが無いとき」）。毎回の `run-tests` の始めに `.git` を除いた repo の木を新しい番号の写しへ写す。反復は、差し戻されたスキルの `max_unit_rounds` で止まる。

### 限界

この節の仕組みで確かめないものは次で、ここ 1 か所で宣言する（skill-design-patterns「機械で確かめる」の、検出力を確かめていない検査を検証済みに数えない行）。
- **読む単位はファイルまで。** 1 つのファイルの中で 1 つのテストだけが空振りしても、他が落ちれば実装の前の実行では見えない。ケースごとの検出力は変異で確かめる。
- **道具がファイルの有無でテストを見つけること。** argv か設定がファイルを名指す道具、テストが 0 件で 0 以外を返す道具（create の比べる元）、テストのファイルを除くと他が壊れる道具は、比べる元が落ちて `readable: false` になる。
- **写しが元と同じに動くこと。** 絶対 path・`.git`・生成物・依存の置き場・ファイルの読み書きの権限（写しでは所有者が読み書きでき、実行の bit だけを保つ）に頼るテストは、写しで違って動きうる。変異を当てない写しが落ちれば `readable: false` で開示する。木の中の実体に解けない symlink（外を指す、壊れている）か読めないファイルがある repo は写さず、`readable: false` で開示する。
- **時間。** 写しの大きさ（依存の置き場を含む）と S は見積もっていない。記録は `run-tests` の最後に 1 回なので、途中で止まると始めからやり直す。
- **同時に流すこと。** 後から始めた `run-tests` が勝ち、前のものは流し終えても記録しない（流した時間は無駄になる）。中断された `run-tests` の子プロセスは止めず、前の番号の写しの中で動き続けうる。前の写しを消せなければ置き場に残る。
- **終わり方の見分け。** 終了コードが無い実行は `error.code` か `signal` をそのまま載せ、時間切れを名指して見分けない。
- **内部だけの変更で通ること。** テストを書く役の判断で、実行では確かめない。
- **実装の後に書き直したテスト。** 実装の前の結果を持たず（`hash` が合わず）、落ちた理由を判定しない。`before` は流し直さない（固定のファイルがある run も同じ）。変異だけで確かめ、`unseen` に載せる。#327 の固定のファイルは、緑の記録が無いので loom が `pin_not_green` で止める（[test の詳細設計](../../test/references/design.md#振る舞いの固定327)）。
- **symlink のテストのファイル。** `T` のファイルが symlink の repo は、除いた後に戻せず `readable: false` になる。symlink の実装のファイルには変異を当てない。
- **実装のファイルは文字列として置き換えられること。** 当てる先の無い単位は変異 0 件として `unseen` に載る。

### Issue #326 の論点への答え

| 論点 | 答え |
|---|---|
| 実装の前の規則と差し戻しの経路 | 「実装の前の実行」の規則。提出は拒まず、出来事を残し、loom の実装の前の関門が `blocked` で止める。test か design の `rework` で直す |
| 変異を当てる先と INV-2 | 「写しの置き場と INV-2」 |
| 内部だけの変更で通る側 | 「実装の後（`full`）の変異と落ちた理由」の最後の段落。実行では確かめない |
| update で既に満たされているケース | verify は出来事を残すだけで、loom が `blocked` で止まる。design の `rework` でケースを直す。期待の変わらない既存のテストは、そもそも `test_uses` に置いて `T` に入れない（design） |
| create で照合が何も確かめないこと | 空振り（実装が無いのに通る）は見つける。落ちた理由は実装の後に判定する（「実装の前の実行」の create） |
| 実行の権限と test の scripts | test の役も scripts も何も実行しない（loom.md「スキル test」、`test-cli.mjs` に子プロセスを起こす呼び出しは無い）。loom.md「スキル verify」の「実行の権限を verify だけに置く」は audit との対比の文で、固定した argv の実行を全て verify の scripts に集める次の文と合わせて、この節の実行も verify の scripts が持つ |
| 「verify が落ちた」の「落ちた」 | [loom の詳細設計](../../loom/references/design.md#verify-が落ちたの読み分け) で定義する |
| 固定した argv の結果から各テストの結果を指紋で読む方法 | 「各テストの結果の読み方」。道具ごとの出力の違いは扱わず、終了コードだけを読む |

**Issue 本文の「やること」と「完了の条件」。** ずれのある行は、設計の合格の後に Issue 本文を直す。

| Issue の項 | 満たす所 | Issue からのずれ |
|---|---|---|
| やること：実装より前に書いたテストを流し、意図した理由で落ちることを単位ごとに記録する | 「実装の前の実行」（流す・`ok`）と「落ちた理由」（`reasons`）。記録は `out/verify/status.json` の `before.results` | 落ちた理由を判定するのは実装の後の実行役（loom.md の決定）。Issue 本文を直す |
| やること：構文エラー・import の失敗・環境の不備は「落ちた」に数えない | 構文の誤りと設計に無い path の import は `defect`、環境は `environment`、終了コードが無い実行（時間切れ・signal・起動の誤り）は `code: null`。どれも `intended` に数えない | create で、設計が置く実装のモジュールが無いことによる import の失敗は `intended` に数える（「落ちた理由」の 1 つ目の理由）。Issue 本文を直す |
| やること：実装の後に、振る舞いを壊す変異でテストが落ちることを確かめる | 「実装の後（`full`）の変異と落ちた理由」 | なし |
| やること：実装の前に落ちないテストと、変異で落ちないテストは差し戻す | 出来事 `test_failed` を残し、loom が `blocked` で止まる（実装の前は `verify_before_failed`、実装の後は `verify_failed`）。test の `rework` で直す | 提出の時に拒むのでなく、loom が止めてから差し戻す（test は何も実行しない。loom.md の決定）。Issue 本文を直す |
| 完了：実装の前に落ちないテストが受理されないことを、通しのテストで示す | 下の「通しのテスト」の 1。loom が implement へ進まず `blocked` で止まることで示す | 「受理されない」を「implement へ進まず止まる」と読む（loom の詳細設計の「関門」）。Issue 本文を直す |
| 完了：変異で落ちないテストが検出されることを示す | 下の「通しのテスト」の 2 と、下の負例の `survived` | なし |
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
| 前の回の写し（`work/<前の run>`）に余分なファイルを置いてから `run-tests` | 新しい番号の写し（出力の `work`）で、余分なファイルが無い状態で流れ、前の写しは消える |
| repo の木の中を指す symlink | link のまま写り、流れる |
| repo の外を指す symlink か壊れた symlink | `readable: false`、`unseen` にその path（`outside_link`）、`blocked` にならない、写しに何も無い |
| repo の中で `exclude` した先（`.git/x`）を指す symlink | link のまま写り、写しの中では壊れた link で、外を指さない。流れる |
| 実行の後の repo | 変わっていない（`outsideChanges` が空） |
| 同じ中身のファイルが 2 回の `before` で同じく通る | 出来事は 1 回目だけ（1 件） |
| 通ったファイルを書き直し、新しい中身でも通る | 新しい出来事が 1 件、本文が 1 回目と同じ |
| 書き直したファイルを前の中身に戻し、通る | 出来事を残さない |
| `run-tests` が記録しなかった（指紋の食い違い・置き換えられた） | `before_reported` が変わらず、次に記録した `before` で出来事が残る |
| `f` が signal で終わる（偽の道具が自分に `SIGKILL` を送る） | `code: null`、`ok: null`、出来事なし、`unseen` に「終了コードが無い（`SIGKILL`）」と `f` |
| argv の実行ファイルが無い（`ENOENT`） | 比べる元が `code: null` で `readable: false`、`unseen` に `ENOENT` |
| 比べる元が signal で終わる | `readable: false` |
| 流す前に repo の実装のファイルだけが変わる（テストのファイルは契約と同じ） | 流さず、`blocked` にならず、`pending` を捨て、終了状態 2、次の `next` が `before` を返す |
| `--mode before` の `init` を、test の契約が無いか `complete` でないときに流す | 拒む（終了状態 2）、台帳を作らない |
| `run-tests` の途中で中断（pending が残る）した後に `before` | 終了状態 0 で受け、`mode`・pending を変えず、`next` が `before` を返し、`run-tests` が始めから流して記録する |
| pending が `before` のまま `full` | 拒む（終了状態 2） |
| 1 つ目の `run-tests` が流している間（偽の道具を待たせる）に 2 つ目の `run-tests` | 2 つ目が記録し、1 つ目は記録せず終了状態 2。2 つは別の写し（`work/<run>`）で流れる。1 つ目が先に終わっても、2 つ目の pending を捨てない |
| `T` のファイルが repo で symlink | 戻しが `outside_link` で拒まれ、`before.readable: false`、`unseen` にその path |
| repo の `0o600` のファイル（git が追わない） | 写しでも group・other が読めない（`0o600` のまま） |
| `run-tests` が流している間に実装のファイルが変わり `next` が pending を作り直す | 流していた `run-tests` は記録しない |
| 中断（pending の `run` が残る）の後に `run-tests` | 新しい番号で流し、記録する |
| ログの置き場（`verify/tests/`）を書けなくして `run-tests`（作れる環境のとき） | 終了状態 1、台帳の pending と結果が変わらない。書けるように戻して `run-tests` で記録する |
| repo に読み出し専用（`0o444`）の実装のファイルがあり、その変異 | 写しで書けて変異が当たり、戻る（`killed` か `survived` が読める） |
| 偽の道具が写しの中に読み出し専用（`0o555`）のディレクトリを残す | 次の `run-tests` が止まらず、前の写しが消える |
| repo に読めないファイル（権限 0） | 写さず `readable: false`、`unseen` に「repo を写せない」とその path、`blocked` にならず、終了状態 0 |
| repo に木の中を指す相対 symlink で、余分な `..` がルートで止まって repo の絶対 path に続く形（`../../…/<repo の絶対 path>/x`）と、`../<repo の名前>/x` の形 | 写しの link の中身が元の文字列でなく、写しの中で解くと写しの中の同じ実体に着く（元の repo も写しの外も指さない） |
| repo に木の中を指す絶対 path の symlink | 写しの link が相対 path で、写しの中の同じ実体に着く |
| repo に自分の親を指す symlink（`src/self -> .`） | 写しの link の中身が `.`（空の文字列でない）で、写しの中の親に着き、流れる |

**実装の後（同）。**

| 入力 | 期待 |
|---|---|
| テストの argv（`T1`）が実装の後に落ちる | `checks.passed: false`、`e2e`・`mutants` に進まず `complete` |
| `reasons` に、判定の要るファイルの抜け・要らないファイル（`hash` が今の契約と違う結果を含む）・知らない path・閉集合の外の `verdict`・ログに逐語でない `quote` | 提出を拒む |
| `reasons` の `defect` | 出来事 `test_failed`（`unit`・`ref`） |
| `reasons` の `environment` | `unseen`、出来事なし |
| `reasons` に `code: null`（終了コードが無い）の行への判定 | 提出を拒む（判定の要らない行） |
| `mutants` の `path` が repo で symlink | 提出を拒む |
| `mutants` が単位ごとに 4 件以上、`path` がその単位の `paths` の外、`find` が 0 回か 2 回以上（重なる出現を含む）現れる、`replace` が `find` と同じ、テストの argv が無いのに 1 件以上 | 提出を拒む |
| `path` が依存先の単位の `paths` で、別の単位の `test_uses` にもある | 持ち主の単位の変異として受ける |
| `T` のファイルを持つ単位に変異が 0 件 | 受け、`unseen` に「単位に変異を当てていない」 |
| `T` のファイルを持たない単位（`tests` が全て `test_uses` にある単位、code でない単位）の変異 | 提出を拒む |
| 設計に無い `unit`・空の `find`・repo に無い `path` のファイル | 提出を拒む |
| e2e の波の途中で中断（pending が残る）した後に `full` | 終了状態 0 で受け、`next` が同じ呼び出しを返す |
| 変異を当てない写しが 0 以外 | `mutants.readable: false`、`unseen`、変異を流さない |
| 1 が 0 | `survived`、出来事 `test_failed` |
| 1 が 0 以外、2 が 0 | `killed`、出来事なし |
| 1 が 0 以外、2 が 0 以外（全てを落とす変異を含む） | `unattributed`、`unseen`、出来事なし |
| 1 か 2 が signal で終わる | `unattributed`、`unseen` に終わり方、出来事なし |
| 変異の後の写し | 実装のファイルと `T` が repo と同じに戻る |
| 流している間に `impl_key` が変わる | 記録せず `pending` を捨て、次の `next` から回復する |

**ledger（`ledger/scripts/contracts.test.mjs`・`place.test.mjs`）。** `before`・`mutants` の欠け、`before.results` の `hash` の欠け、閉集合の外の `verdict`、`mode` の閉集合の外を読み出しが拒む。`copyIn` が木の中を指す symlink を link のまま写し、実行の権限を保ち、`exclude` を写さない。外を指す symlink・壊れた symlink があれば何も写さずに `outside_link` で拒む。`..`・絶対 path・置き場の中の外向きの symlink・置き場が `srcAbs` の中にある場合を拒む。`removeOwn` が置き場の外を消さず、無いものを消しても失敗しない。写しの link の中身は、link の親から実体への相対 path で、写しの中で解くと写しの中の同じ実体に着く（相対で余分な `..` がルートで止まる形、`../<元の名前>/x` の形、絶対 path の形の 3 つで、元の木も写しの外も指さない）。壊れた symlink と輪の symlink は `outside_link`。自分の親を指す link（`self -> .`）は、相対 path が空になるので中身を `.` にして写す（空の target は symlink(2) が拒む）。元の読めないファイルは `LedgerError`（`unreadable` と相対 path）。写しのファイルは元の mode に所有者の読み書きを足しただけで、実行の bit と group・other の bit は元のまま（`0o444` の元は `0o644`、`0o600` は `0o600`、`0o755` は `0o755`）。1 つのファイルを写す `copyIn` で `srcAbs` が symlink なら `outside_link`。既にある読み出し専用の写しのファイルへの `copyIn` は置き換わる。`removeOwn` が読み出し専用のディレクトリを含む木を消す。消す木の中に置き場の外のディレクトリを指す symlink があっても、外のディレクトリの mode は変わらず、中身も消えない。socket か FIFO は写さず、他は写す（作れる環境のときだけ）。INV-2 の実行のテストに `copyIn`・`removeOwn` を足し、増えたファイルが自分の置き場の中だけであることを照らす。

**通しのテスト（`tests/loom-verify.test.mjs`）。** Issue の完了の条件を示す。偽のテストの道具（上と同じ）、偽の役（test_writer・runner）で、loom の `next` から本物の test・verify・loom の CLI を通す。
1. 実装の前に通るテスト：test_writer が、実装に触れず何も確かめないテストのファイルを書く。loom が verify の実装の前の実行を呼び、`ok: false` と出来事 `test_failed` が残り、loom が implement を呼ばずに `blocked`（`verify_before_failed`）で止まる。test_writer が落ちるテストに書き直すと、実装の前の実行がもう一度流れ、`ok: true` で implement に進む。
2. 変異で落ちないテスト：実装の後、runner の変異で全てのテストが通る（`survived`）。verify の status に `survived` と出来事 `test_failed` が残り、loom が `blocked`（`verify_failed`）で止まる。

### 実装で変えるもの

- verify：`scripts/verify-core.mjs`・`verify-cli.mjs`（上の CLI・判定・照合、`run-tests` の番号と写しの置き場、`before_reported`、終わり方の文、`before`・`full` の pending の扱い、変異の単位の制限）、`workflows/verify-run.js`（`E2E_SCHEMA` に `reasons`・`mutants`、`GUIDES.e2e` に理由の判定と変異の選び方、`MAX_MUTANTS_PER_UNIT`）、`SKILL.md`（手順の `before`・`full`・`run-tests`、`--test` と上の回数と時間の文、出力の `before`・`mutants`）。
- ledger：`contracts.mjs` の `VERIFY_STATUS_SCHEMA`、`store.mjs`・`api.mjs` の手がかりの `copyIn`・`removeOwn`、api.md の「`Ledger` の操作」と「登録する種類」。
- design：`workflows/design-run.js` の `GUIDES.arch`（design の詳細設計の「テストのファイルの置き方」）。

## 数値の判定（#329）

loom.md「スキル verify」の、goal の `numeric` の基準（goal の [受け入れ基準の種類](../../goal/references/design.md#受け入れ基準の種類)。`fail` = `{ op, value, unit }`）を、回数・ばらつき・エラー数・処理が走ったことと一緒に判定する細部。この節を #329 の詳細設計の正本にし、goal・loom・ledger の design.md はこの節を指す。一次は pstack の `skills/benchmark-checklist`（各側を 5 回以上交互に測る、中央値と範囲、エラー・処理が走ったか・再現するかを報告の前に確かめる、判定は速い・遅い・差なし・判断不能）、`skills/principle-explain-the-number`（測る前に判断を変える結果とノイズの床を名指す）、`skills/poteto-mode/playbooks/perf-issue.md`（先に基準を測り、前後を同じ方法で比べる）。数は一次の文からだけ取る（解説記事の数を使わない）。

### 置き場の切り分け

| 決めること | 持つ所 | 理由 |
|---|---|---|
| 回数・中央値・範囲・エラー数・処理が走ったか・単位・条件の一致・判定（改善／悪化／差なし／判断不能）・閾値との比べ | scripts（`scripts/numeric.mjs` の純関数。`judge`）。契約は ledger の `VERIFY_STATUS_SCHEMA` | 答えが静的に決まる |
| 制限要因を名指すこと、両側を同じに調整したか、限界を超えていないか、再現するか、重要か | 実行役（判断） | 測定の出力から機械で読めない。役は増やさず、設計の前は既にある設計の前の実行役、実装の後は既にある通しの実行役が兼ねる（loom.md の増分表のとおり 0 体） |
| 測り方の argv と回数 | 利用者。loom が run の始めに `--measure` で受けて固定する | goal に書かせず（goal の design「測り方の argv」）、役にコマンドを組み立てさせない |
| 判断を変える結果 | goal の `fail`（利用者の言葉から引く値） | 測る前に決まっている |
| ノイズの床 | scripts が基準側の実行から範囲として測る | 測って決まる値。役に決めさせない |

### 測定の定義（`--measure`）

`init --measure <file>` は JSON の配列 `[{ "criterion": "C3", "argv": ["node", "bench.mjs"], "runs": 5 }]` を受ける。`criterion` は goal の `numeric` の基準の id、`argv` は空でない文字列の配列（`--check` と同じ文法、shell なし）、`runs` は省略時 5、最小 5（benchmark-checklist）、最大 30。`criterion` が goal の `numeric` の基準でない、同じ基準が 2 つある、`runs` が範囲外のものは init で拒む（結び付けは基準の id の 1 本で、指標と失敗とする値は goal の基準が持ち、測定の側は持たない）。`numeric` の基準に測定が無いときは、loom が goal の直後に `blocked`・`cause: 'numeric_without_measure'` で止める（`invariant_without_test` と同じ形）。

測定の argv は、**標準出力の最後の行**に次の JSON を 1 つ出す約束を持つ。`{ "value": 数, "unit": "ms", "errors": 0以上の整数, "work": 0以上の整数, "config": "条件を表す文字列" }`。`value` が測った値、`errors` が計測区間のエラーの数、`work` が計測区間で実際に処理した件数（0 は処理が走っていない）、`config` は測った側が使った条件（ビルド種別・並列度・データの規模など。両側で同じ文字列になるように測定の argv が出す）。読めない・欄が足りない・型が違う・終了コードが 0 以外・時間切れの 1 回は「失敗した実行」として数え、他の回の結果を捨てない。

### 判定（`judge`）

入力は基準の `fail`、基準側（`base`）と変更後（`after`）の実行の列、最小の回数。`base` が無い（create。測る今の実装が無い）ときは変更後だけを判定する。

1. **判断不能の条件**（1 つでも当たれば、その側の `verdict`・`threshold` は `inconclusive`。理由を `reasons` の閉集合で全て残す）:

   | 理由 | 条件 |
   |---|---|
   | `runs_short` | 側の実行数が `runs` に足りない（最小 5） |
   | `run_failed` | 失敗した実行が 1 つでもある |
   | `errors` | `errors` が 1 以上の実行がある |
   | `no_work` | `work` が 1 未満の実行がある（処理が走っていない） |
   | `unit_mismatch` | `unit` が `fail.unit` と文字列で違う実行がある（正規化しない。goal の「単位の意味」） |
   | `config_mismatch` | 両側の全ての実行の `config` が同じでない。片側だけ違う条件（片側が未調整）をここで落とす |

2. **閾値**（変更後だけで決める。`fail` の向きで読む）: 全ての実行が失敗とする値（`v op value`）に当たれば `failed`、どれも当たらなければ `met`、混ざれば（範囲が閾値をまたぐ。ノイズが判断を変える結果より大きい）`inconclusive`（理由 `straddles`）。perf-issue の「ばらつきが効果より大きければ止める」に当たる。
3. **比べ**（両側があるときだけ）: `fail.op` が `>`・`>=` なら小さいほど良く、`<`・`<=` なら大きいほど良い。良い向きに、変更後の範囲が基準側の範囲と重ならずに離れていれば `improved`、悪い向きに離れていれば `regressed`、範囲が重なる（等しい端を含む。差がばらつき以下）なら `no_difference`。どちらかの側が判断不能なら `inconclusive`。
4. **合格**は、実行役の吟味が `sound` で、`threshold` が `met` で、`verdict` が `regressed` でないこと。`no_difference`（基準側から変わらず閾値は満たす）は合格に数える。`inconclusive` は合格に数えない。

### 流れ

「実装の後」の並び・吟味の担当・止まり方は、この節（#329）のどこでも mode の run のもの。playbook の run は「[段の実装の後の実行](#段の実装の後の実行)」に従う。

- **設計の前（update だけ。mode `symptom` の段を使う）**: goal に `numeric` の基準があれば、`measure` 段（scripts だけ。`run-measure`）が repo を `numeric/base`（`copyIn`、`.git` を除く）へ写し、各基準の `runs` 回を流して基準側として記録する。scripts の `baselineProblems`（`numeric.mjs`）が基準側だけで判断不能（上の表の `straddles` を除く理由）なら、役を起動せず `base` の行を `verdict: 'inconclusive'` で記録する。判断不能でなければ、再現キューに `numeric:<基準>` の項目（鍵は `n:<goal の版>`）を足し、**症状の段と同じ 1 体の実行役**が吟味する（増分は loom.md の表のとおり、両方の基準があっても 1 体。数値だけのときも 1 体）。吟味は `{ finding_id, verdict: 'sound'|'inconclusive', limiter, checks: { both_sides_tuned, within_limits, reproducible, matters }, summary }`。制限要因（`limiter`）を名指せない（空）か、`checks` に偽があれば、役は `inconclusive` で提出する（`sound` で出した提出は scripts が拒み、試行の上限で `needs_input` にする）。基準値の吟味が判断不能なら、再現できない症状（決定 5）と同じく loom が `needs_input` で利用者へ返す（`answer` か `dismiss` で受け入れて進める。進めた場合は報告の notes に残す）。
- **実装の後（full）**: 並びは `after → checks → measure → e2e → mutants → repro`。`measure` 段は、`numeric` の基準ごとに `numeric/base`（あれば）と `numeric/after`（今の repo の写し）を**交互に**（基準側・変更後・基準側…）`runs` 回ずつ流す（時間の偏りを両側に均す）。create は基準側が無く、変更後だけを流す。結果は `impl_key` で古くなる。通しの実行役が `e2e` の提出に `numeric_reviews`（基準ごとに 1 件。形は設計の前の吟味と同じ）を足す。`numeric_reviews` の件数が測った基準と一致しなければ提出を拒む。
- **loom**: 実装の後に `threshold` が `failed` か `verdict` が `regressed` なら出来事 `verify_failed` を残し、`blocked`（`numeric_failed`）で止まる。`inconclusive`（役の吟味の `inconclusive` を含む）は合格に数えず、`numeric_halt` で `needs_input`（`answer` か `dismiss`。`dismiss` した判断不能は報告の notes に「合格に数えていない」と残す）。基準側が `inconclusive` のまま進めた基準は比べの意味が無いので、実装の後も判断不能（理由 `base_inconclusive`）として扱い、また `numeric_halt` で問う（ledger の `numericAfterState`）。

### 契約（`out/verify/status.json` の `numeric`）

基準ごとに 1 行: `{ criterion, phase: 'base'|'after', key, verdict: 'improved'|'regressed'|'no_difference'|'inconclusive'|null, threshold: 'met'|'failed'|'inconclusive', reasons: [...], unit, base: 側の要約|null, after: 側の要約|null, review: { verdict, limiter, checks, summary }|null }`。`verdict` は、基準側の行では問題が無く吟味が `sound` なら `null`、問題があるか吟味が `sound` でなければ `inconclusive`。変更後の行は、create（比べる基準側が無い）で `null`。側の要約は `{ runs, median, min, max, errors, work_min, configs }`。`key` は基準側の行が goal の版、変更後の行が `impl_key`。実行ごとの出力は `numeric/<phase>-<基準>.log` に残す。

### 負例のテストと限界

テストは `scripts/numeric.test.mjs`（純関数の全数）、`scripts/numeric-flow.test.mjs`（CLI の流れ）、`tests/loom-router.test.mjs`（loom の門と init の拒否）、`tests/loom-verify.test.mjs`（loom の通し）。負例: 回数不足・失敗した実行・エラーあり・処理なし・単位違い・片側だけ条件違いが `inconclusive`、基準側と変更後の差がばらつきより小さい（範囲が重なる）と `no_difference`、基準側が判断不能なら `needs_input`、`numeric` の基準に測定が無いと init 前に止まる、測定の `criterion` が基準と合わない init の拒否、`sound` の提出に制限要因が無い・`checks` に偽があると拒否（役が `inconclusive` で出せば判断不能）。

限界（ここ 1 か所）。(1) 測定の argv が出す `config` が実際の条件を表すかは測定の argv の責任で、scripts は一致しか見ない。(2) 範囲の重なりは検定でなく実行ごとの min・max の比べで、回数が少ないほど甘い（最小 5 は一次の値）。(3) 相対の閾値（今より 20% 遅くしない）は扱わず、goal の `fail` は絶対値のまま（goal の「限界」。利用者に絶対値を問う）。(4) 単位は文字列の一致だけで、`ms` と `s` の換算をしない。(5) 吟味の中身（制限要因が正しいか）は役の判断で、機械は空でないことと `checks` の真偽だけを見る。

## 実験（#330）

全体の決定は docs/design/loom.md の [実験で決まる問い（#330）](../../../../../docs/design/loom.md#実験で決まる問い330)。ここは verify の変更だけを書く。

- **mode `experiment`。** `init --mode experiment` か既にある台帳への `experiment` コマンド（`symptom` と同じ形）で、design の status の `experiments` を再現キューへ `origin: 'experiment'` の項（id は `experiment:<問いの id>`）として足す。mode が `experiment` のときだけ対象になり、`before`・`full`・`repro`・`symptom` の対象には入らない（`reproTodo` と `isPreItem`）。結果の鍵は `e:<問いの id>` で、実装の指紋に結ばない（問いの id が周を含むので、古い周の結果は新しい周に付かない）。
- **実行役。** repro 段の runner 1 体が、キューの全ての項を束ねる（担当が複数でも 1 体）。結果の形は `EXPERIMENT_SCHEMA`（`status: 'decided' | 'undecided'`、`option`、`observed`、`command`、`summary`、`cleanup_done`、`evidence`）。まず動かして決まる問いかを判断し、決まらなければ `undecided`（理由を `summary` に）。`decided` は `option` が `inputs.finding.outcomes` の 1 つで、`observed` が登録済みの予想される観測のどれに当たったかを書き、`command` と証拠（1 件以上。`evidence_dir` に残す）と後片付けを要る。プロトタイプ・測定は `stateDir/verify/experiment/<問いの id>/`（問いの id の英数字・`_`・`.`・`-` 以外は `_` に置き換える。`Q2#1` は `Q2_1`。解決済みのパスが入力の `experiment_dir` で渡る）に置き、repo は変えない。これは役への指示で、機械は強制しない（`outsideChanges` は設計の所有ファイルの中身だけを見て、実験は設計の前に走るので対象が空。repo の新規ファイルも見つけない。限界）。
- **契約 `out/verify/experiments.json`。** 項ごとの今の鍵の結果 `{ id（問いの id）, status, option, observed, summary, evidence }`。ledger の `EXPERIMENT_RESULTS_SCHEMA`。status が書かれるたびに作り直す。
- **やらないこと。** 結果の意味の検査（観測が本当に選択肢に当たるか）は役の判断で、scripts は形と登録済みの選択肢との一致だけを見る。限界は loom.md の機械が覆えないもの。

## 段の再現（P2c）

全体の決定は `docs/design/loom-playbook.md` の「共通の段」（再現・follow-up・鍵）。ここは verify の変更だけを書く。

- **`stage-repro`。** `--state`・`--repo`・`--stage`・`--run`・`--entry`・`--round`・`--key`（loom の `next` が返す `repro_key`。段・周・手・版を含む）。audit の follow-up の記録（`AUDIT_FOLLOWUPS` の `followups-<run>-<entry>-<round>-4-llm.json`）が無ければ `blocked`（`cause: "input"`）で拒む。class `awaiting_repro` の項を、id `S<sha256(key#項の key) の先頭 12 字>`・`origin: 'stage'`・`hand_key: key` の項として再現キューへ積む。台帳が無ければ `init` と同じ置き方で mode repro の台帳を作る（`init --mode repro` は audit の status の確定指摘を全て積むので通らない）。台帳があれば、pending を拒み、`mode` を repro・`fail_streak` を 0 にし、`stage_key` に key を置く。キューの他の項（fix の analyze の症状など）は消さない。
- **段の項の生き方。** `stageActive(L)`（mode repro かつ `stage_key` がある）の 1 つの述語と `write-findings` の 2 か所で閉じる。mode を変える入口（`before`・`full`・`symptom`・`experiment`・`repro`）ごとには直さない。
  - stageActive のとき、`reproTodo`（と、それを見る `questionsOf`・`decide`）は今の鍵の段の項だけを、試行の上限に達したものを除いて見る。段の項は問いにしない。`fail_streak` の上限では `blocked` にせず `complete` を返す（段を止めない）。
  - それ以外の mode は段の項を全て外し、段でない項は今のまま見る。
  - 段の項の結果の鍵（`reproKeyOf`）は `hand_key`。段・周・手・版が違えば別の id・別の鍵なので、前の結果を使わない。
- **`write-findings`。** `--state`・`--stage`・`--run`・`--entry`・`--round`・`--key`。段の再現が `complete` で止まり、台帳の `stage_key` が `--key` と同じときだけ受け、それ以外は何も書かずに拒む（途中や別の手の結果を段の記録にしない）。key の段の項を、ちょうど 1 つの行き先へ振り分ける。

  | 結果 | 行き先 |
  |---|---|
  | `reproduced` | 段の記録 `VERIFY_FINDINGS`（`findings-<run>-<entry>-<round>-4-repro.json`、method machine。指摘は audit の項の layer・severity・claim・path・quote） |
  | `not_reproduced`、`command` が空でない | follow-up `not_reproduced`（`command` を載せる） |
  | `not_reproduced`、`command` が無い | follow-up `undetermined`（`no_command`） |
  | `not_applicable` | follow-up `undetermined`（`not_applicable`） |
  | 結果が無く試行の上限 | follow-up `undetermined`（`exhausted`） |
  | 結果が無い | follow-up `undetermined`（`not_run`） |

  follow-up の記録 `VERIFY_FOLLOWUPS`（`followups-<run>-<entry>-<round>-4-repro.json`。`reproduced` に段の記録へ移した項の key）を先に、段の記録を後に書く。項が 0 件でも両方を書く。同じ保存で、その鍵の段の項と結果をキューから除き、`stage_key` を null、`fail_streak` を 0 に戻す（残すと後の `before`・`full` で流れ直し、持ち越すと次の `decide` が 1 回 `blocked` になる）。
- **限界。** 中断・再開の後や同じ黒板の別の run で、段・周・手・版が同じなら前の再現の結果を使い得る（鍵に todo の run を入れるので別の run では通常起きないが、証明しない）。同じ手の follow-up の記録は上書きされる。verify が `limit` や `blocked` で止まり記録が無ければ、loom の driver が記録の無い手として止める。

## 段の実装の前の実行

loom の段 `test` の手 4 の `before`。流し方と判定は「[実装の前の実行（`before`）](#実装の前の実行before)」のままで、読む設計・写しの元・ケースとの突き合わせ・記録だけが違う（Issue #414）。

- **読む設計。** 台帳の `reads_test_design` が、契約の同期（`syncState`）と役への入力（`query`）の両方が読む設計を決める。`stage-before` と `stage-repro --stage test` はテストの設計（[test の詳細設計](../../test/references/design.md#テストの設計の契約)）、それ以外の入口は全て実装の設計にする。実装の設計を読むときは、テストの設計から始めた test の status を ledger の `assignTests` で実装の単位に結び直す（単位の id が重なっても別の単位なので）。
- **実装前の写し。** `stateDir/verify/pre-impl/` に黒板で 1 つ。並べ直しや同じ黒板の続きの run では、前の実装が repo に残っているため、repo をそのまま写さない。
  - 最初の `run-tests` が lock の中で repo を写し（`.git` を除く）、終わったときだけ台帳の `pre_impl` に識別子を置く。識別子の無い写しは作りかけとみなして作り直す。
  - 写しが無く `out/implement/status.json` が在れば、実装が始まっていて実装前を作れないので `blocked`（`cause: "input"`）。入りの番号では決めない（実装が始まらないまま並べ直しで入り直すことがあるため）。
  - 流すたびに、写しから作業用の写しを作り、これまでの版のテスト（`past_tests`）を除き、今の版の `tests`（補助を含む）を repo から重ねる。どの版も `tests` に持たない `test_uses` は、実装が直していることがあるので写しの版のまま使い、写しに無ければ確かめられないとする。補助が欠けて落ちたテストを、期待した失敗と取り違えないため。
- **使い回し。** `before` の結果は、写しの識別子・テストの設計の版・テストのファイルの指紋が同じ間だけ使う。確かめられなかった結果（比べる元が読めない、終了コードが無い、JUnit XML を読めない）は、次の `stage-before` が捨てて流し直す。実装が始まっていなければ写しも取り直すので、repo を直せば記録できる。
- **記録（`write-findings --check before`）。** `stage-before` と同じ手で、`next` が `complete` で止まり、比べる元が読め、テストの指紋が今と同じで、切り替える全てのファイルに終了コードと読める JUnit XML のある結果が在るときだけ、`findings-<run>-<entry>-<round>-4-before.json` を書く。指摘は下の判定の表で決め、層 `test`・重さ `block` にする。それ以外は何も書かずに拒む。指摘の記録の前に、落ちたケース（`fail`・`error`）の行を `VERIFY_BEFORE`（`before-<run>-<entry>-<round>.json`。形は ledger の [api.md](../../ledger/references/api.md)）に書き、手 4 の audit が落ちた理由を読む。`status.json` を渡さないのは、後の `repro` でも書き換わり、audit の手が古くなるため。
- **JUnit XML。** `--test` の argv は JUnit XML を stdout に出す。前後の余計な行は許す。流すときは env から `NODE_TEST_CONTEXT` を除く（継承すると、入れ子の `node --test` が何も流さず 0 で終わる）。テストの行の `state` は上から決める。
  1. `<skipped>` があれば `skip`（node の todo は失敗も同時に出すので先に見る）。
  2. `<error>` があれば `error`。
  3. `<failure>` の `message` が `Cannot find module `・`Cannot find package `・`ModuleNotFoundError`・`ImportError` のどれかで始まり、その行に `AssertionError`・`ERR_ASSERTION` のどちらも無ければ `error`。モジュールを読めずに落ちたテストを、期待した失敗に数えないため。
  4. ほかの `<failure>` は `fail`、どれも無ければ `pass`。
- **ケースとの対応。** テストの名前にあるケースの ID（`TC-<番号>-<hash>`。関数名では `-` を `_` にした形も読む）で結ぶ。比べる元（切り替えるテストを全て除いた写し）にも同じ名前・同じ `state` で出る行は 1 対 1 に差し引く。単位の外に残った同じケースのテストを、その単位の実行と取り違えないため。
- **判定の表。** ファイルとケースの指摘は互いに打ち消さない。表の各行（パラメタライズド）も 1 行ずつ照らす。

  | 対象 | 指摘にする条件 |
  |---|---|
  | ファイル | `pins` のファイルが 0 以外で終わった |
  | ファイル | `pins` でないファイルが 0 で終わった |
  | ファイル | 上の 2 つに当たらず、その単位のケースの行が無い |
  | ケース | 行が 1 つも無い（未収集） |
  | ケース | `skip` の行がある |
  | ケース | `error` の行がある |
  | ケース | `before: fail` のケースに `pass` の行がある |
  | ケース | `before: pass` のケースに `fail` の行がある |
- **拒む入口。** テストの設計から始めた黒板では、実装の設計を読む `before`・`full`（`init` の `--mode` も）を拒む。前者は実装前の写しを使わず、後者は落ちた理由の判定がテストの設計に対応していないため。実装の後は `stage-full` で流す。
- **限界。** 写しは repo 全体の容量を使う。落ちた理由がケースの意図したものかは決めない。無関係な例外、上の 4 つの文で始まらない読み込みの失敗、node の `before`・`beforeEach`・`afterEach` の失敗も `fail` と読み、手 4 の audit（観点 `test-oracle`）が見る。本文に `AssertionError` を含む読み込みの失敗も `fail` になる。テストが stdout に JUnit の形の文を直に書くと、結果を偽れる。`--test` の argv は後から変えられないので、JUnit XML を出さない argv で始めた黒板はやり直しになる。確かめた道具は node と pytest だけ。完了の後に同じ黒板で目標を足した run では、写しが前の実装より古いので、新しいテストが前の実装の欠けで落ちても期待した失敗に数える。テストが 0 件だと 0 以外で終わる道具では、既存のテストの無い repo で比べる元が落ち、記録できずに止まる。前の版の `tests` に在り、今は `test_uses` にだけ在るファイルは、写しの版でなく repo の版を重ねるので、実装がそのファイルを直していると、テストが実装の前に通ったと誤って指摘して止まることがある。

## 段の実装の後の実行

loom の段 `impl` の手 4 の `full`（`stage-full`。Issue #518）。`mode` は `full` のまま、台帳の `stage_hand` に手があることで段の `full` を見分ける。設計は実装の設計を読み、test の結果は `assignTests` で結ぶ。

| 順 | 流すもの | 担当 | 落ちたとき |
|---|---|---|---|
| 1 | 固定・再現のファイル（`after`） | scripts | 指摘を書いて終わる |
| 2 | `--check`、テストの argv（`T1`）、`boundary_test`（`B1`） | scripts | 同上（1 を確かめられない時も流す） |
| 3 | 測定 | scripts | 未達・悪化なら指摘を書いて終わる |
| 4 | 変異の案と測定の吟味（`power`） | 実行役 1 体 | — |
| 5 | 変異 | scripts | 記録に残し、loom が開示する |

- **通しの実行（`e2e`）は流さない。** 周ごとの起動を増やさないため。`power` は、変異を当てる単位も測定も無ければ起動しない。
- **変異の案。** `e2e` と `power` のどちらの提出も台帳の `mutant_plan`（`{ key, mutants }`）に置き、変異の実行はこれだけを見る。`power` の担当が repo を変えたら、案と吟味を捨てる。
- **定義。** 渡された `--check`・`--measure` が台帳と違えば置き換え、前の定義で得た結果を捨てる。固定済みの `--test` と違うときと、今の goal の版の基準値を違う測定の定義で測ってあるときは拒む。渡し忘れは verify には分からないので、loom が記録と自分の台帳を照らす。
- **流し直し。** `stage-full` を呼ぶたびに、1〜3 のうち落ちた結果と確かめられなかった結果を捨てる。実装の外の原因を直した後に、同じ実装のまま確かめ直せるようにするため。通った結果は `impl_key` が同じ間は使い、判断不能の測定も残す。
- **1 を確かめられない時。** 比べる元は、実装が既存のテストか `boundary_test` を壊しても落ちる。そこで 2 まで流し、落ちればその指摘を書く。2 が全て通れば、3 以降へ進まずに記録を拒む。
- **記録（`write-findings --check full`）。** 1〜3 で落ちたものを層 `impl`・重さ `block` の指摘にし、流した定義・照らしたファイルの指紋・変異の結果・判断不能の測定・確かめていないものを `VERIFY_AFTER`（`after-<run>-<entry>-<round>.json`。形は ledger の [api.md](../../ledger/references/api.md)）に書く。今の実装の結果が無い、終了コードが無い、固定・再現のファイルを比べる元が読めない、数値の基準に測定の行が無い、テストのある単位にテストの argv が無い、のどれかなら何も書かずに拒む。
- **限界。**
  - 成果物を通しで動かして確かめない。手 4 の `repro` が動かすのは、audit が再現待ちで残した振る舞いの指摘だけで、指摘が無ければ何も動かさない。
  - 変異の強さは実行役の案による。0 件の単位は「変異を当てていない」と開示する。
  - `power` が試行の上限に達すると、問い `attempts:power` として利用者に返る。
  - check と測定の argv は run の途中で変えられない。
  - テストの argv が無いか、JUnit XML を出せないコードの依頼は、playbook では止まる。

## 問いの推奨（#379）

`questions` の各項は ledger の推奨の 4 欄（`recommendation`・`has_recommendation`・`evidence`・`risk`。api.md「問いの推奨」）を持つ。`attempts:*` は `advice`。状態も停止の条件も増やさない（status の `questions` の欄が増えるだけ）。欠く台帳は拒む（移行は書かない）。
