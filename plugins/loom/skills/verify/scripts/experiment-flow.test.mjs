// #330: 実験の mode（design の status の experiments を、実行役 1 体が束ねて動かし、out/verify/experiments.json に書く）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, putContract, setup } from './test-harness.mjs'

const OUTCOMES = [{ option: '使える', observed: '終了状態 0' }, { option: '使えない', observed: 'ReferenceError' }]
const EXPS = [
  { id: 'Q2#1', question: 'fetch を使えるか', observation: 'node -e で fetch を呼ぶ', outcomes: OUTCOMES },
  { id: 'Q3#1', question: 'esm で書けるか', observation: 'import を動かす', outcomes: OUTCOMES },
]
const designStatus = (experiments) => ({
  schema: 1, cycle: 1, stopped: { stop: 'needs_input', reasons: ['質問'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [], experiments, experiment_answers: [],
})
function expRun(t, { mode = 'experiment', experiments = EXPS } = {}) {
  const s = setup(t, { init: false })
  putContract(s.state, 'design', 'status.json', designStatus(experiments))
  s.r = cli('init', '--state', s.state, '--repo', s.repo, '--mode', mode)
  return s
}
const results = (s) => readContract(s.state, KIND.EXPERIMENT_RESULTS)
const decided = (task, option, writeEvidence) => {
  writeEvidence(`x-${task.id.replace(/\W/g, '_')}.log`, 'ok\n')
  return { finding_id: task.id, status: 'decided', option, observed: '終了状態 0 だった', command: 'node -e "fetch"', summary: '動いた', cleanup_done: true, evidence: [{ path: `evidence/x-${task.id.replace(/\W/g, '_')}.log`, description: '出力' }], notes: '' }
}

test('experiment mode: 問いごとの項目を実行役 1 体が束ねて動かし、結果が experiments.json に書かれる（decided と undecided）', async (t) => {
  const s = expRun(t)
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(s.r.repro_queued, 2)
  let workers = 0
  const r = await s.drive({
    repro: ({ task, inputs, writeEvidence }) => {
      assert.equal(inputs.finding.origin, 'experiment')
      assert.ok(inputs.experiment_dir.includes(path.join('verify', 'experiment')), 'プロトタイプは stateDir の下')
      assert.ok(!inputs.experiment_dir.startsWith(s.repo))
      if (task.id === 'experiment:Q3#1') return { finding_id: task.id, status: 'undecided', option: '', observed: '', command: '', summary: '好みが決め手で動かして決まらない', cleanup_done: true, evidence: [], notes: '' }
      workers += 1
      return decided(task, '使える', writeEvidence)
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(r.steps.filter((x) => x.call).length >= 1, true)
  const rs = results(s).results
  assert.deepEqual(rs.map((x) => [x.id, x.status, x.option]), [['Q2#1', 'decided', '使える'], ['Q3#1', 'undecided', null]])
  assert.equal(rs[0].evidence.length, 1)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).mode, 'experiment')
  assert.equal(workers, 1)
  // 実験の項目は status の repro・symptom の行に混ざらない
  assert.deepEqual(readContract(s.state, KIND.VERIFY_STATUS).repro, [])
})

test('実行役の結果の検査: 登録外の選択肢・証拠の無い decided・undecided に option を付けた結果は落とし、試行の上限で needs_input（attempts:）になる', async (t) => {
  const s = expRun(t, { experiments: [EXPS[0]] })
  const seen = []
  const r = await s.drive({
    repro: ({ task, writeEvidence }) => {
      const bad = [
        { ...decided(task, '登録に無い選択肢', writeEvidence) },
        { ...decided(task, '使える', writeEvidence), evidence: [] },
        { ...decided(task, '使える', writeEvidence), status: 'undecided', option: '使える' },
      ][Math.min(seen.length, 2)]
      seen.push(1)
      return bad
    },
  })
  assert.equal(r.stop.stop, 'needs_input', JSON.stringify(r.stop))
  assert.ok(r.stop.questions.some((q) => q.id === 'attempts:experiment:Q2#1'))
  assert.equal(results(s).results.length, 0, '拒んだ結果は契約に出ない')
})

test('mode の隔離: 実験の項目は full・repro・before では対象にならず、experiment 以外の項目は experiment では対象にならない', async (t) => {
  const s = expRun(t, { experiments: [EXPS[0]] })
  const f = cli('full', '--state', s.state); assert.equal(f.code, 0, f.error)
  assert.equal(cli('status', '--state', s.state).unseen.some((u) => u.what.startsWith('experiment:')), false, 'full は実験の項目を待ちに数えない')
  assert.notEqual(cli('next', '--state', s.state).step, 'repro', 'full は実験の項目を流さない')
})

test('mode の隔離（逆）: experiment では、他の指摘の項目（repro の振る舞い）は対象にならない', (t) => {
  const s = expRun(t, { experiments: [EXPS[0]] })
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(cli('status', '--state', s.state).unseen.filter((u) => !u.what.startsWith('experiment:') && u.why.includes('再現')).length, 0)
  assert.equal(cli('next', '--state', s.state).step, 'repro')
})

test('experiment コマンドは今ある台帳に問いを足し、init の mode は experiment を受ける。design の status が無ければ項目は 0', (t) => {
  const s = setup(t, { init: false })
  const r = cli('init', '--state', s.state, '--repo', s.repo, '--mode', 'experiment')
  assert.equal(r.code, 0, r.error)
  assert.equal(r.repro_queued, 0)
  putContract(s.state, 'design', 'status.json', designStatus(EXPS))
  const x = cli('experiment', '--state', s.state)
  assert.equal(x.queued, 2)
  assert.equal(cli('experiment', '--state', s.state).queued, 0, '同じ問いを二重に足さない')
})

test('workflow の prompt: experiment の指示（まず動かして決まるかを判断し、決まらなければ undecided）と実験の結果の形を持つ', () => {
  const src = readFileSync(new URL('../../../workflows/verify-run.js', import.meta.url), 'utf8')
  for (const w of ['"experiment"', 'undecided', 'inputs.experiment_dir', '実験の結果の形（origin が experiment の担当）']) assert.ok(src.includes(w), w)
})
