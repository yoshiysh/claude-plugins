// retro の CLI（references/design.md）。出来事を集めて probe にかけ、受理した原因から routes.json を静的に書く。
// 台帳と契約ファイルは ledger の openLedger・readContract・listContracts だけで読み書きする（INV-2・INV-3）。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, listContracts, openLedger, readContract } from '../../ledger/scripts/api.mjs'
import {
  applyProbeAnswer, buildPremiseQuery, buildRetroQuery, causeKeyOf, collectDecisions, collectFromAuditStatuses, collectFromOtherStatuses, collectRawEvents,
  computeRoutes, coveredBy, dueEvents, layerOf, ledgerProblems, needsPremiseCheck, newLedger, statusOf,
} from './retro-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const ROUTES_FILE = 'routes.json'

const FLAGS = {
  init: ['state', 'units', 'events'],
  next: ['state', 'events'],
  'import-probe': ['state', 'bundle'],
  status: ['state'],
}

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => { if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`); return o[k] }
const readJson = (f, label) => {
  const abs = path.resolve(f)
  if (!existsSync(abs)) throw fail(`${label} が存在しない: ${abs}`)
  try { return JSON.parse(readFileSync(abs, 'utf8')) } catch (e) { throw fail(`${label} を JSON として読めない: ${e.message}`) }
}
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const validate = (L) => ledgerProblems(L)
const persist = (H, L) => { H.save(L); H.writeContract(STATUS_FILE, statusOf(L)) }

function collectAllStatuses(L, stateArg) {
  collectFromAuditStatuses(L, listContracts(stateArg, KIND.AUDIT_STATUS))
  // 司令塔の判断の出来事は文脈の事実として集める（悪かった出来事には入れない）。loom の status は decision_ の出来事だけを読む。
  collectDecisions(L, [{ gate: 'loom', data: readContract(stateArg, KIND.LOOM_STATUS) }])
  collectFromOtherStatuses(L, [
    { gate: 'goal', data: readContract(stateArg, KIND.GOAL_STATUS) },
    { gate: 'design', data: readContract(stateArg, KIND.DESIGN_STATUS) },
    { gate: 'test', data: readContract(stateArg, KIND.TEST_STATUS) },
    { gate: 'implement', data: readContract(stateArg, KIND.IMPLEMENT_STATUS) },
    { gate: 'verify', data: readContract(stateArg, KIND.VERIFY_STATUS) },
  ])
}

function cmdInit(o) {
  const stateArg = need(o, 'state')
  const units = o.units ? readJson(o.units, '--units') : []
  if (!Array.isArray(units)) throw fail('--units は単位の配列である必要がある')
  const rawEvents = o.events ? readJson(o.events, '--events') : []
  if (!Array.isArray(rawEvents)) throw fail('--events は出来事の配列である必要がある')
  const L = newLedger({ units })
  collectAllStatuses(L, stateArg)
  collectRawEvents(L, rawEvents)
  const H = ledgerOf(o)
  H.withLock(() => {
    H.init(L)
    H.writeContract(STATUS_FILE, statusOf(L))
  })
  return { ok: true, state: path.resolve(stateArg), collected: L.collected.length, decisions: L.decisions.length }
}

function cmdNext(o) {
  const stateArg = need(o, 'state')
  const rawEvents = o.events ? readJson(o.events, '--events') : []
  if (!Array.isArray(rawEvents)) throw fail('--events は出来事の配列である必要がある')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    collectAllStatuses(L, stateArg)
    collectRawEvents(L, rawEvents)

    // probe の答えが既にあれば自動で取り込む。
    if (L.pending_bundle) {
      const ans = readContract(stateArg, KIND.PROBE_ANSWER, { file: L.pending_bundle.answer_file })
      if (ans) {
        const r = applyProbeAnswer(L, ans)
        if (r.problems.length) throw fail('probe の答えが照合を通らない', { problems: r.problems })
      } else {
        const pb = L.pending_bundle
        return { step: 'probe', mode: pb.mode, bundle_id: pb.id, query_file: pb.query_file, answer_file: pb.answer_file }
      }
    }

    const due = dueEvents(L)
    if (!due.length) {
      const routes = L.last_routes || { schema: 1, cycle: L.cycle, routes: [], human: [], notes: [], prevent: [] }
      H.writeContract(ROUTES_FILE, routes)
      L.stopped = { stop: 'complete', reasons: ['振り返るべき未処理の出来事は無い'] }
      persist(H, L)
      return { stop: 'complete', reasons: L.stopped.reasons, routes_file: ROUTES_FILE }
    }

    // 1) 同じ原因の鍵・同じ関門で 2 回落ちた出来事があれば、3 回目の差し戻しの前に前提を確かめる問いを出す。
    const prem = needsPremiseCheck(L, due)
    if (prem.length) {
      const q = buildPremiseQuery(L, prem)
      H.writeContract(q.query_file, q.data)
      L.pending_bundle = { id: q.bundle_id, mode: q.mode, query_file: q.query_file, answer_file: q.answer_file, event_ids: q.event_ids, cause_keys: q.cause_keys }
      L.stopped = null
      persist(H, L)
      return { step: 'probe', mode: 'premise', bundle_id: q.bundle_id, query_file: q.query_file, answer_file: q.answer_file }
    }

    // 2) まだ原因探索（probe）を通していない出来事があれば、通常の振り返り問いを出す。
    const cov = coveredBy(L)
    const queried = new Set(L.queried_events)
    const uncovered = due.filter((e) => {
      if (cov.has(e.id) || queried.has(e.id)) return false
      const ck = causeKeyOf(e, layerOf(e, []))
      return !L.premise_checks[ck]
    })
    if (uncovered.length) {
      const q = buildRetroQuery(L, uncovered)
      H.writeContract(q.query_file, q.data)
      L.pending_bundle = { id: q.bundle_id, mode: q.mode, query_file: q.query_file, answer_file: q.answer_file, event_ids: q.event_ids, decision_ids: q.decision_ids, cause_keys: [] }
      L.stopped = null
      persist(H, L)
      return { step: 'probe', mode: 'retro', bundle_id: q.bundle_id, query_file: q.query_file, answer_file: q.answer_file }
    }

    // 3) 静的に層と単位へ写して routes.json を書く。
    const routes = computeRoutes(L, due)
    H.writeContract(ROUTES_FILE, routes)
    L.stopped = { stop: 'complete', reasons: ['振り返りと層への差し戻しの決定が完了した'] }
    L.rounds = 0
    persist(H, L)
    return { stop: 'complete', reasons: L.stopped.reasons, routes_file: ROUTES_FILE, routes: routes.routes.length, human: routes.human.length }
  })
}

function cmdImportProbe(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const pb = L.pending_bundle
    if (!pb) throw fail('取り込む問いの束が台帳に開いていない')
    if (o.bundle && o.bundle !== pb.id) throw fail(`bundle が違う: 開いているのは ${pb.id}、受け取ったのは ${o.bundle}`)
    const ans = readContract(stateArg, KIND.PROBE_ANSWER, { file: pb.answer_file })
    if (!ans) throw fail(`probe の答えが見つからない: out/probe/${pb.answer_file}`)
    const r = applyProbeAnswer(L, ans)
    if (r.problems.length) throw fail('probe の答えが照合を通らない', { problems: r.problems })
    persist(H, L)
    return { ok: true, bundle_id: pb.id, mode: pb.mode }
  })
}

function cmdStatus(o) {
  const H = ledgerOf(o)
  return statusOf(H.load(validate))
}

const COMMANDS = { init: cmdInit, next: cmdNext, 'import-probe': cmdImportProbe, status: cmdStatus }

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
