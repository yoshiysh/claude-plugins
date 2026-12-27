// 引用が照合元に逐語で在るかの共有の判定（quoteFound）と、GOAL のうち照合元に入る文（goalQuotes）。設計 loom-p10-366 の §1「照合元と比べ方」・「受け入れの条件」。
// 照合元を集める inputTexts は triage・goal の契約と入力のファイルを読むので tests/ledger-input-texts.test.mjs に置く。
// まだ無い export で、ファイルの全体を落とさないように namespace で受ける。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as canon from './canon.mjs'

const REQUEST = '社員が備品を予約する。\n返却期限を過ぎた件数が\n  増えたら通知する。'

for (const [what, quote, want] of [
  ['1 行の一部', '社員が備品を予約する', true],
  ['折り返しをまたぐ', '件数が増えたら通知する', true],
  ['半角・全角の空白の違い', '社員が 備品を　予約する', true],
  ['Read の行番号つき', '2\t返却期限を過ぎた件数が', true],
  ['12 字に満たない', '予約', true],
  ['1 字違い', '社員が備品を予約できる', false],
  ['空', '', false],
  ['空白だけ', ' ', false],
  ['文字列でない', undefined, false],
]) {
  test(`quoteFound（${what}）: ${JSON.stringify(quote)} → ${want}`, () => {
    assert.equal(canon.quoteFound(quote, [REQUEST]), want)
  })
}

test('quoteFound: 照合元のどれか 1 つに在ればよい。2 つの照合元をまたいだ引用と、照合元が 0 件のときは false', () => {
  assert.equal(canon.quoteFound('後の文書', ['前の文書', '後の文書']), true)
  assert.equal(canon.quoteFound('前の文書後の文書', ['前の文書', '後の文書']), false)
  assert.equal(canon.quoteFound('予約', []), false)
})

test('goalQuotes: decisions の text と、全ての cites（symptom・fail の分を含む）だけを返す。言い換えを含むほかの text は入れない', () => {
  const cites = (quote) => [{ source: 'request', quote }]
  const goal = {
    schema: 1, version: 'gv1', text: 'NG 目標の文', unmet: [], sources: { request: '/r.md', decisions: null, spec: null },
    goal: [{ id: 'G1', text: 'NG 成果の文', cites: cites('成果の引用') }],
    criteria: [
      { id: 'AC1', text: 'NG 基準の文', cites: cites('基準の引用'), kind: 'repro', symptom: { text: 'NG 症状の文', cites: cites('症状の引用') } },
      { id: 'AC2', text: 'NG 数値の文', cites: [], kind: 'numeric', fail: { op: '>', value: 3, unit: 'NG 件', cites: cites('失敗の引用') } },
    ],
    constraints: [{ id: 'C1', text: 'NG 制約の文', cites: cites('制約の引用') }],
    decisions: [{ id: 'D1', text: '会話で決めた文', cites: [] }, { id: 'D2', text: '別の決定の文', cites: cites('決定の引用') }],
  }
  assert.deepEqual([...canon.goalQuotes(goal)].sort(), ['会話で決めた文', '別の決定の文', '決定の引用', '成果の引用', '基準の引用', '症状の引用', '失敗の引用', '制約の引用'].sort())
})
