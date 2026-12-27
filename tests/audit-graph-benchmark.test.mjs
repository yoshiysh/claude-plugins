// G7 (#549): 公開用の固定合成ベンチマークで、グラフ導入前後の context 削減・網羅性維持・9 種注入欠陥の再現率を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { runBenchmark } from '../scripts/benchmark-audit-graph.mjs'

test('G7: 固定合成ベンチマークで 9 種欠陥の 100% 検出、context 削減、全対象網羅を再現できる', async () => {
  const res = await runBenchmark()
  // 1. 注入した 9 種の欠陥をすべて機械検出できる
  assert.equal(res.candidates.detected, res.candidates.totalInjected, JSON.stringify(res.candidates.injected))
  assert.equal(res.candidates.recall, 1)

  // 2. 本番 audit の A/B 比較: 全対象単位の網羅性は 100% 維持
  assert.equal(res.auditAB.off.targetUnitsRead, res.auditAB.off.totalTargetUnits)
  assert.equal(res.auditAB.on.targetUnitsRead, res.auditAB.on.totalTargetUnits)

  // 3. --graph on は --graph off より file 段の context 単位数・推定トークンを削減し、静的リードを probe へ連携する
  assert.ok(res.auditAB.on.totalContextUnits < res.auditAB.off.totalContextUnits, JSON.stringify(res.auditAB))
  assert.ok(res.auditAB.contextUnitReductionPct > 0)
  assert.ok(res.auditAB.on.totalHints > res.auditAB.off.totalHints)
  assert.ok(res.auditAB.on.probeStaticFindings > res.auditAB.off.probeStaticFindings)
})
