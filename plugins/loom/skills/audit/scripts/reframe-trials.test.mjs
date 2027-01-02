// 段の手の往復（reframe）で試行・上限・受理済みの結果を引き継ぐこと、開いた呼び出しがある間の reframe を拒むこと、
// Workflow の結果をその呼び出し（call）に結び付けること。
// 期待値は「1 回目の手 4 の終わりに台帳から写した値」と比べる（数値を書き込まない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LAYER_IDS, readContract } from '../../ledger/scripts/api.mjs'
import { cli, defaultFile, defaultPlan, fakeAgent, putFile, runWorkflow, setup, validGoalContract, words } from './test-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DOC_LENSES = path.join(HERE, '..', 'references', 'doc-lenses.json')
const GOAL_REL = 'out/goal/goal.json'
const QUOTE = 'エラー時に終了状態 2 を返す。'
const PRD_TEXT = `# 要求\n\n${QUOTE}\n`
const PRD2_TEXT = '# 要求2\n\n入力が空なら終了状態 2 を返す。\n'
const DEC_TEXT = '# 決定\n\nエラー時は終了状態 2。\n'
const handLayers = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, o[l] || []]))

// ---------------- 台帳の読み方 ----------------
// status に無い欄（単位の attempts・read、round_start、plan_attempts、pending）は台帳を直に読む。phase_start は契約で読む。
const ledgerFile = (s) => path.join(s.state, 'audit', 'ledger.json')
const phaseFile = (s) => path.join(s.state, 'out', 'audit', 'phase.json')
const ledger = (s) => JSON.parse(readFileSync(ledgerFile(s), 'utf8'))
const raw = (s) => ({ ledger: readFileSync(ledgerFile(s), 'utf8'), phase: readFileSync(phaseFile(s), 'utf8') })
const targetUnits = (L) => Object.values(L.assets).filter((a) => !a.context)
// 往復で引き継ぐ値。
function runState(s) {
  const L = ledger(s)
  const ph = readContract(s.state, KIND.AUDIT_PHASE)
  return {
    agents_total: L.agents.length,
    phase_used: L.agents.length - ph.phase_start.agents,
    cycles_used: L.cycle - L.round_start,
    plan_attempts: L.plan_attempts,
    full_review: L.full_review && { state: L.full_review.state, attempts: L.full_review.attempts, cause: L.full_review.cause ?? null },
    units: Object.fromEntries(targetUnits(L).map((a) => [a.path, { state: a.state, attempts: a.attempts, read: a.read ? a.read.id : null }])),
  }
}
const fresh = (s) => {
  const L = ledger(s)
  const ph = readContract(s.state, KIND.AUDIT_PHASE)
  return { phase_used: L.agents.length - ph.phase_start.agents, cycles_used: L.cycle - L.round_start, plan_attempts: L.plan_attempts }
}

// ---------------- 段の手の往復の道具 ----------------
// 手 4（対象は goal と PRD）と手 2（対象は decisions.md）を同じ stateDir で行き来する。
function handRun(t, { files = { 'prd.md': PRD_TEXT }, lenses = true, goalRows = true, init = [] } = {}) {
  const s = setup(t, { init: false, files, phase: 'prd-h4' })
  const dec = putFile(s.repo, 'decisions.md', DEC_TEXT)
  const h4 = (frame = 'b1|c1') => ({ frame, runnable: false, goal_text_rel: GOAL_REL, basis: handLayers({ prd: [GOAL_REL] }), targets: handLayers({ goal: [GOAL_REL], prd: s.targetPaths }), ...(goalRows ? { goal_rows: true } : {}) })
  const h2 = { frame: 'b0|c0', runnable: false, goal_text_rel: GOAL_REL, basis: handLayers({ prd: [GOAL_REL] }), targets: handLayers({ goal: [GOAL_REL], prd: [dec] }) }
  const lensArgs = lenses ? ['--lenses', DOC_LENSES] : []
  const r = cli(...s.initArgv, '--stage', 'prd', ...lensArgs, '--stage-hand', JSON.stringify(h4()), ...init)
  assert.equal(r.code, 0, JSON.stringify(r))
  const reframe = (phase, hand, targets) => cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', phase, ...targets.flatMap((f) => ['--target', f]), ...lensArgs, '--stage-hand', JSON.stringify(hand))
  const toH2 = () => {
    const rf = reframe('prd-h2', h2, [dec])
    assert.equal(rf.code, 0, JSON.stringify(rf))
    assert.equal(rf.kept, false, '手 2 への reframe が枠を保った（往復にならない）')
    return rf
  }
  const toH4 = (frame) => {
    const rf = reframe('prd-h4', h4(frame), s.targetPaths)
    assert.equal(rf.code, 0, JSON.stringify(rf))
    assert.equal(rf.kept, false, '手 4 への reframe が枠を保った（往復にならない）')
    return rf
  }
  // 往復: 手 2 へ移り、手 2 を流して（役を起動して段の起動数を進め）、手 4 へ戻る。
  const roundTrip = async ({ beforeBack = () => {}, frame } = {}) => {
    toH2()
    await s.drive({}, { maxSteps: 12, onProbe: () => null })
    assert.equal(ledger(s).pending, null, '手 2 の呼び出しが開いたまま')
    beforeBack()
    return toH4(frame)
  }
  return { s, dec, h4, h2, reframe, toH2, toH4, roundTrip }
}

// 全ての意図を通す probe の答え（lenses.test.mjs の answerAll と同じ形。群は作らない）。
const answerAll = (s) => (n) => {
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
  if (q.stage_label === 'group') return { schema: 1, bundle_id: q.bundle_id, judgments: [], undecided: [], groups: { groups: [{ id: '1', layer: 'prd', root_cause: '終了状態の記述', keys: q.group.keys }], unassigned: [] } }
  return {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => ({
      intent_id: it.id, key: it.key,
      verdict: it.kind === 'finding' ? 'keep' : it.kind === 'alias' ? 'yes' : it.kind === 'subject' ? 'consistent' : it.kind === 'premise' ? 'satisfied' : 'supported',
      summary: '確かめた', quote: QUOTE, support: it.kind === 'goal' ? it.related : [], added_findings: [],
      confirm: it.kind === 'finding' && it.verify.mode !== 'none' ? { verdict: 'agree', quote: QUOTE, reason: '本文と一致' } : null,
    })),
    undecided: [],
    groups: null,
  }
}

// 受け付けられない提出（ファイルの段は seen が空、全文レビューは形が違う）。
const REJECT_ALL = { file: () => '{"seen":[]}', full_review: () => '{"bad":1}' }
const onlyPrd2Rejected = (tasks = []) => ({ file: ({ task }) => { tasks.push(task.unit.path); return task.unit.path === 'prd2.md' ? '{"seen":[]}' : defaultFile(task) } })
const TWO_FILES = { 'prd.md': PRD_TEXT, 'prd2.md': PRD2_TEXT }

// ---------------- 同一枠 ----------------
test('同じ段・同じ枠の reframe（kept）は、試行・上限・段の残予算を保ち、役を起動し直さずに同じ停止へ戻る', async (t) => {
  const h = handRun(t)
  const first = await h.s.drive(REJECT_ALL, { maxSteps: 12, onProbe: () => null })
  assert.equal(first.stop && first.stop.stop, 'blocked', `前提: 手 4 が止まらない: ${JSON.stringify(first.stop)}`)
  const end1 = runState(h.s)
  assert.equal(end1.full_review.state, 'failed', '前提: 全文レビューが試行上限で閉じていない')
  assert.equal(end1.units['prd.md'].state, 'disclosed', '前提: 単位が試行上限で開示されていない')

  const rf = h.reframe('prd-h4', h.h4(), h.s.targetPaths)
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true)
  assert.deepEqual(runState(h.s), end1, 'kept の reframe が試行・予算を置き直した')

  const again = await h.s.drive(REJECT_ALL, { maxSteps: 12, onProbe: () => null })
  assert.equal(ledger(h.s).agents.length, end1.agents_total, 'kept の後に役を起動し直した')
  assert.deepEqual([again.stop && again.stop.stop, again.stop && again.stop.reasons], [first.stop.stop, first.stop.reasons])
})

// ---------------- 往復 ----------------
test('同じ版で手 4 が試行上限で止まった後の往復（手 4 → 手 2 → 手 4）は、1 回目の終わりの値から始め、役を起動せずに同じ停止へ戻る', async (t) => {
  const h = handRun(t)
  const first = await h.s.drive(REJECT_ALL, { maxSteps: 12, onProbe: () => null })
  assert.equal(first.stop && first.stop.stop, 'blocked', `前提: 手 4 が止まらない: ${JSON.stringify(first.stop)}`)
  const end1 = runState(h.s)
  assert.equal(end1.full_review.state, 'failed', '前提: 全文レビューが試行上限で閉じていない')
  assert.equal(end1.units['prd.md'].state, 'disclosed', '前提: 単位が試行上限で開示されていない')
  assert.ok(end1.phase_used > 0, '前提: 手 4 が役を起動していない')

  await h.roundTrip()
  const back = runState(h.s)
  assert.ok(back.agents_total > end1.agents_total, '前提: 手 2 が役を起動していない（段の予算の引き継ぎを観測できない）')
  assert.deepEqual(back.full_review, end1.full_review, '全文レビューの attempts・state・cause を引き継がない')
  assert.deepEqual(back.units, end1.units, '単位の attempts・state・read を引き継がない')
  assert.deepEqual(back.plan_attempts, end1.plan_attempts, 'plan_attempts を引き継がない')
  assert.equal(back.phase_used, end1.phase_used, '段の起動数（残予算）を引き継がない')
  assert.equal(back.cycles_used, end1.cycles_used, '周の消費を引き継がない')

  const again = await h.s.drive(REJECT_ALL, { maxSteps: 12, onProbe: () => null })
  assert.equal(ledger(h.s).agents.length, back.agents_total, '同じ入力で上限に達していたのに役を起動し直した')
  assert.deepEqual([again.stop && again.stop.stop, again.stop && again.stop.reasons], [first.stop.stop, first.stop.reasons], '同じ停止に戻らない')
  assert.deepEqual(runState(h.s).full_review, end1.full_review)
  assert.deepEqual(runState(h.s).units, end1.units)
})

test('部分成功の往復（2 単位の片方だけ受理）では、受理済みの単位を読み直さず、未完の単位の上限も戻らない', async (t) => {
  const h = handRun(t, { files: TWO_FILES })
  const tasks1 = []
  const first = await h.s.drive(onlyPrd2Rejected(tasks1), { maxSteps: 12, onProbe: () => null })
  assert.equal(first.probe && first.probe.step, 'probe', `前提: 手 4 が probe まで進まない: ${JSON.stringify(first.stop)}`)
  const end1 = runState(h.s)
  assert.equal(end1.units['prd.md'].state, 'seen', '前提: prd.md が受理されていない')
  assert.ok(end1.units['prd.md'].read, '前提: prd.md の読みが無い')
  assert.equal(end1.units['prd2.md'].state, 'disclosed', '前提: prd2.md が試行上限で開示されていない')

  await h.roundTrip()
  const back = runState(h.s)
  assert.deepEqual(back.units, end1.units, '受理済みの読みか、未完の単位の上限を引き継がない')
  assert.deepEqual(back.full_review, end1.full_review, '全文レビューを引き継がない')
  assert.equal(back.phase_used, end1.phase_used, '段の起動数を引き継がない')

  const tasks2 = []
  const agentsBefore = ledger(h.s).agents.length
  await h.s.drive(onlyPrd2Rejected(tasks2), { maxSteps: 12, onProbe: () => null })
  assert.deepEqual(tasks2, [], `往復の後に単位を読み直した: ${tasks2.join(', ')}`)
  assert.equal(ledger(h.s).agents.length, agentsBefore, '往復の後に役を起動し直した')
  const after = runState(h.s)
  assert.equal(after.units['prd.md'].read, end1.units['prd.md'].read, '受理済みの読みが別の読みに替わった')
  assert.deepEqual(after.units['prd2.md'], end1.units['prd2.md'], '未完の単位の上限が戻った')
})

test('同じ版で complete だった手 4 へ往復すると、役を起動せずに complete へ戻る', async (t) => {
  const h = handRun(t)
  const first = await h.s.drive({}, { maxSteps: 12, onProbe: answerAll(h.s) })
  assert.equal(first.stop && first.stop.stop, 'complete', `前提: 手 4 が complete にならない: ${JSON.stringify(first.stop)}`)
  const end1 = runState(h.s)

  await h.roundTrip()
  const agentsBefore = ledger(h.s).agents.length
  // goal_rows の手なので、確かめ終えていない goal の判定は戻した後に捨てられ、probe が問い直しうる（起動は伴わない）。
  const again = await h.s.drive({}, { maxSteps: 12, onProbe: answerAll(h.s) })
  assert.equal(ledger(h.s).agents.length, agentsBefore, `complete だった手へ戻ったのに役を起動した: ${again.steps.filter((x) => x.call).map((x) => x.next.step).join(',')}`)
  assert.equal(again.stop && again.stop.stop, 'complete', JSON.stringify(again.stop))
  assert.deepEqual(runState(h.s).units, end1.units)
})

// ---------------- 版変更の区別 ----------------
for (const changed of ['prd.md', 'prd2.md']) {
  const kept = changed === 'prd.md' ? 'prd2.md' : 'prd.md'
  test(`手 2 の間に ${changed} の本文が変わると、その単位だけ新規になり、${kept} は引き継ぎ、予算と周は新しい値になる`, async (t) => {
    const h = handRun(t, { files: TWO_FILES })
    const first = await h.s.drive(onlyPrd2Rejected(), { maxSteps: 12, onProbe: () => null })
    assert.equal(first.probe && first.probe.step, 'probe', `前提: 手 4 が probe まで進まない: ${JSON.stringify(first.stop)}`)
    const end1 = runState(h.s)
    const sig1 = ledger(h.s).full_review.sig
    assert.equal(end1.units['prd.md'].state, 'seen', '前提: prd.md が受理されていない')
    assert.equal(end1.units['prd2.md'].state, 'disclosed', '前提: prd2.md が開示されていない')

    await h.roundTrip({ beforeBack: () => writeFileSync(path.join(h.s.repo, changed), changed === 'prd.md' ? `${PRD_TEXT}終了状態は標準出力に書かない。\n` : `${PRD2_TEXT}空白だけの入力も空とみなす。\n`) })
    const L = ledger(h.s)
    const back = runState(h.s)
    assert.deepEqual(back.units[changed], { state: 'unseen', attempts: 0, read: null }, `本文の変わった ${changed} を新規にしない`)
    assert.deepEqual(back.units[kept], end1.units[kept], `本文の変わらない ${kept} を引き継がない`)
    assert.deepEqual(fresh(h.s), { phase_used: 0, cycles_used: 0, plan_attempts: {} }, '対象の集合が変わったのに段の予算・周・計画の試行を引き継いだ')
    if (L.full_review.sig !== sig1) assert.deepEqual(back.full_review, { state: 'open', attempts: 0, cause: null }, '全文レビューの sig が変わったのに新規にしない')
    else assert.deepEqual(back.full_review, end1.full_review, '全文レビューの sig が同じなのに引き継がない')

    // 新しい予算と周で、直した単位だけを読む（開示した単位の上限は戻らない）。
    const tasks = []
    await h.s.drive({ file: ({ task }) => { tasks.push(task.unit.path); return defaultFile(task) } }, { maxSteps: 12, onProbe: () => null })
    assert.deepEqual([...new Set(tasks)], [changed], `読んだ単位が直した単位だけでない: ${tasks.join(', ')}`)
  })
}

for (const [label, change, expectWhy] of [
  ['stage_hand.frame', { frame: 'b1|c2' }, '枠の指紋（frame）'],
  ['goal の版', { goal: 'goal-v2' }, '枠の指紋（goal の版）'],
]) {
  test(`${label}が変わると、往復で戻った手 4 の全体を新規に扱う`, async (t) => {
    const h = handRun(t, { files: TWO_FILES })
    const first = await h.s.drive(onlyPrd2Rejected(), { maxSteps: 12, onProbe: () => null })
    assert.equal(first.probe && first.probe.step, 'probe', `前提: 手 4 が probe まで進まない: ${JSON.stringify(first.stop)}`)
    const end1 = runState(h.s)
    assert.equal(end1.units['prd.md'].state, 'seen', '前提: prd.md が受理されていない')
    assert.equal(end1.units['prd2.md'].state, 'disclosed', '前提: prd2.md が開示されていない')

    if (change.goal) {
      h.toH2()
      await h.s.drive({}, { maxSteps: 12, onProbe: () => null })
      h.s.putGoal(validGoalContract({ version: change.goal }))
      const rf = h.reframe('prd-h4', h.h4(), h.s.targetPaths)
      assert.equal(rf.code, 0, JSON.stringify(rf))
      assert.equal(rf.goal_version, change.goal)
    } else {
      await h.roundTrip({ frame: change.frame })
    }
    const back = runState(h.s)
    for (const rel of Object.keys(TWO_FILES)) assert.deepEqual(back.units[rel], { state: 'unseen', attempts: 0, read: null }, `${expectWhy}が変わったのに ${rel} を引き継いだ`)
    assert.deepEqual(back.full_review, { state: 'open', attempts: 0, cause: null }, `${expectWhy}が変わったのに全文レビューを引き継いだ`)
    assert.deepEqual(fresh(h.s), { phase_used: 0, cycles_used: 0, plan_attempts: {} }, `${expectWhy}が変わったのに段の予算・周・計画の試行を引き継いだ`)
  })
}

// ---------------- 途中終了 ----------------
for (const kept of [true, false]) {
  test(`呼び出しが開いたままの reframe（${kept ? 'kept' : 'kept でない'}）は終了状態 2 で拒み、台帳を変えず、next が同じ call と args を返して再開できる`, async (t) => {
    const h = handRun(t)
    const n1 = cli('next', '--state', h.s.state)
    assert.equal(n1.code, 0, JSON.stringify(n1))
    assert.ok(n1.call_id, `前提: 呼び出しが開かない: ${JSON.stringify(n1)}`)
    const before = raw(h.s)

    const rf = kept ? h.reframe('prd-h4', h.h4(), h.s.targetPaths) : h.reframe('prd-h2', h.h2, [h.dec])
    assert.equal(rf.code, 2, `開いた呼び出しがあるのに reframe が通った: ${JSON.stringify(rf)}`)
    assert.ok(String(rf.error).includes(n1.call_id), `拒否の理由に開いた呼び出しの id が無い: ${rf.error}`)
    assert.deepEqual(raw(h.s), before, '拒んだ reframe が台帳か phase.json を変えた')

    const n2 = cli('next', '--state', h.s.state)
    assert.equal(n2.call_id, n1.call_id, 'next が別の呼び出しを返した')
    assert.deepEqual(n2.args, n1.args, 'next が別の args を返した')
    const res = await runWorkflow(n2.args, fakeAgent({}))
    const f = path.join(h.s.d, 'resume.json')
    writeFileSync(f, JSON.stringify(res))
    const g = cli('ingest', '--state', h.s.state, '--call', n2.call_id, '--result', f)
    assert.equal(g.code, 0, JSON.stringify(g))
    assert.equal(ledger(h.s).pending, null, '再開した呼び出しが閉じない')
  })
}

// ---------------- 結果と call の結び付け ----------------
const writeResult = (s, name, obj) => {
  const f = path.join(s.d, name)
  writeFileSync(f, JSON.stringify(obj))
  return f
}
test('正しい Workflow の返り値はその呼び出しの callId を持ち、ingest が通る', async (t) => {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  assert.ok(n.call_id, JSON.stringify(n))
  const res = await runWorkflow(n.args, fakeAgent({}))
  assert.equal(res.callId, n.call_id, `返り値の callId が呼び出しの id でない: ${JSON.stringify(res.callId)}`)
  const g = cli('ingest', '--state', s.state, '--call', n.call_id, '--result', writeResult(s, 'ok.json', res))
  assert.equal(g.code, 0, JSON.stringify(g))
  assert.equal(ledger(s).pending, null)
})

test('callId が一致しても起動記録の重複・改変は拒み、元の結果で閉じられる', async (t) => {
  const { s, n } = await openPlanCall(t)
  const res = await runWorkflow(n.args, fakeAgent({}))
  const [first, ...rest] = res.agents
  assert.ok(first)
  const before = raw(s)
  const ingest = (agents) => cli('ingest', '--state', s.state, '--call', n.call_id,
    '--result', writeResult(s, 'launch.json', { ...res, agents }))
  for (const rows of [[first, first, ...rest], [{ ...first, model: 'other' }, ...rest]]) {
    assert.equal(ingest(rows).code, 2)
    assert.deepEqual(raw(s), before)
  }
  assert.equal(ingest(res.agents).code, 0)
})

async function openFullReviewCall(t) {
  const s = setup(t)
  const n1 = cli('next', '--state', s.state)
  const r1 = await runWorkflow(n1.args, fakeAgent({ full_review: () => null, file: () => null }))
  const g1 = cli('ingest', '--state', s.state, '--call', n1.call_id, '--result', writeResult(s, 'r1.json', { ...r1, callId: n1.call_id }))
  assert.equal(g1.code, 0, `前提: 1 つ目の呼び出しを閉じられない: ${JSON.stringify(g1)}`)
  const n2 = cli('next', '--state', s.state)
  assert.equal(n2.step, 'full_review', `前提: 全文レビューの呼び出しが開かない: ${JSON.stringify(n2)}`)
  assert.notEqual(n2.call_id, n1.call_id)
  return { s, n: n2, other: { ...r1, callId: n1.call_id } }
}
async function openPlanCall(t) {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'plan', `前提: 計画の呼び出しが開かない: ${JSON.stringify(n)}`)
  return { s, n, other: null }
}
const withoutCallId = async (n) => {
  const args = structuredClone(n.args)
  delete args.callId
  const res = await runWorkflow(args, fakeAgent({}))
  assert.equal(res.callId, null, `args に callId が無いのに返り値の callId が null でない: ${JSON.stringify(res.callId)}`)
  assert.deepEqual(res.agents, [], 'args が壊れているのに役を起動した')
  return res
}
for (const [label, open, make] of [
  ['callId だけを写して起動記録を省いた結果', openPlanCall, ({ n }) => ({ callId: n.call_id, agents: [] })],
  ['計画の呼び出しへの手書きの {agents:[]}', openPlanCall, () => ({ agents: [] })],
  ['計画の呼び出しへの、args から callId を抜いて流した結果', openPlanCall, ({ n }) => withoutCallId(n)],
  ['全文レビューの呼び出しへの手書きの {agents:[]}', openFullReviewCall, () => ({ agents: [] })],
  ['全文レビューの呼び出しへの、別の呼び出しの callId を持つ結果', openFullReviewCall, ({ other }) => other],
  ['全文レビューの呼び出しへの、args から callId を抜いて流した結果', openFullReviewCall, ({ n }) => withoutCallId(n)],
]) {
  test(`${label}は ingest が終了状態 2 で拒み、呼び出しを開いたまま試行も消費しない`, async (t) => {
    const ctx = await open(t)
    const { s, n } = ctx
    const result = await make(ctx)
    const before = raw(s)
    const L0 = ledger(s)
    const g = cli('ingest', '--state', s.state, '--call', n.call_id, '--result', writeResult(s, 'bad.json', result))
    assert.equal(g.code, 2, `結び付いていない結果を ingest が受けた: ${JSON.stringify(g)}`)
    assert.deepEqual(raw(s), before, '拒んだ ingest が台帳か phase.json を変えた')
    const L = ledger(s)
    assert.equal(L.pending && L.pending.call_id, n.call_id, '呼び出しが閉じた')
    assert.deepEqual(L.plan_attempts, L0.plan_attempts, 'plan_attempts を消費した')
    assert.deepEqual(L.full_review && L.full_review.attempts, L0.full_review && L0.full_review.attempts, '全文レビューの試行を消費した')
    const n2 = cli('next', '--state', s.state)
    assert.deepEqual([n2.call_id, n2.args], [n.call_id, n.args], 'next が同じ呼び出しと args を返さない')
  })
}

// ---------------- 二重提出 ----------------
test('同じ task の 2 回目の submit は拒まれ、accepted を二重に数えない', (t) => {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'plan', JSON.stringify(n))
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  assert.equal(c.code, 0, JSON.stringify(c))
  const task = c.tasks[0]
  const q = cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', task.id)
  writeFileSync(task.result_path, JSON.stringify(defaultPlan(q.inputs)))
  const sw = words(c.submit_cmd)
  const submit = () => cli(...sw.slice(sw.indexOf('submit')), '--task', task.id)
  const s1 = submit()
  assert.equal(s1.code, 0, JSON.stringify(s1))
  assert.equal(s1.ok, true, JSON.stringify(s1))
  const mid = ledger(s)
  assert.equal(mid.pending.accepted, 1)
  const s2 = submit()
  assert.equal(s2.code, 2, `2 回目の submit が通った: ${JSON.stringify(s2)}`)
  const L = ledger(s)
  assert.equal(L.pending.accepted, 1, 'accepted を二重に数えた')
  assert.deepEqual(L.plan_attempts, mid.plan_attempts)
  assert.equal(L.agents.length, mid.agents.length)
})

test('閉じた呼び出しの 2 回目の ingest は拒まれ、台帳を変えない', async (t) => {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  const res = await runWorkflow(n.args, fakeAgent({}))
  const f = writeResult(s, 'once.json', { ...res, callId: n.call_id })
  const g1 = cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f)
  assert.equal(g1.code, 0, JSON.stringify(g1))
  const before = raw(s)
  const g2 = cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f)
  assert.equal(g2.code, 2, `閉じた呼び出しの 2 回目の ingest が通った: ${JSON.stringify(g2)}`)
  assert.deepEqual(raw(s), before, '2 回目の ingest が台帳を変えた')
})

// ---------------- 正規の回答による再開 ----------------
test('往復で引き継いだ計画の試行上限は、answer --id attempts:plan の後に計画役を再び起動できる', async (t) => {
  // 呼ぶ側の観点（--lenses）があると計画の上限は plan_skipped で飛ばされるので、観点なしで流す。
  const h = handRun(t, { lenses: false })
  const first = await h.s.drive({ plan: () => '{"bad":1}' }, { maxSteps: 12, onProbe: () => null })
  assert.equal(first.stop && first.stop.stop, 'needs_input', `前提: 計画の試行上限で止まらない: ${JSON.stringify(first.stop)}`)
  assert.ok(first.stop.questions.some((q) => q.id === 'attempts:plan'), '前提: attempts:plan の問いが無い')
  const end1 = runState(h.s)

  await h.roundTrip()
  assert.deepEqual(runState(h.s).plan_attempts, end1.plan_attempts, '計画の試行を引き継がない')
  const agentsBack = ledger(h.s).agents.length
  const stop = cli('next', '--state', h.s.state)
  assert.equal(stop.stop, 'needs_input', `引き継いだ計画の上限で止まらない: ${JSON.stringify(stop)}`)
  assert.ok(stop.questions.some((q) => q.id === 'attempts:plan'))
  assert.equal(ledger(h.s).agents.length, agentsBack, '上限の計画役を起動し直した')

  const a = cli('answer', '--state', h.s.state, '--id', 'attempts:plan', '--text', '計画の入力を直した')
  assert.equal(a.code, 0, JSON.stringify(a))
  const n = cli('next', '--state', h.s.state)
  assert.equal(n.step, 'plan', `回答の後に計画役の呼び出しが開かない: ${JSON.stringify(n)}`)
  const res = await runWorkflow(n.args, fakeAgent({}))
  const g = cli('ingest', '--state', h.s.state, '--call', n.call_id, '--result', writeResult(h.s, 'replan.json', { ...res, callId: n.call_id }))
  assert.equal(g.code, 0, JSON.stringify(g))
  const L = ledger(h.s)
  assert.ok(L.agents.slice(agentsBack).some((x) => x.role === 'planner'), '回答の後に計画役を起動していない')
  assert.ok(L.plan, '回答の後の計画が受理されない')
})

test('往復で引き継いだ起動数の上限は、config --max-agents-total で上げれば引き継いだ起動数の上で波を開ける', async (t) => {
  const h = handRun(t, { init: ['--max-agents-total', '2'] })
  const first = await h.s.drive({}, { maxSteps: 12, onProbe: () => null })
  assert.equal(first.stop && first.stop.stop, 'limit', `前提: 起動数の上限で止まらない: ${JSON.stringify(first.stop)}`)
  const end1 = runState(h.s)
  assert.equal(end1.phase_used, 2, '前提: 手 4 が上限まで起動していない')

  await h.roundTrip()
  assert.equal(runState(h.s).phase_used, end1.phase_used, '段の起動数を引き継がない')
  const agentsBack = ledger(h.s).agents.length
  const stop = cli('next', '--state', h.s.state)
  assert.equal(stop.stop, 'limit', `引き継いだ起動数の上限で止まらない: ${JSON.stringify(stop)}`)
  assert.equal(ledger(h.s).agents.length, agentsBack)

  const c = cli('config', '--state', h.s.state, '--max-agents-total', '3')
  assert.equal(c.code, 0, JSON.stringify(c))
  const n = cli('next', '--state', h.s.state)
  assert.ok(n.call_id, `上限を上げた後に波が開かない: ${JSON.stringify(n)}`)
  // 呼び出しの中の次の波も段の起動数に数えるので、流し切っても引き継いだ 2 体の上に 1 体だけ起動する。
  const res = await runWorkflow(n.args, fakeAgent({}))
  const g = cli('ingest', '--state', h.s.state, '--call', n.call_id, '--result', writeResult(h.s, 'raised.json', { ...res, callId: n.call_id }))
  assert.equal(g.code, 0, JSON.stringify(g))
  assert.equal(ledger(h.s).agents.length, agentsBack + 1, '引き継いだ起動数（2）の上の残り（3 − 2 = 1）を超えて起動した')
  const again = cli('next', '--state', h.s.state)
  assert.equal(again.stop, 'limit', `上げた上限まで使った後に limit で止まらない: ${JSON.stringify(again)}`)
})
