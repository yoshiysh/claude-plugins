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

// 設計文書 docs/design/prd-spec-split.md の未確認の前提 17: 前提確認の probe は同じ原因の鍵で 2 回差し戻した後に限り、1 回の retro につき高々 1 回。
// 答えを取り込んだ後の同じ鍵の出来事は、前提の問いも原因探索の問いも出さず、答えに応じた層（holds は実装、refuted は設計）か human へ返す。
const PREMISE_ONCE = [
  ['holds', { verdict: 'holds', confirm: 'agree' }, { target: 'unit_impl', layer: '実装', premise_refuted: false }],
  ['refuted', { verdict: 'refuted', confirm: 'agree' }, { target: 'unit_design', layer: '設計', premise_refuted: true }],
  ['判定できない（確認役が unverifiable）', { verdict: 'holds', confirm: 'unverifiable' }, { target: 'human', layer: '実装', premise_refuted: false }],
]
for (const [name, answer, expected] of PREMISE_ONCE) {
  test(`前提の確認は 2 回の差し戻しの後に 1 回だけ: ${name}なら、続く同じ鍵の出来事は前提を問い直さず ${expected.target} へ返す`, (t) => {
    const s = setup(t)
    assert.equal(s.r.code, 0)
    const text = '終了状態 2 を返すべき箇所で 1 を返す'
    const event = (id) => s.writeEvents(`${id}.json`, [{ id, gate: 'audit:impl', kind: 'finding', text, layer: '実装', unit: 'U1' }])

    // (a) 1 回目・2 回目の差し戻しまでは前提の問いを出さない（原因探索の問いだけ）。
    for (const id of ['P-c1', 'P-c2']) {
      const n1 = cli('next', '--state', s.state, '--events', event(id))
      assert.equal(n1.code, 0)
      assert.equal(n1.step, 'probe')
      assert.equal(n1.mode, 'retro', `${id} で前提の問いが出た`)
      s.putProbeAnswer(n1.answer_file, {
        schema: 1, bundle_id: n1.bundle_id,
        judgments: [{
          intent_id: 'I-p-1', key: 'k', verdict: 'supported', summary: '実装の返り値ミス', quote: text,
          support: [id], basis: [id], layer: '実装', added_findings: [],
          confirm: { verdict: 'agree', quote: text, reason: '妥当' },
        }],
        undecided: [], groups: null,
      })
      const n2 = cli('next', '--state', s.state)
      assert.equal(n2.stop, 'complete')
      assert.equal(readContract(s.state, KIND.RETRO_ROUTES).routes[0].target, 'unit_impl')
    }

    // (b) 3 回目で前提の問いが 1 回出る。
    const n3 = cli('next', '--state', s.state, '--events', event('P-c3'))
    assert.equal(n3.code, 0)
    assert.equal(n3.step, 'probe')
    assert.equal(n3.mode, 'premise')
    const pq = readContract(s.state, KIND.RETRO_QUERY, { file: n3.query_file })
    s.putProbeAnswer(n3.answer_file, {
      schema: 1, bundle_id: n3.bundle_id,
      judgments: [{
        intent_id: 'I-prem-1', key: pq.intents[0].key, verdict: answer.verdict, summary: '前提の判定', quote: text,
        support: ['P-c3'], basis: ['P-c3'], added_findings: [],
        confirm: { verdict: answer.confirm, quote: text, reason: '確認' },
      }],
      undecided: [], groups: null,
    })
    const n4 = cli('next', '--state', s.state)
    assert.equal(n4.code, 0)
    assert.equal(n4.stop, 'complete')
    const r3 = readContract(s.state, KIND.RETRO_ROUTES)
    assert.deepEqual([r3.routes[0].event_id, r3.routes[0].target], ['P-c3', expected.target])

    // 同じ retro の続く next: 同じ原因の鍵の出来事が 2 回続いても、前提の問いも原因探索の問いも出さずに routes を書く。
    for (const id of ['P-c4', 'P-c5']) {
      const n5 = cli('next', '--state', s.state, '--events', event(id))
      assert.equal(n5.code, 0)
      assert.notEqual(n5.step, 'probe', `${id} で問い（${n5.mode}）が再び出た`)
      assert.equal(n5.stop, 'complete')
      const r = readContract(s.state, KIND.RETRO_ROUTES)
      assert.equal(r.routes.length, 1)
      assert.deepEqual(
        { event_id: r.routes[0].event_id, target: r.routes[0].target, layer: r.routes[0].layer, premise_refuted: r.routes[0].premise_refuted },
        { event_id: id, ...expected },
      )
    }
  })
}

// ---------------- 再発を止める提案と司令塔の判断の出来事（#332） ----------------

const FINDING = {
  id: 'F1', ids: ['F1'], verdict: 'keep', claim: '終了状態の返り値が仕様と異なる', quote: '終了状態 1 を返す実装になっている',
  layer: '実装', obligation: 'AC1', severity: 'HIGH', confidence: 'high', origin: 'file', provenance: null,
  claim_kind: 'doc_mismatch', evidence_level: 1, paths: ['src/app.mjs'], groups: ['G1'], unverified: false, restored: false, dropped: false,
}
const FID = 'audit:impl:c1:F1'
const judgment = (extra = {}) => ({
  intent_id: 'I-p-1', key: 'k1', verdict: 'supported', summary: '返り値の型が定義されていない', quote: '終了状態の返り値が仕様と異なる',
  support: [FID], basis: [FID], layer: '実装', added_findings: [], confirm: { verdict: 'agree', quote: '終了状態の返り値が仕様と異なる', reason: '妥当' }, ...extra,
})
const answerOf = (bundle, judgments) => ({ schema: 1, bundle_id: bundle, judgments, undecided: [], groups: null })
const PREV = { level: 'type', proposal: '終了状態を列挙型にして不正な値を書けなくする', evidence_event: FID, why_not_higher: '構造では所有者を 1 つにできない', deep_dig: false, cheap_signal: null }
const auditOnly = (t, extra = {}) => setup(t, { auditStatuses: [auditStatusFixture({ phase: 'impl', cycle: 1, confirmed: [FINDING] })], ...extra })

test('問いは prevention_guide を載せ、probe の prevention は routes の prevent に載る（target は足さない）。層の順と過去の出来事の根拠つき', (t) => {
  const s = auditOnly(t)
  const n1 = cli('next', '--state', s.state)
  const q = readContract(s.state, KIND.RETRO_QUERY, { file: n1.query_file })
  assert.match(q.prevention_guide, /structure/)
  assert.match(q.prevention_guide, /lint/)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ prevention: PREV })]))
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete', JSON.stringify(n2))
  const routes = readContract(s.state, KIND.RETRO_ROUTES)
  assert.deepEqual(routes.routes.map((r) => r.target), ['unit_impl'], '提案は戻し先を増やさない')
  assert.equal(routes.prevent.length, 1)
  const [p] = routes.prevent
  assert.deepEqual([p.event_id, p.level, p.proposal, p.evidence_event, p.recurrences], [FID, 'type', PREV.proposal, FID, 0])
  assert.equal(p.why_not_higher, PREV.why_not_higher)
  assert.equal(p.cheap_signal, null)
  assert.equal(p.basis.length, 1, '提案は受理した原因の事実を根拠にする')
})

test('深掘りが要った原因は cheap_signal つきの提案が載り、無ければ提案だけ採らず（原因は取り込む）notes に理由を出す', (t) => {
  const s = auditOnly(t)
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ prevention: { ...PREV, level: 'structure', why_not_higher: null, deep_dig: true, cheap_signal: '終了状態を 1 行出す' } })]))
  assert.equal(cli('next', '--state', s.state).stop, 'complete')
  assert.equal(readContract(s.state, KIND.RETRO_ROUTES).prevent[0].cheap_signal, '終了状態を 1 行出す')
  const s2 = auditOnly(t)
  const m1 = cli('next', '--state', s2.state)
  s2.putProbeAnswer(m1.answer_file, answerOf(m1.bundle_id, [judgment({ prevention: { ...PREV, deep_dig: true, cheap_signal: null } })]))
  assert.equal(cli('next', '--state', s2.state).stop, 'complete', '不正な提案があっても取り込みは止まらない')
  const r2 = readContract(s2.state, KIND.RETRO_ROUTES)
  assert.deepEqual(r2.prevent, [])
  assert.deepEqual(r2.routes.map((r) => r.target), ['unit_impl'], '原因の差し戻しは変わらない')
  assert.ok(r2.notes.some((n) => n.includes('再発を止める提案を採らなかった') && n.includes('cheap_signal')), r2.notes.join('/'))
})

test('prevention の過去の出来事（evidence_event）が問いの出来事・判断の外なら、提案だけ採らず原因は取り込む（取り込みが止まって戻れなくならない）', (t) => {
  const s = auditOnly(t)
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ prevention: { ...PREV, evidence_event: 'E99' } })]))
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete', JSON.stringify(n2))
  const routes = readContract(s.state, KIND.RETRO_ROUTES)
  assert.deepEqual(routes.prevent, [])
  assert.deepEqual(routes.routes.map((r) => r.target), ['unit_impl'])
  assert.ok(routes.notes.some((n) => n.includes('evidence_event') && n.includes('E99')), routes.notes.join('/'))
})

test('退けられた・確認が agree でない判定の prevention は載せない', (t) => {
  const s = auditOnly(t)
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ verdict: 'refuted', prevention: PREV })]))
  assert.equal(cli('next', '--state', s.state).stop, 'complete')
  assert.deepEqual(readContract(s.state, KIND.RETRO_ROUTES).prevent, [])
})

const MODE_EVENT = { id: 'E1', cycle: 1, stage: 'decision', kind: 'decision_mode', text: 'mode=review を選んだ', ref: null, unit: null }
const DID = 'loom:c1:E1'

test('司令塔の判断（loom の status の decision_ の出来事）が集まり、悪かった出来事の事実に添えて probe に渡る。判断でない loom の出来事は集めない', (t) => {
  const s = auditOnly(t, { loomEvents: [MODE_EVENT, { id: 'E2', cycle: 1, stage: 'x', kind: 'agent_missing', text: '返らなかった', ref: null, unit: null }] })
  assert.equal(s.r.collected, 1, '悪かった出来事は監査の指摘 1 件だけ（判断と loom の失敗は数えない）')
  assert.equal(s.r.decisions, 1)
  const n1 = cli('next', '--state', s.state)
  const q = readContract(s.state, KIND.RETRO_QUERY, { file: n1.query_file })
  const d = q.facts.find((f) => f.type === 'decision')
  assert.deepEqual([d.id, d.origin, d.claim], [DID, 'loom', 'mode=review を選んだ'])
  assert.equal(q.facts.filter((f) => f.type === 'event').length, 1)
  assert.match(q.plan_guide, /判断/)
})

test('E2E: 判断の誤り（mode の選び違い）が原因なら層は進め方で notes に行き、routes の decisions に判断の id が載る（差し戻しは増えない）', (t) => {
  const s = auditOnly(t, { loomEvents: [MODE_EVENT] })
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ summary: '更新の依頼なのに review を選んだ', basis: [FID, DID], layer: '進め方', support: [FID, DID] })]))
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete')
  const routes = readContract(s.state, KIND.RETRO_ROUTES)
  const [r] = routes.routes
  assert.deepEqual([r.layer, r.target, r.decisions], ['進め方', 'notes', [DID]])
  assert.equal(routes.notes.length, 1)
  assert.match(routes.notes[0], /mode=review を選んだ/)
})

test('判断の事実を含んでも原因の層が進め方でなければ、層のとおり差し戻し、decisions だけ添える', (t) => {
  const s = auditOnly(t, { loomEvents: [MODE_EVENT] })
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ basis: [FID, DID], support: [FID, DID] })]))
  assert.equal(cli('next', '--state', s.state).stop, 'complete')
  const [r] = readContract(s.state, KIND.RETRO_ROUTES).routes
  assert.deepEqual([r.target, r.decisions], ['unit_impl', [DID]])
})

test('prevention は判断の id も過去の出来事にできる（判断の誤りの再発を止める提案）', (t) => {
  const s = auditOnly(t, { loomEvents: [MODE_EVENT] })
  const n1 = cli('next', '--state', s.state)
  s.putProbeAnswer(n1.answer_file, answerOf(n1.bundle_id, [judgment({ basis: [FID, DID], layer: '進め方', prevention: { ...PREV, level: 'structure', why_not_higher: null, evidence_event: DID, proposal: 'mode を依頼文から決める分類を scripts に置く' } })]))
  assert.equal(cli('next', '--state', s.state).stop, 'complete')
  assert.equal(readContract(s.state, KIND.RETRO_ROUTES).prevent[0].evidence_event, DID)
})
