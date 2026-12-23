// Issue #414（loom P2b）PR 1: create の playbook を、`test` の手 1 から `impl` の手 4 まで本物の CLI で通す。
// 代置するのは、始める前の goal の契約、audit の記録、loom の機械検査に渡す指摘 0 件、役が書くファイル・提出だけ。`before` の記録・テストの契約・design と implement の契約は CLI が書く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import {
  BODY, IMPLS, TEST_ARGV, board, implCli, initDesign, initImplement, inRepo, loomCli, passBefore, passRepro, put, putAudit, runDesign, runImplement, submitTestDesign, testCli, testDesignPath, testUnit, writeTests,
} from './helpers/loom-test-stage.mjs'

const TEST_FILE = 'src/app.test.mjs'
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r }
const next = (s) => ok(loomCli('next', '--state', s.state))
const numbers = (h) => ({ run: h.todo_run, entry: h.entry, round: h.round })
const targets = (xs) => ['--target-files', JSON.stringify(xs)]

function start(t) {
  const s = board(t)
  ok(loomCli('init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec, '--test', JSON.stringify(TEST_ARGV), '--layer-files', JSON.stringify({ spec: [s.spec] })))
  s.putGoal()
  assert.equal(next(s).action, 'expand_todo')
  ok(loomCli('expand-todo', '--state', s.state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う'))
  s.none = put(path.join(s.docs, 'none.json'), [])
  return s
}
function record(s, h, extra = []) {
  ok(loomCli('record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []), ...extra))
}
// 検査の手のうち、どちらの段でも同じもの（audit の記録・再現・loom が指摘を受ける機械検査）。
async function reviewHand(s, h, { awaiting = [], repro = [] }) {
  if (h.method === 'llm') putAudit(s, h.stage, { ...numbers(h), hand: h.hand }, h.hand === 4 ? awaiting : [])
  if (h.check === 'repro') await passRepro(s, h.stage, numbers(h), h.repro_key, repro)
  const loomChecks = ['test_design', 'test_ownership', 'design_spec', 'impl_ownership', 'impl_tests']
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
  if (h.check === 'impl_tests') assert.equal(spawnSync(TEST_ARGV[0], TEST_ARGV.slice(1), { cwd: s.repo }).status, 0)
  return reviewHand(s, h, rest)
}

test('通し: テスト 1 ファイル・実装 2 単位が test の手 1 から impl の手 4 まで進み、両方の段の再現がその段の設計を読み、run が complete になる', async (t) => {
  const s = start(t)
  const seen = { befores: [], writer: [], architect: [], testRepro: [], implRepro: [] }
  const hands = []
  let h = next(s)
  while (h.action === 'hand') {
    hands.push(`${h.stage}:${h.round}:${h.hand}:${h.check ?? '-'}`)
    assert.ok(hands.length < 30, hands.join(' '))
    if (h.stage === 'test') await testHand(s, h, { body: BODY.both, befores: seen.befores, writer: seen.writer, awaiting: ['add が落ちる'], repro: seen.testRepro })
    else await implHand(s, h, { architect: seen.architect, awaiting: ['label が欠ける'], repro: seen.implRepro })
    h = next(s)
  }
  assert.equal(h.stop, 'complete', JSON.stringify(h))
  assert.ok(hands.every((x) => x.split(':')[1] === '1'), `差し戻しなしで進む: ${hands.join(' ')}`)
  for (const x of ['test:1:4:before', 'test:1:4:repro', 'impl:1:4:impl_tests', 'impl:1:4:repro']) assert.ok(hands.includes(x), `${x}: ${hands.join(' ')}`)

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
  assert.deepEqual(befores.map((r) => r.findings.map((f) => [f.layer, f.severity])), [[['test', 'block']], []])
  assert.ok(JSON.stringify(befores[0].findings[0]).includes(TEST_FILE), JSON.stringify(befores[0]))
})
