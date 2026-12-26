# prd-spec-ledger の形式モデル

prd-spec の監査の台帳（項目 × 観点の空き）・blocked からの続き・回答の組の裁定（#392）の規則を、実装を待たずに TLC で確かめる。設計は #392 の設計ノートの A1・B2〜B4・C と「形式検証」の性質 1〜4。

| ファイル | 性質 | 中身 |
|---|---|---|
| `LedgerFill.tla` | 1 | 台帳を埋める輪（監査 → 記録 → 空きを渡し直す `cover<k>`）。監査役は渡された空きの任意の部分を `checked_items` に挙げる |
| `LedgerGaps.tla` | 2 | 項目の監査 digest（自身の本文と trace・1 hop の項目・trace が引く裁定）と `--reread` から決まる空き |
| `Continue.tla` | 3 | 改稿の輪のパスとゲート、輪を出た blocked の続きのゲート、続ける run の空の回答と決定 |
| `Pairs.tla` | 4 | 回答の当たった問い × ほかの回答・決定の組の列挙と、同じ cycle の 1 回の裁定、申告の包含の照合、組の裁定への回答と supersedes |
| `MC_*.tla` | | TLC の入口 |
| `check.sh` | | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
tests/formal/prd-spec-ledger/check.sh
```

`make formal-prd-spec-ledger`（`make check` に含む）と CI の `formal-prd-spec-ledger` job も同じ検査を流す。TLC はコンテナの中で動き、実行環境が無ければ止まる（skip しない。[要るものと仕組み](../../../docs/guidelines/repository-operations.md#リポジトリ自身の形式モデルの検査)）。

## 不変条件・性質と変異

| モデル | 不変条件・性質 | 意味 | 落とす変異（`Mut`） |
|---|---|---|---|
| LedgerFill | `Terminates`（`<>`、`WF_vars(Next)`） | 輪は有限回で「埋まる」か「止まる」で終わる | `nostop`（減らなくても止めず、渡し直しの上限も無い） |
| LedgerFill | `FilledMeansNoGaps`・`StuckHasGaps`・`ReworkBounded` | 埋まったのは空きが 0 のときだけ、止まるのは空きが残るときだけ、渡し直しは `MAX_CHECK_REWORK` 回まで | `fillearly`（減っただけで埋まったことにする） |
| LedgerGaps | `ChangedAreGaps` | 編集した項目・それを名指す項目・引いた裁定が変わった項目・`--reread` の行は空き | `nohop`・`noground`・`noreread` |
| LedgerGaps | `NoSpuriousGaps` | 記録した行のうち、上の理由の無いものは空きでない | `global`（digest に木全体を入れる） |
| Continue | `PassBound` | パスは `MAX_AUDIT_PASSES × (1 + cont_n)` まで | `emptycontinues`（空の回答でも輪へ戻る）・`nocontn`（決定で cont_n を足さない） |
| Continue | `GateBound` | ゲートは `MAX_GATES + 2 × cont_n` まで（続きのゲートの回答待ちと空の回答の後は 1 つ足す） | — |
| Continue | `GateNamesUnique` | 続きのゲートもゲートに数え、名前 `g<gates>` が衝突しない | `reusegate` |
| Continue | `NoPassWithoutDecision` | 空の回答で止まった run はパスを足さない | `emptyadds` |
| Pairs | `Closed` | 回答を当てた後の裁定と照合を終えると、裁定の無い組が 0 になる | `abside`（answered_by を b 側に入れる）・`flowonly`（組を flow だけで決める旧い規則: flow を変えたときだけ組を裁定する） |
| Pairs | `Settles` | 裁定の輪は id を使い切る前に終わる | `rulingside`（組の裁定を b 側に入れる） |
| Pairs | `NoStall` | 包含の照合が止めるのは、漏らした組が裁定の無いまま残るときだけ（申告にあって今は無い組、supersedes で消えた組では止めない） | `equalcheck`（申告と等号で照らす） |
| Pairs | `Detects` | 申告から漏れた組は必ず検出される（漏らした組そのもの `lost` から立て、照合の式は使わない。照合を終えると、その組は消えたか裁定されている） | `nocheck`（照らさない） |
| Pairs | `RulingAnswerAddsNoPair` | 組の裁定に回答が当たっても新しい組は生まれない | `aside`（回答が当たった組の裁定を a 側に入れる） |

証人 `W_*` は、埋まる・止まる・渡し直しの後に埋まる、1 hop だけ・裁定だけ・読み直しだけで空きになる、続けてパスが増える・空の回答で止まる・続けた後に聞く、回答と決定の組・2 回の裁定・supersedes で組が消えて閉じる・申告の漏れの検出・組の裁定への回答、の道があることを示す。

## 探索の範囲とモデルの外

- LedgerFill: 項目 3、`MAX_CHECK_REWORK` = 3、初めの空きは項目の部分集合の全て。
- LedgerGaps: 項目 3（b が a を名指す、c が裁定を引く）× 役 2、項目ごとの編集 1 回、裁定の変更 1 回、round 3 まで、`--reread` は記録した行の部分集合の全て。
- Continue: `MAX_AUDIT_PASSES` = 2・`MAX_GATES` = 2 に縮め、続ける回数 `cont_n` は 2 まで（実物に上限は無い。上限が cont_n ごとに有限であることを見る）。
- Pairs: 問い 3（targets は x・x・z、候補の flow_refs は無しか y）、決定 1（y。組の裁定の後に supersedes で覆しうる）、answered_by 1（x）、申告から組を漏らすのは run に 1 回まで、裁定の id は 5 つまで。
- モデルの外: 監査役が `checked_items` を正直に申告するか、resolver の判定の質、digest の材料を実際のファイルから取る処理（unittest の `coverage` の全数テストが見る）。
