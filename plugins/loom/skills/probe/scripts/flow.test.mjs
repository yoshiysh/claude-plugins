import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, putFile, seededQuery, setup, unseededQuery } from './test-harness.mjs'

test('意図ありの束: plan を起動せず exam → confirm → group で answer-<id>.json を書く', async (t) => {
  const s = setup(t, { owner: 'audit' })
  assert.equal(s.r.code, 0)
  assert.equal(s.r.seeded, true)

  const seenKinds = []
  const r = await s.drive({
    exam: ({ inputs }) => {
      seenKinds.push('exam')
      assert.equal(inputs.intent.id, 'I1')
      return {
        verdict: 'keep',
        summary: '終了状態 1 の実装が仕様 2 と食い違っている',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        support: ['F1'],
        added_findings: [],
      }
    },
    confirm: () => {
      seenKinds.push('confirm')
      return {
        verdict: 'agree',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        reason: '本文の記述と一致する',
      }
    },
    group: ({ inputs }) => {
      seenKinds.push('group')
      assert.deepEqual(inputs.keys, ['F1'])
      return { groups: [{ id: 'G1', layer: '実装', root_cause: '終了状態の不一致', keys: ['F1'] }], unassigned: [] }
    },
  })

  assert.equal(r.stop.stop, 'complete')
  assert.equal(r.stop.answer_file, `answer-${s.query.bundle_id}.json`)
  assert.deepEqual(seenKinds, ['exam', 'confirm', 'group'])

  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.bundle_id, s.query.bundle_id)
  assert.equal(ans.judgments.length, 1)
  assert.equal(ans.judgments[0].verdict, 'keep')
  assert.equal(ans.judgments[0].confirm.verdict, 'agree')
  assert.equal(ans.groups.groups.length, 1)
  assert.deepEqual(ans.groups.groups[0].keys, ['F1'])
})

test('意図なしの束: probe_planner が仮説を立て exam → confirm を経て収束する', async (t) => {
  const s = setup(t, { owner: 'retro', query: () => unseededQuery() })
  assert.equal(s.r.code, 0)
  assert.equal(s.r.seeded, false)

  const seenKinds = []
  const r = await s.drive({
    plan: ({ inputs }) => {
      seenKinds.push('plan')
      assert.equal(inputs.facts[0].id, 'E1')
      return {
        intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している', layer: '実装' }],
      }
    },
    exam: () => {
      seenKinds.push('exam')
      return {
        verdict: 'supported',
        summary: 'エラー分岐の返り値が 1 になっていた',
        quote: '終了状態 2 の仕様に対して 1 を返した',
        support: ['E1'],
        layer: '実装',
        added_findings: [],
      }
    },
    confirm: () => {
      seenKinds.push('confirm')
      return {
        verdict: 'agree',
        quote: '終了状態 2 の仕様に対して 1 を返した',
        reason: '根拠と一致する',
        layer: '実装',
      }
    },
  })

  assert.equal(r.stop.stop, 'complete')
  assert.deepEqual(seenKinds, ['plan', 'exam', 'confirm'])
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments.length, 1)
  assert.equal(ans.judgments[0].verdict, 'supported')
  assert.deepEqual(ans.judgments[0].basis, ['E1'])
})

test('bundle_cap 半減（2 件の束で 0 提出 → 試行増やさず上限半減）と単独実行（--query）', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, {
      bundle_id: 'b-halve',
      group: { enabled: false, guide: '', schema_hint: '{}' },
      intents: [
        {
          id: 'I1', key: 'k1', kind: 'finding', guide: 'g1', verdicts: ['keep', 'drop'],
          verify: { mode: 'none', confirm_guide: null },
          basis: ['F1'], related: [], omitted: 0, omitted_ids: [], omitted_more: 0,
          same_location: [], obligation: null, readable_files: [{ id: 'U1', file: doc, start: 1, end: 5 }],
        },
        {
          id: 'I2', key: 'k2', kind: 'finding', guide: 'g2', verdicts: ['keep', 'drop'],
          verify: { mode: 'none', confirm_guide: null },
          basis: ['F1'], related: [], omitted: 0, omitted_ids: [], omitted_more: 0,
          same_location: [], obligation: null, readable_files: [{ id: 'U1', file: doc, start: 1, end: 5 }],
        },
      ],
    }),
  })
  assert.equal(s.r.code, 0)

  let droppedOnce = false
  const r = await s.drive({
    exam: ({ task }) => {
      if (!droppedOnce) {
        droppedOnce = true
        return '__ABORT__'
      }
      return {
        verdict: 'keep',
        summary: `${task.id} を確認した`,
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        support: ['F1'],
        added_findings: [],
      }
    },
  })

  assert.equal(r.stop.stop, 'complete')
  const status = cli('status', '--state', s.state)
  assert.ok(status.events.some((e) => e.kind === 'bundle_halved'))
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments.length, 2)
  assert.equal(ans.undecided.length, 0)
})

test('確認役の引用不一致は拒否せず unverifiable として受理される', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, { bundle_id: 'b-unv', group: { enabled: false, guide: '', schema_hint: '{}' } }),
  })
  assert.equal(s.r.code, 0)

  const r = await s.drive({
    exam: () => ({
      verdict: 'keep',
      summary: '終了状態が 1',
      quote: 'エラー時に終了状態 1 を返す実装になっている。',
      support: ['F1'],
      added_findings: [],
    }),
    confirm: () => ({
      verdict: 'agree',
      quote: '本文には全く存在しない架空の引用文である',
      reason: '妥当に見える',
    }),
  })

  assert.equal(r.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments[0].confirm.verdict, 'unverifiable')
})

test('1 件の束で 0 提出が MAX_ATTEMPTS 回続くと undecided になる', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, { bundle_id: 'b-undecided', group: { enabled: false, guide: '', schema_hint: '{}' } }),
  })
  assert.equal(s.r.code, 0)

  const r = await s.drive({
    exam: () => '__ABORT__',
  }, { maxSteps: 10 })

  // fail_streak で止まるか MAX_ATTEMPTS で undecided になって complete する
  assert.ok(r.stop && (r.stop.stop === 'complete' || r.stop.stop === 'blocked'))
  // blocked で止まっても次の next で再開して最終的に undecided で complete できる
  let fin = r
  if (r.stop.stop === 'blocked') fin = await s.drive({ exam: () => '__ABORT__' }, { maxSteps: 10 })
  assert.equal(fin.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: fin.stop.answer_file })
  assert.equal(ans.judgments.length, 0)
  assert.equal(ans.undecided.length, 1)
  assert.equal(ans.undecided[0].intent_id, 'I1')
})

test('2 回目の probe init で会計（agents_total）と callId が引き継がれ、confirm の quote 欠落でも unverifiable で安全に完了する', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, { bundle_id: 'b-first', group: { enabled: false, guide: '', schema_hint: '{}' } }),
  })
  assert.equal(s.r.code, 0)

  const r1 = await s.drive({
    exam: () => ({ verdict: 'keep', summary: '一致', quote: 'エラー時に終了状態 1 を返す実装になっている。', support: ['F1'], added_findings: [] }),
    confirm: () => ({ verdict: 'agree', reason: '引用を忘れた確認' }),
  })
  assert.equal(r1.stop.stop, 'complete')
  const ans1 = readContract(s.state, KIND.PROBE_ANSWER, { file: r1.stop.answer_file })
  assert.equal(ans1.judgments[0].confirm.verdict, 'unverifiable')
  assert.equal(ans1.judgments[0].confirm.quote, '')

  const st1 = cli('status', '--state', s.state)
  const agentsBefore = st1.agents_total
  assert.ok(agentsBefore >= 2)

  // 同じ stateDir で 2 つ目の束を初期化
  const q2 = seededQuery(s.doc, { bundle_id: 'b-second', group: { enabled: false, guide: '', schema_hint: '{}' } })
  const q2File = putFile(s.d, 'q2.json', JSON.stringify(q2))
  const init2 = cli('init', '--state', s.state, '--query', q2File)
  assert.equal(init2.code, 0)
  const st2 = cli('status', '--state', s.state)
  assert.equal(st2.agents_total, agentsBefore)
  assert.equal(st2.cycle, st1.cycle + 1)
})

test('拒まれる結果を 1 回提出して中断しても closeWave で試行二重計上・missing_exam・bundle_halved が起きない', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, { bundle_id: 'b-reject-once', group: { enabled: false, guide: '', schema_hint: '{}' } }),
  })
  assert.equal(s.r.code, 0)

  let failedOnce = false
  const r = await s.drive({
    exam: () => {
      if (!failedOnce) {
        failedOnce = true
        // 1 回目の波で引用不一致の不正結果を提出し、リトライせずそのまま抜ける（tries=1 のみ。closeWave で二重計上されれば undecided になる）
        return { __submitThenAbort: { verdict: 'keep', summary: '不正引用', quote: '本文には存在しない架空の引用文である', support: [], added_findings: [] } }
      }
      return { verdict: 'keep', summary: '2 回目で正しく提出', quote: 'エラー時に終了状態 1 を返す実装になっている。', support: ['F1'], added_findings: [] }
    },
    confirm: () => ({ verdict: 'agree', quote: 'エラー時に終了状態 1 を返す実装になっている。', reason: '妥当' }),
  })

  assert.equal(r.stop.stop, 'complete')
  const st = cli('status', '--state', s.state)
  assert.equal(st.events.some((e) => e.kind === 'missing_exam'), false)
  assert.equal(st.events.some((e) => e.kind === 'bundle_halved'), false)
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments.length, 1)
  assert.equal(ans.undecided.length, 0)
})

test('readable_files が空の意図でも確認役の引用不一致で unverifiable になる', async (t) => {
  const s = setup(t, { owner: 'retro', query: () => unseededQuery({ bundle_id: 'b-empty-rf' }) })
  assert.equal(s.r.code, 0)

  const r = await s.drive({
    plan: () => ({ intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐ミス', layer: '実装' }] }),
    exam: () => ({
      verdict: 'supported',
      summary: '終了状態 1 が返っている',
      quote: '終了状態 2 の仕様に対して 1 を返した',
      support: ['E1'],
      layer: '実装',
      added_findings: [],
    }),
    confirm: () => ({
      verdict: 'agree',
      quote: '事実の本文に全く存在しない架空の引用文',
      reason: '妥当に見える',
    }),
  })

  assert.equal(r.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments[0].confirm.verdict, 'unverifiable')
})

// ---------------- 再発を止める提案の依頼（#332） ----------------

const PREV = { level: 'lint', proposal: '終了状態の取りうる値を列挙する検査を足す', evidence_event: 'E1', why_not_higher: '型では表せない', deep_dig: false, cheap_signal: null }
const exam = (extra = {}) => ({ verdict: 'supported', summary: 'エラー分岐の返り値が 1 だった', quote: '終了状態 2 の仕様に対して 1 を返した', support: ['E1'], layer: '実装', added_findings: [], ...extra })
const confirmAgree = () => ({ verdict: 'agree', quote: '終了状態 2 の仕様に対して 1 を返した', reason: '根拠と一致する', layer: '実装' })
const planOnce = () => ({ intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している', layer: '実装' }] })

test('prevention_guide を載せた問いなら、仮説の意図の guide に依頼が載り、exam の prevention が答えに入る', async (t) => {
  const s = setup(t, { owner: 'retro', query: () => unseededQuery({ prevention_guide: '層は structure > type の順' }) })
  let guide = null
  const r = await s.drive({
    plan: planOnce,
    exam: ({ inputs }) => { guide = inputs.intent.guide; return exam({ prevention: PREV }) },
    confirm: confirmAgree,
  })
  assert.equal(r.stop.stop, 'complete')
  assert.match(guide, /prevention/)
  assert.match(guide, /structure > type/)
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.deepEqual(ans.judgments[0].prevention, PREV)
})

test('prevention_guide が無い問いでは依頼せず、exam が prevention を返すと拒み、再試行で外せば受理する（0 回余分に起動しない）', async (t) => {
  const s = setup(t, { owner: 'retro', query: () => unseededQuery() })
  let guide = null
  let n = 0
  const r = await s.drive({
    plan: planOnce,
    exam: ({ inputs }) => { guide = inputs.intent.guide; n += 1; return n === 1 ? exam({ prevention: PREV }) : exam() },
    confirm: confirmAgree,
  })
  assert.equal(r.stop.stop, 'complete')
  assert.doesNotMatch(guide, /prevention/)
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal('prevention' in ans.judgments[0], false)
})
