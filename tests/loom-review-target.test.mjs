// Issue #416（loom P4）: `review` の対象の解決・種類の決定・検査の導出を、loom/scripts/review-target.mjs の口で確かめる。
// 期待値は Issue の「完了の条件」と設計の表から決める。git は一時の repo と手元の bare repo だけを使い、ネットワークに出ない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync } from 'node:fs'
import path from 'node:path'
import { LAYER_IDS, LedgerError } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import * as playbooks from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { commitOn, fixtureRepo, git, hasCommit, put, withPullRequests } from './helpers/loom-review.mjs'

const { STAGE_SPECS, validateStageSpecs } = playbooks
// 口ごとの不足が 1 つずつのテストの失敗になるよう、テストの中で読む。
const load = () => import('../plugins/loom/skills/loom/scripts/review-target.mjs')
const isLedgerError = (pattern = /./) => (e) => { assert.ok(e instanceof LedgerError, `LedgerError でない: ${e.stack}`); assert.match(e.message, pattern); return true }

// ---------------- 条件 5: 対象の解決 ----------------

test('条件 5: 対象の指定は PR・差分・パスのちょうど 1 種類だけを受ける', async () => {
  const { parseReviewSource } = await load()
  const pr = parseReviewSource({ pr: '416' })
  assert.deepEqual([pr.kind, pr.value], ['pr', '416'])
  assert.deepEqual(parseReviewSource({ diff: 'main...HEAD' }), { kind: 'diff', value: 'main...HEAD' })
  assert.deepEqual(parseReviewSource({ target: ['/r/a.mjs', '/r/src'] }), { kind: 'path', value: ['/r/a.mjs', '/r/src'] })
  for (const none of [{}, { pr: '416', diff: 'a..b' }, { diff: 'a..b', target: ['/r/a.mjs'] }, { pr: '416', target: ['/r/a.mjs'] }]) {
    assert.throws(() => parseReviewSource(none), isLedgerError(), JSON.stringify(none))
  }
})

// first から分かれた 2 つの枝。作業ツリーは feature の先端で、main の先端（s.main）は feature に無いファイルを 1 つ足す。
const RENAMED = Array.from({ length: 12 }, (_, i) => `export const kept${i} = ${i}\n`).join('')
function branched(t) {
  const s = fixtureRepo(t, {
    '.gitignore': '*.log\n', 'src/keep.mjs': 'export const keep = 1\n', 'src/old.mjs': RENAMED, 'src/gone.mjs': 'export const gone = 1\n', 'src/same.mjs': 'export const same = 1\n',
  })
  s.main = commitOn(s.repo, s.first, { 'src/zmain.mjs': 'export const onMain = 1\n' }, s.dir)
  put(s.repo, 'src/keep.mjs', 'export const keep = 2\n')
  put(s.repo, 'docs/note.txt', 'メモ\n')
  git(s.repo, ['mv', 'src/old.mjs', 'src/renamed.mjs'])
  git(s.repo, ['rm', '-q', 'src/gone.mjs'])
  symlinkSync('keep.mjs', path.join(s.repo, 'src/alias.mjs'))
  mkdirSync(path.join(s.repo, 'vendor/lib'), { recursive: true })
  git(s.repo, ['add', '-A'])
  git(s.repo, ['update-index', '--add', '--cacheinfo', `160000,${s.first},vendor/lib`])
  git(s.repo, ['commit', '-q', '-m', 'feature'])
  s.feature = git(s.repo, ['rev-parse', 'HEAD'])
  // 追跡していないファイルは差分の対象にならず、作業ツリーの食い違いにも数えない。
  put(s.repo, 'src/draft.mjs', 'export const draft = 1\n')
  put(s.repo, 'src/debug.log', '無視されるファイル\n')
  return s
}
const DIFF = { files: ['docs/note.txt', 'src/keep.mjs', 'src/renamed.mjs'], removed: ['src/gone.mjs', 'src/old.mjs'], special: ['src/alias.mjs', 'vendor/lib'] }

test('条件 5: 差分の範囲を基点とファイルの集合に解き、A..B は A から、A...B は A と B の merge-base から比べ、改名は削除と追加になる', async (t) => {
  const { resolveReviewTarget } = await load()
  const s = branched(t)
  for (const [value, base, removed] of [
    [`${s.main}..${s.feature}`, s.main, [...DIFF.removed, 'src/zmain.mjs']],
    [`${s.main}...${s.feature}`, s.first, DIFF.removed],
  ]) {
    const source = { kind: 'diff', value }
    assert.deepEqual(resolveReviewTarget({ repo: s.repo, source }), { source: { ...source, base, head: s.feature }, ...DIFF, removed }, value)
  }
})

test('条件 5: パスはファイルをそのまま、ディレクトリは追跡するファイルと無視されない未追跡のファイルに解き、基点は HEAD になる', async (t) => {
  const { resolveReviewTarget } = await load()
  const s = branched(t)
  const source = { kind: 'path', value: ['src', 'vendor', 'docs/note.txt'].map((p) => path.join(s.repo, p)) }
  assert.deepEqual(resolveReviewTarget({ repo: s.repo, source }), {
    source: { ...source, base: s.feature, head: null },
    files: ['docs/note.txt', 'src/draft.mjs', 'src/keep.mjs', 'src/renamed.mjs', 'src/same.mjs'], removed: [], special: DIFF.special,
  })
})

test('条件 5: PR は手元に無い base を取ってきて、base の先端でなく merge-base から head までの差分に解く', async (t) => {
  const { resolveReviewTarget } = await load()
  const s = withPullRequests(t, branched(t))
  assert.equal(hasCommit(s.repo, s.advanced), false, '前提: base の先端は手元に無い')
  const got = resolveReviewTarget({ repo: s.repo, source: { kind: 'pr', value: '7' } })
  assert.deepEqual({ ...got, source: { base: got.source.base, head: got.source.head } }, { source: { base: s.first, head: s.feature }, ...DIFF })
})

for (const [label, make, pattern] of [
  ['追跡するファイルの作業ツリーが B と違う差分', (s) => { put(s.repo, 'src/keep.mjs', 'export const keep = 3\n'); return { kind: 'diff', value: `${s.first}..${s.feature}` } }, /--repo/],
  ['作業ツリーでない B を指す差分', (s) => ({ kind: 'diff', value: `${s.first}..${s.main}` }), /--repo/],
  ['手元に無く、作業ツリーとも違う head の PR', () => ({ kind: 'pr', value: '8' }), /--repo/],
  ['取ってこられない commit を指す PR', () => ({ kind: 'pr', value: '9' }), /./],
  ['無い版を指す差分', () => ({ kind: 'diff', value: 'no-such-rev..HEAD' }), /no-such-rev/],
  ['無いパス', (s) => ({ kind: 'path', value: [path.join(s.repo, 'src/missing.mjs')] }), /missing\.mjs/],
]) {
  test(`条件 5: ${label}は、理由を付けて拒む`, async (t) => {
    const { resolveReviewTarget } = await load()
    const s = withPullRequests(t, branched(t))
    const source = make(s)
    assert.throws(() => resolveReviewTarget({ repo: s.repo, source }), isLedgerError(pattern))
  })
}

// ---------------- 条件 6: 種類の決定 ----------------

test('条件 6: 種類は利用者の指定・黒板の契約・path の規則の順に決め、どれにも当たらないファイルは既定の種類に倒さない', async () => {
  const { classifyFiles } = await load()
  const byPath = {
    prd: ['docs/requirements/refund.md', 'docs/requirements/a/b.md'],
    spec: ['docs/specifications/refund.md'],
    test: ['src/app.test.mjs', 'web/view.spec.ts', 'pkg/store_test.go', 'py/test_store.py', 'tests/helper.mjs', 'test/helper.py', 'src/__tests__/x.js'],
    // 名前やディレクトリの一部が test でも、テストの名前でなければ実装。
    impl: ['src/app.mjs', 'src/latest.mjs', 'src/contest/x.mjs'],
  }
  const unknown = ['README.md', 'docs/requirements/figure.png', 'other/docs/requirements/x.md', 'tests/data.txt']
  const files = [...Object.values(byPath).flat(), ...unknown].sort()
  const got = classifyFiles({ files, layerFiles: {}, design: null, testDesign: null })
  const want = Object.entries(byPath).flatMap(([layer, xs]) => xs.map((p) => ({ path: p, layer, rule: 'path' })))
  const byName = (a, b) => (a.path < b.path ? -1 : 1)
  assert.deepEqual([...got.targets].sort(byName), want.sort(byName))
  assert.deepEqual([...got.undetermined].sort(), unknown)

  // 後の規則なら別の種類になるファイルで、先の規則が勝つことを確かめる。
  const ordered = classifyFiles({
    files: ['lib/run.mjs', 'notes/plan.md', 'src/both.mjs', 'src/check.mjs', 'tests/gen.mjs'],
    layerFiles: { prd: ['notes/plan.md'], test: ['src/both.mjs'] },
    design: { units: [{ paths: ['tests/gen.mjs', 'src/both.mjs'], tests: ['src/check.mjs'] }] },
    testDesign: { units: [{ tests: ['lib/run.mjs'] }] },
  })
  assert.deepEqual(ordered, {
    targets: [
      { path: 'lib/run.mjs', layer: 'test', rule: 'contract' },
      { path: 'notes/plan.md', layer: 'prd', rule: 'explicit' },
      { path: 'src/both.mjs', layer: 'test', rule: 'explicit' },
      { path: 'src/check.mjs', layer: 'test', rule: 'contract' },
      { path: 'tests/gen.mjs', layer: 'impl', rule: 'contract' },
    ],
    undetermined: [],
  })
})

// ---------------- 条件 6: 検査の導出 ----------------

const ALL = LAYER_IDS.filter((l) => l !== 'goal' && l !== 'analysis')
const runAll = () => null
// 検査の名前 → 由来（段:手）。
const originsOf = (list) => Object.fromEntries(list.map((c) => [c.check, c.origins.map((o) => `${o.stage}:${o.hand}`).sort()]))

test('条件 6: 検査は対象の種類を作る段から由来つきで導き、同じ名前は 1 つにまとめ、前提の欠けたものは理由つきで流せなかった検査に移す', async () => {
  const { deriveCheckSpec } = await load()
  const { spec, checks, not_run: notRun } = deriveCheckSpec({ layers: ALL, stageSpecs: STAGE_SPECS, lacking: (c) => (c === 'test_ownership' ? 'テストの設計が無い' : null) })
  // `before` は実装の前にだけ意味を持つので、流す検査にも流せなかった検査にも入らない。
  assert.deepEqual(originsOf(checks), {
    case_coverage: ['prd:4', 'spec:4'], design_spec: ['impl:2'], design_trace: ['impl:2'], impl_ownership: ['impl:4'], impl_tests: ['impl:4'], repro: ['impl:4', 'test:4'],
  })
  assert.deepEqual(notRun, [{ check: 'test_ownership', origins: [{ stage: 'test', hand: 4 }], reason: 'テストの設計が無い' }])
  assert.deepEqual([...spec.checks.hand4.machine].sort(), ['case_coverage', 'design_spec', 'design_trace', 'impl_ownership', 'impl_tests'])
  assert.deepEqual([spec.checks.hand4.llm, spec.checks.hand4.repro, spec.verifyOnly, spec.designer, spec.generator], ['audit', true, true, null, null])
  assert.deepEqual(validateStageSpecs({ ...STAGE_SPECS, check: spec }), [])

  const prdOnly = deriveCheckSpec({ layers: ['prd'], stageSpecs: STAGE_SPECS, lacking: runAll })
  assert.deepEqual(originsOf(prdOnly.checks), { case_coverage: ['prd:4'] })
  assert.notEqual(prdOnly.spec.checks.hand4.repro, true, '再現を持つ段の対象が無ければ再現を流さない')

  const noRepro = deriveCheckSpec({ layers: ['impl'], stageSpecs: STAGE_SPECS, lacking: (c) => (c === 'repro' ? '--no-exec' : null) })
  assert.notEqual(noRepro.spec.checks.hand4.repro, true)
  assert.deepEqual(originsOf(noRepro.not_run), { repro: ['impl:4'] })
})

test('条件 6: 段の data に検査と配列の欄を足すと、check の側を変えずに check にも入る', async () => {
  const { deriveCheckSpec } = await load()
  const extend = (stage, hand, extra) => ({ ...STAGE_SPECS[stage], checks: { ...STAGE_SPECS[stage].checks, [hand]: { ...STAGE_SPECS[stage].checks[hand], ...extra } } })
  const stageSpecs = { ...STAGE_SPECS, spec: extend('spec', 'hand4', { lenses: ['s1'] }), test: extend('test', 'hand4', { machine: ['test_ownership', 'added_check'], lenses: ['t1', 't2'] }) }
  const { spec, checks } = deriveCheckSpec({ layers: ['spec', 'test'], stageSpecs, lacking: runAll })
  assert.deepEqual(originsOf(checks).added_check, ['test:4'])
  assert.ok(spec.checks.hand4.machine.includes('added_check'), JSON.stringify(spec.checks.hand4))
  assert.deepEqual([...spec.checks.hand4.lenses].sort(), ['s1', 't1', 't2'])
})

test('#414 条件 7: check の手 4 の観点は対象の層を作る手の観点をつないだ束になり、観点の無い層だけなら空の束になる', async () => {
  const { deriveCheckSpec } = await load()
  for (const [layers, ids] of [[['test', 'design'], ['boundary-fit', 'model-fit', 'test-oracle']], [['prd'], []], [['impl'], []]]) {
    const { spec, checks, not_run: notRun } = deriveCheckSpec({ layers, stageSpecs: STAGE_SPECS, lacking: runAll })
    const { lenses, machine, trace } = spec.checks.hand4
    assert.deepEqual(lenses?.map((l) => l.id).sort(), ids, layers.join('・'))
    assert.equal(trace, undefined)
    assert.ok(![...machine, ...[...checks, ...notRun].map((c) => c.check)].includes('test_design'), 'テストの設計の照合は、テストを対象にした review に入らない')
    assert.deepEqual(validateStageSpecs({ ...STAGE_SPECS, check: spec }), [])
  }
})

test('条件 6: 導かれ得る全ての検査に前提の行があり、実装の前にだけ意味を持つ検査は段の表に在る', async () => {
  const { deriveCheckSpec } = await load()
  const { CHECK_NEEDS, PRE_GENERATION_CHECKS } = playbooks
  const { checks } = deriveCheckSpec({ layers: ALL, stageSpecs: STAGE_SPECS, lacking: runAll })
  for (const name of Object.keys(originsOf(checks))) {
    assert.ok(Object.hasOwn(CHECK_NEEDS, name), `${name} の前提の行が無い（前提が無い検査は [] と明示する）`)
    assert.ok(Array.isArray(CHECK_NEEDS[name]) && CHECK_NEEDS[name].every((x) => typeof x === 'string' && x), `${name}: ${JSON.stringify(CHECK_NEEDS[name])}`)
  }
  assert.ok([...PRE_GENERATION_CHECKS].includes('before'))
  const known = Object.values(STAGE_SPECS).flatMap((x) => [x.checks.hand2, x.checks.hand4]).flatMap((h) => (h ? h.machine : []))
  for (const name of PRE_GENERATION_CHECKS) assert.ok(known.includes(name), `段の表に無い検査: ${name}`)
})
