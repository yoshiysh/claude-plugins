// 監査済みの仕様（--spec）を目標・基準・制約の引用元にする口: init の受理と拒否、answer --id spec の差し替え、
// 目標の照合役が仕様の項目を成果の出どころとして扱うこと（goal_gaps）、coverage-audit の台帳へ仕様を渡すこと。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { cli, drive, mockAgent, setup } from './test-harness.mjs'

const ledger = (state) => JSON.parse(readFileSync(path.join(state, 'build.json'), 'utf8'))
const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
const CRITERIA = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 入力が負の数なら 0 を返す 〔spec: 入力が負の数なら 0 を返す〕\n- AC3: 結果は整数 〔spec: 結果は整数で返す〕\n'

// setup の作った依頼・目標のファイルを使い、仕様と、仕様を引く基準を足して別の置き場に init する。
function initWithSpec(t, { spec = SPEC, criteria = CRITERIA, withSpec = true, state = 'spec-state' } = {}) {
  const { d, repo } = setup(t)
  writeFileSync(path.join(d, 'spec.md'), spec)
  writeFileSync(path.join(d, 'criteria-spec.md'), criteria)
  const s = path.join(d, state)
  const r = cli('init', '--state', s, '--mode', 'create', '--repo', repo, '--goal', path.join(d, 'goal.md'), '--request', path.join(d, 'request.md'),
    '--decisions', path.join(d, 'decisions.md'), '--criteria', path.join(d, 'criteria-spec.md'), '--constraints', path.join(d, 'constraints.md'),
    '--input', path.join(d, 'material.md'), ...(withSpec ? ['--spec', path.join(d, 'spec.md')] : []))
  return { d, repo, state: s, r }
}

test('init --spec: 〔spec: …〕の逐語の引用を受け、短い引用は仕様の 1 行の全体（「- 」と ID を除く）なら受ける。仕様は台帳に固定する', (t) => {
  const { state, r } = initWithSpec(t)
  assert.equal(r.code, 0, JSON.stringify(r))
  const L = ledger(state)
  assert.equal(L.spec, SPEC.trim())
  assert.deepEqual(L.criteria.find((c) => c.id === 'AC2').cites, [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }])
})

test('init --spec: ハイフンや小文字を含む ID（RS-004:・sp-auth-1:）の箇条も、ID を除いた本文の全体なら 12 字未満で引ける', (t) => {
  const spec = '# 仕様\n\n- RS-004: 結果は整数で返す\n- sp-auth-1: 負なら 0 を返す\n'
  const criteria = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 整数 〔spec: 結果は整数で返す〕\n- AC3: 負なら 0 〔spec: 負なら 0 を返す〕\n'
  const { state, r } = initWithSpec(t, { spec, criteria })
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual(ledger(state).criteria.slice(1).map((c) => c.cites), [[{ source: 'spec', quote: '結果は整数で返す' }], [{ source: 'spec', quote: '負なら 0 を返す' }]])
})

test('init: --spec が無いのに〔spec: …〕を書いた行と、仕様に逐語で無い引用・12 字未満の部分の引用を拒否し、台帳を作らない', (t) => {
  const a = initWithSpec(t, { withSpec: false })
  assert.equal(a.r.code, 2)
  assert.match(JSON.stringify(a.r.problems), /AC2: 引用元が request・decisions のどれでもない: spec（spec は --spec で仕様を渡したときだけ引ける）/)
  assert.ok(!existsSync(path.join(a.state, 'build.json')))
  const cases = [
    ['fake', '- AC2: 負の数 〔spec: 仕様のどこにも無い架空の一文である〕\n', /AC2: 引用が spec に逐語で無い/],
    ['short', '- AC2: 負の数 〔spec: 負の数なら 0〕\n', /AC2: 引用が 12 字未満/],
  ]
  for (const [s, criteria, re] of cases) {
    const b = initWithSpec(t, { criteria, state: s })
    assert.equal(b.r.code, 2, s)
    assert.match(JSON.stringify(b.r.problems), re, s)
    assert.ok(!existsSync(path.join(b.state, 'build.json')), `${s}: 台帳を作らない`)
  }
})

test('answer --id spec: 仕様を置き換えて引用を照らし直し、通らなければ台帳を変えない。通れば目標の照合からやり直す', (t) => {
  const { d, state } = initWithSpec(t)
  // 照合済みの台帳として置き、answer が照合の印を戻すことを見る。
  writeFileSync(path.join(state, 'build.json'), JSON.stringify({ ...ledger(state), goal: { ...ledger(state).goal, checked: true } }))
  // 引いている行を消した仕様は、基準の引用が逐語で無くなるので拒否する。
  writeFileSync(path.join(d, 'spec-bad.md'), '# 仕様\n\n- R2: 結果は整数で返す\n')
  const before = readFileSync(path.join(state, 'build.json'), 'utf8')
  const bad = cli('answer', '--state', state, '--id', 'spec', '--file', path.join(d, 'spec-bad.md'))
  assert.equal(bad.code, 2)
  assert.match(JSON.stringify(bad.problems), /AC2: 引用が spec に逐語で無い/)
  assert.equal(readFileSync(path.join(state, 'build.json'), 'utf8'), before, '台帳を変えない')
  const next = `${SPEC}- R3: 入力が 100 を超えたら 100 を返す\n`
  writeFileSync(path.join(d, 'spec-new.md'), next)
  const ok = cli('answer', '--state', state, '--id', 'spec', '--file', path.join(d, 'spec-new.md'))
  assert.equal(ok.code, 0, JSON.stringify(ok))
  const L = ledger(state)
  assert.equal(L.spec, next.trim())
  assert.equal(L.goal.checked, false, '目標の照合からやり直す')
  assert.deepEqual(L.criteria.map((c) => c.id), ['AC1', 'AC2', 'AC3'], '基準はそのまま残る')
})

test('目標の照合: 役に仕様を渡し、仕様にある要求がどの項目にも受け止められていなければ goal_gaps で返す', async (t) => {
  const { state } = initWithSpec(t)
  const log = []
  const over = { 'goal-check': () => ({ outcomes: [
    { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: '値を計算する関数を作り、使い方を書いてほしい' }], items: ['G1'] },
    { outcome: '負の数は 0', quotes: [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }], items: ['AC2'] },
    { outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }], items: [] },
  ] }) }
  const { stop } = await drive(state, mockAgent(over, log))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.goal_gaps, [{ outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }] }])
  const g = log.find((x) => x.role === 'goal_checker')
  assert.equal(g.inputs.spec, SPEC.trim(), '目標の照合役の入力に仕様が載る')
})

test('coverage-audit の台帳を init するときに仕様を渡し、照合済みの台帳にも仕様が固定される。answer --id spec の差し替えは次の検査の reframe で届く', async (t) => {
  const { d, state } = initWithSpec(t)
  const { stop } = await drive(state, mockAgent({}))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const A = JSON.parse(readFileSync(path.join(state, 'audit', 'state', 'ledger.json'), 'utf8'))
  assert.equal(A.spec, SPEC.trim())
  assert.equal(A.goal.checked_by, 'coverage-build')
  assert.equal(readFileSync(path.join(state, 'audit', 'in', 'impl', 'spec.md'), 'utf8'), `${SPEC.trim()}\n`, '段の枠に仕様のファイルを置いて --spec で渡す')
  const next = `${SPEC}- R3: 入力が 100 を超えたら 100 を返す\n`
  writeFileSync(path.join(d, 'spec-new.md'), next)
  assert.equal(cli('answer', '--state', state, '--id', 'spec', '--file', path.join(d, 'spec-new.md')).code, 0)
  const again = await drive(state, mockAgent({}))
  assert.equal(again.stop.stop, 'complete', JSON.stringify(again.stop))
  assert.equal(JSON.parse(readFileSync(path.join(state, 'audit', 'state', 'ledger.json'), 'utf8')).spec, next.trim(), '差し替えた仕様が検査の台帳に届く')
})
