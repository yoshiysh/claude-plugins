// P2 で ledger に 1 つずつ置く共通の部品（名前と返り値は references/api.md の P2 の決定）（docs/design/loom-p2-stage-driver.md「子の入力の前提」の共通の部品、「設計文書から変えた点」の 9・10）:
// contractProblems・contractText・CALL_ID・PART_HANDS・PART_METHOD と、calls.mjs の dropCall・runStagedCheck、TEST_STATUS.design_version の null。
// 子のスキルに写しが無いことの静的な照合は、兄弟のスキルのファイルを読むので tests/loom-playbook.test.mjs（O28b）に置く。
// まだ無い export を静的に import すると findings-p2.test.mjs まで読み込みで落ちるので、別のファイルに置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  CALL_ID, KIND, LedgerError, PART_HANDS, PART_METHOD, contractProblems, contractText, dropCall, openLedger, readContract, readFindings, runStagedCheck,
} from './api.mjs'
import { bytesOf, isLedgerError, makeState, skillFile, tmpRoot, validStatus, validTodo } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const deepFrozen = (v) => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(deepFrozen))

const call = (extra) => ({ id: 'c1', stage: 'test', entry: 1, round: 1, hand: 2, part: 'machine', check: 'cases', sig: 'td-v1', ...extra })
const validRun = (extra = {}) => ({
  schema: 1, run: 1, repo: '/tmp/repo', goal_version: 'v-0001',
  refs: [{ layer: 'spec', path: 'docs/spec.md', hash: '0123456789abcdef' }],
  checks: [['node', '-v']], test: ['node', '--test'], measure: [],
  calls: [call(), call({ id: 'c2', stage: 'impl', part: 'record', check: 'llm', sig: 'd-v1' })],
  frames: {}, end: null, ...extra,
})
const item = (extra = {}) => ({ layer: 'test', severity: 'block', claim: 'SP-A-2 がどのケースの covers にも無い', path: null, quote: '', ...extra })

function board(t, run = validRun()) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const url = (owner) => skillFile(root, owner)
  const as = (owner, stage) => openLedger(url(owner), state, stage === undefined ? {} : { stage })
  as('loom').writeContract('todo-1.json', validTodo())
  if (run) as('loom').writeContract('run-1.json', run)
  return { root, state, url, as, O: (owner, stage) => path.join(state, 'out', owner, 'stages', stage) }
}

// CALL_ID は id の形の判定。正規表現か、pattern を持つスキーマの断片のどちらでも読む（設計は「判定」とだけ決める）。
const acceptsCallId = (v) => (CALL_ID instanceof RegExp ? CALL_ID.test(v) : typeof v === 'string' && CALL_ID.pattern.test(v))

// ---------------- CALL_ID・PART_HANDS・PART_METHOD ----------------

test('C1 CALL_ID（正常）: c<1 以上の数> を受ける', () => {
  for (const v of ['c1', 'c9', 'c10', 'c123']) assert.equal(acceptsCallId(v), true, v)
})

test('C1b CALL_ID（異常）: c0・先頭の 0・大文字・数だけ・空・後ろの文字を受けない', () => {
  for (const v of ['c0', 'c01', 'C1', '1', '', 'c', 'c1a', ' c1']) assert.equal(acceptsCallId(v), false, JSON.stringify(v))
})

test('C2 PART_HANDS（正常）: 部分ごとに置ける手の表（手の表）で、入れ子まで凍結', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(PART_HANDS).map(([k, v]) => [k, [...v]])),
    { design: [1], machine: [2, 4], llm: [2, 4], repro: [4], record: [2, 4], generate: [3] },
  )
  assert.ok(deepFrozen(PART_HANDS))
})

test('C3 PART_METHOD（正常）: 記録を書く部分と記録の method の表で、凍結', () => {
  assert.deepEqual({ ...PART_METHOD }, { machine: 'machine', record: 'llm' })
  assert.ok(deepFrozen(PART_METHOD))
})

test('C3b PART_HANDS と PART_METHOD（整合）: 記録を書く部分は全て PART_HANDS の部分', () => {
  for (const part of Object.keys(PART_METHOD)) assert.ok(Object.hasOwn(PART_HANDS, part), part)
})

// ---------------- contractProblems ----------------

test('K1 contractProblems（正常）: 正しい LOOM_RUN では空の配列を返す', () => {
  assert.deepEqual(contractProblems(KIND.LOOM_RUN, validRun()), [])
})

test('K2 contractProblems（異常）: 崩れた LOOM_RUN では投げずに、全ての問題を文の配列で返す', () => {
  const { repo, ...noRepo } = validRun()
  const bad = { ...noRepo, calls: [call({ id: 'C1' })] }
  let got
  assert.doesNotThrow(() => { got = contractProblems(KIND.LOOM_RUN, bad) })
  assert.ok(Array.isArray(got))
  assert.ok(got.length >= 2, `欠けた repo と崩れた id の両方: ${JSON.stringify(got)}`)
  for (const p of got) assert.equal(typeof p, 'string')
  assert.ok(got.some((p) => p.includes('repo')), JSON.stringify(got))
  assert.ok(got.some((p) => p.includes('calls')), JSON.stringify(got))
})

test('K3 contractProblems（一致）: writeContract が拒むものは contractProblems が問題を返し、受けるものは空を返す', (t) => {
  const { as } = board(t, null)
  const H = as('loom')
  const good = validRun()
  const bad = validRun({ end: { kind: 'limit' } })
  assert.deepEqual(contractProblems(KIND.LOOM_RUN, good), [])
  assert.doesNotThrow(() => H.writeContract('run-1.json', good))
  assert.notDeepEqual(contractProblems(KIND.LOOM_RUN, bad), [])
  assert.throws(() => H.writeContract('run-1.json', bad), isLE)
})

test('K4 contractProblems（正常・TEST_DESIGN）: ケースの id がファイルの id から作られていなければ問題を返す', () => {
  const files = (caseId) => [{ id: 'TF2', path: 'src/a.test.mjs', role: 'case', criteria: ['AC1'], cases: [{ id: caseId, covers: ['SP-A-1'], condition: '入力 1', expect: '1 を返す' }] }]
  const td = (caseId) => ({ schema: 1, version: '0123456789abcdef', goal_version: 'v-0001', spec: [{ path: 'docs/spec.md', hash: '0123456789abcdef' }], files: files(caseId) })
  assert.deepEqual(contractProblems(KIND.TEST_DESIGN, td('TF2C1')), [])
  assert.notDeepEqual(contractProblems(KIND.TEST_DESIGN, td('TF1C1')), [])
})

// ---------------- contractText ----------------

test('X1 contractText（一致）: writeContract が契約のファイルに書くバイトと同じ本文を返す', (t) => {
  const { state, as } = board(t, null)
  const run = validRun()
  as('loom').writeContract('run-1.json', run)
  const written = readFileSync(path.join(state, 'out', 'loom', 'run-1.json'), 'utf8')
  assert.equal(contractText(run), written)
})

test('X1b contractText（一致・入れ子と日本語）: TEST_STATUS でも書いたバイトと同じ', (t) => {
  const { state, as } = board(t, null)
  const st = validStatus({ design_version: 'td-v1', units: [{ id: 'TF1', design_hash: 'h1', tests_for: null, tests_hash: [{ path: 'src/a.test.mjs', hash: 'h2' }], rounds: 0 }] })
  as('test').writeContract('status.json', st)
  assert.equal(contractText(st), readFileSync(path.join(state, 'out', 'test', 'status.json'), 'utf8'))
})

test('X2 contractText（純）: 同じ値には同じ本文を返し、値を変えない', () => {
  const run = validRun()
  const before = JSON.stringify(run)
  assert.equal(contractText(run), contractText(validRun()))
  assert.equal(JSON.stringify(run), before)
})

// ---------------- TEST_STATUS.design_version ----------------

test('S1 TEST_STATUS（正常）: design_version は null を受ける（DESIGN が無い test の段）', (t) => {
  const { state, as } = board(t, null)
  as('test').writeContract('status.json', validStatus({ design_version: null, units: [] }))
  assert.equal(readContract(state, KIND.TEST_STATUS).design_version, null)
})

test('S1b TEST_STATUS（異常）: design_version の欄は欠けてよいわけではなく、空文字も受けない', (t) => {
  const { as } = board(t, null)
  const { design_version, ...rest } = validStatus({ design_version: 'x', units: [] })
  assert.throws(() => as('test').writeContract('status.json', rest), isLE)
  assert.throws(() => as('test').writeContract('status.json', validStatus({ design_version: '', units: [] })), isLE)
})

// ---------------- runStagedCheck ----------------

test('R1 runStagedCheck（正常）: 段に結んだ手がかりで call の項の記録を書く。持ち主は metaUrl から導き、検査の関数は 1 回呼ぶ', (t) => {
  const { state, url, O } = board(t)
  let calls = 0
  runStagedCheck(url('test'), state, { stage: 'test', call: 'c1' }, () => { calls += 1; return [item()] })
  assert.equal(calls, 1)
  const got = readFindings(state)
  assert.deepEqual(got.map((r) => [r.stage, r.file]), [['test', 'findings-1-1-1-2-cases.json']])
  assert.equal(got[0].data.call, 'c1')
  assert.equal(got[0].data.method, 'machine')
  assert.deepEqual(got[0].data.findings, [{ id: 'F1', ...item() }])
  assert.ok(Object.keys(bytesOf(O('test', 'test'))).includes('findings-1-1-1-2-cases.json'))
})

test('R1b runStagedCheck（境界）: 検査の関数が指摘 0 件を返しても記録を書く', (t) => {
  const { state, url } = board(t)
  runStagedCheck(url('test'), state, { stage: 'test', call: 'c1' }, () => [])
  assert.deepEqual(readFindings(state).map((r) => r.data.findings), [[]])
})

test('R2 runStagedCheck（異常）: call が今の run の LOOM_RUN.calls に無ければ、検査の関数を呼ばず、書かずに LedgerError', (t) => {
  const { state, url, O } = board(t)
  let calls = 0
  assert.throws(() => runStagedCheck(url('test'), state, { stage: 'test', call: 'c9' }, () => { calls += 1; return [] }), isLE)
  assert.equal(calls, 0)
  assert.deepEqual(bytesOf(O('test', 'test')), {})
})

test('R3 runStagedCheck（異常）: call が別の段の項なら、書かずに LedgerError', (t) => {
  const { state, url, O } = board(t)
  assert.throws(() => runStagedCheck(url('test'), state, { stage: 'test', call: 'c2' }, () => []), isLE)
  assert.deepEqual(bytesOf(O('test', 'test')), {})
})

test('R4 runStagedCheck（異常）: 持ち主が call の check の書き手でなければ（design が cases）、書かずに LedgerError', (t) => {
  const { state, url, O } = board(t)
  assert.throws(() => runStagedCheck(url('design'), state, { stage: 'test', call: 'c1' }, () => []), isLE)
  assert.deepEqual(bytesOf(O('design', 'test')), {})
})

test('R5 runStagedCheck（異常）: todo が無ければ（段の流れの外）LedgerError', (t) => {
  const root = tmpRoot(t)
  const state = makeState(root)
  assert.throws(() => runStagedCheck(skillFile(root, 'test'), state, { stage: 'test', call: 'c1' }, () => []), isLE)
})

test('R6 runStagedCheck（正常・返り値）: { call, check, findings } を返す', (t) => {
  const { state, url } = board(t)
  const got = runStagedCheck(url('test'), state, { stage: 'test', call: 'c1' }, () => [item(), item({ claim: '二つ目' })])
  assert.equal(got.call, 'c1')
  assert.equal(got.check, 'cases')
  assert.ok(got.findings === 2 || (Array.isArray(got.findings) && got.findings.length === 2), JSON.stringify(got))
})

test('R7 runStagedCheck（正常）: 持ち主の status の loom_call を書かない（driver は機械の部分の終わりを記録の call で決める）', (t) => {
  const { state, url, as } = board(t)
  const st = validStatus({ design_version: null, units: [], loom_call: 'c7' })
  as('test').writeContract('status.json', st)
  const file = path.join(state, 'out', 'test', 'status.json')
  const before = readFileSync(file, 'utf8')
  runStagedCheck(url('test'), state, { stage: 'test', call: 'c1' }, () => [])
  assert.equal(readFileSync(file, 'utf8'), before, 'status のバイトを変えない')
  assert.equal(readContract(state, KIND.TEST_STATUS).loom_call, 'c7')
})

test('R7b runStagedCheck（正常）: loom_call を持たない status にも足さない', (t) => {
  const { state, url, as } = board(t)
  as('test').writeContract('status.json', validStatus({ design_version: null, units: [] }))
  runStagedCheck(url('test'), state, { stage: 'test', call: 'c1' }, () => [])
  assert.ok(!Object.hasOwn(readContract(state, KIND.TEST_STATUS), 'loom_call'))
})

// ---------------- dropCall ----------------

// 子の台帳の最小の形（dropCall が読む欄だけ）。
const ledgerWith = (pending) => ({
  cycle: 2,
  calls: [{ call_id: 'C1', cycle: 1, step: 'plan', stages: ['plan'], waves: 1, agents: 1, failed: 0, submits: 1, tokens: null, tokens_note: '前の呼び出し' }],
  events: [{ id: 'E1', cycle: 1, stage: 'plan', kind: 'blocked', text: '前の出来事', ref: null, unit: null }],
  pending,
})
const openCall = () => ({ call_id: 'C2', step: 'write', wave_id: 3, workers: [], launched: [{ id: 3, step: 'write', workers: [] }], submits: 1 })

test('D1 dropCall（正常）: 開いた呼び出しがあれば波を締め、pending を null にし、calls に行を、出来事 call_dropped を足して、閉じた id を返す', () => {
  const L = ledgerWith(openCall())
  const waves = []
  const got = dropCall(L, (l, info) => { waves.push([l === L, info]) })
  assert.equal(got, 'C2')
  assert.equal(L.pending, null)
  assert.equal(waves.length, 1, 'closeWave を 1 回呼ぶ')
  assert.equal(waves[0][0], true)
  assert.equal(L.calls.length, 2)
  const row = L.calls.at(-1)
  assert.equal(row.call_id, 'C2')
  assert.equal(row.agents, 0, '結果を取り込まずに閉じた行')
  const ev = L.events.filter((e) => e.kind === 'call_dropped')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].ref, 'C2')
  assert.equal(ev[0].id, 'E2')
})

test('D2 dropCall（境界）: 開いた呼び出しが無ければ何もせず null を返す（closeWave も呼ばない）', () => {
  const L = ledgerWith(null)
  const before = JSON.stringify(L)
  let waves = 0
  assert.equal(dropCall(L, () => { waves += 1 }), null)
  assert.equal(waves, 0)
  assert.equal(JSON.stringify(L), before)
})

test('D3 dropCall（正常）: 閉じた id は calls に残り、calls から振る次の id（C<calls の数 + 1>）と重ならない', () => {
  const L = ledgerWith(openCall())
  const dropped = dropCall(L, () => {})
  assert.ok(L.calls.some((c) => c.call_id === dropped), '閉じた id は calls に残る')
  const next = `C${L.calls.length + 1}`
  assert.notEqual(next, dropped)
  assert.ok(!L.calls.some((c) => c.call_id === next), '次の id はまだ使われていない')
  assert.equal(dropCall(L, () => {}), null, '二度は閉じない')
})

test('D4 dropCall（異常）: closeWave が関数でなければ、台帳を変えずに LedgerError', () => {
  const L = ledgerWith(openCall())
  const before = JSON.stringify(L)
  assert.throws(() => dropCall(L, null), isLE)
  assert.equal(JSON.stringify(L), before)
})
