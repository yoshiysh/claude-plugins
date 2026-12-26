// 実物の検証器（Evidence.lean）が、引用を受ける・拒む理由。formal-method-core の check-evidence を通して、用意済みの image で流す。
// LOOM_REQUIRE_CONTAINER=1 のときだけ流し、image が無ければ失敗する。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const core = process.env.FORMAL_METHOD_CORE_BIN || fileURLToPath(new URL('../crates/formal-method-core/target/release/formal-method-core', import.meta.url))
const skip = process.env.LOOM_REQUIRE_CONTAINER === '1' ? false : 'LOOM_REQUIRE_CONTAINER=1 のときだけ流す'
const sources = [{ id: 'record', version: 'current', text: '前文\n最初の行\n次の行\n後文' }]
const valid = { source: 'record', version: 'current', quote: '最初の行\n次の行' }

for (const [name, cites, reason] of [
  ['multiline quotation', [valid], null],
  ['no citations', [], 'no citations'],
  ['unknown source', [{ ...valid, source: 'missing' }], 'unknown source'],
  ['different version', [{ ...valid, version: 'older' }], 'version mismatch'],
  ['empty quotation', [{ ...valid, quote: '' }], 'empty quotation'],
  ['absent quotation', [{ ...valid, quote: '本文にない' }], 'absent from source'],
  ['one invalid citation among valid citations', [valid, { ...valid, quote: '別の文' }], 'absent from source'],
]) {
  test(`real: ${name}`, { skip }, () => {
    const input = JSON.stringify({ sources, items: [{ id: 'item-1', cites }] })
    const result = spawnSync(core, ['check-evidence'], { input, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    const { answer, failure } = JSON.parse(result.stdout)
    assert.equal(failure, null, JSON.stringify(failure))
    assert.equal(answer.stderr, '')
    const output = JSON.parse(answer.stdout)
    if (reason === null) {
      assert.equal(answer.exit_code, 0)
      assert.deepEqual(output, { ok: true })
    } else {
      assert.equal(answer.exit_code, 1)
      assert.equal(output.ok, false)
      assert.equal(output.item, 'item-1')
      assert.ok(output.reason.includes(reason), output.reason)
    }
  })
}
