// settle のテストが前段（triage・flow）と probe の契約を置くための補助。各スキルの持ち主として書くので、INV の走査の対象（.agents/skills/）の外に置く。
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openLedger } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { baseFlow } from '../../.agents/skills/flow/scripts/flow-fixture.mjs'
import { seedTriageContracts } from './flow-triage-seed.mjs'
import { resolutionProblems } from '../../.agents/skills/settle/scripts/settle-core.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const FLOW_CLI = pathToFileURL(path.join(ROOT, '.agents/skills/flow/scripts/flow-cli.mjs')).href
const PROBE_CLI = pathToFileURL(path.join(ROOT, 'plugins/loom/skills/probe/scripts/probe-cli.mjs')).href
const base = { schema: 1, cycle: 1, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] }

// triage（open 付き）と flow を complete で置く。flow の open は flowOpen で足し、flowEdit(flow) で要素を書き換える。
// docs を要求文書だけにすると PRD の段（flow を通らない）になる。request は依頼文の中身。
export function seedSettleInputs(state, { open = [], flowOpen = [], decisions, docs, request, flowEdit = () => {} } = {}) {
  seedTriageContracts(state, { open, docs, request, decisions: decisions || [{ id: 'D-1', topic: 't', value: 'v', why: 'w', source: 'default' }] })
  const F = openLedger(FLOW_CLI, state)
  const flow = { ...baseFlow(), open: flowOpen }
  flowEdit(flow)
  F.writeContract('flow.json', flow)
  F.writeContract('status.json', {
    ...base, stopped: { stop: 'complete', reasons: ['ok'] }, flow_digest: 'x', decisions_digest: 'x', resolutions_digest: null, rewritten: [], restored: false, notices: [],
    findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'done', reflected: [],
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

// settle の契約（SETTLE_RESOLUTIONS・SETTLE_STATUS。持ち主は settle）を、検証後の姿で置く。flow が読む側のテストが使う。
// items は SETTLE_STATUS.items の行（kind・id・state。他の欄は既定で埋める）。digest は裁定の台帳の digest。
const SETTLE_CLI = pathToFileURL(path.join(ROOT, '.agents/skills/settle/scripts/settle-cli.mjs')).href
export function seedSettleContracts(state, { resolutions = [], items = [], digest = 'rd-1' } = {}) {
  // 置く裁定は settle が受ける形（resolutionProblems）であること。answer は `answer`（S9）が足す欄なので、照らすときだけ外す。
  for (const r of resolutions) {
    const { answer, ...asRuled } = r
    const problems = resolutionProblems(asRuled)
    if (problems.length) throw new Error(`settle が受けない形の裁定を置こうとした: ${problems.join(' / ')}`)
  }
  mkdirSync(state, { recursive: true })
  const S = openLedger(SETTLE_CLI, state)
  S.writeContract('resolutions.json', { schema: 1, resolutions, resolutions_digest: digest })
  S.writeContract('status.json', {
    ...base, stopped: null, limit: 2, run: 'r', rounds: 1, gates: 0, bundles: 0, phase: 'done', resolutions_digest: digest, decisions_digest: 'x', bundle: null,
    items: items.map((i) => ({ fails: 0, form: 'value', prev_kind: null, reason: '', cycle: 0, digest: null, ...i })), reflect: [], integrity: [],
  })
}

// 裁定の組み立て（settle が受ける形。seedSettleContracts が resolutionProblems で照らす）。
export const internalRs = (id, about, o = {}) => ({ id, about, ruling: 'internal', value: 'v', why: 'w', cycle: 0, ...o })
export const questionRs = (id, about, answer) => ({
  id, about, ruling: 'question', cycle: 0, question: { header: '保存先', text: 't', searched: '' },
  options: [{ label: 'c', description: '', flow_effect: '', decision_text: '', flow_refs: [] }], ...(answer === undefined ? {} : { answer }),
})
export const answeredByRs = (id, about, value) => ({ id, about, ruling: 'answered_by', value, evidence: [{ file: 'request.md', line: 1, quote: 'q' }], cycle: 0 })
