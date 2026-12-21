// loom P2c の verify の側のテスト（P2c の最小の実装の設計 §5・§10）。
// 段の再現（stage-repro）が audit の follow-up の記録から振る舞いの指摘を積み、write-findings が結果をちょうど 1 つの行き先へ振り分けること、
// 判定不能で段が止まらないこと、鍵が違えば前の結果を使わないこと、段の項が段の再現の外の mode に効かないことを、verify の CLI と本物の verify-run.js（偽の役）で確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { readFindings } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import * as contracts from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { cli, goalFixture, setup } from '../plugins/loom/skills/verify/scripts/test-harness.mjs'

const KEY = (o = {}) => {
  const k = { run: 1, stage: 'test', entry: 1, round: 1, basis: 'b1', target: 't1', check: 'c1', ...o }
  return `${k.run}:${k.stage}:${k.entry}:${k.round}:4:${k.basis}:${k.target}:${k.check}`
}

const fitem = (key, cls, claim, extra = {}) => ({
  key, class: cls, claim, layer: 'test', severity: 'high', path: 'src/app.test.mjs', quote: '// test', basis: null, cause: null, command: null, ...extra,
})

// audit の follow-up の記録（AUDIT_FOLLOWUPS）を段の置き場に fixture として置く。
function putAuditFollowups(state, { stage = 'test', run = 1, entry = 1, round = 1, items }) {
  const d = path.join(state, 'out', 'audit', 'stages', stage)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, `followups-${run}-${entry}-${round}-4-llm.json`), JSON.stringify({ schema: 1, run, entry, round, hand: 4, check: 'llm', items, reproduced: [] }, null, 1))
}
const readVerifyFollowups = (state, { stage = 'test', run = 1, entry = 1, round = 1 } = {}) => JSON.parse(readFileSync(path.join(state, 'out', 'verify', 'stages', stage, `followups-${run}-${entry}-${round}-4-repro.json`), 'utf8'))
const stageRecord = (state, { stage = 'test', round = 1 } = {}) => readFindings(state).find((x) => x.stage === stage && x.data.check === 'repro' && x.data.round === round) || null

const handArgs = ({ stage = 'test', run = 1, entry = 1, round = 1 } = {}) => ['--stage', stage, '--run', String(run), '--entry', String(entry), '--round', String(round)]
const stageRepro = (s, o = {}, key = KEY(o)) => cli('stage-repro', '--state', s.state, '--repo', s.repo, ...handArgs(o), '--key', key)
const writeStage = (s, o = {}, key = KEY(o)) => cli('write-findings', '--state', s.state, ...handArgs(o), '--key', key)

// 指摘の claim で結果を決める役。null を返せば結果を出さない（試行の上限へ）。
const evid = (writeEvidence, id) => { writeEvidence(`r-${id}.log`, `reproduced ${id}\n`); return [{ path: `evidence/r-${id}.log`, description: '再現ログ' }] }
const VERDICTS = {
  reproduced: ({ task, writeEvidence }) => ({ finding_id: task.id, verdict: 'reproduced', evidence_level: 5, command: 'node src/app.mjs bad', summary: '再現した', cleanup_done: true, evidence: evid(writeEvidence, task.id), notes: '' }),
  not_reproduced: ({ task }) => ({ finding_id: task.id, verdict: 'not_reproduced', evidence_level: 3, command: 'node src/app.mjs ok', summary: '再現しなかった', cleanup_done: true, evidence: [], notes: '' }),
  no_command: ({ task }) => ({ finding_id: task.id, verdict: 'not_reproduced', evidence_level: 3, command: '', summary: '再現しなかった（command なし）', cleanup_done: true, evidence: [], notes: '' }),
  not_applicable: ({ task }) => ({ finding_id: task.id, verdict: 'not_applicable', evidence_level: 1, command: '', summary: '当てはまらない', cleanup_done: true, evidence: [], notes: '' }),
  none: () => null,
}
function reproHandlers(byClaim, seen = []) {
  return {
    repro: (ctx) => {
      seen.push({ id: ctx.task.id, claim: ctx.inputs.finding.claim, origin: ctx.inputs.finding.origin })
      const v = byClaim[ctx.inputs.finding.claim]
      return (VERDICTS[v] || VERDICTS.reproduced)(ctx)
    },
  }
}

// ---------------- 判定と振り分け（§5 の write-findings の表） ----------------

const ROUTES = [
  // [指摘の鍵, claim, 役の結果, 期待する行き先]
  ['k-r', '再現する指摘', 'reproduced', { stage: true }],
  ['k-n', '再現しない指摘', 'not_reproduced', { class: 'not_reproduced', command: 'node src/app.mjs ok' }],
  ['k-c', 'command の無い指摘', 'no_command', { class: 'undetermined', cause: 'no_command' }],
  ['k-a', '当てはまらない指摘', 'not_applicable', { class: 'undetermined', cause: 'not_applicable' }],
  ['k-e', '結果の出ない指摘', 'none', { class: 'undetermined', cause: 'exhausted' }],
]

test('P2c repro-undetermined-not-stopping: 段の再現は判定不能でも complete で止まり、write-findings が結果ごとにちょうど 1 つの行き先へ振り分ける', async (t) => {
  const s = setup(t, { init: false })
  putAuditFollowups(s.state, {
    items: [
      ...ROUTES.map(([k, claim]) => fitem(k, 'awaiting_repro', claim)),
      fitem('k-nb', 'no_basis', '照らす先の無い文書の指摘', { layer: 'test' }),
    ],
  })
  const sr = stageRepro(s)
  assert.equal(sr.code, 0, JSON.stringify(sr))

  const seen = []
  const r = await s.drive(reproHandlers(Object.fromEntries(ROUTES.map(([, c, v]) => [c, v])), seen), { maxSteps: 10 })
  assert.equal(r.stop && r.stop.stop, 'complete', `判定不能で段の再現が止まった: ${JSON.stringify(r.stop)}`)
  assert.ok(!seen.some((x) => x.claim === '照らす先の無い文書の指摘'), 'awaiting_repro でない項を再現に回した')

  const wf = writeStage(s)
  assert.equal(wf.code, 0, JSON.stringify(wf))
  const rec = stageRecord(s.state)
  assert.ok(rec, '段の記録（findings-1-1-1-4-repro.json）が無い')
  assert.equal(rec.data.method, 'machine')
  assert.deepEqual(rec.data.findings.map((f) => [f.claim, f.layer, f.severity, f.path, f.quote]), [['再現する指摘', 'test', 'high', 'src/app.test.mjs', '// test']])

  const fu = readVerifyFollowups(s.state)
  assert.ok(contracts.FOLLOWUPS_SCHEMA, 'contracts.mjs に FOLLOWUPS_SCHEMA が無い')
  assert.deepEqual(contracts.check(contracts.FOLLOWUPS_SCHEMA, fu), [])
  assert.deepEqual([fu.hand, fu.check], [4, 'repro'])
  assert.deepEqual(fu.reproduced, ['k-r'])
  const byKey = Object.fromEntries(fu.items.map((x) => [x.key, x]))
  for (const [k, , , want] of ROUTES) {
    if (want.stage) { assert.equal(byKey[k], undefined, `${k} が follow-up にも出た`); continue }
    assert.ok(byKey[k], `${k} が follow-up に無い: ${JSON.stringify(fu.items)}`)
    assert.equal(byKey[k].class, want.class, k)
    if (want.cause) assert.equal(byKey[k].cause, want.cause, k)
    if (want.command) assert.equal(byKey[k].command, want.command, k)
  }
  assert.equal(fu.items.length, ROUTES.length - 1, 'ちょうど 1 つの行き先でない項がある')
})

// 段の再現が complete で止まり、その鍵（stage_key）と --key が合うときだけ書く（途中や別の手の結果を段の記録にしない）。
test('P2c write-findings(verify): 段の再現が complete の前と、鍵が段の再現の鍵と違うときは拒んで何も書かず、complete の後に正しい鍵なら書く', async (t) => {
  const s = setup(t, { init: false })
  putAuditFollowups(s.state, { items: [fitem('k-1', 'awaiting_repro', '再現する指摘')] })
  assert.equal(stageRepro(s).code, 0)
  const early = writeStage(s)
  assert.notEqual(early.code, 0, `complete の前に書いた: ${JSON.stringify(early)}`)
  assert.equal(stageRecord(s.state), null, '拒んだのに段の記録を書いた')
  assert.throws(() => readVerifyFollowups(s.state), '拒んだのに follow-up の記録を書いた')

  assert.equal((await s.drive(reproHandlers({}))).stop.stop, 'complete')
  const wrong = writeStage(s, {}, KEY({ target: 't-other' }))
  assert.notEqual(wrong.code, 0, `鍵の違う write-findings を受けた: ${JSON.stringify(wrong)}`)
  assert.equal(stageRecord(s.state), null, '鍵の違う呼び出しで段の記録を書いた')

  const ok = writeStage(s)
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(stageRecord(s.state).data.findings.length, 1)
})

test('P2c repro-undetermined-not-stopping: 再現を待つ指摘が 0 件でも、段の記録と follow-up の記録を両方書く', (t) => {
  const s = setup(t, { init: false })
  putAuditFollowups(s.state, { items: [] })
  assert.equal(stageRepro(s).code, 0)
  assert.equal(cli('next', '--state', s.state).stop, 'complete')
  assert.equal(writeStage(s).code, 0)
  assert.deepEqual(stageRecord(s.state).data.findings, [])
  assert.deepEqual(readVerifyFollowups(s.state).items, [])
})

test('P2c stage-repro: audit の follow-up の記録が無ければ blocked（input）で拒む', (t) => {
  const s = setup(t, { init: false })
  const sr = stageRepro(s)
  assert.notEqual(sr.code, 0, JSON.stringify(sr))
  assert.equal(sr.stop, 'blocked')
  assert.equal(sr.cause, 'input')
})

test('P2c repro-undetermined-not-stopping: 進みの無い呼び出しが続いても段の再現は blocked にならず complete、結果の無い項は not_run になり、その後の full も fail_streak を持ち越さない', async (t) => {
  const s = setup(t, { init: false })
  putAuditFollowups(s.state, { items: [fitem('k-1', 'awaiting_repro', '役が何も返さない指摘')] })
  assert.equal(stageRepro(s).code, 0)
  // Workflow が何も返さない呼び出しを 2 回（MAX_FAIL_STREAK）続ける
  let n = null
  for (let i = 0; i < 4; i++) {
    n = cli('next', '--state', s.state)
    if (n.stop) break
    assert.equal(n.step, 'repro', JSON.stringify(n))
    const f = path.join(s.d, `empty-${i}.json`)
    writeFileSync(f, JSON.stringify({ notes: [] }))
    assert.equal(cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f).code, 0)
  }
  assert.equal(n.stop, 'complete', JSON.stringify(n))
  // 結果の無いまま fail_streak の上限で complete になった項は「判定できなかった（not_run）」で、段の記録は 0 件で書く
  assert.equal(writeStage(s).code, 0)
  assert.deepEqual(stageRecord(s.state).data.findings, [])
  const fu = readVerifyFollowups(s.state)
  assert.deepEqual(fu.items.map((x) => [x.key, x.class, x.cause]), [['k-1', 'undetermined', 'not_run']])
  assert.deepEqual(fu.reproduced, [])

  assert.equal(cli('full', '--state', s.state).code, 0)
  const after = cli('next', '--state', s.state)
  assert.ok(!(after.stop === 'blocked' && after.cause === 'failure'), `fail_streak を持ち越して blocked: ${JSON.stringify(after)}`)
})

// ---------------- repro-key-fresh（§5 の判定と鍵） ----------------

for (const [label, o] of [
  ['同じ手の版の変化', { target: 't2' }],
  ['別の周', { round: 2 }],
  ['別の段', { stage: 'impl' }],
]) {
  test(`P2c repro-key-fresh: ${label}では前の再現の結果を使わず、別の id の項として流し直す`, async (t) => {
    const s = setup(t, { init: false })
    const items = [fitem('k-1', 'awaiting_repro', '同じ鍵の指摘')]
    putAuditFollowups(s.state, { items })
    assert.equal(stageRepro(s).code, 0)
    const seen1 = []
    assert.equal((await s.drive(reproHandlers({}, seen1))).stop.stop, 'complete')
    assert.equal(writeStage(s).code, 0)
    assert.equal(stageRecord(s.state).data.findings.length, 1)

    putAuditFollowups(s.state, { ...o, items })
    assert.equal(stageRepro(s, o).code, 0, label)
    const n = cli('next', '--state', s.state)
    assert.equal(n.step, 'repro', `${label}で前の結果を使った: ${JSON.stringify(n)}`)
    const seen2 = []
    assert.equal((await s.drive(reproHandlers({}, seen2))).stop.stop, 'complete')
    assert.equal(seen2.length, 1, JSON.stringify(seen2))
    assert.notEqual(seen2[0].id, seen1[0].id, '鍵が違うのに同じ id の項')
    assert.match(seen2[0].id, /^S[0-9a-f]{12}$/)
    assert.equal(writeStage(s, o).code, 0)
    assert.equal(stageRecord(s.state, { stage: o.stage || 'test', round: o.round || 1 }).data.findings.length, 1)
  })
}

// ---------------- repro-stage-items-scoped（§5。段の項は段の再現の外の mode に効かない） ----------------

const REPRO_CRITERIA = [{ id: 'AC2', text: 'twice(2) が 4 を返す', cites: [{ source: 'request', quote: 'app が値を返すこと' }], kind: 'repro', symptom: { text: 'twice を呼ぶと未定義で落ちる', cites: [{ source: 'request', quote: 'app が値を返すこと' }] } }]

test('P2c repro-stage-items-scoped: 段の鍵が残ったまま symptom を流しても、段の項を流さず、症状の項を絞らない', async (t) => {
  const s = setup(t, { goal: goalFixture({ criteria: [...goalFixture().criteria, ...REPRO_CRITERIA] }), args: ['--mode', 'symptom'] })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  putAuditFollowups(s.state, { items: [fitem('k-1', 'awaiting_repro', '段の振る舞いの指摘')] })
  assert.equal(stageRepro(s).code, 0)
  assert.equal(cli('symptom', '--state', s.state).code, 0)
  const seen = []
  const r = await s.drive(reproHandlers({}, seen))
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.ok(seen.some((x) => x.origin === 'symptom'), `症状の項が流れない: ${JSON.stringify(seen)}`)
  assert.ok(!seen.some((x) => x.origin === 'stage'), `symptom で段の項を流した: ${JSON.stringify(seen)}`)
})

test('P2c repro-stage-items-scoped: 段の再現を書き終えた後の full は段の項（上限・未実行のものを含む）を流さない', async (t) => {
  const s = setup(t, { init: false })
  putAuditFollowups(s.state, { items: [fitem('k-1', 'awaiting_repro', '再現する指摘'), fitem('k-2', 'awaiting_repro', '結果の出ない指摘')] })
  assert.equal(stageRepro(s).code, 0)
  assert.equal((await s.drive(reproHandlers({ 結果の出ない指摘: 'none' }))).stop.stop, 'complete')
  assert.equal(writeStage(s).code, 0)

  assert.equal(cli('full', '--state', s.state).code, 0)
  const seen = []
  const r = await s.drive(reproHandlers({}, seen), { maxSteps: 10 })
  // full が repro の段まで届いて終わったこと（届く前に止まると seen が空のまま通るため）
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.ok(!seen.some((x) => x.origin === 'stage'), `full で段の項を流した: ${JSON.stringify(seen)}`)
})
