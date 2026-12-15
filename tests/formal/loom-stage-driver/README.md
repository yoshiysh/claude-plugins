# loom-stage-driver の形式モデル

loom P2 の段の driver（`stageStep`）の状態遷移の形式モデル。設計は [loom P2: 共通の段の driver と `test`・`impl` の段](../../../docs/design/loom-p2-stage-driver.md)（以下 SD）。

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

- driver の 1 回の `step` は、黒板と環境から返り値と書き込みを決める純関数 `Decide(fid)` とする（`fid` は `--failed` の id、0 は渡さない）。`LOOM_RUN`・todo・`end` と返り値は 1 回の `Write` で書く。
- `calls` の列は持たない。今の呼び出し `drv.cur` と、手の中の集計 `drv.pass` に畳む。`pass.sigs` は、最後に初めから返し直した後のその手の部分の `sig` の集合。
- 子・利用者・対象の編集は環境の行動として、非決定に選ぶ。
  - `ChildRun`: 子が今の呼び出しを流す。
  - `Answer`: 利用者が `needs_input` に答える。
  - `StepFailed`: 呼ぶ側が子の CLI の失敗を知らせる。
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
- 段は `test` → `impl` の 2 つで、部分は手の表のとおり。
  - `test` の手 4 は機械が 2 つ（`before`・`ids`）で、再現が無い。
  - `impl` の手 4 は `full` → LLM → 再現 → 記録。

## 性質と SD の対応

SD の版は `git rev-parse HEAD:docs/design/loom-p2-stage-driver.md` = `78a89dda25245f583b64181bbb30d4431f41eb95`。行番号はこの版のもの。仕様（`docs/specifications/`）の ID ができたら、右端の列を埋める。

| # | 不変条件 | 意味 | SD の節（行） | 落とす変異（`Mut`） | 仕様の ID |
|---|---|---|---|---|---|
| 1 | `RoundsAtMost2` | 周は 2 を超えない | 周の後（L443-457）、段の流れの上限（L527） | `round3`（周 2 の block・high で周 3 へ） | |
| 1 | `RoundLimitStops` | 周 2 が block・high で終われば、終わる返し `round_limit` | 周の後（L455）、終わる返しの理由（L466） | `noroundlimit`（周 2 の block・high を合格にする） | |
| 1 | `NoGenerateAfterOwnFindings` | 手 2 に今の段の指摘が出た周では手 3 を返さない（周 2 の medium・low だけは開示して手 3 へ） | 手の中の順（L148）、周の後（L452-454） | `generateanyway` | |
| 2 | `StopsHaveEnd` | 終わる返しと `complete` には `end` があり、答えて続く問いには `end` が無い | 規則 2（L61-68） | `inputwritesend`（問いで `end` を書く）、`returnnoend`（`upstream` を `end` 無しで返す） | |
| 2 | `EndStable` | `end` の後の step は何も書かず、`end` を書いた時と同じ返り値を返す（`--failed` も、goal の変化も） | 段の driver（L412） | `stepafterend`（`end` の確かめより前に goal の版を比べる） | |
| 3 | `IdsUnique` | 呼び出しの id は黒板の中で一意（run をまたいで続きから振る） | 規則 1（L47-48） | `resetids`（run ごとに c1 から振る） | |
| 3 | `DoneOnlyRan` | 終わったと判定した部分は、その run で子が実際に流した（前の run・前の id の complete を取り違えない） | 規則 1（L48、L54-57） | `resetids`、`staleok`（id を見ずに complete を終わりとする） | |
| 3 | `FailedOnlyCurrent` | `child_failed` は今の呼び出しの知らせからだけ書く | 段の driver（L413）、手の進め方 3（L433） | `failedanyid`（前の id の `--failed` を受ける） | |
| 3 | `ChildInputMatches` | 子が流れる run の入力は、子の台帳が `init` で受けた入力と同じ（違う入力の run は始めない） | run を始める（L190-203） | `acceptinput` | |
| 4 | `ReproOnce` | 再現は 1 つの手（呼び直しの後の 1 巡）に 1 回だけ | 手の中の順（L141） | `reproagain`（残れば 2 回目を返す） | |
| 4 | `PassBounded` | 1 巡で返す呼び出しは手の部分の数を超えない（止まらない経路が無い） | 手の中の順（L141「新しい上限は足さない」） | `reprountil`（残る限り再現を返す） | |
| 4 | `NoUnprovenInRecord` | 再現の後に残る再現の要る指摘は記録に入れない | 手の中の順（L141、L144-146） | `recordleftover` | |
| 4 | `UnprovenDisclosed` | 残った指摘があれば、止まりの返り値の `disclosures` に出る | 開示（L500） | `nodisclose` | |
| 5 | `NoStaleConclusion` | 手を終えて周の後へ進むとき、その巡の全ての部分の `sig` が今の指紋と同じ（違えば呼び直す） | 規則 1（L58-59）、手の進め方 4.1（L435） | `lastsigonly`（最後の部分の `sig` だけと比べる） | |
| 5 | `FrameFixed` | 同じ（段・入り）の呼び出しは全て同じ枠で流れる（後の周で枠が違えば `frame_changed`） | 枠の固定（L481-486） | `replaceframe`（作り直した枠に差し替えて続ける） | |
| 6 | `MachineFirst` | 機械の記録に指摘があれば、その手の LLM・再現・記録を返さない | 手の中の順（L134-136） | `llmafterfail` | |
| 6 | `AllMachinesRun` | 機械の部分は全て流す（1 つが落ちても残りを流す） | 手の中の順（L135） | `stopfirstmachine` | |

止まらない経路が無いことは、次の 2 つで示す。
- `PassBounded`: 1 巡で返す呼び出しは手の部分の数を超えない。
- 探索の有限性: 新しい呼び出しを返すたびに `nextId` が 1 増え、TLC が各 Scope の状態を全て探して終わる。そのため、どの経路も呼び出しを無限には返さない。これは下の「探索の範囲」の環境の上限の中だけで言える（呼び直しに上限が無いことは「SD の食い違いと穴」の 2）。

step は `Decide` が全域の関数なので、どの状態でも取れる（構成から）。TLC の deadlock 検査は、そのため何も照らさない。問いで止まった後に答えて先へ進めることは、`W_AnsweredComplete` が 1 つの経路で示すだけで、「どの問いもいずれ続く」（活性）は照らしていない（「モデルの外」）。

証人 `W_*` は、各状態に届く道があることを示す。

- 止まり方: `round_limit`・`upstream`・`goal_layer`・`unplaceable`・`bad_record`・`child_failed`・`child_limit`・`child_blocked`・`goal_changed`・`ref_changed`・`frame_changed`・`complete` の各終わり。
- 周 2 の medium・low を開示して合格する（`W_Round2Pass`）。周 2 の medium・low の後に手 3 を返す（`W_GenerateRound2Light`）。
- 機械の失敗で LLM を返さずに周が終わる（`W_MachineEnd`）。
- 再現を返す。残った指摘を開示する。
- 問いで止まる。答えた後に `complete` まで進む。`end` の後に step を呼ぶ。
- run-2 で呼び出しを返す。run-2 の部分の子の status に前の run の complete が残る（`W_StaleStatus`。id を続きから振らないと取り違える状態）。違う入力の `expand` を拒む。
- 呼び直す。最後の部分の `sig` は今と同じで、前の部分の `sig` だけが違うときに呼び直す（`W_RecallMid`。`lastsigonly` を区別する状態）。

## 探索の範囲

全ての環境の行動を 1 つの探索に入れると、10 分で約 8.6×10^7 の状態を見つけても待ち行列が増え続け、終わらなかった（止めた）。そのため、`Scope` で環境が起こせることの組を分ける。正常は 4 つの Scope の全てで、全ての不変条件を照らす。

| Scope | run | LLM の指摘 | 再現の要る指摘 | 子の止まり・`--failed` | goal・refs の変化 | 枠の変化 | 指紋の変化 |
|---|---|---|---|---|---|---|---|
| `flow` | 1 | 7 種の全て | あり | なし | なし | なし | なし |
| `stops` | 1 | `none`・`light`・`heavy`・`up` | あり | あり（問いは 1 回まで） | 各 1 回 | なし | なし |
| `runs` | 2 | `none`・`heavy`・`up` | なし | なし | なし | なし | なし |
| `recall` | 1 | `none`・`light`・`heavy` | あり | なし | なし | 1 回 | 1 回 |

全ての Scope に共通する範囲は次のとおり。

- 段は `test`・`impl` の 2 つ。周は 2 まで。
- 機械検査は通るか落ちるかの 2 通り。
- 再現の結果は確かめた・退けた・未実証の 3 通り。
- 入力は 2 通り。

正常の状態数は、`flow` で約 3 万、`stops` で約 116 万、`runs` で約 47 万、`recall` で約 146 万。全体（正常・証人・変異）は手元で約 70 秒。

Scope をまたぐ組み合わせは照らしていない。

- 指紋の変化と子の止まりが同じ run で起きる場合。
- run-2 で呼び直す場合。
- run-2 で LLM の 7 種の全てが出る場合。

指紋の変化は run の全体で 1 回までにしている。呼び直しに上限は無い（「SD の食い違いと穴」の 2）。そのため、変化を何回でも許すと、呼び直しが終わらない経路ができて探索が終わらない。

## モデルの外

- `boardProblems`（P1 の B1〜B6）、外した段（`skipped`）と `revive`、todo の展開の機械検査（T1〜T3）。モデルは段を外さず、黒板は常に崩れていない。`board` の終わりは照らさない。
- 並べ直し（`reorders` を書くこと。P3）。P2 は `upstream` で終わるので、入りは常に 1。
- 手を持たない段（`no_stage`）、`check` の段。
- 規則 3 の引用と path の照合の中身。path の所属の外れは記録の `bad` に畳む。
- 指摘の件数と鍵、`openFindings` の並び、`classifyFindings` の分け方の中身（根拠の段など）。
- 開示の 1・3・4 の中身。モデルの開示は、再現の要る指摘が残ったか（2）だけを見る。
- `implKey`・`contractText`・指紋の計算の中身。モデルの指紋は版の数。
- `expand` が落ちた後の書き直し（SD L205-209）と、todo を値で書く途中の落ち（L439）。step の後の落ちは、`EndStable`（end の後の step が同じ返り値を返す）だけで照らす。
- mode の流れとの両立（SD「mode の流れとの両立」）。
- 活性（問いに答えればいずれ続く、子がいずれ流す など）。モデルは安全性の不変条件と証人だけを照らす。
- `goal_version` の違う `expand`。モデルは前の run と違う goal の版の `expand` を拒まずに受ける（SD の 4 つの条件のとおり）。

## SD の食い違いと穴（モデルを書いて見つかったもの）

1. **「生成しない周」と周の後の表が食い違う。**
   - L148: 「手 2 の記録に今の段の層の指摘が出た周では、手 3 を返さない」。
   - L454: 「周 2、全て `medium`・`low` → 開示して合格（手 2 なら手 3 へ）」。
   - 周 2 の手 2 に medium・low だけが出たとき、2 つの記述が逆の答えを出す。L10 の「周」の定義（手 2 で指摘が出たら周が終わる）も、周 2 の開示の合格と合わない。
   - モデルは表（L454）に従い、`NoGenerateAfterOwnFindings` を「周 2 の medium・low だけは例外」として照らす（`W_GenerateRound2Light` がその経路に届く）。
2. **呼び直しに上限が無い。**
   - L58 は、手を終えた時に指紋が変わっていれば、周を進めずに手を初めから返し直すとする。L141・L527 は新しい上限を足さないとする。
   - 照らす対象が手の途中で変わり続けると（並行の編集など）、driver は `end` を書かずに呼び直しを続ける。止まるかは環境しだい。
   - モデルは指紋の変化を 1 回に限って止まることを示しただけで、変化が続く環境での停止は示していない。
3. **呼び直しの後の再現の回数が決まっていない。**
   - L141: 「再現は 1 つの手に 1 回だけ」。
   - L58: 呼び直しで手の部分を初めから返す。
   - L312: `reproResults` は、同じ指摘に複数あれば後の id（呼び直しの後の結果）を使う。
   - 呼び直しの後にもう一度再現してよいかが本文に無い。モデルは「呼び直しの後の 1 巡に 1 回」と読む（`ReproOnce` は `drv.pass` ごと）。
4. **記録を書く部分の終わりと止まりの順が決まっていない。**
   - verify の `before`・`full` は、記録を書く部分（終わりは記録の `call`。L55）で、status にも `loom_call` を書く（L298）。
   - 数値の判断不能では `needs_input` で止まる（L380）。
   - verify が記録を書いたうえで `needs_input` で止まったとき、規則 1 では終わっているので、問いを中継しない。記録を書かずに止まるのか、止まりが記録より先なのかが本文に無い。
   - モデルは、記録か止まりのどちらか一方だけが起きるとしている。
5. **機械の失敗で早く終えた手に、手の終わりの照合を当てるかが決まっていない。**
   - L434 の「手 2・4 の部分が全て終わったとき」の照合（呼び直し・`bad_record`・`boardProblems`・`afterRound`）を、機械の指摘で LLM 以下を返さずに周を終えたとき（L136）にも当てるかが書かれていない。
   - モデルは当てる。
6. **`--failed` で、今の id の status が complete のときの扱いが無い。**
   - L433 は、status にその id の「止まり」が無ければ `child_failed` とする。
   - 子が complete を書いてから CLI が 0 以外で終わると、呼ぶ側が `step` を呼べば部分が終わり、`step --failed` を呼べば `child_failed` になる。結果が呼ぶ側の選び方で分かれる。
   - モデルは、今の部分が終わった後には `--failed` を知らせない。
7. **end の確かめと前提の比べの順。**
   - L491 は「`step` は毎回、goal の契約の `version` を比べる」とし、L412 は「`end` があれば何も書かず同じ返しを返す」とする。
   - `end` の確かめを先に置かないと、`end` の後に goal が変わったとき `goal_changed` を書き直す（変異 `stepafterend` がこれで落ちる）。
   - `refs` の指紋（`ref_changed`、L472）をいつ比べるかも本文に無い。モデルは goal と同じく毎回、`end` の確かめの後に比べる。
