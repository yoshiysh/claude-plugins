// 再発を止める提案の層の順と形の照合（retro の references/design.md「再発を止める提案（#332）」）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { PREVENT_LEVELS, preventionProblems } from './api.mjs'

const ok = (extra = {}) => ({ level: 'structure', proposal: 'X の所有者を 1 つにする', evidence_event: 'E1', why_not_higher: null, deep_dig: false, cheap_signal: null, ...extra })

test('PREVENT_LEVELS は構造 > 型 > lint > テスト > 文書の順の凍結した配列', () => {
  assert.deepEqual([...PREVENT_LEVELS], ['structure', 'type', 'lint', 'test', 'doc'])
  assert.ok(Object.isFrozen(PREVENT_LEVELS))
})

test('why_not_higher・cheap_signal は文字列か null（型の誤りは probe の照合で拒む）', () => {
  assert.ok(preventionProblems(ok({ level: 'type', why_not_higher: 0 })).some((m) => m.includes('why_not_higher')))
  assert.ok(preventionProblems(ok({ cheap_signal: false })).some((m) => m.includes('cheap_signal')))
  assert.deepEqual(preventionProblems(ok({ why_not_higher: '理由', cheap_signal: 'x' })), [])
})

test('正しい提案は問題が無い（structure は why_not_higher が null でよい）', () => {
  assert.deepEqual(preventionProblems(ok()), [])
})

test('structure より下の層は why_not_higher（上で止められない理由）を要る', () => {
  for (const level of PREVENT_LEVELS.slice(1)) {
    assert.ok(preventionProblems(ok({ level })).some((p) => p.includes('why_not_higher')), level)
    assert.deepEqual(preventionProblems(ok({ level, why_not_higher: '型では書けない状態だから' })), [], level)
  }
  assert.ok(preventionProblems(ok({ level: 'lint', why_not_higher: '  ' })).length > 0, '空白だけは理由にならない')
})

test('level が閉集合の外・proposal と evidence_event が空・形が object でないものを拒む', () => {
  assert.ok(preventionProblems(ok({ level: 'docs' })).some((p) => p.includes('level')))
  assert.ok(preventionProblems(ok({ proposal: '' })).some((p) => p.includes('proposal')))
  assert.ok(preventionProblems(ok({ evidence_event: '' })).some((p) => p.includes('evidence_event')))
  for (const v of [null, undefined, 'x', [], 3]) assert.ok(preventionProblems(v).length > 0, JSON.stringify(v))
})

test('深掘りが要ったとき（deep_dig が真）は安い常時信号 cheap_signal を要る。偽なら cheap_signal は null か省略', () => {
  assert.ok(preventionProblems(ok({ deep_dig: true })).some((p) => p.includes('cheap_signal')))
  assert.ok(preventionProblems(ok({ deep_dig: true, cheap_signal: '' })).some((p) => p.includes('cheap_signal')))
  assert.deepEqual(preventionProblems(ok({ deep_dig: true, cheap_signal: '起動時に警告を 1 行出す' })), [])
  assert.deepEqual(preventionProblems(ok({ cheap_signal: undefined, why_not_higher: undefined })), [])
  assert.ok(preventionProblems(ok({ deep_dig: 'yes' })).some((p) => p.includes('deep_dig')))
})

test('知らない鍵は拒む（閉じた形）', () => {
  assert.ok(preventionProblems({ ...ok(), extra: 1 }).some((p) => p.includes('extra')))
})
