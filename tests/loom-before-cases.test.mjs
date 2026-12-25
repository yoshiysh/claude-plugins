// 段の before の判定の純関数（#414 の完了の条件 3）: JUnit XML の読み方（junitCases）・ケースの行（caseRows）・判定の表（beforeFindings）。
// 期待値の正本は plugins/loom/skills/verify/references/design.md（state の決め方と判定の表）。
// XML は本物の実行の stdout（tests/fixtures/loom-junit/。node は v26.15.1 の node --test --test-reporter=junit、
// pytest は 8.4.1・Python 3.12.11 の pytest --junitxml=/dev/stdout。作業場所の path と host 名だけを /w・/py・host に置き換えた）。CI に pytest を求めない。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { beforeFindings, beforeSource, caseRows, junitCases, switchedTests } from '../plugins/loom/skills/verify/scripts/verify-core.mjs'

const real = (file) => readFileSync(new URL(`./fixtures/loom-junit/${file}`, import.meta.url), 'utf8')
const states = (xml) => junitCases(xml)?.map((c) => [c.name, c.state]) ?? null

// ---------------- junitCases ----------------

const NODE = {
  pass: [['TC-1-aaaaaa 通る', 'pass']],
  assertion: [['TC-1-aaaaaa 値', 'fail']],
  throws: [['TC-1-aaaaaa 素の例外', 'fail'], ['TC-2-bbbbbb 独自の Error', 'fail']],
  bareimport: [['TC-1-aaaaaa 包まない', 'error']],
  barepkg: [['TC-1-aaaaaa 包まない package', 'error']],
  // assertion で包んだ import の失敗と、文が「Cannot find module」で始まる assertion は、期待した失敗として数えられる。
  wrapped: [['TC-1-aaaaaa 包む', 'fail'], ['TC-2-bbbbbb 文', 'fail']],
  // todo は失敗を同時に出す。
  skip: [['TC-1-aaaaaa skip', 'skip'], ['TC-2-bbbbbb todo', 'skip']],
  empty: [],
  nested: [['TC-1-aaaaaa 子 1', 'pass'], ['TC-2-bbbbbb 孫', 'fail']],
  describe: [['TC-1-aaaaaa 内', 'pass']],
  names: [['TC-1-aaaaaa "引用" <a> & b > c\n改行', 'fail']],
  // 静的 import の失敗はファイルの名前の 1 行だけで、ケースは収集されない。
  staticimport: [['staticimport.test.mjs', 'fail']],
  // node の出力は準備の失敗だと示すが、assertion の失敗と同じ <failure>。機械は fail と読む。
  beforeeach: [['TC-1-aaaaaa 準備', 'fail']],
}
for (const [name, want] of Object.entries(NODE)) test(`junitCases（node の実出力）: ${name}`, () => assert.deepEqual(states(real(`node/${name}.xml`)), want))

test('junitCases（pytest の実出力。前後に pytest 自身の行がある）: 失敗の種類ごとの state', () => {
  assert.deepEqual(states(real('pytest/kinds.txt')), [
    ['test_TC_1_aaaaaa_did_not_raise', 'fail'], ['test_TC_2_bbbbbb_assert', 'fail'], ['test_TC_3_cccccc_plain', 'fail'], ['test_TC_4_dddddd_fail', 'fail'],
    ['test_TC_5_eeeeee_module', 'error'], ['test_TC_6_ffffff_import', 'error'],
    ['test_TC_7_a1a1a1_skip', 'skip'], ['test_TC_8_b2b2b2_xfail', 'skip'],
    ['test_TC_9_c3c3c3_setup', 'error'], ['test_TC_10_d4d4d4_teardown', 'error'],
    ['test_param[TC-11-e5e5e5 a]', 'pass'], ['test_param[TC-11-e5e5e5 b]', 'fail'],
  ])
  assert.deepEqual(states(real('pytest/collection.txt')), [['coll.test_coll', 'error']])
})

test('junitCases: message は failure・error の message 属性を空白を潰して先頭 300 字にし、無ければ空', () => {
  const first = (file, i = 0) => junitCases(real(file))[i].message
  assert.equal(first('node/assertion.xml'), 'Expected values to be strictly equal: 2 !== 3')
  assert.equal(first('node/names.xml'), "Expected values to be strictly equal: 'a > b' !== 'x\"<y>'")
  assert.equal(first('node/pass.xml'), '')
  assert.equal(first('pytest/kinds.txt', 2), 'RuntimeError: 負の数で落ちる')
  assert.equal(first('pytest/kinds.txt', 8), 'failed on setup with "RuntimeError: 準備で落ちる"')
  const long = real('node/assertion.xml').replace('message="Expected', `message="${'あ'.repeat(400)} Expected`)
  assert.equal(junitCases(long)[0].message, 'あ'.repeat(300))
})

const XML = real('node/assertion.xml')
test('junitCases: XML の前後の余計な行（npm test の見出しなど）を許す', () => {
  assert.deepEqual(states(`\n> app@1.0.0 test\n> node --test --test-reporter=junit\n\n${XML}\nnpm notice done\n`), NODE.assertion)
})
test('junitCases: CDATA とコメントの中はタグとして読まない', () => {
  const inner = '<testcase name="TC-9-ffffff 偽"><skipped/></testcase>'
  const one = (body) => `<testsuites><testcase name="TC-1-aaaaaa 本物">${body}</testcase></testsuites>`
  assert.deepEqual(states(one(`<system-out><![CDATA[${inner}</testsuites>]]></system-out>`)), [['TC-1-aaaaaa 本物', 'pass']])
  assert.deepEqual(states(one(`<!-- ${inner} -->`)), [['TC-1-aaaaaa 本物', 'pass']])
})

const UNREADABLE = {
  '空の出力': '',
  'XML でない出力（TAP）': 'TAP version 13\nok 1 - TC-1-aaaaaa 通る\n1..1\n',
  '途中で切れた XML（閉じる直前）': XML.slice(0, XML.indexOf('</testsuites>')),
  '途中で切れた XML（タグの中）': XML.slice(0, XML.indexOf('<failure') + 12),
  '開きと閉じが対応しない': XML.replace('</testcase>', ''),
  'testcase に name が無い': XML.replace(' name="TC-1-aaaaaa 値"', ''),
}
for (const [name, out] of Object.entries(UNREADABLE)) test(`junitCases: 読めない: ${name} は null（0 件と読まない）`, () => assert.equal(junitCases(out), null))

// ---------------- caseRows ----------------

const row = (name, state = 'fail', message = '') => ({ name, state, message })
const idsOf = (name) => caseRows([row(name)], []).map((r) => r.id)
const NAMES = {
  'TC-3-9f2c1a 件数 0': ['TC-3-9f2c1a'],
  'test_TC_3_9f2c1a_accepts': ['TC-3-9f2c1a'],
  'test_param[TC-3-9f2c1a-x]': ['TC-3-9f2c1a'],
  'TC-10-9f2c1a': ['TC-10-9f2c1a'],
  'TC-1-9f2c1a と TC-10-9f2c1a': ['TC-1-9f2c1a', 'TC-10-9f2c1a'],
  'TC-3-9f2c1a（test_TC_3_9f2c1a）': ['TC-3-9f2c1a'],
  'TC-3 件数 0': [],
  'TC-3-9f2c1a0': [],
  'TC-3-9f2c1az': [],
  'TC-3-9F2C1A': [],
  'xTC-3-9f2c1a': [],
  'TC-0-9f2c1a': [],
  'TC-03-9f2c1a': [],
}
for (const [name, want] of Object.entries(NAMES)) test(`caseRows: 名前「${name}」から読む ID は ${want.length ? want.join('・') : '無し'}`, () => assert.deepEqual(idsOf(name), want))

test('caseRows: 名前・state・message を行に保つ', () => {
  assert.deepEqual(caseRows([row('TC-1-aaaaaa a', 'error', 'boom'), row('番号なし')], []), [{ id: 'TC-1-aaaaaa', name: 'TC-1-aaaaaa a', state: 'error', message: 'boom' }])
})
test('caseRows: 比べる元の行を name と state の組で 1 対 1 に差し引く', () => {
  const [a, b] = [row('TC-1-aaaaaa a', 'pass'), row('TC-2-bbbbbb b')]
  const names = (rows) => rows.map((r) => `${r.name}:${r.state}`)
  assert.deepEqual(names(caseRows([a, b], [a])), ['TC-2-bbbbbb b:fail'])
  // 同じ名前の行が元に 1 つ、今に 2 つなら 1 つ残る。
  assert.deepEqual(names(caseRows([a, a], [a])), ['TC-1-aaaaaa a:pass'])
  // state が違えば別の行。message の違いは見ない。
  assert.deepEqual(names(caseRows([row(a.name, 'fail')], [a])), ['TC-1-aaaaaa a:fail'])
  assert.deepEqual(names(caseRows([row(b.name, 'fail', '別の文')], [b])), [])
})

// ---------------- beforeFindings（判定の表） ----------------

const [ID1, ID2] = ['TC-1-aaaaaa', 'TC-2-bbbbbb']
const kase = (id, before = 'fail') => ({ id, spec_ids: ['SP-1'], covers: [], condition: 'c', expect: 'e', before, property: null })
const R = (id, state, name = `${id} 名前`) => ({ id, name, state, message: '' })
// units: { <単位>: { cases, files: { <path>: { code, rows, pin } } } }。流した結果は run-tests の記録と同じ形。
function ledger(units) {
  const ids = Object.keys(units)
  const files = ids.flatMap((u) => Object.entries(units[u].files).map(([path, f]) => ({ unit: u, path, ...f })))
  const L = {
    mode: 'before', reads_test_design: true, test: ['node', '--test', '--test-reporter=junit'], pre_impl: 1, design_version: 'dv1',
    units: ids.map((id) => {
      const own = files.filter((f) => f.unit === id)
      return { id, tests: own.map((f) => f.path), test_uses: units[id].uses || [], pins: own.filter((f) => f.pin).map((f) => f.path), repros: [], partitions: [], cases: units[id].cases }
    }),
    tests_now: { done: true, units: ids.map((id) => ({ id, tests_hash: files.filter((f) => f.unit === id).map((f) => ({ path: f.path, hash: `h:${f.path}` })) })) },
  }
  L.before_run = {
    source: beforeSource(L), tests_hash: L.tests_now.units.flatMap((u) => u.tests_hash).sort((a, b) => (a.path < b.path ? -1 : 1)), pins: files.filter((f) => f.pin).map((f) => f.path).sort(), readable: true, why: null,
    baseline: { code: 0, log: 'base.log' },
    results: files.map((f) => ({
      unit: f.unit, path: f.path, hash: `h:${f.path}`, code: f.code, log: `${f.path}.log`, end: null, rows: f.rows, ok: f.pin ? f.code === 0 : f.code !== 0, ...f.result,
    })).filter((r) => switchedTests(L).some((x) => x.path === r.path)),
  }
  return L
}
const judge = (units) => {
  const r = beforeFindings(ledger(units))
  assert.deepEqual(r.problems, [])
  return r.findings
}
const A = 'src/a.test.mjs'
const B = 'src/b.test.mjs'
const PASSED = (f) => `実装の前に通った: ${f}（変える振る舞いが無くても通るので、その振る舞いを確かめていない）`
const PIN_FAILED = (f) => `固定のテストが今の実装で落ちた: ${f}（ログの path は out/verify/status.json の before）`
const one = (cases, files) => ({ U1: { cases, files } })

const TABLE = {
  '期待どおり: 固定でないファイルのケースが落ちる': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'fail')] } }), []],
  '期待どおり: 固定のファイルのケースが通る': [one([kase(ID1, 'pass')], { [A]: { code: 0, pin: true, rows: [R(ID1, 'pass')] } }), []],
  '期待どおり: 固定でないファイルに before: pass の通るケースも居る': [one([kase(ID1), kase(ID2, 'pass')], { [A]: { code: 1, rows: [R(ID1, 'fail'), R(ID2, 'pass')] } }), []],
  '固定のファイルが落ちた（ファイルとケースの指摘は打ち消さない）': [
    one([kase(ID1, 'pass')], { [A]: { code: 1, pin: true, rows: [R(ID1, 'fail')] } }),
    [[A, PIN_FAILED(A)], [A, `ケース ${ID1} が今の実装で落ちた: ${ID1} 名前`]],
  ],
  '固定でないファイルに before: pass のケースだけがあり 0 で終わる（I1）': [one([kase(ID1, 'pass')], { [A]: { code: 0, rows: [R(ID1, 'pass')] } }), [[A, PASSED(A)]]],
  '空のテスト（ファイルの指摘と未収集の 2 件）': [one([kase(ID1)], { [A]: { code: 0, rows: [] } }), [[A, PASSED(A)], [A, `ケース ${ID1} が実行されていない（未収集）: 単位 U1`]]],
  '2 ファイルの片方にケースの行が無い': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'fail')] }, [B]: { code: 1, rows: [] } }), [[B, `ケースに結び付かないテストのファイル: ${B}`]]],
  '1 単位のケースが 2 ファイルに分かれる': [one([kase(ID1), kase(ID2)], { [A]: { code: 1, rows: [R(ID1, 'fail')] }, [B]: { code: 1, rows: [R(ID2, 'fail')] } }), []],
  '未収集は T の先頭のファイルを指す': [one([kase(ID1), kase(ID2)], { [B]: { code: 1, rows: [R(ID1, 'fail')] }, [A]: { code: 1, rows: [R(ID1, 'fail')] } }), [[A, `ケース ${ID2} が実行されていない（未収集）: 単位 U1`]]],
  '飛ばされた': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'skip')] } }), [[A, `ケース ${ID1} が飛ばされた（skip・todo）: ${ID1} 名前`]]],
  'テスト自体のエラー（before: fail でも期待した失敗に数えない）': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'error')] } }), [[A, `ケース ${ID1} がテスト自体のエラーで落ちた（読み込み・準備・後始末）: ${ID1} 名前`]]],
  '3 行の表のうち 1 行だけ通る': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'fail', `${ID1} 1`), R(ID1, 'pass', `${ID1} 2`), R(ID1, 'fail', `${ID1} 3`)] } }), [[A, `ケース ${ID1} が実装の前に通った: ${ID1} 2`]]],
  '3 行の表のうち 2 行が通る（名前を並べて 1 件）': [one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'pass', `${ID1} 1`), R(ID1, 'fail', `${ID1} 2`), R(ID1, 'pass', `${ID1} 3`)] } }), [[A, `ケース ${ID1} が実装の前に通った: ${ID1} 1、${ID1} 3`]]],
  'before: pass の表の 1 行だけ落ちる': [one([kase(ID1), kase(ID2, 'pass')], { [A]: { code: 1, rows: [R(ID1, 'fail'), R(ID2, 'pass', `${ID2} 1`), R(ID2, 'fail', `${ID2} 2`)] } }), [[A, `ケース ${ID2} が今の実装で落ちた: ${ID2} 2`]]],
  '同じケースが 2 ファイルで通る（ファイルごとに 1 件）': [
    one([kase(ID1), kase(ID2)], { [A]: { code: 1, rows: [R(ID1, 'pass'), R(ID2, 'fail')] }, [B]: { code: 1, rows: [R(ID1, 'pass'), R(ID2, 'fail')] } }),
    [[A, `ケース ${ID1} が実装の前に通った: ${ID1} 名前`], [B, `ケース ${ID1} が実装の前に通った: ${ID1} 名前`]],
  ],
  '別の単位のケースの行は、その単位の行に数えない': [
    { U1: { cases: [kase(ID1)], files: { [A]: { code: 1, rows: [R(ID1, 'fail')] } } }, U2: { cases: [kase(ID2)], files: { [B]: { code: 1, rows: [R(ID1, 'fail')] } } } },
    [[B, `ケースに結び付かないテストのファイル: ${B}`], [B, `ケース ${ID2} が実行されていない（未収集）: 単位 U2`]],
  ],
  '補助だけの単位は流さず、指摘にしない': [
    { U1: { cases: [kase(ID1)], uses: ['src/support.mjs'], files: { [A]: { code: 1, rows: [R(ID1, 'fail')] } } }, U2: { cases: [], files: { 'src/support.mjs': { code: 0, rows: [] } } } },
    [],
  ],
}
for (const [name, [units, want]] of Object.entries(TABLE)) {
  test(`beforeFindings: ${name}`, () => {
    const got = judge(units)
    assert.deepEqual(got.map((f) => [f.path, f.claim]), want)
    for (const f of got) assert.deepEqual([f.layer, f.severity, f.quote], ['test', 'block', ''])
    assert.equal(new Set(got.map((f) => f.id)).size, got.length)
  })
}

test('beforeFindings: 並びはファイル（path の順）、次にケース（単位・ケースの番号の順。TC-10 は TC-2 の後）', () => {
  const ten = 'TC-10-cccccc'
  const got = judge({
    U2: { cases: [kase('TC-3-dddddd')], files: { [A]: { code: 0, rows: [] } } },
    U1: { cases: [kase(ten), kase(ID2)], files: { [B]: { code: 0, rows: [] } } },
  })
  assert.deepEqual(got.map((f) => f.claim), [
    PASSED(A), PASSED(B), `ケース ${ID2} が実行されていない（未収集）: 単位 U1`, `ケース ${ten} が実行されていない（未収集）: 単位 U1`, 'ケース TC-3-dddddd が実行されていない（未収集）: 単位 U2',
  ])
})

test('beforeFindings: 同じ失敗を流し直してログの番号だけが変わっても、同じ指摘を返す', () => {
  const again = (log) => judge(one([kase(ID1, 'pass')], { [A]: { code: 1, pin: true, rows: [R(ID1, 'fail')], result: { log } } }))
  assert.deepEqual(again('before-2/a.log'), again('before-1/a.log'))
})

const STDOUT_RULE = /--test`? は JUnit XML を stdout に出す/
test('beforeFindings: ファイルの XML を読めなければ指摘にせず拒み、終了コードがあるのに「終了コードが無い」と言わない', () => {
  const r = beforeFindings(ledger(one([kase(ID1)], { [A]: { code: 1, rows: null, result: { ok: null, end: 'JUnit XML を読めない' } } })))
  assert.equal(r.findings, undefined)
  const text = r.problems.join('\n')
  assert.ok(text.includes(A) && text.includes('JUnit XML を読めない'), text)
  assert.match(text, STDOUT_RULE)
  assert.ok(!text.includes('終了コードが無い'), text)
})
test('beforeFindings: 比べる元の XML を読めなければ拒む。終了コードの無い結果は今の文で拒む', () => {
  const L = ledger(one([kase(ID1)], { [A]: { code: 1, rows: [R(ID1, 'fail')] } }))
  Object.assign(L.before_run, { readable: false, why: '比べる元の JUnit XML を読めない（ログ: base.log）' })
  const base = beforeFindings(L).problems.join('\n')
  assert.ok(base.includes('比べる元の JUnit XML を読めない'), base)
  assert.match(base, STDOUT_RULE)
  const killed = beforeFindings(ledger(one([kase(ID1)], { [A]: { code: null, rows: null, result: { ok: null, end: 'signal SIGKILL' } } }))).problems.join('\n')
  assert.ok(killed.includes(A) && killed.includes('終了コードが無い: signal SIGKILL'), killed)
})
