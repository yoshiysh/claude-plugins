// 黒板の導出（references/api.md「段・層・todo・指摘（P1）」の「導出」）: 今の run の todo と指摘の記録から、入りの番号・周の数・並べ直しの回数・
// 開いている指摘・周の後に書くこと・記録の整合を決める純関数。引数だけを読み、ファイルに触れない。記録は readFindings の { stage, file, data }。
import { LAYER_IDS, LAYER_STAGE } from './canon.mjs'

export const findingsFile = ({ run, entry, round, hand, check }) => `findings-${run}-${entry}-${round}-${hand}-${check}.json`
export const findingKey = (stage, file, id) => `${stage}/${file.replace(/\.json$/, '')}#${id}`

const idx = (todo, stage) => todo.items.findIndex((i) => i.stage === stage)
// 持ち主の段は items に在るときだけ（goal・playbook に無い段の層は持ち主を持たない）。
const owner = (todo, layer) => (Object.hasOwn(LAYER_STAGE, layer) && idx(todo, LAYER_STAGE[layer]) >= 0 ? LAYER_STAGE[layer] : null)
// I8: 前の run の記録は今の run の導出に効かない。
const current = (todo, records) => records.filter((r) => r.data.run === todo.run)
const itemsOf = (r) => r.data.findings.map((f) => ({
  key: findingKey(r.stage, r.file, f.id), stage: r.stage, run: r.data.run, entry: r.data.entry, round: r.data.round, hand: r.data.hand, check: r.data.check, method: r.data.method,
  id: f.id, layer: f.layer, severity: f.severity, claim: f.claim, path: f.path, quote: f.quote,
}))

// 段 stage を戻した並べ直し（from の持ち主の段が stage か、その上流）の、reorders の位置。
function resets(todo, stage) {
  const at = idx(todo, stage)
  if (at < 0) return []
  return todo.reorders.flatMap((r, k) => {
    const from = idx(todo, LAYER_STAGE[r.from])
    return from >= 0 && from <= at ? [k] : []
  })
}
// 周の時刻 (epoch, 段の位置, 周の番号) の辞書順が起きた順に等しい。entry が今の入りを越える周（B1）は epoch が定まらず null。
function timeOf(todo, stage, entry, round) {
  if (idx(todo, stage) < 0) return null
  const epoch = entry === 1 ? -1 : resets(todo, stage)[entry - 2]
  return epoch === undefined ? null : [epoch, idx(todo, stage), round]
}
const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

export function stageEntry(todo, stage) {
  return idx(todo, stage) < 0 ? null : 1 + resets(todo, stage).length
}

export function stageRounds(todo, records, stage) {
  const e = stageEntry(todo, stage)
  if (e === null) return 0
  return current(todo, records).filter((r) => r.stage === stage && r.data.entry === e).reduce((m, r) => Math.max(m, r.data.round), 0)
}

export const reorderCount = (todo, layer) => todo.reorders.filter((r) => r.from === layer).length

// I1・I2: 持ち主が stage の今の run の指摘のうち、その周より後に stage が周を回していないもの。
export function openFindings(todo, records, stage) {
  if (idx(todo, stage) < 0) return []
  const cur = current(todo, records)
  const own = cur.filter((r) => r.stage === stage).map((r) => timeOf(todo, r.stage, r.data.entry, r.data.round)).filter(Boolean)
  return cur
    .map((r, i) => ({ r, i, t: timeOf(todo, r.stage, r.data.entry, r.data.round) }))
    .filter(({ t }) => t && !own.some((u) => cmp(u, t) > 0))
    .sort((a, b) => cmp(a.t, b.t) || a.i - b.i)
    .flatMap(({ r }) => itemsOf(r).filter((f) => owner(todo, f.layer) === stage))
}

// 周の指摘 F から決まる周の後（I4・I5）。from・cause は記録と items の段の集合だけで決まり、state と reorders に依らない（boardProblems が後から照らす）。
function classify(todo, F, stage) {
  const layers = LAYER_IDS.filter((l) => F.some((f) => f.layer === l) && owner(todo, l) === null)
  if (layers.length) return { kind: 'unplaceable', layers }
  const at = idx(todo, stage)
  const up = F.filter((f) => owner(todo, f.layer) !== null && idx(todo, owner(todo, f.layer)) < at)
  if (!up.length) return { kind: 'none' }
  const from = LAYER_IDS.filter((l) => up.some((f) => f.layer === l)).reduce((a, b) => (idx(todo, LAYER_STAGE[b]) < idx(todo, LAYER_STAGE[a]) ? b : a))
  return { kind: 'reorder', from, cause: up.map((f) => f.key) }
}

export function afterRound(todo, records, stage) {
  const cur = current(todo, records)
  const owned = new Set(cur.flatMap((r) => r.data.findings.map((f) => owner(todo, f.layer))))
  const revive = todo.items.filter((i) => i.state === 'skipped' && owned.has(i.stage)).map((i) => i.stage)
  const n = stageRounds(todo, records, stage)
  const e = stageEntry(todo, stage)
  const F = n === 0 ? [] : cur.filter((r) => r.stage === stage && r.data.entry === e && r.data.round === n).flatMap(itemsOf)
  return { ...classify(todo, F, stage), revive }
}

// 記録の整合（B1〜B6）。全ての入力で値を持ち、問題の全てを { code, text, keys } で返す。
export function boardProblems(todo, records) {
  const p = []
  const add = (code, text, keys = []) => p.push({ code, text, keys })
  const cur = current(todo, records)
  for (const r of cur) {
    const e = stageEntry(todo, r.stage)
    if (e === null) add('B1', `記録 ${r.stage}/${r.file} の段が todo の items に無い`)
    else if (r.data.entry > e) add('B1', `記録 ${r.stage}/${r.file} の入り ${r.data.entry} が段の今の入り ${e} より大きい`)
  }

  const byRound = new Map()
  for (const r of cur) {
    const k = `${r.stage}#${r.data.entry}#${r.data.round}`
    if (!byRound.has(k)) byRound.set(k, { stage: r.stage, entry: r.data.entry, round: r.data.round, F: [] })
    byRound.get(k).F.push(...itemsOf(r))
  }
  const rounds = [...byRound.values()]
  const lastOf = new Map()
  for (const w of rounds) {
    const k = `${w.stage}#${w.entry}`
    lastOf.set(k, [...(lastOf.get(k) || []), w.round])
  }
  for (const [k, ns] of lastOf) {
    const sorted = ns.sort((a, b) => a - b)
    if (sorted.some((n, i) => n !== i + 1)) add('B2', `段と入り ${k} の周が 1 から抜けなく続いていない（${sorted.join('・')}）`)
  }

  const hasNull = (w) => w.F.some((f) => owner(todo, f.layer) === null)
  const stopped = (w) => !hasNull(w) && classify(todo, w.F, w.stage).kind === 'reorder'
  // B3 は epoch を使わないので、B1 に当たる周も照らす。
  for (const w of rounds) {
    if (stopped(w) && w.round !== Math.max(...lastOf.get(`${w.stage}#${w.entry}`))) add('B3', `止まった周 ${w.stage}#${w.entry}#${w.round} がその入りの最後の周でない`)
  }

  // 時刻の列（B4・B5）は epoch の定まる周だけ（B1 に当たる周は定義域の外で、比べる相手にしない）。
  const W = rounds.map((w) => ({ ...w, t: timeOf(todo, w.stage, w.entry, w.round) })).filter((w) => w.t).sort((a, b) => cmp(a.t, b.t))
  const last = W[W.length - 1]
  const S = W.filter(stopped)
  const X = W.filter(hasNull)
  const R = todo.reorders
  if (R.length !== S.length && R.length !== S.length - 1) add('B4', `並べ直しの数 ${R.length} が止まった周の数 ${S.length} とも、その 1 つ少ない数とも違う`)
  for (let k = 0; k < Math.min(R.length, S.length); k++) {
    const before = W.filter((w) => w.t[0] < k)
    if (before[before.length - 1] !== S[k]) add('B4', `止まった周 ${S[k].stage}#${S[k].entry}#${S[k].round} と並べ直し ${k + 1} の間にほかの周が在る`)
    const want = classify(todo, S[k].F, S[k].stage)
    const sameCause = new Set(want.cause).size === new Set(R[k].cause).size && R[k].cause.every((c) => want.cause.includes(c))
    if (want.from !== R[k].from || !sameCause) add('B4', `並べ直し ${k + 1}（from ${R[k].from}）が、止まった周から決まる並べ直し（from ${want.from}、cause ${want.cause.join('・')}）と違う`)
  }
  if (S.length && R.length === S.length - 1 && S[S.length - 1] !== last) add('B4', '並べ直しを待つ止まった周が run の最後の周でない')

  if (X.length >= 2) add('B5', `持ち主の無い指摘を含む周が ${X.length} つ在る`)
  if (X.length && X[0] !== last) add('B5', '持ち主の無い指摘を含む周が run の最後の周でない')
  if (X.length && R.length !== S.length) add('B5', '持ち主の無い指摘を含む周が在るのに、並べ直しの数が止まった周の数と違う')

  for (const i of todo.items) {
    if (i.state !== 'skipped') continue
    const keys = cur.flatMap(itemsOf).filter((f) => owner(todo, f.layer) === i.stage).map((f) => f.key)
    if (keys.length) add('B6', `外した段 ${i.stage} が持ち主の指摘が在る`, keys)
  }
  return p
}
