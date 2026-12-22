// run の生存期間（runlog.mjs）: 停止と再開・出来事の回・終了の行・遷移の表・失敗の分類
// （U1 の仕様「追記」の occurrence と resume、「生存期間」。受け入れ U1A11・U1A12・U1A20〜U1A22）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RUN_END_STATES, RUN_POLICIES, RUN_REQUESTS, RUN_ROW_CLASSES, RUN_ROW_KINDS, appendRun, failureClass, openRun, readRun, runTransition, unsettledOf } from './runlog.mjs'
import { tmpRoot } from './test-harness.mjs'

// env を渡さない口が既定（process.env）を読んでも本物のホームに書かないよう、この process（と子 process）の既定も一時ディレクトリに向ける。
const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
const rowsOf = (dir) => readFileSync(path.join(dir, 'rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
// 置き場の根は env の LOOM_RUNS_ROOT で一時ディレクトリに向け、本物のホームにも対象の repo にも書かない。
const open = (t, owner = 'loom') => {
  const base = tmpRoot(t)
  const repo = path.join(base, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  return openRun({ start: repo, env: { LOOM_RUNS_ROOT: path.join(base, 'runs-root') }, owner: owner, policy: 'stop', now: () => NOW, rand: randomBytes })
}
const append = (dir, row) => appendRun(dir, row, { policy: 'stop', now: () => NOW + 1 })
const START = Object.freeze({ kind: 'start', attempt: 'C1', stage: 'design', round: 1, subject: 'w1:t1', state: 'started' })
const BLOCK = Object.freeze({ kind: 'block', subject: 'blocked:h1', state: 'blocked' })
const RESUME = Object.freeze({ kind: 'resume', state: 'resumed' })

test('語彙: 行の種類は 17 で 7 つの類に分かれ、終了の状態・policy・遷移の求めは仕様の閉集合', () => {
  assert.deepEqual([...RUN_ROW_KINDS].sort(), ['accept', 'block', 'child', 'end', 'hold', 'item', 'limit', 'premise', 'redo', 'reject', 'release', 'reopen', 'resolve', 'resume', 'rework', 'settle', 'split', 'start', 'wait'].sort())
  // 仕様は RUN_ROW_CLASSES の向き（類 → kind の配列か、kind → 類の名前か）を決めていないので、どちらも類 → kind の配列に揃えて照らす。
  const entries = Object.entries(RUN_ROW_CLASSES)
  const byClass = entries.every(([, v]) => typeof v === 'string')
    ? entries.reduce((m, [k, c]) => ({ ...m, [c]: [...(m[c] || []), k] }), {})
    : Object.fromEntries(entries)
  const classes = Object.fromEntries(Object.entries(byClass).map(([k, v]) => [k, [...v].sort()]))
  const flat = Object.values(classes).flat()
  assert.equal(Object.keys(classes).length, 7)
  assert.deepEqual([...flat].sort(), [...RUN_ROW_KINDS].sort(), '各 kind はちょうど 1 つの類に入る')
  assert.equal(new Set(flat).size, flat.length)
  const classOf = (k) => Object.keys(classes).find((c) => classes[c].includes(k))
  // 停止の類と止めない出来事の類が別で、rework・redo・child は停止に入らない。
  assert.equal(classOf('wait'), classOf('block'))
  assert.equal(classOf('wait'), classOf('limit'))
  assert.equal(classOf('rework'), classOf('redo'))
  assert.equal(classOf('rework'), classOf('child'))
  assert.notEqual(classOf('rework'), classOf('block'))
  assert.notEqual(classOf('resume'), classOf('block'))
  // 未解決事項の行は手でも停止でもない（未確定と停止の導出を動かさない）。
  assert.deepEqual(classes.item, ['hold', 'item', 'premise', 'release', 'reopen', 'resolve', 'split'])
  assert.deepEqual([...RUN_END_STATES].sort(), ['cancelled', 'complete', 'failed'])
  assert.deepEqual([...RUN_POLICIES].sort(), ['stop', 'try'])
  assert.deepEqual([...RUN_REQUESTS].sort(), ['accept', 'continue', 'end', 'init', 'resume'])
})

// ---------------- 停止と再開・出来事の回 ----------------

// U1C29〜U1C33 の一続きの手順（accept・start・block・block の再送・resume・resume の再送・block・start）。
// 停止の前に確定した手を、再開の後に同じ attempt・subject でもう一度始めて落ちた場合（U1A15。#422 のレビュー）。
// 再開で occurrence が変わり 2 回目の start は別の行として残る。1 回目の settle は 1 回目の start だけを確定させる。
test('U1A15・U1A12: start・settle・wait → resume → 同じ attempt・subject の start で落ちると、2 回目の start が unsettled に 1 件挙がる', (t) => {
  const { dir } = open(t)
  const first = append(dir, { ...START })
  append(dir, { ...START, kind: 'settle', state: 'accepted' })
  append(dir, { kind: 'wait', subject: 'needs_input:h1', state: 'needs_input' })
  append(dir, { ...RESUME })
  const second = append(dir, { ...START })
  assert.ok(second.seq > first.seq && second.duplicate !== true, '2 回目の start は別の行（前提）')
  const starts = rowsOf(dir).filter((r) => r.kind === 'start')
  assert.equal(starts.length, 2)
  assert.notEqual(starts[0].occurrence, starts[1].occurrence, '再開で occurrence が変わる（前提）')
  const want = [{ attempt: 'C1', subject: 'w1:t1', stage: 'design', round: 1, at: starts[1].at, seq: starts[1].seq }]
  assert.deepEqual(readRun(dir).unsettled, want)
  assert.deepEqual(unsettledOf(rowsOf(dir)), want)
})

function pauseScenario(t) {
  const { dir } = open(t)
  const steps = {}
  steps.start = append(dir, { ...START })
  steps.block = append(dir, { ...BLOCK })
  steps.blockAgain = append(dir, { ...BLOCK })
  steps.resume = append(dir, { ...RESUME })
  steps.resumeAgain = append(dir, { ...RESUME })
  steps.block2 = append(dir, { ...BLOCK })
  steps.start2 = append(dir, { ...START })
  return { dir, steps }
}

test('U1C29: 開いた run への block の行は occurrence 1 で足され、readRun の stopped が true', (t) => {
  const { dir } = open(t)
  const r = append(dir, { ...BLOCK })
  assert.equal(r.duplicate, false)
  const row = rowsOf(dir).at(-1)
  assert.equal(row.kind, 'block')
  assert.equal(row.occurrence, 1)
  assert.equal(readRun(dir).stopped, true)
})

test('U1C30: 同じ block の行の再送は足されず、前の行の seq と duplicate: true', (t) => {
  const { dir, steps } = pauseScenario(t)
  assert.equal(steps.blockAgain.duplicate, true)
  assert.equal(steps.blockAgain.seq, steps.block.seq)
  assert.equal(rowsOf(dir).filter((r) => r.kind === 'block' && r.occurrence === 1).length, 1)
})

test('U1C31: 停止の後の resume の行は occurrence 1 で足され、その後の readRun の stopped が false', (t) => {
  const { dir } = open(t)
  append(dir, { ...BLOCK })
  const r = append(dir, { ...RESUME })
  assert.equal(r.duplicate, false)
  const row = rowsOf(dir).at(-1)
  assert.equal(row.kind, 'resume')
  assert.equal(row.occurrence, 1)
  assert.equal(readRun(dir).stopped, false)
})

test('U1C32: 再開済みの run への resume の再送は足されず、duplicate: true と前の resume の行の seq', (t) => {
  const { steps } = pauseScenario(t)
  assert.equal(steps.resumeAgain.duplicate, true)
  assert.equal(steps.resumeAgain.seq, steps.resume.seq)
})

test('U1C33: resume の後の同じ subject の block と同じ同一性の start は、occurrence = resume の seq の別の行として足される', (t) => {
  const { dir, steps } = pauseScenario(t)
  const rs = steps.resume.seq
  assert.equal(steps.block2.duplicate, false)
  assert.equal(steps.start2.duplicate, false)
  const rows = rowsOf(dir)
  assert.deepEqual(rows.filter((r) => r.kind === 'block').map((r) => r.occurrence), [1, rs])
  assert.deepEqual(rows.filter((r) => r.kind === 'start').map((r) => r.occurrence), [1, rs])
  // 全ての行の種類の occurrence が、その行より前の最後の resume の seq（無ければ 1）。
  let last = 1
  for (const r of rows) {
    assert.equal(r.occurrence, last, `seq ${r.seq}（${r.kind}）`)
    if (r.kind === 'resume') last = r.seq
  }
  assert.equal(readRun(dir).stopped, true)
})

test('U1A11: resume の後の同じ同一性の settle と wait・limit の行も別の行として足される', (t) => {
  const { dir } = open(t)
  const settle = { kind: 'settle', attempt: 'C1', stage: 'design', subject: 'w1:t1', state: 'accepted' }
  const wait = { kind: 'wait', subject: 'needs_input:h', state: 'needs_input' }
  const limit = { kind: 'limit', subject: 'limit:h', state: 'limit' }
  for (const row of [settle, wait, limit]) append(dir, row)
  append(dir, { ...RESUME })
  for (const row of [settle, wait, limit]) assert.equal(append(dir, row).duplicate, false, row.kind)
  for (const k of ['settle', 'wait', 'limit']) assert.equal(rowsOf(dir).filter((r) => r.kind === k).length, 2, k)
})

test('U1C34: 停止の行の無い run への resume は足されず duplicate: true で、seq は null', (t) => {
  const { dir } = open(t)
  append(dir, { ...START })
  const n = rowsOf(dir).length
  const r = append(dir, { ...RESUME })
  assert.equal(r.ok, true)
  assert.equal(r.duplicate, true)
  assert.equal(r.seq, null)
  assert.equal(rowsOf(dir).length, n)
})

test('U1C35: rework・redo・child の行だけの run では、それらは足され resume は足されず、stopped が false', (t) => {
  const { dir } = open(t)
  for (const row of [
    { kind: 'rework', subject: 'r1', state: 'returned' },
    { kind: 'redo', subject: 'd1', state: 'queued' },
    { kind: 'child', subject: 'design:accept', attempt: '-/design', state: 'accepted' },
  ]) assert.equal(append(dir, row).duplicate, false, row.kind)
  assert.equal(readRun(dir).stopped, false)
  const n = rowsOf(dir).length
  const r = append(dir, { ...RESUME })
  assert.equal(r.duplicate, true)
  assert.equal(rowsOf(dir).length, n)
  assert.equal(readRun(dir).stopped, false)
})

test('U1A12: 停止の後に止めない出来事の行を足しても stopped は true のままで、resume は足される', (t) => {
  const { dir } = open(t)
  append(dir, { ...BLOCK })
  append(dir, { kind: 'rework', subject: 'r1', state: 'returned' })
  assert.equal(readRun(dir).stopped, true)
  assert.equal(append(dir, { ...RESUME }).duplicate, false)
  assert.equal(readRun(dir).stopped, false)
})

// ---------------- 終了の行 ----------------

test('U1C65: settle の無い run の end（complete）の行は last_settled null で、ended が true になり、後の追記は足さずに ended: true', (t) => {
  const { dir } = open(t)
  const e = append(dir, { kind: 'end', state: 'complete' })
  assert.equal(e.duplicate, false)
  const end = rowsOf(dir).at(-1)
  assert.equal(end.kind, 'end')
  assert.equal(end.state, 'complete')
  assert.equal(end.last_settled, null)
  const run = readRun(dir)
  assert.equal(run.ended, true)
  assert.equal(run.end.seq, e.seq)
  assert.equal(run.last_settled, null)
  const n = rowsOf(dir).length
  const after = append(dir, { ...START })
  assert.deepEqual({ ok: after.ok, seq: after.seq, duplicate: after.duplicate, ended: after.ended }, { ok: true, seq: e.seq, duplicate: true, ended: true })
  assert.equal(rowsOf(dir).length, n)
  assert.equal(append(dir, { kind: 'end', state: 'cancelled' }).ended, true, '2 度目の end も足さない')
  assert.equal(rowsOf(dir).length, n)
})

test('U1C66: seq 3 に settle の行がある run の end（failed）の行は last_settled 3', (t) => {
  const { dir } = open(t)
  append(dir, { ...START })
  assert.equal(append(dir, { kind: 'settle', attempt: 'C1', stage: 'design', subject: 'w1:t1', state: 'accepted' }).seq, 3)
  append(dir, { kind: 'rework', subject: 'r1', state: 'returned' })
  append(dir, { kind: 'end', state: 'failed', refs: ['error:x'] })
  const end = rowsOf(dir).at(-1)
  assert.equal(end.state, 'failed')
  assert.equal(end.last_settled, 3)
  assert.deepEqual(end.refs, ['error:x'])
  assert.equal(readRun(dir).last_settled, 3)
})

// ---------------- 遷移の表（runTransition） ----------------

const REQUESTS = ['accept', 'init', 'resume', 'continue', 'end']
const TABLE = [
  ['U1C62', 'null', ['open', 'open', 'missing', 'missing', 'missing']],
  ['U1C63', 'open', ['append', 'append', 'append', 'append', 'end']],
  ['U1C64', 'ended', ['ended', 'open', 'ended', 'open', 'ended']],
]
for (const [id, runState, want] of TABLE) {
  test(`${id}: run が ${runState} のとき、runTransition は accept・init・resume・continue・end に ${want.join('・')} を返す`, (t) => {
    let run = null
    if (runState !== 'null') {
      const { dir } = open(t)
      if (runState === 'ended') append(dir, { kind: 'end', state: 'complete' })
      run = readRun(dir)
    }
    assert.deepEqual(REQUESTS.map((r) => runTransition(run, r)), want)
  })
}

test('runTransition は pure で、渡した run を変えない', (t) => {
  const { dir } = open(t)
  const run = readRun(dir)
  const before = JSON.stringify(run)
  for (const r of REQUESTS) runTransition(run, r)
  assert.equal(JSON.stringify(run), before)
})

// ---------------- 失敗の分類 ----------------

test('U1C67: failureClass は unrecoverable が true のときだけ end、false・未設定・引数無しは blocked', () => {
  assert.equal(failureClass({ unrecoverable: true }), 'end')
  assert.equal(failureClass({ unrecoverable: false }), 'blocked')
  assert.equal(failureClass({}), 'blocked')
  assert.equal(failureClass(), 'blocked')
})
