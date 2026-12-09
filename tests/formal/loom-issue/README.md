# loom-issue の形式モデル

スキル issue（`plugins/loom/skills/issue/`）の発行・再開・同期の状態機械。設計は [issue の詳細設計の「形式モデル」](../../../plugins/loom/skills/issue/references/design.md#形式モデル)。

| ファイル | 中身 |
|---|---|
| `LoomIssue.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | cfg が書けない列の定数（`Two`・`One`） |
| `check.sh` | 正しいモデル（phase 2 つと 1 つ）・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/loom-issue/check.sh
```

`TLA2TOOLS` で `tla2tools.jar` の絶対パスを指す（`make setup-formal` が `tools/formal/` に置く）。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `NoDuplicate` | 同じ鍵の Issue を 2 つ作らない | `nosearch`（作る前に目印を探さない） |
| `NoActWithoutApproval` | 今の下書きの承認なしに作る・結ぶ・並べる・本文を直すをしない | `noapproval` |
| `NoTouchClosedOrEdited` | 閉じた Issue と人が直した本文を変えない | `noremotecheck`（直す前に今の本文と状態を読まない）、`noadoptunknown`（目印で採った本文が今の描画と違っても、その本文を記録にする） |
| `CompleteLinked` | GitHub の今の sub-issue で結ばれて並んでいない phase を残して complete にしない | `nocompletecheck`（記録の linked・ordered だけで完了を照らす） |
| `CompleteHasAll` | complete なら全ての Issue が記録と GitHub の両方にある | （正しいモデルで照らすだけ） |

証人 `W_SyncDone`・`W_DismissDone`・`W_AdoptDone`・`W_RelinkDone` は、設計の変更の後・人の本文を受け流した後・目印で Issue を採った後・人が sub-issue を外した後に、complete に届く道があることを示す（正しいモデルで破れることを確かめる）。

## 探索の範囲とモデルの外

- phase は 2 つ（と 1 つ）、落ちは 2 回まで、設計の変更は 1 回（版 1 → 2）。人の操作（本文を直す・閉じる）はどの時点でも起きる。親から外す・並べ替えるは run の中で起きる。`Order` は定数なので、設計の変更で位相順が変わる場合と、1 つの phase の位置がずれたときに他の phase の並びも崩れることはモデルに無い。並べる手順の収束は `render.test.mjs` の `orderMoves` の全ての並べ替えのテストで見る。
- モデルの外: GitHub の一覧の遅れ（作った直後に目印が見つかることは仮定する）、`gh` の失敗の種類、answer が利用者から来たこと、消えた phase（`removed`）の問い、問いが残らなくなった後に止まりを外すことと呼ぶ側（loom の plan）への受け渡し。これらは `plugins/loom/skills/issue/scripts/flow.test.mjs` とレビューで見る。
