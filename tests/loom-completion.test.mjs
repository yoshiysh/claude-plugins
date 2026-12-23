// Issue #442（loom C15）: router の最終確認。全ての段が合格か外した後、要求から届く事項・依る前提・証拠の版を照らし直し、
// 正常なものだけを complete にする。docs/design/loom-playbook.md「未解決事項と完了」の R2・R5 と run の判定を、loom-cli の main を通して確かめる。
// 証明済みのモデル（plugins/loom/crates/formal-method-core/tests/fixtures/isabelle-convergence/Loom_Convergence.thy）との対応:
// - Done ⇒ u = 0 ∧ d = n: 正常（C1）だけが complete、未解決（M-unresolved）は complete にならない。
// - evsafe（Done ⇒ 解決の証拠の版が今の版）のうち goal の版: 古い goal の版の証拠（M-stale）・未確認の前提（M-unverified）は complete にならない。
//   照らす先・対象・検査条件（basis・target・check）の版は事項に今の版の正本が無いので比べない（呼び手の版の文字列のまま）。
// - 予算切れは成功でない: 予算を使い切れば limit（M-budget。今の driver が上限を完了より先に見る挙動で、最終確認の前に止まる）。
// - R2（証拠の無い解決）: 自律判断か未確認の前提だけを照らした解決（M-assumption）、流れていない・判定できなかった検査（M-notrun）を拒む。
// - R5: 子が残る親の解決（M-r5）と、子より前の親の解決（M-r5b）を拒む。
// - 条件付きの完了: 自律判断に依る事項は complete だが、見出しと開示の先頭で条件付きと言う（C2）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LOOM_CHECKS, findingsFile, openLedger, readFindings } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { REPORT_SCHEMA, check } from '../plugins/loom/skills/ledger/scripts/contracts.mjs'
import { main as loomMain, staleAuditFor } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { verifiedGoal } from './helpers/goal-inputs.mjs'

const run = (argv) => loomMain(argv)
const LOOM_CLI_URL = new URL('../plugins/loom/skills/loom/scripts/loom-cli.mjs', import.meta.url).href
const V = { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }
const OBS = (at) => [{ kind: 'observation', at, text: '確かめた' }]

// tests/loom-autonomous-judgment.test.mjs の setup と同じ run（create の playbook、prd・spec を外す）。
function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-442-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, request: path.join(docs, 'request.md'), goal: path.join(docs, 'goal.md'), spec: path.join(docs, 'spec.md'),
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
  assert.equal(run(['expand-todo', '--state', state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う']).code, 0)
  const first = run(['next', '--state', state]).output
  assert.equal(first.action, 'hand')
  const H = openLedger(LOOM_CLI_URL, state)
  s.rec = (row) => { const r = H.record({ stage: 'loom', round: null, ...row }); assert.equal(r.ok, true, JSON.stringify(r)); return r }
  s.item = (id, extra = {}) => s.rec({ kind: 'item', subject: id, item: { requirement: 'G1', quote: '機能 A が動く', case: id, ...extra } })
  s.resolve = (id, r = {}) => s.rec({ kind: 'resolve', subject: id, versions: V, refs: [`test:${id}`], item: { evidence: OBS(id) }, ...r })
  s.first = first
  return s
}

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

// 全ての段を終えて、最終確認の結果を返す。
function finish(s) {
  completeHand(s, s.first)
  for (let i = 0; i < 40; i++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) {
      assert.deepEqual(check(REPORT_SCHEMA, n.output.report), [])
      return n.output
    }
    completeHand(s, n.output)
  }
  assert.fail('40 手で停止しなかった')
}

const policy = (s, id, affects) => {
  const r = run(['record-hand', '--state', s.state, '--judgment', JSON.stringify({
    id, question: `${affects} の方針`, step: 'judgment', chosen: '例外を投げる', rejected: ['null を返す'], grounds: ['指定が無い'],
    assumptions: ['呼び手が try で受ける'], impact: `${affects} をやり直す`, affects: [affects],
  })])
  assert.equal(r.code, 0, JSON.stringify(r))
}
const blockedBy = (end, re) => {
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.equal(end.cause, 'insufficient_evidence')
  assert.ok(end.reasons.some((r) => re.test(r)), JSON.stringify(end.reasons))
}

test('#442-C1: 必須の事項が全て今の版を直に確かめた証拠で解決し、前提が全て確かめた事実なら、無条件の complete', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  const end = finish(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.headline, '完了した。利用者の判断が要る項目は無い')
  assert.ok(!end.report.disclosures.some((l) => /条件付き/.test(l)))
})

test('#442-C2: 自律判断に依る事項は complete だが、見出しで条件付きと言い、判断と依る事項を開示の先頭に出す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.item('I:b')
  policy(s, 'J:err', 'I:a')
  s.resolve('I:a')
  s.resolve('I:b')
  const end = finish(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.match(end.report.headline, /^条件付きで完了した。事項 I:a は自律判断に依り/)
  assert.doesNotMatch(end.report.headline, /I:b/)
  assert.equal(end.report.disclosures[0], '条件付きで完了した事項 I:a: 自律判断 J:err が外れれば満たさない')
  assert.match(end.report.disclosures[1], /^自律判断（条件付き） J:err: .*仮定: 呼び手が try で受ける/)
})

test('#442-M-unresolved: 未解決の事項が残れば complete にしない', (t) => {
  const s = setup(t)
  s.item('I:a')
  blockedBy(finish(s), /^I:a が未解決/)
})

test('#442-M-assumption: 照らした記録が自律判断か未確認の前提の id だけの解決は R2 で拒み、complete にしない', (t) => {
  const s = setup(t)
  s.item('I:a')
  policy(s, 'J:err', 'I:a')
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '呼び手が try で受ける' } })
  s.resolve('I:a', { refs: ['J:err', 'P:u'] })
  blockedBy(finish(s), /^I:a の解決は自律判断か未確認の前提（J:err, P:u）だけを照らし、直に確かめた証拠が無い（R2）$/)
})

test('#442-M-notrun: 解決が照らした検査が流れていないか判定できなかった（follow-up の undetermined）なら R2 で拒む', (t) => {
  const s = setup(t)
  s.item('I:a')
  const dir = path.join(s.state, 'out', 'audit', 'stages', 'impl')
  mkdirSync(dir, { recursive: true })
  const item = { key: 'impl/fu#1', class: 'undetermined', claim: '再現の手が流れていない', layer: 'impl', severity: null, path: null, quote: '', basis: null, cause: 'not_run', command: null }
  writeFileSync(path.join(dir, 'followups-1-1-1-4-llm.json'), JSON.stringify({ schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', items: [item], reproduced: [] }))
  s.resolve('I:a', { refs: ['impl/fu#1'] })
  blockedBy(finish(s), /^I:a の解決が照らした検査 impl\/fu#1 は流れていないか判定できなかった（R2）$/)
})

test('#442-M-stale: 証拠を確かめた goal の版が今の版と違えば、古い版の証拠として R2 で拒む', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a', { versions: { ...V, goal: 'gv0' } })
  blockedBy(finish(s), /^I:a の証拠は goal の版 gv0 で確かめ、今の版 gv1 と違う（R2/)
})

test('#442-M-unverified: 未確認の前提に依る解決は R2 で拒む', (t) => {
  const s = setup(t)
  s.rec({ kind: 'premise', subject: 'P:u', refs: ['note:ops'], item: { source: 'unverified', text: '本番の DB は 1 台' } })
  s.item('I:a', { needs: ['P:u'] })
  s.resolve('I:a')
  blockedBy(finish(s), /^I:a が未確認の前提 P:u（本番の DB は 1 台）に依る（R2）$/)
})

test('#442-M-r5: 子が解決する前に親を解決にしても、子が残る間は complete にせず R5 で拒む', (t) => {
  const s = setup(t)
  s.item('I:ship')
  s.rec({ kind: 'split', subject: 'I:ship', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }, { id: 'C:b', quote: '機能 A が動く', case: 'b' }] } })
  s.resolve('C:a')
  s.resolve('I:ship')
  const end = finish(s)
  blockedBy(end, /^I:ship は子 C:b が解決する前に解決した（R5）$/)
  assert.ok(end.reasons.some((r) => /^C:b が未解決/.test(r)), JSON.stringify(end.reasons))
})

test('#442-M-r5b: 子が全て解決した後でも、親の解決が子の解決より前なら R5 で拒む', (t) => {
  const s = setup(t)
  s.item('I:ship')
  s.rec({ kind: 'split', subject: 'I:ship', item: { children: [{ id: 'C:a', quote: '機能 A が動く', case: 'a' }, { id: 'C:b', quote: '機能 A が動く', case: 'b' }] } })
  s.resolve('C:a')
  s.resolve('I:ship')
  s.resolve('C:b')
  blockedBy(finish(s), /^I:ship は子 C:b が解決する前に解決した（R5）$/)
})

test('#442-M-budget: 予算を使い切れば、未解決が残っても完了と言わずに limit で止まる', (t) => {
  const s = setup(t)
  s.item('I:a')
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '1']).code, 0)
  const n = run(['next', '--state', s.state]).output
  assert.equal(n.stop, 'limit', JSON.stringify(n))
  assert.notEqual(n.report.stop, 'complete')
})

// 合格した段の検査が古い版のままなら complete にしない（evsafe: 監査した成果物の版が今の版）。
// 段 test が合格した後、段 impl の最初の手の前に test の成果物を書き換える。最終確認は test の検査を今の版と照らし直して止まる。
test('#442-M-stale-audit: 合格した段の検査の後にその成果物が変われば complete にせず、やり直す段を示す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  let mutated = false
  const hook = (h) => {
    if (!mutated && h.stage === 'impl') {
      writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(2, 2), 4)\n')
      mutated = true
    }
  }
  hook(s.first)
  completeHand(s, s.first)
  let end = null
  for (let i = 0; i < 40 && !end; i++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) end = n.output
    else { hook(n.output); completeHand(s, n.output) }
  }
  assert.ok(mutated, '段 impl に届かなかった')
  assert.ok(end, '40 手で停止しなかった')
  assert.deepEqual(check(REPORT_SCHEMA, end.report), [])
  assert.equal(end.stop, 'blocked', JSON.stringify(end))
  assert.equal(end.cause, 'insufficient_evidence')
  assert.equal(end.resume.stage, 'test', JSON.stringify(end.resume))
  assert.ok(end.reasons.some((r) => /^段 test（.*）の手 4 .*合格の後に .*target.* の版が変わった。段 test から検査をやり直す$/.test(r)), JSON.stringify(end.reasons))
})

// 正の対照: 段の設計（手 1）と生成（手 3）が自分の段の成果物を書き換える普通の流れは、前に合格した段の検査を古くしないので complete のまま。
// 段ごとに別の設計の文書を書く（同じ文書を後の段が書き換えれば、前の段が照らした成果物が変わるので M-stale-audit と同じく止まる）。
test('#442-C1-rewrite: 各段が手 1 で自分の設計を、impl が手 3 で実装を書き換えても complete', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  const hook = (h) => {
    if (h.hand === 1) {
      s.designFile = path.join(s.dir, 'docs', `design-${h.stage}.md`)
      writeFileSync(s.designFile, `# Design ${h.stage}\nU1 implements SPEC-1\n`)
    }
    if (h.hand === 3 && h.stage === 'impl') writeFileSync(s.implFile, 'export const add = (a, b) => b + a\n')
  }
  hook(s.first)
  completeHand(s, s.first)
  let end = null
  for (let i = 0; i < 40 && !end; i++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) end = n.output
    else { hook(n.output); completeHand(s, n.output) }
  }
  assert.ok(end, '40 手で停止しなかった')
  assert.equal(end.stop, 'complete', JSON.stringify(end))
})

// 合格した段の後の手が確定していなければ、前の手が確定していても complete にしない（seen > 0 の欠け）。
// 追記専用の ledger では欠けを作れないので、正常に終えた記録から段 test の手 4 llm:audit の行だけを外して照らす。
const dropTestAudit4 = (r) => !(r.stage === 'test' && typeof r.subject === 'string' && /^e\d+:hand4:llm:audit#/.test(r.subject))
test('#442-M-missing-hand: 合格した段の必須の手が後ろで欠ければ complete にせず、欠けた手からやり直す', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  assert.equal(finish(s).stop, 'complete')
  assert.equal(staleAuditFor(s.state), null)
  const end = staleAuditFor(s.state, dropTestAudit4)
  assert.ok(end, '欠けた手を見逃した')
  assert.equal(end.stop, 'blocked')
  assert.equal(end.cause, 'insufficient_evidence')
  assert.deepEqual([end.resume.stage, end.resume.hand, end.resume.subkind], ['test', 4, 'llm:audit'], JSON.stringify(end.resume))
  assert.ok(end.reasons.some((r) => /^段 test（.*）は合格したが、手 4 llm:audit が確定していない。段 test から検査をやり直す$/.test(r)), JSON.stringify(end.reasons))
})

// 正の対照: 前の手（手 4 の機械検査 before）が今の段を止める指摘を出した周は stage-driver がそこで閉じ、後の手を流さないので、欠けを咎めない。
test('#442-C-early-close: 機械検査が段を止める指摘で周を閉じたなら、後の手の欠けは正当', (t) => {
  const s = setup(t)
  s.item('I:a')
  s.resolve('I:a')
  assert.equal(finish(s).stop, 'complete')
  const f = readFindings(s.state).find((r) => r.stage === 'test' && r.data && r.data.hand === 4 && r.data.check === 'before')
  assert.ok(f, '段 test の手 4 before の記録が無い')
  const p = ['audit', 'verify'].map((k) => path.join(s.state, 'out', k, 'stages', 'test', path.basename(f.file))).find((q) => existsSync(q))
  assert.ok(p, f.file)
  const doc = JSON.parse(readFileSync(p, 'utf8'))
  doc.findings = [{ id: 'F1', layer: 'test', severity: 'high', claim: '前の版で落ちない', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }]
  writeFileSync(p, JSON.stringify(doc))
  assert.equal(staleAuditFor(s.state, (r) => dropTestAudit4(r) && !(r.stage === 'test' && typeof r.subject === 'string' && /^e\d+:hand4:machine:repro#/.test(r.subject))), null)
})
