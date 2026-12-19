// ledger の境界での記録のうち、生きた親の run の子として親の記録に足す行
// （U2 の仕様「持ち主ごとの記録の規則」の child、「試行の導き方」「手を足す口」「終わりの口」「呼び出しの枠」の子の束縛。
// 受け入れ U2A12（子）・U2A13・U2A18（子）・U2A21〜U2A23（子）・U2A26）。親は loom の own の run。
// 記録は親の rows.jsonl を node:fs で直に読んで照らす。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { LedgerError, openLedger } from './api.mjs'
import { frame, makeState, skillFile, tmpRoot, validStatus } from './test-harness.mjs'

// 置き場の根（LOOM_RUNS_ROOT）を一時ディレクトリに向け、本物のホームにも対象の repo にも書かない。境界は process.env を読む。
// ファイルの既定を先に向け（向け忘れた test の安全網）、各 test はその test の一時ディレクトリに向け直して終わりに戻す。
const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))
function useRunsRoot(t, root) {
  const T = path.join(root, 'runs-root')
  process.env.LOOM_RUNS_ROOT = T
  t.after(() => { process.env.LOOM_RUNS_ROOT = SAFE_ROOT })
  return T
}
// 仕様の共通の親: <根>/<repo の名前>-<sha256(realpath(<repo>/.git)) の 16 進の先頭 16 桁>。
const runsOf = (repo) => path.join(process.env.LOOM_RUNS_ROOT, `${path.basename(repo)}-${createHash('sha256').update(realpathSync(path.join(repo, '.git'))).digest('hex').slice(0, 16)}`)
// rows.jsonl をディレクトリに置き換える（在るのに読めも書けもしない記録の障害。U1 の分類では run_record_failed）。戻す関数を返す。
const breakRows = (dir) => {
  const f = path.join(dir, 'rows.jsonl')
  const keep = readFileSync(f)
  rmSync(f)
  mkdirSync(f)
  return () => { rmSync(f, { recursive: true, force: true }); writeFileSync(f, keep) }
}
const causeIs = (c) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra && e.extra.cause, c, `cause: ${e.message}`)
  return true
}
const rowsOf = (dir) => readFileSync(path.join(dir, 'rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const ledgerOf = (state, owner) => path.join(state, owner, 'ledger.json')

const ROW = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
function pendingOf(extra = {}) {
  return { call_id: 'c1', step: 'read', wave_id: 1, workers: [{ ...ROW }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }] }], next: null, claims: 0, submits: 1, accepted: 0, prev_submits: 0, hints: [], reported: [], ...extra }
}
const ARGV = { call: 'c1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }
const noIssues = () => []
const INGEST_HOOKS = Object.freeze({ validate: noIssues, progressOf: () => 'always', promote: () => {}, closeWave: () => {}, derive: () => {} })
const takeOf = (H, ids = ['t1']) => (D) => { D.taken = (D.taken || 0) + 1; return { tasks: ids.map((id) => ({ id, result_path: H.resultPath('c1', 'w1', id) })) } }
const START = (x = {}) => ({ kind: 'start', stage: 'goal', round: 1, subject: 'call:goal', state: 'started', ...x })

// 生きた loom の run（attempt を渡せば親の参照の今の試行に書く）と、その子の design の台帳を持つ黒板。
function childBoard(t, { attempt = 'A1' } = {}) {
  const root = tmpRoot(t)
  const state = makeState(root)
  useRunsRoot(t, root)
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  const H = (owner) => openLedger(skillFile(root, owner), state, { lockWaitMs: 50 })
  const loom = H('loom')
  loom.init(frame(), { repo })
  if (attempt !== null) loom.setAttempt(attempt)
  const self = readJson(path.join(state, 'out', 'run', 'self-loom.json'))
  const design = H('design')
  design.init(frame({ pending: pendingOf() }))
  return { root, state, repo, H, loom, design, loomId: self.run_id, loomDir: self.run_dir, rows: () => rowsOf(self.run_dir) }
}
const parentText = (state) => readFileSync(path.join(state, 'out', 'run', 'parent.json'), 'utf8')

test('U2C17: loom の parent.json の attempt_id が A1 の黒板で design の claim は、loom の rows.jsonl に attempt A1/c1・parent { run, attempt: A1 } の start の行を足し、自分の run を持たない', (t) => {
  const { state, design, loomId, rows } = childBoard(t)
  assert.equal(design.runBinding().mode, 'child')
  const out = design.claim(ARGV, { validate: noIssues, take: takeOf(design) })
  const s = rows().at(-1)
  assert.equal(s.kind, 'start')
  assert.equal(s.attempt, 'A1/c1')
  assert.equal(s.subject, 'w1:t1')
  assert.equal(s.state, 'claimed')
  assert.deepEqual(s.refs, [out.tasks[0].result_path])
  assert.deepEqual(s.parent, { run: loomId, attempt: 'A1' })
  assert.equal(existsSync(path.join(state, 'out', 'run', 'self-design.json')), false)
})

test('U2A12（子の submit と ingest）: 子の束縛の submit と ingest の行も、親の rows.jsonl に attempt A1/c1 と parent で足される', (t) => {
  const { root, design, loomId, rows } = childBoard(t)
  design.claim(ARGV, { validate: noIssues, take: takeOf(design) })
  writeFileSync(design.resultPath('c1', 'w1', 't1'), JSON.stringify({ ok: 1 }))
  design.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  const f = path.join(root, 'call-result.json')
  writeFileSync(f, JSON.stringify({ agents: [], tokens: 1 }))
  design.ingest({ call: 'c1', resultFile: f }, INGEST_HOOKS)
  const settles = rows().filter((r) => r.kind === 'settle')
  assert.deepEqual(settles.map((r) => [r.attempt, r.subject, r.state]), [['A1/c1', 'w1:t1', 'accepted'], ['A1/c1', 'call', 'closed']])
  for (const r of settles) assert.deepEqual(r.parent, { run: loomId, attempt: 'A1' })
})

test('U2C18: loom の parent.json の attempt_id が null の黒板で design の claim は、attempt -/c1・parent.attempt null の行を親に足す', (t) => {
  const { design, loomId, rows } = childBoard(t, { attempt: null })
  design.claim(ARGV, { validate: noIssues, take: takeOf(design) })
  const s = rows().at(-1)
  assert.equal(s.attempt, '-/c1')
  assert.deepEqual(s.parent, { run: loomId, attempt: null })
  assert.equal(rows().find((r) => r.kind === 'child').attempt, '-/design', '子の受付の行の attempt も -/ で始まる')
})

test('U2C23: 子の束縛で親の rows.jsonl がディレクトリ（記録の障害）だと claim は run_record_failed で台帳がそのまま。戻して流し直すと start の行がちょうど 1 件で台帳に取得が入る', (t) => {
  const { state, design, loomDir, rows } = childBoard(t)
  const ledgerBefore = readFileSync(ledgerOf(state, 'design'), 'utf8')
  const restore = breakRows(loomDir)
  assert.throws(() => design.claim(ARGV, { validate: noIssues, take: takeOf(design) }), causeIs('run_record_failed'))
  assert.equal(readFileSync(ledgerOf(state, 'design'), 'utf8'), ledgerBefore)
  restore()
  design.claim(ARGV, { validate: noIssues, take: takeOf(design) })
  assert.equal(rows().filter((r) => r.kind === 'start' && r.subject === 'w1:t1').length, 1)
  assert.equal(readJson(ledgerOf(state, 'design')).taken, 1)
})

const FORBIDDEN = [
  ['kind block', { kind: 'block', stage: 'goal', subject: 's', state: 'blocked' }],
  ['kind resume', { kind: 'resume', stage: 'goal', subject: 's', state: 'resumed' }],
  ['kind end', { kind: 'end', stage: 'goal', subject: 's', state: 'complete' }],
  ['kind wait', { kind: 'wait', stage: 'goal', subject: 's', state: 'needs_input' }],
  ['kind limit', { kind: 'limit', stage: 'goal', subject: 's', state: 'limit' }],
  ['kind accept', { kind: 'accept', stage: 'goal', subject: 's', state: 'accepted' }],
  ['attempt を持つ', START({ attempt: 'x' })],
  ['stage が無い', { kind: 'start', round: 1, subject: 'call:goal', state: 'started' }],
  ['subject が無い', { kind: 'start', stage: 'goal', round: 1, state: 'started' }],
]
for (const [what, row] of FORBIDDEN) {
  test(`U2C27（child・${what}）: 子の束縛の H.record は run_row_invalid の LedgerError で、親の rows.jsonl が変わらない`, (t) => {
    const { design, loomDir } = childBoard(t)
    assert.equal(design.runBinding().mode, 'child')
    const before = readFileSync(path.join(loomDir, 'rows.jsonl'), 'utf8')
    assert.throws(() => design.record(row), causeIs('run_row_invalid'))
    assert.equal(readFileSync(path.join(loomDir, 'rows.jsonl'), 'utf8'), before)
  })
}

test('U2C28（child）: 子の束縛の H.record は attempt <親の attempt_id>/goal:1:call:goal を返し、同じ手の 2 回目は足さない', (t) => {
  const { design, loomId, rows } = childBoard(t)
  const a = design.record(START())
  const b = design.record(START())
  assert.equal(a.attempt, 'A1/goal:1:call:goal')
  assert.equal(b.attempt, 'A1/goal:1:call:goal')
  assert.equal(a.recorded, true)
  assert.equal(b.duplicate, true)
  const s = rows().filter((r) => r.kind === 'start')
  assert.equal(s.length, 1)
  assert.equal(s[0].attempt, 'A1/goal:1:call:goal')
  assert.deepEqual(s[0].parent, { run: loomId, attempt: 'A1' })
})

test('U2C30: 子の束縛の H.setAttempt は parent.json を変えず、H.unsettled は親の今の試行（A1/ で始まる）の担当だけを返す', (t) => {
  const { state, loom, design } = childBoard(t)
  design.record(START({ subject: 'x:1' }))
  loom.setAttempt('A2')
  design.record(START({ subject: 'x:2' }))
  loom.setAttempt('A1')
  const before = parentText(state)
  design.setAttempt('Z')
  assert.equal(parentText(state), before)
  const u = design.unsettled()
  assert.deepEqual(u.map((x) => [x.attempt, x.subject]), [['A1/goal:1:x:1', 'x:1']])
})

test('U2C35: 子の束縛の H.finish の needs_input と complete は、親の rows.jsonl に kind child・subject design:<stop>:<hash> の行を足し、end・wait・block・limit を足さず親を終えない', (t) => {
  const { loom, design, loomId, rows } = childBoard(t)
  const before = rows().filter((r) => ['end', 'wait', 'block', 'limit'].includes(r.kind)).length
  design.finish({ stop: 'needs_input', reasons: ['q'] })
  design.finish({ stop: 'complete' })
  const kids = rows().filter((r) => r.kind === 'child' && r.subject !== 'design:accept')
  assert.equal(kids.length, 2)
  assert.match(kids[0].subject, /^design:needs_input:[0-9a-f]{16}$/)
  assert.match(kids[1].subject, /^design:complete:[0-9a-f]{16}$/)
  for (const k of kids) {
    assert.equal(k.attempt, 'A1/design')
    assert.deepEqual(k.parent, { run: loomId, attempt: 'A1' })
  }
  assert.equal(kids[0].state, 'needs_input')
  assert.equal(kids[1].state, 'complete')
  assert.equal(rows().filter((r) => ['end', 'wait', 'block', 'limit'].includes(r.kind)).length, before)
  const b = loom.runBinding()
  assert.equal(b.ended, false)
  assert.equal(b.stopped, false)
  design.finish({ stop: 'complete' })
  assert.equal(rows().filter((r) => r.kind === 'child' && r.subject.startsWith('design:complete:')).length, 1, '同じ終わりの書き直しは足さない')
})

test('U2A26・U2A27（子）: 子の status の書き込み（stopped が complete）も親の rows.jsonl に子の終わりの行を足し、親に end を足さない', (t) => {
  const { design, rows } = childBoard(t)
  design.writeContract('status.json', validStatus({ stopped: { stop: 'complete', reasons: [] } }))
  const kids = rows().filter((r) => r.kind === 'child' && r.subject.startsWith('design:complete:'))
  assert.equal(kids.length, 1)
  assert.ok(kids[0].refs.includes('status:status.json'), JSON.stringify(kids[0].refs))
  assert.equal(rows().filter((r) => r.kind === 'end').length, 0)
})

test('X1-12: 親の run が終わった後の design の H.record は、終わった親に行を足さず、単独の自分の run を開いて記録する', (t) => {
  const { state, repo, loom, design, loomDir } = childBoard(t)
  loom.finish({ stop: 'complete' })
  const loomRows = readFileSync(path.join(loomDir, 'rows.jsonl'), 'utf8')
  const b = design.bindRun({})
  assert.equal(b.mode, 'self')
  design.record(START())
  assert.equal(readFileSync(path.join(loomDir, 'rows.jsonl'), 'utf8'), loomRows)
  const self = readJson(path.join(state, 'out', 'run', 'self-design.json'))
  assert.equal(path.dirname(self.run_dir), runsOf(repo))
  assert.equal(rowsOf(self.run_dir).at(-1).kind, 'start')
})
