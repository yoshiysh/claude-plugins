// U3（loom の run の受付から終了までの記録）のうち、停止・再開・終了・終わった後の判断し直し・台帳の読み込みの失敗・止めない出来事の行・repo に書かないこと。
// 正本は設計の U3 の受け入れ U3A15〜U3A22・U3A24・U3A25・U3A28〜U3A34 とケース U3C17〜U3C26・U3C28〜U3C30・U3C33〜U3C40。init と next の手の行は loom-run-record.test.mjs。
// 置き場の根は env が LOOM_RUNS_ROOT で一時ディレクトリに向け（本物のホームにも repo にも書かない）、共通の親はその下に U1 の runsParent と同じ規則で引く。
// 記録の場所・行・束縛は U1・U2 の約束の形（rows.jsonl の 1 行 1 JSON、out/run/self-loom.json と out/run/parent.json）をファイルから直に読む。
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { attachDesignDocs } from '../.agents/skills/verify/scripts/test-harness.mjs'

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
  writeFileSync(path.join(repo, 'app.mjs'), 'export const a = 1\n')
  const e = { root, repo, state, request, goal, runsRoot, runsParent: parentFor(runsRoot, repo) }
  // 後始末で読み取り専用にした共通の親と rows.jsonl を戻す（rmSync が消せるように）。
  t.after(() => {
    try { chmodSync(e.runsParent, 0o755) } catch {}
    for (const d of runDirs(e)) { try { chmodSync(rowsFile(d), 0o644) } catch {} }
    rmSync(root, { recursive: true, force: true })
  })
  return e
}

const loom = (...argv) => loomMain(argv)
const init = (e, extra = []) => loom('init', '--state', e.state, '--mode', 'create', '--repo', e.repo, '--request', e.request, '--goal', e.goal, ...extra)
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
const callStarts = (rows) => rows.filter((r) => r.kind === 'start' && typeof r.subject === 'string' && r.subject.startsWith('call:'))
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
const verifyContract = () => baseStatus({
  mode: 'full', impl_key: 'ik1', checks: { passed: true, key: 'ik1', results: [{ id: 'C1', argv: ['node', '-v'], code: 0, log: 'checks/C1.log' }] },
  e2e: { outcome: 'passed', key: 'ik1', summary: 'passed', evidence: [] }, repro: [], numeric: [], symptom: [], before: null, mutants: null, after: null,
})
const routesContract = (routes) => ({ schema: 1, cycle: 1, routes, human: [], notes: [] })
const goalDone = (e) => { writeChild(e, 'goal', 'goal.json', goalContract('gv1')); writeChild(e, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' })) }
const designDone = (e) => { writeChild(e, 'design', 'design.json', designContract('gv1', 'dv1')); writeChild(e, 'design', 'status.json', baseStatus()) }

// create の goal → design → audit(design) → test → implement → verify(full) → audit(impl) を子の契約で進め、complete を返す next の手前で止める。
function toComplete(e) {
  ok(init(e, ['--check', '["node","-v"]']))
  assert.equal(next(e).skill, 'goal')
  goalDone(e)
  assert.equal(next(e).skill, 'design')
  designDone(e)
  assert.equal(next(e).skill, 'audit')
  writeChild(e, 'audit', 'status-design.json', auditContract('design'))
  assert.equal(next(e).skill, 'test')
  writeChild(e, 'test', 'status.json', baseStatus({ design_version: 'dv1', units: [{ id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: [{ path: 'app.test.mjs', hash: 'th1' }], rounds: 0 }] }))
  assert.equal(next(e).skill, 'implement')
  writeChild(e, 'implement', 'status.json', baseStatus({ design_version: 'dv1', units: [{ id: 'U1', design_hash: 'dh-dv1', impl_for: 'dh-dv1', impl_hash: [{ path: 'app.mjs', hash: 'ih1' }], rounds: 0 }] }))
  assert.equal(next(e).skill, 'verify')
  writeChild(e, 'verify', 'status.json', verifyContract())
  assert.equal(next(e).skill, 'audit')
  writeChild(e, 'audit', 'status-impl.json', auditContract('impl'))
}

// --max-cycles 1 で差し戻しが周の上限に当たる黒板（cycles#1 の needs_input）。
function toCycleLimit(e) {
  ok(init(e, ['--max-cycles', '1']))
  goalDone(e)
  designDone(e)
  writeChild(e, 'audit', 'status-design.json', auditContract('design', { confirmed: [finding()] }))
  writeChild(e, 'retro', 'status.json', baseStatus())
  writeChild(e, 'retro', 'routes.json', routesContract([{ event_id: 'E1', layer: '設計', target: 'arch', unit: null, cause: '方式の見直しが必要', basis: ['F1'], premise_refuted: false }]))
}

// 台帳・status.json・全ての rows.jsonl・置き場の根の下の run の数。
const statusFile = (e) => path.join(e.state, 'out', 'loom', 'status.json')
function boardSnap(e) {
  const dirs = runDirs(e)
  return { ledger: readFileSync(ledgerFile(e), 'utf8'), status: readFileSync(statusFile(e), 'utf8'), runs: dirs.length, rows: dirs.map((d) => readFileSync(rowsFile(d), 'utf8')) }
}
// complete の後に verify の status を needs_input にし、decide の結果を変える（tests/loom-router.test.mjs の #327 と同じく verify の status を書き換える）。
const VERIFY_Q = { id: 'V1', text: '再現の手順を確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }
const verifyAsks = (e) => writeChild(e, 'verify', 'status.json', { ...verifyContract(), stopped: { stop: 'needs_input', reasons: ['確認が要る'] }, questions: [VERIFY_Q] })
// 記録の無い今の CLI が、同じ黒板の同じ next に返す値。
const VERIFY_ASKS_OUTPUT = {
  ok: true, stop: 'needs_input', reasons: ['スキル verify が needs_input で止まった', '確認が要る'],
  halted_skill: { skill: 'verify', status_path: 'out/verify/status.json', stop: 'needs_input', reasons: ['確認が要る'], cause: null, questions: [VERIFY_Q] },
  questions: [VERIFY_Q], skipped_audits: [], agents_total: 7,
  report: {
    stop: 'needs_input', headline: '利用者の判断を待って止まっている（1 件）',
    asked: [{ id: 'G1', kind: 'goal', text: '機能 A が動く', state: 'pending', result: '停止のため、まだ確かめていない' }],
    actions: [{ id: 'V1', kind: 'child', blocking: true, ask: '止まった verify の問いに答える', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, impact: '答えは止まった子スキルの台帳に入り、CLI next で続きから進む', evidence: 'out/verify/status.json: status.json', risk: '不明', answer_with: 'verify の CLI で answer --id V1 --text <回答> / dismiss --id V1 --reason <理由>' }],
    disclosures: [],
  },
}

// ---------------- 一時停止と再開（AC8・X2-9） ----------------

test('U3C17 (U3A15): needs_input の停止で wait の行が足され、answer と続く next が同じ run に書き、手を始めるときに resume の行が 1 行足される', (t) => {
  const e = env(t)
  toCycleLimit(e)
  const n = next(e)
  assert.equal(n.stop, 'needs_input')
  const runId = selfOf(e).run_id
  const wait = ofKind(loomRows(e), 'wait')
  assert.equal(wait.length, 1, JSON.stringify(kinds(loomRows(e))))
  assert.equal(wait[0].state, 'needs_input')
  ok(loom('answer', '--state', e.state, '--id', 'cycles#1', '--text', 'もう 1 周回す'))
  assert.equal(next(e).action, 'rework')
  ok(loom('mark-reworked', '--state', e.state, '--skill', 'design'))
  assert.equal(next(e).action, 'call')
  const rows = loomRows(e)
  assert.equal(selfOf(e).run_id, runId, 'self-loom.json の run_id が変わらない')
  assert.equal(runDirs(e).length, 1, '共通の親の下の run の数が 1 のまま')
  assert.equal(ofKind(rows, 'resume').length, 1, JSON.stringify(kinds(rows)))
  assert.ok(after(rows, wait[0].seq, 'resume', 'start'), `wait の後に resume、その後に start: ${JSON.stringify(kinds(rows))}`)
})

test('U3C18 (U3A15): needs_input の項目に dismiss を流して next を流すと、同じ run に続きの行が足され新しい run が開かない', (t) => {
  const e = env(t)
  toCycleLimit(e)
  assert.equal(next(e).stop, 'needs_input')
  const runId = selfOf(e).run_id
  const before = loomRows(e).length
  ok(loom('dismiss', '--state', e.state, '--id', 'cycles#1', '--reason', '今回は打ち切る'))
  assert.equal(next(e).skill, 'test')
  const rows = loomRows(e)
  assert.equal(selfOf(e).run_id, runId)
  assert.ok(rows.length > before, '続きの行が同じ rows.jsonl に足される')
  assert.ok(after(rows, ofKind(rows, 'wait')[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows)))
  assert.equal(runDirs(e).length, 1)
})

test('U3C19 (U3A16): needs_input で止まった後に答えずに next を流し直すと、rows.jsonl の行数が変わらない', (t) => {
  const e = env(t)
  toCycleLimit(e)
  assert.equal(next(e).stop, 'needs_input')
  const rows1 = loomRows(e)
  assert.equal(ofKind(rows1, 'wait').length, 1, '1 回目で wait の行がある')
  assert.equal(next(e).stop, 'needs_input')
  const rows2 = loomRows(e)
  assert.equal(rows2.length, rows1.length, '再開の行も停止の行も増えない')
  assert.equal(ofKind(rows2, 'resume').length, 0)
})

test('U3C20 (U3A17): blocked で止まった後に原因を直して手を返す next を流すと、block の行の後に resume の行が 1 行あり、続く start が同じ run に入る', (t) => {
  const e = env(t)
  ok(init(e))
  writeChild(e, 'goal', 'goal.json', goalContract())
  writeChild(e, 'goal', 'status.json', baseStatus())
  writeChild(e, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChild(e, 'design', 'status.json', baseStatus({ stopped: { stop: 'blocked', cause: 'failure', reasons: ['子スキルの停止'] } }))
  assert.equal(next(e).stop, 'blocked')
  const block = ofKind(loomRows(e), 'block')
  assert.equal(block.length, 1, JSON.stringify(kinds(loomRows(e))))
  assert.equal(block[0].state, 'blocked')
  writeChild(e, 'design', 'status.json', baseStatus())
  assert.equal(next(e).action, 'call')
  const rows = loomRows(e)
  assert.equal(ofKind(rows, 'resume').length, 1)
  assert.ok(after(rows, block[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows)))
  assert.equal(runDirs(e).length, 1)
})

test('U3C21 (U3A17): limit で止まった後に config で上限を上げて手を返す next を流すと、limit の行の後に resume の行が 1 行あり、続く start が同じ run に入る', (t) => {
  const e = env(t)
  ok(init(e, ['--audit-phases', 'impl', '--max-agents-total', '3']))
  writeChild(e, 'goal', 'goal.json', goalContract('gv1'))
  writeChild(e, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 2 }))
  writeChild(e, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChild(e, 'design', 'status.json', baseStatus({ agents_total: 2 }))
  assert.equal(next(e).stop, 'limit')
  const limit = ofKind(loomRows(e), 'limit')
  assert.equal(limit.length, 1, JSON.stringify(kinds(loomRows(e))))
  ok(loom('config', '--state', e.state, '--max-agents-total', '100'))
  assert.equal(next(e).action, 'call')
  const rows = loomRows(e)
  assert.equal(ofKind(rows, 'resume').length, 1)
  assert.ok(after(rows, limit[0].seq, 'resume', 'start'), JSON.stringify(kinds(rows)))
  assert.equal(runDirs(e).length, 1)
})

// ---------------- 終了・終わった run への再送・continue（AC8・X2-8・X2-10） ----------------

test('U3C22 (U3A18): complete で止まると status の保存の後に end・complete の行が足され、何も変えずに流した後の next は ended: true を返して台帳・status・行・run の数を変えない', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const rows = loomRows(e)
  const last = rows[rows.length - 1]
  assert.equal(last.kind, 'end')
  assert.equal(last.state, 'complete')
  assert.equal(ofKind(rows, 'end').length, 1)
  const before = boardSnap(e)
  const r = next(e)
  assert.equal(r.ended, true, JSON.stringify(r))
  assert.equal(r.stop, 'complete')
  assert.equal(r.run_id, selfOf(e).run_id)
  assert.deepEqual(boardSnap(e), before, '台帳・status.json・rows.jsonl・置き場の根の下の run の数が変わらない')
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

test('U3C24 (U3A20): complete で終わった後に verify の status が変わり decide が needs_input を返す next は、同じ親の下に新しい run を開いて束縛と参照を移し、accept と wait の行を書き、前の rows.jsonl を変えず、記録の無いときと同じ値を返す', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const old = selfOf(e)
  const oldText = readFileSync(rowsFile(old.run_dir), 'utf8')
  verifyAsks(e)
  const r = next(e)
  assert.deepEqual(r, VERIFY_ASKS_OUTPUT, '返り値が記録の無いときの同じ next と同じ')
  const dirs = runDirs(e)
  assert.equal(dirs.length, 2, '置き場の根の下に新しい run が 1 つ増える')
  const self = selfOf(e)
  assert.notEqual(self.run_id, old.run_id)
  assert.equal(path.dirname(realpathSync(self.run_dir)), path.dirname(realpathSync(old.run_dir)), '同じ親の下')
  assert.equal(parentOf(e).run_id, self.run_id)
  const rows = rowsOf(self.run_dir)
  assert.equal(rows[0].kind, 'accept')
  assert.equal(rows[0].run_kind, 'loom')
  assert.ok(rows.some((x) => x.kind === 'wait' && x.state === 'needs_input'), JSON.stringify(rows))
  assert.ok(rows.every((x) => x.run === self.run_id))
  assert.equal(readFileSync(rowsFile(old.run_dir), 'utf8'), oldText, '前の run の rows.jsonl が変わらない')
})

test('U3C25 (U3A21): 判断し直しの新しい run を開けないとき next は blocked で台帳・status・self-loom.json を変えず、直して流すと run がちょうど 1 つ増え、流し直しても増えない', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  verifyAsks(e)
  const snap = () => [readFileSync(ledgerFile(e), 'utf8'), readFileSync(statusFile(e), 'utf8'), readFileSync(selfFile(e), 'utf8')]
  const before = snap()
  const runs = runDirs(e).length
  assert.ok(existsSync(e.runsParent), `共通の親 ${e.runsParent} が無い（記録が置き場の根の下に無い）`)
  chmodSync(e.runsParent, 0o555)
  const r1 = next(e)
  chmodSync(e.runsParent, 0o755)
  assert.equal(r1.stop, 'blocked', JSON.stringify(r1))
  assert.deepEqual(snap(), before, '台帳・status.json・self-loom.json が呼ぶ前と同じ')
  assert.equal(next(e).stop, 'needs_input')
  assert.equal(runDirs(e).length, runs + 1, '新しい run がちょうど 1 つ増える')
  assert.equal(next(e).stop, 'needs_input')
  assert.equal(runDirs(e).length, runs + 1, '開いた後に流し直しても run が増えない')
})

test('U3C34 (U3A29): complete で止まった後の config は今と同じく台帳の config を変え、知らない項目の answer は今と同じ誤りで終わり、どちらも行と run の数を変えない', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const rows = runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8'))
  const c = ok(loom('config', '--state', e.state, '--max-agents-total', '50'))
  assert.equal(c.ok, true)
  assert.equal(c.config?.max_agents_total, 50, `config は今の返り値のまま: ${JSON.stringify(c)}`)
  assert.equal(c.ended, undefined, 'config は今の返り値のまま')
  assert.equal(readJson(ledgerFile(e)).config?.max_agents_total, 50, '台帳の config が変わる')
  const a = loom('answer', '--state', e.state, '--id', 'nope', '--text', 'x')
  assert.equal(a.code, 2, JSON.stringify(a.output))
  assert.equal(a.output.error, '開いている項目に nope が無い')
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

// 終わった後の入力。answer・dismiss の項目は、complete の時に開いたまま残る変異の項目（変異が生き残らなくなった単位の項目で、decide は complete のまま）を台帳の fixture で置く。
const MUT_ITEM = 'mutants:U1:ik0'
const leaveOpenItem = (e) => {
  const L = readJson(ledgerFile(e))
  L.human.push({ id: MUT_ITEM, reason: '固定のテストで殺せない変異', text: '後から開いた項目' })
  writeFileSync(ledgerFile(e), JSON.stringify(L))
}
const AFTER_END_INPUTS = [
  ['config', () => {}, ['config', '--max-agents-total', '50']],
  ['answer', leaveOpenItem, ['answer', '--id', MUT_ITEM, '--text', '受け入れる']],
  ['dismiss', leaveOpenItem, ['dismiss', '--id', MUT_ITEM, '--reason', '受け入れる']],
]
for (const [cmd, prepare, argv] of AFTER_END_INPUTS) {
  test(`U3C38 (U3A32): complete で終わった後に ${cmd} を流して台帳の stopped が null になった後、decide が同じ complete を返す next は台帳と status.json の stopped を complete に戻し、行と run の数を変えず ended: true を返す`, (t) => {
    const e = env(t)
    toComplete(e)
    assert.equal(next(e).stop, 'complete')
    prepare(e)
    const rows = runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8'))
    const runs = runDirs(e).length
    ok(loom(argv[0], '--state', e.state, ...argv.slice(1)))
    const r = next(e)
    assert.equal(r.stop, 'complete', JSON.stringify(r))
    assert.equal(r.ended, true, JSON.stringify(r))
    assert.equal(readJson(ledgerFile(e)).stopped?.stop, 'complete', '台帳の stopped が complete に戻る')
    assert.equal(readJson(statusFile(e)).stopped?.stop, 'complete', 'status.json の stopped が complete')
    assert.deepEqual(runDirs(e).map((d) => readFileSync(rowsFile(d), 'utf8')), rows, 'どの rows.jsonl も変わらない')
    assert.equal(runDirs(e).length, runs, 'run の数が変わらない')
  })
}

test('U3C39 (U3A33): complete で終わった後に goal を同じ周に 2 回呼ぶ黒板で、新しい run の rows.jsonl に call:goal:-:-#1 と #2 の start の行が 1 件ずつ載り、2 回目の next が子を呼ぶ手を返す', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const old = selfOf(e)
  writeChild(e, 'goal', 'status.json', baseStatus())
  const n1 = next(e)
  assert.equal(n1.skill, 'goal', JSON.stringify(n1))
  const self = selfOf(e)
  assert.notEqual(self.run_id, old.run_id, '新しい run が開く')
  const s1 = rowsOf(self.run_dir).filter((r) => r.kind === 'start' && r.subject === 'call:goal:-:-#1')
  assert.equal(s1.length, 1, JSON.stringify(rowsOf(self.run_dir)))
  appendChildRow(self.run_dir, { attempt: `${s1[0].attempt}/goal`, subject: 'goal:complete:0123456789abcdef', state: 'complete', parentAttempt: s1[0].attempt })
  writeChild(e, 'goal', 'status.json', { ...baseStatus(), calls: [] })
  const n2 = next(e)
  assert.equal(n2.action, 'call', JSON.stringify(n2))
  assert.equal(n2.skill, 'goal')
  const starts = rowsOf(self.run_dir).filter((r) => r.kind === 'start' && typeof r.subject === 'string' && r.subject.startsWith('call:goal:'))
  assert.deepEqual(starts.map((r) => r.subject), ['call:goal:-:-#1', 'call:goal:-:-#2'])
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

// ---------------- 止めない出来事（X1-20） ----------------

test('U3C28 (U3A24): 差し戻しで rework の行（subject design:<file>・state queued）が足され、後の next の start の直前に resume の行が無い', (t) => {
  const e = env(t)
  ok(init(e))
  goalDone(e)
  designDone(e)
  writeChild(e, 'audit', 'status-design.json', auditContract('design', { confirmed: [finding()] }))
  assert.equal(next(e).skill, 'retro')
  writeChild(e, 'retro', 'status.json', baseStatus())
  writeChild(e, 'retro', 'routes.json', routesContract([{ event_id: 'E1', layer: '設計', target: 'unit_design', unit: 'U1', cause: '境界仕様が不足', basis: ['F1'], premise_refuted: false }]))
  const rw = next(e)
  assert.equal(rw.action, 'rework')
  const rework = ofKind(loomRows(e), 'rework')
  assert.equal(rework.length, 1, JSON.stringify(kinds(loomRows(e))))
  assert.equal(rework[0].subject, `design:${rw.file}`)
  assert.equal(rework[0].state, 'queued')
  ok(loom('mark-reworked', '--state', e.state, '--skill', 'design'))
  assert.equal(next(e).action, 'call')
  const rows = loomRows(e)
  const starts = callStarts(rows).filter((r) => r.seq > rework[0].seq)
  assert.ok(starts.length, 'rework の後に start の行がある')
  const prev = rows[rows.findIndex((r) => r.seq === starts[0].seq) - 1]
  assert.notEqual(prev.kind, 'resume')
  assert.equal(ofKind(rows, 'resume').length, 0, '止めない出来事は再開を求めない')
})

test('U3C29 (U3A24): --max-cycles 1 で周の上限に当たり pending_redo を積むと subject cycles#1 の redo の行が足され、その出来事で limit の行は足されない', (t) => {
  const e = env(t)
  toCycleLimit(e)
  assert.equal(next(e).stop, 'needs_input')
  const rows = loomRows(e)
  const redo = ofKind(rows, 'redo')
  assert.equal(redo.length, 1, JSON.stringify(kinds(rows)))
  assert.equal(redo[0].subject, 'cycles#1')
  assert.equal(redo[0].state, 'queued')
  assert.ok(redo[0].refs.includes('cycles#1'))
  assert.equal(ofKind(rows, 'limit').length, 0)
})

// ---------------- 行の形（X2-11） ----------------

test('U3C30 (U3A25): init から complete まで流した rows.jsonl の start・settle の行は全て attempt・stage・subject が空でない文字列で、versions の basis・target・check が null', (t) => {
  const e = env(t)
  toComplete(e)
  assert.equal(next(e).stop, 'complete')
  const rows = loomRows(e).filter((r) => r.kind === 'start' || r.kind === 'settle')
  assert.ok(callStarts(rows).length >= 7, '7 つの子を呼ぶ手の start の行')
  for (const r of rows) {
    for (const k of ['attempt', 'stage', 'subject']) assert.ok(typeof r[k] === 'string' && r[k].length > 0, `${k}: ${JSON.stringify(r)}`)
    assert.deepEqual(Object.keys(r.versions).sort(), ['basis', 'check', 'goal', 'target'])
    assert.equal(r.versions.basis, null)
    assert.equal(r.versions.target, null)
    assert.equal(r.versions.check, null)
    assert.equal(r.parent, null)
  }
})

// ---------------- SKILL.md（U3A28） ----------------

test('U3C33 (U3A28): loom の SKILL.md の手順に、開く前と後の init の失敗の残り方、置き場の根の値を写さず api.md の「run の記録」を指すこと、4 つの cause の blocked の後に直して流し直すこと、ended: true の後の next の再判断がある', () => {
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
  assert.match(steps, /ended/, '手順に ended: true が返った後の扱いが無い')
  assert.match(steps, /流し直/, '手順に原因を直して同じ命令を流し直す旨が無い')
  assert.match(steps, /判断し直/, '手順に ended: true の後に next が判断し直す旨が無い')
  assert.match(steps, /新しい run/, '手順に結果が違えば新しい run で続く旨が無い')
})
