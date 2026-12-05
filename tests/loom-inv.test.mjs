// INV-1〜INV-3 の静的な検査器（tests/helpers/loom-inv.mjs の checkSkills）のテスト。
// 期待値は .agents/skills/ledger/references/api.md「不変条件の静的な検査」と「完了の条件」の 1・2・3・8 から取る。
// 兄弟のスキルのファイルを読むので、配布物に入らないリポジトリ直下の tests/ に置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { checkSkills } from './helpers/loom-inv.mjs'
import { CASES, LEDGER_FILES, LOOM_NAMES, SIBLINGS } from './helpers/loom-inv-fixtures.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SKILLS_ROOT = path.join(ROOT, '.agents', 'skills')
const COVERAGE = ['coverage-audit', 'coverage-build', 'coverage-search']

// inv の値の書き方（'INV-3(c)' か 'INV-3' か）は api.md が決めていないので、番号と（あれば）小分けの文字だけを読む。
const invBase = (v) => /^INV-\d/.exec(v.inv)?.[0]
const invSub = (v) => /^INV-\d\s*\(?([abc])\)?$/.exec(v.inv)?.[1]
const rel = (f) => f.split(path.sep).join('/')
const at = (v) => `${rel(v.file)}:${v.line}`
const sorted = (xs) => [...new Set(xs)].sort()

function assertShape(v) {
  assert.match(String(v.inv), /^INV-[123]/, `inv: ${JSON.stringify(v)}`)
  assert.equal(typeof v.file, 'string')
  assert.ok(!path.isAbsolute(v.file), `file は skillsRoot からの相対: ${v.file}`)
  assert.ok(Number.isInteger(v.line) && v.line >= 1, `line: ${JSON.stringify(v)}`)
  assert.ok(Number.isInteger(v.end_line) && v.end_line >= v.line, `end_line: ${JSON.stringify(v)}`)
  assert.equal(typeof v.reason, 'string')
  assert.ok(v.reason.trim().length > 0, `reason が空: ${JSON.stringify(v)}`)
  assert.equal(typeof v.fix, 'string')
  assert.ok(v.fix.trim().length > 0, `fix が空: ${JSON.stringify(v)}`)
}

// ---------------- 完了の条件 1・2: coverage-* の既知の結合との一致 ----------------

const INV1_EXPECTED = [
  'build-cli.mjs:14', 'build-cli.mjs:18', 'build-core.mjs:6', 'build-core.mjs:20', 'board-fixture.mjs:51', 'board-fixture.mjs:52',
  'waves.test.mjs:396', 'waves.test.mjs:422', 'waves.test.mjs:438', 'waves.test.mjs:460', 'waves.test.mjs:470',
  'waves-review.test.mjs:12', 'waves-review.test.mjs:13', 'waves-audit.test.mjs:10',
].map((s) => `coverage-build/scripts/${s}`)
const INV3C_EXPECTED = [241, 614, 618, 813].map((n) => `coverage-audit/scripts/ledger-cli.mjs:${n}`)
const INV3A_KEYS = ['--goal-checked', 'goal.checked_by']
// 当たってはいけない行（HEAD で確かめた。assert.equal・正規表現と比べる from・template の中の import・argv の配列・注釈）。
const NOT_HIT = [
  'coverage-build/scripts/waves-audit.test.mjs:150', 'coverage-build/scripts/waves-audit.test.mjs:151',
  'coverage-audit/scripts/lock.test.mjs:35',
  'coverage-build/scripts/build.test.mjs:381', 'coverage-build/scripts/build.test.mjs:506', 'coverage-build/scripts/goal-spec.test.mjs:100',
  'coverage-audit/scripts/reframe.test.mjs:83',
  'coverage-audit/scripts/reframe.test.mjs:41', 'coverage-audit/scripts/intents.test.mjs:64', 'coverage-audit/scripts/goal-spec.test.mjs:25',
  'coverage-audit/scripts/ledger-cli.mjs:181',
]

test('完了の条件 1: coverage-* に INV-1・INV-3 を当てた結果が既知の一覧と多くも少なくもなく一致する', () => {
  const found = checkSkills({ skillsRoot: SKILLS_ROOT, skills: COVERAGE, ledger: null, invariants: ['INV-1', 'INV-3'] })
  assert.ok(Array.isArray(found))
  for (const v of found) assertShape(v)
  assert.deepEqual(sorted(found.map(invBase)).filter((b) => b !== 'INV-1' && b !== 'INV-3'), [], '頼んだ不変条件だけを返す')

  const inv1 = found.filter((v) => invBase(v) === 'INV-1')
  assert.deepEqual(sorted(inv1.map(at)), sorted(INV1_EXPECTED), 'INV-1 の 14 件')
  assert.equal(inv1.length, 14, 'INV-1 は 1 つの文を 1 件で返す')

  const inv3 = found.filter((v) => invBase(v) === 'INV-3')
  const inv3a = inv3.filter((v) => v.key !== undefined)
  assert.deepEqual(sorted(inv3a.map((v) => v.key)), sorted(INV3A_KEYS), 'INV-3(a) の key')
  assert.equal(inv3a.length, 2, 'INV-3(a) は 1 つの根を 1 件')
  for (const v of inv3a) if (invSub(v) !== undefined) assert.equal(invSub(v), 'a')

  // (a) 以外の INV-3 は (c) の 4 件だけ。(b) は 0 件（inv が小分けを書くなら (b) が無いことも照らす）。
  const rest = inv3.filter((v) => v.key === undefined)
  assert.deepEqual(sorted(rest.map(at)), sorted(INV3C_EXPECTED), 'INV-3(c) の 4 件')
  assert.equal(rest.length, 4)
  assert.deepEqual(found.filter((v) => invSub(v) === 'b'), [], 'INV-3(b) は 0 件')
  for (const v of rest) if (invSub(v) !== undefined) assert.equal(invSub(v), 'c')

  const hitLines = new Set(found.filter((v) => v.key === undefined).map(at))
  for (const s of NOT_HIT) assert.ok(!hitLines.has(s), `当たってはいけない行が当たった: ${s}`)
})

test('完了の条件 2: INV-2 は coverage-* との一致に含めず、件数を記録だけする', (t) => {
  const found = checkSkills({ skillsRoot: SKILLS_ROOT, skills: COVERAGE, ledger: null, invariants: ['INV-2'] })
  assert.ok(Array.isArray(found))
  for (const v of found) assertShape(v)
  assert.deepEqual(found.filter((v) => invBase(v) !== 'INV-2'), [], '頼んだ不変条件だけを返す')
  t.diagnostic(`coverage-* の INV-2: ${found.length} 件（記録だけ。期待値は持たない）`)
})

// ---------------- 完了の条件 3: fixture ----------------

const LEDGER_SRC = path.join(SKILLS_ROOT, 'ledger', 'scripts')

function makeRoot(t, files) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-inv-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const skillsRoot = path.join(tmp, 'skills')
  for (const name of LOOM_NAMES) mkdirSync(path.join(skillsRoot, name, 'scripts'), { recursive: true })
  for (const name of SIBLINGS) writeFileSync(path.join(skillsRoot, name, 'scripts', 'noop.mjs'), 'export {}\n')
  for (const f of readdirSync(LEDGER_SRC).filter(LEDGER_FILES)) copyFileSync(path.join(LEDGER_SRC, f), path.join(skillsRoot, 'ledger', 'scripts', f))
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(skillsRoot, p)), { recursive: true })
    writeFileSync(path.join(skillsRoot, p), body)
  }
  return skillsRoot
}

function expectedOf(files) {
  const out = []
  for (const [p, body] of Object.entries(files)) {
    body.split('\n').forEach((text, i) => {
      for (const m of text.matchAll(/\/\/ ←(INV-\d)/g)) out.push(`${p}:${i + 1}:${m[1]}`)
    })
  }
  return sorted(out)
}

// INV-1 の表の行ごとの理由と直し方（api.md の文をそのまま含むこと）。
const INV1_ROWS = {
  api: { reason: '手がかりの口と種類の定数を名前で束縛しないと、INV-2 と INV-3(b) の検査が呼び出しを見つけられない', fix: 'api.mjs は名前つきの静的な import で読む' },
  other: { reason: '兄弟のスキルか外のファイルの import', fix: 'ledger の api.mjs が export する口を使うか、自分の scripts に置く。兄弟のファイルを読むテストはリポジトリ直下の tests/ へ移す' },
  expr: { reason: '指定子を静的に照らせない', fix: '文字列の literal で書く。一時ディレクトリの fixture は子プロセスで流す' },
}
const INV1_ROW_OF_CASE = {
  '兄弟のスキルの scripts の import': 'other',
  'ledger の api.mjs 以外のファイルの import': 'other',
  '式の指定子（計算した path の import() と式を含む template）': 'expr',
  'api.mjs の namespace import': 'api',
  'api.mjs の default import': 'api',
  'api.mjs の literal の指定子の動的な import()': 'api',
  'api.mjs の require': 'api',
  'api.mjs の default を名前つきの形（{ default as x }）で import する': 'api',
  'api.mjs の再 export（名前つきと全て）': 'api',
}

for (const c of CASES) {
  test(`完了の条件 3: ${c.name}`, (t) => {
    const skillsRoot = makeRoot(t, c.files)
    const found = checkSkills({ skillsRoot, skills: SIBLINGS, ledger: 'ledger', invariants: ['INV-1', 'INV-2', 'INV-3'] })
    assert.ok(Array.isArray(found))
    for (const v of found) assertShape(v)
    // INV-3(a) の key は coverage-* に当てるときの返し方なので、行の照合からは外す。
    const actual = sorted(found.filter((v) => v.key === undefined).map((v) => `${at(v)}:${invBase(v)}`))
    assert.deepEqual(actual, expectedOf(c.files))
    const row = INV1_ROWS[INV1_ROW_OF_CASE[c.name]]
    if (row) {
      for (const v of found.filter((x) => invBase(x) === 'INV-1')) {
        assert.ok(v.reason.includes(row.reason), `reason: ${v.reason}`)
        assert.ok(v.fix.includes(row.fix), `fix: ${v.fix}`)
      }
    }
  })
}

test('完了の条件 3: fixture の表が api.md の当たる形と当たらない形を両方持つ', () => {
  const hits = CASES.filter((c) => expectedOf(c.files).length > 0)
  const clean = CASES.filter((c) => expectedOf(c.files).length === 0)
  for (const inv of ['INV-1', 'INV-2', 'INV-3']) assert.ok(hits.some((c) => expectedOf(c.files).some((e) => e.endsWith(`:${inv}`))), inv)
  assert.ok(clean.length >= 5)
  for (const name of Object.keys(INV1_ROW_OF_CASE)) assert.ok(CASES.some((c) => c.name === name), name)
})

// ---------------- 完了の条件 8: 実物の loom のスキル（常設） ----------------

test('完了の条件 8: 実物の .agents/skills/ の loom の名前のスキルに INV-1〜INV-3 を当てて違反 0 件（ledger には INV-1 だけ）', () => {
  const ledger = existsSync(path.join(SKILLS_ROOT, 'ledger')) ? 'ledger' : null
  assert.equal(ledger, 'ledger', 'S1 から ledger は在る')
  const found = checkSkills({ skillsRoot: SKILLS_ROOT, skills: SIBLINGS, ledger, invariants: ['INV-1', 'INV-2', 'INV-3'] })
  assert.deepEqual(found, [])
})

// 条件 8 の呼び方（無いディレクトリも含めて SIBLINGS を全て渡す）なら、まだ無い兄弟の名前との比較も拾えること。
test('完了の条件 8: 兄弟が goal しか無くても、まだ無い兄弟の名前 design との比較に INV-3(c) が当たる', (t) => {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-inv-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const skillsRoot = path.join(tmp, 'skills')
  mkdirSync(path.join(skillsRoot, 'ledger', 'scripts'), { recursive: true })
  for (const f of readdirSync(LEDGER_SRC).filter(LEDGER_FILES)) copyFileSync(path.join(LEDGER_SRC, f), path.join(skillsRoot, 'ledger', 'scripts', f))
  mkdirSync(path.join(skillsRoot, 'goal', 'scripts'), { recursive: true })
  const body = [
    'function parseArgs(argv) {',
    '  const o = {}',
    '  for (let i = 0; i < argv.length; i += 2) o[argv[i].slice(2)] = argv[i + 1]',
    '  return o',
    '}',
    'const o = parseArgs(process.argv.slice(2))',
    "if (o.from === 'design') console.log(1)",
  ].join('\n') + '\n'
  writeFileSync(path.join(skillsRoot, 'goal', 'scripts', 'cli.mjs'), body)
  const found = checkSkills({ skillsRoot, skills: SIBLINGS, ledger: 'ledger', invariants: ['INV-1', 'INV-2', 'INV-3'] })
  for (const v of found) assertShape(v)
  const actual = sorted(found.filter((v) => v.key === undefined).map((v) => `${at(v)}:${invBase(v)}`))
  assert.deepEqual(actual, ['goal/scripts/cli.mjs:7:INV-3'])
})
