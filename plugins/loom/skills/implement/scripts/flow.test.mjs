import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { boundariesFor, cli, designFixture, setup, sha16, testStatusFixture, writeResult } from './test-harness.mjs'

test('init: DESIGN 契約が無い、または code 単位の TEST_STATUS が未完了なら拒否する', (t) => {
  assert.equal(setup(t, { design: null }).r.code, 2)
  assert.equal(setup(t, { testStatus: null }).r.code, 2)
})

test('通し: 依存順（U1 → U2）で同じ波のまま順次実装し out/implement/status.json を出力する', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)

  const order = []
  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      order.push(task.id)
      for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })

  assert.equal(r.stop.stop, 'complete')
  assert.deepEqual(order, ['U1', 'U2'])
  const st = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.equal(st.units.find((u) => u.id === 'U1').impl_for, 'h-u1-v1')
  assert.equal(st.units.find((u) => u.id === 'U2').impl_for, 'h-u2-v1')
})

test('next: 全単位が実装済みでも設計の契約が無ければ blocked で止まり、契約が戻れば続けられる。開いている呼び出しは契約が無くても同じものを返す', async (t) => {
  const s = setup(t)
  assert.equal((await s.drive()).stop.stop, 'complete')
  const file = path.join(s.state, 'out/design/design.json')
  const next = () => cli('next', '--state', s.state)

  rmSync(file)
  const b = next()
  assert.deepEqual([b.stop, b.cause], ['blocked', 'input'], JSON.stringify(b))
  assert.match(b.reasons[0], /out\/design\/design\.json/)
  assert.equal(readContract(s.state, KIND.IMPLEMENT_STATUS).stopped.stop, 'blocked')

  s.putDesign(s.design)
  assert.equal(next().stop, 'complete')

  assert.equal(cli('rework', '--state', s.state, '--unit', 'U2', '--cause', '欠陥').code, 0)
  rmSync(file)
  assert.equal(next().stop, 'blocked')
  s.putDesign(s.design)
  const open = next()
  assert.equal(open.step, 'implement', JSON.stringify(open))
  rmSync(file)
  assert.equal(next().call_id, open.call_id)
  s.putDesign(s.design)
  assert.equal((await s.drive()).stop.stop, 'complete')
})

test('テストファイルの変更を拒否する（outsideChanges と tests_hash の二重防御）', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      writeRepo('src/a.mjs', '// impl U1\n')
      // テスト担当が書いたテストファイルを勝手に書き換える
      writeRepo('src/a.test.mjs', '// tampered test\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'tampered', unresolved: [] }
    },
  })

  assert.equal(r.stop.stop, 'blocked')
  assert.equal(r.stop.cause, 'test')
  const st = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.ok(st.events.some((e) => e.kind === 'write_outside' && e.text.includes('src/a.test.mjs')))
  assert.ok(st.events.some((e) => e.kind === 'rejected_output' && e.text.includes('テストのファイル src/a.test.mjs')))
  assert.equal(st.units.find((u) => u.id === 'U1').impl_for, null)
})

test('受け持ち外のファイル変更（他単位のファイル）を拒否する', async (t) => {
  const s = setup(t, {
    repoFiles: { 'src/a.test.mjs': '// test U1\n', 'src/b.test.mjs': '// test U2\n', 'src/b.mjs': '// original b\n' },
  })
  assert.equal(s.r.code, 0)

  // 一度全単位を完了させてから U1 だけ rework し、U1 の波で他単位 U2 の src/b.mjs を書き換えさせる
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'バグ修正').code, 0)

  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      writeRepo('src/a.mjs', '// fixed U1\n')
      writeRepo('src/b.mjs', '// illegal edit on U2\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'illegal', unresolved: [] }
    },
  })

  assert.equal(r.stop.stop, 'needs_input')
  const st = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.ok(st.events.some((e) => e.kind === 'write_outside' && e.text.includes('src/b.mjs')))
  assert.equal(st.units.find((u) => u.id === 'U1').impl_for, null)
})

test('波開始前のテスト改変を next で blocked (cause: test) 検知し、波中の他単位テスト改変も closeWave で検知・無効化する', async (t) => {
  // 1) 波開始前から U1 のテストが改変されていたケース → next が blocked (cause: test) で止め、元に戻せば再開できる
  const s = setup(t)
  assert.equal(s.r.code, 0)
  s.writeRepo('src/a.test.mjs', '// pre-wave tampered test\n')
  const blk = cli('next', '--state', s.state)
  assert.equal(blk.stop, 'blocked')
  assert.equal(blk.cause, 'test')
  assert.ok(blk.reasons.some((r) => r.includes('src/a.test.mjs')))
  // テストを元に戻すと再開できる
  s.writeRepo('src/a.test.mjs', '// test U1\n')
  assert.equal(cli('next', '--state', s.state).step, 'implement')

  // 2) U1 完了後、U2 の波（rework 後）の最中に U1 のテストが改変されたケース → closeWave が test_modified で U1・U2 を無効化
  const s2 = setup(t)
  assert.equal(s2.r.code, 0)
  assert.equal((await s2.drive({})).stop.stop, 'complete')
  assert.equal(cli('rework', '--state', s2.state, '--unit', 'U2', '--cause', '再実装').code, 0)
  const n2 = cli('next', '--state', s2.state)
  assert.equal(n2.step, 'implement')
  const w2 = n2.args.wave.rows[0]
  const c2 = cli('claim', '--state', s2.state, '--call', n2.call_id, '--worker', w2.id, '--wave', String(n2.args.wave.id), '--model', w2.model, '--effort', w2.effort, '--stage', w2.stage)
  cli('query', '--state', s2.state, '--call', n2.call_id, '--worker', w2.id, '--task', 'U2')
  s2.writeRepo('src/b.mjs', '// impl U2 v2\n')
  writeResult(c2.tasks[0].result_path, { unit_id: 'U2', written: ['src/b.mjs'], notes: 'ok', unresolved: [] })
  assert.equal(cli('submit', '--state', s2.state, '--call', n2.call_id, '--worker', w2.id, '--task', 'U2').ok, true)
  // U2 受理後に波終了前に U1 のテストを改変 → 再 claim で next_wave ではなく halt: true が返り、closeWave で test_modified 検知・U1/U2 無効化
  s2.writeRepo('src/a.test.mjs', '// tampered during wave\n')
  const c2Done = cli('claim', '--state', s2.state, '--call', n2.call_id, '--worker', w2.id, '--wave', String(n2.args.wave.id), '--model', w2.model, '--effort', w2.effort, '--stage', w2.stage)
  assert.equal(c2Done.done, true)
  assert.equal(c2Done.halt, true)
  assert.equal(c2Done.next_wave, undefined)
  const rf = path.join(s2.d, 'w2.json')
  writeFileSync(rf, JSON.stringify({ agents: [{ id: w2.id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s2.state, '--call', n2.call_id, '--result', rf).code, 0)
  const st2 = readContract(s2.state, KIND.IMPLEMENT_STATUS)
  assert.ok(st2.events.some((e) => e.kind === 'test_modified' && e.text.includes('src/a.test.mjs')))
  assert.equal(st2.units.find((u) => u.id === 'U1').impl_for, null)
  assert.equal(st2.units.find((u) => u.id === 'U2').impl_for, null)
})

test('同波内で受理済み実装ファイル削除時の closeWave 無効化', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)
  const n = cli('next', '--state', s.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1')
  s.writeRepo('src/a.mjs', '// impl U1\n')
  writeResult(c.tasks[0].result_path, { unit_id: 'U1', written: ['src/a.mjs'], notes: 'ok', unresolved: [] })
  assert.equal(cli('submit', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1').ok, true)
  rmSync(path.join(s.repo, 'src/a.mjs'))
  const rf = path.join(s.d, 'del-impl.json')
  writeFileSync(rf, JSON.stringify({ agents: [{ id: w.id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n.call_id, '--result', rf).code, 0)
  const st = readContract(s.state, KIND.IMPLEMENT_STATUS)
  assert.equal(st.units.find((u) => u.id === 'U1').impl_for, null)
  assert.ok(st.events.some((e) => e.kind === 'missing_impl' && e.text.includes('src/a.mjs')))
})

test('blocked (cause: failure) の発生と env_tries 戻し、循環依存、design_hash 更新での blocked (cause: test)、doc のみ設計', async (t) => {
  // 1) 空 agents: [] + 環境失敗で blocked (cause: failure) → 再開で env_tries が戻る
  const s = setup(t)
  const n1 = cli('next', '--state', s.state)
  const f1 = path.join(s.d, 'e1.json')
  writeFileSync(f1, JSON.stringify({ agents: [] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n1.call_id, '--result', f1).code, 0)
  const n2 = cli('next', '--state', s.state)
  const w = n2.args.wave.rows[0]
  cli('claim', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--wave', String(n2.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--task', 'U1')
  const f2 = path.join(s.d, 'e2.json')
  writeFileSync(f2, JSON.stringify({ agents: [{ id: w.id, ok: false, error: 'crash' }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n2.call_id, '--result', f2).code, 0)
  const b1 = cli('next', '--state', s.state)
  assert.equal(b1.stop, 'blocked')
  assert.equal(b1.cause, 'failure')
  assert.equal(cli('next', '--state', s.state).step, 'implement')

  // 2) 循環依存は blocked (cause: failure)
  const cyc = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: ['U2'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
        { id: 'U2', kind: 'code', title: 'B', responsibility: 'B', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u2-v1', file: path.join(docsDir, 'U2.md'), rounds: 0 },
      ],
    }),
  })
  assert.equal(cyc.r.code, 0)
  const cn = cli('next', '--state', cyc.state)
  assert.equal(cn.stop, 'blocked')
  assert.equal(cn.cause, 'failure')

  // 3) design_hash 更新後に test が未更新なら blocked (cause: test)
  const s3 = setup(t)
  assert.equal((await s3.drive({})).stop.stop, 'complete')
  const nextDes = designFixture(s3.docsDir, { version: 'design-v2' })
  nextDes.units[0].design_hash = 'h-u1-v2'
  s3.putDesign(nextDes)
  const bt = cli('next', '--state', s3.state)
  assert.equal(bt.stop, 'blocked')
  assert.equal(bt.cause, 'test')

  // 4) doc のみ設計は TEST_STATUS なしでも init〜complete できる
  const docOnly = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'doc', title: 'Doc', responsibility: '説明', paths: ['README.md'], tests: [], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-doc-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
    testStatus: null,
    repoFiles: {},
  })
  assert.equal(docOnly.r.code, 0, docOnly.r.error)
  assert.equal((await docOnly.drive({})).stop.stop, 'complete')
})

test('repo 外パス拒否、test_uses 改変検知、並列 worker の next_wave 重複防止、P.touched/P.submitted、answer/dismiss/config/hint/rework --file/limit', async (t) => {
  // repo 外パス拒否
  const bad = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'doc', title: 'Bad', responsibility: 'Bad', paths: ['../escape.md'], tests: [], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
    testStatus: null,
  })
  assert.equal(bad.r.code, 2)

  // test_uses 改変検知（他単位の paths に属さない共有 helper）
  const tu = setup(t, {
    repoFiles: { 'src/a.test.mjs': '// test U1\n', 'src/helper.mjs': '// helper\n' },
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: ['src/helper.mjs'], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
    testStatus: testStatusFixture({ 'src/a.test.mjs': sha16('// test U1\n') }, {
      units: [{ id: 'U1', design_hash: 'h-u1-v1', tests_for: 'h-u1-v1', tests_hash: [{ path: 'src/a.test.mjs', hash: sha16('// test U1\n') }], rounds: 0 }],
    }),
  })
  assert.equal(tu.r.code, 0)
  const tn = cli('next', '--state', tu.state)
  const tw = tn.args.wave.rows[0]
  const tc = cli('claim', '--state', tu.state, '--call', tn.call_id, '--worker', tw.id, '--wave', String(tn.args.wave.id), '--model', tw.model, '--effort', tw.effort, '--stage', tw.stage)
  cli('query', '--state', tu.state, '--call', tn.call_id, '--worker', tw.id, '--task', 'U1')
  tu.writeRepo('src/a.mjs', '// impl\n')
  tu.writeRepo('src/helper.mjs', '// tampered\n')
  writeResult(tc.tasks[0].result_path, { unit_id: 'U1', written: ['src/a.mjs'], notes: 'bad', unresolved: [] })
  const tsub = cli('submit', '--state', tu.state, '--call', tn.call_id, '--worker', tw.id, '--task', 'U1')
  assert.equal(tsub.ok, false)
  assert.ok(tsub.problems.some((p) => p.includes('src/helper.mjs')))

  // 並列 worker 実行時: 先完了 worker が next_wave を先行発行しない
  const rolesFile = path.join(tu.d, 'tiny-impl-roles.json')
  writeFileSync(rolesFile, JSON.stringify({ implementer: { context_tokens: 100 } }))
  const big = 'x'.repeat(200)
  const par = setup(t, {
    repoFiles: { 'src/a.test.mjs': big, 'src/b.test.mjs': big },
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
        { id: 'U2', kind: 'code', title: 'B', responsibility: 'B', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u2-v1', file: path.join(docsDir, 'U2.md'), rounds: 0 },
      ],
    }),
    testStatus: testStatusFixture({ 'src/a.test.mjs': sha16(big), 'src/b.test.mjs': sha16(big) }),
    args: ['--roles', rolesFile],
  })
  assert.equal(par.r.code, 0)
  const pn = cli('next', '--state', par.state)
  assert.equal(pn.args.wave.rows.length, 2)
  const [w1] = pn.args.wave.rows
  const pc1 = cli('claim', '--state', par.state, '--call', pn.call_id, '--worker', w1.id, '--wave', String(pn.args.wave.id), '--model', w1.model, '--effort', w1.effort, '--stage', w1.stage)
  cli('query', '--state', par.state, '--call', pn.call_id, '--worker', w1.id, '--task', pc1.tasks[0].id)
  const rel = pc1.tasks[0].id === 'U1' ? 'src/a.mjs' : 'src/b.mjs'
  par.writeRepo(rel, '// impl\n')
  writeResult(pc1.tasks[0].result_path, { unit_id: pc1.tasks[0].id, written: [rel], notes: 'ok', unresolved: [] })
  assert.equal(cli('submit', '--state', par.state, '--call', pn.call_id, '--worker', w1.id, '--task', pc1.tasks[0].id).ok, true)
  const pd1 = cli('claim', '--state', par.state, '--call', pn.call_id, '--worker', w1.id, '--wave', String(pn.args.wave.id), '--model', w1.model, '--effort', w1.effort, '--stage', w1.stage)
  assert.equal(pd1.done, true)
  assert.equal(pd1.next_wave, undefined)

  // answer / dismiss / config / hint / rework --file（重複ID・文字列cause）/ limit
  const op = setup(t, { args: ['--max-agents-total', '2', '--max-unit-rounds', '1'] })
  assert.equal(cli('hint', '--state', op.state, '--text', '最小差分で').code, 0)
  assert.equal((await op.drive({})).stop.stop, 'complete')

  const rf = path.join(op.d, 'rework.json')
  writeFileSync(rf, JSON.stringify({ units: ['U1', 'U1'], causes: { U1: '単一文字列の原因' } }))
  const rw = cli('rework', '--state', op.state, '--file', rf)
  assert.equal(rw.code, 0)
  assert.deepEqual(rw.touched, ['U1'])
  assert.equal(readContract(op.state, KIND.IMPLEMENT_STATUS).units.find((u) => u.id === 'U1').rounds, 1)

  assert.equal(cli('config', '--state', op.state, '--max-agents-total', '1').code, 0)
  assert.equal(cli('next', '--state', op.state).stop, 'limit')
  assert.equal(cli('config', '--state', op.state, '--max-agents-total', '5').code, 0)

  assert.equal(cli('rework', '--state', op.state, '--unit', 'U1', '--cause', '追加').code, 0)
  const ni = cli('next', '--state', op.state)
  assert.equal(ni.stop, 'needs_input')
  assert.equal(cli('answer', '--state', op.state, '--id', ni.questions[0].id, '--text', '続行').code, 0)
  assert.equal((await op.drive({})).stop.stop, 'complete')

  assert.equal(cli('rework', '--state', op.state, '--unit', 'U1', '--cause', 'r1').code, 0)
  assert.equal(cli('rework', '--state', op.state, '--unit', 'U1', '--cause', 'r2').code, 0)
  const ni2 = cli('next', '--state', op.state)
  assert.equal(ni2.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', op.state, '--id', ni2.questions[0].id, '--reason', '了解').code, 0)
  assert.equal(cli('next', '--state', op.state).step, 'implement')
})

// 差し戻しの理由の有効期間（references/design.md「処理の流れ」の 5）。書き直しの受理の後に設計かテストが変われば次の担当に渡さず、有効な受理が無いままなら渡す。
const TEST_V1 = '// test U1\n'
const TEST_V2 = '// test U1 v2\n'
const CAUSE = { U1: 'U1 の境界値が誤り', U2: 'U2 の終了状態が誤り' }

// 全単位を実装し終えてから units を差し戻した run。
async function reworkedRun(t, { kind = 'code', units = ['U1'] } = {}) {
  const doc = kind === 'doc'
  const designOf = (docsDir, hash) => {
    const d = designFixture(docsDir, { version: `design-${hash}` })
    d.units[0].design_hash = hash
    if (doc) {
      d.units = [{ ...d.units[0], kind: 'doc', paths: ['README.md'], tests: [] }]
      d.boundaries = boundariesFor(d.units)
    }
    return d
  }
  const s = setup(t, { design: (docsDir) => designOf(docsDir, 'h-u1-v1'), ...(doc ? { testStatus: null, repoFiles: {} } : {}) })
  assert.equal(s.r.code, 0, s.r.error)

  // seen は担当へ渡った単位と理由の列。answer は既定の報告に代える返り値を決める。
  const run = async ({ answer = () => undefined, maxSteps = 10 } = {}) => {
    const seen = []
    const { stop } = await s.drive({
      implement: ({ task, inputs, writeRepo }) => {
        seen.push([task.id, inputs.causes])
        for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
        return answer(seen) ?? { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
      },
    }, { maxSteps })
    return { ...stop, seen }
  }
  const rework = (id, cause = CAUSE[id]) => assert.equal(cli('rework', '--state', s.state, '--unit', id, '--cause', cause).code, 0)
  const status = () => readContract(s.state, KIND.IMPLEMENT_STATUS)
  const implFor = (id) => status().units.find((u) => u.id === id).impl_for
  const hasEvent = (eventKind, text) => assert.ok(status().events.some((e) => e.kind === eventKind && e.text.includes(text)), JSON.stringify(status().events))
  const redesign = (hash) => s.putDesign(designOf(s.docsDir, hash))
  const retest = ({ hash = 'h-u1-v1', text = TEST_V1 }) => {
    s.writeRepo('src/a.test.mjs', text)
    const ts = testStatusFixture({ 'src/a.test.mjs': sha16(text), 'src/b.test.mjs': sha16('// test U2\n') }, { design_version: `design-${hash}` })
    Object.assign(ts.units[0], { design_hash: hash, tests_for: hash })
    s.putTestStatus(ts)
  }

  assert.equal((await run()).stop, 'complete')
  for (const id of units) rework(id)
  return { s, run, rework, implFor, hasEvent, redesign, retest }
}

for (const { name, kind, change } of [
  { name: '設計とテストの契約', change: ({ redesign, retest }) => { redesign('h-u1-v2'); retest({ hash: 'h-u1-v2', text: TEST_V2 }) } },
  {
    name: '設計が先でテストの契約が後',
    change: async ({ redesign, retest, run }) => {
      redesign('h-u1-v2')
      const b = await run()
      assert.deepEqual([b.stop, b.cause, b.seen], ['blocked', 'test', []])
      assert.match(b.reasons[0], /設計指紋で揃っていない.*U1/)
      retest({ hash: 'h-u1-v2' })
    },
  },
  { name: 'doc の単位の設計', kind: 'doc', change: ({ redesign }) => redesign('h-u1-v2') },
  { name: '同じ設計のままテストの中身', change: ({ retest }) => retest({ text: TEST_V2 }) },
]) {
  test(`差し戻しの理由: 書き直しの受理の後に変わると次の担当に届かない（${name}）`, async (t) => {
    const x = await reworkedRun(t, { kind })
    assert.deepEqual((await x.run({ maxSteps: 1 })).seen, [['U1', [CAUSE.U1]]])
    assert.equal(x.implFor('U1'), 'h-u1-v1')
    await change(x)
    const r = await x.run()
    assert.equal(r.stop, 'complete')
    assert.deepEqual(r.seen, [['U1', []]])
  })

  test(`差し戻しの理由: 書き直しの受理の前に変わると最後の差し戻しの理由だけが届く（${name}）`, async (t) => {
    const x = await reworkedRun(t, { kind })
    x.rework('U1', '後の差し戻し')
    assert.equal(x.implFor('U1'), null)
    await change(x)
    const r = await x.run()
    assert.equal(r.stop, 'complete')
    assert.deepEqual(r.seen, [['U1', ['後の差し戻し']]])
  })
}

// 拒否の後は同じ波で取り直せるので、続けて未提出で終え、次の呼び出しの同期をまたがせる。
for (const { name, answers, event } of [
  { name: '提出が拒まれた', answers: [{ unit_id: 'X', written: [], notes: '', unresolved: [] }, '__ABORT__'], event: ['rejected_output', 'unit_id が違う'] },
  { name: '取ったまま提出しなかった', answers: ['__ABORT__'], event: ['missing_impl', '取ったまま提出されなかった'] },
]) {
  test(`差し戻しの理由: ${name}単位の次の担当に届く`, async (t) => {
    const x = await reworkedRun(t)
    const first = await x.run({ maxSteps: 1, answer: ({ length }) => answers[length - 1] })
    assert.deepEqual(first.seen, answers.map(() => ['U1', [CAUSE.U1]]))
    x.hasEvent(...event)
    assert.equal(x.implFor('U1'), null)
    const r = await x.run()
    assert.equal(r.stop, 'complete')
    assert.deepEqual(r.seen, [['U1', [CAUSE.U1]]])
  })
}

test('差し戻しの理由: 受理が同じ波の終わりに無効になった単位の次の担当に届く', async (t) => {
  const x = await reworkedRun(t, { units: ['U1', 'U2'] })
  const first = await x.run({ maxSteps: 1, answer: ({ length }) => { if (length === 2) rmSync(path.join(x.s.repo, 'src/a.mjs')) } })
  assert.deepEqual(first.seen, [['U1', [CAUSE.U1]], ['U2', [CAUSE.U2]]])
  x.hasEvent('missing_impl', '受理済みの実装ファイルが消えた: src/a.mjs')
  assert.deepEqual([x.implFor('U1'), x.implFor('U2')], [null, 'h-u2-v1'])
  const r = await x.run()
  assert.equal(r.stop, 'complete')
  assert.deepEqual(r.seen, [['U1', [CAUSE.U1]]])
})

test('差し戻しの理由: complete の後、別の呼び出しの波でテストが改変され無効になった単位の次の担当に届く', async (t) => {
  const x = await reworkedRun(t)
  const done = await x.run()
  assert.deepEqual([done.stop, done.seen], ['complete', [['U1', [CAUSE.U1]]]])
  assert.equal(x.implFor('U1'), 'h-u1-v1')

  x.rework('U2')
  const b = await x.run({ answer: () => { x.s.writeRepo('src/a.test.mjs', '// tampered\n') } })
  assert.deepEqual([b.stop, b.cause, b.seen], ['blocked', 'test', [['U2', [CAUSE.U2]]]])
  assert.match(b.reasons[0], /src\/a\.test\.mjs/)
  x.hasEvent('test_modified', 'src/a.test.mjs')
  assert.equal(x.implFor('U1'), null)

  x.s.writeRepo('src/a.test.mjs', TEST_V1)
  const r = await x.run()
  assert.equal(r.stop, 'complete')
  assert.deepEqual(r.seen, [['U1', [CAUSE.U1]], ['U2', [CAUSE.U2]]])
})

// 設計の写し（design の references/design.md「設計の写し」）: 役の入力の設計書（依存先を含む）は out/design/ の写しを指し、写しが指紋と合わなければ拒む。
test('設計の写し: 役の入力の design・architecture・depends[].design は out/design/ の写しの path で、写しを書き換えると query が拒む', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const seen = []
  const r = await s.drive({
    implement: ({ task, inputs, query, writeRepo }) => {
      seen.push(query)
      for (const rel of inputs.paths) writeRepo(rel, `// impl ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.ok(seen.length >= 1, JSON.stringify(r.stop))
  const u2 = seen.find((q) => q.inputs && q.inputs.unit.id === 'U2')
  assert.ok(u2, 'U2 の入力を組む')
  assert.equal(u2.inputs.design, path.join(s.docsDir, 'U2.md'))
  assert.equal(u2.inputs.architecture, path.join(s.docsDir, '_architecture.md'))
  assert.deepEqual(u2.inputs.depends.map((x) => x.design), [path.join(s.docsDir, 'U1.md')])

  const s2 = setup(t)
  writeFileSync(path.join(s2.docsDir, '_architecture.md'), '# 照合していない方式設計\n')
  const seen2 = []
  await s2.drive({ implement: ({ query }) => { seen2.push(query); return '__ABORT__' } }, { maxSteps: 1 })
  assert.equal(seen2.length, 1)
  assert.notEqual(seen2[0].code, 0)
  assert.match(seen2[0].error, /指紋/)
})

test('annotate-only: 担当に届き、書き終えても complete にならず、切り替えると差し戻しに数えず全単位を書き直す', async (t) => {
  const s = setup(t, { args: ['--annotate-only', 'true'] })
  const seen = []
  const implement = ({ task, inputs, writeRepo }) => {
    seen.push([task.id, inputs.annotate_only])
    for (const rel of inputs.paths) writeRepo(rel, `// ${task.id} ${inputs.annotate_only}\n`)
    return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
  }
  const { stop } = await s.drive({ implement })
  assert.deepEqual([stop.stop, stop.cause], ['blocked', 'annotate_only'], JSON.stringify(stop))
  assert.equal(readContract(s.state, KIND.IMPLEMENT_STATUS).stopped.cause, 'annotate_only')
  assert.equal(cli('next', '--state', s.state).cause, 'annotate_only')

  assert.equal(cli('config', '--state', s.state, '--annotate-only', 'false').code, 0)
  assert.equal((await s.drive({ implement })).stop.stop, 'complete')
  assert.deepEqual(seen, [['U1', true], ['U2', true], ['U1', false], ['U2', false]])
  assert.deepEqual(readContract(s.state, KIND.IMPLEMENT_STATUS).units.map((u) => u.rounds), [0, 0])
})

test('annotate-only: 真偽値でない値と、開いている呼び出しの途中の切り替えを拒む', (t) => {
  assert.equal(setup(t, { args: ['--annotate-only', 'yes'] }).r.code, 2)
  const s = setup(t)
  assert.equal(cli('next', '--state', s.state).step, 'implement')
  assert.equal(cli('config', '--state', s.state, '--annotate-only', 'true').code, 2)
})
