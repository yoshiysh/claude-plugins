import test from 'node:test'
import assert from 'node:assert/strict'
import { C, applyRework, dependents, designHash, newLedger, renderDesign } from './design-core.mjs'

const ROLES = {
  architect: { model: 'opus', effort: 'medium' },
  unit_designer: { model: 'opus', effort: 'medium', context_tokens: 1_000_000 },
}

const baseArch = () => ({
  units: [
    { id: 'U1', kind: 'code', title: '土台', responsibility: 'コア処理', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'] },
    { id: 'U2', kind: 'code', title: '入口', responsibility: '呼び出し', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], test_uses: ['src/a.mjs'], depends_on: ['U1'], covers: ['AC1'] },
  ],
  contracts: [
    {
      id: 'X1', subject: '結果', producer: 'U1', consumers: ['U2'],
      rows: [{ value: 'ok', producer_does: '成功を返す', handling: [{ unit: 'U2', does: '0 を返す' }] }],
    },
  ],
  copies: [
    { id: 'C1', rule: '共有定数', canonical: 'src/a.mjs', copies: ['src/b.mjs'], check: 'src/b.test.mjs' },
  ],
  inputs_read: [],
  inputs_not_read: [],
  questions: [],
})

const baseSpec = (id = 'U1') => ({
  unit_id: id,
  spec: '仕様の本文。\n入力を処理して返す。',
  acceptance: ['正常値を返す'],
  behaviors: [{ text: '入力を処理する', accepts: [1], rows: ['X1-1'] }],
  partitions: [{ name: 'kind', values: ['a', 'b'] }],
  cases: [
    { condition: 'a のとき', expect: 'A を返す', accepts: [1], covers: ['kind=a'] },
    { condition: 'b のとき', expect: 'B を返す', accepts: [1], covers: ['kind=b'] },
  ],
  premises: [],
  unverified: [],
  allowed_optional: [],
})

test('checkArch: 正常な方式設計を通し、逆向き依存・祖先衝突・contracts/copies 違反を拒否する', () => {
  const ctx = { coverIds: ['AC1'], inputs: [] }
  assert.deepEqual(C.checkArch(baseArch(), ctx), [])

  // 逆向き test_uses
  const badUses = baseArch()
  badUses.units[0].test_uses = ['src/b.mjs']
  assert.ok(C.checkArch(badUses, ctx).some((x) => x.includes('逆向きの依存')))

  // 祖先と子の衝突
  const badAnc = baseArch()
  badAnc.units[1].paths = ['src/a.mjs/sub.mjs']
  assert.ok(C.checkArch(badAnc, ctx).some((x) => x.includes('祖先')))

  // contracts: consumer に依存が無い
  const badCon = baseArch()
  badCon.units[1].depends_on = []
  assert.ok(C.checkArch(badCon, ctx).some((x) => x.includes('依存の閉包に producer')))

  // copies: check がどの単位の tests にも test_uses にも無い
  const badCopy = baseArch()
  badCopy.copies[0].check = 'src/unknown.test.mjs'
  assert.ok(C.checkArch(badCopy, ctx).some((x) => x.includes('一致を照らすテスト')))
})

test('checkSpec: 正常な詳細設計を通し、境界行未カバー・分け方未カバー・未許可の決めきらない語を拒否する', () => {
  const u = { id: 'U1', kind: 'code' }
  const ctx = { rowIds: ['X1-1'], readable: ['src/a.mjs'] }
  assert.deepEqual(C.checkSpec(baseSpec('U1'), u, ctx), [])

  // 境界行未カバー
  const noRow = baseSpec('U1')
  noRow.behaviors[0].rows = []
  assert.ok(C.checkSpec(noRow, u, ctx).some((x) => x.includes('境界の行 X1-1')))

  // 分け方未カバー
  const noPart = baseSpec('U1')
  noPart.cases = [noPart.cases[0]]
  assert.ok(C.checkSpec(noPart, u, ctx).some((x) => x.includes('分け方の値 kind=b')))

  // 決めきらない語（未許可は拒否、allowed_optional で許可すれば通過）
  const vague = baseSpec('U1')
  vague.spec = '必要に応じて値を正規化する。'
  assert.ok(C.checkSpec(vague, u, ctx).some((x) => x.includes('必要に応じて')))
  vague.allowed_optional = [{ quote: '必要に応じて値を正規化する。', why: '入力形式ごとの判断を許す' }]
  assert.deepEqual(C.checkSpec(vague, u, ctx), [])
})

test('ARCH_INVARIANTS と LINK_PATTERN の契約', () => {
  assert.equal(C.ARCH_INVARIANTS.length, 7)
  const re = new RegExp(`^(?:${C.LINK_PATTERN})$`)
  assert.equal(re.test('X1-1'), true)
  assert.equal(re.test('U1A1'), true)
  assert.equal(re.test('U2S3'), true)
  assert.equal(re.test('X1'), false)
  assert.equal(re.test('U1C1'), false)
})

test('designHash・renderDesign・dependents・applyRework の振る舞い', () => {
  const L = newLedger({
    goal: { version: 'g1', text: 't', goal: [], criteria: [{ id: 'AC1', text: 'c', cites: [] }], constraints: [], decisions: [] },
    repo: '/tmp/repo', roles: ROLES,
  })
  const a = baseArch()
  L.arch = { contracts: a.contracts, copies: a.copies, inputs_read: [], inputs_not_read: [], questions: [] }
  for (const u of a.units) {
    L.units[u.id] = { ...u, spec: '仕様', acceptance: [{ id: `${u.id}A1`, text: 'ok' }], behaviors: [], partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [], need_design: false, rounds: 0, causes: [], tries: 0 }
    L.units[u.id].design_hash = designHash(L.units[u.id], L)
  }

  const docs = renderDesign(L)
  assert.ok(docs['_architecture.md'].includes('## 方式設計の照合が保証すること'))
  assert.ok(docs['_architecture.md'].includes('| X1-1 |'))
  assert.ok(docs['U1.md'].includes('# U1: 土台'))

  // 境界の行変更で producer と consumer の designHash が変わる
  const h1Before = designHash(L.units.U1, L)
  L.arch.contracts[0].rows[0].producer_does = '別の成功を返す'
  assert.notEqual(designHash(L.units.U1, L), h1Before)

  // dependents と applyRework（U1 を差し戻すと依存元の U2 もやり直し対象になり rounds が増える）
  assert.deepEqual(dependents(L, 'U1').sort(), ['U1', 'U2'])
  const r = applyRework(L, { units: ['U1'], causes: { U1: ['原因 1'] } })
  assert.deepEqual(r.touched.sort(), ['U1', 'U2'])
  assert.equal(L.units.U1.need_design, true)
  assert.equal(L.units.U2.need_design, true)
  assert.equal(L.units.U1.rounds, 1)
  assert.equal(L.units.U2.rounds, 1)
})
