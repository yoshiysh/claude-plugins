# 実コードの検証の進め方

実コードを `verus`・`lemmascript` で直接証明する run の、条件・軽量パス・承認・CI の扱いの正本。各スキルはここを参照し、本文を複製しない。
対象は、利用者の依頼か固定した goal が実コードの証明を求める run に限る。証明だけ・計画だけの依頼では、ソースの本体と CI を変えない。

## 目次

- [依頼の条件](#依頼の条件)
- [軽量パス](#軽量パス)
- [計画の承認](#計画の承認)
- [loom の run の中の順](#loom-の-run-の中の順)
- [CI への組み込み](#ci-への組み込み)

## 依頼の条件

- 条件は `intake` の `request` の `code_verification`（`$defs/CodeVerification`）に書く。言語・許す前提・レビューの方針のうち、利用者が述べたものだけを書き、述べていない欄は省く。1 つも述べていなければ `{}` を書く（実コードの検証だと、モデルを作る前から分かるように）。
- 書いた条件は変えない。モデルと計画が条件と違えば、`run-checks` と `approve-plan` が拒む。省いたレビューの方針の欄には、`$defs/CodeVerification` が定める標準の値を求める。

## 軽量パス

- 独立レビューと承認を省いて証明だけを流す。選べるのは、利用者が省くことを許し、依頼の `review_policy.lightweight_unreviewed` が `true` のときだけ。対象が小さい・低リスクだという理由で、スキルの側から選ばない。
- 保証水準は `unreviewed_tool_proof` になる。独立レビューを経た `independently_reviewed_proof` と区別し、言い換えない。

## 計画の承認

利用者が方針を述べていない実コードの検証では、必ず承認が要る。要るのは、`out/plan.json` の `review_policy` が軽量パスでなく、`stages` に `pre_plan` を持つ計画。

1. `pre_plan` のレビューが揃い、全て `成り立つ` になってから、仕様・具体例・注釈（型・事前条件・事後条件）と計画を利用者に見せ、明示の承認を求めて待つ。否認や曖昧な返事は承認でない。
2. 承認を得たら `formal-method-core approve-plan` に `state_dir` と承認の時刻 `approved_at` を渡す。司令塔が自分の判断で呼ばない。
3. `approve-plan` は承認を `out/approval.json` に、今の計画の指紋と結んで書く。計画かモデルが変われば承認は効かず、`run-checks` が拒むので、1 からやり直す。

## loom の run の中の順

手 1 の design には、次のものも単位の `paths` に入れるよう `hint` で渡す。担当は受け持ちの外を書けないので、後からは足せない。

- TypeScript の証明ファイル（`<名前>.proof.lean`）。
- goal が求めるときの CI の設定（[CI への組み込み](#ci-への組み込み)）。

続けて手 3 の中で、次の順に流す。承認の要らない計画になる依頼（軽量パスなど）なら、4 から始める（implement の台帳がまだ無ければ、`--annotate-only` を付けずに `init` する）。

1. implement を `--annotate-only true`（`init` か `config`）にして `blocked`（`cause: "annotate_only"`）まで回す。担当は注釈と具体例だけを書き、在る関数の本体を変えない。証明ファイルは、この時点では中身の無い置き場だけを作る。無いと fm-model がモデルを確定できない。
2. fm-run を、loom の stateDir の `out/fm-run/<run_id>` を `state_dir` にして、[計画の承認](#計画の承認)の 1 まで流す。同じ対象の前の run が黒板にあれば（段の 2 周目など）、`previous_state_dir` に渡す。注釈の誤りでレビューが `成り立たない` か、利用者が承認しなければ、implement を注釈だけの設定のまま `rework` し、新しい `run_id` でこの手順をやり直す。
3. 承認を待つ間は、loom の `next` も `record-hand` も呼ばずに利用者へ返す。`--hold` は使わない（事項を保留にするだけで、`next` は次の手を返す）。承認を得たら `approve-plan` を呼ぶ。
4. implement を `config --annotate-only false` にして `complete` まで回し、本体を書く。
5. 新しい `run_id` で fm-run を流す。前の run があれば `previous_state_dir` に渡す。本体が変わると対象の指紋が変わるので、計画のレビューと承認はこの run でもう一度要る（待ち方は 3 と同じ）。対象が 1 つも変わっていなければ、前の run の段 5 から続ける。`out/inventory.json` を書く前に止まった run は `previous_state_dir` に渡せないので、新しい run を始めずに再開する。
6. 証明が通らなければ、実装の欠陥は implement の `rework` で直して 5 に戻る。通ったら loom の `record-hand` で手 3 を確定する。

確定した後に対象が変わった run の結果は、loom の報告が使わず、理由を開示する。その時は 5 からやり直す。

## CI への組み込み

- 固定した goal が CI への組み込みを求めるときだけ、CI の設定ファイルを設計の単位の `paths` に入れ、足すコマンドを単位の設計に書く。担当は設計のとおりに足す。
- それ以外では、どのスキルも CI の設定を変えない。独立レビューを経た証明の `code_target.ci_command`（fm-model が書く）は、loom の報告が組み込みの候補として開示する。
- CI に足すコマンドと `ci_command` は、証明が通らなければ 0 以外で終わるものにする。`run-checks` は、証明の失敗（`proof_failed`）でも、対象が変わって検査を流さないとき（`skipped`）でも 0 で終わり、CI を止めないので使わない。検証器を直接呼ぶ。
  - Rust の例: `verus --crate-type=lib --no-cheating <file>`。`allowed_assumptions` に前提があれば、Verus がその前提も拒むので `--no-cheating` を外す。
  - TypeScript の例: Lake プロジェクトのある repo で `lsc check --backend=lean <file>`。証明の成否は `lake build` の終了コードだけで見るので、証明ファイルが既定のビルド対象に入っていないときと、`sorry` が警告で済むときは、証明が通っていなくても 0 で終わる。証明ファイルを既定のビルド対象に入れ、`sorry` を失敗にする設定がある repo に限る。本文に `lean` 以外の `//@ backend` があるファイルも、検査を飛ばして 0 で終わるので使わない。
- **限界**: 検証器の直接の呼び出しは、`run-checks` が行う、宣言していない前提・追加の公理の照合と、`entry_symbol` の関数が証明されたことの確認を含まない。`lsc check` では、`run-checks` が変換の前に行う、受ける構文の範囲の検査と、読まない注釈の拒否（`lsc` の既定は警告だけ）も含まないので、`run-checks` なら `unsupported_syntax` で拒む本文を通しうる。
