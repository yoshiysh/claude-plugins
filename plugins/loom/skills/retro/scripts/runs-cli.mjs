// 直近の複数の run の振り返りの CLI（references/design.md）。対象の run と黒板は読むだけで、書くのは retro 自身の台帳・契約・run の記録だけ。
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, listContracts, openLedger, readContract, readFindings, readParentRef, readRun, runRepoOf, scanRuns } from '../../ledger/scripts/api.mjs'
import {
  QUERY_REF, answerProblems, boardCandidates, buildQuery, buildReport, collect, countOf, evidenceFiles, ledgerProblems, needsProbe, newLedger, ownersOf, selectTargets, statusOf, unreadableOf,
} from './runs-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const REPORT_FILE = 'report.json'
const HAND = { stage: 'retro', round: 1 }

const FLAGS = { init: ['state', 'repo', 'count'], next: ['state'] }

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !FLAGS[command].includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => { if (!o[k]) throw fail(`--${k} が要る`); return o[k] }

// ---------------- 対象の run と黒板を読む ----------------

function findBoard(run) {
  const dirs = boardCandidates(run.rows)
  if (!dirs.length) return { path: null, reason: '行に絶対 path の参照が無く、黒板を特定できない' }
  let rebound = false
  for (const dir of dirs) {
    let self
    // 候補には黒板でない祖先や消えたディレクトリが混ざる。読めない候補は黒板でない。
    try { self = readContract(dir, KIND.RUN_SELF, { file: `self-${run.run_kind}.json` }) } catch { continue }
    if (self && self.run_id === run.run_id) return { path: dir, reason: null }
    if (self) rebound = true
  }
  return { path: null, reason: rebound ? '黒板が別の run に結び直されている' : '行の参照の先に、この run の黒板が無い' }
}
function readBoard(run) {
  const found = findBoard(run)
  const board = { path: found.path, reasons: found.reason ? [found.reason] : [], statuses: [], unread: [], findings: [] }
  if (!found.path) return board
  const dir = found.path
  for (const owner of ownersOf(run)) {
    try {
      const files = listContracts(dir, KIND[`${owner.toUpperCase()}_STATUS`])
      board.statuses.push(...files.map(({ file, data }) => ({ owner, name: path.basename(file, '.json'), data })))
    } catch (e) {
      board.unread.push(owner)
      board.reasons.push(`${owner} の status を読めない: ${e.message}`)
    }
  }
  try { board.findings = readFindings(dir) } catch (e) { board.reasons.push(`指摘の記録を読めない: ${e.message}`) }
  return board
}
// 黒板を読んだ後に行を読み直して最終連番を固定する。逆の順では、固定した連番より後の出来事が黒板の証拠に混ざる。
function readTarget(t) {
  const board = readBoard(readRun(t.dir))
  const run = readRun(t.dir)
  return { run, board, lost: evidenceFiles(run.rows).filter((f) => !existsSync(f)) }
}
function fixTargets(repo, count) {
  const targets = []
  const unreadable = []
  for (const t of selectTargets(scanRuns(repo), count)) {
    if (t.cause) { unreadable.push(unreadableOf(t, t)); continue }
    try { targets.push(readTarget(t)) } catch (e) {
      if (!(e instanceof LedgerError)) throw e
      unreadable.push(unreadableOf(t, { cause: e.extra.cause, reason: e.message }))
    }
  }
  return { ...collect(targets), unreadable }
}

// ---------------- コマンド ----------------

function cmdInit(o) {
  const requested = countOf(o.count)
  if (requested === null) throw fail(`--count は 2 以上の整数: ${o.count}`)
  const stateArg = need(o, 'state')
  const repo = runRepoOf(need(o, 'repo'))
  // init は親の参照を書き換えるので、ほかの run の黒板では始めない。
  if (readParentRef(stateArg).state !== 'absent') throw fail(`--state は振り返り専用の新しいディレクトリにする（run の参照が既にある）: ${stateArg}`)
  const L = newLedger({ requested, ...fixTargets(repo, requested) })
  const H = openLedger(import.meta.url, stateArg)
  return H.withLock(() => {
    H.init(L, { repo, status: { file: STATUS_FILE, data: statusOf } })
    const { runs, unreadable } = L.targets
    return {
      ok: true, run_id: H.ownRun().run_id, requested, selected: runs.length + unreadable.length, readable: runs.length,
      runs: runs.map(({ run_id, run_kind, last_seq }) => ({ run_id, run_kind, last_seq })), unreadable,
    }
  })
}

// 途中の状態を台帳に持たず、固定した対象と答えから毎回作り直す（どこで落ちても、流し直しが同じ行と同じ報告になる）。
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = openLedger(import.meta.url, stateArg)
  return H.withLock(() => H.guard(() => {
    const run = H.ownRun()
    const L = H.load(ledgerProblems)
    const done = () => ({ stop: 'complete', reasons: L.stopped.reasons, report: path.join(run.run_dir, REPORT_FILE) })
    if (run.ended) return done()

    let answer = null
    if (needsProbe(L.targets)) {
      const { bundle_id, query_file, answer_file } = QUERY_REF
      const hand = { ...HAND, subject: `probe:${bundle_id}`, refs: [`query:${query_file}`, `answer:${answer_file}`] }
      answer = readContract(stateArg, KIND.PROBE_ANSWER, { file: answer_file })
      if (!answer) {
        const r = H.record({ kind: 'start', ...hand, state: 'asked' })
        H.setAttempt(r.attempt)
        H.writeContract(query_file, buildQuery(L.targets))
        return { step: 'probe', bundle_id, query_file, answer_file }
      }
      const problems = answerProblems(answer)
      if (problems.length) throw fail('probe の答えが照合を通らない', { problems })
      H.record({ kind: 'settle', ...hand, state: 'imported' })
    }

    const report = buildReport(run.run_id, L, answer)
    H.writeRunFile(REPORT_FILE, `${JSON.stringify(report, null, 1)}\n`)
    H.record({ kind: 'settle', ...HAND, subject: 'report', state: 'reported', refs: [`report:${REPORT_FILE}`, ...report.runs.map((r) => `run:${r.run_id}#${r.last_seq}`)] })
    L.stopped = { stop: 'complete', reasons: [report.conclusion] }
    H.save(L)
    H.writeContract(STATUS_FILE, statusOf(L))
    return done()
  }))
}

const COMMANDS = { init: cmdInit, next: cmdNext }

export function main(argv) {
  const [cmd, ...rest] = argv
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
