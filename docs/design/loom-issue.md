# loom: 計画を Issue にする（スキル issue と mode plan）

この文書は [loom-playbook](loom-playbook.md) で廃止が決まった（Issue 化を loom から外す。[変わるもの](loom-playbook.md#変わるもの) の 14）。ファイルとスキル issue は [P7](loom-playbook.md#実装の順序) で消す。下の本文は、それまでの記録としてそのまま残す。

作業を始めるときの計画を、親の GitHub Issue と、phase ごとの sub-issue に、作業に移れる細かさで書くための方式設計。loom の [決定 9](loom.md) を受け、スキル `issue` と router（`loom:router`。ディレクトリは `skills/loom/`）の mode `plan`、design に足す phase を決める。入口を router 1 つにして兄弟を隠し、兄弟の本文を ledger の `body` で出す形（loom の決定 8、[入口と playbook](loom.md#入口と-playbook341)）の上に足す。loom 全体の責務・不変条件・契約は [loom](loom.md) が正本で、この文書はそこへ足す分だけを書く。op の名前と入出力・契約ファイルのスキーマ・定数は決めない。

## 目次
- [mode plan](#mode-plan)
- [design の phase](#design-の-phase)
- [スキル issue](#スキル-issue)
- [S12 issue と plan](#s12-issue-と-plan)
- [未確認の前提](#未確認の前提)
- [やらないこと](#やらないこと)
- [利用者に聞くこと](#利用者に聞くこと)

## mode plan

並びは goal → design → audit（設計）→ issue（前の版の loom.md の「スキル loom」の並びの表。その表は loom-playbook.md で消した）。

- 判断：plan は計画だけを成果物にする流れで、実装を始めない（決定 9）。設計の検査の後の振り返りは create と同じ位置で行い、設計の欠陥は issue より前に design へ戻す。check・テストの argv は受けない。Claude Code・Antigravity などの plan mode で書いた計画は、入力のファイル（`--input`）として渡し、goal と design の方式設計の役が読む。決定の記録は goal にしか届かないので、計画の本文は決定の記録に入れない。外の計画の有無で並びを変えない。plan を別のスキルにしないのは、並びを data として持つ所が router の mode の表で、別のスキルに並びを持たせると、差し戻しの制御が 2 か所になるため。router の索引の playbook（兄弟の SKILL.md）は 1 つのスキルの本文で、段の並びを持たないので、plan の置き場にならない。
- 判断：issue はほかの兄弟と同じく呼び出し候補から隠す（`disable-model-invocation: true` と、Codex の `agents/openai.yaml` の `policy.allow_implicit_invocation: false`）。router の索引に issue の行を置き、Issue を作り直す・同期するだけの依頼（plan の `stateDir` での呼び直し）は playbook として辿る。plan の段でも単体でも、router は ledger の `body issue` で本文を出して従う。
- 判断：plan の後の実装は、phase ごとに新しい `stateDir` の create（既存のコードを直すなら update）で始め、その phase の sub-issue（phase が 1 つなら親）の本文を入力に渡す。1 つの phase が 1 つの PR になり、Issue が `stateDir` をまたいで計画を運ぶ。plan の `stateDir` を create に引き継がないのは、ledger の init が既にある台帳を拒み（`store.mjs`）、check・テストの argv も run の始めに固定するため。phase の run の goal と design は Issue から作り直すので、単位の切り方が計画と違いうる。違いは Issue に戻さず、その run の design の写しと PR に残す。
- 判断：plan は create の型だけで design を呼ぶ。既存のコードの現状の検査・症状の提示・基準値（update の前置き）は plan では通らず、phase ごとの update の run で通す。

## design の phase

- 判断：方式設計の役は、単位を phase（1 つの PR として着地させる束）にまとめ、phase ごとに目的を 1 文で書き、依存する phase を挙げる（決定 9）。phase どうしは線形の順でなく依存のグラフで、どの phase にも依存しない phase は trunk から独立に分かれて着地できる（pstack の一次の依存のグラフ）。単位は「1 体が 1 回で設計・実装・検査できる大きさ」で、PR として単独で着地できる大きさとは違うので、単位をそのまま Issue に写さない。scripts は、全ての単位がちょうど 1 つの phase に入ること、phase の依存が閉路を作らず、挙げた phase が実在すること、単位の `depends_on` の先が、同じ phase か、その phase が推移的に依存する phase にあることを照らし（`test_uses` の持ち主は、既にある逆向きの依存の検査と合わせて同じ所に必ずある）、合わなければ方式設計を受理しない。持ち主の無い `test_uses`（どの単位も持たない既存のテストやファイル）は照らさない。phase の id は方式設計の役が付け、方式設計のやり直しでは既にある id を保つ（issue は id で Issue と対応づける）。phase は mode によらず毎回書く（plan のときだけ書く分岐を置かない）。implement の順は今のまま依存の順で、phase は変えない。
- 判断：phase は design の版に入れず、別の指紋（phase の指紋）を契約に持つ。版に入れると、束ね方だけの変更で test と implement が古いと判じられて呼び直されるため（loom の `next` は design の版の一致で古さを判じる）。issue は design の版と phase の指紋の両方に結ぶ。契約の欄の名前は、audit の段（`--phase`・`phase.json`）と混ざらない名にする（下の層）。
- 判断：完了のとき、設計の写しを `out/design/` へ出し、各ファイルの指紋を契約の `files` に書く。今は、契約の `files`・`arch_file`・`units[].file` が `<stateDir>/design/docs/` の絶対 path で（`design-core.mjs`）、ほかのスキルがその path をそのまま読んでいる。loom は `files` を設計の検査の対象にし（`loom-cli.mjs`）、test・implement・verify は `arch_file` と `units[].file` を役に渡す。`design/docs/` は `next` のたびに描き直す design 自身の置き場なので、読む時点によっては、契約の版より新しい、照合していない設計書を読むことになる。完了の時点の写しを `out/design/` に置き、3 つの欄をその写しと指紋を指す形に変え、読み手を全てそちらへ移す（S12）。移し終えたら、`design/docs/` を指す path を、design のほかのスキルの scripts も契約も持たない（INV-4 を、置き場の規則としてだけでなく契約の形で守る）。

## スキル issue

- 移設元：無い（新しく作る）。Issue の文案を承認の後に `gh issue create` で起票する前例は prd-spec（`plugins/loom/skills/prd-spec/SKILL.md` の「Issue」の手順）。
- 判断：入力は goal と design の契約だけにする（決定 9）。init は、goal の契約が無いか照合済みでない（ledger の `goalVerified`）、受け止められていない成果が残る、design の status が complete でない、design の契約の goal の版が goal の契約の版と違う、契約の `files` の指紋が中身と合わない、のどれかなら拒む。loom は issue の前に、audit・design の前と同じく goal の `next` を前置きに流し、引用元の鮮度を確かめる。goal を飛ばす経路や、外の計画から直接 Issue を書く経路を置かない。外の計画は goal と design の入力として通り、Issue に載る中身は全て照合を通ったものになる。
- 判断：本文は役に書かせず、scripts が契約から描く。中身は goal と design が照合済みで、役に書き直させると照合していない文が Issue に入るため（[責務の境界の基準](loom.md#責務の境界の基準) の、静的に決まるものはコードにする規則）。このスキルは役を持たず、起動数を増やさない。
  - 親の Issue：目標、受け入れ基準（種類つき）、制約、phase の一覧（順・目的・依存する phase）、単位をまたぐ境界の約束の要約。
  - phase の sub-issue：phase の目的、依存する phase の Issue の番号、含む単位ごとの責務・持つファイル・テストのファイル・効く基準の本文、単位ごとの詳細設計（受け入れ・振る舞い・ケース）、確かめ方。確かめ方は、phase の単位が効く受け入れ基準ごとのチェックボックスで、基準の種類（再現・振る舞い不変・数値・種類なし）と、goal の契約が種類ごとに持つ欄（再現なら `symptom`、数値なら `fail` の op・value・unit。指標は基準の本文が言う）を写す。数値の測り方（テストの argv）と基準値は issue が写さず、phase の run で loom が受けて固定し、verify が測ると 1 文で注記する。issue の入力は goal と design の契約だけで、どちらも測り方と基準値を持たないため。種類の無い確かめ方の欄を issue が作り足さない。テストのファイルは、そのチェックボックスの下に並べる。
- 判断：本文は手元の path を指さない。`stateDir` は作業ツリーの外にあって消えうるので、Issue だけを読んで作業に移れるように、設計書の中身を本文に写す。設計書は design が完了のときに `out/design/` へ出した写しで（[スキル design](#design-の-phase)）、issue の scripts は ledger の読み出しの API 越しに、契約の `files` の指紋と照らして読む（INV-2・INV-4）。今の ledger の読み出しは契約の JSON だけを返すので、同じスキルの `out/<skill>/` にあって契約の `files` に指紋つきで挙がったファイルだけを読む口を ledger に足す（S12）。挙がっていないファイル、`out/<skill>/` の外を指すもの、指紋の合わないものは拒む。写しには前提の path（入力の絶対 path、update の基準値の path）が入りうるので、作業ツリーの外を指す決まった root（`/Users`・`/home`・`/tmp` など。列挙は issue の scripts が持つ）の下の絶対 path はファイルの名前に置き換え、描いた本文にその形が残れば発行しない。列挙に無い root の下の path（`/data/…`）と Windows の path は置き換えず、限界として issue の SKILL.md に書く。
- 判断：phase が 1 つなら、親の Issue だけを作り、sub-issue を作らない。分けて追う対象が無いため。このとき親の本文に、sub-issue に載せる中身（単位ごとの責務・ファイル・詳細設計・確かめ方）も載せる。判定は phase の数だけで決まり、役は判断しない。同期で phase が 1 から増えたら、親の本文を描き直し、新しい phase の sub-issue を作る（どちらも承認の後）。
- 判断：作る順は、親、次に phase を依存のグラフの位相順（同じ位置では方式設計の役が書いた順）にする。依存先の phase の Issue は先にできているので、本文に番号を書いてから作れ、作った後に本文を直す往復が要らない。sub-issue の並びも同じ順にする。親の本文の phase の一覧には、依存のグラフ（どの phase が独立に着地でき、どれがどれを待つか）を載せる。
- 判断：作る前に承認を取る。Issue の作成は外から見える操作なので、描いた下書きを `out/issue/` に書いて needs_input で止め、利用者の answer を受けてから GitHub を変える `gh` を流す（操作を決めるための読み出しは承認の前にも流す）。承認は下書きの指紋に結び、承認の後に goal か design の版、phase の指紋が変わったら承認を無効にして描き直す。answer は、ほかの needs_input と同じく loom が利用者へ中継して受けたものだけを使い、司令塔が自分で answer を書かない（[スキル loom](loom.md#スキル-loom) の回答の規則）。
- 判断：途中で落ちても二重に作らない。sub-issue 1 件の外への操作は、作る・親に結ぶ（`addSubIssue`）・並べる（`reprioritizeSubIssue`）の 3 つで、操作ごとに終わったことを番号と本文の指紋とともに契約に書く。呼び直しは、記録と GitHub の今の状態（親の sub-issue の一覧）から残りの操作を決めて続ける。作った後、記録の前に落ちた場合に備え、本文に run と phase の目印を埋め、続ける前に親の sub-issue の一覧と、repo の Issue の一覧（search ではなく、作った時刻より後の一覧）から目印を探す。search の索引の遅れで見落とさないため。
- 判断：設計が変わったら同期する。同期を起こすのは plan の `stateDir` で plan（か issue の単独）を呼び直したときだけで、phase ごとの実装の run は issue を呼ばない。design の版か phase の指紋が変わったら描き直し、phase の id で既にある Issue と対応づける。本文の指紋が変わった開いている Issue は、承認の後に本文を更新する。GitHub 上の今の本文の指紋が記録と違う（人が直した）ときは上書きせず needs_input で返す。新しい id の phase は承認の後に作る。閉じた Issue の phase が変わったとき、id が消えたときは needs_input で利用者に返し、自分では閉じない・開き直さない・消さない。どれも他の人に見える操作で、戻せないため。
- 判断：sub-issue を作れない repo（API が無い、権限が無い）では blocked で止める。親の Issue のタスクリストで代える経路を置かない（決定 9）。
- 判断：description の境界。issue は「固定した目標と設計から Issue を作る・同期する」だけを受ける。計画を立てることは goal と design、計画から Issue までの通しは router の plan、決めきれない論点の裁定を起票することは prd-spec が受ける。prd-spec の起票は、要求文書の保持規則ごとの Issue の一覧で、phase の構造を持たないので、issue に寄せない。
- pstack：複数の PR に分かれる作業の計画（出典 `skills/poteto-mode/playbooks/multi-phase-plan.md`。[pstack から取り込む知見](loom.md#pstack-から取り込む知見)）。一次（`https://raw.githubusercontent.com/cursor/plugins/main/harness/pstack/claude-code/skills/poteto-mode/playbooks/multi-phase-plan.md`、2026-12-09 に読んだ。commit は表示されない）と照らした。
  - 取り込む：計画だけを成果物にし実装しないこと、PR ごとの依存・触るファイル・1 つの変更・見える結果・確かめ方、依存のグラフ（trunk から独立に分かれるものを示す）、1〜2 ファイルで方針が明らかなら計画しないこと、実行は明示の指示で始めること。
  - 一次と違えるもの：一次の成果物は手元の計画のファイルで、Issue に触れない。利用者が Issue と sub-issue にすると決めた（決定 9）。計画しない条件は、役に判断させず phase の数で静的に決める（[loom の判断](loom.md#pstack-から取り込む知見)）。
  - 取り込まないもの：操作を変える PR を利用者のレビューの後にだけ merge する集合（review-gated set）を issue は分けない。どの PR が操作を変えるかは役の判断で、issue は役を持たないため。merge の可否は PR のレビューで決まる。未決の問いを試作で先に決めること（一次の prototype の playbook）は issue に置かない。未決の問いは goal と design の needs_input で決め、issue は照合を通った後の契約だけを読むため。

**退けた案。**
- 単位を 1 つずつ sub-issue にする：単位は 1 体の作業の大きさで、PR の大きさではない。依存する単位のテストがそろわないと単独で着地できない単位もある。
- phase を issue の役が決める：着地の順と束は方式設計の判断で、依存と境界の約束を知る方式設計の役が持つ。issue に役を置くと、設計の判断が 2 か所に分かれ、起動も 1 体増える。
- goal なしでも動く経路を残す：経路が 2 つになると、照合を通らない受け入れ基準が Issue に載る経路が残り、保守する分岐も増える。
- sub-issue が使えないときにタスクリストで代える：代わりの経路は進捗の集計と同期の規則が別になり、例外を 1 つ抱える。

下の層で決めるもの：op の名前と入出力、`issue.json` のスキーマ、本文の見出しと目印の書き方、GitHub の repo の指定の仕方、本文が GitHub の長さの上限を超えるときの扱い。

## S12 issue と plan

依存は S5・S9（[実装の順序](loom.md#実装の順序)）。

PR は 4 つに分ける。S12 の 1 は design の phase と照合、S12 の 2 は設計の写しと ledger の `readAttached`、S12 の 3 は issue の実体（未公開）と ledger の ISSUE の契約、S12 の 4 は router の `plan`・索引の行・呼び出し候補から隠す設定の照合・公開。公開済みの loom が未公開の issue を呼ぶ期間を作らないため、plan の行と公開を同じ S12 の 4 に入れる。

- やること：design の方式設計に phase とその照合を足し、design の契約に phase と phase の指紋を載せ、完了のときに設計の写しを `out/design/` へ指紋つきで出し、契約の `files`・`arch_file`・`units[].file` をその写しと指紋を指す新しい形にする。今の読み手（loom の設計の検査の対象、test・implement・verify が役に渡す `arch_file` と `units[].file`）を新しい形へ移し、`plugins/loom/skills/design/references/design.md` の下流の読み方の記述を直す。ledger に、契約の `files` に指紋つきで挙がった `out/<skill>/` のファイルを読む口を足す。issue を `.agents/skills/issue/` に作る（描画・承認・発行・再開・同期）。issue の frontmatter と `agents/openai.yaml` で呼び出し候補から隠し、router の SKILL.md の索引に issue の行を足す。loom の並びの表と status の mode に plan を足し、description の境界（loom・issue・prd-spec）を書く。公開済みの loom が未公開の issue を呼ぶ期間を作らないため、issue の公開（`manage-marketplace-plugin` で loom へ足す）と loom の plan の行は同じ PR で入れる。
- 完了の条件：
  - design の契約：`files`・`arch_file`・`units[].file` が全て `out/design/` の写しを指し、指紋が中身と合う。loom・test・implement・verify の scripts と契約に `design/docs/` を指す path が無いことを、INV-4 の静的な検査で確かめる。検査器は S12 まで INV-1〜INV-3 しか持たなかったので、loom.md の INV-4 の行の規則（ledger の外の `readLog` の参照）と、design のほかのスキルの scripts での `design/docs` の参照を違反にする規則を、S12 で検査器に足す（[設計の写し](../../plugins/loom/skills/design/references/design.md#設計の写しoutdesign-と指紋s12)。loom.md の INV-4 の行に足し、規則の正本は ledger の [references/api.md の「INV-4 契約」](../../plugins/loom/skills/ledger/references/api.md#inv-4-契約)）。読み手を移した後も、既にある loom・test・implement・verify のテストが通る。
  - design：phase に入らない単位、2 つの phase に入る単位、閉路のある phase の依存、実在しない phase への依存、自分の phase が推移的に依存しない phase の単位に依存する単位、そうした phase にあるテストの持ち主を使う単位を含む方式設計を、それぞれ受理しない。互いに依存しない 2 つの phase（trunk から独立に分かれるもの）は受理する。
  - issue：`gh` を PATH の差し替えに置いた fixture で、次を確かめる。承認の前に GitHub を変える `gh` を呼ばない（操作を決めるための読み出しは流す）。作成の途中で落とした run を呼び直しても二重に作らない（記録の前に落ちた場合を含む）。design の版を変えた run で、本文が変わった開いている Issue だけを更新し、閉じた Issue の変更・消えた phase・GitHub 上で人が直した本文で needs_input を返す。sub-issue の作成・結び・並べの失敗で blocked になり、呼び直しで残りの操作から続く。phase が 1 つなら sub-issue を作らず、親に詳細設計が載る。本文に、列挙した root の下の絶対 path が無い。指紋の合わない設計書の写しで init を拒む。
  - issue の発行・再開・同期の状態機械を形式モデルに書き、TLC で不変条件（二重に作らない、結ばれない子を残したまま complete にしない、承認の前に作らない・変えない、閉じた Issue と人が直した本文を変えない）を照らし、規則を壊した変異で落ちることを示す。モデルは 1 run の中の作る・結ぶ・並べる・本文の更新と、各操作の後の落ちを持ち、phase の数と呼び直しの回数を小さく区切る。GitHub の側の遅れ・失敗の種類と、answer が利用者から来たことはモデルの外で、fixture とレビューで見る（モデルとの対応・探索範囲・未検証の部分を S12 の成果に書く）。
  - loom：plan の小さい fixture が issue の complete で止まり、test・implement・verify を呼ばない。
  - 入口：issue が呼び出し候補から隠れ、router の索引の行に入り、`body issue` で本文を出せることを、[入口と playbook](loom.md#入口と-playbook341) のテストが照らす（隠すスキルの数と索引の行の数が 1 つずつ増える）。
  - 本物の GitHub の repo での通しは、利用者が承認した使い捨ての repo で 1 回流す（外から見える操作のため、承認なしに流さない）。

## 未確認の前提

| 前提 | 確かめ方 | 違ったときの扱い |
|---|---|---|
| GitHub の Issue の一覧の API が、作った直後の Issue を目印つきで返す（search の索引の遅れを避けられる） | S12 で、作った直後に一覧から目印を探す最小の run を、使い捨ての repo で流す | 返らないなら、作る前に契約へ「作りかけ」を書き、呼び直しは needs_input で利用者に確かめる |
| `gh` から sub-issue を作り、並べられる（GraphQL の `addSubIssue`・`reprioritizeSubIssue` があることは 2026-12-09 に確かめた。`gh` の版ごとの専用の口の有無は確かめていない） | S12 で、`gh api` で親と子を作って並べる最小の run を、利用者が承認した使い捨ての repo で流す | 作れない環境は blocked で止める（[スキル issue](#スキル-issue)） |
| 方式設計の役が、phase を PR として見られる大きさに切れる | S12 の fixture と、最初の数回の実際の run で phase ごとの単位とファイルの数を見る | phase の大きさの上限（単位かファイルの数）を scripts で照らす |

## やらないこと

- issue は Issue を自分で閉じない・開き直さない・消さない。承認の前に Issue を作らない・変えない。
- Issue と PR を結ばない（PR の本文に `Closes` を書くのは PR を作る側）。plan で実装を始めない。

## 利用者に聞くこと

1. **Issue に付ける属性。**（[スキル issue](#スキル-issue)）ラベル・マイルストーン・担当者・Projects を付けず、repo の Issue テンプレートにも合わせない既定でよいか。付けるなら、値を利用者が run の始めに固定して渡す形にする（役に選ばせない）。
