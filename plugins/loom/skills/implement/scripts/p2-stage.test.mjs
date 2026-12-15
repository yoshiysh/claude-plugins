// P2 の impl の段の生成（docs/design/loom-p2-stage-driver.md「子の入力の前提」の implement の行と restart）:
// TEST_DESIGN と DESIGN があれば、単位の tests の全ての path が TEST_STATUS に指紋を持つときにテストが揃ったとする。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, p2Call, p2File, putBoard, putTestDesign, setup, sha16, testDesignP2 } from './test-harness.mjs'

const CALLS = [
  p2Call({ id: 'c1', stage: 'impl', hand: 3, part: 'generate', check: undefined }),
  p2Call({ id: 'c2', stage: 'impl', round: 2, hand: 3, part: 'generate', check: undefined }),
].map((c) => JSON.parse(JSON.stringify(c)))
const TD = testDesignP2([
  p2File({ id: 'TF1', path: 'src/a.test.mjs' }),
  p2File({ id: 'TF2', path: 'src/b.test.mjs', cases: [{ id: 'TF2C1', covers: ['SP-A-1'], condition: '入力', expect: '出力' }] }),
])

// 段の流れの test の status（単位はファイルの id）。hashed のファイルだけが指紋を持つ。
function testStatus(hashed) {
  return {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    design_version: TD.version,
    units: TD.files.map((f) => ({
      id: f.id, design_hash: `fh-${f.id}`, tests_for: `fh-${f.id}`,
      tests_hash: hashed.includes(f.path) ? [{ path: f.path, hash: sha16(f.path === 'src/a.test.mjs' ? '// test U1\n' : '// test U2\n') }] : [],
      rounds: 0,
    })),
  }
}
function stageSetup(t, hashed) {
  const s = setup(t, { testStatus: testStatus(hashed), init: false })
  putBoard(s.state, CALLS, { repo: s.repo, items: [
    { stage: 'prd', state: 'skipped', reason: '既存の仕様を使う' }, { stage: 'spec', state: 'skipped', reason: '既存の仕様を使う' },
    { stage: 'test', state: 'passed' }, { stage: 'impl', state: 'in_progress' },
  ] })
  putTestDesign(s.state, TD)
  return { ...s, init: () => cli('init', '--state', s.state, '--repo', s.repo, '--loom-call', 'c1') }
}

test('IS1 テストが揃った（正常）: 単位の tests の全ての path が TEST_STATUS に指紋を持てば、init が loom_call を書き、next が実装の波を返す', (t) => {
  const s = stageSetup(t, ['src/a.test.mjs', 'src/b.test.mjs'])
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.IMPLEMENT_STATUS).loom_call, 'c1')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  assert.ok(n.step && !n.stop, JSON.stringify(n))
})

test('IS2 テストが揃っていない（異常）: どの単位の tests も TEST_STATUS に指紋を持たなければ、実装の波を返さない', (t) => {
  const s = stageSetup(t, [])
  assert.equal(s.init().code, 0)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  assert.ok(n.stop && !n.step, JSON.stringify(n))
})

test('IS3 restart（正常）: 子の止まりを外し、--loom-call を status に書く', (t) => {
  const s = stageSetup(t, ['src/a.test.mjs', 'src/b.test.mjs'])
  assert.equal(s.init().code, 0)
  const r = cli('restart', '--state', s.state, '--loom-call', 'c2')
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.IMPLEMENT_STATUS).loom_call, 'c2')
})
