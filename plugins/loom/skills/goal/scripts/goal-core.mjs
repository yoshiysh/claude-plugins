// goal のファイルに触れない処理（references/design.md「ファイル構成」）: Workflow source の <checks> 区間の読み込み（C）、本文の path の照合、
// 決定の記録の項目、契約ファイルと status の組み立て、止まるときの問い。台帳の読み書きと入力ファイルの読み込みは goal-cli.mjs が持つ。
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { CRITERION_KINDS, GOAL_JUDGMENT_FIELDS, REQUEST_ROLES, attemptsAdvice, canon, noAdvice, workflowSource } from '../../ledger/scripts/api.mjs'

// 照合の正本は Workflow source の <checks> 区間の 1 か所で、ここはそれを読み込んで使う（写しを持たない）。置き場は公開の前後で変わるので workflowSource で探す。
const SRC = readFileSync(workflowSource('goal-run.js', import.meta.url), 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { isStr, norm, parseCited, citeSources, CITE_MIN, CITE_RULE, citeProblem, checkCited, checkGoalMap, goalGaps, readGoalFiles, OUTCOMES_SCHEMA, shapeProblems }`)()

export const sha = (s) => createHash('sha256').update(s).digest('hex')

// 目標・基準・制約の本文の path の照合。path の形の語（/ を含み、拡張子で終わる語）が repo を基準に実在するファイルを指すのに、
// --target にも --context にも無ければ、問題の文を返す（書かれた語をそのまま載せる）。実在しない path は照らさない。
const PATH_TOKEN = /[A-Za-z0-9_.~/-]+/g
const pathWords = (text) => [...new Set((String(text ?? '').match(PATH_TOKEN) || []).map((w) => w.replace(/\.+$/, '')).filter((w) => w.includes('/') && /[^/.]\.[A-Za-z0-9]+$/.test(w)))]
export function framePathProblems(g, { repo, targets, contexts }) {
  const real = (p) => { try { return realpathSync(p) } catch { return path.resolve(p) } }
  const allowed = new Set([...targets, ...contexts].map(real))
  const out = []
  for (const [what, items] of [['目標', g.goal], ['受け入れ基準', g.criteria], ['制約', g.constraints]]) {
    for (const it of items || []) for (const [where, text] of [['', it.text], ...(it.fields || []).map((f) => [` の欄 ${f.name}`, f.text])]) for (const w of pathWords(text)) {
      const p = path.resolve(repo, w)
      let file = false
      try { file = statSync(p).isFile() } catch { continue }
      if (file && !allowed.has(real(p))) out.push(`${what} ${it.id}${where} の本文の path ${w} は repo（${repo}）に実在するのに、--target にも --context にも無い（対象に足すか、参照として --context に渡すか、本文から外す）`)
    }
  }
  return out
}

// 項目を「- ID: 本文 〔source: quote〕」の本文に戻す（回答で項目を足した後も readGoalFiles で照らし直せるように）。基準の欄は「  - name: 値 〔source: quote〕」の行で戻す。
const citesText = (cites) => cites.map((q) => ` 〔${q.source}: ${q.quote}〕`).join('')
export const itemsText = (xs) => xs.map((c) => [`- ${c.id}: ${c.text}${citesText(c.cites)}`, ...(c.fields || []).map((f) => `  - ${f.name}: ${f.text}${citesText(f.cites)}`)].join('\n')).join('\n')
// 回答から作る制約の id: 目標・基準・制約の id に無い最小の A<n>。
export const freeAnswerId = (ids) => { let n = 1; while (ids.includes(`A${n}`)) n++; return `A${n}` }
export const allIds = (items) => [...items.goal, ...items.criteria, ...items.constraints].map((c) => c.id)
// 引用元（依頼文・決定の記録・仕様）。無いものは省く。
export const sourcesOf = (texts, parts) => C.citeSources({ request: texts.request, ...(texts.decisions != null ? { decisions: texts.decisions } : {}), ...(texts.spec != null ? { spec: texts.spec } : {}) }, parts)

// ---------------- 依頼原文の分類（references/design.md「依頼原文の分類」） ----------------
// まとまりの役割の名前と意味の文（照合役の手がかり。query の role_meanings で渡す）。役割の閉集合の正本は ledger の REQUEST_ROLES。
export const PART_ROLES = Object.freeze({
  outcome: { name: '成果', means: '作業の後に実現していることを求める' },
  constraint: { name: '制約', means: '成果を実現するときに守る条件を求める' },
  background: { name: '背景', means: '判断の文脈（現状・理由・経緯）を述べるだけで、何も求めない' },
  instruction: { name: '実行指示', means: '今回の作業の進め方・経路・範囲を指示する。作業の後に残る結果は求めない' },
})
export const roleMeanings = () => REQUEST_ROLES.map((role) => ({ role, means: PART_ROLES[role].means }))
const REQUIRED_ROLES = ['outcome', 'constraint']
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const unknownKeys = (v, keys) => Object.keys(v).filter((k) => !keys.includes(k))

// parts.json の形を照らし、original（依頼文のファイルの文字列）を先頭から走査して位置を付ける。まとまりの外に残る空白でない文字は抜け。
export function parseParts(raw, original) {
  const refuse = (...problems) => ({ parts: [], problems })
  let v
  try { v = JSON.parse(raw) } catch (e) { return refuse(`parts を JSON として読めない: ${e.message}`) }
  if (!isObj(v) || !Array.isArray(v.parts) || !v.parts.length) return refuse('parts のファイルが { "parts": [{ "role", "quote" }, …] } でない（parts は 1 件以上）')
  const shape = unknownKeys(v, ['parts']).map((k) => `parts のファイルに知らない欄: ${k}`)
  v.parts.forEach((p, i) => {
    const id = `P${i + 1}`
    if (!isObj(p)) { shape.push(`${id} が { role, quote } の object でない`); return }
    for (const k of unknownKeys(p, ['role', 'quote'])) shape.push(`${id} に知らない欄: ${k}`)
    if (!REQUEST_ROLES.includes(p.role)) shape.push(`${id} の role が ${REQUEST_ROLES.join('・')} のどれでもない: ${JSON.stringify(p.role)}`)
    if (!C.isStr(p.quote)) shape.push(`${id} の quote が空でない文字列でない`)
  })
  if (shape.length) return refuse(...shape)

  const parts = []
  const problems = []
  let pos = 0
  const gap = (end, where) => {
    const rest = original.slice(pos, end).trim()
    if (rest) problems.push(`${where}に、どのまとまりにも入らない原文がある: ${rest}`)
  }
  v.parts.forEach((p, i) => {
    const id = `P${i + 1}`
    const quote = p.quote.trim()
    const start = original.indexOf(quote, pos)
    if (start < 0) {
      problems.push(original.includes(quote)
        ? `${id} の引用が、前のまとまりの終わりより後ろに無い（原文に出てくる順に、重ならないように並べる）: ${quote}`
        : `${id} の引用が原文に逐語で無い（空白と改行も一致させる）: ${quote}`)
      return
    }
    gap(start, `${id} の前`)
    pos = start + quote.length
    parts.push({ id, role: p.role, start, end: pos, quote })
  })
  gap(original.length, '最後のまとまりの後ろ')
  return { parts, problems }
}

// 空白を全て除いた文字列と、その各文字の元の位置。
function squeeze(text) {
  const at = []
  let s = ''
  for (let i = 0; i < text.length; i++) if (!/\s/.test(text[i])) { s += text[i]; at.push(i) }
  return { s, at }
}
// 引用を内側に収めるまとまりを返す関数を作る。同じ文が複数あれば、全ての出現のまとまりを返す。
export function partLocator(original, parts) {
  const { s, at } = squeeze(original)
  return (quote) => {
    const q = squeeze(quote).s
    const found = []
    if (q) for (let i = s.indexOf(q); i >= 0; i = s.indexOf(q, i + 1)) found.push([at[i], at[i + q.length - 1] + 1])
    return parts.filter((p) => found.some(([start, end]) => p.start <= start && end <= p.end))
  }
}
const requestCites = (cites) => cites.filter((c) => c.source === 'request')
const SPLIT = 'まとまりをまたぐ引用は、まとまりごとに分けて並べる'

// 項目の引用とまとまりの照合: 成果・制約のまとまりに収まらない引用（原文にない項目の追加）と、どの項目も引かない成果・制約（対応漏れ）。
export function partItemProblems({ goal, criteria, constraints }, locate, parts) {
  const out = []
  for (const it of [...goal, ...criteria, ...constraints]) for (const c of requestCites(it.cites)) {
    if (!locate(c.quote).some((p) => REQUIRED_ROLES.includes(p.role))) out.push(`${it.id}: request の引用が、成果か制約のまとまり 1 つの内側に収まらない: ${c.quote}（背景と実行指示は項目にしない。${SPLIT}）`)
  }
  const receivers = { outcome: [[...goal, ...criteria], '目標・受け入れ基準'], constraint: [[...constraints, ...criteria], '制約・受け入れ基準'] }
  for (const [role, [items, names]] of Object.entries(receivers)) {
    const held = new Set(items.flatMap((it) => requestCites(it.cites)).flatMap((c) => locate(c.quote)))
    for (const p of parts) if (p.role === role && !held.has(p)) out.push(`${p.id}（${PART_ROLES[role].name}）を引く${names}の項目が無い: ${p.quote}`)
  }
  return out
}
// 照合役の成果の request の引用が、まとまり（役割は問わない）1 つの内側に収まるか。
export function partOutcomeProblems(outcomes, locate) {
  return outcomes.flatMap((o, i) => o.quotes.flatMap((c, j) => (c.source === 'request' && !locate(c.quote).length ? [`outcomes[${i}].quotes[${j}]: request の引用が、まとまり 1 つの内側に収まらない: ${c.quote}（${SPLIT}）`] : [])))
}
// 除外からの成果（背景・実行指示のまとまりだけを根拠にする成果）なら、そのまとまりを返す。違えば空。
export function excludedParts({ quotes }, locate) {
  if (quotes.some((c) => c.source !== 'request')) return []
  const held = quotes.flatMap((c) => locate(c.quote))
  return held.some((p) => REQUIRED_ROLES.includes(p.role)) ? [] : [...new Set(held)]
}
// 台帳から partLocator を作る。分類の無い goal ではどのまとまりも返さない。
export const locatorOf = (L) => (L.parts ? partLocator(L.texts.original, L.parts) : () => [])

const judgmentNames = (kind) => Object.keys(GOAL_JUDGMENT_FIELDS).filter((k) => GOAL_JUDGMENT_FIELDS[k] === kind)
// --judgment の形（欄の正本は ledger の GOAL_JUDGMENT_FIELDS）。{ judgment, problems } を返す。
export function parseJudgment(raw) {
  let v
  try { v = JSON.parse(raw) } catch (e) { return { judgment: null, problems: [`--judgment を JSON として読めない: ${e.message}`] } }
  if (!isObj(v)) return { judgment: null, problems: ['--judgment が object でない'] }
  const problems = [
    ...unknownKeys(v, Object.keys(GOAL_JUDGMENT_FIELDS)).map((k) => `--judgment に知らない欄: ${k}`),
    ...judgmentNames('text').filter((k) => !C.isStr(v[k])).map((k) => `--judgment の ${k} が空でない文字列でない`),
    ...judgmentNames('list').filter((k) => !Array.isArray(v[k]) || !v[k].length || !v[k].every(C.isStr)).map((k) => `--judgment の ${k} が空でない文字列の 1 件以上の配列でない`),
  ]
  return { judgment: v, problems }
}

// 契約の decisions: 決定の記録の「- 」の各行を { id, text, cites: [] } にする。本文はそのまま（末尾の〔…〕を引用として切り出さない）。
// 本文が空の行（「- 」だけ・id だけ）は載せず、利用者の id にも数えない。行頭の id の無い行には、利用者の id と重ならない最小の K<n> を行の順に振る。
export function decisionItems(text) {
  if (text == null) return []
  const rows = []
  for (const line of String(text).split('\n')) {
    const m = /^-\s+(.*)$/.exec(line)
    if (!m) continue
    const body = m[1].trim()
    const idm = /^([A-Z][A-Z0-9]*\d)[:：]\s*(.*)$/.exec(body)
    const t = idm ? idm[2] : body
    if (t.trim()) rows.push({ id: idm ? idm[1] : null, text: t })
  }
  const used = new Set(rows.filter((r) => r.id).map((r) => r.id))
  let n = 0
  const next = () => { do n++; while (used.has(`K${n}`)); return `K${n}` }
  return rows.map((r) => ({ id: r.id || next(), text: r.text, cites: [] }))
}

// ---------------- 受け入れ基準の種類（references/design.md「受け入れ基準の種類」） ----------------
// 種類の意味の文（照合役が選ぶ手がかり。query の kind_meanings で渡す）。種類の閉集合と欄の正本は ledger の CRITERION_KINDS。
export const KIND_MEANINGS = Object.freeze({
  repro: '今起きている不具合が、変更の後に起きなくなることを求める',
  invariant: '変更の前と後で、今の振る舞いが変わらないことを求める',
  numeric: '測った数値が、決めた値を越えないことを求める',
  none: '上のどれでもない',
})
export const kindMeanings = () => Object.keys(CRITERION_KINDS).map((kind) => ({ kind, means: KIND_MEANINGS[kind] }))
const FIELD_NAMES = [...new Set(Object.values(CRITERION_KINDS).flatMap((f) => Object.keys(f)))]
const fieldSpec = (name) => Object.values(CRITERION_KINDS).map((f) => f[name]).find(Boolean)
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// fail の値の文法: op（長い順に試す）・半角の数・数字と . , - で始まらない空白の無い単位。
const FAIL_RE = new RegExp(`^(${[...fieldSpec('fail').ops].sort((a, b) => b.length - a.length).map(reEscape).join('|')})\\s*(-?\\d+(?:\\.\\d+)?)\\s*([^\\s\\d.,\\-]\\S*)$`)
function parseFail(text) {
  const m = FAIL_RE.exec(String(text))
  const value = m && Number(m[2])
  // 桁が多すぎて有限の数にならない値は、契約のスキーマが拒むので文法違反として拒む。
  return m && Number.isFinite(value) ? { op: m[1], value, unit: m[3] } : null
}
// 欄の静的な照合（init・answer・next の読み直し）: 名前が閉集合にあるか、同じ欄の重なり、1 つの種類で成り立たない欄の組、fail の文法。
export function fieldProblems(criteria) {
  const out = []
  for (const c of criteria || []) {
    const names = (c.fields || []).map((f) => f.name)
    for (const n of names) if (!FIELD_NAMES.includes(n)) out.push(`受け入れ基準 ${c.id} の欄 ${n} は欄の名前の閉集合（${FIELD_NAMES.join('・')}）に無い`)
    for (const n of new Set(names.filter((x, i) => names.indexOf(x) !== i))) out.push(`受け入れ基準 ${c.id} の欄 ${n} が重なる`)
    const known = [...new Set(names)].filter((n) => FIELD_NAMES.includes(n))
    if (!Object.values(CRITERION_KINDS).some((f) => known.every((n) => Object.hasOwn(f, n)))) out.push(`受け入れ基準 ${c.id} の欄 ${known.join('・')} は 1 つの種類で成り立たない（1 つの基準に種類は 1 つ。基準を分けて書く）`)
    for (const f of c.fields || []) if (f.name === 'fail' && !parseFail(f.text)) out.push(`受け入れ基準 ${c.id} の欄 fail の値が文法に合わない: ${f.text}（「> 200 ms」のように op・半角の数・単位で書く）`)
  }
  return out
}
// 照合役の提出の kinds の照合: 全ての基準に 1 件ずつ、閉集合の種類が付き、基準でない id が無いこと。
export function kindsProblems(kinds, criteria) {
  const ids = (criteria || []).map((c) => c.id)
  const out = []
  const seen = kinds.map((k) => k.id)
  for (const k of kinds) {
    if (!ids.includes(k.id)) out.push(`kinds: 受け入れ基準でない id への種類: ${k.id}`)
    if (!Object.hasOwn(CRITERION_KINDS, k.kind)) out.push(`kinds: ${k.id} の種類が ${Object.keys(CRITERION_KINDS).join('・')} のどれでもない: ${k.kind}`)
  }
  for (const id of new Set(seen.filter((x, i) => seen.indexOf(x) !== i))) out.push(`kinds: 種類が重なる基準: ${id}`)
  for (const id of ids) if (!seen.includes(id)) out.push(`kinds: 種類の無い基準: ${id}`)
  return out
}
// 照合役が付けた種類と書かれた欄が合わない基準（種類に要る欄が無い・種類に無い欄がある）。
export function kindMismatches(criteria, kinds) {
  const out = []
  for (const c of criteria) {
    const k = kinds.find((x) => x.id === c.id)
    const want = Object.keys(CRITERION_KINDS[k.kind])
    const have = (c.fields || []).map((f) => f.name)
    const missing = want.filter((n) => !have.includes(n))
    const extra = have.filter((n) => !want.includes(n))
    if (missing.length || extra.length) out.push({ id: c.id, kind: k.kind, missing, extra })
  }
  return out
}
// next の 4'' の問い（id criteria の 1 件）。
export function criteriaQuestion(ms) {
  const rows = ms.map((m) => `${m.id}（種類 ${m.kind}${m.missing.length ? `、足りない欄 ${m.missing.join('・')}` : ''}${m.extra.length ? `、余る欄 ${m.extra.join('・')}` : ''}）`).join('、')
  return { id: 'criteria', text: `照合役が付けた種類と書かれた欄が合わない受け入れ基準がある: ${rows}。直し方は 2 つ。欄を足すなら、値が依頼文・決定の記録・仕様に無ければ、先に利用者の言葉を決定の記録に足して answer --id decisions --file で流し、次にその行を引く欄を足した基準を answer --id criteria --file で流す（1 段目を受け付けた時点で照合の結果が戻り、この問いは消える。2 段目が拒まれたまま next を流すと、照合役がもう 1 体起動し、同じ問いに戻る）。欄を外すか基準の本文を直すなら、直した基準を answer --id criteria --file で流す。どちらも次の next で照合をやり直し、種類を付け直す`, ...noAdvice('基準の値の出どころは利用者の言葉でしか決まらず、欄を足すか外すかは依頼の意図の判断', 'out/goal/status.json: 種類と欄が合わない基準の一覧（問いの文）') }
}

// 契約の基準: 照合役が付けた種類と、台帳の fields を名前つきの欄に写したもの（fail は { op, value, unit } に解く）。
function criterionContract(c, kinds) {
  const k = (kinds || []).find((x) => x.id === c.id)
  const fields = Object.fromEntries((c.fields || []).map((f) => [f.name, { ...(f.name === 'fail' ? parseFail(f.text) : { text: f.text }), cites: f.cites }]))
  return { id: c.id, text: c.text, cites: c.cites, kind: k && k.kind, ...fields }
}
// 契約ファイル goal.json（version は項目と sources の指紋）。
export function contractOf(L) {
  const t = L.texts
  const sources = { request: sha(t.request), decisions: t.decisions != null ? sha(t.decisions) : null, spec: t.spec != null ? sha(t.spec) : null }
  const body = { text: t.goal, goal: L.items.goal, criteria: L.items.criteria.map((c) => criterionContract(c, L.match.kinds)), constraints: L.items.constraints, decisions: decisionItems(t.decisions), sources }
  return { schema: 1, ...body, version: sha(canon(body)), unmet: L.match.unmet }
}

// 契約ファイル request.json（依頼原文と分類。--parts を渡した goal だけが持つ）。
export const requestContractOf = (L, goalVersion) => ({ schema: 1, goal_version: goalVersion, text: L.texts.original, sha: L.inputs.request.sha, parts: L.parts, judged: L.match.judged || [] })

// status.json（共通の欄だけ）。
export function statusOf(L) {
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: L.questions,
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen: [],
    // 確定した版と、確定した時点の入力の指紋（確定の後に引用元が変わったかは、読み手が ledger の goalSourceChanges でこれと比べる）。
    ...(L.verifiedGoalVersion ? { verified_goal_version: L.verifiedGoalVersion, verified_inputs: L.inputs } : {}),
  }
}

// 受け止められていない成果の問い（id は O<n>）。除外からの成果は、--text で答えても分類が変わらず同じ問いが戻るので、別の答え方を案内する。
export function unmetQuestions(unmet, locate) {
  return unmet.map((u) => {
    const grounds = `${u.outcome}（根拠: ${u.quotes.map((q) => `〔${q.source}: ${q.quote}〕`).join(' ')}）`
    const excluded = excludedParts(u, locate)
    const text = excluded.length
      ? `${excluded.map((p) => `${p.id}（${PART_ROLES[p.role].name}）`).join('・')}に分類したまとまりだけを根拠にする成果: ${grounds}。${excludedAdvice(u.id)}`
      : `目標・基準・制約のどの項目も受け止めていない成果: ${grounds}。項目を直すか、answer --id ${u.id} --text で答える`
    const why = excluded.length
      ? '成果に加えるかは、答える側が依頼文と分類を照らして決め、加えないなら根拠を --judgment に残す'
      : '成果を項目で受け止めるか成果を外すかは依頼の意図の判断'
    return { id: u.id, text, ...noAdvice(why, `out/goal/goal.json の unmet ${u.id}（成果と引用）`) }
  })
}
export const excludedAdvice = (id) => `成果に加えるなら、parts と目標・基準・制約のファイルを直して next を流す（answer で台帳のものになった本文は answer で直す）。加えないなら、理由（利用者が要らないと言ったなら、その言葉）を grounds にして answer --id ${id} --judgment で答える`

// 台帳の固有の欄の形。問題の文の配列を返す。
export function ledgerProblems(L) {
  const p = []
  if (typeof L.repo !== 'string') p.push('repo が文字列でない')
  for (const k of ['targets', 'contexts', 'answers', 'questions']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.texts) || typeof L.texts.goal !== 'string' || typeof L.texts.request !== 'string') p.push('texts が { goal, request, … } でない')
  if (isObj(L.texts) && L.texts.parts !== undefined && (typeof L.texts.original !== 'string' || !Array.isArray(L.parts))) p.push('分類のある台帳に texts.original（文字列）か parts（配列）が無い')
  if (!isObj(L.items) || !['goal', 'criteria', 'constraints'].every((k) => Array.isArray(L.items[k]))) p.push('items が { goal, criteria, constraints } の配列でない')
  if (!isObj(L.inputs)) p.push('inputs が object でない')
  if (!isObj(L.match) || typeof L.match.done !== 'boolean' || !Array.isArray(L.match.unmet) || !Array.isArray(L.match.kinds)) p.push('match が { done, unmet, kinds } でない')
  if (!isObj(L.task) || typeof L.task.claimed !== 'boolean' || typeof L.task.done !== 'boolean') p.push('task が { claimed, done } でない')
  if (!Number.isInteger(L.attempts) || L.attempts < 0) p.push('attempts が 0 以上の整数でない')
  if (!isObj(L.roles) || !isObj(L.roles.goal_checker)) p.push('roles に goal_checker が無い')
  return p
}

// 照合役の提出が照合に落ち続けた問い（goal・コードが静的に書く）。
export const attemptsQuestion = () => ({
  id: 'attempts:goal',
  text: '照合役の提出が照合に落ち続けた。入力を確かめて answer --id attempts:goal --text で試行を戻すと、照合をやり直す',
  ...attemptsAdvice('入力の引用か path', 'out/goal/status.json'),
})
