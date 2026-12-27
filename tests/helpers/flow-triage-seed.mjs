// flow のテストが前段（triage）の契約を置くための補助。triage の持ち主として書くので、INV の走査の対象（.agents/skills/）の外に置く。
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openLedger } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { putRequestSource, withSources } from './triage-sources.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const TRIAGE_CLI = path.join(ROOT, '.agents/skills/triage/scripts/triage-cli.mjs')
// request は依頼文の中身、sources はそれに足す固定・既存の文書の行（{ kind, key, path, sha256 }）。
// 前段の契約を置く: flow の CLI の持ち主は flow だけなので、TRIAGE 系は triage の持ち主（triage-cli の openLedger）から書く。
export function seedTriageContracts(state, { docs = ['specifications/a'], decisions, open = [], complete = true, request, sources = [] } = {}) {
  mkdirSync(state, { recursive: true })
  const T = openLedger(pathToFileURL(TRIAGE_CLI).href, state)
  const units = [{ id: 'U-1', docs, depends_on: [] }]
  const plan = { targets: ['specifications'], docs: docs.map((key) => ({ key, concern: 'c', covers: [], fixed: false })), units, domain: [], required_categories: [], self_containment: { inline: ['本文'], reference: [] } }
  const decs = decisions || [{ id: 'D-1', topic: 't', value: 'v', why: 'w', source: 'input', quote: 'q' }]
  const status = { schema: 1, cycle: 1, stopped: complete ? { stop: 'complete', reasons: ['ok'] } : null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [], units, covers: [], plan_sha256: 'x', fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0 }
  T.writeContract('triage.json', withSources({ schema: 1, plan, open, precedent: [], units, covers: [], plan_sha256: 'x' }, [...putRequestSource(state, request), ...sources]))
  T.writeContract('decisions.json', { schema: 1, decisions: decs })
  T.writeContract('status.json', status)
}
