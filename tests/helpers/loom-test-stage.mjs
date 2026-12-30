// loom の `test` の段を本物の CLI で流すテストの道具（tests/loom-test-stage*.test.mjs）。
// 役（Workflow の worker）が書くファイルと提出、audit の記録だけを代置し、test・design・implement・verify の契約は CLI に書かせる。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main as loomMain } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as testCli, drive as driveTest } from '../../plugins/loom/skills/test/scripts/test-harness.mjs'
import { cli as designCli, defaultArch, drive as driveDesign } from '../../plugins/loom/skills/design/scripts/test-harness.mjs'
import { cli as implCli, drive as driveImpl } from '../../plugins/loom/skills/implement/scripts/test-harness.mjs'
import { TEST_ARGV, cli as verifyCli, drive as driveVerify, powerReport } from '../../plugins/loom/skills/verify/scripts/test-harness.mjs'
import { findingsFile, followupsFile } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './goal-inputs.mjs'
import { goalRows } from './goal-rows.mjs'
import { caseOf, contractCaseId } from './test-design.mjs'

export { TEST_ARGV, designCli, implCli, testCli, verifyCli }
export const loomCli = (...argv) => { const r = loomMain(argv); return { code: r.code, ...r.output } }

export function put(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 1))
  return file
}
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

// 段の手の番号（run・入り・周）。
export const HAND = { run: 1, entry: 1, round: 1 }
const handArgs = (h) => ['--run', String(h.run), '--entry', String(h.entry), '--round', String(h.round)]

// ---------------- 黒板 ----------------

const cite = [{ source: 'request', quote: '足し算と名前を作る' }]
export const CRITERIA = {
  none: { id: 'AC1', text: 'add(1, 2) が 3 を返す', cites: cite, kind: 'none' },
  invariant: { id: 'AC2', text: '今の丸め方を変えない', cites: cite, kind: 'invariant' },
  repro: { id: 'AC3', text: '負の数を足せる', cites: cite, kind: 'repro', symptom: { text: '負の数を足すと落ちる', cites: cite } },
}

// repo に置くテストの道具: 在ったテストのファイルを runsFile に記録してから、本物の node --test の JUnit XML を stdout に出す。
// env の NODE_TEST_CONTEXT は除かない（除くのは verify の役目）。KILL の印のあるファイルがあれば、道具自身が signal で終わる。
const KILL = '// 道具を SIGKILL で止める'
const toolText = (runsFile) => `import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const files = readdirSync('.', { recursive: true }).map(String).filter((f) => f.endsWith('.test.mjs') && !/(^|\\/)(\\.git|node_modules|\\.state)\\//.test(f)).sort()
appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify({ cwd: process.cwd(), files }) + '\\n')
if (files.some((f) => readFileSync(f, 'utf8').includes(${JSON.stringify(KILL)}))) process.kill(process.pid, 'SIGKILL')
const r = spawnSync(process.execPath, ['--test', '--test-reporter=junit', ...files], { stdio: 'inherit' })
process.exit(r.status ?? 1)
`

// goal だけが済んだ黒板。repo にはテストの道具だけを置く。
export function board(t, { criteria = [CRITERIA.none], repoFiles = {} } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-test-stage-')))
  const before = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (before === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = before
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs'), runsFile: path.join(dir, 'tool-runs.jsonl') }
  for (const d of [s.state, s.repo, s.docs]) mkdirSync(d, { recursive: true })
  s.request = put(path.join(s.docs, 'request.md'), '足し算と名前を作る。\n')
  s.goal = put(path.join(s.docs, 'goal.md'), 'G1: 足し算と名前が動く。\n')
  s.spec = put(path.join(s.docs, 'spec.md'), '# Spec\nSPEC-1: add(1, 2) は 3 を返す\n')
  put(path.join(s.repo, 'tool.mjs'), toolText(s.runsFile))
  for (const [rel, text] of Object.entries(repoFiles)) put(path.join(s.repo, rel), text)
  s.putGoal = () => {
    put(path.join(s.state, 'out/goal/goal.json'), {
      schema: 1, text: '足し算と名前を作る', version: 'gv1',
      goal: [{ id: 'G1', text: '足し算と名前がどちらも動く', cites: cite }],
      criteria, constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
    })
    put(path.join(s.state, 'out/goal/status.json'), {
      schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
      ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
    })
    putGoalRequest(s.state, s.request)
  }
  return s
}
export const seeded = (t, o) => { const s = board(t, o); s.putGoal(); return s }
export const inRepo = (s, rel) => path.join(s.repo, rel)
// 道具が流れた回ごとの { cwd, files }。写しに在ったテストのファイルと、流し直したかを読む。
export const toolRuns = (s) => (existsSync(s.runsFile) ? readFileSync(s.runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

// ---------------- loom（create・fix の playbook） ----------------

export const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r }
export const next = (s) => ok(loomCli('next', '--state', s.state))
// 手の番号（audit・verify の CLI に渡す run・entry・round）。
export const numbers = (h) => ({ run: h.todo_run, entry: h.entry, round: h.round })
export const targets = (xs) => ['--target-files', JSON.stringify(xs)]
// goal だけが済み、expand-todo を待つ run。spec は仕様の本文（既定は ID の宣言行を持たない。false なら仕様書を置かず、目標の文書を仕様の層に渡す）、
// test は loom に渡すテストの argv（null なら渡さない）、checks は --check の argv の並び、measure は数値の基準の測定の定義。
export function begin(t, { spec = null, playbook = 'create', test = TEST_ARGV, checks = [], measure = null, ...o } = {}) {
  const s = board(t, o)
  s.test = test
  if (spec === false) rmSync(s.spec)
  else if (spec !== null) put(s.spec, spec)
  ok(loomCli('init', '--state', s.state, '--playbook', playbook, '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    ...(spec === false ? [] : ['--spec', s.spec]), '--layer-files', JSON.stringify({ spec: [spec === false ? s.goal : s.spec] }),
    ...(test ? ['--test', JSON.stringify(test)] : []), ...checks.flatMap((c) => ['--check', JSON.stringify(c)]), ...(measure ? ['--measure', put(path.join(s.docs, 'measure.json'), measure)] : [])))
  s.putGoal()
  assert.equal(next(s).action, 'expand_todo')
  s.none = put(path.join(s.docs, 'none.json'), [])
  return s
}
export const expandTodo = (s, skips = ['prd', 'spec']) => loomCli('expand-todo', '--state', s.state, ...skips.flatMap((x) => ['--skip', `${x}:既存の仕様を使う`]))
// skips の段（既定は prd・spec）を外して始まった run。
export function start(t, { skips, ...o } = {}) { const s = begin(t, o); ok(expandTodo(s, skips)); return s }
export const recordHand = (s, h, extra = []) => loomCli('record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
  ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []), ...extra)
export const record = (s, h, extra) => ok(recordHand(s, h, extra))

// ---------------- test ----------------

// `test-cli design --file` に渡す JSON はここだけで作る。ケースの番号は全単位で一意（2 つ目の単位は cases を渡す）。
export const CASE = caseOf(1, { condition: 'add(1, 2)', expect: '3 を返す' })
export const testUnit = (o = {}) => ({
  id: 'U9', title: '足し算のテスト', responsibility: 'SPEC-1 を確かめる', tests: ['src/app.test.mjs'], test_uses: [], pins: [], repros: [], covers: ['AC1'], partitions: [], cases: [CASE],
  doc: '# U9\n\nケース 1: add(1, 2) は 3 を返す\n', ...o,
})
export function submitTestDesign(s, input, args = []) {
  const file = put(path.join(s.docs, 'test-design.json'), Array.isArray(input) ? { units: input } : input)
  return testCli('design', '--state', s.state, '--repo', s.repo, '--file', file, ...args)
}
export const testDesignPath = (s) => path.join(s.state, 'out/test/design.json')
export const testStatus = (s) => readJson(path.join(s.state, 'out/test/status.json'))

// テストの担当の代わりに bodies（path → 本文）を書く。
export async function writeTests(s, bodies, { seen = [] } = {}) {
  const r = await driveTest(s.state, s.repo, {
    tests: ({ task, inputs, writeRepo }) => {
      seen.push({ inputs, design: readFileSync(inputs.design, 'utf8') })
      for (const rel of inputs.paths) writeRepo(rel, bodies[rel])
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }, { out: path.join(s.dir, 'wf-test') })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  return r
}
// テストの設計を固定し、テストを書き終える。2 度目からは同じ台帳で続ける。
export async function testsReady(s, units, bodies, o) {
  const d = submitTestDesign(s, units)
  assert.equal(d.code, 0, JSON.stringify(d))
  if (!existsSync(path.join(s.state, 'out/test/status.json'))) {
    const i = testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test')
    assert.equal(i.code, 0, JSON.stringify(i))
  }
  return writeTests(s, bodies, o)
}

// ---------------- verify ----------------

export const stageBefore = (s, h = HAND, argv = s.test ?? TEST_ARGV) => verifyCli('stage-before', '--state', s.state, '--repo', s.repo, '--stage', 'test', ...handArgs(h), ...(argv ? ['--test', JSON.stringify(argv)] : []))
export const recordBefore = (s, h = HAND) => verifyCli('write-findings', '--check', 'before', '--state', s.state, '--stage', 'test', ...handArgs(h))
// 落ちたケースの行の記録（VERIFY_BEFORE）。
export const beforeRowsPath = (s, h = HAND) => path.join(s.state, 'out/verify/stages/test', `before-${h.run}-${h.entry}-${h.round}.json`)
export const beforeRecordPath = (s, h = HAND) => path.join(s.state, 'out/verify/stages/test', `findings-${h.run}-${h.entry}-${h.round}-4-before.json`)
export const runVerify = (s, handlers = {}) => driveVerify(s.state, handlers, { out: path.join(s.dir, 'wf-verify') })

// 段の before を始めから記録まで流し、書いた記録を返す。
export async function passBefore(s, h = HAND) {
  const b = stageBefore(s, h)
  assert.equal(b.code, 0, JSON.stringify(b))
  const r = await runVerify(s)
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r))
  const w = recordBefore(s, h)
  assert.equal(w.code, 0, JSON.stringify(w))
  return readJson(beforeRecordPath(s, h))
}

// 段の full を始めから complete まで流す。渡す定義（checks・test・measure）は loom の next が手に載せたもので、given で差し替える。power は実行役の提出の差し替え。
export async function runFull(s, h, { given = {}, power } = {}) {
  assert.equal(h.check, 'full', JSON.stringify(h))
  const { checks, test, measure } = { ...h.verify, ...given }
  ok(verifyCli('stage-full', '--state', s.state, '--repo', s.repo, '--stage', h.stage, ...handArgs(numbers(h)),
    ...checks.flatMap((c) => ['--check', JSON.stringify(c)]), ...(test ? ['--test', JSON.stringify(test)] : []), ...(measure ? ['--measure', measure] : [])))
  const r = await runVerify(s, power ? { power: () => powerReport(power) } : {})
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r))
  return r
}
export const recordFull = (s, h) => verifyCli('write-findings', '--check', 'full', '--state', s.state, '--stage', h.stage, ...handArgs(numbers(h)))
// 段の full を始めから記録まで流す。手は確定しない。流した verify の段（steps）と、書いた指摘を返す。
export async function passFull(s, h, o) {
  const { steps } = await runFull(s, h, o)
  const w = ok(recordFull(s, h))
  return { steps, findings: readJson(path.join(s.state, 'out/verify/stages', h.stage, w.file)).findings }
}

// audit の記録と follow-up の記録（役の代わり）。goalRows は記録に足す goal の行（helpers/goal-rows.mjs の返り値）。awaiting は再現を待つ振る舞いの指摘、findings は確定した指摘（既定は合格）。
export function putAudit(s, stage, { hand = 4, goalRows = {}, ...h }, awaiting = [], findings = []) {
  const d = path.join(s.state, 'out/audit/stages', stage)
  const base = { schema: 1, run: h.run, entry: h.entry, round: h.round, hand, check: 'llm' }
  const rec = { ...base, method: 'llm', findings, ...goalRows }
  put(path.join(d, findingsFile(rec)), rec)
  put(path.join(d, followupsFile(base)), {
    ...base, reproduced: [],
    items: awaiting.map((claim, i) => ({ key: `k-${i + 1}`, class: 'awaiting_repro', claim, layer: stage === 'impl' ? 'impl' : 'test', severity: 'high', path: null, quote: '', basis: null, cause: null, command: null })),
  })
}
// 段の再現を始めから記録まで流す。役は「再現しなかった」を返す。seen に役の入力を積む。
export async function passRepro(s, stage, h, key, seen = []) {
  const args = ['--state', s.state, '--stage', stage, ...handArgs(h), '--key', key]
  const sr = verifyCli('stage-repro', '--repo', s.repo, ...args)
  assert.equal(sr.code, 0, JSON.stringify(sr))
  const r = await runVerify(s, {
    repro: ({ task, inputs }) => {
      seen.push(inputs)
      return { finding_id: task.id, verdict: 'not_reproduced', evidence_level: 3, command: 'node tool.mjs', summary: '再現しなかった', cleanup_done: true, evidence: [], notes: '' }
    },
  })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  const w = verifyCli('write-findings', ...args)
  assert.equal(w.code, 0, JSON.stringify(w))
  return w
}

// 設計の前の症状の再現を verify に流し、goal の再現の基準を「起きた」にする（design が repros を受ける前提）。
export async function showSymptom(s) {
  const i = verifyCli('init', '--state', s.state, '--repo', s.repo, '--mode', 'symptom')
  assert.equal(i.code, 0, JSON.stringify(i))
  const r = await runVerify(s, {
    repro: ({ task, writeEvidence }) => {
      writeEvidence('symptom.log', '落ちた\n')
      return { finding_id: task.id, verdict: 'reproduced', evidence_level: 4, command: 'node tool.mjs', summary: '症状が起きた', cleanup_done: true, evidence: [{ path: 'evidence/symptom.log', description: '症状' }], notes: '' }
    },
  })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
}

// ---------------- design・implement ----------------

const implUnit = (id, o) => ({ id, kind: 'code', title: `実装 ${id}`, responsibility: `${id} を作る`, paths: [], tests: [], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', ...o })
// 1 つのテストのファイルを 2 つの実装の単位が満たす設計。U1・U2 の欄は o で差し替える。
export function twoUnitArch(inputs, { U1 = {}, U2 = {}, boundaryTest } = {}) {
  const arch = defaultArch(inputs)
  return {
    ...arch,
    ...(boundaryTest !== undefined ? { boundaries: { ...arch.boundaries, test: boundaryTest } } : {}),
    units: [
      implUnit('U1', { paths: ['src/app.mjs'], tests: ['src/app.test.mjs'], ...U1 }),
      implUnit('U2', { paths: ['src/label.mjs'], depends_on: ['U1'], ...U2 }),
    ],
  }
}
export const initDesign = (s) => { const r = designCli('init', '--state', s.state, '--repo', s.repo, '--mode', 'create'); assert.equal(r.code, 0, JSON.stringify(r)) }
// 方式設計の提出を archs の順に出す（最後のものを使い回す）。役の入力（inputs）と提出の結果（submits。方式設計が先）も返す。
export async function runDesign(s, archs) {
  const inputs = []
  const log = []
  const r = await driveDesign(s.state, { arch: ({ inputs: x }) => { inputs.push(x); return twoUnitArch(x, archs[Math.min(inputs.length, archs.length) - 1]) } }, { out: path.join(s.dir, 'wf-design'), log })
  const submits = log.flatMap((e) => e.submits)
  return { ...r, inputs, submits }
}

export const IMPLS = { 'src/app.mjs': 'export const add = (a, b) => a + b\n', 'src/label.mjs': "export const label = 'app'\n" }
export const initImplement = (s) => implCli('init', '--state', s.state, '--repo', s.repo)
// 実装の段が済んだ黒板の跡: repo の実装と implement の status の契約。
export function leaveImplementation(s) {
  for (const [rel, text] of Object.entries(IMPLS)) put(inRepo(s, rel), text)
  put(path.join(s.state, 'out/implement/status.json'), {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    design_version: 'dv1', boundary_test: null, units: [{ id: 'U1', design_hash: 'dh1', impl_for: 'dh1', impl_hash: [], rounds: 0 }],
  })
}
// seen に、実装の役が受けた単位の id を積む。
export const runImplement = (s, seen = [], impls = IMPLS) => driveImpl(s.state, s.repo, {
  implement: ({ task, inputs, writeRepo }) => {
    seen.push(task.id)
    for (const rel of inputs.paths) writeRepo(rel, impls[rel])
    return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
  },
}, { out: path.join(s.dir, 'wf-implement') })

// ---------------- テストの本文 ----------------

// 担当が書くテストのファイル: [名前, 本文, options?] ごとに node:test のテストを 1 つ。ケースのテストの名前は契約の ID で始める。
export const testBody = (...tests) => `import test from 'node:test'\nimport assert from 'node:assert/strict'\n${tests.map(([name, code, o]) => `test(${JSON.stringify(name)}, ${o ? `${JSON.stringify(o)}, ` : ''}async () => {\n${code}\n})\n`).join('')}`
export const CASE_ID = contractCaseId(CASE)
// まだ無い実装はケースの中で import し、公開の口が在ることを assertion で確かめる。
export const ADD = (a, b, sum) => `  const m = await import('./app.mjs').catch(() => null)\n  assert.ok(m && m.add, 'add が無い')\n  assert.equal(m.add(${a}, ${b}), ${sum}, 'add(${a}, ${b}) が ${sum} を返さない')`
export const HOLDS = '  assert.equal(1 + 1, 2)'
export const BODY = {
  // 実装の 2 つの単位が揃って初めて通る。
  both: testBody([`${CASE_ID} add と label`, "  const a = await import('./app.mjs').catch(() => null)\n  const l = await import('./label.mjs').catch(() => null)\n  assert.ok(a && a.add(1, 2) === 3 && l && l.label === 'app', 'add と label が揃っていない')"]),
  add: testBody([`${CASE_ID} add`, ADD(1, 2, 3)]),
  // add と同じケースで、指紋だけが違う。
  addAgain: `// 書き直し\n${testBody([`${CASE_ID} add`, ADD(2, 2, 4)])}`,
  vacuous: '// 何も確かめない\n',
  killed: `${KILL}\n`,
}

// ---------------- create・fix の手 ----------------

export const TEST_FILE = 'src/app.test.mjs'
// 各 *Work は手の外の仕事（子の CLI・役の提出・検査の記録）だけをして、確定に渡す引数を返す。確定は呼び手の口（record-hand か single-hand の record）がする。
// 検査の手のうち、どちらの段でも同じもの（audit の記録・再現・loom が指摘を受ける機械検査）。
export async function reviewWork(s, h, { awaiting = [], repro = [] } = {}) {
  if (h.method === 'llm') putAudit(s, h.stage, { ...numbers(h), hand: h.hand, goalRows: goalRows(s.state, h) }, h.hand === 4 ? awaiting : [])
  if (h.check === 'repro') await passRepro(s, h.stage, numbers(h), h.repro_key, repro)
  const loomChecks = ['test_ownership', 'design_spec', 'impl_ownership']
  return loomChecks.includes(h.check) ? ['--findings-file', s.none] : []
}
// `test` の段の 1 つの手。テストの設計は units、テストの本文は bodies（既定は TEST_FILE に body）。before の記録は befores に積む。
// 差し戻った周（2 以降）の手 1 は設計を変えずに rework だけする。redesign が true なら、その周の units を出し直してから rework する。
export async function testWork(s, h, { units = [testUnit()], body = BODY.both, bodies = { [TEST_FILE]: body }, redesign = false, befores = [], writer = [], ...rest } = {}) {
  if (h.hand === 1) {
    if (h.round === 1 || redesign) ok(submitTestDesign(s, units))
    if (h.round === 1) ok(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test'))
    else ok(testCli('rework', '--state', s.state, '--unit', 'U9', '--cause', '差し戻しの指摘を直す'))
    return targets([testDesignPath(s)])
  }
  if (h.hand === 3) {
    await writeTests(s, bodies, { seen: writer })
    const files = Object.keys(bodies).map((f) => inRepo(s, f))
    return [...targets(files), '--layer-files', JSON.stringify({ test: files })]
  }
  if (h.check === 'before') { befores.push(await passBefore(s, numbers(h))); return [] }
  return reviewWork(s, h, rest)
}
// `impl` の段の 1 つの手。差し戻った周（2 以降）の手 1・手 3 は、設計も実装も変えずに記録だけする。設計の差し替えは arch、実装の本文は impls、手 3 で実装の後に repo へ置くものは after。registered が false なら手 3 の対象を登録しない。
export async function implWork(s, h, { architect = [], arch = {}, impls = IMPLS, after = {}, registered = true, full, ...rest } = {}) {
  if (h.hand === 1) {
    if (h.round === 1) {
      initDesign(s)
      const d = await runDesign(s, [arch])
      assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d))
      architect.push(...d.inputs)
    }
    return targets([path.join(s.state, 'out/design/design.json')])
  }
  if (h.hand === 3) {
    if (h.round === 1) {
      ok(initImplement(s))
      const r = await runImplement(s, [], impls)
      assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
      for (const [rel, text] of Object.entries(after)) put(inRepo(s, rel), text)
    }
    return registered ? targets(Object.keys(impls).map((f) => inRepo(s, f))) : []
  }
  if (h.check === 'full') { await passFull(s, h, full); return [] }
  return reviewWork(s, h, rest)
}
// 仕事をして、通常の口（record-hand）で確定する。
export const reviewHand = async (s, h, o) => record(s, h, await reviewWork(s, h, o))
export const testHand = async (s, h, o) => record(s, h, await testWork(s, h, o))
export const implHand = async (s, h, o) => record(s, h, await implWork(s, h, o))

// 機能が無いことによる「知らないコマンド・引数」を、確かめたい拒否と取り違えない。
export function refused(r, pattern = null) {
  assert.notEqual(r.code, 0, `拒まずに受けた: ${JSON.stringify(r)}`)
  assert.doesNotMatch(String(r.error), /知らないコマンド|受けない引数/)
  if (pattern) assert.match(String(r.error), pattern)
}
