// 問いの推奨の 4 欄（references/api.md「問いの推奨（#379）」）: 組む関数・整合の照合・役の提出の照合・status のスキーマでの拒否。
import test from 'node:test'
import assert from 'node:assert/strict'
import { advice, adviceProblems, noAdvice, roleAdvice } from './api.mjs'
import { check, AUDIT_STATUS_SCHEMA, REGISTRY } from './contracts.mjs'

const q = (extra = {}) => ({ id: 'Q1', text: '問い', ...advice('案 A', 'out/goal/goal.json の G1', '案 A は B を捨てる'), ...extra })

test('advice は推奨を持つ形、noAdvice は推奨なし（理由）の形に組む', () => {
  assert.deepEqual(advice('案 A', '根拠', 'リスク'), { recommendation: '案 A', has_recommendation: true, evidence: '根拠', risk: 'リスク' })
  assert.deepEqual(noAdvice('価値判断', '根拠'), { recommendation: '推奨なし（価値判断）', has_recommendation: false, evidence: '根拠', risk: '不明' })
  assert.equal(noAdvice('理由', '根拠', '別のリスク').risk, '別のリスク')
})

test('adviceProblems: 整合した問いは問題なし', () => {
  assert.deepEqual(adviceProblems(q()), [])
  assert.deepEqual(adviceProblems({ id: 'Q2', text: 't', ...noAdvice('価値判断', '根拠') }), [])
})

test('adviceProblems: 推奨を持つ問いが推奨なしの文・空の根拠・不明のリスクを持つと落とす', () => {
  assert.ok(adviceProblems(q({ recommendation: '推奨なし（理由）' })).length)
  assert.ok(adviceProblems(q({ recommendation: '' })).length)
  assert.ok(adviceProblems(q({ evidence: '' })).length)
  assert.ok(adviceProblems(q({ risk: '不明' })).length, '推奨を採るリスクを言えない推奨は持てない')
  assert.ok(adviceProblems(q({ risk: '' })).length)
})

test('adviceProblems: 推奨を持たない問いが、推奨の中身・空の理由・空の根拠を持つと落とす', () => {
  const none = noAdvice('理由', '根拠')
  assert.ok(adviceProblems({ id: 'Q', text: 't', ...none, recommendation: '案 A' }).length, '推奨なしなのに推奨の文')
  assert.ok(adviceProblems({ id: 'Q', text: 't', ...none, recommendation: '推奨なし（）' }).length, '理由が空')
  assert.ok(adviceProblems({ id: 'Q', text: 't', ...none, evidence: '' }).length)
  assert.ok(adviceProblems({ id: 'Q', text: 't', ...none, risk: '' }).length)
})

test('roleAdvice: 推奨を持つ提出は options のどれかと一致して初めて通り、4 欄に組まれる', () => {
  const r = roleAdvice({ has_recommendation: true, recommendation: '案 A', evidence: '根拠', risk: 'リスク' }, ['案 A', '案 B'])
  assert.deepEqual(r.problems, [])
  assert.deepEqual(r.advice, { recommendation: '案 A', has_recommendation: true, evidence: '根拠', risk: 'リスク' })
  assert.ok(roleAdvice({ has_recommendation: true, recommendation: '案 C', evidence: '根拠', risk: 'リスク' }, ['案 A', '案 B']).problems.length, '選択肢に無い推奨は作らせない')
  assert.equal(roleAdvice({ has_recommendation: true, recommendation: '何でも', evidence: '根拠', risk: 'リスク' }, []).advice, null, 'options が空なら推奨は持てない')
  assert.equal(roleAdvice({ has_recommendation: true, recommendation: '何でも', evidence: '根拠', risk: 'リスク' }).advice, null, 'options が無くても同じ')
  assert.equal(roleAdvice({ has_recommendation: false, recommendation: '推奨なし（）', evidence: 'e', risk: '不明' }, []).advice, null, '空の理由は拒む')
  assert.equal(roleAdvice({ has_recommendation: false, recommendation: '推奨なし（理由）', evidence: 'e', risk: '不明' }, []).advice.recommendation, '推奨なし（理由）', '包まれた理由は二重に包まない')
})

test('roleAdvice: 推奨を持たない提出は、理由を推奨なし（理由）に包む', () => {
  const r = roleAdvice({ has_recommendation: false, recommendation: '費用と欠陥の重さの比べは利用者の判断', evidence: '根拠', risk: '不明' }, ['案 A'])
  assert.deepEqual(r.problems, [])
  assert.equal(r.advice.recommendation, '推奨なし（費用と欠陥の重さの比べは利用者の判断）')
  assert.equal(r.advice.has_recommendation, false)
  assert.ok(roleAdvice({ has_recommendation: false, recommendation: '', evidence: '根拠', risk: '不明' }, []).problems.length, '理由が空')
})

test('roleAdvice: 欄を欠く・型が違う提出は落とす（黙って推奨なしに落とさない）', () => {
  assert.ok(roleAdvice({}, ['A']).problems.length)
  assert.ok(roleAdvice({ has_recommendation: 'yes', recommendation: 'A', evidence: 'e', risk: 'r' }, ['A']).problems.length)
  assert.ok(roleAdvice({ has_recommendation: true, recommendation: 'A', evidence: 'e' }, ['A']).problems.length)
  assert.ok(roleAdvice(null, ['A']).problems.length)
})

// 推奨を持つ形の最小の status を作って、questions の欠け・整合の崩れを status のスキーマが拒むことを示す。
const baseStatus = () => ({ schema: 1, cycle: 1, stopped: { stop: 'needs_input', reasons: ['r'] }, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [] })
const PROBE = REGISTRY.find((e) => e.kind === 'probe_status' || /PROBE_STATUS/i.test(e.kind) || e.dir === 'probe' && e.file === 'status.json')

test('status のスキーマ: 推奨の欄を欠く問い（旧い台帳）は拒む', () => {
  assert.ok(PROBE, 'probe の status の登録がある')
  const ok = { ...baseStatus(), questions: [q()] }
  assert.deepEqual(check(PROBE.schema, ok), [])
  const old = { ...baseStatus(), questions: [{ id: 'Q1', text: '問い' }] }
  const ps = check(PROBE.schema, old)
  assert.ok(ps.length >= 4, `4 欄とも欠くと報せる: ${JSON.stringify(ps)}`)
  assert.ok(ps.every((p) => p.path.startsWith('$.questions[0]')))
})

test('status のスキーマ: 欄は揃っていても整合が崩れた問いは拒む', () => {
  const bad = { ...baseStatus(), questions: [q({ has_recommendation: false })] }
  assert.ok(check(PROBE.schema, bad).length, '推奨なしと言いながら推奨の文を持つ')
  assert.ok(check(AUDIT_STATUS_SCHEMA, { ...baseStatus(), questions: [q({ risk: '不明' })] }).some((p) => p.path.startsWith('$.questions[0]')))
})
