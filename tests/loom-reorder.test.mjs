// Issue #415（loom P3）: 段が上の層の欠陥で止まったときの todo の並べ直しと、同じ層の 3 回目での手段の切り替え。
// 期待値の正本は plugins/loom/skills/loom/references/design.md「段の並べ直し」「開示」、plugins/loom/skills/ledger/references/api.md「導出」「書く時点」、
// docs/design/loom-playbook.md「利用者へ返すとき」「並べ直し」「差し戻し」。loom-cli の next と record-hand で縦に回し、書かれた todo・記録の行・報告を読む。
// D は欠陥の層を作る段、s は止まった段。並べ直した next は同じ呼び出しで D の手 1 を返すので、CLI の後の D は in_progress、その下流が pending になる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  KIND, LOOM_CHECKS, boardProblems, findingKey, findingsFile, followupsFile, readContract, readFindings, readSelfRun, readTodo, reordersSince, stageResets,
} from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { MAX_REORDERS_PER_MEANS } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { applyRoundEnd, decidePlaybook, meansTrail } from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as probeCli, drive } from '../plugins/loom/skills/probe/scripts/test-harness.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { beforeDraftGenerate } from './helpers/draft-finished.mjs'
import { caseOf, isComputed, noFindingsFor, putTestDesign, throughComputed } from './helpers/test-design.mjs'

const run = (argv) => loomMain(argv)

// ---------------- fixture ----------------

const putJson = (dir, name, data) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1))
  return path.join(dir, name)
}

// create の playbook の黒板。skips の段は理由つきで外す。goal は基準を持たないので、どの段も外せる。
function setup(t, { skips = ['prd', 'spec'] } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-reorder-')))
  const runsRoot = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (runsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = runsRoot
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs') }
  for (const d of [s.state, s.repo, s.docs]) mkdirSync(d, { recursive: true })
  s.request = path.join(s.docs, 'request.md')
  s.goal = path.join(s.docs, 'goal.md')
  s.files = { prd: path.join(s.docs, 'prd.md'), spec: path.join(s.docs, 'spec.md'), test: path.join(s.repo, 'app.test.mjs'), impl: path.join(s.repo, 'app.mjs') }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が動く。\n')
  writeFileSync(s.files.prd, '# PRD\nPRD-1: 足し算ができる\n')
  writeFileSync(s.files.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.files.test, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(s.files.impl, 'export const add = (a, b) => a + b\n')
  const init = run([
    'init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify(Object.fromEntries(Object.entries(s.files).map(([k, f]) => [k, [f]]))),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const out = path.join(s.state, 'out', 'goal')
  putJson(out, 'goal.json', {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  })
  putJson(out, 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  putTestDesign(s.state)
  const exp = run(['expand-todo', '--state', s.state, ...skips.flatMap((x) => ['--skip', `${x}:既存を使う`])])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return s
}

const todoOf = (s) => readTodo(s.state)
const statesOf = (s) => Object.fromEntries(todoOf(s).items.map((i) => [i.stage, i.state]))
const rowsOf = (s) => readSelfRun(s.state, 'loom').run.rows
const reorderRows = (s) => rowsOf(s).filter((r) => r.kind === 'rework' && r.state === 'reorder')

// next を流す。周が終わって todo を書いた後（次の手 1 か、終わる停止）は、毎回 boardProblems が空（I9）。
// 周の途中と probe を待つ間は、外した段が持ち主の指摘（B6）がまだ残り得る。
function next(s) {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  const o = n.output
  if (o.hand === 1 || ['complete', 'failed'].includes(o.stop)) {
    assert.deepEqual(boardProblems(todoOf(s), readFindings(s.state)), [], `書き込みの後の黒板: ${JSON.stringify(todoOf(s))}`)
  }
  return o
}
const at = (o) => ({ stage: o.stage, entry: o.entry, round: o.round, hand: o.hand })

// 指摘。LLM の手では欠陥の箇所を引用する（path と quote が要る）。
const F = (layer, claim, severity = 'block') => ({ layer, claim, severity })
const shaped = (s, method, findings) => findings.map((f, i) => ({
  id: `F${i + 1}`, layer: f.layer, severity: f.severity, claim: f.claim, ...(method === 'llm' ? { path: s.files[f.layer] || s.goal, quote: f.claim } : { path: null, quote: '' }),
}))
const followupDoc = (h, over, claims) => ({
  schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: 'llm', reproduced: [], ...over,
  items: claims.map((claim, i) => ({ key: `U${i + 1}`, class: 'proposal', claim, layer: null, severity: null, path: null, quote: '', basis: null, cause: null, command: null })),
})
function writeFollowups(s, owner, stage, doc) {
  putJson(path.join(s.state, 'out', owner, 'stages', stage), followupsFile(doc), doc)
}

// 1 つの手を確定する。検査の手は書き手（audit・verify・loom）の記録を書く。
function settle(s, h, { findings = [], followups = null } = {}) {
  assert.equal(h.action, 'hand', JSON.stringify(h))
  assert.notEqual(h.hand, 'probe', JSON.stringify(h))
  const review = h.hand === 2 || h.hand === 4
  const viaLoom = review && LOOM_CHECKS.includes(h.check)
  const args = [
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
  ]
  // 手 3 の前に draft が書き終えた状態を置く（段の合格の前の mark-audited は本物の draft が流す）。docs/ は s.dir の下。
  beforeDraftGenerate(s.state, h, s.dir)
  const items = shaped(s, h.method, findings)
  if (review && !viaLoom) {
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: items }
    const owner = h.method === 'llm' ? 'audit' : 'verify'
    putJson(path.join(s.state, 'out', owner, 'stages', h.stage), findingsFile(doc), doc)
    if (followups) writeFollowups(s, owner, h.stage, followupDoc(h, {}, followups))
  } else if (isComputed(h.check)) {
    noFindingsFor(h.check, findings)
  } else if (viaLoom) {
    args.push('--findings-file', putJson(s.dir, 'findings.json', items))
  }
  const rec = run(args)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

// 手 1 から始め、指摘を受ける手 2 の検査（既定は最初の検査。loom が計算する検査は指摘を受けない）で指摘を出して周を終え、次の next を返す。
function endRound(s, h, findings, { check = null, followups = null } = {}) {
  assert.equal(h.hand, 1, JSON.stringify(h))
  let x = h
  while (!(x.hand === 2 && !isComputed(x.check) && (check === null || x.check === check))) { settle(s, x); x = next(s) }
  settle(s, x, { findings, followups })
  return next(s)
}
// 段の今の入りの残りの手を全て指摘 0 件で確定し、次の段の手（か停止）を返す。seen に通った手を積む。
function pass(s, h, { seen = [], llmFollowups = null } = {}) {
  let x = h
  while (x.stage === h.stage && x.entry === h.entry && x.action === 'hand' && x.hand !== 'probe') {
    seen.push(`${x.stage}:e${x.entry}:r${x.round}:h${x.hand}:${x.subkind}`)
    settle(s, x, { followups: x.hand === 4 && x.method === 'llm' ? llmFollowups : null })
    x = next(s)
  }
  return x
}
// 段 s が D の層の指摘で止まり、D が合格して s の手 1 に戻る（s が D の次の段のとき）。
function reorderAndPass(s, h, finding) {
  const d = endRound(s, h, [finding])
  assert.equal(d.hand, 1, `並べ直しは自動で続く: ${JSON.stringify(d)}`)
  return pass(s, d)
}

// probe の子を模す: 束を出した時点から周と起動数を進めた complete の status（probeStatus）と、束の答え（probeAnswer）。
function probeStatus(s) {
  const prev = readContract(s.state, KIND.PROBE_STATUS)
  putJson(path.join(s.state, 'out', 'probe'), 'status.json', {
    schema: 1, cycle: (prev ? prev.cycle : 0) + 1, stopped: { stop: 'complete', reasons: ['r'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: (prev ? prev.agents_total : 0) + 2, unseen: [],
  })
}
function probeAnswer(s, p, { summary = '前提 P', verdict = 'held' } = {}) {
  const q = JSON.parse(readFileSync(p.probe.query_file, 'utf8'))
  probeStatus(s)
  putJson(path.join(s.state, 'out', 'probe'), `answer-${p.probe.bundle_id}.json`, {
    schema: 1, bundle_id: p.probe.bundle_id, undecided: [], groups: null,
    judgments: [{
      intent_id: 'I1', key: q.intents[0].key, verdict, summary, quote: q.facts[0].claim, support: [], basis: q.intents[0].basis, added_findings: [],
      confirm: { verdict: 'agree', quote: '', reason: '確かめた' },
    }],
  })
}
const recordProbe = (s, p, skip = []) => run(['record-hand', '--state', s.state, '--stage', p.stage, '--hand', 'probe', ...skip.flatMap((x) => ['--skip-means', x])])
function confirmProbe(s, p, { skip = [], ...answer } = {}) {
  assert.equal(p.hand, 'probe', JSON.stringify(p))
  probeAnswer(s, p, answer)
  const rec = recordProbe(s, p, skip)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

// 黒板と記録から driver の判断だけを読む（書き込まない）。版は、その手の最後の確定の版（ファイルを変えていない間は今の版と同じ）。
function decide(s) {
  const rows = rowsOf(s)
  const currentVersions = ({ stage, hand, subkind }) => {
    const r = rows.filter((x) => x.kind === 'settle' && x.stage === stage && (x.refs || []).includes(`hand:${hand}`) && x.refs.includes(`subkind:${subkind}`)).at(-1)
    return r ? r.versions : { goal: null, basis: null, target: null, check: null }
  }
  return decidePlaybook({ todo: todoOf(s), findings: readFindings(s.state), runRows: rows, currentVersions })
}
const keyIn = (s, stage, claim) => {
  const hits = readFindings(s.state).filter((r) => r.stage === stage).flatMap((r) => r.data.findings.filter((f) => f.claim === claim).map((f) => findingKey(r.stage, r.file, f.id)))
  assert.ok(hits.length, `${stage} の記録に「${claim}」が無い`)
  return hits
}
const claims = (xs) => (xs || []).map((f) => f.claim)

// test が spec の層で 2 回並べ直した所（どちらも自動）から、test の 3 つ目の入りの手 1 を返す。spec は外した段から戻って入り 3。
function twiceBySpec(s, first = ['欠陥 1', '欠陥 2']) {
  let h = next(s)
  assert.deepEqual(at(h), { stage: 'test', entry: 1, round: 1, hand: 1 })
  for (const c of first) h = reorderAndPass(s, h, F('spec', c))
  assert.deepEqual(at(h), { stage: 'test', entry: 3, round: 1, hand: 1 })
  assert.equal(todoOf(s).reorders.length, 2)
  return h
}

// ---------------- 完了の条件 1〜3: 戻す段と、原因の指摘 ----------------

test('#415 条件 1: impl の spec の層の指摘で、外した spec が戻って spec 以降が全て未着手になり、指摘の無い外した prd は外したまま、全ての手を新しい入りの周 1 から流して complete する', (t) => {
  const s = setup(t)
  const impl = pass(s, next(s))
  assert.deepEqual(at(impl), { stage: 'impl', entry: 1, round: 1, hand: 1 })
  const h = endRound(s, impl, [F('spec', '仕様の境界が決まっていない')])
  const [cause] = keyIn(s, 'impl', '仕様の境界が決まっていない')

  assert.deepEqual({ action: h.action, ...at(h) }, { action: 'hand', stage: 'spec', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(h.open_findings.map((f) => f.key), [cause], '原因の指摘を開いている指摘として D の手 1 に渡す')
  assert.deepEqual(todoOf(s).items, [
    { stage: 'prd', state: 'skipped', reason: '既存を使う' },
    { stage: 'spec', state: 'in_progress' },
    { stage: 'test', state: 'pending' },
    { stage: 'impl', state: 'pending' },
  ])
  assert.deepEqual(todoOf(s).reorders, [{ from: 'spec', cause: [cause] }])

  // 履歴の行（出来事）。subject は周の数えに入らない形で、refs に層と原因を持つ。
  const rows = reorderRows(s)
  assert.deepEqual(rows.map((r) => [r.stage, r.round, r.subject]), [['impl', 1, 'e1:impl:reorder:round-1']])
  assert.deepEqual([...rows[0].refs].sort(), [`from:spec`, cause].sort())

  const seen = []
  let x = h
  while (x.action === 'hand') x = pass(s, x, { seen })
  assert.equal(x.stop, 'complete', JSON.stringify(x))
  assert.deepEqual(seen, [
    ...['h1:design', 'h2:machine:case_coverage', 'h2:llm:audit', 'h3:generate', 'h4:machine:case_coverage', 'h4:llm:audit'].map((k) => `spec:e2:r1:${k}`),
    ...['h1:design', 'h2:machine:test_design', 'h2:machine:design_trace', 'h2:llm:audit', 'h3:generate', 'h4:machine:test_ownership', 'h4:machine:before', 'h4:llm:audit', 'h4:machine:repro'].map((k) => `test:e2:r1:${k}`),
    ...['h1:design', 'h2:machine:design_spec', 'h2:machine:design_trace', 'h2:llm:audit', 'h3:generate', 'h4:machine:impl_ownership', 'h4:machine:impl_tests', 'h4:llm:audit', 'h4:machine:repro'].map((k) => `impl:e2:r1:${k}`),
  ])
  assert.deepEqual(statesOf(s), { prd: 'skipped', spec: 'passed', test: 'passed', impl: 'passed' })
})

test('#414 条件 2: 並べ直しで仕様から消えた ID を挙げたままの契約は、design を流し直さずに手 1 を確定しても、test_design の指摘で周 2 の手 1 へ戻る', (t) => {
  const s = setup(t)
  writeFileSync(s.files.spec, '# Spec\n- SP-ADD-001 足し算\n- SP-ADD-002 引き算\n')
  const ids = ['SP-ADD-001', 'SP-ADD-002']
  const { file } = putTestDesign(s.state, { units: [{ covers: ids, cases: ids.map((id, i) => caseOf(i + 1, { spec_ids: [id] })) }] })
  // 入り 1 の test_design は指摘 0 件で、LLM の手が仕様の欠陥を返す。
  let h = endRound(s, next(s), [F('spec', '引き算は要らない')])
  assert.deepEqual(at(h), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  while (h.stage === 'spec') {
    if (h.hand === 3) writeFileSync(s.files.spec, '# Spec\n- SP-ADD-001 足し算\n')
    settle(s, h)
    h = next(s)
  }
  assert.deepEqual(at(h), { stage: 'test', entry: 2, round: 1, hand: 1 })
  settle(s, h)
  const check = next(s)
  assert.equal(check.check, 'test_design')
  settle(s, check)
  const { findings } = readFindings(s.state).find((r) => r.stage === 'test' && r.data.entry === 2 && r.data.check === 'test_design').data
  assert.deepEqual(findings.map(({ layer, severity, claim, path: p, quote }) => ({ layer, severity, claim, path: p, quote })), [
    { layer: 'test', severity: 'block', claim: 'U1: covers の SP-ADD-002 が今の仕様と goal に無い', path: file, quote: '' },
  ])
  const r2 = next(s)
  assert.deepEqual(at(r2), { stage: 'test', entry: 2, round: 2, hand: 1 })
  assert.deepEqual(claims(r2.open_findings), ['U1: covers の SP-ADD-002 が今の仕様と goal に無い'])
})

test('#415 条件 2: 後の段の層の指摘を持ち越す先の段を外していたら、その段が外さない段に戻り、指摘を開いている指摘として持って手 1 から入る', (t) => {
  const s = setup(t, { skips: ['prd', 'spec', 'impl'] })
  const h = endRound(s, next(s), [F('impl', '実装の 0 除算対策')])
  // 後の段の層は今の段を止めないので、test は同じ周の次の手へ進む。
  assert.equal(h.stage, 'test')
  const impl = pass(s, h)
  assert.deepEqual(at(impl), { stage: 'impl', entry: 1, round: 1, hand: 1 })
  assert.deepEqual(claims(impl.open_findings), ['実装の 0 除算対策'])
  assert.deepEqual(statesOf(s), { prd: 'skipped', spec: 'skipped', test: 'passed', impl: 'in_progress' })
  assert.deepEqual(todoOf(s).reorders, [])
})

test('#415 条件 2 と並べ直しの組: 同じ周の上流の指摘で並べ直しても、外した下流の段が戻り、持ち越した指摘は上流が直った後の手 1 まで開いたまま', (t) => {
  const s = setup(t, { skips: ['prd', 'spec', 'impl'] })
  const d = endRound(s, next(s), [F('impl', '実装の 0 除算対策'), F('spec', '仕様の欠陥')])
  assert.deepEqual(at(d), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(claims(d.open_findings), ['仕様の欠陥'], '持ち主の段の指摘だけを渡す')
  assert.deepEqual(todoOf(s).reorders, [{ from: 'spec', cause: keyIn(s, 'test', '仕様の欠陥') }])
  assert.deepEqual(statesOf(s), { prd: 'skipped', spec: 'in_progress', test: 'pending', impl: 'pending' })
  const impl = pass(s, pass(s, d))
  assert.deepEqual(at(impl), { stage: 'impl', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(claims(impl.open_findings), ['実装の 0 除算対策'])
})

test('#415 条件 3: 4 段を通して impl が prd の層で止まると、指摘に触れない spec・test も含めて合格のまま残る段が無い', (t) => {
  const s = setup(t, { skips: [] })
  const impl = pass(s, pass(s, pass(s, next(s))))
  assert.equal(impl.stage, 'impl')
  assert.deepEqual(statesOf(s), { prd: 'passed', spec: 'passed', test: 'passed', impl: 'in_progress' })
  // 判断と todo の値（D の手 1 を返す前の形）: 戻す段は全て未着手。
  const h2 = (() => { settle(s, impl); return next(s) })()
  settle(s, h2, { findings: [F('prd', '要求の抜け')] })
  const d = decide(s)
  assert.deepEqual({ action: d.action, outcome: d.outcome, stage: d.stage, from: d.from, cause: d.cause, revive: d.revive }, {
    action: 'round_end', outcome: 'reorder', stage: 'impl', from: 'prd', cause: keyIn(s, 'impl', '要求の抜け'), revive: [],
  })
  assert.equal(d.switch, undefined, '1 回目は手段を移さない')
  assert.deepEqual(applyRoundEnd(todoOf(s), d).items.map((i) => i.state), ['pending', 'pending', 'pending', 'pending'])

  const h = next(s)
  assert.deepEqual(at(h), { stage: 'prd', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(statesOf(s), { prd: 'in_progress', spec: 'pending', test: 'pending', impl: 'pending' })
})

// 上流の段まで未着手に戻しても、確定済みの行から同じ next の中で合格し直すので CLI の後の todo には出ない。todo の値で照らす。
test('#415 並べ直しの todo: D 以降の外していない段だけを未着手にし、上流の合格・外した段と理由・前の並べ直しは変えない', () => {
  const cause = ['impl/findings-1-1-1-2-design_spec#F1']
  const before = [{ from: 'spec', cause: ['test/findings-1-1-1-2-llm#F1'] }]
  const todo = (items) => ({ schema: 1, playbook: 'create', run: 1, items, reorders: before })
  const decision = { action: 'round_end', outcome: 'reorder', stage: 'impl', entry: 2, round: 1, from: 'spec', cause, revive: [] }
  const got = applyRoundEnd(todo([
    { stage: 'prd', state: 'passed' }, { stage: 'spec', state: 'passed' }, { stage: 'test', state: 'skipped', reason: '既存を使う' }, { stage: 'impl', state: 'in_progress' },
  ]), decision)
  assert.deepEqual(got, {
    ...todo([{ stage: 'prd', state: 'passed' }, { stage: 'spec', state: 'pending' }, { stage: 'test', state: 'skipped', reason: '既存を使う' }, { stage: 'impl', state: 'pending' }]),
    reorders: [...before, { from: 'spec', cause }],
  })
})

// ---------------- 1 つの周の指摘の組み合わせ ----------------

test('#415 上流 2 層の指摘: from は最も上流の層、cause は上流の指摘の全てで、各段の手 1 は自分の層の指摘だけを持つ', (t) => {
  const s = setup(t)
  const impl = pass(s, next(s))
  const h = endRound(s, impl, [F('test', 'テストの欠陥'), F('spec', '仕様の欠陥')])
  assert.deepEqual(at(h), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(todoOf(s).reorders, [{ from: 'spec', cause: [...keyIn(s, 'impl', 'テストの欠陥'), ...keyIn(s, 'impl', '仕様の欠陥')] }])
  assert.deepEqual(claims(h.open_findings), ['仕様の欠陥'])
  const test2 = pass(s, h)
  assert.deepEqual(at(test2), { stage: 'test', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(claims(test2.open_findings), ['テストの欠陥'])
})

test('#415 自分の層の 2 周目の重い指摘と上の層の指摘: 並べ直しだけを行い、s の手段を打ち切らず、s の指摘は次の入りの手 1 に渡り、次の入りの周は 1 から数え直す', (t) => {
  const s = setup(t)
  const impl = pass(s, next(s))
  const r2 = endRound(s, impl, [F('impl', '実装の欠陥 A')])
  assert.deepEqual(at(r2), { stage: 'impl', entry: 1, round: 2, hand: 1 })
  const h = endRound(s, r2, [F('impl', '実装の欠陥 B'), F('test', 'テストの欠陥')])
  assert.deepEqual(at(h), { stage: 'test', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(reorderRows(s).map((r) => [r.round, r.subject]), [[2, 'e1:impl:reorder:round-2']])
  const impl2 = pass(s, h)
  assert.deepEqual(at(impl2), { stage: 'impl', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(claims(impl2.open_findings), ['実装の欠陥 B'])
  assert.equal(impl2.means.current, 'initial')
  // 前の入りと同じ反例でも、新しい入りの 1 周目では打ち切らない（周も同じ状態も入りの中だけ）。
  const again = endRound(s, impl2, [F('impl', '実装の欠陥 A')])
  assert.deepEqual(at(again), { stage: 'impl', entry: 2, round: 2, hand: 1 })
  // 2 周目は打ち切る。並べ直しの行（rework）は周にも試行にも数えない。
  const p = endRound(s, again, [F('impl', '実装の欠陥 C')])
  assert.deepEqual([p.hand, p.cut, p.trial.rounds], ['probe', 'round_limit', [1, 2]])
})

for (const [name, layer, cause] of [
  ['goal の層', 'goal', 'goal_layer_finding'],
  ['作る段が playbook に無い層', 'analysis', 'unplaceable_layer'],
]) {
  test(`#415 上の層と${name}の指摘の混在: 並べ直さずに failed（${cause}）で終え、外した段は戻す`, (t) => {
    const s = setup(t)
    const end = endRound(s, next(s), [F('spec', '仕様の欠陥'), F(layer, '持ち主の無い欠陥')])
    assert.deepEqual([end.stop, end.cause], ['failed', cause], JSON.stringify(end))
    assert.deepEqual(todoOf(s).reorders, [])
    assert.equal(statesOf(s).spec, 'pending')
    assert.deepEqual(reorderRows(s), [])
  })
}

test('#415 軽い上流の指摘（low）だけでも並べ直す（重さを見ない）', (t) => {
  const s = setup(t)
  const h = endRound(s, next(s), [F('spec', '用語の揺れ', 'low')], { check: 'llm' })
  assert.deepEqual(at(h), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  assert.equal(h.open_findings[0].severity, 'low')
  assert.equal(todoOf(s).reorders.length, 1)
})

// ---------------- 完了の条件 4: 同じ層の 2 回までは自動、3 回目で probe の手 ----------------

test('#415 条件 4: 同じ層の 3 回目は並べ直さず D の probe の手を返し、確定するまで todo を変えず、確定した後は次の手段で並べ直して 2 回まで自動で続き、また打ち切り、使い切ると failed になる', (t) => {
  assert.equal(MAX_REORDERS_PER_MEANS, 2)
  const s = setup(t)
  twiceBySpec(s, ['欠陥 A', '欠陥 A'])
  // 3 回目は別の段（impl）から。from の外の層（test）の指摘も同じ周に出す。
  const impl = pass(s, next(s))
  assert.deepEqual(at(impl), { stage: 'impl', entry: 3, round: 1, hand: 1 })
  settle(s, impl)
  settle(s, next(s), { findings: [F('test', 'テストの欠陥'), F('spec', '欠陥 B')] })
  const before = todoOf(s)

  const p = next(s)
  assert.deepEqual({ action: p.action, ...at(p), cut: p.cut, subject: p.subject, skill: p.skill }, {
    action: 'hand', stage: 'spec', entry: 3, round: 1, hand: 'probe', cut: 'reorder_limit', subject: 'e3:spec:probe:reorder:round-1', skill: 'probe',
  })
  assert.deepEqual(todoOf(s), before, 'probe が確定するまで todo を書かない')
  assert.equal(before.reorders.length, 2)
  assert.deepEqual([statesOf(s).spec, statesOf(s).impl], ['passed', 'in_progress'])
  assert.equal(p.trial.means, 'initial')
  assert.equal(p.trial.premise, null)
  assert.deepEqual(p.trial.stopped, [{ stage: 'test', entry: 1, round: 1 }, { stage: 'test', entry: 2, round: 1 }, { stage: 'impl', entry: 3, round: 1 }])
  assert.equal(p.trial.rounds, undefined, '段の中の打ち切りの rounds の代わりに stopped を持つ')
  // 反例は from の層だけ。同じ反例は古い方の 1 件。
  assert.deepEqual(p.trial.counterexamples.map((c) => [c.layer, c.claim, c.key]), [
    ['spec', '欠陥 A', keyIn(s, 'test', '欠陥 A')[0]],
    ['spec', '欠陥 B', keyIn(s, 'impl', '欠陥 B')[0]],
  ])
  assert.deepEqual(p.means.left, ['simplify', 'alternative', 'redecompose'])
  // 問いと案内は 3 つの周を指し、段の中の打ち切りの文（周の列）を流用しない。
  const q = JSON.parse(readFileSync(p.probe.query_file, 'utf8'))
  assert.deepEqual(q.facts.map((f) => f.claim), ['欠陥 A', '欠陥 B'])
  for (const text of [q.intents[0].guide, p.ask]) {
    for (const stage of ['spec', 'test', 'impl']) assert.ok(text.includes(stage), `${stage} を名指す: ${text}`)
    assert.ok(!text.includes('undefined'), text)
  }

  // 待つ間の next は同じ束の手を返す。
  const again = next(s)
  assert.deepEqual([again.subject, again.probe.bundle_id, again.trial], [p.subject, p.probe.bundle_id, p.trial])
  assert.deepEqual(todoOf(s), before)

  confirmProbe(s, p, { summary: '前提 P1', skip: ['simplify:外せる部分が無い', 'alternative:代わりの経路が無い'] })
  assert.notEqual(recordProbe(s, p).code, 0, '確定した probe は記録し直さない')
  assert.deepEqual(todoOf(s), before, '確定の記録は todo を書かない')
  const d = decide(s)
  assert.deepEqual([d.outcome, d.from, d.switch], ['reorder', 'spec', { from: 'initial', to: 'redecompose', premise: '前提 P1', probe: 'held' }])

  let h = next(s)
  assert.deepEqual(at(h), { stage: 'spec', entry: 4, round: 1, hand: 1 })
  assert.equal(todoOf(s).reorders.length, 3)
  assert.deepEqual([h.means.current, h.means.used, h.means.left, h.means.premise, h.means.probe], ['redecompose', ['initial', 'redecompose'], [], '前提 P1', 'held'])
  assert.deepEqual(h.means.skipped, [{ means: 'simplify', reason: '外せる部分が無い' }, { means: 'alternative', reason: '代わりの経路が無い' }])

  // 移った手段でも 2 回まで自動（手段を移した並べ直し自身は数えない）。
  h = pass(s, h)
  for (const c of ['欠陥 C', '欠陥 D']) h = reorderAndPass(s, h, F('spec', c))
  assert.equal(todoOf(s).reorders.length, 5)
  const p2 = endRound(s, h, [F('spec', '欠陥 E')])
  assert.deepEqual([p2.hand, p2.cut, p2.subject, p2.trial.means, p2.trial.premise], ['probe', 'reorder_limit', 'e6:spec:probe:reorder:round-1', 'redecompose', '前提 P1'])
  assert.deepEqual(p2.trial.stopped, [4, 5, 6].map((entry) => ({ stage: 'test', entry, round: 1 })))
  assert.deepEqual(claims(p2.trial.counterexamples), ['欠陥 C', '欠陥 D', '欠陥 E'])
  assert.notEqual(p2.probe.bundle_id, p.probe.bundle_id)

  confirmProbe(s, p2, { summary: '前提 P2', verdict: 'refuted' })
  const end = next(s)
  assert.deepEqual([end.stop, end.cause], ['failed', 'means_exhausted'], JSON.stringify(end))
  assert.equal(todoOf(s).reorders.length, 5, '使い切りでは並べ直しを足さない')
  assert.equal(reorderRows(s).length, 5)
  const why = end.reasons.join('\n')
  for (const x of ['spec', 'initial', 'redecompose', 'simplify', 'alternative', '外せる部分が無い', '代わりの経路が無い']) assert.ok(why.includes(x), `理由に ${x}: ${why}`)
  // probe の結果は 2 つとも書く。語は決まっていないので、記録の値と、段の中の打ち切りの理由の言い方のどちらでもよい。
  assert.match(why, /held|反証されなかった/)
  assert.match(why, /refuted|反証された/)
  assert.equal(end.report.actions[0].kind, 'failed')
})

test('#415 使い切り: 3 回目の probe で残りの手段を全て飛ばすと failed（means_exhausted）になり、probe を待つ間は書かなかった revive を書いて reorders は 2 のまま', (t) => {
  const s = setup(t, { skips: ['prd', 'spec', 'impl'] })
  const h = twiceBySpec(s)
  const p = endRound(s, h, [F('spec', '欠陥 3'), F('impl', '外した段の欠陥')])
  assert.equal(p.cut, 'reorder_limit', JSON.stringify(p))
  assert.equal(statesOf(s).impl, 'skipped', '並べ直しの前に revive だけを書かない')
  confirmProbe(s, p, { skip: ['simplify:理由 1', 'alternative:理由 2', 'redecompose:理由 3'] })
  const end = next(s)
  assert.deepEqual([end.stop, end.cause], ['failed', 'means_exhausted'], JSON.stringify(end))
  assert.equal(statesOf(s).impl, 'pending')
  assert.equal(todoOf(s).reorders.length, 2)
})

test('#415 別の層からの並べ直しを数えない: spec の 2 回の後の test の 2 回は自動で続き、それぞれの 3 回目だけが probe になる', (t) => {
  const s = setup(t)
  let h = twiceBySpec(s)
  for (const c of ['テストの欠陥 1', 'テストの欠陥 2']) {
    const impl = pass(s, h)
    assert.equal(impl.stage, 'impl')
    h = endRound(s, impl, [F('test', c)])
    assert.deepEqual([h.stage, h.hand], ['test', 1], JSON.stringify(h))
  }
  assert.deepEqual(todoOf(s).reorders.map((r) => r.from), ['spec', 'spec', 'test', 'test'])
  const p = endRound(s, pass(s, h), [F('test', 'テストの欠陥 3')])
  assert.deepEqual([p.hand, p.cut, p.stage, p.subject], ['probe', 'reorder_limit', 'test', 'e5:test:probe:reorder:round-1'])
  assert.deepEqual(p.trial.stopped, [3, 4, 5].map((entry) => ({ stage: 'impl', entry, round: 1 })))
})

// ---------------- 手段の履歴が入りをまたぐこと ----------------

test('#415 段の中で手段を移した後の数え直し: spec が入り 3 で simplify に移れば、次の spec からの並べ直しは probe なしで 2 回続き、手段は simplify のまま', (t) => {
  const s = setup(t)
  let h = next(s)
  h = reorderAndPass(s, h, F('spec', '欠陥 1'))
  const spec3 = endRound(s, h, [F('spec', '欠陥 2')])
  assert.deepEqual(at(spec3), { stage: 'spec', entry: 3, round: 1, hand: 1 })
  const r2 = endRound(s, spec3, [F('spec', '段の中 1', 'high')])
  const inStage = endRound(s, r2, [F('spec', '段の中 2', 'high')])
  assert.deepEqual([inStage.cut, inStage.subject], ['round_limit', 'e3:spec:probe:round-2'])
  confirmProbe(s, inStage, { summary: '段の中の前提' })
  const r3 = next(s)
  assert.deepEqual([r3.round, r3.means.current], [3, 'simplify'])
  h = pass(s, r3)
  for (const [c, entry] of [['欠陥 3', 4], ['欠陥 4', 5]]) {
    const d = endRound(s, h, [F('spec', c)])
    assert.deepEqual(at(d), { stage: 'spec', entry, round: 1, hand: 1 }, JSON.stringify(d))
    assert.deepEqual([d.means.current, d.means.used, d.means.premise], ['simplify', ['initial', 'simplify'], '段の中の前提'])
    h = pass(s, d)
  }
  const p = endRound(s, h, [F('spec', '欠陥 5')])
  assert.deepEqual([p.cut, p.subject, p.trial.means, p.trial.premise], ['reorder_limit', 'e5:spec:probe:reorder:round-1', 'simplify', '段の中の前提'])
  assert.deepEqual(p.trial.stopped, [3, 4, 5].map((entry) => ({ stage: 'test', entry, round: 1 })))
  confirmProbe(s, p, { summary: '並べ直しの前提' })
  const d = next(s)
  assert.deepEqual([d.entry, d.means.current, d.means.premise], [6, 'alternative', '並べ直しの前提'], '使った手段へ戻らない')
})

test('#415 下流の段の手段は並べ直しで戻らず、周だけを新しい入りで数え直す', (t) => {
  const s = setup(t)
  const impl = pass(s, next(s))
  const p1 = endRound(s, endRound(s, impl, [F('impl', 'A')]), [F('impl', 'B')])
  confirmProbe(s, p1, { summary: '実装の前提' })
  const r3 = next(s)
  assert.deepEqual([r3.round, r3.means.current], [3, 'simplify'])
  const impl2 = pass(s, endRound(s, r3, [F('test', 'テストの欠陥')]))
  assert.deepEqual(at(impl2), { stage: 'impl', entry: 2, round: 1, hand: 1 })
  assert.deepEqual([impl2.means.current, impl2.means.used, impl2.means.premise], ['simplify', ['initial', 'simplify'], '実装の前提'])
  const p2 = endRound(s, endRound(s, impl2, [F('impl', 'A')]), [F('impl', 'B')])
  assert.deepEqual([p2.cut, p2.subject, p2.trial.means, p2.trial.premise, p2.trial.rounds], ['round_limit', 'e2:impl:probe:round-2', 'simplify', '実装の前提', [1, 2]])
  confirmProbe(s, p2)
  const r = next(s)
  assert.deepEqual([r.entry, r.round, r.means.current, r.means.used], [2, 3, 'alternative', ['initial', 'simplify', 'alternative']])
})

// 行の列から手段の履歴を導く例。段は test（並べ直しの from は test か、その上流の spec）。
const rework = (entry, round, means = null) => ({ kind: 'rework', stage: 'test', round, subject: `e${entry}:test:round-${round}`, refs: means ? [`means:${means}`] : [] })
const probeRow = (entry, round, { reorder = false, premise = 'P', skip = [] } = {}) => ({
  kind: 'settle', stage: 'test', round, subject: `e${entry}:test:probe:${reorder ? 'reorder:' : ''}round-${round}`, refs: ['probe:held', `premise:${premise}`, ...skip.map((m) => `skip:${m}:r`)],
})
const TRAIL_CASES = [
  ['並べ直し無し', [], [], { current: 'initial', premise: null, since: 1, used: ['initial'] }],
  ['段の中の probe が前の入りの最後の周に残り、手段を移さず合格した', ['test'], [rework(1, 1), probeRow(1, 2)], { current: 'initial', premise: null, since: 1, used: ['initial'] }],
  ['段の中で移った手段と前提は次の入りへ続く', ['test'], [rework(1, 1), rework(1, 2, 'simplify'), probeRow(1, 2)], { current: 'simplify', premise: 'P', since: 1, used: ['initial', 'simplify'] }],
  ['並べ直しの probe で移った手段は、それが作った入りから始まる', ['test', 'test', 'test'], [probeRow(3, 1, { reorder: true })], { current: 'simplify', premise: 'P', since: 4, used: ['initial', 'simplify'] }],
  ['確定した並べ直しの probe があっても、別の層からの並べ直しでは移らない', ['test', 'test', 'spec'], [probeRow(3, 1, { reorder: true })], { current: 'initial', premise: null, since: 1, used: ['initial'] }],
  ['移った後の別の層からの並べ直しで、始まりの入りは変わらず使った手段も重ならない', ['test', 'test', 'test', 'spec'], [probeRow(3, 1, { reorder: true })], { current: 'simplify', premise: 'P', since: 4, used: ['initial', 'simplify'] }],
  ['飛ばした手段の次へ移る', ['test', 'test', 'test'], [probeRow(3, 1, { reorder: true, skip: ['simplify'] })], { current: 'alternative', premise: 'P', since: 4, used: ['initial', 'alternative'] }],
  ['同じ周に 2 種類の probe があれば、並べ直しの probe の前提で移る', ['test', 'test', 'test'], [rework(3, 1), probeRow(3, 2, { premise: '段の中' }), probeRow(3, 2, { reorder: true, premise: '並べ直し' })], { current: 'simplify', premise: '並べ直し', since: 4, used: ['initial', 'simplify'] }],
]
for (const [name, froms, rows, want] of TRAIL_CASES) {
  test(`#415 meansTrail: ${name}`, () => {
    const todo = {
      schema: 1, playbook: 'create', run: 1, items: ['prd', 'spec', 'test', 'impl'].map((stage) => ({ stage, state: 'pending' })),
      reorders: froms.map((from, i) => ({ from, cause: [`impl/findings-1-${i + 1}-1-2-design_spec#F1`] })),
    }
    const got = meansTrail({ todo, runRows: rows.map((r, i) => ({ seq: i + 1, ...r })), stage: 'test' })
    assert.deepEqual({ current: got.current, premise: got.premise, since: got.since, used: got.used }, want)
  })
}

test('#415 黒板の導出: stageResets は段を戻した並べ直しの位置を起きた順に返し、reordersSince は after より後だけを起きた順に返す', () => {
  const todo = {
    schema: 1, playbook: 'p', run: 1, items: ['prd', 'spec', 'test'].map((stage) => ({ stage, state: 'pending' })),
    reorders: ['spec', 'prd', 'spec', 'test', 'spec'].map((from, i) => ({ from, cause: [`test/findings-1-${i + 1}-1-2-llm#F1`] })),
  }
  assert.deepEqual(['prd', 'spec', 'test', 'impl'].map((x) => stageResets(todo, x)), [[1], [0, 1, 2, 4], [0, 1, 2, 3, 4], []])
  const spec = todo.reorders.filter((r) => r.from === 'spec')
  assert.deepEqual([undefined, -1, 0, 2, 4].map((after) => reordersSince(todo, 'spec', after)), [spec, spec, spec.slice(1), spec.slice(2), []])
})

// ---------------- 並べ直しの probe ----------------

test('#415 probe の取り違え: 周の途中で対象の版が変わって同じ周番号で合格した spec には段の中の probe が残るが、3 回目の並べ直しは別の subject・束の probe を求める', (t) => {
  const s = setup(t)
  const spec3 = endRound(s, reorderAndPass(s, next(s), F('spec', '欠陥 1')), [F('spec', '欠陥 2')])
  const inStage = endRound(s, endRound(s, spec3, [F('spec', '段の中 1', 'high')]), [F('spec', '段の中 2', 'high')])
  assert.equal(inStage.subject, 'e3:spec:probe:round-2')
  confirmProbe(s, inStage, { summary: '段の中の前提' })
  // 確定の後に対象の版が変わる: 周 2 の検査をやり直し、指摘 0 件で合格する（手段は移らない）。
  writeFileSync(s.files.spec, '# Spec v2\nSPEC-1: add(1, 2) === 3\nSPEC-2: add(0, 0) === 0\n')
  const redo = next(s)
  assert.deepEqual([redo.stage, redo.entry, redo.round, redo.hand], ['spec', 3, 2, 2])
  const test3 = pass(s, redo)
  assert.deepEqual(at(test3), { stage: 'test', entry: 3, round: 1, hand: 1 })

  const p = endRound(s, test3, [F('spec', '欠陥 3')])
  assert.deepEqual([p.hand, p.cut, p.stage, p.subject, p.trial.means], ['probe', 'reorder_limit', 'spec', 'e3:spec:probe:reorder:round-2', 'initial'])
  assert.notEqual(p.probe.bundle_id, inStage.probe.bundle_id)
  // probe が流れて complete でも、在るのが段の中の束の答えだけなら、自分の束の答えが無いことで拒む。
  probeStatus(s)
  const reuse = recordProbe(s, p)
  assert.notEqual(reuse.code, 0, '段の中の probe の答えを流用できない')
  assert.match(reuse.output.error, /probe の答え.*が無い/)
  const rec = confirmProbe(s, p, { summary: '並べ直しの前提' })
  assert.equal(rec.subject, p.subject)
  const d = next(s)
  assert.deepEqual([d.stage, d.entry, d.hand, d.means.current, d.means.premise], ['spec', 4, 1, 'simplify', '並べ直しの前提'])
})

test('#415 本物の probe の CLI: 並べ直しの問いを受理して complete し、その後の next は probe を子の停止の行で確定させず、record-hand だけが取り込む', async (t) => {
  const s = setup(t)
  const p = endRound(s, twiceBySpec(s), [F('spec', '欠陥 3')])
  assert.equal(p.cut, 'reorder_limit', JSON.stringify(p))
  assert.equal(p.probe.phase, 'fresh')
  const init = probeCli('init', '--state', s.state, '--query', p.probe.query_file, '--max-agents-total', String(p.probe.max_agents_total))
  assert.equal(init.code, 0, JSON.stringify(init))
  assert.equal(init.bundle_id, p.probe.bundle_id)
  const quote = 'SPEC-1: add(1, 2) === 3'
  const r = await drive(s.state, {
    exam: ({ inputs }) => ({ verdict: 'refuted', summary: '前提 R', quote, support: inputs.intent.basis, added_findings: [] }),
    confirm: () => ({ verdict: 'agree', quote, reason: '仕様に逐語で在る' }),
  }, { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))

  const waiting = next(s)
  assert.deepEqual([waiting.hand, waiting.subject, waiting.probe?.phase], ['probe', p.subject, 'complete'], JSON.stringify(waiting))
  assert.equal(rowsOf(s).filter((x) => x.kind === 'settle' && x.subject === p.subject).length, 0)
  const rec = recordProbe(s, p)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  assert.deepEqual([rec.output.probe, rec.output.premise], ['refuted', '前提 R'])
  const d = next(s)
  assert.deepEqual([d.stage, d.hand, d.means.current, d.means.premise, d.means.probe], ['spec', 1, 'simplify', '前提 R', 'refuted'])
})

test('#415 既知の制約: probe の確定の後に s の対象の版が変わって周を流し直し、また D の層で止まれば、同じ probe の結果で次の手段へ移る', (t) => {
  const s = setup(t)
  const p = endRound(s, twiceBySpec(s), [F('spec', '欠陥 3')])
  confirmProbe(s, p, { summary: '前提 P' })
  writeFileSync(s.files.test, 'import assert from "node:assert/strict"\nassert.equal(add(2, 2), 4)\n')
  const redo = next(s)
  assert.deepEqual([redo.stage, redo.entry, redo.round, redo.hand], ['test', 3, 1, 2])
  settle(s, redo)
  settle(s, throughComputed(() => next(s), (x) => settle(s, x)), { findings: [F('spec', '欠陥 3 の言い換え')] })
  const d = next(s)
  assert.deepEqual([d.stage, d.entry, d.hand, d.means.current, d.means.premise], ['spec', 4, 1, 'simplify', '前提 P'])
})

// ---------------- 中断と再開 ----------------

// todo の置き場への書き込みだけを落として next を流す（記録の行は別の置き場なので書ける）。root は権限で落とせない。
const asRoot = typeof process.getuid === 'function' && process.getuid() === 0 ? 'root では書き込みを権限で落とせない' : false
function nextWithoutTodoWrite(s) {
  const out = path.join(s.state, 'out', 'loom')
  chmodSync(out, 0o555)
  try {
    const n = run(['next', '--state', s.state])
    assert.ok(n.code !== 0 || n.output.stop === 'blocked', `書き込みの失敗を返す: ${JSON.stringify(n)}`)
  } finally { chmodSync(out, 0o755) }
}

test('#415 中断（行の後・todo の前）: 1 回目の並べ直しと、probe の確定後の並べ直しのどちらも、出来事の行を先に書き、次の next が同じ判断から続けて行も並べ直しも二重に書かない', { skip: asRoot }, (t) => {
  const s = setup(t)
  const interrupted = (h, subject, reorders) => {
    const before = todoOf(s)
    nextWithoutTodoWrite(s)
    assert.deepEqual(todoOf(s), before)
    assert.equal(reorderRows(s).filter((r) => r.subject === subject).length, 1, 'todo より先に行を書く')
    const d = next(s)
    assert.deepEqual(at(d), { stage: 'spec', entry: reorders + 1, round: 1, hand: 1 })
    assert.equal(todoOf(s).reorders.length, reorders)
    assert.equal(reorderRows(s).length, reorders)
    return d
  }
  const stopAt = (h, claim) => { settle(s, h); settle(s, throughComputed(() => next(s), (x) => settle(s, x)), { findings: [F('spec', claim)] }) }
  let h = next(s)
  stopAt(h, '欠陥 1')
  h = pass(s, interrupted(h, 'e1:test:reorder:round-1', 1))
  h = reorderAndPass(s, h, F('spec', '欠陥 2'))
  const p = endRound(s, h, [F('spec', '欠陥 3')])
  confirmProbe(s, p, { summary: '前提 P' })
  const d = interrupted(h, 'e3:test:reorder:round-1', 3)
  assert.deepEqual([d.means.current, d.means.premise], ['simplify', '前提 P'])
})

test('#415 中断（todo の後・D の手 1 の開始の前）: 次の next は D の手 1 から続き、同じ周の並べ直しを 2 度書かない', (t) => {
  const s = setup(t)
  const h = next(s)
  settle(s, h)
  settle(s, throughComputed(() => next(s), (x) => settle(s, x)), { findings: [F('spec', '欠陥 1')] })
  const runDir = readSelfRun(s.state, 'loom').run_dir
  const kept = path.join(s.dir, 'kept')
  cpSync(s.state, path.join(kept, 'state'), { recursive: true })
  cpSync(runDir, path.join(kept, 'run'), { recursive: true })
  next(s)
  const cut = rowsOf(s).findIndex((r) => r.state === 'reorder')
  assert.ok(cut >= 0, '並べ直しの行がある')
  const lines = readFileSync(path.join(runDir, 'rows.jsonl'), 'utf8').split('\n').slice(0, cut + 1)
  const todo = todoOf(s)
  todo.items = todo.items.map((i) => (i.stage === 'spec' ? { stage: 'spec', state: 'pending' } : i))
  // 前の写しへ戻し、並べ直しの行と、並べ直した todo だけを足す（D の開始の行と台帳の保存は無い）。
  rmSync(s.state, { recursive: true, force: true })
  rmSync(runDir, { recursive: true, force: true })
  cpSync(path.join(kept, 'state'), s.state, { recursive: true })
  cpSync(path.join(kept, 'run'), runDir, { recursive: true })
  writeFileSync(path.join(runDir, 'rows.jsonl'), `${lines.join('\n')}\n`)
  const { schema, playbook, run: n, items, reorders } = todo
  putJson(path.join(s.state, 'out', 'loom'), `todo-${n}.json`, { schema, playbook, run: n, items, reorders })

  const d = next(s)
  assert.deepEqual(at(d), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(claims(d.open_findings), ['欠陥 1'])
  assert.equal(todoOf(s).reorders.length, 1)
  assert.equal(reorderRows(s).length, 1)
})

test('#415 予算切れ: 並べ直しの probe を待つ間の limit は再開点を返して todo を変えず、上限を足すと同じ束・試行から続く', (t) => {
  const s = setup(t)
  const p = endRound(s, twiceBySpec(s), [F('spec', '欠陥 3')])
  assert.equal(p.cut, 'reorder_limit', JSON.stringify(p))
  const before = todoOf(s)
  const used = run(['status', '--state', s.state]).output.agents_total
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', String(used)]).code, 0)
  const lim = next(s)
  assert.equal(lim.stop, 'limit', JSON.stringify(lim))
  assert.deepEqual(lim.resume, { stage: 'spec', entry: 3, round: 1, hand: 'probe', subkind: 'probe', subject: p.subject, means: p.means })
  assert.deepEqual(todoOf(s), before)
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '100']).code, 0)
  const again = next(s)
  assert.deepEqual([again.subject, again.probe.bundle_id, again.trial], [p.subject, p.probe.bundle_id, p.trial])
  confirmProbe(s, again)
  const d = next(s)
  assert.deepEqual([...Object.values(at(d)), d.means.current], ['spec', 4, 1, 1, 'simplify'])
  assert.equal(todoOf(s).reorders.length, 3)
})

// ---------------- 報告 ----------------

test('#415 開示: 並べ直した段の前の入りの軽い指摘と follow-up（audit・verify）は出さず、今の入りの項と、戻していない上流の段の項は出す', (t) => {
  const s = setup(t, { skips: ['prd'] })
  // 2 周目の軽い指摘だけで合格する（開示して合格）。
  const lightPass = (h, name) => {
    const r2 = endRound(s, h, [F(h.stage, `${name} 直す指摘`)], { check: 'llm' })
    assert.equal(r2.round, 2)
    const r = endRound(s, r2, [F(h.stage, `${name} 軽い指摘`, 'low')], { check: 'llm', followups: [`${name} 提案`] })
    if (r.stage !== h.stage) return r
    // 生成物を控える段（spec）は手 2 が軽い指摘のみでも手 3（生成）・手 4（検証）を通ってから合格する。
    assert.deepEqual([r.entry, r.round, r.hand], [h.entry, 2, 3], JSON.stringify(r))
    const seen = []
    const after = pass(s, r, { seen })
    assert.ok(seen.some((x) => x.includes(':h3:')) && seen.some((x) => x.includes(':h4:')), `手 3・4 を通る: ${seen}`)
    return after
  }
  // spec は手 2 の軽い指摘の後に手 3・4 を通って合格し、合格の前に mark-audited が流れる。
  const test1 = lightPass(next(s), 'spec-e1')
  assert.deepEqual([test1.stage, test1.hand], ['test', 1])
  const impl = lightPass(test1, 'test-e1')
  assert.deepEqual([impl.stage, impl.hand], ['impl', 1])
  writeFollowups(s, 'verify', 'test', followupDoc({ todo_run: 1, entry: 1, round: 2, hand: 4 }, { check: 'repro' }, ['test-e1 再現の項']))
  const cancelled = () => run(['record-hand', '--state', s.state, '--cancel']).output.report.disclosures.join('\n')

  const test2 = endRound(s, impl, [F('test', 'テストの欠陥')])
  assert.deepEqual(at(test2), { stage: 'test', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(statesOf(s), { prd: 'skipped', spec: 'passed', test: 'in_progress', impl: 'pending' }, '上流の spec は合格のまま')
  const impl2 = pass(s, test2, { llmFollowups: ['test-e2 提案'] })
  assert.deepEqual([impl2.stage, impl2.entry], ['impl', 2])

  const text = cancelled()
  for (const x of ['spec-e1 軽い指摘', 'spec-e1 提案', 'test-e2 提案']) assert.ok(text.includes(x), `${x} を出す: ${text}`)
  for (const x of ['test-e1 軽い指摘', 'test-e1 提案', 'test-e1 再現の項']) assert.ok(!text.includes(x), `${x} を出さない: ${text}`)
})
