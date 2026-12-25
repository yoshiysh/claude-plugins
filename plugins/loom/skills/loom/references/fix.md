# fix の analyze の段を流す

`CLI init --playbook fix` で始めた run の、`analyze` の段の契約と手の流し方。`next`・`record-hand` の欄と段・手の意味は [design.md の「CLI オプションとコマンド」](design.md#cli-オプションとコマンド) が正本で、ここでは写さない。verify の流し方は verify スキルの `SKILL.md` が正本。

## 通し

分析の設計と既存の分析は「分析の担当」が書く。分析の担当は、司令塔が手 1 と手 3 で 1 体ずつ起動する子 agent で、渡すのは S と R の path・goal・この文書と、手 1 では locate の結果、手 3 では verify の status、2 周目からは手 1 の `open_findings`（手 1・手 3 の両方に渡す）。司令塔は自分で書かない。

1. `CLI init --state S --repo R --request Q --goal <goal> --parts <parts.json> --playbook fix [--measure <file>] [--layer-files '{"prd":[…],"spec":[…]}']` → goal を固める → `CLI expand-todo --state S`。既存の PRD・仕様は `--layer-files` で渡すと、`prd`・`spec` の手 1 の `inputs.update_targets` に更新の対象として載る。そのまま合格にはならず、全ての手を通る。
2. 手 1（`skill: { skills: ["locate"] }`）: locate が特定した path と根拠を受けて、分析の担当が調べる対象と観点を下の「分析の設計」の形で `S/out/analyze/design.json` に書く。`record-hand --hand 1` で確定する。
3. 手 2: `analysis_design` は loom が計算する（`--findings-file` を渡さない）。続く LLM の `audit` が現物に照らして調査範囲を確かめる。
4. 手 3（`skill: { skills: ["verify"] }`）: goal の再現の基準の症状を verify で動かす。verify の `--state` には loom と同じ S を渡す（verify の台帳は `S/verify/`、証拠は `S/verify/evidence/`、status は `S/out/verify/status.json`）。
   - 台帳が無い: `VCLI init --state S --repo R --mode symptom [--measure <file>]` → `VCLI next --state S` を `complete` まで流す（VCLI は verify の `scripts/verify-cli.mjs`）。
   - 台帳が在る: `VCLI symptom --state S [--measure <file>]` → `VCLI next --state S`。
   - goal に数値の基準があれば、`--measure` に loom の `init` と同じファイルを渡す。ここで測った変更前の値を、`impl` の手 4 の `full` が実装の後と比べる。
   - status の `symptom` の行（`criterion`・`verdict`・`command`・`evidence[].path`。path は `evidence/…` に正規化される）を読み、分析の担当が下の「既存の分析」を `S/out/analyze/analysis.json` に書く。`runs` に置く要素は行の `command` と証拠の有無で決まる（下の「契約」の表）。それから `record-hand --hand 3` で確定する。
   - 行の `verdict` が `reproduced`・`not_reproduced`・`not_applicable` のどれでも、分析の `symptoms` はそれを写す。行の `verdict` と `command` で手 4 の後が変わる（下の「未再現の症状」）。
5. 手 4: `analysis_evidence` は loom が計算する。層 `analysis` の指摘（条件は下の「契約」）があれば手 1 へ戻る。変更前の測定は、判断不能の行があれば戻らない。続く LLM の `audit` が分析の主張を現物に照らし、その後に再現の手が来る。
6. 合格の後、続く `prd`・`spec`・`test`・`impl` の手 1 の `inputs.analysis` に既存の分析が path と指紋で載る。`prd`・`spec` は症状と食い違う既存の文書（`inputs.update_targets`）を分析に照らして更新し、`test` は再現の基準の症状を落ちるテストに、`impl` は分析の構造（`structure`）を直す場所の手掛かりに使う。照らす先（`versions.basis` と `audit.stage_hand.basis`）は段の data のままで、分析を含まない。

## 契約

- 分析の設計: `{ schema: 1, targets: [R からの相対 path], viewpoints: [観点], refs: [R からの相対 path] }`。対象・観点・現物の参照のどれかが空か、path が絶対か `..` を含むか、R に無ければ層 `analysis` の指摘にする。`refs` は、通常のファイルでない（ディレクトリ）か、symlink の実体が R の外にあるときも指摘にする。`schema` は照らさない。
- 既存の分析: `{ schema: 1, behavior: [文], structure: [文], symptoms: [{ criterion, verdict }], runs: [{ command, evidence: [{ base: "run", path, sha256 }] }] }`。`path` は S からの相対 path で、`base` は `run` だけを受ける（R の現物は後の段が正当に変えるので証拠にせず、分析の設計の `refs` で参照する）。次のどれかで層 `analysis` の指摘にする。
  - `schema` が 1 でない、`behavior`・`structure` に空でない文が無い、`symptoms` が配列でないか要素に `criterion` か `verdict`（`reproduced`・`not_reproduced`・`not_applicable`）が無い。
  - `runs` が配列でないか、下の表が空でよいとする場合でないのに空。
  - `runs` の要素にコマンドが無い、`evidence` が配列でないか、下の表が空でよいとする要素でないのに空、証拠の `base` が `run` でない、path が絶対か `..` を含む、ファイルが無いか通常のファイルでない（ディレクトリ）、symlink の実体が S の外にある、`sha256` がファイルと違う。
  - goal の再現の基準について、verify の status の `symptom` に今の goal の版の行が無いか、`reproduced` の行にコマンドか証拠が無い、行に在る証拠の path が `evidence/…` の形でないか `S/verify/` の下に通常のファイルとして無い。
  - goal の数値の基準について、今の goal の版の変更前の測定の行が無い。
  - 下の表が求める `runs` の要素が無い。関係の無い実行や証拠で goal の返しに進まないための照合。
  - `symptoms` の `verdict` が verify の行と違う。症状の判定は verify の行が正本で、分析の申告は照らすだけ。

再現の基準の verify の行ごとに、分析の `runs` に求める要素:

| verify の行 | 求める要素 |
|---|---|
| `command` と証拠がある | 同じ `command` と、行の証拠を全て `{ base: "run", path: "verify/evidence/…", sha256 }` で持つ 1 つの要素 |
| `command` があり証拠が無い（`reproduced` 以外） | 同じ `command` の要素。`evidence` は `[]` でよい |
| `command` が無い（`reproduced` 以外。証拠の有無によらない） | 無し。再現の基準が在り、その全ての行がこれなら `runs` は `[]` でよい |

verify は `reproduced` のときだけ `command` と証拠を必ず記録し、分析の担当は行を直せないので、ほかの行の欠けは指摘にしない。

## 未再現の症状

層 `analysis` の指摘が無く、goal の再現の基準（`kind: repro`）の verify の行が `command` のある `not_reproduced` のときだけ、層 `goal` の指摘にする。run は `failed`（`cause: "goal_layer_finding"`）で終わり、goal を直して新しい黒板でやり直す。`not_applicable` の行と `command` の無い `not_reproduced` の行は、症状を判定できなかったものとして返さず、報告の `notes` に 2 つを区別して開示する。再現の基準でない基準（`invariant`・`numeric`・`none`）では返さない。

## 既知の制約

- 分析が goal に合わせて PRD・仕様をどう更新するかは、`prd`・`spec` の段の担当（LLM）の仕事で、loom は入力として渡すことと、全ての手を通すことだけを確かめる。
- 分析の担当に当たる専用のスキルは無い。loom は子 agent の起動を確かめず、書かれた 2 つのファイルだけを照らす。
- 証拠の指紋は分析の担当が書く。loom は verify の行とコマンドの文字列と証拠の path・指紋で対応を照らすが、ファイルが verify の実行の後に書き換えられていないかは、verify の記録に指紋が無いので照らさない。
- 分析の設計と既存の分析は `S/out/analyze/design.json`・`S/out/analyze/analysis.json` だけを受ける。`--target-files`・`--layer-files.analysis` で別の path を渡すと拒む。
- 合格した `analyze` の照らし直しは、現物の参照の指紋と verify の `symptom`・`numeric` の行を手 2・4 の確定の時の控えで読む（後の段が仕様・実装・verify の status を正当に変えるため）。分析の設計・既存の分析・`runs` に載せた証拠のファイルは今の版で照らす。手 4 の後に `runs` の証拠のファイルが書き換わると（verify の後の実行が同じ名前で上書きする、`out/verify/status.json` のように後の段が書き直すファイルを証拠に挙げる）、`analyze` が古いとされ run は完了しない。`runs` に載せていない証拠（`command` の無い行の証拠）は手 4 で path と実在を照らすだけで、書き換わっても古いとされない。
- mode update の現状の検査と症状（`audit(baseline)`・`verify(symptom)`）は mode update に残る。`fix` の run はそれらを mode update の並びの段としては流さない（手 3 の verify の症状は `analyze` の手として流す）。
