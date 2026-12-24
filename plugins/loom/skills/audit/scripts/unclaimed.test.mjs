// 担当を取らずに返った起動の数え方（#345）。どの段でも、同じ段の起動数が max_agents_total より前に定数で止まる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cli, defaultUnitVerify, putFile, setup } from './test-harness.mjs'

const LENSES = { lenses: [{ id: 'U1', name: '利用者の観点', procedure: '本文の記述を目標に照らす' }] }
const CAP = ['--max-agents-total', '30']
const NO_CLAIM = { notes: ['claim が拒まれた'] }

function start(t, { lenses = false, args = [], ...opts } = {}) {
  const extra = lenses ? ['--lenses', putFile(setup(t, { init: false }).d, 'lenses.json', JSON.stringify(LENSES))] : []
  const s = setup(t, { ...opts, args: [...CAP, ...args, ...extra] })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  return s
}
const run = (s, handlers) => s.drive(handlers, { maxSteps: 40, onProbe: () => null })
const statusOf = (s) => cli('status', '--state', s.state)
const count = (st, role) => (st.metrics.role_agents.find((r) => r.role === role) || { count: 0 }).count
const unclaimedAt = (stage) => ({ phase }) => (phase === stage ? NO_CLAIM : null)
const assertAsks = (res, id) => {
  assert.equal(res.stop && res.stop.stop, 'needs_input', JSON.stringify(res.stop))
  assert.deepEqual(res.stop.questions.map((q) => q.id), [id])
}

test('plan: 計画役が担当を取らずに返り続けると、2 体で attempts:plan に止まり、answer で計画の段へ戻る', async (t) => {
  const s = start(t)
  const res = await run(s, { launch: unclaimedAt('plan') })
  assertAsks(res, 'attempts:plan')
  assert.equal(count(statusOf(s), 'planner'), 2)
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:plan', '--text', '試行を戻す').code, 0)
  assert.equal(cli('next', '--state', s.state).step, 'plan')
})

test('plan: 初回の計画で --lenses があれば、担当を取らない計画役 2 体で計画を飛ばして読み進める', async (t) => {
  const s = start(t, { lenses: true })
  const res = await run(s, { launch: unclaimedAt('plan') })
  assert.equal(res.probe && res.probe.step, 'probe', JSON.stringify(res.stop))
  const st = statusOf(s)
  assert.equal(count(st, 'planner'), 2)
  assert.ok(st.events.some((e) => e.kind === 'plan_skipped'))
})

for (const lenses of [false, true]) {
  test(`再計画: 計画役が担当を取らずに返り続けると、2 体で attempts:plan に止まる（${lenses ? '--lenses あり' : '--lenses なし'}）`, async (t) => {
    const s = start(t, { lenses })
    let planners = 0
    const res = await run(s, {
      launch: ({ phase }) => (phase === 'plan' && (planners += 1) > 1 ? NO_CLAIM : null),
      unit_verify: ({ inputs }) => {
        const v = defaultUnitVerify(inputs)
        v.lenses[0].answers.find((a) => a.question === 'Q3').answer = 'no'
        return v
      },
    })
    assertAsks(res, 'attempts:plan')
    assert.equal(count(statusOf(s), 'planner'), 3, '初回の 1 体と、再計画の 2 体')
  })
}

test('unit_verify: 検証役が担当を取らずに返り続けると、2 体で attempts:unit_verify に止まる', async (t) => {
  const s = start(t)
  const res = await run(s, { launch: unclaimedAt('unit_verify') })
  assertAsks(res, 'attempts:unit_verify')
  assert.equal(count(statusOf(s), 'unit_verifier'), 2)
})

test('full_review: 役が担当を取らずに返り続けると、2 体で全文レビューを失敗として開示し、先へ進む', async (t) => {
  const s = start(t)
  const res = await run(s, { launch: unclaimedAt('full_review') })
  assert.equal(res.probe && res.probe.step, 'probe', JSON.stringify(res.stop))
  const st = statusOf(s)
  assert.equal(count(st, 'full_reviewer'), 2)
  assert.deepEqual([st.full_review.state, st.full_review.cause], ['failed', 'unsubmitted'])
})

test('file: 全員が担当を取らずに返り続けると、環境の失敗として blocked に止まり、単位の試行は使わない', async (t) => {
  const s = start(t)
  const res = await run(s, { launch: unclaimedAt('file') })
  assert.deepEqual([res.stop && res.stop.stop, res.stop && res.stop.cause], ['blocked', 'failure'], JSON.stringify(res.stop))
  const st = statusOf(s)
  assert.ok(count(st, 'file_reader') <= 3, `読む役が ${count(st, 'file_reader')} 体`)
  assert.equal(st.units[0].state, 'unseen')
})

test('file: 一部の役だけが担当を取らずに返ったとき、その役の単位の試行に数え、2 回で開示する', async (t) => {
  // 上限 200 バイトに 150 バイトの単位を 1 つずつ詰め、読む役を 4 体にする。W1 は取らずに返り続け、他は 1 波に 1 体だけ提出する。
  const roles = putFile(setup(t, { init: false }).d, 'roles.json', JSON.stringify({ file_reader: { context_tokens: 400 } }))
  const files = Object.fromEntries(['a', 'b', 'c', 'd'].map((x) => [`${x}.md`, `# ${x}\n\n${x.repeat(145)}\n`]))
  const s = start(t, { files, args: ['--roles', roles] })
  const res = await run(s, { launch: ({ phase, label }) => (phase === 'file' && label !== 'file_reader-W2' ? NO_CLAIM : null) })
  const st = statusOf(s)
  assert.equal(res.probe && res.probe.step, 'probe', JSON.stringify(res.stop))
  assert.deepEqual(st.units.map((u) => [u.id, u.state]).sort(), [['a.md', 'disclosed'], ['b.md', 'seen'], ['c.md', 'seen'], ['d.md', 'disclosed']])
})

test('file: 他の役が提出した波で返らなかった役の単位は、取っていなければ試行に数えず読み直す', async (t) => {
  const roles = putFile(setup(t, { init: false }).d, 'roles.json', JSON.stringify({ file_reader: { context_tokens: 400 } }))
  const files = Object.fromEntries(['a', 'b', 'c', 'd'].map((x) => [`${x}.md`, `# ${x}\n\n${x.repeat(145)}\n`]))
  const s = start(t, { files, args: ['--roles', roles] })
  // 残りが 2 体以上の間は W2 だけが返り、最後の 1 体（W1）は返る。a.md は 3 波続けて返らない。
  let w1 = 0
  const res = await run(s, { launch: ({ phase, label }) => {
    if (phase !== 'file' || label === 'file_reader-W2') return null
    if (label === 'file_reader-W1' && (w1 += 1) > 3) return null
    throw new Error('返らない')
  } })
  assert.equal(res.probe && res.probe.step, 'probe', JSON.stringify(res.stop))
  assert.deepEqual(statusOf(s).units.map((u) => u.state), ['seen', 'seen', 'seen', 'seen'])
})

test('plan: 役が返らない失敗は環境の失敗（blocked）だけに数え、next で再開すると計画の段へ戻る', async (t) => {
  const s = start(t)
  const res = await run(s, { launch: () => { throw new Error('返らない') } })
  assert.deepEqual([res.stop && res.stop.stop, res.stop && res.stop.cause], ['blocked', 'failure'], JSON.stringify(res.stop))
  assert.equal(count(statusOf(s), 'planner'), 2)
  assert.equal(cli('next', '--state', s.state).step, 'plan')
})
