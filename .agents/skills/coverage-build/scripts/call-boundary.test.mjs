// 呼び出しの区切り方（--call-boundary）: stage では 1 つの呼び出しが段（next の step）の違う波へ進まず、同じ段の波はつなぐ。既定の none は今の振る舞い。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cli, drive, mockAgent, setup } from './test-harness.mjs'

const OK_CHECK = ['node', '-e', 'process.exit(0)']
const ledger = (state) => JSON.parse(readFileSync(path.join(state, 'build.json'), 'utf8'))
const stagesOf = (state) => ledger(state).calls.map((c) => c.stages)
// 段の名前（next の step と同じ形。検査は audit:<phase>）。drive の steps は波の組ごとに step・phase・call を持つ。checks は呼び出しを開かないので除く。
const nameOf = (s) => (s.phase ? `audit:${s.phase}` : s.step)
const order = (steps) => steps.filter((s) => s.step !== 'checks').map(nameOf)
const stagesByCall = (steps) => {
  const by = new Map()
  for (const s of steps.filter((x) => x.call)) by.set(s.call, [...(by.get(s.call) || []), nameOf(s)])
  return [...by.values()]
}

test('none（既定）: 1 つの呼び出しが段をまたいで波をつなぐ', async (t) => {
  const { state } = setup(t, { checks: [OK_CHECK] })
  assert.equal(cli('status', '--state', state).call_boundary, 'none')
  const { stop } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.ok(stagesOf(state).some((s) => new Set(s).size > 1), JSON.stringify(stagesOf(state)))
})

test('stage: どの呼び出しも 1 つの段（検査は phase まで）の波だけを持ち、同じ段の波はつなぐ。段の並びは none と同じで完了する', async (t) => {
  const { state: s0 } = setup(t, { checks: [OK_CHECK] })
  const none = await drive(s0, mockAgent({}))
  const { state } = setup(t, { checks: [OK_CHECK], extra: ['--call-boundary', 'stage'] })
  const { stop, steps } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(order(steps), order(none.steps), '段の並びは none と同じ')
  const calls = stagesByCall(steps)
  for (const c of calls) assert.equal(new Set(c).size, 1, `段をまたがない: ${JSON.stringify(c)}`)
  assert.deepEqual(calls.map((c) => c[0]), ['design', 'audit:design', 'tests', 'implement', 'audit:impl'])
  assert.deepEqual(calls[0], ['design', 'design', 'design'], '目標の照合 → 方式設計 → 詳細設計は 1 つの呼び出しでつなぐ')
  assert.ok(stagesByCall(none.steps).some((c) => new Set(c).size > 1), 'none では段をまたぐ呼び出しがある')
})

test('stage: 段の区切りは検査の台帳の init より前に照らし、design の呼び出しは検査の台帳を作らない', async (t) => {
  const { state } = setup(t, { extra: ['--call-boundary', 'stage'] })
  const { steps } = await drive(state, mockAgent({}), { maxSteps: 3 })
  assert.deepEqual(stagesByCall(steps), [['design', 'design', 'design']])
  const auditLedger = path.join(state, 'audit', 'state', 'ledger.json')
  assert.ok(!existsSync(auditLedger), 'design の呼び出しの中で検査の台帳を作らない')
  assert.equal(ledger(state).audit_frame, null)
  const n = cli('next', '--state', state)
  assert.equal(n.step, 'audit:design', JSON.stringify(n))
  assert.ok(existsSync(auditLedger), '検査の段の呼び出しを開いて初めて検査の台帳ができる')
})

test('欄 call_boundary の無い古い台帳は読まずに拒否する', (t) => {
  const { state } = setup(t)
  const L = ledger(state)
  delete L.call_boundary
  writeFileSync(path.join(state, 'build.json'), JSON.stringify(L))
  const r = cli('status', '--state', state)
  assert.equal(r.code, 2)
  assert.match(r.error, /台帳の形式が古い（呼び出しの区切り方 call_boundary を持たない）/)
})

test('config --call-boundary で実行の途中に変えられ、知らない値は init と config で拒否する', async (t) => {
  const { d, state } = setup(t, { checks: [OK_CHECK] })
  assert.equal(cli('config', '--state', state, '--call-boundary', 'stage').call_boundary, 'stage')
  const { stop, steps } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  for (const c of stagesByCall(steps)) assert.equal(new Set(c).size, 1)
  const bad = cli('config', '--state', state, '--call-boundary', 'wave')
  assert.equal(bad.code, 2)
  assert.match(bad.error, /--call-boundary は none・stage のどれか/)
  const r = cli('init', '--state', path.join(d, 'bad'), '--mode', 'create', '--repo', d, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'), '--call-boundary', 'x')
  assert.equal(r.code, 2)
})
