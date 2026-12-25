// `create`・`fix` の `impl` の手 4 の `full`: 実装の後の check・テスト・測定・変異を verify が流し、その記録だけで手が確定することの受け入れ。
// loom・design・test・implement・verify は本物の CLI で流し、代置するのは役の提出と audit の記録だけ（helpers/loom-test-stage.mjs）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  BODY, CASE, CRITERIA, IMPLS, TEST_ARGV, TEST_FILE, beforeRowsPath, begin, expandTodo, implHand, inRepo, loomCli, next, ok, passFull, put, readJson, record, recordFull,
  recordHand, refused, reviewHand, runFull, runVerify, showSymptom, start, targets, testBody, testHand, testUnit, verifyCli,
} from './helpers/loom-test-stage.mjs'
import { caseOf, contractCaseId } from './helpers/test-design.mjs'

// ---------------- 題材 ----------------

const APP = 'src/app.mjs'
const LABEL_TEST = 'src/label.test.mjs'
const PIN = 'src/pin.test.mjs'
const BOUNDARY = 'tests/design-boundaries.test.mjs'
const app = (extra = '') => ({ ...IMPLS, [APP]: `${IMPLS[APP]}${extra}` })

// 測定の道具: 実装が export する ms を、1 回ごとに 1 ずつ揺らして返す。実装が無ければ 100 ms。
const BENCH = `import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const n = existsSync('.cnt') ? Number(readFileSync('.cnt', 'utf8')) : 0
writeFileSync('.cnt', String(n + 1))
const m = await import('./src/app.mjs').catch(() => ({}))
console.log(JSON.stringify({ value: (m.ms ?? 100) + (n % 3) - 1, unit: 'ms', errors: m.errors ?? 0, work: 10, config: 'c1' }))
`
const cites = CRITERIA.none.cites
const NUMERIC = { id: 'AC1', text: '200 ms を超えない', cites, kind: 'numeric', fail: { op: '>', value: 200, unit: 'ms', cites } }
const MEASURE = [{ criterion: 'AC1', argv: ['node', 'bench.mjs'] }]
const measured = { criteria: [NUMERIC], measure: MEASURE, repoFiles: { 'bench.mjs': BENCH } }
const SOUND = { criterion: 'AC1', verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: '制限要因は CPU' }
// テストが見つける変異と、同じ値を返すので生き残る変異。
const CAUGHT = { unit: 'U1', path: APP, find: 'a + b', replace: 'a - b', why: '足し算を引き算にする' }
const SURVIVES = { ...CAUGHT, replace: 'b + a', why: '足す順を入れ替える' }

// 今も成り立つ丸め方（AC2）を固定するテストと、それを受け持つ単位。
const PIN_CASE = caseOf(2, { spec_ids: ['AC2'], condition: '1.6 を丸める', expect: '2 のまま', before: 'pass' })
const ROUND = 'export const round = Math.round\n'
const PINNED = {
  units: [testUnit({ tests: [TEST_FILE, PIN], pins: [PIN], covers: ['AC1', 'AC2'], cases: [CASE, PIN_CASE] })],
  bodies: { [TEST_FILE]: BODY.add, [PIN]: testBody([`${contractCaseId(PIN_CASE)} 丸め`, "  const m = await import('./app.mjs')\n  assert.equal(m.round(1.6), 2)"]) },
  arch: { U1: { tests: [TEST_FILE, PIN], pins: [PIN], covers: ['AC1', 'AC2'] } },
}

// ---------------- 進め方 ----------------

const step = (s, h, o) => (h.stage === 'test' ? testHand : implHand)(s, h, { body: BODY.add, ...o })
// 止まるか、until が真になる手まで進めて、その next を返す。
async function advance(s, o = {}, until = () => false) {
  for (let i = 0; i < 40; i++) {
    const h = next(s)
    if (h.action !== 'hand' || until(h)) return h
    await (h.stage === 'analyze' ? (o.analyze ?? analyzeHand)(s, h, o) : step(s, h, o))
  }
  throw new Error('手が終わらない')
}
// `impl` の手 4 の、所有の検査の次の機械検査。ここが full でなければ、以降の拒否は確かめたいものでない。
async function toFull(s, o) {
  const h = await advance(s, o, (x) => x.stage === 'impl' && x.hand === 4 && x.check !== 'impl_ownership')
  assert.equal(h.check, 'full', JSON.stringify(h))
  return h
}
const roles = (steps) => steps.filter((x) => x.call).length
const asked = (end) => Object.fromEntries(end.report.asked.map((x) => [x.id, x.state]))
const completes = (end) => { assert.equal(end.stop, 'complete', JSON.stringify(end)); return end }
// record-hand は拒み、next は同じ手を返す。
function unsettled(s, h) {
  refused(recordHand(s, h))
  const again = next(s)
  assert.equal(again.subject, h.subject, JSON.stringify(again))
}

// ---------------- 1・2・4: 流れと差し戻し ----------------

test('全て通る create は、check・テスト・固定のファイル・測定・変異を 1 体の runner で流して complete になり、流した定義と照らしたファイルを記録に残す', async (t) => {
  const check = ['node', '-e', 'process.exit(0)']
  const s = start(t, { ...measured, criteria: [NUMERIC, CRITERIA.invariant], checks: [check], repoFiles: { ...measured.repoFiles, [APP]: ROUND } })
  const o = { ...PINNED, impls: app(ROUND) }
  const h = await toFull(s, o)
  const { steps, findings } = await passFull(s, h, { power: { mutants: [CAUGHT], numeric_reviews: [SOUND] } })
  assert.deepEqual(findings, [])
  assert.equal(roles(steps), 1)
  const { files, checks, test: argv, measure } = readJson(path.join(s.state, 'out/verify/stages/impl', `after-${h.todo_run}-${h.entry}-${h.round}.json`))
  assert.deepEqual({ checks, argv, measure }, { checks: [check], argv: TEST_ARGV, measure: [{ ...MEASURE[0], runs: 5 }] })
  for (const f of [APP, TEST_FILE, PIN, BOUNDARY]) assert.ok(files.some((x) => x.path.endsWith(f)), `${f}: ${JSON.stringify(files)}`)
  // record-hand を呼ばなくても、next は verify の complete と記録から手を確定して進む。
  assert.equal(next(s).method, 'llm')
  const end = completes(await advance(s, o))
  assert.deepEqual(asked(end), { G1: 'met', AC1: 'met', AC2: 'met' })
})

// boundary_test だけが落ちるよう、テストの argv は src の下だけを流す。
const SRC_ONLY = ['node', '--test', '--test-reporter=junit', 'src/**/*.test.mjs']
// 単位に属さない、実装の前から在るテスト。実装が keep を変えると落ちる。
const OLD_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('既存', async () => { assert.equal((await import('../src/app.mjs')).keep, 1) })\n"
const PIN_RUN = { criteria: [CRITERIA.none, CRITERIA.invariant], repoFiles: { [APP]: ROUND } }
const FAILS = {
  '固定のファイルが落ちる': { run: PIN_RUN, hands: PINNED, says: PIN },
  '--check が落ちる': { run: { checks: [['node', '-e', 'process.exit(1)']] } },
  'テストが落ちる': { hands: { impls: { ...IMPLS, [APP]: 'export const add = (a, b) => a - b\n' } } },
  'boundary_test が落ちる': { run: { test: SRC_ONLY }, hands: { after: { [APP]: `import './label.mjs'\n${IMPLS[APP]}` } } },
  // 比べる元（書いたテストを除いた写し）も落ちるので、固定のファイルの結果は確かめられない。
  '固定のファイルがある run で、既存のテストを実装が壊す': {
    run: { ...PIN_RUN, repoFiles: { [APP]: `${ROUND}export const keep = 1\n`, 'tests/old.test.mjs': OLD_TEST } }, hands: { ...PINNED, impls: app(`${ROUND}export const keep = 2\n`) }, says: 'check T1',
  },
  '固定のファイルがある run で、boundary_test が落ちる': { run: PIN_RUN, hands: { ...PINNED, impls: app(ROUND), after: { [APP]: `import './label.mjs'\n${app(ROUND)[APP]}` } }, says: BOUNDARY },
  '数値の基準が未達だ': { run: measured, hands: { impls: app('export const ms = 300\n') } },
}
for (const [name, { run, hands, says = '' }] of Object.entries(FAILS)) {
  test(`${name}と、runner を起動せずに impl の指摘になり、周 2 の手 1 に差し戻る。同じ実装で流し直しても指摘の文は変わらない`, async (t) => {
    const s = start(t, run)
    const h = await toFull(s, hands)
    const { steps, findings } = await passFull(s, h)
    assert.equal(roles(steps), 0, JSON.stringify(steps))
    assert.ok(findings.length > 0 && findings.every((f) => f.layer === 'impl' && f.severity === 'block'), JSON.stringify(findings))
    assert.ok(JSON.stringify(findings).includes(says), JSON.stringify(findings))
    const claims = (xs) => xs.map((f) => f.claim)
    assert.deepEqual(claims((await passFull(s, h)).findings), claims(findings))
    record(s, h)
    const back = next(s)
    assert.deepEqual([back.stage, back.round, back.hand], ['impl', 2, 1], JSON.stringify(back))
  })
}

// repo の外に在れば環境が整っていることにするファイル。まだ無い path を返す。
function outside(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-full-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'ready')
}

test('環境のせいで落ちた check は、環境だけを直して実装を変えずに周 2 の full まで進むと流し直され、complete まで進む', async (t) => {
  const env = outside(t)
  const s = start(t, { checks: [['node', '-e', `process.exit(require('node:fs').existsSync(${JSON.stringify(env)}) ? 0 : 1)`]] })
  const h = await toFull(s)
  assert.ok((await passFull(s, h)).findings.length > 0)
  record(s, h)
  put(env, 'ok')
  const again = await toFull(s)
  assert.equal(again.round, 2)
  assert.deepEqual((await passFull(s, again, { power: { mutants: [CAUGHT] } })).findings, [])
  record(s, again)
  completes(await advance(s))
})

test('落ちた測定は、同じ手で stage-full からやり直すと測り直され、直っていれば指摘 0 件で確定する', async (t) => {
  const env = outside(t)
  const bench = `import { existsSync } from 'node:fs'\nconsole.log(JSON.stringify({ value: existsSync(${JSON.stringify(env)}) ? 100 : 300, unit: 'ms', errors: 0, work: 10, config: 'c1' }))\n`
  const s = start(t, { ...measured, repoFiles: { 'bench.mjs': bench } })
  const h = await toFull(s)
  assert.ok((await passFull(s, h)).findings.length > 0)
  put(env, 'ok')
  assert.deepEqual((await passFull(s, h, { power: { mutants: [CAUGHT], numeric_reviews: [SOUND] } })).findings, [])
  record(s, h)
  assert.equal(next(s).method, 'llm')
})

// ---------------- 3・8: 開示 ----------------

test('判断不能の測定は開示つきで complete になり、満たしたと言わない', async (t) => {
  const s = start(t, measured)
  const end = completes(await advance(s, { impls: app('export const errors = 1\n'), full: { power: { mutants: [CAUGHT], numeric_reviews: [SOUND] } } }))
  assert.equal(asked(end).AC1, 'unverified')
  assert.ok(end.report.disclosures.some((x) => x.includes('AC1') && x.includes('判断不能')), end.report.disclosures.join('\n'))
})

test('生き残った変異と、変異を当てていない単位は、run を止めずに報告に出る', async (t) => {
  const s = start(t)
  const second = caseOf(2, { condition: 'label', expect: 'app' })
  const end = completes(await advance(s, {
    units: [testUnit({ tests: [TEST_FILE, LABEL_TEST], cases: [CASE, second] })],
    bodies: { [TEST_FILE]: BODY.add, [LABEL_TEST]: testBody([`${contractCaseId(second)} label`, "  const m = await import('./label.mjs').catch(() => null)\n  assert.ok(m && m.label === 'app', 'label が無い')"]) },
    arch: { U2: { tests: [LABEL_TEST] } },
    full: { power: { mutants: [SURVIVES] } },
  }))
  const lines = end.report.disclosures
  assert.ok(lines.some((x) => x.includes('変異が生き残った') && x.includes('U1')), lines.join('\n'))
  assert.ok(lines.some((x) => x.includes('単位 U2 に変異を当てていない')), lines.join('\n'))
})

// ---------------- 5: fix の基準値 ----------------

const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
// `fix` の analyze の 1 つの手。手 3 は verify の symptom で変更前の基準値を測り、分析の担当の 2 つの文書を置く。
// forget なら周 1 の手 3 で --measure を渡し忘れ、周 2 の手 3 で symptom に渡す。goal に再現の基準（CRITERIA.repro）がある run は reproAnalyzeHand を使う。
async function analyzeHand(s, h, { forget = false } = {}) {
  const out = path.join(s.state, 'out/analyze')
  if (h.hand === 2 && h.check === 'analysis_design') put(path.join(out, 'design.json'), { schema: 1, targets: [APP], viewpoints: ['速さ'], refs: [APP] })
  if (h.hand !== 3) return reviewHand(s, h)
  const measure = forget && h.round === 1 ? [] : ['--measure', path.join(s.docs, 'measure.json')]
  ok(h.round === 1 ? verifyCli('init', '--state', s.state, '--repo', s.repo, '--mode', 'symptom', ...measure) : verifyCli('symptom', '--state', s.state, ...measure))
  const r = await runVerify(s)
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r))
  const log = put(path.join(s.state, 'verify/evidence/analysis.log'), '100 ms\n')
  put(path.join(out, 'analysis.json'), {
    schema: 1, behavior: ['ms を返す'], structure: [`${APP} が ms を export する`], symptoms: [],
    runs: [{ command: 'node bench.mjs', evidence: [{ base: 'run', path: 'verify/evidence/analysis.log', sha256: sha256(log) }] }],
  })
  return record(s, h)
}

test('fix は手 3 で測った変更前の値と実装の後を比べる: 速くなれば満たして complete、失敗とする値の内でも変更前より遅ければ差し戻る', async (t) => {
  const run = { ...measured, playbook: 'fix', repoFiles: { ...measured.repoFiles, [APP]: 'export const ms = 100\n' } }
  const faster = start(t, run)
  const end = completes(await advance(faster, { impls: app('export const ms = 50\n'), full: { power: { mutants: [CAUGHT], numeric_reviews: [SOUND] } } }))
  assert.equal(asked(end).AC1, 'met')

  const slower = start(t, run)
  const h = await toFull(slower, { impls: app('export const ms = 150\n') })
  await passFull(slower, h)
  record(slower, h)
  const back = next(slower)
  assert.deepEqual([back.stage, back.round, back.hand], ['impl', 2, 1], JSON.stringify(back))
})

test('fix の手 3 で --measure を渡し忘れると analyze の周 2 の手 1 に差し戻り、symptom に渡せば先へ進む。測って判断不能なら差し戻らない', async (t) => {
  const left = (h) => h.stage !== 'analyze' || h.round === 2
  const run = (ms) => ({ ...measured, playbook: 'fix', repoFiles: { ...measured.repoFiles, [APP]: ms } })
  const s = start(t, run('export const ms = 100\n'))
  const back = await advance(s, { forget: true }, left)
  assert.deepEqual([back.stage, back.round, back.hand], ['analyze', 2, 1], JSON.stringify(back))
  assert.ok(back.open_findings.some((f) => f.layer === 'analysis' && JSON.stringify(f).includes('AC1')), JSON.stringify(back.open_findings))
  const on = await advance(s, { forget: true }, (h) => h.stage !== 'analyze' || h.round === 3)
  assert.deepEqual([on.stage, on.hand], ['test', 1], JSON.stringify(on))

  const unsure = await advance(start(t, run('export const errors = 1\n')), {}, left)
  assert.deepEqual([unsure.stage, unsure.hand], ['test', 1], JSON.stringify(unsure))
})

// ---------------- 仕様書の無い依頼 ----------------

// 目標の文書を仕様の層に渡した run を止まるまで進め、test・impl の LLM の検査が、どれも自分の層を目標の文書に照らしたことを確かめる。
async function withoutSpec(s, o) {
  const against = []
  const end = completes(await advance(s, o, (h) => {
    if (h.method === 'llm' && h.stage !== 'analyze') against.push([h.stage, h.hand, h.audit.stage_hand.basis[h.stage].includes(s.goal)])
    return false
  }))
  assert.deepEqual(against, [['test', 2, true], ['test', 4, true], ['impl', 2, true], ['impl', 4, true]])
  return end
}

test('仕様書の無い create は、prd・spec を外して目標の文書を仕様の層に渡せば、それに照らして complete になる', async (t) => {
  const end = await withoutSpec(start(t, { spec: false }), { full: { power: { mutants: [CAUGHT] } } })
  assert.deepEqual(asked(end), { G1: 'met', AC1: 'met' })
})

// 再現の基準を受け持つケースと、その症状（負の数を足すと落ちる）が起きる今の実装。
const REPRO_TEST = 'src/repro.test.mjs'
const REPRO_CASE = caseOf(2, { spec_ids: ['AC3'], condition: 'add(-1, -2)', expect: '-3 を返す' })
const BROKEN = "export const add = (a, b) => { if (a < 0 || b < 0) throw new RangeError('負の数'); return a + b }\n"
const REPRO = {
  units: [testUnit({ tests: [REPRO_TEST], repros: [REPRO_TEST], covers: ['AC3'], cases: [REPRO_CASE] })],
  bodies: { [REPRO_TEST]: testBody([`${contractCaseId(REPRO_CASE)} 負の数`, "  const { add } = await import('./app.mjs')\n  let got\n  try { got = add(-1, -2) } catch (e) { got = e.message }\n  assert.equal(got, -3, `負の数を足した結果が ${got}`)"]) },
  arch: { U1: { tests: [REPRO_TEST], repros: [REPRO_TEST], covers: ['AC3'] }, U2: { covers: ['AC3'] } },
}
// analyze の手 3 で verify が症状を再現し、分析の担当がその実行を根拠に置く。
async function reproAnalyzeHand(s, h) {
  if (h.hand !== 3) return analyzeHand(s, h)
  await showSymptom(s)
  put(path.join(s.state, 'out/analyze/analysis.json'), {
    schema: 1, behavior: ['負の数を足すと落ちる'], structure: [`${APP} が add を export する`], symptoms: [{ criterion: 'AC3', verdict: 'reproduced' }],
    runs: [{ command: 'node tool.mjs', evidence: [{ base: 'run', path: 'verify/evidence/symptom.log', sha256: sha256(path.join(s.state, 'verify/evidence/symptom.log')) }] }],
  })
  return record(s, h)
}

test('再現の基準つきの fix は、仕様書が無くても、再現のテストが実装の前に落ち、実装の後に通って complete になる', async (t) => {
  const s = start(t, { spec: false, playbook: 'fix', criteria: [CRITERIA.repro], repoFiles: { [APP]: BROKEN } })
  const befores = []
  const end = await withoutSpec(s, { ...REPRO, befores, analyze: reproAnalyzeHand, full: { power: { mutants: [CAUGHT] } } })
  // 実装の前: 指摘は無く、再現のケースが落ちた行が記録にある。
  assert.deepEqual(befores.map((x) => x.findings), [[]])
  const { rows } = readJson(beforeRowsPath(s))
  assert.deepEqual(rows.map((r) => [r.id, r.path, r.state]), [[contractCaseId(REPRO_CASE), REPRO_TEST, 'fail']])
  assert.deepEqual(asked(end), { G1: 'met', AC3: 'met' })
})

test('再現のテストが実装の後も落ちる fix は complete にならず、impl の周 2 に差し戻る', async (t) => {
  const s = start(t, { spec: false, playbook: 'fix', criteria: [CRITERIA.repro], repoFiles: { [APP]: BROKEN } })
  const h = await toFull(s, { ...REPRO, analyze: reproAnalyzeHand, impls: { ...IMPLS, [APP]: BROKEN } })
  const { findings } = await passFull(s, h)
  assert.ok(findings.some((f) => f.layer === 'impl' && f.severity === 'block' && f.claim.includes(REPRO_TEST)), JSON.stringify(findings))
  record(s, h)
  const back = next(s)
  assert.deepEqual([back.stage, back.round, back.hand], ['impl', 2, 1], JSON.stringify(back))
})

// ---------------- 6: 定義の渡し忘れ ----------------

const FAILING = ['node', '-e', 'process.exit(1)']
test('--check を渡し忘れた結果では手が確定せず、渡し直せばその check が流れて差し戻る', async (t) => {
  const s = start(t, { checks: [FAILING] })
  const h = await toFull(s)
  assert.deepEqual(h.verify, { checks: [FAILING], test: TEST_ARGV, measure: null })
  await runFull(s, h, { given: { checks: [] } })
  // verify は渡されなかった定義を知らないので記録を書く。止めるのは loom の照合だけ。
  ok(recordFull(s, h))
  unsettled(s, h)
  assert.ok((await passFull(s, h)).findings.length > 0)
  record(s, h)
  assert.equal(next(s).round, 2)
})

const OTHERS = {
  '違う --check を渡した結果': { run: { checks: [FAILING] }, given: () => ({ checks: [['node', '-e', 'process.exit(0)']] }), fails: true },
  '--measure を渡し忘れた結果': { run: measured, given: () => ({ measure: null }), unwritten: true },
  '違う --measure を渡した結果': { run: measured, given: (s) => ({ measure: put(path.join(s.docs, 'other.json'), [{ criterion: 'AC1', argv: ['node', 'bench.mjs', '--fast'] }]) }) },
}
for (const [name, { run, given, unwritten, fails = false }] of Object.entries(OTHERS)) {
  test(`${name}では、record-hand でも next でも手が確定しない${unwritten ? '' : '。正しい定義で流し直せば確定する'}`, async (t) => {
    const s = start(t, run)
    const h = await toFull(s)
    await runFull(s, h, { given: given(s), power: { mutants: [CAUGHT], numeric_reviews: run.measure && given(s).measure ? [SOUND] : [] } })
    // 数値の基準に測定の行が無ければ verify が記録を拒む。違う定義の記録は書けて、loom が拒む。
    if (unwritten) refused(recordFull(s, h))
    else ok(recordFull(s, h))
    unsettled(s, h)
    if (unwritten) return
    // 手が載せた正しい定義で流し直せば、置き換わって確定する。
    const { findings } = await passFull(s, h, { power: { mutants: [CAUGHT], numeric_reviews: run.measure ? [SOUND] : [] } })
    assert.equal(findings.length > 0, fails, JSON.stringify(findings))
    record(s, h)
  })
}

// ---------------- 7: 古い結果 ----------------

// 中身の振る舞いを変えずに、指紋だけを変える。
const touch = (s, rel) => put(inRepo(s, rel), `${readFileSync(inRepo(s, rel), 'utf8')}// 変えた\n`)
const POWER = { power: { mutants: [CAUGHT] } }

for (const [name, file, when] of [['実装', APP, 'after'], ['テスト', TEST_FILE, 'after'], ['boundary_test ', BOUNDARY, 'after'], ['記録を書く前に boundary_test ', BOUNDARY, 'before']]) {
  test(`${name}を変えた後の古い結果では、record-hand でも next でも手が確定しない`, async (t) => {
    const s = start(t)
    // 対象を登録しない run では手の版が実装の変化を拾わないので、止めるのは full の記録の照合だけになる。
    const h = await toFull(s, { registered: false })
    if (when === 'after') await passFull(s, h, POWER)
    else await runFull(s, h, POWER)
    touch(s, file)
    if (when === 'before') recordFull(s, h)
    // テストが変わると照らす先の版が変わり、next は設計の手から返す。
    if (file === TEST_FILE) {
      refused(recordHand(s, h))
      assert.equal(next(s).hand, 1)
    } else unsettled(s, h)
  })
}

for (const [name, file, registered] of [['実装', APP, true], ['手 3 の対象を登録しない run の実装', APP, false], ['手 3 の対象を登録しない run の boundary_test ', BOUNDARY, false]]) {
  test(`full が確定した後に${name}が変われば、手 4 のほかの検査より前に full が返り直す`, async (t) => {
    const s = start(t)
    const h = await toFull(s, { registered })
    await passFull(s, h, POWER)
    record(s, h)
    assert.equal(next(s).method, 'llm')
    touch(s, file)
    const again = await advance(s, {}, (x) => x.check !== 'impl_ownership')
    assert.deepEqual([again.stage, again.round, again.hand, again.check], ['impl', 1, 4, 'full'], JSON.stringify(again))
  })
}

test('全ての段が合格した後、未解決の事項を待つ間に boundary_test が変われば、解決しても complete にせず impl が古いと示す', async (t) => {
  const s = start(t)
  const item = (flag, v) => ok(loomCli('record-hand', '--state', s.state, `--${flag}`, JSON.stringify(v)))
  item('hold', { id: 'I:a', requirement: 'G1', quote: '足し算と名前がどちらも動く', case: 'a', waits: 'evidence', action: '測る', resume: '環境が揃う' })
  item('release', { id: 'I:a', arrived: '環境', refs: ['env:a'] })
  const waiting = await advance(s, { registered: false, full: POWER })
  assert.equal(waiting.stop, 'blocked', JSON.stringify(waiting))
  assert.ok(waiting.reasons.some((r) => r.startsWith('I:a が未解決')), waiting.reasons.join('\n'))
  touch(s, BOUNDARY)
  item('resolve', { id: 'I:a', refs: ['test:a'], versions: { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }, evidence: [{ kind: 'observation', at: 'a', text: '確かめた' }] })
  const end = next(s)
  assert.deepEqual([end.stop, end.cause, end.resume && end.resume.stage], ['blocked', 'insufficient_evidence', 'impl'], JSON.stringify(end))
})

// ---------------- 10: 始める前の条件と、文書だけの依頼 ----------------

test('数値の基準に --measure の定義が無ければ expand-todo が拒む', (t) => {
  refused(expandTodo(begin(t, { criteria: [NUMERIC] })), /--measure/)
})

const NO_TEST = ['prd', 'spec', 'test']
test('文書だけの依頼は、test を外して runner を起動せずに complete になる', async (t) => {
  const s = start(t, { skips: NO_TEST, test: null })
  const docs = { 'docs/add.md': '# 足し算\n', 'docs/label.md': '# 名前\n' }
  const [one, two] = Object.keys(docs)
  const o = { impls: docs, arch: { U1: { kind: 'doc', paths: [one], tests: [] }, U2: { kind: 'doc', paths: [two], tests: [] }, boundaryTest: '' } }
  const h = await toFull(s, o)
  assert.equal(roles((await passFull(s, h)).steps), 0)
  record(s, h)
  completes(await advance(s, o))
})

test('test を外した run の設計に code の単位があれば、impl の手 1 の後に next が止まり、test を外さないやり直し方を返す', async (t) => {
  const s = start(t, { skips: NO_TEST })
  const end = await advance(s, { arch: { U2: { tests: [LABEL_TEST] } } }, (h) => h.hand !== 1)
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  const text = JSON.stringify([end.reasons, end.report.actions])
  for (const w of ['--cancel', 'expand-todo', '--skip test']) assert.ok(text.includes(w), `${w}: ${text}`)
})
