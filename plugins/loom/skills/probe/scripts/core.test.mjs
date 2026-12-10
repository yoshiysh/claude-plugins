import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  DRY_ROUNDS, RETRO_MAX_ROUNDS, answerOf, checkConfirmResult, checkExamResult, decide, fallbackTextsFor, groupTargetKeys,
  needsConfirm, newLedger, packExamBatch, settleRound, verdictsProblems,
} from './probe-core.mjs'

const ROLES = {
  probe_planner: { model: 'opus', effort: 'high', context_tokens: 1_000_000 },
  probe_examiner: { model: 'opus', effort: 'high', context_tokens: 1_000_000 },
  probe_verifier: { model: 'sonnet', effort: 'high', context_tokens: 200_000 },
}

const mkIntent = (id, extra = {}) => ({
  id, key: `k-${id}`, kind: 'finding', guide: 'g', verdicts: ['keep', 'drop'],
  verify: { mode: 'all', confirm_guide: 'cg' },
  basis: [`F-${id}`], related: [], omitted: 0, omitted_ids: [], omitted_more: 0,
  same_location: [], obligation: null, readable_files: [],
  ...extra,
})

test('packExamBatch: 上限内を先頭から詰め、1 件目は上限を超えても必ず取る', () => {
  const q = {
    schema: 1, bundle_id: 'b1', stage_label: 'exam',
    group: { enabled: false, guide: '', schema_hint: '{}' },
    units: [],
    facts: [
      { id: 'F-I1', type: 'finding', origin: 'file', unit: null, claim: 'x'.repeat(200), quote: 'x'.repeat(200), subject: null, obligation: null, layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [] },
      { id: 'F-I2', type: 'finding', origin: 'file', unit: null, claim: 'y'.repeat(200), quote: 'y'.repeat(200), subject: null, obligation: null, layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [] },
    ],
    intents: [mkIntent('I1'), mkIntent('I2')],
  }
  const L = newLedger({ query: q, roles: ROLES })
  assert.equal(packExamBatch(L, 10).length, 1)
  assert.equal(packExamBatch(L, 10)[0].id, 'I1')
  assert.equal(packExamBatch(L, 50000).length, 2)
})

test('needsConfirm: all は常に真、sample は drop または added_findings あり、none は偽', () => {
  const base = (mode, exam) => ({ verify: { mode }, exam })
  assert.equal(needsConfirm(base('all', { verdict: 'keep', added_findings: [] })), true)
  assert.equal(needsConfirm(base('none', { verdict: 'drop', added_findings: [{}] })), false)
  assert.equal(needsConfirm(base('sample', { verdict: 'keep', added_findings: [] })), false)
  assert.equal(needsConfirm(base('sample', { verdict: 'drop', added_findings: [] })), true)
  assert.equal(needsConfirm(base('sample', { verdict: 'keep', added_findings: [{}] })), true)
})

test('groupTargetKeys: finding で keep+agree または drop+disagree の basis[0] だけを返し、参照のみや義務未指定を除外する', () => {
  const mkFact = (id, unit = 'U1', extra = {}) => ({
    id, type: 'finding', origin: 'file', unit, claim: 'c', quote: 'q',
    subject: null, obligation: 'AC1', layer: '実装', severity: 'HIGH', confidence: 'high',
    claim_kind: 'doc_mismatch', evidence_level: 1, locations: [], ...extra,
  })
  const L = newLedger({
    query: {
      schema: 1, bundle_id: 'b2', stage_label: 'exam',
      group: { enabled: true, guide: 'g', schema_hint: '{}' },
      units: [
        { id: 'U1', path: 'a.md', file: 'a.md', start: 1, end: 5, context: false },
        { id: 'C1', path: 'ref.md', file: 'ref.md', start: 1, end: 5, context: true },
      ],
      facts: [
        mkFact('F-I1', 'U1'),
        mkFact('F-I2', 'U1'),
        mkFact('F-I3', 'U1'),
        mkFact('F-I4', 'U1'),
        mkFact('F-I5', 'C1'),
        mkFact('F-I6', 'U1', { obligation: null }),
      ],
      intents: [mkIntent('I1'), mkIntent('I2'), mkIntent('I3'), mkIntent('I4', { kind: 'cross_check' }), mkIntent('I5'), mkIntent('I6')],
    },
    roles: ROLES,
  })
  L.intents[0].state = 'closed'; L.intents[0].exam = { verdict: 'keep' }; L.intents[0].confirm = { verdict: 'agree' }
  L.intents[1].state = 'closed'; L.intents[1].exam = { verdict: 'drop' }; L.intents[1].confirm = { verdict: 'disagree' }
  L.intents[2].state = 'closed'; L.intents[2].exam = { verdict: 'drop' }; L.intents[2].confirm = { verdict: 'agree' }
  L.intents[3].state = 'closed'; L.intents[3].exam = { verdict: 'keep' }; L.intents[3].confirm = { verdict: 'agree' }
  L.intents[4].state = 'closed'; L.intents[4].exam = { verdict: 'keep' }; L.intents[4].confirm = { verdict: 'agree' }
  L.intents[5].state = 'closed'; L.intents[5].exam = { verdict: 'keep' }; L.intents[5].confirm = { verdict: 'agree' }
  assert.deepEqual(groupTargetKeys(L), ['F-I1', 'F-I2'])
})

test('settleRound と decide: refuted + agree は covered にせず次巡の plan へ進める', () => {
  const L = newLedger({
    query: {
      schema: 1, bundle_id: 'b-ref', stage_label: 'retro',
      group: { enabled: false, guide: '', schema_hint: '{}' }, units: [],
      facts: [{ id: 'E1', type: 'event', origin: 'g', unit: null, claim: 'c', quote: 'q', subject: null, obligation: null, layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [] }],
      intents: [],
    },
    roles: ROLES,
  })
  L.plan.rounds = 1
  L.plan.open = { round: 1, accepted: 0 }
  L.intents.push({
    ...mkIntent('I-p-1', { kind: 'hypothesis', verdicts: ['supported', 'refuted'], basis: ['E1'] }),
    state: 'closed', round: 1, exam: { verdict: 'refuted', summary: '棄却', quote: 'q' }, confirm: { verdict: 'agree', reason: '妥当', quote: 'q' },
  })
  settleRound(L)
  assert.equal(L.plan.dry, 1)
  assert.equal(decide(L).step, 'plan')
})

test('checkExamResult と checkConfirmResult: 引用不一致は exam で拒否、confirm で unverifiable 扱い', () => {
  const it = mkIntent('I1', { readable_files: [{ id: 'U1', file: 'a.md', start: 1, end: 5 }] })
  const read = () => 'エラー時に終了状態 1 を返す実装になっている。'

  assert.equal(checkExamResult(it, { verdict: 'keep', summary: '一致した', quote: 'エラー時に終了状態 1 を返す実装になっている。' }, read).length, 0)
  assert.ok(checkExamResult(it, { verdict: 'keep', summary: '一致しない', quote: '存在しない引用文をここに書く' }, read).some((x) => x.includes('quote')))
  assert.ok(checkExamResult(it, { verdict: 'bogus', summary: '不正', quote: 'エラー時に終了状態 1 を返す実装になっている。' }, read).some((x) => x.includes('verdict')))

  const cOk = checkConfirmResult(it, { verdict: 'agree', reason: '妥当', quote: 'エラー時に終了状態 1 を返す実装になっている。' }, read)
  assert.deepEqual(cOk, { problems: [], unverifiable: false })

  const cUnv = checkConfirmResult(it, { verdict: 'agree', reason: '妥当', quote: '存在しない引用文をここに書く' }, read)
  assert.deepEqual(cUnv, { problems: [], unverifiable: true })
})

test('readable_files が空のときは basis/related の事実本文で引用照合する（偽の引用は exam 拒否・confirm unverifiable）', () => {
  const it = mkIntent('I1', { readable_files: [], basis: ['E1'] })
  const L = { facts: [{ id: 'E1', quote: '終了状態 2 の仕様に対して 1 を返した', claim: '終了状態の不一致', locations: [] }] }
  const fb = fallbackTextsFor(L, it)
  assert.equal(checkExamResult(it, { verdict: 'keep', summary: '一致', quote: '終了状態 2 の仕様に対して 1 を返した' }, () => null, fb).length, 0)
  assert.ok(checkExamResult(it, { verdict: 'keep', summary: '偽', quote: '事実本文には存在しない架空の引用文' }, () => null, fb).some((x) => x.includes('quote')))
  assert.deepEqual(checkConfirmResult(it, { verdict: 'agree', reason: '妥当', quote: '事実本文には存在しない架空の引用文' }, () => null, fb), { problems: [], unverifiable: true })
})

test('roles.json の既定値では probe_examiner と probe_verifier が別モデルになっている', () => {
  const roles = JSON.parse(readFileSync(path.join(import.meta.dirname, 'roles.json'), 'utf8'))
  assert.notEqual(roles.probe_examiner.model, roles.probe_verifier.model)
})

test('settleRound と decide: 計画ありモードで受理が増えない巡が DRY_ROUNDS 続くと収束する', () => {
  const L = newLedger({
    query: {
      schema: 1, bundle_id: 'b3', stage_label: 'retro',
      group: { enabled: false, guide: '', schema_hint: '{}' }, units: [],
      facts: [{ id: 'E1', type: 'event', origin: 'g', unit: null, claim: 'c', quote: 'q', subject: null, obligation: null, layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [] }],
      intents: [],
    },
    roles: ROLES,
  })
  assert.equal(decide(L).step, 'plan')
  L.plan.rounds = 1
  L.plan.open = { round: 1, accepted: 0 }
  settleRound(L)
  assert.equal(L.plan.dry, 1)
  L.plan.rounds = DRY_ROUNDS
  L.plan.dry = DRY_ROUNDS
  assert.equal(decide(L).stop, 'complete')
  assert.equal(RETRO_MAX_ROUNDS, 2)
  const ans = answerOf(L)
  assert.equal(ans.bundle_id, 'b3')
  assert.deepEqual(ans.judgments, [])
})

test('checkExamResult: prevention は依頼した意図だけが返せ、形は preventionProblems で照らす', () => {
  const read = () => ''
  const base = { verdict: 'keep', summary: '一致した', quote: 'x' }
  const it = mkIntent('I1', { prevention: true })
  const good = { level: 'type', proposal: 'p', evidence_event: 'E1', why_not_higher: '構造は不可', deep_dig: false, cheap_signal: null }
  assert.equal(checkExamResult(it, { ...base, prevention: good }, read, ['x']).length, 0)
  assert.ok(checkExamResult(it, { ...base, prevention: { ...good, level: 'docs' } }, read, ['x']).some((x) => x.includes('prevention')))
  assert.ok(checkExamResult(it, { ...base, prevention: { ...good, why_not_higher: null } }, read, ['x']).some((x) => x.includes('why_not_higher')))
  assert.ok(checkExamResult(mkIntent('I2'), { ...base, prevention: good }, read, ['x']).some((x) => x.includes('依頼していない')))
  assert.equal(checkExamResult(mkIntent('I2'), base, read, ['x']).length, 0)
})

// verdict の閉集合（prd-spec-split S5）。閉集合は問いが持ち、probe は形（非空・重複なし・予約語なし）と、判定が集合の中にあることだけを照らす。
test('verdictsProblems: 既存の呼び手の集合（audit・retro）と settle の集合は問題なし', () => {
  const sets = [
    ['keep', 'drop'], ['consistent', 'conflict'], ['satisfied', 'unsatisfied'], ['supported', 'gap'], ['yes', 'no', 'unsure'],
    ['holds', 'refuted'], ['supported', 'refuted'],
    ['pass', 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping'],
  ]
  for (const s of sets) assert.deepEqual(verdictsProblems(s), [], s.join('・'))
})

test('verdictsProblems: 空・重複・空文字・文字列でない値・probe の状態名 undecided は閉集合にならない', () => {
  assert.ok(verdictsProblems([]).some((x) => x.includes('空')))
  assert.ok(verdictsProblems(['a', 'a']).some((x) => x.includes('重複')))
  assert.ok(verdictsProblems(['a', '']).length > 0)
  assert.ok(verdictsProblems(['a', 1]).length > 0)
  assert.ok(verdictsProblems(['pass', 'undecided']).some((x) => x.includes('undecided')))
  assert.ok(verdictsProblems('pass').length > 0)
})

test('checkExamResult: settle の閉集合では集合内の verdict だけ通り、旧 verifier の not_reproduced は集合の外', () => {
  const read = () => ''
  const it = mkIntent('I1', { kind: 'resolution_check', verdicts: ['pass', 'insufficient_grounds', 'value_as_method', 'decidable', 'mapping'] })
  const base = { summary: 's', quote: 'x' }
  for (const v of it.verdicts) assert.equal(checkExamResult(it, { ...base, verdict: v }, read, ['x']).length, 0, v)
  assert.ok(checkExamResult(it, { ...base, verdict: 'not_reproduced' }, read, ['x']).some((x) => x.includes('閉集合')))
  assert.ok(checkExamResult(it, { ...base, verdict: 'undecided' }, read, ['x']).some((x) => x.includes('閉集合')))
})

test('needsConfirm と groupTargetKeys: finding 以外の閉集合では drop・keep に依らず sample は確認せず、束ねの対象にもしない', () => {
  assert.equal(needsConfirm({ verify: { mode: 'sample' }, exam: { verdict: 'insufficient_grounds', added_findings: [] } }), false)
  assert.equal(needsConfirm({ verify: { mode: 'all' }, exam: { verdict: 'insufficient_grounds', added_findings: [] } }), true)
})
