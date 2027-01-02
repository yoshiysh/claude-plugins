// audit のテストの道具（references/design.md「テストと完了の条件」）。
// INV-2: stateDir の作成と fixture の契約ファイル（goal.json・probe の answer）の書出はこの道具の中だけで行い、
// この道具は readContract などの読み出しの口を呼ばない。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GOAL_INPUT_KEYS, workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './audit-cli.mjs'

export const SOURCE = workflowSource('audit-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'audit-test-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

const HEX = 'a'.repeat(64)
// 確定した goal の status の 2 欄（照合済み版と確定した時点の指紋。GOAL_STATUS のスキーマは両方を揃えて求める）。
// このスキルは goal の引用元の変化を比べない（goalSourceChanges を呼ばない）ので、指紋は形だけの値にする。
const verifiedGoal = (version) => ({
  verified_goal_version: version,
  verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: HEX } : null])),
})
export function validGoalContract(extra = {}) {
  return {
    schema: 1,
    text: '設計と実装が仕様を満たすことを確かめる',
    goal: [{ id: 'G1', text: '対象が仕様どおりに動くことを確かめる', cites: [{ source: 'request', quote: '仕様どおりに動くか確かめて' }] }],
    criteria: [{ id: 'AC1', text: 'エラー時に終了状態 2 を返す仕様を満たす', cites: [{ source: 'decisions', quote: 'エラー時は終了状態 2' }], kind: 'none' }],
    constraints: [{ id: 'D1', text: '対象ファイルを変更しない', cites: [{ source: 'decisions', quote: '対象は変更しない' }] }],
    decisions: [{ id: 'K1', text: 'エラー時は終了状態 2', cites: [] }],
    sources: { request: HEX, decisions: HEX, spec: null },
    version: 'goal-v1',
    unmet: [],
    ...extra,
  }
}

export function putContract(state, owner, file, data) {
  const dir = path.join(state, 'out', owner)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, file), JSON.stringify(data, null, 2))
}

export function putFile(dir, rel, text) {
  const f = path.join(dir, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, text)
  return f
}

export function putGoal(state, goal, verified) {
  putContract(state, 'goal', 'goal.json', goal)
  putContract(state, 'goal', 'status.json', {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: [] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 0,
    unseen: [],
    ...(verified ? verifiedGoal(goal.version) : {}),
  })
}

export function setup(t, { goal = validGoalContract(), files = { 'doc.md': '# 仕様\n\nエラー時に終了状態 2 を返す。\n実装は src/app.mjs にある。\n' }, contexts = {}, verified = true, init = true, phase = null, args = [] } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  if (goal !== null) putGoal(state, goal, verified)
  const targetPaths = Object.entries(files).map(([rel, text]) => putFile(repo, rel, text))
  const contextPaths = Object.entries(contexts).map(([rel, text]) => putFile(repo, rel, text))
  const initArgv = ['init', '--state', state, '--repo', repo]
  for (const p of targetPaths) initArgv.push('--target', p)
  for (const p of contextPaths) initArgv.push('--context', p)
  if (phase) initArgv.push('--phase', phase)
  initArgv.push(...args)
  const r = init ? cli(...initArgv) : null
  return {
    d, repo, state, targetPaths, contextPaths, initArgv, r,
    putGoal: (g, verified = true) => putGoal(state, g, verified),
    putAnswer: (file, data) => putContract(state, 'probe', file, data),
    drive: (handlers, opts = {}) => drive(state, handlers, { ...opts, out: d }),
  }
}

// ---------------- Workflow 実行と偽の役 ----------------
const body = () => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', readFileSync(SOURCE, 'utf8').replace(/^export const meta = /m, 'const meta = '))

// budget を省けば budget.spent() の無い実行面（tokens は null）。渡せば Workflow の本体がそのまま読む。
export async function runWorkflow(args, agentFn, budget = undefined) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  return body()(agentFn, parallel, pipeline, () => {}, () => {}, args, budget)
}
// spent() が呼ばれた順に列の値を返す偽の budget（本体は始めと返す直前に読むので、[始め, 終わり] を渡せば tokens は差に決まる）。
export const fakeBudget = (spent) => ({ spent: () => spent.shift() })

export const words = (line) => [...String(line).matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]))
export function claimArgv(prompt) {
  const line = String(prompt).split('\n').find((l) => l.includes('audit-cli.mjs') && /\sclaim\s/.test(` ${l} `))
  if (!line) return null
  const w = words(line)
  return w.slice(w.indexOf('claim'))
}

export function defaultPlan(inputs) {
  const goals = [...inputs.items, ...inputs.criteria].map((g) => ({ id: g.id, part: g.text }))
  return {
    lenses: [{ id: 'L1', name: '仕様適合', procedure: { enumerate: '仕様に書かれた全ての要件と制約を本文から列挙する', compare_with: '列挙した要件を対象の本文の記述と一つずつ照らす' }, goals }],
    questions: [],
    constraint_map: [...inputs.criteria, ...inputs.constraints].map((c) => ({ constraint_id: c.id, handled_by: ['L1'] })),
    ...(inputs.defects ? { defect_responses: inputs.defects.map((d) => ({ defect_index: d.index, action: 'fixed', reason: '直した' })) } : {}),
  }
}

export function defaultUnitVerify(inputs) {
  return {
    lenses: inputs.lenses.map((u) => ({
      unit_id: u.id,
      answers: [
        { question: 'Q1', answer: 'yes', quote: u.procedure.enumerate },
        { question: 'Q2', answer: 'yes', quote: u.procedure.compare_with },
        ...u.goals.map((g, i) => ({ question: 'Q3', goal_index: i, goal_id: g.id, answer: 'yes', quote: g.part })),
      ],
    })),
  }
}

export function defaultFullReview() {
  return { findings: [], references: [] }
}

export function defaultFile(task) {
  const text = readFileSync(task.unit.file, 'utf8').split('\n').slice(task.unit.start - 1, task.unit.end).join('\n')
  const line = text.split('\n').find((l) => l.trim() && !/^#/.test(l)) || text.trim()
  return {
    seen: task.lenses.map((l) => ({ lens: l.id, answer: 'checked', quote: line })),
    findings: [],
    references: [],
    guarantees: [],
    premises: [],
  }
}

export function fakeAgent(handlers = {}, { log = [] } = {}) {
  return async (prompt, opts) => {
    const argv = claimArgv(prompt)
    const entry = { opts, claims: [], submits: [] }
    log.push(entry)
    // handlers.launch が真の値を返した役は、担当を取らずにその値を返り値にする（投げれば返らない役）。
    const early = handlers.launch && handlers.launch(opts)
    if (early) return early
    if (!argv) throw new Error(`claim の命令が無い: ${opts && opts.label}`)
    let lastDone = null
    for (let guard = 0; guard < 20; guard++) {
      const c = cli(...argv)
      entry.claims.push(c)
      if (c.code !== 0) return { notes: [`claim 失敗: ${c.error}`] }
      if (c.done) { lastDone = c; break }
      for (const task of c.tasks || []) {
        let inputs = null
        if (task.kind !== 'file') {
          const q = cli('query', '--state', argv[argv.indexOf('--state') + 1], '--call', argv[argv.indexOf('--call') + 1], '--worker', argv[argv.indexOf('--worker') + 1], '--task', task.id)
          inputs = q.inputs
        }
        const h = handlers[task.kind]
        const rep = h ? h({ task, inputs, claim: c }) : (task.kind === 'plan' ? defaultPlan(inputs) : task.kind === 'unit_verify' ? defaultUnitVerify(inputs) : task.kind === 'full_review' ? defaultFullReview() : defaultFile(task))
        if (rep === null) continue
        writeFileSync(task.result_path, typeof rep === 'string' ? rep : JSON.stringify(rep))
        const sw = words(c.submit_cmd)
        const s = cli(...sw.slice(sw.indexOf('submit')), '--task', task.id)
        entry.submits.push(s)
      }
    }
    return {
      notes: [],
      ...(lastDone && lastDone.next_wave ? { next_wave_id: lastDone.next_wave.id, rows: lastDone.next_wave.rows } : {}),
      ...(lastDone && lastDone.halt ? { halt: true } : {}),
    }
  }
}

export async function drive(state, handlers = {}, { out, maxSteps = 10, onProbe = null, log = [] } = {}) {
  const steps = []
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop) return { stop: n, steps }
    if (n.step === 'probe') {
      steps.push({ next: n })
      if (!onProbe) return { stop: null, probe: n, steps }
      const ans = await onProbe(n)
      if (!ans) return { stop: null, probe: n, steps }
      putContract(state, 'probe', n.answer_file, ans)
      continue
    }
    const res = await runWorkflow(n.args, fakeAgent(handlers, { log }))
    mkdirSync(outDir, { recursive: true })
    const f = path.join(outDir, `${n.call_id}-${i}.json`)
    writeFileSync(f, JSON.stringify(res))
    const g = cli('ingest', '--state', state, '--call', n.call_id, '--result', f)
    steps.push({ call: n.call_id, next: n, res, ingest: g })
    if (g.code !== 0) return { stop: g, steps }
  }
  return { stop: null, steps }
}
