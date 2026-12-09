// INV-1〜INV-4 の静的な検査器（tests/helpers/loom-inv.mjs の checkSkills）のテスト。
// 期待値は .agents/skills/ledger/references/api.md「不変条件の静的な検査」と「完了の条件」の 3・8 から取る。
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

// inv の値の書き方（'INV-3(c)' か 'INV-3' か）は api.md が決めていないので、番号と（あれば）小分けの文字だけを読む。
const invBase = (v) => /^INV-\d/.exec(v.inv)?.[0]
const rel = (f) => f.split(path.sep).join('/')
const at = (v) => `${rel(v.file)}:${v.line}`
const sorted = (xs) => [...new Set(xs)].sort()

function assertShape(v) {
  assert.match(String(v.inv), /^INV-[1-4]/, `inv: ${JSON.stringify(v)}`)
  assert.equal(typeof v.file, 'string')
  assert.ok(!path.isAbsolute(v.file), `file は skillsRoot からの相対: ${v.file}`)
  assert.ok(Number.isInteger(v.line) && v.line >= 1, `line: ${JSON.stringify(v)}`)
  assert.ok(Number.isInteger(v.end_line) && v.end_line >= v.line, `end_line: ${JSON.stringify(v)}`)
  assert.equal(typeof v.reason, 'string')
  assert.ok(v.reason.trim().length > 0, `reason が空: ${JSON.stringify(v)}`)
  assert.equal(typeof v.fix, 'string')
  assert.ok(v.fix.trim().length > 0, `fix が空: ${JSON.stringify(v)}`)
}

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
    const found = checkSkills({ skillsRoot, skills: SIBLINGS, ledger: 'ledger', invariants: ['INV-1', 'INV-2', 'INV-3', 'INV-4'] })
    assert.ok(Array.isArray(found))
    for (const v of found) assertShape(v)
    // INV-3(a) は行ではなく根（key）ごとに返るので、行の照合からは外す。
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
  for (const inv of ['INV-1', 'INV-2', 'INV-3', 'INV-4']) assert.ok(hits.some((c) => expectedOf(c.files).some((e) => e.endsWith(`:${inv}`))), inv)
  assert.ok(clean.length >= 5)
  for (const name of Object.keys(INV1_ROW_OF_CASE)) assert.ok(CASES.some((c) => c.name === name), name)
})

// ---------------- 完了の条件 8: 実物の loom のスキル（常設） ----------------

test('完了の条件 8: 実物の .agents/skills/ の loom の名前のスキルに INV-1〜INV-4 を当てて違反 0 件（ledger には INV-1 だけ）', () => {
  const ledger = existsSync(path.join(SKILLS_ROOT, 'ledger')) ? 'ledger' : null
  assert.equal(ledger, 'ledger', 'S1 から ledger は在る')
  const found = checkSkills({ skillsRoot: SKILLS_ROOT, skills: SIBLINGS, ledger, invariants: ['INV-1', 'INV-2', 'INV-3', 'INV-4'] })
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
  // INV-3(a) は (c) の出どころの根（ここでは CLI の欄 --from）を 1 件ずつ key で返す。
  const keyed = found.filter((v) => v.key !== undefined).map((v) => `${at(v)}:${invBase(v)}:${v.key}`)
  assert.deepEqual(keyed, ['goal/scripts/cli.mjs:7:INV-3:--from'])
})

// INV-4 の理由と直し方（design の references/design.md「設計の写し」の INV-4 の表）。invariants に INV-4 を含まなければ当てない。
test('INV-4: 違反は表の理由と直し方を持ち、invariants に INV-4 を含まない呼び出しには当てない', (t) => {
  const c = CASES.find((x) => x.name.startsWith('design の外で design の自分の置き場'))
  const r = CASES.find((x) => x.name.startsWith('ledger の外での readLog'))
  const skillsRoot = makeRoot(t, { ...c.files, ...r.files })
  const found = checkSkills({ skillsRoot, skills: SIBLINGS, ledger: 'ledger', invariants: ['INV-1', 'INV-2', 'INV-3', 'INV-4'] }).filter((v) => invBase(v) === 'INV-4')
  const docs = found.filter((v) => v.file.startsWith('test/'))
  const log = found.filter((v) => v.file.startsWith('goal/'))
  assert.equal(docs.length, 5)
  assert.equal(log.length, 3)
  for (const v of docs) {
    assert.ok(v.reason.includes('design の自分の置き場は契約でなく'), v.reason)
    assert.ok(v.fix.includes('readAttached'), v.fix)
  }
  for (const v of log) {
    assert.ok(v.reason.includes('判断ログは人が読む写し'), v.reason)
    assert.ok(v.fix.includes('status の出来事'), v.fix)
  }
  assert.deepEqual(checkSkills({ skillsRoot, skills: SIBLINGS, ledger: 'ledger', invariants: ['INV-1', 'INV-2', 'INV-3'] }).filter((v) => invBase(v) === 'INV-4'), [])
})
