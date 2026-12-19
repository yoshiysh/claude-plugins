// probe の CLI から run の記録の境界へ repo を渡すことのテスト（設計 U10。ケース U10C*）。
// 観測は自分の CLI・test-harness.mjs と、ledger の api.mjs の名前つきの静的な import だけで行う（INV-1・INV-2）。
// 親の fixture は、黒板 A の probe の run の親の参照を readContract で読み、harness の putContract で黒板 B に写して作る。
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, listRuns, readContract, readRun, runsParent } from '../../ledger/scripts/api.mjs'
import { cli, putContract, seededQuery, setup } from './test-harness.mjs'

const OWNER = 'probe'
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

function childCli(env, ...argv) {
  const r = spawnSync(process.execPath, [path.join(HERE, 'probe-cli.mjs'), ...argv], { encoding: 'utf8', env: { ...process.env, ...env } })
  let out
  try { out = JSON.parse(r.stdout) } catch { out = { stdout: r.stdout, stderr: r.stderr } }
  return { code: r.status, ...out }
}
// probe の黒板（--query の問いの束）と、.git ディレクトリを持つ記録のための一時 repo R（d/R）。runRepo が偽なら --run-repo を渡さない。
function board(t, { init = true, runRepo = true, query = undefined, args = [] } = {}) {
  const s = setup(t, { standalone: true, init: false, ...(query ? { query } : {}) })
  s.repo = path.join(s.d, 'R')
  mkdirSync(path.join(s.repo, '.git'), { recursive: true })
  s.queryFile = path.join(s.d, 'standalone-query.json')
  s.initArgv = ['init', '--state', s.state, '--query', s.queryFile, ...(runRepo ? ['--run-repo', s.repo] : []), ...args]
  s.r = init ? cli(...s.initArgv) : null
  return s
}
// 黒板 a の親の参照（a の probe の run）の写しを置いた黒板 B。B には自分の束縛が無いので、境界はその run を別の run と読む。
function childBoard(t, a, opts = {}) {
  const ref = readContract(a.state, KIND.RUN_PARENT)
  assert.ok(ref, '黒板 A に親の参照がある')
  const b = board(t, { runRepo: false, init: false, ...opts })
  putContract(b.state, 'run', 'parent.json', ref)
  return b
}
const statusOf = (s) => readContract(s.state, KIND.PROBE_STATUS)
const rootEntries = () => readdirSync(T)
const keysOf = (r) => Object.keys(r).filter((k) => k !== 'code').sort()
const INIT_KEYS = ['bundle_id', 'intents', 'ok', 'seeded', 'state']
const QUOTE = 'エラー時に終了状態 1 を返す実装になっている。'
// 意図ありの束を exam → confirm → group で complete まで流す役の結果。
const ANSWERS = {
  exam: () => ({ verdict: 'keep', summary: '終了状態 1 の実装が仕様 2 と食い違っている', quote: QUOTE, support: ['F1'], added_findings: [] }),
  confirm: () => ({ verdict: 'agree', quote: QUOTE, reason: '本文の記述と一致する' }),
  group: () => ({ groups: [{ id: 'G1', layer: '実装', root_cause: '終了状態の不一致', keys: ['F1'] }], unassigned: [] }),
}
// 意図を 2 つ持つ束（1 つの claim で 2 担当を取る）。
const twoIntents = (doc) => {
  const q = seededQuery(doc)
  q.intents.push({ ...q.intents[0], id: 'I2', key: 'k-finding-2' })
  return q
}
function claimFirst(s, n) {
  const w = n.args.wave.rows[0]
  return { worker: w.id, c: cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage) }
}
// 提出の無い呼び出しを閉じる（進みの無い呼び出しを数える）。結果のファイルは黒板の外（一時ディレクトリ d）に置く。
function emptyIngest(s, n, name) {
  const f = path.join(s.d, name)
  writeFileSync(f, JSON.stringify({ agents: [] }))
  return cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f)
}
// 別の問いのファイル（束の名前だけ違う）。
function secondQuery(s) {
  const f = path.join(s.d, 'second-query.json')
  writeFileSync(f, JSON.stringify(seededQuery(s.doc, { bundle_id: 'b-second' })))
  return f
}
const complete = async (s) => {
  const r = await s.drive(ANSWERS)
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  return r
}

// ---------------- 開く ----------------

test('U10C1 参照の無い黒板で --run-repo R の probe の init: listRuns(R) が 0 から 1 になり、rows[0].kind が accept、出力の鍵の集合が ok・state・bundle_id・seeded・intents', (t) => {
  const s = board(t, { init: false })
  assert.equal(runsOf(s).length, 0)
  s.r = cli(...s.initArgv)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.deepEqual(keysOf(s.r), INIT_KEYS)
  const { rows } = onlyRun(s)
  assert.deepEqual([rows[0].kind, rows[0].run_kind], ['accept', OWNER])
})

test('U10C2 cwd を .git を持つ一時 repo C にして --run-repo を省いた probe の init と next: T の直下が 0 件で listRuns(C) が空、--run-repo R の手順と出力の鍵の集合と stop が等しい', (t) => {
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  const c = board(t, { runRepo: false, init: false })
  process.chdir(c.repo)
  c.r = cli(...c.initArgv)
  const nc = cli('next', '--state', c.state)
  process.chdir(cwd)
  assert.equal(c.r.code, 0, JSON.stringify(c.r))
  assert.deepEqual(rootEntries(), [], 'cwd から親を導かない')
  assert.deepEqual(runsOf(c), [])
  const g = board(t)
  const ng = cli('next', '--state', g.state)
  assert.deepEqual(keysOf(c.r), keysOf(g.r))
  assert.deepEqual([keysOf(nc), nc.stop], [keysOf(ng), ng.stop])
  onlyRun(g, '--run-repo を与えた側: ')
})

test('U10C3 --run-repo に通常のファイルと無い path を与えた前の台帳の無い init: どちらも終了状態 2・ok false で、PROBE_STATUS が null、T の直下が 0 件', (t) => {
  for (const kind of ['file', 'missing']) {
    const s = board(t, { init: false, runRepo: false })
    const p = path.join(s.d, kind === 'file' ? 'not-a-dir' : 'no-such-dir')
    if (kind === 'file') writeFileSync(p, 'x\n')
    const r = cli(...s.initArgv, '--run-repo', p)
    assert.deepEqual([r.code, r.ok], [2, false], `${kind}: ${JSON.stringify(r)}`)
    assert.equal(statusOf(s), null)
    assert.deepEqual(rootEntries(), [])
  }
})

test('U10C4 --run-repo R の単独の probe を limit で止めた stateDir で、別の問いのファイルと無い path の --run-repo で init: 終了状態 2 で、PROBE_STATUS と run の rows の行数が流す前と等しい', async (t) => {
  const s = board(t, { args: ['--max-agents-total', '1'] })
  const r = await s.drive(ANSWERS)
  assert.equal(r.stop.stop, 'limit', JSON.stringify(r.stop))
  const before = statusOf(s)
  const mine = onlyRun(s)
  const i2 = cli('init', '--state', s.state, '--query', secondQuery(s), '--run-repo', path.join(s.d, 'no-such-dir'))
  assert.equal(i2.code, 2, JSON.stringify(i2))
  assert.deepEqual(statusOf(s), before)
  assert.equal(rowsOf(mine.run).length, mine.rows.length)
})

// ---------------- 親から呼ばれる ----------------

test('U10C5 黒板 A の probe の run X の参照の写しを置いた黒板 B の init: listRuns(R) の長さが変わらず、X の rows に kind child・subject probe:accept・state accepted・parent.run が X の行が 1 件足される', (t) => {
  const a = board(t)
  const x = onlyRun(a)
  const b = childBoard(t, a)
  b.r = cli(...b.initArgv)
  assert.equal(b.r.code, 0, JSON.stringify(b.r))
  assert.equal(runsOf(a).length, 1)
  const rows = rowsOf(x.run)
  assert.equal(rows.length, x.rows.length + 1)
  const row = rows.at(-1)
  assert.deepEqual([row.kind, row.subject, row.state, row.parent && row.parent.run], ['child', `${OWNER}:accept`, 'accepted', x.run.run_id])
})

test('U10C6 同じ黒板 B で init の前に X の rows.jsonl をディレクトリに置き換えて probe の init: 終了状態 2・cause run_record_failed で、B の PROBE_STATUS が null', (t) => {
  const a = board(t)
  const x = onlyRun(a)
  const b = childBoard(t, a)
  breakRows(x.run)
  const r = cli(...b.initArgv)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_record_failed')
  assert.equal(statusOf(b), null)
})

test('U10C7 D1 で --run-repo R の probe の init と next の後に run の dir を消して claim、D2 で init だけ（pending 無し）の後に run の dir を消して別の問いのファイルの init: どちらも終了状態 2・cause run_ref_broken で、listRuns(R) の長さが 0', (t) => {
  const d1 = board(t)
  const n = cli('next', '--state', d1.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  rmSync(onlyRun(d1).dir, { recursive: true, force: true })
  const { c } = claimFirst(d1, n)
  assert.deepEqual([c.code, c.cause], [2, 'run_ref_broken'], JSON.stringify(c))
  assert.equal(runsOf(d1).length, 0)
  const d2 = board(t)
  assert.equal(d2.r.code, 0, JSON.stringify(d2.r))
  rmSync(onlyRun(d2).dir, { recursive: true, force: true })
  const i2 = cli('init', '--state', d2.state, '--query', secondQuery(d2), '--run-repo', d2.repo)
  assert.deepEqual([i2.code, i2.cause], [2, 'run_ref_broken'], JSON.stringify(i2))
  assert.equal(runsOf(d2).length, 0)
})

test('U10C8 黒板 A の probe を complete まで流して参照の写しを黒板 B に置き、--run-repo を省いた B の init: A の run の rows の行数が変わらず、その親の下の run が 1 つ増える', async (t) => {
  const a = board(t)
  await complete(a)
  const x = onlyRun(a)
  const b = childBoard(t, a)
  b.r = cli(...b.initArgv)
  assert.equal(b.r.code, 0, JSON.stringify(b.r))
  assert.equal(rowsOf(x.run).length, x.rows.length)
  const rs = runsOf(a)
  assert.equal(rs.length, 2)
  assert.equal(path.dirname(rs.find((r) => r.dir !== x.dir).dir), path.dirname(x.dir))
})

// ---------------- 記録の場所を開けない・書けない ----------------

test('U10C9 LOOM_RUNS_ROOT を通常のファイルに向けた子の --run-repo R の probe の init と next: どちらも終了状態 0 で、向けない別の黒板と出力の鍵の集合と stop が等しく、PROBE_STATUS がある', (t) => {
  const ok = board(t)
  const nOk = cli('next', '--state', ok.state)
  onlyRun(ok, '向けない側: ')
  const s = board(t, { init: false })
  const f = path.join(s.d, 'root-file')
  writeFileSync(f, 'x\n')
  const i = childCli({ LOOM_RUNS_ROOT: f }, ...s.initArgv)
  const n = childCli({ LOOM_RUNS_ROOT: f }, 'next', '--state', s.state)
  assert.deepEqual([i.code, n.code], [0, 0], JSON.stringify([i, n]))
  assert.deepEqual(keysOf(i), keysOf(ok.r))
  assert.deepEqual([keysOf(n), n.stop], [keysOf(nOk), nOk.stop])
  assert.ok(statusOf(s), 'status.json が保存される')
})

test('U10C10 --run-repo R の単独の probe の claim と submit: その run の rows に kind start と kind settle・state accepted の行がある', async (t) => {
  const s = board(t)
  await complete(s)
  const { rows } = onlyRun(s)
  const starts = ofKind(rows, 'start')
  assert.ok(starts.length >= 1, JSON.stringify(rows))
  for (const st of starts) assert.ok(rows.some((x) => x.kind === 'settle' && x.state === 'accepted' && x.attempt === st.attempt && x.subject === st.subject), `${st.subject} の受理の行`)
})

test('U10C11 --run-repo R の単独の probe の rows.jsonl をディレクトリに置き換えて claim・submit・next: 置き換えない別の黒板と終了状態が等しく、出力が path を置き換えると等しい', async (t) => {
  const ok = board(t)
  const s = board(t)
  breakRows(onlyRun(s).run)
  const logOk = []
  const logS = []
  const dOk = await ok.drive(ANSWERS, { log: logOk })
  const dS = await s.drive(ANSWERS, { log: logS })
  assert.equal(dS.stop.stop, 'complete', JSON.stringify(dS.stop))
  assert.deepEqual(same(logS, s.d, ok.d), logOk)
  assert.deepEqual(same(dS.stop, s.d, ok.d), dOk.stop)
  assert.deepEqual(same(dS.steps.map((x) => x.ingest), s.d, ok.d), dOk.steps.map((x) => x.ingest))
})

test('U10C12 --run-repo R の単独の probe で 2 担当を claim し、片方の結果だけを書いて submit せずに ingest: 書いた担当に state recovered の settle が 1 件足され、もう片方が readRun の unsettled にある', (t) => {
  const s = board(t, { query: twoIntents })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const { worker, c } = claimFirst(s, n)
  assert.equal(c.tasks.length, 2, JSON.stringify(c))
  const [wrote, left] = c.tasks
  writeFileSync(wrote.result_path, JSON.stringify(ANSWERS.exam()))
  const f = path.join(s.d, 'wf.json')
  writeFileSync(f, JSON.stringify({ agents: [{ id: worker, ok: true }] }))
  const g = cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f)
  assert.equal(g.code, 0, JSON.stringify(g))
  const { run, rows } = onlyRun(s)
  assert.deepEqual(rows.filter((x) => x.kind === 'settle' && x.subject === `${worker}:${wrote.id}`).map((x) => x.state), ['recovered'], JSON.stringify(rows))
  assert.deepEqual(readRun(run.dir).unsettled.map((x) => x.subject), [`${worker}:${left.id}`])
})

// ---------------- 終わりと停止 ----------------

test('U10C13 --run-repo R の単独の probe を complete まで流すと、その run の rows の最後の行が kind end・state complete', async (t) => {
  const s = board(t)
  await complete(s)
  const { rows } = onlyRun(s)
  assert.deepEqual([rows.at(-1).kind, rows.at(-1).state], ['end', 'complete'])
})

test('U10C14 生きた run X の参照の写しを置いた黒板 B の probe を complete まで流すと、X の rows に kind child・subject probe:complete:<16 桁の 16 進>・state complete の行があり、kind end の行が 0 件', async (t) => {
  const a = board(t)
  const x = onlyRun(a)
  const b = childBoard(t, a)
  b.r = cli(...b.initArgv)
  assert.equal(b.r.code, 0, JSON.stringify(b.r))
  await complete(b)
  const rows = rowsOf(x.run)
  const ends = rows.filter((r) => r.kind === 'child' && new RegExp(`^${OWNER}:complete:[0-9a-f]{16}$`).test(r.subject))
  assert.deepEqual(ends.map((r) => r.state), ['complete'], JSON.stringify(rows))
  assert.equal(ofKind(rows, 'end').length, 0)
})

test('U10C15 --run-repo R・--max-agents-total 1 の単独の probe が limit で止まる: kind limit の行が 1 件で、kind end の行が 0 件', async (t) => {
  const s = board(t, { args: ['--max-agents-total', '1'] })
  const r = await s.drive(ANSWERS)
  assert.equal(r.stop.stop, 'limit', JSON.stringify(r.stop))
  const { rows } = onlyRun(s)
  assert.equal(ofKind(rows, 'limit').length, 1)
  assert.equal(ofKind(rows, 'end').length, 0)
})

test('U10C16 --run-repo R の単独の probe が blocked（進みの無い呼び出しの連続）で止まる: kind block の行が 1 件で、kind end の行が 0 件', (t) => {
  const s = board(t)
  for (const name of ['e1.json', 'e2.json']) {
    const n = cli('next', '--state', s.state)
    assert.equal(n.code, 0, JSON.stringify(n))
    assert.equal(emptyIngest(s, n, name).code, 0)
  }
  const st = cli('next', '--state', s.state)
  assert.equal(st.stop, 'blocked', JSON.stringify(st))
  const { rows } = onlyRun(s)
  assert.equal(ofKind(rows, 'block').length, 1)
  assert.equal(ofKind(rows, 'end').length, 0)
})

test('U10C17 complete まで流した stateDir で同じ next をもう 1 回: その run の rows の行数と listRuns(R) の長さが流す前と等しい', async (t) => {
  const s = board(t)
  const r = await complete(s)
  const { rows } = onlyRun(s)
  assert.deepEqual(cli('next', '--state', s.state), r.stop)
  assert.equal(onlyRun(s, '流し直しの後: ').rows.length, rows.length)
})

// ---------------- 前の台帳がある init ----------------

test('U10C18 complete まで流した stateDir で別の問いのファイルの init（--run-repo R）: 前の run の rows の行数が変わらず、listRuns(R) の長さが 1 多い', async (t) => {
  const s = board(t)
  await complete(s)
  const first = onlyRun(s, 'complete の後: ')
  const i2 = cli('init', '--state', s.state, '--query', secondQuery(s), '--run-repo', s.repo)
  assert.equal(i2.code, 0, JSON.stringify(i2))
  assert.equal(rowsOf(first.run).length, first.rows.length)
  assert.equal(runsOf(s).length, 2)
})

test('U10C19 complete まで流した stateDir で別の問いのファイルの init（--run-repo を省く）: listRuns(R) の長さが 1 多く、増えた run の親が前の run の親と等しい', async (t) => {
  const s = board(t)
  await complete(s)
  const first = onlyRun(s, 'complete の後: ')
  const i2 = cli('init', '--state', s.state, '--query', secondQuery(s))
  assert.equal(i2.code, 0, JSON.stringify(i2))
  const rs = runsOf(s)
  assert.equal(rs.length, 2)
  assert.equal(path.dirname(rs.find((r) => r.dir !== first.dir).dir), path.dirname(first.dir))
})

test('U10C20 limit で止めた（呼び出しは閉じた）単独の run の stateDir で別の問いのファイルの init（--run-repo R）: listRuns(R) の長さが変わらず、出力の鍵の集合が ok・state・bundle_id・seeded・intents', async (t) => {
  const s = board(t, { args: ['--max-agents-total', '1'] })
  const r = await s.drive(ANSWERS)
  assert.equal(r.stop.stop, 'limit', JSON.stringify(r.stop))
  const n = runsOf(s).length
  assert.equal(n, 1, 'init が run を開いた')
  const i2 = cli('init', '--state', s.state, '--query', secondQuery(s), '--run-repo', s.repo)
  assert.equal(i2.code, 0, JSON.stringify(i2))
  assert.deepEqual(keysOf(i2), INIT_KEYS)
  assert.equal(runsOf(s).length, n)
})

test('U10C21 呼び出しを開いて ingest の前の（pending が残る）stateDir で --run-repo R の probe の init: 終了状態 2 で、listRuns(R) の長さと開いている run の rows の行数が変わらない', (t) => {
  const s = board(t)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const mine = onlyRun(s)
  const r = cli(...s.initArgv)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(runsOf(s).length, 1)
  assert.equal(rowsOf(mine.run).length, mine.rows.length)
})

// ---------------- 行の形・init の無い黒板 ----------------

test('U10C22 probe の run の start・settle の行は全て attempt・stage・subject に空でない文字列を持つ', async (t) => {
  const s = board(t)
  await complete(s)
  assertHandRows(onlyRun(s).rows)
})

test('U10C23 init を流していない空の stateDir で probe の next: 終了状態 2・ok false で、T の直下の項目が 0 件', (t) => {
  const s = board(t, { init: false })
  const r = cli('next', '--state', s.state)
  assert.deepEqual([r.code, r.ok], [2, false], JSON.stringify(r))
  assert.deepEqual(rootEntries(), [])
})

// ---------------- 文（静的） ----------------

test('U10C24 probe-cli.mjs に記録の核の import が無く、node:fs の import に statSync が無い', () => {
  const src = readFileSync(path.join(HERE, 'probe-cli.mjs'), 'utf8')
  assert.ok(!src.includes(BANNED[0]), '記録の核の import が無い')
  const fsImport = src.split('\n').find((l) => /^import .* from 'node:fs'$/.test(l)) || ''
  assert.ok(!/\bstatSync\b/.test(fsImport), `node:fs の import: ${fsImport}`)
})

test('U10C25 probe の SKILL.md の手順 1 と 2: 2 つの init の命令に [--run-repo <dir>] があり、記録の 3 つの場合の文・持ち主ごとの記録の規則へのリンク・終了状態が 0 でないときに報告して止まる文がある', () => {
  const skill = readFileSync(path.join(HERE, '..', 'SKILL.md'), 'utf8')
  const step1 = skill.slice(skill.indexOf('\n1. '), skill.indexOf('\n2. '))
  const step2 = skill.slice(skill.indexOf('\n2. '), skill.indexOf('\n3. '))
  const inits = skill.split('\n').filter((l) => /CLI init --state/.test(l))
  assert.equal(inits.length, 2, inits.join('\n'))
  for (const l of inits) assert.ok(l.includes('[--run-repo <dir>]'), l)
  assert.ok(step1.includes('終了状態 2'), '生きた別の run の子で記録の失敗により終了状態 2 で止まる文')
  assert.ok(step1.includes('終わった run'), '終わった run か自分の run の参照で --run-repo 無しでも記録される文')
  assert.ok(step1.includes('記録されない'), '参照も --run-repo も無ければ記録されない文')
  assert.ok(skill.includes('../ledger/references/api.md#持ち主ごとの記録の規則'), '持ち主ごとの記録の規則へのリンク')
  for (const [name, st] of [['手順 1', step1], ['手順 2', step2]]) assert.ok(/0 でない[^\n]*止まる/.test(st), `${name}に終了状態が 0 でないときに報告して止まる文`)
})

test('U10C26 このテストの本文: 子プロセスの文字列の実行・記録の核の import・require の生成が無く、ledger の import が api.mjs の名前つきの設計の名前だけ', () => {
  assertOwnText()
})
