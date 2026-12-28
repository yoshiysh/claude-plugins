// Issue #527: 外から 1 手ずつ流す single-hand（begin・record・resume）を、本物の CLI を別のプロセスで流して確かめる。
// 再起動は CLI のプロセスが毎回別であることで模す（台帳と runlog だけが手の状態を運ぶ）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findingsFile, openHandsOf, readSelfRun, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { classify } from '../plugins/loom/skills/loom/scripts/single-hand.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { caseOf, putTestDesign } from './helpers/test-design.mjs'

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
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-single-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const f = (p, text) => { writeFileSync(p, text); return p }
  const request = f(path.join(docs, 'request.md'), '機能 A を実装する。\n')
  const goal = f(path.join(docs, 'goal.md'), 'G1: 機能 A が仕様どおりに動く。\n')
  const spec = f(path.join(docs, 'spec.md'), '# Spec\nSPEC-1: add(1, 2) === 3\n')
  const testFile = f(path.join(repo, 'app.test.mjs'), 'assert.equal(add(1, 2), 3)\n')
  const implFile = f(path.join(repo, 'app.mjs'), 'export const add = (a, b) => a + b\n')
  const r = cli('init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', request, '--goal', goal, ...partsArgs(request),
    '--spec', spec, '--layer-files', JSON.stringify({ spec: [spec], test: [testFile], impl: [implFile] }))
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChild(state, 'goal', 'goal.json', {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  })
  writeChild(state, 'goal', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request, goal }),
  })
  putGoalRequest(state, request)
  putTestDesign(state)
  assert.equal(cli('next', '--state', state).output.action, 'expand_todo')
  const exp = cli('expand-todo', '--state', state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う')
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return { dir, state, spec, testFile }
}

const rowsOf = (state) => readSelfRun(state, 'loom').run.rows
const begin = (s, actor, ...extra) => cli('single-hand', 'begin', '--state', s.state, '--actor', actor, ...extra)
const record = (s, session, actor, ...extra) => cli('single-hand', 'record', '--state', s.state, '--session', session, '--actor', actor, ...extra)
const advance = (s) => cli('next', '--state', s.state, '--advance-only')
const resume = (s, session) => cli('single-hand', 'resume', '--state', s.state, '--session', session)

test('begin は next と同じ手を 1 つだけ開始し、周を進めず、同じ担い手の再送で開始の行を増やさない', (t) => {
  const s = setup(t)
  const before = rowsOf(s.state).filter((r) => r.kind === 'start').length
  const b1 = begin(s, 'maker-a')
  assert.equal(b1.code, 0, JSON.stringify(b1))
  assert.equal(b1.output.class, 'ok')
  assert.equal(b1.output.action, 'hand')
  assert.deepEqual([b1.output.stage, b1.output.entry, b1.output.round, b1.output.hand, b1.output.subkind], ['test', 1, 1, 1, 'design'])
  const starts = rowsOf(s.state).filter((r) => r.kind === 'start')
  assert.equal(starts.length, before + 1)
  assert.ok(starts.at(-1).refs.includes(`single:${b1.output.session}`))
  assert.ok(starts.at(-1).refs.includes('actor:maker-a'))
  assert.equal(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'in_progress')

  const again = begin(s, 'maker-a')
  assert.equal(again.code, 0)
  assert.equal(again.output.replay, true)
  assert.equal(again.output.session, b1.output.session)
  assert.equal(b1.output.attempt, starts.at(-1).attempt)
  assert.deepEqual(again.output.inputs, b1.output.inputs)
  assert.equal(rowsOf(s.state).filter((r) => r.kind === 'start').length, before + 1, '再送で開始の行を足さない')

  const other = begin(s, 'maker-b')
  assert.equal(other.code, 2)
  assert.equal(other.output.reason, 'conflict')
  const wrong = begin(s, 'maker-a', '--hand', '3')
  assert.equal(wrong.code, 2)
  assert.equal(wrong.output.reason, 'mismatch')
})

test('record は record-hand の検査で確定し、同じ入力の再送は同じ結果を返して行を増やさず、違う入力は拒む。再起動後の resume と begin は完了した手を流し直さない', (t) => {
  const s = setup(t)
  const b = begin(s, 'maker-a').output
  const resumed = resume(s, b.session)
  assert.equal(resumed.output.state, 'begun')
  assert.equal(resumed.output.hand, 1)

  const wrongActor = record(s, b.session, 'maker-b')
  assert.equal(wrongActor.output.reason, 'conflict')
  const r1 = record(s, b.session, 'maker-a')
  assert.equal(r1.code, 0, JSON.stringify(r1))
  assert.equal(r1.output.class, 'ok')
  assert.equal(r1.output.hand, 1)
  const settles = () => rowsOf(s.state).filter((r) => r.kind === 'settle' && r.refs.includes(`single:${b.session}`))
  assert.equal(settles().length, 1)

  const dup = record(s, b.session, 'maker-a')
  assert.equal(dup.code, 0, JSON.stringify(dup))
  assert.equal(dup.output.replay, true)
  assert.deepEqual(dup.output.versions, r1.output.versions)
  assert.equal(settles().length, 1, '再送で確定の行を足さない')

  const diff = record(s, b.session, 'maker-a', '--reason', '別の入力')
  assert.equal(diff.code, 2)
  assert.equal(diff.output.reason, 'conflict')

  // 別のプロセス（再起動）から: resume は確定済みを返し、同じ手を begin し直さない（次の手が決まる）。
  assert.equal(resume(s, b.session).output.state, 'recorded')
  const next = begin(s, 'checker-c')
  assert.equal(next.code, 0, JSON.stringify(next))
  assert.equal(next.output.hand, 2)
  assert.notEqual(next.output.session, b.session)
  assert.equal(rowsOf(s.state).filter((r) => r.kind === 'start' && r.refs.includes(`single:${b.session}`)).length, 1)
  assert.equal(cli('single-hand', 'resume', '--state', s.state, '--session', 'nope').output.reason, 'not_found')
})

test('検査の手は作り手と同じ担い手を拒み、別の担い手を受ける。指摘の重い確定は counterexample に分ける', (t) => {
  const kind = { name: 'kind', spec_id: 'G1', values: ['新規', '更新'], range: null }
  const s2 = setup(t)
  putTestDesign(s2.state, { units: [{ partitions: [kind], cases: [caseOf(1, { spec_ids: ['G1'], covers: ['kind=新規'] })] }] })
  const m = begin(s2, 'maker-a').output
  assert.equal(record(s2, m.session, 'maker-a').code, 0)
  const startsBefore = rowsOf(s2.state).filter((r) => r.kind === 'start').length
  const selfAudit = begin(s2, 'maker-a')
  assert.equal(selfAudit.code, 2, JSON.stringify(selfAudit))
  assert.equal(selfAudit.output.reason, 'self_audit')
  assert.equal(selfAudit.output.class, 'refused')
  assert.equal(rowsOf(s2.state).filter((r) => r.kind === 'start').length, startsBefore, '拒んだ begin は開始の行を書かない')
  // 別の担い手が開始した検査の手を、作り手が記録することもできない（担い手は開始に結ぶ）。
  const c = begin(s2, 'checker-b').output
  assert.equal(c.hand, 2)
  assert.equal(c.check, 'test_design')
  assert.equal(record(s2, c.session, 'maker-a').output.reason, 'conflict')

  const s3 = setup(t)
  putTestDesign(s3.state, { units: [{ partitions: [kind], cases: [caseOf(1, { spec_ids: ['G1'], covers: ['kind=新規'] })] }] })
  const m3 = begin(s3, 'maker-a').output
  assert.equal(record(s3, m3.session, 'maker-a').code, 0)
  const c3 = begin(s3, 'checker-b').output
  for (const flags of [['--check', 'other'], ['--method', 'llm'], ['--target-files', '[]'], ['--layer-files', '{}']]) {
    assert.equal(record(s3, c3.session, 'checker-b', ...flags).output.reason, 'mismatch')
  }
  const ok = record(s3, c3.session, 'checker-b')
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(ok.output.class, 'counterexample')
  assert.ok(ok.output.findings.length >= 1)
  for (const retry of [record(s3, c3.session, 'checker-b'), resume(s3, c3.session)]) {
    assert.equal(retry.output.class, 'counterexample')
    assert.deepEqual(retry.output.findings, ok.output.findings)
  }

  // 次は周の終わり（差し戻し）。single-hand は周を進めず、todo を変えない。
  const todoBefore = readTodo(s3.state)
  const re = begin(s3, 'maker-a')
  assert.equal(re.code, 2, JSON.stringify(re))
  assert.equal(re.output.reason, 'round_end_pending')
  assert.match(re.output.error, /next --advance-only/)
  assert.deepEqual(readTodo(s3.state), todoBefore)

  // 周の終わりだけを進めると、次の周の作る手と検査の手を続けて begin できる。
  const starts = () => rowsOf(s3.state).filter((r) => r.kind === 'start').length
  const startsAtEnd = starts()
  const advanced = advance(s3)
  assert.equal(advanced.code, 0, JSON.stringify(advanced))
  assert.deepEqual([advanced.output.action, advanced.output.stage, advanced.output.round, advanced.output.hand], ['advanced', 'test', 2, 1])
  assert.equal(starts(), startsAtEnd, '次の手を開始しない')
  assert.deepEqual(advance(s3).output, advanced.output, '流し直しても周を余分に進めない')
  const m4 = begin(s3, 'maker-a')
  assert.deepEqual([m4.code, m4.output.action, m4.output.round, m4.output.hand], [0, 'hand', 2, 1], JSON.stringify(m4))
  assert.equal(record(s3, m4.output.session, 'maker-a').code, 0)
  assert.equal(begin(s3, 'maker-a').output.reason, 'self_audit')
  const c4 = begin(s3, 'checker-b')
  assert.deepEqual([c4.code, c4.output.round, c4.output.hand], [0, 2, 2], JSON.stringify(c4))
})

test('--advance-only は合格した段の次の段を開始せずに返し、開示する指摘を台帳に残す', (t) => {
  const s = setup(t)
  const low = { id: 'F1', layer: 'test', severity: 'low', claim: '軽い指摘', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }
  let last
  // 検査ごとに軽い指摘を 1 件出し続け、上限の周で開示して合格させる。
  for (let i = 0; i < 60; i++) {
    const b = begin(s, `a${i}`)
    if (b.output.reason === 'round_end_pending') {
      last = advance(s)
      assert.equal(last.output.action, 'advanced', JSON.stringify(last))
      if (last.output.stage !== 'test') break
      continue
    }
    assert.equal(b.code, 0, JSON.stringify(b))
    const h = b.output
    if (h.method === 'llm') {
      const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [low] }
      writeChild(s.state, 'audit/stages/test', findingsFile(doc), doc)
    }
    assert.equal(record(s, h.session, `a${i}`).code, 0)
  }
  assert.deepEqual([last.output.stage, last.output.round, last.output.hand], ['impl', 1, 1])
  assert.deepEqual(readTodo(s.state).items.filter((i) => ['test', 'impl'].includes(i.stage)).map((i) => i.state), ['passed', 'pending'])
  const { disclosed_findings: disclosed } = JSON.parse(readFileSync(path.join(s.state, 'loom', 'ledger.json'), 'utf8'))
  assert.ok(disclosed.length > 0, '開始せずに返すときも、合格で開示する指摘を保存する')
  assert.equal(begin(s, 'maker-z').output.stage, 'impl')
})

test('--advance-only は開いている手を開始し直さず、goal の確定前は拒む', (t) => {
  const s = setup(t)
  const b = begin(s, 'maker-a').output
  const before = rowsOf(s.state)
  assert.deepEqual([advance(s).output.action, advance(s).output.hand], ['advanced', 1])
  assert.deepEqual(rowsOf(s.state), before)
  assert.equal(record(s, b.session, 'maker-a').code, 0)

  const g = setup(t)
  rmSync(path.join(g.state, 'out', 'goal', 'goal.json'))
  const rows = rowsOf(g.state)
  assert.equal(advance(g).code, 2)
  assert.deepEqual(rowsOf(g.state), rows)
})

test('--advance-only も停止を通常の next と同じ形で返し、停止を解いた後は同じ会話を続けられる', (t) => {
  const s = setup(t)
  const b = begin(s, 'maker-a').output
  cli('config', '--state', s.state, '--max-agents-total', '1')
  const stopped = advance(s).output
  assert.equal(stopped.stop, 'limit')
  assert.deepEqual(cli('next', '--state', s.state).output, stopped)
  cli('config', '--state', s.state, '--max-agents-total', '400')
  assert.equal(begin(s, 'maker-a').output.session, b.session)
  assert.equal(record(s, b.session, 'maker-a').code, 0)
})

test('通常の next が開始し直した試行は、begin をし直せと案内しない', (t) => {
  const s = setup(t)
  const b = begin(s, 'maker-a').output
  // 停止を挟むと、next は同じ手の開始の行を足す（停止が無ければ再送として足さない）。
  cli('config', '--state', s.state, '--max-agents-total', '1')
  assert.equal(cli('next', '--state', s.state).output.stop, 'limit')
  cli('config', '--state', s.state, '--max-agents-total', '400')
  assert.equal(cli('next', '--state', s.state).output.action, 'hand')
  for (const r of [begin(s, 'maker-a'), record(s, b.session, 'maker-a')]) {
    assert.equal(r.output.reason, 'superseded')
    assert.doesNotMatch(r.output.error, /begin し直/)
    assert.match(r.output.error, /通常の口で進めるか、record-hand --cancel/)
  }
})

test('begin の途中の中断（開始の行だけが残った状態）からの再送は、今の試行と todo を書き直す', (t) => {
  const s = setup(t)
  const parentFile = path.join(s.state, 'out', 'run', 'parent.json')
  const parentBefore = readFileSync(parentFile, 'utf8')
  const todoBefore = readTodo(s.state)
  const b = begin(s, 'maker-a').output
  writeFileSync(parentFile, parentBefore)
  writeChild(s.state, 'loom', `todo-${todoBefore.run}.json`, todoBefore)
  assert.notEqual(JSON.parse(parentBefore).attempt_id, b.attempt)
  assert.equal(begin(s, 'maker-a').output.replay, true)
  assert.equal(JSON.parse(readFileSync(parentFile, 'utf8')).attempt_id, b.attempt)
  assert.equal(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'in_progress')
  assert.equal(openHandsOf(rowsOf(s.state)).length, 1)
})

test('開始の後に照らす先が変わった手は stale として拒み、lock が取れなければ infra_error、取消は stop に分ける', (t) => {
  const s = setup(t)
  // 作る手: 開始の後に照らす先（仕様）が変わると記録しない。
  const h1 = begin(s, 'maker-a').output
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\nSPEC-2: add(0, 0) === 0\n')
  assert.equal(resume(s, h1.session).output.state, 'stale')
  assert.equal(begin(s, 'maker-a').output.reason, 'stale')
  const staleMaker = record(s, h1.session, 'maker-a')
  assert.equal(staleMaker.code, 2, JSON.stringify(staleMaker))
  assert.equal(staleMaker.output.reason, 'stale')
  assert.equal(rowsOf(s.state).filter((r) => r.kind === 'settle' && r.refs.includes(`single:${h1.session}`)).length, 0)
  // 照らす先を戻せば同じ会話を記録できる。
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  assert.equal(record(s, h1.session, 'maker-a').code, 0)
  // 検査の手: 開始の後に仕様が変わると記録しない。
  const h2 = begin(s, 'checker-b').output
  writeFileSync(s.spec, '# Spec\nSPEC-1: changed\n')
  const staleCheck = record(s, h2.session, 'checker-b')
  assert.equal(staleCheck.code, 2, JSON.stringify(staleCheck))
  assert.equal(staleCheck.output.reason, 'stale')

  const lockDirs = readdirSync(path.join(s.state)).filter((d) => !d.startsWith('.'))
  assert.ok(lockDirs.includes('loom'))
  writeFileSync(path.join(s.state, 'loom', 'ledger.lock'), String(process.pid))
  const busy = begin(s, 'maker-a')
  assert.equal(busy.code, 3, JSON.stringify(busy))
  assert.equal(busy.output.class, 'infra_error')
  rmSync(path.join(s.state, 'loom', 'ledger.lock'))

  assert.equal(cli('record-hand', '--state', s.state, '--cancel', '--reason', '利用者が止めた').code, 0)
  const ended = begin(s, 'maker-a')
  assert.equal(ended.code, 0, JSON.stringify(ended))
  assert.equal(ended.output.class, 'stop')
})

test('classify: 問い・基盤の失敗・明示の停止・反例・通常を分ける', () => {
  assert.equal(classify({ stop: 'blocked', questions: [{ id: 'Q1' }] }), 'question')
  assert.equal(classify({ stop: 'blocked', cause: 'board_inconsistent' }), 'infra_error')
  assert.equal(classify({ stop: 'cancelled' }), 'stop')
  assert.equal(classify({ ok: true }, [{ severity: 'HIGH' }]), 'counterexample')
  assert.equal(classify({ ok: true }, [{ severity: 'low' }]), 'ok')
})

test('通常の口で確定した試行を外から二重に記録できない', (t) => {
  const s = setup(t)
  const b = begin(s, 'writer').output
  const r = cli('record-hand', '--state', s.state, '--stage', 'test', '--hand', '1', '--subkind', 'design')
  assert.equal(r.code, 0)
  assert.equal(record(s, b.session, 'writer').output.reason, 'superseded')
  assert.equal(rowsOf(s.state).filter((r) => r.kind === 'settle' && r.attempt === b.attempt).length, 1)
})

test('生成の完了後に別プロセスから復元しても手3を再発行しない', (t) => {
  const s = setup(t)
  for (const [actor, subkind] of [['writer', 'design'], ['checker', 'machine:test_design'], ['checker', 'machine:design_trace'], ['checker', 'llm:audit'], ['generator', 'generate']]) {
    const b = begin(s, actor, '--subkind', subkind)
    assert.equal(b.code, 0, JSON.stringify(b))
    const h = b.output
    if (h.method === 'llm') {
      const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [] }
      writeChild(s.state, 'audit/stages/test', findingsFile(doc), doc)
    }
    const r = record(s, h.session, actor)
    assert.equal(r.output.class, 'ok', JSON.stringify(r))
    if (h.hand === 3) {
      assert.equal(resume(s, h.session).output.state, 'recorded')
      assert.equal(record(s, h.session, actor).output.replay, true)
      assert.equal(begin(s, actor, '--hand', '3').output.reason, 'mismatch')
      assert.equal(begin(s, actor).output.reason, 'self_audit')
      assert.equal(begin(s, 'reviewer').output.hand, 4)
      assert.equal(rowsOf(s.state).filter((row) => row.kind === 'start' && row.attempt === h.attempt).length, 1)
    }
  }
})
