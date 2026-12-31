// P6 (#578): 固定サンプル（送料計算＋クーポン値引き）で、
// (1) 単体テスト通過でも意図的な回帰で証明検査が落ちると loom 最終報告が unverified になり CI 案内もブロックされること
// (2) 修正・再証明・独立レビュー通過後は loom 最終報告（out/loom/status.json）に 4 区分・independently_reviewed_proof・CI 組み込み案内が出ること
// (3) 証明通過後にファイルを回帰版へ書き換えると、対象指紋の変化を検出して unverified に落ちること
// を通し検証する。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { KIND, readContract } from '../.agents/skills/ledger/scripts/api.mjs'
import { LOOM_STATUS_SCHEMA, check } from '../.agents/skills/ledger/scripts/contracts.mjs'
import { driveToStop, setup } from './helpers/loom-run.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const FIXTURES = path.join(ROOT, 'plugins/loom/crates/formal-method-core/tests/fixtures/code-verification')

const sha256 = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`

// 固定サンプルの TypeScript 関数を単純な JS 評価で確認（discount = 0 の単体テストは回帰版でも通ることを実演）
function evalTsCheckout(filePath) {
  const src = readFileSync(filePath, 'utf8')
    .replace(/^export\s+/m, '')
    .replace(/:\s*number/g, '')
  return new Function(`${src}\nreturn checkoutShipping;`)()
}

function writeFmRun(state, runId, { targetPath, status, assurance_level, proved, ci_command }) {
  const fmDir = path.join(state, 'out', 'fm-run', runId, 'out')
  mkdirSync(path.join(fmDir, 'models'), { recursive: true })
  const text = readFileSync(targetPath, 'utf8')
  writeFileSync(path.join(fmDir, 'manifest.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'manifest', run_id: runId, created_at: '2027-01-01T00:00:00Z', input_digests: [] },
    payload: {
      targets: [{
        id: 't1',
        files: [{ path: path.basename(targetPath), abs_path: targetPath, content_hash: sha256(text), bytes: Buffer.byteLength(text) }],
      }],
      document_rules_digest: sha256('rules'),
    },
  }))
  writeFileSync(path.join(fmDir, 'request.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'request', run_id: runId, created_at: '2027-01-01T00:00:00Z', input_digests: [] },
    payload: { code_verification: { language: 'typescript', allowed_assumptions: [] } },
  }))
  writeFileSync(path.join(fmDir, 'result.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'result', run_id: runId, created_at: '2027-01-01T00:00:00Z', input_digests: [] },
    payload: {
      status,
      assurance_level,
      report_quadrants: {
        proved,
        tested: ['単体テスト（discount = 0 の基本ケース）を通過'],
        assumptions: ['discount <= subtotal（事前条件）'],
        out_of_scope: ['画面描画・通貨換算レート取得'],
      },
      properties: [{ id: 'p1', verdict: status === '完了' ? ['検証済み'] : ['実行失敗'] }],
      unverified: status === '完了' ? [] : ['p1: proof_failed（値引き前金額を参照する回帰を検出）'],
    },
  }))
  writeFileSync(path.join(fmDir, 'models', 'm1.json'), JSON.stringify({
    meta: { schema_version: '1', contract_kind: 'model', run_id: runId, created_at: '2027-01-01T00:00:00Z', input_digests: [] },
    payload: {
      model_id: 'm1',
      properties: [{
        id: 'mp1',
        code_target: {
          language: 'typescript',
          source_files: [],
          entry_symbol: 'checkoutShipping',
          allowed_assumptions: [],
          ci_command,
        },
      }],
    },
  }))
}

test('P6 回帰ブロック: discount=0 の単体テストは通る回帰でも、証明失敗なら loom 報告は unverified で proved 除外・CI 案内なし', (t) => {
  // 呼び出し元仕様抜けの固定サンプル（callsite レビュー対象）が値引き前金額 subtotal を渡していることを確認
  const callerBuggySrc = readFileSync(path.join(FIXTURES, 'typescript/checkout_caller_buggy.ts'), 'utf8')
  assert.ok(callerBuggySrc.includes('calcShipping(subtotal)'), 'checkout_caller_buggy.ts は値引き前金額を渡す欠陥を持つ')

  const regPath = path.join(FIXTURES, 'typescript/checkout_regressed.ts')
  // 1. 回帰版（checkout_regressed.ts）は discount=0 の単体テストを通過するが、discount>0 では誤動作する
  const regFn = evalTsCheckout(regPath)
  assert.equal(regFn(50, 0), 0, 'discount=0 の単体テストは回帰版でも通る')
  assert.equal(regFn(49, 0), 5, 'discount=0 の単体テストは回帰版でも通る')
  assert.equal(regFn(60, 20), 0, '回帰版は値引き後 40 ドルなのに送料無料 0 を返してしまう')

  // 2. fm-run の証明検査が失敗（停止）したとき、loom 最終報告は unverified で proved へ混入させず CI 案内も出さない
  const s = setup(t)
  writeFmRun(s.state, 'run-regressed', {
    targetPath: regPath,
    status: '停止',
    assurance_level: 'unverified',
    proved: ['回帰版なので proved に載せてはいけない'],
    ci_command: 'formal-method-core run-checks --adapter lemmascript',
  })
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.assurance_level, 'unverified')
  assert.deepEqual(end.report.report_quadrants.proved, [])
  assert.ok(end.report.report_quadrants.tested.some((x) => x.includes('単体テスト')))
  assert.ok(end.report.report_quadrants.out_of_scope.includes('画面描画・通貨換算レート取得'))
  assert.equal(end.report.disclosures.some((x) => x.includes('run-checks --adapter lemmascript')), false)
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
})

test('P6 修正・再証明後: 修正版（checkout_fixed.ts）で 4 区分報告・independently_reviewed_proof・CI 組み込み案内が status.json に揃う', (t) => {
  const fixedPath = path.join(FIXTURES, 'typescript/checkout_fixed.ts')
  const fixedFn = evalTsCheckout(fixedPath)
  assert.equal(fixedFn(50, 0), 0)
  assert.equal(fixedFn(60, 20), 5, '値引き後 40 ドルなので送料 5 ドル')
  assert.equal(fixedFn(70, 20), 0, '値引き後 50 ドルなので送料無料')

  const s = setup(t)
  writeFmRun(s.state, 'run-fixed', {
    targetPath: fixedPath,
    status: '完了',
    assurance_level: 'independently_reviewed_proof',
    proved: ['値引き後金額（subtotal - discount）が 50 ドル以上で送料無料、50 ドル未満で送料 5 ドル'],
    ci_command: 'formal-method-core run-checks --adapter lemmascript',
  })
  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.assurance_level, 'independently_reviewed_proof')
  assert.deepEqual(end.report.report_quadrants.proved, ['run-fixed: p1'])
  assert.ok(end.report.report_quadrants.assumptions.includes('discount <= subtotal（事前条件）'))
  assert.ok(end.report.report_quadrants.out_of_scope.includes('画面描画・通貨換算レート取得'))
  assert.ok(end.report.disclosures.some((x) => x.includes('formal-method-core run-checks --adapter lemmascript')))
  const st = readContract(s.state, KIND.LOOM_STATUS)
  assert.deepEqual(st.report, end.report)
  assert.deepEqual(check(LOOM_STATUS_SCHEMA, st), [])
})

test('P6 証明後の回帰検知: 証明完了後に対象ファイルを回帰版へ書き換えると unverified に落ち proved・CI 案内を無効化する', (t) => {
  const s = setup(t)
  const workingFile = path.join(s.repo, 'checkout.ts')
  writeFileSync(workingFile, readFileSync(path.join(FIXTURES, 'typescript/checkout_fixed.ts'), 'utf8'))
  writeFmRun(s.state, 'run-stale', {
    targetPath: workingFile,
    status: '完了',
    assurance_level: 'independently_reviewed_proof',
    proved: ['古い証明は対象変更後に無効化されるべき'],
    ci_command: 'formal-method-core run-checks --adapter lemmascript',
  })
  // 証明後に意図的な回帰を混入する
  writeFileSync(workingFile, readFileSync(path.join(FIXTURES, 'typescript/checkout_regressed.ts'), 'utf8'))

  const end = driveToStop(s)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  assert.equal(end.report.assurance_level, 'unverified')
  assert.deepEqual(end.report.report_quadrants.proved, [])
  assert.equal(end.report.disclosures.some((x) => x.includes('run-checks --adapter lemmascript')), false)
  assert.ok(end.report.disclosures.some((x) => x.includes('fm-run run-stale の結果を使わない')))
})
