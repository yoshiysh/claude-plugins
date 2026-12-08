import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const verifier = fileURLToPath(new URL('.lake/build/bin/check-evidence', import.meta.url))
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
  test(name, () => {
    const input = JSON.stringify({ sources, items: [{ id: 'item-1', cites }] })
    const result = spawnSync(verifier, { input, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    const output = JSON.parse(result.stdout)
    if (reason === null) {
      assert.equal(result.status, 0)
      assert.deepEqual(output, { ok: true })
    } else {
      assert.equal(result.status, 1)
      assert.equal(output.ok, false)
      assert.equal(output.item, 'item-1')
      assert.ok(output.reason.includes(reason), output.reason)
    }
  })
}

test('malformed input does not produce an acceptance result', () => {
  const result = spawnSync(verifier, { input: '{"items":', encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, 2)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /Invalid evidence input/)
})
