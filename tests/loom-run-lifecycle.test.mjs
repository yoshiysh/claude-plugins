// U3（loom の run の受付から終了までの記録）のうち、停止・再開・終了・終わった後の next・台帳の読み込みの失敗・行の形・repo に書かないこと。
// 正本は設計の U3 の受け入れ U3A15〜U3A19・U3A21・U3A22・U3A25・U3A28〜U3A32・U3A34 とケース U3C17・U3C19〜U3C23・U3C25・U3C26・U3C30・U3C33〜U3C38・U3C40。init と next の手の行は loom-run-record.test.mjs。
// 置き場の根は env が LOOM_RUNS_ROOT で一時ディレクトリに向け（本物のホームにも repo にも書かない）、共通の親はその下に U1 の runsParent と同じ規則で引く。
// 記録の場所・行・束縛は U1・U2 の約束の形（rows.jsonl の 1 行 1 JSON、out/run/self-loom.json と out/run/parent.json）をファイルから直に読む。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { completeHand } from './helpers/loom-run.mjs'
import { putTestDesign } from './helpers/test-design.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')

// ---------------- 道具 ----------------

// U1 の runsParent の規則: 識別の元 c は repo の .git ディレクトリか（無ければ）repo の realpath、親は <根>/<名前>-<sha256(c) の先頭 16 桁>。
function parentFor(root, repo) {
  const g = path.join(repo, '.git')
  const c = realpathSync(existsSync(g) && statSync(g).isDirectory() ? g : repo)
  const base = path.basename(c) === '.git' ? path.basename(path.dirname(c)) : path.basename(c)
  const name = base.replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
  return path.join(root, `${name}-${createHash('sha256').update(c).digest('hex').slice(0, 16)}`)
}

// .git をディレクトリで持つ一時 repo（git は呼ばない）。git: false なら .git を作らない。
function env(t, { git = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-run-lifecycle-')))
  const runsRoot = path.join(root, 'runs')
  const had = Object.hasOwn(process.env, 'LOOM_RUNS_ROOT')
  const old = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = runsRoot
  t.after(() => { if (had) process.env.LOOM_RUNS_ROOT = old; else delete process.env.LOOM_RUNS_ROOT })
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  const docs = path.join(root, 'docs')
  for (const d of [repo, state, docs]) mkdirSync(d, { recursive: true })
  if (git) { mkdirSync(path.join(repo, '.git')); writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n') }
  const request = path.join(docs, 'request.md')
  const goal = path.join(docs, 'goal.md')
  writeFileSync(request, '機能 A を実装してテストを通す。\n')
  writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  const e = {
    root, repo, state, request, goal, runsRoot, runsParent: parentFor(runsRoot, repo),
    // helpers/loom-run.mjs の completeHand が手の対象にするファイル。
    dir: root, implFile: path.join(repo, 'app.mjs'), testFile: path.join(repo, 'app.test.mjs'), designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(e.implFile, 'export const a = 1\n')
  writeFileSync(e.testFile, "import './app.mjs'\n")
  writeFileSync(e.designFile, '# Design\n')
  // 後始末で読み取り専用にした共通の親と rows.jsonl を戻す（rmSync が消せるように）。
  t.after(() => {
    try { chmodSync(e.runsParent, 0o755) } catch {}
    for (const d of runDirs(e)) { try { chmodSync(rowsFile(d), 0o644) } catch {} }
    rmSync(root, { recursive: true, force: true })
  })
  return e
}

const loom = (...argv) => loomMain(argv)
const init = (e, extra = []) => loom('init', '--state', e.state, '--playbook', 'create', '--repo', e.repo, '--request', e.request, '--goal', e.goal, ...partsArgs(e.request), '--layer-files', JSON.stringify({ spec: [e.goal] }), ...extra)
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const selfFile = (e) => path.join(e.state, 'out', 'run', 'self-loom.json')
const selfOf = (e) => { assert.ok(existsSync(selfFile(e)), 'out/run/self-loom.json が無い（loom の自分の束縛が書かれていない）'); return readJson(selfFile(e)) }
const runDirs = (e) => (existsSync(e.runsParent) && statSync(e.runsParent).isDirectory()
  ? readdirSync(e.runsParent).filter((d) => statSync(path.join(e.runsParent, d)).isDirectory()).sort().map((d) => path.join(e.runsParent, d))
  : [])
const rowsFile = (dir) => path.join(dir, 'rows.jsonl')
function rowsOf(dir) {
  assert.ok(existsSync(rowsFile(dir)), `rows.jsonl が無い: ${dir}`)
  return readFileSync(rowsFile(dir), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}
const loomRows = (e) => rowsOf(selfOf(e).run_dir)
const NULL_VERSIONS = { goal: null, basis: null, target: null, check: null }
// 子のスキルが親の rows.jsonl に足す、試行の子の終わりの行（U1 の行の形）。
function appendChildRow(runDir, { attempt, subject, state, parentAttempt }) {
  const rows = rowsOf(runDir)
  const resumes = rows.filter((r) => r.kind === 'resume')
  const row = {
    run: path.basename(runDir), seq: Math.max(...rows.map((r) => r.seq)) + 1, at: new Date().toISOString(), kind: 'child',
    attempt, stage: null, round: null, subject, occurrence: resumes.length ? resumes[resumes.length - 1].seq : 1, state,
    versions: { ...NULL_VERSIONS }, refs: [], parent: { run: path.basename(runDir), attempt: parentAttempt },
  }
  appendFileSync(rowsFile(runDir), `${JSON.stringify(row)}\n`)
  return row
}
// repo の下の全てのファイルの path と中身（U3A31）。
function snapshot(dir) {
  const out = {}
  const walk = (d) => { for (const x of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, x.name); if (x.isDirectory()) walk(f); else out[path.relative(dir, f)] = readFileSync(f, 'utf8') } }
  walk(dir)
  return out
}
const ledgerFile = (e) => path.join(e.state, 'loom', 'ledger.json')
const kinds = (rows) => rows.map((r) => r.kind)
const ofKind = (rows, k) => rows.filter((r) => r.kind === k)
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r.output)); return r.output }
const next = (e) => ok(loom('next', '--state', e.state))

// 行の並びで、i 番目の行の後に kind a、その後に kind b があるか。
function after(rows, fromSeq, ...ks) {
  let at = rows.findIndex((r) => r.seq > fromSeq)
  if (at < 0) return false
  for (const k of ks) {
    const j = rows.slice(at).findIndex((r) => r.kind === k)
    if (j < 0) return false
    at += j + 1
  }
  return true
}

// ---------------- 子の契約の fixture ----------------

function writeChild(e, owner, file, data) {
  const f = path.join(e.state, 'out', owner, file)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(data, null, 1))
}
const baseStatus = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra })
const goalContract = (version = 'gv1') => ({
  schema: 1, text: '機能 A を実装する', goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
  criteria: [], constraints: [], decisions: [], sources: { request: '/req.md', decisions: null, spec: null }, version, unmet: [],
})
const testStatus = (extra) => baseStatus({ design_from: 'test', design_version: 'dv1', units: [], ...extra })
const QUESTION = { id: 'T1', text: '再現の手順を確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }

// goal を固定して todo を展開した、段 test の手 1 を next が返す直前の黒板。
function expanded(e) {
  ok(init(e))
  assert.equal(next(e).skill, 'goal')
  writeChild(e, 'goal', 'goal.json', goalContract('gv1'))
  writeChild(e, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', e) }))
  putGoalRequest(e.state, e.request)
  putTestDesign(e.state)
  ok(loom('expand-todo', '--state', e.state, '--skip', 'prd:仕様書が無い', '--skip', 'spec:仕様書が無い'))
}
// 最後の段の最後の手（完了の照合）まで確定し、complete を返す next の手前で止める。
function toComplete(e) {
  expanded(e)
  for (let i = 0; i < 40; i++) {
    const h = next(e)
    assert.equal(h.action, 'hand', JSON.stringify(h))
    completeHand(e, h)
    if (h.stage === 'impl' && h.check === 'goal_coverage') return
  }
  assert.fail('最後の手に届かない')
}
// 手 1 を担う test が止まり、loom の next が同じ停止を返す手前の黒板。
function childStops(e, stopped, questions = []) {
  expanded(e)
  const h = next(e)
  assert.deepEqual([h.stage, h.hand, h.skill.skill], ['test', 1, 'test'])
  const start = ofKind(loomRows(e), 'start').at(-1)
  writeChild(e, 'test', 'status.json', testStatus({ stopped, questions }))
  appendChildRow(selfOf(e).run_dir, { attempt: `${start.attempt}/test`, subject: `test:${stopped.stop}:0123456789abcdef`, state: stopped.stop, parentAttempt: start.attempt })
}
const toNeedsInput = (e) => childStops(e, { stop: 'needs_input', reasons: ['確認が要る'] }, [QUESTION])

// 台帳・status.json・全ての rows.jsonl・置き場の根の下の run の数。
const statusFile = (e) => path.join(e.state, 'out', 'loom', 'status.json')
function boardSnap(e) {
  const dirs = runDirs(e)
  return { ledger: readFileSync(ledgerFile(e), 'utf8'), status: readFileSync(statusFile(e), 'utf8'), runs: dirs.length, rows: dirs.map((d) => readFileSync(rowsFile(d), 'utf8')) }
}
// ---------------- 一時停止と再開（AC8・X2-9） ----------------

const STOPS = [
  ['U3C17 (U3A15)', 'wait', { stop: 'needs_input', reasons: ['確認が要る'] }, [QUESTION]],
  ['U3C20 (U3A17)', 'block', { stop: 'blocked', cause: 'failure', reasons: ['子スキルの停止'] }, []],
]
for (const [id, kind, stopped, questions] of STOPS) {
  test(`${id}: ${stopped.stop} の停止で ${kind} の行が足され、子の停止を解いた後の next が同じ run に resume の行を 1 行と、続く start の行を足す`, (t) => {
    const e = env(t)
    childStops(e, stopped, questions)
    assert.equal(next(e).stop, stopped.stop)
    const runId = selfOf(e).run_id
    const halt = ofKind(loomRows(e), kind)
    assert.deepEqual(halt.map((r) => r.state), [stopped.stop], JSON.stringify(kinds(loomRows(e))))
    writeChild(e, 'test', 'status.json', testStatus({ stopped: null }))
    assert.equal(next(e).action, 'hand')
    const rows = loomRows(e)
    assert.equal(selfOf(e).run_id, runId, 'self-loom.json の run_id が変わらない')
    assert.equal(runDirs(e).length, 1, '共通の親の下の run の数が 1 のまま')
    assert.equal(ofKind(rows, 'resume').length, 1, JSON.stringify(kinds(rows)))
    assert.ok(after(rows, halt[0].seq, 'resume', 'start'), `${kind} の後に resume、その後に start: ${JSON.stringify(kinds(rows))}`)
  })
}

test('U3C19 (U3A16): needs_input で止まった後に答えずに next を流し直すと、rows.jsonl の行数が変わらない', (t) => {
  const e = env(t)
  toNeedsInput(e)
  assert.equal(next(e).stop, 'needs_input')
  const rows1 = loomRows(e)
  assert.equal(ofKind(rows1, 'wait').length, 1, '1 回目で wait の行がある')
  assert.equal(next(e).stop, 'needs_input')
  const rows2 = loomRows(e)
  assert.equal(rows2.length, rows1.length, '再開の行も停止の行も増えない')
  assert.equal(ofKind(rows2, 'resume').length, 0)
})

test('U3C21 (U3A17): limit で止まった後に config で上限を上げて手を返す next を流すと、limit の行の後に resume の行が 1 行あり、続く start が同じ run に入る', (t) => {
  const e = env(t)
  expanded(e)
  // goal の status の起動数は 1。
  ok(loom('config', '--state', e.state, '--max-agents-total', '1'))
  assert.equal(next(e).stop, 'limit')
  const limit = ofKind(loomRows(e), 'limit')
  assert.equal(limit.length, 1, JSON.stringify(kinds(loomRows(e))))
  ok(loom('config', '--state', e.state, '--max-agents-total', '100'))
  assert.equal(next(e).action, 'hand')
  const rows = loomRows(e)
  assert.equal(ofKind(rows, 'resume').length, 1)
  assert.ok(after(rows, limit[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows)))
  assert.equal(runDirs(e).length, 1)
})

// ---------------- 終了・終わった run への再送・continue（AC8・X2-8・X2-10） ----------------

test('U3C22 (U3A18): complete で止まると status の保存の後に end・complete の行が足され、後の next は、子の status が変わっていても同じ停止を ended: true で返して台帳・status・行・run の数を変えない', (t) => {
  const e = env(t)
  toComplete(e)
  const end = next(e)
  assert.equal(end.stop, 'complete')
  const rows = loomRows(e)
  const last = rows[rows.length - 1]
  assert.equal(last.kind, 'end')
  assert.equal(last.state, 'complete')
  assert.equal(ofKind(rows, 'end').length, 1)
  const before = boardSnap(e)
  for (const change of [() => {}, () => writeChild(e, 'test', 'status.json', testStatus({ stopped: { stop: 'needs_input', reasons: ['確認が要る'] }, questions: [QUESTION] }))]) {
    change()
    const r = next(e)
    assert.deepEqual([r.ended, r.stop, r.reasons, r.run_id, r.report], [true, 'complete', end.reasons, selfOf(e).run_id, end.report])
    assert.deepEqual(boardSnap(e), before, '台帳・status.json・rows.jsonl・置き場の根の下の run の数が変わらない')
  }
})

test('U3C23 (U3A19): complete の status の後の end の行の追記が失敗すると next は blocked・run_record_failed を返し、直して流し直すと end の行がちょうど 1 件', (t) => {
  const e = env(t)
  toComplete(e)
  const dir = selfOf(e).run_dir
  // 追記だけを落とす（読み出しは通す）ため、rows.jsonl を読み取り専用にする。
  chmodSync(rowsFile(dir), 0o444)
  const n1 = next(e)
  assert.equal(n1.stop, 'blocked')
  assert.equal(n1.cause, 'run_record_failed')
  assert.equal(readJson(path.join(e.state, 'out', 'loom', 'status.json')).stopped.stop, 'complete', 'status は保存済み')
  chmodSync(rowsFile(dir), 0o644)
  assert.equal(next(e).stop, 'complete')
  assert.equal(ofKind(rowsOf(dir), 'end').length, 1)
})

test('U3C25 (U3A21): 終わった run の後の expand-todo は、新しい run を開けなければ blocked で台帳・status・self-loom.json を変えず、直して流すと run がちょうど 1 つ増える', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const snap = () => [ledgerFile(e), statusFile(e), selfFile(e)].map((f) => readFileSync(f, 'utf8'))
  const expand = () => loom('expand-todo', '--state', e.state, '--skip', 'prd:仕様書が無い', '--skip', 'spec:仕様書が無い').output
  const before = snap()
  const runs = runDirs(e).length
  chmodSync(e.runsParent, 0o555)
  const r = expand()
  chmodSync(e.runsParent, 0o755)
  assert.equal(r.stop, 'blocked', JSON.stringify(r))
  assert.deepEqual(snap(), before, '台帳・status.json・self-loom.json が呼ぶ前と同じ')
  assert.equal(expand().ok, true)
  assert.equal(runDirs(e).length, runs + 1)
  assert.equal(next(e).action, 'hand')
  assert.equal(runDirs(e).length, runs + 1, '続く next は run を増やさない')
})

test('U3C34 (U3A29): complete で止まった後の config は台帳の config を変え、終わった run の判断の correct は終了状態 2 で終わり、どちらも行と run の数を変えない', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const rows = runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8'))
  const c = ok(loom('config', '--state', e.state, '--max-agents-total', '50'))
  assert.equal(c.ok, true)
  assert.equal(c.config?.max_agents_total, 50, `config は今の返り値のまま: ${JSON.stringify(c)}`)
  assert.equal(c.ended, undefined, 'config は今の返り値のまま')
  assert.equal(readJson(ledgerFile(e)).config?.max_agents_total, 50, '台帳の config が変わる')
  const a = loom('correct', '--state', e.state, '--id', 'nope', '--text', 'x')
  assert.equal(a.code, 2, JSON.stringify(a.output))
  assert.match(a.output.error, /終わった run/)
  assert.deepEqual(runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8')), rows, 'どの rows.jsonl も run の数も変わらない')
})

test('U3C35 (U3A30): loom の CLI に continue は無く、init の後の continue --state は今の知らないコマンドと同じ誤りで終わり、行と run の数を変えない', (t) => {
  const e = env(t)
  ok(init(e))
  const text = readFileSync(rowsFile(selfOf(e).run_dir), 'utf8')
  const r = loom('continue', '--state', e.state)
  assert.equal(r.code, 2, JSON.stringify(r.output))
  assert.equal(r.output.ok, false)
  assert.match(r.output.error, /（未知のコマンド: continue）$/)
  assert.equal(runDirs(e).length, 1)
  assert.equal(readFileSync(rowsFile(selfOf(e).run_dir), 'utf8'), text)
})

test('U3C38 (U3A32): complete で終わった後に config を流しても、次の next は同じ停止（reasons も）を ended: true で返し、台帳と status.json の stopped は complete で、行と run の数を変えない', (t) => {
  const e = env(t)
  toComplete(e)
  const end = next(e)
  assert.equal(end.stop, 'complete')
  const rows = runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8'))
  ok(loom('config', '--state', e.state, '--max-agents-total', '50'))
  const r = next(e)
  assert.deepEqual(runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8')), rows, 'どの rows.jsonl も run の数も変わらない')
  assert.deepEqual([r.ended, r.stop, r.reasons], [true, 'complete', end.reasons])
  assert.equal(readJson(ledgerFile(e)).stopped?.stop, 'complete', '台帳の stopped が complete')
  assert.equal(readJson(statusFile(e)).stopped?.stop, 'complete', 'status.json の stopped が complete')
})

test('U3C40 (U3A34): loom-cli.mjs は記録の失敗の変換・束縛の確かめ・行の種類の照合・init の片付けを写さず、--repo を runRepoOf で照らす', () => {
  const src = readFileSync(path.join(ROOT, 'plugins', 'loom', 'skills', 'loom', 'scripts', 'loom-cli.mjs'), 'utf8')
  assert.ok(!src.includes('run_ref_missing'), '文字列 run_ref_missing が無い')
  for (const k of ['end', 'wait', 'block', 'limit', 'child']) assert.doesNotMatch(src, new RegExp(`\\.kind\\s*[!=]==?\\s*'${k}'`), `行の kind を ${k} と比べる処理が無い`)
  assert.ok(!src.includes("':accept'"), "':accept' の照合が無い")
  assert.doesNotMatch(src, /\.ok\s*(===|!==)\s*(false|true)[^\n]*throw|if\s*\(\s*!\s*\w+\.ok\s*\)\s*throw/, 'record の返り値の ok を見て投げる処理が無い')
  assert.doesNotMatch(src, /try\s*\{[^}]*H\.setAttempt/, 'H.setAttempt の失敗を包む処理が無い')
  const init = src.slice(src.indexOf('function cmdInit'))
  const j = init.indexOf('\nfunction ', 1)
  assert.doesNotMatch(j < 0 ? init : init.slice(0, j), /rmSync|unlinkSync/, 'init の中で status.json を消す処理が無い')
  assert.match(src, /runRepoOf\(/, '--repo を runRepoOf で照らす')
})

// ---------------- repo に書かない（U3A31） ----------------

for (const git of [false, true]) {
  test(`U3C${git ? 37 : 36} (U3A31): .git ${git ? 'を持つ' : 'の無い'} repo で init から complete まで流しても repo の下のファイルの一覧と中身が変わらず、${git ? 'repo/.git/loom-runs' : 'repo/.loom-runs'} が無い`, (t) => {
    const e = env(t, { git })
    const before = snapshot(e.repo)
    toComplete(e)
    assert.equal(next(e).stop, 'complete')
    assert.deepEqual(snapshot(e.repo), before)
    assert.equal(existsSync(path.join(e.repo, '.loom-runs')), false)
    assert.equal(existsSync(path.join(e.repo, '.git', 'loom-runs')), false)
    assert.equal(runDirs(e).length, 1, '記録は置き場の根の下にある')
  })
}

// ---------------- 台帳の読み込みの失敗（X2-12） ----------------

test('U3C26 (U3A22): 台帳を壊した黒板の next は blocked・ledger_load を返して block の行を足し end を足さず、台帳を直した next は同じ run に resume と start を書く', (t) => {
  const e = env(t)
  ok(init(e))
  assert.equal(next(e).skill, 'goal')
  const runId = selfOf(e).run_id
  const ledger = readFileSync(ledgerFile(e), 'utf8')
  writeFileSync(ledgerFile(e), 'JSON でない\n')
  const n1 = next(e)
  assert.equal(n1.stop, 'blocked')
  assert.equal(n1.cause, 'ledger_load')
  const rows1 = loomRows(e)
  const block = ofKind(rows1, 'block')
  assert.equal(block.length, 1, JSON.stringify(kinds(rows1)))
  assert.equal(ofKind(rows1, 'end').length, 0, 'run を終えない')
  writeFileSync(ledgerFile(e), ledger)
  assert.equal(next(e).skill, 'goal')
  const rows2 = loomRows(e)
  assert.equal(selfOf(e).run_id, runId)
  assert.ok(after(rows2, block[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows2)))
})

// mode（create・update・review）で始めた、前の版の台帳の欄。
const MODE_LEDGER = {
  mode: 'update', playbook: null, targets: [], config: { max_cycles: 2, max_agents_total: 400, max_unit_rounds: 2 }, audit_config: {}, run_todos: {}, layer_files: {},
  baseline_done: false, audit_frame_sigs: {}, stale_sigs: {}, repro_done: {}, pending_rework: [],
  human: [{ id: 'baseline:FG1', reason: '現状の検査で目標・方針の層の指摘が出た', text: '目標が矛盾している' }], answers: [], notes: [],
}
const rewriteLedger = (e, change) => writeFileSync(ledgerFile(e), JSON.stringify(change(readJson(ledgerFile(e)))))

test('mode で始めた前の版の台帳の next は、blocked・ledger_load で止まって、新しい stateDir で --playbook から始めるよう案内し、手も終わりの行も足さない', (t) => {
  const e = env(t)
  ok(init(e))
  rewriteLedger(e, (L) => ({ ...L, ...MODE_LEDGER }))
  const n = next(e)
  assert.deepEqual([n.stop, n.cause], ['blocked', 'ledger_load'], JSON.stringify(n))
  assert.match(n.reasons.join('\n'), /新しい stateDir/)
  assert.match(n.reasons.join('\n'), /--playbook/)
  const rows = loomRows(e)
  assert.equal(ofKind(rows, 'end').length, 0)
  assert.deepEqual(ofKind(rows, 'start').map((r) => r.subject), ['init'])
})

test('playbook で始めた前の版の台帳は、mode だけが使っていた欄が残っていても続けられる', (t) => {
  const e = env(t)
  expanded(e)
  const { run_todos: _todos, layer_files: _layers, ...old } = MODE_LEDGER
  rewriteLedger(e, (L) => ({ ...L, ...old, mode: null, playbook: 'create', human: [] }))
  const h = next(e)
  assert.deepEqual([h.action, h.stage, h.hand], ['hand', 'test', 1], JSON.stringify(h))
})

// ---------------- 行の形（X2-11） ----------------

test('U3C30 (U3A25): init から complete まで流した rows.jsonl の start・settle の行は全て attempt・stage・subject が空でない文字列で、versions の 4 つの欄を持ち、親を持たない', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const rows = loomRows(e).filter((r) => r.kind === 'start' || r.kind === 'settle')
  assert.ok(ofKind(rows, 'start').length >= 7, 'goal を呼ぶ手と段の手の start の行')
  for (const r of rows) {
    for (const k of ['attempt', 'stage', 'subject']) assert.ok(typeof r[k] === 'string' && r[k].length > 0, `${k}: ${JSON.stringify(r)}`)
    assert.deepEqual(Object.keys(r.versions).sort(), ['basis', 'check', 'goal', 'target'])
    assert.equal(r.parent, null)
  }
})

// ---------------- SKILL.md（U3A28） ----------------

test('U3C33 (U3A28): loom の SKILL.md の手順に、開く前と後の init の失敗の残り方、置き場の根の値を写さず api.md の「run の記録」を指すこと、4 つの cause の blocked の後に直して流し直すこと、ended: true の後は expand-todo で続けることがある', () => {
  const md = readFileSync(path.join(ROOT, 'plugins', 'loom', 'skills', 'loom', 'SKILL.md'), 'utf8')
  const start = md.indexOf('\n## 手順')
  assert.ok(start >= 0, '## 手順 の節がある')
  const rest = md.slice(start + 1)
  const end = rest.indexOf('\n## ', 1)
  const steps = end < 0 ? rest : rest.slice(0, end)
  assert.match(steps, /何も残さ/, '手順に run を開く前の失敗では何も残さない旨が無い')
  assert.match(steps, /failed/, '手順に開いた後の失敗で受付と終了（failed）が残る旨が無い')
  assert.match(steps, /終了状態 2/, '手順に init が終了状態 2 で終わる旨が無い')
  assert.match(steps, /references\/api\.md#run-の記録/, '手順に ledger の references/api.md の「run の記録」へのリンクが無い')
  assert.ok(!steps.includes('LOOM_RUNS_ROOT') && !steps.includes('.claude/loom-runs'), '手順に置き場の根の値を写さない')
  for (const cause of ['run_record_failed', 'run_ref_missing', 'run_ref_broken', 'ledger_load']) assert.ok(steps.includes(cause), `手順に ${cause} が無い`)
  assert.match(steps, /流し直/, '手順に原因を直して同じ命令を流し直す旨が無い')
  assert.ok(steps.split('\n').some((l) => l.includes('ended') && l.includes('expand-todo')), '手順に ended: true が返った後は expand-todo で続ける旨が無い')
})
