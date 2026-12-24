// テストの設計（loom-playbook「テストの設計と実装を別々に検証する」の 1、変わるもの 17）: 仕様の ID → 分け方 → ケースの対応の照合と、
// テストの担当へケースを渡すこと。--test-design 無しの旧 mode は flow.test.mjs が固定する。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { GOAL_INPUT_KEYS } from '../../ledger/scripts/api.mjs'
import { cli, putFile, setup, tmp, designFixture } from './test-harness.mjs'
import { TEST_DESIGN_SCHEMA, specIdsOf, testDesignFindings, caseDesignProblems } from './test-core.mjs'

const SPEC = '# 仕様\n- SP-N-1 [組み合わせ] 件数は 1〜100 の整数を受ける\n- SP-N-2 範囲外は終了状態 2\n'
// 整数 1〜100 の境界（0・1・100・101・非整数）を分け方にし、全ての値をケースが覆う。
const good = () => ({
  schema: TEST_DESIGN_SCHEMA,
  partitions: [{ spec_id: 'SP-N-1', name: 'count', values: ['0', '1', '100', '101', 'non_integer'] }],
  cases: [
    { id: 'TC-1', spec_ids: ['SP-N-1', 'SP-N-2'], covers: ['count=0'], condition: '件数 0', expect: '終了状態 2' },
    { id: 'TC-2', spec_ids: ['SP-N-1'], covers: ['count=1'], condition: '件数 1', expect: '受ける' },
    { id: 'TC-3', spec_ids: ['SP-N-1'], covers: ['count=100'], condition: '件数 100', expect: '受ける' },
    { id: 'TC-4', spec_ids: ['SP-N-1', 'SP-N-2'], covers: ['count=101'], condition: '件数 101', expect: '終了状態 2' },
    { id: 'TC-5', spec_ids: ['SP-N-1', 'SP-N-2'], covers: ['count=non_integer'], condition: '件数 1.5', expect: '終了状態 2' },
  ],
})

function specOf(t) {
  const d = tmp(t)
  const spec = putFile(d, 'spec.md', SPEC)
  return { d, spec, ids: specIdsOf([spec]) }
}

test('specIdsOf: draft の仕様の形（#### 見出しの項目）から項目の ID だけを読み、本文の行頭の要求 ID・表・コードフェンスを読まない', (t) => {
  const fixture = new URL('../../prd-spec/tests/fixtures/workspace/specifications-auth.md', import.meta.url).pathname
  assert.deepEqual(specIdsOf([fixture]).map((x) => x.id), ['SP-AUTH-001', 'SP-AUTH-002'])
  const d = tmp(t)
  const f = putFile(d, 'f.md', 'PR-X-1 を実現する。\n```\n- SP-IN-1 フェンスの中\n```\nSP-MARK-1 [不変条件] 印付きの行頭\n| SP-T-1 | 表 |\n')
  assert.deepEqual(specIdsOf([f]).map((x) => x.id), ['SP-MARK-1'])
})

test('caseDesignProblems: 仕様の全ての ID にケースがあり、分け方の全ての値を覆う設計は指摘 0 件', (t) => {
  const { ids } = specOf(t)
  assert.deepEqual(caseDesignProblems(good(), ids, '/td.json'), [])
})

test('caseDesignProblems: 1 つの欠けで止めず、境界の抜け・ケースの無い仕様の ID・実在しない参照を全て返す', (t) => {
  const { ids, spec } = specOf(t)
  const td = good()
  // 境界 101 と非整数を落とし、SP-N-2 を確かめるケースを消す。宣言した分け方だけを覆う設計でも、宣言から落ちた境界の値は抜けとして返る。
  td.cases = td.cases.filter((c) => !['TC-4', 'TC-5'].includes(c.id)).map((c) => ({ ...c, spec_ids: ['SP-N-1'] }))
  td.cases.push({ id: 'TC-2', spec_ids: ['SP-X-9'], covers: ['size=1'], condition: '', expect: 'x' })
  const claims = caseDesignProblems(td, ids, '/td.json').map((p) => p.claim)
  assert.deepEqual(claims, [
    'ケースの id が重複: TC-2',
    'TC-2: condition か expect が空',
    'TC-2: spec_ids の SP-X-9 が仕様に無い',
    'TC-2: covers の size=1 が partitions に無い',
    '分け方の値 count=101 をどのケースも覆わない',
    '分け方の値 count=non_integer をどのケースも覆わない',
    '仕様の ID SP-N-2 にケースが無い',
  ])
  const last = caseDesignProblems(td, ids, '/td.json').at(-1)
  assert.deepEqual({ path: last.path, quote: last.quote }, { path: spec, quote: '- SP-N-2 範囲外は終了状態 2' })
})

test('caseDesignProblems: 分け方の spec_id がケースの spec_ids に無いと、ケースと仕様の ID の対応の欠けとして返す', (t) => {
  const { ids } = specOf(t)
  const td = good()
  td.cases[1].spec_ids = ['SP-N-2']
  assert.deepEqual(caseDesignProblems(td, ids).map((p) => p.claim), ['TC-2: covers の count=1 の分け方は SP-N-1 のものだが、spec_ids に SP-N-1 が無い'])
})

test('testDesignFindings: loom の --findings-file の形（F<n>・層 test・block）', (t) => {
  const { ids } = specOf(t)
  const f = testDesignFindings({ schema: 'x', partitions: [], cases: [] }, ids, '/td.json')
  assert.deepEqual(f.map((x) => x.id), ['F1', 'F2', 'F3'])
  assert.ok(f.every((x) => x.layer === 'test' && x.severity === 'block' && typeof x.quote === 'string'))
  assert.equal(f[0].path, '/td.json')
})

test('check-design: CLI が仕様と設計を照らし、--out に指摘の配列を書く。仕様に宣言行が無ければ拒む', (t) => {
  const { d, spec } = specOf(t)
  const td = putFile(d, 'td.json', JSON.stringify(good()))
  const out = path.join(d, 'f.json')
  const ok = cli('check-design', '--spec', spec, '--design', td, '--out', out)
  assert.equal(ok.code, 0, ok.error)
  assert.deepEqual(ok.spec_ids, ['SP-N-1', 'SP-N-2'])
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [])

  const bad = putFile(d, 'bad.json', JSON.stringify({ ...good(), cases: [] }))
  const ng = cli('check-design', '--spec', spec, '--design', bad, '--out', out)
  assert.equal(ng.code, 0)
  assert.ok(JSON.parse(readFileSync(out, 'utf8')).some((f) => f.claim === '仕様の ID SP-N-1 にケースが無い'))

  const empty = putFile(d, 'empty.md', '本文だけ\n')
  assert.equal(cli('check-design', '--spec', empty, '--design', td).code, 2)
  assert.equal(cli('check-design', '--design', td).code, 2)
})

test('init --test-design: テストの担当の query に、単位の covers の仕様の ID を確かめるケースだけが渡る', async (t) => {
  const d0 = tmp(t)
  const tdPath = putFile(d0, 'td.json', JSON.stringify(good()))
  const s = setup(t, {
    design: (docs) => {
      const des = designFixture(docs)
      des.units[0].covers = ['SP-N-2']
      return des
    },
    args: ['--test-design', tdPath],
  })
  assert.equal(s.r.code, 0, s.r.error)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, `// ${inputs.cases.map((c) => c.id).join(' ')}\n`)
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  assert.deepEqual(seen.U1.cases.map((c) => c.id), ['TC-1', 'TC-4', 'TC-5'])
})

test('init: --test-design 無し（旧 mode）の query は cases を持たない', async (t) => {
  const s = setup(t)
  const seen = {}
  const r = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, '// t\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(r.stop.stop, 'complete')
  assert.equal('cases' in seen.U1, false)
})

// 本物の --design-from test の経路: design --spec で covers に仕様の ID を持つ単位を書き、init --test-design のケースがテストの担当へ渡る。
function testDesignRun(t, { spec = true } = {}) {
  const s = setup(t, { design: null, init: false })
  putFile(path.join(s.state, 'out', 'goal'), 'status.json', JSON.stringify({
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: [] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [],
    verified_goal_version: 'goal-v1',
    verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: 'a'.repeat(64) } : null])),
  }))
  const specPath = putFile(s.d, 'spec.md', SPEC)
  const tdPath = putFile(s.d, 'td.json', JSON.stringify(good()))
  const unit = (id, covers, file) => ({ id, title: id, responsibility: id, tests: [file], test_uses: [], pins: [], repros: [], covers, doc: `# ${id}\n` })
  const input = putFile(s.d, 'units.json', JSON.stringify({ units: [unit('U1', ['SP-N-2'], 'src/n2.test.mjs'), unit('U2', ['AC1'], 'src/ac1.test.mjs')] }))
  const r = cli('design', '--state', s.state, '--repo', s.repo, '--file', input, ...(spec ? ['--spec', specPath] : []))
  return { s, r, specPath, tdPath }
}

test('design --spec → init --design-from test --test-design: covers の仕様の ID のケースだけが単位へ渡り、旧 mode の covers も受ける', async (t) => {
  const { s, r, tdPath } = testDesignRun(t)
  assert.equal(r.code, 0, r.error)
  const ini = cli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test', '--test-design', tdPath)
  assert.equal(ini.code, 0, ini.error)
  const seen = {}
  const run = await s.drive({
    tests: ({ task, inputs, writeRepo }) => {
      seen[task.id] = inputs
      for (const rel of inputs.paths) writeRepo(rel, '// t\n')
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  })
  assert.equal(run.stop.stop, 'complete', JSON.stringify(run.stop))
  assert.deepEqual(seen.U1.cases.map((c) => c.id), ['TC-1', 'TC-4', 'TC-5'])
  assert.deepEqual(seen.U2.cases, [])
})

test('design: --spec 無しは仕様の ID の covers を拒み（旧 mode）、宣言行の無い --spec も拒む', (t) => {
  const { r } = testDesignRun(t, { spec: false })
  assert.equal(r.code, 2)
  assert.match(r.error, /実在しない基準・制約: SP-N-2/)
  const s = setup(t, { design: null, init: false })
  const empty = putFile(s.d, 'empty.md', '本文だけ\n')
  const input = putFile(s.d, 'u.json', '{"units":[]}')
  const ng = cli('design', '--state', s.state, '--repo', s.repo, '--file', input, '--spec', empty)
  assert.equal(ng.code, 2)
})

test('rework --test-design: 改めた設計のケースが差し戻した単位の query に渡り、対象外の単位のケースが変わる改訂は拒む', async (t) => {
  const { s, r, tdPath } = testDesignRun(t)
  assert.equal(r.code, 0, r.error)
  assert.equal(cli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test', '--test-design', tdPath).code, 0)
  const seen = []
  const tests = ({ task, inputs, writeRepo }) => {
    seen.push([task.id, inputs.cases.map((c) => c.expect)])
    for (const rel of inputs.paths) writeRepo(rel, `// ${seen.length}\n`)
    return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
  }
  assert.equal((await s.drive({ tests })).stop.stop, 'complete')
  const revised = good()
  revised.cases[0].expect = '終了状態 3'
  const rev = putFile(s.d, 'td2.json', JSON.stringify(revised))
  const ng = cli('rework', '--state', s.state, '--unit', 'U2', '--cause', 'x', '--test-design', rev)
  assert.equal(ng.code, 2)
  assert.match(ng.error, /対象外の単位のケースが変わる.*U1/)
  const ok = cli('rework', '--state', s.state, '--unit', 'U1', '--cause', 'ケース改訂', '--test-design', rev)
  assert.equal(ok.code, 0, ok.error)
  assert.equal((await s.drive({ tests })).stop.stop, 'complete')
  assert.equal(seen.length, 3)
  assert.deepEqual(seen.at(-1), ['U1', ['終了状態 3', '終了状態 2', '終了状態 2']])
})
