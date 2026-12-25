// Issue #416（loom P4）: `review` の playbook と `check` の段を、loom の CLI（init・expand-todo・next・record-hand）と黒板のファイル・報告で確かめる。
// 期待値は Issue の「完了の条件」と設計から決める。条件 1 の通しと `shared` のテストは本物の audit の CLI を流し、役だけを偽物にする。
// ほかのテストは、役の代わりに audit の記録を契約の形で置く。対象の解決・種類・検査の導出の細目は loom-review-target.test.mjs が持つ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { KIND, LAYER_IDS, readContract, readFindings, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { LOOM_TODO_SCHEMA, REPORT_SCHEMA, check as schemaProblems } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { cli as auditCli, drive as driveAudit } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import { designFixture } from '../plugins/loom/skills/verify/scripts/test-harness.mjs'
import { STAGE_SPECS } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { completeHand } from './helpers/loom-run.mjs'
import { runRefundFm } from './helpers/refund-fm.mjs'
import { putTestDesign } from './helpers/test-design.mjs'
import { skipUnlessTools } from './helpers/verification-core.mjs'
import { passRepro } from './helpers/loom-test-stage.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { commitAll, fixtureRepo, git, put, runAudit, withPullRequests } from './helpers/loom-review.mjs'

// ---------------- 黒板と CLI ----------------

const PRD = 'docs/requirements/refund.md'
const SPEC = 'docs/specifications/refund.md'
const APP = 'src/refund.mjs'
const REQUEST = '注文の返金が仕様どおりかを確かめる。\n'
const GOAL_REL = 'out/goal/goal.json'
const L = {
  prd: 'PRD-1: 返金は 1 件の注文につき 1 回だけ行う。',
  spec1: 'SPEC-1: 返金は 1 件の注文につき 2 回まで行う。',
  spec2: 'SPEC-2: 返金額が 0 以下なら例外を投げて拒否する。',
  app: '// 返金額が 0 の依頼は例外を投げずに受け付ける。',
  appCall: 'export const refund = (order) => order.payment.cancel()',
}
// 仕様は PRD に、実装は仕様に反する。
const DOCS = { [PRD]: `# PRD\n\n${L.prd}\n`, [SPEC]: `# 仕様\n\n${L.spec1}\n${L.spec2}\n`, [APP]: `${L.app}\n${L.appCall}\n` }
const TRACE = 'design/trace.json'
const EVERY = {
  ...DOCS, [SPEC]: `# 仕様\n\n- RF-1 [不変条件] 返金の合計は支払いの額を超えない\n${L.spec2}\n`,
  'src/refund.test.mjs': '// 返金のテスト\n', [TRACE]: JSON.stringify({ schema: 'loom.design_trace/1', rows: [] }), 'notes.txt': 'メモ\n',
}

const loom = (s, cmd, ...args) => { const r = loomMain([cmd, '--state', s.state, ...args]); return { code: r.code, ...r.output } }
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r }
const abs = (s, ...rels) => rels.map((r) => path.join(s.repo, r))
const targetArgs = (s, ...rels) => abs(s, ...rels).flatMap((f) => ['--target', f])
const layerArgs = (s, layers) => ['--layer-files', JSON.stringify(Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, abs(s, ...v)])))]
const TEST_ARGS = ['--test', JSON.stringify(['node', '--version'])]

function board(t, files = DOCS) {
  const s = fixtureRepo(t, files)
  s.request = put(s.dir, 'docs/request.md', REQUEST)
  s.goal = put(s.dir, 'docs/goal.md', 'G1: 注文の返金が仕様どおりに動く。\n')
  return s
}
const init = (s, ...args) => loom(s, 'init', '--playbook', 'review', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), ...args)
function fixGoal(s) {
  put(s.state, GOAL_REL, {
    schema: 1, text: '注文の返金が仕様どおりかを確かめる', version: 'gv1', criteria: [], constraints: [], decisions: [], unmet: [],
    goal: [{ id: 'G1', text: '注文の返金が仕様どおりに動く', cites: [{ source: 'request', quote: '注文の返金が仕様どおりか' }] }],
    sources: { request: s.request, decisions: null, spec: null },
  })
  put(s.state, 'out/goal/status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
}
// goal を固定し終えて expand-todo を待つ黒板。
function goalFixed(s, ...args) {
  ok(init(s, ...args))
  assert.equal(ok(loom(s, 'next')).skill, 'goal')
  fixGoal(s)
  assert.equal(ok(loom(s, 'next')).action, 'expand_todo')
  return s
}
function expand(s, ...args) {
  const r = ok(loom(s, 'expand-todo', ...args))
  assert.ok(r.review, `expand-todo の返り値に review（対象の契約）が無い: ${JSON.stringify(r)}`)
  return r
}
const started = (s, ...args) => { goalFixed(s, ...args); s.expanded = expand(s); return s }

// 手を順に onHand へ渡し、止まるまで進める。
async function drive(s, onHand) {
  const hands = []
  for (;;) {
    const n = ok(loom(s, 'next'))
    if (n.action !== 'hand') return { hands, stop: n }
    hands.push(n)
    assert.ok(hands.length < 15, `終わらない: ${hands.map((h) => `${h.round}:${h.hand}:${h.check}`).join(' ')}`)
    await onHand(n)
  }
}
const finding = (layer, severity, claim, rel, quote) => ({ id: 'F1', layer, severity, claim, path: rel, quote })
const numbered = (fs) => fs.map((f, i) => ({ ...f, id: `F${i + 1}` }))

// 報告の指摘。並びは問わない。
const reported = (s, stop) => stop.report.review.findings
  .map((f) => [f.check, f.layer, f.severity, f.claim, f.path, f.quote]).sort()
const todoShape = (todo) => ({ playbook: todo.playbook, stages: todo.items.map((i) => i.stage), reorders: todo.reorders })
const names = (list) => list.map((c) => c.check).sort()

// ---------------- 条件 1・条件 2: 層つきの指摘と、直さないこと ----------------

const DEFECTS = [
  { path: SPEC, quote: L.spec1, claim: '仕様が PRD より多い返金を許す', layer: 'spec', kind: 'doc_mismatch', basis: { path: PRD, mark: 'PRD-1' } },
  { path: APP, quote: L.app, claim: '実装が仕様の拒否する返金を受け付ける', layer: 'impl', kind: 'doc_mismatch', basis: { path: SPEC, mark: 'SPEC-2' } },
  { path: APP, quote: L.appCall, claim: '支払いの無い注文で落ちる', layer: 'impl', kind: 'behavior' },
]
// LLM の手を本物の audit で流す。手は、記録を書いた後の audit の complete で確定する。
async function auditHand(s, h, opts = {}) {
  const seen = await runAudit(s, { phase: h.audit.phase, stage: h.stage, stageHand: h.audit.stage_hand, targets: h.audit.target, contexts: h.audit.context, defects: DEFECTS, line: L.app, ...opts })
  ok(auditCli('write-findings', '--state', s.state, '--stage', h.stage, '--run', String(h.todo_run), '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand)))
  return seen
}
for (const [label, targets, refs] of [
  ['仕様と実装が対象', [SPEC, APP], { prd: [PRD] }],
  ['仕様は参照', [APP], { prd: [PRD], spec: [SPEC] }],
]) {
  test(`条件 1・条件 2: 本物の audit を通して仕様と実装の欠陥が spec・impl の層つきで返り、上の層の欠陥でも機械検査の指摘でも止まらず、対象も todo も変えない（${label}）`, async (t) => {
    const s = board(t)
    started(s, ...targetArgs(s, ...targets), ...layerArgs(s, refs), ...TEST_ARGS)
    const before = todoShape(readTodo(s.state))
    const asked = []
    const { hands, stop } = await drive(s, async (h) => {
      if (h.method === 'llm') {
        asked.push(h.audit)
        s.seen = await auditHand(s, h)
        return
      }
      if (h.check === 'repro') await passRepro(s, h.stage, { run: h.todo_run, entry: h.entry, round: h.round }, h.repro_key)
      // 呼び手が付けた層と重さは、落ちたテストの指摘では impl・block に固定される。
      return completeHand(s, h, { findings: h.check === 'impl_tests' ? [finding('test', 'low', '返金のテストが落ちる', path.join(s.repo, APP), '')] : [] })
    })

    assert.equal(stop.stop, 'complete', JSON.stringify(stop))
    assert.deepEqual(reported(s, stop), [
      ['impl_tests', 'impl', 'block', '返金のテストが落ちる', APP, ''],
      ['llm', 'impl', 'high', DEFECTS[1].claim, APP, L.app],
      ['llm', 'spec', 'high', DEFECTS[0].claim, SPEC, L.spec1],
    ].sort())
    // 再現しなかった振る舞いの指摘は、層つきの指摘と分けて返る。
    assert.ok(JSON.stringify(stop.report.review.followups).includes(DEFECTS[2].claim), JSON.stringify(stop.report.review.followups))

    assert.deepEqual(stop.report.review.unfinished, [], '全て読み終え、全て判定した')

    // 参照も検査の対象として読む。担当に渡す参照から担当の単位を除き、全文レビューの単位は重ねない。
    assert.equal(asked.length, 1)
    assert.deepEqual([...asked[0].target].sort(), abs(s, PRD, SPEC, APP).sort())
    for (const task of s.seen.tasks) assert.ok(!task.context.some((u) => u.id === task.unit.id), `担当の単位 ${task.unit.id} が context にも載る`)
    for (const units of s.seen.units) assert.equal(new Set(units.map((u) => u.id)).size, units.length, JSON.stringify(units))

    // 直さない: 検証の手だけが 1 周流れ、追跡するファイルも作業ツリーも todo の段と並びも元のまま。
    assert.deepEqual([...new Set(hands.map((h) => `${h.stage}:${h.round}:${h.hand}`))], ['check:1:4'])
    // #415: 完了の照合は review に当てない。
    assert.ok(!hands.some((h) => h.check === 'goal_coverage'), JSON.stringify(hands.map((h) => h.check)))
    assert.equal('goal_rows' in asked[0].stage_hand, false)
    assert.deepEqual(stop.report.asked, [])
    assert.equal(git(s.repo, ['status', '--porcelain']), '')
    assert.deepEqual(todoShape(readTodo(s.state)), before)
    assert.deepEqual(before, { playbook: 'review', stages: ['check'], reorders: [] })
  })
}

test('条件 1: 仕様の参照が無ければ、実装は対象のテストだけでなく、さらに上の PRD（それも無ければ goal の本文）にも照らす', (t) => {
  const TEST = 'src/refund.test.mjs'
  for (const [refs, above] of [[{ prd: [PRD] }, (s) => path.join(s.repo, PRD)], [{}, () => GOAL_REL]]) {
    const s = board(t, { ...DOCS, [TEST]: '// 返金のテスト\n' })
    started(s, ...targetArgs(s, APP, TEST), ...layerArgs(s, refs), '--no-exec')
    const h = ok(loom(s, 'next'))
    assert.deepEqual([...h.audit.stage_hand.basis.impl].sort(), [above(s), path.join(s.repo, TEST)].sort(), JSON.stringify(refs))
  }
})

// 段の手の印（stage_hand）を手で組み、実装と仕様を対象に audit を流す。仕様は実装の照らす先でもある。全文レビューは単位を path の順に読むので、実装を先に並ぶ path に置く。
const EARLY = 'app/refund.mjs'
async function auditBoth(t, { app = DOCS[APP], shared, args } = {}) {
  const s = board(t, { [EARLY]: app, [SPEC]: DOCS[SPEC] })
  fixGoal(s)
  const byLayer = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, o[l] || []]))
  const stageHand = {
    frame: 'b1|c1', runnable: false, goal_text_rel: GOAL_REL,
    basis: byLayer({ spec: [GOAL_REL], impl: abs(s, SPEC) }), targets: byLayer({ goal: [GOAL_REL], spec: abs(s, SPEC), impl: abs(s, EARLY) }),
    ...(shared ? { shared: abs(s, ...shared) } : {}),
  }
  const seen = await runAudit(s, { phase: 'impl-h4', stage: 'impl', stageHand, targets: abs(s, EARLY, SPEC), line: L.app, args: args && args(s) })
  return {
    context: Object.fromEntries(seen.tasks.map((k) => [k.unit.path, k.context.map((u) => u.path).sort()])),
    units: seen.units.map((us) => us.map((u) => `${u.path}${u.context ? '（参照）' : ''}`).sort()),
  }
}

test('回帰（条件 1）: shared の無い段の手では、対象が後の層の照らす先に載っていても、担当の context と全文レビューの単位は今と同じ', async (t) => {
  assert.deepEqual(await auditBoth(t), {
    context: { [EARLY]: [GOAL_REL], [SPEC]: [GOAL_REL] },
    units: [[EARLY, SPEC, `${GOAL_REL}（参照）`]],
  })
})

test('条件 1: shared に載る対象は、それを受け持たない担当の context と、読む範囲に入らなかった全文レビューの単位にだけ、参照として足される', async (t) => {
  // 読む役の文脈を狭め、全文レビューの読む範囲を先頭の実装だけにする。
  const narrow = { full_reviewer: { context_tokens: 1200 }, file_reader: { context_tokens: 1200 } }
  const got = await auditBoth(t, { app: `${L.app}\n${'// 詰め物の行\n'.repeat(25)}`, shared: [SPEC], args: (s) => ['--roles', put(s.dir, 'roles.json', narrow)] })
  assert.deepEqual(got, {
    context: { [EARLY]: [SPEC, GOAL_REL], [SPEC]: [GOAL_REL] },
    units: [[EARLY, `${SPEC}（参照）`, `${GOAL_REL}（参照）`]],
  })
})

// ---------------- 条件 3・条件 4: 指摘によらず 1 回で complete ----------------

const CASES_REQUEST = '全額の返金なら注文を取り消す。一部の返金なら注文を残す。\n'
const CASES = {
  cases: [
    { id: 'RF/full', item: 'RF', when: '全額の返金なら', then: '注文を取り消す', grounds: [], source: '全額の返金なら注文を取り消す。' },
    { id: 'RF/part', item: 'RF', when: '一部の返金なら', then: '注文を残す', grounds: [], source: '一部の返金なら注文を残す。' },
  ],
  excluded: [],
}
const FULL = '- RF/full: 全額の返金なら注文を取り消す'
const PART = '- RF/part: 一部の返金なら注文を残す'
const doc = (...lines) => `# 返金\n\n${lines.join('\n')}\n`
const missing = (c) => `場合 ${c.id}（${c.when} → ${c.then}）の行が無い`
const HEAVY = [finding('goal', 'high', '目標が返金の期限を決めていない', GOAL_REL, '注文の返金が仕様どおりに動く'), finding('spec', 'block', '仕様が取り消しの順を決めていない', SPEC, FULL)]
for (const [label, prd, spec, llm, want] of [
  ['指摘 0 件', doc(FULL, PART), doc(FULL, PART), [], []],
  // PRD に無い場合は、prd と spec の両方の由来で同じ指摘になる。1 回だけ返す。
  ['上の層の block・high の指摘', doc(PART), doc('仕様は場合を持たない。'), HEAVY, [
    ['case_coverage', 'prd', 'block', missing(CASES.cases[0]), PRD, ''],
    ['case_coverage', 'spec', 'block', missing(CASES.cases[1]), SPEC, ''],
    ...HEAVY.map((f) => ['llm', f.layer, f.severity, f.claim, f.path, f.quote]),
  ]],
]) {
  test(`条件 3・条件 4: ${label}でも、check を 1 周だけ流して complete で終わり、2 周目も未達の返しも無い`, async (t) => {
    const s = board(t, { [PRD]: prd, [SPEC]: spec })
    put(s.dir, 'docs/request.md', CASES_REQUEST)
    started(s, ...targetArgs(s, PRD, SPEC), '--cases', put(s.dir, 'docs/cases.json', CASES), '--no-exec')
    const { hands, stop } = await drive(s, (h) => completeHand(s, h, { findings: h.method === 'llm' ? numbered(llm) : [] }))
    assert.deepEqual(hands.map((h) => [h.stage, h.entry, h.round, h.hand, h.check]), [['check', 1, 1, 4, 'case_coverage'], ['check', 1, 1, 4, 'llm']])
    assert.equal(stop.stop, 'complete', JSON.stringify(stop))
    assert.deepEqual(reported(s, stop), want.sort())
    for (const f of stop.report.review.findings) assert.ok(typeof f.id === 'string' && f.id, JSON.stringify(f))
    assert.deepEqual(stop.report.actions, [], '指摘を利用者の判断待ちや未達の返しにしない')
    assert.match(stop.report.headline, /直していない/)
    if (want.length) assert.ok(stop.report.headline.includes(String(want.length)), `見出しに件数が無い: ${stop.report.headline}`)
    assert.deepEqual(schemaProblems(REPORT_SCHEMA, stop.report), [])
    const todo = readTodo(s.state)
    assert.deepEqual([todo.items, todo.reorders], [[{ stage: 'check', state: 'passed' }], []])
    // 終わった run の後に流しても、次の周を始めない。
    const again = ok(loom(s, 'next'))
    assert.deepEqual([again.action, again.stop, again.ended], [undefined, 'complete', true])
  })
}

// ---------------- 条件 5: 対象の 3 つの入力を CLI で受ける ----------------

const sha256 = (s, rel) => createHash('sha256').update(readFileSync(path.join(s.repo, rel))).digest('hex')
// first から、実装を変え、src/legacy.mjs を消した 2 つ目の commit。
function changed(t) {
  const s = board(t, { ...DOCS, 'src/legacy.mjs': 'export const legacy = 1\n' })
  put(s.repo, APP, `${DOCS[APP]}export const limit = 1\n`)
  git(s.repo, ['rm', '-q', 'src/legacy.mjs'])
  s.second = commitAll(s.repo, 'second')
  return withPullRequests(t, s)
}
for (const [kind, argsOf, base, head, removed] of [
  ['pr', () => ['--pr', '7'], 'first', 'second', ['src/legacy.mjs']],
  ['diff', (s) => ['--diff', `${s.first}..${s.second}`], 'first', 'second', ['src/legacy.mjs']],
  ['path', (s) => ['--target', path.join(s.repo, 'src')], 'second', null, []],
]) {
  test(`条件 5: init が ${kind} を受け、expand-todo が対象・参照・基点を契約として黒板に載せて返す`, (t) => {
    const s = changed(t)
    started(s, ...argsOf(s), ...layerArgs(s, { spec: [SPEC] }), '--no-exec')
    const { review } = s.expanded
    assert.deepEqual([review.schema, review.run, review.source.kind, review.source.base, review.source.head], [1, 1, kind, s[base], head && s[head]])
    assert.deepEqual(review.targets.map(({ path: p, layer, rule }) => [p, layer, rule]), [[APP, 'impl', 'path']])
    assert.deepEqual(review.refs.map(({ path: p, layer }) => [p, layer]), [[SPEC, 'spec']])
    if (kind !== 'path') assert.equal(review.source.value, argsOf(s)[1])
    // 検査は対象の層だけから導く。参照の仕様からは導かない。
    assert.deepEqual([names(review.checks), names(review.not_run)], [[], ['impl_ownership', 'impl_tests', 'repro']])
    // 指紋の長さは設計が決めていない（本文の sha256 かその先頭）。
    for (const f of [...review.targets, ...review.refs]) assert.ok(/^[0-9a-f]{16,64}$/.test(f.sha) && sha256(s, f.path).startsWith(f.sha), `${f.path} の指紋: ${f.sha}`)
    assert.deepEqual([review.undetermined, review.removed], [[], removed])
    assert.deepEqual(readContract(s.state, KIND.LOOM_REVIEW, { file: 'review-1.json' }), review)
  })
}

test('条件 5: 終えた黒板で対象を変えて expand-todo を流すと、新しい契約で始まり、前の対象の検査を使い回さない', async (t) => {
  const s = changed(t)
  started(s, '--diff', `${s.first}..${s.second}`, '--no-exec')
  const run = () => drive(s, (h) => completeHand(s, h))
  const one = await run()
  const { review } = expand(s, '--playbook', 'review', '--target', path.join(s.repo, SPEC))
  assert.deepEqual([review.run, review.source.kind, review.targets.map((x) => x.path)], [2, 'path', [SPEC]])
  const two = await run()
  assert.equal(two.stop.stop, 'complete', JSON.stringify(two.stop))
  const llmOf = ({ hands }) => hands.find((h) => h.method === 'llm')
  assert.deepEqual(llmOf(two).audit.target, abs(s, SPEC))
  assert.notEqual(llmOf(two).versions.check, llmOf(one).versions.check, '対象の契約が検査条件の版に入っていない')
})

// ---------------- 条件 5: 既にある黒板で始める ----------------

const OLD = { prd: PRD, spec: SPEC, test: 'tests/old.test.mjs', impl: 'src/old.mjs' }
const SOURCE_SPEC = 'docs/source-spec.md'
const NEW = { test: 'tests/new.test.mjs', impl: 'src/new.mjs', design: 'design/new-trace.json' }
// create の run を展開した黒板。台帳は 4 つの層のファイルと sources.spec を持つ。
function created(t) {
  const s = board(t, { ...DOCS, [SOURCE_SPEC]: '- RF-1 [不変条件] 返金の合計は支払いの額を超えない\n', [NEW.design]: JSON.stringify({ schema: 'loom.design_trace/1', rows: [] }), ...Object.fromEntries([OLD.test, OLD.impl, NEW.test, NEW.impl].map((f) => [f, `// ${f}\n`])) })
  Object.assign(s, { designFile: put(s.dir, 'docs/design.md', '# 設計\n'), testFile: path.join(s.repo, OLD.test), implFile: path.join(s.repo, OLD.impl) })
  ok(loom(s, 'init', '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), '--spec', path.join(s.repo, SOURCE_SPEC),
    ...layerArgs(s, Object.fromEntries(Object.entries(OLD).map(([k, v]) => [k, [v]])))))
  fixGoal(s)
  putTestDesign(s.state)
  ok(loom(s, 'expand-todo', ...CREATE_SKIPS))
  return s
}
const CREATE_SKIPS = ['--skip', 'prd:既存を使う', '--skip', 'spec:既存を使う']
const toReview = (s) => ['--playbook', 'review', ...targetArgs(s, ...Object.values(NEW)), ...layerArgs(s, { design: [NEW.design] })]
const cancel = (s) => assert.equal(ok(loom(s, 'record-hand', '--cancel')).stop, 'cancelled')
const holdItem = (s) => ok(loom(s, 'record-hand', '--hold', JSON.stringify({ id: 'I:refund', requirement: 'G1', quote: '注文の返金が仕様どおりに動く', waits: 'evidence', action: '返金の記録を待つ', resume: '記録と照らす' })))

test('条件 5: 既にある黒板では、台帳の prd・spec と sources.spec だけが参照に入り、前の run の生成物と実装は対象に混ざらない', (t) => {
  const s = created(t)
  // 前の run を impl の段の設計（手 1）まで確定し、テストと設計の生成物を台帳に残す。
  for (let h; !(h && h.stage === 'impl' && h.hand === 1);) { h = ok(loom(s, 'next')); assert.equal(h.action, 'hand', JSON.stringify(h)); completeHand(s, h) }
  put(s.state, 'out/design/design.json', designFixture(path.join(s.state, 'out/design/docs')))
  cancel(s)

  const { review } = expand(s, ...toReview(s))
  assert.deepEqual(review.targets.map((x) => [x.path, x.layer]).sort(), [[NEW.design, 'design'], [NEW.impl, 'impl'], [NEW.test, 'test']])
  assert.deepEqual(review.refs.map((x) => [x.path, x.layer]).sort(), [[PRD, 'prd'], [SPEC, 'spec'], [SOURCE_SPEC, 'spec']].sort())
  let hand = ok(loom(s, 'next'))
  for (; hand.method === 'machine'; hand = ok(loom(s, 'next'))) completeHand(s, hand)
  const { audit } = hand
  assert.ok(audit, JSON.stringify(hand))
  assert.deepEqual([...audit.target].sort(), abs(s, ...Object.values(NEW), PRD, SPEC, SOURCE_SPEC).sort())
  // 設計の照合が読むのは今の対象の trace（前の run の設計の文書でない）。
  const trace = JSON.parse(readFileSync(path.join(s.state, 'out/loom/stages/check/findings-2-1-1-4-design_trace.json'), 'utf8'))
  assert.deepEqual(trace.findings.map((f) => path.relative(s.repo, path.resolve(s.repo, f.path))), [NEW.design])
  for (const old of [OLD.test, OLD.impl]) assert.ok(!JSON.stringify(audit).includes(old), `${old} が audit に渡る: ${JSON.stringify(audit)}`)
})

test('条件 6: 既にある黒板で、対象の種類は今回の --layer-files を台帳の prd・spec より優先し、前の run のほかの層の登録では決めない', (t) => {
  const s = board(t, { ...DOCS, 'notes.txt': 'メモ\n' })
  ok(loom(s, 'init', '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request), ...layerArgs(s, { prd: [PRD], spec: [SPEC], design: ['notes.txt'] })))
  fixGoal(s)
  ok(loom(s, 'expand-todo', ...CREATE_SKIPS))
  cancel(s)
  const { review } = expand(s, '--playbook', 'review', ...targetArgs(s, APP, SPEC, 'notes.txt'), ...layerArgs(s, { prd: [SPEC] }))
  assert.deepEqual(review.targets.map((x) => [x.path, x.layer]).sort(), [[SPEC, 'prd'], [APP, 'impl']].sort())
  assert.deepEqual([review.undetermined, review.refs], [['notes.txt'], []])
})

test('条件 5: create の後に別の仕様とテストを渡して review を流しても、create に戻ったときの台帳の層のファイルと照らす先の版は変わらない', (t) => {
  const s = created(t)
  const now = () => [JSON.parse(readFileSync(path.join(s.state, 'loom/ledger.json'), 'utf8')).layer_files, ok(loom(s, 'next')).versions.basis]
  const before = now()
  assert.ok(before[1], '前段: create の手に照らす先の版が無い')
  cancel(s)
  const { review } = expand(s, '--playbook', 'review', ...targetArgs(s, NEW.test, NEW.impl), ...layerArgs(s, { spec: [PRD], test: [NEW.test] }))
  assert.ok(review.refs.some((x) => x.path === PRD && x.layer === 'spec'), JSON.stringify(review.refs))
  cancel(s)
  ok(loom(s, 'expand-todo', '--playbook', 'create', ...CREATE_SKIPS))
  assert.deepEqual(now(), before)
})

// design の層の対象は、仕様の本文を前提の確認で読む検査（design_spec）を導く。
for (const [label, targets, layers] of [['実装', [APP], {}], ['設計を含む対象', [APP, TRACE], { design: [TRACE] }]]) test(`条件 5: ${label}の review の参照を改名した後の expand-todo は、--layer-files の渡し直しを案内して拒み、その層を渡し直すと始まる`, (t) => {
  const s = board(t, { ...DOCS, [TRACE]: EVERY[TRACE] })
  started(s, ...targetArgs(s, ...targets), ...layerArgs(s, { prd: [PRD], spec: [SPEC], ...layers }), '--no-exec')
  cancel(s)
  const moved = 'docs/specifications/moved.md'
  git(s.repo, ['mv', SPEC, moved])
  const r = loom(s, 'expand-todo')
  assert.notEqual(r.code, 0, `受けた: ${JSON.stringify(r)}`)
  assert.ok(r.error.includes(SPEC), r.error)
  assert.match(r.error, /--layer-files/)
  // 渡し直した層だけを置き換え、ほかの層は引き継ぐ。
  const { review } = expand(s, ...layerArgs(s, { spec: [moved] }))
  assert.deepEqual(review.refs.map((x) => [x.path, x.layer]), [[PRD, 'prd'], [moved, 'spec']])
})

test('条件 5: 引き継ぐ事項を持つ create の run を取り消した後は review へ切り替えられず、review を取り消した後の review は始められる', (t) => {
  const s = created(t)
  holdItem(s)
  cancel(s)
  const before = readTodo(s.state)
  const r = loom(s, 'expand-todo', ...toReview(s))
  assert.notEqual(r.code, 0, `切り替えを受けた: ${JSON.stringify(r)}`)
  assert.doesNotMatch(r.error, /受け付けない引数/, '口が無いことによる拒否')
  assert.match(r.error, /review/)
  assert.deepEqual(readTodo(s.state), before)

  const only = board(t)
  started(only, ...targetArgs(only, APP), '--no-exec')
  holdItem(only)
  cancel(only)
  assert.equal(expand(only).review.run, 2)
})

test('条件 5: todo の契約は、check をほかの段と混ぜた items と、check の skipped を拒む', () => {
  const problems = (...items) => schemaProblems(LOOM_TODO_SCHEMA, { schema: 1, playbook: 'review', run: 1, items, reorders: [] })
  const todo = { stage: 'check', state: 'pending' }
  assert.deepEqual(problems(todo), [])
  for (const items of [[todo, { stage: 'impl', state: 'pending' }], [{ stage: 'impl', state: 'pending' }, todo], [{ stage: 'check', state: 'skipped', reason: '流さない' }]]) {
    assert.notDeepEqual(problems(...items), [], `受けた: ${JSON.stringify(items)}`)
  }
})

// `--spec` は goal のスキルにも渡り、参照とは意味が違うので受けない。
for (const [label, argsOf, pattern, sub = ''] of [
  ['対象の指定が無い', () => [], /./],
  ['対象の指定が 2 種類ある', (s) => ['--pr', '7', ...targetArgs(s, APP)], /./],
  ['解けない差分', () => ['--diff', 'no-such-rev..HEAD'], /no-such-rev/],
  ['--spec がある', (s) => [...targetArgs(s, APP), '--spec', path.join(s.repo, SPEC)], /--spec/],
  // 下位だけを見ると、範囲の外の変更が開示なしに落ちる。
  ['--pr で --repo が git の下位のディレクトリ', () => ['--pr', '7'], /--repo/, 'src'],
  ['--diff で --repo が git の下位のディレクトリ', (s) => ['--diff', `${s.first}..${s.second}`], /--repo/, 'src'],
]) {
  test(`条件 5: ${label}なら、init が黒板を作る前に拒む`, (t) => {
    const s = changed(t)
    const r = init({ ...s, repo: path.join(s.repo, sub) }, ...argsOf(s))
    assert.notEqual(r.code, 0, `受けた: ${JSON.stringify(r)}`)
    assert.doesNotMatch(r.error, /受け付けない引数/, '口が無いことによる拒否')
    assert.match(r.error, pattern)
    assert.equal(existsSync(path.join(s.state, 'out/loom')), false)
  })
}

// ---------------- 条件 6: 決められなかったファイルと流せなかった検査 ----------------

const EVERY_CHECK = ['case_coverage', 'design_spec', 'design_trace', 'impl_ownership', 'impl_tests', 'repro', 'test_ownership']
// repo の全体を対象にする。種類を決められないのは notes.txt と symlink。
function everyLayer(t) {
  const s = board(t, EVERY)
  symlinkSync('refund.mjs', path.join(s.repo, 'src/alias.mjs'))
  commitAll(s.repo, 'alias')
  return s
}

test('条件 6: 種類を決められなかったファイルと前提の欠けた検査が理由つきで報告に載り、未実証の指摘は開示に重ねない', async (t) => {
  const s = everyLayer(t)
  started(s, '--target', s.repo, ...layerArgs(s, { design: [TRACE] }), '--no-exec')
  const claim = '照らす先の無い指摘'
  const { hands, stop } = await drive(s, (h) => {
    const base = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: 'llm' }
    put(s.state, `out/audit/stages/${h.stage}/followups-${h.todo_run}-${h.entry}-${h.round}-${h.hand}-llm.json`, {
      ...base, reproduced: [], items: [{ key: 'k-1', class: 'no_basis', claim, layer: 'impl', severity: 'high', path: APP, quote: L.app, basis: null, cause: null, command: null }],
    })
    completeHand(s, h)
  })
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(hands.map((h) => h.check), ['llm'])
  const { review, disclosures } = stop.report
  assert.deepEqual([...review.undetermined].sort(), ['notes.txt', 'src/alias.mjs'])
  assert.deepEqual(names(review.not_run), EVERY_CHECK)
  for (const x of review.not_run) assert.ok(x.reason && x.origins.length, JSON.stringify(x))
  assert.deepEqual(review.findings, [])
  assert.deepEqual(review.followups, [`follow-up [check/周1/手4] 照らす先の文が無い: ${claim}`])
  assert.ok(!disclosures.some((d) => d.includes(claim)), JSON.stringify(disclosures))
})

test('条件 6: audit が読み終えなかったファイルと判定できなかった指摘が、理由つきで unfinished と見出しに出る', async (t) => {
  const s = board(t)
  started(s, ...targetArgs(s, SPEC, APP), ...layerArgs(s, { prd: [PRD] }), '--no-exec')
  const [{ claim }] = DEFECTS
  const reason = '返金の回数の数え方が文書から決まらない'
  const { stop } = await drive(s, (h) => auditHand(s, h, { unread: [APP], undecided: [{ claim, reason }], line: L.spec1 }))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const { skip, undecided } = JSON.parse(readFileSync(path.join(s.state, 'out/audit/status-check-h4.json'), 'utf8'))
  assert.deepEqual([skip.map((x) => x.path), undecided.map((x) => x.reason)], [[APP], [reason]], '前段: audit が未読と判定できない問いを残していない')

  const { unfinished } = stop.report.review
  assert.ok(Array.isArray(unfinished), `review.unfinished が無い: ${JSON.stringify(stop.report.review)}`)
  assert.equal(unfinished.length, 2, JSON.stringify(unfinished))
  for (const parts of [[`${APP}（1〜`, skip[0].reason], [claim, reason]]) assert.ok(unfinished.some((x) => parts.every((p) => x.includes(p))), `${parts.join('・')}: ${JSON.stringify(unfinished)}`)
  assert.ok(stop.report.headline.split(/[。、]/).some((x) => x.includes('確かめ切れ') && x.includes('2 件')), stop.report.headline)
})

test('条件 6: 前提がそろえば、同じ対象で流せなかった検査が無くなる', (t) => {
  const s = everyLayer(t)
  put(s.dir, 'docs/request.md', CASES_REQUEST)
  goalFixed(s, '--target', s.repo, ...layerArgs(s, { design: [TRACE] }), '--cases', put(s.dir, 'docs/cases.json', CASES), ...TEST_ARGS)
  put(s.state, 'out/design/design.json', designFixture(path.join(s.state, 'out/design/docs')))
  put(s.state, 'out/test/design.json', {
    schema: 1, goal_version: 'gv1', version: 'tv1', files: [], past_tests: [],
    units: [{ id: 'U9', title: 'テスト', responsibility: '返金', tests: ['src/refund.test.mjs'], pins: [], repros: [], test_uses: [], covers: ['G1'], partitions: [], cases: [], design_hash: 'h9', file: 'docs/U9.md' }],
  })
  const { review } = expand(s)
  assert.deepEqual([review.not_run, names(review.checks)], [[], EVERY_CHECK])
})

test('条件 6: 既存の分析の検査は、対象が黒板の分析の契約のときだけ流し、欠けを analysis の層で返す', async (t) => {
  const ANALYSIS = 'board/out/analyze/analysis.json'
  const other = board(t, { ...DOCS, 'docs/analysis.json': '{}' })
  started(other, ...targetArgs(other, 'docs/analysis.json'), ...layerArgs(other, { analysis: ['docs/analysis.json'] }), '--no-exec')
  assert.deepEqual(names(other.expanded.review.checks), [])
  assert.match(other.expanded.review.not_run.find((c) => c.check === 'analysis_evidence').reason, /analysis\.json/)

  const s = board(t)
  s.state = path.join(s.repo, 'board')
  put(s.repo, ANALYSIS, { schema: 1, behavior: [], structure: ['refund を export する'], symptoms: [], runs: [] })
  started(s, ...targetArgs(s, ANALYSIS), ...layerArgs(s, { analysis: [ANALYSIS] }), '--no-exec')
  assert.deepEqual(names(s.expanded.review.checks), ['analysis_evidence'])
  const { hands, stop } = await drive(s, (h) => h.check === 'analysis_evidence'
    ? ok(loom(s, 'record-hand', '--stage', h.stage, '--hand', String(h.hand), '--subkind', h.subkind, '--check', h.check, '--method', 'machine'))
    : completeHand(s, h))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(hands.map((h) => h.check), ['analysis_evidence', 'llm'])
  const found = stop.report.review.findings
  assert.ok(found.length && found.every((f) => f.check === 'analysis_evidence' && f.layer === 'analysis' && f.path === ANALYSIS), JSON.stringify(found))
  assert.ok(found.some((f) => f.claim.includes('behavior')), JSON.stringify(found))
})

test('条件 6: 種類の決まった対象が 1 つも無ければ、expand-todo は決められなかったファイルと --layer-files での指定を返して拒む', (t) => {
  const s = board(t, { 'notes.txt': 'メモ\n' })
  goalFixed(s, ...targetArgs(s, 'notes.txt'))
  const r = loom(s, 'expand-todo')
  assert.notEqual(r.code, 0, `受けた: ${JSON.stringify(r)}`)
  assert.match(r.error, /notes\.txt/)
  assert.match(r.error, /--layer-files/)
})

// ---------------- 観点と証拠（Issue #414 の条件 7） ----------------

const RF1 = '同じ返金要求に対して外部の返金は高々 1 回'
const TEST_FILE = 'src/refund.test.mjs'
const FM = 'design/fm/run-1'
// 実装の設計とテストの設計に同じ id の単位（U1。design_hash と文書は違う）を持つ黒板と、実装の設計の対応表・本物の fm-run の証拠（repo の中）。
function twoDesigns(t, { idempotent }) {
  const s = board(t, { ...DOCS, [SPEC]: `# 仕様\n\n- RF-1 [不変条件] ${RF1}\n`, [TEST_FILE]: '// 返金のテスト\n' })
  const design = designFixture(path.join(s.state, 'out/design/docs'))
  put(s.state, 'out/design/design.json', design)
  const { data: testDesign } = putTestDesign(s.state, { units: [{ doc: '# U1 のテスト\n' }] })
  const [{ id, design_hash }] = design.units
  assert.deepEqual([testDesign.units[0].id === id, testDesign.units[0].design_hash === design_hash], [true, false], '前段: 同じ id で版の違う単位')
  const evidence = path.join(s.repo, FM)
  const r = runRefundFm({ workspace: s.dir, stateDir: evidence, specRel: path.relative(s.dir, path.join(s.repo, SPEC)), unitRels: [path.relative(s.dir, path.join(s.state, 'out/design/docs/U1.md'))], quote: RF1, idempotent, runId: 'run-1' })
  assert.equal(r.propExec.verdict, idempotent ? '成功' : '反例')
  put(s.repo, TRACE, { schema: 'loom.design_trace/1', rows: [{ spec_id: 'RF-1', unit: id, property: 'p1', evidence: 'fm/run-1', design_hash }] })
  return s
}
// 機械検査を確定させながら LLM の手まで進める。
function toLlm(s) {
  for (let i = 0; i < 12; i++) {
    const h = ok(loom(s, 'next'))
    assert.equal(h.action, 'hand', JSON.stringify(h))
    if (h.method === 'llm') return h
    completeHand(s, h)
  }
  assert.fail('LLM の手に届かない')
}
const traceFindings = (s) => readFindings(s.state).find((x) => x.stage === 'check' && x.data.check === 'design_trace').data.findings
const readBundle = (h) => {
  assert.ok(h.audit.lenses_file, 'audit に lenses_file が無い')
  return JSON.parse(readFileSync(h.audit.lenses_file, 'utf8'))
}
const bundle = (h) => readBundle(h).lenses
// 文書の観点の正本。review は写しを持たない。
const { lenses: DOC_LENSES, rules: DOC_RULES } = JSON.parse(readFileSync(path.join(import.meta.dirname, '../plugins/loom/skills/audit/references/doc-lenses.json'), 'utf8'))
const DOC_BUNDLE = { lenses: DOC_LENSES, rules: DOC_RULES }
const DOC_IDS = DOC_LENSES.map((l) => l.id)
const TEST_LENSES = STAGE_SPECS.test.checks.hand4.lenses

test('#414 条件 7: review の design_trace は実装の設計を読み、観点の束は対象の層の観点、参照は対象と重ならない証拠だけになり、次の prd だけの review には残らない', async (t) => {
  if (skipUnlessTools(t)) return
  const s = twoDesigns(t, { idempotent: true })
  // 証拠の 1 つを対象にもして、対象が参照に重ならないことを照らす。
  const RESULT = `${FM}/out/result.json`
  started(s, ...targetArgs(s, TEST_FILE, TRACE, RESULT), ...layerArgs(s, { spec: [SPEC], design: [TRACE, RESULT] }), '--no-exec')
  assert.equal(names(s.expanded.review.checks).includes('design_trace'), true, JSON.stringify(s.expanded.review))
  const h = toLlm(s)
  assert.deepEqual(traceFindings(s), [])

  assert.deepEqual(Object.keys(h.audit).sort(), ['context', 'context_files', 'lenses_file', 'phase', 'stage_hand', 'target'])
  assert.equal(path.isAbsolute(h.audit.lenses_file), true)
  assert.deepEqual(bundle(h).map((l) => l.id).sort(), ['boundary-fit', 'model-fit', 'test-oracle'])
  const under = (dir) => readdirSync(path.join(s.repo, FM, dir)).map((f) => `${FM}/${dir}/${f}`)
  const evidence = [`${FM}/out/inventory.json`, `${FM}/out/mapping.json`, ...under('out/models'), ...under('q')]
  assert.deepEqual(h.audit.context_files, abs(s, ...evidence).sort())
  assert.equal(h.audit.target.includes(path.join(s.repo, RESULT)), true)
  assert.deepEqual(h.audit.context_files.filter((f) => [...h.audit.target, ...h.audit.context].includes(f)), [])

  // 証拠は契約に載らないので、変わっても run は止まらず、LLM の手の対象の版だけが変わる。
  appendFileSync(path.join(s.repo, FM, 'q/san1.smt2'), '; 注\n')
  const changed = toLlm(s)
  assert.notEqual(changed.versions.target, h.versions.target)
  assert.deepEqual({ ...changed.versions, target: null }, { ...h.versions, target: null })
  assert.equal(changed.audit.stage_hand.frame, h.audit.stage_hand.frame)

  const { stop } = await drive(s, (x) => completeHand(s, x))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const { review } = expand(s, '--playbook', 'review', ...targetArgs(s, PRD))
  assert.deepEqual(review.targets.map((x) => x.layer), ['prd'])
  const next = toLlm(s)
  // 前の review の観点も証拠も残らず、観点は文書の観点だけになる（#260）。
  assert.deepEqual(readBundle(next), DOC_BUNDLE)
  assert.deepEqual(next.audit.context_files, [])
})

// ---------------- 文書の観点（#260） ----------------

for (const [label, targets, layers, lenses, rules] of [
  ['仕様書だけ', [SPEC], ['spec'], DOC_IDS, true],
  ['要求文書だけ', [PRD], ['prd'], DOC_IDS, true],
  ['要求文書と仕様書', [PRD, SPEC], ['prd', 'spec'], DOC_IDS, true],
  ['仕様書とコード', [SPEC, APP], ['impl', 'spec'], DOC_IDS, false],
  ['仕様書とテスト', [SPEC, TEST_FILE], ['spec', 'test'], [...DOC_IDS, 'test-oracle'], false],
  ['コードだけ', [APP], ['impl'], [], false],
]) {
  test(`review の対象が${label}なら、観点の束は ${lenses.join('・') || '空'} で、使える層の規則は${rules ? '束の rules で渡す' : '束の rules で渡さない'}。束は audit の init に通る`, (t) => {
    const s = board(t, { ...DOCS, [TEST_FILE]: '// 返金のテスト\n' })
    started(s, ...targetArgs(s, ...targets), '--no-exec')
    assert.deepEqual([...new Set(s.expanded.review.targets.map((x) => x.layer))].sort(), layers, '前提: 対象の層')
    const h = toLlm(s)
    const data = readBundle(h)
    assert.deepEqual(data.lenses.map((l) => l.id).sort(), [...lenses].sort())
    for (const l of data.lenses) {
      const doc = DOC_BUNDLE.lenses.find((x) => x.id === l.id)
      if (!doc || rules) {
        assert.deepEqual(l, doc || TEST_LENSES.find((x) => x.id === l.id))
        continue
      }
      // 文書以外も対象なら、対象を文書の単位に限る前置き・元の文・規則の文を、この順に観点の側が持つ。
      assert.deepEqual({ ...l, procedure: null }, { ...doc, procedure: null })
      const [before, after, ...more] = l.procedure.split(doc.procedure)
      assert.ok(after !== undefined && !more.length, `${l.id} に元の文がちょうど 1 回ない`)
      for (const word of ['要求文書', '仕様書', '単位', '指摘しない']) assert.ok(before.includes(word), `${l.id} の前置きに「${word}」が無い: ${before}`)
      assert.ok(after.includes(DOC_RULES.text), `${l.id} の後ろに rules.text が無い`)
    }
    assert.deepEqual(data.rules, rules ? DOC_BUNDLE.rules : undefined)
    const i = auditCli('init', '--state', s.state, '--repo', s.repo, '--phase', h.audit.phase, '--stage', h.stage, '--stage-hand', JSON.stringify(h.audit.stage_hand),
      ...h.audit.target.flatMap((f) => ['--target', f]), '--lenses', h.audit.lenses_file)
    assert.equal(i.code, 0, JSON.stringify(i))
  })
}

test('#414 条件 7: review の対象の証拠が反例なら、層 design の指摘として返る', async (t) => {
  if (skipUnlessTools(t)) return
  const s = twoDesigns(t, { idempotent: false })
  started(s, ...targetArgs(s, TEST_FILE, TRACE), ...layerArgs(s, { spec: [SPEC], design: [TRACE] }), '--no-exec')
  toLlm(s)
  const found = traceFindings(s)
  assert.ok(found.length > 0 && found.every((f) => f.layer === 'design' && f.severity === 'block'), JSON.stringify(found))
  assert.match(found.map((f) => f.claim).join('\n'), /反例がある/)
})

// ---------------- 条件 7: 実行障害 ----------------

const CLAIM = '返金のテストが落ちる'
// 機械検査が指摘を 1 件返した後、LLM の手を next が返した黒板。
function atLlm(t) {
  const s = board(t)
  started(s, ...targetArgs(s, APP), ...layerArgs(s, { spec: [SPEC] }), ...TEST_ARGS)
  const machine = ok(loom(s, 'next'))
  assert.equal(machine.check, 'impl_tests', JSON.stringify(machine))
  completeHand(s, machine, { findings: [finding('impl', 'block', CLAIM, path.join(s.repo, APP), '')] })
  const h = ok(loom(s, 'next'))
  assert.equal(h.method, 'llm', JSON.stringify(h))
  return { s, h }
}
const recordHand = (s, h, ...args) => ok(loom(s, 'record-hand', '--stage', h.stage, '--hand', String(h.hand), '--subkind', h.subkind, '--check', h.check, '--method', h.method, ...args))
const putRecord = (s, h) => put(s.state, `out/audit/stages/${h.stage}/findings-${h.todo_run}-${h.entry}-${h.round}-${h.hand}-llm.json`, {
  schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: 'llm', method: 'llm', findings: [],
})
const EVIDENCE = 'insufficient_evidence'
for (const { label, fail, cause = EVIDENCE, redo = null } of [
  { label: '確定した手の指摘の記録が無い', fail: (s, h) => { recordHand(s, h); return ok(loom(s, 'next')) } },
  {
    label: 'audit が役の失敗で止まった',
    cause: 'failure',
    fail: async (s, h) => {
      ok(auditCli('init', '--state', s.state, '--repo', s.repo, '--phase', h.audit.phase, '--stage', h.stage, '--stage-hand', JSON.stringify(h.audit.stage_hand), ...h.audit.target.flatMap((f) => ['--target', f])))
      const lost = () => { throw new Error('役が落ちた') }
      const r = await driveAudit(s.state, { full_review: lost, plan: lost }, { out: s.dir })
      assert.equal(r.stop && r.stop.stop, 'blocked', JSON.stringify(r.stop))
      return ok(loom(s, 'next'))
    },
  },
  { label: '検査の証拠が不足している（--insufficient-evidence）', fail: (s) => ok(loom(s, 'record-hand', '--insufficient-evidence', '--reason', '検査の環境が無い')) },
  { label: 'next までに対象が変わった', redo: APP, fail: (s) => { put(s.repo, APP, '// 書き換え\n'); return ok(loom(s, 'next')) } },
  { label: 'record-hand までに参照が変わった', redo: SPEC, fail: (s, h) => { putRecord(s, h); put(s.repo, SPEC, '# 書き換えた仕様\n'); return recordHand(s, h) } },
]) {
  test(`条件 7: ${label}なら blocked で止まり、報告に指摘が載らない`, async (t) => {
    const { s, h } = atLlm(t)
    const stop = await fail(s, h)
    assert.deepEqual([stop.stop, stop.cause], ['blocked', cause], JSON.stringify(stop))
    assert.equal(readContract(s.state, KIND.LOOM_STATUS).stopped.stop, 'blocked')
    assert.equal(stop.report.review, undefined)
    assert.ok(!JSON.stringify(stop.report).includes(CLAIM), JSON.stringify(stop.report))
    if (!redo) return
    // 途中で変わった対象の結果を混ぜず、取り消して展開し直した run が今の版を対象にする。
    assert.match(stop.reasons.join(' '), /expand-todo/)
    ok(loom(s, 'record-hand', '--cancel'))
    const { review } = expand(s)
    assert.equal(review.run, 2)
    const { sha } = [...review.targets, ...review.refs].find((f) => f.path === redo)
    assert.ok(sha256(s, redo).startsWith(sha), `${redo} の指紋が今の中身でない: ${sha}`)
  })
}
