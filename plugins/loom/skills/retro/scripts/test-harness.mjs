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

export function auditStatusFixture({ phase = 'impl', cycle = 1, confirmed = [], events = [] } = {}) {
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
    findings: { verdict_counts: [], layer_counts: [], confirmed, unverifiable: [] },
    references: [],
    groups: [],
    intents: [],
    undecided: [],
    phases: [],
    saturation: [],
    calibration: null,
    metrics: { reads_new: 0, reads_carried: 0, role_agents: [] },
  }
}

// loom の status（司令塔の判断の出来事を載せる。LOOM_STATUS_SCHEMA の最小の形）。
export function loomStatusFixture({ events = [] } = {}) {
  return {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events, calls: [], agents_total: 0, unseen: [],
    mode: 'create', cycle_limit: 3, skills: [], skipped_audits: [], unverified: [], notes: [],
  }
}

export function setup(t, { units = [{ id: 'U1', paths: ['src/app.mjs'], tests: ['src/app.test.mjs'] }], auditStatuses = [], loomEvents = null, events = null, init = true } = {}) {
  const d = tmp(t)
  const state = path.join(d, 'state')
  mkdirSync(state, { recursive: true })
  for (const st of auditStatuses) {
    putContract(state, 'audit', `status-${st.phase}.json`, st)
  }
  if (loomEvents !== null) putContract(state, 'loom', 'status.json', loomStatusFixture({ events: loomEvents }))
  const unitsFile = putJson(d, 'units.json', units)
  const argv = ['init', '--state', state, '--units', unitsFile]
  if (events !== null) {
    const eventsFile = putJson(d, 'events.json', events)
    argv.push('--events', eventsFile)
  }
  const r = init ? cli(...argv) : null
  return {
    d, state, unitsFile, r,
    putAuditStatus: (st) => putContract(state, 'audit', `status-${st.phase}.json`, st),
    putLoomStatus: (evs) => putContract(state, 'loom', 'status.json', loomStatusFixture({ events: evs })),
    putProbeAnswer: (file, ans) => putContract(state, 'probe', file, ans),
    writeEvents: (name, list) => putJson(d, name, list),
  }
}
