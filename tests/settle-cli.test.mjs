// settle の CLI（init・begin・ingest・absorb）の流れと停止規則の fixture のテスト。前段（triage・flow）と probe の契約を置くので、
// 複数のスキルのファイルを読む tests/ に置く（INV-1）。停止規則は設計文書「停止規則」の表と、モデル（tests/formal/prd-spec-split/Design.tla）の変異に対応する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { standingOf } from '../.agents/skills/draft/scripts/draft-core.mjs'
import { elementDigests } from '../.agents/skills/flow/scripts/flow-core.mjs'
import { baseFlow } from '../.agents/skills/flow/scripts/flow-fixture.mjs'
import { canonicalJson, sha256 } from '../.agents/skills/settle/scripts/settle-core.mjs'
import { seedTriageContracts } from './helpers/flow-triage-seed.mjs'
import { seedProbeAnswer, seedSettleInputs } from './helpers/settle-seed.mjs'

const CLI = path.resolve(import.meta.dirname, '../.agents/skills/settle/scripts/settle-cli.mjs')
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
  return { code: r.status, err: r.stderr, json: r.stdout.trim().startsWith('{') ? JSON.parse(r.stdout) : null }
}
function setup(t, o = {}, limit = 5) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'settle-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const state = path.join(d, 'state')
  seedSettleInputs(state, { open: [{ id: 'O-T1', text: '保存先は', searched: '入力' }], ...o })
  const i = run('init', '--state', state, '--limit', String(limit))
  assert.equal(i.code, 0, i.err)
  return { d, state }
}
const put = (d, name, v) => { const p = path.join(d, name); writeFileSync(p, JSON.stringify(v)); return p }
const internal = (id = 'RS-1', open = 'O-T1') => ({ id, about: { open }, ruling: 'internal', value: 'v', why: '整合', cycle: 0 })
const hold = (id = 'RS-1', open = 'O-T1') => ({ id, about: { open }, ruling: 'hold', cycle: 0, hold: { rule: '保留', issue_draft: '', item_ids: ['I1'] } })
const ADVICE = { has_recommendation: true, recommendation: 'a', evidence: 'docs/x.md:3 の既定', risk: '外れると保存先を移す手間' }
const question = (id = 'RS-1', open = 'O-T1', advice = ADVICE) => ({ id, about: { open }, ruling: 'question', cycle: 0, question: { header: 'h', text: 'どちら？', searched: '' }, options: [{ label: 'a', description: '', flow_effect: '', flow_refs: [] }], ...(advice === null ? {} : { advice }) })
// 結果を書き、ingest する。
const ingest = (ctx, list) => {
  const r = run('ingest', '--state', ctx.state, '--result', put(ctx.d, 'r.json', { resolutions: list }))
  return r
}
const bundleOf = (ctx) => readContract(ctx.state, KIND.SETTLE_STATUS).bundle
const queryOf = (ctx) => readContract(ctx.state, KIND.SETTLE_QUERY, { file: `probe-query-${bundleOf(ctx).id}.json` })
const intentsOf = (ctx) => queryOf(ctx).intents.map((x) => x.id)
// 束の意図の全てに verdict を付けた答えを置き、取り込む。bad は意図の ID → verdict で上書き。
const answer = (ctx, bad = {}, o = {}) => {
  const ids = intentsOf(ctx)
  const keys = Object.fromEntries(queryOf(ctx).intents.map((x) => [x.id, x.key]))
  seedProbeAnswer(ctx.state, bundleOf(ctx).id, Object.fromEntries(ids.filter((x) => !(x in bad) || bad[x] !== null).map((x) => [x, bad[x] ?? 'pass'])), { keys, ...o })
  return run('absorb', '--state', ctx.state)
}
const status = (ctx) => readContract(ctx.state, KIND.SETTLE_STATUS)
const item = (ctx, id) => status(ctx).items.find((x) => x.id === id)

test('init は triage と flow が complete でなければ拒む', (t) => {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'settle-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  assert.equal(run('init', '--state', path.join(d, 'state')).code, 2)
})

test('全項目が pass なら complete。SETTLE_RESOLUTIONS と SETTLE_QUERY が書かれ、digest で照合できる', (t) => {
  const ctx = setup(t)
  const b = run('begin', '--state', ctx.state)
  assert.equal(b.json.step, 'resolver')
  assert.deepEqual(b.json.topics.map((x) => x.id), ['O-T1'])
  const g = ingest(ctx, [internal()])
  assert.equal(g.code, 0, g.err + JSON.stringify(g.json))
  assert.equal(g.json.step, 'probe')
  const ids = intentsOf(ctx)
  assert.ok(ids.includes('I-resolution-RS-1') && ids.includes('I-decision-D-1') && ids.includes('I-element-I1'))
  const a = answer(ctx)
  assert.equal(a.code, 0, a.err + JSON.stringify(a.json))
  assert.equal(a.json.stop, 'complete')
  const st = status(ctx)
  assert.equal(st.stopped.stop, 'complete')
  assert.ok(st.items.every((x) => x.state === 'verified' && x.fails === 0))
  assert.equal(readContract(ctx.state, KIND.SETTLE_RESOLUTIONS).resolutions.length, 1)
})

test('停止規則: hold が連続 2 回落ちたら needs_input（hold_failed）。1 回目は再試行（D_HoldFailStops の変異 hold_fail_continue）', (t) => {
  const ctx = setup(t)
  ingest(ctx, [hold()]) // 指定の無い hold は検証を待たず不合格 1 回目
  assert.equal(item(ctx, 'RS-1').fails, 1)
  assert.equal(item(ctx, 'RS-1').reason, 'unordered_hold')
  const a1 = answer(ctx)
  assert.equal(a1.json.stop, null)
  assert.equal(status(ctx).rounds, 1)
  const b = run('begin', '--state', ctx.state)
  assert.equal(b.json.step, 'resolver')
  assert.equal(b.json.orders.find((x) => x.id === 'RS-1').order, 'rehold')
  ingest(ctx, [hold()])
  const a2 = answer(ctx, { 'I-resolution-RS-1': 'value_as_method' })
  assert.equal(a2.json.stop, 'needs_input')
  assert.equal(a2.json.cause, 'hold_failed')
  assert.equal(status(ctx).stopped.cause, 'hold_failed')
  assert.equal(run('begin', '--state', ctx.state).json.step, null)
})

test('停止規則: 問いが 2 回落ちると変換を指定され、変換した裁定が落ちたら 1 回で converted_failed（B 案。D_ConvFailStops の変異 conv_fail_continue）', (t) => {
  const ctx = setup(t)
  ingest(ctx, [question()])
  answer(ctx, { 'I-resolution-RS-1': 'decidable' })
  assert.equal(item(ctx, 'RS-1').fails, 1)
  assert.equal(run('begin', '--state', ctx.state).json.orders.find((x) => x.id === 'RS-1').order, 'rework')
  ingest(ctx, [question()])
  answer(ctx, { 'I-resolution-RS-1': 'decidable' })
  assert.equal(item(ctx, 'RS-1').fails, 2)
  assert.equal(run('begin', '--state', ctx.state).json.orders.find((x) => x.id === 'RS-1').order, 'convert')
  ingest(ctx, [hold()])
  assert.equal(item(ctx, 'RS-1').form, 'conv')
  const a = answer(ctx, { 'I-resolution-RS-1': 'value_as_method' })
  assert.equal(a.json.cause, 'converted_failed')
  assert.equal(status(ctx).stopped.stop, 'needs_input')
})

test('停止規則: 周の上限 2 は、初回の波に加えて 2 回の再試行（計 3 波）。上限に達してなお落ちた項目が残れば cycle_limit（変異 no_settle_limit）', (t) => {
  const ctx = setup(t, {}, 2)
  const bad = { 'I-resolution-RS-1': 'insufficient_grounds' }
  for (let wave = 0; wave < 2; wave++) {
    ingest(ctx, [internal()])
    answer(ctx, bad)
    assert.equal(status(ctx).stopped, null, `波 ${wave} では止まらない`)
    assert.equal(status(ctx).rounds, wave + 1)
  }
  ingest(ctx, [internal()])
  const a = answer(ctx, bad)
  assert.equal(a.json.cause, 'cycle_limit')
  assert.equal(status(ctx).rounds, 2)
})

test('既定の上限 2 でも、変換した裁定の不合格（converted_failed）と hold の 2 回連続（hold_failed）に届く', (t) => {
  const bad = { 'I-resolution-RS-1': 'decidable' }
  const c = setup(t, {}, 2)
  ingest(c, [question()])
  answer(c, bad)
  ingest(c, [question()])
  answer(c, bad)
  ingest(c, [hold()])
  assert.equal(item(c, 'RS-1').form, 'conv')
  assert.equal(answer(c, bad).json.cause, 'converted_failed')
  const h = setup(t, {}, 2)
  ingest(h, [hold()])
  answer(h, {})
  ingest(h, [hold()])
  assert.equal(answer(h, bad).json.cause, 'hold_failed')
})

test('停止規則: 検証を通った問いは回答待ちで止まる（再開できる）。最後の周では問わず cycle_limit（変異 ask_at_cap）', (t) => {
  const ctx = setup(t, {}, 3)
  ingest(ctx, [question()])
  const a = answer(ctx)
  assert.equal(a.json.cause, 'question')
  assert.equal(status(ctx).gates, 1)
  assert.deepEqual(status(ctx).questions.map((x) => x.id), ['RS-1'])
  const q1 = status(ctx).questions[0]
  assert.deepEqual({ ...q1, id: undefined, text: undefined }, { ...ADVICE, id: undefined, text: undefined }, '裁定の役が出した推奨の 4 欄が status の問いに載る')
  assert.equal(readContract(ctx.state, KIND.SETTLE_RESOLUTIONS).resolutions[0].advice, undefined, '契約の裁定には推奨を書かない')
  // 上限 1: 初回の波で落ち、再試行（最後の周）で問いが通っても、回答のあとの再開に使える周が無いので問わない。
  const last = setup(t, {}, 1)
  ingest(last, [question()])
  answer(last, { 'I-resolution-RS-1': 'decidable' })
  ingest(last, [question()])
  assert.equal(answer(last).json.cause, 'cycle_limit')
})

test('古い run の答えが同じ束の ID で残っていても、中身（key）が合わなければ合格にしない', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  seedProbeAnswer(ctx.state, bundleOf(ctx).id, Object.fromEntries(intentsOf(ctx).map((x) => [x, 'pass']))) // key が 'k'
  run('absorb', '--state', ctx.state)
  assert.ok(status(ctx).items.every((x) => x.state === 'failed' && x.reason === 'stale_answer'))
})

test('落ちた決定は、覆す裁定が無ければ ingest が拒む。覆す裁定（supersedes）を書けば通る', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  answer(ctx, { 'I-decision-D-1': 'value_as_method' })
  assert.equal(item(ctx, 'D-1').state, 'failed')
  assert.equal(run('begin', '--state', ctx.state).json.orders.find((x) => x.id === 'D-1').order, 'rework')
  assert.equal(ingest(ctx, []).code, 2)
  const ok = ingest(ctx, [{ ...internal('RS-2', 'O-T1'), about: { decision: 'D-1' }, supersedes: ['D-1'] }])
  assert.equal(ok.code, 0, ok.err)
})

test('undecided と答え無しは合格に数えず、理由を残す（D_UndecidedNotPass の変異 undecided_pass）', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  answer(ctx, { 'I-resolution-RS-1': null }, { undecided: ['I-resolution-RS-1'] })
  assert.equal(item(ctx, 'RS-1').state, 'failed')
  assert.equal(item(ctx, 'RS-1').reason, 'undecided')
  const ctx2 = setup(t)
  ingest(ctx2, [internal()])
  assert.equal(run('absorb', '--state', ctx2.state).code, 2) // 答えが無いのは拒む
  const m = run('absorb', '--state', ctx2.state, '--missing', 'true')
  assert.equal(m.code, 0, m.err)
  assert.ok(status(ctx2).items.filter((x) => x.kind === 'resolution').every((x) => x.state === 'failed' && x.reason === 'no_answer'))
})

test('合格すれば連続失敗は 0 に戻る', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  answer(ctx, { 'I-resolution-RS-1': 'insufficient_grounds' })
  assert.equal(item(ctx, 'RS-1').fails, 1)
  ingest(ctx, [internal()])
  answer(ctx)
  assert.equal(item(ctx, 'RS-1').fails, 0)
  assert.equal(status(ctx).stopped.stop, 'complete')
})

test('束を作ったあとに台帳が変わっていれば、取り込みを拒む', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  seedProbeAnswer(ctx.state, bundleOf(ctx).id, Object.fromEntries(intentsOf(ctx).map((x) => [x, 'pass'])), { keys: Object.fromEntries(queryOf(ctx).intents.map((x) => [x.id, x.key])) })
  const st = status(ctx)
  // 別の裁定で台帳を書き換える（settle 自身の ingest は phase が違うので通らない。台帳を直接書く）。
  const p = path.join(ctx.d, 'tamper.mjs')
  writeFileSync(p, `import { openLedger } from ${JSON.stringify(path.resolve(import.meta.dirname, '../.agents/skills/ledger/scripts/api.mjs'))}
const H = openLedger(${JSON.stringify(`file://${CLI}`)}, ${JSON.stringify(ctx.state)})
H.writeContract('resolutions.json', { schema: 1, resolutions: [], resolutions_digest: 'x' })`)
  assert.equal(spawnSync(process.execPath, [p], { encoding: 'utf8' }).status, 0)
  const a = run('absorb', '--state', ctx.state)
  assert.equal(a.code, 2)
  assert.equal(status(ctx).phase, st.phase)
})

test('begin が返す result（stateDir の中）をそのまま ingest に渡せる。形の誤りは何も書かず拒む', (t) => {
  const ctx = setup(t)
  const b = run('begin', '--state', ctx.state).json
  assert.equal(b.step, 'resolver')
  writeFileSync(b.result, JSON.stringify({ resolutions: [internal()] }))
  const r = run('ingest', '--state', ctx.state, '--result', b.result)
  assert.equal(r.code, 0, r.err)
  assert.equal(r.json.step, 'probe')
})

test('形の誤りは何も書かず拒む', (t) => {
  const ctx = setup(t)
  assert.equal(ingest(ctx, []).code, 2) // O-T1 の裁定が無い
  assert.equal(ingest(ctx, [{ ...internal(), question: { header: 'h', text: 't', searched: '' } }]).code, 2) // ruling internal は question を持てない
  assert.equal(status(ctx).phase, 'rule')
})

test('measured の evidence が開けなければ evidence_not_found（静的）。命令は実行しない', (t) => {
  const ctx = setup(t)
  const r = { id: 'RS-1', about: { open: 'O-T1' }, ruling: 'measured', value: 'v', why: 'w', cycle: 0, evidence: [{ file: path.join(ctx.d, 'nothing.txt'), line: 1, quote: 'x' }] }
  ingest(ctx, [r])
  assert.equal(item(ctx, 'RS-1').reason, 'evidence_not_found')
  assert.equal(item(ctx, 'RS-1').fails, 1)
})

test('同じ論点の有効な裁定が既存にあれば、別 ID の裁定は拒む。覆う裁定（supersedes）があれば通る', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal('RS-1', 'O-T1')])
  answer(ctx, { 'I-resolution-RS-1': 'insufficient_grounds' })
  assert.equal(item(ctx, 'RS-1').state, 'failed')
  const dup = ingest(ctx, [internal('RS-1', 'O-T1'), internal('RS-2', 'O-T1')])
  assert.equal(dup.code, 2)
  assert.match(dup.err, /同じ論点/)
  const ok = ingest(ctx, [{ ...internal('RS-1', 'O-T1') }])
  assert.equal(ok.code, 0, ok.err)
})

test('検証を通った裁定に覆われた決定の項目は、次の周で rework を指定されない', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  answer(ctx, { 'I-decision-D-1': 'value_as_method', 'I-resolution-RS-1': 'insufficient_grounds' })
  const ok = ingest(ctx, [internal(), { ...internal('RS-2', 'O-T1'), about: { decision: 'D-1' }, supersedes: ['D-1'] }])
  assert.equal(ok.code, 0, ok.err)
  answer(ctx, { 'I-resolution-RS-1': 'insufficient_grounds' }) // RS-2 は合格、RS-1 は再び落ちる
  const b = run('begin', '--state', ctx.state).json
  assert.equal(b.step, 'resolver')
  assert.deepEqual(b.orders.map((x) => x.id), ['RS-1'])
})

test('init をやり直すと束の ID が変わり、前の run の（key の合う）答えは拾わない', (t) => {
  const ctx = setup(t)
  ingest(ctx, [internal()])
  const first = bundleOf(ctx).id
  answer(ctx) // 前の run の答えが stateDir に残る
  const re = run('init', '--state', ctx.state)
  assert.equal(re.code, 0, re.err)
  ingest(ctx, [internal()])
  assert.notEqual(bundleOf(ctx).id, first)
  assert.equal(run('absorb', '--state', ctx.state).code, 2) // 今の束の答えは無い（古い答えは拾わない）
})

test('種類が変わった裁定は連続失敗を引き継がない（問いの 1 回落ち → 指定外の hold は hold の 1 回目）', (t) => {
  const ctx = setup(t, {}, 5)
  ingest(ctx, [question()])
  answer(ctx, { 'I-resolution-RS-1': 'decidable' })
  ingest(ctx, [hold()]) // 指定が無いので unordered_hold で静的に落ちる
  assert.equal(item(ctx, 'RS-1').reason, 'unordered_hold')
  assert.equal(item(ctx, 'RS-1').fails, 1)
  assert.equal(status(ctx).stopped, null)
})

// ---------------- S9-2: answer で再開する ----------------
const counters = (ctx) => {
  const st = status(ctx)
  return { rounds: st.rounds, gates: st.gates, bundles: st.bundles, fails: Object.fromEntries(st.items.map((x) => [`${x.kind}:${x.id}`, x.fails])) }
}
const answerCmd = (ctx, rows, ...extra) => run('answer', '--state', ctx.state, '--answers', put(ctx.d, 'a.json', { answers: rows }), ...extra)
const holdStop = (t, limit = 5) => {
  const ctx = setup(t, {}, limit)
  ingest(ctx, [hold()])
  answer(ctx)
  ingest(ctx, [hold()])
  assert.equal(answer(ctx, { 'I-resolution-RS-1': 'value_as_method' }).json.cause, 'hold_failed')
  return ctx
}

test('推奨の 4 欄: 欠けた推奨・options に無い推奨は何も書かずに拒む。推奨なしは理由つきで通る', (t) => {
  const ctx = setup(t)
  assert.equal(ingest(ctx, [question('RS-1', 'O-T1', null)]).code, 2)
  const bad = ingest(ctx, [question('RS-1', 'O-T1', { ...ADVICE, recommendation: 'z' })])
  assert.equal(bad.code, 2)
  assert.match(bad.err, /options のどれとも一致しない/)
  assert.equal(status(ctx).phase, 'rule')
  assert.equal(readContract(ctx.state, KIND.SETTLE_RESOLUTIONS), null)
  const none = { has_recommendation: false, recommendation: '推奨なし（候補の差を決める根拠が入力に無い）', evidence: 'triage の open', risk: '保存先が決まらない' }
  assert.equal(ingest(ctx, [question('RS-1', 'O-T1', none)]).code, 0)
  answer(ctx)
  assert.equal(status(ctx).questions[0].recommendation, none.recommendation)
})

test('answer（問いの停止 = Resume）: 候補の label の回答を問いの裁定に写し、周を 1 つ使って complete まで進む', (t) => {
  const ctx = setup(t, {}, 3)
  ingest(ctx, [question()])
  answer(ctx)
  const before = counters(ctx)
  assert.equal(answerCmd(ctx, []).code, 2, '欠けた問いは拒む')
  assert.equal(answerCmd(ctx, [{ id: 'RS-1', text: 'a' }, { id: 'RS-9', text: 'x' }]).code, 2, '知らない id は拒む')
  assert.deepEqual(counters(ctx), before, '拒んだら何も書かない')
  const a = answerCmd(ctx, [{ id: 'RS-1', text: 'a' }])
  assert.equal(a.code, 0, a.err)
  assert.equal(a.json.by, 'user')
  const after = counters(ctx)
  assert.deepEqual(after, { ...before, rounds: before.rounds + 1 })
  assert.equal(readContract(ctx.state, KIND.SETTLE_RESOLUTIONS).resolutions[0].answer, 'a')
  const b = run('begin', '--state', ctx.state)
  assert.equal(b.json.stop, 'complete', JSON.stringify(b.json))
})

test('answer（hold_failed = RulingAnswer）: 落ちた項目だけ連続失敗を 0 にし、次の周の resolver に answer の指定を渡す。実際の数を前後で比べる', (t) => {
  const ctx = holdStop(t)
  const st = status(ctx)
  assert.deepEqual(st.questions.map((x) => x.id), ['RS-1'])
  assert.equal(st.questions[0].has_recommendation, false)
  const before = counters(ctx)
  assert.equal(before.fails['resolution:RS-1'], 2)
  const a = answerCmd(ctx, [{ id: 'RS-1', text: '保存先は既定のまま' }])
  assert.equal(a.code, 0, a.err)
  const after = counters(ctx)
  assert.deepEqual(after, { ...before, rounds: before.rounds + 1, fails: { ...before.fails, 'resolution:RS-1': 0 } })
  assert.equal(status(ctx).stopped, null)
  const b = run('begin', '--state', ctx.state).json
  assert.equal(b.step, 'resolver')
  assert.deepEqual(b.orders.map((x) => [x.id, x.order, x.answer]), [['RS-1', 'answer', '保存先は既定のまま']])
  assert.equal(ingest(ctx, [internal()]).code, 0)
  assert.equal(answer(ctx).json.stop, 'complete')
})

test('answer（converted_failed）も同じ形で再開できる。hold の裁定も answer の指定なら静的に落ちない', (t) => {
  const bad = { 'I-resolution-RS-1': 'decidable' }
  const c = setup(t, {}, 5)
  ingest(c, [question()]); answer(c, bad)
  ingest(c, [question()]); answer(c, bad)
  ingest(c, [hold()])
  assert.equal(answer(c, { 'I-resolution-RS-1': 'value_as_method' }).json.cause, 'converted_failed')
  assert.equal(answerCmd(c, [{ id: 'RS-1', text: '次の段で決める' }]).code, 0)
  ingest(c, [hold()])
  assert.notEqual(item(c, 'RS-1').reason, 'unordered_hold')
})

test('周の上限に達した裁定の停止は、問いを返さず answer も拒む（SRetry）', (t) => {
  const ctx = setup(t, {}, 1)
  ingest(ctx, [hold()]); answer(ctx)
  ingest(ctx, [hold()])
  assert.equal(answer(ctx, { 'I-resolution-RS-1': 'value_as_method' }).json.cause, 'hold_failed')
  assert.deepEqual(status(ctx).questions, [])
  assert.match(status(ctx).stopped.reasons.join(' '), /再開に使える周が無い/)
  assert.equal(answerCmd(ctx, [{ id: 'RS-1', text: 'x' }]).code, 2)
})

test('自律判断（--by judgment）は --ref が要り、利用者の回答と分けて記録する。cycle_limit と stateDir の中の回答は拒む', (t) => {
  const ctx = holdStop(t)
  assert.equal(answerCmd(ctx, [{ id: 'RS-1', text: 'x' }], '--by', 'judgment').code, 2)
  assert.equal(answerCmd(ctx, [{ id: 'RS-1', text: 'x' }], '--by', 'user', '--ref', 'r').code, 2)
  const inside = run('answer', '--state', ctx.state, '--answers', path.join(ctx.state, 'a.json'))
  assert.equal(inside.code, 2)
  const a = answerCmd(ctx, [{ id: 'RS-1', text: '既定' }], '--by', 'judgment', '--ref', 'judgment:J-1')
  assert.equal(a.code, 0, a.err)
  assert.deepEqual([a.json.by, a.json.ref], ['judgment', 'judgment:J-1'])
  const lim = setup(t, {}, 2)
  const bad = { 'I-resolution-RS-1': 'insufficient_grounds' }
  for (let i = 0; i < 3; i++) { ingest(lim, [internal()]); answer(lim, bad) }
  assert.equal(status(lim).stopped.cause, 'cycle_limit')
  assert.equal(answerCmd(lim, [{ id: 'RS-1', text: 'x' }]).code, 2)
})

test('推奨の 4 欄は、後の周で書き直した問いにも載る（契約に書いた行の digest に結ぶ）', (t) => {
  const ctx = setup(t, {}, 3)
  ingest(ctx, [question()])
  answer(ctx, { 'I-resolution-RS-1': 'decidable' })
  ingest(ctx, [question()])
  assert.equal(answer(ctx).json.cause, 'question')
  const q = status(ctx).questions[0]
  assert.deepEqual([q.has_recommendation, q.recommendation, q.evidence, q.risk], [ADVICE.has_recommendation, ADVICE.recommendation, ADVICE.evidence, ADVICE.risk])
})

// ---------------- 引用・組・自由記述の回答（loom-p10-366 の設計 §1〜§3） ----------------

const contracts = (ctx) => ['resolutions.json', 'status.json'].map((n) => { try { return readFileSync(path.join(ctx.state, 'out', 'settle', n), 'utf8') } catch { return null } })
const resolutionsIn = (ctx) => readContract(ctx.state, KIND.SETTLE_RESOLUTIONS)?.resolutions ?? []
const ruling = (ctx, id) => resolutionsIn(ctx).find((x) => x.id === id)
const begin = (ctx) => {
  const b = run('begin', '--state', ctx.state)
  assert.equal(b.code, 0, b.err)
  return b.json
}
// 今の束の意図を、裁定・決定・要素の ID か、組は 'pair' で引く。
const intentOf = (ctx, key) => {
  const hit = queryOf(ctx).intents.find((x) => (key === 'pair' ? x.kind === 'settle_pair' : /^I-[a-z]+-(.*)$/.exec(x.id)?.[1] === key))
  assert.ok(hit, `束に ${key} の意図が無い: ${intentsOf(ctx).join(', ')}`)
  return hit
}
const snapOf = (ctx, key) => {
  const { file, start, end } = intentOf(ctx, key).readable_files[0]
  return readFileSync(file, 'utf8').split('\n').slice(start - 1, end).join('\n')
}
// 今の束に、verdicts（ID か 'pair' → verdict）以外は合格を返して取り込む。
const judge = (ctx, verdicts = {}) => {
  const a = answer(ctx, Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [intentOf(ctx, k).id, v])))
  assert.equal(a.code, 0, a.err)
  return a.json
}
const wave = (ctx, list, verdicts) => {
  const g = ingest(ctx, list)
  assert.equal(g.code, 0, g.err)
  return judge(ctx, verdicts)
}
const reply = (ctx, rows, ...extra) => {
  const a = answerCmd(ctx, Object.entries(rows).map(([id, text]) => ({ id, text })), ...extra)
  assert.equal(a.code, 0, a.err)
}
// ingest が拒み（2）、契約（rounds・fails を含む）を変えないこと。
const rejectsWithoutWriting = (ctx, list, pattern = /./) => {
  const before = contracts(ctx)
  const r = ingest(ctx, list)
  assert.equal(r.code, 2, '拒まない')
  assert.match(r.err, pattern)
  assert.deepEqual(contracts(ctx), before, '拒んだのに契約が変わった')
}
const requestOf = (ctx) => `${ctx.state}.request.md`
const answeredBy = (id, about, value, ...quotes) => ({ id, about, ruling: 'answered_by', value, cycle: 0, evidence: quotes.map((quote) => ({ file: 'request.md', ...(quote === null ? {} : { quote }) })) })
const T1 = { open: 'O-T1' }

// ---- §1 引用 ----

for (const [what, quotes, passes] of [
  ['依頼文に在る', ['q を決める'], true],
  ['2 件のうち 1 件が依頼文に在る', ['q を決める', 'RS-1 の値'], true],
  ['どこにも無い', ['承認は要らない'], false],
  ['どの evidence も引用を持たない', [null, null], false],
]) {
  test(`answered_by の引用（${what}）: ${passes ? '検証に進む' : '何も書かずに拒み、直して出し直せば通る'}`, (t) => {
    const ctx = setup(t)
    const good = answeredBy('RS-1', T1, 'v', 'q を決める')
    if (passes) assert.equal(wave(ctx, [answeredBy('RS-1', T1, 'v', ...quotes)]).stop, 'complete')
    else {
      rejectsWithoutWriting(ctx, [answeredBy('RS-1', T1, 'v', ...quotes)], /RS-1/)
      assert.equal(wave(ctx, [good]).stop, 'complete')
    }
    assert.equal(status(ctx).rounds, 0)
  })
}

test('answered_by の引用: 最後の周でも、拒否は周を使わず、直して出し直せば complete', (t) => {
  const ctx = setup(t, {}, 1)
  wave(ctx, [internal()], { 'RS-1': 'insufficient_grounds' })
  assert.equal(status(ctx).rounds, 1)
  rejectsWithoutWriting(ctx, [answeredBy('RS-1', T1, 'v', '無い文')])
  assert.equal(wave(ctx, [answeredBy('RS-1', T1, 'v', 'q を決める')]).stop, 'complete')
})

test('precedent の evidence は照合元に無くても拒まない', (t) => {
  const ctx = setup(t)
  assert.equal(wave(ctx, [{ ...answeredBy('RS-1', T1, 'v', '過去の文書の文'), ruling: 'precedent' }]).stop, 'complete')
})

test('begin は resolver に、照合元の一覧・goal から引ける文・回答の記録と goal の契約の path を渡す', (t) => {
  const ctx = setup(t)
  const goalFile = path.join(ctx.state, 'out', 'goal', 'goal.json')
  mkdirSync(path.dirname(goalFile), { recursive: true })
  writeFileSync(goalFile, JSON.stringify({
    schema: 1, text: '目標', version: 'gv1', criteria: [], constraints: [], unmet: [], sources: { request: '/r.md', decisions: null, spec: null },
    goal: [{ id: 'G1', text: '成果の言い換え', cites: [{ source: 'request', quote: '引用した文' }] }], decisions: [{ id: 'D1', text: '会話で決めた文', cites: [] }],
  }))
  const b = begin(ctx)
  assert.ok(b.sources?.some((x) => x.kind === 'request' && x.path === requestOf(ctx)), JSON.stringify(b.sources))
  assert.deepEqual([...b.goal_quotes].sort(), ['会話で決めた文', '引用した文'].sort())
  assert.equal(b.goal_file, goalFile)
  assert.ok(path.isAbsolute(b.answers_file))
})

test('入力の文書が triage の後に変わっていれば、answered_by の ingest は拒む', (t) => {
  const ctx = setup(t)
  writeFileSync(requestOf(ctx), 'q を決める。書き換えた。')
  rejectsWithoutWriting(ctx, [answeredBy('RS-1', T1, 'v', 'q を決める')])
})

// ---- §2 組 ----

const decision = (id, targets, o = {}) => ({ id, topic: 't', value: `${id} の本文`, why: 'w', source: 'input', quote: 'q', ...(targets ? { targets } : {}), ...o })
const PRD = { docs: ['requirements/a'], open: [] }
const pairSetup = (t, limit = 2, o = {}) => setup(t, { ...PRD, decisions: [decision('D-1', ['承認']), decision('D-2', ['承認'])], ...o }, limit)
const PAIR = { pair: ['D-1', 'D-2'] }
const pairRuling = (o = {}, id = 'RS-1') => ({ id, about: PAIR, ruling: 'internal', value: '両立する読み', why: '整合', cycle: 0, ...o })
const option = (label, o = {}) => ({ label, description: '', flow_effect: '', flow_refs: [], ...o })
const ask = (id, about, options, o = {}) => ({ ...question(id, 'x', { ...ADVICE, recommendation: options[0].label }), about, options, ...o })
const pairQuestion = (id = 'RS-1') => ask(id, PAIR, [option('承認あり', { supersedes: ['D-1'] }), option('承認なし', { supersedes: ['D-2'] })])
const invalidOf = (ctx) => standingOf({ decisions: readContract(ctx.state, KIND.TRIAGE_DECISIONS).decisions, resolutions: resolutionsIn(ctx), items: status(ctx).items }).invalid
// 組が落ちた後の周まで進める。
const conflicted = (t, limit, o) => {
  const ctx = pairSetup(t, limit, o)
  assert.equal(begin(ctx).step, 'probe')
  judge(ctx, { pair: 'conflict' })
  return ctx
}

test('組: PRD の段でも、target を共有する依頼者の決定 2 件は 1 件の問いとして probe に出る。合格なら resolver なしで complete', (t) => {
  const ctx = pairSetup(t)
  assert.equal(begin(ctx).step, 'probe')
  assert.equal(queryOf(ctx).intents.length, 1)
  assert.ok(intentOf(ctx, 'pair').verdicts.includes('conflict'))
  for (const text of ['D-1 の本文', 'D-2 の本文', '承認']) assert.ok(snapOf(ctx, 'pair').includes(text), text)
  assert.equal(judge(ctx).stop, 'complete')
  assert.deepEqual(resolutionsIn(ctx), [])
})

test('組: target を共有しない依頼者の決定だけなら、probe を起こさず complete', (t) => {
  const ctx = pairSetup(t, 2, { decisions: [decision('D-1', ['承認']), decision('D-2', ['通知'])] })
  assert.deepEqual([begin(ctx).stop, status(ctx).items], ['complete', []])
})

for (const verdict of ['conflict', 'undecided']) {
  test(`組が ${verdict} で落ちたら、次の周の orders に組とメンバと理由が出る。無関係な裁定だけでは拒み、両立する読みの裁定が通れば、どちらの決定も有効なまま complete`, (t) => {
    const ctx = pairSetup(t)
    begin(ctx)
    const { id } = intentOf(ctx, 'pair')
    answer(ctx, { [id]: verdict === 'conflict' ? verdict : null }, verdict === 'conflict' ? {} : { undecided: [id] })
    const b = begin(ctx)
    assert.equal(b.step, 'resolver')
    assert.deepEqual(b.orders.map((x) => [x.kind, x.id, x.order, x.reason, x.members]), [['pair', 'D-1+D-2', 'rework', verdict, ['D-1', 'D-2']]])
    rejectsWithoutWriting(ctx, [{ ...pairRuling(), about: { finding: '別の指摘' } }])
    assert.equal(wave(ctx, [pairRuling()]).stop, 'complete')
    assert.deepEqual(invalidOf(ctx), [])
  })
}

test('組: 一方を覆す裁定が通れば complete になり、覆された決定だけが無効になる', (t) => {
  const ctx = conflicted(t)
  assert.equal(wave(ctx, [pairRuling({ supersedes: ['D-2'] })]).stop, 'complete')
  assert.deepEqual(invalidOf(ctx), ['D-2'])
})

test('組: 前の周に合格した裁定と今回の裁定を合わせて残り 1 件なら、ingest は拒まない', (t) => {
  const ctx = setup(t, { ...PRD, open: [{ id: 'O-T1', text: '保存先は', searched: '入力' }], decisions: ['D-1', 'D-2', 'D-3'].map((id) => decision(id, ['承認'])) }, 3)
  wave(ctx, [{ ...internal(), supersedes: ['D-2'] }], { pair: 'conflict' })
  assert.deepEqual(begin(ctx).orders.map((x) => x.kind), ['pair'])
  assert.equal(wave(ctx, [{ ...internal('RS-2'), about: { finding: '承認の扱い' }, supersedes: ['D-3'] }]).stop, 'complete')
  assert.deepEqual(invalidOf(ctx), ['D-2', 'D-3'])
})

test('組の問いに候補の label で答えると、その候補の supersedes が裁定に移り、検証を起こさず complete', (t) => {
  const ctx = conflicted(t)
  assert.equal(wave(ctx, [pairQuestion()]).cause, 'question')
  assert.deepEqual(invalidOf(ctx), [], '答える前は、どちらも有効')
  reply(ctx, { 'RS-1': '承認あり' })
  assert.equal(begin(ctx).stop, 'complete')
  assert.deepEqual([ruling(ctx, 'RS-1').answer, ruling(ctx, 'RS-1').supersedes], ['承認あり', ['D-1']])
  assert.deepEqual(invalidOf(ctx), ['D-1'])
})

test('候補の supersedes は今ある決定の ID だけ。無い ID と裁定の ID は拒み、直せば通る', (t) => {
  const ctx = conflicted(t)
  for (const bad of ['D-9', 'RS-3', 'RS-1']) rejectsWithoutWriting(ctx, [ask('RS-1', PAIR, [option('承認あり', { supersedes: [bad] })])])
  assert.equal(wave(ctx, [pairQuestion()]).cause, 'question')
})

test('init は、targets の無い決定を untargeted に挙げる（組で見ていないことを示す）', (t) => {
  const ctx = pairSetup(t, 2, { decisions: [decision('D-1', ['承認']), decision('D-4'), decision('D-5', [])] })
  assert.deepEqual(run('init', '--state', ctx.state).json.untargeted, ['D-4', 'D-5'])
})

const DEADLINE = [{ id: 'O-T1', text: '期限は', searched: '入力', targets: ['期限'] }]
test('問いの写しには、触れる target を持つ決定だけが載る（覆す裁定があればその ID も）。digest は変わらず、答えても項目は増えない', (t) => {
  const make = (targets) => {
    const ctx = setup(t, { ...PRD, open: DEADLINE, decisions: [decision('D-1', targets)] }, 2)
    assert.equal(ingest(ctx, [question()]).code, 0)
    return ctx
  }
  const [hit, miss] = [make(['期限']), make(['通知'])]
  assert.ok(snapOf(hit, 'RS-1').includes('D-1 の本文'), '触れる決定が載らない')
  assert.ok(!snapOf(miss, 'RS-1').includes('D-1 の本文'), '触れない決定が載る')
  assert.equal(item(hit, 'RS-1').digest, item(miss, 'RS-1').digest)
  judge(hit)
  const items = status(hit).items.length
  reply(hit, { 'RS-1': 'a' })
  assert.deepEqual([begin(hit).stop, status(hit).items.length], ['complete', items])

  const over = setup(t, { ...PRD, open: DEADLINE, decisions: [decision('D-1', ['期限'])] })
  ingest(over, [question(), { ...internal('RS-2'), about: { decision: 'D-1' }, supersedes: ['D-1'] }])
  assert.ok(snapOf(over, 'RS-1').includes('RS-2'), '覆す裁定の ID が無い')
})

test('問いの写し: 裁定の targets と、候補の flow_refs の要素（ID と label を同じものとして扱う）に触れる決定も載る', (t) => {
  const ctx = setup(t, { decisions: [decision('D-1', ['保存']), decision('D-2', ['S1']), decision('D-3', ['読む']), decision('D-4', ['通知'])] })
  ingest(ctx, [{ ...ask('RS-1', T1, [option('a', { flow_refs: ['S1'] })]), targets: ['保存'] }])
  const snap = snapOf(ctx, 'RS-1')
  assert.deepEqual(['D-1', 'D-2', 'D-3', 'D-4'].filter((id) => snap.includes(`${id} の本文`)), ['D-1', 'D-2', 'D-3'])
})

test('要素の写しには、constraints と出典の決定・要素を target に持つ決定の本文が載る。要素の digest は変わらない', (t) => {
  const ctx = setup(t, {
    decisions: [decision('D-1'), decision('D-2', ['S1']), decision('D-3', ['読む']), decision('D-4', ['通知']), decision('D-5')],
    flowEdit: (f) => { const s1 = f.elements.find((e) => e.id === 'S1'); s1.constraints = ['D-1']; s1.source = [{ decision: 'D-5' }] },
  })
  ingest(ctx, [internal()])
  const snap = snapOf(ctx, 'S1')
  assert.deepEqual(['D-1', 'D-2', 'D-3', 'D-4', 'D-5'].filter((id) => snap.includes(`${id} の本文`)), ['D-1', 'D-2', 'D-3', 'D-5'])
  assert.equal(item(ctx, 'S1').digest, elementDigests(readContract(ctx.state, KIND.FLOW)).S1)
})

// ---- §3 自由記述の回答 ----

const DAYS = ['30 日', '上限なし']
const dayQuestion = (id = 'RS-1', about = T1, o = {}) => ask(id, about, DAYS.map((label) => option(label)), o)
const FREE = '30 日。ただし管理職は 60 日'
const fitted = (id = 'RS-1', about = T1) => answeredBy(id, about, '一般は 30 日、管理職は 60 日', '管理職は 60 日')
// 問い RS-1 が検証を通って回答を待つところまで進める。
const asked = (t, limit = 2, list = [dayQuestion()], o = {}) => {
  const ctx = setup(t, o, limit)
  assert.equal(wave(ctx, list).cause, 'question')
  return ctx
}

for (const text of ['30 日', ' 30 日 ', '30  日']) {
  test(`候補の label の回答（${JSON.stringify(text)}）: label そのものを裁定に写し、resolver を起こさず complete`, (t) => {
    const ctx = asked(t)
    reply(ctx, { 'RS-1': text })
    assert.equal(ruling(ctx, 'RS-1').answer, '30 日')
    assert.equal(begin(ctx).stop, 'complete')
  })
}

test('自由記述の回答: 裁定に写さず、文・問い・候補を次の指定に渡す。書き直しの写しに問い・候補・回答の文が載り、合格すれば回答の文が裁定に残る', (t) => {
  const ctx = asked(t)
  const before = resolutionsIn(ctx)
  reply(ctx, { 'RS-1': FREE })
  assert.deepEqual(resolutionsIn(ctx), before)
  assert.equal(item(ctx, 'RS-1').fails, 0)
  const b = begin(ctx)
  assert.equal(b.step, 'resolver')
  assert.deepEqual(b.orders.map((x) => [x.id, x.order, x.answer, x.question?.text, x.options?.map((o) => o.label)]), [['RS-1', 'answer', FREE, 'どちら？', DAYS]])
  // 問い返しと、CLI が付ける answer を書いた裁定は拒む。どこにも無い引用も拒む。
  rejectsWithoutWriting(ctx, [dayQuestion()])
  rejectsWithoutWriting(ctx, [{ ...fitted(), answer: FREE }])
  rejectsWithoutWriting(ctx, [answeredBy('RS-1', T1, 'v', '管理職は 90 日')])
  const g = ingest(ctx, [{ ...fitted(), evidence: [{ file: b.answers_file, quote: '管理職は 60 日' }] }])
  assert.equal(g.code, 0, g.err)
  for (const part of ['どちら？', '上限なし', FREE]) assert.ok(snapOf(ctx, 'RS-1').includes(part), part)
  assert.equal(ruling(ctx, 'RS-1').answer, FREE)
  const { resolutions, resolutions_digest: digest } = readContract(ctx.state, KIND.SETTLE_RESOLUTIONS)
  assert.equal(digest, sha256(canonicalJson(resolutions)))
  assert.equal(judge(ctx).stop, 'complete')
})

test('自由記述の「保留」: 保持規則に書き直してよく、回答の文は載らない。値と読んで落ちた後の直しにも回答の文が渡り、保持規則に直せる', (t) => {
  const direct = asked(t)
  reply(direct, { 'RS-1': '保留' })
  assert.equal(begin(direct).step, 'resolver')
  assert.equal(wave(direct, [hold()]).stop, 'complete')
  assert.equal(Object.hasOwn(ruling(direct, 'RS-1'), 'answer'), false)

  const late = asked(t)
  reply(late, { 'RS-1': '保留' })
  assert.equal(begin(late).step, 'resolver')
  wave(late, [answeredBy('RS-1', T1, '30 日', '保留')], { 'RS-1': 'mapping' })
  assert.deepEqual(begin(late).orders.map((x) => [x.id, x.order, x.answer]), [['RS-1', 'rework', '保留']])
  assert.equal(wave(late, [hold()]).stop, 'complete')
})

test('2 つの問いに label と自由記述が混ざった回答: label だけを写し、自由記述だけを次の指定に出す。別の問いの回答の文も引ける', (t) => {
  const open = ['O-T1', 'O-T2'].map((id) => ({ id, text: '期限は', searched: '入力' }))
  const two = [dayQuestion(), dayQuestion('RS-2', { open: 'O-T2' })]
  const mixed = asked(t, 2, two, { open })
  reply(mixed, { 'RS-1': '上限なし', 'RS-2': FREE })
  assert.deepEqual(['RS-1', 'RS-2'].map((id) => ruling(mixed, id).answer), ['上限なし', undefined])
  assert.deepEqual(begin(mixed).orders.map((x) => x.id), ['RS-2'])
  assert.equal(wave(mixed, [fitted('RS-2', { open: 'O-T2' })]).stop, 'complete')

  const other = asked(t, 2, two, { open })
  reply(other, { 'RS-1': FREE, 'RS-2': '1 つ目と同じ' })
  assert.equal(begin(other).step, 'resolver')
  assert.equal(wave(other, [fitted(), fitted('RS-2', { open: 'O-T2' })]).stop, 'complete')
})

test('自律判断（--by judgment）でも分岐は同じで、回答の記録に出どころが残る', (t) => {
  const label = asked(t)
  reply(label, { 'RS-1': '30 日' }, '--by', 'judgment', '--ref', 'judgment:J-1')
  assert.equal(begin(label).stop, 'complete')
  const free = asked(t)
  reply(free, { 'RS-1': FREE }, '--by', 'judgment', '--ref', 'judgment:J-1')
  const b = begin(free)
  assert.equal(b.step, 'resolver')
  assert.deepEqual(JSON.parse(readFileSync(b.answers_file, 'utf8')).map((x) => [x.id, x.text, x.kind, x.by, x.ref]), [['RS-1', FREE, 'ruling', 'judgment', 'judgment:J-1']])
})

test('空白を畳むと同じになる label の候補が 2 つある問いは、何も書かずに拒む', (t) => {
  const ctx = setup(t)
  rejectsWithoutWriting(ctx, [ask('RS-1', T1, [option('30 日'), option('30  日')])])
  assert.equal(wave(ctx, [dayQuestion()]).cause, 'question')
})

test('label の回答: 裁定が元から持つ supersedes と候補の分の和を、重複なしで書く', (t) => {
  const ctx = asked(t, 2, [ask('RS-1', T1, [option('a', { supersedes: ['D-1', 'D-2'] })], { supersedes: ['D-1'] })], { decisions: [decision('D-1'), decision('D-2')] })
  reply(ctx, { 'RS-1': 'a' })
  assert.deepEqual([...ruling(ctx, 'RS-1').supersedes].sort(), ['D-1', 'D-2'])
})

// ---- 周のたどり（設計 §3「周の数え方」。上限は既定の 2 = 初回と 2 回の再試行） ----

// 手順は [種類, 値...]。wave: 裁定の提出と、落とす項目。reply: 回答。最後の停止を比べる。
const FIT_PAIR = fitted('RS-1', PAIR)
const WALKS = [
  ['問い 1 つに label', {}, [['wave', [dayQuestion()]], ['reply', { 'RS-1': '30 日' }]], 'complete'],
  ['問い 1 つに自由記述', {}, [['wave', [dayQuestion()]], ['reply', { 'RS-1': FREE }], ['wave', [fitted()]]], 'complete'],
  ['自由記述の書き直しが 1 度落ちて直る', {}, [['wave', [dayQuestion()]], ['reply', { 'RS-1': FREE }], ['wave', [fitted()], { 'RS-1': 'mapping' }], ['wave', [fitted()]]], 'complete'],
  ['自由記述の書き直しが続けて落ちる', {}, [['wave', [dayQuestion()]], ['reply', { 'RS-1': FREE }], ['wave', [fitted()], { 'RS-1': 'mapping' }], ['wave', [fitted()], { 'RS-1': 'mapping' }]], 'cycle_limit'],
  ['問いが 1 度落ちてから label', {}, [['wave', [dayQuestion()], { 'RS-1': 'decidable' }], ['wave', [dayQuestion()]], ['reply', { 'RS-1': '30 日' }]], 'complete'],
  ['問いが 1 度落ちてから自由記述の書き直しも落ちる', {}, [['wave', [dayQuestion()], { 'RS-1': 'decidable' }], ['wave', [dayQuestion()]], ['reply', { 'RS-1': FREE }], ['wave', [fitted()], { 'RS-1': 'mapping' }]], 'cycle_limit'],
  ['組の矛盾を裁定で閉じる', 'pair', [['pair'], ['wave', [pairRuling()]]], 'complete'],
  ['組の裁定が 1 度落ちて直る', 'pair', [['pair'], ['wave', [pairRuling()], { 'RS-1': 'insufficient_grounds' }], ['wave', [pairRuling()]]], 'complete'],
  ['組の裁定が毎周落ちる', 'pair', [['pair'], ['wave', [pairRuling()], { 'RS-1': 'insufficient_grounds' }], ['wave', [pairRuling()], { 'RS-1': 'insufficient_grounds' }]], 'cycle_limit'],
  ['組の矛盾を問いにして label', 'pair', [['pair'], ['wave', [pairQuestion()]], ['reply', { 'RS-1': '承認なし' }]], 'complete'],
  ['組の矛盾を問いにして自由記述（組と問いを 1 件の書き直しで満たす）', 'pair', [['pair'], ['wave', [pairQuestion()]], ['reply', { 'RS-1': '管理職は 60 日、ほかは承認あり' }], ['wave', [FIT_PAIR]]], 'complete'],
  ['組の問いが 1 度落ちる', 'pair', [['pair'], ['wave', [pairQuestion()], { 'RS-1': 'conflict' }], ['wave', [pairQuestion()]]], 'cycle_limit'],
  ['問いと組、label', 'both', [['wave', [dayQuestion('RS-2')], { pair: 'conflict' }], ['wave', [pairRuling()]], ['reply', { 'RS-2': '30 日' }]], 'complete'],
  ['問いと組、自由記述', 'both', [['wave', [dayQuestion('RS-2')], { pair: 'conflict' }], ['wave', [pairRuling()]], ['reply', { 'RS-2': FREE }], ['wave', [fitted('RS-2')]]], 'complete'],
  ['問いと組、自由記述の書き直しが落ちる', 'both', [['wave', [dayQuestion('RS-2')], { pair: 'conflict' }], ['wave', [pairRuling()]], ['reply', { 'RS-2': FREE }], ['wave', [fitted('RS-2')], { 'RS-2': 'mapping' }]], 'cycle_limit'],
]
for (const [what, kind, steps, want] of WALKS) {
  test(`周のたどり（${what}）: ${want}`, (t) => {
    const ctx = kind === 'pair' ? pairSetup(t) : kind === 'both' ? pairSetup(t, 2, { open: [{ id: 'O-T1', text: '期限は', searched: '入力' }] }) : setup(t, {}, 2)
    steps.forEach(([op, arg, verdicts], i) => {
      const b = begin(ctx)
      if (op === 'reply') {
        assert.equal(b.cause, 'question', `手 ${i + 1}: 回答待ちでない: ${JSON.stringify(b)}`)
        reply(ctx, arg)
      } else if (op === 'pair') {
        assert.equal(b.step, 'probe', `手 ${i + 1}`)
        judge(ctx, { pair: 'conflict' })
      } else {
        assert.equal(b.step, 'resolver', `手 ${i + 1}: resolver の番でない: ${JSON.stringify(b)}`)
        wave(ctx, arg, verdicts)
      }
    })
    const end = begin(ctx)
    assert.equal(end.step, null)
    assert.equal(end.stop === 'complete' ? 'complete' : end.cause, want)
  })
}

// ---- settle の裁定が flow に入る（本物の flow の CLI と往復する） ----

const FLOW_CLI = path.resolve(import.meta.dirname, '../.agents/skills/flow/scripts/flow-cli.mjs')
const flow = (...args) => {
  const r = spawnSync(process.execPath, [FLOW_CLI, ...args], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}
function withFlow(t, limit = 5) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'settle-flow-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const ctx = { d, state: path.join(d, 'state') }
  seedTriageContracts(ctx.state, { open: [{ id: 'O-T1', text: '期限は', searched: '入力' }], decisions: [decision('D-1')] })
  flow('init', '--state', ctx.state)
  const { kinds, closure, elements, open } = baseFlow()
  assert.equal(flow('check', '--state', ctx.state, '--result', put(d, 'flow.json', { kinds, closure, elements, open })).stop, 'complete')
  const i = run('init', '--state', ctx.state, '--limit', String(limit))
  assert.equal(i.code, 0, i.err)
  return ctx
}

test('flow との往復: 自由記述を当てはめた値と、保持規則の停止への回答は組み直しの波に入る。保留の保持規則は入らない', (t) => {
  const answersAfter = (ctx) => {
    assert.equal(status(ctx).stopped?.stop, 'complete', JSON.stringify(status(ctx).stopped))
    const b = flow('begin', '--state', ctx.state)
    return [b.purpose ?? null, (b.reflect?.answers ?? []).map((x) => [x.id, x.value, x.answer])]
  }
  const free = withFlow(t)
  wave(free, [dayQuestion()])
  reply(free, { 'RS-1': FREE })
  assert.equal(begin(free).step, 'resolver')
  wave(free, [fitted()])
  assert.deepEqual(answersAfter(free), ['reframe', [['RS-1', '一般は 30 日、管理職は 60 日', FREE]]])

  const ruled = withFlow(t)
  ingest(ruled, [hold()])
  judge(ruled)
  assert.equal(wave(ruled, [hold()], { 'RS-1': 'value_as_method' }).cause, 'hold_failed')
  reply(ruled, { 'RS-1': '既定のまま' })
  wave(ruled, [internal()])
  assert.equal(ruling(ruled, 'RS-1').answer, '既定のまま')
  assert.deepEqual(answersAfter(ruled), ['reframe', [['RS-1', 'v', '既定のまま']]])

  const held = withFlow(t)
  wave(held, [dayQuestion()])
  reply(held, { 'RS-1': '保留' })
  assert.equal(begin(held).step, 'resolver')
  wave(held, [hold()])
  assert.deepEqual(answersAfter(held), [null, []])
})
