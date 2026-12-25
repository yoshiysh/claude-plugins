// loom router の決定的な部分: 台帳の形、goal を先へ進めてよいかの判定、子スキルの停止、起動数の合計、status の構築。
// ファイル I/O は持たない（loom-cli.mjs が ledger API で読み書きしてここへ渡す）。
import { createHash } from 'node:crypto'
import { approvalQuestions } from './loom-advice.mjs'
import { goalVerified } from '../../ledger/scripts/api.mjs'

const arr = (x) => (Array.isArray(x) ? x : [])
export const sha16 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16)

// goal を先へ進めてよいか: 確定していて（goalVerified）、受け止められていない成果（unmet）が残っていない。
// goal の呼び出しと todo の展開が同じこの判定を使う。確定だけを見る箇所は goalVerified を使う。
export const goalReady = (goal, status) => goalVerified(goal, status) && arr(goal.unmet).length === 0
const DEFAULT_CONFIG = { max_agents_total: 400 }

export function newLedger({
  playbook, repo, request, goal, decisions = null, spec = null, criteria = null, constraints = null,
  inputs = [], targets = [], checks = [], test = null, config = {}, executable = true, measure = [],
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
    playbook,
    repo,
    sources: { request, goal, decisions, spec, criteria, constraints, ...(parts ? { parts } : {}) },
    inputs: [...inputs],
    targets: [...targets],
    checks: checks.map((c) => [...c]),
    test: test ? [...test] : null,
    // 数値の基準の測定の定義（#329。--measure の JSON のまま。verify が goal の基準と照らす）。
    measure: measure.map((m) => ({ ...m })),
    config: { ...DEFAULT_CONFIG, ...config },
    executable: Boolean(executable),
    // 黒板対応表（各 run_id → todo-<n>.json の run 番号）・開示する軽い指摘・層ごとの生成物ファイル。
    run_todos: {},
    disclosed_findings: [],
    layer_files: { ...layerFiles },
    stage_artifacts: {},
    stage_rules: {},
    answers: [], // [{ id, text, dismiss }]
    notes: [],
  }
}

export function validateLedger(L) {
  const p = []
  if (typeof L.playbook !== 'string' || !L.playbook) p.push('playbook が文字列でない')
  if (typeof L.repo !== 'string' || !L.repo) p.push('repo が文字列でない')
  if (!L.sources || typeof L.sources !== 'object' || typeof L.sources.request !== 'string' || typeof L.sources.goal !== 'string') p.push('sources が request と goal を持たない')
  if (!L.config || typeof L.config !== 'object') p.push('config が object でない')
  if (!Array.isArray(L.answers)) p.push('answers が配列でない')
  if (!Array.isArray(L.notes)) p.push('notes が配列でない')
  if (!(L.test === null || Array.isArray(L.test))) p.push('test が null か配列でない')
  if (!(L.measure === undefined || (Array.isArray(L.measure) && L.measure.every((m) => m && typeof m === 'object' && typeof m.criterion === 'string')))) p.push('measure が { criterion, ... } の配列でない')
  return p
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
  ]
  // audit は台帳が 1 つで、status-<phase>.json の agents_total は累積なので最大値だけを数える。
  return others.reduce((sum, s) => sum + num(s), 0) + Math.max(0, ...Object.values(snap.audits || {}).map(num))
}

// loom が status を読む子スキル（audit は phase ごとに持つので別に扱う）。
const CHILD_LIST = [
  ['goal', (s) => s.goalStatus, 'out/goal/status.json'],
  ['design', (s) => s.designStatus, 'out/design/status.json'],
  ['test', (s) => s.testStatus, 'out/test/status.json'],
  ['implement', (s) => s.implementStatus, 'out/implement/status.json'],
  ['verify', (s) => s.verifyStatus, 'out/verify/status.json'],
  ['probe', (s) => s.probeStatus, 'out/probe/status.json'],
  ['triage', (s) => s.triageStatus, 'out/triage/status.json'],
]

const isComplete = (st) => !!(st && st.stopped && st.stopped.stop === 'complete')

// 子のスキルの今の status（audit は phase のもの）。loom が status を読まないスキルと、まだ書かれていない status は null。
export function childStatus(snap, skill, phase) {
  if (skill === 'audit') return (snap.audits || {})[phase] || null
  const child = CHILD_LIST.find(([name]) => name === skill)
  return (child && child[1](snap)) || null
}

// 子のスキルの停止（complete 以外）。止まっていなければ null。
export function childHalt(snap, skill, phase) {
  const st = childStatus(snap, skill, phase)
  if (!st || !st.stopped || isComplete(st)) return null
  const where = skill === 'audit'
    ? { phase, status_path: `out/audit/status-${phase}.json` }
    : { status_path: CHILD_LIST.find(([name]) => name === skill)[2] }
  return { skill, ...where, stop: st.stopped.stop, reasons: arr(st.stopped.reasons), cause: st.stopped.cause || null, questions: arr(st.questions) }
}

// 止まっている子の列挙。
const childHalts = (snap) => [
  ...CHILD_LIST.map(([name]) => childHalt(snap, name)),
  ...Object.keys(snap.audits || {}).map((phase) => childHalt(snap, 'audit', phase)),
].filter(Boolean)

// 子の停止を loom の停止にする。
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

export function buildStatus(L, snap) {
  const skills = []
  for (const [name, get, statusPath] of CHILD_LIST) {
    const st = get(snap)
    if (st) skills.push({ name, status_path: statusPath, stop: st.stopped ? st.stopped.stop : null })
  }
  for (const [phase, st] of Object.entries(snap.audits || {})) {
    if (st) skills.push({ name: `audit:${phase}`, status_path: `out/audit/status-${phase}.json`, stop: st.stopped ? st.stopped.stop : null })
  }
  const childQuestions = childHalts(snap).flatMap((h) => h.questions.map((q) => ({
    ...q,
    text: `[${h.skill}${h.phase ? `:${h.phase}` : ''}] ${q.text}`,
  })))
  const report = L.stopped && L.report ? L.report : null
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: [...(report ? approvalQuestions(report) : []), ...childQuestions],
    pending: L.pending,
    events: L.events,
    calls: L.calls,
    agents_total: totalAgents(snap),
    unseen: [],
    playbook: L.playbook,
    skipped_stages: arr(snap.todo && snap.todo.items).filter((i) => i && i.state === 'skipped').map((i) => ({ stage: i.stage, reason: i.reason })),
    skills,
    unverified: [],
    experiments: arr(snap.designStatus && snap.designStatus.experiment_answers),
    ...(report ? { report } : {}),
    notes: arr(L.notes),
  }
}
