// ledger の inputTexts（triage が控えた入力を読み直し、照合元の文を返す）。triage と goal の契約を置くので tests/ に置く（INV-1）。設計 loom-p10-366 の §1「変更点」の ledger。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as api from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { seedTriageContracts } from './helpers/flow-triage-seed.mjs'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const isLedgerError = (pattern) => (e) => {
  assert.ok(e instanceof api.LedgerError, String(e))
  assert.match(e.message, pattern)
  return true
}
function setup(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'input-texts-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const base = path.join(d, 'base.md')
  writeFileSync(base, '固定の文書の文。\n')
  const state = path.join(d, 'state')
  seedTriageContracts(state, { request: '依頼の文。\n', sources: [{ kind: 'fixed', key: 'requirements/base', path: base, sha256: sha('固定の文書の文。\n') }] })
  return { state, base, request: `${state}.request.md` }
}

test('inputTexts: 依頼文と、渡した文書の本文を返す。GOAL が在れば、その決定の文と引用も入る', (t) => {
  const { state } = setup(t)
  assert.deepEqual([...api.inputTexts(state)].sort(), ['依頼の文。\n', '固定の文書の文。\n'].sort())
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify({
    schema: 1, text: '目標', version: 'gv1', criteria: [], constraints: [], unmet: [], sources: { request: '/r.md', decisions: null, spec: null },
    goal: [{ id: 'G1', text: '成果の言い換え', cites: [{ source: 'request', quote: '引用した文' }] }], decisions: [{ id: 'D1', text: '会話で決めた文', cites: [] }],
  }))
  const texts = api.inputTexts(state)
  assert.ok(texts.includes('引用した文') && texts.includes('会話で決めた文'), JSON.stringify(texts))
  assert.ok(!texts.includes('成果の言い換え'))
})

test('inputTexts: TRIAGE が無い・入力が書き換わった・入力が消えたときは LedgerError で、変わったファイルと triage の init を示す', (t) => {
  const { state, base, request } = setup(t)
  assert.throws(() => api.inputTexts(path.join(path.dirname(state), 'empty')), isLedgerError(/./))
  writeFileSync(base, '書き換えた文。\n')
  assert.throws(() => api.inputTexts(state), isLedgerError(/init/))
  assert.throws(() => api.inputTexts(state), (e) => e.message.includes(base))
  writeFileSync(base, '固定の文書の文。\n')
  assert.equal(api.inputTexts(state).length, 2, '元の中身に戻せば読める')
  rmSync(request)
  assert.throws(() => api.inputTexts(state), (e) => e instanceof api.LedgerError && e.message.includes(request))
})
