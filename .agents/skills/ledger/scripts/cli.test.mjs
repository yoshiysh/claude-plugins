// 人が読む CLI（references/api.md「人が読む CLI」）: status・log の出力の形と、終了状態の表の場合。一時ディレクトリの stateDir に
// 契約ファイルと log.tsv を置き、CLI を子プロセスで流す。CLI は何も書かない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openLedger } from './api.mjs'
import { makeState, skillFile, tmpRoot, validAuditStatus, validGoal, validStatus, walkFiles } from './test-harness.mjs'

const CLI = path.join(import.meta.dirname, 'ledger-cli.mjs')

// CLI を流し、終了状態と標準出力の JSON を返す。出力が 2 字下げの 1 つの JSON であることもここで照らす。
function run(...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  let out = null
  try { out = JSON.parse(r.stdout) } catch { assert.fail(`標準出力が 1 つの JSON でない（status ${r.status}）: ${r.stdout}\n${r.stderr}`) }
  assert.equal(r.stdout.trim(), JSON.stringify(out, null, 2), '2 字下げの JSON')
  return { code: r.status, out, stderr: r.stderr }
}
function put(state, owner, file, data) {
  mkdirSync(path.join(state, 'out', owner), { recursive: true })
  writeFileSync(path.join(state, 'out', owner, file), typeof data === 'string' ? data : JSON.stringify(data))
}
// 全てのファイルの中身の写し（CLI が何も書かないことを照らす）。
const snapshot = (dir) => Object.fromEntries([...walkFiles(dir)].sort().map((p) => [p, readFileSync(path.join(dir, p), 'utf8')]))
const sortBy = (xs, k) => [...xs].sort((a, b) => `${a.kind}/${a[k]}`.localeCompare(`${b.kind}/${b[k]}`))

test('status: 契約ファイルが無ければ { ok: true, statuses: [], invalid: [] } で終了状態 0', (t) => {
  const state = makeState(tmpRoot(t))
  const { code, out } = run('status', '--state', state)
  assert.equal(code, 0)
  assert.deepEqual(out, { ok: true, statuses: [], invalid: [] })
})

test('status: 登録簿の status の種類の全てを読み、項は { kind（KIND の鍵の名前）, file, stopped, questions, pending, agents_total }。goal の契約は載せない。何も書かない', (t) => {
  const state = makeState(tmpRoot(t))
  const g = validStatus()
  const a = validAuditStatus({ stopped: null, questions: [], agents_total: 7 })
  const lm = validStatus({ mode: 'create', cycle_limit: 2, skills: [], skipped_audits: [], unverified: [], notes: [] })
  put(state, 'goal', 'status.json', g)
  put(state, 'goal', 'goal.json', validGoal())
  put(state, 'audit', 'status-design.json', a)
  put(state, 'loom', 'status.json', lm)
  const before = snapshot(state)
  const { code, out } = run('status', '--state', state)
  assert.equal(code, 0)
  assert.equal(out.ok, true)
  assert.deepEqual(out.invalid, [])
  const pick = (kind, file, s) => ({ kind, file, stopped: s.stopped, questions: s.questions, pending: s.pending, agents_total: s.agents_total })
  assert.deepEqual(sortBy(out.statuses, 'file'), sortBy([
    pick('GOAL_STATUS', 'status.json', g),
    pick('AUDIT_STATUS', 'status-design.json', a),
    pick('LOOM_STATUS', 'status.json', lm),
  ], 'file'))
  assert.deepEqual(snapshot(state), before, 'CLI は何も書かない')
})

test('status: スキーマに合わない契約ファイルがあれば終了状態 2、ok: false で invalid に { kind, file, problems } を載せ、合う契約ファイルは statuses に載せる', (t) => {
  const state = makeState(tmpRoot(t))
  put(state, 'goal', 'status.json', validStatus())
  put(state, 'design', 'status.json', validStatus({ checked_by: 'loom' }))
  put(state, 'audit', 'status-impl.json', validAuditStatus({ cycle: 0 }))
  const before = snapshot(state)
  const { code, out } = run('status', '--state', state)
  assert.equal(code, 2)
  assert.equal(out.ok, false)
  assert.deepEqual(out.statuses.map((s) => [s.kind, s.file]), [['GOAL_STATUS', 'status.json']])
  assert.deepEqual(sortBy(out.invalid, 'file').map((x) => [x.kind, x.file]), [['AUDIT_STATUS', 'status-impl.json'], ['DESIGN_STATUS', 'status.json']])
  for (const x of out.invalid) {
    assert.deepEqual(Object.keys(x).sort(), ['file', 'kind', 'problems'])
    assert.ok(Array.isArray(x.problems) && x.problems.length > 0, `${x.kind} の問題`)
  }
  assert.deepEqual(snapshot(state), before)
})

test('log: log.tsv が無ければ { ok: true, rows: [] } で終了状態 0', (t) => {
  const state = makeState(tmpRoot(t))
  const { code, out } = run('log', '--state', state)
  assert.equal(code, 0)
  assert.deepEqual(out, { ok: true, rows: [] })
})

test('log: readLog の行を { seq, at, skill, kind, decision, pointers, retracts, retracted_by } で返し、打ち消された行に retracted_by が付く。何も書かない', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const G = openLedger(skillFile(root, 'goal'), state)
  G.log({ kind: 'mode', decision: 'create を選んだ', pointers: [`path:${state}`] })
  G.log({ kind: 'answer', decision: 'Q1 に答えた', pointers: [`path:${state}`] })
  G.retract(1, '選び直した')
  const before = snapshot(state)
  const { code, out } = run('log', '--state', state)
  assert.equal(code, 0)
  assert.equal(out.ok, true)
  assert.equal(out.rows.length, 3)
  for (const r of out.rows) assert.deepEqual(Object.keys(r).sort(), ['at', 'decision', 'kind', 'pointers', 'retracted_by', 'retracts', 'seq', 'skill'])
  assert.deepEqual(out.rows.map((r) => [r.seq, r.skill, r.kind, r.decision]), [[1, 'goal', 'mode', 'create を選んだ'], [2, 'goal', 'answer', 'Q1 に答えた'], [3, 'goal', 'retract', '選び直した']])
  assert.equal(out.rows[0].retracted_by, 3)
  assert.equal(out.rows[1].retracted_by, null)
  assert.equal(out.rows[0].retracts, null)
  assert.equal(out.rows[2].retracts, 1)
  assert.deepEqual(out.rows[2].pointers, ['log:1'])
  assert.deepEqual(out.rows[0].pointers, [`path:${state}`])
  assert.deepEqual(snapshot(state), before)
})

test('log: 行の照合に落ちる log.tsv は終了状態 2 で { ok: false, error }、error に行の番号を載せる', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const G = openLedger(skillFile(root, 'goal'), state)
  G.log({ kind: 'mode', decision: 'd1', pointers: [`path:${state}`] })
  G.log({ kind: 'mode', decision: 'd2', pointers: [`path:${state}`] })
  const file = path.join(state, 'log.tsv')
  const lines = readFileSync(file, 'utf8').split('\n')
  const i = lines.findIndex((l) => l.split('\t')[0] === '2')
  const c = lines[i].split('\t')
  c[3] = 'note'
  lines[i] = c.join('\t')
  writeFileSync(file, lines.join('\n'))
  const { code, out } = run('log', '--state', state)
  assert.equal(code, 2)
  assert.equal(out.ok, false)
  assert.equal(typeof out.error, 'string')
  assert.ok(out.error.includes(String(i + 1)), out.error)
})

// 引数の誤りと stateDir が無い場合: 終了状態 2 で { ok: false, error }。
const BAD_ARGS = [
  ['コマンドが無い', (s) => ['--state', s]],
  ['知らないコマンド', (s) => ['hint', '--state', s]],
  ['--state が無い（status）', () => ['status']],
  ['--state の値が無い（log）', () => ['log', '--state']],
  ['ほかの引数がある', (s) => ['status', '--state', s, '--text', 'x']],
  ['余分な位置引数がある', (s) => ['log', 'extra', '--state', s]],
  ['stateDir が無い（status）', (s) => ['status', '--state', path.join(s, 'missing')]],
  ['stateDir が無い（log）', (s) => ['log', '--state', path.join(s, 'missing')]],
]
for (const [what, argsOf] of BAD_ARGS) {
  test(`引数の誤り（${what}）: 終了状態 2 で { ok: false, error }、何も作らない`, (t) => {
    const root = tmpRoot(t)
    const state = makeState(root)
    const before = snapshot(root)
    const { code, out } = run(...argsOf(state))
    assert.equal(code, 2)
    assert.equal(out.ok, false)
    assert.equal(typeof out.error, 'string')
    assert.deepEqual(snapshot(root), before)
  })
}

test('log: log.tsv を読めない（通常のファイルで読む権限が無く EACCES）など LedgerError でない例外は、終了状態 1 で { ok: false, error }', (t) => {
  if (process.getuid && process.getuid() === 0) { t.skip('root は権限の無いファイルも読める'); return }
  const state = makeState(tmpRoot(t))
  writeFileSync(path.join(state, 'log.tsv'), '')
  chmodSync(path.join(state, 'log.tsv'), 0o000)
  const { code, out } = run('log', '--state', state)
  assert.equal(code, 1)
  assert.equal(out.ok, false)
  assert.equal(typeof out.error, 'string')
})

// log.tsv が通常のファイルでない（ディレクトリ・symlink）は、読むときも LedgerError で拒むので終了状態 2（api.md「書き込みの経路」）。
for (const [what, make] of [
  ['ディレクトリ', (state) => mkdirSync(path.join(state, 'log.tsv'))],
  ['外のファイルへの symlink', (state, root) => { writeFileSync(path.join(root, 'outside.tsv'), ''); symlinkSync(path.join(root, 'outside.tsv'), path.join(state, 'log.tsv')) }],
]) {
  test(`log: log.tsv が${what}なら終了状態 2 で { ok: false, error }、何も書かない`, (t) => {
    const root = tmpRoot(t)
    const state = makeState(root)
    make(state, root)
    const before = snapshot(root)
    const { code, out } = run('log', '--state', state)
    assert.equal(code, 2)
    assert.equal(out.ok, false)
    assert.equal(typeof out.error, 'string')
    assert.deepEqual(snapshot(root), before)
  })
}

test('status: 読めない契約ファイル（status.json がディレクトリ）は例外にせず invalid に載せ、終了状態 2', (t) => {
  const state = makeState(tmpRoot(t))
  put(state, 'goal', 'status.json', validStatus())
  mkdirSync(path.join(state, 'out', 'design', 'status.json'), { recursive: true })
  const { code, out } = run('status', '--state', state)
  assert.equal(code, 2)
  assert.equal(out.ok, false)
  assert.deepEqual(out.statuses.map((s) => [s.kind, s.file]), [['GOAL_STATUS', 'status.json']])
  assert.deepEqual(out.invalid.map((x) => [x.kind, x.file]), [['DESIGN_STATUS', 'status.json']])
  assert.ok(out.invalid[0].problems.length > 0)
})
