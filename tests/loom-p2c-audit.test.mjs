// loom P2c の audit の側のテスト（P2c の最小の実装の設計 §4・§10）。
// 段の手の印 --stage-hand、照らす先の文 basis の受け付け、write-findings の振り分け（段の記録と follow-up）、段・手ごとの枠の保持、
// mode の流れが今のまま動くこと（HEAD 13a0d69b で取った値との一致）を、audit の CLI と本物の audit-run.js（偽の役）で確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LAYER_IDS, LedgerError, openLedger, readContract, readFindings, readParentRef, readRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { frame as ledgerFrame, skillFile } from '../plugins/loom/skills/ledger/scripts/test-harness.mjs'
import * as contracts from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import {
  cli, defaultFile, defaultPlan, defaultUnitVerify, fakeAgent, putFile, runWorkflow, setup, validGoalContract,
} from '../plugins/loom/skills/audit/scripts/test-harness.mjs'

const GOAL_TEXT_REL = 'out/goal/goal.json'
const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/loom-p2c-mode-golden.json', import.meta.url), 'utf8'))

// loom が手に載せる stage_hand（設計 §3）と同じ形。層の鍵は LAYER_IDS の全て、path は repo からの相対を絶対にして渡す。
function stageHand(repo, { frame = 'b1|c1', runnable = false, basis = {}, targets = {}, ...rest } = {}) {
  const abs = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, (o[l] || []).map((p) => (p === GOAL_TEXT_REL ? p : path.join(repo, p)))]))
  return JSON.stringify({ frame, runnable, goal_text_rel: GOAL_TEXT_REL, basis: abs(basis), targets: abs(targets), ...rest })
}

// 段の手の audit を用意する。照らす先のファイル（basisFiles）は init の前に repo へ置く（読めなければ blocked）。
function setupStage(t, { files, basisFiles = {}, phase, stage = 'test', hand = {}, goal, before = null }) {
  const s = setup(t, { files, phase, init: false, args: ['--stage', stage], ...(goal ? { goal } : {}) })
  for (const [rel, text] of Object.entries(basisFiles)) putFile(s.repo, rel, text)
  if (before) before(s)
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
// grouping(q, keys) を渡せば群の答えをそれで組む（同じ引用の組の反例を別の群に分ける場合）。
// goalOf は goal の項目の id ごとの判定の欄の差し替えで、{ undecided: 理由 } なら判定しない。
function answerOf(q, { quote, confirmOf = () => null, layer = 'test', added = [], grouping = null, goalOf = {} } = {}) {
  const firstGoal = q.intents.find((it) => it.kind === 'goal')
  const factOf = (it) => q.facts.find((f) => f.id === it.basis[0]) || {}
  const confirmed = []
  const over = (it) => (it.kind === 'goal' && goalOf[it.obligation]) || {}
  const adds = added.length > 0 || q.intents.some((it) => (over(it).added_findings || []).length)
  const judgments = q.intents.filter((it) => !over(it).undecided).map((it) => {
    if (it.kind === 'finding') {
      const fq = factOf(it).quote || quote
      const c = confirmOf(factOf(it)) || { verdict: 'agree', quote: fq, reason: '本文と一致' }
      if (c.verdict === 'agree') confirmed.push(...it.basis)
      return { intent_id: it.id, key: it.key, verdict: c.verdict === 'agree' ? 'keep' : 'drop', summary: '確認', quote: fq, support: [], added_findings: [], confirm: { quote: fq, reason: '確認', ...c } }
    }
    const verdict = { goal: 'supported', subject: 'consistent', premise: 'satisfied', alias: 'yes' }[it.kind]
    return { intent_id: it.id, key: it.key, verdict, summary: '確認', quote, support: it.kind === 'goal' ? it.related : [], added_findings: it === firstGoal ? added : [],
      // 足した指摘は confirm の agree が付いた判定でだけ確定する（実際の probe は足した指摘を持つ判定に confirm を流す。probe-core.mjs:102）
      confirm: it === firstGoal && added.length ? { verdict: 'agree', quote, reason: '足した指摘を確かめた' } : null, ...over(it) }
  })
  return {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments,
    undecided: q.intents.filter((it) => over(it).undecided).map((it) => ({ intent_id: it.id, key: it.key, reason: over(it).undecided })),
    // 足した指摘の事実の key は取り込みで決まるので、同じ答えでは束ねない（次の群の問いが key を挙げる）
    groups: q.group.enabled && !adds ? (grouping ? grouping(q, q.group.keys || confirmed) : groupsOf(q.group.keys || confirmed, layer)) : null,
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
const finding = (quote, claim, claimKind, basis, need = 'counterexample') => ({
  claim, quote, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'test', claim_kind: claimKind, evidence_level: 2, ...(basis ? { basis, need } : {}),
})

async function routeRun(t, { runnable, findings, confirmOf, added = [], files = { 'app.test.mjs': ROUTE_TEST }, basisFiles = routeBasis, hand = routeHand(runnable), goal, before, quote = Q.match, grouping = null, goalOf, file = ({ task }) => defaultFile(task) }) {
  const s = setupStage(t, { files, basisFiles, phase: 'test-h4', hand, goal, before })
  const log = []
  const r = await s.drive({
    file: ({ task }) => {
      const base = file({ task })
      const fs = findings(task)
      if (fs.length) base.seen[0].answer = 'found'
      base.findings.push(...fs.map((f) => ({ lens: base.seen[0].lens, ...f })))
      return base
    },
  }, { maxSteps: 8, log, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe', JSON.stringify(r.stop))
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  s.putAnswer(r.probe.answer_file, answerOf(q, { quote, confirmOf, added, grouping, goalOf }))
  const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 0, JSON.stringify(imp))
  return { s, q, log }
}

// next が complete を返すまで流す（probe が続けば同じ規則で答える）。write-findings は complete の後でだけ受けるため。
function toComplete(s, { confirmOf, quote = Q.match, grouping = null, goalOf } = {}) {
  for (let i = 0; i < 6; i++) {
    const n = cli('next', '--state', s.state)
    if (n.stop) return n
    assert.equal(n.step, 'probe', JSON.stringify(n))
    const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
    s.putAnswer(n.answer_file, answerOf(q, { quote, confirmOf, grouping, goalOf }))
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

// ---------------- 必須の反例と追加の提案、根拠の無い開き直し（#437） ----------------
// 返金の goal で、同じ入力から二重返金の反例は段の記録に、分析ダッシュボードの提案は follow-up に分かれること、言い換えた同じ反例が 1 つに束なること、
// 親の run（loom）の未解決事項の記録に照らして、前の決定を同じ版・同じ文で逆にする指摘を退け、照らしていない文・版の変化のある指摘は通すことを確かめる。
// R4 の判定は ledger の record（appendRun の R4）と同じ答えになることも、同じ記録に reopen を書いて照らす。

const RF = {
  ac1: '同じ注文を二重に返金しない',
  g1: '管理者は返金の結果を確かめられる',
  once: '返金は 1 つの注文につき 1 回だけ行う。',
  view: '管理者は返金の結果を一覧で確かめられる。',
  retry: '返金の要求が重なったときは最初の 1 件だけを受ける。',
  twice: '返金の要求を受けるたびに返金を実行する。',
  list: '返金の結果は一覧の画面に出す。',
}
const refundGoal = () => validGoalContract({
  goal: [{ id: 'G1', text: RF.g1, cites: [{ source: 'request', quote: '返金の結果' }] }],
  criteria: [{ id: 'AC1', text: RF.ac1, cites: [{ source: 'request', quote: '二重に返金' }], kind: 'none' }],
})
const REFUND_DESIGN = `# 返金の設計\n\n${RF.twice}\n${RF.list}\n`
const REFUND_SPEC = `# 返金の仕様\n\n${RF.once}\n${RF.view}\n${RF.retry}\n`
const V1 = { goal: 'g1', basis: 'b1', target: 't1', check: 'c1' }
const refundHand = { frame: 'b1|c1', runnable: false, basis: { test: ['spec.md'] }, targets: { test: ['refund.md'], goal: [GOAL_TEXT_REL] } }
const refundFinding = (quote, claim, obligation, basisQuote, need) => ({
  claim, quote, obligation, confidence: 'high', severity: 'HIGH', layer: 'test', claim_kind: 'doc_mismatch', evidence_level: 2, basis: { path: 'spec.md', quote: basisQuote }, need,
})
// 同じ入力: 二重返金の反例・その言い換え・分析ダッシュボードの提案。どれも obligation・逐語の quote・逐語の basis を持つ（引用の照合では分かれない）。
const REFUND_FINDINGS = () => [
  refundFinding(RF.twice, '同じ注文の再要求で二重に返金する', 'AC1', RF.once, 'counterexample'),
  refundFinding(RF.twice, '再要求のたびに返金が重なる', 'AC1', RF.once, 'counterexample'),
  refundFinding(RF.list, '返金の傾向を見る分析ダッシュボードを足すべき', 'G1', RF.view, 'proposal'),
]

// 親の run（loom）を同じ黒板に開き、事項 I1（AC1）とこの手の start の行を書く。history(put) は start の前に事項の行を足す。
function refundParent(t, { history = () => {}, start = V1 } = {}) { // start: null は start の行を書かない
  const runs = { prev: process.env.LOOM_RUNS_ROOT }
  t.after(() => { if (runs.prev === undefined) delete process.env.LOOM_RUNS_ROOT; else process.env.LOOM_RUNS_ROOT = runs.prev })
  return (s) => {
    process.env.LOOM_RUNS_ROOT = path.join(s.d, 'runs')
    mkdirSync(path.join(s.repo, '.git'), { recursive: true })
    const loom = () => openLedger(skillFile(s.d, 'loom'), s.state)
    loom().init(ledgerFrame(), { repo: s.repo })
    const put = (kind, subject, item, o = {}) => loom().record({ kind, stage: 'test', round: 1, subject, item, ...o })
    put('item', 'I1', { requirement: 'AC1', quote: RF.ac1 })
    history(put)
    if (start) loom().record({ kind: 'start', stage: 'test', round: 1, subject: 'test-1-h4', state: 'started', versions: start, refs: ['hand:4', 'subkind:llm:audit'] })
    s.loom = loom
    s.put = put
  }
}
const specQuote = (text) => ({ kind: 'quote', at: 'spec.md', text })
async function refundRun(t, parent, { beforeWrite = null, findings = REFUND_FINDINGS, grouping = null } = {}) {
  const { s, q } = await routeRun(t, {
    runnable: false, files: { 'refund.md': REFUND_DESIGN }, basisFiles: { 'spec.md': REFUND_SPEC }, hand: refundHand, goal: refundGoal(),
    before: parent, quote: RF.twice, findings: (task) => (task.unit.path === 'refund.md' ? findings() : []), grouping,
  })
  assert.equal(toComplete(s, { quote: RF.twice, grouping }).stop, 'complete')
  if (beforeWrite) beforeWrite(s)
  const wf = writeH4(s)
  assert.equal(wf.code, 0, JSON.stringify(wf))
  const fu = followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json')
  assert.deepEqual(contracts.check(contracts.FOLLOWUPS_SCHEMA, fu), [])
  return { s, q, wf, rec: stageRecord(s.state, 'test'), items: fu.items, fu: fu.items.map((x) => [x.claim, x.class]) }
}
const DOUBLE = '同じ注文の再要求で二重に返金する'
const DASH = '返金の傾向を見る分析ダッシュボードを足すべき'
// ledger 自身の R4 の答え: 同じ反例で I1 を開き直す行を、理由 evidence と version の両方で書いてみる（書けたら true）。
const ledgerReopens = (s) => ['evidence', 'version'].some((reason) => {
  try {
    s.put('reopen', 'I1', { reason, evidence: [specQuote(RF.once)] }, { versions: V1 })
    return true
  } catch (e) {
    assert.ok(e instanceof LedgerError && e.extra.cause === 'run_item_refused' && e.extra.rule === 'R4', `R4 以外で拒んだ: ${e && e.message}`)
    return false
  }
})

test('#437 必要性: 同じ入力で、二重返金の反例は段の記録に入り、分析ダッシュボードの提案は proposal の follow-up になり、言い換えた同じ反例は 1 つに束なる', async (t) => {
  const { s, q, wf, rec, fu } = await refundRun(t, refundParent(t))
  // probe は反例だけを 2 つの文の食い違いで判じる（提案の事実に照らす先の文を渡さない。渡せば食い違わない提案は drop される）
  const factOf = (claim) => q.facts.find((f) => f.claim === claim)
  assert.ok(factOf(DOUBLE) && factOf(DOUBLE).basis, JSON.stringify(factOf(DOUBLE)))
  assert.ok(factOf(DASH) && !('basis' in factOf(DASH)), JSON.stringify(factOf(DASH)))
  assert.deepEqual(rec.data.findings.map((f) => [f.claim, f.quote, f.severity]), [[DOUBLE, RF.twice, 'high']])
  assert.deepEqual(fu, [[DASH, 'proposal']])
  // loom が読む段の記録（readFindings）にも提案は無い
  assert.ok(!readFindings(s.state).some((x) => x.data.findings.some((f) => f.claim === DASH)), '提案が段の記録に入った')
  // 原要求・反例・影響する事項への写像と、束ねた鍵
  assert.equal(wf.mapped.length, 1)
  const m = wf.mapped[0]
  assert.deepEqual([m.id, m.requirement, m.items, m.refused, m.merged.length], ['F1', 'AC1', ['I1'], [], 2])
  assert.deepEqual(m.counterexample, { path: 'refund.md', quote: RF.twice, basis: { path: 'spec.md', quote: RF.once } })
  assert.deepEqual(wf.reopen, { state: 'checked', run_id: readParentRef(s.state).run_id, versions: { basis: 'b1', target: 't1', check: 'c1' } })
})

test('#437 R4: 前の決定と同じ版・同じ照らす先の文の反例は段の記録に書かず reopen_refused で開示する（ledger の reopen も R4 で拒む）', async (t) => {
  const { s, wf, rec, fu, items } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 }) }))
  assert.deepEqual(rec.data.findings, [])
  assert.deepEqual(fu.sort(), [[DOUBLE, 'reopen_refused'], [DASH, 'proposal']].sort())
  assert.deepEqual([wf.mapped[0].requirement, wf.mapped[0].items, wf.mapped[0].refused, 'id' in wf.mapped[0]], ['AC1', ['I1'], ['I1'], false])
  // 退けた理由は、返り値だけでなく loom の報告が読む follow-up の記録に残る（playbook の R4）
  assert.deepEqual(items.find((x) => x.class === 'reopen_refused').refused, { run_id: readParentRef(s.state).run_id, items: ['I1'], versions: { basis: 'b1', target: 't1', check: 'c1' } })
  assert.ok(!('refused' in items.find((x) => x.class === 'proposal')))
  assert.equal(ledgerReopens(s), false, 'ledger は同じ反例の開き直しを受けた')
})

// 束の代表（先に読む指摘）は指摘の id の順で決まるので、重さを入れ替えた両方の入力で照らす。どちらかは代表が MEDIUM になる。
for (const severities of [['MEDIUM', 'HIGH'], ['HIGH', 'MEDIUM']]) {
  test(`#437 R4: 退けた束の重さは、束ねた中の最も重いもの（${severities.join('・')}）`, async (t) => {
    const { wf, items } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 }) }), {
      findings: () => REFUND_FINDINGS().slice(0, 2).map((f, i) => ({ ...f, severity: severities[i] })),
    })
    assert.equal(wf.mapped[0].merged.length, 2, JSON.stringify(wf.mapped))
    assert.deepEqual(items.map((x) => [x.class, x.severity]), [['reopen_refused', 'high']])
  })
}

test('#437 R4(A → B → A): 開き直して別の文で決め直した後に最初の文へ戻す反例も退ける（今の証拠でなく照らした全ての文と比べる）', async (t) => {
  const { s, rec, fu } = await refundRun(t, refundParent(t, {
    history: (put) => {
      put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 })
      put('reopen', 'I1', { reason: 'evidence', evidence: [specQuote(RF.retry)] }, { versions: V1 })
      put('resolve', 'I1', { evidence: [specQuote(RF.retry)] }, { versions: V1 })
    },
  }))
  assert.deepEqual(readRun(readParentRef(s.state).run_dir).tracked.items[0].evidence, [specQuote(RF.retry)], '今の証拠に最初の文が残っている（この場合の前提が崩れた）')
  assert.deepEqual(rec.data.findings, [])
  assert.ok(fu.some(([c, k]) => c === DOUBLE && k === 'reopen_refused'), JSON.stringify(fu))
  assert.equal(ledgerReopens(s), false)
})

test('#437 R4: 前の決定で照らしていない文の反例は新しい証拠として段の記録に入る（ledger の reopen も受ける）', async (t) => {
  const { s, wf, rec } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.retry)] }, { versions: V1 }) }))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([wf.mapped[0].items, wf.mapped[0].refused], [['I1'], []])
  assert.equal(ledgerReopens(s), true)
})

test('#437 R4: 原要求の事項に新しい文の反例は、その事項に依る事項が同じ文で解決していても退けず、依る事項を影響する事項に挙げる', async (t) => {
  const { s, wf, rec } = await refundRun(t, refundParent(t, {
    history: (put) => {
      put('item', 'I2', { requirement: 'G1', quote: RF.g1, needs: ['I1'] })
      put('resolve', 'I1', { evidence: [specQuote(RF.retry)] }, { versions: V1 })
      put('resolve', 'I2', { evidence: [specQuote(RF.once)] }, { versions: V1 })
    },
  }))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([wf.mapped[0].items, wf.mapped[0].refused], [['I1', 'I2'], []])
  assert.equal(ledgerReopens(s), true)
})

test('#437 R4: 同じ文でも、決めたときから対象の版が変わった反例は段の記録に入る（ledger の reopen も version で受ける）', async (t) => {
  const { s, rec } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: { ...V1, target: 't0' } }) }))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.equal(ledgerReopens(s), true)
})

// 分解した事項: I1 を I1a・I1b に分け、どちらも AC1 の原要求の下にある（決定の単位は葉と解決した事項）。
const splitI1 = (put) => put('split', 'I1', { children: [{ id: 'I1a', quote: '同じ注文' }, { id: 'I1b', quote: '二重に返金しない' }] })

test('#437 R4(決定の単位): 子 A が同じ文で解決していても、未解決の子 B がある反例は段の記録に入り、退けた単位は A だけを挙げる', async (t) => {
  const { wf, rec, fu } = await refundRun(t, refundParent(t, {
    history: (put) => { splitI1(put); put('resolve', 'I1a', { evidence: [specQuote(RF.once)] }, { versions: V1 }) },
  }))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.ok(!fu.some(([, k]) => k === 'reopen_refused'), JSON.stringify(fu))
  assert.deepEqual([wf.mapped[0].id, wf.mapped[0].items, wf.mapped[0].refused], ['F1', ['I1', 'I1a', 'I1b'], ['I1a']])
})

test('#437 R4(決定の単位): 子 B が別の文で解決していれば、子 A が同じ文で解決していても反例は B への新しい証拠として段の記録に入る', async (t) => {
  const { wf, rec } = await refundRun(t, refundParent(t, {
    history: (put) => {
      splitI1(put)
      put('resolve', 'I1a', { evidence: [specQuote(RF.once)] }, { versions: V1 })
      put('resolve', 'I1b', { evidence: [specQuote(RF.retry)] }, { versions: V1 })
    },
  }))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual(wf.mapped[0].refused, ['I1a'])
})

test('#437 R4(決定の単位): 全ての子が同じ文で解決していれば、分解だけの親を根拠に数えず退ける', async (t) => {
  const { wf, rec, fu } = await refundRun(t, refundParent(t, {
    history: (put) => {
      splitI1(put)
      put('resolve', 'I1a', { evidence: [specQuote(RF.once)] }, { versions: V1 })
      put('resolve', 'I1b', { evidence: [specQuote(RF.once)] }, { versions: V1 })
    },
  }))
  assert.deepEqual(rec.data.findings, [])
  assert.ok(fu.some(([c, k]) => c === DOUBLE && k === 'reopen_refused'), JSON.stringify(fu))
  assert.deepEqual([wf.mapped[0].refused, 'id' in wf.mapped[0]], [['I1a', 'I1b'], false])
})

// 同じ対象の文・照らす先の文を引く、二重返金とは別の違反。
const AMOUNT = '返金額が元の支払いを超えうる'
const OTHER_FINDINGS = () => [
  refundFinding(RF.twice, DOUBLE, 'AC1', RF.once, 'counterexample'),
  refundFinding(RF.twice, '再要求のたびに返金が重なる', 'AC1', RF.once, 'counterexample'),
  refundFinding(RF.twice, AMOUNT, 'AC1', RF.once, 'counterexample'),
]
// probe の群: 二重返金とその言い換えを 1 群、別の違反を別の群にする。
const byCause = (q, keys) => {
  const claimOf = (k) => (q.facts.find((f) => f.id === k) || {}).claim
  const amount = keys.filter((k) => claimOf(k) === AMOUNT)
  const rest = keys.filter((k) => claimOf(k) !== AMOUNT)
  return { groups: [{ id: '1', layer: 'test', root_cause: '重複の検出が無い', keys: rest }, ...(amount.length ? [{ id: '2', layer: 'test', root_cause: '金額の上限が無い', keys: amount }] : [])], unassigned: [] }
}

test('#437 束ね方: 同じ引用の組でも、probe が別の原因と判じた反例は別に残し、同じ群の言い換えだけを 1 つに束ねる', async (t) => {
  const { wf, rec } = await refundRun(t, refundParent(t), { findings: OTHER_FINDINGS, grouping: byCause })
  assert.deepEqual(rec.data.findings.map((f) => f.claim).sort(), [DOUBLE, AMOUNT].sort())
  assert.deepEqual(wf.mapped.map((m) => [m.id, m.merged.length]).sort(), [['F1', 2], ['F2', 1]])
})

test('#437 束ね方: 群に入らない反例は、引用の組が同じでも主張が違えば束ねない', async (t) => {
  const { rec } = await refundRun(t, refundParent(t), { findings: OTHER_FINDINGS, grouping: (q, keys) => ({ groups: [], unassigned: keys }) })
  assert.equal(rec.data.findings.length, 3, JSON.stringify(rec.data.findings))
})

// 観測した箇所（locations）も束ねる鍵に入る: probe の足した指摘は複数の箇所を持てる。同じ群・同じ先頭の引用・同じ照らす先でも、
// 2 つ目以降の箇所が違えば別の反例として残し、箇所まで同じ言い換えだけを 1 つに束ねる（実際の import-probe の経路で事実に入れる）。
for (const [label, second, n] of [['2 つ目の箇所が違えば束ねない', Q.noBasis, 2], ['箇所まで同じなら束ねる', Q.mismatch, 1]]) {
  test(`#437 束ね方(locations): ${label}`, async (t) => {
    const at = (quote) => ({ unit: 'app.test.mjs', quote })
    const basis = { path: 'spec.md', quote: B.spec }
    const { s } = await routeRun(t, {
      runnable: true,
      findings: () => [],
      added: [
        { ...addedFinding(Q.match, '期待値が仕様と食い違う', basis), locations: [at(Q.match), at(Q.mismatch)] },
        { ...addedFinding(Q.match, '期待する値が仕様と違う', basis), locations: [at(Q.match), at(second)] },
      ],
    })
    assert.equal(toComplete(s).stop, 'complete')
    const wf = writeH4(s)
    assert.equal(wf.code, 0, JSON.stringify(wf))
    assert.equal(stageRecord(s.state, 'test').data.findings.length, n, JSON.stringify(stageRecord(s.state, 'test').data.findings))
    assert.deepEqual(wf.mapped.map((m) => m.merged.length).sort(), n === 2 ? [1, 1] : [2])
  })
}

test('#437 必要性: 振る舞いの提案は動かせる手でも proposal にし、再現を待たせない（verify の段の再現に昇格しない）', async (t) => {
  const { s } = await routeRun(t, {
    runnable: true,
    findings: () => [finding(Q.behavior, '失敗時に再試行する仕組みを足すべき', 'behavior', { path: 'spec.md', quote: B.spec }, 'proposal')],
  })
  assert.equal(toComplete(s).stop, 'complete')
  const wf = writeH4(s)
  assert.equal(wf.code, 0, JSON.stringify(wf))
  const fu = followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json').items
  assert.deepEqual(fu.map((x) => [x.claim, x.class]), [['失敗時に再試行する仕組みを足すべき', 'proposal']])
  assert.ok(!fu.some((x) => x.class === 'awaiting_repro'))
  assert.deepEqual(stageRecord(s.state, 'test').data.findings, [])
})

test('#437 R4 を当てない場合: 手の版が無い・手の版が frame と合わない・親の参照が壊れているか無い記録では退けず、段の記録に書いて理由を返す', async (t) => {
  const resolved = (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 })
  const mismatch = await refundRun(t, refundParent(t, { history: resolved, start: { ...V1, basis: 'b2' } }))
  assert.equal(mismatch.wf.reopen.state, 'frame_mismatch')
  assert.deepEqual(mismatch.rec.data.findings.map((f) => f.claim), [DOUBLE])
  // 影響する事項は版に依らないので、R4 を当てない場合も返す
  assert.deepEqual([mismatch.wf.mapped[0].items, mismatch.wf.mapped[0].refused], [['I1'], []])
  const unversioned = await refundRun(t, refundParent(t, { history: resolved, start: null }))
  assert.equal(unversioned.wf.reopen.state, 'no_versions')
  assert.deepEqual(unversioned.rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([unversioned.wf.mapped[0].items, unversioned.wf.mapped[0].refused], [['I1'], []])
  // 親の参照の先を消すと readParentRef が LedgerError で読めない。書き出しは止めず、R4 を当てない
  const broken = await refundRun(t, refundParent(t, { history: resolved }), {
    beforeWrite: (s) => writeFileSync(path.join(readParentRef(s.state).run_dir, 'rows.jsonl'), 'broken\n'),
  })
  assert.equal(broken.wf.reopen.state, 'unreadable', JSON.stringify(broken.wf.reopen))
  assert.deepEqual(broken.rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([broken.wf.mapped[0].items, broken.wf.mapped[0].refused], [[], []])
  const absent = await refundRun(t, refundParent(t, { history: resolved }), {
    beforeWrite: (s) => rmSync(path.join(s.state, 'out', 'run', 'parent.json')),
  })
  assert.equal(absent.wf.reopen.state, 'absent', JSON.stringify(absent.wf.reopen))
  assert.deepEqual(absent.rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([absent.wf.mapped[0].items, absent.wf.mapped[0].refused], [[], []])
})

test('#437 R4 を当てない場合: 事項を記録していない run（tracked が null）では今までどおり段の記録に書く', async (t) => {
  const runs = process.env.LOOM_RUNS_ROOT
  t.after(() => { if (runs === undefined) delete process.env.LOOM_RUNS_ROOT; else process.env.LOOM_RUNS_ROOT = runs })
  const { wf, rec, fu } = await refundRun(t, (s) => { process.env.LOOM_RUNS_ROOT = path.join(s.d, 'runs'); mkdirSync(path.join(s.repo, '.git'), { recursive: true }) })
  assert.equal(wf.reopen.state, 'untracked', JSON.stringify(wf.reopen))
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual(fu, [[DASH, 'proposal']])
  assert.deepEqual(wf.mapped[0].items, [])
})

test('#437 R4 を当てない場合: 原要求に結び付く事項が無い反例は、別の要求の事項が同じ文で解決していても段の記録に書く', async (t) => {
  const { wf, rec } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 }) }), {
    findings: () => [refundFinding(RF.twice, DOUBLE, 'G1', RF.once, 'counterexample')],
  })
  assert.equal(wf.reopen.state, 'checked')
  assert.deepEqual(rec.data.findings.map((f) => f.claim), [DOUBLE])
  assert.deepEqual([wf.mapped[0].items, wf.mapped[0].refused], [[], []])
})

test('#437 必要性: 段の手で basis を付けた指摘に need が無ければ提出を拒む', async (t) => {
  let tries = 0
  const { log } = await routeRun(t, {
    runnable: true,
    findings: () => { tries += 1; return [finding(Q.match, '期待値が仕様と食い違う', 'doc_mismatch', { path: 'spec.md', quote: B.spec }, tries === 1 ? null : 'counterexample')] },
  })
  const submits = log.filter((e) => e.opts && e.opts.phase === 'file').flatMap((e) => e.submits)
  assert.equal(submits[0].ok, false, JSON.stringify(submits[0]))
  assert.match(JSON.stringify(submits[0]), /need/)
  assert.equal(submits.at(-1).ok, true, JSON.stringify(submits.at(-1)))
})

// ---------------- goal の項目ごとの判定（#415。loom の references/design.md「完了の照合」の goal_rows） ----------------

const QB = '返す値の型を確かめるテスト。'
const REQ = 'main へ push しないで進める。'
const goalHand = (mark) => ({
  ...routeHand(true), ...(mark ? { goal_rows: true } : {}),
  basis: { test: ['spec.md', 'spec2.md'], impl: ['design.md'], goal: ['request.md'] }, targets: { test: ['app.test.mjs', 'b.test.mjs'], goal: [GOAL_TEXT_REL] },
})
const goalFiles = { 'app.test.mjs': ROUTE_TEST, 'b.test.mjs': `// ${QB}\n` }
const goalBasis = { ...routeBasis, 'request.md': `${REQ}\n` }
const agreed = (o = {}) => ({ confirm: { verdict: 'agree', quote: Q.match, reason: '確かめた' }, ...o })
const confirmedBy = (verdict, o = {}) => agreed({ confirm: { verdict, quote: Q.match, reason: '確かめた' }, ...o })
const goalRun = (t, mark, goalOf, o = {}) => routeRun(t, { runnable: true, findings: () => [], files: goalFiles, basisFiles: goalBasis, hand: goalHand(mark), goalOf, ...o })
// 対象と枠を変えずに reframe を流す。
function reframeGoal(s, mark) {
  const r = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'test-h4', ...Object.keys(goalFiles).flatMap((f) => ['--target', path.join(s.repo, f)]), '--stage', 'test', '--stage-hand', stageHand(s.repo, goalHand(mark)))
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(r.kept, true)
}
// 次の手が問う goal の項目（complete なら空）。
const askedGoals = (s) => {
  const n = cli('next', '--state', s.state)
  if (n.stop) { assert.equal(n.stop, 'complete', JSON.stringify(n)); return [] }
  assert.equal(n.step, 'probe', JSON.stringify(n))
  return readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }).intents.filter((i) => i.kind === 'goal').map((i) => i.obligation).sort()
}

for (const mark of [true, false]) {
  test(`#415 goal の行: 印 goal_rows の${mark ? 'ある手は、項目ごとの判定・確認・理由・代表の指摘の鍵を記録に書く' : '無い手は、記録に goal を書かない'}`, async (t) => {
    const basis = { path: 'spec.md', quote: B.spec }
    const goalOf = {
      G1: agreed({ verdict: 'gap', summary: '期待値が違う', added_findings: [addedFinding(Q.match, '期待値の食い違い', basis), addedFinding(Q.match, '期待値の食い違いの言い換え', basis)] }),
      AC1: { undecided: '読む所が足りない' },
    }
    const { s } = await goalRun(t, mark, goalOf)
    assert.equal(toComplete(s, { goalOf }).stop, 'complete')
    const wf = writeH4(s)
    assert.equal(wf.code, 0, JSON.stringify(wf))
    const { goal, findings } = stageRecord(s.state, 'test').data
    assert.equal(findings.length, 1)
    assert.equal(wf.mapped[0].merged.length, 2, '前提: 言い換えは 1 つに束なる')
    assert.deepEqual(goal, mark ? {
      version: 'goal-v1',
      items: [
        { id: 'G1', verdict: 'gap', confirm: 'agree', reason: '期待値が違う', findings: [wf.mapped[0].key] },
        { id: 'AC1', verdict: 'undecided', confirm: null, reason: '読む所が足りない', findings: [] },
      ],
    } : undefined)
  })

  test(`#415 層 goal の指摘: 位置が goal の本文だけの指摘は、印 goal_rows の${mark ? 'ある手では段の記録に入る' : '無い手では「参照のみ」に落ちる'}`, async (t) => {
    const text = validGoalContract().goal[0].text
    const added = { ...addedFinding(text, '作業の進め方を成果に数えている', { path: 'request.md', quote: REQ }), layer: 'goal', locations: [{ unit: GOAL_TEXT_REL, quote: text }] }
    const goalOf = { G1: agreed({ verdict: 'gap', added_findings: [added] }), AC1: agreed() }
    const { s } = await goalRun(t, mark, goalOf)
    assert.equal(toComplete(s, { goalOf }).stop, 'complete')
    const wf = writeH4(s)
    assert.equal(wf.code, 0, JSON.stringify(wf))
    assert.deepEqual(stageRecord(s.state, 'test').data.findings.map((f) => [f.layer, f.path, f.quote]), mark ? [['goal', GOAL_TEXT_REL, text]] : [])
  })

  test(`#415 問い直し: 同じ枠の reframe は、印 goal_rows の${mark ? 'ある手でだけ、supported かつ agree でない goal の判定と undecided を捨てて問い直す' : '無い手では goal の判定を捨てない'}`, async (t) => {
    for (const [name, first] of [
      ['supported に disagree', confirmedBy('disagree')], ['supported に unverifiable', confirmedBy('unverifiable')],
      ['gap に agree', agreed({ verdict: 'gap' })], ['gap に disagree', confirmedBy('disagree', { verdict: 'gap' })], ['undecided', { undecided: '読む所が足りない' }],
    ]) {
      const { s } = await goalRun(t, mark, { G1: agreed(), AC1: first })
      assert.equal(toComplete(s).stop, 'complete', name)
      reframeGoal(s, mark)
      assert.deepEqual(askedGoals(s), mark ? ['AC1'] : [], name)
      if (!mark) continue
      assert.equal(toComplete(s, { goalOf: { AC1: agreed() } }).stop, 'complete', name)
      assert.equal(writeH4(s).code, 0, name)
      assert.deepEqual(stageRecord(s.state, 'test').data.goal.items.map((i) => [i.id, i.verdict, i.confirm]), [['G1', 'supported', 'agree'], ['AC1', 'supported', 'agree']], name)
    }
  })

  test(`#415 支えの無い supported: 対象が変われば、印 goal_rows の${mark ? 'ある手では問い直し、変わらない事実に支えられた supported は残す' : '無い手では今までどおり残す'}`, async (t) => {
    const file = ({ task }) => {
      const base = defaultFile(task)
      if (task.unit.path === 'b.test.mjs') base.guarantees.push({ subject: '型の確認', quote: QB, confidence: 'high', obligation: 'AC1' })
      return base
    }
    const goalOf = { G1: agreed({ support: [] }), AC1: agreed() }
    const { s, q } = await goalRun(t, mark, goalOf, { file })
    assert.equal(q.intents.find((i) => i.obligation === 'AC1').related.length, 1, '前提: AC1 は b.test.mjs の事実に支えられる')
    assert.equal(toComplete(s, { goalOf }).stop, 'complete')
    writeFileSync(path.join(s.repo, 'app.test.mjs'), `${ROUTE_TEST}export const u = 2\n`)
    reframeGoal(s, mark)
    const r = await s.drive({ file }, { maxSteps: 4, onProbe: () => null })
    assert.ok(r.probe || (r.stop && r.stop.stop === 'complete'), JSON.stringify(r.stop))
    assert.deepEqual(askedGoals(s), mark ? ['G1'] : [])
  })
}

test('#415 R4: 出口を流し直しても、後から始まった再現と goal_coverage の手の版でなく LLM の手の版で照らし、退けた指摘はまた reopen_refused になる', async (t) => {
  const { s, wf } = await refundRun(t, refundParent(t, { history: (put) => put('resolve', 'I1', { evidence: [specQuote(RF.once)] }, { versions: V1 }) }))
  assert.equal(wf.reopen.state, 'checked')
  for (const check of ['repro', 'goal_coverage']) {
    s.loom().record({ kind: 'start', stage: 'test', round: 1, subject: `test-1-h4-${check}`, state: 'started', versions: { ...V1, target: `t-${check}`, check: `c-${check}` }, refs: ['hand:4', `subkind:machine:${check}`] })
  }
  reframe(s, { phase: 'test-h4', target: 'refund.md', hand: refundHand })
  assert.equal(toComplete(s, { quote: RF.twice }).stop, 'complete')
  const again = writeH4(s)
  assert.equal(again.code, 0, JSON.stringify(again))
  assert.deepEqual(again.reopen, wf.reopen)
  assert.deepEqual(stageRecord(s.state, 'test').data.findings, [])
  assert.deepEqual(followupsOf(s.state, 'test', 'followups-1-1-1-4-llm.json').items.filter((x) => x.class === 'reopen_refused').map((x) => x.claim), [DOUBLE])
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
