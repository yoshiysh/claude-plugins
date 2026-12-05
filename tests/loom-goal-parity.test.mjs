// goal（loom の S2）が今の coverage-build・coverage-audit と同じ入力で同じ照合の結果になることの突き合わせ
// （.agents/skills/goal/references/design.md「同じ入力で同じ結果になることの照らし方」の 1〜3）。
// coverage-* と goal の両方のファイルを読むので、配布物に入らないリポジトリ直下の tests/ に置く。S10 で coverage-* と一緒に消す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, readContract, workflowSource } from '../.agents/skills/ledger/scripts/api.mjs'
import { WORKFLOW_SOURCE as BUILD_WF } from '../.agents/skills/coverage-build/scripts/build-core.mjs'
import { cli as buildCli, drive as buildDrive, mockAgent as buildAgent, setup as buildSetup } from '../.agents/skills/coverage-build/scripts/test-harness.mjs'
import { cli as auditCli } from '../.agents/skills/coverage-audit/scripts/test-harness.mjs'
import { framePathProblems as auditFramePaths } from '../.agents/skills/coverage-audit/scripts/ledger-cli.mjs'
import { framePathProblems as goalFramePaths } from '../.agents/skills/goal/scripts/goal-core.mjs'
import { cli as goalCli, drive as goalDrive, fakeAgent as goalAgent } from '../.agents/skills/goal/scripts/test-harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const GOAL_SCRIPTS = path.join(ROOT, '.agents', 'skills', 'goal', 'scripts')
const GOAL_WF = workflowSource('goal-run.js', new URL('../.agents/skills/goal/scripts/', import.meta.url).href)
const NAMES = ['parseCited', 'citeSources', 'CITE_MIN', 'CITE_RULE', 'citeProblem', 'checkCited', 'checkGoalMap', 'goalGaps', 'readGoalFiles']
// Workflow source の <checks> 区間を new Function で読み込み、<goalmap> の名前を返す。
const checksOf = (file) => {
  const t = readFileSync(file, 'utf8')
  const a = t.indexOf('// <checks>')
  const b = t.indexOf('// </checks>')
  assert.ok(a >= 0 && b > a, `${file} に <checks> 区間がある`)
  return new Function(`${t.slice(a, b)}\nreturn { ${NAMES.join(', ')} }`)()
}
const B = checksOf(BUILD_WF)
const G = checksOf(GOAL_WF)

function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-goal-parity-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const put = (d, name, text) => { mkdirSync(path.dirname(path.join(d, name)), { recursive: true }); writeFileSync(path.join(d, name), text); return path.join(d, name) }
const goalState = (d, name) => { const s = path.join(d, name); mkdirSync(s, { recursive: true }); return s }

// ---------------- 1. 関数 ----------------

const REQUEST = '値を計算する関数を作り、使い方を書いてほしい'
const DECISIONS = '- 入力が 1 なら 2 を返す\n- 依存を足さない\n'
const GOAL = `- G1: 値を計算する関数と、その使い方の文書 〔request: ${REQUEST}〕\n`
const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
const SPEC_CRITERIA = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 入力が負の数なら 0 を返す 〔spec: 入力が負の数なら 0 を返す〕\n- AC3: 結果は整数 〔spec: 結果は整数で返す〕\n'
const READ_CASES = [
  { goal: GOAL, criteria: '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n', constraints: '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n', request: REQUEST, decisions: DECISIONS },
  { goal: '- G1: 値を計算する関数と、その使い方の文書\n', request: REQUEST, decisions: DECISIONS },
  { goal: '- G1: 値を計算する関数と、その使い方の文書 〔request: 依頼文のどこにも無い架空の一文である〕\n', request: REQUEST, decisions: DECISIONS },
  { goal: '- G1: 値を計算する関数 〔memo: 値を計算する関数を作り、使い方を書いてほしい〕\n', request: REQUEST, decisions: DECISIONS },
  { goal: '値を計算する関数と、その使い方の文書\n', request: REQUEST, decisions: DECISIONS },
  { goal: GOAL, constraints: '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n', request: REQUEST },
  { goal: GOAL, criteria: SPEC_CRITERIA, request: REQUEST, decisions: DECISIONS, spec: SPEC },
  { goal: GOAL, criteria: SPEC_CRITERIA, request: REQUEST, decisions: DECISIONS },
  { goal: GOAL, criteria: '- AC2: 負の数 〔spec: 負の数なら 0〕\n', request: REQUEST, decisions: DECISIONS, spec: SPEC },
  { goal: GOAL, criteria: '- AC1: 整数 〔spec: 結果は整数で返す〕\n- AC1: 重複 〔spec: 入力が負の数なら 0 を返す〕\n', request: REQUEST, decisions: '- \n- K1:\n- 入力が 1 なら 2 を返す\n', spec: '# 仕様\n\n- RS-004: 結果は整数で返す\n' },
]
const OUTCOME_CASES = [
  { outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1', 'AC1', 'D1'] }] },
  { outcomes: [{ outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] }, { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] }] },
  { outcomes: [{ outcome: '架空の成果', quotes: [{ source: 'request', quote: '依頼文に無い架空の成果を求める一文' }], items: [] }] },
  { outcomes: [{ outcome: '関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G9'] }] },
  { outcomes: [{ outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }], items: [] }] },
  { outcomes: [{ outcome: '', quotes: [], items: [] }] },
  { outcomes: [] },
  null,
]

test('1. 関数: <goalmap> の関数の返り値と CITE_RULE・CITE_MIN が coverage-build と goal で同じ', () => {
  assert.equal(G.CITE_MIN, B.CITE_MIN)
  assert.equal(G.CITE_RULE, B.CITE_RULE)
  for (const c of READ_CASES) {
    assert.deepEqual(G.readGoalFiles(c), B.readGoalFiles(c), JSON.stringify(c))
    for (const [text, prefix] of [[c.goal, 'G'], [c.criteria, 'AC'], [c.decisions, 'K']]) assert.deepEqual(G.parseCited(text, prefix), B.parseCited(text, prefix))
  }
  const sourcesList = [
    { request: REQUEST, decisions: DECISIONS },
    { request: '値を計算する関数を作り、使い方を書いてほしい\n短い依頼の行', decisions: '- Q1 への利用者の回答: 実装レビューの前だけ\n- 入力が 1 なら 2 を返す' },
    { request: REQUEST, decisions: DECISIONS, spec: SPEC },
    { request: '値を計算する関数を作り、使い方を書いてほしい。\n\n  直してやり直す  \nなお依存は足さない\n' },
  ]
  const quotes = [
    ['decisions', 'Q1 への利用者の回答: 実装レビューの前だけ'], ['decisions', '実装レビューの前だけ'], ['decisions', '入力が 1 なら 2 を返す'], ['request', '短い依頼の行'],
    ['request', '短い依頼'], ['decisions', 'この文は無い引用の文です'], ['spec', '入力が負の数なら 0 を返す'], ['spec', 'R2: 結果は整数で返す'], ['memo', REQUEST],
    ['request', '直してやり直す'], ['request', '直して'], ['request', '直してやり直す なお'], ['request', ''],
  ]
  const items = B.readGoalFiles(READ_CASES[6]).criteria
  for (const sources of sourcesList) {
    const bs = B.citeSources(sources)
    const gs = G.citeSources(sources)
    assert.deepEqual(gs, bs)
    for (const [source, quote] of quotes) assert.deepEqual(G.citeProblem({ source, quote }, gs), B.citeProblem({ source, quote }, bs), `${source}: ${quote}`)
    assert.deepEqual(G.checkCited(items, gs), B.checkCited(items, bs))
    for (const rep of OUTCOME_CASES) {
      assert.deepEqual(G.checkGoalMap(rep, ['G1', 'AC1', 'D1'], gs), B.checkGoalMap(rep, ['G1', 'AC1', 'D1'], bs), JSON.stringify(rep))
      assert.deepEqual(G.checkGoalMap(rep, ['G1'], undefined), B.checkGoalMap(rep, ['G1'], undefined))
    }
  }
  for (const rep of OUTCOME_CASES) assert.deepEqual(G.goalGaps(rep), B.goalGaps(rep))
})

test('1. 関数: framePathProblems は coverage-audit の export と goal-core の export で同じ配列', (t) => {
  const d = tmp(t)
  put(d, 'repo/src/old.mjs', 'export const old = 1\n')
  put(d, 'repo/src/extra.md', '# 別\n')
  put(d, 'repo/ref/decision.md', '# 参照\n')
  const repo = path.join(d, 'repo')
  const g = (text) => [{ id: 'G1', text }]
  const cases = [
    [{ goal: g('src/old.mjs の値を直す'), criteria: [], constraints: [] }, { repo, targets: [], contexts: [] }],
    [{ goal: g('依頼の値を直す'), criteria: [{ id: 'AC1', text: 'src/old.mjs の値を直す' }], constraints: [{ id: 'D1', text: 'src/extra.md の形を変えない' }] }, { repo, targets: [], contexts: [] }],
    [{ goal: g('src/old.mjs と ref/decision.md と src/none.mjs'), criteria: [], constraints: [] }, { repo, targets: [path.join(repo, 'src', 'old.mjs')], contexts: [path.join(repo, 'ref', 'decision.md')] }],
    [{ goal: g('src/extra.md の手順'), criteria: [], constraints: [] }, { repo, targets: [], contexts: [path.join(repo, 'src', 'extra.md')] }],
  ]
  for (const [items, opts] of cases) assert.deepEqual(goalFramePaths(items, opts), auditFramePaths(items, opts), JSON.stringify(items))
})

// ---------------- 2. init ----------------

const pick = (r) => ({ code: r.code, problems: r.problems })
// build の形の init（--mode create。--input は goal では --context）と goal の init を同じ入力で流し、終了状態と problems を比べる。
function initBoth(t, files, { buildArgs = [], goalArgs = [], mode = 'create' } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  put(d, 'repo/src/old.mjs', 'export const old = 1 // 既にあるファイルの本文の行\n')
  const all = { 'request.md': REQUEST, 'decisions.md': DECISIONS, 'goal.md': GOAL, 'material.md': '# 材料\n\n材料の本文の行。値は入力に 1 を足して返す。\n', ...files }
  const flags = { 'goal.md': '--goal', 'request.md': '--request', 'decisions.md': '--decisions', 'spec.md': '--spec', 'criteria.md': '--criteria', 'constraints.md': '--constraints' }
  const argv = []
  for (const [name, text] of Object.entries(all)) if (text !== null) { const f = put(path.join(d, 'in'), name, text); if (flags[name]) argv.push(flags[name], f) }
  const material = path.join(d, 'in', 'material.md')
  const ctx = (x) => (typeof x === 'function' ? x({ repo, material }) : x)
  const b = buildCli('init', '--state', path.join(d, 'build-state'), '--mode', mode, '--repo', repo, ...argv, '--input', material, ...ctx(buildArgs))
  const gs = goalState(d, 'goal-state')
  const g = goalCli('init', '--state', gs, '--repo', repo, ...argv, '--context', material, ...ctx(goalArgs))
  return { b, g, gs, d }
}

test('2. init（coverage-build から写したケース）: 引用の無い項目・逐語で無い引用・引用元の外・「- 」で始まらない行・決定の記録の無い decisions の引用で、終了状態と problems が同じ', (t) => {
  for (const goal of ['- G1: 値を計算する関数と、その使い方の文書\n', '- G1: 値を計算する関数と、その使い方の文書 〔request: 依頼文のどこにも無い架空の一文である〕\n',
    '- G1: 値を計算する関数 〔memo: 値を計算する関数を作り、使い方を書いてほしい〕\n', '値を計算する関数と、その使い方の文書\n']) {
    const { b, g } = initBoth(t, { 'goal.md': goal })
    assert.equal(b.code, 2, JSON.stringify(b))
    assert.deepEqual(pick(g), pick(b), goal)
  }
  const { b, g } = initBoth(t, { 'decisions.md': null, 'constraints.md': '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n' })
  assert.equal(b.code, 2)
  assert.deepEqual(pick(g), pick(b))
})

test('2. init（coverage-build の build.test:388 から写したケース）: 依頼文の短い 1 行の全体を引く目標で、終了状態と problems が同じ', (t) => {
  const { b, g } = initBoth(t, { 'request.md': '値を計算する関数を作り、使い方を書いてほしい。\n\n  直してやり直す  \nなお依存は足さない\n', 'goal.md': '- G1: 直してやり直す 〔request: 直してやり直す〕\n', 'decisions.md': null })
  assert.deepEqual(pick(g), pick(b))
  assert.equal(g.code, 0, JSON.stringify(g))
})

test('2. init（coverage-build の goal-spec から写したケース）: 仕様の引用の受理と拒否で、終了状態と problems が同じ', (t) => {
  const cases = [
    { 'spec.md': SPEC, 'criteria.md': SPEC_CRITERIA },
    { 'spec.md': '# 仕様\n\n- RS-004: 結果は整数で返す\n- sp-auth-1: 負なら 0 を返す\n', 'criteria.md': '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 整数 〔spec: 結果は整数で返す〕\n- AC3: 負なら 0 〔spec: 負なら 0 を返す〕\n' },
    { 'criteria.md': SPEC_CRITERIA },
    { 'spec.md': SPEC, 'criteria.md': '- AC2: 負の数 〔spec: 仕様のどこにも無い架空の一文である〕\n' },
    { 'spec.md': SPEC, 'criteria.md': '- AC2: 負の数 〔spec: 負の数なら 0〕\n' },
  ]
  for (const files of cases) {
    const { b, g } = initBoth(t, files)
    assert.deepEqual(pick(g), pick(b), JSON.stringify(files))
  }
})

test('2. init（coverage-build の waves-audit から写したケース）: 本文の path の照合で、終了状態と problems が同じ（--input は --context）', (t) => {
  const word = 'src/old.mjs'
  const req = `${word} の値を直してほしい`
  for (const files of [
    { 'request.md': req, 'goal.md': `- G1: ${word} の値を直す 〔request: ${req}〕\n`, 'decisions.md': null },
    { 'request.md': req, 'goal.md': `- G1: 依頼の値を直す 〔request: ${req}〕\n`, 'criteria.md': `- AC1: ${word} の値を直す 〔request: ${req}〕\n`, 'decisions.md': null },
  ]) {
    const { b, g } = initBoth(t, files)
    assert.equal(b.code, 2, JSON.stringify(b))
    assert.deepEqual(pick(g), pick(b))
  }
  const files = { 'request.md': req, 'goal.md': `- G1: ${word} の値を直す 〔request: ${req}〕\n`, 'decisions.md': null }
  const old = ({ repo }) => path.join(repo, 'src', 'old.mjs')
  const ctx = initBoth(t, files, { buildArgs: (x) => ['--input', old(x)], goalArgs: (x) => ['--context', old(x)] })
  assert.deepEqual(pick(ctx.g), pick(ctx.b))
  assert.equal(ctx.g.code, 0, JSON.stringify(ctx.g))
  const target = initBoth(t, files, { mode: 'update', buildArgs: (x) => ['--target', old(x)], goalArgs: (x) => ['--target', old(x)] })
  assert.deepEqual(pick(target.g), pick(target.b))
  assert.equal(target.g.code, 0, JSON.stringify(target.g))
  const none = initBoth(t, { 'request.md': 'src/none.mjs の値を直してほしい', 'goal.md': '- G1: src/none.mjs の値を直す 〔request: src/none.mjs の値を直してほしい〕\n', 'decisions.md': null })
  assert.deepEqual(pick(none.g), pick(none.b))
  assert.equal(none.g.code, 0)
})

test('2. init: 決定の記録の本文が空の行（「- 」だけ・id だけ）を、coverage-build も goal も受け、goal の契約の decisions に空の項目が無い', async (t) => {
  const decisions = '- 入力が 1 なら 2 を返す\n- \n- K1:\n- 依存を足さない\n'
  const { b, g, gs, d } = initBoth(t, { 'decisions.md': decisions, 'criteria.md': '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n', 'constraints.md': '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n' })
  assert.deepEqual(pick(g), pick(b))
  assert.equal(g.code, 0, JSON.stringify(g))
  const { stop } = await goalDrive(gs, goalAgent(), { out: d })
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  const items = readContract(gs, KIND.GOAL).decisions
  assert.ok(items.every((x) => typeof x.text === 'string' && x.text.trim()), JSON.stringify(items))
  assert.deepEqual(items.map((x) => x.text), ['入力が 1 なら 2 を返す', '依存を足さない'])
})

// coverage-audit の形の init（--target が要るので両方に同じ対象を渡す）と goal の init を比べる。
function initAuditBoth(t, files, { extra = [], repoArg = true } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const doc = put(d, 'repo/src/doc.md', '# 文書\n\n## 節\nこの節は対象の文書の主張を一つだけ述べる本文の行である。\n')
  put(d, 'repo/src/extra.md', '# 別\n\nこの文書は対象に渡さない別の文書の本文の行である。\n')
  put(d, 'repo/ref/decision.md', '# 参照\n\n## 決定\n参照の文書は、書き込みの前に必ず lock を取ると決めている。\n')
  const flags = { 'goal.md': '--goal', 'request.md': '--request', 'decisions.md': '--decisions', 'spec.md': '--spec', 'criteria.md': '--criteria', 'constraints.md': '--constraints' }
  const argv = []
  for (const [name, text] of Object.entries(files)) if (text !== null) argv.push(flags[name], put(path.join(d, 'in'), name, text))
  const more = typeof extra === 'function' ? extra({ repo }) : extra
  const a = auditCli('init', '--state', path.join(d, 'audit-state'), ...argv, '--target', doc, ...(repoArg ? ['--repo', repo] : []), ...more)
  const g = goalCli('init', '--state', goalState(d, 'goal-state'), ...argv, '--target', doc, ...(repoArg ? ['--repo', repo] : []), ...more)
  return { a, g, d, repo, doc, argv }
}
const AUDIT_REQUEST = '対象の文書を観点ごとにレビューしてほしい'
const AUDIT_SPEC = '# 仕様\n\n- R1: 指摘ごとに本文の逐語の引用を付ける\n- R2: 節ごとに読む\n'
const auditGoal = `- G1: 対象の文書を観点ごとに確かめた指摘の一覧 〔request: ${AUDIT_REQUEST}〕\n`
const cite = (text) => text.split('\n').filter((l) => l.trim()).map((l) => `${l} 〔request: ${AUDIT_REQUEST}〕`).join('\n') + '\n'

test('2. init（coverage-audit の goal-spec から写したケース）: 仕様の引用の受理と拒否で、終了状態と problems が同じ', (t) => {
  const base = { 'request.md': AUDIT_REQUEST, 'goal.md': auditGoal }
  for (const files of [
    { ...base, 'spec.md': AUDIT_SPEC, 'criteria.md': '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n' },
    { ...base, 'criteria.md': '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n' },
    { ...base, 'spec.md': AUDIT_SPEC, 'criteria.md': '- AC1: 引用 〔spec: 仕様のどこにも無い架空の一文である〕\n' },
    { ...base, 'spec.md': '# 仕様\n\n- RS-004: 節ごとに読む\n- sp-auth-1: 指摘を返す\n', 'criteria.md': '- AC1: 節ごとに読む 〔spec: 節ごとに読む〕\n- AC2: 指摘を返す 〔spec: 指摘を返す〕\n' },
  ]) {
    const { a, g } = initAuditBoth(t, files)
    assert.deepEqual(pick(g), pick(a), JSON.stringify(files))
  }
})

test('2. init（coverage-audit の frame-paths から写したケース）: 本文の path の照合で、終了状態と problems が同じ', (t) => {
  const base = { 'request.md': AUDIT_REQUEST }
  const cases = [
    [{ ...base, 'goal.md': cite('- G1: src/extra.md の手順も確かめた指摘の一覧') }, []],
    [{ ...base, 'goal.md': cite('- G1: 対象の文書を観点ごとに確かめた指摘の一覧'), 'criteria.md': cite('- AC1: 指摘は src/extra.md の規則にも結ぶ') }, []],
    [{ ...base, 'goal.md': cite('- G1: 対象の文書を観点ごとに確かめた指摘の一覧'), 'constraints.md': cite('- D1: src/extra.md の形を変えない') }, []],
    [{ ...base, 'goal.md': cite('- G1: src/none.md の手順も確かめた指摘の一覧') }, []],
    [{ ...base, 'goal.md': cite('- G1: src/doc.md の手順を確かめた指摘の一覧') }, []],
    [{ ...base, 'goal.md': cite('- G1: ref/decision.md の決定に照らした指摘の一覧') }, ({ repo }) => ['--context', path.join(repo, 'ref', 'decision.md')]],
    [{ ...base, 'goal.md': cite('- G1: src/extra.md の手順も確かめた指摘の一覧') }, ({ repo }) => ['--context', path.join(repo, 'src', 'extra.md')]],
  ]
  for (const [files, extra] of cases) {
    const { a, g } = initAuditBoth(t, files, { extra })
    assert.deepEqual(pick(g), pick(a), JSON.stringify(files))
  }
})

test('2. init（coverage-audit の frame-paths:79 から写したケース）: --repo が無ければ両方とも cwd を基準にし、終了状態と problems が同じ', (t) => {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const doc = put(d, 'repo/src/doc.md', '# 文書\n\n## 節\nこの節は対象の文書の主張を一つだけ述べる本文の行である。\n')
  put(d, 'repo/src/extra.md', '# 別\n\nこの文書は対象に渡さない別の文書の本文の行である。\n')
  const g = put(d, 'in/goal.md', cite('- G1: src/extra.md の手順も確かめた指摘の一覧'))
  const r = put(d, 'in/request.md', AUDIT_REQUEST)
  const run = (cliPath, state) => spawnSync(process.execPath, [cliPath, 'init', '--state', state, '--goal', g, '--request', r, '--target', doc], { cwd: repo, encoding: 'utf8' })
  const a = run(path.join(ROOT, '.agents', 'skills', 'coverage-audit', 'scripts', 'ledger-cli.mjs'), path.join(d, 'audit-state'))
  const o = run(path.join(GOAL_SCRIPTS, 'goal-cli.mjs'), goalState(d, 'goal-state'))
  assert.equal(o.status, a.status, o.stdout + o.stderr)
  assert.equal(a.status, 2)
  assert.deepEqual(JSON.parse(o.stdout).problems, JSON.parse(a.stdout).problems)
})

// ---------------- 3. 照合の流れ ----------------

// coverage-build の setup が作る入力（d の request.md ほか）で goal の init を流す。
function goalFromBuild(t) {
  const { d, repo, state } = buildSetup(t)
  const gs = goalState(d, 'goal-state')
  const f = (n) => path.join(d, n)
  const r = goalCli('init', '--state', gs, '--repo', repo, '--goal', f('goal.md'), '--request', f('request.md'), '--decisions', f('decisions.md'), '--criteria', f('criteria.md'), '--constraints', f('constraints.md'), '--context', f('material.md'))
  assert.equal(r.code, 0, JSON.stringify(r))
  return { d, repo, state, gs }
}
const buildLedger = (state) => JSON.parse(readFileSync(path.join(state, 'build.json'), 'utf8'))
const RESULTS = {
  all: (q) => ({ outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: q.request }], items: q.item_ids }] }),
  gap: () => ({ outcomes: [
    { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
    { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] },
    { outcome: '入力が 1 なら 2', quotes: [{ source: 'decisions', quote: '入力が 1 なら 2 を返す' }], items: [] },
  ] }),
  fake: () => ({ outcomes: [{ outcome: '架空の成果', quotes: [{ source: 'request', quote: '依頼文に無い架空の成果を求める一文' }], items: [] }] }),
  badId: () => ({ outcomes: [{ outcome: '関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G9'] }] }),
}

test('3. 照合の流れ: 成果を全て受け止める返り値で、coverage-build は goal.checked が真で次の段へ進み、goal は complete で unmet が []', async (t) => {
  const { d, state, gs } = goalFromBuild(t)
  await buildDrive(state, buildAgent({ 'goal-check': (p, o) => RESULTS.all(o.inputs) }), { maxSteps: 1 })
  assert.equal(buildLedger(state).goal.checked, true)
  const { stop } = await goalDrive(gs, goalAgent((q) => RESULTS.all(q)), { out: d })
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.deepEqual(readContract(gs, KIND.GOAL).unmet, [])
})

test('3. 照合の流れ: 受け止めない成果がある返り値で、goal の unmet から id を除いた並びが coverage-build の goal_gaps と同じ、questions の id が O1…', async (t) => {
  const { d, state, gs } = goalFromBuild(t)
  const b = await buildDrive(state, buildAgent({ 'goal-check': () => RESULTS.gap() }))
  assert.equal(b.stop.stop, 'needs_input', JSON.stringify(b.stop))
  const { stop } = await goalDrive(gs, goalAgent(() => RESULTS.gap()), { out: d })
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  const unmet = readContract(gs, KIND.GOAL).unmet
  assert.deepEqual(unmet.map(({ outcome, quotes }) => ({ outcome, quotes })), b.stop.goal_gaps)
  assert.deepEqual(stop.questions.map((q) => q.id), b.stop.goal_gaps.map((_, i) => `O${i + 1}`))
  assert.deepEqual(unmet.map((u) => u.id), stop.questions.map((q) => q.id))
})

for (const kind of ['fake', 'badId']) {
  test(`3. 照合の流れ（${kind === 'fake' ? '偽の引用' : '実在しない id'}）: coverage-build の stuck: ['goal'] は goal の attempts:goal、出来事 rejected_output の文が同じ問題を含む`, async (t) => {
    const { d, state, gs } = goalFromBuild(t)
    const b = await buildDrive(state, buildAgent({ 'goal-check': () => RESULTS[kind]() }))
    assert.equal(b.stop.stop, 'needs_input', JSON.stringify(b.stop))
    assert.deepEqual(b.stop.stuck, ['goal'])
    const { stop } = await goalDrive(gs, goalAgent(() => RESULTS[kind]()), { out: d })
    assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
    assert.deepEqual(stop.questions.map((q) => q.id), ['attempts:goal'])
    const src = G.citeSources({ request: REQUEST, decisions: DECISIONS })
    const problems = G.checkGoalMap(RESULTS[kind](), ['G1', 'AC1', 'D1'], src)
    assert.ok(problems.length)
    const bTexts = buildLedger(state).events.filter((e) => e.kind === 'rejected_output').map((e) => e.text).join('\n')
    const gTexts = readContract(gs, KIND.GOAL_STATUS).events.filter((e) => e.kind === 'rejected_output').map((e) => e.text).join('\n')
    for (const p of problems) {
      assert.ok(bTexts.includes(p), `coverage-build の出来事に問題: ${p}\n${bTexts}`)
      assert.ok(gTexts.includes(p), `goal の出来事に同じ問題: ${p}\n${gTexts}`)
    }
  })
}
