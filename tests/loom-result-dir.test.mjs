// goal・audit・probe・design の claim が返す result_path の親フォルダ（再現: 親が無く役が mkdir せずに書けず、
// 親の不在で拒まれた提出が出来事 rejected_output「結果のファイルが無いか JSON でない」として残る）。
// 各段の test-harness の偽の役は mkdir せずに書くので、harness の drive・fakeAgent をそのまま使う。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync } from 'node:fs'
import path from 'node:path'
import * as A from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import * as P from '../plugins/loom/skills/probe/scripts/test-harness.mjs'
import * as D from '../plugins/loom/skills/design/scripts/test-harness.mjs'
import * as G from '../plugins/loom/skills/goal/scripts/test-harness.mjs'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'

const NO_RESULT = '結果のファイルが無いか JSON でない'
const isDir = (p) => existsSync(p) && lstatSync(p).isDirectory()

// handlers の各 kind を包み、書く前（claim の直後）に result_path の親が在るかを seen に残す。
function observing(results, seen) {
  return Object.fromEntries(Object.entries(results).map(([kind, make]) => [kind, ({ task, inputs, claim }) => {
    seen.push({ id: task.id, kind, tasksInClaim: (claim.tasks || []).length, parentAtClaim: isDir(path.dirname(task.result_path)) })
    return make(task, inputs)
  }]))
}

const noResultEvents = (H, state) => (H.cli('status', '--state', state).events || []).filter((e) => e.kind === 'rejected_output' && String(e.text).includes(NO_RESULT))

function assertPlain(H, state, seen, log, what) {
  assert.ok(seen.length >= 1, `${what}: task が返る`)
  for (const x of seen) assert.equal(x.parentAtClaim, true, `${what}: claim の直後に ${x.id} の result_path の親が在る`)
  const submits = log.flatMap((e) => e.submits)
  assert.ok(submits.length >= seen.length, `${what}: mkdir なしで書いた全ての担当の提出が流れる`)
  for (const s of submits) assert.equal(JSON.stringify(s).includes(NO_RESULT), false, `${what}: 提出が親の不在（結果なし）で拒まれない: ${JSON.stringify(s)}`)
  assert.deepEqual(noResultEvents(H, state), [], `${what}: 出来事 rejected_output に「${NO_RESULT}」が無い`)
}

// ---------------- audit ----------------
const auditResults = {
  plan: (task, inputs) => A.defaultPlan(inputs),
  unit_verify: (task, inputs) => A.defaultUnitVerify(inputs),
  full_review: () => A.defaultFullReview(),
  file: (task) => A.defaultFile(task),
}

test('audit: claim の直後に result_path の親が在り、mkdir せず書いた正しい結果の提出が親の不在で拒まれず、出来事 rejected_output に結果なしが残らない', async (t) => {
  const s = A.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const seen = []
  const log = []
  await A.drive(s.state, observing(auditResults, seen), { out: s.d, log })
  assertPlain(A, s.state, seen, log, 'audit')
})

test('audit: claim の後に何も書かずに提出したときは、従来どおり「結果のファイルが無いか JSON でない」で拒まれる', async (t) => {
  const s = A.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = A.cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const seen = []
  const log = []
  const silent = Object.fromEntries(Object.keys(auditResults).map((k) => [k, () => null]))
  await A.runWorkflow(n.args, A.fakeAgent(observing(silent, seen), { log }))
  assert.ok(seen.length >= 1, JSON.stringify(log))
  assert.equal(seen[0].parentAtClaim, true)
  const c = log[0].claims[0]
  const sw = A.words(c.submit_cmd)
  const r = A.cli(...sw.slice(sw.indexOf('submit')), '--task', seen[0].id)
  assert.equal(JSON.stringify(r).includes(NO_RESULT), true, JSON.stringify(r))
})

// ---------------- probe ----------------
const PROBE_QUOTE = 'エラー時に終了状態 1 を返す実装になっている。'
const probeResults = {
  plan: () => ({ intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している', layer: '実装' }] }),
  exam: () => ({ verdict: 'keep', summary: '確認した', quote: PROBE_QUOTE, support: ['F1'], added_findings: [] }),
  confirm: () => ({ verdict: 'agree', quote: PROBE_QUOTE, reason: '一致する' }),
  group: () => ({ groups: [], unassigned: [] }),
}

test('probe: 意図なしの束の plan の担当で、claim の直後に result_path の親が在り、mkdir せず書いた提出が親の不在で拒まれず、結果なしの出来事が残らない', async (t) => {
  const s = P.setup(t, { owner: 'retro', query: () => P.unseededQuery() })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const seen = []
  const log = []
  await P.drive(s.state, observing(probeResults, seen), { out: s.d, maxSteps: 4, log })
  assertPlain(P, s.state, seen, log, 'probe')
  assert.ok(seen.some((x) => x.kind === 'plan'), 'plan の担当を取る')
})

// ---------------- design ----------------
const designResults = {
  arch: (task, inputs) => D.defaultArch(inputs),
  spec: (task, inputs) => D.defaultSpec(inputs),
}

test('design: arch の後の spec の段で単位 2 件以上の task が返るとき、全ての result_path の親が claim の直後に在り、mkdir せず書いた提出が結果なしで拒まれない', async (t) => {
  const s = D.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const seen = []
  const log = []
  await D.drive(s.state, observing(designResults, seen), { out: s.d, maxSteps: 4, log })
  assertPlain(D, s.state, seen, log, 'design')
  assert.ok(seen.some((x) => x.kind === 'spec' && x.tasksInClaim >= 2), 'spec の段で 2 件以上の task が 1 回の claim で返る')
})

// ---------------- goal ----------------
const rejected = (state) => readContract(state, KIND.GOAL_STATUS).events.filter((e) => e.kind === 'rejected_output')

// 引用が 12 字未満で照合に落ちる結果。
const bad = (q) => ({ ...G.defaultResult(q), outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: '短い' }], items: q.item_ids }] })

// make を包み、書く前（claim の直後）の claim と result_path の親が在るかを seen に残す（log の claim は最後の done の claim で上書きされる）。
async function claimThrough(t, make) {
  const s = G.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = G.cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const log = []
  const seen = []
  await G.runWorkflow(n.args, G.fakeAgent((q, ctx) => {
    const claim = log[log.length - 1].claim
    seen.push({ claim, parentAtClaim: isDir(path.dirname(claim.task.result_path)) })
    return make(q, ctx)
  }, { log }))
  assert.ok(seen.length >= 1, `照合役が担当を取る: ${JSON.stringify(log)}`)
  return { s, log, seen }
}

test('goal: claim が返した result_path の親が claim の直後にディレクトリとして在る', async (t) => {
  const { seen } = await claimThrough(t, () => undefined)
  assert.equal(seen[0].parentAtClaim, true)
})

test('goal: mkdir せず書いた照合に通る結果の最初の提出は、受理されて「結果のファイルが無いか JSON でない」を返さない', async (t) => {
  const { s, log } = await claimThrough(t, () => undefined)
  const e = log[0]
  assert.equal(e.submits.length, 1)
  assert.equal(e.submits[0].ok, true, JSON.stringify(e.submits[0]))
  assert.equal((e.submits[0].problems || []).includes(NO_RESULT), false)
  assert.equal(rejected(s.state).length, 0, '出来事 rejected_output が残らない')
})

test('goal: 照合に落ちる結果を mkdir せず書いた最初の提出は、親フォルダの不在で試行に数えられず、直して出し直すと受理される', async (t) => {
  const { s, log } = await claimThrough(t, (q, { attempt }) => (attempt === 1 ? bad(q) : undefined))
  const e = log[0]
  assert.equal(e.submits.length, 2, JSON.stringify(e.submits))
  assert.equal(e.submits[0].ok, false)
  assert.equal(e.submits[0].dropped, false, '1 回目で打ち切られない')
  assert.equal((e.submits[0].problems || []).some((p) => String(p).includes(NO_RESULT)), false, `落ちた理由は照合の理由で、結果なしではない: ${JSON.stringify(e.submits[0].problems)}`)
  assert.equal(e.submits[1].ok, true, JSON.stringify(e.submits[1]))
  assert.equal(e.submits[1].dropped, false)
  const rs = rejected(s.state)
  assert.equal(rs.length, 1, '照合に落ちた 1 回だけが出来事に残る')
  assert.equal(rs.some((x) => String(x.text).includes(NO_RESULT)), false)
})

test('goal: claim の後に何も書かずに提出したときは、従来どおり「結果のファイルが無いか JSON でない」で拒まれる', async (t) => {
  const { seen } = await claimThrough(t, () => null)
  assert.equal(seen[0].parentAtClaim, true)
  const c = seen[0].claim
  const sw = G.words(c.task.submit_cmd)
  const s = G.cli(...sw.slice(sw.indexOf('submit')), '--task', c.task.id)
  assert.equal(s.ok, false, JSON.stringify(s))
  assert.ok((s.problems || []).includes(NO_RESULT), JSON.stringify(s))
})
