# 仕様書: loom P2 の子のスキルの入力と指摘の記録

## 表記規約

仕様項目の語尾の区分と主体の意味は [loom-p2.md](../requirements/loom-p2.md) の「表記規約」「用語」に従う。本文書は `####` 見出し 1 つを 1 仕様項目とする。

## 対象範囲

本文書は、段の流れで子のスキル（test・design・implement・verify・audit）が受ける入力と振る舞い、指摘の記録の書き方、driver と子が共有する ledger の部品を定める。driver の判定は [loom-p2-driver.md](loom-p2-driver.md)、run の始め方は [loom-p2-run.md](loom-p2-run.md) が定める。

契約の形は写さず、次の正本を参照する。

| 事柄 | 正本 |
|---|---|
| `TEST_DESIGN`・`FINDINGS_SCHEMA`（欄 `call` を含む）・`LOOM_RUN`・status の共通の欄 `loom_call`・`TEST_STATUS.design_version` の形 | `plugins/loom/skills/ledger/references/api.md`（以下 API）の「契約ファイル」「指摘の契約」「run の入力の契約」「テストの設計の契約」 |
| ledger の関数の名前・引数・返り値・分類（bind・read・pure） | API の「公開 API」 |
| 書き手の種類と `check` の名前の登録 | API の「書き手の登録」 |
| 受理の判定の分け方 | `plugins/loom/skills/loom/references/design.md` の「受理の判定（`classifyFindings`）」の表 |
| 不変条件の静的な検査（INV-1〜4） | API の「不変条件の静的な検査」 |

設計の理由と部品の構造は [P2 の詳細設計](../design/loom-p2-stage-driver.md) にある。

### 本文書が実現する要求

各仕様項目と要求の対応は、末尾のトレーサビリティ表を正とする。

## 用語定義

[loom-p2-run.md](loom-p2-run.md) と [loom-p2-driver.md](loom-p2-driver.md) の用語定義に、次を足す。

| 用語 | 意味 |
|---|---|
| 段の流れの引数 | 子の CLI に足す `--stage`・`--loom-call`・`--layer-target`・`--claim-kind`・`--spec` |
| 段の流れの台帳 | `--spec` を受けた `init` で作った子の台帳 |
| ファイルの項 | `TEST_DESIGN.files` の 1 項 |
| 確かめた指摘 | audit が引用を照らして受け付けた指摘（status の確定の指摘） |

## 機能仕様

### 呼び出しの id を残す

#### SP-LOOMP2CHILD-001 子は呼び出しの id を残す
子は、`--loom-call` で受けた id を次のとおり残さなければならない。

- 記録を書くコマンド（test・design の `check`、verify の `before`・`full`、audit の `record`）は、指摘の記録の `call` に書く。
- 止まりうるコマンド（test・design・implement の `init`・`restart`、audit の `init`・`reframe`、verify の `init`・`before`・`full`・`repro`）は、status の `loom_call` に書く。
- test・design の `check` は status の `loom_call` を書いてはならない（止まらずに記録を書くか、終了コード 2 で終わるため）。

`--loom-call` の値が呼び出しの id の型（`CALL_ID`）に合わなければ、子は終了コード 2 で終わり、記録も status も書いてはならない。

### 引用と path

#### SP-LOOMP2CHILD-002 audit は表記を解いて引用を照らす
audit は、`--layer-target` で受けた表記を自分で解いたファイルの本文で、役が返した指摘の引用を照らさなければならない（`quoteProblem`）。役が返す path は、その指摘の層の表記のどれかでなければならない。引用が本文に無い、path がどの表記にも無い、path が別の層の表記の指摘を、確かめた指摘にしてはならない。記録の `path` には受けた表記をそのまま書き、絶対 path にしてはならない。表記の解き方は、repo からの相対 path は `LOOM_RUN.repo`、`attached:` は `readAttached`、`contract:` は種類の置き場とする。

#### SP-LOOMP2CHILD-003 `contract:` の本文
audit は、`contract:<種類>` の表記の引用を、ledger が契約のファイルを書くときと同じ直列化の本文（`contractText`）で照らさなければならない。

### テストの設計

#### SP-LOOMP2CHILD-004 `TEST_DESIGN` の値
test は、`TEST_DESIGN`（`out/test/test-design.json`）を API の形で書き、`version` を `files` と `spec` の `canon` の `contentHash` にしなければならない。ケースの id は、そのファイルの id に `C<n>` を足した形でなければならない。照合に外れる役の出力から `TEST_DESIGN` を書いてはならない。人と audit は、この JSON を写しの文書なしで読む。

#### SP-LOOMP2CHILD-005 テストのファイルの仕様の ID
test のテストを書く役は、テストのファイルの名前か本文に、そのファイルのケースの `covers` の全ての仕様の ID を書かなければならない（照らすのは SP-LOOMP2CHILD-035）。

### 子の入力の前提

#### SP-LOOMP2CHILD-006 分かれ目
子は、段の流れか mode の流れかを、`init` では `--spec` の有無で、ほかのコマンドでは段の流れの台帳か（test・design）、`TEST_DESIGN` の在る無し（implement・verify）で分けなければならない。段の名前と比べて分けてはならない（INV-3(c)）。

#### SP-LOOMP2CHILD-007 test の `init`
test の `init` は、`--spec` を受けたら `DESIGN` を求めずに段の流れの台帳を作らなければならない。`--spec` を受けなければ今のまま（`DESIGN` が無ければ拒む）とする。

#### SP-LOOMP2CHILD-008 test の単位
段の流れの test の単位は `TEST_DESIGN` のファイルの項とし、単位の id をファイルの id、`design_hash` をそのファイルの項の `canon` の `contentHash`、`design_version` を `TEST_DESIGN.version` にしなければならない。

#### SP-LOOMP2CHILD-009 test の執筆の役の入力
段の流れの test の執筆の役（`test_writer`）には、`unit` にファイルの項、`design` に `TEST_DESIGN` を渡さなければならない。

#### SP-LOOMP2CHILD-010 design の `init`
design の `init` は、`--spec` を受けたら、単位の `covers` を仕様の ID にし、単位の `tests` に `TEST_DESIGN.files` の path を受け持たせ、`cases`・`pins`・`repros` を書いてはならない。`--spec` を受けて `TEST_DESIGN` が無ければ、何も書かずに終了コード 2 で終わらなければならない（単位の `tests` の受け持ち先が無く、P2 の playbook は todo の検査 T2 でこの状態を起こさないため）。仕様に仕様の ID が無ければ終了コード 2 で終わる。

#### SP-LOOMP2CHILD-011 implement のテストの揃い
段の流れの implement は、単位の `tests` の全ての path が `TEST_STATUS` に指紋を持つときに、その単位のテストが揃ったとしなければならない。`tests` が空の単位は揃ったとする。

#### SP-LOOMP2CHILD-012 verify の受け持ちのファイル
段の流れの verify は、`TEST_DESIGN` だけがあれば単位を空、受け持ちのファイル（`all_owned`）を `TEST_DESIGN` の path とし、`DESIGN` もあれば単位を `DESIGN`、受け持ちのファイルを `DESIGN` の `paths` と `TEST_DESIGN` の path の和としなければならない。固定と再現のファイルは、どちらでも `TEST_DESIGN` の `role` から取り、`DESIGN` の `pins`・`repros` を使ってはならない。

#### SP-LOOMP2CHILD-013 verify の `impl_key`
verify は、`impl_key` を、`TEST_DESIGN` だけなら null、`TEST_DESIGN` と `DESIGN` があれば `implKey({ design_version, files: implFiles(DESIGN, TEST_DESIGN) })` にしなければならない。mode の流れでは `implFiles` を通さず、今の受け持ちのファイル（単位の `paths`・`tests`・`test_uses`）で `implKey` を作る。

#### SP-LOOMP2CHILD-014 固定と再現のファイルの集合
`pinSets`・`reproSets` は、`TEST_DESIGN` を受けたら、`role: 'pin'`・`role: 'repro'` のファイルの path を、単位の `pins`・`repros` と重ねずに文字列の既定の順で和に入れなければならない。`role: 'case'` のファイルを入れてはならない。null の引数は空とする。test の `check cases` と verify の `before`・`full` は、同じ集合で固定と再現のファイルを決めなければならない。

#### SP-LOOMP2CHILD-015 `restart`
test・design・implement の `restart` は、子の止まりを外し、開いたままの呼び出しを結果を取り込まずに閉じ（`dropCall`）、`--loom-call` を status に書き、黒板の契約から同期し直さなければならない。台帳が無ければ、何も書かずに終了コード 2 で終わらなければならない。test の `--step plan` はテストの設計の役を、`--step write` はテストの執筆の役を次に返さなければならない。答えた後の続きは `restart` でなく子の `next` で回る（[SP-LOOMP2DRIVER-014](loom-p2-driver.md)）。

#### SP-LOOMP2CHILD-016 `--stage` で開いている指摘を渡す
test・design の `init`・`restart` は、`--stage` を受けたら、その段の開いている指摘（`openFindings(todo, records, 段)`）を設計の役へ渡さなければならない。周 1 の `init` でも渡す。後の周で置き換わった指摘と別の段の指摘を渡してはならない。写したファイルを作ってはならない。`--stage` を受けて `--loom-call` を受けなければ、何も書かずに終了コード 2 で終わる。

#### SP-LOOMP2CHILD-017 verify の段の流れの引数
verify の `init`・`before`・`full` は、`--stage` と `--loom-call` を両方受けたときだけ、`before`・`full` の指摘の記録を書き（SP-LOOMP2CHILD-034・037）、status の `loom_call` を書かなければならない。片方だけを受けたら、何も書かずに終了コード 2 で終わらなければならない。記録は、その呼び出しの status を complete で書くときだけ書き、同じ呼び出しで止まる（`blocked`・`needs_input`。SP-LOOMP2CHILD-038）ときは書いてはならない。答えた後の `next` でその呼び出しが complete になったときに書く。

#### SP-LOOMP2CHILD-018 verify の `repro`
verify の `repro` は、`--loom-call` を受けたら、指摘を `--phase` の audit の status から読み（`--file` を受けない）、その呼び出しの項の鍵の受理の判定の `needsRepro` だけを再現しなければならない。status と再現の結果の各項の `loom_call` に id を書く。`needsRepro` が空なら、役を起動せず、結果を足さずに status を complete で書かなければならない。

#### SP-LOOMP2CHILD-019 audit の段の流れの引数
audit の `init`・`reframe` は、`--stage`・`--loom-call`・`--layer-target`・`--claim-kind` を全て受けたとき、全ての表記を解いたファイルを検査の対象にし、status の `loom_call` に id を書かなければならない。照らす先（仕様・goal）の表記のファイルにある欠陥も、層つきの確かめた指摘にする。4 つの一部だけを受けたとき、`--claim-kind` の値が ledger の `CLAIM_KINDS` に無いとき、`--layer-target` と `--target`・`--context` を一緒に受けたときは、何も書かずに終了コード 2 で終わらなければならない。

#### SP-LOOMP2CHILD-020 audit の `record`
audit の `record` は、`--phase` の status の確定の指摘を、`--loom-call` の呼び出しの項の鍵で受理の判定に通し、`required` だけを指摘の記録に書かなければならない。`unverified`・`refuted`・`needsRepro` を記録に入れてはならない。`required` が 0 件でも記録を書く。記録の重さは役が返した `FINDING_SEVERITIES` の値をそのまま使い、旧い重さを小文字に直して写してはならない。再現の部分を持たない手では、振る舞いの指摘は根拠の段 4 以上のときだけ `required` に入る（`test` の段は SP-LOOMP2CHILD-039 で振る舞いの指摘を返させない）。

#### SP-LOOMP2CHILD-021 test・design の `check`
test・design の `check` は、`--stage` と `--loom-call` を受け、呼び出しの項の `check` の機械検査を流し、指摘の記録を書かなければならない（SP-LOOMP2CHILD-033・035・036）。呼び出しが `LOOM_RUN.calls` に無い、段が違う、書き手でない `check` の呼び出し、todo が無いときは、検査を流さず何も書かずに終了コード 2 で終わらなければならない。

#### SP-LOOMP2CHILD-022 段の流れの引数を渡さなければ今のまま
子は、段の流れの引数を 1 つも受けなければ、mode の流れの今の振る舞いのまま動き、指摘の記録を書いてはならない。

### 共通の部品

#### SP-LOOMP2CHILD-023 共通の部品は ledger に 1 つ
2 つ以上の使い手（driver・子のスキル・ledger の `writeContract`）が同じ値を要る導出は、ledger の 1 つの関数だけが持たなければならない。使い手は写しも、同じ値を別の入力から導く関数も持ってはならない。対象は、契約の照合（`contractProblems`）、呼び出しの id の型（`CALL_ID`）、部分の表（`PART_HANDS`・`PART_METHOD`）、開いた呼び出しを閉じる処理（`dropCall`）、機械検査の骨組み（`runStagedCheck`）、`impl_key` のファイルの集合（`implFiles`）と指紋（`implKey`）、再現の結果の選び方（`reproResults`）と受理の判定（`classifyFindings`）、契約の本文（`contractText`）、仕様の ID（`specIds`）、固定・再現のファイルの集合（`pinSets`・`reproSets`）、開いている指摘（`openFindings`）とする。

#### SP-LOOMP2CHILD-024 `implFiles`
`implFiles(design, testDesign)` は、`DESIGN` の単位の `paths` と `TEST_DESIGN.files[].path` の和を、重ねずに文字列の既定の順で返さなければならない。null の引数は空とする。単位の `test_uses` を入れてはならない。driver の `impl` の手 4 の `sig` と、段の流れの verify の `impl_key` は、同じ黒板から同じ値にならなければならない。

#### SP-LOOMP2CHILD-025 `reproResults`
`reproResults(verifyStatus, run, key)` は、verify の status の再現の結果のうち、`loom_call` の `run.calls` の項が `part: 'repro'` で鍵の 4 つの欄が一致するものだけを返さなければならない。同じ指摘の id に複数あれば `calls` で後の id のものを使う。`verifyStatus` が null なら空を返す。別の鍵（呼び直しの前の周を含む）の再現の結果を選んではならない（audit の指摘の id は役の出力の id で、`reframe` をまたいで重なりうるため）。

#### SP-LOOMP2CHILD-026 仕様の ID
`specIds(text)` は、文の中の `/\bSP-[A-Z][A-Z0-9]*-\d+\b/g` に合う仕様の ID を、重ねずに出た順に返さなければならない。`expand` の `--spec` の照合、test・design の `init --spec`、test の `check cases`、design の `check units` は、この関数で仕様の ID を取らなければならない。

### 指摘の記録

#### SP-LOOMP2CHILD-027 段に結んだ手がかりだけが書く
`writeFindings` は、段に結ばない手がかりで呼ばれたら `LedgerError` で拒まなければならない。

#### SP-LOOMP2CHILD-028 頼まれた記録だけを書く
`writeFindings` は、todo と今の run の `LOOM_RUN` が在り、`call` が `LOOM_RUN.calls` の項で、その段が手がかりの段で、部分が記録を書く部分で、`method` がその部分の方法（`machine` は `machine`、`record` は `llm`）で、持ち主がその `check` の書き手であるときだけ書かなければならない。外れたら書かずに `LedgerError` で拒む。

#### SP-LOOMP2CHILD-029 記録の欄の導き方
`writeFindings` は、記録の `run` を todo の `run`、`entry`・`round`・`hand`・`check` を呼び出しの項、各指摘の `id` を `F<添字+1>`、`call` を渡した id にし、ファイルの名前を `findingsFile` で決めなければならない。指摘が 0 件でも書く。

#### SP-LOOMP2CHILD-030 書き直し
`writeFindings` は、同じ（run・entry・round・hand・check）の記録を、新しい `call` の記録で書き直さなければならない。`check` が違えば別の記録とする。

#### SP-LOOMP2CHILD-031 引用と path を照らさない
`writeFindings` は、引用がファイルにあるかと path の所属を照らしてはならない（形は `FINDINGS_SCHEMA` が照らす）。

#### SP-LOOMP2CHILD-032 書き手と `check` の名前
書き手の種類と `check` の名前は、`TEST_FINDINGS` が `cases`・`ids`、`DESIGN_FINDINGS` が `units`、`VERIFY_FINDINGS` が `before`・`full`・`repro`、`AUDIT_FINDINGS` が `llm` でなければならず、書き手ごとの名前の型は自分の `check` だけを受け、互いに重なってはならない。段の流れの verify は `repro` の記録を書いてはならない。

### 機械検査の指摘

機械検査の指摘の重さは全て `block` とし、層は検査を持つ生成物の層とする。1 件の指摘は各項の「1 件の単位」の 1 つに当たる。

#### SP-LOOMP2CHILD-033 `cases`
test の `check cases` は、次を層 `test` の指摘にしなければならない。

| 指摘にするもの | 1 件の単位 |
|---|---|
| 渡した仕様の ID で、どのケースの `covers` にも無いもの | 欠けた ID |
| `covers` の ID で、渡した仕様に無いもの | 仕様に無い ID |
| goal の `repro`・`invariant` の基準で、その `role`（`repro`・`pin`）のファイルが無いもの | 基準 |
| ファイルの項の `path` の重なり | 重なった path |

#### SP-LOOMP2CHILD-034 `before`
verify の `before` は、次を層 `test` の指摘にしなければならない。`case` のファイルが落ちること、`pin` のファイルが通ることは指摘にしない。

| 指摘にするもの | 1 件の単位 |
|---|---|
| `case`・`repro` のファイルが実装の前に通った | ファイル |
| `pin` のファイルが実装の前に落ちた | ファイル |
| 実装の前の結果を読めない | 読めないファイル。実行そのものが無いか読めなければ 1 件 |

#### SP-LOOMP2CHILD-035 `ids`
test の `check ids` は、次を層 `test` の指摘にしなければならない。

| 指摘にするもの | 1 件の単位 |
|---|---|
| `TEST_DESIGN` のファイルが `TEST_STATUS` に指紋を持たない | ファイル |
| ファイルの中身に、そのファイルのケースの `covers` の仕様の ID の一部か全てが無い | ファイル（欠けた ID を全て `claim` に挙げる） |

#### SP-LOOMP2CHILD-036 `units`
design の `check units` は、次を層 `design` の指摘にしなければならない。

| 指摘にするもの | 1 件の単位 |
|---|---|
| 渡した仕様の ID で、どの単位の `covers` にも無いもの | 欠けた ID |
| `TEST_DESIGN` の path で、ちょうど 1 つの code の単位の `tests` に無いもの（0 個か 2 個以上。doc の単位は数えない） | path |

#### SP-LOOMP2CHILD-037 `full`
verify の `full` は、次を層 `impl` の指摘にしなければならない。結果を読めないときは、読めない実行ごとに 1 件とする。

| 指摘にするもの | 1 件の単位 |
|---|---|
| check の失敗 | 失敗した check の argv |
| 実装の後のテストの失敗 | 落ちたファイル |
| 変異の生き残り（固定のファイルだけを持つ単位を含む） | 生き残った変異 |
| 通しの実行の失敗 | 通しの実行 |
| 数値の基準の未達・悪化 | 基準 |
| 固定・再現のファイルの実装の後の失敗 | 落ちたファイル |

#### SP-LOOMP2CHILD-038 指摘にしないもの
verify は、`before` の実行の環境の失敗を指摘にせず `blocked` で止まり、数値の判断不能を指摘にせず `needs_input` で止まらなければならない。テストの受け持ちの外への書き込みは test の取り込みの拒み（`write_outside`）、design の形と前提の照合は design の CLI の拒みに任せ、指摘にしない。

### audit の層と重さ

#### SP-LOOMP2CHILD-039 層と重さの閉集合
audit は、`--stage` を受けたとき、役に層を `LAYER_IDS`、重さを `FINDING_SEVERITIES`、`claim_kind` を受けた `--claim-kind` の値の閉集合で返させ、外れた値を受け付けてはならない（`test` の段は段の data のとおり `doc_mismatch` だけを受けるので、振る舞いの指摘を返させない）。確定の指摘の旧い 5 層の `layer` は null にする。

#### SP-LOOMP2CHILD-040 audit の repo の根
audit の `init`・`reframe` は段の流れで `--repo` を受けず、repo の相対 path の表記を `LOOM_RUN.repo` で解かなければならない。

#### SP-LOOMP2CHILD-041 役への指示と照合が同じ欄を求める
段の流れの分岐（`TEST_DESIGN` がある、または `--stage` を受けた）で、子の Workflow が役へ渡す指示（prompt）が求める欄と、CLI と Workflow の照合（design の方式設計・詳細設計の照合と取り込み、test の `test_designer` の取り込み、audit の層と重さの照合）が求める欄は、同じでなければならない。同じ指示の中で、同じ欄を空にすることと埋めることを両方求めてはならない。対象は design の方式設計と詳細設計の役（`cases`・`pins`・`repros` を書かない、`covers` は仕様の ID）、test の `test_designer`、audit の段の流れの役（層・重さ・`claim_kind` の閉集合）とする。

### ledger の P2 の形と部品

#### SP-LOOMP2CHILD-042 受理の判定
`classifyFindings(auditStatus, verifyStatus, run, key)` は、確定の指摘を「受理の判定」の表のとおりに `required`・`needsRepro`・`unverified`・`refuted` に分け、再現の結果を SP-LOOMP2CHILD-025 で選ばなければならない。`run` と `key` は両方を渡すか両方 null とし、片方だけなら `LedgerError` で拒む。両方 null（mode の流れ）なら verify の status の再現の結果を全て使う。driver、audit の `record`、verify の `repro` は、同じ鍵で同じ関数を呼ばなければならない。

#### SP-LOOMP2CHILD-043 P2 の契約の形の照合
`writeContract` は、`LOOM_RUN`（`calls`・`frames`・`end` を含む）、`TEST_DESIGN`、指摘の記録の `call`、status の `loom_call`、`TEST_STATUS.design_version` を API の形で照らし、外れたら書かずに `LedgerError` で拒まなければならない。`TEST_DESIGN` の `path` の重なりと、`covers` の ID が仕様に在るかは拒まない（`cases` が指摘にする）。`covers` の ID の型は `specIds` と同じとする。`TEST_STATUS.design_version` は null を受ける。`loom_call` を持たない status も読める。

#### SP-LOOMP2CHILD-044 呼び出しの id の型と部分の表
`CALL_ID` は `/^c[1-9]\d*$/` の型、`PART_HANDS` と `PART_METHOD` は API の値とし、凍結しなければならない。`LOOM_RUN_SCHEMA`、`FINDINGS_SCHEMA`、status の `loom_call`、子の `--loom-call` の照合、`writeFindings`、段の data の形の検査は、この 1 つの型と表を使わなければならない。

#### SP-LOOMP2CHILD-045 `contractProblems`
`contractProblems(kind, data)` は、`writeContract` と同じ照合の問題を、投げずに文の配列で返さなければならない。test の `TEST_DESIGN` の組み立ては、この照合に加えて goal の基準と相対 path の照合だけを持つ。

#### SP-LOOMP2CHILD-046 `contractText`
`contractText(data)` は、`writeContract` が書くファイルのバイトと同じ文字列を返さなければならない。

#### SP-LOOMP2CHILD-047 `dropCall`
`dropCall(L, closeWave)` は、開いた呼び出しがあれば波を締め、`calls` に `agents: 0` の行と出来事 `call_dropped` を足して `pending` を外し、閉じた id を返さなければならない。開いた呼び出しが無ければ何もせず null を返す。`closeWave` が関数でなければ、台帳を変えずに `LedgerError` で拒む。閉じた id の遅れた結果は `ingest` が拒まなければならない。

#### SP-LOOMP2CHILD-048 `runStagedCheck`
`runStagedCheck(metaUrl, stateDir, { stage, call }, compute)` は、API の照合を全て `compute` の前に済ませ、外れたら `compute` を呼ばず何も書かずに `LedgerError` で拒まなければならない。通れば `compute` を 1 回呼び、返った指摘を `writeFindings` と同じ口で書き、status を変えてはならない。持ち主は `metaUrl` から導き、INV-2 の検査は第 1 引数を照らす。

#### SP-LOOMP2CHILD-049 `implKey`
`implKey({ design_version, files })` は、引数の `canon` の `contentHash` を返さなければならない。欄の順に依らず、`files` の 1 つの指紋か `design_version` が変われば値が変わる。

#### SP-LOOMP2CHILD-050 判断ログの `skip`
判断ログの `log` は `kind: 'skip'` の行を受けなければならない。

#### SP-LOOMP2CHILD-051 公開面と静的な検査
P2 で足した ledger の export は `SURFACE` のどれか 1 つの分類に入り、`runStagedCheck` は bind の類としなければならない。INV-3(b) は、`KIND` を `contractProblems` の第 1 引数でだけ例外として許し、ほかの引数や別名を通した `KIND` を違反にしなければならない。P2 で足した子のコードに INV-1〜4 の違反があってはならない。

#### SP-LOOMP2CHILD-052 登録簿
登録簿は `TEST_FINDINGS`・`DESIGN_FINDINGS`・`LOOM_RUN`・`TEST_DESIGN` を持ち、`LOOM_RUN` は `nameOf`・`sequence` を持たなければならない。番号の抜けた `run-<n>.json`、中身の `run` とファイル名の番号が違う `run-<n>.json` を書いてはならない。

## 検証方法

検証の置き場の記号は [P2 の詳細設計](../design/loom-p2-stage-driver.md) の「テストの構造」に従う。ケースの正本は `traceability.config.json` の `scenarios` の各 SP の項で、ここには写さない。方法の正本は次の表の各 SP の 1 行とし、トレーサビリティ表はその行を参照する。

| 仕様項目 ID | 手段 | 入力と観測（条件・境界） |
|---|---|---|
| SP-LOOMP2CHILD-001 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-R1-3.1・P2-R1-3.2・P2-R1-3.3。回復: 当てない。異常: P2-R1-3.4・P2-A-6.1。境界: P2-R1-3.5・P2-A-6.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-001 の項。 |
| SP-LOOMP2CHILD-002 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-R3-2.1・P2-A-10.1。回復: 当てない。異常: P2-R3-2.2・P2-R3-2.3・P2-R3-2.4。境界: P2-A-10.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-002 の項。 |
| SP-LOOMP2CHILD-003 | 一致の性質（A） | 正常: P2-R3-4.1。回復: 当てない。異常: P2-R3-4.2。境界: P2-A-4.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-003 の項。 |
| SP-LOOMP2CHILD-004 | 子の CLI の通し（C） | 正常: P2-C-1.1。回復: 当てない。異常: P2-C-1.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-004 の項。 |
| SP-LOOMP2CHILD-005 | 子の CLI の通し（C） | 正常: P2-C-2.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-005 の項。 |
| SP-LOOMP2CHILD-006 | 静的な検査（S）・子の CLI の通し（C） | 正常: P2-C-3.1。回復: 当てない。異常: P2-C-7.3。境界: P2-C-6.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-006 の項。 |
| SP-LOOMP2CHILD-007 | 子の CLI の通し（C） | 正常: P2-C-4.1・P2-C-4.2。回復: 当てない。異常: P2-C-4.3。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-007 の項。 |
| SP-LOOMP2CHILD-008 | 子の CLI の通し（C） | 正常: P2-C-5.1・P2-C-5.2。回復: 当てない。異常: 当てない。境界: P2-C-5.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-008 の項。 |
| SP-LOOMP2CHILD-009 | 子の CLI の通し（C） | 正常: P2-C-6.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-009 の項。 |
| SP-LOOMP2CHILD-010 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-7.1。回復: 当てない。異常: P2-C-7.2・P2-C-7.3。境界: P2-A-9.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-010 の項。 |
| SP-LOOMP2CHILD-011 | 子の CLI の通し（C） | 正常: P2-C-8.1。回復: 当てない。異常: P2-C-8.2。境界: P2-C-8.3。入力と期待の値は scenarios の SP-LOOMP2CHILD-011 の項。 |
| SP-LOOMP2CHILD-012 | 子の CLI の通し（C） | 正常: P2-C-9.1・P2-C-9.2。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-012 の項。 |
| SP-LOOMP2CHILD-013 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-10.1・P2-A-1.1。回復: 当てない。異常: 当てない。境界: P2-A-1.1・P2-M-5.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-013 の項。 |
| SP-LOOMP2CHILD-014 | 純関数の単体（U）・一致の性質（A） | 正常: P2-C-11.1。回復: 当てない。異常: 当てない。境界: P2-C-11.2・P2-A-13.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-014 の項。 |
| SP-LOOMP2CHILD-015 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-12.1・P2-C-12.3・P2-C-12.4。回復: P2-C-12.2・P2-A-11.1。異常: P2-C-12.5。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-015 の項。 |
| SP-LOOMP2CHILD-016 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-13.1。回復: 当てない。異常: P2-C-13.5。境界: P2-C-13.2・P2-C-13.3・P2-C-13.4・P2-A-3.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-016 の項。 |
| SP-LOOMP2CHILD-017 | 子の CLI の通し（C） | 正常: P2-C-15.1・P2-C-15.2。回復: P2-C-15.4。異常: P2-C-15.3。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-017 の項。 |
| SP-LOOMP2CHILD-018 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-16.1。回復: 当てない。異常: 当てない。境界: P2-C-16.2・P2-C-16.3・P2-A-2.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-018 の項。 |
| SP-LOOMP2CHILD-019 | 子の CLI の通し（C） | 正常: P2-C-17.1・P2-C-17.2・P2-C-24.3。回復: 当てない。異常: P2-C-24.1・P2-C-24.2・P2-C-17.3・P2-C-17.4。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-019 の項。 |
| SP-LOOMP2CHILD-020 | 子の CLI の通し（C） | 正常: P2-C-18.1。回復: 当てない。異常: P2-F-22.1。境界: P2-C-18.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-020 の項。 |
| SP-LOOMP2CHILD-021 | 子の CLI の通し（C）・一致の性質（A） | 正常: P2-C-19.1。回復: 当てない。異常: P2-C-19.2・P2-A-12.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-021 の項。 |
| SP-LOOMP2CHILD-022 | 子の CLI の通し（C）・既存のテスト | 正常: P2-C-20.1・P2-M-4.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-022 の項。 |
| SP-LOOMP2CHILD-023 | 静的な検査（S）・一致の性質（A） | 正常: P2-C-21.1・P2-A-7.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-023 の項。 |
| SP-LOOMP2CHILD-024 | 純関数の単体（U） | 正常: P2-C-22.1。回復: 当てない。異常: 当てない。境界: P2-C-22.2・P2-C-22.3・P2-C-22.4。入力と期待の値は scenarios の SP-LOOMP2CHILD-024 の項。 |
| SP-LOOMP2CHILD-025 | 純関数の単体（U）・一致の性質（A） | 正常: P2-C-23.1。回復: P2-C-23.6。異常: 当てない。境界: P2-C-23.2・P2-C-23.3・P2-C-23.4・P2-C-23.5。入力と期待の値は scenarios の SP-LOOMP2CHILD-025 の項。 |
| SP-LOOMP2CHILD-026 | 純関数の単体（U）・一致の性質（A） | 正常: P2-C-25.1。回復: 当てない。異常: 当てない。境界: P2-C-25.1・P2-A-9.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-026 の項。 |
| SP-LOOMP2CHILD-027 | 純関数の単体（U） | 正常: 当てない。回復: 当てない。異常: P2-F-1.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-027 の項。 |
| SP-LOOMP2CHILD-028 | 純関数の単体（U） | 正常: P2-F-3.1。回復: 当てない。異常: P2-F-2.1・P2-F-2.2・P2-F-2.3・P2-F-2.4・P2-F-2.5・P2-F-2.6。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-028 の項。 |
| SP-LOOMP2CHILD-029 | 純関数の単体（U） | 正常: P2-F-3.1。回復: 当てない。異常: 当てない。境界: P2-F-3.2・P2-F-3.3。入力と期待の値は scenarios の SP-LOOMP2CHILD-029 の項。 |
| SP-LOOMP2CHILD-030 | 純関数の単体（U） | 正常: 当てない。回復: P2-F-4.1。異常: 当てない。境界: P2-F-4.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-030 の項。 |
| SP-LOOMP2CHILD-031 | 純関数の単体（U） | 正常: P2-F-5.1。回復: 当てない。異常: P2-F-5.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-031 の項。 |
| SP-LOOMP2CHILD-032 | 純関数の単体（U）・子の CLI の通し（C） | 正常: P2-F-6.1・P2-L-2.1。回復: 当てない。異常: P2-L-2.1。境界: P2-F-6.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-032 の項。 |
| SP-LOOMP2CHILD-033 | 子の CLI の通し（C） | 正常: P2-F-7.1・P2-F-8.1・P2-F-9.1・P2-F-10.1。回復: 当てない。異常: 当てない。境界: P2-F-7.2・P2-F-7.3・P2-F-9.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-033 の項。 |
| SP-LOOMP2CHILD-034 | 子の CLI の通し（C） | 正常: P2-F-11.1・P2-F-12.1・P2-F-13.1。回復: 当てない。異常: 当てない。境界: P2-F-11.2・P2-F-12.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-034 の項。 |
| SP-LOOMP2CHILD-035 | 子の CLI の通し（C） | 正常: P2-F-14.1・P2-F-15.1。回復: 当てない。異常: 当てない。境界: P2-F-15.2・P2-F-15.3。入力と期待の値は scenarios の SP-LOOMP2CHILD-035 の項。 |
| SP-LOOMP2CHILD-036 | 子の CLI の通し（C） | 正常: P2-F-16.1。回復: 当てない。異常: 当てない。境界: P2-F-17.1・P2-F-17.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-036 の項。 |
| SP-LOOMP2CHILD-037 | 子の CLI の通し（C） | 正常: P2-F-18.1・P2-M-2.1。回復: 当てない。異常: 当てない。境界: P2-F-18.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-037 の項。 |
| SP-LOOMP2CHILD-038 | 子の CLI の通し（C）・driver の CLI の通し（W） | 正常: 当てない。回復: P2-F-19.2。異常: P2-F-19.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-038 の項。 |
| SP-LOOMP2CHILD-039 | 子の CLI の通し（C） | 正常: P2-F-20.2・P2-F-20.4。回復: 当てない。異常: P2-F-20.1・P2-F-20.3。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-039 の項。 |
| SP-LOOMP2CHILD-040 | 子の CLI の通し（C） | 正常: P2-F-23.1。回復: 当てない。異常: P2-F-23.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-040 の項。 |
| SP-LOOMP2CHILD-041 | 静的な検査（S）・子の CLI の通し（C） | 正常: P2-T1-H1.1・P2-T1-H1.3。回復: 当てない。異常: P2-T1-H1.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-041 の項。 |
| SP-LOOMP2CHILD-042 | 純関数の単体（U）・一致の性質（A） | 正常: P2-L-12.1・P2-M-5.2。回復: 当てない。異常: P2-M-5.2。境界: P2-L-12.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-042 の項。 |
| SP-LOOMP2CHILD-043 | 純関数の単体（U） | 正常: P2-L-1.1・P2-L-3.1・P2-L-3.3・P2-L-4.1・P2-L-5.1。回復: 当てない。異常: P2-L-1.1・P2-L-3.2・P2-L-4.1・P2-L-6.1。境界: P2-L-4.2・P2-L-5.1・P2-L-6.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-043 の項。 |
| SP-LOOMP2CHILD-044 | 純関数の単体（U）・一致の性質（A） | 正常: P2-L-7.1・P2-L-8.1。回復: 当てない。異常: P2-L-7.1。境界: P2-L-7.1・P2-A-6.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-044 の項。 |
| SP-LOOMP2CHILD-045 | 純関数の単体（U）・一致の性質（A） | 正常: P2-L-9.1。回復: 当てない。異常: P2-L-9.1・P2-A-5.1。境界: P2-A-5.1。入力と期待の値は scenarios の SP-LOOMP2CHILD-045 の項。 |
| SP-LOOMP2CHILD-046 | 純関数の単体（U） | 正常: P2-L-10.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-046 の項。 |
| SP-LOOMP2CHILD-047 | 純関数の単体（U） | 正常: P2-L-11.1。回復: 当てない。異常: P2-L-11.3。境界: P2-L-11.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-047 の項。 |
| SP-LOOMP2CHILD-048 | 純関数の単体（U）・静的な検査（S） | 正常: P2-L-13.1。回復: 当てない。異常: P2-L-13.2。境界: P2-L-13.3。入力と期待の値は scenarios の SP-LOOMP2CHILD-048 の項。 |
| SP-LOOMP2CHILD-049 | 純関数の単体（U） | 正常: P2-L-14.1。回復: 当てない。異常: 当てない。境界: P2-L-14.2。入力と期待の値は scenarios の SP-LOOMP2CHILD-049 の項。 |
| SP-LOOMP2CHILD-050 | 純関数の単体（U） | 正常: P2-L-15.1。回復: 当てない。異常: P2-L-15.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-050 の項。 |
| SP-LOOMP2CHILD-051 | 静的な検査（S） | 正常: P2-L-16.1・P2-L-17.1・P2-S-1.1。回復: 当てない。異常: P2-L-17.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-051 の項。 |
| SP-LOOMP2CHILD-052 | 純関数の単体（U） | 正常: P2-L-18.1。回復: 当てない。異常: P2-L-18.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2CHILD-052 の項。 |

## トレーサビリティ表

テストはまだ仕様の ID を持たないので、全ての行を未着手とする。

| 要求 ID | 仕様項目 ID | 検証方法 | ステータス |
|---|---|---|---|
| PR-LOOMP2-019 | SP-LOOMP2CHILD-001 | [検証方法](#検証方法) の SP-LOOMP2CHILD-001 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2CHILD-001 | [検証方法](#検証方法) の SP-LOOMP2CHILD-001 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-002 | [検証方法](#検証方法) の SP-LOOMP2CHILD-002 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-003 | [検証方法](#検証方法) の SP-LOOMP2CHILD-003 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-004 | [検証方法](#検証方法) の SP-LOOMP2CHILD-004 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2CHILD-004 | [検証方法](#検証方法) の SP-LOOMP2CHILD-004 行 | 未着手 |
| PR-LOOMP2-015 | SP-LOOMP2CHILD-005 | [検証方法](#検証方法) の SP-LOOMP2CHILD-005 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-006 | [検証方法](#検証方法) の SP-LOOMP2CHILD-006 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-007 | [検証方法](#検証方法) の SP-LOOMP2CHILD-007 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-007 | [検証方法](#検証方法) の SP-LOOMP2CHILD-007 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-008 | [検証方法](#検証方法) の SP-LOOMP2CHILD-008 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-009 | [検証方法](#検証方法) の SP-LOOMP2CHILD-009 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-010 | [検証方法](#検証方法) の SP-LOOMP2CHILD-010 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2CHILD-010 | [検証方法](#検証方法) の SP-LOOMP2CHILD-010 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-011 | [検証方法](#検証方法) の SP-LOOMP2CHILD-011 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-012 | [検証方法](#検証方法) の SP-LOOMP2CHILD-012 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2CHILD-013 | [検証方法](#検証方法) の SP-LOOMP2CHILD-013 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-013 | [検証方法](#検証方法) の SP-LOOMP2CHILD-013 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-014 | [検証方法](#検証方法) の SP-LOOMP2CHILD-014 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2CHILD-015 | [検証方法](#検証方法) の SP-LOOMP2CHILD-015 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-015 | [検証方法](#検証方法) の SP-LOOMP2CHILD-015 行 | 未着手 |
| PR-LOOMP2-004 | SP-LOOMP2CHILD-016 | [検証方法](#検証方法) の SP-LOOMP2CHILD-016 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-017 | [検証方法](#検証方法) の SP-LOOMP2CHILD-017 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-017 | [検証方法](#検証方法) の SP-LOOMP2CHILD-017 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2CHILD-018 | [検証方法](#検証方法) の SP-LOOMP2CHILD-018 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-019 | [検証方法](#検証方法) の SP-LOOMP2CHILD-019 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-019 | [検証方法](#検証方法) の SP-LOOMP2CHILD-019 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-020 | [検証方法](#検証方法) の SP-LOOMP2CHILD-020 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2CHILD-020 | [検証方法](#検証方法) の SP-LOOMP2CHILD-020 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-021 | [検証方法](#検証方法) の SP-LOOMP2CHILD-021 行 | 未着手 |
| PR-LOOMP2-020 | SP-LOOMP2CHILD-022 | [検証方法](#検証方法) の SP-LOOMP2CHILD-022 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-023 | [検証方法](#検証方法) の SP-LOOMP2CHILD-023 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2CHILD-024 | [検証方法](#検証方法) の SP-LOOMP2CHILD-024 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2CHILD-025 | [検証方法](#検証方法) の SP-LOOMP2CHILD-025 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2CHILD-026 | [検証方法](#検証方法) の SP-LOOMP2CHILD-026 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-027 | [検証方法](#検証方法) の SP-LOOMP2CHILD-027 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-028 | [検証方法](#検証方法) の SP-LOOMP2CHILD-028 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-029 | [検証方法](#検証方法) の SP-LOOMP2CHILD-029 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-030 | [検証方法](#検証方法) の SP-LOOMP2CHILD-030 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-031 | [検証方法](#検証方法) の SP-LOOMP2CHILD-031 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-032 | [検証方法](#検証方法) の SP-LOOMP2CHILD-032 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2CHILD-033 | [検証方法](#検証方法) の SP-LOOMP2CHILD-033 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-033 | [検証方法](#検証方法) の SP-LOOMP2CHILD-033 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-034 | [検証方法](#検証方法) の SP-LOOMP2CHILD-034 行 | 未着手 |
| PR-LOOMP2-015 | SP-LOOMP2CHILD-035 | [検証方法](#検証方法) の SP-LOOMP2CHILD-035 行 | 未着手 |
| PR-LOOMP2-014 | SP-LOOMP2CHILD-036 | [検証方法](#検証方法) の SP-LOOMP2CHILD-036 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-036 | [検証方法](#検証方法) の SP-LOOMP2CHILD-036 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-037 | [検証方法](#検証方法) の SP-LOOMP2CHILD-037 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2CHILD-037 | [検証方法](#検証方法) の SP-LOOMP2CHILD-037 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2CHILD-038 | [検証方法](#検証方法) の SP-LOOMP2CHILD-038 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2CHILD-038 | [検証方法](#検証方法) の SP-LOOMP2CHILD-038 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-039 | [検証方法](#検証方法) の SP-LOOMP2CHILD-039 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-040 | [検証方法](#検証方法) の SP-LOOMP2CHILD-040 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2CHILD-041 | [検証方法](#検証方法) の SP-LOOMP2CHILD-041 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-041 | [検証方法](#検証方法) の SP-LOOMP2CHILD-041 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-042 | [検証方法](#検証方法) の SP-LOOMP2CHILD-042 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2CHILD-042 | [検証方法](#検証方法) の SP-LOOMP2CHILD-042 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-043 | [検証方法](#検証方法) の SP-LOOMP2CHILD-043 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-044 | [検証方法](#検証方法) の SP-LOOMP2CHILD-044 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-045 | [検証方法](#検証方法) の SP-LOOMP2CHILD-045 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-046 | [検証方法](#検証方法) の SP-LOOMP2CHILD-046 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-047 | [検証方法](#検証方法) の SP-LOOMP2CHILD-047 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2CHILD-048 | [検証方法](#検証方法) の SP-LOOMP2CHILD-048 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2CHILD-048 | [検証方法](#検証方法) の SP-LOOMP2CHILD-048 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2CHILD-049 | [検証方法](#検証方法) の SP-LOOMP2CHILD-049 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2CHILD-050 | [検証方法](#検証方法) の SP-LOOMP2CHILD-050 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2CHILD-051 | [検証方法](#検証方法) の SP-LOOMP2CHILD-051 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2CHILD-052 | [検証方法](#検証方法) の SP-LOOMP2CHILD-052 行 | 未着手 |

## ID の扱い

欠番は無い。
