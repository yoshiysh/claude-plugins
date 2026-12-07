import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { auditStatusFixture, cli, setup } from './test-harness.mjs'

test('AUDIT_STATUS 契約から出来事を集め、probe 問い → 答え取り込み → routes.json を出力する', (t) => {
  const s = setup(t, {
    auditStatuses: [
      auditStatusFixture({
        phase: 'impl',
        cycle: 1,
        confirmed: [
          {
            id: 'F1', ids: ['F1'], verdict: 'keep', claim: '終了状態の返り値が仕様と異なる', quote: '終了状態 1 を返す実装になっている',
            layer: '実装', obligation: 'AC1', severity: 'HIGH', confidence: 'high', origin: 'file', provenance: null,
            claim_kind: 'doc_mismatch', evidence_level: 1, paths: ['src/app.mjs'], groups: ['G1'],
            unverified: false, restored: false, dropped: false,
          },
        ],
        events: [
          { id: 'E1', cycle: 1, stage: 'file', kind: 'rejected_output', text: '引用が一致しなかった', ref: null, unit: null },
        ],
      }),
    ],
  })
  assert.equal(s.r.code, 0)
  assert.equal(s.r.collected, 2)

  // 1 回目の next: 未探索の出来事があるので probe の retro 問いを出す
  const n1 = cli('next', '--state', s.state)
  assert.equal(n1.code, 0)
  assert.equal(n1.step, 'probe')
  assert.equal(n1.mode, 'retro')

  const q = readContract(s.state, KIND.RETRO_QUERY, { file: n1.query_file })
  assert.equal(q.stage_label, 'retro')
  assert.equal(q.facts.length, 2)
  assert.deepEqual(q.intents, [])

  // probe の答えを置く: F1 の根本原因は「設計」の層だと判明（層が 実装 → 設計 へ上がる）
  s.putProbeAnswer(n1.answer_file, {
    schema: 1,
    bundle_id: n1.bundle_id,
    judgments: [
      {
        intent_id: 'I-p-1', key: 'k1', verdict: 'supported',
        summary: 'エラー時の終了コード契約が設計書に定義されていない',
        quote: '終了状態の返り値が仕様と異なる',
        support: ['audit:impl:c1:F1'],
        basis: ['audit:impl:c1:F1'],
        layer: '設計',
        added_findings: [],
        confirm: { verdict: 'agree', quote: '終了状態の返り値が仕様と異なる', reason: '妥当' },
      },
    ],
    undecided: [],
    groups: null,
  })

  // 2 回目の next: 答えを取り込み、routes.json を書く
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.code, 0)
  assert.equal(n2.stop, 'complete')
  assert.equal(n2.routes_file, 'routes.json')

  const routes = readContract(s.state, KIND.RETRO_ROUTES)
  const rF1 = routes.routes.find((r) => r.event_id === 'audit:impl:c1:F1')
  const rEv1 = routes.routes.find((r) => r.event_id === 'audit:impl:c1:E1')
  assert.equal(rF1.layer, '設計')
  assert.equal(rF1.target, 'unit_design')
  assert.equal(rF1.unit, 'U1')
  assert.equal(rF1.premise_refuted, false)
  assert.equal(rEv1.layer, '進め方')
  assert.equal(rEv1.target, 'notes')
})

test('前提の検証（attack-the-premise）: 同じ原因の鍵で 2 回差し戻しが落ちた後、3 回目に差し戻しを書かず前提の問いを出し、refuted なら上の層へ上げる', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  const runCycle = (evId) => {
    const ef = s.writeEvents(`${evId}.json`, [
      { id: evId, gate: 'audit:impl', kind: 'finding', text: '終了状態 2 を返すべき箇所で 1 を返す', layer: '実装', unit: 'U1' },
    ])
    const n1 = cli('next', '--state', s.state, '--events', ef)
    assert.equal(n1.step, 'probe')
    assert.equal(n1.mode, 'retro')
    s.putProbeAnswer(n1.answer_file, {
      schema: 1, bundle_id: n1.bundle_id,
      judgments: [{
        intent_id: 'I-p-1', key: 'k', verdict: 'supported',
        summary: '実装の返り値ミス', quote: '終了状態 2 を返すべき箇所で 1 を返す',
        support: [evId], basis: [evId], layer: '実装', added_findings: [],
        confirm: { verdict: 'agree', quote: '終了状態 2 を返すべき箇所で 1 を返す', reason: '妥当' },
      }],
      undecided: [], groups: null,
    })
    const n2 = cli('next', '--state', s.state)
    assert.equal(n2.stop, 'complete')
    return readContract(s.state, KIND.RETRO_ROUTES)
  }

  // 1 回目・2 回目: 実装（unit_impl）へ差し戻し
  const r1 = runCycle('E-c1')
  assert.equal(r1.routes[0].target, 'unit_impl')
  assert.equal(r1.routes[0].premise_refuted, false)

  const r2 = runCycle('E-c2')
  assert.equal(r2.routes[0].target, 'unit_impl')
  assert.equal(r2.routes[0].premise_refuted, false)

  // 3 回目: 差し戻しを書かず前提の問い（mode: 'premise', stage_label: 'premise_check'）を出す
  const ef3 = s.writeEvents('E-c3.json', [
    { id: 'E-c3', gate: 'audit:impl', kind: 'finding', text: '終了状態 2 を返すべき箇所で 1 を返す', layer: '実装', unit: 'U1' },
  ])
  const n3 = cli('next', '--state', s.state, '--events', ef3)
  assert.equal(n3.code, 0)
  assert.equal(n3.step, 'probe')
  assert.equal(n3.mode, 'premise')

  const pq = readContract(s.state, KIND.RETRO_QUERY, { file: n3.query_file })
  assert.equal(pq.stage_label, 'premise_check')
  assert.equal(pq.intents.length, 1)
  assert.deepEqual(pq.intents[0].verdicts, ['holds', 'refuted'])

  // 前提が退けられた（refuted）と答える
  s.putProbeAnswer(n3.answer_file, {
    schema: 1, bundle_id: n3.bundle_id,
    judgments: [{
      intent_id: 'I-prem-1', key: pq.intents[0].key, verdict: 'refuted',
      summary: '呼び出し元のラッパ仕様自体が終了状態 1 を要求しており実装だけでは直せない',
      quote: '終了状態 2 を返すべき箇所で 1 を返す',
      support: ['E-c3'], basis: ['E-c3'], added_findings: [],
      confirm: { verdict: 'agree', quote: '終了状態 2 を返すべき箇所で 1 を返す', reason: '前提は偽' },
    }],
    undecided: [], groups: null,
  })

  // import-probe でも取り込めることを確認し、次の next で上の層（設計 / unit_design）へエスカレーションされる
  const imp = cli('import-probe', '--state', s.state, '--bundle', n3.bundle_id)
  assert.equal(imp.code, 0)
  assert.equal(imp.mode, 'premise')

  const n4 = cli('next', '--state', s.state)
  assert.equal(n4.code, 0)
  assert.equal(n4.stop, 'complete')

  const r3 = readContract(s.state, KIND.RETRO_ROUTES)
  assert.equal(r3.routes[0].event_id, 'E-c3')
  assert.equal(r3.routes[0].layer, '設計')
  assert.equal(r3.routes[0].target, 'unit_design')
  assert.equal(r3.routes[0].premise_refuted, true)
  assert.ok(r3.routes[0].cause.includes('前提が退けられた'))
})

test('前提検証が unverifiable のときは holds に倒さず差し戻しを止めて human へ上げ、confirm.layer 訂正も反映する', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  for (const evId of ['U-c1', 'U-c2']) {
    const ef = s.writeEvents(`${evId}.json`, [
      { id: evId, gate: 'audit:impl', kind: 'finding', text: '同じ原因で落ち続ける実装エラー', layer: '実装', unit: 'U1' },
    ])
    const n1 = cli('next', '--state', s.state, '--events', ef)
    s.putProbeAnswer(n1.answer_file, {
      schema: 1, bundle_id: n1.bundle_id,
      judgments: [{
        intent_id: 'I-p-1', key: 'k', verdict: 'supported',
        summary: '実装ミス', quote: '同じ原因で落ち続ける実装エラー',
        support: [evId], basis: [evId], layer: '実装', added_findings: [],
        confirm: { verdict: 'agree', quote: '同じ原因で落ち続ける実装エラー', reason: '妥当', layer: '実装' },
      }],
      undecided: [], groups: null,
    })
    assert.equal(cli('next', '--state', s.state).stop, 'complete')
  }

  // 3 回目で premise 検証が unverifiable → human へエスカレーション（3 回目の unit_impl 差し戻しは出ない）
  const ef3 = s.writeEvents('U-c3.json', [
    { id: 'U-c3', gate: 'audit:impl', kind: 'finding', text: '同じ原因で落ち続ける実装エラー', layer: '実装', unit: 'U1' },
  ])
  const n3 = cli('next', '--state', s.state, '--events', ef3)
  assert.equal(n3.mode, 'premise')
  s.putProbeAnswer(n3.answer_file, {
    schema: 1, bundle_id: n3.bundle_id,
    judgments: [{
      intent_id: 'I-prem-1', key: 'k', verdict: 'holds',
      summary: '根拠不足で判定できなかった', quote: '',
      support: ['U-c3'], basis: ['U-c3'], added_findings: [],
      confirm: { verdict: 'unverifiable', quote: '', reason: '引用が本文に無い' },
    }],
    undecided: [], groups: null,
  })
  const n4 = cli('next', '--state', s.state)
  assert.equal(n4.stop, 'complete')
  const r3 = readContract(s.state, KIND.RETRO_ROUTES)
  assert.equal(r3.routes[0].target, 'human')
  assert.equal(r3.human.length, 1)
})

test('前提検証で holds + disagree および refuted + disagree は対称に undecided（human 送り）になる', (t) => {
  for (const verdict of ['holds', 'refuted']) {
    const s = setup(t)
    assert.equal(s.r.code, 0)
    const text = `disagree 検証用エラー (${verdict})`
    for (const evId of ['D-c1', 'D-c2']) {
      const ef = s.writeEvents(`${evId}.json`, [{ id: evId, gate: 'audit:impl', kind: 'finding', text, layer: '実装', unit: 'U1' }])
      const n1 = cli('next', '--state', s.state, '--events', ef)
      s.putProbeAnswer(n1.answer_file, {
        schema: 1, bundle_id: n1.bundle_id,
        judgments: [{
          intent_id: 'I-p-1', key: 'k', verdict: 'supported', summary: '実装ミス', quote: text,
          support: [evId], basis: [evId], layer: '実装', added_findings: [],
          confirm: { verdict: 'agree', quote: text, reason: '妥当', layer: '実装' },
        }],
        undecided: [], groups: null,
      })
      assert.equal(cli('next', '--state', s.state).stop, 'complete')
    }
    const ef3 = s.writeEvents('D-c3.json', [{ id: 'D-c3', gate: 'audit:impl', kind: 'finding', text, layer: '実装', unit: 'U1' }])
    const n3 = cli('next', '--state', s.state, '--events', ef3)
    assert.equal(n3.mode, 'premise')
    s.putProbeAnswer(n3.answer_file, {
      schema: 1, bundle_id: n3.bundle_id,
      judgments: [{
        intent_id: 'I-prem-1', key: 'k', verdict, summary: '判定役の結論', quote: text,
        support: ['D-c3'], basis: ['D-c3'], added_findings: [],
        confirm: { verdict: 'disagree', quote: text, reason: '確認役が反対した' },
      }],
      undecided: [], groups: null,
    })
    assert.equal(cli('next', '--state', s.state).stop, 'complete')
    const routes = readContract(s.state, KIND.RETRO_ROUTES)
    assert.equal(routes.routes[0].target, 'human', `${verdict} + disagree は human になる`)
    assert.equal(routes.routes[0].premise_refuted, false)
  }
})
