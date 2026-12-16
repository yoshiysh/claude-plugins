// propose の呼び出しが役に渡す result の path の親フォルダ（再現: Issue #406。locate のどこにも results/ を作る処理が無く、
// 役が mkdir せずに書くと失敗し、submit が「結果ファイルが無い」で拒む）。
// 役の書き方は mkdir を挟まない writeFileSync だけにする（既存の tests/loom-locate-cli.test.mjs の writeProposeResult は mkdir を挟むので使わない）。
// --store は git で repo の鍵を作るので、外部コマンドに依存しない --state で流す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main } from './locate-cli.mjs'

const NO_RESULT = '結果ファイルが無い'
const isDir = (p) => existsSync(p) && lstatSync(p).isDirectory()

function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}
function tmp(t, name) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), name)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// init → next で propose の呼び出しを 1 つ開き、args が渡す担当ごとの result の path を、next の直後の親フォルダの有無と合わせて返す。
function openPropose(t) {
  const repo = tmp(t, 'loc-rd-repo-')
  mkdirSync(path.join(repo, 'src'))
  writeFileSync(path.join(repo, 'src', 'cart.ts'), 'export function addToCart() { return 1 }\n')
  writeFileSync(path.join(repo, 'src', 'login.ts'), 'export function signIn() { return 2 }\n')
  const state = path.join(tmp(t, 'loc-rd-state-'), 'state')
  const init = cli('init', '--state', state, '--repo', repo, '--term', 'カート', '--term', 'ログイン')
  assert.equal(init.code, 0, JSON.stringify(init))
  const nx = cli('next', '--state', state)
  assert.equal(nx.code, 0, JSON.stringify(nx))
  assert.equal(nx.stage, 'propose')
  const args = JSON.parse(readFileSync(nx.args_path, 'utf8'))
  const workers = args.wave.rows.map((w) => {
    const result = args.paths[w.id].result
    return { id: w.id, result, parentAtNext: isDir(path.dirname(result)) }
  })
  assert.ok(workers.length >= 1)
  return { state, call: nx.call, workers }
}

test('next: propose の args が渡す各担当の result の path は、next が返った時点で親フォルダがディレクトリとして在り、ファイルは無い', (t) => {
  const { workers } = openPropose(t)
  for (const w of workers) {
    assert.ok(w.parentAtNext, `${w.id} の result の親フォルダが無い: ${path.dirname(w.result)}`)
    assert.equal(existsSync(w.result), false, '結果のファイルは作らない')
  }
})

test('submit: args の result の path へ mkdir を挟まず writeFileSync で正しい結果を書くと、「結果ファイルが無い」で拒まれず受理される', (t) => {
  const { state, call, workers } = openPropose(t)
  for (const w of workers) {
    assert.ok(w.parentAtNext, `${w.id} の result の親フォルダが無い: ${path.dirname(w.result)}`)
    const cl = cli('claim', '--state', state, '--call', call, '--worker', w.id)
    assert.equal(cl.code, 0, JSON.stringify(cl))
    const res = {
      terms: cl.terms.map((tm) => ({ term: tm.term, proposals: [] })),
      basis_hashes: Object.fromEntries(cl.files.map((f) => [f.path, f.hash])),
    }
    let wrote = null
    try { writeFileSync(w.result, JSON.stringify(res)) } catch (e) { wrote = e.code || String(e) }
    assert.equal(wrote, null, `mkdir を挟まない書き込みが失敗した: ${wrote}`)
    const sb = cli('submit', '--state', state, '--call', call, '--worker', w.id)
    assert.equal((sb.problems || []).some((p) => p.includes(NO_RESULT)), false, JSON.stringify(sb))
    assert.equal(sb.code, 0, JSON.stringify(sb))
    assert.equal(sb.recorded.terms, cl.terms.length)
  }
  const ig = cli('ingest', '--state', state, '--call', call)
  assert.equal(ig.code, 0, JSON.stringify(ig))
  assert.equal(ig.finalized.terms, 0, '全担当が submit で受理されていれば、ingest が提出なしとして閉じる担当は無い')
})

test('submit: 親フォルダが在っても何も書かずに流すと、従来どおり「結果ファイルが無い」で拒まれ、結果のファイルは作られない', (t) => {
  const { state, call, workers } = openPropose(t)
  for (const w of workers) {
    assert.ok(w.parentAtNext, `${w.id} の result の親フォルダが無い: ${path.dirname(w.result)}`)
    const cl = cli('claim', '--state', state, '--call', call, '--worker', w.id)
    assert.equal(cl.code, 0, JSON.stringify(cl))
    const sb = cli('submit', '--state', state, '--call', call, '--worker', w.id)
    assert.equal(sb.code, 2, JSON.stringify(sb))
    assert.ok(sb.problems.some((p) => p.includes(NO_RESULT)), JSON.stringify(sb))
    assert.equal(existsSync(w.result), false)
  }
})
