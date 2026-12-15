// test の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, attemptsAdvice, adviceOf, canon, contentHash, lineOf, reworkLimitAdvice, packUnitsTo, specIds, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('test-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, isStr, arr, canon, norm, WRITE_SCHEMA, PLAN_SCHEMA, shapeProblems }`)()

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

// テストの設計がまだ無い台帳の design_version（TEST_STATUS の design_version は空にできない）。どの設計の版とも等しくならない。
export const NO_TEST_DESIGN = 'none'

// spec は段の流れ（--spec）の仕様の repo からの相対 path。spec があれば単位は TEST_DESIGN から、無ければ DESIGN から作る。
export function newLedger({ design = null, testDesign = null, spec = null, repo, roles, config = {} }) {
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
    spec,
    // 段の流れ: step は plan（テストの設計）か write（テストの執筆）、planned は今の plan で TEST_DESIGN を書いたか。
    step: spec ? 'plan' : null,
    planned: false,
    plan_tries: 0,
    design_version: NO_TEST_DESIGN,
    arch_file: null,
    units: {},
    all_owned: [], // repo 相対パスの全所有ファイル（outsideChanges の監視対象）
    env_tries: {}, // unit_id -> 環境失敗による試行加算
    human: [],
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
  if (!spec) syncDesign(L, design)
  else if (testDesign) syncTestDesign(L, testDesign)
  return L
}

// 前の単位の進みを引き継ぐ。design_hash が変わった単位は tests_for !== design_hash になり、書き直しの対象に戻る。
const carried = (prev, design_hash) => ({
  design_hash,
  tests_for: prev ? prev.tests_for : null,
  tests_hash: prev ? { ...prev.tests_hash } : {},
  rounds: prev ? prev.rounds : 0,
  tries: prev && prev.design_hash === design_hash ? prev.tries : 0,
  causes: prev ? [...arr(prev.causes)] : [],
})
function replaceUnits(L, next, owned) {
  L.units = next
  L.all_owned = [...owned].sort()
}

// TEST_DESIGN の契約を台帳へ同期する（段の流れ）。単位はファイルで、design_hash はファイルの項の指紋。
// pins・repros・covers を role と criteria から作り、固定と再現の手引きと goal の基準の引き方を mode の流れと同じにする。
export function syncTestDesign(L, td) {
  L.design_version = td.version
  const owned = new Set()
  const next = {}
  for (const f of arr(td.files)) {
    owned.add(assertRepoRelative(L.repo, f.path))
    next[f.id] = {
      id: f.id,
      title: f.id,
      responsibility: `テストのファイル ${f.path}（${f.role}）`,
      paths: [],
      tests: [f.path],
      pins: f.role === 'pin' ? [f.path] : [],
      repros: f.role === 'repro' ? [f.path] : [],
      test_uses: [],
      depends_on: [],
      covers: [...arr(f.criteria)],
      role: f.role,
      criteria: [...arr(f.criteria)],
      cases: arr(f.cases).map((c) => ({ ...c, covers: [...arr(c.covers)] })),
      file: null,
      ...carried(L.units[f.id], contentHash(Buffer.from(canon(f)))),
    }
  }
  replaceUnits(L, next, owned)
}

// 最新の DESIGN 契約を台帳へ同期する。design_hash が変わった単位は tests_for !== design_hash となり自動で再テスト対象になる。
export function syncDesign(L, design) {
  L.design_version = design.version
  L.arch_file = design.arch_file
  const allOwned = new Set()
  const next = {}
  for (const u of arr(design.units)) {
    for (const p of [...arr(u.paths), ...arr(u.tests), ...arr(u.test_uses)]) {
      allOwned.add(assertRepoRelative(L.repo, p))
    }
    if (u.kind !== 'code') continue
    next[u.id] = {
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
      ...carried(L.units[u.id], u.design_hash),
    }
  }
  replaceUnits(L, next, allOwned)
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

const isRel = (p) => C.isStr(p) && !p.startsWith('/') && !p.includes('\\') && !p.split('/').some((x) => x === '..' || x === '.' || x === '')

// テストの設計の担当の結果を、TEST_DESIGN の契約にする（段の流れ）。形と TEST_DESIGN の契約が拒む所だけを照らし、
// 仕様の ID の受け持ち・基準の role・path の重なりは check の cases が指摘にする（記録の元になる契約は書ける必要がある）。
// 返り値: { problems } か { testDesign }。
export function planContract(rep, { goal, spec }) {
  const sp = C.shapeProblems(rep, C.PLAN_SCHEMA)
  if (sp.length) return { problems: sp }
  const p = []
  const criteria = new Set(arr(goal && goal.criteria).map((c) => c.id))
  const ids = new Set()
  if (!rep.files.length) p.push('files が 0 件')
  for (const f of rep.files) {
    if (!/^TF\d+$/.test(f.id)) p.push(`ファイルの id が TF<数> でない: ${f.id}`)
    else if (ids.has(f.id)) p.push(`ファイルの id の重複: ${f.id}`)
    ids.add(f.id)
    if (!isRel(f.path)) p.push(`${f.id}: repo からの相対 path でない: ${f.path}`)
    for (const c of f.criteria) if (!criteria.has(c)) p.push(`${f.id}: goal の基準に無い id: ${c}`)
    const cids = new Set()
    for (const c of f.cases) {
      if (!new RegExp(`^${f.id}C\\d+$`).test(c.id)) p.push(`${f.id}: ケースの id が ${f.id}C<数> でない: ${c.id}`)
      else if (cids.has(c.id)) p.push(`${f.id}: ケースの id の重複: ${c.id}`)
      cids.add(c.id)
      if (!C.isStr(c.condition) || !C.isStr(c.expect)) p.push(`${c.id}: condition か expect が空`)
      for (const id of c.covers) if (specIds(id).join() !== id) p.push(`${c.id}: covers が仕様の ID（SP-<英大文字>-<数>）の形でない: ${id}`)
    }
  }
  if (p.length) return { problems: p }
  const files = rep.files.map((f) => ({ id: f.id, path: f.path, role: f.role, criteria: [...f.criteria], cases: f.cases.map((c) => ({ id: c.id, covers: [...c.covers], condition: c.condition, expect: c.expect })) }))
  return { testDesign: { schema: 1, version: contentHash(Buffer.from(canon({ files, spec }))), goal_version: goal.version, spec, files } }
}

// ---------------- 機械検査（docs/design/loom-p2-stage-driver.md「機械検査の指摘」） ----------------
// 指摘は全て層 test・重さ block（その検査を持つ生成物の層）。path は指摘の在りかの表記か null。
const finding = (claim, where = null) => ({ layer: 'test', severity: 'block', claim, path: where, quote: '' })
const TD_REF = 'contract:TEST_DESIGN'

// cases（手 2）: 仕様の ID とケースの covers、goal の repro・invariant の基準と role のファイル、path の重なり。
export function casesFindings(td, { specText, goal }) {
  const out = []
  const ids = specIds(specText)
  const files = arr(td && td.files)
  const covered = new Set(files.flatMap((f) => arr(f.cases).flatMap((c) => arr(c.covers))))
  for (const id of ids) if (!covered.has(id)) out.push(finding(`仕様の ${id} がどのケースの covers にも無い`, TD_REF))
  const known = new Set(ids)
  for (const id of covered) if (!known.has(id)) out.push(finding(`ケースの covers の ${id} が仕様に無い`, TD_REF))
  for (const c of arr(goal && goal.criteria)) {
    const role = ROLE_OF_KIND[c.kind]
    if (role && !files.some((f) => f.role === role && arr(f.criteria).includes(c.id))) out.push(finding(`goal の基準 ${c.id}（${c.kind}）を criteria に持つ role ${role} のファイルが無い`, TD_REF))
  }
  const seen = new Map()
  for (const f of files) seen.set(f.path, [...(seen.get(f.path) || []), f.id])
  for (const [p, fs] of seen) if (fs.length > 1) out.push(finding(`path ${p} を ${fs.join('・')} が重ねて持つ`, TD_REF))
  return out
}
// 基準の種類と、それを固定するファイルの role。
const ROLE_OF_KIND = Object.freeze({ invariant: 'pin', repro: 'repro' })

// ids（手 4）: TEST_DESIGN のファイルが TEST_STATUS に指紋を持ち、中身にそのファイルのケースの SP の ID があるか。
// readText は repo からの相対 path の中身か null を返す。指紋の値は照らさない（書いた後の変化は verify と loom の呼び直しが見る）。
export function idsFindings(td, { testStatus, readText }) {
  const out = []
  const hashed = new Set(arr(testStatus && testStatus.units).flatMap((u) => arr(u.tests_hash)).filter((h) => C.isStr(h.hash)).map((h) => h.path))
  for (const f of arr(td && td.files)) {
    if (!hashed.has(f.path)) { out.push(finding(`${f.id} のファイル ${f.path} が TEST_STATUS に指紋を持たない`, f.path)); continue }
    const want = [...new Set(arr(f.cases).flatMap((c) => arr(c.covers)))]
    const have = new Set(specIds(readText(f.path) ?? ''))
    const missing = want.filter((id) => !have.has(id))
    if (missing.length) out.push(finding(`${f.id} のファイル ${f.path} の中身に、ケースの SP の ID ${missing.join('・')} が無い`, f.path))
  }
  return out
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

export const planOpen = (L) => L.step === 'plan' && !L.planned
export function questionsOf(L) {
  const qs = openHuman(L).map((h) => ({ id: h.id, text: `${h.text}（${h.reason}）`, ...adviceOf(h) }))
  if (planOpen(L) && (L.plan_tries || 0) >= MAX_ATTEMPTS) {
    qs.push({ id: PLAN_ATTEMPTS, text: 'テストの設計が試行上限に達した。answer で補足して再開する', ...attemptsAdvice('仕様か基準', 'out/test/status.json') })
  }
  if (L.step === 'plan') return qs
  for (const u of testsTodo(L)) {
    if ((u.tries || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${u.id}`, text: `単位 ${u.id} のテスト執筆が試行上限に達した。answer で補足して再開する`, ...attemptsAdvice('設計のケースか受け持ち', 'out/test/status.json') })
    }
  }
  return qs
}

export const PLAN_ATTEMPTS = 'attempts:plan'

export function decide(L) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const qs = questionsOf(L)
  if (qs.length) return { stop: 'needs_input', reasons: ['テスト執筆の試行上限またはやり直し上限への判断が要る'], questions: qs }

  if (L.step === 'plan') return L.planned ? { stop: 'complete', reasons: ['テストの設計を書いた'] } : { step: 'plan' }
  if (testsTodo(L).length) return { step: 'tests' }
  return { stop: 'complete', reasons: ['全 code 単位のテスト執筆が完了した'] }
}

export function statusOf(L) {
  const us = unitList(L)
  const unseen = L.step === 'plan'
    ? (planOpen(L) ? [{ what: 'plan', why: 'テストの設計が未完了' }] : [])
    : testsTodo(L).map((u) => ({ what: u.id, why: 'テスト執筆が未完了' }))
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
    ...(L.loom_call ? { loom_call: L.loom_call } : {}),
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
  if (L.spec && !(isObj(L.roles) && isObj(L.roles.test_designer))) p.push('段の流れの台帳の roles に test_designer が無い')
  return p
}
