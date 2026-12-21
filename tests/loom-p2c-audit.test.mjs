// loom P2c の audit の側のテスト（P2c の最小の実装の設計 §4・§10）。
// 段の手の印 --stage-hand、照らす先の文 basis の受け付け、write-findings の振り分け（段の記録と follow-up）、段・手ごとの枠の保持、
// mode の流れが今のまま動くこと（HEAD 13a0d69b で取った値との一致）を、audit の CLI と本物の audit-run.js（偽の役）で確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LAYER_IDS, readContract, readFindings } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import * as contracts from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import {
  cli, defaultFile, defaultPlan, defaultUnitVerify, fakeAgent, putFile, runWorkflow, setup,
} from '../plugins/loom/skills/audit/scripts/test-harness.mjs'

const GOAL_TEXT_REL = 'out/goal/goal.json'
const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/loom-p2c-mode-golden.json', import.meta.url), 'utf8'))

// loom が手に載せる stage_hand（設計 §3）と同じ形。層の鍵は LAYER_IDS の全て、path は repo からの相対を絶対にして渡す。
function stageHand(repo, { frame = 'b1|c1', runnable = false, basis = {}, targets = {} } = {}) {
  const abs = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, (o[l] || []).map((p) => (p === GOAL_TEXT_REL ? p : path.join(repo, p)))]))
  return JSON.stringify({ frame, runnable, goal_text_rel: GOAL_TEXT_REL, basis: abs(basis), targets: abs(targets) })
}

// 段の手の audit を用意する。照らす先のファイル（basisFiles）は init の前に repo へ置く（読めなければ blocked）。
function setupStage(t, { files, basisFiles = {}, phase, stage = 'test', hand = {} }) {
  const s = setup(t, { files, phase, init: false, args: ['--stage', stage] })
  for (const [rel, text] of Object.entries(basisFiles)) putFile(s.repo, rel, text)
  const r = cli(...s.initArgv, '--stage-hand', stageHand(s.repo, hand))
  assert.equal(r.code, 0, `--stage-hand つきの init が通らない: ${JSON.stringify(r)}`)
  return s
}

const reframe = (s, { phase, target, stage = 'test', hand }) => {
  const r = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', phase, '--target', path.join(s.repo, target), '--stage', stage, '--stage-hand', stageHand(s.repo, hand))
  assert.equal(r.code, 0, JSON.stringify(r))
  return r
}

// probe の答えを意図の種類から組む。finding は keep・agree（confirmOf で上書き）、goal は supported。群は agree の指摘だけを 1 群に束ねる。
function answerOf(q, { quote, confirmOf = () => null, layer = 'test', added = [] } = {}) {
  const firstGoal = q.intents.find((it) => it.kind === 'goal')
  const factOf = (it) => q.facts.find((f) => f.id === it.basis[0]) || {}
  const confirmed = []
  const judgments = q.intents.map((it) => {
    if (it.kind === 'finding') {
      const fq = factOf(it).quote || quote
      const c = confirmOf(factOf(it)) || { verdict: 'agree', quote: fq, reason: '本文と一致' }
      if (c.verdict === 'agree') confirmed.push(...it.basis)
      return { intent_id: it.id, key: it.key, verdict: c.verdict === 'agree' ? 'keep' : 'drop', summary: '確認', quote: fq, support: [], added_findings: [], confirm: { quote: fq, reason: '確認', ...c } }
    }
    const verdict = { goal: 'supported', subject: 'consistent', premise: 'satisfied', alias: 'yes' }[it.kind]
    return { intent_id: it.id, key: it.key, verdict, summary: '確認', quote, support: it.kind === 'goal' ? it.related : [], added_findings: it === firstGoal ? added : [],
      // 足した指摘は confirm の agree が付いた判定でだけ確定する（実際の probe は足した指摘を持つ判定に confirm を流す。probe-core.mjs:102）
      confirm: it === firstGoal && added.length ? { verdict: 'agree', quote, reason: '足した指摘を確かめた' } : null }
  })
  return {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments,
    undecided: [],
    // 足した指摘の事実の key は取り込みで決まるので、同じ答えでは束ねない（次の群の問いが key を挙げる）
    groups: q.group.enabled && !added.length ? groupsOf(q.group.keys || confirmed, layer) : null,
  }
}
const groupsOf = (keys, layer) => ({ groups: keys.length ? [{ id: '1', layer, root_cause: '原因', keys }] : [], unassigned: [] })
const autoProbe = (s, opts) => (n) => answerOf(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), opts)

// plan・unit_verify・file の役が呼ばれた回数を数える handlers。
function counting(fileFn = defaultFile) {
  const n = { plan: 0, unit_verify: 0, file: [] }
  return {
    n,
    handlers: {
      plan: ({ inputs }) => { n.plan += 1; return defaultPlan(inputs) },
      unit_verify: ({ inputs }) => { n.unit_verify += 1; return defaultUnitVerify(inputs) },
      file: (ctx) => { n.file.push(ctx.task.unit.path || ctx.task.unit.id); return fileFn(ctx.task) },
    },
  }
}

const followupsOf = (state, stage, file) => {
  const p = path.join(state, 'out', 'audit', 'stages', stage, file)
  return JSON.parse(readFileSync(p, 'utf8'))
}
const stageRecord = (state, stage) => readFindings(state).find((x) => x.stage === stage && x.data.check === 'llm') || null

// ---------------- 枠（§4 H） ----------------

const DESIGN_TEXT = '# Test design\n\nSPEC-1 の境界値を 3 つのケースで確かめる。\n'
const TEST_TEXT = '// add(1, 2) が 3 を返すことを確かめるテスト。\nexport const cases = 3\n'
const SPEC_TEXT = '# Spec\n\nSPEC-1: add(1, 2) は 3 を返す。\n'
const twoPhaseFiles = { 'design.md': DESIGN_TEXT, 'app.test.mjs': TEST_TEXT }
const h2Hand = (frame) => ({ frame, runnable: false, basis: { test: ['spec.md'] }, targets: { test: ['design.md'], goal: [GOAL_TEXT_REL] } })
const h4Hand = (frame) => ({ frame, runnable: true, basis: { test: ['spec.md'] }, targets: { test: ['app.test.mjs'], goal: [GOAL_TEXT_REL] } })

async function driveComplete(s, handlers) {
  const r = await s.drive(handlers, { maxSteps: 12, onProbe: autoProbe(s, { quote: 'SPEC-1 の境界値を 3 つのケースで確かめる。' }) })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  return r
}

test('P2c frame-h2-pass-h4-fail-round2: 同じ frame で test-h2 → test-h4 → test-h2 → test-h4 と流すと、plan と unit_verify は各 phase で 1 回ずつ（対象の版の変化では枠を保つ）', async (t) => {
  // 全ての phase の対象を init で読めるよう、両方のファイルを置いてから h2 の対象だけで始める
  const s = setupStage(t, { files: { 'design.md': DESIGN_TEXT }, basisFiles: { 'spec.md': SPEC_TEXT, 'app.test.mjs': TEST_TEXT }, phase: 'test-h2', hand: h2Hand('b1|c1') })
  const c = counting()
  await driveComplete(s, c.handlers) // 1 周目の手 2: 通る
  assert.deepEqual([c.n.plan, c.n.unit_verify], [1, 1])

  reframe(s, { phase: 'test-h4', target: 'app.test.mjs', hand: h4Hand('b1|c1') })
  await driveComplete(s, c.handlers) // 1 周目の手 4（loom の側では指摘が出て 2 周目へ）
  assert.deepEqual([c.n.plan, c.n.unit_verify], [2, 2], '手 4 の最初の LLM 検証で枠を決める')

  // 2 周目: 手 1・手 3 が対象を書き換えた後、同じ frame で手 2・手 4 を流す
  writeFileSync(path.join(s.repo, 'design.md'), `${DESIGN_TEXT}負の数のケースを足す。\n`)
  const back2 = reframe(s, { phase: 'test-h2', target: 'design.md', hand: h2Hand('b1|c1') })
  assert.equal(back2.phase, 'test-h2')
  await driveComplete(s, c.handlers)
  assert.deepEqual([c.n.plan, c.n.unit_verify], [2, 2], '2 周目の手 2 で計画し直した・観点の検証が流れ直した')

  writeFileSync(path.join(s.repo, 'app.test.mjs'), `${TEST_TEXT}export const negative = -1\n`)
  reframe(s, { phase: 'test-h4', target: 'app.test.mjs', hand: h4Hand('b1|c1') })
  await driveComplete(s, c.handlers)
  assert.deepEqual([c.n.plan, c.n.unit_verify], [2, 2], '2 周目の手 4 で計画し直した・観点の検証が流れ直した')
})

test('P2c frame-same-phase-kept: 同じ phase・同じ frame の入りは kept で計画し直さず、本文の変わった単位だけを読み直す', async (t) => {
  const files = { 'design.md': DESIGN_TEXT, 'design2.md': '# Test design 2\n\n例外の経路を 1 つのケースで確かめる。\n' }
  const hand = { frame: 'b1|c1', runnable: false, basis: { test: ['spec.md'] }, targets: { test: ['design.md', 'design2.md'], goal: [GOAL_TEXT_REL] } }
  const s = setupStage(t, { files, basisFiles: { 'spec.md': SPEC_TEXT }, phase: 'test-h2', hand })
  const c = counting()
  await driveComplete(s, c.handlers)
  assert.deepEqual([c.n.plan, c.n.unit_verify], [1, 1])
  assert.deepEqual([...new Set(c.n.file)].sort(), ['design.md', 'design2.md'])

  writeFileSync(path.join(s.repo, 'design2.md'), '# Test design 2\n\n例外の経路を 2 つのケースで確かめる。\n')
  const r = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'test-h2', '--target', path.join(s.repo, 'design.md'), '--target', path.join(s.repo, 'design2.md'), '--stage', 'test', '--stage-hand', stageHand(s.repo, hand))
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.kept, true)
  c.n.file = []
  await driveComplete(s, c.handlers)
  assert.deepEqual([c.n.plan, c.n.unit_verify], [1, 1], '同じ phase の入りで計画し直した')
  assert.deepEqual([...new Set(c.n.file)], ['design2.md'], '本文の変わらない単位を読み直した')
})

for (const [label, frame2] of [['照らす先の版', 'b2|c1'], ['検査条件の版', 'b1|c2']]) {
  test(`P2c frame-version-change: ${label}が変われば、手 2 に戻ったとき枠を作り直す（計画し直す）`, async (t) => {
    const s = setupStage(t, { files: { 'design.md': DESIGN_TEXT }, basisFiles: { 'spec.md': SPEC_TEXT, 'app.test.mjs': TEST_TEXT }, phase: 'test-h2', hand: h2Hand('b1|c1') })
    const c = counting()
    await driveComplete(s, c.handlers)
    reframe(s, { phase: 'test-h4', target: 'app.test.mjs', hand: h4Hand('b1|c1') })
    await driveComplete(s, c.handlers)
    assert.deepEqual([c.n.plan, c.n.unit_verify], [2, 2])

    const back = reframe(s, { phase: 'test-h2', target: 'design.md', hand: h2Hand(frame2) })
    assert.equal(back.kept, false)
    await driveComplete(s, c.handlers)
    assert.equal(c.n.plan, 3, `${label}の変化で計画し直さない`)
    assert.equal(c.n.unit_verify, 3)
  })
}

// ---------------- write-findings の振り分け（§4 E） ----------------

const Q = {
  match: 'add(1, 2) は 4 を返すと期待しているテスト。',
  noBasis: '入力が空のときの扱いを書いていないテスト。',
  mismatch: '負の数を扱わない前提で書いているテスト。',
  behavior: '呼ぶと例外を投げる実装を前提にしているテスト。',
  unverif: '戻り値の型がどこにも書かれていないテスト。',
}
const ROUTE_TEST = `${Object.values(Q).map((q) => `// ${q}`).join('\n')}\nexport const t = 1\n`
const B = { spec: 'SPEC-1: add(1, 2) は 3 を返す。', spec2: 'SPEC-2: 負の数も足せることを求める。', design: 'U1 は add を 1 つの関数で実装する。' }
const routeBasis = { 'spec.md': `# Spec\n\n${B.spec}\n`, 'spec2.md': `# Spec 2\n\n${B.spec2}\n`, 'design.md': `# Design\n\n${B.design}\n` }
const routeHand = (runnable) => ({
  frame: 'b1|c1', runnable,
  basis: { test: ['spec.md', 'spec2.md'], impl: ['design.md'] },
  targets: { test: ['app.test.mjs'], goal: [GOAL_TEXT_REL] },
})
const finding = (quote, claim, claimKind, basis) => ({
  claim, quote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'test', claim_kind: claimKind, evidence_level: 2, ...(basis ? { basis } : {}),
})

async function routeRun(t, { runnable, findings, confirmOf, added = [] }) {
  const s = setupStage(t, { files: { 'app.test.mjs': ROUTE_TEST }, basisFiles: routeBasis, phase: 'test-h4', hand: routeHand(runnable) })
  const log = []
  const r = await s.drive({
    file: ({ task }) => {
      const base = defaultFile(task)
      const fs = findings(task)
      if (fs.length) base.seen[0].answer = 'found'
      base.findings.push(...fs.map((f) => ({ lens: base.seen[0].lens, ...f })))
      return base
    },
  }, { maxSteps: 8, log, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe', JSON.stringify(r.stop))
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  s.putAnswer(r.probe.answer_file, answerOf(q, { quote: Q.match, confirmOf, added }))
  const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 0, JSON.stringify(imp))
  return { s, q, log }
}

// next が complete を返すまで流す（probe が続けば同じ規則で答える）。write-findings は complete の後でだけ受けるため。
function toComplete(s, { confirmOf } = {}) {
  for (let i = 0; i < 6; i++) {
    const n = cli('next', '--state', s.state)
    if (n.stop) return n
    assert.equal(n.step, 'probe', JSON.stringify(n))
    const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
    s.putAnswer(n.answer_file, answerOf(q, { quote: Q.match, confirmOf }))
    assert.equal(cli('import-probe', '--state', s.state, '--bundle', q.bundle_id).code, 0)
  }
  throw new Error('complete に届かない')
}
const writeH4 = (s) => cli('write-findings', '--state', s.state, '--stage', 'test', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')

test('P2c writefindings-routing: 両方の引用が合う doc_mismatch だけが段の記録に入り、残りは区分つきで follow-up へ行き、書き出しは失敗しない', async (t) => {
  const { s, q } = await routeRun(t, {
    runnable: true,
    findings: () => [
      finding(Q.match, '期待値が仕様と食い違う', 'doc_mismatch', { path: 'spec.md', quote: B.spec }),
      finding(Q.noBasis, '空入力の扱いが無い', 'doc_mismatch'),
      finding(Q.mismatch, '負の数の扱いが仕様と食い違う', 'doc_mismatch', { path: 'spec2.md', quote: B.spec2 }),
      finding(Q.behavior, '例外を投げる', 'behavior'),
      finding(Q.unverif, '戻り値の型が分からない', 'doc_mismatch'),
    ],
    confirmOf: (fact) => (fact.claim === '戻り値の型が分からない' ? { verdict: 'unverifiable' } : null),
  })
  // probe に照らす先の文が渡る（§4 F）
  const matchFact = q.facts.find((f) => f.claim === '期待値が仕様と食い違う')
  assert.ok(matchFact && matchFact.basis, `probe の facts に basis が無い: ${JSON.stringify(matchFact)}`)
  assert.equal(matchFact.basis.quote, B.spec)
  assert.ok(!('basis' in q.facts.find((f) => f.claim === '空入力の扱いが無い')), 'basis の無い事実に basis の鍵を出した')

  // complete の前（probe を取り込んだだけ）の write-findings は拒み、何も書かない
  const early = writeH4(s)
  assert.equal(early.code, 2, `complete の前に書いた: ${JSON.stringify(early)}`)
  assert.equal(stageRecord(s.state, 'test'), null)
  assert.throws(() => followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json'), '拒んだのに follow-up の記録を書いた')

  // 段の手では検証不能の指摘で止まらない（§4 G）
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'complete', JSON.stringify(n))

  // 受け付けた後に照らす先が変わった指摘は、書くときの照合で引用が合わない
  writeFileSync(path.join(s.repo, 'spec2.md'), '# Spec 2\n\nSPEC-2: 負の数は扱わない。\n')
  const wf = cli('write-findings', '--state', s.state, '--stage', 'test', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')
  assert.equal(wf.code, 0, JSON.stringify(wf))

  const rec = stageRecord(s.state, 'test')
  assert.ok(rec, '段の記録が無い')
  assert.deepEqual(rec.data.findings.map((f) => f.claim), ['期待値が仕様と食い違う'])
  assert.equal(rec.data.findings[0].quote, Q.match)

  const fu = followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json')
  assert.ok(contracts.FOLLOWUPS_SCHEMA, 'contracts.mjs に FOLLOWUPS_SCHEMA が無い')
  assert.deepEqual(contracts.check(contracts.FOLLOWUPS_SCHEMA, fu), [])
  assert.deepEqual([fu.run, fu.entry, fu.round, fu.hand, fu.check], [1, 1, 1, 4, 'llm'])
  const byClaim = Object.fromEntries(fu.items.map((x) => [x.claim, x]))
  assert.deepEqual(Object.keys(byClaim).sort(), ['例外を投げる', '戻り値の型が分からない', '空入力の扱いが無い', '負の数の扱いが仕様と食い違う'].sort())
  assert.equal(byClaim['空入力の扱いが無い'].class, 'no_basis')
  assert.equal(byClaim['負の数の扱いが仕様と食い違う'].class, 'quote_mismatch')
  assert.deepEqual(byClaim['負の数の扱いが仕様と食い違う'].basis, { path: 'spec2.md', quote: B.spec2 })
  assert.equal(byClaim['例外を投げる'].class, 'awaiting_repro')
  assert.equal(byClaim['戻り値の型が分からない'].class, 'undetermined')
  assert.equal(byClaim['戻り値の型が分からない'].cause, 'unverifiable')
  assert.equal(new Set(fu.items.map((x) => x.key)).size, fu.items.length, 'follow-up の鍵が重なる')
})

test('P2c writefindings-routing: 動かせる物の無い手（runnable でない）の振る舞いの指摘は no_runnable、段の記録は 0 件で書く', async (t) => {
  const { s } = await routeRun(t, { runnable: false, findings: () => [finding(Q.behavior, '例外を投げる', 'behavior')] })
  assert.equal(toComplete(s).stop, 'complete')
  const wf = cli('write-findings', '--state', s.state, '--stage', 'test', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')
  assert.equal(wf.code, 0, JSON.stringify(wf))
  assert.deepEqual(stageRecord(s.state, 'test').data.findings, [])
  const fu = followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json')
  assert.deepEqual(fu.items.map((x) => [x.claim, x.class]), [['例外を投げる', 'no_runnable']])
})

// probe が足した指摘（added_findings）の照らす先の文も、ファイルの段の指摘と同じく受け付けて段の記録まで運ぶ（§4 D の applyProbeAnswer）。
const addedFinding = (quote, claim, basis) => ({
  claim, quote, layer: 'test', obligation: 'AC1', severity: 'HIGH', confidence: 'high', claim_kind: 'doc_mismatch', evidence_level: 2,
  locations: [{ unit: 'app.test.mjs', quote }], ...(basis ? { basis } : {}),
})
test('P2c writefindings-routing(probe の足した指摘): 両方の引用が合う basis 付きの doc_mismatch は段の記録に入り、basis の無いものは no_basis の follow-up に入る', async (t) => {
  const { s } = await routeRun(t, {
    runnable: true,
    findings: () => [],
    added: [
      addedFinding(Q.match, 'probe が足した: 期待値が仕様と食い違う', { path: 'spec.md', quote: B.spec }),
      addedFinding(Q.noBasis, 'probe が足した: 空入力の扱いが無い'),
    ],
  })
  assert.equal(toComplete(s).stop, 'complete')
  const wf = writeH4(s)
  assert.equal(wf.code, 0, JSON.stringify(wf))
  assert.deepEqual(stageRecord(s.state, 'test').data.findings.map((f) => [f.claim, f.quote]), [['probe が足した: 期待値が仕様と食い違う', Q.match]])
  const fu = followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json')
  assert.deepEqual(fu.items.map((x) => [x.claim, x.class]), [['probe が足した: 空入力の扱いが無い', 'no_basis']])
})

test('P2c basis-other-layer-rejected: 照らす先の文が指摘の層でなく別の層の照らす先のファイルからなら提出を拒み、層の照らす先からなら受ける', async (t) => {
  let tries = 0
  const { log } = await routeRun(t, {
    runnable: true,
    findings: () => {
      tries += 1
      const basis = tries === 1 ? { path: 'design.md', quote: B.design } : { path: 'spec.md', quote: B.spec }
      return [finding(Q.match, '期待値が仕様と食い違う', 'doc_mismatch', basis)]
    },
  })
  const submits = log.filter((e) => e.opts && e.opts.phase === 'file').flatMap((e) => e.submits)
  assert.ok(submits.length >= 2, JSON.stringify(submits))
  assert.equal(submits[0].ok, false, `層 impl の照らす先からの basis を受けた: ${JSON.stringify(submits[0])}`)
  assert.equal(submits.at(-1).ok, true, JSON.stringify(submits.at(-1)))
})

test('P2c write-findings: 段の手の印（--stage-hand）の無い台帳では拒む', (t) => {
  const s = setup(t, { phase: 'impl', args: ['--stage', 'impl'] })
  assert.equal(s.r.code, 0)
  const wf = cli('write-findings', '--state', s.state, '--stage', 'impl', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')
  assert.equal(wf.code, 2, JSON.stringify(wf))
})

// ---------------- mode-unchanged（§10）: mode の流れの prompt・probe の guide・frame_sig が HEAD と同じ ----------------
// 期待値は tests/fixtures/loom-p2c-mode-golden.json（HEAD 13a0d69b の実装で同じ流れを流して取った値）。stateDir の path は <STATE> に置き換える。

test('P2c mode-unchanged: --stage-hand の無い mode の audit は、全ての役の prompt・probe の guide・frame_sig が HEAD と同じで、args に basisRule を持たない', async (t) => {
  const s = setup(t, { phase: 'impl' })
  assert.equal(s.r.code, 0)
  const handlers = {
    file: ({ task }) => {
      const b = defaultFile(task)
      b.seen[0].answer = 'found'
      b.findings.push({ lens: b.seen[0].lens, claim: '終了状態が違う', quote: 'エラー時に終了状態 2 を返す。', obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2 })
      return b
    },
  }
  const scrub = (x) => String(x).split(s.state).join('<STATE>').split(s.repo).join('<REPO>').split(s.d).join('<D>')
  const prompts = []
  let probe = null
  for (let i = 0; i < 8; i++) {
    const n = cli('next', '--state', s.state)
    if (n.stop || n.code !== 0) break
    if (n.step === 'probe') { probe = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }); break }
    assert.equal('basisRule' in n.args, false, `mode の Workflow の args に basisRule がある: ${n.step}`)
    const inner = fakeAgent(handlers)
    const res = await runWorkflow(n.args, async (prompt, opts) => { prompts.push({ phase: opts.phase, prompt: scrub(prompt) }); return inner(prompt, opts) })
    const f = path.join(s.d, `wf-${i}.json`)
    writeFileSync(f, JSON.stringify(res))
    assert.equal(cli('ingest', '--state', s.state, '--call', n.call_id, '--result', f).code, 0)
  }
  assert.ok(probe, 'probe まで届かない')
  assert.deepEqual(prompts, GOLDEN.prompts)
  assert.deepEqual({ intents: probe.intents.map((it) => [it.kind, it.guide, it.verify && it.verify.confirm_guide]), group: probe.group.guide }, GOLDEN.guides)
  assert.equal(readContract(s.state, KIND.AUDIT_PHASE).frame_sig, GOLDEN.frame_sig)
})
