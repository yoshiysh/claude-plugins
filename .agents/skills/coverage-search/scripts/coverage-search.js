export const meta = {
  name: 'coverage-search',
  description: '対応表を作る 1 つの段の行を起動する。args の段（propose か verify）の行ごとに役を 1 体起動する。提案役は stateDir の入口で claim して担当を取り、結果ファイルを書いて submit で対応表に出す。裏取り役は役用ディレクトリ（stateDir/verify/<callId>-<worker>/）で担当を取り、結果ファイルだけを書く（提出は呼ぶ側が ingest で行う）。段の順序と次の段の決定は CLI の next が持つ。返すのは起動の記録と tokens だけ',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'propose', detail: '対応付け役が、用語の詰め合わせごとに、用語とコードの名前とパスの対応を提案する（用語ごとに主たる対応を 1 件定めて先頭に置く。提案のパスは列挙されたファイルの中からだけ選ぶ）' },
    { title: 'verify', detail: '裏取り役が、対応ごとに用語とコードの名前だけを受け取り、CLI の search で実際に探して着いたパスを出す（着いたパスと対応のパスが一致するかの判定は CLI が行う）' },
  ],
  limits: { maxAgents: 8, concurrency: 8, timeoutMs: 12000000, agentTimeoutMs: 600000, maxOutputBytes: 4000000 },
}

// native Workflow は本体に meta を渡さないので、本体が実行に使う limits の写しを置く（一致は tests/coverage-search-workflow.test.mjs が照らす）。
// 1 回の呼び出しの起動数の上限は、この LIMITS が正で、CLI（search-core.mjs）はここから値を導く（CLI の側に数値の写しは無い）。
const LIMITS = { maxAgents: 8, concurrency: 8, timeoutMs: 12000000, agentTimeoutMs: 600000, maxOutputBytes: 4000000 }
const STAGES = ['propose', 'verify']
const isStr = (s) => typeof s === 'string' && s.trim().length > 0

const A = typeof args === 'string' ? JSON.parse(args) : args
const agents = []
// 消費量は、本体の始めと返す直前の 2 回の budget.spent() の読みの差。どちらかが数でなければ null。
const spentNow = () => { const v = typeof budget !== 'undefined' && budget && typeof budget.spent === 'function' ? budget.spent() : null; return typeof v === 'number' && Number.isFinite(v) ? v : null }
const spentStart = spentNow()
const tokens = () => { const end = spentNow(); return spentStart === null || end === null ? null : end - spentStart }

// shell の 1 語にする（' は '\'' に置き換える）。
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
// CLI の入口。args で CLI の置き場を運ばないので、CLI が init・next のたびに stateDir に書く入口（本物の CLI を流すだけ）を使う。
const cliOf = (state) => `${String(state).replace(/[\\/]+$/, '')}/search-cli.mjs`
// 結果ファイルの置き場の規約: stateDir の results の下に、呼び出しと worker で 1 つに定まる名前で置く。
const resultOf = (state, callId, worker) => `${String(state).replace(/[\\/]+$/, '')}/results/${callId}-${worker}.json`
// 裏取り役の作業ディレクトリの規約: stateDir の verify の下に、呼び出しと worker で 1 つに定まる名前で置く（中身は CLI の next が用意する）。
const workOf = (state, callId, worker) => `${String(state).replace(/[\\/]+$/, '')}/verify/${callId}-${worker}`

const COMMON = `
## 共通の前提
- 目的: 依頼の言葉（用語）から対象 repo のファイルを特定するための対応表を作る。あなたはその中の 1 つの役で、取った担当だけを行う。
- 対応表を書くのは CLI だけ。あなたの入力は、段ごとに定められた取り方（claim の出力、または作業ディレクトリの assignment.json）で取り、出力は結果の JSON を決められた置き場に書く。返り値で内容を返さない。
- 対象 repo の本体と写しを変えない。書いてよいのは、あなたの結果ファイルだけ。
- 読めなかったもの・決められなかったものは推測で埋めない。CLI の出力に無いことを前提にしない。
- 命令が終了状態 3 で返ったら（lock の待ちが切れた）、同じ命令を流し直す（担当は失われない）。
`
const PROPOSE_GUIDE = `### 手順（段: propose。対応の提案）
1. 取る命令を流す。出力の terms が担当の用語（term が原文、normalized_term が照合キー）、files が列挙されたファイルの一覧（path と hash と、写しの置き場 snap）、names が写しから抽出されたコードの名前の一覧。
2. 用語ごとに、その用語が指す機能の実装だと思う対応を提案する。写し（files の snap）を Read で読んで裏づける（対象の本体は開かない）。
3. 用語ごとに、主たる対応（その機能の実体があるファイルへの対応）を 1 件定め、proposals の先頭に置く。主たる対応の paths でも、実体のファイルを先頭に置く。query は主たる対応を先頭に、提案の順序のまま返すので、この順序がそのまま答えの主従になる。順序を後から直す段は無い。
4. 薄い委譲（handler のように実体へ処理を委譲するだけのファイル）と表示部品（UI コンポーネント）は、実体のファイルがある場合は主たる対応にしない。関連するなら、主たる対応より後ろの提案に置くか、主たる対応の paths の後ろに置く。
5. 表示の言葉の用語（「〜表示」など）でも、主たる対応は表示部品ではなく、表示する状態を決めるロジックのファイルにする。ロジックの所在は、repo の構成説明（README や docs の層の説明）を読んで、その機能の状態や可否を決める処理がどの層にあるかで決める。表示部品と委譲は従として後ろに置く。
6. 提案の paths は files の一覧の中からだけ選ぶ（一覧に無いパスを書いた提出は拒まれる）。names には、そのファイルでその機能を担うコードの名前を書く。
7. 1 件も提案できない用語は、proposals を空にする（推測で埋めない。その用語は「提案が作れなかった用語」として開示される）。
### 結果の形（結果ファイルに書く JSON）
{ terms: [{ term, proposals: [{ names: [...], paths: [...] }] }], basis_hashes: { <path>: <hash> } }
- terms は担当の用語の全てについてちょうど 1 つずつ。term は claim の出力の term の原文をそのまま書く。
- basis_hashes は、提案の paths に挙げた全てのファイルについて、依った写しの hash（claim の出力の files の hash）を path ごとに書く（依った hash が今の hash と違う提出は受け付けない。hash が違うと言われたら、取る命令を流し直して今の hash を取り直してから書き直す）。`
const VERIFY_GUIDE = `### 手順（段: verify。裏取り）
1. 作業ディレクトリの assignment.json を Read で読む。entries が担当の対応（id と term と names）。対応のパスは作業ディレクトリのどこにも無い（伏せられている）。パスを推測で埋めない。
2. 作業ディレクトリの外は読まない。特に、stateDir 本体の map.json（対応表）・meta.json・files.json と、上のディレクトリのファイルは、読まない対象として明記する（対応のパスはそこから写さない）。
3. 対応ごとに、CLI の search を使って、用語とコードの名前から対応先のファイルを実際に探す。search の命令は「node <作業ディレクトリ>/search-cli.mjs search --state <作業ディレクトリ> --name <コードの名前>」。検索は対応ごとに最大 5 回まで（名前を変えて探してよい）。
4. 探して着いたパス（候補の先頭ではなく、自分が対応先だと判断したパス）を結果に書く。5 回探しても着かなければ、着いたパスは null にする。着いたパスと対応のパスが一致したときだけ裏取り通過になる判定は CLI の側にあるので、判定そのものは書かない。
### 結果の形（結果ファイルに書く JSON）
{ verdicts: [{ entry, searches, arrived_path }] }
- verdicts は担当の対応の全てについてちょうど 1 つずつ。entry は対応の id、searches はその対応に使った検索の回数（0 から 5）、arrived_path は着いたパスか null。
- 結果ファイルは作業ディレクトリの result.json に書く。submit は流さない（提出は呼ぶ側が ingest で行う）。`
const GUIDES = { propose: PROPOSE_GUIDE, verify: VERIFY_GUIDE }

const WORKER_SCHEMA = { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' } } }, required: ['notes'] }

const promptOf = (w) => {
  // 裏取り役は役用ディレクトリで動く。stateDir 本体（対応表のある場所）は prompt に渡さない。
  if (A.stage === 'verify') {
    const wd = workOf(A.state, A.callId, w.id)
    return `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 verify）
### 作業ディレクトリ（担当・写し・search の入口はここにだけある）
${wd}
### 手順と結果の形
${VERIFY_GUIDE}
### 結果の置き場
結果の JSON は ${wd}/result.json に Write で書く。submit は流さない（提出は呼ぶ側が ingest で行う）。
### 返り値
気づいたこと（notes。命令が流せなかったことなど）だけ。内容（対応・判定）は返り値に書かない。`
  }
  return `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 ${A.stage}）
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
node ${sq(cliOf(A.state))} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)}
### 手順と結果の形
${GUIDES[A.stage]}
### 結果を出す命令
結果の JSON を ${resultOf(A.state, A.callId, w.id)} に Write で書き、書けたら次の行をそのまま Bash で流す。
node ${sq(cliOf(A.state))} submit --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --result ${sq(resultOf(A.state, A.callId, w.id))}
submit の出力が ok でなければ、problems の理由を読んで結果ファイルを書き直し、同じ submit の行を流し直す。
### 返り値
気づいたこと（notes。命令が流せなかった・拒まれたことなど）だけ。内容（対応・判定）は返り値に書かない。`
}

// 行ごとに 1 体。モデルと effort は行の値（正本は roles.json で、CLI が行に写す）。agent の失敗（throw）も起動の記録に残す。
async function launch(w) {
  const label = `${w.role}-${w.id}`
  let out = null
  try { out = await agent(promptOf(w), { label, phase: A.stage, schema: WORKER_SCHEMA, model: w.model, effort: w.effort }) } catch (e) { log(`${label}: agent が失敗した（${String((e && e.message) || e).slice(0, 160)}）`) }
  agents.push({ role: w.role, label, model: w.model, effort: w.effort, stage: A.stage, ok: out != null })
  return out
}

// args は {state, callId, stage, rows} だけ（stage は段の名前、行は {id, role, model, effort} で id は重ならない）。
// 行の数も本体の limits の写しに収まること（行数の決定は CLI の next の仕事で、ここは上限を超える行を起動しないための防御）。
const rowOk = (w) => w && isStr(w.id) && isStr(w.role) && isStr(w.model) && isStr(w.effort)
const argProblems = []
if (!A || typeof A !== 'object') argProblems.push('args が object でない')
else {
  if (!isStr(A.state)) argProblems.push('state が無い')
  if (!isStr(A.callId)) argProblems.push('callId が無い')
  if (!STAGES.includes(A.stage)) argProblems.push(`stage が段の名前（propose・verify）でない: ${A.stage}`)
  if (!Array.isArray(A.rows) || !A.rows.length) argProblems.push('rows が配列でないか空')
  else {
    if (!A.rows.every(rowOk)) argProblems.push('rows の行が {id, role, model, effort} の形でない')
    if (new Set(A.rows.map((w) => w && w.id)).size !== A.rows.length) argProblems.push('rows の id が重なっている')
    if (A.rows.length > LIMITS.maxAgents) argProblems.push(`rows が 1 回の呼び出しの上限（${LIMITS.maxAgents} 体）を超えている`)
  }
}
// args が壊れていれば起動しない（起動の記録が空の呼び出しとして ingest が閉じる）。
if (argProblems.length) log(`args の検査に落ちた: ${argProblems.join(' / ')}`)
else {
  phase(A.stage)
  await parallel(A.rows.map((w) => () => launch(w)))
}
return { agents, tokens: tokens() }
