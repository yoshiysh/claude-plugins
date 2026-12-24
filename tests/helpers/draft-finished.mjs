// loom の prd・spec の段の手 3 の前に、draft が書き終えて監査の段にいる状態を draft の持ち主として置く補助（tests/loom-p5.test.mjs の draftFinished に倣う）。
// 段の合格の前に loom-cli が本物の draft の mark-audited を流すので、ここで置くのは前段の契約と DRAFT_STATUS だけ。mark-audited は迂回しない。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openLedger } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { loadDocs, treeDigest } from '../../plugins/loom/skills/draft/scripts/draft-core.mjs'
import { seedDraftInputs } from './draft-seed.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const DRAFT_CLI = pathToFileURL(path.join(ROOT, 'plugins/loom/skills/draft/scripts/draft-cli.mjs')).href
const DOC_KEYS = { prd: 'requirements/a', spec: 'specifications/a' }

// draft の木（work の docs/）の digest。draft-cli の readTree と同じ読み方（.md と .json の通常のファイル）。
export function digestOfWork(work) {
  const dir = path.join(work, 'docs')
  const files = {}
  for (const n of readdirSync(dir).sort()) if (statSync(path.join(dir, n)).isFile() && /\.(md|json)$/.test(n)) files[n] = readFileSync(path.join(dir, n), 'utf8')
  return treeDigest(loadDocs(files))
}

// stage の draft が書き終えて監査の段にいる（phase audit、書き終わりの digest が今の木）。work は docs/ を持つ draft の作業ディレクトリ。
export function draftFinished(state, stage, work) {
  seedDraftInputs(state, { docs: [{ key: DOC_KEYS[stage] }] })
  openLedger(DRAFT_CLI, state).writeContract('status.json', {
    schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
    work, phase: 'audit', runs: 1, waves: [], wave: 0, done: [], rework: [], docs: [], entry_digest: null, open_tbd: [], new_tbd: [], settled_written: [], revised: [],
    checks: { findings: 0, blocking: 0, degraded: 0, fixed_findings: 0, preexisting: 0, not_checked: 0, lint: 0 },
    undeclared: [], stray: [], tree_digest: digestOfWork(work), audited_digest: null, resolutions_digest: null, integrity: [],
  })
}

// 手 3 が draft の生成する段（prd・spec）なら、その段の draft を書き終えた状態にする。
export function beforeDraftGenerate(state, h, work) {
  if (h.action === 'hand' && h.hand === 3 && DOC_KEYS[h.stage]) draftFinished(state, h.stage, work)
}
