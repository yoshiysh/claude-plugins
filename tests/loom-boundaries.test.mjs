// #261: 方式設計の依存と分離を import の辺で照らす純関数（ledger の boundaryRulesOf・boundaryProblems・mergeBoundaryRules・boundaryTestOf）。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as api from '../plugins/loom/skills/ledger/scripts/api.mjs'

const A = 'src/a.mjs'
const B = 'src/b.mjs'
const C = 'src/c.mjs'
const TEST_PATH = 'tests/design-boundaries.test.mjs'

const unit = (id, paths, depends_on = [], kind = 'code') => ({ id, kind, paths, tests: [], test_uses: [], depends_on })
const designOf = (units, pure = [], extra = {}) => ({ units, boundaries: { test: TEST_PATH, pure, reason: pure.length ? '' : '無い', removes: [], ...extra } })
const rule = (allow, pure = false) => ({ allow: [...allow].sort(), pure })

// repo は path → 本文。only を省けば全てを照らす。
function problemsOf(repo, files, only) {
  const readText = (p) => (Object.hasOwn(repo, p) ? repo[p] : null)
  const ps = only ? api.boundaryProblems(files, readText, { only }) : api.boundaryProblems(files, readText)
  assert.ok(Array.isArray(ps) && ps.every((p) => typeof p === 'string'), JSON.stringify(ps))
  return ps
}
const names = (ps, ...parts) => ps.some((p) => parts.every((x) => p.includes(x)))
const assertNames = (ps, ...parts) => assert.ok(names(ps, ...parts), `${parts.join(' と ')} を挙げる違反が無い: ${JSON.stringify(ps)}`)

// ---------------- boundaryRulesOf ----------------

test('boundaryRulesOf: allow は同じ単位と推移的な依存先の JS/TS のファイル（整列）、pure は単位の宣言、対象外の拡張子は unchecked', () => {
  const r = api.boundaryRulesOf(designOf([
    unit('U1', ['src/z.mjs', 'src/a.ts']),
    unit('U2', ['src/m.mjs'], ['U1']),
    unit('U3', ['src/k.mjs', 'src/k.py', 'src/k.css'], ['U2']),
    unit('U4', ['src/free.mjs']),
    unit('U5', ['docs/x.md'], ['U3'], 'doc'),
  ], ['U1', 'U4']))
  assert.deepEqual(Object.keys(r).sort(), ['files', 'unchecked'])
  assert.deepEqual([...r.unchecked].sort(), ['src/k.css', 'src/k.py'], 'doc の単位のファイルは code の対象外に数えない')
  assert.deepEqual(Object.keys(r.files).sort(), ['src/a.ts', 'src/free.mjs', 'src/k.mjs', 'src/m.mjs', 'src/z.mjs'])
  for (const x of Object.values(r.files)) {
    assert.deepEqual(Object.keys(x).sort(), ['allow', 'pure'])
    assert.deepEqual(x.allow, [...x.allow].sort(), 'allow は整列している')
  }
  // allow は自分自身の path を含む。
  assert.deepEqual(Object.fromEntries(Object.entries(r.files).map(([p, x]) => [p, x.allow])), {
    'src/a.ts': ['src/a.ts', 'src/z.mjs'],
    'src/z.mjs': ['src/a.ts', 'src/z.mjs'],
    'src/m.mjs': ['src/a.ts', 'src/m.mjs', 'src/z.mjs'],
    'src/k.mjs': ['src/a.ts', 'src/k.mjs', 'src/m.mjs', 'src/z.mjs'],
    'src/free.mjs': ['src/free.mjs'],
  })
  assert.deepEqual(Object.fromEntries(Object.entries(r.files).map(([p, x]) => [p, x.pure])), {
    'src/a.ts': true, 'src/free.mjs': true, 'src/k.mjs': false, 'src/m.mjs': false, 'src/z.mjs': true,
  })
})

test('boundaryRulesOf: JS/TS の拡張子は 8 つで、似た名前は対象外になる', () => {
  const js = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'].map((e) => `src/x${e}`)
  const other = ['src/x.json', 'src/x.py', 'src/x.vue', 'src/js', 'src/x.ts.txt']
  const r = api.boundaryRulesOf(designOf([...js, ...other].map((p, i) => unit(`U${i + 1}`, [p]))))
  assert.deepEqual(Object.keys(r.files).sort(), [...js].sort())
  assert.deepEqual([...r.unchecked].sort(), [...other].sort())
})

test('boundaryRulesOf: removes（この変更で外す import）は規則を緩めない', () => {
  const units = [unit('U1', [A]), unit('U2', [B], ['U1'])]
  assert.deepEqual(api.boundaryRulesOf(designOf(units, [], { removes: [{ from: A, to: B }] })), api.boundaryRulesOf(designOf(units)))
})

// ---------------- 規則 ----------------

test('規則 1: 依存の閉包にあるファイルの import は通り、無いファイルの import は違反になる（逆向きを含む）', () => {
  const { files } = api.boundaryRulesOf(designOf([unit('U1', [A]), unit('U2', [B], ['U1']), unit('U3', [C], ['U2'])]))
  const ok = { [A]: 'export const a = 1\n', [B]: "import { a } from './a.mjs'\n", [C]: "import './b.mjs'\nimport { a } from './a.mjs'\n" }
  assert.deepEqual(problemsOf(ok, files), [], '直接と推移的な依存先は通る')
  const back = problemsOf({ ...ok, [A]: "import { b } from './b.mjs'\n" }, files)
  assertNames(back, A, B)
  assert.equal(names(back, C), false, '違反の無いファイルを挙げない')
})

test('規則 1: 同じ単位のファイルどうしの import は通る', () => {
  const { files } = api.boundaryRulesOf(designOf([unit('U1', [A, B])]))
  assert.deepEqual(problemsOf({ [A]: "import './b.mjs'\n", [B]: "import './a.mjs'\n" }, files), [])
})

test('規則 1: 依存の外の単位のファイルがまだ無くても、その import は違反になる（先に実装する単位の提出）', () => {
  const { files } = api.boundaryRulesOf(designOf([unit('U1', [A]), unit('U2', [B], ['U1'])]))
  assertNames(problemsOf({ [A]: "import { b } from './b.mjs'\n" }, files, [A]), A, B)
  assert.deepEqual(problemsOf({ [B]: "import { a } from './a.mjs'\n" }, files, [B]), [], '依存先がまだ無いことは、照らす側の違反でない')
})

test('規則 2: pure の単位から pure でない単位への import は、依存にあっても違反になり、pure どうしは通る', () => {
  const repo = { [A]: "import './b.mjs'\n", [B]: 'export {}\n' }
  assertNames(problemsOf(repo, { [A]: rule([A, B], true), [B]: rule([B], false) }), A, B)
  assert.deepEqual(problemsOf(repo, { [A]: rule([A, B], true), [B]: rule([B], true) }), [])
  assert.deepEqual(problemsOf(repo, { [A]: rule([A, B], false), [B]: rule([B], true) }), [])
})

for (const name of ['path', 'url', 'util', 'assert', 'buffer', 'string_decoder', 'querystring', 'crypto', 'assert/strict', 'path/posix', 'util/types']) {
  test(`規則 2: pure の単位は builtin の ${name} を使える（node: の有無によらない）`, () => {
    for (const spec of [name, `node:${name}`]) assert.deepEqual(problemsOf({ [A]: `import x from '${spec}'\n` }, { [A]: rule([A], true) }), [], spec)
  })
}
for (const name of ['fs', 'fs/promises', 'child_process', 'http', 'https', 'net', 'os', 'process', 'timers', 'timers/promises', 'worker_threads', 'perf_hooks', 'module']) {
  test(`規則 2: pure の単位の builtin ${name} は違反で（node: の有無によらない）、pure でない単位は使える`, () => {
    for (const spec of [name, `node:${name}`]) {
      const repo = { [A]: `import x from '${spec}'\n` }
      assertNames(problemsOf(repo, { [A]: rule([A], true) }), A, name)
      assert.deepEqual(problemsOf(repo, { [A]: rule([A], false) }), [], spec)
    }
  })
}

test('規則 2: node: でしか読めない builtin も違反で、同じ名前の package と npm の package は見ない', () => {
  const pure = { [A]: rule([A], true) }
  assertNames(problemsOf({ [A]: "import test from 'node:test'\n" }, pure), A, 'test')
  assert.deepEqual(problemsOf({ [A]: "import test from 'test'\nimport _ from 'lodash'\nimport y from '@scope/pkg/sub'\n" }, pure), [])
})

test('規則 3: 照らすファイルの欠けは違反になり、only の外の欠けは挙げない。空のファイルは欠けでない', () => {
  const files = { [A]: rule([A]), [B]: rule([B]) }
  const ps = problemsOf({ [A]: '' }, files)
  assertNames(ps, B)
  assert.equal(names(ps, A), false)
  assert.deepEqual(problemsOf({ [A]: '' }, files, [A]), [])
})

test('only: 挙げた path の違反だけを返す', () => {
  const files = { [A]: rule([A]), [B]: rule([B]), [C]: rule([C]) }
  const repo = { [A]: "import './c.mjs'\n", [B]: "import './c.mjs'\n", [C]: '' }
  const ps = problemsOf(repo, files, [B])
  assertNames(ps, B, C)
  assert.equal(names(ps, A), false)
  assertNames(problemsOf(repo, files), A, C)
  assert.deepEqual(problemsOf(repo, files, []), [])
})

// ---------------- 所有外のファイルを介した到達 ----------------

const ABC = { [A]: rule([A, B]), [B]: rule([B]), [C]: rule([C]) }
const FULL = { [A]: '', [B]: '', [C]: '' }

// 依存の規則は直接の import だけを見る。介した到達を見るのは pure の規則だけ。
const PURE_ABC = { ...ABC, [A]: rule([A, B], true) }

test('所有外のファイルを介した到達: 依存の外の単位に届いても依存の規則では違反にせず、直接の import は違反にする', () => {
  const via = { ...FULL, [A]: "import '../lib/one.mjs'\n", 'lib/one.mjs': "export * from './two.mjs'\n", 'lib/two.mjs': "import '../src/c.mjs'\n" }
  assert.deepEqual(problemsOf(via, ABC), [])
  assertNames(problemsOf(via, PURE_ABC), A, C)
  assert.deepEqual(problemsOf(via, { ...PURE_ABC, [C]: rule([C], true) }), [], 'pure どうしなら、介した先が依存の外でもよい')
  assertNames(problemsOf({ ...via, [A]: "import '../lib/one.mjs'\nimport './c.mjs'\n" }, ABC), A, C)
})

test('所有外のファイルを介した到達: 既存の再 export（barrel）で両向きに届く 2 単位は通る', () => {
  const files = { [A]: rule([A]), [B]: rule([A, B]) }
  const repo = { [A]: "import { b } from './index.mjs'\n", [B]: "import { a } from './index.mjs'\n", 'src/index.mjs': "export * from './a.mjs'\nexport * from './b.mjs'\n" }
  assert.deepEqual(problemsOf(repo, files), [])
  assertNames(problemsOf(repo, { ...files, [A]: rule([A], true) }), A, B)
})

test('所有外のファイルを介した到達: 循環する所有外のファイルでも止まり、その先の違反を見つける', { timeout: 10_000 }, () => {
  const loop = (tail) => ({ ...FULL, [A]: "import './p.mjs'\n", 'src/p.mjs': "import './q.mjs'\n", 'src/q.mjs': `import './p.mjs'\nimport './q.mjs'\n${tail}` })
  assert.deepEqual(problemsOf(loop(''), PURE_ABC), [])
  assertNames(problemsOf(loop("import './c.mjs'\n"), PURE_ABC), A, C)
})

test('所有外のファイルを介した到達: 単位のファイルの先は辿らない（その辺はそのファイルの側で照らす）', () => {
  const repo = { ...FULL, [A]: "import './b.mjs'\n", [B]: "import './c.mjs'\n" }
  assert.deepEqual(problemsOf(repo, ABC, [A]), [])
  assertNames(problemsOf(repo, ABC, [B]), B, C)
})

test('所有外のファイルを介した到達: pure の単位は、介した先の許可外の builtin と pure でない単位で違反になる', () => {
  const files = { [A]: rule([A, B], true), [B]: rule([B], false) }
  const repo = (mid) => ({ [A]: "import './mid.mjs'\n", [B]: '', 'src/mid.mjs': mid })
  assertNames(problemsOf(repo("import { readFileSync } from 'node:fs'\n"), files), A, 'fs')
  assertNames(problemsOf(repo("import './b.mjs'\n"), files), A, B)
  assert.deepEqual(problemsOf(repo("import path from 'node:path'\n"), files), [])
})

test('無いファイル・repo の外・JS/TS でないファイルへの import では落ちず、違反にしない', () => {
  assert.deepEqual(problemsOf({ ...FULL, [A]: "import './nope.mjs'\nimport '../../../out.mjs'\nimport d from './d.json'\n", 'src/d.json': '{ "x": "import \'./c.mjs\'" }' }, ABC), [])
})

// ---------------- 指定子の解決 ----------------

const RESOLVES = [
  ...['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'].map((e) => ['./c', `src/c${e}`]),
  ['./c.config', 'src/c.config.mjs'],
  ['./c', 'src/c/index.mjs'],
  ['./c', 'src/c/index.ts'],
  ['./c/', 'src/c/index.js'],
  ['.', 'src/index.mjs'],
  ['..', 'index.js'],
  ['./sub/../c.mjs', C],
  ['../src/c.mjs', C],
  ['./c.js', 'src/c.ts'],
  ['./c.js', 'src/c.tsx'],
  ['./c.mjs', 'src/c.mts'],
  ['./c.cjs', 'src/c.cts'],
]
for (const [spec, target] of RESOLVES) {
  test(`解決: '${spec}' は ${target} に届く`, () => {
    const from = 'src/a.ts'
    const repo = { [from]: `import x from '${spec}'\n`, [target]: 'export default 1\n' }
    assertNames(problemsOf(repo, { [from]: rule([from]), [target]: rule([target]) }), from, target)
    assert.deepEqual(problemsOf(repo, { [from]: rule([from, target]), [target]: rule([target]) }), [])
  })
}

test('解決: 書いたとおりのファイルがあれば、拡張子を読み替えた別のファイルに解かない', () => {
  const from = 'src/a.ts'
  const repo = { [from]: "import x from './c.js'\n", 'src/c.js': '', 'src/c.ts': '' }
  assert.deepEqual(problemsOf(repo, { [from]: rule([from]), 'src/c.ts': rule(['src/c.ts']) }), [])
})

// ---------------- 字句 ----------------

const REAL = {
  '名前つき': "import { c } from './c.mjs'",
  '既定': "import c from './c.mjs'",
  '既定と名前つき': "import c, { d as e } from './c.mjs'",
  namespace: "import * as c from './c.mjs'",
  '副作用だけ': "import './c.mjs'",
  '二重引用符': 'import { c } from "./c.mjs"',
  '空白なし': "import{c}from'./c.mjs'",
  '複数行': "import {\n  c,\n  d,\n} from\n  './c.mjs'",
  '途中のコメント': "import /* ' */ { c } // from './z.mjs'\n  from /* \" */ './c.mjs'",
  '同じ行の 2 つ目': "import './b.mjs'; import './c.mjs'",
  'shebang の後': "#!/usr/bin/env node\nimport './c.mjs'",
  'export 名前つき': "export { c as d } from './c.mjs'",
  'export *': "export * from './c.mjs'",
  'export * as': "export * as c from './c.mjs'",
  'import()': "const c = await import('./c.mjs')",
  'import() の空白とコメント': "const c = import ( /* x */ './c.mjs' )",
  'require()': "const c = require('./c.mjs')",
  '関数の中の import()': "function f() { if (x) { return import('./c.mjs') } }",
  'テンプレートの ${} の中': "const s = `a ${await import('./c.mjs')} b`",
  '入れ子のテンプレートの ${} の中': "const s = `a ${`b ${import('./c.mjs')}`} c`",
  '${} の中の object の後': "const s = `${{ a: { b: 1 } }.a.b} ${import('./c.mjs')}`",
  'テンプレートを閉じた後': "const s = `import '${x}'`\nimport './c.mjs'",
  '引用符を含む正規表現の後': "const r = /['\"`]/g\nimport './c.mjs'",
  '文字クラスの / を含む正規表現の後': "const r = /[/'\"]/\nimport './c.mjs'",
  '${} の無いテンプレートの import()': 'const c = await import(`./c.mjs`)',
  '割り算の後': "const r = a / b; const c = import('./c.mjs'); const d = c / 2",
  'エスケープした引用符の後': "const s = 'it\\'s'\nimport './c.mjs'",
  '行末のバックスラッシュを含む文字列の後': "const s = '\\\\'\nimport './c.mjs'",
  'JSX の自己終了の後': "const e = <A b={x} />; const c = import('./c.mjs')",
  '// を含む文字列の後': "const s = 'http://x'; import('./c.mjs')",
}
for (const [what, text] of Object.entries(REAL)) {
  test(`字句: 本物の import を読む（${what}）`, () => {
    const ps = problemsOf({ ...FULL, [A]: `${text}\n` }, ABC)
    assertNames(ps, A, C)
  })
}

const FAKE = {
  '行コメント': "// import './c.mjs'",
  'ブロックコメント': "/* import './c.mjs'\n * export * from './c.mjs' */",
  '一重引用符の文字列': "const s = 'import \"./c.mjs\"'",
  '二重引用符の文字列': "const s = \"import './c.mjs'\"",
  'エスケープを含む文字列': "const s = 'it\\'s import \"./c.mjs\"'",
  'テンプレートの本文': "const s = `\nimport './c.mjs'\nimport('./c.mjs')\n`",
  '${} の中の文字列': "const s = `${'import(\"./c.mjs\")'}`",
  'エスケープした ${': "const s = `\\${import('./c.mjs')}`",
  '正規表現': "const r = /import '.\\/c.mjs'/",
  'return の後の正規表現': "function f(s) { return /require\\('.\\/c.mjs'\\)/.test(s) }",
  '${} のあるテンプレートの import()': "const c = await import(`./${'c'}.mjs`)",
  'import.meta': "const u = import.meta.url; const s = './c.mjs'",
  'from という変数': "export const x = 1\nconst from = './c.mjs'",
  'export した from という変数': "export const from = './c.mjs'",
  'from という鍵': "const o = { from: './c.mjs' }",
  '名前の一部の require': "const x = myrequire('./c.mjs')",
  '名前の一部の import': "const x = reimport('./c.mjs')",
}
for (const [what, text] of Object.entries(FAKE)) {
  test(`字句: 偽の import を数えない（${what}）`, () => {
    assert.deepEqual(problemsOf({ ...FULL, [A]: `${text}\n` }, ABC), [])
    // 偽の import の後にある本物を見落とさない。
    assertNames(problemsOf({ ...FULL, [A]: `${text}\nimport './c.mjs'\n` }, ABC), A, C)
  })
}

const TS_A = 'src/a.ts'
const TS_C = 'src/c.ts'
for (const [what, text, hit] of [
  ['import type の名前つき', "import type { C } from './c'", false],
  ['import type の既定', "import type C from './c'", false],
  ['import type の namespace', "import type * as C from './c'", false],
  ['export type の名前つき', "export type { C } from './c'", false],
  ['export type *', "export type * from './c'", false],
  ['値の import', "import { c } from './c'", true],
  ['type という名前の既定の import', "import type from './c'", true],
  ['type という名前と名前つきの import', "import type, { c } from './c'", true],
  ['全てに type を付けた名前つきの import', "import { type C } from './c'", true],
  ['型の宣言の後の import', "export type T = { from: string }\nimport { c } from './c'", true],
  ['import type の後の値の import', "import type { C } from './c'\nimport { c } from './c'", true],
]) {
  test(`字句: TS の ${what}は${hit ? '数える' : '数えない'}`, () => {
    const ps = problemsOf({ [TS_A]: `${text}\n`, [TS_C]: '' }, { [TS_A]: rule([TS_A]), [TS_C]: rule([TS_C]) })
    if (hit) assertNames(ps, TS_A, TS_C)
    else assert.deepEqual(ps, [])
  })
}

// ---------------- 網羅 ----------------

// 独立の判定: 到達の行列（Floyd–Warshall）で閉包を作り、直接の辺には 2 つの規則を、所有外のファイルを介した辺には pure の規則だけを当てる。
const PAIRS = [[0, 1], [0, 2], [1, 0], [1, 2], [2, 0], [2, 1]]
const matrix = (bits) => { const m = [0, 1, 2].map(() => [false, false, false]); PAIRS.forEach(([i, j], k) => { if (bits & (1 << k)) m[i][j] = true }); return m }
function closureOf(m) {
  const r = m.map((x) => [...x])
  for (let k = 0; k < 3; k++) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (r[i][k] && r[k][j]) r[i][j] = true
  return r
}

test('網羅: 3 単位の閉路の無い全ての依存 × 全ての import の辺（直接か、所有外を介するか） × 全ての pure が、独立の判定と一致する', () => {
  const FILES = ['src/first.mjs', 'src/second.mjs', 'src/third.mjs']
  let dags = 0
  let cases = 0
  for (let d = 0; d < 64; d++) {
    const dep = matrix(d)
    const reach = closureOf(dep)
    if (reach.some((row, i) => row[i])) continue
    dags += 1
    for (let pureBits = 0; pureBits < 8; pureBits++) {
      const pure = [0, 1, 2].map((i) => !!(pureBits & (1 << i)))
      const units = FILES.map((f, i) => unit(`U${i + 1}`, [f], [0, 1, 2].filter((j) => dep[i][j]).map((j) => `U${j + 1}`)))
      const { files } = api.boundaryRulesOf(designOf(units, units.map((u) => u.id).filter((_, i) => pure[i])))
      for (const via of [false, true]) for (let e = 0; e < 64; e++) {
        const edge = matrix(e)
        const repo = Object.fromEntries(FILES.map((f, i) => [f, [0, 1, 2].filter((j) => edge[i][j]).map((j) => `import '${via ? `./mid${j}.mjs` : FILES[j].replace('src/', './')}'\n`).join('')]))
        if (via) FILES.forEach((f, j) => { repo[`src/mid${j}.mjs`] = `export * from '${f.replace('src/', './')}'\n` })
        const want = [0, 1, 2].map((i) => [0, 1, 2].filter((j) => edge[i][j] && ((!via && !reach[i][j]) || (pure[i] && !pure[j]))))
        // 照らす側を 1 つに絞り、違反の相手の集合を比べる（辺の向きを取り違えない）。
        const got = [0, 1, 2].map((i) => {
          const ps = api.boundaryProblems(files, (p) => repo[p] ?? null, { only: [FILES[i]] })
          return [0, 1, 2].filter((j) => j !== i && names(ps, FILES[i], FILES[j]))
        })
        if (JSON.stringify(got) !== JSON.stringify(want)) assert.deepEqual(got, want, JSON.stringify({ via, dep, pure, edge }))
        const all = api.boundaryProblems(files, (p) => repo[p] ?? null)
        if ((all.length > 0) !== want.some((x) => x.length > 0)) assert.fail(`全体の合否が違う: ${JSON.stringify({ via, dep, pure, edge, all })}`)
        cases += 1
      }
    }
  }
  assert.deepEqual([dags, cases], [25, 25 * 8 * 2 * 64])
})

// ---------------- 引き継ぎ ----------------

const OLD = 'src/old.mjs'
const GONE = 'src/gone.mjs'
const rulesOf = (files, unchecked = []) => ({ files, unchecked })
const textOf = (rules) => api.boundaryTestOf(rules, { path: TEST_PATH })
const always = () => true

test('mergeBoundaryRules: 前のテストが無ければ（null）、今の規則のまま', () => {
  const rules = rulesOf({ [A]: rule([A, B], true), [B]: rule([B]) }, ['src/x.py'])
  assert.deepEqual(api.mergeBoundaryRules(null, rules, () => false), rules)
})

test('mergeBoundaryRules: 前の設計のファイルは残って前の RULES に無かった今の path を許し、今の設計の分は差し替わって残した path を許し、repo に無くなったファイルは落ちる', () => {
  const prev = textOf(rulesOf({ [OLD]: rule([OLD, A], true), [GONE]: rule([GONE]), [A]: rule([A, OLD], true) }))
  const now = rulesOf({ [A]: rule([A]), [B]: rule([A, B], true) })
  const got = api.mergeBoundaryRules(prev, now, (p) => p !== GONE)
  assert.deepEqual(got.files, { [OLD]: rule([OLD, A, B], true), [A]: rule([A, OLD]), [B]: rule([A, B, OLD], true) })
  assert.deepEqual(api.mergeBoundaryRules(textOf(got), now, (p) => p !== GONE), got, '引き継ぎを重ねても増えない')
})

test('mergeBoundaryRules: 今の設計のファイルは引き継いだファイルを import してよいが、pure なら引き継いだ pure: false のファイルは違反になる', () => {
  const repo = { [A]: "import './old.mjs'\n", [OLD]: '' }
  const merged = (oldPure, pure) => api.mergeBoundaryRules(textOf(rulesOf({ [OLD]: rule([OLD], oldPure) })), rulesOf({ [A]: rule([A], pure) }), always).files
  for (const [oldPure, pure] of [[false, false], [true, false], [true, true]]) assert.deepEqual(problemsOf(repo, merged(oldPure, pure)), [], JSON.stringify({ oldPure, pure }))
  assertNames(problemsOf(repo, merged(false, true)), A, OLD)
})

test('mergeBoundaryRules: 引き継いだファイルから今の設計のファイルへは、前の RULES に無かったものだけを許す。pure の規則は変わらず効く', () => {
  const repo = { [A]: '', [OLD]: "import './a.mjs'\n" }
  const merged = (before, oldPure = false) => api.mergeBoundaryRules(textOf(rulesOf({ [OLD]: rule([OLD], oldPure), ...before })), rulesOf({ [A]: rule([A]) }), always)
  const opened = merged({})
  assert.deepEqual(problemsOf(repo, opened.files), [], '前は所有外で、制約が無かった')
  assertNames(problemsOf(repo, merged({}, true).files), OLD, A)
  const closed = merged({ [A]: rule([A]) })
  assert.deepEqual(closed.files[OLD], rule([OLD]))
  assertNames(problemsOf(repo, closed.files), OLD, A)
  // 許した辺は、次の引き継ぎでも残る。
  assert.deepEqual(api.mergeBoundaryRules(textOf(opened), rulesOf({ [B]: rule([B]) }), always).files[OLD], rule([A, B, OLD]))
})

test('mergeBoundaryRules: unchecked は、今の設計の分と、前のうち repo に残る分の和（整列・重複なし）', () => {
  const prev = textOf(rulesOf({ [OLD]: rule([OLD]) }, ['src/gone.py', 'src/old.py', 'src/x.py']))
  const got = api.mergeBoundaryRules(prev, rulesOf({ [A]: rule([A]) }, ['src/new.py', 'src/x.py']), (p) => p !== 'src/gone.py' && p !== 'src/new.py')
  assert.deepEqual(got.unchecked, ['src/new.py', 'src/old.py', 'src/x.py'])
})

test('mergeBoundaryRules: 自分の書いたテストを引き継いでも規則とテストの本文は変わらない', () => {
  const rules = rulesOf({ [A]: rule([A]), [B]: rule([A, B], true) }, ['src/x.py'])
  const got = api.mergeBoundaryRules(textOf(rules), rules, always)
  assert.deepEqual(got, rules)
  assert.equal(textOf(got), textOf(rules))
})

test('mergeBoundaryRules: 人が RULES を直した後（値・項目の追加・字下げ）も読める', () => {
  const prev = textOf(rulesOf({ [OLD]: rule([OLD, A], true) }))
  const edited = prev.replace(/"pure":\s*true/g, '"pure":   false').replace(/"allow":\s*\[/g, '"allow":\n      [ "src/extra.mjs",')
  assert.notEqual(edited, prev)
  const got = api.mergeBoundaryRules(edited, rulesOf({ [B]: rule([B]) }), always)
  assert.equal(got.files[OLD].pure, false)
  assert.deepEqual([...got.files[OLD].allow].sort(), [A, B, 'src/extra.mjs', OLD].sort())
  assert.deepEqual(got.files[B], rule([B, OLD]))
})

test('mergeBoundaryRules: 生成の印が無いファイル・RULES が無いか JSON として読めないファイルは LedgerError で拒む', () => {
  const now = rulesOf({ [B]: rule([B]) })
  const prev = textOf(rulesOf({ [OLD]: rule([OLD]) }))
  assert.deepEqual(Object.keys(api.mergeBoundaryRules(prev, now, always).files).sort(), [B, OLD].sort(), '正しい形は読める')
  const broken = prev.replace(/"allow":/g, '"allow"')
  assert.notEqual(broken, prev)
  for (const [what, text] of [
    ['空', ''],
    ['印の無いテスト', "import test from 'node:test'\n"],
    ['印の行だけを消した', prev.split('\n').slice(1).join('\n')],
    ['印が先頭行に無い', `// 手で足した行\n${prev}`],
    ['印だけで RULES が無い', `${prev.split('\n')[0]}\nexport {}\n`],
    ['RULES が JSON でない', broken],
  ]) assert.throws(() => api.mergeBoundaryRules(text, now, always), (e) => e instanceof api.LedgerError, what)
})

test('boundaryTestOf: 先頭行に生成の印があり、同じ規則からは同じ本文になり、規則が変われば本文も変わる', () => {
  assert.equal(typeof api.BOUNDARY_MARK, 'string')
  assert.ok(api.BOUNDARY_MARK.trim())
  const rules = () => rulesOf({ [A]: rule([A]) }, ['src/x.py'])
  assert.ok(textOf(rules()).split('\n')[0].includes(api.BOUNDARY_MARK))
  assert.equal(textOf(rules()), textOf(rules()))
  assert.notEqual(textOf(rules()), textOf(rulesOf({ [A]: rule([A], true) }, ['src/x.py'])))
})
