// 通し（references/design.md「発行の手順と記録」「再開」「同期」「止まり方」）。gh を PATH の差し替えに置き、1 つの場で状況をつなげる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { markerLine } from './issue-core.mjs'
import { symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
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
  // 問いが残らなければ止まりを外す。外さないと loom の plan が同じ needs_input を拾い続ける。
  assert.equal(readOut(state, 'status.json').stopped, null, 'answer の後に needs_input の止まりが残らない')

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
  assert.equal(readOut(state, 'status.json').stopped, null, '最後の問いを受け流した後に needs_input の止まりが残らない')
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
  const text = Object.fromEntries(r.questions.map((q) => [q.id, q.text]))
  assert.match(text['removed:phase:P1'], /phase が 1 つになり親の本文へ入った/, 'landings に残る phase は、無いとは言わない')
  assert.match(text['removed:phase:P2'], /今の landings に無い/)
  // 問いの一部（approve）に答えても、残りの問いがあれば止まりは外れず、理由は残りの問いに替わる。最後の問いを受け流して初めて外れる。
  assert.equal(cli('answer', '--state', state, '--id', 'approve', '--text', r.draft_hash).ok, true)
  const half = readOut(state, 'status.json')
  assert.equal(half.stopped.stop, 'needs_input')
  assert.deepEqual(half.stopped.reasons, ['受け流されていない問いがある'])
  assert.deepEqual(half.questions.map((q) => q.id).sort(), ['removed:phase:P1', 'removed:phase:P2'])
  assert.equal(cli('dismiss', '--state', state, '--id', 'removed:phase:P1', '--reason', '残す').ok, true)
  assert.equal(readOut(state, 'status.json').stopped.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', state, '--id', 'removed:phase:P2', '--reason', '残す').ok, true)
  assert.equal(readOut(state, 'status.json').stopped, null)
})

test('sub-issue の口が無ければ sub_issues_unavailable で止まる', (t) => {
  const { state, gh } = setup(t, { gh: { no_sub_issues: true } })
  cli('init', '--state', state, '--repo', 'o/r')
  const r = approveAndNext(state)
  assert.equal(r.stop, 'blocked')
  assert.equal(r.cause, 'sub_issues_unavailable')
  // 口の有無は親ができるまで読めないので、親だけが先にでき、phase の Issue は作らない。
  assert.deepEqual(gh.mutations().map((m) => `${m.method} ${m.route}`), ['POST repos/o/r/issues'])
  assert.equal(cli('next', '--state', state).cause, 'sub_issues_unavailable')
  assert.deepEqual(gh.mutations().map((m) => `${m.method} ${m.route}`), ['POST repos/o/r/issues'], '呼び直しても親を作り直さない')
})

test('symlink（.agents/skills/issue のような）越しに CLI を流しても動く', (t) => {
  const { state } = setup(t)
  const link = path.join(path.dirname(state), 'issue-link')
  symlinkSync(path.dirname(fileURLToPath(import.meta.url)), link)
  const r = spawnSync(process.execPath, [path.join(link, 'issue-cli.mjs'), 'init', '--state', state, '--repo', 'o/r'], { encoding: 'utf8' })
  assert.equal(JSON.parse(r.stdout).ok, true, r.stderr)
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

// 作った後・記録の前に落ちた Issue を、目印で採る。採った本文が今の描画と違えば、人が直した本文と同じに直さず問う（LoomIssue.tla の Adopt）。
test('落ちた後に設計が変わっても、人が直しても、目印で採った本文は直さず問い、手順の誤りで落ちない', (t) => {
  for (const human of [false, true]) {
    const { state, gh } = setup(t)
    cli('init', '--state', state, '--repo', 'o/r')
    const marker = readOut(state, 'issue.json').marker
    gh.edit((s) => { s.faults = [{ op: 'create', effect: true, skip: 1 }] }) // P1 を作った後に落ちる
    assert.equal(approveAndNext(state).stop, 'blocked')
    const [p1] = byMarker(gh.read(), marker, 'phase:P1')
    if (human) gh.edit((s) => { const x = s.issues.find((i) => i.id === p1.id); x.body = `人が書いた本文\n\n${markerLine(marker, 'phase:P1')}\n` })
    else putInputs(state, { design: designFixture({ version: 'd2', docs: { U1: '# U1\n\n変えた。\n' } }) })
    const r = human ? cli('next', '--state', state) : approveAndNext(state)
    assert.equal(r.code, 0, JSON.stringify(r))
    assert.equal(r.stop, 'needs_input', JSON.stringify(r))
    assert.deepEqual(r.questions.map((q) => q.id), ['edited:phase:P1'])
    assert.equal(readOut(state, 'issue.json').issues.find((x) => x.key === 'phase:P1').body_hash, null, '採った本文の指紋は不明')
    const again = cli('next', '--state', state)
    assert.deepEqual(again.questions.map((q) => q.id), ['edited:phase:P1'], '呼び直しても直さない')
    const patched = gh.mutations().filter((c) => c.method === 'PATCH' && c.route.endsWith(`/issues/${p1.number}`))
    assert.deepEqual(patched, [], '採った本文を直さない')
    assert.equal(cli('dismiss', '--state', state, '--id', 'edited:phase:P1', '--reason', '残す').ok, true)
    assert.equal(cli('next', '--state', state).stop, 'complete')
    assert.equal(byMarker(gh.read(), marker, 'phase:P1').length, 1, '二重に作らない')
  }
})

test('既にある phase の位相順が変われば、承認の後に並べ直す。人が外した・並べ替えた sub-issue は承認した下書きのとおりに戻し、下書きが変われば承認を待つ', (t) => {
  const { state, gh } = setup(t)
  cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(approveAndNext(state).stop, 'complete')
  const num = (key) => readOut(state, 'issue.json').issues.find((x) => x.key === key)
  const parent = num('parent').number
  const [p1, p2] = [num('phase:P1').id, num('phase:P2').id]

  // 依存を反転させる（P2 が先）。本文も変わる。並べ直しは下書きに reorder として出す。
  const flipped = [{ id: 'P2', purpose: '速さ', depends_on: [], units: ['U2'] }, { id: 'P1', purpose: '読み込みの土台', depends_on: ['P2'], units: ['U1'] }]
  putInputs(state, { design: designFixture({ version: 'd2', landings: flipped }) })
  const a = cli('next', '--state', state)
  assert.equal(a.stop, 'needs_input')
  assert.deepEqual(gh.read().subs[parent], [p1, p2], '承認の前は並べ直さない')
  assert.equal(readOut(state, 'draft.json').items.filter((x) => x.reorder).length, 1)
  cli('answer', '--state', state, '--id', 'approve', '--text', a.draft_hash)
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.deepEqual(gh.read().subs[parent], [p2, p1], '位相順に並べ直す')

  // 人が P1 を外す・並べ替える。下書きは承認したものと同じなので、そのとおりに結び直し、並べ直す。
  gh.edit((s) => { s.subs[parent] = [p2] })
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.deepEqual(readOut(state, 'draft.json').items.filter((x) => x.link).map((x) => x.key), ['phase:P1'], '結ぶ操作を下書きに出す')
  assert.deepEqual(gh.read().subs[parent], [p2, p1])
  gh.edit((s) => { s.subs[parent] = [p1, p2] })
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.deepEqual(gh.read().subs[parent], [p2, p1])

  // 人が P1 を外した後に設計の版だけが変わる（本文は同じ）と、前の承認で結ばない（結ぶ・並べるも今の下書きの承認を要る）。
  gh.edit((s) => { s.subs[parent] = [p2] })
  putInputs(state, { design: designFixture({ version: 'd3', landings: flipped }) })
  const b = cli('next', '--state', state)
  assert.equal(b.stop, 'needs_input')
  assert.ok(readOut(state, 'draft.json').items.every((x) => x.op === 'keep'), '本文の操作は無い')
  assert.deepEqual(gh.read().subs[parent], [p2], '承認の前は結ばない')
  cli('answer', '--state', state, '--id', 'approve', '--text', b.draft_hash)
  assert.equal(cli('next', '--state', state).stop, 'complete')
  assert.deepEqual(gh.read().subs[parent], [p2, p1])
})

test('並べるが作用なしに落ちても作用の後に落ちても、呼び直しで位相順に揃い、作る・結ぶを作用なしに落としても二重にしない', (t) => {
  for (const [op, effect] of [['order', false], ['order', true], ['create', false], ['link', false]]) {
    const { state, gh } = setup(t)
    cli('init', '--state', state, '--repo', 'o/r')
    const marker = readOut(state, 'issue.json').marker
    // P1 を先頭以外に置くため、人の sub-issue を 1 つ先に結んでおく。
    gh.edit((s) => { s.issues.push({ number: 99, id: 9999, title: '人', body: '人の Issue', state: 'open' }) })
    if (op !== 'order') gh.edit((s) => { s.faults = [{ op, effect }] })
    let r = approveAndNext(state)
    if (op === 'order') {
      // 作って結んだ直後は位相順に並ぶので、並べる口は呼ばれない。人の sub-issue を足して並びを崩してから流す。
      assert.equal(r.stop, 'complete', `${op} は並びが既に揃えば呼ばれない`)
      assert.ok(!gh.read().calls.some((c) => c.route.endsWith('/priority')))
      const parent = readOut(state, 'issue.json').issues.find((x) => x.key === 'parent').number
      gh.edit((s) => { s.subs[parent] = [9999, ...s.subs[parent]].reverse(); s.faults = [{ op, effect }] })
      r = cli('next', '--state', state)
    }
    assert.equal(r.stop, 'blocked', `${op}/${effect}`)
    assert.equal(r.cause, 'gh_failed')
    const done = cli('next', '--state', state)
    assert.equal(done.stop, 'complete', `${op}/${effect}: ${JSON.stringify(done)}`)
    const s = gh.read()
    for (const key of ['parent', 'phase:P1', 'phase:P2']) assert.equal(byMarker(s, marker, key).length, 1, `${op}/${effect} ${key}`)
    const rec = readOut(state, 'issue.json').issues
    const parent = rec.find((x) => x.key === 'parent').number
    const ids = s.subs[parent].filter((id) => id !== 9999)
    assert.deepEqual(ids, ['phase:P1', 'phase:P2'].map((k) => rec.find((x) => x.key === k).id), `${op}/${effect}: 位相順`)
  }
})

test('写しの指紋が設計の契約と合わなければ、init は precondition で拒む', (t) => {
  const { state, gh } = setup(t)
  writeFileSync(path.join(state, 'out', 'design', 'docs', 'U2.md'), '# U2\n\n書き換えた。\n')
  const r = cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(r.code, 2)
  assert.equal(r.cause, 'precondition')
  assert.ok(r.problems.some((p) => p.startsWith('設計の写しを読めない: docs/U2.md')), JSON.stringify(r.problems))
  assert.deepEqual(gh.read().calls, [], 'gh を呼ばない')
})

test('下書きを描いた後に GitHub を読めず止まれば、承認の相手は draft.json に書いた前の下書きのまま', (t) => {
  const { state, gh } = setup(t)
  cli('init', '--state', state, '--repo', 'o/r')
  assert.equal(approveAndNext(state).stop, 'complete')
  const shown = readOut(state, 'draft.json').hash
  putInputs(state, { design: designFixture({ version: 'd2', docs: { U2: '# U2\n\n変えた。\n' } }) })
  gh.edit((s) => { s.faults = [{ op: 'get' }] })
  const b = cli('next', '--state', state)
  assert.equal(b.stop, 'blocked')
  assert.equal(b.draft_hash, shown, '見せていない下書きの指紋を出さない')
  assert.equal(readOut(state, 'draft.json').hash, shown)
  const a = cli('next', '--state', state)
  assert.equal(a.stop, 'needs_input')
  assert.notEqual(a.draft_hash, shown)
  assert.equal(readOut(state, 'draft.json').hash, a.draft_hash)
})
