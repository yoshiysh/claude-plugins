// P2 の audit（docs/design/loom-p2-stage-driver.md「verify と audit の CLI に足す引数」「audit の record」）:
// --stage・--loom-call・--layer-target の init と reframe、--target・--context との排他、record が classifyFindings の required だけを記録に書くこと。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract, readFindings } from '../../ledger/scripts/api.mjs'
import { P2_SPEC, cli, p2Call, putAuditStatus, putBoard, putTestDesign, setup, testDesignP2 } from './test-harness.mjs'

const CALLS = [
  p2Call({ id: 'c1', hand: 2, part: 'llm', check: undefined }),
  p2Call({ id: 'c2', hand: 2, part: 'record', check: 'llm' }),
  p2Call({ id: 'c3', round: 2, hand: 2, part: 'llm', check: undefined }),
].map((c) => JSON.parse(JSON.stringify(c)))
const TARGETS = ['--layer-target', 'test=contract:TEST_DESIGN', '--layer-target', 'spec=docs/spec.md', '--layer-target', 'goal=contract:GOAL']

function stageSetup(t) {
  const s = setup(t, { init: false, files: { 'docs/spec.md': P2_SPEC } })
  putBoard(s.state, CALLS, { repo: s.repo })
  putTestDesign(s.state, testDesignP2())
  const init = (...extra) => cli('init', '--state', s.state, '--repo', s.repo, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c1', ...TARGETS, ...extra)
  return { ...s, init }
}

test('AS1 init（正常）: --stage・--loom-call・--layer-target を受け、phase の status の loom_call に呼び出しの id を書く', (t) => {
  const s = stageSetup(t)
  const r = s.init()
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' }).loom_call, 'c1')
})

test('AS2 init（異常）: --layer-target と --target を一緒に渡すと拒む', (t) => {
  assert.equal(stageSetup(t).init().code, 0, '対照: --layer-target だけなら受ける')
  const s = stageSetup(t)
  assert.equal(s.init('--target', s.targetPaths[0]).code, 2)
})

test('AS2b init（異常）: --layer-target と --context を一緒に渡すと拒む', (t) => {
  assert.equal(stageSetup(t).init().code, 0, '対照: --layer-target だけなら受ける')
  const s = stageSetup(t)
  assert.equal(s.init('--context', s.targetPaths[0]).code, 2)
})

test('AS3 reframe（正常）: 同じ台帳で新しい呼び出しの id を受け、status の loom_call を書き直す', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const r = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c3', ...TARGETS)
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' }).loom_call, 'c3')
})

// audit の status の確定の指摘（今の形。段に結んだ audit は旧い 5 層の layer を null にする）。
// 重さは --stage のときに役が返す FINDING_SEVERITIES の綴り（小文字）。
const confirmed = (id, claim_kind, evidence_level, severity = 'high') => ({
  id, ids: [id], verdict: 'confirmed', claim: `指摘 ${id}`, quote: 'SP-A-1: 入力 1 に 1 を返す。', layer: null, obligation: 'AC1', severity, confidence: 'high',
  origin: 'file', provenance: null, paths: ['docs/spec.md'], groups: [], claim_kind, evidence_level, unverified: false, restored: false, dropped: false,
})

test('AS4 record（正常）: その phase の status の classifyFindings の required だけを、記録 test/findings-1-1-1-2-llm に書く', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' })
  putAuditStatus(s.state, 'test-h2', {
    ...st,
    stopped: { stop: 'complete', reasons: ['完了'] },
    findings: { ...st.findings, confirmed: [confirmed('D2', 'doc_mismatch', 2), confirmed('D1', 'doc_mismatch', 1), confirmed('B2', 'behavior', 2), confirmed('B4', 'behavior', 4)] },
  })
  const r = cli('record', '--state', s.state, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c2')
  assert.equal(r.code, 0, r.error)
  const rec = readFindings(s.state).find((x) => x.file === 'findings-1-1-1-2-llm.json')
  assert.ok(rec, '記録を書く')
  assert.equal(rec.data.call, 'c2')
  assert.equal(rec.data.method, 'llm')
  assert.deepEqual(rec.data.findings.map((f) => f.claim), ['指摘 D2', '指摘 B4'], 'unverified（D1・B2）は記録に入れない')
  for (const f of rec.data.findings) {
    assert.ok(f.path, 'LLM の指摘は path を持つ')
    assert.ok(f.quote, 'LLM の指摘は引用を持つ')
  }
})

test('AS4b record（境界）: required が 0 件でも記録を書く', (t) => {
  const s = stageSetup(t)
  assert.equal(s.init().code, 0)
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' })
  putAuditStatus(s.state, 'test-h2', { ...st, stopped: { stop: 'complete', reasons: ['完了'] }, findings: { ...st.findings, confirmed: [confirmed('D1', 'doc_mismatch', 1)] } })
  assert.equal(cli('record', '--state', s.state, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c2').code, 0)
  assert.deepEqual(readFindings(s.state).find((x) => x.file === 'findings-1-1-1-2-llm.json').data.findings, [])
})

for (const old of ['HIGH', 'MEDIUM', 'Low']) {
  test(`AS5 record（異常・旧い重さ ${old}）: 記録の重さへ写すときに小文字へ読み替えず、拒んで記録を書かない`, (t) => {
    const s = stageSetup(t)
    assert.equal(s.init().code, 0)
    const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' })
    const put = (severity) => putAuditStatus(s.state, 'test-h2', { ...st, stopped: { stop: 'complete', reasons: ['完了'] }, findings: { ...st.findings, confirmed: [confirmed('D2', 'doc_mismatch', 2, severity)] } })
    put(old)
    assert.equal(cli('record', '--state', s.state, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c2').code, 2)
    assert.equal(readFindings(s.state).find((x) => x.file === 'findings-1-1-1-2-llm.json'), undefined, '記録を書かない')
    put(old.toLowerCase())
    assert.equal(cli('record', '--state', s.state, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c2').code, 0, '対照: 小文字なら書く')
  })
}

test('AS6 init（正常）: --repo を渡さなければ repo の根を LOOM_RUN.repo から取り、表記を解く', (t) => {
  const s = stageSetup(t)
  const r = cli('init', '--state', s.state, '--phase', 'test-h2', '--stage', 'test', '--loom-call', 'c1', ...TARGETS)
  assert.equal(r.code, 0, r.error)
  assert.equal(readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-test-h2.json' }).loom_call, 'c1')
})
