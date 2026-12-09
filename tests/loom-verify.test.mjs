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
import { IMPL, TESTS, TEST_ARGV, auditStatusFixture, cli as verifyCli, drive as driveVerify, e2eReport, putContract, toolText } from '../.agents/skills/verify/scripts/test-harness.mjs'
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
function setupPowerRun(t, { units = null } = {}) {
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
  const goal = validGoal()
  putContract(state, 'goal', 'goal.json', goal)
  putContract(state, 'goal', 'status.json', statusOf({ verified_goal_version: goal.version }))
  const unitOf = ({ id, paths, tests }) => ({
    id, kind: 'code', title: `単位 ${id}`, responsibility: `${id} の責務`,
    paths, tests, test_uses: [], depends_on: [], covers: ['AC1'],
    design_hash: `h-${id.toLowerCase()}-v1`, file: path.join(docs, 'U1.md'), rounds: 0,
  })
  const all = (units || [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }]).map(unitOf)
  const unit = all[0]
  putContract(state, 'design', 'design.json', {
    schema: 1, goal_version: goal.version, version: 'design-v1', link_pattern: 'U\\d+',
    arch_file: path.join(docs, '_architecture.md'), files: [path.join(docs, '_architecture.md'), path.join(docs, 'U1.md')],
    units: all, contracts: [], copies: [],
    landings: [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: all.map((u) => u.id) }], landings_version: 'lv1',
  })
  putContract(state, 'design', 'status.json', statusOf())
  const r = loom('init', '--state', state, '--mode', 'create', '--repo', repo, '--request', path.join(docs, 'request.md'), '--goal', path.join(docs, 'goal.md'), '--audit-phases', 'impl', '--test', JSON.stringify(TEST_ARGV))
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
    r = verifyCli('init', '--state', s.state, '--repo', n.repo, '--mode', n.mode, ...(n.test ? ['--test', JSON.stringify(n.test)] : []), ...(n.checks || []).flatMap((c) => ['--check', JSON.stringify(c)]))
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
