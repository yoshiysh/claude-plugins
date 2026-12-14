// selector.mjs（旧 prd-spec の goal_selector.py の移し先）の契約: 在庫（telemetry の記録、1 run 1 件）から規則 R2・R4・R5 で候補を選ぶ。
// 在庫は record を通さず記録の JSON を直に置く（欠測と型が契約外の値を作るため）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PURPOSE_REFS, RULES, main, select } from './selector.mjs'
import { putJson, tmp, useEnv } from './test-harness.mjs'

const run = (...argv) => { const r = main(argv); return { code: r.code, ...r.output } }

function env(t) {
  const d = tmp(t)
  const tel = path.join(d, 'telemetry')
  const goals = path.join(d, 'kaizen', 'goals')
  useEnv(t, 'SKILL_TELEMETRY_DIR', tel)
  useEnv(t, 'SKILL_KAIZEN_DIR', path.join(d, 'kaizen'))
  // fields の値が undefined の欄は記録に置かない（不在の欠測）。
  const rec = (label, fields = {}, skill = 'author') => putJson(tel, `${skill}/${label}.json`, { label, variant: '', input_ref: 'in', state: '/s', stop_reason: null, agent_count: 1, ...fields })
  const goalFile = (id) => path.join(goals, `${id}.json`)
  const snapshot = () => Object.fromEntries(readdirSync(goals).sort().map((f) => [f, readFileSync(path.join(goals, f))]))
  return { d, tel, goals, rec, goalFile, snapshot, readGoal: (id) => JSON.parse(readFileSync(goalFile(id), 'utf8')) }
}

const rule = (id) => RULES.find((r) => r.id === id)

test('PURPOSE_REFS と RULES: 対象は author だけ、規則は R2・R4・R5 の 3 つで、各 field は telemetry の欄', () => {
  assert.deepEqual(PURPOSE_REFS, { author: '文書生成の崩れ方を、書き手の注意ではなく構造で止める' })
  assert.deepEqual(RULES.map(({ id, field }) => ({ id, field })), [
    { id: 'R2', field: 'status' },
    { id: 'R4', field: 'integrity_count' },
    { id: 'R5', field: 'undeclared_count' },
  ])
})

test('R2: blocked・limit・needs_input で当たり、complete で当たらない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  e.rec('b', { status: 'complete' })
  e.rec('c', { status: 'limit' })
  e.rec('d', { status: 'needs_input' })
  const r2 = select('author').find((g) => g.rule === 'R2')
  assert.deepEqual(r2.trace.runs, ['a', 'c', 'd'])
  assert.deepEqual(r2.trace.present_runs, ['a', 'b', 'c', 'd'])
  assert.deepEqual([r2.score.frequency, r2.score.value], [4, 5.33])
})

test('select: 候補の形・frequency（半分は切り上げ）・value（小数 2 桁）・並び（value の降順）', (t) => {
  const e = env(t)
  // integrity_count: 8 run 中 3 run が 1 以上 → frequency = floor(1 + 4*3/8 + 0.5) = 3、value = 5*3/3 = 5
  // status: 3 run が present（他は null）で 1 run が blocked → frequency = floor(1 + 4/3 + 0.5) = 2、value = round(4*2/3, 2) = 2.67
  // undeclared_count: present 1 run で hit 0 → 候補を出さない
  const rows = [
    ['r1', { status: 'blocked', integrity_count: 1, undeclared_count: 0 }],
    ['r2', { status: 'complete', integrity_count: 2, undeclared_count: null }],
    ['r3', { status: 'complete', integrity_count: 1, undeclared_count: null }],
    ...['r4', 'r5', 'r6', 'r7', 'r8'].map((l) => [l, { status: null, integrity_count: 0, undeclared_count: null }]),
  ]
  for (const [label, fields] of rows) e.rec(label, fields)
  const goals = select('author')
  assert.deepEqual(goals.map((g) => g.id), ['author-R4', 'author-R2'])
  assert.deepEqual(goals[0], {
    id: 'author-R4', skill: 'author', rule: 'R4',
    statement: `author の run で ${rule('R4').symptom}（integrity_count 該当 3/8 run）`,
    trace: { runs: ['r1', 'r2', 'r3'], present_runs: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'], field: 'integrity_count', purpose_ref: PURPOSE_REFS.author },
    score: { impact: 5, impact_why: rule('R4').impact_why, frequency: 3, cost: 3, cost_why: rule('R4').cost_why, value: 5 },
    status: 'pending',
  })
  const r2 = goals[1]
  assert.equal(r2.statement, `author の run で ${rule('R2').symptom}（status 該当 1/3 run）`)
  assert.deepEqual(r2.trace, { runs: ['r1'], present_runs: ['r1', 'r2', 'r3'], field: 'status', purpose_ref: PURPOSE_REFS.author })
  assert.deepEqual([r2.score.impact, r2.score.frequency, r2.score.cost, r2.score.value], [4, 2, 3, 2.67])
  assert.equal(r2.status, 'pending')
})

test('select: 欠測（null・欄の不在）の run は present に数えない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'complete', integrity_count: null })
  e.rec('b', { status: 'complete', integrity_count: 1 })
  e.rec('c', { status: 'complete' })
  const r4 = select('author').find((g) => g.rule === 'R4')
  assert.deepEqual(r4.trace.present_runs, ['b'])
  assert.deepEqual(r4.trace.runs, ['b'])
})

test('select: 型が契約外の値（int の欄の bool、string の欄の数値）は present に数えない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked', integrity_count: true })
  e.rec('b', { status: 1, integrity_count: 2 })
  e.rec('c', { status: 'complete', integrity_count: 0 })
  const goals = select('author')
  const r4 = goals.find((g) => g.rule === 'R4')
  assert.deepEqual(r4.trace.present_runs, ['b', 'c'])
  assert.deepEqual(r4.trace.runs, ['b'])
  const r2 = goals.find((g) => g.rule === 'R2')
  assert.deepEqual(r2.trace.present_runs, ['a', 'c'])
  assert.deepEqual(r2.trace.runs, ['a'])
})

test('select: 読めない JSON の記録は飛ばす', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  writeFileSync(path.join(e.tel, 'author', 'broken.json'), '{ "label": "broken", "status": ')
  const r2 = select('author').find((g) => g.rule === 'R2')
  assert.deepEqual(r2.trace.runs, ['a'])
})

test('select の CLI: 同じ在庫で 2 回 select しても goals のディレクトリは byte 同一', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked', integrity_count: 0, undeclared_count: 2 })
  e.rec('b', { status: 'complete', integrity_count: 1, undeclared_count: 0 })
  const first = run('select', '--skill', 'author')
  assert.equal(first.code, 0, JSON.stringify(first))
  const before = e.snapshot()
  assert.deepEqual(Object.keys(before), ['author-R2.json', 'author-R4.json', 'author-R5.json'])
  assert.equal(run('select', '--skill', 'author').code, 0)
  assert.deepEqual(e.snapshot(), before)
})

test('select の CLI: pending は在庫の変化で書き換わり、裁定済みは上書きしない（表示は保存済み、statement が変われば stale）', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked', integrity_count: 1 })
  assert.equal(run('select', '--skill', 'author').code, 0)
  assert.equal(run('decide', '--goal', 'author-R2', '--status', 'rejected', '--reason', '仕様として受容').code, 0)
  const decided = readFileSync(e.goalFile('author-R2'))
  e.rec('b', { status: 'limit', integrity_count: 0 })
  const r = run('select', '--skill', 'author')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.deepEqual(readFileSync(e.goalFile('author-R2')), decided)
  assert.match(e.readGoal('author-R4').statement, /該当 1\/2 run/)
  const shown = Object.fromEntries(r.goals.map((g) => [g.id, g]))
  assert.equal(shown['author-R2'].status, 'rejected')
  assert.equal(shown['author-R2'].reason, '仕様として受容')
  assert.equal(shown['author-R2'].stale, true)
  assert.equal(shown['author-R4'].status, 'pending')
  assert.notEqual(shown['author-R4'].stale, true)
})

test('select の CLI: 在庫が変わらなければ裁定済みの表示は stale にならない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  assert.equal(run('select', '--skill', 'author').code, 0)
  assert.equal(run('decide', '--goal', 'author-R2', '--status', 'done', '--reason', 'x').code, 0)
  const r = run('select', '--skill', 'author')
  const r2 = r.goals.find((g) => g.id === 'author-R2')
  assert.equal(r2.status, 'done')
  assert.notEqual(r2.stale, true)
  assert.ok(r2.statement.startsWith(`author の run で ${rule('R2').symptom}`))
})

test('decide: pending に status・decided_at・reason を書く', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  run('select', '--skill', 'author')
  const r = run('decide', '--goal', 'author-R2', '--status', 'approved', '--reason', '直す')
  assert.equal(r.code, 0, JSON.stringify(r))
  const g = e.readGoal('author-R2')
  assert.equal(g.status, 'approved')
  assert.equal(g.reason, '直す')
  assert.match(g.decided_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.ok(!Number.isNaN(Date.parse(g.decided_at)))
})

test('decide: 裁定済みへの decide は --force なしで code 2、--force で書き換わる', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  run('select', '--skill', 'author')
  assert.equal(run('decide', '--goal', 'author-R2', '--status', 'rejected', '--reason', 'x').code, 0)
  const before = readFileSync(e.goalFile('author-R2'))
  const again = run('decide', '--goal', 'author-R2', '--status', 'approved', '--reason', 'y')
  assert.equal(again.code, 2)
  assert.equal(again.ok, false)
  assert.deepEqual(readFileSync(e.goalFile('author-R2')), before)
  assert.equal(run('decide', '--goal', 'author-R2', '--status', 'approved', '--reason', 'y', '--force').code, 0)
  assert.deepEqual([e.readGoal('author-R2').status, e.readGoal('author-R2').reason], ['approved', 'y'])
})

test('select の CLI: 知らない引数は code 2 で goals を書かない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' })
  const r = run('select', '--skill', 'author', '--bogus', 'x')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
  assert.ok(!existsSync(e.goals) || readdirSync(e.goals).length === 0)
})

test('decide: 候補が無ければ code 2', (t) => {
  env(t)
  const r = run('decide', '--goal', 'author-R9', '--status', 'done', '--reason', 'x')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
})

test('list: goals の全件をファイル名の順に返す', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked', integrity_count: 1, undeclared_count: 1 })
  run('select', '--skill', 'author')
  run('decide', '--goal', 'author-R4', '--status', 'done', '--reason', 'x')
  const r = run('list')
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.ok, true)
  assert.deepEqual(r.goals.map((g) => g.id), ['author-R2', 'author-R4', 'author-R5'])
  assert.deepEqual(r.goals[1], e.readGoal('author-R4'))
})

test('未登録の skill: select は例外、CLI は code 2 で goals に何も書かない', (t) => {
  const e = env(t)
  e.rec('a', { status: 'blocked' }, 'unknown-skill')
  assert.throws(() => select('unknown-skill'))
  const r = run('select', '--skill', 'unknown-skill')
  assert.equal(r.code, 2)
  assert.equal(r.ok, false)
  assert.ok(!existsSync(e.goals) || readdirSync(e.goals).length === 0)
})
