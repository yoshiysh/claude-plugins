// loom: 子のスキルが止まった手・別のスキルが終えた手を確定しないこと（ledger の settleOwn・loom の childOf・playbook の停止）を、本物の CLI の経路で確かめる。
// design・implement は本物の CLI と Workflow を各スキルの test-harness の偽の agent で流す。audit・verify などの子は、ledger の境界（bindRun・writeContract）で
// status を書いて子の行を足す（同じ遷移の再送が捨てられることも本物と同じに起きる）。記録の置き場は必ず一時ディレクトリに向ける。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, LOOM_CHECKS, findingsFile, openLedger, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { skillFile } from '../plugins/loom/skills/ledger/scripts/test-harness.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import * as A from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import * as D from '../plugins/loom/skills/design/scripts/test-harness.mjs'
import * as I from '../plugins/loom/skills/implement/scripts/test-harness.mjs'
import { putDocDesign } from './helpers/doc-design.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { putAfter } from './helpers/loom-run.mjs'
import { isComputed } from './helpers/test-design.mjs'

const SAFE_ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-child-halt-safe-')))
process.env.LOOM_RUNS_ROOT = SAFE_ROOT
after(() => rmSync(SAFE_ROOT, { recursive: true, force: true }))

// ---------------- 黒板と loom の CLI ----------------

const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
const loom = (s, cmd, ...args) => {
  const r = loomMain([cmd, '--state', s.state, ...args])
  assert.equal(r.code, 0, `loom ${cmd}: ${JSON.stringify(r.output)}`)
  return r.output
}
const next = (s) => loom(s, 'next')

function board(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-child-halt-')))
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => { process.env.LOOM_RUNS_ROOT = SAFE_ROOT; rmSync(dir, { recursive: true, force: true }) })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo') }
  mkdirSync(s.state)
  mkdirSync(s.repo)
  s.request = D.putFile(dir, 'docs/request.md', 'トークンを検証して終了状態を返すこと\n')
  s.goal = D.putFile(dir, 'docs/goal.md', 'G1\n')
  s.spec = D.putFile(dir, 'docs/spec.md', '# Spec\n')
  return s
}
const put = (s, rel, data) => D.putFile(s.state, path.join('out', rel), JSON.stringify(data))

const baseStatus = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [], ...extra })
// goal の agents_total を 1 にしておくと、loom の上限を 1 に下げるだけで loom 自身を limit で止められる。
const goalStatus = (s) => baseStatus({ agents_total: 1, ...verifiedGoal(D.validGoal().version, s) })

// 段 impl（既定）の手 1 を next が返す直前の黒板。
function playbook(t, { id = 'create', skip = ['prd', 'spec', 'test'] } = {}) {
  const s = board(t)
  loom(s, 'init', '--playbook', id, '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request))
  put(s, 'goal/goal.json', D.validGoal())
  put(s, 'goal/status.json', goalStatus(s))
  putGoalRequest(s.state, s.request)
  loom(s, 'expand-todo', ...skip.flatMap((x) => ['--skip', `${x}:既存`]), '--artifact', 'test', '--artifact', 'spec')
  return s
}
// goal が確定する前の run。
function beforeGoal(t) {
  const s = board(t)
  loom(s, 'init', '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request))
  return s
}

// ---------------- run の記録 ----------------

const rows = (s) => readFileSync(path.join(readJson(path.join(s.state, 'out/run/self-loom.json')).run_dir, 'rows.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
const ofHand = (s, kind, subject) => rows(s).filter((r) => r.kind === kind && r.subject === subject)
const childRows = (s, subject, skill) => {
  const [start] = ofHand(s, 'start', subject)
  return rows(s).filter((r) => r.kind === 'child' && r.attempt === `${start.attempt}/${skill}` && !r.subject.endsWith(':accept'))
}
const handSubject = (hand, subkind, n = 1, entry = 1) => `e${entry}:hand${hand}:${subkind}#${n}`
const HAND1 = handSubject(1, 'design')
const HAND3 = handSubject(3, 'generate')

function expectHand(n, subject, what = '') {
  assert.deepEqual([n.action, n.subject], ['hand', subject], `${what} ${JSON.stringify({ action: n.action, stop: n.stop, cause: n.cause, subject: n.subject, reasons: n.reasons })}`)
  return n
}
// 確定の行は 1 行で、状態は complete、refs は確定に使った子の行を全て指す。
function expectSettled(s, subject, used) {
  const got = ofHand(s, 'settle', subject)
  assert.deepEqual(got.map((r) => [r.state, [...r.refs].sort()]), [['complete', used.map((r) => `child:${r.seq}`).sort()]], `${subject} の確定の行`)
}
const expectOpen = (s, subject) => assert.deepEqual(ofHand(s, 'settle', subject), [], `${subject} は確定しない`)
function expectHalt(s, n, { stop, skill, hand, subject, cause = undefined }) {
  assert.deepEqual([n.action, n.stop, n.cause, n.halted_skill && n.halted_skill.skill], ['stop', stop, cause, skill], JSON.stringify({ action: n.action, subject: n.subject, stop: n.stop, reasons: n.reasons }))
  assert.deepEqual([n.hand, n.subject, n.entry, n.round], [hand, subject, 1, 1])
  assert.equal(typeof n.stage, 'string')
  for (const k of ['run_id', 'todo_run', 'agents_total', 'report', 'reasons', 'questions']) assert.notEqual(n[k], undefined, `停止の返り値の ${k}`)
  const { stopped } = readJson(path.join(s.state, 'out/loom/status.json'))
  assert.deepEqual([stopped.stop, stopped.cause, stopped.reasons], [stop, cause, n.reasons], 'loom の status も同じ停止')
  expectOpen(s, subject)
}

// ---------------- 子のスキル ----------------

const ok = (r, what) => { assert.equal(r.code, 0, `${what}: ${JSON.stringify(r)}`); return r }
const design = (s, cmd, ...args) => ok(D.cli(cmd, '--state', s.state, ...args), `design ${cmd}`)
const designInit = (s, ...args) => design(s, 'init', '--repo', s.repo, '--mode', 'create', ...args)
async function designTo(s, stop) {
  const r = await D.drive(s.state, {}, { out: s.dir })
  assert.equal(r.stop && r.stop.stop, stop, `design は ${stop} で止まる: ${JSON.stringify(r.stop)}`)
}
const designRework = (s, times = 1) => { for (let i = 0; i < times; i++) design(s, 'rework', '--layer', 'arch', '--cause', 'x') }
const designAnswer = (s) => design(s, 'answer', '--id', 'rounds:arch#3', '--text', '続ける')
async function designDone(s) { designInit(s); await designTo(s, 'complete') }
// 差し戻しの上限を超えて needs_input（問い rounds:arch#3）で止める。
async function designAsks(s) { designRework(s, 3); await designTo(s, 'needs_input') }

const implement = (s, cmd, ...args) => ok(I.cli(cmd, '--state', s.state, ...args), `implement ${cmd}`)
const TEST_TEXT = '// t\n'
const breakTest = (s) => I.putFile(s.repo, 'src/auth.test.mjs', '// changed\n')
const restoreTest = (s) => I.putFile(s.repo, 'src/auth.test.mjs', TEST_TEXT)
// 設計の単位のテストを揃えて implement を開き、テストのファイルを書き換えて blocked（cause test）で止める。
function implementBlocked(s) {
  const d = readJson(path.join(s.state, 'out/design/design.json'))
  const units = d.units.map((u) => {
    for (const f of u.tests) I.putFile(s.repo, f, TEST_TEXT)
    return { id: u.id, design_hash: u.design_hash, tests_for: u.design_hash, tests_hash: u.tests.map((f) => ({ path: f, hash: I.sha16(TEST_TEXT) })), rounds: 0 }
  })
  put(s, 'test/status.json', I.testStatusFixture({}, { design_version: d.version, units }))
  implement(s, 'init', '--repo', s.repo)
  breakTest(s)
  const n = implement(s, 'next')
  assert.deepEqual([n.stop, n.cause], ['blocked', 'test'])
}
async function implementDone(s) {
  const r = await I.drive(s.state, s.repo, {}, { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
}

// 境界の口で子の status を書く（保存の後に、今の試行の子の終わりか停止の行が足る）。status の無い子は finish だけを通す。
const child = (s, owner) => { const H = openLedger(skillFile(path.join(s.dir, 'fixture'), owner), s.state); H.bindRun({}); return H }
const report = (s, owner, data, file = 'status.json') => child(s, owner).writeContract(file, data)
const finish = (s, owner, stop) => child(s, owner).finish({ stop, reasons: [stop] })

const ask = (id) => ({ id, text: '判断が要る', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' })
const finding = { id: 'F1', ids: ['F1'], verdict: 'confirmed', claim: '欠陥あり', quote: '引用文', layer: '設計', obligation: 'G1', severity: 'HIGH', confidence: 'high', origin: 'file', provenance: null, paths: ['app.mjs'], groups: [], claim_kind: 'doc_mismatch', evidence_level: 2, unverified: false, restored: false, dropped: false }
const auditStatus = (phase, extra = {}) => baseStatus({
  phase, goal_version: D.validGoal().version, units: [], context: [], coverage: { total: 1, seen: 1, disclosed: 0, unseen: 0, ratio: 1 }, skip: [],
  full_review: { read: [], unread: [], state: 'read', reason: null, cause: null }, findings: { verdict_counts: [], layer_counts: [], confirmed: [], unverifiable: [] },
  references: [], groups: [], intents: [], undecided: [], phases: [], saturation: [], calibration: null, metrics: { reads_new: 1, reads_carried: 0, role_agents: [] }, ...extra,
})
// 問いが全て確定した指摘を指す needs_input（done）と、台帳に無い問いで止まった needs_input。
const auditAsks = (phase, { done }) => auditStatus(phase, {
  stopped: { stop: 'needs_input', reasons: ['判断が要る'] }, questions: [ask(done ? 'F1' : 'Q9')],
  findings: { verdict_counts: [], layer_counts: [], confirmed: [finding], unverifiable: [] },
})
const reportAudit = (s, st) => report(s, 'audit', st, `status-${st.phase}.json`)
const verifyStatus = () => baseStatus({
  mode: 'repro', impl_key: null, checks: { passed: true, key: null, results: [] }, e2e: null,
  repro: [], numeric: [], symptom: [], before: null, mutants: null, after: null,
})
const triageStatus = (extra) => baseStatus({ units: [], covers: [], plan_sha256: null, fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0, ...extra })
const implementStatus = () => baseStatus({ design_version: 'dv1', boundary_test: null, units: [] })

// ---------------- 手を進める ----------------

// next が返した手を、指摘 0 件の記録と record-hand で確定する。
function recordHand(s, n) {
  const args = ['--stage', n.stage, '--hand', String(n.hand), '--subkind', n.subkind]
  if (LOOM_CHECKS.includes(n.check)) {
    if (!isComputed(n.check)) args.push('--findings-file', D.putFile(s.dir, 'findings.json', '[]'))
  } else if (n.check) writeFindings(s, n)
  return loom(s, 'record-hand', ...args)
}
function writeFindings(s, n) {
  putAfter(s.state, n, s.repo, [])
  const doc = { schema: 1, run: n.todo_run, entry: n.entry, round: n.round, hand: n.hand, check: n.check, method: n.method, findings: [], ...goalRows(s.state, n) }
  put(s, `${n.method === 'llm' ? 'audit' : 'verify'}/stages/${n.stage}/${findingsFile(doc)}`, doc)
}
// subject の手が返るまで、途中の手を record-hand で確定する。
function recordTo(s, subject) {
  for (let i = 0; i < 12; i++) {
    const n = next(s)
    if (n.subject === subject) return n
    assert.equal(n.action, 'hand', `${subject} に届く前に止まった: ${JSON.stringify(n)}`)
    recordHand(s, n)
  }
  return assert.fail(`${subject} に届かない`)
}
// 手 1 を next が返した黒板と、本物の design で手 1 を終えて手 3 を next が返した黒板。
function atHand1(t, o) { const s = playbook(t, o); expectHand(next(s), HAND1); return s }
async function atHand3(t) {
  const s = atHand1(t)
  await designDone(s)
  recordTo(s, HAND3)
  return s
}
// loom 自身を上限で止めて戻す（子の行は足さない）。
function haltLoomItself(s) {
  loom(s, 'config', '--max-agents-total', '1')
  assert.equal(next(s).stop, 'limit')
  loom(s, 'config', '--max-agents-total', '400')
}

const HAND2_FIRST = handSubject(2, 'machine:design_spec')
const HAND4_FIRST = handSubject(4, 'machine:impl_ownership')
const LLM2 = handSubject(2, 'llm:audit')
const REPRO4 = handSubject(4, 'machine:repro')

// ---------------- 1. blocked ----------------

test('blocked: implement が blocked の間は loom も blocked（cause test・halted_skill implement）で止まり、手 3 を確定せず手 4 を始めず、流し直しても行が増えない', async (t) => {
  const s = await atHand3(t)
  implementBlocked(s)
  const before = rows(s).length
  expectHalt(s, next(s), { stop: 'blocked', cause: 'test', skill: 'implement', hand: 3, subject: HAND3 })
  assert.deepEqual(rows(s).slice(before).map((r) => r.kind), ['block'], '足すのは停止の行だけ（手の start を足さない）')
  assert.deepEqual(ofHand(s, 'start', HAND4_FIRST), [])
  implement(s, 'next')
  expectHalt(s, next(s), { stop: 'blocked', cause: 'test', skill: 'implement', hand: 3, subject: HAND3 })
  assert.equal(rows(s).length, before + 1)
})

test('blocked からの再開: テストを戻して implement が complete した後の loom next は手 3 を complete で確定し、手 4 へ進む', async (t) => {
  const s = await atHand3(t)
  implementBlocked(s)
  assert.equal(next(s).stop, 'blocked')
  restoreTest(s)
  await implementDone(s)
  expectHand(next(s), HAND4_FIRST)
  expectSettled(s, HAND3, childRows(s, HAND3, 'implement').filter((r) => r.state === 'complete'))
})

// ---------------- 2. needs_input ----------------

test('needs_input: design が問い rounds:arch#3 で止まった間は loom も needs_input で同じ問いを返し、手 1 を確定せず手 2 にも complete にも進まない', async (t) => {
  const s = atHand1(t)
  designInit(s)
  await designAsks(s)
  for (let i = 0; i < 2; i++) {
    const n = next(s)
    expectHalt(s, n, { stop: 'needs_input', skill: 'design', hand: 1, subject: HAND1 })
    assert.deepEqual(n.questions.map((q) => q.id), ['rounds:arch#3'])
  }
  assert.equal(ofHand(s, 'start', HAND1).length, 1)
  assert.deepEqual(ofHand(s, 'start', HAND2_FIRST), [])
})

test('needs_input への回答 (a): design が回答の後に complete まで進めば、次の loom next は手 1 を complete で確定して手 2 へ進む', async (t) => {
  const s = atHand1(t)
  designInit(s)
  await designAsks(s)
  assert.equal(next(s).stop, 'needs_input')
  designAnswer(s)
  await designTo(s, 'complete')
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design').filter((r) => r.state === 'complete'))
})

test('needs_input への回答 (b): 回答の後に先に loom next を流すと同じ subject の手 1 が返って未確定のまま、design が complete した後の loom next で確定して手 2 へ進む', async (t) => {
  const s = atHand1(t)
  designInit(s)
  await designAsks(s)
  assert.equal(next(s).stop, 'needs_input')
  designAnswer(s)
  expectHand(next(s), HAND1)
  expectOpen(s, HAND1)
  assert.equal(ofHand(s, 'start', HAND1).length, 2, '再開の後の start の行')
  await designTo(s, 'complete')
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design').filter((r) => r.state === 'complete'))
})

test('needs_input: triage が担う手で triage が問いで止まれば、loom は needs_input（halted_skill triage）で同じ問いを返し、手を確定しない', (t) => {
  const s = playbook(t, { skip: ['spec', 'test'] })
  assert.ok(expectHand(next(s), HAND1).skill.skills.includes('triage'))
  report(s, 'triage', triageStatus({ stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('T1')] }))
  const n = next(s)
  expectHalt(s, n, { stop: 'needs_input', skill: 'triage', hand: 1, subject: HAND1 })
  assert.deepEqual(n.questions.map((q) => q.id), ['T1'])
  // 報告の行動項目は、子が書いた推奨の欄をそのまま運ぶ。
  assert.deepEqual(n.report.actions.map((a) => [a.kind, a.id, a.has_recommendation, a.recommendation]), [['child', 'T1', false, ask('T1').recommendation]])
  assert.match(n.report.actions[0].evidence, /out\/triage\/status\.json/)
})

const EXPERIMENT = {
  id: 'Q2', kind: 'experiment', question: '起動に Node 20 の fetch を使えるか', options: ['使える', '使えない'],
  observation: 'node -e で fetch を呼んで終了状態を見る', why_by_run: '動かせば真偽が分かる事実',
  outcomes: [{ option: '使える', observed: '終了状態 0' }, { option: '使えない', observed: 'ReferenceError' }],
}
test('needs_input（実験で決まる問いだけ）: design は needs_input で止まって手 1 は未確定、結果を design の experiment で取り込むと同じ手 1 が返り、design の complete で確定して手 2 へ進む', async (t) => {
  const s = atHand1(t)
  designInit(s)
  const { stop } = await D.drive(s.state, { arch: (i) => ({ ...D.defaultArch(i), questions: [EXPERIMENT] }) }, { out: s.dir })
  assert.equal(stop && stop.stop, 'needs_input')
  const { experiments, questions } = readJson(path.join(s.state, 'out/design/status.json'))
  assert.equal(experiments.length, 1)
  assert.deepEqual(questions.map((q) => q.id), experiments.map((e) => e.id), '前提: 実験で決まる問いだけで止まっている')
  expectHalt(s, next(s), { stop: 'needs_input', skill: 'design', hand: 1, subject: HAND1 })
  const log = D.putFile(s.state, 'evidence/q2.log', 'ok')
  D.putExperimentResults(s.state, [{ id: experiments[0].id, status: 'decided', option: '使える', observed: '終了状態 0', summary: 'fetch が動いた', evidence: [{ path: log, description: '実行の記録' }] }])
  design(s, 'experiment')
  expectHand(next(s), HAND1)
  expectOpen(s, HAND1)
  await designTo(s, 'complete')
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design').filter((r) => r.state === 'complete'))
})

const VALUE = { id: 'Q1', kind: 'value', question: '終了コードの拡張を許すか', why_value_judgment: '好みの判断', options: ['はい', 'いいえ'], has_recommendation: true, recommendation: 'いいえ', evidence: 'goal の C1', risk: '後の追加で破壊的変更になる' }
// 自律判断を loom に記録し、子の answer に渡す文面を返す。
function judge(s, id, question, [chosen, rejected]) {
  loom(s, 'record-hand', '--judgment', JSON.stringify({ id, question, step: 'judgment', chosen, rejected: [rejected], grounds: ['goal の C1'], assumptions: ['互換を優先する'], impact: '後の段の成果物が変わる' }))
  return `自律判断（利用者の回答ではない。loom の判断 ${id}）: ${chosen}`
}
test('needs_input（価値の問いと、実験で決まらなかった問い）: 自律判断を loom に記録しただけでは手 1 は閉じず、design の answer に渡すと文面が詳細設計の役の answers に逐語で届き、design の complete で手 1 が確定して手 2 へ進む', async (t) => {
  const s = atHand1(t)
  designInit(s)
  const { stop } = await D.drive(s.state, { arch: ({ inputs }) => ({ ...D.defaultArch(inputs), questions: [VALUE, EXPERIMENT] }) }, { out: s.dir })
  assert.equal(stop && stop.stop, 'needs_input')
  const experiments = () => readJson(path.join(s.state, 'out/design/status.json')).experiments.map((e) => e.id)
  const [tried, ...others] = experiments()
  assert.deepEqual(others, [])
  D.putExperimentResults(s.state, [{ id: tried, status: 'undecided', option: null, observed: '', summary: '動かしても決まらない', evidence: [] }])
  design(s, 'experiment')
  assert.equal(design(s, 'next').stop, 'needs_input')
  assert.deepEqual(experiments(), [], '決まらなかった問いは experiments から外れる')
  const halted = () => {
    const n = next(s)
    expectHalt(s, n, { stop: 'needs_input', skill: 'design', hand: 1, subject: HAND1 })
    return n.questions.map((q) => q.id)
  }
  const ids = halted()
  assert.equal(ids.length, 2)
  assert.ok(ids.includes(tried))
  const value = ids.find((x) => x !== tried)
  const texts = { [value]: judge(s, 'J1', VALUE.question, ['いいえ', 'はい']), [tried]: judge(s, 'J2', EXPERIMENT.question, ['使えない', '使える']) }
  assert.deepEqual(halted(), ids)
  for (const id of ids) design(s, 'answer', '--id', id, '--text', texts[id])
  const seen = []
  const done = await D.drive(s.state, { spec: ({ inputs }) => { seen.push(Object.fromEntries(inputs.answers.map((x) => [x.target, x.text]))); return D.defaultSpec(inputs) } }, { out: s.dir })
  assert.equal(done.stop && done.stop.stop, 'complete')
  assert.ok(seen.length > 0)
  for (const x of seen) assert.deepEqual(x, texts)
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design').filter((r) => r.state === 'complete'))
})

// 指摘の無い audit の全体の段の問いに、全て通る判定を返す probe の答え。
function auditProbe(q, file) {
  const quote = readFileSync(file, 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#'))
  const verdicts = { goal: 'supported', subject: 'consistent', premise: 'satisfied', alias: 'yes' }
  return {
    schema: 1, bundle_id: q.bundle_id, undecided: [], groups: q.group.enabled ? { groups: [], unassigned: [] } : null,
    judgments: q.intents.map((it) => ({ intent_id: it.id, key: it.key, verdict: verdicts[it.kind], summary: '確認', quote, support: it.kind === 'goal' ? it.related : [], added_findings: [], confirm: null })),
  }
}
test('needs_input（audit の計画役の質問）: 本物の audit が LLM の手の途中で質問を出すと手は未確定で、自律判断を audit の answer に渡して complete にすると手が確定する', async (t) => {
  const s = atHand1(t)
  await designDone(s)
  const { audit: { phase, stage_hand: stageHand }, stage } = recordTo(s, LLM2)
  const target = path.join(s.state, 'out/design/docs/_architecture.md')
  ok(A.cli('init', '--state', s.state, '--repo', s.repo, '--target', target, '--phase', phase, '--stage', stage, '--stage-hand', JSON.stringify(stageHand)), 'audit init')
  const asked = await A.drive(s.state, { plan: ({ inputs }) => ({ ...A.defaultPlan(inputs), questions: [VALUE] }) }, { out: s.dir })
  assert.deepEqual([asked.stop && asked.stop.stop, asked.stop && asked.stop.reasons], ['needs_input', ['計画役が利用者への質問を出した']])
  const n = next(s)
  expectHalt(s, n, { stop: 'needs_input', skill: 'audit', hand: 2, subject: LLM2 })
  assert.deepEqual(n.questions.map((q) => q.id), [VALUE.id])
  const text = judge(s, 'J1', VALUE.question, ['いいえ', 'はい'])
  ok(A.cli('answer', '--state', s.state, '--id', VALUE.id, '--text', text), 'audit answer')
  expectHand(next(s), LLM2)
  expectOpen(s, LLM2)
  const given = []
  const done = await A.drive(s.state, { full_review: ({ inputs }) => { given.push(inputs.constraints.map((c) => c.text).join(' ')); return A.defaultFullReview() } }, { out: s.dir, onProbe: (n) => auditProbe(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), target) })
  assert.equal(done.stop && done.stop.stop, 'complete', JSON.stringify(done.stop || done.probe))
  assert.ok(given.length && given.every((x) => x.includes(text)), `全文レビューの役の制約に答えの文面が届く: ${given[0]}`)
  next(s)
  expectSettled(s, LLM2, childRows(s, LLM2, 'audit').filter((r) => r.state === 'complete'))
})

// ---------------- 3. 別のスキル ----------------

test('別のスキルの complete: 手 3 の間に design を差し戻して complete にしても、implement が未実行なら手 3 は未確定で、同じ subject の手 3 が返る', async (t) => {
  const s = await atHand3(t)
  designRework(s)
  await designTo(s, 'complete')
  assert.deepEqual(childRows(s, HAND3, 'design').map((r) => r.state), ['complete'], '手 3 の試行の下に design の complete の行がある')
  expectHand(next(s), HAND3)
  expectOpen(s, HAND3)
})

test('別のスキルの complete: implement が blocked のまま design が後から complete しても、手 3 は未確定で loom は blocked（halted_skill implement）で止まる', async (t) => {
  const s = await atHand3(t)
  implementBlocked(s)
  designRework(s)
  await designTo(s, 'complete')
  assert.equal(rows(s).filter((r) => r.kind === 'child').at(-1).attempt, childRows(s, HAND3, 'design')[0].attempt, '最後の子の行は design')
  expectHalt(s, next(s), { stop: 'blocked', cause: 'test', skill: 'implement', hand: 3, subject: HAND3 })
})

test('loom の機械検査の手は子の complete で確定せず（record-hand だけが確定）、同じ subject の手が返る', async (t) => {
  const s = atHand1(t)
  await designDone(s)
  expectHand(next(s), HAND2_FIRST)
  designRework(s)
  await designTo(s, 'complete')
  expectHand(next(s), HAND2_FIRST)
  expectOpen(s, HAND2_FIRST)
})

test('検査の手は自分のスキルの complete でだけ確定する: LLM の手は verify の complete で、再現の手は audit の complete で確定しない', (t) => {
  const s = atHand1(t)
  recordTo(s, LLM2)
  report(s, 'verify', verifyStatus())
  expectHand(next(s), LLM2)
  expectOpen(s, LLM2)
  recordTo(s, REPRO4)
  reportAudit(s, auditStatus('impl-h4'))
  expectHand(next(s), REPRO4)
  expectOpen(s, REPRO4)
  report(s, 'verify', verifyStatus())
  next(s)
  expectSettled(s, REPRO4, childRows(s, REPRO4, 'verify'))
})

for (const reopened of [false, true]) {
  test(`複数のスキルが担う手は、全てのスキルが complete になったときだけ確定し、refs に全ての子の行を持つ（間に loom の停止と再開を${reopened ? '挟む' : '挟まない'}）`, (t) => {
    const s = playbook(t, { skip: ['spec', 'test'] })
    const n = expectHand(next(s), HAND1)
    assert.deepEqual([n.stage, n.skill.skills], ['prd', ['triage', 'settle']])
    putDocDesign(s.state, 'prd', { complete: { settle: false } })
    if (reopened) haltLoomItself(s)
    expectHand(next(s), HAND1)
    expectOpen(s, HAND1)
    report(s, 'settle', { ...readContract(s.state, KIND.SETTLE_STATUS), stopped: { stop: 'complete', reasons: ['完了'] } })
    expectHand(next(s), handSubject(2, 'machine:case_coverage'))
    expectSettled(s, HAND1, ['triage', 'settle'].flatMap((x) => childRows(s, HAND1, x)))
  })
}

for (const [stops, settled] of [[['complete'], true], [['complete', 'needs_input'], false]]) {
  test(`loom が status を読まないスキル（locate）の手は、最後の行が ${stops.at(-1)}（${stops.join(' → ')}）なら${settled ? '確定する' : '確定しない'}`, (t) => {
    const s = playbook(t, { id: 'fix' })
    assert.deepEqual(expectHand(next(s), HAND1).skill.skills, ['locate'])
    for (const stop of stops) finish(s, 'locate', stop)
    next(s)
    if (settled) expectSettled(s, HAND1, childRows(s, HAND1, 'locate'))
    else expectOpen(s, HAND1)
  })
}

// ---------------- 4. 同じ遷移の再送 ----------------

for (const between of [true, false]) {
  test(`再送の落とし穴: complete → needs_input → 回答 → complete で 2 回目の complete の行が捨てられても、loom next は手 1 を complete で確定して手 2 へ進む（needs_input の間に loom next を${between ? '挟む' : '挟まない'}）`, async (t) => {
    const s = atHand1(t)
    await designDone(s)
    await designAsks(s)
    if (between) expectHalt(s, next(s), { stop: 'needs_input', skill: 'design', hand: 1, subject: HAND1 })
    designAnswer(s)
    await designTo(s, 'complete')
    const child = childRows(s, HAND1, 'design')
    assert.deepEqual(child.map((r) => r.state), ['complete', 'needs_input'], '前提: 2 回目の complete の行は足されていない')
    expectHand(next(s), HAND2_FIRST)
    expectSettled(s, HAND1, [child[0]])
  })
}

// ---------------- 5. やり直し中 ----------------

test('やり直し中: 手 1 で complete の後に design を差し戻しただけ（status の stopped が null）なら、手 1 を確定せず同じ subject で返す', async (t) => {
  const s = atHand1(t)
  await designDone(s)
  designRework(s)
  assert.equal(readJson(path.join(s.state, 'out/design/status.json')).stopped, null)
  expectHand(next(s), HAND1)
  expectOpen(s, HAND1)
})

// ---------------- 6. 再開の後に残る前の start ----------------

for (const [what, halt] of [
  ['子の needs_input', async (s) => { designInit(s); await designAsks(s); assert.equal(next(s).stop, 'needs_input'); designAnswer(s) }],
  ['loom 自身の limit', async (s) => { haltLoomItself(s); designInit(s) }],
]) {
  test(`再開の後（${what}）に確定した手 1 は閉じていて、照らす先の仕様が変われば手 1 は #2 で返り、record-hand で確定して手 2 へ進む（回り続けない）`, async (t) => {
    const s = atHand1(t)
    await halt(s)
    expectHand(next(s), HAND1)
    assert.equal(ofHand(s, 'start', HAND1).length, 2, '前提: 再開の前の start が残る')
    await designTo(s, 'complete')
    expectHand(next(s), HAND2_FIRST)
    writeFileSync(s.spec, '# Spec v2\n')
    const again = handSubject(1, 'design', 2)
    for (let i = 0; i < 2; i++) expectHand(next(s), again, '前の complete では #2 を確定しない')
    expectOpen(s, again)
    assert.equal(loom(s, 'record-hand', '--stage', 'impl', '--hand', '1', '--subkind', 'design').subject, again)
    for (let i = 0; i < 2; i++) assert.equal(next(s).hand, 2)
    assert.equal(ofHand(s, 'settle', HAND1).length, 1)
    assert.equal(ofHand(s, 'settle', again).length, 1)
  })
}

const callOf = (n) => `call:goal:-:-#${n}`
const goalDone = (s) => { put(s, 'goal/goal.json', D.validGoal()); report(s, 'goal', goalStatus(s)) }

test('goal の手: goal の complete で確定した手は閉じていて、もう一度 goal を呼ぶと subject が #2 になり、#2 も goal の complete で確定する', (t) => {
  const s = beforeGoal(t)
  assert.equal(next(s).skill, 'goal')
  put(s, 'goal/status.json', baseStatus({ stopped: null, agents_total: 1 }))
  assert.equal(next(s).skill, 'goal', '終わっていない goal の手を返し直す')
  assert.equal(ofHand(s, 'start', callOf(1)).length, 1, '開いている手の start は足さない')
  goalDone(s)
  assert.equal(next(s).action, 'expand_todo')
  expectSettled(s, callOf(1), childRows(s, callOf(1), 'goal'))
  put(s, 'goal/status.json', baseStatus())
  assert.equal(next(s).skill, 'goal', '未照合の goal をもう一度呼ぶ')
  assert.equal(ofHand(s, 'start', callOf(2)).length, 1)
  goalDone(s)
  assert.equal(next(s).action, 'expand_todo')
  expectSettled(s, callOf(2), childRows(s, callOf(2), 'goal'))
})

// ---------------- 7. limit ----------------

test('limit: 起動数の上限で止まった design は loom も limit（halted_skill design）で返り、design の config で上限を上げて complete まで進めれば手 1 が確定する', async (t) => {
  const s = atHand1(t)
  designInit(s, '--max-agents-total', '1')
  await designTo(s, 'limit')
  expectHalt(s, next(s), { stop: 'limit', skill: 'design', hand: 1, subject: HAND1 })
  design(s, 'config', '--max-agents-total', '50')
  await designTo(s, 'complete')
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design').filter((r) => r.state === 'complete'))
})

// ---------------- 8. 正常な経路 ----------------

test('playbook の正常な経路: design と implement の complete で、手 1 と手 3 がそれぞれ complete で確定して次の手へ進む', async (t) => {
  const s = atHand1(t)
  await designDone(s)
  expectHand(next(s), HAND2_FIRST)
  expectSettled(s, HAND1, childRows(s, HAND1, 'design'))
  recordTo(s, HAND3)
  implementBlocked(s)
  restoreTest(s)
  await implementDone(s)
  expectHand(next(s), HAND4_FIRST)
  expectSettled(s, HAND3, childRows(s, HAND3, 'implement').filter((r) => r.state === 'complete'))
})

test('playbook の audit: 問いが全て確定した指摘を指す needs_input でも、 LLM の手を確定せず、loom は needs_input（halted_skill audit）で止まる', (t) => {
  const s = atHand1(t)
  assert.equal(recordTo(s, LLM2).audit.phase, 'impl-h2')
  reportAudit(s, auditAsks('impl-h2', { done: true }))
  const n = next(s)
  expectHalt(s, n, { stop: 'needs_input', skill: 'audit', hand: 2, subject: LLM2 })
  assert.deepEqual([n.halted_skill.phase, n.questions.map((q) => q.id)], ['impl-h2', ['F1']])
  assert.deepEqual(readJson(path.join(s.state, 'out/loom/status.json')).questions.map((q) => q.id), ['F1'], 'loom の status にも同じ問いが載る')
})

for (const during of [false, true]) {
  test(`playbook の audit: 他の phase の古い停止（${during ? '今の手の試行に停止の行がある' : '今の手より前'}）では LLM の手を止めず、同じ subject の手を返す`, (t) => {
    const s = atHand1(t)
    const old = () => reportAudit(s, auditAsks('impl-h4', { done: false }))
    if (!during) old()
    recordTo(s, LLM2)
    if (during) {
      old()
      reportAudit(s, auditStatus('impl-h2', { stopped: null }))
      assert.deepEqual(childRows(s, LLM2, 'audit').map((r) => r.state), ['needs_input'])
    }
    expectHand(next(s), LLM2)
    expectOpen(s, LLM2)
  })
}

test('playbook の audit: complete で確定した LLM の手に指摘の記録が無ければ blocked（insufficient_evidence）で止まり、記録があれば次の手へ進む', (t) => {
  const s = atHand1(t)
  const hand = recordTo(s, LLM2)
  reportAudit(s, auditStatus('impl-h2'))
  const n = next(s)
  assert.deepEqual([n.stop, n.cause, n.hand, n.check], ['blocked', 'insufficient_evidence', 2, 'llm'])
  expectSettled(s, LLM2, childRows(s, LLM2, 'audit'))
  writeFindings(s, hand)
  expectHand(next(s), HAND3)
})

for (const [what, before, during] of [
  ['手の間に付いた他のスキル（verify）の停止', null, (s) => report(s, 'verify', { ...verifyStatus(), stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('V1')] })],
  ['手の開始より前の、自分のスキル（design）の停止', (s) => report(s, 'design', baseStatus({ stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('Q1')] })), null],
]) {
  test(`playbook は、${what}では手 1 を止めず、同じ subject の手 1 を返す`, (t) => {
    const s = playbook(t)
    if (before) before(s)
    expectHand(next(s), HAND1)
    if (during) during(s)
    expectHand(next(s), HAND1)
    expectOpen(s, HAND1)
  })
}

// ---------------- 9. 小さな網羅 ----------------

const MAX_LEN = 4
const DESIGN_STATUS = {
  complete: () => baseStatus(),
  needs_input: () => baseStatus({ stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('Q1')] }),
  answer: () => baseStatus({ stopped: null }),
}
const EVENTS = ['complete', 'needs_input', 'answer', 'other', 'next']
// あり得ない列を除く: 答えは問いで止まっているときだけ、問いで止まった design は答えずに complete にならない。
const possible = (m, ev) => (ev === 'answer' ? m.status === 'needs_input' : !(ev === 'complete' && m.status === 'needs_input'))
// 出来事の列だけから決める期待値（実装の行は読まない）: status は design の今の停止、completed は手の開始の後の complete の有無。
const advance = (m, ev) => (Object.hasOwn(DESIGN_STATUS, ev)
  ? { status: ev === 'answer' ? null : ev, completed: m.completed || ev === 'complete' }
  : m)

for (const already of [false, true]) {
  test(`長さ ${MAX_LEN} までの全ての列: 手 1 が確定するのは、手の開始の後に design の complete の行があり loom next の時点で design の status が complete のときだけで、未確定なら手 2 以降を返さない（design が手の開始の前に${already ? ' complete 済み' : '未実行'}）`, (t) => {
    const s = playbook(t)
    if (already) report(s, 'design', baseStatus())
    expectHand(next(s), HAND1)
    // run_dir は絶対 path なので、同じ場所へ戻して列を分ける。
    const kept = (depth) => path.join(s.dir, `kept-${depth}`)
    const copy = (from, to) => { rmSync(to, { recursive: true, force: true }); cpSync(from, to, { recursive: true }) }
    const save = (depth) => { for (const d of ['state', 'runs']) copy(path.join(s.dir, d), path.join(kept(depth), d)) }
    const restore = (depth) => { for (const d of ['state', 'runs']) copy(path.join(kept(depth), d), path.join(s.dir, d)) }
    const designStatus = path.join(s.state, 'out/design/status.json')
    // 行も design の status も変えない出来事（再送）の後は、その出来事を除いた短い列と同じ黒板なので続けない（短い列の側で全て流す）。
    const face = () => JSON.stringify([rows(s).length, existsSync(designStatus) && readJson(designStatus).stopped])
    const bad = []
    const seen = { settled: 0, stopped: 0, returned: 0 }
    // loom next を流して期待と照らす。手 1 が確定したら、その列はそこで終わる（後の design の行は手 2 の試行に付く）。
    const observe = (m, seq) => {
      const n = next(s)
      const want = m.completed && m.status === 'complete' ? 'settled' : m.status === 'needs_input' ? 'stopped' : 'returned'
      const settled = ofHand(s, 'settle', HAND1).length > 0
      const got = settled && n.action === 'hand' && n.hand === 2 ? 'settled'
        : !settled && n.stop === 'needs_input' && n.halted_skill && n.halted_skill.skill === 'design' ? 'stopped'
          : !settled && n.subject === HAND1 ? 'returned' : `手 1 ${settled ? '確定' : '未確定'}・${n.stop || n.subject}`
      seen[want]++
      if (got !== want) bad.push(`${seq.join(' → ')}: 期待 ${want}、実際 ${got}`)
      return got === want && !settled
    }
    const walk = (m, seq) => {
      if (seq.length === MAX_LEN) { if (seq.at(-1) !== 'next') observe(m, [...seq, 'next']); return }
      save(seq.length)
      const before = face()
      for (const ev of EVENTS.filter((e) => possible(m, e))) {
        restore(seq.length)
        const at = [...seq, ev]
        if (ev === 'next') { if (observe(m, at) && face() !== before) walk(m, at); continue }
        if (ev === 'other') report(s, 'implement', implementStatus())
        else report(s, 'design', DESIGN_STATUS[ev]())
        if (face() !== before) walk(advance(m, ev), at)
      }
    }
    walk({ status: already ? 'complete' : null, completed: false }, [])
    assert.deepEqual(bad.slice(0, 10), [], `期待と違う列 ${bad.length} 件`)
    assert.ok(Object.values(seen).every((x) => x > 0), `3 つの結果を全て照らす: ${JSON.stringify(seen)}`)
  })
}

test('single-hand は子の質問を返し、回答を待つ間は同じ手を確定しない', (t) => {
  const s = playbook(t, { skip: ['spec', 'test'] })
  const begin = () => loom(s, 'single-hand', 'begin', '--actor', 'writer')
  const started = begin()
  report(s, 'triage', triageStatus({ stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('T1')] }))
  for (const result of [begin(), loom(s, 'single-hand', 'resume', '--session', started.session),
    loom(s, 'single-hand', 'record', '--session', started.session, '--actor', 'writer')]) {
    assert.equal(result.class, 'question')
    assert.deepEqual(result.questions.map((q) => q.id), ['T1'])
    assert.equal(result.session, started.session)
  }
  expectOpen(s, HAND1)
})

test('子の完了後に中断したとき、再送で同じ設計をもう一度始めない', async (t) => {
  const s = playbook(t)
  const begin = () => loom(s, 'single-hand', 'begin', '--actor', 'designer')
  const started = begin()
  await designDone(s)
  const recovered = loom(s, 'single-hand', 'resume', '--session', started.session)
  assert.equal(recovered.state, 'awaiting_record')
  const replay = begin()
  assert.deepEqual([replay.action, replay.state, replay.session], ['resume', 'awaiting_record', started.session])
  assert.equal(ofHand(s, 'start', HAND1).length, 1)
})

test('begin が開始の行の後で中断しても、再送の後に流した子の結果は同じ手に結び付く', async (t) => {
  const s = playbook(t)
  const parentFile = path.join(s.state, 'out/run/parent.json')
  const before = readFileSync(parentFile, 'utf8')
  const begin = () => loom(s, 'single-hand', 'begin', '--actor', 'designer')
  const { session } = begin()
  writeFileSync(parentFile, before)
  assert.equal(begin().state, 'begun')
  await designDone(s)
  assert.equal(loom(s, 'single-hand', 'resume', '--session', session).state, 'awaiting_record')
})

test('next --advance-only は子が完了した single-hand の手を確定せず、担い手を付けて記録できる', async (t) => {
  const s = playbook(t)
  const { session } = loom(s, 'single-hand', 'begin', '--actor', 'designer')
  await designDone(s)
  assert.equal(loom(s, 'next', '--advance-only').action, 'advanced')
  expectOpen(s, HAND1)
  assert.equal(loom(s, 'single-hand', 'record', '--session', session, '--actor', 'designer').recorded, true)
})

test('起動数の上限に達しても、完了した子の結果は記録でき、新しい手は開始しない', async (t) => {
  const s = playbook(t)
  const { session } = loom(s, 'single-hand', 'begin', '--actor', 'designer')
  await designDone(s)
  loom(s, 'config', '--max-agents-total', '1')
  assert.equal(loom(s, 'single-hand', 'resume', '--session', session).state, 'awaiting_record')
  assert.equal(loom(s, 'single-hand', 'record', '--session', session, '--actor', 'designer').recorded, true)
  assert.equal(loom(s, 'single-hand', 'begin', '--actor', 'reviewer').stop, 'limit')
})

test('起動数の上限に達しても、子の質問を記録待ちや上限で隠さない', (t) => {
  const s = playbook(t, { skip: ['spec', 'test'] })
  const { session } = loom(s, 'single-hand', 'begin', '--actor', 'writer')
  report(s, 'triage', triageStatus({ stopped: { stop: 'needs_input', reasons: ['問い'] }, questions: [ask('T1')] }))
  loom(s, 'config', '--max-agents-total', '1')
  assert.equal(loom(s, 'single-hand', 'resume', '--session', session).class, 'question')
  assert.equal(loom(s, 'single-hand', 'record', '--session', session, '--actor', 'writer').class, 'question')
  expectOpen(s, HAND1)
})
