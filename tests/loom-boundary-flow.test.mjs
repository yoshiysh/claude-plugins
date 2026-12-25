// #261: 生成したテストの引き継ぎを、design の提出と implement の完了を通して照らす。
// 前の設計が書いたテストは ledger の boundaryTestOf で作る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as api from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { defaultArch, setup as setupDesign } from '../plugins/loom/skills/design/scripts/test-harness.mjs'
import { BOUNDARY_TEST, boundariesFor, cli as implCli, designFixture, setup as setupImpl } from '../plugins/loom/skills/implement/scripts/test-harness.mjs'

const OLD = 'src/old.mjs'
const previous = (files) => api.boundaryTestOf({ files, unchecked: [] }, { path: BOUNDARY_TEST })
const filesIn = (text) => api.mergeBoundaryRules(text, { files: {}, unchecked: [] }, () => true).files

// 印はあるが RULES を JSON として読めない本文。
function unreadable(text) {
  const out = text.replace(/"allow":/g, '"allow"')
  assert.notEqual(out, text)
  return out
}

// 方式設計（U1 は src/auth.mjs）を 1 回だけ出す。
async function submitDesign(t, body, { pure = [], repoFiles = {} } = {}) {
  const s = setupDesign(t, { repoFiles: { [BOUNDARY_TEST]: body, [OLD]: '', ...repoFiles } })
  const log = []
  await s.drive({ arch: ({ inputs }) => { const a = defaultArch(inputs); Object.assign(a.boundaries, { test: BOUNDARY_TEST, pure }); return { __submitThenAbort: a } } }, { maxSteps: 1, log })
  const [r] = log.flatMap((e) => e.submits)
  assert.ok(r, '提出が届いていない')
  return r
}

test('design の提出: 同じ path に生成の印つきのファイルがあれば受け、印の行が無いか RULES を読めなければ拒む', async (t) => {
  const text = previous({ [OLD]: { allow: [OLD], pure: false } })
  const ok = await submitDesign(t, text)
  assert.deepEqual([ok.ok, ok.problems], [true, []])
  for (const body of [text.split('\n').slice(1).join('\n'), unreadable(text)]) {
    const bad = await submitDesign(t, body)
    assert.equal(bad.ok, false)
    assert.ok(bad.problems.some((p) => p.includes(BOUNDARY_TEST)), JSON.stringify(bad.problems))
  }
})

test('design の提出: 引き継いだファイルを今の単位が import していても受け、pure の単位から引き継いだ pure: false のファイルへの import は拒む', async (t) => {
  const repoFiles = { 'src/auth.mjs': "import './old.mjs'\n" }
  const text = (pure) => previous({ [OLD]: { allow: [OLD], pure } })
  for (const [oldPure, pure] of [[false, []], [true, ['U1']]]) {
    const r = await submitDesign(t, text(oldPure), { pure, repoFiles })
    assert.deepEqual([r.ok, r.problems], [true, []])
  }
  const bad = await submitDesign(t, text(false), { pure: ['U1'], repoFiles })
  assert.equal(bad.ok, false)
  assert.ok(bad.problems.some((p) => p.includes('src/auth.mjs') && p.includes(OLD)), JSON.stringify(bad.problems))
})

// U2（src/b.mjs）→ U1（src/a.mjs）の実装を済ませ、完了の手前の next を返す。
async function finish(t, files) {
  const s = setupImpl(t, { repoFiles: { 'src/a.test.mjs': '// test U1\n', 'src/b.test.mjs': '// test U2\n', ...files } })
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive({}, { maxSteps: 1 })
  assert.equal(r.stop, null, JSON.stringify(r.stop))
  return { s, n: implCli('next', '--state', s.state), read: () => readFileSync(path.join(s.repo, BOUNDARY_TEST), 'utf8'), status: () => api.readContract(s.state, api.KIND.IMPLEMENT_STATUS) }
}

test('implement の完了: 前の設計のファイルの規則が残り、今の設計の分が差し替わり、消えたファイルの規則が落ちる', async (t) => {
  const before = previous({
    [OLD]: { allow: [OLD], pure: true },
    'src/gone.mjs': { allow: ['src/gone.mjs'], pure: false },
    'src/a.mjs': { allow: ['src/a.mjs', OLD], pure: true },
  })
  const { n, read, status } = await finish(t, { [BOUNDARY_TEST]: before, [OLD]: 'export const old = 1\n' })
  assert.equal(n.stop, 'complete', JSON.stringify(n))
  const files = filesIn(read())
  assert.deepEqual(Object.keys(files).sort(), ['src/a.mjs', 'src/b.mjs', OLD])
  assert.deepEqual(files[OLD], { allow: ['src/b.mjs', OLD], pure: true }, '前の RULES に無かった src/b.mjs だけを許す')
  assert.equal(files['src/a.mjs'].pure, false)
  assert.deepEqual(files['src/a.mjs'].allow, ['src/a.mjs', OLD])
  assert.deepEqual(files['src/b.mjs'].allow, ['src/a.mjs', 'src/b.mjs', OLD])
  assert.equal(status().boundary_test.path, BOUNDARY_TEST)
})

// 今の設計のどの単位も持たないファイルの違反なので、rework で戻す単位が無い。書いたテストを流さなければ、落ちるテストを残して complete になる。
test('implement の完了: 引き継いだ規則に今の repo が反してテストが落ちるなら、complete にせず blocked で止まる', async (t) => {
  const before = previous({ [OLD]: { allow: [OLD], pure: false }, 'src/a.mjs': { allow: ['src/a.mjs'], pure: false } })
  const { n, status } = await finish(t, { [BOUNDARY_TEST]: before, [OLD]: "import './a.mjs'\n" })
  assert.deepEqual([n.stop, n.cause], ['blocked', 'boundary_test'], JSON.stringify(n))
  assert.ok(n.reasons.some((r) => [OLD, 'src/a.mjs', 'RULES'].every((x) => r.includes(x))), JSON.stringify(n.reasons))
  assert.doesNotMatch(n.reasons.join('\n'), /depends_on|removes|別の path/)
  assert.equal(status().boundary_test, null)
  assert.ok(status().units.every((u) => u.impl_for === u.design_hash), '今の設計の単位は戻さない')
})

// U1（src/a.mjs）だけが引き継いだファイルを import する実装を、上限なしに流す。
async function implementOld(t, { oldPure, pure }) {
  const s = setupImpl(t, {
    design: (docsDir) => designFixture(docsDir, { boundaries: { ...boundariesFor(), pure } }),
    repoFiles: { 'src/a.test.mjs': '// test U1\n', 'src/b.test.mjs': '// test U2\n', [OLD]: '', [BOUNDARY_TEST]: previous({ [OLD]: { allow: [OLD], pure: oldPure } }) },
  })
  assert.equal(s.r.code, 0, s.r.error)
  const log = []
  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      for (const rel of inputs.paths) writeRepo(rel, rel === 'src/a.mjs' ? "import './old.mjs'\n" : '')
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }, { log })
  return { stop: r.stop, submits: log.flatMap((e) => e.submits) }
}

test('implement: 引き継いだファイルを import する提出を受け、書いたテストも通って complete になる', async (t) => {
  for (const c of [{ oldPure: false, pure: [] }, { oldPure: true, pure: ['U1'] }]) {
    const { stop, submits } = await implementOld(t, c)
    assert.ok(submits.every((x) => x.ok), JSON.stringify(submits))
    assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  }
})

test('implement の submit: pure の単位が引き継いだ pure: false のファイルを import すると、その場で拒む', async (t) => {
  const { stop, submits } = await implementOld(t, { oldPure: false, pure: ['U1'] })
  assert.equal(submits[0].ok, false)
  assert.ok(submits[0].problems.some((p) => p.includes('src/a.mjs') && p.includes(OLD)), JSON.stringify(submits[0].problems))
  assert.deepEqual(stop.questions.map((q) => q.id), ['attempts:U1'])
})

test('implement の完了: 印はあるが RULES を読めないファイルは、上書きせず blocked で止まる', async (t) => {
  const s = setupImpl(t)
  assert.equal(s.r.code, 0, s.r.error)
  assert.equal((await s.drive({}, { maxSteps: 1 })).stop, null)
  const body = unreadable(previous({ [OLD]: { allow: [OLD], pure: false } }))
  s.writeRepo(BOUNDARY_TEST, body)
  const n = implCli('next', '--state', s.state)
  assert.deepEqual([n.stop, n.cause], ['blocked', 'boundary_test'], JSON.stringify(n))
  assert.ok(n.reasons.some((r) => r.includes(BOUNDARY_TEST)), JSON.stringify(n.reasons))
  assert.equal(readFileSync(path.join(s.repo, BOUNDARY_TEST), 'utf8'), body)
  assert.equal(api.readContract(s.state, api.KIND.IMPLEMENT_STATUS).boundary_test, null)
})

test('implement: RULES を読めない印つきのファイルが初めからあれば、担当を起動する前に blocked で止まる', (t) => {
  const s = setupImpl(t)
  s.writeRepo(BOUNDARY_TEST, unreadable(previous({ [OLD]: { allow: [OLD], pure: false } })))
  const n = implCli('next', '--state', s.state)
  assert.deepEqual([n.stop, n.cause, n.step], ['blocked', 'boundary_test', undefined], JSON.stringify(n))
})

// ---------------- 2 回の設計を続けて通す ----------------

const TESTS = { 'src/a.test.mjs': '// test U1\n', 'src/b.test.mjs': '// test U2\n' }
// U1・U2 の paths を差し替えた設計（U2 は U1 に依存する）を、texts のとおりに実装する。
async function build(t, { repo, u1, u2, texts }) {
  const s = setupImpl(t, {
    repoFiles: { ...TESTS, ...repo },
    design: (docsDir) => { const d = designFixture(docsDir); d.units[0].paths = [u1]; d.units[1].paths = [u2]; d.units[1].test_uses = []; return d },
  })
  assert.equal(s.r.code, 0, s.r.error)
  const log = []
  const r = await s.drive({
    implement: ({ task, inputs, writeRepo }) => {
      for (const rel of inputs.paths) writeRepo(rel, texts[rel])
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }, { log })
  return { s, stop: r.stop, submits: log.flatMap((e) => e.submits), read: () => readFileSync(path.join(s.repo, BOUNDARY_TEST), 'utf8') }
}
async function designs(t, { repo, u1, u2 }) {
  const s = setupDesign(t, { repoFiles: repo })
  const log = []
  await s.drive({ arch: ({ inputs }) => {
    const a = defaultArch(inputs)
    a.boundaries.test = BOUNDARY_TEST
    a.units[0].paths = [u1]
    a.units[1].paths = [u2]
    for (const u of a.units) u.test_uses = []
    return { __submitThenAbort: a }
  } }, { maxSteps: 1, log })
  return log.flatMap((e) => e.submits)[0]
}
function assertComplete(x) {
  assert.ok(x.submits.length > 0 && x.submits.every((y) => y.ok), JSON.stringify(x.submits))
  assert.equal(x.stop.stop, 'complete', JSON.stringify(x.stop))
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env
  const r = spawnSync(process.execPath, ['--test', BOUNDARY_TEST], { cwd: x.s.repo, env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
}

test('通し: 前の設計のファイルが import していた所有外の共有ファイルを、2 回目の設計が単位に入れても、提出・submit・完了・生成したテストの全てで通る', async (t) => {
  const [F, G, SHARED, NEW] = ['src/a.mjs', 'src/b.mjs', 'src/shared.mjs', 'src/new.mjs']
  const old = { [F]: "import './shared.mjs'\n", [G]: "import './a.mjs'\n" }
  const first = await build(t, { repo: { [SHARED]: '' }, u1: F, u2: G, texts: old })
  assertComplete(first)

  const repo = { ...old, [SHARED]: '', [BOUNDARY_TEST]: first.read() }
  const ok = await designs(t, { repo, u1: SHARED, u2: NEW })
  assert.deepEqual([ok.ok, ok.problems], [true, []])
  const second = await build(t, { repo, u1: SHARED, u2: NEW, texts: { [SHARED]: 'export const x = 2\n', [NEW]: "import './shared.mjs'\nimport './a.mjs'\n" } })
  assertComplete(second)
  assert.deepEqual(Object.keys(filesIn(second.read())).sort(), [F, G, NEW, SHARED].sort())

  // 前の RULES にあったファイルへの、前の allow に無い import は、2 回目の設計がその相手を持っても通さない。
  const back = { ...repo, [F]: "import './b.mjs'\n" }
  const bad = await designs(t, { repo: back, u1: G, u2: NEW })
  assert.equal(bad.ok, false)
  assert.ok(bad.problems.some((p) => p.includes(F) && p.includes(G)), JSON.stringify(bad.problems))
  const { stop } = await build(t, { repo: back, u1: G, u2: NEW, texts: { [G]: '', [NEW]: '' } })
  assert.deepEqual([stop.stop, stop.cause], ['blocked', 'boundary_test'], JSON.stringify(stop))
})

test('通し: 既存の再 export を介して両向きに届く 2 単位は、提出・submit・完了・生成したテストの全てで通る', async (t) => {
  const repo = { 'src/index.mjs': "export * from './a.mjs'\nexport * from './b.mjs'\n" }
  const texts = { 'src/a.mjs': "import './index.mjs'\n", 'src/b.mjs': "import './index.mjs'\n" }
  const ok = await designs(t, { repo: { ...repo, ...texts }, u1: 'src/a.mjs', u2: 'src/b.mjs' })
  assert.deepEqual([ok.ok, ok.problems], [true, []])
  assertComplete(await build(t, { repo, u1: 'src/a.mjs', u2: 'src/b.mjs', texts }))
})
