// implement の CLI（references/design.md）。設計契約とテスト契約に合わせ、依存順に実装して out/implement/status.json を出力する。
// 台帳・契約・受け持ち変更照合は ledger の API だけを使う（INV-1・INV-2・INV-3）。
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, MAX_ATTEMPTS, addEvent, hashFiles, lineOf, openLedger, outsideChanges, packUnitsTo, readAttached, readContract, submitCmd,
} from '../../ledger/scripts/api.mjs'
import {
  C, DEFAULT_CONFIG, applyRework, arr, decide, depsDone, implPending, ledgerProblems, missingTests, naturalId, newLedger,
  statusOf, submitWrite, syncContracts, unitList,
} from './implement-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'

const FLAGS = {
  init: ['state', 'repo', 'loom-call', 'roles', 'max-unit-rounds', 'max-agents-total'],
  restart: ['state', 'loom-call'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  rework: ['state', 'unit', 'cause', 'file'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-unit-rounds', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
}
const REPEAT = new Set(['unit', 'cause'])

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
      if (u) for (const rel of arr(u.paths)) s.add(path.resolve(L.repo, rel))
    }
  }
  return s
}

function findTamperedTests(L) {
  const tampered = []
  for (const u of unitList(L)) {
    if (u.kind !== 'code' || u.tests_for !== u.design_hash || !arr(u.tests).length) continue
    const cur = afterRelMap(L, u.tests)
    for (const f of u.tests) {
      if (cur[f] !== (u.tests_hash || {})[f]) tampered.push(f)
    }
  }
  return [...new Set(tampered)]
}

function unitBytesOf(L, u) {
  let sum = 1
  for (const rel of [...arr(u.paths), ...arr(u.tests)]) {
    const abs = path.resolve(L.repo, rel)
    try { if (existsSync(abs) && !statSync(abs).isDirectory()) sum += statSync(abs).size } catch { /* ignore */ }
  }
  return sum
}

function batchesOf(L, units) {
  const cap = lineOf(L.roles, ['implementer'])
  // 束の分け方は id の自然順で詰めた従来のままにし（不確かさで束の数・起動の行数が変わらない）、
  // 束の中と束どうしの並びだけを implOrder（units の順）に合わせる（#331）。
  const pos = new Map(units.map((u, i) => [u.id, i]))
  const bundles = packUnitsTo([...units].sort(naturalId), (u) => unitBytesOf(L, u), cap)
  for (const b of bundles) b.sort((a, c) => pos.get(a.id) - pos.get(c.id))
  return bundles.sort((a, b) => pos.get(a[0].id) - pos.get(b[0].id))
}

function buildWave(L, inCallRows = 0) {
  const left = Math.max(0, L.config.max_agents_total - (L.agents.length + inCallRows))
  if (left < 1) return { rows: [], plan: {} }
  const pending = implPending(L)
  // 最初の claim で即 done にならないよう、依存が揃った単位を 1 つ以上含む束だけ起動する。
  const runnable = batchesOf(L, pending).filter((b) => b.some((u) => depsDone(L, u)))
  const n = Math.min(left, C.LIMITS.maxAgents - inCallRows, runnable.length)
  const r = L.roles.implementer
  const rows = []
  const plan = {}
  for (let i = 0; i < n; i++) {
    const wid = `i${i + 1}`
    rows.push({ id: wid, role: 'implementer', model: r.model, effort: r.effort, stage: 'implement' })
    plan[wid] = runnable[i].map((u) => u.id)
  }
  return { rows, plan }
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = path.resolve(need(o, 'repo'))
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw fail(`--repo がディレクトリでない: ${repo}`)
  const design = readContract(stateArg, KIND.DESIGN)
  if (!design) throw fail('設計の契約（out/design/design.json）が無い（先に設計を完了する）')
  const testStatus = readContract(stateArg, KIND.TEST_STATUS)
  const testDesign = readContract(stateArg, KIND.TEST_DESIGN)
  const loomCall = loomCallOf(o)
  const roles = rolesOf(o)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
    max_unit_rounds: o['max-unit-rounds'] !== undefined ? posInt(o['max-unit-rounds'], 'max-unit-rounds') : DEFAULT_CONFIG.max_unit_rounds,
  }
  const L = newLedger({ design, testStatus, testDesign, repo, roles, config })
  if (loomCall) L.loom_call = loomCall
  // 段の流れ（TEST_DESIGN がある）では揃っていないテストを init で拒まず、next の止まり（blocked）として loom に返す。
  const mt = testDesign ? [] : missingTests(L)
  if (mt.length) throw fail(`テストが最新の設計指紋で揃っていない code 単位がある: ${mt.map((u) => u.id).join(', ')}`)

  const H = ledgerOf(o)
  return H.withLock(() => {
    H.init(L)
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'implement-cli.mjs')
    return { ok: true, state: path.resolve(stateArg), design_version: design.version, units: unitList(L).length }
  })
}

function loomCallOf(o) {
  if (o['loom-call'] === undefined) return null
  if (!/^c[1-9]\d*$/.test(o['loom-call'])) throw fail(`--loom-call は c<数>: ${o['loom-call']}`)
  return o['loom-call']
}

// 環境の失敗で止まった呼び出しの数え分を戻す（next と restart が同じ戻し方を使う）。
function unblock(L) {
  L.fail_streak = 0
  for (const [uid, n] of Object.entries(L.env_tries || {})) {
    if (L.units[uid]) L.units[uid].tries = Math.max(0, (L.units[uid].tries || 0) - n)
  }
  L.env_tries = {}
  L.stopped = null
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
    const design = readContract(stateArg, KIND.DESIGN)
    if (design) syncContracts(L, design, readContract(stateArg, KIND.TEST_STATUS), readContract(stateArg, KIND.TEST_DESIGN))
    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') unblock(L)

    const d = decide(L, { tamperedTests: findTamperedTests(L) })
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
    const cli = H.writeLauncher(CLI_PATH, 'implement-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    L.pending = {
      call_id: callId, step: 'implement', wave_id: L.wave_seq, workers: rows, plan,
      launched: [{ id: L.wave_seq, step: 'implement', workers: rows }],
      next: null, taken: {}, done_tasks: {}, done_workers: [], submitted: {}, touched: {}, accepted_units: [],
      before: hashFiles(watchedAbs(L)),
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: [], args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    persist(H, L)
    return { step: 'implement', call_id: callId, args, estimate_agents: rows.length }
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

  // 波終了時に受理済み単位の実装ファイルを再ハッシュ。欠損があれば無効化。
  for (const uid of arr(P.accepted_units)) {
    const u = L.units[uid]
    if (!u || u.impl_for !== u.design_hash) continue
    const cur = afterRelMap(L, u.paths)
    const missing = u.paths.filter((f) => cur[f] == null)
    if (missing.length) {
      addEvent(L, { stage: 'implement', kind: 'missing_impl', text: `受理済みの実装ファイルが消えた: ${missing.join(', ')}`, unit: uid })
      invalidated.add(uid)
    } else {
      u.impl_hash = cur
    }
  }

  // 波終了時の全 code 単位の tests_hash 照合（波をまたいだテスト改変も検知）。
  const tampered = []
  const tamperedUnits = []
  for (const u of unitList(L)) {
    if (u.kind !== 'code' || !arr(u.tests).length) continue
    const cur = afterRelMap(L, u.tests)
    let hit = false
    for (const f of u.tests) {
      if (cur[f] !== (u.tests_hash || {})[f]) { tampered.push(f); hit = true }
    }
    if (hit) tamperedUnits.push(u.id)
  }
  if (tampered.length) {
    addEvent(L, { stage: 'implement', kind: 'test_modified', text: `テストのファイルが改変された: ${[...new Set(tampered)].join(', ')}` })
    for (const uid of [...arr(P.accepted_units), ...tamperedUnits]) invalidated.add(uid)
  }

  // 波終了時の受け持ち外変更照合。
  const outAbs = outsideChanges(P.before || {}, waveAllowedSet(L, P))
  if (outAbs.length) {
    const outRel = outAbs.map((a) => toRel(L.repo, a))
    addEvent(L, { stage: 'implement', kind: 'write_outside', text: `受け持ち外のファイルを変更した: ${outRel.join(', ')}` })
    for (const uid of arr(P.accepted_units)) invalidated.add(uid)
  }

  for (const uid of invalidated) {
    const u = L.units[uid]
    if (!u) continue
    u.impl_for = null
    u.impl_hash = {}
    u.impl_tests = {}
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
      if (u && u.impl_for !== u.design_hash) {
        u.tries = (u.tries || 0) + 1
        if (env) L.env_tries[tid] = (L.env_tries[tid] || 0) + 1
        addEvent(L, { stage: 'implement', kind: 'missing_impl', text: `単位 ${tid} の実装が取ったまま提出されなかった`, unit: tid })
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
  const d = decide(L, { tamperedTests: findTamperedTests(L) })
  if (d.stop) return { halt: true, halt_kind: 'stop', reason: d.reasons[0] || d.stop }
  if (P.next) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const { rows, plan } = buildWave(L, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数上限に達した' }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: 'implement', workers: rows, plan }
  return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
}

function cmdClaim(o) {
  const H = ledgerOf(o)
  return H.claim(o, {
    validate,
    take: (L, P, { at, w }) => {
      if (at === 'old') return { ok: true, done: true }
      if (at === 'next') promoteWave(L, P)
      const d = decide(L, { tamperedTests: findTamperedTests(L) })
      if (d.stop) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      // 依存元が全て impl_for === design_hash の単位だけを返す（前の単位の submit 後に同じ波で次を取れる）。
      const ready = arr((P.plan || {})[w.id]).filter((id) => !done.has(id) && L.units[id] && L.units[id].impl_for !== L.units[id].design_hash && depsDone(L, L.units[id]))
      if (!ready.length) {
        const dw = P.done_workers || (P.done_workers = [])
        if (!dw.includes(w.id)) dw.push(w.id)
        const allDone = arr(P.workers).every((x) => dw.includes(x.id))
        return allDone ? { ok: true, done: true, ...nextWaveOrHalt(L, P) } : { ok: true, done: true }
      }

      P.taken[w.id] = ready
      P.claims += 1
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)
      return {
        ok: true,
        tasks: ready.map((id) => ({ id, kind: 'implement', result_path: H.resultPath(P.call_id, w.id, id) })),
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
      // 設計の写し（design の references/design.md「設計の写し」）: 台帳は契約の名前だけを持ち、役の入力を組むたびに out/design/ の写しを指紋と照らして path に解く。
      const doc = (name) => readAttached(need(o, 'state'), KIND.DESIGN, name).path
      const depends = arr(u.depends_on).map((id) => L.units[id]).filter(Boolean).map((x) => ({ id: x.id, design: doc(x.file), paths: x.paths }))
      return {
        ok: true,
        inputs: {
          repo: L.repo,
          unit: { id: u.id, kind: u.kind, title: u.title, responsibility: u.responsibility, paths: u.paths, tests: u.tests, test_uses: u.test_uses, depends_on: u.depends_on, covers: u.covers },
          paths: u.paths,
          tests: u.tests,
          depends,
          design: doc(u.file),
          architecture: doc(L.arch_file),
          causes: arr(u.causes),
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
        addEvent(L, { stage: 'implement', kind: 'write_outside', text: `受け持ち外のファイルを変更した: ${outside.join(', ')}`, unit: taskId })
      }
      const after = u ? afterRelMap(L, u.paths) : {}
      const testAfter = u ? afterRelMap(L, u.tests) : {}
      const ps = result === null ? [NO_RESULT] : submitWrite(L, taskId, result, { after, testAfter, outside })
      if (ps.length) {
        addEvent(L, { stage: 'implement', kind: 'rejected_output', text: ps.join(' / '), ref: taskId, unit: taskId })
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
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため rework できない')
    for (const id of req.units) if (!L.units[id]) throw fail(`存在しない単位: ${id}`)
    const r = applyRework(L, req)
    addEvent(L, { stage: 'rework', kind: 'rework_requested', text: `実装差し戻し: units=[${r.touched.join(',')}]` })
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

// ---------------- restart（段の流れ。docs/design/loom-p2-stage-driver.md「子の入力の前提」） ----------------
// 開いたままの呼び出しを、結果を取り込まずに閉じる。呼び出しの id を記録に残し、次の呼び出しに同じ id を振らない（遅れて届いた結果を ingest が拒む）。
function dropPending(L) {
  const P = L.pending
  if (!P) return
  closeWave(L)
  const launched = P.launched || []
  L.calls.push({ call_id: P.call_id, cycle: L.cycle, step: P.step, stages: launched.map((x) => x.step), waves: launched.length, agents: 0, failed: 0, submits: (P.prev_submits || 0) + (P.submits || 0), tokens: null, tokens_note: 'restart で結果を取り込まずに閉じた' })
  addEvent(L, { stage: 'restart', kind: 'call_dropped', text: `restart で呼び出し ${P.call_id} を結果を取り込まずに閉じた`, ref: P.call_id })
  L.pending = null
}

// 子の止まりを外し、--loom-call を status に書き、黒板の契約から同期し直す。設計の指紋かテストの指紋が変わった単位は、同期で実装し直しの対象に戻る。
// rework と違ってやり直しの回数を数えない（段の流れの上限は loom の段の 2 周）。
function cmdRestart(o) {
  const stateArg = need(o, 'state')
  const loomCall = loomCallOf(o)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const design = readContract(stateArg, KIND.DESIGN)
    if (!design) throw fail('設計の契約（out/design/design.json）が無い（先に設計を完了する）')
    dropPending(L)
    unblock(L)
    syncContracts(L, design, readContract(stateArg, KIND.TEST_STATUS), readContract(stateArg, KIND.TEST_DESIGN))
    L.loom_call = loomCall
    L.cycle += 1
    addEvent(L, { stage: 'restart', kind: 'restarted', text: `restart${loomCall ? `（${loomCall}）` : ''}` })
    persist(H, L)
    return { ok: true, cycle: L.cycle, design_version: L.design_version }
  })
}

function cmdHint(o) { return { ok: true, id: ledgerOf(o).addHint(need(o, 'text')) } }
function cmdStatus(o) { return statusOf(ledgerOf(o).load(validate)) }

const COMMANDS = {
  init: cmdInit, next: cmdNext, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit,
  rework: cmdRework, restart: cmdRestart, answer: cmdAnswer, dismiss: cmdDismiss, config: cmdConfig, hint: cmdHint, status: cmdStatus,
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
