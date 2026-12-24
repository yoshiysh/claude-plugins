export const meta = {
  name: 'audit-run',
  description: 'audit の波を流す',
  whenToUse: 'audit から呼ぶ。直接は起動しない',
  requirements: ['fresh-thread', 'workspace-write'],
  phases: [
    { title: 'plan', detail: '計画役が観点の計画を立て、欠陥があれば見直す' },
    { title: 'unit_verify', detail: '観点の検証役が、計画の版の確かめていない観点の全てに閉じた問いだけで答える' },
    { title: 'full_review', detail: '全文レビューの役が、読む範囲の全ての単位を観点に縛られずに目標だけで読む' },
    { title: 'file', detail: '読む役が詰め合わせの全ての単位を全文、全ての観点で読み、見た・指摘・保証と前提を台帳に出す' },
  ],
  limits: { maxAgents: 24, concurrency: 8, timeoutMs: 3600000, agentTimeoutMs: 3000000, maxOutputBytes: 1000000 },
}

// <checks> ここから </checks> までは CLI（audit-core.mjs）が同じ文を読み込んで使う。静的な照合の正本はここだけ。
const LIMITS = { maxAgents: 24, concurrency: 8, timeoutMs: 3600000, agentTimeoutMs: 3000000, maxOutputBytes: 1000000 }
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

const UPPER = ['goal']
const SEVERITIES = ['HIGH', 'MEDIUM', 'LOW']
const DEFECT_ACTIONS = ['fixed', 'rejected', 'no_target']
// 根拠の 5 段階（1: 言っただけ、2: 行を指した、3: 起きないことを手順で示した、4: 実行した、5: 動いている成果物で再現した）。audit は実行しないため 1..3 のみ受理。
const EVIDENCE_LEVELS = [1, 2, 3, 4, 5]
const AUDIT_EVIDENCE_LEVELS = [1, 2, 3]
// 主張の種類（doc_mismatch: 文書の食い違い、behavior: 振る舞いの主張）。
const CLAIM_KINDS = ['doc_mismatch', 'behavior']

function fnv(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(16).padStart(8, '0')
}
// 観点の同一性: 中身が変われば検証し直す。
// seeds（原則の種）は同一性に入れない: 手順が同じ観点は、種だけの違いで検証し直さない（起動数 +0）。
const unitKey = (u) => { const { seeds, ...rest } = u || {}; return fnv(canon(rest)) }
const unitText = (u) => JSON.stringify(u)

// 計画の観点が受け持つ目標の部分（goals: [{id, part}]）の照合。
function checkGoals(lenses, goalItemIds, goalTexts, { cover = true } = {}) {
  const p = []
  const known = Array.isArray(goalItemIds) ? new Set(goalItemIds) : null
  const hit = new Set()
  for (const l of arr(lenses)) {
    const gs = l && l.goals
    if (!Array.isArray(gs) || !gs.every((g) => g && typeof g === 'object' && isStr(g.id))) { p.push(`観点 ${l && l.id} の goals が {id, part} の配列でない`); continue }
    if (!gs.length) p.push(`観点 ${l.id} の goals が空`)
    gs.forEach((g, i) => {
      if (known && !known.has(g.id)) p.push(`観点 ${l.id} の goals[${i}] に実在しない目標・受け入れ基準: ${g.id}`)
      if (!isStr(g.part)) p.push(`観点 ${l.id} の goals[${i}]（${g.id}）の part が空`)
      else if (goalTexts && isStr(goalTexts[g.id]) && !norm(goalTexts[g.id]).includes(norm(g.part))) p.push(`観点 ${l.id} の goals[${i}]（${g.id}）の part が本文に逐語で無い: ${norm(g.part).slice(0, 40)}`)
      hit.add(g.id)
    })
  }
  if (known && cover) for (const id of known) if (!hit.has(id)) p.push(`どの観点の goals にも無い目標・受け入れ基準: ${id}`)
  return p
}
// 観点の seeds（読んだ原則と、それで変わった判断の対）。読んだ記録は ctx.principleReads（この担当が principle で本文を読んだ名前）。
function checkSeeds(l, ctx) {
  const p = []
  if (!Array.isArray(l.seeds)) return [`観点 ${l.id} の seeds が配列でない`]
  const got = new Set()
  l.seeds.forEach((s, i) => {
    const w = `観点 ${l.id} の seeds[${i}]`
    if (!s || typeof s !== 'object' || Array.isArray(s)) { p.push(`${w} が { principle, changed } でない`); return }
    for (const k of Object.keys(s)) if (k !== 'principle' && k !== 'changed') p.push(`${w} に知らない鍵: ${k}`)
    if (!isStr(s.principle)) { p.push(`${w}: principle が空`); return }
    if (got.has(s.principle)) p.push(`${w}: principle の重複: ${s.principle}`)
    got.add(s.principle)
    if (!arr(ctx.principleNames).includes(s.principle)) p.push(`${w}: 知らない原則: ${s.principle}`)
    else if (!arr(ctx.principleReads).includes(s.principle)) p.push(`${w}: 読んでいない原則: ${s.principle}（principle の命令で本文を読んでから挙げる）`)
    if (!isStr(s.changed)) p.push(`${w}: changed（その原則で変わった判断）が空`)
  })
  return p
}
function checkPlan(L, ctx) {
  if (!L || typeof L !== 'object') return ['返り値が無い']
  const p = []
  const ids = new Set()
  const add = (id, what) => { if (!isStr(id)) p.push(`${what} の id が空`); else if (ids.has(id)) p.push(`id の重複: ${id}`); ids.add(id) }
  for (const l of arr(L.lenses)) {
    add(l.id, '観点')
    if (arr(ctx.givenLensIds).includes(l.id)) p.push(`観点 ${l.id} は既にある観点で、計画役は定義し直せない`)
    const pr = l.procedure
    if (!pr || typeof pr !== 'object' || Array.isArray(pr)) p.push(`観点 ${l.id} の procedure が { enumerate, compare_with } でない`)
    else {
      if (!isStr(pr.enumerate)) p.push(`観点 ${l.id} の procedure の enumerate（何を列挙するか）が空`)
      if (!isStr(pr.compare_with)) p.push(`観点 ${l.id} の procedure の compare_with（列挙したものを何と照らすか）が空`)
    }
    if (l.seeds !== undefined) p.push(...checkSeeds(l, ctx))
  }
  for (const q of arr(L.questions)) {
    add(q.id, '質問')
    if (!isStr(q.why_value_judgment)) p.push(`質問 ${q.id} に価値判断の理由が無い`)
    // 推奨の 4 欄（#379。欄の有無と型だけをここで照らす。整合は ledger の roleAdvice が提出時に照らす（規則を写さない））。
    if (!Array.isArray(q.options)) p.push(`質問 ${q.id} の options が配列でない`)
    if (typeof q.has_recommendation !== 'boolean') p.push(`質問 ${q.id} に has_recommendation（真偽）が無い`)
    else {
      if (!isStr(q.recommendation)) p.push(`質問 ${q.id} に recommendation が無い（推奨を持つなら options の 1 つ、持たないなら理由）`)
      if (!isStr(q.evidence)) p.push(`質問 ${q.id} に evidence（根拠の現物への参照）が無い`)
      if (!isStr(q.risk)) p.push(`質問 ${q.id} に risk（推奨を採るリスク。分からなければ「不明」）が無い`)
    }
  }
  if (!ctx.lensesGiven && !arr(L.lenses).length) p.push('観点が 0 件')
  if (!ctx.lensesGiven || arr(L.lenses).length) p.push(...checkGoals(L.lenses, ctx.goalItemIds, ctx.goalTexts, { cover: !ctx.lensesGiven }))
  const units = new Set([...arr(L.lenses).map((l) => l.id), ...arr(ctx.givenLensIds)])
  const mapped = new Set()
  for (const m of arr(L.constraint_map)) {
    if (!arr(ctx.constraintIds).includes(m.constraint_id)) { p.push(`実在しない制約: ${m.constraint_id}`); continue }
    mapped.add(m.constraint_id)
    const hs = arr(m.handled_by)
    if (!hs.length) p.push(`制約 ${m.constraint_id} の受け皿が空`)
    for (const h of hs) if (!units.has(h)) p.push(`制約 ${m.constraint_id} の受け皿が実在しない: ${h}`)
  }
  for (const c of arr(ctx.constraintIds)) if (!mapped.has(c)) p.push(`制約 ${c} の受け皿が無い`)
  if (ctx.defectCount) {
    const got = new Set()
    for (const d of arr(L.defect_responses)) {
      if (got.has(d.defect_index)) p.push(`欠陥 ${d.defect_index} への応答の重複`)
      got.add(d.defect_index)
      if (!DEFECT_ACTIONS.includes(d.action) || !isStr(d.reason)) p.push(`欠陥 ${d.defect_index} への応答が不正`)
      else if (d.action === 'no_target' && ctx.defectKinds && ctx.defectKinds[d.defect_index] !== 'Q3') p.push(`欠陥 ${d.defect_index} への no_target は Q3 の欠陥だけに付けられる`)
    }
    for (let i = 0; i < ctx.defectCount; i++) if (!got.has(i)) p.push(`欠陥 ${i} への応答が無い`)
  }
  return p
}
const UNIT_QUESTIONS = {
  Q1: '手続きの enumerate が「何を列挙するか」を書いているか',
  Q2: '手続きの compare_with が「列挙したものを何と照らすか」を書いているか',
  Q3: 'この手続きで、この部分が果たされたかを確かめられるか',
}
const ANSWERS = ['yes', 'no']
const goalIdOf = (g) => (typeof g === 'string' ? g : g && g.id)
function checkUnitVerdict(rep, unitId, goals, text) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  if (rep.unit_id !== unitId) p.push(`unit_id が違う: ${rep.unit_id}`)
  if ('defects' in rep) p.push('自由な欠陥（defects）は受け付けない。閉じた問いの答え（answers）だけを返す')
  if (!Array.isArray(rep.answers)) p.push('answers が配列でない')
  const gs = arr(goals)
  const want = new Set(['Q1', 'Q2', ...gs.map((_, i) => `Q3:${i}`)])
  const seen = new Set()
  arr(rep.answers).forEach((a, i) => {
    const k = a && a.question === 'Q3' ? `Q3:${a.goal_index}` : a && a.question
    if (!want.has(k)) { p.push(`answers[${i}]: 聞いていない問い: ${k}`); return }
    if (seen.has(k)) p.push(`answers[${i}]: 答えの重複: ${k}`)
    seen.add(k)
    if (a.question === 'Q3' && a.goal_id !== goalIdOf(gs[a.goal_index])) p.push(`answers[${i}]: goal_id が goals[${a.goal_index}] の id（${goalIdOf(gs[a.goal_index])}）と違う: ${a.goal_id}`)
    if (!ANSWERS.includes(a.answer)) p.push(`answers[${i}]: answer が yes・no でない`)
    const e = text == null ? (isStr(a.quote) ? null : '引用が空') : quoteProblem(a.quote, text)
    if (e) p.push(`answers[${i}]: ${e}`)
  })
  for (const k of want) if (!seen.has(k)) p.push(`答えの無い問い: ${k}`)
  return p
}
const unitDefects = (rep, unitId, goals) => arr(rep && rep.answers).filter((a) => a.answer === 'no').map((a) => {
  if (a.question !== 'Q3') return { unit_id: unitId, kind: a.question, claim: `${a.question}: ${UNIT_QUESTIONS[a.question]} → no`, quote: a.quote }
  const g = arr(goals)[a.goal_index]
  const part = g && typeof g === 'object' ? g.part : undefined
  return { unit_id: unitId, kind: 'Q3', goal_id: a.goal_id, ...(part !== undefined ? { part } : {}), claim: `Q3（${a.goal_id}${part !== undefined ? `: ${part}` : ''}）: ${UNIT_QUESTIONS.Q3} → no`, quote: a.quote }
})
function checkGroups(rep, keys) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const count = new Map()
  const gids = new Set()
  if (!Array.isArray(rep.groups)) p.push('groups が配列でない')
  for (const g of arr(rep.groups)) {
    if (!g || typeof g !== 'object') { p.push('群が object でない'); continue }
    if (!isStr(g.id) || gids.has(g.id)) p.push(`群の id が空か重複: ${g.id}`)
    gids.add(g.id)
    if (!isStr(g.root_cause)) p.push(`群 ${g.id} の root_cause が空`)
    if (!LAYER_IDS.includes(g.layer)) p.push(`群 ${g.id} の layer が不正`)
    if (!arr(g.keys).length) p.push(`群 ${g.id} の keys が空`)
    for (const k of arr(g.keys)) count.set(k, (count.get(k) || 0) + 1)
  }
  for (const k of arr(rep.unassigned)) count.set(k, (count.get(k) || 0) + 1)
  for (const k of count.keys()) if (!keys.includes(k)) p.push(`実在しない key: ${k}`)
  for (const k of keys) if (!count.has(k)) p.push(`どの群にも無い key: ${k}`)
  for (const [k, n] of count) if (n > 1) p.push(`2 つ以上の群にある key: ${k}`)
  return p
}
// </checks>

// ---------------- 起動 ----------------
const A = typeof args === 'string' ? JSON.parse(args) : args
const agents = []
const spentNow = () => { const v = typeof budget !== 'undefined' && budget && typeof budget.spent === 'function' ? budget.spent() : null; return typeof v === 'number' && Number.isFinite(v) ? v : null }
const spentStart = spentNow()
const tokens = () => { const end = spentNow(); return spentStart === null || end === null ? null : end - spentStart }

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
const LAYER_LIST = LAYER_IDS.join('・')
const SEV_LIST = SEVERITIES.join('・')
const CLAIM_KIND_LIST = CLAIM_KINDS.join('・')
const LAYER_RULE = (where) => `layer は原因の層。${where}に rules があれば、layer は rules.layers から選び、rules.text に従う。無ければ ${LAYER_LIST} から選ぶ。`
const EVIDENCE_RULE = `claim_kind は ${CLAIM_KIND_LIST}（doc_mismatch: 文書の食い違い、behavior: 振る舞いの主張）。evidence_level は根拠の段（1: 言っただけ、2: 行を指した、3: 起きないことを手順で示した）。audit は対象を実行しないため 1〜3 の整数だけを書く（4・5 は拒まれる）。`

const COMMON = `
## 共通の前提
- 目的: 対象のファイルを、固定した目標と観点の一覧に照らして網羅的に検査し、確かめた指摘と、見ていない所を台帳に残す。検査だけをし、対象を直さない。あなたはその中の 1 つの役で、取った担当の外を読まない。
- 台帳を書くのは CLI だけ。あなたの入力は claim と query の出力と、そこが指す写しのファイルにあり、出力は結果の JSON を result_path に書いて submit で出す。返り値で内容を返さない。
- 対象のファイルと写しを変えない。書いてよいのは、claim が渡した result_path だけ。
- 読めなかったもの・判定できなかったものは推測で埋めない。CLI の出力に無いことを前提にしない。
- 引用は読んだ本文からの逐語の写しにする（行番号は含めない）。CLI が照合し、合わない提出は理由つきで拒む。
`
const STEP_QUERY = '入力を query で引く。命令は claim と同じ --state・--call・--worker に --task <担当の id> を足した query。原文は写しで開く（対象の本体は開かない）'
const STEP_INPUTS = '入力を query で引く。命令は claim と同じ --state・--call・--worker に --task <担当の id> を足した query。inputs の units の単位ごとに、写しの file を start から end の行の範囲の全文で Read で読む（対象の本体は開かない）'
const STEP_NONE = 'その担当の unit の file を、start から end の行の範囲だけ Read で読む（offset=start, limit=end - start + 1。1 回の Read に収まらなければ、範囲を前から分けて続けて読み、全文を読む）。この段は query を流さない（他の役の書き込みを読まず、独立に読む。CLI も拒む）'

const loop = (w, waveId, query) => `
### 担当を取る命令（この行をそのまま Bash で流す。出力は JSON）
node ${sq(A.cli)} claim --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --wave ${sq(waveId)} --model ${sq(w.model)} --effort ${sq(w.effort)} --stage ${sq(w.stage)}
### 手順
1. 取る命令を流す。出力が done: true なら、手順を終えて返り値を返す（下の「返り値」）。命令が終了状態 2 で拒まれたら、error を notes に書いて終える。
   どの命令（claim・query・submit）も、終了状態 3 で返ったら（lock の待ちが切れた）、同じ命令を流し直す。
2. 出力の tasks の担当ごとに、${query === 'inputs' ? STEP_INPUTS : query ? STEP_QUERY : STEP_NONE}。
3. 担当の kind の節（下の「結果の形」）に従って判断し、結果の JSON を担当の result_path に Write ツールで書く。
4. 担当の result_path に書けたら、その都度 claim の出力の submit_cmd の末尾に --task と担当の id を足して Bash で流す。ok が false の担当だけ、problems の理由を読んで直した結果を result_path に書き直し、同じ命令を流し直す。dropped が true の担当は諦める。
5. 1 に戻る。claim が done を返すまで繰り返す。
### 返り値
気づいたこと（notes）と、最後の claim の done の出力にある制御の印だけ。
- 出力に next_wave があれば、next_wave_id に next_wave.id を、rows に next_wave.rows を、書き換えずにそのまま入れる。
- 出力の halt が true なら、halt に true を入れる（reason は notes に写してよい）。
内容（指摘・判定）は返り値に書かない。`

const READ_RESULT = `- seen: 観点ごとにちょうど 1 つ { lens, answer, quote }。answer は found・checked・not_applicable。どの answer にも確かめた箇所の逐語の引用を quote に付ける。
- findings: 観点に当たる欠陥ごとに { lens, claim, quote, obligation, confidence, severity, layer, claim_kind, evidence_level }。obligation は結ぶ義務の id（結べないものは references に書く）。confidence は high・medium・low。severity は ${SEV_LIST}。${LAYER_RULE('担当')}${EVIDENCE_RULE} found の観点は指摘を 1 つ以上持つ。観点に principles があるときだけ、その観点の指摘に { principle, changed } を対で足してよい（principle は観点の principles にある名前、changed はその原則で変わった判断。観点にない名前は拒まれる。書かなくても観点の principles が写される）。
- references: 義務に結べない気づき { claim, quote }。`

const BOUNDARY_RULE = `#### 境界の答えを抜けと数えない
対象が、ある責務を対象の外に明示して預けている所と、対象に含めないと明示している所は、その境界の答えであって抜けではない。抜けとして数えるのは、目標・要求・仕様がその責務を対象の中で果たすことを求めているときだけで、その求めを claim に逐語で引く。預け方や範囲の外し方が目標・要求・仕様と食い違うなら、抜けでなく食い違いとして指摘する。`

const FILE_GUIDE = `#### kind: file（1 つの単位の全文を、全ての観点で読む）
claim は、文脈に収まる分の単位を詰めた担当を返す。担当の lenses・obligations・hints（あれば rules）を使い、単位の全文を読んでから観点ごとに確かめる。結果は単位ごとに書く。
担当の context（{ id, path, file, start, end } の列）は参照の単位で、照らす先として file の start から end の行を Read してよい。context は検査の対象ではなく、引用には使わない。
${READ_RESULT}
- guarantees: この単位が保証していること { subject, quote, confidence, obligation? }。
- premises: この単位が前提にしていること { subject, quote, confidence, obligation? }。
引用は全てその担当の単位の本文から取る。単位をまたぐ食い違いに気づいたら、気づいた側の単位の前提として書く。
${BOUNDARY_RULE}`

const PLAN_RULES = `### 観点の規則
- 観点の数・例・型枠は与えない。目標と対象の中身から切る。観点は一覧で全ての単位に渡す。
- 既にある観点（query の given_lenses）は定義し直さず、id を重ねない。given_lenses に呼ぶ側の観点があるときは、足りない観点だけを足す提案をする（足す観点が無ければ lenses を空にしてよい）。
- 観点（lenses）: { id, name, procedure: { enumerate, compare_with }, goals: [{ id, part }] }。
- 受け入れ基準と制約の全てに、受け皿の観点を constraint_map で付ける（{ constraint_id, handled_by: [観点の id] }）。
- 原則（principle_index。query の inputs にある { name, use_when } の一覧）: use_when だけを見て、この目標と対象に当てはまる原則を選ぶ。選んだ原則だけ、本文を principle の命令で読む（読む前に観点の seeds に挙げない。読んでいない原則と、索引にない名前は拒まれる）。当てはまる原則が無ければ読まず、seeds も付けない。読んだ原則は、観点の procedure の種にして、観点に seeds: [{ principle, changed }] を付ける。changed は、その原則を読んで観点の切り方・列挙するもの・照らす先がどう変わったかを 1 文で書く。
- 利用者への質問（questions）: 価値判断が要り、制約で答えが出ていないものだけ { id, question, why_value_judgment, options, has_recommendation, recommendation, evidence, risk }。has_recommendation: true なら recommendation は options の 1 つ（逐語）、evidence は目標・基準・制約・対象の現物への参照、risk は推奨を採るリスク（「不明」は不可）。根拠を示せない問い（好み・予算・方針の優先）は、もっともらしい推奨を作らず has_recommendation: false にして recommendation に「なぜ推奨できないか」の理由を書く（evidence は問いの出どころの参照、risk は分からなければ「不明」）。`

const FULL_REVIEW_GUIDE = `#### kind: full_review（全文レビュー。読む範囲の全ての単位を、目標だけを手に通して読む）
query の inputs は goal・items・criteria・constraints と units（読む範囲の単位。context: true は参照）、束の規則があれば rules（{ layers, text }）だけ。観点に縛られず全ての単位を読んで、目標・基準・制約に照らして欠陥を探す。
結果は { findings, references }。
- findings: { claim, locations: [{ unit, quote }], obligation, confidence, severity, layer, claim_kind, evidence_level }。locations は 1 つ以上、unit は inputs の units の id。obligation は義務の id。confidence は high・medium・low。severity は ${SEV_LIST}。${LAYER_RULE('inputs ')}${EVIDENCE_RULE}
- references: { claim, locations: [{ unit, quote }] }。
- guarantees・premises・seen は書かない。
${BOUNDARY_RULE}`

const GUIDES = {
  plan: { query: true, text: (w) => `#### kind: plan（計画役。固定した目標の契約と対象から観点の計画を立てる）
結果は { lenses, questions, constraint_map } に、計画の見直し（inputs に previous_plan があるとき）なら defect_responses: [{ defect_index, action: fixed|rejected|no_target, reason }] を足す。
原則の本文を読む命令（--name に索引の名前を 1 つ入れて Bash で流す。出力は JSON の body。同じ担当の中で読んだ名前だけが seeds に挙げられる）:
node ${sq(A.cli)} principle --state ${sq(A.state)} --call ${sq(A.callId)} --worker ${sq(w.id)} --name <名前>
${PLAN_RULES}` },
  unit_verify: { query: true, text: `#### kind: unit_verify（観点の検証役。計画の版の、確かめていない観点の全てを見る）
query の inputs の lenses の観点ごとに、下の閉じた問いだけに yes か no で答える。自由な欠陥は挙げない。
- Q1: ${UNIT_QUESTIONS.Q1}
- Q2: ${UNIT_QUESTIONS.Q2}
- Q3: 観点の goals の要素ごとに、${UNIT_QUESTIONS.Q3}（goal_index に要素の位置、goal_id にその要素の id を入れる）
結果は { lenses: [{ unit_id, answers: [{ question: Q1|Q2|Q3, goal_index?, goal_id?, answer: yes|no, quote }] }] }。quote はその観点の本文からの逐語の引用。` },
  full_review: { query: 'inputs', text: FULL_REVIEW_GUIDE },
  file: { query: false, text: FILE_GUIDE },
}
const QUOTED = ['unit_verify', 'full_review', 'file']
// 段の手（loom の LLM の手）だけが args に basisRule を持つ。照らす先の文を付けるのは指摘を出す読む役だけ。
const BASIS_STAGES = ['full_review', 'file']
const basisSection = (stage) => (typeof A.basisRule === 'string' && A.basisRule && BASIS_STAGES.includes(stage) ? `
### 照らす先の文（段の手）
${A.basisRule}` : '')

const promptOf = (w, waveId, g) => `${COMMON}
## あなたの役（${w.role}、worker ${w.id}、段 ${w.stage}、波 ${waveId}）
この段の担当を CLI から取り、結果を CLI に出す。claim が done を返すまで続ける。
${loop(w, waveId, g.query)}
### 結果の形（担当の kind ごと。result_path に書く JSON）
${typeof g.text === 'function' ? g.text(w) : g.text}${QUOTED.includes(w.stage) ? `
### 引用の規則（submit が照合する）
${QUOTE_RULE}` : ''}${basisSection(w.stage)}`

const promptFor = (w, waveId) => promptOf(w, waveId, GUIDES[w.stage])
const rowsOk = (rows) => Array.isArray(rows) && rows.length > 0 && rows.every((w) => w && typeof w === 'object' && ['id', 'role', 'model', 'effort', 'stage'].every((k) => typeof w[k] === 'string' && w[k]) && Object.hasOwn(GUIDES, w.stage)) && new Set(rows.map((w) => w.id)).size === rows.length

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

return { agents, tokens: tokens() }
