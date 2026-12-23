// Issue #438（loom C11）: router の playbook の経路で、質問待ちを自律判断に置き換える。
// docs/design/loom-playbook.md「利用者へ返すとき」「未解決事項と完了」の T2・T7・T8・T9 を、loom-cli の main を通して確かめる。
// 1. 技術的な問い（調査で決まる）と方針の指定が無い問い（自律判断）が、回答なしで同じ run を進める。
// 2. 本人が判断を訂正すると、その判断に依る事項だけが未解決に戻る。
// 3. 明示の承認が要る外部操作は実行せずに保留し、独立な作業を続け、進められる事項が無くなってから needs_input で返す。
//    承認は approve の構造化した操作だけが返し、文の回答（否認を含む）では解かない。承認も解除も訂正も、解決を記録するまで完了にしない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, LOOM_CHECKS, findingsFile, readContract, readLog, readSelfRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { openLedger } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { LOOM_STATUS_SCHEMA, REPORT_SCHEMA, check } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { verifiedGoal } from './helpers/goal-inputs.mjs'

const run = (argv) => loomMain(argv)
const LOOM_CLI_URL = new URL('../plugins/loom/skills/loom/scripts/loom-cli.mjs', import.meta.url).href

function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-438-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo,
    request: path.join(docs, 'request.md'), goal: path.join(docs, 'goal.md'), spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'), implFile: path.join(repo, 'app.mjs'), designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(s.implFile, 'export const add = (a, b) => a + b\n')
  writeFileSync(s.designFile, '# Design\nU1 implements SPEC-1\n')
  const init = run([
    'init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec,
    '--layer-files', JSON.stringify({ spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const goal = {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  }
  const goalStatus = {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: 1, unseen: [], ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  }
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify(goal, null, 1))
  writeFileSync(path.join(state, 'out', 'goal', 'status.json'), JSON.stringify(goalStatus, null, 1))
  const exp = run(['expand-todo', '--state', state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う'])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return s
}

const ledgerOf = (s) => JSON.parse(readFileSync(path.join(s.state, 'loom', 'ledger.json'), 'utf8'))
const trackedOf = (s) => readSelfRun(s.state, 'loom').run.tracked
const judgment = (s, j) => run(['record-hand', '--state', s.state, '--judgment', JSON.stringify(j)])
const resolve = (s, r) => run(['record-hand', '--state', s.state, '--resolve', JSON.stringify(r)])

// 1 つの手を確定させる（指摘 0 件）。tests/loom-p2-driver.test.mjs の completeHand と同じ書き方。
function completeHand(s, h) {
  const viaLoom = LOOM_CHECKS.includes(h.check) || (h.stage === 'impl' && h.check === 'impl_tests')
  const review = h.hand === 2 || h.hand === 4
  if (review && !viaLoom) {
    const d = path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage)
    mkdirSync(d, { recursive: true })
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [] }
    writeFileSync(path.join(d, findingsFile(doc)), JSON.stringify(doc, null, 1))
  }
  const ff = review && viaLoom && !['case_coverage', 'design_trace'].includes(h.check) ? ['--findings-file', (() => {
    const p = path.join(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`)
    writeFileSync(p, '[]')
    return p
  })()] : []
  const tf = h.hand === 1 ? [s.designFile] : h.hand === 3 ? [h.stage === 'test' ? s.testFile : s.implFile] : null
  const rec = run([
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
    '--hand', String(h.hand), '--subkind', h.subkind, ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
    ...ff, ...(tf ? ['--target-files', JSON.stringify(tf)] : []),
  ])
  assert.equal(rec.code, 0, JSON.stringify(rec))
}

// 停止が来るまで手を進める。
function driveToStop(s) {
  for (let i = 0; i < 40; i++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) return n.output
    assert.equal(n.output.action, 'hand', JSON.stringify(n.output))
    completeHand(s, n.output)
  }
  assert.fail('40 手で停止しなかった')
}

test('#438-1: 技術的な問いは調査の証拠で、方針の指定が無い問いは自律判断で、回答を待たずに同じ run が complete まで進み、判断を報告の先頭に出す', (t) => {
  const s = setup(t)
  const first = run(['next', '--state', s.state]).output
  assert.equal(first.action, 'hand')

  const tech = judgment(s, {
    id: 'q:tech', question: 'add は浮動小数を受けるか', step: 'investigation', chosen: '受ける（JS の + のまま）',
    grounds: ['実装を node で確かめた'], evidence: [{ kind: 'observation', at: 'node -e "add(0.1, 0.2)"', text: '0.30000000000000004 を返す' }],
    versions: { basis: 'spec@1', check: 'node' },
  })
  assert.equal(tech.code, 0, JSON.stringify(tech))
  assert.equal(tech.output.source, 'fact')
  assert.equal(tech.output.conditional, false)

  const policy = judgment(s, {
    id: 'q:policy', question: 'エラー時の戻り値は例外か null か', step: 'judgment', chosen: '例外を投げる',
    rejected: ['null を返す'], grounds: ['goal・既存の決定・仕様に指定が無い', '既存の関数が例外で失敗を返す'],
    assumptions: ['呼び手が try で受ける'], impact: '呼び手の分岐とテストを書き直す',
  })
  assert.equal(policy.code, 0, JSON.stringify(policy))
  assert.equal(policy.output.source, 'judgment')
  assert.equal(policy.output.conditional, true)

  // 根拠の段に見合わない判断は記録しない: 自律判断に退けた案が無い、調査に証拠が無い。
  assert.equal(judgment(s, { id: 'q:bad1', question: 'x', step: 'judgment', chosen: 'a', grounds: ['g'], assumptions: ['p'], impact: 'i' }).code, 2)
  assert.equal(judgment(s, { id: 'q:bad2', question: 'x', step: 'investigation', chosen: 'a', grounds: ['g'] }).code, 2)

  completeHand(s, first)
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, first.run_id, '同じ run で完了する')
  assert.match(end.report.disclosures[0], /^根拠で決めた（investigation） q:tech: add は浮動小数を受けるか → 受ける/)
  assert.match(end.report.disclosures[1], /^自律判断（条件付き） q:policy: .*退けた案: null を返す.*仮定: 呼び手が try で受ける.*外れたときの影響: 呼び手の分岐とテストを書き直す/)
  assert.deepEqual(check(REPORT_SCHEMA, end.report), [])
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, readContract(s.state, KIND.LOOM_STATUS)), [])

  const L = ledgerOf(s)
  assert.deepEqual(L.answers, [], '判断を利用者の回答として書かない')
  assert.deepEqual(L.human, [], '問いを開いた項目にしない')
  const premises = Object.fromEntries(trackedOf(s).premises.map((p) => [p.id, p.source]))
  assert.deepEqual(premises, { 'q:tech': 'fact', 'q:policy': 'judgment' })
  // 判断は answer で答える項目にならない。
  assert.equal(run(['answer', '--state', s.state, '--id', 'q:policy', '--text', 'null にする']).code, 2)
})

test('#438-2: 本人が判断を訂正すると、その判断に依る事項だけが未解決に戻り、別の判断に依る事項は解決のまま証拠も変わらない', (t) => {
  const s = setup(t)
  assert.equal(run(['next', '--state', s.state]).output.action, 'hand')
  const H = openLedger(LOOM_CLI_URL, s.state)
  const rec = (row) => { const r = H.record({ stage: 'loom', round: null, ...row }); assert.equal(r.ok, true, JSON.stringify(r)); return r }
  rec({ kind: 'item', subject: 'I:error', item: { requirement: 'G1', quote: '機能 A が動く', case: 'エラー時' } })
  rec({ kind: 'item', subject: 'I:log', item: { requirement: 'G1', quote: '機能 A が動く', case: 'ログの出力' } })

  for (const [id, affects, chosen] of [['J:error', 'I:error', '例外を投げる'], ['J:log', 'I:log', '標準エラーに出す']]) {
    const r = judgment(s, {
      id, question: `${affects} の方針`, step: 'judgment', chosen, rejected: ['別の案'], grounds: ['指定が無い'],
      assumptions: ['既定で足りる'], impact: `${affects} をやり直す`, affects: [affects],
    })
    assert.equal(r.code, 0, JSON.stringify(r))
  }
  const versions = { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }
  for (const id of ['I:error', 'I:log']) {
    rec({ kind: 'resolve', subject: id, versions, refs: [`test:${id}`], item: { evidence: [{ kind: 'observation', at: id, text: '通った' }] } })
  }
  const before = Object.fromEntries(trackedOf(s).items.map((n) => [n.id, n]))
  assert.equal(before['I:error'].state, 'resolved')
  assert.deepEqual(before['I:error'].needs, ['J:error'])
  assert.equal(before['I:log'].state, 'resolved')

  const c = run(['correct', '--state', s.state, '--id', 'J:error', '--text', 'null を返す'])
  assert.equal(c.code, 0, JSON.stringify(c))
  assert.deepEqual(c.output.reopened, ['I:error'])

  const after = Object.fromEntries(trackedOf(s).items.map((n) => [n.id, n]))
  assert.equal(after['I:error'].state, 'open')
  assert.deepEqual(after['I:error'].reopened.reason, 'dependency')
  assert.equal(after['I:log'].state, 'resolved', '依らない事項は開き直さない')
  assert.deepEqual(after['I:log'].evidence, before['I:log'].evidence)
  assert.deepEqual(after['I:log'].versions, before['I:log'].versions)
  const premises = Object.fromEntries(trackedOf(s).premises.map((p) => [p.id, p]))
  assert.equal(premises['J:error'].source, 'decision', '訂正は本人の決定として残る')
  assert.equal(premises['J:log'].source, 'judgment')
  assert.equal(premises['J:log'].stale, false)
  assert.equal(after['I:error'].requirement.id, 'G1')
  assert.deepEqual(trackedOf(s).remaining, ['I:error'])

  // 訂正は本人の回答として残り、判断の報告は訂正済みになる。
  const L = ledgerOf(s)
  assert.deepEqual(L.answers.map((a) => a.id), ['J:error'])
  assert.equal(L.judgments.find((j) => j.id === 'J:error').corrected, 'null を返す')

  // 同じ run の続きの手が返る。段を全て終えても、開き直した事項を解決し直すまでは完了にしない。
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.output.action, 'hand')
  completeHand(s, n.output)
  const stop = driveToStop(s)
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.equal(stop.cause, 'insufficient_evidence')
  assert.equal(stop.run_id, n.output.run_id)
  assert.deepEqual(stop.reasons.length, 1)
  assert.match(stop.reasons[0], /^I:error が未解決（dependency で開き直した）/)

  // 証拠と照らした記録の無い解決は拒み、状態を変えない。
  assert.equal(resolve(s, { id: 'I:error', versions, refs: ['test:I:error:2'] }).code, 2)
  assert.equal(resolve(s, { id: 'I:error', versions, evidence: [{ kind: 'observation', at: 'I:error', text: 'null を返した' }] }).code, 2)
  assert.equal(trackedOf(s).items.find((x) => x.id === 'I:error').state, 'open')
  const re = resolve(s, { id: 'I:error', versions, refs: ['test:I:error:2'], evidence: [{ kind: 'observation', at: 'I:error', text: 'null を返した' }] })
  assert.equal(re.code, 0, JSON.stringify(re))
  const end = run(['next', '--state', s.state]).output
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, n.output.run_id, '同じ run で完了する')
})

const tokenOf = (q) => q.text.match(/approve --id \S+ --hold (\d+)/)[1]
const stateOf = (s, id) => trackedOf(s).items.find((n) => n.id === id).state
const OBS = (at) => [{ kind: 'observation', at, text: '確かめた' }]
const V = { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }

test('#438-3: 承認が要る外部操作は実行せずに保留し、独立な段を最後まで進めてから needs_input で返す。文の回答では解かず、本人の approve で未解決に戻り、操作の証拠で解決してから complete する', (t) => {
  const s = setup(t)
  const first = run(['next', '--state', s.state]).output
  assert.equal(first.action, 'hand')

  const hold = run(['record-hand', '--state', s.state, '--hold', JSON.stringify({
    id: 'I:merge', requirement: 'G1', quote: '機能 A が動く', case: 'main への反映',
    waits: 'approval', action: 'PR を main に merge する', resume: '利用者が merge を承認する',
  })])
  assert.equal(hold.code, 0, JSON.stringify(hold))
  assert.equal(hold.output.stop, undefined, '保留で run を止めない')
  assert.equal(stateOf(s, 'I:merge'), 'held')

  // 保留の後も独立な手（test・impl の段）が続く。
  completeHand(s, first)
  const stop = driveToStop(s)
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.equal(stop.run_id, first.run_id)
  assert.deepEqual(stop.questions.map((q) => q.id), ['I:merge'])
  assert.match(stop.questions[0].text, /PR を main に merge する/)
  assert.deepEqual(check(REPORT_SCHEMA, stop.report), [])
  const todo = JSON.parse(readFileSync(path.join(s.state, 'out', 'loom', 'todo-1.json'), 'utf8'))
  assert.deepEqual(todo.items.map((i) => i.state), ['skipped', 'skipped', 'passed', 'passed'], '独立な段は全て終えてから返す')
  const token = tokenOf(stop.questions[0])

  // 否認も承認の文も、answer では保留を解かない。答えの欄にも書かない。
  for (const text of ['承認しない', 'merge してよい']) {
    const a = run(['answer', '--state', s.state, '--id', 'I:merge', '--text', text])
    assert.equal(a.code, 2, JSON.stringify(a))
    assert.match(a.output.error, /approve --id I:merge --hold /)
    assert.equal(stateOf(s, 'I:merge'), 'held')
  }
  assert.deepEqual(ledgerOf(s).answers, [])
  // 見せた保留と違う seq の承認、証拠の記録での解除は拒む。
  assert.equal(run(['approve', '--state', s.state, '--id', 'I:merge', '--hold', String(Number(token) + 1)]).code, 2)
  assert.equal(run(['record-hand', '--state', s.state, '--release', JSON.stringify({ id: 'I:merge', arrived: '承認', refs: ['x'] })]).code, 2)
  assert.equal(stateOf(s, 'I:merge'), 'held')
  assert.equal(run(['next', '--state', s.state]).output.stop, 'needs_input', '承認されるまで返し続ける')

  const ok = run(['approve', '--state', s.state, '--id', 'I:merge', '--hold', token])
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(ok.output.executed, false, '承認は外部操作を実行しない')
  assert.equal(stateOf(s, 'I:merge'), 'open')
  const rel = readSelfRun(s.state, 'loom').run.rows.filter((r) => r.kind === 'release')
  assert.deepEqual(rel.map((r) => r.refs), [[`approval:I:merge:${token}`]])

  // 承認しただけでは完了しない。操作をした後の観測を記録して解決してから完了する。
  const after = run(['next', '--state', s.state]).output
  assert.equal(after.stop, 'blocked', JSON.stringify(after))
  assert.match(after.reasons[0], /^I:merge が未解決/)
  const r = resolve(s, { id: 'I:merge', versions: V, refs: ['gh:pr-merged'], evidence: OBS('gh pr view') })
  assert.equal(r.code, 0, JSON.stringify(r))
  const end = run(['next', '--state', s.state]).output
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, first.run_id)
})

test('#438-3c: 分解した親は子待ちで、子の承認待ちだけが残れば needs_input で子の承認を返す。子が全て解決しても親は証拠で解決するまで完了にしない', (t) => {
  const s = setup(t)
  const first = run(['next', '--state', s.state]).output
  assert.equal(first.action, 'hand')
  const H = openLedger(LOOM_CLI_URL, s.state)
  const rec = (row) => { const r = H.record({ stage: 'loom', round: null, ...row }); assert.equal(r.ok, true, JSON.stringify(r)); return r }
  rec({ kind: 'item', subject: 'I:ship', item: { requirement: 'G1', quote: '機能 A が動く', case: '出荷' } })
  rec({ kind: 'split', subject: 'I:ship', item: { children: [
    { id: 'C:merge', quote: '機能 A が動く', case: 'main への反映' },
    { id: 'C:docs', quote: '機能 A が動く', case: '利用者向けの文書' },
  ] } })
  const hold = run(['record-hand', '--state', s.state, '--hold', JSON.stringify({
    id: 'C:merge', waits: 'approval', action: 'PR を main に merge する', resume: '利用者が merge を承認する',
  })])
  assert.equal(hold.code, 0, JSON.stringify(hold))
  rec({ kind: 'resolve', subject: 'C:docs', versions: V, refs: ['docs:1'], item: { evidence: OBS('docs') } })

  completeHand(s, first)
  const stop = driveToStop(s)
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['C:merge'], '子の承認を返す')
  assert.ok(stop.reasons.some((r) => /^I:ship は分解済みで、子 C:merge の解決を待つ/.test(r)), JSON.stringify(stop.reasons))
  assert.deepEqual(check(REPORT_SCHEMA, stop.report), [])

  const ok = run(['approve', '--state', s.state, '--id', 'C:merge', '--hold', tokenOf(stop.questions[0])])
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(resolve(s, { id: 'C:merge', versions: V, refs: ['gh:pr-merged'], evidence: OBS('gh pr view') }).code, 0)
  // 子が全て解決しても親は分解済みのまま残り、親の証拠を記録するまで完了にしない。
  const after = run(['next', '--state', s.state]).output
  assert.equal(after.stop, 'blocked', JSON.stringify(after))
  assert.deepEqual(after.reasons.length, 1)
  assert.match(after.reasons[0], /^I:ship は分解済みで子が全て解決した/)
  assert.equal(stateOf(s, 'I:ship'), 'split')
  assert.equal(resolve(s, { id: 'I:ship', versions: V, refs: ['ship:1'], evidence: OBS('ship') }).code, 0)
  const end = run(['next', '--state', s.state]).output
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, first.run_id)
})

test('#438-3b: 証拠待ちの保留だけが残れば blocked で返し、needs_input にしない。証拠が揃えば release で未解決に戻り、解決して同じ run で complete する', (t) => {
  const s = setup(t)
  const first = run(['next', '--state', s.state]).output
  const hold = run(['record-hand', '--state', s.state, '--hold', JSON.stringify({
    id: 'I:perf', requirement: 'G1', quote: '機能 A が動く', case: '性能',
    waits: 'evidence', action: '本番相当の負荷で測る', resume: '測定の環境が揃う',
  })])
  assert.equal(hold.code, 0, JSON.stringify(hold))
  completeHand(s, first)
  const stop = driveToStop(s)
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.match(stop.reasons[0], /I:perf が証拠待ちで保留/)
  // 証拠待ちの保留は answer でも approve でも解かず、揃った証拠の記録の無い release も拒む。
  assert.equal(run(['answer', '--state', s.state, '--id', 'I:perf', '--text', 'よい']).code, 2)
  assert.equal(run(['approve', '--state', s.state, '--id', 'I:perf', '--hold', '1']).code, 2)
  assert.equal(run(['record-hand', '--state', s.state, '--release', JSON.stringify({ id: 'I:perf', arrived: '測定の環境' })]).code, 2)
  assert.equal(stateOf(s, 'I:perf'), 'held')

  const rel = run(['record-hand', '--state', s.state, '--release', JSON.stringify({ id: 'I:perf', arrived: '測定の環境が揃った', refs: ['env:bench-1'] })])
  assert.equal(rel.code, 0, JSON.stringify(rel))
  assert.equal(stateOf(s, 'I:perf'), 'open')
  const again = run(['next', '--state', s.state]).output
  assert.equal(again.stop, 'blocked', '解除しただけでは完了しない')
  assert.equal(again.run_id, first.run_id)
  assert.equal(resolve(s, { id: 'I:perf', versions: V, refs: ['bench:1'], evidence: OBS('bench') }).code, 0)
  const end = run(['next', '--state', s.state]).output
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.run_id, first.run_id)
})

// ---- PR 453 のレビュー: 承認待ちの問いはどの出口でも承認待ちとして出る（I1）、拒まれた --hold は記録に何も足さない（I2） ----
const holdRaw = (s, h) => run(['record-hand', '--state', s.state, '--hold', JSON.stringify({ requirement: 'G1', quote: '機能 A が動く', ...h })])
const APPROVALS = { 'I:merge': 'PR を main に merge する', 'route:x': '版を公開する' } // route: は loom 自身の問いの接頭辞と同じ形の、任意の事項の id
function stopOnApprovals(t) {
  const s = setup(t)
  const first = run(['next', '--state', s.state]).output
  for (const [id, action] of Object.entries(APPROVALS)) {
    const h = holdRaw(s, { id, case: action, waits: 'approval', action, resume: '利用者が承認する' })
    assert.equal(h.code, 0, JSON.stringify(h))
  }
  completeHand(s, first)
  const stop = driveToStop(s)
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), Object.keys(APPROVALS))
  return { s, stop }
}

test('#453-I1a: 報告の承認待ちの項は、事項の id の形によらず kind approval で、answer_with の id と seq のまま approve が通る', (t) => {
  const { s, stop } = stopOnApprovals(t)
  const actions = stop.report.actions
  assert.deepEqual(actions.map((a) => [a.id, a.kind]), Object.keys(APPROVALS).map((id) => [id, 'approval']))
  assert.deepEqual(check(REPORT_SCHEMA, stop.report), [])
  for (const a of actions) {
    const m = /CLI approve --state <stateDir> --id (\S+) --hold (\d+)/.exec(a.answer_with)
    assert.ok(m, a.answer_with)
    assert.doesNotMatch(a.answer_with, /CLI (answer|dismiss)/)
    assert.match(a.impact, /実行(されない|されず|しない|せず)/)
    assert.match(a.impact, /未解決/)
    assert.match(Object.values(a).join('\n'), /保留のまま/, '承認しない場合を伝える')
    const ok = run(['approve', '--state', s.state, '--id', m[1], '--hold', m[2]])
    assert.equal(ok.code, 0, JSON.stringify(ok))
    assert.equal(stateOf(s, a.id), 'open')
  }
})

test('#453-I1b: status.json と CLI status の questions に承認待ちの問いが出て、承認の後に消える', (t) => {
  const { s, stop } = stopOnApprovals(t)
  const exits = () => ({
    file: readContract(s.state, KIND.LOOM_STATUS).questions,
    cli: run(['status', '--state', s.state]).output.questions,
  })
  const ids = (e) => Object.fromEntries(Object.entries(e).map(([k, qs]) => [k, qs.map((q) => q.id)]))
  const shown = exits()
  assert.deepEqual(ids(shown), { file: Object.keys(APPROVALS), cli: Object.keys(APPROVALS) })
  for (const q of [...shown.file, ...shown.cli]) {
    assert.ok(q.text.includes(APPROVALS[q.id]) && q.text.includes('承認'), q.text)
    const a = stop.report.actions.find((x) => x.id === q.id)
    for (const k of ['recommendation', 'has_recommendation', 'evidence', 'risk']) assert.equal(q[k], a[k], `${q.id}.${k}`)
  }
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, readContract(s.state, KIND.LOOM_STATUS)), [])

  for (const q of stop.questions) assert.equal(run(['approve', '--state', s.state, '--id', q.id, '--hold', tokenOf(q)]).code, 0)
  assert.deepEqual(ids(exits()), { file: [], cli: [] })
})

for (const [name, bad] of [
  ['waits が語彙に無い', { waits: 'later' }],
  ['waits が無い', { waits: undefined }],
  ['resume が空白だけ', { resume: ' ' }],
]) {
  test(`#453-I2: 拒まれた --hold は記録の行も事項も足さない（${name}）`, (t) => {
    const s = setup(t)
    assert.equal(run(['next', '--state', s.state]).output.action, 'hand')
    const rows = () => readSelfRun(s.state, 'loom').run.rows.length
    const before = rows()
    const r = holdRaw(s, { id: 'I:bad', case: '反映', waits: 'approval', action: 'merge する', resume: '承認される', ...bad })
    // 事項の行が 1 つも無い記録では tracked は null。
    assert.deepEqual({ code: r.code, added: rows() - before, items: (trackedOf(s)?.items ?? []).map((n) => n.id) }, { code: 2, added: 0, items: [] }, JSON.stringify(r))
  })
}

// ---- 既に在る事項への --hold に渡した要求の欄は、記録と違えば拒む（J1） ----
const REG = { requirement: 'G1', quote: '機能 A が動く', case: '反映' }
// 事項の行だけが在る状態（--hold が事項の行の後で中断したときと同じ）から --hold を流し、結果・増えた行・事項の状態を返す。
function holdExisting(t, { registered = REG, id = 'I:merge', fields }) {
  const s = setup(t)
  assert.equal(run(['next', '--state', s.state]).output.action, 'hand')
  const H = openLedger(LOOM_CLI_URL, s.state)
  const rec = (row) => { const r = H.record({ stage: 'loom', round: null, ...row }); assert.equal(r.ok, true, JSON.stringify(r)) }
  rec({ kind: 'item', subject: 'I:merge', item: registered })
  if (id !== 'I:merge') rec({ kind: 'split', subject: 'I:merge', item: { children: [{ id, quote: REG.quote, case: '子の場合' }] } })
  const rows = () => readSelfRun(s.state, 'loom').run.rows.length
  const before = rows()
  const r = run(['record-hand', '--state', s.state, '--hold', JSON.stringify({ id, ...fields, waits: 'approval', action: 'merge する', resume: '承認される' })])
  return { r, seen: { code: r.code, added: rows() - before, state: stateOf(s, id) } }
}

const NO_CASE = { requirement: REG.requirement, quote: REG.quote }
for (const [name, field, opts] of [
  ['requirement が違う', 'requirement', { fields: { ...REG, requirement: 'G2' } }],
  ['quote が違う', 'quote', { fields: { ...REG, quote: '機能 B が動く' } }],
  ['case が違う', 'case', { fields: { ...REG, case: '公開' } }],
  ['case の無い記録に case を渡す', 'case', { registered: NO_CASE, fields: REG }],
  ['分解で足した子に requirement を渡す', 'requirement', { id: 'C:merge', fields: { requirement: 'G1' } }],
  ['分解で足した子に quote を渡す', 'quote', { id: 'C:merge', fields: { quote: REG.quote } }],
  ['分解で足した子に case を渡す', 'case', { id: 'C:merge', fields: { case: '子の場合' } }],
]) {
  test(`#453-J1: 既に在る事項への --hold は、記録と合わない要求の欄を拒み、行も状態も変えない（${name}）`, (t) => {
    const { r, seen } = holdExisting(t, opts)
    assert.deepEqual(seen, { code: 2, added: 0, state: 'open' }, JSON.stringify(r))
    for (const w of [opts.id ?? 'I:merge', field]) assert.ok(r.output.error.includes(w), `${w}: ${r.output.error}`)
  })
}

for (const [name, fields] of [['記録と同じ値', REG], ['欄なし', {}]]) {
  test(`#453-J1: 既に在る事項への --hold は、${name}なら通る`, (t) => {
    const { r, seen } = holdExisting(t, { fields })
    assert.deepEqual(seen, { code: 0, added: 1, state: 'held' }, JSON.stringify(r))
  })
}

test('#453-J2: 訂正の返り値は ok・id・run_id・reopened だけで、回答は全文、決定の記録は 200 字までに縮めて 1 行残る', (t) => {
  const s = setup(t)
  const { run_id } = run(['next', '--state', s.state]).output
  const j = judgment(s, {
    id: 'J:error', question: 'エラー時の方針', step: 'judgment', chosen: '例外を投げる', rejected: ['null を返す'],
    grounds: ['指定が無い'], assumptions: ['既定で足りる'], impact: 'やり直す',
  })
  assert.equal(j.code, 0, JSON.stringify(j))
  const logged = readLog(s.state).length
  const text = 'あ'.repeat(300)
  const c = run(['correct', '--state', s.state, '--id', 'J:error', '--text', text])
  assert.deepEqual(c, { code: 0, output: { ok: true, id: 'J:error', run_id, reopened: [] } })
  const L = ledgerOf(s)
  assert.deepEqual(L.answers, [{ id: 'J:error', text, dismiss: false }])
  assert.deepEqual(L.judgments.map((x) => [x.corrected, x.conditional]), [[text, false]])
  const head = 'correct J:error: '
  assert.deepEqual(readLog(s.state).slice(logged).map((l) => [l.kind, l.decision]), [['answer', `${head}${'あ'.repeat(199 - head.length)}…`]])
})

for (const [name, first, retry] of [
  ['correct', () => ['--id', 'J:error', '--text', 'null を返す'], () => ['--id', 'J:error', '--text', '既定値を返す']],
  ['approve', (hold) => ['--id', 'I:merge', '--hold', hold], (hold) => ['--id', 'I:merge', '--hold', hold]],
]) {
  test(`#453-J2b: 契約が読めないときの ${name} は記録を何も残さずに失敗し、契約を戻せば通る`, (t) => {
    const s = setup(t)
    assert.equal(run(['next', '--state', s.state]).output.action, 'hand')
    const j = judgment(s, {
      id: 'J:error', question: 'エラー時の方針', step: 'judgment', chosen: '例外を投げる', rejected: ['null を返す'],
      grounds: ['指定が無い'], assumptions: ['既定で足りる'], impact: 'やり直す',
    })
    assert.equal(j.code, 0, JSON.stringify(j))
    const h = holdRaw(s, { id: 'I:merge', case: '反映', waits: 'approval', action: 'merge する', resume: '承認される' })
    assert.equal(h.code, 0, JSON.stringify(h))
    const hold = String(trackedOf(s).items.find((n) => n.id === 'I:merge').hold.seq)
    const recorded = () => {
      const { answers, judgments } = ledgerOf(s)
      return { rows: readSelfRun(s.state, 'loom').run.rows.length, item: stateOf(s, 'I:merge'), log: readLog(s.state).length, answers, judgments }
    }
    const before = recorded()
    const contract = path.join(s.state, 'out', 'goal', 'status.json')
    const saved = readFileSync(contract, 'utf8')

    writeFileSync(contract, '{')
    const bad = run([name, '--state', s.state, ...first(hold)])
    assert.equal(bad.code, 2, JSON.stringify(bad))
    assert.deepEqual(recorded(), before, JSON.stringify(bad))

    writeFileSync(contract, saved)
    const ok = run([name, '--state', s.state, ...retry(hold)])
    assert.equal(ok.code, 0, JSON.stringify(ok))
    assert.equal(ledgerOf(s).answers.length, before.answers.length + 1)
  })
}
