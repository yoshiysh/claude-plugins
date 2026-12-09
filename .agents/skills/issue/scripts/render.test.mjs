// 描画と前提の照合（references/design.md「本文の描き方」「前提の照合」「承認」）。台帳と GitHub に触れない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { BODY_MAX, absoluteResidue, draftHash, fillBody, markerLine, phaseOrder, preconditionProblems, render, scrubAbsolute } from './issue-core.mjs'
import { designFixture, goalFixture } from './test-harness.mjs'

const M = '0123456789ab'
const verified = (goal) => ({ stopped: { stop: 'complete', reasons: [] }, verified_goal_version: goal.version })
const complete = { stopped: { stop: 'complete', reasons: [] } }
const draw = (opts = {}, goal = goalFixture()) => {
  const { design, text } = designFixture(opts)
  return render(goal, design, text, M)
}
const byKey = (r) => Object.fromEntries(r.items.map((it) => [it.key, it]))

test('phase は依存の位相順で、同じ位置では landings の順', () => {
  const ls = [
    { id: 'P2', purpose: 'b', depends_on: ['P1'], units: [] },
    { id: 'P1', purpose: 'a', depends_on: [], units: [] },
    { id: 'P3', purpose: 'c', depends_on: [], units: [] },
    { id: 'P4', purpose: 'd', depends_on: ['P2', 'P3'], units: [] },
  ]
  assert.deepEqual(phaseOrder(ls).map((l) => l.id), ['P1', 'P2', 'P3', 'P4'])
  assert.equal(phaseOrder([{ id: 'A', depends_on: ['B'] }, { id: 'B', depends_on: ['A'] }]), null)
})

test('2 つの phase: 親と phase ごとの本文、題、置き場、目印', () => {
  const r = draw()
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.items.map((it) => it.key), ['parent', 'phase:P1', 'phase:P2'])
  const k = byKey(r)
  assert.equal(k.parent.title, 'CSV の取り込みを速くする')
  assert.equal(k['phase:P1'].title, 'P1: 読み込みの土台')
  for (const it of r.items) {
    const lines = it.body.trimEnd().split('\n')
    assert.equal(lines.at(-1), markerLine(M, it.key), `${it.key} の最後の行は目印`)
  }
  for (const h of ['## 目標', '## 受け入れ基準', '## 制約', '## phase', '## 境界の約束']) assert.ok(k.parent.body.includes(h), h)
  assert.match(k.parent.body, /AC2（数値）: 1 万行を速く読む — 落ちる条件: > 2 秒/)
  assert.match(k.parent.body, /K1 行の形（作り手: U1、使い手: U2）/)
  assert.ok(!k.parent.body.includes('## 詳細設計'), '2 つ以上なら親に phase の本文を足さない')
  for (const h of ['## 目的', '## 依存する phase', '## 単位', '## 詳細設計', '## 確かめ方']) assert.ok(k['phase:P2'].body.includes(h), h)
  assert.match(k['phase:P2'].body, /## 依存する phase\n\n- \{\{phase:P1\}\}/)
  assert.equal(fillBody(k['phase:P2'].body, (key) => (key === 'phase:P1' ? 7 : null)).includes('- #7'), true)
  assert.equal(fillBody(k['phase:P2'].body, () => null), null, '番号の無い置き場があれば null')
})

test('確かめ方は covers の基準ごとのチェックボックスで、種類の欄・テストのファイル・数値の注記を持つ', () => {
  const k = byKey(draw())
  const p1 = k['phase:P1'].body.split('## 確かめ方')[1]
  assert.match(p1, /- \[ \] AC1（再現）: 空の行で落ちない — 症状: 空の行で例外が出る/)
  assert.match(p1, /- \[ \] AC3（振る舞い不変）: 既存の出力を変えない/)
  assert.ok(!p1.includes('AC2'), 'covers に無い基準は出さない')
  assert.match(p1, /テスト:\n\n- `src\/U1\.test\.mjs`/)
  assert.ok(!p1.includes('verify が測る'), '数値の基準が無ければ注記しない')
  const p2 = k['phase:P2'].body.split('## 確かめ方')[1]
  assert.match(p2, /- \[ \] AC2（数値）/)
  assert.match(p2, /verify が測る/)
})

test('phase が 1 つなら親だけを描き、親の本文に phase の本文（目的を除く）を足す', () => {
  const r = draw({ phases: 1 })
  assert.deepEqual(r.items.map((it) => it.key), ['parent'])
  const b = r.items[0].body
  for (const h of ['## 依存する phase', '## 単位', '## 詳細設計', '## 確かめ方']) assert.ok(b.includes(h), h)
  assert.ok(!b.includes('## 目的'))
})

test('絶対 path は最後の要素に置き換え、置き換えで消えない形が残れば absolute_path', () => {
  const k = byKey(draw())
  assert.ok(k['phase:P1'].body.includes('入力は input.csv を読む'))
  assert.ok(!k['phase:P1'].body.includes('/Users/'))
  assert.equal(scrubAbsolute('see `/tmp/a/b.txt` and https://example.com/x/y'), 'see `b.txt` and https://example.com/x/y')
  assert.equal(scrubAbsolute('file:///Users/me/x.md (/var/log/y.log)'), 'x.md (y.log)')
  assert.deepEqual(absoluteResidue('https://example.com/Users/a/b'), [], 'URL の中は残りとしない')
  const r = draw({ docs: { U2: '# U2\n\nref:/Users/me/secret.txt\n' } })
  assert.deepEqual(r.problems.map((p) => p.cause), ['absolute_path'])
  assert.match(r.problems[0].detail, /^phase:P2: /)
})

test('本文が GitHub の上限を超えれば too_long', () => {
  const r = draw({ docs: { U1: `# U1\n\n${'あ'.repeat(BODY_MAX)}\n` } })
  assert.ok(r.problems.some((p) => p.cause === 'too_long' && p.detail.startsWith('phase:P1:')))
})

test('親の題は goal の text の 1 行目を 120 字で切る', () => {
  const goal = { ...goalFixture(), text: `${'題'.repeat(130)}\n二行目` }
  assert.equal(draw({}, goal).items[0].title, '題'.repeat(120))
})

test('下書きの指紋は題か本文が変われば変わり、op や番号では変わらない', () => {
  const a = draw()
  const b = draw({ docs: { U2: '# U2\n\n別の文。\n' } })
  assert.notEqual(draftHash(a.items), draftHash(b.items))
  assert.equal(draftHash(a.items), draftHash(a.items.map((it) => ({ ...it, op: 'update', number: 3 }))))
  assert.match(draftHash(a.items), /^[0-9a-f]{16}$/)
})

test('前提の照合: 照合済みでない goal、unmet、design の status、版の食い違い、写しの読めなさ、landings の輪を拒む', () => {
  const goal = goalFixture()
  const { design } = designFixture()
  assert.deepEqual(preconditionProblems({ goal, goalStatus: verified(goal), design, designStatus: complete }), [])
  const cases = [
    [{ goal: null }, /goal の契約が無い/],
    [{ goalStatus: { ...verified(goal), verified_goal_version: 'old' } }, /goalVerified/],
    [{ goal: { ...goal, unmet: [{ id: 'X1' }] } }, /unmet/],
    [{ designStatus: { stopped: { stop: 'needs_input', reasons: [] } } }, /design の status/],
    [{ design: { ...design, goal_version: 'g0' } }, /goal_version/],
    [{ attachErrors: ['docs/U1.md: 指紋が違う'] }, /写しを読めない/],
    [{ design: { ...design, landings: [{ id: 'A', purpose: 'a', depends_on: ['B'], units: [] }, { id: 'B', purpose: 'b', depends_on: ['A'], units: [] }] } }, /輪/],
    [{ design: { ...design, landings: [{ id: 'A', purpose: 'a', depends_on: [], units: ['U9'] }] } }, /U9 が units に無い/],
  ]
  for (const [patch, re] of cases) {
    const p = preconditionProblems({ goal, goalStatus: verified(goal), design, designStatus: complete, ...patch })
    assert.ok(p.some((x) => re.test(x)), `${re}: ${JSON.stringify(p)}`)
  }
})
