// settle の停止規則・項目の状態・取り込みの純関数のテスト（CLI の流れは tests/settle-cli.test.mjs）。停止規則の fixture は、設計文書「停止規則」の表と、
// モデル（tests/formal/prd-spec-split/Design.tla）の変異（hold_fail_continue・conv_fail_continue・no_settle_limit・ask_at_cap・undecided_pass）に対応する。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as core from './settle-core.mjs'
import {
  CAUSES, SETTLE_VERDICTS, intentKeyOf, afterRound, applyAnswer, failStop, fail, holdAllowed, intentIdOf, itemKey, listProblems, newItem, ordersOf, pass, resolutionProblems, stillFailed,
} from './settle-core.mjs'

const res = (id, form = 'value') => newItem('resolution', id, { form })
const st = (o = {}) => ({ rounds: 1, limit: 2, gates: 0, ...o })
const rule = (id, ruling = 'internal', extra = {}) => ({ id, about: { open: 'O-T1' }, ruling, ...extra })

test('verdict の閉集合は 6 つで、not_reproduced は無い（静的な検査 evidence_not_found に移した）', () => {
  assert.deepEqual([...SETTLE_VERDICTS].sort(), ['conflict', 'decidable', 'insufficient_grounds', 'mapping', 'pass', 'value_as_method'])
})

test('再開の可否は閉じた表に持つ。周の上限だけが再開できず、hold・変換の停止は answer で再開できる（RulingAnswer）', () => {
  assert.deepEqual(Object.entries(CAUSES).filter(([, v]) => !v.resumable).map(([k]) => k), ['cycle_limit'])
})

test('hold: 1 回落ちたら書き直し、連続 2 回で停止（変異 hold_fail_continue は 2 回目で止めない版）', () => {
  const once = [fail(res('RS-1', 'hold'), 'value_as_method')]
  assert.equal(failStop(once, ['resolution:RS-1']), null)
  assert.equal(ordersOf(once)[0].order, 'rehold')
  const twice = [fail(fail(res('RS-1', 'hold'), 'x'), 'x')]
  assert.equal(failStop(twice, ['resolution:RS-1']).cause, 'hold_failed')
})

test('問い: 2 回落ちたら変換を指定する。変換した裁定は 1 回落ちたら停止（B 案。変異 conv_fail_continue）', () => {
  const q2 = [fail(fail(res('RS-1', 'question'), 'x'), 'x')]
  assert.equal(ordersOf(q2)[0].order, 'convert')
  assert.equal(failStop(q2, ['resolution:RS-1']), null)
  const conv = [fail({ ...res('RS-1'), form: 'conv' }, 'x', 'conv')]
  assert.equal(failStop(conv, ['resolution:RS-1']).cause, 'converted_failed')
})

test('hold を書いてよいのは書き直しか変換を指定された項目だけ', () => {
  const orders = ordersOf([fail(res('RS-1', 'hold'), 'x'), fail(res('RS-2', 'question'), 'x')])
  assert.equal(holdAllowed(orders, 'RS-1'), true)
  assert.equal(holdAllowed(orders, 'RS-2'), false)
  assert.equal(holdAllowed(orders, 'RS-9'), false)
})

test('周の遷移: 落ちた項目が残れば次の周、上限なら cycle_limit（変異 no_settle_limit）', () => {
  const items = [fail(res('RS-1'), 'x')]
  assert.equal(afterRound(st(), items, [rule('RS-1')], []).phase, 'rule')
  assert.equal(afterRound(st({ rounds: 1 }), items, [rule('RS-1')], []).rounds, 2)
  assert.equal(afterRound(st({ rounds: 2 }), items, [rule('RS-1')], []).stopped.cause, 'cycle_limit')
})

test('問いの質問は最後の周では出さない（変異 ask_at_cap）。出すなら gates を数える', () => {
  const items = [pass(res('RS-1', 'question'))]
  const q = rule('RS-1', 'question', { question: { header: 'h', text: 't', searched: '' }, options: [] })
  assert.equal(afterRound(st({ rounds: 2 }), items, [q], []).stopped.cause, 'cycle_limit')
  const ok = afterRound(st({ rounds: 1 }), items, [q], [])
  assert.equal(ok.stopped.cause, 'question')
  assert.equal(ok.gates, 1)
})

test('覆された項目は再び裁定を求めない（検証を通った裁定の supersedes）', () => {
  const items = [fail(newItem('decision', 'D-9'), 'x'), pass(res('RS-1'))]
  assert.equal(stillFailed(items, [rule('RS-1', 'internal', { supersedes: ['D-9'] })]).length, 0)
  assert.equal(stillFailed(items, [rule('RS-1')]).length, 1)
})

test('取り込み: undecided・判定の欠け・答え無し・確認の不一致は不合格に数える（変異 undecided_pass）', () => {
  const items = ['RS-1', 'RS-2', 'RS-3', 'RS-4'].map((id) => ({ ...res(id), digest: `d-${id}` }))
  const keys = items.map(itemKey)
  const answer = {
    judgments: [
      { intent_id: intentIdOf(items[0]), key: intentKeyOf(items[0]), verdict: 'pass', confirm: null },
      { intent_id: intentIdOf(items[3]), key: 'old', verdict: 'pass', confirm: null },
      { intent_id: intentIdOf(items[2]), key: intentKeyOf(items[2]), verdict: 'pass', confirm: { verdict: 'disagree' } },
    ],
    undecided: [{ intent_id: intentIdOf(items[1]), reason: 'x' }],
  }
  const r = applyAnswer(items, keys, answer)
  assert.deepEqual(r.items.map((x) => x.state), ['verified', 'failed', 'failed', 'failed'])
  assert.deepEqual(r.items.map((x) => x.reason), ['', 'undecided', 'unconfirmed', 'stale_answer'])
  assert.ok(applyAnswer(items, keys, null).items.every((x) => x.reason === 'no_answer'))
})

test('裁定の形: ruling ごとに持つ欄と持てない欄、論点は 1 つ、同じ論点に 2 つの裁定は無い', () => {
  assert.deepEqual(resolutionProblems(rule('RS-1', 'internal', { value: 'v', why: 'w' })), [])
  assert.ok(resolutionProblems(rule('RS-1', 'internal', { value: 'v', why: 'w', answer: 'a' })).some((x) => x.includes('answer')))
  assert.ok(resolutionProblems(rule('RS-1', 'measured', { value: 'v', why: 'w' })).some((x) => x.includes('evidence')))
  assert.ok(resolutionProblems({ ...rule('RS-1', 'internal', { value: 'v', why: 'w' }), about: { open: 'O-T1', element: 'I1' } }).some((x) => x.includes('about')))
  const p = listProblems([rule('RS-1', 'internal', { value: 'v', why: 'w' }), rule('RS-2', 'internal', { value: 'v', why: 'w' })], { known: new Set(), orderedIds: new Set(), topics: [] })
  assert.ok(p.some((x) => x.includes('同じ論点')))
})

// ---------------- 矛盾しうる組（loom-p10-366 の設計 §2） ----------------

const dec = (id, targets) => ({ id, topic: 't', value: `${id} の値`, why: 'w', source: 'input', quote: 'q', ...(targets ? { targets } : {}) })
const group = (ids, targets) => ({ id: ids.join('+'), members: ids, targets })
for (const [what, decisions, want] of [
  ['同じ target の 2 件', [dec('D-1', ['承認']), dec('D-2', ['承認'])], [group(['D-1', 'D-2'], ['承認'])]],
  ['違う target', [dec('D-1', ['承認']), dec('D-2', ['通知'])], []],
  ['同じ target の 3 件は 1 組', [dec('D-1', ['承認']), dec('D-2', ['承認']), dec('D-3', ['承認'])], [group(['D-1', 'D-2', 'D-3'], ['承認'])]],
  ['メンバの同じ 2 つの target は 1 組にまとめる', [dec('D-1', ['承認', '期限']), dec('D-2', ['承認', '期限'])], [group(['D-1', 'D-2'], ['承認', '期限'])]],
  ['target の前後の空白は無視する', [dec('D-1', ['承認']), dec('D-2', [' 承認 '])], [group(['D-1', 'D-2'], ['承認'])]],
  ['target の無い決定と、1 件だけの target', [dec('D-1'), dec('D-2', []), dec('D-3', ['承認'])], []],
  ['メンバの違う組は別々', [dec('D-1', ['承認']), dec('D-2', ['承認', '期限']), dec('D-3', ['期限'])], [group(['D-1', 'D-2'], ['承認']), group(['D-2', 'D-3'], ['期限'])]],
]) {
  test(`conflictGroups（${what}）: ${want.length} 組。決定の並びに依らない`, () => {
    // targets と組の並びは設計が決めていないので、集合として比べる。
    const norm = (gs) => gs.map((g) => ({ ...g, targets: [...g.targets].sort() })).sort((a, b) => (a.id < b.id ? -1 : 1))
    const expected = norm(want)
    assert.deepEqual(norm(core.conflictGroups(decisions)), expected)
    assert.deepEqual(norm(core.conflictGroups([...decisions].reverse())), expected)
  })
}

// 落ちた組 D-1+D-2+D-3 が、検証を通った裁定と落ちた決定で扱い済みになるか。
const PAIR3 = ['D-1', 'D-2', 'D-3']
const failedPair = () => ({ ...fail(newItem('pair', PAIR3.join('+')), 'conflict'), members: PAIR3 })
const failedDecision = (id) => fail(newItem('decision', id), 'value_as_method')
const about = (id, a, extra = {}) => ({ id, about: a, ruling: 'internal', ...extra })
for (const [what, resolutions, state, decisionItems, covered] of [
  ['about.pair のメンバが一致（並びは違ってよい）', [about('RS-1', { pair: ['D-3', 'D-1', 'D-2'] })], 'verified', [], true],
  ['同じ裁定が検証前', [about('RS-1', { pair: PAIR3 })], 'ruled', [], false],
  ['同じ裁定が検証に落ちた', [about('RS-1', { pair: PAIR3 })], 'failed', [], false],
  ['about.pair のメンバが足りない', [about('RS-1', { pair: ['D-1', 'D-2'] })], 'verified', [], false],
  ['別の論点の裁定が 2 件を覆し、残り 1 件', [about('RS-1', { open: 'O-T1' }, { supersedes: ['D-2', 'D-3'] })], 'verified', [], true],
  ['別の論点の裁定が 1 件を覆し、残り 2 件', [about('RS-1', { open: 'O-T1' }, { supersedes: ['D-2'] })], 'verified', [], false],
  ['2 件の決定が検証に落ちている', [], 'verified', ['D-2', 'D-3'], true],
  ['1 件の決定が落ち、別の 1 件を裁定が覆す', [about('RS-1', { open: 'O-T1' }, { supersedes: ['D-3'] })], 'verified', ['D-2'], true],
  ['保持規則は覆す側に数えない', [about('RS-1', { open: 'O-T1' }, { ruling: 'hold', supersedes: ['D-2', 'D-3'] })], 'verified', [], false],
  ['未回答の問いは覆す側に数えない', [about('RS-1', { open: 'O-T1' }, { ruling: 'question', supersedes: ['D-2', 'D-3'] })], 'verified', [], false],
]) {
  test(`組の覆い（${what}）: ${covered ? '扱い済み' : 'まだ裁定が要る'}`, () => {
    const rulings = resolutions.map((r) => ({ ...res(r.id), state }))
    const items = [failedPair(), ...decisionItems.map(failedDecision), ...rulings]
    assert.equal(stillFailed(items, resolutions).some((x) => x.kind === 'pair'), !covered)
    const order = ordersOf(items, resolutions).find((x) => x.kind === 'pair')
    assert.deepEqual(order && [order.id, order.order, order.reason, order.members], covered ? undefined : ['D-1+D-2+D-3', 'rework', 'conflict', PAIR3])
  })
}
