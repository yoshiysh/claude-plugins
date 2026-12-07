// S7 結合テスト: design → test → implement → verify（check + e2e + repro）の実契約連携を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { setup as setupDesign } from '../.agents/skills/design/scripts/test-harness.mjs'
import { cli as testCli, drive as driveTest } from '../.agents/skills/test/scripts/test-harness.mjs'
import { cli as implCli, drive as driveImpl } from '../.agents/skills/implement/scripts/test-harness.mjs'
import { auditStatusFixture, cli as verifyCli, drive as driveVerify, putContract } from '../.agents/skills/verify/scripts/test-harness.mjs'

test('design → test → implement → verify（check + e2e + repro）結合: 実契約経由で完了し証拠が残る', async (t) => {
  const s = setupDesign(t)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  assert.equal(testCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveTest(s.state, s.repo, {}, { out: s.d })).stop.stop, 'complete')

  assert.equal(implCli('init', '--state', s.state, '--repo', s.repo).code, 0)
  assert.equal((await driveImpl(s.state, s.repo, {}, { out: s.d })).stop.stop, 'complete')

  // verify: check + e2e を実行
  const checkArgv = JSON.stringify(['node', '-e', 'console.log("check-ok")'])
  assert.equal(verifyCli('init', '--state', s.state, '--repo', s.repo, '--check', checkArgv).code, 0)
  const vr = await driveVerify(s.state, {}, { out: s.d })
  assert.equal(vr.stop.stop, 'complete')
  const vst = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst.checks.passed, true)
  assert.equal(vst.e2e.outcome, 'passed')
  assert.ok(vst.impl_key)

  // audit が振る舞いの指摘を出した後に verify repro で再現を追加
  putContract(s.state, 'audit', 'status-impl.json', auditStatusFixture([
    { id: 'F1', claim: '不正引数で終了コード 0 を返す', layer: '実装', severity: 'high', evidence_level: 2, claim_kind: 'behavior', paths: ['src/auth.mjs'], groups: [] },
  ]))
  const rep = verifyCli('repro', '--state', s.state, '--phase', 'impl')
  assert.equal(rep.code, 0)
  assert.deepEqual(rep.added, ['F1'])

  const vr2 = await driveVerify(s.state, {}, { out: s.d })
  assert.equal(vr2.stop.stop, 'complete')
  const vst2 = readContract(s.state, KIND.VERIFY_STATUS)
  assert.equal(vst2.repro.length, 1)
  assert.equal(vst2.repro[0].finding_id, 'F1')
  assert.equal(vst2.repro[0].verdict, 'reproduced')
  assert.equal(vst2.repro[0].evidence_level, 5)
})
