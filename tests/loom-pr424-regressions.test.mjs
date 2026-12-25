// PR #424 のレビュー指摘（A1〜A5・B）と、その修正への検証役の指摘（N1〜N3）の回帰テスト。期待値は指摘と対応計画が求める振る舞いから決め、今の実装から写さない。
// goal・audit・loom の 3 つの入口と ledger の REGISTRY を跨いで照らすので、配布物に入らないリポジトリ直下の tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as api from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { REGISTRY } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { STAGE_SPECS, validateStageSpecs } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as auditCli, defaultFile, putFile as putAuditFile, setup as auditSetup } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import { cli as goalCli, drive as goalDrive, fakeAgent as goalAgent } from '../plugins/loom/skills/goal/scripts/test-harness.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { isComputed, noFindingsFor, putTestDesign, throughComputed } from './helpers/test-design.mjs'

const { KIND, LOOM_CHECKS, findingsFile, readContract, readFindings, readTodo } = api
const run = (argv) => loomMain(argv)

function tmp(t, prefix) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// ---------------- loom の playbook run の fixture（tests/loom-p2-driver.test.mjs と同じ形） ----------------

function setupLoom(t) {
  const dir = tmp(t, 'loom-pr424-')
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const p = {
    request: path.join(docs, 'request.md'),
    goal: path.join(docs, 'goal.md'),
    spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'),
    implFile: path.join(repo, 'app.mjs'),
  }
  writeFileSync(p.request, '機能 A を実装する。\n')
  writeFileSync(p.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(p.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(p.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(p.implFile, 'export const add = (a, b) => a + b\n')
  return { dir, state, repo, docs, ...p }
}

function writeChildContract(stateDir, owner, file, data) {
  const d = path.join(stateDir, 'out', owner)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}

function writeStageFindings(stateDir, owner, stage, doc) {
  const d = path.join(stateDir, 'out', owner, 'stages', stage)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, findingsFile(doc)), JSON.stringify(doc, null, 1))
}

function writeJsonFile(dir, name, data) {
  const f = path.join(dir, name)
  writeFileSync(f, JSON.stringify(data, null, 1))
  return f
}

const fakeGoal = ({ unmet = [] } = {}) => ({
  schema: 1,
  text: '機能 A を実装する',
  version: 'gv1',
  goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
  criteria: [],
  constraints: [],
  decisions: [],
  unmet,
  sources: { request: '/req.md', decisions: null, spec: null },
})
const fakeGoalStatusBare = () => ({
  schema: 1,
  cycle: 1,
  stopped: { stop: 'complete', reasons: ['ok'] },
  questions: [],
  pending: null,
  events: [],
  calls: [],
  agents_total: 1,
  unseen: [],
  verified_goal_version: 'gv1',
})

function initLoomWithFakeGoal(t, goalOpts) {
  const s = setupLoom(t)
  const r = run([
    'init', '--state', s.state, '--playbook', 'create', '--repo', s.repo,
    '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChildContract(s.state, 'goal', 'goal.json', fakeGoal(goalOpts))
  writeChildContract(s.state, 'goal', 'status.json', { ...fakeGoalStatusBare(), ...verifiedGoal('gv1', s) })
  putGoalRequest(s.state, s.request)
  putTestDesign(s.state)
  return s
}

const expand = (s) => run(['expand-todo', '--state', s.state, '--skip', 'prd:既存', '--skip', 'spec:既存'])
const viaLoom = (h) => LOOM_CHECKS.includes(h.check)

// 1 つの手を確定させる。withRound: false なら --round を渡さない（record-hand が周を自分で数える経路）。
// LOOM_CHECKS に無い check（llm・before）の指摘は書き手（audit・verify）の置き場に直接書き、record-hand に --findings-file を渡さない。
function completeHand(s, h, { findings = [], withRound = true } = {}) {
  if ((h.hand === 2 || h.hand === 4) && !viaLoom(h)) {
    writeStageFindings(s.state, h.method === 'llm' ? 'audit' : 'verify', h.stage, {
      schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings, ...goalRows(s.state, h),
    })
  }
  if (isComputed(h.check)) noFindingsFor(h.check, findings)
  const ff = (h.hand === 2 || h.hand === 4) && viaLoom(h) && !isComputed(h.check)
    ? ['--findings-file', writeJsonFile(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`, findings)]
    : []
  const rec = run([
    'record-hand', '--state', s.state,
    '--stage', h.stage, '--entry', String(h.entry),
    ...(withRound ? ['--round', String(h.round)] : []),
    '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []),
    ...(h.method ? ['--method', h.method] : []),
    ...ff,
  ])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

const next = (s) => {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  return n.output
}

// ---------------- A1・N1: audit の指摘の全ての入口は、書き出す組と同じ組を照らす ----------------
// 指摘（stage-driver.mjs:120・検証役の N1）: 層の引用の照合の意味が入口ごとに違う。全文レビューの取り込みは位置ごとに照らしてどれか 1 つで受けるが、
// 事実の path・quote は先頭の位置で、write-findings はその組（paths[0]・quote）だけを照らす。先頭の位置が層の外で 2 番目が層の中の指摘は、
// 取り込みを通って write-findings で落ち、その段の指摘が 1 件も書けなくなる。
// 照らす性質: 取り込みで受けた指摘は write-findings でも書ける（受けない指摘は取り込みで拒む）。loom の段 driver は層の引用を照らさない
// （LLM の指摘を書くのは audit の write-findings だけ）ので、照らす入口は audit の側だけにある。

const Q = 'エラー時に終了状態 1 を返す実装になっている。'
const A_TEXT = `// ${Q}\nexport const a = 1\n`
const B_TEXT = `// ${Q}\nexport const b = 2\n`

// audit の本物の流れで、全文レビューの指摘を取り込み、probe で確定させてから write-findings を流す。
// src/a.mjs は対象だが層の生成物でなく、層 impl の生成物は src/b.mjs だけ。引用 Q は両方にある。
// write-findings は段の手（--stage-hand）でだけ流れ、段の記録に入るのは照らす先の文（basis）を持つ文書の不一致だけ（P2c）。
// 照らす先の文は層 impl の照らす先 docs/spec.md から引き、対象（targets）は --layer-files と同じ組にする。
const SPEC_Q = '仕様: エラー時は終了状態 2 を返す。'
async function fullReviewThenWrite(t, locationsOf) {
  const s = auditSetup(t, {
    files: { 'src/a.mjs': A_TEXT, 'src/b.mjs': B_TEXT },
    phase: 'impl',
    init: false,
    args: ['--stage', 'impl', '--layer-files', JSON.stringify({ impl: ['src/b.mjs'] })],
  })
  putAuditFile(s.repo, 'docs/spec.md', `# Spec\n\n${SPEC_Q}\n`)
  const layers = (o) => Object.fromEntries(api.LAYER_IDS.map((l) => [l, (o[l] || []).map((p) => path.join(s.repo, p))]))
  const stageHand = { frame: 'b1|c1', runnable: true, goal_text_rel: 'out/goal/goal.json', basis: layers({ impl: ['docs/spec.md'] }), targets: layers({ impl: ['src/b.mjs'] }) }
  s.r = auditCli(...s.initArgv, '--stage-hand', JSON.stringify(stageHand))
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const log = []
  let tries = 0
  const r = await s.drive({
    full_review: () => {
      tries += 1
      return {
        findings: [{ claim: '終了状態が 1', locations: locationsOf(tries), obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'impl', claim_kind: 'doc_mismatch', evidence_level: 2, basis: { path: 'docs/spec.md', quote: SPEC_Q }, need: 'counterexample' }],
        references: [],
      }
    },
  }, { maxSteps: 8, log, onProbe: () => null })
  const submits = log.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  assert.ok(submits.length >= 1, `全文レビューが流れない: ${JSON.stringify(r.stop)}`)
  assert.equal(r.probe && r.probe.step, 'probe', JSON.stringify(r.stop))
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  s.putAnswer(r.probe.answer_file, {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => ({
      intent_id: it.id,
      key: it.key,
      verdict: it.kind === 'finding' ? 'keep' : 'supported',
      summary: '確認',
      quote: Q,
      support: it.kind === 'goal' ? it.related : [],
      added_findings: [],
      confirm: it.kind === 'finding' ? { verdict: 'agree', quote: Q, reason: '一致' } : null,
    })),
    undecided: [],
    groups: q.group.enabled ? { groups: [{ id: '1', layer: 'impl', root_cause: '終了状態の不一致', keys: q.intents.filter((i) => i.kind === 'finding').flatMap((i) => i.basis) }], unassigned: [] } : null,
  })
  const imp = auditCli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 0, JSON.stringify(imp))
  // write-findings は next が complete を返した後でだけ受ける（P2c）
  const done = auditCli('next', '--state', s.state)
  assert.equal(done.stop, 'complete', JSON.stringify(done))
  const wf = auditCli('write-findings', '--state', s.state, '--stage', 'impl', '--run', '1', '--entry', '1', '--round', '1', '--hand', '4')
  const rec = wf.code === 0 ? readFindings(s.state).find((x) => x.stage === 'impl' && x.data.check === 'llm') : null
  return { submits, wf, rec }
}

test('A1・N1: 先頭の位置が層の外で 2 番目が層の中の全文レビューの指摘は、取り込みで拒み、層の中を先頭に直した指摘は write-findings が書く', async (t) => {
  const outsideFirst = [{ unit: 'src/a.mjs', quote: Q }, { unit: 'src/b.mjs', quote: Q }]
  const insideFirst = [{ unit: 'src/b.mjs', quote: Q }, { unit: 'src/a.mjs', quote: Q }]
  const { submits, wf, rec } = await fullReviewThenWrite(t, (n) => (n === 1 ? outsideFirst : insideFirst))
  // 取り込みで受けた指摘は write-findings でも書ける（同じ組を照らす）。
  if (submits[0].ok) assert.equal(wf.code, 0, `取り込みで受けた指摘を write-findings が書けない: ${JSON.stringify(wf)}`)
  assert.equal(submits[0].ok, false, `先頭の位置（src/a.mjs）が層の外の指摘を取り込みで受けた: ${JSON.stringify(submits[0])}`)
  assert.ok(submits[0].problems.some((m) => m.includes('src/a.mjs') && m.includes('生成物のファイル')), JSON.stringify(submits[0].problems))
  // 対照: 層の中の位置を先頭にした指摘は受けて、write-findings がその組（src/b.mjs・Q）で書く。
  assert.equal(submits.at(-1).ok, true, JSON.stringify(submits.at(-1)))
  assert.equal(wf.code, 0, JSON.stringify(wf))
  assert.equal(wf.count, 1, JSON.stringify(wf))
  assert.equal(rec.data.findings[0].path, 'src/b.mjs')
  assert.equal(rec.data.findings[0].quote, Q)
})

// ---------------- A2: unmet が残った goal で expand-todo は todo を展開しない ----------------
// 指摘（loom-cli.mjs:657）: expand-todo の確定の判定が unmet を見ない。decide の Step 1 と同じ「確定していて unmet が空」で判定する。

test('A2: goal が complete・版一致でも unmet が残っていれば、next は goal を呼び、expand-todo は拒否して todo を作らない', (t) => {
  const s = initLoomWithFakeGoal(t, {
    unmet: [{ id: 'O1', outcome: '受け止められていない成果', quotes: [{ source: 'request', quote: '機能 A を実装' }] }],
  })
  // 対照: fixture が GOAL_SCHEMA を通り、unmet 1 件の確定済みの契約として読めること（別の理由で拒否されたのではない）。
  const g = readContract(s.state, KIND.GOAL)
  assert.ok(g, 'goal.json が読める')
  assert.equal(g.unmet.length, 1)
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).verified_goal_version, g.version)

  const n = next(s)
  assert.equal(n.action, 'call', JSON.stringify(n))
  assert.equal(n.skill, 'goal')

  const r = expand(s)
  assert.equal(r.code, 2, `unmet が残る goal で todo を展開した: ${JSON.stringify(r.output)}`)
  assert.equal(readTodo(s.state), null, '拒否したときは todo-1.json を作らない')
})

test('A2 対照: unmet が空の確定済みの goal なら expand-todo が通る', (t) => {
  const s = initLoomWithFakeGoal(t)
  const r = expand(s)
  assert.equal(r.code, 0, JSON.stringify(r))
  assert.equal(readTodo(s.state).run, 1)
})

// ---------------- A3: --round を省略した record-hand の周は driver の周と一致する ----------------
// 指摘（loom-cli.mjs:562）: --round 省略時の周の数え方と rework の subject の形が driver と別々に書かれ、ずれると手が確定せず同じ手が返り続ける。

test('A3: rework を挟んだ 2 周目でも、--round を省略した record-hand の周が next の周と一致し、次の next は先の手へ進む', (t) => {
  const s = initLoomWithFakeGoal(t)
  assert.equal(expand(s).code, 0)

  // 1 周目: 手 1 → 手 2 機械（0 件）→ 手 2 LLM（block 指摘）で rework。いずれも --round を渡さない。
  const h1 = next(s)
  assert.equal(h1.round, 1)
  assert.equal(completeHand(s, h1, { withRound: false }).round, 1)
  const h2 = next(s)
  assert.equal(h2.hand, 2)
  assert.notEqual(h2.subject, h1.subject, '1 周目の手 1 が確定して手 2 へ進む')
  const h2llm = throughComputed(() => next(s), (x) => assert.equal(completeHand(s, x, { withRound: false }).round, 1))
  assert.equal(h2llm.method, 'llm', JSON.stringify(h2llm))
  assert.equal(completeHand(s, h2llm, { withRound: false, findings: [{ id: 'F1', layer: 'test', severity: 'block', claim: '欠陥', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }] }).round, 1)

  // 2 周目: 手 1 → 手 2 機械（--round 無し）。毎回、record-hand の周が next の周と同じで、次の next が同じ手を返さない。
  const r2h1 = next(s)
  assert.equal(r2h1.round, 2, JSON.stringify(r2h1))
  assert.equal(r2h1.hand, 1)
  assert.equal(completeHand(s, r2h1, { withRound: false }).round, r2h1.round, 'record-hand が数えた周が driver の周と一致する')

  const r2h2 = next(s)
  assert.equal(r2h2.action, 'hand')
  assert.notEqual(r2h2.subject, r2h1.subject, '2 周目の手 1 が確定して同じ手が返り続けない')
  assert.equal(r2h2.round, 2)
  assert.equal(r2h2.hand, 2)
  assert.equal(completeHand(s, r2h2, { withRound: false }).round, 2)
  // 書いた指摘の周も 2 周目（driver が指摘を探す周）に付く。
  const rounds = readFindings(s.state).filter((x) => x.stage === 'test' && x.data.check === r2h2.check).map((x) => x.data.round).sort()
  assert.deepEqual(rounds, [1, 2])

  const r2h2llm = throughComputed(() => next(s), (x) => assert.equal(completeHand(s, x, { withRound: false }).round, 2))
  assert.equal(r2h2llm.round, 2)
  assert.equal(r2h2llm.hand, 2)
  assert.equal(r2h2llm.method, 'llm', JSON.stringify(r2h2llm))
})

// ---------------- A4: verify の check 名は REGISTRY と playbooks で同じ集合 ----------------
// 指摘（playbooks.mjs:7）: VERIFY_MACHINE_CHECKS は REGISTRY の VERIFY_FINDINGS 行の写し。計画は ledger に VERIFY_CHECKS を置いて両方がそれを使う。

const verifyFindingsEntry = () => REGISTRY.find((e) => e.kind === 'VERIFY_FINDINGS')
// REGISTRY が受ける check 名を、VERIFY_FINDINGS 行の file の正規表現の最後の (a|b|c) から取る（名前を写さない）。
function registryVerifyNames() {
  const src = verifyFindingsEntry().file.source
  const m = /\(([^()]*)\)\\\.json\$$/.exec(src)
  assert.ok(m, `VERIFY_FINDINGS の file から check 名を取れない: ${src}`)
  return m[1].split('|')
}
const withTestHand4Machine = (names) => ({
  ...STAGE_SPECS,
  test: { ...STAGE_SPECS.test, checks: { ...STAGE_SPECS.test.checks, hand4: { ...STAGE_SPECS.test.checks.hand4, machine: names } } },
})
const unknownCheckProblems = (names) => validateStageSpecs(withTestHand4Machine(names)).filter((p) => p.includes('未知の検査'))

test('A4: ledger が verify の check 名を VERIFY_CHECKS として export し、REGISTRY の VERIFY_FINDINGS が受ける名前と一致する', () => {
  assert.ok(Array.isArray(api.VERIFY_CHECKS), 'api.mjs が VERIFY_CHECKS を export する（計画 A4）')
  assert.deepEqual([...api.VERIFY_CHECKS].sort(), [...registryVerifyNames()].sort())
  for (const name of api.VERIFY_CHECKS) {
    const file = findingsFile({ run: 1, entry: 1, round: 1, hand: 4, check: name })
    assert.ok(verifyFindingsEntry().file.test(file), `REGISTRY が ${file} を受けない`)
  }
})

test('A4: playbooks が受ける機械検査は LOOM_CHECKS と REGISTRY の verify の名前の和で、その外を拒む', () => {
  const verifyNames = registryVerifyNames()
  for (const name of verifyNames) assert.deepEqual(unknownCheckProblems([name]), [], `verify の ${name} を段の表が拒む`)
  for (const name of LOOM_CHECKS) assert.deepEqual(unknownCheckProblems([name]), [], `loom の ${name} を段の表が拒む`)
  // 正本の段の表の機械検査のうち LOOM_CHECKS に無いものは、全て REGISTRY の verify の名前に入る。
  const machine = Object.values(STAGE_SPECS).flatMap((sp) => Object.values(sp.checks).flatMap((ch) => (ch ? ch.machine : [])))
  for (const m of machine.filter((x) => !LOOM_CHECKS.includes(x))) assert.ok(verifyNames.includes(m), `段の表の ${m} を REGISTRY の verify が受けない`)
  // 負例: どちらにも無い名前は拒む（検査の検出力）。
  for (const name of ['no_such_check', 'llm']) assert.equal(unknownCheckProblems([name]).length, 1, `${name} を拒まない`)
})

// ---------------- A5: goal の確定後・loom の最初の next の前に引用元が変わっても報告に開示される ----------------
// 指摘（loom-cli.mjs:114）: 引用元の指紋を取るのが loom が確定を初めて見た時点なので、その間の変更が開示されない。
// 修正後の loom は goal が確定した時点の指紋を読むので、goal を本物の goal CLI で確定させる（fake の契約にはその指紋が無い）。

const REQ = '値を計算する関数を作り、使い方を書いてほしい'

async function loomWithRealGoal(t) {
  const dir = tmp(t, 'loom-pr424-a5-')
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const request = path.join(docs, 'request.md')
  const goal = path.join(docs, 'goal.md')
  const testFile = path.join(repo, 'app.test.mjs')
  const implFile = path.join(repo, 'app.mjs')
  writeFileSync(request, REQ)
  writeFileSync(goal, `- G1: 値を計算する関数と、その使い方の文書 〔request: ${REQ}〕\n`)
  writeFileSync(testFile, 'assert.equal(f(1), 2)\n')
  writeFileSync(implFile, 'export const f = (x) => x + 1\n')
  const li = run([
    'init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', request, '--goal', goal, ...partsArgs(request),
    '--layer-files', JSON.stringify({ test: [testFile], impl: [implFile] }),
  ])
  assert.equal(li.code, 0, JSON.stringify(li))
  const gi = goalCli('init', '--state', state, '--repo', repo, '--request', request, '--goal', goal, ...partsArgs(request))
  assert.equal(gi.code, 0, JSON.stringify(gi))
  const done = await goalDrive(state, goalAgent(), { out: dir })
  assert.equal(done.stop && done.stop.stop, 'complete', `goal が確定しない（Lean の検証器が要る）: ${JSON.stringify(done.stop)}`)
  return { dir, state, request }
}

for (const changed of [true, false]) {
  test(`A5: goal の確定後、loom の最初の next の前に request.md を${changed ? '書き換えると、報告に引用元の変化が開示される' : '書き換えなければ、引用元の変化は開示されない（対照）'}`, async (t) => {
    const s = await loomWithRealGoal(t)
    if (changed) writeFileSync(s.request, `${REQ}\n\n新しい条件も足す`)
    const n0 = next(s)
    assert.equal(n0.action, 'expand_todo', `loom は確定した goal を照らし直さず todo の展開へ進む: ${JSON.stringify(n0)}`)
    const exp = run(['expand-todo', '--state', s.state])
    assert.equal(exp.code, 0, JSON.stringify(exp))
    const h = next(s)
    assert.equal(h.action, 'hand', JSON.stringify(h))
    const c = run(['record-hand', '--state', s.state, '--cancel', '--reason', '確認のため終了'])
    assert.equal(c.code, 0, JSON.stringify(c))
    const disclosed = c.output.report.disclosures.some((d) => d.includes('goal の引用元が run の途中で変わった'))
    assert.equal(disclosed, changed, JSON.stringify(c.output.report.disclosures))
  })
}

// ---------------- B: record-hand は LOOM_CHECKS に無い check の --findings-file を拒否する ----------------
// 指摘（loom-cli.mjs:605）: llm・before の check に --findings-file を渡すと、指摘を黙って捨てて ok を返し、段が合格に進む。

const B_CASES = [
  {
    name: '手 2 の llm',
    pick: (h) => h.stage === 'test' && h.hand === 2 && h.method === 'llm',
    finding: (s) => ({ id: 'F1', layer: 'test', severity: 'block', claim: '欠陥', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }),
  },
  {
    name: '手 4 の before（verify の機械検査）',
    pick: (h) => h.stage === 'test' && h.hand === 4 && h.check === 'before',
    finding: () => ({ id: 'F1', layer: 'test', severity: 'block', claim: 'テストが実装前に通ってしまう', path: null, quote: '' }),
  },
]

for (const c of B_CASES) {
  test(`B: record-hand は ${c.name} の --findings-file を ok にせず拒否し、指摘も settle の行も書かない`, (t) => {
    const s = initLoomWithFakeGoal(t)
    assert.equal(expand(s).code, 0)
    let h
    for (let i = 0; i < 10; i++) {
      h = next(s)
      if (c.pick(h)) break
      completeHand(s, h)
    }
    assert.ok(c.pick(h), `対象の手に届かない: ${JSON.stringify(h)}`)
    assert.ok(!LOOM_CHECKS.includes(h.check), `対照: ${h.check} は LOOM_CHECKS に無い check`)
    const before = readFindings(s.state).length
    const rec = run([
      'record-hand', '--state', s.state,
      '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
      '--hand', String(h.hand), '--subkind', h.subkind,
      ...(h.check ? ['--check', h.check] : []),
      ...(h.method ? ['--method', h.method] : []),
      '--findings-file', writeJsonFile(s.dir, 'b-findings.json', [c.finding(s)]),
    ])
    assert.equal(rec.code, 2, `渡した指摘を捨てて受理した: ${JSON.stringify(rec.output)}`)
    assert.equal(rec.output.ok, false)
    assert.equal(readFindings(s.state).length, before, '拒否したときは指摘を書かない')
    const again = next(s)
    assert.equal(again.subject, h.subject, '拒否した手は確定せず、同じ手が返る')
  })
}

// ---------------- N2: 記録の無い検査の手を合格に変えない ----------------
// 指摘（検証役の N2）: record-hand は audit・verify の記録があるかを見ずに settle の行を書き、driver は記録が無ければ指摘 0 件として先へ進む。
// write-findings の失敗や流し忘れでも段が合格する（docs/design/loom-playbook.md「必須検査の未実行は証拠不足として blocked」に反する）。

// 対象の手まで、記録を書いて確定させながら進める。
function reachHand(s, pick) {
  let h
  for (let i = 0; i < 12; i++) {
    h = next(s)
    if (pick(h)) return h
    completeHand(s, h)
  }
  assert.fail(`対象の手に届かない: ${JSON.stringify(h)}`)
}
// 記録を置かずに手を確定させる（--findings-file を渡さない）。
const settleBare = (s, h) => run([
  'record-hand', '--state', s.state,
  '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
  '--hand', String(h.hand), '--subkind', h.subkind,
  ...(h.check ? ['--check', h.check] : []),
  ...(h.method ? ['--method', h.method] : []),
])

const N2_CASES = [
  { name: '手 2 の llm（audit が書く）', pick: (h) => h.stage === 'test' && h.hand === 2 && h.method === 'llm', owner: 'audit' },
  { name: '手 4 の before（verify が書く）', pick: (h) => h.stage === 'test' && h.hand === 4 && h.check === 'before', owner: 'verify' },
  { name: '手 4 の llm（audit が書く）', pick: (h) => h.stage === 'test' && h.hand === 4 && h.method === 'llm', owner: 'audit' },
]

for (const c of N2_CASES) {
  test(`N2: ${c.name} を記録なしで確定させると、次の next は先へ進まず証拠不足で blocked にし、記録を置けば同じ run で先へ進む`, (t) => {
    const s = initLoomWithFakeGoal(t)
    assert.equal(expand(s).code, 0)
    const h = reachHand(s, c.pick)
    const rec = settleBare(s, h)
    assert.equal(rec.code, 0, JSON.stringify(rec))
    const n = next(s)
    assert.equal(n.stop, 'blocked', `記録の無い検査の手を指摘 0 件として先へ進んだ: ${JSON.stringify(n)}`)
    assert.equal(n.cause, 'insufficient_evidence', JSON.stringify(n))
    assert.equal(n.run_id, h.run_id, '一時停止で run を終えない')
    // 対照: 書き手の置き場に記録を置くと、同じ run で先へ進む（門で止まり続けない）。
    writeStageFindings(s.state, c.owner, h.stage, {
      schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [], ...goalRows(s.state, h),
    })
    const after = next(s)
    assert.ok(after.action === 'hand' || after.stop === 'complete', JSON.stringify(after))
    assert.notEqual(after.subject, h.subject)
    assert.equal(after.run_id, h.run_id)
  })
}

test('N2: 指摘を受ける loom の機械検査（test_ownership）の手は --findings-file が要り、省いた record-hand を拒んで記録も settle の行も書かない', (t) => {
  const s = initLoomWithFakeGoal(t)
  assert.equal(expand(s).code, 0)
  const h = reachHand(s, (x) => x.stage === 'test' && x.hand === 4 && x.check === 'test_ownership')
  const before = readFindings(s.state).length
  const rec = settleBare(s, h)
  assert.equal(rec.code, 2, `指摘を渡さない loom の機械検査を指摘 0 件として確定させた: ${JSON.stringify(rec.output)}`)
  assert.equal(readFindings(s.state).length, before)
  assert.equal(next(s).subject, h.subject, '拒否した手は確定せず、同じ手が返る')
  // 対照: 指摘が無いことは空の配列で明示すれば確定する。
  assert.equal(completeHand(s, h, { findings: [] }).subject, h.subject)
  assert.notEqual(next(s).subject, h.subject)
})

// ---------------- N3: 確定した goal の status は確定した時点の指紋を必ず持つ ----------------
// 指摘（検証役の N3）: goalSourceChanges は verified_inputs の無い status で [] を返す（見ていないものを「変化なし」にする）。
// verified_goal_version と verified_inputs が別々に任意なので、照合済み版があって指紋の無い status がスキーマを通る。

function goalStatusFile(t, status) {
  const state = tmp(t, 'loom-pr424-n3-')
  writeChildContract(state, 'goal', 'status.json', status)
  return state
}
const n3Inputs = (t) => {
  const d = tmp(t, 'loom-pr424-n3-in-')
  const request = path.join(d, 'request.md')
  const goal = path.join(d, 'goal.md')
  writeFileSync(request, '機能 A を実装する。\n')
  writeFileSync(goal, 'G1: 機能 A\n')
  const fp = (p) => ({ path: p, sha: api.snapshotFile(p).sha })
  return { goal: fp(goal), request: fp(request), decisions: null, spec: null, criteria: null, constraints: null }
}

test('N3: 照合済み版があって確定した時点の指紋の無い goal の status は、スキーマが拒む', (t) => {
  const state = goalStatusFile(t, fakeGoalStatusBare())
  assert.throws(() => readContract(state, KIND.GOAL_STATUS), /GOAL_STATUS.*スキーマに合わない/)
})

test('N3: 指紋の request が null の status は、スキーマが拒む（goal の init が必ず受け、答えでも置き換わらない入力）', (t) => {
  const state = goalStatusFile(t, { ...fakeGoalStatusBare(), verified_inputs: { ...n3Inputs(t), request: null } })
  assert.throws(() => readContract(state, KIND.GOAL_STATUS), /GOAL_STATUS.*スキーマに合わない/)
  // 対照: goal の本文は --text の答えで台帳の持ち物になると入力のファイルを持たない（null）。
  const textGoal = goalStatusFile(t, { ...fakeGoalStatusBare(), verified_inputs: { ...n3Inputs(t), goal: null } })
  assert.equal(readContract(textGoal, KIND.GOAL_STATUS).verified_inputs.goal, null)
})

test('N3 対照: 照合済み版と指紋を両方持つ status・両方持たない status はスキーマを通る', (t) => {
  const both = goalStatusFile(t, { ...fakeGoalStatusBare(), verified_inputs: n3Inputs(t) })
  assert.ok(readContract(both, KIND.GOAL_STATUS).verified_inputs)
  const { verified_goal_version: _v, ...none } = fakeGoalStatusBare()
  const neither = goalStatusFile(t, none)
  assert.equal(readContract(neither, KIND.GOAL_STATUS).verified_goal_version, undefined)
})

test('N3: goalSourceChanges は確定した goal の status に指紋が無ければ、変化なし（[]）を返さずに投げる', () => {
  assert.throws(() => api.goalSourceChanges(fakeGoal(), fakeGoalStatusBare()), api.LedgerError)
})
