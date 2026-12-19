// U3（loom の run の受付から終了までの記録）のうち、init の開始の永続化と next の手の行（開始・確定・追記の失敗・束縛）。
// 正本は設計の U3 の受け入れ U3A1〜U3A14・U3A23・U3A25 とケース U3C1〜U3C16・U3C27。retro と probe を跨ぐ U4C12（U4A8）もここに置く。停止・再開・終了・continue は loom-run-lifecycle.test.mjs。
// 置き場の根は env が LOOM_RUNS_ROOT で一時ディレクトリに向け（本物のホームにも repo にも書かない）、共通の親はその下に U1 の runsParent と同じ規則で引く。
// 記録の場所・行・束縛は U1・U2 の約束の形（rows.jsonl の 1 行 1 JSON、out/run/self-loom.json と out/run/parent.json）をファイルから直に読む。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as api from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { main as retroMain } from '../.agents/skills/retro/scripts/retro-cli.mjs'
import { main as probeMain } from '../.agents/skills/probe/scripts/probe-cli.mjs'
import { attachDesignDocs } from '../.agents/skills/verify/scripts/test-harness.mjs'

// ---------------- 道具 ----------------

// U1 の runsParent の規則: 識別の元 c は repo の .git ディレクトリか（無ければ）repo の realpath、親は <根>/<名前>-<sha256(c) の先頭 16 桁>。
function parentFor(root, repo) {
  const g = path.join(repo, '.git')
  const c = realpathSync(existsSync(g) && statSync(g).isDirectory() ? g : repo)
  const base = path.basename(c) === '.git' ? path.basename(path.dirname(c)) : path.basename(c)
  const name = base.replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
  return path.join(root, `${name}-${createHash('sha256').update(c).digest('hex').slice(0, 16)}`)
}
// 環境変数をテストの間だけ value にし、後で元に戻す（元が無ければ消す）。
function useEnv(t, name, value) {
  const had = Object.hasOwn(process.env, name)
  const old = process.env[name]
  process.env[name] = value
  t.after(() => { if (had) process.env[name] = old; else delete process.env[name] })
}

// .git をディレクトリで持つ一時 repo（git は呼ばない）。git: false なら .git を作らない。
function env(t, { git = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-run-record-')))
  const runsRoot = path.join(root, 'runs')
  useEnv(t, 'LOOM_RUNS_ROOT', runsRoot)
  t.after(() => { try { chmodRows(runsRoot, 0o644) } catch {} rmSync(root, { recursive: true, force: true }) })
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  const docs = path.join(root, 'docs')
  for (const d of [repo, state, docs]) mkdirSync(d, { recursive: true })
  if (git) mkdirSync(path.join(repo, '.git'))
  const request = path.join(docs, 'request.md')
  const goal = path.join(docs, 'goal.md')
  writeFileSync(request, '機能 A を実装してテストを通す。\n')
  writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  writeFileSync(path.join(repo, 'app.mjs'), 'export const a = 1\n')
  return { root, repo, state, request, goal, runsRoot, runsParent: parentFor(runsRoot, repo) }
}
// 後始末で読み取り専用にした rows.jsonl を戻す（rmSync が消せるように）。
function chmodRows(runsRoot, mode) {
  if (!existsSync(runsRoot) || !statSync(runsRoot).isDirectory()) return
  for (const p of readdirSync(runsRoot).map((n) => path.join(runsRoot, n))) {
    if (!statSync(p).isDirectory()) continue
    for (const d of readdirSync(p)) { const f = path.join(p, d, 'rows.jsonl'); if (existsSync(f) && statSync(f).isFile()) chmodSync(f, mode) }
  }
}

const loom = (...argv) => loomMain(argv)
const init = (e, extra = []) => loom('init', '--state', e.state, '--mode', 'create', '--repo', e.repo, '--request', e.request, '--goal', e.goal, ...extra)
const next = (e) => loom('next', '--state', e.state)
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const selfFile = (e) => path.join(e.state, 'out', 'run', 'self-loom.json')
const parentFile = (e) => path.join(e.state, 'out', 'run', 'parent.json')
const selfOf = (e) => { assert.ok(existsSync(selfFile(e)), 'out/run/self-loom.json が無い（loom の自分の束縛が書かれていない）'); return readJson(selfFile(e)) }
const parentOf = (e) => { assert.ok(existsSync(parentFile(e)), 'out/run/parent.json が無い（親の参照が書かれていない）'); return readJson(parentFile(e)) }
const runDirs = (e) => (existsSync(e.runsParent) && statSync(e.runsParent).isDirectory()
  ? readdirSync(e.runsParent).filter((d) => statSync(path.join(e.runsParent, d)).isDirectory()).sort().map((d) => path.join(e.runsParent, d))
  : [])
const rowsFile = (dir) => path.join(dir, 'rows.jsonl')
function rowsOf(dir) {
  assert.ok(existsSync(rowsFile(dir)), `rows.jsonl が無い: ${dir}`)
  return readFileSync(rowsFile(dir), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}
const loomRows = (e) => rowsOf(selfOf(e).run_dir)
const ledgerFile = (e) => path.join(e.state, 'loom', 'ledger.json')
const startsOf = (rows, prefix = 'call:') => rows.filter((r) => r.kind === 'start' && typeof r.subject === 'string' && r.subject.startsWith(prefix))
const lastStart = (e, prefix) => { const s = startsOf(loomRows(e), prefix); assert.ok(s.length, `subject が ${prefix} で始まる start の行が無い`); return s[s.length - 1] }
const settlesFor = (rows, subject) => rows.filter((r) => r.kind === 'settle' && r.subject === subject)
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const NULL_VERSIONS = { goal: null, basis: null, target: null, check: null }

// 子のスキルの fixture が親の記録に足す子の行（U1 の行の欄。seq は最大 + 1、出来事の回は最後の resume の seq か 1）。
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

// 共通の親の下に他の持ち主（retro など）の run を置く fixture（受付の行と、ended なら終了の行）。
function fakeRun(parentDir, owner, { ended = false } = {}) {
  const now = new Date()
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')
  const runId = `${stamp}Z-${randomBytes(4).toString('hex')}`
  const dir = path.join(parentDir, runId)
  mkdirSync(dir)
  const base = { run: runId, at: now.toISOString(), attempt: null, stage: null, round: null, subject: null, occurrence: 1, versions: { ...NULL_VERSIONS }, refs: [], parent: null }
  const rows = [{ ...base, seq: 1, kind: 'accept', state: 'accepted', run_kind: owner, playbook: null }]
  if (ended) rows.push({ ...base, seq: 2, kind: 'end', state: 'complete', last_settled: null })
  writeFileSync(rowsFile(dir), rows.map((r) => `${JSON.stringify(r)}\n`).join(''))
  return { run_id: runId, dir }
}
const writeRunContract = (e, file, data) => { mkdirSync(path.dirname(path.join(e.state, 'out', 'run', file)), { recursive: true }); writeFileSync(path.join(e.state, 'out', 'run', file), JSON.stringify(data, null, 1)) }

// ---------------- 子の契約の fixture（loom-router.test.mjs と同じ最小の形） ----------------

function writeChild(e, owner, file, data) {
  const f = path.join(e.state, 'out', owner, file)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(owner === 'design' && file === 'design.json' ? attachDesignDocs(path.join(e.state, 'out', 'design', 'docs'), data) : data, null, 1))
}
const baseStatus = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra })
const goalContract = (version = 'gv1') => ({
  schema: 1, text: '機能 A を実装する', goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
  criteria: [], constraints: [], decisions: [], sources: { request: '/req.md', decisions: null, spec: null }, version, unmet: [],
})
const designContract = (goalVersion = 'gv1', version = 'dv1') => ({
  schema: 1, goal_version: goalVersion, version, link_pattern: 'U\\d+', arch_file: 'docs/_architecture.md', files: [],
  units: [{ id: 'U1', kind: 'code', title: '機能 A', responsibility: '機能 A の処理', paths: ['app.mjs'], tests: ['app.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['G1'], uncertainty: 'low', uncertain_about: '', design_hash: `dh-${version}`, file: 'docs/U1.md', rounds: 0 }],
  contracts: [], copies: [], landings: [{ id: 'L1', purpose: '機能 A を入れる', depends_on: [], units: ['U1'] }], landings_version: 'lv1',
})
const finding = () => ({
  id: 'F1', ids: ['F1'], verdict: 'confirmed', claim: '欠陥あり', quote: '引用文', layer: '設計', obligation: 'G1', severity: 'HIGH', confidence: 'high', origin: 'file', provenance: null,
  paths: ['app.mjs'], groups: [], claim_kind: 'doc_mismatch', evidence_level: 2, unverified: false, restored: false, dropped: false,
})
const auditContract = (phase, { confirmed = [] } = {}) => baseStatus({
  agents_total: 2, phase, goal_version: 'gv1', units: [], context: [], coverage: { total: 1, seen: 1, disclosed: 0, unseen: 0, ratio: 1 }, skip: [],
  full_review: { read: [], unread: [], state: 'read', reason: null, cause: null }, findings: { verdict_counts: [], layer_counts: [], confirmed, unverifiable: [] },
  references: [], groups: [], intents: [], undecided: [], phases: [], saturation: [], calibration: null, metrics: { reads_new: 1, reads_carried: 0, role_agents: [] },
})
const goalDone = (e) => { writeChild(e, 'goal', 'goal.json', goalContract('gv1')); writeChild(e, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' })) }
const designDone = (e) => { writeChild(e, 'design', 'design.json', designContract('gv1', 'dv1')); writeChild(e, 'design', 'status.json', baseStatus()) }
// audit(design) が必須の欠陥を返し、next が retro を呼ぶ手を返す黒板（loom-router.test.mjs の差し戻しの流れ）。
const retroDue = (e) => { goalDone(e); designDone(e); writeChild(e, 'audit', 'status-design.json', auditContract('design', { confirmed: [finding()] })) }

const okInit = (e, extra) => { const r = init(e, extra); assert.equal(r.code, 0, JSON.stringify(r.output)); return r }
const okNext = (e) => { const r = next(e); assert.equal(r.code, 0, JSON.stringify(r.output)); return r.output }

// ---------------- init（AC4） ----------------

test('U3C1 (U3A1): .git を持つ repo で init すると置き場の根（LOOM_RUNS_ROOT）の直下の runsParent(repo) の下に記録の場所が 1 つでき、accept・init の start・settle で始まり、束縛と参照がその run を指す', (t) => {
  const e = env(t)
  okInit(e)
  assert.equal(path.dirname(e.runsParent), e.runsRoot)
  const dirs = runDirs(e)
  assert.equal(dirs.length, 1, `${e.runsParent} の下の記録の場所の数`)
  const runId = path.basename(dirs[0])
  const rows = rowsOf(dirs[0])
  assert.deepEqual(rows.slice(0, 3).map((r) => [r.kind, r.stage ?? null, r.subject ?? null]), [['accept', null, null], ['start', 'loom', 'init'], ['settle', 'loom', 'init']])
  assert.equal(rows[0].run_kind, 'loom')
  assert.ok(rows.every((r) => r.parent === null), '全ての行の parent が null（loom は子にならない）')
  assert.ok(rows.every((r) => r.run === runId))
  const self = selfOf(e)
  assert.equal(self.run_id, runId)
  assert.equal(realpathSync(self.run_dir), realpathSync(dirs[0]))
  const ref = parentOf(e)
  assert.equal(ref.run_id, runId)
  assert.equal(realpathSync(ref.run_dir), realpathSync(dirs[0]))
  assert.equal(ref.attempt_id, null)
})

test('U3C2 (U3A2): 記録の場所を作れない（LOOM_RUNS_ROOT が通常のファイル）と init は終了状態 2・ok: false で、台帳も束縛も参照も残さない', (t) => {
  const e = env(t, { git: false })
  const f = path.join(e.root, 'runs-file')
  writeFileSync(f, 'ここはディレクトリでない\n')
  // env の後始末が元の値に戻す。
  process.env.LOOM_RUNS_ROOT = f
  const r = init(e)
  assert.equal(r.code, 2, JSON.stringify(r.output))
  assert.equal(r.output.ok, false)
  assert.equal(existsSync(ledgerFile(e)), false, 'loom の台帳が無い')
  assert.equal(existsSync(selfFile(e)), false)
  assert.equal(existsSync(parentFile(e)), false)
})

test('U3C3 (U3A3): 引数の照合に落ちた init（--goal が無いファイル）は終了状態 2 で記録の場所を作らず、照合を通る init は 1 つ作る', (t) => {
  const e = env(t)
  const bad = loom('init', '--state', e.state, '--mode', 'create', '--repo', e.repo, '--request', e.request, '--goal', path.join(e.root, 'docs', 'missing.md'))
  assert.equal(bad.code, 2)
  assert.equal(runDirs(e).length, 0, '照合に落ちた init は run を開かない')
  assert.equal(existsSync(selfFile(e)), false)
  okInit(e)
  assert.equal(runDirs(e).length, 1, '照合を通る init は記録の場所を 1 つ作る')
})

test('U3C4 (U3A4): 台帳を作った後の status の書き込みで init が落ちると終了状態 2 で、その run の rows.jsonl が accept と end（failed）を持ち、台帳・束縛・status.json が残らない', (t) => {
  const e = env(t)
  mkdirSync(path.join(e.state, 'out', 'loom', 'status.json'), { recursive: true })
  const r = init(e)
  assert.equal(r.code, 2, JSON.stringify(r.output))
  const dirs = runDirs(e)
  assert.equal(dirs.length, 1, '初期化の失敗を残す run の記録の場所が 1 つある')
  const rows = rowsOf(dirs[0])
  assert.equal(rows[0].kind, 'accept')
  const end = rows.filter((x) => x.kind === 'end')
  assert.equal(end.length, 1)
  assert.equal(end[0].state, 'failed')
  assert.equal(existsSync(ledgerFile(e)), false, 'loom の台帳が消えている')
  assert.equal(existsSync(selfFile(e)), false, 'self-loom.json が消えている')
  const st = path.join(e.state, 'out', 'loom', 'status.json')
  assert.ok(!existsSync(st) || !statSync(st).isFile(), 'status.json のファイルが無い')
})

test('U3C27 (U3A23): 同じ repo で別の stateDir に 2 つの init を流すと記録の場所が 2 つでき、それぞれの行の run がその場所の名前', (t) => {
  const e1 = env(t)
  const e2 = { ...e1, state: path.join(e1.root, 'state2') }
  mkdirSync(e2.state)
  okInit(e1)
  okInit(e2)
  okNext(e1)
  okNext(e2)
  const dirs = runDirs(e1)
  assert.equal(dirs.length, 2)
  for (const e of [e1, e2]) {
    const self = selfOf(e)
    const rows = rowsOf(self.run_dir)
    assert.ok(rows.length >= 4, 'init の 3 行と next の start の行')
    assert.ok(rows.every((r) => r.run === path.basename(self.run_dir)), '自分の記録の場所にだけ書く')
  }
  assert.notEqual(selfOf(e1).run_id, selfOf(e2).run_id)
})

// ---------------- next の手の行（AC1・AC3） ----------------

test('U3C5 (U3A5, U3A25): goal を呼ぶ手で start の行（stage goal・round 1・subject call:goal:-:-#1・versions の basis・target・check が null・refs skill:goal）が足され、parent.json の試行がその行の attempt', (t) => {
  const e = env(t)
  okInit(e)
  const n = okNext(e)
  assert.equal(n.action, 'call')
  assert.equal(n.skill, 'goal')
  const s = lastStart(e, 'call:goal:')
  assert.equal(s.stage, 'goal')
  assert.equal(s.round, 1)
  assert.equal(s.subject, 'call:goal:-:-#1')
  assert.equal(s.state, 'started')
  assert.deepEqual(s.versions, NULL_VERSIONS, 'goal の契約がまだ無いので goal の版も null')
  assert.ok(s.refs.includes('skill:goal'), JSON.stringify(s.refs))
  assert.equal(typeof s.attempt, 'string')
  assert.ok(s.attempt.length > 0)
  const ref = parentOf(e)
  assert.equal(ref.run_id, selfOf(e).run_id)
  assert.equal(ref.attempt_id, s.attempt)
})

test('U3C5 (U3A5): goal が確定した後に design を呼ぶ手の start の行は versions.goal に goal の契約の版を持つ', (t) => {
  const e = env(t)
  okInit(e)
  okNext(e)
  goalDone(e)
  assert.equal(okNext(e).skill, 'design')
  const s = lastStart(e, 'call:design:')
  assert.equal(s.stage, 'design')
  assert.deepEqual(s.versions, { goal: 'gv1', basis: null, target: null, check: null })
  assert.equal(parentOf(e).attempt_id, s.attempt)
})

test('U3C6 (U3A6): 子が終わらないまま next を流し直すと同じ subject を使い start の行が増えず、readRun の unsettled にその手がある', (t) => {
  const e = env(t)
  okInit(e)
  okNext(e)
  const before = startsOf(loomRows(e)).length
  assert.equal(before, 1)
  assert.equal(okNext(e).skill, 'goal')
  assert.equal(startsOf(loomRows(e)).length, before, 'start の行が増えない')
  assert.equal(typeof api.readRun, 'function', 'ledger の api.mjs が readRun を export していない')
  const run = api.readRun(selfOf(e).run_dir)
  assert.ok(run.unsettled.some((u) => u.subject === 'call:goal:-:-#1'), JSON.stringify(run.unsettled))
})

test('U3C7 (U3A7): 子が親の rows.jsonl に試行の子の終わりの行を足した後の next は、その手に state complete・versions が start と同じ settle の行を 1 行足す', (t) => {
  const e = env(t)
  okInit(e)
  okNext(e)
  const s = lastStart(e, 'call:goal:')
  const self = selfOf(e)
  const child = appendChildRow(self.run_dir, { attempt: `${s.attempt}/goal`, subject: 'goal:complete:0123456789abcdef', state: 'complete', parentAttempt: s.attempt })
  goalDone(e)
  okNext(e)
  const st = settlesFor(loomRows(e), 'call:goal:-:-#1')
  assert.equal(st.length, 1, 'その手の settle の行が 1 行')
  assert.equal(st[0].state, 'complete')
  assert.equal(st[0].attempt, s.attempt)
  assert.deepEqual(st[0].versions, s.versions)
  assert.ok(st[0].refs.includes(`child:${child.seq}`), JSON.stringify(st[0].refs))
  okNext(e)
  assert.equal(settlesFor(loomRows(e), 'call:goal:-:-#1').length, 1, '流し直しで settle の行が増えない')
})

test('U3C8 (U3A8): 子の行が無いまま黒板の他の契約だけが変わった後の next は、その手を確定させず unsettled に残す', (t) => {
  const e = env(t)
  okInit(e)
  okNext(e)
  assert.equal(startsOf(loomRows(e), 'call:goal:').length, 1, 'goal を呼ぶ手の start の行がある')
  designDone(e)
  okNext(e)
  assert.equal(settlesFor(loomRows(e), 'call:goal:-:-#1').length, 0, '黒板全体の変化を確定の根拠にしない')
  assert.equal(typeof api.readRun, 'function', 'ledger の api.mjs が readRun を export していない')
  assert.ok(api.readRun(selfOf(e).run_dir).unsettled.some((u) => u.subject === 'call:goal:-:-#1'))
})

test('U3C9 (U3A9): retro を呼ぶ手の start の後に開いて終わった retro の run があると、その手に refs run:<retro の run_id> の settle の行が 1 行足される', (t) => {
  const e = env(t)
  okInit(e)
  retroDue(e)
  assert.equal(okNext(e).skill, 'retro')
  const s = lastStart(e, 'call:retro:')
  sleep(5)
  const retro = fakeRun(path.dirname(selfOf(e).run_dir), 'retro', { ended: true })
  writeRunContract(e, 'self-retro.json', { schema: 1, owner: 'retro', run_id: retro.run_id, run_dir: retro.dir, repo: null })
  okNext(e)
  const st = settlesFor(loomRows(e), s.subject)
  assert.equal(st.length, 1, JSON.stringify(loomRows(e)))
  assert.ok(st[0].refs.includes(`run:${retro.run_id}`), JSON.stringify(st[0].refs))
})

test('U3C10 (U3A9): retro を呼ぶ手の start より前に開いて終わった retro の run だけがあると、その手を確定させない', (t) => {
  const e = env(t)
  okInit(e)
  const retro = fakeRun(path.dirname(selfOf(e).run_dir), 'retro', { ended: true })
  writeRunContract(e, 'self-retro.json', { schema: 1, owner: 'retro', run_id: retro.run_id, run_dir: retro.dir, repo: null })
  sleep(5)
  retroDue(e)
  assert.equal(okNext(e).skill, 'retro')
  const s = lastStart(e, 'call:retro:')
  okNext(e)
  assert.equal(settlesFor(loomRows(e), s.subject).length, 0, '手の開始より前の retro の run は根拠にしない')
})

test('U3C11 (U3A10): goal の手が settle 済みで、同じ周に goal を呼ぶ手がもう一度返ると、新しい start の subject が call:goal:-:-#2', (t) => {
  const e = env(t)
  okInit(e)
  okNext(e)
  const s1 = lastStart(e, 'call:goal:')
  appendChildRow(selfOf(e).run_dir, { attempt: `${s1.attempt}/goal`, subject: 'goal:complete:0123456789abcdef', state: 'complete', parentAttempt: s1.attempt })
  goalDone(e)
  assert.equal(okNext(e).skill, 'design')
  assert.equal(settlesFor(loomRows(e), 'call:goal:-:-#1').length, 1)
  designDone(e)
  writeChild(e, 'goal', 'status.json', baseStatus())
  const n = okNext(e)
  assert.equal(n.skill, 'goal', '未照合の goal を同じ周にもう一度呼ぶ')
  assert.equal(n.cycle, 1)
  const s2 = lastStart(e, 'call:goal:')
  assert.equal(s2.subject, 'call:goal:-:-#2')
  assert.equal(s2.round, 1)
  assert.notEqual(s2.attempt, s1.attempt)
})

// ---------------- 追記の失敗と束縛（AC4・X2-5・X2-6） ----------------

test('U3C12 (U3A11): rows.jsonl を書けないとき手を返す next は stop: blocked・cause run_record_failed を返し、台帳と parent.json を変えない', (t) => {
  const e = env(t)
  okInit(e)
  const self = selfOf(e)
  const ledger = readFileSync(ledgerFile(e), 'utf8')
  const ref = readFileSync(parentFile(e), 'utf8')
  const rowsBefore = readFileSync(rowsFile(self.run_dir), 'utf8')
  // 追記だけを落とす（読み出しは通す）ため、rows.jsonl を読み取り専用にする。
  chmodSync(rowsFile(self.run_dir), 0o444)
  const n = okNext(e)
  assert.equal(n.ok, true)
  assert.equal(n.stop, 'blocked')
  assert.equal(n.cause, 'run_record_failed')
  assert.equal(readFileSync(ledgerFile(e), 'utf8'), ledger, 'loom の台帳が呼ぶ前と同じ')
  assert.equal(readFileSync(parentFile(e), 'utf8'), ref, 'parent.json が呼ぶ前と同じ')
  assert.equal(readFileSync(rowsFile(self.run_dir), 'utf8'), rowsBefore)
})

test('U3C13 (U3A12): 追記の失敗の後に記録の場所を直して next を流すと、同じ run の続きの seq で start の行が足される', (t) => {
  const e = env(t)
  okInit(e)
  const self = selfOf(e)
  chmodSync(rowsFile(self.run_dir), 0o444)
  assert.equal(okNext(e).cause, 'run_record_failed')
  chmodSync(rowsFile(self.run_dir), 0o644)
  const maxBefore = Math.max(...rowsOf(self.run_dir).map((r) => r.seq))
  assert.equal(okNext(e).skill, 'goal')
  assert.equal(selfOf(e).run_id, self.run_id, 'run_id が前と同じ')
  const s = lastStart(e, 'call:goal:')
  assert.equal(s.seq, maxBefore + 1)
  assert.equal(runDirs(e).length, 1)
})

for (const [cmd, argv] of [
  ['next', []],
  ['answer', ['--id', 'cycles#1', '--text', '続ける']],
  ['config', ['--max-cycles', '5']],
]) {
  test(`U3C14 (U3A13): self-loom.json が無い黒板の ${cmd} は stop: blocked・cause run_ref_missing を返し、run を増やさず台帳を変えない`, (t) => {
    const e = env(t)
    okInit(e)
    selfOf(e)
    rmSync(selfFile(e))
    const ledger = readFileSync(ledgerFile(e), 'utf8')
    const r = loom(cmd, '--state', e.state, ...argv)
    assert.equal(r.code, 0, JSON.stringify(r.output))
    assert.equal(r.output.stop, 'blocked')
    assert.equal(r.output.cause, 'run_ref_missing')
    assert.equal(runDirs(e).length, 1, '共通の親の下の run の数が変わらない')
    assert.equal(readFileSync(ledgerFile(e), 'utf8'), ledger, '台帳が変わらない')
  })
}

test('U3C15 (U3A13): self-loom.json の run_dir が無い黒板の next は stop: blocked・cause run_ref_broken を返し、新しい run を作らない', (t) => {
  const e = env(t)
  okInit(e)
  rmSync(selfOf(e).run_dir, { recursive: true, force: true })
  const ledger = readFileSync(ledgerFile(e), 'utf8')
  const n = okNext(e)
  assert.equal(n.stop, 'blocked')
  assert.equal(n.cause, 'run_ref_broken')
  assert.equal(runDirs(e).length, 0, '共通の親の下に新しい run ができない')
  assert.equal(readFileSync(ledgerFile(e), 'utf8'), ledger)
})

test('U3C16 (U3A14): retro が parent.json を自分の run に書き換えた後も、loom の next は自分の run に start の行を書き、parent.json を loom の run に戻す', (t) => {
  const e = env(t)
  okInit(e)
  const self = selfOf(e)
  const retro = fakeRun(path.dirname(self.run_dir), 'retro')
  writeRunContract(e, 'self-retro.json', { schema: 1, owner: 'retro', run_id: retro.run_id, run_dir: retro.dir, repo: null })
  writeRunContract(e, 'parent.json', { schema: 1, owner: 'retro', run_id: retro.run_id, attempt_id: null, run_dir: retro.dir })
  assert.equal(okNext(e).action, 'call')
  const s = lastStart(e, 'call:')
  assert.equal(s.run, self.run_id, 'start の行が loom の rows.jsonl に入る')
  assert.equal(rowsOf(retro.dir).filter((r) => r.kind === 'start').length, 0, 'retro の記録に loom の手を書かない')
  const ref = parentOf(e)
  assert.equal(ref.run_id, self.run_id)
  assert.equal(ref.attempt_id, s.attempt)
})

// ---------------- retro から呼ばれた probe（U4。複数のスキルを跨ぐ） ----------------

test('U4C12 (U4A8): loom の run がある黒板で retro が問いを返した後に probe の init を流すと、retro の rows.jsonl に問いの手の試行の子の受付の行が載り、loom の rows.jsonl には載らない', (t) => {
  const e = env(t)
  okInit(e)
  const events = path.join(e.root, 'events.json')
  writeFileSync(events, JSON.stringify([{ id: 'E1', gate: 'audit:impl', kind: 'finding', text: '終了状態 2 を返すべき箇所で 1 を返す', layer: '実装', unit: 'U1' }]))
  const ri = retroMain(['init', '--state', e.state, '--events', events])
  assert.equal(ri.code, 0, JSON.stringify(ri.output))
  const q = retroMain(['next', '--state', e.state])
  assert.equal(q.code, 0, JSON.stringify(q.output))
  assert.equal(q.output.step, 'probe')
  const retroSelfFile = path.join(e.state, 'out', 'run', 'self-retro.json')
  assert.ok(existsSync(retroSelfFile), 'out/run/self-retro.json が無い（retro の自分の束縛が書かれていない）')
  const retroDir = readJson(retroSelfFile).run_dir
  const ask = rowsOf(retroDir).find((r) => r.kind === 'start' && r.subject === `probe:${q.output.bundle_id}`)
  assert.ok(ask, 'retro の問いの手の start の行がある')
  const loomText = readFileSync(rowsFile(selfOf(e).run_dir), 'utf8')
  const pi = probeMain(['init', '--state', e.state, '--bundle', q.output.bundle_id])
  assert.equal(pi.code, 0, JSON.stringify(pi.output))
  const child = rowsOf(retroDir).filter((r) => r.kind === 'child' && r.subject === 'probe:accept')
  assert.equal(child.length, 1, JSON.stringify(rowsOf(retroDir).map((r) => r.kind)))
  assert.ok(child[0].attempt.startsWith(`${ask.attempt}/probe`), child[0].attempt)
  assert.equal(readFileSync(rowsFile(selfOf(e).run_dir), 'utf8'), loomText, 'loom の rows.jsonl に probe の行が載らない')
})
