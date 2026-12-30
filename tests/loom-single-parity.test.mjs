// Issue #531: 合成した新規依頼（create）・修正（fix）・レビュー（review）の run を、通常の口（next・record-hand）と外部の口（single-hand の begin・record）で
// 同じ固定の応答で流し、必須の判定・周・差し戻し先・証拠・起動数・停止が一致することを確かめる。反例・境界値の欠落・質問の再開・版の変更を再生する。
// 子の CLI（test・verify・design・implement・triage・flow・settle・draft）は本物を流し、代置するのは役の提出と audit の記録と goal の契約だけ。
// 外部の口は本物の loom の CLI を毎回別のプロセスで流す。実モデルは流さない（固定の応答の範囲だけを確かめる。#365 の実測とは別）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readSelfRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { drive as driveImpl } from '../plugins/loom/skills/implement/scripts/test-harness.mjs'
import { DOC_KEYS } from './helpers/doc-design.mjs'
import { putDraft, runDesign as runDocDesign, runDraft } from './helpers/doc-stage-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { fixtureRepo, put } from './helpers/loom-review.mjs'
import { handWork, run, setup as runBoard } from './helpers/loom-run.mjs'
import { CHECKER, QUESTION, classMismatches, differences, external, launches, singleRefRows, standalone, trace } from './helpers/loom-parity.mjs'
import { cli } from './helpers/loom-single-hand.mjs'
import { ADD, BODY, CASE, IMPLS, implCli, implWork, inRepo, initImplement, ok, runImplement, start, targets, testBody, testUnit, testWork } from './helpers/loom-test-stage.mjs'
import { caseOf, contractCaseId } from './helpers/test-design.mjs'

// 同じ黒板を 2 つ作り、通常の口と外部の口で流して跡を比べる。跡・起動数・問いの記録と、口ごとの CLI の呼び出しの数を返す。
async function compare(t, { board, work, standaloneOpts = {}, externalOpts = {}, opts = {} }) {
  const a = await board(t)
  const b = await board(t)
  const A = await standalone(a, work, { ...opts, ...standaloneOpts })
  const B = await external(b, work, { ...opts, ...externalOpts })
  const ta = trace(a, A.end)
  const tb = trace(b, B.end)
  // 必須の判定（指摘の記録）・手の列・周・差し戻し先（訪れた段と周）・証拠・todo・停止の食い違いが 0 件。
  assert.deepEqual(differences(ta, tb), [])
  // 外部の口が呼び手に返した判定（class）が、指摘の記録と合う。
  assert.deepEqual(classMismatches(tb.verdicts, B.log.classes), [])
  // 起動数: 手の開始の行・異なる手・子の役の起動の合計が同じ（外部の口が手を余分に開始しない）。
  const la = launches(a, A.end)
  const lb = launches(b, B.end)
  assert.deepEqual(lb, la)
  assert.equal(la.hand_starts, la.hands, '同じ手を開始し直さない')
  // 外部の口の印は外部の口の runlog にだけ在る（通常の口の制御へ漏れない）。
  assert.deepEqual(singleRefRows(a), [])
  assert.ok(singleRefRows(b).length > 0)
  // 外部の口は、手ごとに begin と record を 1 度ずつ（問いの観測と拒否の再送を除く）。
  assert.equal(B.log.calls.begin - B.log.refused.length, lb.hand_starts)
  t.diagnostic(JSON.stringify({ visits: ta.visits, rounds: ta.rounds, launches: la, verdicts: ta.verdicts.filter((v) => v.findings.length), stop: ta.stop, calls: { standalone: A.log.calls, external: B.log.calls } }))
  return { a, b, A, B, ta, tb, la }
}

// ---------------- create: test と impl の段（本物の test・verify・design・implement） ----------------

const KIND = { name: 'kind', spec_id: 'AC1', values: ['新規', '更新'], range: null }
const C1 = { ...CASE, covers: ['kind=新規'] }
const C2 = caseOf(2, { condition: 'add(2, 2)', expect: '4 を返す', covers: ['kind=更新'] })
const BOUNDARY_BODY = testBody([`${contractCaseId(C1)} add`, ADD(1, 2, 3)], [`${contractCaseId(C2)} add`, ADD(2, 2, 4)])

// 周ごとのテストの設計とテストの本文を選ぶ。既定は 1 ケース・実装の 2 単位が揃うと通るテスト。
const PLANS = {
  normal: { units: () => [testUnit()], body: () => BODY.both },
  // 周 1 は分け方の値「更新」を覆うケースが無い（境界値の欠落）。周 2 で足す。
  boundary: { units: (r) => [testUnit({ partitions: [KIND], cases: r === 1 ? [C1] : [C1, C2] })], body: () => BOUNDARY_BODY },
  // 周 1 は何も確かめないテスト（実装の前に通る反例）。周 2 で確かめるテストに書き直す。
  vacuous: { units: () => [testUnit()], body: (r) => (r === 1 ? BODY.vacuous : BODY.add) },
}
const implTargets = (s) => targets(Object.keys(IMPLS).map((f) => inRepo(s, f)))
// 手 h の外の仕事をして、確定に渡す引数を返す。ask なら impl の手 3 の実装の役が試行の上限まで書かず、implement が問いで止まる。
const createWork = ({ plan = PLANS.normal, ask = false } = {}) => async (s, h) => {
  if (h.stage === 'test') return testWork(s, h, { units: plan.units(h.round), body: plan.body(h.round), redesign: true })
  if (!ask || h.hand !== 3) return implWork(s, h)
  ok(initImplement(s))
  const r = await driveImpl(s.state, s.repo, { implement: ({ task }) => ({ unit_id: task.id, written: [], notes: '書けなかった', unresolved: [] }) }, { out: path.join(s.dir, 'wf-implement-ng') })
  assert.equal(r.stop.stop, 'needs_input', JSON.stringify(r.stop))
  s.asked = r.stop.questions
  return QUESTION
}
// 利用者の答え: 問いの全てに answer で補足し、実装の役が書いて implement を complete にする。
async function answerImplement(s) {
  for (const q of s.asked) ok(implCli('answer', '--state', s.state, '--id', q.id, '--text', '受け持ちのファイルを書いて続ける'))
  assert.equal((await runImplement(s)).stop.stop, 'complete')
  return implTargets(s)
}
const createBoard = (t) => start(t)

test('新規依頼（create の test・impl）: 通しで、両方の口の判定・手・証拠・起動数が一致し、周は各段 1', async (t) => {
  const { ta } = await compare(t, { board: createBoard, work: createWork() })
  assert.equal(ta.stop, 'complete')
  assert.deepEqual(ta.rounds, { test: 1, impl: 1 })
  assert.deepEqual(ta.visits, ['test:e1:r1', 'impl:e1:r1'])
  assert.deepEqual(ta.verdicts.filter((v) => v.findings.length), [])
  // 一致が空どうしの比較でないこと: 全ての手の確定と、両方の書き手の証拠を拾っている。
  assert.deepEqual(ta.settled, ta.hands.map((x) => `${x}=settled`))
  for (const owner of ['verify', 'audit']) assert.ok(ta.evidence.some((f) => f.startsWith(`${owner}/`)), JSON.stringify(ta.evidence))
})

for (const [name, plan, claim] of [
  ['反例（実装の前に通るテスト）', PLANS.vacuous, /^実装の前に通った: src\/app\.test\.mjs/],
  ['境界値の欠落（分け方の値を覆うケースが無い）', PLANS.boundary, /^U9 の分け方の値 kind=更新 をどのケースも覆わない$/],
]) {
  test(`新規依頼の${name}: 両方の口で同じ検査の手が block の指摘を出し、test の周 2 へ 1 度だけ差し戻して complete になる`, async (t) => {
    const { ta } = await compare(t, { board: createBoard, work: createWork({ plan }) })
    assert.equal(ta.stop, 'complete')
    assert.deepEqual(ta.visits, ['test:e1:r1', 'test:e1:r2', 'impl:e1:r1'])
    assert.deepEqual(ta.rounds, { test: 2, impl: 1 }, '内側で余分な周を回さない')
    const heavy = ta.verdicts.filter((v) => v.findings.some((f) => f.severity === 'block'))
    assert.equal(heavy.length, 1, JSON.stringify(heavy))
    assert.ok(heavy[0].at.startsWith('test:e1:r1:'), heavy[0].at)
    assert.ok(heavy[0].findings.some((f) => f.layer === 'test' && claim.test(f.claim)), JSON.stringify(heavy[0]))
  })
}

test('新規依頼の質問の再開: implement の問いで、通常の口は next の needs_input、外部の口は question を返し、答えた後は同じ手から続けて同じ結果になる', async (t) => {
  const { A, B, ta, la } = await compare(t, { board: createBoard, work: createWork({ ask: true }), opts: { answer: answerImplement } })
  assert.equal(ta.stop, 'complete')
  const at = (q) => [q.stage, q.entry, q.round, q.hand]
  const ids = (q) => q.halted_skill.questions.map((x) => x.id)
  assert.deepEqual(A.log.questions.map((q) => [...at(q), q.stop, q.halted_skill.skill, ids(q)]), [['impl', 1, 1, 3, 'needs_input', 'implement', ['attempts:U1']]])
  assert.deepEqual(B.log.questions.map((q) => [...at(q), q.class, q.halted_skill.skill, ids(q)]), [['impl', 1, 1, 3, 'question', 'implement', ['attempts:U1']]])
  // 問いで止まった手を開始し直さない（開始の行は手の数と同じ）。
  assert.equal(la.hand_starts, la.hands)
  assert.deepEqual(ta.rounds, { test: 1, impl: 1 })
})

// 版の変更: test の手 2 の LLM の手を開始した後に仕様を書き換える。
const atAudit = (h) => h.stage === 'test' && h.hand === 2 && h.method === 'llm'
const editSpec = (s) => { s.original = readFileSync(s.spec, 'utf8'); writeFileSync(s.spec, `${s.original}\nSPEC-2: 開始の後に足した\n`) }
const restoreSpec = (s) => writeFileSync(s.spec, s.original)
// 開始した担い手が同じ手を begin し直す（再送）。
const spawnBegin = (s) => cli('single-hand', 'begin', '--state', s.state, '--actor', CHECKER)

test('新規依頼の版の変更: 手の間に仕様が変わると、外部の口は resume と record で stale を返して確定せず、元に戻すと同じ手を確定し、通常の口と同じ跡になる', async (t) => {
  const seen = {}
  const { ta } = await compare(t, {
    board: createBoard,
    work: createWork(),
    // 通常の口は変わった間に何も呼ばない（戻してから record-hand する）。変わった間に next を呼んだときの違いは次のテストが見る。
    standaloneOpts: { onHand: (s, h) => { if (atAudit(h)) { editSpec(s); restoreSpec(s) } } },
    externalOpts: {
      onBegin: (s, b, { record, resume }) => {
        if (!atAudit(b)) return
        editSpec(s)
        const r = resume()
        const rec = record([])
        seen.external = { resume: r.output.state, stale: r.output.stale, record: [rec.code, rec.output.class, rec.output.reason] }
        restoreSpec(s)
        seen.restored = resume().output.state
      },
    },
  })
  assert.equal(ta.stop, 'complete')
  assert.deepEqual(seen.external, { resume: 'stale', stale: ['basis'], record: [2, 'refused', 'stale'] })
  assert.equal(seen.restored, 'begun')
  assert.deepEqual(ta.rounds, { test: 1, impl: 1 })
})

test('版の変更の間の口の違い: 通常の口の next は変わった版で test の手 1 を開き直し、外部の口は開始した手が未確定のまま新しい手を開始しない', async (t) => {
  const hand1Starts = (s) => readSelfRun(s.state, 'loom').run.rows.filter((r) => r.kind === 'start' && r.stage === 'test' && /^e1:hand1:/.test(r.subject)).map((r) => r.subject)
  const reach = (driver, s, hooks) => driver(s, createWork(), { ...hooks, until: () => s.reached })
  const a = createBoard(t)
  let reopened
  const A = await reach(standalone, a, { onHand: (s, h, { next }) => { if (!atAudit(h)) return; editSpec(s); reopened = next(); restoreSpec(s); s.reached = true } })
  assert.deepEqual([reopened.action, reopened.stage, reopened.hand, reopened.subject], ['hand', 'test', 1, 'e1:hand1:design#2'])
  assert.deepEqual(hand1Starts(a), ['e1:hand1:design#1', 'e1:hand1:design#2'])
  // 開き直しは余分な手の開始として数える（連番が違っても同じ手。compare の「同じ手を開始し直さない」の陰性対照）。
  const la = launches(a, A.end)
  assert.equal(la.hand_starts - la.hands, 1, JSON.stringify(la))
  const b = createBoard(t)
  let refusedBegin
  await reach(external, b, {
    onBegin: (s, x) => {
      if (!atAudit(x)) return
      editSpec(s)
      refusedBegin = spawnBegin(s)
      restoreSpec(s)
      s.reached = true
    },
  })
  // 変わった版では次の手が手 1 の開き直しになるが、開始した手が未確定なので断る。
  assert.deepEqual([refusedBegin.code, refusedBegin.output.reason], [2, 'conflict'], JSON.stringify(refusedBegin.output))
  assert.deepEqual(hand1Starts(b), ['e1:hand1:design#1'])
})

// ---------------- create: prd と spec の段（本物の triage・flow・settle・draft） ----------------

const DOCS = {
  prd: { md: '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n', meta: { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: '機能 A' }] } },
  spec: {
    md: [
      '# 認証の仕様', '', '## 状態', '', '```mermaid', 'stateDiagram-v2', '    [*] --> 待機', '    待機 --> 認証中 : 送信', '    認証中 --> 完了 : 成功',
      '    認証中 --> 待機 : 失敗', '    完了 --> [*]', '```', '', '## 仕様項目', '', '#### SP-AUTH-001 ログイン', '', 'システムは利用者を認証する。', '',
    ].join('\n'),
    meta: { tbd: [], trace: [{ item_id: 'SP-AUTH-001', kind: 'input', quote: '機能 A' }] },
  },
}
const docFile = (s, stage) => path.join(s.repo, 'docs', `${DOC_KEYS[stage]}.md`)
function docBoard(t) {
  const s = runBoard(t, { expand: false, layers: false })
  assert.equal(run(['expand-todo', '--state', s.state, '--skip', 'test:既存を使う', '--skip', 'impl:既存を使う']).code, 0)
  return s
}
function docWork(s, h, { findings }) {
  if (h.hand === 1) {
    runDocDesign(s, h.stage, { values: ['文書を 1 つにする'], fixed: h.stage === 'spec' ? { [DOC_KEYS.prd]: docFile(s, 'prd') } : {} })
    return []
  }
  if (h.hand === 3) {
    const files = runDraft(s, h.stage, DOCS[h.stage])
    return ['--target-files', JSON.stringify(files), '--layer-files', JSON.stringify({ [h.stage]: files })]
  }
  return handWork(s, h, { findings })
}
const HIGH = (h) => (h.stage === 'prd' && h.hand === 4 && h.method === 'llm' && h.round === 1
  ? [{ id: 'F1', severity: 'high', layer: 'prd', claim: 'PR-AUTH-001 の条件が足りない', path: 'docs/requirements', quote: 'システムは利用者を認証しなければならない。' }] : [])

test('新規依頼の文書の段の反例: prd の手 4 の重い指摘で両方の口が prd の周 2 へ差し戻し、保存の手順の違いを除いて同じ跡で complete になる', async (t) => {
  const putBeforeSpec = (s, h) => { if (h.stage === 'spec' && h.hand === 1 && !s.saved) { s.saved = true; putDraft(s) } }
  const { B, ta } = await compare(t, { board: docBoard, work: docWork, opts: { findingsOf: HIGH }, standaloneOpts: { beforeHand: putBeforeSpec } })
  assert.equal(ta.stop, 'complete')
  assert.deepEqual(ta.visits, ['prd:e1:r1', 'prd:e1:r2', 'spec:e1:r1'])
  assert.deepEqual(ta.rounds, { prd: 2, spec: 1 })
  const heavy = ta.verdicts.filter((v) => v.findings.some((f) => f.severity === 'high'))
  assert.deepEqual(heavy.map((v) => v.at), ['prd:e1:r1:h4:llm'])
  // 通常の口は spec の手 1 の前に draft put を流し（create.md「通し」の 6）、外部の口は begin が保存の待ちを断るので finalize を流す。
  assert.deepEqual(B.log.refused, [{ reason: 'needs_finalize', stage: 'spec' }])
  assert.equal(B.log.calls.finalize, 1)
})

// ---------------- fix: analyze の段 ----------------

const VCMD = 'node -e "import(\'./app.mjs\').then(m=>console.log(m.twice(2)))"'
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
// 既存の対象（twice が誤った値を返す）を持つ fix の黒板。再現の基準があるので test・impl は外さない（analyze の後の prd の手 1 で止める）。
function fixBoard(t) {
  const s = fixtureRepo(t, { 'app.mjs': 'export const twice = (x) => x * 2 + 1\n', 'docs/prd.md': '# PRD\n\n## PRD-1 twice\n\ntwice は x の 2 倍に 1 を足す。\n', 'docs/spec.md': '# Spec\n\n## SPEC-1 twice\n\ntwice(2) は 5 を返す。\n' })
  const cite = [{ source: 'request', quote: 'twice を直す' }]
  s.request = put(s.dir, 'docs/request.md', 'twice を直す。twice(2) は 4 を返す。\n')
  s.goal = put(s.dir, 'docs/goal.md', 'AC1: twice(2) が 4 を返す。\n')
  ok({ code: run(['init', '--state', s.state, '--playbook', 'fix', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ prd: [path.join(s.repo, 'docs/prd.md')], spec: [path.join(s.repo, 'docs/spec.md')] })]).code })
  put(s.state, 'out/goal/goal.json', {
    schema: 1, text: 'twice を直す', version: 'gv1', goal: [{ id: 'G1', text: 'twice(2) が 4 を返す', cites: cite }],
    criteria: [{ id: 'AC1', text: 'twice(2) が 4 を返す', cites: cite, kind: 'repro', symptom: { text: 'twice(2) が 5 を返す', cites: cite } }],
    constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  })
  put(s.state, 'out/goal/status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  ok({ code: run(['expand-todo', '--state', s.state]).code })
  return s
}
// 分析の担当と verify の記録（役の代わり）。手 1 が分析の設計を、手 3 が症状を動かした記録と分析を書く（検査の手を開始した後には書かない）。
// 周 1 の分析は動かした記録（runs）を持たず、手 4 の機械検査が層 analysis で差し戻す。周 2 で動かした記録を足す。
function fixWork(s, h, { findings }) {
  if (h.stage === 'analyze' && h.hand === 1) {
    put(s.state, 'out/analyze/design.json', { schema: 1, targets: ['app.mjs'], viewpoints: ['twice の戻り値', '呼び出し側'], refs: ['app.mjs', 'docs/spec.md'] })
  }
  if (h.stage === 'analyze' && h.hand === 3) {
    const rel = 'verify/evidence/twice.json'
    put(s.state, rel, { stdout: '5' })
    put(s.state, 'out/verify/status.json', {
      schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
      mode: 'symptom', impl_key: null, checks: { passed: true, key: null, results: [] }, e2e: null, repro: [], numeric: [], before: null, mutants: null, after: null,
      symptom: [{ criterion: 'AC1', goal_version: 'gv1', verdict: 'reproduced', evidence_level: 3, command: VCMD, summary: 'twice(2) を動かした', evidence: [{ path: 'evidence/twice.json', description: '標準出力' }] }],
    })
    put(s.state, 'out/analyze/analysis.json', {
      schema: 1, behavior: ['twice(2) は 5 を返す'], structure: ['app.mjs が twice を export する'], symptoms: [{ criterion: 'AC1', verdict: 'reproduced' }],
      runs: h.round === 1 ? [] : [{ command: VCMD, evidence: [{ base: 'run', path: rel, sha256: sha256(path.join(s.state, rel)) }] }],
    })
  }
  // 分析の手 1・手 3 は契約の外の対象を持たない。検査の手の記録は create と同じ置き方（helpers/loom-run.mjs の handWork）。
  return h.hand === 1 || h.hand === 3 ? [] : handWork(s, h, { findings })
}

test('修正（fix の analyze）: 動かした記録の無い分析を両方の口の機械検査が層 analysis で拒み、analyze の周 2 へ差し戻し、合格した後の prd の手 1 まで同じ跡になる', async (t) => {
  const until = (h) => h.stage === 'prd'
  const { ta } = await compare(t, { board: fixBoard, work: fixWork, opts: { until } })
  assert.equal(ta.stop, null)
  assert.deepEqual(ta.visits, ['analyze:e1:r1', 'analyze:e1:r2'])
  assert.deepEqual(ta.rounds, { analyze: 2 })
  const heavy = ta.verdicts.filter((v) => v.findings.length)
  assert.deepEqual(heavy.map((v) => v.at), ['analyze:e1:r1:h4:analysis_evidence'])
  assert.ok(heavy[0].findings.every((f) => f.layer === 'analysis'), JSON.stringify(heavy))
  assert.ok(ta.todo.items.includes('analyze=passed'), JSON.stringify(ta.todo))
})

// ---------------- review: check の段 ----------------

const REVIEW_DOCS = { 'docs/requirements/refund.md': '# PRD\n\nPRD-1: 返金は 1 件の注文につき 1 回だけ行う。\n', 'docs/specifications/refund.md': '# 仕様\n\nSPEC-1: 返金は 1 件の注文につき 2 回まで行う。\n' }
function reviewBoard(t) {
  const s = fixtureRepo(t, REVIEW_DOCS)
  s.request = put(s.dir, 'docs/request.md', '注文の返金が仕様どおりかを確かめる。\n')
  s.goal = put(s.dir, 'docs/goal.md', 'G1: 注文の返金が仕様どおりに動く。\n')
  const loom = (...argv) => { const r = run([argv[0], '--state', s.state, ...argv.slice(1)]); assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
  loom('init', '--playbook', 'review', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--target', path.join(s.repo, 'docs/specifications/refund.md'), '--layer-files', JSON.stringify({ prd: [path.join(s.repo, 'docs/requirements/refund.md')] }), '--no-exec')
  assert.equal(loom('next').skill, 'goal')
  put(s.state, 'out/goal/goal.json', {
    schema: 1, text: '注文の返金が仕様どおりかを確かめる', version: 'gv1', criteria: [], constraints: [], decisions: [], unmet: [],
    goal: [{ id: 'G1', text: '注文の返金が仕様どおりに動く', cites: [{ source: 'request', quote: '注文の返金が仕様どおりか' }] }], sources: { request: s.request, decisions: null, spec: null },
  })
  put(s.state, 'out/goal/status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  assert.equal(loom('next').action, 'expand_todo')
  loom('expand-todo')
  return s
}
const SPEC_DEFECT = { id: 'F1', severity: 'high', layer: 'spec', claim: '仕様が PRD より多い返金を許す', path: 'docs/specifications/refund.md', quote: 'SPEC-1: 返金は 1 件の注文につき 2 回まで行う。' }
const reviewWork = (s, h, { findings }) => handWork(s, h, { findings })

test('レビュー（review の check）: 両方の口で同じ層つきの指摘を報告し、直さずに 1 周で complete になる', async (t) => {
  const findingsOf = (h) => (h.method === 'llm' ? [SPEC_DEFECT] : [])
  const { ta } = await compare(t, { board: reviewBoard, work: reviewWork, opts: { findingsOf } })
  assert.equal(ta.stop, 'complete')
  assert.deepEqual(ta.visits, ['check:e1:r1'])
  assert.deepEqual(ta.rounds, { check: 1 })
  assert.deepEqual(ta.report.findings.map((f) => [f.layer, f.severity, f.claim]), [['spec', 'high', SPEC_DEFECT.claim]])
})

// ---------------- 比べる道具の陰性対照 ----------------

test('比べる道具は、実際に分かれた 2 つの run の跡を食い違いとして返し、記録と合わない class も返す', async (t) => {
  const until = (h) => h.stage === 'impl'
  const a = createBoard(t)
  const b = createBoard(t)
  const A = await standalone(a, createWork(), { until })
  const B = await external(b, createWork({ plan: PLANS.vacuous }), { until })
  const tb = trace(b, B.end)
  assert.deepEqual(differences(trace(a, A.end), tb).map((d) => d.key), ['hands', 'settled', 'evidence', 'visits', 'rounds', 'verdicts'])
  assert.deepEqual(classMismatches(tb.verdicts, B.log.classes), [])
  // 重い指摘の手が ok を返す、指摘の無い手が counterexample を返す、重い指摘の手が log に無い、のどれも見落とさない。
  const i = B.log.classes.findIndex((c) => c.class === 'counterexample')
  const flip = (k, value) => B.log.classes.map((c, j) => (j === k ? { ...c, class: value } : c))
  assert.equal(classMismatches(tb.verdicts, flip(i, 'ok')).length, 1)
  assert.equal(classMismatches(tb.verdicts, flip(0, 'counterexample')).length, 1)
  assert.equal(classMismatches(tb.verdicts, B.log.classes.filter((c, j) => j !== i)).length, 1)
})

test('比べる道具は、判定の重さ・差し戻しの周・手の列のどれか 1 つの違いを食い違いとして返す（一致を見落とさない）', () => {
  const base = {
    hands: ['test:1:e1:hand1:design#1'], settled: ['test:1:e1:hand1:design#1=settled'], evidence: [], visits: ['test:e1:r1'], rounds: { test: 1 },
    verdicts: [{ at: 'test:e1:r1:h2:test_design', findings: [{ layer: 'test', severity: 'block', claim: 'x' }] }],
    todo: { items: ['test=passed'], reorders: [] }, stop: 'complete', reasons: null, report: null,
  }
  const copy = () => JSON.parse(JSON.stringify(base))
  assert.deepEqual(differences(base, copy()), [])
  const lighter = copy()
  lighter.verdicts[0].findings[0].severity = 'low'
  assert.deepEqual(differences(base, lighter).map((d) => d.key), ['verdicts'])
  const extraRound = copy()
  extraRound.visits.push('test:e1:r2')
  extraRound.rounds.test = 2
  assert.deepEqual(differences(base, extraRound).map((d) => d.key), ['visits', 'rounds'])
  const extraHand = copy()
  extraHand.hands.push('test:1:e1:hand1:design#2')
  assert.deepEqual(differences(base, extraHand).map((d) => d.key), ['hands'])
})
