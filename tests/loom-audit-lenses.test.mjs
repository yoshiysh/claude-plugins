// loom が audit の段に渡す観点の束（loom-cli.mjs の `{ lenses: [frame.lens] }`）が、audit の init の --lenses に通ることを確かめる（#361 S8）。
// INV-1 により複数スキルを跨ぐテストはリポジトリ直下 tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { AUDIT_FRAMES } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { putFile, setup } from '../.agents/skills/audit/scripts/test-harness.mjs'

const LOOM_CLI = fileURLToPath(new URL('../.agents/skills/loom/scripts/loom-cli.mjs', import.meta.url))

test('loom-cli は audit の観点の束を { lenses: [frame.lens] } の形で書く（下の init の検査が同じ形を照らす前提）', () => {
  const src = readFileSync(LOOM_CLI, 'utf8')
  assert.match(src, /JSON\.stringify\(\{ lenses: \[frame\.lens\] \}/, 'loom-cli が書く束の形が変わった。このテストの形も合わせる')
})

for (const [phase, frame] of Object.entries(AUDIT_FRAMES)) {
  test(`loom の audit の段（${phase}）が書く観点の束が audit の init に通り、観点が担当に載る`, async (t) => {
    const pre = setup(t, { init: false })
    const f = putFile(pre.d, `lenses-${phase}.json`, JSON.stringify({ lenses: [frame.lens] }, null, 1))
    const s = setup(t, { phase, args: ['--lenses', f] })
    assert.equal(s.r.code, 0, JSON.stringify(s.r))
    const tasks = []
    await s.drive({ file: ({ task }) => { tasks.push(task); return null } }, { maxSteps: 3, onProbe: () => null })
    assert.ok(tasks.length >= 1, 'ファイルの段に届いていない')
    assert.ok(tasks[0].lenses.some((l) => l.id === frame.lens.id), `観点 ${frame.lens.id} が担当に無い`)
    assert.equal('rules' in tasks[0], false, 'loom の束は rules を持たない')
  })
}
