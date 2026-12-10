import test from 'node:test'
import assert from 'node:assert/strict'
import { baselineProblems, judge, parseMeasure, parseSample, passes, reviewProblems, summarize } from './numeric.mjs'

const FAIL = { op: '>', value: 200, unit: 'ms' } // 200 ms を超えたら失敗（小さいほど良い）
const run = (value, over = {}) => ({ failed: false, value, unit: 'ms', errors: 0, work: 100, config: 'release', ...over })
const runs = (vs, over = {}) => vs.map((v) => run(v, over))

test('parseSample: 最後の行の JSON を読み、欄の欠け・型違い・終了コードを失敗した実行にする', () => {
  assert.deepEqual(parseSample('noise\n{"value":1.5,"unit":"ms","errors":0,"work":3,"config":"c"}\n', 0), { failed: false, value: 1.5, unit: 'ms', errors: 0, work: 3, config: 'c' })
  for (const [out, code] of [['', 0], ['x', 0], ['[]', 0], ['{"value":"1","unit":"ms","errors":0,"work":1,"config":"c"}', 0], ['{"value":1,"unit":"ms","errors":-1,"work":1,"config":"c"}', 0], ['{"value":1,"unit":"ms","errors":0,"work":1.5,"config":"c"}', 0], ['{"value":1,"unit":"ms","errors":0,"work":1}', 0], ['{"value":1,"unit":"ms","errors":0,"work":1,"config":"c"}', 1], ['{"value":1,"unit":"ms","errors":0,"work":1,"config":"c"}', null]]) {
    assert.equal(parseSample(out, code).failed, true, `${out}/${code}`)
  }
})

test('parseMeasure: 基準の id との結び付けと runs の範囲', () => {
  const goal = { criteria: [{ id: 'C1', kind: 'numeric' }, { id: 'C2', kind: 'invariant' }] }
  assert.deepEqual(parseMeasure([{ criterion: 'C1', argv: ['node', 'b.mjs'] }], goal), { problems: [], specs: [{ criterion: 'C1', argv: ['node', 'b.mjs'], runs: 5 }] })
  const bad = (m) => parseMeasure(m, goal).problems.length
  assert.ok(bad({}))
  assert.ok(bad([{ criterion: 'C2', argv: ['x'] }]), 'numeric でない基準')
  assert.ok(bad([{ criterion: 'C9', argv: ['x'] }]), '無い基準')
  assert.ok(bad([{ criterion: 'C1', argv: ['x'] }, { criterion: 'C1', argv: ['y'] }]), '重なり')
  assert.ok(bad([{ criterion: 'C1', argv: [] }]))
  assert.ok(bad([{ criterion: 'C1', argv: ['x'], runs: 4 }]), '回数が 5 未満')
  assert.ok(bad([{ criterion: 'C1', argv: ['x'], runs: 31 }]))
  assert.ok(bad([{ criterion: 'C1', argv: ['x'], limiter: 'cpu' }]), '知らない欄')
})

test('summarize: 中央値と範囲、エラーの合計、処理の最小', () => {
  const s = summarize([run(10), run(30, { errors: 2, work: 4 }), run(20), run(0, { failed: true })])
  assert.deepEqual([s.runs, s.failed, s.median, s.min, s.max, s.errors, s.work_min], [4, 1, 20, 10, 30, 2, 4])
})

test('judge: 範囲が重ならず良い向きなら improved、悪い向きなら regressed', () => {
  const imp = judge({ fail: FAIL, base: runs([150, 152, 151, 153, 150]), after: runs([100, 101, 99, 102, 100]) })
  assert.deepEqual([imp.verdict, imp.threshold, imp.reasons], ['improved', 'met', []])
  const reg = judge({ fail: FAIL, base: runs([100, 101, 99, 102, 100]), after: runs([150, 152, 151, 153, 150]) })
  assert.deepEqual([reg.verdict, reg.threshold], ['regressed', 'met'])
  // 大きいほど良い向き
  const up = judge({ fail: { op: '<', value: 50, unit: 'ms' }, base: runs([60, 61, 62, 60, 61]), after: runs([90, 91, 92, 90, 91]) })
  assert.equal(up.verdict, 'improved')
})

test('judge: ばらつきより小さい差（範囲が重なる）は no_difference。端が等しくても差なし', () => {
  const a = judge({ fail: FAIL, base: runs([100, 110, 120, 105, 115]), after: runs([102, 112, 118, 104, 109]) })
  assert.equal(a.verdict, 'no_difference')
  assert.equal(a.threshold, 'met')
  const edge = judge({ fail: FAIL, base: runs([100, 100, 100, 100, 100]), after: runs([100, 100, 100, 100, 100]) })
  assert.equal(edge.verdict, 'no_difference')
  // 中央値は良い向きに動いていても、範囲が重なれば差なし
  const med = judge({ fail: FAIL, base: runs([100, 140, 141, 142, 143]), after: runs([90, 95, 105, 106, 107]) })
  assert.equal(med.verdict, 'no_difference')
})

test('judge: 判断不能の負例（回数不足・失敗した実行・エラー・処理なし・単位違い・条件違い）', () => {
  const ok = () => runs([100, 101, 102, 103, 104])
  const cases = [
    ['runs_short', { after: ok().slice(0, 4) }],
    ['run_failed', { after: [...ok().slice(0, 4), { failed: true, why: 'exit 1' }] }],
    ['errors', { after: [...ok().slice(0, 4), run(100, { errors: 1 })] }],
    ['no_work', { after: [...ok().slice(0, 4), run(100, { work: 0 })] }],
    ['unit_mismatch', { after: [...ok().slice(0, 4), run(100, { unit: 's' })] }],
    ['config_mismatch', { after: runs([100, 101, 102, 103, 104], { config: 'debug' }) }],
  ]
  for (const [reason, over] of cases) {
    const r = judge({ fail: FAIL, base: runs([150, 151, 152, 153, 154]), after: ok(), ...over })
    assert.equal(r.verdict, 'inconclusive', reason)
    assert.equal(r.threshold, 'inconclusive', reason)
    assert.ok(r.reasons.includes(reason), `${reason}: ${r.reasons}`)
    assert.equal(passes({ review: { verdict: 'sound' }, ...r }), false, `${reason} は合格に数えない`)
  }
})

test('judge: 基準側の問題も判断不能にする（片側だけの条件違い・エラー）', () => {
  const after = runs([100, 101, 102, 103, 104])
  const baseDebug = judge({ fail: FAIL, base: runs([150, 151, 152, 153, 154], { config: 'debug' }), after })
  assert.deepEqual([baseDebug.verdict, baseDebug.threshold], ['inconclusive', 'inconclusive'])
  assert.ok(baseDebug.reasons.includes('config_mismatch'))
  const baseErr = judge({ fail: FAIL, base: runs([150, 151, 152, 153, 154], { errors: 3 }), after })
  assert.equal(baseErr.verdict, 'inconclusive')
  assert.ok(baseErr.reasons.includes('errors'))
  // 変更後だけが問題なら threshold も判断不能
  assert.equal(judge({ fail: FAIL, base: runs([150, 151, 152, 153, 154]), after: after.slice(0, 2) }).threshold, 'inconclusive')
})

test('judge: 閾値は変更後の全実行で決め、またぐなら inconclusive（straddles）', () => {
  assert.equal(judge({ fail: FAIL, base: null, after: runs([150, 160, 170, 180, 190]) }).threshold, 'met')
  assert.equal(judge({ fail: FAIL, base: null, after: runs([210, 220, 230, 240, 250]) }).threshold, 'failed')
  const s = judge({ fail: FAIL, base: null, after: runs([190, 195, 205, 210, 190]) })
  assert.deepEqual([s.threshold, s.reasons], ['inconclusive', ['straddles']])
  // 境界: > は 200 ちょうどで失敗でなく、>= は失敗
  assert.equal(judge({ fail: FAIL, base: null, after: runs([200, 200, 200, 200, 200]) }).threshold, 'met')
  assert.equal(judge({ fail: { ...FAIL, op: '>=' }, base: null, after: runs([200, 200, 200, 200, 200]) }).threshold, 'failed')
})

test('judge: create（基準側が無い）は verdict が null で、閾値だけで決める', () => {
  const r = judge({ fail: FAIL, base: null, after: runs([100, 101, 102, 103, 104]) })
  assert.deepEqual([r.verdict, r.threshold, r.base], [null, 'met', null])
  assert.equal(passes({ review: { verdict: 'sound' }, ...r }), true)
})

test('judge: 基準側の閾値のまたぎは理由にしない（基準側が閾値の上でも比べられる）', () => {
  const r = judge({ fail: FAIL, base: runs([250, 251, 252, 253, 254]), after: runs([100, 101, 102, 103, 104]) })
  assert.deepEqual([r.verdict, r.threshold], ['improved', 'met'])
})

test('baselineProblems: 基準側だけの判断不能の理由（straddles は数えない）', () => {
  assert.deepEqual(baselineProblems({ fail: FAIL, base: runs([190, 195, 205, 210, 190]) }), [])
  assert.deepEqual(baselineProblems({ fail: FAIL, base: runs([1, 2, 3, 4]) }), ['runs_short'])
  assert.deepEqual(baselineProblems({ fail: FAIL, base: [...runs([1, 2, 3, 4]), run(1, { work: 0, errors: 1 })] }), ['errors', 'no_work'])
  assert.deepEqual(baselineProblems({ fail: FAIL, base: [...runs([1, 2, 3, 4]), run(1, { config: 'x' })] }), ['config_mismatch'])
})

test('reviewProblems: 制限要因が空・checks が偽の sound を拒む', () => {
  const ok = { verdict: 'sound', limiter: 'CPU 律速', summary: '吟味した', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true } }
  assert.deepEqual(reviewProblems(ok, 'C1'), [])
  assert.ok(reviewProblems({ ...ok, limiter: ' ' }, 'C1').length)
  assert.ok(reviewProblems({ ...ok, checks: { ...ok.checks, both_sides_tuned: false } }, 'C1').length)
  assert.deepEqual(reviewProblems({ ...ok, verdict: 'inconclusive', limiter: '', checks: { ...ok.checks, reproducible: false } }, 'C1'), [])
  assert.ok(reviewProblems({ ...ok, verdict: 'maybe' }, 'C1').length)
  assert.ok(reviewProblems({ ...ok, criterion: 'C2' }, 'C1').length)
  assert.ok(reviewProblems({ ...ok, summary: '' }, 'C1').length)
  assert.ok(reviewProblems(null, 'C1').length)
})

test('passes: 吟味が sound で、閾値が met で、悪化でも判断不能でもないときだけ', () => {
  const row = { review: { verdict: 'sound' }, threshold: 'met', verdict: 'improved' }
  assert.equal(passes(row), true)
  assert.equal(passes({ ...row, verdict: 'no_difference' }), true)
  for (const over of [{ verdict: 'regressed' }, { verdict: 'inconclusive' }, { threshold: 'failed' }, { threshold: 'inconclusive' }, { review: { verdict: 'inconclusive' } }, { review: null }]) assert.equal(passes({ ...row, ...over }), false)
})

test('judge: 比べの向きと閾値の境界（>=・<・<=）。小さいほど良い側と大きいほど良い側で改善・悪化が逆になる', () => {
  const j = (op, value, base, after) => judge({ fail: { op, value, unit: 'ms' }, base: runs(base), after: runs(after), minRuns: 5 })
  assert.equal(j('>=', 200, [150, 151, 152, 153, 154], [100, 101, 102, 103, 104]).verdict, 'improved')
  const down = j('<', 50, [90, 91, 92, 90, 91], [60, 61, 62, 60, 61])
  assert.deepEqual([down.verdict, down.threshold], ['regressed', 'met'])
  assert.equal(j('<', 50, [90, 91, 92, 90, 91], [50, 50, 50, 50, 50]).threshold, 'met')
  assert.equal(j('<=', 50, [90, 91, 92, 90, 91], [50, 50, 50, 50, 50]).threshold, 'failed')
})

test('parseMeasure: runs の上限（30）は受け、31 は拒む', () => {
  const goal = { criteria: [{ id: 'C1', kind: 'numeric' }] }
  assert.deepEqual(parseMeasure([{ criterion: 'C1', argv: ['x'], runs: 30 }], goal).problems, [])
  assert.ok(parseMeasure([{ criterion: 'C1', argv: ['x'], runs: 31 }], goal).problems.length > 0)
})
