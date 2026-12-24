// 依頼原文の分類（--parts）と playbook の索引を、loom の CLI と本物の goal の CLI で確かめる（Issue #415 の条件 5・7・9）。
// 分類そのものの検査は goal のスキルのテスト（goal/scripts/parts.test.mjs）が持つ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { cli as goalCli, drive as goalDrive, fakeAgent, kindsAll } from '../plugins/loom/skills/goal/scripts/test-harness.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import * as playbooks from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { putGoalRequest } from './helpers/goal-inputs.mjs'
import { fixtureRepo, put } from './helpers/loom-review.mjs'
import { expandTodo, setup } from './helpers/loom-run.mjs'

const loom = (...argv) => { const r = loomMain(argv); return { code: r.code, ...r.output } }
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r }
const denied = (r, re) => {
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.match(r.error, re)
}

const BG = '今は担当者が毎月の売上を手で集計している。'
const OUT = '売上を月ごとに集計する関数を作ってほしい。'
const INS = '作業は router を使って試走しながら進める。'
const PARTS = [{ role: 'background', quote: BG }, { role: 'outcome', quote: OUT }, { role: 'instruction', quote: INS }]

function board(t) {
  const s = fixtureRepo(t, { 'app.mjs': 'export const sum = 1\n' })
  return Object.assign(s, {
    request: put(s.dir, 'docs/request.md', `${BG}\n${OUT}\n${INS}\n`),
    goal: put(s.dir, 'docs/goal.md', `- G1: 月ごとの集計ができる 〔request: ${OUT}〕\n`),
    parts: put(s.dir, 'docs/parts.json', { parts: PARTS }),
    target: path.join(s.repo, 'app.mjs'),
  })
}
const init = (s, ...args) => loom('init', '--state', s.state, '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...args)

// ---------------- init の --parts ----------------

for (const { id } of playbooks.PLAYBOOKS) test(`init --playbook ${id}: --parts が無いか読めなければ拒んで台帳を作らず、渡せば goal を呼ぶ返り値の args.parts に載る`, (t) => {
  const s = board(t)
  const argv = ['--playbook', id, ...(id === 'review' ? ['--target', s.target] : [])]
  denied(init(s, ...argv), /--parts/)
  denied(init(s, ...argv, '--parts', path.join(s.dir, 'none.json')), /none\.json/)
  assert.equal(readContract(s.state, KIND.LOOM_STATUS), null)
  assert.equal(loom('status', '--state', s.state).code, 2)
  ok(init(s, ...argv, '--parts', s.parts))
  const n = ok(loom('next', '--state', s.state))
  assert.deepEqual([n.skill, n.command, n.args.parts, n.args.request], ['goal', 'init', s.parts, s.request])
})

for (const [mode, extra] of [['create', () => []], ['update', (s) => ['--target', s.target]], ['review', (s) => ['--target', s.target]], ['plan', () => ['--issue-repo', 'o/n']]]) {
  test(`条件 5: init --mode ${mode} は --parts を拒んで台帳を作らず、無ければ今と同じ引数で goal を呼ぶ`, (t) => {
    const s = board(t)
    denied(init(s, '--mode', mode, ...extra(s), '--parts', s.parts), /--parts/)
    assert.equal(readContract(s.state, KIND.LOOM_STATUS), null)
    ok(init(s, '--mode', mode, ...extra(s)))
    const n = ok(loom('next', '--state', s.state))
    assert.deepEqual([n.skill, n.command, Object.keys(n.args).sort()], ['goal', 'init', ['goal', 'repo', 'request', ...(extra(s).includes('--target') ? ['targets'] : [])]])
  })
}

// ---------------- expand-todo ----------------

test('expand-todo: request.json が無いか goal_version が今の goal と違えば、新しい stateDir で始めるよう返して todo を作らず、合えば展開する', (t) => {
  const s = setup(t, { expand: false })
  const refused = () => {
    const { code, output } = expandTodo(s)
    denied({ code, ...output }, /stateDir/)
    assert.equal(readTodo(s.state), null)
  }
  rmSync(path.join(s.state, 'out/goal/request.json'))
  refused()
  putGoalRequest(s.state, s.request, { version: 'gv0' })
  refused()
  putGoalRequest(s.state, s.request)
  const { code, output } = expandTodo(s)
  ok({ code, ...output })
  assert.equal(readTodo(s.state).run, 1)
})

const J = { chosen: '背景のまま扱う', rejected: ['成果に加える', '利用者へ返す'], grounds: ['利用者が今回は要らないと言った'], assumptions: ['手の集計は当面続く'], impact: '手の集計が残る' }
const judgedOf = (id, outcome, judgment) => ({ id, outcome, quotes: [{ source: 'request', quote: '機能 A を実装する。' }], parts: ['P1'], judgment })
const finish = (s) => ok(loom('record-hand', '--state', s.state, '--cancel', '--reason', '確認のため終える')).report.disclosures
// 成果の行がちょうど 1 つあり、判断の 5 つの欄の値を全て持つ。
function assertDisclosed(lines, outcome, j) {
  const found = lines.filter((l) => l.includes(outcome))
  assert.equal(found.length, 1, JSON.stringify(lines))
  assert.ok(!found[0].includes('\n'))
  for (const v of [j.chosen, ...j.rejected, ...j.grounds, ...j.assumptions, j.impact]) assert.ok(found[0].includes(v), `「${v}」が無い: ${found[0]}`)
}

test('expand-todo: judged の判断を、全ての欄を持つ 1 件 1 行で報告の開示に出し、展開し直しても台帳の notes に重ねない', (t) => {
  const s = setup(t, { expand: false })
  const other = { ...J, chosen: '実行指示のまま扱う' }
  putGoalRequest(s.state, s.request, { judged: [judgedOf('O1', '手作業の集計をなくす', J), judgedOf('O2', '試走ができる', other)] })
  for (let i = 0; i < 2; i++) {
    assert.equal(expandTodo(s).code, 0)
    const lines = finish(s)
    assertDisclosed(lines, '手作業の集計をなくす', J)
    assertDisclosed(lines, '試走ができる', other)
    // 報告は同じ行を 1 つにまとめるので、重なりは台帳の notes で見る。
    const { notes } = JSON.parse(readFileSync(path.join(s.state, 'loom/ledger.json'), 'utf8'))
    assertDisclosed(notes, '手作業の集計をなくす', J)
    assertDisclosed(notes, '試走ができる', other)
  }
})

// ---------------- 索引（条件 9） ----------------

test('条件 9: playbookIndex は渡した data から導き、1 つ足すと索引に現れる', () => {
  const { PLAYBOOKS, playbookIndex } = playbooks
  const row = ({ id, when, stages }) => ({ id, when, stages })
  assert.deepEqual(playbookIndex(), PLAYBOOKS.map(row))
  const added = { id: 'document', stages: ['prd', 'spec'], when: '文書だけを作る' }
  assert.deepEqual(playbookIndex([...PLAYBOOKS, added]), [...PLAYBOOKS.map(row), added])
})

test('条件 9: loom-cli playbooks は --state 無しで PLAYBOOKS の id・when・stages を返す', () => {
  const { code, ...out } = loom('playbooks')
  assert.deepEqual([code, out], [0, { ok: true, playbooks: playbooks.PLAYBOOKS.map(({ id, when, stages }) => ({ id, when, stages: [...stages] })) }])
})

// ---------------- 本物の goal の CLI との通し ----------------

// loom の next が返した goal の引数を、goal の init の旗にする。
const goalInit = (s, args) => goalCli('init', '--state', s.state, ...Object.entries(args).flatMap(([k, v]) => [`--${k}`, v]))
const OUTCOMES = [{ outcome: '月ごとの集計', quotes: [{ source: 'request', quote: OUT }], items: ['G1'] }]

test('条件 7 の通し: 実行指示を含む依頼が、照合役の指摘への判断を経て init から expand-todo まで進み、判断が報告に出る', async (t) => {
  const s = board(t)
  ok(init(s, '--playbook', 'create', '--parts', s.parts))
  ok(goalInit(s, ok(loom('next', '--state', s.state)).args))
  const found = { outcome: '手作業の集計をなくす', quotes: [{ source: 'request', quote: BG }], items: [] }
  const { stop } = await goalDrive(s.state, fakeAgent((q) => ({ outcomes: [...OUTCOMES, found], kinds: kindsAll(q) })), { out: s.dir })
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  denied(loom('expand-todo', '--state', s.state), /goal/)
  ok(goalCli('answer', '--state', s.state, '--id', stop.questions[0].id, '--judgment', JSON.stringify(J)))
  assert.equal(goalCli('next', '--state', s.state).stop, 'complete')
  assert.ok(!JSON.stringify(readContract(s.state, KIND.GOAL)).includes(INS))
  assert.equal(ok(loom('next', '--state', s.state)).action, 'expand_todo')
  ok(loom('expand-todo', '--state', s.state))
  assert.equal(ok(loom('next', '--state', s.state)).action, 'hand')
  assertDisclosed(finish(s), found.outcome, J)
})

test('分類せずに固定した goal は request.json を書かず、playbook の run では todo を展開できない', async (t) => {
  const s = board(t)
  ok(init(s, '--playbook', 'create', '--parts', s.parts))
  const { parts, ...args } = ok(loom('next', '--state', s.state)).args
  assert.equal(parts, s.parts)
  ok(goalInit(s, args))
  const { stop } = await goalDrive(s.state, fakeAgent((q) => ({ outcomes: OUTCOMES, kinds: kindsAll(q) })), { out: s.dir })
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  denied(loom('expand-todo', '--state', s.state), /stateDir/)
})

test('--parts 無しの goal は out/goal/request.json を作らない（今のコードでも通る）', async (t) => {
  const s = board(t)
  ok(goalInit(s, { repo: s.repo, request: s.request, goal: s.goal }))
  const { stop } = await goalDrive(s.state, fakeAgent((q) => ({ outcomes: OUTCOMES, kinds: kindsAll(q) })), { out: s.dir })
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(['goal.json', 'request.json'].map((f) => existsSync(path.join(s.state, 'out/goal', f))), [true, false])
})
