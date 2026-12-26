// node --test を make を通さず直接流しても（LOOM_RUNS_ROOT が無い）、loom の run の記録を本物のホームに書かない。
// ホームと一時ディレクトリを差し替えた子プロセスで、記録の核の openRun を実際に書かせて置き場を見る。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const RUNLOG = new URL('../plugins/loom/skills/ledger/scripts/runlog.mjs', import.meta.url).href

function world(t) {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'loom-runs-root-')))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const at = (...p) => path.join(base, ...p)
  for (const d of ['home', 'tmp', 'repo/.git']) mkdirSync(at(d), { recursive: true })
  // run を 1 つ開く CLI と、同じ process と子の CLI の両方から run を開くテスト。
  writeFileSync(at('open.mjs'), `import { openRun } from ${JSON.stringify(RUNLOG)}
export const open = () => openRun({ start: ${JSON.stringify(at('repo'))}, owner: 'loom', policy: 'stop' })
if (process.argv[2] === 'cli') open()
`)
  writeFileSync(at('direct.test.mjs'), `import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { open } from './open.mjs'
test('run を開く', () => { open(); execFileSync(process.execPath, [${JSON.stringify(at('open.mjs'))}, 'cli']) })
`)
  // 外側の node --test と make の設定を外す（NODE_TEST_CONTEXT を継ぐと、内側の node --test はファイルを流さない）。
  const env = { ...process.env, HOME: at('home'), TMPDIR: at('tmp') }
  delete env.LOOM_RUNS_ROOT
  delete env.NODE_TEST_CONTEXT
  const node = (args, extra = {}) => {
    const r = spawnSync(process.execPath, args, { cwd: base, env: { ...env, ...extra }, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
  }
  const runsIn = (root) => (existsSync(root) ? readdirSync(root).flatMap((d) => readdirSync(path.join(root, d))).length : 0)
  return { at, node, runsIn, home: at('home', '.claude', 'loom-runs'), temp: at('tmp', `loom-runs-node-test-${process.getuid?.() ?? 'user'}`) }
}

test('node --test を直接流すと、同じ process も子の CLI も一時ディレクトリの同じ根に書き、ホームに置き場を作らない', (t) => {
  const w = world(t)
  w.node(['--test', w.at('direct.test.mjs')])
  assert.equal(w.runsIn(w.temp), 2)
  assert.equal(existsSync(w.home), false)
})

test('node --test の下でも、LOOM_RUNS_ROOT があればそちらに書く', (t) => {
  const w = world(t)
  w.node(['--test', w.at('direct.test.mjs')], { LOOM_RUNS_ROOT: w.at('given') })
  assert.equal(w.runsIn(w.at('given')), 2)
  assert.equal(existsSync(w.temp), false)
  assert.equal(existsSync(w.home), false)
})

test('テストの外の CLI は、既定のホームの置き場に書く', (t) => {
  const w = world(t)
  w.node([w.at('open.mjs'), 'cli'])
  assert.equal(w.runsIn(w.home), 1)
  assert.equal(existsSync(w.temp), false)
})
