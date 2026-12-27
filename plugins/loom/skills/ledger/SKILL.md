---
name: ledger
description: >
  loom のスキル（goal・design・test・implement・verify・audit・probe・retro・locate・loom）の scripts が import する台帳の土台。
  持ち主を呼んだ scripts の import.meta.url から導いて、自分の台帳と契約ファイルと run の記録（黒板の out/run/ と stateDir の外の記録の置き場）だけを書かせ、他のスキルの契約ファイルはスキーマで照らして読ませ、
  司令塔の判断を 1 行ずつ判断ログに残す。人が使う入口は、loom の stateDir の status の一覧と判断ログ、兄弟のスキルの本文を読むだけの CLI に限る。
  loom のスキルの scripts を書く・直すときと、「この stateDir の各スキルの status と判断ログを見せて」のように loom の流れの状態を読むときに使うこと。
  対象外: 目標の固定から差し戻しまでの通しの依頼（loom:router）、作る・直す・確かめる作業そのもの（loom のほかのスキル）、台帳や契約ファイルの手での書き換え
  （Use when writing loom skill scripts that need the shared ledger API, or when reading statuses and the decision log of a loom stateDir）。
disable-model-invocation: true
user-invocable: false
---

# Ledger

## 目次

- [位置づけ](#位置づけ)
- [scripts から使う](#scripts-から使う)
- [人が読む](#人が読む)
- [守ること](#守ること)

## 位置づけ

loom のスキルどうしは、この ledger の公開 API・契約ファイル・この CLI の `body` で兄弟の本文を出して従うことの 3 つだけでつなぐ。ledger は判断を持たず、役も Workflow も持たない。持つのは、複数のスキルが使う静的な処理（lock・atomic な書き込み・呼び出しの会計・写し・契約ファイルのスキーマと読み書き・判断ログ）と、Workflow source に写す区間の正本。

API の形・置き場の保証・契約ファイルのスキーマ・判断ログの形式・写しの一致のテスト・不変条件の検査は [references/api.md](references/api.md) が正本。

## scripts から使う

- import してよいのは `../../ledger/scripts/api.mjs` だけ（自分の scripts の中のファイルと node の組込みは別に許す）。どちらも名前つきの静的な import で読む（namespace・default・動的な import は検査が落とす）。ledger のほかのファイルと、ほかのスキルの scripts は import しない。テストと fixture も同じ。
- 文書（台帳でない置き場のファイル）の書き込み・控え・退避は `openWorkspace(import.meta.url, stateDir)` の手がかり（put・del・backup・restore・stash・unstash・sha・view）で行う。持ち主の導出と置き場の外を書かない規則は `openLedger` と同じ。
- 書き込みは `openLedger(import.meta.url, stateDir)` か `openWorkspace(import.meta.url, stateDir)` が返す手がかりだけで行う。第 1 引数は `import.meta.url` をそのまま書く。持ち主（どのスキルの台帳か）は ledger がこの値から導くので、スキル名を渡す口は無い。
- 他のスキルの出力は `readContract(stateDir, KIND.<種類>)` で読む。`KIND` の定数は、この読み出しの引数のほかで使わない。
- `stateDir` の中のファイルを `node:fs` で直に開かない。

この 5 つは静的な検査が file:line・理由・直し方で照らす（[references/api.md](references/api.md) の「不変条件の静的な検査」）。破ると、呼ぶ側を知らないはずのスキルが他のスキルの台帳や呼ぶ側の名前に依って動き、1 つのスキルを直すときに他のスキルの内側を読むことになる。

段で使うスキルは `openLedger(import.meta.url, stateDir, { stage })` で開き、指摘は `readFindings`、今の todo は `readTodo` で読み、段と層の値は literal と比べずに ledger の導出に渡す（[references/api.md](references/api.md) の「段・層・todo・指摘（P1）」）。

## 人が読む

stateDir の各スキルの status（止まった理由・問い・起動の数）と判断ログ（打ち消された行の印つき）を読むだけの CLI を `[SKILL_DIR]/scripts/ledger-cli.mjs` に置く。

```bash
node [SKILL_DIR]/scripts/ledger-cli.mjs status --state <stateDir>
node [SKILL_DIR]/scripts/ledger-cli.mjs log --state <stateDir>
```

同じ CLI の `body` は、兄弟のスキルの本文（frontmatter を除き、`[SKILL_DIR]` をそのスキルのディレクトリの実体の絶対 path に置き換えたもの）を、1 行目の `SKILL_DIR=<path>` に続けて出す。兄弟のスキルを使う SKILL.md は、`## 呼ぶ` の節に `../ledger/` を経た形で書く（呼ぶ側の書き方は [loom の詳細設計](../loom/references/design.md#兄弟の本文の出し方)、allow rule は plugin の README）。出力の形と拒む条件は [references/api.md](references/api.md) の「人が読む CLI」。

`status` と `log` の出力は 1 つの JSON で、スキーマに合わない契約ファイルや照合に落ちる判断ログの行があれば終了状態 2 で知らせる（形と終了状態の全ては [references/api.md](references/api.md) の「人が読む CLI」）。止まったスキルへの回答・ヒント・上限の変更は、止まったスキルの CLI が受ける。この CLI は何も書かない。

## 守ること

- 台帳・契約ファイル・判断ログを手で書き換えない。形の崩れた書き換えは次の読み出し（台帳は共通の枠とスキルの照合、契約ファイルは登録簿のスキーマ、判断ログは行の照合）が拒むが、形の合う書き換えは見つけられず、そのまま判断の根拠に使われる。
- 判断ログの誤った行は消さず、打ち消す行を足す（追記だけにするのは、後から判断の順を辿れるようにするため）。
