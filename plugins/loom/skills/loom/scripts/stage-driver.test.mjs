// loom P2 の段の data と todo の機械検査（docs/design/loom-p2-stage-driver.md「data: 段と playbook」「todo の展開」）。
// 純関数 dataProblems(STAGES, PLAYBOOKS) と todoProblems(todo, playbook, goal, refs) を、設計の表から literal で書いた期待値で照らす。
// stageStep(snap) の振る舞いは snap の形を設計が決めていないので、tests/loom-playbook.test.mjs が CLI の expand・step で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { CRITERION_KINDS, LAYER_IDS, STAGE_IDS } from '../../ledger/scripts/api.mjs'
import { PLAYBOOKS, STAGES } from './playbook-data.mjs'
import { dataProblems, todoProblems } from './stage-driver.mjs'

const deepFrozen = (v) => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(deepFrozen))
const clone = (v) => JSON.parse(JSON.stringify(v))
const sorted = (a) => [...a].sort()

// STAGES が配列（{ id, ... }）でも段の id を鍵にした object でも、段の項を引き、同じ形で差し替えられるようにする。
const stageOf = (stages, id) => (Array.isArray(stages) ? stages.find((s) => s.id === id) : stages[id])
function withStage(stages, id, fn) {
  const c = clone(stages)
  if (Array.isArray(c)) return c.map((s) => (s.id === id ? fn(s) : s))
  return { ...c, [id]: fn(c[id]) }
}
function withoutStage(stages, id) {
  const c = clone(stages)
  if (Array.isArray(c)) return c.filter((s) => s.id !== id)
  delete c[id]
  return c
}
const playbook = (id) => PLAYBOOKS.find((p) => p.id === id)

// 問題の項が、どの条件（T1〜T3）に当たるか。項の形は設計が決めていないので、項の文字列の中の番号で読む。
const codesOf = (ps) => [...new Set(ps.flatMap((p) => JSON.stringify(p).match(/\bT[123]\b/g) || []))].sort()

// ---------------- data ----------------

test('D1 data（正常）: 実の STAGES・PLAYBOOKS で dataProblems は空', () => {
  assert.deepEqual(dataProblems(STAGES, PLAYBOOKS), [])
})

test('D2 data（正常）: STAGES・PLAYBOOKS は入れ子まで凍結', () => {
  assert.ok(deepFrozen(STAGES))
  assert.ok(deepFrozen(PLAYBOOKS))
})

test('D3 data（正常）: PLAYBOOKS は設計文書の表の 3 つ（create・fix・review）で、項は { id, stages, when }', () => {
  assert.deepEqual(PLAYBOOKS.map((p) => [p.id, [...p.stages]]), [
    ['create', ['prd', 'spec', 'test', 'impl']],
    ['fix', ['analyze', 'prd', 'spec', 'test', 'impl']],
    ['review', ['check']],
  ])
  for (const p of PLAYBOOKS) {
    assert.deepEqual(Object.keys(p).sort(), ['id', 'stages', 'when'])
    assert.equal(typeof p.when, 'string')
    assert.ok(p.when.length > 0)
  }
})

test('D4 data（正常）: test・impl の targets と requires は設計の表の値で、analyze・prd・spec・check は parts が null', () => {
  assert.deepEqual([...stageOf(STAGES, 'test').targets], ['spec'])
  assert.deepEqual([...stageOf(STAGES, 'impl').targets], ['spec', 'test'])
  for (const s of ['test', 'impl']) assert.deepEqual(sorted(stageOf(STAGES, s).requires), ['invariant', 'numeric', 'repro'])
  for (const s of ['analyze', 'prd', 'spec', 'check']) assert.equal(stageOf(STAGES, s).parts, null, s)
  for (const id of STAGE_IDS) assert.ok(stageOf(STAGES, id), `${id} を持つ`)
})

test('D5 data（正常）: test の段の parts は手の表の順（設計 → cases → LLM → 記録 → 生成 → before → ids → LLM → 記録）', () => {
  const parts = stageOf(STAGES, 'test').parts
  assert.deepEqual(parts.map((p) => [p.hand, p.part, p.skill]), [
    [1, 'design', 'test'],
    [2, 'machine', 'test'],
    [2, 'llm', 'audit'],
    [2, 'record', 'audit'],
    [3, 'generate', 'test'],
    [4, 'machine', 'verify'],
    [4, 'machine', 'test'],
    [4, 'llm', 'audit'],
    [4, 'record', 'audit'],
  ])
  assert.deepEqual(parts.filter((p) => p.part === 'machine').map((p) => p.check), ['cases', 'before', 'ids'])
  const llm = stageOf(STAGES, 'test').parts.filter((p) => p.part === 'llm')
  assert.deepEqual(llm.map((p) => sorted(p.layers)), [sorted(['test', 'spec', 'goal']), sorted(['test', 'spec', 'goal'])])
})

test('D6 data（正常）: impl の段の parts は手の表の順（設計 → units → LLM → 記録 → 生成 → full → LLM → 再現 → 記録）', () => {
  const parts = stageOf(STAGES, 'impl').parts
  assert.deepEqual(parts.map((p) => [p.hand, p.part, p.skill]), [
    [1, 'design', 'design'],
    [2, 'machine', 'design'],
    [2, 'llm', 'audit'],
    [2, 'record', 'audit'],
    [3, 'generate', 'implement'],
    [4, 'machine', 'verify'],
    [4, 'llm', 'audit'],
    [4, 'repro', 'verify'],
    [4, 'record', 'audit'],
  ])
  assert.deepEqual(parts.filter((p) => p.part === 'machine').map((p) => p.check), ['units', 'full'])
  const llm = parts.filter((p) => p.part === 'llm')
  assert.deepEqual(sorted(llm[0].layers), sorted(['design', 'spec', 'test', 'goal']))
  assert.deepEqual(sorted(llm[1].layers), sorted(['impl', 'spec', 'test', 'design', 'goal']))
})

// 1 つずつ崩した data。どれも dataProblems が空でない。
const BAD_DATA = [
  ['STAGES が段 analyze を持たない', () => [withoutStage(STAGES, 'analyze'), PLAYBOOKS]],
  ['targets に知らない層 code', () => [withStage(STAGES, 'test', (s) => ({ ...s, targets: ['code'] })), PLAYBOOKS]],
  ['LLM の layers に知らない層', () => [withStage(STAGES, 'test', (s) => ({ ...s, parts: s.parts.map((p) => (p.part === 'llm' ? { ...p, layers: ['要求'] } : p)) })), PLAYBOOKS]],
  ['requires に知らない基準の種類', () => [withStage(STAGES, 'impl', (s) => ({ ...s, requires: ['speed'] })), PLAYBOOKS]],
  ['check が書き手の登録に無い', () => [withStage(STAGES, 'test', (s) => ({ ...s, parts: s.parts.map((p) => (p.check === 'cases' ? { ...p, check: 'nosuch' } : p)) })), PLAYBOOKS]],
  ['手 2 で LLM が機械の前', () => [withStage(STAGES, 'test', (s) => {
    const h2 = s.parts.filter((p) => p.hand === 2)
    const llm = h2.find((p) => p.part === 'llm')
    const machine = h2.find((p) => p.part === 'machine')
    return { ...s, parts: s.parts.map((p) => (p === llm ? machine : p === machine ? llm : p)) }
  }), PLAYBOOKS]],
  ['手 4 で記録が再現の前', () => [withStage(STAGES, 'impl', (s) => {
    const rep = s.parts.find((p) => p.part === 'repro')
    const rec = s.parts.find((p) => p.hand === 4 && p.part === 'record')
    return { ...s, parts: s.parts.map((p) => (p === rep ? rec : p === rec ? rep : p)) }
  }), PLAYBOOKS]],
  ['playbook の段が STAGES に無い', () => [STAGES, [...clone(PLAYBOOKS), { id: 'extra', stages: ['prd', 'code'], when: '試す' }]]],
  ['playbook の段が STAGE_RANK の昇順でない', () => [STAGES, [...clone(PLAYBOOKS), { id: 'extra', stages: ['spec', 'prd'], when: '試す' }]]],
  ['playbook の id が重なる', () => [STAGES, [...clone(PLAYBOOKS), { id: 'create', stages: ['prd'], when: '試す' }]]],
]
if (Array.isArray(STAGES)) BAD_DATA.push(['段の id が重なる', () => [[...clone(STAGES), clone(stageOf(STAGES, 'test'))], PLAYBOOKS]])
for (const [what, make] of BAD_DATA) {
  test(`D7 data（異常・${what}）: dataProblems が空でない`, () => {
    const [s, p] = make()
    assert.ok(dataProblems(s, p).length > 0)
  })
}

test('D8 data（正常）: 語彙は ledger から読み、写さない（LAYER_IDS・CRITERION_KINDS の外の値を data が持たない）', () => {
  for (const id of STAGE_IDS) {
    const s = stageOf(STAGES, id)
    for (const l of s.targets || []) assert.ok(LAYER_IDS.includes(l), `${id} の targets ${l}`)
    for (const k of s.requires || []) assert.ok(Object.hasOwn(CRITERION_KINDS, k), `${id} の requires ${k}`)
  }
})

// ---------------- todo の機械検査 ----------------

const cites = [{ source: 'request', quote: '値を返す' }]
const CRIT = {
  none: { id: 'AC1', text: '値を返す', cites, kind: 'none' },
  repro: { id: 'AC2', text: '落ちない', cites, kind: 'repro', symptom: { text: '落ちる', cites } },
  invariant: { id: 'AC3', text: '変えない', cites, kind: 'invariant' },
  numeric: { id: 'AC4', text: '速い', cites, kind: 'numeric', fail: { op: '>=', value: 1, unit: 'ms', cites } },
}
const goalOf = (...kinds) => ({
  schema: 1, text: '目標', goal: [{ id: 'G1', text: '値を返す', cites }], criteria: kinds.map((k) => CRIT[k]), constraints: [], decisions: [],
  sources: { request: 'a'.repeat(64), decisions: null, spec: null }, version: 'gv1', unmet: [],
})
const SPEC_REF = [{ layer: 'spec', path: 'docs/spec.md', hash: '0123456789abcdef' }]
// stages の順に todo の項目を作る。skips は { 段: 理由 }。
const todoOf = (stages, skips = {}, pb = 'create') => ({
  schema: 1, playbook: pb, run: 1, reorders: [],
  items: stages.map((stage) => (Object.hasOwn(skips, stage) ? { stage, state: 'skipped', reason: skips[stage] } : { stage, state: 'pending' })),
})
const CREATE = ['prd', 'spec', 'test', 'impl']
const NO_DOCS = { prd: '既存の仕様', spec: '既存の仕様' }

test('T0 todo（正常）: create の 4 段を全て pending にした todo は、goal が none だけなら問題が無い', () => {
  assert.deepEqual(todoProblems(todoOf(CREATE), playbook('create'), goalOf('none'), []), [])
})

test('T0b todo（正常）: prd・spec を外し refs に spec があれば、問題が無い', () => {
  assert.deepEqual(todoProblems(todoOf(CREATE, NO_DOCS), playbook('create'), goalOf('none'), SPEC_REF), [])
})

const T1_CASES = [
  ['create の todo に impl が無い', todoOf(['prd', 'spec', 'test'])],
  ['段の順が playbook と違う', { ...todoOf(CREATE), items: [{ stage: 'prd', state: 'pending' }, { stage: 'test', state: 'pending' }, { stage: 'spec', state: 'pending' }, { stage: 'impl', state: 'pending' }] }],
  ['skipped が reason を持たない', { ...todoOf(CREATE), items: todoOf(CREATE).items.map((x) => (x.stage === 'prd' ? { stage: 'prd', state: 'skipped' } : x)) }],
  ['playbook に無い段がある', todoOf(['analyze', ...CREATE])],
]
for (const [what, todo] of T1_CASES) {
  test(`T1 todo（異常・${what}）: todoProblems が T1 を返す`, () => {
    assert.ok(codesOf(todoProblems(todo, playbook('create'), goalOf('none'), SPEC_REF)).includes('T1'))
  })
}

test('T2 todo（異常）: prd・spec を外し refs に spec が無ければ T2（test の照らす先 spec を作る段も refs も無い）', () => {
  assert.deepEqual(codesOf(todoProblems(todoOf(CREATE, NO_DOCS), playbook('create'), goalOf('none'), [])), ['T2'])
})

test('T2b todo（異常）: test を外して impl を外さないと、impl の照らす先 test を作る段が無く T2', () => {
  const ps = todoProblems(todoOf(CREATE, { ...NO_DOCS, test: '外す' }), playbook('create'), goalOf('none'), SPEC_REF)
  assert.deepEqual(codesOf(ps), ['T2'])
})

const T3_CASES = [
  ['repro の基準があるのに test を外す', 'repro', { test: '外す', impl: '外す' }],
  ['invariant の基準があるのに impl を外す', 'invariant', { impl: '外す' }],
  ['numeric の基準があるのに test・impl を外す', 'numeric', { test: '外す', impl: '外す' }],
]
for (const [what, kind, skips] of T3_CASES) {
  test(`T3 todo（異常・${what}）: todoProblems が T3 を返す`, () => {
    assert.ok(codesOf(todoProblems(todoOf(CREATE, { ...NO_DOCS, ...skips }), playbook('create'), goalOf('none', kind), SPEC_REF)).includes('T3'))
  })
}

test('T3b todo（正常・負例の対照）: goal の基準が none だけなら、test・impl を外した todo も T3 を通る', () => {
  assert.deepEqual(todoProblems(todoOf(CREATE, { ...NO_DOCS, test: '外す', impl: '外す' }), playbook('create'), goalOf('none'), SPEC_REF), [])
})

test('T4 todo（異常・全ての問題）: 外れた条件の全てを返す', () => {
  const ps = todoProblems(todoOf(CREATE, { ...NO_DOCS, test: '外す' }), playbook('create'), goalOf('repro'), [])
  assert.deepEqual(codesOf(ps), ['T2', 'T3'])
  const ps2 = todoProblems(todoOf(['prd', 'spec', 'test'], NO_DOCS), playbook('create'), goalOf('none'), [])
  assert.deepEqual(codesOf(ps2), ['T1', 'T2'])
})
