// tests/ の fixture が goal の status に置く「確定した時点の入力の指紋」（ledger の GOAL_STATUS の verified_inputs）と、playbook の run の依頼原文の分類。
// 指紋は実在するファイルから本物の goal と同じ snapshotFile で取る。偽の指紋だと loom の報告が引用元の変化を開示し、確かめたい性質と別の行が混ざる。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { GOAL_INPUT_KEYS, snapshotFile } from '../../plugins/loom/skills/ledger/scripts/api.mjs'

// files は { <GOAL_INPUT_KEYS の欄>: path } を含む object（setupEnv の返り値をそのまま渡せる）。欄に無い入力は null。
export const verifiedInputs = (files) => Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, typeof files[k] === 'string' ? { path: files[k], sha: snapshotFile(files[k]).sha } : null]))

// goal の status の確定の 2 欄（照合済み版と、確定した時点の指紋）。
export const verifiedGoal = (version, files) => ({ verified_goal_version: version, verified_inputs: verifiedInputs(files) })

// 依頼文の隣に parts.json を書き、init に足す引数を返す。parts は { role, quote } の並びで、既定は全体を outcome 1 つにした最小の分類。
export function partsArgs(request, parts = [{ role: 'outcome', quote: snapshotFile(request).text.trim() }]) {
  const file = path.join(path.dirname(request), 'parts.json')
  writeFileSync(file, JSON.stringify({ parts }))
  return ['--parts', file]
}

// goal の契約を fixture で置く run の out/goal/request.json。goal.json を置いた後に呼ぶ（既定の版はその版）。分類は partsArgs と同じ（id は並びの P1・P2…）。
export function putGoalRequest(state, request, { version, judged = [], parts } = {}) {
  const dir = path.join(state, 'out', 'goal')
  const { text, sha } = snapshotFile(request)
  const placed = (parts ?? [{ role: 'outcome', quote: text.trim() }]).map(({ role, quote }, i) => {
    const start = text.indexOf(quote)
    return { id: `P${i + 1}`, role, start, end: start + quote.length, quote }
  })
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'request.json'), JSON.stringify({
    schema: 1, goal_version: version ?? JSON.parse(readFileSync(path.join(dir, 'goal.json'), 'utf8')).version, text, sha,
    parts: placed, judged,
  }, null, 1))
}
