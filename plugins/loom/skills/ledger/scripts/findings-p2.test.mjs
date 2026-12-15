// P2 で ledger に足すもの（docs/design/loom-p2-stage-driver.md「指摘の記録」「子のスキルの入力」「設計文書から変えた点」の 7〜10）:
// 段に結んだ手がかりの writeFindings（call の照合・欄の導き・書き直し）、記録の call の欄、FINDING_CHECKS と登録簿の名前の重なり（F6 の P2 の形）、
// LOOM_RUN・TEST_DESIGN の登録、status の loom_call、specIds、implKey、ledger へ移した classifyFindings。
// 設計は board.test.mjs に足すとするが、まだ無い export を静的に import すると既存の F1〜X7 まで読み込みで落ちるので、別のファイルに置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  FINDING_CHECKS, KIND, LedgerError, canon, classifyFindings, implKey, openLedger, readContract, readFindings, specIds,
} from './api.mjs'
import { FINDINGS_SCHEMA, REGISTRY } from './contracts.mjs'
import { bytesOf, isLedgerError, makeState, skillFile, tmpRoot, validStatus, validTodo } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const deepFrozen = (v) => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(deepFrozen))

// 書き手の種類ごとの check の名前（設計「書き手と check の名前」の表）。
const CHECKS = {
  TEST_FINDINGS: { dir: 'test', checks: ['cases', 'ids'] },
  DESIGN_FINDINGS: { dir: 'design', checks: ['units'] },
  VERIFY_FINDINGS: { dir: 'verify', checks: ['before', 'full', 'repro'] },
  AUDIT_FINDINGS: { dir: 'audit', checks: ['llm'] },
}

// LOOM_RUN の見本（設計「入力の契約（LOOM_RUN）」の表）。calls は test の段の周 1 の手 2 の機械と、impl の段の手 2 の記録。
const call = (extra) => ({ id: 'c1', stage: 'test', entry: 1, round: 1, hand: 2, part: 'machine', check: 'cases', sig: 'td-v1', ...extra })
export const validRun = (extra = {}) => ({
  schema: 1,
  run: 1,
  repo: '/tmp/repo',
  goal_version: 'v-0001',
  refs: [{ layer: 'spec', path: 'docs/spec.md', hash: '0123456789abcdef' }],
  checks: [['node', '-v']],
  test: ['node', '--test'],
  measure: [],
  calls: [call(), call({ id: 'c2', stage: 'impl', part: 'record', check: 'llm', sig: 'd-v1' })],
  frames: {},
  end: null,
  ...extra,
})

function board(t, run = validRun()) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const as = (owner, stage) => openLedger(skillFile(root, owner), state, stage === undefined ? {} : { stage })
  as('loom').writeContract('todo-1.json', validTodo())
  if (run) as('loom').writeContract('run-1.json', run)
  return { root, state, as, O: (owner, stage) => path.join(state, 'out', owner, 'stages', stage) }
}
const item = (extra = {}) => ({ layer: 'test', severity: 'block', claim: 'SP-A-2 がどのケースの covers にも無い', path: null, quote: '', ...extra })

// ---------------- 登録簿 ----------------

test('G1 FINDING_CHECKS（正常）: { 種類: [check] } が設計の表の値で、入れ子まで凍結', () => {
  assert.deepEqual(Object.keys(FINDING_CHECKS).sort(), Object.keys(CHECKS).sort())
  for (const [kind, { checks }] of Object.entries(CHECKS)) assert.deepEqual([...FINDING_CHECKS[kind]].sort(), [...checks].sort(), kind)
  assert.ok(deepFrozen(FINDING_CHECKS))
})

test('G2 登録簿（正常・F6 の P2 の形）: FINDINGS_SCHEMA を持つ種類は 4 つで、check の名前は互いに重ならず、各種類の名前の型は自分の名前だけを受ける', () => {
  const kinds = REGISTRY.filter((e) => e.schema === FINDINGS_SCHEMA)
  assert.deepEqual(kinds.map((e) => e.kind).sort(), Object.keys(CHECKS).sort())
  const all = Object.values(CHECKS).flatMap((c) => c.checks)
  assert.equal(new Set(all).size, all.length)
  for (const e of kinds) {
    const own = CHECKS[e.kind]
    assert.equal(e.dir, own.dir, `${e.kind} の dir`)
    assert.equal(e.place, 'staged')
    for (const c of all) for (const hand of [2, 4]) {
      const name = `findings-1-2-10-${hand}-${c}.json`
      assert.equal(e.file.test(name), own.checks.includes(c), `${e.kind} と ${name}`)
    }
  }
})

test('G3 登録簿（正常）: KIND に LOOM_RUN・TEST_DESIGN・TEST_FINDINGS・DESIGN_FINDINGS がある', () => {
  for (const k of ['LOOM_RUN', 'TEST_DESIGN', 'TEST_FINDINGS', 'DESIGN_FINDINGS']) assert.ok(Object.hasOwn(KIND, k), k)
})

test('G4 LOOM_RUN（正常）: loom が out/loom/run-1.json に書くと同じ値で読める', (t) => {
  const { state } = board(t)
  assert.ok(existsSync(path.join(state, 'out', 'loom', 'run-1.json')))
  assert.deepEqual(readContract(state, KIND.LOOM_RUN, { file: 'run-1.json' }), validRun())
})

const BAD_RUNS = [
  ['名前と中身の run が違う（run-1.json に run: 2）', 'run-1.json', validRun({ run: 2 })],
  ['抜け（run-1 が在るときに run-3）', 'run-3.json', validRun({ run: 3 })],
  ['呼び出しの id の形（C1）', 'run-1.json', validRun({ calls: [call({ id: 'C1' })] })],
  ['end の kind が知らない値', 'run-1.json', validRun({ end: { kind: 'done', reason: 'x' } })],
  ['知らない欄', 'run-1.json', { ...validRun(), note: 'x' }],
]
for (const [what, file, data] of BAD_RUNS) {
  test(`G5 LOOM_RUN（異常・${what}）: writeContract が LedgerError で、置き場を変えない`, (t) => {
    const { state, as } = board(t)
    const before = bytesOf(path.join(state, 'out', 'loom'))
    assert.throws(() => as('loom').writeContract(file, data), isLE)
    assert.deepEqual(bytesOf(path.join(state, 'out', 'loom')), before)
  })
}

test('G6 LOOM_RUN（正常）: end は null か { kind: complete } か { kind: goal | limit, reason }', (t) => {
  const { state, as } = board(t)
  for (const end of [{ kind: 'complete' }, { kind: 'goal', reason: 'goal_layer' }, { kind: 'limit', reason: 'round_limit' }]) {
    as('loom').writeContract('run-1.json', validRun({ end }))
    assert.deepEqual(readContract(state, KIND.LOOM_RUN, { file: 'run-1.json' }).end, end)
  }
})

const testDesign = (extra = {}) => ({
  schema: 1,
  version: '0123456789abcdef',
  goal_version: 'v-0001',
  spec: [{ path: 'docs/spec.md', hash: '0123456789abcdef' }],
  files: [{ id: 'TF1', path: 'src/a.test.mjs', role: 'case', criteria: ['AC1'], cases: [{ id: 'TF1C1', covers: ['SP-A-1'], condition: '入力 1', expect: '1 を返す' }] }],
  ...extra,
})

test('G7 TEST_DESIGN（正常）: test が out/test/test-design.json に書くと同じ値で読める', (t) => {
  const { state, as } = board(t)
  as('test').writeContract('test-design.json', testDesign())
  assert.deepEqual(readContract(state, KIND.TEST_DESIGN), testDesign())
})

const fileOf = (extra) => ({ files: [{ ...testDesign().files[0], ...extra }] })
const BAD_TD = [
  ['role が other', fileOf({ role: 'other' })],
  ['ファイルの id が F1', fileOf({ id: 'F1' })],
  ['知らない欄', { note: 'x' }],
]
for (const [what, extra] of BAD_TD) {
  test(`G8 TEST_DESIGN（異常・${what}）: writeContract が LedgerError`, (t) => {
    const { as } = board(t)
    assert.throws(() => as('test').writeContract('test-design.json', testDesign(extra)), isLE)
  })
}

test('G9 status の loom_call（正常）: status の共通の欄に loom_call を持てて、持たない status も今のまま読める', (t) => {
  const { state, as } = board(t)
  as('probe').writeContract('status.json', validStatus({ loom_call: 'c2' }))
  assert.equal(readContract(state, KIND.PROBE_STATUS).loom_call, 'c2')
  as('probe').writeContract('status.json', validStatus())
  assert.ok(!Object.hasOwn(readContract(state, KIND.PROBE_STATUS), 'loom_call'))
})

// ---------------- 記録の call の欄と writeFindings ----------------

const record = (extra = {}) => ({ schema: 1, run: 1, entry: 1, round: 1, hand: 2, check: 'cases', method: 'machine', call: 'c1', findings: [{ id: 'F1', ...item() }], ...extra })

test('F1 記録の call（正常）: call を持つ記録を書いて読める', (t) => {
  const { state, as } = board(t)
  as('test', 'test').writeContract('findings-1-1-1-2-cases.json', record())
  assert.equal(readFindings(state)[0].data.call, 'c1')
})

for (const bad of ['C1', 'c0', 'c01', '1', '']) {
  test(`F2 記録の call（異常・${JSON.stringify(bad)}）: /^c[1-9]\\d*$/ に合わなければ LedgerError`, (t) => {
    const { as } = board(t)
    assert.throws(() => as('test', 'test').writeContract('findings-1-1-1-2-cases.json', record({ call: bad })), isLE)
  })
}

test('W1 writeFindings（異常）: 段に結ばない手がかりで呼ぶと LedgerError', (t) => {
  const { as } = board(t)
  assert.throws(() => as('test').writeFindings({ call: 'c1', method: 'machine', findings: [item()] }), isLE)
})

test('W2 writeFindings（異常）: call が LOOM_RUN.calls に無ければ、書かずに LedgerError', (t) => {
  const { as, O } = board(t)
  assert.throws(() => as('test', 'test').writeFindings({ call: 'c9', method: 'machine', findings: [item()] }), isLE)
  assert.deepEqual(bytesOf(O('test', 'test')), {})
})

test('W3 writeFindings（異常）: call が別の段の項なら、書かずに LedgerError（driver が頼んでいない記録を書かせない）', (t) => {
  const { as, O } = board(t)
  assert.throws(() => as('audit', 'test').writeFindings({ call: 'c2', method: 'llm', findings: [] }), isLE)
  assert.deepEqual(bytesOf(O('audit', 'test')), {})
})

test('W3b writeFindings（異常）: LOOM_RUN が無ければ LedgerError', (t) => {
  const { as } = board(t, null)
  assert.throws(() => as('test', 'test').writeFindings({ call: 'c1', method: 'machine', findings: [] }), isLE)
})

test('W4 writeFindings（正常）: 欄を call の項と todo から導き、id を F<添字+1> にして、段の置き場の findingsFile の名前で書く', (t) => {
  const { state, as, O } = board(t)
  as('test', 'test').writeFindings({ call: 'c1', method: 'machine', findings: [item(), item({ claim: 'covers の ID が仕様に無い', severity: 'block' })] })
  assert.ok(existsSync(path.join(O('test', 'test'), 'findings-1-1-1-2-cases.json')))
  const [got] = readFindings(state)
  assert.equal(got.stage, 'test')
  assert.deepEqual(got.data, {
    schema: 1, run: 1, entry: 1, round: 1, hand: 2, check: 'cases', method: 'machine', call: 'c1',
    findings: [{ id: 'F1', ...item() }, { id: 'F2', ...item({ claim: 'covers の ID が仕様に無い' }) }],
  })
})

test('W4b writeFindings（境界）: 指摘 0 件でも記録を書く', (t) => {
  const { state, as } = board(t)
  as('test', 'test').writeFindings({ call: 'c1', method: 'machine', findings: [] })
  assert.deepEqual(readFindings(state).map((r) => [r.stage, r.file, r.data.findings]), [['test', 'findings-1-1-1-2-cases.json', []]])
})

test('W4c writeFindings（正常）: run は readTodo の run から導く（todo-2 なら 2）', (t) => {
  const { state, as } = board(t, null)
  as('loom').writeContract('todo-2.json', validTodo({ run: 2 }))
  as('loom').writeContract('run-1.json', validRun({ end: { kind: 'limit', reason: 'round_limit' } }))
  as('loom').writeContract('run-2.json', validRun({ run: 2 }))
  as('test', 'test').writeFindings({ call: 'c1', method: 'machine', findings: [] })
  assert.deepEqual(readFindings(state).map((r) => r.file), ['findings-2-1-1-2-cases.json'])
})

test('W5 writeFindings（正常・書き直し）: 同じ（run・entry・round・hand・check）の記録は、新しい id の呼び出しで書き直せる', (t) => {
  const { state, as } = board(t, validRun({ calls: [call(), call({ id: 'c2' })] }))
  const H = as('test', 'test')
  H.writeFindings({ call: 'c1', method: 'machine', findings: [item()] })
  H.writeFindings({ call: 'c2', method: 'machine', findings: [] })
  const got = readFindings(state)
  assert.equal(got.length, 1)
  assert.equal(got[0].data.call, 'c2')
  assert.deepEqual(got[0].data.findings, [])
})

test('W6 writeFindings（異常）: LLM の項の path が null なら FINDINGS_SCHEMA の照合で拒む（引用と path は照らさないが形は照らす）', (t) => {
  const { as } = board(t, validRun({ calls: [call({ id: 'c1', stage: 'test', hand: 2, part: 'record', check: 'llm' })] }))
  assert.throws(() => as('audit', 'test').writeFindings({ call: 'c1', method: 'llm', findings: [item({ path: null, quote: '' })] }), isLE)
})

test('W7 writeFindings（正常）: 引用がファイルに在るかは照らさない（書き手が照らす）', (t) => {
  const { state, as } = board(t, validRun({ calls: [call({ id: 'c1', stage: 'test', hand: 2, part: 'record', check: 'llm' })] }))
  as('audit', 'test').writeFindings({ call: 'c1', method: 'llm', findings: [item({ path: 'contract:TEST_DESIGN', quote: 'どこにも無い引用' })] })
  assert.equal(readFindings(state)[0].data.findings[0].quote, 'どこにも無い引用')
})

// ---------------- pure ----------------

test('P1 specIds（正常）: SP- の ID を重ねずに出た順に返す', () => {
  const text = 'SP-B-2 と SP-A-1、もう一度 SP-B-2。SP-AB12-10 は ID。xSP-A-3 と SP-a-1 と SP-A- と SP-1-1 は ID でない。'
  assert.deepEqual(specIds(text), ['SP-B-2', 'SP-A-1', 'SP-AB12-10'])
  assert.deepEqual(specIds(''), [])
})

test('P2 implKey（正常）: { design_version, files } の canon の sha256 の先頭 16 桁で、files の指紋が変われば変わる', () => {
  const a = { design_version: 'd1', files: { 'src/a.mjs': '0123456789abcdef', 'src/a.test.mjs': null } }
  const want = createHash('sha256').update(canon(a)).digest('hex').slice(0, 16)
  assert.equal(implKey(a), want)
  assert.notEqual(implKey({ ...a, files: { ...a.files, 'src/a.mjs': 'fedcba9876543210' } }), want)
  assert.notEqual(implKey({ ...a, design_version: 'd2' }), want)
  assert.equal(implKey({ files: a.files, design_version: 'd1' }), want, '欄の順に依らない')
})

const af = (extra) => ({ id: 'F1', claim_kind: 'behavior', evidence_level: 2, unverified: false, ...extra })
const ids = (xs) => xs.map((x) => x.id)
test('P3 classifyFindings（正常）: ledger の pure から、今の loom と同じ分け方で返す', () => {
  const audit = { findings: { confirmed: [
    af({ id: 'D2', claim_kind: 'doc_mismatch', evidence_level: 2 }),
    af({ id: 'D1', claim_kind: 'doc_mismatch', evidence_level: 1 }),
    af({ id: 'B4', evidence_level: 4 }),
    af({ id: 'B2', evidence_level: 2 }),
    af({ id: 'B4u', evidence_level: 4, unverified: true }),
    af({ id: 'R1' }),
    af({ id: 'R2' }),
    af({ id: 'R3' }),
  ] } }
  const verify = { repro: [
    { finding_id: 'R1', verdict: 'reproduced', evidence_level: 4 },
    { finding_id: 'R2', verdict: 'not_reproduced', evidence_level: 4 },
    { finding_id: 'R3', verdict: 'not_applicable', evidence_level: 3 },
  ] }
  const r = classifyFindings(audit, verify)
  assert.deepEqual(ids(r.required), ['D2', 'B4', 'R1'])
  assert.deepEqual(ids(r.needsRepro), ['B2', 'B4u'])
  assert.deepEqual(ids(r.unverified), ['D1', 'B2', 'B4u', 'R3'])
  assert.deepEqual(ids(r.refuted), ['R2'])
})

test('P3b classifyFindings（境界）: 再現の部分を持たない手（verify の status 無し）では、振る舞いの指摘は根拠の段 4 以上だけが required', () => {
  const r = classifyFindings({ findings: { confirmed: [af({ id: 'B3', evidence_level: 3 }), af({ id: 'B4', evidence_level: 4 })] } })
  assert.deepEqual(ids(r.required), ['B4'])
  assert.deepEqual(ids(r.needsRepro), ['B3'])
})
