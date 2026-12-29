---
name: draft
description: >
  triage・flow・settle の契約を根拠に、writer が単位ごとに要求文書・仕様書を repo の path に書き、CLI が文書の検査・木の digest・
  申告漏れを loom の stateDir に draft の契約（out/draft/status.json）として残し、監査した版だけについて INDEX・.tbd.json・
  形式モデルを書く内部スキル。loom の prd・spec の段が settle の後で呼ぶ。利用者が直接呼ばない。
  対象外: 依頼の仕分け（triage）、流れの描画（flow）、裁定（settle）、監査（audit）、通しの依頼（loom）。
disable-model-invocation: true
user-invocable: false
---

# Draft

## 目次

- [位置づけ](#位置づけ)
- [手順](#手順)
- [止まったとき](#止まったとき)
- [出力](#出力)
- [役とモデル](#役とモデル)

## 位置づけ

文書を書く役が、自分で検査の件数を数えて返すと、少なく申告した指摘が誰にも見えないまま監査へ届く。draft は writer に書かせ、件数・木の digest・申告漏れは CLI が repo の現物から数える。

- 静的に決まること（波の順・入口の基準・引き継ぐ TBD・meta の形と逐語の引用・文書の検査・木の digest・申告漏れ・裁定の台帳の版の照合）は CLI が決める。
- 書くことは writer が行う。司令塔（この SKILL.md を読む session）は CLI と役を流し、出力に手を加えない。
- **loom の `next` はこの CLI を呼ばない。** `next` は `prd`・`spec` の段の手 3 を返し、司令塔が下の手順で CLI を呼ぶ（loom の scripts が import するのは ledger だけ）。
- draft は他のスキルを呼ばない。前段（`TRIAGE`・`TRIAGE_STATUS`・`TRIAGE_DECISIONS`・`FLOW`・`FLOW_STATUS`（仕様の段だけ。PRD の段は読まない）・`SETTLE_RESOLUTIONS`・`SETTLE_STATUS`）は `readContract` で読む。監査は loom が audit を流し、差し戻しは `rework` で受ける。

## 手順

CLI は `[SKILL_DIR]/scripts/draft-cli.mjs`。出力は JSON 1 行（拒否は終了コード 2 と stderr の理由）。repo と `init` の入力ファイルは `stateDir` の外に置く（中なら拒む）。文書の検査は `[SKILL_DIR]/scripts/prd-graph`（`plugins/loom/crates/prd-graph`）を呼ぶ。binary が無いか crate の source より古く、cargo も無ければ検査は終了コード 1 で止まる。

1. `init --state <stateDir> --repo <repo> --request <依頼文> [--stage prd|spec]`。
   - 文書は repo の path（`docs/requirements/<topic>.md`・`docs/specifications/<topic>.md`）に直接書く。`plan.docs` の文書が repo にあれば既存の文書（固定かどうかは `plan.docs` の `fixed`）として読み、隣の `<topic>.tbd.json`（前の run が保存した開いている TBD）を meta の `tbd` に写す。meta は自分の台帳（`stateDir/draft/meta/`）に置き、writer には `begin` がその path を渡す。
   - `--stage prd` は要求文書を、`--stage spec` は仕様書を持つ単位だけを書く。同じ単位の他の種類の文書と外した単位の文書は、writer に読むだけの入力（`depends_docs`）として渡す。省けば全ての単位を書く。
   - triage・settle が complete でない、仕様の段（plan に要求文書以外がある）で flow が complete でないか `FLOW_STATUS.resolutions_digest` が今の `SETTLE_RESOLUTIONS` と違う（flow の再計数が先）、キーが `TRIAGE` の `plan.docs` に無いか `fixed` の渡し方が違う、固定の文書が `TRIAGE_STATUS.fixed_sha` と合わないときは、何も書かずに拒む。入口の基準（項目ごとの digest）と依頼文の写しは自分の台帳に置く。
2. `begin --state <stateDir>`。`step` で分かれる。
   - `writer`: 3 へ。`units` に、今の波の単位ごとの writer の入力がある。同じ波の単位は互いに依存しないので、並べて起動してよい。
   - `null`: `phase` が `audit` なら書き終わっている。6 へ。
3. 単位ごとに writer を 1 体起動する（[agents/writer.md](agents/writer.md)）。`units` の要素をそのまま渡し、結果は要素の `result` のパスに書かせる（`{ "unit", "changed_items", "resolutions_digest" }`）。
4. `ingest --state <stateDir> --unit <単位> --result <result のパス>`。結果の形の誤り、単位の文書か meta が無い、meta の形の誤り（欄・TBD の形と重複・trace の欄）、`input`／`answers` の引用が依頼文・回答に逐語で無いときは、何も書かずに拒む。writer を同じ入力で起動し直す。
5. 波の全ての単位を取り込んだら 2 に戻る。最後の波を取り込んだ `ingest` は、検査の件数・木の digest・申告漏れ（前の周までとの和。`undeclared`）を `DRAFT_STATUS` に書き、`phase` を `audit` にする（`step: null`）。出力の `no_progress` は、改稿の周（`runs` ≥ 2）で検査の指摘（findings・blocking・lint の和）が前の周より減らなかったとき `true`（`tree-digest` も同じ値を返す）。
   - `undeclared` と `no_progress` が意味を持つのは、1 つの run を `rework` で続けたときだけ。loom の `create` は周ごとに `init` から始め、`init` が比べる前の周の控えを消すので、`undeclared` は空、`no_progress` は `false` のままになる。loom の driver はどちらも読まない。改善しない周を止めるのは loom の段の周の上限で、1 つの手段の周を `MAX_STAGE_ROUNDS` で打ち切って次の手段へ移り、手段が尽きれば `failed`（`means_exhausted`）で止まる。
6. loom が audit を流す。audit が complete を返したら段の driver が `mark-audited --state <stateDir>` で監査した木を控える。口: 引数は `--state` だけ。`phase` が `audit` で、今の木の digest が `DRAFT_STATUS.tree_digest` と一致するときだけ通り、`audited_digest` を書いて `{ ok, audited_digest }` を返す。違えば終了コード 2 で拒む。
7. 控えた後に `put --state <stateDir>` で保存する。`phase` が `audit` で、`audited_digest` があり、それが `tree_digest` と今の木の digest の両方に一致するときだけ、`init` の repo に書く（違えば何も書かずに終了コード 2）。書くのは文書の隣の `.tbd.json`（開いている TBD。無ければ消す）・`docs/<kind>/INDEX.md`・仕様書の状態遷移図から導出した形式モデル（`tests/formal/<topic>/` の `<Model>.tla`・`.cfg`・`README.md`・`check.test.mjs`）。モデルが確かめていないことは、出力の `formal_models[].warnings` と形式モデルの `README.md` に出る（保存は止めない）。文書は writer が書いたままで、put は書き換えない。put の出力は木に入らないので、続けて流しても監査した版は変わらない。段の run（`init --stage`）では、保存した結果（`digest`＝保存した `audited_digest`・`repo`・`written`・`removed`・`formal_models` の `doc` と、`<code>: <text>` の文字列にした `warnings`）を `DRAFT_STATUS.saved` に書き、`report` を `null` に戻す。
8. `report --state <stateDir>` で事後報告（裁定の台帳の method・answered_by・measured・hold・upstream_revision）を自分の台帳の `report.md` に書き、その path を返す。triage の決定は載らない。次の `init` が `report.md` を消すので、その前に写しを控える。段の run で、`audited_digest` があり `saved.digest` がそれと同じとき（監査した版を put が保存した後）だけ、`DRAFT_STATUS.report`（`digest`・`sha256`・`resolutions_digest`・`markdown`）にも書く。それ以外（status が無い・段を持たない・保存の前）は status に触れず、stdout の出力だけを返す。
   - loom の `single-hand finalize` は、put と report の結果を stdout でなく `DRAFT_STATUS` の `saved`・`report` から読んで照合する（照合の内容は loom の `loom-cli.mjs` の `singleFinalize`）。loom の通常の `next` の流れでは、呼ぶ側が put と report を流してその出力を使う。
   - `rework` は `saved`・`report` を `null` に戻し、`init` は欄を持たない status から始める。

文書の層へ差し戻されたら（6 の後、7 の前）`rework --state <stateDir> --unit <単位>… [--cause <原因>]…`（または `--file <{ units, causes }>`）で受け、2 に戻る。差し戻しは `phase` が `audit` のときだけ受け、1 回の `rework` に全ての単位を渡す（単位は TRIAGE の単位の ID か、文書の単位の名前 `<kind>-<topic>`）。

読むだけのコマンド: `check --state <stateDir> [--doc <キー>]…`（文書の検査。writer の内部ループと司令塔が使う）、`tree-digest --state <stateDir>`（木と文書ごとの digest と no_progress）、`formal-model --state <stateDir>`（形式モデルの導出。書くのは put）。

## 止まったとき

draft は止まりの状態を持たない。検査で残った指摘は `checks` の件数に、申告漏れは `undeclared` に（値を持つ run は手順 5）、版の食い違いは `integrity` に残す。`undeclared` と `integrity` を読むのは retro の telemetry（R5・R4）。

| 止まり | 条件 | 再開 |
|---|---|---|
| 拒否（終了コード 2） | `init` の前提の不一致・writer の結果の形・meta の誤り・段の違うコマンド（書いている途中の `rework` など）・監査の後に木が変わった `mark-audited` か `put`・監査していない版の `put` | 理由は stderr。呼ぶ側が直して同じコマンドを流す |
| 失敗（終了コード 1） | prd-graph が起動できない（binary が無いか crate の source より古く、cargo も無い） | Rust の toolchain を入れて同じコマンドを流す |

`DRAFT_STATUS` は 1 つの置き場なので、prd と spec の段の status は同時に持てない（後の段の `init` が前の段の status を置き換える。前の段の文書は repo に保存済み）。段を鍵に持つ契約は ledger の変更が要る。

## 出力

契約ファイルは `stateDir/out/draft/` の下。読む側は ledger の `readContract` で読む。文書は repo の path、meta・`no_progress` の控え・事後報告は自分の台帳にある。

| 種類 | ファイル | 中身 |
|---|---|---|
| `DRAFT_STATUS` | `status.json` | `work`（文書を書く repo）・`phase`（`write`・`audit`）・`runs`・`waves`・`wave`・`done`・`rework`、`docs`（キー・固定・digest）、`entry_digest`・`open_tbd`・`new_tbd`・`settled_written`・`revised`、`checks`（検査の件数）・`undeclared`（周をまたいだ和）・`stray`（plan の文書だけを読むので常に空）、`tree_digest`・`audited_digest`・`resolutions_digest`・`integrity`、段の run だけの `stage`・`saved`（put の結果）・`report`（事後報告。手順 7・8） |

## 役とモデル

| 役 | 指示 | 数 |
|---|---|---|
| writer | [agents/writer.md](agents/writer.md) | 波ごとに単位の数だけ（差し戻しの周は差し戻された単位だけ） |
