// implement の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, UNIT_MAX_BYTES, UNCERTAINTY, addEvent, attemptsAdvice, adviceOf, lineOf, reworkLimitAdvice, packUnitsTo, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('implement-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, isStr, arr, canon, norm, WRITE_SCHEMA, shapeProblems }`)()

export { MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo }

export const MAX_FAIL_STREAK = 2
export const DEFAULT_CONFIG = { max_agents_total: 200, max_unit_rounds: 2, annotate_only: false }

export const arr = (a) => (Array.isArray(a) ? a : [])
export const unitList = (L) => Object.values(L.units || {}).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))

function testsHashEqual(a, b) {
  const ka = Object.keys(a || {})
  const kb = Object.keys(b || {})
  if (ka.length !== kb.length) return false
  return ka.every((k) => a[k] === b[k])
}

export function assertRepoRelative(repo, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new LedgerError(`repo 相対パスが空: ${String(rel)}`)
  if (path.isAbsolute(rel)) throw new LedgerError(`repo 外の絶対パスは指定できない: ${rel}`)
  const abs = path.resolve(repo, rel)
  const r = path.relative(repo, abs)
  if (!r || r === '.' || r.startsWith('..') || path.isAbsolute(r)) {
    throw new LedgerError(`repo 外を指すパスは指定できない: ${rel}`)
  }
  return rel
}

export function newLedger({ design, testStatus = null, repo, roles, config = {} }) {
  const L = {
    version: 1,
    rev: 0,
    cycle: 1,
    pending: null,
    calls: [],
    agents: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    repo,
    design_version: design.version,
    arch_file: design.arch_file,
    boundaries: design.boundaries,
    boundary_test: null,
    units: {},
    all_owned: [],
    env_tries: {},
    human: [],
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
  syncContracts(L, design, testStatus)
  return L
}

// DESIGN 契約と TEST_STATUS 契約を台帳へ同期する。
export function syncContracts(L, design, testStatus = null) {
  L.design_version = design.version
  L.arch_file = design.arch_file
  L.boundaries = design.boundaries
  const testMap = new Map(arr(testStatus && testStatus.units).map((t) => [t.id, t]))
  const allOwned = new Set()
  const nextIds = new Set()
  for (const u of arr(design.units)) {
    nextIds.add(u.id)
    for (const p of [...arr(u.paths), ...arr(u.tests), ...arr(u.test_uses)]) {
      allOwned.add(assertRepoRelative(L.repo, p))
    }
    const prev = L.units[u.id]
    const ts = testMap.get(u.id)
    const testsHash = ts ? Object.fromEntries(arr(ts.tests_hash).map((x) => [x.path, x.hash])) : {}
    // code 単位でテストが書き直された（tests_hash が変わった）場合、同じ design_hash でも再実装対象に戻す。
    const testsChanged = !!(prev && u.kind === 'code' && prev.impl_for === u.design_hash && !testsHashEqual(prev.impl_tests || {}, testsHash))
    // 受理済みというだけでは捨てない。受理は後の波の終わり（closeWave）に無効になることがあり、その作り直しには理由が要る。
    const remade = !!(prev && prev.impl_for === prev.design_hash && (u.design_hash !== prev.design_hash || testsChanged))
    L.units[u.id] = {
      id: u.id,
      kind: u.kind,
      title: u.title,
      responsibility: u.responsibility,
      paths: [...arr(u.paths)],
      tests: [...arr(u.tests)],
      test_uses: [...arr(u.test_uses)],
      depends_on: [...arr(u.depends_on)],
      covers: [...arr(u.covers)],
      uncertainty: u.uncertainty,
      file: u.file,
      design_hash: u.design_hash,
      tests_for: ts ? ts.tests_for : null,
      tests_hash: testsHash,
      impl_for: prev && !testsChanged ? prev.impl_for : null,
      impl_hash: prev && !testsChanged ? { ...prev.impl_hash } : {},
      impl_tests: prev && !testsChanged ? { ...(prev.impl_tests || {}) } : {},
      rounds: prev ? prev.rounds : 0,
      tries: prev && prev.design_hash === u.design_hash && !testsChanged ? prev.tries : 0,
      causes: prev && !remade ? [...arr(prev.causes)] : [],
    }
  }
  for (const id of Object.keys(L.units)) {
    if (!nextIds.has(id)) delete L.units[id]
  }
  L.all_owned = [...allOwned].sort()
}

export const missingTests = (L) => unitList(L).filter((u) => u.kind === 'code' && u.tests_for !== u.design_hash)
export const naturalId = (a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })
// 不確かさの段の重み（高いほど大きい）。契約（DESIGN_SCHEMA の enum）が閉集合を保証するので、外の値は誤りとして止める（黙って low にしない）。
const rankOf = (u) => {
  const i = UNCERTAINTY.indexOf(u && u.uncertainty)
  if (i < 0) throw new Error(`単位 ${u && u.id} の uncertainty が ${UNCERTAINTY.join('・')} のどれでもない: ${u && u.uncertainty}`)
  return UNCERTAINTY.length - 1 - i
}

// 未実装の単位の並び（#331。docs/design/loom.md「方式設計の対案と不確かな単位を先に」）。依存の順を守る範囲で、
// 不確かさの高い単位と、その前提（推移的な依存先）を先に置く。入力は未実装の単位の配列で、各単位は { id, depends_on, uncertainty }。
// 優先度 eff(u) = u と、u に推移的に依存する未実装の単位の最も高い段。準備ができた単位（依存先が未実装の中に無いか、並べ済み）から、
// eff が高い順、次に自分の段が高い順、次に id の自然順で 1 つずつ取る。入力の順は結果に影響しない。
export function implOrder(units) {
  const byId = new Map(arr(units).map((u) => [u.id, u]))
  const dependents = new Map([...byId.keys()].map((id) => [id, []]))
  for (const u of byId.values()) for (const d of arr(u.depends_on)) if (byId.has(d)) dependents.get(d).push(u.id)
  const eff = new Map()
  const visiting = new Set()
  const effOf = (id) => {
    if (eff.has(id)) return eff.get(id)
    if (visiting.has(id)) return rankOf(byId.get(id)) // 巡回は設計の拒否の対象。ここでは止めるだけ
    visiting.add(id)
    let m = rankOf(byId.get(id))
    for (const v of dependents.get(id)) m = Math.max(m, effOf(v))
    visiting.delete(id)
    eff.set(id, m)
    return m
  }
  for (const id of byId.keys()) effOf(id) // 単位が 1 つでも段を照らす（比べる回数に依らず、閉集合の外で止まる）
  const left = new Set(byId.keys())
  const out = []
  while (left.size) {
    const ready = [...left].map((id) => byId.get(id)).filter((u) => arr(u.depends_on).every((d) => !left.has(d)))
    const pool = ready.length ? ready : [...left].map((id) => byId.get(id)) // 巡回で準備ができた単位が無いときは残りを出す
    pool.sort((a, b) => effOf(b.id) - effOf(a.id) || rankOf(b) - rankOf(a) || naturalId(a, b))
    out.push(pool[0])
    left.delete(pool[0].id)
  }
  return out
}

export const implPending = (L) => implOrder(unitList(L).filter((u) => u.design_hash && u.impl_for !== u.design_hash && (u.kind === 'doc' || u.tests_for === u.design_hash)))
export const depsDone = (L, u) => arr(u && u.depends_on).every((d) => L.units[d] && L.units[d].impl_for === L.units[d].design_hash)
export const implTodo = (L) => implPending(L).filter((u) => depsDone(L, u))

export function submitWrite(L, unitId, rep, { after, testAfter, outside, boundary = [] }) {
  const u = L.units[unitId]
  if (!u) return [`存在しない単位: ${unitId}`]
  const sp = C.shapeProblems(rep, C.WRITE_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.unit_id !== u.id) p.push(`unit_id が違う: ${rep.unit_id}`)
  for (const f of arr(rep.written)) if (!u.paths.includes(f)) p.push(`受け持ち（paths）外の path を written に挙げた: ${f}`)
  for (const f of u.paths) if (after[f] == null) p.push(`受け持ちの実装ファイルが存在しない: ${f}`)
  // テストファイル変更拒否（tests_hash 照合: 波をまたいだ改変も検知）
  if (u.kind === 'code') {
    for (const f of u.tests) {
      if (testAfter[f] !== u.tests_hash[f]) p.push(`テストのファイル ${f} がテストの担当の書いた内容と違う`)
    }
  }
  if (arr(outside).length) p.push(`受け持ち外のファイルを変更した: ${outside.join(', ')}`)
  p.push(...boundary.map((x) => `設計の依存と分離に反する（実装で直す。設計の依存の誤りなら design の rework で直す）: ${x}`))
  if (p.length) return p

  u.impl_for = u.design_hash
  u.impl_hash = Object.fromEntries(u.paths.map((f) => [f, after[f]]))
  u.impl_tests = u.kind === 'code' ? { ...(u.tests_hash || {}) } : {}
  u.tries = 0
  if (L.env_tries) delete L.env_tries[u.id]
  for (const item of arr(rep.unresolved)) {
    if (C.isStr(item)) addEvent(L, { stage: 'implement', kind: 'unresolved', text: item, unit: u.id })
  }
  return []
}

export function applyRework(L, { units = [], causes = {} } = {}) {
  const touched = []
  for (const id of [...new Set(arr(units))]) {
    const u = L.units[id]
    if (!u) continue
    u.impl_for = null
    u.impl_hash = {}
    u.impl_tests = {}
    u.tries = 0
    u.rounds = (u.rounds || 0) + 1
    const raw = causes[id]
    const cs = typeof raw === 'string' && raw.trim()
      ? [raw.trim()]
      : arr(raw).filter((x) => typeof x === 'string' && x.trim())
    u.causes = cs.length ? cs : ['差し戻しによる実装やり直し']
    touched.push(id)
    if (u.rounds > L.config.max_unit_rounds) {
      const hid = `rounds:${id}#${L.cycle}`
      if (!L.human.some((h) => h.id === hid)) {
        L.human.push({ id: hid, reason: `単位 ${id} の実装やり直しが上限（${L.config.max_unit_rounds} 回）を超えた`, text: u.causes.join(' / '), ...reworkLimitAdvice('out/implement/status.json') })
      }
    }
  }
  L.cycle += 1
  L.stopped = null
  return { touched }
}

// 注釈だけを書くかを切り替え、書き終えた単位を書き直しに戻す。欠陥の差し戻しではないので rounds は増やさない。
export function setAnnotateOnly(L, value) {
  if (L.config.annotate_only === value) return
  L.config.annotate_only = value
  for (const u of unitList(L)) Object.assign(u, { impl_for: null, impl_hash: {}, impl_tests: {}, tries: 0 })
}

export const openHuman = (L) => {
  const answered = new Set(arr(L.answers).map((a) => a.target))
  return arr(L.human).filter((h) => !answered.has(h.id))
}

export function questionsOf(L) {
  const qs = openHuman(L).map((h) => ({ id: h.id, text: `${h.text}（${h.reason}）`, ...adviceOf(h) }))
  // 問いは id の自然順のまま（implOrder は着手の順で、利用者に見せる問いの順は変えない）。
  for (const u of implPending(L).sort(naturalId)) {
    if ((u.tries || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${u.id}`, text: `単位 ${u.id} の実装が試行上限に達した。answer で補足して再開する`, ...attemptsAdvice('受け持ちのファイルか設計', 'out/implement/status.json') })
    }
  }
  return qs
}

export function decide(L, { tamperedTests = [] } = {}) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const mt = missingTests(L)
  if (mt.length) return { stop: 'blocked', cause: 'test', reasons: [`テストが最新の設計指紋で揃っていない単位がある: ${mt.map((u) => u.id).join(', ')}`] }

  const tt = arr(tamperedTests)
  if (tt.length) return { stop: 'blocked', cause: 'test', reasons: [`テストファイルが TEST_STATUS の指紋と一致しない: ${tt.join(', ')}（テストを元に戻すか test で差し戻してから再開する）`] }

  const qs = questionsOf(L)
  if (qs.length) return { stop: 'needs_input', reasons: ['実装の試行上限またはやり直し上限への判断が要る'], questions: qs }

  if (implTodo(L).length) return { step: 'implement' }
  if (implPending(L).length) return { stop: 'blocked', cause: 'failure', reasons: ['依存関係が解消できず実装を進められない単位が残っている'] }
  if (L.config.annotate_only) return { stop: 'blocked', cause: 'annotate_only', reasons: ['注釈だけの実装を終えた。計画の承認を得てから config --annotate-only false で本体の実装に移る'] }
  return { stop: 'complete', reasons: ['全単位の実装が完了した'] }
}

export function statusOf(L) {
  const us = unitList(L)
  const unseen = us.filter((u) => u.impl_for !== u.design_hash).map((u) => ({ what: u.id, why: '実装が未完了' }))
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: questionsOf(L),
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
    design_version: L.design_version,
    boundary_test: L.stopped && L.stopped.stop === 'complete' ? L.boundary_test : null,
    units: us.map((u) => ({
      id: u.id,
      design_hash: u.design_hash,
      impl_for: u.impl_for,
      impl_hash: Object.entries(u.impl_hash || {}).sort(([a], [b]) => a.localeCompare(b)).map(([p, hash]) => ({ path: p, hash })),
      rounds: u.rounds || 0,
    })),
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (!C.isStr(L.repo)) p.push('repo が空')
  if (!C.isStr(L.design_version)) p.push('design_version が空')
  if (!isObj(L.units)) p.push('units が object でない')
  for (const k of ['all_owned', 'human', 'answers']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.roles) || !isObj(L.roles.implementer)) p.push('roles に implementer が無い')
  if (isObj(L.units)) for (const u of Object.values(L.units)) if (!UNCERTAINTY.includes(u && u.uncertainty)) p.push(`単位 ${u && u.id} の uncertainty が ${UNCERTAINTY.join('・')} のどれでもない（#331 より前の台帳。作り直す）`)
  return p
}
