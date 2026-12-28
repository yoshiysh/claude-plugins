// loom の prd・spec の手 1 の確定の条件。record-hand と、next の自動確定の両方が同じ条件で拒み、同じ条件で受ける。
// 期待値は設計から導く: 段の設計のスキルの全てが、この手の間に complete になって今も complete で、plan がその段のもので、
// 裁定と流れが今の決定を、流れが今の裁定を読んでいる。どれかが欠ければ手 1 は開いたままで、正しく流し直せば確定する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readSelfRun } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { DOC_KEYS, putDocDesign } from './helpers/doc-design.mjs'
import { initSettle, recountFlow, runDesign, runFlow, runFlowToNeedsInput, runSettle, runTriage } from './helpers/doc-stage-cli.mjs'
import { completeHand, expandTodo, handArgs, run, setup } from './helpers/loom-run.mjs'

const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
const next = (s) => ok(run(['next', '--state', s.state]))
const at = (h) => [h.stage, h.entry, h.round, h.hand]
const settledHand1 = (s, stage) => readSelfRun(s.state, 'loom').run.rows.filter((r) => r.kind === 'settle' && r.stage === stage && /:hand1/.test(r.subject)).length

// 文書の段を 1 つだけ持つ run（もう片方は既存の文書を使う）と、その段の手 1。
const OTHER = { prd: 'spec', spec: 'prd' }
function begin(t, stage) {
  const s = setup(t, { skips: [OTHER[stage]] })
  const h = next(s)
  assert.deepEqual(at(h), [stage, 1, 1, 1])
  return { s, h }
}
// 段の triage と、段の設計の全てを本物の CLI で流す。
const optsOf = (s, stage, values) => ({ ...(values ? { values } : {}), ...(stage === 'spec' ? { fixed: { [DOC_KEYS.prd]: s.prd } } : {}) })
const triageOf = (s, stage, values) => runTriage(s, stage, optsOf(s, stage, values))
const designOf = (s, stage, values) => runDesign(s, stage, optsOf(s, stage, values))
const NEW_DECISION = ['決定を変える']

// 手を進め、check の手で段 layer の欠陥を出し、次の next を返す。
function failAt(s, h, stage, layer) {
  let x = h
  while (!(x.stage === stage && x.hand === 2 && x.method === 'llm')) { completeHand(s, x); x = next(s) }
  const quote = { prd: 'PRD-1: 足し算ができる', spec: 'SPEC-1: add(1, 2) === 3' }[layer]
  completeHand(s, x, { findings: [{ id: 'F1', layer, severity: 'block', claim: '欠陥', path: s[layer], quote }] })
  return next(s)
}

// 手 1 を開いたまま、確定できない状態を作る。返すのは開いている手 1。
const REFUSED = {
  '何も流していない（既存の文書だけが在る）': { stages: ['prd', 'spec'], make: (s, h) => h },
  '別の段の plan': {
    stages: ['prd', 'spec'],
    make: (s, h) => {
      designOf(s, 'spec')
      // spec の手では、flow まで complete にした後に triage と settle を prd の plan で流し直す。違うのは plan の段だけになる。
      if (h.stage === 'spec') designOf(s, 'prd')
      return h
    },
  },
  '周 2 で、周 1 の契約だけが在る': {
    stages: ['prd', 'spec'],
    make: (s, h) => {
      const again = failAt(s, h, h.stage, h.stage)
      assert.deepEqual(at(again), [h.stage, 1, 2, 1])
      return again
    },
  },
  '入り直しで、前の入りの契約だけが在る': {
    stages: ['prd', 'spec'],
    make: (s, h) => {
      const again = failAt(s, h, 'test', h.stage)
      assert.deepEqual(at(again), [h.stage, 2, 1, 1])
      return again
    },
  },
  '--cancel の後の新しい run で、前の run の契約だけが在る': {
    stages: ['prd', 'spec'],
    make: (s, h) => {
      putDocDesign(s.state, h.stage)
      ok(run(['record-hand', '--state', s.state, '--cancel']))
      ok(expandTodo(s, [OTHER[h.stage]]))
      const again = next(s)
      assert.deepEqual(at(again), [h.stage, 1, 1, 1])
      assert.notEqual(again.run_id, h.run_id)
      return again
    },
  },
  '同じ手の中で triage だけを流し直した': {
    stages: ['prd', 'spec'],
    make: (s, h) => { designOf(s, h.stage); triageOf(s, h.stage, NEW_DECISION); return h },
  },
  'settle が流し直しの途中': {
    stages: ['prd', 'spec'],
    make: (s, h) => { designOf(s, h.stage); initSettle(s); return h },
  },
  'triage と settle を流し直したが、flow が前の決定を読んだまま': {
    stages: ['spec'],
    make: (s, h) => { designOf(s, 'spec'); triageOf(s, 'spec', NEW_DECISION); runSettle(s); return h },
  },
  'settle の後の flow の再計数が無い': {
    stages: ['spec'],
    make: (s, h) => { triageOf(s, 'spec'); runFlow(s); runSettle(s); return h },
  },
}

// 確定の 2 つの口。confirm は手 1 の後の手へ進んだことまでを見る。
const VIA = {
  'record-hand': {
    refuse: (s, h) => assert.equal(run(handArgs(s, h)).code, 2, 'record-hand が手 1 を受けた'),
    confirm: (s, h) => { ok(run(handArgs(s, h))); assert.deepEqual(at(next(s)), [h.stage, h.entry, h.round, 2]) },
  },
  'next の自動確定': {
    refuse: (s, h) => { const n = next(s); assert.deepEqual([...at(n), n.subject], [...at(h), h.subject]) },
    confirm: (s, h) => assert.deepEqual(at(next(s)), [h.stage, h.entry, h.round, 2]),
  },
}

for (const [name, { stages, make }] of Object.entries(REFUSED)) {
  for (const stage of stages) {
    for (const [via, { refuse, confirm }] of Object.entries(VIA)) {
      test(`${stage} の手 1 を確定しない（${via}）: ${name}`, (t) => {
        const { s, h: first } = begin(t, stage)
        const h = make(s, first)
        const before = settledHand1(s, stage)
        refuse(s, h)
        assert.equal(settledHand1(s, stage), before, '手 1 の確定の行が増えた')
        // 対照: 同じ手の中で正しく流し直せば、同じ口が受ける。
        designOf(s, stage)
        confirm(s, h)
        assert.equal(settledHand1(s, stage), before + 1)
      })
    }
  }
}

for (const [via, { confirm }] of Object.entries(VIA)) {
  test(`同じ手の中で flow が complete の後に needs_input になり、init からやり直して complete になった run は手 1 を確定できる（${via}）`, (t) => {
    const { s, h } = begin(t, 'spec')
    designOf(s, 'spec')
    triageOf(s, 'spec', NEW_DECISION)
    runFlowToNeedsInput(s)
    runFlow(s)
    runSettle(s)
    recountFlow(s)
    confirm(s, h)
  })
}

for (const stage of ['prd', 'spec']) {
  test(`${stage} の手 1・手 2 は --target-files を受けない`, (t) => {
    const { s, h } = begin(t, stage)
    putDocDesign(s.state, stage)
    const extra = ['--target-files', JSON.stringify([s.designFile])]
    for (const x of [h, null]) {
      const hand = x ?? next(s)
      const r = run([...handArgs(s, hand), ...extra])
      assert.equal(r.code, 2, `手 ${hand.hand} が --target-files を受けた`)
      assert.match(r.output.error, /--target-files/)
      ok(run(handArgs(s, hand)))
    }
  })
}

test('single-hand は spec の手 1 を、record が受ける状態になるまで記録待ちと返さない', (t) => {
  const s = setup(t, { skips: ['prd'] })
  const single = (sub, ...args) => run(['single-hand', sub, '--state', s.state, ...args])
  const { session } = ok(single('begin', '--actor', 'writer'))
  const state = () => ok(single('resume', '--session', session)).state
  const record = () => single('record', '--session', session, '--actor', 'writer')
  triageOf(s, 'spec')
  runFlow(s)
  runSettle(s)
  assert.equal(state(), 'begun')
  assert.equal(record().code, 2)
  recountFlow(s)
  assert.equal(state(), 'awaiting_record')
  ok(record())
})
