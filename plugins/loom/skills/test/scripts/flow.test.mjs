import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, designFixture, goalFixture, runWorkflow, setup, writeResult } from './test-harness.mjs'

test('init: DESIGN 契約が無ければ拒否する', (t) => {
  const s = setup(t, { design: null })
  assert.equal(s.r.code, 2)
})

test('通し: code 単位だけテストを書き out/test/status.json に tests_for と tests_hash を出す', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal(s.r.code_units, 1)

  const r = await s.drive({})
  assert.equal(r.stop.stop, 'complete')

  const st = readContract(s.state, KIND.TEST_STATUS)
  assert.equal(st.units.length, 1)
  assert.equal(st.units[0].id, 'U1')
  assert.equal(st.units[0].tests_for, 'h-u1-v1')
  assert.equal(st.units[0].tests_hash.length, 1)
  assert.equal(st.units[0].tests_hash[0].path, 'src/a.test.mjs')
})

test('受け持ち外（実装ファイル src/a.mjs）を変更すると write_outside で拒否され tests_for が確定しない', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      writeRepo('src/a.test.mjs', '// test\n')
      // 受け持ち外の実装ファイルを勝手に書き換える
      writeRepo('src/a.mjs', 'export const a = 999\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'bad', unresolved: [] }
    },
  })

  assert.equal(r.stop.stop, 'needs_input')
  const st = readContract(s.state, KIND.TEST_STATUS)
  assert.ok(st.events.some((e) => e.kind === 'write_outside' && e.text.includes('src/a.mjs')))
  assert.equal(st.units[0].tests_for, null)
})

test('design_hash が変わると自動で再テスト対象になり、rework + max_unit_rounds 超過で needs_input になる', async (t) => {
  const s = setup(t, { args: ['--max-unit-rounds', '1'] })
  assert.equal(s.r.code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  // 設計の design_hash を更新 → 次の next で自動的に tests へ進む
  const nextDes = designFixture(s.docsDir, { version: 'design-v2' })
  nextDes.units[0].design_hash = 'h-u1-v2'
  s.putDesign(nextDes)
  assert.equal((await s.drive({})).stop.stop, 'complete')
  assert.equal(readContract(s.state, KIND.TEST_STATUS).units[0].tests_for, 'h-u1-v2')

  // rework を 2 回かけて max_unit_rounds=1 を超えると needs_input
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'ケース不足 1').code, 0)
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'ケース不足 2').code, 0)
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'needs_input')
  assert.ok(n.questions.some((q) => q.id.startsWith('rounds:U1#')))
})

test('空 agents: [] や未提出 ok: true が 2 回続くと blocked (cause: failure) で停止し、環境失敗後の再開で env_tries が戻る', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  // 1 回目: 空 agents: [] を ingest → fail_streak = 1
  const n1 = cli('next', '--state', s.state)
  const f1 = path.join(s.d, 'empty1.json')
  writeFileSync(f1, JSON.stringify({ agents: [] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n1.call_id, '--result', f1).code, 0)

  // 2 回目: worker が query したまま未提出で ok: false（環境失敗）→ fail_streak = 2, env_tries[U1] = 1
  const n2 = cli('next', '--state', s.state)
  const w = n2.args.wave.rows[0]
  assert.equal(cli('claim', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--wave', String(n2.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage).code, 0)
  assert.equal(cli('query', '--state', s.state, '--call', n2.call_id, '--worker', w.id, '--task', 'U1').code, 0)
  const f2 = path.join(s.d, 'envfail.json')
  writeFileSync(f2, JSON.stringify({ agents: [{ id: w.id, ok: false, error: 'timeout' }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n2.call_id, '--result', f2).code, 0)

  const st1 = cli('next', '--state', s.state)
  assert.equal(st1.stop, 'blocked')
  assert.equal(st1.cause, 'failure')

  // 再開（次の next）で fail_streak と env_tries が戻され、次の wave へ進める
  const n3 = cli('next', '--state', s.state)
  assert.equal(n3.step, 'tests')
  // 未提出 ok: true でも fail_streak が進むことを確認
  const f3 = path.join(s.d, 'noop1.json')
  writeFileSync(f3, JSON.stringify({ agents: [{ id: n3.args.wave.rows[0].id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n3.call_id, '--result', f3).code, 0)
  const n4 = cli('next', '--state', s.state)
  assert.equal(n4.step, 'tests')
  const f4 = path.join(s.d, 'noop2.json')
  writeFileSync(f4, JSON.stringify({ agents: [{ id: n4.args.wave.rows[0].id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n4.call_id, '--result', f4).code, 0)
  const st2 = cli('next', '--state', s.state)
  assert.equal(st2.stop, 'blocked')
  assert.equal(st2.cause, 'failure')
})

test('P.touched（未着手は試行加算しない）と P.submitted（提出拒否後の未完了終了で二重計上しない）', (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0)

  // claim だけして query せずに終了 → 未着手なので tries 加算されない（missing_test イベント無し）
  const n1 = cli('next', '--state', s.state)
  const w1 = n1.args.wave.rows[0]
  assert.equal(cli('claim', '--state', s.state, '--call', n1.call_id, '--worker', w1.id, '--wave', String(n1.args.wave.id), '--model', w1.model, '--effort', w1.effort, '--stage', w1.stage).code, 0)
  const f1 = path.join(s.d, 'untouched.json')
  writeFileSync(f1, JSON.stringify({ agents: [{ id: w1.id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n1.call_id, '--result', f1).code, 0)
  assert.equal(readContract(s.state, KIND.TEST_STATUS).events.some((e) => e.kind === 'missing_test'), false)

  // query → submit 拒否（テストファイル未作成）→ そのまま wave 終了しても二重計上されない（missing_test は出ない）
  const n2 = cli('next', '--state', s.state)
  const w2 = n2.args.wave.rows[0]
  const c2 = cli('claim', '--state', s.state, '--call', n2.call_id, '--worker', w2.id, '--wave', String(n2.args.wave.id), '--model', w2.model, '--effort', w2.effort, '--stage', w2.stage)
  assert.equal(cli('query', '--state', s.state, '--call', n2.call_id, '--worker', w2.id, '--task', 'U1').code, 0)
  writeResult(c2.tasks[0].result_path, { unit_id: 'U1', written: ['src/a.test.mjs'], notes: 'missing', unresolved: [] })
  const sub = cli('submit', '--state', s.state, '--call', n2.call_id, '--worker', w2.id, '--task', 'U1')
  assert.equal(sub.ok, false)
  const f2 = path.join(s.d, 'subrej.json')
  writeFileSync(f2, JSON.stringify({ agents: [{ id: w2.id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n2.call_id, '--result', f2).code, 0)
  assert.equal(readContract(s.state, KIND.TEST_STATUS).events.some((e) => e.kind === 'missing_test'), false)
  // 1 回目の失敗だけなのでまだ needs_input にならず再開できる
  assert.equal(cli('next', '--state', s.state).step, 'tests')
})

test('共有 fixture の tests_hash 再取得と、同波内で受理済みテスト削除時の closeWave 無効化', async (t) => {
  // 共有ファイル src/shared.test.mjs は U1 の tests だけに置き、U2 は depends_on + test_uses で参照する
  const s = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs', 'src/shared.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
        { id: 'U2', kind: 'code', title: 'B', responsibility: 'B', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: ['src/shared.test.mjs'], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u2-v1', file: path.join(docsDir, 'U2.md'), rounds: 0 },
      ],
    }),
  })
  assert.equal(s.r.code, 0)

  // U1 受理後に同波内の U2 処理で src/shared.test.mjs が更新されても、closeWave で U1 の tests_hash が最新へ揃う
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      for (const rel of inputs.paths) writeRepo(rel, `// test by ${task.id}\n`)
      if (task.id === 'U2') writeRepo('src/shared.test.mjs', '// shared updated in same wave\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete')
  const st = readContract(s.state, KIND.TEST_STATUS)
  const u1Shared = st.units.find((u) => u.id === 'U1').tests_hash.find((x) => x.path === 'src/shared.test.mjs').hash
  // U1 提出時の内容ではなく、同波終了時の最新内容のハッシュに更新されている
  const expected = createHash('sha256').update('// shared updated in same wave\n').digest('hex').slice(0, 16)
  assert.equal(u1Shared, expected)

  // 同波内で受理済みテストファイルが削除された場合は closeWave で無効化される
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', '確認').code, 0)
  const n = cli('next', '--state', s.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1')
  s.writeRepo('src/a.test.mjs', '// ok\n')
  s.writeRepo('src/shared.test.mjs', '// ok\n')
  writeResult(c.tasks[0].result_path, { unit_id: 'U1', written: ['src/a.test.mjs', 'src/shared.test.mjs'], notes: 'ok', unresolved: [] })
  assert.equal(cli('submit', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1').ok, true)
  // 受理後に波終了前にテストファイルを削除
  rmSync(path.join(s.repo, 'src/a.test.mjs'))
  const rf = path.join(s.d, 'del.json')
  writeFileSync(rf, JSON.stringify({ agents: [{ id: w.id, ok: true }] }))
  assert.equal(cli('ingest', '--state', s.state, '--call', n.call_id, '--result', rf).code, 0)
  const st2 = readContract(s.state, KIND.TEST_STATUS)
  assert.equal(st2.units.find((u) => u.id === 'U1').tests_for, null)
  assert.ok(st2.events.some((e) => e.kind === 'missing_test' && e.text.includes('src/a.test.mjs')))
})

test('repo 外パス拒否、test_uses 改変検知、並列 worker の next_wave 重複防止', (t) => {
  // repo 外パスは init 時に拒否される
  const bad = setup(t, {
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'Bad', responsibility: 'Bad', paths: ['../outside.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
  })
  assert.equal(bad.r.code, 2)

  // test_uses の改変を outsideChanges で検知
  const s = setup(t, {
    repoFiles: { 'src/a.mjs': 'export const a = 1\n', 'src/helper.mjs': 'export const h = 1\n' },
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: ['src/helper.mjs'], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
      ],
    }),
  })
  assert.equal(s.r.code, 0)
  const n = cli('next', '--state', s.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1')
  s.writeRepo('src/a.test.mjs', '// test\n')
  s.writeRepo('src/helper.mjs', '// tampered helper\n')
  writeResult(c.tasks[0].result_path, { unit_id: 'U1', written: ['src/a.test.mjs'], notes: 'bad', unresolved: [] })
  const sub = cli('submit', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1')
  assert.equal(sub.ok, false)
  assert.ok(sub.problems.some((p) => p.includes('src/helper.mjs')))

  // 並列 worker 実行時: 1 体目が先に done になっても 2 体目が実行中なら next_wave を先行発行しない
  const rolesFile = path.join(s.d, 'tiny-roles.json')
  writeFileSync(rolesFile, JSON.stringify({ test_writer: { context_tokens: 100 } }))
  const big = 'x'.repeat(200)
  const p = setup(t, {
    repoFiles: { 'src/a.test.mjs': big, 'src/b.test.mjs': big },
    design: (docsDir) => designFixture(docsDir, {
      units: [
        { id: 'U1', kind: 'code', title: 'A', responsibility: 'A', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
        { id: 'U2', kind: 'code', title: 'B', responsibility: 'B', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h2', file: path.join(docsDir, 'U2.md'), rounds: 0 },
      ],
    }),
    args: ['--roles', rolesFile],
  })
  assert.equal(p.r.code, 0)
  const pn = cli('next', '--state', p.state)
  assert.equal(pn.args.wave.rows.length, 2)
  const [w1, w2] = pn.args.wave.rows
  // w1 だけ完了させる（w2 は未完了のまま）
  const c1 = cli('claim', '--state', p.state, '--call', pn.call_id, '--worker', w1.id, '--wave', String(pn.args.wave.id), '--model', w1.model, '--effort', w1.effort, '--stage', w1.stage)
  cli('query', '--state', p.state, '--call', pn.call_id, '--worker', w1.id, '--task', c1.tasks[0].id)
  writeResult(c1.tasks[0].result_path, { unit_id: c1.tasks[0].id, written: [c1.tasks[0].id === 'U1' ? 'src/a.test.mjs' : 'src/b.test.mjs'], notes: 'ok', unresolved: [] })
  assert.equal(cli('submit', '--state', p.state, '--call', pn.call_id, '--worker', w1.id, '--task', c1.tasks[0].id).ok, true)
  const d1 = cli('claim', '--state', p.state, '--call', pn.call_id, '--worker', w1.id, '--wave', String(pn.args.wave.id), '--model', w1.model, '--effort', w1.effort, '--stage', w1.stage)
  assert.equal(d1.done, true)
  assert.equal(d1.next_wave, undefined)
})

test('answer / dismiss / config / hint / rework --file（重複ID・文字列cause）/ limit の一連の操作', async (t) => {
  const s = setup(t, { args: ['--max-agents-total', '2', '--max-unit-rounds', '1'] })
  assert.equal(s.r.code, 0)
  assert.equal(cli('hint', '--state', s.state, '--text', '境界値重視').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  // rework --file で重複単位 ID と文字列 cause を渡しても rounds は 1 だけ増える
  const rf = path.join(s.d, 'rework.json')
  writeFileSync(rf, JSON.stringify({ units: ['U1', 'U1'], causes: { U1: '単一文字列の原因' } }))
  const rw = cli('rework', '--state', s.state, '--file', rf)
  assert.equal(rw.code, 0)
  assert.deepEqual(rw.touched, ['U1'])
  assert.equal(readContract(s.state, KIND.TEST_STATUS).units[0].rounds, 1)

  // max_agents_total=1 へ下げると既に 1 起動済みのため limit で停止 → config で拡張して再開
  assert.equal(cli('config', '--state', s.state, '--max-agents-total', '1').code, 0)
  const lim = cli('next', '--state', s.state)
  assert.equal(lim.stop, 'limit')
  assert.equal(cli('config', '--state', s.state, '--max-agents-total', '5').code, 0)

  // 2 回目の rework で rounds=2 > max_unit_rounds=1 → needs_input → answer で解消
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', '追加差し戻し').code, 0)
  const ni = cli('next', '--state', s.state)
  assert.equal(ni.stop, 'needs_input')
  const qid = ni.questions[0].id
  assert.equal(cli('answer', '--state', s.state, '--id', qid, '--text', 'やり直し許可').code, 0)
  assert.equal((await s.drive({})).stop.stop, 'complete')

  // 3 回目で dismiss の経路も確認
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'r1').code, 0)
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'r2').code, 0)
  const ni2 = cli('next', '--state', s.state)
  assert.equal(ni2.stop, 'needs_input')
  assert.equal(cli('dismiss', '--state', s.state, '--id', ni2.questions[0].id, '--reason', '続行許可').code, 0)
  assert.equal(cli('next', '--state', s.state).step, 'tests')
})

// #326（test の references/design.md「テストの検出力」の負例のテスト）。
test('test_writer の prompt: 観測できる振る舞いを確かめる規則と verify が確かめる文があり、「テストが落ちるのは正しい」が無い', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(p); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    assert.ok(p.includes('実装の前に落ち、実装の後に振る舞いを壊す変異で落ちることを、verify が固定した argv で確かめる'))
    for (const w of ['公開の入口', '観測できる', '内部の関数']) assert.ok(p.includes(w), w)
    assert.ok(!p.includes('テストが落ちるのは正しい'))
  }
})

// ---------------- 振る舞いの固定（#327。references/design.md「振る舞いの固定（#327）」の「テストのケース」の test の表） ----------------

const plain = (s) => String(s).replace(/`/g, '')
const crit = (id, kind, text) => ({ id, text, cites: [{ source: 'request', quote: `${text}こと` }], kind })
// AC1・AC2 は振る舞い不変、AC3 は種類なし。U1 は AC1・AC3 を covers に持ち固定のファイルを持つ。U2 は AC3 だけで固定のファイルを持たない。
const PIN_GOAL = goalFixture({
  criteria: [
    crit('AC1', 'invariant', '土台の a の今の値を変えない'),
    crit('AC2', 'invariant', '文書の見出しの今の並びを変えない'),
    crit('AC3', 'none', '新しい関数 b を足す'),
  ],
})
const pinDesign = (docsDir) => designFixture(docsDir, {
  files: [path.join(docsDir, '_architecture.md'), path.join(docsDir, 'U1.md'), path.join(docsDir, 'U2.md')],
  units: [
    { id: 'U1', kind: 'code', title: '土台', responsibility: 'コア', paths: ['src/a.mjs'], tests: ['src/a.test.mjs', 'src/a.pin.test.mjs'], pins: ['src/a.pin.test.mjs'], repros: [], test_uses: [], depends_on: [], covers: ['AC1', 'AC3'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
    { id: 'U2', kind: 'code', title: '関数 b', responsibility: 'b', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC3'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u2-v1', file: path.join(docsDir, 'U2.md'), rounds: 0 },
  ],
})

test('#327 test: pins を持つ単位の query → inputs.unit.pins が設計のとおり、inputs.invariants がその単位の covers にある振る舞い不変の基準の id と本文だけ', async (t) => {
  const s = setup(t, { goal: PIN_GOAL, design: pinDesign })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, `// test for ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen.U1.unit.pins, ['src/a.pin.test.mjs'])
  assert.deepEqual(seen.U1.invariants, [{ id: 'AC1', text: '土台の a の今の値を変えない' }])
})

test('#327 test: pins が空の単位の query → inputs.unit.pins と inputs.invariants が空の配列', async (t) => {
  const s = setup(t, { goal: PIN_GOAL, design: pinDesign })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, `// test for ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen.U2.unit.pins, [])
  assert.deepEqual(seen.U2.invariants, [])
})

test('#327 test: goal の契約が無いときの query → 拒まず、inputs.invariants が空の配列', async (t) => {
  const s = setup(t, { goal: null, design: pinDesign })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, `// test for ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen.U1.unit.pins, ['src/a.pin.test.mjs'])
  assert.deepEqual(seen.U1.invariants, [])
  assert.deepEqual(seen.U2.invariants, [])
})

test('#327 test: test_writer の prompt に GUIDES.tests の 3 つの文がある', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(plain(p)); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    // 1 つ目の文（固定のファイルに書くもの）。
    for (const w of [
      'inputs.unit.pins のファイルには、inputs.invariants の基準の本文が言う範囲の、今の実装の振る舞いを固定するテストを書く',
      '期待値は今の実装を読んで、今の実装が返すものにする（設計のケースから決めない）',
    ]) assert.ok(p.includes(w), w)
    // 2 つ目の文（verify が確かめること、型検査と lint を数えない）。
    for (const w of ['固定のファイルは今の実装で通り、実装の後も通ることを、verify が固定した argv で確かめる', '型検査と lint は固定に数えない']) assert.ok(p.includes(w), w)
    // 3 つ目の文（差し戻しで固定のファイルを書き換えない）。
    assert.ok(p.includes('が固定のファイルを名指さない限り、固定のファイルを書き換えない'))
  }
})

// ケースを持つ設計（#414）の手引き。文の全体でなく、規則ごとに要る語だけを照らす。語の意味どおりの文かはレビューが見る。
const CASE_RULES = {
  'ケースの ID を hash まで含めてテストの名前に入れる': ['inputs.cases', 'hash', '名前', '末端'],
  '関数名では - を _ に替える': [/`?-`? を `?_`? に/],
  '今の設計と期待が食い違うテストは、ケースに同じ条件が無くても直すか置き換えるか消す': ['partitions', '食い違うテスト', '同じ条件が無くても', '置き換え', '消す'],
  '食い違わないテストと、設計が触れていない振る舞いのテストは残す': ['食い違わないテスト', '触れていない振る舞い', '残す'],
  '固定のファイルの例外 1: 名前の ID だけを付け替える': ['ID だけ', '付け替え'],
  '固定のファイルの例外 2: 足りない before: pass のケースのテストを足す': [/before`?: `?pass/, '足す', '本文と期待値は変えない'],
  '全てのファイルに単位のケースの行を置く': [/before`?: `?fail/, '複数のファイル'],
  'まだ無い実装はケースの中で import し、assertion で確かめる': ['ケースの中で import', 'assertion'],
  '性質は範囲・実行数・seed を固定し、落ちた文に seed と反例を入れる': ['property', '実行数', 'seed', '反例'],
}
test('#414 test: test_writer の prompt に、設計のケース（inputs.cases）をテストに書く規則と、固定のファイルの 2 つの例外がある', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, n.error)
  const prompts = []
  await runWorkflow(n.args, async (p) => { prompts.push(plain(p)); return { notes: [] } })
  assert.ok(prompts.length > 0)
  for (const p of prompts) {
    const lacking = Object.entries(CASE_RULES).flatMap(([rule, words]) => words.filter((w) => !(w instanceof RegExp ? w.test(p) : p.includes(w))).map((w) => `${rule}: ${w}`))
    assert.deepEqual(lacking, [])
    // 数えるのは名前だけなので、本文に書けばよいと読める文を残さない。
    assert.doesNotMatch(p, /名前か本文/)
  }
})

test('#327 test: 固定のファイルを書かずに submit → 拒む（受け持ちのテストファイルが存在しない）', (t) => {
  const s = setup(t, { goal: PIN_GOAL, design: pinDesign })
  assert.equal(s.r.code, 0, s.r.error)
  const n = cli('next', '--state', s.state)
  const w = n.args.wave.rows[0]
  const c = cli('claim', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--wave', String(n.args.wave.id), '--model', w.model, '--effort', w.effort, '--stage', w.stage)
  const task = c.tasks.find((x) => x.id === 'U1')
  assert.ok(task, JSON.stringify(c.tasks))
  assert.equal(cli('query', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1').code, 0)
  s.writeRepo('src/a.test.mjs', '// 変わるケースのテスト\n')
  writeResult(task.result_path, { unit_id: 'U1', written: ['src/a.test.mjs', 'src/a.pin.test.mjs'], notes: '固定のファイルを書いていない', unresolved: [] })
  const sub = cli('submit', '--state', s.state, '--call', n.call_id, '--worker', w.id, '--task', 'U1')
  assert.equal(sub.ok, false, JSON.stringify(sub))
  assert.ok(sub.problems.some((p) => p.includes('受け持ちのテストファイルが存在しない') && p.includes('src/a.pin.test.mjs')), JSON.stringify(sub.problems))
})

// 差し戻しの理由の有効期間（references/design.md「処理の流れ」の 5）。理由が固定のファイルを名指すと担当はそれを書き換えてよいので、解消した理由を渡さない。
const PIN_CAUSE = 'src/a.pin.test.mjs の期待値が誤り'
async function pinnedRun(t) {
  const s = setup(t, { goal: PIN_GOAL, design: pinDesign })
  assert.equal(s.r.code, 0, s.r.error)
  // answer は受けた単位の列（今の 1 件を含む）から、既定の報告に代える返り値を決める。maxSteps: 1 は受理の後の next を流さずに返る。
  const run = async ({ answer = () => undefined, maxSteps = 10 } = {}) => {
    const seen = []
    const r = await s.drive({
      tests: ({ task, inputs, writeRepo }) => {
        seen.push([task.id, inputs.causes])
        for (const rel of inputs.paths) writeRepo(rel, `// test for ${task.id}\n`)
        return answer(seen) ?? { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
      },
    }, { maxSteps })
    if (maxSteps > 1) assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
    return seen
  }
  const redesign = (hash) => {
    const d = pinDesign(s.docsDir)
    d.units[0].design_hash = hash
    s.putDesign({ ...d, version: `design-${hash}` })
  }
  await run()
  return { s, run, redesign }
}

test('差し戻しの理由: 書き直しが受理された後に設計が変わっても、固定のファイルを名指した前の理由は次の担当に届かない', async (t) => {
  const { s, run, redesign } = await pinnedRun(t)
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', PIN_CAUSE).code, 0)
  assert.deepEqual(await run({ maxSteps: 1 }), [['U1', [PIN_CAUSE]]])
  redesign('h-u1-v2')
  assert.deepEqual(await run(), [['U1', []]])
})

test('差し戻しの理由: 書き直しの前に設計が変わったときと、受理が波の終わりに無効になったときは、次の担当に届く', async (t) => {
  const { s, run, redesign } = await pinnedRun(t)
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--unit', 'U2', '--cause', PIN_CAUSE).code, 0)
  redesign('h-u1-v2')
  // U1 の受理の後、同じ波の U2 が U1 の固定のファイルを消す。
  const seen = await run({ answer: ({ length }) => { if (length === 2) rmSync(path.join(s.repo, 'src/a.pin.test.mjs')) } })
  assert.deepEqual(seen, ['U1', 'U2', 'U1'].map((id) => [id, [PIN_CAUSE]]))
})

test('差し戻しの理由: 提出が拒まれた単位と提出されなかった単位は、次の担当に届く', async (t) => {
  const { s, run } = await pinnedRun(t)
  assert.equal(cli('rework', '--state', s.state, '--unit', 'U1', '--unit', 'U2', '--cause', PIN_CAUSE).code, 0)
  // U1 は unit_id の違う報告で拒まれ、U2 は取ったまま提出せずに終わる。
  const seen = await run({ answer: ({ length }) => [{ unit_id: 'X', written: [], notes: '', unresolved: [] }, '__ABORT__'][length - 1] })
  assert.deepEqual(seen, ['U1', 'U2', 'U1', 'U2'].map((id) => [id, [PIN_CAUSE]]))
})

// 設計の写し（design の references/design.md「設計の写し」）: 役の入力の設計書は out/design/ の写しを指し、写しが契約の指紋と合わなければ入力を組まずに拒む。
test('設計の写し: 役の入力の design・architecture は out/design/ の写しの path で、写しを書き換えると query が拒む', async (t) => {
  const s = setup(t)
  assert.equal(s.r.code, 0, s.r.error)
  const seen = []
  const r = await s.drive({
    tests: ({ task, inputs, query, writeRepo }) => {
      seen.push(query)
      for (const rel of inputs.paths) writeRepo(rel, '// test\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.equal(seen[0].code, 0)
  assert.equal(seen[0].inputs.design, path.join(s.docsDir, 'U1.md'))
  assert.equal(seen[0].inputs.architecture, path.join(s.docsDir, '_architecture.md'))

  const s2 = setup(t)
  writeFileSync(path.join(s2.docsDir, 'U1.md'), '# 照合していない設計書\n')
  const seen2 = []
  await s2.drive({ tests: ({ query }) => { seen2.push(query); return '__ABORT__' } }, { maxSteps: 1 })
  assert.equal(seen2.length, 1)
  assert.notEqual(seen2[0].code, 0)
  assert.equal(seen2[0].inputs, undefined)
  assert.match(seen2[0].error, /指紋/)
})

// ---------------- #328 再現のファイル（repros） ----------------
const REPRO_GOAL = goalFixture({
  criteria: [{ id: 'AC1', text: '押しても落ちない', cites: [{ source: 'request', quote: '押しても落ちないこと' }], kind: 'repro', symptom: { text: 'ボタンを押すと落ちる', cites: [{ source: 'request', quote: 'ボタンを押すと落ちる' }] } }],
})
const reproDesign = (docsDir) => designFixture(docsDir, {
  files: [path.join(docsDir, '_architecture.md'), path.join(docsDir, 'U1.md'), path.join(docsDir, 'U2.md')],
  units: [
    { id: 'U1', kind: 'code', title: '押下', responsibility: '押下', paths: ['src/a.mjs'], tests: ['src/a.test.mjs', 'src/a.repro.test.mjs'], pins: [], repros: ['src/a.repro.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u1-v1', file: path.join(docsDir, 'U1.md'), rounds: 0 },
    { id: 'U2', kind: 'code', title: '別', responsibility: '別', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', design_hash: 'h-u2-v1', file: path.join(docsDir, 'U2.md'), rounds: 0 },
  ],
})

test('#328 test: repros を持つ単位の query → inputs.unit.repros が設計のとおり、inputs.symptoms が基準の id・本文・症状（shown は症状の段が無ければ null）。repros が空の単位は空', async (t) => {
  const s = setup(t, { goal: REPRO_GOAL, design: reproDesign })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, `// test for ${task.id}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen.U1.unit.repros, ['src/a.repro.test.mjs'])
  assert.deepEqual(seen.U1.symptoms, [{ id: 'AC1', text: '押しても落ちない', symptom: 'ボタンを押すと落ちる', shown: null }])
  assert.deepEqual(seen.U2.unit.repros, [])
  assert.deepEqual(seen.U2.symptoms, [])
})
