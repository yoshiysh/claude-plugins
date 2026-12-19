// issue の CLI の run の記録のテスト（設計 U9。ケース U9C*。locate の分は locate の scripts/run-record.test.mjs）。
// 観測は自分の CLI・test-harness.mjs・fake-gh.cjs と、ledger の api.mjs の名前つきの静的な import だけで行う（INV-1・INV-2）。
// 親の fixture が要るケース（U9C5・U9C10・U9C15・U9C21）は tests/loom-run-child-skills.test.mjs にある（api.mjs が親の参照を書く口を export しないため）。
// fake-gh は process.env を書き換えるので、2 つの黒板を比べるときは 1 つずつ流してから次を作る。
import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, listRuns, readContract, readRun, runsParent } from '../../ledger/scripts/api.mjs'
import { cli, setup } from './test-harness.mjs'

const OWNER = 'issue'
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

// 自分の CLI を子プロセスで流す（LOOM_RUNS_ROOT をその子だけ通常のファイルに向けるため。fake-gh の env は継ぐ）。
function childCli(env, ...argv) {
  const r = spawnSync(process.execPath, [path.join(HERE, 'issue-cli.mjs'), ...argv], { encoding: 'utf8', env: { ...process.env, ...env } })
  let out
  try { out = JSON.parse(r.stdout) } catch { out = { stdout: r.stdout, stderr: r.stderr } }
  return { code: r.status, ...out }
}
// fake-gh の黒板と、.git ディレクトリを持つ記録のための一時 repo R（d/R）。runRepo が偽なら --run-repo を渡さない。
function board(t, { init = true, runRepo = true } = {}) {
  const s = setup(t)
  s.d = s.dir
  s.repo = path.join(s.dir, 'R')
  mkdirSync(path.join(s.repo, '.git'), { recursive: true })
  s.initArgv = ['init', '--state', s.state, '--repo', 'o/r', ...(runRepo ? ['--run-repo', s.repo] : [])]
  s.r = init ? cli(...s.initArgv) : null
  return s
}
// 2 つの黒板の出力を、一時ディレクトリ・目印（init が乱数で振る）・下書きの hash を揃えてから比べる。
function sameIssue(x, from, to) {
  let j = JSON.stringify(x).split(from.d).join(to.d)
  if (from.r && to.r && from.r.marker && to.r.marker) j = j.split(from.r.marker).join(to.r.marker)
  for (const m of [...j.matchAll(/"draft_hash":"([0-9a-f]+)"/g)]) j = j.split(m[1]).join('<hash>')
  return JSON.parse(j)
}
const masked = (x, s) => sameIssue(x, s, s)
// 承認待ちで止まる next、承認の answer、Issue を作って complete で止まる next の 3 つの出力。
function approveFlow(s) {
  const a = cli('next', '--state', s.state)
  const ans = a.draft_hash ? cli('answer', '--state', s.state, '--id', 'approve', '--text', a.draft_hash) : null
  const done = cli('next', '--state', s.state)
  return [a, ans, done]
}
const statusOf = (s) => readContract(s.state, KIND.ISSUE_STATUS)
const rootEntries = () => readdirSync(T)
const keysOf = (r) => Object.keys(r).filter((k) => k !== 'code').sort()

// ---------------- 開く ----------------

test('U9C2 参照の無い stateDir で --repo o/r・--run-repo R の issue の init: listRuns(R) の長さが 1 で、出力の鍵の集合が ok・state・repo・marker', (t) => {
  const s = board(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  assert.deepEqual(keysOf(s.r), ['marker', 'ok', 'repo', 'state'])
  const { rows } = onlyRun(s)
  assert.deepEqual([rows[0].kind, rows[0].run_kind], ['accept', OWNER])
})

test('U9C3 cwd を .git を持つ一時 repo C にして --run-repo を省いた issue の init と承認待ちまでの next: T の直下が 0 件で listRuns(C) が空、--run-repo R の手順と stop と questions の id が等しい', (t) => {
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
  assert.equal(ng.stop, 'needs_input', JSON.stringify(ng))
  assert.deepEqual([nc.stop, (nc.questions || []).map((q) => q.id)], [ng.stop, ng.questions.map((q) => q.id)])
  onlyRun(g, '--run-repo を与えた側: ')
})

test('U9C4 --run-repo に通常のファイルと無い path を与えた issue の init: どちらも終了状態 2・ok false で、ISSUE_STATUS が null、T の直下が 0 件', (t) => {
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

// ---------------- 手の行と停止 ----------------

test('U9C12 --run-repo R の単独の issue が承認待ちで止まり、answer の後の next が complete: sync の start が 2 件、2 件目の直前が resume、wait が 1 件、最後が end・complete', (t) => {
  const s = board(t)
  const [a, , done] = approveFlow(s)
  assert.equal(a.stop, 'needs_input', JSON.stringify(a))
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  const { rows } = onlyRun(s)
  const at = rows.map((r, i) => (r.kind === 'start' && r.subject === 'sync' ? i : -1)).filter((i) => i >= 0)
  assert.equal(at.length, 2, JSON.stringify(rows))
  assert.equal(rows[at[1] - 1].kind, 'resume')
  assert.equal(ofKind(rows, 'wait').length, 1)
  assert.deepEqual([rows.at(-1).kind, rows.at(-1).state], ['end', 'complete'])
})

test('U9C13 --run-repo R の単独の issue で gh の create を 2 回落とし next が 2 回とも blocked: kind block の行が 2 件、2 件目の前に kind resume の行がある', (t) => {
  const s = board(t)
  const a = cli('next', '--state', s.state)
  assert.equal(cli('answer', '--state', s.state, '--id', 'approve', '--text', a.draft_hash).ok, true)
  s.gh.edit((x) => { x.faults = [{ op: 'create', effect: false }, { op: 'create', effect: false }] })
  const b1 = cli('next', '--state', s.state)
  const b2 = cli('next', '--state', s.state)
  assert.deepEqual([b1.stop, b2.stop], ['blocked', 'blocked'], JSON.stringify([b1, b2]))
  const { rows } = onlyRun(s)
  const at = rows.map((r, i) => (r.kind === 'block' ? i : -1)).filter((i) => i >= 0)
  assert.equal(at.length, 2, JSON.stringify(rows))
  assert.ok(rows.slice(at[0] + 1, at[1]).some((r) => r.kind === 'resume'), '2 件目の block の前に resume')
})

test('U9C14 --run-repo R の単独の issue で承認の後に Issue を作る next: 作った key ごとに subject create:<key> の start と settle・state created が 1 件ずつ', (t) => {
  const s = board(t)
  const [, , done] = approveFlow(s)
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  const keys = Object.keys(done.issues)
  assert.ok(keys.length >= 1, JSON.stringify(done))
  const { rows } = onlyRun(s)
  for (const k of keys) {
    const subject = `create:${k}`
    assert.equal(rows.filter((r) => r.kind === 'start' && r.subject === subject).length, 1, subject)
    assert.deepEqual(rows.filter((r) => r.kind === 'settle' && r.subject === subject).map((r) => r.state), ['created'], subject)
  }
})

// ---------------- 記録の障害 ----------------

test('U9C16 単独の issue の rows.jsonl をディレクトリに置き換えて next・answer・next: 置き換えない別の stateDir と終了状態が等しく、出力が stateDir と marker を置き換えると等しい', (t) => {
  const ok = board(t)
  const outOk = approveFlow(ok)
  const s = board(t)
  breakRows(onlyRun(s).run)
  const outS = approveFlow(s)
  assert.equal(outS[2].stop, 'complete', JSON.stringify(outS[2]))
  assert.deepEqual(outS.map((x) => x && x.code), outOk.map((x) => x && x.code))
  assert.deepEqual(sameIssue(outS, s, ok), masked(outOk, ok))
})

test('U9C17 LOOM_RUNS_ROOT を通常のファイルに向けた子の --run-repo R の issue の init と next: どちらも終了状態 0 で、向けない別の stateDir と出力の鍵の集合と stop が等しい', (t) => {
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
})

test('U9C18 --run-repo R の単独の issue の init の後に listRuns(R) の run の dir を消して next: 終了状態 2・cause run_ref_broken で、listRuns(R) の長さが 0', (t) => {
  const s = board(t)
  rmSync(onlyRun(s).dir, { recursive: true, force: true })
  const r = cli('next', '--state', s.state)
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_ref_broken')
  assert.equal(runsOf(s).length, 0)
})

// ---------------- 行の形・init の無い黒板 ----------------

test('U9C19 issue の run の start・settle の行は全て attempt・stage・subject に空でない文字列を持つ', (t) => {
  const s = board(t)
  const [, , done] = approveFlow(s)
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  assertHandRows(onlyRun(s).rows)
})

test('U9C20 init を流していない空の stateDir で issue の next: 終了状態 2・ok false で、T の直下の項目が 0 件', (t) => {
  const s = board(t, { init: false })
  const r = cli('next', '--state', s.state)
  assert.deepEqual([r.code, r.ok], [2, false], JSON.stringify(r))
  assert.deepEqual(rootEntries(), [])
})

// ---------------- 文（静的） ----------------

test('U9C22 issue-cli.mjs に記録の核の import が無く、node:fs の import に statSync が無い', () => {
  const src = readFileSync(path.join(HERE, 'issue-cli.mjs'), 'utf8')
  assert.ok(!src.includes(BANNED[0]), '記録の核の import が無い')
  const fsImport = src.split('\n').find((l) => /^import .* from 'node:fs'$/.test(l)) || ''
  assert.ok(!/\bstatSync\b/.test(fsImport), `node:fs の import: ${fsImport}`)
})

test('U9C23 issue の SKILL.md の手順 1: init の命令に [--run-repo <dir>] があり、記録の 3 つの場合の文・持ち主ごとの記録の規則へのリンク・終了状態が 0 でないときに報告して止まる文がある', () => {
  const skill = readFileSync(path.join(HERE, '..', 'SKILL.md'), 'utf8')
  const step1 = skill.slice(skill.indexOf('\n1. '), skill.indexOf('\n2. '))
  assert.ok(step1.length > 0, '手順 1 がある')
  assert.ok(/CLI init --state .*\[--run-repo <dir>\]/.test(step1), 'init の命令に [--run-repo <dir>]')
  assert.ok(step1.includes('終了状態 2'), '生きた別の run の子で記録の失敗により終了状態 2 で止まる文')
  assert.ok(step1.includes('終わった run'), '終わった run か自分の run の参照で --run-repo 無しでも記録される文')
  assert.ok(step1.includes('記録されない'), '参照も --run-repo も無ければ記録されない文')
  assert.ok(step1.includes('../ledger/references/api.md#持ち主ごとの記録の規則'), '持ち主ごとの記録の規則へのリンク')
  assert.ok(/0 でない[^\n]*止まる/.test(step1), '終了状態が 0 でないときに報告して止まる文')
})

test('U9C24 このテストの本文: 子プロセスの文字列の実行・記録の核の import・require の生成が無く、ledger の import が api.mjs の名前つきの設計の名前だけ', () => {
  assertOwnText()
})
