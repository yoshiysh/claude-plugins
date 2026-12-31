// 停止の報告の形（#334。loom の references/design.md「報告の形（#334）」）。
// 報告は停止の判定の純粋な射影なので、(1) buildReport を手で組んだ入力に当てて形と並びと除外を示し、
// (2) loomMain の next で停止の種類ごとに status.json と next の出力に載ることを示し、
// (3) ソースを読んで、停止の cause の全てに表の項があること・判断の書き方・消した名前が残らないことを示す。
// 頼まれたことごとの状態は完了の照合（loom-goal-coverage・loom-completion・loom-full-stage）が、子の問いの写しの通しは loom-child-halt が見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract, readFmRuns } from '../.agents/skills/ledger/scripts/api.mjs'
import { ASKED_STATES, LOOM_STATUS_SCHEMA, PROOF_ASSURANCE_LEVELS, REPORT_ACTION, REPORT_ACTION_KINDS, REPORT_SCHEMA, check } from '../.agents/skills/ledger/scripts/contracts.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { newLedger } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { CAUSE_ADVICE, buildReport } from '../.agents/skills/loom/scripts/loom-report.mjs'
import { partsArgs, verifiedGoal } from './helpers/goal-inputs.mjs'
import { driveToStop, setup } from './helpers/loom-run.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SCRIPTS = path.join(ROOT, '.agents', 'skills', 'loom', 'scripts')
const run = (argv) => loomMain(argv)

function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-report-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
function setupEnv(t) {
  const root = tmp(t)
  const repo = path.join(root, 'repo')
  const state = path.join(root, 'state')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  const request = path.join(root, 'request.md')
  const goal = path.join(root, 'goal.md')
  writeFileSync(request, '機能 A を実装してテストを通す。\n')
  writeFileSync(goal, 'G1: 機能 A が動くこと。\n')
  return { repo, state, request, goal }
}
function writeChild(state, owner, file, data) {
  const f = path.join(state, 'out', owner, file)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(data, null, 1))
}
const baseStatus = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra })
const quote = [{ source: 'request', quote: '機能 A を実装' }]
const goalContract = (version = 'gv1') => ({
  schema: 1, text: '機能 A を実装する', goal: [{ id: 'G1', text: '機能 A が動く', cites: quote }], criteria: [], constraints: [], decisions: [],
  sources: { request: '/req.md', decisions: null, spec: null }, version, unmet: [],
})
const initCreate = (s, extra = []) => run(['init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), ...extra])

// ---- (1) buildReport を手で組んだ入力に当てる ----
const L0 = (over = {}) => ({ ...newLedger({ playbook: 'create', repo: '/r', request: '/q', goal: '/g', executable: true }), ...over })
const GOAL = { version: 'gv1', goal: [{ id: 'G1', text: '機能 A が動く' }], criteria: [] }
const snapWith = (over = {}) => ({ goal: GOAL, design: null, verifyStatus: null, designStatus: null, ...over })
const APPROVAL = { id: 'I:merge', kind: 'approval', text: 'PR を main に merge する', hold: '12' }

test('どの停止の行動項目も、欠けなく全ての欄を持ち、スキーマを通る', () => {
  const child = { id: 'Q1', text: '子の問い', recommendation: '推奨なし（好み）', has_recommendation: false, evidence: 'e', risk: '不明' }
  const halted = { skill: 'design', status_path: 'out/design/status.json', stop: 'needs_input', reasons: [], questions: [] }
  const stops = [
    ['approval', { stop: 'needs_input', questions: [APPROVAL] }],
    ['child', { stop: 'needs_input', halted_skill: halted, questions: [child] }],
    ['limit', { stop: 'limit', agents_total: 400 }],
    ['blocked', { stop: 'blocked', cause: 'insufficient_evidence' }],
    ['failed', { stop: 'failed', cause: 'means_exhausted' }],
  ]
  for (const [kind, d] of stops) {
    const r = buildReport(L0(), snapWith(), { reasons: ['x'], ...d })
    assert.deepEqual(check(REPORT_SCHEMA, r), [], kind)
    assert.deepEqual(r.actions.map((a) => a.kind), [kind])
    const [a] = r.actions
    for (const k of ['recommendation', 'impact', 'evidence', 'risk', 'answer_with', 'ask']) assert.ok(a[k].length > 0, `${a.id}.${k}`)
    assert.equal(a.has_recommendation, !a.recommendation.startsWith('推奨なし'), `${a.id}: 推奨の有無と文が食い違う`)
  }
})

test('欄を欠いた行動項目と、知らない種類・状態は、スキーマが拒む', () => {
  const full = buildReport(L0(), snapWith(), { stop: 'needs_input', reasons: [], questions: [APPROVAL] }).actions[0]
  for (const k of Object.keys(full)) {
    const { [k]: _drop, ...rest } = full
    assert.notDeepEqual(check(REPORT_ACTION, rest), [], `${k} を欠いても通った`)
  }
  assert.notDeepEqual(check(REPORT_ACTION, { ...full, kind: 'experiment' }), [])
  // baseline・cycles・mutants・numeric・symptom は今の loom が書かない種類で、過去の run の status を読むために残す。
  assert.deepEqual([...REPORT_ACTION_KINDS].sort(), ['approval', 'baseline', 'blocked', 'child', 'cycles', 'failed', 'limit', 'mutants', 'numeric', 'symptom'])
  assert.deepEqual([...ASKED_STATES], ['met', 'unmet', 'unverified', 'pending'])
})

const withAdvice = (q, a) => ({ ...q, ...a })
const REC = { recommendation: '案 A（段階移行）', has_recommendation: true, evidence: 'out/goal/goal.json の C1 は互換を求める', risk: '案 A は移行期間に二重の保守がかかる' }
const NONE = { recommendation: '推奨なし（方針の好みで、材料が入力に無い）', has_recommendation: false, evidence: 'out/design/status.json の Q2 の問いの文', risk: '不明' }
const haltedDesign = { skill: 'design', status_path: 'out/design/status.json', stop: 'needs_input', reasons: [], questions: [] }

test('子スキルの問いの推奨・根拠・リスクは、そのまま行動項目に写る（#379）', () => {
  const d = { stop: 'needs_input', reasons: [], halted_skill: haltedDesign, questions: [withAdvice({ id: 'Q1', text: '価値の問い' }, REC)] }
  const r = buildReport(L0(), snapWith(), d)
  const a = r.actions[0]
  assert.equal(a.kind, 'child')
  assert.equal(a.has_recommendation, true)
  assert.equal(a.recommendation, REC.recommendation)
  assert.equal(a.risk, REC.risk)
  assert.ok(a.evidence.includes(REC.evidence) && a.evidence.includes('out/design/status.json'), a.evidence)
  assert.match(a.answer_with, /^design の CLI で answer --id Q1/)
  assert.deepEqual(check(REPORT_ACTION, a), [])
})

test('推奨を持たない子の問いは、子が書いた理由つきの「推奨なし」になる（#379）', () => {
  const d = { stop: 'needs_input', reasons: [], halted_skill: haltedDesign, questions: [withAdvice({ id: 'Q2', text: '好みの問い' }, NONE)] }
  const a = buildReport(L0(), snapWith(), d).actions[0]
  assert.equal(a.has_recommendation, false)
  assert.equal(a.recommendation, NONE.recommendation)
  assert.match(a.recommendation, /^推奨なし（.+）$/)
  assert.equal(a.risk, '不明')
  assert.deepEqual(check(REPORT_ACTION, a), [])
})

test('推奨の欄を欠いた子の問いは、報告が作り話の推奨なしに落とさず、止まる（#379。旧い台帳は拒む）', () => {
  const mk = (q) => ({ stop: 'needs_input', reasons: [], halted_skill: haltedDesign, questions: [q] })
  assert.throws(() => buildReport(L0(), snapWith(), mk({ id: 'Q1', text: '旧い形' })), (e) => e.name === 'LedgerError' && /Q1.*推奨の欄/.test(e.message), 'LedgerError（CLI の終了コード 2）で止まる')
  for (const k of ['recommendation', 'has_recommendation', 'evidence', 'risk']) {
    const { [k]: _drop, ...rest } = withAdvice({ id: 'Q1', text: 't' }, REC)
    assert.throws(() => buildReport(L0(), snapWith(), mk(rest)), /Q1/, `${k} を欠いても通った`)
  }
  // 欄は揃っていても整合が崩れた問い（推奨ありなのに推奨なしの文）も作り話を通さない
  assert.throws(() => buildReport(L0(), snapWith(), mk(withAdvice({ id: 'Q1', text: 't' }, { ...REC, recommendation: '推奨なし（x）' }))), /Q1/)
})

test('実験の問いは子の questions に混ざっても行動項目に入れない', () => {
  const snap = snapWith({ designStatus: { experiments: [{ id: 'Q9#1' }] } })
  const d = {
    stop: 'needs_input', reasons: [], halted_skill: haltedDesign,
    questions: [withAdvice({ id: 'Q1', text: '価値の問い' }, REC), withAdvice({ id: 'Q9#1', text: '動かして決まる問い' }, NONE)],
  }
  const r = buildReport(L0(), snap, d)
  assert.deepEqual(r.actions.map((a) => a.id), ['Q1'])
})

test('limit の項は CLI が根拠から組み、推奨なしの理由を書く。blocked は cause ごとの推奨を持つ', () => {
  const L = L0()
  const lim = buildReport(L, snapWith(), { stop: 'limit', reasons: ['起動数が上限 400 に達した（400）'], agents_total: 400 })
  assert.equal(lim.actions.length, 1)
  assert.equal(lim.actions[0].kind, 'limit')
  assert.match(lim.actions[0].evidence, /400/)
  assert.match(lim.actions[0].recommendation, /^推奨なし（/)
  for (const cause of Object.keys(CAUSE_ADVICE)) {
    const b = buildReport(L, snapWith(), { stop: 'blocked', reasons: ['理由'], cause })
    assert.equal(b.actions[0].kind, 'blocked')
    assert.equal(b.actions[0].recommendation, CAUSE_ADVICE[cause].recommendation)
    assert.deepEqual(check(REPORT_ACTION, b.actions[0]), [])
  }
  const generic = buildReport(L, snapWith(), { stop: 'blocked', reasons: ['子が失敗した'], cause: 'unlisted_cause', halted_skill: { skill: 'verify', status_path: 'out/verify/status.json', stop: 'blocked', reasons: [], questions: [] } })
  assert.match(generic.actions[0].recommendation, /子スキル/)
  assert.match(generic.actions[0].evidence, /out\/verify\/status.json/)
})

test('開示: playbook で外した段が先頭に出て、続けて notes が重複なしで出る', () => {
  const L = L0({ notes: ['n1', 'n2', 'n1'] })
  const todo = { schema: 1, playbook: 'create', run: 1, items: [{ stage: 'prd', state: 'skipped', reason: '既存の PRD を使う' }, { stage: 'spec', state: 'passed' }], reorders: [] }
  const r = buildReport(L, snapWith({ todo }), { stop: 'complete', reasons: [] })
  assert.deepEqual(r.disclosures.slice(0, 3), ['段 prd を外した: 既存の PRD を使う', 'n1', 'n2'])
  assert.equal(r.disclosures.filter((x) => x === 'n1').length, 1)
})

test('開示: 実験で決めた答えが、問い・答え・観測・根拠つきで complete の報告と status に出る', (t) => {
  const s = setup(t)
  const answer = { id: 'Q2#1', question: 'fetch を使えるか', answer: '使える', observed: '終了状態 0 だった', evidence: [{ path: 'evidence/x.log', description: '出力' }] }
  writeChild(s.state, 'design', 'status.json', baseStatus({ experiment_answers: [answer] }))
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.deepEqual(readContract(s.state, KIND.LOOM_STATUS).experiments, [answer])
  const lines = end.report.disclosures.filter((x) => x.includes(answer.question))
  assert.equal(lines.length, 1, end.report.disclosures.join('\n'))
  for (const x of [answer.answer, answer.observed, 'evidence/x.log']) assert.ok(lines[0].includes(x), `${x}: ${lines[0]}`)
})

// ---- (3) ソースの網羅 ----
test('停止の cause の全てに表の項があり、表にはソースに無い cause が無い', () => {
  const src = ['loom-core.mjs', 'loom-cli.mjs', 'stage-driver.mjs'].map((f) => readFileSync(path.join(SCRIPTS, f), 'utf8')).join('\n')
  const causes = [...new Set([...src.matchAll(/cause: '([a-z_]+)'/g)].map((m) => m[1]))]
  // 正規表現が古くなって何も拾わないまま通らないよう、loom-cli と stage-driver の cause を 1 つずつ確かめる。
  for (const c of ['code_without_test', 'means_exhausted']) assert.ok(causes.includes(c), `${c} を拾えない（正規表現が古い）: ${causes.join('・')}`)
  assert.deepEqual([...causes].sort(), Object.keys(CAUSE_ADVICE).sort())
})

test('loom の CLI は判断を H.log で直に書かず decide で出来事と行を対にして書く（出来事の源を取り零さない）', () => {
  const src = readFileSync(path.join(SCRIPTS, 'loom-cli.mjs'), 'utf8')
  assert.equal(/\bH\.log\(/.test(src), false)
  // 用途ごとの内訳を数え、判断の源が増減したら気づけるようにする。
  // mode: playbook の選択・段を外す・自律判断と根拠での決定（recordJudgment, #438）
  // answer: answered() の 1 か所。本人の承認・後からの訂正（cmdApprove・cmdCorrect, #438）が通る
  // limit: config の更新
  const kinds = [...src.matchAll(/\bH\.decide\(L,\s*\{\s*kind:\s*'([a-z_]+)'/g)].map((m) => m[1])
  assert.equal(kinds.length, (src.match(/\bH\.decide\(/g) || []).length, 'kind を直に書かない decide 呼び出しがある')
  const count = Object.fromEntries([...new Set(kinds)].sort().map((k) => [k, kinds.filter((x) => x === k).length]))
  assert.deepEqual(count, { answer: 1, limit: 1, mode: 3 })
})

test('旧い振り返りの経路と旧い層の定数の名前が、loom の scripts・workflows・契約の表に無い', () => {
  const plugin = path.join(ROOT, 'plugins', 'loom')
  const under = (dir) => readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f))
  const files = [...readdirSync(path.join(plugin, 'skills')).map((s) => path.join(plugin, 'skills', s, 'scripts')).filter((d) => existsSync(d)), path.join(plugin, 'workflows')]
    .flatMap(under).filter((f) => /\.m?js$/.test(f) && !/(\.test|test-harness)\.mjs$/.test(f))
  assert.ok(files.length >= 40, `照らすファイルが ${files.length} 個しか無い`)
  const old = /planFromRoutes|routes\.json|RETRO_ROUTES|AUDIT_LAYERS|ROUTE_LAYERS|LAYER_MAP|retro-c(?:li|ore)/g
  const hits = [...files, path.join(plugin, 'skills', 'ledger', 'references', 'api.md')].flatMap((f) => [...new Set(readFileSync(f, 'utf8').match(old))].map((m) => `${path.relative(plugin, f)}: ${m}`))
  assert.deepEqual(hits, [])
})

// ---- (2) loomMain の next と status.json ----
test('limit: next の出力・status.json・CLI status が同じ報告を持つ', (t) => {
  const s = setup(t)
  const config = (n) => assert.equal(run(['config', '--state', s.state, '--max-agents-total', n]).code, 0)
  // goal の status の起動数は 1。
  config('1')
  const n = run(['next', '--state', s.state])
  assert.equal(n.output.stop, 'limit')
  assert.equal(n.output.report.stop, 'limit')
  assert.equal(n.output.report.actions[0].kind, 'limit')
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, n.output.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
  assert.deepEqual(run(['status', '--state', s.state]).output.report, n.output.report)
  // 上限を上げて再開すると、停止が外れて報告も消える
  config('1000')
  assert.equal(readContract(s.state, KIND.LOOM_STATUS).report, undefined)
  assert.equal(run(['status', '--state', s.state]).output.report, undefined)
})

test('旧い形（推奨の欄を持たない問い）の子の status は、loom が読む時点で拒む（#379。移行は書かない）', (t) => {
  const s = setupEnv(t)
  initCreate(s)
  writeChild(s.state, 'goal', 'goal.json', goalContract())
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s) }))
  writeChild(s.state, 'design', 'status.json', baseStatus({ stopped: { stop: 'needs_input', reasons: ['決める'] }, questions: [{ id: 'Q1', text: 'どちらの方式にするか' }] }))
  const n = run(['next', '--state', s.state])
  assert.notEqual(n.code, 0, JSON.stringify(n.output))
  assert.match(JSON.stringify(n.output), /スキーマに合わない|recommendation/)
  assert.equal(readContract(s.state, KIND.LOOM_STATUS)?.report, undefined, '作り話の報告を書かない')
})

test('complete: next の返した報告が、スキーマを通る status.json に同じ形で載る', (t) => {
  const s = setup(t)
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.deepEqual(end.report.actions, [])
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, end.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
})

test('status は、始めた直後も展開した後も playbook を持ち、読むためだけに契約に残した mode・cycle_limit を持たない', (t) => {
  const s = setupEnv(t)
  assert.equal(initCreate(s).code, 0)
  for (const { state } of [s, setup(t)]) {
    const { playbook, ...st } = readContract(state, KIND.LOOM_STATUS)
    assert.equal(playbook, 'create')
    assert.deepEqual(['mode', 'cycle_limit'].filter((k) => Object.hasOwn(st, k)), [])
  }
})

// ---- (4) P5 (#577): 4 区分報告・軽量パス区別・CI 組み込み案内 ----
test('4 区分報告と保証水準・CI 組み込み案内: 独立レビュー済み証明と軽量パスを区別し、スキーマを通る', () => {
  const reviewedRun = {
    run_id: 'run-reviewed',
    result: {
      status: '完了',
      assurance_level: 'independently_reviewed_proof',
      report_quadrants: {
        proved: ['注文額 50 ドル以上で送料無料（値引き後金額ベース）'],
        tested: ['画面表示の送料が 0 ドルであることを E2E で確認'],
        assumptions: ['クーポンサービスが有効な値引き額を返す'],
        out_of_scope: ['ページの読み込み速度'],
      },
      properties: [{ id: 'P1', verdict: ['検証済み'] }],
      unverified: [],
    },
    ci_commands: ['formal-method-core run-checks'],
    allowed_assumptions: ['coupon_service_valid'],
  }
  const r = buildReport(L0(), snapWith({ fmRuns: [reviewedRun], verifyStatus: { checks: { passed: true }, e2e: { passed: true } } }), { stop: 'complete', reasons: [] })
  assert.deepEqual(check(REPORT_SCHEMA, r), [])
  assert.equal(r.assurance_level, 'independently_reviewed_proof')
  assert.deepEqual(r.report_quadrants.proved, ['注文額 50 ドル以上で送料無料（値引き後金額ベース）'])
  assert.ok(r.report_quadrants.tested.includes('固定 check コマンドを通過'))
  assert.ok(r.report_quadrants.assumptions.includes('coupon_service_valid'))
  assert.deepEqual(r.report_quadrants.out_of_scope, ['ページの読み込み速度'])
  assert.ok(r.disclosures.some((line) => line.includes('formal-method-core run-checks') && line.includes('計画のみ・証明のみ・ライブラリ単体')))
  assert.equal(r.disclosures.some((line) => line.includes('軽量パス')), false)

  // 軽量パスが混ざると、保証水準は最も弱い unreviewed_tool_proof になり、report_quadrants.proved にも区別タグが付く（CI 案内は出さない）
  const lightRun = {
    run_id: 'run-light',
    result: {
      status: '完了',
      assurance_level: 'unreviewed_tool_proof',
      report_quadrants: {
        proved: ['calc_fee の非負性'],
        tested: [],
        assumptions: [],
        out_of_scope: [],
      },
      properties: [{ id: 'P2', verdict: ['検証済み'] }],
      unverified: [],
    },
    ci_commands: ['lightweight-should-not-appear'],
    allowed_assumptions: [],
  }
  const mixed = buildReport(L0(), snapWith({ fmRuns: [reviewedRun, lightRun] }), { stop: 'complete', reasons: [] })
  assert.deepEqual(check(REPORT_SCHEMA, mixed), [])
  assert.equal(mixed.assurance_level, 'unreviewed_tool_proof')
  assert.ok(mixed.report_quadrants.proved.includes('calc_fee の非負性（軽量パス・未レビュー）'))
  assert.ok(mixed.disclosures.some((line) => line.includes('unreviewed_tool_proof')))
  assert.equal(mixed.disclosures.some((line) => line.includes('lightweight-should-not-appear')), false)

  // 完了していない fm-run や tested_only の report_quadrants.proved は proved に混入させず、CI 案内も出さない
  const stoppedRun = {
    run_id: 'run-stopped',
    result: {
      status: '停止',
      assurance_level: 'independently_reviewed_proof',
      report_quadrants: { proved: ['未完了なので混ぜてはいけない'], tested: [], assumptions: [], out_of_scope: [] },
      properties: [],
      unverified: ['P3 未実行'],
    },
    ci_commands: ['should-not-appear'],
    allowed_assumptions: [],
  }
  const testedOnlyRun = {
    run_id: 'run-tested',
    result: {
      status: '完了',
      assurance_level: 'tested_only',
      report_quadrants: { proved: ['tested_only なので混ぜてはいけない'], tested: ['E2E'], assumptions: [], out_of_scope: [] },
      properties: [],
      unverified: [],
    },
    ci_commands: ['tested-only-should-not-appear'],
    allowed_assumptions: [],
  }
  const degraded = buildReport(L0(), snapWith({ fmRuns: [reviewedRun, stoppedRun, testedOnlyRun] }), { stop: 'complete', reasons: [] })
  assert.equal(degraded.assurance_level, 'unverified')
  assert.equal(degraded.report_quadrants.proved.includes('未完了なので混ぜてはいけない'), false)
  assert.equal(degraded.report_quadrants.proved.includes('tested_only なので混ぜてはいけない'), false)
  assert.equal(degraded.disclosures.some((line) => line.includes('should-not-appear')), false)
  assert.equal(degraded.disclosures.some((line) => line.includes('tested-only-should-not-appear')), false)
  assert.ok(degraded.report_quadrants.out_of_scope.includes('P3 未実行'))

  // PROOF_ASSURANCE_LEVELS は core.schema.json の $defs.ProofAssuranceLevel.enum と完全一致する
  const coreSchema = JSON.parse(readFileSync(path.join(ROOT, 'plugins/loom/skills/fm-run/references/core.schema.json'), 'utf8'))
  assert.deepEqual([...PROOF_ASSURANCE_LEVELS], coreSchema.$defs.ProofAssuranceLevel.enum)

  // 不正な assurance_level・欠損した report_quadrants は REPORT_SCHEMA が拒む
  assert.notDeepEqual(check(REPORT_SCHEMA, { ...r, assurance_level: 'bogus' }), [])
  assert.notDeepEqual(check(REPORT_SCHEMA, { ...r, report_quadrants: { proved: ['P1'] } }), [])
})

test('readFmRuns は破損した result.json と symlink を黙殺せず LedgerError（fail-closed）で拒む', (t) => {
  const dir1 = tmp(t)
  const badRes = path.join(dir1, 'out', 'fm-run', 'run-bad', 'out', 'result.json')
  mkdirSync(path.dirname(badRes), { recursive: true })
  writeFileSync(badRes, '{broken json')
  assert.throws(() => readFmRuns(dir1), (e) => e.name === 'LedgerError' && /JSON/.test(e.message))

  const dir2 = tmp(t)
  const outside = path.join(dir2, 'outside.json')
  writeFileSync(outside, JSON.stringify({ payload: { status: '完了' } }))
  const symRes = path.join(dir2, 'out', 'fm-run', 'run-sym', 'out', 'result.json')
  mkdirSync(path.dirname(symRes), { recursive: true })
  symlinkSync(outside, symRes)
  assert.throws(() => readFmRuns(dir2), (e) => e.name === 'LedgerError' && /symlink/.test(e.message))
})

test('4 区分報告の通し: 黒板の out/fm-run/ から report_quadrants・assurance_level・CI 案内が status.json に載る', (t) => {
  const s = setup(t)
  const fmDir = path.join(s.state, 'out', 'fm-run', 'run-1', 'out')
  mkdirSync(path.join(fmDir, 'models'), { recursive: true })
  writeFileSync(path.join(fmDir, 'result.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'result', run_id: 'run-1', created_at: '2026-12-31T00:00:00Z', input_digests: [] },
    payload: {
      status: '完了',
      assurance_level: 'independently_reviewed_proof',
      report_quadrants: {
        proved: ['送料計算の非負性'],
        tested: ['統合テスト'],
        assumptions: ['整数オーバーフローなし'],
        out_of_scope: ['描画性能'],
      },
      properties: [{ id: 'P1', verdict: ['検証済み'] }],
      unverified: [],
    },
  }))
  writeFileSync(path.join(fmDir, 'models', 'm1.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'model', run_id: 'run-1', created_at: '2026-12-31T00:00:00Z', input_digests: [] },
    payload: {
      model_id: 'm1',
      properties: [{
        id: 'mp1',
        code_target: {
          language: 'rust',
          source_files: [],
          entry_symbol: 'calc_fee',
          allowed_assumptions: ['external_rate'],
          ci_command: 'verus src/shipping.rs',
        },
      }],
    },
  }))
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.assurance_level, 'independently_reviewed_proof')
  assert.deepEqual(end.report.report_quadrants.proved, ['送料計算の非負性'])
  assert.ok(end.report.report_quadrants.assumptions.includes('external_rate'))
  assert.ok(end.report.disclosures.some((line) => line.includes('verus src/shipping.rs')))
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, end.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
})
