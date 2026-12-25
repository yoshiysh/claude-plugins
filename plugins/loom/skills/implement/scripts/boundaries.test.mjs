// #261: 設計の依存と分離の制約（DESIGN の boundaries）を、実装の提出（submit）と完了（next）で照らす。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { KIND, hashFiles, readContract } from '../../ledger/scripts/api.mjs'
import { BOUNDARY_TEST, boundariesFor, cli, designFixture, setup, testStatusFixture } from './test-harness.mjs'

const A = 'src/a.mjs'
const B = 'src/b.mjs'
// U2 → U1。
const GOOD = { [A]: 'export const a = 1\n', [B]: "import { a } from './a.mjs'\nexport const b = a\n" }
const BACK = "import { b } from './b.mjs'\nexport const a = b\n"
const IO = "import { readFileSync } from 'node:fs'\nexport const a = readFileSync\n"

const statusOf = (s) => readContract(s.state, KIND.IMPLEMENT_STATUS)
const unitOf = (s, id) => statusOf(s).units.find((u) => u.id === id)
const next = (s) => cli('next', '--state', s.state)
const testFile = (s) => path.join(s.repo, BOUNDARY_TEST)
const withBoundaries = (over) => (docsDir) => designFixture(docsDir, { boundaries: { ...boundariesFor(), ...over } })

// 実装の役。texts は path → 本文（配列なら呼ばれるたびに次へ進み、最後を使い回す）。seen に受けた担当と差し戻しの理由を積む。
function impl(texts = GOOD, seen = []) {
  const n = {}
  return {
    implement: ({ task, inputs, writeRepo }) => {
      seen.push([task.id, inputs.causes])
      for (const rel of inputs.paths) {
        const x = texts[rel] ?? GOOD[rel] ?? `// ${rel}\n`
        n[rel] = (n[rel] ?? -1) + 1
        writeRepo(rel, Array.isArray(x) ? x[Math.min(n[rel], x.length - 1)] : x)
      }
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }
}
// 全単位を受理させ、完了を返す next の手前で止める。
async function accepted(t, opts = {}) {
  const s = setup(t, opts)
  assert.equal(s.r.code, 0, s.r.error)
  const r = await s.drive(impl(), { maxSteps: 1 })
  assert.equal(r.stop, null, JSON.stringify(r.stop))
  assert.ok(statusOf(s).units.every((u) => u.impl_for === u.design_hash))
  return s
}

// ---------------- submit ----------------

test('submit: 依存の外の単位を import した提出を、まだそのファイルが無くても拒み、その場で直せば受ける', async (t) => {
  const s = setup(t)
  const log = []
  const r = await s.drive(impl({ [A]: [BACK, GOOD[A]] }), { log })
  const submits = log.flatMap((e) => e.submits)
  assert.deepEqual(submits.map((x) => x.ok), [false, true, true], JSON.stringify(submits))
  const why = submits[0].problems.find((p) => p.includes(A) && p.includes(B))
  assert.ok(why, JSON.stringify(submits[0].problems))
  assert.match(submits[0].problems.join('\n'), /design/, '設計の依存の誤りなら design に戻すことを示す')
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
})

test('submit: pure の単位の I/O を拒み、pure でなければ受ける', async (t) => {
  const s = setup(t, { design: withBoundaries({ pure: ['U1'] }) })
  const log = []
  await s.drive(impl({ [A]: [IO, GOOD[A]] }), { log })
  const [first, second] = log.flatMap((e) => e.submits)
  assert.equal(first.ok, false)
  assert.ok(first.problems.some((p) => p.includes(A) && p.includes('fs')), JSON.stringify(first.problems))
  assert.equal(second.ok, true)

  const free = setup(t)
  assert.equal((await free.drive(impl({ [A]: IO }))).stop.stop, 'complete')
})

test('submit: 違反が続けば既存の試行の上限で needs_input になり、テストを書かない', async (t) => {
  const s = setup(t)
  const r = await s.drive(impl({ [A]: BACK }))
  assert.equal(r.stop.stop, 'needs_input', JSON.stringify(r.stop))
  assert.deepEqual(r.stop.questions.map((q) => q.id), ['attempts:U1'])
  assert.equal(existsSync(testFile(s)), false)
  assert.equal(statusOf(s).boundary_test, null)
})

// ---------------- next ----------------

test('next: 違反が無ければテストを書いてから complete を返し、status に path・hash・unchecked を残す。2 回目の next でも同じ', async (t) => {
  const s = await accepted(t)
  assert.equal(existsSync(testFile(s)), false, '全単位の実装が済む前には書かない')
  assert.equal(statusOf(s).boundary_test, null)

  const first = next(s)
  assert.equal(first.stop, 'complete', JSON.stringify(first))
  const text = readFileSync(testFile(s), 'utf8')
  const abs = testFile(s)
  assert.deepEqual(statusOf(s).boundary_test, { path: BOUNDARY_TEST, hash: hashFiles([abs])[abs], unchecked: [] })
  assert.deepEqual(first.boundary_test, statusOf(s).boundary_test, '返り値は status と同じ形')

  const before = statusOf(s).boundary_test
  const second = next(s)
  assert.equal(second.stop, 'complete', JSON.stringify(second))
  assert.deepEqual(second.boundary_test, first.boundary_test)
  assert.equal(readFileSync(abs, 'utf8'), text)
  assert.deepEqual(statusOf(s).boundary_test, before)
})

test('next: 対象外の言語のファイルを unchecked に載せる', async (t) => {
  const design = (docsDir) => {
    const d = designFixture(docsDir)
    d.units[0].paths = [A, 'src/a.py']
    return d
  }
  const s = await accepted(t, { design })
  assert.deepEqual(next(s).boundary_test.unchecked, ['src/a.py'])
  assert.deepEqual(statusOf(s).boundary_test.unchecked, ['src/a.py'])
})

for (const [what, breakIt, parts] of [
  ['依存の外の import が入った', (s) => s.writeRepo(A, BACK), [A, B]],
  ['ファイルが消えた', (s) => rmSync(path.join(s.repo, A)), [A]],
]) {
  test(`next: 受理の後に${what}単位を rework に戻し、complete にせず、テストも書かない。直せば complete になる`, async (t) => {
    const s = await accepted(t)
    breakIt(s)
    const n = next(s)
    assert.equal(n.step, 'implement', JSON.stringify(n))
    assert.equal(existsSync(testFile(s)), false)
    assert.deepEqual([unitOf(s, 'U1').impl_for, unitOf(s, 'U1').rounds], [null, 1])
    assert.deepEqual([unitOf(s, 'U2').impl_for, unitOf(s, 'U2').rounds], ['h-u2-v1', 0], '違反の無い単位は戻さない')

    const seen = []
    const r = await s.drive(impl(GOOD, seen))
    assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
    assert.deepEqual(seen.map(([id]) => id), ['U1'])
    for (const x of parts) assert.ok(seen[0][1].some((c) => c.includes(x)), `差し戻しの理由に ${x} が無い: ${JSON.stringify(seen[0][1])}`)
    assert.equal(existsSync(testFile(s)), true)
  })
}

test('next: complete の後に違反へ変われば、rework に戻している間の boundary_test は null になる', async (t) => {
  const s = await accepted(t)
  assert.equal(next(s).stop, 'complete')
  assert.notEqual(statusOf(s).boundary_test, null)
  s.writeRepo(A, BACK)
  assert.equal(next(s).step, 'implement')
  assert.equal(statusOf(s).boundary_test, null)
})

test('next: 所有外のファイルが変わって pure の単位が I/O に届いても、届いた単位を rework に戻す', async (t) => {
  const s = setup(t, { design: withBoundaries({ pure: ['U1'] }) })
  s.writeRepo('lib/shared.mjs', 'export const x = 1\n')
  const r = await s.drive(impl({ [A]: "export * from '../lib/shared.mjs'\n" }), { maxSteps: 1 })
  assert.equal(r.stop, null, JSON.stringify(r.stop))
  s.writeRepo('lib/shared.mjs', "export * from 'node:fs'\n")
  assert.equal(next(s).step, 'implement')
  assert.equal(unitOf(s, 'U1').rounds, 1)
})

test('next: 受理の後の違反が続けば、max_unit_rounds を超えた所で needs_input になって止まる', async (t) => {
  const s = setup(t, { args: ['--max-unit-rounds', '2'] })
  let stop = null
  let waves = 0
  for (let i = 0; i < 8 && !stop; i++) {
    const r = await s.drive(impl(), { maxSteps: 1 })
    stop = r.stop
    if (stop) break
    waves += 1
    s.writeRepo(A, BACK)
  }
  assert.equal(stop && stop.stop, 'needs_input', JSON.stringify(stop))
  assert.equal(stop.questions.length, 1)
  assert.match(stop.questions[0].id, /^rounds:U1#/)
  assert.ok(stop.questions[0].text.includes(B), '問いに違反の相手がある')
  assert.equal(waves, 3, '最初の実装と、上限までの 2 回の書き直し')
  assert.equal(existsSync(testFile(s)), false)
})

test('next: 設計の boundaries が変われば、今の設計の規則でテストを書き直す', async (t) => {
  const s = await accepted(t)
  assert.equal(next(s).stop, 'complete')
  const before = statusOf(s).boundary_test
  s.putDesign(designFixture(s.docsDir, { version: 'design-v2', boundaries: { ...boundariesFor(), pure: ['U1'] } }))
  assert.equal(next(s).stop, 'complete')
  const after = statusOf(s).boundary_test
  assert.equal(after.path, before.path)
  assert.notEqual(after.hash, before.hash)
})

test('next: 同じ path に生成の印の無いファイルがあれば、上書きせず blocked で止まり、退ければ complete になる', async (t) => {
  const s = await accepted(t)
  const mine = "import test from 'node:test'\ntest('手で書いた', () => {})\n"
  s.writeRepo(BOUNDARY_TEST, mine)
  const n = next(s)
  assert.deepEqual([n.stop, n.cause], ['blocked', 'boundary_test'], JSON.stringify(n))
  assert.ok(n.reasons.some((r) => r.includes(BOUNDARY_TEST)), JSON.stringify(n.reasons))
  assert.equal(readFileSync(testFile(s), 'utf8'), mine)
  assert.equal(statusOf(s).boundary_test, null)
  assert.equal(statusOf(s).stopped.stop, 'blocked')

  rmSync(testFile(s))
  assert.equal(next(s).stop, 'complete')
})

// 事前の照合は通り、テストを流す子プロセスだけが落ちる環境。cli は同じプロセスで動くので、NODE_OPTIONS は子にだけ効く。
function breakChild(t, s) {
  const before = process.env.NODE_OPTIONS
  const restore = () => { if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before }
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(path.join(s.d, 'missing.cjs'))}`
  t.after(restore)
  return restore
}

test('next: 書いたテストを流して落ちれば、前の状態（無い・前の本文）に戻して blocked で止まり、直れば complete になる', async (t) => {
  for (const had of [false, true]) {
    const s = await accepted(t)
    if (had) {
      assert.equal(next(s).stop, 'complete')
      s.putDesign(designFixture(s.docsDir, { version: 'design-v2', boundaries: { ...boundariesFor(), pure: ['U1'] } }))
    }
    const before = had ? readFileSync(testFile(s), 'utf8') : null
    const dir = existsSync(path.dirname(testFile(s)))
    assert.equal(dir, had, 'テストが無いときは、置き場のディレクトリも無い')
    const restore = breakChild(t, s)
    const n = next(s)
    restore()
    assert.deepEqual([n.stop, n.cause], ['blocked', 'boundary_test'], JSON.stringify(n))
    assert.ok(n.reasons.some((r) => r.includes(BOUNDARY_TEST)), JSON.stringify(n.reasons))
    assert.equal(existsSync(testFile(s)) ? readFileSync(testFile(s), 'utf8') : null, before)
    assert.equal(existsSync(path.dirname(testFile(s))), dir, '作ったディレクトリも戻す')
    assert.equal(statusOf(s).boundary_test, null)

    assert.equal(next(s).stop, 'complete')
    assert.notEqual(readFileSync(testFile(s), 'utf8'), before)
  }
})

test('next: 照らすものが無い設計（JS/TS のファイルを持つ code の単位が 1 つ以下で pure が空）では、テストを書かず boundary_test は null', async (t) => {
  const doc = (u) => ({ ...u, kind: 'doc', paths: ['README.md'], tests: [], test_uses: [] })
  for (const [what, change, testStatus] of [
    ['1 つも無い', doc, testStatusFixture({}, { units: [] })],
    ['1 つだけ', (u) => u, testStatusFixture(undefined, { units: testStatusFixture().units.slice(0, 1) })],
  ]) {
    const s = setup(t, { design: (docsDir) => designFixture(docsDir, { units: [change(designFixture(docsDir).units[0])] }), testStatus })
    assert.equal(s.r.code, 0, `${what}: ${s.r.error}`)
    const r = await s.drive(impl())
    assert.equal(r.stop.stop, 'complete', `${what}: ${JSON.stringify(r.stop)}`)
    assert.equal(r.stop.boundary_test, null, what)
    assert.equal(statusOf(s).boundary_test, null, what)
    assert.equal(existsSync(testFile(s)), false, what)
  }
})
