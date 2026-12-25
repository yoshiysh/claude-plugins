// audit の write-findings が LLM の検査の記録に書く goal の行（loom の references/design.md「完了の照合」）。LLM の記録を手で書く fixture の全てがこれを使う。
import { readFileSync } from 'node:fs'
import path from 'node:path'

export const goalRow = (id, over = {}) => ({ id, verdict: 'supported', confirm: 'agree', reason: `${id} は対象で満たされる`, findings: [], ...over })
// 記録に足す { goal }。本物の audit と同じく、next の手の stage_hand に印 goal_rows があるときだけ書く。
// rows は項目の id ごとの欄の差し替え（null はその行を書かない）で、既定は全ての項目が supported・agree。
export function goalRows(state, h, { rows = {}, version } = {}) {
  if (h.method !== 'llm' || h.audit?.stage_hand?.goal_rows !== true) return {}
  const goal = JSON.parse(readFileSync(path.join(state, 'out', 'goal', 'goal.json'), 'utf8'))
  const ids = [...goal.goal, ...goal.criteria].map((x) => x.id).filter((id) => rows[id] !== null)
  return { goal: { version: version ?? goal.version, items: ids.map((id) => goalRow(id, rows[id])) } }
}
