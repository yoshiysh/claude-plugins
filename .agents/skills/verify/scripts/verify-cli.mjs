// verify の CLI（references/design.md）。check の shell なし実行、通しの実行と証拠照合、振る舞いの指摘の再現を行い out/verify/status.json を出力する。
// 台帳・契約・ログ・証拠の読み書きは ledger の API だけを使う（INV-1・INV-2・INV-3）。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, MAX_ATTEMPTS, addEvent, hashFiles, listContracts, openLedger, outsideChanges, readContract, submitCmd,
} from '../../ledger/scripts/api.mjs'
import {
  C, CHECK_TIMEOUT_MS, DEFAULT_CONFIG, addReproFindings, arr, decide, ledgerProblems, newLedger, parseCheckArgv,
  reproTodo, statusOf, submitE2e, submitRepro, syncDesignInfo,
} from './verify-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'

const FLAGS = {
  init: ['state', 'repo', 'mode', 'check', 'phase', 'file', 'roles', 'max-agents-total'],
  next: ['state'],
  'run-checks': ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  repro: ['state', 'phase', 'file'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
}
const REPEAT = new Set(['check'])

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
const evidenceDirOf = (stateArg) => path.join(path.resolve(stateArg), 'verify', 'evidence')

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

function implKeyOf(L) {
  if (!arr(L.all_owned).length) return null
  const abs = watchedAbs(L)
  const hs = hashFiles(abs)
  const relMap = Object.fromEntries(L.all_owned.map((rel, i) => [rel, hs[abs[i]]]))
  return createHash('sha256').update(C.canon({ design_version: L.design_version, files: relMap })).digest('hex').slice(0, 16)
}

function syncState(L, stateArg) {
  const design = readContract(stateArg, KIND.DESIGN)
  syncDesignInfo(L, design)
  L.impl_key = implKeyOf(L)
}

function loadFindingsFromSource(stateArg, o) {
  if (o.file) {
    const abs = path.resolve(o.file)
    if (!existsSync(abs)) throw fail(`--file が存在しない: ${abs}`)
    let parsed
    try { parsed = JSON.parse(read(abs)) } catch (e) { throw fail(`--file を JSON として読めない: ${e.message}`) }
    if (Array.isArray(parsed)) return parsed
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.findings)) return parsed.findings
    throw fail('--file は指摘の配列または { findings: [...] } である必要がある')
  }
  if (o.phase) {
    if (!/^[a-z0-9_-]+$/.test(o.phase)) throw fail(`--phase が不正な名前: ${o.phase}`)
    const st = readContract(stateArg, KIND.AUDIT_STATUS, { file: `status-${o.phase}.json` })
    if (!st) throw fail(`指定された audit 契約（out/audit/status-${o.phase}.json）が無い`)
    return arr(st.findings && st.findings.confirmed)
  }
  const all = listContracts(stateArg, KIND.AUDIT_STATUS)
  return all.flatMap((entry) => arr(entry.data && entry.data.findings && entry.data.findings.confirmed))
}

function makeEvidenceChecker(H) {
  return (rel) => {
    try {
      const txt = H.readOwn(rel, { noFollow: true })
      if (!txt || !txt.trim()) return { ok: false, why: 'ファイルが空' }
      return { ok: true }
    } catch {
      return { ok: false, why: 'ファイルが存在しないか読めない（symlink を含む）' }
    }
  }
}

function buildWave(L, step, inCallRows = 0) {
  const left = Math.max(0, L.config.max_agents_total - (L.agents.length + inCallRows))
  if (left < 1 || C.LIMITS.maxAgents - inCallRows < 1) return { rows: [], plan: {} }
  const r = L.roles.runner
  if (step === 'e2e') {
    const wid = 'r1'
    return { rows: [{ id: wid, role: 'runner', model: r.model, effort: r.effort, stage: 'e2e' }], plan: { [wid]: ['e2e'] } }
  }
  if (step === 'repro') {
    const todo = reproTodo(L)
    if (!todo.length) return { rows: [], plan: {} }
    const wid = 'r1'
    return { rows: [{ id: wid, role: 'runner', model: r.model, effort: r.effort, stage: 'repro' }], plan: { [wid]: todo.map((f) => f.id) } }
  }
  return { rows: [], plan: {} }
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = path.resolve(need(o, 'repo'))
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw fail(`--repo がディレクトリでない: ${repo}`)
  const mode = o.mode || 'full'
  if (!['full', 'repro'].includes(mode)) throw fail(`--mode は full か repro: ${mode}`)
  const checks = arr(o.check).map((raw, i) => parseCheckArgv(raw, i))
  const roles = rolesOf(o)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
  }
  const findings = mode === 'repro' || o.phase || o.file ? loadFindingsFromSource(stateArg, o) : []
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = newLedger({ mode, repo, checks, roles, config })
    syncState(L, stateArg)
    const added = addReproFindings(L, findings)
    H.init(L)
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'verify-cli.mjs')
    return { ok: true, state: path.resolve(stateArg), mode, checks: checks.length, repro_queued: added.length }
  })
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) {
      if (L.pending.step === 'checks') {
        syncState(L, stateArg)
        if (L.pending.key === L.impl_key) return { step: 'checks', checks: L.checks }
        // next 後に実装ファイルが変わった場合は古い checks 待ちを破棄して新しい impl_key でやり直す。
        L.pending = null
      } else {
        return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
      }
    } else {
      syncState(L, stateArg)
    }

    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') {
      L.fail_streak = 0
      for (const [tid, n] of Object.entries(L.env_tries || {})) {
        if (tid === 'e2e') L.e2e_tries = Math.max(0, (L.e2e_tries || 0) - n)
        else if (L.repro_tries[tid] !== undefined) L.repro_tries[tid] = Math.max(0, (L.repro_tries[tid] || 0) - n)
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

    if (d.step === 'checks') {
      L.pending = { call_id: 'checks', step: 'checks', wave_id: 1, key: L.impl_key }
      L.stopped = null
      persist(H, L)
      return { step: 'checks', checks: L.checks }
    }

    const { rows, plan } = buildWave(L, d.step)
    if (!rows.length) {
      L.stopped = { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }
      persist(H, L)
      return { stop: 'limit', reasons: L.stopped.reasons }
    }
    L.wave_seq += 1
    const callId = `C${L.calls.length + 1}`
    const cli = H.writeLauncher(CLI_PATH, 'verify-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    L.pending = {
      call_id: callId, step: d.step, wave_id: L.wave_seq, workers: rows, plan,
      launched: [{ id: L.wave_seq, step: d.step, workers: rows }],
      next: null, taken: {}, done_tasks: {}, done_workers: [], submitted: {}, touched: {}, accepted_tasks: [],
      before: hashFiles(watchedAbs(L)),
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: [], args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    persist(H, L)
    return { step: d.step, call_id: callId, args, estimate_agents: rows.length }
  })
}

// ---------------- run-checks ----------------
function cmdRunChecks(o) {
  const H = ledgerOf(o)
  // 1) lock 内で pending と impl_key を確認し、実行対象を取り出してから lock を外す（長時間 check で lock を専有しない）。
  const plan = H.withLock(() => {
    const L = H.load(validate)
    if (!L.pending || L.pending.step !== 'checks') throw fail('流す check が無い（next が checks を返した後に流す）')
    if (implKeyOf(L) !== L.pending.key) {
      L.pending = null
      persist(H, L)
      throw fail('next の後に実装のファイルが変わった（next からやり直す）')
    }
    return { repo: L.repo, key: L.pending.key, checks: L.checks.map((c) => ({ id: c.id, argv: [...c.argv] })) }
  })

  // 2) lock の外で shell なし実行（spawnSync）。ログは key 再確認を通った後にだけ書き出す（拒否時に既存ログを上書きしない）。
  const rawRuns = []
  for (const c of plan.checks) {
    const r = spawnSync(c.argv[0], c.argv.slice(1), {
      cwd: plan.repo,
      encoding: 'utf8',
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    })
    const out = `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}`
    rawRuns.push({ id: c.id, argv: c.argv, code: r.status ?? -1, out })
  }

  // 3) 再度 lock を取って pending と impl_key を再確認し、変わっていなければログ書出と結果記録を行う。
  return H.withLock(() => {
    const L = H.load(validate)
    if (!L.pending || L.pending.step !== 'checks' || L.pending.key !== plan.key) {
      throw fail('check の実行中に台帳の pending が変わった（記録しない。next からやり直す）')
    }
    if (implKeyOf(L) !== plan.key) {
      L.pending = null
      persist(H, L)
      throw fail('check の実行中に実装のファイルが変わった（記録しない。next からやり直す）')
    }
    const results = []
    for (const r of rawRuns) {
      const logRel = `checks/${r.id}.log`
      H.writeOwn(logRel, r.out)
      results.push({ id: r.id, argv: r.argv, code: r.code, log: logRel })
      if (r.code !== 0) {
        addEvent(L, {
          stage: 'checks',
          kind: 'check_failed',
          text: `${r.id} ${JSON.stringify(r.argv)} が exit ${r.code} で失敗した（出力: ${logRel}。末尾: ${r.out.slice(-600).replace(/\s+/g, ' ')}）`,
        })
      }
    }
    const passed = results.every((r) => r.code === 0)
    L.checks_run = { key: plan.key, cycle: L.cycle, passed, results }
    L.pending = null
    L.stopped = null
    persist(H, L)
    return { ok: true, passed, results }
  })
}

// ---------------- ingest / closeWave ----------------
const progressOf = () => 'submits'

function closeWave(L, info = {}) {
  const P = L.pending
  if (!P) return
  const env = !!(info && info.env)
  if (!L.env_tries) L.env_tries = {}

  // 波終了時の repo 改変照合: 検証役が所有ファイルを改変していれば波内の受理結果を無効化する。
  const outAbs = outsideChanges(P.before || {}, new Set())
  if (outAbs.length) {
    const outRel = outAbs.map((a) => toRel(L.repo, a))
    addEvent(L, { stage: P.step, kind: 'write_outside', text: `検証中に repo のファイルを変更した: ${outRel.join(', ')}` })
    for (const tid of arr(P.accepted_tasks)) {
      if (P.step === 'e2e' && tid === 'e2e') {
        L.e2e_run = null
        L.e2e_tries = (L.e2e_tries || 0) + 1
      } else if (P.step === 'repro' && L.repro_results[tid]) {
        delete L.repro_results[tid]
        L.repro_tries[tid] = (L.repro_tries[tid] || 0) + 1
      }
    }
  }

  for (const [wid, taskIds] of Object.entries(P.taken || {})) {
    const done = new Set(P.done_tasks[wid] || [])
    const sub = new Set((P.submitted && P.submitted[wid]) || [])
    const touched = new Set((P.touched && P.touched[wid]) || [])
    for (const tid of taskIds) {
      if (done.has(tid) || sub.has(tid) || !touched.has(tid)) continue
      if (P.step === 'e2e') {
        if (!L.e2e_run || L.e2e_run.key !== L.impl_key) {
          L.e2e_tries = (L.e2e_tries || 0) + 1
          if (env) L.env_tries.e2e = (L.env_tries.e2e || 0) + 1
          addEvent(L, { stage: 'e2e', kind: 'verify_failed', text: '通しの実行が取ったまま提出されなかった' })
        }
      } else if (P.step === 'repro' && (!L.repro_results[tid] || L.repro_results[tid].key !== L.impl_key)) {
        L.repro_tries[tid] = (L.repro_tries[tid] || 0) + 1
        if (env) L.env_tries[tid] = (L.env_tries[tid] || 0) + 1
        addEvent(L, { stage: 'repro', kind: 'verify_failed', text: `指摘 ${tid} の再現が取ったまま提出されなかった`, ref: tid })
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
  P.accepted_tasks = []
  P.before = hashFiles(watchedAbs(L))
  P.claims = 0
  P.submits = 0
  P.accepted = 0
  P.launched.push({ id: P.wave_id, step: P.step, workers: P.workers })
  P.next = null
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  H.withLock(() => {
    const cur = H.load(validate)
    if (cur.pending && cur.pending.step === 'checks') throw fail('checks は ingest ではなく run-checks で実行する')
  })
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
  if (d.stop || d.step === 'checks') return { halt: true, halt_kind: 'stop', reason: (d.reasons && d.reasons[0]) || d.stop || d.step }
  if (P.next) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const { rows, plan } = buildWave(L, d.step, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数上限に達した' }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: d.step, workers: rows, plan }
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
      if (d.stop || d.step === 'checks') return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const planned = arr((P.plan || {})[w.id]).filter((id) => {
        if (done.has(id)) return false
        if (P.step === 'e2e') return !L.e2e_run || L.e2e_run.key !== L.impl_key
        if (P.step === 'repro') return !L.repro_results[id] || L.repro_results[id].key !== L.impl_key
        return false
      })
      if (!planned.length) {
        const dw = P.done_workers || (P.done_workers = [])
        if (!dw.includes(w.id)) dw.push(w.id)
        const allDone = arr(P.workers).every((x) => dw.includes(x.id))
        return allDone ? { ok: true, done: true, ...nextWaveOrHalt(L, P) } : { ok: true, done: true }
      }

      P.taken[w.id] = planned
      P.claims += 1
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)
      return {
        ok: true,
        tasks: planned.map((id) => ({ id, kind: P.step, result_path: H.resultPath(P.call_id, w.id, id) })),
        submit_cmd: sc,
      }
    },
  })
}

// ---------------- query ----------------
function cmdQuery(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const workerId = need(o, 'worker')
  const evidenceDir = evidenceDirOf(stateArg)
  const res = H.query(o, {
    validate,
    inputs: (L) => {
      const P = L.pending
      if (P && P.step === 'e2e') {
        if (taskId !== 'e2e') throw fail(`e2e 段の task は e2e のみ: ${taskId}`)
        return {
          ok: true,
          inputs: {
            repo: L.repo,
            evidence_dir: evidenceDir,
            design: { version: L.design_version, arch_file: L.arch_file, units: L.units },
            checks: L.checks_run,
            answers: arr(L.answers),
            hints: H.hints(),
          },
        }
      }
      const finding = arr(L.repro_queue).find((f) => f.id === taskId)
      if (!finding) throw fail(`再現キューに無い task: ${taskId}`)
      return {
        ok: true,
        inputs: {
          repo: L.repo,
          evidence_dir: evidenceDir,
          finding,
          design: { version: L.design_version, arch_file: L.arch_file, units: L.units },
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
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const evidenceDir = evidenceDirOf(stateArg)
  const checkEvidence = makeEvidenceChecker(H)
  return H.submit({ call: need(o, 'call'), worker: need(o, 'worker'), task: taskId }, {
    validate,
    accept: (L, P, w, result) => {
      const taken = P.taken[w.id] || []
      const done = P.done_tasks[w.id] || (P.done_tasks[w.id] = [])
      if (!taken.includes(taskId) || done.includes(taskId)) throw fail(`取っていないか出し終えた担当の提出: ${taskId}`)
      P.submits += 1
      const sub = (P.submitted || (P.submitted = {}))[w.id] || (P.submitted[w.id] = [])
      if (!sub.includes(taskId)) sub.push(taskId)

      const outAbs = outsideChanges(P.before || {}, new Set())
      const outside = outAbs.map((a) => toRel(L.repo, a))
      if (outside.length) {
        addEvent(L, { stage: P.step, kind: 'write_outside', text: `検証中に repo のファイルを変更した: ${outside.join(', ')}`, ref: taskId })
      }

      let ps
      if (result === null) {
        ps = [NO_RESULT]
      } else if (outside.length) {
        ps = [`検証中に repo のファイルを変更した: ${outside.join(', ')}`]
      } else if (P.step === 'e2e') {
        ps = submitE2e(L, result, { evidenceDir, checkEvidence })
      } else if (P.step === 'repro') {
        ps = submitRepro(L, taskId, result, { evidenceDir, checkEvidence })
      } else {
        throw fail(`submit に対応していない段: ${P.step}`)
      }

      if (ps.length) {
        addEvent(L, { stage: P.step, kind: 'rejected_output', text: ps.join(' / '), ref: taskId })
        let tries
        if (P.step === 'e2e') {
          L.e2e_tries = (L.e2e_tries || 0) + 1
          tries = L.e2e_tries
        } else {
          L.repro_tries[taskId] = (L.repro_tries[taskId] || 0) + 1
          tries = L.repro_tries[taskId]
        }
        const dropped = tries >= MAX_ATTEMPTS
        if (dropped) done.push(taskId)
        return { ok: false, problems: ps, dropped }
      }
      if (!arr(P.accepted_tasks).includes(taskId)) (P.accepted_tasks || (P.accepted_tasks = [])).push(taskId)
      done.push(taskId)
      P.accepted += 1
      return { ok: true, problems: [], dropped: false }
    },
  })
}

// ---------------- repro / answer / dismiss / config / hint / status ----------------
function cmdRepro(o) {
  const stateArg = need(o, 'state')
  const findings = loadFindingsFromSource(stateArg, o)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail('未回収の呼び出し（pending）が開いているため repro を追加できない')
    syncState(L, stateArg)
    const added = addReproFindings(L, findings)
    if (added.length) {
      L.cycle += 1
      L.stopped = null
      addEvent(L, { stage: 'repro', kind: 'repro_queued', text: `再現対象の指摘を追加: [${added.join(',')}]` })
      persist(H, L)
    }
    return { ok: true, added, total: L.repro_queue.length }
  })
}

function applyResolution(H, L, { id, kind, text }) {
  if (L.pending) throw fail(`未回収の呼び出し（pending）が開いているため ${kind} できない`)
  if (!id.startsWith('attempts:')) throw fail(`台帳に無い質問 id: ${id}`)
  const tid = id.slice('attempts:'.length)
  if (tid === 'e2e') {
    L.e2e_tries = 0
  } else if (arr(L.repro_queue).some((f) => f.id === tid)) {
    L.repro_tries[tid] = 0
  } else {
    throw fail(`存在しない担当の id: ${id}`)
  }
  L.answers.push({ target: id, kind, text })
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
    if (o['max-agents-total'] === undefined) throw fail('変更する設定（--max-agents-total）が無い')
    L.config.max_agents_total = posInt(o['max-agents-total'], 'max-agents-total')
    const changed = `max_agents_total=${L.config.max_agents_total}`
    L.stopped = null
    addEvent(L, { stage: 'config', kind: 'config_updated', text: changed })
    const ev = L.events.at(-1)
    persist(H, L)
    H.log({ kind: 'limit', decision: logDecision(`config ${changed}`), pointers: [`id:${ev.id}`] })
    return { ok: true, config: L.config }
  })
}

function cmdHint(o) { return { ok: true, id: ledgerOf(o).addHint(need(o, 'text')) } }
function cmdStatus(o) { return statusOf(ledgerOf(o).load(validate)) }

const COMMANDS = {
  init: cmdInit, next: cmdNext, 'run-checks': cmdRunChecks, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit,
  repro: cmdRepro, answer: cmdAnswer, dismiss: cmdDismiss, config: cmdConfig, hint: cmdHint, status: cmdStatus,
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
