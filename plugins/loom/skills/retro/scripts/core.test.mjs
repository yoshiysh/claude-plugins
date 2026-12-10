import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DECISIONS_IN_QUERY, FAILURE_EVENT_KINDS, PROCESS_KINDS, applyProbeAnswer, buildRetroQuery, causeKeyOf, collectDecisions, collectFromAuditStatuses, collectFromOtherStatuses, computeRoutes, coveredBy, dueEvents, layerOf, needsPremiseCheck, newLedger,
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

// ---------------- テストの検出力（#326）: 他のスキルの test_failed（verify の references/design.md「出来事と retro」） ----------------

const verifyEvent = (id, extra = {}) => ({ id, cycle: 1, stage: 'before', kind: 'test_failed', text: '実装の前に通った: src/app.test.mjs', ref: 'src/app.test.mjs', unit: 'U1', ...extra })

test('collectFromOtherStatuses: 他のスキルの status の test_failed は test: true・層 実装で取り込み、unit があれば unit_test へ行く。他の種類は test: false のまま', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }] })
  const added = collectFromOtherStatuses(L, [{ gate: 'verify', data: { events: [
    verifyEvent('E1'),
    { id: 'E2', cycle: 1, stage: 'checks', kind: 'check_failed', text: 'C1 が落ちた', ref: null, unit: 'U1' },
  ] } }])
  assert.equal(added, 2)
  const tf = L.collected.find((e) => e.kind === 'test_failed')
  assert.equal(tf.test, true)
  assert.equal(tf.layer, '実装')
  assert.equal(tf.unit, 'U1')
  assert.equal(L.collected.find((e) => e.kind === 'check_failed').test, false)
  const out = computeRoutes(L, dueEvents(L))
  const byKind = Object.fromEntries(out.routes.map((r) => [L.collected.find((e) => e.id === r.event_id).kind, r.target]))
  assert.equal(byKind.test_failed, 'unit_test')
  assert.equal(byKind.check_failed, 'unit_impl')
})

test('collectFromOtherStatuses: 同じ本文の test_failed が 2 回 unit_test へ差し戻された後の 3 回目で、前提を確かめる（needsPremiseCheck が拾う）', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }] })
  const round = (cycle, id) => {
    collectFromOtherStatuses(L, [{ gate: 'verify', data: { events: [verifyEvent(id, { cycle })] } }])
    return dueEvents(L)
  }
  for (const [cycle, id] of [[1, 'E1'], [2, 'E2']]) {
    const due = round(cycle, id)
    assert.deepEqual(needsPremiseCheck(L, due), [], `${cycle} 回目はまだ前提を確かめない`)
    const out = computeRoutes(L, due)
    assert.deepEqual(out.routes.map((r) => r.target), ['unit_test'], `${cycle} 回目は unit_test へ差し戻す`)
  }
  const due3 = round(3, 'E3')
  const prem = needsPremiseCheck(L, due3)
  assert.equal(prem.length, 1, '3 回目は前提を確かめる')
  assert.equal(prem[0].event.id, 'verify:c3:E3')
})

// ---------------- 再発を止める提案と司令塔の判断（#332） ----------------

const dec = (n, extra = {}) => ({ id: `E${n}`, cycle: 1, stage: 'decision', kind: 'decision_mode', text: `mode ${n}`, ref: null, unit: null, ...extra })

test('collectDecisions: decision_ の出来事だけを L.decisions に <gate>:c<周>:<id> で貯め、二重に足さず、悪かった出来事（collected）には入れない', () => {
  const L = newLedger()
  const entries = [{ gate: 'loom', data: { events: [dec(1), dec(2, { kind: 'agent_missing' }), dec(3, { kind: 'decision_answer', cycle: 2 })] } }, { gate: 'design', data: null }]
  assert.equal(collectDecisions(L, entries), 2)
  assert.deepEqual(L.decisions.map((d) => [d.id, d.gate, d.kind, d.cycle]), [['loom:c1:E1', 'loom', 'decision_mode', 1], ['loom:c2:E3', 'loom', 'decision_answer', 2]])
  assert.equal(collectDecisions(L, entries), 0)
  assert.equal(L.collected.length, 0)
})

test('buildRetroQuery: 判断は type decision の事実として新しい順に DECISIONS_IN_QUERY 件まで添え、超えた件数を plan_guide に書く。prevention_guide を載せ、判断の id を束に残す', () => {
  const L = newLedger()
  const many = Array.from({ length: DECISIONS_IN_QUERY + 3 }, (_, i) => dec(i + 1))
  collectDecisions(L, [{ gate: 'loom', data: { events: many } }])
  const due = [{ id: 'E1', gate: 'g', kind: 'finding', text: 'x', layer: '実装', unit: null, test: false, groups: [] }]
  const q = buildRetroQuery(L, due)
  const ds = q.data.facts.filter((f) => f.type === 'decision')
  assert.equal(ds.length, DECISIONS_IN_QUERY)
  assert.equal(ds[0].id, `loom:c1:E${DECISIONS_IN_QUERY + 3}`, '新しい順')
  assert.match(q.data.plan_guide, /3 件/)
  assert.ok(q.data.prevention_guide.length > 0)
  assert.deepEqual(q.decision_ids, ds.map((f) => f.id))
})

test('applyProbeAnswer: 不正な prevention は提案だけ採らず（事実に理由を残し）原因は取り込む', () => {
  const L = newLedger()
  L.pending_bundle = { id: 'b1', mode: 'retro', query_file: 'q', answer_file: 'a', event_ids: ['E1'], decision_ids: [], cause_keys: [] }
  const ans = { bundle_id: 'b1', judgments: [{ intent_id: 'I1', verdict: 'supported', summary: 's', basis: ['E1'], layer: '実装', confirm: null, prevention: { level: 'docs', proposal: 'p', evidence_event: 'E1' } }] }
  const r = applyProbeAnswer(L, ans)
  assert.deepEqual(r.problems, [])
  assert.equal(L.facts.length, 1)
  assert.equal(L.facts[0].prevention, undefined)
  assert.ok(L.facts[0].prevention_rejected.some((m) => m.includes('level')), L.facts[0].prevention_rejected.join('/'))
  assert.equal(L.rounds, 1)
})

test('computeRoutes: 層「目標」の事実と判断の事実が同じ出来事を覆うとき、層は上げられ下げられない（goal へ上がる）', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['a'], tests: [] }] })
  const e1 = { id: 'E1', gate: 'g', kind: 'finding', text: '誤り', layer: '実装', unit: 'U1', test: false, groups: [] }
  L.collected.push(e1)
  L.decisions.push({ id: 'g:c1:E9', gate: 'g', kind: 'decision_mode', text: 'm', cycle: 1 })
  L.facts.push({ id: 'F1', basis: ['E1', 'g:c1:E9'], cause: '判断', layer: '進め方', intent_id: 'I1' })
  L.facts.push({ id: 'F2', basis: ['E1'], cause: '目標の欠陥', layer: '目標', intent_id: 'I2' })
  const out = computeRoutes(L, [e1])
  assert.equal(out.routes[0].target, 'goal')
})

test('applyProbeAnswer: deep_dig が偽なら cheap_signal は取り込みで null にする', () => {
  const L = newLedger()
  L.pending_bundle = { id: 'b1', mode: 'retro', query_file: 'q', answer_file: 'a', event_ids: ['E1'], decision_ids: [], cause_keys: [] }
  const ans = { bundle_id: 'b1', judgments: [{ intent_id: 'I1', verdict: 'supported', summary: 's', basis: ['E1'], layer: '実装', confirm: null, prevention: { level: 'structure', proposal: 'p', evidence_event: 'E1', why_not_higher: null, deep_dig: false, cheap_signal: '余分' } }] }
  assert.deepEqual(applyProbeAnswer(L, ans).problems, [])
  assert.equal(L.facts[0].prevention.cheap_signal, null)
})

test('computeRoutes: 出来事自身の層が「目標」なら、判断だけを根拠にする事実でも notes に下げず goal へ上げる', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['a'], tests: [] }] })
  const e1 = { id: 'E1', gate: 'g', kind: 'finding', text: '方針の誤り', layer: '目標', unit: 'U1', test: false, groups: [] }
  L.collected.push(e1)
  L.decisions.push({ id: 'g:c1:E9', gate: 'g', kind: 'decision_mode', text: 'm', cycle: 1 })
  L.facts.push({ id: 'F1', basis: ['E1', 'g:c1:E9'], cause: '判断', layer: '進め方', intent_id: 'I1' })
  assert.equal(computeRoutes(L, [e1]).routes[0].target, 'goal')
})

test('computeRoutes: 同じ提案つきの事実が複数の出来事を覆っても、提案は 1 件だけ出す', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['a'], tests: [] }] })
  const es = ['E1', 'E2'].map((id) => ({ id, gate: 'g', kind: 'finding', text: '誤り', layer: '実装', unit: 'U1', test: false, groups: [] }))
  L.collected.push(...es)
  L.facts.push({ id: 'F1', basis: ['E1', 'E2'], cause: '原因', layer: '実装', intent_id: 'I1', prevention: { level: 'structure', proposal: 'p', evidence_event: 'E1', why_not_higher: null, cheap_signal: null, deep_dig: false } })
  assert.equal(computeRoutes(L, es).prevent.length, 1)
})

test('computeRoutes: prevent の recurrences は同じ原因の鍵の過去の差し戻し回数（回数で提案を絞らない）', () => {
  const L = newLedger({ units: [{ id: 'U1', paths: ['a'], tests: [] }] })
  const e = { id: 'E1', gate: 'g', kind: 'finding', text: '誤り', layer: '実装', unit: 'U1', test: false, groups: [] }
  L.collected.push(e)
  const ck = causeKeyOf(e, '実装')
  L.route_history[ck] = 1
  L.facts.push({ id: 'F1', basis: ['E1'], cause: '原因', layer: '実装', intent_id: 'I1', prevention: { level: 'lint', proposal: 'p', evidence_event: 'E1', why_not_higher: 'w', cheap_signal: null, deep_dig: false } })
  const out = computeRoutes(L, [e])
  assert.equal(out.prevent.length, 1)
  assert.equal(out.prevent[0].recurrences, 1)
  assert.deepEqual(out.prevent[0].basis, ['F1'])
  assert.equal(L.route_history[ck], 2)
  // 1 回目（過去 0 回）でも提案は出る。
  const L2 = newLedger({ units: [{ id: 'U1', paths: ['a'], tests: [] }] })
  L2.collected.push(e)
  L2.facts.push({ ...L.facts[0] })
  assert.equal(computeRoutes(L2, [e]).prevent[0].recurrences, 0)
})
