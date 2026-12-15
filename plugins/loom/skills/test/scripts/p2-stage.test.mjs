// P2 の test の段の入力と機械検査（docs/design/loom-p2-stage-driver.md「子のスキルの入力」「機械検査の指摘」）:
// --spec と --stage・--loom-call の init、restart の --step plan|write、TEST_DESIGN の単位、check の cases（手 2）と ids（手 4）の記録。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { KIND, readContract, readFindings } from '../../ledger/scripts/api.mjs'
import { P2_SPEC, cli, fakeAgent, goalFixture, p2Call, p2File, putBoard, putFile, putRecord, putTestDesign, runWorkflow, setup, testDesignP2 } from './test-harness.mjs'

const CALLS = [
  p2Call({ id: 'c1', hand: 1, part: 'design', check: undefined }),
  p2Call({ id: 'c2', hand: 2, part: 'machine', check: 'cases' }),
  p2Call({ id: 'c3', hand: 3, part: 'generate', check: undefined }),
  p2Call({ id: 'c4', hand: 4, part: 'machine', check: 'ids' }),
  p2Call({ id: 'c5', round: 2, hand: 1, part: 'design', check: undefined }),
].map((c) => JSON.parse(JSON.stringify(c)))

// DESIGN の無い黒板（段の流れの test の段）。仕様は repo の docs/spec.md。
function stageSetup(t, { goal = goalFixture(), testFile = '// SP-A-1 SP-A-2\n' } = {}) {
  const s = setup(t, { design: null, goal, init: false, repoFiles: { 'docs/spec.md': P2_SPEC, 'src/a.test.mjs': testFile } })
  putBoard(s.state, CALLS, { repo: s.repo, refs: [{ layer: 'spec', path: 'docs/spec.md', hash: testDesignP2().spec[0].hash }] })
  const spec = path.join(s.repo, 'docs', 'spec.md')
  const init = () => cli('init', '--state', s.state, '--repo', s.repo, '--spec', spec, '--stage', 'test', '--loom-call', 'c1')
  return { ...s, spec, init }
}
const recordOf = (state, file) => readFindings(state).find((r) => r.stage === 'test' && r.file === file)

test('TS1 init（正常）: TEST_DESIGN も DESIGN も無くても --spec で受け、status の loom_call に呼び出しの id を書く', (t) => {
  const s = stageSetup(t)
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.TEST_STATUS).loom_call, 'c1')
})

test('TS1b init（異常・対照）: --spec も DESIGN も無ければ、今のまま拒む', (t) => {
  const s = stageSetup(t)
  assert.equal(cli('init', '--state', s.state, '--repo', s.repo).code, 2)
})

test('TS2 restart（正常）: --step plan はテストの設計（test_designer）を、--step write はテストの執筆（test_writer）を始め、どちらも loom_call を書く', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  putTestDesign(s.state, testDesignP2())
  const p = cli('restart', '--state', s.state, '--step', 'plan', '--stage', 'test', '--loom-call', 'c5')
  assert.equal(p.code, 0, p.error)
  assert.equal(readContract(s.state, KIND.TEST_STATUS).loom_call, 'c5')
  assert.match(JSON.stringify(cli('next', '--state', s.state)), /test_designer/)
  const w = cli('restart', '--state', s.state, '--step', 'write', '--loom-call', 'c3')
  assert.equal(w.code, 0, w.error)
  assert.equal(readContract(s.state, KIND.TEST_STATUS).loom_call, 'c3')
  const n = JSON.stringify(cli('next', '--state', s.state))
  assert.match(n, /test_writer/)
  assert.doesNotMatch(n, /test_designer/)
})

test('TS3 単位（正常）: TEST_DESIGN があり DESIGN が無ければ、単位は TEST_DESIGN.files で、単位の id はファイルの id、design_version は TEST_DESIGN.version', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const td = testDesignP2()
  putTestDesign(s.state, td)
  assert.equal(cli('restart', '--state', s.state, '--step', 'write', '--loom-call', 'c3').code, 0)
  cli('next', '--state', s.state)
  const st = readContract(s.state, KIND.TEST_STATUS)
  assert.equal(st.design_version, td.version)
  assert.deepEqual(st.units.map((u) => u.id), ['TF1'])
})

test('TS2b restart と --stage（正常）: 段の開いている指摘を読み、作り直しの原因として設計の役に渡す（next か役の query の出力に、指摘の鍵か claim が現れる）', async (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  putTestDesign(s.state, testDesignP2())
  const claim = 'ケースが SP-A-2 の終了状態を確かめない'
  putRecord(s.state, 'audit', 'test', {
    schema: 1, run: 1, entry: 1, round: 1, hand: 2, check: 'llm', method: 'llm', call: 'c2',
    findings: [{ id: 'F1', layer: 'test', severity: 'high', claim, path: 'contract:TEST_DESIGN', quote: 'SP-A-1' }],
  })
  assert.equal(cli('restart', '--state', s.state, '--step', 'plan', '--stage', 'test', '--loom-call', 'c5').code, 0)
  const n = cli('next', '--state', s.state)
  const seen = [n]
  if (n.args) await runWorkflow(n.args, fakeAgent(s.repo, { tests: ({ query }) => { seen.push(query); return null } }))
  const text = JSON.stringify(seen)
  assert.ok(text.includes(claim) || text.includes('test/findings-1-1-1-2-llm#F1'), text.slice(0, 2000))
})

// ---------------- check の cases（手 2） ----------------

const cov = (covers) => [p2File({ cases: [{ id: 'TF1C1', covers, condition: '入力', expect: '出力' }] })]
const CASES = [
  ['指摘 0（全ての SP の ID がケースの covers にある）', testDesignP2(), goalFixture(), 0],
  ['仕様の SP-A-2 がどのケースの covers にも無い', testDesignP2(cov(['SP-A-1'])), goalFixture(), 1],
  ['covers の SP-A-9 が仕様に無い', testDesignP2(cov(['SP-A-1', 'SP-A-2', 'SP-A-9'])), goalFixture(), 1],
  ['goal の repro の基準で repro のファイルが無い',
    testDesignP2(),
    goalFixture({ criteria: [...goalFixture().criteria, { id: 'AC2', text: '入力 0 で落ちない', cites: [{ source: 'request', quote: '落ちない' }], kind: 'repro', symptom: { text: '入力 0 で落ちる', cites: [{ source: 'request', quote: '落ちる' }] } }] }),
    1],
  ['goal の invariant の基準で pin のファイルが無い',
    testDesignP2(),
    goalFixture({ criteria: [...goalFixture().criteria, { id: 'AC3', text: '既存の出力を変えない', cites: [{ source: 'request', quote: '変えない' }], kind: 'invariant' }] }),
    1],
  ['path が重なる', testDesignP2([p2File(), p2File({ id: 'TF2', cases: [{ id: 'TF2C1', covers: ['SP-A-1'], condition: '入力', expect: '出力' }] })]), goalFixture(), 1],
]
for (const [what, td, goal, n] of CASES) {
  test(`TS4 check cases（${what}）: 記録 test/findings-1-1-1-2-cases に、層 test・重さ block の指摘を ${n} 件書く`, (t) => {
    const s = stageSetup(t, { goal })
    assert.equal(s.init().code, 0)
    putTestDesign(s.state, td)
    const r = cli('check', '--state', s.state, '--stage', 'test', '--loom-call', 'c2')
    assert.equal(r.code, 0, r.error)
    const rec = recordOf(s.state, 'findings-1-1-1-2-cases.json')
    assert.ok(rec, '指摘 0 件でも記録を書く')
    assert.equal(rec.data.call, 'c2')
    assert.equal(rec.data.method, 'machine')
    assert.equal(rec.data.findings.length, n, JSON.stringify(rec.data.findings))
    for (const f of rec.data.findings) assert.deepEqual([f.layer, f.severity], ['test', 'block'])
  })
}

// ---------------- check の ids（手 4） ----------------

// test の status を、TEST_DESIGN のファイルの指紋つきで置き直す（テストを書き終えた後の status）。
function putWritten(s, td, { withHash = true } = {}) {
  const st = readContract(s.state, KIND.TEST_STATUS)
  const units = td.files.map((f) => ({ id: f.id, design_hash: 'h', tests_for: 'h', tests_hash: withHash ? [{ path: f.path, hash: 'fixed-hash' }] : [], rounds: 0 }))
  putFile(path.join(s.state, 'out', 'test'), 'status.json', JSON.stringify({ ...st, stopped: { stop: 'complete', reasons: ['完了'] }, design_version: td.version, units }))
}
const IDS = [
  ['指摘 0（指紋があり、中身にケースの SP の ID がある）', '// SP-A-1 SP-A-2\n', true, 0],
  ['ファイルが TEST_STATUS に指紋を持たない', '// SP-A-1 SP-A-2\n', false, 1],
  ['ファイルの中身にケースの SP の ID が無い（確認中: 推奨）', '// ID を書かないテスト\n', true, 1],
]
for (const [what, testFile, withHash, n] of IDS) {
  test(`TS5 check ids（${what}）: 記録 test/findings-1-1-1-4-ids に、層 test・重さ block の指摘を ${n} 件書く`, (t) => {
    const s = stageSetup(t, { testFile })
    assert.equal(s.init().code, 0)
    const td = testDesignP2()
    putTestDesign(s.state, td)
    putWritten(s, td, { withHash })
    const r = cli('check', '--state', s.state, '--stage', 'test', '--loom-call', 'c4')
    assert.equal(r.code, 0, r.error)
    const rec = recordOf(s.state, 'findings-1-1-1-4-ids.json')
    assert.ok(rec)
    assert.equal(rec.data.call, 'c4')
    assert.equal(rec.data.findings.length, n, JSON.stringify(rec.data.findings))
    for (const f of rec.data.findings) assert.deepEqual([f.layer, f.severity], ['test', 'block'])
  })
}

test('TS6 check（異常）: LOOM_RUN.calls に無い呼び出しの id では、記録を書かずに拒む', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  putTestDesign(s.state, testDesignP2())
  assert.equal(cli('check', '--state', s.state, '--stage', 'test', '--loom-call', 'c99').code, 2)
  assert.deepEqual(readFindings(s.state), [])
})
