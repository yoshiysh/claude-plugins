// settle のテストが前段（triage・flow）と probe の契約を置くための補助。各スキルの持ち主として書くので、INV の走査の対象（.agents/skills/）の外に置く。
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openLedger } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { baseFlow } from '../../.agents/skills/flow/scripts/flow-fixture.mjs'
import { seedTriageContracts } from './flow-triage-seed.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const FLOW_CLI = pathToFileURL(path.join(ROOT, '.agents/skills/flow/scripts/flow-cli.mjs')).href
const PROBE_CLI = pathToFileURL(path.join(ROOT, 'plugins/loom/skills/probe/scripts/probe-cli.mjs')).href
const base = { schema: 1, cycle: 1, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] }

// triage（open 付き）と flow を complete で置く。flow の open は flowOpen で足す。
export function seedSettleInputs(state, { open = [], flowOpen = [], decisions } = {}) {
  seedTriageContracts(state, { open, decisions: decisions || [{ id: 'D-1', topic: 't', value: 'v', why: 'w', source: 'default' }] })
  const F = openLedger(FLOW_CLI, state)
  const flow = { ...baseFlow(), open: flowOpen }
  F.writeContract('flow.json', flow)
  F.writeContract('status.json', {
    ...base, stopped: { stop: 'complete', reasons: ['ok'] }, flow_digest: 'x', decisions_digest: 'x', resolutions_digest: null, rewritten: [], restored: false, notices: [],
    findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'done',
  })
  return flow
}

// probe の答え（持ち主は probe）。verdicts は intent_id → verdict（'pass' 以外は不合格）。無い intent は undecided に回す。
export function seedProbeAnswer(state, bundleId, verdicts, { undecided = [], keys = {} } = {}) {
  const P = openLedger(PROBE_CLI, state)
  P.writeContract(`answer-${bundleId}.json`, {
    schema: 1, bundle_id: bundleId,
    judgments: Object.entries(verdicts).map(([id, verdict]) => ({ intent_id: id, key: keys[id] ?? 'k', verdict, summary: '', quote: '', support: [], basis: [], obligation: null, layer: null, prevention: null, added_findings: [], confirm: null })),
    undecided: undecided.map((id) => ({ intent_id: id, key: 'k', reason: 'x' })), groups: null,
  })
}
