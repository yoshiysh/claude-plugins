// Issue #413（loom P2）の共通段 driver・playbook・todo 展開・版照合・複数 run の自動テスト。
// 完了条件 #1〜#10, #13、実装後テスト失敗の層規則（#2c）、および正本 create playbook の縦通し fixture を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LOOM_CHECKS, STAGE_IDS, findingsFile, layerQuoteProblem, readContract, readFindings, readLog, readRun, readSelfRun, readTodo,
} from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { LOOM_STATUS_SCHEMA, REPORT_SCHEMA, check } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import {
  HEAVY_SEVERITIES, MAX_STAGE_ROUNDS, PLAYBOOKS, STAGE_SPECS, validatePlaybooks, validateStageSpecs,
} from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import {
  MEANS, applyRoundEnd, counterexampleKey, decidePlaybook, trialState, expandTodo, handSubject, resolveTestFailureFinding, versionsMatch,
} from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { caseOf, isComputed, noFindingsFor, putTestDesign, throughComputed } from './helpers/test-design.mjs'
import { setup as setupDesign } from '../plugins/loom/skills/design/scripts/test-harness.mjs'

const run = (argv) => loomMain(argv)

function setupEnv(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p2-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const request = path.join(docs, 'request.md')
  const goal = path.join(docs, 'goal.md')
  const spec = path.join(docs, 'spec.md')
  const testFile = path.join(repo, 'app.test.mjs')
  const implFile = path.join(repo, 'app.mjs')
  const designFile = path.join(docs, 'design.md')
  writeFileSync(request, '機能 A を実装する。\n')
  writeFileSync(goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(implFile, 'export const add = (a, b) => a + b\n')
  writeFileSync(designFile, '# Design\nU1 implements SPEC-1\n')
  return { dir, state, repo, docs, request, goal, spec, testFile, implFile, designFile }
}

function writeChildContract(stateDir, owner, file, data) {
  const d = path.join(stateDir, 'out', owner)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}

function writeStageFindings(stateDir, owner, stage, doc) {
  const d = path.join(stateDir, 'out', owner, 'stages', stage)
  mkdirSync(d, { recursive: true })
  const file = findingsFile(doc)
  writeFileSync(path.join(d, file), JSON.stringify(doc, null, 1))
  return file
}

function writeJsonFile(dir, name, data) {
  const p = path.join(dir, name)
  writeFileSync(p, JSON.stringify(data, null, 1))
  return p
}

function goalContract(version = 'gv1', criteria = []) {
  return {
    schema: 1,
    text: '機能 A を実装する',
    version,
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria,
    constraints: [],
    decisions: [],
    unmet: [],
    sources: { request: '/req.md', decisions: null, spec: null },
  }
}

// goal が確定した時点の入力の指紋（本物の goal の status の verified_inputs と同じ形）。
function goalStatusContract(version, files) {
  return {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: ['ok'] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 1,
    unseen: [],
    ...verifiedGoal(version, files),
  }
}

function initPlaybookWithGoal(t, { playbook = 'create', criteria = [], extraInit = [], skipSpec = false } = {}) {
  const s = setupEnv(t)
  const layerFiles = {
    ...(skipSpec ? {} : { spec: [s.spec] }),
    test: [s.testFile],
    impl: [s.implFile],
  }
  const r = run([
    'init', '--state', s.state, '--playbook', playbook, '--repo', s.repo,
    '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    ...(skipSpec ? [] : ['--spec', s.spec]),
    '--layer-files', JSON.stringify(layerFiles),
    ...extraInit,
  ])
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(s.state, 'goal', 'goal.json', goalContract('gv1', criteria))
  writeChildContract(s.state, 'goal', 'status.json', goalStatusContract('gv1', { request: s.request, goal: s.goal }))
  putGoalRequest(s.state, s.request)
  putTestDesign(s.state)
  return s
}

// 1 つの手を実行・確定させる helper（verify / audit の staged findings 書き込みも含む）。
const viaLoom = (h) => LOOM_CHECKS.includes(h.check) || (h.stage === 'impl' && h.check === 'impl_tests')

function completeHand(s, h, { findings = [], targetFiles = null } = {}) {
  if (h.hand === 2 || h.hand === 4) {
    if (!viaLoom(h)) {
      const owner = h.method === 'llm' ? 'audit' : 'verify'
      writeStageFindings(s.state, owner, h.stage, {
        schema: 1,
        run: h.todo_run,
        entry: h.entry,
        round: h.round,
        hand: h.hand,
        check: h.check,
        method: h.method,
        findings,
        ...goalRows(s.state, h),
      })
    }
  }
  // loom が自分で指摘を計算する検査は --findings-file を受けない。
  if (isComputed(h.check)) noFindingsFor(h.check, findings)
  const ff = (h.hand === 2 || h.hand === 4) && viaLoom(h) && !isComputed(h.check)
    ? ['--findings-file', writeJsonFile(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`, findings)]
    : []
  const tf = targetFiles ? ['--target-files', JSON.stringify(targetFiles)] : []
  const rec = run([
    'record-hand', '--state', s.state,
    '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
    '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []),
    ...(h.method ? ['--method', h.method] : []),
    ...ff, ...tf,
  ])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec
}

// probe の子を模す（#439）: 同じ stateDir の probe が束を流し終えた状態を書く。周と起動数を進めた complete の status と、束の答え。
// 引用の既定は loom が書いた問いの反例の主張（この対象に固有の観測）。
// 周と起動数は、その手を最初に模したときの status からの増分（同じ手を何度模しても、増分は束を出した時点から数える）。
const probeBase = new Map()
function runProbeChild(s, h, { verdict = 'held', confirm = 'agree', summary = '前の試行は同じ設計の前提に依る', quote = null, agents = 2, cycle = 1, undecided = false, status = 'complete', bundle = null } = {}) {
  const key = `${s.state}:${h.probe.bundle_id}`
  if (!probeBase.has(key)) probeBase.set(key, readContract(s.state, KIND.PROBE_STATUS))
  const prev = probeBase.get(key)
  const q = JSON.parse(readFileSync(h.probe.query_file, 'utf8'))
  const id = bundle ?? h.probe.bundle_id
  rmSync(path.join(s.state, 'out', 'probe', `answer-${h.probe.bundle_id}.json`), { force: true })
  writeChildContract(s.state, 'probe', 'status.json', {
    schema: 1, cycle: (prev ? prev.cycle : 0) + cycle, stopped: status ? { stop: status, reasons: ['r'] } : null, questions: [], pending: null, events: [], calls: [],
    agents_total: (prev ? prev.agents_total : 0) + agents, unseen: [],
  })
  writeChildContract(s.state, 'probe', `answer-${id}.json`, {
    schema: 1,
    bundle_id: id,
    judgments: undecided ? [] : [{
      intent_id: 'I1', key: q.intents[0].key, verdict, summary, quote: quote ?? q.facts[0].claim, support: [], basis: q.intents[0].basis, added_findings: [],
      confirm: confirm ? { verdict: confirm, quote: '', reason: '確かめた' } : null,
    }],
    undecided: undecided ? [{ intent_id: 'I1', key: q.intents[0].key, reason: '試行上限' }] : [],
    groups: null,
  })
}
const recordProbeArgv = (s, h, extra = []) => ['record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', 'probe', ...extra]
// probe の手を流して結果を取り込む helper（#439）。
function recordProbe(s, h, { skip = [], ...child } = {}) {
  assert.equal(h.hand, 'probe', JSON.stringify(h))
  runProbeChild(s, h, child)
  const rec = run(recordProbeArgv(s, h, skip.flatMap((x) => ['--skip-means', x])))
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec
}

// ---------------- 0. playbook / STAGE_SPECS の形検査 ----------------

test('playbooks.mjs: 正本 STAGE_SPECS と PLAYBOOKS が形検査を通り、未知の段・昇順違反・重複を拒む', () => {
  assert.deepEqual(validateStageSpecs(STAGE_SPECS), [])
  assert.deepEqual(validatePlaybooks(PLAYBOOKS, STAGE_SPECS), [])
  assert.deepEqual(Object.keys(STAGE_SPECS).sort(), [...STAGE_IDS].sort())
  assert.equal(MAX_STAGE_ROUNDS, 2)
  assert.deepEqual(HEAVY_SEVERITIES, ['block', 'high'])

  // 未知の段を含む playbook を拒む
  const pUnknown = validatePlaybooks([{ id: 'bad', stages: ['prd', 'nonexistent'], when: 'x' }])
  assert.ok(pUnknown.some((x) => x.includes('nonexistent')))

  // STAGE_RANK の昇順違反を拒む
  const pOrder = validatePlaybooks([{ id: 'rev', stages: ['impl', 'test'], when: 'x' }])
  assert.ok(pOrder.some((x) => x.includes('厳密昇順')))

  // id 重複を拒む
  const pDup = validatePlaybooks([
    { id: 'dup', stages: ['test'], when: 'a' },
    { id: 'dup', stages: ['impl'], when: 'b' },
  ])
  assert.ok(pDup.some((x) => x.includes('重複')))
})

// ---------------- 縦通し E2E fixture + 完了条件 #1（テストが合格してから実装へ進む） ----------------

test('完了条件 #1 & 縦通し fixture: 正本 create playbook で spec あり → prd/spec を skipped 展開し、test が合格してから impl に進み complete する', (t) => {
  const s = initPlaybookWithGoal(t, {
    criteria: [{ id: 'C1', text: 'add(1,2) が 3', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'invariant' }],
  })

  // 1. goal 確定後の最初の next は expand_todo を返す
  const n0 = run(['next', '--state', s.state])
  assert.equal(n0.code, 0)
  assert.equal(n0.output.action, 'expand_todo')

  // 2. prd と spec を外して todo-1.json を展開（spec が黒板にあるため機械検査を通過）
  const exp = run([
    'expand-todo', '--state', s.state,
    '--skip', 'prd:既存の仕様を使う',
    '--skip', 'spec:既存の仕様を使う',
  ])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  assert.deepEqual(exp.output.todo.items, [
    { stage: 'prd', state: 'skipped', reason: '既存の仕様を使う' },
    { stage: 'spec', state: 'skipped', reason: '既存の仕様を使う' },
    { stage: 'test', state: 'pending' },
    { stage: 'impl', state: 'pending' },
  ])

  // 3. test 段の 4 手を通す間、impl は決して呼ばれない
  const seen = []
  for (let step = 0; step < 30; step++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) {
      assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
      // 外した段と理由が disclosures の先頭に出る
      assert.equal(n.output.report.disclosures[0], '段 prd を外した: 既存の仕様を使う')
      assert.equal(n.output.report.disclosures[1], '段 spec を外した: 既存の仕様を使う')
      const st = readContract(s.state, KIND.LOOM_STATUS)
      assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
      assert.deepEqual(check(REPORT_SCHEMA, n.output.report), [])
      // 仕様に精緻化の要る ID の印が無いので fm-run を流さず、止めずに理由を開示する（#441）。
      assert.ok(JSON.stringify(n.output.report).includes('design_trace）は対象無し'), JSON.stringify(n.output.report))
      break
    }
    assert.equal(n.output.action, 'hand')
    seen.push(`${n.output.stage}:h${n.output.hand}:${n.output.subkind}`)
    // test が passed になる前に impl が来ないこと
    if (n.output.stage === 'impl') {
      const curTodo = readTodo(s.state)
      const testItem = curTodo.items.find((i) => i.stage === 'test')
      assert.equal(testItem.state, 'passed', 'test が合格してから impl に進むこと')
    }
    const tf = n.output.hand === 1 ? [s.designFile] : (n.output.hand === 3 ? [n.output.stage === 'test' ? s.testFile : s.implFile] : null)
    completeHand(s, n.output, { targetFiles: tf })
  }

  assert.deepEqual(seen, [
    'test:h1:design',
    'test:h2:machine:test_design',
    'test:h2:machine:design_trace',
    'test:h2:llm:audit',
    'test:h3:generate',
    'test:h4:machine:test_ownership',
    'test:h4:machine:before',
    'test:h4:llm:audit',
    'test:h4:machine:repro',
    'impl:h1:design',
    'impl:h2:machine:design_spec',
    'impl:h2:machine:design_trace',
    'impl:h2:llm:audit',
    'impl:h3:generate',
    'impl:h4:machine:impl_ownership',
    'impl:h4:machine:impl_tests',
    'impl:h4:llm:audit',
    'impl:h4:machine:repro',
    'impl:h4:machine:goal_coverage',
  ])
})

// ---------------- 完了条件 #2: 指摘を設計へ戻す・機械失敗時は LLM 非呼出・実装後テスト失敗の層規則 ----------------

test('完了条件 #2(a)(b): 機械検査失敗時は LLM を呼ばずに手 1 へ戻り、手 2 の指摘あり周は手 3 を呼ばず open_findings を持って 2 周目手 1 に入る', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1（設計）→ 手 2 機械検査（test_design）が、どのケースも覆わない値を持つ契約から指摘を計算する
  const kind = { name: 'kind', spec_id: 'G1', values: ['新規', '更新'], range: null }
  putTestDesign(s.state, { units: [{ partitions: [kind], cases: [caseOf(1, { spec_ids: ['G1'], covers: ['kind=新規'] })] }] })
  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.stage, 'test')
  assert.equal(h1.hand, 1)
  assert.equal(h1.round, 1)
  completeHand(s, h1)

  const h2m = run(['next', '--state', s.state]).output
  assert.equal(h2m.hand, 2)
  assert.equal(h2m.method, 'machine')
  assert.equal(h2m.check, 'test_design')
  completeHand(s, h2m)

  // 機械検査が落ちたため、手 2 LLM（audit）も手 3（generate）も呼ばれず、round 2 の手 1 に戻る
  const r2h1 = run(['next', '--state', s.state]).output
  assert.equal(r2h1.action, 'hand')
  assert.equal(r2h1.stage, 'test')
  assert.equal(r2h1.round, 2)
  assert.equal(r2h1.hand, 1)
  assert.equal(r2h1.open_findings.length, 1)
  assert.equal(r2h1.open_findings[0].claim, 'U1 の分け方の値 kind=更新 をどのケースも覆わない')
})

test('完了条件 #2(c): 実装後にテストが落ちたときの層規則 — 機械検査(full)は既定 impl、LLM は layer_files.test の逐語引用があるときのみ test 層として並べ直しになる', (t) => {
  const s = initPlaybookWithGoal(t)
  const readText = (p) => readFileSync(p, 'utf8')
  const layerFiles = { test: [s.testFile], impl: [s.implFile] }

  // 1. 機械検査(full)は元の layer 指定にかかわらず既定で 'impl'・severity 'block' に正規化される
  const mRes = resolveTestFailureFinding({ id: 'F1', layer: 'test', severity: 'medium', claim: 'テスト失敗', path: s.implFile, quote: '' })
  assert.equal(mRes.ok, true)
  assert.equal(mRes.finding.layer, 'impl')
  assert.equal(mRes.finding.severity, 'block')

  // 2・3. LLM が layer: 'test' を付けた指摘を書くのは audit の write-findings で、その照合（ledger の layerQuoteProblem）が
  // layer_files.test に無い引用を拒み、逐語の引用を受ける（audit の全ての入口が同じ照合を使うことは tests/loom-pr424-regressions.test.mjs の A1・N1）。
  const testLayerFinding = { id: 'F3', layer: 'test', severity: 'high', claim: 'テスト期待値が仕様と食い違う', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }
  assert.notEqual(layerQuoteProblem('test', '存在しない引用文 1234567890', s.testFile, layerFiles, readText), null)
  assert.equal(layerQuoteProblem(testLayerFinding.layer, testLayerFinding.quote, testLayerFinding.path, layerFiles, readText), null)

  // 4. 結合確認: impl 段の手 4 LLM で test 層の引用指摘が出ると、前の段の欠陥として test からの並べ直しになる（#415）
  const todo = {
    schema: 1, playbook: 'create', run: 1,
    items: [
      { stage: 'prd', state: 'skipped', reason: 'r' },
      { stage: 'spec', state: 'skipped', reason: 'r' },
      { stage: 'test', state: 'passed' },
      { stage: 'impl', state: 'in_progress' },
    ],
    reorders: [],
  }
  const v = { goal: 'gv1', basis: 'b1', target: 't1', check: 'c1' }
  const rows = [
    { seq: 1, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand1:design#1', versions: v },
    { seq: 2, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand2:machine:design_spec#1', versions: v },
    { seq: 2.5, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand2:machine:design_trace#1', versions: v },
    { seq: 3, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand2:llm:audit#1', versions: v },
    { seq: 4, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand3:generate#1', versions: v },
    { seq: 5, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:impl_ownership#1', versions: v },
    { seq: 6, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:impl_tests#1', versions: v },
    { seq: 7, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:llm:audit#1', versions: v },
    // 手 4 の LLM の後の再現の手（P2c）
    { seq: 8, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:repro#1', versions: v },
    // 最後の段の手 4 の最後の、完了の照合（#415）
    { seq: 9, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:goal_coverage#1', versions: v },
  ]
  // 確定した検査の手は、指摘が無くても空の記録を持つ（記録の無い手は証拠不足で止まる）。
  const empty = (hand, check, method) => ({ stage: 'impl', file: `findings-1-1-1-${hand}-${check}.json`, data: { schema: 1, run: 1, entry: 1, round: 1, hand, check, method, findings: [] } })
  const findings = [
    empty(2, 'design_spec', 'machine'),
    empty(2, 'design_trace', 'machine'),
    empty(2, 'llm', 'llm'),
    empty(4, 'impl_ownership', 'machine'),
    empty(4, 'impl_tests', 'machine'),
    empty(4, 'repro', 'machine'),
    empty(4, 'goal_coverage', 'machine'),
    {
      stage: 'impl',
      file: 'findings-1-1-1-4-llm.json',
      data: { schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', method: 'llm', findings: [testLayerFinding] },
    },
  ]
  const d = decidePlaybook({ todo, findings, runRows: rows, currentVersions: v })
  assert.equal(d.action, 'round_end')
  assert.equal(d.outcome, 'reorder')
  assert.equal(d.from, 'test')
  assert.deepEqual(d.cause, ['impl/findings-1-1-1-4-llm#F3'])
})

// ---------------- 完了条件 #2(c) CLI 経路: impl の full 失敗は層 impl に固定される ----------------

function driveToImplHand4Full(s) {
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  for (let i = 0; i < 40; i++) {
    const n = run(['next', '--state', s.state]).output
    if (n.stage === 'impl' && n.hand === 4 && n.check === 'impl_tests') return n
    const tf = n.hand === 1 ? [s.designFile] : (n.hand === 3 ? [n.stage === 'test' ? s.testFile : s.implFile] : null)
    completeHand(s, n, { targetFiles: tf })
  }
  throw new Error('impl の full に到達しない')
}

test('完了条件 #2(c) CLI: record-hand が impl の full の指摘を旧層・test 層で渡されても impl/block に固定し、next が手 1 に戻す', (t) => {
  const s = initPlaybookWithGoal(t)
  const h = driveToImplHand4Full(s)
  completeHand(s, h, {
    findings: [{ id: 'F1', layer: 'test', severity: 'low', claim: 'add のテストが落ちた', path: null, quote: '' }],
  })
  const rec = readFindings(s.state).filter((r) => r.stage === 'impl' && r.data.check === 'impl_tests')
  assert.equal(rec.length, 1)
  assert.equal(rec[0].data.findings[0].layer, 'impl')
  assert.equal(rec[0].data.findings[0].severity, 'block')
  const n = run(['next', '--state', s.state]).output
  assert.equal(n.action, 'hand')
  assert.equal(n.stage, 'impl')
  assert.equal(n.hand, 1)
  assert.equal(n.round, 2)
  assert.ok(n.open_findings.some((f) => f.layer === 'impl'))
})

// ---------------- 完了条件 #3: 2 周目で返す（heavy なら failed、軽い指摘だけなら開示して合格） ----------------

test('完了条件 #3(a)（#439 で置き換え）: 同じ手段の 2 周目が block/high 指摘で終わると、終わる返しでなく手段を打ち切って probe の手を返す', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1 → 手 2 LLM で block 指摘 → Round 2 へ
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, toLlm(s), { findings: [{ id: 'F1', ...llmFinding('欠陥 1') }] })

  // Round 2: 手 1 → 手 2 LLM で別の block 指摘 → 周の上限で今の手段を打ち切る
  const r2h1 = run(['next', '--state', s.state]).output
  assert.equal(r2h1.round, 2)
  completeHand(s, r2h1)
  const r2h2 = toLlm(s)
  assert.equal(r2h2.round, 2)
  completeHand(s, r2h2, { findings: [{ id: 'F1', ...llmFinding('欠陥 2') }] })

  const probe = run(['next', '--state', s.state])
  assert.equal(probe.code, 0, JSON.stringify(probe))
  assert.equal(probe.output.action, 'hand')
  assert.equal(probe.output.hand, 'probe')
  assert.equal(probe.output.skill, 'probe')
  assert.equal(probe.output.cut, 'round_limit')
  assert.equal(probe.output.trial.means, 'initial')
  assert.deepEqual(probe.output.trial.rounds, [1, 2])
  // 打ち切る手段の失敗した各周（周 1 の A と周 2 の B）の反例が両方、probe の問いまで渡る（共通の前提を調べられる）
  assert.deepEqual(probe.output.trial.counterexamples.map((c) => c.claim), ['欠陥 1', '欠陥 2'])
  const q = JSON.parse(readFileSync(probe.output.probe.query_file, 'utf8'))
  assert.deepEqual(JSON.stringify(q).match(/欠陥 [12]/g).filter((v, i, a) => a.indexOf(v) === i).sort(), ['欠陥 1', '欠陥 2'])
  assert.equal(readContract(s.state, KIND.LOOM_STATUS).stopped, null, '打ち切りは終わる返しでない')
})

test('#439 回帰: 同じ反例が周 1 と周 2 に出て同じ状態で打ち切ると、probe の反例は重複を除いた 1 件になる', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  const A = llmFinding('欠陥 A')
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, toLlm(s), { findings: [{ id: 'F1', ...A }] })
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, toLlm(s), { findings: [{ id: 'F1', ...A }] })
  const probe = run(['next', '--state', s.state])
  assert.equal(probe.code, 0, JSON.stringify(probe))
  assert.equal(probe.output.hand, 'probe')
  assert.deepEqual(probe.output.trial.counterexamples.map((c) => c.claim), ['欠陥 A'])
})

test('完了条件 #3(b): 2 周目が medium/low の軽い指摘のみなら disclosures に開示して段が passed になる', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1 → 手 2 機械（0 件）→ 手 2 LLM（medium 指摘）→ 1 周目は重さにかかわらず回し直し
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, toLlm(s), {
    findings: [{ id: 'F1', layer: 'test', severity: 'medium', claim: '命名がやや分かりにくい', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }],
  })

  // Round 2: 手 1 → 手 2 機械(0, 0) → 手 2 LLM(0) → 手 3 → 手 4 機械(0, 0) → 手 4 LLM（low のみ）→ 開示して合格
  for (let i = 0; i < 7; i++) {
    const h = run(['next', '--state', s.state]).output
    assert.equal(h.stage, 'test')
    assert.equal(h.round, 2)
    completeHand(s, h)
  }
  const h4llm = run(['next', '--state', s.state]).output
  assert.equal(h4llm.stage, 'test')
  assert.equal(h4llm.hand, 4)
  assert.equal(h4llm.method, 'llm')
  completeHand(s, h4llm, {
    findings: [{ id: 'F1', layer: 'test', severity: 'low', claim: 'コメントが簡潔すぎる', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }],
  })
  // 手 4 の LLM の後の再現の手（P2c。指摘 0 件の記録）
  const h4repro = run(['next', '--state', s.state]).output
  assert.equal(h4repro.subkind, 'machine:repro')
  completeHand(s, h4repro)

  // 次の next で test が passed になり impl の手 1 に進む
  const nextImpl = run(['next', '--state', s.state]).output
  assert.equal(nextImpl.stage, 'impl')
  assert.equal(nextImpl.hand, 1)
  assert.equal(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'passed')

  // impl を完走すると report.disclosures に 2 周目の軽い指摘が開示される
  for (let i = 0; i < 10; i++) {
    const h = i === 0 ? nextImpl : run(['next', '--state', s.state]).output
    completeHand(s, h)
  }
  const done = run(['next', '--state', s.state]).output
  assert.equal(done.stop, 'complete')
  assert.ok(done.report.disclosures.some((d) => d.includes('コメントが簡潔すぎる')), JSON.stringify(done.report.disclosures))
})

// ---------------- 完了条件 #4: 外す段の負例（基準の種類が要る段の保護・照らす先欠落・判断ログと報告先頭） ----------------

test('完了条件 #4: repro・numeric・invariant 基準を持つ goal で test/impl を外した todo を拒み、none のみなら外せる・照らす先欠落も拒む', (t) => {
  for (const kind of ['repro', 'numeric', 'invariant']) {
    const goal = goalContract('gv1', [{ id: 'C1', text: '基準', cites: [{ source: 'request', quote: '機能 A を実装' }], kind }])
    const badTest = expandTodo({ playbookId: 'create', goal, skips: [{ stage: 'test', reason: '不要' }], existingArtifacts: ['spec'] })
    assert.equal(badTest.ok, false, `${kind} で test を外せてはいけない`)
    assert.ok(badTest.problems.some((p) => p.includes('test') && p.includes(kind)))

    const badImpl = expandTodo({ playbookId: 'create', goal, skips: [{ stage: 'impl', reason: '不要' }], existingArtifacts: ['spec'] })
    assert.equal(badImpl.ok, false, `${kind} で impl を外せてはいけない`)
    assert.ok(badImpl.problems.some((p) => p.includes('impl') && p.includes(kind)))
  }

  // none のみなら test/impl を外せる
  const noneGoal = goalContract('gv1', [{ id: 'C1', text: '文書のみ', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'none' }])
  const okNone = expandTodo({
    playbookId: 'create',
    goal: noneGoal,
    skips: [{ stage: 'spec', reason: 'PRD のみ' }, { stage: 'test', reason: 'PRD のみ' }, { stage: 'impl', reason: 'PRD のみ' }],
  })
  assert.equal(okNone.ok, true, JSON.stringify(okNone))

  // 照らす先（spec）が黒板に無いのに spec を外して test を残すと拒否
  const missingBasis = expandTodo({
    playbookId: 'create',
    goal: noneGoal,
    skips: [{ stage: 'prd', reason: '不要' }, { stage: 'spec', reason: '不要' }],
    existingArtifacts: [],
  })
  assert.equal(missingBasis.ok, false)
  assert.ok(missingBasis.problems.some((p) => p.includes('spec')))

  // CLI 経由でも拒否され、通ったときは判断ログ（log.tsv）に記録される
  const s = initPlaybookWithGoal(t, {
    criteria: [{ id: 'C1', text: '不変', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'invariant' }],
  })
  const rejected = run(['expand-todo', '--state', s.state, '--skip', 'test:省きたい'])
  assert.equal(rejected.code, 2)
  const accepted = run(['expand-todo', '--state', s.state, '--skip', 'prd:既存仕様あり', '--skip', 'spec:既存仕様あり'])
  assert.equal(accepted.code, 0)
  const log = readLog(s.state)
  assert.ok(log.some((entry) => entry.decision && entry.decision.includes('prd(既存仕様あり)')), JSON.stringify(log))
})

// ---------------- 完了条件 #5: 証拠不足で停止し復旧後に同じ run で再検証 ----------------

test('完了条件 #5: 必須検査が証拠不足なら blocked（insufficient_evidence）で停止し findings を書かず周に数えず、復旧後に同じ run ID・同じ subject で再検証する', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  completeHand(s, run(['next', '--state', s.state]).output)

  const h2 = run(['next', '--state', s.state]).output
  const runIdBefore = h2.run_id
  const subjectBefore = h2.subject
  assert.equal(h2.hand, 2)
  assert.equal(h2.round, 1)

  // 証拠不足で一時停止
  const blk = run(['record-hand', '--state', s.state, '--insufficient-evidence', '--reason', '検査コマンドが起動不能'])
  assert.equal(blk.code, 0)
  assert.equal(blk.output.stop, 'blocked')
  assert.equal(blk.output.cause, 'insufficient_evidence')
  assert.equal(readFindings(s.state).length, 0, '証拠不足では findings を書かない')

  // 復旧後の next は同じ run ID・同じ round・同じ subject（#1）で未確定の手から再検証する
  const resumed = run(['next', '--state', s.state]).output
  assert.equal(resumed.action, 'hand')
  assert.equal(resumed.run_id, runIdBefore)
  assert.equal(resumed.round, 1)
  assert.equal(resumed.subject, subjectBefore)
})

// ---------------- 完了条件 #6: 検査の後に版が変わったら検証を呼び直す ----------------

test('完了条件 #6: 手 2 確定後に target・basis・check の版が変わると #2 で検証が呼び直され、新 versions の settle で収束する', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // 手 1 確定（designFile を target として登録）
  const h1 = run(['next', '--state', s.state]).output
  completeHand(s, h1, { targetFiles: [s.designFile] })

  // 手 2 機械検査 #1 確定
  const h2m1 = run(['next', '--state', s.state]).output
  assert.equal(h2m1.subject, 'e1:hand2:machine:test_design#1')
  completeHand(s, h2m1)

  // target ファイル（designFile）を書き換える → 次の next は手 2 機械検査を #2 で呼び直す
  writeFileSync(s.designFile, '# Design v2\nU1 implements SPEC-1 (updated)\n')
  const h2m2 = run(['next', '--state', s.state]).output
  assert.equal(h2m2.action, 'hand')
  assert.equal(h2m2.hand, 2)
  assert.equal(h2m2.check, 'test_design')
  assert.equal(h2m2.subject, 'e1:hand2:machine:test_design#2')
  assert.notEqual(h2m2.versions.target, h2m1.versions.target)
  completeHand(s, h2m2)

  // 新 versions で settle した後は design_trace を経て手 2 LLM へ進む（無限ループせず収束）
  const h2llm = toLlm(s)
  assert.equal(h2llm.hand, 2)
  assert.equal(h2llm.method, 'llm')

  // さらに basis（spec.md）を変えると、手 1（basis 変更）から再検証になる
  writeFileSync(s.spec, '# Spec v2\nSPEC-1: add(1, 2) === 3\nSPEC-2: add(0, 0) === 0\n')
  const recheck = run(['next', '--state', s.state]).output
  assert.equal(recheck.hand, 1)
  assert.notEqual(recheck.versions.basis, h1.versions.basis)

  // 純関数でも check 変更・goal 変更の扱いを確認（check 変更は再検証、goal 変更のみは再検証しない）
  const baseV = { goal: 'g1', basis: 'b1', target: 't1', check: 'c1' }
  assert.equal(versionsMatch(baseV, { ...baseV, goal: 'g2' }), true)
  assert.equal(versionsMatch(baseV, { ...baseV, basis: 'b2' }), false)
  assert.equal(versionsMatch(baseV, { ...baseV, target: 't2' }), false)
  assert.equal(versionsMatch(baseV, { ...baseV, check: 'c2' }), false)
})

// ---------------- 完了条件 #7: --audit-phases 削除 ----------------

test('完了条件 #7: --audit-phases は init（mode/playbook）・config のすべてで終了コード 2 で拒否される', (t) => {
  const s = setupEnv(t)
  const r1 = run(['init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), '--audit-phases', 'impl'])
  assert.equal(r1.code, 2)
  const r2 = run(['init', '--state', s.state, '--mode', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--audit-phases', 'impl'])
  assert.equal(r2.code, 2)
  const okInit = run(['init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request)])
  assert.equal(okInit.code, 0)
  const r3 = run(['config', '--state', s.state, '--audit-phases', 'design'])
  assert.equal(r3.code, 2)
})

// ---------------- 完了条件 #8: run の中で goal を照らし直さない（引用元変更は報告で開示） ----------------

test('完了条件 #8: goal 確定後に引用元ファイルを変更しても goal 再照合へ戻らず、報告の disclosures に引用元変化が開示される', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // run 開始後に goal.md を書き換える
  writeFileSync(s.goal, 'G1: 機能 A が動く（追記あり）。\n')

  // next は goal 再照合に戻らず test 段の手 1 を返す（pre_check も無い）
  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.action, 'hand')
  assert.equal(h1.stage, 'test')
  assert.equal(h1.pre_check, undefined)

  // 取消または完走で報告を出すと、disclosures に引用元変化が開示される
  const cancelled = run(['record-hand', '--state', s.state, '--cancel', '--reason', '確認のため終了'])
  assert.equal(cancelled.code, 0)
  assert.ok(
    cancelled.output.report.disclosures.some((d) => d.includes('goal の引用元が run の途中で変わった') && d.includes('goal')),
    JSON.stringify(cancelled.output.report.disclosures),
  )
})

// ---------------- 完了条件 #9（#438 で改めた）: 価値の問いは回答を待たずに自律判断を記録して同じ run が続き、goal が変わらない ----------------
// docs/design/loom-playbook.md「変わるもの」22: 開いた問いで needs_input に止まらず、自律判断で進む。

test('完了条件 #9: 価値の問いは needs_input で止まらず、自律判断を記録して同じ run ID で続行し、回答欄にも goal.json にも書かない', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  const goalBefore = readFileSync(path.join(s.state, 'out', 'goal', 'goal.json'), 'utf8')
  const h1 = run(['next', '--state', s.state]).output
  const runIdBefore = h1.run_id

  // 根拠と選んだ案の無い問いでは止まらない（拒む）。
  const q = run(['record-hand', '--state', s.state, '--question', JSON.stringify({ id: 'val:Q1', reason: '価値の問い', text: 'エラー文言のトーンは？' })])
  assert.equal(q.code, 2)
  assert.match(q.output.error, /--judgment/)

  const j = run(['record-hand', '--state', s.state, '--judgment', JSON.stringify({
    id: 'val:Q1', question: 'エラー文言のトーンは？', step: 'judgment', chosen: '簡潔な技術表現',
    rejected: ['丁寧な説明調'], grounds: ['goal・既存の決定に指定が無い'], assumptions: ['利用者は開発者'], impact: '文言の書き直し',
  })])
  assert.equal(j.code, 0, JSON.stringify(j))
  assert.equal(j.output.stop, undefined)
  assert.equal(j.output.conditional, true)

  const resumed = run(['next', '--state', s.state]).output
  assert.equal(resumed.action, 'hand')
  assert.equal(resumed.run_id, runIdBefore, '同じ run ID で続行する')
  assert.equal(resumed.stage, 'test')
  assert.equal(readFileSync(path.join(s.state, 'out', 'goal', 'goal.json'), 'utf8'), goalBefore, 'goal.json は変わらない')
  const L = JSON.parse(readFileSync(path.join(s.state, 'loom', 'ledger.json'), 'utf8'))
  assert.deepEqual(L.answers, [], '利用者の回答欄に代筆しない')
})

// ---------------- 完了条件 #10: 後の段の層の指摘を持ち越す ----------------

test('完了条件 #10: test 段の検証で impl 層の指摘が出ても test は合格し、impl 段の手 1 の open_findings に持ち越される', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // test 段の手 1〜手 4 機械まで 0 件で通過
  for (let i = 0; i < 7; i++) {
    completeHand(s, run(['next', '--state', s.state]).output)
  }
  // test 段の手 4 LLM で impl 層の指摘（後の段の層）を 1 件出す
  const h4llm = run(['next', '--state', s.state]).output
  assert.equal(h4llm.stage, 'test')
  assert.equal(h4llm.hand, 4)
  completeHand(s, h4llm, {
    findings: [{ id: 'F1', layer: 'impl', severity: 'high', claim: '実装側で 0 除算対策が要る', path: s.implFile, quote: 'export const add = (a, b) => a + b' }],
  })
  // 手 4 の LLM の後の再現の手（P2c。指摘 0 件の記録）
  const h4repro = run(['next', '--state', s.state]).output
  assert.equal(h4repro.subkind, 'machine:repro')
  completeHand(s, h4repro)

  // test 段は impl 層の指摘を合否に数えず passed になり、impl 段の手 1 の open_findings に持ち越される
  const implH1 = run(['next', '--state', s.state]).output
  assert.equal(implH1.action, 'hand')
  assert.equal(implH1.stage, 'impl')
  assert.equal(implH1.hand, 1)
  assert.equal(readTodo(s.state).items.find((i) => i.stage === 'test').state, 'passed')
  assert.equal(implH1.open_findings.length, 1)
  assert.equal(implH1.open_findings[0].layer, 'impl')
  assert.equal(implH1.open_findings[0].claim, '実装側で 0 除算対策が要る')
})

// ---------------- 完了条件 #13: 1 goal 1 黒板で run を分ける ----------------

test('完了条件 #13: 終わる返し後に expand-todo で続けると新 run ID と todo-2.json が作られ周と指摘が 0 から始まり、一時停止再開は同一 run ID のまま', (t) => {
  const s = initPlaybookWithGoal(t)
  const exp1 = run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存'])
  assert.equal(exp1.code, 0)
  const run1Id = exp1.output.run_id
  assert.equal(exp1.output.todo_run, 1)

  // 1. 一時停止（blocked）からの再開は同一 run ID・同一 todo-1.json
  completeHand(s, run(['next', '--state', s.state]).output)
  const h2 = run(['next', '--state', s.state]).output
  assert.equal(run(['record-hand', '--state', s.state, '--insufficient-evidence', '--reason', '一時障害']).output.stop, 'blocked')
  const afterPause = run(['next', '--state', s.state]).output
  assert.equal(afterPause.run_id, run1Id)
  assert.equal(afterPause.todo_run, 1)

  // 2. 2 周目 heavy 指摘で手段を打ち切り、probe で残りの手段を全て飛ばして終わる返し（failed）にする
  assert.equal(afterPause.subject, h2.subject)
  completeHand(s, toLlm(s), { findings: [{ id: 'F1', ...llmFinding('r1 欠陥') }] })
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, toLlm(s), { findings: [{ id: 'F1', ...llmFinding('r2 欠陥') }] })
  const probe = run(['next', '--state', s.state]).output
  assert.equal(probe.hand, 'probe')
  recordProbe(s, probe, { skip: ['simplify:単純化できる範囲が無い', 'alternative:代わりの手が無い', 'redecompose:分け直せない'] })
  const failed = run(['next', '--state', s.state]).output
  assert.equal(failed.stop, 'failed')
  assert.equal(failed.cause, 'means_exhausted')

  // 終わる返し後の next は新しい run を開かず ended: true を返す
  const idle = run(['next', '--state', s.state]).output
  assert.equal(idle.ended, true)
  assert.equal(idle.run_id, run1Id)

  // 3. 終わる返し後に expand-todo で続けると、新しい run ID と todo-2.json が作られ、周も開いている指摘も 0 から始まる
  const exp2 = run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存'])
  assert.equal(exp2.code, 0, JSON.stringify(exp2))
  assert.notEqual(exp2.output.run_id, run1Id, '新しい run ID が発行される')
  assert.equal(exp2.output.todo_run, 2, 'todo-2.json が作成される')

  const r2First = run(['next', '--state', s.state]).output
  assert.equal(r2First.action, 'hand')
  assert.equal(r2First.run_id, exp2.output.run_id)
  assert.equal(r2First.todo_run, 2)
  assert.equal(r2First.round, 1, '新 run では周が 1 から始まる')
  assert.deepEqual(r2First.open_findings, [], '旧 run の指摘は新 run に持ち越されない（I8）')

  // self-loom.json が新 run を指し、旧 run の rows.jsonl は ended のまま保たれる
  const self = readSelfRun(s.state, 'loom')
  assert.equal(self.run_id, exp2.output.run_id)
})


// ---------------- #439: 停滞を検出し probe と代替手段へ切り替える ----------------
// docs/design/loom-playbook.md「手段を変える」と tests/formal/loom-unresolved の遷移列（Start→Fail→Cut、Exhaust→Refill）・変異（retry・reuse・forget・stalepass）を実装で再生する。

const machineFinding = (claim, id = null) => ({ ...(id ? { id } : {}), layer: 'test', severity: 'block', claim, path: null, quote: '' })
// 手 2 の LLM の指摘。反例の鍵は引用なので、主張ごとに引用を変える（同じ引用だと別の主張も同じ反例に数えられる）。
function llmFinding(claim, id = null) {
  return { ...(id ? { id } : {}), layer: 'test', severity: 'block', claim, path: '/docs/design.md', quote: claim }
}
// 手 2 の計算する機械検査を 0 件で確定させ、LLM の手を返す。
function toLlm(s) {
  const h = throughComputed(() => nextOut(s), (x) => completeHand(s, x))
  assert.equal(`${h.hand}:${h.method}`, '2:llm', JSON.stringify(h))
  return h
}
// 周を 1 つ、手 1 → 手 2 の LLM の指摘で終える（手 3 は呼ばれない）。id を渡さない指摘は並びの順に F1… を振る。手 1 の出力を返す。
function failRound(s, findings) {
  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.hand, 1, JSON.stringify(h1))
  completeHand(s, h1)
  completeHand(s, toLlm(s), { findings: findings.map((f, i) => ({ id: `F${i + 1}`, ...f })) })
  return h1
}
function playbookReady(t) {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  return s
}
const nextOut = (s) => run(['next', '--state', s.state]).output

test('#439 A→B→A と ID だけの変化: 手段が変われば同じ反例でも別の状態、同じ手段・前提・版で反例の集合が同じなら ID が変わっても同じ状態として打ち切る', (t) => {
  const s = playbookReady(t)
  // initial: Start→Fail(A)→Start→Fail(B)→Cut（周の上限）
  assert.equal(failRound(s, [llmFinding('A: 境界ケースが欠落')]).means.current, 'initial')
  failRound(s, [llmFinding('B: 例外の型が違う')])
  const p1 = nextOut(s)
  assert.equal(p1.hand, 'probe')
  assert.equal(p1.cut, 'round_limit')
  assert.deepEqual(p1.trial.rounds, [1, 2])
  recordProbe(s, p1, { verdict: 'refuted', summary: '境界は呼び出し側で検査済みという前提' })

  // simplify の周 3 は A に戻り、B も残る。手段・前提が違い、反例の集合 {A,B} も周 1 の {A}・周 2 の {B} と違うので、同じ手段の 2 周目を回す
  const r3 = nextOut(s)
  assert.equal(r3.round, 3)
  assert.equal(r3.means.current, 'simplify')
  assert.equal(r3.means.premise, '境界は呼び出し側で検査済みという前提')
  assert.equal(r3.means.probe, 'refuted')
  completeHand(s, r3)
  completeHand(s, toLlm(s), { findings: [llmFinding('A: 境界ケースが欠落', 'F1'), llmFinding('B: 例外の型が違う', 'F2')] })
  const r4 = nextOut(s)
  assert.equal(r4.hand, 1, '手段が変わっただけの同じ反例も、{A}・{B} の後の {A,B} も同じ状態に数えない')
  assert.equal(r4.round, 4)
  assert.equal(r4.means.current, 'simplify')

  // 周 4 は同じ A・B を ID を入れ替えて返す（A が F2、B が F1）。同じ手段・前提・版・反例の集合なので、ID だけが変わった同じ状態として打ち切る（同じ修正へ戻らない）
  completeHand(s, r4)
  completeHand(s, toLlm(s), { findings: [llmFinding('B: 例外の型が違う', 'F1'), llmFinding('A: 境界ケースが欠落', 'F2')] })
  const p2 = nextOut(s)
  assert.equal(p2.hand, 'probe')
  assert.equal(p2.cut, 'same_state')
  assert.equal(p2.trial.means, 'simplify')
  assert.deepEqual(p2.trial.rounds, [3, 4])
  recordProbe(s, p2)
  const r5 = nextOut(s)
  assert.equal(r5.round, 5)
  assert.equal(r5.means.current, 'alternative', '使った手段へ戻らない（変異 reuse）')
  assert.deepEqual(r5.means.left, ['redecompose'])
})

// 純関数の再生: 同じ手段で 3 周以上を許す上限のもとで、試行の状態の組を 1 つずつ変えたときに打ち切るか（TLC の Sig・Spent と変異 retry）。
function rerun({ prior, current, maxRounds = 4, basis = 'b1', check = 'c1' }) {
  const todo = { schema: 1, playbook: 'create', run: 1, items: [{ stage: 'prd', state: 'skipped', reason: 'r' }, { stage: 'spec', state: 'skipped', reason: 'r' }, { stage: 'test', state: 'in_progress' }, { stage: 'impl', state: 'pending' }], reorders: [] }
  const rows = []
  let seq = 0
  const round = prior.length + 1
  for (let r = 1; r <= round; r++) {
    const p = prior[r - 1]
    const v = { goal: 'g', basis: p ? (p.basis ?? basis) : basis, target: `t${r}`, check: p ? (p.check ?? check) : check }
    rows.push({ seq: ++seq, kind: 'settle', stage: 'test', round: r, subject: 'e1:hand1:design#1', versions: v })
    rows.push({ seq: ++seq, kind: 'settle', stage: 'test', round: r, subject: 'e1:hand2:machine:test_design#1', versions: v })
    if (p) {
      const cx = p.cx.map((c) => counterexampleKey(machineFinding(c)))
      rows.push({ seq: ++seq, kind: 'rework', stage: 'test', round: r, subject: `e1:test:round-${r}`, refs: [...cx.map((k) => `cx:${k}`), `ver:${v.basis}`, `chk:${v.check}`, ...(p.to ? [`means:${p.to}`] : [])] })
      if (p.to) rows.push({ seq: ++seq, kind: 'settle', stage: 'test', round: r, subject: `e1:test:probe:round-${r}`, refs: ['probe:held', `premise:${p.premise ?? 'P'}`] })
    }
  }
  const findings = [...prior.map((p) => p.cx), current].map((cxs, k) => ({
    stage: 'test', file: `findings-1-1-${k + 1}-2-test_design.json`,
    data: { schema: 1, run: 1, entry: 1, round: k + 1, hand: 2, check: 'test_design', method: 'machine', findings: cxs.map((c, i) => ({ id: `F${i + 1}`, ...machineFinding(c) })) },
  }))
  return decidePlaybook({ todo, findings, runRows: rows, currentVersions: { goal: 'g', basis, target: `t${round}`, check }, maxRounds })
}

test('#439 R3 の組（TLC の Sig）: 同じ手段・前提・版で {A}→{B}→{A} は 3 周目で同じ状態として打ち切り、組のどれかが違えば打ち切らない', () => {
  const cut = rerun({ prior: [{ cx: ['A'] }, { cx: ['B'] }], current: ['A'] })
  assert.equal(cut.hand, 'probe', JSON.stringify(cut))
  assert.equal(cut.cut, 'same_state')
  assert.deepEqual(cut.trial.rounds, [1, 2, 3])

  // 変異 retry の反例に当たらない組: どれも同じ状態でないので、上限 4 の 3 周目は次の周へ進む
  const cases = {
    '{A}・{B} の後の {A,B}': rerun({ prior: [{ cx: ['A'] }, { cx: ['B'] }], current: ['A', 'B'] }),
    '照らす先の版だけが違う': rerun({ prior: [{ cx: ['A'], basis: 'b0' }, { cx: ['B'] }], current: ['A'] }),
    '検査条件の版だけが違う': rerun({ prior: [{ cx: ['A'], check: 'c0' }, { cx: ['B'] }], current: ['A'] }),
    '手段だけが違う（initial の {A} の後の simplify の {A}）': rerun({ prior: [{ cx: ['A'], to: 'simplify' }, { cx: ['B'] }], current: ['A'] }),
  }
  for (const [name, d] of Object.entries(cases)) {
    assert.equal(d.action, 'round_end', `${name}: ${JSON.stringify(d)}`)
    assert.equal(d.outcome, 'rework', name)
  }
  // 前提だけが違う: 同じ simplify でも、移る根拠にした probe の前提が違えば別の状態
  const a = trialState({ stage: 'test', entry: 1, means: 'simplify', premise: 'P', ver: 'b1', chk: ['c1'], cx: ['k'] })
  assert.notEqual(a, trialState({ stage: 'test', entry: 1, means: 'simplify', premise: 'Q', ver: 'b1', chk: ['c1'], cx: ['k'] }))
  assert.equal(a, trialState({ stage: 'test', entry: 1, means: 'simplify', premise: 'P', ver: 'b1', chk: ['c1', 'c1'], cx: ['k', 'k'] }), '集合として比べる')
})

test('#439 手段を使い切ると未達（failed・means_exhausted）で終わり、retro を呼ばず、status と報告がスキーマを通る', (t) => {
  const s = playbookReady(t)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  recordProbe(s, nextOut(s), { skip: ['alternative:代わりの実装経路が無い'] })
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  const p2 = nextOut(s)
  assert.equal(p2.hand, 'probe')
  assert.deepEqual(p2.means.left, ['redecompose'], '飛ばした手段は残りに入らない')
  recordProbe(s, p2)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  recordProbe(s, nextOut(s))

  const end = run(['next', '--state', s.state])
  assert.equal(end.code, 0, JSON.stringify(end))
  assert.equal(end.output.stop, 'failed')
  assert.equal(end.output.cause, 'means_exhausted')
  assert.ok(end.output.reasons.some((r) => r.includes('initial・simplify・redecompose') && r.includes('alternative（代わりの実装経路が無い）')), JSON.stringify(end.output.reasons))
  assert.equal(end.output.report.actions[0].kind, 'failed')
  assert.ok(!end.output.report.actions.some((a) => a.kind === 'retro'))
  assert.ok(!readSelfRun(s.state, 'loom').run.rows.some((r) => typeof r.subject === 'string' && r.subject.startsWith('call:retro:')))
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, readContract(s.state, KIND.LOOM_STATUS)), [])
  assert.deepEqual(check(REPORT_SCHEMA, end.output.report), [])
})

test('#439 probe の手: loom が書いた問いを probe の CLI が受理し、手順・束・予算の上限を返す', async (t) => {
  const s = playbookReady(t)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  const p = nextOut(s)
  assert.equal(p.hand, 'probe')
  assert.match(p.probe.bundle_id, /^[a-z0-9_-]+$/)
  assert.equal(p.probe.answer_file, `out/probe/answer-${p.probe.bundle_id}.json`)
  assert.ok(p.probe.steps[0].includes('init') && p.probe.steps[0].includes(p.probe.query_file))
  assert.ok(p.probe.max_agents_total >= 1)
  // 同じ手を続けて受け取り直しても束は変わらない（結果の出ていない試行の再開は再試行に数えない）
  assert.equal(nextOut(s).probe.bundle_id, p.probe.bundle_id)
  const { main: probeMain } = await import('../plugins/loom/skills/probe/scripts/probe-cli.mjs')
  const init = probeMain(['init', '--state', s.state, '--query', p.probe.query_file, '--max-agents-total', String(p.probe.max_agents_total)])
  assert.equal(init.code, 0, JSON.stringify(init))
  assert.equal(init.output.bundle_id, p.probe.bundle_id)
  const step = probeMain(['next', '--state', s.state])
  assert.equal(step.code, 0, JSON.stringify(step))
  assert.equal(step.output.step, 'exam', '問いは意図を持つので計画役を呼ばず判定から始まる')
})

test('#439 record-hand --hand probe: 未実行・役を起動しない・古い版・別の束・独立した確認の無い・判定不能・観測の無い・誤った結果の probe と、再利用を拒む', (t) => {
  const s = playbookReady(t)
  const bare = run(['record-hand', '--state', s.state, '--stage', 'test', '--hand', 'probe'])
  assert.notEqual(bare.code, 0, 'next が返していない probe は記録できない')
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  // 束を出す前に、同じ stateDir で別の probe が complete で終わっている（その結果を流用させない）
  writeChildContract(s.state, 'probe', 'status.json', { schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['r'] }, questions: [], pending: null, events: [], calls: [], agents_total: 2, unseen: [] })
  const p = nextOut(s)
  const rec = (extra = []) => run(recordProbeArgv(s, p, extra))
  const rejects = (why, extra = [], re = null) => {
    const r = rec(extra)
    assert.notEqual(r.code, 0, `${why}: ${JSON.stringify(r)}`)
    if (re) assert.match(String(r.output.error), re, `${why}: ${r.output.error}`)
    return r
  }

  rejects('probe を流していない（前の probe の complete の流用）', [], /probe が流れていない/)
  runProbeChild(s, p, { status: 'limit' })
  rejects('probe が上限で止まった', [], /complete で終わっていない（limit）/)
  runProbeChild(s, p, { cycle: 0 })
  rejects('束を出した後に probe が流れていない', [], /probe が流れていない/)
  runProbeChild(s, p, { bundle: 'loom-test-e1-r1-000000000000' })
  rejects('別の束の答え', [], /答え .* が無い/)
  // record-hand が拒む答えは、next も同じ理由で retry にする（complete と案内すると、拒まれる record-hand へ戻り続ける）
  const unusable = [
    ['役を起動していない（予算を使わない）', { agents: 0 }, /役を起動していない/],
    ['別モデルの確認が同意しない', { confirm: 'disagree' }, /同意していない（disagree）/],
    ['確認が無い', { confirm: null }, /確認なし/],
    ['判定不能', { undecided: true }, /undecided/],
    ['対象に固有の観測でない', { quote: '対象のどこにも無い文 9876543210' }, /逐語で無い/],
    ['観測の引用が無い', { quote: '' }, /引用（quote）が無い/],
    ['前提が無い', { summary: '' }, /前提（summary）が無い/],
    ['閉集合の外の判定', { verdict: 'maybe' }, /refuted か held/],
  ]
  const mismatched = []
  for (const [why, child, re] of unusable) {
    runProbeChild(s, p, child)
    rejects(why, [], re)
    const { phase, steps } = nextOut(s).probe
    if (phase !== 'retry' || !re.test(steps.join('\n'))) mismatched.push(`${why}: phase=${phase} 理由が steps に${re.test(steps.join('\n')) ? '在る' : '無い'}`)
  }
  assert.deepEqual(mismatched, [])
  runProbeChild(s, p, { verdict: 'held' })
  assert.equal(nextOut(s).probe.phase, 'complete')
  rejects('呼び手の申告が答えと違う', ['--probe-result', 'refuted'], /答え（held）と違う/)
  rejects('使った手段は飛ばせない', ['--skip-means', 'initial:使った'], /--skip-means の手段は/)
  rejects('理由の無い飛ばし', ['--skip-means', 'simplify'], /理由を残す/)
  rejects('未知の手段', ['--skip-means', 'unknown:x'], /--skip-means の手段は/)

  // 古い版: probe を流した後に照らす先（spec）を書き換えると、その答えは今の版の束でない
  const specBefore = readFileSync(s.spec, 'utf8')
  writeFileSync(s.spec, `${specBefore}\n追記した仕様\n`)
  rejects('probe を始めた後に照らす先の版が変わった', [], /版が変わった/)
  writeFileSync(s.spec, specBefore)

  const ok = rec(['--probe-result', 'held'])
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(ok.output.probe, 'held')
  assert.equal(ok.output.premise, '前の試行は同じ設計の前提に依る')
  const row = readSelfRun(s.state, 'loom').run.rows.filter((r) => r.kind === 'settle' && r.subject === p.subject).at(-1)
  assert.ok(row.refs.includes(`bundle:${p.probe.bundle_id}`))
  assert.ok(row.refs.some((r) => r.startsWith(`evidence:out/probe/answer-${p.probe.bundle_id}.json#`)))
  assert.ok(row.refs.includes('confirm:agree'))
  rejects('確定した probe の再記録（再利用）', [], /probe の手が無い/)
})

test('#439 record-hand --hand probe: 整数でない --entry は、手 1〜4 と同じく entry が定まらない理由で拒む', (t) => {
  const s = playbookReady(t)
  const r = run(['record-hand', '--state', s.state, '--stage', 'test', '--entry', 'abc', '--round', '1', '--hand', 'probe'])
  assert.notEqual(r.code, 0)
  assert.match(String(r.output.error), /段 test の entry が定まらない/)
})

test('#439 別の周の probe の答えを流用できない（束は段・入り・周・開始の行・版に結ぶ）', (t) => {
  const s = playbookReady(t)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  const p1 = nextOut(s)
  recordProbe(s, p1)
  failRound(s, [llmFinding('C')])
  failRound(s, [llmFinding('D')])
  const p2 = nextOut(s)
  assert.equal(p2.hand, 'probe')
  assert.notEqual(p2.probe.bundle_id, p1.probe.bundle_id)
  // 前の周の束の答えだけがあり、probe も新しく流れていない
  assert.notEqual(run(recordProbeArgv(s, p2)).code, 0)
  // probe を流し直しても、前の周の束の答えを書いただけでは受けない
  runProbeChild(s, p2, { bundle: p1.probe.bundle_id })
  assert.notEqual(run(recordProbeArgv(s, p2)).code, 0)
})

test('#439 予算（W_Refilled・変異 forget）: probe の手で予算が切れると再開点つきの limit で止まり、probe の起動数を合計に数え、上限を足すと同じ probe の手・束・試行履歴から続く', (t) => {
  const s = playbookReady(t)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  const p = nextOut(s)
  assert.equal(p.hand, 'probe')
  const before = p.agents_total ?? run(['status', '--state', s.state]).output.agents_total

  // probe の子が起動した役は loom の起動数に入る（手段の切り替えも同じ予算を使う）
  runProbeChild(s, p, { agents: 3, status: 'limit' })
  const status = run(['status', '--state', s.state]).output
  assert.equal(status.agents_total, (before ?? 0) + 3, JSON.stringify(status))

  // Exhaust: 上限を今の起動数にすると、probe の手を再開点にして止まる（未完了。手段の履歴と周を戻さない）
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', String(status.agents_total)]).code, 0)
  const lim = run(['next', '--state', s.state])
  assert.equal(lim.code, 0, JSON.stringify(lim))
  assert.equal(lim.output.stop, 'limit')
  assert.deepEqual({ hand: lim.output.resume.hand, subject: lim.output.resume.subject, round: lim.output.resume.round }, { hand: 'probe', subject: p.subject, round: p.round })
  assert.deepEqual(lim.output.resume.means, p.means)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, readContract(s.state, KIND.LOOM_STATUS)), [])
  // 上限で止まった probe の答えは記録しない
  assert.notEqual(run(recordProbeArgv(s, p)).code, 0)

  // Refill: 上限を足すと、同じ probe の手・束から続く
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '100']).code, 0)
  const again = nextOut(s)
  assert.equal(again.hand, 'probe')
  assert.equal(again.subject, p.subject)
  assert.equal(again.probe.bundle_id, p.probe.bundle_id)
  assert.deepEqual(again.trial, p.trial)
  recordProbe(s, again)
  const after = nextOut(s)
  assert.equal(after.means.current, 'simplify')
  assert.deepEqual(after.means.used, ['initial', 'simplify'])
})

test('#439 中断（blocked）からの再開: 手段と試行の履歴が戻らず、同じ手から続く', (t) => {
  const s = playbookReady(t)
  failRound(s, [llmFinding('A')])
  failRound(s, [llmFinding('B')])
  recordProbe(s, nextOut(s), { verdict: 'refuted', summary: '前提 P' })
  const before = nextOut(s)
  assert.equal(before.means.current, 'simplify')
  assert.equal(run(['record-hand', '--state', s.state, '--insufficient-evidence', '--reason', '一時障害']).output.stop, 'blocked')
  const resumed = nextOut(s)
  assert.equal(resumed.subject, before.subject)
  assert.equal(resumed.round, before.round)
  assert.deepEqual(resumed.means, before.means)
})

test('#439 counterexampleKey: 引用のある指摘は id と文面の言い換えで変わらず、照らす先の引用で変わる', () => {
  const a = { id: 'F1', layer: 'test', severity: 'high', claim: '境界が欠落', path: '/x.mjs', quote: 'assert(1)' }
  assert.equal(counterexampleKey(a), counterexampleKey({ ...a, id: 'F7', claim: '境界ケースが抜けている' }))
  assert.notEqual(counterexampleKey(a), counterexampleKey({ ...a, quote: 'assert(2)' }))
  assert.notEqual(counterexampleKey(a), counterexampleKey({ ...a, layer: 'impl' }))
  assert.deepEqual(MEANS, ['initial', 'simplify', 'alternative', 'redecompose'])
})

// 印のある仕様は test の手 2 の design_trace も止めるので、impl の検査だけを見るテストは test の段も外す（test の側は loom-test-stage-trace.test.mjs が見る）。
function expandImplOnly(s) {
  const r = run(['expand-todo', '--state', s.state, ...['prd', 'spec', 'test'].flatMap((x) => ['--skip', `${x}:既存`])])
  assert.equal(r.code, 0, JSON.stringify(r))
}
function driveToDesignTrace(s, implTargets) {
  for (let i = 0; i < 40; i++) {
    const h = run(['next', '--state', s.state]).output
    if (h.stage === 'impl' && h.check === 'design_trace') return h
    completeHand(s, h, { targetFiles: h.hand === 1 ? (h.stage === 'impl' ? implTargets : [s.designFile]) : (h.hand === 3 ? [s.testFile] : null) })
  }
  throw new Error('impl の design_trace に到達しない')
}

// ---------------- #441: impl の手 2 の design_trace は loom が仕様と trace と証拠から計算する ----------------
test('#441 CLI: 印のある仕様 ID に証拠が無ければ design_trace が design 層の block 指摘で手 1 に戻し、差し戻しの単位を rework に出し、--findings-file を拒む', async (t) => {
  const s = initPlaybookWithGoal(t)
  // run の設計は design skill の実物が書いた out/design/（design.json と添付）を run の黒板に置く。
  const ds = setupDesign(t)
  assert.equal((await ds.drive({})).stop.stop, 'complete')
  cpSync(path.join(ds.state, 'out', 'design'), path.join(s.state, 'out', 'design'), { recursive: true })
  const u1 = JSON.parse(readFileSync(path.join(s.state, 'out', 'design', 'design.json'), 'utf8')).units.find((u) => u.id === 'U1')
  writeFileSync(s.spec, '# Spec\n- SPEC-1 [不変条件] add(1, 2) === 3\n')
  const trace = writeJsonFile(s.dir, 'trace.json', { schema: 'loom.design_trace/1', rows: [{ spec_id: 'SPEC-1', unit: 'U1', property: 'p1', evidence: 'fm-none', design_hash: u1.design_hash }] })
  expandImplOnly(s)
  const h = driveToDesignTrace(s, [s.designFile, trace])
  const rej = run(['record-hand', '--state', s.state, '--stage', 'impl', '--entry', String(h.entry), '--round', String(h.round), '--hand', '2', '--subkind', h.subkind, '--check', 'design_trace', '--method', 'machine', '--findings-file', writeJsonFile(s.dir, 'empty.json', [])])
  assert.notEqual(rej.code, 0)
  assert.match(rej.output.error, /design_trace の指摘は loom が対象と証拠から計算する/)
  const rec = completeHand(s, h)
  assert.deepEqual(rec.output.design_trace.required, ['SPEC-1'])
  assert.ok(rec.output.design_trace.findings >= 1)
  assert.deepEqual(rec.output.design_trace.rework.units, ['U1'])
  assert.equal(rec.output.design_trace.rework.arch, false)
  const back = run(['next', '--state', s.state]).output
  assert.equal(back.stage, 'impl')
  assert.equal(back.hand, 1)
  assert.equal(back.round, 2)
  assert.ok(JSON.stringify(back.open_findings).includes('state dir が無い'), JSON.stringify(back.open_findings))
})

// ---------------- #460: 読めない印の開示（印のある行を宣言として読めないまま「対象無し」にしない） ----------------
const NONE_NOTE = /design_trace）は対象無し/
const MARK_CASES = [
  { name: '読めない印だけ', lines: ['| SP-PAY-001 | [不変条件] |'], required: [], unread: 2, none: false },
  { name: '読めた印と混在', lines: ['- SPEC-1 [不変条件] add(1, 2) === 3', '**SP-PAY-001** [不変条件]'], required: ['SPEC-1'], unread: 3, none: false },
  { name: '印が 0 件', lines: ['- SPEC-1 add(1, 2) === 3'], required: [], unread: null, none: true },
]
for (const c of MARK_CASES) {
  test(`#460 record-hand の notes: ${c.name}`, (t) => {
    const s = initPlaybookWithGoal(t)
    writeFileSync(s.spec, `# Spec\n${c.lines.join('\n')}\n`)
    expandImplOnly(s)
    const h = driveToDesignTrace(s, [s.designFile])
    const rec = completeHand(s, h)
    assert.deepEqual(rec.output.design_trace.required, c.required)
    // 読めない印は合否を変えない（指摘は読めた ID の分だけ）。
    assert.equal(rec.output.design_trace.findings, c.required.length)
    const notes = readContract(s.state, KIND.LOOM_STATUS).notes
    const unread = notes.filter((n) => n.includes(s.spec))
    assert.equal(unread.length, c.unread === null ? 0 : 1, JSON.stringify(notes))
    if (c.unread !== null) {
      assert.match(unread[0], /未検査/)
      // 受ける形の案内（仕様の行の引用には無い印の種類まで載る）。
      for (const k of ['状態遷移', '組み合わせ', '不変条件']) assert.ok(unread[0].includes(k), unread[0])
      assert.match(unread[0].replaceAll(s.spec, ''), new RegExp(`(?<![\\d-])${c.unread}(?!\\d)`))
    }
    assert.equal(notes.some((n) => NONE_NOTE.test(n)), c.none, JSON.stringify(notes))
  })
}
