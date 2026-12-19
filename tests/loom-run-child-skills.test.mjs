// locate と issue を loom の run の子として呼んだときの記録のテスト（設計 U9。ケース U9C5・U9C10・U9C15・U9C21・U9C24）。
// 親は loom の CLI の init で開いた run で作り、親の参照を直に書かない（api.mjs は書く口を export せず、skill のテストで stateDir を書けば INV-2 に反するため、ここに置く）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, listRuns, readContract, readParentRef, readRun } from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { main as locateMain } from '../.agents/skills/locate/scripts/locate-cli.mjs'
import { main as issueMain } from '../.agents/skills/issue/scripts/issue-cli.mjs'
import { fakeGh, putInputs } from '../.agents/skills/issue/scripts/test-harness.mjs'
import { checkSkills } from './helpers/loom-inv.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS_ROOT = path.join(ROOT, '.agents', 'skills')
const out = (main) => (...argv) => { const r = main(argv); return { code: r.code, ...r.output } }
const loom = out(loomMain)
const locate = out(locateMain)
const issue = out(issueMain)
const HEX16 = /^[0-9a-f]{16}$/

function useEnv(t, name, value) {
  const had = Object.hasOwn(process.env, name)
  const old = process.env[name]
  process.env[name] = value
  t.after(() => { if (had) process.env[name] = old; else delete process.env[name] })
}
// 一時ディレクトリの下に T（LOOM_RUNS_ROOT）・.git を持つ repo R・stateDir・loom の入力を置き、loom の init で run P を開く。
function parentBoard(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-run-child-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const e = { root, runsRoot: path.join(root, 'runs'), repo: path.join(root, 'repo'), state: path.join(root, 'state'), docs: path.join(root, 'docs') }
  useEnv(t, 'LOOM_RUNS_ROOT', e.runsRoot)
  for (const d of [path.join(e.repo, 'src'), path.join(e.repo, '.git'), e.state, e.docs]) mkdirSync(d, { recursive: true })
  writeFileSync(path.join(e.repo, 'src', 'cart.ts'), 'export function addToCart() { return 1 }\n')
  writeFileSync(path.join(e.docs, 'request.md'), '機能 A を実装してテストを通す。\n')
  writeFileSync(path.join(e.docs, 'goal.md'), 'G1: 機能 A が動くこと。\n')
  const r = loom('init', '--state', e.state, '--mode', 'create', '--repo', e.repo, '--request', path.join(e.docs, 'request.md'), '--goal', path.join(e.docs, 'goal.md'))
  assert.equal(r.code, 0, JSON.stringify(r))
  const ref = readParentRef(e.state)
  assert.deepEqual([ref.state, ref.owner], ['live', 'loom'], JSON.stringify(ref))
  e.parent = { run_id: ref.run_id, dir: ref.run_dir }
  return e
}
const rowsOfParent = (e) => readRun(e.parent.dir).rows
const runsOf = (e) => listRuns(e.repo)
const locateInit = (e) => locate('init', '--state', e.state, '--repo', e.repo, '--term', 'カート')
function issueBoard(t, e) {
  putInputs(e.state)
  e.gh = fakeGh(t, e.root)
  return issue('init', '--state', e.state, '--repo', 'o/n')
}
// locate の propose の 1 回分（結果は next が返した担当の結果の path に書く）と、その後の next。
function locateRound(e) {
  const nx = locate('next', '--state', e.state)
  if (nx.code !== 0 || nx.stop) return nx
  const args = JSON.parse(readFileSync(nx.args_path, 'utf8'))
  for (const w of args.wave.rows) {
    const cl = locate('claim', '--state', e.state, '--call', nx.call, '--worker', w.id)
    assert.equal(cl.code, 0, JSON.stringify(cl))
    writeFileSync(args.paths[w.id].result, JSON.stringify({ terms: cl.terms.map((tm) => ({ term: tm.term, proposals: [] })), basis_hashes: Object.fromEntries(cl.files.map((f) => [f.path, f.hash])) }))
    assert.equal(locate('submit', '--state', e.state, '--call', nx.call, '--worker', w.id).code, 0)
  }
  assert.equal(locate('ingest', '--state', e.state, '--call', nx.call).code, 0)
  return locate('next', '--state', e.state)
}
// P の rows.jsonl を別名へ移してその path にディレクトリを作る。返す関数で戻す。
function breakParentRows(t, e) {
  const f = path.join(e.parent.dir, 'rows.jsonl')
  const aside = `${f}.aside`
  renameSync(f, aside)
  mkdirSync(f)
  let restored = false
  const restore = () => { if (restored) return; restored = true; rmSync(f, { recursive: true, force: true }); renameSync(aside, f) }
  t.after(restore)
  return restore
}
// P の rows.jsonl に終了の行を足す（tests/loom-run-record.test.mjs の fakeRun の end の行と同じ欄）。
function endParent(e) {
  const rows = rowsOfParent(e)
  const row = { run: e.parent.run_id, seq: rows.at(-1).seq + 1, at: new Date().toISOString(), attempt: null, stage: null, round: null, subject: null, occurrence: 1, versions: { goal: null, basis: null, target: null, check: null }, refs: [], parent: null, kind: 'end', state: 'complete', last_settled: null }
  appendFileSync(path.join(e.parent.dir, 'rows.jsonl'), `${JSON.stringify(row)}\n`)
}

test('U9C5 loom の init で開いた run P を親にした locate の init と issue の init（--run-repo を省く）: run が増えず、P に kind child・subject locate:accept と issue:accept・state accepted の行が 1 行ずつ足される', (t) => {
  const s = parentBoard(t)
  const n = runsOf(s).length
  const before = rowsOfParent(s).length
  const li = locateInit(s)
  assert.equal(li.code, 0, JSON.stringify(li))
  assert.equal(runsOf(s).length, n)
  const rows = rowsOfParent(s)
  assert.equal(rows.length, before + 1)
  assert.deepEqual([rows.at(-1).kind, rows.at(-1).subject, rows.at(-1).state], ['child', 'locate:accept', 'accepted'])

  const s2 = parentBoard(t)
  const n2 = runsOf(s2).length
  const before2 = rowsOfParent(s2).length
  const ii = issueBoard(t, s2)
  assert.equal(ii.code, 0, JSON.stringify(ii))
  assert.equal(runsOf(s2).length, n2)
  const rows2 = rowsOfParent(s2)
  assert.equal(rows2.length, before2 + 1)
  assert.deepEqual([rows2.at(-1).kind, rows2.at(-1).subject, rows2.at(-1).state], ['child', 'issue:accept', 'accepted'])
})

test('U9C10 P を親にした locate を stop: true まで、issue を approve の後の complete まで流すと、P に subject locate:complete:<16 桁> と issue:complete:<16 桁>・state complete の行があり、kind end の行が 0 件', (t) => {
  const s = parentBoard(t)
  assert.equal(locateInit(s).code, 0)
  const done = locateRound(s)
  assert.equal(done.stop, true, JSON.stringify(done))
  const s2 = parentBoard(t)
  assert.equal(issueBoard(t, s2).code, 0)
  const a = issue('next', '--state', s2.state)
  assert.equal(a.stop, 'needs_input', JSON.stringify(a))
  assert.equal(issue('answer', '--state', s2.state, '--id', 'approve', '--text', a.draft_hash).code, 0)
  const c = issue('next', '--state', s2.state)
  assert.equal(c.stop, 'complete', JSON.stringify(c))
  for (const [e, owner] of [[s, 'locate'], [s2, 'issue']]) {
    const rows = rowsOfParent(e)
    const ends = rows.filter((r) => r.kind === 'child' && typeof r.subject === 'string' && r.subject.startsWith(`${owner}:complete:`) && HEX16.test(r.subject.slice(`${owner}:complete:`.length)))
    assert.deepEqual(ends.map((r) => r.state), ['complete'], `${owner}: ${JSON.stringify(rows)}`)
    assert.equal(rows.filter((r) => r.kind === 'end').length, 0, owner)
  }
})

test('U9C15 子の init の後に P の rows.jsonl を書けなくして locate の next と issue の next: どちらも終了状態 2・cause run_record_failed で、locate の status の出力と issue の status の契約が next の前と等しい', (t) => {
  const s = parentBoard(t)
  assert.equal(locateInit(s).code, 0)
  const st = locate('status', '--state', s.state)
  const restore = breakParentRows(t, s)
  const r = locate('next', '--state', s.state)
  restore()
  assert.deepEqual([r.code, r.cause], [2, 'run_record_failed'], JSON.stringify(r))
  assert.deepEqual(locate('status', '--state', s.state), st)

  const s2 = parentBoard(t)
  assert.equal(issueBoard(t, s2).code, 0)
  const st2 = readContract(s2.state, KIND.ISSUE_STATUS)
  const restore2 = breakParentRows(t, s2)
  const r2 = issue('next', '--state', s2.state)
  restore2()
  assert.deepEqual([r2.code, r2.cause], [2, 'run_record_failed'], JSON.stringify(r2))
  assert.deepEqual(readContract(s2.state, KIND.ISSUE_STATUS), st2)
})

test('U9C21 終わった loom の run P を指す黒板で locate の init と issue の init（--run-repo を省く）: P の rows.jsonl が変わらず、P と同じ共通の親の下にそれぞれ run が 1 つ増える', (t) => {
  for (const [owner, run] of [['locate', (e) => locateInit(e)], ['issue', (e) => issueBoard(t, e)]]) {
    const e = parentBoard(t)
    endParent(e)
    const rows = rowsOfParent(e)
    const n = runsOf(e).length
    const r = run(e)
    assert.equal(r.code, 0, `${owner}: ${JSON.stringify(r)}`)
    assert.deepEqual(rowsOfParent(e), rows, `${owner}: 終わった親の記録は変わらない`)
    const rs = runsOf(e)
    assert.equal(rs.length, n + 1, owner)
    const added = rs.find((x) => x.dir !== e.parent.dir)
    assert.equal(path.dirname(added.dir), path.dirname(e.parent.dir), owner)
    assert.equal(added.run_kind, owner)
  }
})

test('U9C24 locate と issue に INV-1・INV-2 の違反が無く、2 つの run-record.test.mjs に子プロセスの文字列の実行・記録の核・require の生成の文字列が無く、このファイルに親の参照を書く呼び出しが無い', () => {
  const found = checkSkills({ skillsRoot: SKILLS_ROOT, skills: ['locate', 'issue'], ledger: 'ledger', invariants: ['INV-1', 'INV-2'] })
  assert.deepEqual(found, [])
  const banned = [['node', ' -e'].join(''), ['runlog', '.mjs'].join(''), ['create', 'Require'].join('')]
  for (const skill of ['locate', 'issue']) {
    const src = readFileSync(path.join(SKILLS_ROOT, skill, 'scripts', 'run-record.test.mjs'), 'utf8')
    for (const b of banned) assert.ok(!src.includes(b), `${skill} の run-record.test.mjs に ${b}`)
  }
  const self = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const parentJson = ['parent', '.json'].join('')
  assert.ok(!self.split('\n').some((l) => l.includes(parentJson) && /write|append|put/i.test(l)), `このファイルに ${parentJson} を書く呼び出しがある`)
})
