// Issue #529: test と impl の手 1〜4 の依存（catalog の requires）と、test 先行・設計草稿先行で要る証拠が同じことを、本物の CLI で確かめる。
// 段を進める経路には、周の上限で軽い指摘を開示して合格させる single-hand の流れを使う（手 4 を流さずに段を越えるので、経路にだけ使い証拠にしない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findingsFile } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { initDesign, runDesign } from './helpers/loom-test-stage.mjs'
import { putTestDesign } from './helpers/test-design.mjs'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugins/loom/skills/loom/scripts/loom-cli.mjs')
function cli(...argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
  let output
  try { output = JSON.parse(r.stdout) } catch { output = { raw: r.stdout, stderr: r.stderr } }
  return { code: r.status, output }
}
function writeChild(state, owner, file, data) {
  const d = path.join(state, 'out', owner)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}
function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-dep-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state'); const repo = path.join(dir, 'repo'); const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const f = (p, text) => { writeFileSync(p, text); return p }
  const request = f(path.join(docs, 'request.md'), '足し算と名前を作る。\n')
  const goal = f(path.join(docs, 'goal.md'), 'G1: 足し算と名前が動く。\n')
  const spec = f(path.join(docs, 'spec.md'), '# Spec\nSPEC-1: add(1, 2) === 3\n')
  const testFile = f(path.join(repo, 'app.test.mjs'), 'assert.equal(add(1, 2), 3)\n')
  const implFile = f(path.join(repo, 'app.mjs'), 'export const add = (a, b) => a + b\n')
  const r = cli('init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', request, '--goal', goal, ...partsArgs(request),
    '--spec', spec, '--layer-files', JSON.stringify({ spec: [spec], test: [testFile], impl: [implFile] }))
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChild(state, 'goal', 'goal.json', {
    schema: 1, text: '足し算と名前を作る', version: 'gv1',
    goal: [{ id: 'G1', text: '足し算と名前がどちらも動く', cites: [{ source: 'request', quote: '足し算と名前を作る' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  })
  writeChild(state, 'goal', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request, goal }),
  })
  putGoalRequest(state, request)
  putTestDesign(state)
  assert.equal(cli('next', '--state', state).output.action, 'expand_todo')
  assert.equal(cli('expand-todo', '--state', state, '--skip', 'prd:x', '--skip', 'spec:x').code, 0)
  return { dir, state, repo, spec, testFile }
}
const CATALOG = path.resolve(path.dirname(CLI), 'playbook-catalog.mjs')
const catalog = (...argv) => JSON.parse(spawnSync(process.execPath, [CATALOG, ...argv], { encoding: 'utf8' }).stdout)
const empty = (s) => { const f = path.join(s.dir, 'empty.json'); writeFileSync(f, '[]'); return f }
const begin = (s, actor, ...extra) => cli('single-hand', 'begin', '--state', s.state, '--actor', actor, ...extra)
const record = (s, session, actor, ...extra) => cli('single-hand', 'record', '--state', s.state, '--session', session, '--actor', actor, ...extra)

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
const resume = (s, session) => cli('single-hand', 'resume', '--state', s.state, '--session', session)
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
const createHands = (stage) => catalog('lookup', '--schema', '1', '--playbook', 'create', '--stage', stage).stages[0].hands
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

// impl の設計（手 1 の書く先 out/design/design.json）を design で作る。設計草稿先行は test の段より先に、test 先行は impl の手 1 で作る。
async function makeDesign(s) {
  initDesign(s)
  // 単位はテストの設計の契約（putTestDesign の U1）のテストのファイルと goal の G1 に合わせる。
  const d = await runDesign(s, [{ U1: { covers: ['G1'], tests: ['src/u1.test.mjs'] }, U2: { covers: ['G1'] } }])
  assert.equal(d.stop.stop, 'complete', JSON.stringify(JSON.parse(readFileSync(path.join(s.state, 'out/design/status.json'), 'utf8')).events.filter((e) => e.kind === 'rejected_output').slice(0, 2)))
}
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
