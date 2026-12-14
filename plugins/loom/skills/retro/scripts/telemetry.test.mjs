// telemetry.mjs（旧 prd-spec の skill_telemetry.py の移し先）の契約: 欄の数え方・record・summary・compare。
// 1 run 1 件の記録（leg・run_id・terminal の区別は無い）。在庫の置き場は SKILL_TELEMETRY_DIR。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { extract, main } from './telemetry.mjs'
import { draftStatusFixture, loomStatusFixture, makeState, putJson, settleStatusFixture, tmp, useEnv } from './test-harness.mjs'

const run = (...argv) => { const r = main(argv); return { code: r.code, ...r.output } }
const telemetryDir = (t) => { const d = tmp(t); const tel = path.join(d, 'telemetry'); useEnv(t, 'SKILL_TELEMETRY_DIR', tel); return tel }
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))

const BLOCKED = { stop: 'blocked', reasons: ['x'], cause: 'no_progress' }
const FULL = {
  loom: loomStatusFixture({ stopped: BLOCKED, agents_total: 7 }),
  draft: draftStatusFixture({ integrity: ['a', 'b'], undeclared: [{ doc: 'd', items: ['i1', 'i2'] }, { doc: 'e', items: [] }, { doc: 'f', items: ['i3'] }] }),
  settle: settleStatusFixture({ integrity: ['x'] }),
}
const FULL_FIELDS = { status: 'blocked', stop_reason: 'no_progress', agent_count: 7, integrity_count: 3, undeclared_count: 3 }

// 測って 0 と、契約が無くて測っていない（null）を分ける。
const EXTRACT_CASES = [
  ['3 つの契約が揃えば各欄を数える（integrity は draft と settle の和、undeclared は items の和）', FULL, FULL_FIELDS],
  ['loom だけ: integrity と undeclared は null、cause の無い stopped の stop_reason は null', { loom: loomStatusFixture() },
    { status: 'complete', stop_reason: null, agent_count: 0, integrity_count: null, undeclared_count: null }],
  ['draft が空の配列なら 0（測って 0）', { loom: loomStatusFixture(), draft: draftStatusFixture() },
    { status: 'complete', stop_reason: null, agent_count: 0, integrity_count: 0, undeclared_count: 0 }],
  ['settle だけなら integrity は settle の長さ、undeclared は null', { loom: loomStatusFixture(), settle: settleStatusFixture({ integrity: ['x', 'y'] }) },
    { status: 'complete', stop_reason: null, agent_count: 0, integrity_count: 2, undeclared_count: null }],
  ['stopped が null なら status と stop_reason は null、agent_count は取れる', { loom: loomStatusFixture({ stopped: null, agents_total: 4 }) },
    { status: null, stop_reason: null, agent_count: 4, integrity_count: null, undeclared_count: null }],
  ['契約が 1 つも無ければ全ての欄が null', {},
    { status: null, stop_reason: null, agent_count: null, integrity_count: null, undeclared_count: null }],
]
for (const [name, contracts, expected] of EXTRACT_CASES) {
  test(`extract: ${name}`, (t) => {
    const { state } = makeState(t, contracts)
    assert.deepEqual(extract(state), expected)
  })
}

test('record: 記録の中身は label・variant・input_ref・絶対パスの state と extract の欄', (t) => {
  const tel = telemetryDir(t)
  const { state } = makeState(t, FULL)
  const r = run('record', '--skill', 's', '--label', 'L1', '--state', state, '--variant', 'main', '--input-ref', 'in1')
  const file = path.join(tel, 's', 'L1.json')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual({ ok: r.ok, file: r.file }, { ok: true, file })
  assert.deepEqual(readJson(file), { label: 'L1', variant: 'main', input_ref: 'in1', state, ...FULL_FIELDS })
})

test('record: variant と input_ref の既定は空文字', (t) => {
  const tel = telemetryDir(t)
  const { state } = makeState(t, { loom: loomStatusFixture() })
  assert.equal(run('record', '--skill', 's', '--label', 'L1', '--state', state).code, 0)
  const rec = readJson(path.join(tel, 's', 'L1.json'))
  assert.equal(rec.variant, '')
  assert.equal(rec.input_ref, '')
})

const UNSTOPPED_CASES = [
  ['loom の status が無い', { draft: draftStatusFixture() }],
  ['loom の stopped が null（止まっていない run）', { loom: loomStatusFixture({ stopped: null }) }],
]
for (const [name, contracts] of UNSTOPPED_CASES) {
  test(`record: ${name}なら code 2 で何も書かない`, (t) => {
    const tel = telemetryDir(t)
    const { state } = makeState(t, contracts)
    const r = run('record', '--skill', 's', '--label', 'L1', '--state', state)
    assert.equal(r.code, 2)
    assert.equal(r.ok, false)
    assert.equal(existsSync(path.join(tel, 's', 'L1.json')), false)
  })
}

test('record: schema に合わない DRAFT_STATUS があれば code 2 で何も書かない', (t) => {
  const tel = telemetryDir(t)
  const { state } = makeState(t, { loom: loomStatusFixture(), draft: { ...draftStatusFixture(), integrity: 'x' } })
  const r = run('record', '--skill', 's', '--label', 'L1', '--state', state)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.ok, false)
  assert.equal(existsSync(path.join(tel, 's', 'L1.json')), false)
})

test('record: 既存の label の上書きは --force が要る', (t) => {
  const tel = telemetryDir(t)
  const first = makeState(t, { loom: loomStatusFixture() })
  const second = makeState(t, FULL)
  const file = path.join(tel, 's', 'L1.json')
  assert.equal(run('record', '--skill', 's', '--label', 'L1', '--state', first.state).code, 0)
  const before = readFileSync(file)
  const again = run('record', '--skill', 's', '--label', 'L1', '--state', second.state)
  assert.equal(again.code, 2)
  assert.equal(again.ok, false)
  assert.deepEqual(readFileSync(file), before)
  assert.equal(run('record', '--skill', 's', '--label', 'L1', '--state', second.state, '--force').code, 0)
  assert.deepEqual(readJson(file), { label: 'L1', variant: '', input_ref: '', state: second.state, ...FULL_FIELDS })
})

test('CLI: 知らないコマンドかコマンドが無ければ code 2', (t) => {
  telemetryDir(t)
  for (const argv of [['nope'], []]) {
    const r = run(...argv)
    assert.equal(r.code, 2)
    assert.equal(r.ok, false)
  }
})

test('state を相対パスで渡しても、記録の state は絶対パス', (t) => {
  const tel = telemetryDir(t)
  const { state } = makeState(t, { loom: loomStatusFixture() })
  assert.equal(run('record', '--skill', 's', '--label', 'L1', '--state', path.relative(process.cwd(), state)).code, 0)
  assert.equal(readJson(path.join(tel, 's', 'L1.json')).state, state)
})

// code 0 になる呼び出しに、引数の欠陥を 1 つだけ足す。
const ARG_CASES = [
  ['知らない引数', ['--bogus', 'x']],
  ['値の欠け', ['--variant']],
  ['重複した引数', ['--label', 'L2']],
  ['真偽の引数に値を付ける', ['--force', 'yes']],
]
for (const [name, extra] of ARG_CASES) {
  test(`record の CLI: ${name}は code 2 で何も書かない`, (t) => {
    const tel = telemetryDir(t)
    const { state } = makeState(t, { loom: loomStatusFixture() })
    const r = run('record', '--skill', 's', '--label', 'L1', '--state', state, ...extra)
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.equal(r.ok, false)
    assert.equal(existsSync(path.join(tel, 's')) && readdirSync(path.join(tel, 's')).length > 0, false)
  })
}

test('summary の CLI: 記録があっても引数の重複は code 2', (t) => {
  const tel = telemetryDir(t)
  putJson(tel, 's/a.json', { label: 'a', variant: '', input_ref: '', state: '/s', status: 'complete', stop_reason: null, agent_count: 0, integrity_count: null, undeclared_count: null })
  assert.equal(run('summary', '--skill', 's').code, 0)
  const r = run('summary', '--skill', 's', '--skill', 's')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
})

test('summary: 記録が 0 件なら code 2（未計測を良好と区別する）', (t) => {
  telemetryDir(t)
  const r = run('summary', '--skill', 'empty')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
})

test('summary: 記録を label の昇順に並べ、complete の数と総数を出す', (t) => {
  const tel = telemetryDir(t)
  const states = {
    b: makeState(t, { loom: loomStatusFixture() }).state,
    a: makeState(t, FULL).state,
    c: makeState(t, { loom: loomStatusFixture({ stopped: { stop: 'complete', reasons: ['ok'] }, agents_total: 2 }) }).state,
  }
  for (const [label, state] of Object.entries(states)) assert.equal(run('record', '--skill', 's', '--label', label, '--state', state).code, 0)
  const r = run('summary', '--skill', 's')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.ok, true)
  assert.deepEqual(r.runs.map((x) => x.label), ['a', 'b', 'c'])
  assert.deepEqual(r.runs[0], readJson(path.join(tel, 's', 'a.json')))
  assert.equal(r.complete, 2)
  assert.equal(r.total, 3)
})

// compare の在庫は記録の JSON を直に置く（bool の指標と欠けた指標を作るため）。
function seedCompare(t, extra = {}) {
  const tel = telemetryDir(t)
  const rec = (label, fields) => putJson(tel, `s/${label}.json`, { label, variant: '', input_ref: 'in1', state: '/s', status: 'complete', stop_reason: null, agent_count: 0, integrity_count: null, undeclared_count: null, ...fields })
  rec('ctrl', { agent_count: 10, flag: false })
  rec('trt', { agent_count: 6, flag: true })
  rec('other-ref', { agent_count: 6, input_ref: 'in2' })
  rec('no-ref-1', { input_ref: '' })
  rec('no-ref-2', { input_ref: '' })
  for (const [label, fields] of Object.entries(extra)) rec(label, fields)
  return tel
}
const cmp = (control, treatment, ...rest) => run('compare', '--skill', 's', '--control', control, '--treatment', treatment, ...rest)

test('compare: 揃っていれば値・delta・favored を返す（出力の形）', (t) => {
  seedCompare(t)
  const r = cmp('ctrl', 'trt', '--metric', 'agent_count', '--threshold', '0', '--lower-is-better')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual(r, {
    code: 0, ok: true, metric: 'agent_count', higher_is_better: false, input_ref: 'in1',
    control: { label: 'ctrl', value: 10 }, treatment: { label: 'trt', value: 6 }, delta: -4, threshold: 0, favored: 'treatment',
  })
})

// gain = higher ? delta : -delta。gain > threshold で treatment、-gain > threshold で control、他は tie（等しいときは tie）。
const FAVORED_CASES = [
  ['低いほど良く、treatment が低い', ['--lower-is-better', '--threshold', '0'], 'treatment'],
  ['高いほど良く、treatment が低い', ['--higher-is-better', '--threshold', '0'], 'control'],
  ['差が閾値とちょうど等しい', ['--lower-is-better', '--threshold', '4'], 'tie'],
  ['差が閾値を下回る', ['--higher-is-better', '--threshold', '5'], 'tie'],
]
for (const [name, args, favored] of FAVORED_CASES) {
  test(`compare: ${name}なら ${favored}`, (t) => {
    seedCompare(t)
    const r = cmp('ctrl', 'trt', '--metric', 'agent_count', ...args)
    assert.equal(r.code, 0, JSON.stringify(r))
    assert.equal(r.favored, favored)
  })
}

test('compare: bool の指標は 1/0 にして比べる', (t) => {
  seedCompare(t)
  const r = cmp('ctrl', 'trt', '--metric', 'flag', '--higher-is-better', '--threshold', '0')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual([r.control.value, r.treatment.value, r.delta, r.favored], [0, 1, 1, 'treatment'])
})

test('compare: --criteria-file の criteria から基準を読む', (t) => {
  const tel = seedCompare(t)
  const f = putJson(tel, '../criteria.json', { criteria: { metric: 'agent_count', higher_is_better: false, threshold: 0 } })
  const r = cmp('ctrl', 'trt', '--criteria-file', f)
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual([r.metric, r.higher_is_better, r.threshold, r.favored], ['agent_count', false, 0, 'treatment'])
})

const BAD_CRITERIA = [
  ['metric が空', { metric: '  ', higher_is_better: true, threshold: 0 }],
  ['higher_is_better が bool でない', { metric: 'agent_count', higher_is_better: 'yes', threshold: 0 }],
  ['threshold が数値でない', { metric: 'agent_count', higher_is_better: true, threshold: '0' }],
  ['threshold が bool', { metric: 'agent_count', higher_is_better: true, threshold: true }],
]
for (const [name, criteria] of BAD_CRITERIA) {
  test(`compare: 基準ファイルの ${name}なら code 2`, (t) => {
    const tel = seedCompare(t)
    const f = putJson(tel, '../criteria.json', { criteria })
    const r = cmp('ctrl', 'trt', '--criteria-file', f)
    assert.equal(r.code, 2)
    assert.equal(r.ok, false)
  })
}

const REFUSE_CASES = [
  ['基準ファイルと手入力の併用', 'ctrl', 'trt', (f) => ['--criteria-file', f, '--metric', 'agent_count']],
  ['基準が何も無い', 'ctrl', 'trt', () => []],
  ['手入力の向きが欠ける', 'ctrl', 'trt', () => ['--metric', 'agent_count', '--threshold', '0']],
  ['手入力の閾値が欠ける', 'ctrl', 'trt', () => ['--metric', 'agent_count', '--lower-is-better']],
  ['手入力の指標が欠ける', 'ctrl', 'trt', () => ['--threshold', '0', '--lower-is-better']],
  ['input_ref が一致しない', 'ctrl', 'other-ref', () => ['--metric', 'agent_count', '--threshold', '0', '--lower-is-better']],
  ['input_ref が空', 'no-ref-1', 'no-ref-2', () => ['--metric', 'agent_count', '--threshold', '0', '--lower-is-better']],
  ['指標が数値でない（文字列）', 'ctrl', 'trt', () => ['--metric', 'status', '--threshold', '0', '--lower-is-better']],
  ['指標が null（測っていない）', 'ctrl', 'trt', () => ['--metric', 'integrity_count', '--threshold', '0', '--lower-is-better']],
  ['指標が記録に無い', 'ctrl', 'trt', () => ['--metric', 'no_such_metric', '--threshold', '0', '--lower-is-better']],
]
for (const [name, control, treatment, args] of REFUSE_CASES) {
  test(`compare: ${name}なら code 2`, (t) => {
    const tel = seedCompare(t)
    const f = putJson(tel, '../criteria.json', { criteria: { metric: 'agent_count', higher_is_better: false, threshold: 0 } })
    const r = cmp(control, treatment, ...args(f))
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.equal(r.ok, false)
  })
}

test('compare: 記録が欠ければ code 2 で missing に label を挙げる', (t) => {
  seedCompare(t)
  const r = cmp('ctrl', 'nope', '--metric', 'agent_count', '--threshold', '0', '--lower-is-better')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
  assert.deepEqual(r.missing, ['nope'])
})
