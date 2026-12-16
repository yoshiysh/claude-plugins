// goal・audit・probe・design の claim が返す result_path の親フォルダ（再現: 親が無く役が mkdir せずに書けず、
// 親の不在で拒まれた提出が出来事 rejected_output「結果のファイルが無いか JSON でない」として残る）。
// 各段の test-harness の cli・runWorkflow・claimArgv を使うが、結果の書き方は mkdir を挟まない writeFileSync だけにする
// （各 harness の fakeAgent は mkdir を挟むので使わない）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import * as A from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import * as P from '../plugins/loom/skills/probe/scripts/test-harness.mjs'
import * as D from '../plugins/loom/skills/design/scripts/test-harness.mjs'
import * as G from '../plugins/loom/skills/goal/scripts/test-harness.mjs'
import { KIND, readContract } from '../plugins/loom/skills/ledger/scripts/api.mjs'

const NO_RESULT = '結果のファイルが無いか JSON でない'
const isDir = (p) => existsSync(p) && lstatSync(p).isDirectory()

// next → Workflow → ingest を maxSteps 回まで回す。役は claim の直後に親フォルダを調べ、mkdir せず writeFileSync で書いて submit する。
// resultOf(task, inputs) が null を返した担当は書かず、submit も流さない。claims に観測を残す。
async function drivePlain(H, state, out, resultOf, { maxSteps = 4, withQuery = () => true } = {}) {
  const claims = []
  for (let i = 0; i < maxSteps; i++) {
    const n = H.cli('next', '--state', state)
    if (n.code !== 0 || n.stop || !n.args) break
    const agent = async (prompt) => {
      const argv = H.claimArgv(prompt)
      const at = (flag) => argv[argv.indexOf(flag) + 1]
      let lastDone = null
      for (let guard = 0; guard < 20; guard++) {
        const c = H.cli(...argv)
        if (c.code !== 0) break
        if (c.done) { lastDone = c; break }
        const tasks = c.tasks || (c.task ? [c.task] : [])
        const entry = { step: n.step, tasks: tasks.map((x) => ({ id: x.id, kind: x.kind, result_path: x.result_path, parentAtClaim: isDir(path.dirname(x.result_path)) })), writes: [], submits: [] }
        claims.push(entry)
        for (const task of tasks) {
          const inputs = withQuery(task) ? H.cli('query', '--state', state, '--call', at('--call'), '--worker', at('--worker'), '--task', task.id).inputs : null
          const rep = resultOf(task, inputs)
          if (rep === null) continue
          try { writeFileSync(task.result_path, JSON.stringify(rep)); entry.writes.push('ok') } catch (e) { entry.writes.push(e.code || String(e)) }
          const sw = H.words(c.submit_cmd)
          entry.submits.push(H.cli(...sw.slice(sw.indexOf('submit')), '--task', task.id))
        }
      }
      return {
        notes: [],
        ...(lastDone && lastDone.next_wave ? { next_wave_id: lastDone.next_wave.id, rows: lastDone.next_wave.rows } : {}),
        ...(lastDone && lastDone.halt ? { halt: true } : {}),
      }
    }
    const res = await H.runWorkflow(n.args, agent)
    const dir = path.join(out, 'wf-results')
    mkdirSync(dir, { recursive: true })
    const f = path.join(dir, `${n.call_id}-${i}.json`)
    writeFileSync(f, JSON.stringify(res))
    const g = H.cli('ingest', '--state', state, '--call', n.call_id, '--result', f)
    if (g.code !== 0) break
  }
  return claims
}

const noResultEvents = (H, state) => (H.cli('status', '--state', state).events || []).filter((e) => e.kind === 'rejected_output' && String(e.text).includes(NO_RESULT))

// 全ての claim で親が在り、mkdir なしで書け、親の不在の拒否がどこにも残らないことを照らす。
function assertPlain(H, state, claims, what) {
  assert.ok(claims.length >= 1, `${what}: 担当を取る claim が流れる`)
  assert.ok(claims.some((c) => c.tasks.length >= 1), `${what}: task が返る`)
  for (const c of claims) {
    for (const x of c.tasks) assert.equal(x.parentAtClaim, true, `${what}: claim の直後に ${x.id} の result_path の親が在る`)
    for (const w of c.writes) assert.equal(w, 'ok', `${what}: mkdir なしで書ける`)
    for (const s of c.submits) assert.equal(JSON.stringify(s).includes(NO_RESULT), false, `${what}: 提出が親の不在（結果なし）で拒まれない: ${JSON.stringify(s)}`)
  }
  assert.deepEqual(noResultEvents(H, state), [], `${what}: 出来事 rejected_output に「${NO_RESULT}」が無い`)
}

// ---------------- audit ----------------
const auditResult = (task, inputs) => (task.kind === 'plan' ? A.defaultPlan(inputs)
  : task.kind === 'unit_verify' ? A.defaultUnitVerify(inputs)
    : task.kind === 'full_review' ? A.defaultFullReview()
      : A.defaultFile(task))

test('audit: claim の直後に result_path の親が在り、mkdir せず書いた正しい結果の提出が親の不在で拒まれず、出来事 rejected_output に結果なしが残らない', async (t) => {
  const s = A.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const claims = await drivePlain(A, s.state, s.d, auditResult, { withQuery: (task) => task.kind !== 'file' })
  assertPlain(A, s.state, claims, 'audit')
  assert.ok(claims.some((c) => c.submits.length >= 1), '提出が流れる')
})

test('audit: claim の後に何も書かずに提出したときは、従来どおり「結果のファイルが無いか JSON でない」で拒まれる', async (t) => {
  const s = A.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = A.cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const seen = []
  await A.runWorkflow(n.args, async (prompt) => {
    const c = A.cli(...A.claimArgv(prompt))
    seen.push(c)
    return { notes: [] }
  })
  const c = seen[0]
  assert.ok(c && c.tasks && c.tasks.length >= 1, JSON.stringify(c))
  assert.equal(isDir(path.dirname(c.tasks[0].result_path)), true)
  const sw = A.words(c.submit_cmd)
  const r = A.cli(...sw.slice(sw.indexOf('submit')), '--task', c.tasks[0].id)
  assert.equal(JSON.stringify(r).includes(NO_RESULT), true, JSON.stringify(r))
})

// ---------------- probe ----------------
const PROBE_QUOTE = 'エラー時に終了状態 1 を返す実装になっている。'
const probeResult = (task, inputs) => {
  if (task.kind === 'plan') return { intents: [{ basis: ['E1'], hypothesis: '終了状態の分岐で 1 を返している', layer: '実装' }] }
  if (task.kind === 'exam') return { verdict: 'keep', summary: '確認した', quote: PROBE_QUOTE, support: ['F1'], added_findings: [] }
  if (task.kind === 'confirm') return { verdict: 'agree', quote: PROBE_QUOTE, reason: '一致する' }
  return { groups: [], unassigned: [] }
}

test('probe: 意図なしの束の plan の担当で、claim の直後に result_path の親が在り、mkdir せず書いた提出が親の不在で拒まれず、結果なしの出来事が残らない', async (t) => {
  const s = P.setup(t, { owner: 'retro', query: () => P.unseededQuery() })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const claims = await drivePlain(P, s.state, s.d, probeResult, { maxSteps: 4 })
  assertPlain(P, s.state, claims, 'probe')
  assert.ok(claims.some((c) => c.tasks.some((x) => x.kind === 'plan')), 'plan の担当を取る')
})

// ---------------- design ----------------
const designResult = (task, inputs) => (task.kind === 'arch' ? D.defaultArch(inputs) : D.defaultSpec(inputs))

test('design: arch の後の spec の段で単位 2 件以上の task が返るとき、全ての result_path の親が claim の直後に在り、mkdir せず書いた提出が結果なしで拒まれない', async (t) => {
  const s = D.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const claims = await drivePlain(D, s.state, s.d, designResult, { maxSteps: 4 })
  assertPlain(D, s.state, claims, 'design')
  assert.ok(claims.some((c) => c.tasks.length >= 2), 'spec の段で 2 件以上の task が 1 回の claim で返る')
})

// ---------------- goal ----------------
const rejected = (state) => readContract(state, KIND.GOAL_STATUS).events.filter((e) => e.kind === 'rejected_output')

// claim → query → results（mkdir なしで書く）→ submit を、results の列ごとに流す役。log に観測を残す。
function plainAgent(results, log) {
  return async (prompt) => {
    const c = G.cli(...G.claimArgv(prompt))
    const entry = { claim: c, parentAtClaim: false, writes: [], submits: [] }
    log.push(entry)
    if (c.code !== 0 || !c.task) return { notes: [] }
    entry.parentAtClaim = isDir(path.dirname(c.task.result_path))
    const qw = G.words(c.task.query_cmd)
    const q = G.cli(...qw.slice(qw.indexOf('query')))
    const sw = G.words(c.task.submit_cmd)
    for (const make of results) {
      try { writeFileSync(c.task.result_path, JSON.stringify(make(q.inputs))); entry.writes.push('ok') } catch (e) { entry.writes.push(e.code || String(e)) }
      const s = G.cli(...sw.slice(sw.indexOf('submit')), '--task', c.task.id)
      entry.submits.push(s)
      if (s.code !== 0 || s.ok || s.dropped) break
    }
    return { notes: [] }
  }
}
const good = (q) => G.defaultResult(q)
// 引用が 12 字未満で照合に落ちる結果。
const bad = (q) => ({ ...G.defaultResult(q), outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: '短い' }], items: q.item_ids }] })

async function claimThrough(t, results) {
  const s = G.setup(t)
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const n = G.cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const log = []
  await G.runWorkflow(n.args, plainAgent(results, log))
  assert.equal(log.length >= 1, true, '照合役が起動する')
  return { s, log }
}

test('goal: claim が返した result_path の親が claim の直後にディレクトリとして在る', async (t) => {
  const { log } = await claimThrough(t, [good])
  assert.ok(log[0].claim.task, JSON.stringify(log[0].claim))
  assert.equal(log[0].parentAtClaim, true)
})

test('goal: mkdir せず書いた照合に通る結果の最初の提出は、受理されて「結果のファイルが無いか JSON でない」を返さない', async (t) => {
  const { s, log } = await claimThrough(t, [good])
  const e = log[0]
  assert.deepEqual(e.writes, ['ok'], '親が在るので mkdir なしで書ける')
  assert.equal(e.submits.length, 1)
  assert.equal(e.submits[0].ok, true, JSON.stringify(e.submits[0]))
  assert.equal((e.submits[0].problems || []).includes(NO_RESULT), false)
  assert.equal(rejected(s.state).length, 0, '出来事 rejected_output が残らない')
})

test('goal: 照合に落ちる結果を mkdir せず書いた最初の提出は、親フォルダの不在で試行に数えられず、直して出し直すと受理される', async (t) => {
  const { s, log } = await claimThrough(t, [bad, good])
  const e = log[0]
  assert.deepEqual(e.writes, ['ok', 'ok'])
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
  const { log } = await claimThrough(t, [])
  assert.equal(log[0].parentAtClaim, true)
  const s = (() => {
    // 何も書かない提出: 担当を取った状態で submit だけを流す。
    const c = log[0].claim
    const sw = G.words(c.task.submit_cmd)
    return G.cli(...sw.slice(sw.indexOf('submit')), '--task', c.task.id)
  })()
  assert.equal(s.ok, false, JSON.stringify(s))
  assert.ok((s.problems || []).includes(NO_RESULT), JSON.stringify(s))
})
