// 人が読む CLI（references/api.md「人が読む CLI」）: status・log の出力の形と、終了状態の表の場合。一時ディレクトリの stateDir に
// 契約ファイルと log.tsv を置き、CLI を子プロセスで流す。CLI は何も書かない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openLedger } from './api.mjs'
import { copyLedger, makeState, skillFile, tmpRoot, validAuditStatus, validGoal, validStatus, walkFiles } from './test-harness.mjs'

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

test('log: readLog の行を { seq, at, skill, stage, kind, decision, pointers, retracts, retracted_by } で返し、打ち消された行に retracted_by が付く。何も書かない', (t) => {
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
  for (const r of out.rows) assert.deepEqual(Object.keys(r).sort(), ['at', 'decision', 'kind', 'pointers', 'retracted_by', 'retracts', 'seq', 'skill', 'stage'])
  for (const r of out.rows) assert.equal(r.stage, null, '段に結ばない手がかりの行の stage は null')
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

// ---------------- body <ディレクトリ名>（loom の references/design.md「入口と playbook（#341）」のテストの F） ----------------
// 出力は JSON でなく、1 行目が `SKILL_DIR=<兄弟のディレクトリの実体の絶対 path>`、続けて frontmatter を除いた本文（[SKILL_DIR] を置き換えたもの）。
// 拒むときは終了コード 0 以外で、本文を出さない。理由の行が標準出力と標準エラーのどちらに出るかは設計が決めていないので、両方を合わせて照らす。

// 本物の plugin の skills（symlink 越しでも実体）。
const SKILLS = realpathSync(path.join(import.meta.dirname, '..', '..'))
const REPO = path.join(SKILLS, '..', '..', '..')
const BODY_LIMIT = 30000
// 13 の playbook と router のディレクトリ名（設計の値）。
const BODY_NAMES = ['goal', 'design', 'test', 'implement', 'verify', 'audit', 'retro', 'probe', 'locate', 'ledger', 'prd-spec', 'fm-run', 'issue', 'loom']

function runBody(cli, ...args) {
  const r = spawnSync(process.execPath, [cli, 'body', ...args], { encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}
const chars = (s) => [...s].length
// SKILL.md の frontmatter を除いた本文。
function afterFrontmatter(md) {
  const m = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/)
  assert.ok(m, 'frontmatter がある')
  return md.slice(m[0].length)
}
// 成功の出力を 1 行目と本文に分ける。
function splitBody(stdout) {
  const i = stdout.indexOf('\n')
  assert.ok(i > 0, `1 行目と本文がある: ${stdout.slice(0, 200)}`)
  return { first: stdout.slice(0, i), rest: stdout.slice(i + 1) }
}

test('body audit: 終了コード 0。1 行目が SKILL_DIR= と audit の実体の絶対 path、続く本文が frontmatter の後と [SKILL_DIR] の置き換えを除いて一致する', () => {
  const r = runBody(CLI, 'audit')
  assert.equal(r.code, 0, r.stderr)
  const dir = realpathSync(path.join(SKILLS, 'audit'))
  const { first, rest } = splitBody(r.stdout)
  assert.equal(first, `SKILL_DIR=${dir}`)
  const want = afterFrontmatter(readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).split('[SKILL_DIR]').join(dir)
  // frontmatter の直後の空行の扱いは設計が決めていないので、前後の空白を除いて比べる。
  assert.equal(rest.trim(), want.trim())
  assert.ok(!r.stdout.includes('[SKILL_DIR]'), '[SKILL_DIR] が残らない')
  assert.ok(!/^---$/m.test(rest.split('\n')[0] ?? ''), 'frontmatter の区切りから始まらない')
  assert.ok(!/^name: audit$/m.test(rest) && !/^description:/m.test(rest), 'frontmatter の行を含まない')
})

test('body: .agents/skills/ledger の symlink 越しの path と plugins/loom/skills/ledger の path のどちらから流しても、1 行目の path が同じ実体を指す', (t) => {
  const viaAgents = path.join(REPO, '.agents', 'skills', 'ledger', 'scripts', 'ledger-cli.mjs')
  const viaPlugin = path.join(REPO, 'plugins', 'loom', 'skills', 'ledger', 'scripts', 'ledger-cli.mjs')
  if (!existsSync(viaAgents)) { t.skip('.agents/skills/ledger の symlink が無い（リポジトリの外で流している）'); return }
  const a = runBody(viaAgents, 'audit')
  const b = runBody(viaPlugin, 'audit')
  assert.equal(a.code, 0, a.stderr)
  assert.equal(b.code, 0, b.stderr)
  const pa = splitBody(a.stdout).first.replace(/^SKILL_DIR=/, '')
  const pb = splitBody(b.stdout).first.replace(/^SKILL_DIR=/, '')
  assert.ok(path.isAbsolute(pa) && path.isAbsolute(pb))
  assert.equal(realpathSync(pa), realpathSync(pb))
  assert.equal(pa, realpathSync(path.join(SKILLS, 'audit')), '実体の path を出す')
})

for (const name of BODY_NAMES) {
  test(`body ${name}: 終了コード 0 で、出力が ${BODY_LIMIT} 字以下`, () => {
    const r = runBody(CLI, name)
    assert.equal(r.code, 0, r.stderr)
    assert.equal(splitBody(r.stdout).first, `SKILL_DIR=${realpathSync(path.join(SKILLS, name))}`)
    assert.ok(chars(r.stdout) <= BODY_LIMIT, `${name} の出力が ${chars(r.stdout)} 字`)
  })
}

// 拒む場合は、同じ fixture の木で正しい兄弟（ok）が出せることと組にする（body を知らないコマンドとして拒む CLI で通らないように）。
// 木: <root>/skills/{ledger（本物の scripts の写し）, ok, audit, nomd（SKILL.md が無い）, big（本文が上限を 1 字超える）}、<root>/x（skills の外）。
const MARK = 'BODY-MARKER'
function bodyTree(t) {
  const root = tmpRoot(t, 'ledger-body-')
  const skills = path.join(root, 'skills')
  copyLedger(path.join(skills, 'ledger'))
  const skill = (dir, body) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${path.basename(dir)}\ndescription: fixture\n---\n${body}`)
  }
  skill(path.join(skills, 'ok'), `# ok\n\n${MARK}-ok: node [SKILL_DIR]/scripts/x.mjs\n`)
  skill(path.join(skills, 'audit'), `# audit\n\n${MARK}-audit\n`)
  mkdirSync(path.join(skills, 'nomd'), { recursive: true })
  writeFileSync(path.join(skills, 'nomd', 'README.md'), `${MARK}-nomd\n`)
  skill(path.join(skills, 'big'), `${MARK}-big`.padEnd(BODY_LIMIT + 1, 'x'))
  skill(path.join(root, 'x'), `${MARK}-x\n`)
  const cli = path.join(skills, 'ledger', 'scripts', 'ledger-cli.mjs')
  // 対照: 正しい兄弟は出せる。
  const ok = runBody(cli, 'ok')
  assert.equal(ok.code, 0, `対照の body ok が出せる: ${ok.stdout}${ok.stderr}`)
  assert.equal(splitBody(ok.stdout).first, `SKILL_DIR=${path.join(skills, 'ok')}`)
  assert.ok(ok.stdout.includes(`${MARK}-ok: node ${path.join(skills, 'ok')}/scripts/x.mjs`), '対照の本文の [SKILL_DIR] が置き換わる')
  return { root, skills, cli }
}
function assertRefused(r, what) {
  assert.notEqual(r.code, 0, `${what}: 終了コード 0 以外`)
  assert.ok(!r.stdout.includes('SKILL_DIR='), `${what}: 1 行目を出さない`)
  assert.ok(!r.stdout.includes(MARK), `${what}: 本文を出さない`)
  assert.ok(`${r.stdout}${r.stderr}`.trim().length > 0, `${what}: 理由を返す`)
}

test('body foo（無いディレクトリ）: 終了コード 0 以外、理由の 1 行、本文を出さない', (t) => {
  const { cli } = bodyTree(t)
  const r = runBody(cli, 'foo')
  assertRefused(r, 'foo')
  // 理由の出口（標準出力か標準エラーか）は設計が決めていない。node の警告が標準エラーに混ざっても落ちないよう、どちらかが 1 行であることを照らす。
  const outs = [r.stdout, r.stderr].map((x) => x.trim()).filter(Boolean)
  assert.ok(outs.some((x) => !x.includes('\n')), `理由は 1 行: ${r.stdout}${r.stderr}`)
})

// `Audit` は大文字小文字を区別しない fs（macOS の既定）では skills/audit/SKILL.md に当たるので、名前の形で拒むことを照らす。
// `../x` は skills の外の x/SKILL.md に当たるので、ディレクトリの実在だけでなく名前の形で拒むことを照らす。
for (const [what, args] of [
  ['../x', ['../x']],
  ['/etc', ['/etc']],
  ['audit/..', ['audit/..']],
  ['Audit', ['Audit']],
  ['引数なし', []],
]) {
  test(`body ${what}: 終了コード 0 以外、本文を出さない`, (t) => {
    const { cli } = bodyTree(t)
    assertRefused(runBody(cli, ...args), what)
  })
}

test('body: SKILL.md の無いディレクトリは終了コード 0 以外', (t) => {
  const { cli } = bodyTree(t)
  assertRefused(runBody(cli, 'nomd'), 'nomd')
})

test(`body: frontmatter の後が ${BODY_LIMIT + 1} 字の SKILL.md は終了コード 0 以外、本文を出さない`, (t) => {
  const { skills, cli } = bodyTree(t)
  assert.equal(chars(afterFrontmatter(readFileSync(path.join(skills, 'big', 'SKILL.md'), 'utf8'))), BODY_LIMIT + 1)
  assertRefused(runBody(cli, 'big'), 'big')
})

test('body: 読めない SKILL.md（権限が無く EACCES）は終了状態 2、標準エラーに理由の 1 行だけ、標準出力は空', (t) => {
  if (process.getuid && process.getuid() === 0) { t.skip('root は権限の無いファイルも読める'); return }
  const { skills, cli } = bodyTree(t)
  const md = path.join(skills, 'audit', 'SKILL.md')
  chmodSync(md, 0o000)
  // 権限は流した直後に戻す（t.after は tmpRoot がディレクトリを消した後に流れるため）。
  let r
  try { r = runBody(cli, 'audit') } finally { chmodSync(md, 0o644) }
  assert.equal(r.code, 2, `終了状態: ${r.code}\n${r.stderr}`)
  assert.equal(r.stdout, '', '標準出力は空')
  assert.equal(r.stderr.trim().split('\n').length, 1, `標準エラーは理由の 1 行: ${r.stderr}`)
  assert.ok(r.stderr.trim().length > 0, '理由がある')
})
