// run の記録の排他（runlog.mjs の appendRun の run.lock）: 死んだ持ち主の排他だけを、印で名前の決まる回収の排他の中で
// 印が同じと照らせたときに回収し、生きた持ち主の排他を年齢で消さない（U1 の仕様「排他」。受け入れ U1A13・U1A14）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { LedgerError } from './api.mjs'
import { appendRun, openRun } from './runlog.mjs'
import { tmpRoot } from './test-harness.mjs'

// env を渡さない口が既定（process.env）を読んでも本物のホームに書かないよう、この process（と子 process）の既定も一時ディレクトリに向ける。
const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
// process.kill(pid, 0) が ESRCH を投げる pid（Linux の pid_max の既定 2^22 より大きく、macOS の上限 99998 より大きい）。
const DEAD_PID = 2 ** 22 + 7
const DEAD_PID2 = 2 ** 22 + 9
const tokenOf = (pid, ms = Date.now(), hex = 'ab'.repeat(8)) => `${pid} ${ms} ${hex}`
// 回収の排他の名前は <run.lock>.<読んだ印 m の 16 進>（m の文字列のバイトの 16 進）。
const guardName = (m) => `run.lock.${Buffer.from(m).toString('hex')}`
const rowsOf = (dir) => readFileSync(path.join(dir, 'rows.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const lockFiles = (dir) => readdirSync(dir).filter((f) => f === 'run.lock' || f.startsWith('run.lock.'))
const causeIs = (c) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra && e.extra.cause, c, `cause: ${e.message}`)
  return true
}
const START = (subject = 'w1:t1') => ({ kind: 'start', attempt: 'C1', stage: 'design', round: 1, subject, state: 'started' })
// 置き場の根は env の LOOM_RUNS_ROOT で一時ディレクトリに向け、本物のホームにも対象の repo にも書かない。
const open = (t) => {
  const base = tmpRoot(t)
  const repo = path.join(base, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  return openRun({ start: repo, env: { LOOM_RUNS_ROOT: path.join(base, 'runs-root') }, owner: 'loom', policy: 'stop', now: () => NOW, rand: randomBytes })
}

test('U1C36: 死んだ pid の run.lock があっても回収して追記し、追記の後に run.lock も回収の排他も残らない', (t) => {
  const { dir } = open(t)
  const m = tokenOf(DEAD_PID)
  writeFileSync(path.join(dir, 'run.lock'), m)
  const r = appendRun(dir, START(), { policy: 'stop', lockWaitMs: 2000 })
  assert.equal(r.ok, true)
  assert.equal(r.seq, 2)
  assert.deepEqual(lockFiles(dir), [])
})

test('U1C37: 今の process の pid の新しい run.lock は回収されず、lockWaitMs 50 の後に run_record_failed で、中身が変わらない', (t) => {
  const { dir } = open(t)
  const m = tokenOf(process.pid)
  writeFileSync(path.join(dir, 'run.lock'), m)
  const before = readFileSync(path.join(dir, 'rows.jsonl'), 'utf8')
  assert.throws(() => appendRun(dir, START(), { policy: 'stop', lockWaitMs: 50 }), causeIs('run_record_failed'))
  assert.equal(readFileSync(path.join(dir, 'run.lock'), 'utf8'), m)
  assert.equal(readFileSync(path.join(dir, 'rows.jsonl'), 'utf8'), before)
})

test('U1C38: 生きた pid の run.lock は mtime が 1 日前でも年齢で回収されず、run_record_failed で中身が変わらない', (t) => {
  const { dir } = open(t)
  const m = tokenOf(process.pid, Date.now() - 86400000)
  const f = path.join(dir, 'run.lock')
  writeFileSync(f, m)
  const old = new Date(Date.now() - 86400000)
  utimesSync(f, old, old)
  assert.throws(() => appendRun(dir, START(), { policy: 'stop', lockWaitMs: 50 }), causeIs('run_record_failed'))
  assert.equal(readFileSync(f, 'utf8'), m)
  assert.equal(appendRun(dir, START(), { policy: 'try', lockWaitMs: 50 }).ok, false, 'try は { ok: false }')
  assert.equal(readFileSync(f, 'utf8'), m)
})

test('U1C39: 回収の読み直しの直前に run.lock が生きた pid の別の印に変わったら消さず、appendRun は run_record_failed', (t) => {
  const { dir } = open(t)
  const f = path.join(dir, 'run.lock')
  const dead = tokenOf(DEAD_PID)
  const live = tokenOf(process.pid, Date.now(), 'cd'.repeat(8))
  writeFileSync(f, dead)
  // 差し込み: 回収の排他（run.lock.<16 進>）を作って印を書く時点（読み直しの前）に、run.lock を生きた持ち主の印に書き換える。
  // 排他の印の書き込みも io を通る前提（U1 の仕様「書き込みは io を通す」）。writeSync と fsyncSync の両方で見る。
  let swapped = false
  const swap = () => {
    if (swapped) return
    if (readdirSync(dir).some((x) => x.startsWith('run.lock.')) && existsSync(f) && readFileSync(f, 'utf8') === dead) {
      writeFileSync(f, live)
      swapped = true
    }
  }
  const io = { writeSync: (...a) => { swap(); return writeSync(...a) }, fsyncSync: (...a) => { swap(); return fsyncSync(...a) } }
  assert.throws(() => appendRun(dir, START(), { policy: 'stop', lockWaitMs: 50, io }), causeIs('run_record_failed'))
  assert.equal(swapped, true, '回収の排他を取る手順が io を通った')
  assert.equal(readFileSync(f, 'utf8'), live)
  assert.equal(rowsOf(dir).length, 1)
})

// 2 つの子 process から同時に appendRun する。子は runlog.mjs を path の引数で受けて import する（テストの file に計算した指定子を置かない）。
const CHILD = `const R = await import(process.argv[1])
const r = R.appendRun(process.argv[2], JSON.parse(process.argv[3]), { policy: 'stop', lockWaitMs: 5000 })
process.stdout.write(JSON.stringify(r))`
function appendInChild(dir, row) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', CHILD, pathToFileURL(path.join(import.meta.dirname, 'runlog.mjs')).href, dir, JSON.stringify(row)])
    let out = ''
    let err = ''
    c.stdout.on('data', (b) => { out += b })
    c.stderr.on('data', (b) => { err += b })
    c.on('close', (status) => resolve({ status, out, err }))
  })
}

test('U1C40: 同じ死んだ run.lock を 2 つの process が同時に回収しても、seq が 1 から連番で重ならず 2 行とも足され、排他のファイルが残らない', async (t) => {
  const { dir } = open(t)
  writeFileSync(path.join(dir, 'run.lock'), tokenOf(DEAD_PID))
  const res = await Promise.all([appendInChild(dir, START('w1:a')), appendInChild(dir, START('w2:b'))])
  for (const r of res) assert.equal(r.status, 0, r.err)
  const rows = rowsOf(dir)
  assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3])
  assert.deepEqual(rows.slice(1).map((r) => r.subject).sort(), ['w1:a', 'w2:b'])
  assert.deepEqual(lockFiles(dir), [])
})

test('U1C41: 死んだ run.lock と、死んだ持ち主の印を持つその回収の排他があっても回収して追記し、どちらのファイルも残らない', (t) => {
  const { dir } = open(t)
  const m = tokenOf(DEAD_PID)
  writeFileSync(path.join(dir, 'run.lock'), m)
  writeFileSync(path.join(dir, guardName(m)), tokenOf(DEAD_PID2))
  const r = appendRun(dir, START(), { policy: 'stop', lockWaitMs: 2000 })
  assert.equal(r.ok, true)
  assert.equal(rowsOf(dir).length, 2)
  assert.deepEqual(lockFiles(dir), [])
})

test('U1A13: 追記が成功しても失敗しても、自分が取った run.lock を手放す', (t) => {
  const { dir } = open(t)
  appendRun(dir, START(), { policy: 'stop' })
  assert.deepEqual(lockFiles(dir), [])
  const io = { writeSync: () => { throw new Error('EIO（テストの差し込み）') }, fsyncSync: () => {} }
  assert.equal(appendRun(dir, START('w9:x'), { policy: 'try', io }).ok, false)
  assert.deepEqual(lockFiles(dir), [])
})
