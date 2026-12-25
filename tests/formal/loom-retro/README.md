# loom-retro の形式モデル

loom/retro の再発を止める提案（報告の改善案）と、司令塔の判断を手がかりにする流れ（loom の `decide` が台帳の出来事を先に作り、判断ログの行を後に書く → retro が `decision_` の出来事を、悪かった出来事に数えずに問いの事実へ添える）の形式モデル。設計は [loom の設計「retro」](../../../docs/design/loom.md)と [retro の設計「再発を止める提案（#332）」](../../../plugins/loom/skills/retro/references/design.md)。

| ファイル | 中身 |
|---|---|
| `LoomRetro.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
TLA2TOOLS="$PWD/tools/formal/tla2tools.jar" tests/formal/loom-retro/check.sh
```

`make formal-loom-retro`（`make check` に含む）と CI の `formal-loom-retro` job も同じ検査を流す。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `RowHasEvent` | 判断ログの行は、台帳に出来事があるときだけある（出来事が先） | `rowfirst` |
| `NoDecisionInFailures` | 判断は悪かった出来事に数えない | `decisionasfailure` |
| `PreventOnlyAccepted` | 提案は受理した原因にしか付かない | `preventunaccepted` |
| `PreventHasEvidence` | 提案の落ちたはずの過去の出来事は、問いの事実（出来事・判断）の中にある | `noevidencecheck` |
| `PreventHasWhy` | 構造より下の層を選ぶなら why_not_higher がある | `nowhy` |
| `PreventHasSignal` | 深掘りが要った原因の提案は cheap_signal を持つ | `nosignal` |

証人 `W_*` は、提案が載る・深掘りの提案が載る・構造より下の層が載る・判断ログの行が書かれる、道があることを示す。

## 探索の範囲とモデルの外

- 原因は 2 つ、判定は受理か退けるか・提案（なし、または層 2 つ × 過去の出来事の有無 × why・深掘り・信号の有無）の全ての組。判断は 1 つ。
- モデルの外: 不正な提案だけを落として理由を `rejected_improvements` に出す経路（モデルでは guard で選ばれない形として表す。`runs-cli.test.mjs`）、`decide` が 1 つの保存で呼び出し元の変更も確定すること（`log.test.mjs`）、判断ログの式文字の無害化（`ledger/scripts/log.test.mjs`）、提案の形の細かい検査（`prevent.test.mjs`）、層の順序の 5 段（モデルは構造とそれより下の 2 段に畳む）、提案の内容が妥当か（機械で確かめられない。限界は retro の設計）。
