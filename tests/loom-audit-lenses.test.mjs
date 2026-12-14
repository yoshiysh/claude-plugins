// loom の各段の観点（AUDIT_FRAMES）を束の形にしたものが audit の init に通り、担当に載ることを確かめる。
// loom が実際に書いた束のファイルが init に通ることは tests/loom-router.test.mjs の create の流れで確かめる。
// INV-1 により複数スキルを跨ぐテストはリポジトリ直下 tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUDIT_FRAMES } from '../.agents/skills/loom/scripts/loom-core.mjs'
import { putFile, setup } from '../.agents/skills/audit/scripts/test-harness.mjs'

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
