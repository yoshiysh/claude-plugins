# loom: 網羅の台帳を単一責務のスキル群に分ける

coverage-build・coverage-audit・coverage-search の 3 つのスキルを、1 つの責務だけを持つスキルの組（plugin `loom`）に分け直す方式設計。利用者が達成したいことは、目標を固定して作る・直す・確かめる作業を、どのスキルも呼ぶ側を知らずに組み合わせて回せることと、1 つの責務を直すときに他のスキルの内側を読まずに済むこと。名前は、台帳（ledger）を経糸にして、各役が横糸を通す、という比喩から取った。

この文書は方式設計の層にある。網羅の台帳の考え方（段・台帳・全体の段・持ち越し・止める条件）は [網羅の台帳で見落としを減らす仕組み](coverage-ledger-method.md)（以下「台帳の方式」）が正本のままで、この文書はそれを、どのスキルに置き、スキルどうしを何でつなぐかを決める。op の名前と入出力・契約ファイルのスキーマ・定数は決めず、「下の層で決めるもの」とする。

mode・並び・差し戻し・retro の役割・反復の上限・Issue 化は [loom-playbook](loom-playbook.md) で改めた。改めた所には各所に注記し、新しい文書の節へリンクした。

利用者が決めたこと（この文書では変えない。以下「決定 N」で引く）:
1. 1 スキル 1 責務にする。統廃合してよい。
2. 1 つの plugin にまとめる。プロジェクトコードと plugin 名は `loom`。スキル名に prefix を付けず、`loom:goal` のように呼ぶ。router のスキル名は `loom`。
3. スキルは loom（router）・ledger・goal・design・test・implement・verify・audit・probe・retro・locate の 11 にする。探索グラフを独立したスキル probe にし、probe は誰が呼んだかを知らない。retro は悪かった出来事を probe にかけて層へ差し戻す（loom-playbook.md で改めた: retro は振り返りだけを行い、差し戻さない。[retro](loom-playbook.md#retro)）。locate は今の coverage-search（`search` は既にあるスキルと名前が重なるため）。
4. pstack（`cursor/plugins` の `harness/pstack/claude-code/`）の知見を取り込む。取り込まないもの（停滞は止まる理由にならない、人を待たない）も理由つきで書く（loom-playbook.md で改めた: この 2 つも、有限の手段と実行予算の中で取り込む。[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
5. 不具合の症状は、起こすための手を試し尽くしても起きなければ、未再現の証拠と試したことを添えて利用者に判断を返す（試し尽くして利用者へ返す）。complete にしない（loom-playbook.md で改めた: 層 goal の指摘として利用者へ返し、run を終える。[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
6. update で、数値の基準値は、一次どおり設計の前に吟味してから design に渡す（設計の前に吟味する）。loom-playbook.md で改めた: update の前置き（現状の検査・症状・基準値）は `analyze` の段にする（[生成物と照らす先](loom-playbook.md#生成物と照らす先)）。
7. 止まるときの問いは、方式設計の役が付けた種類で振り分ける。実験で決まる問い（種類 `experiment`）だけは利用者に聞かず、verify の実行役が動かして確かめ、答えを止まったスキルへ入れて呼び直す。目標・方針の層の問いと、動かしても決まらなかった問いは、今まで通り利用者に返す。答えは判断ログと報告に残し、利用者は止まったスキルの CLI に入れ直して直す（[実験で決まる問い（#330）](#実験で決まる問い330)）。loom-playbook.md で改めた: goal で決まらない問いと、動かしても決まらなかった問いも、回答を待たずに自律判断で決めて進む。返すのは goal 自体の誤りだけ（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
8. loom の入口は 1 つにし、名前は `loom:router` にする（#341。決定 2 の router のスキル名を置き換える）。ほかの loom のスキルは全てモデルの呼び出し候補から隠す。単体でも使いたい流れ（audit だけ、locate だけ、probe、prd-spec、形式検証など）は、router の中の playbook として登録し、router から辿れるようにする。範囲は loom だけで、圧縮の後に本文を戻すことは対象外（#342）。loom-playbook.md で改めた: router は依頼に合う段の並び（playbook の data）を 1 つ選ぶ。ここでの「playbook」（兄弟の本文を出す単体の依頼）は、単体の索引のまま残る（[goal・todo・playbook](loom-playbook.md#goaltodoplaybook)）。
9. 固定した目標と設計から、親の Issue と、phase ごとの sub-issue を作るスキル issue を足す（決定 3 の 11 に足して 12 にする）。計画から Issue までを通す流れは、別のスキルにせず router の mode（`plan`）にする。issue はほかの兄弟と同じく呼び出し候補から隠し、router の索引から playbook としても辿れるようにする（決定 8）。入力の経路は goal と design の契約の 1 つだけにし、契約の無い経路も、sub-issue が使えないときの代替も置かない（2026-12-09）。loom-playbook.md で改めた: mode plan とスキル issue は消す（[変わるもの](loom-playbook.md#変わるもの) の 14。廃止の注記は [issue と plan](loom-issue.md)）。

## 目次
- [結論](#結論)
- [背景](#背景)
- [パッケージと名前](#パッケージと名前)
- [責務の境界の基準](#責務の境界の基準)
- [スキルの一覧](#スキルの一覧)
- [入口と playbook（#341）](#入口と-playbook341)
- [結合の禁止と不変条件](#結合の禁止と不変条件)
- [台帳の置き場と契約ファイル](#台帳の置き場と契約ファイル)
- [Workflow source の写し](#workflow-source-の写し)
- [差し戻しの流れ](#差し戻しの流れ)
- [実験で決まる問い（#330）](#実験で決まる問い330)
- [方式設計の対案と不確かな単位を先に（#331）](#方式設計の対案と不確かな単位を先に331)
- [起動数への影響](#起動数への影響)
- [pstack から取り込む知見](#pstack-から取り込む知見)
- [外の参照の更新](#外の参照の更新)
- [実装の順序](#実装の順序)
- [未確認の前提](#未確認の前提)
- [やらないこと](#やらないこと)
- [利用者に聞くこと](#利用者に聞くこと)

## 結論

| 決めること | 判断 |
|---|---|
| 置き場 | loom のスキル（決定 3 の 11 と決定 9 の issue）を同じ plugin の兄弟にする。公開まではそれぞれ `.agents/skills/<name>/` に実体で置き、公開はこの文書の外 |
| 境界の基準 | 判断（agent の役）を伴う責務はスキルに、静的に決まる処理はコードにする。複数のスキルが使う静的な処理は ledger のコードに、1 つのスキルだけが使う静的な処理はそのスキルの scripts に置く |
| つなぎ方 | スキルの scripts が import してよい他のスキルのコードは ledger の公開 API だけにする。スキルどうしのデータは、ledger がスキーマを持つ契約ファイルだけで渡す。兄弟のスキルを使うときは、ledger の CLI の `body <ディレクトリ名>` で兄弟の本文を出して従う（#341。[入口と playbook](#入口と-playbook341)） |
| 入口 | 利用者とモデルの入口は `loom:router` 1 つ。ほかの 19 のスキルは `disable-model-invocation: true` で呼び出し候補から外し、router の索引から playbook として辿る（決定 8） |
| 結合の禁止 | 他のスキルの台帳を開くこと、呼ぶ側の名前を値として比べることを禁じ、静的な検査とテストで照らす。今の coverage-* に当てると既知の結合を全て拾うことを、完了の条件にする |
| Workflow | 1 回の Workflow は 1 つのスキルの波だけを流す。スキルごとに source を持ち、写すしかない区間（波のループと共有の照合）は ledger に正本を置いて一致をテストで照らす |
| 目標 | 目標の固定と照合は goal だけが行い、audit と design は goal の契約ファイルを読む。`--goal-checked coverage-build` の印をやめる |
| 探索グラフと振り返り | 探索グラフは probe だけが持つ。audit の全体の段は意図の束を問いとして probe に渡し、build の振り返りの探索グラフも probe に移す。振り返りは retro だけが持ち、audit の振り返り（R1〜R4）をやめる |
| 差し戻し | loom-playbook.md で改めた: 指摘の層から loom が戻し先を決める（[差し戻し](loom-playbook.md#差し戻し)） |
| 移行 | loom のスキルを coverage-* と並べて作り、coverage-* は S10 で消す。S8 だけは coverage-search を locate へ移して消す |
| 計画の Issue 化 | loom-playbook.md で改めた: mode plan とスキル issue は消す（[変わるもの](loom-playbook.md#変わるもの) の 14） |

## 背景

coverage-build と coverage-audit は、どちらも複数の責務を抱えている。build は目標の固定・台帳・設計・テスト・実装・check の実行・振り返り・差し戻し・create / update / review の 3 つの mode を、audit は検査に加えて build 専用の口と自前の振り返りを持つ。この結果、台帳の方式の「呼ぶ側を知らない」（[置き場と依存の向き](coverage-ledger-method.md#置き場と依存の向き)）に反する結合が、次の所にできている。

| 結合 | 箇所 |
|---|---|
| audit が呼ぶ側の名前で分岐する | `.agents/skills/coverage-audit/scripts/ledger-cli.mjs:241`（`--goal-checked` は `coverage-build` 以外を拒否）、`:614`・`:618`・`:813`（呼ぶ側が build なら振り返りを作らない） |
| audit が build のためだけに内側を export する | 同 `:788` `closeCall`、`:852` `waveProgress`、`:903` `recordCall`、`:923` `noProgress`、`:1001` `claimRow` |
| build が audit の台帳を直接書き換える | `.agents/skills/coverage-build/scripts/build-cli.mjs:249-300`（`AL.pending = null`、`agents[].ok`、`calls[].failed`。build の lock を持ったまま audit の lock を取る）、`:206-211`（audit の `main` を同じ process で流す） |
| build が audit の橋渡しを抱える | 同 `:183-377`（`AUDIT_FRAMES` から `auditWaveOf` まで）、`:765-786`（ingest の中の検査の呼び出しの締め）、`:858-898`（`auditClaim`）、`build-core.mjs:421-479`（`importAudit`） |
| 共有の部品の import と写し | `build-cli.mjs:14-18`・`build-core.mjs:6` が audit の scripts を import する。`.agents/skills/coverage-search/scripts/search-cli.mjs:63-128` が lock・atomic な書き込み・launcher の写しを持つ |
| Workflow source の写し | 検査の役の手引き（`build-step.js:592-665` と `coverage-audit.js:354-425`）、波のループ（`build-step.js:688-732` と `coverage-audit.js:441-486`。差は `rowsOk` だけ）、目標の照合（`build-step.js:294-386` と `coverage-audit.js:202-294`） |
| 同じ判断が 2 か所 | 目標の照合（build の照合役 `build-core.mjs:280,287` と audit の計画役）、振り返り（build の探索グラフ `build-core.mjs:239-244` と audit の R1〜R4 `ledger-core.mjs:53`） |
| description の競合 | build の依頼例「この実装が目標を満たすか確かめて」と、audit の「この実装が目的と仕様を満たすか網羅的に検証して」が同じ依頼を取り合う |

## パッケージと名前

**判断。**
- plugin 名とプロジェクトコードは `loom`（決定 2）。全てのスキルを同じ plugin の兄弟にする。兄弟なら ledger の scripts を相対 path で import でき、実体は 1 か所のまま、install 先でも同じサブツリーに並ぶ（[リポジトリの運用](../guidelines/repository-operations.md#plugin-間でスキルは共有できない) の例外の 3 条件）。
- スキル名に prefix を付けない（決定 2）。公開の後は `loom:goal` のように plugin の名前空間で呼ぶ。公開の前は `.agents/skills/<name>` に名前空間が無いので、リポジトリに既にあるスキル名（`search` など）と重なる名前を使わない。このため検索のスキルは `locate` にする（決定 3）。
- plugin `loom` には、台帳を使わない fm-run（旧 formal-method）と内部スキル fm-*、prd-spec も同居させる（2026-12-08）。loom の流れからこれらを同じ plugin の兄弟として ledger の CLI で本文を出して使え（[入口と playbook](#入口と-playbook341)）、loom からこれらを呼ぶための別 plugin への依存が要らないため。Workflow を呼ぶスキル（loom の流れの各スキルと prd-spec）が Codex で使う runner のための `dependencies: ["workflow"]` は残り、Codex では plugin `workflow` を別に install する（fm-run と fm-* だけを使う場合も同じ手順になる）。台帳の規則（ledger の import・契約ファイル）はこれらに課さない。
- 公開（`manage-marketplace-plugin` での登録）はこの文書の外にする。11 のスキルは 2026-12-08 に plugin `loom` へ公開した（Workflow source は `workflows/<name>-run.js`、呼び出しは `loom:<name>-run`）。公開の前でも兄弟の import と Workflow source の探し方（自分の隣、公開後は `workflows/`）は今の coverage-* と同じ形で成り立つ。

**退けた案。**
- スキル名に `loom-` を付ける：公開の後の呼び出しが `loom:loom-goal` になり、決定 2 に反する。
- ledger を別の plugin にして `dependencies` で宣言する：別の plugin のコードは import できず（[リポジトリの運用](../guidelines/repository-operations.md#plugin-間でスキルは共有できない)）、全てのスキルが台帳の土台をスキル呼び出しで使うことになる。

下の層で決めるもの：README の書き方、公開の手順と時期。

## 責務の境界の基準

**基準。** 責務ごとに、それを決めるのに内容を読む判断が要るかで置き場を決める。
- 判断が要る（agent の役が要る）責務は、どれか 1 つのスキルに置く。スキルは、利用者か loom が単独で呼ぶ単位で、自分の役を持つか、役を持つスキルを呼ぶ流れを持つ。
- 静的に決まる処理（入力だけで結果が決まるもの）はコードにする。複数のスキルが使うものは ledger のコード、1 つのスキルだけが使うものはそのスキルの scripts に置く。
- 判断と静的な処理が 1 つの責務に混ざるとき（例：目標の照合は、照合役の判断と引用の機械の照合からなる）は、判断の側のスキルが両方を持ち、静的な処理はそのスキルの scripts に置く。

台帳の方式の決定 4（静的に決まるものは script とスキーマに）を、スキルの境界の決め方に広げたもの。判断の無いスキルが増えると、呼び出しの往復だけが増えて何も独立しない。静的な処理をスキルに分けると、同じ処理を呼ぶ口が増える。

**適用の結果。**

| 責務 | 判断の有無 | 置き場 |
|---|---|---|
| lock・atomic な書き込み・launcher・`claim`/`query`/`submit`/`ingest` の枠・呼び出しの会計・波の記録・持ち越しの指紋・写し（`snap/`）・ヒント | 無い | ledger のコード |
| 意図の状態（開いた・閉じた・判定できずに閉じた）、試行、束の取り方と上限の半減、巡と乾き | 無い | probe の scripts |
| 引用の照合（`quoteProblem`）・層の一覧（`AUDIT_LAYERS`・`LAYER_MAP`）・詰め合わせの線（`lineOf`・`packUnitsTo`） | 無い | ledger のコード |
| 書き込みの受け持ちの照合（波の前後の hash、受け持ちの外の変更） | 無い | ledger のコード（test と implement が使う） |
| 判断ログの形式と、根拠のポインタが解けるかの照合 | 無い | ledger のコード |
| 契約ファイルのスキーマと読み書き | 無い | ledger のコード |
| 段の driver、playbook の data、todo の展開の検査・並べ直し、起動数の合計・受理の判定・報告の組み立て（loom-playbook.md で改めた。[共通の段](loom-playbook.md#共通の段)） | 無い | loom の scripts |
| 依頼に合う playbook を 1 つ選ぶ。goal に照らして要らない段を外す（loom-playbook.md で改めた） | 有る | loom を読む司令塔（main session） |
| 単位を phase にまとめ、phase ごとの目的を書く | 有る | design（方式設計の役） |
| 目標の項目の引用の照合と path の照合 | 無い | goal の scripts |
| 依頼が求める成果を項目に対応づける、基準の種類を付ける | 有る | goal（照合役） |
| 方式設計・詳細設計とその照合 | 有る（照合は無い） | design（役）と design の scripts |
| テストを書く | 有る | test |
| 依存の順と、依存がそろったかの判定、不確かさを入れた並び | 無い | implement の scripts |
| 実装する | 有る | implement |
| 固定した argv の check・テスト・測定を流して記録する（実装の前と後のテスト、変異を当てたテストを含む） | 無い | verify の scripts |
| 成果物を通しで動かし、振る舞いの指摘を実行で示す。設計の前の症状の提示と基準値の吟味、落ちた理由の判定、変異の選び方 | 有る | verify（実行役） |
| 観点の計画・全文レビュー・ファイルの段の読み | 有る | audit |
| 意図の束の判定・確認・束ね、問いへの仮説 | 有る | probe |
| 全体の段の意図を事実から作る | 無い | audit の scripts |
| 問いに仮説を立て、確かめ、受理する | 有る | probe |
| 悪かった出来事を集める・再発を止める提案を出す（loom-playbook.md で改めた: 層と単位に写さない。[retro](loom-playbook.md#retro)） | 無い | retro の scripts |
| 用語とコードの対応を作り、裏取りする | 有る | locate |

ledger は判断を持たないので役を持たない。それでもスキルとして置くのは、兄弟が import する土台の置き場であり、人が直接使う読み出し（status の一覧・ヒント・判断ログ）の入口を持つため（決定 3）。

**退けた案。**
- check の実行を ledger の機能にし、verify を置かない：通しの実行と振る舞いの指摘の再現は判断で、check の結果と同じ所で扱う。
- 全体の段の意図を作る規則まで probe に移す：意図の種類と作る条件は audit の領域の事柄で、probe が持てば probe が audit を知る。probe に移すのは意図を判定して確かめる側だけにする（[スキル probe](#スキル-probe)）。
- retro の層への写しを probe の検証役に任せる：層の写しは受理した原因の層から静的に決まり（今の `build-core.mjs:140` `layerOf`）、判断にすると run ごとに変わる。

## スキルの一覧

入力と出力は、全て `stateDir` の中のファイルで渡す（[台帳の置き場と契約ファイル](#台帳の置き場と契約ファイル)）。「所有する欄」は、そのスキルの scripts だけが書いてよい台帳の欄。

| スキル | 責務（1 文） | 入力 | 出力（契約ファイル） | 所有する欄 | 呼ぶ | 呼ばれる |
|---|---|---|---|---|---|---|
| loom | 依頼に合う playbook の段を todo に展開して共通の段で回し、差し戻しを当てて、全体の結果を返す（loom-playbook.md で改めた） | 依頼文、check・テスト・測定の argv（利用者が run の始めに固定する）、上限 | `out/loom/status.json`（全体の停止と、スキルごとの status への path） | todo、段の状態、起動数の合計、段ごとの検査の枠と観点、受理の判定 | goal・audit・design・test・implement・verify・retro・issue（issue は P7 で外す。loom-playbook.md で改めた: loom は retro を呼ばない。[retro](loom-playbook.md#retro)） | 利用者 |
| ledger | 台帳の土台と契約ファイルの読み書きを、スキルの名前を知らずに提供する | 呼ぶ scripts の位置（`import.meta.url`） | 無い（API） | 判断ログ | 無い | 全てのスキルの scripts（import）、兄弟の本文を出す SKILL.md（CLI の `body`。#341） |
| goal | 依頼文・決定の記録・仕様から、引用で照らせる目標・基準・制約を固定し、依頼が求める成果の全てを項目が受け止めているかを照合する | request.md・decisions.md・spec.md・goal.md・criteria.md・constraints.md、repo、対象と入力の path | `out/goal/goal.json`（項目・引用・版の指紋・受け止められていない成果） | 目標の項目、照合の結果、目標を直す回答 | 無い | 利用者、loom、audit・design の SKILL.md |
| design | 固定した目標から、単位に分けた方式設計と単位ごとの詳細設計を書き、静的な照合を通す | goal の契約、入力、update の対象、現状の検査の指摘、設計の前の verify の結果（再現の証拠と吟味した基準値）、差し戻しの要求（loom-playbook.md で改めた: 開いている指摘を黒板から読み、現状は `analyze` の段の分析を読む） | `out/design/design.json`（単位・path・テスト・依存・受け入れ・設計の指紋・phase とその指紋）、設計の写し（`_architecture.md` と単位の文書。完了のときに `out/design/` へ指紋つきで出す） | 単位の定義と設計の指紋、phase、方式設計と単位のやり直しの回数 | goal（契約が無いとき） | loom |
| test | 単位の設計から、実装より先に、実装と別の担当がテストを書く | design と goal の契約、設計の前の verify の結果（示した症状） | テストのファイル（repo）、`out/test/status.json`（単位ごとのテストが拠った設計の指紋） | 単位ごとのテストの指紋、単位ごとのテストのやり直しの回数 | 無い | loom |
| implement | 設計とテストに合わせ、受け持ちのファイルだけを、依存の順に変える | design と test の契約 | 実装のファイル（repo）、`out/implement/status.json`（単位ごとの実装が拠った設計の指紋） | 単位ごとの実装の指紋、単位ごとの実装のやり直しの回数 | 無い | loom |
| verify | 固定した argv で check・テスト・測定を流し、設計の前に症状を示して基準値を吟味し、成果物を一度通しで動かし、振る舞いの指摘を実行で示して、後片付けの後も証拠が残ることを確かめる | check・テスト・測定の argv（loom が渡す）、goal・design・test の契約、実装の指紋、確かめる振る舞いの指摘 | `out/verify/status.json`（check の結果、通しの実行の証拠の path、指摘ごとの再現の結果、症状を示した証拠、実装の前と後のテストの結果、数値の判定、テストの検出力） | check・テスト・測定の記録、証拠の path、再現の記録、症状の提示と基準値の吟味の記録 | 無い | loom、利用者 |
| audit | 固定した目標に照らして対象を観点ごとに検査し、確かめた指摘と見ていない所を返す。呼ぶ側を知らない | goal の契約、枠（対象・参照・観点・足す基準・id の型・段の名前） | `out/audit/status-<段>.json`、`out/audit/phase.json` | 単位・観点・「見た」・事実、作った意図と probe への問い、確定した指摘と群 | goal（契約が無いとき）・probe | 利用者、loom |
| probe | 問いの束を受け取り、意図を判定し、別のモデルが確かめた結論を探索グラフで返す。誰が呼んだかを知らない | 引数で渡された問いの束のファイル（意図か問い・根拠の事実・読めるファイル・判定の閉集合と手引き・確かめる要否・束ねるか） | `out/probe/answer-<id>.json`（意図ごとの判定と確認、結論の根拠、判定できなかった意図、求められたときは根本原因の群） | 探索グラフ（意図の状態・試行・結論・巡と乾き） | 無い | audit、retro、利用者、loom（playbook。#341） |
| retro | 悪かった出来事を集めて probe にかけ、原因とスキル・手順の改善案を出す（loom-playbook.md で改めた: 戻す先を決めない。[retro](loom-playbook.md#retro)） | スキルごとの status の出来事（司令塔の判断を含む）・指摘・束ね・check の失敗 | `out/retro/` の振り返り（今は `routes.json`。P8 で routes を消す。loom-playbook.md で改めた: retro 自身の run の記録の場所に書く。[retro](loom-playbook.md#retro)） | 振り返った出来事の印、原因の鍵ごとの差し戻しの記録、前提の検証の記録（差し戻しと前提の検証の記録は P8 で消す） | probe | 利用者、loom（loom-playbook.md で改めた: 利用者が router の単体の索引から呼び、loom は呼ばない。[retro](loom-playbook.md#retro)） |
| locate | 依頼の用語とコードの名前・パスの対応表を、裏取りした対応だけで作り、ファイルを特定する | 用語、対象の repo | `out/locate/status.json`（特定したファイルと使った対応、作れなかった用語） | 対応表 | 無い | 利用者、loom（playbook。#341） |
| issue | 消す（loom-playbook.md で改めた。[変わるもの](loom-playbook.md#変わるもの) の 14、P7）。今は、固定した目標と設計から、親の Issue と phase ごとの sub-issue を描き、承認の後に作り、設計が変われば同期する | goal と design の契約、design の契約の `files` に挙がった設計書、GitHub の repo | `out/issue/issue.json`（親と phase ごとの Issue の番号・本文の指紋・拠った goal と design の版・承認の指紋）、下書き | Issue の番号と本文の指紋、承認 | 無い | 利用者、loom（plan の段と playbook。#341） |

audit と design の SKILL.md は、goal の契約が `stateDir` に無ければ先に goal の本文を ledger の CLI で出して従う（[入口と playbook](#入口と-playbook341)）。audit の scripts は goal の契約が無ければ init を拒む。

### スキル loom

- 公開名：`loom:router`（frontmatter の `name: router`。ディレクトリ名は `loom` のまま。決定 8、[入口と playbook](#入口と-playbook341)）。この文書の「loom」はこのスキルを指す。
- 移設元：mode と段の表（`.agents/skills/coverage-build/SKILL.md` の「mode と段」）、並びの決定（`build-core.mjs:224-263` の `decide` のうち段の選択）、mode ごとの検査の段（`build-core.mjs:28-33` の `PHASES`・`AUDIT_PHASES`・`MODE_AUDITS`・`skippedAudits`）、周の上限（`build-core.mjs:184` `cycleLimit` と `build-cli.mjs:1060` `cmdAnswer` の `cycles#`）、段ごとの枠と観点（`build-cli.mjs:188-205` `AUDIT_FRAMES`）、検査の上限の受け渡し（`build-cli.mjs:64` `AUDIT_LIMIT_KEYS`）。
- 判断：SKILL.md は minimal router にする（[best-practices](../../plugins/skill-creator/skills/skill-creator-best-practices/references/best-practices.md) の Orchestrator の純粋性）。司令塔は依頼から playbook を選び（loom-playbook.md で改めた。今は mode）、`loom` の CLI の `next` が返すスキルを呼ぶだけで、成果物を書かない。並びは静的なので scripts が持つ。
- 判断（loom-playbook.md で改めた）：mode（create・update・review・plan）と mode ごとの並び、関門ごとの retro の呼び出し、mode plan は消す。並びは playbook の data、段の回し方は共通の段、完了は todo と goal の照合で決める（[共通の段](loom-playbook.md#共通の段)、[goal・todo・playbook](loom-playbook.md#goaltodoplaybook)）。retro は利用者が指定したときだけ、router の単体の索引から呼ぶ（[retro](loom-playbook.md#retro)）。
- description の競合は loom で解く。「通して作って」「目標に合わせて直して」「確かめて、直すならどの層からかを返して」は loom の依頼例にし、`loom:audit` の依頼例は「検査だけ」に限る。各スキルの description の対象外に「目標の固定から差し戻しまでの通しの依頼（loom:router）」を書く。#341 の後、Claude Code でモデルが読む description は router だけになり、兄弟の description は利用者の `/` の一覧にだけ出る。Codex で `allow_implicit_invocation: false` のスキルの description が文脈から外れるかは未確認で、残りうる（[router の詳細設計](../../plugins/loom/skills/loom/references/design.md#未確認の前提)）。モデルの振り分けは router の description と索引が持つ（[入口と playbook](#入口と-playbook341)）。
- `--call-boundary stage`（今の build の #273）は要らなくなる。1 回の Workflow が 1 つのスキルの波だけを流すので、司令塔はスキルごとに runner を選べる。
- 受理：必須の欠陥に数える指摘は、[スキル audit](#スキル-audit) の根拠の段の規則で決め、loom はその規則で受理を判定する。
- 回答：止まったスキルへの回答（`answer`・`dismiss`）は、止まったスキルの CLI が受ける。loom の status は、止まったスキルと回答の id を載せ、司令塔はそのスキルの CLI に回答を流してから loom の `next` に戻る。目標・方針の層への回答は goal の CLI が受ける。loom-playbook.md で改めた: goal 自体の誤りは run を終えて返し、goal の CLI への回答で続けない。価値の問いは回答を待たず、自律判断で決めて同じ run を続ける。利用者が後から直したら、その判断に依る事項だけを開き直す（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
- 問いの振り分け：方式設計の問いに種類（`value`・`experiment`）を付け、`experiment` だけを verify の実行役が動かして確かめる。残りと、動かして決まらなかった問いは、今まで通り利用者に返す（決定 7。[実験で決まる問い（#330）](#実験で決まる問い330)）。loom-playbook.md で改めた: 残りと、動かして決まらなかった問いも、利用者に返さず自律判断で決めて進む（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
- 報告（止まり方は loom-playbook.md の [利用者へ返すとき](loom-playbook.md#利用者へ返すとき) で改めた）：complete・needs_input・blocked・limit の報告を、頼まれたことごとの結果と状態と、利用者にしかできない判断だけの行動項目の形にする。status から組める項目は loom の scripts が組み、loom 自身の項は推奨・影響・根拠・リスクまで scripts が組み、根拠を示せない推奨は「推奨なし」と書く。子の問いの推奨は問いを出した役が書き（役が書く問いは design の arch の価値判断と audit の計画の質問。コードが組む問いはスキルのコードが静的に書く。例外は settle の問いで、本文は裁定の役が書くが裁定の出力に推奨の欄が無いので、今は `pendingQuestions` が理由つきの `推奨なし` を組み、役に 4 欄を出させるのは loom-playbook の P5 で決める）、報告はそのまま写す（#379）。根拠を示せない問いは `推奨なし（理由）`。形は [報告の形（#334）](../../plugins/loom/skills/loom/references/design.md#報告の形334)。
- pstack：判断ログ（司令塔の playbook の選択・外した段・回答・上限の変更を 1 行ずつ。[スキル ledger](#スキル-ledger)）。

### スキル ledger

- 移設元：`coverage-audit/scripts/ledger-cli.mjs` の `load`（:56）・`writeAtomic`（:73）・`LAUNCHER`/`launcherText`/`writeLauncher`（:82-85）・lock（:91-134）・`save`（:135）・`writeSnap`（:157）・`closeCall`（:788）・`waveProgress`（:852）・`launchMismatches`（:892）・`recordCall`（:903）・`unwrap`（:914）・`noProgress`（:923）・`sq`/`resultPath`/`submitCmd`（:973-975）・`claimRow`（:1001）・`cmdIngest`/`cmdClaim`/`cmdQuery`/`cmdSubmit`/`cmdHint` の枠（:931・:1013・:1094・:1168・:1449）。`ledger-core.mjs` の `workflowSource`（:11）・`lineOf`（:38）・`MAX_ATTEMPTS`（:23）・`addEvent`（:351）・`packUnitsTo`（:673）。`build-core.mjs:106` `addEvent`、`build-cli.mjs:631-660` の `outsideChanges`・`freshFile`。`search-cli.mjs:63-128` の写しは S8 で消す。
- CLI の `body <ディレクトリ名>`（#341）：兄弟の本文を、frontmatter を除き `[SKILL_DIR]` を置き換えて出す。ledger の隣のディレクトリを読んで受け、名前の一覧を持たない。置き場と理由は [入口と playbook](#入口と-playbook341)。
- 判断：ledger の API はスキルの名前を引数に取らない。どのスキルの台帳を開くかは、呼んだ scripts の `import.meta.url` から ledger が導く（[結合の禁止と不変条件](#結合の禁止と不変条件) の INV-2）。契約ファイルの書き込みも同じで、読み出しは全ての契約ファイルを読めるが書けない。
- 判断：波のループと共有の照合の正本を ledger に置き、各スキルの Workflow source の写しと一致するかをテストで照らす（[Workflow source の写し](#workflow-source-の写し)）。
- pstack：判断ログ。1 判断 1 行、根拠は id か path か commit のポインタで、本文を書かない。追記だけで、誤った行は打ち消す行を足す（出典 `skills/show-me-your-work/SKILL.md`）。ledger はポインタが解けるか（台帳の id が実在するか、path が実在するか）を書くときに照らす。書くのは司令塔の判断（mode・回答・上限・dismiss。loom-playbook.md で改めた: mode は playbook の選択と外した段に替わる）で、役の提出は既に台帳にあるので写さない。判断ログを書く API は、同じ判断を、書いたスキル（持ち主は `import.meta.url` から導く）の status の出来事にも載せる（`decide`。出来事を台帳に載せて保存してから行を書く。司令塔の判断を書く loom の CLI だけが移した。他のスキルの CLI が書く行は `log` のままで、`decision_<kind>` の出来事は作らない（design・implement・test・verify・audit・probe は `human_*`・`config_updated` の出来事を別に残して行から指し、goal と audit の answer は `L.answers` の項を指す。retro が集めるのは `decision_` だけ）。#332）。書くとき、`= + - @` で始まる `decision` には `'` を前置し、読むとき前置の無い式文字の行は拒む（表計算での式の実行を防ぐ。出典 `skills/show-me-your-work/scripts/log.sh`）。retro はこの出来事を契約ファイルから読み、`log.tsv` は読まない（INV-4）。transcript との照合は [未確認の前提](#未確認の前提)。

### スキル goal

- 移設元：`build-step.js:294-386` と `coverage-audit.js:202-294` の `<goalmap>`（写しを 1 つにする。`tests/coverage-build-goalmap.test.mjs` は要らなくなる）、`build-core.mjs:287-293` `submitGoal`、`coverage-audit.js:281` `readGoalFiles`、`ledger-cli.mjs:182` `framePathProblems`、build の `answer --id goal|criteria|constraints|decisions|spec`（`build-cli.mjs:1060` から）、audit の計画役が兼ねる目標の照合。
- 判断：goal を audit から分ける。台帳の方式は目標の照合と観点の計画を 1 体の計画役にまとめ、分けることを退けた（[役と制御の境界](coverage-ledger-method.md#役と制御の境界) の計画役）。それを変えるのは、loom では 1 つの流れの中で audit が 3 回（現状・設計・実装）走り、design も同じ目標を読むため。目標は流れに 1 回固定して契約にし、各 audit はそれを読むだけにする。計画役に照合を残すと、audit ごとに照合し直すか、照合済みの印で呼ぶ側を見分けるかになり、後者が今の結合（`ledger-cli.mjs:241`）そのものだった。
- 判断：audit は goal の契約を、生成したスキルの名前でなく契約の性質で受ける。契約が ledger のスキーマに合い、版の指紋を持ち、受け止められていない成果が 0 件であることを、audit の init が照らし、照らせなければ拒む。引用元（request.md・decisions.md・spec.md）がその後に変わったかは、引用元を持つ goal が `next` で照らし、loom は audit と design を呼ぶ前に goal の `next` を流す。audit が引用元を開くと、goal の入力を audit も持つことになるため。loom-playbook.md で改めた: run の中では照らし直さず、報告で開示する（[変わるもの](loom-playbook.md#変わるもの) の 9）。
- 判断：目標には利用者の達成したいことだけを書く（今の両スキルの「始める前に決めること」の規則をここに 1 つにする）。
- 判断：受け入れ基準に種類（再現・振る舞い不変・数値・種類なし）を持たせる。閉集合と種類ごとの必須項目はスキーマ、種類を付けるのは照合役。細部は goal の [references/design.md](../../plugins/loom/skills/goal/references/design.md#受け入れ基準の種類)（#325）。

### スキル design

- 移設元：`build-step.js:75` `checkArch`、`:193` `checkSpec`、`:21` からの方式設計の不変条件、`build-core.mjs:77` `renderDesign`、`:298` `submitArch`、`:320` `submitSpec`、`:55-60` の単位と契約の導出、`route`（`:149-183`）のうち設計のやり直しの印と `max_unit_rounds`。
- 判断：差し戻しの要求（層が方式設計か詳細設計、単位、原因）を入力で受け、自分の台帳の単位にやり直しの印を付ける。下流（test・implement）は設計の指紋が変わったことで古いと分かるので、design は下流を知らない。loom-playbook.md で改めた: 開いている指摘の全てを黒板から読み、単位とやり直す範囲は design の役が決める（[差し戻し](loom-playbook.md#差し戻し)）。
- 判断：現状の検査の指摘は loom が入力のファイルにして渡す。design は audit の status を読まない。loom-playbook.md で改めた: 写しを消し、契約を直に読む（[変わるもの](loom-playbook.md#変わるもの) の 11）。単位は goal の項目でなく仕様の ID を受け持ち、ケースはテストの設計へ移す（同 17）。
- 判断：方式設計の対案（異なる 2 案と却下の理由）を描いて選ぶのは方式設計の役で、欠けを拒むのは scripts（単位が 2 つ以上のとき必須）。単位の不確かさは役が付け、依存の順の中の並びは implement の scripts が決める。細部は [方式設計の対案と不確かな単位を先に（#331）](#方式設計の対案と不確かな単位を先に331)。
- 判断：方式設計の役が単位を phase（1 つの PR として着地させる束）にまとめ、scripts が照らす。完了のとき設計の写しを `out/design/` へ指紋つきで出す（決定 9）。phase の照合規則・指紋・写しの出し方は design の [references/design.md](../../plugins/loom/skills/design/references/design.md) が持つ（理由を書いた loom-issue.md は廃止が決まり、P7 で消す）。

### スキル test

- 移設元：`build-core.mjs:216` `testsTodo`、`:335` `submitWrite` のテストの側、`build-cli.mjs:631-660` の受け持ちの照合（ledger へ）。
- 判断：実装と別の担当・別の体にする（台帳の方式の [モデルと費用](coverage-ledger-method.md#モデルと費用) の起動の原則）。loom-playbook.md で改めた: テストは `test` の段で仕様に照らして合格してから `impl` へ進む（[変わるもの](loom-playbook.md#変わるもの) の 7）。別のスキルに分けるので、同じ Workflow の波に並べる必要も無くなる。
- 判断：テストを書くのは test の役だけで、test は何も実行しない。検出力を確かめるテスト、振る舞いを変えない変更で今の振る舞いを固定するテスト、設計の前に示した症状を失敗させる再現のテストを、どれも実装より先に書く。流して記録し照らすのは verify の scripts、落ちた理由の判定と変異の選び方は verify の実行役（[スキル verify](#スキル-verify)）。細部は検出力が [#326](../../plugins/loom/skills/verify/references/design.md#テストの検出力326)、振る舞いの固定が [#327](../../plugins/loom/skills/test/references/design.md#振る舞いの固定327)、再現のテストが #328。
- 判断：goal に振る舞い不変（`invariant`）の基準があれば、今の振る舞いを固定するテストのファイル（固定のファイル）を、方式設計の役が設計の契約の単位の `pins` に割り当て、test の役が今の実装を読んで書く。基準ごとに固定のファイルがあるかは design の scripts が方式設計の提出で照らす。固定のファイルが今の実装で緑であることは verify の scripts が実装の前の実行で記録し、実装の後も緑であることは verify の scripts が固定のファイルを 1 つずつ流して記録する。固定のファイルの強さは実装の後の変異で確かめ、固定のファイルだけの単位で生き残れば差し戻さずに利用者に問う（固定のファイルは前後とも緑の記録を持ち、判断するのは変異という追加の証拠だけ）。緑の記録が今の中身のものでなければ（赤のまま・記録が無い・読めない・記録の後に書き換えた）、loom の scripts が implement にも complete にも進まずに止まる。固定は `--test` の argv の結果だけで決まり、型検査と lint（`--check`）は数えない。`--test` が無ければ goal の直後に止まる。役は足さない。細部は [test の詳細設計](../../plugins/loom/skills/test/references/design.md#振る舞いの固定327)（#327）。

### スキル implement

- 移設元：`build-core.mjs:218-221` の `implPending`・`depsDone`・`implTodo`、`:335` `submitWrite` の実装の側、`build-cli.mjs:631-660` の受け持ちの照合（ledger へ）。
- 判断：テストのファイルを変えたら受理しない（今の照合のまま）。テストの指紋は test の契約から読む。

### スキル verify

- 移設元：`build-cli.mjs:1005-1026` `cmdRunChecks`、`:24` `CHECK_TIMEOUT_MS`、init の `--check`。
- 判断：check（利用者が固定した argv を shell なしで実行）は scripts が流す。通しの実行と振る舞いの指摘の再現は実行役が行う。実行役は design の契約と実装を読み、成果物を利用者と同じ経路で一度動かし、作業の写しと証拠を `stateDir` に置き、後片付けをする。CLI は後片付けの後に証拠の path が残っていることを照らし、残っていなければ受理しない。実行するものが無い成果物（文書だけ）は「実行の対象なし」と開示する。
- 判断：振る舞いの指摘の再現も verify が持つ。audit は対象を変えず何も生成しない仕組みのままにし、実行の権限を verify だけに置く。
- 判断：同じ理由で、固定した argv の実行は全て verify の scripts に集める（check・テスト・測定と、変異を当てたテスト。実装の前にテストを流すのも verify の呼び出しで、今の check と同じ機械の実行）。判断を伴う実行の役も verify の実行役だけにする。argv は check・テスト・測定のどれも、利用者が run の始めに loom に固定し、loom が verify に渡す。単独で呼ぶときは利用者が直接渡す。役にコマンドを組み立てさせない（[skill-design-patterns](skill-design-patterns.md) の、人間が固定した argv だけを shell なしで流す規則）。基準の合否は、この固定した argv の実行の結果で決める。
- 判断：update で goal に再現か数値の基準があれば、設計の前の verify で（loom-playbook.md で改めた: `analyze` の段に移す。[生成物と照らす先](loom-playbook.md#生成物と照らす先)）、実行役が症状を起こして示し、scripts が固定した測定の argv で数値の基準値を測り、実行役がそれを吟味して、verify の status（`numeric` の行）に置く（決定 6）。design への基準値の受け渡しは未実装で、後続で決める（今の design が読むのは再現の証拠だけ）。create では測る今の実装も起こす症状も無いので、設計の前の verify を置かず、create の goal に再現の基準があるときは症状の段を流さず、報告に書く（#328）。数値の基準は利用者が run の始めに `--measure`（基準の id・測定の argv・回数の JSON）で固定し、goal に数値の基準があるのに `--measure` が無い（または基準の一部しか無い）ときは blocked（`numeric_without_measure`）にする。症状は、起こすための手を試し尽くしても起きなければ needs_input で利用者に返し、complete にしない（決定 5）。基準値の吟味が判断不能のときは needs_input（`numeric_halt`）で利用者に返し、answer・dismiss で受け入れて設計へ進む（報告の notes に「合格に数えていない」が残る）。symptom を終えたのに今の goal の版の基準側の行が無ければ blocked（`numeric_missing`）にする。示した症状は test の役が失敗する再現のテストに書き、verify の scripts が利用者の固定したテストの argv で修正の前と後に流す。再現の基準は、同じテストが前に落ちて後に通ることで合格にする。argv は固定したままで、scripts は argv に path を足さず、流した結果の中から再現のテストの結果を、test の契約の path つきの指紋で照らして読む。その照らし方は、実装の前の赤の記録と実装の後の緑の記録を loom の scripts が照らす（#328。[再現のテスト](../../plugins/loom/skills/test/references/design.md#再現のテスト328)）。数値は測定と統計と判定（改善・悪化・差なし・判断不能の閉じた集合）を scripts、吟味を実行役が行い、実装の後は今の実装の指紋の行が合格（閾値に当たらない・吟味が sound・悪化でない）でなければ complete にしない。閾値に当たる・悪化は retro へ差し戻し（loom-playbook.md で改めた: `impl` の指摘として段の設計へ戻す）、判断不能は needs_input（`numeric_halt`）で返す。形式モデルは `tests/formal/loom-numeric/`。テストの検出力の判定（落ちた理由と変異の選び方）は実装の後の実行役が行う。実装の前のテストの実行も同じく、流した結果から各テストの結果を test の契約の指紋で照らして読み、その照らし方は [#326](../../plugins/loom/skills/verify/references/design.md#テストの検出力326) で決める。細部は再現が #328、数値が [#329](../../plugins/loom/skills/verify/references/design.md#数値の判定329)、検出力が [#326](../../plugins/loom/skills/verify/references/design.md#テストの検出力326)。
- pstack：生成物は一度通しで実行し、後片付けの後も証拠が残ることまで確かめて納品する（出典 `skills/create-verification-skill/SKILL.md` の 4 節、`skills/principle-prove-it-works/SKILL.md`）。これを create・update の完了の条件にする。

### スキル audit

- 移設元：coverage-audit の全体。除くもの：目標の照合（計画役から goal へ）、`--goal-checked` と `checked_by` の分岐（`ledger-cli.mjs:239-246`・`:614`・`:618`・`:813`）、振り返り（`ledger-core.mjs:53` の `RETRO_LENSES`、`:811` `retroAssets`、`retro` の段。retro へ）、build のための export（ledger へ移るか消える）。全体の段のうち、意図を作る規則と順序（`ledger-core.mjs:471` `board`）・確認にかける方針・指摘の確定（`ledger-core.mjs:607` `deriveFindings`）は audit に残す。意図を判定して確かめる役（`ledger-cli.mjs:396-397` の `INTENT_ROLE`・`INTENT_ROWS` の判定役と確認役）と、意図の状態・試行・束の機構は probe へ移す（[スキル probe](#スキル-probe)）。
- 判断：`reframe` と `--phase` は残す。段の名前は audit にとってはただの枠のラベルで、status を段ごとに分けるためだけに使い、値で分岐しない。
- 判断：根拠の段を指摘の形に足す。指摘ごとに、主張を支える事実がどの段まで確かめられたかを閉集合で持つ（1 言っただけ、2 行を指した、3 起きないことを手順で示した、4 実行した、5 動いている成果物で再現した）。文書の食い違いは引用（段 2）か手順（段 3）で示せ、これが文書で取れる最も強い段なので、そのまま必須の欠陥になりうる。振る舞いの主張（このコードはこう動く・壊れる）は、段 4 以上で示したものだけを必須の欠陥に数え、それ未満は「未実証」として開示する。audit 自身は実行しないので、振る舞いの指摘は段 3 以下で出し、loom が verify に再現させる。主張の種類（文書の食い違い・振る舞い）は読む役が閉集合で付け、確認役が確かめる。
- 判断：計画役に原則の索引を観点の種として渡す（未決 1 の決定）。原則は plugin `loom` の中に 1 原則 1 ファイルで置き、索引は scripts が組む。当てはまる原則を選び、読んだ原則と変わった判断を指摘に対で付けるのは計画役で、読んでいない原則を挙げた計画と指摘を拒むのは scripts（読んだ記録は `principle` コマンドが波ごとに残す）。細部は audit の [原則の索引と観点の種（#333）](../../plugins/loom/skills/audit/references/design.md#原則の索引と観点の種333)。
- 判断：原則の集合は、対象の repo によらない設計と構造の原則に限り、pstack の laziness-protocol・foundational-thinking・redesign-from-first-principles・subtract-before-you-add・minimize-reader-load・model-the-domain・boundary-discipline・type-system-discipline・migrate-callers-then-delete-legacy-apis・experience-first・outcome-oriented-execution の 11 にする。fix-root-causes は retro に、test-behavior-not-implementation と explain-the-number は test と verify に置くので種にしない。本文は写さず loom の言葉で書く。
- pstack：根拠の 5 段階と止まった段の申告（出典 `skills/blast-radius/SKILL.md` の How sure are you）、実行で示した指摘だけが残る（出典 `skills/interrogate/SKILL.md`）。

### スキル probe

- 移設元：
  - build の振り返りの探索グラフ：`build-core.mjs:239-244`（`decide` の振り返りの段）、`:265-266` `queuedIntents`・`examinedIntents`、`:271` `settleRetro`、`:352` `submitPlan`、`:362` `submitExam`、`:377` `submitJudge`、`:21-22` `DRY_ROUNDS`・`RETRO_MAX_ROUNDS`、役 `retro_planner`・`retro_examiner`・`retro_verifier`（`build-core.mjs:280`）。
  - audit の全体の段の判定と確認：`ledger-cli.mjs:396-397` の `INTENT_ROLE`・`INTENT_ROWS`、役 `global_judge`・`confirmer`、意図の試行と束の上限の半減（`.agents/skills/coverage-audit/references/ledger.md` の「全体の段（探索グラフ）」の試行）、判定の閉集合の照合。
- 判断：探索グラフは probe の 1 か所だけにする（決定 3）。probe が持つのは、問いの束を受けて意図を判定し（exam）、別のモデルが確かめ（judge）、結論を返すグラフの機構だけで、意図が無い問いのときだけ計画役（plan）が意図を出す。意図の状態・試行・束の取り方・巡と乾きも probe が持つ。
- 判断：probe は問いの中身の領域を知らない。問いの束の各意図は、根拠の事実と読めるファイル、判定の閉集合、判定の手引きの文、確かめる要否（全件・抜き取り・不要）を持ち、probe はそれを役の prompt に載せ、判定が閉集合の中にあるか、引用が読めるファイルに逐語であるかだけを照らす。束の最後に結論を根本原因で束ねるかも問いが指定する。
- 判断：audit が残すのは、意図の種類と作る条件（`board`）、順序（名寄せが閉じてから主語の照合。[全体の段と確認](coverage-ledger-method.md#全体の段と確認) の順序と終わり）、意図ごとの確かめる要否（全体の段が足した指摘・全文レビューの指摘は全件、落とした指摘は重いものを全件と他を抜き取り）、判定の手引きの文、確定の条件。audit の全体の段は、開いた意図を問いの束にして `out/audit/` に書き、`body probe` で probe の本文を出して従い、答えを自分の事実として取り込み、次の意図を作る段になる。順序のある意図は束を分ける。名寄せの意図があれば、名寄せだけの束を先に流し、その答えを取り込んでから残り（主語の照合・指摘の判定・前提の消化・目標の判定）を束ねる指定つきの 1 つの束にする。
- 判断：起動の原則（判定役 1 体が意図を束で処理する）は、probe が束のまま処理することで保つ。probe の 1 回の呼び出しは、束の全ての意図を exam の 1 体が `claim` を繰り返して取り、確かめる要否のある意図を judge の 1 体が取る。今の判定役と確認役の各 1 体に当たる。名寄せの束が要るときだけ probe の呼び出しが 1 回増え、exam の 1 体が増える（[起動数への影響](#起動数への影響)）。
- 判断：台帳の方式は、探索グラフを台帳の記録として持ち、汎用の基盤を作らないとしていた（[置き場と依存の向き](coverage-ledger-method.md#置き場と依存の向き)）。これを覆す。グラフを使うのが audit の全体の段と振り返りの 2 つになり、同じ機構（状態・試行・束・判定と確認の分離）を 2 か所に持たないため。退けた理由だった重さ（全体の段に要らない計画役・乾き）は、計画役を意図の無い問いのときだけ起動することで全体の段に掛からない。
- 判断：誰が呼んだかを知らないことは、問いの契約に呼ぶ側を示す欄を置かないことで守る。問いのファイルの path と id は呼ぶ側が引数で渡し、probe は path から呼ぶ側を導かず、答えを自分の `out/probe/answer-<id>.json` に書くだけにする。

**退けた案。**
- audit の全体の段を audit に残し、共有の機構だけを ledger に置く：探索グラフが audit と probe の 2 か所に残り、決定 3 に反する。
- 意図を作る条件を規則のデータにして probe に渡す：名寄せの「名前が近い」のようにコードでしか書けない条件があり、規則の言語を作ることになる。作る側を audit に残せば、probe に渡るのは作った後の意図だけで足りる。
- 意図を 1 件ずつ probe に渡す：意図ごとに呼び出しと起動が増え、起動の原則に反する。

### スキル retro

- 移設元：`build-core.mjs:107` `dueEvents`、`:115` `coveredBy`、`:132` `retroConcluded`、`:140` `layerOf`、`:149-183` `route`（戻す先を決める部分）、`:187-215` `redoSummary`・`applyRedo`（当てる部分は各スキルと loom へ分ける）、`:268` `dueGroups`、`LAYER_MAP`（ledger へ）。audit の振り返り（`ledger-core.mjs:53`・`:811`、`ledger-cli.mjs:612-618`・`:813`）は retro に一本化して消す。
- 判断（loom-playbook.md で改めた）：retro は振り返りだけを行い、run と成果物に手を出さない。戻す先（層と単位）は決めず、`routes.json`、層と単位への写し、前提の検証は P8 で消す。下の判断のうち、出来事の集め方・司令塔の判断・再発を止める提案は残る（[retro](loom-playbook.md#retro)）。
- 判断：retro は振り返る出来事を、各スキルの status の `events`（スキーマは ledger）から集め、まだ振り返っていない出来事を事実にして probe への問いを書き、`body probe` で probe の本文を出して従う。probe の答えの受理した原因から、層と単位を静的に写して `routes.json` を書く。retro の scripts は静的な処理だけで、判断は probe の役が持つ。それでもスキルとして置くのは、利用者が「振り返って」と単独で呼ぶ単位で、probe を呼ぶ流れを持つため（[責務の境界の基準](#責務の境界の基準)）。
- 判断（loom-playbook.md で改めた: retro からは消し、前提を確かめることは run の中の手段の切り替えに移す。[変わるもの](loom-playbook.md#変わるもの) の 5）：同じ前提の差し戻しが 2 回落ちたら、3 回目の差し戻しを書かずに、前提を確かめる問いを probe にかける。「同じ前提」は、原因の鍵（層・単位・根本原因の群）が同じで、同じ関門（同じ段の検査か同じ check）で再び落ちたことで静的に判じる。問いは「全ての失敗した直しが仮定した 1 文」を立て、それが偽なら違って出る観察を確かめさせる。前提が退けられたら、retro はその原因の差し戻しを出さず、上の層か利用者に返す。agent-work の「同じ欠陥が再発するか新しい証拠が増えない反復では、原因と方法を見直す」（[反復を収束させる](../guidelines/agent-work.md#反復を収束させる)）の具体化。
- 判断：司令塔の判断を出来事の源に加える（未決 2 の決定）。retro は loom の status の `decision_` の出来事に載った司令塔の判断（[スキル ledger](#スキル-ledger)）を、悪かった出来事の事実として probe への問いに添える。原因が司令塔の判断なら、層は「進め方」になる。判断は悪かった出来事の集まり（`collected`）に入れず、`L.decisions` に集めて、問いに `type: 'decision'` の事実として新しい順に 20 件まで添える。routes の項には根拠に含まれる判断の id を `decisions` に載せる。根拠に判断の id を含む「進め方」の原因が、出来事を覆う事実の全てであるとき（出来事自身の層が目標なら goal へ上がる）は `notes` に行き、差し戻しを増やさない（[retro の詳細設計](../../plugins/loom/skills/retro/references/design.md#判断の出来事332loommd-未決-2-の決定)）。
- 判断：再発を止める仕組みの提案を routes の契約に載せる。中身は probe の役、層の順と載せ方は scripts で、loom は提案を当てずに報告に載せる（loom-playbook.md で改めた: retro が自分の報告に止めない提案として載せる。[retro](loom-playbook.md#retro)）。提案は `target` に足さず別の配列 `prevent` に載せる（`target` は直す層の閉集合のまま）。層の順は ledger の `PREVENT_LEVELS`（構造 > 型 > lint > テスト > 文書）、各提案は過去の実際の出来事（`evidence_event`）で落ちることを要り、深掘りが要った原因には安い常時信号（`cheap_signal`）を添える。correct の「2 回起きたら類」は外し、同じ原因の過去の回数を `recurrences` に添える。probe には既存の仮説の判定の結果に任意の `prevention` を許し、起動は増えない（[retro の詳細設計](../../plugins/loom/skills/retro/references/design.md#再発を止める提案332)）。形式モデルは `tests/formal/loom-retro/`（`make formal-loom-retro`。変異つき。`make check` と CI に入る）。pstack は v0.15.51（`aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb`）の `skills/correct`・`skills/principle-fix-root-causes`・`skills/show-me-your-work` を一次情報で確かめた。
- pstack：前提を攻める（出典 `skills/principle-attack-the-premise/SKILL.md`）。

### スキル locate

- 移設元：`.agents/skills/coverage-search/` の全体。`search-cli.mjs:63-128`（`writeAtomic`・lock・launcher の写し）は ledger の import に置き換える。写しが写し元と分かれた 2 点（古い lock を busy にする、待ちの上限を環境変数で差し替える。`search-cli.mjs:77-79` の注記）は、ledger の lock の引数にする。
- 判断：責務と契約（`references/map.md`）は変えない。台帳の土台だけを ledger に寄せる。

### スキル issue

- loom-playbook.md で改めた: スキル issue と mode plan は消す（[変わるもの](loom-playbook.md#変わるもの) の 14、P7）。判断の記録の loom-issue.md は廃止が決まり、P7 で消す。今の実装の細部は issue の `references/design.md`。

## 入口と playbook（#341）

決定 8 の方式。テストで示す振る舞いと実装で変えるものは [router の詳細設計](../../plugins/loom/skills/loom/references/design.md#入口と-playbook341) が持つ。

**一次で確かめた事実**（[Claude Code の skills の文書](https://code.claude.com/docs/en/skills)、2026-12-09 に読んだ）。
- `disable-model-invocation: true` は、description を文脈から外す。利用者は `/name` で呼べ、モデルは自分からは呼べない。利用者の発言に `/name` が語として無いままモデルが呼ぶと、Claude Code が呼び出しを止める。subagent への preload も止める。
- `user-invocable: false` は、利用者の `/` の一覧から外すだけで、description は文脈に残り、モデルは呼べる。
- plugin のスキルの公開名は frontmatter の `name` が決め、ディレクトリ名と違ってよい（`my-plugin/skills/review/SKILL.md` に `name: fancy` で `/my-plugin:fancy`）。
- Workflow（`workflows/*.js`）の文書（[workflows](https://code.claude.com/docs/en/workflows)）には、名前つき Workflow をモデルの候補から隠す仕組みが書かれていない。
- 圧縮の後に戻るもの（[context-window](https://code.claude.com/docs/en/context-window) の What survives compaction と、[skills](https://code.claude.com/docs/en/skills) の Skill content lifecycle）：Skill tool で読み込んだ本文は、各スキルの最も新しい呼び出しの先頭の 5,000 tokens まで（全体で 25,000 tokens まで、新しく呼んだものから）付け直される。Read か編集をしたファイルは、最近変更されたものから最大 5 つが読み直され、5,000 tokens を超えるものは中身なしの path だけになる。Bash の結果は表に行が無く、付け直されるとも付け直されないとも書かれていない（文書で確かめられない）。
- [permissions](https://code.claude.com/docs/en/permissions)：file tool の読み取り（Read）が確認なしで通るのは、作業ディレクトリと追加のディレクトリの中だけ。既定の mode（Manual）では、外の Read は確認が要る。auto mode は、外の Read を既定で確認なしに通す（ネットワークの path を除く。[permission-modes](https://code.claude.com/docs/en/permission-modes) の Reads outside the working directories）。`permissions.blockReadsOutsideWorkingDirectories` が真なら、file tool は外の読み取りを拒む（同じ節と Actions no mode auto-approves）。Bash のコマンドは、読み取り専用の組込みの一覧の外は確認が要る。plugin の install 先は作業ディレクトリの外にある。
- skills の文書：`allowed-tools` は、スキルを呼んだ turn の間だけ確認なしに通し、利用者が次の発言を送ると外れる。`${CLAUDE_SKILL_DIR}` は本文と `allowed-tools` の Bash の規則で置き換わる。

| 決めること | 判断 | 理由 |
|---|---|---|
| 改名 | `plugins/loom/skills/loom/SKILL.md` の frontmatter を `name: router` にし、ディレクトリ名 `loom` は変えない | ledger は持ち主をディレクトリ名から導く（INV-2）ので、ディレクトリを変えると `out/loom/`・契約の種類 `LOOM_STATUS` の置き場・テストの `ROUTER`・`.agents/skills/loom` の symlink・相対のリンクが全て動く。公開名を frontmatter で変えることは [リポジトリの運用](../guidelines/repository-operations.md#収録スキル) と `verify_install.py` が認め、前例（`notion-organize-knowledge`・`skill-creator-best-practices`）もある |
| 隠し方 | router を除く 19 のスキルの frontmatter に `disable-model-invocation: true` を置く。`user-invocable` は置かない。Codex でも隠す（利用者の決定、2026-12-09）：同じ 19 のスキルに `agents/openai.yaml` の `policy.allow_implicit_invocation: false` を置く | description を文脈から外すのはこの欄だけ。利用者の `/loom:audit` などの直接の呼び出しは残る。Codex の文書（[build-skills](https://learn.chatgpt.com/docs/build-skills)）は `disable-model-invocation` に触れず、暗黙の呼び出しを止めるのは `agents/openai.yaml` の `policy` で、`$skill` の明示の呼び出しは残る |
| 名前つき Workflow | 9 本の `meta.description` を `'<呼ぶスキル> の波を流す'`、`whenToUse` を `'<呼ぶスキル> から呼ぶ。直接は起動しない'` の 1 文ずつにする。`meta.name` は変えない（利用者の決定、2026-12-09） | Workflow を候補から隠す仕組みは文書に無く、名前で呼ぶのに要るのは `meta.name` と空でない literal の description だけ。`whenToUse` は消さずに 1 文に縮める。Workflow の書き方の正本（[skill-writing-guide](../../plugins/skill-creator/skills/skill-creator-best-practices/references/skill-writing-guide.md#meta-の任意フィールドと-agent-の-opts)）が、args が無いと落ちる script に呼ぶスキルと「直接は起動しない」を求めるため（[router の詳細設計](../../plugins/loom/skills/loom/references/design.md#名前つき-workflow-の-meta)） |
| 兄弟の本文の出し方 | 兄弟のスキルを使う所は全て、ledger の CLI に足す `body <ディレクトリ名>` を Bash の `node` で流し、同じ agent（司令塔）がその出力の手順に従う。CLI は frontmatter を除いた本文を、`[SKILL_DIR]` を兄弟のディレクトリの絶対 path に置き換えて出す。出せなければ推測も Read もせずに止まって報告する | 隠したスキルはモデルから Skill tool で呼べず、router からだけでなく、利用者が `/loom:audit` と打った後の audit → probe も止められるので、audit・design・retro も同じ形にする。Read は install 先が作業ディレクトリの外なので確認が要り、設定で拒まれうる。`node` の CLI は今の流れが段ごとに流している各スキルの CLI と同じ種類の許可で通り、新しい種類の許可を足さない。呼ぶ側ごとにコマンドの path が変わるので、allow rule は呼ぶ側（router・audit・design・retro）のディレクトリを固定した 4 つにし、`*` は末尾の引数にだけ置く。path の区画を `*` にすると、`*` が空白と `..` を含む任意の文字列に当たり、install 先の外のファイルを `node` で流すコマンドにも当たるため（[router の詳細設計](../../plugins/loom/skills/loom/references/design.md#許可)）。出力は Bash の結果に全文が載る 30,000 字までに限る（超えると Read の経路に戻るため）。`[SKILL_DIR]` の置き換えが静的なコードになり、モデルの読み違いが無くなる。置き場を ledger にするのは、ledger が既に `plugins/loom/skills/` の下の置き場を扱うスキルとして INV-3 (b)(c) の外にあり、audit・design・retro の scripts に兄弟の名前を持たせずに済むため。`body` も兄弟の名前の一覧を持たず、引数をディレクトリの実在で照らす |
| playbook | 新しい本文を作らない。router の SKILL.md の索引に、playbook ごとに名前と「いつ使うか」1 行を置き、本文は兄弟の SKILL.md そのもの（`body` で出す） | 兄弟は scripts・Workflow source・台帳の持ち主として `skills/<name>/` に要る。写しを作ると正本が 2 つになる |
| 索引の行 | router と fm-run の内部スキル（fm-run の SKILL.md の内部スキル群）を除く、`plugins/loom/skills/` の全てのディレクトリ（13） | 閉じた規則にして、行の集合をディレクトリの一覧から機械で導けるようにする。内部スキルは fm-run だけが使う |
| 索引を誰が組むか | 行の文は router の SKILL.md に人が書き、行の集合・`body` で出せること・空でないことはテストが照らす | 行の集合は静的に決まるのでテストに置く。「いつ使うか」は判断の文なので生成しない |
| 移行 | `/loom:loom` は消し、別名を置かない。`stateDir` の置き場はディレクトリ名から決まるので変わらない | 後方互換を書かない規約（[最小の成果を同じファイルで育てる](../guidelines/agent-work.md#最小の成果を同じファイルで育てる)） |

**変わらないもの。** loom の CLI の `next` が返す `skill` の値（ディレクトリ名）と mode の並び、Workflow の名前の呼び出し（`Workflow({ name: "loom:<name>-run" })` は Skill tool を通らない）、Workflow の役に渡す `skillDir` と CLI の path、INV-1〜INV-4。INV-1〜INV-4 は `body` を足しても成り立つ（`body` は import でなくファイルの読み取りで、`stateDir` に触れず、ledger は INV-3 (b)(c) の外）。INV-5 は辺の集合を変えず、照らす表の書き方だけを名前の形にする。scripts で変えるのは、ledger の `body` の追加と、司令塔に読ませる止まりの文が `loom:goal`・`loom:test` を名指す 4 か所の文言だけ（[router の詳細設計](../../plugins/loom/skills/loom/references/design.md#実装で変えるもの) の表）。

**退けた案。**
- ディレクトリも `skills/router/` に改名する：上の「改名」の理由。利用者に見える違いは無く、変更だけが増える。
- `user-invocable: false` で隠す：description が文脈に残り、目的を満たさない。
- 両方の欄を立てる：利用者の `/` からも消え、隠す目的に要らない到達の手段を失う。
- 兄弟を Skill tool で呼び続ける：上の一次の事実で止められる。
- 兄弟の SKILL.md を Read で読む（この設計の前の版）：install 先は作業ディレクトリの外で、既定の mode では Read に確認が要り、`blockReadsOutsideWorkingDirectories` が真なら拒まれる（auto mode は既定で確認なしに通すが、この設定では拒まれる）。今の Skill tool の経路は Read の許可を要らないので、許可の前提が今より悪くなる。本文の中の `[SKILL_DIR]` の解き方もモデルの読みに残る。
- loom の CLI に `playbook <name>` を足す、または `next` の返り値に本文を入れる：router の流れには足りるが、audit・design・retro が goal・probe を出すには router の CLI を呼ぶことになり、呼ばれる側が呼ぶ側（router）を知る。`next` に入れると段ごとに返り値が大きくなり、単体の playbook（`next` を経ない）には届かない。
- 各スキルの CLI がそれぞれ兄弟の本文を出す：audit・design・retro の scripts が兄弟の名前を持ち、INV-3 (b) に反する。同じ処理の写しも増える。
- router の frontmatter の `allowed-tools` に `${CLAUDE_SKILL_DIR}` の Bash の規則を置く：許可は呼んだ turn の間だけで、needs_input の回答を送った後の turn には残らない。loom の流れは turn をまたぐので、構造の許可にならない。本文の書き方が `${CLAUDE_SKILL_DIR}` に分かれ、Codex に無い。今の loom の CLI の呼び出しも `allowed-tools` を使っておらず、#341 は許可の種類を変えないので、要らない。
- 兄弟ごとに subagent を起動して本文を読ませる（今の fm-run の経路 2 の形）：起動数が段ごとに増え、needs_input の中継が司令塔と subagent の間で 2 段になる。今の Skill tool の呼び出しも同じ agent に本文を載せる。
- `${CLAUDE_SKILL_DIR}` で path を書く：Claude Code がスキルとして読み込んだ本文でだけ置き換え、Codex にも無い。このリポジトリの書き方は `[SKILL_DIR]`。
- router の `playbooks/*.md` に本文を置く（pstack の形）：兄弟の SKILL.md の写しか包みになり、router → playbook → 兄弟の SKILL.md と参照が 2 段になる（[best-practices](../../plugins/skill-creator/skills/skill-creator-best-practices/references/best-practices.md) の参照の深さ）。
- 兄弟の frontmatter に「いつ使うか」の欄を足し、scripts で索引を生成して SKILL.md に書き込む：生成の段と、生成した文と欄の 2 つの置き場が増える。静的なのは行の集合だけで、テストで足りる。
- 索引を loom の CLI のコマンドで出す：司令塔は依頼を振り分ける前に索引が要るので毎回 1 手増え、並びを持つ CLI に別の責務が混ざる。
- `/loom:loom` を別名として残す：後方互換を書かない規約。残せば description も 1 つ残る。

## 結合の禁止と不変条件

スキルどうしは、ledger の公開 API・契約ファイル・ledger の CLI の `body` で兄弟の本文を出して従うこと（#341 の前はスキル呼び出し）の 3 つだけでつなぐ。これを注意書きでなく、静的な検査とテストで照らせる不変条件にする（[設計・実装・レビューを進める](../guidelines/agent-work.md#設計実装レビューを進める) の、検査可能な不変条件を選ぶ規則）。

| 不変条件 | 中身 | 照らし方 |
|---|---|---|
| INV-1 import | loom のスキルの scripts が import してよいのは、node の組込み、自分のスキルの中のファイル、`../../ledger/scripts/` の公開 API のファイルだけ | 全てのスキルの scripts の import 指定子を静的に列挙し、許した集合の外を違反として file:line で返す |
| INV-2 台帳の持ち主 | 台帳と契約ファイルを書く ledger の API は、持ち主を呼んだ scripts の `import.meta.url` から導き、スキルの名前を引数に取らない。scripts は ledger を通さずに `stateDir` の中のファイルを開かない | 静的な検査：ledger の書き込みの API の呼び出しが引数に `import.meta.url` をそのまま渡していること、ledger の外の scripts の `node:fs` の呼び出しに `stateDir` から作った path が渡らないこと。テスト：fixture の run で、各スキルが書いたファイルが自分の台帳の置き場と自分の `out/<skill>/` の中だけであること |
| INV-3 呼ぶ側の名前 | 呼ぶ側を示す値が呼ばれる側に入る経路を作らない。(a) ledger の API の引数と契約ファイルのスキーマに、呼ぶ側か生成したスキルを示す欄を置かない。(b) スキルが他のスキルを指すのは、ledger が export する契約の種類の定数を、ledger の読み出しの API の種類の引数に渡すときだけにする。(c) CLI の引数か契約ファイルから来た値を、兄弟のスキル名（ディレクトリ名と `loom:<name>`）の文字列か契約の種類の定数と比べない | (a) ledger のスキーマのテスト。(b) 静的な検査：契約の種類の定数の、読み出しの API の引数の外での使用を違反にする。(c) 静的な検査：CLI の引数の解析と、台帳か契約ファイルの読み出しが返した値を出どころとし、それと比べる式の相手が兄弟のスキル名か種類の定数なら違反にする。ledger は種類と置き場の対応を持つ登録簿なので (b)(c) の外にし（`body` も同じ。引数は名前の一覧と比べず、ディレクトリの実在で照らす）、代わりに ledger が持ち主を `import.meta.url` からしか導かないこと（INV-2）で縛る |
| INV-4 契約 | スキルどうしのデータは `out/<skill>/` の契約ファイルだけで渡し、読む側は ledger のスキーマで照らして、合わなければ拒む。判断ログ（`log.tsv`）は人が読む写しで契約ファイルでなく、スキルが読む司令塔の判断は、各スキルの status の出来事に載ったものだけ | ledger のテスト：スキーマに合わない契約ファイルを読む API が拒むこと、契約ファイルの読み出しの API が `log.tsv` を返さないこと。静的な検査：ledger の外の scripts での `readLog` の参照を違反にする（テストのファイル `*.test.mjs` は fixture の確認のために除く）。S12 から、design の外の scripts での design 自身の置き場 `design/docs` の参照も違反にする（契約でない設計書を読む経路を断つ。規則の正本は ledger の [references/api.md の「INV-4 契約」](../../plugins/loom/skills/ledger/references/api.md#inv-4-契約)） |
| INV-5 依存の向き | 兄弟の本文を出して従う向き（#341 の前はスキル呼び出しの向き）は loom → {goal・design・test・implement・verify・audit・retro・issue}（issue は P7 で外す。loom-playbook.md の [変わるもの](loom-playbook.md#変わるもの) の 14。retro は P8 で外す。loom-playbook.md で改めた: loom は retro を呼ばず、retro は router の単体の索引から辿る。[retro](loom-playbook.md#retro)）、audit・retro → probe、audit・design → goal、全てのスキルの scripts → ledger（import）、兄弟の本文を出す SKILL.md（router・audit・design・retro）→ ledger の CLI の `body`（Bash の実行。ledger の本文は出さない）。逆向きと循環を作らない。router の playbook の索引（router → 各 playbook）はこの向きと別の関係で、どの兄弟も router を読まないので循環を作らない | 各 SKILL.md の「呼ぶ」の表の名前から呼び出しのグラフを作り、上の向きの集合との包含と非循環を照らす。`body` の行は「呼ぶ」の節を持つ SKILL.md だけにあり、形が allow rule に当たることを照らす（[入口と playbook](#入口と-playbook341) のテストの C）。索引は [入口と playbook](#入口と-playbook341) のテストが別に照らす |

INV-3 で loom を外すのは、並びの表で下のスキルの名前を持つのが loom の責務だから。loom は呼ぶ側で、呼ばれる側が呼ぶ側を知らない、という禁止に当たらない。

**検査が既知の結合を拾うこと（完了の条件）。** INV-1 は scripts の全てのファイル（テストと fixture を含む）に当てる。これは loom で足す規則で、[リポジトリの運用](../guidelines/repository-operations.md#plugin-間でスキルは共有できない) が同じ plugin の兄弟に認める相対 path の import の例外を、loom のスキルについては ledger の公開の API だけに狭める（テストと fixture も同じ。今の coverage-build のテストは兄弟の scripts を import していて、それを結合の経路として断つため）。兄弟のスキルのファイルを読むテストは、配布物に入らないリポジトリ直下の `tests/` に置く。検査を作った段で、今の coverage-* の 3 つを、それぞれ loom の兄弟のスキルとみなし（ledger は無いものとして）当てる。違反として出るのは次の全てで、これより少なければ検査が弱い。過去の実際の結合で落ちることを示してから使う（出典 `skills/correct/SKILL.md` の Fix and prove）。次の一覧は `grep -n "coverage-audit/"` と `grep -n "coverage-build"` で数えた。
- INV-1（`.agents/skills/coverage-build/scripts/` の中）：`build-cli.mjs:14-17`・`:18`、`build-core.mjs:6`・`:20`、`board-fixture.mjs:51`・`:52`、`waves.test.mjs:396`・`:422`・`:438`・`:460`・`:470`（動的な import）、`waves-review.test.mjs:12`・`:13`、`waves-audit.test.mjs:10`。`build-cli.mjs:249-300` の書き換えは、`:14-17` で import した `auditLoad`・`auditSave`・`auditWithLock` を通るので、この違反に含まれる。
- INV-3 (c)：`.agents/skills/coverage-audit/scripts/ledger-cli.mjs:241`・`:614`・`:618`・`:813`。(a)：同 `ledger-cli.mjs` の `--goal-checked` の引数と、台帳の `goal.checked_by` の欄。
- 誤って拾わないこと：loom の名前は普通の語なので、同じ検査を loom の名前の fixture（audit の意図の種類 `goal`、段のラベル `design`、`node:test` の `test`、`gh issue` の `issue` を文字列で使う scripts）に当て、違反が 0 件であることも確かめる。

**退けた案。**
- 兄弟のスキルの公開 API（`scripts/api.mjs`）の import を許す（audit が probe の関数を直に呼ぶ形）：API の境界が増えるたびに export の範囲がまた呼ぶ側の都合で広がる（今の `closeCall` などの export と同じ形）。ledger の 1 つに限れば、照らす集合も 1 つで済む。
- 台帳の API にスキル名の引数を持たせる：scripts が兄弟の名前を渡せば、他のスキルの台帳を開けてしまい、INV-2 が型でなく善意で守られる。
- 禁止を SKILL.md と規約の文で書く：読まれない経路で再発する。今の結合はどちらも、規約（台帳の方式の「仕組みは呼ぶ側を参照しない」）があるのにできた。

下の層で決めるもの：静的な検査の実装（import の解析の方法、文字列リテラルの抽出）、許す import の集合の書き方、fixture の範囲。

## 台帳の置き場と契約ファイル

**置き場。** loom が 1 つの流れに 1 つの `stateDir`（作業ツリーの外）を作り、全てのスキルに同じ `stateDir` を渡す。スキルを単独で呼ぶときは、利用者が `stateDir` を渡す。

| path | 中身 | 書く | 読む |
|---|---|---|---|
| `<stateDir>/<skill>/` | そのスキルの台帳（ledger の形）と写し（`snap/`） | そのスキルの scripts（ledger の API 越し） | そのスキルの scripts と役（`query` 越し） |
| `<stateDir>/out/<skill>/` | そのスキルの契約ファイル | そのスキルの scripts（ledger の API 越し） | 全てのスキル（ledger の読み出し越し） |
| `<stateDir>/log.tsv` | 判断ログ | ledger の API | 人（スキルの scripts は読まない。ledger の外での `readLog` の参照を [INV-4](#結合の禁止と不変条件) の静的な検査で違反にする） |

**契約ファイル。** 今の coverage-audit の `status-<段>.json` と `phase.json` の形（台帳の方式の [既存のスキルへの組み込み](coverage-ledger-method.md#既存のスキルへの組み込み)）を、全てのスキルに広げる。各スキルは止まるたびに `out/<skill>/status.json`（audit は段ごと）を書き、中身は `status` の出力と同じにする。共通の欄（停止の種類と理由・出来事・起動の記録と token・見ていないもの）のスキーマは ledger が持ち、スキル固有の欄のスキーマもそのスキルの名前で ledger に登録する。スキーマを ledger に置くのは、読む側が書く側のコードを import せずに形を照らせるようにするため（INV-1・INV-4）。

**呼び出しの会計。** 起動数の上限は、loom が流れ全体の残りを各スキルの呼び出しに入力で渡し、各スキルの status の起動の記録を足して数える。今の build の `max_agents_total` が build と検査の役を合わせて数えるのと同じ意味を、台帳をまたがずに保つ。

**退けた案。**
- 1 つの台帳ファイルを全てのスキルで共有する：どのスキルも全ての欄を書けるので、所有の検査が欄の単位の規約になる。今の build が audit の台帳を書き換えたのと同じ経路が残る。
- 契約ファイルのスキーマを書く側のスキルに置く：読む側が書く側の scripts を import することになり、INV-1 に反する。

下の層で決めるもの：契約ファイルのスキーマ、`out/` の中のファイル名、status を消す時期（今の audit は呼び出しを開くときに消す）。

## Workflow source の写し

**1 回の Workflow は 1 つのスキルの波だけを流す。** 今の build は、書く役と検査の役を同じ Workflow の波に並べ、検査の役の `claim` を build の CLI が受けて audit の台帳に渡していた（`build-cli.mjs:858-898`）。これが台帳の書き換えと手引きの写しの元なので、loom ではスキルごとに Workflow source を持ち、呼び出しを分ける。段をつなぐのは loom の `next` で、呼び出しの往復が段の数だけ増えるが、起動する agent の数は変わらない（[起動数への影響](#起動数への影響)）。

**写しを残す区間と正本。** Workflow source は import できないので、複数のスキルの source に要る文は写すしかない。写しの正本を ledger に置き、一致をテストで照らす。今の `tests/coverage-build-audit-guides.test.mjs`（区間の印で切って文字列の一致を照らす）の方式を、全てのスキルの source に一般化する。

| 区間 | 正本 | 写しを持つ source |
|---|---|---|
| `<wave-loop>`（波のループ。今の差の `rowsOk` は引数にする） | ledger | 役を持つ全てのスキル |
| `<ledger-checks>`（`canon`・`norm`・`quoteProblem`・層の一覧など、共有の照合の値と関数） | ledger | それを使うスキル |

今の `<audit-guides>`（検査の役の手引き）と `<goalmap>`（目標の照合）の写しは、それぞれ audit と goal の 1 か所だけになり、写しが消える。各スキルの CLI が自分の source の `// <checks>` 区間を `new Function` で読み込む今の形（`build-core.mjs:9-11`）は保つ。

**役とモデルの表。** 役はどれも 1 つのスキルに属すので、`roles.json` をスキルごとに 1 つ持てば、役ごとの値は 1 か所になる。

**退けた案。**
- 全てのスキルの波を 1 つの Workflow source に並べる：1 つの CLI が他のスキルの役の `claim` を受けて渡すことになり、今の結合に戻る。
- 写しをやめ、共有の区間を runner が実行の前に差し込む：native の Workflow は source をそのまま流し、差し込む段が無い（台帳の方式の [置き場と依存の向き](coverage-ledger-method.md#置き場と依存の向き) の Workflow source の扱い）。

下の層で決めるもの：区間の印の名前、一致のテストの置き場（複数のスキルのファイルを読むので、[INV-1 のテストの規則](#結合の禁止と不変条件) により、配布物に入らないリポジトリ直下の `tests/`）。

## 差し戻しの流れ

loom-playbook.md で改めた。差し戻しの規則と反復の上限は [差し戻し](loom-playbook.md#差し戻し) と [利用者へ返すとき](loom-playbook.md#利用者へ返すとき) が持つ。

audit のどの停止を先へ進めるか（検証不能だけの停止を含む）は [loom の詳細設計](../../plugins/loom/skills/loom/references/design.md) の `isAuditDone` が持つ。検査の後に対象が変わったら呼び直すことと、同じ段の検査の枠を途中で差し替えないことは、loom-playbook の P2 で段の driver が持つ。指摘の箇所だけを直す経路を置かないことは、[共通の段](loom-playbook.md#共通の段) の回し直しに引き継ぐ。

## 実験で決まる問い（#330）

止まったスキルの問いを、「動かして決まるもの」と「それ以外」に分ける。前者は利用者に聞かず、動かして確かめた答えで止まったスキルを呼び直す。人を待たず、戻せる判断は自分で決めて進み、後で見せる（決定 7。pstack の `principle-never-block-on-the-human` と `prototype` の playbook）。目標・方針の層の問いは、動かして決まるかに関わらず常に返す（台帳の方式の [層と差し戻し](coverage-ledger-method.md#層と差し戻し)）。

loom-playbook.md で改めた: この節で利用者へ返すとした `value`・`undecided` の問いは、自律判断で決めて進む（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。実験で決める手順はそのまま使う。下は #330 で実装した形の記録で、#438 までこの形で動く。

### goal の事実の確認

goal が `needs_input` で返す問いは次の 3 種で、どれも実験で決まらない（`goal-cli.mjs` の `criteriaQuestion`・`unmetQuestions`・`attempts:goal`）。

| 問い | 何を聞くか | 実験で決まらない理由 |
|---|---|---|
| `criteria`（受け入れ基準の欠け・食い違い） | 利用者が達成したいことの確認 | 基準は利用者のもの。「目標には利用者の達成したいことだけを書く」（goal の [目標に書くことの規則](../../plugins/loom/skills/goal/references/design.md#目標に書くことの規則の置き場)）に従い、動かした結果は目標に入らない |
| `O<n>`（依頼の未解決の結果） | 依頼のどの結果を取るか | 依頼の解釈で、方針の層 |
| `attempts:goal`（照合の試行上限） | 補足を求める運用の問い | 動かす対象が無い |

実験で決まる問いは goal からは出ない。goal は問いに種類を持たず、experiment の対象にならない（goal に変更は無い。goal の `needs_input` がそのまま通ることを loom のテストで示す）。実験で決まる問いが出るのは方式設計の判断（`design` の arch の `questions`）だけで、「どちらの方式が動くか・速いか・互換か」のように、動かして観測できる事実に基づくもの。

### 種類の閉集合と、誰が付けるか

方式設計の問いは、種類 `kind` を必ず持つ閉集合 `value` か `experiment`（`design-run.js` の ARCH_SCHEMA と `checkArch`）。付けるのは方式設計の役（問いを出す役）。種類の意味は design の [実験で決まる問い（#330）](../../plugins/loom/skills/design/references/design.md#実験で決まる問い330)。

- `value`: 価値判断。理由 `why_value_judgment` を持つ。利用者に返す。
- `experiment`: 動かして観測すれば選択肢の 1 つに決まる。観測 `observation`（何をどう動かして何を見るか）、選択肢ごとの予想される観測 `outcomes`（`options` と過不足なく 1 対 1）、動かして決まる理由 `why_by_run` を持つ。`why_value_judgment` は持たない。

`outcomes` は付ける役が事前に登録する。実行役は観測を報告して選択肢を選ぶだけで、選択肢を作らない。答えは常に登録済みの選択肢の 1 つで、価値の判断を実行役に渡さない。

### 目標・方針の層の問いを実験に回さない

付ける役だけに頼らず、別の経路で 2 重に塞ぐ。

1. 機械で塞ぐ範囲（静的）。種類ごとに持つ欄が閉じている（`value` は `why_value_judgment` だけ、`experiment` は `observation`・`outcomes`・`why_by_run` だけ）。`outcomes` の選択肢が `options` と一致しない、観測が空、種類が閉集合の外のどれかを、`checkArch` が落とす。goal の問い、`rounds:`・`attempts:`・`cycles#` の id、retro の human 項目は種類を持たず、実験の対象にならない（種類を持つのは design の `questions` から台帳に入る項目だけ）。
2. 付ける役とは別の役の確認。verify の実行役は、まず「動かして決まる問いか」を判断し、動かせない・観測が登録済みの結果のどれにも当たらない・結果が分かれて決まらないときは `undecided` を返す。`undecided` の問いは利用者に返す（`needs_input` のまま）。付ける役と実行役は別の起動で、同じ誤りを同じ入力から繰り返しにくい。

機械が覆えないもの: 答え済みの問いの出し直しは文面の一致だけで落とすので、言い換えられると通る。verify の結果が答えにできない（登録外の選択肢・証拠が無い）ときは、design の `experiment` が拒まず `undecided` と同じに扱って利用者へ返す（全体を拒むと loom が同じ結果で呼び直し続ける）。動かして決まる体裁で価値判断を書いた問いは、種類と登録済みの結果が整っていれば通る。実行役が整った観測を返すと、そのまま答えになる。この残りは、答えが判断ログと報告に残ること、利用者が CLI で入れ直せること（後述）、分類の安定の測定（[未確認の前提](#未確認の前提)）で受ける。

### 流れと責務

loom は兄弟の台帳へ書かない（INV-1）。受け渡しは、兄弟の契約ファイルを経由して、司令塔が各スキルの CLI を流す。

1. design が `needs_input` で止まる。design の status の `experiments`（まだ答えも `undecided` も無い `experiment` の問い）に項目がある。
2. loom の `decide`（4 の子の停止の分岐）が `call` の行動（`skill: verify`・`mode: experiment`）を返す。司令塔は verify の `experiment` モード（init か `experiment`）で呼び、`next` から流す。実行役は 1 体で、その停止で出ている `experiment` の問いを全て束ねて扱う。
3. verify が `out/verify/experiments.json` を書く（問いごとに `decided`・`undecided`）。
4. loom の `decide` が `call` の行動（`skill: design`・`mode: experiment`）を返す。司令塔は design の CLI の `experiment --state <stateDir>` を流す。design は登録された verify の契約（`out/verify/experiments.json`）を読み、結果を照らして、`decided` は台帳の答え（`by: 'experiment'`、根拠つき）にし、`undecided` は利用者への問いのまま残す。その後に design を `next` で呼び直す（呼び直しは、答えがある問いだけが対象）。
5. `experiments` が空になるまで繰り返す。残る問い（`value`・`undecided`）は今まで通り `needs_input` で返す。

結果の `id` は `<問い>#<周>` で、方式設計をやり直すと周が変わり、前の周の答えは新しい周の問いに付かない。

### 答えの置き場と報告

実験の答えの正本は design の台帳 1 つ。`answers` の項に `{ target, kind: 'answer', text, by: 'experiment', observed, evidence }` を持ち、design の status の `experiment_answers`（`{ id, question, answer, observed, evidence }`）に出す。loom は台帳を持たず、design の status から `experiments` を作って loom の status と報告に出す（#334 は loom の status の `experiments` を機械的に読む）。利用者が入れ直した答えは `by` を持たない通常の答えになり、`experiment_answers` から消える。

判断ログは design の CLI が書く。種類は既存の `answer` で、本文の先頭を `experiment <問いの id> → <答え>（根拠: <path>）` にする。判断ログは 200 字で切るので、答えと根拠の path を先頭に置き、長い問いと観測を後ろへ回す（根拠の path は切らない。80 字に収まる数だけ並べ、残りは「ほか N 件」にする。最初の 1 件は 80 字を超えても全部書く）。入れ直しは、本文に「入れ直し」と前の答えを書いた `answer`。完了の報告は loom の `notes` に「実験で決めた問い」を 1 行ずつ載せる。止まったときの報告にも `experiments` の項は載る。

### 利用者が答えを直す手順

実験の答えが違うと思ったら、止まったスキルの CLI に入れ直す。

`node <design>/design-cli.mjs answer --state <stateDir> --id <問いの id> --text <答え> --replace true`

`--replace` は答え済みの問いの答えを上書きし、方式設計を差し戻す（答えをもとに作った方式設計が古いため）。差し戻しは周を進めるので、新しい周の問いに古い答えが付くことは無い。`--replace` が無ければ従来どおり答え済みの id は拒む。

### プロトタイプの置き場

実行役が作るプロトタイプ・測定は `stateDir/verify/experiment/<問いの id>/` に置く（実装は問いの id の英数字・`_`・`.`・`-` 以外を `_` に置き換える。`Q2#1` は `Q2_1`。実行役には解決済みのパスが入力の `experiment_dir` で渡るので、役は自分で組み立てない）。repo は変えない。これは役への指示（`inputs.experiment_dir` に置く・`cleanup_done` の申告）で、機械は強制しない。`cmdSubmit` の `outsideChanges` は設計が持つファイル（`all_owned`）の中身の変化だけを見るので、実験は設計の前に走り（設計の契約が無く監視する対象が空）、repo の新規ファイルも見つけない。repo を汚した実験は検出できず、限界として残す（実験の前後の repo の差分を取る検査は足さない。役が repo の外で動かす前提）。

### 形式検査

問い・実験・呼び直し・`needs_input` の遷移は TLA+ と TLC で確かめる（`tests/formal/loom-experiment/`、`make formal-loom-experiment`。変異つき。`make check` と CI に入る）。モデルが写すのは、問いの札と状態、verify の結果（結果が無い・decided・undecided）、結果が周をまたいで契約に残ること（前の周の結果は飛ばす）、答えにできない結果は拒まず利用者へ返すこと、verify が止まっているときはその停止を先に返すこと、`--replace` による差し戻し（周が進み、前の周の答えの無い問いが閉じて新しい周が出し直す。答え済みの問いの出し直しは受けない）、goal の停止の優先。不変条件は、価値の問いと目標の問いに実験の答えが付かない、`undecided` と答えにできない結果は答えにならず `needs_input` に行く、実験の答えは必ず判断ログと報告に出る、答えが付く前に呼び直さない、入れ直しの後に古い問いと古い報告が残らない。時相の性質として、公平な動作のもとで、答えの無い問いと goal の停止が残る間も呼び直しは進み、最後は利用者の答えか実験の答えで complete に届く（活性。前の周の結果を全体の拒否にすると呼び直しが循環する旧版の欠陥を、変異 `stalereject` が `Live` で落とす）。確かめない範囲は、札の真偽、結果の中身、文面の一致の判定（`checkArch`）、repo を汚さないこと。

## 方式設計の対案と不確かな単位を先に（#331）

方式設計が 1 案しか出さないと、最初に思いついた形に固まり、選ばなかった形と理由が残らない。implement の順は依存だけで決まるので、失敗しやすい単位が後に回り、上限や進みの無い停止に当たった時に、確かめたいものが未着手で残る。役を増やさず、方式設計の役が出す欄を増やし、静的な照合と implement の並びで受ける。

**出典（一次）。** `cursor/plugins` の `harness/pstack/claude-code/` の plugin.json の版は 0.15.51。本文は取得時の既定ブランチの先頭（`86f7cde`）の `pstack/skills/` から読んだ。
- `architect`：書く前に変更が触るシステムを辿り、異なる 2 つの形（型・署名・モジュールの境界）を描き、各状態の持ち主が 1 つ・各作業のやり方が 1 つ・呼び出し側が知るべきことが最も少ない形を選ぶ。大きく争われる設計は arena に回す。
- `principle-exhaust-the-design-space`：本文は description の 1 文（前例の無い UI の相互作用や構造の判断で、2〜3 の競合する試作を並べて比べる）と、体験が感覚で決まる製品の判断にも当てはまる、という 1 文だけ。
- `figure-it-out` の Phase B：単独で着地できる単位に分け、最も不確かな未知から並べる。足場と検証は機能より先に置く。依存の順との関係は書かれていない。

### 方式設計で決めた 3 点

| 点 | 決定 | 理由 |
|---|---|---|
| 対案を求める範囲 | 単位が 2 つ以上のとき必須。単位が 1 つなら 0 件（分割が無い） | 「境界をまたぐ」を `contracts` の有無で決めると、同じ役が約束を書かないことで対案を避けられる。単位の数は提出だけから静的に決まり、役が操作できない。単位が 2 つで互いに境界が無い設計にも対案を求める費用は、同じ役が数行足すだけ |
| 却下の理由の形 | 選ばなかった案が負けた基準を閉集合 `state_owner`・`ways`・`caller_knows`（architect の 3 基準）から 1 つ以上選び、理由の文を添える | 「選んだ案の方がよい」だけの理由を静的に拒むため。基準の名前を持たない理由は、何に負けたかが読めない |
| exhaust-the-design-space の試作 | 採らない（「loom の判断」の表の「試作は作らない」の行を維持） | 方式設計は実行しない段で、実行は verify に置く。案ごとの試作と並走は起動を増やす。取り込むのは「競合する案を並べて比べる」ことだけで、同じ役が文書で 2 案を描く形に縮める |

### 対案（alternatives）

方式設計の役の返り値に `alternatives: { options, chosen, lost_on, rejected_reason }` を足す。`options` は単位が 2 つ以上のとき 2 件（`id`: `A`・`B`、`summary`、`units`、`split`、`state_owner`、`ways`、`caller_knows`）、1 つ以下のとき 0 件。`checkArch`（`design-run.js` の `<checks>`）が次を落とす。

- 単位が 2 つ以上で 2 案が無い、1 つ以下で案がある。id の重複・閉集合の外。`chosen` が案の id でない。
- 案の欄が空。2 案の `split`（単位の切り方の文）か `summary` が正規化して同じ。
- 選んだ案の `units` が、提出した単位の id の集合と一致しない（選んだ案を実際の設計に結ぶ。却下の案の `units` は比べる名前で、実在の id でなくてよい）。
- `lost_on` が空・重複・閉集合の外、`rejected_reason` が空。

選んだ案と却下の案と理由は、`_architecture.md` の「方式の対案」の表に描く（設計書に残す）。契約（`design.json`）には載せない（下流は読まないため）。

### 不確かさと並び

各単位に `uncertainty`（`high`・`medium`・`low`）を役が付け、`high`・`medium` には不確かな点 `uncertain_about`（何が分からないか）を必須にする。`low` は空でよい。閉集合は ledger の `UNCERTAINTY`（高い方から並べた配列）が正本で、`checkArch` へは design の core（`submitArch`）が ctx に渡し、役には CLI が query の `uncertainty_levels` で意味とともに渡す（goal の `CRITERION_KINDS` と同じ形）。

順序は implement の scripts が決める（役は順序を持たない）。`implOrder(units)`（`implement-core.mjs`）は、まだ実装していない単位の集合 P について、次を繰り返して並べる。
1. P の単位 u の優先度 `eff(u)` は、u と、P の中で u に推移的に依存する単位の `uncertainty` の最も高い段。
2. 依存先が全て実装済み（P の外）か、既に並べた単位だけの単位（準備ができた単位）のうち、`eff` が高く、次に自分の `uncertainty` が高く、次に id の自然順が早いものを 1 つ取る。

不確かな単位の前提（依存先）を引き上げる（`eff`）のは、「不確かな単位を早く着手する」ために、その前提を後に回さないため。自分の段だけで比べると、不確かな単位の低い前提が、無関係の中程度の単位の後ろに回り、不確かな単位に届くのが遅れる。引き上げても依存の順は破らない。束の分け方（`packUnitsTo`）は id の自然順で詰めた従来のままで、`uncertainty` で束の数・implement の行数は変わらない（並びで詰め方を変えると上限に当たるとき束が増えうるため）。並びが効くのは、束どうしの順と 1 回の呼び出しの行の上限で切られる束の選び（`buildWave` の `n`）、束の中で 1 体が単位を取る順（`claim`。準備ができた単位を並びの順に渡す）の 2 つ。同じ claim に入る単位の間では、不確かな単位の前提である単位が id の自然順で後でも先になる。限界: 準備ができた単位は 1 回の claim でまとめて渡すので、前提を持つ不確かな単位は、同じ claim の単位が全て提出された後の claim まで渡らない（波の粒度。束が 1 つのとき、効くのは前提どうしの順と、不確かな単位に届く前に済ませる前提の選び方まで）。worker には tasks を配列の順に処理させる（`implement-run.js` の手順 2）。`unitList`（status など）と status の問いは id 順のまま。

`uncertainty` は `unitFields` と `design_hash`・契約の `version` に入れない（`landings` と同じ理由）。付け替えだけでテストと実装を古いと判じさせない。契約（`DESIGN_SCHEMA`）の単位の欄としては持ち、implement は `next` のたびに同期する。

### 限界

- 2 案が本当に異なるか、不確かさの段が妥当かは機械で判定できない。同じ案を言い換えると文面の照合を通る。札と並びの効果の安定は [未確認の前提](#未確認の前提) に置く。
- 全ての単位に同じ段を付けると並びは依存順と id 順に退化する（害は無い）。
- 並びは優先度で、先に失敗させる保証ではない。上限で止まったとき、確かめたい単位が先に試されている確率が上がるだけ。

### 形式検査

並びの規則と、対案の関門（単位が 2 つ以上で対案が無い提出を受けない）は、TLA+ と TLC で確かめる（`tests/formal/loom-order/`、`make formal-loom-order`。変異つき。`make check` と CI に入る）。不変条件は 3 つ（`GateOK`: 受理した方式設計は対案の関門を満たす、`DepsOK`: 依存より先に着手しない、`GreedyOK`: 準備ができた単位の中で `eff`・自分の段・id 順が最良のものを取る）と、行き止まりが無いこと（TLC の deadlock 検査）。確かめない範囲は、案の中身と札の真偽、束・並列・波（純関数の `implOrder` の外）。

## 起動数への影響

起動の数え方と原則は、台帳の方式の [モデルと費用](coverage-ledger-method.md#モデルと費用) の起動の原則を使う。小さい対象で、今と比べて変わるのは次の所だけ。

| 流れ | 今 | loom | 差の理由 |
|---|---|---|---|
| create・update | build の照合役 1 体 ＋ 設計・テスト・実装の役 ＋ 検査（段ごとに多くて 6 体）＋ 振り返り 3 体（振り返るごと） | goal 1 体 ＋ 同じ ＋ 同じ ＋ probe 3 体 ＋ verify の実行役 2 体 | ＋2 体。通しの実行（実装の後）と、振る舞いの指摘の再現（実装の検査の後）に 1 体ずつ。照合役が goal に、振り返りの 3 役が probe に移るのは差にならない（loom-playbook.md で改めた: retro は run の中で呼ばないので probe 3 体は数えない。振り返りが要れば利用者が retro を呼び、probe の 3 体が足される。[retro](loom-playbook.md#retro)） |
| review | build の review は照合役 1 体 ＋ 検査 6 体 ＋ 振り返り 3 体 | goal 1 体 ＋ audit 6 体 ＋ verify の実行役 1 体（振る舞いの指摘があるときだけ）＋ probe 3 体 | 振る舞いの指摘があれば ＋1 体（loom-playbook.md で改めた: retro は run の中で呼ばないので probe 3 体は数えない。振り返りが要れば利用者が retro を呼び、probe の 3 体が足される。[retro](loom-playbook.md#retro)） |
| 検査だけ | coverage-audit を単独で呼ぶと、計画役が照合を兼ねて 6 体 ＋ 振り返り 1 体 | goal 1 体 ＋ audit 6 体 | 合計は同じ。照合が計画役から goal の 1 体へ分かれ、振り返りが外れる。振り返りが要れば retro を呼び、probe の 3 体が足される |

verify の実行役は、独立のための分割でなく、生成物を実行して示すために足す（決定 4 で取り込む pstack の、通しの実行と、実行で示した指摘だけを数えること。[スキル verify](#スキル-verify)）。分けるのは独立と分離のためだけ、という原則（台帳の方式の決定 16）に照らすと、照合を計画役から goal の 1 体に分けるのも独立のための分割ではない。それでも分けるのは、目標を流れに 1 回だけ固定して複数の検査と設計で使うためで、振り返りの無い単独の検査どうしで比べると 1 体分の前置きの費用が増える代わりに、照合が検査ごとに重なることを無くす（[スキル goal](#スキル-goal)）。振り返りを 1 体の読み（R1〜R4）から probe の 3 体に替えるのは、振り返りを 1 つの仕組みにするためで、単独の検査では呼ばない限り起動しない。

どの流れでも、audit の 6 体のうち判定役と確認役の 2 体は probe の exam と judge の 2 体に替わるだけで数は変わらない。名寄せの意図がある検査だけ、名寄せの束を先に流す probe の呼び出しが 1 回増え、exam が 1 体増える（名寄せの判定は確かめる要否が不要なので judge は起動しない。[スキル probe](#スキル-probe)）。

[pstack から取り込む知見](#pstack-から取り込む知見) の各行は、上の数に次の増分を足す。増えるのは設計の前の実行（再現と基準値の吟味）と、design が止まったときの実験の実行（#330）だけで、他は既にある役か scripts が受け持つ。

| 知見 | 増分 | 何に比例するか | 根拠 |
|---|---|---|---|
| 設計の前の実行（症状を起こして示す、数値の基準値の吟味） | ＋1 体 | 流れに 1 回（update で、goal に再現か数値の基準があるときだけ） | 設計の前の verify の実行役。両方の基準があっても、基準が複数でも 1 体が束で扱う。数値の基準だけのときも ＋1 体。再現の合否は verify の scripts が再現のテストを修正の前後に流して決め、変更後の数値の吟味は既にある通しの実行役が兼ねる |
| 基準の種類 | 0 | — | 既にある goal の照合役が種類を付け、種類と書かれた欄の食い違い（必須項目の欠けを含む）は goal の scripts が needs_input で返し、契約を書かない |
| 実装の前のテストの実行 | 0 | — | verify の scripts が固定した argv で流す。呼び出しは 1 回増えるが役は起動しない |
| テストの検出力 | 0 | — | 変異の実行は verify の scripts。落ちた理由の判定と変異の選び方は、既にある実装の後の通しの実行役が兼ねる |
| 数値の測定と統計 | 0 | — | 両側の測定は固定した argv で scripts が流す。基準値の吟味は上の設計の前の実行役、変更後の吟味は既にある通しの実行役 |
| 実験で決まる問い（#330） | ＋1 体 | design が止まるたびに、`experiment` の問いがあるときだけ | verify の実行役が、その停止の `experiment` の問いを全て束ねて 1 体で動かす。`value` の問いだけの停止では 0 体。方式設計をやり直して新しい `experiment` の問いが出れば、その停止で再び ＋1 体 |
| 振る舞いの固定、再現のテスト | 0 | — | 既にある test の役が同じ波で書き、流して記録するのは verify の scripts。振る舞いの固定（#327）は、実装の後に固定のファイルを 1 つずつ流す `1 + \|pins\|` 回の実行が verify の scripts に増えるが、役は起動しない（[test の詳細設計](../../plugins/loom/skills/test/references/design.md#振る舞いの固定327)） |
| 設計の対案、不確かな単位を先に（#331） | 0 | — | 既にある方式設計の役が 2 案と不確かさを書き、並びは implement の scripts。arch の波は architect の行のまま、implement の行数は `uncertainty` で変わらない（`design/scripts/alternatives.test.mjs`・`implement/scripts/order.test.mjs` で示す） |
| 再発を止める仕組み、司令塔の判断を出来事の源に | 0 | — | 既にある retro の probe の問いに事実と問いを足す。判断の出来事は ledger の scripts が載せる |
| 原則の索引（#333） | 0 | — | 既にある audit の計画役が読む。読むのは CLI の `principle` の呼びで、役は起動しない（`audit/scripts/principles.test.mjs`） |
| 報告の形（#334） | 0 | — | loom の scripts（純粋な射影）だけ。役は起動しない |
| 入口を 1 つにし、兄弟の本文を ledger の CLI で出す（#341） | 0 | — | 兄弟の本文は今も Skill tool で司令塔の文脈に載せていて、ledger の CLI の出力で載せても体は増えない（圧縮の後に付け直されるとは文書に書かれていないことは [入口と playbook](#入口と-playbook341) の事実と #342）。変わるのは常に文脈に置く description で、loom のスキルのうち隠していない 13 の description が router の 1 つ（1,024 字以内）になる。13 の description は、2026-12-09 に frontmatter の `description` の行を連結して数えて 7,271 文字（UTF-8 で 15,515 バイト）。Issue の「約 17,000 文字」とは一致せず、この文書の数はこの数え方による。名前つき Workflow 9 本の description と whenToUse は、1,085 字から 286 字に縮める（2026-12-09 に数えた。前は `origin/main` の 9 本、後は今の 9 本の description と whenToUse の文字数の合計）（[router の詳細設計](../../plugins/loom/skills/loom/references/design.md#名前つき-workflow-の-meta)）。router の本文は索引の 12 行だけ増え、router を呼んだときだけ読む |

## pstack から取り込む知見

出典は `cursor/plugins` の `harness/pstack/claude-code/` の下の path で示す。本文は写さない。知見の欄には一次が言うことだけを書く。loom が一次から変えた点・足した点は、下の「loom の判断」の表に理由つきで書く。置き場の細部（op・スキーマ・定数・振る舞いの規則）は、欄に挙げた Issue で各スキルの references/design.md が決める。

| 知見 | 置き場 | 出典 |
|---|---|---|
| 安全が拠る事実ごとに、根拠を 5 段階（言っただけ・行を指した・起きないことを手順で示した・実行した・動いている成果物で再現した）のどこまで進めたかを申告する | audit の指摘の形（[スキル audit](#スキル-audit)） | `skills/blast-radius/SKILL.md` の How sure are you |
| 敵対役が変更を壊そうとし、実行で示した指摘だけが残る | audit の指摘の形、loom の受理、verify（[スキル verify](#スキル-verify)） | `skills/interrogate/SKILL.md` |
| 判断ログ（1 判断 1 行、根拠はポインタ、追記だけ、transcript と照合） | ledger（[スキル ledger](#スキル-ledger)） | `skills/show-me-your-work/SKILL.md` |
| 同じ前提の直しが 2 つ以上同じ関門で落ちたら、次の直しの前に前提を 1 文に書いて確かめる | retro（[スキル retro](#スキル-retro)。loom-playbook.md で改めた: retro からは消す）。規約の側は agent-work の [反復を収束させる](../guidelines/agent-work.md#反復を収束させる) の具体化（S11） | `skills/principle-attack-the-premise/SKILL.md` |
| 生成した検証スキルは一度通しで実行し、後片付けの後も証拠が残ることまで確かめて渡す。出力は代理の指標でなく現物で確かめる | verify と、create・update の完了の条件 | `skills/create-verification-skill/SKILL.md` の 4 節、`skills/principle-prove-it-works/SKILL.md` |
| スキルの編集を実験として扱う（ブラインドの比較、評価だと分かる名前を伏せる、遵守は transcript で判定、事前登録・対照群・除去比較） | skill-creator-best-practices（S11）。loom のスキルではない。別の提供元の審判モデルを使う部分は既定にしない（下の「取り込まないもの」の別の提供元のモデルの行） | `skills/poteto-mode/playbooks/eval.md` |
| 繰り返す誤りの類を、構造 > 型（書けなければ直し方を名指す lint）> テスト > 文書の順に高い所で止め、新しい検査は過去の実際の誤りで落ちることを示す。決め手の事実に深掘りが要ったなら、最初の一目で見えたはずの安い常時信号を提案する | 正本は [配置の原則](skill-design-patterns.md#配置の原則) と [機械で確かめる](skill-design-patterns.md#機械で確かめる) で、agent-work の [設計・実装・レビューを進める](../guidelines/agent-work.md#設計実装レビューを進める) はそれを参照してスキル以外の作業に当てる（S11）。loom では [結合の禁止と不変条件](#結合の禁止と不変条件) の完了の条件と、retro の再発を止める提案（中身は probe の役、載せ方は scripts。#332） | `skills/correct/SKILL.md`、`skills/principle-encode-lessons-in-structure/SKILL.md`、`skills/principle-fix-root-causes/SKILL.md` |
| principle は「いつ使うか」の索引を読み、当てはまる leaf の本文を読んでから使う。読んだ leaf だけを挙げ、変わった判断と対にする | audit の計画役の観点の種（原則を選ぶのは計画役、索引の組み立てと読んでいない原則の拒否は scripts。[スキル audit](#スキル-audit)、#333） | `skills/poteto-mode/SKILL.md` の Non-negotiables と Principles |
| 変更は、unit・live・perf の検証の欄が全て埋まって初めて検証済みとする。live は具体的な場面と合格条件で現物を動かし、perf は指標・測り方・先に測る基準・失敗とする値を名指す。テストだけでは検証にならない | goal の基準の種類（閉集合と必須項目はスキーマ、種類を付けるのは照合役。[スキル goal](#スキル-goal)、#325） | `skills/poteto-mode/playbooks/multi-phase-plan.md` の手順 4 |
| 安いテストの道がある不具合では、直す前に失敗するテストを流し、意図した理由で落ちることを確かめる。テストは、振る舞いを壊す編集で落ち、内部だけを変える編集では通るものを残す | test（テストを書く役）、verify（実装の前と後に流し、変異を当てて流すのは scripts、落ちた理由の判定と変異の選び方は実行役）。内部だけの変更で通ることはテストを書く役の判断（[スキル test](#スキル-test)、[#326](../../plugins/loom/skills/verify/references/design.md#テストの検出力326)） | `skills/tdd/SKILL.md`、`skills/principle-test-behavior-not-implementation/SKILL.md` |
| 振る舞いを変えない変更では、構造を動かす前に今の振る舞いを捉えるテスト・スナップショット・同値性の検査を書く。型検査と lint は固定にならない | goal の基準の種類、design（固定のファイルの割り当ては方式設計の役、有無の照合は scripts）、test（書く役）、verify（実装の前と後の緑の記録は scripts）、loom（緑の記録が今の中身のものかの照合は scripts）（[スキル test](#スキル-test)、[test の詳細設計](../../plugins/loom/skills/test/references/design.md#振る舞いの固定327)） | `skills/poteto-mode/playbooks/refactoring.md` |
| 不具合は自分で再現する。起きなければ引き金の合成・条件の絞り込み・計測で起こし、利用者に頼むのは、届かない具体的な理由を言えるときだけにする。直した後は同じ再現が同じ面で通ることを示し、失敗する再現を修正より先に置く | goal の基準の種類、update の並び（scripts。[スキル loom](#スキル-loom)。loom-playbook.md で改めた: `analyze` の段）、verify（症状を起こして示すのは実行役、再現のテストを修正の前後に流すのは scripts。[スキル verify](#スキル-verify)）、test（示した症状を失敗する再現のテストに書く役。[スキル test](#スキル-test)、#328） | `skills/poteto-mode/playbooks/bug-fix.md`、`skills/principle-sequence-verifiable-units/SKILL.md` |
| 数値は、測る前に判断を変える結果とノイズの床を決め、基準を先に測り、報告や判断の前に吟味する（制限要因・両側の調整・限界・エラー・再現性・重要さ・処理が走ったか）。判定は速い・遅い・差なし・判断不能 | goal の基準の種類、verify（測定と統計は scripts、吟味は実行役で、基準値は設計の前、変更後は実装の後。[スキル verify](#スキル-verify)、#329） | `skills/benchmark-checklist/SKILL.md`、`skills/principle-explain-the-number/SKILL.md`、`skills/poteto-mode/playbooks/perf-issue.md` の 1 節 |
| 書く前に変更が触るシステムを辿り、異なる 2 つの形を描いて、状態の持ち主が 1 つ・やり方が 1 つ・呼び出し側の知ることが最も少ない形を選ぶ。前例の無い構造上の判断では、確定の前に 2〜3 の競合する試作を並べて比べる | design（描いて選ぶのは方式設計の役、欠けを拒むのは scripts。[方式設計の対案と不確かな単位を先に（#331）](#方式設計の対案と不確かな単位を先に331)） | `skills/architect/SKILL.md`、`skills/principle-exhaust-the-design-space/SKILL.md` |
| 単独で着地できる単位に分け、最も不確かなものから並べる | design（不確かさは役）、implement（並びは scripts。同上） | `skills/figure-it-out/SKILL.md` の Phase B |
| 頼まれたことごとの結果と状態を 1 行にし、利用者にしかできない判断だけを、推奨・影響・根拠・リスクつきの行動項目にする。自分でできる作業は含めない | loom（status から組める項目は推奨・根拠まで scripts、子の問いは問いを出した役かスキルが書いた推奨を写す（#379）。[スキル loom](#スキル-loom)、#334） | `skills/ketchup/SKILL.md` |
| 複数の PR に分かれる作業では計画だけを成果物にし、PR を着地の順と依存のグラフ（trunk から独立に分かれるものを示す）で並べ、PR ごとに依存・触るファイル・1 つの変更・見える結果・確かめ方を書く。1〜2 ファイルで方針が明らかなら計画しない。実行は利用者の明示の指示で始める | loom-playbook.md で改めた: issue と loom の plan は消す（[変わるもの](loom-playbook.md#変わるもの) の 14）。phase と順は design の方式設計の役、照合は scripts（design の [references/design.md](../../plugins/loom/skills/design/references/design.md)） | `skills/poteto-mode/playbooks/multi-phase-plan.md` |
| mode の構成：全てのスキルを `disable-model-invocation: true` にし、mode の SKILL.md が principle と playbook の「いつ使うか」の索引を持ち、使うと決めた本文だけを `../<name>/SKILL.md` の path で読む | router（索引と、本文を path で読む代わりに ledger の CLI の `body` で出すこと）、全ての兄弟の frontmatter（[入口と playbook](#入口と-playbook341)、#341） | `skills/poteto-mode/SKILL.md` の冒頭（Bundled skills live at）と Playbooks |

一次の v0.15.51 で足された `skills/no-prose/SKILL.md` は、loom のスキルには置かない。節ごとの割り当ては次のとおりで、どれも既にある。

| 節 | 中身 | 割り当て |
|---|---|---|
| 1 節 | 利用者向けでなく agent 向けの文を棚卸しし、主張ごとに「コードの言い直し」「機械で強制できる」「判断」に分ける | 既にある：上の「繰り返す誤りの類を高い所で止める」の行（S11）。agent-work の、静的に決まるものは構造・スキーマで防ぐ規則 |
| 2 節の項目 1・2 | 既存の検査が言う主張を消し、強制できる主張を型・lint・テストにし、落ちることを示してから文を消す | 既にある：同じ行（S11） |
| 2 節の項目 3 | 運用・リスク・方針の規則は、強制するコードができて検証を通るまで残す | 既にある：[配置の原則](skill-design-patterns.md#配置の原則) の、構造で防げず柔らかい層に置く理由を残す規則（agent-work の [設計・実装・レビューを進める](../guidelines/agent-work.md#設計実装レビューを進める) が参照する） |
| 2 節の項目 4 | 常時読むファイルを、検査で拾えない残りに縮め、作業ごとの判断はその場で読むスキルや path を限った規則に置く | 既にある：AGENTS.md を地図に保ち、規則は正本の既存箇所に置く運用（AGENTS.md の「作業ルール」） |
| 3 節 | 残った文の価値を、ブラインドの除去比較で示す | 既にある：上の「スキルの編集を実験として扱う」の行（S11）。3 節の項目 5（別の提供元の審判モデル）は既定にしない（下の「取り込まないもの」の別の提供元のモデルの行） |
| 4 節 | 事前に決めた規則で刈り、繰り返す失敗を検査にする | 既にある：同じ 2 つの行（S11） |

**loom の判断（一次から変えた・足した点）。** 一次は 1 体の agent が全てを自分で行う前提で書かれている。loom は生成と検証を別の役に分け、実行を verify に置き、起動数を数えるので、次の点を変える。

| 知見 | loom の判断 | 理由 |
|---|---|---|
| 実行で示した指摘だけが残る | 必須の欠陥に数える条件を、振る舞いの主張に限る。文書の食い違いは引用か手順で示せば数える。実行は audit でなく verify が担う | 文書に実行の対象は無く、引用と手順が文書で取れる最も強い根拠になる。audit は対象を変えない（[スキル audit](#スキル-audit)） |
| 生成した検証スキルを通しで実行する | 検証スキルに限らず、create・update の全ての成果物に当てる | prove-it-works が全ての出力に現物での確認を求めるため |
| 判断ログ | 人の監査に加えて、retro が振り返りの事実として使う（未決 2 の決定）。retro が読むのは `log.tsv` でなく、同じ判断を載せた各スキルの status の出来事 | 司令塔の判断の誤り（mode の選び違いなど。loom-playbook.md で改めた: playbook の選び違いと外した段）を振り返りの対象にするため。`log.tsv` を読ませないのは、スキルどうしのデータを契約ファイルに限る INV-4 を保つため（[スキル ledger](#スキル-ledger)） |
| 誤りの類を高い所で止める | retro は再発を止める先を提案として出すだけで、loom は当てずに報告に載せる（loom-playbook.md で改めた: retro が自分の報告に載せる。[retro](loom-playbook.md#retro)） | lint・型・構造の追加は依頼の目標の外の作業で、範囲を固定する規約（[目的と範囲を固定する](../guidelines/agent-work.md#目的と範囲を固定する)）により利用者が決める |
| principle の索引 | 常に読むのでなく audit の計画役に観点の種として渡し、集合を対象の repo によらない設計の原則 11 に限る（未決 1 の決定） | loom は他の repo も対象にし、その repo の規約を種にできないため（[スキル audit](#スキル-audit)） |
| 失敗するテストを先に流す | 安いテストの道がある不具合に限らず、test が書く全てのテストに検出力を確かめる | このリポジトリの規則（[skill-design-patterns](skill-design-patterns.md) の、新しい検査は過去の誤りか変異で落ちることを入れる前に示す）。loom のテストは設計から実装より先に書くので、道の安さで分けない |
| 落ちた理由を直す前に確かめる | 落ちた理由が意図どおりかの判定を、実装の前でなく実装の後の verify の実行役が行う | テストを書いた役に自分のテストを判定させず（生成と検証の分離）、実装の前に役を 1 体足さない（起動数）。代わりに、理由の違う落ち方は実装の後まで見つからず、その分は retro が test に差し戻す（loom-playbook.md で改めた: retro は差し戻さず、`test` の層の指摘として並べ直す） |
| 振る舞いを壊す編集で落ちるか | 想像の編集で判定するのでなく、変異を実際に当ててテストを流す | 同じリポジトリの規則（変異で落ちることを示す）に合わせ、判定を静的にするため |
| 不具合は自分で再現する | 起こすための手を試し尽くしても再現しなければ、needs_input で止め、未再現の証拠と試したことを添えて利用者に判断を返す。complete にしない。一次は届かない具体的な理由があるときだけ利用者に頼むとし、理由を言えないうちは押し続ける | 決定 5。loom は上限の中で止まるので、押し続ける一次の形を取らず（下の「停滞は止まる理由にならない」）、止まるときは完了と宣言しない（[反復を収束させる](../guidelines/agent-work.md#反復を収束させる)） |
| 直した後は同じ再現が同じ面で通る | 実行役が起こして示した症状を test の役が失敗する再現のテストに書き、修正より先に入れる。verify の scripts が、利用者の固定したテストの argv で修正の前と後に同じテストを流し、前に落ちて後に通ることを合格にする | 基準の合否は人が固定した argv の実行で決め、役にコマンドを組み立てさせない規則（[skill-design-patterns](skill-design-patterns.md)）と、前と後を同じ argv と同じテストの指紋で流すため。順は一次の「失敗する再現を修正より先に」（bug-fix の 5 節、tdd）と同じ。代わりに、テストが元の面（利用者の経路）まで届くかは test の役の判断に残り、その照らし方は #328 で決める |
| unit・live・perf の全ての欄で検証する | 基準に閉集合の種類（[スキル goal](#スキル-goal)）を持たせ、数値の基準は goal にその種類の基準があるときだけ置く | 依頼の全てが性能を問うわけではなく、全ての基準に perf を求めると、測る対象の無い基準と測り方の無い基準ができる。種類を閉集合にすると、後段が何を確かめるかを機械で読める（#325） |
| 前例の無い構造上の判断では 2〜3 の試作を並べて比べる | 同じ方式設計の役が、文書で異なる 2 案を描いて比べる形に縮め、試作は作らない | 方式設計は実行しない段で、実行は verify に置く。案ごとの試作と並走は起動を増やす |
| 1〜2 ファイルで方針が明らかなら計画しない | plan を選んだ依頼でも goal と design は通し、phase が 1 つなら sub-issue を作らず親の Issue だけにする（loom-playbook.md で改めた: plan を消す） | 計画するかを役の判断にせず phase の数で静的に決め、goal と design を飛ばす経路を置かないため（決定 9） |
| 最も不確かなものから並べる | 依存の順を守る範囲の中でだけ、不確かさの高い単位を先に並べる | loom の単位は依存の順で実装し、依存元より先に依存先を作ると受け持ちの照合とテストが成り立たない。一次は、最も不確かなものから並べることと、足場と検証を機能より先に置くことを並べて述べ、依存の順との関係は述べない。不確かな単位の依存先は、その単位の不確かさまで引き上げて先に並べる（[方式設計の対案と不確かな単位を先に（#331）](#方式設計の対案と不確かな単位を先に331)） |
| mode の構成 | playbook を別のファイルにせず、兄弟の SKILL.md を本文とし、索引の行の文だけを router に置く。入口の router は隠さない。subagent の prompt に router の path を入れる規則は採らない。本文は path で読まず、ledger の CLI の `body` で出す | 兄弟は scripts・Workflow source・台帳の持ち主として `skills/<name>/` に要り、写しを作ると正本が 2 つになる。一次は入口も `/poteto-mode` で人が呼ぶが、loom は依頼から振り分けるのでモデルが呼べる入口が要る（決定 8）。兄弟の本文は司令塔が読み、Workflow の役には今も `skillDir` を args で渡すので、path を足して渡す先が無い。path で読むと install 先が作業ディレクトリの外なので Read の確認が要る（[入口と playbook](#入口と-playbook341)） |

**取り込まないもの。**

| 知見 | 取り込まない理由 | 出典 |
|---|---|---|
| 停滞は止まる理由にならない。方法を変えて押し続ける | 反復には有限の上限を置き、非進展では範囲を広げず未達を報告する規約（[目的と範囲を固定する](../guidelines/agent-work.md#目的と範囲を固定する)、[反復を収束させる](../guidelines/agent-work.md#反復を収束させる)）とぶつかる。方法を変えることは前提の検証（retro）として取り込み、上限は越えない（loom-playbook.md で改めた: 取り込む。検証の回数の上限に届いたら前提を確かめて手段を変え、有限の手段と実行予算を使い切ったら返す。[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)） | `skills/poteto-mode/playbooks/autonomous-run.md`、`skills/poteto-mode/playbooks/hillclimb.md` |
| 人を待たない。戻せる判断は自分で決めて進み、後で見せる | 目標・方針の層の欠陥と、要求が複数の解釈を許す欠陥は、価値判断なので利用者へ返して止める（台帳の方式の [層と差し戻し](coverage-ledger-method.md#層と差し戻し)）。マージと公開の人のゲートも保つ（agent-work）。戻せる作業を問いにしないことは、今の needs_input の範囲が既にそうなっている。実験で決まる問いは、利用者に聞かず動かして確かめて進み、答えを後で見せる（決定 7。[実験で決まる問い（#330）](#実験で決まる問い330)）。loom-playbook.md で改めた: 取り込む。価値判断も自分で選んで条件付きの結果にし、goal の誤りと外部操作の承認だけを人に残す（[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)） | `skills/principle-never-block-on-the-human/SKILL.md`、`skills/poteto-mode/worker.md`、`skills/poteto-mode/SKILL.md` の Non-negotiables、`skills/poteto-mode/playbooks/prototype.md`、`skills/sharpen/SKILL.md` |
| 作業の検証を別の提供元のモデルに必ずさせる。設計を複数のモデルで並走させ、別の提供元の審判で選ぶ | 今の実装はどの役も Anthropic のモデルで、盲点の相関を開示して扱っている（台帳の方式の [全体の段と確認](coverage-ledger-method.md#全体の段と確認) の条件の多様性）。Codex の runner は別の系統の手段として残す。必須や既定にするかは費用の判断。設計の対案は同じ役が 2 案を描く形（architect）で採る。S11 の評価の手順でも、別の提供元の審判は任意の手段で、既定にしない | `skills/show-me-your-work/SKILL.md` の Cross-model review、`skills/arena/SKILL.md`、`skills/poteto-mode/playbooks/eval.md`、`skills/no-prose/SKILL.md` の 3 節の項目 5 |

## 外の参照の更新

S10 で行う。どれも名前と置き場の参照で、設計の判断は変えない。

| 参照 | 今の中身 | 扱い |
|---|---|---|
| `plugins/verification/skills/formal-method/references/architecture.md:129,248,263,267,271,941` | coverage-audit の型（束の上限の半減、台帳を直接書く型、起動の原則、初期値の方針、起動部の型、部品の写し）を引く | 型の出どころを loom のスキル名（`ledger`・`audit`）か台帳の方式の節へ書き換える |
| 同 `references/cli-contract.md:546` | coverage-audit の値と同じ値を持っていた経緯 | 名前だけを書き換える |
| 同 `scripts/lib/call.mjs:32,36,236`、`scripts/call.test.mjs:6` | コメントで coverage-audit の型を引く | 名前だけを書き換える |
| `plugins/verification/workflows/formal-method-agents.js:11` | コメントで `coverage-audit.js` の起動部の型を引く | 名前だけを書き換える |
| `docs/design/skill-design-patterns.md`（26 か所） | 「coverage-audit・coverage-build の実装」を実例として引く | loom のスキル名へ書き換える。`plugins/skill-creator/skills/skill-creator-best-practices/references/criteria/design/skill-design-patterns.md` は写しで、`tests/bp-criteria-copy.test.mjs` が一致を照らすので、正本を直して写しを同期する |
| `docs/guidelines/repository-operations.md:41` | 兄弟の import の実例が coverage-build と coverage-audit | 実例を loom のスキルと ledger に替える |
| coverage-build と coverage-audit を照らす `tests/coverage-*.test.mjs`（11 本。`coverage-search-*` の 2 本は S8 が移す） | coverage-build・coverage-audit の振る舞いと 2 スキルの写しの一致を照らす | loom のスキルのテストへ移し、写しの一致のテストは [Workflow source の写し](#workflow-source-の写し) の一般化したテストに替える。coverage-* と一緒に消す |

formal-method の参照は、どれもコメントと文書で型の出どころを示すだけで、実行時に coverage-* を呼ばない。計画の叩き台はスキル呼び出しと `dependencies` に寄せるとしていたが、コメントのために install の依存を足すことになるので、名前の書き換えにとどめる。

## 実装の順序

loom のスキルは `.agents/skills/<name>/` に新しく作り、coverage-build と coverage-audit は S10 まで変えずに動かし続ける。途中の段で利用者の使える経路を無くさないため。2 つの実装が並ぶ間は写しが増えるが、S10 で消すまでの有限の期間に限る。coverage-search だけは使う側が無いので、S8 で locate へ移すときに消す。どの段でも、`make test` が通ること（coverage-* の今のテストと、その段までの loom のテストの両方）を完了の条件に含める。

| 段 | 依存 |
|---|---|
| S1 ledger | 無い |
| S2 goal | S1 |
| S3 audit | S1（goal の契約のスキーマは S1 で ledger に入るので、S2 を待たず fixture の契約で進める） |
| S4 probe と retro | S3 |
| S5 design | S2 |
| S6 test と implement | S5 |
| S7 verify | S6 |
| S8 locate | S1 |
| S9 loom | S4・S7 |
| S10 参照の更新と coverage-* の削除 | S8・S9 |
| S11 規約 | 無い |
| S12 issue と plan（loom-playbook.md で改めた: P7 で消す） | S5・S9 |

1 つの段が大きすぎると分かったら、その時点でさらに分ける（S4 は probe と retro の 2 つに分けられる）。

### S1 ledger

- やること：[スキル ledger](#スキル-ledger) の移設元を `.agents/skills/ledger/` に集め、API を持ち主を `import.meta.url` から導く形にする。契約ファイルのスキーマと読み書き、判断ログ、`<wave-loop>` と `<ledger-checks>` の正本、写しの一致のテストを作る。INV-1〜INV-4 の静的な検査を作る。
- 完了の条件：INV-1〜INV-3 の検査を今の coverage-* に当て、[結合の禁止と不変条件](#結合の禁止と不変条件) の既知の結合が全て違反として出る。ledger のテストで、スキル名を渡す口が無いことと、スキーマに合わない契約ファイルを拒むことを確かめる。

### S2 goal

- やること：[スキル goal](#スキル-goal) の移設元から goal を作る。`goal.json` の契約を書く。
- 完了の条件：今の両スキルの目標の照合のテスト（`goal-spec.test.mjs` など）と同じ入力で同じ照合の結果になる。INV-1〜INV-3 の検査を通る。

### S3 audit

- やること：coverage-audit を写して audit を作り、[スキル audit](#スキル-audit) の除くものを除き、根拠の段と主張の種類を指摘の形に足す。goal の契約の性質を init で照らす。全体の段を、意図の束を問いの契約に書いて答えの契約を取り込む形にする（probe ができるまでは fixture の答えで確かめる）。
- 完了の条件：`checked_by` と `goal-checked` が audit の scripts に無い（INV-3 の検査で 0 件）。goal の契約の無い init と、受け止められていない成果の残る契約の init を拒む。今の coverage-audit の検査のテストのうち、目標の照合・振り返り・全体の段の役を除くものが通る。問いの束に、意図の種類の名前のほかに呼ぶ側を示す欄が無い。

### S4 probe と retro

- やること：build の探索グラフと audit の全体の段の判定・確認の役を probe に移し、問いの束と答えの契約ファイルで呼ぶ形にする。retro を作り、出来事の収集・probe への問い・層への写し・前提の検証を置く。
- 完了の条件：probe の scripts と契約のスキーマに、呼ぶ側を示す欄と値が無い（INV-3）。audit と probe を組んだ fixture が、今の coverage-audit の全体の段のテスト（`intents.test.mjs`・`global-rows.test.mjs` など）と同じ確定した指摘・群・判定できなかった意図を出す。探索グラフの機構（意図の状態・試行・束）が audit の scripts に残っていない。retro が今の build の振り返りのテスト（`build.test.mjs:78`・`:89`・`:120`・`:141`）と同じ出来事から同じ戻す先と層を出す。同じ原因の鍵で 2 回落ちた fixture で、3 回目の差し戻しを書かずに前提の問いを出す。

### S5 design

- やること：[スキル design](#スキル-design) の移設元から design を作り、差し戻しの要求を入力で受ける。
- 完了の条件：今の build の設計の照合のテスト（`arch-shape.test.mjs`・`spec-shape.test.mjs`・`design-render.test.mjs`）と同じ入力で同じ結果になる。

### S6 test と implement

- やること：test と implement を分けて作り、受け持ちの照合を ledger から使う。
- 完了の条件：implement がテストのファイルの変更を拒み、受け持ちの外の変更を拒む（今の `waves.test.mjs` の該当の振る舞い）。

### S7 verify

- やること：check の実行、通しの実行と証拠の照合、振る舞いの指摘の再現を作る。
- 完了の条件：後片付けで証拠を消した fixture を受理しない。check の argv を shell なしで流す（今の `build.test.mjs` の該当の振る舞い）。

### S8 locate

- やること：coverage-search を locate へ移し、lock・atomic な書き込み・launcher を ledger の import に替えて、coverage-search を消す。
- 完了の条件：`tests/coverage-search-cli.test.mjs`・`tests/coverage-search-workflow.test.mjs` を locate のテストへ移して通る（この 2 本の移設は S8 だけが受け持つ）。`search-cli.mjs:63-128` に当たる写しが locate に無い。

### S9 loom

- やること：router を作り、mode の並び・差し戻しの当て方・受理の判定・起動数の合計を scripts に置く。各スキルの description の対象外を書き、競合を解く。
- 完了の条件：create・update・review の小さい fixture が、今の coverage-build の同じ fixture と同じ停止と成果物に至る。各スキルの description に、ほかのスキルの依頼例と同じ依頼が無い。

### S10 参照の更新と削除

- やること：[外の参照の更新](#外の参照の更新) を行い、coverage-build と coverage-audit を消す。
- 完了の条件：リポジトリの全体の検索（`git grep`）で `coverage-build`・`coverage-audit`・`coverage-search` の残りが、変更の経緯を述べる文書（台帳の方式の背景など）だけになる。`make check` が通る。

### S11 規約

- やること：agent-work の [設計・実装・レビューを進める](../guidelines/agent-work.md#設計実装レビューを進める) から、規則の置き場の順と過去の実例で落ちることの証明の正本（[配置の原則](skill-design-patterns.md#配置の原則)・[機械で確かめる](skill-design-patterns.md#機械で確かめる)）を参照して、スキル以外の作業にも当てることを、[反復を収束させる](../guidelines/agent-work.md#反復を収束させる) に前提の検証を、skill-creator-best-practices にスキルの編集を実験として扱うことを足す。既存の節を更新し、節を増やさない。
- 完了の条件：足した規則ごとに、守らせるもの（構造・検査・レビュー）が対になっている。

### S12 issue と plan

- 実装済み。loom-playbook.md で改めた: issue と plan は P7 で消す（[実装の順序](loom-playbook.md#実装の順序)）。やることと完了の条件を書いた loom-issue.md は廃止が決まり、P7 で消す。

## 未確認の前提

| 前提 | 確かめ方 | 違ったときの扱い |
|---|---|---|
| `import.meta.url` から持ち主を導けば、公開の前（`.agents/skills/<name>/`）と後（`plugins/loom/skills/<name>/`）のどちらでも、install 先でも、スキルのディレクトリ名が取れる | S1 で、両方の置き場の fixture から導く。公開の操作の検査（今の `tests/coverage-publish-layout.test.mjs`）を loom に当てる | 持ち主の名前を、各スキルの scripts に置いた 1 つの定数（自分の名前）にし、INV-3 の検査をその定数の外に限る |
| 1 回の Workflow を 1 つのスキルに限っても、呼び出しの往復の時間が実用の範囲に収まる | S9 の fixture で、今の build と呼び出しの数と時間を比べる | 同じスキルの続く段（例：test と implement）の間だけ、呼び出しをまたいで波をつなぐ形を検討する（台帳はまたがない） |
| `.agents/skills/` に置いた公開前の `test`・`design`・`verify`・`audit` のような一般的な名前が、ほかの依頼で誤って発火しない | S9 で、各スキルの description に、今のリポジトリの他のスキルの依頼例を当てて発火するかを確かめる | description の対象外を強めるか、公開前だけ置き場の名前を変える案を利用者に諮る |
| verify の実行役が、Codex の runner の worker でも `stateDir` で実行して証拠を書ける | runner の最小の source で、実行役が `stateDir` にファイルを書いてコマンドを流す run を通す | Codex では verify の通しの実行と再現を blocked で止めて開示し、check だけを流す |
| 同じ plugin の兄弟の ledger の scripts を相対 path で import する形が、公開の後と install 先でも解ける | S1 で公開の操作の検査（今の `tests/coverage-publish-layout.test.mjs`）を loom に当て、loom を install した環境で ledger を import する最小の CLI を流す。Codex でも試す | ledger の API を各スキルから CLI のプロセスで呼ぶ形にし、import をやめる |
| 判断ログを transcript と照合できる | native の Workflow と Codex のそれぞれで、司令塔の transcript の置き場を読めるかを確かめる | 照合をやめ、ポインタが解けるかの照合だけにする |
| 方式設計の役が問いを `value`・`experiment` に安定して分け、目標・方針の層の問いを `experiment` に入れない | 同じ入力で方式設計の役を N 回（既定 5）流し、問いごとの種類の一致率と、実行役が `undecided` を返した割合を測る（`value` と付けた問いが実験で決まる体裁になっていないか、`experiment` と付けた問いが実行役に退けられないか） | 一致率が低い、または `experiment` の誤りが残るなら、`experiment` の条件を絞る（観測が repo の外に出ない・登録した結果が 2 つ以上）か、実験を使わず全て利用者に返す（決定 7 の以前の扱い） |
| 方式設計の役が、2 案を本当に異なる形で描き、単位の不確かさを安定して付ける | 同じ入力で方式設計の役を N 回（既定 5）流し、案の `split` の組が回ごとに実質同じ形か、同じ単位の `uncertainty` が回をまたいで割れる割合を測る | 同じ案の言い換えが多いなら、2 案を「単位の数」か「状態の持ち主」が異なる組に絞る規則を `checkArch` に足す。札が割れるなら、段を 2 つ（高・それ以外）に絞る |
| 振る舞いの主張と文書の食い違いを、読む役が閉集合で安定して分けられる | 過去の検査の確定した指摘から正解の集合を作り、分類の一致率を測る | 分けられないものは振る舞いの側に倒し、verify の再現にかける |
| probe の役が、再発を止める提案を層の順（構造が最上位）で選び、落ちたはずの過去の出来事を逐語で指し、深掘りが要った原因にだけ安い信号を書く | 過去の振り返りの出来事から正解の集合を作り、同じ入力で retro の probe を N 回（既定 5）流して、提案の層の一致率と、`evidence_event` が受理された割合を測る（機械は形と出来事の在りかだけを照らし、提案が実際に過去の誤りを止められるかは照らさない） | 層が割れるなら、層ごとの例を `prevention_guide` に足す。提案が使われないなら、`prevent` を報告から外す（loom-playbook.md で routes を消すため、`routes.json` の出力へは戻せない） |

## やらないこと

- スキル名に prefix を付けない。
- 兄弟のスキルのコードを、ledger のほかに import しない。
- 1 つの Workflow に複数のスキルの役を並べない。
- 目標の照合と振り返りを、goal と retro のほかに置かない。
- 実行していない振る舞いの指摘を、必須の欠陥に数えない。
- 停滞を理由に上限を越えて続けない。目標・方針の層の判断を利用者に返さずに進めない（後の文は loom-playbook.md で改めた: goal の原文と基準は変えず、goal で決まらない判断は自律判断として進める。[利用者へ返すとき](loom-playbook.md#利用者へ返すとき)）。
- この文書で、op の入出力・契約ファイルのスキーマ・定数を決めない。marketplace への公開をしない。

## 利用者に聞くこと

1. **移行の間の 2 つの実装。**（[実装の順序](#実装の順序)）S1〜S9 の間、coverage-build・coverage-audit と loom のスキルが並び、同じ処理が 2 か所にある。利用者が使える経路を残すためにこの期間を受け入れるか、coverage-* をその場で順に書き換えて（途中の段では build が動かない期間を許して）写しを作らないか。
2. **検査だけの流れでの 1 体の増え方。**（[起動数への影響](#起動数への影響)）検査だけの流れで、照合を goal の 1 体に分けて振り返りを外す形でよいか。振り返りを既定で付けるなら、probe の 3 体が足される。
3. **振る舞いの指摘の扱い。**（[スキル audit](#スキル-audit)、[スキル loom](#スキル-loom)）verify が再現できなかった振る舞いの指摘を「未実証」として開示し、必須の欠陥に数えない既定でよいか。review は今は何も実行しないが、この既定では、振る舞いの指摘を数えるために review でも verify の実行役（1 体）が対象を動かすことになる。実行できない対象（文書だけ、手元で起動できないもの）では、振る舞いの指摘が全て未実証のまま残る。
