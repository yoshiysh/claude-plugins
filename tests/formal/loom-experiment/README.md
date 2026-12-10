# loom-experiment の形式モデル

loom の実験で決まる問いの流れ（design が問いに種類をつけて needs_input → goal の停止を先に返す → experiment の問いだけ verify の実行役が動かす → design へ呼び直して答えにする → 決まらなかった問いと価値の問いは利用者が答える → 実験の答えは判断ログと報告に残り、入れ直して直せる）。設計は [loom の設計「実験で決まる問い（#330）」](../../../docs/design/loom.md)。

| ファイル | 中身 |
|---|---|
| `LoomExperiment.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/loom-experiment/check.sh
```

`make formal-loom-experiment`（`make check` に含む）と CI の `formal-loom-experiment` job も同じ検査を流す。`TLA2TOOLS` で `tla2tools.jar` の絶対パスを指す（`make setup-formal` が `tools/formal/` に置く）。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `OnlyExperimentLabel` | 実験の答えは experiment の札の問いにしか付かない（価値の問いは実験に回さない） | `nolabelcheck` |
| `HasEvidence` | 実験の答えは根拠（証拠）つき | `noevidence` |
| `OnlyDecided` | 動かして決まらなかった（undecided）問いは答えにならず、利用者に残る | `undecidedasdecided` |
| `InLog` | 実験の答えは判断ログに載る | `nolog` |
| `InReport` | 実験の答えは完了の報告に載る | `noreport` |
| `ReportMatches` | 入れ直した後の報告は実験の答えを主張しない | `stalereport` |
| `NoEarlyRecall` | 全ての問いの結果が出るまで design を呼び直さない | `earlyrecall` |
| `GoalFirst` | goal・方針の層の needs_input が残る間は実験に回さない | `goaltoexp` |
| `DoneAllAnswered` | 答えの無い問いと goal の停止が残るまま complete にしない | `donewithopen` |

証人 `W_*` は、実験の答えで complete・決まらなかった問いを利用者が答えて complete・価値の問いを利用者が答えて complete・goal の停止を先に返してから complete・実験の答えを入れ直して complete に届く道があることを示す。

## 探索の範囲とモデルの外

- 問いは 2 つ、札は value と experiment の全ての組、goal の停止は最初にあるかないか。
- モデルの外: 問いの真の種類（実験で決まるか）の判定。札が正しいかは機械で確かめられず、静的な検査（`design-core.mjs` の `checkArch`）と別の役の undecided で防ぐ。限界は docs の「機械が防げない範囲」。結果の中身の検査（`experiment.test.mjs`・`experiment-flow.test.mjs`）。
