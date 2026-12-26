// flow の CLI（init・begin・check）の流れのテスト。前段（triage）の契約を置くので、複数のスキルのファイルを読む tests/ に置く（INV-1）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { CAUSES, MAX_CHECK_REWORK, elementDigests, routeOf, stopOf } from '../.agents/skills/flow/scripts/flow-core.mjs'
import { baseFlow } from '../.agents/skills/flow/scripts/flow-fixture.mjs'
import { answeredByRs, internalRs, questionRs, seedSettleContracts } from './helpers/settle-seed.mjs'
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

test('CLI: init は spec の段の triage（仕様書の単位）の後だけ。要求文書の単位を持つ triage（prd の段）の後は拒む', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state, { docs: ['requirements/a'] })
  const r = run('init', '--state', state)
  assert.equal(r.code, 2)
  assert.match(r.err, /spec の段だけ/)
  assert.equal(readContract(state, KIND.FLOW_STATUS), null)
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

// ---------------- S6b: 裁定の反映・組み直し・lint の範囲（settle の契約を読む） ----------------
// flow は settle の契約を読むだけで書かない（設計「照合の連鎖」。裁定の写しは flow だけを書き換える）。

const rs = internalRs
const rsItem = (id, state = 'verified') => ({ kind: 'resolution', id, state })
const settleFiles = (state) => ['resolutions.json', 'status.json'].map((n) => readFileSync(path.join(state, 'out', 'settle', n), 'utf8'))

// 初稿を閉じて complete にした run。flow（draft）は open O-F1 を出典に持つ S1 を含む。
async function completeRun(t, draft) {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  run('begin', '--state', state)
  const c = run('check', '--state', state, '--result', put(d, 'draft.json', resultOf(draft)))
  assert.equal(c.json.stop, 'complete', JSON.stringify(c.json))
  return { d, state }
}
const draftWithOpen = () => {
  const f = baseFlow()
  f.open = [{ id: 'O-F1', text: '未決', searched: '依頼を読んだ' }]
  el(f, 'S1').source = [{ open: 'O-F1' }]
  return f
}

test('CLI 再計数: settle の裁定が無ければ complete のまま（S4 と同じ）。反映の要らない裁定は digest を記録するだけで波を起こさない', async (t) => {
  const { state } = await completeRun(t, baseFlow())
  assert.equal(run('begin', '--state', state).json.stop, 'complete')
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-T9' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  const before = settleFiles(state)
  const b = run('begin', '--state', state)
  assert.equal(b.json.step, null)
  assert.deepEqual(b.json.recount, { findings: 0, reflect: false })
  assert.equal(readContract(state, KIND.FLOW_STATUS).resolutions_digest, 'rd-1')
  assert.deepEqual(settleFiles(state), before, 'flow は settle の契約を書かない')
})

test('CLI reflect: 閉じた未決を出典に持つ flow は reflect の波に入り、写せば complete に戻る。書き換えた要素だけが rewritten', async (t) => {
  const { d, state } = await completeRun(t, draftWithOpen())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  const before = settleFiles(state)
  const b = run('begin', '--state', state)
  assert.equal(b.json.step, 'flowFramer')
  assert.equal(b.json.purpose, 'reflect')
  assert.deepEqual(b.json.reflect.left, [{ el: 'S1', open: 'O-F1', rulings: ['RS-1'] }])
  assert.deepEqual(b.json.resolutions.map((x) => x.id), ['RS-1'])
  assert.equal(readContract(state, KIND.FLOW_STATUS).phase, 'reflect')
  const after = clone(draftWithOpen())
  after.open = []
  el(after, 'S1').source = [{ decision: 'RS-1' }]
  const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(after)))
  assert.equal(c.code, 0, c.err + JSON.stringify(c.json))
  assert.equal(c.json.stop, 'complete')
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.equal(st.resolutions_digest, 'rd-1')
  assert.deepEqual(st.rewritten, ['S1'])
  assert.equal(run('begin', '--state', state).json.step, null)
  assert.deepEqual(settleFiles(state), before)
})

test('CLI reflect: 写さずに（今の版のまま）返すと閉じない（FLOW_REFLECT_LEFT）。digest も進めず、直しの回数に数え、上限で needs_input', async (t) => {
  const { d, state } = await completeRun(t, draftWithOpen())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  run('begin', '--state', state)
  const unchanged = put(d, 'r.json', resultOf(draftWithOpen()))
  const c = run('check', '--state', state, '--result', unchanged)
  assert.equal(c.code, 0, c.err)
  assert.equal(c.json.findings, 1)
  assert.deepEqual(c.json.routes, [{ code: 'FLOW_REFLECT_LEFT', route: 'framer_only', ids: ['S1'] }])
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.equal(st.resolutions_digest, null)
  assert.equal(st.phase, 'reflect')
  assert.equal(st.check_rework, 1)
  // 次の波は rework（直しの回数が付く）。写さずに返し続けると上限で止まる。
  assert.equal(run('begin', '--state', state).json.purpose, 'rework')
  let last
  for (let i = 0; i < MAX_CHECK_REWORK; i += 1) last = run('check', '--state', state, '--result', unchanged)
  assert.equal(last.json.stop, 'needs_input')
  assert.equal(readContract(state, KIND.FLOW_STATUS).stopped.cause, 'check_rework')
})

test('CLI reflect: 存在しない裁定を出典にした版は FLOW_SOURCE_UNKNOWN で閉じない', async (t) => {
  const { d, state } = await completeRun(t, draftWithOpen())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  run('begin', '--state', state)
  const bad = clone(draftWithOpen())
  bad.open = []
  el(bad, 'S1').source = [{ decision: 'RS-9' }]
  const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(bad)))
  assert.ok(c.json.routes.some((x) => x.code === 'FLOW_SOURCE_UNKNOWN'))
  assert.equal(readContract(state, KIND.FLOW_STATUS).resolutions_digest, null)
})

test('CLI 検証に通っていない裁定（ruled）は出典に使えず、反映の対象にもならない', async (t) => {
  const { state } = await completeRun(t, draftWithOpen())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1', 'ruled')], digest: 'rd-1' })
  assert.equal(run('begin', '--state', state).json.step, null)
  const f = baseFlow()
  el(f, 'S1').source = [{ decision: 'RS-1' }]
  const d2 = tmp(t)
  const state2 = path.join(d2, 'state')
  await seedTriage(state2)
  run('init', '--state', state2)
  run('begin', '--state', state2)
  seedSettleContracts(state2, { resolutions: [rs('RS-1', { open: 'O-T1' })], items: [rsItem('RS-1', 'ruled')] })
  const c = run('check', '--state', state2, '--result', put(d2, 'r.json', resultOf(f)))
  assert.ok(c.json.routes.some((x) => x.code === 'FLOW_SOURCE_UNKNOWN'), '未検証の RS-1 は FLOW_SOURCE_UNKNOWN')
})

test('CLI reframe: 回答を持つ問いの裁定は reframe の波になり、写した後は reflected に入って再び起こさない', async (t) => {
  const { d, state } = await completeRun(t, baseFlow())
  const q = questionRs('RS-2', { open: 'O-T1' }, 'c')
  seedSettleContracts(state, { resolutions: [q], items: [rsItem('RS-2')], digest: 'rd-2' })
  const b = run('begin', '--state', state)
  assert.equal(b.json.purpose, 'reframe')
  assert.deepEqual(b.json.reflect.answers.map((x) => [x.id, x.answer]), [['RS-2', 'c']])
  const after = clone(baseFlow())
  const dd = el(after, 'D1')
  dd.inputs[0].values.push('c')
  dd.branches.push({ value: 'c', next: 'O1' })
  dd.cases.push({ when: [{ name: 'n', value: 'c' }], branch: 'c', source: [{ decision: 'RS-2' }] })
  const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(after)))
  assert.equal(c.json.stop, 'complete', JSON.stringify(c.json))
  const st = readContract(state, KIND.FLOW_STATUS)
  assert.deepEqual(st.reflected, ['RS-2'])
  assert.deepEqual(st.rewritten, ['D1'])
  assert.equal(run('begin', '--state', state).json.step, null)
})

test('CLI lint の範囲: 検証に通った要素（今の版と同じ digest）は lint の通知から外れ、通っていない要素は通知される', async (t) => {
  const f = baseFlow()
  el(f, 'S1').effect = 'reversible'
  const digestOfS1 = elementDigests(f).S1
  for (const verified of [false, true]) {
    const d = tmp(t)
    const state = path.join(d, 'state')
    await seedTriage(state)
    run('init', '--state', state)
    run('begin', '--state', state)
    if (verified) seedSettleContracts(state, { resolutions: [], items: [{ kind: 'element', id: 'S1', state: 'verified', digest: digestOfS1 }], digest: 'rd-0' })
    const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(f)))
    assert.equal(c.code, 0, c.err)
    assert.equal(c.json.stop === 'complete' || c.json.lint === 0, verified, JSON.stringify(c.json))
  }
})

test('flow の elementDigests は settle の digestOf と同じ値（lint の範囲が settle の検証した版と同じ版を指す）', async () => {
  const { digestOf } = await import('../.agents/skills/settle/scripts/settle-core.mjs')
  const f = baseFlow()
  for (const e of f.elements) assert.equal(elementDigests(f)[e.id], digestOf(e), e.id)
})

test('CLI 回答待ちの問い・保持規則は未決を閉じず、出典にもならない。回答が付くと reframe の波になる', async (t) => {
  const { state } = await completeRun(t, draftWithOpen())
  const hold = { id: 'RS-3', about: { open: 'O-F1' }, ruling: 'hold', cycle: 0, hold: { rule: '保留', issue_draft: '', item_ids: ['I1'] } }
  for (const pending of [questionRs('RS-2', { open: 'O-F1' }), hold]) {
    seedSettleContracts(state, { resolutions: [pending], items: [rsItem(pending.id)], digest: `rd-${pending.id}` })
    const b = run('begin', '--state', state)
    assert.equal(b.json.step, null, pending.ruling)
    assert.deepEqual(b.json.recount, { findings: 0, reflect: false })
  }
  seedSettleContracts(state, { resolutions: [questionRs('RS-2', { open: 'O-F1' }, 'c')], items: [rsItem('RS-2')], digest: 'rd-ans' })
  const b = run('begin', '--state', state)
  assert.equal(b.json.purpose, 'reframe')
  assert.deepEqual(b.json.reflect.left, [{ el: 'S1', open: 'O-F1', rulings: ['RS-2'] }])
})

test('CLI reflect → lint: 波の後の lint の直しが閉じた未決の出典に戻しても閉じない（restored で波の版が残る）', async (t) => {
  const { d, state } = await completeRun(t, draftWithOpen())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  run('begin', '--state', state)
  const wave = clone(draftWithOpen())
  wave.open = []
  el(wave, 'S1').source = [{ decision: 'RS-1' }]
  el(wave, 'S1').effect = 'reversible'
  const c1 = run('check', '--state', state, '--result', put(d, 'w.json', resultOf(wave)))
  assert.equal(c1.json.findings, 0, JSON.stringify(c1.json))
  assert.equal(c1.json.lint, 1)
  assert.equal(c1.json.stop, null)
  assert.equal(readContract(state, KIND.FLOW_STATUS).phase, 'lint')
  assert.equal(run('begin', '--state', state).json.purpose, 'lint')
  const back = clone(wave)
  back.open = draftWithOpen().open
  el(back, 'S1').source = [{ open: 'O-F1' }]
  const c2 = run('check', '--state', state, '--result', put(d, 'l.json', resultOf(back)))
  assert.equal(c2.json.restored, true, JSON.stringify(c2.json))
  assert.deepEqual(el(readContract(state, KIND.FLOW), 'S1').source, [{ decision: 'RS-1' }], '波の版が残る')
})

// 新しい仕様の flow は、init の時点に残っていた settle（前の PRD の段・前の仕様の run）の裁定を出典にも再計数にも使わない。
test('CLI: init の前から残る SETTLE_* は読まない。init の後に始まった settle（別の run）だけを再計数する', async (t) => {
  const { openLedger } = await import('../.agents/skills/ledger/scripts/api.mjs')
  const SETTLE = new URL('../.agents/skills/settle/scripts/settle-cli.mjs', import.meta.url).href
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-old' })
  assert.equal(run('init', '--state', state).code, 0)
  const b = run('begin', '--state', state)
  assert.equal(b.json.purpose, 'draft')
  assert.deepEqual(b.json.resolutions, [])
  // 古い RS-1 を出典にした初稿は出典の不明として落ちる（閉じた未決にも数えない）。
  const cited = clone(draftWithOpen())
  cited.open = []
  el(cited, 'S1').source = [{ decision: 'RS-1' }]
  const c = run('check', '--state', state, '--result', put(d, 'bad.json', resultOf(cited)))
  assert.notEqual(c.json.stop, 'complete', JSON.stringify(c.json))
  // 未決を残した初稿で閉じる。古い settle は残ったままでも再計数しない。
  const { state: s2, d: d2 } = { state, d }
  run('init', '--state', s2)
  run('begin', '--state', s2)
  assert.equal(run('check', '--state', s2, '--result', put(d2, 'ok.json', resultOf(draftWithOpen()))).json.stop, 'complete')
  const again = run('begin', '--state', s2)
  assert.equal(again.json.step, null)
  assert.equal(again.json.recount, undefined)
  assert.equal(readContract(s2, KIND.FLOW_STATUS).resolutions_digest, null)
  // init の後の settle（run が違う）が同じ ID の RS-1 を書けば、それは今の裁定として reflect の波になる。
  seedSettleContracts(s2, { resolutions: [rs('RS-1', { open: 'O-F1' })], items: [rsItem('RS-1')], digest: 'rd-new' })
  const S = openLedger(SETTLE, s2)
  S.writeContract('status.json', { ...readContract(s2, KIND.SETTLE_STATUS), run: 'fresh' })
  const fresh = run('begin', '--state', s2)
  assert.equal(fresh.json.purpose, 'reflect', JSON.stringify(fresh.json))
})

// ---------------- 引用の照合（loom-p10-366 の設計 §1） ----------------

test('CLI check: 依頼文に無い { input } は FLOW_INPUT_QUOTE（framer_only）で差し戻し、直せば complete', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  run('init', '--state', state)
  const bad = clone(baseFlow())
  el(bad, 'S1').source = [{ input: '依頼に無い文' }]
  const c = run('check', '--state', state, '--result', put(d, 'r.json', resultOf(bad)))
  assert.equal(c.code, 0, c.err)
  assert.deepEqual(c.json.routes, [{ code: 'FLOW_INPUT_QUOTE', route: 'framer_only', ids: ['S1'] }])
  assert.equal(readContract(state, KIND.FLOW), null)
  assert.match(JSON.stringify(run('begin', '--state', state).json.findings), /依頼に無い文/)
  assert.equal(run('check', '--state', state, '--result', put(d, 'r2.json', resultOf(baseFlow()))).json.stop, 'complete')
})

test('CLI begin: flowFramer に、照合元の一覧（依頼文の path を含む）と、goal から引ける文を渡す', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  await seedTriage(state)
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify({
    schema: 1, text: '目標', version: 'gv1', criteria: [], constraints: [], unmet: [], sources: { request: '/r.md', decisions: null, spec: null },
    goal: [{ id: 'G1', text: '成果の言い換え', cites: [{ source: 'request', quote: '引用した文' }] }], decisions: [{ id: 'D1', text: '会話で決めた文', cites: [] }],
  }))
  run('init', '--state', state)
  const b = run('begin', '--state', state).json
  assert.ok(b.sources?.some((x) => x.kind === 'request' && x.path === `${state}.request.md`), JSON.stringify(b.sources))
  assert.deepEqual([...b.goal_quotes].sort(), ['会話で決めた文', '引用した文'].sort())
})

test('CLI check: triage の後に固定の文書が変わっていれば拒み（2）、直しの回数に数えない。元に戻せば閉じる', async (t) => {
  const d = tmp(t)
  const state = path.join(d, 'state')
  const base = path.join(d, 'base.md')
  writeFileSync(base, '固定の文書')
  await seedTriage(state, { sources: [{ kind: 'fixed', key: 'requirements/base', path: base, sha256: createHash('sha256').update('固定の文書').digest('hex') }] })
  run('init', '--state', state)
  writeFileSync(base, '書き換えた文書')
  const f = put(d, 'r.json', resultOf(baseFlow()))
  const c = run('check', '--state', state, '--result', f)
  assert.equal(c.code, 2, '固定の文書の変化を拒まない')
  assert.ok(c.err.includes(base), c.err)
  assert.equal(readContract(state, KIND.FLOW_STATUS).check_rework, 0)
  assert.equal(readContract(state, KIND.FLOW), null)
  writeFileSync(base, '固定の文書')
  assert.equal(run('check', '--state', state, '--result', f).json.stop, 'complete')
})

// 正しい引用の flow の再計数が今と同じことは、上の「CLI 再計数」が照らす。ここは、再計数も照合元を読むことを見る。
test('CLI 再計数: settle の後に入力の文書が変わっていれば、begin は拒む（2）', async (t) => {
  const { state } = await completeRun(t, baseFlow())
  seedSettleContracts(state, { resolutions: [rs('RS-1', { open: 'O-T9' })], items: [rsItem('RS-1')], digest: 'rd-1' })
  writeFileSync(`${state}.request.md`, '書き換えた依頼文')
  assert.equal(run('begin', '--state', state).code, 2)
})

// ---------------- 回答を持つ裁定の反映（loom-p10-366 の設計 §3 の条件 5） ----------------

test('CLI reframe: 自由記述の回答を当てはめた裁定も、その未決を引く要素が無くても 1 度だけ組み直しの波になる', async (t) => {
  const { d, state } = await completeRun(t, baseFlow())
  const answered = { ...answeredByRs('RS-1', { open: 'O-T1' }, '30 日'), answer: '30 日。ただし管理職は 60 日' }
  seedSettleContracts(state, { resolutions: [answered], items: [rsItem('RS-1')], digest: 'rd-1' })
  const b = run('begin', '--state', state).json
  assert.equal(b.purpose, 'reframe', JSON.stringify(b))
  assert.deepEqual(b.reflect.answers.map((x) => [x.id, x.value, x.answer]), [['RS-1', '30 日', '30 日。ただし管理職は 60 日']])
  const after = clone(baseFlow())
  el(after, 'S1').source = [{ decision: 'RS-1' }]
  assert.equal(run('check', '--state', state, '--result', put(d, 'r.json', resultOf(after))).json.stop, 'complete')
  assert.deepEqual(readContract(state, KIND.FLOW_STATUS).reflected, ['RS-1'])
  assert.equal(run('begin', '--state', state).json.step, null)
})
