// implement のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { canon, contentHash, workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './implement-cli.mjs'

export const SOURCE = workflowSource('implement-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'impl-skill-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

function putContract(dir, owner, file, data) {
  const out = path.join(dir, 'out', owner)
  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, file), JSON.stringify(data, null, 2))
}

export function putFile(dir, rel, text) {
  const f = path.join(dir, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, text)
  return f
}

export function writeResult(resultPath, data) {
  mkdirSync(path.dirname(resultPath), { recursive: true })
  writeFileSync(resultPath, typeof data === 'string' ? data : JSON.stringify(data))
}

export const sha16 = (s) => createHash('sha256').update(Buffer.from(s)).digest('hex').slice(0, 16)

// 設計の写し（design の references/design.md「設計の写し」）。docsDir は <state>/out/design/docs で、design の代わりに添付を手で置く。
// 方式設計と単位ごとの写し（無ければ見出しだけ）の名前と指紋（sha256 の先頭 16 桁）を契約の files に、名前を arch_file と units[].file に載せる。
export const designFixture = (docsDir, extra = {}) => attachDesignDocs(docsDir, designBase(docsDir, extra))
export function attachDesignDocs(docsDir, d) {
  const files = ['_architecture', ...d.units.map((u) => u.id)].map((n) => {
    const f = path.join(docsDir, `${n}.md`)
    if (!existsSync(f)) putFile(docsDir, `${n}.md`, `# ${n}\n`)
    return { name: `docs/${n}.md`, hash: createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16) }
  })
  return { ...d, arch_file: 'docs/_architecture.md', files, units: d.units.map((u) => ({ ...u, file: `docs/${u.id}.md` })) }
}

function designBase(docsDir, extra = {}) {
  return {
    schema: 1,
    goal_version: 'goal-v1',
    version: 'design-v1',
    link_pattern: 'X\\d+-\\d+|U\\d+A\\d+|U\\d+S\\d+',
    arch_file: 'docs/_architecture.md',
    files: [],
    units: [
      {
        id: 'U1', kind: 'code', title: '土台', responsibility: 'コア',
        paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
        design_hash: 'h-u1-v1', file: 'docs/U1.md', rounds: 0,
      },
      {
        id: 'U2', kind: 'code', title: '入口', responsibility: 'CLI',
        paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: ['src/a.mjs'], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
        design_hash: 'h-u2-v1', file: 'docs/U2.md', rounds: 0,
      },
    ],
    contracts: [],
    copies: [],
    landings: [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: ['U1', 'U2'] }],
    landings_version: 'landings-v1',
    ...extra,
  }
}

export function testStatusFixture(hashes = { 'src/a.test.mjs': sha16('// test U1\n'), 'src/b.test.mjs': sha16('// test U2\n') }, extra = {}) {
  return {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: ['ok'] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 1,
    unseen: [],
    design_version: 'design-v1',
    units: [
      { id: 'U1', design_hash: 'h-u1-v1', tests_for: 'h-u1-v1', tests_hash: [{ path: 'src/a.test.mjs', hash: hashes['src/a.test.mjs'] }], rounds: 0 },
      { id: 'U2', design_hash: 'h-u2-v1', tests_for: 'h-u2-v1', tests_hash: [{ path: 'src/b.test.mjs', hash: hashes['src/b.test.mjs'] }], rounds: 0 },
    ],
    ...extra,
  }
}

export function setup(t, { design = undefined, testStatus = undefined, repoFiles = { 'src/a.test.mjs': '// test U1\n', 'src/b.test.mjs': '// test U2\n' }, init = true, args = [] } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  const docsDir = path.join(state, 'out', 'design', 'docs')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  putFile(docsDir, '_architecture.md', '# 方式設計\n')
  putFile(docsDir, 'U1.md', '# U1\n')
  putFile(docsDir, 'U2.md', '# U2\n')
  for (const [rel, text] of Object.entries(repoFiles)) putFile(repo, rel, text)
  const des = design === undefined ? designFixture(docsDir) : (typeof design === 'function' ? design(docsDir) : design)
  if (des !== null) putContract(state, 'design', 'design.json', des)
  const ts = testStatus === undefined ? testStatusFixture() : testStatus
  if (ts !== null) putContract(state, 'test', 'status.json', ts)
  const r = init ? cli('init', '--state', state, '--repo', repo, ...args) : null
  return {
    d, repo, state, docsDir, design: des, r,
    putDesign: (x) => putContract(state, 'design', 'design.json', x),
    putTestStatus: (x) => putContract(state, 'test', 'status.json', x),
    writeRepo: (rel, text) => putFile(repo, rel, text),
    drive: (handlers, opts = {}) => drive(state, repo, handlers, { ...opts, out: d }),
  }
}

const body = () => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', readFileSync(SOURCE, 'utf8').replace(/^export const meta = /m, 'const meta = '))

export async function runWorkflow(args, agentFn) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  return body()(agentFn, parallel, pipeline, () => {}, () => {}, args, undefined)
}

export const words = (line) => [...String(line).matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]))
export function claimArgv(prompt) {
  const line = String(prompt).split('\n').find((l) => l.includes('implement-cli.mjs') && /\sclaim\s/.test(` ${l} `))
  if (!line) return null
  const w = words(line)
  return w.slice(w.indexOf('claim'))
}

export function fakeAgent(repo, handlers = {}, { log = [] } = {}) {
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
      let aborted = false
      for (const task of c.tasks || []) {
        const q = cli('query', '--state', argv[argv.indexOf('--state') + 1], '--call', argv[argv.indexOf('--call') + 1], '--worker', argv[argv.indexOf('--worker') + 1], '--task', task.id)
        const h = handlers.implement
        let rep
        if (h) {
          rep = h({ task, inputs: q.inputs, query: q, writeRepo: (rel, text) => putFile(repo, rel, text) })
        } else {
          for (const rel of q.inputs.paths) putFile(repo, rel, `// impl for ${task.id}\n`)
          rep = { unit_id: task.id, written: q.inputs.paths, notes: 'ok', unresolved: [] }
        }
        if (rep === '__ABORT__') { aborted = true; break }
        if (rep === null) continue
        mkdirSync(path.dirname(task.result_path), { recursive: true })
        writeFileSync(task.result_path, typeof rep === 'string' ? rep : JSON.stringify(rep))
        const sw = words(c.submit_cmd)
        const s = cli(...sw.slice(sw.indexOf('submit')), '--task', task.id)
        entry.submits.push(s)
      }
      if (aborted) break
    }
    return {
      notes: [],
      ...(lastDone && lastDone.next_wave ? { next_wave_id: lastDone.next_wave.id, rows: lastDone.next_wave.rows } : {}),
      ...(lastDone && lastDone.halt ? { halt: true } : {}),
    }
  }
}

export async function drive(state, repo, handlers = {}, { out, maxSteps = 10, log = [] } = {}) {
  const steps = []
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop) return { stop: n, steps }
    const res = await runWorkflow(n.args, fakeAgent(repo, handlers, { log }))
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
