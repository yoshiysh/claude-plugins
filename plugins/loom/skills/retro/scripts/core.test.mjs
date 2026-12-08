import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FAILURE_EVENT_KINDS, PROCESS_KINDS, causeKeyOf, collectFromAuditStatuses, computeRoutes, coveredBy, layerOf, newLedger,
} from './retro-core.mjs'

test('layerOf: 振り返りの原因は層を上げられるが下げられない、PROCESS_KINDS は進め方', () => {
  assert.equal(layerOf({ layer: '実装', kind: 'finding' }, [{ layer: '設計' }]), '設計')
  assert.equal(layerOf({ layer: '設計', kind: 'finding' }, [{ layer: '実装' }]), '設計')
  assert.equal(layerOf({ layer: '目標', kind: 'finding' }, [{ layer: '実装' }]), '目標')
  assert.equal(layerOf({ layer: null, kind: 'rejected_output' }, []), '進め方')
  assert.equal(layerOf({ layer: null, kind: 'test_modified' }, []), '進め方')
  assert.equal(layerOf({ layer: null, kind: 'finding' }, []), null)
  assert.ok(PROCESS_KINDS.includes('test_modified'))
  assert.ok(FAILURE_EVENT_KINDS.includes('missing_test'))
  assert.ok(FAILURE_EVENT_KINDS.includes('missing_impl'))
})

test('coveredBy: 群 id を経由して原因事実が出来事を辿れる', () => {
  const L = newLedger()
  L.collected.push({ id: 'E1', gate: 'audit:impl', kind: 'finding', text: 'x', layer: '実装', unit: 'U1', test: false, groups: ['c1:impl:G1'] })
  L.facts.push({ id: 'F1', basis: ['c1:impl:G1'], cause: '設計漏れ', layer: '設計', intent_id: 'I1' })
  const cov = coveredBy(L)
  assert.equal(cov.get('E1').length, 1)
  assert.equal(cov.get('E1')[0].id, 'F1')
})

test('collectFromAuditStatuses: 確定指摘を LAYER_MAP で写し、群 id を cycle:phase:g で修飾する', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }] })
  const added = collectFromAuditStatuses(L, [{
    file: 'status-impl.json',
    data: {
      phase: 'impl',
      cycle: 2,
      findings: {
        confirmed: [
          { id: 'F1', claim: '方式の矛盾', layer: '方式設計', paths: ['src/app.mjs'], groups: ['G1'] },
          { id: 'F2', claim: 'テストの誤り', layer: '実装', paths: ['src/app.test.mjs'], groups: [] },
        ],
      },
      events: [
        { id: 'EV1', cycle: 2, kind: 'rejected_output', text: '引用が合わない' },
        { id: 'EV2', cycle: 2, kind: 'config_updated', text: '無視されるイベント' },
      ],
    },
  }])
  assert.equal(added, 3)
  assert.equal(L.collected[0].layer, '設計')
  assert.equal(L.collected[0].unit, 'U1')
  assert.deepEqual(L.collected[0].groups, ['c2:impl:G1'])
  assert.equal(L.collected[1].test, true)
  assert.equal(L.collected[2].kind, 'rejected_output')
})

test('causeKeyOf: cycle をまたいでも同じ層・単位・text・関門なら同じ鍵になる', () => {
  const e1 = { id: 'audit:impl:c1:F1', gate: 'audit:impl', text: '終了状態が 1 のまま', unit: 'U1', groups: ['c1:impl:G1'] }
  const e2 = { id: 'audit:impl:c2:F1', gate: 'audit:impl', text: '終了状態が 1 のまま', unit: 'U1', groups: ['c2:impl:G1'] }
  assert.equal(causeKeyOf(e1, '実装'), causeKeyOf(e2, '実装'))
})

test('computeRoutes: 層と単位から arch / unit_design / unit_test / unit_impl / goal / notes / human へ写す', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'] }] })
  const due = [
    { id: 'E1', gate: 'g', kind: 'finding', text: '全体設計', layer: '設計', unit: null, test: false, groups: [] },
    { id: 'E2', gate: 'g', kind: 'finding', text: '単位設計', layer: '設計', unit: 'U1', test: false, groups: [] },
    { id: 'E3', gate: 'g', kind: 'finding', text: 'テスト誤り', layer: '実装', unit: 'U1', test: true, groups: [] },
    { id: 'E4', gate: 'g', kind: 'finding', text: '実装誤り', layer: '実装', unit: 'U1', test: false, groups: [] },
    { id: 'E5', gate: 'g', kind: 'finding', text: '目標の欠陥', layer: '目標', unit: null, test: false, groups: [] },
    { id: 'E6', gate: 'g', kind: 'rejected_output', text: '進め方', layer: null, unit: null, test: false, groups: [] },
    { id: 'E7', gate: 'g', kind: 'finding', text: '単位不明の実装', layer: '実装', unit: null, test: false, groups: [] },
  ]
  const out = computeRoutes(L, due)
  const byId = Object.fromEntries(out.routes.map((r) => [r.event_id, r.target]))
  assert.deepEqual(byId, {
    E1: 'arch',
    E2: 'unit_design',
    E3: 'unit_test',
    E4: 'unit_impl',
    E5: 'goal',
    E6: 'notes',
    E7: 'human',
  })
  assert.equal(out.human.length, 2)
  assert.equal(out.notes.length, 1)
})
