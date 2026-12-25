// U4（retro の run の記録: 開始の永続化と probe の手）の受け入れ U4A1〜U4A23 とケース U4C1〜U4C35（U4C12 は tests/loom-run-record.test.mjs）。
// 置き場の根はテストの共有の補助の setup が <d>/runs に向ける（LOOM_RUNS_ROOT）。共通の親はその下に U1 の runsParent と同じ規則で引く。
// 記録の場所・行・束縛は U1・U2 の約束の形（rows.jsonl の 1 行 1 JSON、out/run/self-retro.json と out/run/parent.json）をファイルから直に読む。
// INV-1 によりこのファイルは兄弟のスキルを import しないので、loom の run は共通の親の下の受付の行と黒板の参照の fixture で置く。
// probe を retro の子として流す U4C12 は複数のスキルを跨ぐので、tests/loom-run-record.test.mjs で確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, setup } from './test-harness.mjs'

// ---------------- 道具 ----------------

const NULL_VERSIONS = { goal: null, basis: null, target: null, check: null }
const TEXT = '終了状態 2 を返すべき箇所で 1 を返す'
const event = (extra = {}) => ({ id: 'E1', gate: 'audit:impl', kind: 'finding', text: TEXT, layer: '実装', unit: 'U1', ...extra })
const judgment = () => ({
  intent_id: 'I-p-1', key: 'k', verdict: 'supported', summary: '実装の返り値の誤り', quote: TEXT, support: ['E1'], basis: ['E1'], layer: '実装', added_findings: [],
  confirm: { verdict: 'agree', quote: TEXT, reason: '妥当' },
})
const answerOf = (bundleId) => ({ schema: 1, bundle_id: bundleId, judgments: [judgment()], undecided: [], groups: null })

const runsRoot = (s) => path.join(s.d, 'runs')
// U1 の runsParent の規則: 識別の元 c は repo の .git ディレクトリか（無ければ）repo の realpath、親は <根>/<名前>-<sha256(c) の先頭 16 桁>。
function parentFor(root, repo) {
  const g = path.join(repo, '.git')
  const c = realpathSync(existsSync(g) && statSync(g).isDirectory() ? g : repo)
  const base = path.basename(c) === '.git' ? path.basename(path.dirname(c)) : path.basename(c)
  const name = base.replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
  return path.join(root, `${name}-${createHash('sha256').update(c).digest('hex').slice(0, 16)}`)
}
// .git をディレクトリで持つ一時 repo（git は呼ばない）と、その共通の親。
function gitRepo(s, name = 'gitrepo') {
  const r = path.join(s.d, name)
  mkdirSync(path.join(r, '.git'), { recursive: true })
  return { repo: r, parent: parentFor(runsRoot(s), r) }
}
const harnessParent = (s) => parentFor(runsRoot(s), s.repo)
// repo の下の全てのファイルの path と中身（U4A24）。
function snapshot(dir) {
  const out = {}
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out[path.relative(dir, f)] = readFileSync(f, 'utf8') } }
  walk(dir)
  return out
}
const dirsUnder = (parent) => (existsSync(parent) && statSync(parent).isDirectory()
  ? readdirSync(parent).filter((d) => statSync(path.join(parent, d)).isDirectory()).sort().map((d) => path.join(parent, d))
  : [])
const runFile = (s, name) => path.join(s.state, 'out', 'run', name)
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const selfOf = (s) => { assert.ok(existsSync(runFile(s, 'self-retro.json')), 'out/run/self-retro.json が無い（retro の自分の束縛が書かれていない）'); return readJson(runFile(s, 'self-retro.json')) }
const parentOf = (s) => { assert.ok(existsSync(runFile(s, 'parent.json')), 'out/run/parent.json が無い（親の参照が書かれていない）'); return readJson(runFile(s, 'parent.json')) }
const rowsFile = (dir) => path.join(dir, 'rows.jsonl')
function rowsOf(dir) {
  assert.ok(existsSync(rowsFile(dir)), `rows.jsonl が無い: ${dir}`)
  return readFileSync(rowsFile(dir), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}
const retroRows = (s) => rowsOf(selfOf(s).run_dir)
const ofKind = (rows, k) => rows.filter((r) => r.kind === k)
const kinds = (rows) => rows.map((r) => r.kind)
// U1 の未確定: start の行のうち、同じ attempt と subject の settle の行が無いもの。
const unsettledOf = (rows) => rows.filter((r) => r.kind === 'start' && !rows.some((x) => x.kind === 'settle' && x.attempt === r.attempt && x.subject === r.subject))
const ledgerFile = (s) => path.join(s.state, 'retro', 'ledger.json')
const ledgerOf = (s) => { assert.ok(existsSync(ledgerFile(s)), 'retro の台帳が無い'); return readJson(ledgerFile(s)) }
const outRetro = (s) => { const d = path.join(s.state, 'out', 'retro'); return existsSync(d) ? readdirSync(d).sort() : [] }
const okInit = (s) => { assert.equal(s.r.code, 0, JSON.stringify(s.r)); return s.r }
// 記録と台帳の失敗は H.guard が blocked の返り値に変える（U2A38）。終了状態は 0 で、次の手へ進まない。
const isBlocked = (r, cause) => {
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.stop, 'blocked', JSON.stringify(r))
  if (cause) assert.equal(r.cause, cause, JSON.stringify(r))
  assert.ok(Array.isArray(r.reasons) && r.reasons.length === 1, JSON.stringify(r))
  return r
}
const okCli = (...argv) => { const r = cli(...argv); assert.equal(r.code, 0, JSON.stringify(r)); return r }
const after = (rows, fromSeq, ...ks) => {
  let at = rows.findIndex((r) => r.seq > fromSeq)
  if (at < 0) return false
  for (const k of ks) { const j = rows.slice(at).findIndex((r) => r.kind === k); if (j < 0) return false; at += j + 1 }
  return true
}

// 共通の親の下に他の持ち主（loom）の run を置く fixture（受付の行と、ended なら終了の行）と、その束縛と親の参照。
function fakeLoomRun(s, parent, { ended = false } = {}) {
  mkdirSync(parent, { recursive: true })
  const now = new Date()
  const runId = `${now.toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')}Z-${randomBytes(4).toString('hex')}`
  const dir = path.join(parent, runId)
  mkdirSync(dir)
  const base = { run: runId, at: now.toISOString(), attempt: null, stage: null, round: null, subject: null, occurrence: 1, versions: { ...NULL_VERSIONS }, refs: [], parent: null }
  const rows = [{ ...base, seq: 1, kind: 'accept', state: 'accepted', run_kind: 'loom', playbook: null }]
  if (ended) rows.push({ ...base, seq: 2, kind: 'end', state: 'complete', last_settled: null })
  writeFileSync(rowsFile(dir), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  mkdirSync(path.join(s.state, 'out', 'run'), { recursive: true })
  writeFileSync(runFile(s, 'self-loom.json'), JSON.stringify({ schema: 1, owner: 'loom', run_id: runId, run_dir: dir, repo: null }))
  writeFileSync(runFile(s, 'parent.json'), JSON.stringify({ schema: 1, owner: 'loom', run_id: runId, attempt_id: 'retro:1:call:retro:-:-#1', run_dir: dir }))
  return { run_id: runId, dir }
}
const initArgv = (s, extra = []) => ['init', '--state', s.state, '--units', s.unitsFile, ...extra]
const noLedgerNoSelf = (s) => {
  assert.equal(existsSync(ledgerFile(s)), false, 'retro の台帳が無い')
  assert.equal(existsSync(runFile(s, 'self-retro.json')), false, 'self-retro.json が無い')
}
// 後始末で読み取り専用にした rows.jsonl を戻す。
const restoreOnExit = (t, dir) => t.after(() => { try { chmodSync(rowsFile(dir), 0o644) } catch {} })

// 1 つの関門の呼び直し: 新しい出来事を --events に渡して問いを受け、答えを置いて complete まで流す（flow.test.mjs の関門の繰り返しと同じ入力）。
function gateCycle(s, evId) {
  const ef = s.writeEvents(`${evId}.json`, [event({ id: evId })])
  const n = okCli('next', '--state', s.state, '--events', ef)
  assert.equal(n.step, 'probe')
  s.putProbeAnswer(n.answer_file, { ...answerOf(n.bundle_id), judgments: [{ ...judgment(), support: [evId], basis: [evId] }] })
  assert.equal(okCli('next', '--state', s.state).stop, 'complete')
}
// 前提の問いを出す黒板: 同じ原因の鍵・同じ関門で 2 回差し戻した関門の呼び直しの後（台帳を呼び直しで持ち越す）。
function premiseDue(t) {
  const s = setup(t)
  okInit(s)
  gateCycle(s, 'E-c1')
  gateCycle(s, 'E-c2')
  s.premiseEvents = s.writeEvents('E-c3.json', [event({ id: 'E-c3' })])
  return s
}
// 振り返りの問いを出す黒板: probe を通していない出来事が 1 件。
const retroDue = (t) => { const s = setup(t, { events: [event()] }); okInit(s); return s }

// ---------------- init（AC4） ----------------

test('U4C1 (U4A1): 参照の無い黒板で .git を持つ repo を --repo に init すると置き場の根（LOOM_RUNS_ROOT）の直下の runsParent(repo) の下に retro の記録の場所が 1 つでき、accept・init の start・settle で始まり、返り値に run_id がある', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  const r = okCli(...initArgv(s, ['--repo', g.repo]))
  assert.equal(path.dirname(g.parent), runsRoot(s))
  const dirs = dirsUnder(g.parent)
  assert.equal(dirs.length, 1, 'runsParent(repo) の下に記録の場所が 1 つ')
  const runId = path.basename(dirs[0])
  assert.equal(r.run_id, runId)
  const rows = rowsOf(dirs[0])
  assert.equal(rows[0].kind, 'accept')
  assert.equal(rows[0].run_kind, 'retro')
  assert.deepEqual(rows.slice(1, 3).map((x) => [x.kind, x.stage, x.subject]), [['start', 'retro', 'init'], ['settle', 'retro', 'init']])
  assert.equal(selfOf(s).run_id, runId)
  assert.equal(parentOf(s).run_id, runId)
  assert.equal(parentOf(s).attempt_id, null)
})

for (const ended of [false, true]) {
  test(`U4C${ended ? 3 : 2} (U4A2): loom の${ended ? '終わった' : '生きた'} run を指す parent.json がある黒板の --repo 無しの init は、同じ親の下に retro の run を開き、loom の rows.jsonl を変えず、retro の行は全て parent が null`, (t) => {
    const s = setup(t, { init: false })
    const g = gitRepo(s)
    const loom = fakeLoomRun(s, g.parent, { ended })
    const loomText = readFileSync(rowsFile(loom.dir), 'utf8')
    const r = okCli(...initArgv(s))
    const dirs = dirsUnder(g.parent)
    assert.equal(dirs.length, 2, 'loom の記録の場所と同じ親の下に retro の記録の場所ができる')
    const self = selfOf(s)
    assert.equal(r.run_id, self.run_id)
    assert.notEqual(self.run_id, loom.run_id)
    assert.equal(path.dirname(self.run_dir), path.dirname(loom.dir))
    assert.equal(parentOf(s).run_id, self.run_id, 'parent.json が retro の run を指す')
    assert.equal(readFileSync(rowsFile(loom.dir), 'utf8'), loomText, 'loom の rows.jsonl が変わらない')
    const rows = retroRows(s)
    assert.equal(rows[0].run_kind, 'retro')
    assert.ok(rows.every((x) => x.parent === null), 'retro は子にならない')
  })
}

test('U4C4 (U4A3): 参照も --repo も無い init は終了状態 2・cause run_parent_unknown で、台帳も status も束縛も残さない', (t) => {
  const s = setup(t, { init: false })
  const r = cli(...initArgv(s))
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_parent_unknown')
  noLedgerNoSelf(s)
  assert.equal(existsSync(path.join(s.state, 'out', 'retro', 'status.json')), false)
})

test('U4C5 (U4A4): LOOM_RUNS_ROOT が通常のファイルを指し記録の場所を作れない init は終了状態 2 で、台帳も束縛も残さない', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  const f = path.join(s.d, 'runs-file')
  writeFileSync(f, 'ここはディレクトリでない\n')
  // setup の後始末が元の値に戻す。
  process.env.LOOM_RUNS_ROOT = f
  const r = cli(...initArgv(s, ['--repo', g.repo]))
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_record_failed')
  noLedgerNoSelf(s)
  assert.equal(readFileSync(f, 'utf8'), 'ここはディレクトリでない\n')
})

test('U4C6 (U4A4): parent.json の run_dir が無い黒板の init は終了状態 2・cause run_ref_broken で、台帳も束縛も残さず run を増やさない', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  const loom = fakeLoomRun(s, g.parent)
  rmSync(loom.dir, { recursive: true, force: true })
  const r = cli(...initArgv(s, ['--repo', g.repo]))
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.cause, 'run_ref_broken')
  noLedgerNoSelf(s)
  assert.equal(dirsUnder(g.parent).length, 0)
})

test('U4C7 (U4A5): --units の読み込みか --repo の照合で落ちた init は終了状態 2 で記録の場所を作らず、照合を通る init は 1 つ作る', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  const badUnits = path.join(s.d, 'bad-units.json')
  writeFileSync(badUnits, 'JSON でない\n')
  assert.equal(cli('init', '--state', s.state, '--units', badUnits, '--repo', g.repo).code, 2)
  assert.equal(cli(...initArgv(s, ['--repo', path.join(s.d, 'no-such-dir')])).code, 2)
  assert.equal(dirsUnder(g.parent).length, 0, '照合に落ちた init は run を開かない')
  okCli(...initArgv(s, ['--repo', g.repo]))
  assert.equal(dirsUnder(g.parent).length, 1, '照合を通る init は記録の場所を 1 つ作る')
})

test('U4C8 (U4A6): 台帳を作った後の status の書き込みで init が落ちると終了状態 2 で、その run の rows.jsonl が accept と end（failed）を持ち、台帳・束縛・status.json が残らない', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  mkdirSync(path.join(s.state, 'out', 'retro', 'status.json'), { recursive: true })
  const r = cli(...initArgv(s, ['--repo', g.repo]))
  assert.equal(r.code, 2, JSON.stringify(r))
  const dirs = dirsUnder(g.parent)
  assert.equal(dirs.length, 1, '初期化の失敗を残す run の記録の場所が 1 つある')
  const rows = rowsOf(dirs[0])
  assert.equal(rows[0].kind, 'accept')
  assert.deepEqual(ofKind(rows, 'end').map((x) => x.state), ['failed'])
  noLedgerNoSelf(s)
  const st = path.join(s.state, 'out', 'retro', 'status.json')
  assert.ok(!existsSync(st) || !statSync(st).isFile(), 'status.json のファイルが無い')
})

// ---------------- probe の手（AC1・AC11） ----------------

// round は手の時点の台帳の周（L.cycle）。premise は 2 つの関門の complete で周が 2 回進んだ後の 3、retro は init の後の 1。
for (const [id, mode, due, round] of [['U4C9', 'premise', premiseDue, 3], ['U4C10', 'retro', retroDue, 1]]) {
  test(`${id} (U4A7): ${mode} の問いを返す next は、問いの契約より前に start・subject probe:<bundle_id>・state asked・refs に問いと答えのファイルの行を 1 行足し、parent.json の試行がその行の attempt`, (t) => {
    const s = due(t)
    const n = okCli('next', '--state', s.state, ...(s.premiseEvents ? ['--events', s.premiseEvents] : []))
    assert.equal(n.step, 'probe')
    assert.equal(n.mode, mode)
    const starts = ofKind(retroRows(s), 'start').filter((x) => x.subject === `probe:${n.bundle_id}`)
    assert.equal(starts.length, 1, JSON.stringify(retroRows(s)))
    const st = starts[0]
    assert.equal(st.stage, 'retro')
    assert.equal(st.state, 'asked')
    assert.equal(st.round, round)
    assert.equal(st.round, ledgerOf(s).cycle, 'round が台帳の cycle と同じ')
    assert.ok(st.refs.includes(`query:${n.query_file}`), JSON.stringify(st.refs))
    assert.ok(st.refs.includes(`answer:${n.answer_file}`), JSON.stringify(st.refs))
    assert.ok(readContract(s.state, KIND.RETRO_QUERY, { file: n.query_file }), '問いの契約が書かれている')
    const ref = parentOf(s)
    assert.equal(ref.run_id, selfOf(s).run_id)
    assert.equal(ref.attempt_id, st.attempt)
  })
}

test('U4C11 (U4A7): 問いを返した後に答えを置かずに next をもう 1 回流すと、同じ bundle_id の問いが返り rows.jsonl の行数が変わらない', (t) => {
  const s = retroDue(t)
  const n1 = okCli('next', '--state', s.state)
  const rows1 = retroRows(s)
  assert.equal(ofKind(rows1, 'start').filter((x) => x.subject === `probe:${n1.bundle_id}`).length, 1)
  const n2 = okCli('next', '--state', s.state)
  assert.equal(n2.bundle_id, n1.bundle_id)
  assert.equal(retroRows(s).length, rows1.length)
  assert.equal(parentOf(s).attempt_id, rows1.find((x) => x.subject === `probe:${n1.bundle_id}`).attempt)
})

test('U4C13 (U4A9): 答えのファイルを置いた後の next の自動の取り込みは、同じ subject の settle・state imported・refs に答えのファイルの行を 1 行足し、未確定にその束が無い', (t) => {
  const s = retroDue(t)
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  okCli('next', '--state', s.state)
  const rows = retroRows(s)
  const settles = ofKind(rows, 'settle').filter((x) => x.subject === `probe:${n.bundle_id}`)
  assert.equal(settles.length, 1, JSON.stringify(kinds(rows)))
  assert.equal(settles[0].state, 'imported')
  assert.equal(settles[0].stage, 'retro')
  assert.ok(settles[0].refs.includes(`answer:${n.answer_file}`), JSON.stringify(settles[0].refs))
  assert.equal(unsettledOf(rows).filter((x) => x.subject === `probe:${n.bundle_id}`).length, 0)
})

test('U4C14 (U4A9): 答えのファイルを置いて import-probe を流すと同じ settle の行が 1 行足され、返り値は今と同じ { ok, bundle_id, mode }', (t) => {
  const s = retroDue(t)
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  const imp = okCli('import-probe', '--state', s.state, '--bundle', n.bundle_id)
  assert.deepEqual({ ok: imp.ok, bundle_id: imp.bundle_id, mode: imp.mode }, { ok: true, bundle_id: n.bundle_id, mode: 'retro' })
  const settles = ofKind(retroRows(s), 'settle').filter((x) => x.subject === `probe:${n.bundle_id}`)
  assert.equal(settles.length, 1)
  assert.equal(settles[0].state, 'imported')
  assert.ok(settles[0].refs.includes(`answer:${n.answer_file}`))
  okCli('next', '--state', s.state)
  assert.equal(ofKind(retroRows(s), 'settle').filter((x) => x.subject === `probe:${n.bundle_id}`).length, 1, '後の next が同じ束の settle を足さない')
})

test('U4C15 (U4A10): bundle_id の違う答えの import-probe は今と同じ照合の誤りで終わり、settle の行を足さない', (t) => {
  const s = retroDue(t)
  const n = okCli('next', '--state', s.state)
  assert.equal(ofKind(retroRows(s), 'start').filter((x) => x.subject === `probe:${n.bundle_id}`).length, 1, '問いの手の start の行がある')
  s.putProbeAnswer(n.answer_file, answerOf('other-bundle'))
  const imp = cli('import-probe', '--state', s.state)
  assert.equal(imp.code, 2)
  assert.match(imp.error, /照合を通らない/)
  assert.equal(ofKind(retroRows(s), 'settle').filter((x) => x.subject === `probe:${n.bundle_id}`).length, 0)
})

// ---------------- 追記の失敗（AC4・X2-5） ----------------

test('U4C16 (U4A11): rows.jsonl を書けないとき問いを返す next はstop: blocked・cause run_record_failed で、問いの契約を書かず台帳を変えない', (t) => {
  const s = retroDue(t)
  const dir = selfOf(s).run_dir
  const ledger = readFileSync(ledgerFile(s), 'utf8')
  const out = outRetro(s)
  // 追記だけを落とす（読み出しは通す）ため、rows.jsonl を読み取り専用にする。
  restoreOnExit(t, dir)
  chmodSync(rowsFile(dir), 0o444)
  isBlocked(cli('next', '--state', s.state), 'run_record_failed')
  assert.deepEqual(outRetro(s), out, 'out/retro に問いの契約のファイルが足されない')
  assert.equal(readFileSync(ledgerFile(s), 'utf8'), ledger, 'retro の台帳が呼ぶ前と同じ')
})

test('U4C16 (U4A12): 上の後に rows.jsonl を戻して next を流し直すと、その束の start の行がちょうど 1 件で問いを返す', (t) => {
  const s = retroDue(t)
  const dir = selfOf(s).run_dir
  restoreOnExit(t, dir)
  chmodSync(rowsFile(dir), 0o444)
  isBlocked(cli('next', '--state', s.state), 'run_record_failed')
  chmodSync(rowsFile(dir), 0o644)
  const n = okCli('next', '--state', s.state)
  assert.equal(n.step, 'probe')
  assert.equal(ofKind(retroRows(s), 'start').filter((x) => x.subject === `probe:${n.bundle_id}`).length, 1)
})

test('U4C17・U4C18 (U4A11, U4A12): rows.jsonl を書けないときの import-probe は stop: blocked で pending_bundle を残し、戻して流し直すと settle の行がちょうど 1 件で pending_bundle が閉じる', (t) => {
  const s = retroDue(t)
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  const dir = selfOf(s).run_dir
  const pb = ledgerOf(s).pending_bundle
  assert.ok(pb, '問いの束が開いている')
  restoreOnExit(t, dir)
  chmodSync(rowsFile(dir), 0o444)
  isBlocked(cli('import-probe', '--state', s.state), 'run_record_failed')
  assert.deepEqual(ledgerOf(s).pending_bundle, pb, '台帳の pending_bundle が呼ぶ前と同じ')
  chmodSync(rowsFile(dir), 0o644)
  okCli('import-probe', '--state', s.state)
  assert.equal(ofKind(retroRows(s), 'settle').filter((x) => x.subject === `probe:${n.bundle_id}`).length, 1)
  assert.equal(ledgerOf(s).pending_bundle, null)
})

test('U4C17 (U4A11): rows.jsonl を書けないときの自動の取り込みの next も stop: blocked で pending_bundle を残す', (t) => {
  const s = retroDue(t)
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  const dir = selfOf(s).run_dir
  const pb = ledgerOf(s).pending_bundle
  restoreOnExit(t, dir)
  chmodSync(rowsFile(dir), 0o444)
  isBlocked(cli('next', '--state', s.state), 'run_record_failed')
  assert.deepEqual(ledgerOf(s).pending_bundle, pb)
})

// ---------------- 束縛（X2-6） ----------------

for (const cmd of ['next', 'import-probe']) {
  test(`U4C19 (U4A13): self-retro.json が無い黒板の ${cmd} は stop: blocked・cause run_ref_missing で、台帳と契約を変えない`, (t) => {
    const s = retroDue(t)
    const n = okCli('next', '--state', s.state)
    s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
    selfOf(s)
    rmSync(runFile(s, 'self-retro.json'))
    const ledger = readFileSync(ledgerFile(s), 'utf8')
    const out = outRetro(s)
    isBlocked(cli(cmd, '--state', s.state), 'run_ref_missing')
    assert.equal(readFileSync(ledgerFile(s), 'utf8'), ledger)
    assert.deepEqual(outRetro(s), out)
  })
}

test('U4C20 (U4A13): self-retro.json の run_dir が無い黒板の next は stop: blocked・cause run_ref_broken で、台帳と契約を変えない', (t) => {
  const s = retroDue(t)
  rmSync(selfOf(s).run_dir, { recursive: true, force: true })
  const ledger = readFileSync(ledgerFile(s), 'utf8')
  const out = outRetro(s)
  isBlocked(cli('next', '--state', s.state), 'run_ref_broken')
  assert.equal(readFileSync(ledgerFile(s), 'utf8'), ledger)
  assert.deepEqual(outRetro(s), out)
})

test('U4C32 (U4A13): init の後に self-retro.json の run_dir の rows.jsonl をディレクトリに置き換えた黒板の next は stop: blocked・cause run_record_failed で、台帳と契約を変えない', (t) => {
  const s = retroDue(t)
  const f = rowsFile(selfOf(s).run_dir)
  rmSync(f, { force: true })
  mkdirSync(f)
  const ledger = readFileSync(ledgerFile(s), 'utf8')
  const out = outRetro(s)
  isBlocked(cli('next', '--state', s.state), 'run_record_failed')
  assert.equal(readFileSync(ledgerFile(s), 'utf8'), ledger)
  assert.deepEqual(outRetro(s), out)
})

// ---------------- 終わり（X2-8・X2-10） ----------------

test('U4C21 (U4A14): 振り返るべき出来事が無い黒板の next が complete を返すと、routes.json と status の保存の後に end・complete の行が 1 件足される', (t) => {
  const s = setup(t)
  okInit(s)
  assert.equal(okCli('next', '--state', s.state).stop, 'complete')
  const rows = retroRows(s)
  assert.equal(rows[rows.length - 1].kind, 'end')
  assert.equal(rows[rows.length - 1].state, 'complete')
  assert.equal(ofKind(rows, 'end').length, 1)
  assert.ok(readContract(s.state, KIND.RETRO_ROUTES), 'routes.json が書かれている')
  assert.equal(readContract(s.state, KIND.RETRO_STATUS).stopped.stop, 'complete')
})

// ---------------- 関門ごとの呼び直し（D1。X2-1・X2-3・X2-10） ----------------

const routesFile = (s) => path.join(s.state, 'out', 'retro', 'routes.json')
const statusFile = (s) => path.join(s.state, 'out', 'retro', 'status.json')
const retroDirs = (parent) => dirsUnder(parent).filter((d) => rowsOf(d)[0].run_kind === 'retro')
// 1 つの関門を complete まで流して終わった retro の run がある黒板。
function endedAfterGate(t) {
  const s = setup(t)
  okInit(s)
  gateCycle(s, 'E-c1')
  return s
}

test('U4C25 (U4A21): complete で終わった黒板で --events 無しの next を流すと今と同じ complete を返し、行も run も束縛も変えない', (t) => {
  const s = endedAfterGate(t)
  const self = selfOf(s)
  const rowsText = readFileSync(rowsFile(self.run_dir), 'utf8')
  const runs = dirsUnder(harnessParent(s)).length
  const n = okCli('next', '--state', s.state)
  assert.equal(n.stop, 'complete')
  assert.deepEqual(n.reasons, ['振り返るべき未処理の出来事は無い'])
  assert.equal(n.routes_file, 'routes.json')
  assert.deepEqual(readJson(routesFile(s)), ledgerOf(s).last_routes, 'routes.json が台帳の last_routes と同じ')
  assert.equal(readFileSync(rowsFile(self.run_dir), 'utf8'), rowsText)
  assert.equal(dirsUnder(harnessParent(s)).length, runs)
  assert.equal(selfOf(s).run_id, self.run_id)
})

test('U4C26 (U4A22): complete で終わった黒板で同じ原因の鍵・同じ関門の新しい出来事を渡した next は、同じ親の下に新しい retro の run を開き、台帳を持ち越して今と同じ問いを返す', (t) => {
  const s = endedAfterGate(t)
  const old = selfOf(s)
  const oldText = readFileSync(rowsFile(old.run_dir), 'utf8')
  const history = ledgerOf(s).route_history
  assert.equal(Object.values(history).reduce((a, b) => a + b, 0), 1, '前の関門の差し戻しが台帳に 1 回ある')
  const runs = retroDirs(harnessParent(s)).length
  const ef = s.writeEvents('E-c2.json', [event({ id: 'E-c2' })])
  const n = okCli('next', '--state', s.state, '--events', ef)
  assert.equal(n.step, 'probe')
  assert.equal(n.mode, 'retro', '2 回目の同じ鍵は今の CLI と同じく振り返りの問い')
  assert.equal(retroDirs(harnessParent(s)).length, runs + 1, 'retro の run が 1 つ増える')
  const self = selfOf(s)
  assert.notEqual(self.run_id, old.run_id)
  assert.equal(path.dirname(self.run_dir), path.dirname(old.run_dir))
  assert.equal(parentOf(s).run_id, self.run_id)
  const rows = rowsOf(self.run_dir)
  assert.equal(rows[0].kind, 'accept')
  assert.equal(rows[0].run_kind, 'retro')
  assert.ok(rows.some((x) => x.kind === 'start' && x.subject === `probe:${n.bundle_id}`), JSON.stringify(kinds(rows)))
  assert.equal(readFileSync(rowsFile(old.run_dir), 'utf8'), oldText, '前の run の rows.jsonl が変わらない')
  assert.deepEqual(ledgerOf(s).route_history, history, '問いの手は route_history を変えない（今の CLI と同じ）')
})

test('U4C27 (U4A23): 呼び直しで新しい run が開いた後、答えを置かずに同じ next を流し直すと同じ問いが返り、run の数と新しい rows.jsonl の行数が変わらない', (t) => {
  const s = endedAfterGate(t)
  const ef = s.writeEvents('E-c2.json', [event({ id: 'E-c2' })])
  const n1 = okCli('next', '--state', s.state, '--events', ef)
  const runs = retroDirs(harnessParent(s)).length
  const len = retroRows(s).length
  const self = selfOf(s)
  const n2 = okCli('next', '--state', s.state, '--events', ef)
  assert.equal(n2.bundle_id, n1.bundle_id)
  assert.equal(retroDirs(harnessParent(s)).length, runs)
  assert.equal(selfOf(s).run_id, self.run_id)
  assert.equal(retroRows(s).length, len)
})

test('U4C28 (U4A23): 呼び直しの新しい run を開けないとき next は stop: blocked で台帳・routes.json・status.json を変えず、直して流し直すと run がちょうど 1 つ増える', (t) => {
  const s = endedAfterGate(t)
  const old = selfOf(s)
  const parent = harnessParent(s)
  const snap = () => [readFileSync(ledgerFile(s), 'utf8'), readFileSync(routesFile(s), 'utf8'), readFileSync(statusFile(s), 'utf8')]
  const before = snap()
  const runs = retroDirs(parent).length
  const ef = s.writeEvents('E-c2.json', [event({ id: 'E-c2' })])
  assert.ok(existsSync(parent), `共通の親 ${parent} が無い（記録が置き場の根の下に無い）`)
  t.after(() => { try { chmodSync(parent, 0o755) } catch {} })
  chmodSync(parent, 0o555)
  const r = cli('next', '--state', s.state, '--events', ef)
  chmodSync(parent, 0o755)
  isBlocked(r)
  assert.deepEqual(snap(), before, '台帳・routes.json・status.json が呼ぶ前と同じ')
  assert.equal(selfOf(s).run_id, old.run_id, 'self-retro.json が前の run を指したまま')
  okCli('next', '--state', s.state, '--events', ef)
  assert.equal(retroDirs(parent).length, runs + 1)
})

test('U4C29 (U4A22): loom の生きた run の黒板で retro が終わり、loom が parent.json を書き戻した後の新しい出来事の next は、loom と同じ親の下に retro の run を開き、loom の記録を変えない', (t) => {
  const s = setup(t, { init: false })
  const g = gitRepo(s)
  const loom = fakeLoomRun(s, g.parent)
  okCli(...initArgv(s))
  gateCycle(s, 'E-c1')
  const old = selfOf(s)
  writeFileSync(runFile(s, 'parent.json'), JSON.stringify({ schema: 1, owner: 'loom', run_id: loom.run_id, attempt_id: 'retro:1:call:retro:-:-#2', run_dir: loom.dir }))
  const loomText = readFileSync(rowsFile(loom.dir), 'utf8')
  const ef = s.writeEvents('E-c2.json', [event({ id: 'E-c2' })])
  assert.equal(okCli('next', '--state', s.state, '--events', ef).step, 'probe')
  const self = selfOf(s)
  assert.notEqual(self.run_id, old.run_id)
  assert.equal(path.dirname(self.run_dir), path.dirname(loom.dir), 'loom の記録の場所と同じ親の下')
  assert.ok(rowsOf(self.run_dir).every((x) => x.parent === null))
  assert.equal(readFileSync(rowsFile(loom.dir), 'utf8'), loomText, 'loom の rows.jsonl が変わらない')
})

test('U4C22 (U4A15): complete の status の後の end の行の追記が失敗すると next は stop: blocked・run_record_failed で routes.json と status が保存済み、直して流し直すと end の行がちょうど 1 件', (t) => {
  const s = setup(t)
  okInit(s)
  const dir = selfOf(s).run_dir
  restoreOnExit(t, dir)
  chmodSync(rowsFile(dir), 0o444)
  isBlocked(cli('next', '--state', s.state), 'run_record_failed')
  assert.ok(readContract(s.state, KIND.RETRO_ROUTES), 'routes.json が保存されている')
  assert.equal(readContract(s.state, KIND.RETRO_STATUS).stopped.stop, 'complete', 'status が保存されている')
  chmodSync(rowsFile(dir), 0o644)
  assert.equal(okCli('next', '--state', s.state).stop, 'complete')
  assert.equal(ofKind(rowsOf(dir), 'end').length, 1)
})

// ---------------- 台帳の読み込みの失敗（X2-12） ----------------

test('U4C23 (U4A16): 台帳を壊した黒板の next はstop: blocked・cause ledger_load を返して block の行を足して end を足さず、台帳を直した next は同じ run に resume と start を書く', (t) => {
  const s = retroDue(t)
  const runId = selfOf(s).run_id
  const ledger = readFileSync(ledgerFile(s), 'utf8')
  writeFileSync(ledgerFile(s), 'JSON でない\n')
  const r = isBlocked(cli('next', '--state', s.state), 'ledger_load')
  assert.match(r.reasons[0], /JSON として読めない/)
  const rows1 = retroRows(s)
  const block = ofKind(rows1, 'block')
  assert.equal(block.length, 1, JSON.stringify(kinds(rows1)))
  assert.equal(ofKind(rows1, 'end').length, 0, 'run を終えない')
  writeFileSync(ledgerFile(s), ledger)
  assert.equal(okCli('next', '--state', s.state).step, 'probe')
  const rows2 = retroRows(s)
  assert.equal(selfOf(s).run_id, runId)
  assert.ok(after(rows2, block[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows2)))
})

// ---------------- 通しの行の形（X2-9・X2-11） ----------------

test('U4C24 (U4A17, U4A18): init から問い・取り込み・complete まで流すと wait・limit の行が無く、返り値の stop が complete か無しで、start・settle の行は全て attempt・stage・subject を持つ', (t) => {
  const s = retroDue(t)
  const outs = []
  const n = okCli('next', '--state', s.state)
  outs.push(n)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  outs.push(okCli('next', '--state', s.state))
  assert.equal(outs[1].stop, 'complete')
  const rows = retroRows(s)
  const hands = rows.filter((x) => x.kind === 'start' || x.kind === 'settle')
  assert.ok(hands.some((x) => x.subject === `probe:${n.bundle_id}` && x.kind === 'start'))
  assert.ok(hands.some((x) => x.subject === `probe:${n.bundle_id}` && x.kind === 'settle'))
  assert.equal(ofKind(rows, 'wait').length + ofKind(rows, 'limit').length, 0)
  for (const o of outs) assert.ok(o.stop === undefined || o.stop === 'complete', JSON.stringify(o))
  for (const h of hands) for (const k of ['attempt', 'stage', 'subject']) assert.ok(typeof h[k] === 'string' && h[k].length > 0, `${k}: ${JSON.stringify(h)}`)
  assert.ok(rows.every((x) => x.parent === null))
})

// ---------------- テストの入力と SKILL.md（D1） ----------------

test('U4C30 (U4A19): setup と loom-retro-prevent は init に --repo を渡して置き場の根を一時ディレクトリに向け、HOME を一時ディレクトリにし LOOM_RUNS_ROOT を消した子 process で既存のテストが通り、<HOME>/.claude/loom-runs ができない', (t) => {
  const harness = readFileSync(path.join(import.meta.dirname, 'test-harness.mjs'), 'utf8')
  const body = harness.slice(harness.indexOf('export function setup'))
  assert.match(body, /useEnv\(t, 'LOOM_RUNS_ROOT'/, 'setup が LOOM_RUNS_ROOT を一時ディレクトリに向ける')
  assert.match(body, /'--repo', repo/, 'setup の init の argv に --repo がある')
  const preventFile = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'tests', 'loom-retro-prevent.test.mjs')
  const prevent = readFileSync(preventFile, 'utf8')
  assert.match(prevent, /LOOM_RUNS_ROOT/, 'loom-retro-prevent が LOOM_RUNS_ROOT を一時ディレクトリに向ける')
  const inits = prevent.match(/retroMain\(\['init'[^\]]*\]/g) || []
  assert.ok(inits.length >= 2 && inits.every((x) => x.includes("'--repo'")), `retro の init の argv に --repo がある: ${inits}`)
  const s = setup(t, { init: false })
  const home = path.join(s.d, 'home')
  mkdirSync(home)
  const childEnv = { ...process.env, HOME: home }
  delete childEnv.LOOM_RUNS_ROOT
  delete childEnv.NODE_TEST_CONTEXT
  const files = [path.join(import.meta.dirname, 'flow.test.mjs'), path.join(import.meta.dirname, 'core.test.mjs'), preventFile]
  const r = spawnSync(process.execPath, ['--test', ...files], { env: childEnv, encoding: 'utf8' })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  assert.equal(existsSync(path.join(home, '.claude', 'loom-runs')), false, '本物のホームに当たる HOME の下に run の置き場ができない')
})

// ---------------- repo に書かない（U4A24） ----------------

test('U4C33 (U4A24): .git を持つ repo を --repo に init から complete まで流しても、repo の下のファイルの一覧と中身が変わらず、<repo>/.git/loom-runs が無い', (t) => {
  const s = setup(t, { init: false, events: [event()] })
  const g = gitRepo(s)
  writeFileSync(path.join(g.repo, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(path.join(g.repo, 'app.mjs'), 'export const a = 1\n')
  const before = snapshot(g.repo)
  okCli(...initArgv(s, ['--repo', g.repo, '--events', path.join(s.d, 'events.json')]))
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  assert.equal(okCli('next', '--state', s.state).stop, 'complete')
  assert.deepEqual(snapshot(g.repo), before)
  assert.equal(existsSync(path.join(g.repo, '.git', 'loom-runs')), false)
  assert.equal(dirsUnder(g.parent).length, 1, '記録は置き場の根の下にある')
})

test('U4C34 (U4A24): setup の .git の無い repo で init から問い・取り込み・complete まで流しても、repo の下のファイルの一覧と中身が変わらず、<repo>/.loom-runs が無い', (t) => {
  const s = setup(t, { init: false, events: [event()] })
  writeFileSync(path.join(s.repo, 'app.mjs'), 'export const a = 1\n')
  const before = snapshot(s.repo)
  okCli(...initArgv(s, ['--repo', s.repo, '--events', path.join(s.d, 'events.json')]))
  const n = okCli('next', '--state', s.state)
  s.putProbeAnswer(n.answer_file, answerOf(n.bundle_id))
  assert.equal(okCli('next', '--state', s.state).stop, 'complete')
  assert.deepEqual(snapshot(s.repo), before)
  assert.equal(existsSync(path.join(s.repo, '.loom-runs')), false)
  assert.equal(dirsUnder(harnessParent(s)).length, 1, '記録は置き場の根の下にある')
})

// 手順の節の本文。
function stepsOf(md) {
  const start = md.indexOf('\n## 手順')
  assert.ok(start >= 0, '## 手順 の節がある')
  const rest = md.slice(start + 1)
  const end = rest.indexOf('\n## ', 1)
  return end < 0 ? rest : rest.slice(0, end)
}

test('U4C31 (U4A20): retro の SKILL.md の手順に init の --repo、開く前と後の init の失敗の残り方、置き場の根の値を写さず api.md の「run の記録」を指すこと、4 つの cause の blocked の後に直して流し直すことが書かれ、案内するのは runs-cli.mjs と --count だけで旧い経路でないこと', () => {
  const steps = stepsOf(readFileSync(path.join(import.meta.dirname, '..', 'SKILL.md'), 'utf8'))
  assert.match(steps, /CLI init --state <stateDir>[^\n]*--repo/, 'init の命令の行に --repo が無い')
  assert.match(steps, /何も残さ/, '手順に run を開く前の失敗では何も残さない旨が無い')
  assert.match(steps, /failed/, '手順に開いた後の失敗で受付と終了（failed）が残る旨が無い')
  assert.match(steps, /終了状態 2/, '手順に init が終了状態 2 で終わる旨が無い')
  assert.match(steps, /references\/api\.md#run-の記録/, '手順に ledger の references/api.md の「run の記録」へのリンクが無い')
  assert.ok(!steps.includes('LOOM_RUNS_ROOT') && !steps.includes('.claude/loom-runs'), '手順に置き場の根の値を写さない')
  for (const cause of ['run_record_failed', 'run_ref_missing', 'run_ref_broken', 'ledger_load']) assert.ok(steps.includes(cause), `手順に ${cause} が無い`)
  assert.match(steps, /流し直/, '手順に原因を直して同じ命令を流し直す旨が無い')
  const md = readFileSync(path.join(import.meta.dirname, '..', 'SKILL.md'), 'utf8')
  assert.ok(md.includes('runs-cli.mjs'), 'SKILL.md が runs-cli.mjs を案内しない')
  assert.match(steps, /--count/, '手順に --count が無い')
  for (const old of ['retro-cli.mjs', '--units', '--events', 'routes.json']) assert.ok(!md.includes(old), `SKILL.md が旧い経路の ${old} を案内する`)
})

test('U4C35 (U4A25): retro-cli.mjs は記録の失敗の変換・束縛の確かめ・init の片付け・--repo の照合を写さず、H.guard・H.ownRun・runRepoOf と H.init への status の受け渡しを呼ぶ', () => {
  const src = readFileSync(path.join(import.meta.dirname, 'retro-cli.mjs'), 'utf8')
  assert.ok(!src.includes('run_ref_missing'), '文字列 run_ref_missing が無い')
  assert.doesNotMatch(src, /\.ok\s*(===|!==)\s*(false|true)[^\n]*throw|if\s*\(\s*!\s*\w+\.ok\s*\)\s*throw/, 'record の返り値の ok を見て投げる処理が無い')
  assert.doesNotMatch(src, /try\s*\{[^}]*H\.setAttempt/, 'H.setAttempt の失敗を包む処理が無い')
  assert.doesNotMatch(src, /existsSync\([^)]*repo[^)]*\)[^\n]*statSync|statSync\([^)]*repo/, '--repo の existsSync と statSync の照合が無い')
  const init = src.slice(src.indexOf('function cmdInit'))
  const initBody = init.slice(0, init.indexOf('\nfunction ', 1) < 0 ? undefined : init.indexOf('\nfunction ', 1))
  assert.doesNotMatch(initBody, /rmSync|unlinkSync/, 'cmdInit の中で status を消す処理が無い')
  for (const call of ['H.guard(', 'H.ownRun(', 'runRepoOf(']) assert.ok(src.includes(call), `${call} の呼び出しがある`)
  assert.match(src, /H\.init\([^)]*status/, 'H.init に status を渡す')
})
