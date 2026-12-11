// 子スキルの問いの推奨の欄（#379）。各スキルが組む問いが adviceProblems を通ること、
// 計画役の質問が options と照らされること、旧い形が拒まれることを示す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { adviceOf, adviceProblems, roleAdvice } from '../.agents/skills/ledger/scripts/api.mjs'
import { attemptsQuestion } from '../.agents/skills/goal/scripts/goal-core.mjs'
import { ISSUE_NO, judgeRecorded, newLedger as newIssueLedger, removedQuestions, statusOf as issueStatusOf } from '../.agents/skills/issue/scripts/issue-core.mjs'
import { planAdviceProblems } from '../.agents/skills/audit/scripts/audit-core.mjs'

const ok = (q) => assert.deepEqual(adviceProblems(q), [], JSON.stringify(q))

test('goal: 試行上限の問いは推奨を持ち、契約を満たす', () => {
  const q = attemptsQuestion()
  ok(q)
  assert.equal(q.has_recommendation, true)
})

test('issue: approve・closed・edited・removed の問いは理由つきの推奨なしで契約を満たす', () => {
  for (const k of Object.keys(ISSUE_NO)) {
    ok({ id: k, text: 't', ...ISSUE_NO[k] })
    assert.equal(ISSUE_NO[k].has_recommendation, false)
  }
  const rec = { number: 3, body_hash: 'a' }
  const closed = judgeRecorded('k', rec, { state: 'closed', body: 'x' }, 'b', {}).question
  const edited = judgeRecorded('k', rec, { state: 'open', body: 'x' }, 'b', {}).question
  ok(closed); ok(edited)
  const L = newIssueLedger({ repo: 'o/r', marker: 'm', since: 'now' })
  L.issues = { 'phase:p': { number: 9 } }
  const [removed] = removedQuestions(L, [])
  ok(removed)
  L.questions = [closed, edited, removed]
  for (const q of issueStatusOf(L).questions) ok(q)
})

test('audit: 計画役の質問は推奨が options の 1 つか、理由つきの推奨なしでなければ拒まれる', () => {
  const base = { id: 'Q1', question: '?', why_value_judgment: 'w', options: ['A', 'B'], evidence: 'goal.json の C1', risk: '遅れる' }
  assert.deepEqual(planAdviceProblems({ questions: [{ ...base, has_recommendation: true, recommendation: 'A' }] }), [])
  assert.deepEqual(planAdviceProblems({ questions: [{ ...base, has_recommendation: false, recommendation: '推奨なし（優先は利用者の好み）', risk: '不明' }] }), [])
  assert.ok(planAdviceProblems({ questions: [{ ...base, has_recommendation: true, recommendation: '第三案' }] }).length)
  assert.ok(planAdviceProblems({ questions: [{ id: 'Q1', question: '?', why_value_judgment: 'w', options: ['A'] }] }).length)
})

test('roleAdvice: 推奨なしの理由は 推奨なし（理由） に包まれ、旧い形の台帳の項は adviceOf が拒む', () => {
  const r = roleAdvice({ has_recommendation: false, recommendation: '根拠を示せない', evidence: 'e', risk: '不明' }, [])
  assert.equal(r.advice.recommendation, '推奨なし（根拠を示せない）')
  assert.throws(() => adviceOf({ id: 'x', text: 't' }), /推奨/)
})
