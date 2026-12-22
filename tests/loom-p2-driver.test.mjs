// Issue #413（loom P2）の共通段 driver・playbook・todo 展開・版照合・複数 run の自動テスト。
// 完了条件 #1〜#10, #13、実装後テスト失敗の層規則（#2c）、および正本 create playbook の縦通し fixture を検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  applyRoundEnd, decidePlaybook, expandTodo, handSubject, resolveTestFailureFinding, versionsMatch,
} from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { verifiedGoal } from './helpers/goal-inputs.mjs'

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
    '--request', s.request, '--goal', s.goal,
    ...(skipSpec ? [] : ['--spec', s.spec]),
    '--layer-files', JSON.stringify(layerFiles),
    ...extraInit,
  ])
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(s.state, 'goal', 'goal.json', goalContract('gv1', criteria))
  writeChildContract(s.state, 'goal', 'status.json', goalStatusContract('gv1', { request: s.request, goal: s.goal }))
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
      })
    }
  }
  const ff = (h.hand === 2 || h.hand === 4) && viaLoom(h)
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
    'test:h2:llm:audit',
    'test:h3:generate',
    'test:h4:machine:test_ownership',
    'test:h4:machine:before',
    'test:h4:llm:audit',
    'test:h4:machine:repro',
    'impl:h1:design',
    'impl:h2:machine:design_spec',
    'impl:h2:llm:audit',
    'impl:h3:generate',
    'impl:h4:machine:impl_ownership',
    'impl:h4:machine:impl_tests',
    'impl:h4:llm:audit',
    'impl:h4:machine:repro',
  ])
})

// ---------------- 完了条件 #2: 指摘を設計へ戻す・機械失敗時は LLM 非呼出・実装後テスト失敗の層規則 ----------------

test('完了条件 #2(a)(b): 機械検査失敗時は LLM を呼ばずに手 1 へ戻り、手 2 の指摘あり周は手 3 を呼ばず open_findings を持って 2 周目手 1 に入る', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1（設計）→ 手 2 機械検査（test_design）で指摘 1 件
  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.stage, 'test')
  assert.equal(h1.hand, 1)
  assert.equal(h1.round, 1)
  completeHand(s, h1)

  const h2m = run(['next', '--state', s.state]).output
  assert.equal(h2m.hand, 2)
  assert.equal(h2m.method, 'machine')
  assert.equal(h2m.check, 'test_design')
  completeHand(s, h2m, {
    findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: 'SPEC-1 の境界ケースが欠落', path: null, quote: '' }],
  })

  // 機械検査が落ちたため、手 2 LLM（audit）も手 3（generate）も呼ばれず、round 2 の手 1 に戻る
  const r2h1 = run(['next', '--state', s.state]).output
  assert.equal(r2h1.action, 'hand')
  assert.equal(r2h1.stage, 'test')
  assert.equal(r2h1.round, 2)
  assert.equal(r2h1.hand, 1)
  assert.equal(r2h1.open_findings.length, 1)
  assert.equal(r2h1.open_findings[0].claim, 'SPEC-1 の境界ケースが欠落')
})

test('完了条件 #2(c): 実装後にテストが落ちたときの層規則 — 機械検査(full)は既定 impl、LLM は layer_files.test の逐語引用があるときのみ test 層として upstream_finding', (t) => {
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

  // 4. 結合確認: impl 段の手 4 LLM で test 層の引用指摘が出ると、前の段の欠陥（upstream_finding）で終わる返しになる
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
    { seq: 3, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand2:llm:audit#1', versions: v },
    { seq: 4, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand3:generate#1', versions: v },
    { seq: 5, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:impl_ownership#1', versions: v },
    { seq: 6, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:impl_tests#1', versions: v },
    { seq: 7, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:llm:audit#1', versions: v },
    // 手 4 の LLM の後の再現の手（P2c）
    { seq: 8, kind: 'settle', stage: 'impl', round: 1, subject: 'e1:hand4:machine:repro#1', versions: v },
  ]
  // 確定した検査の手は、指摘が無くても空の記録を持つ（記録の無い手は証拠不足で止まる）。
  const empty = (hand, check, method) => ({ stage: 'impl', file: `findings-1-1-1-${hand}-${check}.json`, data: { schema: 1, run: 1, entry: 1, round: 1, hand, check, method, findings: [] } })
  const findings = [
    empty(2, 'design_spec', 'machine'),
    empty(2, 'llm', 'llm'),
    empty(4, 'impl_ownership', 'machine'),
    empty(4, 'impl_tests', 'machine'),
    empty(4, 'repro', 'machine'),
    {
      stage: 'impl',
      file: 'findings-1-1-1-4-llm.json',
      data: { schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', method: 'llm', findings: [testLayerFinding] },
    },
  ]
  const d = decidePlaybook({ todo, findings, runRows: rows, currentVersions: v })
  assert.equal(d.action, 'round_end')
  assert.equal(d.outcome, 'stop')
  assert.equal(d.stop, 'failed')
  assert.equal(d.cause, 'upstream_finding')
  assert.equal(d.after_round.from, 'test')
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

test('完了条件 #3(a): 2 周目が block/high 指摘で終わると stop: failed（stage_round_limit）で終わる返しになりスキーマを通る', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1 → 手 2 機械で block 指摘 → Round 2 へ
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, run(['next', '--state', s.state]).output, {
    findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: '欠陥 1', path: null, quote: '' }],
  })

  // Round 2: 手 1 → 手 2 機械で再び block 指摘 → 2 周目上限で failed
  const r2h1 = run(['next', '--state', s.state]).output
  assert.equal(r2h1.round, 2)
  completeHand(s, r2h1)
  const r2h2 = run(['next', '--state', s.state]).output
  assert.equal(r2h2.round, 2)
  completeHand(s, r2h2, {
    findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: '欠陥 2', path: null, quote: '' }],
  })

  const end = run(['next', '--state', s.state])
  assert.equal(end.code, 0, JSON.stringify(end))
  assert.equal(end.output.stop, 'failed')
  assert.equal(end.output.cause, 'stage_round_limit')
  assert.equal(end.output.report.stop, 'failed')
  assert.equal(end.output.report.actions[0].kind, 'failed')
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
  assert.deepEqual(check(REPORT_SCHEMA, end.output.report), [])
})

test('完了条件 #3(b): 2 周目が medium/low の軽い指摘のみなら disclosures に開示して段が passed になる', (t) => {
  const s = initPlaybookWithGoal(t)
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)

  // Round 1: 手 1 → 手 2 機械（0 件）→ 手 2 LLM（medium 指摘）→ 1 周目は重さにかかわらず回し直し
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, run(['next', '--state', s.state]).output, {
    findings: [{ id: 'F1', layer: 'test', severity: 'medium', claim: '命名がやや分かりにくい', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }],
  })

  // Round 2: 手 1 → 手 2 機械(0) → 手 2 LLM(0) → 手 3 → 手 4 機械(0, 0) → 手 4 LLM（low のみ）→ 開示して合格
  for (let i = 0; i < 6; i++) {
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
  for (let i = 0; i < 8; i++) {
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

  // 新 versions で settle した後は手 2 LLM へ進む（無限ループせず収束）
  const h2llm = run(['next', '--state', s.state]).output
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
  const r1 = run(['init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--audit-phases', 'impl'])
  assert.equal(r1.code, 2)
  const r2 = run(['init', '--state', s.state, '--mode', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, '--audit-phases', 'impl'])
  assert.equal(r2.code, 2)
  const okInit = run(['init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal])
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
  for (let i = 0; i < 6; i++) {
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

  // 2. 2 周目 heavy 指摘で終わる返し（failed）にする
  completeHand(s, afterPause, { findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: 'r1 欠陥', path: null, quote: '' }] })
  completeHand(s, run(['next', '--state', s.state]).output)
  completeHand(s, run(['next', '--state', s.state]).output, { findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: 'r2 欠陥', path: null, quote: '' }] })
  const failed = run(['next', '--state', s.state]).output
  assert.equal(failed.stop, 'failed')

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
