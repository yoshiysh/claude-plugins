# 仕様書: loom P2 の段の driver

## 表記規約

仕様項目の語尾の区分と主体の意味は [loom-p2.md](../requirements/loom-p2.md) の「表記規約」「用語」に従う。本文書は `####` 見出し 1 つを 1 仕様項目とする。

## 対象範囲

本文書は、段の driver の `step` が、黒板から次に返すもの（呼び出し・答えて続く問い・終わる返し）を決める規則と、そのとき黒板に書くものを定める。run の始め方と段の data は [loom-p2-run.md](loom-p2-run.md)、子のスキルの入力と指摘の記録は [loom-p2-children.md](loom-p2-children.md) が定める。

契約の形は写さず、次の正本を参照する。

| 事柄 | 正本 |
|---|---|
| `LOOM_RUN`（`calls`・`frames`・`end` の形と `end` の理由の値の集合） | `plugins/loom/skills/ledger/references/api.md`（以下 API）の「run の入力の契約」 |
| 開いている指摘・周の数・入り・`afterRound`・`boardProblems` | API の「導出」 |
| 受理の判定の分け方 | `plugins/loom/skills/loom/references/design.md` の「受理の判定（`classifyFindings`）」の表 |
| 報告の `disclosures` の形 | API の `REPORT_SCHEMA` |

設計の理由と部品の構造は [P2 の詳細設計](../design/loom-p2-stage-driver.md) にある。

### 本文書が実現する要求

各仕様項目と要求の対応は、末尾のトレーサビリティ表を正とする。

## 用語定義

[loom-p2-run.md](loom-p2-run.md) の用語定義に、次を足す。

| 用語 | 意味 |
|---|---|
| 呼び出しの項 | `LOOM_RUN.calls` の 1 項。呼び出しの id・段・入り・周・手・部分・`check`・照らすものの指紋（`sig`）を持つ |
| 鍵 | 呼び出しの項の段・入り・周・手の 4 つの組。1 つの run で、driver は 1 つの鍵の手を 1 回だけ返す（呼び直しは周を進める: SP-LOOMP2DRIVER-005） |
| 記録を書く部分 | `machine` と `record` |
| 子を動かす部分 | `design`・`llm`・`repro`・`generate` |
| 照らすもの | 手 2・4 が照らす生成物。指紋は SP-LOOMP2DRIVER-022 |
| 終わる返し | `end` を書いて run を終える返り値（`stop: 'return'`）。`complete` も `end` を書く |
| 答えて続く問い | `end` を書かずに返す返り値（`stop: 'needs_input'`） |

## 機能仕様

### 呼び出しの id と部分の終わり

#### SP-LOOMP2DRIVER-001 呼び出しの id
driver は、呼び出しを返すたびに、黒板の中で一意の id `c<n>` を振らなければならない。n は、黒板の全ての run の `LOOM_RUN.calls` の id の番号の最大に 1 を足した数とする（呼び出しが 1 つも無ければ 1）。番号の比較は数としてしなければならない。

#### SP-LOOMP2DRIVER-002 呼び出しの項を先に書く
driver は、呼び出しを返す前に、その呼び出しの項を `LOOM_RUN.calls` に足して書かなければならない。項の段・周・手・部分は返り値と等しく、入りは段への入りの番号（P2 では並べ直しが無いので 1）とする。`check` は記録を書く部分の項だけが持つ（`record` は `llm`）。終わっていない呼び出しについて `step` を繰り返しても、同じ呼び出しを返し、項を足してはならない。

#### SP-LOOMP2DRIVER-003 部分の終わり
driver は、記録を書く部分は、`call` が今の呼び出しの id の指摘の記録が在るときに終わったとしなければならない。子を動かす部分は、子の status が complete で `loom_call` が今の呼び出しの id のときに終わったとしなければならない。記録を書く部分を子の status で、子を動かす部分を記録で終わったとしてはならない。

#### SP-LOOMP2DRIVER-004 前の id の complete
driver は、子の status の `loom_call` か記録の `call` が今の呼び出しでない（前の呼び出しや前の run の呼び出しの）とき、その部分をまだ流していないとみなし、同じ呼び出しを返さなければならない。生成物の版から終わったと推し量ってはならない。

#### SP-LOOMP2DRIVER-005 呼び直し
driver は、手 2・4 の鍵で返した部分が全て終わった時（機械の指摘で手を早く終えた時を含む）、その鍵の呼び出しの項の `sig` のどれかが今の照らすものの指紋と違えば、呼び直さなければならない。呼び直しは周を 1 つ使う。周 1 では、周の後の決め方（SP-LOOMP2DRIVER-030〜036）を通さずに周 2 の手 1 を返さなければならない。周 2 では、`round_limit` の終わる返しにしなければならない（`findings` と `disclosures` は SP-LOOMP2DRIVER-043・044 のとおり）。同じ鍵の手を返し直してはならず、周 3 の呼び出しを返してはならない。呼び直した周の記録と、周の後の黒板の整合（`boardProblems`）との関係は未確定とする（TBD-SLOOMP2DRIVER-002）。

### 止まり方

#### SP-LOOMP2DRIVER-006 答えて続く問い
子を動かす部分の子が、今の呼び出しの id で `needs_input` で止まったら、driver は `end` を書かずに答えて続く問いを返さなければならない。返り値の `halted_skill` は子のスキル、`questions` は子の status の問いとする。利用者が子の `answer`・`dismiss` で答えた後の `step` は、同じ id で子の `next` の呼び出しを返さなければならない（SP-LOOMP2DRIVER-014）。

#### SP-LOOMP2DRIVER-007 終わる返しは `end` を書く
driver は、終わる返しのたびに `end` を 1 回だけ書き、返り値の `kind`・`reason` を `end` と等しくしなければならない。

#### SP-LOOMP2DRIVER-008 complete
driver は、todo の全ての項目が `passed` か `skipped` になったら、`end: { kind: 'complete' }` を書いて `stop: 'complete'` を返さなければならない。

#### SP-LOOMP2DRIVER-009 終わった後の新しい run
終わる返しの後、同じ黒板で `expand` が新しい run を始められなければならない（条件は [SP-LOOMP2RUN-007](loom-p2-run.md)）。答えて続く問いで止まっている run の黒板では、`expand` は拒む。

### 層ごとの対象

#### SP-LOOMP2DRIVER-010 LLM の部分に渡す対象
driver は、LLM の部分の呼び出しごとに、SP-LOOMP2DRIVER-012・013 の手の表の「対象」の列の層と表記を、層ごとに `--layer-target <層>=<表記>` で全て渡し、表に無い層の対象を渡してはならない。表記は次の 3 形とする。

| 表記 | 指すもの |
|---|---|
| repo からの相対 path | repo のファイル |
| `attached:<種類>:<名前>` | 黒板の契約の添付 |
| `contract:<種類>` | 黒板の契約のファイルそのもの |

#### SP-LOOMP2DRIVER-011 記録の path の照合
driver は、LLM の指摘の記録の各指摘の `path` が、その指摘の層にその鍵の LLM の部分へ渡した表記の集合に入るかを照らし、入らなければ `bad_record` で終わる返しにしなければならない。全ての層に当て、例外を置いてはならない。機械の指摘の記録には当ててはならない。引用は照らしてはならない（書き手が照らす: [SP-LOOMP2CHILD-002](loom-p2-children.md)）。

### 手の表

記号: `S` は `--state <stateDir>`、`C` は `--loom-call <id>`、`G` は `--stage <段>`、`T` は SP-LOOMP2DRIVER-010 の対象、`K` は段の data の LLM の指摘の種類（[SP-LOOMP2RUN-001](loom-p2-run.md)）の種類ごとの `--claim-kind <種類>`。「始め」は子の台帳の在る無しで決まる（SP-LOOMP2DRIVER-014）。始めの後は、子の `next` を子が止まるまで子の手順のとおりに回す。

#### SP-LOOMP2DRIVER-012 `test` の段の部分
`test` の段では、driver は次の部分をこの順に返さなければならない。

| 手 | 部分 | 始め | 対象（LLM だけ） |
|---|---|---|---|
| 1 | `design` | `test init S --repo <repo> --spec <仕様> G C` か `test restart S --step plan G C` | — |
| 2 | `machine`（`cases`） | `test check S G C` | — |
| 2 | `llm` | `audit init` か `audit reframe`、`S --phase test-h2 G C T K` | `test=contract:TEST_DESIGN`、`spec=<仕様>`、`goal=contract:GOAL` |
| 2 | `record` | `audit record S --phase test-h2 G C` | — |
| 3 | `generate` | `test restart S --step write C` | — |
| 4 | `machine`（`before`） | `verify init S --repo <repo> --mode before <LOOM_RUN の check・test・measure> G C` か `verify before S G C` | — |
| 4 | `machine`（`ids`） | `test check S G C` | — |
| 4 | `llm` | `audit init` か `audit reframe`、`S --phase test-h4 G C T K` | `test=<TEST_DESIGN の全ての path>`、`test=contract:TEST_DESIGN`、`spec=<仕様>`、`goal=contract:GOAL` |
| 4 | `record` | `audit record S --phase test-h4 G C` | — |

#### SP-LOOMP2DRIVER-013 `impl` の段の部分
`impl` の段では、driver は次の部分をこの順に返さなければならない。`implement` には `--stage` を渡さない。

| 手 | 部分 | 始め | 対象（LLM だけ） |
|---|---|---|---|
| 1 | `design` | `design init S --repo <repo> --spec <仕様> G C` か `design restart S G C` | — |
| 2 | `machine`（`units`） | `design check S G C` | — |
| 2 | `llm` | `audit init` か `audit reframe`、`S --phase impl-h2 G C T K` | `design=attached:DESIGN:<files の各名前>`、`spec=<仕様>`、`test=contract:TEST_DESIGN`、`goal=contract:GOAL` |
| 2 | `record` | `audit record S --phase impl-h2 G C` | — |
| 3 | `generate` | `implement init S --repo <repo> C` か `implement restart S C` | — |
| 4 | `machine`（`full`） | `verify full S G C` | — |
| 4 | `llm` | `audit init` か `audit reframe`、`S --phase impl-h4 G C T K` | `impl=<IMPLEMENT_STATUS の全ての path>`、`spec=<仕様>`、`test=<TEST_DESIGN の全ての path>`、`design=attached:DESIGN:<files の各名前>`、`goal=contract:GOAL` |
| 4 | `repro` | `verify repro S --phase impl-h4 C`（返す条件は SP-LOOMP2DRIVER-017） | — |
| 4 | `record` | `audit record S --phase impl-h4 G C` | — |

#### SP-LOOMP2DRIVER-014 子の台帳で始めを選ぶ
driver は、子の台帳の在る無しで始めのコマンドを選ばなければならない。test・design・implement は台帳が無ければ `init`、あれば `restart`。verify は台帳が無ければ `init`、あれば手の表のコマンド（`before`・`full`・`repro`）。audit は（phase によらず 1 つの）台帳が無ければ `init`、あれば `reframe`。前の run から残る台帳も「在る」とする。ただし、子の status の `loom_call` が今の呼び出しの id で、status が complete でも止まりでもない（子がその呼び出しを始め、答えで止まりが外れた後か、止まる前の途中）なら、始めのコマンドを返さず、同じ id で子の `next`（`<子> next S`）を返さなければならない。

#### SP-LOOMP2DRIVER-015 機械の部分は全て流す
driver は、手の機械の部分を、前の機械の部分に指摘があっても全て返さなければならない。

#### SP-LOOMP2DRIVER-016 機械の指摘で手を終える
driver は、手の機械の部分の記録に指摘が 1 つでもあれば、その手の LLM・再現・記録の部分を返さずに手を終えなければならない。

#### SP-LOOMP2DRIVER-017 再現を返す条件
driver は、`impl` の手 4 の LLM の部分が終わった後、その手の鍵の受理の判定の `needsRepro` が空でなく、かつその鍵で再現の部分をまだ返していないとき、再現の部分を返さなければならない。受理の判定に使う再現の結果は [SP-LOOMP2CHILD-025](loom-p2-children.md) で選ぶ。

#### SP-LOOMP2DRIVER-018 再現は周に 1 回
driver は、1 つの鍵（1 つの周の `impl` の手 4）で再現の部分を 1 回だけ返さなければならない。その再現が終わった後に残る `needsRepro` の指摘は、記録に入れず開示しなければならない（SP-LOOMP2DRIVER-043 の 2）。周 2 の手 4 では再現をもう 1 回返す。新しい上限を足してはならない。

#### SP-LOOMP2DRIVER-019 再現は `impl` の手 4 だけ
driver は、`impl` の手 4 のほかで再現の部分を返してはならない。

#### SP-LOOMP2DRIVER-020 設計に欠陥がある周では生成しない
driver は、手 2 の記録に今の段の層の指摘がある周では、手 3 を返してはならない（周 2 で軽い指摘だけのときは SP-LOOMP2DRIVER-035）。

### `step` の返り値と黒板

#### SP-LOOMP2DRIVER-021 返り値の形
`step` の返り値は次の 3 つのどれかとし、ほかの欄を持ってはならない。

- `{ action: 'call', id, stage, round, hand, part, skill, command, args }`
- `{ action: 'stop', stop: 'needs_input', halted_skill, questions, disclosures }`
- `{ action: 'stop', stop: 'return' | 'complete', kind, reason, findings, disclosures }`。`complete` は `reason` を持たない。`upstream` のときだけ `from`・`cause` を足す。

拒むとき（終了コード 2）の出力は `{ ok: false, error, problems? }` とし、`action` を持ってはならない。

#### SP-LOOMP2DRIVER-022 照らすものの指紋
driver は、呼び出しの項の `sig` を次の値にしなければならない。

| 手 | 段 | `sig` |
|---|---|---|
| 1・3 | 全て | null |
| 2 | `test` | `TEST_DESIGN.version` |
| 2 | `impl` | `DESIGN.version` |
| 4 | `test` | `TEST_DESIGN` の全ての path（repo からの相対）から、そのファイルの今の指紋か null への object の `canon` の `contentHash` |
| 4 | `impl` | `implKey({ design_version, files: implFiles(DESIGN, TEST_DESIGN) })`（[SP-LOOMP2CHILD-024](loom-p2-children.md)） |

#### SP-LOOMP2DRIVER-023 周の前の黒板の照合
driver は、手 1 を返す前に黒板の導出の整合（`boardProblems`）を照らし、問題があれば `board` で終わる返しにしなければならない。

#### SP-LOOMP2DRIVER-024 子の止まり
driver は、子の status が今の呼び出しの id で止まっていたら、`needs_input` は答えて続く問い、`limit` は `child_limit`、`blocked` は `child_blocked` の終わる返しにしなければならない。止まりの `loom_call` が今の id でなければ止まりとして扱わず、同じ呼び出しを返さなければならない。

#### SP-LOOMP2DRIVER-025 子の失敗の知らせ
呼ぶ側は、子の CLI が終了コード 0 以外で終わったら `step --failed <呼び出しの id>` で知らせる。driver は、`end` が無く渡した id が `LOOM_RUN.calls` の最後の項でなければ拒まなければならない。最後の項なら、その部分が SP-LOOMP2DRIVER-003 で終わっていれば `--failed` の無い `step` と同じに扱い、終わっていなければ、子の status にその id の止まりがあれば SP-LOOMP2DRIVER-024 と同じに扱い、無ければ `child_failed` の終わる返しにしなければならない。

#### SP-LOOMP2DRIVER-026 手が終わった時の照らす順
driver は、手 2・4 の鍵で返した部分が全て終わった時（機械の指摘で手を早く終えた時を含む）、次の順に照らし、最初に当たったもので決めなければならない。

1. 呼び直し（SP-LOOMP2DRIVER-005）
2. 記録の path（SP-LOOMP2DRIVER-011）
3. 周の後の黒板の整合（`boardProblems`。外れたら `board`）
4. 周の後の決め方（`afterRound`。SP-LOOMP2DRIVER-030〜036）

#### SP-LOOMP2DRIVER-027 書く順と値で書く
driver は、todo の変更を書いてから `LOOM_RUN`（次の呼び出しの項か `end`）を書かなければならない。どちらも黒板から導いた値で書き、todo を書いた後に落ちた黒板で `step` を呼び直したら、同じ todo と同じ次の呼び出しを書かなければならない。何も変わっていない黒板で `step` を繰り返しても、返り値と黒板のバイトを変えてはならない。

#### SP-LOOMP2DRIVER-028 段を進行中にする時
driver は、段を `in_progress` にするのを、その段の入りの周 1 の手 1 を返す時にしなければならない。

#### SP-LOOMP2DRIVER-029 外した段を戻す
driver は、周の後の決め方の前に、`afterRound` が戻すとした段（`revive`）を `pending` にし、`reason` を消さなければならない。終わる返しになる周でも行う。

### 周の後の決め方

#### SP-LOOMP2DRIVER-030 goal の層
`afterRound` が `unplaceable` で、その層に `goal` を含むなら、driver は `kind: 'goal'`・`reason: 'goal_layer'` の終わる返しにしなければならない。

#### SP-LOOMP2DRIVER-031 持ち主の無い層
`afterRound` が `unplaceable` で、層に `goal` を含まないなら、driver は `unplaceable` の終わる返しにしなければならない。P2 の正規の流れでは、LLM の指摘は渡していない層の対象を持たないので SP-LOOMP2DRIVER-011 の `bad_record` が先に当たる。そのため P2 で `unplaceable` になるのは、持ち主の段が todo に無い層の機械の指摘だけである。

#### SP-LOOMP2DRIVER-032 上の層の欠陥
`afterRound` が `reorder` なら、driver は `upstream` の終わる返しにし、返り値に `from`・`cause` を載せなければならない。todo の並べ直し（`reorders`）を書いてはならない（並べ直しは P3）。

#### SP-LOOMP2DRIVER-033 開いている指摘が無い
`afterRound` が `none` で今の段の開いている指摘が無いなら、driver は、手 2 では手 3 を返し、手 4 では段を `passed` にして次の `pending` の段の周 1 の手 1 を返さなければならない。次の段が無ければ SP-LOOMP2DRIVER-008。

#### SP-LOOMP2DRIVER-034 周 1 の指摘
`afterRound` が `none` で、周 1 に今の段の開いている指摘があれば、重さによらず、driver は周 2 の手 1 を返さなければならない。

#### SP-LOOMP2DRIVER-035 周 2 の軽い指摘
`afterRound` が `none` で、周 2 の今の段の開いている指摘が全て `medium`・`low` なら、driver はそれを開示して合格としなければならない（手 2 では手 3、手 4 では段を `passed`）。

#### SP-LOOMP2DRIVER-036 周 2 の重い指摘
`afterRound` が `none` で、周 2 の今の段の開いている指摘に `block`・`high` が 1 つでもあれば、driver は `round_limit` の終わる返しにしなければならない。周 3 の呼び出しを返してはならない。

#### SP-LOOMP2DRIVER-037 周の数
driver は、周の数を黒板の記録から導き（`stageRounds`）、数を持ってはならない。

### 終わる返しと開示

#### SP-LOOMP2DRIVER-038 終わる返しの理由
`end.kind` は `complete`・`goal`・`limit` の 3 つとし、`reason` の値の集合は API の `LOOM_RUN_SCHEMA` とする。driver は、各 `reason` を次のときだけ使わなければならない。

| `kind` | `reason` | 使うとき |
|---|---|---|
| `goal` | `goal_layer` | SP-LOOMP2DRIVER-030 |
| `limit` | `round_limit` | SP-LOOMP2DRIVER-036、周 2 の呼び直し（SP-LOOMP2DRIVER-005） |
| `limit` | `upstream` | SP-LOOMP2DRIVER-032（P3 までの暫定） |
| `limit` | `no_stage` | 部分を持たない段（`parts` が null）の項目に来た |
| `limit` | `unplaceable` | SP-LOOMP2DRIVER-031 |
| `limit` | `child_limit` | 子が `limit` で止まった（SP-LOOMP2DRIVER-024） |
| `limit` | `goal_changed` | SP-LOOMP2DRIVER-040 |
| `limit` | `ref_changed` | SP-LOOMP2DRIVER-042 |
| `limit` | `frame_changed` | SP-LOOMP2DRIVER-039 |
| `limit` | `board` | SP-LOOMP2DRIVER-023・026 |
| `limit` | `bad_record` | SP-LOOMP2DRIVER-011 |
| `limit` | `child_blocked` | 子が `blocked` で止まった（SP-LOOMP2DRIVER-024） |
| `limit` | `child_failed` | SP-LOOMP2DRIVER-025 で止まりが無い |

#### SP-LOOMP2DRIVER-039 検査の枠
driver は、段の入りの周 1 の手 1 を返す前に、その段の部分の `check` の列と LLM の部分に渡す枠の文と観点の指紋を `frames` の `<段>#<入り>` に書かなければならない。同じ（段・入り）の後の周で作った枠が書いた枠と違えば、`frames` を変えずに `frame_changed` の終わる返しにしなければならない。

#### SP-LOOMP2DRIVER-040 goal の契約の版
driver は、`step` のたびに goal の契約の `version` を `LOOM_RUN.goal_version` と比べ（比べる時は SP-LOOMP2DRIVER-048）、違えば `goal_changed` の終わる返しにしなければならない。goal の status だけの変化では止めてはならない。

#### SP-LOOMP2DRIVER-041 goal を照らし直さない
driver は、run の中で goal の照合を呼んではならず、goal の子の呼び出しを返してはならない。goal の status の照合済みの版が消えても止めてはならない。

#### SP-LOOMP2DRIVER-042 照らす先の仕様の変化
driver は、`step` のたびに `LOOM_RUN.refs` の各ファイルの今の中身の指紋を `hash` と比べ（比べる時は SP-LOOMP2DRIVER-048）、違えば `ref_changed` の終わる返しにしなければならない。同じ中身で書き直されただけでは止めてはならない。

#### SP-LOOMP2DRIVER-043 開示
driver は、`step` の全ての `stop` の返り値の `disclosures` を、毎回黒板から導き、次の 4 つをこの順に並べなければならない。

1. 外した段と理由（todo の `skipped` の項目の順）。
2. 記録に入れなかった LLM の指摘: 今の run の `calls` にある LLM の部分の phase の audit の status（`loom_call` が今の run の呼び出しのもの）で、その呼び出しの鍵の受理の判定の `unverified`・`refuted` に入ったもの（`needsRepro` は `unverified` に含まれる）。
3. 開示して合格にした指摘: `passed` の段の開いている指摘のうち `medium`・`low` のもの。
4. goal の引用元を run の中で照らし直していないこと（毎回 1 行）。

#### SP-LOOMP2DRIVER-044 終わる返しの指摘
driver は、終わる返しの `findings` を、今の段の開いている指摘の鍵の配列にしなければならない。

#### SP-LOOMP2DRIVER-045 終わった後の `step`
driver は、`LOOM_RUN.end` がある黒板の `step` で、`--failed` の有無とその id によらず、何も書かずに `end` から同じ終わる返しを返さなければならない。`findings`・`disclosures`・`from`・`cause` は黒板から同じ規則で導き直す。

### 反復の上限

#### SP-LOOMP2DRIVER-046 段の流れの上限
driver は、反復の上限を同じ段の 2 周（SP-LOOMP2DRIVER-036）だけにしなければならない。固定のファイルだけを持つ単位で変異が生き残ったときも問いにせず、`full` の指摘として周の規則で扱う。audit の飽和までの周の上限（`max_cycles`）は既定のまま渡し、audit が `limit` で止まれば `child_limit` とする。

#### SP-LOOMP2DRIVER-047 `rework` を呼ばない
driver は、子の `rework` を返してはならない。

### `step` の照らす順

#### SP-LOOMP2DRIVER-048 `step` の照らす順
driver は、`step` のたびに次の順に照らし、最初に当たったもので決めなければならない。`end` がある黒板では、goal・`refs` が変わっていても、`--failed` を受けても、`end` と返り値を変えてはならない。

1. `LOOM_RUN.end` がある（SP-LOOMP2DRIVER-045）
2. goal の契約の版（SP-LOOMP2DRIVER-040）
3. `refs` の中身の指紋（SP-LOOMP2DRIVER-042）
4. `--failed` の知らせ（SP-LOOMP2DRIVER-025）
5. 今の呼び出しの部分の終わりと止まり（SP-LOOMP2DRIVER-003・024）から次に返すもの

## 検証方法

検証の置き場の記号は [P2 の詳細設計](../design/loom-p2-stage-driver.md) の「テストの構造」に従う。ケースの正本は `traceability.config.json` の `scenarios` の各 SP の項で、ここには写さない。方法の正本は次の表の各 SP の 1 行とし、トレーサビリティ表はその行を参照する。

| 仕様項目 ID | 手段 | 入力と観測（条件・境界） |
|---|---|---|
| SP-LOOMP2DRIVER-001 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-R1-1.1・P2-R1-1.6。回復: P2-R1-1.2。異常: P2-R1-1.5。境界: P2-R1-1.1・P2-R1-1.2・P2-R1-1.3・P2-R1-1.4・P2-R1-1.7。入力と期待の値は scenarios の SP-LOOMP2DRIVER-001 の項。 |
| SP-LOOMP2DRIVER-002 | driver の CLI の通し（W） | 正常: P2-R1-2.1。回復: P2-R1-2.3。異常: 当てない。境界: P2-R1-2.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-002 の項。 |
| SP-LOOMP2DRIVER-003 | driver の CLI の通し（W） | 正常: P2-R1-4.1・P2-R1-4.3。回復: 当てない。異常: 当てない。境界: P2-R1-4.2・P2-R1-4.4・P2-R1-4.5。入力と期待の値は scenarios の SP-LOOMP2DRIVER-003 の項。 |
| SP-LOOMP2DRIVER-004 | driver の CLI の通し（W） | 正常: 当てない。回復: P2-R1-5.1・P2-R1-5.2・P2-R1-5.3。異常: 当てない。境界: P2-R1-5.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-004 の項。 |
| SP-LOOMP2DRIVER-005 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-R1-6.1・P2-R1-6.2・P2-R1-6.3・P2-R1-6.4。回復: P2-R1-6.7。異常: 当てない。境界: P2-R1-6.5・P2-R1-6.6・P2-R1-6.8・P2-R1-6.9・P2-R1-6.10・P2-R1-6.11・P2-R1-6.12。入力と期待の値は scenarios の SP-LOOMP2DRIVER-005 の項。 |
| SP-LOOMP2DRIVER-006 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-R2-1.1。回復: P2-R2-1.2・P2-R2-1.3・P2-I-5b。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-006 の項。 |
| SP-LOOMP2DRIVER-007 | driver の CLI の通し（W） | 正常: P2-R2-2.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-007 の項。 |
| SP-LOOMP2DRIVER-008 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-R2-3.1・P2-I-1。回復: 当てない。異常: 当てない。境界: P2-R2-3.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-008 の項。 |
| SP-LOOMP2DRIVER-009 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-R2-4.1。回復: P2-R2-4.2・P2-I-3。異常: P2-R2-1.4。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-009 の項。 |
| SP-LOOMP2DRIVER-010 | driver の CLI の通し（W） | 正常: P2-R3-1.1・P2-R3-1.2・P2-R3-1.3・P2-R3-1.4。回復: 当てない。異常: 当てない。境界: P2-R3-1.2・P2-R3-1.5・P2-R3-1.6。入力と期待の値は scenarios の SP-LOOMP2DRIVER-010 の項。 |
| SP-LOOMP2DRIVER-011 | driver の CLI の通し（W） | 正常: P2-R3-3.1。回復: 当てない。異常: P2-R3-3.2・P2-R3-3.3・P2-R3-3.4。境界: P2-R3-3.5・P2-R3-3.6。入力と期待の値は scenarios の SP-LOOMP2DRIVER-011 の項。 |
| SP-LOOMP2DRIVER-012 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-H-1.1・P2-H-1.2・P2-H-1.3・P2-H-1.4。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-012 の項。 |
| SP-LOOMP2DRIVER-013 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-H-2.1・P2-H-2.2。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-013 の項。 |
| SP-LOOMP2DRIVER-014 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-H-3.1・P2-H-3.2・P2-H-3.3・P2-H-3.4・P2-H-3.5・P2-H-3.6。回復: P2-H-3.7・P2-H-3.8・P2-H-3.9。異常: 当てない。境界: P2-H-3.4・P2-H-3.7・P2-H-3.8。入力と期待の値は scenarios の SP-LOOMP2DRIVER-014 の項。 |
| SP-LOOMP2DRIVER-015 | driver の CLI の通し（W） | 正常: P2-H-4.1。回復: 当てない。異常: 当てない。境界: P2-H-4.2・P2-H-4.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-015 の項。 |
| SP-LOOMP2DRIVER-016 | driver の CLI の通し（W） | 正常: P2-H-5.1・P2-H-5.2。回復: 当てない。異常: 当てない。境界: P2-H-5.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-016 の項。 |
| SP-LOOMP2DRIVER-017 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-H-6.1。回復: P2-H-6.6。異常: 当てない。境界: P2-H-6.2・P2-H-6.3・P2-H-6.4・P2-H-6.5。入力と期待の値は scenarios の SP-LOOMP2DRIVER-017 の項。 |
| SP-LOOMP2DRIVER-018 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-H-7.1・P2-I-4。回復: P2-H-6.6。異常: 当てない。境界: P2-H-7.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-018 の項。 |
| SP-LOOMP2DRIVER-019 | driver の CLI の通し（W） | 正常: P2-H-1.1。回復: 当てない。異常: 当てない。境界: P2-H-8.1・P2-H-8.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-019 の項。 |
| SP-LOOMP2DRIVER-020 | driver の CLI の通し（W） | 正常: P2-H-10.1。回復: 当てない。異常: 当てない。境界: P2-H-10.2・P2-H-10.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-020 の項。 |
| SP-LOOMP2DRIVER-021 | driver の CLI の通し（W） | 正常: P2-V-1.1。回復: 当てない。異常: P2-V-1.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-021 の項。 |
| SP-LOOMP2DRIVER-022 | driver の CLI の通し（W）・一致の性質（A） | 正常: P2-V-2.1・P2-V-2.2・P2-V-2.3・P2-V-2.4・P2-V-2.5。回復: 当てない。異常: 当てない。境界: P2-V-2.4。入力と期待の値は scenarios の SP-LOOMP2DRIVER-022 の項。 |
| SP-LOOMP2DRIVER-023 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-V-3.1。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-023 の項。 |
| SP-LOOMP2DRIVER-024 | driver の CLI の通し（W） | 正常: P2-V-4.1。回復: P2-F-19.2。異常: P2-V-4.2・P2-V-4.3・P2-F-19.1。境界: P2-V-4.4。入力と期待の値は scenarios の SP-LOOMP2DRIVER-024 の項。 |
| SP-LOOMP2DRIVER-025 | driver の CLI の通し（W）・本物の流れ（I） | 正常: 当てない。回復: P2-V-5.2・P2-V-5.6。異常: P2-V-5.1・P2-V-5.3・P2-V-5.5・P2-I-5a。境界: P2-V-5.4・P2-V-5.6。入力と期待の値は scenarios の SP-LOOMP2DRIVER-025 の項。 |
| SP-LOOMP2DRIVER-026 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-V-6.3。境界: P2-V-6.1・P2-V-6.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-026 の項。 |
| SP-LOOMP2DRIVER-027 | driver の CLI の通し（W） | 正常: 当てない。回復: P2-V-7.1・P2-V-7.2。異常: 当てない。境界: P2-V-7.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-027 の項。 |
| SP-LOOMP2DRIVER-028 | driver の CLI の通し（W） | 正常: P2-V-8.1。回復: 当てない。異常: 当てない。境界: P2-V-8.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-028 の項。 |
| SP-LOOMP2DRIVER-029 | driver の CLI の通し（W） | 正常: P2-V-9.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-029 の項。 |
| SP-LOOMP2DRIVER-030 | driver の CLI の通し（W） | 正常: P2-V-10.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-030 の項。 |
| SP-LOOMP2DRIVER-031 | driver の CLI の通し（W） | 正常: P2-V-11.1。回復: 当てない。異常: 当てない。境界: P2-V-11.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-031 の項。 |
| SP-LOOMP2DRIVER-032 | driver の CLI の通し（W） | 正常: P2-V-12.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-032 の項。 |
| SP-LOOMP2DRIVER-033 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-V-13.1・P2-V-13.2・P2-I-2b。回復: 当てない。異常: 当てない。境界: P2-V-13.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-033 の項。 |
| SP-LOOMP2DRIVER-034 | driver の CLI の通し（W） | 正常: P2-V-14.1。回復: 当てない。異常: 当てない。境界: P2-V-14.1。入力と期待の値は scenarios の SP-LOOMP2DRIVER-034 の項。 |
| SP-LOOMP2DRIVER-035 | driver の CLI の通し（W） | 正常: P2-V-15.1。回復: 当てない。異常: 当てない。境界: P2-V-15.1・P2-V-15.2・P2-H-10.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-035 の項。 |
| SP-LOOMP2DRIVER-036 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-I-2a・P2-I-2c。回復: 当てない。異常: 当てない。境界: P2-V-16.1・P2-V-16.2・P2-R1-6.12・P2-M-2.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-036 の項。 |
| SP-LOOMP2DRIVER-037 | driver の CLI の通し（W） | 正常: P2-V-17.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-037 の項。 |
| SP-LOOMP2DRIVER-038 | driver の CLI の通し（W） | 正常: P2-V-18.1。回復: 当てない。異常: P2-V-18.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-038 の項。 |
| SP-LOOMP2DRIVER-039 | driver の CLI の通し（W） | 正常: P2-V-19.1。回復: 当てない。異常: P2-V-19.2。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-039 の項。 |
| SP-LOOMP2DRIVER-040 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-V-20.1。境界: P2-V-20.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-040 の項。 |
| SP-LOOMP2DRIVER-041 | driver の CLI の通し（W） | 正常: P2-V-21.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-041 の項。 |
| SP-LOOMP2DRIVER-042 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-V-22.1。境界: P2-V-22.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-042 の項。 |
| SP-LOOMP2DRIVER-043 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-V-23.1・P2-V-23.2・P2-V-23.4。回復: 当てない。異常: 当てない。境界: P2-V-23.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-043 の項。 |
| SP-LOOMP2DRIVER-044 | driver の CLI の通し（W） | 正常: P2-V-24.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-044 の項。 |
| SP-LOOMP2DRIVER-045 | driver の CLI の通し（W） | 正常: P2-V-25.1。回復: P2-V-25.3。異常: 当てない。境界: P2-V-25.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-045 の項。 |
| SP-LOOMP2DRIVER-046 | driver の CLI の通し（W）・本物の流れ（I） | 正常: 当てない。回復: 当てない。異常: P2-M-3.1。境界: P2-M-3.2・P2-M-2.2。入力と期待の値は scenarios の SP-LOOMP2DRIVER-046 の項。 |
| SP-LOOMP2DRIVER-047 | driver の CLI の通し（W）・本物の流れ（I） | 正常: P2-C-14.1。回復: 当てない。異常: 当てない。境界: 当てない。入力と期待の値は scenarios の SP-LOOMP2DRIVER-047 の項。 |
| SP-LOOMP2DRIVER-048 | driver の CLI の通し（W） | 正常: 当てない。回復: 当てない。異常: P2-V-26.3。境界: P2-V-26.1・P2-V-26.2・P2-V-26.3。入力と期待の値は scenarios の SP-LOOMP2DRIVER-048 の項。 |

## トレーサビリティ表

テストはまだ仕様の ID を持たないので、全ての行を未着手とする。

| 要求 ID | 仕様項目 ID | 検証方法 | ステータス |
|---|---|---|---|
| PR-LOOMP2-019 | SP-LOOMP2DRIVER-001 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-001 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2DRIVER-001 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-001 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2DRIVER-002 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-002 行 | 未着手 |
| PR-LOOMP2-002 | SP-LOOMP2DRIVER-003 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-003 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2DRIVER-004 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-004 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2DRIVER-005 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-005 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2DRIVER-006 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-006 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2DRIVER-007 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-007 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2DRIVER-008 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-008 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2DRIVER-009 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-009 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2DRIVER-010 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-010 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2DRIVER-011 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-011 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-011 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-011 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2DRIVER-012 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-012 行 | 未着手 |
| PR-LOOMP2-002 | SP-LOOMP2DRIVER-012 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-012 行 | 未着手 |
| PR-LOOMP2-001 | SP-LOOMP2DRIVER-013 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-013 行 | 未着手 |
| PR-LOOMP2-002 | SP-LOOMP2DRIVER-013 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-013 行 | 未着手 |
| PR-LOOMP2-009 | SP-LOOMP2DRIVER-014 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-014 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2DRIVER-015 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-015 行 | 未着手 |
| PR-LOOMP2-003 | SP-LOOMP2DRIVER-016 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-016 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2DRIVER-017 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-017 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2DRIVER-018 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-018 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2DRIVER-018 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-018 行 | 未着手 |
| PR-LOOMP2-017 | SP-LOOMP2DRIVER-019 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-019 行 | 未着手 |
| PR-LOOMP2-004 | SP-LOOMP2DRIVER-020 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-020 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2DRIVER-021 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-021 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2DRIVER-022 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-022 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-023 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-023 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2DRIVER-024 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-024 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-024 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-024 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-025 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-025 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2DRIVER-026 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-026 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-026 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-026 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2DRIVER-027 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-027 行 | 未着手 |
| PR-LOOMP2-002 | SP-LOOMP2DRIVER-028 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-028 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2DRIVER-029 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-029 行 | 未着手 |
| PR-LOOMP2-008 | SP-LOOMP2DRIVER-030 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-030 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-031 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-031 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-032 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-032 行 | 未着手 |
| PR-LOOMP2-002 | SP-LOOMP2DRIVER-033 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-033 行 | 未着手 |
| PR-LOOMP2-004 | SP-LOOMP2DRIVER-034 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-034 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-035 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-035 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-036 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-036 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-037 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-037 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-038 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-038 行 | 未着手 |
| PR-LOOMP2-007 | SP-LOOMP2DRIVER-038 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-038 行 | 未着手 |
| PR-LOOMP2-011 | SP-LOOMP2DRIVER-039 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-039 行 | 未着手 |
| PR-LOOMP2-012 | SP-LOOMP2DRIVER-040 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-040 行 | 未着手 |
| PR-LOOMP2-012 | SP-LOOMP2DRIVER-041 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-041 行 | 未着手 |
| PR-LOOMP2-013 | SP-LOOMP2DRIVER-042 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-042 行 | 未着手 |
| PR-LOOMP2-006 | SP-LOOMP2DRIVER-043 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-043 行 | 未着手 |
| PR-LOOMP2-016 | SP-LOOMP2DRIVER-043 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-043 行 | 未着手 |
| PR-LOOMP2-012 | SP-LOOMP2DRIVER-043 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-043 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-043 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-043 行 | 未着手 |
| PR-LOOMP2-018 | SP-LOOMP2DRIVER-044 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-044 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2DRIVER-045 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-045 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-046 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-046 行 | 未着手 |
| PR-LOOMP2-005 | SP-LOOMP2DRIVER-047 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-047 行 | 未着手 |
| PR-LOOMP2-019 | SP-LOOMP2DRIVER-048 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-048 行 | 未着手 |
| PR-LOOMP2-012 | SP-LOOMP2DRIVER-048 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-048 行 | 未着手 |
| PR-LOOMP2-013 | SP-LOOMP2DRIVER-048 | [検証方法](#検証方法) の SP-LOOMP2DRIVER-048 行 | 未着手 |

## 未確定事項

未確定事項は [loom-p2-driver.tbd.json](loom-p2-driver.tbd.json) が持つ。

## ID の扱い

欠番は無い。
