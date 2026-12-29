// Issue #529: test と impl の手 1〜4 の依存（catalog の requires）と、test 先行・設計草稿先行で要る証拠が同じことを、本物の CLI で確かめる。
// 段を進める経路には、周の上限で軽い指摘を開示して合格させる single-hand の流れを使う（手 4 を流さずに段を越えるので、経路にだけ使い証拠にしない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { findingsFile } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { CLI, begin, cli, record, resume, setup, writeChild } from './helpers/loom-single-hand.mjs'
import { designCli, initDesign, runDesign } from './helpers/loom-test-stage.mjs'
import { putTestDesign } from './helpers/test-design.mjs'

const CATALOG = path.join(path.dirname(CLI), 'playbook-catalog.mjs')
const catalog = (...argv) => JSON.parse(spawnSync(process.execPath, [CATALOG, ...argv], { encoding: 'utf8' }).stdout)
const empty = (s) => { const f = path.join(s.dir, 'empty.json'); writeFileSync(f, '[]'); return f }

const low = (s) => ({ id: 'F1', layer: 'test', severity: 'low', claim: '軽い指摘', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' })
function toImpl(s) {
  for (let i = 0; i < 80; i++) {
    const b = begin(s, `t${i}`)
    if (b.output.reason === 'round_end_pending') { const a = cli('next', '--state', s.state, '--advance-only'); if (a.output.stage === 'impl') return a.output; continue }
    assert.equal(b.code, 0, JSON.stringify(b))
    const h = b.output
    if (h.method === 'llm') {
      const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [low(s)] }
      writeChild(s.state, 'audit/stages/test', findingsFile(doc), doc)
    }
    assert.equal(record(s, h.session, `t${i}`).code, 0)
  }
  assert.fail('impl に届かない')
}
// loom が計算する検査と、verify が記録を書く検査には指摘を渡さない。
const NO_FINDINGS_FILE = ['case_coverage', 'test_design', 'design_trace', 'goal_coverage', 'before', 'full', 'repro']
const llmRecord = (s, h, findings = []) => {
  const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings }
  writeChild(s.state, `audit/stages/${h.stage}`, findingsFile(doc), doc)
}
// 手を確定する。指摘を受ける機械の検査には指摘 0 件を渡す。
function settle(s, h, actor) {
  if (h.method === 'llm') llmRecord(s, h)
  const extra = h.method === 'machine' && !NO_FINDINGS_FILE.includes(h.check) ? ['--findings-file', empty(s)] : []
  return record(s, h.session, actor, ...extra)
}
const createHands = (stage, ...extra) => catalog('lookup', '--schema', '1', '--playbook', 'create', '--stage', stage, ...extra).stages[0].hands
  .map((h) => [h.hand, h.subkind, h.requires])

test('catalog: test と impl の検査の手は、仕様だけ・テストの設計・テストの実行のどれが要るかを示し、他の段は null', () => {
  assert.deepEqual(createHands('test'), [
    [1, 'design', null],
    [2, 'machine:test_design', 'spec'], [2, 'machine:design_trace', 'spec'], [2, 'llm:audit', 'spec'],
    [3, 'generate', null],
    [4, 'machine:test_ownership', 'test_design'], [4, 'machine:before', 'test_run'], [4, 'llm:audit', 'test_run'], [4, 'machine:repro', 'test_run'],
  ])
  assert.deepEqual(createHands('impl'), [
    [1, 'design', null],
    [2, 'machine:design_spec', 'spec'], [2, 'machine:design_trace', 'spec'], [2, 'llm:audit', 'spec'],
    [3, 'generate', null],
    [4, 'machine:impl_ownership', 'test_design'], [4, 'machine:full', 'test_run'], [4, 'llm:audit', 'test_design'], [4, 'machine:repro', 'test_run'],
    [4, 'machine:goal_coverage', 'test_design'],
  ])
  for (const stage of ['prd', 'spec']) assert.ok(createHands(stage).every(([, , r]) => r === null), stage)
})

test('catalog: 段を外した照会の requires は、黒板に無い層を求めず、goal_coverage は同じ手 4 の LLM に合わせる', () => {
  const hand4 = (...argv) => Object.fromEntries(createHands(...argv).filter(([hand]) => hand === 4).map(([, subkind, r]) => [subkind, r]))
  // test を外し、テストが黒板にも無い run には、照らすテストの設計もファイルも無い。
  const noTest = hand4('impl', '--skip', 'test:x')
  assert.deepEqual(noTest, { 'machine:impl_ownership': 'spec', 'machine:full': 'test_run', 'llm:audit': 'spec', 'machine:repro': 'test_run', 'machine:goal_coverage': 'spec' })
  // 段を外しても、既存のテストが黒板に在れば照らす。
  const given = hand4('impl', '--skip', 'test:x', '--have', 'test')
  assert.deepEqual([given['machine:impl_ownership'], given['llm:audit'], given['machine:goal_coverage']], ['test_design', 'test_design', 'test_design'])
  const lastTest = hand4('test', '--skip', 'impl:x')
  assert.deepEqual([lastTest['llm:audit'], lastTest['machine:goal_coverage']], ['test_run', 'test_run'])
})

// impl の設計（手 1 の書く先 out/design/design.json）を design で作る。設計草稿先行は test の段より先に、test 先行は impl の手 1 で作る。
async function makeDesign(s) {
  initDesign(s)
  // 単位はテストの設計の契約（putTestDesign の U1）のテストのファイルと goal の G1 に合わせる。
  const d = await runDesign(s, [{ U1: { covers: ['G1'], tests: ['src/u1.test.mjs'] }, U2: { covers: ['G1'] } }])
  assert.equal(d.stop.stop, 'complete', JSON.stringify(JSON.parse(readFileSync(path.join(s.state, 'out/design/status.json'), 'utf8')).events.filter((e) => e.kind === 'rejected_output').slice(0, 2)))
}
test('テストの設計より先に作った草稿は、後のテストの設計と割り当てが合わなければ、design の next が complete を返さず方式設計へ戻す', async (t) => {
  const s = setup(t)
  const contract = path.join(s.state, 'out/test/design.json')
  rmSync(contract)
  initDesign(s)
  const units = { U1: { covers: ['G1'], tests: ['src/u1.test.mjs'] }, U2: { covers: ['G1'], tests: ['src/u2.test.mjs'] } }
  const d = await runDesign(s, [units])
  assert.equal(d.stop.stop, 'complete', JSON.stringify(d.submits.map((x) => x.problems ?? x)))
  putTestDesign(s.state, { units: [{}, {}] })
  assert.equal(designCli('next', '--state', s.state).stop, 'complete', '割り当てが合えば草稿のまま続けられる')
  putTestDesign(s.state, { version: 'td-v2', units: [{}, { tests: ['src/other.test.mjs'] }] })
  const again = designCli('next', '--state', s.state)
  assert.deepEqual([again.stop, again.step], [undefined, 'arch'], JSON.stringify(again))
})

async function implHand2(draft, t) {
  const s = setup(t)
  if (draft) await makeDesign(s)
  toImpl(s)
  if (!draft) await makeDesign(s)
  const h1 = begin(s, 'designer').output
  assert.deepEqual([h1.stage, h1.hand], ['impl', 1])
  assert.equal(record(s, h1.session, 'designer').code, 0)
  // 草稿を作った手は、その草稿を確かめる手を担えない。
  const self = begin(s, 'designer')
  assert.deepEqual([self.code, self.output.reason], [2, 'self_audit'])
  const seen = []
  for (let i = 0; i < 8; i++) {
    const b = begin(s, `checker${i}`)
    if (b.code !== 0) { seen.push(['end', b.output.reason, b.output.error]); break }
    const r = settle(s, b.output, `checker${i}`)
    seen.push([b.output.hand, b.output.subkind, r.output.class, r.output.error ?? null])
    if (r.code !== 0) break
  }
  return seen
}

test('test 先行と設計草稿先行で、同じ手 2 を経て、before が無ければ実装の手 3 を開始できない', async (t) => {
  const testFirst = await implHand2(false, t)
  const draftFirst = await implHand2(true, t)
  assert.deepEqual(draftFirst, testFirst)
  const catalogHands = createHands('impl').map(([hand, subkind]) => [hand, subkind])
  assert.deepEqual(testFirst.slice(0, -1).map(([hand, subkind]) => [hand, subkind]), catalogHands.slice(1, 4))
  assert.deepEqual(testFirst.filter(([hand]) => hand === 2).map((x) => x[2]), ['ok', 'ok', 'ok'])
  assert.deepEqual(testFirst.at(-1).slice(0, 2), ['end', 'stale'])
  assert.match(testFirst.at(-1)[2], /before を確定する必要/)
  assert.match(testFirst.at(-1)[2], /通常の next と record-hand で続けるか、record-hand --cancel/, '続け方を示す')
})

test('テストの設計が変わると、それに依存する test の手 4 は使えなくなり手 2 から照らし直す。仕様だけに依存する impl の手 2 は残る', (t) => {
  const s = setup(t)
  let h
  for (let i = 0; i < 8; i++) {
    h = begin(s, `x${i}`).output
    if (h.hand === 4) break
    assert.equal(settle(s, h, `x${i}`).code, 0)
  }
  assert.deepEqual([h.check, resume(s, h.session).output.state], ['test_ownership', 'begun'])
  putTestDesign(s.state, { version: 'td-v2', units: [{ title: '変えた' }] })
  assert.equal(resume(s, h.session).output.state, 'superseded')
  const again = cli('next', '--state', s.state).output
  assert.deepEqual([again.stage, again.hand, again.check], ['test', 2, 'test_design'])

  const i = setup(t)
  toImpl(i)
  const d = begin(i, 'designer').output
  assert.equal(record(i, d.session, 'designer').code, 0)
  const c = begin(i, 'checker').output
  assert.equal(c.check, 'design_spec')
  putTestDesign(i.state, { version: 'td-v2', units: [{ title: '変えた' }] })
  assert.equal(resume(i, c.session).output.state, 'begun', 'テストの設計だけの変化では、仕様だけで確かめる手を失効させない')
  // テストのファイルは impl の照らす先（basis）に入るので、仕様だけで確かめる手も失効する（README の限界）。
  writeFileSync(i.testFile, 'assert.equal(add(2, 2), 4)\n')
  assert.equal(resume(i, c.session).output.state, 'stale')
})

test('before の記録の無い test の手 4 は確定できない', (t) => {
  const s = setup(t)
  let h
  let actor
  for (let i = 0; i < 9; i++) {
    actor = `x${i}`
    h = begin(s, actor).output
    if (h.check === 'before') break
    assert.equal(settle(s, h, actor).code, 0)
  }
  const r = record(s, h.session, actor)
  assert.deepEqual([r.code, r.output.reason, r.output.error], [2, 'mismatch', 'この検査の指摘記録が無い'])
})
