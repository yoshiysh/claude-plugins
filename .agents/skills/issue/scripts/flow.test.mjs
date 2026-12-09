// 通し（references/design.md「発行の手順と記録」「再開」「同期」「止まり方」）。gh を PATH の差し替えに置き、1 つの場で状況をつなげる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { markerLine } from './issue-core.mjs'
import { cli, designFixture, goalFixture, putInputs, readOut, setup } from './test-harness.mjs'

const approveAndNext = (state) => {
  const a = cli('next', '--state', state)
  assert.equal(a.stop, 'needs_input')
  assert.equal(a.questions[0].id, 'approve')
  assert.equal(cli('answer', '--state', state, '--id', 'approve', '--text', a.draft_hash).ok, true)
  return cli('next', '--state', state)
}
const byMarker = (s, marker, key) => s.issues.filter((x) => x.body.includes(markerLine(marker, key)))

test('2 つの phase: 承認の前は何も変えず、作る・結ぶの後の落ちから二重に作らず続け、呼び直しでは何も変えない', (t) => {
  const { state, gh } = setup(t)
  assert.equal(cli('init', '--state', state, '--repo', 'o/r').ok, true)
  const marker = readOut(state, 'issue.json').marker

  const first = cli('next', '--state', state)
  assert.equal(first.stop, 'needs_input')
  assert.deepEqual(first.questions.map((q) => q.id), ['approve'])
  assert.deepEqual(gh.mutations(), [], '承認の前は作らない')
  const draft = readOut(state, 'draft.json')
  assert.equal(draft.hash, first.draft_hash)
  assert.deepEqual(draft.items.map((x) => [x.key, x.op]), [['parent', 'create'], ['phase:P1', 'create'], ['phase:P2', 'create']])

  const wrong = cli('answer', '--state', state, '--id', 'approve', '--text', '0000000000000000')
  assert.equal(wrong.ok, false)
  assert.equal(cli('answer', '--state', state, '--id', 'approve', '--text', first.draft_hash).ok, true)

  // 2 つ目の作る（P1）は作った後に落ち、最初の結ぶも結んだ後に落ちる。
  gh.edit((s) => { s.faults = [{ op: 'create', effect: true, skip: 1 }, { op: 'link', effect: true }] })
  const b1 = cli('next', '--state', state)
  assert.equal(b1.stop, 'blocked')
  assert.equal(b1.cause, 'gh_failed')
  assert.equal(gh.read().issues.length, 2)
  assert.equal(readOut(state, 'issue.json').issues.length, 1, 'P1 は作ったが記録の前に落ちた')

  const b2 = cli('next', '--state', state)
  assert.equal(b2.stop, 'blocked', '結ぶの後に落ちる')
  const done = cli('next', '--state', state)
  assert.equal(done.stop, 'complete', JSON.stringify(done))

  const s = gh.read()
  assert.equal(s.issues.length, 3, '二重に作らない')
  for (const key of ['parent', 'phase:P1', 'phase:P2']) assert.equal(byMarker(s, marker, key).length, 1, key)
  const [parent] = byMarker(s, marker, 'parent')
  const [p1] = byMarker(s, marker, 'phase:P1')
  const [p2] = byMarker(s, marker, 'phase:P2')
  assert.deepEqual(s.subs[parent.number], [p1.id, p2.id], '位相順に結んで並ぶ')
  assert.ok(p2.body.includes(`- #${p1.number}`), '依存する phase は番号に置き換わる')
  assert.ok(!p2.body.includes('{{phase:'))
  assert.ok(!parent.body.includes('/Users/') && !p1.body.includes('/Users/'))
  const rec = readOut(state, 'issue.json')
  assert.deepEqual(rec.issues.map((x) => [x.key, x.linked, x.ordered]), [['parent', true, true], ['phase:P1', true, true], ['phase:P2', true, true]])
  assert.equal(readOut(state, 'status.json').stopped.stop, 'complete')

  const before = gh.mutations().length
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.equal(gh.mutations().length, before, '揃った後の呼び直しは何も変えない')

  // ---- 同期: 設計が変われば承認の後に直す。直した後の落ちは読み直して記録だけ合わせる ----
  putInputs(state, { design: designFixture({ version: 'd2', docs: { U2: '# U2\n\n速くする（改）。\n' } }) })
  gh.edit((x) => { x.faults = [{ op: 'update', effect: true }] })
  const b3 = approveAndNext(state)
  assert.equal(b3.stop, 'blocked')
  assert.equal(cli('next', '--state', state).stop, 'complete')
  const patches = gh.mutations().filter((c) => c.method === 'PATCH' && c.route.endsWith(`/issues/${p2.number}`))
  assert.equal(patches.length, 1, '直したのは 1 回だけ')
  assert.ok(gh.read().issues.find((x) => x.number === p2.number).body.includes('速くする（改）'))

  // ---- 人が直した本文は直さず問う。受け流せば complete ----
  gh.edit((x) => { x.issues.find((i) => i.number === p1.number).body = '人が書いた本文' })
  putInputs(state, { design: designFixture({ version: 'd3', docs: { U1: '# U1\n\n設計を変えた。\n', U2: '# U2\n\n速くする（改）。\n' } }) })
  const e1 = cli('next', '--state', state)
  assert.equal(e1.stop, 'needs_input')
  assert.deepEqual(e1.questions.map((q) => q.id), ['edited:phase:P1'], '直す操作が残らなければ承認を求めない')
  assert.equal(gh.read().issues.find((x) => x.number === p1.number).body, '人が書いた本文')
  assert.equal(cli('dismiss', '--state', state, '--id', 'approve', '--reason', 'x').ok, false)
  assert.equal(cli('dismiss', '--state', state, '--id', 'edited:phase:P1', '--reason', '人の本文を残す').ok, true)
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.equal(gh.read().issues.find((x) => x.number === p1.number).body, '人が書いた本文')

  // ---- 閉じた Issue は直さず問う ----
  gh.edit((x) => { x.issues.find((i) => i.number === p2.number).state = 'closed' })
  putInputs(state, { design: designFixture({ version: 'd4', docs: { U1: '# U1\n\n設計を変えた。\n', U2: '# U2\n\nさらに変えた。\n' } }) })
  const before2 = gh.mutations().length
  const c1 = cli('next', '--state', state)
  assert.deepEqual(c1.questions.map((q) => q.id), ['closed:phase:P2'])
  assert.equal(cli('dismiss', '--state', state, '--id', 'closed:phase:P2', '--reason', '閉じたまま').ok, true)
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.equal(gh.mutations().length, before2, '閉じた Issue に触れない')
  assert.equal(readOut(state, 'issue.json').issues.find((x) => x.key === 'phase:P2').state, 'closed')

  // ---- 受け流した後に描画が変われば問い直す ----
  putInputs(state, { design: designFixture({ version: 'd5', docs: { U1: '# U1\n\n設計を変えた。\n', U2: '# U2\n\nもう一度変えた。\n' } }) })
  assert.deepEqual(cli('next', '--state', state).questions.map((q) => q.id), ['closed:phase:P2'])
})

test('phase が 1 つなら親だけを作り、2 つに増えれば親を直して phase を作って結ぶ。消えた phase は触らず問う', (t) => {
  const { state, gh } = setup(t, { design: designFixture({ phases: 1 }) })
  cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(approveAndNext(state).stop, 'complete')
  assert.equal(gh.read().issues.length, 1)
  assert.ok(!gh.read().calls.some((c) => c.route.includes('sub_issues')), 'phase が 1 つなら sub-issue に触れない')
  const parentBody = gh.read().issues[0].body
  assert.ok(parentBody.includes('## 確かめ方'))

  putInputs(state, { design: designFixture({ phases: 2, version: 'd2' }) })
  const a = cli('next', '--state', state)
  assert.deepEqual(readOut(state, 'draft.json').items.map((x) => [x.key, x.op]), [['parent', 'update'], ['phase:P1', 'create'], ['phase:P2', 'create']])
  cli('answer', '--state', state, '--id', 'approve', '--text', a.draft_hash)
  assert.equal(cli('next', '--state', state).stop, 'complete')
  const s = gh.read()
  assert.equal(s.issues.length, 3)
  assert.notEqual(s.issues[0].body, parentBody, '親を直した')
  assert.equal(s.subs[1].length, 2)

  // landings から P2 を外す（P1 に U1・U2）と、phase が 1 つになり、phase の Issue は全て今の landings に無い。
  const one = designFixture({ phases: 2, version: 'd3', landings: [{ id: 'P1', purpose: '全部を入れる', depends_on: [], units: ['U1', 'U2'] }] })
  putInputs(state, { design: one })
  const r = cli('next', '--state', state)
  assert.deepEqual(r.questions.map((q) => q.id).sort(), ['approve', 'removed:phase:P1', 'removed:phase:P2'])
})

test('sub-issue の口が無ければ sub_issues_unavailable で止まる', (t) => {
  const { state } = setup(t, { gh: { no_sub_issues: true } })
  cli('init', '--state', state, '--repo', 'o/r')
  const r = approveAndNext(state)
  assert.equal(r.stop, 'blocked')
  assert.equal(r.cause, 'sub_issues_unavailable')
})

test('前提が成り立たなければ init は拒み、next は precondition で止まる。承認の後に設計が変われば承認し直す', (t) => {
  const { state, gh } = setup(t, { goal: { ...goalFixture(), unmet: [{ id: 'X1', text: '足りない', cites: [] }] } })
  const bad = cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(bad.code, 2)
  assert.equal(bad.cause, 'precondition')
  assert.equal(cli('init', '--state', state, '--repo', 'not a repo').code, 2)

  putInputs(state)
  assert.equal(cli('init', '--state', state, '--repo', 'o/r').ok, true)
  const a = cli('next', '--state', state)
  cli('answer', '--state', state, '--id', 'approve', '--text', a.draft_hash)
  putInputs(state, { design: designFixture({ version: 'd2', docs: { U1: '# U1\n\n変えた。\n' } }) })
  const b = cli('next', '--state', state)
  assert.equal(b.stop, 'needs_input', '前の承認は今の下書きに効かない')
  assert.notEqual(b.draft_hash, a.draft_hash)
  assert.deepEqual(gh.mutations(), [])

  putInputs(state, { designStatus: { schema: 1, cycle: 1, stopped: { stop: 'needs_input', reasons: [] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] } })
  const c = cli('next', '--state', state)
  assert.equal(c.stop, 'blocked')
  assert.equal(c.cause, 'precondition')
  assert.equal(readOut(state, 'status.json').stopped.cause, 'precondition')
})

test('同期で先頭と途中に phase が増えれば、位相順に並べ直し、依存先が新しい Issue の本文も直す。人が直した本文は直す直前に読み直して問う', (t) => {
  const { state, gh } = setup(t)
  cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(approveAndNext(state).stop, 'complete')
  const marker = readOut(state, 'issue.json').marker
  const num = (key) => readOut(state, 'issue.json').issues.find((x) => x.key === key)
  gh.edit((x) => { x.issues.find((i) => i.number === num('phase:P2').number).body = '人が書いた本文' })

  const landings = [
    { id: 'P0', purpose: '準備', depends_on: [], units: [] },
    { id: 'P1', purpose: '読み込みの土台', depends_on: ['P0'], units: ['U1'] },
    { id: 'P3', purpose: '間に入る', depends_on: ['P1'], units: [] },
    { id: 'P2', purpose: '速さ', depends_on: ['P3'], units: ['U2'] },
  ]
  putInputs(state, { design: designFixture({ version: 'd2', landings }) })
  const r = approveAndNext(state)
  assert.equal(r.stop, 'needs_input')
  assert.deepEqual(r.questions.map((q) => q.id), ['edited:phase:P2'])
  const s = gh.read()
  const parent = num('parent').number
  assert.deepEqual(s.subs[parent], ['P0', 'P1', 'P3', 'P2'].map((p) => num(`phase:${p}`).id), '位相順に並ぶ')
  assert.equal(s.issues.find((i) => i.number === num('phase:P2').number).body, '人が書いた本文')
  const p1 = s.issues.find((i) => i.number === num('phase:P1').number)
  assert.ok(p1.body.includes(`- #${num('phase:P0').number}`), '依存先が新しい Issue の本文を直す')
  assert.equal(byMarker(s, marker, 'phase:P0').length, 1)
})
