// 仕様の ID を受け持つ run（init --spec。loom-playbook の変わるもの 17）: 単位の covers は仕様の ID、ケースはテストの設計へ移る。
// 旧 mode（--spec 無し）の振る舞いは flow.test.mjs が固定する。
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { KIND, readContract } from '../../ledger/scripts/api.mjs'
import { cli, defaultArch, defaultSpec, putFile, setup, tmp } from './test-harness.mjs'
import { specIdsOf } from '../../ledger/scripts/api.mjs'
import { designSpecFindings } from './design-core.mjs'

const SPEC = [
  '# 認証の仕様',
  '',
  '- SP-AUTH-1 [状態遷移] 不正なトークンでは終了状態 2 を返す',
  '- SP-AUTH-2 有効なトークンでは終了状態 0 を返す',
  '本文の途中の参照 SP-AUTH-9 は宣言でない',
  '## SP-CLI-1 入口は引数を 1 つだけ受ける',
  '',
].join('\n')

const specArch = (covers) => (inputs) => {
  const a = defaultArch(inputs)
  a.units[0].covers = covers[0]
  a.units[1].covers = covers[1]
  return a
}
const specNoCases = (inputs) => ({ ...defaultSpec(inputs), partitions: [], cases: [] })

function specSetup(t) {
  const s0 = setup(t, { init: false })
  const spec = putFile(s0.d, 'spec/auth.md', SPEC)
  const r = cli(...s0.initArgv, '--spec', spec)
  return { ...s0, r, spec }
}

test('specIdsOf: 行頭・箇条書き・見出しの直後の ID だけを宣言として読み、重複を 1 つにする', (t) => {
  const d = tmp(t)
  const a = putFile(d, 'a.md', SPEC)
  const b = putFile(d, 'b.md', '- SP-AUTH-1 重複\n- sp-x-1 小文字は ID でない\n* RF-10: 区切りのコロン\n')
  const ids = specIdsOf([a, b])
  assert.deepEqual(ids.map((x) => x.id), ['SP-AUTH-1', 'SP-AUTH-2', 'SP-CLI-1', 'RF-10'])
  assert.deepEqual({ path: ids[0].path, line: ids[0].line }, { path: a, line: 3 })
})

test('specIdsOf: draft の仕様の形（#### 見出しの項目）から項目の ID だけを読み、本文の行頭の要求 ID・表・コードフェンスを読まない', (t) => {
  const fixture = new URL('../../prd-spec/tests/fixtures/workspace/specifications-auth.md', import.meta.url).pathname
  assert.deepEqual(specIdsOf([fixture]).map((x) => x.id), ['SP-AUTH-001', 'SP-AUTH-002'])
  const d = tmp(t)
  const f = putFile(d, 'f.md', 'PR-X-1 を実現する。\n```\n- SP-IN-1 フェンスの中\n```\nSP-MARK-1 [不変条件] 印付きの行頭\n| SP-T-1 | 表 |\n')
  assert.deepEqual(specIdsOf([f]).map((x) => x.id), ['SP-MARK-1'])
})

test('init --spec: 宣言行の無い仕様は拒む', (t) => {
  const s0 = setup(t, { init: false })
  const spec = putFile(s0.d, 'spec/empty.md', '# 見出しだけ\n本文\n')
  const r = cli(...s0.initArgv, '--spec', spec)
  assert.equal(r.code, 2)
  assert.match(r.error, /仕様の ID の宣言行が無い/)
})

test('通し（仕様の run）: covers は仕様の ID から選び、詳細設計はケースを持たずに complete になる', async (t) => {
  const s = specSetup(t)
  assert.equal(s.r.code, 0, s.r.error)
  assert.deepEqual(s.r.spec_ids, ['SP-AUTH-1', 'SP-AUTH-2', 'SP-CLI-1'])
  const seen = { arch: null, spec: [] }
  const r = await s.drive({
    arch: ({ inputs }) => {
      seen.arch = inputs
      return specArch([['SP-AUTH-1', 'SP-AUTH-2'], ['SP-CLI-1']])(inputs)
    },
    spec: ({ inputs }) => { seen.spec.push(inputs.cases_in_test); seen.specInputs = (seen.specInputs || []).concat([inputs]); return specNoCases(inputs) },
  })
  assert.equal(r.stop.stop, 'complete', JSON.stringify(r.stop))
  // --spec だけで（--input に重ねずに）仕様の本文の path が architect と unit_designer に渡り、前提にも入る。
  const specAbs = path.resolve(s.spec)
  assert.ok(seen.arch.input_paths.includes(specAbs), JSON.stringify(seen.arch.input_paths))
  for (const q of seen.specInputs) {
    assert.ok(q.input_paths.includes(specAbs), JSON.stringify(q.input_paths))
    assert.ok(q.premise_paths.includes(specAbs), JSON.stringify(q.premise_paths))
  }
  assert.equal(readFileSync(seen.arch.input_paths.find((p) => p === specAbs), 'utf8'), SPEC)
  // goal の基準（AC1・D1）は covers の選択肢に入らない（kind が invariant・repro の基準だけが残る）。
  assert.deepEqual(seen.arch.cover_ids, ['SP-AUTH-1', 'SP-AUTH-2', 'SP-CLI-1'])
  assert.deepEqual(seen.arch.spec_ids, ['SP-AUTH-1', 'SP-AUTH-2', 'SP-CLI-1'])
  assert.deepEqual(seen.spec, [true, true])
  const d = readContract(s.state, KIND.DESIGN)
  assert.deepEqual(d.units.map((u) => u.covers), [['SP-AUTH-1', 'SP-AUTH-2'], ['SP-CLI-1']])
  // 設計書にケースの表が出ない（ケースはテストの設計が持つ）。
  assert.doesNotMatch(s.readDoc('U1.md'), /\*\*ケース\*\*/)

  const out = path.join(s.d, 'design_spec.json')
  const c = cli('check-spec', '--state', s.state, '--out', out)
  assert.equal(c.code, 0, c.error)
  assert.deepEqual(c.findings, [])
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), [])
})

test('仕様の run: goal の基準を covers に置き仕様の ID の受け皿を欠く方式設計と、ケースを持つ詳細設計を拒む', async (t) => {
  const s = specSetup(t)
  const log = []
  let archTry = 0
  let specTry = 0
  const r = await s.drive({
    arch: ({ inputs }) => specArch(archTry++ === 0 ? [['SP-AUTH-1', 'AC1'], ['SP-CLI-1']] : [['SP-AUTH-1', 'SP-AUTH-2'], ['SP-CLI-1']])(inputs),
    spec: ({ inputs }) => (specTry++ === 0 ? defaultSpec(inputs) : specNoCases(inputs)),
  }, { maxSteps: 20, log })
  const problems = log.flatMap((e) => e.submits).flatMap((x) => x.problems || [])
  assert.equal(r.stop.stop, 'complete', JSON.stringify([r.stop, problems]))
  assert.ok(problems.includes('U1: 実在しない基準・制約: AC1'), problems.join(' / '))
  assert.ok(problems.includes('基準・制約 SP-AUTH-2 の受け皿の単位が無い'), problems.join(' / '))
  assert.ok(problems.includes('cases と partitions は空にする（この run ではケースをテストの設計が持つ）'), problems.join(' / '))
})

test('check-spec: 受け持ちの無い仕様の ID と、仕様に無い covers を全て指摘にする（層は design）', (t) => {
  const d = tmp(t)
  const spec = putFile(d, 'spec.md', SPEC)
  const ids = specIdsOf([spec])
  const f = designSpecFindings({ units: [{ id: 'U1', covers: ['SP-AUTH-1', 'SP-OLD-3'] }, { id: 'U2', covers: ['AC1'] }] }, ids)
  assert.deepEqual(f.map((x) => x.claim), [
    '仕様の ID SP-AUTH-2 を受け持つ単位が無い',
    '仕様の ID SP-CLI-1 を受け持つ単位が無い',
    'U1 の covers の SP-OLD-3 が仕様に無い',
  ])
  assert.deepEqual(f.map((x) => x.id), ['F1', 'F2', 'F3'])
  assert.ok(f.every((x) => x.layer === 'design' && x.severity === 'block'))
  assert.deepEqual({ path: f[0].path, quote: f[0].quote }, { path: spec, quote: '- SP-AUTH-2 有効なトークンでは終了状態 0 を返す' })
})

test('check-spec: 旧 mode の run（--spec 無し）で仕様を渡さなければ拒む', async (t) => {
  const s = setup(t)
  const r = await s.drive({ arch: ({ inputs }) => defaultArch(inputs), spec: ({ inputs }) => defaultSpec(inputs) })
  assert.equal(r.stop.stop, 'complete')
  const c = cli('check-spec', '--state', s.state)
  assert.equal(c.code, 2)
  assert.match(c.error, /仕様の ID が無い/)
})
