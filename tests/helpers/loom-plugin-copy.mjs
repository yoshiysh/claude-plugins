// plugin の写しの中のファイルを書き換えて、その写しの loom-cli を読む。段の data と観点の正本は凍結か配布物なので、手元を変えずに中身の違いを作るために使う。
import assert from 'node:assert/strict'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const PLUGIN = path.resolve(import.meta.dirname, '../../plugins/loom')
// edit は rel の本文を受けて新しい本文を返す。
export async function loomCopyWith(dir, rel, edit) {
  cpSync(PLUGIN, dir, { recursive: true, filter: (f) => !/\/(crates|node_modules|target)$/.test(f) })
  const file = path.join(dir, rel)
  const text = readFileSync(file, 'utf8')
  const changed = edit(text)
  assert.notEqual(changed, text, `${rel} が変わっていない`)
  writeFileSync(file, changed)
  return (await import(path.join(dir, 'skills/loom/scripts/loom-cli.mjs'))).main
}
