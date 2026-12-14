// S9 loom router の通しテスト（create・update・review、差し戻しと周の上限、受理の判定、起動数の上限、
// 判断ログ、description の競合解消）と、入口と playbook（#341）の A〜G（INV-5 依存の向きは C）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, openLedger, readContract, readLog } from '../.agents/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { classifyFindings, totalAgents } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { spawnSync } from 'node:child_process'
import { unlinkSync } from 'node:fs'
import { attachDesignDocs } from '../.agents/skills/verify/scripts/test-harness.mjs'
import { setup as auditSetup } from '../.agents/skills/audit/scripts/test-harness.mjs'
import {
  ALLOWED_EDGES, allowRules, checkBodyCommands, escapeCommands, ruleMatches, checkCallGraph, checkHidden, checkIndex, checkReferences, checkRouterDescription,
  checkWorkflowMeta, decideSkills, eScopeFiles, indexRows, loomLoomHits, nameCell, section, firstTable,
} from './helpers/loom-entry.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SKILLS_ROOT = path.join(ROOT, '.agents', 'skills')
const LOOM_NAMES = ['loom', 'ledger', 'goal', 'design', 'test', 'implement', 'verify', 'audit', 'probe', 'retro', 'locate', 'issue']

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
  writeFileSync(f, JSON.stringify(owner === 'design' && file === 'design.json' ? attachDesignDocs(path.join(state, 'out', 'design', 'docs'), data) : data, null, 1))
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

function designContract(goalVersion = 'gv1', version = 'dv1') {
  return {
    schema: 1,
    goal_version: goalVersion,
    version,
    link_pattern: 'U\\d+',
    arch_file: 'docs/_architecture.md',
    files: [],
    units: [{
      id: 'U1',
      kind: 'code',
      title: '機能 A',
      responsibility: '機能 A の処理',
      paths: ['app.mjs'],
      tests: ['app.test.mjs'],
      pins: [],
      repros: [],
      test_uses: [],
      depends_on: [],
      covers: ['G1'],
      uncertainty: 'low',
      uncertain_about: '',
      design_hash: `dh-${version}`,
      file: 'docs/U1.md',
      rounds: 0,
    }],
    contracts: [],
    copies: [],
    landings: [{ id: 'L1', purpose: '機能 A を入れる', depends_on: [], units: ['U1'] }],
    landings_version: 'lv1',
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

// verify の status（#326 で before・mutants を、#327 で after を足した形。verify の references/design.md「契約」）。
// e2e が null なら e2e の欄を null にする（#327 の after が落ちて checks・e2e を流さずに complete した verify）。
function verifyContract({ mode = 'full', passed = true, e2e = 'passed', repro = [], symptom = [], numeric = [], cycle = 1, agents = 1, before = null, mutants = null, after = null, checks = null, unseen = [], events = [] } = {}) {
  return baseStatus({
    cycle,
    agents_total: agents,
    unseen,
    events,
    mode,
    impl_key: 'ik1',
    checks: checks || { passed, key: 'ik1', results: [{ id: 'C1', argv: ['node', '-v'], code: passed ? 0 : 1, log: 'checks/C1.log' }] },
    e2e: e2e === null ? null : { outcome: e2e, key: 'ik1', summary: e2e, evidence: [] },
    repro,
    numeric,
    symptom,
    before,
    mutants,
    after,
  })
}

function routesContract(routes = [], { human = [], notes = [], cycle = 1 } = {}) {
  return { schema: 1, cycle, routes, human, notes }
}

function run(argv) {
  return loomMain(argv)
}

test('設計の写し: 写しが契約の指紋と合わなければ、audit(design) の対象を組まずに next が拒む', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  assert.equal(run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal]).code, 0)
  assert.equal(run(['next', '--state', state]).output.skill, 'goal')
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  assert.equal(run(['next', '--state', state]).output.skill, 'design')
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeFileSync(path.join(state, 'out', 'design', 'docs', 'U1.md'), '# 照合していない設計書\n')
  const n = run(['next', '--state', state])
  assert.notEqual(n.code, 0, JSON.stringify(n))
  assert.match(JSON.stringify(n), /指紋/)
})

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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())

  // 3. audit(design)
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'design')
  assert.equal(n.output.repo, repo)
  assert.deepEqual(n.output.pre_check, { skill: 'goal', command: 'next' })
  assert.ok(n.output.lenses_file.endsWith('lenses-design.json'))
  // loom が書いた観点の束そのものが audit の init の --lenses に通る。
  const auditInit = auditSetup(t, { phase: 'design', args: ['--lenses', n.output.lenses_file] })
  assert.equal(auditInit.r.code, 0, JSON.stringify(auditInit.r))
  // 設計の写し（design の references/design.md「設計の写し」）: 検査の対象は out/design/ の写しを指す。
  const docsOut = path.join(realpathSync(state), 'out', 'design', 'docs')
  assert.deepEqual(n.output.targets, [path.join(docsOut, '_architecture.md'), path.join(docsOut, 'U1.md')])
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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv2'))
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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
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
  writeChildContract(env2.state, 'design', 'design.json', designContract('gv1', 'dv1'))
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
    questions: [{ id: 'FG1', text: '上の層（目標）の指摘: 目標が矛盾している', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }],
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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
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
    questions: [{ id: 'O1', text: '成果 O1 を確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }],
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
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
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
  writeChildContract(env2.state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(env2.state, 'design', 'status.json', baseStatus())
  const b = run(['next', '--state', env2.state])
  assert.equal(b.output.stop, 'blocked')
  assert.equal(b.output.cause, 'goal_changed')
})

// triage の起動数（S8b、#362）。triage は author の前段で、起動数を max_agents_total の合計へ数える。停止の伝播は持たない（S9）。
function triageStatus(extra = {}) {
  return baseStatus({
    units: [], covers: [], plan_sha256: null, fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0,
    ...extra,
  })
}

test('triage の起動数も全体の合計に数え、limit 停止と子へ渡す残りに効く', (t) => {
  // 1. 合計は子スキルの起動数の和に triage を含める
  assert.equal(
    totalAgents({ goalStatus: baseStatus({ agents_total: 2 }), triageStatus: triageStatus({ agents_total: 3 }) }),
    5,
    'goal(2) + triage(3) = 5',
  )

  // 2. 合計が上限以上なら limit。triage を数えなければ goal(2) < 上限(5) で次の段へ進んでしまう
  const env = setupEnv(t)
  assert.equal(run(['init', '--state', env.state, '--mode', 'create', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--max-agents-total', '5']).code, 0)
  writeChildContract(env.state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(env.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 2 }))
  writeChildContract(env.state, 'triage', 'status.json', triageStatus({ agents_total: 3 }))
  const lim = run(['next', '--state', env.state])
  assert.equal(lim.output.stop, 'limit')
  assert.equal(lim.output.agents_total, 5, 'goal(2) + triage(3) = 5 >= 上限 5')

  // 3. 上限未満なら、子へ渡す残りが triage の分だけ減る
  const env2 = setupEnv(t)
  run(['init', '--state', env2.state, '--mode', 'review', '--repo', env2.repo, '--request', env2.request, '--goal', env2.goal, '--target', env2.target, '--max-agents-total', '15'])
  writeChildContract(env2.state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(env2.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 3 }))
  writeChildContract(env2.state, 'triage', 'status.json', triageStatus({ agents_total: 4 }))
  const n = run(['next', '--state', env2.state])
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.max_agents_total, 8, 'auditUsed(0) + remaining(15 - goal(3) - triage(4)) = 8')
})

test('triage が complete 以外で止まっていても loom は停止を返さず、起動数だけ数える（停止の伝播は S9）', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'review', '--repo', repo, '--request', request, '--goal', goal, '--target', target, '--max-agents-total', '15'])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1', agents_total: 3 }))
  writeChildContract(state, 'triage', 'status.json', triageStatus({
    agents_total: 4,
    stopped: { stop: 'needs_input', reasons: ['論点の仕分けに入力が要る'] },
    questions: [{ id: 'O-T1', text: '文書の分け方を確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }],
  }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, undefined, 'triage の needs_input を loom の停止として返さない')
  assert.equal(n.output.halted_skill, undefined)
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.max_agents_total, 8, 'auditUsed(0) + remaining(15 - goal(3) - triage(4)) = 8。止まっていても起動数は数える')
})

test('旧 Loom 実行の再開時は後段より先に Goal の Lean 照合を要求する', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract())
  writeChildContract(state, 'goal', 'status.json', baseStatus())
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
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

test('全 12 スキルの description: 依頼例が重複せず（router を含む）、router 以外は通し依頼（loom:router）を対象外に持つ', () => {
  const examples = new Map() // example -> skill
  for (const name of LOOM_NAMES) {
    const md = readFileSync(path.join(SKILLS_ROOT, name, 'SKILL.md'), 'utf8')
    const fm = md.match(/^---\n([\s\S]*?)\n---/)
    assert.ok(fm, `${name}/SKILL.md に frontmatter がある`)
    const desc = fm[1]
    assert.ok(desc.includes('対象外:'), `${name} の description に対象外がある`)
    if (name !== 'loom') {
      assert.ok(desc.includes('loom:router'), `${name} の description に通しの依頼（loom:router）との境界がある`)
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
})

// ---------------- mode plan（S12 の 4）: docs/design/loom-issue.md「mode plan」 ----------------

const ISSUE_REPO = 'octo/plan-repo'

function issueContract({ goalVersion = 'gv1', designVersion = 'dv1', landingsVersion = 'lv1' } = {}) {
  return {
    schema: 1,
    repo: ISSUE_REPO,
    marker: 'abcdef012345',
    goal_version: goalVersion,
    design_version: designVersion,
    landings_version: landingsVersion,
    approved: '0123456789abcdef',
    issues: [{ key: 'parent', number: 7, id: 70, body_hash: 'fedcba9876543210', linked: false, ordered: false, state: 'open' }],
  }
}

function initPlan(t, extra = [], { goalDoc = goalContract('gv1') } = {}) {
  const env = setupEnv(t)
  const { state, repo, request, goal } = env
  const r = run(['init', '--state', state, '--mode', 'plan', '--repo', repo, '--request', request, '--goal', goal, '--issue-repo', ISSUE_REPO, ...extra])
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(state, 'goal', 'goal.json', goalDoc)
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  return env
}

test('plan: goal → design → audit(design) → issue → complete で止まり、test・implement・verify を呼ばない', (t) => {
  const { state } = initPlan(t)
  const called = []
  let n = run(['next', '--state', state])
  called.push(n.output.skill)
  assert.equal(n.output.skill, 'design')
  assert.equal(n.output.mode, 'create', 'plan は create の型だけで design を呼ぶ')
  assert.equal(n.output.baseline_file, undefined)
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  n = run(['next', '--state', state])
  called.push(n.output.skill)
  assert.equal(n.output.skill, 'audit')
  assert.equal(n.output.phase, 'design')
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  n = run(['next', '--state', state])
  called.push(n.output.skill)
  assert.equal(n.output.skill, 'issue', JSON.stringify(n.output))
  assert.equal(n.output.command, 'init')
  assert.equal(n.output.repo, ISSUE_REPO, 'Issue を作る repo は run の始めに固定した --issue-repo')
  assert.deepEqual(n.output.pre_check, { skill: 'goal', command: 'next' })
  assert.equal(n.output.max_agents_total, undefined, 'issue は役を持たないので起動数の上限を渡さない')
  writeChildContract(state, 'issue', 'issue.json', issueContract())
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0 }))
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
  assert.equal(n.output.issue_repo, ISSUE_REPO)
  assert.deepEqual(n.output.issues, [{ key: 'parent', number: 7, state: 'open' }])
  assert.deepEqual(called, ['design', 'audit', 'issue'])
  for (const s of ['test', 'implement', 'verify']) assert.ok(!called.includes(s), `plan が ${s} を呼んだ`)
  // complete の後に呼び直しても issue を呼び直さない（今の版で complete のまま）
  assert.equal(run(['next', '--state', state]).output.stop, 'complete')
  const st = readContract(state, KIND.LOOM_STATUS)
  assert.equal(st.mode, 'plan')
  assert.ok(st.skills.some((s) => s.name === 'issue' && s.stop === 'complete'))
  assert.deepEqual(st.skipped_audits, [])
})

test('plan: issue の契約が古い design の版・phase の指紋に結ばれていれば issue を command: next で呼び直す', (t) => {
  for (const stale of [{ designVersion: 'dv0' }, { landingsVersion: 'lv0' }, { goalVersion: 'gv0' }]) {
    const { state } = initPlan(t)
    writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
    writeChildContract(state, 'design', 'status.json', baseStatus())
    writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
    writeChildContract(state, 'issue', 'issue.json', issueContract(stale))
    writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0 }))
    const n = run(['next', '--state', state])
    assert.equal(n.output.skill, 'issue', `${JSON.stringify(stale)}: ${JSON.stringify(n.output)}`)
    assert.equal(n.output.command, 'next')
  }
})

test('plan: issue が needs_input（承認）で止まれば halted_skill の issue と問いを上へ返す', (t) => {
  const { state } = initPlan(t)
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0, stopped: { stop: 'needs_input', reasons: ['承認を待つ'] }, questions: [{ id: 'approve', text: '下書きを承認する', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input', JSON.stringify(n.output))
  assert.equal(n.output.halted_skill.skill, 'issue')
  assert.equal(n.output.halted_skill.status_path, 'out/issue/status.json')
  assert.deepEqual(n.output.questions.map((q) => q.id), ['approve'])
  assert.ok(readContract(state, KIND.LOOM_STATUS).questions.some((q) => q.id === 'approve' && q.text.startsWith('[issue]')))
})

test('plan: issue の approve に答えて止まりが外れた（stopped: null・問い無し）後の next は、issue を command: next で呼び直す', (t) => {
  const { state } = initPlan(t)
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(state, 'issue', 'issue.json', issueContract({ goalVersion: '-', designVersion: '-', landingsVersion: '-' }))
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0, stopped: null, questions: [] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'issue', JSON.stringify(n.output))
  assert.equal(n.output.command, 'next')
})

test('plan: issue の台帳の repo が --issue-repo と違えば、下書きの承認を返す前に issue_repo_mismatch で止まる', (t) => {
  const { state } = initPlan(t)
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(state, 'issue', 'issue.json', { ...issueContract(), repo: 'octo/other-repo' })
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0, stopped: { stop: 'needs_input', reasons: ['承認を待つ'] }, questions: [{ id: 'approve', text: '下書きを承認する', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
  assert.equal(n.output.cause, 'issue_repo_mismatch')
  assert.match(n.output.reasons[0], /octo\/other-repo/)
  // complete でも同じ（別の repo の Issue で complete にしない）。
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0 }))
  assert.equal(run(['next', '--state', state]).output.cause, 'issue_repo_mismatch')
})

test('plan: audit(design) に必須の欠陥があれば、issue より先に retro を呼ぶ（create と同じ差し戻し）', (t) => {
  const { state } = initPlan(t)
  writeChildContract(state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1', { confirmed: [finding({ id: 'F1', layer: '設計', claim_kind: 'doc_mismatch', evidence_level: 2 })] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
})

test('plan: 台帳の issue_repo が owner/name の形でなければ next が拒む（validateLedger）', (t) => {
  const { state } = initPlan(t)
  const f = path.join(state, 'loom', 'ledger.json')
  const L = JSON.parse(readFileSync(f, 'utf8'))
  L.issue_repo = 'bad'
  writeFileSync(f, JSON.stringify(L))
  const n = run(['next', '--state', state])
  assert.notEqual(n.code, 0, JSON.stringify(n))
  assert.match(JSON.stringify(n.output), /issue_repo/)
})

test('create: 同じ stateDir で issue を単体で流して needs_input で止まっていても、create の流れは止まらず issue の status も載せない', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'issue', 'status.json', baseStatus({ agents_total: 0, stopped: { stop: 'needs_input', reasons: ['承認を待つ'] }, questions: [{ id: 'approve', text: '下書きを承認する', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'design', JSON.stringify(n.output))
  assert.ok(!readContract(state, KIND.LOOM_STATUS).skills.some((x) => x.name === 'issue'))
})

test('create: 同じ stateDir の out/issue/issue.json が契約の形でなくても、create の next は読まずに design を返す', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract('gv1'))
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  mkdirSync(path.join(state, 'out', 'issue'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'issue', 'issue.json'), '{"schema": 99}')
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'design', JSON.stringify(n.output))
})

test('plan: goal に振る舞い不変の基準があっても、テストの argv を求めて止まらず design を呼ぶ', (t) => {
  const { state } = initPlan(t, [], { goalDoc: invGoal() })
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'design', JSON.stringify(n.output))
})

test('plan init: --check・--test・--no-exec を拒み、--issue-repo が無いか owner/name の形でなければ拒み、plan でない mode の --issue-repo を拒む', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  const base = ['init', '--state', state, '--mode', 'plan', '--repo', repo, '--request', request, '--goal', goal]
  for (const [extra, re] of [
    [['--issue-repo', ISSUE_REPO, '--check', '["node","-v"]'], /--check/],
    [['--issue-repo', ISSUE_REPO, '--test', '["node","t.mjs"]'], /--test/],
    [['--issue-repo', ISSUE_REPO, '--no-exec'], /--no-exec/],
    [[], /--issue-repo が要る/],
    [['--issue-repo', 'not-a-repo'], /owner\/name/],
    [['--issue-repo', 'a/b/c'], /owner\/name/],
  ]) {
    const r = run([...base, ...extra])
    assert.equal(r.code, 2, `${extra.join(' ')}: ${JSON.stringify(r)}`)
    assert.match(r.output.error, re)
    assert.equal(existsSync(path.join(state, 'loom', 'ledger.json')), false, '拒んだ init は台帳を作らない')
  }
  const r = run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--issue-repo', ISSUE_REPO])
  assert.equal(r.code, 2)
  assert.match(r.output.error, /mode plan だけ/)
})

// ---------------- テストの検出力（#326）: loom の references/design.md「負例のテスト」 ----------------
// 実装の前の関門は、verify の status の events のうち stage: 'before' のものの id の集合で retro を呼ぶかを決める（鍵の値はテストで計算しない）。

const TEST_ARGV = ['node', 'tool.mjs']
const TESTS_HASH = [{ path: 'app.test.mjs', hash: 'th1' }]

function testStatusDone(testsHash = TESTS_HASH, extra = {}) {
  return baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: testsHash, rounds: 0 }],
    ...extra,
  })
}

function implementStatusDone() {
  return baseStatus({
    design_version: 'dv1',
    units: [{ id: 'U1', design_hash: 'dh-dv1', impl_for: 'dh-dv1', impl_hash: [{ path: 'app.mjs', hash: 'ih1' }], rounds: 0 }],
  })
}

function beforeResult({ unit = 'U1', path: p = 'app.test.mjs', hash = 'th1', code = 1, ok = true, reason = null } = {}) {
  return { unit, path: p, hash, code, log: `tests/before-1-${p}.log`, ok, reason }
}

// pins は #327 の、その before を流したときの設計の pins の和。
function beforeRun({ testsHash = TESTS_HASH, pins = [], readable = true, results = [beforeResult()] } = {}) {
  return { tests_hash: testsHash, pins, readable, baseline: { code: 0, log: 'tests/before-1-base.log' }, results }
}

// verify が実装の前の実行で残す出来事（実装の前に通った）。
function beforeEvent(id, ref = 'app.test.mjs', unit = 'U1') {
  return { id, cycle: 1, stage: 'before', kind: 'test_failed', text: `実装の前に通った: ${ref}`, ref, unit }
}

// 実装の前の実行だけを済ませた verify の status（checks・e2e は書かない）。
function verifyBeforeContract({ before = beforeRun(), stopped = { stop: 'complete', reasons: ['完了'] }, unseen = [], events = [] } = {}) {
  return baseStatus({
    stopped,
    unseen,
    events,
    mode: 'before',
    impl_key: 'ik0',
    checks: { passed: null, key: null, results: [] },
    e2e: null,
    repro: [],
    numeric: [],
    symptom: [],
    before,
    mutants: null,
    after: null,
  })
}

// 単位 U1（a.test.mjs）・U2（b.test.mjs）の run。a・b の hash を引数で変える。
const A = 'a.test.mjs'
const B = 'b.test.mjs'
function testStatus2(ha = 'ha1', hb = 'hb1') {
  return baseStatus({
    design_version: 'dv1',
    units: [
      { id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: [{ path: A, hash: ha }], rounds: 0 },
      { id: 'U2', design_hash: 'dh2-dv1', tests_for: 'dh2-dv1', tests_hash: [{ path: B, hash: hb }], rounds: 0 },
    ],
  })
}
// 実装の前の実行の結果: a・b ごとに [hash, ok]（ok: false は 0 で通った）。
function before2({ a = ['ha1', false], b = ['hb1', true] } = {}) {
  return beforeRun({
    testsHash: [{ path: A, hash: a[0] }, { path: B, hash: b[0] }],
    results: [
      beforeResult({ unit: 'U1', path: A, hash: a[0], code: a[1] ? 1 : 0, ok: a[1] }),
      beforeResult({ unit: 'U2', path: B, hash: b[0], code: b[1] ? 1 : 0, ok: b[1] }),
    ],
  })
}
function designContract2() {
  const d = designContract('gv1', 'dv1')
  d.units[0] = { ...d.units[0], tests: [A] }
  d.units.push({ ...d.units[0], id: 'U2', title: '機能 B', paths: ['b.mjs'], tests: [B], design_hash: 'dh2-dv1', file: 'docs/U2.md' })
  return d
}

// test が complete まで済んだ run（--test つき）。implement の status は無い。two なら単位 U1・U2 の run。
// goal・design を渡せば、その契約を置く（#327 の振る舞い不変の基準と pins）。design は repo を受けて契約を返す関数。
function setupBefore(t, { test = TEST_ARGV, extraInit = [], two = false, goal: goalDoc = goalContract('gv1'), design = null } = {}) {
  const env = setupEnv(t)
  const { state, repo, request, goal } = env
  const argv = ['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--check', '["node","-v"]', ...extraInit]
  if (test) argv.push('--test', JSON.stringify(test))
  const r = run(argv)
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(state, 'goal', 'goal.json', goalDoc)
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'design.json', design ? design(repo) : (two ? designContract2() : designContract('gv1', 'dv1')))
  writeChildContract(state, 'design', 'status.json', baseStatus())
  writeChildContract(state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(state, 'test', 'status.json', two ? testStatus2() : testStatusDone())
  return env
}

const loomNotes = (state, n) => [...(n.output.notes || []), ...readContract(state, KIND.LOOM_STATUS).notes]
const PASSED = '実装の前に落ちなかったまま進んだ'
const disclosed = (state, p) => readContract(state, KIND.LOOM_STATUS).unseen.some((u) => u.what === p && u.why === PASSED)
const notedPassed = (notes, p) => notes.some((x) => x.includes(PASSED) && x.includes(p))

// 実装の前の関門の retro を呼ばれたところから、偽の retro の戻し（units を unit_test へ）を置いて当て、test の rework を済ませる。
// round ごとに routes の中身を変える（前の routes を当て直したと読まれないため）。
function passBeforeGate(state, units, round = 1) {
  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  assert.equal(n.output.gate, 'verify:before')
  writeChildContract(state, 'retro', 'status.json', baseStatus({ cycle: round }))
  writeChildContract(state, 'retro', 'routes.json', routesContract(units.map((u, i) => ({
    event_id: `E${round}${i}`, layer: 'テスト', target: 'unit_test', unit: u, cause: '実装の前に通った', basis: [`E${round}${i}`], premise_refuted: false,
  })), { cycle: round }))
  n = run(['next', '--state', state])
  assert.equal(n.output.action, 'rework', JSON.stringify(n.output))
  assert.equal(n.output.skill, 'test')
  assert.equal(n.output.cycle, 1, '関門の差し戻しは周を使わない')
  assert.equal(run(['mark-reworked', '--state', state, '--skill', 'test']).code, 0)
}

test('#326 関門: test が complete・implement の status が無い・--test あり・verify の status が無いなら verify(before) を init で呼び、引数に test を渡す', (t) => {
  const { state } = setupBefore(t)
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.action, 'call')
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'before')
  assert.equal(n.output.command, 'init')
  assert.deepEqual(n.output.test, TEST_ARGV)
})

test('#326 関門: verify の status があり before が null（実装の前の実行の途中）なら verify(before) を command: before で呼ぶ', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: null, stopped: null }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'before')
  assert.equal(n.output.command, 'before')
})

test('#326 関門: verify の status が complete・mode: before・before: null（verify の台帳にテストの argv が無い）なら blocked（cause: verify_without_test）で止まり、verify を呼び直さない', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: null }))
  for (let i = 0; i < 2; i++) {
    const n = run(['next', '--state', state])
    assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
    assert.equal(n.output.cause, 'verify_without_test')
    assert.notEqual(n.output.skill, 'verify')
  }
})

test('#326 関門: --test が無い run は実装の前の実行を飛ばして implement を呼ぶ', (t) => {
  const { state } = setupBefore(t, { test: null })
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement')
})

test('#326 関門: implement の status があれば、before が古くても実装の前の実行を呼ばず次の段（verify(full)）へ進む', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ testsHash: [{ path: 'app.test.mjs', hash: 'th0' }], results: [beforeResult({ hash: 'th0' })] }) }))
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'full', '実装の前の実行（mode: before）を呼ばない')
})

test('#326 関門: before.tests_hash が test の契約と等しく全て ok: true なら implement を呼ぶ', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract())
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'implement')
})

test('#326 関門: ok: false が 1 件と stage: before の出来事が 1 件あれば retro（gate: verify:before）を呼び、差し戻しで周を使わず cycles# で止まらず、出来事の id の集合が同じなら retro を呼ばない', (t) => {
  const { state } = setupBefore(t, { extraInit: ['--max-cycles', '1'] })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ results: [beforeResult({ code: 0, ok: false })] }), events: [beforeEvent('E1')] }))
  passBeforeGate(state, ['U1'])
  assert.ok(!readContract(state, KIND.LOOM_STATUS).questions.some((q) => q.id.startsWith('cycles#')), 'max-cycles 1 でも cycles# で止まらない')

  // test の rework が同じ中身を書いた（指紋も出来事も同じ）なら retro を呼び直さず implement へ進む。
  writeChildContract(state, 'test', 'status.json', testStatusDone(TESTS_HASH, { cycle: 1 }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
  assert.equal(n.output.cycle, 1)
})

test('#326 関門: retro の後、before が流し直され ok: false が同じ中身で残り、新しい出来事が無ければ、retro を呼び直さずに implement を呼び、loom の unseen と complete の notes に「実装の前に落ちなかったまま進んだ」が載る', (t) => {
  const { state } = setupBefore(t, { two: true, extraInit: ['--audit-phases', 'design'] })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2(), events: [beforeEvent('E1', A, 'U1')] }))
  passBeforeGate(state, ['U1'])
  // rework で b が書き直され（指紋の和が変わる）、before が流し直された。a は同じ中身で通ったまま、新しい出来事は無い。
  writeChildContract(state, 'test', 'status.json', testStatus2('ha1', 'hb2'))
  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify', JSON.stringify(n.output))
  assert.equal(n.output.mode, 'before')
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2({ b: ['hb2', true] }), events: [beforeEvent('E1', A, 'U1')] }))
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement', `retro を呼び直さない: ${JSON.stringify(n.output)}`)
  assert.ok(disclosed(state, A), JSON.stringify(readContract(state, KIND.LOOM_STATUS).unseen))
  assert.ok(!disclosed(state, B))

  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify')
  writeChildContract(state, 'verify', 'status.json', verifyContract({ before: before2({ b: ['hb2', true] }), events: [beforeEvent('E1', A, 'U1')] }))
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
  assert.ok(notedPassed(loomNotes(state, n), A), JSON.stringify(loomNotes(state, n)))
})

test('#326 関門: a・b が ok: false で関門を通した後、b が書き直されて ok: true、a が同じ中身で ok: false（新しい出来事が無い）なら retro を呼ばずに implement を呼ぶ（古い routes.json を当て直さない）', (t) => {
  const { state } = setupBefore(t, { two: true })
  const events = [beforeEvent('E1', A, 'U1'), beforeEvent('E2', B, 'U2')]
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2({ b: ['hb1', false] }), events }))
  passBeforeGate(state, ['U1', 'U2'])
  writeChildContract(state, 'test', 'status.json', testStatus2('ha1', 'hb2'))
  assert.equal(run(['next', '--state', state]).output.mode, 'before')
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2({ b: ['hb2', true] }), events }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
  assert.ok(disclosed(state, A))
})

test('#326 関門: a で関門を通した後、b が新しい中身で ok: false（新しい出来事が b の 1 件）なら retro（gate: verify:before）を呼ぶ', (t) => {
  const { state } = setupBefore(t, { two: true })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2(), events: [beforeEvent('E1', A, 'U1')] }))
  passBeforeGate(state, ['U1'])
  writeChildContract(state, 'test', 'status.json', testStatus2('ha1', 'hb2'))
  assert.equal(run(['next', '--state', state]).output.mode, 'before')
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2({ b: ['hb2', false] }), events: [beforeEvent('E1', A, 'U1'), beforeEvent('E2', B, 'U2')] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  assert.equal(n.output.gate, 'verify:before')
})

test('#326 関門: 書き直したファイルを前の中身に戻して ok: false（新しい出来事が無い）なら retro を呼ばずに implement を呼び、そのファイルを開示する', (t) => {
  const { state } = setupBefore(t, { two: true })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2(), events: [beforeEvent('E1', A, 'U1')] }))
  passBeforeGate(state, ['U1'], 1)
  // a を書き直したが新しい中身でも通った（新しい出来事 E2）。
  writeChildContract(state, 'test', 'status.json', testStatus2('ha2', 'hb1'))
  assert.equal(run(['next', '--state', state]).output.mode, 'before')
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2({ a: ['ha2', false] }), events: [beforeEvent('E1', A, 'U1'), beforeEvent('E2', A, 'U1')] }))
  passBeforeGate(state, ['U1'], 2)
  // a を前の中身に戻して通った（新しい出来事は無い）。
  writeChildContract(state, 'test', 'status.json', testStatus2('ha1', 'hb1'))
  assert.equal(run(['next', '--state', state]).output.mode, 'before')
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2(), events: [beforeEvent('E1', A, 'U1'), beforeEvent('E2', A, 'U1')] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
  assert.ok(disclosed(state, A), JSON.stringify(readContract(state, KIND.LOOM_STATUS).unseen))
})

// 関門を通した a の開示が、実装の後の test の差し戻しでどうなるか。
for (const [what, after, kept] of [
  ['U2 の b が書き直される（test の契約の和が変わる）', testStatus2('ha1', 'hb2'), true],
  ['関門を通した a の中身が変わる', testStatus2('ha2', 'hb1'), false],
]) {
  test(`#326 関門: a が通った行で関門を通して実装へ進んだ後、test の差し戻しで ${what} と、a の開示が loom の unseen と complete の notes に${kept ? '残る' : '残らない'}`, (t) => {
    const { state } = setupBefore(t, { two: true, extraInit: ['--audit-phases', 'design'] })
    const events = [beforeEvent('E1', A, 'U1')]
    writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: before2(), events }))
    passBeforeGate(state, ['U1'])
    writeChildContract(state, 'test', 'status.json', testStatus2())
    assert.equal(run(['next', '--state', state]).output.skill, 'implement')
    writeChildContract(state, 'implement', 'status.json', implementStatusDone())
    assert.equal(run(['next', '--state', state]).output.mode, 'full')
    writeChildContract(state, 'verify', 'status.json', verifyContract({ before: before2(), events }))
    writeChildContract(state, 'test', 'status.json', after)
    const n = run(['next', '--state', state])
    assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
    assert.equal(disclosed(state, A), kept, JSON.stringify(readContract(state, KIND.LOOM_STATUS).unseen))
    assert.equal(notedPassed(loomNotes(state, n), A), kept, JSON.stringify(loomNotes(state, n)))
  })
}

test('#326 関門: 実装の前の関門の差し戻しが同じ単位で 3 回目なら test の needs_input（rounds:U1#1）を loom が上へ返す', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ results: [beforeResult({ code: 0, ok: false })] }), events: [beforeEvent('E1')] }))
  writeChildContract(state, 'test', 'status.json', testStatusDone(TESTS_HASH, {
    stopped: { stop: 'needs_input', reasons: ['単位 U1 の差し戻しが上限に達した'] },
    questions: [{ id: 'rounds:U1#1', text: '単位 U1 の書き直しの上限', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }],
  }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'needs_input')
  assert.ok(n.output.questions.some((q) => q.id === 'rounds:U1#1'))
})

test('#326 関門: before.tests_hash が test の契約と違えば実装の前の実行をもう一度呼ぶ', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ testsHash: [{ path: 'app.test.mjs', hash: 'th0' }], results: [beforeResult({ hash: 'th0', code: 0, ok: false })] }), events: [beforeEvent('E1')] }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'before')
  assert.equal(n.output.command, 'before')
})

test('#326 関門: before.readable が偽なら関門を通さず implement を呼ぶ', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ readable: false, results: [] }) }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'implement')
})

// 実装の後の「verify が落ちた」の読み分け（loom の references/design.md の表の各行）。
const T1_FAILED = { passed: false, key: 'ik1', results: [{ id: 'C1', argv: ['node', '-v'], code: 0, log: 'checks/C1.log' }, { id: 'T1', argv: TEST_ARGV, code: 1, log: 'checks/T1.log' }] }
const mutantsRun = (verdict, key = 'ik1', readable = true) => ({
  key,
  readable,
  baseline: { code: 0, log: 'tests/r2-base.log' },
  results: readable ? [{ unit: 'U1', path: 'app.mjs', why: '戻り値を変える', verdict, logs: ['tests/r2-m1.log'] }] : [],
})
const withReason = (verdict, extra = {}) => beforeRun({ results: [beforeResult({ reason: { verdict, quote: 'add が無いので落ちた' }, ...extra })] })
const AFTER_ROWS = [
  ['checks.passed が false（テストの argv の T1）', { checks: T1_FAILED }, true],
  ["e2e.outcome が 'failed'", { e2e: 'failed' }, true],
  ["before.results[].reason.verdict が 'defect'（hash が今の契約と同じ）", { before: withReason('defect') }, true],
  ['mutants.results に survived（mutants.key が今の impl_key）', { mutants: mutantsRun('survived') }, true],
  ["reason.verdict が 'intended'", { before: withReason('intended') }, false],
  ["reason.verdict が 'environment'", { before: withReason('environment') }, false],
  ['before.results の ok: null（終了コードが無い）', { before: beforeRun({ results: [beforeResult({ code: null, ok: null })] }) }, false],
  ['mutants.results の unattributed', { mutants: mutantsRun('unattributed') }, false],
  ['mutants.readable が偽', { mutants: mutantsRun(null, 'ik1', false) }, false],
  ['mutants.results の survived でも mutants.key が今の impl_key でない', { mutants: mutantsRun('survived', 'ik0') }, false],
  ["reason.verdict: 'defect' の行の hash が test の差し戻しの後の契約と違う", { before: withReason('defect', { hash: 'th0' }) }, false],
]
for (const [what, over, failed] of AFTER_ROWS) {
  test(`#326 実装の後の読み分け: ${what} なら retro を${failed ? '呼ぶ' : '呼ばない'}`, (t) => {
    const { state } = setupBefore(t)
    writeChildContract(state, 'implement', 'status.json', implementStatusDone())
    writeChildContract(state, 'verify', 'status.json', verifyContract(over))
    const n = run(['next', '--state', state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (failed) {
      assert.equal(n.output.skill, 'retro')
      assert.equal(n.output.gate, 'verify')
    } else {
      assert.equal(n.output.skill, 'audit', JSON.stringify(n.output))
      assert.equal(n.output.phase, 'impl')
    }
  })
}

test('#326 init: stateDir が repo の中で --test つきなら outsideOf で拒む（repo の外なら受ける）', (t) => {
  const { repo, state, request, goal } = setupEnv(t)
  const ok = run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--test', JSON.stringify(TEST_ARGV)])
  assert.equal(ok.code, 0, JSON.stringify(ok))
  const inside = path.join(repo, '.state')
  const r = run(['init', '--state', inside, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal, '--test', JSON.stringify(TEST_ARGV)])
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.ok(!existsSync(path.join(inside, 'out', 'loom', 'status.json')))
})

test('#329 init: --measure だけ（--test 無し）でも stateDir が repo の中なら outsideOf で拒む（verify が repo を写すため）', (t) => {
  const env = setupEnv(t)
  const mf = measureFile(env)
  const inside = path.join(env.repo, '.state')
  const r = run(['init', '--state', inside, '--mode', 'create', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--measure', mf])
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.ok(!existsSync(path.join(inside, 'out', 'loom', 'status.json')))
})

test('#326 実装の後: verify の台帳があれば verify(full) を command: full で呼ぶ', (t) => {
  const { state } = setupBefore(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract())
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'verify')
  assert.equal(n.output.mode, 'full')
  assert.equal(n.output.command, 'full')
})

test('#326 報告: complete で verify の unseen があれば報告の notes に載る', (t) => {
  const { state } = setupBefore(t, { extraInit: ['--audit-phases', 'design'] })
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  writeChildContract(state, 'verify', 'status.json', verifyContract({
    before: beforeRun(),
    mutants: mutantsRun('killed'),
    unseen: [{ what: 'U2', why: '単位 U2 に変異を当てていない' }],
  }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
  assert.ok(loomNotes(state, n).some((x) => x.includes('単位 U2 に変異を当てていない')), JSON.stringify(loomNotes(state, n)))
})

// ---------------- 振る舞いの固定（#327）: test の references/design.md「振る舞いの固定（#327）」の「テストのケース」の loom の表 ----------------
// 単位 U1 の固定のファイル app.test.mjs（pins）は、実装の前に通る（code: 0・ok: true）のが期待。

const PIN_P = 'app.test.mjs'
const INV_CRITERION = { id: 'AC1', text: '機能 A の今の振る舞いを変えない', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'invariant' }
const invGoal = () => goalContract('gv1', { criteria: [INV_CRITERION] })
// 設計の契約の U1 に pins を置き、covers を振る舞い不変の基準 AC1 にする。
const pinsDesign = (pins = [PIN_P], tests = ['app.test.mjs']) => (repo) => {
  const d = designContract('gv1', 'dv1')
  d.units[0] = { ...d.units[0], tests, pins, covers: ['AC1'] }
  return d
}
// 2 単位（U1 の a は固定のファイル、U2 の b は変わるケースのテスト）。
const pinsDesign2 = (repo) => {
  const d = designContract2()
  d.units[0] = { ...d.units[0], pins: [A], covers: ['AC1'] }
  d.units[1] = { ...d.units[1], pins: [], covers: ['AC1'] }
  return d
}
const setupPins = (t, opts = {}) => setupBefore(t, { goal: invGoal(), design: pinsDesign(), ...opts })
// 固定のファイルの実装の前の結果の行（通ったなら code: 0・ok: true、落ちたなら code: 1・ok: false）。
const pinRow = ({ green = true, hash = 'th1', code, ok, unit = 'U1', p = PIN_P } = {}) => beforeResult({ unit, path: p, hash, code: code !== undefined ? code : (green ? 0 : 1), ok: ok !== undefined ? ok : green })
const pinBeforeRun = (row = pinRow(), extra = {}) => beforeRun({ pins: [PIN_P], results: [row], ...extra })
// 実装の後の段 after（#327）の結果。
const afterRun = ({ key = 'ik1', ok = true, readable = true, p = PIN_P } = {}) => ({
  key, readable, baseline: { code: 0, log: 'tests/after-base.log' },
  results: readable ? [{ unit: 'U1', path: p, hash: 'th1', code: ok === true ? 0 : (ok === false ? 1 : null), log: 'tests/after-p.log', ok }] : [],
})
const plainText = (x) => String(x).replace(/`/g, '')
const reasonsHave = (n, text) => (n.output.reasons || []).some((r) => plainText(r).includes(text))
const PIN_GAP = (p, why) => `固定のテストに今の中身の緑の記録が無い: ${p}（${why}）`
const MUTANTS_REASON = '固定のテストだけの単位で変異が生き残った。受け入れるなら dismiss、受け入れないなら新しい stateDir でやり直す'
// 実装の後まで済んだ run: 固定のファイルが実装の前に緑、implement の status があり、verify(full) の status を置く。
function setupPinsDone(t, verifyOver = {}, opts = {}) {
  const env = setupPins(t, { extraInit: ['--audit-phases', 'design'], ...opts })
  writeChildContract(env.state, 'implement', 'status.json', implementStatusDone())
  writeChildContract(env.state, 'verify', 'status.json', verifyContract({ before: pinBeforeRun(), after: afterRun(), mutants: mutantsRun('killed'), ...verifyOver }))
  return env
}

for (const [mode, extra] of [['update', true], ['create', false]]) {
  test(`#327 loom: ${mode}、goal に振る舞い不変の基準、--test が無い、goal が照合済み → blocked（invariant_without_test）。design を呼ばない`, (t) => {
    const { state, repo, request, goal, target } = setupEnv(t)
    const r = run(['init', '--state', state, '--mode', mode, '--repo', repo, '--request', request, '--goal', goal, ...(extra ? ['--target', target] : [])])
    assert.equal(r.code, 0, JSON.stringify(r))
    writeChildContract(state, 'goal', 'goal.json', invGoal())
    writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
    for (let i = 0; i < 2; i++) {
      const n = run(['next', '--state', state])
      assert.equal(n.code, 0, JSON.stringify(n))
      assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
      assert.equal(n.output.cause, 'invariant_without_test')
      assert.ok(reasonsHave(n, 'AC1'), JSON.stringify(n.output.reasons))
      assert.ok(reasonsHave(n, 'テストの argv が無い'), JSON.stringify(n.output.reasons))
      assert.notEqual(n.output.skill, 'design')
    }
  })
}

test('#327 loom: review、goal に振る舞い不変の基準、--test が無い → 止まらず、review の並びを進む', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  assert.equal(run(['init', '--state', state, '--mode', 'review', '--repo', repo, '--request', request, '--goal', goal, '--target', target]).code, 0)
  writeChildContract(state, 'goal', 'goal.json', invGoal())
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'audit', JSON.stringify(n.output))
  assert.equal(n.output.phase, 'review')
})

test('#327 loom: 振る舞い不変の基準が無く、--test が無い → #326 までと同じ（implement を呼ぶ）', (t) => {
  const { state } = setupBefore(t, { test: null, goal: goalContract('gv1', { criteria: [{ ...INV_CRITERION, kind: 'none' }] }) })
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
})

test('#327 loom: 設計の pins が [p]、before.pins が [p]、p の行が ok: true で hash が今の test の契約と同じ → implement を呼ぶ', (t) => {
  const { state } = setupPins(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: pinBeforeRun() }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
})

test('#327 loom: 同上で p の行が ok: false、stage: before の新しい出来事 → retro（gate: verify:before）', (t) => {
  const { state } = setupPins(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: pinBeforeRun(pinRow({ green: false })), events: [beforeEvent('E1', PIN_P)] }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  assert.equal(n.output.gate, 'verify:before')
})

test('#327 loom: retro の後、p が同じ中身のまま ok: false（新しい出来事が無い） → blocked（pin_not_green、「今の実装で落ちた」）。implement を呼ばず、p を「実装の前に落ちなかったまま進んだ」と開示しない', (t) => {
  const { state } = setupPins(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: pinBeforeRun(pinRow({ green: false })), events: [beforeEvent('E1', PIN_P)] }))
  passBeforeGate(state, ['U1'])
  // test の rework が同じ中身を書いた（指紋も出来事も同じ）。
  writeChildContract(state, 'test', 'status.json', testStatusDone(TESTS_HASH, { cycle: 1 }))
  for (let i = 0; i < 2; i++) {
    const n = run(['next', '--state', state])
    assert.equal(n.code, 0, JSON.stringify(n))
    assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
    assert.equal(n.output.cause, 'pin_not_green')
    assert.ok(reasonsHave(n, PIN_GAP(PIN_P, '今の実装で落ちた')), JSON.stringify(n.output.reasons))
    assert.ok(reasonsHave(n, '新しい stateDir でやり直す'), JSON.stringify(n.output.reasons))
    assert.notEqual(n.output.skill, 'implement')
  }
  assert.ok(!disclosed(state, PIN_P), JSON.stringify(readContract(state, KIND.LOOM_STATUS).unseen))
})

test('#327 loom: p の行が ok: null → blocked（「実装の前の実行に終了コードが無い」）。retro を呼ばない', (t) => {
  const { state } = setupPins(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: pinBeforeRun(pinRow({ code: null, ok: null })) }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
  assert.equal(n.output.cause, 'pin_not_green')
  assert.ok(reasonsHave(n, PIN_GAP(PIN_P, '実装の前の実行に終了コードが無い')), JSON.stringify(n.output.reasons))
  assert.notEqual(n.output.skill, 'retro')
})

test('#327 loom: before.readable: false で設計に pins がある → blocked（「実装の前の結果を読めない」）', (t) => {
  const { state } = setupPins(t)
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ pins: [PIN_P], readable: false, results: [] }) }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
  assert.equal(n.output.cause, 'pin_not_green')
  assert.ok(reasonsHave(n, PIN_GAP(PIN_P, '実装の前の結果を読めない')), JSON.stringify(n.output.reasons))
})

test('#327 loom: 実装の前で、before.pins が設計の pins と違う → verify（mode: before）を呼ぶ', (t) => {
  const { state } = setupPins(t)
  // テストのファイルは同じ（tests_hash は等しい）で、前の before は p を固定のファイルとして流していない。
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before: beforeRun({ pins: [], results: [beforeResult({ code: 1, ok: true })] }) }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'verify', JSON.stringify(n.output))
  assert.equal(n.output.mode, 'before')
  assert.equal(n.output.command, 'before')
})

test('#327 loom: 実装の後、test の契約の p の hash が before の p の行の hash と違う → blocked（「緑の記録の後に中身が変わった」）。before を呼ばず、complete しない', (t) => {
  const { state } = setupPinsDone(t)
  writeChildContract(state, 'test', 'status.json', testStatusDone([{ path: PIN_P, hash: 'th2' }]))
  for (let i = 0; i < 2; i++) {
    const n = run(['next', '--state', state])
    assert.equal(n.code, 0, JSON.stringify(n))
    assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
    assert.equal(n.output.cause, 'pin_not_green')
    assert.ok(reasonsHave(n, PIN_GAP(PIN_P, '緑の記録の後に中身が変わった')), JSON.stringify(n.output.reasons))
    assert.notEqual(n.output.mode, 'before')
  }
})

test('#327 loom: 実装の後、固定のファイルがある run で、変わるケースのテストが test の差し戻しで書き直される → before を呼ばない（#326 のまま）', (t) => {
  const { state } = setupBefore(t, { two: true, goal: invGoal(), design: pinsDesign2, extraInit: ['--audit-phases', 'design'] })
  const before = beforeRun({
    testsHash: [{ path: A, hash: 'ha1' }, { path: B, hash: 'hb1' }],
    pins: [A],
    results: [pinRow({ unit: 'U1', p: A, hash: 'ha1' }), beforeResult({ unit: 'U2', path: B, hash: 'hb1', code: 1, ok: true })],
  })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before }))
  assert.equal(run(['next', '--state', state]).output.skill, 'implement')
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  writeChildContract(state, 'verify', 'status.json', verifyContract({ before, after: afterRun({ p: A }), mutants: mutantsRun('killed') }))
  // test の差し戻しで b だけが書き直された。
  writeChildContract(state, 'test', 'status.json', testStatus2('ha1', 'hb2'))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.notEqual(n.output.mode, 'before', JSON.stringify(n.output))
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
})

test('#327 loom: 実装の後、設計の pins に before.pins に無い path がある → blocked（「実装の前に固定のテストとして流していない」）', (t) => {
  const { state } = setupPinsDone(t, { before: beforeRun({ pins: [], results: [pinRow()] }) })
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
  assert.equal(n.output.cause, 'pin_not_green')
  assert.ok(reasonsHave(n, PIN_GAP(PIN_P, '実装の前に固定のテストとして流していない')), JSON.stringify(n.output.reasons))
})

test('#327 loom: 変わるケースのテスト f が同じ中身のまま ok: false で retro を経ており、固定のファイルは緑 → implement を呼び、f を開示する（#326 のまま）', (t) => {
  const { state } = setupBefore(t, { two: true, goal: invGoal(), design: pinsDesign2 })
  const before = beforeRun({
    testsHash: [{ path: A, hash: 'ha1' }, { path: B, hash: 'hb1' }],
    pins: [A],
    results: [pinRow({ unit: 'U1', p: A, hash: 'ha1' }), beforeResult({ unit: 'U2', path: B, hash: 'hb1', code: 0, ok: false })],
  })
  writeChildContract(state, 'verify', 'status.json', verifyBeforeContract({ before, events: [beforeEvent('E1', B, 'U2')] }))
  passBeforeGate(state, ['U2'])
  writeChildContract(state, 'test', 'status.json', testStatus2())
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'implement', JSON.stringify(n.output))
  assert.ok(disclosed(state, B), JSON.stringify(readContract(state, KIND.LOOM_STATUS).unseen))
  assert.ok(!disclosed(state, A))
})

test('#327 loom: verify の after に ok: false（after.key が今の impl_key）、checks.key・e2e.key が null、verify が complete → verify full を呼び直さず、retro（gate: verify）を呼ぶ', (t) => {
  const { state } = setupPinsDone(t, {
    checks: { passed: null, key: null, results: [] },
    e2e: null,
    mutants: null,
    after: afterRun({ ok: false }),
    events: [{ id: 'E1', cycle: 1, stage: 'after', kind: 'verify_failed', text: `固定のテストが実装の後に落ちた: ${PIN_P}`, ref: PIN_P, unit: 'U1' }],
  })
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  assert.equal(n.output.gate, 'verify')
})

test('#327 loom: 固定のファイルが緑、after が全て ok: true、checks.passed: true、他に落ちたものが無い → complete', (t) => {
  const { state } = setupPinsDone(t)
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
})

// T が固定のファイルだけの単位（U1）の変異が生き残った run。
const survivedPinsOnly = (t) => setupPinsDone(t, { mutants: mutantsRun('survived') })
const MUTANTS_ITEM = 'mutants:U1:ik1'

test('#327 loom: 同上で、T が固定のファイルだけの単位の mutants.results に survived → retro を呼ばず needs_input（項目 mutants:<unit>:<key>、本文に path・why）', (t) => {
  const { state } = survivedPinsOnly(t)
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.stop, 'needs_input', JSON.stringify(n.output))
  assert.notEqual(n.output.skill, 'retro')
  const q = (n.output.questions || []).find((x) => x.id === MUTANTS_ITEM)
  assert.ok(q, JSON.stringify(n.output.questions))
  assert.ok(q.text.includes('app.mjs') && q.text.includes('戻り値を変える'), JSON.stringify(q))
})

test('#327 loom: 同上で、その項目を dismiss した後 → complete', (t) => {
  const { state } = survivedPinsOnly(t)
  assert.equal(run(['next', '--state', state]).output.stop, 'needs_input')
  assert.equal(run(['dismiss', '--state', state, '--id', MUTANTS_ITEM, '--reason', '固定の範囲の外の変異なので受け入れる']).code, 0)
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
})

test('#327 loom: 同上で、その項目を answer した後 → complete（今の answered は answer も dismiss と同じく受け入れとして読む）', (t) => {
  const { state } = survivedPinsOnly(t)
  assert.equal(run(['next', '--state', state]).output.stop, 'needs_input')
  assert.equal(run(['answer', '--state', state, '--id', MUTANTS_ITEM, '--text', '受け入れる']).code, 0)
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
})

test('#327 loom: 同上の needs_input の status → 項目の reason が固定の文、text に単位と変異の path・why', (t) => {
  const { state } = survivedPinsOnly(t)
  const n = run(['next', '--state', state])
  const q = (n.output.questions || []).find((x) => x.id === MUTANTS_ITEM)
  assert.ok(q, JSON.stringify(n.output.questions))
  assert.equal(plainText(q.reason), MUTANTS_REASON)
  assert.equal(plainText(q.text), '単位 U1: app.mjs（戻り値を変える）')
  const st = readContract(state, KIND.LOOM_STATUS)
  const sq = st.questions.find((x) => x.id === MUTANTS_ITEM)
  assert.ok(sq, JSON.stringify(st.questions))
  assert.equal(plainText(sq.text), `${MUTANTS_REASON}: 単位 U1: app.mjs（戻り値を変える）`)
})

test('#327 loom: 同上の後に実装が変わり（mutants.key が変わる）、また生き残る → 新しい項目で needs_input', (t) => {
  const { state } = survivedPinsOnly(t)
  assert.equal(run(['next', '--state', state]).output.stop, 'needs_input')
  assert.equal(run(['dismiss', '--state', state, '--id', MUTANTS_ITEM, '--reason', '受け入れる']).code, 0)
  assert.equal(run(['next', '--state', state]).output.stop, 'complete')
  const v2 = verifyContract({ before: pinBeforeRun(), after: afterRun({ key: 'ik2' }), mutants: mutantsRun('survived', 'ik2') })
  v2.impl_key = 'ik2'
  v2.checks = { ...v2.checks, key: 'ik2' }
  v2.e2e = { ...v2.e2e, key: 'ik2' }
  writeChildContract(state, 'verify', 'status.json', v2)
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input', JSON.stringify(n.output))
  assert.ok((n.output.questions || []).some((x) => x.id === 'mutants:U1:ik2'), JSON.stringify(n.output.questions))
  assert.ok(!(n.output.questions || []).some((x) => x.id === MUTANTS_ITEM))
})

test('#327 loom: T に変わるケースのテストも持つ単位の survived → retro（gate: verify）。needs_input の項目を作らない', (t) => {
  const tests = ['app.test.mjs', 'pin.test.mjs']
  const { state } = setupPins(t, { design: pinsDesign(['pin.test.mjs'], tests), extraInit: ['--audit-phases', 'design'] })
  const testsHash = [{ path: 'app.test.mjs', hash: 'th1' }, { path: 'pin.test.mjs', hash: 'tp1' }]
  writeChildContract(state, 'test', 'status.json', testStatusDone(testsHash))
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  const before = beforeRun({
    testsHash,
    pins: ['pin.test.mjs'],
    results: [beforeResult({ path: 'app.test.mjs', hash: 'th1', code: 1, ok: true }), pinRow({ p: 'pin.test.mjs', hash: 'tp1' })],
  })
  const after = { ...afterRun({ p: 'pin.test.mjs' }), results: [{ unit: 'U1', path: 'pin.test.mjs', hash: 'tp1', code: 0, log: 'tests/after-p.log', ok: true }] }
  writeChildContract(state, 'verify', 'status.json', verifyContract({ before, after, mutants: mutantsRun('survived') }))
  const n = run(['next', '--state', state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  assert.equal(n.output.gate, 'verify')
  assert.ok(!readContract(state, KIND.LOOM_STATUS).questions.some((q) => q.id.startsWith('mutants:')))
})

// ---------------- 入口と playbook（#341）: loom の references/design.md「テストで示す振る舞い」A〜G ----------------
// 検査は tests/helpers/loom-entry.mjs の、plugin のディレクトリを引数に取る関数。本物の木で正例を流し、
// 負例は一時ディレクトリに設計どおりの最小の木（ENTRY_DIRS）を組んで、1 か所だけ変えて流す（基準の木が違反 0 件であることも照らす）。

const PLUGIN = realpathSync(path.join(ROOT, 'plugins', 'loom'))
const LEDGER_CLI = path.join(PLUGIN, 'skills', 'ledger', 'scripts', 'ledger-cli.mjs')
const kinds = (ps) => ps.map((p) => p.kind)
const has = (ps, kind, skill) => ps.some((p) => p.kind === kind && (skill === undefined || p.skill === skill || (p.detail || '').includes(skill)))
const show = (ps) => JSON.stringify(ps, null, 1)

// 基準の fixture の木: router（ディレクトリ loom）、12 の playbook、fm-run の内部スキル 1 つ。
const PLAYBOOKS = ['goal', 'design', 'test', 'implement', 'verify', 'audit', 'retro', 'probe', 'locate', 'ledger', 'prd-spec', 'fm-run']
const ENTRY_DIRS = ['loom', ...PLAYBOOKS, 'fm-extract']
// 名前つき Workflow と呼ぶスキル（ディレクトリ名）。
const WF_OWNER = { 'audit-run': 'audit', 'design-run': 'design', 'goal-run': 'goal', 'implement-run': 'implement', 'locate-run': 'locate', 'prd-spec-run': 'prd-spec', 'probe-run': 'probe', 'test-run': 'test', 'verify-run': 'verify' }
const BODY_LINE = '本文は `node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>` で出して従う。出せなければ止まって報告する。'
// 呼ぶ側（router のディレクトリ loom・audit・design・retro）ごとに 1 つの規則。`*` は末尾の引数の位置にだけ置く。
const ruleOf = (caller) => `Bash(node <plugin の skills の絶対 path>/${caller}/../ledger/scripts/ledger-cli.mjs body *)`
const RULES = ['loom', 'audit', 'design', 'retro'].map(ruleOf)
// 呼ぶ側の位置に `*` を置いた 1 つの規則（install 先の外の .js を流すコマンドにも当たる）。
const WIDE_RULE = 'Bash(node <plugin の skills の絶対 path>/*/../ledger/scripts/ledger-cli.mjs body *)'
const callTable = (names) => `## 呼ぶ\n\n${BODY_LINE}\n\n| 呼ぶ | 条件 |\n|---|---|\n${names.map((n) => `| \`${n}\` | 条件 |`).join('\n')}\n`

function entryTree(t) {
  const root = tmp(t, 'loom-entry-')
  const skills = path.join(root, 'skills')
  for (const d of ENTRY_DIRS) {
    const isRouter = d === 'loom'
    const fm = ['---', `name: ${isRouter ? 'router' : d}`, 'description: >', `  ${d} の fixture。`, `  対象外: 通しの依頼（loom:router）`]
    if (!isRouter) fm.push('disable-model-invocation: true')
    fm.push('---')
    const body = [`# ${d}`, '']
    if (isRouter) body.push(callTable(ALLOWED_EDGES.loom), '## playbook', '', '| playbook | いつ使うか |', '|---|---|', ...PLAYBOOKS.map((n) => `| \`${n}\` | ${n} だけを頼まれたとき |`), '')
    else if (ALLOWED_EDGES[d]) body.push(callTable(ALLOWED_EDGES[d]))
    if (d === 'fm-run') body.push('内部スキルは `/loom:fm-extract` で呼ぶ。', '')
    for (const [wf, owner] of Object.entries(WF_OWNER)) if (owner === d) body.push('```js', `Workflow({ name: "loom:${wf}" })`, '```', '')
    mkdirSync(path.join(skills, d), { recursive: true })
    writeFileSync(path.join(skills, d, 'SKILL.md'), `${fm.join('\n')}\n${body.join('\n')}`)
    if (!isRouter) {
      mkdirSync(path.join(skills, d, 'agents'), { recursive: true })
      writeFileSync(path.join(skills, d, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
    }
  }
  mkdirSync(path.join(skills, 'audit', 'scripts'), { recursive: true })
  writeFileSync(path.join(skills, 'audit', 'scripts', 'audit-cli.mjs'), "throw new Error('先に goal の next を実行する')\n")
  mkdirSync(path.join(root, 'workflows'), { recursive: true })
  for (const [wf, owner] of Object.entries(WF_OWNER)) {
    writeFileSync(path.join(root, 'workflows', `${wf}.js`), `export const meta = {\n  name: '${wf}',\n  description: '${owner} の波を流す',\n  whenToUse: '${owner} から呼ぶ。直接は起動しない',\n}\nconst x = 'prompt: 役は台帳を読む'\n`)
  }
  writeFileSync(path.join(root, 'README.md'), `# loom\n\n\`/loom:router <依頼>\`\n\n許可:\n\n${RULES.map((r) => `- \`${r}\``).join('\n')}\n`)
  for (const d of ['.claude-plugin', '.codex-plugin']) {
    mkdirSync(path.join(root, d), { recursive: true })
    writeFileSync(path.join(root, d, 'plugin.json'), '{"description": "router（loom:router）"}\n')
  }
  return root
}
const fileOf = (root, ...p) => path.join(root, ...p)
function edit(file, fn) { writeFileSync(file, fn(readFileSync(file, 'utf8'))) }
const skillMd = (root, d) => fileOf(root, 'skills', d, 'SKILL.md')
function addSkill(root, d, { fm = '', withYaml = false } = {}) {
  mkdirSync(fileOf(root, 'skills', d), { recursive: true })
  writeFileSync(skillMd(root, d), `---\nname: ${d}\ndescription: 新しいスキル。対象外: 通しの依頼（loom:router）\n${fm}---\n# ${d}\n`)
  if (withYaml) {
    mkdirSync(fileOf(root, 'skills', d, 'agents'), { recursive: true })
    writeFileSync(fileOf(root, 'skills', d, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n')
  }
}
const allChecks = (root) => [
  ...checkHidden(root), ...checkIndex(root), ...checkCallGraph(root), ...checkReferences(root), ...checkBodyCommands(root),
  ...checkRouterDescription(root), ...checkWorkflowMeta(root), ...loomLoomHits(eScopeFiles(root)),
]

test('#341 基準の fixture の木は A・B・C・E・G のどの検査にも違反 0 件（負例の対照）', (t) => {
  const root = entryTree(t)
  assert.deepEqual(allChecks(root), [])
})

// ---------- A. 隠していること ----------

test('#341 A: 本物の skills で、disable-model-invocation: true を持たないスキルがちょうど 1 つで name が router、user-invocable: false が無く、router を除く全てが agents/openai.yaml の policy.allow_implicit_invocation: false を持ち、router は持たない', () => {
  const ps = checkHidden(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

const A_NEGATIVES = [
  ['兄弟の 1 つから disable-model-invocation: true を外す', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', '')), 'not-hidden', 'audit'],
  ['兄弟の 1 つを user-invocable: false だけにする', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', 'user-invocable: false\n')), 'not-hidden', 'audit'],
  ['兄弟の 1 つに user-invocable: false を足す（両方の欄）', (r) => edit(skillMd(r, 'audit'), (s) => s.replace('disable-model-invocation: true\n', 'disable-model-invocation: true\nuser-invocable: false\n')), 'user-invocable', 'audit'],
  ['router に disable-model-invocation: true を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('name: router\n', 'name: router\ndisable-model-invocation: true\n')), 'entry-hidden', 'loom'],
  ['frontmatter の欄の無い新しいスキルを足す', (r) => addSkill(r, 'bar', { withYaml: true }), 'not-hidden', 'bar'],
  ['兄弟の 1 つの agents/openai.yaml を消す', (r) => unlinkSync(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml')), 'openai-missing', 'audit'],
  ['兄弟の 1 つの値を true にする', (r) => edit(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml'), (s) => s.replace('false', 'true')), 'openai-implicit', 'audit'],
  ['policy の外（interface の下）に allow_implicit_invocation: false を書く', (r) => writeFileSync(fileOf(r, 'skills', 'audit', 'agents', 'openai.yaml'), 'interface:\n  allow_implicit_invocation: false\npolicy:\n  other: 1\n'), 'openai-implicit', 'audit'],
  ['router に allow_implicit_invocation: false の agents/openai.yaml を置く', (r) => { mkdirSync(fileOf(r, 'skills', 'loom', 'agents'), { recursive: true }); writeFileSync(fileOf(r, 'skills', 'loom', 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n') }, 'entry-hidden-codex', 'loom'],
  ['新しいスキルを足し、agents/openai.yaml を置かない', (r) => addSkill(r, 'bar', { fm: 'disable-model-invocation: true\n' }), 'openai-missing', 'bar'],
]
for (const [what, mutate, kind, skill] of A_NEGATIVES) {
  test(`#341 A 負例: ${what} → ${kind}（${skill}）で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkHidden(root)
    assert.ok(has(ps, kind, skill), show(ps))
  })
}

// ---------- B. 索引と実在の 1 対 1 ----------

test('#341 B: 本物の router の ## playbook の名前の集合が、skills から router と fm-run の内部スキルを除いた集合と等しく、どの行も「いつ使うか」が空でなく、どの名前でも ledger の body が終了コード 0', () => {
  const ps = checkIndex(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
  const rows = indexRows(PLUGIN)
  assert.ok(rows && rows.length > 0, '索引の行がある')
  for (const { name } of rows) {
    const r = spawnSync(process.execPath, [LEDGER_CLI, 'body', name], { encoding: 'utf8' })
    assert.equal(r.status, 0, `body ${name}: ${r.stdout}${r.stderr}`)
    assert.ok(r.stdout.startsWith('SKILL_DIR='), `body ${name} の 1 行目`)
  }
})

test('S12 の 4: 公開した issue が呼び出し候補から隠れ（frontmatter と agents/openai.yaml）、router の ## playbook と ## 呼ぶ に行を持ち、body issue が出せる', () => {
  const md = readFileSync(path.join(PLUGIN, 'skills', 'issue', 'SKILL.md'), 'utf8')
  assert.match(md, /^disable-model-invocation: true$/m)
  assert.match(readFileSync(path.join(PLUGIN, 'skills', 'issue', 'agents', 'openai.yaml'), 'utf8'), /allow_implicit_invocation: false/)
  assert.ok(indexRows(PLUGIN).some((r) => r.name === 'issue'), '索引に issue の行がある')
  const calls = firstTable(section(readFileSync(path.join(PLUGIN, 'skills', 'loom', 'SKILL.md'), 'utf8'), '呼ぶ'))
  assert.ok(calls.rows.some((c) => nameCell(c[0]) === 'issue'), '## 呼ぶ に issue の行がある')
  const r = spawnSync(process.execPath, [LEDGER_CLI, 'body', 'issue'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(r.stdout.startsWith('SKILL_DIR='))
})

const B_NEGATIVES = [
  ['locate の行を消す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace(/^\| `locate` .*\n/m, '')), 'missing', 'locate'],
  ['実在しない foo の行を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `foo` | foo のとき |\n| `goal` | goal だけ')), 'extra', 'foo'],
  ['fm-extract の行を足す', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `fm-extract` | 抽出のとき |\n| `goal` | goal だけ')), 'internal', 'fm-extract'],
  ['同じ名前の行が 2 つ', (r) => edit(skillMd(r, 'loom'), (s) => s.replace('| `goal` | goal だけ', '| `goal` | 二重 |\n| `goal` | goal だけ')), 'duplicate', 'goal'],
  ['「いつ使うか」が空', (r) => edit(skillMd(r, 'loom'), (s) => s.replace(/^\| `probe` \| .* \|$/m, '| `probe` |  |')), 'empty-when', 'probe'],
  ['skills に新しいディレクトリ bar を足し、索引に足さない', (r) => addSkill(r, 'bar', { fm: 'disable-model-invocation: true\n', withYaml: true }), 'missing', 'bar'],
]
for (const [what, mutate, kind, skill] of B_NEGATIVES) {
  test(`#341 B 負例: ${what} → ${kind}（${skill}）で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkIndex(root)
    assert.ok(has(ps, kind, skill), show(ps))
  })
}

// ---------- C. 兄弟を読む形（INV-5 と呼び出しの文） ----------

test('#341 C（INV-5）: 本物の全ての SKILL.md の ## 呼ぶ の 1 列目（ディレクトリ名）から作ったグラフが許した辺に含まれ、循環が無く、router の辺がちょうど 8 で、## 呼ぶ を持つ SKILL.md は節の中に ledger-cli.mjs body の行を持つ', () => {
  const ps = checkCallGraph(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の loom-core.mjs の decide が返しうる skill の値が、全て router の ## 呼ぶ の行にある', () => {
  const t = firstTable(section(readFileSync(path.join(PLUGIN, 'skills', 'loom', 'SKILL.md'), 'utf8'), '呼ぶ'))
  assert.ok(t, 'router に ## 呼ぶ の表がある')
  const rows = new Set(t.rows.map((c) => nameCell(c[0])))
  const values = decideSkills(PLUGIN)
  assert.ok(values.length >= 7, `decide の skill の値を拾えた: ${values}`)
  for (const v of values) assert.ok(rows.has(v), `decide が返す skill: '${v}' が router の ## 呼ぶ に無い`)
})

test('#341 C: 本物の走査の範囲に、自分以外のスキルの公開名を指す loom:<名前> と、兄弟の SKILL.md を Read で読ませる path が無い', () => {
  const ps = checkReferences(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の全ての SKILL.md と plugins/loom/README.md の ledger-cli.mjs body の行が全て node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body で始まり、README の allow rule に当たる', () => {
  const ps = checkBodyCommands(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 C: 本物の README の allow rule のどれも、install 先の外へ出るコマンド（`..` で外の .js を流す形・空白で別の path を挟む形）に当たらない', () => {
  const skills = realpathSync(path.join(PLUGIN, 'skills'))
  const rules = allowRules(readFileSync(path.join(PLUGIN, 'README.md'), 'utf8')).map((r) => r.replace(/^node <[^>]+>/, `node ${skills}`))
  assert.ok(rules.length > 0, 'README に allow rule がある')
  for (const cmd of escapeCommands(skills, ['loom', 'audit', 'design', 'retro'])) {
    const hit = rules.find((r) => ruleMatches(r, cmd))
    assert.equal(hit, undefined, `${hit} が ${cmd} に当たる`)
  }
})

test('#341 C: 規則の照合は * を空白・/・.. を含む任意の文字列としてコマンドの全体に当てる（呼ぶ側の位置の * は外へ出るコマンドに当たり、呼ぶ側を固定した規則は当たらない）', () => {
  const S = '/p/skills'
  const wide = `node ${S}/*/../ledger/scripts/ledger-cli.mjs body *`
  const narrow = `node ${S}/audit/../ledger/scripts/ledger-cli.mjs body *`
  const ok = `node ${S}/audit/../ledger/scripts/ledger-cli.mjs body probe`
  assert.ok(ruleMatches(wide, ok) && ruleMatches(narrow, ok))
  assert.ok(ruleMatches(narrow, `${ok} --x a b`), '末尾の * は空白を含む')
  assert.ok(!ruleMatches(narrow, `x ${ok}`), '全体に当てる（前に別の語があれば当たらない）')
  for (const cmd of escapeCommands(S, ['audit'])) {
    // 先頭に別の path を置く形は、どちらの規則にも当たらない（接頭辞の固定で拒む）。
    if (cmd.startsWith(`node ${S}/`)) assert.ok(ruleMatches(wide, cmd), `呼ぶ側の位置の * は ${cmd} に当たる`)
    assert.ok(!ruleMatches(narrow, cmd), `呼ぶ側を固定した規則は ${cmd} に当たらない`)
  }
  assert.ok(!ruleMatches(narrow, `node ${S}/audit/scripts/../../ledger/scripts/ledger-cli.mjs body probe`), 'scripts/../../ledger の形は呼ぶ側を固定した規則に当たらない')
})

const C_NEGATIVES = [
  // 設計は「規則に当たらないとして落ちる」とするが、規則の * は / と .. を含む任意の文字列に当たるので、この行は規則には当たる。
  // 同じ C の行の「node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body で始まる」の形で落ちる。
  // 呼ぶ側を固定した規則には当たらず（rule-mismatch）、行の形でも落ちる（body-form）。
  ['audit の本文の body の行を node [SKILL_DIR]/scripts/../../ledger/scripts/ledger-cli.mjs body probe にする', checkBodyCommands,
    (r) => edit(skillMd(r, 'audit'), (s) => s.replace('`node [SKILL_DIR]/../ledger/scripts/ledger-cli.mjs body <名前>`', '`node [SKILL_DIR]/scripts/../../ledger/scripts/ledger-cli.mjs body probe`')), [['body-form', 'audit'], ['rule-mismatch', 'audit']]],
  ['README の allow rule を loom（router）の 1 つだけにする', checkBodyCommands,
    (r) => edit(fileOf(r, 'README.md'), (s) => s.split('\n').filter((l) => !RULES.slice(1).some((x) => l.includes(x))).join('\n')), [['rule-mismatch', 'audit'], ['rule-mismatch', 'design'], ['rule-mismatch', 'retro']]],
  ['README の allow rule を呼ぶ側の位置に * を置いた 1 つの規則にする', checkBodyCommands,
    (r) => edit(fileOf(r, 'README.md'), (s) => `${s.split('\n').filter((l) => !RULES.some((x) => l.includes(x))).join('\n')}\n- \`${WIDE_RULE}\`\n`), [['rule-too-broad']]],
  ['audit の本文に「`loom:probe` を呼ぶ」', checkReferences, (r) => edit(skillMd(r, 'audit'), (s) => `${s}\n\`loom:probe\` を呼ぶ。\n`), [['skill-reference', 'audit']]],
  ['audit の scripts の拒否の文に「先に loom:goal の next を実行する」', checkReferences,
    (r) => writeFileSync(fileOf(r, 'skills', 'audit', 'scripts', 'audit-cli.mjs'), "throw new Error('先に loom:goal の next を実行する')\n"), [['skill-reference', 'audit']]],
  ['workflows の役の prompt に「`loom:audit` を呼ぶ」', checkReferences,
    (r) => edit(fileOf(r, 'workflows', 'audit-run.js'), (s) => s.replace('役は台帳を読む', '役は `loom:audit` を呼ぶ')), [['skill-reference', 'workflows/audit-run.js']]],
  ['router の本文に [SKILL_DIR]/../goal/SKILL.md を読む文', checkReferences, (r) => edit(skillMd(r, 'loom'), (s) => `${s}\n\`[SKILL_DIR]/../goal/SKILL.md\` を Read で読む。\n`), [['read-path', 'loom']]],
  ['## 呼ぶ の行が今の `loom:goal` の形', checkCallGraph, (r) => edit(skillMd(r, 'design'), (s) => s.replace('| `goal` | 条件 |', '| `loom:goal` | 条件 |')), [['not-name-form', 'design']]],
  ['probe の ## 呼ぶ に `audit`', checkCallGraph, (r) => edit(skillMd(r, 'probe'), (s) => `${s}\n${callTable(['audit'])}`), [['edge-not-allowed', 'probe']]],
  ['goal → design と design → goal', checkCallGraph, (r) => edit(skillMd(r, 'goal'), (s) => `${s}\n${callTable(['design'])}`), [['cycle']]],
]
for (const [what, check, mutate, expected] of C_NEGATIVES) {
  test(`#341 C 負例: ${what} → 落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = check(root)
    for (const [kind, skill] of expected) assert.ok(has(ps, kind, skill), `${kind} ${skill ?? ''}: ${show(ps)}`)
  })
}

// ---------- D. 通しの流れが変わらないこと ----------
// create・update・review と #326 の関門の通しテスト（このファイルの上）、tests/loom-verify.test.mjs、tests/loom-audit-probe.test.mjs が
// 期待を変えずに通ることが証拠になる。C の decide の skill の値と B の body の実行で、CLI が返す段から出す本文が欠けないことを照らす。

// ---------- E. 入口の description と参照 ----------

test('#341 E: router の description が 1,024 字以内で 対象外: を持つ', () => {
  const ps = checkRouterDescription(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

test('#341 E: 走査の範囲（C の範囲と plugin の README・直下の README・2 つの plugin.json・2 つの marketplace の定義）に loom:loom が 0 件', () => {
  const extra = [path.join(ROOT, 'README.md'), path.join(ROOT, '.claude-plugin', 'marketplace.json'), path.join(ROOT, '.agents', 'plugins', 'marketplace.json')]
  const ps = loomLoomHits(eScopeFiles(PLUGIN, extra))
  assert.deepEqual(ps, [], show(ps))
})

test('#341 E 負例: router の description が 1,025 字、対象外: が無い、README に /loom:loom があると落ちる', (t) => {
  const root = entryTree(t)
  edit(skillMd(root, 'loom'), (s) => s.replace('  対象外: 通しの依頼（loom:router）\n', `  ${'あ'.repeat(1025)}\n`))
  const ps = checkRouterDescription(root)
  assert.ok(has(ps, 'description-length') && has(ps, 'description-exclusion'), show(ps))
  edit(fileOf(root, 'README.md'), (s) => `${s}\n/loom:loom <依頼>\n`)
  edit(fileOf(root, 'README.md'), (s) => `${s}\n\`loom:loom-x\` は別の名前\n`)
  assert.deepEqual(kinds(loomLoomHits(eScopeFiles(root))), ['loom-loom'], '後ろが続く別の名前（loom:loom-x）は数えない')
})

// ---------- G. 名前つき Workflow の meta ----------

test('#341 G: 本物の workflows の meta.description と whenToUse が呼ぶスキルの 1 文ずつで名前が揃い、そのスキルの SKILL.md が loom:<meta.name> を呼び、meta.name の集合が 9 つ', () => {
  const ps = checkWorkflowMeta(PLUGIN)
  assert.deepEqual(ps, [], show(ps))
})

const G_NEGATIVES = [
  ['description を長い文に戻す', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "'目標の照合を 1 つの波で流す。args の波の行の照合役を 1 体起動する'")), 'description-form'],
  ['whenToUse を消す', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace(/^ {2}whenToUse: .*\n/m, '')), 'whenToUse-form'],
  ['description と whenToUse の名前が違う', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal から呼ぶ", "'design から呼ぶ")), 'name-mismatch'],
  ['description と whenToUse が audit なのに audit の SKILL.md に loom:goal-run の呼び出しが無い', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "'audit の波を流す'").replace("'goal から呼ぶ", "'audit から呼ぶ")), 'no-callsite'],
  ['description を空にする', (r) => edit(fileOf(r, 'workflows', 'goal-run.js'), (s) => s.replace("'goal の波を流す'", "''")), 'description-form'],
]
for (const [what, mutate, kind] of G_NEGATIVES) {
  test(`#341 G 負例: ${what} → ${kind} で落ちる`, (t) => {
    const root = entryTree(t)
    mutate(root)
    const ps = checkWorkflowMeta(root)
    assert.ok(has(ps, kind, 'goal-run.js'), show(ps))
  })
}

// ---------------- #328 症状の段 ----------------
const reproGoal = () => goalContract('gv1', { criteria: [{ id: 'AC1', text: '押しても落ちない', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'repro', symptom: { text: '押すと落ちる', cites: [{ source: 'request', quote: '機能 A を実装' }] } }] })

test('#328 create: 再現の基準があっても症状の段（verify の symptom）を呼ばず design へ進む', (t) => {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', reproGoal())
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'design', JSON.stringify(n.output))
})

test('#328 update: baseline の後、設計の前に verify の symptom（init）を呼ぶ。今の goal の版の行が揃えば design へ進む', (t) => {
  const { state, repo, request, goal, target } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'update', '--repo', repo, '--request', request, '--goal', goal, '--target', target])
  writeChildContract(state, 'goal', 'goal.json', reproGoal())
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  assert.equal(run(['next', '--state', state]).output.phase, 'baseline')
  writeChildContract(state, 'audit', 'status-baseline.json', auditContract('baseline', 'gv1', {}))
  let n = run(['next', '--state', state])
  while (n.output.action === 'mark_baseline_done') n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'verify', JSON.stringify(n.output))
  assert.equal(n.output.mode, 'symptom')
  assert.equal(n.output.command, 'init')
  const row = (verdict, goal_version = 'gv1') => ({ criterion: 'AC1', goal_version, verdict, evidence_level: 4, command: 'node a', summary: 's', evidence: [] })
  // 古い版の行は今の版の行でない。symptom が complete したのに今の版の行が無ければ、呼び直さず止まる。
  writeChildContract(state, 'verify', 'status.json', verifyContract({ mode: 'symptom', symptom: [row('reproduced', 'gv0')] }))
  n = run(['next', '--state', state])
  assert.equal(n.output.cause, 'symptom_missing', JSON.stringify(n.output))
  // 今の版の行が揃えば症状の段を再び呼ばない（--test が無いので、起きた症状は repro_without_test で止まる）。
  writeChildContract(state, 'verify', 'status.json', verifyContract({ mode: 'symptom', symptom: [row('reproduced')] }))
  n = run(['next', '--state', state])
  assert.equal(n.output.cause, 'repro_without_test', JSON.stringify(n.output))
})

// ---------------- #329 数値の基準 ----------------
const numGoal = () => goalContract('gv1', { criteria: [{ id: 'AC1', text: 'p95 が 200ms 以下', cites: [{ source: 'request', quote: '機能 A を実装' }], kind: 'numeric', fail: { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: '機能 A を実装' }] } }] })
const measureFile = (env, spec = [{ criterion: 'AC1', argv: ['node', 'bench.mjs'], runs: 5 }]) => {
  const f = path.join(env.root, 'measure.json')
  writeFileSync(f, JSON.stringify(spec))
  return f
}
const side = (over = {}) => ({ runs: 5, failed: 0, median: 100, min: 99, max: 102, errors: 0, work_min: 10, configs: ['c1'], ...over })
const numRow = (phase, key, over = {}) => ({
  criterion: 'AC1', phase, key, verdict: phase === 'after' ? 'improved' : null, threshold: 'met', reasons: [], unit: 'ms',
  base: phase === 'after' ? side({ median: 250, min: 249, max: 253 }) : side(), after: phase === 'after' ? side() : null,
  review: { verdict: 'sound', limiter: 'CPU', checks: { both_sides_tuned: true, within_limits: true, reproducible: true, matters: true }, summary: 'CPU が制限要因' }, ...over,
})
const numItem = (c, ver) => `numeric:${c}:${ver}`

for (const mode of ['update', 'create']) {
  test(`#329 loom: ${mode}、goal に数値の基準、--measure が無い、goal が照合済み → blocked（numeric_without_measure）。design を呼ばない`, (t) => {
    const { state, repo, request, goal, target } = setupEnv(t)
    assert.equal(run(['init', '--state', state, '--mode', mode, '--repo', repo, '--request', request, '--goal', goal, ...(mode === 'update' ? ['--target', target] : [])]).code, 0)
    writeChildContract(state, 'goal', 'goal.json', numGoal())
    writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
    for (let i = 0; i < 2; i++) {
      const n = run(['next', '--state', state])
      assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
      assert.equal(n.output.cause, 'numeric_without_measure')
      assert.ok(reasonsHave(n, 'AC1') && reasonsHave(n, '--measure'), JSON.stringify(n.output.reasons))
    }
  })
}

test('#329 loom: --measure が基準の一部しか持たなければ、足りない基準の id で numeric_without_measure', (t) => {
  const env = setupEnv(t)
  const g = numGoal()
  g.criteria.push({ ...g.criteria[0], id: 'AC2' })
  const mf = measureFile(env)
  assert.equal(run(['init', '--state', env.state, '--mode', 'create', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--measure', mf]).code, 0)
  writeChildContract(env.state, 'goal', 'goal.json', g)
  writeChildContract(env.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  const n = run(['next', '--state', env.state])
  assert.equal(n.output.cause, 'numeric_without_measure')
  assert.ok(reasonsHave(n, 'AC2') && !reasonsHave(n, 'AC1'), JSON.stringify(n.output.reasons))
})

test('#329 loom init: --measure が JSON でない・配列でない・criterion が無い・mode plan なら拒む', (t) => {
  const env = setupEnv(t)
  const base = ['init', '--state', env.state, '--mode', 'create', '--repo', env.repo, '--request', env.request, '--goal', env.goal]
  const bad = path.join(env.root, 'bad.json')
  for (const text of ['not json', '{}', '[]', '[{"argv":["node"]}]', '[{"criterion":"AC1","argv":["node","b.mjs"],"runs":4}]', '[{"criterion":"AC1","argv":[]}]', '[{"criterion":"AC1","argv":["node"],"extra":1}]']) {
    writeFileSync(bad, text)
    assert.equal(run([...base, '--measure', bad]).code, 2, text)
  }
  assert.equal(run(['init', '--state', env.state, '--mode', 'plan', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--issue-repo', 'o/r', '--measure', measureFile(env)]).code, 2)
})

function numUpdate(t) {
  const env = setupEnv(t)
  const mf = measureFile(env)
  assert.equal(run(['init', '--state', env.state, '--mode', 'update', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--target', env.target, '--measure', mf]).code, 0)
  writeChildContract(env.state, 'goal', 'goal.json', numGoal())
  writeChildContract(env.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  assert.equal(run(['next', '--state', env.state]).output.phase, 'baseline')
  writeChildContract(env.state, 'audit', 'status-baseline.json', auditContract('baseline', 'gv1', {}))
  let n = run(['next', '--state', env.state])
  while (n.output.action === 'mark_baseline_done') n = run(['next', '--state', env.state])
  return { ...env, n }
}

test('#329 update: baseline の後、設計の前に verify の symptom（init）を --measure の file つきで呼ぶ', (t) => {
  const { n } = numUpdate(t)
  assert.equal(n.output.skill, 'verify', JSON.stringify(n.output))
  assert.equal(n.output.mode, 'symptom')
  assert.equal(n.output.command, 'init')
  assert.ok(existsSync(n.output.measure), n.output.measure)
  assert.deepEqual(JSON.parse(readFileSync(n.output.measure, 'utf8')), [{ criterion: 'AC1', argv: ['node', 'bench.mjs'], runs: 5 }])
})

test('#329 update: 基準側の行が判断不能なら needs_input（reason と判断不能の理由）。dismiss で design へ進み、complete の notes に「合格に数えていない」が残る', (t) => {
  const { state } = numUpdate(t)
  writeChildContract(state, 'verify', 'status.json', verifyContract({ mode: 'symptom', numeric: [numRow('base', 'gv1', { verdict: 'inconclusive', reasons: ['errors'], review: null })] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input', JSON.stringify(n.output))
  const q = n.output.questions.find((x) => x.id === numItem('AC1', 'gv1'))
  assert.ok(q, JSON.stringify(n.output.questions))
  assert.match(q.reason, /判断不能/)
  assert.match(q.text, /エラーがある/)
  assert.equal(run(['dismiss', '--state', state, '--id', numItem('AC1', 'gv1'), '--reason', '基準値なしで進める']).code, 0)
  assert.equal(run(['next', '--state', state]).output.skill, 'design')
})

test('#329 update: 基準側が sound なら止まらず design へ。symptom が complete なのに今の版の行が無ければ numeric_missing で止まり、呼び直さない', (t) => {
  const { state } = numUpdate(t)
  writeChildContract(state, 'verify', 'status.json', verifyContract({ mode: 'symptom', numeric: [numRow('base', 'gv0')] }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.cause, 'numeric_missing', JSON.stringify(n.output))
  writeChildContract(state, 'verify', 'status.json', verifyContract({ mode: 'symptom', numeric: [numRow('base', 'gv1')] }))
  assert.equal(run(['next', '--state', state]).output.skill, 'design')
})

function afterEnv(t, rows, { measure = true } = {}) {
  const env = setupEnv(t)
  const mf = measureFile(env)
  const argv = ['init', '--state', env.state, '--mode', 'create', '--repo', env.repo, '--request', env.request, '--goal', env.goal, '--check', '["node","-v"]', '--audit-phases', 'design', ...(measure ? ['--measure', mf] : [])]
  assert.equal(run(argv).code, 0)
  writeChildContract(env.state, 'goal', 'goal.json', numGoal())
  writeChildContract(env.state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(env.state, 'design', 'design.json', designContract('gv1', 'dv1'))
  writeChildContract(env.state, 'design', 'status.json', baseStatus())
  writeChildContract(env.state, 'audit', 'status-design.json', auditContract('design', 'gv1'))
  writeChildContract(env.state, 'test', 'status.json', testStatusDone())
  writeChildContract(env.state, 'implement', 'status.json', implementStatusDone())
  writeChildContract(env.state, 'verify', 'status.json', verifyContract({ numeric: rows }))
  return env
}

test('#329 create: 実装の後、数値の基準の行が合格（閾値 met・吟味 sound・悪化でない）なら complete', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'ik1', { verdict: null, base: null })])
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
})

for (const [what, over] of [['閾値に当たる（threshold failed）', { threshold: 'failed' }], ['基準側より悪化（regressed）', { verdict: 'regressed' }]]) {
  test(`#329 loom: 実装の後、数値の基準が ${what} → retro（gate: verify）を呼ぶ。complete にしない`, (t) => {
    const { state } = afterEnv(t, [numRow('after', 'ik1', over)])
    const n = run(['next', '--state', state])
    assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
    assert.equal(n.output.gate, 'verify')
  })
}

test('#329 loom: 実装の後、数値の基準が判断不能 → 差し戻さず needs_input。dismiss で complete になり、notes に「合格に数えていない」が残る', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'ik1', { verdict: 'inconclusive', reasons: ['config_mismatch'] })])
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'needs_input', JSON.stringify(n.output))
  const q = n.output.questions.find((x) => x.id.startsWith('numeric:AC1:'))
  assert.ok(q, JSON.stringify(n.output.questions))
  assert.match(q.text, /条件が両側で違う/)
  assert.equal(run(['dismiss', '--state', state, '--id', q.id, '--reason', '条件の差を承知で受け入れる']).code, 0)
  const m = run(['next', '--state', state])
  assert.equal(m.output.stop, 'complete', JSON.stringify(m.output))
  assert.ok(loomNotes(state, m).some((x) => x.includes('AC1') && x.includes('合格に数えていない')), JSON.stringify(loomNotes(state, m)))
})

test('#329 loom: 実装の後の行が今の実装の指紋でなければ numeric_missing（古い測定を合格に数えない）', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'old')])
  const n = run(['next', '--state', state])
  assert.equal(n.output.cause, 'numeric_missing', JSON.stringify(n.output))
})

test('#329 loom: 吟味が sound でない行（review: null）は合格に数えず、判断不能として扱う', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'ik1', { verdict: null, base: null, review: null })])
  const n = run(['next', '--state', state])
  assert.notEqual(n.output.stop, 'complete', JSON.stringify(n.output))
})

test('#329 loom: 閾値に当たる行が retro を経ても残る（rework の無い routes）なら complete にせず blocked（numeric_failed）', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'ik1', { threshold: 'failed' })])
  let n = run(['next', '--state', state])
  assert.equal(n.output.skill, 'retro', JSON.stringify(n.output))
  writeChildContract(state, 'retro', 'status.json', baseStatus())
  writeChildContract(state, 'retro', 'routes.json', routesContract([]))
  n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'blocked', JSON.stringify(n.output))
  assert.equal(n.output.cause, 'numeric_failed')
})

test('#329 loom: 実装の後の行が古い指紋の failed なら retro を呼ばず numeric_missing（鍵の照合）', (t) => {
  const { state } = afterEnv(t, [numRow('after', 'old', { threshold: 'failed' })])
  const n = run(['next', '--state', state])
  assert.equal(n.output.cause, 'numeric_missing', JSON.stringify(n.output))
})

// ---- #330 実験で決まる問い ----
const EXP_OUTCOMES = [{ option: '使える', observed: '終了状態 0' }, { option: '使えない', observed: 'ReferenceError' }]
const expQ = (id = 'Q2#1') => ({ id, text: 'fetch を使えるか', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' })
const expItem = (id = 'Q2#1') => ({ id, question: 'fetch を使えるか', observation: 'node -e で fetch を呼ぶ', outcomes: EXP_OUTCOMES })
const EXP_EV = [{ path: 'evidence/x.log', description: '出力' }]

function expEnv(t, { experiments = [expItem()], questions = [expQ()], answers = [], extra = {} } = {}) {
  const { state, repo, request, goal } = setupEnv(t)
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal])
  writeChildContract(state, 'goal', 'goal.json', goalContract())
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'status.json', baseStatus({
    stopped: { stop: 'needs_input', reasons: ['利用者への質問'] }, questions, experiments, experiment_answers: answers, ...extra,
  }))
  return state
}

test('#330 実験で決まる問い: design が experiment の問いだけで needs_input なら、利用者に返さず verify の experiment を呼ぶ', (t) => {
  const state = expEnv(t)
  const n = run(['next', '--state', state]).output
  assert.notEqual(n.stop, 'needs_input', JSON.stringify(n))
  assert.equal(n.skill, 'verify')
  assert.equal(n.mode, 'experiment')
  assert.equal(n.command, 'init')
})

test('#330 verify の experiment の初期化の hint は --test・--check・--measure を持ち（symptom・before と同じ引数）、init に渡した値と一致する', (t) => {
  const env = setupEnv(t)
  const { state, repo, request, goal } = env
  run(['init', '--state', state, '--mode', 'create', '--repo', repo, '--request', request, '--goal', goal,
    '--test', JSON.stringify(TEST_ARGV), '--check', '["node","-v"]', '--measure', measureFile(env)])
  writeChildContract(state, 'goal', 'goal.json', goalContract())
  writeChildContract(state, 'goal', 'status.json', baseStatus({ verified_goal_version: 'gv1' }))
  writeChildContract(state, 'design', 'status.json', baseStatus({
    stopped: { stop: 'needs_input', reasons: ['利用者への質問'] }, questions: [expQ()], experiments: [expItem()], experiment_answers: [],
  }))
  const n = run(['next', '--state', state]).output
  assert.equal(n.skill, 'verify')
  assert.equal(n.mode, 'experiment')
  assert.equal(n.command, 'init')
  assert.deepEqual(n.test, TEST_ARGV, JSON.stringify(n))
  assert.deepEqual(n.checks, [['node', '-v']], JSON.stringify(n))
  assert.ok(typeof n.measure === 'string' && existsSync(n.measure), `measure は書き出した定義の path: ${JSON.stringify(n)}`)
})

test('#330 verify の結果が出ていれば、答えを取り込む design の experiment を呼び直す（verify を二度流さない）', (t) => {
  const state = expEnv(t)
  writeChildContract(state, 'verify', 'experiments.json', { schema: 1, results: [{ id: 'Q2#1', status: 'decided', option: '使える', observed: 'o', summary: 's', evidence: EXP_EV }] })
  const n = run(['next', '--state', state]).output
  assert.equal(n.skill, 'design')
  assert.equal(n.mode, 'experiment')
  assert.equal(n.command, 'experiment')
})

test('#330 undecided の問い（design が experiments から外した後）と価値の問いは needs_input のまま利用者へ返す', (t) => {
  const state = expEnv(t, { experiments: [], questions: [{ id: 'Q1#1', text: '拡張を許すか', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }, expQ('Q2#1')] })
  const n = run(['next', '--state', state]).output
  assert.equal(n.stop, 'needs_input')
  assert.equal(n.halted_skill.skill, 'design')
  assert.deepEqual(n.questions.map((q) => q.id), ['Q1#1', 'Q2#1'])
})

test('#330 goal が needs_input なら実験の問いがあっても goal の停止が先に利用者へ返る（目標・方針の層は実験に回さない）', (t) => {
  const state = expEnv(t)
  writeChildContract(state, 'goal', 'status.json', baseStatus({ stopped: { stop: 'needs_input', reasons: ['未充足の成果あり'] }, questions: [{ id: 'O1', text: '成果 O1 を確認', recommendation: '推奨なし（テストの固定の問い）', has_recommendation: false, evidence: 'status.json', risk: '不明' }] }))
  const n = run(['next', '--state', state]).output
  assert.equal(n.stop, 'needs_input')
  assert.equal(n.halted_skill.skill, 'goal')
})

test('#330 実験で答えた問いは完了の報告の notes と status の experiments に、問い・答え・根拠つきで残る', (t) => {
  const { state } = setupBefore(t, { extraInit: ['--audit-phases', 'design'] })
  const ans = [{ id: 'Q2#1', question: 'fetch を使えるか', answer: '使える', observed: '終了状態 0 だった', evidence: EXP_EV }]
  writeChildContract(state, 'design', 'status.json', baseStatus({ experiment_answers: ans }))
  writeChildContract(state, 'implement', 'status.json', implementStatusDone())
  writeChildContract(state, 'verify', 'status.json', verifyContract({ before: beforeRun(), mutants: mutantsRun('killed') }))
  const n = run(['next', '--state', state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
  assert.deepEqual(readContract(state, KIND.LOOM_STATUS).experiments, ans)
  const notes = loomNotes(state, n)
  assert.ok(notes.some((x) => x.includes('Q2#1') && x.includes('使える') && x.includes('evidence/x.log')), JSON.stringify(notes))
})
