// S6 結合テスト: design → test → implement の実契約連携、別モデル固定、依存順、テスト変更拒否、設計更新での自動再テスト＆再実装を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { cli as designCli, defaultSpec, setup as setupDesign } from '../.agents/skills/design/scripts/test-harness.mjs'
import { cli as testCli, drive as driveTest } from '../.agents/skills/test/scripts/test-harness.mjs'
import { cli as implCli, drive as driveImpl } from '../.agents/skills/implement/scripts/test-harness.mjs'

test('test_writer と implementer の既定 roles.json は別モデルになっている', () => {
  const tr = JSON.parse(readFileSync(path.resolve('.agents/skills/test/scripts/roles.json'), 'utf8'))
  const ir = JSON.parse(readFileSync(path.resolve('.agents/skills/implement/scripts/roles.json'), 'utf8'))
  assert.notEqual(tr.test_writer.model, ir.implementer.model)
})

test('design → test → implement 結合: 設計契約からテスト先書き→依存順実装まで契約ファイル経由で完了する', async (t) => {
  const s = setupDesign(t)
  assert.equal(s.r.code, 0, s.r.error)

  // 1) design 完了 → out/design/design.json が書かれる
  const dr = await s.drive({})
  assert.equal(dr.stop.stop, 'complete')
  const des = readContract(s.state, KIND.DESIGN)
  assert.equal(des.units.length, 2)

  // 2) test 実行 → out/test/status.json が書かれる
  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  const tr = await driveTest(s.state, s.repo, {}, { out: s.d })
  assert.equal(tr.stop.stop, 'complete')
  const tst = readContract(s.state, KIND.TEST_STATUS)
  assert.equal(tst.units.length, 2)
  assert.ok(tst.units.every((u) => u.tests_for === u.design_hash))

  // 3) implement 実行 → 依存順（U1 → U2）で実装され out/implement/status.json が書かれる
  assert.equal(implCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  const order = []
  const ir = await driveImpl(s.state, s.repo, {
    implement: ({ task, inputs, writeRepo }) => {
      order.push(task.id)
      for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }, { out: s.d })
  assert.equal(ir.stop.stop, 'complete')
  assert.deepEqual(order, ['U1', 'U2'])
  const ist = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.ok(ist.units.every((u) => u.impl_for === u.design_hash))

  // 4) 設計更新（U1 の rework → design_hash 更新）で implement は blocked (cause: test) → test 自動再テスト → implement 自動再実装
  assert.equal(designCli('rework', '--state', s.state, '--layer', 'unit', '--unit', 'U1', '--cause', '仕様更新').code, 0)
  const dr2 = await s.drive({
    spec: ({ inputs }) => ({
      ...defaultSpec(inputs),
      spec: `${inputs.unit.id} の更新版仕様`,
    }),
  })
  assert.equal(dr2.stop.stop, 'complete')
  const des2 = readContract(s.state, KIND.DESIGN)
  const u1Hash2 = des2.units.find((u) => u.id === 'U1').design_hash
  assert.notEqual(u1Hash2, des.units.find((u) => u.id === 'U1').design_hash)

  // implement は先に走ると test 未更新のため blocked (cause: test)
  const blk = implCli('next', '--state', s.state)
  assert.equal(blk.stop, 'blocked')
  assert.equal(blk.cause, 'test')

  // test が最新 design_hash に合わせて U1 を自動再テスト
  const tr2 = await driveTest(s.state, s.repo, {}, { out: s.d })
  assert.equal(tr2.stop.stop, 'complete')
  assert.equal(readContract(s.state, KIND.TEST_STATUS).units.find((u) => u.id === 'U1').tests_for, u1Hash2)

  // implement が最新 test に合わせて U1 を自動再実装
  const ir2 = await driveImpl(s.state, s.repo, {}, { out: s.d })
  assert.equal(ir2.stop.stop, 'complete')
  assert.equal(readContract(s.state, KIND.IMPLEMENT_STATUS).units.find((u) => u.id === 'U1').impl_for, u1Hash2)

  // 5) test 側の rework で同じ design_hash のままテストだけ書き直した場合も implement が自動で再実装する
  assert.equal(testCli('rework', '--state', s.state, '--unit', 'U1', '--cause', '境界ケース追加').code, 0)
  const tr3 = await driveTest(s.state, s.repo, {
    tests: ({ task, inputs, writeRepo }) => {
      for (const rel of inputs.paths) writeRepo(rel, `// updated test for ${task.id} rev2\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'rev2', unresolved: [] }
    },
  }, { out: s.d })
  assert.equal(tr3.stop.stop, 'complete')
  const reimplUnits = []
  const ir3 = await driveImpl(s.state, s.repo, {
    implement: ({ task, inputs, writeRepo }) => {
      reimplUnits.push(task.id)
      for (const rel of inputs.paths) writeRepo(rel, `// re-impl ${task.id} for test rev2\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'rev2', unresolved: [] }
    },
  }, { out: s.d })
  assert.equal(ir3.stop.stop, 'complete')
  assert.deepEqual(reimplUnits, ['U1'])
})

test('design → test → implement 結合: implement が test の書いたテストファイルを改変すると拒否される', async (t) => {
  const s = setupDesign(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, {}, { out: s.d })).stop.stop, 'complete')

  assert.equal(implCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  const ir = await driveImpl(s.state, s.repo, {
    implement: ({ task, inputs, writeRepo }) => {
      for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
      for (const rel of inputs.tests) writeRepo(rel, `// tampered by implementer\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'tampered', unresolved: [] }
    },
  }, { out: s.d })
  assert.equal(ir.stop.stop, 'blocked')
  assert.equal(ir.stop.cause, 'test')
  const ist = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.ok(ist.events.some((e) => e.kind === 'write_outside' && e.text.includes('src/auth.test.mjs')))
  assert.ok(ist.events.some((e) => e.kind === 'rejected_output' && e.text.includes('テストのファイル src/auth.test.mjs')))
  assert.equal(ist.units.find((u) => u.id === 'U1').impl_for, null)
})
