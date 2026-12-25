// verify の CLI（references/design.md）。check の shell なし実行、通しの実行と証拠照合、テストの検出力（実装の前の実行と変異）、
// 振る舞いの指摘の再現を行い out/verify/status.json を出力する。
// 台帳・契約・ログ・証拠の読み書きは ledger の API だけを使う（INV-1・INV-2・INV-3）。
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, MAX_ATTEMPTS, STAGE_IDS, addEvent, afterFile, assignTests, beforeFile, findingsFile, followupsFile, hashFiles, listContracts, openLedger, outsideChanges, pinSets, readAttached, readContract, runTest, stageReadsTestDesign, submitCmd, testDesignAsDesign, testDesigned, unitInvariants,
} from '../../ledger/scripts/api.mjs'
import {
  C, CHECK_TIMEOUT_MS, NO_EXIT_CODE, NO_JUNIT, DEFAULT_CONFIG, addExperimentItems, addReproFindings, addStageItems, addSymptomItems, afterFilesOf, afterRecord, arr, beforeFindings, beforeSource, beforeUnconfirmed, caseRows, checksOf, decide, dropPlan, experimentResultsOf, failedCaseRows, fullFindings, junitCases, ledgerProblems, measureSpecs, newLedger, numericInputs, parseArgv, parseCheckArgv,
  dropUnpassed, powerPending, readFrom, reasonsTodo, recordAfter, recordBase, reproKeyOf, reproTodo, setStageDefinitions, stageOutcome, statusOf, submitE2e, submitPower, submitRepro, switchedTests, syncDesignInfo, syncGoalInfo, syncTests, testPinProblem, testsHashOf, withTestCheck,
} from './verify-core.mjs'
import { parseMeasure, parseSample } from './numeric.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'
// 役を起動せず scripts だけが流す段。
const SCRIPT_STEPS = ['checks', 'before', 'after', 'mutants', 'measure']
// テストの argv を流す写しの置き場（自分の置き場からの相対）。
const WORK = 'work'
// 実装前の repo の写しの置き場。黒板に 1 つだけで、run や入りをまたいで使う（references/design.md「段の実装の前の実行」）。
const PRE_IMPL = 'pre-impl'

const FLAGS = {
  init: ['state', 'repo', 'mode', 'check', 'test', 'measure', 'phase', 'file', 'roles', 'max-agents-total'],
  'run-measure': ['state'],
  next: ['state'],
  'run-checks': ['state'],
  'run-tests': ['state'],
  before: ['state'],
  full: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  repro: ['state', 'phase', 'file'],
  symptom: ['state', 'measure'],
  experiment: ['state'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
  'stage-repro': ['state', 'repo', 'stage', 'run', 'entry', 'round', 'key'],
  'stage-before': ['state', 'repo', 'stage', 'run', 'entry', 'round', 'test'],
  'stage-full': ['state', 'repo', 'stage', 'run', 'entry', 'round', 'check', 'test', 'measure'],
  'write-findings': ['state', 'check', 'stage', 'run', 'entry', 'round', 'key'],
}
// 繰り返せる引数。write-findings の --check は 1 つだけ受ける。
const REPEAT = { init: ['check'], 'stage-full': ['check'] }

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (arr(REPEAT[command]).includes(m[1])) (o[m[1]] || (o[m[1]] = [])).push(argv[i + 1])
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
// 実験の結果の契約（#330）。実験の項目があるときだけ、今の鍵の結果の行を書き直す。
const EXPERIMENTS_FILE = 'experiments.json'
const writeStatus = (H, L) => {
  H.writeContract(STATUS_FILE, statusOf(L))
  if (arr(L.repro_queue).some((f) => f.origin === 'experiment')) H.writeContract(EXPERIMENTS_FILE, { schema: 1, results: experimentResultsOf(L) })
}
// design の status の experiments（答えも undecided も無い experiment の問い）。
const experimentsOfDesign = (stateArg) => {
  const st = readContract(stateArg, KIND.DESIGN_STATUS)
  return st ? arr(st.experiments) : []
}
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
  return createHash('sha256').update(C.canon({ design_version: L.design_version, files: relMap, ...(L.boundary_test ? { boundary_test: L.boundary_test.hash } : {}) })).digest('hex').slice(0, 16)
}

// 台帳の選んだ設計と、その単位の id に結んだ test の status。単位の id は 2 つの設計で別のものを指すので、実装の設計には path で結び直す。
function readDesigns(L, stateArg) {
  const testDesign = readContract(stateArg, KIND.TEST_DESIGN)
  const tests = readContract(stateArg, KIND.TEST_STATUS)
  if (L.reads_test_design) return { design: testDesignAsDesign(testDesign), tests }
  const design = readContract(stateArg, KIND.DESIGN)
  return { design, tests: assignTests(design ? design.units : [], testDesign, tests).status }
}

function syncState(L, stateArg) {
  const { design, tests } = readDesigns(L, stateArg)
  syncDesignInfo(L, design)
  syncGoalInfo(L, readContract(stateArg, KIND.GOAL))
  syncTests(L, tests)
  const implemented = readContract(stateArg, KIND.IMPLEMENT_STATUS)
  L.boundary_test = implemented ? implemented.boundary_test : null
  L.impl_key = implKeyOf(L)
}

// 実装の前の実行は、test の契約が complete になってから頼める。
function requireTestsDone(stateArg) {
  const st = readContract(stateArg, KIND.TEST_STATUS)
  if (!st || !st.stopped || st.stopped.stop !== 'complete') throw fail('test の契約（out/test/status.json）が無いか complete でない（test を終えてから流す）')
}

// 段の before は、テストの設計から書き終えた test の契約が、今のテストの設計の版であるときだけ流して記録する。
function requireStageTests(stateArg) {
  requireTestsDone(stateArg)
  const st = readContract(stateArg, KIND.TEST_STATUS)
  const design = readContract(stateArg, KIND.TEST_DESIGN)
  if (!testDesigned(st) || !design) throw fail('テストの設計（out/test/design.json）から始めた test の契約が無い（test を --design-from test で始める）')
  if (st.design_version !== design.version) throw fail('テストの設計が test の契約より新しい（test の next を complete まで回してから流す）')
}

// テストの設計から始めた黒板では、実装の設計を読む before・full を拒む。段の手は stage-before（実装前の写しで流す）と stage-full だけが受ける。
function refuseTestDesigned(stateArg, mode) {
  if (!testDesigned(readContract(stateArg, KIND.TEST_STATUS))) return
  throw fail(`テストの設計（out/test/design.json）から始めた黒板では ${mode} を流せない（実装の前の実行は stage-before、実装の後の実行は stage-full）`)
}

// 印はあるのに消された写しを、在るものとして扱わない。
function syncPreImpl(H, L) {
  if (L.pre_impl !== null && !H.ownExists(PRE_IMPL)) L.pre_impl = null
}
// 実装前の写しが無く、もう作れない（この黒板で実装が始まっている）ときの理由。
function preImplProblem(L, stateArg) {
  if (!L.reads_test_design || L.pre_impl !== null || !readContract(stateArg, KIND.IMPLEMENT_STATUS)) return null
  return '実装前の写し（verify/pre-impl）が無く、この黒板で実装が始まっている（out/implement/status.json がある）ので、実装の前の実行を確かめられない'
}

// repo のテストのファイル（test の契約の tests_hash の和）のうち、hash が契約と違う path。
function testsDrift(L) {
  const want = testsHashOf(L)
  const hs = hashFiles(want.map((x) => path.resolve(L.repo, x.path)))
  return want.filter((x) => hs[path.resolve(L.repo, x.path)] !== x.hash).map((x) => x.path)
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
  if (step === 'e2e' || step === 'power') {
    const wid = 'r1'
    return { rows: [{ id: wid, role: 'runner', model: r.model, effort: r.effort, stage: step }], plan: { [wid]: [step] } }
  }
  if (step === 'repro') {
    const todo = reproTodo(L)
    if (!todo.length) return { rows: [], plan: {} }
    const wid = 'r1'
    return { rows: [{ id: wid, role: 'runner', model: r.model, effort: r.effort, stage: 'repro' }], plan: { [wid]: todo.map((f) => f.id) } }
  }
  return { rows: [], plan: {} }
}

// --measure の JSON を goal の基準と照らして読む。無ければ空。
function readMeasure(o, stateArg) {
  if (o.measure === undefined) return []
  let raw
  try { raw = JSON.parse(read(path.resolve(o.measure))) } catch (e) { throw fail(`--measure を JSON として読めない: ${e.message}`) }
  const goal = readContract(stateArg, KIND.GOAL)
  if (!goal) throw fail('--measure は goal の契約（out/goal/goal.json）が要る（基準の id と結ぶ）')
  const pm = parseMeasure(raw, goal)
  if (pm.problems.length) throw fail(`--measure が不正: ${pm.problems.join(' / ')}`)
  return pm.specs
}

// ---------------- init ----------------
// 新しい台帳を置く口（init と、台帳の無い黒板での stage-repro）。
function initLedger(H, L, repo) {
  H.init(L, { repo })
  writeStatus(H, L)
  H.writeLauncher(CLI_PATH, 'verify-cli.mjs')
}

function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = path.resolve(need(o, 'repo'))
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw fail(`--repo がディレクトリでない: ${repo}`)
  const mode = o.mode || 'full'
  if (!['before', 'full', 'repro', 'symptom', 'experiment'].includes(mode)) throw fail(`--mode は before・full・repro・symptom・experiment のどれか: ${mode}`)
  if (mode === 'before' || mode === 'full') refuseTestDesigned(stateArg, mode)
  if (mode === 'before') requireTestsDone(stateArg)
  const test = o.test === undefined ? null : parseArgv(o.test, '--test')
  const checks = withTestCheck(arr(o.check).map(parseCheckArgv), test)
  const roles = rolesOf(o)
  const measure = readMeasure(o, stateArg)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
  }
  const findings = mode === 'repro' || o.phase || o.file ? loadFindingsFromSource(stateArg, o) : []
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = newLedger({ mode, repo, checks, test, roles, config, measure })
    syncState(L, stateArg)
    const added = addReproFindings(L, findings)
    if (mode === 'symptom') added.push(...addSymptomItems(L, readContract(stateArg, KIND.GOAL)))
    if (mode === 'experiment') added.push(...addExperimentItems(L, experimentsOfDesign(stateArg)))
    initLedger(H, L, repo)
    return { ok: true, state: path.resolve(stateArg), mode, checks: checks.length, test: !!test, repro_queued: added.length }
  })
}

// ---------------- next ----------------
const scriptStep = (L, step) => (step === 'checks' ? { step, checks: checksOf(L) } : { step })

function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) {
      if (SCRIPT_STEPS.includes(L.pending.step)) {
        syncState(L, stateArg)
        if (L.pending.key === L.impl_key) return scriptStep(L, L.pending.step)
        // next 後に実装ファイルが変わった場合は古い待ちを破棄して新しい impl_key でやり直す。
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
        else if (tid === 'power') L.power_tries = Math.max(0, L.power_tries - n)
        else if (L.repro_tries[tid] !== undefined) L.repro_tries[tid] = Math.max(0, (L.repro_tries[tid] || 0) - n)
      }
      L.env_tries = {}
      L.stopped = null
    }

    syncPreImpl(H, L)
    const next = decide(L)
    const noSnapshot = next.step === 'before' ? preImplProblem(L, stateArg) : null
    const d = noSnapshot ? { stop: 'blocked', cause: 'input', reasons: [noSnapshot] } : next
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

    if (SCRIPT_STEPS.includes(d.step)) {
      L.pending = { call_id: d.step, step: d.step, wave_id: 1, key: L.impl_key }
      L.stopped = null
      persist(H, L)
      return scriptStep(L, d.step)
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
    return { repo: L.repo, key: L.pending.key, checks: checksOf(L).map((c) => ({ id: c.id, argv: [...c.argv] })) }
  })

  // 2) lock の外で shell なし実行（runTest）。ログは key 再確認を通った後にだけ書き出す（拒否時に既存ログを上書きしない）。
  const rawRuns = []
  for (const c of plan.checks) {
    const r = runTest(c.argv, plan.repo, CHECK_TIMEOUT_MS)
    rawRuns.push({ id: c.id, argv: c.argv, code: r.code ?? NO_EXIT_CODE, out: r.out })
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

// ---------------- run-measure（#329。references/design.md「数値の判定（#329）」） ----------------
// 測定の argv を shell なしで 1 回流し、標準出力の最後の行を 1 回の実行に読む。
function measureOnce(argv, cwd) {
  const { code, stdout, out } = runTest(argv, cwd, CHECK_TIMEOUT_MS)
  return { sample: parseSample(code === null ? '' : stdout, code), out }
}
const measureLog = (rows) => rows.map((x) => `### ${x.side} #${x.i}: ${x.sample.failed ? `失敗（${x.sample.why}）` : JSON.stringify(x.sample)}\n${x.out.slice(-4000)}`).join('\n')

function cmdRunMeasure(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  const plan = H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    if (!P || P.step !== 'measure') throw fail('流す測定が無い（next が measure を返した後に流す）')
    syncState(L, stateArg)
    if (L.impl_key !== P.key) {
      L.pending = null
      persist(H, L)
      throw fail('next の後に実装のファイルが変わった（next からやり直す）')
    }
    L.test_seq += 1
    P.run = L.test_seq
    persist(H, L)
    const phase = L.mode === 'symptom' ? 'base' : 'after'
    const specs = L.measure.filter((m) => (phase === 'base' ? !L.numeric.base[m.criterion] || L.numeric.base[m.criterion].goal_version !== L.goal_version : !L.numeric.after[m.criterion] || L.numeric.after[m.criterion].key !== L.impl_key))
    return { phase, run: P.run, key: P.key, repo: L.repo, specs: specs.map((m) => ({ criterion: m.criterion, argv: [...m.argv], runs: m.runs, hasBase: !!L.numeric.base[m.criterion] && L.numeric.base[m.criterion].goal_version === L.goal_version })) }
  })

  // lock の外で、基準側は repo の写し（numeric/base）、変更後は repo の写し（numeric/after）を cwd にして流す。変更後の測定は両側を交互に流す。
  const results = {}
  try {
  if (plan.phase === 'base') {
    H.removeOwn('numeric/base')
    H.copyIn(plan.repo, 'numeric/base', { exclude: ['.git'] })
    for (const m of plan.specs) {
      const rows = []
      for (let i = 1; i <= m.runs; i++) rows.push({ side: 'base', i, ...measureOnce(m.argv, H.ownPath('numeric/base')) })
      results[m.criterion] = { rows }
    }
  } else {
    H.removeOwn('numeric/after')
    H.copyIn(plan.repo, 'numeric/after', { exclude: ['.git'] })
    for (const m of plan.specs) {
      const rows = []
      for (let i = 1; i <= m.runs; i++) {
        if (m.hasBase) rows.push({ side: 'base', i, ...measureOnce(m.argv, H.ownPath('numeric/base')) })
        rows.push({ side: 'after', i, ...measureOnce(m.argv, H.ownPath('numeric/after')) })
      }
      results[m.criterion] = { rows }
    }
  }
  } catch (e) {
    if (!(e instanceof LedgerError)) throw e
    throw fail(`repo を写せない: ${e.message}（repo の外を指す symlink か stateDir が repo の中。直して next から）`)
  }

  return H.withLock(() => {
    const L = H.load(validate)
    if (!L.pending || L.pending.run !== plan.run) throw fail('後から始めた run-measure か next が pending を置き換えた（記録しない。next から続ける）')
    syncState(L, stateArg)
    if (L.impl_key !== plan.key) {
      L.pending = null
      persist(H, L)
      throw fail('測定の実行中に repo の実装のファイルが変わった（記録しない。next からやり直す）')
    }
    const by = {}
    for (const [c, { rows }] of Object.entries(results)) {
      const log = `numeric/${plan.phase}-${c}.log`
      H.writeOwn(log, measureLog(rows))
      by[c] = plan.phase === 'base'
        ? { runs: rows.map((x) => x.sample), log }
        : { base: rows.some((x) => x.side === 'base') ? rows.filter((x) => x.side === 'base').map((x) => x.sample) : null, after: rows.filter((x) => x.side === 'after').map((x) => x.sample), log }
    }
    if (plan.phase === 'base') recordBase(L, by)
    else recordAfter(L, by)
    L.pending = null
    L.stopped = null
    persist(H, L)
    return { ok: true, step: 'measure', phase: plan.phase, criteria: Object.keys(by) }
  })
}

// ---------------- run-tests（#326。references/design.md「テストの検出力」） ----------------
const noCode = (end) => `終了コードが無い（${end}）`
// repo の 1 つのファイルを写しへ戻す。拒まれたら、どのファイルかを repo からの path で添える（1 つのファイルの copyIn は木の中の path を持たない）。
function restore(H, plan, rel) {
  try {
    H.copyIn(path.join(plan.repo, rel), `${plan.work}/${rel}`)
  } catch (e) {
    if (e instanceof LedgerError) throw new LedgerError(`${rel}: ${e.message}`, e.extra)
    throw e
  }
}

// 比べる元（before・after の共通の前半）: T を全て除いた写しを流し、読めない理由（0 以外か終了コードが無い。0 なら null）と stdout を返す。
function runBase(H, plan, exec) {
  for (const f of plan.T) H.removeOwn(`${plan.work}/${f.path}`)
  const base = exec('base')
  return { why: base.code !== 0 ? `比べる元（T を全て除いた写し）が${base.code === null ? noCode(base.end) : ' 0 以外で終わった'}` : null, stdout: base.stdout }
}

// 実装の前の実行: T を全て除いた写しを比べる元にし、T のファイルを 1 つずつ戻して流す。
// 期待は役割ごと（#327）: 固定のファイル（plan.pins）は 0 で、それ以外は 0 以外で ok: true。
// 段の before（plan.stage）は、ファイルごとのケースの行（rows）も JUnit XML から読む。
function runBefore(H, plan, exec) {
  const { why, stdout } = runBase(H, plan, exec)
  if (why) return { why, results: [] }
  const baseRows = plan.stage ? junitCases(stdout) : []
  if (!baseRows) return { why: `比べる元の ${NO_JUNIT}`, results: [] }
  const pins = new Set(plan.pins)
  const results = plan.T.map((f, i) => {
    restore(H, plan, f.path)
    const name = `f${i + 1}`
    const r = exec(name)
    H.removeOwn(`${plan.work}/${f.path}`)
    const ok = r.code === null ? null : pins.has(f.path) ? r.code === 0 : r.code !== 0
    const row = { unit: f.unit, path: f.path, hash: f.hash, code: r.code, log: name, ok, reason: null, end: r.end }
    if (!plan.stage) return row
    const read = junitCases(r.stdout)
    if (read) return { ...row, rows: caseRows(read, baseRows) }
    return { ...row, ok: null, end: r.end ?? NO_JUNIT, rows: null }
  })
  return { why: null, results }
}

// 実装の後の固定のファイル（#327）: T を全て除いた写しを比べる元にし、固定のファイルだけを 1 つずつ戻して流す。0 で ok: true。
function runAfter(H, plan, exec) {
  const { why } = runBase(H, plan, exec)
  if (why) return { why, results: [] }
  // 実装の後に通ることが期待のファイル: 固定のファイル（#327）と再現のファイル（#328）。
  const afters = new Set(plan.afters)
  const results = plan.T.filter((f) => afters.has(f.path)).map((f, i) => {
    restore(H, plan, f.path)
    const name = `p${i + 1}`
    const r = exec(name)
    H.removeOwn(`${plan.work}/${f.path}`)
    return { unit: f.unit, path: f.path, hash: f.hash, code: r.code, log: name, ok: r.code === null ? null : r.code === 0, end: r.end }
  })
  return { why: null, results }
}

// 変異: 変異を当てない写しを比べる元にし、変異ごとに当てて流し、落ちたらその単位の T を除いて流し直す。
function runMutants(H, plan, exec) {
  const base = exec('base')
  if (base.code !== 0) return { why: `変異を当てない写しが${base.code === null ? noCode(base.end) : ' 0 以外で終わった'}（写しが元と同じに動かない）`, results: [] }
  const results = plan.mutants.map((m, i) => {
    const rel = `${plan.work}/${m.path}`
    H.writeOwn(rel, H.readOwn(rel).replace(m.find, () => m.replace))
    const logs = [`m${i + 1}-1`]
    const first = exec(logs[0])
    const mine = plan.T.filter((f) => f.unit === m.unit)
    let verdict = 'unattributed'
    let end = first.end
    if (first.code === 0) verdict = 'survived'
    else if (first.code !== null && mine.length) {
      for (const f of mine) H.removeOwn(`${plan.work}/${f.path}`)
      logs.push(`m${i + 1}-2`)
      const second = exec(logs[1])
      end = second.end
      if (second.code === 0) verdict = 'killed'
      for (const f of mine) restore(H, plan, f.path)
    }
    restore(H, plan, m.path)
    return { unit: m.unit, path: m.path, why: m.why, verdict, logs, end: verdict === 'unattributed' ? end : null }
  })
  return { why: null, results }
}

// 段の before が、写しから除くファイル（これまでの版のテスト）、repo から重ねるファイル（そのうち今の版が使うもの）、写しの版を使うファイル
// （どの版もテストとして持たない test_uses。repo の版は実装が直していることがある）。それ以外の手では null。
function stageFilesOf(L, stateArg) {
  if (!L.reads_test_design) return null
  const past = readContract(stateArg, KIND.TEST_DESIGN).past_tests
  return { past, now: L.all_owned.filter((f) => past.includes(f)), kept: L.all_owned.filter((f) => !past.includes(f)) }
}
// 実装前の写しが無ければ作る。lock の中で写し、同時に始めた run-tests と同じ置き場へ書き合わない。
function takePreImpl(H, L, stateArg) {
  syncPreImpl(H, L)
  if (L.pre_impl !== null) return
  let why = preImplProblem(L, stateArg)
  if (!why) {
    try {
      H.removeOwn(PRE_IMPL)
      H.copyIn(L.repo, PRE_IMPL, { exclude: ['.git'] })
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e
      why = `実装前の写しを作れない: ${e.message}`
    }
  }
  if (why) {
    L.pending = null
    L.stopped = { stop: 'blocked', cause: 'input', reasons: [why] }
    persist(H, L)
    throw fail(why)
  }
  L.pre_impl = L.test_seq
}

function cmdRunTests(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  // 1) lock の中で、repo のテストのファイルが test の契約の指紋と同じで、impl_key が pending の鍵と同じことを照らし、
  //    この run-tests の番号を pending の run に置く（後から始めたものが勝つ。references/design.md「同時に流さない」）。
  const plan = H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    if (!P || !['before', 'after', 'mutants'].includes(P.step)) throw fail('流すテストが無い（next が before・after・mutants を返した後に流す）')
    syncState(L, stateArg)
    const drift = testsDrift(L)
    if (drift.length) {
      L.pending = null
      L.stopped = { stop: 'blocked', cause: 'input', reasons: [`テストのファイルが test の契約の指紋と違う: ${drift.join(', ')}`] }
      persist(H, L)
      throw fail(L.stopped.reasons[0])
    }
    if (L.impl_key !== P.key) {
      L.pending = null
      persist(H, L)
      throw fail('next の後に実装かテストのファイルが変わった（next からやり直す）')
    }
    L.test_seq += 1
    P.run = L.test_seq
    if (L.reads_test_design) takePreImpl(H, L, stateArg)
    persist(H, L)
    return { step: P.step, key: P.key, run: P.run, work: `${WORK}/${P.run}`, repo: L.repo, source: beforeSource(L), stage: stageFilesOf(L, stateArg), argv: L.test, tests_hash: testsHashOf(L), T: switchedTests(L), pins: pinSets(L.units).pins, afters: afterFilesOf(L.units), mutants: P.step === 'mutants' ? L.mutant_plan.mutants : [] }
  })

  // 2) lock の外で、自分より前の番号の写しだけを消し（消せなくても止めない）、.git を除いた repo を新しい番号の写しへ写して流す。
  //    後の番号の写しは、自分より後に始めた（記録する側の）run-tests が使っているので消さない。ログは記録の時に書く。
  const runs = []
  const cwd = H.ownPath(plan.work)
  const exec = (name) => {
    const r = runTest(plan.argv, cwd, CHECK_TIMEOUT_MS)
    runs.push({ name, ...r })
    return r
  }
  for (let k = 1; k < plan.run; k++) {
    try { H.removeOwn(`${WORK}/${k}`) } catch { /* 前の写しの掃除だけ。新しい番号の写しの結果に入らない */ }
  }
  let out
  try {
    H.copyIn(plan.stage ? H.ownPath(PRE_IMPL) : plan.repo, plan.work, { exclude: ['.git'] })
    if (plan.stage) {
      for (const f of plan.stage.past) H.removeOwn(`${plan.work}/${f}`)
      for (const f of plan.stage.now) restore(H, plan, f)
      const lost = plan.stage.kept.filter((f) => !H.ownExists(`${plan.work}/${f}`))
      if (lost.length) throw new LedgerError(`実装前の写しに test_uses のファイルが無い: ${lost.join(', ')}`)
    }
    out = ({ before: runBefore, after: runAfter, mutants: runMutants })[plan.step](H, plan, exec)
  } catch (e) {
    if (!(e instanceof LedgerError)) throw e
    out = { why: `repo を写せない: ${e.message}`, results: [] }
  }

  // 3) lock の中で、先に番号を、後に指紋を照らし直し、変わっていなければ 1 回で記録する。
  return H.withLock(() => {
    const L = H.load(validate)
    if (!L.pending || L.pending.run !== plan.run) {
      throw fail('後から始めた run-tests か next が pending を置き換えた（記録しない。next から続ける）')
    }
    // run は run-tests だけが置き、pending の step と key を変えずに置くので、番号が一致すれば step と key も流す前と同じ。
    syncState(L, stateArg)
    if (testsDrift(L).length || L.impl_key !== plan.key) {
      L.pending = null
      persist(H, L)
      throw fail('テストの実行中に repo の実装かテストのファイルが変わった（記録しない。next からやり直す）')
    }
    const logOf = (name) => `tests/${plan.step}-${plan.run}-${name}.log`
    for (const r of runs) H.writeOwn(logOf(r.name), r.out)
    const baseRun = runs.find((r) => r.name === 'base')
    if (!baseRun) H.writeOwn(logOf('base'), out.why)
    const baseline = { code: baseRun ? baseRun.code : null, log: logOf('base') }
    const readable = out.why === null
    const why = readable ? null : `${out.why}（ログ: ${baseline.log}）`
    if (plan.step === 'before') {
      const results = out.results.map((r) => ({ ...r, log: logOf(r.log) }))
      L.before_run = { source: plan.source, tests_hash: plan.tests_hash, pins: plan.pins, readable, why, baseline, results }
      // 出来事はファイルの中身（path, hash）ごとに 1 回（references/design.md「出来事はファイルの中身ごとに 1 回」）。
      const reported = new Set(L.before_reported.map((x) => `${x.path}\0${x.hash}`))
      for (const r of results) {
        if (r.ok !== false || reported.has(`${r.path}\0${r.hash}`)) continue
        L.before_reported.push({ path: r.path, hash: r.hash })
        reported.add(`${r.path}\0${r.hash}`)
        const text = plan.pins.includes(r.path) ? `固定のテストが今の実装で落ちた: ${r.path}` : `実装の前に通った: ${r.path}`
        addEvent(L, { stage: 'before', kind: 'test_failed', text, ref: r.path, unit: r.unit })
      }
    } else if (plan.step === 'after') {
      const results = out.results.map((r) => ({ ...r, log: logOf(r.log) }))
      L.after_run = { key: plan.key, readable, why, baseline, results }
      for (const r of results) {
        if (r.ok === false) addEvent(L, { stage: 'after', kind: 'verify_failed', text: `固定のテストが実装の後に落ちた: ${r.path}`, ref: r.path, unit: r.unit })
      }
    } else {
      const results = out.results.map((r) => ({ ...r, logs: r.logs.map(logOf) }))
      L.mutants_run = { key: plan.key, readable, why, baseline, results }
      for (const r of results) {
        // T が全て固定のファイルの単位の生き残りは出来事を残さず、loom が利用者に問う（#327）。
        if (r.verdict === 'survived' && !pinSets(L.units).pin_only.includes(r.unit)) addEvent(L, { stage: 'mutants', kind: 'test_failed', text: `変異が生き残った: ${r.unit}`, unit: r.unit })
      }
    }
    L.pending = null
    L.stopped = null
    persist(H, L)
    return { ok: true, step: plan.step, work: plan.work, readable, results: out.results.length }
  })
}

// ---------------- ingest / closeWave ----------------
const progressOf = () => 'submits'

// 再現キューの項目 id の結果が無いか、今の鍵（症状は goal の版、それ以外は実装の指紋）と違う。
const reproStale = (L, id) => {
  const f = arr(L.repro_queue).find((x) => x.id === id)
  return !L.repro_results[id] || !f || L.repro_results[id].key !== reproKeyOf(L, f)
}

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
        dropPlan(L)
        L.e2e_tries = (L.e2e_tries || 0) + 1
      } else if (P.step === 'power') {
        dropPlan(L)
        L.power_tries += 1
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
      } else if (P.step === 'power') {
        L.power_tries += 1
        if (env) L.env_tries.power = (L.env_tries.power || 0) + 1
        addEvent(L, { stage: 'power', kind: 'verify_failed', text: '変異の案と測定の吟味が取ったまま提出されなかった' })
      } else if (P.step === 'repro' && reproStale(L, tid)) {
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
    if (cur.pending && SCRIPT_STEPS.includes(cur.pending.step)) throw fail(`${cur.pending.step} は ingest ではなく run-checks・run-tests で実行する`)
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
  if (d.stop || SCRIPT_STEPS.includes(d.step)) return { halt: true, halt_kind: 'stop', reason: (d.reasons && d.reasons[0]) || d.stop || d.step }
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
      if (d.stop || SCRIPT_STEPS.includes(d.step)) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const planned = arr((P.plan || {})[w.id]).filter((id) => {
        if (done.has(id)) return false
        if (P.step === 'e2e') return !L.e2e_run || L.e2e_run.key !== L.impl_key
        if (P.step === 'power') return powerPending(L)
        if (P.step === 'repro') return reproStale(L, id)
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
  // 設計の写し（design の references/design.md「設計の写し」）: 台帳は契約の名前だけを持ち、役の入力を組むたびに、台帳の選んだ設計の添付を指紋と照らして path に解く。
  // 設計の契約の無い run（loom の review mode の repro など）は arch_file が null で units が空なので、解かずにそのまま渡す。
  const designInputs = (L) => {
    const doc = (name) => (L.reads_test_design ? readAttached(stateArg, KIND.TEST_DESIGN, name) : readAttached(stateArg, KIND.DESIGN, name)).path
    return { version: L.design_version, arch_file: L.arch_file === null ? null : doc(L.arch_file), units: L.units.map((u) => ({ ...u, file: doc(u.file) })) }
  }
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const workerId = need(o, 'worker')
  const evidenceDir = evidenceDirOf(stateArg)
  const res = H.query(o, {
    validate,
    inputs: (L) => {
      const P = L.pending
      if (P && (P.step === 'e2e' || P.step === 'power')) {
        if (taskId !== P.step) throw fail(`${P.step} 段の task は ${P.step} のみ: ${taskId}`)
        syncTests(L, readDesigns(L, stateArg).tests)
        const T = switchedTests(L)
        // 固定のファイルを持つ単位の振る舞い不変の基準（#327。ledger の unitInvariants）。goal の契約が無ければ null を渡し、空の配列になる。
        const goal = readContract(stateArg, KIND.GOAL)
        return {
          ok: true,
          inputs: {
            repo: L.repo,
            ...(P.step === 'e2e' ? { evidence_dir: evidenceDir } : {}),
            design: designInputs(L),
            checks: L.checks_run,
            // 落ちた理由の要るファイルと、変異を当てる単位（#326）。
            tests: {
              argv: L.test,
              before: reasonsTodo(L).map((r) => ({ path: r.path, unit: r.unit, code: r.code, log_path: H.ownPath(r.log) })),
              units: L.units.filter((u) => T.some((f) => f.unit === u.id)).map((u) => ({ id: u.id, paths: u.paths, tests: T.filter((f) => f.unit === u.id).map((f) => f.path), invariants: unitInvariants(goal, u) })),
            },
            numeric: numericInputs(L, (rel) => H.ownPath(rel)),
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
          // 実験の項目（#330）のプロトタイプ・測定の置き場。stateDir の中で、repo ではない（役への指示。repo を変えていないかは機械で照らさない）。
          ...(finding.origin === 'experiment' ? { experiment_dir: path.join(path.resolve(stateArg), 'verify', 'experiment', finding.qid.replace(/[^A-Za-z0-9_.-]/g, '_')) } : {}),
          numeric: finding.origin === 'numeric' ? numericInputs(L, (rel) => H.ownPath(rel)).filter((x) => x.criterion === finding.criterion) : [],
          design: designInputs(L),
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
// repo のファイルの本文（変異の find を数える）。読めなければ null。
// 通常のファイルでなければ（無い・symlink）null。
function readRepoText(repo, rel) {
  const f = path.resolve(repo, rel)
  try { return lstatSync(f).isFile() ? readFileSync(f, 'utf8') : null } catch { return null }
}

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
        syncTests(L, readDesigns(L, stateArg).tests)
        ps = submitE2e(L, result, { evidenceDir, checkEvidence, readLog: (rel) => H.readOwn(rel), readRepo: (rel) => readRepoText(L.repo, rel) })
      } else if (P.step === 'power') {
        ps = submitPower(L, result, { readRepo: (rel) => readRepoText(L.repo, rel) })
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
        } else if (P.step === 'power') {
          L.power_tries += 1
          tries = L.power_tries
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
    readFrom(L)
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

// 既にある台帳に実装の前の実行（before）か実装の後の検証（full）を頼む（#326）。
function cmdSetMode(o, mode) {
  const stateArg = need(o, 'state')
  refuseTestDesigned(stateArg, mode)
  if (mode === 'before') requireTestsDone(stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) {
      // 中断の後の再開: mode が同じなら何も変えずに受け、続く next が開いている段を返す。
      if (L.mode === mode) return { ok: true, mode, pending: L.pending.step }
      throw fail(`未回収の呼び出し（pending）が開いているため ${mode} を頼めない（mode が ${L.mode}）`)
    }
    readFrom(L)
    syncState(L, stateArg)
    L.mode = mode
    L.stopped = null
    persist(H, L)
    return { ok: true, mode }
  })
}

function applyResolution(H, L, { id, kind, text }) {
  if (L.pending) throw fail(`未回収の呼び出し（pending）が開いているため ${kind} できない`)
  if (!id.startsWith('attempts:')) throw fail(`台帳に無い質問 id: ${id}`)
  const tid = id.slice('attempts:'.length)
  if (tid === 'e2e') {
    L.e2e_tries = 0
  } else if (tid === 'power') {
    L.power_tries = 0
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

// 既にある台帳に、設計の前の症状の再現（#328）を頼む。goal の再現の基準を再現キューへ足し、mode を symptom にする。
// 測定の定義が台帳に無ければ --measure で固定する。
function cmdSymptom(o) {
  const stateArg = need(o, 'state')
  const measure = readMeasure(o, stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const differs = measure.length > 0 && C.canon(measureSpecs(L.measure)) !== C.canon(measure)
    if (L.pending) {
      if (L.mode === 'symptom' && differs) throw fail('未回収の呼び出し（pending）が開いている間は、台帳と違う --measure を受けない（呼び出しを回収し、next を complete まで回してから渡し直す）')
      if (L.mode === 'symptom') return { ok: true, mode: 'symptom', pending: L.pending.step }
      throw fail(`未回収の呼び出し（pending）が開いているため symptom を頼めない（mode が ${L.mode}）`)
    }
    if (measure.length) {
      if (L.measure.length && differs) throw fail('--measure が台帳に固定した測定の定義と違う')
      L.measure = measure
    }
    readFrom(L)
    syncState(L, stateArg)
    const added = addSymptomItems(L, readContract(stateArg, KIND.GOAL))
    L.mode = 'symptom'
    L.stopped = null
    persist(H, L)
    return { ok: true, mode: 'symptom', queued: added.length }
  })
}

// 既にある台帳に、利用者に聞かず動かして決める問い（#330）を頼む。design の status の experiments を再現キューへ足し、mode を experiment にする。
function cmdExperiment(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) {
      if (L.mode === 'experiment') return { ok: true, mode: 'experiment', pending: L.pending.step }
      throw fail(`未回収の呼び出し（pending）が開いているため experiment を頼めない（mode が ${L.mode}）`)
    }
    readFrom(L)
    syncState(L, stateArg)
    const added = addExperimentItems(L, experimentsOfDesign(stateArg))
    L.mode = 'experiment'
    L.stopped = null
    persist(H, L)
    return { ok: true, mode: 'experiment', queued: added.length }
  })
}

// ---------------- 段の再現（loom の手 4 の再現の手。references/design.md「段の再現」） ----------------
function handOf(o) {
  const stage = need(o, 'stage')
  if (!STAGE_IDS.includes(stage)) throw fail(`--stage が段の外: ${stage}（段は ${STAGE_IDS.join('・')}）`)
  return { stage, run: posInt(need(o, 'run'), 'run'), entry: posInt(need(o, 'entry'), 'entry'), round: posInt(need(o, 'round'), 'round') }
}

// 段の手の入口が台帳を開く: 在れば使い、無ければ mode の台帳を作る。put は変えた後に 1 回だけ呼ぶ。
function openStageLedger(H, o, mode) {
  const cur = H.loadOrNull(validate)
  if (cur && cur.pending) throw fail('未回収の呼び出し（pending）が開いているため段の手を頼めない（next で続ける）')
  const repo = cur ? cur.repo : path.resolve(need(o, 'repo'))
  if (!cur && (!existsSync(repo) || !statSync(repo).isDirectory())) throw fail(`--repo がディレクトリでない: ${repo}`)
  const L = cur || newLedger({ mode, repo, roles: rolesOf(o), config: { max_agents_total: DEFAULT_CONFIG.max_agents_total } })
  L.mode = mode
  L.fail_streak = 0
  L.stopped = null
  return { L, put: () => (cur ? persist(H, L) : initLedger(H, L, repo)) }
}

// 段の実装の前の実行（loom の手 4 の before の手。references/design.md「段の実装の前の実行」）を頼む。続きは next・run-tests。
function cmdStageBefore(o) {
  const stateArg = need(o, 'state')
  const hand = handOf(o)
  if (!stageReadsTestDesign(hand.stage)) throw fail(`stage-before を流せない段: ${hand.stage}（テストの設計を作る段だけ）`)
  const test = parseArgv(need(o, 'test'), '--test')
  requireStageTests(stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const { L, put } = openStageLedger(H, o, 'before')
    const pinned = testPinProblem(L, test)
    if (pinned) throw fail(pinned)
    L.test = test
    // 確かめられなかった結果を使い回すと、原因を直しても記録できないままになる。実装の前なら写しも直した repo で取り直す。
    if (beforeUnconfirmed(L)) {
      L.before_run = null
      if (!readContract(stateArg, KIND.IMPLEMENT_STATUS)) L.pre_impl = null
    }
    readFrom(L, { testDesign: true, hand })
    syncState(L, stateArg)
    put()
    return { ok: true, mode: 'before', ...hand }
  })
}

// 段の実装の後の実行が読む、実装の設計と test の契約が揃っていること。テストの無い文書だけの設計では test の契約が無くてよい。
function requireFullInputs(stateArg) {
  const design = readContract(stateArg, KIND.DESIGN)
  if (!design) throw fail('設計の契約（out/design/design.json）が無い（design を終えてから流す）')
  const { problems } = assignTests(design.units, readContract(stateArg, KIND.TEST_DESIGN), readContract(stateArg, KIND.TEST_STATUS))
  if (problems.length) throw fail(`テストの契約を設計の単位に結べない: ${problems.join(' / ')}`)
}

// 段の実装の後の実行（loom の `impl` の手 4 の full の手。references/design.md「段の実装の後の実行」）を頼む。続きは next・run-tests・run-checks・run-measure。
function cmdStageFull(o) {
  const stateArg = need(o, 'state')
  const hand = handOf(o)
  if (hand.stage !== 'impl') throw fail(`stage-full を流せない段: ${hand.stage}（実装の段 impl だけ）`)
  const given = { checks: arr(o.check).map(parseCheckArgv), test: o.test === undefined ? null : parseArgv(o.test, '--test'), measure: readMeasure(o, stateArg) }
  requireFullInputs(stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const { L, put } = openStageLedger(H, o, 'full')
    readFrom(L, { hand })
    syncGoalInfo(L, readContract(stateArg, KIND.GOAL))
    const problem = setStageDefinitions(L, given)
    if (problem) throw fail(problem)
    syncState(L, stateArg)
    dropUnpassed(L)
    put()
    return { ok: true, mode: 'full', ...hand }
  })
}

// 段の手（before・full）の結果を記録する前の照合: 同じ手を complete まで流し、テストのファイルが test の契約と同じであること。
function loadStageHand(H, stateArg, hand, mode) {
  const L = H.load(validate)
  if (L.mode !== mode || C.canon(L.stage_hand) !== C.canon(hand)) throw fail(`段の手が stage-${mode} の手と違う（台帳の手: ${L.stage_hand === null ? '無し' : JSON.stringify(L.stage_hand)}）`)
  if (!L.stopped || L.stopped.stop !== 'complete') throw fail(`write-findings は stage-${mode} の後の next が stop: "complete" を返した後でだけ流す`)
  syncState(L, stateArg)
  const drift = testsDrift(L)
  if (drift.length) throw fail(`テストのファイルが test の契約の指紋と違う: ${drift.join(', ')}`)
  return L
}

// 段の before の結果を段の記録に書く。落ちたケースの行（VERIFY_BEFORE）を先に書く。確かめられない所が 1 つでもあれば、何も書かずに拒む。
function writeBeforeFindings(o) {
  const stateArg = need(o, 'state')
  const hand = handOf(o)
  requireStageTests(stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = loadStageHand(H, stateArg, hand, 'before')
    syncPreImpl(H, L)
    const { problems, findings } = beforeFindings(L)
    if (problems.length) throw fail(`実装の前の実行を確かめられないので記録しない: ${problems.join(' / ')}`)
    const data = { schema: 1, run: hand.run, entry: hand.entry, round: hand.round, hand: 4, check: 'before', method: 'machine', findings }
    const file = findingsFile(data)
    const S = openLedger(import.meta.url, stateArg, { stage: hand.stage })
    const at = { run: hand.run, entry: hand.entry, round: hand.round }
    S.writeContract(beforeFile(at), { schema: 1, ...at, rows: failedCaseRows(L) })
    S.writeContract(file, data)
    return { ok: true, stage: hand.stage, file, count: findings.length }
  })
}

// 段の full の結果を段の記録に書く。確かめられない所が 1 つでもあれば、何も書かずに拒む。
// loom は VERIFY_AFTER を照らして手を確定するので、指摘より先に書かない（間で落ちると、新しい照合の記録と前の指摘が組になる）。
function writeFullFindings(o) {
  const stateArg = need(o, 'state')
  const { stage, ...at } = handOf(o)
  requireFullInputs(stateArg)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = loadStageHand(H, stateArg, { stage, ...at }, 'full')
    const B = L.boundary_test
    const paths = [...new Set([...L.all_owned, ...testsHashOf(L).map((x) => x.path), ...(B ? [B.path] : [])])].sort()
    const hashes = hashFiles(paths.map((p) => path.resolve(L.repo, p)))
    const files = paths.map((p) => ({ path: p, hash: hashes[path.resolve(L.repo, p)] }))
    if (B && files.find((f) => f.path === B.path).hash !== B.hash) throw fail(`依存と分離のテスト ${B.path} が implement の契約の指紋と違う（implement の next を complete まで回してから流し直す）`)
    const goal = readContract(stateArg, KIND.GOAL)
    const { problems, findings } = fullFindings(L, goal)
    if (problems.length) throw fail(`実装の後の実行を確かめられないので記録しない: ${problems.join(' / ')}`)
    const data = { schema: 1, ...at, hand: 4, check: 'full', method: 'machine', findings }
    const file = findingsFile(data)
    const S = openLedger(import.meta.url, stateArg, { stage })
    S.writeContract(file, data)
    S.writeContract(afterFile(at), { schema: 1, ...at, files, ...afterRecord(L, goal) })
    return { ok: true, stage, file, count: findings.length }
  })
}

// audit の follow-up の記録（手 4 の LLM）から再現を待つ振る舞いの指摘を積み、台帳を段の再現にする。台帳が無ければ init と同じ手順で作る
// （init の mode repro は audit の status の confirmed を全て積むので使わない）。fix の analyze の症状などの項が同じ台帳にあるので、queue の項は消さない。
function cmdStageRepro(o) {
  const stateArg = need(o, 'state')
  const hand = { ...handOf(o), key: need(o, 'key') }
  const auditName = followupsFile({ run: hand.run, entry: hand.entry, round: hand.round, hand: 4, check: 'llm' })
  const fu = readContract(stateArg, KIND.AUDIT_FOLLOWUPS, { stage: hand.stage, file: auditName })
  if (!fu) throw fail(`audit の follow-up の記録（out/audit/stages/${hand.stage}/${auditName}）が無い`, { stop: 'blocked', cause: 'input' })
  const H = ledgerOf(o)
  return H.withLock(() => {
    const { L, put } = openStageLedger(H, o, 'repro')
    readFrom(L, { testDesign: stageReadsTestDesign(hand.stage) })
    syncState(L, stateArg)
    L.stage_key = hand.key
    const added = addStageItems(L, hand.key, fu.items)
    put()
    return { ok: true, mode: 'repro', key: hand.key, queued: added.length }
  })
}

// 鍵 key の段の項を、結果ごとにちょうど 1 つの行き先（段の記録か follow-up の記録）へ書く。項が 0 件でも両方を書く。
function writeReproFindings(o) {
  const stateArg = need(o, 'state')
  const hand = { ...handOf(o), key: need(o, 'key') }
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    // 途中の結果や別の手の結果を段の記録にしない。complete 以外で止まった手は記録が無いまま loom の driver が止める。
    if (L.stage_key !== hand.key) throw fail(`--key が段の再現の鍵と違う（台帳の鍵: ${L.stage_key === null ? '無し' : L.stage_key}）`)
    if (!L.stopped || L.stopped.stop !== 'complete') throw fail('write-findings は段の再現の next が stop: "complete" を返した後でだけ流す')
    const items = arr(L.repro_queue).filter((f) => f.origin === 'stage' && f.hand_key === hand.key)
    const findings = []
    const followups = []
    const reproduced = []
    for (const f of items) {
      const out = stageOutcome(L, f)
      const src = f.src
      if (out.stage) {
        findings.push({ id: `F${findings.length + 1}`, layer: src.layer, severity: src.severity, claim: src.claim, path: src.path, quote: src.quote })
        reproduced.push(src.key)
        continue
      }
      followups.push({ ...src, class: out.class, cause: out.cause || null, command: out.command || null })
    }
    const HStage = openLedger(import.meta.url, stateArg, { stage: hand.stage })
    // follow-up を先に書く。段の記録の前に落ちれば、記録の無い手として loom の driver が止める。
    const fdoc = { schema: 1, run: hand.run, entry: hand.entry, round: hand.round, hand: 4, check: 'repro', items: followups, reproduced }
    const followupsName = followupsFile(fdoc)
    HStage.writeContract(followupsName, fdoc)
    const data = { schema: 1, run: hand.run, entry: hand.entry, round: hand.round, hand: 4, check: 'repro', method: 'machine', findings }
    const file = findingsFile(data)
    HStage.writeContract(file, data)
    // 書いた鍵の段の項と結果を除き、段の再現を閉じる。残すと後の before・full で流れ直し、fail_streak を持ち越すと次の decide が 1 回 blocked になる。
    const ids = new Set(items.map((f) => f.id))
    L.repro_queue = L.repro_queue.filter((f) => !ids.has(f.id))
    for (const id of ids) { delete L.repro_results[id]; delete L.repro_tries[id]; if (L.env_tries) delete L.env_tries[id] }
    L.stage_key = null
    L.fail_streak = 0
    persist(H, L)
    return { ok: true, stage: hand.stage, file, count: findings.length, followups_file: followupsName, followups: followups.length }
  })
}

const FINDINGS_WRITERS = { repro: writeReproFindings, before: writeBeforeFindings, full: writeFullFindings }
function cmdWriteFindings(o) {
  const check = o.check === undefined ? 'repro' : o.check
  if (!Object.hasOwn(FINDINGS_WRITERS, check)) throw fail(`--check は ${Object.keys(FINDINGS_WRITERS).join(' か ')}: ${check}`)
  return FINDINGS_WRITERS[check](o)
}

const COMMANDS = {
  init: cmdInit, next: cmdNext, 'run-checks': cmdRunChecks, 'run-tests': cmdRunTests, 'run-measure': cmdRunMeasure, before: (o) => cmdSetMode(o, 'before'), full: (o) => cmdSetMode(o, 'full'), symptom: cmdSymptom, experiment: cmdExperiment,
  ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit,
  repro: cmdRepro, answer: cmdAnswer, dismiss: cmdDismiss, config: cmdConfig, hint: cmdHint, status: cmdStatus,
  'stage-repro': cmdStageRepro, 'stage-before': cmdStageBefore, 'stage-full': cmdStageFull, 'write-findings': cmdWriteFindings,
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
