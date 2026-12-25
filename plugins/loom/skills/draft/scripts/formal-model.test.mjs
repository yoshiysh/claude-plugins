// 仕様書から導出する形式モデルの警告と README の開示のテスト（Issue #409 のうち #260）。期待値は設計の「警告」から決める。
// 警告は図と印だけから決まり、put を止めない（CLI の通しは tests/draft-put.test.mjs）。
import test from 'node:test'
import assert from 'node:assert/strict'
// 未実装の export が、読み込みの失敗でなくテストの失敗になるよう、名前空間で読む。
import * as fm from './formal-model.mjs'

const BOUND = 10
const MARKED = '#### SP-AUTH-001 [不変条件] 二重に認証しない'
const diagram = (edges, heading = '状態') => ['', `## ${heading}`, '', '```mermaid', 'stateDiagram-v2', ...edges.map((e) => `    ${e}`), '```', '']
const LIGHT = ['[*] --> 待機', '待機 --> 完了 : 送信', '完了 --> [*]']
const spec = ({ diagrams = [LIGHT], items = [MARKED] } = {}) => [
  '# 認証の仕様', ...diagrams.flatMap((d, i) => diagram(d, `状態 ${i + 1}`)), '## 仕様項目', '', ...items.flatMap((x) => [x, '', 'システムは利用者を認証する。', '']),
].join('\n')
// 名前が互いの一部にならない状態。chain(n) は初期状態から n 回の遷移で Nn に着く。
const N = (i) => `N${String(i).padStart(2, '0')}`
const steps = (n) => Array.from({ length: n }, (_, i) => `${N(i)} --> ${N(i + 1)}`)
const chain = (n, extra = []) => [`[*] --> ${N(0)}`, ...steps(n), `${N(n)} --> [*]`, ...extra]

const model = (markdown) => fm.formalModelOf({ key: 'specifications/auth', topic: 'auth', markdown })
function warningsOf(markdown) {
  const m = model(markdown)
  assert.ok(m, '前提: 図があるのでモデルを導出する')
  assert.ok(Array.isArray(m.warnings), 'formalModelOf の返り値に warnings の配列が無い')
  for (const w of m.warnings) {
    assert.deepEqual(Object.keys(w).sort(), ['code', 'text'])
    assert.ok(typeof w.text === 'string' && w.text.trim(), `${w.code} の text が空`)
  }
  return m.warnings
}
const codes = (markdown) => warningsOf(markdown).map((w) => w.code).sort()
const textOf = (markdown, code) => {
  const w = warningsOf(markdown).find((x) => x.code === code)
  assert.ok(w, `警告 ${code} が無い`)
  return w.text
}
const readmeOf = (markdown) => model(markdown).files['README.md']
const headings = (md) => md.split('\n').filter((l) => /^## /.test(l))

// ---------------- 警告ごとの正例と負例 ----------------

const FENCED = ['```', MARKED, '```'].join('\n')
const PLAIN = '#### SP-AUTH-001 ログイン'
const CASES = [
  // invariant_unmarked
  ['印の付いた見出しがあれば警告は無い', {}, []],
  ['印の付いた箇条書きの宣言行でも警告は無い', { items: ['- SP-AUTH-001 [不変条件] 二重に認証しない'] }, []],
  ['印の無い項目と印のある項目が混ざれば警告は無い', { items: [PLAIN, '#### SP-AUTH-002 [不変条件] 二重に認証しない'] }, []],
  ['印の付いた項目が無い', { items: [PLAIN] }, ['invariant_unmarked']],
  ['仕様項目が 1 つも無い', { items: [] }, ['invariant_unmarked']],
  ['ほかの種類の印だけがある', { items: ['#### SP-AUTH-001 [状態遷移] ログイン'] }, ['invariant_unmarked']],
  ['コードフェンスの中の印付きの宣言行も、証拠を求める側と同じく数える', { items: [PLAIN, FENCED] }, []],
  ['同じ ID の印の無い行が先にあっても、後の印付きの宣言行を数える', { items: ['- SP-AUTH-001 の概要', '#### SP-AUTH-001 [不変条件] 二重に認証しない'] }, []],
  ['宣言行でない本文にだけ印の語がある', { items: [PLAIN, 'この節では [不変条件] の印を使わない。SP-AUTH-001 [不変条件] とも書かない。'] }, ['invariant_unmarked']],
  ['ID の直後でなく題の後ろに印の語がある', { items: ['#### SP-AUTH-001 ログイン [不変条件]'] }, ['invariant_unmarked']],
  // initial_missing
  ['初期状態が無い', { diagrams: [LIGHT.slice(1)] }, ['initial_missing']],
  ['初期状態が無ければ長い鎖でも、全ての状態から始まるので範囲の外の状態は無い', { diagrams: [chain(BOUND + 3).slice(1)] }, ['initial_missing']],
  // state_beyond_bound
  ['最短の遷移数がちょうど上限', { diagrams: [chain(BOUND)] }, []],
  ['最短の遷移数が上限より 1 多い', { diagrams: [chain(BOUND + 1)] }, ['state_beyond_bound']],
  ['長い経路があっても、近道で上限の内に着く', { diagrams: [chain(BOUND + 1, [`${N(0)} --> ${N(BOUND + 1)}`])] }, []],
  ['循環があっても、最短で数える', { diagrams: [chain(BOUND, [`${N(BOUND)} --> ${N(0)}`, `${N(3)} --> ${N(3)}`])] }, []],
  ['初期状態から到達できない状態は範囲の外に数えない', { diagrams: [[...LIGHT, '孤立甲 --> 孤立乙', '孤立乙 --> 完了']] }, []],
  // diagram_skipped
  ['図が 2 つの節にある', { diagrams: [LIGHT, ['[*] --> 停止', '停止 --> [*]']] }, ['diagram_skipped']],
  ['モデルに入る最初の図に初期状態が無ければ、2 つ目の図の初期状態では補わない', { diagrams: [LIGHT.slice(1), LIGHT] }, ['diagram_skipped', 'initial_missing']],
  ['範囲の外の状態が 2 つ目の図にだけある', { diagrams: [LIGHT, chain(BOUND + 1)] }, ['diagram_skipped']],
  // 組み合わせ
  ['複数の種類に当たれば、当たったものを全て返す', { diagrams: [chain(BOUND + 1), LIGHT], items: [PLAIN] }, ['diagram_skipped', 'invariant_unmarked', 'state_beyond_bound']],
]
for (const [name, parts, want] of CASES) {
  test(`警告: ${name} → ${want.join('・') || 'なし'}`, () => assert.deepEqual(codes(spec(parts)), want))
}

test('state_beyond_bound の text は、範囲の外の状態だけを名前で挙げ、上限の内の状態と到達できない状態を挙げない', () => {
  const text = textOf(spec({ diagrams: [chain(BOUND + 2, ['孤立甲 --> 孤立乙'])] }), 'state_beyond_bound')
  for (const s of [N(BOUND + 1), N(BOUND + 2)]) assert.ok(text.includes(s), `${s} が無い: ${text}`)
  for (const s of [...Array.from({ length: BOUND + 1 }, (_, i) => N(i)), '孤立甲', '孤立乙']) assert.ok(!text.includes(s), `${s} を挙げた: ${text}`)
})

test('invariant_unmarked の text は、不変条件の有無を判定していないこと、汎用の性質だけを確かめること、警告を消すためだけに印を付けないことと、印の基準の置き場（doc-structure）を書く', () => {
  const text = textOf(spec({ items: [PLAIN] }), 'invariant_unmarked')
  for (const re of [/判定/, /TypeOK|汎用|3 ?(つの)?性質/, /印/, /消すためだけ/, /doc-structure/]) assert.match(text, re)
})

test('図の無い仕様書は、印が無くてもモデルも警告も持たない（null）', () => {
  for (const items of [[MARKED], [PLAIN]]) assert.equal(model(spec({ diagrams: [], items })), null)
})

// ---------------- 上限の正本 ----------------

test('MAX_STEPS は 10 で、cfg の MaxSteps と一致する', () => {
  assert.equal(fm.MAX_STEPS, BOUND)
  const cfg = model(spec()).files['Auth.cfg']
  assert.equal(Number(/^\s*MaxSteps = (\d+)$/m.exec(cfg)[1]), fm.MAX_STEPS)
})

// ---------------- README ----------------

test('README は、警告があれば「## 警告」に全ての text を載せ、無ければ節を持たない', () => {
  const md = spec({ diagrams: [chain(BOUND + 1), LIGHT], items: [PLAIN] })
  const warnings = warningsOf(md)
  assert.equal(warnings.length, 3)
  const readme = readmeOf(md)
  assert.equal(headings(readme).filter((h) => h === '## 警告').length, 1)
  const section = readme.split(/^## 警告$/m)[1].split(/^## /m)[0]
  for (const w of warnings) assert.ok(section.includes(w.text), `${w.code} の text が「## 警告」に無い`)

  assert.deepEqual(warningsOf(spec()), [])
  assert.ok(!headings(readmeOf(spec())).includes('## 警告'))
})

const NOT_CHECKED = 'このモデルが確かめない性質'
test(`README は、不変条件の印の付いた項目の ID だけを「${NOT_CHECKED}」として挙げる`, () => {
  const readme = readmeOf(spec({
    items: [
      '#### SP-AUTH-001 [不変条件] 二重に認証しない', '- SP-AUTH-002 [不変条件] 失敗を数える', '#### SP-AUTH-003 ログイン', '#### SP-AUTH-004 [状態遷移] 状態を移す',
      ['```', '#### SP-AUTH-005 [不変条件] 例', '```'].join('\n'),
    ],
  }))
  const i = readme.indexOf(NOT_CHECKED)
  assert.ok(i >= 0, `README に「${NOT_CHECKED}」が無い`)
  for (const id of ['SP-AUTH-001', 'SP-AUTH-002', 'SP-AUTH-005']) assert.ok(readme.slice(i).includes(id), `${id} が無い`)
  for (const id of ['SP-AUTH-003', 'SP-AUTH-004']) assert.ok(!readme.includes(id), `${id} を挙げた`)
})

test('README は、警告の有無によらず、MaxSteps が仕様の上限でないことと、矢印のラベルがモデルに入らないことを開示する', () => {
  for (const md of [spec(), spec({ items: [PLAIN] })]) {
    const lines = readmeOf(md).split('\n')
    assert.ok(lines.some((l) => l.includes('MaxSteps') && l.includes('仕様')), 'MaxSteps の断りが無い')
    assert.ok(lines.some((l) => l.includes('ラベル') && l.includes('モデル')), '矢印のラベルの断りが無い')
  }
})
