# loom-stage-driver の形式モデル

loom P2 の段の driver（`stageStep`）の状態遷移の形式モデル。規則の正本は仕様（[run](../../../docs/specifications/loom-p2-run.md)・[driver](../../../docs/specifications/loom-p2-driver.md)・[子](../../../docs/specifications/loom-p2-children.md)）、理由は [loom P2: 共通の段の driver と `test`・`impl` の段](../../../docs/design/loom-p2-stage-driver.md)（以下 SD）。

| ファイル | 中身 |
|---|---|
| `LoomStageDriver.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外し、定数 `Scope` で環境が起こせることの組を選ぶ |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル（Scope ごと）・証人・変異を TLC で流し、合否を返す |

```bash
TLA2TOOLS="$PWD/tools/formal/tla2tools.jar" tests/formal/loom-stage-driver/check.sh
```

`make formal-loom-stage-driver`（`make check` に含む）と CI の `formal-loom-stage-driver` job も同じ検査を流す。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## モデルとの対応

- driver の 1 回の `step` は、黒板と環境から返り値と書き込みを決める純関数 `Decide(fid)` とする（`fid` は `--failed` の id、0 は渡さない）。`LOOM_RUN`・todo・`end` と返り値は 1 回の `Write` で書く。照らす順は SP-LOOMP2DRIVER-048 のとおり（`end` → goal → refs → `--failed` → 部分の進め方）。
- `calls` の列は持たない。今の呼び出し `drv.cur` と、手の中の集計 `drv.pass` に畳む。`pass.sigs` は、その鍵の手の部分の `sig` の集合。呼び直しは周を進めるので、1 つの鍵の手は 1 回だけ返る（`drv.hands` は今の周で始めた手の集合）。
- 子・利用者・対象の編集は環境の行動として、非決定に選ぶ。
  - `ChildRun`: 子が今の呼び出しを流す。記録を書く部分の verify は、記録を書くか止まるかのどちらか一方だけを起こす（SP-LOOMP2CHILD-017）。
  - `Answer`: 利用者が `needs_input` に答える。子は同じ呼び出しを `next` で続ける（SP-LOOMP2DRIVER-014）。
  - `StepFailed`: 呼ぶ側が子の CLI の失敗を知らせる。部分が終わった後の知らせも起こす。
  - `Edit`: 照らす対象の指紋が変わる。
  - `ChangeFrame`・`ChangeGoal`・`ChangeRef`: 枠・goal・refs が変わる。
  - `Expand`: 新しい run を始める。
- 子の status（`st`）は run をまたいで残る。`grun`（流した run）は幽霊で、driver は読まない。
- 指摘は 1 つの記録に 1 種類へ畳む。
  - `light`（medium・low）、`heavy`（block・high）
  - `goal`（層 goal）、`up`（上流の層）、`unpl`（持ち主の無い層）
  - `bad`（`path` が渡した対象に無い）
  - 機械検査の失敗は今の段の層の `heavy`
  - 再現の要る指摘は、LLM の結果の `nr` として持つ。
- 段は `test` → `impl` の 2 つで、部分は手の表（SP-LOOMP2DRIVER-012・013）のとおり。
  - `test` の手 4 は機械が 2 つ（`before`・`ids`）で、再現が無い。
  - `impl` の手 4 は `full` → LLM → 再現 → 記録。

## 性質と仕様の対応

規則は仕様の ID で引く。SD の列は理由のある節。

| # | 不変条件 | 意味 | 仕様の ID | SD の節（理由） | 落とす変異（`Mut`） |
|---|---|---|---|---|---|
| 1 | `RoundsAtMost2` | 周は 2 を超えない（呼び直しも周を使う） | SP-LOOMP2DRIVER-005・036・046 | 手の中の順と周の終わり、mode の流れとの両立 | `round3`（周 2 の block・high で周 3 へ） |
| 1 | `RoundLimitStops` | 周 2 が block・high で終われば、終わる返し `round_limit` | SP-LOOMP2DRIVER-036・038 | 周の後 | `noroundlimit`（周 2 の block・high を合格にする） |
| 1 | `NoGenerateAfterOwnFindings` | 手 2 に今の段の指摘が出た周では手 3 を返さない（周 2 の medium・low だけは開示して手 3 へ） | SP-LOOMP2DRIVER-020・035 | 手の中の順と周の終わり | `generateanyway` |
| 2 | `StopsHaveEnd` | 終わる返しと `complete` には `end` があり、答えて続く問いには `end` が無い | SP-LOOMP2DRIVER-006〜008 | 規則 2 | `inputwritesend`（問いで `end` を書く）、`returnnoend`（`upstream` を `end` 無しで返す） |
| 2 | `EndStable` | `end` の後の step は何も書かず、`end` を書いた時と同じ返り値を返す（`--failed` も、goal の変化も） | SP-LOOMP2DRIVER-045・048 | 手の進め方 | `stepafterend`（`end` の確かめより前に goal の版を比べる） |
| 3 | `IdsUnique` | 呼び出しの id は黒板の中で一意（run をまたいで続きから振る） | SP-LOOMP2DRIVER-001 | 規則 1 | `resetids`（run ごとに c1 から振る） |
| 3 | `DoneOnlyRan` | 終わったと判定した部分は、その run で子が実際に流した（前の run・前の id の complete を取り違えない） | SP-LOOMP2DRIVER-003・004 | 規則 1 | `resetids`、`staleok`（id を見ずに complete を終わりとする） |
| 3 | `FailedOnlyCurrent` | `child_failed` は今の呼び出しの知らせからだけ書く | SP-LOOMP2DRIVER-025 | 手の進め方 | `failedanyid`（前の id の `--failed` を受ける） |
| 3 | `FailedOnlyUndone` | 部分が終わった後の `--failed` を `child_failed` にしない（`--failed` の無い step と同じ） | SP-LOOMP2DRIVER-025 | 手の進め方 | `failedafterdone`（終わった部分の知らせで `child_failed` を書く） |
| 3 | `ChildInputMatches` | 子が流れる run の入力は、子の台帳が `init` で受けた入力と同じ（違う入力の run は始めない） | SP-LOOMP2RUN-007・009 | run を始める | `acceptinput` |
| 3 | `RunGoalSame` | 1 つの黒板の run は全て同じ goal の版で始まる（goal を直したら新しい黒板） | SP-LOOMP2RUN-007・023 | run を始める | `acceptgoal`（違う goal の版の `expand` を受ける） |
| 4 | `ReproOnce` | 再現は 1 つの鍵（1 つの周の手 4）に 1 回だけ | SP-LOOMP2DRIVER-017・018 | 手の中の順と周の終わり | `reproagain`（残れば 2 回目を返す） |
| 4 | `OneReturnPerKey` | 1 つの鍵の手は 1 回だけ返す（呼び直しは同じ周の手を返し直さず、周を進める） | SP-LOOMP2DRIVER-005 | 規則 1 | `recallsameround`（呼び直しで同じ周の手を返し直す） |
| 4 | `PassBounded` | 1 巡で返す呼び出しは手の部分の数を超えない（止まらない経路が無い） | SP-LOOMP2DRIVER-018 | 手の中の順と周の終わり | `reprountil`（残る限り再現を返す） |
| 4 | `NoUnprovenInRecord` | 再現の後に残る再現の要る指摘は記録に入れない | SP-LOOMP2DRIVER-018、SP-LOOMP2CHILD-020 | 手の中の順と周の終わり | `recordleftover` |
| 4 | `UnprovenDisclosed` | 残った指摘があれば、止まりの返り値の `disclosures` に出る | SP-LOOMP2DRIVER-043 | 開示 | `nodisclose` |
| 5 | `NoStaleConclusion` | 手を終えて周の後へ進むとき、その鍵の全ての部分の `sig` が今の指紋と同じ（違えば呼び直す） | SP-LOOMP2DRIVER-005・026 | 規則 1、手の進め方 | `lastsigonly`（最後の部分の `sig` だけと比べる） |
| 5 | `FrameFixed` | 同じ（段・入り）の呼び出しは全て同じ枠で流れる（後の周で枠が違えば `frame_changed`） | SP-LOOMP2DRIVER-039 | 枠の固定 | `replaceframe`（作り直した枠に差し替えて続ける） |
| 6 | `MachineFirst` | 機械の記録に指摘があれば、その手の LLM・再現・記録を返さない | SP-LOOMP2DRIVER-016 | 手の中の順と周の終わり | `llmafterfail` |
| 6 | `AllMachinesRun` | 機械の部分は全て流す（1 つが落ちても残りを流す） | SP-LOOMP2DRIVER-015 | 手の中の順と周の終わり | `stopfirstmachine` |

止まらない経路が無いことは、次の 2 つで示す。
- `PassBounded`: 1 巡で返す呼び出しは手の部分の数を超えない。
- 探索の有限性: 新しい呼び出しを返すたびに `nextId` が 1 増え、TLC が各 Scope の状態を全て探して終わる。呼び直しは周を使うので、`recall` の Scope で指紋を 2 回変えると周 2 の呼び直しが `round_limit` で止まる（`W_RecallLimit`）。止まるのは環境しだいでなく、周の上限で決まる。

step は `Decide` が全域の関数なので、どの状態でも取れる（構成から）。TLC の deadlock 検査は、そのため何も照らさない。問いで止まった後に答えて先へ進めることは、`W_AnsweredComplete` が 1 つの経路で示すだけで、「どの問いもいずれ続く」（活性）は照らしていない（「モデルの外」）。

証人 `W_*` は、各状態に届く道があることを示す。

- 止まり方: `round_limit`・`upstream`・`goal_layer`・`unplaceable`・`bad_record`・`child_failed`・`child_limit`・`child_blocked`・`goal_changed`・`ref_changed`・`frame_changed`・`complete` の各終わり。
- 周 2 の medium・low を開示して合格する（`W_Round2Pass`）。周 2 の medium・low の後に手 3 を返す（`W_GenerateRound2Light`）。
- 機械の失敗で LLM を返さずに周が終わる（`W_MachineEnd`）。
- 再現を返す。残った指摘を開示する。
- 問いで止まる。答えた後に `complete` まで進む。`end` の後に step を呼ぶ。部分が終わった後の `--failed` で先へ進む（`W_FailedAfterDone`）。
- run-2 で呼び出しを返す。run-2 の部分の子の status に前の run の complete が残る（`W_StaleStatus`。id を続きから振らないと取り違える状態）。違う入力の `expand` を拒む。goal の版が違う `expand` を拒む（`W_GoalRejected`）。
- 呼び直す。最後の部分の `sig` は今と同じで、前の部分の `sig` だけが違うときに呼び直す（`W_RecallMid`。`lastsigonly` を区別する状態）。周 2 の呼び直しで `round_limit` に届く（`W_RecallLimit`）。

## 探索の範囲

全ての環境の行動を 1 つの探索に入れると、10 分で約 8.6×10^7 の状態を見つけても待ち行列が増え続け、終わらなかった（止めた）。そのため、`Scope` で環境が起こせることの組を分ける。正常は 4 つの Scope の全てで、全ての不変条件を照らす。

| Scope | run | LLM の指摘 | 再現の要る指摘 | 子の止まり・`--failed` | goal・refs の変化 | 枠の変化 | 指紋の変化 |
|---|---|---|---|---|---|---|---|
| `flow` | 1 | 7 種の全て | あり | なし | なし | なし | なし |
| `stops` | 1 | `none`・`light`・`heavy`・`up` | あり | あり（問いは 1 回まで。部分が終わった後の `--failed` を含む） | 各 1 回 | なし | なし |
| `runs` | 2 | `none`・`heavy`・`up` | なし | なし | goal だけ、`end` の後に 1 回 | なし | なし |
| `recall` | 1 | `none`・`light`・`heavy` | あり | なし | なし | 1 回 | 2 回 |

全ての Scope に共通する範囲は次のとおり。

- 段は `test`・`impl` の 2 つ。周は 2 まで。
- 機械検査は通るか落ちるかの 2 通り。
- 再現の結果は確かめた・退けた・未実証の 3 通り。
- 入力は 2 通り。

正常の状態数（distinct）は、`flow` で約 3.1 万、`stops` で約 232 万、`runs` で約 54 万、`recall` で約 113 万。正常の 1 つの Scope は手元で 20 秒以内に終わる。

Scope をまたぐ組み合わせは照らしていない。

- 指紋の変化と子の止まりが同じ run で起きる場合。
- run-2 で呼び直す場合。
- run-2 で LLM の 7 種の全てが出る場合。

指紋の変化は run の全体で 2 回までにしている。周 1 と周 2 の呼び直しに届けば、3 回目以降の変化は周を進められずに `round_limit` で止まる経路と同じなので、増やしても新しい振る舞いは無い。

## モデルの外

- `boardProblems`（P1 の B1〜B6）、外した段（`skipped`）と `revive`、todo の展開の機械検査（T1〜T3）。モデルは段を外さず、黒板は常に崩れていない。`board` の終わりは照らさない。そのため、呼び直した周の記録が `boardProblems` と食い違う点（TBD-SLOOMP2DRIVER-002）は、モデルでは見えない。
- 並べ直し（`reorders` を書くこと。P3）。P2 は `upstream` で終わるので、入りは常に 1。
- 手を持たない段（`no_stage`）、`check` の段。
- 規則 3 の引用と path の照合の中身。path の所属の外れは記録の `bad` に畳む。
- 指摘の件数と鍵、`openFindings` の並び、`classifyFindings` の分け方の中身（根拠の段など）。`claim_kind` の集合（SP-LOOMP2CHILD-039）は、指摘の種類を畳んでいるので照らさない。
- 開示の 1・3・4 の中身。モデルの開示は、再現の要る指摘が残ったか（2）だけを見る。
- `implKey`・`contractText`・指紋の計算の中身。モデルの指紋は版の数。
- 返すコマンドの中身（始めのコマンドか子の `next` か。SP-LOOMP2DRIVER-014）。モデルは呼び出しの id だけを返す。
- `expand` が落ちた後の書き直し（SP-LOOMP2RUN-010）と、todo を値で書く途中の落ち（SP-LOOMP2DRIVER-027）。step の後の落ちは、`EndStable`（end の後の step が同じ返り値を返す）だけで照らす。
- mode の流れとの両立（SD「mode の流れとの両立」）。
- 活性（問いに答えればいずれ続く、子がいずれ流す など）。モデルは安全性の不変条件と証人だけを照らす。

## SD の穴をどう閉じたか

モデルを書いて見つかった SD の食い違いと穴（commit `bee5c3f2` の版の 1〜7 と、`goal_version` の違う `expand`）は、次のとおり仕様で閉じた。

| # | 穴 | 決めたこと | 仕様の ID | モデル |
|---|---|---|---|---|
| 1 | 「生成しない周」と周の後の表の食い違い | 表が正。周 2 で手 2 が medium・low だけなら開示して手 3 へ。「周」の定義を直した（要求の用語、SD の用語と「設計文書から変えた点」の 14） | SP-LOOMP2DRIVER-020・035 | `NoGenerateAfterOwnFindings`・`W_GenerateRound2Light` |
| 2 | 呼び直しに上限が無い | 呼び直しも周を 1 つ使う。周 1 なら周 2 の手 1、周 2 なら `round_limit`（`findings`・`disclosures` は SP-LOOMP2DRIVER-043・044 のとおり）。新しい上限は足さない（2026-12-16 の利用者の決定） | SP-LOOMP2DRIVER-005・036・038 | 呼び直しを `StartRound(…, 2)` か `round_limit` に変えた。`OneReturnPerKey`・`recallsameround`・`W_RecallLimit`、`recall` の指紋の変化を 2 回にした |
| 3 | 呼び直しの後の再現の回数 | 再現は 1 つの鍵（1 つの周の手 4）に 1 回。`reproResults` は同じ鍵の結果だけを選ぶ（呼び直しは周を進めるので、前の周の結果は鍵が違う） | SP-LOOMP2DRIVER-017・018、SP-LOOMP2CHILD-025 | `ReproOnce`（`drv.pass` は鍵ごと） |
| 4 | 記録を書く部分の終わりと止まりの順 | verify の `before`・`full` は、止まる呼び出しでは記録を書かず、complete の時だけ書く。答えた後は同じ id で `verify next` を返す | SP-LOOMP2CHILD-017・038、SP-LOOMP2DRIVER-014 | `ChildRun` は記録か止まりの一方だけ（変更なし） |
| 5 | 機械の失敗で早く終えた手の照合 | 当てる | SP-LOOMP2DRIVER-005・026 | `HandDone`（変更なし） |
| 6 | 今の部分が complete の後の `--failed` | `child_failed` にせず、`--failed` の無い step と同じに扱う | SP-LOOMP2DRIVER-025 | `StepFailed` の制限を外し、`FailedO` を直した。`FailedOnlyUndone`・`failedafterdone`・`W_FailedAfterDone` |
| 7 | `end` の確かめと前提の比べの順 | `end` → goal → refs → `--failed` → 部分の進め方 | SP-LOOMP2DRIVER-048（040・042・045 が参照） | `Decide`（変更なし）・`EndStable` |
| — | `goal_version` の違う `expand` | 拒む（goal を直したら新しい黒板。子の台帳も `init` の時の goal の版を持つ） | SP-LOOMP2RUN-007・023 | `Expand` が拒む。`RunGoalSame`・`acceptgoal`・`W_GoalRejected` |

残った問いは TBD-SLOOMP2DRIVER-002（呼び直した周の記録と `boardProblems`）と TBD-RLOOMP2-002（PR-LOOMP2-011 の文面）。
