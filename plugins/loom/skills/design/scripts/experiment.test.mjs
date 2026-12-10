// #330: 実験で決まる問い。問いの種類（value・experiment）の静的な照合、experiment コマンド（verify の結果を根拠つきの答えにする）、
// answer --replace（利用者が答えを入れ直す）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract, readLog } from '../../ledger/scripts/api.mjs'
import { C } from './design-core.mjs'
import { cli, defaultArch, defaultSpec, putExperimentResults, setup } from './test-harness.mjs'

const EXP = {
  id: 'Q2', kind: 'experiment', question: '起動に Node 20 の fetch を使えるか', options: ['使える', '使えない'],
  observation: 'node -e で fetch を呼んで終了状態を見る', why_by_run: '動かせば真偽が分かる事実',
  outcomes: [{ option: '使える', observed: '終了状態 0' }, { option: '使えない', observed: 'ReferenceError' }],
}
const VAL = { id: 'Q1', kind: 'value', question: '終了コードの拡張を許すか', why_value_judgment: '利用者判断', options: ['はい', 'いいえ'] }
const ev = [{ path: 'evidence/q2.log', description: '動かした出力' }]

const problems = (q) => {
  const a = { ...defaultArch({}), questions: [q] }
  return C.checkArch(a, { coverIds: ['AC1', 'D1'], inputs: [] }).filter((x) => x.includes('質問'))
}

test('問いの種類は閉じている: kind が無い・集合の外、種類に無い欄、outcomes と options の食い違いを静的に落とす', () => {
  assert.deepEqual(problems(VAL), [])
  assert.deepEqual(problems(EXP), [])
  assert.ok(problems({ ...VAL, kind: undefined }).some((x) => x.includes('kind')))
  assert.ok(problems({ ...VAL, kind: 'guess' }).some((x) => x.includes('kind')))
  assert.ok(problems({ ...VAL, why_value_judgment: '' }).some((x) => x.includes('価値判断の理由')))
  assert.ok(problems({ ...VAL, observation: '動かす' }).some((x) => x.includes('実験の欄')))
  // 価値判断の理由を持つ experiment は、価値判断を実験に回す誤りとして落とす
  assert.ok(problems({ ...EXP, why_value_judgment: '好み' }).some((x) => x.includes('価値判断は実験で決めない')))
  assert.ok(problems({ ...EXP, outcomes: [{ option: '使える', observed: 'x' }] }).some((x) => x.includes('1 対 1')))
  assert.ok(problems({ ...EXP, outcomes: [{ option: '使える', observed: 'x' }, { option: '別の選択肢', observed: 'y' }] }).some((x) => x.includes('1 対 1')))
  assert.ok(problems({ ...EXP, outcomes: undefined }).some((x) => x.includes('outcomes')))
  assert.ok(problems({ ...EXP, observation: '' }).some((x) => x.includes('観測')))
  assert.ok(problems({ ...EXP, options: ['使える'], outcomes: [{ option: '使える', observed: 'x' }] }).some((x) => x.includes('2 件未満')))
})

async function stopWith(t, questions) {
  const s = setup(t)
  assert.equal(s.r.code, 0)
  const r = await s.drive({ arch: ({ inputs }) => ({ ...defaultArch(inputs), questions }) })
  return { s, r }
}

test('experiment の問いは status の experiments に出て、verify の結果で根拠つきの答えになり、判断ログと experiment_answers に残る。呼び直すと設計へ進む', async (t) => {
  const { s, r } = await stopWith(t, [VAL, EXP])
  assert.equal(r.stop.stop, 'needs_input')
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(st.experiments.map((e) => e.id.split('#')[0]), ['Q2'])
  assert.deepEqual(st.experiments[0].outcomes, EXP.outcomes)
  const qid = st.experiments[0].id

  putExperimentResults(s.state, [{ id: qid, status: 'decided', option: '使える', observed: '終了状態 0 だった', summary: '動いた', evidence: ev }])
  const x = cli('experiment', '--state', s.state)
  assert.equal(x.code, 0, x.error)
  assert.deepEqual(x.applied, [qid])

  const after = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(after.experiments, [])
  assert.deepEqual(after.experiment_answers, [{ id: qid, question: EXP.question, answer: '使える', observed: '終了状態 0 だった', evidence: ev }])
  // 価値の問いは残り、needs_input のまま利用者に返る
  assert.ok(after.questions.some((q) => q.id.startsWith('Q1#')))
  assert.ok(!after.questions.some((q) => q.id === qid))
  const log = readLog(s.state)
  assert.ok(log.some((row) => row.kind === 'answer' && row.decision.includes('experiment') && row.decision.includes(qid) && row.decision.includes('使える') && row.decision.includes('evidence/q2.log')))

  // 価値の問いに答えると、実験の答えが spec の入力に届いて完了する
  const q1 = after.questions.find((q) => q.id.startsWith('Q1#')).id
  assert.equal(cli('answer', '--state', s.state, '--id', q1, '--text', 'いいえ').code, 0)
  let saw = false
  const done = await s.drive({ spec: ({ inputs }) => { if ((inputs.answers || []).some((a) => a.target === qid && a.by === 'experiment')) saw = true; return defaultSpec(inputs) } })
  assert.equal(done.stop.stop, 'complete')
  assert.equal(saw, true)
})

test('undecided の問いは experiments から外れ、利用者への問いのまま needs_input に残る', async (t) => {
  const { s } = await stopWith(t, [EXP])
  const qid = readContract(s.state, KIND.DESIGN_STATUS).experiments[0].id
  putExperimentResults(s.state, [{ id: qid, status: 'undecided', option: null, observed: '', summary: '好みが決め手で動かして決まらない', evidence: [] }])
  const x = cli('experiment', '--state', s.state)
  assert.equal(x.code, 0, x.error)
  assert.deepEqual(x.undecided, [qid])
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(st.experiments, [])
  assert.deepEqual(st.experiment_answers, [])
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input')
  assert.ok(n.questions.some((q) => q.id === qid))
})

test('価値の問い・登録外の選択肢・証拠の無い答え・知らない id には、実験の答えを付けない', async (t) => {
  const { s } = await stopWith(t, [VAL, EXP])
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  const exp = st.experiments[0].id
  const val = st.questions.find((q) => q.id.startsWith('Q1#')).id
  for (const bad of [
    [{ id: val, status: 'decided', option: 'はい', observed: 'x', summary: 's', evidence: ev }],
    [{ id: exp, status: 'decided', option: '登録に無い', observed: 'x', summary: 's', evidence: ev }],
    [{ id: exp, status: 'decided', option: '使える', observed: 'x', summary: 's', evidence: [] }],
    [{ id: 'Q9#1', status: 'decided', option: '使える', observed: 'x', summary: 's', evidence: ev }],
  ]) {
    putExperimentResults(s.state, bad)
    const x = cli('experiment', '--state', s.state)
    assert.equal(x.code, 2, JSON.stringify(bad))
    const now = readContract(s.state, KIND.DESIGN_STATUS)
    assert.deepEqual(now.experiment_answers, [])
    assert.equal(now.experiments.length, 1, '拒んだ結果は台帳を変えない')
  }
})

test('answer --replace: 実験の答えを入れ直すと通常の答えになり experiment_answers から消え、方式設計が差し戻されて周が進む。--replace が無ければ答え済みの id は拒む', async (t) => {
  const { s } = await stopWith(t, [EXP])
  const qid = readContract(s.state, KIND.DESIGN_STATUS).experiments[0].id
  putExperimentResults(s.state, [{ id: qid, status: 'decided', option: '使える', observed: 'o', summary: 's', evidence: ev }])
  assert.equal(cli('experiment', '--state', s.state).code, 0)

  assert.equal(cli('answer', '--state', s.state, '--id', qid, '--text', '使えない').code, 2, '--replace が無いと答え済みは拒む')
  const bad = cli('answer', '--state', s.state, '--id', 'Q9#1', '--text', 'x', '--replace', 'true')
  assert.equal(bad.code, 2)

  const r = cli('answer', '--state', s.state, '--id', qid, '--text', '使えない', '--replace', 'true')
  assert.equal(r.code, 0, r.error)
  assert.equal(r.arch, true)
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(st.experiment_answers, [])
  assert.ok(st.unseen.some((u) => u.what === 'arch'), '方式設計が差し戻された')
  assert.equal(readContract(s.state, KIND.DESIGN), null)
  const log = readLog(s.state)
  assert.ok(log.some((row) => row.kind === 'answer' && row.decision.includes('入れ直し') && row.decision.includes(qid)))
  // 差し戻した方式設計は、入れ直した答えを入力に受ける。新しい周の問いの id は古い周の答えに結ばれない
  let saw = null
  await s.drive({ arch: ({ inputs }) => { saw = (inputs.answers || []).find((a) => a.target === qid); return defaultArch(inputs) } })
  assert.equal(saw.text, '使えない')
  assert.equal(saw.by, undefined)
})

test('判断ログの 200 字切りでも、実験の答えと根拠の path は残り、削れるのは長い問いの後ろ', async (t) => {
  const long = { ...EXP, question: `${'とても長い問い'.repeat(40)}か` }
  const { s } = await stopWith(t, [long])
  const qid = readContract(s.state, KIND.DESIGN_STATUS).experiments[0].id
  const many = [1, 2, 3, 4, 5, 6].map((i) => ({ path: `evidence/a-long-directory-name/trial-number-${i}.log`, description: 'd' }))
  putExperimentResults(s.state, [{ id: qid, status: 'decided', option: '使える', observed: 'o', summary: 's', evidence: many }])
  assert.equal(cli('experiment', '--state', s.state).code, 0)
  const row = readLog(s.state).find((x) => x.kind === 'answer' && x.decision.startsWith('experiment'))
  assert.ok([...row.decision].length <= 200)
  assert.ok(row.decision.includes(`→ 使える`) && row.decision.includes('evidence/a-long-directory-name/trial-number-1.log') && row.decision.includes('ほか'), row.decision)
})

test('--replace の後、前の周の答えの無い問い（value・experiment）は開いたまま残らず、新しい周が出し直す', async (t) => {
  const { s } = await stopWith(t, [VAL, EXP, { ...EXP, id: 'Q3', question: '別の事実か' }])
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  const [q2, q3] = st.experiments.map((e) => e.id)
  putExperimentResults(s.state, [{ id: q2, status: 'decided', option: '使える', observed: 'o', summary: 's', evidence: ev }])
  assert.equal(cli('experiment', '--state', s.state).code, 0)
  // Q3 は動かしていないので開いている。Q2 を入れ直すと方式設計が差し戻され、前の周の Q1#1・Q3#1 は閉じる
  assert.equal(cli('answer', '--state', s.state, '--id', q2, '--text', '使えない', '--replace', 'true').code, 0)
  const now = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(now.experiments, [])
  assert.deepEqual(now.questions.map((q) => q.id), [])
})

test('答え済みの問いを方式設計が出し直したら受けない（新しい実験が利用者の入れ直しを上書きしない）', async (t) => {
  const { s } = await stopWith(t, [EXP])
  const qid = readContract(s.state, KIND.DESIGN_STATUS).experiments[0].id
  putExperimentResults(s.state, [{ id: qid, status: 'decided', option: '使える', observed: 'o', summary: 's', evidence: ev }])
  assert.equal(cli('experiment', '--state', s.state).code, 0)
  assert.equal(cli('answer', '--state', s.state, '--id', qid, '--text', '使えない', '--replace', 'true').code, 0)
  const seen = []
  await s.drive({ arch: ({ inputs }) => {
    seen.push((inputs.answers || []).find((a) => a.target === qid))
    return { ...defaultArch(inputs), questions: [{ ...EXP, id: 'Q9' }] } // 同じ文面を出し直す
  } })
  assert.equal(seen[0].question, EXP.question, '答えた問いの文面を arch の入力に渡す')
  const st = readContract(s.state, KIND.DESIGN_STATUS)
  assert.deepEqual(st.experiments, [], '出し直した問いは台帳に入らない')
  assert.deepEqual(st.experiment_answers, [])
})
