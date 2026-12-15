// P2 の verify（docs/design/loom-p2-stage-driver.md「子の入力の前提」の verify・impl_key の行、「機械検査の指摘」の before・full、
// verify と audit の CLI に足す引数）: syncState の 2 つの行、implKey、--stage・--loom-call での before・full の記録、repro の loom_call。
// テストの実行は偽の道具（TEST_ARGV）で流す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { KIND, canon, hashFiles, readContract, readFindings } from '../../ledger/scripts/api.mjs'
import {
  TESTS, TEST_ARGV, auditStatusFixture, cli, drive, p2Call, p2File, putBoard, putContract, putTestDesign, setup, testDesignP2, toolText,
} from './test-harness.mjs'

const ITEMS = (test, impl) => [
  { stage: 'prd', state: 'skipped', reason: '既存の仕様を使う' }, { stage: 'spec', state: 'skipped', reason: '既存の仕様を使う' },
  { stage: 'test', state: test }, { stage: 'impl', state: impl },
]
// 段の流れの test の status。単位はファイルの id で、tests_hash は repo の今の指紋。
function putTestStatus(s, td) {
  const abs = td.files.map((f) => path.join(s.repo, f.path))
  const hs = hashFiles(abs)
  putContract(s.state, 'test', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    design_version: td.version,
    units: td.files.map((f, i) => ({ id: f.id, design_hash: `fh-${f.id}`, tests_for: `fh-${f.id}`, tests_hash: [{ path: f.path, hash: hs[abs[i]] }], rounds: 0 })),
  })
}
const recordOf = (state, file) => readFindings(state).find((r) => r.file === file)

// ---------------- test の段（TEST_DESIGN があり DESIGN が無い） ----------------

const BEFORE_FILES = {
  'src/case-pass.test.mjs': TESTS.vacuous,
  'src/case-fail.test.mjs': TESTS.add,
  'src/pin-pass.test.mjs': TESTS.vacuous,
  'src/pin-fail.test.mjs': TESTS.add,
}
const BEFORE_TD = testDesignP2([
  p2File({ id: 'TF1', path: 'src/case-pass.test.mjs', role: 'case' }),
  p2File({ id: 'TF2', path: 'src/case-fail.test.mjs', role: 'case' }),
  p2File({ id: 'TF3', path: 'src/pin-pass.test.mjs', role: 'pin' }),
  p2File({ id: 'TF4', path: 'src/pin-fail.test.mjs', role: 'pin' }),
])
function testStageSetup(t) {
  const s = setup(t, { design: null, init: false, repoFiles: BEFORE_FILES })
  s.writeRepo('tool.mjs', toolText(path.join(s.d, 'runs.jsonl')))
  putBoard(s.state, [p2Call({ id: 'c1', hand: 4, part: 'machine', check: 'before' })], { repo: s.repo, items: ITEMS('in_progress', 'pending') })
  putTestDesign(s.state, BEFORE_TD)
  putTestStatus(s, BEFORE_TD)
  const init = () => cli('init', '--state', s.state, '--repo', s.repo, '--mode', 'before', '--test', JSON.stringify(TEST_ARGV), '--stage', 'test', '--loom-call', 'c1')
  return { ...s, init }
}

test('VS1 syncState（TEST_DESIGN があり DESIGN が無い）: impl_key は null で、status の loom_call に呼び出しの id を書く', (t) => {
  const s = testStageSetup(t)
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  const st = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(st.impl_key, null)
  assert.equal(st.loom_call, 'c1')
})

test('VS2 before の記録: case のファイルが実装の前に通る・pin のファイルが実装の前に落ちると、層 test・重さ block の指摘を書く（落ちる case・通る pin は指摘にしない）', async (t) => {
  const s = testStageSetup(t)
  assert.equal(s.init().code, 0)
  const r = await drive(s.state, {}, { out: s.d })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const rec = recordOf(s.state, 'findings-1-1-1-4-before.json')
  assert.ok(rec, 'before の記録を書く')
  assert.equal(rec.data.call, 'c1')
  assert.equal(rec.data.method, 'machine')
  assert.equal(rec.data.findings.length, 2, JSON.stringify(rec.data.findings))
  for (const f of rec.data.findings) assert.deepEqual([f.layer, f.severity], ['test', 'block'])
  const text = JSON.stringify(rec.data.findings)
  assert.match(text, /case-pass/)
  assert.match(text, /pin-fail/)
  assert.doesNotMatch(text, /case-fail|pin-pass/)
})

// ---------------- impl の段（TEST_DESIGN と DESIGN がある） ----------------

function implStageSetup(t, args) {
  const s = setup(t, { init: false })
  const td = testDesignP2([p2File({ id: 'TF1', path: 'src/app.test.mjs' })])
  putTestDesign(s.state, td)
  putTestStatus(s, td)
  putBoard(s.state, [
    p2Call({ id: 'c1', stage: 'impl', hand: 4, part: 'machine', check: 'full' }),
    p2Call({ id: 'c3', stage: 'impl', hand: 4, part: 'repro', check: undefined }),
  ].map((c) => JSON.parse(JSON.stringify(c))), { repo: s.repo, items: ITEMS('passed', 'in_progress') })
  return { ...s, td, init: () => cli('init', '--state', s.state, '--repo', s.repo, ...args) }
}

test('VS3 syncState（TEST_DESIGN と DESIGN がある）: impl_key は implKey({ design_version, files })（DESIGN の paths と TEST_DESIGN の path の指紋）', (t) => {
  const s = implStageSetup(t, ['--mode', 'full', '--check', '["node","-v"]', '--stage', 'impl', '--loom-call', 'c1'])
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  const rels = ['src/app.mjs', 'src/app.test.mjs']
  const hs = hashFiles(rels.map((rel) => path.join(s.repo, rel)))
  const files = Object.fromEntries(rels.map((rel) => [rel, hs[path.join(s.repo, rel)]]))
  const want = createHash('sha256').update(canon({ design_version: s.design.version, files })).digest('hex').slice(0, 16)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).impl_key, want)
})

test('VS4 full の記録: check が落ちると、記録 impl/findings-1-1-1-4-full に層 impl・重さ block の指摘を書く', async (t) => {
  const s = implStageSetup(t, ['--mode', 'full', '--check', JSON.stringify(['node', '-e', 'process.exit(1)']), '--stage', 'impl', '--loom-call', 'c1'])
  assert.equal(s.init().code, 0)
  const r = await drive(s.state, {}, { out: s.d })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const rec = recordOf(s.state, 'findings-1-1-1-4-full.json')
  assert.ok(rec)
  assert.equal(rec.stage, 'impl')
  assert.equal(rec.data.call, 'c1')
  assert.ok(rec.data.findings.length >= 1)
  for (const f of rec.data.findings) assert.deepEqual([f.layer, f.severity], ['impl', 'block'])
})

test('VS4b full の記録（境界）: check が通り e2e まで済めば、指摘 0 件の記録を書く', async (t) => {
  const s = implStageSetup(t, ['--mode', 'full', '--check', '["node","-v"]', '--stage', 'impl', '--loom-call', 'c1'])
  assert.equal(s.init().code, 0)
  const r = await drive(s.state, {}, { out: s.d })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(recordOf(s.state, 'findings-1-1-1-4-full.json').data.findings, [])
})

test('VS5 repro: --phase の audit の status から指摘を読み（--file を渡さない）、status の loom_call に呼び出しの id を書く', (t) => {
  const s = implStageSetup(t, ['--mode', 'repro', '--phase', 'impl-h4', '--loom-call', 'c3'])
  putContract(s.state, 'audit', 'status-impl-h4.json', auditStatusFixture([{ id: 'F1', claim: '入力 0 で落ちる', evidence_level: 2, claim_kind: 'behavior', paths: ['src/app.mjs'] }]))
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  assert.equal(r.repro_queued, 1)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).loom_call, 'c3')
})

test('VS6 引数（対照）: --stage・--loom-call を渡さなければ、今のまま記録を書かない', async (t) => {
  const s = setup(t, { args: ['--check', JSON.stringify(['node', '-e', 'process.exit(1)'])] })
  assert.equal(s.r.code, 0, s.r.error)
  await drive(s.state, {}, { out: s.d })
  assert.deepEqual(readFindings(s.state), [])
})
