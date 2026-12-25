// Issue #414（loom P2b）PR 1: create の playbook を、`test` の手 1 から `impl` の手 4 まで本物の CLI で通す。
// 代置するのは、始める前の goal の契約、audit の記録、loom の機械検査に渡す指摘 0 件、役が書くファイル・提出だけ。`before` の記録・テストの契約・design と implement の契約は CLI が書く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import {
  ADD, BODY, CASE, CASE_ID, IMPLS, TEST_ARGV, implCli, initDesign, initImplement, inRepo, next, numbers, ok, passBefore, passRepro, putAudit, readJson, record, runDesign, runImplement,
  start, submitTestDesign, targets, testBody, testCli, testDesignPath, testUnit, writeTests,
} from './helpers/loom-test-stage.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { caseOf, contractCaseId } from './helpers/test-design.mjs'

const TEST_FILE = 'src/app.test.mjs'
// 検査の手のうち、どちらの段でも同じもの（audit の記録・再現・loom が指摘を受ける機械検査）。
async function reviewHand(s, h, { awaiting = [], repro = [] }) {
  if (h.method === 'llm') putAudit(s, h.stage, { ...numbers(h), hand: h.hand, goalRows: goalRows(s.state, h) }, h.hand === 4 ? awaiting : [])
  if (h.check === 'repro') await passRepro(s, h.stage, numbers(h), h.repro_key, repro)
  const loomChecks = ['test_ownership', 'design_spec', 'impl_ownership', 'impl_tests']
  record(s, h, loomChecks.includes(h.check) ? ['--findings-file', s.none] : [])
}
// `test` の段の 1 つの手。before の記録は befores に積む。
async function testHand(s, h, { body, befores, writer = [], ...rest }) {
  if (h.hand === 1) {
    if (h.round === 1) {
      ok(submitTestDesign(s, [testUnit()]))
      ok(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test'))
    } else ok(testCli('rework', '--state', s.state, '--unit', 'U9', '--cause', '実装の前に通った'))
    return record(s, h, targets([testDesignPath(s)]))
  }
  if (h.hand === 3) {
    await writeTests(s, { [TEST_FILE]: body }, { seen: writer })
    return record(s, h, [...targets([inRepo(s, TEST_FILE)]), '--layer-files', JSON.stringify({ test: [inRepo(s, TEST_FILE)] })])
  }
  if (h.check === 'before') { befores.push(await passBefore(s, numbers(h))); return record(s, h) }
  return reviewHand(s, h, rest)
}
async function implHand(s, h, { architect, ...rest }) {
  if (h.hand === 1) {
    initDesign(s)
    const d = await runDesign(s, [{}])
    assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
    architect.push(...d.inputs)
    return record(s, h, targets([path.join(s.state, 'out/design/design.json')]))
  }
  if (h.hand === 3) {
    ok(initImplement(s))
    const r = await runImplement(s)
    assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
    return record(s, h, targets(Object.keys(IMPLS).map((f) => inRepo(s, f))))
  }
  // 指摘 0 件を渡す前に、固定した argv が実装の後の repo で本当に通ることを確かめる。
  // 入れ子の node --test は、外の node --test の NODE_TEST_CONTEXT を継ぐと何も流さず 0 で終わる。
  if (h.check === 'impl_tests') {
    const { NODE_TEST_CONTEXT: _c, ...env } = process.env
    const r = spawnSync(TEST_ARGV[0], TEST_ARGV.slice(1), { cwd: s.repo, env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout)
    assert.ok(r.stdout.includes(CASE_ID), r.stdout)
  }
  return reviewHand(s, h, rest)
}

test('通し: テスト 1 ファイル・実装 2 単位が test の手 1 から impl の手 4 まで進み、両方の段の再現がその段の設計を読み、run が complete になる', async (t) => {
  const s = start(t)
  const seen = { befores: [], writer: [], architect: [], testRepro: [], implRepro: [] }
  const hands = []
  const bundles = {}
  let h = next(s)
  while (h.action === 'hand') {
    hands.push(`${h.stage}:${h.round}:${h.hand}:${h.check ?? '-'}`)
    assert.ok(hands.length < 30, hands.join(' '))
    // audit へ渡す観点の束は、返した時点のファイルを読む。
    if (h.method === 'llm') bundles[`${h.stage}:${h.hand}`] = readJson(h.audit.lenses_file).lenses.map((x) => x.id)
    if (h.stage === 'test') await testHand(s, h, { body: BODY.both, befores: seen.befores, writer: seen.writer, awaiting: ['add が落ちる'], repro: seen.testRepro })
    else await implHand(s, h, { architect: seen.architect, awaiting: ['label が欠ける'], repro: seen.implRepro })
    h = next(s)
  }
  assert.equal(h.stop, 'complete', JSON.stringify(h))
  assert.ok(hands.every((x) => x.split(':')[1] === '1'), `差し戻しなしで進む: ${hands.join(' ')}`)
  // 検査の手の列は今の main に test の design_trace だけが増え、LLM の手は各段の手 2・手 4 に 1 つずつ。P2b の観点は全てその 1 回に載る。
  assert.deepEqual(hands, [
    'test:1:1:-', 'test:1:2:test_design', 'test:1:2:design_trace', 'test:1:2:llm', 'test:1:3:-', 'test:1:4:test_ownership', 'test:1:4:before', 'test:1:4:llm', 'test:1:4:repro',
    'impl:1:1:-', 'impl:1:2:design_spec', 'impl:1:2:design_trace', 'impl:1:2:llm', 'impl:1:3:-', 'impl:1:4:impl_ownership', 'impl:1:4:impl_tests', 'impl:1:4:llm', 'impl:1:4:repro', 'impl:1:4:goal_coverage',
  ])
  assert.deepEqual(Object.fromEntries(Object.entries(bundles).map(([k, v]) => [k, [...v].sort()])), {
    'test:2': ['case-derivation', 'model-fit'], 'test:4': ['test-oracle'], 'impl:2': ['boundary-fit', 'model-fit'], 'impl:4': [],
  })

  assert.deepEqual(seen.befores.map((r) => r.findings), [[]])
  // テストの担当は、test-cli design に渡した単位の文書を読む。
  assert.match(seen.writer[0].design, /ケース 1: add\(1, 2\) は 3 を返す/)
  // 方式設計の役は、割り当てるテストのファイルを入力で受ける。
  assert.ok(JSON.stringify(seen.architect[0]).includes(TEST_FILE), JSON.stringify(seen.architect[0]))
  const unitIds = (xs) => xs.map((i) => i.design.units.map((u) => u.id))
  assert.deepEqual(unitIds(seen.testRepro), [['U9']])
  assert.deepEqual(unitIds(seen.implRepro), [['U1', 'U2']])
  assert.equal(implCli('next', '--state', s.state).stop, 'complete')
})

test('実装の前に通るテストは層 test・重さ block の指摘になって周 2 の手 1 に戻り、rework で書き直すと指摘が消える', async (t) => {
  const s = start(t)
  const befores = []
  let h = next(s)
  const at = []
  while (h.action === 'hand' && h.stage === 'test' && befores.length < 2) {
    if (h.hand === 1) at.push(h.round)
    assert.ok(h.round <= 2, JSON.stringify(h))
    await testHand(s, h, { body: h.round === 1 ? BODY.vacuous : BODY.add, befores })
    h = next(s)
  }
  assert.deepEqual(at, [1, 2])
  // ファイルの指摘は残り、ケースの指摘（未収集）が足される。
  assert.deepEqual(befores.map((r) => r.findings.map((f) => [f.layer, f.severity, f.path])), [[['test', 'block', TEST_FILE], ['test', 'block', TEST_FILE]], []])
  assert.match(befores[0].findings[0].claim, /^実装の前に通った: src\/app\.test\.mjs/)
  assert.equal(befores[0].findings[1].claim, `ケース ${CASE_ID} が実行されていない（未収集）: 単位 U9`)
})

test('並べ直し: impl の手 4 の層 test の指摘で test に入り直してテストのファイルが増えると、impl の入り 2 で方式設計がやり直しになり、実装が流れてから complete になる', async (t) => {
  const s = start(t)
  const EXTRA = 'src/extra.test.mjs'
  const MORE = caseOf(2, { condition: 'add(2, 2)', expect: '4 を返す' })
  const finding = { id: 'F1', layer: 'test', severity: 'block', path: inRepo(s, TEST_FILE), quote: 'add と label が揃っていない', claim: 'ケースが足りない' }
  const hands = []
  const redesign = []
  const rebuilt = []
  let h = next(s)
  while (h.action === 'hand') {
    hands.push(`${h.stage}:${h.entry}:${h.round}:${h.hand}:${h.check ?? '-'}`)
    assert.ok(hands.length < 40, hands.join(' '))
    const again = h.entry === 2 ? `${h.stage}:${h.hand}` : null
    if (again === 'test:1') {
      ok(submitTestDesign(s, [testUnit({ tests: [TEST_FILE, EXTRA], cases: [CASE, MORE] })]))
      record(s, h, targets([testDesignPath(s)]))
    } else if (again === 'test:3') {
      await writeTests(s, { [TEST_FILE]: BODY.both, [EXTRA]: testBody([`${contractCaseId(MORE)} add`, ADD(2, 2, 4)]) })
      const files = [TEST_FILE, EXTRA].map((f) => inRepo(s, f))
      record(s, h, [...targets(files), '--layer-files', JSON.stringify({ test: files })])
    } else if (again === 'impl:1') {
      const d = await runDesign(s, [{ U1: { tests: [TEST_FILE, EXTRA] } }])
      assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
      redesign.push(...d.inputs)
      record(s, h, targets([path.join(s.state, 'out/design/design.json')]))
    } else if (again === 'impl:3') {
      const r = await runImplement(s, rebuilt)
      assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
      record(s, h, targets(Object.keys(IMPLS).map((f) => inRepo(s, f))))
    } else if (h.stage === 'impl' && h.entry === 1 && h.hand === 4 && h.method === 'llm') {
      putAudit(s, 'impl', { ...numbers(h), hand: h.hand, goalRows: goalRows(s.state, h) }, [], [finding])
      record(s, h)
    } else if (h.stage === 'test') await testHand(s, h, { body: BODY.both, befores: [] })
    else await implHand(s, h, { architect: [] })
    h = next(s)
  }
  assert.equal(h.stop, 'complete', JSON.stringify(h))
  for (const x of ['test:2:1:4:before', 'impl:2:1:3:-']) assert.ok(hands.includes(x), `${x}: ${hands.join(' ')}`)
  // 前の割り当てのまま完了にせず、増えたテストを理由に方式設計の役をもう 1 度だけ呼ぶ。
  assert.equal(redesign.length, 1)
  assert.ok(redesign[0].causes.some((c) => c.includes(EXTRA)), JSON.stringify(redesign[0].causes))
  assert.ok(rebuilt.includes('U1'), JSON.stringify(rebuilt))
  assert.deepEqual(readJson(path.join(s.state, 'out/design/design.json')).units.map((u) => u.tests), [[TEST_FILE, EXTRA], []])
})
