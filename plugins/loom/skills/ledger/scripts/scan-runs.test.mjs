// 読めない記録も返す一覧（runlog.mjs の scanRuns）と、自分の run の記録の場所に 1 つのファイルを書く口（手がかりの writeRunFile）。
// 約束の正本は references/api.md の「一覧」と手がかりの表（#419）。listRuns の返り値と失敗の仕方が変わらないこともここで照らす。
//
// 入力の分割と境界
// - 記録の場所: 読める / 受付の行は正しいが後の行が壊れている / 1 行目が壊れている / 受付の行の run が名前と違う / rows.jsonl が無い / 在るのに読めない
// - 親の直下の名前: RUN_ID_RE に合うディレクトリ / 合わないディレクトリ / 合う名前の通常のファイル
// - 親: 在る / 無い（ENOENT）/ 在るのに列挙できない / 導けない
// - 書くファイルの名前: 型の内 / 型の外（大文字・区切り・拡張子・予約の rows.jsonl と run.lock）
// - 書く run: own の開いた run / own の終わった run / own でない持ち主
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LedgerError, openLedger } from './api.mjs'
import * as R from './runlog.mjs'
import { bytesOf, frame, makeState, skillFile, tmpRoot } from './test-harness.mjs'

const SAFE_ROOT = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678)
const iso = (ms) => new Date(ms).toISOString()
const idOf = (ms, hex) => `${iso(ms).replace(/[-:.]/g, '')}-${hex}`
const causeIs = (c) => (e) => {
  assert.ok(e instanceof LedgerError, `LedgerError でない: ${e && e.stack}`)
  assert.equal(e.extra && e.extra.cause, c, `cause: ${e.message}`)
  return true
}
const rowsFile = (dir) => path.join(dir, 'rows.jsonl')

function box(t) {
  const base = tmpRoot(t)
  const repo = path.join(base, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  const env = { LOOM_RUNS_ROOT: path.join(base, 'runs-root') }
  return { base, repo, env, parent: R.runsParent(repo, { env }) }
}
const openAt = (b, ms, hex, owner = 'loom') => R.openRun({ start: b.repo, env: b.env, owner, policy: 'stop', now: () => ms, rand: () => Buffer.from(hex, 'hex') })

// ---------------- scanRuns ----------------

test('scanRuns の runs は listRuns と同じ項・同じ順（retro も終わった run も入る）で、読めない記録が無ければ unreadable は空。何も書かない', (t) => {
  const b = box(t)
  openAt(b, NOW, 'ffffffff')
  openAt(b, NOW, '00000000', 'verify')
  const done = openAt(b, NOW + 1, '88888888', 'retro')
  R.appendRun(done.dir, { kind: 'end', state: 'failed' }, { policy: 'stop', now: () => NOW + 2 })
  const before = bytesOf(b.env.LOOM_RUNS_ROOT)
  const out = R.scanRuns(b.repo, { env: b.env })
  assert.deepEqual(out.runs.map((x) => x.run_id), [idOf(NOW + 1, '88888888'), idOf(NOW, '00000000'), idOf(NOW, 'ffffffff')])
  assert.deepEqual(out.runs, R.listRuns(b.repo, { env: b.env }))
  assert.deepEqual(out.unreadable, [])
  assert.deepEqual(bytesOf(b.env.LOOM_RUNS_ROOT), before)
})

// 壊し方ごとの、読めない記録の種類（1 行目が正しい受付の行のときだけ値）と cause。
const BROKEN = [
  ['受付の行は正しく、後の行が JSON でない', 'verify', 'run_ref_broken', (dir) => writeFileSync(rowsFile(dir), `${readFileSync(rowsFile(dir), 'utf8')}{壊れた行\n`)],
  ['1 行目が JSON でない', null, 'run_ref_broken', (dir) => writeFileSync(rowsFile(dir), `壊れた行\n${readFileSync(rowsFile(dir), 'utf8')}`)],
  ['受付の行の run が記録の場所の名前と違う', null, 'run_ref_broken', (dir) => writeFileSync(rowsFile(dir), readFileSync(rowsFile(dir), 'utf8').replaceAll(path.basename(dir), idOf(NOW, 'dddddddd')))],
  ['rows.jsonl が無い', null, 'run_ref_broken', (dir) => rmSync(rowsFile(dir))],
  ['rows.jsonl が在るのに読めない（ディレクトリ）', null, 'run_record_failed', (dir) => { rmSync(rowsFile(dir)); mkdirSync(rowsFile(dir)) }],
]
for (const [what, kind, cause, damage] of BROKEN) {
  test(`scanRuns は読めない記録（${what}）を unreadable に { run_id, dir, run_kind, started_at, cause, reason } で返し、listRuns は今のまま除く`, (t) => {
    const b = box(t)
    const ok = openAt(b, NOW, '11111111')
    const bad = openAt(b, NOW + 5, '22222222', 'verify')
    damage(bad.dir)
    const { runs, unreadable } = R.scanRuns(b.repo, { env: b.env })
    assert.deepEqual(runs.map((x) => x.run_id), [ok.run_id])
    assert.equal(unreadable.length, 1)
    const { reason, ...rest } = unreadable[0]
    assert.deepEqual(rest, { run_id: bad.run_id, dir: bad.dir, run_kind: kind, started_at: iso(NOW + 5), cause })
    assert.ok(typeof reason === 'string' && reason.length > 0, '理由がある')
    assert.deepEqual(R.listRuns(b.repo, { env: b.env }), runs)
  })
}

test('scanRuns の unreadable は開始時刻の新しい順、同時刻は run ID の昇順', (t) => {
  const b = box(t)
  const ids = [[NOW, 'ffffffff'], [NOW + 1, '77777777'], [NOW, '00000000']].map(([ms, hex]) => { const r = openAt(b, ms, hex); rmSync(rowsFile(r.dir)); return r.run_id })
  assert.deepEqual(R.scanRuns(b.repo, { env: b.env }).unreadable.map((x) => x.run_id), [ids[1], ids[2], ids[0]])
})

test('scanRuns は RUN_ID_RE に合わない名前のディレクトリと、合う名前の通常のファイルを読めない記録に数えない', (t) => {
  const b = box(t)
  const ok = openAt(b, NOW, '11111111')
  mkdirSync(path.join(b.parent, 'stray'))
  mkdirSync(path.join(b.parent, `${idOf(NOW, '22222222')}.bak`))
  writeFileSync(path.join(b.parent, idOf(NOW, '33333333')), '記録の場所でない')
  const { runs, unreadable } = R.scanRuns(b.repo, { env: b.env })
  assert.deepEqual(runs.map((x) => x.run_id), [ok.run_id])
  assert.deepEqual(unreadable, [])
})

test('共通の親が無ければ scanRuns は両方空で、親を作らない', (t) => {
  const b = box(t)
  assert.deepEqual(R.scanRuns(b.repo, { env: b.env }), { runs: [], unreadable: [] })
  assert.equal(existsSync(b.env.LOOM_RUNS_ROOT), false)
})

test('共通の親が在るのに列挙できなければ scanRuns は run_record_failed で投げ、listRuns は今のまま [] を返す', (t) => {
  const b = box(t)
  mkdirSync(path.dirname(b.parent), { recursive: true })
  writeFileSync(b.parent, 'ディレクトリでない')
  assert.deepEqual(R.listRuns(b.repo, { env: b.env }), [])
  assert.throws(() => R.scanRuns(b.repo, { env: b.env }), causeIs('run_record_failed'))
})

test('共通の親を導けなければ scanRuns も listRuns も run_parent_unknown で投げ、ref を渡せば ref の親を列挙する', (t) => {
  const b = box(t)
  const r = openAt(b, NOW, '11111111')
  assert.throws(() => R.listRuns(null, { env: b.env }), causeIs('run_parent_unknown'))
  assert.throws(() => R.scanRuns(null, { env: b.env }), causeIs('run_parent_unknown'))
  const ref = { state: 'live', owner: 'loom', run_id: r.run_id, attempt_id: null, run_dir: r.dir, parent: b.parent }
  assert.deepEqual(R.scanRuns(null, { ref, env: b.env }).runs.map((x) => x.run_id), [r.run_id])
})

// ---------------- writeRunFile ----------------

function ownBoard(t, owner = 'retro') {
  const root = tmpRoot(t)
  const T = path.join(root, 'runs-root')
  process.env.LOOM_RUNS_ROOT = T
  t.after(() => { process.env.LOOM_RUNS_ROOT = SAFE_ROOT })
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, '.git'), { recursive: true })
  const state = makeState(root)
  const H = openLedger(skillFile(root, owner), state, { lockWaitMs: 50 })
  H.init(frame(), { repo })
  return { root, T, H, dir: H.runBinding().run_dir }
}

test('writeRunFile は型に合う名前を自分の run の記録の場所に書き、行を足さず、同じ名前は一時のファイルから置き換える（前の実体を書き換えない）', (t) => {
  const { root, H, dir } = ownBoard(t)
  const rows = readFileSync(rowsFile(dir), 'utf8')
  H.writeRunFile('report.json', '{"n":1}')
  assert.equal(readFileSync(path.join(dir, 'report.json'), 'utf8'), '{"n":1}')
  // 前の実体への別名。その場で書き換える実装なら、この中身も変わる。
  const alias = path.join(root, 'alias')
  linkSync(path.join(dir, 'report.json'), alias)
  H.writeRunFile('report.json', '{"n":2}')
  assert.equal(readFileSync(path.join(dir, 'report.json'), 'utf8'), '{"n":2}')
  assert.equal(readFileSync(alias, 'utf8'), '{"n":1}')
  H.writeRunFile('a-b_0.json', '{}')
  assert.deepEqual(readdirSync(dir).sort(), ['a-b_0.json', 'report.json', 'rows.jsonl'], '一時のファイルを残さない')
  assert.equal(readFileSync(rowsFile(dir), 'utf8'), rows)
})

for (const name of ['rows.jsonl', 'run.lock', 'Report.json', '.json', 'a.b.json', 'report.json.tmp', 'report', '../report.json', 'sub/report.json', 'report.json\n', '', undefined]) {
  test(`writeRunFile は型の外の名前 ${JSON.stringify(name)} を拒み、何も書かない`, (t) => {
    const { root, H } = ownBoard(t)
    const before = bytesOf(root)
    assert.throws(() => H.writeRunFile(name, '{}'), LedgerError)
    assert.deepEqual(bytesOf(root), before)
  })
}

test('writeRunFile は終わった run に書かず、前に書いた中身を保つ', (t) => {
  const { T, H } = ownBoard(t)
  H.writeRunFile('report.json', '{"n":1}')
  H.finish({ stop: 'complete' })
  const before = bytesOf(T)
  assert.throws(() => H.writeRunFile('report.json', '{"n":2}'), LedgerError)
  assert.throws(() => H.writeRunFile('other.json', '{}'), LedgerError)
  assert.deepEqual(bytesOf(T), before)
})

test('writeRunFile は own でない持ち主（単体スキル）を拒み、何も書かない', (t) => {
  const { T, H, dir } = ownBoard(t, 'verify')
  assert.ok(dir, '単体の run は開いている')
  const before = bytesOf(T)
  assert.throws(() => H.writeRunFile('report.json', '{}'), LedgerError)
  assert.deepEqual(bytesOf(T), before)
})

test('記録の場所に書けなければ writeRunFile は run_record_failed で投げ、前の中身を保つ', (t) => {
  const { T, H, dir } = ownBoard(t)
  H.writeRunFile('report.json', '{"n":1}')
  const before = bytesOf(T)
  chmodSync(dir, 0o555)
  try { assert.throws(() => H.writeRunFile('report.json', '{"n":2}'), causeIs('run_record_failed')) } finally { chmodSync(dir, 0o755) }
  assert.deepEqual(bytesOf(T), before)
})
