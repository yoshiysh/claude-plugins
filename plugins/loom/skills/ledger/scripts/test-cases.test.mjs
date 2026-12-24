// テストの設計のケースと分け方の純関数: 契約の ID（caseId）・形と実現できない組み合わせ（caseFormProblems）・
// 仕様との照合（caseCoverageProblems）。期待値は test の references/design.md「テストの設計の契約」と loom の test_design の表から決める。
import test from 'node:test'
import assert from 'node:assert/strict'
import { canon, caseCoverageProblems, caseFormProblems, caseId, contentHash } from './api.mjs'

const CASE = { id: 'TC-3', spec_ids: ['SP-N-1', 'SP-N-2'], covers: ['size=0'], condition: '件数 0', expect: '拒む', before: 'fail', property: null }
const PROPERTY = { statement: '範囲内なら常に受ける', range: '1〜100', runs: 100, seed: '42' }

// ---------------- caseId ----------------

test('caseId: 番号に、spec_ids・condition・expect・property の canon の contentHash の先頭 6 桁を付ける', () => {
  const of = { spec_ids: ['SP-N-1', 'SP-N-2'], condition: '件数 0', expect: '拒む', property: null }
  assert.equal(caseId(CASE), `TC-3-${contentHash(Buffer.from(canon(of))).slice(0, 6)}`)
  assert.match(caseId({ ...CASE, property: PROPERTY }), /^TC-3-[0-9a-f]{6}$/)
})

const hashOf = (c) => caseId(c).split('-').at(-1)
const SAME = {
  'spec_ids の並び': { spec_ids: ['SP-N-2', 'SP-N-1'] },
  'spec_ids の重複': { spec_ids: ['SP-N-1', 'SP-N-2', 'SP-N-1'] },
  'condition の空白': { condition: '  件数\n 　0 ' },
  'expect の前後の空白': { expect: ' 拒む\n' },
  番号: { id: 'TC-7' },
  before: { before: 'pass' },
  covers: { covers: ['size=1', 'kind=新規'] },
}
for (const [name, o] of Object.entries(SAME)) test(`caseId: ${name}の違いでは hash が同じ`, () => assert.equal(hashOf({ ...CASE, ...o }), hashOf(CASE)))
test('caseId: property の文の空白の違いでは hash が同じ', () => {
  assert.equal(hashOf({ ...CASE, property: { ...PROPERTY, statement: ' 範囲内なら常に受ける ', range: '1〜100\n' } }), hashOf({ ...CASE, property: PROPERTY }))
})

const DIFFERENT = {
  spec_ids: { spec_ids: ['SP-N-1'] },
  condition: { condition: '件数 1' },
  // 空白の数は潰すが、有無は意味の違いとして残す。
  'condition の空白の有無': { condition: '件数0' },
  expect: { expect: '受ける' },
  property: { property: PROPERTY },
}
for (const [name, o] of Object.entries(DIFFERENT)) test(`caseId: ${name}の違いで hash が変わる`, () => assert.notEqual(hashOf({ ...CASE, ...o }), hashOf(CASE)))
test('caseId: property の 4 欄のどれが違っても hash が変わる', () => {
  const all = [PROPERTY, ...Object.entries({ statement: '別', range: '1〜200', runs: 200, seed: '43' }).map(([k, v]) => ({ ...PROPERTY, [k]: v }))].map((property) => hashOf({ ...CASE, property }))
  assert.equal(new Set(all).size, 5, JSON.stringify(all))
})

// ---------------- caseFormProblems ----------------

const RANGE = { type: 'count', min: 1, max: 100, quote: '件数は 1〜100' }
const caseAt = (n, o = {}) => ({ id: `TC-${n}`, spec_ids: ['SP-N-1'], covers: [], condition: `条件 ${n}`, expect: `期待 ${n}`, before: 'fail', property: null, ...o })
const unit = (o = {}) => ({
  id: 'U1', title: 't', responsibility: 'r', tests: ['src/n.test.mjs'], test_uses: [], pins: [], repros: [], covers: ['SP-N-1', 'AC1'], doc: 'd',
  partitions: [
    { name: 'size', spec_id: 'SP-N-1', values: ['0', '1', '100', '101'], range: RANGE },
    { name: 'kind', spec_id: 'SP-N-1', values: ['新規', '更新'], range: null },
  ],
  cases: [caseAt(1, { covers: ['size=0', 'kind=新規'] }), caseAt(2, { covers: ['size=1', 'size=100'], property: PROPERTY })],
  ...o,
})
const withPartition = (o) => unit({ partitions: [{ name: 'size', spec_id: 'SP-N-1', values: ['0', '1'], range: RANGE, ...o }], cases: [caseAt(1)] })
const withCase = (o) => unit({ cases: [caseAt(1, o)] })

const GOOD = {
  '範囲・表・性質を持つ単位': [unit()],
  '網羅の欠けだけがある単位（拒まず test_design の指摘にする）': [withPartition({ values: ['1', '100'] })],
  '範囲が片側だけ': [withPartition({ range: { ...RANGE, max: null } }), ],
  'min と max が同じ': [withPartition({ range: { ...RANGE, min: 1, max: 1 } })],
  '負の端を持つ integer・小数の端を持つ number': [unit({ partitions: [
    { name: 'a', spec_id: 'SP-N-1', values: ['-2', '-1'], range: { ...RANGE, type: 'integer', min: -1, max: 1 } },
    { name: 'b', spec_id: 'SP-N-1', values: ['0', '1'], range: { ...RANGE, type: 'number', min: 0.5, max: 1.5 } },
  ], cases: [caseAt(1)] })],
  '範囲が無ければ 1 と 1.0 は別の値': [withPartition({ values: ['1', '1.0'], range: null })],
  '値が = を含む covers は最初の = で分ける': [unit({ partitions: [{ name: 'q', spec_id: 'SP-N-1', values: ['a=1', 'a=2'], range: null }], cases: [caseAt(1, { covers: ['q=a=1'] })] })],
  'spec_ids が goal の ID': [withCase({ spec_ids: ['AC1'] })],
  '同じ分け方の名前を別の単位が使う': [unit(), unit({ id: 'U2', tests: ['src/m.test.mjs'], cases: [caseAt(3)] })],
}
for (const [name, units] of Object.entries(GOOD)) test(`caseFormProblems: 受ける: ${name}`, () => assert.deepEqual(caseFormProblems(units), []))

// 正しい単位から 1 か所だけ崩し、問題がちょうど 1 つ、崩した所を名指すこと。
const BAD = {
  'ケースの id が番号でない': [withCase({ id: 'TC-0' }), /TC-0/],
  'ケースの id の形が違う': [withCase({ id: 'case1' }), /case1/],
  'hash の付いた ID': [withCase({ id: 'TC-1-9f2c1a' }), /TC-1-9f2c1a.*番号だけを書く。hash は `?design`? が付ける/s],
  '単位の中の番号の重複': [unit({ cases: [caseAt(1), caseAt(1, { condition: '別' })] }), /TC-1/],
  'condition が空': [withCase({ condition: ' ' }), /TC-1.*condition/],
  'expect が空': [withCase({ expect: '' }), /TC-1.*expect/],
  'before が fail・pass 以外': [unit({ cases: [caseAt(1), caseAt(2, { before: 'skip' })] }), /TC-2.*before/],
  'spec_ids が空': [withCase({ spec_ids: [] }), /TC-1.*spec_ids/],
  'spec_ids が単位の covers に無い': [withCase({ spec_ids: ['SP-N-1', 'SP-X-9'] }), /TC-1.*SP-X-9/],
  '分け方の name が空': [withPartition({ name: '' }), /name/],
  '分け方の name の重複': [unit({ partitions: [{ name: 'a', spec_id: 'SP-N-1', values: ['x', 'y'], range: null }, { name: 'a', spec_id: 'SP-N-1', values: ['z', 'w'], range: null }], cases: [caseAt(1)] }), /a/],
  '分け方の name が = を含む': [withPartition({ name: 'a=b' }), /a=b/],
  '分け方の spec_id が単位の covers に無い': [withPartition({ spec_id: 'SP-X-9' }), /size.*SP-X-9/],
  'values が 1 件': [withPartition({ values: ['1'] }), /size.*values/],
  'values に空の値': [withPartition({ values: ['1', ''] }), /size.*values/],
  'values の重複（文字列）': [withPartition({ values: ['新規', '新規'], range: null }), /size.*values/],
  '範囲があれば 1 と 1.0 は重複': [withPartition({ values: ['1', '1.0'] }), /size.*values/],
  'range が object でも null でもない': [withPartition({ range: '1〜100' }), /size.*range/],
  'range の type が閉集合の外': [withPartition({ range: { ...RANGE, type: 'date' } }), /size.*type/],
  'min・max が両方 null': [withPartition({ range: { ...RANGE, min: null, max: null } }), /size.*(min|max)/],
  'min が数値でない': [withPartition({ range: { ...RANGE, min: '1' } }), /size.*min/],
  'min > max': [withPartition({ range: { ...RANGE, min: 101 } }), /size.*min/],
  'integer の端が整数でない': [withPartition({ range: { ...RANGE, type: 'integer', min: 1.5 } }), /size.*整数/],
  'count の端が整数でない': [withPartition({ range: { ...RANGE, max: 99.5 } }), /size.*整数/],
  'count の端が負': [withPartition({ range: { ...RANGE, min: -1 } }), /size/],
  'range の quote が空': [withPartition({ range: { ...RANGE, quote: ' ' } }), /size.*quote/],
  // 照合は行番号の前置きを除いて比べるので、除くと空になる quote はどの出典にも一致してしまう。
  'range の quote が行番号の前置きだけ': [withPartition({ range: { ...RANGE, quote: '12| ' } }), /size.*quote/],
  'covers の分け方が単位に無い': [withCase({ covers: ['none=1'] }), /TC-1.*none=1/],
  'covers の値が分け方に無い': [withCase({ covers: ['size=50'] }), /TC-1.*size=50/],
  'covers の分け方の spec_id がケースの spec_ids に無い': [withCase({ spec_ids: ['AC1'], covers: ['size=0'] }), /TC-1.*SP-N-1/],
  ...Object.fromEntries(['statement', 'range', 'seed'].map((k) => [`property の ${k} が空`, [withCase({ property: { ...PROPERTY, [k]: '' } }), new RegExp(`TC-1.*${k}`)]])),
  ...Object.fromEntries([0, 1.5].map((runs) => [`property の runs が ${runs}`, [withCase({ property: { ...PROPERTY, runs } }), /TC-1.*runs/]])),
}
for (const [name, [u, re]] of Object.entries(BAD)) {
  test(`caseFormProblems: 拒む: ${name}`, () => {
    const p = caseFormProblems([u])
    assert.equal(p.length, 1, JSON.stringify(p))
    assert.match(p[0], re)
  })
}
test('caseFormProblems: 番号の重複は単位をまたいでも拒む', () => {
  const p = caseFormProblems([unit(), unit({ id: 'U2', tests: ['src/m.test.mjs'], cases: [caseAt(2)] })])
  assert.equal(p.length, 1, JSON.stringify(p))
  assert.match(p[0], /TC-2/)
})
test('caseFormProblems: 1 つ目で止まらず、全ての単位の全ての問題を返す', () => {
  const p = caseFormProblems([withCase({ expect: '' }), unit({ id: 'U2', tests: ['src/m.test.mjs'], partitions: [], cases: [caseAt(2, { spec_ids: [] }), caseAt(3, { before: 'x' })] })]).join('\n')
  for (const x of ['TC-1', 'TC-2', 'TC-3']) assert.ok(p.includes(x), `${x}: ${p}`)
})

// ---------------- 手 4 で実現できない組み合わせ（T = tests からどれかの単位の test_uses を除いたもの） ----------------

const [CASE_FILE, PIN, HELP] = ['src/n.test.mjs', 'src/pin.test.mjs', 'src/support.mjs']
const bare = (o) => unit({ partitions: [], ...o })
const helper = (o = {}) => bare({ id: 'U2', tests: [HELP], cases: [], ...o })
const user = (o = {}) => bare({ test_uses: [HELP], cases: [caseAt(1)], ...o })
const fails = caseAt(1)
const passes = caseAt(2, { before: 'pass' })
const T_TABLE = {
  '補助だけの単位は、ケースも分け方も空なら受ける': [[user(), helper()], null],
  '補助だけの単位がケースを持つ': [[user(), helper({ cases: [passes] })], /^U2: .*cases・partitions を持てない/],
  '補助だけの単位が分け方を持つ': [[user(), helper({ partitions: [{ name: 'k', spec_id: 'SP-N-1', values: ['a', 'b'], range: null }] })], /^U2: .*cases・partitions を持てない/],
  '自分の test_uses だけの単位しか無い（全単位の T が空）': [[bare({ tests: [HELP], test_uses: [HELP], cases: [] })], /実装の前に流すテストのファイルが無い/],
  '固定でないファイルは before: fail のケースが 1 つあれば受ける': [[bare({ cases: [fails] })], null],
  '固定でないファイルが 2 つでも、fail のケースは 1 つでよい': [[bare({ tests: [CASE_FILE, 'src/m.test.mjs'], cases: [fails] })], null],
  '固定でないファイルに before: pass のケースだけ': [[bare({ cases: [passes] })], /before: fail のケースが無い/],
  '固定だけの単位は before: pass のケースがあれば受ける': [[bare({ tests: [PIN], pins: [PIN], cases: [passes] })], null],
  '固定だけの単位が before: fail のケースも持つ': [[bare({ tests: [PIN], pins: [PIN], cases: [fails, passes] })], /全て固定（pins）なのに before: fail/],
  '固定と固定でないファイルは、fail と pass が 1 つずつあれば受ける': [[bare({ tests: [CASE_FILE, PIN], pins: [PIN], cases: [fails, passes] })], null],
  '混在で before: pass が無い': [[bare({ tests: [CASE_FILE, PIN], pins: [PIN], cases: [fails] })], /before: pass のケースが無い/],
  '混在で before: fail が無い': [[bare({ tests: [CASE_FILE, PIN], pins: [PIN], cases: [passes] })], /before: fail のケースが無い/],
}
for (const [name, [units, want]] of Object.entries(T_TABLE)) {
  test(`caseFormProblems: T の表: ${name}`, () => {
    const p = caseFormProblems(units)
    if (!want) return assert.deepEqual(p, [])
    assert.equal(p.length, 1, JSON.stringify(p))
    assert.match(p[0], want)
  })
}
test('caseFormProblems: T の表: 流すファイルのある単位の cases が空なら拒む', () => {
  for (const o of [{}, { tests: [PIN], pins: [PIN] }]) {
    const p = caseFormProblems([bare({ cases: [], ...o })])
    assert.equal(p.length, 1, JSON.stringify(p))
    assert.match(p[0], /cases が空/)
  }
})

// ---------------- caseCoverageProblems ----------------

const SPEC_FILE = '/b/spec.md'
const CONTRACT = '/b/state/out/test/design.json'
const LINE = '- SP-N-1 件数は 1〜100 を受ける'
const SPEC_TEXT = `# 仕様\n${LINE}\n全角の空白:　件数　は 1〜100\n`
const specId = (id, quote) => ({ id, path: SPEC_FILE, line: 2, quote })
const GOAL_TEXTS = new Map([['AC1', '件数を受ける'], ['G1', '名前を受ける']])
const coverage = (partitions, { cases = null, specIds = [specId('SP-N-1', LINE)], goalTexts = GOAL_TEXTS } = {}) => caseCoverageProblems([unit({
  covers: ['SP-N-1', 'AC1', 'G1'], partitions,
  // 特記が無ければ、全ての値を 1 つのケースが覆う。
  cases: cases || [caseAt(1, { spec_ids: ['SP-N-1', 'AC1', 'G1'], covers: partitions.flatMap((p) => p.values.map((v) => `${p.name}=${v}`)) })],
})], { specIds, specTexts: new Map([[SPEC_FILE, SPEC_TEXT]]), goalTexts, designPath: CONTRACT })
const size = (type, min, max, values, o = {}) => ({ name: 'size', spec_id: 'SP-N-1', values, range: type && { type, min, max, quote: '件数は 1〜100' }, ...o })
const claimsOf = (ps) => ps.map((p) => p.claim)
const lacking = (...xs) => [`U1 の分け方 size: 範囲から要る値が無い: ${xs.join('、')}`]

const FIVE = ['0', '1', '100', '101', '1.5']
const VALUES = {
  'integer 1〜100 の 5 値': [size('integer', 1, 100, FIVE), []],
  'integer で両端だけ': [size('integer', 1, 100, ['1', '100']), lacking('0', '101', '整数でない値')],
  ...Object.fromEntries(FIVE.map((v) => [`integer の 5 値から ${v} を除く`, [size('integer', 1, 100, FIVE.filter((x) => x !== v)), lacking(v === '1.5' ? '整数でない値' : v)]])),
  '同じ値の別の書き方（1.0・1e2）は同じ値': [size('integer', 1, 100, ['0', '1.0', '1e2', '101', '1.5']), []],
  'count 1〜100': [size('count', 1, 100, ['0', '1', '100', '101']), []],
  'count 0〜10 は -1 と整数でない値を求めない': [size('count', 0, 10, ['0', '10', '11']), []],
  'count の欠け': [size('count', 1, 100, ['1', '100']), lacking('0', '101')],
  'min だけの integer は max の側を求めない': [size('integer', 1, null, ['0', '1', '1.5']), []],
  'max だけの integer は min の側を求めない': [size('integer', null, 100, ['100', '101', '1.5']), []],
  'min だけの number': [size('number', 0, null, ['-0.1', '0']), []],
  'max だけの number': [size('number', null, 1, ['1', '1.1']), []],
  'number 0〜1 で両端だけ': [size('number', 0, 1, ['0', '1']), lacking('0 より小さい値', '1 より大きい値')],
  'number 0〜1 の 4 値': [size('number', 0, 1, ['-0.1', '0', '1', '1.1']), []],
  'range: null で数値が 2 つ': [size(null, 0, 0, ['1', '100']), ['U1 の分け方 size: 数値の分け方に range が無い']],
  'range: null で数値が 1 つ': [size(null, 0, 0, ['1', '未設定']), []],
  'range: null で数値でない番号': [size(null, 0, 0, ['HTTP 200', 'HTTP 404']), []],
}
for (const [name, [p, want]] of Object.entries(VALUES)) {
  test(`caseCoverageProblems: ${name}`, () => {
    const got = coverage([p])
    assert.deepEqual(claimsOf(got), want)
    for (const x of got) assert.deepEqual([x.path, x.quote], [CONTRACT, ''])
  })
}

const NO_QUOTE = (id) => [`U1 の分け方 size: range の quote が ${id} の出典に無い`]
const quoted = (quote, spec_id = 'SP-N-1') => size('count', 1, 100, ['0', '1', '100', '101'], { spec_id, range: { type: 'count', min: 1, max: 100, quote } })
const QUOTES = {
  '仕様に無い': ['件数は 2〜100', NO_QUOTE('SP-N-1')],
  '全角の数字': ['件数は １〜１００', NO_QUOTE('SP-N-1')],
  '空白の有無': ['件数は1〜100', NO_QUOTE('SP-N-1')],
  '空白の全角と半角': ['件数は　1〜100', []],
  '連続する空白': ['件数は  1〜100', []],
}
for (const [name, [quote, want]] of Object.entries(QUOTES)) test(`caseCoverageProblems: range の quote の違い: ${name}`, () => assert.deepEqual(claimsOf(coverage([quoted(quote)])), want))
for (const [name, id] of [['goal の基準', 'AC1'], ['基準も制約も無い goal の項', 'G1']]) {
  test(`caseCoverageProblems: 分け方の spec_id が${name}なら、quote をその文と照らす`, () => {
    const goalTexts = new Map([...GOAL_TEXTS, [id, '名前は 1〜100 文字']])
    assert.deepEqual(claimsOf(coverage([quoted('1〜100 文字', id)], { goalTexts })), [])
    // 仕様のファイルにだけ在る文は出典にならない。
    assert.deepEqual(claimsOf(coverage([quoted('件数は 1〜100', id)], { goalTexts })), NO_QUOTE(id))
  })
}

test('caseCoverageProblems: 覆わない値・ケースの無い仕様の ID・範囲の欠けを 1 度に全て返し、仕様の ID の指摘は仕様の宣言行を指す', () => {
  const line2 = '- SP-N-2 範囲外は終了状態 2'
  const got = coverage([size('count', 1, 100, ['0', '1', '100'])], { cases: [caseAt(1, { covers: ['size=0', 'size=1'] })], specIds: [specId('SP-N-1', LINE), specId('SP-N-2', line2)] })
  const sort = (xs) => [...xs].sort((a, b) => (a.claim < b.claim ? -1 : 1))
  assert.deepEqual(sort(got), sort([
    { claim: '仕様の ID SP-N-2 にケースが無い', path: SPEC_FILE, quote: line2 },
    { claim: lacking('101')[0], path: CONTRACT, quote: '' },
    { claim: 'U1 の分け方の値 size=100 をどのケースも覆わない', path: CONTRACT, quote: '' },
  ]))
})
const UNKNOWN = (id, u = 'U1') => ({ claim: `${u}: covers の ${id} が今の仕様と goal に無い`, path: CONTRACT, quote: '' })
const COVERS = {
  '仕様の ID と goal の基準・項だけ': [[['SP-N-1', 'AC1', 'G1']], {}, []],
  '仕様から消えた ID は、単位と id の組ごとに 1 件': [[['SP-N-1', 'SP-X-9', 'SP-X-9', 'AC9'], ['SP-X-9']], {}, [UNKNOWN('SP-X-9'), UNKNOWN('AC9'), UNKNOWN('SP-X-9', 'U2')]],
  '仕様の ID が 0 件': [[['SP-N-1', 'AC1']], { specIds: [] }, [UNKNOWN('SP-N-1')]],
}
for (const [name, [covers, { specIds = [specId('SP-N-1', LINE)] }, want]] of Object.entries(COVERS)) {
  test(`caseCoverageProblems: 単位の covers を今の仕様と goal に照らす: ${name}`, () => {
    const units = covers.map((xs, i) => unit({ id: `U${i + 1}`, covers: xs, partitions: [], cases: [caseAt(i + 1, { spec_ids: [xs[0]] })] }))
    const byClaim = (xs) => [...xs].sort((a, b) => (a.claim < b.claim ? -1 : 1))
    assert.deepEqual(byClaim(caseCoverageProblems(units, { specIds, specTexts: new Map([[SPEC_FILE, SPEC_TEXT]]), goalTexts: GOAL_TEXTS, designPath: CONTRACT })), byClaim(want))
  })
}
test('caseCoverageProblems: 別の単位の同じ名前の分け方を覆うケースでは、値を覆ったと数えない', () => {
  const p = { name: 'k', spec_id: 'SP-N-1', values: ['a', 'b'], range: null }
  const units = [unit({ partitions: [p], cases: [caseAt(1, { covers: ['k=a'] })] }), unit({ id: 'U2', partitions: [p], cases: [caseAt(2, { covers: ['k=a', 'k=b'] })] })]
  assert.deepEqual(claimsOf(caseCoverageProblems(units, { specIds: [specId('SP-N-1', LINE)], specTexts: new Map(), goalTexts: GOAL_TEXTS, designPath: CONTRACT })), ['U1 の分け方の値 k=b をどのケースも覆わない'])
})
