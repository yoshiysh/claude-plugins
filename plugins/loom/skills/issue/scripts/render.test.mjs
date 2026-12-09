// 描画と前提の照合（references/design.md「本文の描き方」「前提の照合」「承認」）。台帳と GitHub に触れない。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ABS_PLACEHOLDER, BODY_MAX, absoluteResidue, draftHash, fillBody, markerLine, orderMoves, phaseOrder, preconditionProblems, render, scrubAbsolute, spacedAbsolute,
} from './issue-core.mjs'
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
  // 置き換える（root の後に 1 段以上続く語）。前置きの文字は全角の句読点・括弧も含む。
  const cases = [
    ['see `/tmp/a/b.txt` and https://example.com/x/y', 'see `b.txt` and https://example.com/x/y'],
    ['file:///Users/me/x.md (/var/log/y.log)', 'x.md (y.log)'],
    ['見る file://localhost/Users/alice/notes.md', '見る notes.md'],
    ['参照：file:///Users/alice/plan.md', '参照：plan.md'],
    ['（file:///Users/alice/plan.md）', '（plan.md）'],
    ['入力（/Users/alice/in.csv）を読む', '入力（in.csv）を読む'],
    ['「/Users/alice/a.md」', '「a.md」'],
    ['ref:/workspaces/acme/x', 'ref:x'],
    ['ref:/srv/app/x', 'ref:x'],
    // home の直下の 1 段は利用者名なので決まった置き字にする。
    ['/Users/alice', `${ABS_PLACEHOLDER}`],
    ['/home/bob/', `${ABS_PLACEHOLDER}`],
    ['/mnt/c/Users/alice', `${ABS_PLACEHOLDER}`],
    ['/mnt/c/Users/alice/x.md', 'x.md'],
    // 変えない: root で始まらない経路、root だけの語、相対 path、http(s) の URL。
    ['`GET /api/v1/users/{id}`', '`GET /api/v1/users/{id}`'],
    ['`/healthz`', '`/healthz`'],
    ['/run を呼ぶ', '/run を呼ぶ'],
    ['src/var/x', 'src/var/x'],
    ['https://example.com/Users/x', 'https://example.com/Users/x'],
    // 語の途中の root（API の経路・静的ファイルの経路）も変えず、止めもしない。
    ['`GET /api/home/feed`', '`GET /api/home/feed`'],
    ['/static/media/logo.png', '/static/media/logo.png'],
    ['/v1/run/123', '/v1/run/123'],
    // root だけの語（後に段が無い）は path を指さないので変えず、止めもしない。
    ['`/tmp/`', '`/tmp/`'],
    ['一時ファイルは /tmp/ に置く', '一時ファイルは /tmp/ に置く'],
  ]
  for (const [input, want] of cases) {
    assert.equal(scrubAbsolute(input), want, input)
    assert.deepEqual(absoluteResidue(scrubAbsolute(input)), [], input)
  }
  // 置き換えで消えない形: 他の scheme の中の path。描画では absolute_path で止める。
  assert.deepEqual(absoluteResidue(scrubAbsolute('vscode://file/Users/alice/x.md')), ['vscode://file/Users/alice/x.md'])
  const r = draw({ docs: { U2: '# U2\n\nvscode://file/Users/me/secret.txt\n' } })
  assert.deepEqual(r.problems.map((p) => p.cause), ['absolute_path'])
  assert.match(r.problems[0].detail, /^phase:P2: /)
  // home の直下の 1 段の後に空白が続く path は、置き換えると利用者名の後半が残るので止める。
  for (const [input, want] of [
    ['/Users/John Smith/plans/x.md', '/Users/John Smith'],
    ['/Users/John Smith', '/Users/John Smith'],
    ['/Users/Mary Jane Watson/x.md', '/Users/Mary Jane Watson'],
    ['/mnt/c/Users/John Smith/plan.md', '/mnt/c/Users/John Smith'],
    // 名前の後に空白と文が続く形も、名前の続きと見分けられないので止める。
    ['/home/ubuntu で動かす', '/home/ubuntu で動かす'],
  ]) assert.deepEqual(spacedAbsolute(input), [want], input)
  // home の外の path の後の文は止めない。
  for (const input of ['/var/log and/or stdout', '/tmp/in.csv を読み/書きする', '/api/home/feed bar']) assert.deepEqual(spacedAbsolute(input), [], input)
  const sp = draw({ docs: { U2: '# U2\n\n/Users/John Smith/plans/x.md\n' } })
  assert.deepEqual(sp.problems.map((p) => p.cause), ['absolute_path'])
})

test('本文が GitHub の上限を超えれば too_long', () => {
  const r = draw({ docs: { U1: `# U1\n\n${'あ'.repeat(BODY_MAX)}\n` } })
  assert.ok(r.problems.some((p) => p.cause === 'too_long' && p.detail.startsWith('phase:P1:')))
})

test('親の題は goal の text の 1 行目を 120 字で切る', () => {
  const goal = { ...goalFixture(), text: `${'題'.repeat(130)}\n二行目` }
  assert.equal(draw({}, goal).items[0].title, '題'.repeat(120))
})

test('下書きの指紋は題か本文か拠った版が変われば変わり、op や番号では変わらない', () => {
  const v = { goal_version: 'g1', design_version: 'd1', landings_version: 'l1' }
  const a = draw()
  const b = draw({ docs: { U2: '# U2\n\n別の文。\n' } })
  assert.notEqual(draftHash(a.items, v), draftHash(b.items, v))
  for (const k of Object.keys(v)) assert.notEqual(draftHash(a.items, v), draftHash(a.items, { ...v, [k]: 'x' }), `${k} が変われば変わる`)
  assert.equal(draftHash(a.items, v), draftHash(a.items.map((it) => ({ ...it, op: 'update', number: 3 })), v))
  assert.match(draftHash(a.items, v), /^[0-9a-f]{16}$/)
})

// orderMoves の手順を、偽の gh の priority と同じ動き（before_id は前へ、after_id は後ろへ）で当てると、相対順が desired になる。
test('orderMoves: 並べ替えのどの始まりからでも、動きを当てた後の相対順が desired になり、既に並んでいれば動かさない', () => {
  const apply = (ids, moves) => {
    const cur = [...ids]
    for (const m of moves) {
      cur.splice(cur.indexOf(m.id), 1)
      if (m.before_id !== undefined) cur.splice(cur.indexOf(m.before_id), 0, m.id)
      else cur.splice(cur.indexOf(m.after_id) + 1, 0, m.id)
    }
    return cur
  }
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])))
  const desired = [3, 1, 4]
  for (const ids of perms([1, 3, 4, 9])) { // 9 は人が足した sub-issue
    const out = apply(ids, orderMoves(ids, desired))
    assert.deepEqual(out.filter((x) => desired.includes(x)), desired, String(ids))
    assert.equal(out.indexOf(1), out.indexOf(3) + 1, `${ids}: 続けて並ぶ`)
    assert.equal(out.indexOf(4), out.indexOf(1) + 1, `${ids}: 続けて並ぶ`)
    assert.deepEqual(orderMoves(out, desired), [], `${ids}: 当てた後は動かさない`)
  }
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
