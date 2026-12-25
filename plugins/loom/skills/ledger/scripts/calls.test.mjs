// 呼び出しの枠（ingest・claim・query・submit）のうち ledger が行う手順と拒否、pure の関数（references/api.md「呼び出しの枠」「pure」「出来事の形」）。
// 領域の判断は hook で受けるので、hook は記録するだけの偽物にする。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  AUDIT_LAYERS, LAYER_MAP, LedgerError, MAX_ATTEMPTS, QUOTE_MIN, QUOTE_RULE, ROUTE_LAYERS, UNIT_MAX_BYTES,
  addEvent, canon, claimRow, closeCall, fenceMask, freshFile, hashFiles, launchMismatches, lineOf, noProgress, norm,
  openLedger, outsideChanges, packUnitsTo, quoteProblem, recordCall, runTest, sq, submitCmd, unwrap, waveProgress, workflowSource,
} from './api.mjs'
import { frame, isLedgerError, makeState, skillFile, tmpRoot } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const ROW = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
// 開いた呼び出し（今の波 1 を起動済み）。
const pendingOf = (extra = {}) => ({
  call_id: 'c1', step: 'read', wave_id: 1, workers: [{ ...ROW }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }] }], next: null,
  claims: 0, submits: 0, accepted: 0, prev_submits: 0, hints: ['H1'], reported: [], ...extra,
})
const ARGV = { call: 'c1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }

function opened(t, pending = pendingOf()) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const L = openLedger(skillFile(root, 'goal'), state, { lockWaitMs: 50 })
  L.init(frame({ pending }))
  const file = path.join(state, 'goal', 'ledger.json')
  return { root, state, L, file, disk: () => JSON.parse(readFileSync(file, 'utf8')), bytes: () => readFileSync(file, 'utf8') }
}
const spy = (ret) => {
  const calls = []
  const f = (...a) => { calls.push(a); return typeof ret === 'function' ? ret(...a) : ret }
  f.calls = calls
  return f
}
const noIssues = () => []

// ---------------- ingest ----------------

function resultFile(root, v) {
  const f = path.join(root, 'result.json')
  writeFileSync(f, JSON.stringify(v))
  return f
}
const agentRec = (extra = {}) => ({ wave: 1, role: 'reader', label: 'reader-w1', model: 'm1', effort: 'low', stage: 'read', ok: true, ...extra })

test('ingest: 起動の記録と tokens を recordCall で取り込み、hints_read に読ませたヒントを足し、closeWave の後に pending を閉じ、derive の後に rev を 1 増やして保存する', (t) => {
  const { root, L, disk } = opened(t, pendingOf({ submits: 1 }))
  const rev = disk().rev
  const closeWave = spy((x) => { assert.ok(x.pending, 'closeWave は pending を閉じる前に流れる') })
  const derive = spy()
  const promote = spy()
  L.ingest({ call: 'c1', resultFile: resultFile(root, { agents: [agentRec()], tokens: 120 }) }, { validate: noIssues, progressOf: () => 'submits', promote, closeWave, derive })
  const D = disk()
  assert.equal(D.pending, null)
  assert.equal(D.rev, rev + 1)
  assert.equal(D.calls.length, 1)
  assert.equal(D.calls[0].call_id, 'c1')
  assert.equal(D.calls[0].tokens, 120)
  assert.equal(D.agents.length, 1)
  assert.deepEqual(D.hints_read, ['H1'])
  assert.equal(D.fail_streak, 0)
  assert.equal(closeWave.calls.length, 1)
  assert.equal(derive.calls.length, 1)
  assert.equal(promote.calls.length, 0, '記録した次の波が無ければ promote しない')
})

test('ingest: native Workflow の返り値の包み（result・summary・agentCount）も unwrap して受ける', (t) => {
  const { root, L, disk } = opened(t, pendingOf({ submits: 1 }))
  const wrapped = { result: { agents: [agentRec()], tokens: 7 }, summary: '', agentCount: 1 }
  L.ingest({ call: 'c1', resultFile: resultFile(root, wrapped) }, { validate: noIssues, progressOf: () => 'submits', promote: spy(), closeWave: spy(), derive: spy() })
  assert.equal(disk().calls[0].tokens, 7)
})

test('ingest: 進みの無い呼び出しで役が全て欠ければ fail_streak を 1 増やし、欠けた役を agent_missing の出来事に残す', (t) => {
  const { root, L, disk } = opened(t)
  L.ingest({ call: 'c1', resultFile: resultFile(root, { agents: [agentRec({ ok: false })] }) }, { validate: noIssues, progressOf: () => 'submits', promote: spy(), closeWave: spy(), derive: spy() })
  const D = disk()
  assert.equal(D.fail_streak, 1)
  assert.ok(D.events.some((e) => e.kind === 'agent_missing'), JSON.stringify(D.events))
  assert.equal(D.calls[0].tokens, null, 'tokens が無ければ null')
})

test('ingest: 記録した次の波の起動の記録があれば、promote してから締める', (t) => {
  const next = { wave_id: 2, workers: [{ ...ROW }] }
  const { root, L } = opened(t, pendingOf({ submits: 1, next }))
  const promote = spy()
  L.ingest({ call: 'c1', resultFile: resultFile(root, { agents: [agentRec(), agentRec({ wave: 2 })] }) }, { validate: noIssues, progressOf: () => 'submits', promote, closeWave: spy(), derive: spy() })
  assert.equal(promote.calls.length, 1)
})

for (const [what, pending, call] of [['開いた呼び出しが無い', null, 'c1'], ['call_id が違う', pendingOf(), 'c9']]) {
  test(`ingest の拒否（${what}）: LedgerError で拒み、台帳を変えず hook を流さない`, (t) => {
    const { root, L, bytes } = opened(t, pending)
    const before = bytes()
    const closeWave = spy()
    assert.throws(() => L.ingest({ call, resultFile: resultFile(root, { agents: [] }) }, { validate: noIssues, progressOf: () => 'submits', promote: spy(), closeWave, derive: spy() }), isLE)
    assert.equal(bytes(), before)
    assert.equal(closeWave.calls.length, 0)
  })
}

test('ingest: validate が問題を返せば LedgerError で拒み、台帳を変えない', (t) => {
  const { root, L, bytes } = opened(t)
  const before = bytes()
  assert.throws(() => L.ingest({ call: 'c1', resultFile: resultFile(root, { agents: [] }) }, { validate: () => ['古い'], progressOf: () => 'submits', promote: spy(), closeWave: spy(), derive: spy() }), isLE)
  assert.equal(bytes(), before)
})

// ---------------- claim・query・submit ----------------

test('claim: 開いた呼び出しと worker を照らし、take(L, P, row) の結果を返し、take が変えた台帳を保存する', (t) => {
  const { L, disk } = opened(t)
  const rev = disk().rev
  const take = spy((D, P) => { assert.equal(P.call_id, 'c1'); assert.equal(D.pending.call_id, 'c1'); D.taken = true; return { tasks: [{ id: 't1' }] } })
  const out = L.claim(ARGV, { validate: noIssues, take })
  assert.deepEqual(out, { tasks: [{ id: 't1' }] })
  assert.equal(take.calls.length, 1)
  assert.equal(disk().taken, true)
  assert.equal(disk().rev, rev + 1)
})

const BAD_ARGV = [
  ['call が違う', { call: 'c9' }],
  ['worker が行に無い', { worker: 'w9' }],
  ['波が記録に無い', { wave: '7' }],
  ['model が行の値と違う', { model: 'm2' }],
  ['effort が行の値と違う', { effort: 'high' }],
  ['stage が行の値と違う', { stage: 'plan' }],
]
for (const [what, patch] of BAD_ARGV) {
  test(`claim の拒否（${what}）: LedgerError で拒み、台帳を変えず take を流さない`, (t) => {
    const { L, bytes } = opened(t)
    const before = bytes()
    const take = spy({})
    assert.throws(() => L.claim({ ...ARGV, ...patch }, { validate: noIssues, take }), isLE)
    assert.equal(take.calls.length, 0)
    assert.equal(bytes(), before)
  })
}

test('claim: 開いた呼び出しが無ければ拒む', (t) => {
  const { L } = opened(t, null)
  assert.throws(() => L.claim(ARGV, { validate: noIssues, take: spy({}) }), isLE)
})

test('claim は lock を取る: 他の process の lock があれば busy の LedgerError で拒む。query は lock なしで読むので通る', (t) => {
  const { state, L } = opened(t)
  writeFileSync(path.join(state, 'goal', 'ledger.lock'), 'other')
  assert.throws(() => L.claim(ARGV, { validate: noIssues, take: spy({}) }), (e) => isLE(e) && e.extra && e.extra.busy === true)
  const out = L.query(ARGV, { validate: noIssues, inputs: () => ({ files: ['a'] }) })
  assert.deepEqual(out, { files: ['a'] })
})

test('query: 照らしてから inputs(L, P, row, argv) の結果を返し、台帳を保存しない', (t) => {
  const { L, bytes } = opened(t)
  const before = bytes()
  const inputs = spy((D, P, row, argv) => { assert.equal(P.call_id, 'c1'); assert.equal(argv.worker, 'w1'); D.changed = true; return { ok: 1 } })
  assert.deepEqual(L.query(ARGV, { validate: noIssues, inputs }), { ok: 1 })
  assert.equal(inputs.calls.length, 1)
  assert.equal(bytes(), before)
})

for (const [what, patch] of [['call が違う', { call: 'c9' }], ['worker が行に無い', { worker: 'w9' }]]) {
  test(`query の拒否（${what}）: LedgerError で拒み、inputs を流さない`, (t) => {
    const { L } = opened(t)
    const inputs = spy({})
    assert.throws(() => L.query({ ...ARGV, ...patch }, { validate: noIssues, inputs }), isLE)
    assert.equal(inputs.calls.length, 0)
  })
}

test('submit: 照らしてから resultPath の結果のファイルを読んで accept(L, P, row, result) に渡し、台帳を保存する', (t) => {
  const { L, disk } = opened(t)
  const rev = disk().rev
  const f = L.resultPath('c1', 'w1', 't1')
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ notes: ['読んだ'] }))
  const accept = spy((D, P, row, result) => { assert.equal(P.call_id, 'c1'); D.accepted_result = result; return { ok: true } })
  L.submit({ ...ARGV, task: 't1' }, { validate: noIssues, accept })
  assert.equal(accept.calls.length, 1)
  assert.deepEqual(accept.calls[0][3], { notes: ['読んだ'] })
  assert.deepEqual(disk().accepted_result, { notes: ['読んだ'] })
  assert.equal(disk().rev, rev + 1)
})

// 結果のファイルが無いか JSON でなければ、accept に null を渡す（欠けと崩れの数え方はスキルの領域。api.md「呼び出しの枠」）。
for (const [what, write] of [['結果のファイルが無い', null], ['結果のファイルが JSON でない', '{ not json'], ['結果のファイルが空', '']]) {
  test(`submit（${what}）: accept(L, P, row, null) を流し、その返り値を返して台帳を保存する`, (t) => {
    const { L, disk } = opened(t)
    const rev = disk().rev
    if (write !== null) {
      const f = L.resultPath('c1', 'w1', 't1')
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, write)
    }
    const accept = spy({ counted: 'missing' })
    assert.deepEqual(L.submit({ ...ARGV, task: 't1' }, { validate: noIssues, accept }), { counted: 'missing' })
    assert.equal(accept.calls.length, 1)
    assert.equal(accept.calls[0][3], null)
    assert.equal(disk().rev, rev + 1)
  })
}

for (const [what, patch] of [['call が違う', { call: 'c9' }], ['worker が行に無い', { worker: 'w9' }]]) {
  test(`submit の拒否（${what}）: LedgerError で拒み、台帳を変えず accept を流さない`, (t) => {
    const { L, bytes } = opened(t)
    const before = bytes()
    const accept = spy({})
    assert.throws(() => L.submit({ ...ARGV, ...patch, task: 't1' }, { validate: noIssues, accept }), isLE)
    assert.equal(accept.calls.length, 0)
    assert.equal(bytes(), before)
  })
}

// ---------------- pure の関数と値 ----------------

test('MAX_ATTEMPTS は 2、UNIT_MAX_BYTES は 500000', () => {
  assert.equal(MAX_ATTEMPTS, 2)
  assert.equal(UNIT_MAX_BYTES, 500000)
})

test('addEvent: 出来事を { id, cycle, stage, kind, text, ref, unit } の形で L.events に足して返し、id は台帳の通し番号 E<n>', () => {
  const L = { cycle: 2, events: [] }
  const e1 = addEvent(L, { stage: 'design', kind: 'blocked', text: '止まった' })
  assert.deepEqual(e1, { id: 'E1', cycle: 2, stage: 'design', kind: 'blocked', text: '止まった', ref: null, unit: null })
  const e2 = addEvent(L, { stage: 'read', kind: 'agent_missing', text: '返らない', ref: 'r1', unit: 'u1' })
  assert.deepEqual(e2, { id: 'E2', cycle: 2, stage: 'read', kind: 'agent_missing', text: '返らない', ref: 'r1', unit: 'u1' })
  L.cycle = 3
  assert.equal(addEvent(L, { stage: 's', kind: 'k', text: 't' }).id, 'E3', '周が変わっても通し番号')
  assert.deepEqual(L.events.map((e) => e.id), ['E1', 'E2', 'E3'])
})

test('lineOf: roleNames の役の context_tokens の最小から線（tokens × 1/4 × 2）を導き、ほかの役は見ない。どれも無ければ UNIT_MAX_BYTES', () => {
  const roles = { reader: { context_tokens: 1000000 }, judge: { context_tokens: 200000 }, other: { context_tokens: 1000 } }
  assert.equal(lineOf(roles, ['reader', 'judge']), 100000)
  assert.equal(lineOf(roles, ['reader']), 500000)
  assert.equal(lineOf(roles, ['missing']), UNIT_MAX_BYTES)
  assert.equal(lineOf({ reader: { context_tokens: 0 } }, ['reader']), UNIT_MAX_BYTES)
})

test('packUnitsTo: 並びの前から線に収まる所まで詰め（next-fit）、前に戻って詰めない', () => {
  const size = { a: 4, b: 4, c: 3, d: 1, e: 10 }
  assert.deepEqual(packUnitsTo(['a', 'b', 'c', 'd', 'e'], (id) => size[id], 8), [['a', 'b'], ['c', 'd'], ['e']])
  assert.deepEqual(packUnitsTo([], (id) => size[id], 8), [])
})

test('unwrap: native の包み（result・文字列の summary・数の agentCount）だけを外し、ほかはそのまま返す', () => {
  assert.deepEqual(unwrap({ result: { a: 1 }, summary: 's', agentCount: 2 }), { a: 1 })
  for (const v of [{ result: { a: 1 }, summary: 's' }, { result: 1, summary: 1, agentCount: 1 }, [1], null, 'x', { a: 1 }]) assert.deepEqual(unwrap(v), v)
})

test('sq と submitCmd: 単一引用符で包み、submitCmd は node・cliPath・submit・--state・--call・--worker を引用して並べる', () => {
  assert.equal(sq("a'b c"), "'a'\\''b c'")
  assert.equal(submitCmd('/s t', 'c1', { id: 'w1' }, '/x/cli.mjs'), [process.execPath, '/x/cli.mjs', 'submit', '--state', '/s t', '--call', 'c1', '--worker', 'w1'].map(sq).join(' '))
})

test('launchMismatches: 記録に無い波の起動と、model・effort・段が行と違う起動を { stage, label, text } で列挙し、波の印の無い記録は見ない', () => {
  const P = pendingOf()
  const out = launchMismatches(P, [
    agentRec(),
    agentRec({ wave: null }),
    agentRec({ wave: 9, label: 'reader-w9', stage: 'plan' }),
    agentRec({ model: 'm2', label: 'reader-w1' }),
  ])
  assert.deepEqual(out.map((x) => [x.stage, x.label, typeof x.text]), [['plan', 'reader-w9', 'string'], ['read', 'reader-w1', 'string']])
})

test('claimRow: 今の波・記録した次の波・前の波の行を { at, w } で返し、外れたら LedgerError', () => {
  const P = pendingOf({ wave_id: 2, workers: [{ ...ROW }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }] }, { id: 2, step: 'read', workers: [{ ...ROW }] }], next: { wave_id: 3, workers: [{ ...ROW, id: 'w2' }] } })
  const got = { model: 'm1', effort: 'low', stage: 'read' }
  assert.equal(claimRow(P, { call: 'c1', worker: 'w1', wave: '2', got }).at, 'current')
  assert.equal(claimRow(P, { call: 'c1', worker: 'w1', wave: '2', got }).w.id, 'w1')
  assert.equal(claimRow(P, { call: 'c1', worker: 'w2', wave: '3', got }).at, 'next')
  assert.equal(claimRow(P, { call: 'c1', worker: 'w1', wave: '1', got }).at, 'old')
  assert.throws(() => claimRow(null, { call: 'c1', worker: 'w1', wave: '2', got }), isLE)
  assert.throws(() => claimRow(P, { call: 'c9', worker: 'w1', wave: '2', got }), isLE)
  assert.throws(() => claimRow(P, { call: 'c1', worker: 'w1', wave: '8', got }), isLE)
  assert.throws(() => claimRow(P, { call: 'c1', worker: 'w9', wave: '2', got }), isLE)
  assert.throws(() => claimRow(P, { call: 'c1', worker: 'w1', wave: '2', got: { ...got, effort: 'high' } }), isLE)
})

test('recordCall: 起動の記録を L.agents に、呼び出しを L.calls に足し、failed で fail_streak を増やすか 0 に戻し、出来事は共通の形で書く', () => {
  const L = frame({ fail_streak: 1 })
  const P = pendingOf({ submits: 2 })
  recordCall(L, P, { agents: [agentRec(), agentRec({ ok: false, label: 'reader-w2' }), agentRec({ wave: 9, label: 'reader-w9' })], tokens: 50 }, false)
  assert.equal(L.agents.length, 3)
  assert.equal(L.calls.length, 1)
  assert.deepEqual([L.calls[0].call_id, L.calls[0].agents, L.calls[0].failed, L.calls[0].tokens], ['c1', 3, 1, 50])
  assert.equal(L.fail_streak, 0)
  const kinds = L.events.map((e) => e.kind).sort()
  assert.deepEqual(kinds, ['agent_missing', 'launch_mismatch'])
  for (const e of L.events) assert.deepEqual(Object.keys(e).sort(), ['cycle', 'id', 'kind', 'ref', 'stage', 'text', 'unit'])
  recordCall(L, P, { agents: [] }, true)
  assert.equal(L.fail_streak, 1)
  assert.equal(L.calls[1].tokens, null)
})

test('closeCall: closeWave(L, …) を pending が開いたまま流してから、pending を null にする', () => {
  const L = frame({ pending: pendingOf() })
  const closeWave = spy((x) => { assert.ok(x.pending) })
  closeCall(L, closeWave)
  assert.equal(closeWave.calls.length, 1)
  assert.equal(closeWave.calls[0][0], L)
  assert.equal(L.pending, null)
})

// progressOf(step) が返す進みの種類ごとの waveProgress と noProgress（今の FULL_REVIEW・global・READ_STEPS・その他の分岐）。
const PROGRESS = [
  // [種類, P の数, 起動の記録, waveProgress, noProgress]
  ['always', { claims: 0, submits: 0, accepted: 0 }, [agentRec({ ok: false })], true, false],
  ['claims', { claims: 1, submits: 0, accepted: 0 }, [], true, false],
  ['claims', { claims: 0, submits: 0, accepted: 1 }, [], true, false],
  ['claims', { claims: 0, submits: 3, accepted: 0 }, [], false, true],
  ['submits', { claims: 2, submits: 1, accepted: 0 }, [], true, false],
  ['submits', { claims: 2, submits: 0, accepted: 1 }, [], false, true],
  ['accepted', { claims: 0, submits: 0, accepted: 1 }, [agentRec({ ok: false })], true, false],
  ['accepted', { claims: 0, submits: 0, accepted: 0 }, [agentRec({ ok: false })], false, true],
  ['accepted', { claims: 0, submits: 0, accepted: 0 }, [agentRec({ ok: false }), agentRec()], false, false],
  ['accepted', { claims: 0, submits: 0, accepted: 0 }, [], false, false],
]
for (const [kind, counts, ag, moved, none] of PROGRESS) {
  test(`waveProgress・noProgress（${kind}, ${JSON.stringify(counts)}, 記録 ${ag.length} 件）`, () => {
    const P = pendingOf({ step: 'x', ...counts })
    const progressOf = spy(kind)
    assert.equal(waveProgress(P, progressOf), moved)
    assert.equal(noProgress(P, ag, progressOf), none)
    assert.ok(progressOf.calls.every((a) => a[0] === 'x'), 'progressOf には段を渡す')
  })
}

test('waveProgress・noProgress: progressOf が 4 つの進みの種類のどれでもない値を返せば LedgerError で拒む', () => {
  const P = pendingOf({ step: 'x', claims: 1, submits: 1, accepted: 1 })
  for (const bad of ['global', 'full_review', '', undefined, null]) {
    assert.throws(() => waveProgress(P, () => bad), isLE, String(bad))
    assert.throws(() => noProgress(P, [], () => bad), isLE, String(bad))
  }
})

test('ingest: progressOf が知らない進みの種類を返せば LedgerError で拒み、台帳を変えない', (t) => {
  const { root, L, bytes } = opened(t, pendingOf({ submits: 1 }))
  const before = bytes()
  assert.throws(() => L.ingest({ call: 'c1', resultFile: resultFile(root, { agents: [agentRec()] }) }, { validate: noIssues, progressOf: () => 'global', promote: spy(), closeWave: spy(), derive: spy() }), isLE)
  assert.equal(bytes(), before)
})

test('hashFiles・outsideChanges・freshFile: 呼び出しの前の hash と比べて許す集合の外で変わったファイルを返し、照らしていなかったファイルは mtime で新しいかを判じる', (t) => {
  const root = tmpRoot(t)
  const f = (n) => path.join(root, n)
  for (const n of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(f(n), n)
  const before = hashFiles([f('a.txt'), f('b.txt'), f('c.txt'), f('missing.txt')])
  assert.deepEqual(Object.keys(before).sort(), [f('a.txt'), f('b.txt'), f('c.txt'), f('missing.txt')].sort())
  assert.equal(before[f('missing.txt')], null)
  assert.equal(typeof before[f('a.txt')], 'string')
  assert.notEqual(before[f('a.txt')], before[f('b.txt')])
  writeFileSync(f('a.txt'), 'changed a')
  writeFileSync(f('b.txt'), 'changed b')
  const out = outsideChanges(before, new Set([f('b.txt')]))
  assert.equal(out.length, 1, JSON.stringify(out))
  assert.ok(String(out[0]).endsWith('a.txt'))
  const started = Date.now() - 1000
  writeFileSync(f('new.txt'), 'n')
  assert.equal(freshFile(before, started, f('new.txt')), true, '照らしていなかった新しいファイル')
  assert.equal(freshFile(before, started, f('a.txt')), false, '照らしていたファイルは false')
  assert.equal(freshFile(before, started, f('none.txt')), false, '無いファイルは false')
  const old = new Date(started - 60000)
  writeFileSync(f('old.txt'), 'o')
  utimesSync(f('old.txt'), old, old)
  assert.equal(freshFile(before, started, f('old.txt')), false, '起動より前の mtime は false')
})

test('workflowSource: 呼ぶ core の隣を先に、なければ plugin の workflows/ を返し、どちらにも無ければ探した 2 つの path を出して拒む', (t) => {
  const root = tmpRoot(t)
  const scripts = path.join(root, 'plugins', 'loom', 'skills', 'goal', 'scripts')
  const workflows = path.join(root, 'plugins', 'loom', 'workflows')
  mkdirSync(scripts, { recursive: true })
  mkdirSync(workflows, { recursive: true })
  const metaUrl = pathToFileURL(path.join(scripts, 'core.mjs')).href
  assert.throws(() => workflowSource('goal.js', metaUrl), (e) => e.message.includes(path.join(scripts, 'goal.js')) && e.message.includes(path.join(workflows, 'goal.js')))
  writeFileSync(path.join(workflows, 'goal.js'), '')
  assert.equal(workflowSource('goal.js', metaUrl), path.join(workflows, 'goal.js'))
  writeFileSync(path.join(scripts, 'goal.js'), '')
  assert.equal(workflowSource('goal.js', metaUrl), path.join(scripts, 'goal.js'))
  assert.ok(existsSync(path.join(workflows, 'goal.js')))
})

// <ledger-checks> の再 export: api.mjs の値は canon.mjs の区間の値そのもの（ledger の中に写しを 2 つ持たない）。
test('canon.mjs の <ledger-checks> 区間の値を api.mjs が再 export する（関数は同じ文、値は同じ値）', () => {
  const text = readFileSync(path.join(import.meta.dirname, 'canon.mjs'), 'utf8')
  const lines = text.split('\n')
  const s = lines.findIndex((l) => l.trim() === '// <ledger-checks>')
  const e = lines.findIndex((l) => l.trim() === '// </ledger-checks>')
  assert.ok(s >= 0 && e > s, 'canon.mjs に <ledger-checks> 区間がある')
  const block = lines.slice(s + 1, e).join('\n')
  const names = ['canon', 'norm', 'fenceMask', 'quoteProblem', 'QUOTE_MIN', 'QUOTE_RULE', 'AUDIT_LAYERS', 'ROUTE_LAYERS', 'LAYER_MAP']
  const R = new Function(`${block}\nreturn { ${names.join(', ')} }`)()
  const api = { canon, norm, fenceMask, quoteProblem, QUOTE_MIN, QUOTE_RULE, AUDIT_LAYERS, ROUTE_LAYERS, LAYER_MAP }
  for (const n of names) {
    if (typeof R[n] === 'function') assert.equal(String(api[n]), String(R[n]), n)
    else assert.deepEqual(api[n], R[n], n)
  }
  assert.equal(AUDIT_LAYERS.length, 5)
  assert.equal(ROUTE_LAYERS.length, 4)
  for (const l of AUDIT_LAYERS) assert.ok(ROUTE_LAYERS.includes(LAYER_MAP[l]), `${l} は戻す先の層に写る`)
  assert.ok(QUOTE_RULE.includes(String(QUOTE_MIN)))
})

test('canon.mjs の <wave-loop> 区間は呼ばれない waveLoop(A, agent, parallel, phase, log, promptFor, agents, rowsOk) の本体にあり、canon.mjs は Workflow の meta を持たない', () => {
  const text = readFileSync(path.join(import.meta.dirname, 'canon.mjs'), 'utf8')
  assert.match(text, /async function waveLoop\(A, agent, parallel, phase, log, promptFor, agents, rowsOk\) \{/)
  const lines = text.split('\n')
  const fn = lines.findIndex((l) => l.includes('async function waveLoop('))
  const s = lines.findIndex((l) => l.trim() === '// <wave-loop>')
  assert.ok(fn >= 0 && s > fn, '<wave-loop> は waveLoop の本体の中')
  assert.doesNotMatch(text, /^export const meta\b/m)
})

test('runTest: NODE_TEST_CONTEXT のある env の下でも入れ子の node --test を本当に流し、落ちれば 0 以外、終わらなければ code は null', (t) => {
  const dir = tmpRoot(t)
  const prev = process.env.NODE_TEST_CONTEXT
  t.after(() => { if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev })
  process.env.NODE_TEST_CONTEXT = 'child-v8'
  const run = (body, timeout = 60_000) => {
    writeFileSync(path.join(dir, 'x.test.mjs'), `import test from 'node:test'\ntest('印', () => { ${body} })\n`)
    return runTest([process.execPath, '--test', 'x.test.mjs'], dir, timeout)
  }
  const pass = run('')
  assert.deepEqual([pass.code, pass.end], [0, null])
  assert.match(pass.out, /印/)
  assert.equal(run("throw new Error('落ちる')").code, 1)
  const late = runTest([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], dir, 200)
  assert.deepEqual([late.code, late.end], [null, 'ETIMEDOUT'])
})
