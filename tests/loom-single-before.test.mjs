// Issue #529: 外から 1 手ずつ流す single-hand の test の手 4 の before は、verify の落ちた行の記録（VERIFY_BEFORE）が手の run・入り・周に在り、
// 今のテストの設計のケースの実行を全て数えられるときだけ確定する。確定した後に記録が消えたら、resume と impl の生成の開始が照らし直して止める。
// テストのファイル・before の記録・テストと設計の契約は本物の test・verify・design の CLI が書く。代置するのは役の提出と audit の記録と、改ざんを模す書き換えだけ。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEvidenceProblems } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import {
  BODY, CASE, CASE_ID, TEST_FILE, beforeRecordPath, beforeRowsPath, initDesign, inRepo, numbers, passBefore, passRepro, putAudit, readJson, recordHand, runDesign,
  start, submitTestDesign, targets, testCli, testDesignPath, testUnit, writeTests,
} from './helpers/loom-test-stage.mjs'
import { goalRows } from './helpers/goal-rows.mjs'
import { caseOf } from './helpers/test-design.mjs'

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugins/loom/skills/loom/scripts/loom-cli.mjs')
function loom(...argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', env: process.env })
  let output
  try { output = JSON.parse(r.stdout) } catch { output = { raw: r.stdout, stderr: r.stderr } }
  return { code: r.status, ...output }
}
const begin = (s, actor) => loom('single-hand', 'begin', '--state', s.state, '--actor', actor)
const recordSingle = (s, h, actor, extra = []) => loom('single-hand', 'record', '--state', s.state, '--session', h.session, '--actor', actor, ...extra)
const resume = (s, h) => loom('single-hand', 'resume', '--state', s.state, '--session', h.session)

// 1 つの手の作業を済ませ、single-hand で記録する引数を返す（before は呼び手が流す）。body は test の手 3 が書くテストの本文、
// units はその周のテストの設計の単位、findings は LLM の手の指摘。
async function work(s, h, { body = BODY.both, units = () => [testUnit()], findings = () => [] } = {}) {
  if (h.stage === 'test' && h.hand === 1) {
    assert.equal(submitTestDesign(s, units(h)).code, 0)
    if (!existsSync(path.join(s.state, 'out/test/status.json'))) assert.equal(testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test').code, 0)
    return targets([testDesignPath(s)])
  }
  if (h.stage === 'test' && h.hand === 3) {
    await writeTests(s, { [TEST_FILE]: body })
    return [...targets([inRepo(s, TEST_FILE)]), '--layer-files', JSON.stringify({ test: [inRepo(s, TEST_FILE)] })]
  }
  if (h.stage === 'impl' && h.hand === 1) {
    if (!existsSync(path.join(s.state, 'design/ledger.json'))) initDesign(s)
    const d = await runDesign(s, [{}])
    assert.equal(d.stop && d.stop.stop, 'complete', JSON.stringify(d.stop))
    return targets([path.join(s.state, 'out/design/design.json')])
  }
  if (h.method === 'llm') putAudit(s, h.stage, { ...numbers(h), hand: h.hand, goalRows: goalRows(s.state, h) }, [], findings(h))
  if (h.check === 'repro') await passRepro(s, h.stage, numbers(h), h.repro_key, [])
  return ['test_ownership', 'design_spec', 'impl_ownership'].includes(h.check) ? ['--findings-file', s.none] : []
}

// single-hand で手を進め、visit(b) が値を返したらそれを返す。担い手は手ごとに別にする（自己監査を避ける）。周の終わりは next --advance-only で進める。
async function drive(s, visit, o) {
  for (let i = 0; i < 60; i++) {
    const actor = `a${s.actors = (s.actors ?? 0) + 1}`
    const b = { ...begin(s, actor), actor }
    if (b.reason === 'round_end_pending') { assert.equal(loom('next', '--state', s.state, '--advance-only').code, 0); continue }
    const out = await visit(b)
    if (out) return out
    assert.equal(b.code, 0, JSON.stringify(b))
    const r = recordSingle(s, b, actor, await work(s, b, o))
    assert.equal(r.code, 0, JSON.stringify(r))
  }
  assert.fail('目的の手に届かない')
}
// stop(h) が真になった手を、開始したまま返す。
const walkTo = (s, stop, o) => drive(s, (b) => (stop(b) ? b : null), o)

const atBefore = (h) => h.stage === 'test' && h.hand === 4 && h.check === 'before'
const refusedBefore = (r, pattern) => {
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.equal(r.class, 'refused', JSON.stringify(r))
  assert.equal(r.reason, 'stale', JSON.stringify(r))
  assert.match(r.error, pattern)
}
const readRows = (s, h) => readJson(beforeRowsPath(s, numbers(h)))
const writeRows = (s, h, data) => writeFileSync(beforeRowsPath(s, numbers(h)), JSON.stringify(data, null, 1))

test('本物の verify の before の記録で確定し、記録の欠落・空・知らない行・エラー・別の周の記録は指摘 0 件で確定させない', async (t) => {
  const s = start(t)
  const h = await walkTo(s, atBefore)
  const findings = await passBefore(s, numbers(h))
  assert.deepEqual(findings.findings, [], '本物の verify は落ちたケースを指摘にしない')
  const real = readRows(s, h)
  assert.deepEqual(real.rows.map((r) => [r.unit, r.id, r.path, r.state]), [['U9', CASE_ID, TEST_FILE, 'fail']])

  const cases = [
    ['記録が無い', () => rmSync(beforeRowsPath(s, numbers(h))), /before の記録（out\/verify\/stages\/test\/before-1-1-1\.json）が無い/],
    ['別の周の記録だけが在る', () => renameSync(beforeRowsPath(s, numbers(h)), beforeRowsPath(s, { ...numbers(h), round: 2 })), /before-1-1-1\.json）が無い/],
    ['落ちた行が空（未実行を空で通さない）', () => writeRows(s, h, { ...real, rows: [] }), /before: fail のケース .* の落ちた行が .* に無く、指摘も無い/],
    ['今の設計に無いケースの行', () => writeRows(s, h, { ...real, rows: [{ ...real.rows[0], id: 'TC-9-abcdef' }] }), /ケース TC-9-abcdef・.*）が今のテストの設計に無い/],
    ['別のファイルの行', () => writeRows(s, h, { ...real, rows: [{ ...real.rows[0], path: 'src/other.test.mjs' }] }), /src\/other\.test\.mjs）が今のテストの設計に無い/],
    ['テスト自体のエラー', () => writeRows(s, h, { ...real, rows: [{ ...real.rows[0], state: 'error' }] }), /テスト自体のエラーで落ちたのに指摘が無い/],
    ['型に合わない記録', () => writeRows(s, h, { ...real, rows: 'x' }), /VERIFY_BEFORE|rows/],
  ]
  for (const [name, tamper, pattern] of cases) {
    tamper()
    const r = recordSingle(s, h, h.actor)
    refusedBefore(r, pattern)
    assert.match(r.error, /（verify の stage-before と write-findings --check before を流し直すか、記録を元に戻せば続けられる。.*record-hand --cancel で/, `${name}: 続け方を示す`)
    assert.ok(Array.isArray(r.problems) && r.problems.length, `${name}: 理由を返す`)
    assert.equal(resume(s, h).state, 'stale', `${name}: resume も同じ記録を照らして止める`)
    for (const f of [beforeRowsPath(s, { ...numbers(h), round: 2 })]) if (existsSync(f)) rmSync(f)
    writeRows(s, h, real)
  }
  assert.equal(resume(s, h).state, 'awaiting_record', '記録を戻せば記録待ちに戻る')
  rmSync(beforeRowsPath(s, numbers(h)))
  await passBefore(s, numbers(h))
  assert.equal(resume(s, h).state, 'awaiting_record', '確定の前なら verify を流し直しても記録待ちに戻る')
  const ok = recordSingle(s, h, h.actor)
  assert.equal(ok.code, 0, JSON.stringify(ok))
  assert.equal(ok.class, 'ok')

  // 確定した後に記録が消えたら、resume は stale を返し、impl の生成の開始を止める。戻せば続けられる。
  rmSync(beforeRowsPath(s, numbers(h)))
  const gone = resume(s, h)
  assert.deepEqual([gone.code, gone.state, gone.class], [0, 'stale', 'refused'], JSON.stringify(gone))
  writeRows(s, h, real)
  assert.equal(resume(s, h).state, 'recorded')
  // impl の生成の開始は、確定した before の記録が揃っていれば通る。開始した後に消えると、同じ手の再送も照らし直して止める。
  const gen = await walkTo(s, (b) => b.stage === 'impl' && b.hand === 3)
  rmSync(beforeRowsPath(s, numbers(h)))
  for (const r of [begin(s, gen.actor), recordSingle(s, gen, gen.actor)]) {
    refusedBefore(r, /^実装の生成の前に、確定した test の手 4 の before（入り 1・周 1）の証拠が今の黒板と合わない: verify の before の記録（[^（）]*）が無い（記録を元に戻せば続けられる。戻せなければ、record-hand --cancel で/)
    assert.doesNotMatch(r.error, /stage-before/, '確定した手は流し直せない')
  }
  const stale = resume(s, gen)
  assert.deepEqual([stale.state, stale.problems.length, stale.message], ['stale', 1, undefined], JSON.stringify(stale))
  writeRows(s, h, real)
  const again = begin(s, gen.actor)
  assert.deepEqual([again.code, again.session], [0, gen.session], JSON.stringify(again))
})

test('反例（実装の前に通ったテスト）の指摘は、落ちた行が無くても反例として確定する', async (t) => {
  const s = start(t)
  // 何も確かめないテストは実装の前に 0 で終わる。本物の verify がファイルとケースの指摘を書く。
  const h = await walkTo(s, atBefore, { body: BODY.vacuous })
  const findings = await passBefore(s, numbers(h))
  assert.ok(findings.findings.length > 0 && findings.findings.every((f) => f.severity === 'block'), JSON.stringify(findings))
  assert.deepEqual(readRows(s, h).rows, [])
  const r = recordSingle(s, h, h.actor)
  assert.deepEqual([r.code, r.class], [0, 'counterexample'], JSON.stringify(r))
})

const reached = (r, h) => assert.deepEqual([r.stage, r.entry, r.round, r.hand], h, JSON.stringify(r))
// 実装の手 3 の begin が拒まれるまで進め、その拒否を返す。途中の before は本物の verify を流して記録する。
const refusedAtGenerate = (s, o) => drive(s, async (b) => {
  if (b.reason === 'stale') return b
  assert.ok(!(b.stage === 'impl' && b.hand === 3), `合格した周の before の証拠が無いのに実装の手 3 を開始した: ${JSON.stringify(b)}`)
  if (atBefore(b)) await passBefore(s, numbers(b))
  return null
}, o)
const finding = (s, o) => ({ id: 'F1', layer: 'test', severity: 'low', claim: '軽い指摘', path: inRepo(s, TEST_FILE), quote: 'x', ...o })

test('前の周の反例の before は、軽い指摘だけで手 4 を流さずに合格した周の証拠にしない', async (t) => {
  const s = start(t)
  const h = await walkTo(s, atBefore, { body: BODY.vacuous })
  await passBefore(s, numbers(h))
  assert.equal(recordSingle(s, h, h.actor).class, 'counterexample')
  assert.deepEqual(readRows(s, h).rows, [], '落ちた行の無い反例は、今の設計と照らしても食い違わない')
  const findings = (b) => (b.stage === 'test' && b.round === 2 && b.hand === 2 ? [finding(s)] : [])
  refusedBefore(await refusedAtGenerate(s, { findings }), /合格した入り 1・周 2 に確定した before が無い.*通常の next と record-hand で続けるか、record-hand --cancel/)
})

test('前の周で確定した before の resume は、後の周がケースを変えても確定時の結果を返す', async (t) => {
  const s = start(t)
  // 2 つ目のケースはテストに無いので、落ちた行を持つ反例になる。
  const units = (b) => [testUnit({ cases: b.round === 1 ? [CASE, caseOf(2)] : [{ ...CASE, condition: 'add(2, 1)' }] })]
  const h = await walkTo(s, atBefore, { units })
  await passBefore(s, numbers(h))
  const settled = recordSingle(s, h, h.actor)
  assert.deepEqual([settled.class, readRows(s, h).rows.length, resume(s, h).state], ['counterexample', 1, 'recorded'], JSON.stringify(settled))
  await walkTo(s, (b) => b.stage === 'test' && b.round === 2 && b.hand === 2, { units })
  const again = resume(s, h)
  assert.deepEqual([again.code, again.state, again.class, again.findings], [0, 'recorded', 'counterexample', settled.findings], JSON.stringify(again))
})

test('並べ直しの前の入りの before は、今の入りの証拠にしない', async (t) => {
  const s = start(t)
  const h = await walkTo(s, atBefore)
  await passBefore(s, numbers(h))
  assert.equal(recordSingle(s, h, h.actor).class, 'ok')
  // impl の手 2 がテストの層の欠陥を見つけて test の段へ戻し、入り 2 は軽い指摘だけで手 4 を流さずに合格する。
  const findings = (b) => {
    if (b.stage === 'impl' && b.entry === 1 && b.hand === 2) return [finding(s, { severity: 'block', claim: 'テストが仕様と違う' })]
    return b.stage === 'test' && b.entry === 2 && b.hand === 2 ? [finding(s)] : []
  }
  refusedBefore(await refusedAtGenerate(s, { findings }), /合格した入り 2・周 \d に確定した before が無い/)
})

test('同じ周の before を通常の口で確定し直したら、前に single-hand で確定した before は証拠にしない', async (t) => {
  const s = start(t)
  const h = await walkTo(s, atBefore)
  await passBefore(s, numbers(h))
  assert.equal(recordSingle(s, h, h.actor).class, 'ok')
  // テストのファイルを書き直すと、同じ周の手 4 を流し直す。その before を通常の口で確定する。
  assert.equal(testCli('rework', '--state', s.state, '--unit', 'U9', '--cause', '書き直す').code, 0)
  await writeTests(s, { [TEST_FILE]: `// 書き直し\n${BODY.both}` })
  let again
  for (let i = 0; i < 6 && !again; i++) {
    const n = loom('next', '--state', s.state)
    reached(n, ['test', 1, 1, 4])
    if (atBefore(n)) { await passBefore(s, numbers(n)); again = n }
    assert.equal(recordHand(s, n, await work(s, n)).code, 0)
  }
  assert.notEqual(again.subject, h.subject)
  refusedBefore(await refusedAtGenerate(s), /合格した入り 1・周 1 で最後に確定した before が single-hand の確定でない/)
})

test('通常の口で test の段を通した run は、single-hand では実装の手 3 を開始できず、通常の口なら続けられる', async (t) => {
  const s = start(t)
  for (let i = 0; i < 40; i++) {
    const h = loom('next', '--state', s.state)
    if (h.action === 'round_end') continue
    assert.equal(h.action, 'hand', JSON.stringify(h))
    if (h.stage === 'impl') { assert.equal(recordHand(s, h, await work(s, h)).code, 0); break }
    if (atBefore(h)) await passBefore(s, numbers(h))
    assert.equal(recordHand(s, h, await work(s, h)).code, 0)
  }
  // impl の手 1 は通常の口が担い手なしで記録したので、手 2 も通常の口で流す。
  for (let i = 0; i < 3; i++) {
    const h = loom('next', '--state', s.state)
    reached(h, ['impl', 1, 1, 2])
    assert.equal(recordHand(s, h, await work(s, h)).code, 0)
  }
  refusedBefore(begin(s, 'maker'), /最後に確定した before が single-hand の確定でない.*通常の next と record-hand で続けるか/)
  reached(loom('next', '--state', s.state), ['impl', 1, 1, 3])
})

test('通常の口（record-hand）は before の行の記録を照らさない（standalone の振る舞いを変えない）', async (t) => {
  const s = start(t)
  let h
  for (let i = 0; i < 20; i++) {
    h = loom('next', '--state', s.state)
    if (h.action === 'round_end') continue
    assert.equal(h.action, 'hand', JSON.stringify(h))
    if (atBefore(h)) break
    const extra = await work(s, h)
    const r = recordHand(s, h, extra)
    assert.equal(r.code, 0, JSON.stringify(r))
  }
  await passBefore(s, numbers(h))
  rmSync(beforeRowsPath(s, numbers(h)))
  assert.ok(existsSync(beforeRecordPath(s, numbers(h))))
  const r = recordHand(s, h)
  assert.equal(r.code, 0, JSON.stringify(r))
})

// ---------------- 判定の表（記録の組合せ。CLI の経路では作りにくい正当な「無い」も含む） ----------------

const AT = { run: 1, entry: 1, round: 1 }
const FILE = { path: 'src/a.test.mjs', hash: 'h1' }
const design = (cases) => ({ units: [{ id: 'U1', test_uses: [], cases }] })
const testStatus = { units: [{ id: 'U1', tests_hash: [FILE] }] }
const failCase = { id: 'TC-1-aaaaaa', before: 'fail' }
const passCase = { id: 'TC-2-bbbbbb', before: 'pass' }
const row = (o = {}) => ({ unit: 'U1', id: failCase.id, path: FILE.path, name: 'n', state: 'fail', message: '', ...o })
const rec = (rows) => ({ schema: 1, ...AT, rows })
const vs = (ok = true) => ({ before: { readable: true, results: [{ unit: 'U1', path: FILE.path, hash: FILE.hash, ok }] } })
const block = [{ id: 'F1', severity: 'block', claim: 'x' }]
const TABLE = [
  // [名前, 入力, 期待（問題の数か、照らす正規表現）]
  ['正常: before: fail のケースに落ちた行がある', { record: rec([row()]), design: design([failCase]), verifyStatus: vs(), findings: [] }, 0],
  ['正当な無し: 全てのケースが before: pass で行が空', { record: rec([]), design: design([passCase]), verifyStatus: vs(), findings: [] }, 0],
  ['正当な無し: ケースの無い設計', { record: rec([]), design: design([]), verifyStatus: vs(), findings: [] }, 0],
  ['反例: block の指摘があれば落ちた行が無くても通す', { record: rec([]), design: design([failCase]), verifyStatus: null, findings: block }, 0],
  ['異常: before: pass のケースが落ちたのに指摘が無い', { record: rec([row({ id: passCase.id })]), design: design([passCase]), verifyStatus: vs(), findings: [] }, /before: pass のケース TC-2-bbbbbb が落ちた/],
  ['異常: ファイルの結果が無い（未実行）', { record: rec([row()]), design: design([failCase]), verifyStatus: vs(null), findings: [] }, /実装の前の結果が 無い/],
  ['異常: ファイルが期待と違うのに指摘が無い', { record: rec([row()]), design: design([failCase]), verifyStatus: vs(false), findings: [] }, /期待と違うのに指摘が無い/],
  ['異常: verify の status に before が無い', { record: rec([row()]), design: design([failCase]), verifyStatus: { before: null }, findings: [] }, /読める before の結果が無い/],
  ['異常: 別のテストの版の結果', { record: rec([row()]), design: design([failCase]), verifyStatus: { before: { readable: true, results: [{ unit: 'U1', path: FILE.path, hash: 'old', ok: true }] } }, findings: [] }, /今のテストの版で無い/],
  ['異常: 反例があっても今の設計に無い行は通さない', { record: rec([row({ id: 'TC-9-cccccc' })]), design: design([failCase]), verifyStatus: null, findings: block }, /今のテストの設計に無い/],
  ['異常: 記録の番号が手と違う', { record: { ...rec([row()]), round: 2 }, design: design([failCase]), verifyStatus: vs(), findings: [] }, /run・入り・周が手と違う/],
  ['照らし直し（findings が null）: 行の対応だけを見る', { record: rec([]), design: design([failCase]), verifyStatus: null, findings: null }, 0],
  ['照らし直し: 設計が無ければ照らせない', { record: rec([row()]), design: null, verifyStatus: null, findings: null }, /テストの設計か test の契約が無い/],
]
for (const [name, input, want] of TABLE) {
  test(`beforeEvidenceProblems: ${name}`, () => {
    const got = beforeEvidenceProblems({ at: AT, testStatus, ...input })
    if (typeof want === 'number') assert.equal(got.length, want, JSON.stringify(got))
    else assert.ok(got.some((p) => want.test(p)), JSON.stringify(got))
  })
}
