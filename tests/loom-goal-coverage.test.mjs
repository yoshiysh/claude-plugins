// Issue #415: 完了の照合。create・fix の run は、goal の全ての項目が最後の段までで満たされたときだけ完了し、満たされなければ続け、手段が尽きれば未達で返る。
// 期待値の正本は plugins/loom/skills/loom/references/design.md「完了の照合」。audit と probe の役は記録で置き換え、loom-cli の main を next と record-hand で回す。
// audit の側（goal の行の書き出し・reframe・R4）は tests/loom-p2c-audit.test.mjs が本物の CLI で確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { findingsFile, followupsFile, readFindings, readRun, readSelfRun, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { staleAuditFor } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { counterexampleKey } from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { OBS, V, completeHand, expandTodo, handArgs, run, setup } from './helpers/loom-run.mjs'
import { confirmProbe } from './helpers/probe-child.mjs'

const GAP = { verdict: 'gap', confirm: 'agree', reason: 'G1 を満たす所が無い' }
const cites = [{ source: 'request', quote: '機能 A を実装' }]
const NONE = { id: 'AC1', text: '読みやすい', cites, kind: 'none' }
const NUMERIC = { id: 'AC2', text: '応答が 10 ms 以下', cites, kind: 'numeric', fail: { op: '>', value: 10, unit: 'ms', cites } }
const MEASURE = [{ criterion: 'AC2', argv: ['node', 'bench.mjs'] }]

const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
const next = (s) => ok(run(['next', '--state', s.state]))
const record = (s, h, extra = []) => run([...handArgs(s, h), ...extra])
// 受ける引数の中身を拒んだこと（引数そのものを知らないのは拒否に数えない）。
function refused(r, pattern) {
  assert.notEqual(r.code, 0, `拒まずに受けた: ${JSON.stringify(r)}`)
  assert.doesNotMatch(JSON.stringify(r), /知らないコマンド|受けない引数/)
  assert.match(JSON.stringify(r), pattern)
}
const askedOf = (report) => Object.fromEntries(report.asked.map((a) => [a.id, a.state]))
const disclosed = (report, text) => report.disclosures.filter((l) => l.includes(text)).join('\n')
const coverageRecords = (s) => readFindings(s.state).filter((r) => r.data.check === 'goal_coverage')

// goal_coverage の手まで進めて返す。goal は段ごとの、手 4 の LLM の記録の goal の行の差し替え。s.llm は最後に通った手 4 の LLM の手、s.seen は通った手。
function toCoverage(s, { goal = {}, h = next(s), findingsOf = () => [] } = {}) {
  s.seen = []
  for (let i = 0; i < 80; i++, h = next(s)) {
    assert.equal(h.action, 'hand', `goal_coverage の手に届く前に止まった: ${h.stop} ${JSON.stringify(h.reasons)}`)
    s.seen.push(`${h.stage}:${h.hand}:${h.subkind}`)
    if (h.check === 'goal_coverage') return h
    if (h.hand === 4 && h.method === 'llm') s.llm = h
    completeHand(s, h, { goal: goal[h.stage], findings: findingsOf(h) })
  }
  return assert.fail('80 手で goal_coverage の手に届かない')
}
// 最後に通った手 4 の LLM の記録と follow-up を書き直す（audit の reframe から write-findings までの代わり）。
function rewrite(s, { goal, record: over = {}, audit = [], verify = null } = {}) {
  const at = { schema: 1, run: s.llm.todo_run, entry: s.llm.entry, round: s.llm.round, hand: 4 }
  const put = (owner, name, doc) => {
    const dir = path.join(s.state, 'out', owner, 'stages', s.llm.stage)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, name(doc)), JSON.stringify(doc, null, 1))
  }
  put('audit', findingsFile, { ...at, check: 'llm', method: 'llm', findings: [], ...goalRows(s.state, s.llm, goal), ...over })
  put('audit', followupsFile, { ...at, check: 'llm', reproduced: [], items: audit })
  if (verify) put('verify', followupsFile, { ...at, check: 'repro', reproduced: [], items: [], ...verify })
}
// verify の status に、実装の後の測定の行を 1 つ置く（測定した実装の鍵は k1）。
function putVerifyNumeric(s, row) {
  const dir = path.join(s.state, 'out', 'verify')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
    schema: 1, cycle: 1, agents_total: 0, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, unseen: [], events: [], calls: [],
    mode: 'full', impl_key: 'k1', checks: { passed: true, key: 'k1', results: [] }, e2e: null, repro: [], symptom: [], numeric: [row], before: null, mutants: null, after: null,
  }))
}
const followup = (key, cls, extra = {}) => ({
  key, class: cls, claim: `指摘 ${key}`, layer: 'impl', severity: 'high', path: 'app.mjs', quote: 'export const add', basis: null, cause: null, command: null, ...extra,
})

// ---------------- 完了・回し直し・未達 ----------------

test('全ての項目が supported かつ agree なら complete で、asked が全て met。照らす前の取り消しでは pending', (t) => {
  const early = setup(t, { criteria: [NONE] })
  next(early)
  assert.deepEqual(askedOf(ok(run(['record-hand', '--state', early.state, '--cancel'])).report), { G1: 'pending', AC1: 'pending' })

  const s = setup(t, { criteria: [NONE] })
  const h = toCoverage(s)
  assert.deepEqual([h.stage, h.hand, h.subkind, h.method], ['impl', 4, 'machine:goal_coverage', 'machine'])
  ok(record(s, h))
  const end = next(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.deepEqual(end.report.asked.map(({ id, kind, text, state }) => ({ id, kind, text, state })), [
    { id: 'G1', kind: 'goal', text: '機能 A が動く', state: 'met' }, { id: 'AC1', kind: 'none', text: '読みやすい', state: 'met' },
  ])
})

for (const [playbook, skips] of [['create', ['prd', 'spec']], ['fix', ['analyze', 'prd', 'spec']]]) {
  test(`${playbook}: gap かつ agree の項目ごとに、goal の本文を逐語で引く block の指摘で最後の段を回し直し、直れば complete`, (t) => {
    const s = setup(t, { playbook, skips, criteria: [NONE] })
    const h = toCoverage(s, { goal: { impl: { rows: { G1: GAP, AC1: { ...GAP, reason: '名前が読めない' } } } } })
    ok(record(s, h))
    const [rec] = coverageRecords(s)
    assert.deepEqual(rec.data.findings.map((f) => [f.layer, f.severity, path.resolve(s.state, f.path), f.quote]), [
      ['impl', 'block', path.join(s.state, 'out/goal/goal.json'), '機能 A が動く'], ['impl', 'block', path.join(s.state, 'out/goal/goal.json'), '読みやすい'],
    ])
    for (const [i, words] of [['G1', GAP.reason], ['AC1', '名前が読めない']].entries()) for (const w of words) assert.ok(rec.data.findings[i].claim.includes(w), rec.data.findings[i].claim)

    const again = next(s)
    assert.deepEqual([again.stage, again.entry, again.round, again.hand], ['impl', 1, 2, 1])
    assert.deepEqual(again.open_findings.map((f) => f.quote), ['機能 A が動く', '読みやすい'])
    ok(record(s, toCoverage(s, { h: again })))
    const end = next(s)
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    assert.deepEqual(askedOf(end.report), { G1: 'met', AC1: 'met' })
  })
}

test('理由を言い換えても同じ反例のまま手段が尽き、failed（means_exhausted）で asked に unmet が出る', (t) => {
  const s = setup(t)
  const keys = []
  let p
  for (const n of [1, 2]) {
    ok(record(s, toCoverage(s, { goal: { impl: { rows: { G1: { ...GAP, reason: `言い換え ${n}` } } } } })))
    keys.push(counterexampleKey(coverageRecords(s).at(-1).data.findings[0]))
    p = next(s)
  }
  assert.equal(keys[0], keys[1])
  confirmProbe(s, p, { skip: ['simplify:外せる部分が無い', 'alternative:代わりの経路が無い', 'redecompose:分けられない'] })
  const end = next(s)
  assert.deepEqual([end.stop, end.cause], ['failed', 'means_exhausted'], JSON.stringify(end))
  assert.deepEqual(askedOf(end.report), { G1: 'unmet' })
})

// ---------------- 開き直す層 ----------------

const UNDECIDED = { verdict: 'undecided', confirm: null }
const only = (id, row) => ({ rows: { [id]: row } })
for (const [name, goal, layer] of [
  ['prd の手 4 も unmet なら prd からの並べ直し', { prd: only('G1', GAP) }, 'prd'],
  ['spec の手 4 も unmet なら spec からの並べ直し', { spec: only('G1', GAP) }, 'spec'],
  ['prd と spec の両方が unmet なら上の prd', { prd: only('G1', GAP), spec: only('G1', GAP) }, 'prd'],
  ['上の段が undecided なら impl の回し直し', { prd: only('G1', UNDECIDED), spec: only('G1', UNDECIDED) }, 'impl'],
  ['上の段で unmet なのが別の項目なら impl の回し直し', { spec: only('AC1', GAP) }, 'impl'],
  ['test の手 4 の unmet は見ず、impl の回し直し', { test: only('G1', GAP) }, 'impl'],
]) {
  test(`開き直す層: ${name}`, (t) => {
    const s = setup(t, { skips: [], criteria: [NONE] })
    ok(record(s, toCoverage(s, { goal: { ...goal, impl: only('G1', GAP) } })))
    assert.deepEqual(coverageRecords(s)[0].data.findings.map((f) => [f.layer, f.quote]), [[layer, '機能 A が動く']])
    const h = next(s)
    assert.deepEqual([h.stage, h.entry, h.round, h.hand], layer === 'impl' ? ['impl', 1, 2, 1] : [layer, 2, 1, 1], JSON.stringify(h))
    assert.equal(readTodo(s.state).reorders.length, layer === 'impl' ? 0 : 1)
  })
}

// ---------------- 項目の状態 ----------------

const refusedReopen = followup('k1', 'reopen_refused', { refused: { run_id: 'R1', items: ['I1'], versions: { basis: 'b1', target: 't1', check: 'c1' } } })
const gapWith = (...findings) => only('G1', { ...GAP, findings })
const REJECTED = {
  '全てが再現で反証された': { goal: gapWith('k1'), audit: [followup('k1', 'awaiting_repro')], verify: { items: [followup('k1', 'not_reproduced', { command: 'node app.mjs' })] } },
  '全てが開き直しの拒否': { goal: gapWith('k1'), audit: [refusedReopen] },
  '再現の反証と開き直しの拒否だけ': { goal: gapWith('k1', 'k2'), audit: [refusedReopen, followup('k2', 'awaiting_repro')], verify: { items: [followup('k2', 'not_reproduced', { command: 'node app.mjs' })] } },
}
for (const [name, broken] of [
  ['goal の行の欄が無い', { record: { goal: undefined } }],
  ['項目の行が無い', { goal: { rows: { G1: null } } }],
  ['goal の版が違う', { goal: { version: 'gv0' } }],
  ['undecided', { goal: only('G1', UNDECIDED) }],
  ['supported に disagree', { goal: only('G1', { confirm: 'disagree' }) }],
  ['gap に disagree', { goal: only('G1', { ...GAP, confirm: 'disagree' }) }],
  ['goal の項の unverifiable', { goal: only('G1', { confirm: 'unverifiable' }) }],
  ['numeric の disagree', { goal: only('AC2', { confirm: 'disagree' }) }],
  ['再現を待つ指摘が残る gap', { goal: gapWith('k1'), audit: [followup('k1', 'awaiting_repro')] }],
  ...Object.entries(REJECTED).map(([k, v]) => [`gap の指摘の${k}`, v]),
]) {
  test(`undetermined（${name}）は手を確定せず insufficient_evidence で止まり、記録を直せば進む`, (t) => {
    const s = setup(t, { criteria: [NUMERIC], measure: MEASURE })
    const h = toCoverage(s)
    const rounds = () => readSelfRun(s.state, 'loom').run.rows.filter((r) => ['settle', 'rework'].includes(r.kind)).length
    const before = rounds()
    rewrite(s, broken)
    const r = ok(record(s, h))
    assert.deepEqual([r.stop, r.cause], ['blocked', 'insufficient_evidence'], JSON.stringify(r))
    assert.match(r.reasons.join('\n'), /reframe[\s\S]*write-findings[\s\S]*stage-repro[\s\S]*write-findings[\s\S]*goal_coverage/)
    assert.equal(askedOf(r.report)[broken.goal?.rows?.AC2 ? 'AC2' : 'G1'], 'unverified')
    const n = next(s)
    assert.ok(n.stop === 'blocked' || n.check === 'goal_coverage', `先へ進んだ: ${JSON.stringify(n)}`)
    assert.equal(rounds(), before, '手の確定も差し戻しも増えない')
    assert.deepEqual(coverageRecords(s), [])

    rewrite(s)
    ok(record(s, h))
    assert.equal(next(s).stop, 'complete')
  })
}

test('gap かつ agree は、反証されていない指摘が 1 つでも残れば unmet', (t) => {
  for (const [name, over] of [
    ['反証と通常の指摘の混在', { goal: gapWith('k1', 'k9'), audit: [refusedReopen] }],
    ['再現した指摘', { goal: gapWith('k1'), audit: [followup('k1', 'awaiting_repro')], verify: { reproduced: ['k1'] } }],
  ]) {
    const s = setup(t)
    const h = toCoverage(s)
    rewrite(s, over)
    ok(record(s, h))
    assert.equal(coverageRecords(s)[0].data.findings.length, 1, name)
    assert.deepEqual([next(s).round], [2], name)
  }
})

test('unmet と undetermined が混ざれば、unmet の指摘だけで確定して続ける', (t) => {
  const s = setup(t, { criteria: [NUMERIC], measure: MEASURE })
  ok(record(s, toCoverage(s, { goal: { impl: { rows: { G1: { confirm: 'disagree' }, AC2: GAP } } } })))
  assert.deepEqual(coverageRecords(s)[0].data.findings.map((f) => f.quote), [NUMERIC.text])
  assert.equal(next(s).round, 2)
})

test('numeric・none の unverifiable と undecided は unverified として開示して complete し、合格した測定の無い numeric は met でも unverified と開示する', (t) => {
  for (const row of [{ confirm: 'unverifiable' }, UNDECIDED]) {
    const s = setup(t, { criteria: [NONE, NUMERIC], measure: MEASURE })
    ok(record(s, toCoverage(s, { goal: { impl: { rows: { AC1: row, AC2: row } } } })))
    const end = next(s)
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    assert.deepEqual(askedOf(end.report), { G1: 'met', AC1: 'unverified', AC2: 'unverified' })
    for (const id of ['AC1', 'AC2']) assert.notEqual(disclosed(end.report, id), '', `${id} を開示する: ${end.report.disclosures}`)
  }
  const after = (over) => ({ criterion: 'AC2', phase: 'after', key: 'k1', verdict: 'improved', threshold: 'met', reasons: [], unit: 'ms', base: null, after: null, review: { verdict: 'sound', limiter: 'cpu', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: 's' }, ...over })
  for (const [row, state, said] of [[null, 'unverified', /記録が無い/], [after({ threshold: 'failed' }), 'unverified', /閾値を満たさない/], [after({ verdict: 'inconclusive' }), 'unverified', /判断不能/], [after({ review: null }), 'unverified', /AC2/], [after({}), 'met', null]]) {
    const s = setup(t, { criteria: [NUMERIC], measure: MEASURE })
    ok(record(s, toCoverage(s)))
    if (row) putVerifyNumeric(s, row)
    const end = next(s)
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    assert.deepEqual(askedOf(end.report), { G1: 'met', AC2: state }, JSON.stringify(row))
    if (said) assert.match(disclosed(end.report, 'AC2'), said)
    else assert.equal(disclosed(end.report, 'AC2'), '')
  }
})

// ---------------- 最後の段 ----------------

test('上限の周で手 2 が軽い指摘だけでも、最後の段は手 3・4 へ進み goal_coverage を流してから合格する', (t) => {
  const s = setup(t)
  const findingsOf = (h) => (h.stage === 'impl' && h.hand === 2 && h.method === 'llm'
    ? [{ id: 'F1', layer: 'impl', severity: h.round === 1 ? 'high' : 'low', claim: `指摘 ${h.round}`, path: s.implFile, quote: 'export const add' }] : [])
  const h = toCoverage(s, { findingsOf })
  assert.equal(h.round, 2)
  assert.deepEqual(s.seen.slice(s.seen.lastIndexOf('impl:2:llm:audit'), s.seen.lastIndexOf('impl:2:llm:audit') + 2), ['impl:2:llm:audit', 'impl:3:generate'])
  ok(record(s, h))
  assert.equal(next(s).stop, 'complete')
  // 合格の後の照らし直しも、手 2 の軽い指摘で終えず手 4 まで見る。
  const staleWithout = (part) => staleAuditFor(s.state, (r) => !(r.kind === 'settle' && r.round === 2 && r.subject.includes(part)))
  assert.equal(staleWithout('-'), null)
  assert.match(staleWithout('hand4:machine:goal_coverage').reasons.join('\n'), /goal_coverage/)
})

for (const [skips, last] of [[['prd', 'spec', 'impl'], 'test'], [['prd', 'test', 'impl'], 'spec']]) {
  test(`${skips.join('・')} を外した todo では、最後の段 ${last} だけが goal_coverage を持ち、欠けはその層の指摘になる`, (t) => {
    const s = setup(t, { skips })
    const h = toCoverage(s, { goal: { [last]: only('G1', GAP) } })
    assert.equal(h.stage, last)
    ok(record(s, h))
    assert.deepEqual(coverageRecords(s)[0].data.findings.map((f) => f.layer), [last])
    ok(record(s, toCoverage(s)))
    assert.equal(next(s).stop, 'complete')
  })
}

test('expand-todo は、goal を満たす成果を作る段を全て外す指定を拒む', (t) => {
  for (const playbook of ['create', 'fix']) {
    const s = setup(t, { playbook, expand: false })
    refused(expandTodo(s, ['prd', 'spec', 'test', 'impl']), /prd.*spec.*test.*impl/)
    assert.equal(readTodo(s.state), null)
    ok(expandTodo(s, ['prd', 'spec', 'test']))
  }
})

// ---------------- 記録の口 ----------------

test('goal_coverage は指摘のファイルを受けず、機械の検査の記録は goal の行を持てない', (t) => {
  const s = setup(t)
  let h = next(s)
  while (h.check !== 'repro' || h.stage !== 'impl') { if (h.hand === 4 && h.method === 'llm') s.llm = h; completeHand(s, h); h = next(s) }
  const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: 4, check: 'repro', method: 'machine', findings: [] }
  const dir = path.join(s.state, 'out/verify/stages/impl')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, findingsFile(doc)), JSON.stringify({ ...doc, ...goalRows(s.state, s.llm) }))
  assert.ok(goalRows(s.state, s.llm).goal, '前提: create の手 4 の audit は goal の行を書く')
  assert.throws(() => readFindings(s.state), /goal/)
  completeHand(s, h)
  assert.ok(readFindings(s.state).find((r) => r.stage === 'impl' && r.data.check === 'llm' && r.data.hand === 4).data.goal, 'llm の記録は持てる')

  h = toCoverage(s)
  const file = path.join(s.dir, 'findings.json')
  writeFileSync(file, '[]')
  refused(record(s, h, ['--findings-file', file]), /goal_coverage/)
  ok(record(s, h))
  assert.equal(next(s).stop, 'complete')
})

// ---------------- 完了の前の門 ----------------

test('全ての段が終わった後も同じ判定をもう一度行い、判定が変わっていれば complete にしない', (t) => {
  const s = setup(t)
  let h = toCoverage(s)
  // 段の合格と完了を分けるため、完了だけを止める事項を開いておく。
  for (const [flag, v] of [
    ['hold', { requirement: 'G1', quote: '機能 A が動く', case: 'a', waits: 'evidence', action: '測る', resume: '環境が揃う' }], ['release', { arrived: '環境', refs: ['env:a'] }],
  ]) ok(run(['record-hand', '--state', s.state, `--${flag}`, JSON.stringify({ id: 'I:a', ...v })]))
  ok(record(s, h))
  h = next(s)
  assert.equal(h.stop, 'blocked', JSON.stringify(h))
  assert.ok(readTodo(s.state).items.every((i) => ['passed', 'skipped'].includes(i.state)))
  rewrite(s, { goal: only('G1', UNDECIDED) })
  ok(run(['record-hand', '--state', s.state, '--resolve', JSON.stringify({ id: 'I:a', refs: ['test:a'], versions: V, evidence: OBS('a') })]))
  const n = next(s)
  assert.deepEqual([n.stop, n.cause], ['blocked', 'insufficient_evidence'], JSON.stringify(n))
  assert.deepEqual(askedOf(n.report), { G1: 'unverified' })
  rewrite(s)
  assert.equal(next(s).stop, 'complete')
})

// ---------------- 実行指示 ----------------

const INSTRUCTIONS = ['レビューは 3 回やって。', 'main へ push しないで。']
const REQUEST = `機能 A を実装する。\n${INSTRUCTIONS.join('\n')}\n`
const PARTS = [{ role: 'outcome', quote: '機能 A を実装する。' }, ...INSTRUCTIONS.map((quote) => ({ role: 'instruction', quote }))]
const declare = (s, v) => run(['record-hand', '--state', s.state, '--instruction', JSON.stringify(v)])

test('実行指示: 申告が無くても complete し、「確かめていない」と原文を開示して asked に入れない', (t) => {
  const s = setup(t, { request: REQUEST, parts: PARTS })
  const h = toCoverage(s)
  assert.deepEqual(h.instructions, INSTRUCTIONS.map((quote, i) => ({ id: `P${i + 2}`, quote })))
  ok(record(s, h))
  const { stop, report } = next(s)
  assert.equal(stop, 'complete')
  for (const q of INSTRUCTIONS) assert.match(disclosed(report, q), /確かめていない/)
  assert.deepEqual(askedOf(report), { G1: 'met' })
})

test('実行指示: 今の run の行を挙げた申告の結果を開示し、在ると照らせない申告は拒む', (t) => {
  const s = setup(t, { request: REQUEST, parts: PARTS })
  const h = toCoverage(s)
  const { rows, run_id } = readRun(h.run_dir)
  const seq = rows.find((r) => r.kind === 'settle').seq
  const good = { id: 'P2', met: true, rows: [seq], note: '3 回流した' }
  for (const [name, over, pattern] of [
    ['無い行', { rows: [999999] }, /999999/],
    ['行が空の met', { rows: [] }, /rows|行/],
    ['成果のまとまり', { id: 'P1' }, /P1/],
    ['無いまとまり', { id: 'P9' }, /P9/],
  ]) assert.doesNotThrow(() => refused(declare(s, { ...good, ...over }), pattern), name)
  const same = next(s)
  assert.deepEqual(same.instructions.map((i) => i.id), ['P2', 'P3'], '拒んだ申告は残らない')

  assert.deepEqual(ok(declare(s, good)), { ok: true, run_id, instruction: 'P2' })
  assert.deepEqual(next(s).instructions.map((i) => i.id), ['P3'], '報告した実行指示は付けない')
  ok(declare(s, { id: 'P3', met: false, rows: [], note: 'push した' }))
  ok(record(s, h))
  const { stop, report } = next(s)
  assert.equal(stop, 'complete', '満たさない実行指示も完了を止めない')
  for (const [i, note] of [[0, '3 回流した'], [1, 'push した']]) {
    const line = disclosed(report, INSTRUCTIONS[i])
    assert.ok(line.includes(note), line)
    assert.doesNotMatch(line, /確かめていない/)
  }
  assert.deepEqual(askedOf(report), { G1: 'met' })
})
