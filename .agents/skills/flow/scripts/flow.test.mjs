// flow の検査（旧 prd-spec の doc_check flow の移し先）・符号ごとの行き先・前提 2 の fixture のテスト（CLI の流れは tests/flow-cli.test.mjs）。
// 旧の写しは凍結（S12 まで）なので旧との照合は置かない。変異の表は、指摘 0 件の基準の flow を 1 か所だけ壊す。
import test from 'node:test'
import assert from 'node:assert/strict'

import { baseFlow, src } from './flow-fixture.mjs'
import { CAUSES, FIXERS, FLOW_TEXT, LINT_TEXT, MAX_CHECK_REWORK, checkFlow, elementDigests, invariantsOf, rewrittenIds, routeOf } from './flow-core.mjs'

const clone = (v) => JSON.parse(JSON.stringify(v))

const ctx = (flow, over = {}) => ({ flow, triageOpen: [], decisionIds: ['D-1'], inv: { live: new Set(), dead: new Set(), open: new Set() }, writesSpec: true, ...over })
const el = (f, id) => f.elements.find((e) => e.id === id)

test('基準の flow は指摘 0 件', () => {
  const r = checkFlow(ctx(baseFlow()))
  assert.deepEqual(r.codes, {})
  assert.equal(r.findings.length, 0)
})

// 符号 → [壊し方, 期待する行き先]。指摘が連鎖するものは、狙った符号が含まれることだけを見る。
const MUTATIONS = {
  FLOW_SHAPE: [(f) => { f.closure = '' }, 'either'],
  FLOW_BRANCH_OPEN: [(f) => { delete el(f, 'D1').branches[1].next }, 'either'],
  FLOW_DANGLING: [(f) => { el(f, 'S1').next = ['ZZ'] }, 'either'],
  FLOW_UNREACHABLE: [(f) => { f.elements.push({ id: 'S2', type: 'step', kind: '処理', label: '孤立', next: ['O1'], source: src, effect: 'read', obtain: 'always' }) }, 'either'],
  FLOW_DEADEND: [(f) => { delete el(f, 'S1').next }, 'either'],
  FLOW_NOSOURCE: [(f) => { delete el(f, 'S1').source }, 'framer_only'],
  FLOW_SOURCE_SHAPE: [(f) => { el(f, 'S1').source = [{ input: 'x', decision: 'D-1' }] }, 'either'],
  FLOW_SOURCE_UNKNOWN: [(f) => { el(f, 'S1').source = [{ decision: 'D-9' }] }, 'either'],
  FLOW_CONSTRAINT_UNKNOWN: [(f) => { el(f, 'S1').constraints = ['D-9'] }, 'either'],
  FLOW_EFFECT_MISSING: [(f) => { delete el(f, 'S1').effect }, 'either'],
  FLOW_DESTRUCTIVE_UNCONSTRAINED: [(f) => { el(f, 'S1').effect = 'destructive' }, 'framer_only'],
  FLOW_HISTORY: [(f) => { el(f, 'S1').label = '段 3 の反映で足した読み' }, 'either'],
  FLOW_CASE_NOSOURCE: [(f) => { delete el(f, 'D1').cases[0].source }, 'framer_only'],
  FLOW_NO_TABLE: [(f) => { delete el(f, 'D1').cases }, 'either'],
  FLOW_INPUT_FROM: [(f) => { el(f, 'D1').inputs[0].from = 'ZZ' }, 'either'],
  FLOW_FAIL_UNHANDLED: [(f) => { el(f, 'I1').obtain = 'may_fail' }, 'either'],
  FLOW_ON_FAIL_AS: [(f) => { el(f, 'I1').obtain = 'may_fail'; el(f, 'I1').on_fail = { source: src } }, 'either'],
  FLOW_INPUT_ON_FAIL: [(f) => { el(f, 'I1').obtain = 'may_fail'; el(f, 'I1').on_fail = { as: 'zz', source: src } }, 'either'],
  FLOW_OBTAIN_MISSING: [(f) => { delete el(f, 'I1').obtain }, 'either'],
  FLOW_INPUT_UNKNOWN: [(f) => { el(f, 'I1').obtain = 'may_fail'; el(f, 'D1').inputs[0].unknown = 'zz' }, 'either'],
  FLOW_UNKNOWN_CASE: [(f) => {
    el(f, 'I1').obtain = 'may_fail'
    el(f, 'D1').inputs[0].unknown = 'b'
    el(f, 'D1').cases = [el(f, 'D1').cases[0], { when: [], else: true, branch: 'b', source: src }]
  }, 'either'],
  FLOW_CASE_BRANCH: [(f) => { el(f, 'D1').cases[0].branch = 'zz' }, 'either'],
  FLOW_BRANCH_UNUSED: [(f) => { el(f, 'D1').cases[1].branch = 'a' }, 'either'],
  FLOW_DT_GAP: [(f) => { el(f, 'D1').cases.pop() }, 'either'],
  FLOW_DT_OVERLAP: [(f) => { el(f, 'D1').cases.push({ when: [{ name: 'n', value: 'a' }], branch: 'b', source: src }) }, 'either'],
  FLOW_DT_VALUE: [(f) => { el(f, 'D1').cases[0].when[0].value = 'q' }, 'either'],
  FLOW_DT_SIZE: [(f) => {
    const d = el(f, 'D1')
    d.inputs = ['p', 'q', 'r', 's', 't'].map((name) => ({ name, values: ['1', '2', '3', '4', '5', '6'], from: 'I1' }))
    d.cases = [{ when: [], else: true, branch: 'a', source: src }, { when: [], else: true, branch: 'b', source: src }]
  }, 'either'],
  FLOW_SAME_NEXT: [(f) => { el(f, 'D1').branches[1].next = 'S1' }, 'either'],
}

for (const [code, [mutate, route]] of Object.entries(MUTATIONS)) {
  test(`変異 ${code}: 1 か所壊すと出て、行き先は ${route}`, () => {
    const f = baseFlow()
    mutate(f)
    const r = checkFlow(ctx(f))
    assert.ok(code in r.codes, `${code} が出ない: ${JSON.stringify(r.codes)}`)
    assert.equal(routeOf(code), route)
  })
}

test('行き先の表と文面の表は互いに閉じている（どの符号にも行き先と文面がある）', () => {
  const fix = new Set(Object.keys(FIXERS))
  const text = new Set(Object.keys(FLOW_TEXT))
  assert.deepEqual([...fix].filter((c) => !text.has(c)), [])
  assert.deepEqual([...text].filter((c) => !fix.has(c)), [])
  assert.deepEqual(Object.keys(MUTATIONS).filter((c) => !fix.has(c)), [])
  assert.deepEqual([...fix].filter((c) => !(c in MUTATIONS)), [])
  assert.deepEqual(Object.keys(FIXERS).filter((c) => FIXERS[c] === 'framer_only').sort(), ['FLOW_CASE_NOSOURCE', 'FLOW_DESTRUCTIVE_UNCONSTRAINED', 'FLOW_NOSOURCE'])
  for (const c of Object.keys(FLOW_TEXT)) {
    const t = FLOW_TEXT[c]('x', 'y', 'z', 'w')
    assert.ok(t.id && t.issue && t.fix, c)
    assert.doesNotMatch(`${t.issue}${t.fix}`, /agent-contracts|ledgerOf|flow-framer\.md|doc_check|resolver/, `${c} に旧の置き場の名前が残る`)
  }
})

test('routeOf: 表に無い符号は unknown（直った扱いにしない）', () => {
  assert.equal(routeOf('FLOW_NEW_CODE'), 'unknown')
  assert.equal(routeOf('FLOW_NOSOURCE'), 'framer_only')
  assert.equal(routeOf('FLOW_DANGLING'), 'either')
})

test('要求文書だけのラン（writesSpec 偽）では、may_fail の失敗の扱いの欠けを指摘しない', () => {
  const f = baseFlow()
  el(f, 'I1').obtain = 'may_fail'
  assert.ok('FLOW_FAIL_UNHANDLED' in checkFlow(ctx(f)).codes)
  assert.ok(!('FLOW_FAIL_UNHANDLED' in checkFlow(ctx(f, { writesSpec: false })).codes))
})

test('型ごとの持てない欄は FLOW_SHAPE（旧の put の拒否の受け皿）', () => {
  const cases = [
    (f) => { el(f, 'D1').next = ['S1'] },
    (f) => { el(f, 'S1').on_fail = { as: 'a', source: src } },
    (f) => { el(f, 'I1').obtain = 'may_fail'; el(f, 'I1').obtain_source = src; el(f, 'I1').on_fail = { as: 'a', source: src } },
    (f) => { el(f, 'O1').effect = 'read' },
    (f) => { el(f, 'I1').effect = 'read' },
  ]
  for (const m of cases) {
    const f = baseFlow()
    m(f)
    assert.ok('FLOW_SHAPE' in checkFlow(ctx(f)).codes, JSON.stringify(f.elements.map((e) => e.id)))
  }
})

test('flow の open の ID は出典に使える。実在しない O- は FLOW_SOURCE_UNKNOWN', () => {
  const f = baseFlow()
  f.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(f, 'S1').source = [{ open: 'O-F1' }]
  assert.deepEqual(checkFlow(ctx(f)).codes, {})
  el(f, 'S1').source = [{ open: 'O-F9' }]
  assert.ok('FLOW_SOURCE_UNKNOWN' in checkFlow(ctx(f)).codes)
})

test('triage の open（O-T）も出典と constraints に使える。invariant の O- は破壊的な工程を縛る', () => {
  const f = baseFlow()
  el(f, 'S1').effect = 'destructive'
  el(f, 'S1').source = [{ open: 'O-T1' }]
  const inv = { live: new Set(), dead: new Set(), open: new Set(['O-T2']) }
  assert.ok('FLOW_DESTRUCTIVE_UNCONSTRAINED' in checkFlow(ctx(f, { triageOpen: ['O-T1', 'O-T2'], inv })).codes)
  el(f, 'S1').constraints = ['O-T2']
  assert.deepEqual(checkFlow(ctx(f, { triageOpen: ['O-T1', 'O-T2'], inv })).codes, {})
})

test('invariantsOf: 覆された・検証に落ちた不変条件は dead', () => {
  const decisions = [{ id: 'D-1', kind: 'invariant' }, { id: 'D-2', kind: 'invariant' }, { id: 'D-3' }]
  const resolutions = [{ id: 'R-1', kind: 'invariant', supersedes: 'D-2' }]
  const inv = invariantsOf({ decisions, resolutions, open: [{ id: 'O-T1', kind: 'invariant' }, { id: 'O-T2' }], failed: ['R-1'] })
  assert.deepEqual([...inv.live], ['D-1'])
  assert.deepEqual([...inv.dead].sort(), ['D-2', 'R-1'])
  assert.deepEqual([...inv.open], ['O-T1'])
})

// ---------------- lint ----------------

test('lint: 実効のある step の always に根拠が無いと通知（scope の外は見ない）。検査の指摘とは別', () => {
  const f = baseFlow()
  el(f, 'S1').effect = 'reversible'
  const r = checkFlow(ctx(f, { lint: true, scope: new Set(['S1']) }))
  assert.deepEqual(r.codes, {})
  assert.deepEqual(r.lintCodes, { LINT_OBTAIN_UNGROUNDED: ['S1'] })
  assert.deepEqual(checkFlow(ctx(f, { lint: true, scope: new Set() })).lintCodes, {})
  el(f, 'S1').obtain_source = [{ decision: 'D-9' }]
  assert.deepEqual(checkFlow(ctx(f, { lint: true, scope: new Set(['S1']) })).lintCodes, { LINT_GROUNDS_UNKNOWN: ['S1.obtain_source'] })
  el(f, 'S1').obtain_source = [{ open: 'O-T1' }]
  assert.deepEqual(checkFlow(ctx(f, { lint: true, scope: new Set(['S1']) })).lintCodes, { LINT_GROUNDS_SHAPE: ['S1.obtain_source'] })
  for (const c of Object.keys(LINT_TEXT)) assert.ok(LINT_TEXT[c]('x', 'y').issue, c)
})

// ---------------- 前提 2: resolver の書き込みの類型を flowFramer の全体の書き直しで賄えるか ----------------

test('前提 2(a): 出典を { open } から { decision } へ差し替える → 指摘 0・rewritten は触った要素だけ', () => {
  const before = baseFlow()
  before.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(before, 'S1').source = [{ open: 'O-F1' }]
  const after = clone(before)
  after.open = []
  el(after, 'S1').source = [{ decision: 'R-1' }]
  const r = checkFlow(ctx(after, { decisionIds: ['D-1', 'R-1'] }))
  assert.deepEqual(r.codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['S1'])
})

test('前提 2(b): 判断の値と case を足す（inputs・cases・branches の更新）→ 指摘 0・rewritten は D1 だけ', () => {
  const before = baseFlow()
  const after = clone(before)
  const d = el(after, 'D1')
  d.inputs[0].values.push('c')
  d.branches.push({ value: 'c', next: 'O1' })
  d.cases.push({ when: [{ name: 'n', value: 'c' }], branch: 'c', source: [{ decision: 'R-2' }] })
  const r = checkFlow(ctx(after, { decisionIds: ['D-1', 'R-2'] }))
  assert.deepEqual(r.codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['D1'])
})

test('前提 2(c): may_fail に変える → obtain_source を消せば通る（null は受けない。欄が無いのが消した状態）', () => {
  const before = baseFlow()
  el(before, 'I1').obtain_source = src
  assert.deepEqual(checkFlow(ctx(before)).codes, {})
  const keep = clone(before)
  el(keep, 'I1').obtain = 'may_fail'
  el(keep, 'I1').on_fail = { as: 'a', source: src }
  assert.ok('FLOW_SHAPE' in checkFlow(ctx(keep)).codes, 'always 以外に obtain_source が残る版は閉じない')
  const after = clone(keep)
  delete el(after, 'I1').obtain_source
  assert.deepEqual(checkFlow(ctx(after)).codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['I1'])
})

test('前提 2(d): 要素の追加・削除 → rewritten は追加した要素と next を書き換えた要素。削除した要素は含めない', () => {
  const before = baseFlow()
  const after = clone(before)
  after.elements.splice(after.elements.findIndex((e) => e.id === 'S1'), 1)
  el(after, 'D1').branches[0].next = 'O1'
  el(after, 'D1').branches[0].value = 'a'
  el(after, 'D1').branches[1].next = 'S9'
  after.elements.push({ id: 'S9', type: 'step', kind: '処理', label: '新しい読み', next: ['O1'], source: src, effect: 'read', obtain: 'always' })
  assert.deepEqual(checkFlow(ctx(after)).codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['D1', 'S9'])
})

test('elementDigests: 欄の並び順に依らず、中身が同じなら同じ', () => {
  const a = elementDigests(baseFlow())
  const f = baseFlow()
  f.elements[0] = Object.fromEntries(Object.entries(f.elements[0]).reverse())
  assert.deepEqual(elementDigests(f), a)
})
