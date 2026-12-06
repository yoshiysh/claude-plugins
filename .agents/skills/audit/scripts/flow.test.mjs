// audit-run.js を使った通しテスト: plan → unit_verify → full_review → file → probe 問い/答え → 根拠の段・主張の種類・unverified・上の層 needs_input。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract, readLog } from '../../ledger/scripts/api.mjs'
import { cli, defaultFile, defaultPlan, defaultUnitVerify, putFile, setup } from './test-harness.mjs'

test('通し: plan → unit_verify → full_review → file → probe（名寄せ先行 → 残り＋束ね）→ complete、問いに呼ぶ側欄なし', async (t) => {
  const s = setup(t, {
    phase: 'impl',
    files: {
      'a.md': '# A\n\ntoken を発行する処理がある。\nエラー時に終了状態 1 を返す実装。\n',
      'b.md': '# B\n\nauth token を検証する処理がある。\n仕様ではエラー時に終了状態 2 を返す。\n',
    },
  })
  assert.equal(s.r.code, 0)

  const probeQueries = []
  const handlers = {
    file: ({ task }) => {
      const base = defaultFile(task)
      if (task.unit.id === 'a.md') {
        base.seen[0].answer = 'found'
        base.findings.push({
          lens: base.seen[0].lens,
          claim: 'エラー時の終了状態が仕様（2）と違い 1 になっている',
          quote: 'エラー時に終了状態 1 を返す実装。',
          obligation: 'AC1',
          confidence: 'high',
          severity: 'HIGH',
          layer: '実装',
          claim_kind: 'behavior',
          evidence_level: 2,
        })
        base.guarantees.push({ subject: 'token', quote: 'token を発行する処理がある。', confidence: 'high', obligation: 'G1' })
      } else {
        base.premises.push({ subject: 'auth token', quote: 'auth token を検証する処理がある。', confidence: 'high', obligation: 'G1' })
      }
      return base
    },
  }

  const res = await s.drive(handlers, {
    maxSteps: 12,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      probeQueries.push(q)
      // 呼ぶ側を示す欄が無いこと（INV-3）
      assert.equal('caller' in q, false)
      assert.equal('checked_by' in q, false)
      if (q.stage_label === 'alias') {
        assert.equal(q.group.enabled, false)
        return {
          schema: 1,
          bundle_id: q.bundle_id,
          judgments: q.intents.map((it) => ({
            intent_id: it.id, key: it.key, verdict: 'yes', summary: '同一の token を指す',
            quote: 'token を発行する処理がある。', support: [], added_findings: [], confirm: null,
          })),
          undecided: [],
          groups: null,
        }
      }
      assert.equal(q.group.enabled, true)
      const judgments = q.intents.map((it) => {
        if (it.kind === 'finding') {
          return {
            intent_id: it.id, key: it.key, verdict: 'keep', summary: '終了状態の不一致を確認',
            quote: 'エラー時に終了状態 1 を返す実装。', support: [], added_findings: [],
            confirm: { verdict: 'agree', quote: 'エラー時に終了状態 1 を返す実装。', reason: '本文と一致', claim_kind: 'behavior', evidence_level: 2 },
          }
        }
        if (it.kind === 'subject') {
          return { intent_id: it.id, key: it.key, verdict: 'consistent', summary: '整合している', quote: 'token を発行する処理がある。', support: [], added_findings: [], confirm: null }
        }
        if (it.kind === 'premise') {
          return { intent_id: it.id, key: it.key, verdict: 'satisfied', summary: '保証がある', quote: 'token を発行する処理がある。', support: [], added_findings: [], confirm: null }
        }
        return { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えられている', quote: 'token を発行する処理がある。', support: it.related, added_findings: [], confirm: null }
      })
      const findingFactIds = q.intents.filter((it) => it.kind === 'finding').flatMap((it) => it.basis)
      return {
        schema: 1,
        bundle_id: q.bundle_id,
        judgments,
        undecided: [],
        groups: { groups: [{ id: '1', layer: '実装', root_cause: '終了状態コードの不一致', keys: findingFactIds }], unassigned: [] },
      }
    },
  })

  assert.equal(res.stop.stop, 'complete')
  assert.deepEqual(probeQueries.map((q) => q.stage_label), ['alias', 'global'])

  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.findings.confirmed.length, 1)
  const f = st.findings.confirmed[0]
  assert.equal(f.claim_kind, 'behavior')
  assert.equal(f.evidence_level, 2)
  assert.equal(f.unverified, true, '振る舞いの主張で段 3 以下は未実証（unverified: true）')
  assert.equal(st.groups.length, 1)
  assert.equal(st.groups[0].id, 'G1-1')
})

test('確認役の訂正・doc_mismatch の unverified: false・上の層（要求）の指摘による needs_input と answer', async (t) => {
  const s = setup(t, { phase: 'design' })
  const res1 = await s.drive({
    full_review: () => ({
      findings: [{
        claim: '仕様文書の要件記述が曖昧',
        locations: [{ unit: 'doc.md', quote: 'エラー時に終了状態 2 を返す。' }],
        obligation: 'AC1',
        confidence: 'high',
        severity: 'HIGH',
        layer: '要求',
        claim_kind: 'behavior',
        evidence_level: 2,
      }],
      references: [],
    }),
  }, {
    maxSteps: 10,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      const findingIds = q.intents.filter((it) => it.kind === 'finding').flatMap((it) => it.basis)
      return {
        schema: 1,
        bundle_id: q.bundle_id,
        judgments: q.intents.map((it) => {
          if (it.kind === 'finding') {
            return {
              intent_id: it.id, key: it.key, verdict: 'keep', summary: '文書の食い違い',
              quote: 'エラー時に終了状態 2 を返す。', support: [], added_findings: [],
              // 確認役が behavior → doc_mismatch、段 3 に訂正
              confirm: { verdict: 'agree', quote: 'エラー時に終了状態 2 を返す。', reason: '文書上の記述の問題', claim_kind: 'doc_mismatch', evidence_level: 3 },
            }
          }
          return { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: 'エラー時に終了状態 2 を返す。', support: it.related, added_findings: [], confirm: null }
        }),
        undecided: [],
        groups: { groups: [{ id: '1', layer: '要求', root_cause: '要件の曖昧さ', keys: findingIds }], unassigned: [] },
      }
    },
  })

  assert.equal(res1.stop.stop, 'needs_input')
  const st1 = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-design.json' })
  assert.equal(st1.findings.confirmed.length, 1)
  assert.equal(st1.findings.confirmed[0].claim_kind, 'doc_mismatch')
  assert.equal(st1.findings.confirmed[0].evidence_level, 3)
  assert.equal(st1.findings.confirmed[0].unverified, false, '文書の食い違いは段 2〜3 で必須欠陥（unverified: false）')

  // 上の層の群と指摘に answer すると complete になり判断ログに残る
  for (const q of res1.stop.questions) {
    const a = cli('answer', '--state', s.state, '--id', q.id, '--text', '確認した。仕様はこのままとする')
    assert.equal(a.code, 0)
  }
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete')
  assert.ok(readLog(s.state).some((r) => r.kind === 'answer' && r.skill === 'audit'))
})

test('unit_verify で no が出ると plan_defects で計画やり直しになり、no_target で target_gaps の needs_input になる', async (t) => {
  const s = setup(t)
  let verifyCount = 0
  const res = await s.drive({
    plan: ({ inputs }) => {
      const p = defaultPlan(inputs)
      if (inputs.defects && inputs.defects.length) {
        p.defect_responses = inputs.defects.map((d) => ({ defect_index: d.index, action: 'no_target', reason: '対象ファイルに該当記述が無い' }))
      }
      return p
    },
    unit_verify: ({ inputs }) => {
      verifyCount += 1
      const v = defaultUnitVerify(inputs)
      if (verifyCount === 1) {
        const q3 = v.lenses[0].answers.find((a) => a.question === 'Q3')
        q3.answer = 'no'
      }
      return v
    },
  }, { maxSteps: 6 })

  assert.equal(res.stop.stop, 'needs_input')
  assert.ok(res.stop.questions.some((q) => q.id === 'P1'))
})

test('full_review で evidence_level 4 や guarantees を書くと拒否される', async (t) => {
  const s = setup(t)
  const log = []
  const res = await s.drive({
    full_review: () => ({
      findings: [{
        claim: '実行したと偽る',
        locations: [{ unit: 'doc.md', quote: 'エラー時に終了状態 2 を返す。' }],
        obligation: 'AC1',
        confidence: 'high',
        severity: 'HIGH',
        layer: '実装',
        claim_kind: 'behavior',
        evidence_level: 4,
      }],
      references: [],
    }),
  }, { maxSteps: 6, log, onProbe: () => null })

  const frSubmits = log.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  assert.ok(frSubmits.length >= 1)
  assert.equal(frSubmits[0].ok, false)
  assert.ok(frSubmits[0].problems.some((p) => p.includes('evidence_level')))
  assert.ok(res.probe || res.stop)
})

test('M2/M4: probe 待ち中に対象が変わると pending_bundle を破棄して読み直し、--link 静的検査事実が判定の obligation/layer で確定する', async (t) => {
  const s = setup(t, {
    phase: 'design',
    args: ['--link', 'U\\d+'],
    files: { 'doc.md': '# 仕様\n\n定義は U1 と U3。範囲参照 U1〜U3 を満たす。\n' },
  })
  assert.equal(s.r.code, 0)

  // probe 待ちで止める
  const r1 = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  assert.equal(r1.probe.step, 'probe')

  // probe 待ち中に対象ファイルを書き換える → 次の next で pending_bundle が破棄され再読から進む
  putFile(s.repo, 'doc.md', '# 仕様\n\n定義は U1 と U3。改訂版で範囲参照 U1〜U3 を満たす。\n')

  const r2 = await s.drive({}, {
    maxSteps: 10,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      const staticIntents = q.intents.filter((it) => it.kind === 'finding')
      assert.equal(staticIntents.length, 1)
      return {
        schema: 1,
        bundle_id: q.bundle_id,
        judgments: q.intents.map((it) => {
          if (it.kind === 'finding') {
            return {
              intent_id: it.id, key: it.key, verdict: 'keep', summary: 'U2 が未定義',
              quote: 'U1〜U3', support: [], obligation: 'AC1', layer: '詳細設計', added_findings: [], confirm: null,
            }
          }
          return { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: '定義は U1 と U3。', support: it.related, added_findings: [], confirm: null }
        }),
        undecided: [],
        groups: { groups: [{ id: '1', layer: '詳細設計', root_cause: '参照 ID の欠落', keys: staticIntents.flatMap((it) => it.basis) }], unassigned: [] },
      }
    },
  })
  assert.equal(r2.stop.stop, 'complete')
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-design.json' })
  assert.equal(st.findings.confirmed.length, 1)
  assert.equal(st.findings.confirmed[0].origin, 'static')
  assert.equal(st.findings.confirmed[0].obligation, 'AC1')
  assert.equal(st.findings.confirmed[0].layer, '詳細設計')
  assert.equal(st.findings.confirmed[0].unverified, false)
})
