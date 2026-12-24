// Issue #414（loom P2b）PR 1: `test` の段の拒む側と誤りの側。
// 拒否のテストは、同じ黒板で正しい呼び出しが受かることも見る（機能が無いことによる拒否と取り違えないため）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import {
  ADD, BODY, CASE, CASE_ID, CRITERIA, HAND, HOLDS, IMPLS, beforeRecordPath, beforeRowsPath, designCli, initDesign, initImplement, inRepo, leaveImplementation, passBefore, passRepro, put, putAudit, readJson, recordBefore, refused, runDesign, runImplement, runVerify, seeded, showSymptom,
  stageBefore, submitTestDesign, testBody, testCli, testDesignPath, testStatus, testUnit, testsReady, toolRuns, verifyCli,
} from './helpers/loom-test-stage.mjs'
import { toolText } from '../plugins/loom/skills/verify/scripts/test-harness.mjs'
import { caseOf, contractCaseId } from './helpers/test-design.mjs'

const TEST_FILE = 'src/app.test.mjs'
const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r }
const ready = (s, body = BODY.add, units = [testUnit()]) => testsReady(s, units, { [TEST_FILE]: body })
// 固定のファイルが確かめる、今も成り立つ振る舞いのケース（AC2）と、その本文。
const PIN_CASE = caseOf(2, { spec_ids: ['AC2'], condition: '丸め', expect: '今と同じ', before: 'pass' })
const pinBody = (c = PIN_CASE) => testBody([`${contractCaseId(c)} 丸め`, HOLDS])
const claimsOf = (r) => r.findings.map((f) => f.claim)
const PASSED = (f) => `実装の前に通った: ${f}（変える振る舞いが無くても通るので、その振る舞いを確かめていない）`
const UNBOUND = (f) => `ケースに結び付かないテストのファイル: ${f}`
const UNCOLLECTED = (id) => `ケース ${id} が実行されていない（未収集）: 単位 U9`
// 同じ設計のまま、テストの本文だけを書き直す。
async function rewrite(s, body, units) {
  ok(testCli('rework', '--state', s.state, '--unit', 'U9', '--cause', '書き直す'))
  await ready(s, body, units)
}

// ---------------- before の記録の条件 ----------------

const KEEP = {
  '結果が揃う前（next が complete でない）': { run: false, repair: (s) => runVerify(s) },
  '別の周': { hand: { ...HAND, round: 2 }, repair: () => {} },
  '別の入り（並べ直しの後）': { hand: { ...HAND, entry: 2 }, repair: () => {} },
  '別の run': { hand: { ...HAND, run: 2 }, repair: () => {} },
  '流した後にテストの指紋が変わった': { after: (s) => put(inRepo(s, TEST_FILE), BODY.addAgain), repair: (s) => put(inRepo(s, TEST_FILE), BODY.add) },
  '終了コードの無い結果（ok: null）': { body: BODY.killed },
  '比べる元が落ちて写しを読めない': { repoFiles: { 'src/old.test.mjs': "throw new Error('前から落ちる')\n" } },
  'テストの argv が無い': { argv: null },
}
for (const [name, c] of Object.entries(KEEP)) {
  test(`before の記録: ${name}なら書かない`, async (t) => {
    const s = seeded(t, { repoFiles: c.repoFiles })
    await ready(s, c.body)
    const b = stageBefore(s, HAND, c.argv === null ? null : undefined)
    // argv の無い依頼は、入口で拒んでも記録で拒んでもよい。
    if (c.argv !== null) ok(b)
    if (c.run !== false && b.code === 0) await runVerify(s)
    if (c.after) c.after(s)
    refused(recordBefore(s, c.hand))
    assert.equal(existsSync(beforeRecordPath(s, c.hand)), false)
    if (!c.repair) return
    await c.repair(s)
    ok(recordBefore(s))
    assert.deepEqual(readJson(beforeRecordPath(s)).findings, [])
  })
}

test('write-findings は 2 つ目の --check を拒み、記録を書かない', async (t) => {
  const s = seeded(t)
  await ready(s)
  ok(stageBefore(s))
  await runVerify(s)
  refused(verifyCli('write-findings', '--check', 'before', '--check', 'repro', '--state', s.state, '--stage', 'test', '--run', '1', '--entry', '1', '--round', '1'), /--check が 2 つある/)
  assert.equal(existsSync(beforeRecordPath(s)), false)
  ok(recordBefore(s))
})

// ---------------- 実装前の写し ----------------

test('補助（test_uses）は写しに重ねる: 後の版で足した補助だけに頼る空のテストを、補助の欠けで落ちたと読まず「実装の前に通った」指摘にする', async (t) => {
  const s = seeded(t)
  await ready(s)
  assert.deepEqual((await passBefore(s)).findings, [])
  const withHelper = testUnit({ tests: [TEST_FILE, 'src/support.mjs'], test_uses: ['src/support.mjs'] })
  await testsReady(s, [withHelper], { [TEST_FILE]: "import './support.mjs'\n", 'src/support.mjs': 'export const one = 1\n' })
  const r = await passBefore(s, { ...HAND, round: 2 })
  // 補助を切り替える集合に入れる誤りは、補助の側の指摘 1 件になるので、どのファイルの指摘かまで見る。
  assert.deepEqual(r.findings.map((f) => [f.layer, f.severity, f.path]), [['test', 'block', TEST_FILE], ['test', 'block', TEST_FILE]])
  assert.deepEqual(claimsOf(r), [PASSED(TEST_FILE), UNCOLLECTED(CASE_ID)])
})

test('固定のテスト（pins）は test の設計から読み、実装の前に通っても指摘にしない', async (t) => {
  const s = seeded(t, { criteria: [CRITERIA.none, CRITERIA.invariant] })
  const pin = 'src/pin.test.mjs'
  await testsReady(s, [testUnit({ tests: [TEST_FILE, pin], pins: [pin], covers: ['AC1', 'AC2'], cases: [CASE, PIN_CASE] })], { [TEST_FILE]: BODY.add, [pin]: pinBody() })
  assert.deepEqual((await passBefore(s)).findings, [])
})

test('前の版だけに在ったテストのファイルは写しから除く', async (t) => {
  const s = seeded(t)
  await testsReady(s, [testUnit({ tests: ['src/old.test.mjs'] })], { 'src/old.test.mjs': BODY.add })
  await passBefore(s)
  await ready(s)
  const from = toolRuns(s).length
  assert.deepEqual((await passBefore(s, { ...HAND, round: 2 })).findings, [])
  assert.deepEqual(toolRuns(s).slice(from).map((r) => r.files), [[], [TEST_FILE]])
})

for (const [name, hand] of [['並べ直しで test に入り直した', { run: 1, entry: 2, round: 1 }], ['同じ黒板の続きの run の', { run: 2, entry: 1, round: 1 }]]) {
  test(`${name} before は、repo に残る実装でなく実装前の写しで流す`, async (t) => {
    const s = seeded(t)
    await ready(s)
    await passBefore(s)
    leaveImplementation(s)
    await rewrite(s, BODY.addAgain)
    const from = toolRuns(s).length
    assert.deepEqual((await passBefore(s, hand)).findings, [])
    // 前の結果の使い回しでなく、書き直したテストを流している。
    assert.deepEqual(toolRuns(s).slice(from).map((r) => r.files), [[], [TEST_FILE]])
  })
}

test('どの単位も持たない test_uses は、実装が直した repo の版でなく実装前の写しの版で流す', async (t) => {
  const app = 'src/app.mjs'
  const s = seeded(t, { repoFiles: { [app]: 'export const add = () => 0\n' } })
  const units = [testUnit({ test_uses: [app] })]
  await ready(s, BODY.add, units)
  assert.deepEqual((await passBefore(s)).findings, [])
  leaveImplementation(s)
  await rewrite(s, BODY.addAgain, units)
  assert.deepEqual((await passBefore(s, { ...HAND, entry: 2 })).findings, [])
})

test('確かめられなかった before の後でも、実装が始まっていれば写しを取り直さず、実装前の写しのまま流し直す', async (t) => {
  const s = seeded(t)
  await ready(s)
  await passBefore(s)
  leaveImplementation(s)
  await rewrite(s, BODY.killed)
  const again = { ...HAND, entry: 2 }
  ok(stageBefore(s, again))
  await runVerify(s)
  refused(recordBefore(s, again))
  await rewrite(s, BODY.addAgain)
  assert.deepEqual((await passBefore(s, again)).findings, [])
})

test('実装前の写しに無い test_uses は、補助の欠けで落ちたテストを期待した失敗に数えず、記録を書かない', async (t) => {
  const s = seeded(t)
  await ready(s)
  await passBefore(s)
  leaveImplementation(s)
  await ready(s, BODY.addAgain, [testUnit({ test_uses: ['src/app.mjs'] })])
  const again = { ...HAND, entry: 2 }
  ok(stageBefore(s, again))
  await runVerify(s)
  refused(recordBefore(s, again))
  assert.equal(existsSync(beforeRecordPath(s, again)), false)
})

test('写しの有無は入りの番号で決めない: before を流していない test の入りが 2 でも、実装が始まっていなければ止まらない', async (t) => {
  const s = seeded(t)
  await ready(s)
  assert.deepEqual((await passBefore(s, { run: 1, entry: 2, round: 1 })).findings, [])
})

test('写しが無く implement の status が在れば blocked で、テストを流さず記録を書かない', async (t) => {
  const s = seeded(t)
  await ready(s)
  leaveImplementation(s)
  ok(stageBefore(s))
  await runVerify(s)
  assert.equal(verifyCli('status', '--state', s.state).stopped?.stop, 'blocked')
  assert.equal(toolRuns(s).length, 0)
  refused(recordBefore(s))
  assert.equal(existsSync(beforeRecordPath(s)), false)
})

test('完成の印の無い（作りかけの）写しは使わず作り直す', async (t) => {
  const s = seeded(t)
  await ready(s)
  ok(stageBefore(s))
  // 使えば実装入りの写しでテストが通り、指摘になる。
  for (const [rel, text] of Object.entries({ ...IMPLS, 'tool.mjs': readFileSync(inRepo(s, 'tool.mjs'), 'utf8') })) put(path.join(s.state, 'verify/pre-impl', rel), text)
  const r = await runVerify(s)
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  ok(recordBefore(s))
  assert.deepEqual(readJson(beforeRecordPath(s)).findings, [])
})

test('写しを取り直したら、テストが同じでも前の写しの結果を使い回さず流し直す', async (t) => {
  const s = seeded(t)
  await ready(s)
  await passBefore(s)
  const first = toolRuns(s).length
  // 写しが同じ間は使い回す（流し直しが写しの取り直しによることを見る）。
  await passBefore(s, { ...HAND, round: 2 })
  assert.equal(toolRuns(s).length, first)
  rmSync(path.join(s.state, 'verify/pre-impl'), { recursive: true })
  assert.deepEqual((await passBefore(s, { ...HAND, round: 3 })).findings, [])
  assert.deepEqual(toolRuns(s).slice(first).map((r) => r.files), [[], [TEST_FILE]])
})

test('比べる元が落ちて記録できなかった before は、repo を直して stage-before からやり直せば記録できる', async (t) => {
  const old = 'src/old.test.mjs'
  const s = seeded(t, { repoFiles: { [old]: "throw new Error('前から落ちる')\n" } })
  await ready(s)
  ok(stageBefore(s))
  await runVerify(s)
  refused(recordBefore(s))
  put(inRepo(s, old), BODY.vacuous)
  assert.deepEqual((await passBefore(s)).findings, [])
})

// ---------------- ケースと実行の突き合わせ（#414 の完了の条件 3。本物の node --test の JUnit XML） ----------------

const rowsOf = (s, h) => readJson(beforeRowsPath(s, h)).rows
const failing = ['ID の無いテスト', "  assert.fail('落ちる')"]
const [NAME, IMPORT_NAME] = [`${CASE_ID} add`, `${CASE_ID} 包まない import`]
const SHAPES = {
  '期待どおり落ちる': [BODY.add, [], [[NAME, 'fail', 'add が無い']]],
  '名前に ID が無い（未収集）': [testBody(failing), [UNBOUND(TEST_FILE), UNCOLLECTED(CASE_ID)], []],
  skip: [testBody([NAME, ADD(1, 2, 3), { skip: '後で' }], failing), [`ケース ${CASE_ID} が飛ばされた（skip・todo）: ${NAME}`], []],
  '落ちる todo': [testBody([NAME, ADD(1, 2, 3), { todo: true }], failing), [`ケース ${CASE_ID} が飛ばされた（skip・todo）: ${NAME}`], []],
  '静的 import の失敗（ケースが収集されない）': [`import { add } from './app.mjs'\n${testBody([NAME, '  assert.equal(add(1, 2), 3)'])}`, [UNBOUND(TEST_FILE), UNCOLLECTED(CASE_ID)], []],
  'ケースの中の包まない import の失敗': [
    testBody([IMPORT_NAME, "  const m = await import('./app.mjs')\n  assert.equal(m.add(1, 2), 3)"]),
    [`ケース ${CASE_ID} がテスト自体のエラーで落ちた（読み込み・準備・後始末）: ${IMPORT_NAME}`], [[IMPORT_NAME, 'error', 'Cannot find module ']],
  ],
  // 機械は準備の失敗と意図した失敗を分けない。行を test-oracle の観点へ渡す。
  'beforeEach の失敗（fail と数え、行を残す）': [`${testBody([NAME, HOLDS])}import { beforeEach } from 'node:test'\nbeforeEach(() => { throw new Error('準備で落ちる') })\n`, [], [[NAME, 'fail', 'beforeEach']]],
  '表の 3 行のうち 1 行だけ通る': [
    testBody(...[3, 4].map((n) => [`${CASE_ID} ${n}`, ADD(1, n - 1, n)]), [`${CASE_ID} 5`, HOLDS]),
    [`ケース ${CASE_ID} が実装の前に通った: ${CASE_ID} 5`], [[`${CASE_ID} 3`, 'fail', 'add が無い'], [`${CASE_ID} 4`, 'fail', 'add が無い']],
  ],
}
for (const [name, [body, claims, rows]] of Object.entries(SHAPES)) {
  test(`before のケース: ${name}`, async (t) => {
    const s = seeded(t)
    await ready(s, body)
    const r = await passBefore(s)
    assert.deepEqual(claimsOf(r), claims)
    assert.ok(r.findings.every((f) => f.layer === 'test' && f.severity === 'block' && f.path === TEST_FILE && f.quote === ''), JSON.stringify(r.findings))
    const got = rowsOf(s)
    assert.deepEqual(got.map((x) => [x.unit, x.id, x.path, x.name, x.state]), rows.map(([n, state]) => ['U9', CASE_ID, TEST_FILE, n, state]))
    rows.forEach(([, , part], i) => assert.ok(got[i].message.includes(part), JSON.stringify(got[i])))
  })
}

// 今の実装が例外を投げる不具合の再現テスト。
const THROWS = "export const add = (a, b) => { if (a < 0) throw new Error('負の数で落ちる'); return a + b }\n"
for (const [name, call] of [['素の例外のまま', '  assert.equal(m.add(-1, 2), 1)'], ['doesNotThrow で包む', '  assert.doesNotThrow(() => m.add(-1, 2))']]) {
  test(`before のケース: 今の実装が投げる例外で落ちる再現テストは、${name}でも期待した失敗と数え、落ちた行と message を VERIFY_BEFORE に載せる`, async (t) => {
    const s = seeded(t, { repoFiles: { 'src/app.mjs': THROWS } })
    await ready(s, testBody([NAME, `  const m = await import('./app.mjs')\n${call}`]))
    assert.deepEqual((await passBefore(s)).findings, [])
    const doc = readJson(beforeRowsPath(s))
    assert.deepEqual({ ...doc, rows: doc.rows.length }, { schema: 1, ...HAND, rows: 1 })
    assert.deepEqual([doc.rows[0].name, doc.rows[0].state, doc.rows[0].message.includes('負の数で落ちる')], [NAME, 'fail', true])
  })
}

test('before のケース: JUnit XML を出さない argv では、--test の出し方を言って記録を拒み、どのファイルも書かない', async (t) => {
  // 今のファイル単位の判定なら通る道具（全てを import し、1 つでも投げれば 1）。
  const s = seeded(t)
  put(inRepo(s, 'plain.mjs'), toolText(s.runsFile))
  await ready(s, "throw new Error('落ちる')\n")
  ok(stageBefore(s, HAND, ['node', 'plain.mjs']))
  await runVerify(s)
  const r = recordBefore(s)
  refused(r, /JUnit XML を stdout に出す/)
  assert.doesNotMatch(String(r.error), /終了コードが無い/)
  for (const f of [beforeRecordPath(s), beforeRowsPath(s)]) assert.equal(existsSync(f), false, f)
})

test('before のケース: 比べる元の JUnit XML は読めても、T のファイルの XML が途中で切れていれば記録を拒み、どのファイルも書かない', async (t) => {
  const s = seeded(t)
  put(inRepo(s, 'cut.mjs'), `import { existsSync } from 'node:fs'
if (existsSync('${TEST_FILE}')) { process.stdout.write('<testsuites><testcase name="${NAME}">'); process.exit(1) }
process.stdout.write('<testsuites></testsuites>')
`)
  await ready(s)
  ok(stageBefore(s, HAND, ['node', 'cut.mjs']))
  await runVerify(s)
  const r = recordBefore(s)
  refused(r, /JUnit XML を stdout に出す/)
  assert.ok(r.error.includes(TEST_FILE), r.error)
  for (const f of [beforeRecordPath(s), beforeRowsPath(s)]) assert.equal(existsSync(f), false, f)
})

test('before のケース: NODE_TEST_CONTEXT を持つ env の下でも、入れ子の node --test がケースを収集する', async (t) => {
  const prev = process.env.NODE_TEST_CONTEXT
  t.after(() => { if (prev === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = prev })
  process.env.NODE_TEST_CONTEXT = 'child-v8'
  const s = seeded(t)
  await ready(s)
  assert.deepEqual((await passBefore(s)).findings, [])
  assert.deepEqual(rowsOf(s).map((x) => x.id), [CASE_ID])
})

// ---------------- 残ったテストと取り違えない ----------------

const ROUND2 = { ...HAND, round: 2 }
// 同じ番号で期待だけが違うケース。
const OLD = { ...CASE, expect: '4 を返す' }
const OLD_ID = contractCaseId(OLD)

test('before のケース: T のファイルに同じ番号で別の hash のテストが残っていても、今のケースを書き忘れれば未収集、書けば指摘 0 件', async (t) => {
  assert.notEqual(OLD_ID, CASE_ID)
  const s = seeded(t)
  const left = [`${OLD_ID} 前のケース`, HOLDS]
  await ready(s, testBody(left))
  assert.deepEqual(claimsOf(await passBefore(s)), [PASSED(TEST_FILE), UNCOLLECTED(CASE_ID)])
  await rewrite(s, testBody(left, [NAME, ADD(1, 2, 3)]))
  assert.deepEqual((await passBefore(s, ROUND2)).findings, [])
  assert.deepEqual(rowsOf(s, ROUND2).map((x) => x.name), [NAME])
})

test('before のケース: 同じ番号で expect を変えた周 2 に周 1 のテストだけが残ると、未収集になる', async (t) => {
  const s = seeded(t)
  await ready(s)
  assert.deepEqual((await passBefore(s)).findings, [])
  const changed = { ...CASE, expect: '3 を返し、引数を変えない' }
  await ready(s, BODY.add, [testUnit({ cases: [changed] })])
  assert.deepEqual(claimsOf(await passBefore(s, ROUND2)), [UNBOUND(TEST_FILE), UNCOLLECTED(contractCaseId(changed))])
})

test('before のケース: 中身が同じケースのテストは、T のファイルに残れば今のケースの行として数え、T の外にだけあれば未収集になる', async (t) => {
  const inside = seeded(t, { repoFiles: { [TEST_FILE]: BODY.add } })
  // 担当がファイルを変えずに残した。
  await ready(inside)
  assert.deepEqual((await passBefore(inside)).findings, [])
  const outside = seeded(t, { repoFiles: { 'src/other.test.mjs': testBody([NAME, HOLDS]) } })
  await ready(outside, testBody(failing))
  assert.deepEqual(claimsOf(await passBefore(outside)), [UNBOUND(TEST_FILE), UNCOLLECTED(CASE_ID)])
})

const PIN_FILE = 'src/pin.test.mjs'
const PIN_CHANGED = { ...PIN_CASE, expect: '今の丸め方と同じ' }
const PIN_ROUND2 = {
  '名前の ID だけを付け替える': [pinBody(PIN_CHANGED), []],
  '前のテストを残して今のケースのテストを足す': [testBody([`${contractCaseId(PIN_CASE)} 丸め`, HOLDS], [`${contractCaseId(PIN_CHANGED)} 丸め`, HOLDS]), []],
  'どちらもしない': [pinBody(), [UNBOUND(PIN_FILE), UNCOLLECTED(contractCaseId(PIN_CHANGED))]],
}
for (const [name, [body, claims]] of Object.entries(PIN_ROUND2)) {
  test(`before のケース: 固定のファイルのケースの expect を変えた周 2 に、${name}と${claims.length ? '未収集になる' : '指摘 0 件'}`, async (t) => {
    const s = seeded(t, { criteria: [CRITERIA.none, CRITERIA.invariant] })
    const unit = (pinCase) => testUnit({ tests: [TEST_FILE, PIN_FILE], pins: [PIN_FILE], covers: ['AC1', 'AC2'], cases: [CASE, pinCase] })
    await testsReady(s, [unit(PIN_CASE)], { [TEST_FILE]: BODY.add, [PIN_FILE]: pinBody() })
    assert.deepEqual((await passBefore(s)).findings, [])
    await testsReady(s, [unit(PIN_CHANGED)], { [TEST_FILE]: BODY.add, [PIN_FILE]: body })
    assert.deepEqual(claimsOf(await passBefore(s, ROUND2)), claims)
  })
}

test('before のケース: ケースの before だけを変えて design を流し直すと、テストの本文が同じでも前の結果を使い回さない', async (t) => {
  const s = seeded(t)
  const second = caseOf(2, { condition: '1 + 1' })
  const id = contractCaseId(second)
  const body = testBody([NAME, ADD(1, 2, 3)], [`${id} 和`, HOLDS])
  await ready(s, body, [testUnit({ cases: [CASE, second] })])
  assert.deepEqual(claimsOf(await passBefore(s)), [`ケース ${id} が実装の前に通った: ${id} 和`])
  const from = toolRuns(s).length
  await ready(s, body, [testUnit({ cases: [CASE, { ...second, before: 'pass' }] })])
  assert.deepEqual((await passBefore(s, ROUND2)).findings, [])
  assert.deepEqual(toolRuns(s).slice(from).map((r) => r.files), [[], [TEST_FILE]])
})

test('手 1 を通った設計は手引きどおりに書けば手 4 を通る: 固定・再現・普通のファイルと、補助だけの単位を 1 つの設計に持つ', async (t) => {
  const s = seeded(t, { criteria: [CRITERIA.none, CRITERIA.invariant, CRITERIA.repro] })
  await showSymptom(s)
  const [neg, sup] = ['src/neg.test.mjs', 'src/support.mjs']
  const negCase = caseOf(3, { spec_ids: ['AC3'], condition: 'add(-1, 2)', expect: '1 を返す' })
  const units = [
    testUnit({ tests: [TEST_FILE, PIN_FILE, neg], pins: [PIN_FILE], repros: [neg], test_uses: [sup], covers: ['AC1', 'AC2', 'AC3'], cases: [CASE, PIN_CASE, negCase] }),
    testUnit({ id: 'U8', tests: [sup], covers: ['AC1'], cases: [], doc: '# U8\n\n補助\n' }),
  ]
  await testsReady(s, units, {
    [TEST_FILE]: `import { one } from './support.mjs'\n${testBody([NAME, ADD('one', 2, 3)])}`,
    [PIN_FILE]: pinBody(), [neg]: testBody([`${contractCaseId(negCase)} 負の数`, ADD(-1, 2, 1)]), [sup]: 'export const one = 1\n',
  })
  assert.deepEqual((await passBefore(s)).findings, [])
  assert.deepEqual(rowsOf(s).map((x) => [x.unit, x.id, x.path, x.state]), [['U9', CASE_ID, TEST_FILE, 'fail'], ['U9', contractCaseId(negCase), neg, 'fail']])
})

// ---------------- stage-before の台帳 ----------------

test('stage-before は、先に再現が作った台帳（fix の analyze）でも argv を固定して before を流せる', async (t) => {
  const s = seeded(t)
  putAudit(s, 'analyze', HAND, ['負の数を足すと落ちる'])
  await passRepro(s, 'analyze', HAND, 'analyze-key')
  await ready(s)
  assert.deepEqual((await passBefore(s)).findings, [])
})

test('stage-before は、テストの設計が test の契約より新しい間は拒み、test を回し直せば受ける', async (t) => {
  const s = seeded(t)
  await ready(s)
  const units = [testUnit({ doc: '# U9\n\nケース 1: add(2, 2) は 4 を返す\n' })]
  ok(submitTestDesign(s, units))
  refused(stageBefore(s), /テストの設計が test の契約より新しい/)
  await ready(s, BODY.addAgain, units)
  ok(stageBefore(s))
})

test('stage-before は固定済みの argv と同じ argv を受け、別の argv を拒む', async (t) => {
  const s = seeded(t)
  await ready(s)
  ok(stageBefore(s))
  refused(stageBefore(s, HAND, ['node', 'other.mjs']))
  assert.deepEqual((await passBefore(s)).findings, [])
})

for (const [name, argv] of [['台帳を before の後に full にする', ['full']], ['full で init する', ['init', '--mode', 'full']], ['素の before を流す', ['before']], ['before で init する', ['init', '--mode', 'before']]]) {
  test(`テストの設計から始めた黒板では、${name}のを理由を付けて拒む`, async (t) => {
    const s = seeded(t)
    await ready(s)
    const existing = argv[0] !== 'init'
    if (existing) await passBefore(s)
    refused(verifyCli(...argv, '--state', s.state, ...(existing ? [] : ['--repo', s.repo])), /テストの設計/)
    const st = verifyCli('status', '--state', s.state)
    if (existing) assert.equal(st.mode, 'before')
    else assert.notEqual(st.code, 0, '台帳を作っていない')
  })
}

// ---------------- test-cli の --design-from ----------------

const OWN_TESTS = { U2: { tests: ['src/label.test.mjs'] } }
test('--design-from の既定は design で、テストの設計だけが在っても自動で切り替えない', (t) => {
  const s = seeded(t)
  ok(submitTestDesign(s, [testUnit()]))
  refused(testCli('init', '--state', s.state, '--repo', s.repo))
  ok(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test'))
})

test('--design-from test は、実装の設計だけが在っても自動で切り替えない', async (t) => {
  const s = seeded(t)
  initDesign(s)
  assert.equal((await runDesign(s, [OWN_TESTS])).stop.stop, 'complete')
  refused(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test'))
  ok(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'design'))
})

test('台帳に固定した出どころは、実装の設計が後から現れても変わらない', async (t) => {
  const s = seeded(t)
  await ready(s)
  initDesign(s)
  assert.equal((await runDesign(s, [{}])).stop.stop, 'complete')
  assert.equal(testCli('next', '--state', s.state).stop, 'complete')
  assert.deepEqual(testStatus(s).units.map((u) => u.id), ['U9'])
  assert.equal(testStatus(s).design_from, 'test')
})

// ---------------- test-cli design の検査 ----------------

const FULL = { criteria: [CRITERIA.none, CRITERIA.invariant, CRITERIA.repro] }
const PIN = 'src/pin.test.mjs'
const NEG = 'src/neg.test.mjs'
const NEG_CASE = caseOf(3, { spec_ids: ['AC3'], condition: 'add(-1, 2)', expect: '1 を返す' })
const fullUnit = (o = {}) => testUnit({ tests: [TEST_FILE, PIN, NEG], pins: [PIN], repros: [NEG], covers: ['AC1', 'AC2', 'AC3'], cases: [CASE, PIN_CASE, NEG_CASE], ...o })
const secondUnit = (o = {}) => testUnit({ id: 'U8', cases: [caseOf(8)], ...o })
const BAD_DESIGNS = {
  'tests が配列でない': [[fullUnit({ tests: TEST_FILE })], /tests/],
  '絶対 path のテスト': [[fullUnit({ tests: ['/tmp/x.test.mjs', PIN, NEG] })], /\/tmp\/x\.test\.mjs/],
  'repo の外へ出る path': [[fullUnit({ tests: ['../x.test.mjs', PIN, NEG] })], /\.\.\/x\.test\.mjs/],
  'goal に無い基準の covers': [[fullUnit({ covers: ['AC1', 'AC2', 'AC3', 'AC9'] })], /AC9/],
  'tests に無い pins': [[fullUnit({ pins: [PIN, 'src/x.test.mjs'] })], /src\/x\.test\.mjs/],
  'tests に無い repros': [[fullUnit({ repros: [NEG, 'src/x.test.mjs'] })], /src\/x\.test\.mjs/],
  'どの単位の tests にも無い test_uses': [[fullUnit({ test_uses: ['src/x.mjs'] })], /src\/x\.mjs/],
  '既にあるディレクトリを tests に持つ': [[fullUnit({ tests: ['lib', PIN, NEG] })], /ディレクトリ.*lib/],
  'tests の path が別の path の祖先になる': [[fullUnit(), secondUnit({ tests: [`${TEST_FILE}/x.test.mjs`] })], /祖先/],
  '振る舞い不変の基準に pins が無い': [[fullUnit({ pins: [] })], /AC2/],
  '再現の基準に repros が無い': [[fullUnit({ repros: [] })], /AC3/],
  '絶対 path の test_uses': [[fullUnit({ test_uses: ['/tmp/x.mjs'] })], /相対 path でない: \/tmp\/x\.mjs/],
  '2 つの単位が同じファイルを持つ': [[fullUnit(), secondUnit()], /src\/app\.test\.mjs/],
}
for (const [name, [units, pattern]] of Object.entries(BAD_DESIGNS)) {
  test(`test-cli design は${name}設計を拒み、契約を書かない`, async (t) => {
    const s = seeded(t, { ...FULL, repoFiles: { 'lib/a.mjs': '' } })
    await showSymptom(s)
    refused(submitTestDesign(s, units), pattern)
    assert.equal(existsSync(testDesignPath(s)), false)
    ok(submitTestDesign(s, [fullUnit()]))
  })
}

test('test-cli design を流し直すと新しい版になり、変えた単位の design_hash だけが変わる', (t) => {
  const s = seeded(t)
  const other = secondUnit({ tests: ['src/label.test.mjs'], doc: '# U8\n\nケース 1: label は app\n' })
  const submit = (doc) => { ok(submitTestDesign(s, [testUnit({ doc }), other])); return readJson(testDesignPath(s)) }
  const a = submit('# U9\n\nケース 1: add(1, 2) は 3 を返す\n')
  const b = submit('# U9\n\nケース 1: add(2, 2) は 4 を返す\n')
  const hash = (d, id) => d.units.find((u) => u.id === id).design_hash
  assert.notEqual(a.version, b.version)
  assert.notEqual(hash(a, 'U9'), hash(b, 'U9'))
  assert.equal(hash(a, 'U8'), hash(b, 'U8'))
})

// ---------------- impl への接続 ----------------

test('テストの設計が無い黒板では、tests が空の code の単位を今までどおり拒む', async (t) => {
  const s = seeded(t)
  initDesign(s)
  const d = await runDesign(s, [{}, { U2: { tests: ['src/label.test.mjs'] } }])
  assert.equal(d.submits[0].ok, false, JSON.stringify(d.submits[0]))
  assert.ok(d.submits[0].problems.some((p) => p.includes('U2')), JSON.stringify(d.submits[0].problems))
  assert.equal(d.submits[1].ok, true, JSON.stringify(d.submits[1]))
  assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
})

const FOUR = [1, 2, 3, 4].map((n) => `src/t${n}.test.mjs`)
test('テストの設計が無い黒板では、4 件のテストを持つ code の単位を今までどおり拒む', async (t) => {
  const s = seeded(t)
  initDesign(s)
  const d = await runDesign(s, [{ U1: { tests: FOUR }, U2: { tests: ['src/label.test.mjs'] } }, OWN_TESTS])
  assert.equal(d.submits[0].ok, false, JSON.stringify(d.submits[0]))
  assert.ok(d.submits[0].problems.some((p) => p.startsWith('U1:')), JSON.stringify(d.submits[0].problems))
  assert.equal(d.submits[1].ok, true, JSON.stringify(d.submits[1]))
})

test('テストの設計が在れば、契約の 4 件のテストを 1 つの code の単位が持てる', async (t) => {
  const s = seeded(t)
  await testsReady(s, [testUnit({ tests: FOUR })], Object.fromEntries(FOUR.map((f) => [f, BODY.add])))
  initDesign(s)
  const d = await runDesign(s, [{ U1: { tests: FOUR } }])
  assert.equal(d.submits[0].ok, true, JSON.stringify(d.submits[0]))
  assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
})

// 実装の設計が割り当てるテストの契約: 固定 2・再現 2・補助 1・ケース 1。
const [P1, P2, N1, N2, SUP] = ['src/p1.test.mjs', 'src/p2.test.mjs', 'src/n1.test.mjs', 'src/n2.test.mjs', 'src/support.mjs']
const U1 = { tests: [TEST_FILE, P1, P2], pins: [P1, P2], covers: ['AC1', 'AC2'] }
const U2 = { tests: [N1, N2, SUP], repros: [N1, N2], test_uses: [SUP], covers: ['AC1', 'AC3'] }
const MISMATCH = {
  'どの単位にも割り当てないテスト': [{ U1: { ...U1, tests: [P1, P2] }, U2 }, TEST_FILE],
  'テストの契約に無いテスト': [{ U1: { ...U1, tests: ['src/extra.test.mjs', P1, P2] }, U2 }, 'src/extra.test.mjs'],
  'pins の食い違い': [{ U1: { ...U1, pins: [P1] }, U2 }, P2],
  'repros の食い違い': [{ U1, U2: { ...U2, repros: [N1] } }, N2],
  'test_uses の食い違い': [{ U1, U2: { ...U2, test_uses: [] } }, SUP],
}
for (const [name, [bad, file]] of Object.entries(MISMATCH)) {
  test(`design の提出は、テストの契約との不一致（${name}）を拒み、直した提出を受ける`, async (t) => {
    const s = seeded(t, FULL)
    await showSymptom(s)
    const units = [
      testUnit({ id: 'U8', tests: U1.tests, pins: U1.pins, covers: U1.covers, cases: [CASE, PIN_CASE] }),
      testUnit({ id: 'U9', tests: U2.tests, repros: U2.repros, test_uses: U2.test_uses, covers: U2.covers, cases: [NEG_CASE] }),
    ]
    await testsReady(s, units, Object.fromEntries([...U1.tests, ...U2.tests].map((f) => [f, BODY.vacuous])))
    initDesign(s)
    const d = await runDesign(s, [bad, { U1, U2 }])
    assert.equal(d.submits[0].ok, false, JSON.stringify(d.submits[0]))
    assert.ok(d.submits[0].problems.some((p) => p.includes(file)), JSON.stringify(d.submits[0].problems))
    assert.equal(d.submits[1].ok, true, JSON.stringify(d.submits[1]))
    assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
  })
}

test('テストの設計と実装の設計で単位の id が重なっても、テストは id でなく path で実装の単位に結ぶ', async (t) => {
  const s = seeded(t)
  await ready(s, BODY.add, [testUnit({ id: 'U1' })])
  await passBefore(s)
  initDesign(s)
  assert.equal((await runDesign(s, [{ U1: { tests: [] }, U2: { tests: [TEST_FILE] } }])).stop.stop, 'complete')
  ok(initImplement(s))
  assert.equal((await runImplement(s)).stop.stop, 'complete')
  putAudit(s, 'impl', HAND, ['負の数を足すと落ちる'])
  await passRepro(s, 'impl', HAND, 'impl-key')
  const tests = readJson(path.join(s.state, 'verify/ledger.json')).tests_now.units.map((u) => [u.id, u.tests_hash.map((x) => x.path)])
  assert.deepEqual(tests, [['U1', []], ['U2', [TEST_FILE]]])
})

test('implement は、実装の設計の後にテストの契約が増えて割り当ての無いテストが出たら、役を出さずに止める', async (t) => {
  const s = seeded(t)
  await ready(s)
  initDesign(s)
  assert.equal((await runDesign(s, [{}])).stop.stop, 'complete')
  const extra = 'src/extra.test.mjs'
  await testsReady(s, [testUnit({ tests: [TEST_FILE, extra] })], { [TEST_FILE]: BODY.add, [extra]: BODY.add })
  // 止め方（init の拒否か next の blocked か）は決めない。
  const i = initImplement(s)
  const stop = i.code === 0 ? (await runImplement(s)).stop : i
  assert.notEqual(stop && stop.stop, 'complete')
  assert.ok(JSON.stringify(stop).includes(extra), JSON.stringify(stop))
  for (const f of Object.keys(IMPLS)) assert.equal(existsSync(inRepo(s, f)), false, `${f} を書いていない`)
})

test('implement は、テストの設計が新しくなり test が回し直していない間、古い test の契約を完了と読まずに拒む', async (t) => {
  const s = seeded(t)
  await ready(s)
  initDesign(s)
  assert.equal((await runDesign(s, [{}])).stop.stop, 'complete')
  // ファイルの割り当ては変わらず、ケースの文書だけが変わる。
  const units = [testUnit({ doc: '# U9\n\nケース 1: add(2, 2) は 4 を返す\n' })]
  ok(submitTestDesign(s, units))
  refused(initImplement(s))
  await ready(s, BODY.addAgain, units)
  ok(initImplement(s))
})

test('完了した design は、テストの設計が変わるたびに方式設計をやり直し、上限を超えれば問いを 1 つ出し、問いを閉じても古い割り当てで完了にしない', async (t) => {
  const s = seeded(t)
  const files = [TEST_FILE, 'src/b.test.mjs', 'src/c.test.mjs']
  const design = path.join(s.state, 'out/design/design.json')
  const grow = (n) => ok(submitTestDesign(s, [testUnit({ tests: files.slice(0, n) })]))
  const run = (n) => runDesign(s, [{ U1: { tests: files.slice(0, n) } }])
  await ready(s)
  initDesign(s)
  ok(designCli('config', '--state', s.state, '--max-unit-rounds', '1'))
  assert.equal((await run(1)).stop.stop, 'complete')
  // テストの設計が同じなら、もう 1 度流してもやり直さない。
  assert.equal(designCli('next', '--state', s.state).stop, 'complete')
  grow(2)
  assert.equal((await run(2)).stop.stop, 'complete')
  grow(3)
  for (let i = 0; i < 2; i++) {
    const stop = ok(designCli('next', '--state', s.state))
    assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
    assert.deepEqual(stop.questions.map((q) => /^rounds:arch#/.test(q.id) && q.text.includes(files[2])), [true])
    assert.equal(existsSync(design), false)
    if (i === 1) ok(designCli('dismiss', '--state', s.state, '--id', stop.questions[0].id, '--reason', '続ける'))
  }
  const d = await run(3)
  assert.equal(d.inputs.length, 1)
  assert.equal(d.stop.stop, 'complete')
  assert.deepEqual(readJson(design).units[0].tests, files)
})
