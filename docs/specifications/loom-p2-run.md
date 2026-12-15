# 仕様書: loom P2 の段の data と run の始め方

## 表記規約

仕様項目の語尾の区分と主体の意味は [loom-p2.md](../requirements/loom-p2.md) の「表記規約」「用語」に従う。本文書は `####` 見出し 1 つを 1 仕様項目とする。

## 対象範囲

本文書は、段と playbook の data、run を始める `expand`（入力の固定と todo の展開）、mode の流れとの排他を定める。run の進め方は [loom-p2-driver.md](loom-p2-driver.md)、子のスキルの入力と指摘の記録は [loom-p2-children.md](loom-p2-children.md) が定める。

契約の形（欄・型・置き場の名前）は本文書に写さない。次の正本を参照する。

| 事柄 | 正本 |
|---|---|
| `LOOM_RUN`・`LOOM_TODO` の形と、名前・番号の照合 | `plugins/loom/skills/ledger/references/api.md`（以下 API）の「run の入力の契約」「todo の契約」 |
| 段・層・基準の種類・`check` の名前・指摘の種類の語彙 | API の「語彙」「書き手の登録」と pure の `STAGE_IDS`・`LAYER_IDS`・`LAYER_STAGE`・`CRITERION_KINDS`・`FINDING_CHECKS`・`CLAIM_KINDS` |
| 判断ログの形 | API の「判断ログ」 |
| playbook の段の並び | [設計文書](../design/loom-playbook.md) の「goal・todo・playbook」の playbook の表 |

設計の理由と部品の構造は [P2 の詳細設計](../design/loom-p2-stage-driver.md) にある。

### 本文書が実現する要求

各仕様項目と要求の対応は、末尾のトレーサビリティ表を正とする。

## 用語定義

| 用語 | 意味 |
|---|---|
| 部分 | 手の中で driver が子のスキルへ頼む 1 つの単位。`design`・`machine`（1 つの機械検査）・`llm`・`repro`・`record`・`generate` のどれか |
| 呼び出し | driver が 1 つの部分を子のスキルへ頼む 1 回。id を持つ |
| 前の run | 黒板の run のうち、todo を持つ最後の run |
| 入力の 5 つ | `expand` の入力のうち前の run と比べるもの: `repo`・spec の path の集合・`check`・`test`・`measure` |
| 拒む | 終了コード 2 で終わり、出力を `{ ok: false, error, problems? }` にし、黒板のどのファイルも（判断ログの行も）書かないこと |

## 機能仕様

### 段と playbook の data

#### SP-LOOMP2RUN-001 段の data の値
段の data は、`STAGE_IDS` の全ての段を 1 つずつ持たなければならない。`test` と `impl` の段の値は次のとおりとしなければならない。`analyze`・`prd`・`spec`・`check` の段は部分を持たない（`parts` が null）。

| 段 | 照らす先の層 | 部分の並び | 外させない基準の種類 | 外さないときに要る入力 | LLM の指摘の種類 |
|---|---|---|---|---|---|
| `test` | `spec` | [SP-LOOMP2DRIVER-012](loom-p2-driver.md) の手の表のとおり | `repro`・`numeric`・`invariant` | `test` | `doc_mismatch` |
| `impl` | `spec`・`test` | [SP-LOOMP2DRIVER-013](loom-p2-driver.md) の手の表のとおり | `repro`・`numeric`・`invariant` | `measure`（goal に `numeric` の基準があるときだけ） | `doc_mismatch`・`behavior` |

ほかの段の「要る入力」は空とし、「LLM の指摘の種類」は持たない。「LLM の指摘の種類」は、段の LLM の部分で audit が受け付ける `claim_kind` の集合とする（`test` の段には再現できる実装が無いので、振る舞いの指摘を返させない。2026-12-16 の利用者の決定）。`repo` は常に要り、`spec` が要るかは SP-LOOMP2RUN-019 が照らすので、どの段の「要る入力」にも置かない。

#### SP-LOOMP2RUN-002 playbook の data
playbook の data は、設計文書の playbook の表と同じ `create`・`fix`・`review` の 3 つを、それぞれ `id`・段の並び・`when` を持つ項として持たなければならない。

#### SP-LOOMP2RUN-003 data の凍結
段と playbook の data は、入れ子の全てまで凍結しなければならない。

#### SP-LOOMP2RUN-004 語彙を写さない
段の data は、段・層・基準の種類・`check` の名前・指摘の種類を ledger の語彙から読まなければならず、写しを持ってはならない。`check` の名前は、ledger の登録簿から導いた書き手ごとの名前（`FINDING_CHECKS`）から読まなければならない。

#### SP-LOOMP2RUN-005 data の形の検査
data の形の検査は、次の全てを照らし、外れたものを全て問題として返さなければならない。実の data では問題が 0 件でなければならない。

- 段の id が `STAGE_IDS` に在って重ならず、`STAGE_IDS` の全てがある。
- 照らす先の層と部分の層が `LAYER_IDS` に、外させない基準の種類が `CRITERION_KINDS` の鍵に在る。
- LLM の部分を持つ段が、`CLAIM_KINDS` の値の重ならない空でない列を「LLM の指摘の種類」に持ち、LLM の部分を持たない段は持たない。
- 部分の `check` が `FINDING_CHECKS` のどれかの種類の名前に在る。
- 手 2・4 の部分が、機械 → LLM → 再現 → 記録の順に並ぶ。
- 要る入力の `flag` が SP-LOOMP2RUN-006 の集合に、`when` が `CRITERION_KINDS` の鍵に在る。
- playbook の段が段の data に在り、`check` を除いて `STAGE_RANK` の昇順に並ぶ。playbook の `id` が重ならない。

#### SP-LOOMP2RUN-006 入力の集合
`expand` の入力の集合は、`repo`・`spec`・`check`・`test`・`measure` の 5 つを全て持たなければならない。前の run と比べる入力（SP-LOOMP2RUN-009）と段の要る入力は、この集合から引かなければならない。

### run を始める

#### SP-LOOMP2RUN-007 始めてよい黒板
`expand` は、次の全てを満たす黒板でだけ run を始めなければならない。外れたら拒む。

- goal の契約が照合済み（goal の status の照合済みの版が goal の契約の `version` と等しい）。
- mode の流れの台帳が無い（SP-LOOMP2RUN-022）。
- 前の run が無いか、前の run の `LOOM_RUN` が終わり（`end`）を持つ。
- 前の run があれば、入力の 5 つが前の run と同じ（SP-LOOMP2RUN-009）。
- 前の run があれば、goal の契約の `version` が前の run と同じ（SP-LOOMP2RUN-023）。

#### SP-LOOMP2RUN-008 前の run
`expand` は、todo を持たない run（`LOOM_RUN` だけがあるもの）を前の run にしてはならない。todo を持つ run が無ければ、入力を比べてはならない。

#### SP-LOOMP2RUN-009 前の run と入力を比べる
`expand` は、入力の 5 つを前の run の `LOOM_RUN` の値と比べ、1 つでも違えば拒まなければならない。拒むときの `problems` には、違う欄を全て挙げなければならない。比べ方は次のとおりとする。

- 比べるのは `LOOM_RUN` に書く値どうし（SP-LOOMP2RUN-012）とする。`repo` は realpath、spec の path はその `repo` からの相対 path にしてから比べる。
- spec の path だけを集合として比べる。`check` は argv の列として順も比べる。
- `measure` は定義の中身で比べ、渡したファイルの path は比べない。
- playbook と `--skip` は比べない。

同じなら、残っている子の台帳をそのまま続けて使わなければならない。違う入力を受けて子の台帳を作り直す方法は採らない（2026-12-16 の利用者の決定）。

#### SP-LOOMP2RUN-010 run の番号と書き直し
新しい run の番号は、前の run の番号に 1 を足したものとしなければならない。ただし、番号 n の `LOOM_RUN` があって番号 n の todo が無い（前の `expand` が途中で落ちた）ときは、番号 n で `LOOM_RUN` と todo の両方を書き直さなければならない。

#### SP-LOOMP2RUN-011 書く順
`expand` は、判断ログの外した段の行 → `LOOM_RUN` → todo の順に書かなければならない。書き直し（SP-LOOMP2RUN-010）では、同じ run の番号と段の行が判断ログに既にあれば書かず、無い行だけを書かなければならない。判断ログの行を消してはならない。

#### SP-LOOMP2RUN-012 `LOOM_RUN` の値
`expand` が書く `LOOM_RUN` は、API の `LOOM_RUN_SCHEMA` を満たし、次の値を持たなければならない。

- `run` はファイル名の番号、`repo` は渡した repo の realpath、`goal_version` は goal の契約の `version`。
- `refs` は渡した仕様ごとに 1 項で、層 `spec`、repo からの相対 path、中身の指紋（`contentHash`）を持つ。
- `checks`・`test` は渡した argv（`test` は渡さなければ null）。
- `measure` は渡した測定の定義の中身（渡さなければ空の配列）とする。定義の path を持ってはならない。
- `calls` は空の配列、`frames` は空の map、`end` は null。

#### SP-LOOMP2RUN-013 `--spec` の条件
`--spec` は、repo の中にあり、symlink を通らない通常のファイルで、仕様の ID（SP-LOOMP2CHILD-026 の形）を 1 つ以上持たなければならない。外れたら拒む。

#### SP-LOOMP2RUN-014 `--test` の要否
`--test` は、外さない段の要る入力に `test` があるとき（`test` の段を外さないとき）に必須としなければならない。必須なのに無ければ拒む。

#### SP-LOOMP2RUN-015 `--measure` の要否と写し
`--measure` は、外さない段の要る入力に、goal の基準の種類が当たる `measure` があるとき（goal に `numeric` の基準があり `impl` を外さないとき）に必須としなければならない。必須なのに無ければ拒む。`expand` は測定の定義を `out/loom/measure-<run>.json` に 1 回だけ書かなければならず、`step` はこのファイルを書いてはならない（読んで path を子に渡すだけにする）。

### todo の展開

#### SP-LOOMP2RUN-016 todo の項目
`expand` は、playbook の段の順に todo の項目を並べ、`--skip` の無い段を `pending`、ある段を `skipped`（`reason` は渡した理由）にしなければならない。外した段は、判断ログに `kind: skip` の行を段ごとに 1 行書かなければならない。

#### SP-LOOMP2RUN-017 `--skip` の値
`expand` は、`--skip` の段が選んだ playbook に無いとき、同じ段を 2 度以上渡したとき、理由が空のときに拒まなければならない。

#### SP-LOOMP2RUN-018 todo の検査 T1（並びと理由）
todo の検査は、項目が playbook の段と同じ順で全ての段を持ち、`skipped` の項目が理由を持たないときに問題を返さなければならない。

#### SP-LOOMP2RUN-019 todo の検査 T2（照らす先）
todo の検査は、外さない段の照らす先の層ごとに、その層を作る段が前に在って外していないか、`refs` にその層がなければ問題を返さなければならない。

#### SP-LOOMP2RUN-020 todo の検査 T3（基準の種類）
todo の検査は、goal の基準の種類が要る段（段の data の外させない基準の種類に、その種類がある段）を外していれば問題を返さなければならない。

#### SP-LOOMP2RUN-021 todo の検査で拒む
`expand` は、todo の検査が問題を 1 つでも返したら拒まなければならない。`problems` には、問題の全てを挙げなければならない。

### mode の流れとの排他

#### SP-LOOMP2RUN-022 1 つの黒板で混ぜない
`expand` は mode の流れの台帳がある黒板で拒まなければならず、mode の流れの `init` は `LOOM_RUN` がある黒板で拒まなければならない。

### goal の版

#### SP-LOOMP2RUN-023 前の run と goal の版を比べる
`expand` は、前の run があれば、goal の契約の `version` を前の run の `LOOM_RUN.goal_version` と比べ、違えば拒まなければならない。拒むときの `problems` には `goal_version` を挙げなければならない。goal の status だけの変化では拒んではならない。

## 検証方法

検証の置き場の記号は [P2 の詳細設計](../design/loom-p2-stage-driver.md) の「テストの構造」に従う。ケースの正本は `traceability.config.json` の `scenarios` の各 SP の項で、ここには写さない。方法の正本は次の表の各 SP の 1 行とし、トレーサビリティ表はその行を参照する。

| 仕様項目 ID | 手段 | 入力と観測（条件・境界） |
|---|---|---|
| SP-LOOMP2RUN-001 | 純関数の単体（U） | 正常: P2-D-1.1・P2-D-2.1・P2-D-8.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-001 の項。 |
| SP-LOOMP2RUN-002 | 純関数の単体（U） | 正常: P2-D-3.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-002 の項。 |
| SP-LOOMP2RUN-003 | 純関数の単体（U） | 正常: P2-D-4.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-003 の項。 |
| SP-LOOMP2RUN-004 | 純関数の単体（U）・一致の性質（A） | 正常: P2-D-5.1・P2-A-8.1。回復: 当てない。異常: P2-D-5.2・P2-A-8.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-004 の項。 |
| SP-LOOMP2RUN-005 | 純関数の単体（U） | 正常: P2-D-6.1。回復: 当てない。異常: P2-D-6.2・P2-D-8.2・P2-D-8.3。境界: P2-D-6.3。入力と期待の値は scenarios の SP-LOOMP2RUN-005 の項。 |
| SP-LOOMP2RUN-006 | 純関数の単体（U） | 正常: P2-D-7.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-006 の項。 |
| SP-LOOMP2RUN-007 | driver の CLI の通し（W） | 正常: P2-E-1.1・P2-E-1.6。回復: P2-E-1.6。異常: P2-E-1.2・P2-E-1.4・P2-E-1.5。境界: P2-E-1.3。入力と期待の値は scenarios の SP-LOOMP2RUN-007 の項。 |
| SP-LOOMP2RUN-008 | driver の CLI の通し（W） | 正常: 当てない。回復: P2-E-3.3・P2-E-3.5。異常: P2-E-3.4。境界: P2-E-3.3・P2-E-3.5。入力と期待の値は scenarios の SP-LOOMP2RUN-008 の項。 |
| SP-LOOMP2RUN-009 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-E-2.14。回復: P2-E-2.11・P2-I-3。異常: P2-E-2.1・P2-E-2.2・P2-E-2.3・P2-E-2.4・P2-E-2.5・P2-E-2.6・P2-E-2.10。境界: P2-E-2.6・P2-E-2.7・P2-E-2.8・P2-E-2.9・P2-E-2.10・P2-E-2.12・P2-E-2.13。入力と期待の値は scenarios の SP-LOOMP2RUN-009 の項。 |
| SP-LOOMP2RUN-010 | driver の CLI の通し（W） | 正常: P2-E-3.1。回復: P2-E-3.2。異常: 当てない。境界: P2-E-3.2。入力と期待の値は scenarios の SP-LOOMP2RUN-010 の項。 |
| SP-LOOMP2RUN-011 | driver の CLI の通し（W） | 正常: P2-E-13.2。回復: P2-E-4.1・P2-E-4.2。異常: 当てない。境界: P2-E-4.3。入力と期待の値は scenarios の SP-LOOMP2RUN-011 の項。 |
| SP-LOOMP2RUN-012 | driver の CLI の通し（W） | 正常: P2-E-5.1・P2-E-8.3。回復: 当てない。異常: 当てない。境界: P2-E-5.2。入力と期待の値は scenarios の SP-LOOMP2RUN-012 の項。 |
| SP-LOOMP2RUN-013 | driver の CLI の通し（W）・一致の性質（A） | 正常: P2-E-6.5。回復: 当てない。異常: P2-E-6.1・P2-E-6.2・P2-E-6.4。境界: P2-E-6.3・P2-E-6.5。入力と期待の値は scenarios の SP-LOOMP2RUN-013 の項。 |
| SP-LOOMP2RUN-014 | driver の CLI の通し（W） | 正常: P2-E-7.3。回復: 当てない。異常: P2-E-7.1。境界: P2-E-7.2。入力と期待の値は scenarios の SP-LOOMP2RUN-014 の項。 |
| SP-LOOMP2RUN-015 | driver の CLI の通し（W） | 正常: P2-E-8.3。回復: 当てない。異常: P2-E-8.1。境界: P2-E-8.2・P2-E-8.4。入力と期待の値は scenarios の SP-LOOMP2RUN-015 の項。 |
| SP-LOOMP2RUN-016 | driver の CLI の通し（W） | 正常: P2-E-9.1。回復: 当てない。異常: 当てない。境界: P2-E-9.2。入力と期待の値は scenarios の SP-LOOMP2RUN-016 の項。 |
| SP-LOOMP2RUN-017 | driver の CLI の通し（W） | 正常: P2-E-9.1。回復: 当てない。異常: P2-E-17.1・P2-E-17.2。境界: P2-E-17.3。入力と期待の値は scenarios の SP-LOOMP2RUN-017 の項。 |
| SP-LOOMP2RUN-018 | 純関数の単体（U） | 正常: P2-E-10.2。回復: 当てない。異常: P2-E-10.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-018 の項。 |
| SP-LOOMP2RUN-019 | 純関数の単体（U）・driver の CLI の通し（W） | 正常: P2-E-11.3。回復: 当てない。異常: P2-E-11.1・P2-E-11.2。境界: P2-E-11.3。入力と期待の値は scenarios の SP-LOOMP2RUN-019 の項。 |
| SP-LOOMP2RUN-020 | 純関数の単体（U）・driver の CLI の通し（W） | 正常: P2-E-12.2。回復: 当てない。異常: P2-E-12.1。境界: P2-E-12.2。入力と期待の値は scenarios の SP-LOOMP2RUN-020 の項。 |
| SP-LOOMP2RUN-021 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-E-13.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-021 の項。 |
| SP-LOOMP2RUN-022 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-M-1.1・P2-M-1.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2RUN-022 の項。 |
| SP-LOOMP2RUN-023 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-E-14.1。境界: P2-E-14.2。入力と期待の値は scenarios の SP-LOOMP2RUN-023 の項。 |

## トレーサビリティ表

テストはまだ仕様の ID を持たないので、全ての行を未着手とする。

| 要求 ID | 仕様項目 ID | 検証方法 | ステータス |
|---|---|---|---|
| PR-LOOMP2-001 | SP-LOOMP2RUN-001 | [検証方法](#検証方法) の SP-LOOMP2RUN-001 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-001 | [検証方法](#検証方法) の SP-LOOMP2RUN-001 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2RUN-001 | [検証方法](#検証方法) の SP-LOOMP2RUN-001 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-002 | [検証方法](#検証方法) の SP-LOOMP2RUN-002 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-003 | [検証方法](#検証方法) の SP-LOOMP2RUN-003 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-004 | [検証方法](#検証方法) の SP-LOOMP2RUN-004 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-005 | [検証方法](#検証方法) の SP-LOOMP2RUN-005 行 | 未着手 |
| PR-LOOMP2-010 | SP-LOOMP2RUN-006 | [検証方法](#検証方法) の SP-LOOMP2RUN-006 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2RUN-007 | [検証方法](#検証方法) の SP-LOOMP2RUN-007 行 | 未着手 |
| PR-LOOMP2-010 | SP-LOOMP2RUN-008 | [検証方法](#検証方法) の SP-LOOMP2RUN-008 行 | 未着手 |
| PR-LOOMP2-010 | SP-LOOMP2RUN-009 | [検証方法](#検証方法) の SP-LOOMP2RUN-009 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2RUN-010 | [検証方法](#検証方法) の SP-LOOMP2RUN-010 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-011 | [検証方法](#検証方法) の SP-LOOMP2RUN-011 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2RUN-011 | [検証方法](#検証方法) の SP-LOOMP2RUN-011 行 | 未着手 |
| PR-LOOMP2-010 | SP-LOOMP2RUN-012 | [検証方法](#検証方法) の SP-LOOMP2RUN-012 行 | 未着手 |
| PR-LOOMP2-013 | SP-LOOMP2RUN-012 | [検証方法](#検証方法) の SP-LOOMP2RUN-012 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2RUN-013 | [検証方法](#検証方法) の SP-LOOMP2RUN-013 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-014 | [検証方法](#検証方法) の SP-LOOMP2RUN-014 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-015 | [検証方法](#検証方法) の SP-LOOMP2RUN-015 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2RUN-015 | [検証方法](#検証方法) の SP-LOOMP2RUN-015 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-016 | [検証方法](#検証方法) の SP-LOOMP2RUN-016 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-017 | [検証方法](#検証方法) の SP-LOOMP2RUN-017 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-018 | [検証方法](#検証方法) の SP-LOOMP2RUN-018 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-019 | [検証方法](#検証方法) の SP-LOOMP2RUN-019 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2RUN-019 | [検証方法](#検証方法) の SP-LOOMP2RUN-019 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-020 | [検証方法](#検証方法) の SP-LOOMP2RUN-020 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2RUN-021 | [検証方法](#検証方法) の SP-LOOMP2RUN-021 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2RUN-022 | [検証方法](#検証方法) の SP-LOOMP2RUN-022 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2RUN-023 | [検証方法](#検証方法) の SP-LOOMP2RUN-023 行 | 未着手 |
| PR-LOOMP2-010 | SP-LOOMP2RUN-023 | [検証方法](#検証方法) の SP-LOOMP2RUN-023 行 | 未着手 |

## ID の扱い

欠番は無い。
