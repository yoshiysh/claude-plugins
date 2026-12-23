// 未解決事項の行（references/api.md「未解決事項の行」）: 保存と再読込、循環・根拠の無い開き直しの拒否（R1・R4）、依る先だけの失効（T9）、
// 旧い記録の読み方。書くのは手がかりの record、読むのは readRun だけで、置き場の根は一時ディレクトリに向ける。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LedgerError, openLedger, readRun, reopenGroundOf } from './api.mjs'
import { appendRun } from './runlog.mjs'
import { frame, makeState, skillFile, tmpRoot, validGoal } from './test-harness.mjs'

const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

const G = '処理の再起動の判定を場合ごとに決める'
const C = '二重に起動しないことを確かめられる'
const goal = () => validGoal({
  goal: [{ id: 'G1', text: G, cites: [{ source: 'request', quote: '再起動' }] }],
  criteria: [{ id: 'C1', text: C, cites: [{ source: 'request', quote: '二重' }], kind: 'none' }],
})
const V = { goal: 'g1', basis: 'b1', target: 't1', check: 'c1' }
const quote = (text, at = 'docs/prd.md') => ({ kind: 'quote', at, text })
const seen = (text, at = '停止を確認') => ({ kind: 'observation', at, text })

function board(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  process.env.LOOM_RUNS_ROOT = path.join(root, 'runs-root')
  t.after(() => { process.env.LOOM_RUNS_ROOT = SAFE_ROOT })
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  openLedger(skillFile(root, 'goal'), state).writeContract('goal.json', goal())
  // 口は呼ぶたびに開き直す（手元の状態でなく、保存した行だけから続く）。
  const loom = () => openLedger(skillFile(root, 'loom'), state)
  loom().init(frame(), { repo })
  const { run_dir: dir } = loom().ownRun()
  const put = (kind, subject, item, o = {}) => loom().record({ kind, stage: 'spec', round: 1, subject, item, ...o })
  const file = path.join(dir, 'rows.jsonl')
  return {
    root, state, dir, file, loom, put,
    text: () => readFileSync(file, 'utf8'),
    tracked: () => readRun(dir).tracked,
    states: () => Object.fromEntries(readRun(dir).tracked.items.map((i) => [i.id, i.state])),
    item: (id) => readRun(dir).tracked.items.find((i) => i.id === id),
    root1: (id = 'I1', needs = []) => put('item', id, { requirement: 'G1', quote: G, needs }),
    split: (id, ...children) => put('split', id, { children: children.map((c) => (typeof c === 'string' ? { id: c, quote: `${c} の受け持つ文` } : c)) }),
    premise: (id, d = {}, o = {}) => put('premise', id, { source: 'judgment', text: `${id} の値`, ...d }, { refs: [`decision:${id}`], ...o }),
    resolve: (id, evidence = [seen(`${id} は期待どおり`, id)], o = {}) => put('resolve', id, { evidence }, { versions: V, refs: [`check:${id}`], ...o }),
    reopen: (id, d, o = {}) => put('reopen', id, d, { versions: V, ...o }),
  }
}
const refused = (rule) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra.cause, 'run_item_refused', e.message)
  assert.equal(e.extra.rule, rule, e.message)
  return true
}
const invalid = (re) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra.cause, 'run_row_invalid', e.message)
  assert.match(e.message, re)
  return true
}
// 拒んだ行は記録を 1 バイトも変えない。
const keeps = (b, fn, want) => {
  const before = b.text()
  assert.throws(fn, want)
  assert.equal(b.text(), before)
}

// ---------------- 保存と再読込 ----------------

test('要求・親子・前提の出典・証拠の版・再開の理由を行から組み直し、別の口で読んでも同じ残件になる', (t) => {
  const b = board(t)
  b.root1()
  b.premise('P1', { source: 'judgment', text: '確認の上限は 3 回' })
  b.split('I1', { id: 'I1a', quote: G, case: '稼働中' }, { id: 'I1b', quote: G, case: '確認不能' })
  b.put('item', 'I1b', { needs: ['P1'] })
  b.resolve('I1a', [quote('稼働中なら状態を維持する', 'docs/prd.md#RS-004')])
  b.resolve('I1b')
  b.reopen('I1b', { reason: 'evidence', evidence: [seen('失敗にならず待ち続けた', '確認不能')] }, { refs: ['finding:F-020'] })

  const got = b.tracked()
  assert.deepEqual(got.remaining, ['I1', 'I1b'])
  assert.deepEqual(got.items[0], {
    id: 'I1', state: 'split', requirement: { id: 'G1', quote: G, case: null }, attached: true, parents: [],
    children: [{ id: 'I1a', quote: G, case: '稼働中' }, { id: 'I1b', quote: G, case: '確認不能' }], needs: [], evidence: [], versions: null, refs: [], reopened: null, hold: null,
  })
  assert.deepEqual(got.items[1], {
    id: 'I1a', state: 'resolved', requirement: null, attached: true, parents: ['I1'], children: [], needs: [],
    evidence: [quote('稼働中なら状態を維持する', 'docs/prd.md#RS-004')], versions: V, refs: ['check:I1a'], reopened: null, hold: null,
  })
  const { reopened, ...i1b } = got.items[2]
  assert.deepEqual(i1b, { id: 'I1b', state: 'open', requirement: null, attached: true, parents: ['I1'], children: [], needs: ['P1'], evidence: [], versions: null, refs: [], hold: null })
  assert.equal(reopened.reason, 'evidence')
  const row = readRun(b.dir).rows.find((r) => r.seq === reopened.seq)
  assert.deepEqual([row.kind, row.subject, row.state, row.refs], ['reopen', 'I1b', 'open', ['finding:F-020']])
  assert.deepEqual(got.premises, [{ id: 'P1', source: 'judgment', text: '確認の上限は 3 回', needs: [], evidence: [], versions: { goal: null, basis: null, target: null, check: null }, refs: ['decision:P1'], stale: false }])

  assert.deepEqual(b.loom().runOf('loom').tracked, got)
})

test('中断で残った書きかけの行は読まず、再送した行が同じ残件に続く', (t) => {
  const b = board(t)
  b.root1()
  b.resolve('I1')
  const whole = b.text()
  truncateSync(b.file, Buffer.byteLength(whole) - 5)
  assert.deepEqual(b.tracked().remaining, ['I1'])
  b.resolve('I1')
  assert.deepEqual(b.tracked().remaining, [])
})

test('停止と再開を挟んでも残件は変わらず、事項の行は停止も未確定の手も動かさない', (t) => {
  const b = board(t)
  b.root1()
  b.loom().finish({ stop: 'limit' })
  b.root1('I2')
  assert.equal(readRun(b.dir).stopped, true)
  b.loom().record({ kind: 'start', stage: 'spec', round: 1, subject: 'hand:2', state: 'started' })
  b.resolve('I1')
  const run = readRun(b.dir)
  assert.equal(run.stopped, false)
  assert.deepEqual(run.unsettled.map((u) => u.subject), ['hand:2'])
  assert.deepEqual(run.tracked.remaining, ['I2'])
})

test('同じ行の再送は足さず、間に開き直しか失効があれば同じ中身でも新しい行として残す', (t) => {
  const b = board(t)
  b.premise('P1')
  b.root1('I1', ['P1'])
  b.resolve('I1')
  const before = b.text()
  assert.equal(b.root1('I1', ['P1']).duplicate, true, '登録の再送')
  assert.equal(b.resolve('I1').duplicate, true, '解決の再送')
  assert.equal(b.premise('P1').duplicate, true, '前提の再送')
  assert.equal(b.text(), before)

  b.premise('P1', { text: '別の値', reason: 'correction' }, { refs: ['answer:1'] })
  assert.equal(b.item('I1').state, 'open')
  assert.equal(b.resolve('I1').duplicate, false, '失効の後の確かめ直し')
  assert.equal(b.item('I1').state, 'resolved')
  // 2 回目の開き直しは、段・周・対象が 1 回目と同じでも残る。
  for (const n of [1, 2]) {
    assert.equal(b.reopen('I1', { reason: 'correction' }, { refs: [`answer:again-${n}`] }).duplicate, false)
    b.resolve('I1')
  }
  assert.equal(readRun(b.dir).rows.filter((r) => r.kind === 'reopen').length, 2)
})

// ---------------- R1: 循環 ----------------

const CYCLES = [
  ['自分に依る事項', (b) => () => b.put('item', 'I1', { needs: ['I1'] })],
  ['子が親に依る', (b) => { b.split('I1', 'A'); return () => b.put('item', 'A', { needs: ['I1'] }) }],
  ['孫に祖先を置く', (b) => { b.split('I1', 'A'); b.split('A', 'B'); return () => b.split('B', 'I1') }],
  ['親子と「依る」を合わせた循環', (b) => { b.root1('I2', ['I1']); b.split('I1', 'A'); return () => b.split('A', 'I2') }],
  ['前提を挟む循環', (b) => { b.premise('P1', { needs: ['I1'] }); return () => b.put('item', 'I1', { needs: ['P1'] }) }],
  ['前提どうし', (b) => { b.premise('P1'); b.premise('P2', { needs: ['P1'] }); return () => b.premise('P1', { needs: ['P2'], reason: 'correction' }, { refs: ['answer:1'] }) }],
  ['親と同じ文・同じ場合の子', (b) => () => b.split('I1', { id: 'A', quote: `  ${G} ` })],
  ['祖父と同じ範囲の孫', (b) => { b.split('I1', 'A'); return () => b.split('A', { id: 'B', quote: G, case: null }) }],
]
for (const [name, arrange] of CYCLES) {
  test(`R1: ${name}を拒み、記録を変えない`, (t) => {
    const b = board(t)
    b.root1()
    keeps(b, arrange(b), refused('R1'))
  })
}

test('同じ子を 2 つの親が持つ・同じ前提に 2 つの事項が依る合流は循環でない', (t) => {
  const b = board(t)
  b.premise('P1')
  b.root1('I1', ['P1'])
  b.root1('I2', ['P1'])
  b.split('I1', 'A')
  b.split('I2', 'A')
  assert.deepEqual(b.item('A').parents, ['I1', 'I2'])
})

// ---------------- R4: 根拠の無い開き直し ----------------

const S1 = '確定した条件を優先する'
const UNGROUNDED = [
  ['照らした文だけを示す', { reason: 'evidence', evidence: [quote(S1)] }],
  ['照らした文の空白違いと path の綴り違い', { reason: 'evidence', evidence: [quote('確定した条件を優先する ', './docs/prd.md')] }],
  ['照らした文の一部を引き直す', { reason: 'evidence', evidence: [quote('条件を優先する')] }],
  ['同じ場合の同じ観測', { reason: 'evidence', evidence: [seen('拒まれた')] }],
  ['指摘の id だけを変える', { reason: 'evidence', evidence: [quote(S1)] }, { refs: ['finding:NEW-9'] }],
  ['証拠を示さない', { reason: 'evidence' }],
  ['版が同じ', { reason: 'version' }],
  ['goal の版だけが違う', { reason: 'version' }, { versions: { ...V, goal: 'g2' } }],
  ['使い終えた訂正の記録', { reason: 'correction' }, { refs: ['check:I1'] }],
]
for (const [name, item, o] of UNGROUNDED) {
  test(`R4: ${name}だけの開き直しを拒み、記録を変えない`, (t) => {
    const b = board(t)
    b.root1()
    b.resolve('I1', [quote(S1), seen('拒まれた')])
    keeps(b, () => b.reopen('I1', item, o), refused('R4'))
    assert.equal(b.item('I1').state, 'resolved')
  })
}
const GROUNDED = [
  ['照らしていない文', { reason: 'evidence', evidence: [quote(S1), quote('ゲストは入力が必須')] }],
  ['同じ場合の新しい観測', { reason: 'evidence', evidence: [seen('2 回起動した')] }],
  ['照らす先の版の変化', { reason: 'version' }, { versions: { ...V, basis: 'b2' } }],
  ['対象の版の変化', { reason: 'version' }, { versions: { ...V, target: 't2' } }],
  ['検査条件の版の変化', { reason: 'version' }, { versions: { ...V, check: 'c2' } }],
  ['利用者の訂正', { reason: 'correction' }, { refs: ['answer:1'] }],
]
for (const [name, item, o] of GROUNDED) {
  test(`T9: ${name}があれば開き直し、理由を残す`, (t) => {
    const b = board(t)
    b.root1()
    b.resolve('I1', [quote(S1), seen('拒まれた')])
    const { seq } = b.reopen('I1', item, o)
    assert.deepEqual([b.item('I1').state, b.item('I1').reopened], ['open', { seq, reason: item.reason, from: 'I1' }])
  })
}

test('R4: A → B → A の逆向きの指摘は、B を決めたときに照らした文しか示さなければ拒む（tests/loom-convergence の reversal）', (t) => {
  const b = board(t)
  b.root1()
  b.resolve('I1', [quote('会員は入力を省略できる')])
  b.reopen('I1', { reason: 'evidence', evidence: [quote('ゲストは入力が必須')] }, { refs: ['finding:強化'] })
  b.resolve('I1', [quote('ゲストは入力が必須')], { versions: { ...V, target: 't2' } })
  for (const s of ['会員は入力を省略できる', 'ゲストは入力が必須']) {
    keeps(b, () => b.reopen('I1', { reason: 'evidence', evidence: [quote(s)] }, { versions: { ...V, target: 't2' }, refs: ['finding:緩和'] }), refused('R4'))
  }
})

// reopenGroundOf は行を書かずに R4 と同じ答えを返す。答えの期待値と、同じ証拠・版の reopen の行を R4 が受けるかの両方で照らす。
const GROUNDS = [
  ['同じ文・同じ版', [quote(S1)], V, null],
  ['前の引用の一部', [quote(S1.slice(0, -2))], V, null],
  ['path の書き方だけの違い', [quote(S1, './docs/../docs/prd.md')], V, null],
  ['別の path', [quote(S1, 'docs/spec.md')], V, 'evidence'],
  ['照らしていない文', [quote('別の文')], V, 'evidence'],
  ['basis の版の違い', [quote(S1)], { ...V, basis: 'b2' }, 'evidence'],
  ['check の版の違い', [quote(S1)], { ...V, check: 'c2' }, 'evidence'],
  ['target の版だけの違い', [quote(S1)], { ...V, target: 't2' }, 'version'],
  ['比べない goal の版だけの違い', [quote(S1)], { ...V, goal: 'g2' }, null],
  ['照らした観測', [seen('拒まれた')], V, null],
  ['照らした引用と新しい観測の混在', [quote(S1), seen('通った')], V, 'evidence'],
]
for (const [name, evidence, versions, want] of GROUNDS) {
  test(`R4: reopenGroundOf は ${name} に ${want} を返し、reopen の行の可否と一致する`, (t) => {
    const b = board(t)
    b.root1()
    b.resolve('I1', [quote(S1), seen('拒まれた')])
    const before = b.text()
    assert.equal(reopenGroundOf(readRun(b.dir).rows)('I1', { evidence, versions }), want)
    assert.equal(b.text(), before)
    if (want === null) for (const reason of ['evidence', 'version']) keeps(b, () => b.reopen('I1', { reason, evidence }, { versions }), refused('R4'))
    else {
      b.reopen('I1', { reason: want, evidence }, { versions })
      assert.equal(b.item('I1').state, 'open')
    }
  })
}
test('reopenGroundOf は、開き直せる状態でない事項と記録に無い id を reopen の行と同じく拒む', (t) => {
  const b = board(t)
  b.root1()
  const groundOf = reopenGroundOf(readRun(b.dir).rows)
  assert.throws(() => groundOf('I1', { evidence: [quote(S1)], versions: V }), refused('T'))
  assert.throws(() => groundOf('I9', { evidence: [quote(S1)], versions: V }), invalid(/記録に無い id/))
})

const CITED = [
  ['分解', (b) => { b.root1(); b.put('split', 'I1', { children: [{ id: 'A', quote: 'A の受け持つ文' }] }, { refs: ['same'] }) }],
  ['要求からの登録', (b) => { b.put('item', 'I1', { requirement: 'G1', quote: G }, { refs: ['same'] }); b.split('I1', 'A') }],
  ['依る先の置き換え', (b) => { b.root1(); b.put('item', 'I1', { needs: [] }, { refs: ['same'] }); b.split('I1', 'A') }],
]
for (const [name, arrange] of CITED) {
  test(`R4: ${name}の行で使った refs を訂正の記録に使い回す開き直しを拒み、新しい refs なら通す`, (t) => {
    const b = board(t)
    arrange(b)
    keeps(b, () => b.reopen('I1', { reason: 'correction' }, { refs: ['same'] }), refused('R4'))
    assert.equal(b.item('I1').state, 'split')
    b.reopen('I1', { reason: 'correction' }, { refs: ['same', 'answer:1'] })
    assert.equal(b.item('I1').state, 'open')
  })
}

test('R4: 既に在る前提を、根拠なしか照らした文だけで変えることを拒む（前提の差し替えで事項を開き直させない）', (t) => {
  const b = board(t)
  b.premise('P1', { source: 'fact', evidence: [quote(S1)] }, { versions: V })
  b.root1('I1', ['P1'])
  b.resolve('I1')
  const change = (d) => () => b.premise('P1', { source: 'fact', text: '逆の事実', evidence: [quote(S1)], ...d }, { versions: V })
  keeps(b, change({}), refused('R4'))
  keeps(b, change({ reason: 'evidence' }), refused('R4'))
  keeps(b, change({ reason: 'version' }), refused('R4'))
  assert.equal(b.item('I1').state, 'resolved')
})

// 版を渡さずに残した行は、後の行が版を持っていても、版の変化を根拠にできない。
const VERSIONLESS = [
  ['分解', (b, versions) => { b.root1(); b.put('split', 'I1', { children: [{ id: 'A', quote: 'A の受け持つ文' }] }, versions) }, (b, versions) => b.reopen('I1', { reason: 'version' }, versions), (b) => b.item('I1').state === 'open'],
  ['解決を開き直した後の分解', (b, versions) => {
    b.root1()
    b.resolve('I1')
    b.reopen('I1', { reason: 'correction' }, { refs: ['answer:1'] })
    b.put('split', 'I1', { children: [{ id: 'A', quote: 'A の受け持つ文' }] }, versions)
  }, (b, versions) => b.reopen('I1', { reason: 'version' }, versions), (b) => b.item('I1').state === 'open'],
  ['前提', (b, versions) => b.premise('P1', {}, versions), (b, versions) => b.premise('P1', { text: '別の値', reason: 'version' }, versions), (b) => b.tracked().premises[0].text === '別の値'],
]
const noVersions = (e) => refused('R4')(e) && /比べられる版が無い/.test(e.message)
for (const [name, arrange, change, changed] of VERSIONLESS) {
  test(`R4: 版の無い${name}は版の変化で変えられず、版を残していれば変えられる`, (t) => {
    const next = { versions: { ...V, basis: 'b2' } }
    const without = board(t)
    arrange(without, {})
    keeps(without, () => change(without, next), noVersions)
    const withV = board(t)
    arrange(withV, { versions: V })
    change(withV, next)
    assert.ok(changed(withV))
  })
}
test('R4: 版を持つ前提も、版を渡さない行では版の変化で変えられない', (t) => {
  const b = board(t)
  b.premise('P1', {}, { versions: V })
  keeps(b, () => b.premise('P1', { text: '別の値', reason: 'version' }), noVersions)
})

// ---------------- T9: 失効 ----------------

// I1 → { A, B }。A は P2 → P1 に、B は P3 に依る。I2 は A に依り、I3 は何にも依らない。
function graph(t) {
  const b = board(t)
  b.premise('P1')
  b.premise('P2', { needs: ['P1'] })
  b.premise('P3')
  b.root1('I1')
  b.split('I1', 'A', 'B')
  b.put('item', 'A', { needs: ['P2'] })
  b.put('item', 'B', { needs: ['P3'] })
  b.root1('I2', ['A'])
  b.put('item', 'I3', { requirement: 'C1', quote: C })
  for (const id of ['A', 'B', 'I1', 'I2', 'I3']) b.resolve(id)
  return b
}
const correct = (b, id) => b.premise(id, { text: '直した値', reason: 'correction' }, { refs: ['answer:1'] })
const LOST = [
  ['P1', (b) => correct(b, 'P1'), ['I1', 'A', 'I2'], { I1: 'split', A: 'open', B: 'resolved', I2: 'open', I3: 'resolved' }, { P1: false, P2: true, P3: false }],
  ['P3', (b) => correct(b, 'P3'), ['I1', 'B'], { I1: 'split', A: 'resolved', B: 'open', I2: 'resolved', I3: 'resolved' }, { P1: false, P2: false, P3: false }],
  ['A', (b) => b.reopen('A', { reason: 'version' }, { versions: { ...V, target: 't2' } }), ['I1', 'A', 'I2'], { I1: 'split', A: 'open', B: 'resolved', I2: 'open', I3: 'resolved' }, { P1: false, P2: false, P3: false }],
  ['I3', (b) => b.reopen('I3', { reason: 'correction' }, { refs: ['answer:1'] }), ['I3'], { I1: 'resolved', A: 'resolved', B: 'resolved', I2: 'resolved', I3: 'open' }, { P1: false, P2: false, P3: false }],
]
for (const [id, change, remaining, states, stale] of LOST) {
  test(`T9: ${id} が変わると、それに直接か間接に依る先だけが失効する`, (t) => {
    const b = graph(t)
    const untouched = Object.fromEntries(b.tracked().items.map((i) => [i.id, i]))
    const { seq } = change(b)
    const got = b.tracked()
    assert.deepEqual(Object.fromEntries(got.items.map((i) => [i.id, i.state])), states)
    assert.deepEqual(got.remaining, remaining)
    assert.deepEqual(Object.fromEntries(got.premises.map((p) => [p.id, p.stale])), stale)
    for (const i of got.items) {
      if (i.state === 'resolved') assert.deepEqual(i, untouched[i.id], `${i.id} は証拠と版を含めて変わらない`)
      else if (i.id !== id) assert.deepEqual([i.reopened, i.evidence, i.versions], [{ seq, reason: 'dependency', from: id }, [], null], `${i.id} は失効の元を持ち、前の証拠を今の証拠に見せない`)
    }
  })
}

test('T9: 依る前提が変わった分解済みの事項は未解決に戻り、子の解決は変わらない', (t) => {
  const b = board(t)
  b.premise('P1')
  b.root1('I1', ['P1'])
  b.split('I1', 'A', 'B')
  b.resolve('A')
  correct(b, 'P1')
  assert.deepEqual(b.states(), { I1: 'open', A: 'resolved', B: 'open' })
  // 分け直した子だけが残件になり、外れた子は残件に数えない。
  b.split('I1', 'A', 'D')
  assert.deepEqual(b.tracked().remaining, ['I1', 'D'])
})

test('T9: 失効した前提は同じ中身で確かめ直せ、失効していない前提の再送とは区別する', (t) => {
  const b = graph(t)
  correct(b, 'P1')
  assert.equal(b.premise('P2', { needs: ['P1'] }).duplicate, false)
  assert.equal(b.tracked().premises.find((p) => p.id === 'P2').stale, false)
})

// ---------------- 状態と形 ----------------

test('状態に合わない行を拒み、記録を変えない', (t) => {
  const b = board(t)
  b.root1()
  b.root1('I2')
  b.resolve('I2')
  keeps(b, () => b.reopen('I1', { reason: 'correction' }, { refs: ['answer:1'] }), refused('T'))
  keeps(b, () => b.split('I2', 'A'), refused('T'))
  keeps(b, () => b.put('item', 'I2', { needs: [] }), refused('T'))
  keeps(b, () => b.resolve('I2', [seen('別の証拠')]), refused('T'))
  keeps(b, () => b.put('item', 'I1', { requirement: 'C1', quote: C }), refused('T'))
})

const OK = { evidence: [seen('通った')] }
const BAD = [
  ['item が無い', 'item', 'X', undefined, {}, /object でない/],
  ['知らない欄', 'item', 'X', { requirement: 'G1', quote: G, by: 'loom' }, {}, /知らない欄/],
  ['goal に無い要求', 'item', 'X', { requirement: 'G9', quote: G }, {}, /無い要求: G9/],
  ['要求の文に無い引用', 'item', 'X', { requirement: 'G1', quote: 'goal に書かれていない要求の文' }, {}, /引用が合わない/],
  ['要求の無い新しい事項', 'item', 'X', { needs: [] }, {}, /記録に無い id: X/],
  ['記録に無いものに依る', 'item', 'I1', { needs: ['P9'] }, {}, /記録に無い id: P9/],
  ['前提を事項として解決する', 'resolve', 'P1', OK, { versions: V }, /前提で/],
  ['事項を前提として記録する', 'premise', 'I1', { source: 'judgment', text: 'x' }, { refs: ['d:1'] }, /事項で/],
  ['出典の無い前提', 'premise', 'X', { source: 'judgment', text: 'x' }, {}, /出典/],
  ['知らない出どころ', 'premise', 'X', { source: 'answer', text: 'x' }, { refs: ['d:1'] }, /source/],
  ['証拠の無い事実', 'premise', 'X', { source: 'fact', text: 'x' }, { refs: ['d:1'] }, /unverified/],
  ['空の分解', 'split', 'I1', { children: [] }, {}, /children/],
  ['重なる子', 'split', 'I1', { children: [{ id: 'A', quote: 'a' }, { id: 'A', quote: 'b' }] }, {}, /重ならない/],
  ['証拠の無い解決', 'resolve', 'I1', { evidence: [] }, { versions: V }, /evidence が無い/],
  ['版の無い解決', 'resolve', 'I1', OK, {}, /basis・target・check/],
  ['対象の版だけが無い解決', 'resolve', 'I1', OK, { versions: { ...V, target: null } }, /に target の版/],
  ['判断を証拠にする', 'resolve', 'I1', { evidence: [{ kind: 'judgment', at: 'x', text: 'y' }] }, { versions: V }, /quote・observation/],
  ['知らない理由', 'reopen', 'I1', { reason: 'rethink' }, { versions: V }, /reason/],
  ['呼び手が状態を申告する', 'resolve', 'I1', OK, { versions: V, state: 'resolved' }, /state は渡せない/],
  ['手の行に item を渡す', 'settle', 'I1', OK, { state: 'done' }, /item は渡せない/],
]
for (const [name, kind, subject, item, o, re] of BAD) {
  test(`形: ${name}行を拒み、記録を変えない`, (t) => {
    const b = board(t)
    b.root1()
    b.premise('P1')
    keeps(b, () => b.put(kind, subject, item, o), invalid(re))
  })
}

test('goal の契約が無ければ、事項を要求に結び付けた行を拒む', (t) => {
  const b = board(t)
  rmSync(path.join(b.state, 'out', 'goal', 'goal.json'))
  keeps(b, () => b.root1(), invalid(/goal の契約が無い/))
})

test('記録の失敗で止めない単独のスキルでも、拒否は握りつぶさずに投げる', (t) => {
  const b = board(t)
  b.loom().finish({ stop: 'complete' })
  const design = openLedger(skillFile(b.root, 'design'), b.state)
  design.init(frame())
  const row = { stage: 'design', round: 1 }
  design.record({ ...row, kind: 'item', subject: 'I1', item: { requirement: 'G1', quote: G } })
  assert.throws(() => design.record({ ...row, kind: 'item', subject: 'I1', item: { needs: ['I1'] } }), refused('R1'))
  assert.throws(() => design.record({ ...row, kind: 'item', subject: 'I1', item: { needs: ['P9'] } }), invalid(/P9/))
})

// ---------------- 旧い記録 ----------------

// 事項の行を足す前（03d5ca13）の書き手が残す形の行。
const OLD = (run) => [
  { kind: 'accept', attempt: null, stage: null, round: null, subject: null, state: 'accepted', run_kind: 'loom', playbook: null },
  { kind: 'start', attempt: 'spec:1:draft', stage: 'spec', round: 1, subject: 'draft', state: 'started' },
  { kind: 'settle', attempt: 'spec:1:draft', stage: 'spec', round: 1, subject: 'draft', state: 'pass', refs: ['finding:F-020'] },
  { kind: 'end', attempt: null, stage: null, round: null, subject: null, state: 'complete', last_settled: 3 },
].map((r, i) => JSON.stringify({ run, seq: i + 1, at: '2026-12-18T00:00:00.000Z', occurrence: 1, versions: { goal: null, basis: null, target: null, check: null }, refs: [], parent: null, ...r }))
const oldRun = (t, n) => {
  const run = '20261218T000000000Z-0a0b0c0d'
  const dir = path.join(tmpRoot(t), run)
  mkdirSync(dir)
  writeFileSync(path.join(dir, 'rows.jsonl'), `${OLD(run).slice(0, n).join('\n')}\n`)
  return dir
}

test('旧い記録: 事項の行が無い記録はそのまま読め、合格や complete の行から残件なし・解決を作らない', (t) => {
  const run = readRun(oldRun(t, 4))
  assert.equal(run.ended, true)
  assert.equal(run.rows.length, 4)
  assert.equal(run.tracked, null)
})

test('旧い記録に続けて事項の行を足せ、前の手の行を証拠に数えない', (t) => {
  const b = board(t)
  assert.equal(b.tracked(), null)
  b.loom().record({ kind: 'settle', stage: 'spec', round: 1, subject: 'I1', state: 'pass', refs: ['finding:F-020'] })
  b.root1()
  assert.deepEqual(b.tracked().remaining, ['I1'])
  assert.deepEqual(b.item('I1').evidence, [])
})

test('書いた後に当てられなくなった行のある記録は、読み飛ばさずに壊れた記録として拒む', (t) => {
  const b = board(t)
  b.root1()
  const bad = { ...JSON.parse(b.text().trim().split('\n').at(-1)), seq: 99, kind: 'item', item: { needs: ['I1'] } }
  appendFileSync(b.file, `${JSON.stringify(bad)}\n`)
  assert.throws(() => readRun(b.dir), (e) => e.extra.cause === 'run_ref_broken')
})

// 保存した解決の行だけを書き換える。遷移としては当てられるので、落ちるのは行の形の照合だけ。
const DAMAGED = [
  ['証拠が空', (r) => { r.item.evidence = [] }, /evidence が無い/],
  ['証拠の欄が欠けた', (r) => { delete r.item.evidence[0].at }, /evidence\[0\]\.at/],
  ['対象の版が無い', (r) => { r.versions.target = null }, /target の版/],
  ['版の欄が無い', (r) => { delete r.versions }, /versions/],
  ['refs の欄が無い', (r) => { delete r.refs }, /揃えた形でない/],
  ['当てた後の状態と違う state', (r) => { r.state = 'open' }, /state/],
  ['別の run の行', (r) => { r.run = 'other' }, /run か seq/],
  ['seq が前の行と重なる', (r) => { r.seq -= 1 }, /run か seq/],
]
for (const [name, damage, re] of DAMAGED) {
  test(`再読込: 解決の行の破損（${name}）を解決と読まず、壊れた記録として読み出しも追記も拒む`, (t) => {
    const b = board(t)
    b.root1()
    b.resolve('I1')
    const lines = b.text().trim().split('\n')
    const row = JSON.parse(lines.pop())
    assert.equal(row.kind, 'resolve')
    damage(row)
    writeFileSync(b.file, `${[...lines, JSON.stringify(row)].join('\n')}\n`)
    const broken = (e) => { assert.equal(e.extra.cause, 'run_ref_broken', e.message); assert.match(e.message, re); return true }
    assert.throws(() => readRun(b.dir), broken)
    const before = b.text()
    assert.throws(() => appendRun(b.dir, { kind: 'item', attempt: 'spec:1:I2', stage: 'spec', round: 1, subject: 'I2', item: { requirement: 'G1', quote: G } }, { policy: 'stop' }), broken)
    assert.equal(b.text(), before)
  })
}

test('保留（T7・T8）: 未解決の事項だけを保留にでき、待つものと再開の条件を持ち、揃ったものの記録で未解決に戻る。保留は残件に数える', (t) => {
  const b = board(t)
  b.root1('I1')
  b.root1('I2')
  b.resolve('I2')
  const h = { waits: 'approval', action: 'main に merge する', resume: '利用者が承認する' }
  assert.throws(() => b.put('hold', 'I2', h), refused('T'), '解決した事項は保留にしない')
  assert.throws(() => b.put('hold', 'I1', { ...h, waits: 'later' }), invalid(/waits/))
  assert.throws(() => b.put('release', 'I1', { arrived: '承認' }, { refs: ['answer:1'] }), refused('T'), '保留でない事項は解かない')
  b.put('hold', 'I1', h)
  assert.equal(b.item('I1').state, 'held')
  assert.deepEqual({ ...b.item('I1').hold, seq: undefined }, { ...h, seq: undefined })
  assert.deepEqual(b.tracked().remaining, ['I1'])
  assert.throws(() => b.put('release', 'I1', { arrived: '承認' }), invalid(/揃ったものの記録/))
  b.put('release', 'I1', { arrived: '承認' }, { refs: ['answer:1'] })
  assert.equal(b.item('I1').state, 'open')
  assert.equal(b.item('I1').hold, null)
})
