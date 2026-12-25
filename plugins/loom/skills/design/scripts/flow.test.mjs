import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { KIND, LedgerError, readAttached, readContract, readLog } from '../../ledger/scripts/api.mjs'
import { cli, defaultArch, defaultSpec, runWorkflow, setup, validGoal } from './test-harness.mjs'

test('init: out/goal/goal.json が無いか unmet が残っている場合は拒否する', (t) => {
  const s1 = setup(t, { goal: null })
  assert.equal(s1.r.code, 2)

  const s2 = setup(t, {
    goal: validGoal({ unmet: [{ id: 'O1', outcome: '未対応の成果', quotes: [{ source: 'request', quote: '未対応の成果の引用文' }] }] }),
  })
  assert.equal(s2.r.code, 2)
})

test('旧契約は Lean の照合結果があるまで init・next で使えない', (t) => {
  const goal = validGoal()
  const s = setup(t, { goal, verified: false, init: false })
  const init = cli(...s.initArgv)
  assert.equal(init.code, 2)
  assert.match(init.error, /(?<![:\w])goal の next/)
  assert.doesNotMatch(init.error, /loom:goal/)
  s.putGoal(goal)
  assert.equal(cli(...s.initArgv).code, 0)
  s.putGoal(goal, false)
  const next = cli('next', '--state', s.state)
  assert.equal(next.code, 2)
  assert.match(next.error, /(?<![:\w])goal の next/)
  assert.doesNotMatch(next.error, /loom:goal/)
  s.putGoal(goal)
  assert.equal(cli('next', '--state', s.state).code, 0)
})

test('通し: arch → spec → complete で out/design/design.json と設計書 Markdown が生成される', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)

  const seen = []
  const r = await s.drive({
    arch: ({ inputs }) => {
      seen.push('arch')
      assert.deepEqual(inputs.cover_ids, ['AC1', 'D1'])
      return defaultArch(inputs)
    },
    spec: ({ task, inputs }) => {
      seen.push(`spec:${task.id}`)
      assert.deepEqual(inputs.rows, ['X1-1', 'X1-2'])
      return defaultSpec(inputs)
    },
  })

  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(r.stop.design_file, 'design.json')
  assert.equal(seen[0], 'arch')
  assert.ok(seen.includes('spec:U1'))
  assert.ok(seen.includes('spec:U2'))

  const d = readContract(s.state, KIND.DESIGN)
  assert.equal(d.goal_version, 'goal-v1')
  assert.equal(d.units.length, 2)
  assert.equal(d.contracts.length, 1)
  assert.equal(d.contracts[0].rows[0].id, 'X1-1')
  // 設計の写し（S12）: 契約は out/design/ の写しの名前と指紋を指し、readAttached が描いた設計書と同じ中身を返す。
  assert.deepEqual(d.files.map((f) => f.name), ['docs/_architecture.md', 'docs/U1.md', 'docs/U2.md'])
  for (const f of d.files) assert.match(f.hash, /^[0-9a-f]{16}$/)
  assert.equal(d.arch_file, 'docs/_architecture.md')
  assert.deepEqual(d.units.map((u) => u.file), ['docs/U1.md', 'docs/U2.md'])
  for (const f of d.files) {
    const a = readAttached(s.state, KIND.DESIGN, f.name)
    assert.equal(a.text, s.readDoc(f.name.slice('docs/'.length)))
    assert.ok(a.path.endsWith(path.join('out', 'design', f.name)), a.path)
  }
  assert.deepEqual(d.landings.map((l) => [l.id, l.depends_on, l.units]), [['L1', [], ['U1']], ['L2', ['L1'], ['U2']]])
  assert.match(d.landings_version, /^[0-9a-f]{16}$/)

  const archMd = s.readDoc('_architecture.md')
  assert.ok(archMd.includes('| L2 | CLI の入口を入れる | L1 | U2 |'))
  assert.ok(archMd.includes('| U1 トークン検証 | code |'))
  assert.ok(archMd.includes('## 境界の約束'))
  const u1Md = s.readDoc('U1.md')
  assert.ok(u1Md.includes('# U1: トークン検証'))
  assert.ok(u1Md.includes('U1S1'))
  assert.ok(u1Md.includes('U1C1'))
})

test('rework と max_unit_rounds: 特定単位の差し戻しで依存元もやり直しになり、上限超過で needs_input → answer で再開できる', async (t) => {
  const s = setup(t, { args: ['--max-unit-rounds', '1'] })
  assert.equal(s.r.code, 0, s.r.error)
  const r1 = await s.drive({})
  assert.equal(r1.stop.stop, 'complete')

  const before = readContract(s.state, KIND.DESIGN)
  const h1 = before.units.find((u) => u.id === 'U1').design_hash

  // 1 回目の rework（rounds=1 <= max_unit_rounds=1 なのでそのまま spec やり直し）
  const rw1 = cli('rework', '--state', s.state, '--layer', 'unit', '--unit', 'U1', '--cause', '境界条件の抜け')
  assert.equal(rw1.code, 0)
  assert.deepEqual(rw1.touched.sort(), ['U1', 'U2'])

  const r2 = await s.drive({
    spec: ({ inputs }) => ({
      ...defaultSpec(inputs),
      spec: `${inputs.unit.title} の改訂仕様。\n原因（${inputs.causes.join(' / ')}）を解消した。`,
    }),
  })
  assert.equal(r2.stop.stop, 'complete')
  const after = readContract(s.state, KIND.DESIGN)
  assert.notEqual(after.units.find((u) => u.id === 'U1').design_hash, h1)

  // 2 回目の rework（rounds=2 > max_unit_rounds=1 なので needs_input で止まる）
  const rw2 = cli('rework', '--state', s.state, '--layer', 'unit', '--unit', 'U1', '--cause', '再発した設計漏れ')
  assert.equal(rw2.code, 0)
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input')
  assert.ok(n.questions.some((q) => q.id.startsWith('rounds:U1#')))

  // 全 rounds 質問に answer して再開し完了する
  for (const q of n.questions) {
    assert.equal(cli('answer', '--state', s.state, '--id', q.id, '--text', '方針を補足して続行').code, 0)
  }
  const r3 = await s.drive({})
  assert.equal(r3.stop.stop, 'complete')
  const st = cli('status', '--state', s.state)
  assert.ok(st.events.some((e) => e.kind === 'rework_requested'))
  assert.ok(readLog(s.state).some((row) => row.kind === 'answer'))
})

test('拒まれる結果を 1 回提出して中断しても closeWave で試行が二重計上されない', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)
  let failedOnce = false
  const r = await s.drive({
    arch: ({ inputs }) => {
      if (!failedOnce) {
        failedOnce = true
        return { __submitThenAbort: { units: [], contracts: [], copies: [], inputs_read: [], inputs_not_read: [], questions: [] } }
      }
      return defaultArch(inputs)
    },
  })
  assert.equal(r.stop.stop, 'complete')
  const st = cli('status', '--state', s.state)
  assert.equal(st.events.some((e) => e.kind === 'missing_arch'), false)
})

test('方式設計の質問・attempts:* の回答が status.json と役の inputs.answers に届き、改行・長文でも log で落ちず、rework で古い design.json が消える', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  // 1) arch が 2 回続けて拒まれて attempts:arch で needs_input → status.json にも載る
  const rFail = await s.drive({
    arch: () => ({ units: [], contracts: [], copies: [], inputs_read: [], inputs_not_read: [], questions: [] }),
  })
  assert.equal(rFail.stop.stop, 'needs_input')
  assert.ok(rFail.stop.questions.some((q) => q.id === 'attempts:arch'))
  const stNeeds = readContract(s.state, KIND.DESIGN_STATUS)
  assert.ok(stNeeds.questions.some((q) => q.id === 'attempts:arch'))

  // 改行・200 字超の補足で answer しても log.tsv 制約で落ちない
  const longNote = `方針の補足\n${'あ'.repeat(220)}`
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:arch', '--text', longNote).code, 0)

  // 2) arch 再実行時に inputs.answers に補足が届き、さらに arch が質問 Q1 を出す
  let archSawAnswer = false
  const rQ = await s.drive({
    arch: ({ inputs }) => {
      archSawAnswer = (inputs.answers || []).some((a) => a.target === 'attempts:arch')
      return {
        ...defaultArch(inputs),
        questions: [{ id: 'Q1', question: '終了コードの拡張を許すか', kind: 'value', why_value_judgment: '利用者判断', options: ['はい', 'いいえ'], has_recommendation: true, recommendation: 'いいえ', evidence: 'out/goal/goal.json の C1（互換を保つ）', risk: '拡張を許さないと将来の追加で破壊的変更になる' }],
      }
    },
  })
  assert.equal(archSawAnswer, true)
  assert.equal(rQ.stop.stop, 'needs_input')
  const q1Id = rQ.stop.questions.find((q) => q.id.startsWith('Q1#')).id
  assert.equal(cli('answer', '--state', s.state, '--id', q1Id, '--text', 'いいえ').code, 0)

  // 3) spec の inputs.answers に Q1 の回答が届き完了する
  let specSawQ1 = false
  const rDone = await s.drive({
    spec: ({ inputs }) => {
      if ((inputs.answers || []).some((a) => a.target === q1Id && a.text === 'いいえ')) specSawQ1 = true
      return defaultSpec(inputs)
    },
  })
  assert.equal(rDone.stop.stop, 'complete')
  assert.equal(specSawQ1, true)
  assert.ok(readContract(s.state, KIND.DESIGN))

  // 4) rework すると古い design.json が消える
  assert.equal(cli('rework', '--state', s.state, '--layer', 'unit', '--unit', 'U1', '--cause', '見直し').code, 0)
  assert.equal(readContract(s.state, KIND.DESIGN), null)
})

test('spec の束で手を付けていない（query していない）単位は closeWave で試行に数えない', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  // 1 回目の spec 波では U1 だけ query して中断し、U2 は手を付けない（2 回繰り返しても U2 は試行 0 のまま）
  let specWave = 0
  const r1 = await s.drive({
    spec: ({ task, inputs }) => {
      if (task.id === 'U1' && specWave < 2) {
        specWave += 1
        return '__ABORT__'
      }
      return defaultSpec(inputs)
    },
  })
  // U1 だけ attempts:U1 で needs_input になり、未着手の U2 には attempts:U2 が出ない
  assert.equal(r1.stop.stop, 'needs_input')
  assert.ok(r1.stop.questions.some((q) => q.id === 'attempts:U1'))
  assert.equal(r1.stop.questions.some((q) => q.id === 'attempts:U2'), false)
})

// #326（design の references/design.md「テストのファイルの置き方」）。
test('architect の prompt: テストのファイルの置き方の 4 つの規則を持ち、置き換えた前の行（持ち主を決める）を持たない', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(p); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    for (const w of ['1 つのファイルに 1 つの役割', '期待が変わらない既存のテスト', '補助', '置き場所と名前の慣習']) assert.ok(p.includes(w), w)
    assert.ok(!p.includes('変更で落ちうる既存のテストは、それを tests か test_uses に持つ単位（持ち主）を決める'))
  }
})

test('architect の prompt: phase（landings）の規則を持つ', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(p); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    for (const w of ['1 つの PR として単独で着地させる束', '互いに依存しない phase は依存を付けず', '同じ phase か、依存する phase に置く', '同じ id を保つ']) assert.ok(p.includes(w), w)
  }
})

// ---------------- 振る舞いの固定（#327。test の references/design.md「振る舞いの固定（#327）」の「テストのケース」の design の表） ----------------
// 手引きの文は template literal に入るので、比べる前に markdown の backtick を外す。
const plain = (s) => String(s).replace(/`/g, '')

test('#327 design: architect の prompt に GUIDES.arch の 2 つの文があり、置き換えた前の 1 つ目の規則の文が無い', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(plain(p)); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    // 1 つ目の文（T に入るもの）。
    for (const w of [
      '今回の変更で期待が変わるテスト（設計のケースのテスト）と、振る舞い不変',
      'の基準を固定する新しいテスト（固定のファイル）だけで、1 つのファイルに 1 つの役割のテストだけを置く',
      '固定のファイルは pins にも挙げる',
    ]) assert.ok(p.includes(w), w)
    // 2 つ目の文（振る舞い不変の基準を covers に持つ単位）。
    for (const w of [
      '振る舞い不変の基準を covers に持つ単位は、その基準の範囲の今の振る舞いを固定するテストのファイルを 1 つ以上、tests と pins に置く',
      '固定のファイルの代わりにならない',
    ]) assert.ok(p.includes(w), w)
    // 置き換えた前の 1 つ目の規則。
    assert.ok(!p.includes('（設計のケースのテスト）だけにし'))
  }
})

test('#327 design: 偽の architect が 1 回目は pins 無しで、2 回目は pins つきで出す → 1 回目が rejected_output で attempts が増え、2 回目で受け、complete', async (t) => {
  const goal = validGoal({ criteria: [{ id: 'AC1', text: '不正トークン時の終了状態 2 という今の振る舞いを変えない', cites: [{ source: 'request', quote: '不正トークン時は終了状態 2 を返す' }], kind: 'invariant' }] })
  const s = setup(t, { goal })
  assert.equal(s.r.code, 0, s.r.error)
  let archCalls = 0
  const log = []
  const r = await s.drive({
    arch: ({ inputs }) => {
      archCalls += 1
      const a = defaultArch(inputs)
      if (archCalls === 1) return a
      a.units[0].pins = ['src/auth.test.mjs']
      return a
    },
  }, { log })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(archCalls, 2)
  const archSubmits = log.flatMap((e) => e.submits).filter((x) => x && Object.hasOwn(x, 'ok'))
  assert.equal(archSubmits[0].ok, false, JSON.stringify(archSubmits[0]))
  assert.equal(archSubmits[0].dropped, false, '1 回目で上限に達しない')
  assert.ok(archSubmits[0].problems.some((p) => p.includes('振る舞い不変の基準 AC1 を固定するテストのファイル（pins）を持つ単位が無い')), JSON.stringify(archSubmits[0].problems))
  const st = cli('status', '--state', s.state)
  const rejected = st.events.filter((e) => e.kind === 'rejected_output' && e.stage === 'arch')
  assert.equal(rejected.length, 1, JSON.stringify(st.events))
  assert.ok(rejected[0].text.includes('振る舞い不変の基準 AC1 を固定するテストのファイル（pins）を持つ単位が無い'))
  const d = readContract(s.state, KIND.DESIGN)
  assert.deepEqual(d.units.find((u) => u.id === 'U1').pins, ['src/auth.test.mjs'])
  assert.deepEqual(d.units.find((u) => u.id === 'U2').pins, [])
})

test('設計の写し（S12）: 単位を消して完了し直すと、消えた単位の古い写しを readAttached が拒み、残った写しは新しい指紋で読める', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const r1 = await s.drive({})
  assert.equal(r1.stop.stop, 'complete', JSON.stringify(r1.stop))
  const before = readContract(s.state, KIND.DESIGN)
  assert.equal(readAttached(s.state, KIND.DESIGN, 'docs/U2.md').text, s.readDoc('U2.md'))

  assert.equal(cli('rework', '--state', s.state, '--layer', 'arch', '--cause', 'U2 は要らない').code, 0)
  assert.equal(readContract(s.state, KIND.DESIGN), null, 'rework で古い契約が消える')
  const r2 = await s.drive({
    arch: ({ inputs }) => {
      const a = defaultArch(inputs)
      return { ...a, units: [{ ...a.units[0], covers: ['AC1', 'D1'] }], contracts: [], landings: [a.landings[0]], alternatives: { chosen: '', options: [], lost_on: [], rejected_reason: '' }, boundaries: { ...a.boundaries, test: '' } }
    },
  })
  assert.equal(r2.stop.stop, 'complete', JSON.stringify(r2.stop))
  const after = readContract(s.state, KIND.DESIGN)
  assert.deepEqual(after.files.map((f) => f.name), ['docs/_architecture.md', 'docs/U1.md'])
  assert.notEqual(after.files[0].hash, before.files[0].hash, '方式設計の写しは描き直される')
  assert.throws(() => readAttached(s.state, KIND.DESIGN, 'docs/U2.md'), (e) => e instanceof LedgerError)
  assert.equal(readAttached(s.state, KIND.DESIGN, 'docs/_architecture.md').text, s.readDoc('_architecture.md'))
})
