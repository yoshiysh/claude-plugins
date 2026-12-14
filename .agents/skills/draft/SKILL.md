---
name: draft
description: >
  triage・flow・settle の契約を根拠に、writer が単位ごとに要求文書・仕様書と meta を作業ディレクトリへ書き、CLI が文書の検査・木の digest・
  申告漏れ・stray を loom の stateDir に draft の契約（out/draft/status.json）として残す内部スキル。
  loom の mode author が settle の後で呼ぶ。利用者が直接呼ばない。
  対象外: 依頼の仕分け（triage）、流れの描画（flow）、裁定（settle）、監査（audit）、保存・INDEX・formal-model（S9）、通しの依頼（loom）。
disable-model-invocation: true
---

# Draft

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)

## 位置づけ

文書を書く役が、自分で検査の件数を数えて返すと、少なく申告した指摘が誰にも見えないまま監査へ届く。draft は writer に書かせ、件数・木の digest・申告漏れは CLI が作業ディレクトリの現物から数える。

- 静的に決まること（波の順・入口の基準・引き継ぐ TBD・meta の形と逐語の引用・文書の検査・木の digest・申告漏れ・stray・裁定の台帳の版の照合）は CLI が決める。
- 書くことは writer が行う。司令塔（この SKILL.md を読む session）は CLI と役を流し、出力に手を加えない。
- **loom の `next` はこの CLI を呼ばない。** `next` は段（`draft`）を返し、司令塔が下の手順で CLI を呼ぶ（loom の scripts が import するのは ledger だけ）。
- draft は他のスキルを呼ばない。前段（`TRIAGE`・`TRIAGE_STATUS`・`TRIAGE_DECISIONS`・`FLOW`・`FLOW_STATUS`・`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`）は `readContract` で読む。監査は loom が audit を流し、差し戻しは retro の行き先から `rework` で受ける。

## 手順

CLI は `[SKILL_DIR]/scripts/draft-cli.mjs`。出力は JSON 1 行（拒否は終了コード 2 と stderr の理由）。作業ディレクトリと `init` の入力ファイルは `stateDir` の外に置く（中なら拒む）。文書の検査は `[SKILL_DIR]/scripts/prd-graph`（`plugins/loom/crates/prd-graph`）を呼ぶ。binary が無いか crate の source より古く、cargo も無ければ検査は終了コード 1 で止まる。

1. `init --state <stateDir> --work <作業ディレクトリ> --request <依頼文> [--existing <キー>=<文書>]… [--fixed <キー>=<文書>]…`。
   - triage・flow・settle が complete でない、`FLOW_STATUS.resolutions_digest` が今の `SETTLE_RESOLUTIONS` と違う（flow の再計数が先）、キーが `TRIAGE` の `plan.docs` に無いか `fixed` の渡し方が違う、固定の文書が `TRIAGE_STATUS.fixed_sha` と合わないときは、何も書かずに拒む。
   - 既存の文書を `<作業ディレクトリ>/docs/<kind>-<topic>.md` に逐語で置く。文書の隣に `<名前>.tbd.json`（前の run が保存した開いている TBD）があれば一緒に置き、meta の `tbd` に写す。入口の基準（項目ごとの digest）と依頼文の写しは自分の台帳に置く。
2. `begin --state <stateDir>`。`step` で分かれる。
   - `writer`: 3 へ。`units` に、今の波の単位ごとの writer の入力がある。同じ波の単位は互いに依存しないので、並べて起動してよい。
   - `null`: `phase` が `audit` なら書き終わっている。6 へ。
3. 単位ごとに writer を 1 体起動する（[agents/writer.md](agents/writer.md)）。`units` の要素をそのまま渡し、結果は要素の `result` のパスに書かせる（`{ "unit", "changed_items", "resolutions_digest" }`）。
4. `ingest --state <stateDir> --unit <単位> --result <result のパス>`。結果の形の誤り、単位の文書か meta が無い、meta の形の誤り（欄・TBD の形と重複・trace の欄）、`input`／`answers` の引用が依頼文・回答に逐語で無いときは、何も書かずに拒む。writer を同じ入力で起動し直す。
5. 波の全ての単位を取り込んだら 2 に戻る。最後の波を取り込んだ `ingest` は、検査の件数・木の digest・申告漏れ（前の周までとの和）・stray を `DRAFT_STATUS` に書き、`phase` を `audit` にする（`step: null`）。
6. loom が audit を流す。audit が complete を返したら `mark-audited --state <stateDir>` で監査した木を控える（木が書き終わりから変わっていれば拒む）。retro が文書の層へ差し戻したら `rework --state <stateDir> --unit <単位>… [--cause <原因>]…`（または `--file <{ units, causes }>`）で受け、2 に戻る。差し戻しは `phase` が `audit` のときだけ受け、1 回の `rework` に全ての単位を渡す（単位は TRIAGE の単位の ID か、retro の `--units` に渡す文書の単位の名前 `<kind>-<topic>`）。

読むだけのコマンド: `check --state <stateDir> [--doc <キー>]…`（文書の検査。writer の内部ループと司令塔が使う）、`tree-digest --state <stateDir>`（木と文書ごとの digest と stray）。

## 止まったとき

draft は止まりの状態を持たない。検査で残った指摘は `checks` の件数に、申告漏れは `undeclared` に（周をまたいで積む）、版の食い違いは `integrity` に残す。`undeclared` と `integrity` を読むのは retro の telemetry（R5・R4）。

| 止まり | 条件 | 再開 |
|---|---|---|
| 拒否（終了コード 2） | `init` の前提の不一致・writer の結果の形・meta の誤り・段の違うコマンド（書いている途中の `rework` など）・監査の後に木が変わった `mark-audited` | 理由は stderr。呼ぶ側が直して同じコマンドを流す |
| 失敗（終了コード 1） | prd-graph が起動できない（binary が無いか crate の source より古く、cargo も無い） | Rust の toolchain を入れて同じコマンドを流す |

保存（tree_digest と audited_digest が一致するときだけ）・INDEX・formal-model と、改善しない周の判定（no_progress）は S9 が足す。

## 出力

契約ファイルは `stateDir/out/draft/` の下。読む側は ledger の `readContract` で読む。文書と meta は作業ディレクトリの `docs/` にある。

| 種類 | ファイル | 中身 |
|---|---|---|
| `DRAFT_STATUS` | `status.json` | `work`・`phase`（`write`・`audit`）・`runs`・`waves`・`wave`・`done`・`rework`、`docs`（キー・固定・digest）、`entry_digest`・`open_tbd`・`new_tbd`・`settled_written`・`revised`、`checks`（検査の件数）・`undeclared`（周をまたいだ和）・`stray`、`tree_digest`・`audited_digest`・`resolutions_digest`・`integrity` |

## 役とモデル

| 役 | 指示 | 数 |
|---|---|---|
| writer | [agents/writer.md](agents/writer.md) | 波ごとに単位の数だけ（差し戻しの周は差し戻された単位だけ） |
