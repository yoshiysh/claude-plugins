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
          layer: 'impl',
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
        groups: { groups: [{ id: '1', layer: 'impl', root_cause: '終了状態コードの不一致', keys: findingFactIds }], unassigned: [] },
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

test('確認役の訂正・doc_mismatch の unverified: false・上の層（goal）の指摘による needs_input と answer', async (t) => {
  const s = setup(t, { phase: 'design' })
  const res1 = await s.drive({
    full_review: () => ({
      findings: [{
        claim: '仕様文書の要件記述が曖昧',
        locations: [{ unit: 'doc.md', quote: 'エラー時に終了状態 2 を返す。' }],
        obligation: 'AC1',
        confidence: 'high',
        severity: 'HIGH',
        layer: 'goal',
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
        groups: { groups: [{ id: '1', layer: 'goal', root_cause: '要件の曖昧さ', keys: findingIds }], unassigned: [] },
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

test('full_review で evidence_level 4 と guarantees をそれぞれ拒否し、上限到達時に full_review_failed の出来事を残す', async (t) => {
  const s1 = setup(t)
  const log1 = []
  await s1.drive({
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
  }, { maxSteps: 6, log: log1, onProbe: () => null })
  const fr1 = log1.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  assert.ok(fr1.length >= 1)
  assert.equal(fr1[0].ok, false)
  assert.ok(fr1[0].problems.some((p) => p.includes('evidence_level')))

  const s2 = setup(t)
  const log2 = []
  await s2.drive({
    full_review: () => ({ findings: [], references: [], guarantees: [] }),
  }, { maxSteps: 6, log: log2, onProbe: () => null })
  const fr2 = log2.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  assert.ok(fr2.length >= 1)
  assert.equal(fr2[0].ok, false)
  assert.ok(fr2[0].problems.some((p) => p.includes('guarantees')))
  const st2 = cli('status', '--state', s2.state)
  assert.equal(st2.full_review.state, 'failed')
  assert.equal(st2.full_review.cause, 'rejected')
  assert.ok(st2.events.some((e) => e.kind === 'full_review_failed'))
})

test('M2/M4/#9: 破棄前の答えが残った状態で対象が変わっても別 bundle_id になり古い答えを取り込まず、--link 静的検査事実が確定する', async (t) => {
  const s = setup(t, {
    phase: 'design',
    args: ['--link', 'U\\d+'],
    files: { 'doc.md': '# 仕様\n\n定義は U1 と U3。範囲参照 U1〜U3 を満たす。\n' },
  })
  assert.equal(s.r.code, 0)

  // probe 待ちで止め、破棄前の古い答えを書いておく
  const r1 = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  assert.equal(r1.probe.step, 'probe')
  s.putAnswer(r1.probe.answer_file, { schema: 1, bundle_id: r1.probe.bundle_id, judgments: [], undecided: [], groups: null })

  // 対象ファイルを書き換える → pending_bundle が破棄され、再読後に別 bundle_id が発行される
  putFile(s.repo, 'doc.md', '# 仕様\n\n定義は U1 と U3。改訂版で範囲参照 U1〜U3 を満たす。\n')

  let secondBundleId = null
  const r2 = await s.drive({}, {
    maxSteps: 10,
    onProbe: (n) => {
      secondBundleId = n.bundle_id
      assert.notEqual(n.bundle_id, r1.probe.bundle_id, '破棄後は別の bundle_id になる')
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
              quote: 'U1〜U3', support: [], obligation: 'AC1', layer: 'design', added_findings: [], confirm: null,
            }
          }
          return { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: '定義は U1 と U3。', support: it.related, added_findings: [], confirm: null }
        }),
        undecided: [],
        groups: { groups: [{ id: '1', layer: 'design', root_cause: '参照 ID の欠落', keys: staticIntents.flatMap((it) => it.basis) }], unassigned: [] },
      }
    },
  })
  assert.ok(secondBundleId)
  assert.equal(r2.stop.stop, 'complete')
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-design.json' })
  assert.equal(st.findings.confirmed.length, 1)
  assert.equal(st.findings.confirmed[0].origin, 'static')
  assert.equal(st.findings.confirmed[0].obligation, 'AC1')
  assert.equal(st.findings.confirmed[0].layer, 'design')
  assert.equal(st.findings.confirmed[0].unverified, false)
})

test('#13/#8: import-probe・references・restored（drop→disagree）・unverifiable（needs_input）・undecided と任意欄の省略を通す', async (t) => {
  const s = setup(t, { phase: 'impl' })
  const r1 = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      base.seen[0].answer = 'found'
      base.findings.push(
        { lens: base.seen[0].lens, claim: 'drop を確認が disagree で復活させる指摘', quote: 'エラー時に終了状態 2 を返す。', obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2 },
        { lens: base.seen[0].lens, claim: '確認が unverifiable になる指摘', quote: '実装は src/app.mjs にある。', obligation: 'G1', confidence: 'medium', severity: 'MEDIUM', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2 },
      )
      base.references.push({ claim: '義務外の気づき', quote: '実装は src/app.mjs にある。' })
      return base
    },
  }, { maxSteps: 6, onProbe: () => null })
  assert.equal(r1.probe.step, 'probe')

  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r1.probe.query_file })
  const findings = q.intents.filter((it) => it.kind === 'finding')
  const goals = q.intents.filter((it) => it.kind === 'goal')
  const restoredIt = findings.find((it) => q.facts.find((f) => f.id === it.basis[0]).claim.includes('復活'))
  const unverifIt = findings.find((it) => q.facts.find((f) => f.id === it.basis[0]).claim.includes('unverifiable'))

  // confirm の claim_kind・evidence_level を省略した答え（#8）を import-probe で明示的に取り込む
  s.putAnswer(r1.probe.answer_file, {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: [
      {
        intent_id: restoredIt.id, key: restoredIt.key, verdict: 'drop', summary: '落とす', quote: 'エラー時に終了状態 2 を返す。', support: [], added_findings: [],
        confirm: { verdict: 'disagree', quote: 'エラー時に終了状態 2 を返す。', reason: '本文に反するので復活' },
      },
      {
        intent_id: unverifIt.id, key: unverifIt.key, verdict: 'drop', summary: '落とす', quote: '実装は src/app.mjs にある。', support: [], added_findings: [],
        confirm: { verdict: 'unverifiable', quote: '実装は src/app.mjs にある。', reason: '検証不能' },
      },
      { intent_id: goals[0].id, key: goals[0].key, verdict: 'supported', summary: '支えあり', quote: 'エラー時に終了状態 2 を返す。', support: goals[0].related, added_findings: [], confirm: null },
    ],
    undecided: [{ intent_id: goals[1].id, key: goals[1].key, reason: '試行上限で判定できなかった' }],
    groups: { groups: [{ id: '1', layer: 'impl', root_cause: '復活した欠陥', keys: restoredIt.basis }], unassigned: [] },
  })

  const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 0)
  assert.equal(imp.bundle_id, q.bundle_id)

  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input', 'unverifiable が残るので needs_input')
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.findings.confirmed.length, 1)
  assert.equal(st.findings.confirmed[0].restored, true)
  assert.equal(st.findings.unverifiable.length, 1)
  assert.equal(st.references.length, 1)
  assert.equal(st.undecided.length, 1)
  assert.equal(st.undecided[0].id, goals[1].id)
})

test('#6: max_cycles に達すると stop: limit で止まり、config --max-cycles で再開できる', async (t) => {
  const s = setup(t, { phase: 'design', args: ['--max-cycles', '1'] })
  const r = await s.drive({}, {
    maxSteps: 10,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      // 1 件だけ返して残りを開いたままにする → 次の周へ進み max_cycles=1 で limit 停止
      const first = q.intents[0]
      return {
        schema: 1,
        bundle_id: q.bundle_id,
        judgments: [{ intent_id: first.id, key: first.key, verdict: 'supported', summary: '支えあり', quote: 'エラー時に終了状態 2 を返す。', support: first.related, added_findings: [], confirm: null }],
        undecided: [],
        groups: null,
      }
    },
  })
  assert.equal(r.stop.stop, 'limit')
  assert.match(r.stop.reasons[0], /周の上限/)

  const cfg = cli('config', '--state', s.state, '--max-cycles', '3')
  assert.equal(cfg.code, 0)
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.step, 'probe')
})

// ---------------- #361 S8 ----------------
const S8_QUOTE = 'エラー時に終了状態 2 を返す。'
const s8Finding = (task) => {
  const base = defaultFile(task)
  base.seen[0].answer = 'found'
  base.seen[0].quote = S8_QUOTE
  base.findings.push({ lens: base.seen[0].lens, claim: '終了状態の記述が目標と食い違う', quote: S8_QUOTE, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2 })
  return base
}
// 指摘を verdict（keep・drop）と confirm で判じ、目標は supported、群は確定する指摘だけで 1 つ。
const s8Answer = (q, { verdict = 'keep', confirm = null, grouped = true } = {}) => {
  const fids = q.intents.filter((it) => it.kind === 'finding').flatMap((it) => it.basis)
  return {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => (it.kind === 'finding'
      ? { intent_id: it.id, key: it.key, verdict, summary: '判じた', quote: S8_QUOTE, support: [], added_findings: [], confirm }
      : { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: S8_QUOTE, support: it.related, added_findings: [], confirm: null })),
    undecided: [],
    groups: q.group.enabled && grouped && fids.length ? { groups: [{ id: '1', layer: 'impl', root_cause: '終了状態の記述', keys: fids }], unassigned: [] } : null,
  }
}

test('完了の条件 (b)・前提 16・18: 検証不能の指摘に answer を流すと、同じ stateDir の next で needs_input が消えて complete になり、status に paths・layer つきで残る', async (t) => {
  const s = setup(t, { phase: 'impl' })
  const r1 = await s.drive({ file: ({ task }) => s8Finding(task) }, {
    maxSteps: 10,
    onProbe: (n) => s8Answer(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), { verdict: 'drop', confirm: { verdict: 'unverifiable', quote: S8_QUOTE, reason: '本文だけでは確かめられない' }, grouped: false }),
  })
  assert.equal(r1.stop.stop, 'needs_input', JSON.stringify(r1.stop))
  const st1 = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st1.findings.confirmed.length, 0)
  assert.equal(st1.findings.unverifiable.length, 1)
  const u = st1.findings.unverifiable[0]
  assert.deepEqual(r1.stop.questions.map((q) => q.id), [u.id])

  const a = cli('answer', '--state', s.state, '--id', u.id, '--text', '検証できないまま受け入れる')
  assert.equal(a.code, 0, JSON.stringify(a))
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.stop, 'complete', JSON.stringify(n2))
  assert.deepEqual(n2.questions, [])

  const st2 = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st2.stopped.stop, 'complete')
  assert.equal(st2.findings.unverifiable.length, 1, '答えた検証不能の指摘が一覧から消えた')
  const v = st2.findings.unverifiable[0]
  assert.equal(v.id, u.id)
  assert.deepEqual(v.paths, ['doc.md'])
  assert.equal(v.layer, 'impl')
  assert.equal(v.dropped, true)
})

test('前提 13: --repo の外の対象（単位キーが ../ で始まる）で、ファイルの段・probe・complete まで通る', async (t) => {
  const s = setup(t, { phase: 'impl', files: { '../outside/spec.md': '# 仕様\n\nエラー時に終了状態 2 を返す。\n' } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const st0 = cli('status', '--state', s.state)
  assert.deepEqual(st0.units.map((x) => x.id), ['../outside/spec.md'])
  const res = await s.drive({ file: ({ task }) => s8Finding(task) }, {
    maxSteps: 10,
    onProbe: (n) => s8Answer(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })),
  })
  assert.equal(res.stop.stop, 'complete', JSON.stringify(res.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.coverage.seen, 1)
  assert.equal(st.findings.confirmed.length, 1)
  assert.deepEqual(st.findings.confirmed[0].paths, ['../outside/spec.md'])
})

test('前提 19・21: 1 文書の通しで、audit 1 回の起動は Workflow 1 回（4 役）と probe 1 束', async (t) => {
  const s = setup(t, { phase: 'impl' })
  const bundles = []
  const res = await s.drive({ file: ({ task }) => s8Finding(task) }, {
    maxSteps: 10,
    onProbe: (n) => { const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }); bundles.push(q.stage_label); return s8Answer(q) },
  })
  assert.equal(res.stop.stop, 'complete')
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-impl.json' })
  assert.equal(st.calls.length, 1, 'plan・unit_verify・全文レビュー・file は 1 回の Workflow の波として連なる')
  assert.equal(st.calls[0].agents, 4)
  assert.deepEqual(bundles, ['global'], 'alias の名寄せが無いときは global の 1 束で群も束ねる')
  assert.deepEqual(st.metrics.role_agents.map((r) => [r.role, r.count, r.failed]), [['file_reader', 1, 0], ['full_reviewer', 1, 0], ['planner', 1, 0], ['unit_verifier', 1, 0]])
  assert.equal(st.agents_total, 4)
})
