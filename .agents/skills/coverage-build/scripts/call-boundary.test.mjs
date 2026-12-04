// 呼び出しの区切り方（--call-boundary）: stage では 1 つの呼び出しが段（next の step）の違う波へ進まず、同じ段の波はつなぐ。既定の none は今の振る舞い。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cli, drive, mockAgent, setup } from './test-harness.mjs'

const OK_CHECK = ['node', '-e', 'process.exit(0)']
const ledger = (state) => JSON.parse(readFileSync(path.join(state, 'build.json'), 'utf8'))
const stagesOf = (state) => ledger(state).calls.map((c) => c.stages)

test('none（既定）: 1 つの呼び出しが段をまたいで波をつなぐ', async (t) => {
  const { state } = setup(t, { checks: [OK_CHECK] })
  assert.equal(cli('status', '--state', state).call_boundary, 'none')
  const { stop } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.ok(stagesOf(state).some((s) => new Set(s).size > 1), JSON.stringify(stagesOf(state)))
})

test('stage: どの呼び出しも 1 つの段の波だけを持ち、同じ段の波はつなぐ。結果は none と同じ順で完了する', async (t) => {
  const { state } = setup(t, { checks: [OK_CHECK], extra: ['--call-boundary', 'stage'] })
  const { stop } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const calls = ledger(state).calls
  for (const c of calls) assert.equal(new Set(c.stages).size, 1, `段をまたがない: ${JSON.stringify(c.stages)}`)
  assert.deepEqual(calls.map((c) => c.step), ['design', 'audit', 'tests', 'implement', 'audit'])
  assert.deepEqual(calls[0].stages, ['design', 'design', 'design'], '目標の照合 → 方式設計 → 詳細設計は 1 つの呼び出しでつなぐ')
})

test('config --call-boundary で実行の途中に変えられ、知らない値は init と config で拒否する', async (t) => {
  const { d, state } = setup(t, { checks: [OK_CHECK] })
  assert.equal(cli('config', '--state', state, '--call-boundary', 'stage').call_boundary, 'stage')
  const { stop } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  for (const c of ledger(state).calls) assert.equal(new Set(c.stages).size, 1)
  const bad = cli('config', '--state', state, '--call-boundary', 'wave')
  assert.equal(bad.code, 2)
  assert.match(bad.error, /--call-boundary は none・stage のどれか/)
  const r = cli('init', '--state', path.join(d, 'bad'), '--mode', 'create', '--repo', d, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'), '--call-boundary', 'x')
  assert.equal(r.code, 2)
})
