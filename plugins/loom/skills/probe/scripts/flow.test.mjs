import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, putContract, putFile, seededQuery, setup, unseededQuery } from './test-harness.mjs'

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
      return { groups: [{ id: 'G1', layer: 'impl', root_cause: '終了状態の不一致', keys: ['F1'] }], unassigned: [] }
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
        intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している' }],
      }
    },
    exam: () => {
      seenKinds.push('exam')
      return {
        verdict: 'supported',
        summary: 'エラー分岐の返り値が 1 になっていた',
        quote: '終了状態 2 の仕様に対して 1 を返した',
        support: ['E1'],
        layer: 'impl',
        added_findings: [],
      }
    },
    confirm: () => {
      seenKinds.push('confirm')
      return {
        verdict: 'agree',
        quote: '終了状態 2 の仕様に対して 1 を返した',
        reason: '根拠と一致する',
        layer: 'impl',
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
    plan: () => ({ intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐ミス' }] }),
    exam: () => ({
      verdict: 'supported',
      summary: '終了状態 1 が返っている',
      quote: '終了状態 2 の仕様に対して 1 を返した',
      support: ['E1'],
      layer: 'impl',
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
const exam = (extra = {}) => ({ verdict: 'supported', summary: 'エラー分岐の返り値が 1 だった', quote: '終了状態 2 の仕様に対して 1 を返した', support: ['E1'], layer: 'impl', added_findings: [], ...extra })
const confirmAgree = () => ({ verdict: 'agree', quote: '終了状態 2 の仕様に対して 1 を返した', reason: '根拠と一致する', layer: 'impl' })
const planOnce = () => ({ intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している' }] })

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

test('prevention_guide が無い問いでは依頼せず、exam が prevention を返すと拒み、再試行で外せば受理する', async (t) => {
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

// ---- prd-spec-split S5: loadQuery は台帳の問いの契約の種類の一覧を引く / verdict の閉集合 ----
const SETTLE_VERDICTS = ['pass', 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping']
const noGroup = { enabled: false, guide: '', schema_hint: '{}' }
const settleIntent = (id, file, mode) => ({
  id, key: `k-${id}`, kind: 'resolution_check', guide: '裁定が出典に照らして成り立つか', verdicts: SETTLE_VERDICTS,
  verify: { mode, confirm_guide: mode === 'none' ? null : '判定が妥当か' },
  basis: ['F1'], related: [], omitted: 0, omitted_ids: [], omitted_more: 0, same_location: [], obligation: null,
  readable_files: [{ id: 'U1', file, start: 1, end: 10 }],
})

test('loadQuery は持ち主の名前を持たず、問いの契約の種類の一覧（probeQueryKinds）を引く', () => {
  const src = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'probe-cli.mjs'), 'utf8')
  assert.match(src, /probeQueryKinds/)
  assert.doesNotMatch(src, /KIND\.(PROBE_QUERY|RETRO_QUERY)/)
})

test('--bundle: 一覧のどの持ち主（audit・retro）の問いも同じ手順で読め、どちらにも無ければ拒む', async (t) => {
  for (const owner of ['audit', 'retro']) {
    const s = setup(t, { owner })
    assert.equal(s.r.code, 0, owner)
    assert.equal(s.r.bundle_id, 'b-seeded')
  }
  const s = setup(t, { init: false })
  const r = cli('init', '--state', s.state, '--bundle', 'no-such')
  assert.notEqual(r.code, 0)
  assert.match(r.error, /問いの束が見つからない/)
})

test('--bundle: 同じ file が複数の持ち主にあるとき、一覧の順（audit が先）で最初のものを読む（今の振る舞いを固定）', (t) => {
  const s = setup(t, { owner: 'audit', init: false })
  const base = seededQuery(s.doc)
  const other = { ...base, intents: [base.intents[0], { ...base.intents[0], id: 'I2', key: 'k2' }] }
  putContract(s.state, 'retro', `probe-query-${other.bundle_id}.json`, other)
  const r = cli('init', '--state', s.state, '--bundle', s.query.bundle_id)
  assert.equal(r.code, 0)
  assert.equal(r.intents, 1)
})

test('閉集合が空・重複・予約語（undecided）の問いは init で拒む（--bundle・--query とも）', (t) => {
  for (const standalone of [false, true]) {
    for (const verdicts of [[], ['keep', 'keep'], ['keep', 'undecided']]) {
      const s = setup(t, {
        standalone,
        query: (doc) => {
          const q = seededQuery(doc)
          q.intents[0].verdicts = verdicts
          return q
        },
      })
      assert.notEqual(s.r.code, 0, JSON.stringify(verdicts))
      assert.match(s.r.error, /verdicts/)
    }
  }
})

test('settle の閉集合（pass と旧 fail の 4 種）の問い: 集合内の verdict が答えへそのまま通り、集合外は拒まれて undecided になる', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, {
      bundle_id: 'b-settle',
      group: noGroup,
      intents: [settleIntent('I1', doc, 'none'), settleIntent('I2', doc, 'none'), settleIntent('I3', doc, 'none')],
    }),
  })
  assert.equal(s.r.code, 0)
  const quote = 'エラー時に終了状態 1 を返す実装になっている。'
  const r = await s.drive({
    exam: ({ task }) => (task.id === 'I3'
      ? { verdict: 'not_reproduced', summary: '集合の外', quote, support: ['F1'], added_findings: [] }
      : { verdict: task.id === 'I1' ? 'pass' : 'insufficient_grounds', summary: `${task.id} の判定`, quote, support: ['F1'], added_findings: [] }),
  }, { maxSteps: 20 })
  assert.equal(r.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.deepEqual(ans.judgments.map((j) => [j.intent_id, j.verdict]), [['I1', 'pass'], ['I2', 'insufficient_grounds']])
  assert.ok(ans.judgments.every((j) => j.confirm === null))
  assert.deepEqual(ans.undecided.map((u) => u.intent_id), ['I3'])
  assert.match(ans.undecided[0].reason, /閉集合.*の外: not_reproduced/)
  assert.equal(ans.groups, null)
})

test('settle の閉集合で確認が要る（mode all）と、judge が起動して confirm が答えに載る', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => seededQuery(doc, { bundle_id: 'b-settle-all', group: noGroup, intents: [settleIntent('I1', doc, 'all')] }),
  })
  const quote = 'エラー時に終了状態 1 を返す実装になっている。'
  const r = await s.drive({
    exam: () => ({ verdict: 'decidable', summary: 's', quote, support: ['F1'], added_findings: [] }),
    confirm: () => ({ verdict: 'agree', quote, reason: '一致する' }),
  })
  assert.equal(r.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.judgments[0].verdict, 'decidable')
  assert.equal(ans.judgments[0].confirm.verdict, 'agree')
})

test('未確認の前提 6: 問いを書いたスキル自身の stateDir（<state>/settle/ の写し）の絶対 path を指して、引用の照合が読める', async (t) => {
  const s = setup(t, { init: false })
  const snap = putFile(s.state, 'settle/snap/copy.txt', '# 裁定の写し\n\nエラー時に終了状態 1 を返す実装になっている。\n')
  assert.ok(snap.startsWith(s.state))
  const q = seededQuery(snap, { bundle_id: 'b-own-state', group: noGroup, intents: [settleIntent('I1', snap, 'none')] })
  putContract(s.state, 'audit', `probe-query-${q.bundle_id}.json`, q)
  assert.equal(cli('init', '--state', s.state, '--bundle', q.bundle_id).code, 0)
  const quote = 'エラー時に終了状態 1 を返す実装になっている。'
  const ok = await s.drive({ exam: () => ({ verdict: 'pass', summary: 's', quote, support: ['F1'], added_findings: [] }) })
  assert.equal(ok.stop.stop, 'complete')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: ok.stop.answer_file })
  assert.equal(ans.judgments.length, 1)
  assert.equal(ans.undecided.length, 0)
})

test('判定・確認のページを単件に戻すと根拠・手引き・範囲が全て元の順で一致する', async (t) => {
  const s = setup(t, {
    standalone: true,
    query: (doc) => {
      const q = seededQuery(doc, { group: noGroup })
      const base = q.intents[0]
      q.intents = Array.from({ length: 6 }, (_, i) => ({
        ...base, id: `I${i}`, key: `k${i}`,
        guide: i === 2 ? '別の手引き' : base.guide,
        verify: { ...base.verify, confirm_guide: i === 2 ? '別の確認' : '確認' },
        readable_files: i % 2 ? [] : base.readable_files,
        related: i === 4 ? ['F1'] : [],
        omitted_ids: i === 3 ? ['あ'.repeat(5000)] : [],
      }))
      return q
    },
  })
  const n = cli('next', '--state', s.state)
  const query = (...args) => cli('query', '--state', s.state, '--call', n.call_id, '--worker', n.args.wave.rows[0].id, ...args)
  assert.equal(query('--from', '1').code, 2) // claim 前
  const seen = new Set()
  const check = ({ task, claim }) => {
    if (!seen.has(task.kind)) {
      seen.add(task.kind)
      assert.equal(query('--from', '1', '--task', task.id).code, 2)
      for (const [bad, error] of [
        ['0', '--from は正の整数: 0'], ['-1', '--from は正の整数: -1'], ['x', '--from は正の整数: x'],
        ['7', 'claim の担当数を超える --from: 7'],
      ]) {
        const r = query('--from', bad)
        assert.deepEqual([r.code, r.error], [2, error])
      }
      const expanded = []
      let next = 1
      while (next !== null) {
        const page = query('--from', String(next))
        assert.equal(page.code, 0, page.error)
        assert.ok(page.items.length > 0)
        if (next === 1) assert.equal(page.next, 3) // 手引きの境界
        if (next === 4 && task.kind === 'exam') assert.equal(page.next, 5) // 1 件だけで目安を超える
        for (const item of page.items) {
          if (task.kind === 'exam') {
            item.intent.guide = page.guide
            item.units = page.units
          } else item.confirm_guide = page.guide
          expanded.push(item)
        }
        next = page.next
        assert.ok(next === null || next === expanded.length + 1)
      }
      assert.deepEqual(expanded, claim.tasks.map(({ id }) => query('--task', id).inputs))
    }
    const quote = s.query.facts[0].quote
    return task.kind === 'exam' ? { verdict: 'keep', summary: '確認', quote, support: ['F1'], added_findings: [] } : { verdict: 'agree', quote, reason: '一致' }
  }
  // Workflow は役の例外を null にして再試行するので、照合の失敗をここで投げ直す。
  const failures = []
  const caught = (x) => {
    try { return check(x) } catch (e) { failures.push(e); throw e }
  }
  const r = await s.drive({ exam: caught, confirm: caught })
  if (failures.length) throw failures[0]
  assert.equal(r.stop.stop, 'complete')
  assert.deepEqual([...seen], ['exam', 'confirm'])
})
