// audit のテストの道具（references/design.md「テストと完了の条件」）。
// INV-2: stateDir の作成と fixture の契約ファイル（goal.json・probe の answer）の書出はこの道具の中だけで行い、
// この道具は readContract などの読み出しの口を呼ばない。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { canon, contentHash, workflowSource } from '../../ledger/scripts/api.mjs'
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

function putGoal(state, goal, verified) {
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
    ...(verified ? { verified_goal_version: goal.version } : {}),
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

export async function runWorkflow(args, agentFn) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  return body()(agentFn, parallel, pipeline, () => {}, () => {}, args, undefined)
}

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
        mkdirSync(path.dirname(task.result_path), { recursive: true })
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


// ---------------- P2 の段の流れ（docs/design/loom-p2-stage-driver.md） ----------------
// loom が書く LOOM_RUN（out/loom/run-<n>.json）と todo（out/loom/todo-<n>.json）、test が書く TEST_DESIGN（out/test/test-design.json）を、
// 子のスキルのテストのために手で置く道具。呼び出しの項は LOOM_RUN.calls の { id, stage, entry, round, hand, part, check?, sig }。
export const P2_SPEC = '# 仕様\n\n- SP-A-1: 入力 1 に 1 を返す。\n- SP-A-2: 入力 0 で終了状態 2 を返す。\n'
export const p2Call = (extra = {}) => ({ id: 'c1', stage: 'test', entry: 1, round: 1, hand: 2, part: 'machine', check: 'cases', sig: null, ...extra })
export function putBoard(state, calls, { run = 1, repo = '/', goalVersion = 'goal-v1', refs = [], items = null } = {}) {
  const its = items || [
    { stage: 'prd', state: 'skipped', reason: '既存の仕様を使う' },
    { stage: 'spec', state: 'skipped', reason: '既存の仕様を使う' },
    { stage: 'test', state: 'in_progress' },
    { stage: 'impl', state: 'pending' },
  ]
  putContract(state, 'loom', `run-${run}.json`, { schema: 1, run, repo, goal_version: goalVersion, refs, checks: [], test: null, measure: [], calls, frames: {}, end: null })
  putContract(state, 'loom', `todo-${run}.json`, { schema: 1, playbook: 'create', run, items: its, reorders: [] })
}
// TEST_DESIGN の見本。version は files と spec の canon の sha の 16 桁。
export const p2File = (extra = {}) => ({ id: 'TF1', path: 'src/a.test.mjs', role: 'case', criteria: ['AC1'], cases: [{ id: `${extra.id ?? 'TF1'}C1`, covers: ['SP-A-1', 'SP-A-2'], condition: '入力 1 と 0', expect: '1 と終了状態 2' }], ...extra })
export function testDesignP2(files = [p2File()], { spec = [{ path: 'docs/spec.md', hash: contentHash(Buffer.from(P2_SPEC)) }], goalVersion = 'goal-v1' } = {}) {
  return { schema: 1, version: contentHash(Buffer.from(canon({ files, spec }))), goal_version: goalVersion, spec, files }
}
export const putTestDesign = (state, td) => putContract(state, 'test', 'test-design.json', td)

// audit の status-<label>.json を置く（record が読む phase の status。loom の段の流れで LLM の部分が書いたもの）。
export const putAuditStatus = (state, label, data) => putContract(state, 'audit', `status-${label}.json`, data)
