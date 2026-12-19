// locate の CLI の run の記録のテスト（設計 U9。ケース U9C*。issue の分は issue の scripts/run-record.test.mjs）。
// 観測は自分の CLI と、ledger の api.mjs の名前つきの静的な import だけで行う（INV-1・INV-2）。
// 親の fixture が要るケース（U9C5・U9C10・U9C15・U9C21）は tests/loom-run-child-skills.test.mjs にある（api.mjs が親の参照を書く口を export しないため）。
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listRuns, readRun, runsParent } from '../../ledger/scripts/api.mjs'
import { main } from './locate-cli.mjs'

const OWNER = 'locate'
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

function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}
// 自分の CLI を子プロセスで流す（LOOM_RUNS_ROOT をその子だけ通常のファイルに向けるため）。
function childCli(env, ...argv) {
  const r = spawnSync(process.execPath, [path.join(HERE, 'locate-cli.mjs'), ...argv], { encoding: 'utf8', env: { ...process.env, ...env } })
  let out
  try { out = JSON.parse(r.stdout) } catch { out = { stdout: r.stdout, stderr: r.stderr } }
  return { code: r.status, ...out }
}
// 一時ディレクトリ d の下に、.git ディレクトリを持つ対象の repo R（d/repo）と stateDir（d/state。locate の init が作る）を置く。
function board(t, { init = true, args = [] } = {}) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loc-run-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const s = { d, repo: path.join(d, 'repo'), state: path.join(d, 'state') }
  mkdirSync(path.join(s.repo, 'src'), { recursive: true })
  writeFileSync(path.join(s.repo, 'src', 'cart.ts'), 'export function addToCart() { return 1 }\n')
  mkdirSync(path.join(s.repo, '.git'))
  s.initArgv = ['init', '--state', s.state, '--repo', s.repo, '--term', 'カート', ...args]
  s.r = init ? cli(...s.initArgv) : null
  return s
}
const CART = [{ names: ['addToCart'], paths: ['src/cart.ts'] }]
// propose の 1 回分（next・claim・結果・submit・ingest）と、その後の next の出力を返す。結果は next が返した担当の結果の path に書く。
function proposeRound(s, proposals = []) {
  const nx = cli('next', '--state', s.state)
  const outs = [nx]
  if (nx.code !== 0 || nx.stop) return { nx, outs, after: nx }
  const args = JSON.parse(readFileSync(nx.args_path, 'utf8'))
  for (const w of args.wave.rows) {
    const cl = cli('claim', '--state', s.state, '--call', nx.call, '--worker', w.id)
    outs.push(cl)
    if (cl.code !== 0) continue
    const res = { terms: cl.terms.map((tm) => ({ term: tm.term, proposals })), basis_hashes: Object.fromEntries(cl.files.map((f) => [f.path, f.hash])) }
    writeFileSync(args.paths[w.id].result, JSON.stringify(res))
    outs.push(cli('submit', '--state', s.state, '--call', nx.call, '--worker', w.id))
  }
  const ig = cli('ingest', '--state', s.state, '--call', nx.call)
  outs.push(ig)
  const after = cli('next', '--state', s.state)
  outs.push(after)
  return { nx, args, ig, outs, after }
}
const resultPaths = (args) => Object.values(args.paths).map((p) => p.result)
const rootEntries = () => readdirSync(T)

// ---------------- 開く ----------------

test('U9C1 参照の無い stateDir で --repo R の locate の init: listRuns(R) が 1 で runsParent(R) が T の下、LOOM_RUNS_ROOT を通常のファイルに向けた子の同じ入力と出力が等しい', (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.equal(runsOf(s).length, 1)
  assert.ok(runsParent(s.repo).startsWith(T + path.sep), 'runsParent(R) が T の下')
  const f = path.join(s.d, 'root-file')
  writeFileSync(f, 'x\n')
  const state2 = path.join(s.d, 'state2')
  const r2 = childCli({ LOOM_RUNS_ROOT: f }, 'init', '--state', state2, '--repo', s.repo, '--term', 'カート')
  assert.deepEqual(same(r2, state2, s.state), s.r)
})

// ---------------- 手の行 ----------------

test('U9C6 単独の locate で next が propose の呼び出しを開き ingest で閉じる: subject call:<id> の start（opened）と settle（closed）が 1 件ずつあり、settle の refs に結果の path がある', (t) => {
  const s = board(t)
  const { nx, args, ig } = proposeRound(s)
  assert.equal(ig.code, 0, JSON.stringify(ig))
  const { rows } = onlyRun(s)
  const subject = `call:${nx.call}`
  const starts = rows.filter((r) => r.kind === 'start' && r.subject === subject)
  const settles = rows.filter((r) => r.kind === 'settle' && r.subject === subject)
  assert.deepEqual(starts.map((r) => r.state), ['opened'], JSON.stringify(rows))
  assert.deepEqual(settles.map((r) => r.state), ['closed'], JSON.stringify(rows))
  for (const p of resultPaths(args)) assert.ok(settles[0].refs.includes(p), `確定の行が結果のファイル ${p} を指す`)
})

test('U9C7 単独の locate で呼び出しを開いた後、ingest の前に next をもう 2 回: subject call:<id> の start は 1 件で、2 回の next の call が開いた呼び出しの id', (t) => {
  const s = board(t)
  const n1 = cli('next', '--state', s.state)
  assert.equal(n1.code, 0, JSON.stringify(n1))
  const n2 = cli('next', '--state', s.state)
  const n3 = cli('next', '--state', s.state)
  assert.deepEqual([n2.call, n3.call], [n1.call, n1.call])
  assert.equal(onlyRun(s).rows.filter((r) => r.kind === 'start' && r.subject === `call:${n1.call}`).length, 1)
})

// ---------------- 停止と終わり ----------------

test('U9C8 単独の locate を --max-agents-total 1 で流し next が budget_exhausted で止まる: kind limit の行が 1 件で、kind end の行が 0 件', (t) => {
  const s = board(t, { args: ['--max-agents-total', '1'] })
  const { after } = proposeRound(s, CART)
  assert.equal(after.reason, 'budget_exhausted', JSON.stringify(after))
  const { rows } = onlyRun(s)
  assert.equal(ofKind(rows, 'limit').length, 1, JSON.stringify(rows))
  assert.equal(ofKind(rows, 'end').length, 0)
})

test('U9C9 単独の locate を reason の無い stop: true まで流すと、rows の最後の行が kind end・state complete', (t) => {
  const s = board(t)
  const { after } = proposeRound(s)
  assert.deepEqual([after.stop, after.reason], [true, undefined], JSON.stringify(after))
  const { rows } = onlyRun(s)
  assert.deepEqual([rows.at(-1).kind, rows.at(-1).state], ['end', 'complete'])
})

test('U9C11 単独の locate の stop: true の後に同じ next をもう 1 回: 出力が 1 回目と等しく、rows の行数と listRuns(R) の長さが変わらない', (t) => {
  const s = board(t)
  const { after } = proposeRound(s)
  assert.equal(after.stop, true, JSON.stringify(after))
  const { rows } = onlyRun(s)
  assert.deepEqual(cli('next', '--state', s.state), after)
  assert.equal(onlyRun(s, '流し直しの後: ').rows.length, rows.length)
})

// ---------------- 記録の障害 ----------------

test('U9C16 単独の locate の rows.jsonl をディレクトリに置き換えて next・claim・submit・ingest: 置き換えない別の stateDir と終了状態が等しく、出力が path を置き換えると等しい', (t) => {
  const ok = board(t)
  const s = board(t)
  breakRows(onlyRun(s).run)
  const a = proposeRound(ok)
  const b = proposeRound(s)
  assert.equal(b.after.stop, true, JSON.stringify(b.after))
  assert.deepEqual(same(b.outs, s.d, ok.d), a.outs)
})

test('U9C17 LOOM_RUNS_ROOT を通常のファイルに向けた子の locate の init: 終了状態 0 で、向けない別の stateDir の init と出力の鍵の集合が等しい', (t) => {
  const ok = board(t)
  const s = board(t, { init: false })
  const f = path.join(s.d, 'root-file')
  writeFileSync(f, 'x\n')
  const r = childCli({ LOOM_RUNS_ROOT: f }, ...s.initArgv)
  assert.deepEqual([r.code, ok.r.code], [0, 0], JSON.stringify(r))
  assert.deepEqual(Object.keys(r).sort(), Object.keys(ok.r).sort())
  onlyRun(ok, '向けない側: ')
})

test('U9C18 単独の locate の init の後に listRuns(R) の run の dir を消して next: 終了状態 2・cause run_ref_broken で、listRuns(R) の長さが 0', (t) => {
  const s = board(t)
  rmSync(onlyRun(s).dir, { recursive: true, force: true })
  const r = cli('next', '--state', s.state)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_ref_broken')
  assert.equal(runsOf(s).length, 0)
})

// ---------------- 行の形・init の無い黒板 ----------------

test('U9C19 locate の run の start・settle の行は全て attempt・stage・subject に空でない文字列を持つ', (t) => {
  const s = board(t)
  const { after } = proposeRound(s)
  assert.equal(after.stop, true, JSON.stringify(after))
  assertHandRows(onlyRun(s).rows)
})

test('U9C20 init を流していない空の stateDir で locate の next: 終了状態 2・ok false で、T の直下の項目が 0 件', (t) => {
  const s = board(t, { init: false })
  mkdirSync(s.state)
  const r = cli('next', '--state', s.state)
  assert.deepEqual([r.code, r.ok], [2, false], JSON.stringify(r))
  assert.deepEqual(rootEntries(), [])
})

// ---------------- 文（静的） ----------------

test('U9C22 locate-cli.mjs に記録の核の import が無い', () => {
  const src = readFileSync(path.join(HERE, 'locate-cli.mjs'), 'utf8')
  assert.ok(!src.includes(BANNED[0]), '記録の核の import が無い')
})

test('U9C24 このテストの本文: 子プロセスの文字列の実行・記録の核の import・require の生成が無く、ledger の import が api.mjs の名前つきの設計の名前だけ', () => {
  assertOwnText()
})
