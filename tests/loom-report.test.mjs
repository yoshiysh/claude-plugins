// 停止の報告の形（#334。loom の references/design.md「報告の形（#334）」）。
// 報告は decide の純粋な射影なので、(1) buildReport を手で組んだ入力に当てて形と並びと除外を示し、
// (2) loomMain の next で停止の種類ごとに status.json と next の出力に載ることを示し、
// (3) ソースを読んで、decide の cause と human の id の接頭辞の全てに表の項があることを示す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { ASKED_STATES, LOOM_STATUS_SCHEMA, REPORT_ACTION, REPORT_ACTION_KINDS, REPORT_SCHEMA, check } from '../.agents/skills/ledger/scripts/contracts.mjs'
import { main as loomMain } from '../.agents/skills/loom/scripts/loom-cli.mjs'
import { newLedger, preventNotes, reportNotes } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { ACTION_ADVICE, CAUSE_ADVICE, buildReport } from '../.agents/skills/loom/scripts/loom-report.mjs'
import { attachDesignDocs } from '../.agents/skills/verify/scripts/test-harness.mjs'
import { verifiedGoal } from './helpers/goal-inputs.mjs'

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
  writeFileSync(f, JSON.stringify(owner === 'design' && file === 'design.json' ? attachDesignDocs(path.join(state, 'out', 'design', 'docs'), data) : data, null, 1))
}
const baseStatus = (extra = {}) => ({ schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], ...extra })
const quote = [{ source: 'request', quote: '機能 A を実装' }]
const goalContract = (version = 'gv1', criteria = []) => ({
  schema: 1, text: '機能 A を実装する', goal: [{ id: 'G1', text: '機能 A が動く', cites: quote }], criteria, constraints: [], decisions: [],
  sources: { request: '/req.md', decisions: null, spec: null }, version, unmet: [],
})
const designContract = (goalVersion = 'gv1', version = 'dv1') => ({
  schema: 1, goal_version: goalVersion, version, link_pattern: 'U\\d+', arch_file: 'docs/_architecture.md', files: [],
  units: [{
    id: 'U1', kind: 'code', title: '機能 A', responsibility: '機能 A の処理', paths: ['app.mjs'], tests: ['app.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [],
    covers: ['G1', 'C1'], uncertainty: 'low', uncertain_about: '', design_hash: `dh-${version}`, file: 'docs/U1.md', rounds: 0,
  }],
  contracts: [], copies: [], boundaries: { test: 'tests/design-boundaries.test.mjs', pure: [], reason: '入出力の無い単位が無い', removes: [] },
  landings: [{ id: 'L1', purpose: '機能 A を入れる', depends_on: [], units: ['U1'] }], landings_version: 'lv1',
})
const verifyContract = () => baseStatus({
  mode: 'full', impl_key: 'ik1', checks: { passed: true, key: 'ik1', results: [{ id: 'C1', argv: ['node', '-v'], code: 0, log: 'checks/C1.log' }] },
  e2e: { outcome: 'passed', key: 'ik1', summary: 'passed', evidence: [] }, repro: [], numeric: [], symptom: [], before: null, mutants: null, after: null,
})
const initCreate = (s, extra = []) => run(['init', '--state', s.state, '--mode', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...extra])

// ---- (1) buildReport を手で組んだ入力に当てる ----
const L0 = (over = {}) => ({ ...newLedger({ mode: 'update', repo: '/r', request: '/q', goal: '/g', executable: true }), ...over })
const GOAL = {
  version: 'gv1',
  goal: [{ id: 'G1', text: '機能 A が動く' }],
  criteria: [
    { id: 'C1', kind: 'repro', text: '症状 X が直る' },
    { id: 'C2', kind: 'numeric', text: '遅くならない' },
    { id: 'C3', kind: 'invariant', text: '既存の挙動を保つ' },
    { id: 'C4', kind: 'none', text: '読みやすい' },
  ],
}
const snapWith = (over = {}) => ({ goal: GOAL, design: { units: [{ id: 'U1', covers: ['G1', 'C1', 'C2', 'C3'] }] }, verifyStatus: null, retroRoutes: null, designStatus: null, ...over })

test('どの種類の行動項目も、欠けなく全ての欄を持ち、スキーマを通る', () => {
  const L = L0({ human: [], stopped: { stop: 'needs_input', reasons: [] } })
  const qs = [
    { id: 'cycles#1', reason: '周の上限', text: '差し戻し' },
    { id: 'baseline:F1', reason: '層', text: '指摘' },
    { id: 'route:E1', reason: '人間が決める', text: '原因' },
    { id: 'symptom:C1:gv1', reason: 'r', text: '基準 C1: 症状' },
    { id: 'numeric:C2:gv1', reason: 'r', text: '基準 C2' },
    { id: 'mutants:U1:k', reason: 'r', text: '単位 U1' },
    { id: 'audit:design:c1:F3', reason: '目標・方針の層の欠陥', text: '原因' },
  ]
  const r = buildReport(L, snapWith(), { stop: 'needs_input', reasons: ['x'], questions: qs })
  assert.deepEqual(r.actions.map((a) => a.kind), ['cycles', 'baseline', 'route', 'symptom', 'numeric', 'mutants', 'retro'])
  for (const a of r.actions) {
    assert.deepEqual(check(REPORT_ACTION, a), [], a.id)
    for (const k of ['recommendation', 'impact', 'evidence', 'risk', 'answer_with', 'ask']) assert.ok(a[k].length > 0, `${a.id}.${k}`)
    assert.equal(a.has_recommendation, !a.recommendation.startsWith('推奨なし'), `${a.id}: 推奨の有無と文が食い違う`)
  }
  assert.deepEqual(check(REPORT_SCHEMA, r), [])
  // 根拠を示せない推奨は作らない
  assert.equal(r.actions.find((a) => a.kind === 'cycles').has_recommendation, false)
  assert.equal(r.actions.find((a) => a.kind === 'symptom').has_recommendation, true)
})

test('欄を欠いた行動項目と、知らない種類・状態は、スキーマが拒む', () => {
  const full = buildReport(L0(), snapWith(), { stop: 'needs_input', reasons: [], questions: [{ id: 'cycles#1', reason: 'r', text: 't' }] }).actions[0]
  for (const k of Object.keys(full)) {
    const { [k]: _drop, ...rest } = full
    assert.notDeepEqual(check(REPORT_ACTION, rest), [], `${k} を欠いても通った`)
  }
  assert.notDeepEqual(check(REPORT_ACTION, { ...full, kind: 'experiment' }), [])
  assert.deepEqual([...REPORT_ACTION_KINDS].sort(), ['approval', 'baseline', 'blocked', 'child', 'cycles', 'failed', 'limit', 'mutants', 'numeric', 'prevent', 'retro', 'route', 'symptom'])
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
  const L = L0({ pending_rework: [{ skill: 'test', file: '/f', summary: 's', payload: {} }] })
  const r = buildReport(L, snap, d)
  assert.deepEqual(r.actions.map((a) => a.id), ['Q1'])
})

test('complete: 頼まれたことごとに 1 項。基準の種類ごとの状態を、状態の元から決める', () => {
  const verifyStatus = {
    impl_key: 'ik1',
    symptom: [{ criterion: 'C1', goal_version: 'gv1', verdict: 'reproduced' }],
    numeric: [{ criterion: 'C2', phase: 'after', key: 'ik1', threshold: 'met', verdict: 'improved', review: { verdict: 'sound' }, reasons: [] }],
  }
  const r = buildReport(L0(), snapWith({ verifyStatus }), { stop: 'complete', reasons: [], notes: [], unverified: [] })
  const st = Object.fromEntries(r.asked.map((x) => [x.id, x.state]))
  assert.deepEqual(st, { G1: 'met', C1: 'met', C2: 'met', C3: 'met', C4: 'unverified' })
  assert.deepEqual(r.asked.map((x) => x.id), ['G1', 'C1', 'C2', 'C3', 'C4'], '依頼の並び（goal の項→基準）のまま')
  assert.ok(r.asked.every((x) => ASKED_STATES.includes(x.state) && x.result.length > 0))
  assert.deepEqual(r.actions, [])
  assert.match(r.headline, /判断が要る項目は無い/)
})

test('complete: 症状が起きないまま受け入れた基準・判断不能の数値・設計が受け持たない項は unverified で、未再現を開示する', () => {
  const verifyStatus = {
    impl_key: 'ik1',
    symptom: [{ criterion: 'C1', goal_version: 'gv1', verdict: 'not_reproduced' }],
    numeric: [{ criterion: 'C2', phase: 'after', key: 'ik1', threshold: 'unknown', verdict: 'inconclusive', review: { verdict: 'inconclusive' }, reasons: ['runs_short'] }],
  }
  const L = L0({ answers: [{ id: 'symptom:C1:gv1', dismiss: true, reason: '再現手順が無い' }] })
  const goal = { ...GOAL, goal: [...GOAL.goal, { id: 'G2', text: '誰も受け持たない' }] }
  const r = buildReport(L, snapWith({ goal, verifyStatus }), { stop: 'complete', reasons: [], notes: ['再現の基準 C1 は症状が起きないまま進めた（未再現）'], unverified: [] })
  const st = Object.fromEntries(r.asked.map((x) => [x.id, x.state]))
  assert.equal(st.C1, 'unverified')
  assert.equal(st.C2, 'unverified')
  assert.equal(st.G2, 'unverified')
  assert.ok(r.disclosures.some((x) => x.includes('未再現')))
})

test('停止中は完了とみなさない（pending）。閾値を満たさない数値は numeric_failed で止まったときだけ unmet', () => {
  const verifyStatus = { impl_key: 'ik1', symptom: [], numeric: [{ criterion: 'C2', phase: 'after', key: 'ik1', threshold: 'failed', verdict: 'regressed', review: { verdict: 'sound' }, reasons: [] }] }
  const r = buildReport(L0(), snapWith({ verifyStatus }), { stop: 'blocked', reasons: ['x'], cause: 'numeric_failed' })
  const st = Object.fromEntries(r.asked.map((x) => [x.id, x.state]))
  assert.equal(st.C2, 'unmet')
  assert.equal(st.G1, 'pending')
  assert.equal(st.C1, 'pending')
  // 完了前の別の停止では、数値の行が今の実装のものと言えないので met にも unmet にもしない
  const passed = { impl_key: 'ik1', symptom: [], numeric: [{ criterion: 'C2', phase: 'after', key: 'ik1', threshold: 'met', verdict: 'improved', review: { verdict: 'sound' }, reasons: [] }] }
  for (const verify of [passed, verifyStatus]) {
    const lim = buildReport(L0(), snapWith({ verifyStatus: verify }), { stop: 'limit', reasons: ['x'], agents_total: 400 })
    assert.equal(lim.asked.find((x) => x.id === 'C2').state, 'pending')
  }
})

test('review と plan は頼まれたことの一覧を持たない', () => {
  for (const mode of ['review', 'plan']) {
    const r = buildReport(L0({ mode, issue_repo: mode === 'plan' ? 'o/r' : null }), snapWith(), { stop: 'complete', reasons: [], notes: [], unverified: [], human: [] })
    assert.deepEqual(r.asked, [])
  }
})

test('prevent は止めない行動項目になり、notes の行と重ねない。review の complete にも出る', () => {
  const retroRoutes = { prevent: [{ event_id: 'E3', basis: ['E3'], level: 'lint', proposal: '未使用変数の lint を足す', evidence_event: 'E3', recurrences: 2, cheap_signal: 'lint の警告数' }] }
  const line = preventNotes(retroRoutes)[0]
  for (const mode of ['create', 'review']) {
    const L = L0({ mode, issue_repo: null, notes: [line, '別の開示'] })
    const r = buildReport(L, snapWith({ retroRoutes }), { stop: 'complete', reasons: [], notes: [], unverified: [], human: [] })
    const p = r.actions.filter((a) => a.kind === 'prevent')
    assert.equal(p.length, 1, mode)
    assert.equal(p[0].blocking, false)
    assert.equal(p[0].recommendation, '未使用変数の lint を足す')
    assert.match(p[0].evidence, /E3/)
    assert.match(p[0].evidence, /2 回/)
    assert.deepEqual(r.disclosures, ['別の開示'], 'prevent の行は disclosures に重ねない')
  }
})

test('retro の human の項（接頭辞の無い id）は retro で、子スキルの問いにしない。review では CLI answer で答えないと書く', () => {
  const q = [{ id: 'audit:design:c1:F3', reason: '目標・方針の層の欠陥', text: '原因' }]
  const needs = buildReport(L0(), snapWith(), { stop: 'needs_input', reasons: [], questions: q })
  assert.equal(needs.actions[0].kind, 'retro')
  assert.match(needs.actions[0].answer_with, /CLI answer/)
  const rev = buildReport(L0({ mode: 'review', issue_repo: null }), snapWith(), { stop: 'complete', reasons: [], notes: [], unverified: [], human: q })
  assert.equal(rev.actions[0].kind, 'retro')
  assert.doesNotMatch(rev.actions[0].impact, /再照合する/)
  assert.equal(rev.actions[0].blocking, false)
  assert.doesNotMatch(rev.actions[0].answer_with, /CLI answer --id/)
})

test('review の complete は、振り返りの戻す先（routes）を開示の先頭に載せる', () => {
  const routes = [{ event_id: 'E1', target: 'unit_impl', unit: 'U2', cause: '境界値を落としている' }, { event_id: 'E2', target: 'arch', cause: '単位の分け方が違う' }, { event_id: 'E4', target: 'human', cause: '重ねない' }, { event_id: 'E5', target: 'notes', cause: '重ねない' }]
  const r = buildReport(L0({ mode: 'review', issue_repo: null, notes: ['n'] }), snapWith(), { stop: 'complete', reasons: [], routes, notes: [], unverified: [], human: [] })
  assert.deepEqual(r.disclosures, ['戻す先 unit_impl（単位 U2）: 境界値を落としている（出来事 E1）', '戻す先 arch: 単位の分け方が違う（出来事 E2）', 'n'])
})

test('止めている項目だけの停止と、止めない項目だけの complete は混ざらない（出た順のまま）', () => {
  const retroRoutes = { prevent: [{ event_id: 'E3', basis: [], level: 'lint', proposal: '提案', evidence_event: 'E3', recurrences: 1 }] }
  const r = buildReport(L0({ mode: 'review', issue_repo: null }), snapWith({ retroRoutes }), { stop: 'complete', reasons: [], human: [{ id: 'audit:design:c1:F3', reason: '人間が決める欠陥', text: '原因' }], notes: [], unverified: [] })
  assert.deepEqual(r.actions.map((a) => a.kind), ['retro', 'prevent'])
  assert.ok(r.actions.every((a) => a.blocking === false))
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
  const generic = buildReport(L, snapWith(), { stop: 'blocked', reasons: ['gh が失敗した'], cause: 'gh_failed', halted_skill: { skill: 'issue', status_path: 'out/issue/status.json', stop: 'blocked', reasons: [], questions: [] } })
  assert.match(generic.actions[0].recommendation, /子スキル/)
  assert.match(generic.actions[0].evidence, /out\/issue\/status.json/)
})

test('開示: playbook で外した段が先頭に出て、続けて notes・未検証が出る', () => {
  const L = L0({ notes: ['n1'] })
  const todo = { schema: 1, playbook: 'create', run: 1, items: [{ stage: 'prd', state: 'skipped', reason: '既存の PRD を使う' }, { stage: 'spec', state: 'passed' }], reorders: [] }
  const r = buildReport(L, snapWith({ todo }), { stop: 'complete', reasons: [], notes: ['n2'], unverified: [{ id: 'F1', phase: 'impl', claim: '主張', evidence_level: 1 }] })
  assert.equal(r.disclosures[0], '段 prd を外した: 既存の PRD を使う')
  assert.equal(r.disclosures[1], 'n1')
  assert.equal(r.disclosures[2], 'n2')
  assert.match(r.disclosures[3], /未検証 \[impl\] F1/)
})

test('受け入れた未再現の症状は notes に開示する（answer・dismiss のどちらでも）。受け入れていなければ出さない', () => {
  const verifyStatus = { impl_key: 'ik1', symptom: [{ criterion: 'C1', goal_version: 'gv1', verdict: 'not_reproduced' }], numeric: [] }
  const snap = snapWith({ verifyStatus })
  assert.deepEqual(reportNotes(L0(), snap).filter((n) => n.includes('未再現')), [])
  for (const a of [{ id: 'symptom:C1:gv1', text: '承知', dismiss: false }, { id: 'symptom:C1:gv1', reason: '手順なし', dismiss: true }]) {
    const notes = reportNotes(L0({ answers: [a] }), snap)
    assert.ok(notes.includes('再現の基準 C1 は症状が起きないまま進めた（未再現）'), JSON.stringify(notes))
  }
})

// ---- (3) ソースの網羅 ----
test('decide が返す cause の全てと human の id の接頭辞の全てに、表の項がある', () => {
  const src = readFileSync(path.join(SCRIPTS, 'loom-core.mjs'), 'utf8')
    + readFileSync(path.join(SCRIPTS, 'loom-cli.mjs'), 'utf8')
    + readFileSync(path.join(SCRIPTS, 'stage-driver.mjs'), 'utf8')
  const causes = [...new Set([...src.matchAll(/cause: '([a-z_]+)'/g)].map((m) => m[1]))]
  assert.ok(causes.length >= 12, `cause を ${causes.length} 個しか拾えない（正規表現が古い）`)
  assert.deepEqual(causes.filter((c) => !CAUSE_ADVICE[c]), [], '表に無い cause がある')
  assert.deepEqual(Object.keys(CAUSE_ADVICE).filter((c) => !causes.includes(c)), [], 'ソースに無い cause が表にある')
  const prefixes = [...new Set([...src.matchAll(/`(cycles#|baseline:|route:|symptom:|numeric:|mutants:)\$\{/g)].map((m) => m[1].replace(/[:#]$/, '')))]
  assert.ok(prefixes.length >= 5, `human の id の接頭辞を ${prefixes.length} 個しか拾えない`)
  assert.deepEqual(prefixes.filter((p) => !ACTION_ADVICE[p]), [])
  for (const k of REPORT_ACTION_KINDS) assert.ok(ACTION_ADVICE[k] || k === 'blocked', `${k} の表が無い`)
})

// ---- (2) loomMain の next と status.json ----
test('limit: next の出力・status.json・CLI status が同じ報告を持つ', (t) => {
  const s = setupEnv(t)
  assert.equal(initCreate(s, ['--max-agents-total', '3']).code, 0)
  writeChild(s.state, 'goal', 'goal.json', goalContract())
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s), agents_total: 5 }))
  const n = run(['next', '--state', s.state])
  assert.equal(n.output.stop, 'limit')
  assert.equal(n.output.report.stop, 'limit')
  assert.equal(n.output.report.actions[0].kind, 'limit')
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, n.output.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
  assert.deepEqual(run(['status', '--state', s.state]).output.report, n.output.report)
  // 上限を上げて再開すると、停止が外れて報告も消える
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '1000']).code, 0)
  assert.equal(readContract(s.state, KIND.LOOM_STATUS).report, undefined)
  assert.equal(run(['status', '--state', s.state]).output.report, undefined)
})

test('needs_input（子の問い）: 子の推奨が child 項に写る。子の停止が外れると報告は消える', (t) => {
  const s = setupEnv(t)
  initCreate(s)
  writeChild(s.state, 'goal', 'goal.json', goalContract())
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s) }))
  writeChild(s.state, 'design', 'design.json', designContract())
  writeChild(s.state, 'design', 'status.json', baseStatus({ stopped: { stop: 'needs_input', reasons: ['決める'] }, questions: [withAdvice({ id: 'Q1', text: 'どちらの方式にするか' }, REC), withAdvice({ id: 'Q2', text: '好み' }, NONE)] }))
  const n = run(['next', '--state', s.state])
  assert.equal(n.output.stop, 'needs_input')
  assert.deepEqual(n.output.report.actions.map((a) => [a.kind, a.id, a.has_recommendation]), [['child', 'Q1', true], ['child', 'Q2', false]])
  assert.equal(n.output.report.actions[0].recommendation, REC.recommendation)
  assert.equal(n.output.report.actions[1].recommendation, NONE.recommendation)
  assert.match(n.output.report.actions[0].evidence, /out\/design\/status.json/)
  // loom 自身の status の questions も 4 欄を持ち、子の問いの推奨をそのまま運ぶ
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.questions.map((q) => [q.id, q.has_recommendation]), [['Q1', true], ['Q2', false]])
  assert.equal(st.questions[0].recommendation, REC.recommendation)
  // 停止を外した status.json は report を持たない
  writeChild(s.state, 'design', 'status.json', baseStatus())
  const n2 = run(['next', '--state', s.state])
  assert.notEqual(n2.output.stop, 'needs_input')
  assert.equal(readContract(s.state, KIND.LOOM_STATUS).report, undefined)
})

test('旧い形（推奨の欄を持たない問い）の子の status は、loom が読む時点で拒む（#379。移行は書かない）', (t) => {
  const s = setupEnv(t)
  initCreate(s)
  writeChild(s.state, 'goal', 'goal.json', goalContract())
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s) }))
  writeChild(s.state, 'design', 'design.json', designContract())
  writeChild(s.state, 'design', 'status.json', baseStatus({ stopped: { stop: 'needs_input', reasons: ['決める'] }, questions: [{ id: 'Q1', text: 'どちらの方式にするか' }] }))
  const n = run(['next', '--state', s.state])
  assert.notEqual(n.code, 0, JSON.stringify(n.output))
  assert.match(JSON.stringify(n.output), /スキーマに合わない|recommendation/)
  assert.equal(readContract(s.state, KIND.LOOM_STATUS)?.report, undefined, '作り話の報告を書かない')
})

test('blocked: loom の cause（invariant_without_test）の項が、推奨と asked を持つ', (t) => {
  const s = setupEnv(t)
  initCreate(s)
  writeChild(s.state, 'goal', 'goal.json', goalContract('gv1', [{ id: 'C1', text: '既存の挙動を保つ', cites: quote, kind: 'invariant' }]))
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s) }))
  const n = run(['next', '--state', s.state])
  assert.equal(n.output.stop, 'blocked')
  assert.equal(n.output.cause, 'invariant_without_test')
  assert.equal(n.output.report.actions[0].recommendation, CAUSE_ADVICE.invariant_without_test.recommendation)
  assert.deepEqual(n.output.report.asked.map((x) => [x.id, x.state]), [['G1', 'pending'], ['C1', 'pending']])
})

test('complete: 頼まれたことの一覧が next の出力と status.json に載る', (t) => {
  const s = setupEnv(t)
  assert.equal(initCreate(s).code, 0)
  writeChild(s.state, 'goal', 'goal.json', goalContract('gv1', [{ id: 'C1', text: '遅くならない', cites: quote, kind: 'none' }]))
  writeChild(s.state, 'goal', 'status.json', baseStatus({ ...verifiedGoal('gv1', s) }))
  writeChild(s.state, 'design', 'design.json', designContract())
  writeChild(s.state, 'design', 'status.json', baseStatus())
  const okAudit = (phase) => baseStatus({
    phase, goal_version: 'gv1', units: [], context: [],
    coverage: { total: 1, seen: 1, disclosed: 0, unseen: 0, ratio: 1 },
    skip: [], full_review: { read: [], unread: [], state: 'read', reason: null, cause: null },
    findings: { verdict_counts: [], layer_counts: [], confirmed: [], unverifiable: [] },
    references: [], groups: [], intents: [], undecided: [], phases: [], saturation: [], calibration: null,
    metrics: { reads_new: 1, reads_carried: 0, role_agents: [] },
  })
  writeChild(s.state, 'audit', 'status-design.json', okAudit('design'))
  writeChild(s.state, 'test', 'status.json', baseStatus({ design_from: 'design', design_version: 'dv1', units: [{ id: 'U1', design_hash: 'dh-dv1', tests_for: 'dh-dv1', tests_hash: [{ path: 'app.test.mjs', hash: 'th1' }], rounds: 0 }] }))
  writeChild(s.state, 'implement', 'status.json', baseStatus({ design_version: 'dv1', boundary_test: null, units: [{ id: 'U1', design_hash: 'dh-dv1', impl_for: 'dh-dv1', impl_hash: [{ path: 'app.mjs', hash: 'ih1' }], rounds: 0 }] }))
  writeChild(s.state, 'verify', 'status.json', verifyContract())
  writeChild(s.state, 'audit', 'status-impl.json', okAudit('impl'))
  const n = run(['next', '--state', s.state])
  assert.equal(n.output.stop, 'complete', JSON.stringify(n.output))
  const r = n.output.report
  assert.deepEqual(r.asked.map((x) => [x.id, x.state]), [['G1', 'met'], ['C1', 'unverified']])
  assert.deepEqual(r.actions, [])
  assert.deepEqual(readContract(s.state, KIND.LOOM_STATUS).report, r)
})
