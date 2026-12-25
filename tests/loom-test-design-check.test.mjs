// loom の record-hand が test の手 2 の test_design を、テストの設計の契約（out/test/design.json）と仕様から計算すること（#414 の完了の条件 2）と、
// design の check-spec（design_spec）の出力を record-hand の --findings-file へそのまま渡せること。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { completeHand, run, setup } from './helpers/loom-run.mjs'
import { caseOf, putTestDesign, throughComputed } from './helpers/test-design.mjs'
import { KIND, readContract, readFindings, specIdsOf } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { designSpecFindings } from '../plugins/loom/skills/design/scripts/design-core.mjs'

const next = (s) => {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  return n.output
}
const record = (s, h, extra = []) => run([
  'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
  '--hand', String(h.hand), '--subkind', h.subkind, '--check', h.check, '--method', h.method, ...extra,
])
// test の手 1 を確定させ、手 2 の test_design の手を返す。
function toCheck(s) {
  const h1 = next(s)
  assert.deepEqual([h1.stage, h1.hand], ['test', 1], JSON.stringify(h1))
  completeHand(s, h1)
  const h2 = next(s)
  assert.equal(h2.check, 'test_design', JSON.stringify(h2))
  return h2
}
const notesOf = (s) => readContract(s.state, KIND.LOOM_STATUS).notes || []

test('test_design: 計算した指摘の全てが層 test・block で記録され、周 2 の手 1 の open_findings に出る', (t) => {
  const s = setup(t)
  writeFileSync(s.spec, '# 仕様\n#### SP-ADD-001 加算\n\nPR-ADD-001 を実現する。\n- SP-ADD-002 引数は整数\n')
  const { file } = putTestDesign(s.state, { units: [{
    covers: ['SP-ADD-001', 'SP-ADD-002'], partitions: [{ name: 'arg', spec_id: 'SP-ADD-002', values: ['int', 'float'], range: null }],
    cases: [caseOf(1, { spec_ids: ['SP-ADD-002'], covers: ['arg=int'] })],
  }] })
  const h2 = toCheck(s)
  const rec = record(s, h2)
  assert.equal(rec.code, 0, JSON.stringify(rec.output))
  assert.deepEqual({ ...rec.output.test_design, spec_ids: [...rec.output.test_design.spec_ids].sort() }, { findings: 2, spec_ids: ['SP-ADD-001', 'SP-ADD-002'] })

  const want = [
    { claim: 'U1 の分け方の値 arg=float をどのケースも覆わない', path: file, quote: '' },
    { claim: '仕様の ID SP-ADD-001 にケースが無い', path: s.spec, quote: '#### SP-ADD-001 加算' },
  ]
  const byClaim = (xs) => xs.map((f) => ({ claim: f.claim, path: f.path, quote: f.quote })).sort((a, b) => (a.claim < b.claim ? -1 : 1))
  const written = readFindings(s.state).find((x) => x.stage === 'test' && x.data.check === 'test_design').data.findings
  assert.deepEqual(written.map((f) => `${f.layer}:${f.severity}`), ['test:block', 'test:block'])
  assert.deepEqual(byClaim(written), byClaim(want))
  // 機械検査で周が閉じ、design_trace も LLM も流れない。
  const r2 = next(s)
  assert.deepEqual([r2.stage, r2.round, r2.hand], ['test', 2, 1])
  assert.deepEqual(r2.open_findings.map((f) => f.claim).sort(), want.map((f) => f.claim).sort())
})

test('test_design: 仕様が 1〜100 の整数なのに設計が 1・100 だけなら周 2 の手 1 に戻り、範囲から要る 5 値に直すと手 2 の LLM まで進む', (t) => {
  const s = setup(t)
  writeFileSync(s.spec, '# 仕様\n- SP-N-1 件数は 1〜100 の整数を受ける\n')
  const put = (version, values) => putTestDesign(s.state, { version, units: [{
    covers: ['SP-N-1'], partitions: [{ name: 'size', spec_id: 'SP-N-1', values, range: { type: 'integer', min: 1, max: 100, quote: '1〜100 の整数' } }],
    cases: [caseOf(1, { spec_ids: ['SP-N-1'], covers: values.map((v) => `size=${v}`) })],
  }] })
  put('td-1', ['1', '100'])
  assert.equal(record(s, toCheck(s)).code, 0)
  const r2 = next(s)
  assert.deepEqual([r2.stage, r2.round, r2.hand], ['test', 2, 1])
  assert.deepEqual(r2.open_findings.map((f) => f.claim), ['U1 の分け方 size: 範囲から要る値が無い: 0、101、整数でない値'])

  put('td-2', ['0', '1', '100', '101', '1.5'])
  completeHand(s, r2)
  const llm = throughComputed(() => next(s), (h) => completeHand(s, h))
  assert.deepEqual([llm.stage, llm.round, llm.hand, llm.method], ['test', 2, 2, 'llm'])
})

test('test_design: 基準も制約も無い goal の項を出典にした分け方は、その項の文と照らす', (t) => {
  const s = setup(t)
  const put = (quote) => putTestDesign(s.state, { units: [{
    partitions: [{ name: 'n', spec_id: 'G1', values: ['0', '1'], range: { type: 'count', min: 1, max: null, quote } }],
    cases: [caseOf(1, { spec_ids: ['G1'], covers: ['n=0', 'n=1'] })],
  }] })
  put('この文は goal に無い')
  const h = toCheck(s)
  assert.equal(record(s, h).output.test_design?.findings, 1)
  assert.deepEqual(next(s).open_findings.map((f) => f.claim), ['U1 の分け方 n: range の quote が G1 の出典に無い'])

  const ok = setup(t)
  putTestDesign(ok.state, { units: [{
    partitions: [{ name: 'n', spec_id: 'G1', values: ['0', '1'], range: { type: 'count', min: 1, max: null, quote: '機能 A が動く' } }],
    cases: [caseOf(1, { spec_ids: ['G1'], covers: ['n=0', 'n=1'] })],
  }] })
  assert.equal(record(ok, toCheck(ok)).output.test_design?.findings, 0)
})

test('test_design: 単位の covers が goal の制約だけを挙げる設計は、仕様の ID が無くても指摘 0 件で手 2 の LLM まで進む', (t) => {
  const s = setup(t)
  const goal = path.join(s.state, 'out/goal/goal.json')
  const g = JSON.parse(readFileSync(goal, 'utf8'))
  writeFileSync(goal, JSON.stringify({ ...g, constraints: [{ id: 'D1', text: '外部の通信をしない', cites: g.goal[0].cites }] }))
  putTestDesign(s.state, { units: [{ covers: ['D1'], cases: [caseOf(1, { spec_ids: ['D1'] })] }] })
  const h = toCheck(s)
  assert.deepEqual(record(s, h).output.test_design, { findings: 0, spec_ids: [] })
  const llm = throughComputed(() => next(s), (x) => completeHand(s, x))
  assert.deepEqual([llm.stage, llm.round, llm.hand, llm.method], ['test', 1, 2, 'llm'])
})

test('test_design: 呼び手の --findings-file を拒み、手を確定させない', (t) => {
  const s = setup(t)
  const h = toCheck(s)
  const empty = path.join(s.dir, 'empty.json')
  writeFileSync(empty, '[]')
  const rej = record(s, h, ['--findings-file', empty])
  assert.equal(rej.code, 2, JSON.stringify(rej.output))
  assert.match(rej.output.error, /test_design の指摘は loom が対象と証拠から計算する/)
  assert.equal(next(s).subject, h.subject)
})

const BROKEN = {
  '契約が無い': (file) => rmSync(file),
  '契約が JSON として壊れている': (file) => writeFileSync(file, '{'),
  '単位に cases が無い': (file, data) => writeFileSync(file, JSON.stringify({ ...data, units: data.units.map(({ cases: _c, ...u }) => u) })),
}
for (const [name, breakIt] of Object.entries(BROKEN)) {
  test(`test_design: ${name}と、record-hand は指摘 0 件とせずに拒み、next は落ちずに同じ手を返し、直せば確定できる`, (t) => {
    const s = setup(t)
    const h = toCheck(s)
    const { file, data } = putTestDesign(s.state)
    breakIt(file, data)
    const again = next(s)
    assert.deepEqual([again.hand, again.check], [2, 'test_design'], JSON.stringify(again))
    const rec = record(s, again)
    assert.equal(rec.code, 2, JSON.stringify(rec.output))
    // 契約を理由に拒む（--findings-file が無いことが理由でない）。
    assert.match(rec.output.error, /design\.json|TEST_DESIGN|テストの設計/)
    assert.doesNotMatch(rec.output.error, /--findings-file/)
    assert.equal(readFindings(s.state).length, 0)
    putTestDesign(s.state)
    assert.equal(record(s, next(s)).code, 0)
    assert.notEqual(next(s).check, h.check)
  })
}

test('test_design: 仕様に ID の宣言行が無ければ、対応が未検査だと notes に開示し、止めない', (t) => {
  const s = setup(t)
  const rec = record(s, toCheck(s))
  assert.equal(rec.code, 0, JSON.stringify(rec.output))
  assert.deepEqual(rec.output.test_design, { findings: 0, spec_ids: [] })
  assert.ok(notesOf(s).includes('テストの設計の照合（test_design）は仕様の ID との対応が未検査: 仕様に ID の宣言行が無い'), JSON.stringify(notesOf(s)))
  assert.deepEqual([next(s).round, next(s).hand], [1, 2])
})

test('test_design: 契約の version が変わると、確定した test_design の手が検査の版の違いで流れ直る', (t) => {
  const s = setup(t)
  const h = toCheck(s)
  completeHand(s, h)
  assert.notEqual(next(s).check, 'test_design')
  putTestDesign(s.state, { version: 'td-v2' })
  const again = next(s)
  assert.deepEqual([again.round, again.hand, again.check], [1, 2, 'test_design'])
  assert.notEqual(again.subject, h.subject)
  assert.notEqual(again.versions.check, h.versions.check)
  assert.equal(again.versions.target, h.versions.target)
})

test('check-spec の形（path null の指摘を含む）を impl の手 2（design_spec）の --findings-file に渡すと、loom の指摘の契約を通って記録される', (t) => {
  const s = setup(t)
  const spec = path.join(s.dir, 'spec-items.md')
  writeFileSync(spec, '#### SP-ADD-001 加算\n')
  const f = designSpecFindings({ units: [{ id: 'U1', covers: ['SP-OLD-9'] }] }, specIdsOf([spec]))
  assert.ok(f.some((x) => x.path === null))
  const out = path.join(s.dir, 'design_spec.json')
  writeFileSync(out, JSON.stringify(f))
  let h = next(s)
  for (let i = 0; i < 20 && h.check !== 'design_spec'; i++) { completeHand(s, h); h = next(s) }
  assert.deepEqual([h.stage, h.hand, h.check], ['impl', 2, 'design_spec'])
  const rec = record(s, h, ['--findings-file', out])
  assert.equal(rec.code, 0, JSON.stringify(rec.output))
  const written = readFindings(s.state).find((x) => x.stage === 'impl' && x.data.check === 'design_spec').data.findings
  assert.deepEqual(written.map((x) => [x.claim, x.path]), f.map((x) => [x.claim, x.path]))
})
