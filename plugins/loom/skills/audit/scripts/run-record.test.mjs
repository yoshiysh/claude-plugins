// audit の CLI から run の記録の境界へ repo を渡すことのテスト（設計 U8。ケース U8C*）。
// 観測は自分の CLI と test-harness.mjs の口、ledger の api.mjs の名前つきの静的な import だけで行う（INV-1・INV-2）。
// 自分のスキルだけでは作れない状態（生きた別の持ち主の親・終わった親・親の記録の障害）は、このテストで作らない（ledger のテストが照らす）。
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, listRuns, readContract, readParentRef, readRun, runsParent } from '../../ledger/scripts/api.mjs'
import { claimArgv, cli, defaultPlan, putFile, runWorkflow, setup } from './test-harness.mjs'

const OWNER = 'audit'
const HERE = path.dirname(fileURLToPath(import.meta.url))

// ---------------- 置き場の根と記録の読み方（U1 の置き場の約束） ----------------

// テストごとに置き場の根 T（LOOM_RUNS_ROOT）を新しい一時ディレクトリに向ける。CLI は同じプロセスでも子プロセスでも process.env を継ぐので、
// 本物のホームにも対象の repo にも書かない。記録は api.mjs の listRuns・readRun・runsParent で読み、node:fs は T と一時 repo の下だけに使う。
let T = null
beforeEach(() => {
  T = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-runs-root-')))
  process.env.LOOM_RUNS_ROOT = T
})
afterEach(() => {
  delete process.env.LOOM_RUNS_ROOT
  rmSync(T, { recursive: true, force: true })
})
// 引数は黒板 s（s.repo が一時 repo R）か listRuns の要素で受け、api.mjs の読み出しの口には object の欄を渡す（INV-2 の印を path の束縛に付けない）。
const runsOf = (s) => listRuns(s.repo)
const rowsOf = (run) => readRun(run.dir).rows
// 共通の親の下にちょうど 1 つある run と、その行。
function onlyRun(s, what = '') {
  const rs = runsOf(s)
  assert.equal(rs.length, 1, `${what}listRuns(R) の長さが 1 でない: ${rs.length}`)
  return { run: rs[0], dir: rs[0].dir, rows: rowsOf(rs[0]) }
}
// 共通の親 P の位置に通常のファイルを置いて記録の場所を作れなくする（記録の無いときの基準の黒板）。
const blockParent = (s) => writeFileSync(runsParent(s.repo), 'blocked\n')
// 対象の repo の中に記録の場所が無く、全ての run が T の下にある。
function assertOutsideRepo(s) {
  assert.equal(existsSync(path.join(s.repo, '.git', 'loom-runs')), false, 'R/.git/loom-runs がある')
  assert.equal(existsSync(path.join(s.repo, '.loom-runs')), false, 'R/.loom-runs がある')
  const rs = runsOf(s)
  assert.ok(rs.length >= 1, `run がある: ${rs.length}`)
  for (const r of rs) assert.ok(r.dir.startsWith(T + path.sep), `${r.dir} が T の下`)
}
const ofKind = (rows, kind) => rows.filter((r) => r.kind === kind)
const nonEmpty = (v) => typeof v === 'string' && v.length > 0
function assertHandRows(rows) {
  assert.ok(ofKind(rows, 'start').length >= 1 && ofKind(rows, 'settle').length >= 1, `start と settle の行がある: ${JSON.stringify(rows)}`)
  for (const r of rows.filter((x) => x.kind === 'start' || x.kind === 'settle')) for (const k of ['attempt', 'stage', 'subject']) assert.ok(nonEmpty(r[k]), `${r.kind} の行の ${k}: ${JSON.stringify(r)}`)
}
// 読めない記録: rows.jsonl をディレクトリに置き換える。
function breakRows(run) {
  rmSync(path.join(run.dir, 'rows.jsonl'), { force: true })
  mkdirSync(path.join(run.dir, 'rows.jsonl'))
}
// 書けない記録: run の dir を 0555 にして排他のファイルを作れなくする。返す関数で戻す（T を消す前に戻すため、確かめた直後に呼ぶ）。
function lockDir(t, run) {
  chmodSync(run.dir, 0o555)
  const unlock = () => { try { chmodSync(run.dir, 0o755) } catch {} }
  t.after(unlock)
  return unlock
}
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0
// 2 つの黒板の出力を、一時ディレクトリの絶対 path を揃えてから比べる。
const same = (a, from, to) => JSON.parse(JSON.stringify(a).split(from).join(to))

// ---------------- このファイルと CLI の文（静的） ----------------

// 照らす文字列は、このファイルの本文に字面で残らないよう分けて組む。
const BANNED = [['runlog', '.mjs'], ['import', '('], ["'-", "e'"], ['--input', '-type'], ['create', 'Require'], ['node', ' -e']].map((p) => p.join(''))
const API_NAMES = ['KIND', 'listRuns', 'readContract', 'readParentRef', 'readRun', 'runsParent']
// ledger からの import は api.mjs の名前つきの静的な import で、設計の挙げる名前だけ。兄弟のスキルのファイルを import しない。
function assertOwnText(extra = []) {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8')
  for (const b of [...BANNED, ...extra]) assert.ok(!src.includes(b), `本文に ${b} がある`)
  const imports = [...src.matchAll(/^import (.*) from '([^']+)'$/gm)]
  const ledger = imports.filter((m) => m[2].startsWith('../'))
  assert.ok(ledger.length >= 1, 'ledger の import がある')
  for (const m of ledger) {
    assert.equal(m[2], '../../ledger/scripts/api.mjs', `兄弟のファイルの import: ${m[2]}`)
    const names = m[1].replace(/^\{|\}$/g, '').split(',').map((x) => x.trim()).filter(Boolean)
    for (const n of names) assert.ok(API_NAMES.includes(n), `api.mjs から設計に無い名前を import する: ${n}`)
  }
}
// CLI の文: 渡す箇所が各 1 か所で返り値を受けず、束縛の判定・行の追記・記録の核の import が無く、LedgerError を 3 か 2 にする。
function assertCliText(file, calls, { forbid = ['bindRun', 'runBinding', 'H.record'] } = {}) {
  const src = readFileSync(path.join(HERE, file), 'utf8')
  for (const c of calls) {
    assert.equal(src.split(c).length - 1, 1, `${c} が 1 か所`)
    assert.ok(new RegExp(`^\\s*${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm').test(src), `${c} の返り値を受けない`)
  }
  for (const f of [...forbid, BANNED[0]]) assert.ok(!src.includes(f), `${file} に ${f} がある`)
  assert.ok(/e\.extra && e\.extra\.busy \? 3 : 2/.test(src), 'LedgerError を busy なら 3、それ以外は 2 にする')
}

// ---------------- 黒板の作り方 ----------------

// .git ディレクトリを持つ一時 repo R の黒板。block なら P の位置に通常のファイルを置く（記録無しの基準）。init: false なら init を流さない。
function board(t, { block = false, init = true, args = [], ...opts } = {}) {
  const s = setup(t, { ...opts, args, init: false })
  if (!s.initArgv) s.initArgv = ['init', '--state', s.state, '--repo', s.repo, ...args]
  mkdirSync(path.join(s.repo, '.git'))
  if (block) blockParent(s)
  s.r = init ? cli(...s.initArgv) : null
  return s
}
// next が返した呼び出しの claim を流し、claim の出力を返す。before() は最初の claim の直前に呼ぶ。
async function claimsOf(s, n, before = null) {
  const claims = []
  await runWorkflow(n.args, async (prompt) => {
    const argv = claimArgv(prompt)
    if (!argv) return { notes: [] }
    if (before && !claims.length) before()
    claims.push(cli(...argv))
    return { notes: [] }
  })
  return claims
}

// ---------------- 開く ----------------

test(`U8C1 参照の無い黒板の ${OWNER} の init（--repo R）: listRuns(R) が 0 から 1 になり、1 行目が kind accept・run_kind ${OWNER}、出力が記録無しのときと同じ`, (t) => {
  const b = board(t, { block: true })
  const s = board(t, { init: false })
  assert.equal(runsOf(s).length, 0)
  s.r = cli(...s.initArgv)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.deepEqual(same(b.r, b.d, s.d), s.r, '出力の JSON が記録無しのときと同じ')
  const { rows } = onlyRun(s)
  assert.deepEqual([rows[0].kind, rows[0].run_kind], ['accept', OWNER])
})

test(`U8C3 --repo R の ${OWNER} の init と next の後: R/.git/loom-runs と R/.loom-runs が無く、listRuns(R) の dir が全て T の下`, (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  cli('next', '--state', s.state)
  assertOutsideRepo(s)
})

test(`U8C4 P の位置に通常のファイルを置いた ${OWNER} の init と next: init は終了状態 0 で、init と next の出力が置き場を壊さないときと同じ（壊さない側には run がある）`, (t) => {
  const ok = board(t)
  const b = board(t, { block: true })
  assert.equal(b.r.code, 0, JSON.stringify(b.r))
  assert.deepEqual(same(b.r, b.d, ok.d), ok.r)
  assert.deepEqual(same(cli('next', '--state', b.state), b.d, ok.d), cli('next', '--state', ok.state))
  onlyRun(ok, '壊さない側: ')
})

test(`U8C17 ${OWNER} の run の start・settle の行は全て attempt・stage・subject に空でない文字列を持つ`, async (t) => {
  const s = board(t)
  const r = await completeRun(s)
  assert.equal(r.stop, 'complete', JSON.stringify(r))
  assertHandRows(onlyRun(s).rows)
})

test(`U8C19 このテストの本文: 子プロセスの文字列の実行・動的な import・記録の核の import・兄弟の CLI の名前が無く、ledger の import が api.mjs の名前つきの設計の名前だけ`, () => {
  assertOwnText([['probe', '-cli'].join('')])
})

// ---------------- audit の手順 ----------------

// probe の手を、全ての意図を supported と答える答えで返す（complete まで流すため）。
const answerAll = (s) => (n) => {
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
  return { schema: 1, bundle_id: q.bundle_id, judgments: q.intents.map((it) => ({ intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: 'エラー時に終了状態 2 を返す。', support: it.related, added_findings: [], confirm: null })), undecided: [], groups: null }
}
const completeRun = async (s, opts = {}) => (await s.drive({}, { maxSteps: 12, onProbe: answerAll(s), ...opts })).stop
// 計画役が価値の問いを出して needs_input で止まる組。
const askValue = { plan: ({ inputs }) => ({ ...defaultPlan(inputs), questions: [{ id: 'Q1', question: '確かめ方を選ぶか', kind: 'value', why_value_judgment: '利用者判断', options: ['a', 'b'], has_recommendation: true, recommendation: 'a', evidence: 'out/goal/goal.json の AC1', risk: '確かめ方を誤ると見落とす' }] }) }

test('U8C2 --repo の無い audit の init を cwd R で流すと listRuns(R) が 1', (t) => {
  const s = board(t, { init: false })
  const at = s.initArgv.indexOf('--repo')
  const argv = [...s.initArgv.slice(0, at), ...s.initArgv.slice(at + 2)]
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  process.chdir(s.repo)
  const r = cli(...argv)
  process.chdir(cwd)
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(runsOf(s).length, 1)
})

test('U8C8 単独の audit の init の後に自分の run の dir を消して claim: 終了状態 2・cause run_ref_broken で、listRuns(R) の長さが claim の前と同じ', async (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const mine = onlyRun(s)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  rmSync(mine.dir, { recursive: true, force: true })
  const before = runsOf(s).length
  const claims = await claimsOf(s, n)
  assert.ok(claims.length >= 1, 'claim を流した')
  assert.equal(claims[0].code, 2, JSON.stringify(claims[0]))
  assert.equal(claims[0].cause, 'run_ref_broken')
  assert.equal(runsOf(s).length, before)
})

test('U8C11 単独の audit が問いで needs_input、--max-agents-total 1 で limit に止まる next: kind wait・kind limit の行が 1 件ずつ足され、出力が記録無しのときと同じ', async (t) => {
  const qb = board(t, { block: true })
  const qs = board(t)
  const rqb = (await qb.drive(askValue)).stop
  const rqs = (await qs.drive(askValue)).stop
  assert.equal(rqs.stop, 'needs_input', JSON.stringify(rqs))
  assert.deepEqual(same(rqb, qb.d, qs.d), rqs)
  assert.equal(ofKind(onlyRun(qs, 'needs_input: ').rows, 'wait').length, 1)
  const lb = board(t, { block: true, args: ['--max-agents-total', '1'] })
  const ls = board(t, { args: ['--max-agents-total', '1'] })
  const rlb = (await lb.drive({})).stop
  const rls = (await ls.drive({})).stop
  assert.equal(rls.stop, 'limit', JSON.stringify(rls))
  assert.deepEqual(same(rlb, lb.d, ls.d), rls)
  assert.equal(ofKind(onlyRun(ls, 'limit: ').rows, 'limit').length, 1)
})

test('U8C14 単独の audit を phase p1 で complete まで流し、--phase p2 の reframe: p1 の run の rows が変わらず、listRuns(R) が 1 増え、reframe の出力が記録無しのときと同じ', async (t) => {
  const finish = async (x) => {
    const r = await completeRun(x)
    assert.equal(r.stop, 'complete', JSON.stringify(r))
  }
  const reframe = (x) => cli('reframe', '--state', x.state, '--phase', 'p2', '--target', putFile(x.repo, 'impl.mjs', 'export const x = 1\n'))
  const b = board(t, { block: true, args: ['--phase', 'p1'] })
  const s = board(t, { args: ['--phase', 'p1'] })
  await finish(b)
  const ob = reframe(b)
  await finish(s)
  const first = onlyRun(s, 'p1 の complete の後: ')
  const os = reframe(s)
  assert.equal(os.code, 0, JSON.stringify(os))
  assert.deepEqual(same(ob, b.d, s.d), os)
  assert.deepEqual(rowsOf(first.run), first.rows, '終わった run の記録は変わらない')
  const rs = runsOf(s)
  assert.equal(rs.length, 2)
  const added = rs.find((r) => r.dir !== first.dir)
  assert.deepEqual([rowsOf(added)[0].kind, added.run_kind], ['accept', OWNER])
})

test('U8C15 単独の audit の init の直後に同じ phase の reframe: listRuns(R) の長さが変わらず、reframe の出力が記録無しのときと同じ', (t) => {
  const b = board(t, { block: true, args: ['--phase', 'p1'] })
  const s = board(t, { args: ['--phase', 'p1'] })
  const n = runsOf(s).length
  assert.equal(n, 1, 'init が run を開いた')
  const ob = cli('reframe', '--state', b.state, '--phase', 'p1', '--target', b.targetPaths[0])
  const os = cli('reframe', '--state', s.state, '--phase', 'p1', '--target', s.targetPaths[0])
  assert.equal(os.code, 0, JSON.stringify(os))
  assert.deepEqual(same(ob, b.d, s.d), os)
  assert.equal(runsOf(s).length, n)
})

test('U8C16 参照の無い黒板で単独の audit を init して readParentRef(state): state live・owner audit・run_id が listRuns(R) の audit の run の run_id', (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const ref = readParentRef(s.state)
  const { run } = onlyRun(s)
  assert.deepEqual([ref.state, ref.owner, ref.run_id], ['live', OWNER, run.run_id])
})

test('U8C18 audit-cli.mjs: init の H.init(L, { repo }) と reframe の H.bindRun({ repo }) が各 1 か所あり返り値を受けず、runBinding・H.record・記録の核の import が無く、LedgerError を 3 か 2 にする', () => {
  assertCliText('audit-cli.mjs', ['H.init(L, { repo })', 'H.bindRun({ repo })'], { forbid: ['runBinding', 'H.record'] })
})
