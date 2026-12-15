// 黒板の導出（references/api.md「段・層・todo・指摘（P1）」の「導出」）: 今の run の todo と指摘の記録から、入りの番号・周の数・開いている指摘・
// 並べ直しの回数・並べ直しの原因・鍵の整合を決める純関数。引数だけを読み、ファイルに触れない。記録は readFindings の { stage, file, data }。
import { LAYER_IDS, LAYER_STAGE, STAGE_LAYERS } from './canon.mjs'

export const findingsFile = ({ run, entry, round, hand, check }) => `findings-${run}-${entry}-${round}-${hand}-${check}.json`
export const findingKey = (stage, file, id) => `${stage}/${file.replace(/\.json$/, '')}#${id}`

const idx = (todo, stage) => todo.items.findIndex((i) => i.stage === stage)
// 段 stage を戻す並べ直し（欠陥の層の段とその下流を戻す）を、起きた順に。
function resets(todo, stage) {
  const at = idx(todo, stage)
  if (at < 0) return []
  return todo.reorders.filter((r) => {
    const from = idx(todo, LAYER_STAGE[r.from])
    return from >= 0 && from <= at
  })
}
// 前の run の記録は読まない（利用者が受け入れて続けた残りを新しい run で開き直さない）。
const current = (todo, records) => records.filter((r) => r.data.run === todo.run)
const itemsOf = (r) => r.data.findings.map((f) => ({
  key: findingKey(r.stage, r.file, f.id), stage: r.stage, run: r.data.run, entry: r.data.entry, round: r.data.round, hand: r.data.hand, check: r.data.check, method: r.data.method,
  id: f.id, layer: f.layer, severity: f.severity, claim: f.claim, path: f.path, quote: f.quote,
}))
const keyMap = (recs) => new Map(recs.flatMap(itemsOf).map((f) => [f.key, f]))

export function stageEntry(todo, stage) {
  return idx(todo, stage) < 0 ? null : 1 + resets(todo, stage).length
}

export function stageRounds(todo, records, stage) {
  const e = stageEntry(todo, stage)
  if (e === null) return 0
  return current(todo, records).filter((r) => r.stage === stage && r.data.entry === e).reduce((m, r) => Math.max(m, r.data.round), 0)
}

// 今の入りの最後の周の全ての記録（手 2・手 4、機械・LLM）の全ての指摘。記録の並びと添字の順。
function lastRound(todo, records, stage) {
  const n = stageRounds(todo, records, stage)
  if (n === 0) return []
  const e = stageEntry(todo, stage)
  return current(todo, records).filter((r) => r.stage === stage && r.data.entry === e && r.data.round === n).flatMap(itemsOf)
}

export function openFindings(todo, records, stage) {
  const e = stageEntry(todo, stage)
  if (e === null) return []
  if (stageRounds(todo, records, stage) >= 1) return lastRound(todo, records, stage)
  // 周を回した最後の入り j より後の並べ直しの原因は、どれもまだ設計に渡っていないので全て開く。R_i（resets の i 番目）が入り i+1 を作った。
  const cur = current(todo, records)
  const j = cur.filter((r) => r.stage === stage && r.data.entry < e).reduce((m, r) => Math.max(m, r.data.entry), 0)
  const byKey = keyMap(cur)
  const layers = STAGE_LAYERS[stage]
  const out = new Map()
  for (const r of resets(todo, stage).slice(Math.max(j, 1) - 1)) {
    for (const k of r.cause) {
      const f = byKey.get(k)
      if (f && layers.includes(f.layer) && !out.has(k)) out.set(k, f)
    }
  }
  return [...out.values()]
}

export const reorderCount = (todo, layer) => todo.reorders.filter((r) => r.from === layer).length

// 段の今の入りの最後の周が並べ直しになるか。並べ直しは回し直しの戻り先を上の段へ延ばしたもので、その周の指摘を 1 つも落とさずに渡す（cause は全ての指摘）。
export function reorderFor(todo, records, stage) {
  const F = lastRound(todo, records, stage)
  if (!F.length) return { kind: 'none' }
  const stageOf = (layer) => (Object.hasOwn(LAYER_STAGE, layer) ? idx(todo, LAYER_STAGE[layer]) : -1)
  const layers = LAYER_IDS.filter((l) => F.some((f) => f.layer === l))
  const nowhere = layers.filter((l) => stageOf(l) < 0)
  if (nowhere.length) return { kind: 'unplaceable', layers: nowhere }
  const at = idx(todo, stage)
  const upstream = layers.filter((l) => stageOf(l) < at)
  if (!upstream.length) return { kind: 'none' }
  const from = upstream.reduce((a, b) => (stageOf(b) < stageOf(a) ? b : a))
  return { kind: 'reorder', from, cause: F.map((f) => f.key) }
}

// 導出の鍵（入り・周・原因）と並べ直しの記録が定義どおりに書かれているか。問題の文の配列（全て）を返す。
export function boardProblems(todo, records) {
  const p = []
  const cur = current(todo, records)
  const byKey = keyMap(cur)
  for (const r of cur) {
    const e = stageEntry(todo, r.stage)
    if (e === null) p.push(`記録 ${r.stage}/${r.file} の段が todo の items に無い`)
    else if (r.data.entry > e) p.push(`記録 ${r.stage}/${r.file} の入り ${r.data.entry} が段の今の入り ${e} より大きい`)
  }
  const rounds = new Map()
  for (const r of cur) {
    const k = `${r.stage}#${r.data.entry}`
    rounds.set(k, (rounds.get(k) || new Set()).add(r.data.round))
  }
  for (const [k, set] of rounds) {
    const max = Math.max(...set)
    if (set.size !== max) p.push(`段と入り ${k} の周が 1 から抜けなく続いていない（${[...set].sort((a, b) => a - b).join('・')}）`)
  }
  todo.reorders.forEach((r, i) => {
    const missing = r.cause.filter((k) => !byKey.has(k))
    for (const k of missing) p.push(`並べ直し ${i + 1} の原因 ${k} が今の run の記録の指摘に解けない`)
    if (missing.length) return
    const stages = [...new Set(r.cause.map((k) => byKey.get(k).stage))]
    if (stages.length !== 1) { p.push(`並べ直し ${i + 1} の原因が 1 つの段の記録にまとまらない（${stages.join('・')}）`); return }
    const want = reorderFor({ ...todo, reorders: todo.reorders.slice(0, i) }, records, stages[0])
    const same = want.kind === 'reorder' && want.from === r.from && want.cause.length === r.cause.length && want.cause.every((k) => r.cause.includes(k))
    if (!same) p.push(`並べ直し ${i + 1}（from ${r.from}）が、段 ${stages[0]} の止まった周から決まる並べ直し（${JSON.stringify(want)}）と違う`)
  })
  return p
}
