// draft のテストが前段（triage・flow・settle）の契約を置くための補助。各スキルの持ち主として書くので、INV の走査の対象（.agents/skills/）の外に置く。
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openLedger } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { baseFlow } from '../../.agents/skills/flow/scripts/flow-fixture.mjs'
import { putRequestSource, withSources } from './triage-sources.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const cli = (name) => pathToFileURL(path.join(ROOT, `.agents/skills/${name}/scripts/${name}-cli.mjs`)).href
const base = { schema: 1, cycle: 1, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] }
const done = { stop: 'complete', reasons: ['ok'] }

// docs: [{ key, fixed?, file? }]。fixed の文書は file のバイト列の sha256 を TRIAGE_STATUS.fixed_sha に置く。
// fixedSha: TRIAGE_STATUS.fixed_sha を docs から作らずに置く（plan.docs と食い違う控えを作るとき）。
// decisionsDigest: flow・settle が読んだ決定の版。flow: false は flow の契約を置かない（要求文書の段）。
// units: [{ id, docs, depends_on }]（省略時は文書ごとに 1 単位、依存なし）。
export function seedDraftInputs(state, { docs = [{ key: 'requirements/a' }], units, decisions, resolutions = [], items = [], digest = null, flowDigest, decisionsDigest = 'x', flow = true, fixedSha, complete = {} } = {}) {
  mkdirSync(state, { recursive: true })
  const T = openLedger(cli('triage'), state)
  const us = units || docs.map((d, i) => ({ id: `U-${i + 1}`, docs: [d.key], depends_on: [] }))
  const plan = { targets: ['requirements'], docs: docs.map((d) => ({ key: d.key, concern: 'c', covers: [], ...(d.fixed ? { fixed: true } : {}) })), units: us, domain: [], required_categories: [], self_containment: { inline: ['本文'], reference: [] } }
  const shas = fixedSha || docs.filter((d) => d.fixed).map((d) => ({ key: d.key, sha256: createHash('sha256').update(readFileSync(d.file)).digest('hex') }))
  T.writeContract('triage.json', withSources({ schema: 1, plan, open: [], precedent: [], units: us, covers: [], plan_sha256: 'x' }, putRequestSource(state)))
  T.writeContract('decisions.json', { schema: 1, decisions: decisions || [{ id: 'D-1', topic: 't', value: 'v', why: 'w', source: 'input', quote: 'q' }] })
  T.writeContract('status.json', { ...base, stopped: complete.triage === false ? null : done, units: us, covers: [], plan_sha256: 'x', fixed_sha: shas, entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0 })
  if (flow) {
    const F = openLedger(cli('flow'), state)
    F.writeContract('flow.json', { ...baseFlow(), open: [] })
    F.writeContract('status.json', {
      ...base, stopped: complete.flow === false ? null : done, flow_digest: 'x', decisions_digest: decisionsDigest, resolutions_digest: flowDigest === undefined ? digest : flowDigest, rewritten: [], restored: false, notices: [],
      findings: 0, routes: [], lint: 0, check_rework: 0, phase: 'done', reflected: [],
    })
  }
  const S = openLedger(cli('settle'), state)
  if (digest !== null) S.writeContract('resolutions.json', { schema: 1, resolutions, resolutions_digest: digest })
  S.writeContract('status.json', {
    ...base, stopped: complete.settle === false ? null : done, limit: 2, run: 'r', rounds: 1, gates: 0, bundles: 0, phase: 'done', resolutions_digest: digest, decisions_digest: decisionsDigest, bundle: null,
    items: items.map((i) => ({ fails: 0, form: 'value', prev_kind: null, reason: '', cycle: 0, digest: null, ...i })), reflect: [], integrity: [],
  })
}
