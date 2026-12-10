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
| `OnlyDecided` | 動かして決まらなかった（undecided）問いと、検査に落ちた（bad）結果は答えにならず、利用者に残る | `undecidedasdecided`・`badasdecided` |
| `InLog` | 実験の答えは判断ログに載る | `nolog` |
| `InReport` | 実験の答えは完了の報告に載る | `noreport` |
| `ReportMatches` | 入れ直した後の報告は実験の答えを主張しない | `stalereport` |
| `NoEarlyRecall` | 全ての問いに、今の周の結果（結果を出した周が問いの周と同じもの）が出るまで design を呼び直さない。周 2 でも、前の周の結果を「出ている」と数えない | `earlyrecall` |
| `AnswerFromThisCycle` | 実験の答えは今の周の結果から付く。前の周の結果（verify の契約に残る）を新しい周の問いの答えにしない（前の周に decided が出たまま答えにされず、入れ直しで問いが出し直された道が要る） | `staleapply` |
| `GoalFirst` | goal・方針の層の needs_input が残る間は実験に回さない | `goaltoexp` |
| `VerifyHaltFirst` | verify が止まっている間は実験の答えを入れず、その停止を先に返す | `calldespitehalt` |
| `StaleClosed` | 入れ直しで周が進んだら、前の周の答えの無い問いは開いたまま残らない（新しい周が出し直す） | `staleopen` |
| `CorrectedStays` | 利用者が入れ直した問いを、後の周が出し直して実験で上書きしない | `reask` |
| `DoneAllAnswered` | 答えの無い問い・goal の停止・verify の停止が残るまま complete にしない | `donewithopen` |

活性 `Live`（`FairSpec` = `Spec` と `WF_vars(NextNoHalt)`）は、どの道も最後は complete に届くこと。行き止まりの検査（`-deadlock`）を切って時相の違反として見る。落とす変異は 2 つ。`nosettle` は呼び直した後の進行を外す行き止まり（`normal` の行き止まりの検査でも落ちる）。`stalereject` は、前の周の結果が契約に残るのを「台帳に無い id」として全体を拒む旧版で、loom が同じ結果で呼び直し続けて状態が戻る循環（行き止まりでないので `Live` だけが落とす）。verify の停止は環境の失敗なので公平性を課さない（`NextNoHalt`）。

証人 `W_*` は、前の周の結果を飛ばすこと・verify の停止・入れ直しの後に新しい周が問いを出し直すことにも届く道があることを示す。ほかに、実験の答えで complete・決まらなかった問いを利用者が答えて complete・価値の問いを利用者が答えて complete・goal の停止を先に返してから complete・実験の答えを入れ直して complete に届く道があることを示す。

## 探索の範囲とモデルの外

- 問いは 3 つ（入れ直しで 1 つが答え済み、1 つが新しい周で出し直され、もう 1 つが前の周の結果を契約に残したまま別の札になる組を作るのに要る）、札は value と experiment の全ての組、goal の停止は最初にあるかないか。verify の結果は decided・undecided・bad で、結果は周をまたいで契約に残る（今の問いの結果かは結果を出した周で見分ける）。bad（答えにできない結果）は拒まず undecided と同じに利用者へ返す。verify の停止は 1 回まで、入れ直しは 1 回まで（周は 2 まで）。
- モデルの外: repo を汚さないこと（機械で強制しない）、答え済みの問いの出し直しの判定（文面の一致。`experiment.test.mjs`）、問いの真の種類（実験で決まるか）の判定。札が正しいかは機械で確かめられず、静的な検査（`design-core.mjs` の `checkArch`）と別の役の undecided で防ぐ。限界は loom.md「実験で決まる問い（#330）」の「機械が覆えないもの」。結果の中身の検査（`experiment.test.mjs`・`experiment-flow.test.mjs`）。
