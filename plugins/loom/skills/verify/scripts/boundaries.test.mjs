// #261: implement が書いた「依存と分離のテスト」（IMPLEMENT_STATUS の boundary_test）を、verify の full の鍵と check に入れる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, canon, hashFiles, readContract } from '../../ledger/scripts/api.mjs'
import { cli, putContract, setup } from './test-harness.mjs'

const REL = 'tests/design-boundaries.test.mjs'
const PASS = "import test from 'node:test'\ntest('依存', () => {})\n"
const FAIL = "import test from 'node:test'\ntest('依存', () => { throw new Error('src/app.mjs が src/x.mjs を import する') })\n"
const OWN = JSON.stringify(['node', '-v'])

const boundary = (hash = 'h1') => ({ path: REL, hash, unchecked: [] })
function putImplement(s, boundary_test) {
  putContract(s.state, 'implement', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    design_version: 'design-v1', boundary_test,
    units: [{ id: 'U1', design_hash: 'h-u1-v1', impl_for: 'h-u1-v1', impl_hash: [{ path: 'src/app.mjs', hash: 'i1' }], rounds: 0 }],
  })
}
const next = (s) => { const n = cli('next', '--state', s.state); assert.equal(n.code, 0, JSON.stringify(n)); return n }
const keyOf = (s) => { next(s); return readContract(s.state, KIND.VERIFY_STATUS).impl_key }
const boundaryChecks = (n) => n.checks.filter((c) => c.argv.length === 3 && c.argv[1] === '--test' && c.argv[2] === REL && /^node(\.exe)?$/.test(path.basename(c.argv[0])))

// boundary_test が無いときの鍵（今の式）: 設計の版と、受け持ちの全ファイルの指紋。
function plainKey(s) {
  const rels = ['src/app.mjs', 'src/app.test.mjs']
  const abs = rels.map((r) => path.resolve(s.repo, r))
  const hs = hashFiles(abs)
  return createHash('sha256').update(canon({ design_version: 'design-v1', files: Object.fromEntries(rels.map((r, i) => [r, hs[abs[i]]])) })).digest('hex').slice(0, 16)
}

test('impl_key: boundary_test が null か implement の契約が無ければ今の式のままで、boundary_test の hash ごとに変わる', (t) => {
  const s = setup(t, { args: ['--check', OWN] })
  const plain = plainKey(s)
  assert.equal(keyOf(s), plain)
  putImplement(s, null)
  assert.equal(keyOf(s), plain)
  putImplement(s, boundary('h1'))
  const k1 = keyOf(s)
  assert.notEqual(k1, plain)
  assert.equal(keyOf(s), k1)
  putImplement(s, boundary('h2'))
  assert.equal(new Set([plain, k1, keyOf(s)]).size, 3)
})

test('check: full は利用者の check に node --test <path> を 1 つ足し、id は重ならない。boundary_test が null なら足さない', (t) => {
  const s = setup(t, { args: ['--check', OWN] })
  putImplement(s, null)
  const plain = next(s)
  assert.equal(plain.step, 'checks', JSON.stringify(plain))
  assert.deepEqual(plain.checks.map((c) => c.argv), [JSON.parse(OWN)])

  putImplement(s, boundary())
  for (const n of [next(s), next(s)]) {
    assert.equal(n.step, 'checks', JSON.stringify(n))
    assert.equal(boundaryChecks(n).length, 1, JSON.stringify(n.checks))
    assert.equal(n.checks.length, 2, '呼ぶたびに増えない')
    assert.ok(n.checks.some((c) => JSON.stringify(c.argv) === OWN))
    assert.equal(new Set(n.checks.map((c) => c.id)).size, 2)
  }
})

test('check: 利用者の check が無くても、boundary_test があれば流す。null なら checks の手に入らない', (t) => {
  const s = setup(t)
  putImplement(s, boundary())
  const n = next(s)
  assert.equal(n.step, 'checks', JSON.stringify(n))
  assert.equal(boundaryChecks(n).length, 1)

  const none = setup(t)
  putImplement(none, null)
  assert.equal(next(none).step, 'e2e')
})

test('check: full でない mode（指摘の再現）では、boundary_test があっても check を流さない', (t) => {
  const s = setup(t)
  const file = path.join(s.d, 'repro.json')
  writeFileSync(file, JSON.stringify([{ id: 'F1', claim: '空入力で落ちる', claim_kind: 'behavior', evidence_level: 2, paths: ['src/app.mjs'] }]))
  const only = setup(t, { args: ['--mode', 'repro', '--file', file] })
  assert.equal(only.r.code, 0, only.r.error)
  putImplement(only, boundary())
  assert.equal(next(only).step, 'repro')
})

for (const [what, text, passed] of [['通るテスト', PASS, true], ['落ちるテスト', FAIL, false]]) {
  test(`check: run-checks が repo の${what}を本当に流し、passed: ${passed} を記録する`, (t) => {
    // 入れ子の node --test は、外の NODE_TEST_CONTEXT を継ぐと何も流さず 0 で終わる。verify が渡さないことも照らす。
    const s = setup(t)
    s.writeRepo(REL, text)
    putImplement(s, boundary())
    assert.equal(next(s).step, 'checks')
    const r = cli('run-checks', '--state', s.state)
    assert.equal(r.code, 0, JSON.stringify(r))
    const st = readContract(s.state, KIND.VERIFY_STATUS)
    assert.equal(st.checks.passed, passed, JSON.stringify(st.checks))
    assert.equal(st.checks.results.length, 1)
    assert.match(s.readOwn(st.checks.results[0].log), /依存/, 'テストの出力が記録にある')
  })
}

test('check: 流した後に boundary_test の hash が変われば、check を流し直す', (t) => {
  const s = setup(t)
  s.writeRepo(REL, PASS)
  putImplement(s, boundary('h1'))
  assert.equal(next(s).step, 'checks')
  assert.equal(cli('run-checks', '--state', s.state).code, 0)
  putImplement(s, boundary('h2'))
  assert.equal(next(s).step, 'checks')
})
