// probe の子の代わり: 束を出した時点から周と起動数を進めた complete の status（probeStatus）と束の答え（probeAnswer）を黒板に置き、record-hand --hand probe で取り込む。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { main } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'

const putProbe = (s, name, data) => {
  const dir = path.join(s.state, 'out', 'probe')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1))
}
export function probeStatus(s) {
  const prev = readContract(s.state, KIND.PROBE_STATUS)
  putProbe(s, 'status.json', {
    schema: 1, cycle: (prev ? prev.cycle : 0) + 1, stopped: { stop: 'complete', reasons: ['r'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: (prev ? prev.agents_total : 0) + 2, unseen: [],
  })
}
export function probeAnswer(s, p, { summary = '前提 P', verdict = 'held' } = {}) {
  const q = JSON.parse(readFileSync(p.probe.query_file, 'utf8'))
  probeStatus(s)
  putProbe(s, `answer-${p.probe.bundle_id}.json`, {
    schema: 1, bundle_id: p.probe.bundle_id, undecided: [], groups: null,
    judgments: [{
      intent_id: 'I1', key: q.intents[0].key, verdict, summary, quote: q.facts[0].claim, support: [], basis: q.intents[0].basis, added_findings: [],
      confirm: { verdict: 'agree', quote: '', reason: '確かめた' },
    }],
  })
}
export const recordProbe = (s, p, skip = []) => main(['record-hand', '--state', s.state, '--stage', p.stage, '--hand', 'probe', ...skip.flatMap((x) => ['--skip-means', x])])
export function confirmProbe(s, p, { skip = [], ...answer } = {}) {
  assert.equal(p.hand, 'probe', JSON.stringify(p))
  probeAnswer(s, p, answer)
  const rec = recordProbe(s, p, skip)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}
