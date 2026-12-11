// test の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, advice, adviceOf, lineOf, noAdvice, packUnitsTo, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('test-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, isStr, arr, canon, norm, WRITE_SCHEMA, shapeProblems }`)()

export { MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf, packUnitsTo }

export const MAX_FAIL_STREAK = 2
export const DEFAULT_CONFIG = { max_agents_total: 200, max_unit_rounds: 2 }

export const arr = (a) => (Array.isArray(a) ? a : [])
export const unitList = (L) => Object.values(L.units || {}).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }))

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

export function newLedger({ design, repo, roles, config = {} }) {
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
    units: {},
    all_owned: [], // repo 相対パスの全所有ファイル（outsideChanges の監視対象）
    env_tries: {}, // unit_id -> 環境失敗による試行加算
    human: [],
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
  syncDesign(L, design)
  return L
}

// 最新の DESIGN 契約を台帳へ同期する。design_hash が変わった単位は tests_for !== design_hash となり自動で再テスト対象になる。
export function syncDesign(L, design) {
  L.design_version = design.version
  L.arch_file = design.arch_file
  const allOwned = new Set()
  const nextCodeIds = new Set()
  for (const u of arr(design.units)) {
    for (const p of [...arr(u.paths), ...arr(u.tests), ...arr(u.test_uses)]) {
      allOwned.add(assertRepoRelative(L.repo, p))
    }
    if (u.kind !== 'code') continue
    nextCodeIds.add(u.id)
    const prev = L.units[u.id]
    L.units[u.id] = {
      id: u.id,
      title: u.title,
      responsibility: u.responsibility,
      paths: [...arr(u.paths)],
      tests: [...arr(u.tests)],
      pins: [...arr(u.pins)],
      repros: [...arr(u.repros)],
      test_uses: [...arr(u.test_uses)],
      depends_on: [...arr(u.depends_on)],
      covers: [...arr(u.covers)],
      file: u.file,
      design_hash: u.design_hash,
      tests_for: prev ? prev.tests_for : null,
      tests_hash: prev ? { ...prev.tests_hash } : {},
      rounds: prev ? prev.rounds : 0,
      tries: prev && prev.design_hash === u.design_hash ? prev.tries : 0,
      causes: prev ? [...arr(prev.causes)] : [],
    }
  }
  for (const id of Object.keys(L.units)) {
    if (!nextCodeIds.has(id)) delete L.units[id]
  }
  L.all_owned = [...allOwned].sort()
}

export const testsTodo = (L) => unitList(L).filter((u) => u.design_hash && u.tests_for !== u.design_hash)

export function submitWrite(L, unitId, rep, { after, outside }) {
  const u = L.units[unitId]
  if (!u) return [`存在しない単位: ${unitId}`]
  const sp = C.shapeProblems(rep, C.WRITE_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.unit_id !== u.id) p.push(`unit_id が違う: ${rep.unit_id}`)
  for (const f of arr(rep.written)) if (!u.tests.includes(f)) p.push(`受け持ち（tests）外の path を written に挙げた: ${f}`)
  for (const f of u.tests) if (after[f] == null) p.push(`受け持ちのテストファイルが存在しない: ${f}`)
  if (arr(outside).length) p.push(`受け持ち外のファイルを変更した: ${outside.join(', ')}`)
  if (p.length) return p

  u.tests_for = u.design_hash
  u.tests_hash = Object.fromEntries(u.tests.map((f) => [f, after[f]]))
  u.tries = 0
  if (L.env_tries) delete L.env_tries[u.id]
  for (const item of arr(rep.unresolved)) {
    if (C.isStr(item)) addEvent(L, { stage: 'tests', kind: 'unresolved', text: item, unit: u.id })
  }
  return []
}

export function applyRework(L, { units = [], causes = {} } = {}) {
  const touched = []
  for (const id of [...new Set(arr(units))]) {
    const u = L.units[id]
    if (!u) continue
    u.tests_for = null
    u.tests_hash = {}
    u.tries = 0
    u.rounds = (u.rounds || 0) + 1
    const raw = causes[id]
    const cs = typeof raw === 'string' && raw.trim()
      ? [raw.trim()]
      : arr(raw).filter((x) => typeof x === 'string' && x.trim())
    u.causes = cs.length ? cs : ['差し戻しによるテスト書き直し']
    touched.push(id)
    if (u.rounds > L.config.max_unit_rounds) {
      const hid = `rounds:${id}#${L.cycle}`
      if (!L.human.some((h) => h.id === hid)) {
        L.human.push({ id: hid, reason: `単位 ${id} のテストやり直しが上限（${L.config.max_unit_rounds} 回）を超えた`, text: u.causes.join(' / '), ...noAdvice('差し戻しを続ける費用と、直らず残る欠陥の重さの比べは利用者の判断', 'out/test/status.json の events と問いの文（差し戻しの原因）') })
      }
    }
  }
  L.cycle += 1
  L.stopped = null
  return { touched }
}

export const openHuman = (L) => {
  const answered = new Set(arr(L.answers).map((a) => a.target))
  return arr(L.human).filter((h) => !answered.has(h.id))
}

export function questionsOf(L) {
  const qs = openHuman(L).map((h) => ({ id: h.id, text: `${h.text}（${h.reason}）`, ...adviceOf(h) }))
  for (const u of testsTodo(L)) {
    if ((u.tries || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${u.id}`, text: `単位 ${u.id} のテスト執筆が試行上限に達した。answer で補足して再開する`, ...advice('落ちた理由（出来事の rejected_output）を確かめ、設計のケースか受け持ちを直してから answer で補足して試行を戻す', 'out/test/status.json の events（rejected_output）', '直さずに試行を戻すと、同じ理由で落ちて起動数だけ増える') })
    }
  }
  return qs
}

export function decide(L) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const qs = questionsOf(L)
  if (qs.length) return { stop: 'needs_input', reasons: ['テスト執筆の試行上限またはやり直し上限への判断が要る'], questions: qs }

  if (testsTodo(L).length) return { step: 'tests' }
  return { stop: 'complete', reasons: ['全 code 単位のテスト執筆が完了した'] }
}

export function statusOf(L) {
  const us = unitList(L)
  const unseen = testsTodo(L).map((u) => ({ what: u.id, why: 'テスト執筆が未完了' }))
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
    units: us.map((u) => ({
      id: u.id,
      design_hash: u.design_hash,
      tests_for: u.tests_for,
      tests_hash: Object.entries(u.tests_hash || {}).sort(([a], [b]) => a.localeCompare(b)).map(([p, hash]) => ({ path: p, hash })),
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
  if (!isObj(L.roles) || !isObj(L.roles.test_writer)) p.push('roles に test_writer が無い')
  return p
}
