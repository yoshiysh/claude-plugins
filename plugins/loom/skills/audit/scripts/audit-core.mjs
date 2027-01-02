// audit の台帳を読み書きしない処理（references/design.md「ファイル構成」「全体の段と probe の契約」「根拠の 5 段階と主張の種類」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  LAYER_IDS, LedgerError, MAX_ATTEMPTS, QUOTE_RULE, UNIT_MAX_BYTES, addEvent, attemptsAdvice, canon, childAttempt, fenceMask, lineOf, noAdvice, norm, packUnitsTo, quoteProblem, roleAdvice, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('audit-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, QUOTE_MIN, QUOTE_RULE, LAYER_IDS, UPPER, SEVERITIES, DEFECT_ACTIONS, EVIDENCE_LEVELS, AUDIT_EVIDENCE_LEVELS, CLAIM_KINDS, isStr, arr, canon, norm, fenceMask, quoteProblem, unitKey, unitText, checkGoals, checkPlan, UNIT_QUESTIONS, ANSWERS, goalIdOf, checkUnitVerdict, unitDefects, checkGroups }`)()

export { MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo }

export const PLAN_ROUNDS = 1 // 計画のやり直しの上限（2 巡）
export const MAX_FAIL_STREAK = 2 // 進みの無い呼び出しの連続上限
export const READER_ROLES = ['file_reader', 'full_reviewer']
export const DEFAULT_CONFIG = { max_cycles: 2, max_agents_total: 600 }
export const FULL_REVIEW = 'full_review'
export const SEEN_ANSWERS = ['found', 'checked', 'not_applicable']
export const CONFIDENCES = ['high', 'medium', 'low']
export const INTENT_KINDS = ['alias', 'subject', 'finding', 'premise', 'goal', 'confirm', 'group']
export const VERDICTS = { subject: ['consistent', 'conflict'], finding: ['keep', 'drop'], premise: ['satisfied', 'unsatisfied'], goal: ['supported', 'gap'], confirm: ['agree', 'disagree', 'unverifiable'] }
export const ALIAS_ANSWERS = ['yes', 'no', 'unsure']
export const OMITTED_IDS_MAX = 40

// 仕組みの標準の観点（全ての単位に渡す）。
export const STANDARD_LENSES = [
  { id: 'S1', name: '通読', procedure: '観点を絞らず単位の全文を目標・基準・制約に照らして読み、誤り・食い違い・抜け・曖昧な点を探す', origin: 'standard' },
]

export const sha = (s) => createHash('sha256').update(s).digest('hex')
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40) || 'h'
export const rangeText = (text, start, end) => String(text ?? '').split('\n').slice(start - 1, end).join('\n')
export const rangeHash = (text, start, end) => sha(rangeText(text, start, end)).slice(0, 16)

// ---------------- 単位の分割 ----------------
export function splitAssets(rel, text, max = UNIT_MAX_BYTES) {
  const lines = text.split('\n')
  const size = byteSizer(lines)
  if (size(0, lines.length) <= max) {
    if (!text.trim()) return []
    return [{ id: rel, path: rel, heading: '', trail: [], kind: 'file', start: 1, end: lines.length, text, hash: sha(text).slice(0, 16) }]
  }
  const groups = /\.(md|markdown)$/i.test(rel) ? mdGroups(lines, size, max) : /\.m?js$/i.test(rel) ? jsGroups(lines, size, max) : plainGroups(lines, 0, lines.length, size, '', { n: 1 }, max)
  const used = new Map()
  return groups.map((g) => {
    let id = `${rel}#${g.key}`
    const k = (used.get(id) || 0) + 1
    used.set(id, k)
    if (k > 1) id += `~${k}`
    const t = lines.slice(g.start, g.end).join('\n')
    return { id, path: rel, heading: g.heading || '', trail: g.trail || [], kind: g.kind, start: g.start + 1, end: g.end, text: t, hash: sha(t).slice(0, 16) }
  })
}
function byteSizer(lines) {
  const pre = [0]
  for (const l of lines) pre.push(pre[pre.length - 1] + Buffer.byteLength(l, 'utf8') + 1)
  return (s, e) => (e > s ? pre[e] - pre[s] - 1 : 0)
}
function pack(pieces, size, sub, max = UNIT_MAX_BYTES) {
  const out = []
  let cur = null
  for (const p of pieces) {
    if (size(p.start, p.end) > max) {
      if (cur) out.push(cur)
      cur = null
      out.push(...sub(p))
      continue
    }
    if (cur && size(cur.start, p.end) <= max) { cur.end = p.end; continue }
    if (cur) out.push(cur)
    cur = { ...p }
  }
  if (cur) out.push(cur)
  return out
}
const blank = (l) => !l.trim()
function plainGroups(lines, start, end, size, prefix, seq, max = UNIT_MAX_BYTES) {
  const at = (s, e) => ({ key: `${prefix}c${seq.n++}`, kind: 'lines', start: s, end: e })
  const paras = []
  for (let i = start, s = start; i < end; i++) if (i + 1 === end || (blank(lines[i]) && !blank(lines[i + 1] ?? ''))) { paras.push({ start: s, end: i + 1 }); s = i + 1 }
  const byLine = (p) => pack(Array.from({ length: p.end - p.start }, (_, k) => ({ start: p.start + k, end: p.start + k + 1 })), size, (x) => [x], max)
  return pack(paras, size, byLine, max).map((g) => at(g.start, g.end))
}
function mdGroups(lines, size, max) {
  const fenced = fenceMask(lines)
  const heads = []
  const stack = []
  lines.forEach((l, i) => {
    const m = !fenced[i] && /^(#{1,6})\s+(.*)$/.exec(l)
    if (!m) return
    const lv = m[1].length
    const h = m[2].trim()
    while (stack.length && stack[stack.length - 1].lv >= lv) stack.pop()
    stack.push({ lv, s: slug(h), h })
    heads.push({ i, lv, key: stack.map((x) => x.s).join('/'), heading: h, trail: stack.map((x) => x.h) })
  })
  const headAt = new Map(heads.map((h) => [h.i, h]))
  const seq = { n: 1 }
  const label = (g) => {
    const h = headAt.get(g.start)
    return h ? { ...g, key: h.key, heading: h.heading, trail: h.trail, kind: 'section' } : { ...g, key: g.key || '_top', kind: g.kind || 'section' }
  }
  const split = (s, e) => {
    const inner = heads.filter((h) => h.i > s && h.i < e)
    if (!inner.length) {
      const h = headAt.get(s)
      return plainGroups(lines, s, e, size, h ? `${h.key}/` : '', seq, max)
    }
    const lv = Math.min(...inner.map((h) => h.lv))
    const cuts = [s, ...inner.filter((h) => h.lv === lv).map((h) => h.i), e]
    const pieces = cuts.slice(0, -1).map((c, k) => ({ start: c, end: cuts[k + 1] })).filter((p) => p.end > p.start)
    return pack(pieces, size, (p) => split(p.start, p.end), max)
  }
  return split(0, lines.length).map(label)
}
function jsTopLevel(lines) {
  const src = lines.join('\n')
  const top = [true]
  const cmt = [false]
  const stack = []
  let prev = ''
  let word = ''
  const regexAfter = /^(?:return|typeof|case|in|of|new|delete|void|throw|else|do|yield|await|instanceof)$/
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\n') { top.push(!stack.length); cmt.push(false); continue }
    const inTmpl = stack[stack.length - 1] === '`'
    if (inTmpl) {
      if (ch === '\\') { if (src[i + 1] === '\n') { i++; top.push(false); cmt.push(false) } else i++; continue }
      if (ch === '`') { stack.pop(); prev = '`'; word = ''; continue }
      if (ch === '$' && src[i + 1] === '{') { stack.push('${'); i++; prev = '{'; word = '' }
      continue
    }
    if (/\s/.test(ch)) continue
    if (ch === '/' && src[i + 1] === '/') { while (i + 1 < src.length && src[i + 1] !== '\n') i++; continue }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') { top.push(false); cmt.push(true) } i++ }
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      i++
      while (i < src.length && src[i] !== ch && src[i] !== '\n') { if (src[i] === '\\') i++; i++ }
      prev = ch; word = ''
      continue
    }
    if (ch === '`') { stack.push('`'); continue }
    if (ch === '/' && (!prev || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || regexAfter.test(word))) {
      let cls = false
      i++
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === '[') cls = true
        else if (src[i] === ']') cls = false
        else if (src[i] === '/' && !cls) break
        i++
      }
      while (/[a-z]/i.test(src[i + 1] || '')) i++
      prev = ')'; word = ''
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ')' || ch === ']') stack.pop()
    if (/[\w$]/.test(ch)) word = prev && /[\w$]/.test(prev) ? word + ch : ch
    else word = ''
    prev = ch
  }
  return { top, cmt }
}
const JS_DECL = /^(export\s+)?(?:(default)\b|(?:async\s+)?(function\b\s*\*?|class\b|const\b|let\b|var\b)\s*([A-Za-z_$][\w$]*)?)/
const jsComment = (l) => /^\s*(\/\/|\/\*|\*)/.test(l)
export function jsHeads(lines) {
  const { top, cmt } = jsTopLevel(lines)
  const isComment = (j) => cmt[j] || (top[j] && jsComment(lines[j]))
  const heads = []
  let last = -1
  lines.forEach((l, i) => {
    if (!top[i] || blank(l) || /^\s/.test(l) || jsComment(l) || /^[)\]}.,;:?+\-*/%&|=<>]/.test(l)) return
    const m = JS_DECL.exec(l)
    const name = m && m[2] ? 'default' : m && m[4] ? m[4] : null
    if (!name && heads.length && !heads[heads.length - 1].name) { last = i; return }
    let s = i
    while (s - 1 > last && isComment(s - 1)) s--
    heads.push({ name, kind: name ? (m[2] ? 'export' : m[3].replace(/[\s*]/g, '')) : 'chunk', start: s })
    last = i
  })
  if (!heads.length) heads.push({ name: null, kind: 'chunk', start: 0 })
  else if (heads[0].start > 0) { if (heads[0].name) heads.unshift({ name: null, kind: 'chunk', start: 0 }); else heads[0].start = 0 }
  return heads
}
function jsGroups(lines, size, max) {
  const heads = jsHeads(lines)
  const seq = { n: 1 }
  const pieces = heads.map((h, k) => ({ start: h.start, end: k + 1 < heads.length ? heads[k + 1].start : lines.length, key: h.name || `c${seq.n++}`, kind: h.kind }))
  return pack(pieces, size, (p) => plainGroups(lines, p.start, p.end, size, `${p.key}/`, { n: 1 }, max), max)
}

// ---------------- 台帳の構築と段の切り替え ----------------
export const goalIds = (L) => [...L.goal.items, ...L.goal.criteria, ...L.goal.constraints].map((x) => x.id)
// frame は段の手の枠（照らす先と検査条件の版）。段の手でない呼び出しは持たず、鍵が落ちるので sig は段の手の無い形のまま。
export const frameSigOf = ({ goalVersion, userLenses, rules, link, frame }) => sha(canon({ goalVersion, userLenses: userLenses || [], rules: rules || null, link: link || null, frame })).slice(0, 16)
// goal の契約の本文（JSON の文字列値を深さ優先で改行でつなぐ）。段の手で層 prd・goal を照らす文になる。
const stringsOf = (v) => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.flatMap(stringsOf) : v && typeof v === 'object' ? Object.values(v).flatMap(stringsOf) : [])
export const goalText = (goalContract) => stringsOf(goalContract).join('\n')

// --lenses の束の規則（{ layers, text }）。layers は LAYER_IDS の空でない重複の無い部分集合、text は空でない文字列。
export function lensRulesProblems(rules) {
  if (rules === null) return []
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return ['rules が { layers, text } の object でない']
  const p = []
  const extra = Object.keys(rules).filter((k) => !['layers', 'text'].includes(k))
  if (extra.length) p.push(`rules に知らない欄: ${extra.join('・')}`)
  if (!Array.isArray(rules.layers) || !rules.layers.length) p.push(`rules.layers が空でない配列でない（層は ${LAYER_IDS.join('・')} から選ぶ）`)
  else {
    const out = rules.layers.filter((l) => !LAYER_IDS.includes(l))
    if (out.length) p.push(`rules.layers に層の外の名前: ${out.join('・')}（層は ${LAYER_IDS.join('・')}）`)
    if (new Set(rules.layers).size !== rules.layers.length) p.push('rules.layers に重複がある')
  }
  if (!C.isStr(rules.text)) p.push('rules.text が空')
  return p
}
// 層ごとの生成物ファイル対応表（{ [layer]: [path, ...] }）の形検査。
export function layerFilesProblems(layerFiles) {
  if (layerFiles === null || layerFiles === undefined) return []
  if (!layerFiles || typeof layerFiles !== 'object' || Array.isArray(layerFiles)) return ['layer_files が { [layer]: [path, ...] } の object でない']
  const p = []
  for (const [k, v] of Object.entries(layerFiles)) {
    if (!LAYER_IDS.includes(k)) p.push(`layer_files に層の外の鍵: ${k}（層は ${LAYER_IDS.join('・')}）`)
    if (!Array.isArray(v) || v.some((x) => !C.isStr(x))) p.push(`layer_files.${k} が空でない文字列の配列でない`)
  }
  return p
}
// 指摘・群・判定に付けてよい層。束の規則が無ければ全ての層。段の手では、そのうちこの手に対象のファイルがある層だけ
// （照らす先にだけある層は対象の文を引けず、提出の引用の照合が必ず拒むため）。init・reframe は空になる組を入力の誤りとして拒む。
export const layersFor = (rules, stageHand) => {
  const base = rules ? rules.layers : LAYER_IDS
  return stageHand ? base.filter((l) => C.arr(stageHand.targets_rel[l]).length) : base
}
export const usableLayers = (L) => layersFor(L.lens_rules, L.stage_hand)
// ファイルの段の単位に付けてよい層。提出の照合は担当のファイルを層の対象と照らすので、段の手ではそのファイルを対象に持つ層だけにする
// （空になりうる）。全文レビューと probe は goal の本文やほかの単位も位置に指せるので、手の単位の usableLayers のままにする。
export const unitLayers = (L, unit) => {
  const layers = usableLayers(L)
  return L.stage_hand ? layers.filter((l) => C.arr(L.stage_hand.targets_rel[l]).includes(unit.path)) : layers
}
// 束の規則を読み手（ファイルの段・全文レビュー・probe の手引き）へ渡す形。読み手ごとに形を変えないため 1 か所で組む。
// 段の手では層を使える層にし、束の文が挙げる層と食い違わないよう、使える層を言う文を足す（束の規則が無くても渡す）。
// unit を渡せばファイルの段のその単位向け（unitLayers）、渡さなければ手の単位。
export const rulesFor = (L, unit = null) => {
  const r = L.lens_rules
  if (!L.stage_hand) return r ? { rules: { layers: r.layers, text: r.text } } : {}
  const layers = unit ? unitLayers(L, unit) : usableLayers(L)
  const only = unit ? `この単位に付けてよい層は ${layers.join('・')} だけ（この単位のファイルを対象に持つ層）。` : `この手で付けてよい層は ${layers.join('・')} だけ（この手に対象のファイルがある層）。`
  const note = layers.length
    ? `${only}${r ? 'この規則のほかの文が挙げる層でも、ここに無い層は付けない。' : ''}`
    : 'この単位に付けてよい層は無い（この単位のファイルを対象に持つ使える層が無い）。findings を書かず、気づきは references に書き、観点の answer に found を使わない（found は指摘を必須とするため）。'
  return { rules: { layers, text: r ? `${r.text}${note}` : note } }
}
const goalOf = (goalContract) => ({
  version: goalContract.version,
  text: goalContract.text,
  items: goalContract.goal.map((x) => ({ ...x })),
  criteria: goalContract.criteria.map((x) => ({ ...x })),
  constraints: goalContract.constraints.map((x) => ({ ...x })),
  decisions: goalContract.decisions.map((x) => ({ ...x })),
})

export function newLedger({ goalContract, targets, contexts = [], repo, lenses = [], rules = null, roles, seeds = [], config = {}, phase = null, link = null, layerFiles = null, stage = null, stageHand = null, graphEnabled = true }) {
  const userLenses = (lenses || []).map((l) => ({ ...l, origin: 'user' }))
  return {
    version: 1,
    rev: 0,
    cycle: 1,
    round_start: 1,
    phase,
    stage,
    layer_files: layerFiles,
    stage_hand: stageHand,
    frames: {},
    phase_start: { cycle: 1, agents: 0, events: 0, reframes: 0 },
    phase_records: [],
    pending: null,
    calls: [],
    agents: [],
    traces: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    questions: [],
    repo,
    targets: [...targets],
    contexts: [...contexts],
    link,
    seeds: [...seeds],
    goal: goalOf(goalContract),
    user_lenses: userLenses,
    lenses: [...STANDARD_LENSES, ...userLenses],
    lens_rules: rules,
    plan: null,
    plan_history: [],
    plan_defects: [],
    target_gaps: [],
    plan_round: 0,
    plan_verdicts: {},
    plan_attempts: {},
    plan_skipped: false,
    plan_replan: false,
    defect_seq: 0,
    assets: {},
    full_review: null,
    facts: [],
    static: [],
    graph_enabled: graphEnabled !== false,
    graph: null,
    probe: { pending_bundle: null, imported: [], undecided: [], groups: [], saturation: [], rounds: 0, discarded: 0 },
    findings: {},
    groups: [],
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
    run_records: [],
  }
}

function resetUnit(a, cycle) {
  if (a.read) a.prior = { hash: a.read.hash, cycle: a.read.cycle }
  a.state = 'unseen'
  a.read = null
  a.attempts = 0
  a.env_attempts = 0
  a.reason = null
  a.cycle = cycle
}

export function startPhase(L, { goalContract, targets, contexts, repo, lenses, rules = null, phase, link, layerFiles, stage }) {
  const curLabel = L.phase || 'default'
  const prevEvents = phaseEvents(L)
  const b = board(L)
  L.phase_records.push({
    phase: curLabel,
    confirmed: b.findings.list.filter((f) => f.verdict === 'confirmed').length,
    unverifiable: b.findings.list.filter((f) => f.verdict === 'unverifiable').length,
    groups: b.groups.length,
    events: prevEvents.length,
  })
  L.cycle += 1
  L.round_start = L.cycle
  L.phase = phase
  if (stage !== undefined) L.stage = stage
  if (layerFiles !== undefined) L.layer_files = layerFiles
  L.phase_start = { cycle: L.cycle, agents: L.agents.length, events: L.events.length, reframes: 0 }
  L.pending = null
  L.stopped = null
  L.questions = []
  L.fail_streak = 0
  L.repo = repo
  L.targets = [...targets]
  L.contexts = [...contexts]
  L.link = link
  L.goal = goalOf(goalContract)
  if (lenses !== undefined) {
    L.user_lenses = lenses.map((l) => ({ ...l, origin: 'user' }))
    L.lens_rules = rules
  }
  L.lenses = [...STANDARD_LENSES, ...L.user_lenses]
  L.plan = null
  L.plan_history = []
  L.plan_defects = []
  L.target_gaps = []
  L.plan_round = 0
  L.plan_verdicts = {}
  L.plan_attempts = {}
  L.plan_skipped = false
  L.plan_replan = false
  L.answers = []
  L.full_review = null
  L.probe = { pending_bundle: null, imported: [], undecided: [], groups: [], saturation: [], rounds: 0, discarded: 0 }
  for (const a of Object.values(L.assets)) resetUnit(a, L.cycle)
}

// 段・手ごとの検証の枠（docs/design/loom-playbook.md「共通の段」の検証の枠）。手 2 と手 4 を交互に流しても、phase ごとに計画を保つ。
// goal を含めるのは、answer が足した decisions・constraints も一緒に戻すため（sig が goal の版を含むので、同じ版の間だけ戻る）。
const FRAME_FIELDS = ['plan', 'plan_history', 'plan_round', 'plan_verdicts', 'plan_defects', 'plan_skipped', 'plan_replan', 'lenses', 'user_lenses', 'lens_rules', 'target_gaps', 'answers', 'goal']
const UNIT_RUN_FIELDS = ['state', 'read', 'attempts', 'env_attempts', 'reason']
const FULL_REVIEW_RUN_FIELDS = ['state', 'attempts', 'read_id', 'reason', 'cause']
const frameFieldsOf = (L) => Object.fromEntries(FRAME_FIELDS.map((k) => [k, L[k]]))
const targetUnitsOf = (L) => Object.values(L.assets).filter((a) => isTarget(a))
const byFirst = (x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)
const unitSetSig = (L) => sha(canon(targetUnitsOf(L).map((a) => [a.id, a.hash, frameUnitVersion(L, a)]).sort(byFirst))).slice(0, 16)
export const saveFrame = (L, sig) => {
  const units = Object.fromEntries(targetUnitsOf(L).map((a) => [a.id, { hash: a.hash, version: frameUnitVersion(L, a), ...Object.fromEntries(UNIT_RUN_FIELDS.map((k) => [k, a[k]])) }]))
  const run = {
    agents_used: L.agents.length - L.phase_start.agents,
    cycles_used: L.cycle - L.round_start,
    plan_attempts: L.plan_attempts,
    full_review: L.full_review,
    units,
    units_sig: unitSetSig(L),
    probe: L.probe,
    phase_cycle: L.phase_start.cycle,
    fail_streak: L.fail_streak,
    // ほかの停止は保存しない。complete を戻すと、goal の判定を捨て直した後に next を通らず write-findings が通る。
    stopped: L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure' ? L.stopped : null,
  }
  L.frames[L.phase] = structuredClone({ sig, fields: frameFieldsOf(L), run })
}
// refresh と syncFullReview の後に呼ぶ（前に呼ぶと上書きされる）。
export function restoreRun(L, sig) {
  const saved = L.frames[L.phase]
  if (!saved || saved.sig !== sig) return false
  const r = saved.run
  // 単位の版は観点に依るので、保存した欄を当ててから比べる。対象が同じなら、閉じていない計画もこのまま引き継ぐ。
  const before = frameFieldsOf(L)
  Object.assign(L, structuredClone(saved.fields))
  const pure = r.units_sig === unitSetSig(L)
  if (!pure) Object.assign(L, before)
  // 本文が同じ単位の状態を戻し、依る入力が変わった読みは rereadStale が未読に戻す。読みの無い単位（試行上限の開示など）は、単位の版が同じときだけ戻す。
  for (const a of targetUnitsOf(L)) {
    const u = r.units[a.id]
    if (!u || u.hash !== a.hash || (!u.read && u.version !== frameUnitVersion(L, a))) continue
    for (const k of UNIT_RUN_FIELDS) a[k] = structuredClone(u[k])
  }
  if (L.full_review && r.full_review && L.full_review.sig === r.full_review.sig) {
    for (const k of FULL_REVIEW_RUN_FIELDS) L.full_review[k] = r.full_review[k]
  }
  rereadStale(L)
  if (pure) {
    L.phase_start.agents = Math.max(0, L.agents.length - r.agents_used)
    L.round_start = L.cycle - r.cycles_used
    L.plan_attempts = structuredClone(r.plan_attempts)
    // 保存時に開いていた束は捨てる（bundle id は L.cycle を含むので重ならない）。
    L.probe = { ...structuredClone(r.probe), pending_bundle: null }
    L.phase_start.cycle = r.phase_cycle
    if (L.stage_hand && L.stage_hand.goal_rows) dropOpenGoalJudgments(L)
  }
  // 最後に戻す（上の後始末は停止を消す）。次の next がこの停止を見て、失われた単位と全文レビューを開き直す。
  L.fail_streak = r.fail_streak
  L.stopped = structuredClone(r.stopped)
  return pure
}
// 回答の無い計画の欠陥（decide が計画の段へ戻す条件。戻した枠が閉じているかも同じ条件で見る）。
export function openPlanDefects(L) {
  const answered = new Set((L.answers || []).map((a) => a.target))
  return L.plan_defects.filter((d) => !answered.has(d.id))
}
// 対象が変わっても使える、計画を終えた形の枠だけを戻す。閉じていない計画は、対象が同じときに限り restoreRun が戻す。
const frameSettled = (L) => !planWanted(L) && !openPlanDefects(L).length && !L.plan_replan && !unverifiedPlanLenses(L).length
  && C.arr(L.plan && L.plan.lenses).every((pl) => L.lenses.some((l) => l.id === pl.id))
export function restoreFrame(L, sig) {
  const saved = L.frames[L.phase]
  if (!saved || saved.sig !== sig) return false
  const fresh = frameFieldsOf(L)
  Object.assign(L, structuredClone(saved.fields))
  if (frameSettled(L)) return true
  Object.assign(L, fresh)
  return false
}

export const phaseEvents = (L) => L.events.slice(L.phase_start ? L.phase_start.events : 0)
export const targetLenses = (L) => L.lenses
export const isTarget = (a) => !!a && !a.context
export const lensesFor = (L) => targetLenses(L)
// 規則は unit の担当に渡す形で入れる（段の手でなければ lens_rules と同じ値）。段の手では手の使える層も入れる
// （開いた問いの束の手引きは手の使える層で組むので、変われば読み直して束を捨てる）。
export const lensSetVersion = (L, unit) => sha(canon({ lenses: targetLenses(L).map((l) => ({ id: l.id, name: l.name, procedure: l.procedure })), rules: rulesFor(L, unit).rules || null, ...(L.stage_hand ? { hand_layers: usableLayers(L) } : {}) })).slice(0, 16)
// 段の枠の単位の版（対象の単位の集合の指紋に使う）。観点・規則と全ての context の中身で決まる。
export const frameUnitVersion = (L, unit) => sha(canon([lensSetVersion(L, unit), contextUnits(L).map((a) => [a.id, a.hash])])).slice(0, 16)
export const graphHintsFor = (L, unit) => C.arr(L.graph && L.graph.leads_by_path && L.graph.leads_by_path[unit.path])
// 読みが依る入力: 担当に渡す context の中身とグラフのヒント。グラフ（L.graph）を同期した後の値で組む。
export const readDeps = (L, unit) => ({
  context: contextUnitsFor(L, unit.id).map((a) => [a.id, a.hash]),
  hints: graphHintsFor(L, unit).map((h) => sha(h).slice(0, 16)),
})
// 観点・規則が変わったか、読んだ時に渡した context の中身が変わるか消えたか（読みの指摘はその本文を引きうる）、
// 今渡す context に読んだ時に無かったものがあれば、読みは古い。渡さなくなっただけの context は読みを古くしない（読んだ入力の部分集合で足りる）。
// ヒントが増えたことは、どれかの context の中身が読んだ時から変わったときだけ見る。ヒントだけの変化では読み直さない
// （対象を直すたびに同じ値を共有する単位の DRY のヒントが変わり、多くの単位を読み直すことになるため）。
export function readStale(L, a) {
  if (!a.read) return false
  if (a.read.lens_version !== lensSetVersion(L, a)) return true
  const given = new Map(C.arr(a.read.context).map(([id, hash]) => [id, hash]))
  if ([...given].some(([id, hash]) => !L.assets[id] || L.assets[id].hash !== hash)) return true
  const now = readDeps(L, a)
  if (now.context.some(([id]) => !given.has(id))) return true
  if (a.read.frame_version === frameUnitVersion(L, a)) return false
  const hints = new Set(C.arr(a.read.hints))
  return now.hints.some((h) => !hints.has(h))
}
export const obligations = (L) => [...L.goal.items, ...L.goal.criteria].map((x) => ({ id: x.id, text: x.text }))

// ---------------- 持ち越し同期 ----------------
export function refresh(L, nextUnits) {
  const nextIds = new Set(nextUnits.map((u) => u.id))
  let changed = false
  for (const id of Object.keys(L.assets)) {
    if (!nextIds.has(id)) { delete L.assets[id]; changed = true }
  }
  const contentChanged = new Set()
  for (const u of nextUnits) {
    const cur = L.assets[u.id]
    if (!cur) {
      L.assets[u.id] = {
        id: u.id, path: u.path, file: u.file, heading: u.heading || '', trail: u.trail || [], kind: u.kind || 'file',
        start: u.start, end: u.end, hash: u.hash, bytes: u.bytes, context: !!u.context,
        state: 'unseen', read: null, prior: null, attempts: 0, env_attempts: 0, reason: null, cycle: L.cycle,
      }
      if (!u.context) changed = true
      continue
    }
    if (cur.hash !== u.hash) contentChanged.add(u.id)
    cur.path = u.path; cur.file = u.file; cur.heading = u.heading || ''; cur.trail = u.trail || []
    cur.kind = u.kind || 'file'; cur.start = u.start; cur.end = u.end; cur.hash = u.hash; cur.bytes = u.bytes; cur.context = !!u.context
  }
  for (const id of contentChanged) {
    const cur = L.assets[id]
    if (cur.context) continue
    resetUnit(cur, L.cycle)
    changed = true
  }
  if (changed) reopenRound(L)
  return changed
}
// 依る入力が変わった読み（readStale）を未読に戻す。context の絞り込みとヒントはグラフで決まるので、グラフを更新した後に呼ぶ
// （refresh の時点の L.graph は前の版）。絞り込みの緩み（--graph off・近傍の増加・フォールバック）と、渡す context の中身の変更を拾う。
export function rereadStale(L) {
  let changed = false
  for (const a of Object.values(L.assets)) {
    if (!isTarget(a) || !readStale(L, a)) continue
    resetUnit(a, L.cycle)
    changed = true
  }
  if (changed) reopenRound(L)
  return changed
}
// 静的な事実を差し替える。開いた束は前の事実を問うているので、事実が変われば捨てる（残すと、届いた答えの意図が台帳に無く取り込めない）。
export function setStatic(L, facts) {
  const ids = (fs) => canon(C.arr(fs).map((f) => f.id).sort())
  const changed = ids(L.static) !== ids(facts)
  L.static = facts
  if (changed && L.probe.pending_bundle) reopenRound(L)
}
// 前提が変わった後の後始末: 開いた束・停止・問いを消し、周の開始を進める。
function reopenRound(L) {
  if (L.probe.pending_bundle) {
    L.probe.discarded = (L.probe.discarded || 0) + 1
    L.probe.pending_bundle = null
  }
  if (L.stopped) {
    L.cycle += 1
    L.round_start = L.cycle
    L.stopped = null
    L.questions = []
  }
}
// 確かめ終えていない goal の判定（supported かつ agree 以外）と、その判定が足した指摘と、goal の undecided を捨てる。
export function dropOpenGoalJudgments(L) {
  const ids = new Set([...L.goal.items, ...L.goal.criteria].map((g) => intentId(K_GOAL, [g.id])))
  const phase = L.phase_start.cycle
  const drop = new Set(L.facts.filter((f) => f.type === 'judgment' && f.phase === phase && ids.has(f.intent)
    && !(f.verdict === 'supported' && f.confirm && f.confirm.verdict === 'agree')).map((f) => f.id))
  const undecided = L.probe.undecided.filter((u) => u.kind !== K_GOAL)
  if (!drop.size && undecided.length === L.probe.undecided.length) return
  L.facts = L.facts.filter((f) => !drop.has(f.id) && !drop.has(f.judgment))
  L.probe.undecided = undecided
  reopenRound(L)
}

export const factId = (type, parts) => `F-${type[0]}-${sha(canon(parts)).slice(0, 12)}`

// ---------------- 根拠の段と主張の種類の照合 ----------------
export function evidenceProblems(f, where, { allowExec = false } = {}) {
  const p = []
  const allowed = allowExec ? C.EVIDENCE_LEVELS : C.AUDIT_EVIDENCE_LEVELS
  if (!C.CLAIM_KINDS.includes(f.claim_kind)) p.push(`${where}: claim_kind が ${C.CLAIM_KINDS.join('・')} のどれでもない: ${JSON.stringify(f.claim_kind)}`)
  if (!Number.isInteger(f.evidence_level) || !allowed.includes(f.evidence_level)) {
    p.push(`${where}: evidence_level が ${allowed.join('・')} の整数でない: ${JSON.stringify(f.evidence_level)}${!allowExec && (f.evidence_level === 4 || f.evidence_level === 5) ? '（audit は実行しないため 4・5 は付けられない）' : ''}`)
  }
  return p
}

// ---------------- 指摘 1 件と locations の共通照合 ----------------
// 指摘が書ける原則の対（principle・changed。#333）。seeds は指摘の観点の seeds（計画役が本文を読んで挙げ、plan の提出で照合済み）、
// null は書けない段（全文レビュー・probe の追加指摘。読む役は観点の本文を持たない）。観点に無い名前は、読んでいない原則として拒む。
export function findingPrincipleProblems(f, where, seeds) {
  const given = ['principle', 'changed'].filter((k) => f[k] !== undefined)
  if (!given.length) return []
  if (seeds === null) return [`${where}: この段の指摘は principle・changed を書けない（原則は計画役が読んで観点の seeds に挙げる）`]
  if (!C.isStr(f.principle) || !C.isStr(f.changed)) return [`${where}: principle と changed は対で書く（どちらも空でない文字列）`]
  if (!seeds.some((s) => s.principle === f.principle)) return [`${where}: 読んでいない原則: ${f.principle}（この観点の seeds にある原則だけ挙げられる）`]
  return []
}
// 指摘に付ける原則の対。指摘が挙げたものがあればそれだけ、無ければ観点の seeds を静的に写す。
export function principlesOfFinding(f, lens) {
  if (C.isStr(f.principle) && C.isStr(f.changed)) return [{ principle: f.principle, changed: f.changed }]
  return C.arr(lens && lens.seeds).map((s) => ({ principle: s.principle, changed: s.changed }))
}

export function findingFieldProblems(f, where, { obligationIds = null, requireObligation = true, principleSeeds = null, layers = LAYER_IDS } = {}) {
  const p = []
  p.push(...findingPrincipleProblems(f, where, principleSeeds))
  if (!C.isStr(f.claim)) p.push(`${where}: claim が空`)
  if (requireObligation && obligationIds && !obligationIds.includes(f.obligation)) p.push(`${where}: obligation が義務の id でない: ${f.obligation}`)
  if (!CONFIDENCES.includes(f.confidence)) p.push(`${where}: confidence が不正`)
  if (!C.SEVERITIES.includes(f.severity)) p.push(`${where}: severity が不正`)
  if (layers && !layers.length) p.push(`${where}: この単位に付けてよい層が無いので findings を書けない（気づきは references に書く）`)
  else if (layers && !layers.includes(f.layer)) p.push(`${where}: layer が使える層（${layers.join('・')}）の外: ${f.layer}`)
  p.push(...evidenceProblems(f, where))
  return p
}

export function locationProblems(locs, where, allowed, textOf) {
  const p = []
  const xs = C.arr(locs)
  if (!xs.length) { p.push(`${where}: locations が空`); return p }
  xs.forEach((l, j) => {
    if (!l || !allowed.has(l.unit)) { p.push(`${where}.locations[${j}]: 読む範囲外の unit: ${l && l.unit}`); return }
    const e = quoteProblem(l.quote, textOf(l.unit))
    if (e) p.push(`${where}.locations[${j}]: ${e}`)
  })
  return p
}

// ---------------- ファイルの段の結果照合 ----------------
// layerProblem(layer, quote) は層の引用の照合（CLI が書き出す組と同じ組を ledger の layerQuoteProblem で照らす口を渡す）。層のファイルが無ければ null。
// basisProblem(layer, basis) は照らす先の文の照合（段の手だけ。付けた basis だけを照らす）。
export function checkFileResult(rep, { unitText, lenses, obligationIds, layers = LAYER_IDS, layerProblem = null, basisProblem = null }) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  const lIds = new Set(lenses.map((l) => l.id))
  const lensById = new Map(lenses.map((l) => [l.id, l]))
  const seenMap = new Map()
  if (!Array.isArray(rep.seen)) p.push('seen が配列でない')
  for (const s of C.arr(rep.seen)) {
    if (!s || typeof s !== 'object') { p.push('seen の要素が object でない'); continue }
    if (!lIds.has(s.lens)) { p.push(`seen に知らない観点: ${s.lens}`); continue }
    if (seenMap.has(s.lens)) p.push(`seen の観点の重複: ${s.lens}`)
    seenMap.set(s.lens, s)
    if (!SEEN_ANSWERS.includes(s.answer)) p.push(`seen(${s.lens}): answer が ${SEEN_ANSWERS.join('・')} のどれでもない`)
    const e = quoteProblem(s.quote, unitText)
    if (e) p.push(`seen(${s.lens}): ${e}`)
  }
  for (const id of lIds) if (!seenMap.has(id)) p.push(`seen に無い観点: ${id}`)

  const foundLenses = new Set()
  if (rep.findings !== undefined && !Array.isArray(rep.findings)) p.push('findings が配列でない')
  C.arr(rep.findings).forEach((f, i) => {
    const w = `findings[${i}]`
    if (!f || typeof f !== 'object') { p.push(`${w} が object でない`); return }
    if (!lIds.has(f.lens)) p.push(`${w}: 知らない観点: ${f.lens}`)
    else foundLenses.add(f.lens)
    const e = quoteProblem(f.quote, unitText)
    if (e) p.push(`${w}: ${e}`)
    p.push(...findingFieldProblems(f, w, { obligationIds, requireObligation: true, principleSeeds: C.arr(lensById.get(f.lens)?.seeds), layers }))
    if (layerProblem && layers && layers.includes(f.layer)) {
      const lq = layerProblem(f.layer, f.quote)
      if (lq) p.push(`${w}: ${lq}`)
    }
    if (basisProblem && f.basis !== undefined && layers && layers.includes(f.layer)) {
      const bq = basisProblem(f.layer, f.basis)
      if (bq) p.push(`${w}: ${bq}`)
      const nq = needProblem(f, w)
      if (nq) p.push(nq)
    }
  })
  for (const [id, s] of seenMap) if (s.answer === 'found' && !foundLenses.has(id)) p.push(`seen(${id}) が found だが findings にその観点の指摘が無い`)

  if (rep.references !== undefined && !Array.isArray(rep.references)) p.push('references が配列でない')
  C.arr(rep.references).forEach((r, i) => {
    if (!r || typeof r !== 'object') { p.push(`references[${i}] が object でない`); return }
    if (!C.isStr(r.claim)) p.push(`references[${i}]: claim が空`)
    const e = quoteProblem(r.quote, unitText)
    if (e) p.push(`references[${i}]: ${e}`)
  })
  for (const k of ['guarantees', 'premises']) {
    if (rep[k] !== undefined && !Array.isArray(rep[k])) p.push(`${k} が配列でない`)
    C.arr(rep[k]).forEach((x, i) => {
      if (!x || typeof x !== 'object') { p.push(`${k}[${i}] が object でない`); return }
      if (!C.isStr(x.subject)) p.push(`${k}[${i}]: subject が空`)
      const e = quoteProblem(x.quote, unitText)
      if (e) p.push(`${k}[${i}]: ${e}`)
      if (!CONFIDENCES.includes(x.confidence)) p.push(`${k}[${i}]: confidence が不正`)
      if (x.obligation !== undefined && x.obligation !== null && !obligationIds.includes(x.obligation)) p.push(`${k}[${i}]: obligation が義務の id でない: ${x.obligation}`)
    })
  }
  return p
}

export function factsOf(asset, readId, rep, lenses = [], keepBasis = false) {
  const loc = (quote) => [{ unit: asset.id, file: asset.file, start: asset.start, end: asset.end, quote }]
  const lensById = new Map(lenses.map((l) => [l.id, l]))
  const out = []
  for (const f of C.arr(rep.findings)) {
    const id = factId('finding', ['file', asset.id, readId, f.lens, norm(f.quote), norm(f.claim)])
    out.push({
      id, type: 'finding', origin: 'file', unit: asset.id, path: asset.path, paths: [asset.path],
      file: asset.file, start: asset.start, end: asset.end, read: readId,
      lens: f.lens, claim: f.claim, quote: f.quote, obligation: f.obligation,
      confidence: f.confidence, severity: f.severity, layer: f.layer,
      claim_kind: f.claim_kind, evidence_level: f.evidence_level,
      principles: principlesOfFinding(f, lensById.get(f.lens)),
      locations: loc(f.quote),
      ...basisOf(keepBasis, f),
    })
  }
  for (const r of C.arr(rep.references)) {
    const id = factId('reference', ['file', asset.id, readId, norm(r.quote), norm(r.claim)])
    out.push({ id, type: 'reference', origin: 'file', unit: asset.id, path: asset.path, paths: [asset.path], file: asset.file, start: asset.start, end: asset.end, read: readId, claim: r.claim, quote: r.quote, locations: loc(r.quote) })
  }
  for (const g of C.arr(rep.guarantees)) {
    const id = factId('guarantee', ['file', asset.id, readId, g.subject, norm(g.quote)])
    out.push({ id, type: 'guarantee', origin: 'file', unit: asset.id, path: asset.path, file: asset.file, start: asset.start, end: asset.end, read: readId, subject: g.subject, quote: g.quote, confidence: g.confidence, obligation: g.obligation || null, locations: loc(g.quote) })
  }
  for (const p of C.arr(rep.premises)) {
    const id = factId('premise', ['file', asset.id, readId, p.subject, norm(p.quote)])
    out.push({ id, type: 'premise', origin: 'file', unit: asset.id, path: asset.path, file: asset.file, start: asset.start, end: asset.end, read: readId, subject: p.subject, quote: p.quote, confidence: p.confidence, obligation: p.obligation || null, locations: loc(p.quote) })
  }
  return out
}

// 照らす先の文と必要性（need）は段の手の事実にだけ写す（段の手でない呼び出しの事実には足さない）。need は読む役の basis 付きの指摘だけが持つ。
export const basisOf = (keep, f) => (keep && f && f.basis && typeof f.basis === 'object'
  ? { basis: { path: f.basis.path, quote: f.basis.quote }, ...(NEEDS.includes(f.need) ? { need: f.need } : {}) }
  : {})

// ---------------- 段の手の指摘と未解決事項（#437） ----------------
// 必要性。counterexample は対象の文が照らす先の文に反する場合を示す指摘、proposal は照らす先の文が求めていないことを足す・改める提案。
// 読む役の印は格下げにだけ使い、proposal を合格を止める指摘にしない（counterexample でも引用と照らす先の照合は今のまま要る）。
export const NEEDS = Object.freeze(['counterexample', 'proposal'])
export const needProblem = (f, w) => (NEEDS.includes(f.need) ? null : `${w}: basis を付けた指摘には need（${NEEDS.join('・')}）が要る: ${JSON.stringify(f.need)}`)
// 原要求（obligation）に結び付く事項と、その子孫、それらに依る事項（推移的）。影響する事項として id の昇順で返す。
// dependents: false なら依る事項を辿らない（R4 で開き直す決定は原要求の事項と子孫のもので、依る事項は開き直せば T9 で失効する）。
export function affectedItems(tracked, obligation, { dependents = true } = {}) {
  const items = C.arr(tracked && tracked.items)
  const byId = new Map(items.map((i) => [i.id, i]))
  const out = new Set()
  const stack = items.filter((i) => i.requirement && i.requirement.id === obligation).map((i) => i.id)
  while (stack.length) {
    const id = stack.pop()
    if (out.has(id) || !byId.has(id)) continue
    out.add(id)
    stack.push(...C.arr(byId.get(id).children).map((c) => c.id))
    if (dependents) stack.push(...items.filter((i) => C.arr(i.needs).includes(id)).map((i) => i.id))
  }
  return [...out].sort()
}

// ---------------- 静的検査（--link・グラフ） ----------------
// 静的な事実の形。locations は先頭が起点の単位 a で、ほかの単位は引用つきの相手側（参照の単位も入る）。
function staticFact(a, { id, claim, quote, severity, others = [] }) {
  const locations = [{ a, quote }, ...others]
  return {
    id, type: 'static', origin: 'static', unit: a.id, path: a.path, paths: [...new Set(locations.map((l) => l.a.path))],
    file: a.file, start: a.start, end: a.end, read: a.hash,
    claim, quote, obligation: null, confidence: 'high', severity, layer: null,
    claim_kind: 'doc_mismatch', evidence_level: 2,
    locations: locations.map((l) => ({ unit: l.a.id, file: l.a.file, start: l.a.start, end: l.a.end, quote: l.quote })),
  }
}
export function staticFacts(L, textOf) {
  if (!L.link) return []
  let re
  try { re = new RegExp(L.link, 'g') } catch { return [] }
  const targets = Object.values(L.assets).filter((a) => isTarget(a))
  const allTexts = Object.values(L.assets).map((a) => ({ a, text: textOf(a) }))
  const defined = new Set()
  for (const { text } of allTexts) {
    re.lastIndex = 0
    for (let m; (m = re.exec(text));) {
      if (!m[0].length) { re.lastIndex += 1; continue }
      defined.add(m[0])
    }
  }
  const out = []
  for (const a of targets) {
    const text = textOf(a)
    re.lastIndex = 0
    const hits = []
    for (let m; (m = re.exec(text));) {
      if (!m[0].length) { re.lastIndex += 1; continue }
      hits.push({ id: m[0], start: m.index, end: m.index + m[0].length })
    }
    for (let i = 0; i + 1 < hits.length; i++) {
      const [h1, h2] = [hits[i], hits[i + 1]]
      if (!/^\s*[〜~\-]\s*$/.test(text.slice(h1.end, h2.start))) continue
      const m1 = /^(.*?)(\d+)$/.exec(h1.id)
      const m2 = /^(.*?)(\d+)$/.exec(h2.id)
      if (!m1 || !m2 || m1[1] !== m2[1]) continue
      const [s, e] = [Number(m1[2]), Number(m2[2])]
      if (!(e > s && e - s <= 200)) continue
      const span = text.slice(h1.start, h2.end)
      for (let n = s; n <= e; n++) {
        const refId = `${m1[1]}${String(n).padStart(m1[2].length, '0')}`
        if (defined.has(refId)) continue
        const id = factId('static', [a.id, a.hash, span, refId])
        out.push(staticFact(a, { id, claim: `範囲参照 ${span} に含まれる ${refId} がどのファイルにも存在しない`, quote: span, severity: 'MEDIUM' }))
      }
    }
  }
  return out
}

// ---------------- 全文レビュー ----------------
// 対象でも照らす先でもあると呼び手が示したファイル（段の手の shared）の単位は、対象のまま参照としても返す。
export const contextUnits = (L) => Object.values(L.assets).filter((a) => a.context || C.arr(L.stage_hand?.shared_rel).includes(a.path)).sort((a, b) => a.id.localeCompare(b.id))

// グラフ近傍（1〜2 hop）を使って、対象単位ごとの context を絞り込む。
// 網羅性（全対象単位を読む）は削らず、グラフ無効・フォールバック・対象が未解析・近傍に当たる context が 0 件のときは全 contextUnits(L) を返す。
// 絞っても、同じファイルの他の単位・goal の本文・未解析のファイル（未対応の拡張子と、索引した定義の無いもの）・単位の層の照らす先は残す。
export function contextUnitsFor(L, unitId) {
  const all = contextUnits(L).filter((c) => c.id !== unitId)
  const unit = L.assets[unitId]
  const g = L.graph
  if (!unit || L.graph_enabled === false || !g || !g.neighbors) return all
  const unknown = new Set([...g.skipped_files, ...g.unindexed_files])
  const near = new Set(g.neighbors[unit.path])
  if (unknown.has(unit.path) || !all.some((c) => near.has(c.path))) return all
  const sh = L.stage_hand
  const kept = new Set([unit.path, ...unknown, ...(sh ? [sh.goal_text_rel, ...LAYER_IDS.filter((l) => C.arr(sh.targets_rel[l]).includes(unit.path)).flatMap((l) => C.arr(sh.basis_rel[l]))] : [])])
  return all.filter((c) => near.has(c.path) || kept.has(c.path))
}

// 対象単位の指定行範囲から、逐語照合に通る引用を 1 行選ぶ。
function pickUnitQuote(unit, text, startLine, endLine) {
  const lines = String(text || '').split(/\r?\n/)
  const lo = Math.max(0, (startLine || unit.start) - unit.start)
  const hi = Math.min(lines.length - 1, (endLine || startLine || unit.start) - unit.start)
  for (let i = lo; i <= hi; i++) {
    const line = lines[i].trim()
    if (line && !/^#{1,6}\s/.test(line)) return line
  }
  for (let i = lo; i <= hi; i++) {
    const line = lines[i].trim()
    if (line) return line
  }
  const fallback = lines.find((l) => l.trim())
  return fallback ? fallback.trim() : ''
}

// audit-graph のスキャン結果から、本番 audit の L.static（probe へ流す静的リード）と
// file 段の担当へ渡すファイルごとの注目ヒント（leadsByPath）を生成する。
export function graphLeadsFromScan(L, scan, textOf) {
  const facts = []
  const leadsByPath = {}
  const addHint = (relPath, text) => {
    if (!relPath || !text) return
    const list = (leadsByPath[relPath] = leadsByPath[relPath] || [])
    if (!list.includes(text)) list.push(text)
  }
  const files = scan.files
  const unitsByPath = new Map()
  for (const a of Object.values(L.assets)) unitsByPath.set(a.path, [...(unitsByPath.get(a.path) || []), a])
  const unitAt = (rel, line) => {
    const list = unitsByPath.get(rel) || []
    return list.find((a) => line >= a.start && line <= a.end) || list[0] || null
  }
  const linesOf = new Map()
  const bodyOf = (rel, start, end) => {
    if (!linesOf.has(rel)) {
      const lines = []
      for (const a of unitsByPath.get(rel) || []) textOf(a).split('\n').forEach((l, i) => { lines[a.start - 1 + i] = l })
      linesOf.set(rel, lines)
    }
    return linesOf.get(rel).slice(start - 1, end).join('\n')
  }
  // 解析器の位置の番号は、無関係なファイルに定義が増えただけでずれ、相手の本文が変わっても変わらない。
  // 事実の id と並びは、path・名前・範囲の本文の hash で決める（同じ内容なら前の判定が残り、どちらかの本文が変われば判じ直す）。
  const byKey = (a, b) => { const [x, y] = [canon(a.key), canon(b.key)]; return x < y ? -1 : x > y ? 1 : 0 }
  const sitesOf = (nodes) => nodes.map((n) => {
    const s = scan.sites[n]
    const rel = files[s.file]
    return { rel, start: s.start, end: s.end, label: `${rel}「${s.name}」`, key: [rel, s.name, sha(bodyOf(rel, s.start, s.end)).slice(0, 16)] }
  }).sort(byKey)
  // 対象の単位に当たる最初の位置を起点にし、ほかの位置は probe が原文を読めるように locations へ入れる。対象に当たらなければ事実にしない。
  const pushStatic = (kind, at, claim, severity) => {
    const spots = at.map((s) => { const a = unitAt(s.rel, s.start); return { a, quote: a && pickUnitQuote(a, textOf(a), s.start, s.end) } }).filter((x) => x.quote)
    const from = spots.find((x) => isTarget(x.a))
    if (!from) return
    const id = factId('graph', [from.a.id, from.a.hash, kind, claim, ...at.map((s) => s.key)])
    if (facts.some((f) => f.id === id)) return
    const others = spots.filter((x, i) => x !== from && !spots.slice(0, i).some((y) => y.a === x.a && y.quote === x.quote))
    facts.push(staticFact(from.a, { id, claim, quote: from.quote, severity, others }))
  }

  // 1. 存在しないアンカーへの Markdown リンク
  for (const u of scan.unresolved_links) {
    if (u.reason !== 'anchor_not_found') continue
    const rel = files[u.file]
    const msg = `グラフ静的検出: リンク先アンカーが見つからない（${u.target}、${rel} の ${u.line} 行目）`
    addHint(rel, msg)
    // 見出し以外の書き方のアンカー（HTML の id など）を解析器は読まないので、判定役が確かめられるようにリンク先の全単位を相手側に入れる。
    const target = files[u.target_file]
    const linked = (unitsByPath.get(target) || []).filter((a) => a !== unitAt(rel, u.line)).map((a) => ({ rel: target, start: a.start, end: a.end, key: [a.id, a.hash] }))
    addHint(target, msg)
    pushStatic('anchor', [{ rel, start: u.line, end: u.line, key: [rel, bodyOf(rel, u.line, u.line)] }, ...linked], msg, 'MEDIUM')
  }

  // 2. 数値＋単位の齟齬候補
  for (const c of scan.numeric_conflicts) {
    const at = [[c.a, c.value_a], [c.b, c.value_b]].map(([n, value]) => ({ ...sitesOf([n])[0], value })).sort(byKey)
    const msg = `グラフ静的検出: 数値齟齬の候補（${at.map((s) => `${s.label}: ${s.value}${c.unit}`).join(' vs ')}）`
    for (const s of at) addHint(s.rel, msg)
    pushStatic('numeric', at, msg, 'MEDIUM')
  }

  for (const [a, b, left, right] of scan.bound_mismatches) {
    const at = [[a, left], [b, right]].map(([n, bound]) => ({ ...sitesOf([n])[0], bound })).sort(byKey)
    const msg = `境界条件の相違候補（${at.map((s) => `${s.label}: ${s.bound}`).join(' vs ')}）。同じ処理の条件か、相補的な処理かを照合する`
    for (const s of at) addHint(s.rel, msg)
    pushStatic('bound', at, msg, 'MEDIUM')
  }

  // 同じ量と語彙を共有しても、適用範囲が違えば別の規則。確定指摘にはしない。
  for (const pair of scan.requirement_overlaps) {
    const at = sitesOf(pair)
    const msg = `要求の重複候補（${at.map((s) => s.label).join(' ↔ ')}）。数量と用語が共通。対象・条件・例外を原文で照合する`
    for (const s of at) addHint(s.rel, msg)
  }

  // 3. 構造診断: 循環依存・境界違反。lead は単純名の一致などに頼り、無関係な定義の誤検出が混じるので、担当のヒントにだけ渡す。
  const leadNote = (x) => (x.certainty === 'fact' ? '' : '。候補なので、依存の実在を原文で確かめる')
  for (const cyc of scan.structure.cycles) {
    if (cyc.scope !== 'node') continue
    const at = sitesOf(cyc.members)
    const msg = `グラフ静的検出: 循環依存（${at.map((s) => s.label).join(' ↔ ')}）${leadNote(cyc)}`
    for (const s of at) addHint(s.rel, msg)
    if (cyc.certainty === 'fact') pushStatic('cycle', at, msg, 'HIGH')
  }
  for (const v of scan.structure.boundary_violations) {
    const [dependent] = sitesOf([v.dependent])
    const [dependency] = sitesOf([v.dependency])
    const msg = `グラフ静的検出: 層境界違反 ${v.rule}（${dependent.label} → ${dependency.label}: ${v.detail}）${leadNote(v)}`
    for (const s of [dependent, dependency]) addHint(s.rel, msg)
    if (v.certainty === 'fact') pushStatic('boundary', [dependent, dependency], msg, 'HIGH')
  }

  // 4. コーディング原則（KISS 事実を L.static へ、DRY/SSoT/YAGNI 等は file 段の注目ヒントへ）
  for (const p of scan.principles) {
    const at = sitesOf(p.sites)
    // 全位置の一覧を全ファイルへ複製しない。照合先の例を一定数だけ示す。
    const examples = at.slice(0, 4).map((s) => s.label).join('、')
    const more = at.length > 4 ? `ほか${at.length - 4}件` : ''
    const scope = p.principle === 'DRY' ? `（${examples}${more}。同じ業務規則を独立に定義したかを確認）` : ''
    const msg = `グラフ静的検出 [${p.principle}/${p.rule}]: ${p.detail}${scope}`
    for (const s of at) addHint(s.rel, msg)
    if (p.certainty === 'fact') pushStatic('principle', at, msg, 'MEDIUM')
  }

  // 5. 層間孤立候補は file 段の注目ヒントへ
  for (const o of scan.structure.layer_orphans) addHint(files[scan.sites[o.node].file], `グラフ静的検出 [${o.kind}]: ${o.detail}`)

  // 6. ファイル近傍マップ（ファイルインデックス → 相対 path）
  const neighbors = Object.fromEntries(Object.entries(scan.structure.file_neighbors).map(([i, list]) => [files[i], list.map((n) => files[n])]))

  return { facts, leadsByPath, neighbors }
}
const unitOrder = (L) => Object.values(L.assets).filter((a) => isTarget(a)).sort((a, b) => {
  const ai = L.targets.indexOf(a.path)
  const bi = L.targets.indexOf(b.path)
  return (ai === bi ? a.start - b.start : ai - bi) || a.id.localeCompare(b.id)
})
export const unitBytes = (a) => a.bytes || 0
export function fullReviewScope(L) {
  const ordered = unitOrder(L).map((a) => a.id)
  if (!ordered.length) return { read: [], unread: [] }
  const max = lineOf(L.roles, READER_ROLES)
  const groups = packUnitsTo(ordered, (id) => unitBytes(L.assets[id]), max)
  const read = groups[0] || []
  return { read, unread: ordered.slice(read.length) }
}
export function syncFullReview(L) {
  const scope = fullReviewScope(L)
  const sig = sha(canon({ goal: L.goal.version, rules: rulesFor(L).rules || null, read: scope.read.map((id) => [id, L.assets[id] && L.assets[id].hash]), context: contextUnits(L).map((a) => [a.id, a.hash]) })).slice(0, 16)
  if (!scope.read.length) { L.full_review = null; return }
  if (!L.full_review || L.full_review.sig !== sig) {
    const reopened = !!L.full_review
    L.full_review = { state: 'open', sig, read: scope.read, unread: scope.unread, attempts: 0, read_id: null, reason: null, cause: null }
    // 参照だけが変わると単位の読みは残るので、開き直した全文レビューの指摘を問わない束を、ここで捨てる。
    if (reopened) reopenRound(L)
  } else {
    L.full_review.unread = scope.unread
  }
}
export const fullReviewFacts = (L) => (L.full_review && L.full_review.state === 'read' && L.full_review.read_id ? L.facts.filter((f) => f.origin === FULL_REVIEW && f.read === L.full_review.read_id) : [])
export const fullReviewStatus = (L) => {
  const fr = L.full_review
  if (!fr) return { read: [], unread: [], state: null, reason: null, cause: null }
  return { read: fr.read || [], unread: fr.unread || [], state: fr.state || null, reason: fr.reason || null, cause: fr.cause || null }
}

// ---------------- 全体の段（意図の生成と確定の規則。実行は probe） ----------------
const intentId = (kind, parts) => `I-${kind[0]}-${sha(canon([kind, ...parts])).slice(0, 12)}`
const keyOf = (parts) => sha(canon(parts)).slice(0, 16)
const subjectName = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '')
const closeNames = (a, b) => a !== b && a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))
export const sampled = (f) => f.severity === 'HIGH' || parseInt(sha(f.id).slice(0, 2), 16) < 64
export const fileFacts = (L) => L.facts.filter((f) => f.origin === 'file' && (() => { const a = L.assets[f.unit]; return a && !a.context && a.read && a.read.id === f.read })())
export const readsSig = (L) => sha(JSON.stringify(Object.entries(L.assets).filter(([, a]) => isTarget(a)).map(([id, a]) => [id, a.read ? a.read.id : null]).sort())).slice(0, 16)

// audit が所有する probe への判定手引きの文。層は使える層（usableLayers）から組み、読み手に渡す規則の文（rulesFor）を束の共通の規則として足す。
const SEV_LIST = C.SEVERITIES.join('・')
const CLAIM_KIND_LIST = C.CLAIM_KINDS.join('・')
// 段の手だけで足す文（docs/design/loom-playbook.md「共通の段」の合格を止める指摘）。2 つの文が食い違うかは probe が判じる。
const BASIS_CONFLICT = 'facts に basis（照らす先の文）がある指摘は、quote と basis.quote の 2 つの文が本当に食い違うかで判じる。'
// confirm は前の判定を確かめるので、disagree の向きが判定で逆になる（keep と足した指摘を覆すのは食い違わないとき、drop を覆すのは食い違うとき）。
const BASIS_JUDGE = {
  finding: `${BASIS_CONFLICT}食い違わなければ drop にする。`,
  confirm: `${BASIS_CONFLICT}前の判定が keep か足した指摘（added_findings）なら、食い違わなければ disagree にする。前の判定が drop なら、食い違うときだけ disagree にする。`,
}
const BASIS_ADD = '文書の不一致の指摘には、任意で basis: { path, quote }（照らす先の文。path は指摘の layer の照らす先のファイル、quote はその本文からの逐語）を付けてよい。'
export const basisList = (sh) => ` 層ごとの照らす先: ${LAYER_IDS.map((l) => `${l}=${C.arr(sh.basis_rel && sh.basis_rel[l]).join(',') || '無し'}`).join(' / ')}。`
const GOAL_ROWS_GUIDE = [
  '項目が、対象と、照らす先として読む上の層までで満たされるかを判定する。この手の前の機械検査は通っているので、その結果が見えないことだけを理由に判定を避けない。',
  '対象の中身でなく作業の進め方を言う項目は gap にし、layer が goal の指摘を足す（位置は目標の本文、claim_kind は doc_mismatch、basis は依頼文からの逐語）。',
  '項目は正しいが対象に足りない欠けには、束の規則にかかわらず layer に goal を付けず、対象の層を付ける。',
].join('')
export function probeGuides(L) {
  const layerList = usableLayers(L).join('・')
  const { rules } = rulesFor(L)
  const rulesText = rules ? ` 束の共通の規則: ${rules.text}` : ''
  const sh = L.stage_hand
  const add = `added_findings の要素は { claim, quote, layer（${layerList}）, obligation, severity（${SEV_LIST}）, confidence（high・medium・low）, claim_kind（${CLAIM_KIND_LIST}）, evidence_level（1〜3 の整数）, locations: [{ unit?, quote }] }。${rulesText}${sh ? ` ${BASIS_ADD}${basisList(sh)}` : ''}`
  const judge = (kind) => (sh ? ` 指摘が層を持たなければ、判定に付ける layer（${layerList}）はこの中から選ぶ。${BASIS_JUDGE[kind]}` : '')
  return {
    alias: `主語の組が同じものを指すか判定する。verdict は yes・no・unsure。根拠の事実の本文の呼び方と使われ方だけで判じ、決められなければ unsure にする。quote は判断の決め手の逐語の引用。${QUOTE_RULE}`,
    subject: `2 つ以上の単位にまたがる主語を照合する。verdict は consistent・conflict。食い違う・境界で抜ける・前提と保証が噛み合わないなら conflict にして added_findings に指摘を足す。${add} ${QUOTE_RULE}`,
    finding: `指摘の 1 件を全体の文脈で残す（keep）か落とす（drop）か判定する。主張が成り立ち目標に効くなら keep、誤り・無意味・他所で解消済みなら drop。理由と決め手の逐語の引用を付ける。${QUOTE_RULE}${judge('finding')}`,
    premise: `前提が他の単位の保証で満たされているか判定する。verdict は satisfied・unsatisfied。満たす保証があれば satisfied、無ければ unsatisfied にして added_findings に指摘を足す。${add} ${QUOTE_RULE}`,
    goal: `目標・受け入れ基準の項目 1 つが対象で支えられているか判定する。verdict は supported・gap。supported なら支えの事実 id を support に挙げ、gap なら added_findings に抜けの指摘を足す。${sh && sh.goal_rows ? GOAL_ROWS_GUIDE : ''}${add} ${QUOTE_RULE}`,
    confirm: `対象の指摘と判定を本文に当たって確かめる。verdict は agree・disagree・unverifiable。落とす判定ほど厳しく見る。claim_kind（${CLAIM_KIND_LIST}）と evidence_level（1〜3）が妥当かも確かめ、誤りがあれば訂正値を入れる。${QUOTE_RULE}${judge('confirm')}`,
    group: `確定した指摘の事実を根本原因で束ねる。全ての key をちょうど 1 つの群か unassigned に入れる。layer は ${layerList}。${rulesText}`,
  }
}

// 意図の kind をリテラル定数で保持（INV-3(c) の誤検知を避けるため、契約ファイルから読んだ値とは比較しない）。
const K_ALIAS = 'alias'
const K_SUBJECT = 'subject'
const K_PREMISE = 'premise'
const K_FINDING = 'finding'
const K_GOAL = 'goal'
const K_CONFIRM = 'confirm'
const K_GROUP = 'group'

export function board(L) {
  const phase = L.phase_start.cycle
  const facts = new Map()
  const put = (f) => { if (!facts.has(f.id)) facts.set(f.id, f) }
  for (const f of fileFacts(L)) put(f)
  for (const f of fullReviewFacts(L)) put(f)
  for (const f of L.static || []) put(f)
  const judgments = L.facts.filter((f) => f.type === 'judgment' && f.phase === phase)
  const added = new Map(L.facts.filter((f) => f.type === 'finding' && f.judgment).map((f) => [f.id, f]))
  const undec = new Map((L.probe && L.probe.undecided ? L.probe.undecided : []).map((u) => [`${u.id}|${u.key}`, u]))
  const rs = readsSig(L)
  const goalRows = !!(L.stage_hand && L.stage_hand.goal_rows)
  const intents = []
  const byId = new Map()

  const add = (kind, keyParts, basis, extra = {}) => {
    const id = intentId(kind, keyParts)
    if (byId.has(id)) return byId.get(id)
    const k = keyOf(basis.map((x) => { const f = facts.get(x); return `${x}@${(f && (f.read || f.judgment)) || ''}` }))
    const valid = (j) => {
      if (j.key !== k) return false
      if (kind === K_GOAL) {
        const support = j.support || []
        return j.verdict === 'supported' && (support.length || !goalRows) ? support.every((s) => facts.has(s)) : j.reads === rs
      }
      if (kind === K_PREMISE && j.verdict === 'unsatisfied') return j.reads === rs
      return true
    }
    const j = judgments.filter((x) => x.intent === id && valid(x)).at(-1) || null
    const u = !j ? undec.get(`${id}|${k}`) || null : null
    const it = { id, kind, basis: [...basis], key: k, state: j ? 'closed' : u ? 'undecided' : 'open', judgment: j, ...(u ? { reason: u.reason } : {}), related: [], omitted: 0, ...extra }
    intents.push(it)
    byId.set(id, it)
    if (j) { put(j); for (const fid of j.added || []) if (added.has(fid)) put(added.get(fid)) }
    return it
  }

  // 主語と名寄せ
  const subj = new Map()
  for (const f of facts.values()) if (f.type === 'guarantee' || f.type === 'premise') { const n = subjectName(f.subject); if (!subj.has(n)) subj.set(n, []); subj.get(n).push(f) }
  const names = [...subj.keys()].sort()
  const parent = new Map(names.map((n) => [n, n]))
  const root = (n) => { while (parent.get(n) !== n) n = parent.get(n); return n }
  const unsurePairs = []
  const aliasOpen = new Set()
  for (let i = 0; i < names.length; i++) for (let k = i + 1; k < names.length; k++) {
    const [x, y] = [names[i], names[k]]
    if (!closeNames(x, y)) continue
    const it = add(K_ALIAS, [x, y], [...subj.get(x), ...subj.get(y)].map((f) => f.id), { names: [x, y] })
    if (it.state === 'open') { aliasOpen.add(x); aliasOpen.add(y); continue }
    const same = it.judgment && it.judgment.verdict
    if (same === 'yes') parent.set(root(x), root(y))
    else if (same !== 'no') unsurePairs.push([x, y])
  }
  const groups = new Map()
  for (const n of names) { const r = root(n); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(n) }
  const factsOfNames = (ns) => ns.flatMap((n) => subj.get(n))
  const subjectSets = []
  for (const ns of groups.values()) if (new Set(factsOfNames(ns).map((f) => f.unit)).size >= 2) subjectSets.push(ns)
  for (const [x, y] of unsurePairs) subjectSets.push([...new Set([...groups.get(root(x)), ...groups.get(root(y))])])
  const seenSets = new Set()
  for (const ns of subjectSets) {
    const sorted = [...ns].sort()
    const sk = JSON.stringify(sorted)
    if (seenSets.has(sk)) continue
    seenSets.add(sk)
    if (sorted.some((n) => aliasOpen.has(n))) continue
    add(K_SUBJECT, sorted, factsOfNames(sorted).map((f) => f.id), { names: sorted })
  }
  for (const p of [...facts.values()].filter((f) => f.type === 'premise')) {
    const n = subjectName(p.subject)
    if (aliasOpen.has(n)) continue
    const ns = groups.get(root(n))
    const cands = factsOfNames(ns).filter((f) => f.type === 'guarantee' && f.unit !== p.unit)
    if (cands.length) add(K_PREMISE, [p.id], [p.id, ...cands.map((f) => f.id)])
  }
  const base = [...facts.values()].filter((f) => (f.type === 'finding' && (f.origin === 'file' || f.origin === FULL_REVIEW)) || f.type === 'static')
  for (const f of base) add(K_FINDING, [f.id], [f.id])
  for (const g of [...L.goal.items, ...L.goal.criteria]) add(K_GOAL, [g.id], [], { item: g.id })

  const all = [...facts.values()]
  for (const it of intents) {
    if (it.kind !== K_GOAL) continue
    it.related = all.filter((f) => ['guarantee', 'premise', 'finding'].includes(f.type) && f.obligation === it.item).map((f) => f.id)
    const left = all.filter((f) => f.type === 'guarantee' && f.obligation !== it.item).map((f) => f.id)
    it.omitted = left.length
    it.omitted_ids = left
  }

  const findings = deriveFindings(L, facts, intents)
  const confirmedIds = findings.list.filter((f) => f.verdict === 'confirmed').map((f) => f.id)
  const bundles = (L.probe && Array.isArray(L.probe.groups) ? L.probe.groups : []).filter((g) => g.keys.some((k) => confirmedIds.includes(k)))
  return { facts, intents, byId, findings, groups: bundles }
}

export function sameLocationPairs(facts) {
  const fs = [...facts].filter((f) => f.type === 'finding')
  const contains = (x, y) => !!x && !!y && (x.includes(y) || y.includes(x))
  const out = []
  for (const a of fs.filter((f) => f.origin === FULL_REVIEW)) {
    for (const b of fs.filter((f) => f.origin === 'file')) {
      const qb = norm(b.quote || '')
      if ((a.locations || []).some((l) => l.unit === b.unit && contains(norm(l.quote || ''), qb))) out.push({ pair: [a.id, b.id], unit: b.unit })
    }
  }
  return out
}

function deriveFindings(L, facts, intents) {
  const byJudgment = new Map(intents.filter((i) => i.judgment).map((i) => [i.judgment.id, i]))
  const unitsOf = (x) => (x ? (Array.isArray(x.locations) ? x.locations.map((l) => l.unit) : [x.unit]) : [])
  const involved = (f) => {
    const it = f.judgment ? byJudgment.get(f.judgment) : null
    const ctx = it ? [...it.basis, ...it.related].flatMap((id) => unitsOf(facts.get(id))) : []
    return [...new Set([...unitsOf(f), ...ctx])].filter(Boolean)
  }
  const out = []
  const refs = []
  // 層が使える層の外であることだけを理由に確定しなかった指摘の id。probe はこれを確定と数えて群に入れうる（applyProbeAnswer）。
  const outsideIds = []
  const layers = usableLayers(L)
  // probe は答えを出し直せないので、使える層の外の層は拒まずに使わない。指摘が自分の層を持てばその層だけで決め、
  // 判定・confirm の層に下りるのは指摘の層が無い（静的な指摘）ときだけ。外の層を別の層に置き換えて確定させない。
  const given = (x) => x !== undefined && x !== null
  const candidates = (f, j, c) => (given(f.layer) ? [f.layer] : [j && j.layer, c && c.layer].filter(given))
  const layerOf = (f, j, c) => candidates(f, j, c).find((x) => layers.includes(x)) || null
  const outsideOf = (f, j, c) => {
    const out = candidates(f, j, c).filter((x) => !layers.includes(x))
    const kept = given(f.layer) && !layers.includes(f.layer) ? [j && j.layer, c && c.layer].filter((x) => given(x) && layers.includes(x)) : []
    return { out, kept }
  }
  const shape = (f, verdict, j, c, extra = {}) => {
    const claim_kind = (c && c.claim_kind) || f.claim_kind || 'doc_mismatch'
    const evidence_level = (c && c.evidence_level) || f.evidence_level || 2
    const unverified = claim_kind === 'behavior' && evidence_level < 4
    return {
      id: f.id, verdict, claim: f.claim, quote: f.quote, paths: f.paths || [f.path],
      obligation: f.obligation || (j && j.obligation) || (c && c.obligation) || null,
      confidence: f.confidence || null, severity: f.severity || null,
      layer: layerOf(f, j, c), outside_layers: outsideOf(f, j, c),
      origin: f.origin, cycle: (j && j.cycle) || L.cycle,
      claim_kind, evidence_level, unverified,
      principles: C.arr(f.principles),
      restored: !!extra.restored, dropped: !!extra.dropped,
      units: involved(f),
      ...(f.basis ? { basis: f.basis } : {}),
      ...(f.need ? { need: f.need } : {}),
    }
  }
  const ref = (f, reason = null) => ({ id: f.id, claim: f.claim, quote: f.quote, origin: f.origin, paths: f.paths || [f.path], reason })
  // 項目が目標として誤りだという指摘は、目標の本文（参照）しか指せない。
  const onGoalText = (f) => !!(L.stage_hand && L.stage_hand.goal_rows) && f.origin === K_GOAL && C.arr(L.stage_hand.targets_rel[f.layer]).includes(L.stage_hand.goal_text_rel)
  const onlyContext = (f) => { if (onGoalText(f)) return false; const us = unitsOf(f); return us.length > 0 && us.every((u) => L.assets[u] && L.assets[u].context) }
  const refReason = (x, f) => {
    if (onlyContext(f)) return '参照のみ'
    if (!x.layer && x.outside_layers.out.length) {
      const { out: o, kept } = x.outside_layers
      return `使える層の外（${[...new Set(o)].join('・')}）${kept.length ? `。判定の層（${[...new Set(kept)].join('・')}）には置き換えない` : ''}`
    }
    return '義務または層が未指定'
  }
  const strip = ({ outside_layers, ...x }) => x
  const pushConfirmed = (x, f) => {
    if (x.obligation && x.layer && !onlyContext(f)) { out.push(strip(x)); return }
    if (x.obligation && !onlyContext(f) && x.outside_layers.out.length) outsideIds.push(x.id)
    refs.push(ref(x, refReason(x, f)))
  }
  const pushUnverif = (x, f) => (onlyContext(f) || (!x.layer && x.outside_layers.out.length) ? refs.push(ref(x, refReason(x, f))) : out.push(strip(x)))

  for (const it of intents) {
    if (it.kind !== K_FINDING || !it.judgment) continue
    const f = facts.get(it.basis[0])
    if (!f) continue
    const j = it.judgment
    const c = j.confirm || null
    const fr = f.origin === FULL_REVIEW
    if (j.verdict === 'keep' && !fr) {
      pushConfirmed(shape(f, 'confirmed', j, c), f)
      continue
    }
    if (j.verdict === 'keep' && fr) {
      if (!c) continue
      if (c.verdict === 'agree') pushConfirmed(shape(f, 'confirmed', j, c), f)
      else if (c.verdict === 'unverifiable') pushUnverif(shape(f, 'unverifiable', j, c), f)
      continue
    }
    if (j.verdict === 'drop') {
      if (!c) continue
      if (c.verdict === 'disagree') pushConfirmed(shape(f, 'confirmed', j, c, { restored: true }), f)
      else if (c.verdict === 'unverifiable') pushUnverif(shape(f, 'unverifiable', j, c, { dropped: true }), f)
    }
  }
  for (const f of facts.values()) {
    if (f.type !== 'finding' || !f.judgment) continue
    const it = byJudgment.get(f.judgment)
    const j = it && it.judgment
    const c = (j && j.confirm) || null
    if (!c) continue
    if (c.verdict === 'agree') pushConfirmed(shape(f, 'confirmed', j, c), f)
    else if (c.verdict === 'unverifiable') pushUnverif(shape(f, 'unverifiable', j, c), f)
  }
  for (const f of facts.values()) {
    if (f.type === 'reference') refs.push(ref(f))
  }
  return { list: out, references: refs, outside_ids: outsideIds }
}

export function needsGrouping(L, b = board(L)) {
  const confirmedIds = b.findings.list.filter((f) => f.verdict === 'confirmed').map((f) => f.id).sort()
  if (!confirmedIds.length) return false
  const sig = canon(confirmedIds)
  return L.probe.grouped_sig !== sig && L.probe.group_failed_sig !== sig
}

// ---------------- probe への問いの束の作成と答えの取り込み ----------------
export function buildProbeQuery(L) {
  const b = board(L)
  const guides = probeGuides(L)
  const open = b.intents.filter((i) => i.state === 'open')
  const units = Object.values(L.assets).sort((a, b2) => a.id.localeCompare(b2.id)).map((a) => ({ id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, context: !!a.context }))
  if (!open.length) {
    if (!needsGrouping(L, b)) return null
    const confirmedIds = b.findings.list.filter((f) => f.verdict === 'confirmed').map((f) => f.id).sort()
    const stageLabel = K_GROUP
    const bundleId = `b${L.cycle}-${(L.probe.rounds || 0) + 1}d${L.probe.discarded || 0}-${stageLabel}`
    const facts = confirmedIds.map((id) => b.facts.get(id)).filter(Boolean).map((f) => ({
      id: f.id, type: f.type, origin: f.origin, unit: f.unit || null,
      claim: f.claim ?? null, quote: f.quote ?? null, subject: f.subject ?? null,
      obligation: f.obligation ?? null, layer: f.layer ?? null, severity: f.severity ?? null,
      confidence: f.confidence ?? null, claim_kind: f.claim_kind ?? null, evidence_level: f.evidence_level ?? null,
      locations: (f.locations || []).map((l) => ({ unit: l.unit, file: l.file, start: l.start, end: l.end, quote: l.quote })),
      // 提案（need: proposal）は照らす先の文に反しないので、2 つの文の食い違いで判じさせない（照らす先の文は事実に残り、write-findings が読む）。
      ...(f.basis && f.need !== 'proposal' ? { basis: f.basis } : {}),
    }))
    return {
      bundle_id: bundleId,
      stage_label: stageLabel,
      query_file: `probe-query-${bundleId}.json`,
      answer_file: `answer-${bundleId}.json`,
      intent_ids: [],
      data: {
        schema: 1,
        bundle_id: bundleId,
        stage_label: stageLabel,
        group: { enabled: true, guide: guides.group, schema_hint: '{ groups: [{ id, layer, root_cause, keys }], unassigned: [] }', keys: confirmedIds },
        units,
        facts,
        intents: [],
      },
    }
  }
  const openAliases = open.filter((i) => i.kind === K_ALIAS)
  const chosen = openAliases.length ? openAliases : open
  const isAliasWave = openAliases.length > 0
  const stageLabel = isAliasWave ? 'alias' : 'global'
  const bundleId = `b${L.cycle}-${(L.probe.rounds || 0) + 1}d${L.probe.discarded || 0}-${stageLabel}`
  const pairs = sameLocationPairs(b.facts.values())

  const usedFacts = new Set()
  const intents = chosen.map((it) => {
    for (const fid of [...it.basis, ...(it.related || [])]) usedFacts.add(fid)
    const relevantPairs = it.kind === K_FINDING ? pairs.filter((x) => x.pair.includes(it.basis[0])) : []
    for (const x of relevantPairs) for (const fid of x.pair) usedFacts.add(fid)
    let verifyMode = 'none'
    if (it.kind === K_FINDING) {
      const f = b.facts.get(it.basis[0])
      if (f && f.origin === FULL_REVIEW) verifyMode = 'all'
      else if (f && sampled(f)) verifyMode = 'sample'
    } else if (it.kind === K_SUBJECT || it.kind === K_PREMISE || it.kind === K_GOAL) {
      verifyMode = 'all'
    }
    const verdicts = it.kind === K_ALIAS ? ALIAS_ANSWERS : (VERDICTS[it.kind] || [])
    const fileUnits = new Set()
    if (it.kind === K_GOAL) for (const u of units) fileUnits.add(u.id)
    else {
      for (const fid of [...it.basis, ...(it.related || [])]) {
        const f = b.facts.get(fid)
        if (!f) continue
        if (f.unit) fileUnits.add(f.unit)
        for (const loc of f.locations || []) if (loc.unit) fileUnits.add(loc.unit)
      }
    }
    const readable = units.filter((u) => fileUnits.has(u.id)).map(({ id, file, start, end }) => ({ id, file, start, end }))
    const oIds = (it.omitted_ids || []).slice(0, OMITTED_IDS_MAX)
    return {
      id: it.id,
      key: it.key,
      kind: it.kind,
      guide: guides[it.kind] || '',
      verdicts: [...verdicts],
      verify: { mode: verifyMode, confirm_guide: verifyMode === 'none' ? null : guides.confirm },
      basis: [...it.basis],
      related: [...(it.related || [])],
      omitted: it.omitted || 0,
      omitted_ids: oIds,
      omitted_more: Math.max(0, (it.omitted_ids || []).length - oIds.length),
      same_location: relevantPairs,
      obligation: it.item || null,
      readable_files: readable,
    }
  })

  const facts = [...usedFacts].sort().map((id) => b.facts.get(id)).filter(Boolean).map((f) => ({
    id: f.id, type: f.type, origin: f.origin, unit: f.unit || null,
    claim: f.claim ?? null, quote: f.quote ?? null, subject: f.subject ?? null,
    obligation: f.obligation ?? null, layer: f.layer ?? null, severity: f.severity ?? null,
    confidence: f.confidence ?? null, claim_kind: f.claim_kind ?? null, evidence_level: f.evidence_level ?? null,
    locations: (f.locations || []).map((l) => ({ unit: l.unit, file: l.file, start: l.start, end: l.end, quote: l.quote })),
    // 提案（need: proposal）は照らす先の文に反しないので、2 つの文の食い違いで判じさせない（照らす先の文は事実に残り、write-findings が読む）。
    ...(f.basis && f.need !== 'proposal' ? { basis: f.basis } : {}),
  }))

  return {
    bundle_id: bundleId,
    stage_label: stageLabel,
    query_file: `probe-query-${bundleId}.json`,
    answer_file: `answer-${bundleId}.json`,
    intent_ids: intents.map((i) => i.id),
    data: {
      schema: 1,
      bundle_id: bundleId,
      stage_label: stageLabel,
      group: { enabled: !isAliasWave, guide: guides.group, schema_hint: '{ groups: [{ id, layer, root_cause, keys }], unassigned: [] }' },
      units,
      facts,
      intents,
    },
  }
}

// layerProblem(layer, path, quote) は層の引用の照合の口（CLI が write-findings と同じ組を照らす）。L.layer_files があれば要る。
// basisProblem(layer, basis) は照らす先の文の照合の口（段の手の台帳だけが要る）。
export function applyProbeAnswer(L, answer, textOf, layerProblem = null, basisProblem = null) {
  if ((L.layer_files || L.stage_hand) && !layerProblem) throw new LedgerError('layer_files か段の手を持つ台帳の probe の答えの取り込みには層の引用の照合の口が要る')
  if (L.stage_hand && !basisProblem) throw new LedgerError('段の手の台帳の probe の答えの取り込みには照らす先の文の照合の口が要る')
  const b = board(L)
  const pending = L.probe.pending_bundle
  if (!pending) return { problems: ['取り込む問いの束が台帳に開いていない'] }
  if (answer.bundle_id !== pending.id) return { problems: [`bundle_id が違う: 期待は ${pending.id}、答えは ${answer.bundle_id}`] }

  const rs = readsSig(L)
  const phase = L.phase_start.cycle
  const layers = usableLayers(L)
  const problems = []
  const newFacts = []
  const newUndecided = []

  const resolveLoc = (loc) => {
    if (loc.unit) {
      const a = L.assets[loc.unit]
      if (!a) return { error: `存在しない単位: ${loc.unit}` }
      const e = quoteProblem(loc.quote, textOf(a))
      return e ? { error: `単位 ${loc.unit}: ${e}` } : { unit: a.id, path: a.path, file: a.file, start: a.start, end: a.end, quote: loc.quote }
    }
    const hits = Object.values(L.assets).filter((a) => !quoteProblem(loc.quote, textOf(a)))
    if (hits.length === 1) {
      const a = hits[0]
      return { unit: a.id, path: a.path, file: a.file, start: a.start, end: a.end, quote: loc.quote }
    }
    return { error: hits.length === 0 ? `どの単位にも逐語で無い引用: ${loc.quote.slice(0, 30)}` : `複数の単位に一致するため unit の指定が要る: ${hits.map((a) => a.id).join(', ')}` }
  }

  for (const j of answer.judgments) {
    const it = b.byId.get(j.intent_id)
    if (!it) { problems.push(`知らない intent_id: ${j.intent_id}`); continue }
    if (j.key !== it.key) { problems.push(`intent ${j.intent_id} の key が違う`); continue }
    const allowedVerdicts = it.kind === K_ALIAS ? ALIAS_ANSWERS : (VERDICTS[it.kind] || [])
    if (!allowedVerdicts.includes(j.verdict)) { problems.push(`intent ${j.intent_id} の verdict が閉集合の外: ${j.verdict}`); continue }
    if (j.confirm && j.confirm.evidence_level != null && !C.AUDIT_EVIDENCE_LEVELS.includes(j.confirm.evidence_level)) {
      problems.push(`intent ${j.intent_id} の confirm.evidence_level が 1〜3 でない: ${j.confirm.evidence_level}`)
      continue
    }

    const jid = factId('judgment', [phase, it.id, it.key, j.verdict, norm(j.quote)])
    const addedIds = []
    for (const af of j.added_findings || []) {
      const fp = findingFieldProblems(af, `intent ${j.intent_id} の added_findings`, { requireObligation: false, layers })
      if (fp.length) { problems.push(...fp); continue }
      const locs = []
      for (const loc of af.locations || []) {
        const r = resolveLoc(loc)
        if (r.error) problems.push(`intent ${j.intent_id}: ${r.error}`)
        else locs.push(r)
      }
      if (!locs.length) { problems.push(`intent ${j.intent_id} の added_findings に有効な location が無い`); continue }
      // 事実の path・quote（下）と同じ組（先頭の位置の path と af.quote）を照らす。
      if (L.layer_files || L.stage_hand) {
        const lq = layerProblem(af.layer, locs[0].path, af.quote)
        if (lq) { problems.push(`intent ${j.intent_id} の added_findings: ${lq}`); continue }
      }
      if (L.stage_hand && af.basis !== undefined) {
        const bq = basisProblem(af.layer, af.basis)
        if (bq) { problems.push(`intent ${j.intent_id} の added_findings: ${bq}`); continue }
      }
      const fid = factId('finding', ['probe', jid, norm(af.quote), norm(af.claim)])
      addedIds.push(fid)
      newFacts.push({
        id: fid, type: 'finding', origin: it.kind, judgment: jid,
        unit: locs[0].unit, path: locs[0].path, paths: [...new Set(locs.map((l) => l.path))],
        file: locs[0].file, start: locs[0].start, end: locs[0].end,
        claim: af.claim, quote: af.quote,
        obligation: it.item || af.obligation || null,
        confidence: af.confidence, severity: af.severity, layer: af.layer,
        claim_kind: af.claim_kind, evidence_level: af.evidence_level,
        locations: locs.map(({ unit, file, start, end, quote }) => ({ unit, file, start, end, quote })),
        ...basisOf(!!L.stage_hand, af),
      })
    }
    newFacts.push({
      id: jid, type: 'judgment', origin: 'probe', phase, cycle: L.cycle,
      intent: it.id, key: it.key, verdict: j.verdict, summary: j.summary, quote: j.quote,
      obligation: j.obligation || null, layer: j.layer || null,
      support: j.support || [], added: addedIds, reads: rs,
      confirm: j.confirm ? { ...j.confirm } : null,
    })
  }

  for (const u of answer.undecided || []) {
    const it = b.byId.get(u.intent_id)
    if (!it) { problems.push(`undecided に知らない intent_id: ${u.intent_id}`); continue }
    if (u.key !== it.key) { problems.push(`undecided ${u.intent_id} の key が違う`); continue }
    newUndecided.push({ id: it.id, key: u.key, kind: it.kind, reason: u.reason })
  }

  if (problems.length) return { problems }

  // 群の照合は L を書き換える前に仮のコピー上で行い、エラー時に部分変更しない（原子性）。
  const mergedFacts = [...L.facts, ...newFacts.filter((f) => !L.facts.some((x) => x.id === f.id))]
  const mergedUndec = [...L.probe.undecided, ...newUndecided.filter((u) => !L.probe.undecided.some((x) => x.id === u.id && x.key === u.key))]
  let nextGroups = L.probe.groups
  let nextSat = L.probe.saturation
  let nextGroupedSig = L.probe.grouped_sig || null
  let nextGroupFailedSig = L.probe.group_failed_sig || null
  let droppedGroups = []
  const after = board({ ...L, facts: mergedFacts, probe: { ...L.probe, undecided: mergedUndec } })
  const confirmedIds = after.findings.list.filter((f) => f.verdict === 'confirmed').map((f) => f.id)
  if (answer.groups) {
    // probe は束の中の意図からしか群の鍵を作らない。前から確定していて持ち越した指摘は鍵に無いので、今回新しく確定した鍵だけを求める。
    // その群は全体を束ねていないので採用せず、群の記録を変えない。新しい確定が 1 件以上あれば
    // needsGrouping が真になり、次の next が全ての確定の鍵で群の束を開く（無ければ、前の群がそのまま全体を束ねているので開かない）。
    const before = new Set(b.findings.list.filter((f) => f.verdict === 'confirmed').map((f) => f.id))
    const carried = pending.stage_label !== K_GROUP && confirmedIds.some((id) => before.has(id))
    const asked = carried ? confirmedIds.filter((id) => !before.has(id)) : confirmedIds
    // 確定を数える probe のコードは使える層で絞らないので、層が使える層の外のためだけに確定しなかった指摘の鍵も群に入れる。拒むと next が同じ答えで落ち続けるので、
    // 答えに在るそれらの鍵は実在する鍵として元の答えの形を照らし、取り込む群からは除く（除いて空になった群は落とす）。
    const listed = new Set([...C.arr(answer.groups.groups).flatMap((g) => C.arr(g && g.keys)), ...C.arr(answer.groups.unassigned)])
    const outside = new Set(after.findings.outside_ids.filter((id) => listed.has(id)))
    const gp = C.checkGroups(answer.groups, [...asked, ...outside])
    if (gp.length) return { problems: gp }
    if (!carried) {
      const groups = answer.groups.groups.map((g) => ({ ...g, keys: g.keys.filter((k) => !outside.has(k)) })).filter((g) => g.keys.length)
      // 使える層の外の群は取り込まず、その鍵は unassigned と同じに扱う（probe は出し直せないので答えを拒まない。群の問いも出し直さない）。
      const usable = groups.filter((g) => layers.includes(g.layer))
      droppedGroups = groups.filter((g) => !layers.includes(g.layer))
      nextGroups = usable.map((g) => ({ id: `G${L.cycle}-${g.id}`, layer: g.layer, root_cause: g.root_cause, keys: [...g.keys] }))
      nextSat = [...(L.probe.saturation || []), { cycle: L.cycle, confirmed: confirmedIds.length, groups: nextGroups.length }]
      nextGroupedSig = canon([...confirmedIds].sort())
      nextGroupFailedSig = null
    }
  } else if (pending.stage_label === K_GROUP) {
    nextGroupFailedSig = canon([...confirmedIds].sort())
  }

  L.facts = mergedFacts
  L.probe.undecided = mergedUndec
  L.probe.groups = nextGroups
  L.probe.saturation = nextSat
  L.probe.grouped_sig = nextGroupedSig
  L.probe.group_failed_sig = nextGroupFailedSig
  for (const g of droppedGroups) addEvent(L, { stage: 'probe', kind: 'group_dropped', text: `群 ${g.id} の layer（${g.layer}）が使える層（${layers.join('・')}）の外なので、群を取り込まなかった（鍵は束ねない扱い）`, ref: pending.id })
  L.probe.imported.push(pending.id)
  L.probe.pending_bundle = null
  L.probe.rounds = (L.probe.rounds || 0) + 1
  // alias 以外の束を取り込んだ後も開いた意図が残っていれば次の周へ進める（round_start は動かさず max_cycles に数える）。
  if (pending.stage_label !== 'alias' && board(L).intents.some((i) => i.state === 'open')) {
    L.cycle += 1
  }
  return { problems: [] }
}

// ---------------- 計画・網羅・次の 1 手 ----------------
export const needPlan = (L) => !L.user_lenses.length
export const planWanted = (L) => !L.plan && !L.plan_skipped
export const todoUnits = (L) => unitOrder(L).filter((a) => a.state === 'unseen').map((a) => a.id)

export function coverage(L) {
  const us = Object.values(L.assets).filter((a) => isTarget(a))
  const seen = us.filter((a) => a.state === 'seen').length
  const disclosed = us.filter((a) => a.state === 'disclosed').length
  const unseen = us.filter((a) => a.state === 'unseen').length
  return { total: us.length, seen, disclosed, unseen, ratio: us.length ? Number((seen / us.length).toFixed(4)) : 0 }
}

export function unverifiedPlanLenses(L) {
  if (!L.plan || !Array.isArray(L.plan.lenses)) return []
  return L.plan.lenses.filter((l) => !L.plan_verdicts[C.unitKey(l)])
}

// 計画役の質問の推奨の 4 欄（#379）を options と照らす。通らなければ問題の文を返す（提出を落とす側が使う）。
export const planAdviceProblems = (plan) => (plan && Array.isArray(plan.questions) ? plan.questions : []).flatMap((q) => roleAdvice(q, q.options).problems.map((x) => `質問 ${q.id}: ${x}`))
const planQuestionAdvice = (q) => {
  const r = roleAdvice(q, q.options)
  if (!r.advice) throw new LedgerError(`計画の質問 ${q.id} が推奨の欄の契約を破っている（${r.problems.join(' / ')}）。旧い台帳は拒む（新しい stateDir でやり直す）`)
  return r.advice
}
// コードが組む問いの助言。上の層の判断と検証不能の受け入れ・計画の欠陥の扱いは利用者の判断で、推奨を作らない。試行上限は落ちた理由を確かめて試行を戻す。
const STATUS_REF = 'out/audit/ の status の問い'

export function decide(L) {
  const b = board(L)
  const answered = new Set((L.answers || []).map((a) => a.target))
  const phaseAgents = L.agents.length - (L.phase_start ? L.phase_start.agents : 0)
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた（環境の失敗）`] }
  if (L.cycle - L.round_start >= L.config.max_cycles) return { stop: 'limit', reasons: [`周の上限（${L.config.max_cycles}）に達した`] }
  if (phaseAgents >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  // 計画の段
  if (L.target_gaps.length) {
    const open = L.target_gaps.filter((g) => !answered.has(g.id))
    if (open.length) return { stop: 'needs_input', reasons: ['対象に受け持てる単位が無い目標の部分がある'], questions: open.map((g) => ({ id: g.id, text: `${g.goal_id}: ${g.reason}`, ...noAdvice('対象に受け持てる単位が無い目標の部分を、対象を足すか目標から外すかは依頼の意図の判断', STATUS_REF) })) }
  }
  const defects = openPlanDefects(L)
  if (defects.length && L.plan_round > PLAN_ROUNDS) {
    return { stop: 'needs_input', reasons: [`計画の欠陥が ${PLAN_ROUNDS + 1} 巡で消えなかった`], questions: defects.map((d) => ({ id: d.id, text: `${d.claim}（引用: ${d.quote}）`, ...noAdvice('計画の欠陥が巡を重ねても消えなかった。計画を受け入れるか目標を直すかは利用者の判断', STATUS_REF) })) }
  }
  // 計画が既にある（再計画）ときは、呼ぶ側の観点があっても計画の落ちで止める。止めないと落ちた計画役が max_agents_total まで起こし直される。
  if ((L.plan_attempts.plan || 0) >= MAX_ATTEMPTS && (needPlan(L) || L.plan)) {
    return { stop: 'needs_input', reasons: ['計画役の結果を試行の上限まで受け付けられなかった（照合に落ちたか、提出が無い）'], questions: [{ id: 'attempts:plan', text: '計画役の結果を受け付けられなかった。answer --id attempts:plan --text で試行を戻す', ...attemptsAdvice('計画の入力（目標・対象）', 'out/audit/ の status') }] }
  }
  if ((L.plan_attempts.unit_verify || 0) >= MAX_ATTEMPTS) {
    return { stop: 'needs_input', reasons: ['観点の検証役の結果を試行の上限まで受け付けられなかった（照合に落ちたか、提出が無い）'], questions: [{ id: 'attempts:unit_verify', text: '観点の検証役の結果を受け付けられなかった。answer --id attempts:unit_verify --text で試行を戻す', ...attemptsAdvice('観点の定義', 'out/audit/ の status') }] }
  }
  if (planWanted(L) || defects.length || L.plan_replan) return { step: 'plan' }
  if (L.plan) {
    const openQ = (L.plan.questions || []).filter((q) => !answered.has(q.id))
    if (openQ.length) return { stop: 'needs_input', reasons: ['計画役が利用者への質問を出した'], questions: openQ.map((q) => ({ id: q.id, text: `${q.question}（理由: ${q.why_value_judgment}）`, ...planQuestionAdvice(q) })) }
    if (unverifiedPlanLenses(L).length) return { step: 'unit_verify' }
  }

  // 対象の単位
  const cov = coverage(L)
  if (cov.total === 0) return { stop: 'blocked', cause: 'target', reasons: ['検査対象の単位が 0 件'] }

  // 全文レビュー
  if (L.full_review && L.full_review.state === 'open') return { step: FULL_REVIEW }

  // ファイルの段
  if (todoUnits(L).length) return { step: 'file' }
  if (cov.seen === 0) return { stop: 'blocked', cause: 'failure', reasons: ['読みを受け付けた単位が 1 つも無い'] }

  // 全体の段（probe 呼び出し）
  if (b.intents.some((i) => i.state === 'open') || needsGrouping(L, b)) return { step: 'probe' }

  // 上の層の確定指摘・群・検証不能
  const upperGroups = b.groups.filter((g) => C.UPPER.includes(g.layer) && !answered.has(g.id))
  const upperFindings = b.findings.list.filter((f) => f.verdict === 'confirmed' && C.UPPER.includes(f.layer) && !answered.has(f.id))
  const unverif = b.findings.list.filter((f) => f.verdict === 'unverifiable' && !answered.has(f.id))
  // 段の手では止めない: 検証不能の指摘は follow-up に、層 goal の合格を止める指摘は loom の driver が段の記録から終わる返しにする。
  if (!L.stage_hand && (upperGroups.length || upperFindings.length || unverif.length)) {
    const upperNone = noAdvice('上の層（方針・要求）の指摘を受け入れて直すか退けるかは、依頼の意図に関わる利用者の判断', STATUS_REF)
    const qs = [
      ...upperGroups.map((g) => ({ id: g.id, text: `上の層（${g.layer}）の群: ${g.root_cause}`, ...upperNone })),
      ...upperFindings.map((f) => ({ id: f.id, text: `上の層（${f.layer}）の指摘: ${f.claim}`, ...upperNone })),
      ...unverif.map((f) => ({ id: f.id, text: `検証不能の指摘: ${f.claim}`, ...noAdvice('検証できなかった指摘を受け入れるかは、検証の手段を足せるかを含めた利用者の判断', STATUS_REF) })),
    ]
    return { stop: 'needs_input', reasons: ['上の層（方針・要求）の指摘・群、または検証不能の指摘への判断が要る'], questions: qs }
  }

  return { stop: 'complete', reasons: ['全ての単位の検査と意図の判定が完了した'] }
}

// ---------------- 指標・較正・契約の組み立て ----------------
export const carriedRead = (L, a) => !!(a && a.read && a.read.cycle < L.round_start)
export function provenance(L, f) {
  const us = (f.units || []).map((id) => L.assets[id]).filter(Boolean)
  if (!us.length) return 'new'
  if (us.every((a) => carriedRead(L, a))) return 'carried'
  if (us.some((a) => a.prior && a.prior.hash === a.hash)) return 'missed'
  if (us.some((a) => a.prior && a.prior.hash !== a.hash)) return 'fix'
  return 'new'
}
export function calibration(L, confirmed) {
  if (!L.seeds || !L.seeds.length) return null
  const hit = []
  const missed = []
  for (const s of L.seeds) {
    const ok = confirmed.some((f) => (!s.path || f.paths.includes(s.path)) && (!s.substring || f.claim.includes(s.substring) || f.quote.includes(s.substring)))
    if (ok) hit.push(s.id || s.substring || s.path)
    else missed.push(s.id || s.substring || s.path)
  }
  return { total: L.seeds.length, hit: hit.length, missed, recall: Number((hit.length / L.seeds.length).toFixed(4)) }
}

export function dedupeFindings(L, list, groups) {
  const map = new Map()
  for (const f of list) {
    const key = canon([f.verdict, [...(f.paths || [])].sort(), norm(f.quote), norm(f.claim), f.layer, f.origin])
    const gIds = groups.filter((g) => g.keys.includes(f.id)).map((g) => g.id)
    if (!map.has(key)) {
      map.set(key, {
        id: f.id, ids: [f.id], verdict: f.verdict, claim: f.claim, quote: f.quote,
        layer: f.layer || null, obligation: f.obligation || null, severity: f.severity || null,
        confidence: f.confidence || null, origin: f.origin, provenance: provenance(L, f),
        paths: [...new Set(f.paths || [])], groups: gIds,
        claim_kind: f.claim_kind, evidence_level: f.evidence_level, principles: C.arr(f.principles),
        unverified: !!f.unverified, restored: !!f.restored, dropped: !!f.dropped,
      })
    } else {
      const cur = map.get(key)
      if (!cur.ids.includes(f.id)) cur.ids.push(f.id)
      for (const g of gIds) if (!cur.groups.includes(g)) cur.groups.push(g)
      for (const x of C.arr(f.principles)) if (!cur.principles.some((y) => y.principle === x.principle && y.changed === x.changed)) cur.principles.push(x)
    }
  }
  return [...map.values()]
}

export function statusOf(L) {
  const b = board(L)
  const confirmed = dedupeFindings(L, b.findings.list.filter((f) => f.verdict === 'confirmed'), b.groups)
  const unverifiable = dedupeFindings(L, b.findings.list.filter((f) => f.verdict === 'unverifiable'), b.groups)
  const vCounts = new Map()
  const lCounts = new Map()
  for (const f of [...confirmed, ...unverifiable]) {
    vCounts.set(f.verdict, (vCounts.get(f.verdict) || 0) + 1)
    if (f.layer) lCounts.set(f.layer, (lCounts.get(f.layer) || 0) + 1)
  }
  const units = unitOrder(L).map((a) => ({
    id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, hash: a.hash,
    state: a.state, reason: a.reason || null, carried: carriedRead(L, a),
  }))
  const context = contextUnits(L).map((a) => ({ id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, hash: a.hash }))
  const skip = units.filter((u) => u.state === 'disclosed').map((u) => ({ id: u.id, path: u.path, reason: u.reason || '' }))
  const undecided = b.intents.filter((i) => i.state === 'undecided').map((i) => ({ id: i.id, key: i.key, kind: i.kind, reason: i.reason || '' }))
  const fr = fullReviewStatus(L)
  const unseen = [
    ...skip.map((s) => ({ what: s.id, why: s.reason || '読めなかった' })),
    ...undecided.map((u) => ({ what: u.id, why: u.reason || '判定できなかった' })),
    ...fr.unread.map((id) => ({ what: `full_review:${id}`, why: '全文レビューの文脈に収まらなかった' })),
  ]
  const roleMap = new Map()
  for (const a of L.agents) {
    const r = roleMap.get(a.role) || { role: a.role, count: 0, failed: 0 }
    r.count += 1
    if (!a.ok) r.failed += 1
    roleMap.set(a.role, r)
  }
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: L.questions || [],
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
    phase: L.phase,
    goal_version: L.goal.version,
    units,
    context,
    coverage: coverage(L),
    skip,
    full_review: fr,
    findings: {
      verdict_counts: [...vCounts.entries()].sort().map(([verdict, count]) => ({ verdict, count })),
      layer_counts: [...lCounts.entries()].sort().map(([layer, count]) => ({ layer, count })),
      confirmed,
      unverifiable,
    },
    references: b.findings.references,
    groups: b.groups.map((g) => ({ id: g.id, layer: g.layer, root_cause: g.root_cause, keys: g.keys })),
    intents: b.intents.map((i) => ({ id: i.id, key: i.key, kind: i.kind, state: i.state })),
    undecided,
    phases: L.phase_records || [],
    saturation: L.probe.saturation || [],
    calibration: calibration(L, confirmed),
    metrics: {
      reads_new: units.filter((u) => u.state === 'seen' && !u.carried).length,
      reads_carried: units.filter((u) => u.state === 'seen' && u.carried).length,
      role_agents: [...roleMap.values()].sort((a, b2) => a.role.localeCompare(b2.role)),
    },
  }
}

export function phaseOf(L) {
  return {
    schema: 1,
    phase: L.phase,
    frame_sig: frameSigOf({ goalVersion: L.goal.version, userLenses: L.user_lenses, rules: L.lens_rules, link: L.link, frame: L.stage_hand?.frame }),
    phase_start: { ...L.phase_start },
  }
}

// ---------------- 呼び出しの記録（references/design.md「呼び出しの記録」） ----------------
// 手 → 呼び出し → 起動を既存の識別（親の試行・call_id・波・行の label）で結ぶ。本文・引用・path・出来事の文は持たない。
// 消費の実測は呼び出しごとの tokens だけなので、起動には割らない（人数や時刻で按分すると、同時の起動や再起動を二重に数えるか取り違える）。

const targetDigest = (L) => sha(canon(targetUnitsOf(L).map((a) => [a.id, a.hash]).sort(byFirst))).slice(0, 16)

// 呼び出しを開いた時の手と版。ref は readParentRef の返り値（読めなければ null）。親が audit 自身の run なら単独。
// 親の試行が null なら手は不明のまま残し、時刻の近い開始の行で補わない。
export function openTrace(L, { ref, callId, at }) {
  const child = !!ref && ref.state === 'live' && ref.owner !== 'audit'
  return {
    link: ref === null ? 'unreadable' : child ? 'child' : 'standalone',
    hand: child ? { owner: ref.owner, run_id: ref.run_id, attempt: ref.attempt_id } : null,
    attempt: child ? childAttempt(ref.attempt_id, callId) : callId,
    opened_at: new Date(at).toISOString(),
    phase: L.phase,
    stage: L.stage ?? null,
    versions: { goal: L.goal.version, frame: L.stage_hand ? L.stage_hand.frame : null, target: targetDigest(L) },
    tally: {},
    redrives: 0,
  }
}
// 担当ごとの回数。open は提出で閉じていない claim があるか、unmatched はその間に取り直された回数（trace の出力には出さない）。
const tallyOf = (P, wave, worker, task) => {
  const byWorker = (P.trace.tally[`${wave}:${worker}`] ||= {})
  return (byWorker[task] ||= { claims: 0, accepted: 0, rejected: 0, unmatched: 0, open: false })
}
export const traceClaim = (P, wave, worker, tasks) => {
  for (const id of tasks) {
    const t = tallyOf(P, wave, worker, id)
    if (t.open) t.unmatched += 1
    t.claims += 1
    t.open = true
  }
}
export const traceSubmit = (P, worker, task, ok) => {
  const t = tallyOf(P, P.wave_id, worker, task)
  t[ok ? 'accepted' : 'rejected'] += 1
  t.open = false
}
// 返り値を失って流し直した Workflow が前の波を claim した。前の実行の消費は結果に無い。
export const traceRedrive = (P) => { P.trace.redrives += 1 }

const waveRows = (P) => P.launched.map(({ id, step, workers, bundles }) => ({
  id, step, bundles: bundles || null, workers: workers.map(({ id: w, role, model, effort, stage }) => ({ id: w, role, model, effort, stage })),
}))
const kindCounts = (events) => Object.fromEntries([...events.reduce((m, e) => m.set(e.kind, (m.get(e.kind) || 0) + 1), new Map())].sort(byFirst))
const recordOf = (L, P, closedAt) => ({
  call_id: P.call_id, ...P.trace, closed_at: closedAt, rows_total: P.rows_total || 0, waves: waveRows(P), events: kindCounts(L.events.slice(P.events_at || 0)),
})
// ingest の締めの後（recordCall と closeWave の後）に呼ぶ。
export function closeTrace(L, P, at) {
  L.traces.push(recordOf(L, P, new Date(at).toISOString()))
}

const taskRef = (step, id) => sha(canon([step, id])).slice(0, 16)
const taskState = (t, outcome) => (t.accepted ? 'accepted' : t.rejected ? 'rejected' : outcome === 'open' ? 'open' : t.claims ? 'unsubmitted' : outcome === 'lost' ? 'lost' : 'not_claimed')
const RETRY_REASONS = Object.freeze(['rejected', 'unsubmitted', 'not_claimed', 'lost'])

// 呼び出しの記録の書き出し（audit-cli.mjs trace）。閉じた呼び出しと、開いたまま（中断か実行中）の呼び出しを同じ形で返す。
export function traceOf(L) {
  const records = [...L.traces.map((r) => ({ r, open: false })), ...(L.pending ? [{ r: recordOf(L, L.pending, null), open: true }] : [])]
  const calls = new Map(L.calls.map((c) => [c.call_id, c]))
  const reported = new Map(L.agents.map((a) => [`${a.call_id}|${a.wave}|${a.label}`, a.ok]))
  const last = new Map() // 同じ手・phase・段・担当の直前の起動と、その担当の終わり
  const out = records.map(({ r, open }) => {
    const handKey = r.hand ? `${r.hand.run_id}|${r.hand.attempt}` : '-'
    const launches = r.waves.flatMap((w) => w.workers.map((x) => {
      const label = `${x.role}-${x.id}`
      const ok = reported.get(`${r.call_id}|${w.id}|${label}`)
      const outcome = open ? 'open' : ok === undefined ? 'unreported' : ok ? 'returned' : 'lost'
      const id = `${r.call_id}:${w.id}:${label}`
      const tally = r.tally[`${w.id}:${x.id}`] || {}
      const assigned = w.step === 'file' ? C.arr(w.bundles && w.bundles[x.id]) : [w.step]
      const tasks = [...new Set([...assigned, ...Object.keys(tally)])].map((task) => {
        const t = tally[task] || { claims: 0, accepted: 0, rejected: 0 }
        const state = taskState(t, outcome)
        const key = `${handKey}|${r.phase}|${w.step}|${task}`
        const prev = last.get(key)
        last.set(key, { id, state })
        return { task: taskRef(w.step, task), state, claims: t.claims, accepted: t.accepted, rejected: t.rejected, retry: prev && RETRY_REASONS.includes(prev.state) ? { of: prev.id, reason: prev.state } : null }
      })
      return { id, wave: w.id, step: w.step, worker: x.id, label, role: x.role, model: x.model, effort: x.effort, stage: x.stage, outcome, tasks, usage: null }
    }))
    const c = calls.get(r.call_id)
    const tokens = !open && c && typeof c.tokens === 'number' ? c.tokens : null
    // 提出で閉じる前の取り直しは、流し直した前の実行（消費は結果に無い）か同じ実行の中の取り直しで、区別できないので欠けのある側に分ける。
    const unmatched = !open && Object.values(r.tally).some((byTask) => Object.values(byTask).some((t) => t.unmatched > 0))
    const unknown = [...(open ? ['open'] : tokens === null ? ['not_reported'] : []), ...(r.redrives ? ['earlier_execution'] : []), ...(unmatched ? ['unmatched_claims'] : [])]
    const count = (o) => launches.filter((x) => x.outcome === o).length
    return {
      call_id: r.call_id, attempt: r.attempt, link: r.link, hand: r.hand, state: open ? 'open' : 'closed', phase: r.phase, stage: r.stage, versions: r.versions,
      opened_at: r.opened_at, closed_at: r.closed_at, steps: r.waves.map((w) => w.step),
      agents: { estimated: r.waves.length ? r.waves[0].workers.length : 0, planned: r.rows_total, launched: launches.length, returned: count('returned'), lost: count('lost') },
      redrives: r.redrives, events: r.events, launches,
      usage: { scope: 'call', covers: 'ingested_execution', tokens, source: tokens === null ? null : 'budget_spent', unknown },
    }
  })
  const known = out.filter((c) => c.usage.tokens !== null)
  return {
    schema: 1,
    usage_scope: 'call',
    calls: out,
    totals: {
      calls: out.length,
      launches: out.reduce((n, c) => n + c.launches.length, 0),
      tokens_known: known.reduce((n, c) => n + c.usage.tokens, 0),
      calls_with_tokens: known.map((c) => c.call_id),
      calls_without_tokens: out.filter((c) => c.usage.tokens === null).map((c) => c.call_id),
      calls_partial: out.filter((c) => c.usage.tokens !== null && c.usage.unknown.length).map((c) => c.call_id),
    },
  }
}

// 台帳の固有の欄の照合。
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
const isStrs = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string')
// 単位の読みが依る入力の形（readStale が読む欄）。id だけの context の読みは依る入力を照らせないので拒む。
const readProblems = (where, r) => (r === null || r === undefined ? [] : [
  ...(!isObj(r) ? [`${where}: read が object でない`] : []),
  ...(isObj(r) && !['lens_version', 'frame_version'].every((k) => typeof r[k] === 'string') ? [`${where}: read に lens_version・frame_version が無い`] : []),
  ...(isObj(r) && !(Array.isArray(r.context) && r.context.every((c) => isStrs(c) && c.length === 2)) ? [`${where}: read.context が [id, hash] の配列でない`] : []),
  ...(isObj(r) && !isStrs(r.hints) ? [`${where}: read.hints が文字列の配列でない`] : []),
])
export function ledgerProblems(L) {
  const p = []
  if (typeof L.repo !== 'string') p.push('repo が文字列でない')
  for (const k of ['targets', 'contexts', 'lenses', 'user_lenses', 'facts', 'answers', 'questions', 'phase_records', 'traces']) {
    if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  }
  if (!isObj(L.goal) || typeof L.goal.version !== 'string' || !Array.isArray(L.goal.items)) p.push('goal が { version, items, ... } でない')
  if (!isObj(L.assets)) p.push('assets が object でない')
  else for (const [id, a] of Object.entries(L.assets)) p.push(...readProblems(`assets.${id}`, isObj(a) ? a.read : undefined))
  if (!isObj(L.frames)) p.push('frames が object でない')
  else {
    for (const [k, f] of Object.entries(L.frames)) {
      if (!isObj(f) || !isObj(f.run)) { p.push(`frames.${k} に run が無い`); continue }
      for (const [id, u] of Object.entries(isObj(f.run.units) ? f.run.units : {})) p.push(...readProblems(`frames.${k}.units.${id}`, isObj(u) ? u.read : undefined))
    }
  }
  if (!isObj(L.probe) || !Array.isArray(L.probe.imported)) p.push('probe が { imported, ... } でない')
  if (!isObj(L.phase_start) || !Number.isInteger(L.phase_start.cycle)) p.push('phase_start が不正')
  if (L.pending && !isObj(L.pending.trace)) p.push('開いた呼び出しに trace が無い')
  if (!isObj(L.config) || !Number.isInteger(L.config.max_cycles) || !Number.isInteger(L.config.max_agents_total)) p.push('config が不正')
  if (!isObj(L.roles) || !['planner', 'unit_verifier', 'full_reviewer', 'file_reader'].every((r) => isObj(L.roles[r]))) p.push('roles に 4 役が揃っていない')
  if (L.lens_rules === undefined) p.push('lens_rules が無い')
  else p.push(...lensRulesProblems(L.lens_rules).map((x) => `lens_rules: ${x}`))
  if (L.layer_files !== undefined && L.layer_files !== null) p.push(...layerFilesProblems(L.layer_files).map((x) => `layer_files: ${x}`))
  return p
}
