// settle の停止規則・項目の状態・取り込みの純関数のテスト（CLI の流れは tests/settle-cli.test.mjs）。停止規則の fixture は、設計文書「停止規則」の表と、
// モデル（tests/formal/prd-spec-split/Design.tla）の変異（hold_fail_continue・conv_fail_continue・no_settle_limit・ask_at_cap・undecided_pass）に対応する。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CAUSES, SETTLE_VERDICTS, intentKeyOf, afterRound, applyAnswer, failStop, fail, holdAllowed, intentIdOf, itemKey, listProblems, newItem, ordersOf, pass, resolutionProblems, stillFailed,
} from './settle-core.mjs'

const res = (id, form = 'value') => newItem('resolution', id, { form })
const st = (o = {}) => ({ rounds: 1, limit: 2, gates: 0, ...o })
const rule = (id, ruling = 'internal', extra = {}) => ({ id, about: { open: 'O-T1' }, ruling, ...extra })

test('verdict の閉集合は 5 つで、not_reproduced は無い（静的な検査 evidence_not_found に移した）', () => {
  assert.deepEqual([...SETTLE_VERDICTS], ['pass', 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping'])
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
