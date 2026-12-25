// runs-core.mjs と旧い retro-core.mjs が同じ実体を使うことのテスト（#419）。ほかの振る舞いは runs-cli.test.mjs が CLI から確かめる。
// 旧い経路を import するのはこのファイルだけ。旧い 2 ファイルを消すときに、旧い側の照合も消す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DECISION_PREFIX, FAILURE_EVENT_KINDS, PROCESS_KINDS } from './runs-core.mjs'
import * as old from './retro-core.mjs'
import { ev, initRetro, makeSingles, next, ok, queryOf, world } from './runs-test-harness.mjs'

const PROCESS = ['agent_missing', 'rejected_output', 'not_seen', 'write_outside', 'test_modified', 'import_mismatch', 'input_not_read', 'unit_removed', 'audit_internal', 'launch_mismatch']
const FAILURE = [...PROCESS, 'check_failed', 'test_failed', 'verify_failed', 'build_failed', 'full_review_failed', 'missing_test', 'missing_impl', 'missing_exam', 'missing_plan']

test('悪かった出来事の種類と判断の前置きは今の一覧のままで、旧い retro-core は同じ実体を同じ名前で出す（写しを持たない）', () => {
  assert.deepEqual(PROCESS_KINDS, PROCESS)
  assert.deepEqual(FAILURE_EVENT_KINDS, FAILURE)
  assert.equal(DECISION_PREFIX, 'decision_')
  assert.equal(old.PROCESS_KINDS, PROCESS_KINDS)
  assert.equal(old.FAILURE_EVENT_KINDS, FAILURE_EVENT_KINDS)
  assert.equal(old.DECISION_PREFIX, DECISION_PREFIX)
})

test('新しい経路の問いが持つ提案の依頼の文（prevention_guide）は、旧い経路の問いと同じ', (t) => {
  const w = world(t)
  makeSingles(w, [['goal', 'a', 1], ['verify', 'b', 2, { events: [ev(1, 'check_failed', '検査 lint が落ちた出来事')] }]])
  const r = initRetro(w)
  assert.equal(ok(next(w, r)).step, 'probe')
  assert.equal(queryOf(r).prevention_guide, old.buildRetroQuery(old.newLedger(), []).data.prevention_guide)
})
