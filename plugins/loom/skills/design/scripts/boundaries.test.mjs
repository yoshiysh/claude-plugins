// #261: 方式設計の提出の boundaries（依存と分離の制約。references/design.md）を、CLI の提出と、書かれた設計の契約で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { defaultArch, setup } from './test-harness.mjs'

const TEST = 'tests/design-boundaries.test.mjs'
const REASON = '純粋にできる単位が無い'

// 方式設計を 1 回だけ出し、受理か拒否の理由を返す。change は既定の方式設計（U2 → U1）を書き換える。
async function submit(t, change = (a) => a, repoFiles = {}) {
  const s = setup(t, { repoFiles })
  assert.equal(s.r.code, 0, s.r.error)
  const log = []
  await s.drive({ arch: ({ inputs }) => { const a = defaultArch(inputs); return { __submitThenAbort: change(a) || a } } }, { maxSteps: 1, log })
  const [r] = log.flatMap((e) => e.submits)
  assert.ok(r, '提出が届いていない')
  return r
}
const accepted = async (t, change, repoFiles) => { const r = await submit(t, change, repoFiles); assert.deepEqual([r.ok, r.problems], [true, []], JSON.stringify(r)) }
async function rejected(t, parts, change, repoFiles) {
  const r = await submit(t, change, repoFiles)
  assert.equal(r.ok, false, `受理した: ${JSON.stringify(r)}`)
  assert.ok(r.problems.some((p) => parts.every((x) => p.includes(x))), `${parts.join(' と ')} を挙げる理由が無い: ${JSON.stringify(r.problems)}`)
}

const set = (x) => (a) => { Object.assign(a.boundaries, x) }
const both = (...fs) => (a) => { for (const f of fs) f(a) }
// 単位 id を、テストを持たない文書の単位にする。
const asDoc = (id, file) => (a) => {
  Object.assign(a.units.find((u) => u.id === id), { kind: 'doc', paths: [file], tests: [] })
  for (const u of a.units) u.test_uses = []
}
const withPaths = (paths) => (a) => { for (const u of a.units) { if (paths[u.id]) u.paths = paths[u.id]; u.test_uses = [] } }
// U1 ← U3 ← U2 の間に入る単位 U3 を足す。
const between = (over) => (a) => {
  a.units.push({ id: 'U3', kind: 'code', title: '中継', responsibility: 'U1 の結果を写す', paths: ['src/mid.mjs'], tests: ['src/mid.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: ['U1'], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', ...over })
  a.units[1].depends_on = ['U3']
  a.landings[1].units = ['U3', 'U2']
  a.alternatives.options[0].units = ['U1', 'U2', 'U3']
}

test('提出: boundaries の欠けと、欄の欠け・型違いを拒む', async (t) => {
  await accepted(t)
  await rejected(t, ['boundaries'], (a) => { delete a.boundaries })
  for (const k of ['test', 'pure', 'reason', 'removes']) await rejected(t, [k], (a) => { delete a.boundaries[k] })
  await rejected(t, ['pure'], set({ pure: 'U1' }))
  await rejected(t, ['to'], set({ removes: [{ from: 'src/auth.mjs' }] }))
})

// ---------------- pure ----------------

test('pure: JS/TS のファイルを持つ code の単位を受け、実在しない単位・文書の単位・JS/TS を持たない code の単位を拒む', async (t) => {
  await accepted(t, set({ pure: ['U1'], reason: '' }))
  await rejected(t, ['U9'], set({ pure: ['U9'] }))
  await rejected(t, ['U1'], both(asDoc('U1', 'docs/auth.md'), set({ pure: ['U1'] })))
  await rejected(t, ['U1'], both(withPaths({ U1: ['src/auth.py'] }), set({ pure: ['U1'] })))
  await accepted(t, both(withPaths({ U1: ['src/auth.py', 'src/auth.mjs'] }), set({ pure: ['U1'] })))
})

test('pure: pure でない単位に依存する pure の単位を拒む（直接と、間の単位を越えた推移的な依存）。依存先も pure なら受ける', async (t) => {
  await rejected(t, ['U2', 'U1'], set({ pure: ['U2'] }))
  await accepted(t, set({ pure: ['U1', 'U2'] }))
  await accepted(t, both(between({}), set({ pure: ['U1', 'U2', 'U3'] })))
  await rejected(t, ['U2', 'U1'], both(between({ kind: 'doc', paths: ['docs/mid.md'], tests: [] }), set({ pure: ['U2'] })))
})

test('pure: 文書の単位と、JS/TS を持たない code の単位への依存は、pure でなくてもよい', async (t) => {
  await accepted(t, both(asDoc('U1', 'docs/auth.md'), set({ pure: ['U2'] })))
  await accepted(t, both(withPaths({ U1: ['src/auth.py'] }), set({ pure: ['U2'] })))
})

test('pure: 空なら reason が要り、空でなければ reason は空でよい', async (t) => {
  await accepted(t, set({ pure: [], reason: REASON }))
  for (const reason of ['', '  \n']) await rejected(t, ['reason'], set({ pure: [], reason }))
  await accepted(t, set({ pure: ['U1'], reason: '' }))
})

// ---------------- test ----------------

test('test: repo からの相対の .mjs の path だけを受ける', async (t) => {
  await accepted(t, set({ test: 'tests/arch/boundaries.test.mjs' }))
  for (const p of ['../boundaries.test.mjs', '/abs/boundaries.test.mjs', 'tests/./boundaries.test.mjs', 'tests//boundaries.test.mjs', 'tests/boundaries.test.js', 'tests/boundaries.md', 'tests/']) {
    await rejected(t, [p], set({ test: p }))
  }
})

test('test: どの単位の paths・tests・test_uses とも重ならない', async (t) => {
  for (const p of ['src/cli.mjs', 'src/auth.test.mjs']) await rejected(t, [p], set({ test: p }))
  const uses = (a) => { a.units[1].test_uses = ['tests/helper.test.mjs'] }
  await accepted(t, uses)
  await rejected(t, ['tests/helper.test.mjs'], both(uses, set({ test: 'tests/helper.test.mjs' })))
})

test('test: 同じ path に生成の印の無いファイルかディレクトリがあれば拒む', async (t) => {
  await accepted(t)
  await rejected(t, [TEST], undefined, { [TEST]: "import test from 'node:test'\n" })
  await rejected(t, [TEST], undefined, { [`${TEST}/x.txt`]: 'x\n' })
})

test('test: JS/TS を持つ code の単位が無ければ空、1 つでもあれば空でない', async (t) => {
  const python = withPaths({ U1: ['src/auth.py'], U2: ['src/cli.py'] })
  await accepted(t, both(python, set({ test: '' })))
  await rejected(t, [TEST], both(python, set({ test: TEST })))
  await rejected(t, ['test'], set({ test: '' }))
  await rejected(t, ['test'], both(withPaths({ U1: ['src/auth.py'] }), set({ test: '' })))
  // 文書の単位の JS のファイルは数えない。
  await accepted(t, both(asDoc('U1', 'examples/auth.mjs'), withPaths({ U2: ['src/cli.py'] }), set({ test: '' })))
})

// ---------------- 既存の import ----------------

const AUTH = 'src/auth.mjs'
const CLI = 'src/cli.mjs'
const BACK = { [AUTH]: "import { cli } from './cli.mjs'\nexport const auth = cli\n", [CLI]: 'export const cli = 1\n' }

test('既存の import: 依存どおりなら受け、依存に反せば from と to を挙げて拒む。removes に挙げた辺だけを除く', async (t) => {
  await accepted(t, undefined, { [AUTH]: 'export const auth = 1\n', [CLI]: "import { auth } from './auth.mjs'\nexport const cli = auth\n" })
  await rejected(t, [AUTH, CLI], undefined, BACK)
  await accepted(t, set({ removes: [{ from: AUTH, to: CLI }] }), BACK)
  await rejected(t, [AUTH, CLI], set({ removes: [{ from: CLI, to: AUTH }] }), BACK)
})

test('既存の import: 所有外のファイルを介した逆向きの到達も拒む', async (t) => {
  await rejected(t, [AUTH, CLI], undefined, { [AUTH]: "import './shared.mjs'\n", 'src/shared.mjs': "import './cli.mjs'\n", [CLI]: '' })
})

test('removes: 対応する辺が無くても受ける。builtin は node: を外した名前で、所有外を介した辺は両端の所有ファイルで書く', async (t) => {
  await accepted(t, set({ removes: [{ from: AUTH, to: CLI }, { from: AUTH, to: 'fs' }] }))

  const io = { [AUTH]: "import 'node:fs'\n" }
  await accepted(t, set({ pure: ['U1'], removes: [{ from: AUTH, to: 'fs' }] }), io)
  await rejected(t, [AUTH, 'fs'], set({ pure: ['U1'], removes: [{ from: AUTH, to: 'child_process' }] }), io)

  const via = { [AUTH]: "import './shared.mjs'\n", 'src/shared.mjs': "import './cli.mjs'\n", [CLI]: '' }
  await accepted(t, set({ removes: [{ from: AUTH, to: CLI }] }), via)
  await rejected(t, [AUTH, CLI], set({ removes: [{ from: AUTH, to: 'src/shared.mjs' }] }), via)
})

test('既存の import: まだ無い単位のファイルの欠けは拒まず、在るファイルだけを照らす', async (t) => {
  await accepted(t, undefined, { [CLI]: "import { auth } from './auth.mjs'\n" })
  await rejected(t, [AUTH, CLI], undefined, { [AUTH]: BACK[AUTH] })
})

test('既存の import: pure の単位が今 I/O の builtin を読むなら拒み、pure でなければ受ける', async (t) => {
  const io = { [AUTH]: "import { readFileSync } from 'node:fs'\nexport const auth = readFileSync\n" }
  await rejected(t, [AUTH, 'fs'], set({ pure: ['U1'] }), io)
  await accepted(t, undefined, io)
})

// ---------------- 契約と指紋 ----------------

async function contractOf(t, boundaries = {}, repoFiles = {}) {
  const s = setup(t, { repoFiles })
  const r = await s.drive({ arch: ({ inputs }) => { const a = defaultArch(inputs); Object.assign(a.boundaries, boundaries); return a } })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  const design = readContract(s.state, KIND.DESIGN)
  return { s, design, hashes: Object.fromEntries(design.units.map((u) => [u.id, u.design_hash])) }
}

test('契約: boundaries が提出のまま載り、方式の設計書に test の path・pure の単位・理由が載る', async (t) => {
  const given = { test: 'tests/arch/boundaries.test.mjs', pure: ['U1'], reason: 'U2 は端末に書き出す', removes: [{ from: AUTH, to: 'src/legacy.mjs' }] }
  const { s, design } = await contractOf(t, given, { [AUTH]: "import './legacy.mjs'\n", 'src/legacy.mjs': '' })
  assert.deepEqual(design.boundaries, given)
  const doc = s.readDoc('_architecture.md')
  for (const x of [given.test, given.reason, 'src/legacy.mjs']) assert.ok(doc.includes(x), `${x} が設計書に無い`)
  assert.ok(doc.split('\n').some((l) => /pure|純粋/.test(l) && l.includes('U1')), '純粋な単位の id が設計書に無い')
})

test('指紋: pure を変えるとその単位の design_hash だけが変わり、boundaries のどの変更でも version が変わる', async (t) => {
  // removes が指す辺は repo に実在させる（依存どおりの import なので、挙げなくても受理される）。
  const repo = { [AUTH]: '', [CLI]: "import './auth.mjs'\n" }
  const base = await contractOf(t, {}, repo)
  assert.deepEqual((await contractOf(t, {}, repo)).design.version, base.design.version, '同じ設計は同じ version')
  const pure = await contractOf(t, { pure: ['U1'] }, repo)
  assert.notEqual(pure.hashes.U1, base.hashes.U1)
  assert.equal(pure.hashes.U2, base.hashes.U2)
  assert.notEqual(pure.design.version, base.design.version)
  for (const change of [{ test: 'tests/other.test.mjs' }, { removes: [{ from: CLI, to: AUTH }] }]) {
    const x = await contractOf(t, change, repo)
    assert.notEqual(x.design.version, base.design.version, JSON.stringify(change))
    assert.deepEqual(x.hashes, base.hashes, '生成するテストの置き場と外す import は、単位の実装を古くしない')
  }
})
