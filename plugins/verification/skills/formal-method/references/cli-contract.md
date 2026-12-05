# CLI 契約

`scripts/formal-method-cli.mjs` の外から見える入出力と手順の正本。データの形（依頼・結果・成果物・記録）は [成果物の形式](artifact-formats.md) が正本で、ここでは名前で参照する。振る舞いの要求の正本は仕様 [`docs/specifications/formal-method.md`](https://github.com/yoshiysh/claude-plugins/blob/main/docs/specifications/formal-method.md)（以下 SP-NNN と略す）で、この文書はその実現の約束だけを持つ。

テストの担当は、この文書と [成果物の形式](artifact-formats.md) と仕様だけで、テストを作れる。

## 目次

- [呼び方と入力の口](#呼び方と入力の口)
- [コマンド](#コマンド)
- [誤りと終了コード](#誤りと終了コード)
- [status.json](#statusjson)
- [起動の手順](#起動の手順)
- [受け箱](#受け箱)
- [依頼と応答](#依頼と応答)
- [生死の判定](#生死の判定)
- [salvage の手順](#salvage-の手順)
- [結果と台帳の保存の失敗](#結果と台帳の保存の失敗)
- [run の領域の配置](#run-の領域の配置)
- [構造の契約](#構造の契約)
- [実行体](#実行体)
- [Z3 の adapter](#z3-の-adapter)
- [定数](#定数)

## 呼び方と入力の口

```bash
node <SKILL_DIR>/scripts/formal-method-cli.mjs <command> < input.json
```

- 引数・標準入力・標準出力の規則（次の 2 項目と[誤りと終了コード](#誤りと終了コード)）は、[コマンド](#コマンド)の表の 7 つのコマンドに当てる。`run-daemon` の引数と標準入出力は、この節の最後の項目に従う。
- `<command>` は 1 語。入力は標準入力の 1 つの JSON で渡す。引数で値を渡さない。例外は `query` の 2 語目の `task_id`（`Id`）だけで、`claim` が返す worker で 1 つの `query_cmd` に足して流す（[依頼と応答](#依頼と応答)）。理由: 命令を task ごとに持たせると、絶対 path を含む命令が task の数だけ応答に並ぶ。`Id` は shell の特別な文字を含まない。
- 出力は標準出力の 1 行の JSON。標準エラーは診断だけに使い、契約に含めない。
- **入力の口は、各コマンドの標準入力の JSON だけ**である。検証の内容を決める入力は、`start` の `request`（依頼。SP-001）だけで、他のコマンドの入力は CLI が前に返した値である。
- 環境変数は入力の口にしない。CLI が読む環境の値は次の 2 つだけで、どちらも依頼の内容を変えない。
  - `PATH`: 道具（`z3`）の実行体を探す。SP の検証方法の節の「実行環境に置く道具を差し替えて行う」の、実行環境そのものである。テストは `PATH` の先頭に偽の道具を置いて差し替える。専用の環境変数（旧版の道具の path の変数など）は持たない。理由: 専用の口は外の依頼元からも使えてしまう。
  - `CI`: 有無を `performance.location` に記録するだけで、振る舞いを変えない。
- 作業ツリー（workspace）は、`start` を呼んだ process の現在のディレクトリとする。入力に含めない。
- `run-daemon` は `start` が起動する内部のコマンドで、司令塔もテストも直接呼ばない。
  - argv は、コマンド名 `run-daemon`・`run_id`・nonce・一時の領域（`.tmp-<run_id>-<nonce>/`）の絶対 path の 4 つちょうどで、値は全て `start` が自分で作ったものである。
  - 依頼は一時の領域の `request.input.json` からだけ読む。標準入力は読まない。
  - `start` は、`run-daemon` の標準入力・標準出力・標準エラーを、自分のものにも pipe にも繋がずに起動する（3 つとも捨てる）。`run-daemon` が client に返すものは、全て `status.json` と [run の領域の配置](#run-の領域の配置)のファイルを通る。
  - 理由: `start` の出力の 1 行の JSON に `run-daemon` の出力が混ざらない。また、`start` から継いだ pipe の書き端を `run-daemon` が開いたままにすると、`start` を呼んだ側が pipe の close を待ち、`run-daemon` が終わるまで `start` の呼出しが返らない。

## コマンド

| コマンド | 標準入力 | 標準出力（成功） |
|---|---|---|
| `start` | `{"request": <Request>}` | `{"ok": true, "command": "start", "status": <Status>}` |
| `close` | `{"run_dir": string, "call_id": Id, "workflow_output_path": string}` 又は `{"run_dir": string, "call_id": Id, "timed_out": true}`（`Id` は [成果物の形式の共通の型](artifact-formats.md#共通の型)の文字。合わなければ `E_INPUT` の `shape`。理由: `call_id` は受け箱の file 名になるので、path の区切りを含めない） | `{"ok": true, "command": "close", "outcome": "accepted" \| "duplicate"}` |
| `wait` | `{"run_dir": string, "status_seq": integer ≥ 0}` | `{"ok": true, "command": "wait", "status": <Status>}`（新しい `seq`。`terminal` の `result` は [status.json](#statusjson) のとおり、公開した結果なら `result.json` の参照）又は `{"ok": true, "command": "wait", "outcome": "still_waiting", "status_seq": integer}` |
| `salvage` | `{"run_dir": string}` | `{"ok": true, "command": "salvage", "status": <Status>}`（`action` は常に `terminal`） |
| `claim`（担当） | `{"run_dir": string, "call_id": Id, "worker": Id}` | `{"ok": true, "command": "claim", "done": true}` 又は `{"ok": true, "command": "claim", "done": false, "query_cmd": string, "submit_cmd": string, "scratch_dir": string, "document_rules": {"ref": Ref, "version": Sha256}, "return_schemas": {<role>: <JSON Schema>}, "tasks": [<ClaimedTask>]+, "shared_inputs": [{"ref": Ref, "path": string, "tasks": [{"task_id": Id, "spans"?: [Span]}]}]}`（`query_cmd`・`submit_cmd`・`scratch_dir`・`document_rules` は worker で 1 つ、`return_schemas` は `tasks` の役ごとに 1 つ、`shared_inputs` は同じ応答の 2 つ以上の task が共有する資料。[依頼と応答](#依頼と応答)） |
| `query`（担当） | `{"run_dir": string, "call_id": Id, "worker": Id, "task_id": Id, "refs"?: [string]+}`。2 語目に `task_id` を渡したときは、標準入力は `task_id` を持たない（持てば `E_INPUT` の `shape`）。2 語目も標準入力の `task_id` も無ければ `E_INPUT` の `shape` | `{"ok": true, "command": "query", "task_id": Id, "inputs": [{"name": string \| null, "ref": Ref, "path": string, "hash"?: Sha256 \| "unreadable", "spans"?: [Span]} \| {"ref": Ref, "path": string, "entries": [{"name": string \| null, "entry": string}]}]}`。`path` は読む絶対 path（対象のファイルは元のファイル）、`hash` はファイルの資料の固定した指紋、`spans` は読む行の範囲（[担当に渡す資料](artifact-formats.md#claim-の-task)）。`entries` の要素は同じディレクトリの資料を畳んだもので、畳みの規則は[依頼と応答](#依頼と応答)の `query` の項 |
| `submit`（担当） | `{"run_dir": string, "call_id": Id, "worker": Id}` | `{"ok": true, "command": "submit", "results": [{"task_id": Id, "ok": boolean, "problems": [string], "done": boolean, "remaining"?: [string]}], "next"?: {"done": true} \| {"done": false, "return_schemas": {<role>: <JSON Schema>}, "tasks": [<ClaimedTask>]+, "shared_inputs": [...]}}`（`next` は `results` に差し戻し（`done: false`）が無いときだけ持つ。[依頼と応答](#依頼と応答)） |

- `<Request>`・`<Result>` の形は [成果物の形式](artifact-formats.md#依頼request) と [結果](artifact-formats.md#結果result)。
- `<Status>` は [status.json](#statusjson) と同じ形。
- 依頼の不足・不備（SP-001）は誤りではなく、`status.action: "terminal"` の `停止` の結果として返す（終了コード 0）。誤り（[誤りと終了コード](#誤りと終了コード)）は、コマンドの入力そのものが壊れているときだけである。
- `start` の手順は [起動の手順](#起動の手順)、`close` は [受け箱](#受け箱)、`claim`・`query`・`submit` は [依頼と応答](#依頼と応答)、`salvage` は [salvage の手順](#salvage-の手順)。`<ClaimedTask>` の形は [claim の Task](artifact-formats.md#claim-の-task)。
- `wait`: `status.json` の `action` が `terminal` なら、`seq` によらずその `Status` をすぐ返す。そうでなければ、`status.json` の `seq` が入力の `status_seq` より大きくなるか、[生死の判定](#生死の判定)で `run.lock` の保持者が終わったと分かるまで、`WAIT_LIMIT_MS` を上限に `WAIT_POLL_MS` の間隔で待つ。保持者が終わり、`status.json` の `action` が `terminal` でなければ、`E_STALE` を返す。何も書かない。
  - `status.json` が無い、ファイルでない、JSON でない、`Status` の形に合わない場合は、`seq` が増えていないものとして扱う。その間に保持者が終われば `E_STALE` を返し、保持者が生きていれば待ち続ける（上限で `still_waiting`）。理由: `start` が `seq: 0` の `working` を返した直後は、`status.json` がまだ無い。rename で書くので書きかけは見えず、壊れた `status.json` は保持者が次に書くときに置き換わる。
  - `still_waiting` は `liveness: "alive" | "unknown"` を持つ。`unknown` は、保持者の開始時刻を読めず生死を判定できなかったことを表す（[生死の判定](#生死の判定)）。
- 全てのコマンドは、前景の 1 回の呼出しを `CALL_MAX_MS` 以内に終える。待つのは `CALL_MAX_MS` − `CLEANUP_BUDGET_MS` までで、残りを後始末と出力に使う。担当のコマンド（`claim`・`query`・`submit`）が待つのは `WORKER_CALL_MAX_MS` までである。

## 誤りと終了コード

| 終了コード | 意味 | 標準出力 |
|---|---|---|
| 0 | 成功 | 上の表 |
| 1 | 拒否 | `{"ok": false, "command": string, "code": <code>, "reason": string, "detail": object \| null}` |
| 2 | 契約の誤り | `{"ok": false, "code": "E_CONTRACT", "reason": string}` |

| code | 当たるとき | 作用 |
|---|---|---|
| `E_CONTRACT` | 未知のコマンド、引数がコマンドの 1 語でない（`query` の 2 語目の `task_id` を除く）、標準入力が JSON でない | 何も書かない |
| `E_INPUT` | コマンドの入力の JSON が上の表の形に合わない（`run_dir` のキーが無いか文字列でない場合を含む）、又は `run_dir` のディレクトリが無い。`detail` は `{"reason": "shape" \| "run_dir_not_found"}` | 何も書かない |
| `E_BUSY` | `salvage` か、`start` が起動の手順の 5-1 で salvage と同じ規則を当てたときに、`run.lock` の保持者（役 `run-daemon`）か `salvage.mark` の勝者（役 `salvage`）が生きているか、生死を判定できない。`detail` は `{"holder_role": "run-daemon" \| "salvage", "liveness": "alive" \| "unknown", "run_dir": string}` | 何も書かない |
| `E_STALE` | `wait`・`claim`・`query`・`submit` で、`run.lock` の保持者が終わったが、`status.json` が `terminal` でない | 何も書かない（担当のコマンドは、依頼を出す前に判定したときは何も書かず、依頼を出した後に判定したときは依頼のファイルだけが残る） |
| `E_INTERNAL` | CLI の処理が予期しない誤り（捕まえていない例外。I/O の誤りを含む）で続けられない。`detail` は `null`。終了コードは 1 で、標準出力は上の拒否の形の JSON 1 つ | それまでに済ませた作用は取り消さずに残りうる。run の結果は作らない |
| `E_CALL` | `claim`・`query`・`submit` が、呼び出しの照合に落ちた。`detail` は `{"reason": "call_closed" \| "unknown_worker" \| "outside_task" \| "deadline_passed" \| "no_response"}`（[依頼と応答](#依頼と応答)） | run の状態は変えない。依頼のファイルだけが残りうる |
| `E_RESULT_UNREADABLE` | `result.json` が公開されているが、読めないか [結果](artifact-formats.md#結果result)の形に合わない。場面は次の全て: `salvage` の規則 2、`start` の 5-1、`run-daemon` と salvage の結果の公開の負け（`lost_unreadable`）、追補台帳の公開の失敗の後の確かめ、自分の link の後の再読込で中身が違い形に合わない場合（`reread_mismatch`）。`detail` は `{"run_dir": string, "path": string}` | この誤りを返すと決めた後は何も書かない。ただし公開の負け・追補台帳の公開の失敗の後の確かめ・`reread_mismatch` の場面では、それまでに済ませた作用（`salvage.mark`・`salvage-worklog.json`・追補台帳の公開、子の process group の停止、自分の `result.json` の link）は取り消さずに残る。run の結果はそのファイルだけで、別の結果を作らない |

拒否は作用の前に起こる。拒否で run の状態は変わらない。例外は `E_RESULT_UNREADABLE` と `E_INTERNAL` である。`E_RESULT_UNREADABLE` の、公開の負け・追補台帳の公開の失敗の後の確かめ・`reread_mismatch` の場面では、上の表のとおり先に済ませた作用が残る。理由: 結果の公開を試すまで、既にある結果が読めないことは分からない。`E_INTERNAL` は、予期しない誤りがどの作用の後に起きるかを前もって決められないので、それまでの作用が残りうる。終了コードを 0・1・2 の閉じた集合に保つため、捕まえていない例外も 1 つの JSON で返す。

司令塔の対応の正本は SKILL.md である（各 code と出力が JSON でないときは [誤りと止まり方](../SKILL.md#誤りと止まり方)、仮の結果の提示は [結果の提示](../SKILL.md#結果の提示)、timeout の明示は [CLI の呼び方と timeout](../SKILL.md#cli-の呼び方と-timeout)）。

## status.json

`run-daemon` だけが書き、rename で置き換える。client はこれと `run.lock` だけを読む。

```text
Status = {
  "seq": integer ≥ 0,          // run-daemon が書くたびに 1 増える（1 から）。start が自分で作った Status だけ 0
  "run_dir": string | null,    // 絶対パス。start が run の領域の無いまま返す terminal だけ null
  "action": "run_agents" | "working" | "terminal",
  "call": Call | null,         // action が run_agents のときだけ非 null
  "result": ResultRef | Result | null,  // action が terminal のときだけ非 null。下の「terminal の result」
  "daemon": Identity | null    // run.lock の保持者の識別。start が返す terminal（run の領域が無い場合）では null
}
ResultRef = { "ref": "result.json", "path": string }   // path は <run_dir>/result.json の絶対パス
Call = { "call_id": string, "args_path": string, "deadline_wall_ms": integer, "workflow_script": string }
Identity = { "pid": integer, "started_at": string, "nonce": string }
```

- `started_at` は OS が報告する process の開始時刻の文字列で、[生死の判定](#生死の判定)の「開始時刻の読み方」で読む。比べるときも、読んだ値の前後の空白を除いてから比べる。
- `action: "run_agents"`: 司令塔は `args_path` の JSON をそのまま args にして担当を起動し、Workflow の完了か `deadline_wall_ms` の早い方で `close` を 1 回呼ぶ。起動する script と args の正本は SKILL.md の [担当の起動](../SKILL.md#担当の起動) で、司令塔は名前で起動し、名前が見つからず何も起動しなかったときに限り `workflow_script`（CLI が自分の実体の位置から導いた、同じ版の script の絶対パス）を scriptPath にして 1 回起動する。
- `action: "working"`: 司令塔は `wait` を呼ぶ。
- `action: "terminal"`: 司令塔は結果を提示する（[SKILL.md の結果の提示](../SKILL.md#結果の提示)）。保存できたかは結果の `records` が示す。
  - **terminal の `result`**: 結果を `result.json` に公開し、そのファイルのバイト列がその結果だと確かめたとき（公開と再読込の照合に成功した、又は公開に負けて既にある結果を読んで形を確かめた）は、本文の代わりに `ResultRef` を置く。結果の正本は `path` のファイルで、Status は同じ本文を持たない（PR-BPDESIGNEDSKILL-032）。理由: 結果は大きくなり（実測で数 MB）、`wait` の出力をそのまま読む司令塔の文脈に入る。
  - それ以外は `Result` の本文を置く。公開しなかった仮の結果（`provisional: true`。台帳か結果の公開の失敗・秘密値の型・salvage の印を書けない場合・`run_dir: null` の `start` の結果）は、`result.json` が無いか別の結果なので、参照する先が無い。結果の link の後の fsync か再読込が I/O の誤りになった R（[link の後の失敗](#結果と台帳の保存の失敗)）は、ファイルの中身を確かめていないので本文を置く（今の規則どおり R を Status に入れる）。
  - `salvage` と `start` が返す `Status` も同じ規則に従う（salvage の規則 2 で返す `result.json` は参照、規則 3 は `status.json` の `result` をそのまま返す）。

## 起動の手順

`start` は依頼を検査しない。依頼の検査・対象の取得・版の照合と一覧（manifest）の保存は、全て `run-daemon` が同じバイト列で行う。対象の写しは作らない（対象は run の間固定している前提。集約の段で 1 度だけ、元のファイルを読み直した指紋と、担当の最初の `query` の時点の指紋を受付の指紋と照らし、違えば停止の理由 `対象の変化` を足す。[architecture.md「対象の固定」](architecture.md#対象の固定)）。理由: 照合したバイト列と一覧の指紋を同じ process が同じ読み込みで扱えば、受付の中で内容が変わる余地が無い。また、受付で止めた run の記録も、`run-daemon` が lock の下で保存できる。

1. **入力の形**: 標準入力が `{"request": <JSON の値>}` の形か（`request` があるか）だけを見る。無ければ `E_INPUT`。`request` の中身は見ない。
2. **保存先の能力の確認**: その前に、実行体を `--version` で起動して版を確かめる。合わなければ（見つからない・版が違う・時間切れ・異常終了）、保存先に触れず、run の領域を作らず `run-daemon` を起動せずに、受付の段の `停止` の結果（停止の理由 `起動の失敗`、`detail` に理由と install のコマンド）を `action: "terminal"` で返す（[実行体](#実行体)）。版が合えば、 保存先の root（`<workspace>/.formal-method/runs/`）に一時のディレクトリ（名前は `.probe-<nonce>/`。`.tmp-*` とは別の形）を作り、ファイルの書込み・fsync・ディレクトリの fsync を試し、作ったものを消す。
   - できなければ、`run-daemon` を起動せずに、受付の段の `停止` の結果を返す（`run_dir: null`、`seq: 0`、`daemon: null`）。停止の理由は `保存の失敗`。`records.saved` は空、`records.unsaved` に結果のファイル自身を含む全ての記録と理由を載せる（AC-13）。
3. **起動**: `run_id`（UTC の時刻と乱数）と nonce を作る。`.tmp-<run_id>-<nonce>/` を作り、`request` を `request.input.json` に書いて fsync する。書く直前に[秘密値の走査](#run-の領域の配置)の型で走査し、見つかれば書かずに一時の領域を消し、`run-daemon` を起動せずに受付の段の `停止` の結果を返す（`run_dir: null`、`seq: 0`、停止の理由は `保存の失敗`、`records.unsaved` に依頼と全ての記録）。`request.input.json` の書込みか fsync が I/O の誤りで失敗したときも同じく、一時の領域を消し、`run-daemon` を起動せずに同じ形の受付の段の `停止` の結果を返す（停止の理由は `保存の失敗`）。`run-daemon` を detach（新しい session と process group）で、標準入出力を繋がずに起動し、引数に `run_id`・nonce・一時の領域の path を渡す（[呼び方と入力の口](#呼び方と入力の口)）。起動した process の pid と開始時刻を控え、その終了を親として観測する。
4. **`run-daemon` の作成**: `run-daemon` は一時の領域に `run.lock` を排他作成し、`<run_id>/` へ rename する。その後に最初の `status.json`（`seq: 1`）を書く。依頼の検査（[依頼](artifact-formats.md#依頼request)）はその後に行い、受け付けない依頼なら受付の段の `停止` の結果を、通常の保存（[結果と台帳の保存の失敗](#結果と台帳の保存の失敗)）で保存して返す。
5. **待つ**: `start` は `START_WAIT_MS` を上限に、次を順に評価する。
   1. 起動そのものに失敗したか、起動した process が終わったと観測した。
      - `<run_id>/` があれば、[salvage の手順](#salvage-の手順)と同じ規則で結果を作って返す。規則が `E_BUSY` になれば、`start` は `E_BUSY`（`detail.run_dir` 付き）を返す（終了コード 1）。
      - 無ければ、受付の段の `停止` の結果を返す（`run_dir: null`、`seq: 0`、`daemon: null`）。停止の理由は `起動の失敗`。`records.unsaved` に全ての記録を載せる。
   2. `<run_id>/` と `status.json` が現れたら、その `Status` を返す。
   3. `START_WAIT_MS` に達したとき:
      - `<run_id>/run.lock` があれば、`{"seq": 0, "action": "working", "run_dir": ..., "call": null, "result": null, "daemon": <run.lock の識別>}` を返す。司令塔は `wait`（`status_seq: 0`）に進む。
      - 無ければ、控えた識別と一致する process の group を止め（SIGKILL）、終了を `START_STOP_WAIT_MS` まで待ってから 1 を評価し直す。その間に終了を観測できなければ、終わったものとして 1 を評価し直す。ただし一時の領域は消さず（終了を観測していないので、6 の規則による）、返す結果の `unverified[]` に一時の領域の path と理由「run-daemon を止めたが終了を観測できなかった」を載せる。理由: SIGKILL は拒めないので process は終わるが、終了の観測を待ち続けると、前景の呼出しが `CALL_MAX_MS` を越える。
6. **残った一時の領域**: `start` は、自分が起動して終了を観測した process と、起動そのもの（spawn）に失敗した process の `.tmp-<run_id>-<nonce>/` だけを消す。他の `.tmp-*` は消さない。消せなければ、返す結果の `unverified[]` に path と理由を載せる。

`run-daemon` を起動しないで `start` が返す結果（2 の版の検査と保存先の確認、5-1 の後半）は、保存しない。理由: 保存先に書けないか、run の領域（lock を持つ者の領域）が無いので、書く者がいない。構造の契約「`result.json` を書くのは `run-daemon` だけ」はそのまま成り立つ。

不変: `start` が `seq: 0` の `working` を返すとき、`<run_id>/run.lock` は必ずある。`start` が返す `Status` は 1 つで、`terminal` を返した run について、別の結果が後から公開されることはない。

## 受け箱

- `close` は、入力を `inbox/.tmp-<nonce>` に書いて fsync し、`inbox/<call_id>.json` へ link で公開し、一時ファイルを消す。
  - link が既にあれば、何も変えずに `outcome: "duplicate"` を返す。
  - `run_dir` に `status.json` が無いか、`call_id` が `status.json` の開いている呼び出しと違っても、公開はする。`run-daemon` が読むかは `run-daemon` が決める。
- 受け箱の中身は `{"call_id": string, "workflow_output_path": string}` 又は `{"call_id": string, "timed_out": true}`。
- `run-daemon` は、開いている呼び出しの受け箱だけを読む。受け箱が現れるか、`deadline_wall_ms` に達したら、その時点で届いている依頼を処理してから呼び出しを閉じる。
  - 受け箱が上の形で、`workflow_output_path` のファイルが [Workflow の返り値](artifact-formats.md#workflow-の返り値) の形（ホストの完了通知の包み `{summary, agentCount, logs, result}` は外す）なら、起動の記録（`agents`）と `tokens` を記録する。
  - 受け箱を読めない、形に合わない、`call_id` が違う、`timed_out: true`、返り値のファイルを読めないか形に合わない、又は期限で閉じた場合は、起動の記録と `tokens` を記録せず、その旨を段の作業記録の `unconfirmed` に書く。
  - どの場合も、`submit` で受理した担当はそのまま使う。受け箱は受理を変えない。理由: 担当の成果物は `submit` ごとに照合して受理を決めている。返り値の形で受理を覆すと、期限内に照合を通った成果物を、ホストの通知の形だけで失う。
- 閉じた呼び出しの担当のうち受理していないものは、[担当の返り値](artifact-formats.md#担当の返り値)の「成功に数えない」場合として扱う。ただし束の worker では、取ったまま 1 度も照合していない task を、次の 2 つの場合に `担当の失敗` にせず手放す（次の呼び出しで出し直す）。その呼び出しで 1 回以上 `submit` した worker の取り残し（このとき次の束の上限を `UNIT_MAX_BYTES` に戻す）、と、2 件以上の束を 1 件も出さなかった worker の束（このとき次の束の上限をその束の量の半分にする）。1 件だけの束を出さなかったときは `担当の失敗` にする（次の束の上限はそのまま）。依存つきの task のうち、まだ作っていないものは `担当の失敗` にし、`detail` の原因は、依存する task が呼び出しの間に閉じなかったなら「依存する担当が閉じる前に呼び出しが閉じた」、閉じたなら「依存する担当が閉じた時点で呼び出しの期限を過ぎていた」とする（依存する task が閉じた `submit` の `next` は、期限の前なら依存つきの task を作って返すので、作らないまま閉じるのは期限の後だけである）。受理した後に attempt の領域が書き換わった task は、閉じた時点で結果を渡していても受理を取り消す（[architecture.md「担当の起動」](architecture.md#担当の起動)）。task ごとに停止の理由 `担当の失敗` を、その task の `context.stage` を段として記録し、`detail` に `call_id`・`task_id`・原因（取らなかった・取ったまま出さなかった・照合に落ちたまま閉じた・受理の後に書き換わった）を書く。作業記録は、その段の `worklogs/cli-<context.stage>.json` の `failures` に同じ文を 1 件ずつ書く。
  - 理由: 停止の報告の段が、失敗した処理の段と一致する（AC-19）。
- 1 つの呼び出しに受け箱は 1 つだけで、作り直しは受け付けない。

## 依頼と応答

担当のコマンド `claim`・`query`・`submit` の手順。client は lock を取らず、台帳（`ledger.json`）・`status.json` を書かない。

- client は、まず `run.lock` の保持者の生死と `status.json` を読む。保持者が終わり `status.json` が `terminal` でなければ `E_STALE` を返す。`status.json` が `run_agents` で `call.call_id` が入力の `call_id` でなければ、`E_CALL`（`call_closed`）を返す。どちらも何も書かない。
- 次に、依頼 `{"req_id", "command", "worker", ...}` を `requests/<call_id>/.tmp-<nonce>` に書いて fsync し、`requests/<call_id>/<req_id>.json` へ link で公開する。`req_id` は、ミリ秒の時刻（15 桁に 0 で詰める）と乱数を `-` でつないだもので、名前の順が届いた順になる。
- client は `responses/<call_id>/<req_id>.json` を待ち、現れたらその中身を出力にする。待つ上限は `WORKER_CALL_MAX_MS` で、上限に当たれば `E_CALL`（`no_response`。同じ命令を流し直してよい）を返す。待つ間に保持者が終わったら `E_STALE`、呼び出しが閉じたら `E_CALL`（`call_closed`）を返す（その前に応答をもう 1 度読む）。
- `run-daemon` は、呼び出しが開いている間、依頼を名前の順に 1 つずつ処理し、応答を `guardedWrite`（`salvage.mark` があれば書かない）で rename して書く。処理した依頼を 2 度処理しない。
- 閉じた呼び出しの `requests/<call_id>/`・`responses/<call_id>/` は、`run-daemon` が次の呼び出しを開くときか集約の段の初めに消す（`removeClosedCall`）。閉じた直後には消さない。理由: 閉じる前の最後の処理で書いた応答を、client は閉じたと知る前にもう 1 度読む（上の項目）。これは読み直せる見込みを残すだけで、読み直しを保証しない（次の呼び出しがすぐ開けば、client が読み直す前に消えうる）。消えた後に応答を読みに来た client は `E_CALL`（`call_closed`）を受ける。呼び出しは閉じているので担当がすることは変わらず、受理した提出は台帳と attempt の領域にあるので、応答が消えても記録は失われない。salvage も再開も依頼と応答を読まない（[salvage の手順](#salvage-の手順)。止まった run は続けない）。閉じた後に client が出した依頼のファイルは残りうる。
  - 依頼の `worker` が開いている呼び出しの `workers` に無ければ `E_CALL`（`unknown_worker`）。
  - `claim`: その worker の出し終えていない task を全て `tasks` で返す。出し終えていない task が無ければ、次に出せる task を作って返す（依存する task が閉じた後の task、束の worker なら次の束）。出せる task も無ければ `done: true`。期限の後は `E_CALL`（`deadline_passed`）。中断の理由があれば新しい task を作らない。担当が `claim` を流すのは、最初と、応答を失ったときの取り直しだけである（次の task は `submit` の `next` で受け取る）。
    - 応答の最上位に、worker で 1 つの値を 1 度だけ置く。task はこれらを持たない（[claim の Task](artifact-formats.md#claim-の-task)）。
      - `query_cmd`: その worker の `query` を流す Bash の命令（本物の CLI の絶対 path。標準入力は `{run_dir, call_id, worker}`）。担当は `<query_cmd> <task_id>` で流す。
      - `submit_cmd`: その worker の `submit` を流す Bash の命令。
      - `scratch_dir`: その worker の作業用の領域 `<run_dir>/attempts/<call_id>-<worker>/` の絶対 path。呼び出しを開く時点で、全ての worker の分を作ってある。作れなければ、attempt の領域を作れないときと同じく、呼び出しを開かずに停止の理由 `保存の失敗` で run を止め、担当を出さない（`claim` は無い `scratch_dir` を返さない）。担当は成果物でない生成物（途中の抜き出しなど）をここに書く（[agent-obligations.md](agent-obligations.md#書く場所と返し方)）。task の attempt の領域ではないので、ここに書いても受理を取り消さず、ここを `Ref` にした成果物は attempt の領域の外として成功に数えない。台帳に登録しない。
      - `document_rules`: 適用する文書の一般規約の `{ref, version}`（`ref` は run の領域からの相対 path の `document-rules/<指紋>.md`、`version` はその指紋。写しを保存できなかったときは適用した版）。担当は規約の本文を task の `instructions` の 4 つ目のファイルで読み、作業記録の `document_rules` は `submit` の照合で CLI が補う。
      - `return_schemas`: `tasks` の役ごとの返り値の形（`AuthorReturn`・`ReviewReturn`・`CauseReturn` のどれか）。担当は task の `role` で引く。理由: 同じ役の task を何件も返すと、同じ形が task の数だけ並ぶ。
    - worker への task の結び方（1 体 1 task・依存つき・詰め合わせ・束）は [architecture.md「担当の起動」](architecture.md#担当の起動) が正本である。
    - 束の worker（原因の分類役）: 残りの task を並びの順に、取る task の資料の和集合のバイト数（共有の資料は 1 度だけ数える）が束の上限に収まる所まで取る（next-fit。1 件で超える task は単独）。上限の初めは `UNIT_MAX_BYTES`。半分にする量も、取ったまま出さなかった束の資料の和集合で数える。
    - 応答の `shared_inputs` は、その応答の 2 つ以上の task の `input_refs` に同じ ref がある資料の `[{ref, path, tasks: [{task_id, spans?}]}]` で、1 つの ref を 1 度だけ挙げる。`tasks` は共有する task ごとの範囲で、和に畳まない（担当は task ごとにその task の範囲だけで判断する。[agent-obligations.md](agent-obligations.md#受け取るもの)）。指紋は持たない（指紋は task ごとの `query` で固定する）。
  - `query`: その worker が取った task の `task_id` で、`refs` が無ければ task の全ての `input_refs` を、あれば `refs` の資料（`.` と `..` を畳んだ後で、`input_refs` の ref と同じか、ディレクトリの ref の下）を返す。返す `ref` は畳んだもの。畳んだ後に run の領域の外を指す ref と絶対の path は担当の外とする。応答の `inputs` の要素は `{name, ref, path, hash?, spans?}` で、ファイルの資料は固定した指紋 `hash`（`materials` のその ref の値）を持ち、ディレクトリの資料は持たない。`refs` が無い応答では、run の領域の中の同じディレクトリの資料（範囲を持たない。対象のファイル、run の領域の根のファイル、`attempts/` の下の資料は除く）が 2 つ以上続けば、`{ref: "<ディレクトリ>/", path: "<その絶対 path>/", entries: [{name, entry}]}` の 1 つに畳む（`entry` はディレクトリの中の名前で、資料がディレクトリなら末尾に `/` を付ける。資料の ref は `<ref><entry>`。順に戻すと `input_refs` の並び）。理由: 資料ごとに同じ絶対 path の頭が並び、応答が資料の数に比例して大きくなる。`attempts/` の下の資料を除く理由: `attempts/<task_id>/` には作成役の作業記録と返り値もあり、畳むと独立検証者に attempt のディレクトリを渡すことになる。外れた task・資料は `E_CALL`（`outside_task`）。最初の `query` の時点で、task の `input_refs` の指紋（[ディレクトリの ref の指紋](artifact-formats.md#claim-の-task)）を固定し、渡した資料（`materials`）とする。そのうち対象のファイルの指紋は、集約の段で受付の指紋と照らす（違えば `対象の変化`。[architecture.md「対象の固定」](architecture.md#対象の固定)）。
    - 畳んだ `entries` は資料ごとの `hash` を返さない（ファイルの資料の `hash` は畳まない要素だけが持つ）。理由: 担当は指紋を使わず（作業記録の指紋は `submit` の照合で CLI が `materials` から補う）、`entries` に指紋を足すと、畳んで小さくした応答が再び資料の数に比例して大きくなる。ファイルごとの指紋の正本は `materials` と台帳の `input_refs` で、`hash` を返す要素でも同じ値である。
  - `submit`: その worker が取った出し終えていない task のうち、`result_path` の返り値があり、前の照合から attempt の領域が変わったものを照合する（無ければ出し終えていない全ての task を照合する）。照合の前に、返り値の `worklog_ref` の作業記録の省いた指紋と `document_rules`、抽出役なら inventory の省いた `quote_hash` を補い、そのファイルを書き直す（[作業記録](artifact-formats.md#作業記録)。指紋を補うのは、その task の `materials` にある ref と範囲だけ。提出の指紋は補った後の attempt の領域で取る）。照合は [担当の返り値](artifact-formats.md#担当の返り値)の「成功に数えない」場合と、作業記録に書いた指紋か `document_rules` が CLI の値と違う場合、作業記録の `inputs` が `materials` に無い ref か範囲を持つ場合（どちらも作業記録の欠陥。形の違いと同じく差し戻す）と、作成役なら段の照合。照合した task ごとに `{task_id, ok, problems, done}` を返す。出し終えていない task が無ければ、取った全ての task の結果を返す。
    - 返り値の形が合わなければ `ok: false` と原因を返す。`cannot_proceed` か、その task の提出が `REVISE_ROUNDS_MAX` + 1 回に達したら、その task を失敗として閉じる（`done: true`）。提出の回数は task ごとに数える。
    - 作成役の段の照合に欠陥があり、提出が `REVISE_ROUNDS_MAX` + 1 回に達しておらず、欠陥が前の提出より減っていれば、`ok: false` と欠陥を返し（`done: false`）、欠陥を台帳（`ledger.json`）の `revisions` に記録する（[記録台帳](artifact-formats.md#記録台帳)。応答の `problems` と同じ中身で、応答は呼び出しを閉じた後に消すので、台帳が正本）。台帳に入れる前に欠陥ごとに[秘密値の走査](#run-の領域の配置)の型で走査し、当たった欠陥の `key`・`text` だけを「（伏せた: 秘密値の型 <型> に当たった）」に置く（値も行の番号も残さない）。理由: 1 つの欠陥の文のために段の台帳の全体を書けなくしない。同じ担当が直して同じ `submit` を流し直す。
    - それ以外は受理する（`ok: true`、`done: true`。残った欠陥は `remaining`）。受理した後の `submit` は同じ結果を返す。
    - 流し直し: その worker の前の `submit` の応答を担当が見ていない（依頼の `req_id` の時刻から `WORKER_CALL_MAX_MS` − 1000 ms 以上の後に書いたか、書けなかった）とき、取った全ての task の attempt の領域が前の `submit` の後から変わっていなければ、照合せず前の応答をそのまま返す。提出の回数は増えない。期限の後でも返す。前の応答を返した後も、その流し直しの依頼の時刻で見たかを決め直す。見ていない印は、書けなかった応答がその submit の応答のときだけ付け、拒否の応答を書けなかったときは付けない。前の応答を見た後の同じ提出は、新しい提出として照合する。理由は [architecture.md「担当の起動」](architecture.md#担当の起動)。
    - 期限の後は `E_CALL`（`deadline_passed`）。閉じた後は応答を書かないので、client が `E_CALL`（`call_closed`）を返す。
    - `next`: 照合した応答の `results` に差し戻し（`done: false`）が無ければ、応答は `next` を持つ。中身は、その時点で同じ worker が `claim` を流したときの応答の `done`・`tasks`・`shared_inputs` と同じで、`return_schemas` は `next` の `tasks` の役ごとに 1 つ持つ（`query_cmd`・`submit_cmd`・`scratch_dir`・`document_rules` は持たない。`claim` の値のまま）。出せる task が無ければ `{"done": true}` だけ。期限は `next` を作る直前に求め直し、照合の間に期限を過ぎたら新しい task を作らない。期限の後で `claim` の規則が `deadline_passed` で拒む場合も、`next` は `{"done": true}` とする（期限の後に出せる task は無い）。依存つきの task（計画）と束の次の束は、`claim` と同じ規則で、前の task が閉じた後の `next` に出る。`next` で返した task は、`claim` で返した task と同じく取った task として扱う。受理した後の `submit`（照合せず、取った全ての task の結果を返す応答）も、同じ規則で `next` を持つ。期限の後に届いたこの `submit` も結果を返し、`next` は `{"done": true}` になる。差し戻しを含む応答・拒否の応答は `next` を持たない。流し直しに前の応答を返すときは、前の応答の `next` をそのまま返す。
    - 担当は `next` の `tasks` を続けて果たし、`next` が `done: true` なら終える。終わりの `claim` は要らない。理由: 最後の `submit` の後に `done` を確かめるためだけの `claim` が、worker ごとに 1 往復増える。
- 役の入口: `run-daemon` は呼び出しを開くたびに `<run_id>/formal-method-cli.mjs` を書き直す。中身は本物の CLI（`scripts/formal-method-cli.mjs`）を絶対パスの URL で import する 1 行だけで、台帳に登録しない。理由: Workflow の args は `{state, callId, stage, workers}` だけで CLI の置き場を運べないので、担当は run の領域の下のこの名前で最初の `claim` を流す。

## 生死の判定

ある識別（`Identity`）の生死は、次の順で決める。

1. `kill(pid, 0)` が「その process は無い」（ESRCH）を返せば、**死んでいる**（確定）。
2. 開始時刻（下の「開始時刻の読み方」）が読めて、`started_at` と違えば、**死んでいる**（pid の再利用）。
3. 値が読めて `started_at` と一致すれば、**生きている**。
4. `ps` を実行できないか `ps -o lstart=` の値を読めなければ、**判定できない**（`liveness: "unknown"`）。生きている側として扱い、何も書かない。

開始時刻の読み方（識別を書く側と比べる側で同じ）:

- `LC_ALL=C ps -o lstart= -p <pid>` を実行し、前後の空白を除いた値を読む。読めなければ開始時刻は読めない（上の 4）。
- 読めたとき、`/proc/<pid>/stat` の 22 番目の欄（starttime。boot からの clock tick）と `/proc/sys/kernel/random/boot_id` を読めれば、`proc:<boot_id>:<starttime>` を開始時刻とする。2 番目の欄（comm）は空白や括弧を含みうるので、最後の `)` の後から欄を数える。
- `/proc` を読めなければ、`ps -o lstart=` の値を開始時刻とする。
- 理由: procps の `lstart` は boot の時刻（btime）と starttime から求める。btime が跳ぶ環境（WSL2 で、数秒のうちに数秒跳ぶことを実測した。Issue #264）では、同じ process の `lstart` が変わり、生きている保持者を pid の再利用と誤って `E_STALE` を返す。starttime の tick は btime に依らず、boot_id で再起動の前の記録と区別する。

- pid だけでは判定しない（pid の再利用で、終わった process を生きていると誤るため）。
- 判定できない状態が続く場合の終わり方は、司令塔の `LIVENESS_UNKNOWN_MAX` による（[SKILL.md の誤りと止まり方](../SKILL.md#誤りと止まり方)）。
- client（`wait`・`salvage`）が判定に読むのは `run.lock`（保持者の識別）と `status.json` だけである。`salvage` は加えて `salvage.mark`（勝者の識別）を読む。

## salvage の手順

`salvage` は lock を取らず、`status.json`・`ledger.json` を書かない。上から順に評価する。

1. `run.lock` の保持者が生きていれば、`E_BUSY`（`holder_role: "run-daemon"`）を返す。
2. `result.json` があり、再読込して [結果](artifact-formats.md#結果result) の形に合えば、その結果を返す（`Status` の `result` は `result.json` の参照。[status.json](#statusjson)）。あるのに読めないか形に合わなければ、`E_RESULT_UNREADABLE` を返す（別の結果を作らない）。台帳は判定に使わない。理由: `run-daemon` が結果を公開した直後、`status.json` を書く前に落ちても、公開済みの結果を見落とさない。
3. `status.json` の `action` が `terminal` なら、その `result` を返す（結果を公開できなかった `run-daemon` の結果を、別の結果で置き換えないため）。`status.json` が無い、ファイルでない、JSON でない、`Status` の形に合わない場合は、この規則に当たらないものとして 4 に進む。
4. 自分の識別を `salvage.mark.tmp-<nonce>` に書いて fsync し、`salvage.mark` へ link で公開する。
   - 公開に失敗したら（既にある）、`salvage.mark` の勝者の識別の生死を見る。生きていれば `E_BUSY`（`holder_role: "salvage"`）を返す。死んでいれば 5 に進む。
   - 一時ファイルを I/O の誤りで書けないか、link が「既にある」以外の誤りで失敗したら、5 の 1・2 で結果を作り、それを状態 `停止`・`provisional: true` の R' として公開せずに標準出力で返す。停止の理由に `処理の中断` と `保存の失敗`（段は `集約`）を入れ、`records.unsaved` に作業記録・追補台帳・結果と理由を載せる。
     - 理由: この R' は保存済みの範囲だけから決定的に作るので、この経路の salvage が何度呼ばれても同じ内容になる。あとで領域が書けるようになり、別の salvage が `result.json` を公開したら、それが正の結果になる（仮の結果の規則）。
     - 退けた案: 誤りとして返す。保存先に書けないときも停止の結果を返す SP-014・AC-13 に合わない。
5. 結果を作って公開する。
   1. `children/` の記録のうち、pid と開始時刻が一致して生きている process group を止める。
   2. rename まで終えた記録（rename を終えた台帳 `ledger.json` の `entries` が数える範囲で、再読込の指紋が一致するもの）だけから、状態 `停止` の結果を作る。停止の理由は `処理の中断`、`stop_report.stage` は台帳の `stage_confirmed`（最後に確定した段）。台帳が無いか読めなければ、保存済みの範囲は空で、段は `受付` とする。
      - 結果には、時刻・pid・nonce など、作った者や作った時で変わる値を入れない。キーの順は辞書順に固定する。そのため、勝者でも、勝者が死んだ後に続けた salvage でも、同じ入力から同じ内容の結果ができる。
      - `performance` の salvage の所要時間と run 全体の所要時間は `取得できず` とし、理由を「salvage の結果は作った者と時刻によらない内容にするため、時刻を記録しない」とする。
      - 台帳 `ledger.json` が読めて形に合えば、`records.ledger_refs` を `["ledger.json", "salvage-ledger.json"]` とし、`records.saved` に `{kind: "ledger", ref: "ledger.json", hash}`（salvage が読んだ時点の指紋）を入れる。無いか形に合わなければ `["salvage-ledger.json"]` だけとする。理由: 作成役の出し直しに返した欠陥（`revisions`）と適用した文書規約はその台帳にしか無いので、salvage の結果から辿れないと SP-014 の記録への参照が欠ける。公開しない R'（4 の I/O の誤りと秘密値の走査）でも同じく辿れるようにする。
        - 既知の限界: この指紋は、生死の誤判定（`Lock.tla` の `Misjudge`）の下で実物と食い違いうる。生きている `run-daemon` が `salvage.mark` の確認を通った後に salvage が印を置いて指紋を取り、その後に `run-daemon` が `ledger.json` を rename で置き換えると、公開された結果の `records.saved` の指紋は置き換える前の台帳を指したままになる（`run-daemon` の結果の公開は `lost`）。salvage は公開の後に `ledger.json` を読み直さない。形式モデルの `LSav` は台帳の有無だけを見て中身の一致を見ないので、この窓は形式検証の外である（[設計の未検証と限界](architecture.md#未検証と限界)）。
   3. 作業記録 `salvage-worklog.json` と追補台帳 `salvage-ledger.json` を同じく決定的に作り、[公開の手順](#結果と台帳の保存の失敗)で公開する。
      - **秘密値の走査**: 公開の前に、作業記録・追補台帳・結果の 3 つを[秘密値の走査](#run-の領域の配置)の型で走査する。どれか 1 つに当たれば、3 つとも公開せず（3 と 4 を行わない）、次の R' を標準出力で返す。
        - `status: "停止"`・`provisional: true`。`stop_report.reasons` は、`処理の中断`（2 のとおり）の後に `保存の失敗`（段 `集約`）と `記録の未保存`（段 `集約`）。
        - 中身を持たない: `properties`・`checks`・`models`・`counterexamples`・`causes`・`questions` は `[]`、`confirmations` は両方 `[]`、`decomposition` は分割しなかったときの形、`unverified` は `[{item: "結果の内容", reason}]`、`verified_scope` と `performance` は値を持たない形で理由を持つ。
        - `records.unsaved` に `salvage_worklog`（`salvage-worklog.json`）・`salvage_ledger`（`salvage-ledger.json`）・`result`（`result.json`）と理由。他の記録は、保存済み（指紋が非 null）のものを `saved` に、他を `unsaved` に載せる。ただし、その一覧の `ref` にも型が当たるなら、`saved` は空、`unsaved` は上の 3 つだけにする。
        - 理由: 3 つは互いを参照する（台帳は結果の指紋を、結果は台帳と作業記録の参照を持つ）ので、一部だけを公開すると参照の先が欠ける。中身を持つ R' を返すと、秘密値が標準出力に出る。値は診断にも残さない（上の一般の規則）。`run-daemon` の集約が秘密値で結果を書かないときも、同じ形の R' を `status.json` で返す。
   4. 結果を **`result.json`** に、同じ手順で公開する（`run-daemon` と同じ名前）。既にあれば、既にある結果を読んで返す。
- `run-daemon` は、`status.json`・`result.json`・`ledger.json` を書く直前に毎回 `salvage.mark` を確かめ、あれば何も書かずに終わる。この確認は、生死の判定が誤ったときの作業の重なりを減らすためのもので、結果の一意は次の節の「1 つの名前への公開」で守る。

## 結果と台帳の保存の失敗

**結果は 1 つの名前 `result.json` にだけ公開する**（`run-daemon` も salvage も）。link の排他で勝者が決まるので、生死の判定が誤っても、公開される結果は 1 つである。

- 理由: 前の稿は、`run-daemon` の `result.json` と salvage の `salvage-result.json` の 2 つの名前に公開し、「`salvage.mark` を確かめてから書く」で重ならないようにしていた。生死を誤判定すると、印の確認と書込みの間の隙間で両方が公開され、結果が 2 つになる（形式検証の `lock-mut-two_names` が、2 つの名前に公開する変異を不変 `OneResultPublished` の反例で拒む）。1 つの名前への link なら、確認と書込みが 1 つの不可分な操作になる。
- 退けた案: 印の確認を lock で守る。salvage は lock を取らない（保持者が死んでいれば lock は解けず、取れない）ので、守れない。

**公開の手順**（この文書で「公開する」は全てこの手順。`salvage.mark`・受け箱を除く）: 一時ファイルに書いて fsync し、最終の名前へ link で公開し、ディレクトリを fsync し、再読込して指紋を照合する。照合に通って初めて保存できたとする。
- 例外は `run-daemon` の台帳 `ledger.json` で、link でなく rename で置き換える（他の手順は同じ）。`run-daemon` は段の確定ごとに同じファイルを書き直し、集約で結果の指紋を足して最後に書く。書く関数は `scripts/lib/publish.mjs` の `writeLedger` の 1 つだけで、段ごとの書込みと集約の公開はどちらもそれを呼ぶ（[構造の契約](#構造の契約)）。理由: 台帳は run に 1 つで、写しを持たない（PR-BPDESIGNEDSKILL-032）。書くのは lock を持つ `run-daemon` だけなので、rename の置き換えで別の者の台帳を消すことは無い。
- 結果（`result.json`）だけは、link に成功した後は取り消せない（`FsBoundary` に最終の名前を消す操作は無く、構造の契約も消すことを許さない）。そのため link の後の失敗は、下の **link の後の失敗** で扱う。
- link が「既にある」で失敗したら、既にあるファイルを再読込する。
  - 追補台帳・作業記録: 指紋が公開しようとした内容と同じなら成功とみなす（決定的に作った salvage の記録を 2 つの salvage が公開した場合）。違えば、その公開は失敗とする。
  - 結果（`result.json`）: 中身によらず**負け**とする。負けた側は自分の結果を捨て、既にある結果を読んで返す（`run-daemon` は `status.json` の `terminal` にそれを入れる）。既にある結果を読めないか形に合わなければ、新しい結果を作らずに `E_RESULT_UNREADABLE` を返す（`run-daemon` は `status.json` を書かずに終わる）。
- `salvage.mark` と受け箱は、既にあれば常に失敗とする（勝者と受け箱は 1 つだけ）。

**link の後の失敗**（結果。依頼者の決定: 残った `result.json` を正の結果とし、結果を常に 1 つにする。salvage の規則 2 と揃える）
- ディレクトリの fsync か再読込が I/O の誤りで失敗した: 残った R を正の結果とする。R は作り直さず、中身も変えない。`run-daemon` は R の本文を `status.json` の `terminal` に入れ、salvage は R の本文を標準出力で返す（ファイルの中身を確かめていないので参照にしない。[status.json](#statusjson)）。
- 再読込に成功したが、指紋が R と違う（corrupt）: 負けと同じに扱う。読んだ中身が [結果](artifact-formats.md#結果result) の形に合えばそれを返し、合わなければ `E_RESULT_UNREADABLE`（`run-daemon` は `status.json` を書かずに終わる）。理由: その名前にあるバイト列は R でなく、R を保存できたとは示せない（SP-014）。名前にあるファイルだけを結果とすれば、salvage の規則 2 と同じ結果になる。
- 失敗した fsync・再読込は、記録（結果・台帳・作業記録）に残さない。理由: 台帳と作業記録は結果より前に公開済みで、R も link 済みなので、書き足すと台帳の指紋か R の中身が変わり、結果が 2 つになる。失敗は `publishResult` の返り値の `fault` だけに現れる。この限界（R の `records.saved` が、fsync か再読込を終えていない `result.json` を含むこと）は、依頼者の決定として受け入れる。

**台帳**: 台帳は結果より先に公開する。`run-daemon` は `ledger.json`（段ごとに書いた同じファイルを rename で置き換える）、salvage は `salvage-ledger.json`（link）。どちらも「登録した結果の指紋」を持つが、それは結果のファイルが保存されたことを示さない。`result.json` に負けた側の台帳は、公開されない結果の指紋を持ったまま残る。今の結果を登録した台帳は、`result.json` の `records.ledger_refs` が示す。
- salvage の追補台帳の公開が「既にあって指紋が違う」で失敗したら、`result.json` を確かめ、あって形に合えばそれを返す。あるのに読めないか形に合わなければ `lost_unreadable`（`E_RESULT_UNREADABLE`）とする。無ければ下の表の「台帳が失敗」の行のとおりに扱う。

**結果の中の参照**: 結果は、自分自身のファイルと台帳を `records.saved` か `records.unsaved` に参照（path）だけで持ち、指紋を持たない。他の記録は参照と指紋を持つ。

**状態を決める順序**（SP-015 の「記録を全て保存した」）:
1. 集約の段は、台帳と結果の公開が成功すると仮定して、完了の条件を評価し、結果 R を作る。
2. 台帳を公開し、次に R を `result.json` に公開する。
3. どちらかに失敗したら（負けと、結果の link の後の失敗を除く）、R を捨てる。下の表の `records` で、状態を `停止`、`provisional: true`、停止の理由に `保存の失敗`（段は `集約`）と `記録の未保存` を入れた結果 R' を作り直す。R' は公開しない（公開できなかったので）。`run-daemon` は R' を `status.json` の `terminal` で返し、salvage は標準出力で返す。
- そのため、`status.json` の `terminal` に `完了` が出る（又は `result.json` を参照する）のは、R の `result.json` への link に成功したときだけである。

| 台帳の公開 | 結果の公開 | `result.json` | 返す結果 |
|---|---|---|---|
| 成功 | 成功 | R を公開 | R（`saved` に台帳と結果の参照） |
| 成功・失敗 | 負け | 既にある結果 | 既にある結果 |
| 成功 | link の前で失敗（一時ファイルの書込み・link の `EEXIST` 以外の誤り） | 無い | R'（`停止`。`saved` に台帳の参照、`unsaved` に結果と理由） |
| 成功 | link の後で fsync か再読込が I/O の誤り | R が残る | R |
| 成功 | link の後の再読込で指紋が違う | 違う中身が残る | 負けと同じ（形に合えばその中身、合わなければ `E_RESULT_UNREADABLE`） |
| 失敗 | 試さない | 無い | R'（`停止`。`unsaved` に台帳と結果と理由） |

- 「台帳の公開が失敗」の行では、結果の公開を試さない。ただし salvage の追補台帳が「既にあって指紋が違う」で失敗した場合は、上のとおり先に `result.json` を確かめる。

**`status.json` は記録に数えない**。`status.json` は `run-daemon` から client への受け渡しの口で、`records`・台帳・`RecordKind` に入らない。書けなければ、`run-daemon` はそれ以上何も書かずに終わる。client の `wait` が `E_STALE` を観測し、salvage が規則 2（`result.json` があればそれ）か規則 5 で結果を返す。

**仮の結果と正の結果**（依頼者の決定）: 公開されずに返った R'（`provisional: true`）は、記録を保存できなかった仮の結果である（[成果物の形式](artifact-formats.md#結果result)）。あとで同じ run の `result.json` が公開されたら（別の salvage が保存に成功した場合など）、それが run の結果で、仮の結果はそれに置き換えられる。公開される `result.json` は常に 1 つである。仮の結果を受け取った者は、`<run_dir>/result.json` を読めば正の結果を得られる。

## run の領域の配置

保存先の root は `<workspace>/.formal-method/runs/` である。消す手順は持たない（利用者が消すまで残す。PR-034）。

| path（root から） | 書く者 | 中身 |
|---|---|---|
| `index/<run_id>.json` | `run-daemon` | `{"run_id", "run_dir", "created_stage": "受付"}`。過去の run を辿る索引（PR-034） |
| `.tmp-<run_id>-<nonce>/` | `start`（作成）、`run-daemon`（`run.lock`） | rename の前の一時の領域。run としても結果としても扱わない |
| `<run_id>/run.lock` | `run-daemon`（排他作成） | `{"pid", "started_at", "nonce", "role": "run-daemon"}` |
| `<run_id>/status.json` | `run-daemon`（rename） | `Status` |
| `<run_id>/request.json` | `run-daemon` | 受け付けた依頼の正規形（[依頼](artifact-formats.md#依頼request)） |
| `<run_id>/targets/<target_id>/manifest.json` | `run-daemon` | 対象の集まりの一覧（ファイルごとの元の絶対パス・作業ツリーからの相対パス・指紋。[成果物の形式の Manifest](artifact-formats.md#依頼request)）。対象の写しは作らない |
| `<run_id>/views/<unit_id>.json` | `run-daemon` | 確認役・原因の分類役に渡す資料の写し（`fidelity`・`nonformal` の unit の分の inventory と、主題が問いの原因の分類役の問いの本文。[成果物の形式の担当に渡す資料](artifact-formats.md#claim-の-task)） |
| `<run_id>/views/mapping-rows-<model_id>.json` | `run-daemon` | モデル作成役に渡す対応表の骨組み（実行体 `mapping-rows` の出力そのもの。台帳の `kind: "material_view"`。[成果物の形式の mapping](artifact-formats.md)） |
| `<run_id>/assembled/<task_id>/<kind>.json` | `run-daemon` | 担当の下書きと実行体の骨組みから組み立てた成果物（`kind` は `inventory`・`mapping`・`partitions`・`plan`・`mutations`）。台帳の `producer` はその task。担当の attempt の領域の下書きは置き換えない（[成果物の形式](artifact-formats.md#担当の返り値)） |
| `<run_id>/document-rules/<指紋>.md` | `run-daemon` | 適用した文書の一般規約の不変の写し |
| `<run_id>/inbox/<call_id>.json` | client（`close`。link） | [受け箱](#受け箱) |
| `<run_id>/requests/<call_id>/<req_id>.json` | client（`claim`・`query`・`submit`。link） | [依頼と応答](#依頼と応答)の依頼。受け渡しの口で、記録（`RecordKind`）に数えない。呼び出しを閉じた後、次の呼び出しを開くときか集約で、`run-daemon` が `requests/<call_id>/` ごと消す |
| `<run_id>/responses/<call_id>/<req_id>.json` | `run-daemon`（rename） | 依頼への応答（コマンドの出力から `command` を除いたもの）。消し方は依頼と同じ（`responses/<call_id>/` ごと） |
| `<run_id>/calls/<call_id>/args.json`・`tasks.json` | `run-daemon` | Workflow の args（`{state, callId, stage, workers}`）と、呼び出しの記録（`{call_id, stage, deadline_wall_ms, tasks: [{worker, task, input_refs}]}`）。`tasks.json` は呼び出しを開く時点の task で書き、閉じた後に `claim` と `submit` の `next` の時点で作った task を含めて 1 度だけ書き直す。台帳に登録しない |
| `<run_id>/judgments/<model_id>.json` | `run-daemon` | モデルごとの判断を要する項目の記録（[確認](artifact-formats.md#確認sp-004005012)）。忠実さの検証者の資料 |
| `<run_id>/formal-method-cli.mjs` | `run-daemon`（rename） | 役の入口（[依頼と応答](#依頼と応答)）。台帳に登録しない |
| `<run_id>/attempts/<task_id>/return.json` | 担当 | [担当の返り値](artifact-formats.md#担当の返り値) |
| `<run_id>/attempts/<task_id>/worklog.json` | 担当 | [作業記録](artifact-formats.md#作業記録) |
| `<run_id>/attempts/<task_id>/<成果物>` | 担当 | 返り値の `outputs` が指すファイル |
| `<run_id>/attempts/<call_id>-<worker>/` | `run-daemon` が作り、担当が書く | worker の `scratch_dir`（成果物でない生成物。台帳に登録しない。[依頼と応答](#依頼と応答)） |
| `<run_id>/worklogs/cli-<段>.json` | `run-daemon` | 決定的な処理の作業記録（担当 `cli`） |
| `<run_id>/checks/<execution_id>/{input.smt2,stdout.txt,stderr.txt,end.json}` | `run-daemon` | 道具の実行ごとの証拠。`execution_id` は、検査なら `Check.id`、道具を実行した確認（sanity・mutation・replay・静的な確認）なら `Confirmation.id`（判断を要する項目になった静的な確認なら `Judgment.id`）で、`Performance.executions[].id` と同じ値（実行と確認の id は 1 つの名前空間）。`end.json` は [終わり方](artifact-formats.md#検査の終わり方end) |
| `<run_id>/children/<pgid>.json` | `run-daemon` | `{"pgid", "started_at"}`。道具の process group の記録。salvage が生きている group を止めるためのもので、記録（`RecordKind`）に数えない。道具が終わり group を止めた後に消す |
| `<run_id>/ledger.json` | `run-daemon`（rename） | [記録台帳](artifact-formats.md#記録台帳)。run の唯一の台帳で、段の確定ごとに置き換える。salvage は保存済みの範囲（`entries`）・最後に確定した段・場所・文書規約を知るために読む（結果の有無の判定には使わない） |
| `<run_id>/result.json` | `run-daemon` か salvage（link。先に公開した方だけ） | [結果](artifact-formats.md#結果result)。run の結果の正本 |
| `<run_id>/report.md` | `run-daemon` | 結果から導いた人向けの表示 |
| `<run_id>/salvage.mark` | salvage（link） | `Identity` |
| `<run_id>/salvage-ledger.json` | salvage（link） | [記録台帳](artifact-formats.md#記録台帳)の追補 |
| `<run_id>/salvage-worklog.json` | salvage（link） | salvage の [作業記録](artifact-formats.md#作業記録)（`role: "salvage"`、`stage: "集約"`、時刻を含まない） |
| `.tmp-<run_id>-<nonce>/request.input.json` | `start` | `start` が受け取った `request` の値そのまま。`run-daemon` だけが読む |

- 記録は全て、一時ファイル・fsync・rename（又は link）・ディレクトリの fsync で書く。同じ path を別の内容で上書きしない（`ledger.json`・`status.json`・`formal-method-cli.mjs` と、`calls/<call_id>/tasks.json` の閉じた後の書き直しを除く）。
- run の領域で消すのは次の 4 つだけである。どれも受け渡しの口・process の制御・排他の記録か書きかけの一時ファイルで、記録（`RecordKind`）・台帳・結果の `records` に入らない（SP-FORMALMETHOD-014 と PR-BPDESIGNEDSKILL-034 が保持を求める作業記録・証拠・記録台帳ではない）。
  - 閉じた呼び出しの `requests/<call_id>/`・`responses/<call_id>/`（`run-daemon` の `removeClosedCall`）。
  - 終わった道具の `children/<pgid>.json`（`run-daemon`）。
  - `run.lock`（`run-daemon` が終わるときに、`nonce` を照らしてから `releaseOwnLock` で外す）。
  - 公開と書込みの一時ファイル（`<最終の名前>.tmp-<nonce>`、依頼・受け箱の `.tmp-<nonce>`）。link か rename の後と、その失敗の後に unlink する（rename の前に止まった一時ファイルは残りうる。後始末の失敗は結果を変えない）。
- **秘密値の走査**（依頼者の決定）: formal-method が書く記録（依頼の写し、担当の返り値・成果物（担当が書いた `.smt2` を含む）・作業記録、確認の記録、道具に渡す query（全ての実行の `checks/<execution_id>/input.smt2`。CLI が証人から作る replay の query（[証人](#証人)）を含む）、道具の標準出力・標準エラー、作業記録、台帳、結果、表示）は、書く直前に下の型で走査する。見つかれば書かずに、その記録を保存できなかったもの（`records.unsaved`、停止の理由 `保存の失敗`）として扱い、値は診断にも残さない（型と行の番号だけ）。
  - 型は誤検知の少ないものだけに絞り、次の閉じた集合とする。この集合に無い形は検出しない。

    | 型 | 形（正規表現） |
    |---|---|
    | `private_key` | `-----BEGIN (RSA \|EC \|DSA \|OPENSSH \|PGP \|ENCRYPTED )?PRIVATE KEY-----` |
    | `aws_access_key_id` | `\b(AKIA\|ASIA)[0-9A-Z]{16}\b` |
    | `github_token` | `\bgh[pousr]_[A-Za-z0-9]{36,}\b` |
    | `slack_token` | `\bxox[abprs]-[A-Za-z0-9-]{10,}\b` |

  - 理由: `password=` の代入や汎用の接頭辞（`sk-` など）は誤検知が多く、正しい記録まで保存できなくなる。
- 担当は自分の `attempts/<task_id>/` と、自分の worker の `scratch_dir`（`attempts/<call_id>-<worker>/`）の中にだけ書く。`attempts/<task_id>/` の外に書いたものは、成果物として登録されない。

## 構造の契約

実装の構造で守る約束。テストはソースの走査と並行の結合テストで確かめる。

- 最終の名前の run の領域の `<run_id>/run.lock` を消す呼出しは、`scripts/lib/store.mjs` の関数 `releaseOwnLock` の中にだけある。`releaseOwnLock` は、`run.lock` の `nonce` が自分のものと一致することを確かめた後にだけ消す。他のどこにも、`<run_id>/run.lock` を消す・上書きする呼出しは無い。
- 一時の領域 `.tmp-<run_id>-<nonce>/` を最終の名前へ rename する呼出しは、`scripts/lib/store.mjs` の関数 `publishRunDir`（`run-daemon` だけが呼ぶ）の中にだけある。rename されるのは領域のディレクトリで、`run.lock` は領域ごと移る。
- `.tmp-*` を消す呼出しは、`scripts/lib/start.mjs` の関数 `removeOwnTmp` の中にだけある。`removeOwnTmp` は、自分が作った `run_id` と nonce の領域を、次のどれかの場面でだけ消す: (1) 自分が起動した process の終了を観測した後、(2) `request.input.json` に秘密値の型を見つけ、`run-daemon` を起動していないとき、(3) `request.input.json` の書込みか fsync が失敗し、`run-daemon` を起動していないとき、(4) `run-daemon` の起動そのもの（spawn）が失敗したとき（起動の手順 5-1 の「起動そのものに失敗した」）。
- `.probe-*` を消す呼出しは、`scripts/lib/start.mjs` の関数 `removeProbeDir` の中にだけある（能力の確認の後）。この領域は rename されていない（最終の名前の run の領域ではない）ので、その中の `run.lock` は上の `<run_id>/run.lock` に当たらない。
- 走査の検査は、この 4 つの関数名と `removeClosedCall`・`writeLedger` の file の組で、lock・一時の領域・run の領域の中のディレクトリを消す・rename する呼出しと、台帳を書く呼出しの所在を照合する。
- `status.json`・`ledger.json` を書くのは、`run-daemon` の process だけである。`ledger.json` を書く呼出しは `scripts/lib/publish.mjs` の関数 `writeLedger` の中にだけあり、段ごとの書込み（`scripts/lib/run.mjs`）と集約の公開（`publishResult`）はどちらもそれを呼ぶ。`result.json` は `run-daemon` か salvage が link でだけ作る。
- run の領域の中のディレクトリを消す呼出しは、`scripts/lib/store.mjs` の関数 `removeClosedCall`（閉じた呼び出しの `requests/<call_id>/`・`responses/<call_id>/`）の中にだけある。
- `result.json`・`salvage.mark`・`salvage-ledger.json`・`salvage-worklog.json`・`inbox/<call_id>.json`・`requests/<call_id>/<req_id>.json` は、一時ファイルからの link でだけ作る。
- `.tmp-*` を作るのは `start` だけである。

### unit の入口（内部）

次の 2 つは、unit で判断と作用を確かめるための**内部の入口**である（scheduler の入口 `runExecution` は `architecture.md` の「期限と道具の終わりが重なったとき」に置く）。依頼元から見える入力の口ではない（CLI のコマンドとしては公開せず、依頼の内容を変えない）。テストは module を直接 import して呼ぶ。

**1. `start` の判断**: `scripts/lib/start.mjs` の `decideStartOutcome(observation)`（純粋関数）

```text
StartObservation = {
  spawn_failed: boolean,                    // 起動そのものの失敗
  daemon_exited: boolean,                   // 起動した process の終了を観測した
  waited_ms: int≥0, start_wait_ms: int≥1,   // 待った時間と START_WAIT_MS
  run_dir_exists: boolean,                  // 最終の名前の run の領域がある
  lock_holder: "alive" | "dead" | "unknown" | null,   // run.lock の保持者の生死。run の領域が無ければ null
  result_json: "absent" | "valid" | "invalid",
  status_json: "absent" | "invalid" | "run_agents" | "working" | "terminal",
  salvage_mark: "absent" | "present" | "unwritable",  // unwritable は、公開しようとして I/O の誤りになった
  mark_winner: "alive" | "dead" | "unknown" | null    // salvage_mark が present のときの勝者の生死。他は null
}
StartDecision =
    { kind: "keep_waiting" }
  | { kind: "return_status" }                          // 5-2。status.json の Status を返す
  | { kind: "return_working" }                         // 5-3 前半。seq: 0 の working を返す
  | { kind: "stop_child_and_reevaluate" }              // 5-3 後半
  | { kind: "return_launch_failure" }                  // 5-1 後半。受付の段の停止（起動の失敗）
  | { kind: "salvage", step: "return_result_json" | "return_status_result" | "build_and_publish" | "return_unpublished" }   // 5-1 前半。salvage の規則 2・3・5・4 の I/O の誤り
  | { kind: "e_busy", detail: { holder_role: "run-daemon" | "salvage", liveness: "alive" | "unknown" } }   // 呼び手が detail.run_dir を足して E_BUSY を返す
  | { kind: "result_unreadable" }                     // result_json が invalid。呼び手は E_RESULT_UNREADABLE を返す
```

- 評価の順は、[起動の手順](#起動の手順)の 5 と [salvage の手順](#salvage-の手順)のとおり。

**2. 結果の公開**: `scripts/lib/publish.mjs` の `publishResult(input, fs)`

```text
PublishInput = {
  run_dir: string,                                     // 絶対 path
  ledger: { name: "ledger.json" | "salvage-ledger.json", content: object },   // 結果の指紋は関数が埋める
  result: Result                                       // 公開が成功すると仮定して作った R
}
FsBoundary = {                                         // ファイル操作の境界。本番は node:fs、テストは差し替える。path は全て絶対 path
  writeTemp(finalPath: string, tmpPath: string, bytes: Uint8Array): void,   // finalPath へ公開する内容を tmpPath に書いて fsync
  link(tmpPath: string, finalPath: string): void,     // 失敗は Error を投げ、code が "EEXIST" か他の値
  rename(tmpPath: string, finalPath: string): void,   // run-daemon の台帳（ledger.json）の置き換え（writeLedger）
  fsyncDir(dirPath: string): void,                     // finalPath のディレクトリ
  readFile(path: string): Uint8Array,                  // 再読込と、負けたときの既にある結果の読込み
  unlink(tmpPath: string): void                        // 一時ファイルの後始末
}
PublishOutcome = {
  outcome: "published" | "published_unverified" | "lost" | "lost_unreadable" | "result_failed" | "ledger_failed",
  result: Result | null,                               // published・published_unverified なら R、lost なら既にある結果、lost_unreadable なら null、他は R'
  fault: "fsync_dir" | "reread_io" | "reread_mismatch" | null   // 結果の link の後の失敗。無ければ null。テストと診断のためで、呼び手は outcome だけで振る舞いを決め、fault で変えない
}
```

- `outcome` と `result` は、[結果と台帳の保存の失敗](#結果と台帳の保存の失敗)の表の行に対応する。link の後で fsync か再読込が I/O の誤りなら `published_unverified`（`fault` は `fsync_dir` か `reread_io`。fsync が失敗しても再読込は試す。再読込で指紋が違えば下の `reread_mismatch` の扱いが優先し、そうでなければ先に起きた失敗を `fault` にする）。link の後の再読込で指紋が違えば、読んだ中身で `lost` か `lost_unreadable`（`fault: "reread_mismatch"`）。他の行の `fault` は null。`result_failed` と `ledger_failed` の R' は、`status: "停止"`、`stop_report.reasons` に `保存の失敗`（段 `集約`）と `記録の未保存` を持ち、`records` は表のとおりである。
- `fs` の操作が投げた誤りは、`publishResult` の外へ出さない（`outcome` で返す）。
- `ledger.name` が `ledger.json` なら、台帳は `writeLedger(fs, run_dir, content)`（同じ module。戻り値 `{ok: true} | {ok: false, reason}`）で書く。既にある `ledger.json`（段ごとに書いた版）は置き換え、「既にある」の失敗は無い。`writeLedger` の失敗は `ledger_failed` になる。
- 呼び手（`run-daemon` と salvage）は、`outcome` が `published` か `lost` なら `Status` の `result` に `result.json` の参照を、他なら `result` の本文を置く（`resultForStatus`。[status.json](#statusjson)）。
- **呼ぶ順に縛らない**: テストは失敗を、呼出しの何回目かではなく、引数の `finalPath`（`<run_dir>/ledger.json`・`<run_dir>/salvage-ledger.json`・`<run_dir>/result.json`）で指す。`publishResult` が保証する順は、台帳の公開の成功（`ledger.json` は `rename` の成功、`salvage-ledger.json` は `link` の成功か既にあって指紋が同じ場合）が結果の `writeTemp` より前、ということだけである。
- **一時ファイルの名前**: `<finalPath>.tmp-<nonce>`。nonce は小文字の 16 進 24 桁の乱数。一時ファイルは `finalPath` と同じディレクトリに置く（link と rename が同じファイルシステムの中で行われるため）。成功でも失敗でも、`publishResult` は戻る前に自分の一時ファイルを `unlink` する（`unlink` の失敗は `outcome` を変えない）。
- **`lost_unreadable`**: 次のどれかで、既にある `result.json` を読めないか、[結果](artifact-formats.md#結果result)の形に合わないとき。(1) 結果の `link` が `EEXIST` で負けた。(2) 追補台帳の公開が「既にあって指紋が違う」で失敗し、その後に `result.json` を確かめた。(3) 自分の結果の `link` の後の再読込で、中身が R と違い形にも合わない（`fault: "reread_mismatch"`。[link の後の失敗](#結果と台帳の保存の失敗)）。`result` は `null` で、呼び手は新しい結果を作らずに誤り `E_RESULT_UNREADABLE` を返す（[誤りと終了コード](#誤りと終了コード)）。
  - 理由: そのファイルは、run の結果の名前に既にあるもので、取り消せない（(1)(2) は link の排他を勝った者が公開したもの、(3) は自分が link した後に中身が違っていたもの）。別の結果（R' など）を返すと、そのファイルと合わせて結果が 2 つになる。読めないことを誤りとして伝え、run の結果はそのファイルだけとする。

## 実行体

CLI は、入力から決定的に決まる骨組み（モデルの分け方、対応表・計画・分割・inventory の決まった欄、漏れの候補、確認の結果の集計、返り値と作業記録の文脈の値）を、Rust の実行体 `formal-method-core`（crate は `plugins/verification/crates/formal-method-core/`）に求める。入出力の型・列挙・上限・固定の文の正本は [core.schema.json](core.schema.json)（JSON Schema 2020-12。`$defs` に型、`x-core` に列挙の役・上限・文）で、この文書は型を写さない。

- **install**: `cargo install --locked --path '<plugin の写しの絶対パス>/crates/formal-method-core'`。crate はこのスキルと同じ plugin の写しにあり、CLI は crate の絶対パスを自分の実体の位置（`SKILL_DIR` の realpath）から `../../crates/formal-method-core` で組んで、shell の単一引用符で包む。CLI と同じ tree の crate を入れるので、タグの付け忘れで install できない・別の版が入る、は起きない（版を上げない crate の変更は版の検査で見つからない）。crate の `package.version` は `x-core.version` と等しい（crate の `tests/schema.rs` と `scripts/core-version.test.mjs` が照らす）。
- **探し方**: 環境変数 `FORMAL_METHOD_CORE_BIN` があればその path、無ければ `PATH` の `formal-method-core`（`x-core.binary`）を使う。
- **版の検査**: `start` は、保存先の能力の確認（[起動の手順](#起動の手順)の 2）より前に、実行体を `--version` で起動する（待つ上限は `x-core.version_timeout_ms`）。標準出力の 1 行が `formal-method-core <x-core.version>` でなければ（見つからない、版が違う、上限までに終わらない、0 でない終了コードか signal で終わった）、run の領域を作らず `run-daemon` を起動せず、受付の段の `停止` の結果を `action: "terminal"` で返す。停止の理由は `起動の失敗` で、`detail` は理由と上の install のコマンドを含む。
- **呼び方**: `formal-method-core <subcommand>` は標準入力の JSON（`$defs/<Subcommand>Input`）を読み、標準出力に 1 行の JSON（`$defs/<Subcommand>Output`）を出して exit 0 で終わる。入力が JSON でない・型に合わない・サブコマンドが定める誤りなら、理由を標準エラーに 1 行出し、標準出力に何も出さず exit 2 で終わる。同じ入力からはバイト列として同じ出力が出る。CLI は呼び出しを `scripts/lib/core.mjs` の `callCore` だけで行い、`x-core.call_timeout_ms` を超える・0 でない終了コード・出力が JSON でないときは `CoreError` を投げる。`run-daemon` はそれを中断の理由 `内部の誤り` で扱い、担当の修正の巡に回さない（exit 2 は CLI が渡した入力の不備なので）。
- **サブコマンド**: `partition-models`（性質を `source_ids` の連結成分でモデルに分け、`model_id` を決める）、`mapping-rows`（対応表の `location` の行の骨組み）、`plan-skeleton`（検査と sanity の骨組み）、`partition-assemble`（分割の採否・部分・境界）、`extract-skeleton`（inventory の `scanned` と ID の形の外部の参照の下書き）、`omission-candidates`（忠実さの確認の漏れの候補）、`review-tally`（確認の結果）、`complete-return`（返り値と作業記録の文脈の値）の 8 つ。未知のサブコマンドは exit 2。規則は [成果物の形式の担当の成果物](artifact-formats.md#担当の成果物)・[担当の返り値](artifact-formats.md#担当の返り値)・[作業記録](artifact-formats.md#作業記録)。
  - `extract-skeleton` の入力の `files[].text` は真偽値（テキストのファイルか）で、`lines` はテキストなら受付で固定した行数、他は null である。
  - `complete-return` は、入力の `task` の値（`unit_id`・`perspective` が非 null か）で役の種類を見分ける。`unit_id` が非 null なら返り値に `unit_id` を、`perspective` が非 null なら `perspective` を入れ、作成役（どちらも null）には `task_id` だけを入れる。
- **列挙の値**: 実行体は特定の列挙の値を `x-core.roles` の名前で引き、列挙の中の位置で引かない。起動の時に、各 role の値がその列挙に無ければ exit 2 で終わる。Node の `scripts/lib/schemas.mjs` も段・確認の結果・境界の前提の種類・対応表の `relation` を、実行時に [core.schema.json](core.schema.json) から読む。
- **テストの差し替え**: `make` の Node のテストは、前提のターゲット `core-bin` で実行体を build し、`FORMAL_METHOD_CORE_BIN` に置いて流す。環境変数 `FORMAL_METHOD_CORE_SCHEMA_OVERRIDE`（schema の path を差し替える）は debug の build だけで効き、Rust のテストが壊れた role の schema で exit 2 を確かめるために使う。release の build では効かない。
- この版の CLI は、`partition-models` に前回の割り当てとして空の `[]` を渡す（前回の run の再利用は範囲の外）。

## Z3 の adapter

- 実行体は `PATH` から `z3` を探す。見つからなければ、その道具を要る性質は `未実行`（SP-007）。
- 使う option は `-in`（query を標準入力から）、`-T:<秒>`（道具自身の時間の上限）、`-model`（答えの後にモデルも出す）、`-version`（準備で版を読む）の 4 つだけ。`-T` の値は `TOOL_TIME_LIMIT_MAX_S` 以下の 1 以上の整数で、実行の種類ごとに次の 1 つの値に決まる。
  - `property`・`composition`・`contract`: その検査の `PlanFile.checks[].tool_time_limit_seconds`。
  - `sanity`: その `PlanFile.sanity[].tool_time_limit_seconds`。
  - `mutation`: 検出役の検査（`MutationsFile.mutations[].detector_check_id`）の `tool_time_limit_seconds`。
  - `replay`: 反例の検査（`Counterexample.check_id`）の `tool_time_limit_seconds`。
  - `ablation`: 節を切り取った元の性質の検査（`kind: property`）の `tool_time_limit_seconds`。
  - 理由: 変異・replay・ablation は元の検査の範囲をそのまま検査するので、元の検査の値を使う。値は全て計画の照合で上限以下と確かめてあり、どの実行も[検査に使える期限](#定数)で止まるので、依頼元の時間の上限と残す時間を越えない。確認用の実行の値は、この規則で計画から導けるので、結果に値の欄を持たない。
- **道具に渡す query**: 実行の `input_refs` のファイルのバイト列を、その順に、各ファイルの後に `\n` を 1 つ置いてつないだもの。これを `checks/<execution_id>/input.smt2` に保存して標準入力に渡す。
  - `input_refs` の要素は、担当が書いた query（`ModelFile.properties[].query_ref`・`sanity[].query_ref`・`PartitionsFile` の `contracts[].query_ref`・`composition_conditions[].query_ref`）だけを指せる。対象のファイル（`target:<target_id>/<FilePath>`）など他のファイルを指せば計画の欠陥である。理由: 書いた役の段で `(check-sat)` と書かない form を照らしたファイルだけを道具に渡す。対象のファイルは秘密値の走査も受けない。
  - 担当の query は全て `(check-sat)` を持つので、下のつなぎ方の照合により、今は `input_refs` の要素はちょうど 1 つである（型の `[Ref]+` は、つなぎ方の規則とともに残す）。変異の「最後の input を置き換える」は、その 1 つを `mutation_ref` に置き換えることである。
  - 1 つの `.smt2` の `(check-sat)` の数と位置は、そのファイルを書いた役の段で照らす（[成果物の形式の担当の成果物](artifact-formats.md#担当の成果物)。欠陥の修正の巡はその役に戻る）。計画の照合は、つなぎ方だけを照らす: 検査・sanity・変異の各実行で、`(check-sat)` を持つ input が最後の 1 つだけであること。違えば計画の欠陥である。担当が書く `.smt2` は全て `(check-sat)` を持つので、実際には最後の input だけが担当の `.smt2` になる。理由: つないだ query の `(check-sat)` が最後の form でないと、その後の form が答えの後に出力を足し、答えの読みか証人を壊す。実測（Z3 5.3.3）では、誤った式（`(assert (foo))`）は `(error …)` の行と終了コード 1 を出し、`-model` の有無によらず `実行失敗` になる。未知のコマンド（`(foo)`）は `unsupported` と注釈の行を出して終了コード 0 で、`-model` を渡さない実行では読めない出力（`実行失敗`）になり、渡した実行では答えは正しく読めるがモデルの文字列が形に合わず、証人を読めない。
  - 変異の query は、検出役の検査の `input_refs` の最後を変異（`mutation_ref`）に置き換えて、同じ規則でつなぐ。
  - 静的な確認の実行（`ablation`）の query は、元の性質の検査の query（上の規則でつないだもの）から、残す節（[architecture.md「静的な確認」](architecture.md#静的な確認)の実行の表）に無いトップレベルの assert の form を除いたもの（`checks/ablation.mjs` の `ablate`。宣言・`define-fun`・`(check-sat)` は残す）。これも `checks/<execution_id>/input.smt2` に保存して標準入力に渡す。
- `-model` は、実行の種類が `property` と `composition` の実行にだけ渡す（反例になりうる実行で、反例の再実行に証人が要る）。他の種類（`contract`・`sanity`・`mutation`・`replay`・`ablation`）には渡さない。
  - 理由: 担当の query には `get-model` を書かせない（[成果物の形式](artifact-formats.md#modelモデル作成役)）。証人を取るのは CLI の役目なので、CLI が渡す option で取る。
  - 退けた案: CLI が query の `(check-sat)` の後に `(get-model)` を足す。実測（macOS arm64、Z3 5.3.3）では、答えが `unsat` のとき標準出力に `(error "line … column …: model is not available")` が出て終了コードが 1 になる。読む順の 1 に当たって `判定以外のエラー` になり、成り立つ性質の検査が全て `実行失敗` になる。CLI は答えを前もって知らないので、`sat` のときだけ足すこともできない。
- 子 process には環境変数を渡さない。process group を作って起動し、標準入力（query）を渡す前に `children/<pgid>.json` を記録し、道具が終わって group を止めた後にその記録を消す（pgid は起動しないと分からないので、記録は起動の後になる。z3 `-in` は入力を受けるまで何もしない）。記録できなければ、入力を渡さずに group を止め、その実行を起動の失敗とする。起動そのもの（spawn）の失敗も同じで、どちらも終わり方は `started: false`（判定は `未実行`）とし、理由を `Check.reason` か `Confirmation.reason` に書く。`children/` は記録（`RecordKind`）に数えないので、記録できないことだけでは `保存の失敗` にしない。
- 依頼の時間の上限に達したら、formal-method が group を止める（終わり方の `stopped_by: "時間"`）。
- query が並列の設定（`parallel.enable`、`check-sat-using` と `par-or`・`par-then`）を含めば、計画の照合で拒む。

**出力の流れと終了コード**（実測。macOS arm64、Z3 5.3.3。Linux は未測定）

| 場合 | 標準出力 | 標準エラー | 終了コード |
|---|---|---|---|
| 答え | `sat`・`unsat`・`unknown` のどれか 1 行 | — | 0 |
| 答え（`-model` を渡した） | 答えの 1 行と、それに続く 0 行以上のモデル。実測では `sat` と、一部の `unknown` の後にモデルが出て、`unsat` の後には出ない | — | 0 |
| 道具自身の時間の上限 | `timeout`（実測では `-model` を渡しても 1 行だけ） | — | 0 |
| 構文の誤り | `(error …)` の行 | — | 1 |
| メモリ不足 | （答えの行なし） | `(error "out of memory")` | 101 |

Linux（CI の ubuntu）の値は未測定で、F が CI で実測してこの表に足す（`-model` を渡したときの `sat`・`unknown`・`timeout` の出力を含む）。

**読む順**（道具が自分で終わったとき。formal-method が止めた場合は `tool_result: "なし"`）

0. `-model` を渡した実行で、標準出力の最初の空でない行が `sat`・`unsat`・`unknown`・`timeout` のどれかなら、その行を答えの行とし、続く全ての行をモデルの文字列とする。モデルの文字列は 1〜4 の読みに使わず、読めるかどうかで `tool_result` を変えない（[証人](#証人)）。以下の 1〜4 は、答えの行とモデルの文字列を除いた行と終了コードで見る。そのため `-model` を渡した実行では、答えの後の `(error …)` の行はモデルの文字列に入り、1 に当たらない。終了コードが 0 でなければ 3 の `abnormal_exit` になる（どちらも判定は `実行失敗` で、意図どおりである）。
1. 標準出力に `(error` で始まる行があれば、`tool_result: "判定以外のエラー"`。
2. 終了コードが 0 で、答えの行がある（0 で決めた）か、標準出力の空でない行がちょうど 1 つ（その行が答えの行）なら、答えの行で決める。
   - `unsat`・`sat` は、下の「答えと `tool_result` の対応」で決める。
   - `unknown` は `判定できない`。理由（`:reason-unknown`）は読まない。
   - `timeout` は `判定できない` で、`time_limit_hit: "道具"`。
3. それ以外で終了コードが 0 でなければ、`abnormal_exit: true`、`tool_result: "なし"`。
4. それ以外（終了コードが 0 で、空でない行が無い、2 に当たらずに 2 つ以上ある、又は答えの行が上のどの値でもない）は、`tool_result: "なし"`、`unreadable_output: true`。
- 標準エラーは証拠として保存するだけで、読む順に使わない。

**答えと `tool_result` の対応**（どの実行も、答えが `expected` と同じなら `満たす`、`sat`・`unsat` のうち違う方なら `反する`）

| 実行の種類 | 置く query | `expected` | `unsat` のとき | `sat` のとき | 何に使うか |
|---|---|---|---|---|---|
| 性質の検査（`property`） | 前提 ∧ ¬性質 | `unsat` | `満たす` | `反する`（反例） | 検査の判定 |
| 部分の契約（`contract`） | 部分の前提 ∧ ¬契約 | `unsat` | `満たす` | `反する` | 契約の判定 |
| 合成の条件（`composition`） | 契約の連言 ∧ ¬全体の性質 | `unsat` | `満たす` | `反する`（親の性質の反例） | 検査の判定 |
| 前提の整合（`sanity`） | 前提（と初期状態・到達例） | `sat` | `反する`（前提の矛盾） | `満たす` | 確認の記録 |
| 変異（`mutation`） | 検出役の検査の query の最後の input を変異に置き換えたもの | `expected_violation` | `unsat` が期待なら `満たす`（検出）、そうでなければ `反する`（検出せず） | `sat` が期待なら `満たす`、そうでなければ `反する` | 検出能力の確認 |
| 反例の再実行（`replay`） | 反例の検査の query ∧ 証人の値（下の [証人](#証人)） | `sat` | `反する`（再現せず） | `満たす`（再現） | 確認の記録 |
| 静的な確認（`ablation`） | 性質の検査の query から節を切り取ったもの | 実行ごと: 否定だけ・前提と否定だけ・外部の依存の前提を外した実行は `sat`。規則と否定だけ・前提を 1 つ外した実行・前提の組を外した実行は `unsat` | `unsat` が期待なら `満たす`、そうでなければ `反する` | `sat` が期待なら `満たす`、そうでなければ `反する` | 静的な確認と判断を要する項目（答えの `sat`・`unsat` を `expected` と `tool_result` から戻して使う） |

- `unknown`・`timeout`・`(error` の扱いは、どの種類でも上の読む順のとおりである。
- **出力の上限**: 標準出力が `TOOL_OUTPUT_MAX_BYTES` を超えたら、次のとおりにする。
  - `-model` を渡した実行で、上限までに答えの行（0 で決める行）を読み終えていれば、group を止めない。上限を超えた分は読んで捨て、`stdout.txt` には上限までのバイト列だけを保存する。答えはそのまま読み、モデルの文字列は途中までなので、証人を読めないものとする。切り詰めたことは、その検査の `Check.reason` と replay の `Confirmation.reason` に、固定の語「標準出力を TOOL_OUTPUT_MAX_BYTES で切り詰めた」を含めて書く。理由: 答えは読めているので、モデルの大きさで判定を変えない。止めない実行も `-T` と検査に使える期限で終わる。
  - それ以外は、formal-method が group を止め、`stopped_by: "その他"`、`unreadable_output: true` とする（判定は `未実行`）。
- **答えの後の停止**: `-model` を渡した実行で、答えの行を読み終えた後、モデルを読んでいる（又は読み捨てている）間に期限か停止の要求が来たら、group を止める。この実行は、答えの行を読み終えた時点で道具の結果を得たものとし、答えの行で決める（2 の終了コードの条件は当てない）。`stopped_by: null`、`time_limit_hit` は答えの値のとおり（`timeout` なら `道具`、他は null）、`abnormal_exit`・`unreadable_output` は false とし、証人は読めないものとする。理由: 判定がモデルの大きさで変わらないようにする（上の出力の上限と同じ）。止めたのはモデルの読み取りで、検査ではない。この組は、道具の結果を得た後に止めるものは無いとするオラクルの規則（網羅表の WF1）の、止めていない行と同じになる。
- 道具を実行した確認（`sanity`・`mutation`・`replay`）の `Confirmation.result` は、その `end` に `classifyCheck` を当てた値で決める。`成功` なら `成り立つ`、`反例` なら `成り立たない`、他の値なら `確認できず`。
- 静的な確認（`ablation`）の `Confirmation.result` は、`end` に `classifyCheck` を当てた値から答え（`成功` なら `expected`、`反例` なら `expected` でない方）を戻し、その答えで [architecture.md「静的な確認」](architecture.md#静的な確認)の「判定への写し」に従って決める（例: `goal_trivial` は sat で `成り立つ`、unsat で `成り立たない`）。答えが無い（`unknown`・時間切れ・失敗・未実行）実行は断定せず、`確認できず` の確認でなく判断を要する項目（`道具が判定できない`）にする。

### 証人

反例の再実行（SP-012 の決定的な検査）の入力を作る手順。

- **取る実行**: `-model` を渡した実行（`property`・`composition`）で、判定が `反例` のもの（`property`・`composition` の `expected` は `unsat` だけなので、答えの行は `sat` である）。
- **読む元**: その実行の `checks/<execution_id>/stdout.txt` を、保存と再読込の照合に通った後に読み直したバイト列の、答えの行より後の部分（モデルの文字列）。保存できなかった場合（秘密値の走査で書かなかった場合を含む）は、証人を読めないとする。理由: 再実行の入力を保存した証拠だけから作ると、記録から再現を辿れる。
- **モデルの形**: モデルの文字列から SMT-LIB の注釈（文字列の literal の外の `;` から行末まで）を除いたものが、S 式としてちょうど 1 つの list であること。list の後に空白以外が残れば、形に合わない。list の要素のうち `(define-fun <記号> () <値の sort> <項>)`（引数の無い定義）だけを使い、他の要素（引数のある `define-fun`、`declare-fun`、`forall` など）は使わない。
- **証人の値**: 使う要素のうち、記号が反例の検査の query（`checks/<execution_id>/input.smt2`）の `declare-const` か、引数の無い `declare-fun` で宣言されていて、項が次の閉じた集合の literal であるもの。
  - `true`・`false`。数字の列（例 `12`）と `(- <数字の列>)`。小数（例 `1.5`）と `(- <小数>)`・`(/ <小数> <小数>)`・`(- (/ <小数> <小数>))`。`#x` と 16 進の列、`#b` と 0・1 の列。文字列の literal。
  - 集合に無い項（`(as const …)`・`as-array`・`lambda`・`root-obj`・補助の記号 `k!0` や `U!val!0` を含む項など）の記号と、モデルに無い記号は、値を固定しない。
  - 理由: literal は replay の query の中でそのまま読め、他の記号に依らない。他の形は、補助の記号の宣言や論理の制約（量化子を許さない `QF_*` の logic など）に依り、replay の query を壊しうる。
  - 固定する記号が 1 つも無ければ、証人を読めないとする（何も固定しない replay は反例を再現したことにならない）。
- **replay の query**: 反例の検査の `input.smt2` のバイト列の、ただ 1 つの `(check-sat)` の form の直前に、固定する記号ごとに `(assert (= <記号> <項>))` と改行 `\n` 1 つからなる 1 行を、モデルの要素の順に挿入したもの。
  - `<項>` は、注釈を除いたモデルの文字列の、その項の最初の文字から最後の文字までを写し、文字列の literal の外の空白の並び（改行を含む）を空白 1 つにまとめたもの。
  - 固定しなかった記号は、replay の `Confirmation.reason` に名前を挙げる。挙げるのは query で宣言された記号のうち固定しなかったもの（モデルに無い、引数がある、項が literal でない）だけで、宣言の順に並べる。query で宣言されていない補助の記号（`k!0` など）は挙げない。
  - replay の実行は、この query を `checks/<replay の execution_id>/input.smt2` に保存して、`expected: "sat"` で実行する。`Counterexample.replay.steps_ref` は、この `input.smt2` を指す。
- **証人を読めないとき**（`stdout.txt` を保存できなかった、モデルが無い、出力の上限で途中まで、形に合わない、固定する記号が無い）:
  - replay の実行を始めない。replay の `Confirmation` は `result: "確認できず"`、`end` は始めていない終わり方（`started: false`、`tool_result: "なし"`、`abnormal_exit: false`、`unreadable_output: false`、`stopped_by: null`、`time_limit_hit: null`）、`reason` に読めなかった理由を持つ。
  - `Counterexample.replay.steps_ref` は、反例の検査の `checks/<execution_id>/input.smt2` を指す。
  - 反例の検査の `end` と `verdict` は変えない（答えの行は読めたので、`反する`・`反例` のまま）。理由: 証人を読めないことを `end` で表すと、`tool_result` が `なし` 以外で `unreadable_output: true` の組になり、[起こらない組](artifact-formats.md#検査の終わり方end)に当たる。モデルを答えの読みに使わないので、終わり方の組と判定の表は変わらない。
- **秘密値**: replay の `input.smt2` は、CLI が道具の出力から作る新しい記録なので、書く直前に[秘密値の走査](#run-の領域の配置)を当てる。見つかれば書かずに、replay を始めず（`確認できず`）、その記録を保存できなかったもの（停止の理由 `保存の失敗`）として扱う。

## 定数

`scripts/lib/schemas.mjs` に置き、関係を unit で検査する。

| 定数 | 値 | 関係・理由 |
|---|---|---|
| `CALL_MAX_MS` | 240000 | 前景の 1 回の呼出しの上限。Claude Code の Bash の上限 600000 の半分以下 |
| `CALL_MARGIN_MS` | 30000 | `CALL_MAX_MS` + `CALL_MARGIN_MS` ≤ 司令塔が指定する timeout ≤ 600000 |
| `CLEANUP_BUDGET_MS` | 30000 | `CLEANUP_BUDGET_MS` < `CALL_MAX_MS` |
| `START_WAIT_MS` | 210000 | = `CALL_MAX_MS` − `CLEANUP_BUDGET_MS` |
| `START_STOP_WAIT_MS` | 5000 | 起動の手順 5-3 で、止めた子の終了を待つ上限。< `CLEANUP_BUDGET_MS` |
| `WAIT_LIMIT_MS` | 210000 | = `CALL_MAX_MS` − `CLEANUP_BUDGET_MS` |
| `WAIT_POLL_MS` | 2000 | < `WAIT_LIMIT_MS` |
| `SALVAGE_RETRY_MS` | 10000 | 司令塔の呼び直しの間隔 |
| `SALVAGE_RETRY_MAX` | 30 | 司令塔の呼び直しの上限。`SALVAGE_RETRY_MAX` × `SALVAGE_RETRY_MS` > `CALL_MAX_MS`（勝者の salvage が 1 回の呼出しで終わる時間より長く待つ） |
| `LIVENESS_UNKNOWN_MAX` | 30 | 生死を判定できない状態が続いたときの、司令塔の待ちの上限（回数） |
| `AGENT_BATCH_DEADLINE_MS` | 1800000 | 担当の呼び出しの内部の期限（30 分）。依頼の時間の上限があれば、run の期限 − `REPORT_RESERVE_MS` との早い方。1 回の呼び出しにつき 1 つで、体の数によらない。1 つの段の担当は体の数によらず 1 回の呼び出しで起動し（1 つの呼び出しの体の数の上限は持たない。例外は計画の段で、計画の task が `PLAN_CHAIN_MAX` を超えると束ごとに呼び出しを順に開く）、Workflow の同時実行の上限を超える体を runtime が待たせた時間もこの期限に入る（[architecture.md「未検証と限界」](architecture.md#未検証と限界)の担当の同時実行）。理由: モデル作成役は対象の全体を読んでモデルと対応表を書くので、数分では足りない。一方で、返らない担当が run を止め続けないよう有限にする。30 分は、確認の段の呼び出しを数回回しても、人が待てる長さに収まる |
| `TOOL_TIME_LIMIT_MAX_S` | 600 | 道具の 1 回の実行の時間の上限（`-T`）の上限。`TOOL_TIME_LIMIT_MAX_S` × 1000 < `AGENT_BATCH_DEADLINE_MS`。理由: 時間の上限の無い依頼でも、実行の段が有限の時間で終わる。10 分を超える検査は、範囲を分けるべき大きさとみなす（計画作成役がそう分ける）。超えた検査は `時間切れ`（道具自身の時間の上限）になる。使った値は、各検査の `tool_time_limit` と結果の `verified_scope.internal_time_limits` に必ず出す |
| `REPORT_RESERVE_MS` | 60000 | 集約と保存のために残す時間の上限。実際に残す時間は min(`REPORT_RESERVE_MS`, 時間の上限 × 1000 / 4) ms。担当の呼び出しの期限 = run の期限 − 残す時間 |
| `REVISE_ROUNDS_MAX` | 2 | 作成役の修正の巡の上限 |
| `TOOL_OUTPUT_MAX_BYTES` | 1048576 | 道具の標準出力の上限 |
| `MEMORY_SAMPLE_MS` | 100 | 性能の記録のための常駐メモリの標本の間隔 |
| `WORKER_CALL_MAX_MS` | 60000 | 担当の `claim`・`query`・`submit` が `run-daemon` の応答を待つ上限（[依頼と応答](#依頼と応答)）。< `CALL_MAX_MS` − `CLEANUP_BUDGET_MS`。理由: 担当の Bash の既定の timeout（120000）の半分で、命令が殺される前に `no_response` を返す |
| `UNIT_MAX_BYTES` | 120000 | 1 体に詰める unit の資料の和集合のバイト数の上限（確認役と抽出役の詰め合わせ `packByUnion` と、原因の分類役の束の上限の初め）。範囲を渡す対象のファイルは渡す行だけを数える。値と根拠は表の下の「`UNIT_MAX_BYTES` の根拠」 |
| `MODEL_CHAIN_MAX` | 16 | モデル作成役の 1 体が直列に受け持つモデルの task の数の上限。超えると、モデルの順の連続した束（`ceil(n / MODEL_CHAIN_MAX)` 個、大きさの差は 1 以下）に分け、同じ呼び出しで束ごとに 1 体を起動する。(150000 + (`MODEL_CHAIN_MAX` − 1) × 56000) × 1.5 ≤ `AGENT_BATCH_DEADLINE_MS`。値と根拠は表の下の「鎖の上限の根拠」 |
| `PLAN_CHAIN_MAX` | 40 | 分割と計画の 1 体が直列に受け持つ計画の task の数の上限。超えると、モデルの順の連続した束（各 `PLAN_CHAIN_MAX` 以下、大きさの差は 1 以下）に分け、束ごとに呼び出しを順に 1 つずつ開く（各 1 体。分割の担当は 1 つ目の呼び出しの先頭）。(80000 + `PLAN_CHAIN_MAX` × 20000) × 1.5 ≤ `AGENT_BATCH_DEADLINE_MS`。値と根拠は表の下の「鎖の上限の根拠」 |
| `ABLATION_PER_PROPERTY_MAX` | 12 | 1 つの性質の検査あたりの、静的な確認の道具の実行の上限（否定だけ・前提と否定だけ・規則と否定だけの 3 つと、前提を 1 つずつ外す再検査の和）。超える性質は前提ごとの再検査をせず、全ての前提を判断を要する項目にする（[architecture.md「静的な確認」](architecture.md#静的な確認)）。理由: 前提の数に比例して道具の実行が増え、同じ同時実行の数と期限を他の検査と分け合うため |

**`UNIT_MAX_BYTES` の根拠**（値と根拠の正本はこの節。`architecture.md`・`schemas.mjs` はここを指す）: 文脈 200k token の 1/4（50k token）を資料に当てる。1 token あたりのバイト数は、run ba04a7 の担当 15 体の記録（Workflow の `agent-*.jsonl`）で実測した。

- 求め方: 担当の要求ごとに入力の token（`input_tokens` + `cache_creation_input_tokens` + `cache_read_input_tokens`）を取り、次の要求との差から前の要求の出力の token（`output_tokens`）を引いた値を、その間に返った道具の結果（`tool_result` の文字列）の UTF-8 のバイト数と並べる。道具の結果が 4000 バイト以上の 79 の間で、バイト数の和 1,263,347 ÷ token の和 509,030 = 2.48 バイト/token（間ごとの中央値 2.56、10% 点 1.77、90% 点 2.83）。
- 値: 50k token × 2.48 ≒ 124,000 バイトを切り下げて 120,000 とする。
- 余裕: 担当の最初の要求は指示と prompt で約 70k token ある。資料の他に往復で増える分（出力・思考・書いた返り値など。最初の要求からの増分から、読んだ道具の結果の token を引いたもの）は、確認役で最大約 60k token、作成役（モデル作成役）で約 74k token だった。確認役では 70k + 50k + 60k = 180k で、200k に 20k の余裕が残る。作成役のうち抽出役は、対象ごとの task を、資料の和集合がこの上限に収まる分だけ 1 体に詰める（確認役と同じ `packByUnion`。1 件で上限を超える対象は単独）。抽出役の往復で増える分は測っていない。モデル作成役の約 74k token を当てると 70k + 50k + 74k = 194k で、200k に 6k の余裕しか残らない（[architecture.md「未検証と限界」](architecture.md#未検証と限界)の詰め合わせ）。モデル作成役と、分割と計画の体は詰め合わせず、資料をこの上限で抑えない。どちらも最大の入力が既に 200k token 前後あり、他の task を足す余地が無い（[architecture.md「担当の起動」](architecture.md#担当の起動)の退けた案）。
- 余裕の限界: 2.48 は和の比で、間ごとの中央値（2.56）に近い値である。比が 10% 点の 1.77 の資料なら、120,000 バイトは約 68k token になり、70k + 68k + 60k = 198k で 200k に近づく。1 件で上限を超える unit は単独の束になり、上限で抑えないので（run ba04a7 の m-apply の unit は約 160KB）、比によっては 200k を超えうる（[architecture.md「未検証と限界」](architecture.md#未検証と限界)の詰め合わせ）。
- 前の値 100000 は coverage-audit の値を同じ値で持っていたもので、formal-method の資料では測っていなかった。今は formal-method の値として持ち、coverage-audit の値との一致は検査しない。

**鎖の上限の根拠**（`MODEL_CHAIN_MAX`・`PLAN_CHAIN_MAX`。値と根拠の正本はこの節）: 1 体の直列の鎖が `AGENT_BATCH_DEADLINE_MS` の期限に収まる長さにする。1 件の時間は run 4ff3f9 の worklog の mtime で実測した。
- 実測: モデル化は 1 件目が約 150 秒（立ち上がりを含む）、以後約 56 秒/件（30 分の期限で 80 件中 32 件を受理し、残りが `担当の失敗` になった）。計画は分割の担当が約 80 秒、以後約 20 秒/件（32 件で約 10.5 分）。
- 値: `MODEL_CHAIN_MAX` = 16 は 150 + 15 × 56 = 990 秒（約 16.5 分）、`PLAN_CHAIN_MAX` = 40 は 80 + 40 × 20 = 880 秒（約 14.7 分）。見積もりの 1.5 倍（1,485,000 ms・1,320,000 ms）が期限 1,800,000 ms に収まる。残りの余裕は、モデルごとの量の偏りと出し直し（`REVISE_ROUNDS_MAX`）に充てる。
- 値を 2 つ持つのは、1 件の時間が 2 つの段で約 2.8 倍違い、1 つの値で縛ると計画の段で起動が不要に増えるためである。上限以下の段は今どおり 1 体なので、小さい run で起動は増えない。
- 依頼の時間の上限が短く、呼び出しの期限が `AGENT_BATCH_DEADLINE_MS` より短いと、鎖は期限に収まらないことがある。残り時間から鎖を縮めることはしない（依頼が選んだ予算の内の話として扱う。[architecture.md「未検証と限界」](architecture.md#未検証と限界)）。

表の定数のうち `UNIT_MAX_BYTES`・`MODEL_CHAIN_MAX`・`PLAN_CHAIN_MAX` を除く値は、根拠を実測していない（この 3 つは上の根拠のとおり実測で決めた）。値を変えるときは、表の関係の検査を通す。

**検査に使える期限**: 担当の呼び出しの期限も道具の実行の期限も、run の期限 − 残す時間とする（残す時間は `REPORT_RESERVE_MS` の行）。この時点で実行中の道具は止め、終わり方は `stopped_by: "時間"`・`time_limit_hit: "依頼元"`（判定は `時間切れ`）とする。理由: 依頼元の時間の上限までに結果を返すには（SP-010・015）、集約と保存の時間をその上限の中に含めるしかない。そのため、検査に使える依頼元の時間の上限は、run の期限 − 残す時間である。

**時間の上限が小さい依頼**: 担当の呼び出しや道具の実行を出す時点で、上の期限が既に過ぎていれば、出さない。出さなかった担当の成果物は未作成、検査と道具を実行する確認は `未実行` になる。出さなかった独立検証者の unit と原因の分類は、[確認](artifact-formats.md#確認sp-004005012)と[担当の返り値](artifact-formats.md#担当の返り値)の「担当を出さなかった場合」のとおり（`確認できず`・`原因未確認`、確認した者は `cli`）。停止の理由は `時間の上限`（`stage` はその段）で、状態は `停止`。
- 理由: 期限の過ぎた担当や道具を出しても、返る前に止めることになり、結果は同じで時間だけを使う。1 秒の上限も受け付けたうえで（SP-001）、上限までに何もできなかったことを、上限に達した停止として返す（SP-010）。
- 残す時間を時間の上限の 1/4 までに抑えるのは、短い上限でも担当と道具に時間を回すためである。

`AGENT_BATCH_DEADLINE_MS` と `TOOL_TIME_LIMIT_MAX_S` は、依頼元が時間の上限を渡したかどうかによらず使う内部の上限なので、結果の `verified_scope.internal_time_limits` に値と「内部の上限」であることを出す（[成果物の形式](artifact-formats.md#検証した対象と範囲sp-001003004)）。
