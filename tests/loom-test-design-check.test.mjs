// test の check-design（機械検査 test_design）と design の check-spec（design_spec）の出力を、loom の record-hand の --findings-file へそのまま渡せること。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { run, setup, completeHand } from './helpers/loom-run.mjs'
import { main as testCli } from '../plugins/loom/skills/test/scripts/test-cli.mjs'
import { specIdsOf } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { designSpecFindings } from '../plugins/loom/skills/design/scripts/design-core.mjs'

const record = (s, h, file) => run([
  'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
  '--hand', String(h.hand), '--subkind', h.subkind, '--check', h.check, '--method', h.method, '--findings-file', file,
])

test('check-design の指摘の配列を test の手 2（test_design）に渡すと、そのまま記録されて次の周の手 1 の open_findings になる', (t) => {
  const s = setup(t)
  const spec = path.join(s.dir, 'spec-items.md')
  writeFileSync(spec, '# 仕様\n#### SP-ADD-001 加算\n\nPR-ADD-001 を実現する。\n- SP-ADD-002 [組み合わせ] 引数は整数\n')
  const td = path.join(s.dir, 'td.json')
  writeFileSync(td, JSON.stringify({
    schema: 'loom.test_design/1',
    partitions: [{ spec_id: 'SP-ADD-002', name: 'arg', values: ['int', 'float'] }],
    cases: [{ id: 'TC-1', spec_ids: ['SP-ADD-002'], covers: ['arg=int'], condition: '整数', expect: '和' }],
  }))
  const out = path.join(s.dir, 'test_design.json')
  const c = testCli(['check-design', '--spec', spec, '--design', td, '--out', out])
  assert.equal(c.code, 0, JSON.stringify(c.output))
  assert.deepEqual(c.output.spec_ids, ['SP-ADD-001', 'SP-ADD-002'])
  const claims = JSON.parse(readFileSync(out, 'utf8')).map((f) => f.claim)
  assert.deepEqual(claims, ['分け方の値 arg=float をどのケースも覆わない', '仕様の ID SP-ADD-001 にケースが無い'])

  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.stage, 'test')
  completeHand(s, h1)
  const h2 = run(['next', '--state', s.state]).output
  assert.equal(h2.check, 'test_design')
  const rec = record(s, h2, out)
  assert.equal(rec.code, 0, JSON.stringify(rec.output))
  const r2 = run(['next', '--state', s.state]).output
  assert.equal(r2.round, 2)
  assert.equal(r2.hand, 1)
  assert.deepEqual(r2.open_findings.map((f) => f.claim), claims)
})

test('check-spec の形（path null の指摘を含む）も loom の指摘の契約を通る', (t) => {
  const s = setup(t)
  const spec = path.join(s.dir, 'spec-items.md')
  writeFileSync(spec, '#### SP-ADD-001 加算\n')
  const f = designSpecFindings({ units: [{ id: 'U1', covers: ['SP-OLD-9'] }] }, specIdsOf([spec]))
  assert.ok(f.some((x) => x.path === null))
  const out = path.join(s.dir, 'design_spec.json')
  writeFileSync(out, JSON.stringify(f))
  // design_spec は impl の段の検査だが、指摘の契約（FINDINGS_SCHEMA）は段に依らないので、test の手 2 の記録で形を確かめる。
  const h1 = run(['next', '--state', s.state]).output
  completeHand(s, h1)
  const h2 = run(['next', '--state', s.state]).output
  const rec = record(s, h2, out)
  assert.equal(rec.code, 0, JSON.stringify(rec.output))
})
