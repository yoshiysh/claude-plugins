// 停止の報告の形（#334。loom の references/design.md「報告の形（#334）」）。
// 報告は停止の判定の純粋な射影なので、(1) buildReport を手で組んだ入力に当てて形と並びと除外を示し、
// (2) loomMain の next で停止の種類ごとに status.json と next の出力に載ることを示し、
// (3) ソースを読んで、停止の cause の全てに表の項があること・判断の書き方・消した名前が残らないことを示す。
// 頼まれたことごとの状態は完了の照合（loom-goal-coverage・loom-completion・loom-full-stage）が、子の問いの写しの通しは loom-child-halt が見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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

// ---- (4) 4 区分報告・軽量パスの区別・CI へ組み込む候補 ----
const REVIEWED = 'independently_reviewed_proof'
const LIGHT = 'unreviewed_tool_proof'
const quadrants = (over = {}) => ({ proved: [], tested: [], assumptions: [], out_of_scope: [], ...over })
const verified = (id) => ({ id, verdict: ['検証済み'] })
// readFmRuns が返す run。result の欄は over.result で差し替える。
const fmRun = (run_id, over = {}) => ({
  run_id, changed_targets: [], is_code: true, ci_commands: [], allowed_assumptions: [], ...over,
  result: over.result === null ? null : { status: '完了', assurance_level: REVIEWED, report_quadrants: quadrants(), properties: [], unverified: [], ...over.result },
})
const reviewedRun = fmRun('run-reviewed', {
  ci_commands: ['verus --crate-type=lib src/shipping.rs'],
  allowed_assumptions: ['coupon_service_valid'],
  result: {
    report_quadrants: quadrants({ proved: ['P1: 注文額 50 ドル以上で送料無料'], assumptions: ['クーポンサービスが有効な値引き額を返す'], out_of_scope: ['ページの読み込み速度'] }),
    properties: [verified('P1')],
  },
})
const reportOf = (over, L = L0()) => {
  const r = buildReport(L, snapWith(over), { stop: 'complete', reasons: [] })
  assert.deepEqual(check(REPORT_SCHEMA, r), [])
  return r
}
const discloses = (r, ...parts) => r.disclosures.some((line) => parts.every((x) => line.includes(x)))

test('独立レビュー済みの証明: 4 区分と保証水準と CI の候補を載せる', () => {
  const r = reportOf({ fmRuns: [reviewedRun] })
  assert.equal(r.assurance_level, REVIEWED)
  assert.deepEqual(r.report_quadrants, {
    proved: ['run-reviewed: P1: 注文額 50 ドル以上で送料無料'],
    tested: [],
    assumptions: ['クーポンサービスが有効な値引き額を返す', 'coupon_service_valid'],
    out_of_scope: ['ページの読み込み速度'],
  })
  assert.ok(discloses(r, 'verus --crate-type=lib src/shipping.rs', '計画のみ・証明のみ・ライブラリ単体'))
  assert.equal(discloses(r, '軽量パス'), false)

  const coreSchema = JSON.parse(readFileSync(path.join(ROOT, 'plugins/loom/skills/fm-run/references/core.schema.json'), 'utf8'))
  assert.deepEqual([...PROOF_ASSURANCE_LEVELS], coreSchema.$defs.ProofAssuranceLevel.enum)
  assert.notDeepEqual(check(REPORT_SCHEMA, { ...r, assurance_level: 'bogus' }), [])
  assert.notDeepEqual(check(REPORT_SCHEMA, { ...r, report_quadrants: { proved: ['P1'] } }), [])
})

test('軽量パスが混ざる: 水準は弱いほうになり、証明した項目に区別が付き、CI の候補にしない', () => {
  const light = fmRun('run-light', {
    ci_commands: ['light-command'],
    result: { assurance_level: LIGHT, report_quadrants: quadrants({ proved: ['P2: calc_fee の非負性'] }), properties: [verified('P2')] },
  })
  const r = reportOf({ fmRuns: [reviewedRun, light] })
  assert.equal(r.assurance_level, LIGHT)
  assert.ok(r.report_quadrants.proved.includes('run-light: P2: calc_fee の非負性（軽量パス・未レビュー）'))
  assert.ok(discloses(r, LIGHT))
  assert.equal(discloses(r, 'light-command'), false)
})

test('証明に数えない run: 止まった run・テストだけの run・検証済みでない性質を proved に入れず、未検証は開示に出す', () => {
  const claims = (id) => ({ report_quadrants: quadrants({ proved: [`${id}: 主張`] }), properties: [verified(id)] })
  const runs = [
    reviewedRun,
    fmRun('run-stopped', { ci_commands: ['no-ci'], result: { ...claims('P3'), status: '停止', unverified: ['P3 未実行'] } }),
    fmRun('run-tested', { ci_commands: ['no-ci'], result: { ...claims('P4'), assurance_level: 'tested_only' } }),
    fmRun('run-other', { result: { ...claims('P5'), properties: [{ id: 'P5', verdict: ['検証済み', '未実行'] }] } }),
  ]
  const r = reportOf({ fmRuns: runs })
  assert.equal(r.assurance_level, 'unverified')
  assert.deepEqual(r.report_quadrants.proved, ['run-reviewed: P1: 注文額 50 ドル以上で送料無料'])
  assert.deepEqual(r.report_quadrants.out_of_scope, ['ページの読み込み速度'])
  assert.ok(discloses(r, 'fm-run run-stopped の未検証', 'P3 未実行'))
  assert.equal(discloses(r, 'no-ci'), false)
})

test('使えない run: 対象が変わった・記録が無い・結果が無い run は未検証とし、中身を使わずに理由を開示する', () => {
  for (const [over, why] of [
    [{ changed_targets: ['/r/a.rs'] }, '対象が変わった（/r/a.rs）'],
    [{ changed_targets: null }, 'manifest.json'],
    [{ result: null }, 'result.json'],
  ]) {
    const r = reportOf({ fmRuns: [{ ...reviewedRun, ...over }] })
    assert.equal(r.assurance_level, 'unverified', why)
    assert.deepEqual(r.report_quadrants, quadrants(), why)
    assert.ok(discloses(r, 'fm-run run-reviewed の結果を使わない', why), JSON.stringify(r.disclosures))
    assert.equal(discloses(r, 'CI 組み込み候補'), false, why)
  }
})

test('水準の無い run: 抽象モデルの検証は水準に数えず、実コードの検証なら未検証とする', () => {
  const plain = (is_code) => {
    const run = fmRun('run-model', { is_code, result: { properties: [verified('P9')] } })
    delete run.result.assurance_level
    delete run.result.report_quadrants
    return run
  }
  const mixed = reportOf({ fmRuns: [reviewedRun, plain(false)] })
  assert.equal(mixed.assurance_level, REVIEWED)
  assert.ok(mixed.report_quadrants.proved.includes('run-model: P9（独立レビューの対象外）'))
  assert.equal(Object.hasOwn(reportOf({ fmRuns: [plain(false)] }), 'assurance_level'), false)
  for (const over of [{ result: null }, { changed_targets: ['/r/spec.md'] }]) {
    assert.equal(reportOf({ fmRuns: [reviewedRun, { ...plain(false), ...over }] }).assurance_level, REVIEWED)
  }
  const code = reportOf({ fmRuns: [plain(true)] })
  assert.equal(code.assurance_level, 'unverified')
  assert.deepEqual(code.report_quadrants.proved, [])
})

test('テストで確認した範囲: 今の実装の check・e2e の合格だけを数える', () => {
  const tested = (over, top = {}) => reportOf({
    fmRuns: [reviewedRun],
    implementStatus: { boundary_test: { path: 'tests/boundary.test.mjs' } },
    verified_impl_key: 'k2',
    verifyStatus: { impl_key: 'k2', checks: { key: 'k2', passed: true }, e2e: { key: 'k2', outcome: 'passed' }, ...over },
    ...top,
  }).report_quadrants.tested
  const CHECKS = ['固定 check コマンドを通過', '依存と分離のテスト（tests/boundary.test.mjs）']
  const E2E = '通しの実行（e2e）を通過'
  assert.deepEqual(tested({}).sort(), [...CHECKS, E2E].sort())
  assert.deepEqual(tested({}, { verified_impl_key: null }), [])
  assert.deepEqual(tested({ checks: { key: 'k1', passed: true } }), [E2E])
  assert.deepEqual(tested({ checks: { key: 'k2', passed: false } }), [E2E])
  assert.deepEqual(tested({ e2e: { key: 'k1', outcome: 'passed' } }), CHECKS)
  assert.deepEqual(tested({ e2e: { key: 'k2', outcome: 'failed' } }), CHECKS)
})

test('前提: 利用者が訂正した判断の仮定を載せない', () => {
  const judgment = (id, over = {}) => ({ id, question: 'q', step: 'judgment', chosen: 'c', grounds: [], assumptions: [`${id} の仮定`], ...over })
  const { assumptions } = reportOf({ fmRuns: [reviewedRun] }, L0({ judgments: [judgment('J1'), judgment('J2', { corrected: '直した' })] })).report_quadrants
  assert.ok(assumptions.includes('J1 の仮定'))
  assert.equal(assumptions.includes('J2 の仮定'), false)
})

// ---- 黒板の out/fm-run/ を読む ----
const fmDir = (state, id) => path.join(state, 'out', 'fm-run', id)
function writeFm(state, id, rel, payload) {
  const f = path.join(fmDir(state, id), 'out', rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify({ meta: {}, payload }))
}
function targetFile(dir, text = 'fn calc_fee() {}\n') {
  const abs_path = path.join(dir, 'target.rs')
  writeFileSync(abs_path, text)
  return { abs_path, content_hash: `sha256:${createHash('sha256').update(text).digest('hex')}` }
}
const refuses = (dir, re) => assert.throws(() => readFmRuns(dir), (e) => e.name === 'LedgerError' && re.test(e.message), String(re))

test('readFmRuns: 直す前の run を返さず、検証後に変わったか消えた対象を挙げる', (t) => {
  const d = tmp(t)
  const file = targetFile(d)
  writeFm(d, 'run-1', 'manifest.json', { targets: [{ files: [file] }] })
  writeFm(d, 'run-1', 'result.json', { status: '完了' })
  writeFm(d, 'run-2', 'manifest.json', { targets: [{ files: [file] }], previous: { state_dir: fmDir(d, 'run-1') } })
  mkdirSync(fmDir(d, 'run-empty'), { recursive: true })
  assert.deepEqual(readFmRuns(d).map((r) => [r.run_id, r.result, r.changed_targets]), [['run-2', null, []]])
  writeFileSync(file.abs_path, 'changed\n')
  assert.deepEqual(readFmRuns(d)[0].changed_targets, [file.abs_path])
  rmSync(file.abs_path)
  assert.deepEqual(readFmRuns(d)[0].changed_targets, [file.abs_path])
  assert.equal(readFmRuns(d)[0].is_code, false)
  writeFm(d, 'run-2', 'request.json', { code_verification: {} })
  assert.equal(readFmRuns(d)[0].is_code, true)
  writeFm(d, 'run-3', 'result.json', { status: '完了' })
  assert.equal(readFmRuns(d).find((r) => r.run_id === 'run-3').changed_targets, null)
})

test('readFmRuns: 読めない契約と形の違う契約を拒む', (t) => {
  for (const [rel, text] of [
    ['result.json', '{broken'], ['result.json', 'null'], ['result.json', '{"payload":[]}'], ['manifest.json', '{}'],
    ['manifest.json', '{"payload":{}}'], ['manifest.json', '{"payload":{"targets":{}}}'], ['manifest.json', '{"payload":{"targets":[{}]}}'],
    ['manifest.json', '{"payload":{"targets":[{"files":[{"abs_path":"/a"}]}]}}'],
    ['models/m1.json', '{broken'], ['models/m1.json', '{"payload":{"properties":{}}}'],
  ]) {
    const d = tmp(t)
    writeFm(d, 'run-1', 'result.json', { status: '完了' })
    const f = path.join(fmDir(d, 'run-1'), 'out', rel)
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, text)
    refuses(d, new RegExp(path.basename(rel)))
  }
})

test('readFmRuns: run・途中のディレクトリ・ファイルのどれが symlink でも、指す先が無くても拒む', (t) => {
  for (const [rel, exists] of [['', true], ['out', true], ['out', false], ['out/models', true], ['out/result.json', true], ['out/result.json', false]]) {
    const d = tmp(t)
    const outside = path.join(d, 'outside')
    if (exists) mkdirSync(outside)
    const link = path.join(fmDir(d, 'run-1'), rel)
    if (rel === 'out/models') writeFm(d, 'run-1', 'result.json', { status: '完了' })
    mkdirSync(path.dirname(link), { recursive: true })
    symlinkSync(outside, link)
    refuses(d, /symlink/)
  }
})

test('4 区分報告の通し: 黒板の out/fm-run/ から 4 区分・保証水準・CI の候補が status.json に載る', (t) => {
  const s = setup(t)
  writeFm(s.state, 'run-1', 'manifest.json', { targets: [{ files: [targetFile(tmp(t))] }] })
  writeFm(s.state, 'run-1', 'result.json', {
    status: '完了',
    assurance_level: REVIEWED,
    report_quadrants: quadrants({ proved: ['P1: 送料計算の非負性'] }),
    properties: [verified('P1')],
    unverified: [],
  })
  writeFm(s.state, 'run-1', 'models/m1.json', {
    properties: [{ code_target: { language: 'rust', allowed_assumptions: ['external_rate'], ci_command: 'verus src/shipping.rs' } }],
  })
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.assurance_level, REVIEWED)
  assert.deepEqual(end.report.report_quadrants.proved, ['run-1: P1: 送料計算の非負性'])
  assert.ok(end.report.report_quadrants.assumptions.includes('external_rate'))
  assert.ok(discloses(end.report, 'verus src/shipping.rs'))
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, end.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
})

test('テストで確認した範囲の通し: verify が照らした後に実装のファイルが変わった停止では、check の合格を載せない', (t) => {
  for (const changes of [false, true]) {
    const s = setup(t)
    writeFm(s.state, 'run-1', 'manifest.json', { targets: [{ files: [targetFile(tmp(t))] }] })
    writeFm(s.state, 'run-1', 'result.json', { status: '完了', properties: [], unverified: [] })
    writeChild(s.state, 'verify', 'status.json', baseStatus({
      mode: 'full', impl_key: 'k1', checks: { passed: true, key: 'k1', results: [] }, e2e: null,
      repro: [], symptom: [], numeric: [], before: null, mutants: null, after: null,
    }))
    const end = driveToStop(s, (h) => {
      if (h.check !== 'goal_coverage') return []
      if (changes) writeFileSync(s.implFile, '// 後から変えた\n')
      assert.equal(run(['config', '--state', s.state, '--max-agents-total', '1']).code, 0)
      return []
    })
    assert.equal(end.stop, 'limit', JSON.stringify(end))
    assert.deepEqual(end.report.report_quadrants.tested, changes ? [] : ['固定 check コマンドを通過'])
  }
})
