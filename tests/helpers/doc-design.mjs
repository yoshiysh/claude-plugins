// loom の prd・spec の手 1 の契約（triage・spec だけ flow・settle の complete）を、今の手の attempt の中に置く補助。
// next が手 1 を返した後、その手を確定する前に呼ぶ。各スキルの持ち主の台帳から書くので、loom の run の記録に子の complete の行が載る。
// 版（決定・裁定の digest）は settle・flow の CLI と同じ式で揃える。本物の CLI で流すのは doc-stage-cli.mjs。
import path from 'node:path'
import { canonicalJson, sha256 } from '../../plugins/loom/skills/settle/scripts/settle-core.mjs'
import { seedDraftInputs } from './draft-seed.mjs'

export const DOC_KEYS = Object.freeze({ prd: 'requirements/a', spec: 'specifications/a' })
const digest = (v) => sha256(canonicalJson(v))

// 段の契約のファイル（手 2 の対象。設計の「対象を段の data から決める」）。
export const designFilesOf = (state, stage) => [
  'triage/triage.json', 'triage/decisions.json', 'settle/resolutions.json', ...(stage === 'spec' ? ['flow/flow.json'] : []),
].map((f) => path.join(state, 'out', f))

// values は決定の value の並び（場合の行を持たせるとき）。省けば決定は 1 つ。complete は { <スキル>: false } でそのスキルを流している途中にする。
export function putDocDesign(state, stage, { values = ['v'], complete } = {}) {
  const decisions = values.map((value, i) => ({ id: `D-${i + 1}`, topic: `論点 ${i + 1}`, value, why: 'w', source: 'input', quote: 'q' }))
  seedDraftInputs(state, { docs: [{ key: DOC_KEYS[stage] }], decisions, decisionsDigest: digest(decisions), digest: digest([]), flow: stage === 'spec', complete })
}

// 手 h が prd・spec の手 1 なら契約を置いて true を返す（この手は --target-files を受けない）。それ以外の手では何もしない。
export function beforeDocDesign(state, h, opts) {
  if (h.action !== 'hand' || h.hand !== 1 || !Object.hasOwn(DOC_KEYS, h.stage)) return false
  putDocDesign(state, h.stage, opts)
  return true
}
