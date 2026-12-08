// S9 loom router の通しテスト（create・update・review、差し戻しと周の上限、受理の判定、起動数の上限、
// 判断ログ、description の競合解消、INV-5 依存の向き）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, openLedger, readContract, readLog } from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { classifyFindings, totalAgents } from '../.agents/skills/loom/scripts/loom-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SKILLS_ROOT = path.join(ROOT, '.agents', 'skills')
const LOOM_NAMES = ['loom', 'ledger', 'goal', 'design', 'test', 'implement', 'verify', 'audit', 'probe', 'retro', 'locate']

function tmp(t, prefix = 'loom-router-') {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

function setupEnv(t) {
  const root = tmp(t)
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  const docs = path.join(root, 'docs')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  mkdirSync(docs, { recursive: true })
  const request = path.join(docs, 'request.md')
  const goal = path.join(docs, 'goal.md')
  const target = path.join(repo, 'app.mjs')
  writeFileSync(request, '機能 A を実装してテストを通す。\n')
  writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  writeFileSync(target, 'export const a = 1\n')
  return { root, repo, state, request, goal, target }
}

// テスト用の子スキル契約ライター（実物の兄弟スキルは呼ばず、ledger スキーマ準拠の契約を書き出す）。
function writeChildContract(state, owner, file, data) {
  const f = path.join(state, 'out', owner, file)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(data, null, 1))
}

function baseStatus(extra = {}) {
  return {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: ['完了'] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 1,
    unseen: [],
    ...extra,
  }
}

function goalContract(version = 'gv1', extra = {}) {
  return {
    schema: 1,
    text: '機能 A を実装する',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [],
    constraints: [],
    decisions: [],
    sources: { request: '/req.md', decisions: null, spec: null },
    version,
    unmet: [],
    ...extra,
  }
}

function designContract(goalVersion = 'gv1', version = 'dv1', repo = '/repo') {
  return {
    schema: 1,
    goal_version: goalVersion,
    version,
    link_pattern: 'U\\d+',
    arch_file: path.join(repo, '_architecture.md'),
    files: [path.join(repo, '_architecture.md'), path.join(repo, 'U1.md')],
    units: [{
      id: 'U1',
      kind: 'code',
      title: '機能 A',
      responsibility: '機能 A の処理',
      paths: ['app.mjs'],
      tests: ['app.test.mjs'],
      test_uses: [],
      depends_on: [],
      covers: ['G1'],
      design_hash: `dh-${version}`,
      file: path.join(repo, 'U1.md'),
      rounds: 0,
    }],
    contracts: [],
    copies: [],
  }
}

function auditContract(phase, goalVersion = 'gv1', { confirmed = [], unverifiable = [], groups = [], questions = [], cycle = 1, agents = 2, stop = 'complete', unseen = [] } = {}) {
  return baseStatus({
    cycle,
    agents_total: agents,
    stopped: stop ? { stop, reasons: [stop] } : null,
    questions,
    unseen,
    phase,
    goal_version: goalVersion,
    units: [],
    context: [],
    coverage: { total: 1, seen: 1, disclosed: 0, unseen: unseen.length, ratio: unseen.length ? 0 : 1 },
    skip: [],
    full_review: { read: [], unread: [], state: 'read', reason: null, cause: null },
    findings: { verdict_counts: [], layer_counts: [], confirmed, unverifiable },
    references: [],
    groups,
    intents: [],
    undecided: [],
    phases: [],
    saturation: [],
    calibration: null,
    metrics: { reads_new: 1, reads_carried: 0, role_agents: [] },
  })
}

function finding({ id = 'F1', claim = '欠陥あり', layer = '設計', claim_kind = 'doc_mismatch', evidence_level = 2, unverified = false } = {}) {
  return {
    id,
    ids: [id],
    verdict: 'confirmed',
    claim,
    quote: '引用文',
    layer,
    obligation: 'G1',
    severity: 'HIGH',
    confidence: 'high',
    origin: 'file',
    provenance: null,
    paths: ['app.mjs'],
    groups: [],
    claim_kind,
    evidence_level,
    unverified,
    restored: false,
    dropped: false,
  }
}

function verifyContract({ mode = 'full', passed = true, e2e = 'passed', repro = [], cycle = 1, agents = 1 } = {}) {
  return baseStatus({
    cycle,
    agents_total: agents,
    mode,
    impl_key: 'ik1',
    checks: { passed, key: 'ik1', results: [{ id: 'C1', argv: ['node', '-v'], code: passed ? 0 : 1, log: 'checks/C1.log' }] },
    e2e: { outcome: e2e, key: 'ik1', summary: e2e, evidence: [] },
    repro,
  })
}

function routesContract(routes = [], { human = [], notes = [], cycle = 1 } = {}) {
  return { schema: 1, cycle, routes, human, notes }
}

function run(argv) {
  return loomMain(argv)
}

test('create: goal → design → audit(design) → test → implement → verify(full) → audit(impl) → complete と判断ログ', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  const rInit = run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--check', '["node","-v"]'])
  assert.equal(rInit.code, 0, JSON.stringify(rInit))
  assert.equal(rInit.output.mode, 'create')

  // 判断ログに mode 選択が記録されている
  const logs = readLog(state)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].kind, 'mode')

  // 1. goal
  let n = run(['next', '--state', state])
  assert.equal(n.code, 0)
  assert.equal(n.output.action, 'call')
  assert.equal(n.output.skill, 'goal')
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))

  // 2. design
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'design')
  assert.equal(n.output.mode, 'create')
  assert.deepEqual(n.output.pre_check, { skill: 'goal', command: 'next' })
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus())

  // 3. audit(design)
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'design')
  assert.equal(n.output.repo, repo)
  assert.deepEqual(n.output.pre_check, { skill: 'goal', command: 'next' })
  assert.ok(n.output.lenses_file.endsWith('lenses-design.json'))
  // 同じ段・同じ枠の phase.json がある途中で next を呼ぶと reframe でなく next を返す
  writeChildContract(state, 'audit', 'phase.json', { schema: 1, phase: 'design', frame_sig: 'sig1', phase_start: { cycle: 1, agents: 0, events: 0, reframes: 0 } })
  const nCont = run(['next', '--state', state])
  assert.equal(nCont.output.skill, 'audit')
  assert.equal(nCont.output.command, 'next')
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))

  // 4. test
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'test')
  writeChildContract(state, 'test', 'status.json', baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: [{ path: 'app.test.mjs', hash: 'th1' }], rounds: 0 }],
  }))

  // 5. implement
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement')
  writeChildContract(state, 'implement', 'status.json', baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', impl_for: 'dh-dv1', impl_hash: [{ path: 'app.mjs', hash: 'ih1' }], rounds: 0 }],
  }))

  // 6. verify(full)
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'full')
  writeChildContract(state, 'verify', 'status.json', verifyContract())

  // 7. audit(impl)
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'impl')
  writeChildContract(state, 'audit', 'status-impl.json', auditContract('impl', 'gv1'))

  // 8. complete
  n = run(['next', '--state', state])
  assert.equal(n.code, 0)
  assert.equal(n.output.stop, 'complete')

  // out/loom/status.json がスキーマ準拠で読める（audit は 1 台帳の累積のため最大値 2 で数える）
  const loomStatus = readContract(state, KIND.LOOM_STATUS)
  assert.equal(loomStatus.mode, 'create')
  assert.equal(loomStatus.stopped.stop, 'complete')
  assert.equal(loomStatus.agents_total, 7, 'goal(1)+design(1)+test(1)+impl(1)+verify(1)+audit最大(2)=7')
  assert.ok(loomStatus.skills.some((s) => s.name === 'goal'))
  assert.ok(loomStatus.skills.some((s) => s.name === 'audit:impl'))
})

test('create: 設計レビュー欠陥 → retro → design rework → 再設計 → 再検査 → complete', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  // audit(design) が doc_mismatch (level 2) の必須欠陥を返す
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1', { confirmed: [finding({ id: 'F1', layer: '設計', claim_kind: 'doc_mismatch', evidence_level: 2 })] }))

  // retro 呼び出し指示
  let n = run(['next', '--state', state])
  assert.equal(n.output.action, 'call')
  assert.equal(n.output.skill, 'retro')
  assert.ok(n.output.units_file.endsWith('retro-units.json'))

  // retro が unit_design U1 への差し戻しを返す
  writeChildContract(state, 'retro', 'status.json', baseStatus())
  writeChildContract(state, 'retro', 'routes.json', routesContract([
    { event_id: 'E1', layer: '設計', target: 'unit_design', unit: 'U1', cause: '境界仕様が不足', basis: ['F1'], premise_refuted: false },
  ]))

  // next が design rework を返す（cycle が 2 に上がる）
  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'rework')
  assert.equal(n.output.skill, 'design')
  assert.equal(n.output.cycle, 2)
  const payload = JSON.parse(readFileSync(n.output.file, 'utf8'))
  assert.deepEqual(payload.units, ['U1'])

  // 未照合の Goal があっても、保留中の差し戻しの処理順は維持する。
  writeChildContract(state, 'goal', 'status.json', baseStatus())
  assert.equal(run(['next', '--state', state]).output.action, 'rework')
  assert.equal(run(['mark-reworked', '--state', state, '--skill', 'design']).code, 0)
  assert.equal(run(['next', '--state', state]).output.skill, 'goal')
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  // design が新しい版 dv2 になり、audit(design) が旧指紋のままなので再検査が指示される
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv2', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus({ cycle: 2 }))
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'design')

  // 再検査が欠陥 0 件で完了すれば test へ進む
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1', { confirmed: [], cycle: 2 }))
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'test')
})

test('周の上限超過: cycles#<n> で needs_input 停止し、answer で延長・dismiss で打ち切れる', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--max-cycles', '1'])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1', { confirmed: [finding()] }))
  writeChildContract(state, 'retro', 'status.json', baseStatus())
  writeChildContract(state, 'retro', 'routes.json', routesContract([
    { event_id: 'E1', layer: '設計', target: 'arch', unit: null, cause: '方式の見直しが必要', basis: ['F1'], premise_refuted: false },
  ]))

  // max-cycles=1 なので cycle=1 の差し戻しは cycles#1 で needs_input 停止
  let n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input')
  assert.equal(n.output.questions[0].id, 'cycles#1')

  // answer で延長すると cycle_limit が 2 になり、design rework が積まれる
  const ans = run(['answer', '--state', state, '--id', 'cycles#1', '--text', 'もう 1 周回す'])
  assert.equal(ans.code, 0)
  assert.equal(ans.output.cycle_limit, 2)
  assert.equal(ans.output.cycle, 2)
  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'rework')
  assert.equal(n.output.skill, 'design')

  // 判断ログに answer が残る
  assert.ok(readLog(state).some((l) => l.kind === 'answer'))

  // 別 run で dismiss を検証: 周を進めず保留を打ち切り notes と判断ログに記録する
  const env2 = setupEnv(t)
  run(['init', '--state', env2.state, '--mode', 'create', '--repo', env2.repo, '--request', env2.request, '--goal', env2.goal, '--max-cycles', '1'])
  writeChildContract(env2.state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(env2.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(env2.state, 'design', 'design.json', designContract('gv1', 'dv1', env2.repo))
  writeChildContract(env2.state, 'design', 'status.json', baseStatus())
  writeChildContract(env2.state, 'audit', 'status-design.json', auditContract('design', 'gv1', { confirmed: [finding()] }))
  writeChildContract(env2.state, 'retro', 'status.json', baseStatus())
  writeChildContract(env2.state, 'retro', 'routes.json', routesContract([
    { event_id: 'E1', layer: '設計', target: 'arch', unit: null, cause: '方式の見直しが必要', basis: ['F1'], premise_refuted: false },
  ]))
  assert.equal(run(['next', '--state', env2.state]).output.stop, 'needs_input')
  const dis = run(['dismiss', '--state', env2.state, '--id', 'cycles#1', '--reason', '今回は打ち切る'])
  assert.equal(dis.code, 0)
  assert.equal(dis.output.cycle, 1)
  assert.equal(dis.output.cycle_limit, 1)
  assert.ok(readLog(env2.state).some((l) => l.kind === 'dismiss'))
  const stt = run(['status', '--state', env2.state])
  assert.ok(stt.output.notes.some((x) => x.includes('cycles#1')))
  // 打ち切り後は test へ進める
  assert.equal(run(['next', '--state', env2.state]).output.skill, 'test')
})

test('受理の判定: behavior 指摘は verify(repro) へ回り、reproduced/not_reproduced/not_applicable で分岐する', (t) => {
  const bFinding = finding({ id: 'FB1', claim: '実行時に落ちる', layer: '実装', claim_kind: 'behavior', evidence_level: 3, unverified: true })
  const auditDoc = auditContract('impl', 'gv1', { confirmed: [bFinding] })

  // 未再現時は needsRepro
  let c = classifyFindings(auditDoc, null)
  assert.equal(c.required.length, 0)
  assert.equal(c.needsRepro.length, 1)

  // reproduced → 必須欠陥
  c = classifyFindings(auditDoc, verifyContract({ repro: [{ finding_id: 'FB1', verdict: 'reproduced', evidence_level: 5, command: 'node a', summary: '落ちた', evidence: [] }] }))
  assert.equal(c.required.length, 1)
  assert.equal(c.needsRepro.length, 0)

  // not_reproduced → 解消
  c = classifyFindings(auditDoc, verifyContract({ repro: [{ finding_id: 'FB1', verdict: 'not_reproduced', evidence_level: 4, command: 'node a', summary: '再現せず', evidence: [] }] }))
  assert.equal(c.required.length, 0)
  assert.equal(c.refuted.length, 1)

  // not_applicable → 未実証として開示（必須欠陥には数えない）
  c = classifyFindings(auditDoc, verifyContract({ repro: [{ finding_id: 'FB1', verdict: 'not_applicable', evidence_level: 3, command: '', summary: '実行不可', evidence: [] }] }))
  assert.equal(c.required.length, 0)
  assert.equal(c.unverified.length, 1)
})

test('update: baseline で上層指摘のみの needs_input を受け、answer 後に無限ループせず goal 再チェック → design(baseline_file) へ進む', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'update', '--repo', repo, '--request', request, '--goal', goal, '--target', target])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))

  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'baseline')

  // 実物の audit と同様、上層指摘のみによる stop: 'needs_input'
  const fg = finding({ id: 'FG1', claim: '目標が矛盾している', layer: '目標', claim_kind: 'doc_mismatch', evidence_level: 2 })
  writeChildContract(state, 'audit', 'status-baseline.json', auditContract('baseline', 'gv1', {
    confirmed: [fg],
    stop: 'needs_input',
    questions: [{ id: 'FG1', text: '上の層（目標）の指摘: 目標が矛盾している' }],
  }))

  // childHalts で止まらず baseline_goal_halt → baseline:FG1 で needs_input 停止
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input')
  assert.equal(n.output.questions[0].id, 'baseline:FG1')

  // answer 後、無限ループせず goal 再チェック → design（baseline_file 絶対パス付き）へ進む
  assert.equal(run(['answer', '--state', state, '--id', 'baseline:FG1', '--text', '方針を確定した']).code, 0)
  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'call')
  assert.equal(n.output.skill, 'goal')
  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'call')
  assert.equal(n.output.skill, 'design')
  assert.equal(n.output.mode, 'update')
  assert.ok(path.isAbsolute(n.output.baseline_file) && existsSync(n.output.baseline_file), 'baseline_file は loom が書き出した実在する絶対パス')
})

test('verify(full) 失敗 → retro → implement rework と、audit(impl) の behavior 指摘 → verify(repro) → retro', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--max-cycles', '3'])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(state, 'test', 'status.json', baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: [{ path: 'app.test.mjs', hash: 'th1' }], rounds: 0 }],
  }))
  writeChildContract(state, 'implement', 'status.json', baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', impl_for: 'dh-dv1', impl_hash: [{ path: 'app.mjs', hash: 'ih1' }], rounds: 0 }],
  }))
  // verify(full) で checks 失敗
  writeChildContract(state, 'verify', 'status.json', verifyContract({ passed: false }))

  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro')
  writeChildContract(state, 'retro', 'status.json', baseStatus({ cycle: 1 }))
  writeChildContract(state, 'retro', 'routes.json', routesContract([
    { event_id: 'E1', layer: '実装', target: 'unit_impl', unit: 'U1', cause: 'テスト失敗', basis: ['C1'], premise_refuted: false },
  ]))

  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'rework')
  assert.equal(n.output.skill, 'implement')
  assert.equal(run(['mark-reworked', '--state', state, '--skill', 'implement']).code, 0)

  // 再実装・再検証成功後、audit(impl) が behavior 指摘を返す → verify(repro) → reproduced → retro
  writeChildContract(state, 'verify', 'status.json', verifyContract({ passed: true, cycle: 2 }))
  const bf = finding({ id: 'FB1', claim: '境界で例外', layer: '実装', claim_kind: 'behavior', evidence_level: 3, unverified: true })
  writeChildContract(state, 'audit', 'status-impl.json', auditContract('impl', 'gv1', { confirmed: [bf], cycle: 2 }))

  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'repro')
  writeChildContract(state, 'verify', 'status.json', verifyContract({
    passed: true,
    cycle: 2,
    repro: [{ finding_id: 'FB1', verdict: 'reproduced', evidence_level: 5, command: 'node a', summary: '再現', evidence: [] }],
  }))
  assert.equal(run(['mark-repro', '--state', state, '--phase', 'impl', '--key', n.output.repro_key]).code, 0)

  // reproduced で必須欠陥になったため retro へ
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro')
  // retro が空振り（同一 routes.json、retroStatus だけ更新）でもループせず完了判定へ進める
  writeChildContract(state, 'retro', 'status.json', baseStatus({ cycle: 2 }))
  writeChildContract(state, 'retro', 'routes.json', routesContract([], { cycle: 2 }))
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete')
})

test('--no-exec・config・childHalts 伝播（out/loom/status.json の questions に子スキル回答 ID が載る）', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'review', '--repo', repo, '--request', request, '--goal', goal, '--target', target, '--no-exec'])
  assert.equal(run(['config', '--state', state, '--max-cycles', '4']).code, 0)
  assert.ok(readLog(state).some((l) => l.kind === 'limit'))

  // 子スキル（goal）が needs_input で止まると out/loom/status.json の questions にも回答 ID が載る
  writeChildContract(state, 'goal', 'status.json', baseStatus({
    stopped: { stop: 'needs_input', reasons: ['未充足の成果あり'] },
    questions: [{ id: 'O1', text: '成果 O1 を確認' }],
  }))
  let n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input')
  assert.equal(n.output.halted_skill.skill, 'goal')
  const st = readContract(state, KIND.LOOM_STATUS)
  assert.ok(st.questions.some((q) => q.id === 'O1' && q.text.includes('[goal]')))

  // --no-exec では behavior 指摘があっても verify(repro) を呼ばず retro → complete（unverified 開示）
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  const bf = finding({ id: 'FB1', claim: '境界で例外', layer: '実装', claim_kind: 'behavior', evidence_level: 3, unverified: true })
  writeChildContract(state, 'audit', 'status-review.json', auditContract('review', 'gv1', { confirmed: [bf] }))
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro', '--no-exec なので verify(repro) をスキップして retro へ')
  writeChildContract(state, 'retro', 'status.json', baseStatus())
  writeChildContract(state, 'retro', 'routes.json', routesContract([]))
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete')
  assert.equal(n.output.unverified.length, 1)
})

test('review: goal → audit(review) → verify(repro) → retro → complete（直さず routes と未実証を返す）', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'review', '--repo', repo, '--request', request, '--goal', goal, '--target', target])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))

  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'review')

  const bf = finding({ id: 'FB1', claim: '境界で例外', layer: '実装', claim_kind: 'behavior', evidence_level: 3, unverified: true })
  writeChildContract(state, 'audit', 'status-review.json', auditContract('review', 'gv1', { confirmed: [bf] }))

  // behavior 指摘があるため verify(repro) へ
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'repro')
  assert.equal(n.output.phase, 'review')
  writeChildContract(state, 'verify', 'status.json', verifyContract({
    mode: 'repro',
    repro: [{ finding_id: 'FB1', verdict: 'not_applicable', evidence_level: 3, command: '', summary: '環境制約', evidence: [] }],
  }))
  assert.equal(run(['mark-repro', '--state', state, '--phase', 'review', '--key', n.output.repro_key]).code, 0)

  // retro へ
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro')
  writeChildContract(state, 'retro', 'status.json', baseStatus())
  writeChildContract(state, 'retro', 'routes.json', routesContract([
    { event_id: 'E1', layer: '実装', target: 'unit_impl', unit: 'U1', cause: '境界処理不足', basis: ['FB1'], premise_refuted: false },
  ]))

  // review は直さず complete で routes と unverified を返す
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete')
  assert.equal(n.output.routes.length, 1)
  assert.equal(n.output.unverified.length, 1)
})

test('--audit-phases で段を外すと skipped_audits に開示され、max-agents-total 上限で limit 停止する', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  const rInit = run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--audit-phases', 'impl', '--max-agents-total', '3'])
  assert.equal(rInit.code, 0)
  assert.deepEqual(rInit.output.skipped_audits.map((x) => x.phase), ['design'])

  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 2 }))
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus({ agents_total: 2 }))

  // agents_total = 4 >= 3 なので limit で停止
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'limit')
  assert.equal(n.output.agents_total, 4)
})

test('totalAgents の audit 累積重複防止・残り起動数の子スキル受け渡し・目標版変更時の audit reframe / design blocked', (t) => {
  // 1. audit は 1 台帳の累積値なので最大値だけ数える
  assert.equal(
    totalAgents({
      goalStatus: baseStatus({ agents_total: 2 }),
      designStatus: baseStatus({ agents_total: 3 }),
      audits: { baseline: auditContract('baseline', 'gv1', { agents: 10 }), design: auditContract('design', 'gv1', { agents: 20 }), impl: auditContract('impl', 'gv1', { agents: 30 }) },
    }),
    35,
  )

  // 2. 残り起動数（childUsed + remaining）を子スキルへ渡す
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'review', '--repo', repo, '--request', request, '--goal', goal, '--target', target, '--max-agents-total', '15'])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 3 }))
  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.max_agents_total, 12, 'auditUsed(0) + remaining(15-3) = 12')

  // 3. gv1 の phase.json がある状態で goal を gv2 に変えると next ではなく reframe が返る
  writeChildContract(state, 'audit', 'phase.json', { schema: 1, phase: 'review', frame_sig: 's1', phase_start: { cycle: 1, agents: 0, events: 0, reframes: 0 } })
  writeChildContract(state, 'audit', 'status-review.json', auditContract('review', 'gv1', { agents: 4, stop: null }))
  assert.equal(run(['next', '--state', state]).output.command, 'next')
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv2'))
  assert.equal(run(['next', '--state', state]).output.skill, 'goal', '旧版の照合結果が残っていても新しい目標は未照合')
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv2', agents_total: 3 }))
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.command, 'reframe', 'goal.version が gv1 → gv2 に変わったので reframe に切り替わる')
  assert.equal(n.output.max_agents_total, 12, 'auditUsed(4) + remaining(15-7) = 12')

  // 4. design 完了後に goal.version が変わると blocked (cause: goal_changed) で止まる
  const env2 = setupEnv(t)
  run(['init', '--state', env2.state, '--mode', 'create', '--repo', env2.repo, '--request', env2.request, '--goal', env2.goal])
  writeChildContract(env2.state, 'goal', 'goal.json', goalContract('gv2'))
  writeChildContract(env2.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv2' }))
  writeChildContract(env2.state, 'design', 'design.json', designContract('gv1', 'dv1', env2.repo))
  writeChildContract(env2.state, 'design', 'status.json', baseStatus())
  const b = run(['next', '--state', env2.state])
  assert.equal(b.output.stop, 'blocked')
  assert.equal(b.output.cause, 'goal_changed')
})

test('旧 Loom 実行の再開時は後段より先に Goal の Lean 照合を要求する', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract())
  writeChildContract(state, 'goal', 'status.json', baseStatus())
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1', repo))
  writeChildContract(state, 'design', 'status.json', baseStatus({ stopped: { stop: 'blocked', cause: 'failure', reasons: ['子スキルの停止'] } }))
  const halted = run(['next', '--state', state]).output
  assert.equal(halted.stop, 'blocked')
  assert.equal(halted.halted_skill.skill, 'design')
  writeChildContract(state, 'design', 'status.json', baseStatus())
  const pending = run(['next', '--state', state]).output
  assert.equal(pending.skill, 'goal')
  assert.equal(pending.command, 'next')
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  assert.notEqual(run(['next', '--state', state]).output.skill, 'goal')
})

test('全 11 スキルの description: 依頼例が重複せず、loom 以外は通し依頼（loom）を対象外に持ち、INV-5 の向きを守る', () => {
  const examples = new Map() // example -> skill
  for (const name of LOOM_NAMES) {
    const md = readFileSync(path.join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8')
    const fm = md.match(/^---\n([\s\S]*?)\n---/)
    assert.ok(fm, `${name}/SKILL.md に frontmatter がある`)
    const desc = fm[1]
    assert.ok(desc.includes('対象外:'), `${name} の description に対象外がある`)
    if (name !== 'loom') {
      assert.ok(desc.includes('loom'), `${name} の description に loom との境界がある`)
    }
    for (const m of desc.matchAll(/「([^」]+)」/g)) {
      const ex = m[1].trim()
      if (examples.has(ex)) {
        assert.fail(`依頼例「${ex}」が ${examples.get(ex)} と ${name} で重複している`)
      }
      examples.set(ex, name)
    }
  }
  assert.ok(examples.size >= 15, `依頼例を十分抽出できた（${examples.size} 件）`)

  // INV-5: 全 11 スキルの SKILL.md の「## 呼ぶ」からグラフを構築し、許可された辺との包含と非循環を照らす
  const ALLOWED_EDGES = {
    loom: ['goal', 'design', 'test', 'implement', 'verify', 'audit', 'retro'],
    audit: ['goal', 'probe'],
    retro: ['probe'],
    design: ['goal'],
  }
  const graph = new Map(LOOM_NAMES.map((n) => [n, []]))
  for (const name of LOOM_NAMES) {
    const md = readFileSync(path.join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8')
    const sec = md.match(/^## 呼ぶ[\r\n]+([\s\S]*?)(?=^## |(?![\s\S]))/m)
    if (!sec) continue
    const targets = [...new Set([...sec[1].matchAll(/`loom:([a-z]+)`/g)].map((m) => m[1]))]
    const allowed = new Set(ALLOWED_EDGES[name] || [])
    for (const dst of targets) {
      assert.ok(allowed.has(dst), `INV-5 違反: ${name} -> ${dst} は許可された呼び出し辺に無い`)
    }
    graph.set(name, targets)
  }
  assert.deepEqual([...graph.get('loom')].sort(), [...ALLOWED_EDGES.loom].sort(), 'loom が呼ぶ 7 スキル')
  // 非循環チェック（DFS 3 色）
  const color = new Map()
  const dfs = (u) => {
    color.set(u, 1)
    for (const v of graph.get(u) || []) {
      assert.notEqual(color.get(v), 1, `INV-5 違反: 循環を検出（${u} -> ${v}）`)
      if (!color.get(v)) dfs(v)
    }
    color.set(u, 2)
  }
  for (const n of LOOM_NAMES) if (!color.get(n)) dfs(n)
})
