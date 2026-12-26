// ledger の境界での記録のうち、自分の run（own: loom・retro、self: 単独の単体スキル）に足す行
// （U2 の仕様「試行の導き方」「手を足す口」「終わりの口」「台帳の読み込みの失敗」「呼び出しの枠」。
// 受け入れ U2A12（単独）・U2A14〜U2A22・U2A24・U2A25・U2A27〜U2A29）。子の束縛は child-record.test.mjs。
// 記録は rows.jsonl を node:fs で直に読んで照らす。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { LedgerError, openLedger, readRun } from './api.mjs'
import { frame, makeState, skillFile, tmpRoot, validAuditStatus, validStatus } from './test-harness.mjs'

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
const rowsOf = (dir) => {
  assert.ok(dir, '自分の run の記録の場所が無い（out/run/self-<owner>.json が無い）')
  return readFileSync(path.join(dir, 'rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const ledgerOf = (state, owner) => path.join(state, owner, 'ledger.json')

const ROW = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
const ROW2 = { ...ROW, id: 'w2' }
function pendingOf(extra = {}) {
  return { call_id: 'c1', step: 'read', wave_id: 1, workers: [{ ...ROW }, { ...ROW2 }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }, { ...ROW2 }] }], next: null, claims: 0, submits: 1, accepted: 0, prev_submits: 0, hints: [], reported: [], ...extra }
}
const ARGV = { call: 'c1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }
const noIssues = () => []
const INGEST_HOOKS = Object.freeze({ validate: noIssues, progressOf: () => 'always', promote: () => {}, closeWave: () => {}, derive: () => {} })

// 単独（self）か own の run を持つ黒板。repo を渡さなければ記録の無い黒板（run_id null）。
function boardOf(t, owner, { repo = true, pending = pendingOf() } = {}) {
  const root = tmpRoot(t)
  const state = makeState(root)
  useRunsRoot(t, root)
  let r = null
  if (repo) {
    r = path.join(root, 'repo')
    mkdirSync(path.join(r, '.git'), { recursive: true })
  }
  const H = openLedger(skillFile(root, owner), state, { lockWaitMs: 50 })
  H.init(frame({ pending }), r ? { repo: r } : {})
  const self = existsSync(path.join(state, 'out', 'run', `self-${owner}.json`)) ? readJson(path.join(state, 'out', 'run', `self-${owner}.json`)) : null
  const dir = self && self.run_dir
  return { root, state, H, repo: r, dir, rows: () => rowsOf(dir), runId: self && self.run_id }
}
// claim の take: 担当 ids を tasks で返す（result_path は resultPath の path）。
const takeOf = (H, ids = ['t1'], worker = 'w1') => (D) => { D.taken = (D.taken || 0) + 1; return { tasks: ids.map((id) => ({ id, result_path: H.resultPath('c1', worker, id) })) } }
const writeResult = (H, task, v = { ok: 1 }, worker = 'w1') => { const f = H.resultPath('c1', worker, task); writeFileSync(f, JSON.stringify(v)); return f }
const callResult = (root) => { const f = path.join(root, 'call-result.json'); writeFileSync(f, JSON.stringify({ agents: [], tokens: 1 })); return f }
const START = (x = {}) => ({ kind: 'start', stage: 'goal', round: 1, subject: 'call:goal', state: 'started', ...x })
const hex16 = /^[0-9a-f]{16}$/

// ---------------- 呼び出しの枠（単独） ----------------

test('U2C16: 単独の design の run の claim・submit（受理）・ingest は、自分の rows.jsonl に attempt c1 の start・settle（accepted）・settle（call・closed）を足す', (t) => {
  const { root, H, rows, dir } = boardOf(t, 'design')
  assert.ok(dir, '単独の run が開いている')
  const out = H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  const rp = out.tasks[0].result_path
  const s = rows().at(-1)
  assert.deepEqual({ kind: s.kind, attempt: s.attempt, stage: s.stage, round: s.round, subject: s.subject, state: s.state, refs: s.refs, parent: s.parent },
    { kind: 'start', attempt: 'c1', stage: 'read', round: 1, subject: 'w1:t1', state: 'claimed', refs: [rp], parent: null })
  const f = writeResult(H, 't1')
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  const a = rows().at(-1)
  assert.deepEqual({ kind: a.kind, attempt: a.attempt, subject: a.subject, state: a.state, refs: a.refs, stage: a.stage }, { kind: 'settle', attempt: 'c1', subject: 'w1:t1', state: 'accepted', refs: [f], stage: 'read' })
  H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS)
  const c = rows().at(-1)
  assert.deepEqual({ kind: c.kind, attempt: c.attempt, subject: c.subject, state: c.state, refs: c.refs }, { kind: 'settle', attempt: 'c1', subject: 'call', state: 'closed', refs: [] })
  assert.deepEqual(H.unsettled(), [])
})

test('U2C19: 同じ claim を 2 回・同じ受理の submit を 2 回・閉じた後の ingest をもう 1 回流しても、start・settle・closed の行はそれぞれ 1 件', (t) => {
  const { root, H, rows } = boardOf(t, 'design')
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  writeResult(H, 't1')
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS)
  // 閉じた呼び出しの 2 度目の ingest は今の振る舞い（D1）どおり「既に閉じている」の LedgerError で、行を足さない。
  assert.throws(() => H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS), (e) => e instanceof LedgerError)
  const rs = rows()
  assert.equal(rs.filter((r) => r.kind === 'start' && r.subject === 'w1:t1').length, 1)
  assert.equal(rs.filter((r) => r.kind === 'settle' && r.subject === 'w1:t1').length, 1)
  assert.equal(rs.filter((r) => r.kind === 'settle' && r.subject === 'call').length, 1)
})

test('U2C20: 拒まれる submit の後に同じ担当の受理される submit を流すと、reject（rejected）と settle（accepted）の行が 1 件ずつ', (t) => {
  const { H, rows } = boardOf(t, 'design')
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  const f = writeResult(H, 't1', { bad: 1 })
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: false }) })
  writeResult(H, 't1', { good: 1 })
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
  const rs = rows().filter((r) => r.subject === 'w1:t1')
  const rej = rs.filter((r) => r.kind === 'reject')
  const acc = rs.filter((r) => r.kind === 'settle')
  assert.equal(rej.length, 1)
  assert.equal(rej[0].state, 'rejected')
  assert.deepEqual(rej[0].refs, [f])
  assert.equal(acc.length, 1)
  assert.equal(acc[0].state, 'accepted')
})

test('U2C21: 結果のファイルの無い submit は行を足さず、その担当は H.unsettled に残る', (t) => {
  const { H, rows } = boardOf(t, 'design')
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  const n = rows().length
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: false }) })
  assert.equal(rows().length, n)
  assert.deepEqual(H.unsettled().map((u) => [u.attempt, u.subject]), [['c1', 'w1:t1']])
})

test('U2C22: ingest は、start の行の後に結果のファイルが書かれた未確定の担当に recovered の settle を足し、結果の無い担当は未確定に残す', (t) => {
  const { root, H, rows } = boardOf(t, 'design')
  const out = H.claim(ARGV, { validate: noIssues, take: takeOf(H, ['t1', 't2']) })
  const f = writeResult(H, 't1')
  // Linux の mtime は粗い時計で、開始の行より前に見えうるので、後に固定する。
  const later = new Date(Date.now() + 1000)
  utimesSync(f, later, later)
  H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS)
  const rec = rows().filter((r) => r.kind === 'settle' && r.state === 'recovered')
  assert.equal(rec.length, 1)
  assert.equal(rec[0].subject, 'w1:t1')
  assert.equal(rec[0].attempt, 'c1')
  assert.deepEqual(rec[0].refs, [f])
  assert.equal(out.tasks[1].id, 't2')
  assert.deepEqual(H.unsettled().map((u) => u.subject), ['w1:t2'])
})

test('U2C62・U2A43: submit で拒まれた担当は、start の後に結果のファイルが書かれていても ingest の再開の確定で recovered にせず、readRun の unsettled に残す', (t) => {
  const { root, H, rows, dir } = boardOf(t, 'design')
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  writeResult(H, 't1', { bad: 1 })
  H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: false }) })
  assert.equal(rows().filter((r) => r.kind === 'reject' && r.subject === 'w1:t1').length, 1, '拒まれた行がある（前提）')
  H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS)
  assert.equal(rows().filter((r) => r.state === 'recovered').length, 0)
  assert.deepEqual(readRun(dir).unsettled.map((u) => u.subject), ['w1:t1'])
})

test('U2A17: start の行より前に書かれた結果のファイルでは recovered にしない', (t) => {
  const { root, H, rows } = boardOf(t, 'design')
  const f = writeResult(H, 't1')
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  // 結果のファイルの mtime を start の行より前にする。
  const old = new Date(Date.now() - 3600000)
  utimesSync(f, old, old)
  H.ingest({ call: 'c1', resultFile: callResult(root) }, INGEST_HOOKS)
  assert.equal(rows().filter((r) => r.state === 'recovered').length, 0)
  assert.deepEqual(H.unsettled().map((u) => u.subject), ['w1:t1'])
})

test('U2A18（own）: loom の run の rows.jsonl に追記できないと claim は run_record_failed で台帳が前のまま。直して流し直すと start の行がちょうど 1 件で台帳に取得が入る', (t) => {
  const { state, H, rows, dir } = boardOf(t, 'loom')
  const restore = breakRows(dir)
  const before = readFileSync(ledgerOf(state, 'loom'), 'utf8')
  assert.throws(() => H.claim(ARGV, { validate: noIssues, take: takeOf(H) }), causeIs('run_record_failed'))
  assert.equal(readFileSync(ledgerOf(state, 'loom'), 'utf8'), before)
  restore()
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  assert.equal(rows().filter((r) => r.kind === 'start' && r.subject === 'w1:t1').length, 1)
  assert.equal(readJson(ledgerOf(state, 'loom')).taken, 1)
})

test('U2C24: 単独の束縛で rows.jsonl がディレクトリ（記録の障害）のとき、claim・submit・ingest・H.record・H.finish・stopped の status の書き込みは投げず、返り値と台帳が記録の無い黒板と同じ', (t) => {
  const broken = boardOf(t, 'design')
  const plain = boardOf(t, 'design', { repo: false })
  assert.equal(broken.H.runBinding().mode, 'self')
  assert.ok(broken.H.runBinding().run_id, '壊す方は記録の場所を持つ')
  assert.equal(plain.H.runBinding().run_id, null, '比べる方は記録の無い黒板')
  breakRows(broken.dir)
  const ops = (b) => {
    const res = {}
    const c = b.H.claim(ARGV, { validate: noIssues, take: takeOf(b.H) })
    res.claim = c.tasks.map((x) => x.id)
    writeResult(b.H, 't1')
    res.submit = b.H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
    res.ingest = b.H.ingest({ call: 'c1', resultFile: callResult(b.root) }, INGEST_HOOKS).rev
    const r = b.H.record(START())
    res.record = { ok: r.ok, recorded: r.recorded, attempt: r.attempt }
    b.H.finish({ stop: 'blocked', reasons: ['x'] })
    b.H.writeContract('status.json', validStatus({ stopped: { stop: 'complete', reasons: [] } }))
    res.ledger = readJson(ledgerOf(b.state, 'design'))
    return res
  }
  const a = ops(broken)
  const b = ops(plain)
  // 自分の run の記録が読めない単独の束縛は記録無し（mode self・run_id null）として続くので、H.record も記録の無い黒板と同じ { ok: true, recorded: false }。
  assert.deepEqual(a, b)
  assert.deepEqual(a.record, { ok: true, recorded: false, attempt: 'goal:1:call:goal' })
  const bound = broken.H.runBinding()
  assert.equal(bound.mode, 'self')
  assert.equal(bound.run_id, null)
})

test('U2C46: claim の後に自分の rows.jsonl がディレクトリになった単独の design の run（parent.json は自分の run）では、H.bindRun・H.runBinding・submit・ingest・complete の status の書き込みが投げず、返り値と台帳が記録の無い黒板と同じ', (t) => {
  const broken = boardOf(t, 'design')
  const plain = boardOf(t, 'design', { repo: false })
  const before = (b) => b.H.claim(ARGV, { validate: noIssues, take: takeOf(b.H) }).tasks.map((x) => x.id)
  assert.deepEqual(before(broken), before(plain))
  breakRows(broken.dir)
  const ops = (b) => {
    const res = {}
    const bound = b.H.bindRun({})
    res.bind = { mode: bound.mode, run_id: bound.run_id }
    const rb = b.H.runBinding()
    res.binding = { mode: rb.mode, run_id: rb.run_id }
    writeResult(b.H, 't1')
    res.submit = b.H.submit({ call: 'c1', worker: 'w1', task: 't1' }, { validate: noIssues, accept: () => ({ ok: true }) })
    res.ingest = b.H.ingest({ call: 'c1', resultFile: callResult(b.root) }, INGEST_HOOKS).rev
    b.H.writeContract('status.json', validStatus({ stopped: { stop: 'complete', reasons: [] } }))
    res.ledger = readJson(ledgerOf(b.state, 'design'))
    return res
  }
  const a = ops(broken)
  assert.deepEqual(a, ops(plain))
  assert.deepEqual(a.binding, { mode: 'self', run_id: null })
})

test('U2C47: loom の run の rows.jsonl がディレクトリなら、loom の H.runBinding と H.record は run_record_failed で、rows.jsonl は変わらない', (t) => {
  const { H, dir } = boardOf(t, 'loom')
  breakRows(dir)
  assert.throws(() => H.runBinding(), causeIs('run_record_failed'))
  assert.throws(() => H.record(START()), causeIs('run_record_failed'))
  assert.deepEqual(readdirSync(path.join(dir, 'rows.jsonl')), [])
})

test('U2C44: 単独の goal の黒板で take が tasks を持たず単数の task を返す claim は、start（subject <worker>:T1・claimed・refs [result_path]）の行を 1 件足す', (t) => {
  const { H, rows } = boardOf(t, 'goal')
  const p = H.resultPath('c1', 'w1', 'T1')
  H.claim(ARGV, { validate: noIssues, take: () => ({ ok: true, task: { id: 'T1', query_cmd: 'q', result_path: p, submit_cmd: 's' } }) })
  const s = rows().filter((r) => r.kind === 'start')
  assert.equal(s.length, 1)
  assert.equal(s[0].subject, 'w1:T1')
  assert.equal(s[0].state, 'claimed')
  assert.deepEqual(s[0].refs, [p])
})

for (const [what, ret] of [['tasks が空', { ok: true, tasks: [] }], ['tasks も task も無い', { done: true }]]) {
  test(`U2C45（${what}）: claim は行を足さない`, (t) => {
    const { H, rows } = boardOf(t, 'goal')
    const n = rows().length
    H.claim(ARGV, { validate: noIssues, take: () => ret })
    assert.equal(rows().length, n)
  })
}

// ---------------- 手を足す口（H.record） ----------------

test('U2C25: own の run で H.finish({ stop: blocked }) の後の H.record の start の直前に resume の行が 1 行足される', (t) => {
  const { H, rows } = boardOf(t, 'loom')
  H.finish({ stop: 'blocked', reasons: ['r'] })
  H.record(START())
  const rs = rows()
  assert.deepEqual(rs.slice(-3).map((r) => r.kind), ['block', 'resume', 'start'])
  assert.equal(rs.filter((r) => r.kind === 'resume').length, 1)
  H.record(START({ subject: 'call:design', stage: 'design' }))
  assert.equal(rows().filter((r) => r.kind === 'resume').length, 1, '再開済みなら次の start の前に足さない')
})

test('U2C26: 停止の無い own の run と、rework・redo の行だけを足した own の run では、H.record の start の前に resume を足さない', (t) => {
  const a = boardOf(t, 'loom')
  a.H.record(START())
  assert.deepEqual(a.rows().map((r) => r.kind), ['accept', 'start'])
  const b = boardOf(t, 'loom')
  b.H.record({ kind: 'rework', stage: 'design', round: 1, subject: 'unit:U1', state: 'returned' })
  b.H.record({ kind: 'redo', stage: 'design', round: 1, subject: 'unit:U1', state: 'queued' })
  b.H.record(START())
  assert.deepEqual(b.rows().map((r) => r.kind), ['accept', 'rework', 'redo', 'start'])
})

test('U2A20: H.record の settle と reject の前には resume を足さない（再開の行は手を始めるときだけ）', (t) => {
  const { H, rows } = boardOf(t, 'loom')
  H.record(START())
  H.finish({ stop: 'needs_input', reasons: ['q'] })
  H.record({ kind: 'settle', stage: 'goal', round: 1, subject: 'call:goal', state: 'accepted', refs: ['status:goal'] })
  assert.equal(rows().filter((r) => r.kind === 'resume').length, 0)
})

const FORBIDDEN = [
  ['kind block', { kind: 'block', stage: 'goal', subject: 's', state: 'blocked' }],
  ['kind wait', { kind: 'wait', stage: 'goal', subject: 's', state: 'needs_input' }],
  ['kind limit', { kind: 'limit', stage: 'goal', subject: 's', state: 'limit' }],
  ['kind resume', { kind: 'resume', stage: 'goal', subject: 's', state: 'resumed' }],
  ['kind accept', { kind: 'accept', stage: 'goal', subject: 's', state: 'accepted' }],
  ['kind end', { kind: 'end', stage: 'goal', subject: 's', state: 'complete' }],
  ['attempt を持つ', START({ attempt: 'x' })],
  ['stage が無い', { kind: 'start', round: 1, subject: 'call:goal', state: 'started' }],
  ['subject が無い', { kind: 'start', stage: 'goal', round: 1, state: 'started' }],
]
for (const owner of ['loom', 'design']) {
  for (const [what, row] of FORBIDDEN) {
    test(`U2C27（${owner === 'loom' ? 'own' : 'self'}・${what}）: H.record は run_row_invalid の LedgerError で、rows.jsonl が変わらない`, (t) => {
      const { H, dir } = boardOf(t, owner)
      const before = readFileSync(path.join(dir, 'rows.jsonl'), 'utf8')
      assert.throws(() => H.record(row), causeIs('run_row_invalid'))
      assert.equal(readFileSync(path.join(dir, 'rows.jsonl'), 'utf8'), before)
    })
  }
}

test('U2C27（記録の無い self）: 記録の無い単独の束縛でも、呼び手の誤りの行は run_row_invalid で投げる', (t) => {
  const { H } = boardOf(t, 'design', { repo: false })
  assert.throws(() => H.record({ kind: 'start', round: 1, subject: 'x', state: 'started' }), causeIs('run_row_invalid'))
  assert.throws(() => H.record({ kind: 'block', stage: 'goal', subject: 's', state: 'blocked' }), causeIs('run_row_invalid'))
})

test('U2C28（own）: 同じ stage・round・subject の H.record を 2 回流すと、どちらも attempt goal:1:call:goal を返し、行は 1 件', (t) => {
  const { H, rows } = boardOf(t, 'loom')
  const a = H.record(START())
  const b = H.record(START())
  assert.equal(a.attempt, 'goal:1:call:goal')
  assert.equal(b.attempt, 'goal:1:call:goal')
  assert.equal(a.ok, true)
  assert.equal(a.recorded, true)
  assert.equal(a.duplicate, false)
  assert.equal(b.duplicate, true)
  assert.equal(b.seq, a.seq)
  assert.equal(rows().filter((r) => r.kind === 'start').length, 1)
  assert.equal(rows().at(-1).attempt, 'goal:1:call:goal')
  assert.equal(H.record(START({ round: null })).attempt, 'goal:-:call:goal', 'round が無ければ -')
})

// ---------------- 終わりの口（H.finish）と status の書き込み ----------------

test('U2C31: 単独の run の H.finish({ stop: complete }) を 2 回、続けて claim と H.record を流すと、end（complete）の行が 1 件で後の操作は行を足さず run を開かない', (t) => {
  const { H, rows, repo } = boardOf(t, 'design')
  H.finish({ stop: 'complete' })
  H.finish({ stop: 'complete' })
  const n = rows().length
  assert.equal(rows().filter((r) => r.kind === 'end' && r.state === 'complete').length, 1)
  H.claim(ARGV, { validate: noIssues, take: takeOf(H) })
  const r = H.record(START())
  assert.equal(r.ended, true)
  assert.equal(rows().length, n)
  assert.equal(readdirCount(runsOf(repo)), 1)
})

for (const stop of ['cancelled', 'failed']) {
  test(`U2C32（${stop}）: own の run の H.finish({ stop: ${stop} }) は kind end・state ${stop} の行を 1 件足す`, (t) => {
    const { H, rows } = boardOf(t, 'loom')
    H.finish({ stop, reasons: ['r'], refs: ['error:x'] })
    const ends = rows().filter((r) => r.kind === 'end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0].state, stop)
  })
}

test('U2C33: own の run の H.finish({ stop: needs_input }) を 2 回、start の行を挟んでもう 1 回流すと、wait の行は 2 件で 2 件目は resume の行の後', (t) => {
  const { H, rows } = boardOf(t, 'loom')
  H.finish({ stop: 'needs_input', reasons: ['q'] })
  H.finish({ stop: 'needs_input', reasons: ['q'] })
  assert.equal(rows().filter((r) => r.kind === 'wait').length, 1)
  H.record(START())
  H.finish({ stop: 'needs_input', reasons: ['q'] })
  const kinds = rows().map((r) => r.kind)
  assert.deepEqual(kinds, ['accept', 'wait', 'resume', 'start', 'wait'])
  const waits = rows().filter((r) => r.kind === 'wait')
  assert.equal(waits[0].subject, waits[1].subject, '同じ停止は同じ subject')
  assert.match(waits[0].subject, /^needs_input:[0-9a-f]{16}$/)
  assert.equal(waits[0].state, 'needs_input')
})

test('U2C34: self の run の H.finish の blocked と limit は、block と limit の行を 1 件ずつ、subject <stop>:<16 桁の 16 進> で足す', (t) => {
  const { H, rows } = boardOf(t, 'design')
  H.finish({ stop: 'blocked', reasons: ['b'], cause: 'c' })
  H.finish({ stop: 'limit', reasons: ['l'] })
  const b = rows().filter((r) => r.kind === 'block')
  const l = rows().filter((r) => r.kind === 'limit')
  assert.equal(b.length, 1)
  assert.equal(l.length, 1)
  const [bs, bh] = b[0].subject.split(':')
  assert.equal(bs, 'blocked')
  assert.match(bh, hex16)
  assert.match(l[0].subject, /^limit:[0-9a-f]{16}$/)
  assert.equal(b[0].state, 'blocked')
  assert.equal(rows().filter((r) => r.kind === 'end').length, 0, '停止は run を終えない')
})

test('U2A25: 理由の違う同じ stop は別の遷移（subject の hash が違う）として足される', (t) => {
  const { H, rows } = boardOf(t, 'design')
  H.finish({ stop: 'blocked', reasons: ['a'] })
  H.finish({ stop: 'blocked', reasons: ['b'] })
  assert.equal(new Set(rows().filter((r) => r.kind === 'block').map((r) => r.subject)).size, 2)
})

test('U2C36: 単独の design の run で stopped が complete の status.json を書くと保存の後に end の行が足され、stopped が null の status.json では行が足されない', (t) => {
  const a = boardOf(t, 'design')
  a.H.writeContract('status.json', validStatus({ stopped: { stop: 'complete', reasons: [] } }))
  assert.ok(existsSync(path.join(a.state, 'out', 'design', 'status.json')))
  const end = a.rows().filter((r) => r.kind === 'end')
  assert.equal(end.length, 1)
  assert.equal(end[0].state, 'complete')
  assert.ok(end[0].refs.includes('status:status.json'), JSON.stringify(end[0].refs))
  const b = boardOf(t, 'design')
  const n = b.rows().length
  b.H.writeContract('status.json', validStatus({ stopped: null, questions: [] }))
  assert.equal(b.rows().length, n)
})

test('U2C37: 単独の audit の run で stopped が needs_input の status-llm.json を書くと wait の行が 1 件足される', (t) => {
  const { H, rows } = boardOf(t, 'audit')
  H.writeContract('status-llm.json', validAuditStatus({ phase: 'llm' }))
  const w = rows().filter((r) => r.kind === 'wait')
  assert.equal(w.length, 1)
  assert.ok(w[0].refs.includes('status:status-llm.json'), JSON.stringify(w[0].refs))
})

test('U2A27: status の書き込みの停止の行は、同じ status の書き直しでは足されない', (t) => {
  const { H, rows } = boardOf(t, 'design')
  const st = validStatus({ stopped: { stop: 'blocked', reasons: ['x'], cause: 'c' } })
  H.writeContract('status.json', st)
  H.writeContract('status.json', st)
  assert.equal(rows().filter((r) => r.kind === 'block').length, 1)
})

const loomStatus = (stopped) => validStatus({ stopped, playbook: 'create', cycle_limit: 2, skills: [], unverified: [], notes: [] })
test('U2C38: loom の run の rows.jsonl に追記できないとき stopped が complete の status.json の書き込みは保存したまま run_record_failed で投げ、直して同じ status を書き直すと end の行がちょうど 1 件', (t) => {
  const { state, H, rows, dir } = boardOf(t, 'loom')
  const restore = breakRows(dir)
  const st = loomStatus({ stop: 'complete', reasons: [] })
  assert.throws(() => H.writeContract('status.json', st), causeIs('run_record_failed'))
  assert.deepEqual(readJson(path.join(state, 'out', 'loom', 'status.json')), st)
  restore()
  H.writeContract('status.json', st)
  assert.equal(rows().filter((r) => r.kind === 'end').length, 1)
  H.writeContract('status.json', st)
  assert.equal(rows().filter((r) => r.kind === 'end').length, 1)
})

// ---------------- 台帳の読み込みの失敗 ----------------

test('U2C39: loom の台帳を JSON でない中身にすると H.load は元の LedgerError を投げ、block（blocked）の行が足されて end は無く、直した後の H.record の start の前に resume が足される', (t) => {
  const { state, H, rows } = boardOf(t, 'loom')
  writeFileSync(ledgerOf(state, 'loom'), 'not json')
  assert.throws(() => H.load(noIssues), (e) => e instanceof LedgerError && /JSON/.test(e.message))
  const b = rows().filter((r) => r.kind === 'block')
  assert.equal(b.length, 1)
  assert.equal(b[0].state, 'blocked')
  assert.equal(rows().filter((r) => r.kind === 'end').length, 0)
  writeFileSync(ledgerOf(state, 'loom'), JSON.stringify(frame()))
  H.load(noIssues)
  H.record(START())
  assert.deepEqual(rows().slice(-2).map((r) => r.kind), ['resume', 'start'])
})

test('U2A29: H.loadOrNull と単独の束縛でも台帳の読み込みの失敗は block の行で、run を終えない', (t) => {
  const { state, H, rows } = boardOf(t, 'design')
  writeFileSync(ledgerOf(state, 'design'), '{')
  assert.throws(() => H.loadOrNull(noIssues), (e) => e instanceof LedgerError)
  assert.equal(rows().filter((r) => r.kind === 'block').length, 1)
  assert.equal(rows().filter((r) => r.kind === 'end').length, 0)
})

// ---------------- 小さな道具 ----------------

// 共通の親の直下の記録の場所（ディレクトリ）の数。
function readdirCount(dir) {
  return existsSync(dir) ? readdirSync(dir).filter((n) => statSync(path.join(dir, n)).isDirectory()).length : 0
}
