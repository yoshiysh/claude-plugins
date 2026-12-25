// テストの設計（loom-playbook「テストの設計と実装を別々に検証する」の 1、変わるもの 17。#414）: test-cli design が契約に書くケースと分け方、
// 拒む設計、テストの担当への入力（inputs.cases・inputs.partitions）、設計を改めたときの書き直し。
// 形の検査と網羅の照合の 1 つずつは ledger の test-cases.test.mjs が見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { GOAL_INPUT_KEYS, canon, contentHash, specIdsOf } from '../../ledger/scripts/api.mjs'
import { cli, putFile, setup, tmp } from './test-harness.mjs'

const SPEC = '# 仕様\n- SP-N-1 件数は 1〜100 の整数を受ける\n- SP-N-2 範囲外は終了状態 2\n'
const kase = (n, o = {}) => ({ id: `TC-${n}`, spec_ids: ['SP-N-1'], covers: [], condition: `件数 ${n}`, expect: '受ける', before: 'fail', property: null, ...o })
// 契約の ID（references/design.md「テストの設計の契約」の式。実装の caseId を使わない）。
const idOf = (c) => `${c.id}-${contentHash(Buffer.from(canon({ spec_ids: [...c.spec_ids].sort(), condition: c.condition, expect: c.expect, property: c.property }))).slice(0, 6)}`
const ids = (cases) => cases.map((c) => ({ ...c, id: idOf(c) }))
const SIZE = { name: 'size', spec_id: 'SP-N-1', values: ['0', '1', '100', '101', '1.5'], range: { type: 'integer', min: 1, max: 100, quote: '1〜100 の整数' } }
const KIND_ = { name: 'kind', spec_id: 'AC1', values: ['新規', '更新'], range: null }
const unit = (id, o = {}) => ({ id, title: id, responsibility: id, tests: [`src/${id}.test.mjs`], test_uses: [], pins: [], repros: [], covers: ['SP-N-1', 'SP-N-2'], partitions: [], cases: [], doc: `# ${id}\n`, ...o })
const U1 = (o = {}) => unit('U1', { partitions: [SIZE], cases: [kase(1, { covers: SIZE.values.map((v) => `size=${v}`) }), kase(2, { spec_ids: ['SP-N-2'], expect: '終了状態 2' })], ...o })
const U2 = (o = {}) => unit('U2', { covers: ['AC1'], partitions: [KIND_], cases: [kase(3, { spec_ids: ['AC1'], covers: ['kind=新規', 'kind=更新'], property: { statement: '常に受ける', range: '1〜100', runs: 100, seed: '42' } })], ...o })

// goal だけが済んだ黒板（--design-from test の経路）。
function blackboard(t) {
  const s = setup(t, { design: null, init: false })
  putFile(path.join(s.state, 'out', 'goal'), 'status.json', JSON.stringify({
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: [] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
    verified_goal_version: 'goal-v1',
    verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: 'a'.repeat(64) } : null])),
  }))
  s.spec = putFile(s.d, 'spec.md', SPEC)
  s.contract = path.join(s.state, 'out/test/design.json')
  s.readContract = () => JSON.parse(readFileSync(s.contract, 'utf8'))
  s.design = (units, args = ['--spec', s.spec]) => cli('design', '--state', s.state, '--repo', s.repo, '--file', putFile(s.d, 'units.json', JSON.stringify({ units })), ...args)
  s.init = () => cli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test')
  return s
}
const ok = (r) => { assert.equal(r.code, 0, r.error); return r }
// 担当の代わりにファイルを書き、受けた入力（設計の文書の本文を含む）を呼び出しの順に seen へ積む。
const writer = (seen) => ({ task, inputs, writeRepo }) => {
  seen.push({ unit: task.id, inputs, doc: readFileSync(inputs.design, 'utf8') })
  for (const rel of inputs.paths) writeRepo(rel, `// ${seen.length}\n`)
  return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
}
async function drive(s, seen) {
  const r = await s.drive({ tests: writer(seen) })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
}

test('specIdsOf: draft の仕様の形（#### 見出しの項目）から項目の ID だけを読み、本文の行頭の要求 ID・表・コードフェンスを読まない', (t) => {
  const fixture = new URL('../../prd-spec/tests/fixtures/workspace/specifications-auth.md', import.meta.url).pathname
  assert.deepEqual(specIdsOf([fixture]).map((x) => x.id), ['SP-AUTH-001', 'SP-AUTH-002'])
  const d = tmp(t)
  const f = putFile(d, 'f.md', 'PR-X-1 を実現する。\n```\n- SP-IN-1 フェンスの中\n```\nSP-MARK-1 [不変条件] 印付きの行頭\n| SP-T-1 | 表 |\n')
  assert.deepEqual(specIdsOf([f]).map((x) => x.id), ['SP-MARK-1'])
})

// ---------------- design の契約 ----------------

test('design: 番号だけの ID を契約の ID に変え、分け方とケースをそのまま契約に書く', (t) => {
  const s = blackboard(t)
  ok(s.design([U1(), U2()]))
  const units = s.readContract().units
  assert.deepEqual(units.map((u) => u.partitions), [[SIZE], [KIND_]])
  assert.deepEqual(units.map((u) => u.cases), [ids(U1().cases), ids(U2().cases)])
})

test('design: ケースと分け方のどの欄を変えても契約の version とその単位の design_hash だけが変わる', (t) => {
  const s = blackboard(t)
  const read = (u1) => { ok(s.design([u1, U2()])); const d = s.readContract(); return { version: d.version, hashes: d.units.map((u) => u.design_hash) } }
  const base = read(U1())
  const [a, b] = U1().cases
  const changes = {
    expect: U1({ cases: [a, { ...b, expect: '終了状態 3' }] }),
    before: U1({ cases: [a, { ...b, before: 'pass' }] }),
    covers: U1({ cases: [{ ...a, covers: a.covers.slice(1) }, b] }),
    partitions: U1({ partitions: [{ ...SIZE, values: [...SIZE.values, '50'] }] }),
  }
  for (const [what, u] of Object.entries(changes)) {
    const now = read(u)
    assert.notEqual(now.version, base.version, what)
    assert.notEqual(now.hashes[0], base.hashes[0], what)
    assert.equal(now.hashes[1], base.hashes[1], what)
  }
  assert.deepEqual(read(U1()), base, '元の設計に戻せば同じ版')
})

test('design: 形の問題を全ての単位から 1 度に返して契約を書かず、網羅の欠けだけの設計は受ける', (t) => {
  const s = blackboard(t)
  const r = s.design([
    U1({ cases: [{ ...U1().cases[0], id: idOf(U1().cases[0]) }, { ...U1().cases[1], expect: '' }] }),
    U2({ partitions: [{ ...KIND_, values: ['新規'] }], cases: [kase(3, { spec_ids: ['AC1'], before: 'pass' })] }),
  ])
  assert.equal(r.code, 2, JSON.stringify(r))
  // hash 付きの ID・空の expect・1 件の values・固定でないファイルに before: fail が無い。
  for (const x of ['番号だけを書く', 'TC-2', 'kind', 'U2']) assert.ok(r.error.includes(x), `${x}: ${r.error}`)
  assert.equal(existsSync(s.contract), false)
  // 値の欠け・覆わない値・ケースの無い仕様の ID は、loom の test_design が指摘にする。
  ok(s.design([U1({ partitions: [{ ...SIZE, values: ['1', '100'] }], cases: [kase(1)] })]))
  assert.equal(existsSync(s.contract), true)
})
for (const key of ['partitions', 'cases']) {
  test(`design: 単位に ${key} が無ければ拒み、契約を書かない`, (t) => {
    const s = blackboard(t)
    const { [key]: _x, ...rest } = U1()
    const r = s.design([rest])
    assert.equal(r.code, 2, JSON.stringify(r))
    assert.match(r.error, new RegExp(key))
    assert.equal(existsSync(s.contract), false)
  })
}

test('design: --spec 無しは仕様の ID の covers を拒み（旧 mode）、宣言行の無い --spec も拒む', (t) => {
  const s = blackboard(t)
  const r = s.design([U1(), U2()], [])
  assert.equal(r.code, 2)
  assert.match(r.error, /実在しない基準・制約: SP-N-1/)
  const ng = s.design([U2()], ['--spec', putFile(s.d, 'empty.md', '本文だけ\n')])
  assert.equal(ng.code, 2)
  ok(s.design([U1(), U2()]))
})

// ---------------- テストの担当への入力 ----------------

test('query: inputs.cases（契約の ID）と inputs.partitions は、その単位のものだけを持つ', async (t) => {
  const s = blackboard(t)
  ok(s.design([U1(), U2()]))
  ok(s.init())
  const seen = []
  await drive(s, seen)
  const got = Object.fromEntries(seen.map((x) => [x.unit, { cases: x.inputs.cases, partitions: x.inputs.partitions }]))
  assert.deepEqual(got, { U1: { cases: ids(U1().cases), partitions: [SIZE] }, U2: { cases: ids(U2().cases), partitions: [KIND_] } })
  assert.deepEqual(s.readContract().units.map((u) => u.cases.map((c) => c.id)), [got.U1, got.U2].map((x) => x.cases.map((c) => c.id)))
})

test('query: 実装の設計から始めた mode は cases も partitions も持たない', async (t) => {
  const s = setup(t)
  const seen = []
  await drive(s, seen)
  assert.ok(seen.length > 0)
  for (const x of seen) assert.deepEqual(['cases', 'partitions'].filter((k) => k in x.inputs), [])
})

test('ケースを変えて design を流し直すと、変えた単位だけが新しいケースで書き直しになる', async (t) => {
  const s = blackboard(t)
  ok(s.design([U1(), U2()]))
  ok(s.init())
  const seen = []
  await drive(s, seen)
  const from = seen.length
  const changed = U1({ cases: [U1().cases[0], { ...U1().cases[1], expect: '終了状態 3' }] })
  ok(s.design([changed, U2()]))
  await drive(s, seen)
  assert.deepEqual(seen.slice(from).map((x) => [x.unit, x.inputs.cases]), [['U1', ids(changed.cases)]])
})

test('design を流し直した後に rework --cause を流すと、query に新しい設計と causes の両方が出る', async (t) => {
  const s = blackboard(t)
  ok(s.design([U1(), U2()]))
  ok(s.init())
  const seen = []
  await drive(s, seen)
  const from = seen.length
  const changed = U1({ doc: '# U1\n改めた設計\n', cases: [U1().cases[0], { ...U1().cases[1], expect: '終了状態 3' }] })
  ok(s.design([changed, U2()]))
  ok(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', '期待値の誤り'))
  await drive(s, seen)
  const again = seen.slice(from)
  assert.deepEqual(again.map((x) => x.unit), ['U1'])
  assert.match(again[0].doc, /改めた設計/)
  assert.deepEqual(again[0].inputs.cases, ids(changed.cases))
  assert.ok(JSON.stringify(again[0].inputs.causes).includes('期待値の誤り'), JSON.stringify(again[0].inputs.causes))
})

// ---------------- 廃止した口 ----------------

test('check-design と、init・rework の --test-design は、知らないコマンド・受けない引数として拒む（ケースの正本は契約の 1 つ）', async (t) => {
  const s = blackboard(t)
  const td = putFile(s.d, 'td.json', JSON.stringify({ schema: 'loom.test_design/1', partitions: [], cases: [] }))
  const gone = (r) => { assert.equal(r.code, 2, JSON.stringify(r)); assert.match(r.error, /知らないコマンド: check-design|受けない引数: --test-design/) }
  gone(cli('check-design', '--spec', s.spec, '--design', td))
  ok(s.design([U1(), U2()]))
  gone(cli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test', '--test-design', td))
  ok(s.init())
  await drive(s, [])
  gone(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'x', '--test-design', td))
  ok(cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'x'))
})
