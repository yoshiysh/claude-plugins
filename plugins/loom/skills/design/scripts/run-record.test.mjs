// design の CLI から run の記録の境界へ repo を渡すことのテスト（設計 U7。ケース U7C*）。
// 観測は自分の CLI と test-harness.mjs の口、ledger の api.mjs の名前つきの静的な import だけで行う（INV-1・INV-2）。
// 自分のスキルだけでは作れない状態（生きた別の持ち主の親・終わった親・親の記録の障害）は、このテストで作らない（ledger のテストが照らす）。
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listRuns, readRun, runsParent } from '../../ledger/scripts/api.mjs'
import { claimArgv, cli, defaultArch, runWorkflow, setup } from './test-harness.mjs'

const OWNER = 'design'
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
function board(t, { block = false, init = true, ...opts } = {}) {
  const s = setup(t, { ...opts, init: false })
  mkdirSync(path.join(s.repo, '.git'))
  if (block) blockParent(s)
  s.r = init ? cli(...s.initArgv) : null
  return s
}
// 価値の問いを 1 つ出して needs_input で止まる arch の結果。
const VALUE_Q = { id: 'Q1', question: '終了コードの拡張を許すか', kind: 'value', why_value_judgment: '利用者判断', options: ['はい', 'いいえ'], has_recommendation: true, recommendation: 'いいえ', evidence: 'out/goal/goal.json の C1（互換を保つ）', risk: '拡張を許さないと将来の追加で破壊的変更になる' }
const askValue = { arch: ({ inputs }) => ({ ...defaultArch(inputs), questions: [VALUE_Q] }) }
// complete まで流し、claim・submit の出力（log）と停止、各手の ingest を返す。
async function flow(s, handlers = {}) {
  const log = []
  const r = await s.drive(handlers, { log })
  return { log, stop: r.stop, ingests: r.steps.map((x) => x.ingest) }
}

// ---------------- 開く ----------------

test('U7C1 参照の無い黒板の design の init（--repo R）: listRuns(R) が 0 から 1 になり、1 行目が kind accept・run_kind design、出力が記録無しのときと同じ', (t) => {
  const b = board(t, { block: true })
  const s = board(t, { init: false })
  assert.equal(runsOf(s).length, 0)
  s.r = cli(...s.initArgv)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.deepEqual(same(b.r, b.d, s.d), s.r, '出力の JSON が記録無しのときと同じ')
  const { rows } = onlyRun(s)
  assert.deepEqual([rows[0].kind, rows[0].run_kind], ['accept', OWNER])
})

test('U7C3 --repo R の design の init と next の後: R/.git/loom-runs と R/.loom-runs が無く、listRuns(R) の dir が全て T の下', (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  cli('next', '--state', s.state)
  assertOutsideRepo(s)
})

test('U7C4 P の位置に通常のファイルを置いた design の init と next: init は終了状態 0 で、init と next の出力が置き場を壊さないときと同じ（壊さない側には run がある）', (t) => {
  const ok = board(t)
  const b = board(t, { block: true })
  assert.equal(b.r.code, 0, JSON.stringify(b.r))
  assert.deepEqual(same(b.r, b.d, ok.d), ok.r)
  assert.deepEqual(same(cli('next', '--state', b.state), b.d, ok.d), cli('next', '--state', ok.state))
  onlyRun(ok, '壊さない側: ')
})

// ---------------- 手の行と記録の障害 ----------------

test('U7C5 単独の design の claim と submit: rows に kind start・subject <worker>:<task> と kind settle・state accepted の行があり、claim と submit の出力が記録無しのときと同じ', async (t) => {
  const b = board(t, { block: true })
  const s = board(t)
  const fb = await flow(b)
  const fs = await flow(s)
  assert.equal(fs.stop.stop, 'complete', JSON.stringify(fs.stop))
  assert.deepEqual(same(fb.log, b.d, s.d), fs.log, 'claim と submit の出力が同じ')
  const { rows } = onlyRun(s)
  const starts = ofKind(rows, 'start').filter((r) => !r.subject.startsWith('call:'))
  assert.ok(starts.length >= 1, `担当の start の行がある: ${JSON.stringify(rows)}`)
  for (const st of starts) {
    assert.match(st.subject, /^[^:]+:.+$/, 'subject は <worker>:<task>')
    assert.ok(rows.some((r) => r.kind === 'settle' && r.state === 'accepted' && r.attempt === st.attempt && r.subject === st.subject), `${st.subject} の受理の行`)
  }
})

test('U7C7 単独の design の init の後に rows.jsonl をディレクトリに置き換えて claim・submit・next: 出力と終了状態が記録無しのときと同じ', async (t) => {
  const b = board(t, { block: true })
  const s = board(t)
  breakRows(onlyRun(s).run)
  const fb = await flow(b)
  const fs = await flow(s)
  assert.equal(fs.stop.stop, 'complete', JSON.stringify(fs.stop))
  assert.deepEqual(same(fb, b.d, s.d), fs)
})

test('U7C9 単独の design の init の後に自分の run の dir を消して claim: 終了状態 2・cause run_ref_broken で、listRuns(R) の長さが claim の前と同じ', async (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const mine = onlyRun(s)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  rmSync(mine.dir, { recursive: true, force: true })
  const before = runsOf(s).length
  const claims = []
  await runWorkflow(n.args, async (prompt) => {
    const argv = claimArgv(prompt)
    if (argv) claims.push(cli(...argv))
    return { notes: [] }
  })
  assert.ok(claims.length >= 1, 'claim を流した')
  assert.equal(claims[0].code, 2, JSON.stringify(claims[0]))
  assert.equal(claims[0].cause, 'run_ref_broken')
  assert.equal(runsOf(s).length, before)
})

// ---------------- 停止 ----------------

test('U7C12 単独の design が価値の問いで needs_input で止まる next: kind wait の行が 1 件足され、出力が記録無しのときと同じ', async (t) => {
  const b = board(t, { block: true })
  const s = board(t)
  const rb = await b.drive(askValue)
  const rs = await s.drive(askValue)
  assert.equal(rs.stop.stop, 'needs_input', JSON.stringify(rs.stop))
  assert.deepEqual(same(rb.stop, b.d, s.d), rs.stop)
  assert.equal(ofKind(onlyRun(s).rows, 'wait').length, 1)
})

test('U7C15 design の run の start・settle の行は全て attempt・stage・subject に空でない文字列を持つ', async (t) => {
  const s = board(t)
  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assertHandRows(onlyRun(s).rows)
})

// ---------------- 文（静的） ----------------

test('U7C17 design-cli.mjs: cmdInit に H.init(L, { repo }) が 1 か所あり返り値を受けず、bindRun・runBinding・H.record・記録の核の import が無く、LedgerError を 3 か 2 にする', () => {
  assertCliText('design-cli.mjs', ['H.init(L, { repo })'])
})

test('U7C18 このテストの本文: 子プロセスの文字列の実行・動的な import・記録の核の import が無く、ledger の import が api.mjs の名前つきの設計の名前だけ', () => {
  assertOwnText()
})
