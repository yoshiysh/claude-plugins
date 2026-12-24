// test の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, TEST_DESIGN_SOURCES, UNIT_MAX_BYTES, addEvent, attemptsAdvice, adviceOf, contentHash, isRel, lineOf, reworkLimitAdvice, packUnitsTo, unitFileProblems, workflowSource,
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

// ---------------- テストの設計の契約（references/design.md「テストの設計の契約」） ----------------
const str = { type: 'string' }
const strs = { type: 'array', items: str }
const TEST_DESIGN_INPUT = {
  type: 'object',
  properties: {
    units: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: str, title: str, responsibility: str, tests: strs, test_uses: strs, pins: strs, repros: strs, covers: strs, doc: str },
        required: ['id', 'title', 'responsibility', 'tests', 'test_uses', 'pins', 'repros', 'covers', 'doc'],
      },
    },
  },
  required: ['units'],
}
// 提出されたテストの設計の問題の列。実装の設計と共通の規則は ledger の unitFileProblems が持ち、ここはテストの設計だけの規則。
export function testDesignProblems(input, { coverIds, invariants, repros, inRepo, isDir }) {
  const sp = C.shapeProblems(input, TEST_DESIGN_INPUT, 'テストの設計')
  if (sp.length) return sp
  const units = input.units
  const p = [...(units.length ? [] : ['単位が 0 件']), ...unitFileProblems(units, { coverIds, invariants, repros })]
  const owned = new Set(units.flatMap((u) => u.tests))
  for (const u of units) {
    for (const k of ['title', 'responsibility', 'doc']) if (!C.isStr(u[k])) p.push(`${u.id}: ${k} が空`)
    if (!u.tests.length) p.push(`${u.id}: tests が空`)
    for (const f of u.tests) if (isDir(f)) p.push(`${u.id}: repo 上に既にディレクトリがある: ${f}`)
    for (const f of u.test_uses) {
      if (!isRel(f)) p.push(`${u.id}: repo からの相対 path でない: ${f}`)
      else if (!owned.has(f) && !inRepo(f)) p.push(`${u.id}: test_uses の ${f} がどの単位の tests にも repo にも無い`)
    }
  }
  return p
}
const hashOf = (v) => contentHash(Buffer.from(C.canon(v)))
// 照合を通った設計から契約を組む。files は単位の文書の添付（{ name, hash }）で units と同じ順。prev は前の版の契約か null。
export function testDesignContract(input, { goalVersion, files, prev }) {
  const units = input.units.map((u, i) => {
    const fields = { id: u.id, title: u.title, responsibility: u.responsibility, tests: u.tests, pins: u.pins, repros: u.repros, test_uses: u.test_uses, covers: u.covers }
    return { ...fields, design_hash: hashOf({ ...fields, doc: files[i].hash }), file: files[i].name }
  })
  return {
    schema: 1,
    goal_version: goalVersion,
    version: hashOf({ goal_version: goalVersion, units: units.map((u) => [u.id, u.design_hash]) }),
    files,
    past_tests: [...new Set([...(prev ? prev.past_tests : []), ...units.flatMap((u) => u.tests)])].sort(),
    units,
  }
}

export function newLedger({ design, designFrom, repo, roles, config = {} }) {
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
    // 読む設計の出どころ。init で固定し、途中で切り替えない（切り替えると単位が入れ替わり、書いたテストが台帳から消える）。
    design_from: designFrom,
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
        L.human.push({ id: hid, reason: `単位 ${id} のテストやり直しが上限（${L.config.max_unit_rounds} 回）を超えた`, text: u.causes.join(' / '), ...reworkLimitAdvice('out/test/status.json') })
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
      qs.push({ id: `attempts:${u.id}`, text: `単位 ${u.id} のテスト執筆が試行上限に達した。answer で補足して再開する`, ...attemptsAdvice('設計のケースか受け持ち', 'out/test/status.json') })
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
    design_from: L.design_from,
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
  if (!TEST_DESIGN_SOURCES.includes(L.design_from)) p.push(`design_from が ${TEST_DESIGN_SOURCES.join('・')} のどれでもない: ${L.design_from}`)
  if (!C.isStr(L.design_version)) p.push('design_version が空')
  if (!isObj(L.units)) p.push('units が object でない')
  for (const k of ['all_owned', 'human', 'answers']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.roles) || !isObj(L.roles.test_writer)) p.push('roles に test_writer が無い')
  return p
}

// ---------------- テストの設計（loom-playbook「テストの設計と実装を別々に検証する」の 1。変わるもの 17） ----------------
// 仕様の ID → 分け方（境界・組み合わせ）→ ケースの ID と期待値の対応。形の正本は references/design.md「テストの設計」。
export const TEST_DESIGN_SCHEMA = 'loom.test_design/1'
// 仕様の ID の宣言行。形は loom の design-evidence.mjs の SPEC_ID と、design の specIdsOf と同じ（INV-1 で兄弟を読めないための写し）。
const SPEC_ID = '[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\\d+'
// 記号の無い行頭は、印（[状態遷移] 等）が続くときだけ宣言とする（本文の行頭の「PR-AUTH-001 を実現する」を宣言と読まない）。コードフェンスの中は読まない。
const SPEC_ID_RE = new RegExp(`^\\s*(?:(?:[-*]|#{1,6})\\s+(${SPEC_ID})(?=[\\s:：\\[]|$)|(${SPEC_ID})\\s*\\[)`)
const CASE_ID_RE = /^TC-[1-9]\d*$/
export function specIdsOf(files, read = (f) => readFileSync(f, 'utf8')) {
  const out = []
  for (const f of files) {
    let fence = false
    read(f).split('\n').forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return }
      const m = fence ? null : SPEC_ID_RE.exec(line)
      const id = m && (m[1] || m[2])
      if (id && !out.some((x) => x.id === id)) out.push({ id, path: f, line: i + 1, quote: line.trim() })
    })
  }
  return out
}

// テストの設計の形と仕様との対応の問題。1 つの欠けで止めず、全てを返す（改訂が全ての欠けを 1 度に扱えるように）。
// 返り値は { claim, path, quote } の配列。path は仕様の行に帰せる問題だけ仕様の path、ほかは設計のファイル（designPath）。
export function caseDesignProblems(td, specIds, designPath = null) {
  const p = []
  const at = (claim, s = null) => p.push({ claim, path: s ? s.path : designPath, quote: s ? s.quote : '' })
  if (!td || typeof td !== 'object' || Array.isArray(td)) { at('テストの設計が object でない'); return p }
  if (td.schema !== TEST_DESIGN_SCHEMA) at(`schema が ${TEST_DESIGN_SCHEMA} でない: ${JSON.stringify(td.schema)}`)
  if (!Array.isArray(td.partitions)) at('partitions が配列でない')
  if (!Array.isArray(td.cases)) at('cases が配列でない')
  const known = new Map(specIds.map((s) => [s.id, s]))
  const parts = new Map()
  arr(td.partitions).forEach((pt, i) => {
    const name = pt && pt.name
    if (!C.isStr(name)) { at(`partitions[${i}]: name が空`); return }
    if (parts.has(name)) at(`partitions の name が重複: ${name}`)
    if (!known.has(pt.spec_id)) at(`partitions の ${name}: spec_id ${JSON.stringify(pt.spec_id)} が仕様に無い`)
    const vs = Array.isArray(pt.values) ? pt.values : null
    if (!vs || vs.length < 2 || vs.some((v) => !C.isStr(v))) at(`partitions の ${name}: values が 2 件未満か空の値を含む`)
    parts.set(name, { spec_id: pt.spec_id, values: new Set(arr(vs)) })
  })
  const ids = new Set()
  const covered = new Set()
  arr(td.cases).forEach((c, i) => {
    const cid = c && C.isStr(c.id) ? c.id : `cases[${i}]`
    if (!c || !CASE_ID_RE.test(String(c.id))) at(`${cid}: id が TC-<数> でない`)
    else if (ids.has(c.id)) at(`ケースの id が重複: ${c.id}`)
    else ids.add(c.id)
    if (!C.isStr(c && c.condition) || !C.isStr(c && c.expect)) at(`${cid}: condition か expect が空`)
    const sids = arr(c && c.spec_ids)
    if (!sids.length) at(`${cid}: spec_ids が空（どの仕様の ID を確かめるかが無い）`)
    for (const s of sids) if (!known.has(s)) at(`${cid}: spec_ids の ${s} が仕様に無い`)
    if (!Array.isArray(c && c.covers)) at(`${cid}: covers が配列でない`)
    for (const cv of arr(c && c.covers)) {
      const k = String(cv).indexOf('=')
      const pt = k < 0 ? null : parts.get(String(cv).slice(0, k))
      if (!pt || !pt.values.has(String(cv).slice(k + 1))) at(`${cid}: covers の ${cv} が partitions に無い`)
      else {
        covered.add(cv)
        if (!sids.includes(pt.spec_id)) at(`${cid}: covers の ${cv} の分け方は ${pt.spec_id} のものだが、spec_ids に ${pt.spec_id} が無い`)
      }
    }
  })
  for (const [name, pt] of parts) for (const v of pt.values) if (!covered.has(`${name}=${v}`)) at(`分け方の値 ${name}=${v} をどのケースも覆わない`)
  for (const s of specIds) if (!arr(td.cases).some((c) => arr(c && c.spec_ids).includes(s.id))) at(`仕様の ID ${s.id} にケースが無い`, s)
  return p
}

// 機械検査 test_design の指摘（loom の --findings-file にそのまま渡せる形。層は test）。
export const testDesignFindings = (td, specIds, designPath) =>
  caseDesignProblems(td, specIds, designPath).map((f, i) => ({ id: `F${i + 1}`, layer: 'test', severity: 'block', ...f }))

// テストの担当へ渡すケース: 単位の covers の仕様の ID を確かめるもの。
export const casesForUnit = (td, u) => arr(td && td.cases).filter((c) => arr(c && c.spec_ids).some((s) => arr(u.covers).includes(s)))
