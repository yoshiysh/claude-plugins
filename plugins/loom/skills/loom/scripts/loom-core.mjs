// loom router の決定的な部分: mode の並び、検査の段と枠・観点、受理の判定（根拠の段と再現結果）、
// 起動数の合計、status の構築。retro は自動起動せず、明示実行時のみ単体で動かす。
// ファイル I/O は持たない（loom-cli.mjs が ledger API で読み書きしてここへ渡す）。
import { createHash } from 'node:crypto'
import { approvalQuestions, humanQuestion } from './loom-advice.mjs'
import { BOUNDARY_FIT } from './playbooks.mjs'
import { GH_REPO_RE, goalVerified, invariantIds, numericAfterState, numericBaseState, numericFailed, numericIds, pinSets, reproIds, reproSets, symptomState } from '../../ledger/scripts/api.mjs'

export const MODES = ['create', 'update', 'review', 'plan']
// goal を先へ進めてよいか: 確定していて（goalVerified）、受け止められていない成果（unmet）が残っていない。
// mode の Step 1・playbook の run の goal の呼び出し・todo の展開が同じこの判定を使う。確定だけを見る箇所は goalVerified を使う。
export const goalReady = (goal, status) => goalVerified(goal, status) && arr(goal.unmet).length === 0
export const PHASES = ['baseline', 'design', 'impl', 'review']
// Issue を作る GitHub の repo（owner/name）の形。正本は ledger の GH_REPO_RE（issue の契約の repo と issue の --repo も同じ）。
export const ISSUE_REPO_RE = GH_REPO_RE
export const DEFAULT_CONFIG = { max_cycles: 2, max_agents_total: 400, max_unit_rounds: 2 }
// 検査の上限。loom の config で受け、audit の CLI（--max-cycles・--max-agents-total）に渡す。
export const AUDIT_LIMIT_KEYS = [['audit-max-cycles', 'max-cycles'], ['audit-max-agents-total', 'max-agents-total']]

// 検査の段ごとの枠（説明）と、audit に渡す観点の正本。extra_lenses は lens と一緒に束に入れる観点（任意）。
export const AUDIT_FRAMES = Object.freeze({
  baseline: Object.freeze({
    frame: '既存の対象を、次の固定した目標に照らして検査する。目標を果たすのに影響を受ける範囲、足りないもの、既存の欠陥を確かめる。',
    lens: Object.freeze({
      id: 'baseline-fit',
      name: '目標に照らした現状',
      procedure: '対象の主張と振る舞いを列挙し、固定した目標・受け入れ基準・制約と照らして、目標を果たすのに影響を受ける範囲、足りないもの、既存の欠陥を探す',
    }),
  }),
  review: Object.freeze({
    frame: '対象が、次の固定した目標・受け入れ基準・制約を満たすかを確かめる。',
    lens: Object.freeze({
      id: 'review-fit',
      name: '目標・基準・制約の充足',
      procedure: '対象の主張と振る舞いを列挙し、固定した目標・受け入れ基準・制約と照らして、満たしていないもの・食い違うものを探す',
    }),
  }),
  design: Object.freeze({
    frame: '設計（方式設計と単位ごとの詳細設計）が、次の固定した目標・受け入れ基準・制約を満たし、単位の分け方・依存・受け入れ・ケースが実装とテストに足りるかを確かめる。単位をまたぐ扱いは `_architecture.md` の境界の表にあり、設計の文書は行 id（`X<n>-<k>`）でそれを指す。前提の引用と照合の不変条件は script が照らし済みである。',
    lens: Object.freeze({
      id: 'design-fit',
      name: '設計の充足と実装への足り',
      procedure: '設計の決定（単位の分け方・依存・受け入れ・ケース）を列挙し、今の本文（参照）と固定した目標・受け入れ基準・制約に照らして、満たしていないものを探す。変更後の文面の存在を求めない（設計は変更を決めるもので、変更後の文面はまだ無い）。次に、各決定が実装とテストに足りるか（境界の表の行 id で単位をまたぐ扱いが決まっているか）を照らす',
    }),
    extra_lenses: Object.freeze([BOUNDARY_FIT]),
  }),
  impl: Object.freeze({
    frame: '実装（各単位のファイルとテスト）が、次の固定した目標・受け入れ基準・制約と、単位ごとの受け入れ（基準の U<n>A<m>）を満たすかを確かめる。',
    lens: Object.freeze({
      id: 'impl-fit',
      name: '実装とテストの充足',
      procedure: '実装とテストの振る舞いを列挙し、固定した目標・受け入れ基準・制約と単位ごとの受け入れ（U<n>A<m>）と照らして、満たしていないもの・テストが確かめていないものを探す',
    }),
  }),
})

const arr = (x) => (Array.isArray(x) ? x : [])
export const sha16 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16)

export function newLedger({
  mode = null, playbook = null, repo, request, goal, decisions = null, spec = null, criteria = null, constraints = null,
  inputs = [], targets = [], checks = [], test = null, config = {}, auditConfig = {}, executable = true, issueRepo = null, measure = [],
  layerFiles = {}, parts = null,
}) {
  return {
    version: 1,
    rev: 0,
    cycle: 1,
    pending: null,
    calls: [],
    agents: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    mode,
    playbook,
    repo,
    sources: { request, goal, decisions, spec, criteria, constraints, ...(parts ? { parts } : {}) },
    inputs: [...inputs],
    targets: [...targets],
    checks: checks.map((c) => [...c]),
    // テストの argv（#326。無ければ実装の前の関門を飛ばす）。
    test: test ? [...test] : null,
    // 数値の基準の測定の定義（#329。--measure の JSON のまま。verify が goal の基準と照らす）。
    measure: measure.map((m) => ({ ...m })),
    config: { ...DEFAULT_CONFIG, ...config },
    audit_config: { ...auditConfig },
    executable: Boolean(executable),
    // plan だけが持つ、Issue を作る repo（owner/name）。run の始めに利用者が固定する。
    issue_repo: issueRepo,
    // playbook 経路の黒板対応表（各 run_id → todo-<n>.json の run 番号）・開示する軽い指摘・層ごとの生成物ファイル。
    run_todos: {},
    disclosed_findings: [],
    layer_files: { ...layerFiles },
    stage_artifacts: {},
    stage_rules: {},
    // 各段の消化印（直前の周の契約指紋を stale_sigs に記録し、子スキルの cycle 番号に依存せず再実行を判別する）。
    baseline_done: false,
    audit_frame_sigs: {}, // { [phase]: sig }
    stale_sigs: {}, // { design_audit?, impl_audit?, verify?, retro_status? }
    repro_done: {}, // { [phase]: key }
    retro_done: {}, // { [gate]: key }
    applied_routes_sig: null,
    // 差し戻し待ち（mark-reworked で消化する）。
    pending_rework: [], // [{ skill: 'design'|'test'|'implement', file, summary, payload }]
    // 周の上限超過で保留した差し戻し。
    pending_redo: null, // { id: 'cycles#<n>', plan, summary }
    human: [], // [{ id, reason, text }]
    answers: [], // [{ id, text?, reason?, dismiss?: bool }]
    notes: [],
  }
}

export function validateLedger(L) {
  const p = []
  const hasMode = typeof L.mode === 'string' && L.mode.length > 0
  const hasPlaybook = typeof L.playbook === 'string' && L.playbook.length > 0
  if (hasMode === hasPlaybook) p.push('mode と playbook のちょうど一方を持つこと')
  else if (hasMode && !MODES.includes(L.mode)) p.push(`mode が ${MODES.join('・')} のどれでもない: ${L.mode}`)
  if (typeof L.repo !== 'string' || !L.repo) p.push('repo が文字列でない')
  if (!L.sources || typeof L.sources !== 'object' || typeof L.sources.request !== 'string' || typeof L.sources.goal !== 'string') p.push('sources が request と goal を持たない')
  if (!L.config || typeof L.config !== 'object') p.push('config が object でない')
  if (!Array.isArray(L.pending_rework)) p.push('pending_rework が配列でない')
  if (!Array.isArray(L.human)) p.push('human が配列でない')
  if (!Array.isArray(L.answers)) p.push('answers が配列でない')
  if (!Array.isArray(L.notes)) p.push('notes が配列でない')
  if (!(L.test === null || Array.isArray(L.test))) p.push('test が null か配列でない')
  if (!(L.measure === undefined || (Array.isArray(L.measure) && L.measure.every((m) => m && typeof m === 'object' && typeof m.criterion === 'string')))) p.push('measure が { criterion, ... } の配列でない')
  // issue_repo の無い台帳（plan の前に作ったもの）は null と読む。
  if (L.mode === 'plan' ? !(typeof L.issue_repo === 'string' && ISSUE_REPO_RE.test(L.issue_repo)) : !(L.issue_repo === undefined || L.issue_repo === null)) {
    p.push(L.mode === 'plan' ? 'plan の issue_repo が owner/name の形でない' : 'plan でない台帳が issue_repo を持つ')
  }
  return p
}

// 周の上限: max_cycles に、answer した cycles#<周> の件数（id ごとに 1 回）を足したもの。dismiss は周を進めないので数えない。
export const cycleLimit = (L) => L.config.max_cycles + new Set(arr(L.answers).filter((a) => a.id.startsWith('cycles#') && !a.dismiss).map((a) => a.id)).size

const answered = (L, id) => arr(L.answers).some((a) => a.id === id)
export const openHuman = (L) => arr(L.human).filter((h) => (h.id.startsWith('cycles#') ? !!L.pending_redo && L.pending_redo.id === h.id : !answered(L, h.id)))

// 受理の判定（docs/design/loom.md「スキル audit」「スキル loom」）。
// - doc_mismatch: evidence_level >= 2 で必須の欠陥。
// - behavior: verify.repro に該当 finding_id の結果があれば verdict に従う
//   (reproduced → 必須、not_reproduced → 解消、not_applicable → 未実証)。
//   再現結果が無い場合は evidence_level >= 4 なら必須、それ未満（または unverified）は再現待ち / 未実証。
export function classifyFindings(auditStatus, verifyStatus = null) {
  const confirmed = arr(auditStatus && auditStatus.findings && auditStatus.findings.confirmed)
  const reproMap = new Map(arr(verifyStatus && verifyStatus.repro).map((r) => [r.finding_id, r]))
  const required = []
  const needsRepro = []
  const unverified = []
  const refuted = []
  for (const f of confirmed) {
    if (f.claim_kind === 'doc_mismatch') {
      if (f.evidence_level >= 2) required.push(f)
      else unverified.push(f)
      continue
    }
    const r = reproMap.get(f.id)
    if (r) {
      if (r.verdict === 'reproduced') required.push({ ...f, evidence_level: r.evidence_level })
      else if (r.verdict === 'not_reproduced') refuted.push(f)
      else unverified.push({ ...f, evidence_level: r.evidence_level })
      continue
    }
    if (f.evidence_level >= 4 && !f.unverified) required.push(f)
    else {
      needsRepro.push(f)
      unverified.push(f)
    }
  }
  return { required, needsRepro, unverified, refuted }
}

// 目標・方針の層（利用者に返す層）か。
const GOAL_LAYERS = new Set(['目標', '方針', '目標・方針', 'goal'])
export const isGoalLayerFinding = (f) => GOAL_LAYERS.has(f && f.layer)

// audit の停止が「完了」または「上の層の指摘・群・検証不能だけの needs_input」（docs/design/loom.md:305）か。
export function isAuditDone(st) {
  if (!st || !st.stopped) return false
  if (st.stopped.stop === 'complete') return true
  if (st.stopped.stop !== 'needs_input') return false
  if (st.coverage && st.coverage.unseen > 0) return false
  if (arr(st.intents).some((i) => i.state === 'open')) return false
  const qs = arr(st.questions)
  if (!qs.length) return false
  const known = new Set([
    ...arr(st.groups).map((g) => g.id),
    ...arr(st.findings && st.findings.confirmed).map((f) => f.id),
    ...arr(st.findings && st.findings.unverifiable).map((f) => f.id),
  ])
  return qs.every((q) => known.has(q.id))
}

// 全子スキルの起動数の合計。
export function totalAgents(snap) {
  const num = (s) => (s && Number.isInteger(s.agents_total) ? s.agents_total : 0)
  const others = [
    snap.goalStatus,
    snap.triageStatus,
    snap.designStatus,
    snap.testStatus,
    snap.implementStatus,
    snap.verifyStatus,
    snap.probeStatus,
    snap.issueStatus,
  ]
  // audit は台帳が 1 つで、status-<phase>.json の agents_total は累積なので最大値だけを数える。
  return others.reduce((sum, s) => sum + num(s), 0) + Math.max(0, ...Object.values(snap.audits || {}).map(num))
}

// 子スキルの停止状態（complete 以外で止まっているスキル）を列挙する。
const CHILD_LIST = [
  ['goal', (s) => s.goalStatus, 'out/goal/status.json'],
  ['design', (s) => s.designStatus, 'out/design/status.json'],
  ['test', (s) => s.testStatus, 'out/test/status.json'],
  ['implement', (s) => s.implementStatus, 'out/implement/status.json'],
  ['verify', (s) => s.verifyStatus, 'out/verify/status.json'],
  ['probe', (s) => s.probeStatus, 'out/probe/status.json'],
  ['issue', (s) => s.issueStatus, 'out/issue/status.json'],
]

// triage を呼ぶのは playbook の run だけ。
const PLAYBOOK_CHILD_LIST = [...CHILD_LIST, ['triage', (s) => s.triageStatus, 'out/triage/status.json']]

const isComplete = (st) => !!(st && st.stopped && st.stopped.stop === 'complete')

// 子のスキルの今の status（audit は phase のもの）。loom が status を読まないスキルと、まだ書かれていない status は null。
export function childStatus(snap, skill, phase) {
  if (skill === 'audit') return (snap.audits || {})[phase] || null
  const child = PLAYBOOK_CHILD_LIST.find(([name]) => name === skill)
  return (child && child[1](snap)) || null
}

// 子のスキルの停止（complete 以外）。止まっていなければ null。
export function childHalt(snap, skill, phase) {
  const st = childStatus(snap, skill, phase)
  if (!st || !st.stopped || isComplete(st)) return null
  const where = skill === 'audit'
    ? { phase, status_path: `out/audit/status-${phase}.json` }
    : { status_path: PLAYBOOK_CHILD_LIST.find(([name]) => name === skill)[2] }
  return { skill, ...where, stop: st.stopped.stop, reasons: arr(st.stopped.reasons), cause: st.stopped.cause || null, questions: arr(st.questions) }
}

// 止まっている子の列挙。playbook の run は、上の層の指摘だけを問う audit の needs_input も停止に数える（write-findings が complete を要る）。
export function childHalts(snap, { playbook = false } = {}) {
  return [
    ...(playbook ? PLAYBOOK_CHILD_LIST : CHILD_LIST).map(([name]) => childHalt(snap, name)),
    ...Object.entries(snap.audits || {}).map(([phase, st]) => (!playbook && isAuditDone(st) ? null : childHalt(snap, 'audit', phase))),
  ].filter(Boolean)
}

// 子の停止を loom の停止にする。mode の decide と playbook の手の停止が同じこの式を使う。
export function haltStop(h) {
  const stop = h.stop === 'needs_input' || h.stop === 'limit' ? h.stop : 'blocked'
  return {
    action: 'stop',
    stop,
    reasons: [`スキル ${h.skill}${h.phase ? `（段 ${h.phase}）` : ''} が ${h.stop} で止まった`, ...h.reasons],
    ...(stop === 'blocked' ? { cause: h.cause || h.skill } : {}),
    halted_skill: h,
    questions: h.questions,
  }
}

// 利用者に聞かず動かして決める問い（design の status の experiments。#330）。design が needs_input で止まっているときだけ。
export function experimentsOpen(snap, halts = childHalts(snap)) {
  const h = halts.find((x) => x.skill === 'design')
  return h && h.stop === 'needs_input' ? arr(snap.designStatus && snap.designStatus.experiments) : []
}
// 実験で決めた問い（design の status の写し。loom は保存しない）を報告の notes に 1 行ずつ。
const experimentNotes = (snap) => arr(snap.designStatus && snap.designStatus.experiment_answers).map((e) => `実験で決めた問い: ${e.question}（${e.id}）→ ${e.answer}。観測: ${e.observed}。根拠: ${arr(e.evidence).map((x) => x.path).join(', ')}`)

// retro の routes.json から差し戻し計画を作る。
export function planFromRoutes(routesDoc) {
  const routes = arr(routesDoc && routesDoc.routes)
  const designArch = []
  const designUnits = {} // { [unit]: causes[] }
  const testUnits = {}
  const implUnits = {}
  const human = [...arr(routesDoc && routesDoc.human)]
  const notes = [...arr(routesDoc && routesDoc.notes)]
  for (const r of routes) {
    if (r.target === 'arch') designArch.push(r.cause)
    else if (r.target === 'unit_design' && r.unit) (designUnits[r.unit] ||= []).push(r.cause)
    else if (r.target === 'unit_test' && r.unit) (testUnits[r.unit] ||= []).push(r.cause)
    else if (r.target === 'unit_impl' && r.unit) (implUnits[r.unit] ||= []).push(r.cause)
    else if (r.target === 'goal' || r.target === 'human') {
      human.push({ id: `route:${r.event_id}`, reason: r.target === 'goal' ? '目標・方針の層への差し戻し' : '人間が決める欠陥', text: r.cause })
    } else if (r.target === 'notes') {
      if (r.cause) notes.push(r.cause)
    }
  }
  const hasDesign = designArch.length > 0 || Object.keys(designUnits).length > 0
  const hasTest = Object.keys(testUnits).length > 0
  const hasImpl = Object.keys(implUnits).length > 0
  const rework = []
  if (hasDesign) {
    const causes = { ...(designArch.length ? { arch: designArch } : {}), ...designUnits }
    rework.push({
      skill: 'design',
      payload: { ...(designArch.length ? { arch: true } : {}), ...(Object.keys(designUnits).length ? { units: Object.keys(designUnits) } : {}), causes },
    })
  }
  if (hasTest) {
    rework.push({ skill: 'test', payload: { units: Object.keys(testUnits), causes: testUnits } })
  }
  if (hasImpl) {
    rework.push({ skill: 'implement', payload: { units: Object.keys(implUnits), causes: implUnits } })
  }
  return { rework, human, notes, hasRework: rework.length > 0 }
}

export function reworkSummary(plan) {
  const parts = []
  for (const rw of arr(plan && plan.rework)) {
    if (rw.skill === 'design') {
      if (rw.payload.arch) parts.push(`方式設計のやり直し（原因: ${arr(rw.payload.causes && rw.payload.causes.arch).join(' / ')}）`)
      for (const u of arr(rw.payload.units)) parts.push(`単位 ${u} の設計のやり直し（原因: ${arr(rw.payload.causes && rw.payload.causes[u]).join(' / ')}）`)
    } else if (rw.skill === 'test') {
      for (const u of arr(rw.payload.units)) parts.push(`単位 ${u} のテストのやり直し（原因: ${arr(rw.payload.causes && rw.payload.causes[u]).join(' / ')}）`)
    } else if (rw.skill === 'implement') {
      for (const u of arr(rw.payload.units)) parts.push(`単位 ${u} の実装のやり直し（原因: ${arr(rw.payload.causes && rw.payload.causes[u]).join(' / ')}）`)
    }
  }
  return parts.join('; ')
}

// 今の周で audit・verify の結果が新しいかを測る指紋。
export const auditKey = (cycle, phase, basis) => `${cycle}:${phase}:${basis}`
export const contractSig = (doc) => (doc ? sha16(JSON.stringify(doc)) : null)
export const routesSig = contractSig

function auditProblems(auditStatus, verifyStatus = null) {
  if (!auditStatus) return { required: [], unseen: [], undecided: [] }
  const c = classifyFindings(auditStatus, verifyStatus)
  const undecided = arr(auditStatus.undecided)
  const undecidedIds = new Set(undecided.map((u) => u && u.id).filter(Boolean))
  const unseen = arr(auditStatus.unseen).filter((u) => !undecidedIds.has(u && u.what))
  return { required: c.required, unseen, undecided }
}

// 悪かった出来事があるか（audit 後 / verify 後）。
export function auditHasProblems(auditStatus, verifyStatus = null) {
  const p = auditProblems(auditStatus, verifyStatus)
  return p.required.length > 0 || p.unseen.length > 0 || p.undecided.length > 0
}

function auditProblemReason(phase, auditStatus, verifyStatus = null) {
  const p = auditProblems(auditStatus, verifyStatus)
  const parts = []
  if (p.required.length > 0) parts.push(`必須の欠陥 ${p.required.length} 件`)
  if (p.unseen.length > 0) parts.push(`未見 ${p.unseen.length} 件`)
  if (p.undecided.length > 0) parts.push(`未決 ${p.undecided.length} 件`)
  return `audit(${phase}) で問題が見つかった（${parts.join('・')}）。out/audit/status-${phase}.json を確認して修正するか、必要なら retro を明示的に実行して振り返る`
}

function reviewNotes(auditStatus, verifyStatus = null) {
  const p = auditProblems(auditStatus, verifyStatus)
  const out = []
  for (const f of p.required) out.push(`必須の指摘 [${f.id}]${f.layer ? `（${f.layer}）` : ''}: ${f.claim}`)
  for (const u of p.unseen) out.push(`未見 [${u.what}]: ${u.why}`)
  for (const u of p.undecided) out.push(`未決 [${u.id}]: ${u.reason}`)
  return out
}

const isStaleOn = (entry, sig, basis) => !!(entry && entry.sig === sig && entry.basis !== basis)

// ---------------- テストの検出力（#326。references/design.md「テストの検出力」） ----------------
// test の契約の全ての単位の tests_hash の和（path の順）。
const testsUnion = (testStatus) => arr(testStatus && testStatus.units).flatMap((u) => arr(u.tests_hash))
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
const hashKey = (xs) => JSON.stringify(xs.map((x) => [x.path, x.hash]))
const currentTestHash = (testStatus) => new Map(testsUnion(testStatus).map((x) => [x.path, x.hash]))
// 実装の前の関門の鍵: verify の実装の前の出来事（stage: 'before'）の id の集合の指紋。verify は通ったファイルの出来事を
// 中身ごとに 1 回だけ残すので、鍵が変わることと retro がまだ取り込んでいない出来事があることが同じになる。
const beforeEventIds = (snap) => arr(snap.verifyStatus && snap.verifyStatus.events).filter((e) => e && e.stage === 'before').map((e) => e.id).sort()
const beforeGateKey = (snap) => `verify:before:${sha16(JSON.stringify(beforeEventIds(snap)))}`
// 実装の前に通った（ok: false）ファイルのうち、hash が今の test の契約と同じもの。
function stayedBefore(snap) {
  const B = snap.verifyStatus && snap.verifyStatus.before
  if (!B || !B.readable) return []
  const cur = currentTestHash(snap.testStatus)
  return arr(B.results).filter((r) => r.ok === false && cur.get(r.path) === r.hash).map((r) => r.path)
}
// ---------------- 振る舞いの固定（#327。test の references/design.md「振る舞いの固定（#327）」の loom の変更） ----------------
// 固定のファイルの和（pins）と、T が全て固定のファイルの単位（pin_only）は、ledger の pinSets で設計の契約から決める（test の references/design.md「共有の判定」）。
// 固定のファイルのうち、今の中身の緑の記録（実装の前に 0 で終わった、今の test の契約と同じ hash の行）が無いもの。
export function pinGaps(snap) {
  const B = snap.verifyStatus && snap.verifyStatus.before
  const cur = currentTestHash(snap.testStatus)
  const gaps = []
  for (const p of pinSets(snap.design && snap.design.units).pins) {
    const row = B ? arr(B.results).find((r) => r.path === p) : null
    let why = null
    if (!B || !arr(B.pins).includes(p)) why = '実装の前に固定のテストとして流していない'
    else if (!B.readable) why = '実装の前の結果を読めない'
    else if (row && row.ok === null) why = '実装の前の実行に終了コードが無い'
    else if (row && row.ok === false && row.hash === cur.get(p)) why = '今の実装で落ちた'
    else if (!row || row.hash !== cur.get(p)) why = '緑の記録の後に中身が変わった'
    if (why) gaps.push({ path: p, why })
  }
  return gaps
}
// ---------------- 再現のテスト（#328。test の references/design.md「再現のテスト（#328）」の loom の変更） ----------------
// 再現のファイル（repros）の赤の記録（実装の前に 0 以外で終わった、今の test の契約と同じ hash の行）。無ければ止める。
export function reproGaps(snap) {
  const B = snap.verifyStatus && snap.verifyStatus.before
  const cur = currentTestHash(snap.testStatus)
  const gaps = []
  for (const p of reproSets(snap.design && snap.design.units).repros) {
    const row = B ? arr(B.results).find((r) => r.path === p) : null
    let why = null
    if (!B) why = '実装の前に流していない'
    else if (!B.readable) why = '実装の前の結果を読めない'
    else if (!row) why = '実装の前に流していない'
    else if (row.ok === null) why = '実装の前の実行に終了コードが無い'
    else if (row.hash !== cur.get(p)) why = '赤の記録の後に中身が変わった'
    else if (row.ok === false) why = '症状が起きた今の実装で通った'
    if (why) gaps.push({ path: p, why })
  }
  return gaps
}
// 再現のファイルの実装の後の緑の記録（今の impl_key の after で 0 で終わった行）が無いもの。
export function reproGreenGaps(snap) {
  const v = snap.verifyStatus
  const A = v && v.after
  const gaps = []
  for (const p of reproSets(snap.design && snap.design.units).repros) {
    const row = A && A.key === v.impl_key ? arr(A.results).find((r) => r.path === p) : null
    if (!row || row.ok !== true) gaps.push({ path: p, why: !row ? '実装の後に流していない' : '実装の後に通らない' })
  }
  return gaps
}
const symptomItemId = (c, goalVer) => `symptom:${c}:${goalVer}`
const SYMPTOM_REASON = '依頼の症状が今の実装で起きなかった。症状を再現できないまま進める（修正の再現テストは求めない）なら answer か dismiss'
const NUMERIC_BASE_REASON = '数値の基準の基準値（今の実装の測定）が判断不能だった。判断不能のまま進める（修正の前後の比較を合格に数えない）なら answer か dismiss'
const NUMERIC_AFTER_REASON = '数値の基準が実装の後に判断不能だった（合格に数えない）。判断不能のまま受け入れるなら answer か dismiss'
const REASON_WORDS = { runs_short: '回数が足りない', run_failed: '実行が失敗した', errors: 'エラーがある', no_work: '処理が走っていない', unit_mismatch: '単位が違う', config_mismatch: '条件が両側で違う', straddles: '閾値をまたいでいる', review_inconclusive: '制限要因を名指せない・吟味が判断不能', base_inconclusive: '基準側が判断不能のまま進めた' }
const reasonText = (rs) => arr(rs).map((r) => REASON_WORDS[r] || r).join('・') || '理由なし'
const numericHumanItems = (snap, ver, kind) => {
  const st = kind === 'base' ? numericBaseState(snap.goal, snap.verifyStatus) : numericAfterState(snap.goal, snap.verifyStatus)
  return st.inconclusive.map((x) => ({ id: `numeric:${x.id}:${ver}`, reason: kind === 'base' ? NUMERIC_BASE_REASON : NUMERIC_AFTER_REASON, text: `基準 ${x.id}: ${reasonText(x.reasons)}` }))
}
const PIN_MUTANTS_REASON = '固定のテストだけの単位で変異が生き残った。受け入れるなら dismiss、受け入れないなら新しい stateDir でやり直す'
// T が全て固定のファイルの単位で、今の実装の変異が生き残ったものの利用者への項目（単位ごとに 1 つ）。
function pinMutantItems(snap) {
  const v = snap.verifyStatus
  const M = v && v.mutants
  if (!M || M.key !== v.impl_key) return []
  const only = new Set(pinSets(snap.design && snap.design.units).pin_only)
  const byUnit = new Map()
  for (const r of arr(M.results)) {
    if (r.verdict !== 'survived' || !only.has(r.unit)) continue
    if (!byUnit.has(r.unit)) byUnit.set(r.unit, [])
    byUnit.get(r.unit).push(`${r.path}（${r.why}）`)
  }
  return [...byUnit].map(([unit, xs]) => ({ id: `mutants:${unit}:${M.key}`, reason: PIN_MUTANTS_REASON, text: `単位 ${unit}: ${xs.join('; ')}` }))
}

// 関門の retro を経ても同じ中身のまま実装へ進んだファイル。固定のファイルは赤のまま進まないので開示しない（#327）。
const passedBefore = (L, snap) => {
  if (!L.test || L.retro_done['verify:before'] !== beforeGateKey(snap)) return []
  const pins = new Set(pinSets(snap.design && snap.design.units).pins)
  const repros = new Set(reproSets(snap.design && snap.design.units).repros)
  return stayedBefore(snap).filter((p) => !pins.has(p) && !repros.has(p))
}
const PASSED_BEFORE = '実装の前に落ちなかったまま進んだ'
// complete の報告の notes に足す行: 関門を通したファイルと、verify の unseen。
// 症状の段を流さない run（create と --no-exec の update）の、再現の基準の開示。
function skippedSymptomNotes(L, snap) {
  const ids = reproIds(snap.goal)
  if (!ids.length) return []
  if (L.mode === 'create') return [`再現の基準（${ids.join('・')}）の症状は create では流さない（未再現として開示する対象でない）`]
  if (L.mode === 'update' && !L.executable) return [`再現の基準（${ids.join('・')}）の症状は --no-exec のため流していない（修正の前後で同じ再現を示していない）`]
  return []
}
// 数値の基準の開示（#329）: 判断不能のまま進めたものと、基準値を測っていない run。
function numericNotes(L, snap) {
  const ids = numericIds(snap.goal)
  if (!ids.length) return []
  const v = snap.verifyStatus
  const notes = []
  if (L.mode === 'update' && !L.executable) notes.push(`数値の基準（${ids.join('・')}）の基準値は --no-exec のため測っていない（修正の前後の比較をしていない）`)
  for (const x of numericBaseState(snap.goal, v).inconclusive) notes.push(`数値の基準 ${x.id} の基準値が判断不能（${reasonText(x.reasons)}）のまま進めた。合格に数えていない`)
  for (const x of numericAfterState(snap.goal, v).inconclusive) notes.push(`数値の基準 ${x.id} が実装の後に判断不能（${reasonText(x.reasons)}）。合格に数えていない`)
  return notes
}
// retro の再発を止める提案（routes.json の prevent）。当てず、報告に載せるだけ（利用者が採るか決める。#332）。
export const preventNotes = (routesDoc) => arr(routesDoc && routesDoc.prevent).map((p) =>
  `再発を止める提案（${p.level}。出来事 ${p.event_id}、同じ原因の過去の差し戻し ${p.recurrences} 回）: ${p.proposal}${p.cheap_signal ? `。安く常に出す信号: ${p.cheap_signal}` : ''}`)
// 症状が起きないまま受け入れた再現の基準（受け入れは answer・dismiss のどちらも数える）。notes と報告の asked の正本。
export function acceptedUnreproduced(L, snap) {
  if (L.mode !== 'update') return []
  return symptomState(snap.goal, snap.verifyStatus).unreproduced.filter((c) => answered(L, symptomItemId(c, snap.goal.version)))
}
// 症状が起きないまま受け入れた再現の基準の開示（SKILL.md「未再現」）。
function unreproducedNotes(L, snap) {
  return acceptedUnreproduced(L, snap).map((c) => `再現の基準 ${c} は症状が起きないまま進めた（未再現）`)
}
export const reportNotes = (L, snap) => [
  ...passedBefore(L, snap).map((p) => `${PASSED_BEFORE}: ${p}`),
  ...skippedSymptomNotes(L, snap),
  ...unreproducedNotes(L, snap),
  ...numericNotes(L, snap),
  ...experimentNotes(snap),
  ...preventNotes(snap.retroRoutes),
  ...arr(snap.verifyStatus && snap.verifyStatus.unseen).map((u) => `verify の確かめていないもの: ${u.what}: ${u.why}`),
]

// 実装の後の「verify が落ちた」（references/design.md「verify が落ちた」の読み分け）。実装の前の ok: false は実装の前の関門だけが読む。
export function verifyHasFailure(verifyStatus, testStatus, design = null) {
  if (!verifyStatus) return false
  if (verifyStatus.checks && verifyStatus.checks.passed === false) return true
  if (verifyStatus.e2e && verifyStatus.e2e.outcome === 'failed') return true
  const cur = currentTestHash(testStatus)
  if (arr(verifyStatus.before && verifyStatus.before.results).some((r) => r.reason && r.reason.verdict === 'defect' && cur.get(r.path) === r.hash)) return true
  // 数値の基準が閾値を満たさない、または基準側より悪化した（#329）。判断不能は失敗でなく、利用者に問う。
  if (arr(verifyStatus.numeric).some((r) => r.phase === 'after' && r.key === verifyStatus.impl_key && numericFailed(r))) return true
  // 実装の後に固定のファイルが落ちた（#327）。
  const A = verifyStatus.after
  if (A && A.key === verifyStatus.impl_key && arr(A.results).some((r) => r.ok === false)) return true
  // T が全て固定のファイルの単位の生き残りは数えず、利用者に問う（#327）。
  const M = verifyStatus.mutants
  const only = new Set(pinSets(design && design.units).pin_only)
  if (M && M.key === verifyStatus.impl_key && arr(M.results).some((r) => r.verdict === 'survived' && !only.has(r.unit))) return true
  return false
}

// issue の契約が今の goal・design・phase の版に結ばれ、issue が complete で止まっている。
// issue は plan の流れの子。plan でない run は out/issue/ を読まない。retro は単体実行専用のため、どの mode でも読まない。
export const scopeSnap = (L, snap) => ({
  ...snap,
  retroStatus: null,
  retroRoutes: null,
  ...(L && L.mode === 'plan' ? {} : { issue: null, issueStatus: null }),
})

export function issueFresh(snap, goalVer) {
  const I = snap.issue
  const st = snap.issueStatus
  return !!(I && st && st.stopped && st.stopped.stop === 'complete' && snap.design
    && I.goal_version === goalVer && I.design_version === snap.design.version && I.landings_version === snap.design.landings_version)
}

// 次の 1 手か停止を決める。
// 返り値:
// - { action: 'stop', stop, reasons, cause?, stale_basis?, ... }
// - { action: 'rework', skill, file, summary, payload }
// - { action: 'call', skill, phase?, mode?, ... }
export function decide(L, snap0) {
  const snap = scopeSnap(L, snap0)
  const stop = (kind, reasons, extra = {}) => ({ action: 'stop', stop: kind, reasons, ...extra })

  // 1. 全体の起動数上限
  const used = totalAgents(snap)
  if (used >= L.config.max_agents_total) {
    return stop('limit', [`起動数が上限 ${L.config.max_agents_total} に達した（${used}）`], { agents_total: used })
  }

  // 2. 未回答の人間判断（目標/方針の層・症状未再現・変異受け入れ・数値判断不能など）
  const humans = openHuman(L)
  if (humans.length) {
    return stop('needs_input', ['人間が決める項目がある（目標・方針の層、または受け入れ判断）'], { questions: humans })
  }

  // 3. 保留中の rework（司令塔が対象スキルの rework CLI を流して mark-reworked するまで進めない）
  if (L.pending_rework.length) {
    const rw = L.pending_rework[0]
    return { action: 'rework', skill: rw.skill, file: rw.file, summary: rw.summary, payload: rw.payload }
  }

  // 3.5 mode === 'plan': issue の next は repo を受けず、issue の台帳の repo に Issue を作る。
  // 同じ stateDir に別の repo の issue の台帳があれば、その下書きの承認を求める前に止める（--issue-repo を黙って無視しない）。
  if (L.mode === 'plan' && snap.issue && snap.issue.repo !== L.issue_repo) {
    return stop('blocked', [`issue の台帳の repo（${snap.issue.repo}）が --issue-repo（${L.issue_repo}）と違う。新しい stateDir でやり直す`], { cause: 'issue_repo_mismatch' })
  }

  // 4. 子スキルの異常停止（needs_input / blocked / limit）はそのまま上へ返して止める
  let halts = childHalts(snap)
  // 4.5 実験で決まる問い（#330）: design が止まっていて、利用者に聞かず動かして決める問いがあるなら、verify に動かさせて答えを design へ入れる。
  // 他の子が止まっているときは、その停止を先に返す（実験の実行が壊れたまま黙って進めない）。
  const open = experimentsOpen(snap, halts)
  if (open.length) {
    const others = halts.filter((x) => x.skill !== 'design')
    if (!others.length) {
      const done = new Set(arr(snap.experimentResults && snap.experimentResults.results).map((r) => r.id))
      if (open.every((e) => done.has(e.id))) return { action: 'call', skill: 'design', mode: 'experiment', initialized: true, experiment_ids: open.map((e) => e.id) }
      return { action: 'call', skill: 'verify', mode: 'experiment', initialized: !!snap.verifyStatus, experiment_ids: open.map((e) => e.id) }
    }
    halts = [...others, ...halts.filter((x) => x.skill === 'design')]
  }
  if (halts.length) return haltStop(halts[0])

  // 5. Step 1: goal（全 mode 共通。契約が無い・未完了・unmet あり）
  if (!goalReady(snap.goal, snap.goalStatus)) {
    return { action: 'call', skill: 'goal', initialized: !!snap.goalStatus }
  }

  const goalVer = snap.goal.version

  // 6. mode === 'review': goal → audit(review) → verify(repro) → complete（retro は自動起動しない）
  if (L.mode === 'review') {
    const reviewAudit = snap.audits && snap.audits.review
    const rKey = auditKey(L.cycle, 'review', goalVer)
    if (!isAuditDone(reviewAudit) || reviewAudit.goal_version !== goalVer) {
      return { action: 'call', skill: 'audit', phase: 'review', initialized: Object.keys(snap.audits || {}).length > 0 }
    }
    const c = classifyFindings(reviewAudit, snap.verifyStatus)
    if (L.executable && c.needsRepro.length > 0 && L.repro_done.review !== rKey) {
      return { action: 'call', skill: 'verify', mode: 'repro', phase: 'review', initialized: !!snap.verifyStatus, repro_key: rKey }
    }
    const finalClass = classifyFindings(reviewAudit, snap.verifyStatus)
    return stop('complete', ['対象を検査した（確かめるだけで直さない。振り返りが必要な場合は retro を明示的に実行する）'], {
      routes: [],
      human: [],
      notes: reviewNotes(reviewAudit, snap.verifyStatus),
      unverified: finalClass.unverified.map((f) => ({ id: f.id, phase: 'review', claim: f.claim, evidence_level: f.evidence_level })),
    })
  }

  // 6.5 振る舞い不変の基準があるのにテストの argv が無い（#327）。design・audit・test を起動する前に止める。
  // plan は実装しないのでテストの argv を受けず、この関門を通らない。
  const invIds = invariantIds(snap.goal)
  if (L.mode !== 'plan' && !L.test && invIds.length) {
    return stop('blocked', [`振る舞い不変の基準（${invIds.join('・')}）があるのにテストの argv が無い。--test つきの新しい stateDir でやり直す`], { cause: 'invariant_without_test' })
  }

  // 6.6 数値の基準があるのに測定の定義が無い（#329）。測り方の argv は利用者が run の始めに固定する。
  const numIds = numericIds(snap.goal)
  if (L.mode !== 'plan') {
    const have = new Set(arr(L.measure).map((m) => m.criterion))
    const lack = numIds.filter((c) => !have.has(c))
    if (lack.length) return stop('blocked', [`数値の基準（${lack.join('・')}）があるのに測定の定義（--measure）が無い。--measure つきの新しい stateDir でやり直す`], { cause: 'numeric_without_measure' })
  }

  // 7. mode === 'update' の現状検査（baseline）
  if (L.mode === 'update' && !L.baseline_done) {
    const baseAudit = snap.audits && snap.audits.baseline
    if (!isAuditDone(baseAudit) || baseAudit.goal_version !== goalVer) {
      return { action: 'call', skill: 'audit', phase: 'baseline', initialized: Object.keys(snap.audits || {}).length > 0 }
    }
    const bc = classifyFindings(baseAudit, null)
    const goalFindings = bc.required.filter((f) => isGoalLayerFinding(f) && !answered(L, `baseline:${f.id}`))
    if (goalFindings.length > 0) {
      return { action: 'baseline_goal_halt', findings: goalFindings }
    }
    return { action: 'mark_baseline_done' }
  }

  // 7.5 再現の基準の症状（#328）: update で実行できるとき、設計の前に依頼の症状を今の実装で確かめる。
  if (L.mode === 'update' && L.executable && !(snap.design && snap.design.goal_version !== goalVer) && (reproIds(snap.goal).length || numIds.length)) {
    const v = snap.verifyStatus
    const ss = symptomState(snap.goal, v)
    const nb = numericBaseState(snap.goal, v)
    if (ss.missing.length || nb.missing.length) {
      const ran = v && v.mode === 'symptom' && v.stopped && v.stopped.stop === 'complete'
      if (ran && ss.missing.length) return stop('blocked', [`再現の基準（${ss.missing.join('・')}）の症状の結果が verify に無い。新しい stateDir でやり直す`], { cause: 'symptom_missing' })
      if (ran) return stop('blocked', [`数値の基準（${nb.missing.join('・')}）の基準値が verify に無い。新しい stateDir でやり直す`], { cause: 'numeric_missing' })
      return { action: 'call', skill: 'verify', mode: 'symptom', initialized: !!v }
    }
    if (ss.reproduced.length && !L.test) {
      return stop('blocked', [`再現の基準（${ss.reproduced.join('・')}）の症状が起きたのにテストの argv が無い。--test つきの新しい stateDir でやり直す`], { cause: 'repro_without_test' })
    }
    const items = ss.unreproduced.map((c) => ({ id: symptomItemId(c, snap.goal.version), reason: SYMPTOM_REASON, text: `基準 ${c}: ${(arr(snap.goal.criteria).find((x) => x.id === c) || {}).text || ''}` })).filter((h) => !answered(L, h.id))
    if (items.length) return { action: 'symptom_halt', items }
    const nitems = numericHumanItems(snap, goalVer, 'base').filter((h) => !answered(L, h.id))
    if (nitems.length) return { action: 'numeric_halt', items: nitems }
  }

  // 8. design
  if (snap.design && snap.design.goal_version !== goalVer && snap.designStatus && snap.designStatus.stopped && snap.designStatus.stopped.stop === 'complete') {
    return stop('blocked', [`目標の版が ${snap.design.goal_version} から ${goalVer} に変わったが、design は既存の台帳で目標の版を差し替えられない（新しい stateDir でやり直す）`], { cause: 'goal_changed' })
  }
  if (!snap.design || !snap.designStatus || !snap.designStatus.stopped || snap.designStatus.stopped.stop !== 'complete') {
    return { action: 'call', skill: 'design', initialized: !!snap.designStatus, baseline: L.mode === 'update' && L.baseline_done }
  }

  const designVer = snap.design.version

  // 9. audit (phase: 'design')（問題があれば retro を自動起動せず停止する）
  {
    const dAudit = snap.audits && snap.audits.design
    const dKey = auditKey(L.cycle, 'design', designVer)
    const dSig = contractSig(dAudit)
    const dFresh = isAuditDone(dAudit) && dAudit.goal_version === goalVer
      && dSig !== (L.stale_sigs && L.stale_sigs.design_audit)
      && !isStaleOn(L.stale_sigs && L.stale_sigs.design_audit_basis, dSig, designVer)
    if (!dFresh) {
      return { action: 'call', skill: 'audit', phase: 'design', initialized: Object.keys(snap.audits || {}).length > 0, audit_key: dKey }
    }
    if (auditHasProblems(dAudit, null)) {
      return stop('blocked', [auditProblemReason('design', dAudit, null)], {
        cause: 'audit_design_failed',
        stale_basis: { key: 'design_audit_basis', sig: dSig, basis: designVer },
      })
    }
  }

  // 9.5 mode === 'plan': 設計の検査の後に issue を呼び、issue が今の goal・design・phase の版で complete なら止まる。
  // test・implement・verify を呼ばない。GitHub の側で人が変えたものは、issue を単体（playbook）で呼び直して拾う。
  if (L.mode === 'plan') {
    if (!issueFresh(snap, goalVer)) return { action: 'call', skill: 'issue', initialized: !!snap.issueStatus }
    return stop('complete', ['目標と設計を固定し、設計の検査を通し、phase ごとの Issue を承認のとおりに作った（実装は始めない）'], {
      issues: arr(snap.issue.issues).map((x) => ({ key: x.key, number: x.number, state: x.state })),
      issue_repo: snap.issue.repo,
    })
  }

  // 10. test
  if (!snap.testStatus || !snap.testStatus.stopped || snap.testStatus.stopped.stop !== 'complete' || snap.testStatus.design_version !== designVer) {
    return { action: 'call', skill: 'test', initialized: !!snap.testStatus }
  }

  // 10.5 実装の前の関門（#326）: 実装が一度も始まっていない間だけ、テストが実装の前に落ちるかを verify で確かめる。
  if (L.test && !snap.implementStatus) {
    const v = snap.verifyStatus
    const done = v && v.stopped && v.stopped.stop === 'complete'
    // before.pins が今の設計の pins の和と違えば、固定のファイルの期待が変わったので流し直す（#327）。
    const fresh = done && (v.before === null ? v.mode === 'before'
      : hashKey(v.before.tests_hash) === hashKey(testsUnion(snap.testStatus)) && JSON.stringify(arr(v.before.pins)) === JSON.stringify(pinSets(snap.design && snap.design.units).pins))
    if (!fresh) return { action: 'call', skill: 'verify', mode: 'before', initialized: !!v }
    // verify の台帳がテストの argv 無しで開かれていると before を流さずに complete する。呼び直しても変わらない。
    if (v.mode === 'before' && v.before === null) {
      return stop('blocked', ['verify の台帳にテストの argv が無い。新しい stateDir でやり直す'], { cause: 'verify_without_test' })
    }
    if (!pinGaps(snap).length && !reproGaps(snap).length && stayedBefore(snap).length && beforeEventIds(snap).length) {
      return stop('blocked', [`実装の前に通るテストがある（${stayedBefore(snap).join('・')}）。テストを書き直すか、必要なら retro を明示的に実行して振り返る`], { cause: 'verify_before_failed' })
    }
  }

  // 10.6 固定のファイルの緑の記録（#327）: 実装の前と後の両方で毎回照らし、無ければ止まる。
  const gaps = pinGaps(snap)
  if (gaps.length) {
    return stop('blocked', [...gaps.map((g) => `固定のテストに今の中身の緑の記録が無い: ${g.path}（${g.why}）`), '新しい stateDir でやり直す'], { cause: 'pin_not_green' })
  }

  // 10.7 再現のファイルの赤の記録（#328）: 実装の前と後の両方で毎回照らし、無ければ止まる。
  const rgaps = reproGaps(snap)
  if (rgaps.length) {
    return stop('blocked', [...rgaps.map((g) => `再現のテストに今の中身の赤の記録が無い: ${g.path}（${g.why}）`), '新しい stateDir でやり直す'], { cause: 'repro_not_red' })
  }

  // 11. implement
  if (!snap.implementStatus || !snap.implementStatus.stopped || snap.implementStatus.stopped.stop !== 'complete' || snap.implementStatus.design_version !== designVer) {
    return { action: 'call', skill: 'implement', initialized: !!snap.implementStatus }
  }

  const implKey = sha16(JSON.stringify({ designVer, units: arr(snap.implementStatus.units).map((u) => [u.id, u.impl_for, u.impl_hash]), boundary_test: snap.implementStatus.boundary_test && snap.implementStatus.boundary_test.hash }))

  // 12. verify (mode: 'full')（失敗時は retro を自動起動せず停止する）
  const vSig = contractSig(snap.verifyStatus)
  const vFullDone = snap.verifyStatus && snap.verifyStatus.stopped && snap.verifyStatus.stopped.stop === 'complete'
    && (snap.verifyStatus.checks.key !== null || (snap.verifyStatus.e2e && snap.verifyStatus.e2e.key !== null) || (snap.verifyStatus.after && snap.verifyStatus.after.key !== null))
    && vSig !== (L.stale_sigs && L.stale_sigs.verify)
    && !isStaleOn(L.stale_sigs && L.stale_sigs.verify_basis, vSig, implKey)
  if (!vFullDone) {
    return { action: 'call', skill: 'verify', mode: 'full', initialized: !!snap.verifyStatus }
  }

  // 12.5 blocked になる検査を needs_input（人に問う halt）より先にまとめる。
  const verifyBasis = { key: 'verify_basis', sig: vSig, basis: implKey }
  if (numIds.length) {
    const na = numericAfterState(snap.goal, snap.verifyStatus)
    if (na.missing.length) return stop('blocked', [`数値の基準（${na.missing.join('・')}）の実装の後の測定が verify に無い。新しい stateDir でやり直す`], { cause: 'numeric_missing' })
    if (na.failed.length) return stop('blocked', [`数値の基準（${na.failed.map((x) => x.id).join('・')}）が閾値を満たさない・悪化のまま。新しい stateDir でやり直す`], { cause: 'numeric_failed', stale_basis: verifyBasis })
  }
  const rgreen = reproGreenGaps(snap)
  if (rgreen.length) {
    return stop('blocked', [...rgreen.map((g) => `再現のテストに実装の後の緑の記録が無い: ${g.path}（${g.why}）`), '新しい stateDir でやり直す'], { cause: 'repro_not_green', stale_basis: verifyBasis })
  }
  if (verifyHasFailure(snap.verifyStatus, snap.testStatus, snap.design)) {
    return stop('blocked', ['verify(full) が失敗した。out/verify/status.json を確認して修正するか、必要なら retro を明示的に実行して振り返る'], { cause: 'verify_failed', stale_basis: verifyBasis })
  }

  // 12.6 人に問う halt（T が全て固定のファイルの単位の変異生き残り・数値の基準の判断不能）。
  const pinItems = pinMutantItems(snap).filter((h) => !answered(L, h.id))
  if (pinItems.length) return { action: 'pin_mutants_halt', items: pinItems }
  if (numIds.length) {
    const aitems = numericHumanItems(snap, implKey, 'after').filter((h) => !answered(L, h.id))
    if (aitems.length) return { action: 'numeric_halt', items: aitems }
  }

  // 13. audit (phase: 'impl') + verify (mode: 'repro')（問題があれば retro を自動起動せず停止する）
  let implUnverified = []
  {
    const iAudit = snap.audits && snap.audits.impl
    const iKey = auditKey(L.cycle, 'impl', implKey)
    const iSig = contractSig(iAudit)
    const iFresh = isAuditDone(iAudit) && iAudit.goal_version === goalVer
      && iSig !== (L.stale_sigs && L.stale_sigs.impl_audit)
      && !isStaleOn(L.stale_sigs && L.stale_sigs.impl_audit_basis, iSig, implKey)
    if (!iFresh) {
      return { action: 'call', skill: 'audit', phase: 'impl', initialized: Object.keys(snap.audits || {}).length > 0, audit_key: iKey }
    }
    const ic = classifyFindings(iAudit, snap.verifyStatus)
    if (L.executable && ic.needsRepro.length > 0 && L.repro_done.impl !== iKey) {
      return { action: 'call', skill: 'verify', mode: 'repro', phase: 'impl', initialized: !!snap.verifyStatus, repro_key: iKey }
    }
    const finalIc = classifyFindings(iAudit, snap.verifyStatus)
    implUnverified = finalIc.unverified.map((f) => ({ id: f.id, phase: 'impl', claim: f.claim, evidence_level: f.evidence_level }))
    if (auditHasProblems(iAudit, snap.verifyStatus)) {
      return stop('blocked', [auditProblemReason('impl', iAudit, snap.verifyStatus)], {
        cause: 'audit_impl_failed',
        unverified: implUnverified,
        stale_basis: { key: 'impl_audit_basis', sig: iSig, basis: implKey },
      })
    }
  }

  return stop('complete', ['全ての単位を設計・実装し、設計レビュー・検証・実装レビューを通し、戻す欠陥が残っていない'], {
    unverified: implUnverified,
    notes: reportNotes(L, snap),
  })
}

export function buildStatus(L, snap0, unverified = []) {
  const snap = scopeSnap(L, snap0)
  const skills = []
  for (const [name, get, statusPath] of CHILD_LIST) {
    const st = get(snap)
    if (st) skills.push({ name, status_path: statusPath, stop: st.stopped ? st.stopped.stop : null })
  }
  for (const [phase, st] of Object.entries(snap.audits || {})) {
    if (st) skills.push({ name: `audit:${phase}`, status_path: `out/audit/status-${phase}.json`, stop: st.stopped ? st.stopped.stop : null })
  }
  const childQuestions = childHalts(snap, { playbook: !!L.playbook }).flatMap((h) => arr(h.questions).map((q) => ({
    ...q,
    text: `[${h.skill}${h.phase ? `:${h.phase}` : ''}] ${q.text}`,
  })))
  const skippedStages = arr(snap.todo && snap.todo.items)
    .filter((i) => i && i.state === 'skipped')
    .map((i) => ({ stage: i.stage, reason: i.reason }))
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: [
      ...openHuman(L).map(humanQuestion),
      ...(L.stopped && L.report ? approvalQuestions(L.report) : []),
      ...childQuestions,
    ],
    pending: L.pending,
    events: L.events,
    calls: L.calls,
    agents_total: totalAgents(snap),
    unseen: passedBefore(L, snap).map((p) => ({ what: p, why: PASSED_BEFORE })),
    ...(L.mode ? { mode: L.mode } : {}),
    ...(L.playbook ? { playbook: L.playbook } : {}),
    ...(L.playbook ? { skipped_stages: skippedStages } : {}),
    cycle_limit: cycleLimit(L),
    skills,
    unverified,
    experiments: arr(snap.designStatus && snap.designStatus.experiment_answers),
    ...(L.stopped && L.report ? { report: L.report } : {}),
    notes: [...arr(L.notes), ...(L.stopped && L.stopped.stop === 'complete' && (L.mode === 'create' || L.mode === 'update') ? reportNotes(L, snap) : [])],
  }
}
