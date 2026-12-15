// design の CLI（references/design.md）。方式設計（arch）と詳細設計（spec）の波を流し、out/design/design.json を書く。
// 台帳・契約・描画ファイルは ledger の openLedger・readContract だけで読み書きする（INV-2・INV-3）。
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, MAX_ATTEMPTS, addEvent, goalVerified, invariantIds, lineOf, openFindings, openLedger, packUnitsTo, readContract, readFindings, readTodo, reproIds, specIds, submitCmd,
} from '../../ledger/scripts/api.mjs'
import {
  C, DEFAULT_CONFIG, uncertaintyLevels, applyExperimentResults, applyRework, arr, coverIdsOf, decide, designContractOf, ledgerProblems, newLedger,
  ARCH_KEY, attachedDoc, renderDesign, rowIdsOf, statusOf, submitArch, submitSpec, unitFields, unitList, unitsFindings,
} from './design-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const DESIGN_FILE = 'design.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'

const FLAGS = {
  init: ['state', 'repo', 'input', 'target', 'baseline', 'mode', 'spec', 'stage', 'loom-call', 'roles', 'max-unit-rounds', 'max-agents-total'],
  restart: ['state', 'stage', 'loom-call'],
  check: ['state', 'stage', 'loom-call'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  rework: ['state', 'layer', 'unit', 'cause', 'file'],
  answer: ['state', 'id', 'text', 'replace'],
  experiment: ['state'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-unit-rounds', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
}
const REPEAT = new Set(['input', 'target', 'unit', 'cause'])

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

// 描画した設計書を H.writeOwn('docs/<name>', md) で保存する（stateDir を node:fs で直に触らない）。
function syncRenderedDocs(H, L) {
  const docs = renderDesign(L)
  for (const [name, md] of Object.entries(docs)) {
    H.writeOwn(`docs/${name}`, md)
  }
  return docs
}

function docsDirOf(stateArg) {
  return path.join(path.resolve(stateArg), 'design', 'docs')
}

function archInputsOf(L) {
  const out = [...arr(L.inputs)]
  if (L.mode === 'update') for (const t of arr(L.targets)) if (!out.includes(t)) out.push(t)
  if (L.baseline && !out.includes(L.baseline)) out.push(L.baseline)
  return out
}

function ownedRepoPaths(L) {
  const out = []
  for (const u of unitList(L)) {
    for (const f of [...arr(u.paths), ...arr(u.tests)]) {
      const abs = path.join(L.repo, f)
      if (existsSync(abs) && !statSync(abs).isDirectory() && !out.includes(f)) out.push(f)
    }
  }
  return out
}

function premisePathsOf(L) {
  const out = [...archInputsOf(L)]
  for (const t of arr(L.targets)) if (!out.includes(t)) out.push(t)
  for (const f of ownedRepoPaths(L)) if (!out.includes(f)) out.push(f)
  return out
}

function makeReader(L) {
  return (p) => {
    const abs = path.isAbsolute(p) ? p : path.join(L.repo, p)
    if (!existsSync(abs)) return null
    try {
      if (statSync(abs).isDirectory()) return null
      return read(abs)
    } catch {
      return null
    }
  }
}

function makeIsDir(L) {
  return (rel) => {
    const abs = path.join(L.repo, rel)
    try { return existsSync(abs) && statSync(abs).isDirectory() } catch { return false }
  }
}

function loadGoalContract(stateArg) {
  const goal = readContract(stateArg, KIND.GOAL)
  if (!goal) throw fail('目標の契約（out/goal/goal.json）が無い（先に目標を固定する）')
  if (arr(goal.unmet).length) throw fail(`目標の契約に受け止められていない成果が ${goal.unmet.length} 件残っている`)
  if (!goalVerified(goal, readContract(stateArg, KIND.GOAL_STATUS))) throw fail('目標の契約が Lean で照合されていない（先に goal の next を実行する）')
  return goal
}

// ---------------- 段の流れ（docs/design/loom-p2-stage-driver.md「子の入力の前提」） ----------------
// --stage は ledger の段の照合に通して受け、値を比べずに導出へ渡す。
function stageOf(o) {
  if (o.stage === undefined) return null
  openLedger(import.meta.url, need(o, 'state'), { stage: o.stage })
  return o.stage
}
function loomCallOf(o) {
  if (o['loom-call'] === undefined) return null
  if (!/^c[1-9]\d*$/.test(o['loom-call'])) throw fail(`--loom-call は c<数>: ${o['loom-call']}`)
  return o['loom-call']
}
const toRel = (repo, abs) => path.relative(repo, abs).split(path.sep).join('/')
function specOf(repo, spec) {
  const abs = path.resolve(repo, spec)
  if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`--spec が読めない: ${abs}`)
  const rel = toRel(repo, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw fail(`--spec が repo の外にある: ${abs}`)
  if (!specIds(read(abs)).length) throw fail(`--spec に仕様の ID（SP-<英大文字>-<数>）が無い: ${rel}`)
  return rel
}
const specText = (L) => read(path.join(L.repo, L.spec))
// 受け持つ基準の id。段の流れでは仕様の ID、mode の流れでは goal の基準・制約。
const coversOf = (L) => (L.spec ? specIds(specText(L)) : coverIdsOf(L))
function testDesignOf(stateArg) {
  const td = readContract(stateArg, KIND.TEST_DESIGN)
  if (!td) throw fail('テストの設計の契約（out/test/test-design.json）が無い（段の流れでは test の段が先に書く）')
  return td
}
// 開いている指摘（ledger の openFindings）。台帳に写さず、読むたびに黒板から導く。
function findingsOf(stateArg, L) {
  const todo = L.stage ? readTodo(stateArg) : null
  if (!todo) return []
  return openFindings(todo, readFindings(stateArg), L.stage).map((f) => ({ key: f.key, layer: f.layer, severity: f.severity, claim: f.claim, path: f.path, quote: f.quote }))
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = path.resolve(need(o, 'repo'))
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw fail(`--repo がディレクトリでない: ${repo}`)
  const mode = o.mode || 'create'
  if (!['create', 'update'].includes(mode)) throw fail(`--mode は create か update: ${mode}`)

  const goal = loadGoalContract(stateArg)
  const stage = stageOf(o)
  const loomCall = loomCallOf(o)
  const spec = o.spec === undefined ? null : specOf(repo, o.spec)
  if (spec) testDesignOf(stateArg)

  const inputs = arr(o.input).map((p) => {
    const abs = path.resolve(p)
    if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`--input が読めない: ${abs}`)
    return abs
  })
  const targets = arr(o.target).map((p) => {
    const abs = path.resolve(p)
    if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`--target が読めない: ${abs}`)
    return abs
  })
  let baseline = null
  if (o.baseline !== undefined) {
    const abs = path.resolve(o.baseline)
    if (!existsSync(abs) || statSync(abs).isDirectory()) throw fail(`--baseline が読めない: ${abs}`)
    baseline = abs
  }
  // 仕様は方式設計の入力でもある（読んだ証拠の引用を照らす）。
  if (spec && !inputs.includes(path.join(repo, spec))) inputs.push(path.join(repo, spec))
  const roles = rolesOf(o)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
    max_unit_rounds: o['max-unit-rounds'] !== undefined ? posInt(o['max-unit-rounds'], 'max-unit-rounds') : DEFAULT_CONFIG.max_unit_rounds,
  }

  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = newLedger({ goal, repo, mode, inputs, targets, baseline, spec, roles, config })
    if (stage) L.stage = stage
    if (loomCall) L.loom_call = loomCall
    H.init(L)
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'design-cli.mjs')
    return { ok: true, state: path.resolve(stateArg), goal_version: goal.version }
  })
}

// ---------------- 波の組み立て ----------------
function unitBytesOf(L, u, renderedDocs) {
  let sum = Buffer.byteLength(renderedDocs[`${u.id}.md`] || '', 'utf8')
  for (const rel of arr(u.paths)) {
    const abs = path.join(L.repo, rel)
    try { if (existsSync(abs) && !statSync(abs).isDirectory()) sum += statSync(abs).size } catch { /* ignore */ }
  }
  return Math.max(1, sum)
}

function batchesOf(L, units) {
  const rendered = renderDesign(L)
  const cap = lineOf(L.roles, ['unit_designer'])
  return packUnitsTo(units, (u) => unitBytesOf(L, u, rendered), cap)
}

function stageRows(L, d, inCallRows = 0) {
  const left = Math.max(0, L.config.max_agents_total - (L.agents.length + inCallRows))
  if (left < 1) return []
  if (d.step === 'arch') {
    const r = L.roles.architect
    return [{ id: 'a1', role: 'architect', model: r.model, effort: r.effort, stage: 'arch' }]
  }
  if (d.step === 'spec') {
    const r = L.roles.unit_designer
    const need = unitList(L).filter((u) => u.need_design)
    const batches = batchesOf(L, need)
    const n = Math.min(left, C.LIMITS.maxAgents - inCallRows, Math.max(1, batches.length))
    return Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, role: 'unit_designer', model: r.model, effort: r.effort, stage: 'spec' }))
  }
  return []
}

// 環境の失敗で止まった呼び出しの数え分を戻す（next と restart が同じ戻し方を使う）。
function unblock(L) {
  L.fail_streak = 0
  const et = L.env_tries || { arch: 0, units: {} }
  if (et.arch) L.arch_tries = Math.max(0, (L.arch_tries || 0) - et.arch)
  for (const [uid, n] of Object.entries(et.units || {})) {
    if (L.units[uid]) L.units[uid].tries = Math.max(0, (L.units[uid].tries || 0) - n)
  }
  L.env_tries = { arch: 0, units: {} }
  L.stopped = null
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (loadGoalContract(stateArg).version !== L.goal.version) throw fail('目標の版が設計の初期化時から変わった（新しい stateDir でやり直す）')
    if (L.pending) return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') unblock(L)
    syncRenderedDocs(H, L)
    const d = decide(L)
    if (d.stop) {
      let designFile = null
      if (d.stop === 'complete') {
        // 設計の写し（references/design.md「設計の写し」）: 描いた設計書を添付として out/design/docs/ へ先に写し、その指紋を契約に載せる。
        const files = Object.entries(renderDesign(L)).map(([name, md]) => H.attach(attachedDoc(name), md))
        H.writeContract(DESIGN_FILE, designContractOf(L, files))
        designFile = DESIGN_FILE
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      persist(H, L)
      return {
        stop: d.stop,
        reasons: d.reasons,
        ...(d.cause ? { cause: d.cause } : {}),
        ...(d.questions ? { questions: d.questions } : {}),
        ...(designFile ? { design_file: designFile } : {}),
      }
    }
    const rows = stageRows(L, d)
    if (!rows.length) {
      L.stopped = { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }
      persist(H, L)
      return { stop: 'limit', reasons: L.stopped.reasons }
    }
    L.wave_seq += 1
    const callId = `C${L.calls.length + 1}`
    const cli = H.writeLauncher(CLI_PATH, 'design-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    L.pending = {
      call_id: callId, step: d.step, wave_id: L.wave_seq, workers: rows,
      launched: [{ id: L.wave_seq, step: d.step, workers: rows }],
      next: null, taken: {}, done_tasks: {}, submitted: {}, touched: {},
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: [], args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    persist(H, L)
    return { step: d.step, call_id: callId, args, estimate_agents: rows.length }
  })
}

// ---------------- ingest / closeWave ----------------
const progressOf = () => 'accepted'

function closeWave(L, info = {}) {
  const P = L.pending
  if (!P) return
  const env = !!(info && info.env)
  if (!L.env_tries) L.env_tries = { arch: 0, units: {} }
  for (const [wid, taskIds] of Object.entries(P.taken || {})) {
    const done = new Set(P.done_tasks[wid] || [])
    const sub = new Set((P.submitted && P.submitted[wid]) || [])
    const touched = new Set((P.touched && P.touched[wid]) || [])
    for (const tid of taskIds) {
      if (done.has(tid) || sub.has(tid)) continue
      // spec の束でまだ query もしていない（手を付けていない）単位は試行に数えない。
      if (P.step === 'spec' && !touched.has(tid)) continue
      if (P.step === 'arch' && tid === 'arch') {
        L.arch_tries = (L.arch_tries || 0) + 1
        if (env) L.env_tries.arch = (L.env_tries.arch || 0) + 1
        addEvent(L, { stage: 'arch', kind: 'missing_arch', text: '方式設計が取ったまま提出されなかった' })
      } else if (P.step === 'spec' && L.units[tid] && L.units[tid].need_design) {
        L.units[tid].tries = (L.units[tid].tries || 0) + 1
        if (env) L.env_tries.units[tid] = (L.env_tries.units[tid] || 0) + 1
        addEvent(L, { stage: 'spec', kind: 'missing_spec', text: `単位 ${tid} の詳細設計が取ったまま提出されなかった`, unit: tid })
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
  P.taken = {}
  P.done_tasks = {}
  P.submitted = {}
  P.touched = {}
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
  syncRenderedDocs(H, L)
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
  if (P.next && P.next.step === d.step) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const rows = stageRows(L, d, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数上限に達した' }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: d.step, workers: rows }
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
      if (d.stop || d.step !== P.step) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)

      if (P.step === 'arch') {
        if (done.has('arch') || !L.need_arch) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
        P.taken[w.id] = ['arch']
        P.claims += 1
        return { ok: true, tasks: [{ id: 'arch', kind: 'arch', result_path: H.resultPath(P.call_id, w.id, 'arch') }], submit_cmd: sc }
      }

      if (P.step === 'spec') {
        const takenByOthers = new Set(Object.entries(P.taken || {}).filter(([k]) => k !== w.id).flatMap(([, vs]) => vs))
        const alreadyDone = new Set(Object.values(P.done_tasks || {}).flat())
        const avail = unitList(L).filter((u) => u.need_design && !done.has(u.id) && !alreadyDone.has(u.id) && !takenByOthers.has(u.id))
        if (!avail.length) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
        const batch = batchesOf(L, avail)[0] || [avail[0]]
        P.taken[w.id] = batch.map((u) => u.id)
        P.claims += 1
        return {
          ok: true,
          tasks: batch.map((u) => ({ id: u.id, kind: 'spec', result_path: H.resultPath(P.call_id, w.id, u.id) })),
          submit_cmd: sc,
        }
      }
      return { ok: true, done: true }
    },
  })
}

// ---------------- query ----------------
function cmdQuery(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const workerId = need(o, 'worker')
  const res = H.query(o, {
    validate,
    inputs: (L, P) => {
      const docsDir = docsDirOf(stateArg)
      const base = {
        mode: L.mode,
        repo: L.repo,
        goal: L.goal.text,
        items: L.goal.goal,
        criteria: L.goal.criteria,
        constraints: L.goal.constraints,
        decisions: L.goal.decisions,
        answers: arr(L.answers).map((a) => ({ ...a, question: (arr(L.human).find((h) => h.id === a.target) || {}).text })),
        hints: H.hints(),
        ...(L.stage ? { findings: findingsOf(stateArg, L) } : {}),
        ...(L.spec ? { spec: path.join(L.repo, L.spec), test_design: testDesignOf(stateArg).files.map((f) => ({ id: f.id, path: f.path, role: f.role, criteria: f.criteria })) } : {}),
      }
      if (P.step === 'arch') {
        if (taskId !== 'arch') throw fail(`arch の段に知らない task: ${taskId}`)
        return {
          ok: true,
          inputs: {
            ...base,
            input_paths: archInputsOf(L),
            cover_ids: coversOf(L),
            uncertainty_levels: uncertaintyLevels(),
            repro_ids: L.spec ? [] : reproIds(L.goal, readContract(need(o, 'state'), KIND.VERIFY_STATUS) || { symptom: [] }),
            baseline: L.baseline,
            previous: L.arch ? path.join(docsDir, ARCH_KEY) : null,
            causes: L.arch ? arr(L.arch_causes) : [],
          },
        }
      }
      if (P.step === 'spec') {
        const u = L.units[taskId]
        if (!u) throw fail(`存在しない単位の task: ${taskId}`)
        return {
          ok: true,
          inputs: {
            ...base,
            unit: unitFields(u),
            rows: rowIdsOf(L, u.id),
            architecture: path.join(docsDir, ARCH_KEY),
            input_paths: archInputsOf(L),
            premise_paths: premisePathsOf(L),
            baseline: L.baseline,
            previous: u.design_hash ? path.join(docsDir, `${u.id}.md`) : null,
            causes: arr(u.causes),
          },
        }
      }
      throw fail(`query に対応していない段: ${P.step}`)
    },
  })
  // 着手した担当だけを記録する（spec の未着手単位を closeWave で試行に数えないため）。
  H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    if (P && P.call_id === o.call) {
      const ts = (P.touched || (P.touched = {}))[workerId] || (P.touched[workerId] = [])
      if (!ts.includes(taskId)) {
        ts.push(taskId)
        H.save(L)
      }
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

      const reject = (problems, onDrop) => {
        addEvent(L, { stage: P.step, kind: 'rejected_output', text: problems.join(' / '), ref: taskId, ...(P.step === 'spec' ? { unit: taskId } : {}) })
        const dropped = onDrop()
        if (dropped) done.push(taskId)
        return { ok: false, problems, dropped }
      }

      const readText = makeReader(L)
      if (P.step === 'arch') {
        const ps = result === null
          ? [NO_RESULT]
          : submitArch(L, result, L.spec
            ? { coverIds: coversOf(L), inputs: archInputsOf(L), readText, isDir: makeIsDir(L), testPaths: testDesignOf(need(o, 'state')).files.map((f) => f.path) }
            : { coverIds: coverIdsOf(L), inputs: archInputsOf(L), readText, isDir: makeIsDir(L), invariantIds: invariantIds(L.goal), reproIds: reproIds(L.goal, readContract(need(o, 'state'), KIND.VERIFY_STATUS) || { symptom: [] }) })
        if (ps.length) {
          return reject(ps, () => {
            L.arch_tries = (L.arch_tries || 0) + 1
            return L.arch_tries >= MAX_ATTEMPTS
          })
        }
        H.removeContract(DESIGN_FILE)
        syncRenderedDocs(H, L)
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === 'spec') {
        const u = L.units[taskId]
        const ps = result === null
          ? [NO_RESULT]
          : submitSpec(L, taskId, result, { readable: premisePathsOf(L), readText })
        if (ps.length) {
          return reject(ps, () => {
            if (u) u.tries = (u.tries || 0) + 1
            return u ? u.tries >= MAX_ATTEMPTS : true
          })
        }
        H.removeContract(DESIGN_FILE)
        syncRenderedDocs(H, L)
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      throw fail(`submit に対応していない段: ${P.step}`)
    },
  })
}

// ---------------- rework / answer / dismiss / config / hint / status ----------------
function cmdRework(o) {
  let req = { arch: false, units: [], causes: {} }
  if (o.file) {
    const abs = path.resolve(o.file)
    if (!existsSync(abs)) throw fail(`--file が存在しない: ${abs}`)
    let parsed
    try { parsed = JSON.parse(read(abs)) } catch (e) { throw fail(`--file を JSON として読めない: ${e.message}`) }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw fail('--file は object である必要がある')
    req = { arch: !!parsed.arch, units: arr(parsed.units), causes: parsed.causes && typeof parsed.causes === 'object' ? parsed.causes : {} }
  } else {
    const layer = need(o, 'layer')
    if (!['arch', 'unit'].includes(layer)) throw fail(`--layer は arch か unit: ${layer}`)
    if (layer === 'arch') {
      req = { arch: true, units: [], causes: { arch: arr(o.cause) } }
    } else {
      const units = arr(o.unit)
      if (!units.length) throw fail('--layer unit には --unit が 1 つ以上要る')
      const causes = Object.fromEntries(units.map((u) => [u, arr(o.cause)]))
      req = { arch: false, units, causes }
    }
  }
  if (!req.arch && !req.units.length) throw fail('差し戻しの対象（arch または units）が 1 つも無い')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため rework できない')
    for (const id of req.units) if (!L.units[id]) throw fail(`存在しない単位: ${id}`)
    const r = applyRework(L, req)
    addEvent(L, { stage: 'rework', kind: 'rework_requested', text: `差し戻し: arch=${r.arch} units=[${r.touched.join(',')}]` })
    H.removeContract(DESIGN_FILE)
    persist(H, L)
    return { ok: true, ...r, cycle: L.cycle }
  })
}

function applyResolution(H, L, { id, kind, text }) {
  if (L.pending) throw fail(`未回収の呼び出し（pending）が開いているため ${kind} できない`)
  const answered = new Set(arr(L.answers).map((a) => a.target))
  if (id === 'attempts:arch') {
    L.arch_tries = 0
    L.answers.push({ target: id, kind, text })
  } else if (id.startsWith('attempts:')) {
    const uid = id.slice('attempts:'.length)
    if (!L.units[uid]) throw fail(`存在しない単位の id: ${id}`)
    L.units[uid].tries = 0
    L.answers.push({ target: id, kind, text })
  } else {
    if (!L.human.some((h) => h.id === id)) throw fail(`台帳に無い質問 id: ${id}`)
    if (answered.has(id)) throw fail(`既に回答済みの質問 id: ${id}`)
    if (id.startsWith('rounds:arch#')) {
      L.arch_rounds = 0
    } else if (id.startsWith('rounds:')) {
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
  if (o.replace !== undefined) {
    if (o.replace !== 'true') throw fail(`--replace は true だけを受ける: ${o.replace}`)
    return H.withLock(() => replaceAnswer(H, H.load(validate), { id, text }))
  }
  return H.withLock(() => applyResolution(H, H.load(validate), { id, kind: 'answer', text }))
}

// 答え済みの問いの答えを利用者が入れ直す（#330）。答えをもとに作った方式設計は古いので、方式設計を差し戻す（周が進み、新しい周の問いに古い答えは付かない）。
function replaceAnswer(H, L, { id, text }) {
  if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため --replace できない')
  const h = L.human.find((x) => x.id === id)
  const prev = arr(L.answers).findIndex((a) => a.target === id)
  if (!h || prev < 0) throw fail(`答え済みの質問 id でない: ${id}`)
  const was = L.answers[prev]
  L.answers[prev] = { target: id, kind: 'answer', text }
  // 方式設計を作り直すので、前の周の答えの無い問い（value・experiment）は新しい周が出し直す。残すと古い問いが開いたまま、experiments にも残る。
  const answeredIds = new Set(L.answers.map((a) => a.target))
  const closed = L.human.filter((x) => x.kind && !answeredIds.has(x.id)).map((x) => x.id)
  L.human = L.human.filter((x) => !x.kind || answeredIds.has(x.id))
  // 閉じた問いの id を残す。verify の結果は周をまたいで契約に残るので、後で届いた前の周の結果を experiment が黙って飛ばす目印にする。
  L.closed_human = [...new Set([...arr(L.closed_human), ...closed])]
  for (const cid of closed) addEvent(L, { stage: 'answer', kind: 'question_closed', text: `${cid}: ${id} の入れ直しで方式設計を作り直すため、答えの無いまま閉じた`, ref: cid })
  const r = applyRework(L, { arch: true, causes: { arch: [`利用者が ${id} の答えを入れ直した`] } })
  H.removeContract(DESIGN_FILE)
  addEvent(L, { stage: 'answer', kind: 'human_answer', text: `${id}: ${text}（入れ直し。前は ${was.by || 'user'} の ${was.text}）`, ref: id })
  const ev = L.events.at(-1)
  persist(H, L)
  H.log({ kind: 'answer', decision: logDecision(`answer ${id}: ${text}（入れ直し。前は ${was.by || 'user'} の ${was.text}）`), pointers: [`id:${ev.id}`] })
  if (closed.length) H.log({ kind: 'answer', decision: logDecision(`answer ${id} の入れ直しで答えの無い問い ${closed.join(', ')} を閉じた（新しい周が出し直す）`), pointers: [`id:${ev.id}`] })
  return { ok: true, id, replaced: true, arch: r.arch, cycle: L.cycle, closed }
}

// 判断ログの 1 行は 200 字で切るので、答えと根拠（後で追う手がかり）を先頭に置き、長い問いと観測を後ろへ回す。
function experimentLine(id, option, evidence, question, observed) {
  const paths = arr(evidence).map((e) => e.path)
  let shown = ''
  let n = 0
  for (const x of paths) {
    const next = shown ? `${shown}, ${x}` : x
    if ([...next].length > 80 && n > 0) break
    shown = next
    n += 1
  }
  const rest = paths.length - n
  return `experiment ${id} → ${option}（根拠: ${shown}${rest > 0 ? ` ほか ${rest} 件` : ''}）: ${question}（観測: ${observed}）`
}

// verify の実験の結果（out/verify/experiments.json）を台帳へ入れる（#330）。答えは根拠つき（by: 'experiment'）で、判断ログに残す。
function cmdExperiment(o) {
  const stateArg = need(o, 'state')
  const results = readContract(stateArg, KIND.EXPERIMENT_RESULTS)
  if (!results) throw fail('verify の実験の結果（out/verify/experiments.json）が無い')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため experiment を入れられない')
    const r = applyExperimentResults(L, results.results)
    const logs = []
    for (const a of r.applied) {
      const h = L.human.find((x) => x.id === a.id)
      const ans = L.answers.find((x) => x.target === a.id)
      addEvent(L, { stage: 'experiment', kind: 'human_answer', text: `${a.id}: ${a.option}（実験で決めた）`, ref: a.id })
      logs.push({ ev: L.events.at(-1).id, decision: experimentLine(a.id, a.option, ans.evidence, h ? h.text : '', ans.observed) })
    }
    for (const id of r.undecided) {
      const why = r.rejected.find((x) => x.id === id)
      addEvent(L, { stage: 'experiment', kind: 'experiment_undecided', text: `${id}: ${why ? `結果を答えにできない（${why.reason}）ので` : '動かしても決まらなかったので'}利用者へ返す`, ref: id })
    }
    if (r.applied.length || r.undecided.length) L.stopped = null
    persist(H, L)
    for (const l of logs) H.log({ kind: 'answer', decision: logDecision(l.decision), pointers: [`id:${l.ev}`] })
    return { ok: true, applied: r.applied.map((a) => a.id), undecided: r.undecided, skipped: r.skipped, rejected: r.rejected }
  })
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

// ---------------- restart / check（段の流れ） ----------------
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

// 子の止まりを外し、--loom-call を status に書き、方式設計から作り直す。作り直しの原因は --stage の開いている指摘で、役の query が読む。
// rework と違ってやり直しの回数を数えない（段の流れの上限は loom の段の 2 周）。
function cmdRestart(o) {
  const stateArg = need(o, 'state')
  const stage = stageOf(o)
  const loomCall = loomCallOf(o)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (!L.spec) throw fail('restart は --spec で始めた台帳（段の流れ）だけが受ける（mode の流れは rework）')
    if (loadGoalContract(stateArg).version !== L.goal.version) throw fail('目標の版が設計の初期化時から変わった（新しい stateDir でやり直す）')
    testDesignOf(stateArg)
    dropPending(L)
    unblock(L)
    L.need_arch = true
    L.arch_tries = 0
    L.arch_causes = []
    L.stage = stage
    L.loom_call = loomCall
    L.cycle += 1
    addEvent(L, { stage: 'restart', kind: 'restarted', text: `restart で方式設計から作り直す${loomCall ? `（${loomCall}）` : ''}` })
    H.removeContract(DESIGN_FILE)
    persist(H, L)
    return { ok: true, cycle: L.cycle }
  })
}

// 段に結んだ手がかりで、呼び出しの項の check（units）の記録を書く。呼び出しの項に無い id は ledger の前に拒む。
function cmdCheck(o) {
  const stateArg = need(o, 'state')
  const call = loomCallOf({ 'loom-call': need(o, 'loom-call') })
  const S = openLedger(import.meta.url, stateArg, { stage: need(o, 'stage') })
  const todo = readTodo(stateArg)
  if (!todo) throw fail('todo が無い（段の流れの外では check を流さない）')
  const run = readContract(stateArg, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
  const item = run && run.calls.find((c) => c.id === call)
  if (!item) throw fail(`呼び出し ${call} が run ${todo.run} の LOOM_RUN.calls に無い`)
  const L = ledgerOf(o).load(validate)
  if (!L.spec) throw fail('check は --spec で始めた台帳（段の流れ）だけが受ける')
  const design = readContract(stateArg, KIND.DESIGN)
  if (!design) throw fail('設計の契約（out/design/design.json）が無い')
  const checks = { units: () => unitsFindings(design, testDesignOf(stateArg), specText(L)) }
  if (!Object.hasOwn(checks, item.check)) throw fail(`呼び出し ${call} の check ${item.check} は design の検査でない（${Object.keys(checks).join('・')}）`)
  const findings = checks[item.check]()
  S.writeFindings({ call, method: 'machine', findings })
  return { ok: true, call, check: item.check, findings: findings.length }
}

function cmdHint(o) {
  return { ok: true, id: ledgerOf(o).addHint(need(o, 'text')) }
}

function cmdStatus(o) {
  const H = ledgerOf(o)
  return statusOf(H.load(validate))
}

const COMMANDS = {
  init: cmdInit, next: cmdNext, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit,
  rework: cmdRework, restart: cmdRestart, check: cmdCheck, experiment: cmdExperiment, answer: cmdAnswer, dismiss: cmdDismiss, config: cmdConfig, hint: cmdHint, status: cmdStatus,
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
