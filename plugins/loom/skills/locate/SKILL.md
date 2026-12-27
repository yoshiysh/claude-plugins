---
name: locate
description: >
  対象 repo のファイルの特定を求める依頼に使う。依頼の言葉（設計書・仕様書の用語など）とコードの名前・パスがずれる repo で、
  用語とコードの名前とパスの対応表を run の頭に対象ツリーの現物から作り、対応ごとに裏取り（その用語で実際に探す手順を踏み、
  対応先のファイルに着くことを確かめること）を通過した対応だけを使ってファイルを特定し、使った対応を根拠として添えて返す。
  対応が作れなかった用語は開示する。対象外: 対象の全体を観点ごとに検査する網羅検査の依頼（loom:audit）、目標の固定から差し戻しまでの通しの依頼（loom:router）、ファイルの編集・修正の依頼。
  網羅の保証はしない（Use when a request asks to locate the implementation file for a term in a repository whose vocabulary differs from its code names）。
disable-model-invocation: true
user-invocable: false
---

# locate

## 目次

- [目的](#目的)
- [始める前に決めること](#始める前に決めること)
- [手順](#手順)
- [Workflow を呼ぶ](#workflow-を呼ぶ)
- [止まったとき](#止まったとき)
- [役とモデル](#役とモデル)
- [状態と開示の呼び方](#状態と開示の呼び方)

## 目的

依頼の言葉から、対象 repo のファイルを特定して返す。返すのは、特定したパスと根拠（使った対応）、それと対応が作れなかった用語の開示。そのために次の形を取る。

- 対応表（用語とコードの名前とパスの対応の一覧）は、run の頭に対象ツリーの現物から作る。前の run で見つかった用語は、その対応が使用可と確定した却下だけでできていて、依った全てのファイルの hash が今と一致するときだけ、用語ごとに丸ごと持ち越して貯める。それ以外は作り直す（規則の正は [references/map.md](references/map.md) の「持ち越し」。対応表と裏取りの契約の正も同じ文書）。
- ファイルの列挙・パスの実在の照合・対応の状態の遷移は CLI が決定的に行い、AI の判断は用語とコードの名前の対応の提案だけに置く。
- 誤った対応は、対応が無いことより悪い。裏取りを通過していない対応は使わない。
- 対応が作れなかった用語は、無かったことにせず開示する。
- 網羅の検査（対象の全体を観点ごとに確かめること）は audit の領分で、このスキルは担わない。使い分けは、作業中のファイルの特定がこのスキル、最終の検査が audit。

効果の実測は 1 repo の範囲でしか無い。用語とファイルパスの対応表を置いた測定（出典: Happy Elements の記事 https://zenn.dev/happy_elements/articles/ba33693ccc1228 。Claude Code・1 repo・7 依頼での測定）では、設計書の用語とコードの名前がずれる機能のファイル特定が中央値で 25.1 秒から 7.6 秒になり、誤った対応の表は無対応より悪い結果だった。どの repo でも同じ効果になるとは書かない。

## 始める前に決めること

- 対象 repo: 依頼から 1 つに定める。
- 探す用語: 依頼の言葉から定める。用語の出所になるファイル（設計書・仕様書・用語集など、対象ツリーの中のファイル）があれば、そのファイルを出所として使う（手順の 3）。
- stateDir: 対応表の置き場。対象 repo の作業ツリーの外に置く。既定は `--state`（持ち越さない）で、`--store` は依頼が持ち越し（前の run の対応表の再利用）を求めたときだけ使う。
  - `--state`（既定）: この run 専用の新しいディレクトリを渡す（呼ぶ側の scratchpad でよい）。
  - `--store`（依頼が持ち越しを求めたとき）: `--store ${XDG_STATE_HOME:-$HOME/.local/state}/locate` を使う。置き場の中の repo の鍵・前の表・この run の新しい stateDir は CLI が決める。scratchpad や OS の一時ディレクトリは消えるので、`--store` には使わない。
  - Codex の runner では、依頼が持ち越しを求めても `--store` を使わず `--state` にする。役が workspace の外の置き場に書けることを確かめておらず、runner に置き場を書ける場所として足す手段がまだ無いため。

## 手順

CLI は `node [SKILL_DIR]/scripts/locate-cli.mjs`（以下 `CLI`）。出力は JSON。どのコマンドも、拒否は終了状態 2 で理由が `problems` に載る。終了状態 3 は lock の待ちが切れたもので、state は変わっていないので、同じコマンドを流し直してよい。

1. 対象 repo と探す用語を決める。どちらか一方でも定まらなければ、ファイルの特定に進まず、何が定まらないかを問い返して止まる。完了条件: 対象 repo の path と探す用語が依頼から言えること。
2. stateDir を決める（「始める前に決めること」）。依頼が持ち越しを求めていなければ `--state` にする。完了条件: 作業ツリーの外の、新しい `--state` の path か、`--store` の置き場が定まること。
3. 用語を抽出する。用語の出所になるファイルがあれば、呼ぶ側がそのファイルを読んで用語を抜き出す（CLI は抽出をしない）。抽出した用語は次の段の `init` に `--term` で渡し、出所のファイルは `--vocabulary` で渡して出所として記録させる。完了条件: `--term` で渡す用語の一覧が定まること。
4. `CLI init (--state <stateDir> | --store <置き場>) --repo <対象 repo> --term <用語> [--term <用語> ...] [--vocabulary <file> ...]` を流す。手順 2 で決めた方を 1 つだけ渡す（既定は `--state`）。`--store` のときは、出力の `state` を以後の `<stateDir>` に使い、出力の `carried` で持ち越した用語を知る。終了状態 2 で拒否されたら、`problems` を材料に何が定まらないかを問い返して止まる（拒否された init を繰り返さない）。完了条件: 終了状態 0 で、列挙と写しが済んでいること。
5. `CLI next --state <stateDir>` を流し、`stop` が返るまで次を繰り返す。`args_path` が返れば、そのファイルの中身（JSON object）をそのまま args にして「Workflow を呼ぶ」の callsite で Workflow を 1 回流し、返り値をそのまま JSON でファイルに保存して `CLI ingest --state <stateDir> --call <next の call> --result <file>` を流す。開いた呼び出しがある間の `next` は同じ呼び出しの args を返すので、Workflow が途中で落ちたらこの段からやり直せば続きから進む。完了条件: `next` が `stop` を返すこと。
6. 今回 `--term` で頼んだ用語ごとに `CLI query --state <stateDir> --term <用語>` を流し、結果を返す。持ち越しだけで登録した用語（`carried.terms` にあって今回の `--term` に無いもの）は答えに混ぜない。完了条件: 頼んだ全ての用語について、パスと根拠か、対応が作れなかった旨の開示を返したこと。
   - `found` の用語は、パスと、使った対応（用語・コードの名前・パス。query の `basis`）を根拠として添えて返す。`basis` の `carried_from` が null でない対応は前の run から持ち越したもので、その旨を添える。query の `paths` は、主たる対応（その機能の実体があるファイルへの対応）が使用可のときはそのパスが先頭で、残りは対応の順序で並ぶ。主たる対応が使用可でないとき（裏取りに落ちた・無効になった）は、使用可の対応の順序で並ぶので、先頭を主たるファイルとは呼ばない。答えでは、先頭のパスを主たるファイルとして挙げるのは主たる対応が使用可のときに限り、並べ替えない。
   - `not_found` の用語は、パスを返さず、対応が作れなかった旨を開示する。通常の検索で探し直さない。
   - 開示の形は `CLI status --state <stateDir>` の形に揃える（「状態と開示の呼び方」）。`status` の `total_terms` と開示には持ち越しだけで登録した用語も入るので、頼んだ用語と `carried.terms` の残りを分けて書く。
   - 依頼が「特定したファイルを修正する」までの複合依頼でも、この手順は特定の結果を返すところまでで止まる（修正は呼ぶ側の仕事）。

## Workflow を呼ぶ

> **透過実行 route**: 現在の tool inventory に native `Workflow` があり、この call が未試行なら
> native を 1 回だけ使う。native が存在しない Codex では `workflow:dynamic-workflow-runner` を
> 内部互換層として使い、ユーザーに runner の指定を求めない。native を試行後に error / timeout /
> invalid result となった場合は runner へ fallback しない（`next` からやり直す）。human gate は caller が持ち、
> runner 内 gate に移さない。caller が所有する前処理は「手順」の 1〜4、成功後処理は 5 の ingest。
>
> **Codex classification: workspace-write**（役が `stateDir` に結果のファイルを書くため。host は `workspace.mode: "workspace-write"` を設定する）。runner request の `requirements` と `limits` は source の
> `meta.requirements`・`meta.limits` をそのまま使い、SKILL.md に値を写さない。
> 提案役は `stateDir/locate/` の入口（`<stateDir>/locate/locate-cli.mjs`。init と next のたびに CLI が書く）で `claim`・`submit` を Bash で流し、結果のファイルを `stateDir/locate/results/`（CLI の `next` が用意する）の下に書く。
> 裏取り役は役用ディレクトリ（`<stateDir>/locate/verify/<callId>-<worker>/`。CLI の `next` が用意する）で動き、担当（`assignment.json`）と写しと `search` の入口だけを使い、結果のファイルだけを書く。提出は呼ぶ側が `ingest` で行う（裏取り役の作業集合に対応のパスを含めないため）。
>
> 名前で呼ぶ形の Codex 経路: native Workflow が現在の tool inventory に無い Codex では、この active callsite から `workflow:dynamic-workflow-runner` を内部利用する。native を試行して失敗した call は runner で実行し直さない。host はこの loom plugin の canonical root を `trustedPluginRoots` に明示し、runner の名前付き実行契約（workflow plugin の runner に同梱の `NAMED.md`）の request 形式と照合・上限に従う。ゲートの返却・回答・保存はこの caller が持つ。caller の gate は runner 内 gate に移さない。

```js
Workflow({
  name: "loom:locate-run",
  args: <next の args_path のファイルの中身（JSON object）をそのまま>
})
```

args は `{state, callId, wave: {id, rows}, cli, paths}` で、行は `{id, role, model, effort, stage}`（`stage` は `propose` か `verify`）、`cli` は入口の path、`paths` は worker ごとの結果ファイルまたは役用ディレクトリの path。args を書き換えない。役への入力（用語・写し・担当）は args にも prompt にも載らず、提案役は `claim` で、裏取り役は役用ディレクトリの `assignment.json` で取る。役の結果も返り値で運ばず、結果のファイルに書く（対応表への提出は、提案役は `submit`、裏取り役は呼ぶ側の `ingest` が行う）。返り値は起動の記録と tokens だけ（`{agents, tokens}`）。

1 回の Workflow は、args の段の行だけを起動する。段の順序と次の段の決定は CLI の `next` が持つ。

## 止まったとき

`next` の `stop` には 2 種類ある。

| stop | 返すもの | 続け方 |
|---|---|---|
| 通常の完了（`stop: true` で理由が無い） | 手順の 6 の結果（特定したパスと根拠、対応が作れなかった用語の開示）。あわせて `status` の開示項目（用語の総数、状態ごとの対応の件数、持ち越し） | 対象ツリーが変わったら、`--state` の run は新しい `--state` で `init` からやり直す。`--store` の run は `--store` で新しい run を作る（見つかって依ったファイルが変わらない用語は持ち越し、それ以外は見つからなかった用語も含めて作り直す。条件の正は [references/map.md](references/map.md) の「持ち越し」） |
| `budget_exhausted` | ここまでの結果と、run 全体の起動数の上限に達して止まった旨。裏取りを通過していない対応は使わず、その用語は対応が作れなかった側に倒して開示する | 上限を変えて、`--state` の run は新しい `--state` で `init --max-agents-total <N>` からやり直す。`--store` の run は `--store` で `init --max-agents-total <N>` の新しい run を作る（見つかった用語は持ち越され、残りだけが回る） |

query の `not_found` には理由が 2 つある。`no_correspondence` は、`init` に登録された用語だが使用可の対応が無いもので、開示一覧（「対応が作れなかった用語」）のいずれかの区分（裏取りに落ちた／提案が作れなかった／無効になった／裏取りが終わっていない）に載る側。`unregistered` は、`init` に登録されていない用語で、開示一覧に載せない（その用語が要るなら、用語を足して、`--state` の run は新しい `--state` で `init` からやり直し、`--store` の run は `--store` で新しい run を作る）。

## 役とモデル

役の名前、モデルと effort の組、その理由は `scripts/roles.json` が正本で、SKILL.md の側で値を固定しない。対応を出す役（proposer）と確かめる役（verifier）は別のモデルにする。同じ盲点で通さないため。

## 状態と開示の呼び方

対応の状態は 4 つで呼び分ける。提案済み（提案されたが裏取りをまだ通過していない）、使用可（裏取りを通過した）、却下（裏取りに落ちた）、無効（依った写しの hash が変わった）。query が使えるのは使用可だけ。別の状態名を状態の意味で使わない。持ち越しは状態ではなく由来で、対応の `carried_from`（この run で作った対応は null）で区別する。

開示の形は、「対応が作れなかった用語」の見出しの下に、裏取りに落ちた用語、提案が作れなかった用語、無効になった用語、裏取りが終わっていない用語を分けて載せる形とする。使用可の対応が無い用語は、この 4 つの区分のどれかに必ず載る。対応表と裏取りの契約（形式・欄・照合・状態・開示の形）の正は [references/map.md](references/map.md)。
