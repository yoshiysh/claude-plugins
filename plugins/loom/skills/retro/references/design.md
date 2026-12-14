# retro の詳細設計（S4）

loom の S4（Issue #279）のうち、振り返りと層への差し戻し・前提の検証を担うスキル `retro` の詳細設計。上位の判断は `docs/design/loom.md`（「スキル retro」「差し戻しの流れ」「S4 probe と retro」）が正本。

## ファイル構成

| ファイル | 中身 |
|---|---|
| `SKILL.md` | 入口。手順（`init`・`next`・`import-probe`）・probe の本文を ledger の CLI の `body` で出して従うこと・出力 |
| `references/design.md` | この文書 |
| `scripts/retro-core.mjs` | 出来事の収集・`coveredBy`・`layerOf`・層と単位への静的な写し・同じ前提の差し戻し回数検出（`attack-the-premise`）・問いの束と `routes.json` の組み立て |
| `scripts/retro-cli.mjs` | CLI（`init`・`next`・`import-probe`・`status`）。`openLedger(import.meta.url, stateDir)` と `readContract` / `listContracts` のみを使う |
| `references/telemetry.md` | スキル実行の実測の記録・改善候補の選別・費用と時間の集計の呼び出し手順 |
| `scripts/telemetry.mjs` | 止まった run 1 件の実測を契約から写す `record`・`summary`・`compare`。欄と出どころの表 `SOURCES` |
| `scripts/selector.mjs` | 在庫から規則表 `RULES` で改善候補を選ぶ `select`・`decide`・`list` |
| `scripts/usage.mjs` | transcript からの 1 run の費用と時間、`AUDIT_STATUS` からの指摘の件数 |
| `scripts/test-harness.mjs`・`scripts/*.test.mjs` | 単体・通しテスト |

- `retro` は判断の役（Workflow・`roles.json`）を持たない。判断は全て probe に委ねる（probe の本文を ledger の CLI の `body` で出して従う）。

## 処理の流れ

1. **出来事の収集**: `init` または `next` が、`listContracts(stateDir, KIND.AUDIT_STATUS)` と目標〜検証の 5 スキル（`GOAL_STATUS`・`DESIGN_STATUS`・`TEST_STATUS`・`IMPLEMENT_STATUS`・`VERIFY_STATUS`）の status 契約（および単独実行用の `--events <json>`）から、まだ振り返っていない出来事（`seen_events` に無いもの）を集める。`PROBE_STATUS`・`LOCATE_STATUS` は、自分で呼んだ `probe` の失敗を再収集する再帰を避けるため自動収集の対象外とする。`LOOM_STATUS` は種類が `decision_` で始まる出来事（司令塔の判断。下の「判断の出来事」）だけを読み、司令塔の失敗の出来事は今まで通り読まない。audit の群 id は `c<周>:<段>:<群の id>` で修飾して重ねない。指摘の先頭の path を `--units <json>`（design 契約相当の単位一覧）と照らして単位とテスト可否を結ぶ。他のスキルの status の出来事は層 `実装` で取り込み、種類 `test_failed`（verify の実装の前の実行と検出力。#326）だけを `test: true`（戻す先 `unit_test`）、他を `test: false` にする。
2. **前提の検証（`attack-the-premise`）**: 同じ原因の鍵（`<layer>|<unit or arch>|<cause_key_or_text_sig>|<gate>`）で既に 2 回差し戻しが落ちて 3 回目が来た出来事に対しては、3 回目の差し戻しを書かず、`stage_label: 'premise_check'` の問いの束を `out/retro/probe-query-<id>.json`（`KIND.RETRO_QUERY`）に書いて `{ step: 'probe', mode: 'premise', bundle_id, query_file, answer_file }` を返す。
   - `probe` が `verdict: 'refuted'` かつ確認役が `agree` を返した場合、その原因の差し戻しは出さず、上の層（`実装` → `設計`、`設計` → `目標`）または利用者（`human`）へ返す。判定無し・確認役の `disagree`（`holds` / `refuted` 問わず対称）・`unverifiable` の場合は `undecided` として `holds` に倒さず 3 回目の差し戻しを止め、`human` へ返す。
3. **通常の振り返り**: 未振り返りの出来事を事実にして `out/retro/probe-query-<id>.json`（`intents: []`）を書き、`{ step: 'probe', mode: 'retro', bundle_id, query_file, answer_file }` を返して probe に原因探索を委ねる（司令塔が probe の本文を ledger の CLI の `body` で出して従う）。
4. **層への写しと出力**: `out/probe/answer-<id>.json`（`KIND.PROBE_ANSWER`）を取り込み、受理した原因から `layerOf`（監査の層より下に下げない）で層を決め、`out/retro/routes.json`（`KIND.RETRO_ROUTES`）を書く。
   - 戻し先 `target` は `'arch' | 'unit_design' | 'unit_test' | 'unit_impl' | 'goal' | 'notes' | 'human'` の閉集合とし、次の段の選定は呼び出し元に委ねる。

## 再発を止める提案（#332）

受理した原因に、同じ誤りを構造で止める先を添える。戻し先 `target` には足さず、`routes.json` の別の配列 `prevent` に載せる（`target` は直す層の閉集合のままで、`planFromRoutes` が提案を差し戻しとして当てない。loom は提案を当てずに報告に載せる）。

- **中身は probe、載せ方は scripts。** 提案の文は仮説の判定（exam）の結果に置く任意の欄 `prevention` として probe が返す。retro の問いに `prevention_guide` を足し、probe が仮説の手引きに足して exam の役へ渡す。起動は増えない。`prevention` は `{ level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }`。
- **層の順は ledger の定数 `PREVENT_LEVELS`**: `structure`（構造）> `type`（型）> `lint` > `test` > `doc`。`level` は閉集合の外を拒み、`structure` より下を選ぶときは `why_not_higher`（上の層で止められない理由）を要る。`lint` の提案は書けなければ直し方を名指す文にするよう手引きに書く（文の中身は scripts が照らさない）。
- **各チェックは過去の実際の誤りで落ちる。** `evidence_event` は、問いに載せた出来事または判断の id（束の `event_ids`・`decision_ids`）のどれかでなければならず、外なら提案を採らない（作り話の提案を立てられない。その原因の根拠の出来事に限るわけではない）。
- **安い常時信号。** `deep_dig` が真（決め手の事実を見つけるのに深掘りが要った）なら、最初の一目で見えたはずの安くて常に出ている信号を `cheap_signal` に書かせる（空なら拒む）。偽なら `cheap_signal` は使わず、取り込みで null にする。
- **報告に載る範囲。** `prevent` は関門ごとの `routes.json` の置き換えで最後の関門の分だけになり、loom の報告は complete で止まる create・update のときに今の `routes.json` の分を載せる（前の関門の提案・他の mode の報告には出ない。`L.notes` へは移さない）。
- **「2 回起きたら類」は外す。** 差し戻し回数で提案を絞らず、受理した原因ごとに probe が添え、出す側は未処理の出来事ごとに、それを覆う事実のうち提案つきの最初の 1 件を出す（同じ事実が複数の出来事を覆うときは最初の出来事の 1 件だけ。提案つきの事実が 2 つ覆うときは最初のものだけ）。同じ原因の鍵の過去の差し戻し回数を `recurrences` として添える（繰り返しは人が重く読む材料。前提の検証の閾値 `PREMISE_THRESHOLD` は別の関門で変えない）。
- `prevent` の項は `{ event_id, basis, level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal, recurrences }`。取り込みで不正な `prevention`（形・`evidence_event` の範囲）があれば、その提案だけを採らず原因は取り込み、理由を事実の `prevention_rejected` に残して `notes` に「再発を止める提案を採らなかった」として出す（答え全体を拒むと、確定済みの答えのファイルを直す道が無く取り込みが止まるため）。probe 側の `checkExamResult` は形の誤りを意図の照合落ちとして数えるので、形の誤りだけは exam の再試行が先に起きうる（2 回で閉じると判定が `undecided` になる。`evidence_event` の範囲は probe では照らさない）。

## 判断の出来事（#332。loom.md 未決 2 の決定）

司令塔の判断（mode・answer・limit・dismiss）は ledger の `decide` が、判断ログの行と同じ判断を、書いたスキルの status の出来事（種類 `decision_<kind>`、段 `decision`）に載せる。retro はこれを悪かった出来事としてでなく、悪かった出来事の事実に添える文脈として集める。

- 収集は `L.decisions` に `{ id, gate, kind, text, cycle }`（id は `<gate>:c<周>:<出来事の id>`）で貯め、同じ id は二重に足さない。悪かった出来事の収集（`collected`）には入れない（mode を選んだだけで差し戻しにならない）。
- 問いには `type: 'decision'` の事実として、新しい順に 20 件まで添える（超えた分の件数は `plan_guide` に書く）。`plan_guide` は「判断の事実も原因の候補に含める。原因が判断なら層は進め方」と足す。
- 原因が判断のとき probe は層 `進め方` を返す。出来事を覆う事実が全て「層が 進め方 かつ根拠に判断の id を含む」ときだけ、`computeRoutes` がその出来事の層を `進め方`（→ `notes`）にする（出来事自身の層（実装など）より優先する新しい上書き。ただし出来事自身の層が「目標」なら上書きせず goal へ上げる。1 つでも判断以外の事実が覆えば `layerOf` のまま。「目標」の事実があれば goal へ上がる）。その経路の `routes` の項に、根拠に含まれる判断の id を `decisions` に載せ、loom の報告が「司令塔の判断が原因」と読めるようにする。
- 全ての事実が判断を根拠にする出来事は、層が 進め方 で `target: 'notes'` のままで、差し戻しを増やさない（`route_history` に数えない）。
- 限界: 集める判断は loom の status の `decision_` の出来事だけ。design の CLI が自分で残す利用者の回答の出来事（`human_answer`・`human_dismiss`・`config_updated`。判断ログの行も対で書く）は `decide` に移しておらず、集めない（design の判断が原因の振り返りは今は拾えない。移すなら design の出来事の種類名が変わる）。判断が誤りかどうかは probe の判定（仮説の支持と別モデルの確認）に委ね、scripts は判断の文面を評価しない。判断ログの行が人に消されても出来事は status に残る（打ち消しの行は出来事にしない）。

## 判断ログの式文字（#332）

判断ログの式文字の無害化は ledger が持つ（正本は `ledger/references/api.md` の「式文字の無害化」）。retro は `log.tsv` を読まず、集める判断の出来事の `text` に前置は付かない。
