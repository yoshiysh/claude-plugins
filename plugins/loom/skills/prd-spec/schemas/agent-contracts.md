# agent 間の入出力契約

**目次**: [共通の約束](#共通の約束) · [W のファイルと書き手](#w-のファイルと書き手) · [決定の台帳](#決定の台帳) · [不変条件の kind](#不変条件の-kind) · [現物と既存実装の扱い](#現物と既存実装の扱い) · [§intake](#intake) · [§surveyor](#surveyor) · [flow.json の形](#flowjson-の形) · [flow.json の機械](#flowjson-の機械) · [§flow-framer](#flow-framer) · [§resolver](#resolver) · [§resolver-verifier](#resolver-verifier) · [§flow-check](#flow-check) · [§writer](#writer) · [着手できるかの表](#着手できるかの表) · [監査役の共通節](#監査役の共通節) · [§implementer](#implementer) · [§grounding](#grounding) · [§cross-doc](#cross-doc) · [§structural（doc_check が生成する finding）](#structuraldoc_check-が生成する-finding)

各 agent が読むファイル・書くファイル・返す値の正本。役割と責務の境界は `schemas/role-map.md` を正とする。
`agents/*.md` は振る舞いを書き、形はここを指す。

## 共通の約束

- **入力はパスで受け取り、返り値は小さく保つ。** 返り値に載せるのは、script が次の段の分岐に使う件数・ID・
  digest と、doc_check の stdout をそのままだけである（`stdout_fnv` の照合は references/workflow-io.md §6）。文書の本文や JSON の全量（flow の本体も）を返すと、script を
  経由して next_args と次の agent のプロンプトに載り、司令塔がそれを打ち直す（why は `references/workflow-io.md` §1）。
  中身は W のファイルに書く。
- **書いてよいのは、下の表で自分が書き手になっているファイルだけ。** 他のファイルは別の役が所有しており、
  そこを書き換えると、その役の検証の前提（sha256・digest の照合）が崩れる。作業用の script や一時ファイルは、
  プロンプトの「作業用ディレクトリ」（`W/tmp/<label>/`）にだけ置く（表の `tmp/<label>/` の行）。環境が案内するセッションの
  scratchpad もこれに代わらない: W の外は検査にも片付けにも乗らず、並列の agent が同じ名前を使って上書きし合う（実測: 並行した
  grounding と implementer が scratchpad の同じ `flow.txt` に書いた）。
- **台帳は `doc_check put` / `del` でだけ書く。** 台帳は、下の表で「put で書く」とした JSON である。丸ごと読んで
  書き戻すと、途中で失敗したときに再実行の結果が変わる。そのため復元点としての控えが要るようになる（W に置く控えは、put・del と段 4・7 の `backup` が段の
  token ごとに取る `tx/<token>/*` だけで、agent は控えを作らない）。put は同じ
  入力なら何度流しても同じ結果になるので、失敗したら同じコマンドを流し直せばよい。
  - 書くとき: `node <SKILL_DIR>/scripts/doc_check.mjs put --ledger <台帳> [--doc <文書キー>] --token <token> --workspace <W>` の
    標準入力に `{ "<配列名>": [要素…], "<スカラー名>": 値 }` を渡す（heredoc で渡せば引用符を逃がさずに済む）。入力をファイルに
    置くときは作業用ディレクトリに置いて `--input <パス>` で渡す。put は書けたらそのファイルを消し、拒否したら残す（直して同じコマンドを
    流し直す）。作業用ディレクトリの外のパスは拒否する。
    新しいキーの要素は末尾に足される。要素を消すときは `del --ledger <台帳> --ids a,b`（配列が 2 つ以上ある台帳は
    `--collection <配列名>` も）。`--ledger` にはファイル名ではなく台帳の名前を渡す。名前・配列・キー・欄は
    `describe` の stdout で見る（正本は doc_check の `LEDGERS`。実装を読まない）。
  - put・del の `--token` は、プロンプトの「トークン:」の値にする。token の無い put・del は何も書かずに exit 1 で終わる。
    doc_check は token ごとに段の入口の台帳の控えを取り、blocked の後の同じ段の再実行はそれで止まった run の書き込みを取り消してから
    始まる（references/workflow-io.md §3）。別の値を付けると、形が違うか後の段の token の控えがあれば何も書かずに exit 1 で終わり、
    そうでなければ取り消されずに残る。
  - **put の意味（どの台帳でも同じ）**: キーが同じ要素には、送った最上位の欄だけがその場で上書きされ、送らなかった
    欄は元の値のまま残る。変える欄だけを送ればよい（要素を丸ごと送り直すと、読み違えた欄や送り忘れた欄で既存の値を
    壊す）。欄を消すときは、その欄に `null` を送る。送らないだけでは消えず、古い値が黙って残る。スカラーも同じで、
    `null` で消える。型や `ruling` を変えて、その型が持てない欄が残る put は、`LEDGERS` の欄の条件で拒否され、
    消すべき欄の名前がエラーに出る。例外は `LEDGERS` で `groupBy` とした配列（meta の `trace`）で、1 つのキーに複数の行があって
    行を区別できないので、同じキーの行の組を丸ごと置き換える。
  - put は引用を `input.md`・回答・`evidence` のファイルと逐語で照合し、1 件でも合わなければ何も書かずに
    exit 1 で終わる。照合の script を自作しない。
  - put 以外で書いた台帳は正規形から外れ、それを読む doc_check のモードがすべて exit 1 で止まる。
- **台帳の読み方は下の表が決める。** 「全件」の役は、自分の節の入力とプロンプトの「根拠一式」の行に挙がる台帳を
  全件読む。整形された台帳は 1 回の Read に入らないので、`view --ledger <台帳> [--fields <欄,…>]` が `checks/` に書く欄ごとに 1 行の
  ファイルを offset/limit で Read する（`--fields` はキーと挙げた欄だけを残す。台帳の写しを自分で作らない）。それ以外の読みは、プロンプトが渡した ID を `get --ledger <台帳> --ids <ID,…> [--fields <欄,…>]` で引く。「全件」の役も、
  入力の外の台帳（verifications・routes など）はプロンプトが get のコマンドを添えた ID だけを引く。丸ごと Read すると台帳の全件が以後の
  全ターンに載り続ける（実測: resolutions.json は 364K）ので、全件は表で要ると決めた役に限る。get は要素を加工せずに返し、無い ID を
  `missing`、stdout の上限に入らなかった ID を `over_budget` に出す（`--fields` で欄を絞るか、ID を分けて読み直す）。`--ids` の一覧だけで
  上限を超えるときは、何も返さずに exit 1 で終わる（ID を分けて読み直す）。
- **`input.md` は、表で「grep」とした役だけが `grep -n` で該当の行と前後の行を読んでよい。** 「grep」にしてよいのは、見ない行を全文で読む役が
  右端の列にいる役だけである（見ていない範囲を黙って「問題なし」にしないため）。
- **どの trace も引かない決定・裁定は、根拠一式を全件読む監査役が見る。** get で読む役は渡された ID とそれが引く ID しか見ないので、
  どの文書にも届かなかった決定・裁定に気づけない。どの観点が指摘にするかは「### 観点の守備範囲（排他）」の表が決める。

  | 役 | input.md | 台帳 | grep・get の役が見ない部分を見る役 |
  |---|---|---|---|
  | intake | 全文（依頼のすべての文から決定と未決を起こす） | 全件 | — |
  | surveyor | 全文（事実の targets を依頼文の名前に揃える） | 全件 | — |
  | flow-framer | 全文（流れを依頼に対して閉じる） | 全件 | — |
  | resolver | grep | get（プロンプトの ID と、その要素が引く ID。flow.json を書く呼び出しは flow.json を全件） | resolver-verifier（input.md）、監査役（台帳） |
  | resolver-verifier | 全文（引用の逐語と、出典が要素を支えるかを照らす） | get（プロンプトの ID、`doc_check flow` の stdout の未検証の要素、それらが引く ID） | 監査役（台帳） |
  | flow-check | 読まない | 読まない（doc_check の stdout だけを返す） | — |
  | writer | 全文（依頼の文から項目を書く） | 全件（初稿も改稿も。単位の文書は依頼と流れと決定の全体から書かれる） | — |
  | implementer | 全文 | 全件（writer と同じ根拠。根拠が writer より少ないと、writer が決定の `why` や flow から正しく書いた記述を「根拠が無い」と誤って指摘する。実測で 3 件） | — |
  | grounding | 全文（文の根拠を依頼の全体に照らす） | 全件（implementer と同じ理由） | — |
  | cross-doc | 全文（依頼に対する範囲の欠落と逸脱を見る） | 全件（implementer と同じ理由） | — |
- **1 つのファイルを現行として、その場で更新する。コピーと版管理をせず、全文を作り直さない**（`.bak`・`pre*`・
  版の番号を付けたファイル名・W の外への写し・全文の再生成）。台帳は put、文書は Edit で、変える箇所だけを変える。
  - 控えが残ると、どれが現行か分からなくなる。他の役がそれを雛形として読む（実測: resolver が intake の
    `tmp/gen.py` を読んだ）。
  - W の外の写しは、所有表にも検査にも乗らない。
  - 全文を作り直すと、既存の記述を削る圧力が働かず、文書が単調に肥大化する（実測: 別のスキルで、計画の JSON を毎回
    全文で作り直したら 19K 字から 48K 字に膨らんだ）。
  - 戻す手段は、台帳なら put の冪等性、文書なら doc_check の `snapshot` と `diff` が持っている。
- **生成物（台帳・flow・meta・findings・文書）に、版・経緯・改稿メモ・指摘への対応・棄却の経緯を書かない。**
  判断の記録は resolutions（裁定）と commit / PR に置く。経緯が混ざると、どれが現行の値か読み手が区別できず、
  読むたびに文脈を消費し、検証者の攻撃面が広がる。put は自由記述の欄にある工程の印（段・ゲート・指摘の ID）を拒否する。
- **1 つの事実・決定は 1 か所にだけ書き、他は ID で参照する。** 単位ごと・文書ごとの成果物に、共通の目的・
  制約を写さない。写しは片方だけ直されて食い違う。
- **型（欄・節）は、この契約と `references/document-structure.md` が決めたものだけを使う。** 新しい欄や節は、
  既存の欄で扱えない理由があるときだけ足す。自由な欄に何でも書けると、経緯や重複がそこに溜まる（実測: flow の
  `closure` に回答の反映の経緯が追記され続けた）。put は台帳の型の外の欄を拒否する。
- **必要最低限で書く。** 書くのは読み手の判断に効くことだけで、why も判断を左右するところにだけ書く。直すときは
  追記ではなく統合・削除で直す。肥大化は読み手の文脈を消費し、検証者の攻撃面を広げ、更新の不整合を生む。字数の
  上限は置かない（数値に当てはめると、要る記述を削るか、要らない記述で埋める方向に働く）。
- **台帳の sha256 は `doc_check sha --ledger <台帳> --workspace <W>` の stdout の `sha256` で取る。** writer が読んだ版と
  verifier が検証した版を、script が文字列比較で照合するため、全員が同じ取り方をする。値はファイルの
  `shasum -a 256` と同じで、まだ無い台帳は空の台帳（put が書く正規形）の値になる（段 3 で open も組も 0 件のとき、
  resolutions.json はまだ無いまま検証が始まる）。
- **doc_check は `node <SKILL_DIR>/scripts/doc_check.mjs <mode> --workspace <W> …` で実行する。** 結果は
  `W/checks/` に書かれ、stdout には件数・digest・パスが 1 行の JSON で出る。実装を読む必要は無い。
- **この契約は、プロンプトの `contract` が出す節で読む。** 役ごとに読む節の正本は doc_check の `CONTRACT_SECTIONS` で、`contract` は
  その節をこのファイルから逐語で出す（Bash の出力の上限ごとに `--part` で分かれるので、プロンプトの挙げる全部を同じターンに並べて実行し、
  stdout をつなげて読む）。このファイルを丸ごと Read し直さない（読んだ分が以後の全ターンに載り続ける）。役のファイルが出された節の外の節を
  指したときだけ、その見出しを Grep で探して節だけを offset/limit で Read する。
- **`references/` は指された節だけを読む。** 見出しの行を Grep で探し、その節を offset/limit で Read する。
  350 行を超えるファイル（`prd-and-spec.md`・`document-structure.md`）を全体で Read すると読み込みの gate に
  止められ、通っても読んだ全文が以後のターンすべてに載り続ける。
- **entry が `existing` のとき、既存の本文には trace が無い。** 既存の本文はそれ自身を原本として扱い、trace を付けるのも
  根拠の有無を見るのも、このランで書いた・変えた文だけにする。既存の記述に同じ物差しを当てると、既存の記述が大量に
  捏造と判定され、本物の指摘が埋もれる。
- 文書のキーは `<kind>/<topic>`（例 `requirements/auth`）、ファイルは `W/<kind>-<topic>.md`。キーをファイル名に
  使うときは、英数字・`.`・`_`・`-` 以外の並びを `__` に置き換える（`requirements__auth`。doc_check と同じ変換）。

## W のファイルと書き手

この表の 1 列目（バッククォートで囲んだパターン）が、W に置いてよいファイルの正本である。`<…>` はドットを
含まない 1 つの名前、`*` は 1 階層の任意の名前を表す。ただし文書と meta（`requirements-`・`specifications-` で
始まるファイル）は、`plan.json` の `docs[].key` から導いた名前だけを置いてよい（パターンでは、版名を付けた写しと
正当な topic を区別できない）。doc_check の `snapshot`・`tree-digest` はこの列と `plan.json` を実行時に読み、
合わないファイルと `tmp/` に残ったものを `checks/<label>.stray.json`（tree-digest は `checks/tree-digest.stray.json`）に書いて、stdout の `stray` に件数とパスを出す
（`plan.json` が無ければ止まる）。書き手の所有そのものは強制されないので、守られなかったときに何で気づくかを右端に書く。

| ファイル | 書き手 | 形 | 守られなかったときの検出 |
|---|---|---|---|
| `input.md`、`answers/g<n>.md` | 司令塔（依頼者の言葉を逐語で書くだけ） | テキスト | — |
| `precedent.json` | 司令塔（`[SKILL_DIR]/scripts/precedent.py list` の出力をそのまま） | `{ "paths": ["過去の decisions.json / verifications.json の絶対パス"] }`。旧い形式のランを変換したものは、`legacy: true` の decisions.json と、依頼者の回答を逐語で写した `answers.md` になる（検証を通っていないので verifications.json は無い。回答を引くときは ref を `<パス>#L<行>` にする） | — |
| `decisions.json`、`plan.json` | intake（decisions の事実と `surveyed` は段 1 の surveyor）。decisions は put で書く。plan.json は Write で書く（段 1 の差し戻しでは書き直す）。段 1 の後は誰も書かない（決定の追加と置き換えは resolutions に置く） | [決定の台帳](#決定の台帳)・[§intake](#intake) | 検証の put（`--expect-decisions`）が、検証の途中で変わった decisions.json への合否の記録を拒否する |
| `open.json` | intake、flow-framer（追記だけ）。put で書く | [§intake](#intake) | — |
| `flow.json` | flow-framer（段 2、回答で組み直す 3b、裁定を反映する `<段>-settle`）。resolver は 3a・3a' で回答を当てる呼び出し（とその flow の差し戻し）だけで、他の resolver の呼び出しは書かない。put / del で書く | [flow.json の形](#flowjson-の形) | 生成者と verifier がそれぞれ実行した `doc_check flow` の `content_sha256` の照合 |
| `resolutions.json`、`routes.json`（段 6 で resolver が起動したときだけ） | resolver。put で書く | [決定の台帳](#決定の台帳)・[§resolver](#resolver) | writer が読んだ sha256 と verifier が検証した sha256 の照合 |
| `drift.json` | 段 9 の surveyor（`surveyor:9-drift`）。put で書く | [§surveyor](#surveyor) | — |
| `questions.md`、`questions.json` | `doc_check questions` の導出物。司令塔が実行する（形の検査 `--check` は、問いを出した resolver が返る前に行う） | [決定の台帳](#決定の台帳) | 導出物なので、手で直しても次の導出で上書きされる |
| `report.md` | `doc_check report` の導出物。司令塔が実行する | [§resolver](#resolver) | 導出物なので、手で直しても次の導出で上書きされる |
| `verifications.json` | resolver-verifier。put で書く | [決定の台帳](#決定の台帳) | writer が読んだ sha256 と verifier が検証した sha256 の照合 |
| `<kind>-<topic>.md`、`<kind>-<topic>.meta.json` | その文書を持つ単位の writer だけ。meta は put で書く（固定の文書の meta と、`<kind>-<topic>.tbd.json` のある文書の meta は、段 1 の入口の `doc_check reset` が `existing_docs` の `fixed` とその写しから書く。文書は司令塔が S0 で `doc_check place` で逐語で置く） | [§writer](#writer) | 段 8 の木全体の diff と writer の申告の照合 |
| `<kind>-<topic>.tbd.json` | 司令塔（S0 で、`doc_check place` が文書と一緒に、保存した文書の隣の `.tbd.json` を逐語で置く。誰も書き換えない。段 1 の入口の `doc_check reset` がこれを meta の `tbd` に写す） | `{ "tbd": [...] }`（要素は [§writer](#writer) の meta の `tbd`） | reset が形を検査し、合わなければ何も消さずに止まる |
| `<kind>-<topic>.audit.json` | doc_check の `coverage --record`・`place`・`reset` | [監査の台帳](#監査の台帳) | — |
| `findings/r<n>-<役>-<文書>.json` | 各監査役（自分のファイルだけ） | [監査役の共通節](#監査役の共通節) | — |
| `checks/*` | doc_check。`audited-*` の snapshot は監査役だけが保存する | doc_check の出力 | `audited-*` は保存時の digest を script が持ち、diff の `--expect` で照合する |
| `tx/<token>/*` | doc_check（put・del が token の下の最初の書き込みの前に台帳の控えを取り、段 4・7 の writer の前に `backup` が文書の本文の控えを取り、`restore` が戻して消す。新しい token の最初の書き込みが他の token の控えを消す。段 1 の入口の `reset` が全部消す） | 台帳か本文のバイト列（`<ファイル>.pre`）か、token の下で作られた印（`<ファイル>.absent`） | — |
| `tmp/<label>/` | その label の呼び出しの agent だけ。片付けは doc_check が持つ（put の `--input` は書けたら消え、監査の `snapshot --sweep` が `--live` に無い label のディレクトリを、run の後の `report` が残りのすべてを消して `swept` に出す）ので、agent は消さない。他の label の tmp は読まない | 作業用の script・一時ファイル | 消えるまでは `snapshot`（`--sweep` なし）と `tree-digest` の `stray` に出る。消したものは `swept` に出る。役と段の組ではなく label で分けるのは、同じ波の writer や文書ごとの監査役が同じ役・同じ段で並列に動き、片方の後片付けが他方の作業中のファイルを消すからである |

見ていない範囲: W の外、`--live` に挙げた label の `tmp/<label>/`（`report` を導出しない止まり方の run では、最後の監査の snapshot の後に動いた label のものが残る）、`plan.json` に載った文書の中身（中身は snapshot と
監査が見る）。`questions` の 2 ファイルは、1 本目の rename の後に 2 本目が落ちると片方だけが新しくなる
（同じコマンドを流し直せば両方そろう）。

司令塔は decisions・resolutions・answers の中身を起草しない。依頼者の言葉と agent の出力を、そのまま運ぶ。

## 決定の台帳

決定の台帳は、`decisions.json` と、`resolutions.json` のうち `verifications.json` で合格したものを合わせたもの
である。`supersedes` で置き換えられた決定は無効で、script が無効な ID の一覧を writer と監査役に渡す。

**decisions.json**（intake が書く。`source: fact` の決定と `surveyed` は surveyor）

```json
{
  "decisions": [
    {
      "id": "D-001",
      "topic": "何についての決定か（1 行）",
      "value": "決めた内容",
      "why": "なぜこの値か。source が input なら依頼文のどの記述か、default なら 上位互換 / 正しさ不変 / 標準的選択 のどれか",
      "source": "input | default | precedent | fact",
      "quote": "source が input のとき。input.md に実在する文字列をそのまま写す",
      "ref": "source が precedent のとき。<precedent のパス>#<ID>",
      "evidence": "source が fact のとき。現物の行（resolutions の evidence と同じ形）",
      "layer": "要求 | 手段",
      "targets": ["この決定が関わる流れの要素・状態の名前（例 F-002、承認の主体）"],
      "reversibility": "変えるとき何を直せばよいか（1 行）",
      "kind": "invariant（下の定義に当たるときだけ）"
    }
  ],
  "surveyed": [{ "path": "現物のファイルの絶対パス", "decisions": ["D-…"], "none": "事実が無い理由" }]
}
```

- `source: fact` は現物の事実で、`surveyed` とともに surveyor が書く（§surveyor）。事実どうしは同じ現物の別の行なので conflicts の組に
  しない。依頼文と食い違う事実は、事実でない決定との組から問いになる。

- `layer` は decisions と resolutions で同じ欄であり、intake も resolver も `references/prd-and-spec.md` §11.4 の定義で
  値を選ぶ（ここに定義を置くと、課された設計制約の扱いが決定の出所で分かれる）。writer は `手段` の決定（名指しされていない手段）を要求文書に書かない。名指しされた手段の扱いも同じ §11.4 が正。
  `references/prd-and-spec.md` §5「書きすぎとは何か（上限）」が書かないとする内部の実現の選択は、現物が定めていても決定にも未決（open）にもしない。
- `targets` は doc_check の `conflicts` が「同じ target を持つ決定どうし」「target が流れの要素の id か label と
  一致する決定と要素」「回答が当たった問いと、`targets` か選んだ候補の `flow_refs` が重なる回答・決定」の組を列挙するのに使う。名前が揃わないと組が見つからず、矛盾が初稿まで残る。
  問いは `targets` が必須（put が検査）。組の裁定（回答が当たっても）と `answered_by` は組に入れない（裁定のたびに組が増える）。
- `kind` は「## 不変条件の kind」が正。

**resolutions.json**（resolver が書く）

```json
{
  "resolutions": [
    {
      "id": "RS-001",
      "about": { "open": "O-001" },
      "ruling": "question",
      "value": "決まった内容（question は回答が当たってから）",
      "why": "裁定の根拠（1〜2 文）",
      "evidence": [{ "file": "/repo/src/approve.ts", "line": 42, "end": 43, "quote": "実在する文字列をそのまま" }],
      "supersedes": "D-003（決定を覆すときだけ）",
      "layer": "要求 | 手段",
      "targets": ["decisions と同じ意味"],
      "question": { "header": "表示の見出し", "text": "依頼者に見せる問いの文（1 論点・専門用語なし）", "searched": "依頼文のどこを探して答えが無かったか" },
      "options": [
        { "label": "案 A", "description": "選ばれたら何が変わるか（依頼者向けの短い文）", "flow_effect": "選ばれたら flow のどの要素がどこへ行くか", "decision_text": "選ばれたら value になる文", "flow_refs": ["F-003"], "follow_up": [] },
        { "label": "案 B", "description": "選ばれたら何が変わるか（依頼者向けの短い文）", "flow_effect": "選ばれたら flow のどの要素がどこへ行くか", "decision_text": "選ばれたら value になる文", "follow_up": [] }
      ],
      "answer": { "path": "answers/g1.md", "quote": "回答の該当箇所を逐語で" }
    },
    {
      "id": "RS-002",
      "about": { "tbd": "TBD-RAUTH-002" },
      "ruling": "hold",
      "why": "価値の判断だが、依頼者に聞ける回数の上限に達した",
      "hold": { "rule": "〜の裁定が下るまで、…してはならない", "issue_draft": "Issue の本文案", "item_ids": ["その論点に触れる項目 ID"] },
      "upstream_revision": "上位文書（固定の文書・ラン外の文書）の改訂が要るときだけ、その改訂の文案"
    },
    {
      "id": "RS-003",
      "about": { "domain": "personal_data" },
      "ruling": "answered_by",
      "value": "該当",
      "why": "回答で個人のメモを取り込むと分かったため、保持期間と削除を要求カテゴリにする。",
      "evidence": [{ "file": "/repo/answers/g1.md", "line": 2, "quote": "個人のメモを取り込む" }],
      "supersedes": "D-018",
      "domain_assessment": { "aspect": "personal_data", "initial_verdict": "非該当", "superseded_categories": [], "verdict": "該当", "required_categories": ["保持期間と削除"] }
    }
  ]
}
```

- `about` は裁定の対象で、`{open}` / `{pair: [a, b]}`（conflicts の組）/ `{finding}` / `{tbd}` /
  `{verification}`（3v で不合格になった決定・要素の ID）/ `{domain: <aspect>}`（後段のドメイン再評価）のどれか 1 つ。
- **後段 domain assessment の正本・phase・検証**: 初期 `plan.domain` は intake が読んだ入力に対する不変の記録であり、その後の有効状態は `about: {"domain":"<aspect>"}` の resolution 1 件が持つ。
  resolver は段 3a・3a' の回答反映で初期 verdict を変える具体的な信号が現れた観点だけを評価し、段 3b で回答から組み直した flow に新しい信号が見つかれば同じ軸の ID を更新する。新しい信号が無い軸は変更しない。
  `domain_assessment` は `{aspect, initial_verdict, superseded_categories, verdict, required_categories}` とする。`aspect` は `about.domain`、`initial_verdict` は初期 `plan.domain.verdict`、
  `superseded_categories` はその初期 domain decision ID に紐付いた `plan.required_categories.name` の一覧、`verdict` は回答に基づく有効判定、`required_categories` はその判定の有効カテゴリとする。
  `該当` でもカテゴリが無ければ `required_categories: []`、`非該当` は必ず空配列にする。`value` は `verdict` と一致させる。初期 decision があれば `supersedes` にその ID を入れ、
  初期 decision とそこに紐付く categories を無効化する。初期 `未評価` では `supersedes` と superseded categories は空にする。根拠は `answers/g<n>.md` の逐語引用で、所有表にある回答ファイルだけを受け付ける。
  `doc_check put` は初期 verdict・decision・categories と evidence の一致を検査し、resolver-verifier は signal・有効 verdict・カテゴリ導出を検証する。
  有効な必須カテゴリは、初期 `plan.required_categories` から `supersedes` が指す初期 domain decision に紐付いたカテゴリだけを除き、後段 `domain_assessment.required_categories` を加えて導く。その他の初期カテゴリは維持し、後段カテゴリが空でも除外したカテゴリを戻さない。この集合の導出と supersession はここを正とする。writer と cross-doc はこの有効集合を使う。
  有効カテゴリの実現要件は §writer を正とする。cross-doc はその要件に従って文書の中身を検証し、詳細が開いた TBD として残るカテゴリは欠けとしない。
  domain assessment が 1 回修正された後も independent verifier が不合格にした場合は、question / hold に変換せず blocked にする。台帳の評価と不合格 trace は残し、writer に渡さない。
- ドメイン再評価は `question` ではない。適用評価で必要カテゴリを出す処理と、そのカテゴリ内の具体的な価値判断を分ける。後者を質問にする場合も、`question-policy.md` の条件を別途満たす。
- `ruling` は `answered_by` / `precedent` / `internal` / `measured` / `method` / `question` / `hold` のどれかで、意味と順序は
  `agents/resolver.md` が正。`answered_by` の `evidence` は回答のファイル（所有表の `answers/` の下）か `input.md` の行を 1 つ以上引く（put が検査する。合格した問いの回答を
  当てるときも、その問いの `answer` の行を引く。引かないと verifier が当てた回答を照合できない）。どの `ruling` がどの欄を持てるかは doc_check の `LEDGERS` の欄の条件が正で、put が
  検査する。回答が当たっても `ruling` は `question` のままにし、回答の前後は `answer` の有無で分ける（依頼者が
  決めた値と resolver が決めた値を、台帳の上で区別するため）。
- `evidence[].file` は絶対パスにする。put はそのファイルを開き、`line` 行目から `end` 行目（無ければ `line` 行目だけ）を
  改行でつないだ文字列が `quote` を含むかを照合し、読めない相対パスは拒否する。
- `options[].flow_refs` は、その候補が選ばれたら変わる flow の要素か状態機械の遷移（`T-`）の ID。put は flow.json に無い ID を拒否する。
- `options[].follow_up`（必須）は、その候補を選ぶと新しく決める論点の先読み（`references/question-policy.md`「## 問いをまとめる」）。
- 問いの文面の正本は `question` と `options` だけである。依頼者に見せる `questions.md`・`questions.json` は、ここから
  `doc_check questions` が導出する。候補の数は `doc_check questions` が検査する（選択式の表示の制約による）。
- `ruling: question` の採否・根拠・説明の条件は `references/question-policy.md` を正とする。この契約は格納欄を定め、`evidence` に出典を、`why` に裁定理由を、`question.searched` に回答を探した箇所を記録する。
- 回答を当てるときは、候補の選択でも自由記述でも、その問いの resolution に `answer` と `value` を足す（question の `answer` と `value` は
  両方あるか両方無いかで、put が検査する）。ID は変えない（writer の trace が回答の
  前後で同じ ID を指し続けるため）。
- 回答待ちの問いの正本は、`ruling` が `question` で `answer` の無い resolution である。同じ ID のまま問いに戻す（続きの問い・差し戻しで
  問いに変える）ときは、`answer` と `value` に `null` を送って消す。残すと台帳の上では回答済みのまま依頼者に聞き直すことになるので、
  `doc_check questions` はその問いを不合格にする。script は段の出口ごとに、自分の数えた回答待ちを §flow-framer の `flow --rulings` の
  `has_answer` と照合する（prd-spec.js の `questionsDrift`）。

**verifications.json**（resolver-verifier が書く）

```json
{
  "resolutions_sha256": "検証した resolutions.json の sha256",
  "decisions_sha256": "検証した decisions.json の sha256",
  "items": [
    { "id": "RS-001 | D-004 | F-007", "verdict": "pass | fail", "fail_kind": "prd-spec.js の FAIL_KINDS のどれか", "reason": "判定の根拠 1 行（pass にも書く）" }
  ]
}
```

- 同じ ID を再検証したときは、その ID の項目に put する。不合格から合格に変わったら `verdict` と `reason` を送れば、
  put が `fail_kind` を消す（`fail_kind` は `fail` だけが持てる）。
- `resolutions_sha256`・`decisions_sha256` は put が埋め、最後に検証した版の値になる。put には検証を始めたときに
  取った値を `--expect-resolutions`・`--expect-decisions` で渡す。今のファイルがその版と違えば、put は何も書かない
  （検証していない版の値を合格の記録に残さないため）。`F-` の項目には、put がその時点の流れの要素の digest を
  `digest` に入れる。
- `fail_kind`: `value_as_method` = プロダクトの価値の判断を方法論・先例・内部整合として決めた。実測・既存実装を
  「## 現物と既存実装の扱い」が許す範囲の外で価値の判断に使ったものも含む。`not_reproduced` =
  実測を再実行しても同じ証拠が出ない。`insufficient_grounds` = 出典が実在しない・支えていない。`mapping` =
  自由記述の回答の問いへの対応づけか、`answered_by` の依頼文か回答の当てはめがその文面から言えない。`decidable` = 回答待ちの問いか保持規則なのに、
  入力・回答・合格した裁定で値が決まる（前の 4 つは決めすぎ、これは決めなさすぎを落とす）。

## 不変条件の kind

`kind` は decisions・open・resolutions が持つ欄で、値は `invariant` だけである。入力が述べる「失わない・承認なしにしない」の規範
（振る舞いを縛る決定）に付ける。観点の該当判定は振る舞いを縛らないので付けない。どの台帳が持てるかと欄の条件は doc_check の
`LEDGERS` が正で、put が検査する。

- decisions: `quote` が要る。
- open: 不可逆な操作があるのに、何を失ってはならないかを依頼文が逐語で述べていない論点。intake が起こし、破壊的な工程を縛る
  不変条件が台帳に無ければ flow-framer も足す。kind の無い resolution が既に閉じた O- には付けられない（付けると、その resolution に
  差し替えた工程が縛りを失う）。
- resolutions: `kind` が `invariant` の O- を `about` に持つ resolution は `kind: invariant` を持つ。
- 覆された（`supersedes`）か検証に落ちた不変条件は縛りにならない。それを引く要素は `stale_refs` に出て、settle で差し替える
  （§flow-framer）。差し替え先は、覆した resolution が `kind: invariant` ならそれ、そうでなければ `kind: invariant` の O- を足してそれにする。

## 現物と既存実装の扱い

現物（対象リポジトリの実装・設定・既存文書）は将来の意図を持っていない。今の実装の扱いは plan.json の `purpose.mode`（§intake）で分ける。
分けないと、価値の判断が実測の顔で台帳に入り、要求文書が現行実装の説明書になる。

- as-is（今の実装を文書にする）: 現物の事実（`source: fact`）が「今どうなっているか」の根拠である。依頼文が今の実装を文書にすると指定した
  （`purpose.decision`）ので、`references/prd-and-spec.md` §11.1 の発生源の例外として、as-is の run では事実を発生源に数える。`layer` が `要求` の事実は要求文書、`手段` の事実は仕様書に書く。問いは、事実と依頼文・回答の食い違い
  （conflicts の組）と、機械のガードの穴・重なりから出る。
- to-be（あるべき形を書く）: 今の実装（`purpose.subject` の下）を本文の根拠にも問いの軸にもしない。監査役は現物と本文を照らさない。
  `measured` が決めてよいのは「今どうなっているか」という事実だけで、「今後どうするか」「失敗したら何をするか」を現物の挙動で決めない。
  要求文書では現物は根拠にならない。仕様書で根拠にしてよいのは次の範囲だけである。
  - 依頼者が「現状どおり」と答えた範囲。回答が根拠なので `answers` を引き、現物は引かない
  - 固定の要求文書が実行の手段を既存の実装に委ねている範囲。`measured` の `evidence` に、現物の行と並べて委ねている固定の要求文書の行も
    引く（subject の下の行だけを引く `measured` は put が拒否する）
  - 要求文書が決めていない手段を現物が 1 つに定めていても、それだけでは根拠にしない。候補によって依頼者がすることや見えるものが変わるなら
    価値の問いにする
- to-be で subject のある run は、収束した後に surveyor が文書と現物の食い違いを `drift.json` に書き、report が載せる（本文は変えない）。
- 仕様書だけを書く run（書く文書がすべて仕様書で、どれも `covers` で固定の要求文書を実現する）で価値の問いが出たら、固定の要求文書の
  抜けで、script は聞かずに止まる（prd-spec.js の `specOnly`、references/workflow-io.md §3 の `upstream_gap`）。

## §intake

入力: `W/input.md`、`W/precedent.json`（と、そこに並ぶファイル）、entry が `existing` / `expand` なら既存文書の
パス一覧。書くもの: `W/decisions.json`、`W/plan.json`、`W/open.json`。

**plan.json**

```json
{
  "targets": ["requirements", "specifications"],
  "purpose": { "mode": "as-is | to-be | unset", "subject": ["依頼文が名指した現物の絶対パス"], "decision": "D-020" },
  "docs": [{ "key": "requirements/auth", "concern": "認証と権限", "covers": [], "fixed": false, "decision": "D-010", "stateful": true }],
  "units": [{ "id": "U-1", "docs": ["requirements/auth"], "depends_on": [] }],
  "domain": [
    { "aspect": "irreversible", "verdict": "該当 | 非該当 | 未評価", "decision": "D-012", "revisit_when": "明示された削除・送信・公開の操作が追加されたとき" },
    { "aspect": "personal_data", "verdict": "非該当", "decision": "D-018" }
  ],
  "required_categories": [{ "name": "案件の言葉で具体化したカテゴリ", "decision": "D-012" }],
  "self_containment": { "decision": "D-015", "inline": ["文書に書くもの"], "reference": ["参照にとどめるもの"] }
}
```

- `docs[].covers` は仕様文書が実現する要求文書のキー。構造検査はこれで `ST-ORPHAN-REQ-` を問う要求文書を決める。`fixed: true` は固定の入力（`expand` の要求文書・
  ラン外の文書）で、どの単位にも入れない。
- `purpose` は書く文書の目的（「## 現物と既存実装の扱い」）。`subject` は依頼文が名指した既存の実装・設定のパス（無ければ `[]` で、mode は
  `to-be`）。`mode` は、依頼文が今の実装を文書にすると言えば `as-is`、あるべき形を書くと言えば `to-be`、決まらなければ `unset` にする（既定で
  埋めない。script が段 1 の後で依頼者に聞く）。`decision` は mode を決めた依頼文の逐語を `quote` に持つ `source: input` の決定で、`as-is` と
  subject のある `to-be` で要る。surveyor は mode に依らず subject の要素ごとに 1 体で読むので、1 要素の下のファイルが doc_check の
  `MAX_SURVEY_FILES` を超えれば細かいパスに分ける。要素はカンマを含まない。
- `docs[].stateful` は状態機械を持つ文書に `true`。機械の分け方と文書との対応は flow-framer が決める（「## flow.json の機械」）。
- `units[].docs` は doc_check の `MAX_UNIT_DOCS`（1）本まで。`depends_on` は先に書き終える単位の ID で、一方向にする。両方向に参照したく
  なるなら、共有するもの（状態・語・値）を機械か決定に置く。
- `domain` は `references/domain-analysis.md` §2 の観点ごとに 1 つで、`aspect` はそのキー。初期の `該当` / `非該当` は根拠のある `decision` を持つ。
  `未評価` は適用の有無を断定しない intake 時点の状態で、open や決定を作らず、再評価する具体的な信号を `revisit_when` に持つ。後段状態とカテゴリ置換の正本は「決定の台帳」の後段 domain assessment 規則とする。
  依頼文に観点の記載が無いだけでは `非該当` にせず、`未評価` を質問へ昇格させない。質問にする場合は `question-policy.md` の全条件を満たす別個の論点と、
  具体的な信号の逐語出典を resolution に残す。`irreversible` が該当なら、初期評価でも後段の評価でも、`kind: invariant` の決定か O- が要る（「## 不変条件の kind」）。

**open.json**

```json
{ "open": [{ "id": "O-001", "text": "決まっていない論点（1 論点）", "searched": "依頼文のどこを探して答えが無かったか", "by": "intake | flow-framer", "targets": ["decisions と同じ意味"], "kind": "invariant（「## 不変条件の kind」に当たるときだけ）" }] }
```

返り値（`plan_check` は、返る前に最後に実行した doc_check `plan` の stdout を加工せずに。指摘があれば script が prd-spec.js の
`MAX_CHECK_REWORK` を上限に差し戻し、直らなければ段 1 で止まる。stdout の `units` と `purpose`（mode と subject。形が崩れていれば mode は
`null`）は plan.json の写しで、script の writer の単位と目的はここからだけ入る（形が違えば差し戻す）。段 2 の flow-framer が実行した `plan` の `content_sha256`・`covers`・`units`・`purpose` のどれかが違えば、
plan.json が検査の後に書き換えられたとして段 1 で止まる）:

```json
{ "plan_check": "{\"findings\":0,\"path\":\"checks/plan.json\",\"digest\":\"…\",\"content_sha256\":\"…\",\"covers\":{\"specifications/auth\":[\"requirements/auth\"]},\"units\":[{\"id\":\"U-1\",\"docs\":[\"requirements/auth\"],\"depends_on\":[]}],\"purpose\":{\"mode\":\"to-be\",\"subject\":[]}}" }
```

## §surveyor

subject の要素ごとに 1 体ずつ順に起動する。purpose の mode が as-is のときは段 1 の intake の後、to-be で subject のある run では段 9 である。
読むもの: プロンプトの現物、`W/input.md`、`W/plan.json`、`W/decisions.json`（段 9 は書き終えた文書も）。

- 段 1: 現物を読み、外から観測できる事実を `source: fact` の決定として put で書く（形は「## 決定の台帳」）。`evidence` は現物の行の逐語で、
  put が照合する。`value` は evidence の行から言える範囲に留める（段 3 の verifier が照合する）。`layer` は `references/prd-and-spec.md` §11.4 で
  付け、§5「書きすぎとは何か（上限）」が書かないとする内部の選択は事実にしない。`targets` は依頼文の決定・流れの要素と同じ名前にする（揃わ
  ないと、意図と違う所が conflicts の組にならない）。
- 段 1 の網羅: 受け持った要素の下のファイルごとに `surveyed` に 1 行を書く（事実の決定の ID か、事実が無い理由の `none`）。返る前に
  `doc_check survey --subject <要素>` の指摘（`ST-SURVEY-`）を 0 件にし、最後の stdout を加工せずに `survey_check` に入れて返す。
  survey が数えるのは git の追跡・未追跡のファイルで、`.gitignore` に当たるものと隠しファイルは外して stdout の `excluded` に数を出す（`ignored_entries` は丸ごと外れたディレクトリを 1 と数える）。
- 段 9: 書き終えた文書の項目と現物を照らし、食い違いを `drift.json` に put で書く（evidence は現物の行で、put が照合する）。本文は変えない。
  返る前に `doc_check drift` を実行し、stdout を加工せずに `drift_check` に入れて返す。

**drift.json**（段 9）

```json
{ "drift": [{ "id": "DR-001", "doc": "specifications/run", "item_id": "SP-RUN-003", "statement": "何が食い違うか（1 文）", "evidence": [{ "file": "/repo/src/run.py", "line": 1, "quote": "SLOTS = 2" }] }] }
```

- 見ていない範囲: 網羅は subject の下のファイル単位で、1 ファイルの中の読み残しは doc_check が見ない。

## flow.json の形

flow.json の形の正本。書くのは flow-framer と、回答を当てる resolver（3a・3a'）で、resolver-verifier が出典と欄の選択を検証する。
欄の閉集合（`inputs[]` のキーを含む）と型ごとの欄の条件の正本は doc_check の `LEDGERS` で、put と台帳を読むすべてのコマンドが
保存済みの全要素を検査し、合わない要素があれば止まる（直し方は止まったときの stderr）。

```json
{
  "elements": [
    { "id": "F-001", "type": "input", "kind": "外から入るもの", "label": "添付の依頼書", "next": ["F-002"], "source": { "input": "依頼文の逐語" }, "obtain": "may_fail" },
    {
      "id": "F-002", "type": "decision", "kind": "判断", "label": "対象外の依頼か", "source": { "decision": "D-004" },
      "inputs": [{ "name": "依頼の種類", "values": ["文書", "コード", "読めない"], "from": "F-001", "unknown": "読めない" }],
      "cases": [
        { "when": { "依頼の種類": "文書" }, "branch": "対象内", "source": { "decision": "D-004" } },
        { "when": { "依頼の種類": "読めない" }, "branch": "対象外", "source": { "open": "O-004" } },
        { "when": { "上記以外": true }, "branch": "対象外", "source": { "decision": "D-004" } }
      ],
      "branches": [{ "value": "対象外", "next": "F-009" }, { "value": "対象内", "next": "F-003" }]
    },
    { "id": "F-009", "type": "output", "kind": "返すもの", "label": "対象外の旨の 1 文", "source": [{ "input": "…" }, { "open": "O-004" }] }
  ],
  "kinds": [{ "name": "判断", "definition": "値によって次の工程が変わる要素" }],
  "closure": "一覧の外に要素が無いと言える根拠（確かめたことと推測を分けて書く）"
}
```

- `id` は `F-<連番>` で一意。`type` は `input` / `step` / `decision` / `output`。`kind` は `kinds[].name` のどれか。
- `decision` は `branches` に 2 つ以上の `{ value, next }` を持つ。それ以外は `next`（行き先 ID の配列）を持ち、
  `output` だけが行き先を持たなくてよい。どの要素にも `input` から辿り着ける。
- `decision` は判定表として `inputs`（1 つ以上の `{ name, values, from, unknown }`。`from` はその値を作る上流の要素の ID）と
  `cases`（`{ when, branch, source }`）を持つ。`when` には `inputs` のすべての `name` を書き、値は宣言した値か `*` にする。
  `{ "上記以外": true }` の case は、他の case に当たらない組み合わせをすべて受ける。`branch` は `branches` の `value` の
  どれかで、どの枝も 1 つ以上の case から選ばれる。doc_check `flow` は、欠けた組み合わせ・重なり・宣言外の値を文書の判定表と
  同じ関数で検査する。
- `source`（要素と case。必須）: `{input: 逐語}` / `{decision: D- か RS- の ID}` / `{open: O- の ID}` のどれか、または複数の配列。
  case の `source` も verifier の検証対象で、要素の digest は `cases` を含む。
- `obtain`（`input`・`step`）: その要素自身の処理が値を得られないことがあるか。値は `always` / `may_fail`。`may_fail` の要素は、
  失敗が値になる場所を次のちょうど 1 つにする（無いか両方なら `ST-FLOW-FAIL-UNHANDLED-`）。失敗の下流への伝播は計算しない。
  仕様書を書かないラン（plan.json の `units` に仕様書が無い。doc_check の `doc` と同じ材料）では、依頼者が述べていない失敗の扱いは
  発生源が無く仕様書の範囲なので flow に置かなくてよい（無くても指摘しない）。置くなら次のちょうど 1 つにする。
  - (a) 直後の成否の判断: `next` が 1 つの `decision` D だけで、D の `inputs` に `from` がその要素で `unknown` を持つ入力がある。
    D と、D の失敗の枝の行き先から `next`・`branches` で辿れる `decision`（その要素に戻った先は次の試行なので含めない）では、
    その要素を `from` にする入力が `unknown` を持つ（`ST-FLOW-INPUT-UNKNOWN-`）。成功の枝の先では要らない。
  - (b) `on_fail: { as, source }`: `as` は値が得られないときに下流へ渡す空でない値（`ST-FLOW-ON-FAIL-AS-`）、`source` はその扱いの
    出典（`{input}` か `{decision}`）。その要素を `from` にする入力は `values` に `as` を含む（`ST-FLOW-INPUT-ON-FAIL-`）。
- 要素 X の失敗の枝: D の枝のうち、`from` が X の入力の `unknown` の値を `when` に書いた case が選ぶ枝。
- `unknown`（`inputs[]`）: 得られないときに当たる `values` の値（新しい値でも既存の値でもよい）。そのマスと `on_fail.as` のマスは、
  `when` のその入力にその値そのものを書いた case で受ける（`上記以外` と `*` は受けたことにならない）。
- doc_check が見ていないもの（resolver-verifier が判定する）:
  - (a) の失敗の枝の先の `step` が、得られなかった値を前提にしていないか（`step` は `inputs` を持たない）。
  - 値を数えたり他の値と合わせたりする `step`・`decision` の後で、「得られない」が他の値に紛れて消えていないか（flow は値の依存を
    持たないので、script が追うと近似になる）。
  - 仕様書を書かないランで扱いの無い `may_fail` は、得られないことを判定しない（発生源が無ければ仕様書の範囲）。
- `effect`（`step`）: 値は `read` / `reversible` / `destructive`。`destructive` は ref・作業ツリー・未反映の変更・外部の状態の
  どれかを戻せない形で変える工程である（名前が「削除」でなくても当たる）。
- `obtain_source`（`obtain` が `always` の `input`・`step` だけ。任意）: `obtain` が `always` であることの出典。形は `source` と同じで
  `{input}` / `{decision}` だけ（`{open}` は受けない）。put は `{input}` の逐語を照合し、`always` でない要素に残った `obtain_source` を拒否する。
  欠けは `codes` に入らず、`doc_check flow --lint` だけが見る（§flow-framer）。
- `constrained_by`（任意）: 要素の振る舞いを縛る決定の ID（D- か RS-）か、「## 不変条件の kind」の O- の配列。`destructive` の工程は、
  `kind` が `invariant` の決定・resolution・O- を 1 件以上挙げる。挙げた不変条件がその工程を本当に縛るかは doc_check では決まらない
  ので、resolver-verifier が判定する。
- doc_check `flow` は欄の欠けを `ST-FLOW-OBTAIN-MISSING-`・`ST-FLOW-UNKNOWN-CASE-`・`ST-FLOW-EFFECT-MISSING-`・
  `ST-FLOW-DESTRUCTIVE-UNCONSTRAINED-` で指摘する。要素の digest はこれらの欄を含む。
- 指摘の直し手: stdout の `codes`（符号 → 指摘の場所の要素 ID などの配列。件数の和は `findings`）の符号ごとに、所有表の中の
  書き込みだけで消せる役を prd-spec.js の `FIXERS_BY_CODE` が持つ（符号の一覧はそこが正）。分け方: 出典を付けられない要素・case は、
  出典を付けずに置くのが直し方である（`ST-FLOW-NOSOURCE-`・`ST-FLOW-CASE-NOSOURCE-` になり、flow-framer が `open.json` に起票して
  出典にする）。だから `open.json` への追記で消える指摘（出典の無さ・破壊的な工程を縛る不変条件の無さ）だけが flow-framer
  専用で（`on_fail` の出典の無さは `open.json` では消えない。`on_fail.source` は `{open}` を受けず、直し方はその fix だが、要素の出典の無さと同じ符号なので flow-framer に渡る）、欠けたマス・枝・欄を足す指摘は、出典が決まらなくても resolver が足せる。script は flow を書いた生成者が並ぶ符号だけを
  その生成者に差し戻す。並ばない符号は差し戻さず、その cycle の settle の flow-framer に渡す（§flow-framer）。表に無い符号は、
  誰に差し戻しても消えるとは限らないので、差し戻さずに段を止める（同じ段をやり直しても表は変わらないので、やり直しの引数も付けない）。
- 全枝が同じ行き先の `decision` は、下流（行き先から辿れる範囲）のどれかの `decision` が `inputs[].from` にそれを挙げていなければ
  欠陥（`ST-FLOW-SAME-NEXT-`）である。値で何も変わらない判断は、多入力の分類を 2 値のラベルに潰したまま閉包の検査を通る。
- doc_check `conflicts` は target の一致に加えて `constrained_by` の決定との組も列挙する（O- は決定ではないので組にしない。
  要素が `source`（`decision` の要素は各 case の `source` も）にも挙げた RS- は、自分の出典の裁定をやり直すだけなので組にせず、
  件数を `self_sourced` に出す。D- は両方に挙げても組にする: 不変条件 × 破壊的な工程の組が初稿の前に論点を出す）。put は
  実在しない ID と `kind` が `invariant` でない O- を拒否し、`flow` は後で消えた ID を指摘する。

## flow.json の機械

状態を持つ対象の状態と遷移の正本。flow.json の中の 5 つの配列で、書き手・`content_sha256` の照合・控え・put は要素と同じである。
文書の状態 × イベント表と状態遷移図（形は `references/document-structure.md` §6）の名前と行き先は、ここのとおりに書く。受け付けないマスは表でも次の状態を現在の状態にした行にする。

```json
{
  "machines": [{ "id": "M-run", "label": "run", "docs": ["specifications/run"], "source": { "input": "…" } }],
  "states": [{ "name": "待機", "machine": "M-run", "definition": "…", "initial": true, "terminal": false, "source": { "decision": "D-003" } }],
  "events": [{ "name": "開始の依頼", "machine": "M-run", "definition": "…", "source": { "input": "…" } }],
  "guards": [{ "name": "スロット", "machine": "M-run", "values": ["空きあり", "空きなし"], "source": { "decision": "D-005" } }],
  "transitions": [
    { "id": "T-001", "machine": "M-run", "state": "待機", "event": "開始の依頼", "when": { "スロット": "空きあり" }, "to": "実行中", "source": { "decision": "D-004" } },
    { "id": "T-002", "machine": "M-run", "state": "待機", "event": "開始の依頼", "when": { "スロット": "空きなし" }, "to": "待機", "refuse": true, "source": { "open": "O-007" } }
  ]
}
```

- 機械は独立した対象ごとに置ける。状態名・イベント名・ガード名はファイル全体で一意にする。初期状態（`initial: true`）は機械ごとに 1 つ。
  `terminal: true` でない状態は、他の状態へ出る遷移を持つ。
- `transitions` は機械ごとの「状態 × イベント」のすべてのマスに行を置く。受け付けないマスは、行き先を同じ状態にした `refuse: true` の行で
  明示する。`when` はガードの名前 → 宣言した値か `*`（`{ "上記以外": true }` は他の行に当たらない組み合わせ）で、`when` の無い行と書かれて
  いないガードは全値に当たる。1 つのマスの組み合わせには、ちょうど 1 つの行き先が当たる。
- `machines[].docs` は、その機械を状態表に書く文書のキー。`stateful` の文書はどれかの機械の docs に挙げる。
- `source` は要素と同じ形。決まらない遷移・ガードは open に起票して出典にする。裁定で閉じた O- だけを出典に持つ行は `open_only` に、
  覆された決定を引く行は `stale_refs` に出る（`el` は遷移なら `T-` の ID、他は `<配列>:<名前>`）。
- doc_check `flow` は機械の欠陥を `ST-MACHINE-` で `codes` に入れる（直し手は `FIXERS_BY_CODE`）。doc_check `doc` は、機械に結び付いた文書の
  表と図の名前・行き先を機械と照合する（`ST-STATE-MACHINE-`）。どの機械にも結び付かない文書の状態表は `ST-STATE-MACHINE-UNBOUND-` で、
  writer は表を書かずに状態機械の抜けを TBD にする。
- 見ていない範囲: 行の出典が遷移を本当に支えるかを resolver-verifier は見ない（検証は流れの要素に限る）。grounding が本文の側で見る。

## §flow-framer

入力: `W/input.md`、`W/decisions.json`、`W/precedent.json`、`W/open.json`（entry が `existing` なら既存文書も）。
書くもの: `W/flow.json`、`W/open.json` への追記。実行するもの: doc_check の `flow` と `conflicts`
（`W/checks/flow.json`・`W/checks/conflicts.json` ができる）。

書く形は「## flow.json の形」が正。

- プロンプトが `flow --lint` を渡したら（段 2 と `3b-reframe`）、`lint` も 0 件にしてから返す（直し方は stdout の `lint_path` の fix。何を見るかと
  文面の正本は doc_check の `flowLintCompact`・`LINT_TEXT`）。lint の欄は `findings`・`codes`・`digest` に入らず、verifier と flow-check の判断を変えない。
  script は lint が残った stdout を 1 回だけ差し戻し、それでも残れば `notices` に出して進む。差し戻しの前に flow-check が `stash` で flow と
  open を控え、差し戻しの返り値で flow が閉じていなければ `unstash` で控えに戻して進む（lint で段を止めない）。
- 出典が `{open}` だけの要素と case は、doc_check `flow` の stdout の `open_only` に出る（case は `case` に 1 からの番号が付く）。
  `constrained_by` の O- も `{el, constraint}` で出る。script が判断に使う stdout（§flow-check）で、その O- が合格か回答で閉じていたら、script は最後の verifier の後に flow-framer を `flow-framer:<段>-settle` で起動し、裁定に合わせて直させる（出典と `constrained_by` の O- の
  閉じた resolution への差し替え・要らなくなった要素の del。裁定の中身は変えない）。続く `verifier:<段>v-settle` が、検証を通っていない要素を検証する（直させた要素は
  必ず含める。3b の組み直しの前の 3a の例外は references/workflow-io.md §4 の 3a の行）。直らなければ段は blocked になる。hold と回答待ちの問いで閉じた O- は対象にしない（未決のまま残るのが正しい）。
- stdout の `unverified` は今の digest で合格の無い要素、`failed_current` は今の digest で不合格の要素である（検証の状態は
  (id, digest) で持つ。不合格の要素を書き換えると `failed_current` から外れ、`unverified` に残る）。`unverified` のうち `failed_current` に無い要素は、
  verifier が自分の最初の `doc_check flow` から取って検証する（§resolver-verifier。書き換えていない不合格の要素は、渡すと同じ理由で落ちて
  差し戻しが回るので除く）。最後の独立な stdout（§flow-check）の `failed_current` は writer に「根拠にしない要素」として渡る。
- `flow --rulings` の stdout の `resolutions` は、resolution ごとの `{id, about, ruling, has_answer, verdict}`（不合格は `fail_kind` も。`has_answer` は `answer` の有無）を
  `ruling`・`has_answer`・`verdict`・`fail_kind` の組ごとに束ね、組の中を ID から `about` への表にしたものである（束ね方の正本は doc_check の `rulingsCompact`、
  行への戻し方は prd-spec.js の `rulingRows`。`--rulings` の無い `flow` は出さない）。`verdict` は verifications.json の合否で、
  検証した版（`digest`。put が埋める）の resolution にだけ付く（無ければ `null`）。検証の後に書き換えた裁定は合否を失う。例外として持ち越す
  書き換えの正本は doc_check の `carriesVerdict` である。script は、resolver が書いたのに返り値に載せなかった裁定をここから受け取り、
  合否が無いか script の持つ合否と違う resolution を verifier に検証させる（script はファイルを読めない）。
- `flow` の stdout の `answer_holds` は、依頼者のその問いへの回答を根拠にした hold と引いた節の `{id, file, from, to}` である（`--rulings` の有無によらず出す。
  判定の正本は doc_check の `answerHolds`: evidence が所有表の回答のファイルの、その hold と同じ ID の節の空でない回答の中だけを引く。
  回答が保留か実際の選択かは決めない）。聞ける段でも問いに書き換え直させない（§resolver）。
- script が判断に使う stdout（§flow-check）の `codes` に残った指摘は、符号によらずすべて settle に「要素: 何が無いか」（flow-framer 専用の
  符号）か「要素: 符号」の行で渡る。最後の verifier の stdout に残るのは、その cycle で flow を書いた生成者に消せない指摘（「## flow.json の形」の直し手）と、
  台帳の書き込みから出た指摘だけで（生成者が消せる指摘は §resolver-verifier の照合で段が止まる）、§flow-check の stdout にはそれに加えて、verifier の後の
  resolver が台帳を変えて出た指摘が出る。どちらも flow-framer にしか直せない。直し方はその指摘の fix（`W/checks/flow.json`）で、kind が invariant の O- を `open.json` に足して `constrained_by` に挙げる
  ときは「## 不変条件の kind」に従う。足した O- を誰が裁定するかは §resolver。
- stdout の `stale_refs` は、resolutions.json の `supersedes` で覆された決定を `source`（case の `source` と `on_fail.source` を含む）か `constrained_by` に
  持つ要素と、検証に落ちた不変条件を `constrained_by` に持つ要素と、その決定の組（`{el, ref}`）である。覆された ID も実在するので出典の検査では指摘にならない。script が判断に使う stdout（§flow-check）の `stale_refs`
  が空でなければ、script は `open_only` と同じく settle で直させ、直らなければ段は blocked になる。

返り値（最後に実行した `flow` と `conflicts` の stdout を加工せずに。件数と flow.json の内容の sha256 は script がここから読む）:

```json
{ "flow_check": "{\"findings\":0,\"codes\":{},\"open\":5,\"path\":\"checks/flow.json\",\"digest\":\"…\",\"content_sha256\":\"…\",\"unverified\":[\"F-003\"],\"failed_current\":[],\"resolutions\":[],\"answer_holds\":[],\"open_only\":[{\"el\":\"F-009\",\"open\":\"O-004\"}],\"stale_refs\":[],\"open_ids\":[\"O-004\"],\"pair_keys\":[\"pair:D-001|F-002\"]}", "conflicts_check": "{\"pairs\":2,…,\"pair_keys\":[\"pair:D-001|F-002\"]}" }
```

- `plan_check`: 段 2 だけ、doc_check `plan` の stdout を加工せずに返す（script が intake の `plan_check` と照合する）。
- `survey_check`: purpose が as-is の段 2 だけ、プロンプトが渡した subject 全体の doc_check `survey --subject <要素をカンマでつないだもの>` の
  stdout を加工せずに返す（指摘があっても直さない。script が段 1 の surveyor の 0 件を照らす）。
- `questions_check`: プロンプトが回答待ちの問いの ID を渡したとき（settle と `3b-reframe`）だけ、`questions --ids <その ID> --check` の stdout を
  加工せずに返す。消した要素を問いの候補の `flow_refs` が指したままだと、ゲートで問いを導出できない。

## §resolver

入力: 段ごとに script が渡す対象の ID と、上流のファイル（input・answers・decisions・plan・open・flow・`checks/conflicts.json`・
resolutions・verifications・precedent。どれを get・grep で引くかは「## 共通の約束」の表）。組・open・差し戻しの項目・指摘・TBD を
裁定する呼び出しでは、script が論点ごとに、同じ要素・不変条件・項目に触れる根拠にしてよい resolution の ID と `about` を「指された根拠」として渡す
（prd-spec.js の `pointedGrounds`。script に見えない要素の `source` が引く裁定・候補の `flow_refs` と、再発した項目の行で渡る前のパスの裁定は含まない）。
回答を当てる呼び出し（3a・3a' とその差し戻し）では、候補の `label` 1 つだけではない回答の逐語を、`doc_check answers` の `free` から写して渡す。書くもの: `W/resolutions.json`（追記と、回答・差し戻しで
の更新。put）、`W/routes.json`（段 6。put）、`W/flow.json`（回答を当てるときだけ。put / del）。

後段 domain assessment の phase、resolution ID の割当・更新、flow 由来 signal の扱いは「決定の台帳」の domain assessment 規則を正とする。

**routes.json**（段 6。この段で裁定した resolution を、当てる単位と項目で束ねたもの）

```json
{ "routes": [{ "id": "RT-001", "unit": "U-1", "doc": "requirements/auth", "item_id": "PR-AUTH-003", "resolutions": ["RS-007"] }] }
```

- routes は resolution の ID と項目 ID を束ねるだけで、引用の欄を持たない（put も routes の引用は照合しない）。

- 持つのは resolution を伴う項目だけである。route が `writer` の指摘は載せない。それは script が項目 ID ごとに
  束ねて writer へ直接渡す（[§writer](#writer)）。段 6 が起動しないとき（decision の指摘も新しい TBD も 0 件）は
  routes.json は書かれず、writer の指摘はそれでも改稿に届く。

**report.md** は依頼者に見せる事後報告で、`doc_check report` が resolutions（`method`・`hold`・`upstream_revision` など）と `drift.json` から
導出する。resolver は書かない（同じ事実を 2 か所に持つと、片方だけ直されて食い違う）。

返り値:

```json
{
  "ruled": [{ "id": "RS-001", "about": { "open": "O-001" } }],
  "questions": [{ "id": "RS-004", "about": { "tbd": "TBD-RAUTH-002" } }],
  "holds": [{ "id": "RS-006", "about": { "finding": "r1-im-requirements__auth-004" } }],
  "supersedes": ["D-003"], "free_text": ["RS-005"], "routes": [{ "id": "RT-001", "unit": "U-1" }],
  "resolutions_sha256": "書き終えた resolutions.json の sha256",
  "flow_check": "どの呼び出しでも必ず、最後に実行した doc_check flow の stdout（回答を当てる 3a・3a' 以外では、flow.json が変わっていないことを script が確かめる）",
  "conflicts_check": "flow.json を変えたか回答を当てたとき、その後に実行した doc_check conflicts の stdout",
  "questions_check": "問いを出したときだけ、返る前に実行した doc_check questions --ids <問いの ID> --check の stdout"
}
```

- `ruled`・`questions`・`holds` の `about` は、resolutions の `about` と同じ形で書く。script はファイルを読めない
  ので、どの open・組・指摘・TBD が閉じたかはここからしか分からない。script は `about` を next_args の state に載せ、
  verifier の合格と突き合わせて閉じた ID の集合（開いている TBD の算出に使う）をその都度導出する。渡した対象のうち
  `about` に現れないものは裁定漏れとして数える。ID は `RS-` と数字の形に限る（形の外の ID を返せば script は段を止める。
  prd-spec.js の `RESOLUTION_ID`）。
- domain assessment の修正後も不合格なら「決定の台帳」の規則どおり blocked にし、その他の検証に落ちた裁定を question か hold に変える呼び出し（`<段>-convert`・`<段>-settle-convert`・`<段>-left-convert`）と、依頼者に聞かない問い（聞ける回数の上限に達した後か、前のパスで答えたか保持規則にした論点の再発）を
  hold に変える呼び出し（`<段>-hold`）と、検証に落ちた保持規則を書き直す呼び出し（`<呼び出し>-rehold`。起動の条件はどれも references/workflow-io.md §4）では、渡された ID をすべて、渡された ID だけを
  `questions` か `holds`（`<段>-hold`・`-rehold` と、聞けない段の変換は `holds` だけ。変換は ID ごとにプロンプトが指定した方）に入れて返し、`ruled` は空にする。合わなければ script は段を止める
  （変換後の question は別の resolver-verifier が relevance と根拠を再検証し、不合格なら利用者に提示する前に run を止める。返らない ID の論点は裁定も保持規則も無いまま文書に届き、渡していない ID を変えると
  検証を通った裁定が問いや保持規則に戻る。`ruled` に入れた裁定も検証されないまま根拠になる）。
- 差し戻し（label は references/workflow-io.md §4 の 3v の行）では、`about.domain` の resolution はこの差し戻しの対象外（「決定の台帳」の後段 domain assessment 規則が正）。verifier が不合格にした RS- をすべて `ruled`・`questions`・`holds`・`free_text` のどれかで返し、不合格にした F- には
  それぞれ `about` を `{verification}` にした resolution を返す。合わなければ script は段を止める（返らない裁定は再検証にも変換にも回らず、
  不合格のまま台帳に残る。F- は問いにも保持規則にも変えられないので、検証の裁定が無いと settle に写す値も、不合格のまま進めてよい理由も無い）。
- 1 つの ID は `ruled`・`questions`・`holds`・`free_text` のどれか 1 つでだけ返す（2 つ以上で返せば script は段を止める。回答待ちか回答済みかが返り値から決まらない）。
- `answered_by` の裁定は `ruled` で返す。回答待ちの問いの ID ではない（put が拒否する）ので、script が候補の選択として検証を飛ばす対象（回答を当てた
  呼び出しの `ruled` のうち回答待ちだった問い）に入らず、verifier の検証に回って合格で根拠になる。
- 依頼者に聞ける段（prd-spec.js の `ASKS`）では、script が hold を指定していない ID を新しく `holds` で返せば、script はその ID だけを問いに
  書き換え直させ（`<label>-toquestion`。1 回だけ）、それでも hold なら段を止める（prd-spec.js の `unorderedHolds`。指定は `orderHolds` の呼び出し）。
  依頼者のその問いへの回答を根拠にした hold（`flow` の stdout の `answer_holds`）は指定と同じに扱い、書き換え直させず、変換でも問いにしない
  （prd-spec.js の `designatedHold`。書き換えると、保留と答えた依頼者に聞き直す）。ただし verifier がその回答の節を出典に `decidable` で落とした
  hold は、回答が実際の選択なので、変換では問いにする（`answerChosen`）。
  聞けば答えの出る論点が、依頼者に届かないまま保持規則になるからである。変換が指定と違う種類で返したときも 1 回だけ書き換え直させる（`<段>-convert-kind`）。
- `free_text` は、回答が候補の外の自由記述で、問いへの対応づけを自分で解釈した ID。script は verifier の検証対象に回し、合格して初めて回答済みにする。
- `flow_check` に resolver が消せる指摘（「## flow.json の形」の直し手）があるとき、`questions_check` が無いか問いの ID を検査していないか
  不合格のとき、script は prd-spec.js の `MAX_CHECK_REWORK` を上限に差し戻し、直らなければ blocked にする。resolver が消せない指摘は差し戻さない。
- flow.json を変えたか回答を当てた呼び出しの後、script は `conflicts_check` の `pair_keys` のうちどの resolution の `about` にも無い組を、settle の
  flow-framer（3b の組み直しの前の 3a の反映は 3b-reframe。references/workflow-io.md §4 の 3a の行）の後はさらに `open_ids` のうちどの resolution の `about` にも無い O- を、同じ段の resolver 1 回（flow は書かない）に渡し、
  検証を通っていない要素の出典を verifier に回す（除くものは §flow-framer の `failed_current`。起動の条件・label・聞けない段の扱いは
  references/workflow-io.md §4）。聞けない段のこの呼び出しが `questions` を返せば、script は段を止める（聞けない段の問いは、聞くゲートにも
  段の最後の保持規則への変換にも届かない）。渡した組と O- は生成者の申告なので、script は次の verifier の stdout と照合する（§resolver-verifier）。回答で要素を足すと、段 3 で誰も裁定していない組と、誰も検証していない出典が生まれ、settle の
  flow-framer が破壊的な工程を縛るために足した O- は、裁定の無いまま初稿に進むと何を失ってはならないかが決まらないからである
  （kind が invariant の O- の hold は、保持規則として工程を縛る）。

## §resolver-verifier

入力: `W/resolutions.json`（問いの文面は `question`・`options`）、`W/decisions.json`、`W/flow.json`、`W/plan.json`、`W/input.md`、
`W/answers/*.md`、script が渡す検証対象の ID（読み方は「## 共通の約束」の表）。書くもの: `W/verifications.json`（put）。返り値の `resolutions_sha256` は、
put の stdout の値をそのまま入れる。`pass`・`fail` の resolution（RS-）は渡された ID に限る。script は渡していない RS- の合否を数えず
（差し戻しにも変換にも台帳の集合にも入れない。入れると、回答待ちの問いが保持規則に書き換わり、回答済みの問いは不合格のまま黙って消える）、
`notices` に 1 行残す。W に put されたその合否が script の持つ合否と違えば、script はその RS- を次の verifier（`<段>v-left`）に検証させ直す:

```json
{ "pass": ["RS-001", "D-004"], "fail": [{ "id": "RS-002", "kind": "value_as_method", "reason": "…" }, { "id": "RS-003", "kind": "decidable", "reason": "…", "source": "answers/g1.md#L3" }], "resolutions_sha256": "検証した resolutions.json の sha256", "flow_check": "検証の最後に実行した doc_check flow の stdout" }
```

`decidable` だけが `source` を持ち、値を決める出典を `input.md#L<n>`・`answers/<ゲート>.md#L<n>`・固定の文書の行（`requirements-<topic>.md#L<n>`・
`specifications-<topic>.md#L<n>`）・仕様書を書く run の現物の行（対象リポジトリの絶対パスに `#L<n>`。範囲は「## 現物と既存実装の扱い」）・
プロンプトの「根拠にしてよい resolution」の RS- のどれか 1 つで書く。`decidable` は回答待ちの問いか保持規則にだけ付ける。script は、出典の無いか形の外の `decidable` と、値のある裁定への
`decidable` を受け取らない（prd-spec.js の `decidableDefect`。出典が無いと、差し戻された resolver が同じ問いか保持規則を言い直すだけになる）。
出典の書き方の揺れ（W の絶対パス・`W/`・行の範囲・`:n`）は script が揃え（`deciding`）、揃えても受け取れなければ同じ verifier に 1 回だけ
聞き直し（`<label>-source`）、それでも受け取れなければ段を止める。

`about.domain` の検証項目と value / required_categories の区別は「決定の台帳」の domain assessment 規則を正とする。カテゴリ名だけで抽象的なリスクを網羅したとみなさない。

検証の最初に `doc_check flow` を実行し、その `unverified` のうち `failed_current` に無い要素すべての出典も検証して、その F- も `pass`・`fail` に入れる
（script の渡す ID の一覧は、返り値に載せずに書いた役や所有表の外が書いた要素を知らない）。最後はプロンプトのとおり `doc_check flow --rulings` を実行する。
その `flow_check` に今の版に合否の無い要素か、合否が無いか script の持つ合否と違う resolution が残っていれば、script は別の verifier（`<段>v-left`。
settle の n 回目の後は `<段>v-left-<n+1>`）にそれだけを検証させる。その verifier も残せば、script はその段をやり直させる。

`flow_check` は、script が生成者（flow-framer・resolver）の stdout と突き合わせる 2 本目である。`content_sha256` が
違う（生成者が検査した後に flow.json が変わった）か、その cycle で flow を書いた生成者が消せる指摘が 1 件でもあれば、script はその段を
blocked にする。生成者が消せない指摘（「## flow.json の形」の直し手）は settle の flow-framer に渡る（§flow-framer。3b の組み直しの前の 3a の例外は references/workflow-io.md §4 の 3a の行）。台帳の書き込みで出た指摘も
生成者には消せないので、すべて settle の flow-framer に渡る。誰も flow を書いていない cycle（`state.flow_digest` が cycle の入口のまま）の指摘と、
settle の flow-framer が返した同じ digest の stdout に無く、その後に resolutions.json が変わった（`resolutions_sha256` が動いた）回の指摘がそれで、
settle では次の回の flow-framer に渡る（台帳が変わっていない回に stdout に無かった指摘は flow-framer の過少申告で、`integrity` に 1 行足して止める。3b-reframe の書き込みを照合する `verifier:3bv` も同じ）。
この stdout の `pair_keys`（doc_check `conflicts` と同じ組）と `open_ids` は、flow を書いた生成者が未裁定の論点を選ぶのに申告した組
（`conflicts_check`）と O-（settle の flow-framer の `open_ids`）とも、包含で照合する。数え直した組・O- のうち、申告にもどの resolution の `about` にも無いものが
あれば、申告から漏れた論点が裁定されないまま進む。script は `integrity` に 1 行足して段の頭からやり直させる（verifier を外した cycle の申告は settle の flow-check の stdout と照合する）。
申告にあって今は無い組は不一致にしない（裁定の supersedes や回答の当て直しで組は減る）。
script はファイルを読めないので、生成者が 0 件と申告した flow を確かめる手段は、別の agent の実行した検査しかない。

## §flow-check

最後の verifier の後に resolver を起動していたら（resolver は返り値に載せていない書き込みをしていることがある）、script は判断（settle の起動と残りの数え上げ・輪を出た後の理由）の前に
`flow-check:<その resolver の label から resolver: を除いたもの>` を起動する。段 3 以降から始める run は、最初に `flow-check:<from>-entry` で W を読み直す
（blocked の後の同じ段の再実行では、その前に `restore` で止まった run の台帳の書き込みを取り消す。段 2 の再実行の入口は `restore` だけを実行する）。
段 1 から始める run は、最初に `flow-check:1-entry` で `reset` を実行し、W を S0 の直後に戻す。段 4・7 は writer を起動する前に `flow-check:<段>-backup` で
`backup` を実行し、writer が Edit で書く文書の本文の控えを段の token で取る（扱いはどれも references/workflow-io.md §3）。
resume の args の `gates_answered` のゲートを越える前は、`flow-check:<ゲート>-answers` で `answers` を実行し、回答のファイルが問いのすべてに答えているかを返す。
段 5・8 は監査役の前に `flow-check:<段>-coverage` で、記録の後に `flow-check:<段>-record`（渡し直しの後は `-record-<k+1>`）で `coverage` を実行する（[監査の台帳](#監査の台帳)）。
ほかの役か flow-check が返した doc_check の stdout の写しが checksum に合わなければ、`flow-check:<…>-recopy` でプロンプトの挙げたコマンドを実行し直し、
プロンプトが名指しした欄に入れて返す（どのコマンドを取り直すかは references/workflow-io.md §3）。
段 2・`3b-reframe` の flow-framer の lint の差し戻しの前後は、`flow-check:<…>-lint-stash` で `stash` を、`flow-check:<…>-lint-unstash` で `unstash` と `flow --lint` を実行する（§flow-framer）。
flow-check が実行するのは `doc_check flow --rulings` である。どの呼び出しで起動するかは呼び出しの場所ごとに決めず、
prd-spec.js の `unchecked`（resolver の起動で付き、verifier と flow-check の応答で消える印）で決まる。印を残したまま段を出ようとすれば run は止まる（references/workflow-io.md §5）。
入力: プロンプトの doc_check のコマンド（`flow --rulings`、入口では `restore` か `reset` も、段 4・7 の writer の前は `backup` だけ、ゲートを越える前は `answers` だけ、段 5・8 の監査の台帳では `coverage` だけ、`-recopy` と `-lint-stash`・`-lint-unstash` ではプロンプトが挙げたものだけ）だけ。書くもの: なし（`W/checks/flow.json` と restore・reset・unstash の書き戻しと backup・stash の控えと監査の台帳は doc_check が書く）。

```json
{ "flow_check": "プロンプトが flow を挙げたときだけ。実行した doc_check flow の stdout（加工しない）", "restore_check": "プロンプトが restore を挙げたときだけ。実行した doc_check restore の stdout（加工しない）", "reset_check": "プロンプトが reset を挙げたときだけ。実行した doc_check reset の stdout（加工しない）", "backup_check": "プロンプトが backup を挙げたときだけ。実行した doc_check backup の stdout（加工しない）", "answers_check": "プロンプトが answers を挙げたときだけ。実行した doc_check answers の stdout（加工しない）", "coverage_check": "coverage を挙げたときだけ（同上）", "stash_check": "stash を挙げたときだけ（同上）", "unstash_check": "unstash を挙げたときだけ（同上）" }
```

resolver はどの呼び出しでも台帳を書く。台帳の `kind`・`supersedes`・`hold` は flow.json を変えずに指摘と `stale_refs` を変えるので、
その resolver が返した `flow_check` は自己申告にすぎない。script が判断に使う stdout は、後に resolver が応答していなければ最後の verifier の
stdout、起動していればこの stdout である（最後の verifier の stdout があれば、`open_only` はそちらから取る。後の resolver は flow と合格の
集合を変えない）。この stdout に直し手の表に無い符号があれば段を止める。版と申告との照合の扱いは references/workflow-io.md §3 の `integrity`。

## §writer

入力（パス。読み方は「## 共通の約束」の表）: `W/input.md`、`W/answers/*.md`、`W/decisions.json`、`W/flow.json`、`W/plan.json`、
`W/resolutions.json` と合格した ID の一覧、無効な決定の ID、自分の単位の文書と meta、依存先の単位の文書、
開いている TBD の ID（script が解消済みを除いて算出したもの）。改稿では加えて、単位の文書ごとの改稿前の
digest と、次の 2 つ。

- route が `writer` の指摘の ID を、script が項目 ID ごとに束ねたもの（`[{ "item_id": "PR-AUTH-003", "doc": "requirements/auth", "findings": ["r1-im-requirements__auth-002"] }]`）。
  中身は `W/findings/` の指摘のファイルで読む（読み方は「### 指摘の形」）。段 6 が起動しなくても渡る。
- `W/routes.json` のうち自分の担当の ID（段 6 で resolver が起動したときだけ）。

書くもの: `W/<kind>-<topic>.md`（初稿は Write、改稿は Edit）と `W/<kind>-<topic>.meta.json`（put。`--ledger meta --doc <キー>`）。
自分の単位の文書だけを書く。

**meta.json**（本文から取れないものだけを置く。項目 ID と参照 ID は doc_check が本文から導出する）

```json
{
  "trace": [
    { "item_id": "PR-AUTH-001", "kind": "input", "quote": "input.md に実在する文字列をそのまま" },
    { "item_id": "PR-AUTH-001", "kind": "flow", "ref": "F-003" },
    { "item_id": "PR-AUTH-002", "kind": "decision", "ref": "D-004" }
  ],
  "tbd": [{ "id": "TBD-RAUTH-001", "text": "決めるべき論点と、何が決まれば解消するか", "blocking": true, "candidates": ["決め方の候補（任意）"] }]
}
```

- `trace[].kind` は `input` / `answers`（`quote` を逐語で）、`decision` / `resolution` / `flow`（`ref` に ID）、
  `premise`（`ref` に `前提 N`。`references/fixed-premises.md` の前提で、書き方の選択にだけ使える）のどれか。
  これ以外の出所は根拠として認められていないので、列挙に無い。
- 1 項目に複数の trace を置いてよい。振る舞いを定める項目は `flow` の trace を 1 つ以上持つ。
- doc_check `doc` は要求文書の各項目の trace を決定・合格した裁定・flow の要素の `source` まで辿り、依頼者側の発生源
  （`references/prd-and-spec.md` §11.1）に 1 つも届かない項目を `ST-REQ-NO-ORIGIN-` で返す。
- TBD の ID は `TBD-<R|S><領域>-<連番>`（要求文書は R、仕様書は S。領域は topic を英大文字にしたもの）。
- `tbd` の要素の形が doc_check の `tbdItemOk` に合わなければ put が拒む（その meta から保存の写しを作るため。拒んだときの stderr に形が出る）。
- 既存文書の meta には、保存した時に開いていた TBD が段 1 の入口の reset で入っている。閉じるまで `tbd` から外さない（外すと、閉じていない TBD が保存の後に消える）。

返り値:

```json
{
  "unit": "U-1",
  "docs": [{ "key": "requirements/auth", "digest": "tree-digest --doc の値", "doc_check_findings": 0, "doc_check_blocking": 0 }],
  "changed_items": ["PR-AUTH-003", "requirements/auth§用語", "requirements/auth§(meta)", "TBD-RAUTH-002"],
  "open_tbd": ["TBD-RAUTH-001"],
  "new_tbd": ["TBD-RAUTH-002"],
  "applied_findings": ["r1-im-requirements__auth-002"],
  "applied_routes": ["RT-001"],
  "resolutions_sha256": "読んだ resolutions.json の sha256"
}
```

- 内部ループの `doc` には `--lint` を付け、`lint` も直す（直し方は stdout の `lint_path` の fix。何を見るかの正本は doc_check の `docLintCompact`）。
  lint は `findings`・`blocking`・`digest` に入らず、監査役の `doc` には付かない。返り値の件数は lint を含めない。
- `applied_findings` は当てた writer の指摘の ID、`applied_routes` は当てた routes.json の ID。段 6 が起動せず
  routes.json を渡されなかったときは、`applied_routes` は空配列にする。script は渡した ID とこの 2 つを比べ、
  当たっていない分を残りとして数える。初稿では両方とも空配列でよい。
- `changed_items` は doc_check の snapshot と同じ項目キーで書く: ID を持つ項目は ID、ID を持たない節は
  `<文書キー>§<見出し>`（同じ見出しが続けば `#2`）、冒頭は `<文書キー>§(冒頭)`、meta の trace・TBD 以外は
  `<文書キー>§(meta)`、TBD の候補は TBD の ID。script はこれを段 8 の diff と文字列で比べる。形が違うと、
  直した項目がすべて「申告に無い変更」になり、監査が余分に起動する。初稿では空配列でよい。

有効な必須カテゴリの集合と supersession は「決定の台帳」の後段 domain assessment 規則を正とする。writer は各有効カテゴリを、置き場を `references/prd-and-spec.md` §11.1 に従って決めた項目の中身として実現し、その `trace` は対応する初期 decision または後段 resolution ID を指す。詳細が決まっていない場合はカテゴリ自体を落とさず TBD にする。

## 着手できるかの表

実装者が項目だけを読んで手が止まる型。implementer はこれで指摘し、writer は返る前に書いた項目ごとに自分に当てる（直せないものは TBD にする）。

| 型 | 例 |
|---|---|
| 振る舞いの判断を実装者に委ねている | 「状況に応じて」「必要な場合は」 |
| 分岐が足りない | 正常系だけで、失敗時・タイムアウト時・権限が無い場合が無い（要求文書では、依頼者側の発生源のある分岐に限る。`references/prd-and-spec.md` §11.1） |
| 前提の形が無い | 「既存の顧客マスタを参照する」— 参照する項目も、得られないときの振る舞いも無い |
| 複数の解釈が成り立つ | 「申請日から 3 営業日」— 申請日を含むか |
| 用語が定義されていない | 「有効な申請」の有効の条件がどこにも無い |

## 監査役の共通節

implementer・grounding・cross-doc の 3 役に共通する契約。**route の定義と観点の守備範囲はここにだけ置く。**

### 読むもの

プロンプトの「根拠一式」（読み方は「## 共通の約束」の表）と、監査する文書と meta。

文書が 350 行以下なら全文を読む。350 行を超えるなら、shunt の locate で候補の箇所を逐語の引用で探させ、
原文の該当節を読んで判定してよい。判定は必ず原文で行う（要約を材料にすると、原文に無いことで指摘する）。
shunt が使えない環境では全文を読む。script が渡した対象の項目（監査の台帳の空き）の節から読む。script が渡した
同じ項目への前のパスの指摘も読む。それと逆向きに直させたくなったら、原因は本文の外にあることが多いので `origin` を確かめる。

### 観点の守備範囲（排他）

1 つの欠陥は 1 つの観点が持つ。重ねて出すと、同じ箇所に 2 つの指摘が付き、writer が逆向きに直しうる。

| 観点 | 見るもの | 見ないもの |
|---|---|---|
| implementer | 1 項目の中: 着手できるか、その項目自身の trace と目的に対して過不足が無いか、要る項目か、EARS・境界値・複合要求の曖昧さ | 根拠の有無、項目どうしの関係（他の文書の項目・上位の要求と照らした範囲の判定を含む） |
| grounding | 1 文の根拠: trace が実在し支えているか、捏造・出所の偽装・既存実装を要求の根拠にしていないか、未決のことを断定していないか、入力に違反していないか | 着手可能性、項目どうしの関係 |
| cross-doc | 項目の間: 矛盾（文書の中と文書間）、重複、用語の揺れ、他の文書の項目（上位の要求）と照らした範囲の判定（拡大・不足）、要求・決定・流れと照らした仕様書の観点の不足（`references/prd-and-spec.md` §11.7）、依頼（input.md・answers）と照らした文書全体の範囲の欠落と逸脱（依頼に無い要求の作り込み）、どの trace も引かない決定・根拠にしてよい裁定（文書に届いていない決定）、境界の抜け、紐付けの意味と検証方法、必須カテゴリ・必須章・操作（登録・参照・更新・削除）の欠け、宣言漏れ | 1 項目で完結する問題 |
| doc_check | 語尾、曖昧語リスト、ID の参照、trace の有無、判定表・状態×イベント表・流れの網羅、開いた TBD に触れる断定の語尾 | 意味の判定 |

doc_check が判定するものを LLM の観点で重ねて出さない。機械の結果は決定的で、LLM の重複は揺れるだけ件数を増やす。

### 指摘の形（`W/findings/r<n>-<役>-<文書>.json`）

`<役>` は `im` / `gr` / `cd`、`<文書>` はキーを変換した名前（cross-doc は `all`）。台帳の空きを同じ round で渡し直された k 回目の監査役は、
`<役>` に `c<k>` を付けたファイル（`r2-grc1-requirements__auth.json`）に書く（同じ段・同じ文書の 1 体目のファイルと、指摘の ID が重ならないため）。
指摘の ID はファイル名（`.json` を除く）に `-001` からの連番を付けて振る。
指摘を ID から読むときは、この振り方を逆にたどる: ID の末尾の `-<連番>` を除いた名前のファイル（`r1-im-requirements__auth-002` なら
`W/findings/r1-im-requirements__auth.json`）を Read し、その `findings` の中で `id` が一致する要素を読む。指摘のファイルは doc_check の
台帳ではない（`describe` に載らない）ので、`get` では読めない。

```json
{
  "findings": [
    {
      "id": "r1-im-requirements__auth-001",
      "doc": "requirements/auth",
      "item_id": "PR-AUTH-003",
      "quote": "問題の箇所の原文をそのまま",
      "issue": "何が問題か（1〜2 文）",
      "repro": "判定が割れる具体入力、またはその構成手順",
      "blocking": true,
      "route": "writer | decision",
      "direction": "下の direction の表の値",
      "direction_note": "任意。方向の補足 1 行",
      "origin": "下の origin の表の値",
      "action": "冗長の指摘だけ。delete | merge_into:<ID> | replace_with_reference:<文書#ID>"
    }
  ],
  "checked": "実際に読んだ範囲と、当てた観点",
  "checked_items": ["判定のために読んだ項目キー（指摘の無い項目も）"]
}
```

- `item_id` は snapshot と同じ項目キー（[§writer](#writer)）。script はこれで指摘を項目ごとにまとめる。
- `checked_items` は必須で、正はこのファイル（返り値には入れない）。doc_check の `coverage --record` が、ここに挙げた項目と指摘のある項目を台帳に「見た」と記録する。挙げなかった
  対象の項目は空きのまま残り、同じ round で渡し直される。
- **`direction` は解消の方向だけを示す。新しい要求文を創作して与えない。** `direction_note` にも文案・候補値を
  書かない。検査者の文案は writer をアンカリングさせ、根拠からではなく文案から書かせる（実測）。しかもその文案は
  誰にも検証されない。
- **`repro` を書けない指摘は出さない。** 具体入力を構成できない指摘は仕上げの好みで、改稿しても総数が減らない。
- 指摘 0 件なら `findings: []`。`checked` と `checked_items` は必須（何も読まずに 0 件を返す経路を残さないため）。
- 開いている TBD と、保持規則（「〜の裁定が下るまで…してはならない」）は指摘しない。決まっていないことが
  見えている正しい状態である。

### direction

値はこの表にあるものだけにする（script の返り値の検査がこの集合で落とす）。

| 値 | 意味 | 使ってよい観点 |
|---|---|---|
| `relax` | 規範の範囲・条件を広げる | implementer・cross-doc。grounding は `repro` に入力の行を引くときだけ |
| `tighten` | 規範の範囲・条件を狭める | implementer・cross-doc。grounding は `repro` に入力の行を引くときだけ |
| `make_measurable` | 判定できる基準・値にする | implementer |
| `choose_one` | 割れている読みを 1 つにする | implementer・cross-doc |
| `merge_or_split` | 項目をまとめる・分ける | implementer・cross-doc |
| `align_terms` | 用語をそろえる | cross-doc |
| `add_trace` | 紐付け（トレーサビリティ表の行・検証方法）を足す | cross-doc |
| `remove` | 文・項目を削る | 全観点 |
| `document_decision` | TBD として起票し直す | 全観点 |

### origin

指摘の原因がある層。writer が直せるのは本文だけなので、`text` 以外は script が `decision` に回す。

| 値 | 意味 |
|---|---|
| `input` | 入力そのものが割れている |
| `flow` | flow の判断・マスが欠けている、または誤っている |
| `ledger` | 決定や裁定が欠けている、または誤っている |
| `text` | 本文だけの誤り |

### blocking

`true` は、直さずに保存すると次工程が誤る欠陥: 実装・QA の最初の作業で手が止まる（`references/prd-and-spec.md` §5「書きすぎとは何か（上限）」が書かないとする内部の実現の選択が未記載なことは含めない）、捏造、未決の断定、両立しない
規範。`false` は、着手はできるが後で作り直しになりうるもの（冗長を含む）。blocking が残ると段 6〜8 が次の
パスを回り、収束しなければ run は blocked で止まる。乱発すると改稿のパスを使い切り、遠慮して `false` に
落とすと、推測で埋めた記述がそのまま保存される。

### route

| route | 条件 |
|---|---|
| `writer` | 入力と決定台帳の範囲で直せる: 削除、適用範囲の限定、既にある決定・入力・本文への追認、表現の修正、食い違いのうち上位文書か入力に辿れる側へ揃えること |
| `decision` | 直すのに、入力にも決定台帳にも無い規範・値を新しく置く必要がある。食い違いの両側がそれぞれ入力に辿れ、入力そのものが割れている。プロダクトの価値（何をすべきか・何を許すか・何を優先するか）の判断が要る |

- 見分け方: 直した後の文が指せる根拠（決定の ID・入力の文言・他の項目）を挙げられるなら `writer`。挙げられない
  なら、それは追認ではなく発明なので `decision`。
- 迷ったら `decision`。決定が要る指摘を writer に回すと、writer が根拠の無い規則を書き、段 8 の grounding で
  捏造として戻るまで 1 パスを失う。writer で直せる指摘を resolver に回しても、resolver が `internal` か `method`
  で裁定して返すだけで済む。
- `decision` の指摘は resolver が裁定する（段 6）。`writer` の指摘は script が項目ごとに束ね、routes.json を通らずに
  そのまま改稿へ回る。
- script は、`origin` が `text` 以外の指摘と、直前のパスの同じ項目への指摘と逆の `direction` を持つ指摘を
  `decision` に書き換える。writer に回すと、本文で根本原因を繕い、片側を直すたびに他方を壊す（実測: 判定表の欠けを
  2 パスで逆向きに直した）。

### 監査の台帳

監査の 1 回は、項目 × 観点の台帳（`W/<kind>-<topic>.audit.json`）を埋めきるまでである。台帳の行は（項目, 役）ごとに、見た版の digest・round・その項目への指摘の ID を持つ。

- S0 の `place` が保存先の隣の `.audit.json` を置き、段 1 の `reset` は残す文書の指摘の無い行だけを残す（findings/ は消えるので、指摘は新しい run が数え直す）。
- 項目は snapshot の項目キーのうち TBD の ID と `<文書>§(meta)` を除いたもの。cross-doc は文書ごとの全体の行 `<文書>§(全体)` も持つ（境界の抜け・依頼に照らした欠落・必須の欠けは項目に属さない）。
- 空き = 行が無い／digest（材料と記録の規則の正本は doc_check の注記）が今と違う／`--reread` に挙げた指摘の（項目, 役）で行の round が今より前。script は空きのある役・文書の監査役だけを起動し（指名する役は空きが無くても起動する）、記録の後に残った空きを同じ round で渡し直し、減らなければ段を止める（references/workflow-io.md §4 の段 5・8）。
- `doc_check coverage --round <n> [--reread <指摘 ID,…>] [--record --files <findings のファイル名,…> --token <t>]` の stdout:
  `{ round, recorded, gaps: { implementer: { "<文書>": [キー] }, grounding: { "<文書>": [キー] }, crossDoc: [キー] }, gap_count, unrecorded, unknown, tree_digest, path }`。
  `--record` は `--files` に挙げたファイルだけを読む（止まった試行のファイルを拾わない）。`checked_items` の無いファイルは `unrecorded`、台帳に無い項目キーと findings に無い `--reread` の指摘 ID は `unknown` に出る（script は後者を integrity に記録して止まる）。`tree_digest` は snapshot の digest と同じ値で、script は指名された監査役の snapshot と照合する。
- 台帳は申告を数えるところまでで、申告した項目を本当に読んだかは確かめられない。

### 指名されたとき

script は起動した監査役のうち 1 体を指名し、プロンプトでコマンド（`<n>`・`<digest>`・`<ID>` を埋めたもの）を
渡す。指名された 1 体は、監査の判定とは別にそれを実行し、**stdout の JSON を加工せずに**返り値に入れる。script はファイルを読めないので、この値が監査の
基準（どの版を監査したか）の唯一の記録になる。

| 段 | 最初に | 最後に |
|---|---|---|
| 段 5（cross-doc） | `doc --workspace W --open-tbd <ID>` | `snapshot --save audited-1 --role auditor --live <label,…> --workspace W` |
| 段 8 | `diff --against audited-<n> --expect <digest> --workspace W` の後、`W/checks/diff-audited-<n>.json` を読んで ID 集合と `by_doc` を返す | `snapshot --save audited-<n+1> --role auditor --live <label,…> --workspace W`。最後の書き込みの後の監査では加えて `doc` と `tree-digest` |

- `--live` には、同じ段で並んで動いている監査役の label を script が並べる（その作業用ディレクトリを `stray` に
  数えないため）。snapshot の `stray`・`size_over` の件数とパスは、script が返り値の `notices` に入れる。
- diff は監査の判定より**前に**実行する。後に回すと、判定中に誰かが書き換えた分が「監査した版」に混ざる。
- `diff` が exit 3（digest の不一致）で終わったら、それ以上進めず、stderr をそのまま `designated.diff_error` に入れて返す。監査の基準が
  差し替わっているので、その上で出した判定は何と比べたのかが分からない。

返り値（全監査役）:

```json
{
  "path": "findings/r1-im-requirements__auth.json",
  "findings": [{ "id": "r1-im-requirements__auth-001", "doc": "requirements/auth", "item_id": "PR-AUTH-003", "blocking": true, "route": "writer", "direction": "tighten", "origin": "text" }],
  "designated": {
    "doc_check": "doc の stdout（そのまま）",
    "diff": {
      "stdout": "diff の stdout（そのまま）",
      "changed": ["PR-AUTH-003"], "added": [], "removed": [],
      "by_doc": { "requirements/auth": { "changed": ["PR-AUTH-003"], "added": [], "removed": [] } }
    },
    "diff_error": "diff が exit 3 で終わったときだけ、stderr（そのまま）",
    "audited": "snapshot の stdout（そのまま）",
    "tree_digest": "tree-digest の stdout（そのまま）"
  }
}
```

`designated` は指名されたときだけ、実行した項目だけを入れる。

`diff.by_doc` は diff の結果ファイルの `by_doc` をそのまま入れる。script はこれを writer の申告と文書ごとに突き合わせ、申告に無い変更を返り値の
`undeclared` に挙げる（木全体の集合だけでは、何も申告しなかった単位の文書の分が分からない）。読み直す範囲は台帳の digest が決める。

## §implementer

監査役の共通節に従う。入力は 1 文書の対象の項目。

## §grounding

監査役の共通節に従う。入力は 1 文書の対象の項目。

## §cross-doc

監査役の共通節に従う。入力は全文書と `plan.json`（`required_categories`・`covers`・`self_containment`）。
段 5 では必ず指名される。

## §structural（doc_check が生成する finding）

`scripts/doc_check.mjs` が検出する。agent は生成しない。文面は doc_check の表（`FINDING_TEXT` と
`WORKSPACE_TEXT`）から組み立てられる。

| `id` の接頭辞 | 検出内容 |
|---|---|
| `ST-DUP-` / `ST-DUP-TBD-` | 同じ ID・TBD ID が複数文書で定義されている |
| `ST-ORPHAN-REQ-` / `ST-ORPHAN-SPEC-` | 要求 ID・仕様項目 ID がトレーサビリティ表に無い。`ST-ORPHAN-REQ-` はラン内で書く仕様書が実現する要求文書（その仕様書の `covers`、トレースが指す要求文書、同じランで書く要求文書）の要求にだけ出す（要求文書だけを書くランでは出さない） |
| `ST-DANGLING-` | 表が参照する ID がどの文書にも無い |
| `ST-REF-UNDEFINED-` | 本文が参照する ID がどの文書の見出しにも無く、欠番の申告も無い |
| `ST-OBSOLETE-` / `ST-UNVERIFIED-` | 廃止済み規制の語・本文未確認の規格の条番号（`references/citation-policy.md`） |
| `ST-NO-EVIDENCE-` | 項目 ID に対応する trace が meta に無い |
| `ST-REQ-NO-ORIGIN-` | 要求文書の項目の trace が、要求の発生源（`references/prd-and-spec.md` §11.1）に届かない。台帳（decisions・resolutions・verifications）と plan.json の domain を使うので、`doc` の検査だけが出す |
| `ST-PLAN-UNITS` | plan.json の `units` が無いか、形（`id`・空でない `docs`・`depends_on`）を満たさない。`doc_check plan` が出す（`doc` と `flow` は止まる） |
| `ST-PLAN-PURPOSE` / `ST-PLAN-FACT-IN-TOBE-` / `ST-PLAN-SURVEY-SIZE-` / `ST-PLAN-SURVEY-EMPTY-` / `ST-PLAN-UNIT-SIZE-` | plan.json の `purpose` の形の欠陥・as-is でない run の事実の決定・subject の 1 要素の下のファイルが `MAX_SURVEY_FILES` を超えるか 0 個・単位の文書が `MAX_UNIT_DOCS` を超える（`doc_check plan`。§intake） |
| `ST-SURVEY-` | subject の下の現物のファイルが `surveyed` に無い・事実も理由も持たない・事実でない決定を指す・subject の要素の下に読むファイルが無い（`doc_check survey`。§surveyor） |
| `ST-MACHINE-` | flow.json の状態機械の欠陥（`doc_check flow`。「## flow.json の機械」） |
| `ST-STATE-MACHINE-` | 文書の状態表・図の名前と行き先が、文書を docs に持つ機械と合わない。どの機械にも結び付かない文書の状態表は `ST-STATE-MACHINE-UNBOUND-`（`doc_check doc`） |
| `ST-NON-NORMATIVE-` | 本文に根拠句・決定ログ・経緯・未確定事項の章が混ざっている |
| `ST-AMBIGUOUS-` | ID を持つ項目の文に曖昧語リストの語がある |
| `ST-TBD-ASSERT-` | 開いている TBD に触れる文が断定の語尾で終わる |
| `ST-DECISION-UNAPPLIED-` | 決定（覆されたものを除く）が名指す、書き換えてよい文書の項目があるのに、その項目を持つ文書のどの項目にも節にも、その決定の trace が無い（以下 6 つは `scripts/prd-graph check` が出す） |
| `ST-ABBREV-ID-` | 既知の項目 ID の略記（例 `RUN048`）。当たる ID が 1 つだけのときに出す |
| `ST-DOC-FLOW-TABLE-` | 項目の「> 条件の値:」の値の集合が、trace が指す流れの判断の同じ名前の入力の値と違う |
| `ST-GLOSSARY-BACKREF-` | 用語表の行が「定義は SP-X」と示すのに、SP-X の本文にその語が無い |
| `ST-HOLD-PROPAGATION-` | この run で変えた項目が保持規則の触れる項目を参照するのに、その保持規則も「裁定が下るまで」も持たない（degraded） |
| `ST-FIELD-SPELLING-` | 「A・B・C の 3 項目」のように欄の要素を日本語の名前だけで述べ、同じ文にキーの綴りが無い（degraded） |
| `ST-STATE-` | 状態 × イベント表の欠け・非決定・図との食い違い・到達不能・出口なし・終端不能トラップ・複数初期状態・軸の外の値（書式は `references/document-structure.md` §6） |
| `ST-DT-` | 判定表の組み合わせの欠け・重なり・宣言外の値（書式は同 §2.8） |
| `ST-FLOW-` | 流れの形と閉包の欠陥、出典の欠け・形の誤り・実在しない出典（case の出典を含む）、判断の判定表の欠け・重なり・宣言外の値（`ST-FLOW-DT-`）と表の欠落・枝との食い違い、全枝が同じ行き先で下流が値を使わない判断（`ST-FLOW-SAME-NEXT-`）、経緯の印（`ST-FLOW-HISTORY-`）、項目が当たっていない要素、実在しない要素への当て。裁定で閉じた未決だけを出典に持つ要素は指摘ではなく stdout の `open_only` に出し、script が settle で直させる |

`not_checked` は失格ではなく「材料が無くて実行できなかった検査」と「範囲外として意図して見ない検査」である。`ST-NOTCHECKED-TRACE-<文書>` は meta が
無く trace を検査していないこと、`ST-NOTCHECKED-FLOW` は flow が無いこと、`ST-NOTCHECKED-FLOW-UNATTACHED` は
仕様書を書くランで項目の当たっていない要素の振り先の仕様書がまだ無いこと、`ST-NOTCHECKED-FLOW-NO-ORIGIN` は要求文書だけのランで要求の発生源（§11.1）に届かない要素を振らずに見ていないことを示す。「指摘 0 件」と混同させない
ため、別の配列で返る。
