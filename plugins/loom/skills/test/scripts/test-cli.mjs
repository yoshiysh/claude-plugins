// test の CLI（references/design.md）。設計契約の code 単位のテストを実装より先に書き、out/test/status.json を出力する。
// 台帳・契約・受け持ち変更照合は ledger の API だけを使う（INV-1・INV-2・INV-3）。
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, MAX_ATTEMPTS, TEST_DESIGN_SOURCES, addEvent, coverIds, goalVerified, hashFiles, invariantIds, lineOf, openLedger, outsideChanges, packUnitsTo, readAttached, readContract, reproIds, submitCmd,
  testDesignAsDesign, unitInvariants, unitRepros,
} from '../../ledger/scripts/api.mjs'
import {
  C, DEFAULT_CONFIG, applyRework, arr, casesForUnit, decide, ledgerProblems, newLedger, specIdsOf, statusOf, submitWrite, syncDesign, testDesignContract, testDesignFindings, testDesignProblems, testsTodo, unitList,
} from './test-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const DESIGN_FILE = 'design.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'

const FLAGS = {
  design: ['state', 'repo', 'file', 'spec'],
  init: ['state', 'repo', 'design-from', 'test-design', 'roles', 'max-unit-rounds', 'max-agents-total'],
  'check-design': ['spec', 'design', 'out'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  rework: ['state', 'unit', 'cause', 'file', 'test-design'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-unit-rounds', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
}
const REPEAT = new Set(['spec', 'unit', 'cause'])

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (REPEAT.has(m[1])) (o[m[1]] || (o[m[1]] = [])).push(argv[i + 1])
    else {
      if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
      o[m[1]] = argv[i + 1]
    }
  }
  return o
}
const need = (o, k) => { if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`); return o[k] }
const posInt = (v, flag) => { if (!/^[1-9]\d*$/.test(String(v))) throw fail(`--${flag} は正の整数: ${v}`); return Number(v) }
const read = (f) => readFileSync(f, 'utf8')
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const validate = (L) => ledgerProblems(L)
const writeStatus = (H, L) => H.writeContract(STATUS_FILE, statusOf(L))
const persist = (H, L) => { H.save(L); writeStatus(H, L) }
const logDecision = (s) => String(s).replace(/[\t\r\n]+/g, ' ').trim().slice(0, 200)

function rolesOf(o) {
  const base = JSON.parse(read(path.join(HERE, 'roles.json')))
  if (o.roles === undefined) return base
  let over
  try { over = JSON.parse(read(o.roles)) } catch (e) { throw fail(`--roles を JSON として読めない: ${e.message}`) }
  if (!over || typeof over !== 'object' || Array.isArray(over)) throw fail('--roles は object である必要がある')
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (!Object.hasOwn(base, k)) throw fail(`--roles に知らない役: ${k}`)
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail(`--roles の役 ${k} が object でない`)
    out[k] = { ...base[k], ...v }
  }
  return out
}

const watchedAbs = (L) => arr(L.all_owned).map((rel) => path.resolve(L.repo, rel))
const toRel = (repo, abs) => path.relative(repo, abs).split(path.sep).join('/')
function afterRelMap(L, rels) {
  const abs = rels.map((r) => path.resolve(L.repo, r))
  const hs = hashFiles(abs)
  return Object.fromEntries(rels.map((r, i) => [r, hs[abs[i]]]))
}
function waveAllowedSet(L, P) {
  const s = new Set()
  for (const uids of Object.values(P.plan || {})) {
    for (const id of uids) {
      const u = L.units[id]
      if (u) for (const rel of arr(u.tests)) s.add(path.resolve(L.repo, rel))
    }
  }
  return s
}

function unitBytesOf(L, u) {
  let sum = 1
  for (const rel of arr(u.tests)) {
    const abs = path.resolve(L.repo, rel)
    try { if (existsSync(abs) && !statSync(abs).isDirectory()) sum += statSync(abs).size } catch { /* ignore */ }
  }
  return sum
}

function batchesOf(L, units) {
  const cap = lineOf(L.roles, ['test_writer'])
  return packUnitsTo(units, (u) => unitBytesOf(L, u), cap)
}

function buildWave(L, inCallRows = 0) {
  const left = Math.max(0, L.config.max_agents_total - (L.agents.length + inCallRows))
  if (left < 1) return { rows: [], plan: {} }
  const todo = testsTodo(L)
  const batches = batchesOf(L, todo)
  const n = Math.min(left, C.LIMITS.maxAgents - inCallRows, batches.length)
  const r = L.roles.test_writer
  const rows = []
  const plan = {}
  for (let i = 0; i < n; i++) {
    const wid = `t${i + 1}`
    rows.push({ id: wid, role: 'test_writer', model: r.model, effort: r.effort, stage: 'tests' })
    plan[wid] = batches[i].map((u) => u.id)
  }
  return { rows, plan }
}

function repoOf(o) {
  const repo = path.resolve(need(o, 'repo'))
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw fail(`--repo がディレクトリでない: ${repo}`)
  return repo
}
// 出どころの設計の契約を読む（無ければ null）。もう一方へは切り替えない。
const readsTestDesign = (from) => from === 'test'
const readDesign = (stateArg, from) => (readsTestDesign(from) ? testDesignAsDesign(readContract(stateArg, KIND.TEST_DESIGN)) : readContract(stateArg, KIND.DESIGN))

// ---------------- design ----------------
// テストの設計の契約（out/test/design.json）を書く。台帳は要らない。流し直しは前の版の path の履歴を引き継ぐ。
function cmdDesign(o) {
  const stateArg = need(o, 'state')
  const repo = repoOf(o)
  let input
  try { input = JSON.parse(read(path.resolve(need(o, 'file')))) } catch (e) {
    if (e instanceof LedgerError) throw e
    throw fail(`--file を JSON として読めない: ${e.message}`)
  }
  const goal = readContract(stateArg, KIND.GOAL)
  if (!goal || !goalVerified(goal, readContract(stateArg, KIND.GOAL_STATUS))) throw fail('目標の契約（out/goal/goal.json）が無いか照合されていない（先に goal を完了する）')
  const statIn = (f) => (existsSync(path.join(repo, f)) ? statSync(path.join(repo, f)) : null)
  // --spec（仕様の段の生成物）を渡すと、単位の covers に仕様の ID も挙げられる（init --test-design のケースが単位へ渡る）。渡さなければ goal の基準だけ。
  const specIds = arr(o.spec).length ? specIdsIn(arr(o.spec)) : []
  const H = ledgerOf(o)
  return H.withLock(() => {
    const problems = testDesignProblems(input, {
      coverIds: [...coverIds(goal), ...specIds.map((x) => x.id)],
      invariants: invariantIds(goal),
      repros: reproIds(goal, readContract(stateArg, KIND.VERIFY_STATUS) || { symptom: [] }),
      inRepo: (f) => !!statIn(f)?.isFile(),
      isDir: (f) => !!statIn(f)?.isDirectory(),
    })
    if (problems.length) throw fail(`テストの設計を受けない: ${problems.join(' / ')}`, { problems })
    const prev = readContract(stateArg, KIND.TEST_DESIGN)
    const contract = testDesignContract(input, { goalVersion: goal.version, files: input.units.map((u) => H.attach(`docs/${u.id}.md`, u.doc)), prev })
    H.writeContract(DESIGN_FILE, contract)
    return { ok: true, version: contract.version, units: contract.units.map((u) => ({ id: u.id, design_hash: u.design_hash })) }
  })
}

function readJsonFile(p, flag) {
  const abs = path.resolve(p)
  if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`${flag} が読めない: ${abs}`)
  try { return JSON.parse(readFileSync(abs, 'utf8')) } catch (e) { throw fail(`${flag} を JSON として読めない: ${e.message}`) }
}

// --spec のファイルの仕様の ID。読めないか宣言行が無ければ拒む。
function specIdsIn(files) {
  const specs = files.map((p) => {
    const abs = path.resolve(p)
    if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`--spec が読めない: ${abs}`)
    return abs
  })
  const specIds = specIdsOf(specs)
  if (!specIds.length) throw fail(`--spec に仕様の ID の宣言行が無い: ${specs.join(', ')}`)
  return specIds
}

// ---------------- check-design（機械検査 test_design） ----------------
// テストの設計（--design）を仕様（--spec）に照らす。台帳を読まない（テストの設計は実装の設計より前の段で作る）。
// --out には loom の --findings-file に渡す指摘の配列を書く。
function cmdCheckDesign(o) {
  if (!arr(o.spec).length) throw fail('--spec が要る')
  const specIds = specIdsIn(arr(o.spec))
  const designPath = path.resolve(need(o, 'design'))
  const findings = testDesignFindings(readJsonFile(designPath, '--design'), specIds, designPath)
  if (o.out !== undefined) writeFileSync(path.resolve(o.out), `${JSON.stringify(findings, null, 2)}\n`)
  return { ok: true, check: 'test_design', spec_ids: specIds.map((x) => x.id), findings }
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = repoOf(o)
  const from = o['design-from'] === undefined ? 'design' : o['design-from']
  if (!TEST_DESIGN_SOURCES.includes(from)) throw fail(`--design-from は ${TEST_DESIGN_SOURCES.join(' か ')}: ${from}`)
  const design = readDesign(stateArg, from)
  if (!design) throw fail(readsTestDesign(from) ? 'テストの設計の契約（out/test/design.json）が無い（先に design を流す）' : '設計の契約（out/design/design.json）が無い（先に設計を完了する）')
  const roles = rolesOf(o)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
    max_unit_rounds: o['max-unit-rounds'] !== undefined ? posInt(o['max-unit-rounds'], 'max-unit-rounds') : DEFAULT_CONFIG.max_unit_rounds,
  }
  // テストの設計（check-design を通したもの）。渡すと、テストの担当は単位の covers の仕様の ID を確かめるケースをここから受ける。
  const testDesign = o['test-design'] !== undefined ? readJsonFile(o['test-design'], '--test-design') : null
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = newLedger({ design, designFrom: from, repo, roles, config })
    if (testDesign) L.test_design = testDesign
    H.init(L, { repo })
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'test-cli.mjs')
    return { ok: true, state: path.resolve(stateArg), design_version: design.version, code_units: unitList(L).length }
  })
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
    const design = readDesign(stateArg, L.design_from)
    if (design) syncDesign(L, design)

    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') {
      L.fail_streak = 0
      for (const [uid, n] of Object.entries(L.env_tries || {})) {
        if (L.units[uid]) L.units[uid].tries = Math.max(0, (L.units[uid].tries || 0) - n)
      }
      L.env_tries = {}
      L.stopped = null
    }

    const d = decide(L)
    if (d.stop) {
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      persist(H, L)
      return {
        stop: d.stop,
        reasons: d.reasons,
        ...(d.cause ? { cause: d.cause } : {}),
        ...(d.questions ? { questions: d.questions } : {}),
      }
    }

    const { rows, plan } = buildWave(L)
    if (!rows.length) {
      L.stopped = { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }
      persist(H, L)
      return { stop: 'limit', reasons: L.stopped.reasons }
    }
    L.wave_seq += 1
    const callId = `C${L.calls.length + 1}`
    const cli = H.writeLauncher(CLI_PATH, 'test-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    L.pending = {
      call_id: callId, step: 'tests', wave_id: L.wave_seq, workers: rows, plan,
      launched: [{ id: L.wave_seq, step: 'tests', workers: rows }],
      next: null, taken: {}, done_tasks: {}, done_workers: [], submitted: {}, touched: {}, accepted_units: [],
      before: hashFiles(watchedAbs(L)),
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: [], args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    persist(H, L)
    return { step: 'tests', call_id: callId, args, estimate_agents: rows.length }
  })
}

// ---------------- ingest / closeWave ----------------
const progressOf = () => 'submits'

function closeWave(L, info = {}) {
  const P = L.pending
  if (!P) return
  const env = !!(info && info.env)
  if (!L.env_tries) L.env_tries = {}

  const invalidated = new Set()

  // 共有 fixture 対応: 同波内で受理済み単位の tests_hash を波終了時の最新で取り直す。欠損があれば無効化。
  for (const uid of arr(P.accepted_units)) {
    const u = L.units[uid]
    if (!u || u.tests_for !== u.design_hash) continue
    const cur = afterRelMap(L, u.tests)
    const missing = u.tests.filter((f) => cur[f] == null)
    if (missing.length) {
      addEvent(L, { stage: 'tests', kind: 'missing_test', text: `受理済みのテストファイルが消えた: ${missing.join(', ')}`, unit: uid })
      invalidated.add(uid)
    } else {
      u.tests_hash = cur
    }
  }

  // 波終了時の受け持ち外変更照合: 変更があれば受理済み単位を無効化して試行加算。
  const outAbs = outsideChanges(P.before || {}, waveAllowedSet(L, P))
  if (outAbs.length) {
    const outRel = outAbs.map((a) => toRel(L.repo, a))
    addEvent(L, { stage: 'tests', kind: 'write_outside', text: `受け持ち外のファイルを変更した: ${outRel.join(', ')}` })
    for (const uid of arr(P.accepted_units)) invalidated.add(uid)
  }

  for (const uid of invalidated) {
    const u = L.units[uid]
    if (!u) continue
    u.tests_for = null
    u.tests_hash = {}
    u.tries = (u.tries || 0) + 1
  }

  // 着手したまま未提出の単位だけ試行加算。
  for (const [wid, taskIds] of Object.entries(P.taken || {})) {
    const done = new Set(P.done_tasks[wid] || [])
    const sub = new Set((P.submitted && P.submitted[wid]) || [])
    const touched = new Set((P.touched && P.touched[wid]) || [])
    for (const tid of taskIds) {
      if (done.has(tid) || sub.has(tid) || !touched.has(tid)) continue
      const u = L.units[tid]
      if (u && u.tests_for !== u.design_hash) {
        u.tries = (u.tries || 0) + 1
        if (env) L.env_tries[tid] = (L.env_tries[tid] || 0) + 1
        addEvent(L, { stage: 'tests', kind: 'missing_test', text: `単位 ${tid} のテストが取ったまま提出されなかった`, unit: tid })
      }
    }
  }
}

function promoteWave(L, P) {
  if (!P.next) return
  closeWave(L)
  P.progressed = P.progressed || P.accepted > 0
  P.prev_submits = (P.prev_submits || 0) + (P.submits || 0)
  P.step = P.next.step
  P.wave_id = P.next.wave_id
  P.workers = P.next.workers
  P.plan = P.next.plan
  P.taken = {}
  P.done_tasks = {}
  P.done_workers = []
  P.submitted = {}
  P.touched = {}
  P.accepted_units = []
  P.before = hashFiles(watchedAbs(L))
  P.claims = 0
  P.submits = 0
  P.accepted = 0
  P.launched.push({ id: P.wave_id, step: P.step, workers: P.workers })
  P.next = null
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  let rejected = []
  const L = H.ingest({ call: need(o, 'call'), resultFile: path.resolve(need(o, 'result')) }, {
    validate,
    progressOf,
    promote: promoteWave,
    closeWave: (X, info) => {
      rejected = X.events.slice(X.pending.events_at || 0).filter((e) => e.kind === 'rejected_output').map((e) => e.text)
      closeWave(X, info)
    },
  })
  writeStatus(H, L)
  return { ok: true, rejected }
}

// ---------------- claim ----------------
function nextWaveOrHalt(L, P) {
  if (Date.now() - (P.opened_at || 0) > C.LIMITS.timeoutMs - C.LIMITS.agentTimeoutMs) {
    return { halt: true, halt_kind: 'time', reason: '時間上限に近づいた' }
  }
  const d = decide(L)
  if (d.stop) return { halt: true, halt_kind: 'stop', reason: d.reasons[0] || d.stop }
  if (P.next) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const { rows, plan } = buildWave(L, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数上限に達した' }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: 'tests', workers: rows, plan }
  return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
}

function cmdClaim(o) {
  const H = ledgerOf(o)
  return H.claim(o, {
    validate,
    take: (L, P, { at, w }) => {
      if (at === 'old') return { ok: true, done: true }
      if (at === 'next') promoteWave(L, P)
      const d = decide(L)
      if (d.stop) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const assigned = arr((P.plan || {})[w.id]).filter((id) => !done.has(id) && L.units[id] && L.units[id].tests_for !== L.units[id].design_hash)
      if (!assigned.length) {
        const dw = P.done_workers || (P.done_workers = [])
        if (!dw.includes(w.id)) dw.push(w.id)
        const allDone = arr(P.workers).every((x) => dw.includes(x.id))
        return allDone ? { ok: true, done: true, ...nextWaveOrHalt(L, P) } : { ok: true, done: true }
      }

      P.taken[w.id] = assigned
      P.claims += 1
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)
      return {
        ok: true,
        tasks: assigned.map((id) => ({ id, kind: 'tests', result_path: H.resultPath(P.call_id, w.id, id) })),
        submit_cmd: sc,
      }
    },
  })
}

// ---------------- query ----------------
function cmdQuery(o) {
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const workerId = need(o, 'worker')
  const res = H.query(o, {
    validate,
    inputs: (L) => {
      const u = L.units[taskId]
      if (!u) throw fail(`存在しない単位の task: ${taskId}`)
      // 固定のファイルを持つ単位の振る舞い不変の基準（#327。ledger の unitInvariants）。goal の契約が無い（loom の外で単独で呼んだ）ときは null を渡し、空の配列になる。
      const pins = arr(u.pins)
      const invariants = unitInvariants(readContract(need(o, 'state'), KIND.GOAL), u)
      // 再現のファイルを持つ単位の症状（#328。ledger の unitRepros）。shown は verify の症状の段が実行して見せたもの（command と summary）。
      const repros = arr(u.repros)
      const goal = readContract(need(o, 'state'), KIND.GOAL)
      const vst = readContract(need(o, 'state'), KIND.VERIFY_STATUS)
      const symptoms = unitRepros(goal, u).map((r) => {
        const row = vst && arr(vst.symptom).find((x) => x.criterion === r.id && x.goal_version === goal.version)
        return { ...r, shown: row ? { command: row.command, summary: row.summary } : null }
      })
      // 設計の写し（design の references/design.md「設計の写し」）: 台帳は契約の名前だけを持ち、役の入力を組むたびに出どころの契約の添付を指紋と照らして path に解く。
      const doc = (name) => (readsTestDesign(L.design_from) ? readAttached(need(o, 'state'), KIND.TEST_DESIGN, name) : readAttached(need(o, 'state'), KIND.DESIGN, name)).path
      return {
        ok: true,
        inputs: {
          repo: L.repo,
          unit: { id: u.id, title: u.title, responsibility: u.responsibility, paths: u.paths, tests: u.tests, pins, repros, test_uses: u.test_uses, depends_on: u.depends_on, covers: u.covers },
          invariants,
          symptoms,
          paths: u.tests,
          design: doc(u.file),
          architecture: L.arch_file === null ? null : doc(L.arch_file),
          causes: arr(u.causes),
          ...(L.test_design ? { cases: casesForUnit(L.test_design, u) } : {}),
          answers: arr(L.answers),
          hints: H.hints(),
        },
      }
    },
  })
  H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    if (P && P.call_id === o.call) {
      const ts = (P.touched || (P.touched = {}))[workerId] || (P.touched[workerId] = [])
      if (!ts.includes(taskId)) { ts.push(taskId); H.save(L) }
    }
  })
  return res
}

// ---------------- submit ----------------
function cmdSubmit(o) {
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  return H.submit({ call: need(o, 'call'), worker: need(o, 'worker'), task: taskId }, {
    validate,
    accept: (L, P, w, result) => {
      const taken = P.taken[w.id] || []
      const done = P.done_tasks[w.id] || (P.done_tasks[w.id] = [])
      if (!taken.includes(taskId) || done.includes(taskId)) throw fail(`取っていないか出し終えた担当の提出: ${taskId}`)
      P.submits += 1
      const sub = (P.submitted || (P.submitted = {}))[w.id] || (P.submitted[w.id] = [])
      if (!sub.includes(taskId)) sub.push(taskId)

      const u = L.units[taskId]
      const outAbs = outsideChanges(P.before || {}, waveAllowedSet(L, P))
      const outside = outAbs.map((a) => toRel(L.repo, a))
      if (outside.length) {
        addEvent(L, { stage: 'tests', kind: 'write_outside', text: `受け持ち外のファイルを変更した: ${outside.join(', ')}`, unit: taskId })
      }
      const after = u ? afterRelMap(L, u.tests) : {}
      const ps = result === null ? [NO_RESULT] : submitWrite(L, taskId, result, { after, outside })
      if (ps.length) {
        addEvent(L, { stage: 'tests', kind: 'rejected_output', text: ps.join(' / '), ref: taskId, unit: taskId })
        if (u) u.tries = (u.tries || 0) + 1
        const dropped = u ? u.tries >= MAX_ATTEMPTS : true
        if (dropped) done.push(taskId)
        return { ok: false, problems: ps, dropped }
      }
      if (!P.accepted_units.includes(taskId)) P.accepted_units.push(taskId)
      done.push(taskId)
      P.accepted += 1
      return { ok: true, problems: [], dropped: false }
    },
  })
}

// ---------------- rework / answer / dismiss / config / hint / status ----------------
function cmdRework(o) {
  let req = { units: [], causes: {} }
  if (o.file) {
    const abs = path.resolve(o.file)
    if (!existsSync(abs)) throw fail(`--file が存在しない: ${abs}`)
    let parsed
    try { parsed = JSON.parse(read(abs)) } catch (e) { throw fail(`--file を JSON として読めない: ${e.message}`) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('--file は object である必要がある')
    req = { units: arr(parsed.units), causes: parsed.causes && typeof parsed.causes === 'object' ? parsed.causes : {} }
  } else {
    const units = arr(o.unit)
    if (!units.length) throw fail('--unit が 1 つ以上要る')
    req = { units, causes: Object.fromEntries(units.map((u) => [u, arr(o.cause)])) }
  }
  if (!req.units.length) throw fail('差し戻しの対象単位が 1 つも無い')
  // 改めたテストの設計（check-design を通したもの）。台帳のケースは init で固定されるため、改訂は明示して渡す。
  const testDesign = o['test-design'] !== undefined ? readJsonFile(o['test-design'], '--test-design') : null
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため rework できない')
    for (const id of req.units) if (!L.units[id]) throw fail(`存在しない code 単位: ${id}`)
    if (testDesign) {
      // 対象外の単位のケースが変わると、通った単位が古いケースのまま残るため拒む。
      const same = (u) => JSON.stringify(casesForUnit(L.test_design, u)) === JSON.stringify(casesForUnit(testDesign, u))
      const stale = Object.entries(L.units).filter(([id, u]) => !req.units.includes(id) && !same(u)).map(([id]) => id)
      if (stale.length) throw fail(`--test-design で対象外の単位のケースが変わる（--unit に含める）: ${stale.join(',')}`)
      L.test_design = testDesign
    }
    const r = applyRework(L, req)
    addEvent(L, { stage: 'rework', kind: 'rework_requested', text: `テスト差し戻し: units=[${r.touched.join(',')}]` })
    persist(H, L)
    return { ok: true, ...r, cycle: L.cycle }
  })
}

function applyResolution(H, L, { id, kind, text }) {
  if (L.pending) throw fail(`未回収の呼び出し（pending）が開いているため ${kind} できない`)
  const answered = new Set(arr(L.answers).map((a) => a.target))
  if (id.startsWith('attempts:')) {
    const uid = id.slice('attempts:'.length)
    if (!L.units[uid]) throw fail(`存在しない単位の id: ${id}`)
    L.units[uid].tries = 0
    L.answers.push({ target: id, kind, text })
  } else {
    if (!L.human.some((h) => h.id === id)) throw fail(`台帳に無い質問 id: ${id}`)
    if (answered.has(id)) throw fail(`既に回答済みの質問 id: ${id}`)
    if (id.startsWith('rounds:')) {
      const uid = id.slice('rounds:'.length, id.indexOf('#'))
      if (L.units[uid]) L.units[uid].rounds = 0
    }
    L.answers.push({ target: id, kind, text })
  }
  L.stopped = null
  addEvent(L, { stage: kind, kind: `human_${kind}`, text: `${id}: ${text}`, ref: id })
  const ev = L.events.at(-1)
  persist(H, L)
  H.log({ kind, decision: logDecision(`${kind} ${id}: ${text}`), pointers: [`id:${ev.id}`] })
  return { ok: true, id }
}

function cmdAnswer(o) {
  const id = need(o, 'id')
  const text = need(o, 'text')
  const H = ledgerOf(o)
  return H.withLock(() => applyResolution(H, H.load(validate), { id, kind: 'answer', text }))
}

function cmdDismiss(o) {
  const id = need(o, 'id')
  const text = need(o, 'reason')
  const H = ledgerOf(o)
  return H.withLock(() => applyResolution(H, H.load(validate), { id, kind: 'dismiss', text }))
}

function cmdConfig(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const changed = []
    if (o['max-agents-total'] !== undefined) { L.config.max_agents_total = posInt(o['max-agents-total'], 'max-agents-total'); changed.push(`max_agents_total=${L.config.max_agents_total}`) }
    if (o['max-unit-rounds'] !== undefined) { L.config.max_unit_rounds = posInt(o['max-unit-rounds'], 'max-unit-rounds'); changed.push(`max_unit_rounds=${L.config.max_unit_rounds}`) }
    if (!changed.length) throw fail('変更する設定（--max-agents-total / --max-unit-rounds）が 1 つも無い')
    L.stopped = null
    addEvent(L, { stage: 'config', kind: 'config_updated', text: changed.join(', ') })
    const ev = L.events.at(-1)
    persist(H, L)
    H.log({ kind: 'limit', decision: logDecision(`config ${changed.join(', ')}`), pointers: [`id:${ev.id}`] })
    return { ok: true, config: L.config }
  })
}

function cmdHint(o) { return { ok: true, id: ledgerOf(o).addHint(need(o, 'text')) } }
function cmdStatus(o) { return statusOf(ledgerOf(o).load(validate)) }

const COMMANDS = {
  design: cmdDesign, init: cmdInit, 'check-design': cmdCheckDesign, next: cmdNext, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit,
  rework: cmdRework, answer: cmdAnswer, dismiss: cmdDismiss, config: cmdConfig, hint: cmdHint, status: cmdStatus,
}

export function main(argv) {
  const [cmd, ...rest] = argv || []
  if (!cmd || !Object.hasOwn(COMMANDS, cmd)) return { code: 2, output: { ok: false, error: `知らないコマンド: ${cmd || '(空)'}` } }
  try {
    return { code: 0, output: COMMANDS[cmd](parse(cmd, rest)) }
  } catch (e) {
    if (e instanceof LedgerError) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}

export function runMain(argv = process.argv.slice(2)) {
  const { code, output } = main(argv)
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  process.exitCode = code
}

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
