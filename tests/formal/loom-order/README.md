# loom-order の形式モデル

loom の方式設計の対案の関門（#331）と、implement の単位の並び。設計は [design の「方式設計の対案と不確かな単位（#331）」](../../../plugins/loom/skills/design/references/design.md) と [docs/design/loom.md](../../../docs/design/loom.md)。

| ファイル | 中身 |
|---|---|
| `LoomOrder.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/loom-order/check.sh
```

`make formal-loom-order`（`make check` に含む）と CI の `formal-loom-order` job も同じ検査を流す。`TLA2TOOLS` で `tla2tools.jar` の絶対パスを指す（`make setup-formal` が `tools/formal/` に置く）。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `GateOK` | 受理した方式設計は、単位が 2 つ以上なら異なる 2 案、1 つ以下なら案が 0 件 | `noalt`（案の数を見ない）、`samealt`（2 案が同じでも通す）、`oneunitalt`（単位 1 つに案があっても通す） |
| `DepsOK` | 着手した単位の依存先は全て着手済み | `nodeps`（依存を見ず不確かさだけで選ぶ） |
| `GreedyOK` | 選んだ単位は、準備ができた単位の中で eff・自分の不確かさ・id の順に最良（eff は自分と推移的に依存する未実装の単位の最も高い段） | `noeff`（自分の段だけ）、`lowfirst`（eff の低い方）、`idonly`（id 順だけ） |

行き止まりが無いこと（全単位が着手される）は TLC の deadlock 検査が見る。

証人 `W_*` は、不正な提出が拒まれる・単位が 2 つ以上の提出が通る・単位が 1 つの提出が通る・id 順と違う並びになる・自分の段が高い単位より低い単位が先に着手される（前提の引き上げ）・全単位が着手されるに届く道があることを示す。

## 探索の範囲とモデルの外

- 単位は 4 つ。依存は自分より小さい id だけ（全ての有向非巡回の形）。不確かさは単位ごとに 3 段の全ての組。関門の入力は単位数（1 と 2 以上）・案の数（0〜2）・2 案が同じか。
- 1 単位ずつ着手する。束（`packUnitsTo`）・波の上限・並列の `claim` は純関数 `implOrder` の外で、モデルの外（`implement/scripts/order.test.mjs` が束と波への効きを見る）。
- 選んだ案の `units` が提出した単位の集合と一致すること・案の欄が空でないこと・`lost_on` の形は関門の入力の `Valid` に畳んでいる。個別の拒否は `design/scripts/alternatives.test.mjs`。
- モデルの外: 案が本当に異なるかと不確かさの段の妥当（役の判断。機械で判定できない）。
