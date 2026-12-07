// verify のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './verify-cli.mjs'

export const SOURCE = workflowSource('verify-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'verify-skill-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

export function putContract(dir, owner, file, data) {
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

export function symlinkEvidence(evidenceDir, name, target) {
  mkdirSync(evidenceDir, { recursive: true })
  symlinkSync(target, path.join(evidenceDir, name))
}

export function readOwnFile(state, rel) {
  return readFileSync(path.join(state, 'verify', rel), 'utf8')
}

export function designFixture(docsDir, extra = {}) {
  return {
    schema: 1,
    goal_version: 'goal-v1',
    version: 'design-v1',
    link_pattern: 'X\\d+-\\d+|U\\d+A\\d+|U\\d+S\\d+',
    arch_file: path.join(docsDir, '_architecture.md'),
    files: [path.join(docsDir, '_architecture.md'), path.join(docsDir, 'U1.md')],
    units: [
      {
        id: 'U1', kind: 'code', title: '土台', responsibility: 'コア',
        paths: ['src/app.mjs'], tests: ['src/app.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'],
        design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0,
      },
    ],
    contracts: [],
    copies: [],
    ...extra,
  }
}

export function auditStatusFixture(confirmed = []) {
  const normFinding = (f) => ({
    id: f.id,
    ids: f.ids || [f.id],
    verdict: f.verdict || 'confirmed',
    claim: f.claim || '',
    quote: f.quote || 'console.log("ok")',
    layer: f.layer ?? '実装',
    obligation: f.obligation ?? null,
    severity: f.severity ?? 'high',
    confidence: f.confidence ?? 'high',
    origin: f.origin || 'file_reader',
    provenance: f.provenance ?? null,
    paths: f.paths || [],
    groups: f.groups || [],
    claim_kind: f.claim_kind || 'behavior',
    evidence_level: f.evidence_level ?? 2,
    unverified: f.unverified ?? true,
    restored: f.restored ?? false,
    dropped: f.dropped ?? false,
  })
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
    phase: 'impl',
    goal_version: 'goal-v1',
    units: [],
    context: [],
    coverage: { total: 1, seen: 1, disclosed: 0, unseen: 0, ratio: 1 },
    skip: [],
    full_review: { read: [], unread: [], state: 'read', reason: null, cause: null },
    findings: { verdict_counts: [], layer_counts: [], confirmed: confirmed.map(normFinding), unverifiable: [] },
    references: [],
    groups: [],
    intents: [],
    undecided: [],
    phases: [],
    saturation: [],
    calibration: null,
    metrics: { reads_new: 1, reads_carried: 0, role_agents: [] },
  }
}

export function setup(t, { design = undefined, auditStatus = null, repoFiles = { 'src/app.mjs': 'console.log("ok")\n', 'src/app.test.mjs': '// test\n' }, init = true, args = [] } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  const docsDir = path.join(d, 'docs')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  putFile(docsDir, '_architecture.md', '# 方式設計\n')
  putFile(docsDir, 'U1.md', '# U1\n')
  for (const [rel, text] of Object.entries(repoFiles)) putFile(repo, rel, text)
  const des = design === undefined ? designFixture(docsDir) : (typeof design === 'function' ? design(docsDir) : design)
  if (des !== null) putContract(state, 'design', 'design.json', des)
  if (auditStatus !== null) putContract(state, 'audit', 'status-impl.json', auditStatus)
  const r = init ? cli('init', '--state', state, '--repo', repo, ...args) : null
  return {
    d, repo, state, docsDir, design: des, r,
    putDesign: (x) => putContract(state, 'design', 'design.json', x),
    putAudit: (file, x) => putContract(state, 'audit', file, x),
    writeRepo: (rel, text) => putFile(repo, rel, text),
    readOwn: (rel) => readOwnFile(state, rel),
    drive: (handlers, opts = {}) => drive(state, handlers, { ...opts, out: d }),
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
  const line = String(prompt).split('\n').find((l) => l.includes('verify-cli.mjs') && /\sclaim\s/.test(` ${l} `))
  if (!line) return null
  const w = words(line)
  return w.slice(w.indexOf('claim'))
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
      let aborted = false
      for (const task of c.tasks || []) {
        const q = cli('query', '--state', argv[argv.indexOf('--state') + 1], '--call', argv[argv.indexOf('--call') + 1], '--worker', argv[argv.indexOf('--worker') + 1], '--task', task.id)
        const h = handlers[task.kind]
        const writeEvidence = (name, text) => putFile(q.inputs.evidence_dir, name, text)
        const removeEvidence = (name) => rmSync(path.join(q.inputs.evidence_dir, name), { force: true })
        let rep
        if (h) {
          rep = h({ task, inputs: q.inputs, writeEvidence, removeEvidence })
        } else if (task.kind === 'e2e') {
          writeEvidence('e2e.log', 'exit 0: ok\n')
          rep = { outcome: 'passed', summary: '通し実行 OK', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: '通し実行ログ' }], notes: '' }
        } else {
          writeEvidence(`repro-${task.id}.log`, `reproduced ${task.id}\n`)
          rep = { finding_id: task.id, verdict: 'reproduced', evidence_level: 5, command: 'node src/app.mjs', summary: '再現した', cleanup_done: true, evidence: [{ path: `evidence/repro-${task.id}.log`, description: '再現ログ' }], notes: '' }
        }
        if (rep === '__ABORT__') { aborted = true; break }
        if (rep === null) continue
        writeResult(task.result_path, rep)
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

export async function drive(state, handlers = {}, { out, maxSteps = 10, log = [] } = {}) {
  const steps = []
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop) return { stop: n, steps }
    if (n.step === 'checks') {
      const rc = cli('run-checks', '--state', state)
      steps.push({ step: 'checks', next: n, runChecks: rc })
      if (rc.code !== 0) return { stop: rc, steps }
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
