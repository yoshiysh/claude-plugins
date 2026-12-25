import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, numericAfterState, numericBaseState, readContract } from '../../ledger/scripts/api.mjs'
import { cli, goalFixture, putFile, setup } from './test-harness.mjs'

// 数値の基準（#329）の verify の通し。測定の道具は repo の cfg.json の values を 1 回ごとに順に返す（カウンタは写しの中）。
const BENCH = `import { readFileSync, existsSync, writeFileSync } from 'node:fs'
const cfg = JSON.parse(readFileSync('cfg.json', 'utf8'))
const n = existsSync('.cnt') ? Number(readFileSync('.cnt', 'utf8')) : 0
writeFileSync('.cnt', String(n + 1))
const v = cfg.values[n % cfg.values.length]
console.log('noise line')
console.log(JSON.stringify({ value: v, unit: cfg.unit ?? 'ms', errors: cfg.errors ?? 0, work: cfg.work ?? 10, config: cfg.config ?? 'c1' }))
`
const CRIT = [{ id: 'AC1', text: 'p95 が 200ms 以下', cites: [{ source: 'request', quote: 'app が値を返すこと' }], kind: 'numeric', fail: { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: 'app が値を返すこと' }] } }]
const cfg = (o) => JSON.stringify({ values: [100, 101, 99, 100, 102], ...o })

function numericRun(t, { criteria = CRIT, mode = 'full', base = cfg({}), measure = [{ criterion: 'AC1', argv: ['node', 'bench.mjs'], runs: 5 }], init = true } = {}) {
  const s = setup(t, { goal: goalFixture({ criteria }), repoFiles: { 'src/app.mjs': 'console.log("ok")\n', 'src/app.test.mjs': '// test\n', 'bench.mjs': BENCH, 'cfg.json': base }, init: false })
  const mf = path.join(s.d, 'measure.json')
  writeFileSync(mf, JSON.stringify(measure))
  s.initArgs = ['init', '--state', s.state, '--repo', s.repo, '--mode', mode, '--measure', mf]
  s.r = init ? cli(...s.initArgs) : null
  return s
}
const status = (s) => readContract(s.state, KIND.VERIFY_STATUS)

test('init --measure: goal の numeric の基準でない・重複・回数が少ない・知らない欄は拒み、台帳を作らない', (t) => {
  for (const m of [[{ criterion: 'ZZ', argv: ['node', 'x'] }], [{ criterion: 'AC1', argv: [] }], [{ criterion: 'AC1', argv: ['node'], runs: 4 }], [{ criterion: 'AC1', argv: ['node'], extra: 1 }], [{ criterion: 'AC1', argv: ['node'] }, { criterion: 'AC1', argv: ['node'] }]]) {
    const s = numericRun(t, { measure: m })
    assert.notEqual(s.r.code, 0, JSON.stringify(m))
    assert.match(s.r.error, /--measure/)
  }
})

test('設計の前（symptom）: 基準側を 5 回測り、吟味（sound）を受けて、base の行に中央値と範囲・回数が残る', async (t) => {
  const s = numericRun(t, { mode: 'symptom' })
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const row = status(s).numeric.find((x) => x.phase === 'base')
  assert.equal(row.criterion, 'AC1')
  assert.equal(row.verdict, null)
  assert.equal(row.threshold, 'met')
  assert.equal(row.base.runs, 5)
  assert.equal(row.review.verdict, 'sound')
  assert.deepEqual(numericBaseState(readContract(s.state, KIND.GOAL), status(s)).sound, ['AC1'])
})

test('設計の前: 基準側の測定にエラーがあれば役を起動せず判断不能（errors）で、numeric の base に残る', async (t) => {
  const s = numericRun(t, { mode: 'symptom', base: cfg({ errors: 2 }) })
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(r.steps.some((x) => x.call), false, '役を起動しない')
  const row = status(s).numeric[0]
  assert.equal(row.verdict, 'inconclusive')
  assert.ok(row.reasons.includes('errors'), row.reasons.join())
  assert.deepEqual(numericBaseState(readContract(s.state, KIND.GOAL), status(s)).inconclusive.map((x) => x.id), ['AC1'])
})

test('設計の前: 吟味が制限要因を名指さない（limiter が空）か checks に偽があれば提出を拒む', async (t) => {
  for (const bad of [{ limiter: '' }, { checks: { both_sides_tuned: true, within_limits: false, reproducible: true, matters: true } }]) {
    const s = numericRun(t, { mode: 'symptom' })
    let res = null
    await s.drive({ repro: ({ task }) => (res = { finding_id: task.id, verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: 's', notes: '', ...bad }) }, { maxSteps: 4 })
    const row = status(s).numeric.find((x) => x.phase === 'base')
    assert.ok(!row || row.review === null || row.review.verdict !== 'sound', JSON.stringify(row))
  }
})

test('設計の前: 吟味が inconclusive なら base の行は inconclusive（review_inconclusive）', async (t) => {
  const s = numericRun(t, { mode: 'symptom' })
  const r = await s.drive({ repro: ({ task }) => ({ finding_id: task.id, verdict: 'inconclusive', limiter: '', checks: { both_sides_tuned: true, within_limits: true, reproducible: false, matters: true }, summary: 'ばらつきの原因を名指せない', notes: '' }) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const row = status(s).numeric[0]
  assert.equal(row.verdict, 'inconclusive')
  assert.deepEqual(row.reasons, ['review_inconclusive'])
})

const reviewOf = (extra = {}) => ({ criterion: 'AC1', verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: '制限要因は CPU', ...extra })
const e2e = (reviews) => ({ writeEvidence }) => {
  writeEvidence('e2e.log', 'exit 0: ok\n')
  return { outcome: 'passed', summary: 'ok', commands: ['node src/app.mjs'], cleanup_done: true, evidence: [{ path: 'evidence/e2e.log', description: 'log' }], notes: '', reasons: [], mutants: [], numeric_reviews: reviews }
}

test('full（create）: 変更後だけを測り、閾値 met・verdict null・吟味つきで合格に数える', async (t) => {
  const s = numericRun(t)
  const r = await s.drive({ e2e: e2e([reviewOf()]) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const row = status(s).numeric.find((x) => x.phase === 'after')
  assert.equal(row.verdict, null)
  assert.equal(row.threshold, 'met')
  assert.equal(row.after.runs, 5)
  assert.equal(row.review.verdict, 'sound')
  const st = numericAfterState(readContract(s.state, KIND.GOAL), status(s))
  assert.deepEqual(st.passed, ['AC1'])
})

test('full: 閾値に当たる値（全回 > 200）は threshold failed で verify_failed の出来事を残す', async (t) => {
  const s = numericRun(t, { base: cfg({ values: [300, 310, 305, 320, 301] }) })
  await s.drive({ e2e: e2e([reviewOf()]) })
  const st = status(s)
  assert.equal(st.numeric.find((x) => x.phase === 'after').threshold, 'failed')
  assert.ok(st.events.some((e) => e.kind === 'verify_failed' && e.stage === 'numeric'), JSON.stringify(st.events))
})

test('full: 変更後に処理が走っていない（work 0）・エラー・単位違いは判断不能で、合格に数えず unseen に載る', async (t) => {
  for (const [over, reason] of [[{ work: 0 }, 'no_work'], [{ errors: 1 }, 'errors'], [{ unit: 's' }, 'unit_mismatch']]) {
    const s = numericRun(t, { base: cfg(over) })
    await s.drive({ e2e: e2e([reviewOf()]) })
    const row = status(s).numeric.find((x) => x.phase === 'after')
    assert.equal(row.verdict, null, 'create は基準側が無く verdict は null')
    assert.equal(row.threshold, 'inconclusive', reason)
    assert.ok(row.reasons.includes(reason), `${reason}: ${row.reasons.join()}`)
    assert.ok(status(s).unseen.some((u) => u.what === 'AC1' && /判断不能/.test(u.why)))
    assert.equal(numericAfterState(readContract(s.state, KIND.GOAL), status(s)).inconclusive.length, 1)
  }
})

test('full: e2e の numeric_reviews が測った基準と合わない（欠け・知らない基準・重複・sound の条件を欠く）なら提出を拒む', async (t) => {
  for (const reviews of [[], [reviewOf({ criterion: 'ZZ' })], [reviewOf(), reviewOf()], [reviewOf({ limiter: '' })], [reviewOf({ checks: { both_sides_tuned: false, within_limits: true, reproducible: true, matters: true } })]]) {
    const s = numericRun(t)
    const log = []
    const r = await s.drive({ e2e: e2e(reviews) }, { log })
    const subs = log.flatMap((e) => e.submits || [])
    // 拒否は ok: false と problems で返る（終了コードは 0）。受理されていれば ok: true。
    assert.ok(subs.length > 0 && subs.every((x) => x.ok === false && x.problems && x.problems.length), JSON.stringify({ reviews, subs }))
    assert.notEqual(r.stop && r.stop.stop, 'complete', JSON.stringify(reviews))
    assert.equal(status(s)?.numeric?.some((x) => x.phase === 'after' && x.review) ?? false, false, JSON.stringify(reviews))
  }
})

test('full: 吟味が inconclusive で受理された行は、理由に review_inconclusive を持ち、合格に数えず unseen に載る', async (t) => {
  const s = numericRun(t)
  await s.drive({ e2e: e2e([reviewOf({ verdict: 'inconclusive', limiter: '' })]) })
  const row = status(s).numeric.find((x) => x.phase === 'after')
  assert.ok(row.review && row.review.verdict === 'inconclusive')
  assert.ok(row.reasons.includes('review_inconclusive'), row.reasons.join())
  assert.ok(status(s).unseen.some((u) => u.what === 'AC1' && /review_inconclusive/.test(u.why)), JSON.stringify(status(s).unseen))
  assert.equal(numericAfterState(readContract(s.state, KIND.GOAL), status(s)).inconclusive.length, 1)
})

// update: 設計の前に基準側を測り（symptom）、repo を書き換えて実装の後（full）に両側を交互に測る。
async function updateRun(t, { before, after }) {
  const s = numericRun(t, { mode: 'symptom', base: cfg(before) })
  assert.equal((await s.drive({})).stop.stop, 'complete')
  s.writeRepo('cfg.json', cfg(after))
  assert.equal(cli('full', '--state', s.state).code, 0)
  const r = await s.drive({ e2e: e2e([reviewOf()]) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  return { s, row: status(s).numeric.find((x) => x.phase === 'after'), steps: r.steps }
}

test('update: 範囲が離れて良い向きに動けば improved（中央値と範囲・回数・エラー数が両側に残る）', async (t) => {
  const { row } = await updateRun(t, { before: { values: [250, 251, 252, 250, 253] }, after: { values: [100, 101, 99, 100, 102] } })
  assert.equal(row.verdict, 'improved')
  assert.equal(row.threshold, 'met')
  assert.equal(row.base.runs, 5)
  assert.equal(row.after.runs, 5)
  assert.equal(row.base.median, 251)
  assert.deepEqual([row.after.min, row.after.max, row.after.errors], [99, 102, 0])
})

test('update: 差がばらつき（範囲の重なり）より小さければ no_difference（改善とも悪化とも言わない）', async (t) => {
  const { row, s } = await updateRun(t, { before: { values: [100, 150, 90, 140, 110] }, after: { values: [100, 105, 95, 120, 108] } })
  assert.equal(row.verdict, 'no_difference')
  assert.equal(row.threshold, 'met')
  assert.equal(numericAfterState(readContract(s.state, KIND.GOAL), status(s)).passed.length, 1)
})

test('update: 範囲が離れて悪い向きなら regressed で verify_failed の出来事を残す（閾値は満たしていても）', async (t) => {
  const { row, s } = await updateRun(t, { before: { values: [100, 101, 99, 100, 102] }, after: { values: [150, 151, 149, 150, 152] } })
  assert.equal(row.verdict, 'regressed')
  assert.equal(row.threshold, 'met')
  assert.ok(status(s).events.some((e) => e.kind === 'verify_failed' && e.stage === 'numeric'))
  assert.deepEqual(numericAfterState(readContract(s.state, KIND.GOAL), status(s)).failed.map((x) => x.id), ['AC1'])
})

test('update: 片側だけ条件が違う（config）・片側だけエラーがある・片側だけ処理が走っていないなら 判断不能で、合格に数えない', async (t) => {
  for (const [over, reason] of [[{ config: 'c2' }, 'config_mismatch'], [{ errors: 1 }, 'errors'], [{ work: 0 }, 'no_work']]) {
    const { row, s } = await updateRun(t, { before: { values: [250, 251, 252, 250, 253] }, after: { values: [100, 101, 99, 100, 102], ...over } })
    assert.equal(row.verdict, 'inconclusive', reason)
    assert.ok(row.reasons.includes(reason), `${reason}: ${row.reasons.join()}`)
    assert.deepEqual(numericAfterState(readContract(s.state, KIND.GOAL), status(s)).passed, [], reason)
  }
})

test('update: 測定が交互（基準側・変更後・基準側…）に流れ、ログが両側の各回を残す', async (t) => {
  const { s } = await updateRun(t, { before: { values: [250, 251, 252, 250, 253] }, after: { values: [100, 101, 99, 100, 102] } })
  const log = s.readOwn('numeric/after-AC1.log')
  assert.deepEqual([...log.matchAll(/^### (base|after) #(\d+)/gm)].map((m) => `${m[1]}${m[2]}`), ['base1', 'after1', 'base2', 'after2', 'base3', 'after3', 'base4', 'after4', 'base5', 'after5'])
})

test('run-measure は next が measure を返した後にだけ流せ、記録の後の run-measure は拒む', async (t) => {
  const s = numericRun(t)
  let n = cli('next', '--state', s.state)
  for (let i = 0; i < 4 && n.step !== 'measure'; i++) { cli(n.step === 'checks' ? 'run-checks' : 'run-tests', '--state', s.state); n = cli('next', '--state', s.state) }
  assert.equal(n.step, 'measure', JSON.stringify(n))
  assert.equal(cli('run-measure', '--state', s.state).code, 0)
  assert.equal(cli('run-measure', '--state', s.state).code, 2, 'pending が無い run-measure は拒む')
})

test('numeric の基準が無い run では measure 段を返さず、numeric は空', async (t) => {
  const s = setup(t)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')
  assert.deepEqual(status(s).numeric, [])
  assert.equal(r.steps.some((x) => x.step === 'measure'), false)
})

test('既にある台帳に測定の定義が無ければ、symptom の --measure で固定して基準側を測る。固定した後は違う定義を拒む', async (t) => {
  const s = numericRun(t, { init: false })
  assert.equal(cli('init', '--state', s.state, '--repo', s.repo, '--mode', 'symptom').code, 0)
  const given = cli('symptom', '--state', s.state, '--measure', path.join(s.d, 'measure.json'))
  assert.equal(given.code, 0, given.error)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(status(s).numeric.find((x) => x.phase === 'base').threshold, 'met')
  writeFileSync(path.join(s.d, 'other.json'), JSON.stringify([{ criterion: 'AC1', argv: ['node', 'other.mjs'] }]))
  assert.notEqual(cli('symptom', '--state', s.state, '--measure', path.join(s.d, 'other.json')).code, 0)
})

test('未回収の呼び出しが開いている間、symptom の --measure は未固定の定義も固定と違う定義も拒んで台帳を変えず、同じ定義と --measure なしの再開は通る。回収した後に渡し直せば固定される', async (t) => {
  const cites = CRIT[0].cites
  const repro = { id: 'AC2', text: 'app が落ちない', cites, kind: 'repro', symptom: { text: 'app が落ちる', cites } }
  const s = numericRun(t, { criteria: [...CRIT, repro], init: false })
  const measure = path.join(s.d, 'measure.json')
  const other = path.join(s.d, 'other.json')
  writeFileSync(other, JSON.stringify([{ criterion: 'AC1', argv: ['node', 'other.mjs'] }]))
  const ledger = () => readFileSync(path.join(s.state, 'verify', 'ledger.json'), 'utf8')
  const symptom = (...args) => cli('symptom', '--state', s.state, ...args)
  const rejects = (file) => {
    const before = ledger()
    assert.notEqual(symptom('--measure', file).code, 0, '拒まずに受けた')
    assert.equal(ledger(), before)
  }
  // 役の呼び出しを開いたまま回収しない。
  const open = () => {
    let n = cli('next', '--state', s.state)
    if (n.step === 'measure') { cli('run-measure', '--state', s.state); n = cli('next', '--state', s.state) }
    assert.ok(n.call_id, JSON.stringify(n))
  }
  const resumes = (...args) => { const r = symptom(...args); assert.equal(r.code, 0, r.error) }
  const drains = async () => { const r = await s.drive({}); assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop)) }

  assert.equal(cli('init', '--state', s.state, '--repo', s.repo, '--mode', 'symptom').code, 0)
  open()
  rejects(measure)
  resumes()
  await drains()
  resumes('--measure', measure)
  open()
  rejects(other)
  resumes('--measure', measure)
  await drains()
  assert.equal(status(s).numeric.find((x) => x.phase === 'base').threshold, 'met')
})
