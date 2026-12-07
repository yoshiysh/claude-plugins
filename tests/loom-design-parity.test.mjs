// S5 完了条件の parity テスト（docs/design/loom.md#s5-design）:
// coverage-build の設計照合・描画（checkArch・checkSpec・ARCH_INVARIANTS・LINK_PATTERN・VAGUE_WORDS・renderDesign・designHash）と
// design スキルが同じ入力に対して同じ結果を返すことを検証する（複数スキルを跨ぐためリポジトリ直下 tests/ に置く）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { C as buildC, designHash as buildDesignHash, renderDesign as buildRenderDesign } from '../.agents/skills/coverage-build/scripts/build-core.mjs'
import { C as designC, designHash as designDesignHash, renderDesign as designRenderDesign } from '../.agents/skills/design/scripts/design-core.mjs'

test('定数・スキーマの parity: ARCH_INVARIANTS・LINK_PATTERN・VAGUE_WORDS・MAX_SPEC_LINES・MAX_UNIT_PATHS・ARCH_SCHEMA・SPEC_SCHEMA', () => {
  assert.deepEqual(designC.ARCH_INVARIANTS, buildC.ARCH_INVARIANTS)
  assert.equal(designC.LINK_PATTERN, buildC.LINK_PATTERN)
  assert.deepEqual(designC.VAGUE_WORDS, buildC.VAGUE_WORDS)
  assert.equal(designC.MAX_SPEC_LINES, buildC.MAX_SPEC_LINES)
  assert.equal(designC.MAX_UNIT_PATHS, buildC.MAX_UNIT_PATHS)
  assert.deepEqual(designC.ARCH_SCHEMA, buildC.ARCH_SCHEMA)
  assert.deepEqual(designC.SPEC_SCHEMA, buildC.SPEC_SCHEMA)
})

test('checkArch の parity: 正常・違反の各入力で build と design が同じ問題一覧を返す', () => {
  const ctx = { coverIds: ['AC1'], inputs: ['in.md'] }
  const valid = () => ({
    units: [
      { id: 'U1', kind: 'code', title: '土台', responsibility: 'コア', paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'] },
      { id: 'U2', kind: 'code', title: '入口', responsibility: 'CLI', paths: ['src/b.mjs'], tests: ['src/b.test.mjs'], test_uses: ['src/a.mjs'], depends_on: ['U1'], covers: ['AC1'] },
    ],
    contracts: [
      {
        id: 'X1', subject: '結果', producer: 'U1', consumers: ['U2'],
        rows: [{ value: 'ok', producer_does: 'ok を返す', handling: [{ unit: 'U2', does: '0 を返す' }] }],
      },
    ],
    copies: [{ id: 'C1', rule: '定数', canonical: 'src/a.mjs', copies: ['src/b.mjs'], check: 'src/b.test.mjs' }],
    inputs_read: [{ path: 'in.md', quotes: ['入力の逐語引用テキスト'] }],
    inputs_not_read: [],
    questions: [],
  })

  const muts = [
    (a) => a,
    (a) => { a.units[0].test_uses = ['src/b.mjs']; return a },
    (a) => { a.units[1].paths = ['src/a.mjs/sub.mjs']; return a },
    (a) => { a.units[1].depends_on = []; return a },
    (a) => { a.contracts[0].rows[0].handling = []; return a },
    (a) => { a.copies[0].check = 'src/other.test.mjs'; return a },
    (a) => { a.inputs_read = []; return a },
    (a) => { a.questions = [{ id: 'Q1', question: 'どちらにするか', why_value_judgment: '', options: [] }]; return a },
  ]
  for (const m of muts) {
    const inp = m(valid())
    assert.deepEqual(designC.checkArch(inp, ctx), buildC.checkArch(inp, ctx))
  }
})

test('checkSpec の parity: 正常・違反の各入力で build と design が同じ問題一覧を返す', () => {
  const unit = { id: 'U1', kind: 'code' }
  const ctx = { rowIds: ['X1-1'], readable: ['src/a.mjs'] }
  const valid = () => ({
    unit_id: 'U1',
    spec: '入力を受け取り処理して返す。',
    acceptance: ['正常値を返す'],
    behaviors: [{ text: '処理する', accepts: [1], rows: ['X1-1'] }],
    partitions: [{ name: 'k', values: ['a', 'b'] }],
    cases: [
      { condition: 'a のとき', expect: 'A', accepts: [1], covers: ['k=a'] },
      { condition: 'b のとき', expect: 'B', accepts: [1], covers: ['k=b'] },
    ],
    premises: [{ claim: '前提', path: 'src/a.mjs', quote: 'export const A = 1' }],
    unverified: [{ claim: '未確認', if_broken: '停止する' }],
    allowed_optional: [],
  })

  const muts = [
    (r) => r,
    (r) => { r.behaviors[0].rows = []; return r },
    (r) => { r.cases = [r.cases[0]]; return r },
    (r) => { r.premises[0].path = 'src/nope.mjs'; return r },
    (r) => { r.spec = '必要に応じて値を丸める。'; return r },
    (r) => { r.spec = '必要に応じて値を丸める。'; r.allowed_optional = [{ quote: '必要に応じて値を丸める。', why: '権限' }]; return r },
    (r) => { r.spec = Array.from({ length: 81 }, (_, i) => `line ${i}`).join('\n'); return r },
  ]
  for (const m of muts) {
    const inp = m(valid())
    assert.deepEqual(designC.checkSpec(inp, unit, ctx), buildC.checkSpec(inp, unit, ctx))
  }
})

// 注: build の unitList は L.arch.units 順、design の unitList は id の数値順（U1, U2, ...）で一意に並べる意図的な簡略化がある。
test('renderDesign と designHash の parity: 同じ方式設計・詳細設計から一字一句同じ Markdown と同じ designHash を出す', () => {
  const L = {
    arch: {
      units: ['U1', 'U2'],
      contracts: [
        {
          id: 'X1', subject: '結果コード', producer: 'U1', consumers: ['U2'],
          rows: [{ value: 'ok', producer_does: 'ok を返す', handling: [{ unit: 'U2', does: '終了状態 0' }] }],
        },
      ],
      copies: [{ id: 'C1', rule: '定数', canonical: 'src/a.mjs', copies: ['src/b.mjs'], check: 'src/b.test.mjs' }],
    },
    units: {
      U1: {
        id: 'U1', kind: 'code', title: '土台', responsibility: 'コア処理',
        paths: ['src/a.mjs'], tests: ['src/a.test.mjs'], test_uses: [], depends_on: [], covers: ['AC1'],
        spec: '入力を処理して返す。',
        acceptance: [{ id: 'U1A1', text: '正常値を返す' }],
        behaviors: [{ text: '処理する', accepts: [1], rows: ['X1-1'] }],
        partitions: [{ name: 'k', values: ['a', 'b'] }],
        cases: [{ condition: 'a のとき', expect: 'A', accepts: [1], covers: ['k=a'] }],
        premises: [{ claim: '前提', path: 'src/a.mjs', quote: 'export const A = 1' }],
        unverified: [{ claim: '未確認', if_broken: '停止' }],
        allowed_optional: [{ quote: '必要に応じて', why: '権限' }],
      },
      U2: {
        id: 'U2', kind: 'doc', title: '文書', responsibility: '説明',
        paths: ['README.md'], tests: [], test_uses: [], depends_on: ['U1'], covers: ['AC1'],
        spec: '説明を書く。',
        acceptance: [{ id: 'U2A1', text: '記述がある' }],
        behaviors: [{ text: '記載する', accepts: [1], rows: ['X1-1'] }],
        partitions: [], cases: [], premises: [], unverified: [], allowed_optional: [],
      },
    },
  }
  assert.deepEqual(designRenderDesign(L), buildRenderDesign(L))
  assert.equal(designDesignHash(L.units.U1, L), buildDesignHash(L.units.U1, L))
  assert.equal(designDesignHash(L.units.U2, L), buildDesignHash(L.units.U2, L))
})
