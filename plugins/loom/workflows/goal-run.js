export const meta = {
  name: 'goal-run',
  description: 'goal の波を流す',
  whenToUse: 'goal から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'goal', detail: '目標の照合役が、担当を取り、依頼文・決定の記録・仕様と目標・基準・制約の項目を台帳から引き、求められている成果とそれを受け止める項目を台帳に出す' },
  ],
  limits: { maxAgents: 1, concurrency: 1, timeoutMs: 3600000, agentTimeoutMs: 3000000, maxOutputBytes: 1000000 },
}

// <checks> ここから </checks> までは CLI（goal-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
// <ledger-checks>
// 引用の照合と層の名前。ledger/scripts/canon.mjs の <ledger-checks> 区間が正本。
const QUOTE_MIN = 12
const isStr = (s) => typeof s === 'string' && s.trim().length > 0
const arr = (a) => (Array.isArray(a) ? a : [])
// repo からの相対 path で、空・.・.. の区切りを含まない。
const isRel = (f) => isStr(f) && !f.includes('\\') && !f.split('/').some((s) => s === '' || s === '.' || s === '..')
// 値を key の順に並べた JSON の文にする（同一性の hash の元）。
const canon = (v) => (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v))
// 行番号は外して照らす（「N| 」の形と、Read の「   N\t」の形）。
const stripNums = (s) => String(s ?? '').replace(/(^|\n)[ \t]*\d+(\| ?|\t)/g, '$1')
const norm = (s) => stripNums(s).replace(/\s+/g, ' ').trim()
// 短い引用は、本文の全体か、本文の空でない 1 行の全体を引くときだけ受け付ける。
const wholeLine = (n, text) => String(text).split('\n').some((l) => l.trim() && norm(l) === n)
// 行ごとに code fence の中か（開きと閉じの行を含む）。閉じは開きと同じ文字で開き以上の長さの行だけ。閉じない fence は終わりまで。
// 資産の切り方と見出しだけの引用の判定が同じ式を使う。
function fenceMask(lines) {
  const out = []
  let open = null
  for (const l of lines) {
    if (open) {
      out.push(true)
      const c = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l)
      if (c && c[1][0] === open[0] && c[1].length >= open.length) open = null
      continue
    }
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l)
    const opens = !!m && !(m[1][0] === '`' && m[2].includes('`'))
    if (opens) open = m[1]
    out.push(opens)
  }
  return out
}
// 本文を引く役に渡す引用の規則の文（quoteProblem が受け付ける引用を述べる。字数は QUOTE_MIN から作る）。quoteProblem で照らす引用を返す役の prompt だけが埋め込む。
const QUOTE_RULE = `引用は ${QUOTE_MIN} 字以上にする。${QUOTE_MIN} 字未満の短い引用は、本文の全体か、本文の空でない 1 行の全体を引くときだけ受け付ける。見出しの行だけの引用は証拠にならない。結果の中の引用の 1 つでも合わなければ、その提出ごと拒まれる。`
function quoteProblem(q, text) {
  const n = norm(q)
  const body = norm(text)
  if (!n) return '引用が空'
  if (n.length < QUOTE_MIN && n !== body && !wholeLine(n, text)) return `引用が ${QUOTE_MIN} 字未満`
  if (!body.includes(n)) return '引用が本文に逐語で無い'
  const ls = String(text).split('\n')
  const fenced = fenceMask(ls)
  const headings = ls.filter((l, i) => !fenced[i] && /^#{1,6}\s/.test(l)).map((l) => norm(l.replace(/^#{1,6}\s*/, '')))
  if (headings.includes(n.replace(/^#{1,6}\s*/, '')) && n !== body) return '見出しだけの引用は読んだ証拠にならない'
  return null
}
// 原因の 5 つの層（AUDIT_LAYERS）と、戻す先の 4 つの層（ROUTE_LAYERS）。
const AUDIT_LAYERS = ['方針', '要求', '方式設計', '詳細設計', '実装']
const ROUTE_LAYERS = ['目標', '設計', '実装', '進め方']
// 原因の層を、戻す先の層に写す。
const LAYER_MAP = { 方針: '目標', 要求: '目標', 方式設計: '設計', 詳細設計: '設計', 実装: '実装' }
// 生成物の ID の層（references/api.md「段・層・todo・指摘（P1）」）。
const LAYER_IDS = Object.freeze(['goal', 'analysis', 'prd', 'spec', 'test', 'design', 'impl'])
// </ledger-checks>

// <goalmap> 目標・基準・制約の引用と、目標の照合役の返り値の静的な照合。正本はこの区間の 1 か所で、CLI（goal-core.mjs）が同じ文を読み込んで使う。
// <ledger-checks> の norm・isStr・arr だけを使う。
const CITE_MIN = 12
const CITE_TAIL = /〔\s*([A-Za-z]+)\s*[:：]\s*([^〔〕]*?)\s*〕\s*$/
// 1 行 1 件:「- ID: 本文 〔request: 逐語の引用〕」。引用は行の末尾に 1 つ以上並べ、引用元は request（依頼文）か decisions（決定の記録）か spec（監査済みの仕様。渡されたときだけ）。
// 空行と見出しの行は読み飛ばし、それ以外の「- 」で始まらない行は prose に行番号を返す（受け付けるかは呼び出し側が決める）。
// 欄の行「  - name: 値 〔request: 逐語の引用〕」（行頭の半角空白 2 字以上、英小文字だけの名前、: か ：）は、直前の項目の fields に { name, text, cites } で付ける。
// 欄の行は項目の行か別の欄の行の直後に置く（空行・見出し・prose を挟めば付けずに problems）。欄の名前の閉集合は知らない。
// 欄を読むのは fields が真のとき（受け入れ基準）だけで、他では字下げした行も prose にする。
function splitCites(s) {
  let body = s.trim()
  const cites = []
  for (let c; (c = CITE_TAIL.exec(body));) {
    cites.unshift({ source: c[1], quote: c[2] })
    body = body.slice(0, c.index).trim()
  }
  return { body, cites }
}
function parseCited(text, prefix, fields = false) {
  const items = []
  const problems = []
  const prose = []
  let last = null
  String(text ?? '').split('\n').forEach((line, i) => {
    if (!line.trim() || /^#{1,6}\s/.test(line)) { last = null; return }
    if (fields && /^ {2,}-\s/.test(line)) {
      const f = /^ {2,}-\s+([a-z]+)[:：](.*)$/.exec(line)
      if (!f) { problems.push(`${prefix} の ${i + 1} 行目の欄の行の形が崩れている（「  - 英小文字の名前: 値 〔request: …〕」で書く）`); return }
      if (!last) { problems.push(`${prefix} の ${i + 1} 行目の欄 ${f[1]} を付ける項目が無い（欄の行は項目の行か欄の行の直後に、空行や見出しを挟まずに置く）`); return }
      const { body, cites } = splitCites(f[2])
      if (!body) { problems.push(`${last.id} の欄 ${f[1]} の値が空`); return }
      ;(last.fields = last.fields || []).push({ name: f[1], text: body, cites })
      return
    }
    const m = /^-\s+(.*)$/.exec(line)
    if (!m) { prose.push(i + 1); last = null; return }
    const { body, cites } = splitCites(m[1])
    const idm = /^([A-Z][A-Z0-9]*\d)[:：]\s*(.*)$/.exec(body)
    last = { ...(idm ? { id: idm[1], text: idm[2] } : { id: `${prefix}${items.length + 1}`, text: body }), cites }
    items.push(last)
  })
  const ids = items.map((x) => x.id)
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) problems.push(`${prefix} の id が重複している: ${id}`)
  return { items, problems, prose }
}
// 引用元の本文。sources は { request: 文字列, decisions: 文字列, spec: 文字列 }（decisions と spec は無ければ省く）。
// 短い引用は、引用元の 1 件（依頼文・仕様の全体か、依頼文・仕様の空でない 1 行、決定の記録の 1 行）の全体を引くときだけ受け付ける（前後の空白は除く）。
// parts は依頼文のまとまり（--parts があるときだけ）。まとまり 1 つの全体も、依頼文の 1 件に数える。
function citeSources(sources, parts = []) {
  const out = {}
  for (const [k, t] of Object.entries(sources || {})) {
    if (typeof t !== 'string') continue
    const bullets = t.split('\n').map((l) => /^-\s+(.*)$/.exec(l)).filter(Boolean).map((m) => m[1].replace(/^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*[:：]\s*/, ''))
    const rows = k === 'request' || k === 'spec' ? t.split('\n').filter((l) => l.trim()) : []
    const quotes = k === 'request' ? parts.map((p) => p.quote) : []
    out[k] = { text: norm(t), whole: [norm(t), ...[...bullets, ...rows, ...quotes].map(norm)] }
  }
  return out
}
// 目標の照合役に渡す引用の規則の文（citeProblem が受け付ける引用を述べる。字数は CITE_MIN から作る）。goal_checker の prompt が埋め込む。
const CITE_RULE = `引用は ${CITE_MIN} 字以上にする。${CITE_MIN} 字未満の短い引用は、引用元の 1 件の全体を引くときだけ受け付ける。1 件とは、依頼文の全体、依頼文の空でない 1 行、決定の記録の 1 行で、決定の記録では行頭の「- 」を除く。決定の記録の短い行は、その行の全体を引く。仕様（spec。渡されたときだけ）は依頼文と同じく、仕様の全体と空でない 1 行の全体を 1 件とし、「- 」で始まる行では「- 」と行頭の ID を除いた本文も 1 件とする。依頼文のまとまり（parts。渡されたときだけ）は、まとまり 1 つの全体も 1 件とする。`
function citeProblem(c, src) {
  const s = src[c && c.source]
  if (!s) return `引用元が ${Object.keys(src).join('・')} のどれでもない: ${c && c.source}${c && c.source === 'spec' ? '（spec は --spec で仕様を渡したときだけ引ける）' : ''}`
  const n = norm(c.quote)
  if (!n) return '引用が空'
  if (!s.text.includes(n)) return `引用が ${c.source} に逐語で無い: ${n.slice(0, 40)}`
  if (n.length < CITE_MIN && !s.whole.includes(n)) return `引用が ${CITE_MIN} 字未満（引用元の 1 件の全体を引くときを除く。依頼文と仕様は空でない 1 行の全体も 1 件。--parts があるときは、まとまり 1 つの全体も 1 件）: ${n}`
  return null
}
// 項目ごとに、引用が 1 つ以上あり、全ての引用が引用元に逐語であるか。
function checkCited(items, src) {
  const p = []
  for (const it of arr(items)) {
    if (!isStr(it.text)) p.push(`${it.id}: 本文が空`)
    if (!arr(it.cites).length) p.push(`${it.id}: 引用が無い（行の末尾に〔request: …〕か〔decisions: …〕か〔spec: …〕を付ける）`)
    for (const c of arr(it.cites)) { const e = citeProblem(c, src); if (e) p.push(`${it.id}: ${e}`) }
  }
  return p
}
// 目標の照合役の返り値: 依頼文と決定の記録と仕様から求められている成果を引用つきで列挙し、受け止める項目の id を付ける。
// src を渡すと引用も照らす（Workflow は本文を持たないので形と id だけ、CLI が引用まで照らす）。
function checkGoalMap(rep, ids, src) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const os = arr(rep.outcomes)
  if (!os.length) p.push('成果が 0 件（依頼文と決定の記録と仕様から、求められている成果を全て挙げる）')
  os.forEach((o, i) => {
    if (!isStr(o && o.outcome)) p.push(`outcomes[${i}]: outcome が空`)
    if (!arr(o && o.quotes).length) p.push(`outcomes[${i}]: 引用が無い`)
    if (src) arr(o && o.quotes).forEach((c, j) => { const e = citeProblem(c, src); if (e) p.push(`outcomes[${i}].quotes[${j}]: ${e}`) })
    for (const id of arr(o && o.items)) if (!arr(ids).includes(id)) p.push(`outcomes[${i}]: 実在しない項目の id: ${id}`)
  })
  return p
}
// どの項目にも受け止められていない成果（落とした要求）。isGap が真の成果は、受け止める項目があっても含める。
const goalGaps = (rep, isGap = () => false) => arr(rep && rep.outcomes).filter((o) => !arr(o.items).length || isGap(o)).map((o) => ({ outcome: o.outcome, quotes: o.quotes }))
// 目標・基準・制約のファイルを読み、引用を照らす（init・answer と、引用元の変化を照らす next が使う。problems が空でなければ台帳を変えない）。
function readGoalFiles({ goal, criteria = '', constraints = '', request, decisions = null, spec = null, parts = [] }) {
  const g = parseCited(goal, 'G')
  const a = parseCited(criteria, 'AC', true)
  const d = parseCited(constraints, 'D')
  const k = decisions != null ? parseCited(decisions, 'K') : null
  const files = [['goal.md', g], ['criteria.md', a], ['constraints.md', d], ...(k ? [['decisions.md', k]] : [])]
  const problems = [...g.problems, ...a.problems, ...d.problems, ...files.flatMap(([f, x]) => x.prose.map((n) => `${f} の ${n} 行目が「- 」で始まらない（1 行 1 件で書く）`))]
  const criteriaItems = a.items.map((x) => ({ ...x, fields: x.fields || [] }))
  const all = [...g.items, ...a.items, ...d.items]
  const ids = all.map((x) => x.id)
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) problems.push(`目標・基準・制約の id が重なる: ${id}`)
  if (!g.items.length) problems.push('goal.md に目標が 1 件も無い')
  const fieldItems = criteriaItems.flatMap((x) => x.fields.map((f) => ({ id: `${x.id}.${f.name}`, text: f.text, cites: f.cites })))
  problems.push(...checkCited([...all, ...fieldItems], citeSources({ request, ...(decisions != null ? { decisions } : {}), ...(spec != null ? { spec } : {}) }, parts)))
  return { goal: g.items, criteria: criteriaItems, constraints: d.items, problems }
}
// </goalmap>

// 役の結果（担当の result_path に書く JSON）の形。役の prompt に載せ、CLI の submit が照合の式（checkGoalMap）の前に形を照らす。
// kinds は基準ごとの種類。種類の閉集合はここに写さず（正本は ledger の CRITERION_KINDS）、役には query の kind_meanings で渡し、CLI が照らす。
const OUTCOMES_SCHEMA = { type: 'object', properties: { outcomes: { type: 'array', items: { type: 'object', properties: { outcome: { type: 'string' }, quotes: { type: 'array', items: { type: 'object', properties: { source: { type: 'string', enum: ['request', 'decisions', 'spec'] }, quote: { type: 'string' } }, required: ['source', 'quote'] } }, items: { type: 'array', items: { type: 'string' } } }, required: ['outcome', 'quotes', 'items'] } }, kinds: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string' } }, required: ['id', 'kind'] } } }, required: ['outcomes', 'kinds'] }
// 結果が schema の形（type・required・enum）に合わないところ。合わない結果は照合の式に渡さずに拒む。
function shapeProblems(v, s, at = '結果') {
  if (!s) return []
  if (s.enum && !s.enum.includes(v)) return [`${at} が ${s.enum.join('・')} のどれでもない: ${JSON.stringify(v)}`]
  if (s.type === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [`${at} が object でない`]
    const p = arr(s.required).filter((k) => !Object.hasOwn(v, k)).map((k) => `${at}.${k} が無い`)
    for (const [k, sub] of Object.entries(s.properties || {})) if (Object.hasOwn(v, k)) p.push(...shapeProblems(v[k], sub, `${at}.${k}`))
    return p
  }
  if (s.type === 'array') return Array.isArray(v) ? v.flatMap((x, i) => shapeProblems(x, s.items, `${at}[${i}]`)) : [`${at} が配列でない`]
  if (s.type === 'string') return typeof v === 'string' ? [] : [`${at} が文字列でない`]
  return []
}
// </checks>

// ---------------- 起動 ----------------
// args は {state, callId, wave, cli}（wave は {id, rows}。行は {id, role, model, effort, stage}、cli は CLI の入口の path）。script は波の行ごとに役を 1 体起動し、
// 役の prompt には担当を取る命令（行の --wave・--model・--effort・--stage を埋める）と手順・役の指示・結果の形だけを置く。
// 入力（目標・依頼文・項目）は prompt に載せず、役が claim と query で台帳から引く。出力は役が submit で台帳に書く。
// script は役の出力を受け取らず、照合・やり直しをしない。返すのは起動の記録（agents）だけ。
const A = typeof args === 'string' ? JSON.parse(args) : args
const agents = []
// shell の 1 語にする（' は '\'' に置き換える）。
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const claimLine = (w, waveId) => `node ${sq(A.cli)} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --wave ${sq(waveId)} --model ${sq(w.model)} --effort ${sq(w.effort)} --stage ${sq(w.stage)}`
// 行の形: 段は goal だけで、id は波の中で重ならない。
const rowsOk = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((w) => w && typeof w === 'object' && ['id', 'role', 'model', 'effort'].every((k) => typeof w[k] === 'string' && w[k]) && w.stage === 'goal') && new Set(rows.map((w) => w.id)).size === rows.length

// 役の指示。照合の規則の文（CITE_RULE）は <checks> 区間の値から作る。写しを書かない。
const GUIDES = {
  goal_checker: `## あなたの役: 目標の照合役
query の inputs の依頼文（request）と利用者の決定の記録（decisions）と監査済みの仕様（spec。あるときだけ）から、利用者が求めている成果を全て挙げる（件数は決めない。同じ成果を重ねない。仕様の項目も成果の出どころとして扱う）。成果ごとに、根拠の逐語の引用（quotes。source は依頼文なら request、決定の記録なら decisions、仕様なら spec）と、その成果を受け止めている目標・受け入れ基準・制約の項目の id（items。inputs の item_ids から選ぶ）を返す。受け止めている項目が無ければ items を空にする。
項目の本文が依頼に無いものを足したか・範囲を狭めたか・手順かは判定しない（項目ごとの引用は init が照らし済み）。
ただし受け入れ基準の書かれた欄（criteria の fields）は例外で、成果の引用と照らす。
基準の欄の値が成果の引用と食い違う（例: 依頼は 200 ms 以内で、欄の値は 20 ms）なら、その基準はその成果を受け止めていないとし、他の項目が受け止めていてもその成果の items を空にする。
そのとき、その成果の outcome の文に、食い違う基準の id と欄の名前を書く。
受け入れ基準（criteria）の全てに、inputs の kind_meanings の意味から種類を 1 つずつ選び、結果の kinds に { id: 基準の id, kind: kind_meanings の kind の値 } で返す（基準ごとに 1 件。目標と制約には付けない）。
種類は基準の本文と依頼文・決定の記録・仕様から選び、書かれた欄に合わせない（種類と欄が合わないときは CLI が利用者に問う）。
inputs に parts（依頼文を分けたまとまり。id・role・quote）があるときは、次も守る。
- 背景（background）と実行指示（instruction）のまとまりも含めて依頼文の全体を読み、付いている role を正しいと仮定しない。role_meanings の意味に照らして、どのまとまりにあっても、成果か制約に当たるものは outcomes に挙げる。
- 今回の作業の進め方の指示（実行指示）と、判断の文脈（背景）に当たるものは outcomes に挙げない。例: 「router を使って試走」は実行指示、「router が依頼を分類できるようにする」は成果。
- request の引用はまとまり 1 つの内側から取り、複数のまとまりを根拠にするなら、まとまりごとに引用を分けて quotes に並べる。まとまりの全体の引用は短くても受け付ける。
${CITE_RULE}
- repo のファイルを書かない・消さない。書いてよいのは担当の result_path だけ。`,
}

const promptFor = (w, waveId) => `## 段 ${w.stage}、worker ${w.id}（${w.role}）、波 ${waveId}
目的: 目標・基準・制約が、利用者の求める成果を全て受け止めているかを確かめる材料を台帳に出す。台帳を書くのは CLI だけで、あなたの入力は claim と query の出力にあり、出力は結果の JSON を担当の result_path に書いて submit で出す。返り値で内容を返さない。読めなかったもの・決められないものは推測で埋めない。自分で検証の agent を起こさない。
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
${claimLine(w, waveId)}
### 手順
1. 取る命令を流す。出力が done: true なら、手順を終えて返り値を返す。命令が終了状態 2 で拒まれたら（呼び出しが閉じた・波の記録と合わないなど）、error を notes に書いて終える。
   どの命令（claim・query・submit）も、終了状態 3 で返ったら（lock の待ちが切れた）、同じ命令を流し直す。
2. 出力の task の query_cmd をそのまま Bash で流す。出力の inputs が担当の入力。
3. 下の「あなたの役」に従って判断し、結果の JSON（下の「結果の形」）を task の result_path に Write ツールで書く。
4. task の submit_cmd の末尾に --task と task の id を足して Bash で流す。出力の ok が false で dropped が false なら、problems の理由を読んで直した結果を result_path に書き直し、同じ命令を流し直す。dropped が true なら諦める。
5. 1 に戻る。claim が done を返すまで繰り返す。
### 返り値
気づいたこと（notes。命令が流せなかった・拒まれた・諦めたなど）だけ。成果と項目の対応は返り値に書かない。
${GUIDES[w.role]}
### 結果の形（担当の result_path に書く JSON。JSON Schema）
${JSON.stringify(OUTCOMES_SCHEMA)}`

// <wave-loop>
// 返り値は notes と、最後の claim が返した制御の印（next_wave_id・rows・halt。任意）だけ。
const ROW_SCHEMA = { type: 'object', properties: { id: { type: 'string' }, role: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, stage: { type: 'string' } } }
const WORKER_SCHEMA = { type: 'object', properties: { notes: { type: 'array', items: { type: 'string' } }, next_wave_id: { type: 'integer' }, rows: { type: 'array', items: ROW_SCHEMA }, halt: { type: 'boolean' } }, required: ['notes'] }
// 行ごとに 1 体。モデルと effort は行の値（正本は roles.json で、CLI が行に写す）。agent の失敗（throw）も起動の記録に残す。起動の記録は段と波を持つ。
async function launch(w, waveId) {
  const label = `${w.role}-${w.id}`
  let out = null
  try { out = await agent(promptFor(w, waveId), { label, phase: w.stage, schema: WORKER_SCHEMA, model: w.model, effort: w.effort }) } catch (e) { log(`${label}: agent が失敗した（${String((e && e.message) || e).slice(0, 160)}）`) }
  agents.push({ role: w.role, label, model: w.model, effort: w.effort, stage: w.stage, wave: waveId, ok: out != null })
  return out
}

// 波の id（CLI の連番）と行の形。行は段（GUIDES の名前）を持ち、id は波の中で重ならない。
const waveIdOk = (id) => Number.isSafeInteger(typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id)
const argProblems = []
if (!A || typeof A !== 'object') argProblems.push('args が object でない')
else {
  if (typeof A.state !== 'string' || !A.state) argProblems.push('state が無い')
  if (typeof A.callId !== 'string' || !A.callId) argProblems.push('callId が無い')
  if (!A.wave || typeof A.wave !== 'object') argProblems.push('wave が無い')
  else {
    if (!waveIdOk(A.wave.id)) argProblems.push(`wave の id が整数でない: ${A.wave.id}`)
    if (!rowsOk(A.wave.rows)) argProblems.push('wave の rows が {id, role, model, effort, stage} の配列でない（stage は段の名前、id は重ならない）')
  }
}
// args が壊れていれば起動しない（起動の記録が空の呼び出しとして ingest が閉じる）。
if (argProblems.length) log(`args の検査に落ちた: ${argProblems.join(' / ')}`)
else {
  // 波を順に流す。次の波は、返り値の中で最大の next_wave_id の行（id は今の波より大きく、行の形が正しいときだけ）。halt が 1 つでもあれば起動しない。
  let wave = { id: Number(A.wave.id), rows: A.wave.rows }
  for (;;) {
    for (const st of new Set(wave.rows.map((w) => w.stage))) phase(st)
    const outs = await parallel(wave.rows.map((w) => () => launch(w, wave.id)))
    const rets = (Array.isArray(outs) ? outs : []).filter((r) => r && typeof r === 'object')
    if (rets.some((r) => r.halt === true)) { log(`波 ${wave.id} の役が止まる印を返したので、新しい波を起動しない`); break }
    const cands = rets.filter((r) => waveIdOk(r.next_wave_id))
    if (!cands.length) break
    const best = cands.reduce((a, b) => (Number(b.next_wave_id) > Number(a.next_wave_id) ? b : a))
    if (!(Number(best.next_wave_id) > wave.id) || !rowsOk(best.rows)) { log(`波 ${wave.id} の後の次の波の印が不正なので起動しない（id ${best.next_wave_id}）`); break }
    wave = { id: Number(best.next_wave_id), rows: best.rows }
  }
}
// </wave-loop>

return { agents, tokens: null }
