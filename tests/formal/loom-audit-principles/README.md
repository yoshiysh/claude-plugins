# loom-audit-principles の形式モデル

loom/audit の原則の索引と観点の種（#333）の、読んだ記録の状態機械の形式モデル。計画の段で原則の本文を読む（波ごとの記録）→ 計画の受理（読んだ原則だけを種に挙げる）→ ファイルの段の指摘（観点の種の原則だけを挙げる）→ 出力の対。設計は [audit の設計「原則の索引と観点の種（#333）」](../../../plugins/loom/skills/audit/references/design.md)。

| ファイル | 中身 |
|---|---|
| `LoomAuditPrinciples.tla` | 状態機械と不変条件・証人。定数 `Mut` で規則を 1 つずつ外す |
| `MC.tla` | TLC の入口 |
| `check.sh` | 正しいモデル・証人・変異を TLC で流し、合否を返す |

```bash
TLA2TOOLS="$PWD/tools/formal/tla2tools.jar" tests/formal/loom-audit-principles/check.sh
```

`make formal-loom-audit-principles`（`make check` に含む）と CI の `formal-loom-audit-principles` job も同じ検査を流す。jar の sha256 は `versions.mk` の `TLA2TOOLS_SHA256` と照らし、違えば止まる。

## 不変条件と変異

| 不変条件 | 意味 | 落とす変異（`Mut`） |
|---|---|---|
| `AcceptedWereRead` | 受理した計画の種は、受理した波で読んだ原則にある | `noreset`（波が替わっても記録を空にしない）・`noreadcheck`（読みを照らさない） |
| `AcceptedKnown` | 受理した計画の種は索引にある | `readany`（索引に無い名前も読めて通る） |
| `ReadsOnlyInPlan` | 読みが起きるのは計画の段だけ | `readanystep` |
| `FindingCitesSeed` | ファイルの段の指摘が挙げた原則は、受理した計画の種にある | `findinganyname` |
| `FullReviewNoPair` | 全文レビューの指摘は原則を挙げない | `fullreviewpair` |
| `OutputFromSeeds` | 出力の指摘の原則は、受理した計画の種にある | `outany` |

証人 `W_*` は、種のある計画が受理される・読んでいない種で拒まれる・計画をやり直した波でも受理される・指摘が原則を挙げる・種が出力に写る、道があることを示す。

## 探索の範囲とモデルの外

- 原則は索引に 2 つと索引に無い名前 1 つ、波は 2、worker は 1。種は名前の部分集合の全て。
- モデルの外: 原則の本文の中身と `changed` の妥当性（機械で確かめられない）、観点の指紋 `lens_set` に種が入らないこと、名寄せした指摘の対の重複排除（`principles.test.mjs`）、原則ファイルの形の検査（`principles.test.mjs`）、起動数が増えないこと（`principles.test.mjs`）。

## モデルの外（その 2）

- worker と call の次元は持たない（1 つに畳む）。別 worker・別 call の拒否は `principles.test.mjs` の通しのテストで照らす。
- 観点ごとの seeds は 1 つの集合に畳む。「その観点の seeds に限る」は `checkFileResult` の単体テストで照らす。
- `FullReviewNoPair`・`ReadsOnlyInPlan` はガードを不変条件に書き直したもので、変異（`fullreviewpair`・`readanystep`）で実装側のガードが外れたときに落ちることを見るための置き場である。意味のある検査は主に `noreset`・`noreadcheck`・`readany`。
- 再計画は file→plan の 1 経路だけをモデルにする（plan→unit_verify→plan と新しい pending の経路は、後者が読みの記録を持たないことをテストで照らす）。
