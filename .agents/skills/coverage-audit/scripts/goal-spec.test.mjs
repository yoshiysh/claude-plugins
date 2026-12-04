// 監査済みの仕様（--spec）を目標・基準・制約の引用元にする口: init の受理と拒否、answer --id spec の差し替え、
// 計画役（目標の照合を担う）が仕様の項目を成果の出どころとして扱うこと（goal_gaps）、照合済みの台帳と reframe での固定。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cli, drive, project } from './blackboard-fixture.mjs'
import { onePlan, planAct } from './plan-roles.mjs'

const ledger = (state) => JSON.parse(readFileSync(path.join(state, 'ledger.json'), 'utf8'))
const doc = (name) => `# ${name}\n\n## 節\n${name} の節は主張を一つだけ述べる本文の行である。\n`
const FILES = { 'a.md': doc('一つ目の文書') }
const REQUEST = '対象の文書を観点ごとにレビューしてほしい'
const SPEC = '# 仕様\n\n- R1: 指摘ごとに本文の逐語の引用を付ける\n- R2: 節ごとに読む\n'
const GOAL = `- G1: 対象の文書を観点ごとに確かめた指摘の一覧 〔request: ${REQUEST}〕\n`
const CRITERIA = '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n'

// 照合していない台帳（単独で呼んだとき）を、仕様と仕様を引く基準つきで作る。project は init を流すので、仕様の分は別の置き場に init し直す。
function initWithSpec(t, { spec = SPEC, criteria = CRITERIA, withSpec = true, checked = false, state = 'spec-state' } = {}) {
  const { d, paths } = project(t, FILES, { goalChecked: false, criteria: null, goal: GOAL })
  writeFileSync(path.join(d, 'spec.md'), spec)
  writeFileSync(path.join(d, 'criteria-spec.md'), criteria)
  const s = path.join(d, state)
  const r = cli('init', '--state', s, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'), '--criteria', path.join(d, 'criteria-spec.md'),
    '--target', paths['a.md'], ...(withSpec ? ['--spec', path.join(d, 'spec.md')] : []), ...(checked ? ['--goal-checked', 'coverage-build', '--phase', 'design'] : []))
  return { d, paths, state: s, r }
}

test('init --spec: 〔spec: …〕の逐語の引用を受け、短い引用は仕様の 1 行の全体なら受ける。仕様は台帳に固定する', (t) => {
  const { state, r } = initWithSpec(t)
  assert.equal(r.code, 0, JSON.stringify(r))
  const L = ledger(state)
  assert.equal(L.spec, SPEC.trim())
  assert.deepEqual(L.criteria.find((c) => c.id === 'AC2').cites, [{ source: 'spec', quote: '節ごとに読む' }])
})

test('init: --spec が無いのに〔spec: …〕を書いた行と、仕様に逐語で無い引用を拒否し、台帳を作らない', (t) => {
  const a = initWithSpec(t, { withSpec: false })
  assert.equal(a.r.code, 2)
  assert.match(JSON.stringify(a.r.problems), /AC1: 引用元が request のどれでもない: spec（spec は --spec で仕様を渡したときだけ引ける）/)
  assert.ok(!existsSync(path.join(a.state, 'ledger.json')))
  const b = initWithSpec(t, { criteria: '- AC1: 引用 〔spec: 仕様のどこにも無い架空の一文である〕\n', state: 'fake' })
  assert.equal(b.r.code, 2)
  assert.match(JSON.stringify(b.r.problems), /AC1: 引用が spec に逐語で無い/)
  assert.ok(!existsSync(path.join(b.state, 'ledger.json')))
})

test('answer --id spec: 仕様を置き換えて引用を照らし直し、通らなければ台帳を変えない。通れば目標の照合からやり直す', (t) => {
  const { d, state } = initWithSpec(t)
  // 照合済みの台帳として置き、answer が照合の印を戻すことを見る。
  writeFileSync(path.join(state, 'ledger.json'), JSON.stringify({ ...ledger(state), goal: { ...ledger(state).goal, checked: true } }))
  writeFileSync(path.join(d, 'spec-bad.md'), '# 仕様\n\n- R2: 節ごとに読む\n')
  const before = readFileSync(path.join(state, 'ledger.json'), 'utf8')
  const bad = cli('answer', '--state', state, '--id', 'spec', '--file', path.join(d, 'spec-bad.md'))
  assert.equal(bad.code, 2)
  assert.match(JSON.stringify(bad.problems), /AC1: 引用が spec に逐語で無い/)
  assert.equal(readFileSync(path.join(state, 'ledger.json'), 'utf8'), before, '台帳を変えない')
  const next = `${SPEC}- R3: 見ていない所を返す\n`
  writeFileSync(path.join(d, 'spec-new.md'), next)
  const ok = cli('answer', '--state', state, '--id', 'spec', '--file', path.join(d, 'spec-new.md'))
  assert.equal(ok.code, 0, JSON.stringify(ok))
  const L = ledger(state)
  assert.equal(L.spec, next.trim())
  assert.equal(L.goal.checked, false)
})

test('目標の照合（単独）: 計画役に仕様を渡し、仕様にある要求がどの項目にも受け止められていなければ goal_gaps で返す', async (t) => {
  const { state } = initWithSpec(t)
  const seen = []
  const gap = (q) => {
    seen.push(q.spec)
    return { ...onePlan(q), outcomes: [
      { outcome: '観点ごとの指摘', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
      { outcome: '引用を付ける', quotes: [{ source: 'spec', quote: '指摘ごとに本文の逐語の引用を付ける' }], items: ['AC1'] },
      { outcome: '見ていない所を返す', quotes: [{ source: 'spec', quote: '節ごとに読む' }], items: [] },
    ] }
  }
  const { stop } = await drive(state, planAct({ plan: gap }))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.goal_gaps, [{ outcome: '見ていない所を返す', quotes: [{ source: 'spec', quote: '節ごとに読む' }] }])
  assert.equal(seen[0], SPEC.trim(), '計画役の入力に仕様が載る')
})

test('--goal-checked coverage-build: 仕様を引く基準の台帳を受けて仕様を固定し、reframe の --spec で差し替える', (t) => {
  const { d, paths, state, r } = initWithSpec(t, { checked: true })
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(ledger(state).spec, SPEC.trim())
  const next = `${SPEC}- R3: 見ていない所を返す\n`
  writeFileSync(path.join(d, 'spec-new.md'), next)
  const rf = cli('reframe', '--state', state, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'), '--criteria', path.join(d, 'criteria-spec.md'),
    '--spec', path.join(d, 'spec-new.md'), '--target', paths['a.md'], '--phase', 'design')
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, false, '仕様の変更は手続きの指紋を変えるので、同じ段でも全てを読み直す')
  assert.equal(ledger(state).spec, next.trim())
  const same = cli('reframe', '--state', state, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'), '--criteria', path.join(d, 'criteria-spec.md'),
    '--spec', path.join(d, 'spec-new.md'), '--target', paths['a.md'], '--phase', 'design')
  assert.equal(same.code, 0, JSON.stringify(same))
  assert.equal(same.kept, true, '同じ仕様のままの同じ段の reframe は読みを持ち越す')
})

test('init --spec: ハイフンや小文字を含む ID（RS-004:・sp-auth-1:）の箇条も、ID を除いた本文の全体なら 12 字未満で引ける', (t) => {
  const spec = '# 仕様\n\n- RS-004: 節ごとに読む\n- sp-auth-1: 指摘を返す\n'
  const criteria = '- AC1: 節ごとに読む 〔spec: 節ごとに読む〕\n- AC2: 指摘を返す 〔spec: 指摘を返す〕\n'
  const { state, r } = initWithSpec(t, { spec, criteria })
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual(ledger(state).criteria.map((c) => c.cites), [[{ source: 'spec', quote: '節ごとに読む' }], [{ source: 'spec', quote: '指摘を返す' }]])
})
