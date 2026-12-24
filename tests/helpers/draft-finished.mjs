// loom の prd・spec の段の手 3 の前に、draft が書き終えて監査の段にいる状態を作る補助。前段の契約を置いて本物の draft の init を流し、
// writer の波は流さずに、DRAFT_STATUS を draft の持ち主として書き終わり（phase audit と今の木の digest）へ進める。
// 段の合格の前に loom-cli が流す draft の mark-audited は迂回しない。
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KIND, openLedger, readContract } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as draft } from '../../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { seedDraftInputs } from './draft-seed.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DRAFT_CLI = pathToFileURL(path.join(ROOT, 'plugins/loom/skills/draft/scripts/draft-cli.mjs')).href
const DOC_KEYS = { prd: 'requirements/a', spec: 'specifications/a' }
const ok = (r) => {
  assert.equal(r.code, 0, JSON.stringify(r.output))
  return r.output
}

// stage の draft が repo の docs/<kind>/a.md を書き終えて監査の段にいる。repo は stateDir の外。
export function draftFinished(state, stage, repo) {
  seedDraftInputs(state, { docs: [{ key: DOC_KEYS[stage] }] })
  const request = path.join(repo, 'draft-request.md')
  writeFileSync(request, '依頼\n')
  ok(draft(['init', '--state', state, '--repo', repo, '--request', request, '--stage', stage]))
  const { tree_digest } = ok(draft(['tree-digest', '--state', state]))
  openLedger(DRAFT_CLI, state).writeContract('status.json', { ...readContract(state, KIND.DRAFT_STATUS), phase: 'audit', runs: 1, tree_digest })
}

// 手 3 が draft の生成する段（prd・spec）なら、その段の draft を書き終えた状態にする。
export function beforeDraftGenerate(state, h, repo) {
  if (h.action === 'hand' && h.hand === 3 && DOC_KEYS[h.stage]) draftFinished(state, h.stage, repo)
}
