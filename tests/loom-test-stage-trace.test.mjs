// Issue #414（loom P2b）の完了の条件 1・4・5・6: test の手 2 の design_trace が、テストの設計（out/test/design.json）・仕様の印のある ID・fm-run の証拠を照らし、
// 欠け・反例・古い証拠があれば合格させないこと。loom の next・record-hand の経路だけで流し、証拠は本物の formal-method-core と z3 が書く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract, readFindings, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { TRACE_SCHEMA } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { next, ok, put, readJson, record, start, submitTestDesign, targets, testDesignPath, testUnit } from './helpers/loom-test-stage.mjs'
import { completeHand, run, setup } from './helpers/loom-run.mjs'
import { runRefundFm } from './helpers/refund-fm.mjs'
import { caseOf, putTestDesign } from './helpers/test-design.mjs'
import { CORE_BIN } from './helpers/verification-core.mjs'

const RF1 = '同じ返金要求に対して外部の返金は高々 1 回'
const REFUND = `# 返金の仕様\n\n- RF-1 [不変条件] ${RF1}（結果の保存の前に失敗し、再試行しても）\n- RF-2 返金の受付は要求ごとに 1 件だけ記録する\n`
const at = (h) => [h.stage, h.round, h.hand]

const skipUnlessTools = (t) => {
  if (!existsSync(CORE_BIN)) { t.skip(`formal-method-core が無い: ${CORE_BIN}`); return true }
  try { execFileSync('z3', ['-version'], { encoding: 'utf8' }) } catch { t.skip('z3 が PATH に無い'); return true }
  return false
}

// 手 1: テストの設計を test-cli design で固定し、対応表（rows が null なら無し）と一緒に手の対象にする。
function hand1(s, h, { ids, doc, rows }) {
  assert.deepEqual([h.stage, h.hand], ['test', 1], JSON.stringify(h))
  ok(submitTestDesign(s, [testUnit({ covers: ids, cases: ids.map((id, i) => caseOf(i + 1, { spec_ids: [id] })), doc })], ['--spec', s.spec]))
  const unit = readJson(testDesignPath(s)).units[0]
  const docFile = path.join(s.state, 'out/test', unit.file)
  const files = [testDesignPath(s), docFile]
  const made = rows ? rows(unit) : null
  if (made) files.push(put(path.join(s.docs, 'trace.json'), { schema: TRACE_SCHEMA, rows: made }))
  record(s, h, targets(files))
  return docFile
}
// 手 2 の機械検査を design_trace まで流し、書かれた指摘を返す。
function trace(s) {
  const td = next(s)
  assert.equal(td.check, 'test_design', JSON.stringify(td))
  assert.equal(record(s, td).test_design.findings, 0)
  const h = next(s)
  assert.deepEqual([h.stage, h.hand, h.check], ['test', 2, 'design_trace'], JSON.stringify(h))
  const rec = record(s, h)
  const { findings } = readFindings(s.state).find((x) => x.stage === 'test' && x.data.round === h.round && x.data.check === 'design_trace').data
  assert.equal(rec.design_trace.findings, findings.length)
  assert.ok(findings.every((f) => f.layer === 'test' && f.severity === 'block'), JSON.stringify(findings))
  return findings
}
const claims = (fs) => fs.map((f) => f.claim).join('\n')

// 返金の例の 1 周の手 1。証拠の stateDir は黒板の out/fm-run/<run_id>。idempotent: null なら fm-run を流さず、evidence の証拠を使い回す。
function refundRound(s, h, { idempotent, evidence }) {
  const ids = ['RF-1', 'RF-2']
  const doc = `# U9\n\n${idempotent === false ? '再試行はもう一度返金する' : '冪等キー付きで返金し、同じキーで再試行する'}（${h.round} 周目）\n`
  const rows = (unit) => [{ spec_id: 'RF-1', unit: unit.id, property: 'p1', evidence: `../state/out/fm-run/${evidence}`, design_hash: unit.design_hash }]
  hand1(s, h, { ids, doc, rows })
  if (idempotent === null) return
  const r = runRefundFm({ workspace: s.dir, stateDir: path.join(s.state, 'out/fm-run', evidence), specRel: 'docs/spec.md', unitRels: ['state/out/test/docs/U9.md'], quote: RF1, idempotent, runId: evidence })
  assert.equal(r.propExec.verdict, idempotent ? '成功' : '反例')
}
const COUNTER = /反例がある[\s\S]*"r2","term":"2"/

test('反例は層 test の指摘として周 2 の手 1 へ戻り、設計を直して新しい証拠を取ると手 2 の LLM へ進む', (t) => {
  if (skipUnlessTools(t)) return
  const s = start(t, { spec: REFUND })
  refundRound(s, next(s), { idempotent: false, evidence: 'run-1' })
  assert.match(claims(trace(s)), COUNTER)
  // 手 2 の LLM を呼ばずに戻る。
  const r2 = next(s)
  assert.deepEqual(at(r2), ['test', 2, 1], JSON.stringify(r2))
  assert.match(claims(r2.open_findings), COUNTER)

  refundRound(s, r2, { idempotent: true, evidence: 'run-2' })
  assert.deepEqual(trace(s), [])
  const llm = next(s)
  assert.deepEqual([...at(llm), llm.method], ['test', 2, 2, 'llm'], JSON.stringify(llm))
})

test('直した設計に前の周の証拠を使い回すと、証拠が古いという指摘になる', (t) => {
  if (skipUnlessTools(t)) return
  const s = start(t, { spec: REFUND })
  refundRound(s, next(s), { idempotent: false, evidence: 'run-1' })
  assert.match(claims(trace(s)), COUNTER)
  refundRound(s, next(s), { idempotent: null, evidence: 'run-1' })
  assert.match(claims(trace(s)), /証拠が古い: 単位 [^\n]*U9\.md/)
})

// 周 2 も失敗した後: probe に渡り、test は合格にならず、残った指摘を開示にして先へ進まない。
function assertCut(s, last, cut) {
  assert.deepEqual([last.action, last.stage, last.hand, last.skill, last.cut], ['hand', 'test', 'probe', 'probe', cut], JSON.stringify(last))
  assert.notEqual(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'passed')
  assert.equal(readFindings(s.state).some((x) => x.data.method === 'llm'), false)
  assert.equal('disclosures' in last, false)
  assert.doesNotMatch(JSON.stringify(readContract(s.state, KIND.LOOM_STATUS).notes || []), /反例|どのケースも覆わない/)
}

test('周 2 の証拠も反例なら、test を合格にせず probe の手を返す', (t) => {
  if (skipUnlessTools(t)) return
  const s = start(t, { spec: REFUND })
  for (const evidence of ['run-1', 'run-2']) {
    refundRound(s, next(s), { idempotent: false, evidence })
    assert.match(claims(trace(s)), COUNTER)
  }
  assertCut(s, next(s), 'round_limit')
})

test('test_design の指摘が周 1・周 2 とも残れば、test を合格にせず probe の手を返す', (t) => {
  const s = setup(t)
  putTestDesign(s.state, { units: [{ partitions: [{ name: 'kind', spec_id: 'G1', values: ['新規', '更新'], range: null }], cases: [caseOf(1, { spec_ids: ['G1'], covers: ['kind=新規'] })] }] })
  const step = () => { const n = run(['next', '--state', s.state]); assert.equal(n.code, 0, JSON.stringify(n)); return n.output }
  for (const round of [1, 2]) {
    for (const [hand, check] of [[1, undefined], [2, 'test_design']]) {
      const h = step()
      assert.deepEqual([...at(h), h.check ?? undefined], ['test', round, hand, check], JSON.stringify(h))
      completeHand(s, h)
    }
  }
  // 設計を直さずに周 2 へ進んだので、同じ状態での打ち切りになる。
  assertCut(s, step(), 'same_state')
})

const MARKED = { 'ST-1': '状態遷移', 'CB-1': '組み合わせ', 'IV-1': '不変条件' }
const MARKED_IDS = Object.keys(MARKED)
const MARKED_SPEC = `# 仕様\n\n${MARKED_IDS.map((id) => `- ${id} [${MARKED[id]}] ${id} の規則\n`).join('')}`
const rowsOf = (extra) => (unit) => MARKED_IDS.map((spec_id) => ({ spec_id, unit: unit.id, design_hash: unit.design_hash, ...extra }))
const LACKING = {
  '対応表が無い': null,
  '行が無い': () => [],
  '証拠の stateDir が無い': rowsOf({ property: 'p1', evidence: '../state/out/fm-run/none' }),
  '証拠の無い理由だけの行しか無い': rowsOf({ reason: '形式化の対象外' }),
}
for (const [name, rows] of Object.entries(LACKING)) {
  test(`印のある ID（状態遷移・組み合わせ・不変条件）に${name}と、どの ID も層 test の block になって周 2 の手 1 に戻る`, (t) => {
    const s = start(t, { spec: MARKED_SPEC })
    hand1(s, next(s), { ids: MARKED_IDS, doc: '# U9\n', rows })
    const found = trace(s)
    for (const id of MARKED_IDS) assert.ok(found.some((f) => f.claim.includes(id)), `${id}: ${claims(found)}`)
    const r2 = next(s)
    assert.deepEqual(at(r2), ['test', 2, 1], JSON.stringify(r2))
    for (const id of MARKED_IDS) assert.ok(r2.open_findings.some((f) => f.claim.includes(id)), id)
  })
}

test('印の無い仕様では、test と impl の両方で指摘 0 件のまま LLM へ進み、対象無しを段ごとに notes へ開示する', (t) => {
  const s = setup(t)
  const llm = []
  for (let i = 0; llm.length < 3; i++) {
    assert.ok(i < 20)
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    const h = n.output
    assert.equal(h.action, 'hand', JSON.stringify(h))
    assert.equal(h.round, 1, JSON.stringify(h))
    if (h.method === 'llm') llm.push(`${h.stage}:${h.hand}`)
    completeHand(s, h)
  }
  assert.deepEqual(llm, ['test:2', 'test:4', 'impl:2'])
  const notes = (readContract(s.state, KIND.LOOM_STATUS).notes || []).filter((x) => x.includes('design_trace'))
  assert.deepEqual(notes, ['test', 'impl'].map((stage) => `段 ${stage} の仕様→設計→性質→証拠の照合（design_trace）は対象無し: 仕様の層に状態遷移・組み合わせ・不変条件の印の付いた ID が無いので fm-run を流していない`))
})
