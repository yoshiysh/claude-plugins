// settle の CLI（init・begin・ingest・absorb）の流れと停止規則の fixture のテスト。前段（triage・flow）と probe の契約を置くので、
// 複数のスキルのファイルを読む tests/ に置く（INV-1）。停止規則は設計文書「停止規則」の表と、モデル（tests/formal/prd-spec-split/Design.tla）の変異に対応する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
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

test('answer（問いの停止 = Resume）: 回答を問いの裁定に写し、周を 1 つ使って complete まで進む', (t) => {
  const ctx = setup(t, {}, 3)
  ingest(ctx, [question()])
  answer(ctx)
  const before = counters(ctx)
  assert.equal(answerCmd(ctx, []).code, 2, '欠けた問いは拒む')
  assert.equal(answerCmd(ctx, [{ id: 'RS-1', text: 'a' }, { id: 'RS-9', text: 'x' }]).code, 2, '知らない id は拒む')
  assert.deepEqual(counters(ctx), before, '拒んだら何も書かない')
  const a = answerCmd(ctx, [{ id: 'RS-1', text: 'a にする' }])
  assert.equal(a.code, 0, a.err)
  assert.equal(a.json.by, 'user')
  const after = counters(ctx)
  assert.deepEqual(after, { ...before, rounds: before.rounds + 1 })
  assert.equal(readContract(ctx.state, KIND.SETTLE_RESOLUTIONS).resolutions[0].answer, 'a にする')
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
