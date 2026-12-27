// flow の検査（旧 prd-spec の doc_check flow の移し先）・符号ごとの行き先・前提 2 の fixture のテスト（CLI の流れは tests/flow-cli.test.mjs）。
// 変異の表は、指摘 0 件の基準の flow を 1 か所だけ壊す。
import test from 'node:test'
import assert from 'node:assert/strict'

import { baseFlow, src } from './flow-fixture.mjs'
import { CAUSES, FIXERS, FLOW_TEXT, LINT_TEXT, MAX_CHECK_REWORK, checkFlow, elementDigests, invariantsOf, lintScope, reflectFindings, reflectionOf, rewrittenIds, routeOf, usableOf } from './flow-core.mjs'

const clone = (v) => JSON.parse(JSON.stringify(v))

const ctx = (flow, over = {}) => ({ flow, triageOpen: [], decisionIds: ['D-1'], inv: { live: new Set(), dead: new Set(), open: new Set() }, writesSpec: true, ...over })
const el = (f, id) => f.elements.find((e) => e.id === id)

test('基準の flow は指摘 0 件', () => {
  const r = checkFlow(ctx(baseFlow()))
  assert.deepEqual(r.codes, {})
  assert.equal(r.findings.length, 0)
})

// 引用の照合元（loom-p10-366 の設計 §1）。渡したときだけ checkFlow が { input } を照らす。
const INPUTS = ['依頼の第 1 文。']

// 符号 → [壊し方, 期待する行き先, 検査に足す引数]。指摘が連鎖するものは、狙った符号が含まれることだけを見る。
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
  FLOW_INPUT_QUOTE: [(f) => { el(f, 'S1').source = [{ input: '無い文' }] }, 'framer_only', { inputs: INPUTS }],
}

for (const [code, [mutate, route, over]] of Object.entries(MUTATIONS)) {
  test(`変異 ${code}: 1 か所壊すと出て、行き先は ${route}`, () => {
    const f = baseFlow()
    mutate(f)
    const r = checkFlow(ctx(f, over))
    assert.ok(code in r.codes, `${code} が出ない: ${JSON.stringify(r.codes)}`)
    assert.equal(routeOf(code), route)
  })
}

const REFLECT_CODE = 'FLOW_REFLECT_LEFT'

test('行き先の表と文面の表は互いに閉じている（どの符号にも行き先と文面がある）', () => {
  const fix = new Set(Object.keys(FIXERS))
  const text = new Set(Object.keys(FLOW_TEXT))
  assert.deepEqual([...fix].filter((c) => !text.has(c)), [])
  assert.deepEqual([...text].filter((c) => !fix.has(c)), [])
  assert.deepEqual(Object.keys(MUTATIONS).filter((c) => !fix.has(c)), [])
  assert.deepEqual([...fix].filter((c) => !(c in MUTATIONS) && c !== REFLECT_CODE), [], 'checkFlow の変異で出す符号は MUTATIONS に、reflectFindings の符号は別に固定する')
  assert.deepEqual(Object.keys(FIXERS).filter((c) => FIXERS[c] === 'framer_only').sort(), ['FLOW_CASE_NOSOURCE', 'FLOW_DESTRUCTIVE_UNCONSTRAINED', 'FLOW_INPUT_QUOTE', 'FLOW_NOSOURCE', 'FLOW_REFLECT_LEFT'])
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

// ---------------- S6b: 前提 2 を実際の裁定の形（SETTLE_RESOLUTIONS の RS-n）で流す ----------------
// 裁定の写しは flowFramer の書き換えだけで賄える。SETTLE_* と FLOW を同じ書き込みで変えることは要らない（settle の契約は flow が書かない）。

const rs = (id, about, o = {}) => ({ id, about, ruling: 'internal', value: 'v', why: 'w', cycle: 0, ...o })
const item = (id, state, o = {}) => ({ id, kind: 'resolution', state, ...o })

test('前提 2(a) RS: 閉じた未決の出典を { decision: RS-1 } に差し替えれば指摘 0。差し替える前は reflectionOf が left に数える', () => {
  const before = baseFlow()
  before.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(before, 'S1').source = [{ open: 'O-F1' }]
  const resolutions = [rs('RS-1', { open: 'O-F1' })]
  const items = [item('RS-1', 'verified')]
  const r = reflectionOf({ flow: before, resolutions, items })
  assert.deepEqual(r.left, [{ el: 'S1', open: 'O-F1', rulings: ['RS-1'] }])
  assert.equal(r.needed, true)
  const after = clone(before)
  after.open = []
  el(after, 'S1').source = [{ decision: 'RS-1' }]
  const u = usableOf({ resolutions, items })
  assert.deepEqual(checkFlow(ctx(after, { decisionIds: ['D-1', ...u.usable.map((x) => x.id)] })).codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['S1'])
  assert.equal(reflectionOf({ flow: after, resolutions, items }).needed, false, '写した後は反映の要らない状態に戻る')
})

test('前提 2(a) RS: 検証に通っていない裁定は出典に使えず（FLOW_SOURCE_UNKNOWN）、反映の対象にもならない', () => {
  const before = baseFlow()
  before.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(before, 'S1').source = [{ open: 'O-F1' }]
  const resolutions = [rs('RS-1', { open: 'O-F1' })]
  for (const state of ['ruled', 'failed']) {
    const items = [item('RS-1', state)]
    assert.equal(reflectionOf({ flow: before, resolutions, items }).left.length, 0, state)
    const u = usableOf({ resolutions, items })
    const after = clone(before)
    el(after, 'S1').source = [{ decision: 'RS-1' }]
    assert.ok('FLOW_SOURCE_UNKNOWN' in checkFlow(ctx(after, { decisionIds: ['D-1', ...u.usable.map((x) => x.id)] })).codes, state)
  }
})

test('前提 2(b) RS: 問いの回答で判断に値と case を足す → 指摘 0・rewritten は D1 だけ。回答は answers に載り、reflected に入れると外れる', () => {
  const before = baseFlow()
  const q = { ...rs('RS-2', { open: 'O-T2' }, { ruling: 'question', question: { header: 'h', text: 't', searched: '' }, options: [{ label: 'c', description: '', flow_effect: '', decision_text: '', flow_refs: [] }] }), answer: 'c' }
  const items = [item('RS-2', 'verified')]
  assert.deepEqual(reflectionOf({ flow: before, resolutions: [q], items }).answers.map((x) => [x.id, x.answer]), [['RS-2', 'c']])
  assert.equal(reflectionOf({ flow: before, resolutions: [q], items, reflected: ['RS-2'] }).answers.length, 0)
  const after = clone(before)
  const d = el(after, 'D1')
  d.inputs[0].values.push('c')
  d.branches.push({ value: 'c', next: 'O1' })
  d.cases.push({ when: [{ name: 'n', value: 'c' }], branch: 'c', source: [{ decision: 'RS-2' }] })
  assert.deepEqual(checkFlow(ctx(after, { decisionIds: ['D-1', 'RS-2'] })).codes, {})
  assert.deepEqual(rewrittenIds(before, after), ['D1'])
})

test('前提 2(c) RS: 検証に落ちた要素は、裁定（about.element）があれば verdicts、無ければ redo。落ちた版と今の版が違えば数えない', () => {
  const f = baseFlow()
  const now = elementDigests(f)
  const resolutions = [rs('RS-3', { element: 'I1' })]
  const items = [item('RS-3', 'verified'), { id: 'I1', kind: 'element', state: 'failed', digest: now.I1, reason: 'r' }, { id: 'S1', kind: 'element', state: 'failed', digest: now.S1, reason: 'q' }, { id: 'O1', kind: 'element', state: 'failed', digest: 'old' }]
  const r = reflectionOf({ flow: f, resolutions, items })
  assert.deepEqual(r.verdicts, [{ el: 'I1', rulings: ['RS-3'] }])
  assert.deepEqual(r.redo, [{ el: 'S1', reason: 'q' }])
})

test('前提 2(d) RS: 要素の追加・削除は flowFramer の書き換えで足りる。覆された決定を出典に持つ要素は stale に数える', () => {
  const before = baseFlow()
  el(before, 'S1').source = [{ decision: 'D-1' }]
  const resolutions = [rs('RS-4', { decision: 'D-1' }, { supersedes: ['D-1'] })]
  const items = [item('RS-4', 'verified')]
  const r = reflectionOf({ flow: before, resolutions, items })
  assert.deepEqual(r.stale.map((x) => [x.el, x.ref]).sort(), [['D1', 'D-1'], ['S1', 'D-1']])
  const after = clone(before)
  el(after, 'S1').source = [{ decision: 'RS-4' }]
  el(after, 'D1').cases[1].source = [{ decision: 'RS-4' }]
  const u = usableOf({ resolutions, items })
  assert.deepEqual(checkFlow(ctx(after, { decisionIds: ['RS-4'], superseded: u.superseded })).codes, {})
  assert.equal(reflectionOf({ flow: after, resolutions, items }).stale.length, 0)
})

test('usableOf: 覆す側が検証に通っていなければ覆さない。落ちた決定は dead に入る', () => {
  const resolutions = [rs('RS-1', { decision: 'D-1' }, { supersedes: ['D-1'] })]
  assert.equal(usableOf({ resolutions, items: [item('RS-1', 'ruled')] }).superseded.size, 0)
  const u = usableOf({ resolutions: [], items: [{ id: 'D-2', kind: 'decision', state: 'failed' }] })
  assert.deepEqual([...u.dead], ['D-2'])
})

test('lintScope: 検証に通った版と今の版が同じ要素だけ外す。書き換えた要素・落ちた要素・記録の無い要素は範囲に残る', () => {
  const f = baseFlow()
  const now = elementDigests(f)
  assert.deepEqual([...lintScope(f, [])].sort(), ['D1', 'I1', 'O1', 'S1'])
  const items = [
    { id: 'I1', kind: 'element', state: 'verified', digest: now.I1 },
    { id: 'D1', kind: 'element', state: 'verified', digest: 'old' },
    { id: 'S1', kind: 'element', state: 'failed', digest: now.S1 },
  ]
  assert.deepEqual([...lintScope(f, items)].sort(), ['D1', 'O1', 'S1'])
})

test('lint は範囲の外の要素を見ない（検証に通った要素の通知は出さない）', () => {
  const f = baseFlow()
  el(f, 'S1').effect = 'reversible'
  assert.ok('LINT_OBTAIN_UNGROUNDED' in checkFlow(ctx(f, { lint: true })).lintCodes)
  const now = elementDigests(f)
  const scope = lintScope(f, [{ id: 'S1', kind: 'element', state: 'verified', digest: now.S1 }])
  assert.deepEqual(checkFlow(ctx(f, { lint: true, scope })).lintCodes, {})
  assert.deepEqual(checkFlow(ctx(f, { lint: true, scope: lintScope(f, []) })).lintCodes, { LINT_OBTAIN_UNGROUNDED: ['S1'] })
})

test('reflectFindings: 写っていない行を FLOW_REFLECT_LEFT の指摘にする（framer_only）。写した版は 0 件', () => {
  const before = baseFlow()
  before.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(before, 'S1').source = [{ open: 'O-F1' }]
  const resolutions = [rs('RS-1', { open: 'O-F1' }), rs('RS-4', { decision: 'D-1' }, { supersedes: ['D-1'] })]
  const items = [item('RS-1', 'verified'), item('RS-4', 'verified')]
  const r = reflectFindings(reflectionOf({ flow: before, resolutions, items }))
  assert.deepEqual(r.codes, { FLOW_REFLECT_LEFT: ['S1', 'D1'] })
  assert.ok(r.list.every((x) => x.code === 'FLOW_REFLECT_LEFT' && x.fix))
  assert.equal(routeOf('FLOW_REFLECT_LEFT'), 'framer_only')
  const after = clone(before)
  after.open = []
  el(after, 'S1').source = [{ decision: 'RS-1' }]
  el(after, 'D1').cases[1].source = [{ decision: 'RS-4' }]
  assert.equal(reflectFindings(reflectionOf({ flow: after, resolutions, items })).list.length, 0)
})

test('usableOf: 回答待ちの問い・保持規則は検証に通っても使えない（出典にならず、未決を閉じず、覆さない）。回答が付けば使える', () => {
  const hold = { id: 'RS-3', about: { open: 'O-F1' }, ruling: 'hold', cycle: 0, hold: { rule: 'r', issue_draft: '', item_ids: [] }, supersedes: ['D-1'] }
  const waiting = rs('RS-2', { open: 'O-F1' }, { ruling: 'question', supersedes: ['D-1'] })
  const items = [item('RS-2', 'verified'), item('RS-3', 'verified')]
  const u = usableOf({ resolutions: [waiting, hold], items })
  assert.deepEqual([u.usable.length, u.superseded.size], [0, 0])
  const before = baseFlow()
  before.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(before, 'S1').source = [{ open: 'O-F1' }]
  assert.equal(reflectionOf({ flow: before, resolutions: [waiting, hold], items }).needed, false)
  const after = clone(before)
  el(after, 'S1').source = [{ decision: 'RS-2' }]
  assert.ok('FLOW_SOURCE_UNKNOWN' in checkFlow(ctx(after, { decisionIds: ['D-1', ...u.usable.map((x) => x.id)] })).codes)
  const answered = usableOf({ resolutions: [{ ...waiting, answer: 'c' }], items })
  assert.deepEqual(answered.usable.map((x) => x.id), ['RS-2'])
})

// ---------------- 引用の照合（loom-p10-366 の設計 §1） ----------------

const WRONG = [{ input: '無い文' }]
const mayFail = (f, onFail) => { el(f, 'I1').obtain = 'may_fail'; if (onFail) el(f, 'I1').on_fail = onFail }
for (const [what, edit, want] of [
  ['source', (f) => { el(f, 'S1').source = WRONG }, ['S1']],
  ['obtain_source', (f) => { el(f, 'S1').obtain_source = WRONG }, ['S1']],
  ['on_fail.source', (f) => mayFail(f, { as: 'a', source: WRONG }), ['I1']],
  ['cases の source', (f) => { el(f, 'D1').cases[0].source = WRONG }, ['D1']],
  ['正しい引用と誤った引用が並ぶ source', (f) => { el(f, 'S1').source = [...src, ...WRONG] }, ['S1']],
  ['全ての引用が正しい', () => {}, []],
  ['正しい引用の obtain_source', (f) => { el(f, 'S1').obtain_source = src }, []],
  ['空白の違う引用', (f) => { el(f, 'S1').source = [{ input: '依頼の　第1文' }] }, []],
  ['決定だけの出典', (f) => { el(f, 'S1').source = [{ decision: 'D-1' }] }, []],
  ['未決だけの出典', (f) => { el(f, 'S1').source = [{ open: 'O-T1' }] }, []],
  // on_fail の引用が見つからないときの直し先: 直後の判断の unknown と、{ open } を出典にした case で失敗を受ける。
  ['失敗を直後の判断の unknown と { open } の case で受ける', (f) => {
    mayFail(f)
    const d = el(f, 'D1')
    d.inputs[0] = { ...d.inputs[0], values: ['a', 'b', '不明'], unknown: '不明' }
    d.cases.push({ when: [{ name: 'n', value: '不明' }], branch: 'b', source: [{ open: 'O-T1' }] })
  }, []],
]) {
  test(`引用の照合（${what}）: 指摘 ${want.length} 件`, () => {
    const f = clone(baseFlow())
    edit(f)
    const over = { triageOpen: ['O-T1'] }
    assert.deepEqual(checkFlow(ctx(f, over)).codes, {}, '照合元を渡さなければ、どれも出ない')
    const r = checkFlow(ctx(f, { ...over, inputs: INPUTS }))
    assert.deepEqual(r.codes, want.length ? { FLOW_INPUT_QUOTE: want } : {})
    assert.equal(r.findings.length, want.length)
    if (want.length) assert.match(JSON.stringify(r.findings), /無い文/)
  })
}

// 引用の照合は種類が 1 つの出典だけを見るので、2 つ持つ出典はどの欄でも形の検査で落ちなければ、捏造した引用がすり抜ける。
const TWO_KINDS = { input: '無い文', decision: 'D-1' }
for (const [what, edit, want] of [
  ['source が 2 種類', (f) => { el(f, 'S1').source = TWO_KINDS }, { FLOW_SOURCE_SHAPE: ['S1'] }],
  ['obtain_source が 2 種類', (f) => { el(f, 'S1').obtain_source = TWO_KINDS }, { FLOW_SOURCE_SHAPE: ['S1.obtain_source'] }],
  ['obtain_source の並びの 1 つが 2 種類', (f) => { el(f, 'S1').obtain_source = [...src, TWO_KINDS] }, { FLOW_SOURCE_SHAPE: ['S1.obtain_source'] }],
  ['obtain_source が空の並び', (f) => { el(f, 'S1').obtain_source = [] }, { FLOW_SOURCE_SHAPE: ['S1.obtain_source'] }],
  ['obtain_source の決定が無い', (f) => { el(f, 'S1').obtain_source = { decision: 'D-9' } }, { FLOW_SOURCE_UNKNOWN: ['S1.obtain_source'] }],
  ['on_fail.source が 2 種類', (f) => mayFail(f, { as: 'a', source: TWO_KINDS }), { FLOW_SOURCE_SHAPE: ['I1.on_fail'] }],
  ['cases の source が 2 種類', (f) => { el(f, 'D1').cases[0].source = TWO_KINDS }, { FLOW_CASE_NOSOURCE: ['D1'] }],
  ['obtain_source が正しい決定', (f) => { el(f, 'S1').obtain_source = { decision: 'D-1' } }, {}],
  ['obtain_source が無い', (f) => { delete el(f, 'S1').obtain_source }, {}],
]) {
  test(`出典の形と参照（${what}）: ${Object.keys(want)[0] ?? '指摘なし'}`, () => {
    const f = clone(baseFlow())
    edit(f)
    assert.deepEqual(checkFlow(ctx(f, { inputs: INPUTS })).codes, want)
  })
}

// ---------------- 回答を持つ裁定の反映（loom-p10-366 の設計 §3） ----------------

for (const [what, r, state, want] of [
  ['answer を持つ合格した answered_by', rs('RS-1', { open: 'O-T1' }, { ruling: 'answered_by', value: '30 日', why: undefined, answer: '30 日。ただし管理職は 60 日' }), 'verified', { value: '30 日', answer: '30 日。ただし管理職は 60 日' }],
  ['answer を持つ合格した internal', rs('RS-1', { open: 'O-T1' }, { value: '既定', answer: '既定のまま' }), 'verified', { value: '既定', answer: '既定のまま' }],
  ['answer の無い answered_by', rs('RS-1', { open: 'O-T1' }, { ruling: 'answered_by' }), 'verified', null],
  ['検証に落ちた裁定', rs('RS-1', { open: 'O-T1' }, { ruling: 'answered_by', answer: 'x' }), 'failed', null],
  ['保持規則', { id: 'RS-1', about: { open: 'O-T1' }, ruling: 'hold', cycle: 0, hold: { rule: '保留', issue_draft: '', item_ids: ['I1'] } }, 'verified', null],
]) {
  test(`reflectionOf の answers（${what}）: ${want ? '1 行（value と answer を持ち、無い問い・候補は欄ごと省く）' : '0 行'}`, () => {
    const { answers, needed } = reflectionOf({ flow: baseFlow(), resolutions: [r], items: [item('RS-1', state)] })
    assert.deepEqual(answers, want ? [{ id: 'RS-1', about: { open: 'O-T1' }, ...want }] : [])
    assert.equal(needed, Boolean(want))
  })
}
