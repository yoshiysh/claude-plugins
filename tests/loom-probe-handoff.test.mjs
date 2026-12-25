// Issue #439 の通し試験: loom の next が出す probe の問いを本物の probe-cli（init → next → Workflow → ingest）へ渡し、
// エージェントの応答だけを固定して本物の status と answer を作らせ、record-hand --hand probe から次の手段へ進めるかを確かめる。
// tests/loom-p2-driver.test.mjs の runProbeChild は status・answer を手で書くため、ここでは probe 側の書き出しをそのまま使う。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, findingsFile, readContract, readSelfRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as probeCli, drive, words } from '../plugins/loom/skills/probe/scripts/test-harness.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { putTestDesign, throughComputed } from './helpers/test-design.mjs'

const run = (argv) => loomMain(argv)
const TEST_LINE = 'assert.equal(add(1, 2), 3)'

function setup(t, { stateName = 'state' } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-probe-handoff-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, stateName)
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo,
    request: path.join(docs, 'request.md'),
    goal: path.join(docs, 'goal.md'),
    spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'),
    implFile: path.join(repo, 'app.mjs'),
  }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.testFile, `import assert from "node:assert/strict"\n${TEST_LINE}\n`)
  writeFileSync(s.implFile, 'export const add = (a, b) => a + b\n')
  const init = run([
    'init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const put = (owner, file, data) => {
    const d = path.join(state, 'out', owner)
    mkdirSync(d, { recursive: true })
    writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
  }
  put('goal', 'goal.json', {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  })
  put('goal', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(state, s.request)
  putTestDesign(state)
  assert.equal(run(['expand-todo', '--state', state, '--skip', 'prd:既存', '--skip', 'spec:既存']).code, 0)
  s.put = put
  return s
}

// 周を 1 つ、手 1 → 手 2 の機械検査（loom が計算して 0 件）→ 手 2 の LLM の重い指摘で終える。
function failRound(s, claim) {
  const h1 = run(['next', '--state', s.state]).output
  assert.equal(h1.hand, 1, JSON.stringify(h1))
  assert.equal(run(['record-hand', '--state', s.state, '--stage', h1.stage, '--entry', String(h1.entry), '--round', String(h1.round), '--hand', '1', '--subkind', h1.subkind]).code, 0)
  const settle = (h) => {
    const rec = run(['record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', '2', '--subkind', h.subkind, '--check', h.check, '--method', h.method])
    assert.equal(rec.code, 0, JSON.stringify(rec))
  }
  const h2 = throughComputed(() => run(['next', '--state', s.state]).output, settle)
  assert.equal(`${h2.hand}:${h2.method}`, '2:llm', JSON.stringify(h2))
  // 反例の鍵は引用なので、主張ごとに引用を変える。
  const doc = { schema: 1, run: h2.todo_run, entry: h2.entry, round: h2.round, hand: 2, check: h2.check, method: 'llm', findings: [{ id: 'F1', layer: 'test', severity: 'block', claim, path: s.testFile, quote: claim }] }
  s.put(path.join('audit', 'stages', h2.stage), findingsFile(doc), doc)
  settle(h2)
}

// 判定役と確認役の応答だけを固定する。引用は loom が readable_files に入れた対象（テストファイル）の逐語の行。
const agents = (verdict, premise, quote = TEST_LINE) => ({
  exam: ({ inputs }) => {
    assert.equal(inputs.intent.kind, 'premise')
    return { verdict, summary: premise, quote, support: inputs.intent.basis, added_findings: [] }
  },
  confirm: () => ({ verdict: 'agree', quote: TEST_LINE, reason: '引用はテストファイルに逐語であり、前提と観察から判定が導ける' }),
})

// steps の文から、CLI（ファイル名）の sub の命令の引数を、シェルと同じ引用の解釈で取り出す。命令の後ろに続く説明の文は落とす。
function stepArgv(steps, cliName, sub) {
  for (const step of steps) {
    const w = words(step)
    const i = w.findIndex((x, k) => path.basename(x) === cliName && w[k + 1] === sub)
    if (i < 0) continue
    const argv = w.slice(i + 1)
    const end = argv.findIndex((x) => /^[をで]/.test(x))
    return end < 0 ? argv : argv.slice(0, end)
  }
  return assert.fail(`steps に ${cliName} ${sub} が無い: ${JSON.stringify(steps)}`)
}

async function runRealProbe(s, p) {
  const init = probeCli(...stepArgv(p.probe.steps, 'probe-cli.mjs', 'init'))
  assert.equal(init.code, 0, JSON.stringify(init))
  assert.equal(init.bundle_id, p.probe.bundle_id)
  return init
}

test('#439 通し: next の probe の問いを本物の probe-cli で流し、record-hand --hand probe から単純化の手 1 へ入り直す', async (t) => {
  const s = setup(t)
  failRound(s, 'A: 境界ケースが欠落')
  failRound(s, 'B: 例外の型が違う')
  const p = run(['next', '--state', s.state]).output
  assert.equal(p.hand, 'probe', JSON.stringify(p))
  assert.equal(p.cut, 'round_limit')

  await runRealProbe(s, p)
  const premise = '失敗した試行は add の引数が数値に限られるという前提に依る'
  const r = await drive(s.state, agents('refuted', premise), { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(`out/probe/${r.stop.answer_file}`, p.probe.answer_file)

  // probe 自身が書いた status と answer（loom が照合する契約）を確かめる
  const st = readContract(s.state, KIND.PROBE_STATUS)
  assert.equal(st.stopped.stop, 'complete')
  assert.ok(st.agents_total >= 2, '判定役と確認役を起動した')
  const ans = readContract(s.state, KIND.PROBE_ANSWER, { file: r.stop.answer_file })
  assert.equal(ans.bundle_id, p.probe.bundle_id)
  assert.equal(ans.judgments[0].verdict, 'refuted')
  assert.equal(ans.judgments[0].confirm.verdict, 'agree')

  const rec = run(['record-hand', '--state', s.state, '--stage', p.stage, '--entry', String(p.entry), '--round', String(p.round), '--hand', 'probe'])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  assert.equal(rec.output.probe, 'refuted')
  assert.equal(rec.output.premise, premise)
  const row = readSelfRun(s.state, 'loom').run.rows.filter((x) => x.kind === 'settle' && x.subject === p.subject).at(-1)
  assert.ok(row.refs.includes(`bundle:${p.probe.bundle_id}`))
  assert.ok(row.refs.includes('confirm:agree'))

  const n = run(['next', '--state', s.state]).output
  assert.equal(n.hand, 1, JSON.stringify(n))
  assert.equal(n.round, 3)
  assert.equal(n.means.current, 'simplify')
  assert.equal(n.means.premise, premise)
  assert.equal(n.means.probe, 'refuted')
})

test('#439 通し: 2 回目の probe も本物の probe-cli で流せ（同じ stateDir での再 init）、使った手段へ戻らず代替案へ進む', async (t) => {
  const s = setup(t)
  failRound(s, 'A')
  failRound(s, 'B')
  const p1 = run(['next', '--state', s.state]).output
  await runRealProbe(s, p1)
  assert.equal((await drive(s.state, agents('held', '前提 P1'), { out: s.dir })).stop.stop, 'complete')
  assert.equal(run(['record-hand', '--state', s.state, '--stage', p1.stage, '--entry', String(p1.entry), '--round', String(p1.round), '--hand', 'probe']).code, 0)

  failRound(s, 'C')
  failRound(s, 'D')
  const p2 = run(['next', '--state', s.state]).output
  assert.equal(p2.hand, 'probe', JSON.stringify(p2))
  assert.notEqual(p2.probe.bundle_id, p1.probe.bundle_id)
  await runRealProbe(s, p2)
  const r2 = await drive(s.state, agents('held', '前提 P2'), { out: s.dir })
  assert.equal(r2.stop && r2.stop.stop, 'complete', JSON.stringify(r2.stop))
  const rec = run(['record-hand', '--state', s.state, '--stage', p2.stage, '--entry', String(p2.entry), '--round', String(p2.round), '--hand', 'probe'])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  const n = run(['next', '--state', s.state]).output
  assert.equal(n.hand, 1, JSON.stringify(n))
  assert.equal(n.means.current, 'alternative')
  assert.deepEqual(n.means.left, ['redecompose'])
})

const recordArgv = (s, p) => ['record-hand', '--state', s.state, '--stage', p.stage, '--entry', String(p.entry), '--round', String(p.round), '--hand', 'probe']
const hasInit = (p) => p.probe.steps.some((x) => x.includes(' init --state'))

test('#439 通し: 途中の結果がある probe の手を受け取り直すと init を指示せず next から再開させ、本物の probe-cli が init を拒む', async (t) => {
  const s = setup(t)
  failRound(s, 'A')
  failRound(s, 'B')
  const p = run(['next', '--state', s.state]).output
  assert.equal(p.probe.phase, 'fresh')
  assert.ok(hasInit(p))
  await runRealProbe(s, p)
  // 判定役の呼び出しを出させたまま（未回収の pending）、loom の next を流し直す
  const step = probeCli('next', '--state', s.state)
  assert.equal(step.step, 'exam', JSON.stringify(step))
  const again = run(['next', '--state', s.state]).output
  assert.equal(again.hand, 'probe', JSON.stringify(again))
  assert.equal(again.probe.bundle_id, p.probe.bundle_id)
  assert.equal(again.probe.phase, 'running')
  assert.ok(!hasInit(again), JSON.stringify(again.probe.steps))
  // 前の手順の init を流すと、本物の probe-cli は未回収の呼び出しを理由に拒む
  assert.notEqual(probeCli(...stepArgv(p.probe.steps, 'probe-cli.mjs', 'init')).code, 0)
  const r = await drive(s.state, agents('refuted', '前提 P'), { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  // complete の後に受け取り直すと record-hand だけを指示する
  const done = run(['next', '--state', s.state]).output
  assert.equal(done.probe.phase, 'complete')
  assert.ok(!hasInit(done))
  assert.ok(done.probe.steps.some((x) => x.includes('record-hand')))
  assert.equal(run(recordArgv(s, p)).code, 0)
  assert.equal(run(['next', '--state', s.state]).output.means.current, 'simplify')
})

test('#439 通し: 予算切れで止まった probe は、loom の config で予算を足した後、probe の config で上限を足して init せず再開する', async (t) => {
  const s = setup(t)
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '50']).code, 0)
  failRound(s, 'A')
  failRound(s, 'B')
  const p0 = run(['next', '--state', s.state]).output
  const used = 50 - p0.probe.max_agents_total
  // 残りの予算を 1 にする: probe は判定役 1 つで上限に達し、確認役を起動できずに limit で止まる
  assert.equal(run(['config', '--state', s.state, '--max-agents-total', String(used + 1)]).code, 0)
  const p = run(['next', '--state', s.state]).output
  assert.equal(p.probe.max_agents_total, 1)
  assert.equal(p.probe.bundle_id, p0.probe.bundle_id)
  await runRealProbe(s, p)
  const r = await drive(s.state, agents('refuted', '前提 P'), { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'limit', JSON.stringify(r.stop))
  assert.notEqual(run(recordArgv(s, p)).code, 0, '上限で止まった probe は記録しない')
  const lim = run(['next', '--state', s.state]).output
  assert.equal(lim.stop, 'limit', JSON.stringify(lim))

  assert.equal(run(['config', '--state', s.state, '--max-agents-total', '50']).code, 0)
  const again = run(['next', '--state', s.state]).output
  assert.equal(again.hand, 'probe', JSON.stringify(again))
  assert.equal(again.probe.bundle_id, p.probe.bundle_id)
  assert.equal(again.probe.phase, 'limit')
  assert.ok(!hasInit(again), JSON.stringify(again.probe.steps))
  const cfg = again.probe.steps.find((x) => x.includes(' config --state'))
  assert.ok(cfg, JSON.stringify(again.probe.steps))
  const cap = Number(cfg.match(/--max-agents-total (\d+)/)[1])
  assert.equal(cap, again.probe.max_agents_total)
  assert.equal(probeCli('config', '--state', s.state, '--max-agents-total', String(cap)).code, 0)
  const r2 = await drive(s.state, agents('refuted', '前提 P'), { out: s.dir })
  assert.equal(r2.stop && r2.stop.stop, 'complete', JSON.stringify(r2.stop))
  const rec = run(recordArgv(s, p))
  assert.equal(rec.code, 0, JSON.stringify(rec))
  assert.equal(rec.output.bundle_id, p.probe.bundle_id)
  assert.equal(run(['next', '--state', s.state]).output.means.current, 'simplify')
})

test('#439 通し: probe の手を出した後に検査条件が変わると、確定した行の版が同じでも record-hand は古い束の結果を拒む', async (t) => {
  const s = setup(t)
  failRound(s, 'A')
  failRound(s, 'B')
  const p = run(['next', '--state', s.state]).output
  await runRealProbe(s, p)
  assert.equal((await drive(s.state, agents('held', '前提 P'), { out: s.dir })).stop.stop, 'complete')
  // 検査条件（段の規則）を変える。CLI に init 後の検査条件を変える経路が無いため、loom の台帳を直接書き換えて模す
  const lf = path.join(s.state, 'loom', 'ledger.json')
  const L = JSON.parse(readFileSync(lf, 'utf8'))
  L.stage_rules = { ...(L.stage_rules || {}), [p.stage]: '境界ケースを必ず検査する' }
  writeFileSync(lf, JSON.stringify(L, null, 1))
  const rec = run(recordArgv(s, p))
  assert.notEqual(rec.code, 0, JSON.stringify(rec))
  assert.match(JSON.stringify(rec.output), /版が変わった/)
})

test('#439 通し: 確認役が同意せず complete した probe は、record-hand を案内せず init から流し直させ、同意した結果を取り込む', async (t) => {
  const s = setup(t)
  failRound(s, 'A')
  failRound(s, 'B')
  const p = run(['next', '--state', s.state]).output
  await runRealProbe(s, p)
  const disagree = { ...agents('held', '前提 P'), confirm: () => ({ verdict: 'disagree', quote: TEST_LINE, reason: '前提と観察から判定が導けない' }) }
  const r = await drive(s.state, disagree, { out: s.dir })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.notEqual(run(recordArgv(s, p)).code, 0, '確認が同意しない答えは記録しない')
  const again = run(['next', '--state', s.state]).output
  assert.equal(again.hand, 'probe', JSON.stringify(again))
  assert.equal(again.probe.bundle_id, p.probe.bundle_id)
  assert.equal(again.probe.phase, 'retry')
  assert.ok(hasInit(again), JSON.stringify(again.probe.steps))
  assert.equal(probeCli(...stepArgv(again.probe.steps, 'probe-cli.mjs', 'init')).code, 0)
  const r2 = await drive(s.state, agents('held', '前提 P'), { out: s.dir })
  assert.equal(r2.stop && r2.stop.stop, 'complete', JSON.stringify(r2.stop))
  const rec = run(recordArgv(s, p))
  assert.equal(rec.code, 0, JSON.stringify(rec))
  assert.equal(rec.output.probe, 'held')
})

for (const [name, quote] of [
  ['1 行の行番号つき', `     2\t${TEST_LINE}`],
  ['複数行の各行に行番号つき', `     1\timport assert from "node:assert/strict"\n     2\t${TEST_LINE}`],
]) {
  test(`#439 通し: probe が受理した引用（${name}）は、next が complete と案内し、record-hand も受けて次の手段へ進む`, async (t) => {
    const s = setup(t)
    failRound(s, 'A')
    failRound(s, 'B')
    const p = run(['next', '--state', s.state]).output
    await runRealProbe(s, p)
    const r = await drive(s.state, agents('refuted', '前提 P', quote), { out: s.dir })
    assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
    assert.equal(run(['next', '--state', s.state]).output.probe.phase, 'complete')
    const rec = run(recordArgv(s, p))
    assert.equal(rec.code, 0, JSON.stringify(rec))
    assert.equal(run(['next', '--state', s.state]).output.means.current, 'simplify')
  })
}

test('#439 通し: 空白と引用符を含む stateDir でも、steps の命令をシェルの引用の解釈で分解してそのまま流せる', async (t) => {
  const s = setup(t, { stateName: "state dir's" })
  failRound(s, 'A')
  failRound(s, 'B')
  const p = run(['next', '--state', s.state]).output
  await runRealProbe(s, p)
  assert.deepEqual(stepArgv(p.probe.steps, 'probe-cli.mjs', 'next'), ['next', '--state', s.state])
  assert.deepEqual(stepArgv(p.probe.steps, 'probe-cli.mjs', 'ingest'), ['ingest', '--state', s.state, '--call', '<call_id>', '--result', '<file>'])
  // 上限で止まったときの config と、確認が同意しないときの証拠不足の停止も同じ引用で出る
  assert.equal(probeCli('config', '--state', s.state, '--max-agents-total', '1').code, 0)
  assert.equal((await drive(s.state, agents('refuted', '前提 P'), { out: s.dir })).stop.stop, 'limit')
  const lim = run(['next', '--state', s.state]).output
  assert.equal(lim.probe.phase, 'limit')
  assert.equal(probeCli(...stepArgv(lim.probe.steps, 'probe-cli.mjs', 'config')).code, 0)
  const disagree = { ...agents('refuted', '前提 P'), confirm: () => ({ verdict: 'disagree', quote: TEST_LINE, reason: '導けない' }) }
  assert.equal((await drive(s.state, disagree, { out: s.dir })).stop.stop, 'complete')
  const retry = run(['next', '--state', s.state]).output
  assert.equal(retry.probe.phase, 'retry')
  assert.deepEqual(stepArgv(retry.probe.steps, 'loom-cli.mjs', 'record-hand'), ['record-hand', '--state', s.state, '--insufficient-evidence'])
  await runRealProbe(s, retry)
  assert.equal((await drive(s.state, agents('refuted', '前提 P'), { out: s.dir })).stop.stop, 'complete')
  const done = run(['next', '--state', s.state]).output
  assert.equal(done.probe.phase, 'complete')
  const rec = run(stepArgv(done.probe.steps, 'loom-cli.mjs', 'record-hand'))
  assert.equal(rec.code, 0, JSON.stringify(rec))
})
