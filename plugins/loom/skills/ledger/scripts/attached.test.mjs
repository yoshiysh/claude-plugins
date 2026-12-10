// 契約ファイルの添付（references/api.md「添付」、design の references/design.md「設計の写し」）: attach・writeContract の指紋の照合・readAttached の拒否。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LedgerError, UNCERTAINTY, openLedger, readAttached, readContract } from './api.mjs'
import { DESIGN_DOCS, attachDesign, isLedgerError, makeState, skillFile, tmpRoot, validDesign, validGoal } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)

function setup(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const W = openLedger(skillFile(root, 'design'), state)
  return { root, state, W, docs: path.join(state, 'out', 'design', 'docs') }
}
// 添付と契約を書いた状態。
function written(t) {
  const s = setup(t)
  const c = attachDesign(s.W)
  s.W.writeContract('design.json', c)
  return { ...s, c }
}

test('attach は out/<owner>/<name> に書き、中身の sha256 の先頭 16 桁を返す。readAttached は契約に挙がった名前の path と中身を返す', (t) => {
  const { state, c, docs } = written(t)
  assert.deepEqual(c.files.map((f) => f.name), Object.keys(DESIGN_DOCS))
  for (const f of c.files) assert.match(f.hash, /^[0-9a-f]{16}$/)
  assert.notEqual(c.files[1].hash, c.files[2].hash)
  for (const [name, text] of Object.entries(DESIGN_DOCS)) {
    const r = readAttached(state, KIND.DESIGN, name)
    assert.equal(r.text, text)
    assert.equal(r.path, path.join(docs, path.basename(name)))
    assert.equal(readFileSync(r.path, 'utf8'), text)
  }
  assert.deepEqual(readContract(state, KIND.DESIGN), c)
})

test('attach: 同じ名前に書き直すと中身と指紋が変わる', (t) => {
  const { W } = setup(t)
  const a = W.attach('docs/U1.md', 'a\n')
  const b = W.attach('docs/U1.md', 'b\n')
  assert.equal(a.name, 'docs/U1.md')
  assert.notEqual(a.hash, b.hash)
})

const BAD_NAMES = [
  ['ディレクトリを持たない名前（契約ファイルと同じ層）', 'design.json'],
  ['ディレクトリを持たない名前', 'U1.md'],
  ['置き場の外へ出る名前', '../goal/goal.json'],
  ['途中で外へ出る名前', 'docs/../../x.md'],
  ['絶対 path', '/tmp/x.md'],
  ['空の名前', ''],
  ['末尾が / の名前（契約ファイルを指す）', 'design.json/'],
  ['末尾が / の名前（添付の別名）', 'docs/U1.md/'],
  ['/ が続く名前', 'docs//U1.md'],
]
for (const [what, name] of BAD_NAMES) {
  test(`attach は${what}を書かずに拒む: ${JSON.stringify(name)}`, (t) => {
    const { W } = setup(t)
    assert.throws(() => W.attach(name, 'x'), isLE)
  })
}

test('attach は添付を持たない種類の持ち主（goal）を拒む', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  const G = openLedger(skillFile(root, 'goal'), state)
  assert.throws(() => G.attach('docs/x.md', 'x'), isLE)
})

test('attach は途中のディレクトリが symlink なら外へ書かずに拒む', (t) => {
  const { root, W, state } = setup(t)
  const outside = path.join(root, 'outside')
  mkdirSync(outside)
  mkdirSync(path.join(state, 'out', 'design'), { recursive: true })
  symlinkSync(outside, path.join(state, 'out', 'design', 'docs'))
  assert.throws(() => W.attach('docs/U1.md', 'x'), isLE)
  assert.throws(() => readFileSync(path.join(outside, 'U1.md')), /ENOENT/)
})

test('attach は置き場の中を指す途中の symlink も拒む', (t) => {
  const { W, state } = setup(t)
  const real = path.join(state, 'out', 'design', 'real')
  mkdirSync(real, { recursive: true })
  symlinkSync(real, path.join(state, 'out', 'design', 'docs'))
  assert.throws(() => W.attach('docs/U1.md', 'x'), isLE)
})

test('writeContract は指紋の合わない添付・無い添付を挙げた契約を書かずに拒む', (t) => {
  const { state, W } = setup(t)
  const c = attachDesign(W)
  const wrong = { ...c, files: c.files.map((f, i) => (i === 1 ? { ...f, hash: '0000000000000000' } : f)) }
  assert.throws(() => W.writeContract('design.json', wrong), isLE)
  const ghost = { ...c, files: [...c.files, { name: 'docs/U9.md', hash: c.files[0].hash }] }
  assert.throws(() => W.writeContract('design.json', ghost), isLE)
  assert.equal(readContract(state, KIND.DESIGN), null)
  // 添付を attach の後に書き換えると、その指紋の契約は書けない。
  writeFileSync(path.join(state, 'out', 'design', 'docs', 'U1.md'), 'changed\n')
  assert.throws(() => W.writeContract('design.json', c), isLE)
  assert.equal(readContract(state, KIND.DESIGN), null)
})

test('writeContract は添付が symlink なら拒む', (t) => {
  const { root, state, W } = setup(t)
  const c = attachDesign(W)
  const f = path.join(state, 'out', 'design', 'docs', 'U1.md')
  const outside = path.join(root, 'U1.md')
  writeFileSync(outside, DESIGN_DOCS['docs/U1.md'])
  renameSync(f, path.join(root, 'old.md'))
  symlinkSync(outside, f)
  assert.throws(() => W.writeContract('design.json', c), isLE)
})

test('readAttached: 契約に挙がらない名前（消えた単位の古い写しを含む）を拒む', (t) => {
  const { state, W } = setup(t)
  W.attach('docs/U3.md', '# U3\n')
  W.writeContract('design.json', attachDesign(W))
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U3.md'), isLE)
  assert.throws(() => readAttached(state, KIND.DESIGN, 'design.json'), isLE)
})

test('readAttached: 書いた後に中身を変えた添付を指紋の不一致で拒む', (t) => {
  const { state, docs } = written(t)
  writeFileSync(path.join(docs, 'U2.md'), 'changed\n')
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U2.md'), isLE)
  assert.equal(readAttached(state, KIND.DESIGN, 'docs/U1.md').text, DESIGN_DOCS['docs/U1.md'])
})

test('readAttached: leaf の symlink を、指す先の中身が指紋と合っても拒む', (t) => {
  const { root, state, docs } = written(t)
  const outside = path.join(root, 'U1.md')
  writeFileSync(outside, DESIGN_DOCS['docs/U1.md'])
  renameSync(path.join(docs, 'U1.md'), path.join(root, 'old.md'))
  symlinkSync(outside, path.join(docs, 'U1.md'))
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U1.md'), isLE)
})

test('readAttached: 途中のディレクトリ（docs/）の symlink を、指す先の中身が指紋と合っても拒む', (t) => {
  const { root, state, docs } = written(t)
  const moved = path.join(root, 'docs')
  renameSync(docs, moved)
  symlinkSync(moved, docs)
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U1.md'), isLE)
})

test('readAttached: 契約に置き場の外を指す名前があっても、外を読まずに拒む', (t) => {
  const { root, state, W } = setup(t)
  const c = attachDesign(W)
  W.writeContract('design.json', c)
  const outside = path.join(root, 'x.md')
  writeFileSync(outside, 'x\n')
  // 書く口を通さずに置いた、外を指す名前の契約（スキーマは通る）。
  const bad = { ...c, files: [...c.files, { name: '../../../x.md', hash: c.files[0].hash }] }
  writeFileSync(path.join(state, 'out', 'design', 'design.json'), JSON.stringify(bad))
  assert.throws(() => readAttached(state, KIND.DESIGN, '../../../x.md'), isLE)
})

test('readAttached: 契約が無い、添付を持たない種類、KIND でない種類を拒む', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U1.md'), isLE)
  openLedger(skillFile(root, 'goal'), state).writeContract('goal.json', validGoal())
  assert.throws(() => readAttached(state, KIND.GOAL, 'docs/U1.md'), isLE)
  assert.throws(() => readAttached(state, 'DESIGN_X', 'docs/U1.md'), isLE)
})

test('DESIGN_SCHEMA: files の項は { name, hash } で、文字列の配列（今までの絶対 path の形）を拒む', (t) => {
  const { W } = setup(t)
  const c = attachDesign(W)
  assert.throws(() => W.writeContract('design.json', { ...c, files: c.files.map((f) => f.name) }), isLE)
  assert.throws(() => W.writeContract('design.json', { ...c, files: c.files.map((f) => ({ ...f, extra: 1 })) }), isLE)
  assert.throws(() => W.writeContract('design.json', validDesign()), isLE, '指紋の合わない見本は書けない')
})

test('writeContract は files に同じ名前を 2 度挙げた契約を書かずに拒む', (t) => {
  const { state, W } = setup(t)
  const c = attachDesign(W)
  assert.throws(() => W.writeContract('design.json', { ...c, files: [...c.files, c.files[0]] }), isLE)
  assert.equal(readContract(state, KIND.DESIGN), null)
})

test('readAttached: 末尾が / の名前（同じファイルの別名）を拒む', (t) => {
  const { state } = written(t)
  assert.throws(() => readAttached(state, KIND.DESIGN, 'docs/U1.md/'), isLE)
})

// 単位の不確かさ（#331）: 段は UNCERTAINTY の閉集合で、無い・外の値の設計の契約は書けない。
test('設計の契約: units[].uncertainty は UNCERTAINTY の段のどれかで、uncertain_about は文字列。無い・外の値は書けない', (t) => {
  assert.deepEqual([...UNCERTAINTY], ['high', 'medium', 'low'])
  const { W, state } = setup(t)
  const c = attachDesign(W)
  for (const u of c.units) assert.ok(UNCERTAINTY.includes(u.uncertainty))
  W.writeContract('design.json', c)
  assert.equal(readContract(state, KIND.DESIGN).units[0].uncertainty, c.units[0].uncertainty)
  const bad = structuredClone(c)
  bad.units[0].uncertainty = 'unknown'
  assert.throws(() => W.writeContract('design.json', bad), /uncertainty/)
  const missing = structuredClone(c)
  delete missing.units[0].uncertain_about
  assert.throws(() => W.writeContract('design.json', missing), /uncertain_about/)
})
