// verify のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { canon, contentHash, hashFiles, workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './verify-cli.mjs'

export const SOURCE = workflowSource('verify-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

// verify の CLI の絶対 path（偽のテストの道具の中から、子プロセスとして run-tests・next を流すため）。
export const CLI = fileURLToPath(new URL('./verify-cli.mjs', import.meta.url))

// 木の中のディレクトリ（symlink は辿らない）に所有者の読み書きと辿る権限を足す。テストが残した読み出し専用のディレクトリや
// 権限 0 のファイルで、後始末が EACCES で落ちないため。
export function makeWritable(dir) {
  const rec = (p) => {
    let st
    try { st = lstatSync(p) } catch { return }
    if (st.isSymbolicLink()) return
    try { chmodSync(p, (st.mode & 0o777) | (st.isDirectory() ? 0o700 : 0o600)) } catch { /* 後始末の手助けだけ */ }
    if (st.isDirectory()) for (const e of readdirSync(p)) rec(path.join(p, e))
  }
  rec(dir)
}

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'verify-skill-')))
  t.after(() => { makeWritable(d); rmSync(d, { recursive: true, force: true }) })
  return d
}

// 権限で読み書きを拒めない環境（root）か。権限の行はこのときだけ skip する。
export const cannotDenyByMode = () => (typeof process.getuid === 'function' && process.getuid() === 0 ? 'root では権限で読み書きを拒めない' : false)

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
        paths: ['src/app.mjs'], tests: ['src/app.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
        design_hash: 'h-u1-v1', file: 'docs/U1.md', rounds: 0,
      },
    ],
    contracts: [],
    copies: [],
    landings: [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: ['U1'] }],
    landings_version: 'landings-v1',
    ...extra,
  }
}

// goal の契約（out/goal/goal.json）。e2e の query が振る舞い不変の基準（#327）を引くので、既定で置く。
// criteria を渡せば基準を差し替える（既定は AC1 が kind: 'none'）。
const HEX = 'a'.repeat(64)
export function goalFixture({ criteria = null } = {}) {
  return {
    schema: 1,
    text: 'app を作る',
    goal: [{ id: 'G1', text: 'app が動く', cites: [{ source: 'request', quote: 'app が動くこと' }] }],
    criteria: criteria || [{ id: 'AC1', text: 'app が値を返す', cites: [{ source: 'request', quote: 'app が値を返すこと' }], kind: 'none' }],
    constraints: [],
    decisions: [],
    sources: { request: HEX, decisions: null, spec: null },
    version: 'goal-v1',
    unmet: [],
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

export function setup(t, { design = undefined, goal = goalFixture(), auditStatus = null, repoFiles = { 'src/app.mjs': 'console.log("ok")\n', 'src/app.test.mjs': '// test\n' }, init = true, args = [] } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  const docsDir = path.join(state, 'out', 'design', 'docs')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  putFile(docsDir, '_architecture.md', '# 方式設計\n')
  putFile(docsDir, 'U1.md', '# U1\n')
  for (const [rel, text] of Object.entries(repoFiles)) putFile(repo, rel, text)
  if (goal !== null) putContract(state, 'goal', 'goal.json', goal)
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
          rep = h({ task, inputs: q.inputs, query: q, writeEvidence, removeEvidence })
        } else if (task.kind === 'e2e') {
          writeEvidence('e2e.log', 'exit 0: ok\n')
          rep = { outcome: 'passed', summary: '通し実行 OK', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: '通し実行ログ' }], notes: '', reasons: [], mutants: [], numeric_reviews: [] }
        } else if (q.inputs.finding && q.inputs.finding.origin === 'numeric') {
          rep = { finding_id: task.id, verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: '制限要因は CPU。基準値は再現している', notes: '' }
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
    // 実装の前の実行・実装の後の固定のファイル（#327 の after）・変異は scripts だけが流す（#326）。役を起動せず run-tests を流す。
    if (n.step === 'measure') {
      const rm = cli('run-measure', '--state', state)
      steps.push({ step: 'measure', next: n, runMeasure: rm })
      if (rm.code !== 0) return { stop: rm, steps }
      continue
    }
    if (n.step === 'before' || n.step === 'after' || n.step === 'mutants') {
      const rt = cli('run-tests', '--state', state)
      steps.push({ step: n.step, next: n, runTests: rt })
      if (rt.code !== 0) return { stop: rt, steps }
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

// ---------------- テストの検出力（#326）の道具 ----------------

// 固定するテストの argv。repo 直下の偽の道具を node で流す（path も旗も足さない）。
export const TEST_ARGV = ['node', 'tool.mjs']

// 偽のテストの道具の本文。cwd の下の *.test.mjs を path の順に import し、1 つでも投げれば 1 で終わる。テストのファイルが 0 件なら 0。
// 流すたびに、見つけたファイルと cwd を runsFile（repo と stateDir の外）に 1 行足す（流した回数と、写しに置かれたファイルを読むため）。
export function toolText(runsFile) {
  return `import { appendFileSync, lstatSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const found = []
const walk = (d) => {
  for (const e of readdirSync(d).sort()) {
    if (e === '.git' || e === 'node_modules' || e === '.state') continue
    const p = path.join(d, e)
    if (lstatSync(p).isDirectory()) walk(p)
    else if (e.endsWith('.test.mjs')) found.push(path.relative('.', p).split(path.sep).join('/'))
  }
}
walk('.')
appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ cwd: process.cwd(), files: found }) + '\\n')
for (const f of found) {
  try { await import(pathToFileURL(path.resolve(f)).href) } catch (e) { console.log('落ちた: ' + f + ': ' + (e && e.message)); process.exit(1) }
}
console.log('通った: ' + found.length + ' 件')
`
}

// テストのファイルの本文の型。
export const TESTS = {
  // 実装（同じディレクトリの app.mjs の add）を確かめる。実装が無いか add が違えば、固定の文で落ちる。
  add: "const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 3) throw new Error('add(1, 2) が 3 を返さない')\n",
  // 何も確かめない（実装が無くても通る）。
  vacuous: '// 何も確かめない\n',
  // signal で自分を止める（終了コードを持たない）。
  killed: "process.kill(process.pid, 'SIGKILL')\n",
  // 実装が無い間だけ signal で止まり、実装があれば通る。
  killedUntilImpl: "import { existsSync } from 'node:fs'\nif (!existsSync('src/app.mjs')) process.kill(process.pid, 'SIGKILL')\n",
}
// 実装の本文（add を持つ）。
export const IMPL = 'export const add = (a, b) => a + b\nexport const label = "app"\n'

// 単位の形（design の契約の units の項）。pins は #327 の固定のファイル（tests の部分集合）。
export const unitOf = (docsDir, { id = 'U1', kind = 'code', paths = ['src/app.mjs'], tests = [], pins = [], repros = [], test_uses = [], depends_on = [], covers = ['AC1'] } = {}) => ({
  id, kind, title: `単位 ${id}`, responsibility: `${id} の責務`,
  paths, tests, pins, repros, test_uses, depends_on, covers, uncertainty: 'low', uncertain_about: '',
  design_hash: `h-${id.toLowerCase()}-v1`, file: 'docs/U1.md', rounds: 0,
})

// test の契約（out/test/status.json）。code の単位ごとに、repo の tests のファイルの hash を tests_hash に置く。
// over（path → hash）で hash を差し替えられる。stop が complete でなければ test は終わっていない。
export function testStatusFixture(repo, units, { stop = 'complete', over = {} } = {}) {
  return {
    schema: 1,
    cycle: 1,
    stopped: stop ? { stop, reasons: [stop] } : null,
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 1,
    unseen: [],
    design_version: 'design-v1',
    units: units.filter((u) => u.kind === 'code').map((u) => {
      const abs = u.tests.map((rel) => path.join(repo, rel))
      const hs = hashFiles(abs)
      return {
        id: u.id, design_hash: u.design_hash, tests_for: u.design_hash,
        tests_hash: [...u.tests].sort().map((rel) => ({ path: rel, hash: over[rel] ?? hs[path.join(repo, rel)] })),
        rounds: 0,
      }
    }),
  }
}

// 置き場の下のファイル（symlink は辿らない）を、dir からの相対 path の配列で返す。dir が無ければ空。
function listTree(dir) {
  const out = []
  const rec = (d) => {
    for (const e of readdirSync(d).sort()) {
      const p = path.join(d, e)
      if (lstatSync(p).isDirectory()) rec(p)
      else out.push(path.relative(dir, p).split(path.sep).join('/'))
    }
  }
  if (existsSync(dir)) rec(dir)
  return out
}

// テストの検出力の run を用意する。repo に偽の道具と files を置き、design の契約（units）と test の契約を置いて、--test つきで init する。
// stateInRepo なら stateDir を repo の中（<repo>/.state）に置く。testStatus が false なら test の契約を置かない。
// test は true（TEST_ARGV）・false（--test を渡さない）・argv の配列（その argv を渡す）のどれか。
// files の値は文字列か、({ d, repo, state }) を受けて文字列を返す関数（repo と stateDir の外の path を本文に埋めるため）。
// 写しの置き場の道具（workFiles・readWork・isWorkLink・putWork・workExists）は、run-tests の出力の work（置き場からの相対 path、
// 例 'work/<run>'）を受ける。work を省くと置き場の work の木の全体。
// criteria は goal の契約の基準（#327 の振る舞い不変の基準を置くため。省けば goalFixture の既定）。
export function setupPower(t, { files = {}, units = null, args = [], init = true, testStatus = 'complete', stateInRepo = false, test = true, criteria = null, goal = true } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = stateInRepo ? path.join(repo, '.state') : path.join(d, 'state')
  const docsDir = path.join(state, 'out', 'design', 'docs')
  const runsFile = path.join(d, 'runs.jsonl')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  putFile(docsDir, '_architecture.md', '# 方式設計\n')
  putFile(docsDir, 'U1.md', '# U1\n')
  putFile(repo, 'tool.mjs', toolText(runsFile))
  for (const [rel, text] of Object.entries(files)) putFile(repo, rel, typeof text === 'function' ? text({ d, repo, state }) : text)
  const us = (units || [{ tests: Object.keys(files).filter((f) => f.endsWith('.test.mjs')) }]).map((u) => unitOf(docsDir, u))
  const des = designFixture(docsDir, { units: us })
  // goal が false なら goal の契約を置かない（#327: loom の外で verify を単独で呼んだ台帳）。
  if (goal) putContract(state, 'goal', 'goal.json', goalFixture({ criteria }))
  putContract(state, 'design', 'design.json', des)
  const putTest = (opts = {}) => putContract(state, 'test', 'status.json', testStatusFixture(repo, us, opts))
  if (testStatus) putTest({ stop: testStatus })
  const testArgv = Array.isArray(test) ? test : (test ? TEST_ARGV : null)
  const initArgv = ['init', '--state', state, '--repo', repo, ...(testArgv ? ['--test', JSON.stringify(testArgv)] : []), ...args]
  const r = init ? cli(...initArgv) : null
  const own = path.join(state, 'verify')
  const workAt = (work, rel = '') => path.join(own, work || 'work', rel)
  return {
    d, repo, state, docsDir, design: des, units: us, r, initArgv,
    putTest,
    putDesign: (x) => putContract(state, 'design', 'design.json', x),
    writeRepo: (rel, text) => putFile(repo, rel, text),
    removeRepo: (rel) => rmSync(path.join(repo, rel), { force: true }),
    linkRepo: (rel, target) => { mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); symlinkSync(target, path.join(repo, rel)) },
    readRepo: (rel) => readFileSync(path.join(repo, rel), 'utf8'),
    repoHashes: () => hashFiles(listTree(repo).filter((f) => !f.startsWith('.state/')).map((f) => path.join(repo, f))),
    runs: () => (existsSync(runsFile) ? readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    readOwn: (rel) => readOwnFile(state, rel),
    workPath: (work, rel = '') => workAt(work, rel),
    workExists: (work) => existsSync(workAt(work)),
    workFiles: (work) => listTree(workAt(work)),
    readWork: (work, rel) => readFileSync(workAt(work, rel), 'utf8'),
    isWorkLink: (work, rel) => lstatSync(workAt(work, rel)).isSymbolicLink(),
    putWork: (work, rel, text) => putFile(workAt(work), rel, text),
    // 偽の道具の中から流す子プロセスの印（repo と stateDir の外）。
    marker: (name) => path.join(d, `marker-${name}`),
    drive: (handlers, opts = {}) => drive(state, handlers, { ...opts, out: d }),
  }
}

// e2e の担当を取り、提出の口を返す（実行役の提出を 1 件ずつ確かめるため）。evidence/e2e.log を置いた passed の提出に extra を重ねる。
export function openE2e(state) {
  const n = cli('next', '--state', state)
  if (n.step !== 'e2e') return { next: n, submit: null }
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  const q = cli('query', '--state', state, '--call', n.call_id, '--worker', w.id, '--task', 'e2e')
  putFile(q.inputs.evidence_dir, 'e2e.log', 'exit 0: ok\n')
  const submit = (extra) => {
    writeResult(c.tasks[0].result_path, { ...e2eReport(), ...extra })
    return cli('submit', '--state', state, '--call', n.call_id, '--worker', w.id, '--task', 'e2e')
  }
  return { next: n, submit }
}

// 通しの実行の受理される提出（reasons・mutants は空）。
export const e2eReport = (extra = {}) => ({
  outcome: 'passed', summary: '通し実行 OK', commands: ['node src/app.mjs'], cleanup_done: true,
  evidence: [{ path: 'evidence/e2e.log', description: '通し実行ログ' }], notes: '', reasons: [], mutants: [], numeric_reviews: [], ...extra,
})

// next が step を返すまで流し、その next の出力を返す（その step は流さない）。checks・before は scripts で、e2e・repro は偽の役で流す。
export async function driveUntil(state, step, handlers = {}, { out, maxSteps = 10 } = {}) {
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop || n.step === step) return n
    if (n.step === 'checks') { cli('run-checks', '--state', state); continue }
    if (n.step === 'measure') { cli('run-measure', '--state', state); continue }
    if (n.step === 'before' || n.step === 'after' || n.step === 'mutants') { cli('run-tests', '--state', state); continue }
    const res = await runWorkflow(n.args, fakeAgent(handlers))
    mkdirSync(outDir, { recursive: true })
    const f = path.join(outDir, `${n.call_id}-u${i}.json`)
    writeFileSync(f, JSON.stringify(res))
    cli('ingest', '--state', state, '--call', n.call_id, '--result', f)
  }
  return null
}

// drive の結果のうち、最後に run-tests を流した段（step を渡せばその段）の出力の work（置き場からの相対の写しの path）。
export function lastWork(driven, step = null) {
  const rows = driven.steps.filter((x) => x.runTests && (!step || x.step === step))
  return rows.length ? rows.at(-1).runTests.work : undefined
}

// 子プロセスとして流した CLI の印の環境変数。偽のテストのファイルは、これがある process の下でだけ親を止める
// （テストの runner の中で流れる run-tests の親は runner そのものなので、止めてはならない）。
export const NESTED_ENV = 'LOOM_VERIFY_TEST_NESTED'

// verify の CLI を子プロセスとして流す（NESTED_ENV つき）。終了状態と出力（JSON）を返す。
export function spawnCli(...argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', env: { ...process.env, [NESTED_ENV]: '1' } })
  let output = null
  try { output = JSON.parse(r.stdout) } catch { output = null }
  return { code: r.status, signal: r.signal, ...(output || {}) }
}

// 偽のテストのファイル（test_uses に置く）の本文: 初めて流れたときだけ（印 once が無いとき）、写しの中から verify の CLI を
// 子プロセスとして流す（同時に流れる 2 つ目の run-tests・流している間の next を作るため。実時間の待ちを使わない）。
// argv は CLI の引数、out は子プロセスの終了状態と出力を書く先。statusFile があれば、子プロセスの後にそれを afterCopy へ写す。
// before は子プロセスの前に流す本文（実装のファイルを書き換えるなど）。2 回目以降は何もしない。
export function nestedCliTest({ once, argv, out, statusFile = null, afterCopy = null, before = '' }) {
  return `import { copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
if (!existsSync(${JSON.stringify(once)})) {
  writeFileSync(${JSON.stringify(once)}, '1')
  ${before}
  const r = spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...${JSON.stringify(argv)}], { encoding: 'utf8', env: { ...process.env, ${NESTED_ENV}: '1' } })
  writeFileSync(${JSON.stringify(out)}, JSON.stringify({ status: r.status, signal: r.signal, stdout: r.stdout }))
  ${statusFile && afterCopy ? `if (existsSync(${JSON.stringify(statusFile)})) copyFileSync(${JSON.stringify(statusFile)}, ${JSON.stringify(afterCopy)})` : ''}
}
`
}

// 偽のテストのファイル（test_uses に置く）の本文: 子プロセスとして流した CLI の下（NESTED_ENV がある）で、印 done が無いとき 1 回だけ、
// 自分を流している run-tests の process（親）を SIGKILL で止める（run-tests の中断を作るため）。
export function killParentTest({ done }) {
  return `import { existsSync, writeFileSync } from 'node:fs'
if (process.env.${NESTED_ENV} === '1' && !existsSync(${JSON.stringify(done)})) {
  writeFileSync(${JSON.stringify(done)}, '1')
  process.kill(process.ppid, 'SIGKILL')
}
`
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
