# loom-numeric の形式モデル

loom の playbook の数値の基準の流れ（`impl` の手 4 の `full` の測定 → 手の確定 → 差し戻し・開示つきの完了）。設計は [verify の詳細設計の「段の実装の後の実行」](../../../plugins/loom/skills/verify/references/design.md#段の実装の後の実行)。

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
| `SettledRowFresh` | 手の確定には、今の実装の鍵を持つ行が要る | `norowkey`（鍵を照らさず行があれば足りる） |
| `DoneNotFailed` | 未達・悪化のまま complete にしない | `noverdictcheck` |
| `DoneDisclosed` | 判断不能（吟味が sound でないものを含む）の complete は、必ず開示を伴う | `nodisclose` |
| `DoneSettledCurrent` | 確定の後に実装が変われば、確定済みとみなさない | `nosettledcheck` |

証人 `W_*` は、改善で complete・判断不能を開示して complete・実装が変わった後に complete・確定した手が古くなる・差し戻しの上限で blocked に届く道があることを示す。

## 探索の範囲とモデルの外

- 実装の鍵は 3 まで（差し戻しと、差し戻し以外の実装の変更の両方で上がる）。
- モデルの外: `fix` の手 3 の変更前の測定、定義の照合（`tests/loom-full-stage.test.mjs`）、判断不能の理由の種類と判定の中身（`numeric.test.mjs`・`numeric-flow.test.mjs`）、判定役の吟味の中身、mode の run（判断不能を利用者が受け入れるまで止まる）。
