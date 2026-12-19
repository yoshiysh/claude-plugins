// retro のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main } from './retro-cli.mjs'

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'retro-test-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

function putContract(dir, owner, file, data) {
  const out = path.join(dir, 'out', owner)
  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, file), JSON.stringify(data, null, 2))
}

export function putJson(dir, rel, data) {
  const f = path.join(dir, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(data, null, 2))
  return f
}

export function auditStatusFixture({ phase = 'impl', cycle = 1, confirmed = [], events = [], verdict_counts = [], saturation = [] } = {}) {
  return {
    schema: 1,
    phase,
    goal_version: 'goal-v1',
    cycle,
    stopped: { stop: 'complete', reasons: ['ok'] },
    questions: [],
    pending: null,
    events,
    calls: [],
    agents_total: 0,
    unseen: [],
    units: [],
    context: [],
    coverage: { total: 0, seen: 0, disclosed: 0, unseen: 0, ratio: 1 },
    skip: [],
    full_review: { read: [], unread: [], state: 'read', reason: null, cause: null },
    findings: { verdict_counts, layer_counts: [], confirmed, unverifiable: [] },
    references: [],
    groups: [],
    intents: [],
    undecided: [],
    phases: [],
    saturation,
    calibration: null,
    metrics: { reads_new: 0, reads_carried: 0, role_agents: [] },
  }
}

// loom の status（司令塔の判断の出来事を載せる。LOOM_STATUS_SCHEMA の最小の形）。
export function loomStatusFixture({ events = [], stopped = { stop: 'complete', reasons: ['ok'] }, agents_total = 0 } = {}) {
  return {
    schema: 1, cycle: 1, stopped, questions: [], pending: null, events, calls: [], agents_total, unseen: [],
    mode: 'create', cycle_limit: 3, skills: [], skipped_audits: [], unverified: [], notes: [],
  }
}

const STATUS_BASE = { schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] }

// draft の status（DRAFT_STATUS_SCHEMA の完全な形）。telemetry が integrity と undeclared を読む。
export function draftStatusFixture({ integrity = [], undeclared = [] } = {}) {
  return {
    ...STATUS_BASE, work: '/work', phase: 'audit', runs: 1, waves: [['U-1']], wave: 1, done: ['U-1'], rework: [], docs: [{ key: 'requirements/a', fixed: false, digest: null }],
    entry_digest: null, open_tbd: [], new_tbd: [], settled_written: [], revised: [],
    checks: { findings: 0, blocking: 0, degraded: 0, fixed_findings: 0, preexisting: 0, not_checked: 0, lint: 0 },
    undeclared, stray: [], tree_digest: null, audited_digest: null, resolutions_digest: null, integrity,
  }
}

// settle の status（SETTLE_STATUS_SCHEMA の完全な形）。telemetry が integrity を読む。
export function settleStatusFixture({ integrity = [] } = {}) {
  return {
    ...STATUS_BASE, limit: 2, run: 'r', rounds: 1, gates: 0, bundles: 0, phase: 'done', resolutions_digest: null, decisions_digest: null, bundle: null, items: [], reflect: [], integrity,
  }
}

// retro の init を通さずに stateDir を作り、渡した status を契約の置き場に書く（telemetry・usage のテスト用）。
// loom・draft・settle は status の値（null なら書かない）、audits は AUDIT_STATUS の配列。
export function makeState(t, { loom = null, draft = null, settle = null, audits = [] } = {}) {
  const d = tmp(t)
  const state = path.join(d, 'state')
  mkdirSync(state, { recursive: true })
  if (loom) putContract(state, 'loom', 'status.json', loom)
  if (draft) putContract(state, 'draft', 'status.json', draft)
  if (settle) putContract(state, 'settle', 'status.json', settle)
  for (const st of audits) putContract(state, 'audit', `status-${st.phase}.json`, st)
  return { d, state }
}

export function setup(t, { units = [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }], auditStatuses = [], loomEvents = null, events = null, init = true } = {}) {
  const d = tmp(t)
  const state = path.join(d, 'state')
  mkdirSync(state, { recursive: true })
  for (const st of auditStatuses) {
    putContract(state, 'audit', `status-${st.phase}.json`, st)
  }
  if (loomEvents !== null) putContract(state, 'loom', 'status.json', loomStatusFixture({ events: loomEvents }))
  // 参照の無い黒板の retro の init は共通の親を repo から導くので、一時の repo を渡す（U4）。
  // 記録の置き場の根は本物のホームに書かないよう、テストの間だけ一時ディレクトリに向ける。
  useEnv(t, 'LOOM_RUNS_ROOT', path.join(d, 'runs'))
  const repo = path.join(d, 'repo')
  mkdirSync(repo, { recursive: true })
  const unitsFile = putJson(d, 'units.json', units)
  const argv = ['init', '--state', state, '--units', unitsFile, '--repo', repo]
  if (events !== null) {
    const eventsFile = putJson(d, 'events.json', events)
    argv.push('--events', eventsFile)
  }
  const r = init ? cli(...argv) : null
  return {
    d, state, repo, unitsFile, r,
    putAuditStatus: (st) => putContract(state, 'audit', `status-${st.phase}.json`, st),
    putLoomStatus: (evs) => putContract(state, 'loom', 'status.json', loomStatusFixture({ events: evs })),
    putProbeAnswer: (file, ans) => putContract(state, 'probe', file, ans),
    writeEvents: (name, list) => putJson(d, name, list),
  }
}

// 環境変数をテストの間だけ value にし、後で元に戻す（元が無ければ消す）。
export function useEnv(t, name, value) {
  const had = Object.hasOwn(process.env, name)
  const old = process.env[name]
  process.env[name] = value
  t.after(() => { if (had) process.env[name] = old; else delete process.env[name] })
}
