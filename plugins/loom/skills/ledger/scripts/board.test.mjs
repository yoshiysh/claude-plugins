// 段・層・todo・指摘（P1 の設計「語彙」「指摘の契約」「todo の契約」「導出の例のテスト」の V・F・W・R・T・U・X1a〜X7）:
// 語彙の値、指摘と todo の契約の書き込みと読み出し、今の run の決め方、性質のテスト（board.property.test.mjs）で覆えない導出の例。
// 期待値は設計の規則から literal で書き、検査対象の関数で作らない（指摘の名前と鍵は設計の書式 findings-<run>-<entry>-<round>-<hand>-<check> の文字列）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  AUDIT_LAYERS, FINDING_SEVERITIES, KIND, LAYER_IDS, LAYER_MAP, LAYER_STAGE, LedgerError, ROUTE_LAYERS, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, TODO_STATES,
  afterRound, boardProblems, findingKey, findingsFile, listContracts, openFindings, openLedger, readContract, readFindings, readTodo, reordersSince, stageEntry, stageRounds,
} from './api.mjs'
import { FINDINGS_SCHEMA, REGISTRY } from './contracts.mjs'
import { bytesOf, isLedgerError, makeState, skillFile, tmpRoot, validFinding, validFindings, validTodo } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)

// ---------------- 語彙 ----------------

const deepFrozen = (v) => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(deepFrozen))

test('V1 語彙（正常）: STAGE_IDS・STAGE_RANK・LAYER_IDS・LAYER_STAGE・STAGE_LAYERS・FINDING_SEVERITIES・TODO_STATES が設計の表の値で、入れ子まで凍結', () => {
  const want = [
    ['STAGE_IDS', STAGE_IDS, ['check', 'analyze', 'prd', 'spec', 'test', 'impl']],
    ['STAGE_RANK', STAGE_RANK, { analyze: 0, prd: 1, spec: 2, test: 3, impl: 4 }],
    ['LAYER_IDS', LAYER_IDS, ['goal', 'analysis', 'prd', 'spec', 'test', 'design', 'impl']],
    ['LAYER_STAGE', LAYER_STAGE, { analysis: 'analyze', prd: 'prd', spec: 'spec', test: 'test', design: 'impl', impl: 'impl' }],
    ['STAGE_LAYERS', STAGE_LAYERS, { check: [], analyze: ['analysis'], prd: ['prd'], spec: ['spec'], test: ['test'], impl: ['design', 'impl'] }],
    ['FINDING_SEVERITIES', FINDING_SEVERITIES, ['block', 'high', 'medium', 'low']],
    ['TODO_STATES', TODO_STATES, ['pending', 'in_progress', 'passed', 'skipped']],
  ]
  for (const [name, got, value] of want) {
    assert.deepEqual(got, value, name)
    assert.ok(deepFrozen(got), `${name} は入れ子まで凍結`)
  }
})

test('V2 語彙（正常）: LAYER_STAGE の鍵は全て LAYER_IDS で goal を持たず、値は全て STAGE_IDS。STAGE_LAYERS は STAGE_IDS の全てを鍵に持つ', () => {
  for (const [layer, stage] of Object.entries(LAYER_STAGE)) {
    assert.ok(LAYER_IDS.includes(layer), layer)
    assert.ok(STAGE_IDS.includes(stage), stage)
  }
  assert.ok(!Object.hasOwn(LAYER_STAGE, 'goal'))
  assert.deepEqual(Object.keys(STAGE_LAYERS).sort(), [...STAGE_IDS].sort())
})

test('V3 語彙（境界）: 旧い語彙は今の値のままで、LAYER_IDS と旧い 2 つは重ならない', () => {
  assert.deepEqual(AUDIT_LAYERS, ['方針', '要求', '方式設計', '詳細設計', '実装'])
  assert.deepEqual(ROUTE_LAYERS, ['目標', '設計', '実装', '進め方'])
  assert.deepEqual(LAYER_MAP, { 方針: '目標', 要求: '目標', 方式設計: '設計', 詳細設計: '設計', 実装: '実装' })
  for (const old of [...AUDIT_LAYERS, ...ROUTE_LAYERS]) assert.ok(!LAYER_IDS.includes(old), old)
})

// ---------------- 指摘の契約 ----------------

// 設計の書式の名前（期待値と入力の名前。findingsFile を使わない）。
const fname = (d) => `findings-${d.run}-${d.entry}-${d.round}-${d.hand}-${d.check}.json`
// 段に結んだ audit・verify の手がかりと、置き場の path。
function board(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const as = (owner, stage) => openLedger(skillFile(root, owner), state, stage === undefined ? {} : { stage })
  return { root, state, as, O: (owner, stage) => path.join(state, 'out', owner, 'stages', stage) }
}
const machine = (extra = {}) => validFindings({ check: 'full', method: 'machine', findings: [validFinding({ path: null, quote: '' })], ...extra })

test('F1 指摘の契約（正常）: validFindings を書くと同じ値で読め、ファイルは out/audit/stages/spec/findings-1-1-1-4-llm.json', (t) => {
  const { state, as } = board(t)
  as('audit', 'spec').writeContract('findings-1-1-1-4-llm.json', validFindings())
  assert.ok(existsSync(path.join(state, 'out', 'audit', 'stages', 'spec', 'findings-1-1-1-4-llm.json')))
  assert.deepEqual(readContract(state, KIND.AUDIT_FINDINGS, { file: 'findings-1-1-1-4-llm.json', stage: 'spec' }), validFindings())
})

test('F2 指摘の契約（境界）: findings が空の記録も書ける（指摘 0 件でも書く）', (t) => {
  const { state, as } = board(t)
  as('audit', 'spec').writeContract('findings-1-1-1-4-llm.json', validFindings({ findings: [] }))
  assert.deepEqual(readContract(state, KIND.AUDIT_FINDINGS, { file: 'findings-1-1-1-4-llm.json', stage: 'spec' }).findings, [])
})

test('F3 指摘の契約（正常）: method が machine なら項の path が null・quote が空でも書ける', (t) => {
  const { state, as } = board(t)
  const data = validFindings({ method: 'machine', findings: [validFinding({ path: null, quote: '' })] })
  as('audit', 'spec').writeContract('findings-1-1-1-4-llm.json', data)
  assert.deepEqual(readContract(state, KIND.AUDIT_FINDINGS, { file: 'findings-1-1-1-4-llm.json', stage: 'spec' }), data)
})

test('F3b 指摘の契約（正常）: goal の行は、confirm が null の undecided と、findings を持つ gap を書ける', (t) => {
  const { state, as } = board(t)
  const row = (id, over) => ({ ...goalRow(over).goal.items[0], id })
  const data = validFindings({ goal: { version: 'gv1', items: [row('G1'), row('G2', { verdict: 'undecided', confirm: null }), row('G3', { verdict: 'gap', findings: ['k1'] })] } })
  as('audit', 'spec').writeContract('findings-1-1-1-4-llm.json', data)
  assert.deepEqual(readContract(state, KIND.AUDIT_FINDINGS, { file: 'findings-1-1-1-4-llm.json', stage: 'spec' }), data)
})

const item = (extra) => ({ findings: [validFinding(extra)] })
const goalRow = (over) => ({ goal: { version: 'gv1', items: [{ id: 'G1', verdict: 'supported', confirm: 'agree', reason: 'r', findings: [], ...over }] } })
const BAD_FINDINGS = [
  ['goal の undecided の行が confirm を持つ', goalRow({ verdict: 'undecided' })],
  ['goal の supported の行が findings を持つ', goalRow({ findings: ['k1'] })],
  ['method が machine なのに goal を持つ', { method: 'machine', ...goalRow() }],
  ['layer が旧い層 要求', item({ layer: '要求' })],
  ['layer が code', item({ layer: 'code' })],
  ['severity が HIGH', item({ severity: 'HIGH' })],
  ['id の番号の飛び（F1・F3）', { findings: [validFinding(), validFinding({ id: 'F3' })] }],
  ['hand が 3', { hand: 3 }],
  ['hand が 1', { hand: 1 }],
  ['check が LLM', { check: 'LLM' }],
  ['check が doc-graph', { check: 'doc-graph' }],
  ['check が空', { check: '' }],
  ['method が human', { method: 'human' }],
  ['llm の項の path が null', item({ path: null })],
  ["llm の項の quote が ''", item({ quote: '' })],
  ['run が 0', { run: 0 }],
  ['entry が 0', { entry: 0 }],
  ['round が 0', { round: 0 }],
  ['項に知らない欄', item({ note: 'x' })],
]
for (const [what, extra] of BAD_FINDINGS) {
  test(`F4 指摘の契約（異常・${what}）: 中身に合う名前で書いても LedgerError で、置き場を変えない`, (t) => {
    const { as, O } = board(t)
    const A = as('audit', 'spec')
    A.writeContract('findings-1-1-1-4-llm.json', validFindings())
    const before = bytesOf(O('audit', 'spec'))
    const data = validFindings(extra)
    assert.throws(() => A.writeContract(fname(data), data), isLE)
    assert.deepEqual(bytesOf(O('audit', 'spec')), before)
  })
}

test('F5 指摘の契約（異常）: audit が verify の check の名前（before）で書くと LedgerError（登録簿に無い名前）', (t) => {
  const { as, O } = board(t)
  const data = validFindings({ check: 'before' })
  // 対照: verify の手がかりはその名前で書ける。
  as('verify', 'test').writeContract('findings-1-1-1-4-before.json', data)
  assert.throws(() => as('audit', 'test').writeContract('findings-1-1-1-4-before.json', data), isLE)
  assert.ok(!existsSync(path.join(O('audit', 'test'), 'findings-1-1-1-4-before.json')))
})

// 書き手の種類ごとの check の名前（設計「指摘の契約」の書き手の表で P1 が登録する行）。種類を足す P はこの表に行を足す。
const CHECKS = {
  AUDIT_FINDINGS: { dir: 'audit', checks: ['llm'] },
  VERIFY_FINDINGS: { dir: 'verify', checks: ['before', 'full', 'repro'] },
  LOOM_FINDINGS: { dir: 'loom', checks: ['test_design', 'test_ownership', 'design_spec', 'impl_ownership', 'impl_tests'] },
}
test('F6 指摘の契約（正常）: FINDINGS_SCHEMA を持つ全ての種類の check の名前は互いに重ならず、各種類の名前の型は自分の名前だけを受ける', () => {
  const kinds = REGISTRY.filter((e) => e.schema === FINDINGS_SCHEMA)
  assert.deepEqual(kinds.map((e) => e.kind).sort(), Object.keys(CHECKS).sort(), 'FINDINGS_SCHEMA を持つ種類が表と同じ')
  const all = Object.values(CHECKS).flatMap((c) => c.checks)
  assert.equal(new Set(all).size, all.length, 'check の名前が種類の間で重ならない')
  for (const e of kinds) {
    const own = CHECKS[e.kind]
    assert.equal(e.dir, own.dir, `${e.kind} の dir`)
    assert.equal(e.place, 'staged', `${e.kind} は段の置き場`)
    assert.ok(e.file instanceof RegExp, `${e.kind} は名前の型`)
    for (const c of all) {
      for (const hand of [2, 4]) {
        const name = `findings-1-2-10-${hand}-${c}.json`
        assert.equal(e.file.test(name), own.checks.includes(c), `${e.kind} が ${name} を${own.checks.includes(c) ? '受ける' : '拒む'}`)
      }
    }
    for (const bad of [`findings-1-1-1-3-${own.checks[0]}.json`, `findings-0-1-1-4-${own.checks[0]}.json`, `findings-1-1-1-4-${own.checks[0]}.txt`]) assert.ok(!e.file.test(bad), `${e.kind} が ${bad} を拒む`)
  }
})

const W1_CASES = [
  ['findings-1-1-1-4-llm.json に round: 2 の中身', 'findings-1-1-1-4-llm.json', { round: 2 }],
  ['findings-1-1-1-2-llm.json に hand: 4 の中身', 'findings-1-1-1-2-llm.json', { hand: 4 }],
]
for (const [what, file, extra] of W1_CASES) {
  test(`W1 書く時の名前と中身（異常・${what}）: writeContract が LedgerError で、ファイルを作らず前のファイルを変えない`, (t) => {
    const { as, O } = board(t)
    const A = as('audit', 'spec')
    A.writeContract('findings-1-1-1-4-llm.json', validFindings())
    const before = bytesOf(O('audit', 'spec'))
    assert.throws(() => A.writeContract(file, validFindings(extra)), isLE)
    assert.deepEqual(bytesOf(O('audit', 'spec')), before)
  })
}

// ---------------- 実装の前に落ちたケースの行（VERIFY_BEFORE。#414。verify の references/design.md の型の表） ----------------

const beforeRow = (extra = {}) => ({ unit: 'U1', id: 'TC-3-9f2c1a', path: 'src/n.test.mjs', name: 'TC-3-9f2c1a 件数 0 を拒む', state: 'fail', message: 'boom', ...extra })
const beforeDoc = (extra = {}) => ({ schema: 1, run: 1, entry: 2, round: 3, rows: [beforeRow()], ...extra })
for (const [what, data] of [
  ['fail と error の行', beforeDoc({ rows: [beforeRow(), beforeRow({ state: 'error' })] })],
  ['行が空', beforeDoc({ rows: [] })],
  ['message が空', beforeDoc({ rows: [beforeRow({ message: '' })] })],
]) {
  test(`B1 VERIFY_BEFORE（正常・${what}）: verify が段の置き場に before-<run>-<入り>-<周>.json で書け、同じ中身が読める`, (t) => {
    const { as, O, state } = board(t)
    as('verify', 'test').writeContract('before-1-2-3.json', data)
    assert.ok(existsSync(path.join(O('verify', 'test'), 'before-1-2-3.json')))
    assert.deepEqual(readContract(state, KIND.VERIFY_BEFORE, { stage: 'test', file: 'before-1-2-3.json' }), data)
  })
}
const without = (o, k) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k))
const BAD_BEFORE = {
  'state が pass': beforeDoc({ rows: [beforeRow({ state: 'pass' })] }),
  'state が skip': beforeDoc({ rows: [beforeRow({ state: 'skip' })] }),
  'hash の無い id': beforeDoc({ rows: [beforeRow({ id: 'TC-3' })] }),
  '番号が 0 の id': beforeDoc({ rows: [beforeRow({ id: 'TC-0-9f2c1a' })] }),
  'hash が 7 桁の id': beforeDoc({ rows: [beforeRow({ id: 'TC-3-9f2c1a0' })] }),
  '行の unit が空': beforeDoc({ rows: [beforeRow({ unit: '' })] }),
  '行の path が空': beforeDoc({ rows: [beforeRow({ path: '' })] }),
  '行の name が空': beforeDoc({ rows: [beforeRow({ name: '' })] }),
  '行に message が無い': beforeDoc({ rows: [without(beforeRow(), 'message')] }),
  '行に知らない欄': beforeDoc({ rows: [beforeRow({ line: 1 })] }),
  'rows が無い': without(beforeDoc(), 'rows'),
  '知らない欄': beforeDoc({ code: 1 }),
  'schema が 2': beforeDoc({ schema: 2 }),
}
test('B2 VERIFY_BEFORE（異常）: 型の表に合わない中身は、名前が合っていても LedgerError で書かない', (t) => {
  const { as, O } = board(t)
  const V = as('verify', 'test')
  // 対照: 崩す前の形は書ける（種類が無いことを理由に拒まれたのではない）。
  V.writeContract('before-1-2-3.json', beforeDoc())
  const before = bytesOf(O('verify', 'test'))
  for (const [what, data] of Object.entries(BAD_BEFORE)) {
    assert.throws(() => V.writeContract('before-1-2-3.json', data), isLE, what)
    assert.deepEqual(bytesOf(O('verify', 'test')), before, what)
  }
})
test('B3 VERIFY_BEFORE（異常）: run・entry・round と違うファイル名、0 の番号、別のスキルの書き込みを LedgerError で拒む', (t) => {
  const { as } = board(t)
  as('verify', 'test').writeContract('before-1-2-3.json', beforeDoc())
  for (const file of ['before-2-2-3.json', 'before-1-1-3.json', 'before-1-2-1.json']) assert.throws(() => as('verify', 'test').writeContract(file, beforeDoc()), isLE, file)
  assert.throws(() => as('verify', 'test').writeContract('before-0-2-3.json', beforeDoc({ run: 0 })), isLE)
  assert.throws(() => as('audit', 'test').writeContract('before-1-2-3.json', beforeDoc()), isLE)
})

test('F7 指摘の名前と鍵（正常）: findingsFile と findingKey は設計の書式の文字列', () => {
  assert.equal(findingsFile({ run: 1, entry: 2, round: 3, hand: 4, check: 'llm' }), 'findings-1-2-3-4-llm.json')
  assert.equal(findingKey('prd', 'findings-1-2-3-4-llm.json', 'F2'), 'prd/findings-1-2-3-4-llm#F2')
})

test('R1 指摘の読み出し（境界）: 記録が無ければ readFindings は []', (t) => {
  const { state } = board(t)
  assert.deepEqual(readFindings(state), [])
})

test('R2 指摘の読み出し（正常）: 段（STAGE_IDS の順）・run・entry・round（数の昇順）の順で、要素は { stage, file, data } だけ', (t) => {
  const { state, as } = board(t)
  const spec = as('audit', 'spec')
  const r = (round) => validFindings({ round })
  // 書く順は並びと違えておく。
  spec.writeContract('findings-1-1-10-4-llm.json', r(10))
  spec.writeContract('findings-1-1-2-4-llm.json', r(2))
  as('verify', 'impl').writeContract('findings-1-1-1-4-full.json', machine())
  as('audit', 'prd').writeContract('findings-1-1-1-4-llm.json', r(1))
  spec.writeContract('findings-1-1-1-4-llm.json', r(1))
  const got = readFindings(state)
  assert.deepEqual(got.map((x) => [x.stage, x.file]), [
    ['prd', 'findings-1-1-1-4-llm.json'],
    ['spec', 'findings-1-1-1-4-llm.json'],
    ['spec', 'findings-1-1-2-4-llm.json'],
    ['spec', 'findings-1-1-10-4-llm.json'],
    ['impl', 'findings-1-1-1-4-full.json'],
  ])
  for (const x of got) assert.deepEqual(Object.keys(x).sort(), ['data', 'file', 'stage'])
  assert.deepEqual(got[3].data, r(10))
  assert.deepEqual(got[4].data, machine())
})

const R3_CASES = [
  ['スキーマに合わない記録', 'findings-1-1-1-4-llm.json', { ...validFindings(), schema: 2 }],
  ['名前は周 1、中身は round: 2', 'findings-1-1-1-4-llm.json', validFindings({ round: 2 })],
]
for (const [what, file, data] of R3_CASES) {
  test(`R3 指摘の読み出し（異常・${what}を手で置く）: readFindings が LedgerError`, (t) => {
    const { state, as, O } = board(t)
    as('audit', 'prd').writeContract('findings-1-1-1-4-llm.json', validFindings())
    assert.equal(readFindings(state).length, 1, '前提: 正しい記録は読める')
    mkdirSync(O('audit', 'spec'), { recursive: true })
    writeFileSync(path.join(O('audit', 'spec'), file), JSON.stringify(data))
    assert.throws(() => readFindings(state), isLE)
  })
}

test('R4 指摘の読み出し（正常）: 段の置き場の名前の型に合わないファイルは拾わない', (t) => {
  const { state, as, O } = board(t)
  as('audit', 'spec').writeContract('findings-1-1-1-4-llm.json', validFindings())
  for (const f of ['notes.json', 'findings-1-1-1-4-llm.txt', 'findings-x.json', 'findings-1-1-1-4-before.json']) writeFileSync(path.join(O('audit', 'spec'), f), JSON.stringify(validFindings()))
  assert.deepEqual(readFindings(state).map((x) => [x.stage, x.file]), [['spec', 'findings-1-1-1-4-llm.json']])
})

// ---------------- todo の契約と今の run ----------------

const todoDir = (state) => path.join(state, 'out', 'loom')
const placeTodo = (state, n, data) => {
  mkdirSync(todoDir(state), { recursive: true })
  writeFileSync(path.join(todoDir(state), `todo-${n}.json`), JSON.stringify(data))
}
const KEY = 'impl/findings-1-1-1-4-llm#F1'
const withItems = (stages, extra = {}) => validTodo({ items: stages.map((stage) => ({ stage, state: 'pending' })), ...extra })
const fixTodo = (extra = {}) => validTodo({ playbook: 'fix', items: [{ stage: 'analyze', state: 'skipped', reason: '既存の分析を使う' }, ...validTodo().items], ...extra })

test('T1 todo の契約（正常）: validTodo を todo-1.json に書くと読める', (t) => {
  const { state, as } = board(t)
  as('loom').writeContract('todo-1.json', validTodo())
  assert.deepEqual(readContract(state, KIND.LOOM_TODO, { file: 'todo-1.json' }), validTodo())
})

test('T2 todo の契約（正常）: analyze を skipped・reason つき、並べ直しの記録 { from: spec, cause: [impl/findings-1-1-1-4-llm#F1] }（playbook fix）を書くと読める', (t) => {
  const { state, as } = board(t)
  const data = fixTodo({ reorders: [{ from: 'spec', cause: [KEY] }] })
  as('loom').writeContract('todo-1.json', data)
  assert.deepEqual(readContract(state, KIND.LOOM_TODO, { file: 'todo-1.json' }), data)
})

const setItem = (patch, i = 0) => validTodo({ items: validTodo().items.map((x, j) => (j === i ? { ...x, ...patch } : x)) })
const BAD_TODOS = [
  ["state が done", setItem({ state: 'done' })],
  ['stage が code', setItem({ stage: 'code' })],
  ['pending が reason を持つ', setItem({ reason: '理由' })],
  ['skipped が reason を持たない', setItem({ state: 'skipped' })],
  ['同じ stage が 2 つ', validTodo({ items: [...validTodo().items, { stage: 'prd', state: 'pending' }] })],
  ['items が空', validTodo({ items: [] })],
  ['from が goal', validTodo({ reorders: [{ from: 'goal', cause: [KEY] }] })],
  ['cause が空', validTodo({ reorders: [{ from: 'spec', cause: [] }] })],
  ['cause に同じ鍵が 2 つ', validTodo({ reorders: [{ from: 'spec', cause: [KEY, KEY] }] })],
  ['cause の形の誤り（手 3）', validTodo({ reorders: [{ from: 'spec', cause: ['impl/findings-1-1-1-3-llm#F1'] }] })],
  ['cause の形の誤り（段 code）', validTodo({ reorders: [{ from: 'spec', cause: ['code/findings-1-1-1-4-llm#F1'] }] })],
  ['cause の形の誤り（#1）', validTodo({ reorders: [{ from: 'spec', cause: ['impl/findings-1-1-1-4-llm#1'] }] })],
  ['from が analysis で items に analyze が無い', validTodo({ reorders: [{ from: 'analysis', cause: [KEY] }] })],
  ['知らない欄', validTodo({ note: 'x' })],
  ['run が 0', validTodo({ run: 0 })],
  ['並べ直しの記録に run の欄（前の形）', validTodo({ reorders: [{ run: 1, from: 'spec', cause: [KEY] }] })],
  ['items の並びが STAGE_RANK の順でない（spec・prd）', validTodo({ items: [{ stage: 'spec', state: 'pending' }, { stage: 'prd', state: 'pending' }] })],
  ['items の並びが STAGE_RANK の順でない（prd・impl・test）', validTodo({ items: [{ stage: 'prd', state: 'pending' }, { stage: 'impl', state: 'pending' }, { stage: 'test', state: 'pending' }] })],
]
for (const [what, data] of BAD_TODOS) {
  test(`T3 todo の契約（異常・${what}）: todo-1.json の書き直しが LedgerError で、前の正しいファイルは変わらない`, (t) => {
    const { state, as } = board(t)
    const L = as('loom')
    L.writeContract('todo-1.json', validTodo())
    const before = bytesOf(todoDir(state))
    assert.throws(() => L.writeContract('todo-1.json', data), isLE)
    assert.deepEqual(bytesOf(todoDir(state)), before)
  })
}

test('T4 todo の契約（異常）: goal の手がかりで todo-1.json、loom の手がかりで todo.json・todo-0.json は LedgerError（登録簿に無い）', (t) => {
  const { state, as } = board(t)
  as('loom').writeContract('todo-1.json', validTodo())
  const before = bytesOf(path.join(state, 'out'))
  assert.throws(() => as('goal').writeContract('todo-1.json', validTodo()), isLE, 'goal の todo-1.json')
  assert.throws(() => as('loom').writeContract('todo.json', validTodo()), isLE, 'loom の todo.json')
  assert.throws(() => as('loom').writeContract('todo-0.json', validTodo({ run: 0 })), isLE, 'loom の todo-0.json')
  assert.deepEqual(bytesOf(path.join(state, 'out')), before)
})

test('U1 今の run（境界）: todo のファイルが無ければ readTodo は null', (t) => {
  const { state } = board(t)
  assert.equal(readTodo(state), null)
})

test('U2 今の run（正常）: todo-1・todo-2 なら run: 2 の todo', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  L.writeContract('todo-1.json', validTodo())
  L.writeContract('todo-2.json', validTodo({ run: 2 }))
  assert.deepEqual(readTodo(state), validTodo({ run: 2 }))
})

test('U3 今の run（境界）: todo-1 〜 todo-10 なら run: 10 の todo（文字列の順で todo-9 を選ばない）', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  for (let n = 1; n <= 10; n++) L.writeContract(`todo-${n}.json`, validTodo({ run: n }))
  assert.equal(readTodo(state).run, 10)
})

const U_BAD = [
  ['U4', 'todo-1 と todo-3 だけ（抜け）', [[1, validTodo()], [3, validTodo({ run: 3 })]]],
  ['U5', 'todo-2.json の中身が run: 3（名前と中身の違い）', [[1, validTodo()], [2, validTodo({ run: 3 })]]],
  ['U6', 'todo-2 だけ（1 が無い）', [[2, validTodo({ run: 2 })]]],
]
for (const [id, what, files] of U_BAD) {
  test(`${id} 今の run（異常・${what}を手で置く）: readTodo が LedgerError`, (t) => {
    const { state } = board(t)
    for (const [n, data] of files) placeTodo(state, n, data)
    assert.throws(() => readTodo(state), isLE)
  })
}

test('W2 書く時の名前と中身（異常）: todo-1 が在るときに todo-2.json に run: 3 の中身を書くと LedgerError で、ファイルを作らない', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  L.writeContract('todo-1.json', validTodo())
  assert.throws(() => L.writeContract('todo-2.json', validTodo({ run: 3 })), isLE)
  assert.ok(!existsSync(path.join(todoDir(state), 'todo-2.json')))
})

test('W3 前の run（異常）: todo-1・todo-2 が在るときに todo-1.json を書くと LedgerError で、todo-1 のバイトは変わらない', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  L.writeContract('todo-1.json', validTodo())
  L.writeContract('todo-2.json', validTodo({ run: 2 }))
  const before = readFileSync(path.join(todoDir(state), 'todo-1.json'))
  assert.throws(() => L.writeContract('todo-1.json', validTodo({ playbook: 'fix' })), isLE)
  assert.deepEqual(readFileSync(path.join(todoDir(state), 'todo-1.json')), before)
})

test('W4 抜け（異常）: todo-1 だけのときに todo-3.json、何も無いときに todo-2.json を書くと LedgerError で、ファイルを作らない', (t) => {
  const one = board(t)
  const L = one.as('loom')
  L.writeContract('todo-1.json', validTodo())
  assert.throws(() => L.writeContract('todo-3.json', validTodo({ run: 3 })), isLE)
  assert.ok(!existsSync(path.join(todoDir(one.state), 'todo-3.json')))
  const none = board(t)
  assert.throws(() => none.as('loom').writeContract('todo-2.json', validTodo({ run: 2 })), isLE)
  assert.ok(!existsSync(path.join(todoDir(none.state), 'todo-2.json')))
})

test('W5 番号の照合（正常）: 何も無いときに todo-1、todo-1 が在るときに todo-2（新しい run）、todo-2 が在るときに todo-2 の書き直しが書ける', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  L.writeContract('todo-1.json', validTodo())
  L.writeContract('todo-2.json', validTodo({ run: 2 }))
  const rewritten = validTodo({ run: 2, items: validTodo().items.map((x, i) => (i === 0 ? { ...x, state: 'in_progress' } : x)) })
  L.writeContract('todo-2.json', rewritten)
  assert.deepEqual(readTodo(state), rewritten)
})

test('W6 番号の照合（異常）: todo-1 の removeContract は LedgerError で、ファイルは残る', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  L.writeContract('todo-1.json', validTodo())
  assert.throws(() => L.removeContract('todo-1.json'), isLE)
  assert.ok(existsSync(path.join(todoDir(state), 'todo-1.json')))
})

test('U7 今の run（正常・選び直し）: todo-1 が playbook fix、todo-2 が playbook create なら readTodo は todo-2、todo-1 は listContracts で読める', (t) => {
  const { state, as } = board(t)
  const L = as('loom')
  const one = fixTodo()
  const two = validTodo({ run: 2 })
  L.writeContract('todo-1.json', one)
  L.writeContract('todo-2.json', two)
  assert.deepEqual(readTodo(state), two)
  assert.deepEqual(listContracts(state, KIND.LOOM_TODO), [{ file: 'todo-1.json', data: one }, { file: 'todo-2.json', data: two }])
})

// ---------------- 導出の例（性質のテストで覆えないもの） ----------------

// 記録 { stage, file, data }。layers の層ごとに F1… の指摘を持つ。machine の項は path: null・quote: ''。
function rec(stage, { run = 1, entry = 1, round = 1, hand = 4, method = 'llm', check = method === 'llm' ? 'llm' : 'before', layers = [] } = {}) {
  const findings = layers.map((layer, i) => validFinding({ id: `F${i + 1}`, layer, ...(method === 'machine' ? { path: null, quote: '' } : {}) }))
  const data = validFindings({ run, entry, round, hand, check, method, findings })
  return { stage, file: fname(data), data }
}
const keys = (fs) => fs.map((f) => f.key)

const codes = (ps) => ps.map((p) => p.code)
const PST = validTodo({ items: ['prd', 'spec', 'test'].map((stage) => ({ stage, state: 'pending' })) })

test('X1a 導出の例（境界）: spec の入り 1 に周 1〜10（各周に spec の層）、並べ直し無しなら stageRounds は 10、openFindings(spec) は周 10 の指摘、boardProblems は []', () => {
  const records = Array.from({ length: 10 }, (_, i) => rec('spec', { round: i + 1, layers: ['spec'] }))
  assert.equal(stageRounds(validTodo(), records, 'spec'), 10)
  assert.deepEqual(keys(openFindings(validTodo(), records, 'spec')), ['spec/findings-1-1-10-4-llm#F1'])
  assert.deepEqual(boardProblems(validTodo(), records), [])
})

test('X1b 導出の例（境界）: prd・spec を 9 回往復して spec の入りが 10 なら stageEntry は 10、stageRounds は 1、openFindings(spec) は入り 10 の指摘、reordersSince(prd) は 9 件、boardProblems は []', () => {
  const records = []
  const reorders = []
  for (let k = 1; k <= 9; k++) {
    records.push(rec('prd', { entry: k }), rec('spec', { entry: k, layers: ['prd'] }))
    reorders.push({ from: 'prd', cause: [`spec/findings-1-${k}-1-4-llm#F1`] })
  }
  records.push(rec('prd', { entry: 10 }), rec('spec', { entry: 10, layers: ['spec'] }))
  const td = validTodo({ items: [{ stage: 'prd', state: 'pending' }, { stage: 'spec', state: 'pending' }], reorders })
  const sorted = [...records].sort((a, b) => (a.stage === b.stage ? a.data.entry - b.data.entry : a.stage === 'prd' ? -1 : 1))
  assert.equal(stageEntry(td, 'spec'), 10)
  assert.equal(stageRounds(td, sorted, 'spec'), 1)
  assert.deepEqual(keys(openFindings(td, sorted, 'spec')), ['spec/findings-1-10-1-4-llm#F1'])
  assert.equal(reordersSince(td, 'prd').length, 9)
  assert.deepEqual(boardProblems(td, sorted), [])
})

test('X2 導出の例（正常）: 1 つの周に手 2・machine（0 件）、手 4・machine・full（F1）、手 4・llm（F1・F2）なら openFindings(spec) は full の F1、llm の F1、llm の F2', () => {
  const records = [
    rec('spec', { hand: 2, method: 'machine', check: 'before' }),
    rec('spec', { hand: 4, method: 'machine', check: 'full', layers: ['spec'] }),
    rec('spec', { hand: 4, layers: ['spec', 'spec'] }),
  ]
  assert.deepEqual(keys(openFindings(validTodo(), records, 'spec')), ['spec/findings-1-1-1-4-full#F1', 'spec/findings-1-1-1-4-llm#F1', 'spec/findings-1-1-1-4-llm#F2'])
})

const X3_CASES = [
  ['cause に今の run の記録に解けない鍵', () => ({
    todo: validTodo({ reorders: [{ from: 'prd', cause: ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F9'] }] }),
    records: [rec('test', { layers: ['prd'] })],
  })],
  ['cause に前の run の鍵', () => ({
    todo: validTodo({ run: 2, reorders: [{ from: 'prd', cause: ['test/findings-2-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F1'] }] }),
    records: [rec('test', { run: 1, layers: ['prd'] }), rec('test', { run: 2, layers: ['prd'] })],
  })],
]
for (const [what, make] of X3_CASES) {
  test(`X3 導出の例（異常・${what}）: boardProblems が code B4 の項を含む`, () => {
    const b = make()
    // 対照: 解けない鍵を除いた並べ直しは整っている。
    const ok = { ...b.todo, reorders: [{ ...b.todo.reorders[0], cause: b.todo.reorders[0].cause.slice(0, 1) }] }
    assert.deepEqual(boardProblems(ok, b.records), [])
    assert.ok(codes(boardProblems(b.todo, b.records)).includes('B4'))
  })
}

test('X5 導出の例（異常・止まった周と並べ直しの間に周）: spec の周 1 に prd の層、test が入り 1 で周を回してから並べ直し { from: prd } なら code B4 の項を含む', () => {
  const td = validTodo({ ...PST, reorders: [{ from: 'prd', cause: ['spec/findings-1-1-1-4-llm#F1'] }] })
  const records = [rec('prd'), rec('prd', { entry: 2 }), rec('spec', { layers: ['prd'] }), rec('spec', { entry: 2 }), rec('test', { layers: ['test'] })]
  assert.ok(codes(boardProblems(td, records)).includes('B4'))
})

test('X6 導出の例（異常・2 つの止まった周が epoch −1 に在る）: spec と test の入り 1 の周 1 に prd の層、並べ直し { from: prd } が 2 つなら code B4 の項を含む', () => {
  const td = validTodo({ ...PST, reorders: [{ from: 'prd', cause: ['spec/findings-1-1-1-4-llm#F1'] }, { from: 'prd', cause: ['test/findings-1-1-1-4-llm#F1'] }] })
  const records = [rec('prd'), rec('spec', { layers: ['prd'] }), rec('test', { layers: ['prd'] })]
  assert.ok(codes(boardProblems(td, records)).includes('B4'))
})

test('X7 導出の例（境界・周の後の黒板）: test を外し、prd の周に test の層（書き込みの前）なら boardProblems は B6 の項 1 つで keys はその指摘、afterRound(prd) は { none, revive: [test] }', () => {
  const td = validTodo({ items: [{ stage: 'prd', state: 'in_progress' }, { stage: 'spec', state: 'pending' }, { stage: 'test', state: 'skipped', reason: '外した' }] })
  const records = [rec('prd', { layers: ['test'] })]
  const got = boardProblems(td, records)
  assert.deepEqual(codes(got), ['B6'])
  assert.deepEqual(got[0].keys, ['prd/findings-1-1-1-4-llm#F1'])
  assert.deepEqual(afterRound(td, records, 'prd'), { kind: 'none', revive: ['test'] })
})

test('X4 導出の例（境界）: items に無い段では openFindings は []、stageRounds は 0、afterRound は { kind: none, revive: [] }、stageEntry は null', () => {
  const records = [rec('analyze', { layers: ['analysis'] })]
  assert.deepEqual(openFindings(validTodo(), records, 'analyze'), [])
  assert.equal(stageRounds(validTodo(), records, 'analyze'), 0)
  assert.deepEqual(afterRound(validTodo(), records, 'analyze'), { kind: 'none', revive: [] })
  assert.equal(stageEntry(validTodo(), 'analyze'), null)
})
