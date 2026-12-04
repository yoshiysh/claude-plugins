// coverage-search の CLI（scripts/search-cli.mjs）の決定性・正規化・query・裏取りの
// 記録・持ち越しの拒否を、子プロセスとして流して確かめる。
// 題材 fixture の固定（13 ケースの内訳と前提）もここで照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MAX_AGENTS_PER_CALL, commonContextBytes, enumerateTree, extractNames, termBytes } from '../.agents/skills/coverage-search/scripts/search-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, '.agents', 'skills', 'coverage-search', 'scripts', 'search-cli.mjs')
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
    const rf = path.join(tmp(t, 'cs-result-'), 'result.json')
    writeFileSync(rf, JSON.stringify(res))
    const sb = run(['submit', '--state', st, '--call', call, '--worker', w.worker, '--result', rf])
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
    const rf = path.join(tmp(t, 'cs-result-'), 'verdicts.json')
    writeFileSync(rf, JSON.stringify({ verdicts }))
    const sb = run(['submit', '--state', st, '--call', call, '--worker', `w${i}`, '--result', rf])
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
  const f1 = readJson(path.join(initOk(t, repo, ['one']), 'files.json'))
  const f2 = readJson(path.join(initOk(t, repo, ['one']), 'files.json'))
  assert.deepEqual(f1, f2)
  assert.deepEqual(f1.files.map((f) => f.path), ['a/one.ts', 'b/two.ts'])
  const st = initOk(t, repo, ['one'])
  const map = readJson(path.join(st, 'map.json'))
  assert.equal(map.format, 'coverage-search.map/1')
  assert.deepEqual(map.entries, [])
  for (const f of f1.files) assert.ok(existsSync(path.join(st, 'snap', `${f.hash}.txt`)), `写しがある: ${f.path}`)
})

test('init: stateDir が対象ツリーの中なら、state を作らず終了状態 2 で拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const inside = path.join(repo, 'state')
  const r = run(['init', '--state', inside, '--repo', repo, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  assert.ok(r.body.problems.length >= 1)
  assert.ok(!existsSync(path.join(inside, 'map.json')))
})

test('init: 対応表が既にある stateDir は持ち越しとして拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const r = run(['init', '--state', st, '--repo', repo, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
  assert.ok(r.body.problems.join(' ').includes('持ち越さない') || r.body.problems.join(' ').includes('既にある'))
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
  const meta = readJson(path.join(st, 'meta.json'))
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
  assert.equal(args.rows[0].model, 'opus')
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
  const rf = path.join(tmp(t, 'cs-result-'), 'propose.json')
  writeFileSync(rf, JSON.stringify(res))
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', rf])
  assert.equal(sb.status, 0, sb.stdout)
  assert.equal(sb.body.recorded.proposals, 4)
  // 提出済みの担当への再提出は拒否する。
  const sb2 = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', rf])
  assert.equal(sb2.status, 2, sb2.stdout)
  const ig = run(['ingest', '--state', st, '--call', nx.body.call])
  assert.equal(ig.status, 0, ig.stdout)
  // 裏取りの段。決定的な照合で、名前が対応先に無い対応は既に落ちている。
  const vx = run(['next', '--state', st])
  assert.equal(vx.body.stage, 'verify')
  const map = readJson(path.join(st, 'map.json'))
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
  const vf = path.join(tmp(t, 'cs-result-'), 'verdicts.json')
  writeFileSync(vf, JSON.stringify({
    verdicts: [
      { entry: byName.WishlistService.id, arrived_path: 'src/domain/cart/wishlist.service.ts', searches: 1 },
      { entry: byName.PointsExpirationService.id, arrived_path: 'src/domain/loyalty/points-expiration.service.ts', searches: 2 },
      { entry: byName.reserve.id, arrived_path: 'src/domain/inventory/stock.service.ts', searches: 3 },
    ],
  }))
  const vs = run(['submit', '--state', st, '--call', vx.body.call, '--worker', 'w1', '--result', vf])
  assert.equal(vs.status, 0, vs.stdout)
  assert.deepEqual(vs.body.recorded, { verified: 2, rejected: 1 })
  const usage = path.join(tmp(t, 'cs-result-'), 'usage.json')
  writeFileSync(usage, JSON.stringify({ usage: { total_tokens: 123 } }))
  const vi = run(['ingest', '--state', st, '--call', vx.body.call, '--result', usage])
  assert.equal(vi.status, 0, vi.stdout)
  const meta = readJson(path.join(st, 'meta.json'))
  assert.equal(meta.calls.find((c) => c.id === vx.body.call).launch.tokens, 123)
  const fin = run(['next', '--state', st])
  assert.equal(fin.body.stop, true)
  // query: 使用可の対応だけが使え、根拠（basis）が付く。basis のパスは写しの中だけ。
  const files = readJson(path.join(st, 'files.json')).files.map((f) => f.path)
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
  const byId = Object.fromEntries(readJson(path.join(st, 'map.json')).entries.map((e) => [e.id, e]))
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
  const rf = path.join(tmp(t, 'cs-result-'), 'propose.json')
  writeFileSync(rf, JSON.stringify({ terms: [{ term: 'thing', proposals: [{ names: ['thing'], paths: ['src/thing.ts'] }] }], basis_hashes: basis }))
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', rf])
  assert.equal(sb.status, 2, sb.stdout)
  assert.ok(sb.body.problems.join(' ').includes('hash'))
  // 別の run では、裏取りまで通した後にファイルを変えると、対応は無効になり query は返さない。
  const repo2 = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st2 = initOk(t, repo2, ['thing'])
  proposeRound(t, st2, { thing: [{ names: ['thing'], paths: ['src/thing.ts'] }] })
  const vx = run(['next', '--state', st2])
  assert.equal(vx.body.stage, 'verify')
  const vc = run(['claim', '--state', st2, '--call', vx.body.call, '--worker', 'w1'])
  const vf = path.join(tmp(t, 'cs-result-'), 'verdicts.json')
  writeFileSync(vf, JSON.stringify({ verdicts: [{ entry: vc.body.entries[0].id, arrived_path: 'src/thing.ts', searches: 1 }] }))
  assert.equal(run(['submit', '--state', st2, '--call', vx.body.call, '--worker', 'w1', '--result', vf]).status, 0)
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
  writeFileSync(path.join(st, 'search.lock'), 'held-by-another-process')
  const r = run(['next', '--state', st], { env: { COVERAGE_SEARCH_LOCK_WAIT_MS: '300' } })
  assert.equal(r.status, 3, r.stdout)
  assert.ok(r.body.problems.length >= 1)
})

test('lock: mtime の古い（stale な）lock でも、待ちが上限を超えたら終了状態 3 で返す', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const lock = path.join(st, 'search.lock')
  writeFileSync(lock, 'held-by-a-dead-process')
  const old = new Date(Date.now() - 120000)
  utimesSync(lock, old, old)
  const r = run(['next', '--state', st], { env: { COVERAGE_SEARCH_LOCK_WAIT_MS: '300' } })
  assert.equal(r.status, 3, r.stdout)
  assert.ok(r.body.problems.length >= 1)
})

test('形式の違う対応表は読み込みで拒否する', (t) => {
  const repo = mkRepo(t, { 'a.ts': 'export const a = 1\n' })
  const st = initOk(t, repo, ['a'])
  const mp = path.join(st, 'map.json')
  const map = readJson(mp)
  map.format = 'coverage-search.map/0'
  writeFileSync(mp, JSON.stringify(map))
  const r = run(['query', '--state', st, '--term', 'a'])
  assert.equal(r.status, 2, r.stdout)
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
  const map = readJson(path.join(st, 'map.json'))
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
  const files = readJson(path.join(st, 'files.json')).files.map((f) => f.path)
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
  const meta = readJson(path.join(st, 'meta.json'))
  assert.equal(meta.agents_launched, 1, '提案の段は 1 体で済む')
  const byId = Object.fromEntries(readJson(path.join(st, 'map.json')).entries.map((e) => [e.id, e]))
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
  const wd = path.join(st, 'verify', `${vx.body.call}-w1`)
  const assignment = readJson(path.join(wd, 'assignment.json'))
  assert.equal(assignment.entries.length, 1)
  assert.deepEqual(Object.keys(assignment.entries[0]).sort(), ['id', 'names', 'term'])
  // 役用ディレクトリのどの JSON にも、対応（用語と paths の組）は存在しない。
  assert.deepEqual(readJson(path.join(wd, 'map.json')).entries, [])
  for (const f of readdirSync(wd).filter((x) => x.endsWith('.json'))) {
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
  assert.equal(readJson(path.join(st, 'map.json')).entries[0].status, 'verified')
  assert.equal(run(['query', '--state', st, '--term', 'thing']).body.status, 'found')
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
  const byId = Object.fromEntries(readJson(path.join(st, 'map.json')).entries.map((e) => [e.id, e]))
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
  const byId2 = Object.fromEntries(readJson(path.join(st2, 'map.json')).entries.map((e) => [e.id, e]))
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
  const rf1 = path.join(tmp(t, 'cs-result-'), 'verdicts.json')
  writeFileSync(rf1, JSON.stringify({ verdicts: [{ entry: a.entry, searches: 1, arrived_path: 'src/thing.ts' }] }))
  const sb1 = run(['submit', '--state', a.st, '--call', a.call, '--worker', 'w1', '--result', rf1])
  assert.equal(sb1.status, 0, sb1.stdout)
  assert.deepEqual(sb1.body.recorded, { verified: 0, rejected: 0 })
  assert.equal(readJson(path.join(a.st, 'map.json')).entries[0].status, 'invalid')
  // verdicts から無効になった対応を外す場合。
  const b = setup()
  writeFileSync(path.join(b.repo, 'src/thing.ts'), 'export const thing = 2\n')
  const rf2 = path.join(tmp(t, 'cs-result-'), 'verdicts.json')
  writeFileSync(rf2, JSON.stringify({ verdicts: [] }))
  const sb2 = run(['submit', '--state', b.st, '--call', b.call, '--worker', 'w1', '--result', rf2])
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
  const mk = (hash) => {
    const rf = path.join(tmp(t, 'cs-result-'), 'propose.json')
    writeFileSync(rf, JSON.stringify({ terms: [{ term: 'thing', proposals: [{ names: ['thing'], paths: ['src/thing.ts'] }] }], basis_hashes: { 'src/thing.ts': hash } }))
    return rf
  }
  const sb = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', mk(oldHash)])
  assert.equal(sb.status, 2, sb.stdout)
  assert.ok(sb.body.problems.join(' ').includes('hash'))
  // 拒否されても、files.json の hash は今の内容に更新されて保存されている。
  const saved = readJson(path.join(st, 'files.json')).files[0]
  assert.notEqual(saved.hash, oldHash)
  const cl2 = run(['claim', '--state', st, '--call', nx.body.call, '--worker', 'w1'])
  assert.equal(cl2.body.files[0].hash, saved.hash)
  const sb2 = run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', mk(saved.hash)])
  assert.equal(sb2.status, 0, sb2.stdout)
})

test('結果ファイルの形: proposals の形が違っても TypeError でなく終了状態 2 で理由を返す', (t) => {
  const repo = mkRepo(t, { 'src/thing.ts': 'export const thing = 1\n' })
  const st = initOk(t, repo, ['thing'])
  const nx = run(['next', '--state', st])
  const submit = (res) => {
    const rf = path.join(tmp(t, 'cs-result-'), 'propose.json')
    writeFileSync(rf, JSON.stringify(res))
    return run(['submit', '--state', st, '--call', nx.body.call, '--worker', 'w1', '--result', rf])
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
