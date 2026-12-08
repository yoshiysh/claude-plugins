// goal のファイルに触れない処理（references/design.md「ファイル構成」）: Workflow source の <checks> 区間の読み込み（C）、本文の path の照合、
// 決定の記録の項目、契約ファイルと status の組み立て、止まるときの問い。台帳の読み書きと入力ファイルの読み込みは goal-cli.mjs が持つ。
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { canon, workflowSource } from '../../ledger/scripts/api.mjs'

// 照合の正本は Workflow source の <checks> 区間の 1 か所で、ここはそれを読み込んで使う（写しを持たない）。置き場は公開の前後で変わるので workflowSource で探す。
const SRC = readFileSync(workflowSource('goal-run.js', import.meta.url), 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { norm, parseCited, citeSources, CITE_MIN, CITE_RULE, citeProblem, checkCited, checkGoalMap, goalGaps, readGoalFiles, OUTCOMES_SCHEMA, shapeProblems }`)()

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
    for (const it of items || []) for (const w of pathWords(it.text)) {
      const p = path.resolve(repo, w)
      let file = false
      try { file = statSync(p).isFile() } catch { continue }
      if (file && !allowed.has(real(p))) out.push(`${what} ${it.id} の本文の path ${w} は repo（${repo}）に実在するのに、--target にも --context にも無い（対象に足すか、参照として --context に渡すか、本文から外す）`)
    }
  }
  return out
}

// 項目を「- ID: 本文 〔source: quote〕」の本文に戻す（回答で項目を足した後も readGoalFiles で照らし直せるように）。
export const itemsText = (xs) => xs.map((c) => `- ${c.id}: ${c.text}${c.cites.map((q) => ` 〔${q.source}: ${q.quote}〕`).join('')}`).join('\n')
// 回答から作る制約の id: 目標・基準・制約の id に無い最小の A<n>。
export const freeAnswerId = (ids) => { let n = 1; while (ids.includes(`A${n}`)) n++; return `A${n}` }
export const allIds = (items) => [...items.goal, ...items.criteria, ...items.constraints].map((c) => c.id)
// 引用元（依頼文・決定の記録・仕様）。無いものは省く。
export const sourcesOf = (texts) => C.citeSources({ request: texts.request, ...(texts.decisions != null ? { decisions: texts.decisions } : {}), ...(texts.spec != null ? { spec: texts.spec } : {}) })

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

// 契約ファイル goal.json（version は項目と sources の指紋）。
export function contractOf(L) {
  const t = L.texts
  const sources = { request: sha(t.request), decisions: t.decisions != null ? sha(t.decisions) : null, spec: t.spec != null ? sha(t.spec) : null }
  const body = { text: t.goal, goal: L.items.goal, criteria: L.items.criteria, constraints: L.items.constraints, decisions: decisionItems(t.decisions), sources }
  return { schema: 1, ...body, version: sha(canon(body)), unmet: L.match.unmet }
}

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
    ...(L.verifiedGoalVersion ? { verified_goal_version: L.verifiedGoalVersion } : {}),
  }
}

// 受け止められていない成果の問い（id は O<n>）。
export const unmetQuestions = (unmet) => unmet.map((u) => ({ id: u.id, text: `目標・基準・制約のどの項目も受け止めていない成果: ${u.outcome}（根拠: ${u.quotes.map((q) => `〔${q.source}: ${q.quote}〕`).join(' ')}）。項目を直すか、answer --id ${u.id} --text で答える` }))

// 台帳の固有の欄の形。問題の文の配列を返す。
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (typeof L.repo !== 'string') p.push('repo が文字列でない')
  for (const k of ['targets', 'contexts', 'answers', 'questions']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.texts) || typeof L.texts.goal !== 'string' || typeof L.texts.request !== 'string') p.push('texts が { goal, request, … } でない')
  if (!isObj(L.items) || !['goal', 'criteria', 'constraints'].every((k) => Array.isArray(L.items[k]))) p.push('items が { goal, criteria, constraints } の配列でない')
  if (!isObj(L.inputs)) p.push('inputs が object でない')
  if (!isObj(L.match) || typeof L.match.done !== 'boolean' || !Array.isArray(L.match.unmet)) p.push('match が { done, unmet } でない')
  if (!isObj(L.task) || typeof L.task.claimed !== 'boolean' || typeof L.task.done !== 'boolean') p.push('task が { claimed, done } でない')
  if (!Number.isInteger(L.attempts) || L.attempts < 0) p.push('attempts が 0 以上の整数でない')
  if (!isObj(L.roles) || !isObj(L.roles.goal_checker)) p.push('roles に goal_checker が無い')
  return p
}
