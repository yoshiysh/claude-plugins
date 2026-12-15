// 段・層・todo・指摘（P1 の設計「語彙」「指摘の契約」「todo の契約」「導出」「テスト」の V・F・W・R・T・U・E・S・C・RE・O・K・RF）:
// 語彙の値、指摘と todo の契約の書き込みと読み出し、今の run の決め方、導出の純関数（入りの番号・周の数・開いている指摘・並べ直しの回数・並べ直しの原因・鍵の整合）。
// 期待値は設計の規則から literal で書き、検査対象の関数で作らない（指摘の名前と鍵は設計の書式 findings-<run>-<entry>-<round>-<hand>-<check> の文字列）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  AUDIT_LAYERS, FINDING_SEVERITIES, KIND, LAYER_IDS, LAYER_MAP, LAYER_STAGE, LedgerError, ROUTE_LAYERS, STAGE_IDS, STAGE_LAYERS, TODO_STATES,
  boardProblems, findingKey, findingsFile, listContracts, openFindings, openLedger, readContract, readFindings, readTodo, reorderCount, reorderFor, stageEntry, stageRounds,
} from './api.mjs'
import { FINDINGS_SCHEMA, REGISTRY } from './contracts.mjs'
import { bytesOf, isLedgerError, makeState, skillFile, tmpRoot, validFinding, validFindings, validTodo } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)

// ---------------- 語彙 ----------------

const deepFrozen = (v) => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(deepFrozen))

test('V1 語彙（正常）: STAGE_IDS・LAYER_IDS・LAYER_STAGE・STAGE_LAYERS・FINDING_SEVERITIES・TODO_STATES が設計の表の値で、入れ子まで凍結', () => {
  const want = [
    ['STAGE_IDS', STAGE_IDS, ['check', 'analyze', 'prd', 'spec', 'test', 'impl']],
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

const item = (extra) => ({ findings: [validFinding(extra)] })
const BAD_FINDINGS = [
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
const CHECKS = { AUDIT_FINDINGS: { dir: 'audit', checks: ['llm'] }, VERIFY_FINDINGS: { dir: 'verify', checks: ['before', 'full', 'repro'] } }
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

// ---------------- 導出 ----------------

// 記録 { stage, file, data }。layers の層ごとに F1… の指摘を持つ。machine の項は path: null・quote: ''。
function rec(stage, { run = 1, entry = 1, round = 1, hand = 4, method = 'llm', check = method === 'llm' ? 'llm' : 'full', layers = [], claim = null } = {}) {
  const findings = layers.map((layer, i) => validFinding({ id: `F${i + 1}`, layer, ...(claim ? { claim } : {}), ...(method === 'machine' ? { path: null, quote: '' } : {}) }))
  const data = validFindings({ run, entry, round, hand, check, method, findings })
  return { stage, file: fname(data), data }
}
const keys = (fs) => fs.map((f) => f.key)
const todo = (reorders = [], extra = {}) => validTodo({ reorders, ...extra })
const R = (from, cause) => ({ from, cause })

test('E1 入りの番号（正常）: 並べ直しが無ければ 4 つの段の stageEntry は 1', () => {
  for (const s of ['prd', 'spec', 'test', 'impl']) assert.equal(stageEntry(todo(), s), 1, s)
})

test('E2 入りの番号（異常）: items に無い段は null', () => {
  assert.equal(stageEntry(todo(), 'analyze'), null)
  assert.equal(stageEntry(todo(), 'check'), null)
})

const ENTRY_CASES = [
  ['E3', '正常', 'from: spec', [R('spec', [KEY])], { prd: 1, spec: 2, test: 2, impl: 2 }],
  ['E4', '正常', 'from: spec の後に from: prd', [R('spec', [KEY]), R('prd', [KEY])], { prd: 2, spec: 3, test: 3, impl: 3 }],
  ['E5', '境界', 'from: test', [R('test', [KEY])], { prd: 1, spec: 1, test: 2, impl: 2 }],
]
for (const [id, kind, what, reorders, want] of ENTRY_CASES) {
  test(`${id} 入りの番号（${kind}・${what}）: 欠陥の層の段とその下流の入りが 1 つ増える`, () => {
    for (const [s, n] of Object.entries(want)) assert.equal(stageEntry(todo(reorders), s), n, s)
  })
}

test('S1 周の数（境界）: 記録無し・items に無い段・別の段の記録だけなら stageRounds は 0', () => {
  assert.equal(stageRounds(todo(), [], 'spec'), 0)
  assert.equal(stageRounds(todo(), [rec('analyze')], 'analyze'), 0)
  assert.equal(stageRounds(todo(), [rec('prd')], 'spec'), 0)
})

test('S2 周の数（正常）: spec の入り 1 に周 1・2 なら 2', () => {
  assert.equal(stageRounds(todo(), [rec('spec', { round: 1 }), rec('spec', { round: 2 })], 'spec'), 2)
})

test('S3 周の数（正常）: 入り直したら数え直す（S2 の後に from: spec で入り 2 は 0、入り 2 に周 1 を足すと 1）', () => {
  const records = [rec('spec', { round: 1 }), rec('spec', { round: 2 })]
  const td = todo([R('spec', [KEY])])
  assert.equal(stageRounds(td, records, 'spec'), 0)
  assert.equal(stageRounds(td, [...records, rec('spec', { entry: 2, round: 1 })], 'spec'), 1)
})

test('S4 周の数（境界）: 記録が run: 1、todo が run: 2 なら 0（新しい run から数える）', () => {
  assert.equal(stageRounds(todo([], { run: 2 }), [rec('spec', { run: 1 })], 'spec'), 0)
})

test('導出 C1 並べ直しの回数（正常）: from: spec が 2 つ、from: prd が 1 つなら reorderCount は spec 2、prd 1、test 0', () => {
  const td = todo([R('spec', [KEY]), R('prd', [KEY]), R('spec', [KEY])])
  assert.equal(reorderCount(td, 'spec'), 2)
  assert.equal(reorderCount(td, 'prd'), 1)
  assert.equal(reorderCount(td, 'test'), 0)
})

// 周の終わり方。spec の入り 1 の周 n の記録（手 2・手 4、機械・LLM）。指摘の在る記録の鍵の literal を返す。
const ROUND_ENDS = [
  ['RE1', '手 2 の機械が落ちる（LLM の記録は無い）', (n) => [rec('spec', { round: n, hand: 2, method: 'machine', layers: ['spec'] })], (n) => [`spec/findings-1-1-${n}-2-full#F1`]],
  ['RE2', '手 2 の LLM が落ちる', (n) => [rec('spec', { round: n, hand: 2, method: 'machine' }), rec('spec', { round: n, hand: 2, layers: ['spec'] })], (n) => [`spec/findings-1-1-${n}-2-llm#F1`]],
  ['RE3', '手 4 の機械が落ちる', (n) => [rec('spec', { round: n, hand: 2, method: 'machine' }), rec('spec', { round: n, hand: 2 }), rec('spec', { round: n, hand: 4, method: 'machine', layers: ['spec'] })], (n) => [`spec/findings-1-1-${n}-4-full#F1`]],
  ['RE4', '手 4 の LLM が落ちる', (n) => [rec('spec', { round: n, hand: 2, method: 'machine' }), rec('spec', { round: n, hand: 2 }), rec('spec', { round: n, hand: 4, method: 'machine' }), rec('spec', { round: n, hand: 4, layers: ['spec'] })], (n) => [`spec/findings-1-1-${n}-4-llm#F1`]],
  ['RE5', '合格（4 つの記録が全て 0 件）', (n) => [rec('spec', { round: n, hand: 2, method: 'machine' }), rec('spec', { round: n, hand: 2 }), rec('spec', { round: n, hand: 4, method: 'machine' }), rec('spec', { round: n, hand: 4 })], () => []],
]
for (const [id, what, round, want] of ROUND_ENDS) {
  test(`${id} 周の終わり方（${what}）: 周 1 で stageRounds 1・openFindings はその周の指摘、同じ形の周 2 を足すと 2・周 2 の指摘だけ`, () => {
    const one = round(1)
    assert.equal(stageRounds(todo(), one, 'spec'), 1)
    assert.deepEqual(keys(openFindings(todo(), one, 'spec')), want(1))
    const two = [...one, ...round(2)]
    assert.equal(stageRounds(todo(), two, 'spec'), 2)
    assert.deepEqual(keys(openFindings(todo(), two, 'spec')), want(2))
  })
}

// 並べ直しを書いた後の黒板（K0 が鍵の整合を照らす）。
const BOARDS = {
  // test の周 1 に prd の層の P1（F1）と spec の層の S1（F2）。
  O3: () => ({ todo: todo([R('prd', ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2'])]), records: [rec('test', { layers: ['prd', 'spec'] })] }),
  // O3 の後、prd の入り 2 に周 1（0 件）。
  O4: () => ({ todo: todo([R('prd', ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2'])]), records: [rec('prd', { entry: 2 }), rec('test', { layers: ['prd', 'spec'] })] }),
  // 規則 3 の例（fix）: 入り 1 で全ての段が周 1 を回し、test の周 1 に P1・S1 → R1、prd の入り 2 の周 1 に A1 → R2。
  O5: () => ({
    todo: fixTodo({ items: [{ stage: 'analyze', state: 'pending' }, ...validTodo().items], reorders: [R('prd', ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2']), R('analysis', ['prd/findings-1-2-1-4-llm#F1'])] }),
    records: [rec('analyze'), rec('prd'), rec('prd', { entry: 2, layers: ['analysis'] }), rec('spec'), rec('test', { layers: ['prd', 'spec'] })],
  }),
  // impl の周 1 に test の層の T1（F1）と design の層の D1（F2）。
  O6: () => ({ todo: todo([R('test', ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2'])]), records: [rec('impl', { layers: ['test', 'design'] })] }),
  RF3: () => ({ todo: todo([R('test', ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2'])]), records: [rec('impl', { layers: ['test', 'design'] })] }),
  // test の周 1 に S1（F1）と P1（F2）。
  RF4: () => ({ todo: todo([R('prd', ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2'])]), records: [rec('test', { layers: ['spec', 'prd'] })] }),
  // spec の周 1 に P1（F1）と T1（F2）。
  RF7: () => ({ todo: todo([R('prd', ['spec/findings-1-1-1-4-llm#F1', 'spec/findings-1-1-1-4-llm#F2'])]), records: [rec('spec', { layers: ['prd', 'test'] })] }),
  // impl の周 1 に S1（F1）・D1（F2）・I1（F3）。
  RF8: () => ({ todo: todo([R('spec', ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2', 'impl/findings-1-1-1-4-llm#F3'])]), records: [rec('impl', { layers: ['spec', 'design', 'impl'] })] }),
}

test('O1 開いている指摘（境界）: 入り 1・周無しなら []', () => {
  assert.deepEqual(openFindings(todo(), [], 'spec'), [])
})

test('O2 開いている指摘（正常）: 周 1 に a、周 2 に b なら [b]。項は 14 の欄を全て持つ', () => {
  const records = [rec('spec', { round: 1, layers: ['spec'], claim: 'a' }), rec('spec', { round: 2, layers: ['spec'], claim: 'b' })]
  const f = validFinding()
  assert.deepEqual(openFindings(todo(), records, 'spec'), [{
    key: 'spec/findings-1-1-2-4-llm#F1', stage: 'spec', run: 1, entry: 1, round: 2, hand: 4, check: 'llm', method: 'llm',
    id: 'F1', layer: 'spec', severity: 'high', claim: 'b', path: f.path, quote: f.quote,
  }])
})

const OPEN_CASES = [
  ['O3', '正常', 'test の周 1 の P1・S1 を { from: prd } で戻した', 'O3', { prd: ['test/findings-1-1-1-4-llm#F1'], spec: ['test/findings-1-1-1-4-llm#F2'], test: [], impl: [] }],
  ['O4', '正常', 'O3 の後、prd の入り 2 に周 1（0 件）', 'O4', { prd: [], spec: ['test/findings-1-1-1-4-llm#F2'] }],
  ['O5', '正常・2 回戻された段', '規則 3 の例（fix）', 'O5', { spec: ['test/findings-1-1-1-4-llm#F2'], prd: [], analyze: ['prd/findings-1-2-1-4-llm#F1'] }],
  ['O6', '正常', 'impl の周 1 の T1・D1 を { from: test } で戻した', 'O6', { test: ['impl/findings-1-1-1-4-llm#F1'], impl: ['impl/findings-1-1-1-4-llm#F2'] }],
]
for (const [id, kind, what, name, want] of OPEN_CASES) {
  test(`${id} 開いている指摘（${kind}・${what}）: 並べ直しの原因が自分の層の段に開く`, () => {
    const b = BOARDS[name]()
    for (const [s, ks] of Object.entries(want)) assert.deepEqual(keys(openFindings(b.todo, b.records, s)), ks, s)
  })
}

test('O7 開いている指摘（境界）: 記録が run: 1、todo が run: 2（並べ直し無し）なら全ての段で []（受け入れた残りを開き直さない）', () => {
  const records = [rec('spec', { layers: ['spec'] }), rec('impl', { layers: ['impl'] })]
  for (const s of ['prd', 'spec', 'test', 'impl']) assert.deepEqual(openFindings(todo([], { run: 2 }), records, s), [], s)
})

test('O8 開いている指摘（正常）: 最後の周に goal の層と上流の層の指摘があれば、層で絞らずに全て返す', () => {
  const records = [rec('spec', { layers: ['goal', 'prd'] })]
  assert.deepEqual(keys(openFindings(todo(), records, 'spec')), ['spec/findings-1-1-1-4-llm#F1', 'spec/findings-1-1-1-4-llm#F2'])
})

test('O9 開いている指摘（正常）: 周 1〜10 のうち周 2 と周 10 に指摘があれば、周 10 の指摘', () => {
  const records = Array.from({ length: 10 }, (_, i) => rec('spec', { round: i + 1, layers: i + 1 === 2 || i + 1 === 10 ? ['spec'] : [] }))
  assert.equal(stageRounds(todo(), records, 'spec'), 10)
  assert.deepEqual(keys(openFindings(todo(), records, 'spec')), ['spec/findings-1-1-10-4-llm#F1'])
})

test('O10 開いている指摘（境界）: cause に解けない鍵が混ざる黒板（K1）でも、stageRounds・openFindings・reorderFor は投げない', () => {
  const b = BOARDS.O3()
  b.todo.reorders[0].cause.push('test/findings-1-1-1-4-llm#F9')
  for (const s of ['prd', 'spec', 'test', 'impl']) {
    assert.doesNotThrow(() => stageRounds(b.todo, b.records, s), s)
    assert.doesNotThrow(() => openFindings(b.todo, b.records, s), s)
    assert.doesNotThrow(() => reorderFor(b.todo, b.records, s), s)
  }
})

for (const name of ['O3', 'O4', 'O5', 'O6', 'RF3', 'RF4', 'RF7', 'RF8']) {
  test(`K0 鍵の整合（正常・${name} の並べ直しを書いた黒板）: boardProblems は []`, () => {
    const b = BOARDS[name]()
    assert.deepEqual(boardProblems(b.todo, b.records), [])
  })
}

const PROBLEM_CASES = [
  ['K1', '異常', 'cause の鍵が記録に無い', () => {
    const b = BOARDS.O3()
    b.todo.reorders[0].cause.push('test/findings-1-1-1-4-llm#F9')
    return b
  }, 1],
  ['K1', '異常', 'cause の鍵が前の run の記録の指摘を指す', () => ({ todo: todo([R('prd', ['test/findings-1-1-1-4-llm#F1'])], { run: 2 }), records: [rec('test', { layers: ['prd'] })] }), 1],
  ['K2', '異常', '今の run の記録の段が items に無い', () => ({ todo: todo(), records: [rec('analyze')] }), 1],
  ['K2', '異常', '記録の entry が stageEntry より大きい', () => ({ todo: todo(), records: [rec('spec', { entry: 2 })] }), 1],
  ['K3', '異常', '同じ（段・入り）の周が 1 と 3', () => ({ todo: todo(), records: [rec('spec', { round: 1 }), rec('spec', { round: 3 })] }), 1],
  ['K4a', '異常・指摘を落とす', 'O6 の黒板で cause: [T1]（D1 を落とす）', () => ({ todo: todo([R('test', ['impl/findings-1-1-1-4-llm#F1'])]), records: BOARDS.O6().records }), 1],
  ['K4b', '異常・最も上流でない', 'test の周 1 に P1・S1、{ from: spec, cause: [P1, S1] }', () => ({ todo: todo([R('spec', ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2'])]), records: BOARDS.O3().records }), 1],
  ['K4c', '異常・上流が無い', 'impl の周 1 に D1 だけ、{ from: design, cause: [D1] }（回し直しを並べ直しに書いた）', () => ({ todo: todo([R('design', ['impl/findings-1-1-1-4-llm#F1'])]), records: [rec('impl', { layers: ['design'] })] }), 1],
  ['K4d', '異常・行き先が無い', 'spec の周 1 に goal の層の G1 と P1、{ from: prd, cause: [G1, P1] }', () => ({ todo: todo([R('prd', ['spec/findings-1-1-1-4-llm#F1', 'spec/findings-1-1-1-4-llm#F2'])]), records: [rec('spec', { layers: ['goal', 'prd'] })] }), 1],
  ['K4e', '異常・最後の周でない', 'spec の入り 1 に周 1（P1）・周 2（P2）、{ from: prd, cause: [P1] }', () => ({ todo: todo([R('prd', ['spec/findings-1-1-1-4-llm#F1'])]), records: [rec('spec', { round: 1, layers: ['prd'] }), rec('spec', { round: 2, layers: ['prd'] })] }), 1],
  ['K4f', '異常・2 つの段にまたがる', 'cause が spec の周の P1 と test の周の P2', () => ({ todo: todo([R('prd', ['spec/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F1'])]), records: [rec('spec', { layers: ['prd'] }), rec('test', { layers: ['prd'] })] }), 1],
  ['K5', '異常', 'K1 を 1 つの並べ直しで、K3 を並べ直しの無い段（prd）で同時に崩す', () => ({ todo: todo([R('spec', ['test/findings-1-1-1-4-llm#F9'])]), records: [rec('prd', { round: 1 }), rec('prd', { round: 3 })] }), 2],
  ['K6', '境界', '前の run の記録の段が今の items に無い（playbook を選び直した）', () => ({ todo: todo([], { run: 2 }), records: [rec('analyze', { run: 1, layers: ['analysis'] })] }), 0],
]
for (const [id, kind, what, make, n] of PROBLEM_CASES) {
  test(`${id} 鍵の整合（${kind}・${what}）: boardProblems が ${n} 件`, () => {
    const b = make()
    const got = boardProblems(b.todo, b.records)
    assert.ok(Array.isArray(got) && got.every((p) => typeof p === 'string' && p.length > 0), '問題の文の配列')
    assert.equal(got.length, n, JSON.stringify(got))
  })
}

// 並べ直しの前の黒板と、reorderFor の期待。after があれば、返った値を書いた後の openFindings も照らす。
const REORDER_CASES = [
  ['RF1', '境界・周が無い', () => ({ todo: todo(), records: [] }), 'spec', { kind: 'none' }],
  ['RF1', '境界・RE5（全て 0 件）', () => ({ todo: todo(), records: [rec('spec', { hand: 2, method: 'machine' }), rec('spec', { hand: 2 }), rec('spec', { hand: 4, method: 'machine' }), rec('spec', { hand: 4 })] }), 'spec', { kind: 'none' }],
  ['RF2', '正常・段の中の回し直し', () => ({ todo: todo(), records: [rec('impl', { layers: ['design', 'impl'] })] }), 'impl', { kind: 'none' },
    { impl: ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2'] }],
  ['RF3', '正常', () => ({ todo: todo(), records: [rec('impl', { layers: ['test', 'design'] })] }), 'impl',
    { kind: 'reorder', from: 'test', cause: ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2'] }],
  ['RF4', '正常（並びは S1 が先）', () => ({ todo: todo(), records: [rec('test', { layers: ['spec', 'prd'] })] }), 'test',
    { kind: 'reorder', from: 'prd', cause: ['test/findings-1-1-1-4-llm#F1', 'test/findings-1-1-1-4-llm#F2'] }],
  ['RF5', '異常・行き先が無い（goal）', () => ({ todo: todo(), records: [rec('spec', { layers: ['goal', 'prd'] })] }), 'spec', { kind: 'unplaceable', layers: ['goal'] }],
  ['RF6', '異常・行き先が無い（analyze の無い create）', () => ({ todo: todo(), records: [rec('spec', { layers: ['analysis'] })] }), 'spec', { kind: 'unplaceable', layers: ['analysis'] }],
  ['RF7', '正常・下流の層', () => ({ todo: todo(), records: [rec('spec', { layers: ['prd', 'test'] })] }), 'spec',
    { kind: 'reorder', from: 'prd', cause: ['spec/findings-1-1-1-4-llm#F1', 'spec/findings-1-1-1-4-llm#F2'] },
    { prd: ['spec/findings-1-1-1-4-llm#F1'], spec: [], test: ['spec/findings-1-1-1-4-llm#F2'] }],
  ['RF8', '正常・3 層', () => ({ todo: todo(), records: [rec('impl', { layers: ['spec', 'design', 'impl'] })] }), 'impl',
    { kind: 'reorder', from: 'spec', cause: ['impl/findings-1-1-1-4-llm#F1', 'impl/findings-1-1-1-4-llm#F2', 'impl/findings-1-1-1-4-llm#F3'] },
    { spec: ['impl/findings-1-1-1-4-llm#F1'], test: [], impl: ['impl/findings-1-1-1-4-llm#F2', 'impl/findings-1-1-1-4-llm#F3'] }],
  ['RF9', '正常・前の周を見ない', () => ({ todo: todo(), records: [rec('spec', { round: 1, layers: ['prd'] }), rec('spec', { round: 2, layers: ['spec'] })] }), 'spec', { kind: 'none' }],
]
for (const [id, what, make, stage, want, after] of REORDER_CASES) {
  test(`${id} 並べ直しの原因（${what}）: reorderFor(${stage}) が ${want.kind}${after ? '、返った値を書いた後の openFindings が自分の層の段に開く' : ''}`, () => {
    const b = make()
    assert.deepEqual(reorderFor(b.todo, b.records, stage), want)
    if (!after) return
    const td = want.kind === 'reorder' ? { ...b.todo, reorders: [...b.todo.reorders, { from: want.from, cause: want.cause }] } : b.todo
    for (const [s, ks] of Object.entries(after)) assert.deepEqual(keys(openFindings(td, b.records, s)), ks, s)
  })
}
