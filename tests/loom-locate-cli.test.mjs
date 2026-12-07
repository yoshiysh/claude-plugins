// locate の CLI（scripts/locate-cli.mjs）の決定性・正規化・query・裏取りの
// 記録・対応表の持ち越し（init --store）を、子プロセスとして流して確かめる。
// 題材 fixture の固定（13 ケースの内訳と前提）もここで照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MAX_AGENTS_PER_CALL, commonContextBytes, enumerateTree, extractNames, termBytes } from '../.agents/skills/locate/scripts/locate-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, '.agents', 'skills', 'locate', 'scripts', 'locate-cli.mjs')
const SUBJECT = path.join(ROOT, 'tests', 'fixtures', 'coverage-search-subject')

function run(args, opts = {}) {
  const out = spawnSync('node', [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) } })
  let body = null
  try { body = JSON.parse(out.stdout) } catch { /* 失敗時に stdout を assert で出す */ }
  return { status: out.status, body, stdout: out.stdout, stderr: out.stderr }
}
function tmp(t, name) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), name)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
function mkRepo(t, files) {
  const d = tmp(t, 'cs-repo-')
  for (const [p, content] of Object.entries(files)) {
    const f = path.join(d, p)
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, content)
  }
  return d
}
const stateIn = (t) => path.join(tmp(t, 'cs-state-'), 'state')
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
function initOk(t, repo, terms) {
  const st = stateIn(t)
  const r = run(['init', '--state', st, '--repo', repo, ...terms.flatMap((x) => ['--term', x])])
  assert.equal(r.status, 0, r.stdout)
  return st
}
// 提案の段を 1 回分流す。proposals は {用語: [{names, paths}]}、空配列は提案なし。
function writeProposeResult(st, call, worker, obj) {
  const rf = path.join(st, 'locate', 'results', `${call}-${worker}.json`)
  mkdirSync(path.dirname(rf), { recursive: true })
  writeFileSync(rf, JSON.stringify(obj))
  return rf
}
function writeVerifyResult(st, call, worker, obj) {
  const rf = path.join(st, 'locate', 'verify', `${call}-${worker}`, 'result.json')
  mkdirSync(path.dirname(rf), { recursive: true })
  writeFileSync(rf, JSON.stringify(obj))
  return rf
}
function proposeRound(t, st, proposals) {
  const nx = run(['next', '--state', st])
  assert.equal(nx.status, 0, nx.stdout)
  assert.equal(nx.body.stage, 'propose')
  const call = nx.body.call
  const workers = []
  for (let i = 1; i <= nx.body.rows; i++) {
    const cl = run(['claim', '--state', st, '--call', call, '--worker', `w${i}`])
    assert.equal(cl.status, 0, cl.stdout)
    workers.push(cl.body)
  }
  for (const w of workers) {
    const basis = Object.fromEntries(w.files.map((f) => [f.path, f.hash]))
    const res = {
      terms: w.terms.map((tm) => ({ term: tm.term, proposals: proposals[tm.term] || [] })),
      basis_hashes: basis,
    }
    writeProposeResult(st, call, w.worker, res)
    const sb = run(['submit', '--state', st, '--call', call, '--worker', w.worker])
    assert.equal(sb.status, 0, sb.stdout)
  }
  const ig = run(['ingest', '--state', st, '--call', call])
  assert.equal(ig.status, 0, ig.stdout)
  return call
}
// 裏取りの段を 1 回分流す。arrive は、claim の対応（id・用語・名前だけ）から
// 着いたパスを決める関数。呼び出し側が対応表を読んで決める。
function verifyRound(t, st, arrive) {
  const nx = run(['next', '--state', st])
  assert.equal(nx.status, 0, nx.stdout)
  assert.equal(nx.body.stage, 'verify')
  const call = nx.body.call
  for (let i = 1; i <= nx.body.rows; i++) {
    const cl = run(['claim', '--state', st, '--call', call, '--worker', `w${i}`])
    assert.equal(cl.status, 0, cl.stdout)
    const verdicts = cl.body.entries.map((e) => ({ entry: e.id, searches: 1, arrived_path: arrive(e) }))
    writeVerifyResult(st, call, `w${i}`, { verdicts })
    const sb = run(['submit', '--state', st, '--call', call, '--worker', `w${i}`])
    assert.equal(sb.status, 0, sb.stdout)
  }
  const ig = run(['ingest', '--state', st, '--call', call])
  assert.equal(ig.status, 0, ig.stdout)
  return call
}

test('init: 列挙は .git と node_modules と 0 バイトを除き、辞書順で決定的', (t) => {
  const repo = mkRepo(t, {
    'b/two.ts': 'export const two = 2\n',
    'a/one.ts': 'export const one = 1\n',
    '.git/config': '[core]\n',
    'node_modules/x/index.js': 'x\n',
    'empty.ts': '',
  })
  const f1 = readJson(path.join(initOk(t, repo, ['one']), 'locate', 'files.json'))
  const f2 = readJson(path.join(initOk(t, repo, ['one']), 'locate', 'files.json'))
  assert.deepEqual(f1, f2)
  assert.deepEqual(f1.files.map((f) => f.path), ['a/one.ts', 'b/two.ts'])
  const st = initOk(t, repo, ['one'])
  const map = readJson(path.join(st, 'locate', 'map.json'))
  assert.equal(map.format, 'coverage-search.map/2')
  assert.deepEqual(map.entries, [])
  for (const f of f1.files) assert.ok(existsSync(path.join(st, 'locate', 'snap', `${f.hash}.txt`)), `写しがある: ${f.path}`)
})

test('init: stateDir が対象ツリーの中なら、state を作らず終了状態 2 で拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const inside = path.join(repo, 'state')
  const r = run(['init', '--state', inside, '--repo', repo, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  assert.ok(r.body.problems.length >= 1)
  assert.ok(!existsSync(path.join(inside, 'locate', 'map.json')))

  // symlink 経由で対象ツリーの中を指す --state / --store も作らず終了状態 2 で拒否する
  const outer = tmp(t, 'loc-sym-')
  const linkToRepo = path.join(outer, 'link-repo')
  symlinkSync(repo, linkToRepo)
  const rSymState = run(['init', '--state', path.join(linkToRepo, 'sym-state'), '--repo', repo, '--term', 'a'])
  assert.equal(rSymState.status, 2, rSymState.stdout)
  assert.ok(!existsSync(path.join(repo, 'sym-state')))
  const rSymStore = run(['init', '--store', path.join(linkToRepo, 'sym-store'), '--repo', repo, '--term', 'a'])
  assert.equal(rSymStore.status, 2, rSymStore.stdout)
  assert.ok(!existsSync(path.join(repo, 'sym-store')))
})

test('init: 対応表が既にある --state は拒否し、持ち越すなら --store で新しい run を作るよう案内する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const before = readFileSync(path.join(st, 'locate', 'map.json'), 'utf8')
  const r = run(['init', '--state', st, '--repo', repo, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  assert.ok(r.body.problems.join(' ').includes('--store'), r.stdout)
  assert.equal(readFileSync(path.join(st, 'locate', 'map.json'), 'utf8'), before, '既存の対応表を変えない')
})

test('init: 用語 0 件と実在しない repo を拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const r1 = run(['init', '--state', stateIn(t), '--repo', repo])
  assert.equal(r1.status, 2, r1.stdout)
  assert.ok(r1.body.problems.some((p) => p.includes('用語')))
  const r2 = run(['init', '--state', stateIn(t), '--repo', path.join(repo, 'nope'), '--term', 'a'])
  assert.equal(r2.status, 2, r2.stdout)
  assert.ok(r2.body.problems.some((p) => p.includes('実在しない')))
})

test('正規化: 照合キーは NFC・空白・英字の大小を吸収する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = stateIn(t)
  const r = run(['init', '--state', st, '--repo', repo, '--term', ' Foo  Bar ', '--term', 'ガ'])
  assert.equal(r.status, 0, r.stdout)
  const meta = readJson(path.join(st, 'locate', 'meta.json'))
  assert.deepEqual(meta.terms.map((x) => x.normalized_term), ['foo bar', 'ガ'])
  // 大小と空白の違う書き方でも、未登録ではなく「対応が無い」になる。
  const q = run(['query', '--state', st, '--term', 'FOO BAR'])
  assert.equal(q.status, 0, q.stdout)
  assert.equal(q.body.status, 'not_found')
  assert.equal(q.body.reason, 'no_correspondence')
  // 分解した濁点（カ + ゙）は NFC で合成され、登録済みの用語として引ける。
  const q2 = run(['query', '--state', st, '--term', 'ガ'])
  assert.equal(q2.body.reason, 'no_correspondence')
})

test('一連の流れ: 提案 → 決定的な照合 → 裏取り → query と status の開示', (t) => {
  const terms = ['あとで買う', 'ポイント失効', '在庫の引き当て', 'ギフト包装']
  const st = initOk(t, SUBJECT, terms)
  // 提案の段。開いた呼び出しがある間、next は同じ呼び出しを返し、裏取りの段は始まらない。
  const nx = run(['next', '--state', st])
  assert.equal(nx.body.stage, 'propose')
  assert.ok(nx.body.rows >= 1 && nx.body.rows <= MAX_AGENTS_PER_CALL)
  const args = readJson(nx.body.args_path)
  assert.equal(args.wave.rows[0].model, 'opus')
  const nx2 = run(['next', '--state', st])
  assert.equal(nx2.body.call, nx.body.call)
  assert.equal(nx2.body.stage, 'propose')
  const cl = run(['claim', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(cl.status, 0, cl.stdout)
  assert.deepEqual(cl.body.terms.map((x) => x.term), terms)
  assert.ok(cl.body.names.includes('wishlist'))
  for (const f of cl.body.files) assert.ok(existsSync(f.snap))
  const basis = Object.fromEntries(cl.body.files.map((f) => [f.path, f.hash]))
  const res = {
    terms: [
      { term: 'あとで買う', proposals: [{ names: ['WishlistService'], paths: ['src/domain/cart/wishlist.service.ts'] }] },
      {
        term: 'ポイント失効',
        proposals: [
          { names: ['pointsBalance'], paths: ['src/domain/loyalty/points-balance.service.ts'] },
          { names: ['PointsExpirationService'], paths: ['src/domain/loyalty/points-expiration.service.ts'] },
        ],
      },
      { term: '在庫の引き当て', proposals: [{ names: ['reserve'], paths: ['src/domain/inventory/reservation.service.ts'] }] },
      { term: 'ギフト包装', proposals: [] },
    ],
    basis_hashes: basis,
  }
  writeProposeResult(st, nx.body.call, 'w1', res)
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(sb.status, 0, sb.stdout)
  assert.equal(sb.body.recorded.proposals, 4)
  // 提出済みの担当への再提出は拒否する。
  const sb2 = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(sb2.status, 2, sb2.stdout)
  const ig = run(['ingest', '--state', st, '--call', nx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  // 裏取りの段。決定的な照合で、名前が対応先に無い対応は既に落ちている。
  const vx = run(['next', '--state', st])
  assert.equal(vx.body.stage, 'verify')
  const map = readJson(path.join(st, 'locate', 'map.json'))
  const byName = Object.fromEntries(map.entries.map((e) => [e.names[0], e]))
  assert.equal(byName.pointsBalance.status, 'rejected')
  assert.equal(byName.pointsBalance.evidence.kind, 'deterministic')
  assert.equal(byName.WishlistService.status, 'proposed')
  // 裏取り役の claim はパスを伏せる。
  const vc = run(['claim', '--state', st, '--call', vx.body.call, '--worker', 'w1'])
  assert.equal(vc.status, 0, vc.stdout)
  for (const e of vc.body.entries) assert.ok(!('paths' in e))
  assert.ok(!vc.stdout.includes('wishlist.service.ts'))
  assert.deepEqual(vc.body.entries.map((e) => e.id).sort(), [byName.WishlistService.id, byName.PointsExpirationService.id, byName.reserve.id].sort())
  // 裏取り役は search で探し、着いたパスを出す。在庫の引き当ては違うファイルに着いたので落ちる。
  const sr = run(['search', '--state', st, '--name', 'wishlist.service'])
  assert.equal(sr.body.candidates[0].path, 'src/domain/cart/wishlist.service.ts')
  assert.equal(sr.body.candidates[0].tier, 1)
  writeVerifyResult(st, vx.body.call, 'w1', {
    verdicts: [
      { entry: byName.WishlistService.id, arrived_path: 'src/domain/cart/wishlist.service.ts', searches: 1 },
      { entry: byName.PointsExpirationService.id, arrived_path: 'src/domain/loyalty/points-expiration.service.ts', searches: 2 },
      { entry: byName.reserve.id, arrived_path: 'src/domain/inventory/stock.service.ts', searches: 3 },
    ],
  })
  const vs = run(['submit', '--state', st, '--call', vx.body.call, '--worker', 'w1'])
  assert.equal(vs.status, 0, vs.stdout)
  assert.deepEqual(vs.body.recorded, { verified: 2, rejected: 1 })
  const usage = path.join(tmp(t, 'cs-result-'), 'usage.json')
  writeFileSync(usage, JSON.stringify({ usage: { total_tokens: 123 } }))
  const vi = run(['ingest', '--state', st, '--call', vx.body.call, '--result', usage])
  assert.equal(vi.status, 0, vi.stdout)
  const meta = readJson(path.join(st, 'locate', 'meta.json'))
  assert.equal(meta.calls.find((c) => c.id === vx.body.call).launch.tokens, 123)
  const fin = run(['next', '--state', st])
  assert.equal(fin.body.stop, true)
  // query: 使用可の対応だけが使え、根拠（basis）が付く。basis のパスは写しの中だけ。
  const files = readJson(path.join(st, 'locate', 'files.json')).files.map((f) => f.path)
  const q1 = run(['query', '--state', st, '--term', 'あとで買う'])
  assert.equal(q1.body.status, 'found')
  assert.deepEqual(q1.body.paths, ['src/domain/cart/wishlist.service.ts'])
  assert.deepEqual(q1.body.basis[0].names, ['WishlistService'])
  for (const b of q1.body.basis) for (const p of b.paths) assert.ok(files.includes(p))
  const q2 = run(['query', '--state', st, '--term', 'ポイント失効'])
  assert.equal(q2.body.status, 'found')
  const q3 = run(['query', '--state', st, '--term', '在庫の引き当て'])
  assert.deepEqual([q3.body.status, q3.body.reason], ['not_found', 'no_correspondence'])
  const q4 = run(['query', '--state', st, '--term', '定期購入'])
  assert.deepEqual([q4.body.status, q4.body.reason, q4.body.term], ['not_found', 'unregistered', '定期購入'])
  // status: 件数と、作れなかった用語の内訳（裏取りに落ちた用語と提案が作れなかった用語）。
  const stt = run(['status', '--state', st])
  assert.equal(stt.body.total_terms, 4)
  assert.deepEqual(stt.body.by_status, { proposed: 0, verified: 2, rejected: 2, invalid: 0 })
  assert.equal(stt.body.failed_terms.heading, '対応が作れなかった用語')
  assert.deepEqual(stt.body.failed_terms.rejected, ['在庫の引き当て'])
  assert.deepEqual(stt.body.failed_terms.no_proposal, ['ギフト包装'])
})

test('query の順序: 主たる対応（提案の先頭）を先頭に、提案の順序のまま返す。辞書順に並べ替えない', (t) => {
  // 辞書順では api < domain < ui になる並びで、提案の順序と食い違う題材にする。
  const repo = mkRepo(t, {
    'src/api/thing.controller.ts': 'import { ThingService } from "../domain/thing/thing.service"\nexport const thingController = { get: () => new ThingService().state() }\n',
    'src/domain/thing/thing.service.ts': 'export class ThingService { state() { return "on" } }\n',
    'src/ui/ThingView.tsx': 'export const ThingView = () => null\n',
  })
  const st = initOk(t, repo, ['ものの状態'])
  proposeRound(t, st, {
    'ものの状態': [
      // 主たる対応を先頭に置く。paths の中でも実体のファイルを先頭に置く
      // （辞書順では api のファイルの方が前になる）。
      { names: ['ThingService'], paths: ['src/domain/thing/thing.service.ts', 'src/api/thing.controller.ts'] },
      { names: ['ThingView'], paths: ['src/ui/ThingView.tsx'] },
    ],
  })
  const byId = Object.fromEntries(readJson(path.join(st, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  verifyRound(t, st, (e) => byId[e.id].paths[0])
  const fin = run(['next', '--state', st])
  assert.equal(fin.body.stop, true)
  const q = run(['query', '--state', st, '--term', 'ものの状態'])
  assert.equal(q.body.status, 'found')
  // 提案の順序のまま。辞書順（api → domain → ui）にはならない。
  assert.deepEqual(q.body.paths, ['src/domain/thing/thing.service.ts', 'src/api/thing.controller.ts', 'src/ui/ThingView.tsx'])
  assert.deepEqual(q.body.basis.map((b) => b.paths[0]), ['src/domain/thing/thing.service.ts', 'src/ui/ThingView.tsx'])
  // 決定的であること: 同じ query を繰り返しても同じ結果になる。
  const q2 = run(['query', '--state', st, '--term', 'ものの状態'])
  assert.deepEqual(q2.body, q.body)
})

test('search: 第 1 はパス要素の一致（短い順）、第 2 は内容の出現回数順。limit で切る', (t) => {
  const repo = mkRepo(t, {
    'src/foo/bar.ts': 'alpha alpha alpha\n',
    'src/foo/delta.ts': 'beta alpha beta\n',
    'src/foo/gamma.ts': 'alphabet soup\n',
    'src/alpha/beta.ts': 'nothing here\n',
    'src/z/alpha.ts': 'alpha\n',
    'src/long/path/alpha.ts': 'alpha alpha\n',
  })
  const st = initOk(t, repo, ['alpha'])
  const r = run(['search', '--state', st, '--name', 'alpha'])
  assert.equal(r.status, 0, r.stdout)
  assert.deepEqual(r.body.candidates.map((c) => c.path), [
    'src/z/alpha.ts', 'src/alpha/beta.ts', 'src/long/path/alpha.ts', 'src/foo/bar.ts', 'src/foo/delta.ts',
  ])
  assert.deepEqual(r.body.candidates.map((c) => c.tier), [1, 1, 1, 2, 2])
  assert.equal(r.body.candidates[3].count, 3)
  const r2 = run(['search', '--state', st, '--name', 'alpha', '--limit', '2'])
  assert.equal(r2.body.candidates.length, 2)
})

test('hash の変化: 依った hash の違う提出は受け付けず、使用可の対応は無効になる', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  const nx = run(['next', '--state', st])
  const cl = run(['claim', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  const basis = Object.fromEntries(cl.body.files.map((f) => [f.path, f.hash]))
  // ファイルが変わった後の提出は、依った写しの hash が今と違うので受け付けない。
  writeFileSync(path.join(repo, 'src/thing.ts'), 'export const thing = 2\n')
  writeProposeResult(st, nx.body.call, 'w1', { terms: [{ term: 'thing', proposals: [{ names: ['thing'], paths: ['src/thing.ts'] }] }], basis_hashes: basis })
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(sb.status, 2, sb.stdout)
  assert.ok(sb.body.problems.join(' ').includes('hash'))
  // 別の run では、裏取りまで通した後にファイルを変えると、対応は無効になり query は返さない。
  const repo2 = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st2 = initOk(t, repo2, ['thing'])
  proposeRound(t, st2, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const vx = run(['next', '--state', st2])
  assert.equal(vx.body.stage, 'verify')
  const vc = run(['claim', '--state', st2, '--call', vx.body.call, '--worker', 'w1'])
  writeVerifyResult(st2, vx.body.call, 'w1', { verdicts: [{ entry: vc.body.entries[0].id, arrived_path: 'src/thing.ts', searches: 1 }] })
  assert.equal(run(['submit', '--state', st2, '--call', vx.body.call, '--worker', 'w1']).status, 0)
  assert.equal(run(['ingest', '--state', st2, '--call', vx.body.call]).status, 0)
  assert.equal(run(['query', '--state', st2, '--term', 'thing']).body.status, 'found')
  writeFileSync(path.join(repo2, 'src/thing.ts'), 'export const thing = 2\n')
  const q = run(['query', '--state', st2, '--term', 'thing'])
  assert.equal(q.body.status, 'not_found')
  const stt = run(['status', '--state', st2])
  assert.equal(stt.body.by_status.invalid, 1)
})

test('lock: 待ちが上限を超えると state を変えず終了状態 3 で返す', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  writeFileSync(path.join(st, 'locate', 'search.lock'), 'held-by-another-process')
  const r = run(['next', '--state', st], { env: { LOCATE_LOCK_WAIT_MS: '300' } })
  assert.equal(r.status, 3, r.stdout)
  assert.ok(r.body.problems.length >= 1)
})

test('lock: mtime の古い（stale な）lock でも、待ちが上限を超えたら終了状態 3 で返す', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const lock = path.join(st, 'locate', 'search.lock')
  writeFileSync(lock, 'held-by-a-dead-process')
  const old = new Date(Date.now() - 120000)
  utimesSync(lock, old, old)
  const r = run(['next', '--state', st], { env: { LOCATE_LOCK_WAIT_MS: '300' } })
  assert.equal(r.status, 3, r.stdout)
  assert.ok(r.body.problems.length >= 1)
  assert.match(r.body.problems[0], /手で消/)
})

test('形式の違う対応表や読めない対応表は読み込みで終了状態 2 で拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const mp = path.join(st, 'locate', 'map.json')
  const map = readJson(mp)
  map.format = 'coverage-search.map/0'
  writeFileSync(mp, JSON.stringify(map))
  const r = run(['query', '--state', st, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  // map.json がディレクトリに置き換わっていても終了状態 1 にならず 2 で拒否する。
  rmSync(mp)
  mkdirSync(mp)
  const r2 = run(['query', '--state', st, '--term', 'a'])
  assert.equal(r2.status, 2, r2.stdout)
  assert.match(r2.body.problems[0], /読めない/)
})

test('裏取り役の提出なしは、呼び出しが閉じた時点で裏取り落ちとして開示される', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  proposeRound(t, st, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const vx = run(['next', '--state', st])
  assert.equal(vx.body.stage, 'verify')
  // claim も submit もせずに呼び出しを閉じる。
  const ig = run(['ingest', '--state', st, '--call', vx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  assert.equal(ig.body.finalized.entries, 1)
  const map = readJson(path.join(st, 'locate', 'map.json'))
  assert.equal(map.entries[0].status, 'rejected')
  assert.equal(map.entries[0].evidence.kind, 'no_submit')
  assert.equal(map.entries[0].evidence.reason, '提出なし')
  const stt = run(['status', '--state', st])
  assert.deepEqual(stt.body.failed_terms.rejected, ['thing'])
  assert.equal(run(['query', '--state', st, '--term', 'thing']).body.status, 'not_found')
})

test('題材 fixture: 13 ケースと正解表が固定の内訳と一致し、正解のパスが実在する', () => {
  const expected = readJson(path.join(SUBJECT, 'expected.json'))
  assert.equal(expected.length, 13)
  assert.deepEqual(expected.map((c) => c.id), Array.from({ length: 13 }, (_, i) => `CS-${String(i + 1).padStart(2, '0')}`))
  const counts = {}
  for (const c of expected) counts[c.type] = (counts[c.type] || 0) + 1
  assert.deepEqual(counts, { '語彙のずれる': 6, '名前から分かる': 4, '対応の無い': 3 })
  for (const c of expected) {
    if (c.type === '対応の無い') assert.deepEqual(c.expected_paths, [])
    for (const p of c.expected_paths) {
      const f = path.join(SUBJECT, p)
      assert.ok(existsSync(f) && statSync(f).size > 0, `正解のパスが実在する: ${p}`)
    }
  }
  // 取り違え先の近名ファイルと、設計書と層の説明が置かれている。
  for (const p of ['src/domain/loyalty/points-balance.service.ts', 'src/jobs/loyalty/points-expiration.job.ts', 'src/domain/inventory/stock.service.ts', 'src/domain/support/returns-policy.ts', 'src/api/support.controller.ts', 'README.md', 'docs/architecture.md']) {
    assert.ok(existsSync(path.join(SUBJECT, p)), `題材にある: ${p}`)
  }
  // 題材の前提: 用語集・対応表の類は置かず、ファイル総数は 84 件
  // （expected.json を除く）。語彙のずれるケースの正解ファイルは用語の文字列を含まない。
  assert.ok(!existsSync(path.join(SUBJECT, 'docs', 'glossary.md')), '用語集は置かない')
  const allFiles = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name)
      if (e.isDirectory()) walk(f)
      else allFiles.push(f)
    }
  }
  walk(SUBJECT)
  assert.equal(allFiles.filter((f) => path.basename(f) !== 'expected.json').length, 84)
  for (const c of expected) {
    if (c.type !== '語彙のずれる') continue
    for (const p of c.expected_paths) {
      const body = readFileSync(path.join(SUBJECT, p), 'utf8')
      assert.ok(!body.includes(c.term), `正解ファイルは用語「${c.term}」を含まない: ${p}`)
    }
  }
})

test('列挙: symlink はディレクトリを辿らず、ファイルは辿り、壊れたものは捨てる', (t) => {
  const repo = mkRepo(t, {
    'real/file.ts': 'export const x = 1\n',
    'plain.ts': 'export const y = 1\n',
  })
  symlinkSync(path.join(repo, 'real'), path.join(repo, 'dirlink'))
  symlinkSync(path.join(repo, 'plain.ts'), path.join(repo, 'filelink.ts'))
  symlinkSync(path.join(repo, 'gone.ts'), path.join(repo, 'broken.ts'))
  const st = initOk(t, repo, ['x'])
  const files = readJson(path.join(st, 'locate', 'files.json')).files.map((f) => f.path)
  // dirlink の下（real/file.ts の二重計上）は無く、filelink.ts はリンクの path で入り、broken.ts は捨てられる。
  assert.deepEqual(files, ['filelink.ts', 'plain.ts', 'real/file.ts'])
})

test('詰め合わせ: 共通分は 1 回だけ数える。用語が 33 件でも提案は 1 体に収まり、裏取りの段が予算切れにならない', (t) => {
  const files = {}
  for (let i = 0; i < 40; i++) {
    const nn = String(i).padStart(2, '0')
    files[`src/mod${nn}/feature-${nn}-service.ts`] = `export class Feature${nn}Service {\n  load() { return feature${nn}Helper() }\n}\nconst feature${nn}Helper = () => feature${nn}Value\nconst feature${nn}Value = ${i}\n`
  }
  const repo = mkRepo(t, files)
  const found = enumerateTree(repo)
  const names = extractNames(found)
  const common = commonContextBytes(found.map((f) => f.path), names)
  const terms = Array.from({ length: 33 }, (_, i) => `t${i + 1}`)
  const sum = terms.reduce((a, x) => a + termBytes(x), 0)
  assert.ok(common > sum + 200, `前提: 共通分 ${common} が用語の合計 ${sum} より大きい`)
  // 線は共通分 + 用語の合計 + 余り。共通分を用語ごとに重ねて数えると 1 用語ずつに割れる線。
  const line = common + sum + 200
  const rolesFile = path.join(tmp(t, 'cs-roles-'), 'roles.json')
  writeFileSync(rolesFile, JSON.stringify({
    proposer: { model: 'opus', effort: 'medium', context_tokens: line * 2 },
    verifier: { model: 'sonnet', effort: 'high', context_tokens: 1000000 },
  }))
  const st = stateIn(t)
  const r = run(['init', '--state', st, '--repo', repo, '--roles', rolesFile, ...terms.flatMap((x) => ['--term', x])])
  assert.equal(r.status, 0, r.stdout)
  proposeRound(t, st, { t1: [{ names: ['Feature00Service'], paths: ['src/mod00/feature-00-service.ts'] }] })
  const meta = readJson(path.join(st, 'locate', 'meta.json'))
  assert.equal(meta.agents_launched, 1, '提案の段は 1 体で済む')
  const byId = Object.fromEntries(readJson(path.join(st, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  // 既定の上限 32 の残りで裏取りの段が始まる（verifyRound が段を照らす）。
  verifyRound(t, st, (e) => byId[e.id].paths[0])
  const fin = run(['next', '--state', st])
  assert.equal(fin.body.stop, true)
  const q = run(['query', '--state', st, '--term', 't1'])
  assert.equal(q.body.status, 'found')
})

test('詰め合わせ: 共通分だけで線を超えるときは、用語 1 件ずつの詰め合わせになる', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const found = enumerateTree(repo)
  const common = commonContextBytes(found.map((f) => f.path), extractNames(found))
  assert.ok(common > 50, `前提: 共通分 ${common} が線 50 を超える`)
  const rolesFile = path.join(tmp(t, 'cs-roles-'), 'roles.json')
  writeFileSync(rolesFile, JSON.stringify({
    proposer: { model: 'opus', effort: 'medium', context_tokens: 100 },
    verifier: { model: 'sonnet', effort: 'high', context_tokens: 1000000 },
  }))
  const st = stateIn(t)
  const r = run(['init', '--state', st, '--repo', repo, '--roles', rolesFile, '--term', 'alpha', '--term', 'beta', '--term', 'gamma'])
  assert.equal(r.status, 0, r.stdout)
  const nx = run(['next', '--state', st])
  assert.equal(nx.body.stage, 'propose')
  assert.equal(nx.body.rows, 3, '分けても共通分は減らないので、用語 1 件ずつが最小の単位')
  for (let i = 1; i <= 3; i++) {
    const cl = run(['claim', '--state', st, '--call', nx.body.call, '--worker', `w${i}`])
    assert.equal(cl.body.terms.length, 1)
  }
})

test('裏取りの作業集合: 役用ディレクトリに対応のパスは無く、結果ファイルは ingest が提出する', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  proposeRound(t, st, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const vx = run(['next', '--state', st])
  assert.equal(vx.body.stage, 'verify')
  const wd = path.join(st, 'locate', 'verify', `${vx.body.call}-w1`)
  const assignment = readJson(path.join(wd, 'assignment.json'))
  assert.equal(assignment.entries.length, 1)
  assert.deepEqual(Object.keys(assignment.entries[0]).sort(), ['id', 'names', 'term'])
  // 役用ディレクトリのどの JSON にも、対応（用語と paths の組）は存在しない。
  assert.deepEqual(readJson(path.join(wd, 'locate', 'map.json')).entries, [])
  for (const f of readdirSync(wd, { recursive: true }).filter((x) => x.endsWith('.json'))) {
    const doc = JSON.parse(readFileSync(path.join(wd, f), 'utf8'))
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk)
      if (v && typeof v === 'object') {
        assert.ok(!('paths' in v && 'term' in v), `${f}: 対応の形（term と paths の組）が作業集合に無い`)
        Object.values(v).forEach(walk)
      }
    }
    walk(doc)
  }
  // search は役用ディレクトリを state として流れる。
  const sr = run(['search', '--state', wd, '--name', 'thing'])
  assert.equal(sr.status, 0, sr.stdout)
  assert.equal(sr.body.candidates[0].path, 'src/thing.ts')
  // 役は結果ファイルだけを書き、提出は ingest が行う。
  writeFileSync(path.join(wd, 'result.json'), JSON.stringify({ verdicts: [{ entry: assignment.entries[0].id, searches: 1, arrived_path: 'src/thing.ts' }] }))
  const ig = run(['ingest', '--state', st, '--call', vx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  assert.equal(ig.body.submitted_results, 1)
  assert.equal(readJson(path.join(st, 'locate', 'map.json')).entries[0].status, 'verified')
  assert.equal(run(['query', '--state', st, '--term', 'thing']).body.status, 'found')
})

test('ingest: 裏取り役の result.json が壊れた symlink でも ingest 全体が落ちず呼び出しを閉じる', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  proposeRound(t, st, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const vx = run(['next', '--state', st])
  assert.equal(vx.body.stage, 'verify')
  const wd = path.join(st, 'locate', 'verify', `${vx.body.call}-w1`)
  symlinkSync(path.join(tmp(t, 'cs-missing-'), 'nope.json'), path.join(wd, 'result.json'))
  const ig = run(['ingest', '--state', st, '--call', vx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  assert.equal(ig.body.closed, true)
  assert.equal(ig.body.result_problems.length, 1)
  assert.equal(readJson(path.join(st, 'locate', 'map.json')).entries[0].evidence.kind, 'no_submit')
})

test('query と status: 主たる対応が落ちたら先頭は次の使用可の対応になり、開示の区分が用語を漏らさない', (t) => {
  const repo = mkRepo(t, {
    'src/domain/thing/thing.service.ts': 'export class ThingService { state() { return "on" } }\n',
    'src/ui/ThingView.tsx': 'export const ThingView = () => null\n',
  })
  const st = initOk(t, repo, ['ものの状態'])
  proposeRound(t, st, {
    'ものの状態': [
      { names: ['ThingService'], paths: ['src/domain/thing/thing.service.ts'] },
      { names: ['ThingView'], paths: ['src/ui/ThingView.tsx'] },
    ],
  })
  const byId = Object.fromEntries(readJson(path.join(st, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  verifyRound(t, st, (e) => (byId[e.id].names[0] === 'ThingService' ? null : byId[e.id].paths[0]))
  const q = run(['query', '--state', st, '--term', 'ものの状態'])
  assert.equal(q.body.status, 'found')
  assert.deepEqual(q.body.paths, ['src/ui/ThingView.tsx'], '主たる対応が落ちたので、先頭は使用可の従の対応')
  const stt = run(['status', '--state', st])
  for (const k of ['rejected', 'no_proposal', 'invalid', 'proposed']) assert.deepEqual(stt.body.failed_terms[k], [], `${k} に用語は載らない（使用可がある）`)

  // 無効だけの用語は invalid の区分に載る。
  const repo2 = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st2 = initOk(t, repo2, ['thing'])
  proposeRound(t, st2, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const byId2 = Object.fromEntries(readJson(path.join(st2, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  verifyRound(t, st2, (e) => byId2[e.id].paths[0])
  assert.equal(run(['query', '--state', st2, '--term', 'thing']).body.status, 'found')
  writeFileSync(path.join(repo2, 'src/thing.ts'), 'export const thing = 2\n')
  const stt2 = run(['status', '--state', st2])
  assert.deepEqual(stt2.body.failed_terms.invalid, ['thing'])
  assert.equal(run(['query', '--state', st2, '--term', 'thing']).body.status, 'not_found')

  // 提案済みだけの用語は proposed の区分に載る。
  const repo3 = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st3 = initOk(t, repo3, ['thing'])
  proposeRound(t, st3, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const stt3 = run(['status', '--state', st3])
  assert.deepEqual(stt3.body.failed_terms.proposed, ['thing'])
  assert.deepEqual(stt3.body.failed_terms.no_proposal, [])
})

test('裏取りの提出: 途中で対象ファイルが変わって対応が無効になっても、提出は詰まらない', (t) => {
  const setup = () => {
    const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
    const st = initOk(t, repo, ['thing'])
    proposeRound(t, st, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
    const vx = run(['next', '--state', st])
    assert.equal(vx.body.stage, 'verify')
    const vc = run(['claim', '--state', st, '--call', vx.body.call, '--worker', 'w1'])
    return { repo, st, call: vx.body.call, entry: vc.body.entries[0].id }
  }
  // verdicts に無効になった対応を含める場合。
  const a = setup()
  writeFileSync(path.join(a.repo, 'src/thing.ts'), 'export const thing = 2\n')
  writeVerifyResult(a.st, a.call, 'w1', { verdicts: [{ entry: a.entry, searches: 1, arrived_path: 'src/thing.ts' }] })
  const sb1 = run(['submit', '--state', a.st, '--call', a.call, '--worker', 'w1'])
  assert.equal(sb1.status, 0, sb1.stdout)
  assert.deepEqual(sb1.body.recorded, { verified: 0, rejected: 0 })
  assert.equal(readJson(path.join(a.st, 'locate', 'map.json')).entries[0].status, 'invalid')
  // verdicts から無効になった対応を外す場合。
  const b = setup()
  writeFileSync(path.join(b.repo, 'src/thing.ts'), 'export const thing = 2\n')
  writeVerifyResult(b.st, b.call, 'w1', { verdicts: [] })
  const sb2 = run(['submit', '--state', b.st, '--call', b.call, '--worker', 'w1'])
  assert.equal(sb2.status, 0, sb2.stdout)
  assert.deepEqual(sb2.body.recorded, { verified: 0, rejected: 0 })
})

test('提出の拒否: refresh の結果は保存され、claim が今の hash を返すので提出し直せる', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  const nx = run(['next', '--state', st])
  const cl = run(['claim', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  const oldHash = cl.body.files[0].hash
  writeFileSync(path.join(repo, 'src/thing.ts'), 'export const thing = 2\n')
  const writeFor = (hash) => {
    writeProposeResult(st, nx.body.call, 'w1', { terms: [{ term: 'thing', proposals: [{ names: ['thing'], paths: ['src/thing.ts'] }] }], basis_hashes: { 'src/thing.ts': hash } })
  }
  writeFor(oldHash)
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(sb.status, 2, sb.stdout)
  assert.ok(sb.body.problems.join(' ').includes('hash'))
  // 拒否されても、files.json の hash は今の内容に更新されて保存されている。
  const saved = readJson(path.join(st, 'locate', 'files.json')).files[0]
  assert.notEqual(saved.hash, oldHash)
  const cl2 = run(['claim', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(cl2.body.files[0].hash, saved.hash)
  writeFor(saved.hash)
  const sb2 = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(sb2.status, 0, sb2.stdout)
})

test('結果ファイルの形: proposals の形が違っても TypeError でなく終了状態 2 で理由を返す', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  const nx = run(['next', '--state', st])
  const submit = (res) => {
    writeProposeResult(st, nx.body.call, 'w1', res)
    return run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  }
  const r1 = submit({ terms: [{ term: 'thing', proposals: {} }], basis_hashes: {} })
  assert.equal(r1.status, 2, r1.stdout)
  assert.ok(r1.body.problems.join(' ').includes('proposals は配列が要る'))
  assert.ok(!r1.stdout.includes('TypeError'))
  const r2 = submit({ terms: [{ term: 'thing', proposals: [null] }], basis_hashes: {} })
  assert.equal(r2.status, 2, r2.stdout)
  assert.ok(r2.body.problems.join(' ').includes('提案はオブジェクトが要る'))
  const r3 = submit({ terms: [{ term: 'thing', proposals: [{ names: ['thing'], paths: {} }] }], basis_hashes: {} })
  assert.equal(r3.status, 2, r3.stdout)
  assert.ok(r3.body.problems.join(' ').includes('paths は空でない文字列の配列が要る'))
  assert.ok(!r3.stdout.includes('TypeError'))
})

test('status: 割り当て済みで提出待ちの用語は no_proposal に入らず、確定して初めて入る', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = stateIn(t)
  const r = run(['init', '--state', st, '--repo', repo, '--term', 'thing', '--max-agents-total', '1'])
  assert.equal(r.status, 0, r.stdout)
  const nx = run(['next', '--state', st])
  assert.equal(nx.body.stage, 'propose')
  // 呼び出しが開いていて担当は提出待ち。予算を使い切っていても「提案が作れなかった」には入らない。
  const stt = run(['status', '--state', st])
  assert.deepEqual(stt.body.failed_terms.no_proposal, [])
  const ig = run(['ingest', '--state', st, '--call', nx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  const stt2 = run(['status', '--state', st])
  assert.deepEqual(stt2.body.failed_terms.no_proposal, ['thing'])
})

// ---- 対応表の持ち越し（init --store）----
// 前の表は本物の CLI の経路で作る。経路で作れない形だけを手で書き換え、その箇所に理由を書く。

const storeRoot = (t) => tmp(t, 'cs-store-')
// --store 付きの init。出力の state が <root>/<key>/ の直下にあることも照らす。
function initStore(t, repo, terms, root) {
  const r = run(['init', '--store', root, '--repo', repo, ...terms.flatMap((x) => ['--term', x])])
  assert.equal(r.status, 0, r.stdout)
  assert.equal(path.dirname(r.body.state), path.join(root, r.body.key), r.stdout)
  // 名前は <YYYYMMDDTHHMMSSmmmZ>-<6 桁の乱数 hex>（辞書順が新しさの順になる形）。
  assert.match(path.basename(r.body.state), /^\d{8}T\d{9}Z-[0-9a-f]{6}$/)
  return r.body
}
function query(st, term) {
  const q = run(['query', '--state', st, '--term', term])
  assert.equal(q.status, 0, q.stdout)
  return q.body
}
function status(st) {
  const s = run(['status', '--state', st])
  assert.equal(s.status, 0, s.stdout)
  return s.body
}
// query の「同じ結果」: 由来（carried_from）は比べない（由来は別に照らすため）。
const sameQuery = (q) => ({ status: q.status, reason: q.reason, paths: q.paths, basis: (q.basis || []).map((b) => ({ term: b.term, names: b.names, paths: b.paths })) })
// 最初の next が提案に回す用語（照合キー、並べ替え）。止まれば空。claim は state を変えないので、
// この後に proposeRound を流すと同じ呼び出しが返る。
function proposalTerms(st) {
  const nx = run(['next', '--state', st])
  assert.equal(nx.status, 0, nx.stdout)
  if (nx.body.stop) return []
  assert.equal(nx.body.stage, 'propose', nx.stdout)
  const out = []
  for (let i = 1; i <= nx.body.rows; i++) {
    const cl = run(['claim', '--state', st, '--call', nx.body.call, '--worker', `w${i}`])
    assert.equal(cl.status, 0, cl.stdout)
    out.push(...cl.body.terms.map((x) => x.normalized_term))
  }
  return out.sort()
}
// 前の run を --store で流し切る。reject の名前の対応は裏取り役が着かない（判断による rejected）、
// noSubmit なら裏取りの呼び出しを提出なしで閉じる。
function priorRun(t, repo, root, terms, props, { reject = [], noSubmit = false } = {}) {
  const init = initStore(t, repo, terms, root)
  const st = init.state
  proposeRound(t, st, props)
  const nx = run(['next', '--state', st])
  assert.equal(nx.status, 0, nx.stdout)
  if (!nx.body.stop) {
    assert.equal(nx.body.stage, 'verify')
    if (noSubmit) assert.equal(run(['ingest', '--state', st, '--call', nx.body.call]).status, 0)
    else {
      const byId = Object.fromEntries(readJson(path.join(st, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
      verifyRound(t, st, (e) => (reject.includes(e.names[0]) ? null : byId[e.id].paths[0]))
    }
    assert.equal(run(['next', '--state', st]).body.stop, true)
  }
  return init
}
// 前の stateDir に書かないことの照合用: 直下のファイル一覧と map・meta・files の中身。
const stateBytes = (st) => ({ list: readdirSync(path.join(st, 'locate')).sort(), ...Object.fromEntries(['map.json', 'meta.json', 'files.json'].map((f) => [f, readFileSync(path.join(st, 'locate', f), 'utf8')])) })
// 不変条件: 全ての対応が hashes と carried_from を持ち、hashes は paths の全てについての写しの hash。
// carried_from 付きの対応は verified・assignment null で、hashes が新しい files.json と等しい。
function assertCarriedInvariant(st) {
  const files = new Map(readJson(path.join(st, 'locate', 'files.json')).files.map((f) => [f.path, f.hash]))
  for (const e of readJson(path.join(st, 'locate', 'map.json')).entries) {
    assert.ok('hashes' in e && 'carried_from' in e, `${e.id}: hashes と carried_from を持つ`)
    assert.deepEqual(Object.keys(e.hashes).sort(), [...e.paths].sort(), `${e.id}: hashes は paths の全てを持つ`)
    if (e.carried_from === null) continue
    assert.equal(e.status, 'verified', `${e.id}: 持ち越した対応は verified`)
    assert.equal(e.assignment, null, `${e.id}: 持ち越した対応の assignment は null`)
    for (const p of e.paths) assert.equal(e.hashes[p], files.get(p), `${e.id}: ${p} の hash が今の files.json と等しい`)
  }
}

const AB_FILES = {
  'src/a.ts': 'export class AService { run() { return 1 } }\n',
  'src/ui/aView.tsx': 'export const AView = () => null\n',
  'src/b.ts': 'export class BService { run() { return 1 } }\n',
}
// a は主（a.ts）と従（aView.tsx）の 2 件、b は 1 件。
const abProps = (a = 'a') => ({
  [a]: [{ names: ['AService'], paths: ['src/a.ts'] }, { names: ['AView'], paths: ['src/ui/aView.tsx'] }],
  b: [{ names: ['BService'], paths: ['src/b.ts'] }],
})

test('持ち越し: ツリーが変わらなければ、2 回目・3 回目の run は役を 0 体で、前と同じ query を返し、前の stateDir に書かない', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  const r1 = priorRun(t, repo, root, ['a', 'b'], abProps())
  assert.deepEqual(r1.carried, { from: null, terms: [], entries: { verified: 0, invalid: 0 } }, '置き場が空なら持ち越さない')
  const q1 = { a: sameQuery(query(r1.state, 'a')), b: sameQuery(query(r1.state, 'b')) }
  assert.deepEqual(q1.a.paths, ['src/a.ts', 'src/ui/aView.tsx'])
  const before = stateBytes(r1.state)
  let prev = r1
  for (const label of ['run2', 'run3']) {
    const r = initStore(t, repo, ['a', 'b'], root)
    assert.equal(r.key, r1.key, label)
    assert.notEqual(r.state, prev.state, `${label}: 新しい stateDir を作る`)
    assert.equal(r.carried.from, realpathSync(prev.state), `${label}: 辞書順で最後（最新）の run の表から持ち越す`)
    assert.deepEqual(r.carried.terms, ['a', 'b'], label)
    const nx = run(['next', '--state', r.state])
    assert.equal(nx.body.stop, true, `${label}: 最初の next で止まる`)
    assert.equal(status(r.state).agents_launched, 0, label)
    assert.deepEqual(sameQuery(query(r.state, 'a')), q1.a, label)
    assert.deepEqual(sameQuery(query(r.state, 'b')), q1.b, label)
    assertCarriedInvariant(r.state)
    prev = r
  }
  assert.deepEqual(stateBytes(r1.state), before, '前の stateDir の map・meta・files を書き換えない')
})

test('持ち越し --state だけの run: 持ち越さず、status の carried は空', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const st = initOk(t, repo, ['a'])
  assert.deepEqual(status(st).carried, { from: null, terms: [], entries: { verified: 0, invalid: 0 } })
})

test('持ち越し 前の表の選び方: map.json の無いディレクトリは辞書順で後でも選ばない', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  const r1 = priorRun(t, repo, root, ['a', 'b'], abProps())
  mkdirSync(path.join(root, r1.key, '99991231T235959999Z-ffffff'))
  const r2 = initStore(t, repo, ['a', 'b'], root)
  assert.equal(r2.carried.from, realpathSync(r1.state))
  assert.deepEqual(r2.carried.terms, ['a', 'b'])
})

test('持ち越し: 1 ファイルを変えると、それに触れる用語と前の not_found の用語だけが提案に回り、他は持ち越される', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  const r1 = priorRun(t, repo, root, ['a', 'b', 'zzz'], { ...abProps(), zzz: [] })
  writeFileSync(path.join(repo, 'src/b.ts'), 'export class BService { run() { return 2 } }\n')
  const r2 = initStore(t, repo, ['a', 'b', 'zzz'], root)
  assert.deepEqual(r2.carried.terms, ['a'])
  assert.deepEqual(proposalTerms(r2.state), ['b', 'zzz'])
  proposeRound(t, r2.state, { b: [{ names: ['BService'], paths: ['src/b.ts'] }], zzz: [] })
  const byId = Object.fromEntries(readJson(path.join(r2.state, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  verifyRound(t, r2.state, (e) => byId[e.id].paths[0])
  assert.equal(run(['next', '--state', r2.state]).body.stop, true)
  const qa = query(r2.state, 'a')
  assert.deepEqual(sameQuery(qa), sameQuery(query(r1.state, 'a')))
  assert.ok(qa.basis.every((b) => b.carried_from !== null), 'a は持ち越した対応')
  const qb = query(r2.state, 'b')
  assert.equal(qb.status, 'found')
  assert.ok(qb.basis.every((b) => b.carried_from === null), 'b はこの run の対応')
  assertCarriedInvariant(r2.state)
})

test('持ち越し: 今回の --term に無い用語も持ち越して登録して貯め、status から頼んだ用語と区別できる', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  const r1 = priorRun(t, repo, root, ['a', 'b'], abProps())
  const q1 = { a: sameQuery(query(r1.state, 'a')), b: sameQuery(query(r1.state, 'b')) }
  const requested = ['c']
  const r2 = initStore(t, repo, requested, root)
  assert.deepEqual(r2.carried.terms, ['a', 'b'])
  assert.deepEqual(readJson(path.join(r2.state, 'locate', 'meta.json')).terms.map((x) => x.normalized_term), ['c', 'a', 'b'], '--term の順の後に、持ち越した用語を前の表の順で続ける')
  assert.deepEqual(proposalTerms(r2.state), ['c'])
  proposeRound(t, r2.state, { c: [] })
  assert.equal(run(['next', '--state', r2.state]).body.stop, true)
  // 答えは今回の --term に絞る。status の carried.terms から、持ち越しだけで
  // 登録した用語（今回の --term に無いもの）を区別できる。
  const st2 = status(r2.state)
  assert.equal(st2.total_terms, 3)
  assert.deepEqual(st2.carried.terms, ['a', 'b'])
  assert.deepEqual(st2.carried.terms.filter((x) => !requested.includes(x)), ['a', 'b'], '持ち越しだけで登録した用語')
  assert.deepEqual(st2.failed_terms.no_proposal, ['c'])
  const r3 = initStore(t, repo, ['a', 'b'], root)
  assert.equal(r3.carried.from, realpathSync(r2.state), '最新の run（run2）の表から持ち越す')
  assert.deepEqual(r3.carried.terms, ['a', 'b'])
  assert.equal(run(['next', '--state', r3.state]).body.stop, true)
  assert.equal(status(r3.state).agents_launched, 0)
  assert.deepEqual(sameQuery(query(r3.state, 'a')), q1.a)
  assert.deepEqual(sameQuery(query(r3.state, 'b')), q1.b)
  // 世代を重ねても、持ち越した対応の carried_from は直前の run を指す。
  for (const b of query(r3.state, 'a').basis) assert.equal(b.carried_from.state, realpathSync(r2.state))
  assertCarriedInvariant(r3.state)
})

test('持ち越し: 前の run の途中で主が無効になった用語は何も持ち越さない', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  const r1 = priorRun(t, repo, root, ['a'], { a: abProps().a })
  writeFileSync(path.join(repo, 'src/a.ts'), 'export class AService { run() { return 2 } }\n')
  assert.equal(run(['next', '--state', r1.state]).body.stop, true)
  const before = readJson(path.join(r1.state, 'locate', 'map.json')).entries.map((e) => [e.names[0], e.status])
  assert.deepEqual(before, [['AService', 'invalid'], ['AView', 'verified']], '前提: 主だけが run の中で無効')
  const r2 = initStore(t, repo, ['a'], root)
  assert.deepEqual(r2.carried.terms, [])
  assert.deepEqual(proposalTerms(r2.state), ['a'])
})

test('持ち越し: 前の run の後で主のファイルが変わった用語も何も持ち越さない', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  priorRun(t, repo, root, ['a'], { a: abProps().a })
  writeFileSync(path.join(repo, 'src/a.ts'), 'export class AService { run() { return 2 } }\n')
  const r2 = initStore(t, repo, ['a'], root)
  assert.deepEqual(r2.carried.terms, [])
  assert.deepEqual(proposalTerms(r2.state), ['a'])
})

// run をまたぐ遷移: 今回頼むか・前に verified があるか・その hash が一致するか・他の対応の状態、の組合せを 1 行 1 ケースで照らす。
const X_FILES = {
  'src/x.ts': 'export class XService { run() { return 1 } }\n',
  'src/ui/xView.tsx': 'export const XView = () => null\n',
  'src/z.ts': 'export const zed = 1\n',
}
const XP = { names: ['XService'], paths: ['src/x.ts'] }
const XS = { names: ['XView'], paths: ['src/ui/xView.tsx'] }
// 1 件で 2 つのファイルに依る対応。
const XM = { names: ['XService'], paths: ['src/x.ts', 'src/ui/xView.tsx'] }
// verified と提出なしの rejected・proposed が同じ用語に並ぶ表は本物の CLI では作れない
// （1 用語の対応は同じ提案の担当から生まれ、提出は担当ごとに全部か無し）ので、この 2 種だけ前の map.json を手で書き換える。
const handEdit = (kind) => ({ repo, st1 }) => {
  const mp = path.join(st1, 'locate', 'map.json')
  const m = readJson(mp)
  const e = m.entries.find((x) => x.names[0] === 'XView')
  assert.equal(e.status, 'verified')
  if (kind === 'no_submit') { e.status = 'rejected'; e.evidence = { kind: 'no_submit', reason: '提出なし', searches: 0, arrived_path: null } } else { e.status = 'proposed'; e.evidence = null }
  writeFileSync(mp, JSON.stringify(m, null, 1))
}
const invalidateInRun = ({ repo, st1 }) => {
  writeFileSync(path.join(repo, 'src/x.ts'), 'export class XService { run() { return 2 } }\n')
  assert.equal(run(['next', '--state', st1]).body.stop, true)
  assert.equal(readJson(path.join(st1, 'locate', 'map.json')).entries.find((e) => e.names[0] === 'XService').status, 'invalid', '前提: 主が run の中で無効')
}
// 前の run の後で x.ts を変え、前の files.json も今の hash に書き換える（files.json だけが
// 先に保存された状態の模擬。照合が対応の hashes で行われ、files.json に依らないことを照らす）。
const changeAfter = ({ repo, st1 }) => {
  writeFileSync(path.join(repo, 'src/x.ts'), 'export class XService { run() { return 2 } }\n')
  const now = enumerateTree(repo).find((f) => f.path === 'src/x.ts')
  const fp = path.join(st1, 'locate', 'files.json')
  const files = readJson(fp)
  const f = files.files.find((x) => x.path === 'src/x.ts')
  f.hash = now.hash
  f.size = now.size
  writeFileSync(fp, JSON.stringify(files, null, 1))
}
const removeAfter = ({ repo }) => rmSync(path.join(repo, 'src/x.ts'))
const changeView = ({ repo }) => writeFileSync(path.join(repo, 'src/ui/xView.tsx'), 'export const XView = () => 1\n')
// 本物の CLI は対応の paths の全てについて hashes を書くので、一部が欠けた表は手で書き換える。
const dropHash = ({ st1 }) => {
  const mp = path.join(st1, 'locate', 'map.json')
  const m = readJson(mp)
  const e = m.entries.find((x) => x.paths.length === 2)
  assert.equal(e.status, 'verified')
  delete e.hashes['src/ui/xView.tsx']
  writeFileSync(mp, JSON.stringify(m, null, 1))
}

const CARRY_ROWS = [
  { name: '主と従が verified で一致、今回も頼む → 全て持ち越し、提案に回さない', run1: ['x'], props: { x: [XP, XS] }, run2: ['x'], copied: ['XService', 'XView'], carried: ['x'], registered: ['x'], propose: [] },
  { name: '主が判断で rejected・従が verified で一致 → verified だけ持ち越す', run1: ['x'], props: { x: [XP, XS] }, reject: ['XService'], run2: ['x'], copied: ['XView'], carried: ['x'], registered: ['x'], propose: [] },
  { name: 'verified と提出なしの rejected が並ぶ → 何も持ち越さず提案に回す', run1: ['x'], props: { x: [XP, XS] }, after: handEdit('no_submit'), run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: 'verified と proposed が並ぶ → 何も持ち越さず提案に回す', run1: ['x'], props: { x: [XP, XS] }, after: handEdit('proposed'), run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: 'verified と run の中の invalid が並ぶ → 何も持ち越さず提案に回す', run1: ['x'], props: { x: [XP, XS] }, after: invalidateInRun, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: 'verified の依ったファイルの内容が変わった（前の files.json も今の hash）→ 持ち越さない', run1: ['x'], props: { x: [XP] }, after: changeAfter, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: 'verified の依ったファイルが消えた → 持ち越さない', run1: ['x'], props: { x: [XP] }, after: removeAfter, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: 'verified 2 件のうち 1 件のファイルだけ変わった → 一致した 1 件も持ち越さない', run1: ['x'], props: { x: [XP, XS] }, after: changeView, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: '前の表に無い新しい用語 → 提案に回す', run1: ['x'], props: { x: [XP] }, run2: ['x', 'y'], copied: ['XService'], carried: ['x'], registered: ['x', 'y'], propose: ['y'] },
  { name: '前は判断による rejected だけ → 提案に回す', run1: ['y'], props: { y: [XP] }, reject: ['XService'], run2: ['y'], copied: [], carried: [], registered: ['y'], propose: ['y'] },
  { name: '前は提案なし → 提案に回す', run1: ['y'], props: { y: [] }, run2: ['y'], copied: [], carried: [], registered: ['y'], propose: ['y'] },
  { name: '前は提出なしの rejected だけ → 提案に回す', run1: ['y'], props: { y: [XP] }, noSubmit: true, run2: ['y'], copied: [], carried: [], registered: ['y'], propose: ['y'] },
  { name: '今回頼まない用語の verified が一致 → 持ち越して登録し、提案に回さない', run1: ['x'], props: { x: [XP, XS] }, run2: ['z'], copied: ['XService', 'XView'], carried: ['x'], registered: ['z', 'x'], propose: ['z'] },
  { name: '今回頼まない用語で判断による rejected と verified → verified だけ持ち越して登録', run1: ['x'], props: { x: [XP, XS] }, reject: ['XService'], run2: ['z'], copied: ['XView'], carried: ['x'], registered: ['z', 'x'], propose: ['z'] },
  { name: '今回頼まない用語に提出なしの rejected が並ぶ → 登録しない', run1: ['x'], props: { x: [XP, XS] }, after: handEdit('no_submit'), run2: ['z'], copied: [], carried: [], registered: ['z'], propose: ['z'] },
  { name: '今回頼まない用語に proposed が並ぶ → 登録しない', run1: ['x'], props: { x: [XP, XS] }, after: handEdit('proposed'), run2: ['z'], copied: [], carried: [], registered: ['z'], propose: ['z'] },
  { name: '今回頼まない用語に invalid が並ぶ → 登録しない', run1: ['x'], props: { x: [XP, XS] }, after: invalidateInRun, run2: ['z'], copied: [], carried: [], registered: ['z'], propose: ['z'] },
  { name: '今回頼まない用語のファイルが変わった → 登録しない', run1: ['x'], props: { x: [XP] }, after: changeAfter, run2: ['z'], copied: [], carried: [], registered: ['z'], propose: ['z'] },
  { name: '今回頼まない用語で前に verified が無い → 登録しない', run1: ['w'], props: { w: [XP] }, reject: ['XService'], run2: ['z'], copied: [], carried: [], registered: ['z'], propose: ['z'] },
  { name: '依った hashes に paths の一部が欠けた前の表 → 持ち越さない', run1: ['x'], props: { x: [XM] }, after: dropHash, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
  { name: '2 つのファイルに依る 1 件の対応で一部のファイルだけ変わった → 持ち越さない', run1: ['x'], props: { x: [XM] }, after: changeView, run2: ['x'], copied: [], carried: [], registered: ['x'], propose: ['x'] },
]
for (const row of CARRY_ROWS) {
  test(`持ち越しの遷移: ${row.name}（run1 ${row.run1.join(',')} → run2 --term ${row.run2.join(',')}）`, (t) => {
    const repo = mkRepo(t, X_FILES)
    const root = storeRoot(t)
    const r1 = priorRun(t, repo, root, row.run1, row.props, { reject: row.reject || [], noSubmit: !!row.noSubmit })
    if (row.after) row.after({ repo, st1: r1.state })
    const prevEntries = readJson(path.join(r1.state, 'locate', 'map.json')).entries
    const r2 = initStore(t, repo, row.run2, root)
    assert.deepEqual(r2.carried.terms, row.carried, '持ち越した用語')
    const copied = readJson(path.join(r2.state, 'locate', 'map.json')).entries.filter((e) => e.carried_from !== null)
    assert.deepEqual(copied.map((e) => e.names[0]), row.copied, '写した対応（前の表の順）')
    for (const e of copied) {
      const src = prevEntries.find((p) => p.id === e.carried_from.entry)
      assert.ok(src, `${e.id}: carried_from.entry が前の表の対応を指す`)
      assert.equal(e.carried_from.state, realpathSync(r1.state))
      assert.deepEqual([e.names, e.paths, e.hashes, e.evidence], [src.names, src.paths, src.hashes, src.evidence], `${e.id}: 前の値のまま`)
    }
    assert.deepEqual(readJson(path.join(r2.state, 'locate', 'meta.json')).terms.map((x) => x.normalized_term), row.registered, '登録された用語')
    assert.deepEqual(proposalTerms(r2.state), row.propose, '最初の next が提案に回す用語')
    assertCarriedInvariant(r2.state)
  })
}

test('持ち越しの鍵: 同じ repo の別 worktree は同じ鍵で持ち越し、同じ名前の別 repo は鍵が違い持ち越さない', (t) => {
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=cs', '-c', 'user.email=cs@example.invalid', '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const mkGitRepo = () => {
    const d = path.join(tmp(t, 'cs-git-'), 'proj')
    for (const [p, content] of Object.entries(X_FILES)) {
      mkdirSync(path.dirname(path.join(d, p)), { recursive: true })
      writeFileSync(path.join(d, p), content)
    }
    git(d, 'init', '-q')
    return d
  }
  const main = mkGitRepo()
  git(main, 'add', '-A')
  git(main, 'commit', '-q', '-m', 'init')
  const wt = path.join(tmp(t, 'cs-wt-'), 'proj-wt')
  git(main, 'worktree', 'add', '-q', wt)
  const other = mkGitRepo()
  const root = storeRoot(t)
  const r1 = priorRun(t, main, root, ['x'], { x: [XP] })
  const rw = initStore(t, wt, ['x'], root)
  assert.equal(rw.key, r1.key, 'worktree は本体と同じ鍵')
  assert.equal(rw.carried.from, realpathSync(r1.state))
  assert.deepEqual(rw.carried.terms, ['x'])
  assert.deepEqual(proposalTerms(rw.state), [])
  const ro = initStore(t, other, ['x'], root)
  for (const k of [r1.key, ro.key]) assert.match(k, /^proj-[0-9a-f]{12}$/)
  assert.notEqual(ro.key, r1.key, '同じ名前の別 repo は鍵が違う')
  assert.equal(ro.carried.from, null)
  assert.deepEqual(ro.carried.terms, [])
})

test('持ち越し: 新しく足した用語だけが、持ち越した表に加えて提案に回る', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  priorRun(t, repo, root, ['a', 'b'], abProps())
  const r2 = initStore(t, repo, ['a', 'b', 'c'], root)
  assert.deepEqual(r2.carried.terms, ['a', 'b'])
  assert.deepEqual(proposalTerms(r2.state), ['c'])
})

test('持ち越し: 持ち越した対応とこの run の対応が、query の根拠と status の carried から区別できる', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  // run1 は表記 A、run2 は a で頼む（照合キーは同じ）。
  const r1 = priorRun(t, repo, root, ['A', 'b'], abProps('A'))
  const prev = readJson(path.join(r1.state, 'locate', 'map.json')).entries
  // この run で作った対応は hashes（依った写しの hash）を持ち、carried_from は null。
  const files1 = new Map(readJson(path.join(r1.state, 'locate', 'files.json')).files.map((f) => [f.path, f.hash]))
  for (const e of prev) {
    assert.equal(e.carried_from, null)
    assert.deepEqual(e.hashes, Object.fromEntries(e.paths.map((p) => [p, files1.get(p)])))
  }
  writeFileSync(path.join(repo, 'src/b.ts'), 'export class BService { run() { return 2 } }\n')
  const r2 = initStore(t, repo, ['a', 'b'], root)
  const expectCarried = { from: realpathSync(r1.state), terms: ['a'], entries: { verified: 2, invalid: 0 } }
  assert.deepEqual(r2.carried, expectCarried, 'init の出力')
  proposeRound(t, r2.state, { b: [{ names: ['BService'], paths: ['src/b.ts'] }] })
  const byId = Object.fromEntries(readJson(path.join(r2.state, 'locate', 'map.json')).entries.map((e) => [e.id, e]))
  verifyRound(t, r2.state, (e) => byId[e.id].paths[0])
  const qa = query(r2.state, 'a')
  assert.deepEqual(qa.basis.map((b) => b.term), ['a', 'a'], '今回の --term の表記に揃える')
  const prevA = prev.filter((e) => e.normalized_term === 'a' && e.status === 'verified')
  assert.deepEqual(qa.basis.map((b) => b.carried_from), prevA.map((e) => ({ state: realpathSync(r1.state), entry: e.id })))
  assert.deepEqual(query(r2.state, 'b').basis.map((b) => b.carried_from), [null])
  const st = status(r2.state)
  assert.deepEqual(st.carried, expectCarried, 'status')
  assert.deepEqual(st.by_status, { proposed: 0, verified: 3, rejected: 0, invalid: 0 }, 'by_status は由来を問わずに数える')
  assertCarriedInvariant(r2.state)
})

test('持ち越し: 持ち越した対応も run の中でファイルが変われば無効になり、carried.entries と開示に出る', (t) => {
  const repo = mkRepo(t, AB_FILES)
  const root = storeRoot(t)
  priorRun(t, repo, root, ['a', 'b'], abProps())
  const r2 = initStore(t, repo, ['a', 'b'], root)
  assert.deepEqual(status(r2.state).carried.entries, { verified: 3, invalid: 0 })
  // a の 2 件（主と従）が依ったファイルを両方変える。b の 1 件は使用可のまま。
  writeFileSync(path.join(repo, 'src/a.ts'), 'export class AService { run() { return 2 } }\n')
  writeFileSync(path.join(repo, 'src/ui/aView.tsx'), 'export const AView = () => 1\n')
  const st = status(r2.state)
  assert.deepEqual(st.carried.entries, { verified: 1, invalid: 2 })
  assert.deepEqual(st.failed_terms.invalid, ['a'])
  assert.equal(query(r2.state, 'a').status, 'not_found')
  // 持ち越した用語は、run の中で無効になってもその run では再提案しない。
  assert.equal(run(['next', '--state', r2.state]).body.stop, true)
})

test('持ち越しの限界: 旧ファイルが変わらなければ、新しいファイルを足しても旧ファイルへの対応が持ち越される', (t) => {
  const repo = mkRepo(t, { 'src/old.ts': 'export class ThingService { run() { return 1 } }\n' })
  const root = storeRoot(t)
  priorRun(t, repo, root, ['thing'], { thing: [{ names: ['ThingService'], paths: ['src/old.ts'] }] })
  writeFileSync(path.join(repo, 'src/new.ts'), 'export class ThingService2 { run() { return 2 } }\n')
  const r2 = initStore(t, repo, ['thing'], root)
  assert.deepEqual(r2.carried.terms, ['thing'])
  assert.deepEqual(query(r2.state, 'thing').paths, ['src/old.ts'])
  assert.ok(readJson(path.join(r2.state, 'locate', 'files.json')).files.some((f) => f.path === 'src/new.ts'), '追加されたファイルは列挙に入る')
})

// 拒否: 終了状態 2 で、置き場の下に何も作らない。理由の文面も照らす。
// 置き場の下の全てのエントリ（空のディレクトリも数える）。置き場が無ければ空。
const treeUnder = (root) => (existsSync(root) ? readdirSync(root, { recursive: true }).sort() : [])

test('持ち越しの拒否: --state と --store の両方、またはどちらも無い', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const root = storeRoot(t)
  const st = stateIn(t)
  const both = run(['init', '--state', st, '--store', root, '--repo', repo, '--term', 'a'])
  assert.equal(both.status, 2, both.stdout)
  const bothMsg = both.body.problems.join(' ')
  assert.ok(bothMsg.includes('--state') && bothMsg.includes('--store') && !bothMsg.includes('受け付けない引数'), both.stdout)
  assert.ok(!existsSync(path.join(st, 'locate', 'map.json')))
  assert.deepEqual(treeUnder(root), [])
  const neither = run(['init', '--repo', repo, '--term', 'a'])
  assert.equal(neither.status, 2, neither.stdout)
  const neitherMsg = neither.body.problems.join(' ')
  assert.ok(neitherMsg.includes('--state') && neitherMsg.includes('--store'), neither.stdout)
})

test('持ち越しの拒否: --store が対象 repo のツリーの中なら stateDir を作らない', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const root = path.join(repo, '.cs-store')
  const r = run(['init', '--store', root, '--repo', repo, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  assert.ok(r.body.problems.join(' ').includes('ツリーの中'), r.stdout)
  assert.deepEqual(treeUnder(root), [])
})

for (const [name, write] of [
  ['形式名が /1', (mp) => { const m = readJson(mp); m.format = 'coverage-search.map/1'; writeFileSync(mp, JSON.stringify(m)) }],
  ['JSON として読めない', (mp) => writeFileSync(mp, '{')],
  ['entries が配列でない', (mp) => { const m = readJson(mp); m.entries = {}; writeFileSync(mp, JSON.stringify(m)) }],
]) {
  test(`持ち越しの拒否: 選んだ前の表が${name}なら、stateDir を作らずに拒否する`, (t) => {
    const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
    const root = storeRoot(t)
    const r1 = initStore(t, repo, ['a'], root)
    write(path.join(r1.state, 'locate', 'map.json'))
    const before = readdirSync(path.join(root, r1.key)).sort()
    const r = run(['init', '--store', root, '--repo', repo, '--term', 'a'])
    assert.equal(r.status, 2, r.stdout)
    assert.ok(r.body.problems.join(' ').includes('形式'), r.stdout)
    assert.deepEqual(readdirSync(path.join(root, r1.key)).sort(), before, '置き場に新しいディレクトリを残さない')
  })
}
