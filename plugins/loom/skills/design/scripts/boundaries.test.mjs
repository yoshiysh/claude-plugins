// #261: 方式設計の提出の boundaries（依存と分離の制約。references/design.md）を、CLI の提出と、書かれた設計の契約で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { KIND, boundaryTestOf, readContract } from '../../ledger/scripts/api.mjs'
import { defaultArch, putFile, setup } from './test-harness.mjs'

const TEST = 'tests/design-boundaries.test.mjs'
const REASON = '純粋にできる単位が無い'

// 方式設計を 1 回だけ出し、受理か拒否の理由を返す。change は既定の方式設計（U2 → U1）を書き換える。
// git なら repo を git の管理下に置く。prepare は提出の前に repo を変える。
async function submit(t, change = (a) => a, repoFiles = {}, { git = false, prepare = () => {} } = {}) {
  const s = setup(t, { repoFiles })
  assert.equal(s.r.code, 0, s.r.error)
  if (git) for (const args of [['init', '-q'], ['add', '-A']]) execFileSync('git', args, { cwd: s.repo })
  prepare(s)
  const log = []
  await s.drive({ arch: ({ inputs }) => { const a = defaultArch(inputs); return { __submitThenAbort: change(a) || a } } }, { maxSteps: 1, log })
  const [r] = log.flatMap((e) => e.submits)
  assert.ok(r, '提出が届いていない')
  return r
}
const accepted = async (t, change, repoFiles, opts) => { const r = await submit(t, change, repoFiles, opts); assert.deepEqual([r.ok, r.problems], [true, []], JSON.stringify(r)) }
async function rejected(t, parts, change, repoFiles, opts) {
  const r = await submit(t, change, repoFiles, opts)
  assert.equal(r.ok, false, `受理した: ${JSON.stringify(r)}`)
  assert.ok(r.problems.some((p) => parts.every((x) => p.includes(x))), `${parts.join(' と ')} を挙げる理由が無い: ${JSON.stringify(r.problems)}`)
  return r.problems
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

// node --test は引数を glob として読み、0 件・終了コード 0 で素通りすることがある。
test('test: glob の文字を含む path を、1 文字ずつ拒む', async (t) => {
  for (const c of ['*', '?', '[', ']', '{', '}', '(', ')', '!']) {
    const p = `tests/a${c}b/boundaries.test.mjs`
    await t.test(c, (t) => rejected(t, [p], set({ test: p })))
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

// 先頭行に印のある、前の設計のテスト。
const OLD = 'src/old.mjs'
const marked = (files = { [OLD]: { allow: [OLD], pure: false } }) => boundaryTestOf({ files, unchecked: [] }, { path: TEST })

test('test: JS/TS を持つ code の単位が 1 つ以下で pure が空なら空、2 つ以上か pure があれば空でない', async (t) => {
  for (const [what, small] of [
    ['JS/TS を持つ単位が無い', withPaths({ U1: ['src/auth.py'], U2: ['src/cli.py'] })],
    ['1 つだけ（ファイルは 2 つ）', withPaths({ U1: ['src/auth.py'], U2: ['src/cli.mjs', 'src/args.mjs'] })],
    ['文書の単位の JS は数えない', asDoc('U1', 'examples/auth.mjs')],
  ]) {
    await t.test(what, async (t) => {
      await accepted(t, both(small, set({ test: '' })))
      await rejected(t, [TEST], both(small, set({ test: TEST })))
    })
  }
  await rejected(t, ['test'], set({ test: '' }))
  const pure = both(withPaths({ U1: ['src/auth.py'] }), set({ pure: ['U2'] }))
  await accepted(t, pure)
  await rejected(t, ['test'], both(pure, set({ test: '' })))
})

test('test: 印つきのテストが既にあれば、JS/TS の単位が 1 つでも test が要る', async (t) => {
  const small = withPaths({ U1: ['src/auth.py'] })
  const repo = { [TEST]: marked(), [OLD]: '' }
  await accepted(t, small, repo, { git: true })
  await rejected(t, [TEST], both(small, set({ test: '' })), repo, { git: true })
})

test('test: 印つきのファイルが git の管理下の別の path にあれば、その path を挙げて拒む', async (t) => {
  const elsewhere = 'packages/app/boundaries.mjs'
  const repo = { [elsewhere]: marked(), [OLD]: '' }
  const ps = await rejected(t, [elsewhere], undefined, repo, { git: true })
  assert.equal(ps.some((p) => p.includes('別の path')), false, JSON.stringify(ps))
  await accepted(t, set({ test: elsewhere }), repo, { git: true })
  // 印が先頭行に無いファイルは、作ったテストでない。索引にあって消えているファイルでは落ちない。
  await accepted(t, undefined, { [elsewhere]: `// 引用\n${marked()}`, [OLD]: '' }, { git: true })
  await accepted(t, undefined, repo, { git: true, prepare: (s) => rmSync(path.join(s.repo, elsewhere)) })
  // git の repo でなければ探さない。
  await accepted(t, undefined, repo)
})

test('test: 未追跡の印つきのファイルも別の path にあれば拒み、ignore されたものは探さない', async (t) => {
  const elsewhere = 'packages/app/boundaries.mjs'
  const untracked = { git: true, prepare: (s) => putFile(s.repo, elsewhere, marked()) }
  await rejected(t, [elsewhere], undefined, { [OLD]: '' }, untracked)
  await accepted(t, undefined, { [OLD]: '', '.gitignore': 'packages/\n' }, untracked)
})

test('test: git の repo で既存のテストを探せなければ、無いとみなさずに止め、担当の試行も使わない', async (t) => {
  const s = setup(t, { repoFiles: { [OLD]: '' } })
  execFileSync('git', ['init', '-q'], { cwd: s.repo })
  putFile(s.repo, '.git/config', '[core]\n\trepositoryformatversion = 0\n[grep]\n\tthreads = broken\n')
  const log = []
  await s.drive({ arch: ({ inputs }) => ({ __submitThenAbort: defaultArch(inputs) }) }, { maxSteps: 1, log })
  const [r] = log.flatMap((e) => e.submits)
  assert.equal(r.ok, false)
  assert.match(r.error, /git grep で探せない/)
  assert.equal(JSON.parse(readFileSync(path.join(s.state, 'design', 'ledger.json'), 'utf8')).arch_tries || 0, 0)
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

test('既存の import: 既存の再 export を介して両向きに届く 2 単位は受け、pure の単位が介して pure でない単位か I/O に届けば拒む', async (t) => {
  const barrel = { [AUTH]: "import { cli } from './index.mjs'\n", [CLI]: "import { auth } from './index.mjs'\n", 'src/index.mjs': "export * from './auth.mjs'\nexport * from './cli.mjs'\n" }
  await accepted(t, undefined, barrel)
  await rejected(t, [AUTH, CLI], set({ pure: ['U1'] }), barrel)
  await rejected(t, [AUTH, 'fs'], set({ pure: ['U1'] }), { [AUTH]: "import './shared.mjs'\n", 'src/shared.mjs': "import 'node:fs'\n" })
})

test('既存の import: 違反の文に、依存を足す・removes・単位をまとめる・型だけの import の出口がある', async (t) => {
  const ps = await rejected(t, [AUTH, CLI], undefined, BACK)
  const text = ps.join('\n')
  for (const x of [/depends_on/, /removes/, /まとめ/, /import type/]) assert.match(text, x)
})

test('既存の import: 形の問題と import の違反を、同じ提出で両方返す', async (t) => {
  for (const [part, change] of [
    ['reason', set({ reason: '' })],
    ['copies', (a) => { delete a.copies }],
    ['chosen', (a) => { a.alternatives.chosen = 'Z' }],
  ]) {
    const ps = await rejected(t, [AUTH, CLI], change, BACK)
    assert.ok(ps.some((p) => p.includes(part)), `${part} の問題が無い: ${JSON.stringify(ps)}`)
    // 違反が無ければ、形の問題だけを返す。
    assert.equal((await rejected(t, [part], change)).some((p) => p.includes(AUTH) && p.includes(CLI)), false)
  }
})

test('既存の import: 単位か boundaries の形を読めない提出でも落ちず、形の問題を返す', async (t) => {
  for (const [part, change] of [
    ['units', (a) => { a.units = null }],
    ['units', (a) => { a.units[0] = null }],
    ['paths', (a) => { delete a.units[0].paths }],
    ['depends_on', (a) => { a.units[1].depends_on = 'U1' }],
    ['boundaries', (a) => { a.boundaries = null }],
    ['removes', (a) => { a.boundaries.removes = [null] }],
  ]) await rejected(t, [part], change, BACK)
})

test('引き継ぎ: 前の設計のファイルが前の規則に反すれば、両端と RULES の直し方を挙げて拒み、今の設計の宣言は勧めない', async (t) => {
  const own = (p) => ({ allow: [p], pure: false })
  const repo = { [TEST]: marked({ [OLD]: own(OLD), [AUTH]: own(AUTH) }), [OLD]: "import './auth.mjs'\n", [AUTH]: '' }
  const ps = await rejected(t, [OLD, AUTH, 'RULES'], undefined, repo)
  for (const p of ps.filter((x) => x.includes(OLD))) assert.doesNotMatch(p, /depends_on|removes|別の path/)
  // 前の RULES に無かったファイルなら、今の設計が単位に入れても受ける。
  await accepted(t, undefined, { ...repo, [TEST]: marked() })
})

test('removes: from が今の設計のファイルでなければ拒む', async (t) => {
  const repo = { [TEST]: marked(), [OLD]: '', 'src/loose.mjs': '' }
  for (const from of [OLD, 'src/loose.mjs']) await rejected(t, ['removes', from], set({ removes: [{ from, to: AUTH }] }), repo)
})

test('removes: 対応する辺が無くても受ける。builtin は node: を外した名前で、所有外を介した辺は両端の所有ファイルで書く', async (t) => {
  await accepted(t, set({ removes: [{ from: AUTH, to: CLI }, { from: AUTH, to: 'fs' }] }))

  const io = { [AUTH]: "import 'node:fs'\n" }
  await accepted(t, set({ pure: ['U1'], removes: [{ from: AUTH, to: 'fs' }] }), io)
  await rejected(t, [AUTH, 'fs'], set({ pure: ['U1'], removes: [{ from: AUTH, to: 'child_process' }] }), io)

  const via = { [AUTH]: "import './shared.mjs'\n", 'src/shared.mjs': "import './cli.mjs'\n", [CLI]: '' }
  await accepted(t, set({ pure: ['U1'], removes: [{ from: AUTH, to: CLI }] }), via)
  await rejected(t, [AUTH, CLI], set({ pure: ['U1'], removes: [{ from: AUTH, to: 'src/shared.mjs' }] }), via)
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
