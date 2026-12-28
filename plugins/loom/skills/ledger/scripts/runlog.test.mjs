// run の記録の核（runlog.mjs）: 共通の親・run を開く・行の形と同じ遷移・追記の失敗・失敗の分類・未確定・一覧・黒板の契約
// （U1 の仕様「共通の親」「開く」「行」「追記」「読み出しと未確定」「失敗の分類」「黒板の契約」。
// 受け入れ U1A1〜U1A10・U1A15〜U1A19・U1A24〜U1A28）。生存期間と停止・再開は run-lifecycle.test.mjs、排他は run-lock.test.mjs。
// 置き場の根は env の LOOM_RUNS_ROOT で一時ディレクトリに向け、本物のホームにも対象の repo にも書かない。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KIND, LedgerError, openLedger, readContract } from './api.mjs'
import { appendRun, childRowsOf, listRuns, openHandsOf, openRun, readParentRef, readRun, readSelfRun, removeRunContract, runsParent, unsettledOf, writeRunContract } from './runlog.mjs'
import { bytesOf, makeState, skillFile, tmpRoot } from './test-harness.mjs'

// env を渡し忘れた口が既定（process.env）を読んでも本物のホームに書かないよう、この process の既定も一時ディレクトリに向ける。
const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
const iso = (ms) => new Date(ms).toISOString()
// 仕様の run ID: <now の UTC の YYYYMMDDTHHMMSSmmm>Z-<rand の 4 バイトの 16 進 8 桁>。
const idOf = (ms, hex) => `${iso(ms).replace(/[-:.]/g, '')}-${hex}`
const RUN_ID_RE = /^\d{8}T\d{9}Z-[0-9a-f]{8}$/
// rand は crypto.randomBytes と同じ形（バイト数を受けて Buffer を返す）。並べた 16 進を順に返し、尽きたら乱数。
const randOf = (...hexes) => {
  const q = [...hexes]
  return (n) => (q.length ? Buffer.from(q.shift(), 'hex') : randomBytes(n))
}
const causeIs = (c) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra && e.extra.cause, c, `cause: ${e.message}`)
  return true
}
const rowsFile = (dir) => path.join(dir, 'rows.jsonl')
const rowsOf = (dir) => readFileSync(rowsFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const bytesOfRows = (dir) => readFileSync(rowsFile(dir), 'utf8')
const V1 = Object.freeze({ goal: 'v1', basis: null, target: null, check: null })
const startRow = (x = {}) => ({ kind: 'start', attempt: 'C1', stage: 'design', round: 1, subject: 'w1:t1', state: 'started', versions: { ...V1 }, refs: ['x'], ...x })
const settleRow = (x = {}) => ({ kind: 'settle', attempt: 'C1', stage: 'design', subject: 'w1:t1', state: 'accepted', versions: { ...V1 }, refs: ['result:p'], ...x })
const ROW_KEYS = ['run', 'seq', 'at', 'kind', 'attempt', 'stage', 'round', 'subject', 'occurrence', 'state', 'versions', 'refs', 'parent']
const entries = (d) => (existsSync(d) ? readdirSync(d).sort() : [])
// 仕様の親: <根>/<名前>-<識別の元 c の sha256 の 16 進の先頭 16 桁>。
const hash16 = (c) => createHash('sha256').update(c).digest('hex').slice(0, 16)
const parentAt = (T, name, c) => path.join(T, `${name}-${hash16(c)}`)

// 置き場の根 T（まだ無い）と、.git ディレクトリを持つ一時の repo。
function runsBox(t, { git = true, repoName = 'repo' } = {}) {
  const base = tmpRoot(t)
  const T = path.join(base, 'runs-root')
  const repo = path.join(base, repoName)
  mkdirSync(git ? path.join(repo, '.git') : repo, { recursive: true })
  return { base, T, repo, env: { LOOM_RUNS_ROOT: T } }
}
function opened(t, { owner = 'loom', now = NOW, hex = '0a0b0c0d', box = null } = {}) {
  const b = box || runsBox(t)
  const out = openRun({ start: b.repo, env: b.env, owner, policy: 'stop', now: () => now, rand: randOf(hex) })
  return { ...b, root: runsParent(b.repo, { env: b.env }), ...out }
}
const openIn = (b, { owner = 'loom', now = NOW, hexes = [], policy = 'stop', io } = {}) => openRun({ start: b.repo, env: b.env, owner, policy, now: () => now, rand: randOf(...hexes), io })
const append = (dir, row, o = {}) => appendRun(dir, row, { policy: 'stop', now: () => NOW + 1000, ...o })

// ---------------- 共通の親（runsParent） ----------------

test('U1C3: .git ディレクトリを持つ repo r の深いサブディレクトリから、<根>/r-<sha256(realpath(r/.git)) の先頭 16 桁> を返し、作らない', (t) => {
  const b = runsBox(t, { repoName: 'r' })
  const deep = path.join(b.repo, 'a', 'b', 'c')
  mkdirSync(deep, { recursive: true })
  const want = parentAt(b.T, 'r', realpathSync(path.join(b.repo, '.git')))
  assert.equal(runsParent(deep, { env: b.env }), want)
  assert.equal(existsSync(b.T), false)
})

test('U1C4・U1A24: worktree の .git ファイル（gitdir と commondir）からは、本体と同じ <根>/<本体の名前>-<共通の git ディレクトリの hash> を返す', (t) => {
  const base = tmpRoot(t)
  const T = path.join(base, 'runs-root')
  const env = { LOOM_RUNS_ROOT: T }
  const A = path.join(base, 'A')
  const B = path.join(base, 'B')
  const wt = path.join(A, '.git', 'worktrees', 'w')
  mkdirSync(wt, { recursive: true })
  writeFileSync(path.join(wt, 'commondir'), '../..\n')
  mkdirSync(B)
  writeFileSync(path.join(B, '.git'), `gitdir: ${wt}\n`)
  const want = parentAt(T, 'A', realpathSync(path.join(A, '.git')))
  assert.equal(runsParent(A, { env }), want)
  assert.equal(runsParent(B, { env }), want)
  assert.equal(existsSync(T), false)
})

test('U1C5: 祖先に .git の無いディレクトリ R からは <根>/<basename(realpath(R))>-<sha256(realpath(R)) の先頭 16 桁> を返し、作らない', (t) => {
  const b = runsBox(t, { git: false, repoName: 'plain' })
  const c = realpathSync(b.repo)
  assert.equal(runsParent(b.repo, { env: b.env }), parentAt(b.T, 'plain', c))
  assert.equal(existsSync(b.T), false)
  assert.equal(existsSync(path.join(b.repo, '.loom-runs')), false)
})

test('U1C6: ref を渡すと repo からの親ではなく ref の run_dir の親を返す', (t) => {
  const b = runsBox(t)
  const X = path.join(tmpRoot(t), 'X')
  const ref = { state: 'ended', owner: 'loom', run_id: idOf(NOW, '00000001'), attempt_id: null, run_dir: path.join(X, idOf(NOW, '00000001')), parent: X }
  assert.equal(runsParent(b.repo, { ref, env: b.env }), X)
  assert.equal(runsParent(null, { ref, env: b.env }), X)
})

test('U1C7: start も ref も無いとき、runsParent と stop の openRun は run_parent_unknown、try の openRun は null で、何も作らない', (t) => {
  const b = runsBox(t)
  assert.throws(() => runsParent(null, { env: b.env }), causeIs('run_parent_unknown'))
  assert.throws(() => runsParent('', { env: b.env }), causeIs('run_parent_unknown'))
  assert.throws(() => openRun({ env: b.env, owner: 'loom', policy: 'stop', now: () => NOW, rand: randOf() }), causeIs('run_parent_unknown'))
  assert.equal(openRun({ env: b.env, owner: 'loom', policy: 'try', now: () => NOW, rand: randOf() }), null)
  assert.equal(existsSync(b.T), false)
})

test('U1C69・U1C70: env に LOOM_RUNS_ROOT が無いか空なら、根は <os.homedir()>/.claude/loom-runs で、そのディレクトリを作らない（計算だけで書かない）', (t) => {
  const b = runsBox(t)
  const home = path.join(os.homedir(), '.claude', 'loom-runs')
  const existed = existsSync(home)
  const unset = runsParent(b.repo, { env: {} })
  assert.equal(path.dirname(unset), home)
  assert.equal(unset, parentAt(home, 'repo', realpathSync(path.join(b.repo, '.git'))))
  assert.equal(runsParent(b.repo, { env: { LOOM_RUNS_ROOT: '' } }), unset)
  assert.equal(existsSync(unset), false)
  assert.equal(existsSync(home), existed)
})

test('U1C71・U1A24: basename が同じ別の 2 つの repo は、どちらも <根>/app- で始まる違う親になる', (t) => {
  const base = tmpRoot(t)
  const T = path.join(base, 'runs-root')
  const env = { LOOM_RUNS_ROOT: T }
  const a = path.join(base, 'x', 'app')
  const c = path.join(base, 'y', 'app')
  for (const r of [a, c]) mkdirSync(path.join(r, '.git'), { recursive: true })
  const pa = runsParent(a, { env })
  const pc = runsParent(c, { env })
  assert.notEqual(pa, pc)
  for (const p of [pa, pc]) assert.ok(p.startsWith(path.join(T, 'app-')), p)
})

test('U1C72: 名前 "a b" の .git の無いディレクトリからは <根>/a-b-<16 桁の 16 進> を返す', (t) => {
  const b = runsBox(t, { git: false, repoName: 'a b' })
  assert.match(path.basename(runsParent(b.repo, { env: b.env })), /^a-b-[0-9a-f]{16}$/)
  assert.equal(path.dirname(runsParent(b.repo, { env: b.env })), path.resolve(b.T))
})

for (const [id, git] of [['U1C73', true], ['U1C74', false]]) {
  test(`${id}・U1A25: ${git ? '.git を持つ' : '.git の無い'} repo で openRun・appendRun・listRuns を流しても、repo の下のファイルの一覧と中身が変わらず、.git/loom-runs も .loom-runs も無い`, (t) => {
    const b = runsBox(t, { git })
    writeFileSync(path.join(b.repo, 'README.md'), 'x')
    const before = bytesOf(b.repo)
    const r = openIn(b)
    append(r.dir, startRow())
    assert.equal(listRuns(b.repo, { env: b.env }).length, 1)
    assert.deepEqual(bytesOf(b.repo), before)
    assert.equal(existsSync(path.join(b.repo, '.git', 'loom-runs')), false)
    assert.equal(existsSync(path.join(b.repo, '.loom-runs')), false)
    assert.ok(r.dir.startsWith(path.resolve(b.T) + path.sep), r.dir)
  })
}

// ---------------- 置き場の根が repo の外にあることの照合（U1A27・U1A28） ----------------

// 根を拒む口の 3 つの形: ref の無い runsParent と stop の openRun は run_record_failed、try の openRun は null。
function assertRootRejected(start, env, { open = true, tryOpen = true } = {}) {
  assert.throws(() => runsParent(start, { env }), causeIs('run_record_failed'))
  if (open) assert.throws(() => openRun({ start, env, owner: 'loom', policy: 'stop', now: () => NOW, rand: randOf() }), causeIs('run_record_failed'))
  if (tryOpen) assert.equal(openRun({ start, env, owner: 'loom', policy: 'try', now: () => NOW, rand: randOf() }), null)
}

test('U1C80・U1A27: 相対 path の LOOM_RUNS_ROOT は runsParent と stop の openRun が run_record_failed、try の openRun が null で、cwd の下にも repo の下にも作らない', (t) => {
  const b = runsBox(t)
  const W = path.join(b.base, 'cwd')
  mkdirSync(W)
  const back = process.cwd()
  process.chdir(W)
  t.after(() => process.chdir(back))
  assertRootRejected(b.repo, { LOOM_RUNS_ROOT: 'rel/runs' })
  assert.equal(existsSync(path.join(W, 'rel')), false)
  assert.equal(existsSync(path.join(b.repo, 'rel')), false)
})

test('U1C81・U1A28: repo の作業ツリーの下を指す根は、深いサブディレクトリを start にしても拒まれ、<R>/sub を作らない', (t) => {
  const b = runsBox(t)
  const deep = path.join(b.repo, 'a', 'b')
  mkdirSync(deep, { recursive: true })
  assertRootRejected(deep, { LOOM_RUNS_ROOT: path.join(b.repo, 'sub', 'runs') })
  assert.equal(existsSync(path.join(b.repo, 'sub')), false)
})

test('U1C82・U1A28: <R>/.git/loom-runs を指す根の stop の openRun は run_record_failed で、<R>/.git/loom-runs を作らない', (t) => {
  const b = runsBox(t)
  const env = { LOOM_RUNS_ROOT: path.join(b.repo, '.git', 'loom-runs') }
  assert.throws(() => openRun({ start: b.repo, env, owner: 'loom', policy: 'stop', now: () => NOW, rand: randOf() }), causeIs('run_record_failed'))
  assert.equal(existsSync(path.join(b.repo, '.git', 'loom-runs')), false)
})

test('U1C83・U1A28: worktree B を start にして、本体の作業ツリー A の下を指す根は拒まれ、<A>/runs を作らない', (t) => {
  const base = tmpRoot(t)
  const A = path.join(base, 'A')
  const B = path.join(base, 'B')
  const wt = path.join(A, '.git', 'worktrees', 'w')
  mkdirSync(wt, { recursive: true })
  writeFileSync(path.join(wt, 'commondir'), '../..\n')
  mkdirSync(B)
  writeFileSync(path.join(B, '.git'), `gitdir: ${wt}\n`)
  assert.throws(() => runsParent(B, { env: { LOOM_RUNS_ROOT: path.join(A, 'runs') } }), causeIs('run_record_failed'))
  assert.equal(existsSync(path.join(A, 'runs')), false)
})

test('U1C84・U1A28: repo の外の symlink を通って repo の中を指す根（実の path が repo の下）は拒まれ、<R>/inside/runs を作らない', (t) => {
  const b = runsBox(t)
  mkdirSync(path.join(b.repo, 'inside'))
  const S = path.join(b.base, 'link')
  symlinkSync(path.join(b.repo, 'inside'), S)
  assert.throws(() => runsParent(b.repo, { env: { LOOM_RUNS_ROOT: path.join(S, 'runs') } }), causeIs('run_record_failed'))
  assert.equal(existsSync(path.join(b.repo, 'inside', 'runs')), false)
})

test('U1C85・U1A28: HOME を repo R に向けると、既定の根 <R>/.claude/loom-runs は拒まれ（runsParent は run_record_failed・try の openRun は null）、<R>/.claude を作らない', (t) => {
  const b = runsBox(t)
  const home = process.env.HOME
  process.env.HOME = b.repo
  t.after(() => { process.env.HOME = home })
  assert.equal(os.homedir(), b.repo, 'os.homedir が HOME を読む（設計の前提）')
  assertRootRejected(b.repo, {}, { open: false })
  assert.equal(existsSync(path.join(b.repo, '.claude')), false)
})

test('U1C86・U1A28: ref を渡した runsParent は根を照らさず、相対の LOOM_RUNS_ROOT でも ref の親を返す', (t) => {
  const b = runsBox(t)
  const X = path.join(b.base, 'X')
  const id = idOf(NOW, '00000001')
  const ref = { state: 'ended', owner: 'loom', run_id: id, attempt_id: null, run_dir: path.join(X, id), parent: X }
  assert.equal(runsParent(b.repo, { ref, env: { LOOM_RUNS_ROOT: 'rel/runs' } }), X)
})

// ---------------- run を開く（openRun） ----------------

test('U1C1: openRun は runsParent(repo)（根の直下）の下に <run_id> を作り、rows.jsonl がちょうど 1 行の受付の行（seq 1・occurrence 1・run_kind）で、{ run_id, dir, seq: 1 } を返す', (t) => {
  const b = runsBox(t)
  const out = openIn(b, { hexes: ['0a0b0c0d'] })
  const run_id = idOf(NOW, '0a0b0c0d')
  const parent = runsParent(b.repo, { env: b.env })
  assert.equal(path.dirname(parent), path.resolve(b.T))
  assert.deepEqual(out, { run_id, dir: path.join(parent, run_id), seq: 1 })
  assert.deepEqual(entries(parent), [run_id])
  const rows = rowsOf(out.dir)
  assert.equal(rows.length, 1)
  const [a] = rows
  assert.deepEqual(Object.keys(a).sort(), [...ROW_KEYS, 'run_kind', 'playbook'].sort())
  assert.equal(a.run, run_id)
  assert.equal(a.seq, 1)
  assert.equal(a.kind, 'accept')
  assert.equal(a.occurrence, 1)
  assert.equal(a.at, iso(NOW))
  assert.equal(a.run_kind, 'loom')
  assert.equal(a.playbook, null)
  assert.deepEqual(a.versions, { goal: null, basis: null, target: null, check: null })
  assert.deepEqual(a.refs, [])
  assert.equal(a.parent, null)
  assert.ok(typeof a.state === 'string' && a.state.length > 0)
  assert.ok(readFileSync(rowsFile(out.dir), 'utf8').endsWith('\n'))
})

test('U1C2: 同じ now の 2 つの run の ID は違い、now を 1 ms 進めた run の ID は文字列の順で後になる', (t) => {
  const b = runsBox(t)
  const a = openIn(b, { hexes: ['ffffffff'] })
  const c1 = openIn(b, { hexes: ['00000000'] })
  const c2 = openIn(b, { now: NOW + 1, hexes: ['00000000'] })
  for (const x of [a, c1, c2]) assert.match(x.run_id, RUN_ID_RE)
  assert.equal(new Set([a.run_id, c1.run_id, c2.run_id]).size, 3)
  assert.ok(c2.run_id > a.run_id && c2.run_id > c1.run_id)
})

test('U1C8: LOOM_RUNS_ROOT が通常のファイルなら stop の openRun は run_record_failed で、そのファイルの中身が変わらない', (t) => {
  const b = runsBox(t)
  writeFileSync(b.T, 'not a dir')
  assert.throws(() => openIn(b), causeIs('run_record_failed'))
  assert.equal(readFileSync(b.T, 'utf8'), 'not a dir')
})

for (const policy of ['try', 'stop']) {
  test(`U1C9: 受付の行の writeSync が投げると policy ${policy} の openRun は ${policy === 'try' ? 'null を返し' : 'run_record_failed を投げ'}、親の下にディレクトリを残さない`, (t) => {
    const b = runsBox(t)
    const io = { writeSync: () => { throw new Error('EIO（テストの差し込み）') }, fsyncSync: () => {} }
    const call = () => openIn(b, { policy, io })
    if (policy === 'try') assert.equal(call(), null)
    else assert.throws(call, causeIs('run_record_failed'))
    assert.deepEqual(entries(runsParent(b.repo, { env: b.env })), [])
  })
}

test('U1C10: rand が 1 回だけ既にある ID を出すと、2 回目の ID で開け、既にあったディレクトリの中身が変わらない', (t) => {
  const b = runsBox(t)
  const parent = runsParent(b.repo, { env: b.env })
  const taken = idOf(NOW, '11111111')
  mkdirSync(path.join(parent, taken), { recursive: true })
  writeFileSync(path.join(parent, taken, 'keep.txt'), 'keep')
  const out = openIn(b, { hexes: ['11111111', '22222222'] })
  assert.equal(out.run_id, idOf(NOW, '22222222'))
  assert.deepEqual(entries(path.join(parent, taken)), ['keep.txt'])
  assert.equal(readFileSync(path.join(parent, taken, 'keep.txt'), 'utf8'), 'keep')
})

test('U1C11: rand が 2 回続けて既にある ID を出しても、3 回目の ID で開ける', (t) => {
  const b = runsBox(t)
  const parent = runsParent(b.repo, { env: b.env })
  mkdirSync(path.join(parent, idOf(NOW, '11111111')), { recursive: true })
  mkdirSync(path.join(parent, idOf(NOW, '22222222')), { recursive: true })
  const out = openIn(b, { hexes: ['11111111', '22222222', '33333333'] })
  assert.equal(out.run_id, idOf(NOW, '33333333'))
  assert.equal(rowsOf(out.dir)[0].kind, 'accept')
})

test('U1C12: rand が 3 回とも既にある ID を出すと stop の openRun は run_record_failed で、既にあるディレクトリの中身が変わらない', (t) => {
  const b = runsBox(t)
  const parent = runsParent(b.repo, { env: b.env })
  const taken = idOf(NOW, '11111111')
  mkdirSync(path.join(parent, taken), { recursive: true })
  writeFileSync(path.join(parent, taken, 'keep.txt'), 'keep')
  assert.throws(() => openIn(b, { hexes: ['11111111', '11111111', '11111111', '44444444'] }), causeIs('run_record_failed'))
  assert.deepEqual(entries(parent), [taken])
  assert.deepEqual(entries(path.join(parent, taken)), ['keep.txt'])
})

// ---------------- 行の追記（appendRun）と同じ遷移 ----------------

test('U1C13: appendRun は自分の rows.jsonl に seq 2・occurrence 1・parent null の行を 1 行足し、{ ok: true, seq: 2, duplicate: false } を返す', (t) => {
  const { dir, run_id } = opened(t)
  const r = append(dir, startRow())
  assert.equal(r.ok, true)
  assert.equal(r.seq, 2)
  assert.equal(r.duplicate, false)
  const rows = rowsOf(dir)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[1], {
    run: run_id, seq: 2, at: iso(NOW + 1000), kind: 'start', attempt: 'C1', stage: 'design', round: 1, subject: 'w1:t1',
    occurrence: 1, state: 'started', versions: { ...V1 }, refs: ['x'], parent: null,
  })
})

test('U1C14〜U1C18: 同一性の欄（run・attempt・kind・stage・round・subject・occurrence）が全て同じ行は足さずに同じ seq を返し、どれかが違えば足す', (t) => {
  const { dir } = opened(t)
  assert.equal(append(dir, startRow()).seq, 2)
  const cases = [
    ['U1C14 同じ行', startRow(), { seq: 2, duplicate: true }, 2],
    ['U1C15 state と refs だけが違う', startRow({ state: 'returned', refs: ['y'], versions: { goal: 'v2', basis: null, target: null, check: null } }), { seq: 2, duplicate: true }, 2],
    ['U1C16 subject が違う', startRow({ subject: 'w1:t2' }), { seq: 3, duplicate: false }, 3],
    ['U1C17 round が違う', startRow({ round: 2 }), { seq: 4, duplicate: false }, 4],
    ['U1C18 attempt が違う', startRow({ attempt: 'C2' }), { seq: 5, duplicate: false }, 5],
    ['stage が違う', startRow({ stage: 'test' }), { seq: 6, duplicate: false }, 6],
  ]
  for (const [what, row, want, lines] of cases) {
    const r = append(dir, row)
    assert.equal(r.ok, true, what)
    assert.equal(r.seq, want.seq, what)
    assert.equal(r.duplicate, want.duplicate, what)
    assert.equal(rowsOf(dir).length, lines, what)
  }
})

test('U1C19: settle の行も渡した state・versions の 4 つの鍵・refs をそのまま持つ', (t) => {
  const { dir } = opened(t)
  append(dir, startRow())
  const r = append(dir, settleRow())
  assert.equal(r.seq, 3)
  const row = rowsOf(dir)[2]
  assert.equal(row.kind, 'settle')
  assert.equal(row.state, 'accepted')
  assert.deepEqual(row.versions, { ...V1 })
  assert.deepEqual(row.refs, ['result:p'])
  assert.equal(row.round, null, 'round を渡さなければ null')
})

test('versions を渡さない行は 4 つの鍵が全て null、refs を渡さない行は []', (t) => {
  const { dir } = opened(t)
  append(dir, { kind: 'rework', subject: 'r1', state: 'returned' })
  const row = rowsOf(dir)[1]
  assert.deepEqual(row.versions, { goal: null, basis: null, target: null, check: null })
  assert.deepEqual(row.refs, [])
  assert.equal(row.occurrence, 1)
})

const INVALID_ROWS = [
  ['U1C20 subject の無い start', { kind: 'start', attempt: 'C1', stage: 'design', round: 1, state: 'started' }],
  ['attempt の無い settle', { kind: 'settle', stage: 'design', subject: 'w1:t1', state: 'accepted' }],
  ['stage の無い reject', { kind: 'reject', attempt: 'C1', subject: 'w1:t1', state: 'rejected' }],
  ['subject の無い block', { kind: 'block', state: 'blocked' }],
  ['subject の無い rework', { kind: 'rework', state: 'returned' }],
  ['U1C21 知らない kind', { kind: 'skip', subject: 's', state: 'x' }],
  ['U1C22 versions が goal だけ', startRow({ versions: { goal: 'v1' } })],
  ['versions に知らない鍵', startRow({ versions: { ...V1, extra: null } })],
  ['versions の値が数', startRow({ versions: { ...V1, goal: 1 } })],
  ['U1C23 呼び手が occurrence を渡した', { kind: 'block', subject: 'blocked:h1', state: 'blocked', occurrence: 5 }],
  ['呼び手が seq を渡した', startRow({ seq: 9 })],
  ['呼び手が run を渡した', startRow({ run: 'x' })],
  ['呼び手が at を渡した', startRow({ at: iso(NOW) })],
  ['呼び手が last_settled を渡した', { kind: 'end', state: 'complete', last_settled: 2 }],
  ['U1C24 end の state が done', { kind: 'end', state: 'done' }],
  ['知らない欄', startRow({ note: 'x' })],
  ['round が 0', startRow({ round: 0 })],
  ['refs が文字列', startRow({ refs: 'x' })],
  ['state が空', startRow({ state: '' })],
  ['parent の形が違う', startRow({ parent: { run: 'R' } })],
]
for (const [what, row] of INVALID_ROWS) {
  test(`U1A9（${what}）: policy try でも run_row_invalid の LedgerError で、rows.jsonl が変わらない`, (t) => {
    const { dir } = opened(t)
    const before = bytesOfRows(dir)
    assert.throws(() => appendRun(dir, row, { policy: 'try', now: () => NOW }), causeIs('run_row_invalid'))
    assert.equal(bytesOfRows(dir), before)
    assert.equal(readRun(dir).ended, false)
  })
}

test('U1C25: 知らない policy の appendRun と openRun は run_row_invalid で、何も書かず何も作らない', (t) => {
  const { dir } = opened(t)
  const before = bytesOfRows(dir)
  assert.throws(() => appendRun(dir, startRow(), { policy: 'ignore', now: () => NOW }), causeIs('run_row_invalid'))
  assert.equal(bytesOfRows(dir), before)
  const b = runsBox(t)
  assert.throws(() => openIn(b, { policy: 'ignore' }), causeIs('run_row_invalid'))
  assert.equal(existsSync(b.T), false)
  assert.throws(() => openIn(b, { owner: 'Bad_Owner', policy: 'try' }), causeIs('run_row_invalid'))
  assert.equal(existsSync(b.T), false)
})

// ---------------- 追記の失敗 ----------------

test('U1C26: rows.jsonl がディレクトリのとき stop の appendRun は run_record_failed で、run.lock が残らない', (t) => {
  const { dir } = opened(t)
  rmSync(rowsFile(dir))
  mkdirSync(rowsFile(dir))
  assert.throws(() => append(dir, startRow()), causeIs('run_record_failed'))
  assert.equal(existsSync(path.join(dir, 'run.lock')), false)
})

test('U1C27: writeSync が投げる io の try の appendRun は { ok: false, error } を返し、rows.jsonl が変わらず run.lock が残らない', (t) => {
  const { dir } = opened(t)
  const before = bytesOfRows(dir)
  const io = { writeSync: () => { throw new Error('EIO（テストの差し込み）') }, fsyncSync: () => {} }
  const r = appendRun(dir, startRow(), { policy: 'try', now: () => NOW, io })
  assert.equal(r.ok, false)
  assert.ok(r.error, 'error を持つ')
  assert.equal(bytesOfRows(dir), before)
  assert.equal(existsSync(path.join(dir, 'run.lock')), false)
})

test('U1C28: 末尾に改行の無い半端な行があれば切り詰めてから、直前の完全な行の seq + 1 で足し、全ての行が JSON で改行で終わる', (t) => {
  const { dir } = opened(t)
  writeFileSync(rowsFile(dir), `${bytesOfRows(dir)}{"run":"half`)
  const r = append(dir, startRow())
  assert.equal(r.seq, 2)
  const text = bytesOfRows(dir)
  assert.ok(text.endsWith('\n'))
  const lines = text.split('\n').filter(Boolean)
  assert.equal(lines.length, 2)
  for (const l of lines) JSON.parse(l)
  assert.ok(!text.includes('half'))
})

// ---------------- 失敗の分類（参照の先が記録でない run_ref_broken と、記録の障害 run_record_failed） ----------------

test('U1C75: 記録の場所を消した run の readRun と stop の appendRun は run_ref_broken で、消えた記録の場所を作り直さない', (t) => {
  const { dir } = opened(t)
  rmSync(dir, { recursive: true, force: true })
  assert.throws(() => readRun(dir), causeIs('run_ref_broken'))
  assert.throws(() => append(dir, startRow()), causeIs('run_ref_broken'))
  assert.equal(existsSync(dir), false)
})

test('U1C76: rows.jsonl だけを消した run の readRun は run_ref_broken', (t) => {
  const { dir } = opened(t)
  rmSync(rowsFile(dir))
  assert.throws(() => readRun(dir), causeIs('run_ref_broken'))
})

test('U1C77: rows.jsonl がディレクトリの run の readRun と、その run を指す RUN_SELF の readSelfRun は run_record_failed で、readSelfRun の extra.run_id がその run_id', (t) => {
  const R = opened(t, { owner: 'design' })
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_SELF, { schema: 1, owner: 'design', run_id: R.run_id, run_dir: R.dir, repo: R.repo })
  rmSync(rowsFile(R.dir))
  mkdirSync(rowsFile(R.dir))
  assert.throws(() => readRun(R.dir), causeIs('run_record_failed'))
  assert.throws(() => readSelfRun(state, 'design'), (e) => causeIs('run_record_failed')(e) && e.extra.run_id === R.run_id)
})

test('U1C78: rows.jsonl の 1 行目を kind start の行に書き換えた run の readRun は run_ref_broken', (t) => {
  const { dir } = opened(t)
  const [a] = rowsOf(dir)
  writeFileSync(rowsFile(dir), `${JSON.stringify({ ...a, kind: 'start' })}\n`)
  assert.throws(() => readRun(dir), causeIs('run_ref_broken'))
})

// ---------------- 未確定（unsettled） ----------------

test('U1C42: start の行も settle の行も無い run の unsettled は []', (t) => {
  const { dir } = opened(t)
  assert.deepEqual(readRun(dir).unsettled, [])
})

test('U1C43: start の行だけの担当は readRun と listRuns の unsettled に { attempt, subject, stage, round, at, seq } で挙がり、成否の欄を持たない', (t) => {
  const { dir, repo, env } = opened(t)
  append(dir, startRow())
  const want = [{ attempt: 'C1', subject: 'w1:t1', stage: 'design', round: 1, at: iso(NOW + 1000), seq: 2 }]
  assert.deepEqual(readRun(dir).unsettled, want)
  const [item] = listRuns(repo, { env })
  assert.deepEqual(item.unsettled, want)
  assert.deepEqual(unsettledOf(rowsOf(dir)), want)
})

test('U1C44: 同じ attempt と subject の settle の行があれば unsettled は []', (t) => {
  const { dir } = opened(t)
  append(dir, startRow())
  append(dir, settleRow())
  assert.deepEqual(readRun(dir).unsettled, [])
})

test('U1C45: reject の行は確定に数えず、unsettled に残る', (t) => {
  const { dir } = opened(t)
  append(dir, startRow())
  append(dir, { kind: 'reject', attempt: 'C1', stage: 'design', subject: 'w1:t1', state: 'rejected', refs: ['result:p'] })
  assert.deepEqual(readRun(dir).unsettled.map((u) => [u.attempt, u.subject]), [['C1', 'w1:t1']])
})

test('U1C46: 同じ attempt の別の subject の settle では確定に数えず、settle の無い担当だけが残る', (t) => {
  const { dir } = opened(t)
  append(dir, startRow({ subject: 'w1:t1' }))
  append(dir, startRow({ subject: 'w2:t2' }))
  append(dir, settleRow({ subject: 'w1:t1' }))
  assert.deepEqual(readRun(dir).unsettled.map((u) => u.subject), ['w2:t2'])
})

test('unsettledOf は pure で、渡した行の配列だけから導く（seq の順）', () => {
  const rows = [
    { run: 'R', seq: 1, kind: 'accept' },
    { run: 'R', seq: 2, kind: 'start', attempt: 'A', subject: 's2', stage: 'x', round: null, at: 't2' },
    { run: 'R', seq: 3, kind: 'start', attempt: 'A', subject: 's1', stage: 'x', round: 1, at: 't3' },
    { run: 'R', seq: 4, kind: 'settle', attempt: 'B', subject: 's1', stage: 'x', round: 1, at: 't4' },
  ]
  assert.deepEqual(unsettledOf(rows), [
    { attempt: 'A', subject: 's2', stage: 'x', round: null, at: 't2', seq: 2 },
    { attempt: 'A', subject: 's1', stage: 'x', round: 1, at: 't3', seq: 3 },
  ])
})

test('U1A15: unsettledOf は start より後ろの、同じ attempt・subject・occurrence の settle だけで確定させる（別の occurrence や start より前の settle では確定しない）', () => {
  const hand = { attempt: 'A', subject: 's', stage: 'x', round: 1 }
  const rows = [
    { run: 'R', seq: 1, kind: 'accept', occurrence: 1 },
    { run: 'R', seq: 2, kind: 'start', ...hand, occurrence: 1, at: 't2' },
    { run: 'R', seq: 3, kind: 'settle', ...hand, occurrence: 1, at: 't3' },
    { run: 'R', seq: 4, kind: 'start', ...hand, occurrence: 2, at: 't4' },
    { run: 'R', seq: 5, kind: 'settle', ...hand, subject: 'u', occurrence: 3, at: 't5' },
    { run: 'R', seq: 6, kind: 'start', ...hand, subject: 'u', occurrence: 3, at: 't6' },
  ]
  assert.deepEqual(unsettledOf(rows), [
    { ...hand, at: 't4', seq: 4 },
    { ...hand, subject: 'u', at: 't6', seq: 6 },
  ])
})

// ---------------- 開いている手（openHandsOf） ----------------

// 行は [kind, subject, occurrence] の列で書き、seq は 2 から順に振る。期待値は開いている手の [subject, seq, from]。
for (const [what, list, want] of [
  ['行が無ければ空', [], []],
  ['確定していない手は開いていて、seq と from が同じ start を指す', [['start', 'a', 1]], [['a', 2, 2]]],
  ['確定した手は閉じている', [['start', 'a', 1], ['settle', 'a', 1]], []],
  ['reject は確定に数えない', [['start', 'a', 1], ['reject', 'a', 1]], [['a', 2, 2]]],
  ['再開の後に始め直した手は 1 つで、seq は最後の start、from は最初の start', [['start', 'a', 1], ['resume', null, 1], ['start', 'a', 3]], [['a', 4, 2]]],
  ['前の start だけが未確定に残っても、最後の start が確定していれば閉じている', [['start', 'a', 1], ['resume', null, 1], ['start', 'a', 3], ['settle', 'a', 3]], []],
  ['複数の手は最後の start の seq の順に並ぶ', [['start', 'a', 1], ['start', 'b', 1], ['resume', null, 1], ['start', 'a', 4]], [['b', 3, 3], ['a', 5, 2]]],
]) {
  test(`openHandsOf は pure で、${what}`, () => {
    const rows = [{ run: 'R', seq: 1, kind: 'accept', occurrence: 1 },
      ...list.map(([kind, subject, occurrence], i) => ({ run: 'R', seq: i + 2, kind, attempt: subject && 'A', subject, stage: 'x', round: 1, occurrence, at: `t${i + 2}` }))]
    assert.deepEqual(openHandsOf(rows), want.map(([subject, seq, from]) => ({ attempt: 'A', subject, stage: 'x', round: 1, at: `t${seq}`, seq, from })))
  })
}

test('openHandsOf は attempt と subject の組で手を分ける（同じ subject の別の試行の確定では閉じない）', () => {
  const hand = { subject: 's', stage: 'x', round: 1, occurrence: 1 }
  const rows = [
    { run: 'R', seq: 1, kind: 'accept', occurrence: 1 },
    { run: 'R', seq: 2, kind: 'start', attempt: 'A', ...hand, at: 't2' },
    { run: 'R', seq: 3, kind: 'start', attempt: 'B', ...hand, at: 't3' },
    { run: 'R', seq: 4, kind: 'settle', attempt: 'B', ...hand, at: 't4' },
  ]
  assert.deepEqual(openHandsOf(rows).map((h) => [h.attempt, h.seq, h.from]), [['A', 2, 2]])
})

test('childRowsOf は手の試行の下で、最初の開始より後ろに書かれた子の行だけを返し、受付の行を除く', () => {
  const row = (seq, kind, attempt, subject = 'design') => ({ run: 'R', seq, kind, attempt, subject })
  const rows = [
    row(2, 'child', 'A/design'), row(3, 'start', 'A'), row(4, 'child', 'A/design', 'design:accept'), row(5, 'child', 'A/design'),
    row(6, 'child', 'AB/design'), row(7, 'child', '-/design'), row(8, 'child', null), row(9, 'settle', 'A/design'), row(10, 'child', 'A/audit'),
  ]
  assert.deepEqual(childRowsOf(rows, { attempt: 'A', from: 3 }).map((r) => r.seq), [5, 10])
})

// ---------------- readRun ----------------

test('readRun は run_id・run_kind・started_at・rows・ended・end・last_settled を返し、壊れた記録の場所は run_ref_broken', (t) => {
  const { dir, run_id } = opened(t, { owner: 'design' })
  const r = readRun(dir)
  assert.equal(r.run_id, run_id)
  assert.equal(r.run_kind, 'design')
  assert.equal(r.started_at, iso(NOW))
  assert.equal(r.rows.length, 1)
  assert.equal(r.ended, false)
  assert.equal(r.end, null)
  assert.equal(r.stopped, false)
  assert.throws(() => readRun(path.join(dir, 'nope')), causeIs('run_ref_broken'))
  const other = path.join(path.dirname(dir), idOf(NOW, 'deadbeef'))
  mkdirSync(other)
  writeFileSync(rowsFile(other), readFileSync(rowsFile(dir)))
  assert.throws(() => readRun(other), causeIs('run_ref_broken'), 'dir の名前と受付の行の run が違う')
})

// ---------------- 一覧（listRuns） ----------------

test('U1C47: LOOM_RUNS_ROOT が無いディレクトリの listRuns は [] で、根も親も作らない', (t) => {
  const b = runsBox(t)
  assert.deepEqual(listRuns(b.repo, { env: b.env }), [])
  assert.equal(existsSync(b.T), false)
})

test('U1C48: 空の親の listRuns は []', (t) => {
  const b = runsBox(t)
  mkdirSync(runsParent(b.repo, { env: b.env }), { recursive: true })
  assert.deepEqual(listRuns(b.repo, { env: b.env }), [])
})

test('U1C49: 受付の行の無いディレクトリを除いて 1 件を返し、その欄が開いた run と合い、親の下に何も書かない', (t) => {
  const { root, dir, run_id, repo, env } = opened(t)
  mkdirSync(path.join(root, 'stray'))
  writeFileSync(path.join(root, 'stray', 'x.txt'), 'x')
  const before = entries(root)
  const list = listRuns(repo, { env })
  assert.equal(list.length, 1)
  assert.deepEqual(list[0], { run_id, dir, run_kind: 'loom', started_at: iso(NOW), last_seq: 1, ended: false, unsettled: [] })
  assert.deepEqual(entries(root), before)
})

test('U1C50: now の違う 2 つの run は started_at の新しい順で、親の直下には 2 つの記録の場所しか無い', (t) => {
  const b = runsBox(t)
  const a = openIn(b, { hexes: ['ffffffff'] })
  const c = openIn(b, { owner: 'design', now: NOW + 5, hexes: ['00000000'] })
  assert.deepEqual(listRuns(b.repo, { env: b.env }).map((x) => x.run_id), [c.run_id, a.run_id])
  assert.deepEqual(entries(runsParent(b.repo, { env: b.env })), [a.run_id, c.run_id].sort())
})

test('U1C51: 同じ now の 2 つの run は run_id の昇順', (t) => {
  const b = runsBox(t)
  const a = openIn(b, { hexes: ['ffffffff'] })
  const c = openIn(b, { hexes: ['00000000'] })
  assert.deepEqual(listRuns(b.repo, { env: b.env }).map((x) => x.run_id), [c.run_id, a.run_id])
})

test('listRuns は ref を渡すと ref の run_dir の親を列挙する', (t) => {
  const R = opened(t, { owner: 'probe' })
  const ref = { state: 'live', owner: 'probe', run_id: R.run_id, attempt_id: null, run_dir: R.dir, parent: path.dirname(R.dir) }
  assert.deepEqual(listRuns(null, { ref, env: R.env }).map((x) => x.run_id), [R.run_id])
})

test('U1C52: 同じ親の 2 つの run に交互に追記すると、それぞれの rows.jsonl はその run の行だけを seq 1・2・3 で持つ', (t) => {
  const b = runsBox(t)
  const R1 = openIn(b, { hexes: ['11111111'] })
  const R2 = openIn(b, { owner: 'retro', hexes: ['22222222'] })
  for (const i of [1, 2]) {
    append(R1.dir, startRow({ subject: `a:${i}` }))
    append(R2.dir, startRow({ subject: `b:${i}` }))
  }
  for (const R of [R1, R2]) {
    const rows = rowsOf(R.dir)
    assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3])
    assert.ok(rows.every((r) => r.run === R.run_id))
  }
})

// ---------------- 黒板の契約（RUN_PARENT・RUN_SELF）と readParentRef・readSelfRun ----------------

const parentData = (R, attempt_id = 'A1', owner = 'loom') => ({ schema: 1, owner, run_id: R.run_id, attempt_id, run_dir: R.dir })

test('U1C53: RUN_PARENT の契約の無い stateDir の readParentRef は { state: absent }', (t) => {
  const state = makeState(tmpRoot(t))
  assert.deepEqual(readParentRef(state), { state: 'absent' })
})

test('U1C54: writeRunContract で out/run/parent.json に書いた生きた run を、readParentRef は state live と run_id・attempt_id・run_dir・parent で返す', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  assert.ok(existsSync(path.join(state, 'out', 'run', 'parent.json')))
  assert.deepEqual(readContract(state, KIND.RUN_PARENT), parentData(R))
  assert.deepEqual(readParentRef(state), { state: 'live', owner: 'loom', run_id: R.run_id, attempt_id: 'A1', run_dir: R.dir, parent: path.dirname(R.dir) })
})

test('U1C55: self に参照の run を渡すと state self', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  assert.equal(readParentRef(state, { self: R.run_id }).state, 'self')
  assert.equal(readParentRef(state, { self: idOf(NOW, '99999999') }).state, 'live')
})

test('U1C56: 参照の run に end の行があれば、self を渡しても渡さなくても state ended で投げない', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  append(R.dir, { kind: 'end', state: 'complete' })
  assert.equal(readParentRef(state).state, 'ended')
  assert.equal(readParentRef(state, { self: R.run_id }).state, 'ended')
  assert.equal(readParentRef(state).parent, path.dirname(R.dir))
})

test('U1C57: run_dir が無いディレクトリを指す契約の readParentRef は run_ref_broken', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  rmSync(R.dir, { recursive: true, force: true })
  assert.throws(() => readParentRef(state), causeIs('run_ref_broken'))
})

test('U1C58: run_id が run_dir の受付の行の run と違う契約の readParentRef は run_ref_broken', (t) => {
  const R1 = opened(t)
  const R2 = openIn(R1, { hexes: ['22222222'] })
  const state = makeState(R1.base)
  writeRunContract(state, KIND.RUN_PARENT, { ...parentData(R1), run_dir: R2.dir })
  assert.throws(() => readParentRef(state), causeIs('run_ref_broken'))
})

test('U1C79: 生きた run R を指す parent.json の黒板で R の rows.jsonl がディレクトリなら、readParentRef は run_record_failed で、extra.run_id が R、extra.self が self 無しで false・self に R で true', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  rmSync(rowsFile(R.dir))
  mkdirSync(rowsFile(R.dir))
  assert.throws(() => readParentRef(state), (e) => causeIs('run_record_failed')(e) && e.extra.run_id === R.run_id && e.extra.self === false)
  assert.throws(() => readParentRef(state, { self: R.run_id }), (e) => causeIs('run_record_failed')(e) && e.extra.run_id === R.run_id && e.extra.self === true)
})

test('読めない parent.json（JSON でない）の readParentRef は run_ref_broken', (t) => {
  const state = makeState(tmpRoot(t))
  mkdirSync(path.join(state, 'out', 'run'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'run', 'parent.json'), '{')
  assert.throws(() => readParentRef(state), causeIs('run_ref_broken'))
})

test('U1C59: out/run/self-design.json の束縛を readSelfRun(design) は契約の欄と run（readRun の値）で返し、goal では null。removeRunContract で消せる', (t) => {
  const R = opened(t, { owner: 'design' })
  const state = makeState(R.base)
  const data = { schema: 1, owner: 'design', run_id: R.run_id, run_dir: R.dir, repo: R.repo }
  writeRunContract(state, KIND.RUN_SELF, data)
  assert.ok(existsSync(path.join(state, 'out', 'run', 'self-design.json')))
  assert.deepEqual(readContract(state, KIND.RUN_SELF, { file: 'self-design.json' }), data)
  const got = readSelfRun(state, 'design')
  assert.equal(got.owner, 'design')
  assert.equal(got.run_id, R.run_id)
  assert.equal(got.run_dir, R.dir)
  assert.equal(got.repo, R.repo)
  assert.equal(got.run.run_id, R.run_id)
  assert.equal(got.run.run_kind, 'design')
  assert.equal(readSelfRun(state, 'goal'), null)
  removeRunContract(state, KIND.RUN_SELF, { file: 'self-design.json' })
  assert.equal(readSelfRun(state, 'design'), null)
})

test('RUN_SELF の run_id・run_dir が null の束縛は、readSelfRun の run が null', (t) => {
  const state = makeState(tmpRoot(t))
  writeRunContract(state, KIND.RUN_SELF, { schema: 1, owner: 'probe', run_id: null, run_dir: null, repo: null })
  const got = readSelfRun(state, 'probe')
  assert.equal(got.run_id, null)
  assert.equal(got.run, null)
})

test('U1C60: 知らない欄を持つ parent.json と self-design.json は readContract が拒み、owner goal の中身を self-design.json の名前で書く writeRunContract は拒んで何も書かない', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  const dir = path.join(state, 'out', 'run')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'parent.json'), JSON.stringify({ ...parentData(R), extra: 1 }))
  writeFileSync(path.join(dir, 'self-design.json'), JSON.stringify({ schema: 1, owner: 'design', run_id: R.run_id, run_dir: R.dir, repo: null, extra: 1 }))
  assert.throws(() => readContract(state, KIND.RUN_PARENT), (e) => e instanceof LedgerError)
  assert.throws(() => readContract(state, KIND.RUN_SELF, { file: 'self-design.json' }), (e) => e instanceof LedgerError)
  rmSync(path.join(dir, 'self-design.json'))
  assert.throws(() => writeRunContract(state, KIND.RUN_SELF, { schema: 1, owner: 'goal', run_id: R.run_id, run_dir: R.dir, repo: null }, { file: 'self-design.json' }), (e) => e instanceof LedgerError)
  assert.equal(existsSync(path.join(dir, 'self-design.json')), false)
  assert.throws(() => writeRunContract(state, KIND.RUN_PARENT, { ...parentData(R), extra: 1 }), (e) => e instanceof LedgerError)
})

test('U1C61: スキルの持ち主の writeContract では out/run/parent.json を書けず、同じ中身を writeRunContract では書ける', (t) => {
  const R = opened(t)
  const state = makeState(R.base)
  const L = openLedger(skillFile(R.base, 'design'), state)
  assert.throws(() => L.writeContract('parent.json', parentData(R)), (e) => e instanceof LedgerError)
  assert.equal(existsSync(path.join(state, 'out', 'run', 'parent.json')), false)
  assert.equal(existsSync(path.join(state, 'out', 'design', 'parent.json')), false)
  writeRunContract(state, KIND.RUN_PARENT, parentData(R))
  assert.deepEqual(readContract(state, KIND.RUN_PARENT), parentData(R))
})

test('U1A19: KIND に RUN_PARENT と RUN_SELF があり、RUN_SELF の名前は self-<owner>.json の型だけを受ける', (t) => {
  assert.equal(KIND.RUN_PARENT, 'RUN_PARENT')
  assert.equal(KIND.RUN_SELF, 'RUN_SELF')
  const state = makeState(tmpRoot(t))
  assert.throws(() => readContract(state, KIND.RUN_SELF, { file: 'parent.json' }), (e) => e instanceof LedgerError)
  assert.equal(readContract(state, KIND.RUN_SELF, { file: 'self-loom.json' }), null)
})

// writeSync を import しているのは、io の既定（node:fs）と同じ関数を差し込みの元にするため。
test('io を渡した openRun は受付の行をその io の writeSync で書く', (t) => {
  const b = runsBox(t)
  let writes = 0
  const io = { writeSync: (...a) => { writes += 1; return writeSync(...a) }, fsyncSync: () => {} }
  const out = openIn(b, { io })
  assert.ok(writes >= 1)
  assert.equal(rowsOf(out.dir).length, 1)
})
