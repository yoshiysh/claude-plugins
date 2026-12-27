// TRIAGE の契約を直接置く補助が使う、依頼文のファイルと `sources` の行（loom-p10-366 の設計 §1「互換」）。
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// 既定の依頼文。補助が置く決定・裁定の引用（q）と flow の fixture の引用（依頼の第 1 文）を逐語で含む。
export const REQUEST_TEXT = '依頼の第 1 文。\nq を決める。\n'

// 依頼文を stateDir の隣（中には置けない）に書き、sources の行を返す。
export function putRequestSource(state, text = REQUEST_TEXT) {
  const file = `${state}.request.md`
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  return [{ kind: 'request', path: file, sha256: createHash('sha256').update(text).digest('hex') }]
}
export const withSources = (triage, sources) => ({ ...triage, sources })
