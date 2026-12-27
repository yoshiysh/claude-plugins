// triage の先例に過去の裁定（SETTLE_RESOLUTIONS）を足した読み出しのテスト。裁定の契約は settle の持ち主として書くので、複数のスキルの契約を扱う tests/ に置く（INV-1）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { collectPrecedent } from '../.agents/skills/triage/scripts/precedent.mjs'
import { seedTriageContracts } from './helpers/flow-triage-seed.mjs'
import { answeredByRs, internalRs, questionRs, seedSettleContracts } from './helpers/settle-seed.mjs'

const tmp = (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'prec-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const rs = internalRs
const q = (id, answer) => questionRs(id, { open: 'O-T1' }, answer)

test('過去の裁定を kind: resolution の行として全部並べる（検証の合否は見ない）。利用者の回答に由来するものだけ source: input', (t) => {
  const past = path.join(tmp(t), 'past')
  seedSettleContracts(past, {
    resolutions: [
      q('RS-1', '本番'),
      answeredByRs('RS-2', { open: 'O-T2' }, '依頼の第 2 文'),
      rs('RS-3', { element: 'S1' }),
      rs('RS-4', { pair: ['D-1', 'D-2'] }, { ruling: 'method', value: '標準' }),
      q('RS-5'),
      { ...answeredByRs('RS-6', { open: 'O-T6' }, '30 日'), answer: '30 日。ただし管理職は 60 日' },
    ],
    items: [{ kind: 'resolution', id: 'RS-3', state: 'failed' }],
  })
  const { rows, skipped } = collectPrecedent([past])
  assert.deepEqual(skipped, [])
  assert.deepEqual(rows, [
    { from: past, id: 'RS-1', kind: 'resolution', topic: '保存先', value: '本番', source: 'input' },
    { from: past, id: 'RS-2', kind: 'resolution', topic: 'open:O-T2', value: '依頼の第 2 文', source: 'input' },
    { from: past, id: 'RS-3', kind: 'resolution', topic: 'element:S1', value: 'v' },
    { from: past, id: 'RS-4', kind: 'resolution', topic: 'pair:D-1+D-2', value: '標準' },
    { from: past, id: 'RS-5', kind: 'resolution', topic: '保存先', value: '' },
    // 自由記述の回答を当てはめた裁定は、回答の文でなく当てはめた値が先例になる（loom-p10-366 の設計 §3）。
    { from: past, id: 'RS-6', kind: 'resolution', topic: 'open:O-T6', value: '30 日', source: 'input' },
  ])
})

test('決定と裁定の両方がある stateDir は決定→裁定の順。裁定だけの stateDir も読む。どちらも無ければ skipped', async (t) => {
  const root = tmp(t)
  const both = path.join(root, 'b')
  const only = path.join(root, 'o')
  const none = path.join(root, 'n')
  mkdirSync(none)
  await seedTriageContracts(both)
  seedSettleContracts(both, { resolutions: [rs('RS-1', { open: 'O-T1' })] })
  seedSettleContracts(only, { resolutions: [rs('RS-7', { open: 'O-T1' })] })
  const { rows, skipped } = collectPrecedent([none, only, both])
  assert.deepEqual(rows.map((r) => [path.basename(r.from), r.kind, r.id]), [['b', 'decision', 'D-1'], ['b', 'resolution', 'RS-1'], ['o', 'resolution', 'RS-7']])
  assert.deepEqual(skipped, [none])
})

test('pair の topic は並び順に依らず昇順（settle の topicOf と同じ）', (t) => {
  const past = path.join(tmp(t), 'past')
  seedSettleContracts(past, { resolutions: [rs('RS-1', { pair: ['D-2', 'D-1'] }, { ruling: 'method', value: '標準' })] })
  assert.equal(collectPrecedent([past]).rows[0].topic, 'pair:D-1+D-2')
})
