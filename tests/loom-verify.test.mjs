// S7 結合テスト: design → test → implement → verify（check + e2e + repro）の実契約連携を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, hashFiles, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { setup as setupDesign, validGoal } from '../.agents/skills/design/scripts/test-harness.mjs'
import { cli as testCli, drive as driveTest } from '../.agents/skills/test/scripts/test-harness.mjs'
import { cli as implCli, drive as driveImpl } from '../.agents/skills/implement/scripts/test-harness.mjs'
import { IMPL, TESTS, TEST_ARGV, attachDesignDocs, auditStatusFixture, cli as verifyCli, drive as driveVerify, e2eReport, putContract, toolText } from '../.agents/skills/verify/scripts/test-harness.mjs'
import { cli as retroCli } from '../.agents/skills/retro/scripts/test-harness.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'

test('design → test → implement → verify（check + e2e + repro）結合: 実契約経由で完了し証拠が残る', async (t) => {
  const s = setupDesign(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, {}, { out: s.d })).stop.stop, 'complete')

  assert.equal(implCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveImpl(s.state, s.repo, {}, { out: s.d })).stop.stop, 'complete')

  // verify: check + e2e を実行
  const checkArgv = JSON.stringify(['node', '-e', 'console.log("check-ok")'])
  assert.equal(verifyCli('init', '--state', s.state, '--repo', s.repo, '--check', checkArgv).code, 0)
  const vr = await driveVerify(s.state, {}, { out: s.d })
  assert.equal(vr.stop.stop, 'complete')
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.checks.passed, true)
  assert.equal(vst.e2e.outcome, 'passed')
  assert.ok(vst.impl_key)

  // audit が振る舞いの指摘を出した後に verify repro で再現を追加
  putContract(s.state, 'audit', 'status-impl.json', auditStatusFixture([
    { id: 'F1', claim: '不正引数で終了コード 0 を返す', layer: '実装', severity: 'high', evidence_level: 2, claim_kind: 'behavior', paths: ['src/auth.mjs'], groups: [] },
  ]))
  const rep = verifyCli('repro', '--state', s.state, '--phase', 'impl')
  assert.equal(rep.code, 0)
  assert.deepEqual(rep.added, ['F1'])

  const vr2 = await driveVerify(s.state, {}, { out: s.d })
  assert.equal(vr2.stop.stop, 'complete')
  const vst2 = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst2.repro.length, 1)
  assert.equal(vst2.repro[0].finding_id, 'F1')
  assert.equal(vst2.repro[0].verdict, 'reproduced')
  assert.equal(vst2.repro[0].evidence_level, 5)
})

// ---------------- テストの検出力（#326）の通しのテスト（verify の references/design.md「通しのテスト」） ----------------
// loom の next から本物の test・verify・retro・loom の CLI を通す。goal と design の契約は手で置き、役（test_writer・runner・probe）は偽物。

const loom = (...argv) => {
  const r = loomMain(argv)
  return { code: r.code, ...r.output }
}
const statusOf = (extra = {}) => ({
  schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null,
  events: [], calls: [], agents_total: 0, unseen: [], ...extra,
})
// 弱いテスト：実装が無ければ固定の文で落ちるが、add の中身を確かめない（実装の後の変異で落ちない）。
const WEAK_TEST = "const m = await import('./app.mjs').catch(() => null)\nif (!m || typeof m.add !== 'function') throw new Error('add が関数として公開されていない')\n"

// 隣り合う repo と stateDir を作り、goal・design の契約を置いて loom を --test つきで init する。
// #327 の通しのテストのために、goal の基準（criteria）、repo に始めから置くファイル（files。今の実装）、mode、
// --test を渡すか（test）、design の契約を置くか（design）、--audit-phases（auditPhases）を変えられる。単位の pins・covers も渡せる。
function setupPowerRun(t, { units = null, criteria = null, files = {}, mode = 'create', test = true, design = true, auditPhases = 'impl', measure = null } = {}) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-power-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  const docs = path.join(d, 'docs')
  for (const x of [repo, state, docs]) mkdirSync(x, { recursive: true })
  writeFileSync(path.join(repo, 'tool.mjs'), toolText(path.join(d, 'runs.jsonl')))
  writeFileSync(path.join(docs, 'request.md'), '足し算の関数を作る。\n')
  writeFileSync(path.join(docs, 'goal.md'), 'G1: add が和を返す。\n')
  writeFileSync(path.join(docs, '_architecture.md'), '# 方式設計\n')
  writeFileSync(path.join(docs, 'U1.md'), '# U1\n')
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
    writeFileSync(path.join(repo, rel), text)
  }
  const goal = criteria ? validGoal({ criteria }) : validGoal()
  putContract(state, 'goal', 'goal.json', goal)
  putContract(state, 'goal', 'status.json', statusOf({ verified_goal_version: goal.version }))
  const unitOf = ({ id, paths, tests, pins = [], repros = [], covers = ['AC1'] }) => ({
    id, kind: 'code', title: `単位 ${id}`, responsibility: `${id} の責務`,
    paths, tests, pins, repros, test_uses: [], depends_on: [], covers,
    uncertainty: 'low', uncertain_about: '',
    design_hash: `h-${id.toLowerCase()}-v1`, file: 'docs/U1.md', rounds: 0,
  })
  const all = (units || [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }]).map(unitOf)
  const unit = all[0]
  if (design) {
    // 設計の写し（design の references/design.md「設計の写し」）: design の代わりに out/design/docs/ へ添付を置き、名前と指紋の契約を書く。
    putContract(state, 'design', 'design.json', attachDesignDocs(path.join(state, 'out', 'design', 'docs'), {
      schema: 1, goal_version: goal.version, version: 'design-v1', link_pattern: 'U\\d+',
      units: all, contracts: [], copies: [],
      landings: [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: all.map((u) => u.id) }], landings_version: 'lv1',
    }))
    putContract(state, 'design', 'status.json', statusOf())
  }
  const targets = mode === 'create' ? [] : ['--target', path.join(docs, 'request.md')]
  const measureArgs = measure ? ['--measure', (writeFileSync(path.join(d, 'measure.json'), JSON.stringify(measure)), path.join(d, 'measure.json'))] : []
  const r = loom('init', '--state', state, '--mode', mode, '--repo', repo, '--request', path.join(docs, 'request.md'), '--goal', path.join(docs, 'goal.md'), '--audit-phases', auditPhases, ...targets, ...(test ? ['--test', JSON.stringify(TEST_ARGV)] : []), ...measureArgs)
  assert.equal(r.code, 0, JSON.stringify(r))
  return { d, repo, state, unit, units: all }
}

// test_writer の偽物：単位のテストのファイルに text を書く（text が object なら path ごとの本文）。
const writerOf = (text) => ({
  tests: ({ task, inputs, writeRepo }) => {
    for (const rel of inputs.paths) writeRepo(rel, typeof text === 'string' ? text : text[rel])
    return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
  },
})

// loom の verify の呼び出しを verify の CLI に渡して流す。
async function callVerify(s, n, handlers = {}) {
  let r
  if (n.command === 'init') {
    r = verifyCli('init', '--state', s.state, '--repo', n.repo, '--mode', n.mode, ...(n.test ? ['--test', JSON.stringify(n.test)] : []), ...(n.measure ? ['--measure', n.measure] : []), ...(n.checks || []).flatMap((c) => ['--check', JSON.stringify(c)]))
  } else {
    r = verifyCli(n.command, '--state', s.state)
  }
  assert.equal(r.code, 0, JSON.stringify(r))
  const v = await driveVerify(s.state, handlers, { out: s.d })
  assert.equal(v.stop.stop, 'complete', JSON.stringify(v.stop))
}

// loom の retro の呼び出しを retro の CLI に渡し、偽の probe が全ての出来事を「実装の層（テスト）」と判じる。
function callRetro(s, n) {
  const r = n.command === 'init' ? retroCli('init', '--state', s.state, '--units', n.units_file) : null
  if (r) assert.equal(r.code, 0, JSON.stringify(r))
  let q = retroCli('next', '--state', s.state)
  assert.equal(q.step, 'probe', JSON.stringify(q))
  const query = readContract(s.state, KIND.RETRO_QUERY, { file: q.query_file })
  putContract(s.state, 'probe', q.answer_file, {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: query.facts.map((f, i) => ({
      intent_id: `I-p-${i + 1}`, key: `k${i + 1}`, verdict: 'supported',
      summary: 'テストが振る舞いを確かめていない', quote: f.quote, support: [f.id], basis: [f.id], obligation: null,
      layer: '実装', added_findings: [], confirm: { verdict: 'agree', quote: f.quote, reason: '妥当' },
    })),
    undecided: [],
    groups: null,
  })
  q = retroCli('next', '--state', s.state)
  assert.equal(q.stop, 'complete', JSON.stringify(q))
  return { ...readContract(s.state, KIND.RETRO_ROUTES), facts: query.facts }
}

async function untilVerifyBefore(s, testText) {
  let n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, writerOf(testText), { out: s.d })).stop.stop, 'complete')
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'before')
  assert.equal(n.command, 'init')
  assert.deepEqual(n.test, TEST_ARGV)
  return n
}

test('#326 通し 1: 実装の前に通るテストは implement へ進まず、retro が unit_test へ戻し、周を増やさずに書き直したテストで implement へ進む', async (t) => {
  const s = setupPowerRun(t)
  let n = await untilVerifyBefore(s, TESTS.vacuous)
  await callVerify(s, n)
  let vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.before.results.length, 1)
  assert.equal(vst.before.results[0].path, 'src/app.test.mjs')
  assert.equal(vst.before.results[0].ok, false)
  assert.ok(vst.events.some((e) => e.kind === 'test_failed' && e.unit === 'U1' && e.ref === 'src/app.test.mjs'))

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', '実装の前に通ったテストのまま implement を呼ばない')
  assert.equal(n.gate, 'verify:before')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_test' && r.unit === 'U1'), JSON.stringify(routes))

  n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework')
  assert.equal(n.skill, 'test')
  assert.equal(n.cycle, 1, '実装の前の関門の差し戻しは周を使わない')
  assert.equal(testCli('rework', '--state', s.state, '--file', n.file).code, 0)
  assert.equal(loom('mark-reworked', '--state', s.state, '--skill', 'test').code, 0)

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test')
  assert.equal((await driveTest(s.state, s.repo, writerOf(TESTS.add), { out: s.d })).stop.stop, 'complete')

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'before', 'テストの指紋が変わったので実装の前の実行をもう一度流す')
  assert.equal(n.command, 'before')
  await callVerify(s, n)
  vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.before.results.length, 1)
  assert.equal(vst.before.results[0].ok, true)

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))
  assert.equal(n.cycle, 1)
})

test('#326 通し 2: 実装の後、変異で落ちないテストは survived と test_failed を残し、loom が retro（gate: verify）を呼んで unit_test へ戻す', async (t) => {
  const s = setupPowerRun(t)
  let n = await untilVerifyBefore(s, WEAK_TEST)
  await callVerify(s, n)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).before.results[0].ok, true)

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))
  // implement の役の代わりに実装のファイルと implement の status を置く。
  const impl = path.join(s.repo, 'src', 'app.mjs')
  writeFileSync(impl, IMPL)
  putContract(s.state, 'implement', 'status.json', statusOf({
    design_version: 'design-v1',
    units: [{ id: 'U1', design_hash: s.unit.design_hash, impl_for: s.unit.design_hash, impl_hash: [{ path: 'src/app.mjs', hash: hashFiles([impl])[impl] }], rounds: 0 }],
  }))

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'full')
  assert.equal(n.command, 'full')
  await callVerify(s, n, {
    e2e: ({ writeEvidence }) => {
      writeEvidence('e2e.log', 'exit 0: ok\n')
      return e2eReport({
        reasons: [{ path: 'src/app.test.mjs', verdict: 'intended', quote: 'add が関数として公開されていない' }],
        mutants: [{ unit: 'U1', path: 'src/app.mjs', find: 'a + b', replace: 'a - b', why: 'add が和を返すケースを壊す（差を返す）' }],
      })
    },
  })
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.checks.passed, true)
  assert.deepEqual(vst.mutants.results.map((r) => r.verdict), ['survived'])
  assert.ok(vst.events.some((e) => e.kind === 'test_failed' && e.unit === 'U1'))

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_test' && r.unit === 'U1'), JSON.stringify(routes))
})

// ---------------- 実装の前の関門の出来事と本物の retro（loom の references/design.md「本物の retro を通す行」） ----------------

const A_TEST = 'src/a.test.mjs'
const B_TEST = 'src/b.test.mjs'
const TWO_UNITS = [{ id: 'U1', paths: ['src/a.mjs'], tests: [A_TEST] }, { id: 'U2', paths: ['src/b.mjs'], tests: [B_TEST] }]
// b の実装（src/b.mjs の add）を確かめるテスト。
const B_ADD_TEST = "const m = await import('./b.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 3) throw new Error('add(1, 2) が 3 を返さない')\n"
const roundsOf = (s, id) => readContract(s.state, KIND.TEST_STATUS).units.find((u) => u.id === id).rounds
const unitTestRoutes = (routes, unit) => routes.routes.filter((r) => r.target === 'unit_test' && r.unit === unit)

// a・b をどちらも何も確かめないテストで書いて実装の前の関門に掛け、retro が U1・U2 を unit_test へ戻し、test の rework を始めるところまで。
async function gateBothVacuous(s) {
  let n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, writerOf(TESTS.vacuous), { out: s.d })).stop.stop, 'complete')
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'before', JSON.stringify(n))
  await callVerify(s, n)
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.deepEqual(vst.events.filter((e) => e.stage === 'before').map((e) => e.ref).sort(), [A_TEST, B_TEST])
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify:before')
  const routes = callRetro(s, n)
  for (const u of ['U1', 'U2']) assert.ok(unitTestRoutes(routes, u).length > 0, JSON.stringify(routes))
  n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework', JSON.stringify(n))
  assert.equal(n.skill, 'test')
  assert.equal(testCli('rework', '--state', s.state, '--file', n.file).code, 0)
  assert.equal(loom('mark-reworked', '--state', s.state, '--skill', 'test').code, 0)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
}

test('#326 本物の retro: a で関門を通した後、b が新しい中身で通って retro（gate: verify:before）を呼ぶと、retro が取り込むのは b の出来事だけで、routes.json に a の単位が無く、a の単位の test の rounds は増えない', async (t) => {
  const s = setupPowerRun(t, { units: TWO_UNITS })
  await gateBothVacuous(s)
  // rework: a は同じ中身、b は新しい中身（どちらも何も確かめない）。
  assert.equal((await driveTest(s.state, s.repo, writerOf({ [A_TEST]: TESTS.vacuous, [B_TEST]: '// 書き直した。まだ何も確かめない\n' }), { out: s.d })).stop.stop, 'complete')
  let n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'before', JSON.stringify(n))
  await callVerify(s, n)
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.deepEqual(vst.events.filter((e) => e.stage === 'before').map((e) => e.ref).sort(), [A_TEST, B_TEST, B_TEST], '新しい出来事は b の 1 件だけ')
  const u1Rounds = roundsOf(s, 'U1')

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify:before')
  const routes = callRetro(s, n)
  assert.ok(!JSON.stringify(routes.facts).includes(A_TEST), `retro は a の出来事を取り込まない: ${JSON.stringify(routes.facts)}`)
  assert.deepEqual(routes.routes.filter((r) => r.unit === 'U1'), [], JSON.stringify(routes))
  assert.ok(unitTestRoutes(routes, 'U2').length > 0, JSON.stringify(routes))

  n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework', JSON.stringify(n))
  assert.equal(testCli('rework', '--state', s.state, '--file', n.file).code, 0)
  assert.equal(roundsOf(s, 'U1'), u1Rounds, 'a の単位の rounds は増えない')
})

test('#326 本物の retro: a が通った行のまま関門を経て実装へ進み、実装の後の verify が落ちて retro（gate: verify）を呼ぶと、retro は a の出来事を取り込み直さず、routes.json に a の単位の unit_test が無い', async (t) => {
  const s = setupPowerRun(t, { units: TWO_UNITS })
  await gateBothVacuous(s)
  // rework: a は同じ中身（何も確かめない）、b は b の実装を確かめるテスト。
  assert.equal((await driveTest(s.state, s.repo, writerOf({ [A_TEST]: TESTS.vacuous, [B_TEST]: B_ADD_TEST }), { out: s.d })).stop.stop, 'complete')
  let n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'before', JSON.stringify(n))
  await callVerify(s, n)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', `a が通った行のまま関門を経る: ${JSON.stringify(n)}`)

  // implement の役の代わりに実装を置く。b の add は差を返す（実装の後のテストの argv の T1 が落ちる）。
  const files = { 'src/a.mjs': 'export const a = 1\n', 'src/b.mjs': 'export const add = (a, b) => a - b\n' }
  for (const [rel, text] of Object.entries(files)) writeFileSync(path.join(s.repo, rel), text)
  putContract(s.state, 'implement', 'status.json', statusOf({
    design_version: 'design-v1',
    units: s.units.map((u) => {
      const abs = path.join(s.repo, u.paths[0])
      return { id: u.id, design_hash: u.design_hash, impl_for: u.design_hash, impl_hash: [{ path: u.paths[0], hash: hashFiles([abs])[abs] }], rounds: 0 }
    }),
  }))
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'full')
  await callVerify(s, n)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).checks.passed, false)

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify')
  const routes = callRetro(s, n)
  assert.ok(!JSON.stringify(routes.facts).includes(A_TEST), `retro は a の出来事を取り込み直さない: ${JSON.stringify(routes.facts)}`)
  assert.deepEqual(unitTestRoutes(routes, 'U1'), [], JSON.stringify(routes))
})

// ---------------- 振る舞いの固定（#327）の通しのテスト（test の references/design.md「振る舞いの固定（#327）」の「通しのテスト」） ----------------
// goal（AC1 が kind: 'invariant'）と design の契約（単位に pins）は手で置き、implement は実装のファイルと implement の status を置いて代える。
// repo には始めから今の実装（IMPL の add）を置き、固定のファイルはそれを確かめる。役（test_writer・runner・probe）は偽物。

const PIN = 'src/pin.test.mjs'
const TWICE = 'src/twice.test.mjs'
// 今の実装の add を固定する（今の実装で通る）・今の実装で落ちる固定のファイル。
const PIN_TEST = "const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 3) throw new Error('固定: add(1, 2) が 3 を返さない')\n"
const PIN_RED = "const m = await import('./app.mjs').catch(() => null)\nif (!m || m.add(1, 2) !== 4) throw new Error('固定: add(1, 2) が 4 を返さない')\n"
// 変わるケースのテスト（今の実装に twice が無いので実装の前に落ちる）。
const TWICE_QUOTE = 'twice(2) が 4 を返さない'
const TWICE_TEST = `const m = await import('./app.mjs').catch(() => null)\nif (!m || typeof m.twice !== 'function' || m.twice(2) !== 4) throw new Error('${TWICE_QUOTE}')\n`
// 振る舞いを変えない作り直し・twice を足した作り直し・振る舞いを変えた実装。
const REFACTOR = 'export const add = (a, b) => b + a\nexport const label = "app"\n'
const REFACTOR_TWICE = `${REFACTOR}export const twice = (x) => add(x, x)\n`
const BROKEN = 'export const add = (a, b) => a - b\nexport const label = "app"\n'
const INV_CRITERIA = [{ id: 'AC1', text: 'add の今の結果を変えない', cites: [{ source: 'request', quote: '足し算の関数を作る' }], kind: 'invariant' }]
const PIN_UNITS = [{ id: 'U1', paths: ['src/app.mjs'], tests: [PIN], pins: [PIN] }]
const pinRun = (t, extra = {}) => setupPowerRun(t, { units: PIN_UNITS, criteria: INV_CRITERIA, files: { 'src/app.mjs': IMPL }, ...extra })
const plainText = (x) => String(x).replace(/`/g, '')
const reasonsHave = (n, text) => (n.reasons || []).some((r) => plainText(r).includes(text))
const labelMutant = { unit: 'U1', path: 'src/app.mjs', find: 'export const label = "app"', replace: 'export const label = "changed"', why: 'label の値を変える（add の固定の範囲の外）' }
const addMutant = { unit: 'U1', path: 'src/app.mjs', find: 'b + a', replace: 'a - b', why: 'add が差を返す（固定の範囲の振る舞いを壊す）' }
const e2eWith = (extra) => ({ e2e: ({ writeEvidence }) => {
  writeEvidence('e2e.log', 'exit 0: ok\n')
  return e2eReport(extra)
} })

// implement の役の代わりに、実装のファイルと implement の status を置く。
function putImplementation(s, text) {
  const impl = path.join(s.repo, 'src', 'app.mjs')
  writeFileSync(impl, text)
  putContract(s.state, 'implement', 'status.json', statusOf({
    design_version: 'design-v1',
    units: s.units.map((u) => ({ id: u.id, design_hash: u.design_hash, impl_for: u.design_hash, impl_hash: [{ path: 'src/app.mjs', hash: hashFiles([impl])[impl] }], rounds: 0 })),
  }))
}
// audit(impl) の呼び出しの代わりに、問題の無い audit の status を置く（呼ばれるたびに cycle を変えて新しい中身にする）。
let auditRound = 0
function putAuditImpl(s) {
  auditRound += 1
  putContract(s.state, 'audit', 'status-impl.json', { ...auditStatusFixture([]), cycle: auditRound })
}
// loom の next を、audit(impl) を置いて進めながら、止まりか audit 以外の呼び出しまで流す。
function nextPastAudit(s) {
  for (let i = 0; i < 3; i++) {
    const n = loom('next', '--state', s.state)
    if (!(n.skill === 'audit' && n.phase === 'impl')) return n
    putAuditImpl(s)
  }
  return loom('next', '--state', s.state)
}
// 実装の前の関門で retro が unit_test へ戻した後、test の rework を始めるところまで。
function reworkTest(s) {
  let n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework', JSON.stringify(n))
  assert.equal(n.skill, 'test')
  assert.equal(testCli('rework', '--state', s.state, '--file', n.file).code, 0)
  assert.equal(loom('mark-reworked', '--state', s.state, '--skill', 'test').code, 0)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
}
// 1(c)・1(d) の共通の前半: 今の実装で落ちる固定のファイルを書き、verify(before) と retro（gate: verify:before）を経て test の rework を始める。
async function redPinToRework(s) {
  const n0 = await untilVerifyBefore(s, PIN_RED)
  await callVerify(s, n0)
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.deepEqual(vst.before.pins, [PIN])
  assert.equal(vst.before.results.length, 1)
  assert.equal(vst.before.results[0].path, PIN)
  assert.equal(vst.before.results[0].ok, false)
  assert.ok(vst.events.some((e) => e.kind === 'test_failed' && e.stage === 'before' && e.unit === 'U1' && e.ref === PIN), JSON.stringify(vst.events))
  const n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify:before')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_test' && r.unit === 'U1'), JSON.stringify(routes))
  reworkTest(s)
}

test('#327 通し 1(a): 特性テストが無いと implement に進めない — --test 無しの update は goal の後に blocked（invariant_without_test）で、design・implement を呼ばない', (t) => {
  const s = pinRun(t, { mode: 'update', test: false, design: false })
  // 止まりは状態から毎回決まるので、next を繰り返しても design・implement の呼び出しにならない。
  for (let i = 0; i < 2; i++) {
    const n = loom('next', '--state', s.state)
    assert.equal(n.stop, 'blocked', JSON.stringify(n))
    assert.equal(n.cause, 'invariant_without_test')
    assert.ok(!['design', 'implement'].includes(n.skill), JSON.stringify(n))
  }
})

test('#327 通し 1(c): 今の実装で落ちる固定のファイルは retro（verify:before）で unit_test へ戻り、同じ中身のままなら blocked（pin_not_green）で implement を呼ばない', async (t) => {
  const s = pinRun(t)
  await redPinToRework(s)
  // test_writer が同じ中身のままにする。
  assert.equal((await driveTest(s.state, s.repo, writerOf(PIN_RED), { out: s.d })).stop.stop, 'complete')
  for (let i = 0; i < 2; i++) {
    const n = loom('next', '--state', s.state)
    assert.equal(n.stop, 'blocked', JSON.stringify(n))
    assert.equal(n.cause, 'pin_not_green')
    assert.ok(reasonsHave(n, `固定のテストに今の中身の緑の記録が無い: ${PIN}（今の実装で落ちた）`), JSON.stringify(n.reasons))
    assert.notEqual(n.skill, 'implement')
  }
})

test('#327 通し 1(d)→2: 書き直した固定のファイルが今の実装で通ると implement へ進み、振る舞いを変えた実装は after で落ちて unit_impl へ差し戻され、戻した実装で complete', async (t) => {
  const s = pinRun(t)
  await redPinToRework(s)
  // 1(d): test_writer が今の実装で通る中身に書き直す。
  assert.equal((await driveTest(s.state, s.repo, writerOf(PIN_TEST), { out: s.d })).stop.stop, 'complete')
  let n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'before')
  await callVerify(s, n)
  let vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.before.results[0].path, PIN)
  assert.equal(vst.before.results[0].code, 0)
  assert.equal(vst.before.results[0].ok, true)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))

  // 2: 固定のファイルの確かめる振る舞いを変える実装。
  putImplementation(s, BROKEN)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'full')
  await callVerify(s, n)
  vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.after.key, vst.impl_key)
  assert.equal(vst.after.results.find((r) => r.path === PIN).ok, false)
  assert.ok(vst.events.some((e) => e.kind === 'verify_failed' && e.stage === 'after' && e.unit === 'U1' && e.ref === PIN), JSON.stringify(vst.events))
  assert.equal(vst.checks.key, null, 'checks は流れない')

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_impl' && r.unit === 'U1'), JSON.stringify(routes))
  assert.deepEqual(routes.human, [], JSON.stringify(routes))

  n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework', JSON.stringify(n))
  assert.equal(n.skill, 'implement')
  assert.notEqual(n.stop, 'complete')
  assert.equal(loom('mark-reworked', '--state', s.state, '--skill', 'implement').code, 0)

  // 振る舞いを戻した（作り直しだけの）実装。
  putImplementation(s, REFACTOR)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'full')
  await callVerify(s, n, e2eWith({ reasons: [], mutants: [addMutant] }))
  vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.after.key, vst.impl_key)
  assert.ok(vst.after.results.every((r) => r.ok === true), JSON.stringify(vst.after))
  assert.equal(vst.checks.passed, true)
  assert.equal(vst.checks.results.at(-1).id, 'T1')
  assert.deepEqual(vst.mutants.results.map((r) => r.verdict), ['killed'])

  n = nextPastAudit(s)
  assert.equal(n.stop, 'complete', JSON.stringify(n))
})

test('#327 通し 3: 固定のファイルだけの単位で変異が生き残ると、retro を呼ばずに needs_input で利用者に問い、dismiss で complete', async (t) => {
  const s = pinRun(t)
  let n = await untilVerifyBefore(s, PIN_TEST)
  await callVerify(s, n)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).before.results[0].ok, true)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))

  putImplementation(s, REFACTOR)
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'full', JSON.stringify(n))
  await callVerify(s, n, e2eWith({ reasons: [], mutants: [labelMutant] }))
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.ok(vst.after.results.every((r) => r.ok === true), JSON.stringify(vst.after))
  assert.equal(vst.checks.passed, true)
  assert.deepEqual(vst.mutants.results.map((r) => r.verdict), ['survived'])
  assert.ok(!vst.events.some((e) => e.stage === 'mutants'), '出来事を残さない')

  n = loom('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input', JSON.stringify(n))
  assert.notEqual(n.skill, 'retro')
  const id = `mutants:U1:${vst.mutants.key}`
  const q = (n.questions || []).find((x) => x.id === id)
  assert.ok(q, JSON.stringify(n.questions))
  assert.equal(q.text, `単位 U1: src/app.mjs（${labelMutant.why}）`, JSON.stringify(q))

  assert.equal(loom('dismiss', '--state', s.state, '--id', id, '--reason', '固定の範囲の外の変異なので受け入れる').code, 0)
  n = nextPastAudit(s)
  assert.equal(n.stop, 'complete', JSON.stringify(n))
})

test('#327 通し 4: 実装の後に固定のファイルを書き換えると、before を呼ばずに blocked（pin_not_green、「緑の記録の後に中身が変わった」）で complete しない', async (t) => {
  const s = pinRun(t, { units: [{ id: 'U1', paths: ['src/app.mjs'], tests: [TWICE, PIN], pins: [PIN] }] })
  const texts = { [TWICE]: TWICE_TEST, [PIN]: PIN_TEST }
  let n = await untilVerifyBefore(s, texts)
  await callVerify(s, n)
  let vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.before.results.find((r) => r.path === PIN).ok, true)
  assert.equal(vst.before.results.find((r) => r.path === TWICE).ok, true)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))

  putImplementation(s, REFACTOR_TWICE)
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'full', JSON.stringify(n))
  await callVerify(s, n, e2eWith({ reasons: [{ path: TWICE, verdict: 'intended', quote: TWICE_QUOTE }], mutants: [labelMutant] }))
  vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.deepEqual(vst.mutants.results.map((r) => r.verdict), ['survived'])
  assert.ok(vst.events.some((e) => e.kind === 'test_failed' && e.stage === 'mutants' && e.unit === 'U1'), JSON.stringify(vst.events))

  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_test' && r.unit === 'U1'), JSON.stringify(routes))
  n = loom('next', '--state', s.state)
  assert.equal(n.action, 'rework', JSON.stringify(n))
  assert.equal(n.skill, 'test')
  assert.equal(testCli('rework', '--state', s.state, '--file', n.file).code, 0)
  assert.equal(loom('mark-reworked', '--state', s.state, '--skill', 'test').code, 0)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
  // test_writer が固定のファイルを書き換える。
  assert.equal((await driveTest(s.state, s.repo, writerOf({ ...texts, [PIN]: `${PIN_TEST}// 書き換えた\n` }), { out: s.d })).stop.stop, 'complete')
  for (let i = 0; i < 2; i++) {
    n = loom('next', '--state', s.state)
    assert.equal(n.stop, 'blocked', JSON.stringify(n))
    assert.equal(n.cause, 'pin_not_green')
    assert.ok(reasonsHave(n, `固定のテストに今の中身の緑の記録が無い: ${PIN}（緑の記録の後に中身が変わった）`), JSON.stringify(n.reasons))
    assert.notEqual(n.mode, 'before')
  }
})

// ---------------- 再現のテスト（#328）の通しのテスト（test の references/design.md「再現のテスト（#328）」の「通しのテスト」） ----------------
// goal（AC1 が kind: 'repro'）と design（単位に repros）は手で置く。役（test_writer・runner・probe）は偽物。update で設計の前に verify(symptom) が入る。
const REPRO = 'src/repro.test.mjs'
const REPRO_CRITERIA = [{ id: 'AC1', text: 'twice(2) が 4 を返す', cites: [{ source: 'request', quote: '足し算の関数を作る' }], kind: 'repro', symptom: { text: 'twice を呼ぶと未定義で落ちる', cites: [{ source: 'request', quote: '足し算の関数を作る' }] } }]
const REPRO_UNITS = [{ id: 'U1', paths: ['src/app.mjs'], tests: [REPRO], repros: [REPRO] }]
const reproRun = (t, extra = {}) => setupPowerRun(t, { units: REPRO_UNITS, criteria: REPRO_CRITERIA, files: { 'src/app.mjs': IMPL }, mode: 'update', ...extra })
const notReproduced = { repro: ({ task }) => ({ finding_id: task.id, verdict: 'not_reproduced', evidence_level: 2, command: 'node src/app.mjs', summary: '起きなかった', cleanup_done: true, evidence: [], notes: '' }) }
// symptom → test → before までを流し、before の結果を返す。
async function reproToBefore(s, testText) {
  let n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'symptom')
  assert.equal(n.command, 'init')
  await callVerify(s, n)
  const sy = readContract(s.state, KIND.VERIFY_STATUS).symptom
  assert.deepEqual(sy.map((r) => [r.criterion, r.goal_version, r.verdict]), [['AC1', 'goal-v1', 'reproduced']], JSON.stringify(sy))
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, writerOf(testText), { out: s.d })).stop.stop, 'complete')
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'before')
  assert.equal(n.command, 'before', '症状の段で台帳は開いているので before のコマンドで続ける')
  return n
}

test('#328 通し 1: 症状が起きた再現のテストは、実装の前に落ち（赤）、実装の後に通る（緑）と complete。両方の記録が揃う', async (t) => {
  const s = reproRun(t)
  let n = await reproToBefore(s, TWICE_TEST)
  await callVerify(s, n)
  let vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.before.results.find((r) => r.path === REPRO).ok, true, '赤の記録（実装の前に 0 以外）')
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))

  putImplementation(s, REFACTOR_TWICE)
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'full', JSON.stringify(n))
  await callVerify(s, n, e2eWith({ reasons: [{ path: REPRO, verdict: 'intended', quote: TWICE_QUOTE }], mutants: [addMutant] }))
  vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.after.key, vst.impl_key)
  assert.equal(vst.after.results.find((r) => r.path === REPRO).ok, true, '緑の記録（実装の後に 0）')
  n = nextPastAudit(s)
  assert.equal(n.stop, 'complete', JSON.stringify(n))
})

test('#328 通し 2: 症状を直さない実装では再現のテストが after で落ち、retro（gate: verify）へ回って complete しない', async (t) => {
  const s = reproRun(t)
  let n = await reproToBefore(s, TWICE_TEST)
  await callVerify(s, n)
  assert.equal(loom('next', '--state', s.state).skill, 'implement')
  putImplementation(s, REFACTOR)
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'full', JSON.stringify(n))
  await callVerify(s, n)
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.after.results.find((r) => r.path === REPRO).ok, false)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify')
})

test('#328 通し 3: 実装の前に通る再現のテストは retro（verify:before）で unit_test へ戻り、同じ中身のままなら blocked（repro_not_red）で implement を呼ばない', async (t) => {
  const s = reproRun(t)
  let n = await reproToBefore(s, PIN_TEST)
  await callVerify(s, n)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).before.results.find((r) => r.path === REPRO).ok, false)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'retro', JSON.stringify(n))
  assert.equal(n.gate, 'verify:before')
  const routes = callRetro(s, n)
  assert.ok(routes.routes.some((r) => r.target === 'unit_test' && r.unit === 'U1'), JSON.stringify(routes))
  reworkTest(s)
  assert.equal((await driveTest(s.state, s.repo, writerOf(PIN_TEST), { out: s.d })).stop.stop, 'complete')
  n = loom('next', '--state', s.state)
  assert.equal(n.stop, 'blocked', JSON.stringify(n))
  assert.equal(n.cause, 'repro_not_red')
  assert.ok(reasonsHave(n, `再現のテストに今の中身の赤の記録が無い: ${REPRO}`), JSON.stringify(n.reasons))
})

test('#328 通し 4: 症状が起きなかった基準は needs_input で問い、dismiss で設計へ進む（修正の再現のテストは求めない）', async (t) => {
  const s = reproRun(t, { units: [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }] })
  let n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'symptom', JSON.stringify(n))
  const r = verifyCli('init', '--state', s.state, '--repo', n.repo, '--mode', 'symptom', '--test', JSON.stringify(n.test))
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal((await driveVerify(s.state, notReproduced, { out: s.d })).stop.stop, 'complete')
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).symptom[0].verdict, 'not_reproduced')
  n = loom('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input', JSON.stringify(n))
  const id = 'symptom:AC1:goal-v1'
  assert.ok((n.questions || []).some((q) => q.id === id), JSON.stringify(n.questions))
  assert.equal(loom('dismiss', '--state', s.state, '--id', id, '--reason', '症状が起きないので受け入れる').code, 0)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
  assert.ok(!(n.stop === 'needs_input'), JSON.stringify(n))
})

test('#328 通し 5: 症状が起きたのに --test が無い update は blocked（repro_without_test）で design を呼ばない', async (t) => {
  const s = reproRun(t, { test: false })
  let n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'symptom', JSON.stringify(n))
  assert.equal(n.command, 'init')
  await callVerify(s, n)
  n = loom('next', '--state', s.state)
  assert.equal(n.stop, 'blocked', JSON.stringify(n))
  assert.equal(n.cause, 'repro_without_test')
})

// ---------------- #329 数値の基準 ----------------
const NUM_BENCH = "import { readFileSync, existsSync, writeFileSync } from 'node:fs'\nconst c = JSON.parse(readFileSync('cfg.json', 'utf8'))\nconst n = existsSync('.cnt') ? Number(readFileSync('.cnt', 'utf8')) : 0\nwriteFileSync('.cnt', String(n + 1))\nconsole.log(JSON.stringify({ value: c.values[n % c.values.length], unit: 'ms', errors: c.errors ?? 0, work: 10, config: 'c1' }))\n"
const NUM_CRITERIA = [{ id: 'AC1', text: 'p95 が 200ms 以下', cites: [{ source: 'request', quote: '足し算の関数を作る' }], kind: 'numeric', fail: { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: '足し算の関数を作る' }] } }]
const NUM_MEASURE = [{ criterion: 'AC1', argv: ['node', 'bench.mjs'], runs: 5 }]
const numRun = (t, cfg) => setupPowerRun(t, { units: REPRO_UNITS, criteria: NUM_CRITERIA, files: { 'src/app.mjs': IMPL, 'bench.mjs': NUM_BENCH, 'cfg.json': JSON.stringify(cfg) }, mode: 'update', measure: NUM_MEASURE })

test('#329 通し 1: update の設計の前に loom が verify(symptom) を --measure つきで呼び、基準側が sound なら test へ進む', async (t) => {
  const s = numRun(t, { values: [100, 101, 99, 100, 102] })
  let n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'verify', JSON.stringify(n))
  assert.equal(n.mode, 'symptom')
  assert.ok(n.measure, JSON.stringify(n))
  await callVerify(s, n)
  const row = readContract(s.state, KIND.VERIFY_STATUS).numeric.find((x) => x.phase === 'base')
  assert.deepEqual([row.criterion, row.key, row.verdict, row.review.verdict], ['AC1', 'goal-v1', null, 'sound'])
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'test', JSON.stringify(n))
})

test('#329 通し 2: 基準側にエラーがあれば verify は役を呼ばず判断不能で、loom は needs_input。dismiss で進み、notes に残る', async (t) => {
  const s = numRun(t, { values: [100, 101, 99, 100, 102], errors: 1 })
  let n = loom('next', '--state', s.state)
  await callVerify(s, n)
  n = loom('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input', JSON.stringify(n))
  const id = 'numeric:AC1:goal-v1'
  assert.ok((n.questions || []).some((q) => q.id === id), JSON.stringify(n.questions))
  assert.equal(loom('dismiss', '--state', s.state, '--id', id, '--reason', '基準値なしで進める').code, 0)
  assert.equal(loom('next', '--state', s.state).skill, 'test')
})

test('#329 通し 3: create で --test と --measure を両方渡しても、before の init が --measure を verify へ渡し、full に測定の行ができる（numeric_missing にならない）', async (t) => {
  const s = setupPowerRun(t, { criteria: NUM_CRITERIA, files: { 'bench.mjs': NUM_BENCH, 'cfg.json': JSON.stringify({ values: [100, 101, 99, 100, 102] }) }, mode: 'create', measure: NUM_MEASURE })
  let n = await untilVerifyBefore(s, WEAK_TEST)
  assert.ok(n.measure, 'before の init の指示に measure のファイルがある')
  await callVerify(s, n)
  n = loom('next', '--state', s.state)
  assert.equal(n.skill, 'implement', JSON.stringify(n))
  const impl = path.join(s.repo, 'src', 'app.mjs')
  writeFileSync(impl, IMPL)
  putContract(s.state, 'implement', 'status.json', statusOf({
    design_version: 'design-v1',
    units: [{ id: 'U1', design_hash: s.unit.design_hash, impl_for: s.unit.design_hash, impl_hash: [{ path: 'src/app.mjs', hash: hashFiles([impl])[impl] }], rounds: 0 }],
  }))
  n = loom('next', '--state', s.state)
  assert.equal(n.mode, 'full', JSON.stringify(n))
  await callVerify(s, n, {
    e2e: ({ writeEvidence }) => {
      writeEvidence('e2e.log', 'exit 0: ok\n')
      return e2eReport({
        reasons: [{ path: 'src/app.test.mjs', verdict: 'intended', quote: 'add が関数として公開されていない' }],
        mutants: [{ unit: 'U1', path: 'src/app.mjs', find: 'a + b', replace: 'a - b', why: 'add が和を返すケースを壊す（差を返す）' }],
        numeric_reviews: [{ criterion: 'AC1', verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: 'CPU が制限要因' }] })
    },
  })
  const row = readContract(s.state, KIND.VERIFY_STATUS).numeric.find((x) => x.phase === 'after')
  assert.ok(row, '実装の後の行がある')
  assert.equal(row.verdict, null, 'create は基準側が無いので verdict は null')
  n = loom('next', '--state', s.state)
  assert.notEqual(n.cause, 'numeric_missing', JSON.stringify(n))
})
