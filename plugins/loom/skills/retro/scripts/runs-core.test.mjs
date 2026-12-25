// 悪かった出来事の種類の一覧（#419）。ほかの振る舞いは runs-cli.test.mjs が CLI から確かめる。
import test from 'node:test'
import assert from 'node:assert/strict'
import { DECISION_PREFIX, FAILURE_EVENT_KINDS, PROCESS_KINDS } from './runs-core.mjs'

const PROCESS = ['agent_missing', 'rejected_output', 'not_seen', 'write_outside', 'test_modified', 'import_mismatch', 'input_not_read', 'unit_removed', 'audit_internal', 'launch_mismatch']
const FAILURE = [...PROCESS, 'check_failed', 'test_failed', 'verify_failed', 'build_failed', 'full_review_failed', 'missing_test', 'missing_impl', 'missing_exam', 'missing_plan']

test('悪かった出来事の種類と判断の前置きは設計の一覧のとおり', () => {
  assert.deepEqual(PROCESS_KINDS, PROCESS)
  assert.deepEqual(FAILURE_EVENT_KINDS, FAILURE)
  assert.equal(DECISION_PREFIX, 'decision_')
})
