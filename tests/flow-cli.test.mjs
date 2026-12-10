// flow の CLI（init・begin・check）の流れのテスト。前段（triage）の契約を置くので、複数のスキルのファイルを読む tests/ に置く（INV-1）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { CAUSES, MAX_CHECK_REWORK, routeOf, stopOf } from '../.agents/skills/flow/scripts/flow-core.mjs'
import { baseFlow } from '../.agents/skills/flow/scripts/flow-fixture.mjs'
import { seedTriageContracts } from './helpers/flow-triage-seed.mjs'

const CLI = path.resolve(import.meta.dirname, '../.agents/skills/flow/scripts/flow-cli.mjs')
const clone = (v) => JSON.parse(JSON.stringify(v))
const el = (f, id) => f.elements.find((e) => e.id === id)
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, err: r.stderr, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null }
}

function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'flow-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const seedTriage = (state, o) => seedTriageContracts(state, o)
const resultOf = (flow) => ({ kinds: flow.kinds, closure: flow.closure, elements: flow.elements, open: flow.open })
const put = (dir, name, v) => { const p = path.join(dir, name); writeFileSync(p, JSON.stringify(v)); return p }

test('CLI: init は triage が complete でなければ拒む。complete なら FLOW_STATUS を作る', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  assert.equal(run('init', '--state', state).code, 2)
  await seedTriage(state, { complete: false })
  assert.equal(run('init', '--state', state).code, 2)
  await seedTriage(state)
  const r = run('init', '--state', state)
  assert.equal(r.code, 0, r.err)
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.equal(st.stopped, null)
  assert.equal(st.check_rework, 0)
})

test('CLI: 初稿 → check で閉じれば FLOW を書いて complete。FLOW は 1 つの契約として読める', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const b = run('begin', '--state', state)
  assert.equal(b.code, 0, b.err)
  assert.equal(b.json.step, 'flowFramer')
  assert.equal(b.json.purpose, 'draft')
  const f = put(d, 'r.json', resultOf(baseFlow()))
  const c = run('check', '--state', state, '--result', f)
  assert.equal(c.code, 0, c.err + JSON.stringify(c.json))
  assert.equal(c.json.findings, 0)
  assert.equal(c.json.stop, 'complete')
  const flow = readContract(state, KIND.FLOW)
  assert.equal(flow.elements.length, 4)
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.deepEqual(st.rewritten, ['D1', 'I1', 'O1', 'S1'])
  assert.match(st.flow_digest, /^[0-9a-f]{64}$/)
  assert.equal(run('begin', '--state', state).json.step, null)
})

test('CLI: 検査落ちは符号ごとの行き先を返し、波の入力に指摘と今の版を載せる。上限 3 回で needs_input（check_rework）', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const bad = baseFlow()
  delete el(bad, 'S1').source
  const f = put(d, 'r.json', resultOf(bad))
  for (let n = 1; n <= MAX_CHECK_REWORK; n++) {
    run('begin', '--state', state)
    const c = run('check', '--state', state, '--result', f)
    assert.equal(c.json.findings, 1)
    assert.deepEqual(c.json.routes, [{ code: 'FLOW_NOSOURCE', route: 'framer_only', ids: ['S1'] }])
    assert.equal(c.json.stop, null)
  }
  const again = run('begin', '--state', state)
  assert.equal(again.json.purpose, 'rework')
  assert.equal(again.json.findings.length, 1)
  assert.equal(again.json.flow.elements.length, 4)
  const over = run('check', '--state', state, '--result', f)
  assert.equal(over.json.stop, 'needs_input')
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.equal(st.stopped.cause, 'check_rework')
  assert.equal(CAUSES.check_rework.resumable, false)
  assert.equal(readContract(state, KIND.FLOW), null)
  assert.equal(run('check', '--state', state, '--result', f).code, 2)
})

test('停止の組み立て: 表に無い符号は直しの回数によらず unknown_code で止まる。上限超えは check_rework。再開できない', () => {
  const u = stopOf({ FLOW_FUTURE: ['x'] }, 1, 1)
  assert.equal(u.stop, 'needs_input')
  assert.equal(u.cause, 'unknown_code')
  assert.match(u.reasons[0], /FLOW_FUTURE/)
  assert.equal(stopOf({ FLOW_NOSOURCE: ['x'] }, MAX_CHECK_REWORK, 1), null)
  assert.equal(stopOf({ FLOW_NOSOURCE: ['x'] }, MAX_CHECK_REWORK + 1, 1).cause, 'check_rework')
  assert.equal(routeOf('FLOW_FUTURE'), 'unknown')
  assert.ok(Object.keys(CAUSES).every((k) => CAUSES[k].resumable === false))
})

test('CLI: 形の誤り（スキーマに合わない結果）は FLOW_SHAPE の検査落ちとして差し戻し、何も契約に書かない', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const bad = resultOf(baseFlow())
  bad.elements[0].extra = 1
  const c = run('check', '--state', state, '--result', put(d, 'r.json', bad))
  assert.equal(c.code, 0)
  assert.ok(c.json.codes.FLOW_SHAPE)
  assert.equal(readContract(state, KIND.FLOW), null)
})

test('CLI: begin が返す result のパスに書いて check に渡せる（stateDir の中）。結果が JSON でなければ拒む', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const b = run('begin', '--state', state)
  assert.equal(b.json.step, 'flowFramer')
  writeFileSync(b.json.result, JSON.stringify(resultOf(baseFlow())))
  const ok = run('check', '--state', state, '--result', b.json.result)
  assert.equal(ok.code, 0, ok.err)
  writeFileSync(path.join(d, 'bad.json'), '{')
  assert.equal(run('check', '--state', state, '--result', path.join(d, 'bad.json')).code, 2)
  assert.equal(run('nope', '--state', state).code, 2)
})

test('CLI: lint の通知は 1 回だけ差し戻す。差し戻しで閉じなくなれば控えに戻して restored を立てる', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const lintFlow = baseFlow()
  el(lintFlow, 'S1').effect = 'reversible'
  const c1 = run('check', '--state', state, '--result', put(d, 'r1.json', resultOf(lintFlow)))
  assert.equal(c1.json.findings, 0)
  assert.equal(c1.json.stop, null)
  assert.equal(c1.json.lint, 1)
  assert.equal(readContract(state, KIND.FLOW).elements.length, 4)
  const b = run('begin', '--state', state)
  assert.equal(b.json.purpose, 'lint')
  assert.equal(b.json.lint.length, 1)
  const broken = clone(lintFlow)
  delete el(broken, 'S1').source
  const c2 = run('check', '--state', state, '--result', put(d, 'r2.json', resultOf(broken)))
  assert.equal(c2.json.stop, 'complete')
  assert.equal(c2.json.restored, true)
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.equal(st.restored, true)
  assert.equal(st.notices.length >= 1, true)
  assert.equal(el(readContract(state, KIND.FLOW), 'S1').source.length, 1, '差し戻しの前の版に戻っている')
})

test('CLI: lint の差し戻しが閉じて lint が残っても止めない（通知だけ）', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const lintFlow = baseFlow()
  el(lintFlow, 'S1').effect = 'reversible'
  run('check', '--state', state, '--result', put(d, 'r1.json', resultOf(lintFlow)))
  run('begin', '--state', state)
  const c = run('check', '--state', state, '--result', put(d, 'r2.json', resultOf(lintFlow)))
  assert.equal(c.json.stop, 'complete')
  assert.equal(c.json.restored, false)
  assert.equal(readContract(state, KIND.FLOW_STATUS).notices.length, 1)
})

test('CLI: FLOW を読む側が使う契約の欄（kinds・closure・elements・open）を FLOW が持つ', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const f = baseFlow()
  f.open = [{ id: 'O-F1', text: '未決', searched: '読んだ' }]
  el(f, 'S1').source = [{ open: 'O-F1' }]
  const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(f)))
  assert.equal(c.json.findings, 0, JSON.stringify(c.json))
  assert.deepEqual(Object.keys(readContract(state, KIND.FLOW)).sort(), ['closure', 'elements', 'kinds', 'open', 'schema'])
  const bad = clone(f)
  bad.open[0].id = 'O-T1'
  assert.equal(run('check', '--state', state, '--result', put(d, 'r2.json', resultOf(bad))).code, 2)
  assert.match(readFileSync(path.join(path.dirname(CLI), '../SKILL.md'), 'utf8'), /^name: flow$/m)
})
