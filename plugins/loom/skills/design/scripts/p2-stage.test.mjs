// P2 の impl の段の設計の入力と機械検査（docs/design/loom-p2-stage-driver.md「子の入力の前提」「機械検査の指摘」）:
// --spec と --stage・--loom-call の init、restart、check の units（手 2）の記録。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { KIND, readContract, readFindings } from '../../ledger/scripts/api.mjs'
import { P2_SPEC, cli, fakeAgent, p2Call, putBoard, putDesignP2, putRecord, putTestDesign, runWorkflow, setup, testDesignP2 } from './test-harness.mjs'

const CALLS = [
  { id: 'c1', stage: 'impl', entry: 1, round: 1, hand: 1, part: 'design', sig: null },
  p2Call({ id: 'c2', stage: 'impl', hand: 2, part: 'machine', check: 'units' }),
  { id: 'c3', stage: 'impl', entry: 1, round: 2, hand: 1, part: 'design', sig: null },
]
const ITEMS = [
  { stage: 'prd', state: 'skipped', reason: '既存の仕様を使う' },
  { stage: 'spec', state: 'skipped', reason: '既存の仕様を使う' },
  { stage: 'test', state: 'passed' },
  { stage: 'impl', state: 'in_progress' },
]

// TEST_DESIGN があり DESIGN がまだ無い黒板（impl の段の入り）。
function stageSetup(t) {
  const s = setup(t, { init: false, repoFiles: { 'docs/spec.md': P2_SPEC, 'src/a.mjs': 'export const a = 1\n', 'src/a.test.mjs': '// SP-A-1 SP-A-2\n' } })
  putBoard(s.state, CALLS, { repo: s.repo, items: ITEMS })
  putTestDesign(s.state, testDesignP2())
  const spec = path.join(s.repo, 'docs', 'spec.md')
  const init = () => cli('init', '--state', s.state, '--repo', s.repo, '--spec', spec, '--stage', 'impl', '--loom-call', 'c1')
  return { ...s, spec, init }
}

test('DS1 init（正常）: TEST_DESIGN があれば --spec で受け、status の loom_call に呼び出しの id を書く', (t) => {
  const s = stageSetup(t)
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.DESIGN_STATUS).loom_call, 'c1')
})

test('DS2 restart（正常）: 子の止まりを外し、--loom-call を status に書く', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const r = cli('restart', '--state', s.state, '--stage', 'impl', '--loom-call', 'c3')
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.DESIGN_STATUS).loom_call, 'c3')
})

test('DS2b restart と --stage（正常）: impl の段の開いている指摘を読み、作り直しの原因として設計の役に渡す（next か役の query の出力に、指摘の鍵か claim が現れる）', async (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const claim = '単位の境界が SP-A-2 の終了状態を受け持たない'
  putRecord(s.state, 'audit', 'impl', {
    schema: 1, run: 1, entry: 1, round: 1, hand: 2, check: 'llm', method: 'llm', call: 'c2',
    findings: [{ id: 'F1', layer: 'design', severity: 'high', claim, path: 'attached:DESIGN:docs/U1.md', quote: 'U1' }],
  })
  assert.equal(cli('restart', '--state', s.state, '--stage', 'impl', '--loom-call', 'c3').code, 0)
  const n = cli('next', '--state', s.state)
  const seen = [n]
  const cap = ({ inputs }) => { seen.push(inputs); return null }
  if (n.args) await runWorkflow(n.args, fakeAgent({ arch: cap, spec: cap }))
  const text = JSON.stringify(seen)
  assert.ok(text.includes(claim) || text.includes('impl/findings-1-1-1-2-llm#F1'), text.slice(0, 2000))
})

const U = (id, extra = {}) => ({ id, paths: [`src/${id}.mjs`], tests: [], covers: [], ...extra })
const UNITS = [
  ['指摘 0（全ての SP の ID を単位が受け持ち、TEST_DESIGN の path がちょうど 1 つの単位の tests にある）', [U('U1', { tests: ['src/a.test.mjs'], covers: ['SP-A-1', 'SP-A-2'] })], 0],
  ['仕様の SP-A-2 がどの単位の covers にも無い', [U('U1', { tests: ['src/a.test.mjs'], covers: ['SP-A-1'] })], 1],
  ['TEST_DESIGN の path がどの単位の tests にも無い', [U('U1', { covers: ['SP-A-1', 'SP-A-2'] })], 1],
  ['TEST_DESIGN の path が 2 つの単位の tests にある', [U('U1', { tests: ['src/a.test.mjs'], covers: ['SP-A-1', 'SP-A-2'] }), U('U2', { tests: ['src/a.test.mjs'], covers: ['SP-A-1'] })], 1],
]
for (const [what, units, n] of UNITS) {
  test(`DS3 check units（${what}）: 記録 impl/findings-1-1-1-2-units に、層 design・重さ block の指摘を ${n} 件書く`, (t) => {
    const s = stageSetup(t)
    assert.equal(s.init().code, 0)
    putDesignP2(s.state, units)
    const r = cli('check', '--state', s.state, '--stage', 'impl', '--loom-call', 'c2')
    assert.equal(r.code, 0, r.error)
    const rec = readFindings(s.state).find((x) => x.file === 'findings-1-1-1-2-units.json')
    assert.ok(rec, '指摘 0 件でも記録を書く')
    assert.equal(rec.stage, 'impl')
    assert.equal(rec.data.call, 'c2')
    assert.equal(rec.data.method, 'machine')
    assert.equal(rec.data.findings.length, n, JSON.stringify(rec.data.findings))
    for (const f of rec.data.findings) assert.deepEqual([f.layer, f.severity], ['design', 'block'])
  })
}
