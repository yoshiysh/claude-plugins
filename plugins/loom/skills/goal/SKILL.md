---
name: goal
description: >
  依頼文・決定の記録・監査済みの仕様から、引用で照らせる目標・受け入れ基準・制約を固定し、依頼が求める成果の全てを項目が受け止めているかを
  別の担当（目標の照合役）に照合させて、loom の stateDir に目標の契約（out/goal/goal.json。項目・引用・版の指紋・受け止められていない成果）を書く。
  引用元が後で変わったら next で照らし直す。「作業の前に目標と受け入れ基準を固定して」「この目標が依頼を全て受け止めているか照合して」
  「依頼文を直したので目標を照らし直して」のような依頼と、loom:router・loom:audit・loom:design が目標の契約を要るときに使うこと
  （Use when fixing cited goals, criteria, and constraints from a request and checking that every requested outcome is covered, before design or audit）。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、対象の検査（loom:audit）、設計・実装、要求文書・仕様書の作成（prd-spec）。
disable-model-invocation: true
---

# Goal

## 目次

- [位置づけ](#位置づけ)
- [入力を作る](#入力を作る)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)
- [参照](#参照)

## 位置づけ

目標は 1 つの流れに 1 回だけ固定し、設計と検査はその契約を読むだけにする。目標の照合を設計や検査のたびにやり直すと、照合が重なり、照合済みかを呼ぶ側の名前で見分ける結合ができるため。

- 静的に決まること（項目の形・引用が引用元に逐語であるか・本文の path の照合・引用元の変化・版の指紋・次の 1 手）は CLI が決める。
- 判断（依頼が求める成果を挙げ、受け止める項目に対応づける）は目標の照合役 1 体が行う。項目を書いた者と別の目で読むため。
- 司令塔（このスキルを読む session）は入力のファイルを作り、CLI と Workflow を流し、出力を手を加えずに返す。目標の照合の判定はしない。

## 入力を作る

目標には利用者が達成したいことだけを書く。どう達成するか・どう確かめるか（手段・手順・観点の細部。例: 既存のテストと同じ基準以下にする）は書かない。手段は設計で決めて設計レビューで目標に照らし、確かめ方は検査の観点として足される。手段を目標に混ぜると、照合が細部で揺れて往復し、設計と検査の選べる幅を目標が先に狭めるため。

依頼から次のファイルを作り、`stateDir` の外（例: scratchpad の別のディレクトリ）に置く。CLI は `stateDir` の中の入力を拒む（`stateDir` の中はスキルごとの台帳で、ledger を通さずに開かない）。`stateDir` は作業ツリーの外に先に作っておく。

| ファイル・引数 | 中身 |
|---|---|
| request.md | 依頼文（利用者の言葉のまま） |
| parts.json（任意。`--parts`） | 依頼文をまとまりに分け、役割を付けた分類（下の「依頼文の分類」）。loom の playbook の run では必須で、mode と単体では渡さない |
| decisions.md（任意） | 利用者が会話で決めたこと。利用者の言葉のまま 1 行 1 件で `- ...` |
| spec.md（任意。`--spec`） | 監査済みの仕様の本文。項目の引用元にでき、照合で成果の出どころになる |
| goal.md | 目標。1 行 1 件で `- G1: ...` |
| criteria.md（任意） | 受け入れ基準。1 行 1 件で `- AC1: ...` |
| constraints.md（任意） | 制約。1 行 1 件で `- D1: ...` |
| `--target`・`--context`（任意・複数可） | この後の流れが変える対象（`--target`）と、読む材料・参照（`--context`）。項目の本文に書いた path の照合にだけ使う |

goal.md・criteria.md・constraints.md の各行の末尾に、引用元からの逐語の引用を `〔request: …〕`・`〔decisions: …〕`・`〔spec: …〕` で 1 つ以上付ける。字数と短い引用の扱いは Workflow source の `CITE_RULE` が正本で、init はこの規則で照らし、通らない項目を `problems` で返す。引用の中に `〔` `〕` は書けない。指示語は固有名に置き換える。

| ファイル | 例（1 行が 1 件） |
|---|---|
| request.md | `値を計算する関数を作り、使い方を書いてほしい` |
| decisions.md | `- 入力が 1 なら 2 を返す` |
| goal.md | `- G1: 値を計算する関数と、その使い方の文書 〔request: 値を計算する関数を作り、使い方を書いてほしい〕` |
| criteria.md | `- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕` |

受け入れ基準には、利用者が言った症状と失敗とする値を欄として写せる。基準の行の直後に、行頭の半角空白 2 字（タブは使わない）・`- `・欄の名前・`:`・値・行末の引用の順で 1 行 1 欄を書く。基準の行との間に空行や見出しを挟まない。欄を持てるのは基準だけで、利用者が言っていない値は書かない（照合の後に問われる）。

| 欄 | 書くもの | 例 |
|---|---|---|
| `symptom` | 今起きている誤った振る舞い（正しい振る舞いは基準の本文が言う） | `  - symptom: 入力が 1 のとき 0 を返す 〔request: 入力が 1 のとき 0 が返ってくる不具合がある〕` |
| `fail` | 失敗とする値。op・半角の数・単位（op の集合は `CRITERION_KINDS` の `fail` の決まり）（測った値 v が `v op 数` なら失敗） | `  - fail: > 200 ms 〔request: 一覧の表示を 200 ms 以内にしてほしい〕` |

1 つの基準に `symptom` と `fail` を並べない（不具合の解消と数値の両方を求めるなら基準を 2 つに分ける）。何を測るかは基準の本文が言い、基準値に対する相対の閾値（今より 20% 遅くしない など）は `fail` に書かない。種類（不具合の再現・振る舞い不変・数値・どれでもない）は照合役が付け、欄の名前と種類ごとの欄の閉集合は ledger の `CRITERION_KINDS` が正本。

### 依頼文の分類

parts.json は、依頼文を意味のまとまりに分け、原文に出てくる順に並べた `{ "parts": [{ "role": "outcome", "quote": "<原文の逐語>" }, …] }`。背景に紛れた要求の見落としと、進め方の指示を目標に入れる誤りを、機械と照合役が見つけられるようにするため。

役割の意味の文は [scripts/goal-core.mjs](scripts/goal-core.mjs) の `PART_ROLES` が正本で、照合役にも同じ文が渡る。

| `role` | 意味 | 例 |
|---|---|---|
| `outcome`（成果） | 作業の後に実現していることを求める | `router が依頼を分類できるようにする` |
| `constraint`（制約） | 成果を実現するときに守る条件を求める | `既存の出力の形は変えない` |
| `background`（背景） | 判断の文脈（現状・理由・経緯）を述べるだけで、何も求めない | `今は手で分類している` |
| `instruction`（実行指示） | 今回の作業の進め方・経路・範囲を指示する。作業の後に残る結果は求めない | `router を使って試走する` |

- 原文を余さず覆う。`quote` は空白と改行も原文のまま写し、要約しない。
- 1 文に複数の役割か複数の意味があれば、その境で割る。
- 目標・基準・制約の `request` の引用は、`outcome` か `constraint` のまとまり 1 つの内側から取る。複数のまとまりを受け止める項目は、まとまりごとに引用を分けて並べる。`background` と `instruction` は項目にしない（`symptom`・`fail` の欄が背景を引くのはよい）。
- `outcome` は目標か基準の、`constraint` は制約か基準の 1 つ以上が引く。

init は通らないものを `problems` で返す。照合の規則は [references/design.md の「依頼原文の分類」](references/design.md#依頼原文の分類) が正本。

### path の照合

項目の本文の path（`/` を含み拡張子で終わる語）が repo に実在するのに `--target` にも `--context` にも無ければ、init は拒む。目標が流れの見ないファイルを求めたまま固定しないため。

## 手順

CLI は `node [SKILL_DIR]/scripts/goal-cli.mjs`（以下 `CLI`）。出力は JSON。契約の公開には、Rust 実行体 `formal-method-core` と、引用を照合する Lean の検証器の image（Docker か Apple の `container`）が必要。実行前に [Loom の導入手順](../../README.md#goal-の-lean-検証器) に従って用意する。

1. 台帳を作る。既にある（続き・引用元を直した後の照らし直し）なら 2 へ。

   ```bash
   CLI init --state <stateDir> --goal goal.md --request request.md [--parts parts.json] [--decisions decisions.md] [--spec spec.md] \
     [--criteria criteria.md] [--constraints constraints.md] [--target <file> ...] [--context <file> ...] [--repo <dir>] [--roles roles.json]
   ```

   `--repo` を省くと cwd を基準にする。引用・path・欄の照合を通らない項目（`problems`）があれば、台帳を作らずに拒む。直して init をやり直す。
2. `CLI next --state <stateDir>` を流す。
   - `stop` があれば「止まったとき」へ。
   - `step` があれば、下の「Workflow を呼ぶ」で出力の `args` を 1 回流す。
3. Workflow の返り値をそのまま JSON でファイルに保存し、`CLI ingest --state <stateDir> --call <next の call_id> --result <file>` を流す。native Workflow が残す `.output` は、その path をそのまま渡してよい。
4. 2 に戻る。

`next` は、引用元（request.md・parts.json・decisions.md・spec.md と目標のファイル）が受け付けた時から変わっていれば、確定した後でも照らし直してから照合をやり直す。契約を公開・再利用する前に、Goal CLI は入力本文の指紋を計算し、引用と本文は正規化して Lean に渡す。Lean は正規化した本文に引用が含まれ、指紋と契約の参照版が一致することを確かめる。Goal CLI は公開直前に入力ファイルを読み直して指紋を照合する。loom の run の中で確定した goal を照らし直さないことは、loom が確定した goal を呼ばないことで保つ（loom の [references/design.md](../loom/references/design.md)）。設計や検査を単独で再開するときも、更新済みの Goal で `next` を実行してから契約を使う。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら native を 1 回だけ使う。
> native が存在しない Codex では `workflow:dynamic-workflow-runner` を内部互換層として使い、ユーザーに runner の指定を求めない。
> native を試行後に error / timeout / invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は無し。
> runner の verified return 以外で手順の 3 へ進まず、runner 未 install・`unsupported_runtime`・`rejected_source`・`workflow_incomplete` はそのまま報告する。
>
> **Codex classification: workspace-write required**（役が `stateDir` に結果のファイルを書くため）。runner request の `requirements` と `limits` は source の `meta` をそのまま使う。`roles.json` の model 名に runner の `modelMap` を明示する。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:goal-run",
  args: <next の出力の args をそのまま>
})
```

args を書き換えない。役は args の入口で `claim`・`query`・`submit` を流し、結果を台帳に直接出す。返り値は起動の記録と token だけ。

## 止まったとき

| stop | 返すもの | 続け方 |
|---|---|---|
| complete | 版の指紋（`version`。契約は `readContract(stateDir, KIND.GOAL)` で読む）。照合役の指摘を採らなかった判断があれば `judged`（目標の合意に添えて利用者に伝える） | 引用元を直したら `next` |
| needs_input | `reasons` と `questions`。受け止められていない成果は `O<n>`（成果と引用は問いの文と契約の `unmet`）、照合役が付けた基準の種類と書かれた欄が合わないときは `criteria` の 1 件（基準・種類・足りない欄・余る欄）、照合役の提出が試行の上限まで照合に落ちたときは `attempts:goal` | 下の回答を流して `next` |
| blocked | `cause`（`input`: 引用元が読めない・引用元や引用が照合を通らない。`failure`: 役が提出しない呼び出しが続いたか、Lean の検証器で照合できない。用意の不足なら直し方も理由に出る。それ以外は原因だけ）と理由（読めないファイルは `missing`、照合の問題は `problems`） | 原因を直して `next` |

回答は `CLI answer --state <stateDir> --id <id> ...` で流す。

| id | 引数 | 中身 |
|---|---|---|
| `goal`・`criteria`・`constraints`・`decisions`・`spec` | `--file <直したファイル>` か `--text "..."` | 中身を置き換え、引用と path を照らし直して照合からやり直す。通らなければ台帳を変えずに拒む |
| `O<n>` | `--text "<利用者の言葉>"` | 利用者の言葉として決定の記録に足し、その行を引用する制約にする。並んだ `O<n>` に続けて答えられ（同じ id に二度は答えない）、照合は次の `next` で 1 回やり直す。成果の文が基準の欄の食い違いを名指すときは、`O<n>` に答えず、その基準の欄を直して `answer --id criteria --file` で流す |
| `O<n>`（問いの文が、背景か実行指示に分類したまとまりだけを根拠にすると言うもの） | ファイルの直しか `--judgment '<JSON>'` | 下の「分類への指摘」。`--text` は拒まれる |
| `attempts:goal` | `--text "..."` | 試行の数を戻して照合をやり直す |

問い `criteria`（種類と欄が合わない）には、問いの文の 2 つの直し方のどちらかで答える。欄を足すとき、値が依頼文・決定の記録・仕様に無ければ、先に利用者の言葉を決定の記録に足して `answer --id decisions --file` で流し、次にその行を引く欄を足した基準を `answer --id criteria --file` で流す。1 段目を受け付けた時点で照合の結果が戻り、問いは消える。2 段目が拒まれたまま `next` を流すと、照合役がもう 1 体起動し、同じ問いに戻る。欄を外すか基準の本文を直すときは、直した基準を `answer --id criteria --file` で流す。利用者の言葉をそのまま `answer --id criteria --text` で渡すと基準の全文の差し替えになる。どの回答でも、種類は次の照合で付け直される。

`--text` か `O<n>` で直した本文は台帳のものになり、元のファイルを後で直しても `next` は照らさない。その本文を直すときも `answer` で流す。

### 分類への指摘

照合役が、背景か実行指示のまとまりから成果を挙げた `O<n>` には、次のどちらかで答える。直すと照合をやり直して前の判断が消えるので、採る指摘を先に全て直し、採らない判断は最後に答える。

- **採る。** parts.json の役割と、それを引く目標・基準・制約のファイルを両方直してから `next` を流す。
- **採らない。** `CLI answer --state <stateDir> --id O<n> --judgment '{"chosen":"…","rejected":["…"],"grounds":["…"],"assumptions":["…"],"impact":"…"}'` で、選んだ案・退けた案・根拠・置いた仮定・仮定が外れたときの影響を記録する（全て必須）。利用者が要らないと言ったなら、その言葉を `grounds` に書く。利用者の決定としては残らない。

`--text` の回答の後に `--judgment` を流すときは、先に `next` で照合をやり直す。確定した後に利用者が判断を直したら、parts.json と目標のファイルを直し、新しい stateDir で始める。

## 出力

`out/goal/goal.json` に目標の契約を書く。形は ledger の `GOAL_SCHEMA`、読むときは `readContract(stateDir, KIND.GOAL)`。受け止められていない成果が残る間も契約は書き、`unmet` に載せる（読む側が 0 件であることを照らす）。回答で項目を直したとき、引用元が変わったとき、Lean の検査が失敗したときは、照合が済むまで契約を消す。照合役が付けた種類と書かれた欄が合わない（問い `criteria` の needs_input）間も、契約は無い。`--parts` を渡した goal は、依頼原文と分類、採らなかった指摘の判断を `out/goal/request.json`（`KIND.GOAL_REQUEST`）にも書き、`goal.json` と同時に消す。止まるたびに `out/goal/status.json` を書く（中身は `CLI status --state <stateDir>` と同じ）。

## 役とモデル

役（`goal_checker`）のモデルと effort とその理由は `scripts/roles.json` が正本で、`init --roles <file>` で上書きできる。

## 参照

- [references/design.md](references/design.md): CLI と台帳、次の 1 手の決め方、役と波、回答、契約ファイル、依頼原文の分類、照合の正本の置き場、テストと完了の条件。
