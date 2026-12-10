# loom-numeric の形式モデル

loom の数値の基準の流れ（update の設計の前の基準側の行 → 判断不能の受け流し → 実装の後の行 → 差し戻し・complete）。設計は [verify の詳細設計の「数値の判定（#329）」](../../../plugins/loom/skills/verify/references/design.md)。

| ファイル | 中身 |
|---|---|
| `LoomNumeric.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/loom-numeric/check.sh
```

`make formal-loom-numeric`（`make check` に含む）と CI の `formal-loom-numeric` job も同じ検査を流す。`TLA2TOOLS` で `tla2tools.jar` の絶対パスを指す（`make setup-formal` が `tools/formal/` に置く）。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `BaseKeyFresh` | 設計へ進むとき、基準側の行は今の goal の版の鍵を持つ | `nobasekey`（鍵を照らさず行があれば足りる） |
| `BaseSoundOrDismissed` | 基準側が判断不能なら、人が受け流すまで設計へ進まない | `nobasehalt` |
| `DoneAfterFresh` | complete の行は今の実装の鍵を持つ（古い測定を合格にしない） | `noafterkey` |
| `DoneNotFailed` | 閾値に当たる・悪化のまま complete にしない | `noverdictcheck` |
| `DoneNotUnjudged` | 判断不能（吟味が sound でないものを含む）は、受け流しがなければ complete にしない | `noafterhalt` |

証人 `W_*` は、改善で complete・判断不能を受け流して complete・差し戻しの後に complete・基準側を受け流して設計へ・goal の版が変わった後に設計へ・差し戻しの上限で blocked に届く道があることを示す。

## 探索の範囲とモデルの外

- goal の版の変更は設計へ進む前に 1 回（phase が base の間のいつでも。基準側の行を作った後を含む）、実装の鍵は 3 まで（差し戻しと差し戻し以外の実装の変更の両方で上がる）。
- モデルの外: create（基準側の測定がなく、閾値だけで合否を決める）、判断不能の理由の種類と判定の中身（`numeric.test.mjs`・`numeric-flow.test.mjs`）、判定役の吟味の中身、`--measure` の束ね（`tests/loom-router.test.mjs`）。
