// result_path の親フォルダを台帳の枠が用意する（再現: claim が返す result_path の親が無く、役が mkdir せずに書くと失敗する）。
// 台帳の枠（openLedger の resultPath と claim・submit）だけを、偽の take・accept で流す。役の書き方は mkdir を挟まない writeFileSync。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { LedgerError, contentHash, openLedger } from './api.mjs'
import { frame, isLedgerError, makeState, skillFile, tmpRoot } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const ROW = { id: 'w1', role: 'reader', model: 'm1', effort: 'low', stage: 'read' }
const pendingOf = () => ({
  call_id: 'C1', step: 'read', wave_id: 1, workers: [{ ...ROW }], launched: [{ id: 1, step: 'read', workers: [{ ...ROW }] }], next: null,
  claims: 0, submits: 0, accepted: 0, prev_submits: 0, hints: [], reported: [],
})
const ARGV = { call: 'C1', worker: 'w1', wave: '1', model: 'm1', effort: 'low', stage: 'read' }
const noIssues = () => []
const sha16 = (s) => contentHash(Buffer.from(s))

function opened(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const L = openLedger(skillFile(root, 'goal'), state, { lockWaitMs: 50 })
  L.init(frame({ pending: pendingOf() }))
  const own = path.join(state, 'goal')
  return { root, state, L, own, results: path.join(own, 'results') }
}
const isDir = (p) => existsSync(p) && lstatSync(p).isDirectory()
const names = (d) => readdirSync(d).sort()

test('resultPath: results が無い状態で呼ぶと、<own>/results/<call>/<worker>/<sha16>.json を返し、親フォルダがディレクトリとして在り、ファイルは作られない', (t) => {
  const { L, own, results } = opened(t)
  assert.equal(existsSync(results), false)
  const f = L.resultPath('C1', 'w1', 'T1')
  assert.equal(f, path.join(own, 'results', 'C1', 'w1', `${sha16('T1')}.json`))
  assert.ok(isDir(path.dirname(f)), '親フォルダが在る')
  assert.equal(existsSync(f), false, '結果のファイルは作らない')
  assert.deepEqual(names(path.dirname(f)), [])
})

test('resultPath: results だけが在る状態で呼ぶと、results/<call>/<worker> がディレクトリとして在る', (t) => {
  const { L, results } = opened(t)
  mkdirSync(results)
  const f = L.resultPath('C1', 'w1', 'T1')
  assert.ok(isDir(path.join(results, 'C1', 'w1')))
  assert.equal(path.dirname(f), path.join(results, 'C1', 'w1'))
})

test('resultPath: results/<call> が在るとき別の worker で呼ぶと、その worker のフォルダを作り、<call> の中の既存の名前は残る', (t) => {
  const { L, results } = opened(t)
  mkdirSync(path.join(results, 'C1', 'w1'), { recursive: true })
  writeFileSync(path.join(results, 'C1', 'w1', 'keep.json'), '{"k":1}')
  const f = L.resultPath('C1', 'w2', 'T1')
  assert.ok(isDir(path.dirname(f)))
  assert.equal(path.basename(path.dirname(f)), 'w2')
  assert.deepEqual(names(path.join(results, 'C1')), ['w1', 'w2'])
  assert.equal(readFileSync(path.join(results, 'C1', 'w1', 'keep.json'), 'utf8'), '{"k":1}')
})

test('resultPath: worker のフォルダが既に在り別の task の結果が入っているとき、呼んでも中身と名前の一覧は変わらない（何度呼んでも同じ）', (t) => {
  const { L, results } = opened(t)
  const dir = path.join(results, 'C1', 'w1')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'other.json'), '{"done":true}')
  writeFileSync(path.join(dir, 'second.json'), 'x')
  const before = names(dir)
  const a = L.resultPath('C1', 'w1', 'T9')
  const b = L.resultPath('C1', 'w1', 'T9')
  assert.equal(a, b)
  assert.deepEqual(names(dir), before)
  assert.equal(readFileSync(path.join(dir, 'other.json'), 'utf8'), '{"done":true}')
  assert.equal(readFileSync(path.join(dir, 'second.json'), 'utf8'), 'x')
})

// 在る区切りが symlink（置き場の中を指すものも）か、ディレクトリでないものなら止まり、先に何も作らない。
const SEGMENTS = [
  ['results', (r) => r, []],
  ['results/<call>', (r) => path.join(r, 'C1'), ['results']],
  ['results/<call>/<worker>', (r) => path.join(r, 'C1', 'w1'), ['results', 'C1']],
]
for (const [what, at, mk] of SEGMENTS) {
  test(`resultPath: ${what} が置き場の中のディレクトリを指す symlink なら LedgerError で止まり、symlink の先に何も作らない`, (t) => {
    const { L, own, results } = opened(t)
    const target = path.join(own, 'elsewhere')
    mkdirSync(target)
    mkdir(results, mk)
    symlinkSync(target, at(results))
    assert.throws(() => L.resultPath('C1', 'w1', 'T1'), isLE)
    assert.deepEqual(names(target), [], 'symlink の先に作らない')
    assert.ok(lstatSync(at(results)).isSymbolicLink(), 'symlink のまま')
  })
  test(`resultPath: ${what} が通常のファイルなら LedgerError で止まり、そのファイルのまま`, (t) => {
    const { L, results } = opened(t)
    mkdir(results, mk)
    writeFileSync(at(results), 'plain')
    assert.throws(() => L.resultPath('C1', 'w1', 'T1'), isLE)
    assert.ok(lstatSync(at(results)).isFile())
    assert.equal(readFileSync(at(results), 'utf8'), 'plain')
  })
}
function mkdir(results, parts) {
  let p = path.dirname(results)
  for (const x of parts) { p = path.join(p, x); mkdirSync(p, { recursive: true }) }
}

for (const [what, call, worker, taskId] of [
  ['taskId が空文字', 'C1', 'w1', ''],
  ['taskId が数値', 'C1', 'w1', 1],
  ['call が a/b', 'a/b', 'w1', 'T1'],
  ['worker が ..', 'C1', '..', 'T1'],
]) {
  test(`resultPath: ${what}のとき LedgerError で止まり、results の下に何も作らない`, (t) => {
    const { L, results } = opened(t)
    assert.throws(() => L.resultPath(call, worker, taskId), isLE)
    assert.equal(existsSync(results), false)
  })
}

test('claim: 偽の take が task を返したとき、claim が戻った時点で result_path の親が在り、役が mkdir せず writeFileSync で書いた結果を submit が accept に渡す', (t) => {
  const { L } = opened(t)
  const take = (D, P, row) => ({ tasks: [{ id: 't1', result_path: L.resultPath(P.call_id, row.w.id, 't1') }] })
  const out = L.claim(ARGV, { validate: noIssues, take })
  const file = out.tasks[0].result_path
  assert.ok(isDir(path.dirname(file)), 'claim の直後に親が在る')
  const result = { notes: ['書いた'], n: 3 }
  writeFileSync(file, JSON.stringify(result))
  const seen = []
  const accept = (D, P, row, r) => { seen.push(r); return { ok: true } }
  L.submit({ ...ARGV, task: 't1' }, { validate: noIssues, accept })
  assert.deepEqual(seen, [result])
})

test('claim: 偽の take が task を 1 件も返さないとき、results の下に何も作られない', (t) => {
  const { L, results } = opened(t)
  const out = L.claim(ARGV, { validate: noIssues, take: () => ({ tasks: [], done: true }) })
  assert.deepEqual(out.tasks, [])
  assert.equal(existsSync(results), false)
})

test('submit: claim の後に何も書かずに流すと、accept は null を受け取る（従来どおり結果が無い扱い）', (t) => {
  const { L } = opened(t)
  const take = (D, P, row) => ({ tasks: [{ id: 't1', result_path: L.resultPath(P.call_id, row.w.id, 't1') }] })
  const out = L.claim(ARGV, { validate: noIssues, take })
  const seen = []
  L.submit({ ...ARGV, task: 't1' }, { validate: noIssues, accept: (D, P, row, r) => { seen.push(r); return { ok: false } } })
  assert.deepEqual(seen, [null])
  assert.equal(existsSync(out.tasks[0].result_path), false, 'submit は結果のファイルを作らない')
})

test('submit: 親フォルダが無い状態（claim を通っていない）でも、書かずに流せば accept は null を受け取る', (t) => {
  const { L } = opened(t)
  const seen = []
  L.submit({ ...ARGV, task: 'tX' }, { validate: noIssues, accept: (D, P, row, r) => { seen.push(r); return {} } })
  assert.deepEqual(seen, [null])
})

// 置き場を作る前に名前を照らす（store.mjs の ownRel と同じ順）。init していない手がかりで、置き場そのものが無いことを見る。
for (const rel of ['stages/x', '../x', '/abs/x']) {
  test(`ownDir: 拒む名前 ${rel} なら LedgerError で止まり、置き場も作らない`, (t) => {
    const root = tmpRoot(t)
    const state = makeState(root)
    const L = openLedger(skillFile(root, 'goal'), state)
    assert.throws(() => L.ownDir(rel), isLE)
    assert.equal(existsSync(path.join(state, 'goal')), false)
  })
}
