// 契約ファイルの読み書きと拒否（references/api.md「契約ファイル」、INV-4、INV-3(a) のうち API で照らせる側）。完了の条件 4 の
// 「スキーマに合わない契約ファイルを readContract・listContracts・writeContract が拒み、登録簿に無い名前を writeContract が拒む」。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, LedgerError, UNIT_ID, listContracts, openLedger, readContract } from './api.mjs'
import { FOLLOWUPS_SCHEMA, REGISTRY, check } from './contracts.mjs'
import { attachDesign, bytesOf, isLedgerError, makeState, skillFile, tmpRoot, validAuditPhase, validAuditStatus, validGoal, validProbeAnswer, validProbeQuery, validStatus, validUnmet } from './test-harness.mjs'

const isLE = isLedgerError(LedgerError)
const clone = (v) => JSON.parse(JSON.stringify(v))

function setup(t) {
  const root = tmpRoot(t)
  const state = makeState(root)
  const as = (owner) => openLedger(skillFile(root, owner), state)
  return { root, state, as }
}
// 手で書いた契約ファイル（書く口を通さない崩れ）。
function handWrite(state, owner, file, data) {
  mkdirSync(path.join(state, 'out', owner), { recursive: true })
  writeFileSync(path.join(state, 'out', owner, file), typeof data === 'string' ? data : JSON.stringify(data))
}
// path（[鍵, ...]）の値を変える。value が undefined なら消す。
function mutate(obj, keys, value) {
  const x = clone(obj)
  let cur = x
  for (const k of keys.slice(0, -1)) cur = cur[k]
  const last = keys[keys.length - 1]
  if (value === undefined) delete cur[last]
  else cur[last] = value
  return x
}

// 登録簿（api.md「登録する種類」）: 持ち主・file・種類。
const STATUS_OWNERS = { loom: 'LOOM_STATUS', goal: 'GOAL_STATUS', design: 'DESIGN_STATUS', test: 'TEST_STATUS', implement: 'IMPLEMENT_STATUS', verify: 'VERIFY_STATUS', probe: 'PROBE_STATUS', retro: 'RETRO_STATUS', locate: 'LOCATE_STATUS' }
const statusFor = (owner) => {
  if (owner === 'loom') return validStatus({ playbook: 'create', cycle_limit: 2, skills: [{ name: 'goal', status_path: 'out/goal/status.json', stop: 'complete' }], unverified: [], notes: [] })
  if (owner === 'audit') return validAuditStatus()
  if (owner === 'test') return validStatus({ design_from: 'design', design_version: 'd1', units: [{ id: 'U1', design_hash: 'h1', tests_for: 'h1', tests_hash: [{ path: 'src/a.test.mjs', hash: 't1' }], rounds: 0 }] })
  if (owner === 'implement') return validStatus({ design_version: 'd1', boundary_test: null, units: [{ id: 'U1', design_hash: 'h1', impl_for: 'h1', impl_hash: [{ path: 'src/a.mjs', hash: 'i1' }], rounds: 0 }] })
  if (owner === 'verify') return validVerifyStatus()
  return validStatus()
}

// verify の status（#326 で before・mutants を足し、mode に before を足した形。verify の references/design.md「契約」）の正しい見本。
function validVerifyStatus(extra = {}) {
  return validStatus({
    mode: 'full',
    impl_key: 'k1',
    checks: { passed: true, key: 'k1', results: [{ id: 'C1', argv: ['node', '-v'], code: 0, log: 'checks/C1.log' }, { id: 'T1', argv: ['node', 'tool.mjs'], code: 0, log: 'checks/T1.log' }] },
    e2e: { outcome: 'passed', key: 'k1', summary: 'ok', evidence: [{ path: 'evidence/e2e.log', description: '実行ログ' }] },
    repro: [],
    numeric: [],
    symptom: [],
    before: {
      tests_hash: [{ path: 'src/a.test.mjs', hash: 't1' }, { path: 'src/b.test.mjs', hash: 't2' }],
      pins: [],
      readable: true,
      baseline: { code: 0, log: 'tests/r1-base.log' },
      results: [
        { unit: 'U1', path: 'src/a.test.mjs', hash: 't1', code: 1, log: 'tests/r1-a.log', ok: true, reason: { verdict: 'intended', quote: '関数 a が無いので落ちた' } },
        { unit: 'U1', path: 'src/b.test.mjs', hash: 't2', code: null, log: 'tests/r1-b.log', ok: null, reason: null },
      ],
    },
    mutants: {
      key: 'k1',
      readable: true,
      baseline: { code: 0, log: 'tests/r2-base.log' },
      results: [
        { unit: 'U1', path: 'src/a.mjs', why: '戻り値を変える', verdict: 'killed', logs: ['tests/r2-m1.log', 'tests/r2-m1b.log'] },
        { unit: 'U1', path: 'src/a.mjs', why: '効果を抜く', verdict: 'survived', logs: ['tests/r2-m2.log'] },
        { unit: 'U1', path: 'src/a.mjs', why: '全てを落とす', verdict: 'unattributed', logs: ['tests/r2-m3.log'] },
      ],
    },
    after: null,
    ...extra,
  })
}

// ---------------- 正しい契約ファイルの往復 ----------------

for (const [owner, kind] of Object.entries(STATUS_OWNERS)) {
  test(`${owner} は out/${owner}/status.json を書け、readContract(stateDir, KIND.${kind}) が同じ値で読む`, (t) => {
    const { state, as } = setup(t)
    const data = statusFor(owner)
    as(owner).writeContract('status.json', data)
    assert.ok(existsSync(path.join(state, 'out', owner, 'status.json')))
    assert.deepEqual(readContract(state, KIND[kind]), data)
  })
}

test('goal は out/goal/goal.json を書け、readContract(stateDir, KIND.GOAL) が同じ値で読む', (t) => {
  const { state, as } = setup(t)
  as('goal').writeContract('goal.json', validGoal())
  assert.deepEqual(readContract(state, KIND.GOAL), validGoal())
})

test('audit は out/audit/status-<label>.json を書け、readContract は file を渡して読み、listContracts は名前の型に合う全てを読む', (t) => {
  const { state, as } = setup(t)
  const A = as('audit')
  A.writeContract('status-design.json', validAuditStatus({ cycle: 1 }))
  A.writeContract('status-impl_2.json', validAuditStatus({ cycle: 2 }))
  handWrite(state, 'audit', 'notes.txt', 'not a contract')
  assert.deepEqual(readContract(state, KIND.AUDIT_STATUS, { file: 'status-design.json' }), validAuditStatus({ cycle: 1 }))
  const all = listContracts(state, KIND.AUDIT_STATUS).sort((a, b) => a.file.localeCompare(b.file))
  assert.deepEqual(all, [{ file: 'status-design.json', data: validAuditStatus({ cycle: 1 }) }, { file: 'status-impl_2.json', data: validAuditStatus({ cycle: 2 }) }])
})

test('audit の phase.json・probe-query と probe の answer を書けて同じ値で読める（unit と confirm の任意欄の省略を含む）', (t) => {
  const { state, as } = setup(t)
  as('audit').writeContract('phase.json', validAuditPhase())
  as('audit').writeContract('probe-query-b1.json', validProbeQuery())
  const ans = validProbeAnswer({
    judgments: [{
      intent_id: 'I-f-1', key: 'k1', verdict: 'keep', summary: '確認', quote: '引用本文の文字列', support: [],
      added_findings: [{ claim: '欠陥', quote: '引用本文の文字列', layer: 'impl', obligation: 'G1', severity: 'HIGH', confidence: 'high', claim_kind: 'doc_mismatch', evidence_level: 2, locations: [{ quote: '引用本文の文字列' }] }],
      confirm: { verdict: 'agree', quote: '引用本文の文字列', reason: '一致' },
    }],
  })
  as('probe').writeContract('answer-b1.json', ans)
  assert.deepEqual(readContract(state, KIND.AUDIT_PHASE), validAuditPhase())
  assert.deepEqual(readContract(state, KIND.PROBE_QUERY, { file: 'probe-query-b1.json' }), validProbeQuery())
  assert.deepEqual(readContract(state, KIND.PROBE_ANSWER, { file: 'answer-b1.json' }), ans)
})

test('readContract は無い契約ファイルに null を返し、listContracts は空の配列を返す', (t) => {
  const { state } = setup(t)
  assert.equal(readContract(state, KIND.GOAL_STATUS), null)
  assert.equal(readContract(state, KIND.GOAL), null)
  assert.equal(readContract(state, KIND.AUDIT_STATUS, { file: 'status-design.json' }), null)
  assert.deepEqual(listContracts(state, KIND.AUDIT_STATUS), [])
})

test('名前の型の種類（AUDIT_STATUS）を file なしで readContract すると拒み、型に合わない file（外へ出る名前を含む）も拒む', (t) => {
  const { state, as } = setup(t)
  as('goal').writeContract('status.json', validStatus())
  assert.throws(() => readContract(state, KIND.AUDIT_STATUS), isLE)
  for (const file of ['status.json', 'status-Bad.json', '../goal/status.json', 'status-a/b.json']) {
    assert.throws(() => readContract(state, KIND.AUDIT_STATUS, { file }), isLE, file)
  }
})

test('removeContract は自分の契約ファイルを消し、その後の readContract は null', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  G.writeContract('status.json', validStatus())
  G.removeContract('status.json')
  assert.ok(!existsSync(path.join(state, 'out', 'goal', 'status.json')))
  assert.equal(readContract(state, KIND.GOAL_STATUS), null)
})

// ---------------- 登録簿に無い名前の書き込み ----------------

const UNREGISTERED = [
  ['goal が登録の無い file', 'goal', 'other.json', validStatus()],
  ['design が goal の file 名', 'design', 'goal.json', validGoal()],
  ['audit が段の無い status.json', 'audit', 'status.json', validAuditStatus()],
  ['audit が型に合わない label', 'audit', 'status-Bad.json', validAuditStatus()],
  ['audit が空の label', 'audit', 'status-.json', validAuditStatus()],
  ['登録簿に無い持ち主', 'fixture-a', 'status.json', validStatus()],
  ['自分の置き場の外へ出る file', 'goal', '../design/status.json', validStatus()],
  ['絶対 path の file', 'goal', '/tmp/status.json', validStatus()],
]
for (const [what, owner, file, data] of UNREGISTERED) {
  test(`writeContract は登録簿に無い名前を書かずに拒む（${what}）`, (t) => {
    const { state, as } = setup(t)
    assert.throws(() => as(owner).writeContract(file, data), isLE)
    assert.ok(!existsSync(path.join(state, 'out')) || !existsSync(path.join(state, 'out', owner, path.basename(file))))
    assert.ok(!existsSync(path.join(state, 'out', 'design', 'status.json')))
  })
}

// ---------------- スキーマに合わない契約ファイル（INV-4） ----------------

// status の共通の欄の崩れ。閉じた object なので、どの入れ子の object に欄を足しても合わない。
const BAD_STATUS = [
  ['schema が無い', ['schema'], undefined],
  ['schema が整数でない', ['schema'], '1'],
  ['schema が 2（S1 は 1 だけ）', ['schema'], 2],
  ['pending.call_id が空', ['pending', 'call_id'], ''],
  ['pending.step が空', ['pending', 'step'], ''],
  ['pending.step が文字列でない', ['pending', 'step'], 1],
  ['pending.wave が 0', ['pending', 'wave'], 0],
  ['pending.wave が文字列', ['pending', 'wave'], '1'],
  ['pending.wave が整数でない', ['pending', 'wave'], 1.5],
  ['pending が wave を持たない', ['pending', 'wave'], undefined],
  ['pending に知らない欄がある', ['pending', 'extra'], 1],
  ['pending が文字列', ['pending'], 'c1'],
  ['calls の項の call_id が空', ['calls', 0, 'call_id'], ''],
  ['calls の項の agents が負', ['calls', 0, 'agents'], -1],
  ['calls の項の agents が整数でない', ['calls', 0, 'agents'], 1.5],
  ['calls の項の agents が文字列', ['calls', 0, 'agents'], '2'],
  ['calls の項の call_id が文字列でない', ['calls', 0, 'call_id'], 1],
  ['calls の項の failed が負', ['calls', 0, 'failed'], -1],
  ['calls の項の failed が文字列', ['calls', 0, 'failed'], '0'],
  ['calls の項の tokens が負', ['calls', 0, 'tokens'], -1],
  ['calls の項の tokens が文字列', ['calls', 0, 'tokens'], '100'],
  ['calls の項が tokens を持たない', ['calls', 0, 'tokens'], undefined],
  ['calls の項に知らない欄がある', ['calls', 0, 'extra'], 1],
  ['cycle が 0', ['cycle'], 0],
  ['stopped.stop が閉じた集合の外', ['stopped', 'stop'], 'done'],
  ['stopped.reasons が文字列の配列でない', ['stopped', 'reasons'], [1]],
  ['stopped.cause が文字列でない', ['stopped', 'cause'], 3],
  ['questions が配列でない', ['questions'], {}],
  ['events が配列でない', ['events'], null],
  ['agents_total が整数でない', ['agents_total'], 1.5],
  ['unseen の項が why を持たない', ['unseen', 0, 'why'], undefined],
  ['上の欄に知らない欄がある', ['extra'], 1],
  ['上の欄に「誰が」の欄がある', ['checked_by'], 'loom'],
  ['stopped に知らない欄がある', ['stopped', 'extra'], 1],
  ['questions の項に知らない欄がある', ['questions', 0, 'extra'], 1],
  ['events の項に知らない欄がある', ['events', 0, 'extra'], 1],
  ['unseen の項に知らない欄がある', ['unseen', 0, 'extra'], 1],
]
const GOOD_STATUS = [
  ['動いている（stopped が null）', ['stopped'], null],
  ['stopped が cause を持つ', ['stopped', 'cause'], '環境'],
  ['stopped.stop が complete', ['stopped', 'stop'], 'complete'],
  ['stopped.stop が blocked', ['stopped', 'stop'], 'blocked'],
  ['stopped.stop が limit', ['stopped', 'stop'], 'limit'],
  ['stopped.stop が failed', ['stopped', 'stop'], 'failed'],
  ['stopped.stop が cancelled', ['stopped', 'stop'], 'cancelled'],
  ['問いが空', ['questions'], []],
  ['pending が null', ['pending'], null],
  ['calls が空', ['calls'], []],
  ['calls の項の tokens が null', ['calls', 0, 'tokens'], null],
  ['calls の項の agents・failed・tokens が 0', ['calls', 0], { call_id: 'c2', agents: 0, failed: 0, tokens: 0 }],
]
for (const [what, keys, value] of BAD_STATUS) {
  test(`status のスキーマに合わない（${what}）: writeContract は書かずに拒み、手で書いた file を readContract・listContracts が拒む`, (t) => {
    const { state, as } = setup(t)
    const bad = mutate(validStatus(), keys, value)
    assert.throws(() => as('goal').writeContract('status.json', bad), isLE)
    assert.ok(!existsSync(path.join(state, 'out', 'goal', 'status.json')))
    handWrite(state, 'goal', 'status.json', bad)
    assert.throws(() => readContract(state, KIND.GOAL_STATUS), isLE)
    handWrite(state, 'audit', 'status-design.json', bad)
    assert.throws(() => listContracts(state, KIND.AUDIT_STATUS), isLE)
  })
}
for (const [what, keys, value] of GOOD_STATUS) {
  test(`status のスキーマに合う（${what}）: 書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    const good = mutate(validStatus(), keys, value)
    as('goal').writeContract('status.json', good)
    assert.deepEqual(readContract(state, KIND.GOAL_STATUS), good)
  })
}

// 判断待ちで止まった、mode の頃の loom の status。報告の項目の種類は今の loom が書かないものを含む。
const pastModeStatus = () => {
  const reasons = ['人間が決める項目がある']
  const action = (kind) => ({
    id: `${kind}:1`, kind, blocking: true, ask: 'どう扱うか', recommendation: '推奨なし（利用者にしか決められない）', has_recommendation: false,
    impact: '判断を反映する', evidence: 'out/loom/status.json', risk: '目標とずれる', answer_with: 'CLI answer',
  })
  return validStatus({
    stopped: { stop: 'needs_input', reasons }, mode: 'update', cycle_limit: 2, skills: [], unverified: [], notes: [], experiments: [],
    report: { stop: 'needs_input', headline: '利用者の判断を待って止まっている', asked: [], actions: ['cycles', 'baseline', 'symptom', 'numeric', 'mutants'].map(action), disclosures: [] },
  })
}
const loomFields = { skills: [{ name: 'goal', status_path: 'out/goal/status.json', stop: 'complete' }], unverified: [], notes: [] }
const LOOM_STATUSES = {
  '今の形（mode・cycle_limit を持たない）': () => validStatus({ ...loomFields, playbook: 'create', skipped_stages: [{ stage: 'prd', reason: '既存の PRD を使う' }], stopped: { stop: 'failed', reasons: ['2 周目上限'], cause: 'stage_round_limit' } }),
  '過去の playbook の run（mode は null、cycle_limit つき）': () => validStatus({ ...loomFields, mode: null, playbook: 'fix', cycle_limit: 2, stopped: { stop: 'cancelled', reasons: ['取消'] } }),
  '過去の mode の run（判断待ちの報告つき）': pastModeStatus,
}
for (const [name, make] of Object.entries(LOOM_STATUSES)) {
  test(`LOOM_STATUS は${name}を受ける`, (t) => {
    const { state, as } = setup(t)
    as('loom').writeContract('status.json', make())
    assert.deepEqual(readContract(state, KIND.LOOM_STATUS), make())
  })
}

const BAD_LOOM_STATUSES = {
  '知らない欄（skipped_audits）': { playbook: 'create', skipped_audits: [] },
  'mode と playbook の両方なし': {},
  'mode と playbook の両方が null': { mode: null, playbook: null },
  'mode と playbook の両方あり': { mode: 'create', playbook: 'create' },
}
for (const [name, fields] of Object.entries(BAD_LOOM_STATUSES)) {
  test(`LOOM_STATUS は${name}を拒む`, (t) => {
    const { as } = setup(t)
    assert.throws(() => as('loom').writeContract('status.json', validStatus({ ...loomFields, ...fields })), isLE)
  })
}

test('JSON として読めない契約ファイルを readContract は LedgerError で拒む', (t) => {
  const { state } = setup(t)
  handWrite(state, 'goal', 'status.json', '{ not json')
  assert.throws(() => readContract(state, KIND.GOAL_STATUS), isLE)
})

// goal の契約の崩れ（api.md「goal の契約」）。
const BAD_GOAL = [
  ['schema が無い', ['schema'], undefined],
  ['schema が 2（1 だけを受ける）', ['schema'], 2],
  ['text が文字列でない', ['text'], null],
  ['text が空', ['text'], ''],
  ['項の id が小文字で始まる', ['goal', 0, 'id'], 'g1'],
  ['項の id が数字で終わらない', ['goal', 0, 'id'], 'G'],
  ['項の text が空', ['criteria', 0, 'text'], ''],
  ['引用の source が閉じた集合の外', ['goal', 0, 'cites', 0, 'source'], 'memo'],
  ['引用の quote が空', ['decisions', 0, 'cites', 0, 'quote'], ''],
  ['constraints が配列でない', ['constraints'], {}],
  ['sources.request が null', ['sources', 'request'], null],
  ['sources.request が空', ['sources', 'request'], ''],
  ['sources.spec が数', ['sources', 'spec'], 1],
  ['version が文字列でない', ['version'], 1],
  ['version が空', ['version'], ''],
  ['unmet が配列でない', ['unmet'], null],
  ['上の欄に知らない欄がある', ['extra'], 1],
  ['項に知らない欄がある', ['goal', 0, 'extra'], 1],
  ['引用に知らない欄がある', ['goal', 0, 'cites', 0, 'extra'], 1],
  ['sources に知らない欄がある', ['sources', 'extra'], 'x'],
]
for (const [what, keys, value] of BAD_GOAL) {
  test(`goal の契約のスキーマに合わない（${what}）: writeContract は書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const bad = mutate(validGoal(), keys, value)
    assert.throws(() => as('goal').writeContract('goal.json', bad), isLE)
    assert.ok(!existsSync(path.join(state, 'out', 'goal', 'goal.json')))
    handWrite(state, 'goal', 'goal.json', bad)
    assert.throws(() => readContract(state, KIND.GOAL), isLE)
  })
}

test('goal の契約: unmet の項 { id: O<n>, outcome, quotes } を受けて同じ値で読め、前の形 { text, why } は拒む', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  const withUnmet = validGoal({ unmet: [validUnmet(), validUnmet({ id: 'O12', outcome: '二つ目の成果', quotes: [{ source: 'decisions', quote: 'JSON にする' }, { source: 'spec', quote: '1 つ返す' }] })] })
  G.writeContract('goal.json', withUnmet)
  assert.deepEqual(readContract(state, KIND.GOAL), withUnmet)
  assert.throws(() => G.writeContract('goal.json', validGoal({ unmet: [{ text: '受け止められていない成果', why: '項目が無い' }] })), isLE)
  assert.deepEqual(readContract(state, KIND.GOAL), withUnmet, '拒んだ書き込みは前の file を変えない')
  handWrite(state, 'goal', 'goal.json', validGoal({ unmet: [{ text: '受け止められていない成果', why: '項目が無い' }] }))
  assert.throws(() => readContract(state, KIND.GOAL), isLE, '手で書いた前の形も readContract が拒む')
})

// unmet の項の崩れ（goal の references/design.md「ledger の変更」）。
const BAD_UNMET = [
  ['id が O で始まらない', ['id'], 'G1'],
  ['id が O の後に数字を持たない', ['id'], 'O'],
  ['id が文字列でない', ['id'], 1],
  ['id が無い', ['id'], undefined],
  ['outcome が空', ['outcome'], ''],
  ['outcome が無い', ['outcome'], undefined],
  ['quotes が配列でない', ['quotes'], {}],
  ['quotes が無い', ['quotes'], undefined],
  ['引用の source が閉じた集合の外', ['quotes', 0, 'source'], 'memo'],
  ['引用の quote が空', ['quotes', 0, 'quote'], ''],
  ['引用の quote が文字列でない', ['quotes', 0, 'quote'], null],
  ['項に知らない欄がある', ['extra'], 1],
  ['引用に知らない欄がある', ['quotes', 0, 'extra'], 1],
]
for (const [what, keys, value] of BAD_UNMET) {
  test(`goal の契約の unmet の項が合わない（${what}）: writeContract は書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const bad = validGoal({ unmet: [mutate(validUnmet(), keys, value)] })
    assert.throws(() => as('goal').writeContract('goal.json', bad), isLE)
    assert.ok(!existsSync(path.join(state, 'out', 'goal', 'goal.json')))
    handWrite(state, 'goal', 'goal.json', bad)
    assert.throws(() => readContract(state, KIND.GOAL), isLE)
  })
}

// 受け入れ基準の種類（goal の references/design.md「受け入れ基準の種類」の「負例のテスト」の contracts.test.mjs の行）。
// 種類ごとの欄: repro は symptom、numeric は fail、invariant と none は欄を持たない。fail の op は <・<=・>・>= の閉集合。
const SYMPTOM = { text: '保存すると画面が固まる', cites: [{ source: 'request', quote: '保存すると画面が固まる' }] }
const FAIL = { op: '>', value: 200, unit: 'ms', cites: [{ source: 'request', quote: '200 ms 以内にしてほしい' }] }
const criterion = (extra) => ({ id: 'AC1', text: '結果が 1 つ返る', cites: [{ source: 'spec', quote: '1 つ返す' }], ...extra })
const GOOD_CRITERIA = [
  ['repro に symptom', criterion({ kind: 'repro', symptom: SYMPTOM })],
  ['invariant に欄なし', criterion({ kind: 'invariant' })],
  ['numeric に fail（op >）', criterion({ kind: 'numeric', fail: FAIL })],
  ['numeric に fail（op >=）', criterion({ kind: 'numeric', fail: { ...FAIL, op: '>=' } })],
  ['numeric に fail（op <）', criterion({ kind: 'numeric', fail: { ...FAIL, op: '<', value: -5, unit: '°C' } })],
  ['numeric に fail（op <=、小数の値）', criterion({ kind: 'numeric', fail: { ...FAIL, op: '<=', value: 0.5, unit: 's' } })],
  ['none に欄なし', criterion({ kind: 'none' })],
]
for (const [what, c] of GOOD_CRITERIA) {
  test(`goal の契約の基準の種類ごとの正しい形を受ける（${what}）: writeContract が書き、readContract が同じ値で読む`, (t) => {
    const { state, as } = setup(t)
    const data = validGoal({ criteria: [c] })
    as('goal').writeContract('goal.json', data)
    assert.deepEqual(readContract(state, KIND.GOAL), data)
  })
}
const BAD_CRITERIA = [
  ['kind の無い基準', validGoal({ criteria: [criterion({})] })],
  ['閉集合の外の kind', validGoal({ criteria: [criterion({ kind: 'metric' })] })],
  ['repro に symptom が無い', validGoal({ criteria: [criterion({ kind: 'repro' })] })],
  ['numeric に fail が無い', validGoal({ criteria: [criterion({ kind: 'numeric' })] })],
  ['fail.value が数でない', validGoal({ criteria: [criterion({ kind: 'numeric', fail: { ...FAIL, value: '200' } })] })],
  ['fail.op が閉集合の外', validGoal({ criteria: [criterion({ kind: 'numeric', fail: { ...FAIL, op: '=' } })] })],
  ['none に symptom がある', validGoal({ criteria: [criterion({ kind: 'none', symptom: SYMPTOM })] })],
  ['目標の項目に kind がある', validGoal({ goal: [{ ...validGoal().goal[0], kind: 'none' }] })],
  ['制約の項目に kind がある', validGoal({ constraints: [{ id: 'D2', text: '依存を足さない', cites: [{ source: 'decisions', quote: 'JSON にする' }], kind: 'invariant' }] })],
  ['決定の記録の項目に kind がある', validGoal({ decisions: [{ ...validGoal().decisions[0], kind: 'none' }] })],
  ['目標の項目に symptom がある', validGoal({ goal: [{ ...validGoal().goal[0], symptom: SYMPTOM }] })],
]
for (const [what, bad] of BAD_CRITERIA) {
  test(`goal の契約の種類の欄が合わない（${what}）: writeContract は書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    assert.throws(() => as('goal').writeContract('goal.json', bad), isLE)
    assert.ok(!existsSync(path.join(state, 'out', 'goal', 'goal.json')))
    handWrite(state, 'goal', 'goal.json', bad)
    assert.throws(() => readContract(state, KIND.GOAL), isLE)
  })
}

test('writeContract が拒んだときは、前に書いた正しい契約ファイルを変えない', (t) => {
  const { state, as } = setup(t)
  const G = as('goal')
  G.writeContract('status.json', validStatus())
  const before = readFileSync(path.join(state, 'out', 'goal', 'status.json'), 'utf8')
  assert.throws(() => G.writeContract('status.json', validStatus({ extra: 1 })), isLE)
  assert.equal(readFileSync(path.join(state, 'out', 'goal', 'status.json'), 'utf8'), before)
})

// loom を除く全ての status の種類（audit は名前の型）で、閉じた object に欄を足すと書く口が拒む。
const CLOSED_TARGETS = [...Object.keys(STATUS_OWNERS).filter((o) => o !== 'loom').map((o) => [o, 'status.json']), ['audit', 'status-x.json']]
for (const [owner, file] of CLOSED_TARGETS) {
  test(`閉じたスキーマ（${owner} の ${file}）: 上の欄・「誰が」の欄・入れ子の object の知らない欄を足した status を writeContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const W = as(owner)
    const ok = statusFor(owner)
    for (const bad of [{ ...ok, extra: 1 }, { ...ok, checked_by: 'loom' }, mutate(ok, ['stopped', 'extra'], 1), mutate(ok, ['events', 0, 'extra'], 1)]) {
      assert.throws(() => W.writeContract(file, bad), isLE)
    }
    assert.ok(!existsSync(path.join(state, 'out', owner, file)))
    W.writeContract(file, ok)
    assert.ok(existsSync(path.join(state, 'out', owner, file)), '正しい status は書ける')
  })
}

// ---------------- INV-3(a) のスキーマのテスト: 登録簿（contracts.mjs の REGISTRY）の loom を除く全てのスキーマを辿る ----------------

const WHO = /(^|_)(by|caller)(_|$)/
const OBJECT_KEYS = ['type', 'fields', 'optional', 'refine'] // refine は欄の間の整合を照らす関数（#379。欄は増やさない）
// スキーマを辿り、閉じていない object と「誰が」の欄の名前を { path, why } で返す。visit は辿った object の数を数える。
function schemaProblems(schema, at, seen = { objects: 0 }) {
  const out = []
  if (!schema || typeof schema !== 'object') return [{ path: at, why: 'スキーマが object でない' }]
  if (schema.anyOf) {
    schema.anyOf.forEach((s, i) => out.push(...schemaProblems(s, `${at}|${i}`, seen)))
    return out
  }
  if (schema.type === 'array') return schemaProblems(schema.items, `${at}[]`, seen)
  if (schema.type !== 'object') return out
  seen.objects++
  const extra = Object.keys(schema).filter((k) => !OBJECT_KEYS.includes(k))
  if (extra.length) out.push({ path: at, why: `閉じた object の書き方の外の鍵: ${extra.join(',')}` })
  if (schema.refine !== undefined && typeof schema.refine !== 'function') out.push({ path: at, why: 'refine が関数でない' })
  if (!schema.fields || typeof schema.fields !== 'object' || Array.isArray(schema.fields)) out.push({ path: at, why: 'fields が無い（閉じていない）' })
  for (const o of schema.optional || []) if (!schema.fields || !Object.hasOwn(schema.fields, o)) out.push({ path: at, why: `optional の ${o} が fields に無い` })
  for (const [k, s] of Object.entries(schema.fields || {})) {
    if (WHO.test(k)) out.push({ path: `${at}.${k}`, why: '欄の名前が「誰が」を表す' })
    out.push(...schemaProblems(s, `${at}.${k}`, seen))
  }
  return out
}

test('INV-3(a): 登録簿の LOOM_STATUS を除く全てのスキーマは、全ての object が閉じていて、欄の名前に by・caller の語が無い', () => {
  assert.ok(Array.isArray(REGISTRY) && REGISTRY.length > 0)
  const targets = REGISTRY.filter((e) => e.kind !== 'LOOM_STATUS')
  assert.deepEqual(targets.map((e) => e.kind).sort(), Object.keys(KIND).filter((k) => k !== 'LOOM_STATUS').sort(), 'LOOM_STATUS を除く全ての種類を辿る')
  for (const e of targets) {
    const seen = { objects: 0 }
    assert.deepEqual(schemaProblems(e.schema, e.kind, seen), [], e.kind)
    assert.ok(seen.objects > 1, `${e.kind} の入れ子の object も辿った（${seen.objects}）`)
  }
})

test('INV-3(a) の走査の道具自身: 開いた object・fields の無い object・入れ子の checked_by・caller_id の欄を見つける', () => {
  const closed = { type: 'object', fields: { a: { type: 'string' } } }
  assert.deepEqual(schemaProblems(closed, '$'), [])
  const cases = [
    { type: 'object', fields: {}, additional: true },
    { type: 'object' },
    { type: 'object', fields: { items: { type: 'array', items: { type: 'object', fields: { checked_by: { type: 'string' } } } } } },
    { type: 'object', fields: { x: { anyOf: [{ type: 'null' }, { type: 'object', fields: { caller_id: { type: 'string' } } }] } } },
  ]
  for (const c of cases) assert.ok(schemaProblems(c, '$').length > 0, JSON.stringify(c))
})

// ---------------- verify の status の before・mutants（#326。verify の references/design.md「契約」と「負例のテスト」の ledger の行） ----------------

const GOOD_VERIFY = [
  ['before・mutants・after が null（テストの argv が無い run）', (v) => ({ ...v, before: null, mutants: null, after: null })],
  ['mode が before', (v) => ({ ...v, mode: 'before' })],
  ['mode が repro', (v) => ({ ...v, mode: 'repro' })],
  ['before が読めない（readable: false、results が空、比べる元の code が null）', (v) => ({ ...v, before: { ...v.before, readable: false, baseline: { code: null, log: 'tests/x.log' }, results: [] } })],
  ['reason の verdict が defect', (v) => mutate(v, ['before', 'results', 0, 'reason', 'verdict'], 'defect')],
  ['reason の verdict が environment', (v) => mutate(v, ['before', 'results', 0, 'reason', 'verdict'], 'environment')],
  ['mutants が読めない（readable: false、results が空）', (v) => ({ ...v, mutants: { ...v.mutants, readable: false, results: [] } })],
]
for (const [what, make] of GOOD_VERIFY) {
  test(`verify の status（#326）のスキーマに合う（${what}）: 書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    const good = make(validVerifyStatus())
    as('verify').writeContract('status.json', good)
    assert.deepEqual(readContract(state, KIND.VERIFY_STATUS), good)
  })
}

const BAD_VERIFY = [
  ['before が無い', ['before'], undefined],
  ['mutants が無い', ['mutants'], undefined],
  ['before.results の hash が無い', ['before', 'results', 0, 'hash'], undefined],
  ['before.results の reason の verdict が閉集合の外', ['before', 'results', 0, 'reason', 'verdict'], 'maybe'],
  ['mutants.results の verdict が閉集合の外', ['mutants', 'results', 0, 'verdict'], 'timeout'],
  ['mode が閉集合の外', ['mode'], 'mutants'],
  ['before.results の ok が真偽でも null でもない', ['before', 'results', 0, 'ok'], 'yes'],
  ['before.tests_hash の項に知らない欄がある', ['before', 'tests_hash', 0, 'extra'], 1],
]
for (const [what, keys, value] of BAD_VERIFY) {
  test(`verify の status（#326）のスキーマに合わない（${what}）: 正しい形は書けるが、崩れた形は writeContract が書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const W = as('verify')
    W.writeContract('status.json', validVerifyStatus())
    const bad = mutate(validVerifyStatus(), keys, value)
    assert.throws(() => W.writeContract('status.json', bad), isLE)
    assert.deepEqual(readContract(state, KIND.VERIFY_STATUS), validVerifyStatus(), '拒んだ書き込みは前の file を変えない')
    handWrite(state, 'verify', 'status.json', bad)
    assert.throws(() => readContract(state, KIND.VERIFY_STATUS), isLE)
  })
}

// ---------------- 振る舞いの固定（#327。test の references/design.md「振る舞いの固定（#327）」の「テストのケース」の ledger の行） ----------------
// 設計の契約の units[].pins と、verify の status の before.pins・after。正しい形を先に書けることを確かめてから、崩れた形を拒むことを照らす。

// 実装の後の段 after（#327）の正しい見本。
const validAfter = () => ({
  key: 'k1',
  readable: true,
  baseline: { code: 0, log: 'tests/r3-base.log' },
  results: [
    { unit: 'U1', path: 'src/pin.test.mjs', hash: 't3', code: 0, log: 'tests/r3-pin.log', ok: true },
    { unit: 'U1', path: 'src/pin2.test.mjs', hash: 't4', code: null, log: 'tests/r3-pin2.log', ok: null },
  ],
})

const GOOD_DESIGN_327 = [
  ['units[].pins が空の配列と path の配列', (d) => d],
  ['全ての単位の pins が空', (d) => ({ ...d, units: d.units.map((u) => ({ ...u, pins: [] })) })],
]
for (const [what, make] of GOOD_DESIGN_327) {
  test(`#327 ledger: 設計の契約のスキーマに合う（${what}）: 書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    const W = as('design')
    const good = make(attachDesign(W))
    W.writeContract('design.json', good)
    assert.deepEqual(readContract(state, KIND.DESIGN), good)
  })
}

const BAD_DESIGN_327 = [
  ['units[].pins の欠け', ['units', 0, 'pins'], undefined],
  ['units[].pins が配列でない（文字列）', ['units', 0, 'pins'], 'src/pin.test.mjs'],
  ['units[].pins が配列でない（null）', ['units', 1, 'pins'], null],
]
for (const [what, keys, value] of BAD_DESIGN_327) {
  test(`#327 ledger: 設計の契約のスキーマに合わない（${what}）: 正しい形は書けるが、崩れた形は writeContract が書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const W = as('design')
    const good = attachDesign(W)
    W.writeContract('design.json', good)
    const bad = mutate(clone(good), keys, value)
    assert.throws(() => W.writeContract('design.json', bad), isLE)
    assert.deepEqual(readContract(state, KIND.DESIGN), good, '拒んだ書き込みは前の file を変えない')
    handWrite(state, 'design', 'design.json', bad)
    assert.throws(() => readContract(state, KIND.DESIGN), isLE)
  })
}

const GOOD_VERIFY_327 = [
  ['before.pins に固定のファイルがあり、その行が code: 0・ok: true', (v) => {
    const x = mutate(v, ['before', 'pins'], ['src/a.test.mjs'])
    return mutate(x, ['before', 'results', 0], { ...x.before.results[0], code: 0, ok: true, reason: null })
  }],
  ['after が結果を持つ（ok: true と code: null・ok: null）', (v) => ({ ...v, after: validAfter() })],
  ['after が読めない（readable: false、results が空、比べる元の code が 1）', (v) => ({ ...v, after: { ...validAfter(), readable: false, baseline: { code: 1, log: 'tests/r3-base.log' }, results: [] } })],
  ['after の行が ok: false', (v) => ({ ...v, after: mutate(validAfter(), ['results', 0], { ...validAfter().results[0], code: 1, ok: false }) })],
]
for (const [what, make] of GOOD_VERIFY_327) {
  test(`#327 ledger: verify の status のスキーマに合う（${what}）: 書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    const good = make(validVerifyStatus())
    as('verify').writeContract('status.json', good)
    assert.deepEqual(readContract(state, KIND.VERIFY_STATUS), good)
  })
}

const BAD_VERIFY_327 = [
  ['before.pins の欠け', ['before', 'pins'], undefined],
  ['after の key の欠け', ['after', 'key'], undefined],
  ['after.results[].ok が真偽でも null でもない', ['after', 'results', 0, 'ok'], 'yes'],
  ['after.results[].ok が数', ['after', 'results', 0, 'ok'], 1],
]
for (const [what, keys, value] of BAD_VERIFY_327) {
  test(`#327 ledger: verify の status のスキーマに合わない（${what}）: 正しい形は書けるが、崩れた形は writeContract が書かずに拒み、手で書いた file を readContract が拒む`, (t) => {
    const { state, as } = setup(t)
    const W = as('verify')
    const good = validVerifyStatus({ after: validAfter() })
    W.writeContract('status.json', good)
    const bad = mutate(good, keys, value)
    assert.throws(() => W.writeContract('status.json', bad), isLE)
    assert.deepEqual(readContract(state, KIND.VERIFY_STATUS), good, '拒んだ書き込みは前の file を変えない')
    handWrite(state, 'verify', 'status.json', bad)
    assert.throws(() => readContract(state, KIND.VERIFY_STATUS), isLE)
  })
}

// ---------------- 依存と分離の制約（#261） ----------------
// 設計の契約の boundaries と、implement の status の boundary_test。どちらも必須の欄。
const REMOVE = { from: 'src/a.mjs', to: 'src/b.mjs' }
const BOUNDARY_TEST = { path: 'tests/design-boundaries.test.mjs', hash: 'b1', unchecked: ['src/x.py'] }
for (const [what, make] of [
  ['pure と removes を持つ', (d) => ({ ...d, boundaries: { test: 'tests/b.test.mjs', pure: ['U1'], reason: '', removes: [REMOVE] } })],
  ['test が空（JS/TS を持つ code の単位が無い）', (d) => ({ ...d, boundaries: { test: '', pure: [], reason: '純粋な単位が無い', removes: [] } })],
]) {
  test(`#261 ledger: 設計の契約の boundaries（${what}）は書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    const W = as('design')
    const good = make(attachDesign(W))
    W.writeContract('design.json', good)
    assert.deepEqual(readContract(state, KIND.DESIGN), good)
  })
}
for (const [what, keys, value] of [
  ['boundaries の欠け', ['boundaries'], undefined],
  ['boundaries が null', ['boundaries'], null],
  ['test の欠け', ['boundaries', 'test'], undefined],
  ['pure の欠け', ['boundaries', 'pure'], undefined],
  ['pure が配列でない', ['boundaries', 'pure'], 'U1'],
  ['reason の欠け', ['boundaries', 'reason'], undefined],
  ['removes の欠け', ['boundaries', 'removes'], undefined],
  ['removes の行の to の欠け', ['boundaries', 'removes'], [{ from: 'src/a.mjs' }]],
  ['知らない欄 landings', ['landings'], [{ id: 'L1', purpose: '全部を入れる', depends_on: [], units: ['U1', 'U2'] }]],
  ['知らない欄 landings_version', ['landings_version'], 'lv1'],
]) {
  test(`ledger: 設計の契約のスキーマに合わない（${what}）と writeContract も readContract も拒む`, (t) => {
    const { state, as } = setup(t)
    const W = as('design')
    const good = attachDesign(W)
    W.writeContract('design.json', good)
    const bad = mutate(clone(good), keys, value)
    assert.throws(() => W.writeContract('design.json', bad), isLE)
    assert.deepEqual(readContract(state, KIND.DESIGN), good, '拒んだ書き込みは前の file を変えない')
    handWrite(state, 'design', 'design.json', bad)
    assert.throws(() => readContract(state, KIND.DESIGN), isLE)
  })
}
test('#261 ledger: implement の status の boundary_test は null か { path, hash, unchecked } で、欠けと崩れを拒む', (t) => {
  const { state, as } = setup(t)
  const W = as('implement')
  for (const boundary_test of [null, BOUNDARY_TEST, { ...BOUNDARY_TEST, unchecked: [] }]) {
    const good = { ...statusFor('implement'), boundary_test }
    W.writeContract('status.json', good)
    assert.deepEqual(readContract(state, KIND.IMPLEMENT_STATUS), good)
  }
  const good = { ...statusFor('implement'), boundary_test: BOUNDARY_TEST }
  for (const [keys, value] of [[['boundary_test'], undefined], [['boundary_test', 'path'], undefined], [['boundary_test', 'hash'], undefined], [['boundary_test', 'unchecked'], undefined], [['boundary_test', 'unchecked'], 'src/x.py']]) {
    const bad = mutate(good, keys, value)
    assert.throws(() => W.writeContract('status.json', bad), isLE, keys.join('.'))
    handWrite(state, 'implement', 'status.json', bad)
    assert.throws(() => readContract(state, KIND.IMPLEMENT_STATUS), isLE, keys.join('.'))
  }
})

test('audit の status の指摘は任意の principles（{ principle, changed } の列）を持て、対の欠け・余りと空の文字列は拒む', (t) => {
  const { as } = setup(t)
  const A = as('audit')
  const finding = {
    id: 'F1', ids: ['F1'], verdict: 'confirmed', claim: 'c', quote: 'q', layer: '実装', obligation: 'G1', severity: 'HIGH', confidence: 'high',
    origin: 'file', provenance: 'new', paths: ['a.md'], groups: [], claim_kind: 'doc_mismatch', evidence_level: 2, unverified: false, restored: false, dropped: false,
  }
  const status = (f) => validAuditStatus({ findings: { verdict_counts: [], layer_counts: [], confirmed: [f], unverifiable: [] } })
  A.writeContract('status-a.json', status(finding)) // 欄が無くても通る（旧い形）
  A.writeContract('status-b.json', status({ ...finding, principles: [{ principle: 'a-r', changed: '変わった' }] }))
  for (const bad of [[{ principle: 'a-r' }], [{ principle: '', changed: 'x' }], [{ principle: 'a-r', changed: 'x', extra: 1 }], 'a-r']) {
    assert.throws(() => A.writeContract('status-c.json', status({ ...finding, principles: bad })), isLE)
  }
})

// ---------------- 単位の ID の型（P1 の設計「段の置き場」の「単位の ID の型」、UI1・UI2・UI4） ----------------

const triageUnit = (id) => ({ id, docs: ['requirements/a'], depends_on: [] })
// 照合元の入力（loom-p10-366 の設計 §1）。
const SOURCES = [{ kind: 'request', path: '/r/request.md', sha256: 'a'.repeat(64) }]
const validTriage = (planId = 'U-1', id = 'U-1') => ({
  sources: SOURCES,
  schema: 1,
  plan: { targets: ['requirements/a'], docs: [], units: [triageUnit(planId)], domain: [], required_categories: [], self_containment: { decision: '', inline: [], reference: [] } },
  open: [], precedent: [], units: [triageUnit(id)], covers: [], plan_sha256: '0000',
})
const validTriageStatus = (id = 'U-1') => validStatus({ units: [triageUnit(id)], covers: [], plan_sha256: null, fixed_sha: [], entry_digest: null, open_tbd: [], new_tbd: [], check_rework: 0, check_findings: 0 })

test('TRIAGE の sources: 依頼文と、キーを持つ固定・既存の文書の行を受ける。欄の欠け・知らない kind・行の欠けと余りは拒む', (t) => {
  const { state, as } = setup(t)
  const T = as('triage')
  const row = (kind, key) => ({ kind, ...(key ? { key } : {}), path: `/r/${kind}.md`, sha256: 'b'.repeat(64) })
  const good = { ...validTriage(), sources: [...SOURCES, row('fixed', 'requirements/a'), row('existing', 'requirements/b')] }
  T.writeContract('triage.json', good)
  assert.deepEqual(readContract(state, KIND.TRIAGE), good)
  const { sources, ...without } = good
  assert.throws(() => T.writeContract('triage.json', without), isLE, '無い')
  for (const bad of [{ ...SOURCES[0], kind: 'past' }, { ...SOURCES[0], extra: 1 }, { ...SOURCES[0], path: '' }, { kind: 'request', path: '/r' }, { kind: 'request', sha256: 'a' }]) {
    assert.throws(() => T.writeContract('triage.json', { ...good, sources: [bad] }), isLE, JSON.stringify(bad))
  }
  assert.deepEqual(readContract(state, KIND.TRIAGE), good, '拒んだら前の契約のまま')
})

const UNIT_IDS_GOOD = ['U-1', 'U1', 'unit_2', 'A-b-9']
const UNIT_IDS_BAD = [['日本語', '単位1'], ['空白', 'U 1'], ['点', 'U.1'], ['区切り', 'U/1'], ['空', ''], ['ſ（U+017F）', 'ſ1'], ['全角', 'Ｕ1']]
// 単位の ID は 3 か所（TRIAGE の plan.units と units、TRIAGE_STATUS の units）が同じ型を使う。
const UNIT_SITES = [
  ['TRIAGE の plan.units', 'triage.json', 'TRIAGE', (id) => validTriage(id, 'U-1')],
  ['TRIAGE の units', 'triage.json', 'TRIAGE', (id) => validTriage('U-1', id)],
  ['TRIAGE_STATUS の units', 'status.json', 'TRIAGE_STATUS', (id) => validTriageStatus(id)],
]

for (const [site, file, kind, make] of UNIT_SITES) {
  test(`UI1 単位の ID の型（正常・${site}）: id が ${UNIT_IDS_GOOD.join('・')} なら triage の手がかりで書けて同じ値で読める`, (t) => {
    const { state, as } = setup(t)
    for (const id of UNIT_IDS_GOOD) {
      as('triage').writeContract(file, make(id))
      assert.deepEqual(readContract(state, KIND[kind]), make(id), id)
    }
  })
  for (const [what, id] of UNIT_IDS_BAD) {
    test(`UI2 単位の ID の型（異常・${site}・${what}）: writeContract が LedgerError で、ファイルを作らない`, (t) => {
      const { state, as } = setup(t)
      const out = path.join(state, 'out')
      const before = bytesOf(out)
      assert.throws(() => as('triage').writeContract(file, make(id)), isLE)
      assert.deepEqual(bytesOf(out), before)
      assert.ok(!existsSync(path.join(out, 'triage', file)))
    })
  }
}

test('UI4 単位の ID の型（正常）: UNIT_ID は ^[A-Za-z0-9_-]+$ で、UI1 の id x の result-${x}.json は名前の最初の区切りの型に合い、台帳の置き場に書ける', (t) => {
  assert.ok(UNIT_ID instanceof RegExp, 'UNIT_ID は正規表現')
  assert.equal(UNIT_ID.source, '^[A-Za-z0-9_-]+$')
  const { as } = setup(t)
  const L = as('draft')
  for (const x of UNIT_IDS_GOOD) {
    assert.ok(UNIT_ID.test(x), x)
    const name = `result-${x}.json`
    // 設計「名前の文字の集合」の最初の区切りの型（末尾が . でない）。
    assert.match(name, /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/)
    assert.ok(!name.endsWith('.'))
    L.writeOwn(name, '{}')
    assert.equal(L.readOwn(name), '{}')
  }
  for (const [, id] of UNIT_IDS_BAD) assert.ok(!UNIT_ID.test(id), id)
})

test('FOLLOWUPS_SCHEMA: R4 で退けた項（reopen_refused）だけが、空でない refused を必ず持つ', () => {
  const refused = { run_id: 'R1', items: ['I1'], versions: { basis: 'b1', target: null, check: 'c1' } }
  const problems = (cls, extra) => check(FOLLOWUPS_SCHEMA, {
    schema: 1, run: 1, entry: 1, round: 1, hand: 4, check: 'llm', reproduced: [],
    items: [{ key: 'K', class: cls, claim: '主張', layer: null, severity: null, path: null, quote: '', basis: null, cause: null, command: null, ...extra }],
  }).map((p) => p.path)
  assert.deepEqual(problems('reopen_refused', { refused }), [])
  assert.deepEqual(problems('proposal', {}), [])
  for (const [cls, extra] of [['reopen_refused', {}], ['proposal', { refused }], ['reopen_refused', { refused: { ...refused, items: [] } }]]) {
    assert.equal(problems(cls, extra).length, 1, `${cls} ${JSON.stringify(extra)}`)
  }
})
