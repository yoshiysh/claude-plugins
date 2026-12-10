// #330: 実験の mode（design の status の experiments を、実行役 1 体が束ねて動かし、out/verify/experiments.json に書く）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { addExperimentItems, addReproFindings, newLedger, reproTodo } from './verify-core.mjs'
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
  const launched = []
  const r = await s.drive({
    repro: ({ task, inputs, writeEvidence }) => {
      assert.equal(inputs.finding.origin, 'experiment')
      assert.ok(inputs.experiment_dir.includes(path.join('verify', 'experiment')), 'プロトタイプは stateDir の下')
      assert.ok(!inputs.experiment_dir.startsWith(s.repo))
      if (task.id === 'experiment:Q3#1') return { finding_id: task.id, status: 'undecided', option: '', observed: '', command: '', summary: '好みが決め手で動かして決まらない', cleanup_done: true, evidence: [], notes: '' }
      return decided(task, '使える', writeEvidence)
    },
  }, { log: launched })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(r.steps.filter((x) => x.call).length >= 1, true)
  const rs = results(s).results
  assert.deepEqual(rs.map((x) => [x.id, x.status, x.option]), [['Q2#1', 'decided', '使える'], ['Q3#1', 'undecided', null]])
  assert.equal(rs[0].evidence.length, 1)
  assert.equal(readContract(s.state, KIND.VERIFY_STATUS).mode, 'experiment')
  assert.equal(launched.length, 1, '問いが 2 つでも実行役は 1 体')
  // 実験の項目は status の repro・symptom の行に混ざらない
  assert.deepEqual(readContract(s.state, KIND.VERIFY_STATUS).repro, [])
})

test('実行役の結果の検査: 登録外の選択肢・証拠の無い decided・undecided に option を付けた結果は、それぞれの理由で落とし、試行の上限で needs_input（attempts:）になる', async (t) => {
  const bads = [
    ['選択肢', (task, w) => decided(task, '登録に無い選択肢', w)],
    ['証拠', (task, w) => ({ ...decided(task, '使える', w), evidence: [] })],
    ['undecided', (task, w) => ({ ...decided(task, '使える', w), status: 'undecided', option: '使える' })],
  ]
  for (const [word, make] of bads) {
    const s = expRun(t, { experiments: [EXPS[0]] })
    const r = await s.drive({ repro: ({ task, writeEvidence }) => make(task, writeEvidence) })
    assert.equal(r.stop.stop, 'needs_input', `${word}: ${JSON.stringify(r.stop)}`)
    assert.ok(r.stop.questions.some((q) => q.id === 'attempts:experiment:Q2#1'), word)
    assert.equal(results(s).results.length, 0, `${word}: 拒んだ結果は契約に出ない`)
    const why = readContract(s.state, KIND.VERIFY_STATUS).events.filter((e) => e.kind === 'rejected_output').map((e) => e.text)
    assert.ok(why.length >= 1 && why.every((x) => x.includes(word)), `${word}: ${JSON.stringify(why)}`)
  }
})

// mode の隔離は reproTodo（どの項目を今の段が流すか）で直接照らす。実験・症状・振る舞いの 3 種の項目を 1 つの台帳に置く。
test('mode の隔離: 実験の項目は experiment のときだけ流れ、他の mode の項目は experiment のときに流れない（逆向きも）', () => {
  const L = newLedger({ mode: 'full', repo: '/r' })
  addExperimentItems(L, [EXPS[0]])
  addReproFindings(L, [{ id: 'F1', claim: '空入力で落ちる', evidence_level: 2, claim_kind: 'behavior', paths: ['src/app.mjs'] }])
  const todo = (mode) => { L.mode = mode; return reproTodo(L).map((f) => f.id) }
  assert.deepEqual(todo('experiment'), ['experiment:Q2#1'])
  for (const m of ['full', 'repro', 'before']) assert.ok(!todo(m).includes('experiment:Q2#1'), m)
  assert.deepEqual(todo('repro'), ['F1'])
  assert.ok(!todo('experiment').includes('F1'))
})

test('mode full の台帳は、実験の項目を待ちに数えず repro の段へ進まない', (t) => {
  const s = expRun(t, { experiments: [EXPS[0]] })
  const f = cli('full', '--state', s.state)
  assert.equal(f.code, 0, f.error)
  const st = cli('status', '--state', s.state)
  assert.equal(st.unseen.some((u) => String(u.what).includes('experiment:')), false, JSON.stringify(st.unseen))
  assert.notEqual(cli('next', '--state', s.state).step, 'repro')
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

test('design で閉じた前の周の問い（結果の無い項目）は、次の experiment で待ちから外れ、実行役の束に入らない（verify の実際のキュー）', async (t) => {
  const s = expRun(t) // Q2#1・Q3#1 を待ちに入れ、まだ動かさない
  assert.equal(s.r.code, 0, s.r.error)
  putContract(s.state, 'design', 'status.json', designStatus([{ id: 'Q5#2', question: '次の周か', observation: 'o', outcomes: OUTCOMES }])) // design が入れ直しで Q2・Q3 を閉じ、Q5#2 が出た
  const x = cli('experiment', '--state', s.state)
  assert.equal(x.code, 0, x.error)
  const seen = []
  const r = await s.drive({ repro: ({ task, writeEvidence }) => { seen.push(task.id); return decided(task, '使える', writeEvidence) } })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen, ['experiment:Q5#2'], '前の周の Q2#1・Q3#1 は流れない')
  assert.deepEqual(results(s).results.map((q) => q.id), ['Q5#2'])
})

test('結果のある前の周の項目は待ちから外れず、結果の行として契約に残る（design は閉じた id として飛ばす）', async (t) => {
  const s = expRun(t, { experiments: [EXPS[0]] })
  await s.drive({ repro: ({ task, writeEvidence }) => decided(task, '使える', writeEvidence) })
  putContract(s.state, 'design', 'status.json', designStatus([{ id: 'Q5#2', question: '次の周か', observation: 'o', outcomes: OUTCOMES }]))
  assert.equal(cli('experiment', '--state', s.state).code, 0)
  await s.drive({ repro: ({ task, writeEvidence }) => decided(task, '使える', writeEvidence) })
  assert.deepEqual(results(s).results.map((q) => q.id).sort(), ['Q2#1', 'Q5#2'])
})
