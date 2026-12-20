// audit-core.mjs の単体テスト: 単位分割・checkFileResult（根拠の 5 段階と主張の種類）・staticFacts・board の意図生成順序。
import test from 'node:test'
import assert from 'node:assert/strict'
import { C, STANDARD_LENSES, board, checkFileResult, evidenceProblems, newLedger, splitAssets, staticFacts } from './audit-core.mjs'
import { validGoalContract } from './test-harness.mjs'

test('splitAssets: 500KB 以下は 1 単位、超える Markdown は code fence 内の # を無視して見出しで分割する', () => {
  const small = splitAssets('a.md', '# 見出し\n\n本文の行。\n')
  assert.equal(small.length, 1)
  assert.equal(small[0].id, 'a.md')

  const md = [
    '# 第 1 章',
    '```md',
    '# fence の中の偽見出し',
    '```',
    '本文 A '.repeat(20),
    '# 第 2 章',
    '本文 B '.repeat(20),
  ].join('\n')
  const parts = splitAssets('big.md', md, 200)
  assert.ok(parts.length >= 2)
  assert.ok(parts.every((p) => !p.id.includes('fence')))
})

test('splitAssets: 大きい JS ファイルはトップレベル宣言の境目で分割する', () => {
  const js = [
    '// 関数 alpha',
    `export function alpha() { return '${'a'.repeat(120)}' }`,
    '// 関数 beta',
    `export function beta() { return '${'b'.repeat(120)}' }`,
  ].join('\n')
  const parts = splitAssets('mod.mjs', js, 180)
  assert.equal(parts.length, 2)
  assert.equal(parts[0].id, 'mod.mjs#alpha')
  assert.equal(parts[1].id, 'mod.mjs#beta')
})

test('evidenceProblems と checkFileResult: 根拠の段 1〜3 を受理し 4・5 を拒否、主張の種類 doc_mismatch / behavior を照合する', () => {
  const unitText = 'エラー時に終了状態 2 を返す仕様である。\n実装は終了状態 1 を返している。\n'
  const lenses = STANDARD_LENSES
  const obligationIds = ['G1', 'AC1']
  const base = {
    seen: [{ lens: 'S1', answer: 'found', quote: 'エラー時に終了状態 2 を返す仕様である。' }],
    findings: [{
      lens: 'S1',
      claim: '終了状態が仕様と食い違う',
      quote: '実装は終了状態 1 を返している。',
      obligation: 'AC1',
      confidence: 'high',
      severity: 'HIGH',
      layer: 'impl',
      claim_kind: 'behavior',
      evidence_level: 2,
    }],
    references: [],
    guarantees: [],
    premises: [],
  }
  assert.deepEqual(checkFileResult(base, { unitText, lenses, obligationIds }), [])

  // evidence_level 3 は受理
  const lv3 = structuredClone(base)
  lv3.findings[0].evidence_level = 3
  lv3.findings[0].claim_kind = 'doc_mismatch'
  assert.deepEqual(checkFileResult(lv3, { unitText, lenses, obligationIds }), [])

  // evidence_level 4 と 5 は audit では拒否（実行しないため）
  for (const badLv of [4, 5, 0, '2']) {
    const x = structuredClone(base)
    x.findings[0].evidence_level = badLv
    const ps = checkFileResult(x, { unitText, lenses, obligationIds })
    assert.ok(ps.some((p) => p.includes('evidence_level')), `badLv=${badLv}: ${ps}`)
  }

  // claim_kind が閉集合の外なら拒否
  const badKind = structuredClone(base)
  badKind.findings[0].claim_kind = 'unknown'
  assert.ok(checkFileResult(badKind, { unitText, lenses, obligationIds }).some((p) => p.includes('claim_kind')))

  // allowExec: true なら 4・5 も受理（将来の verify 連携向け）
  assert.deepEqual(evidenceProblems({ claim_kind: 'behavior', evidence_level: 4 }, 'f', { allowExec: true }), [])
  assert.deepEqual(evidenceProblems({ claim_kind: 'behavior', evidence_level: 5 }, 'f', { allowExec: true }), [])
})

test('staticFacts: --link の範囲参照を展開し、存在しない ID を doc_mismatch / evidence_level 2 の事実にする', () => {
  const L = newLedger({
    goalContract: validGoalContract(),
    targets: ['/repo/a.md'],
    repo: '/repo',
    roles: { planner: { model: 'm', effort: 'e' }, unit_verifier: { model: 'm', effort: 'e' }, full_reviewer: { model: 'm', effort: 'e' }, file_reader: { model: 'm', effort: 'e' } },
    link: 'U\\d+',
  })
  L.assets['a.md'] = { id: 'a.md', path: 'a.md', file: '/snap/a.txt', start: 1, end: 2, hash: 'h1', bytes: 30, context: false, state: 'seen' }
  const text = '定義: U1 と U3。\n参照: U1〜U3 を満たす。'
  const fs = staticFacts(L, () => text)
  assert.equal(fs.length, 1)
  assert.match(fs[0].claim, /U2/)
  assert.equal(fs[0].claim_kind, 'doc_mismatch')
  assert.equal(fs[0].evidence_level, 2)

  // #7: 捕獲グループ・名前つきグループを含む --link でも SyntaxError や展開漏れが起きない
  for (const link of ['(U|R)\\d+', '(?<id>U\\d+)']) {
    const L2 = newLedger({
      goalContract: validGoalContract(),
      targets: ['/repo/a.md'],
      repo: '/repo',
      roles: { planner: { model: 'm', effort: 'e' }, unit_verifier: { model: 'm', effort: 'e' }, full_reviewer: { model: 'm', effort: 'e' }, file_reader: { model: 'm', effort: 'e' } },
      link,
    })
    L2.assets['a.md'] = { id: 'a.md', path: 'a.md', file: '/snap/a.txt', start: 1, end: 2, hash: 'h1', bytes: 30, context: false, state: 'seen' }
    const fs2 = staticFacts(L2, () => text)
    assert.equal(fs2.length, 1, `link=${link}`)
    assert.match(fs2[0].claim, /U2/)
  }
})

test('board: 名寄せ（alias）が開いている間は、その主語の subject・premise 意図を作らない', () => {
  const L = newLedger({
    goalContract: validGoalContract(),
    targets: ['/repo/a.md', '/repo/b.md'],
    repo: '/repo',
    roles: { planner: { model: 'm', effort: 'e' }, unit_verifier: { model: 'm', effort: 'e' }, full_reviewer: { model: 'm', effort: 'e' }, file_reader: { model: 'm', effort: 'e' } },
  })
  L.assets['a.md'] = { id: 'a.md', path: 'a.md', file: '/snap/a.txt', start: 1, end: 1, hash: 'h1', bytes: 20, context: false, state: 'seen', read: { id: 'R1', cycle: 1, hash: 'h1', lens_version: 'lv' } }
  L.assets['b.md'] = { id: 'b.md', path: 'b.md', file: '/snap/b.txt', start: 1, end: 1, hash: 'h2', bytes: 20, context: false, state: 'seen', read: { id: 'R2', cycle: 1, hash: 'h2', lens_version: 'lv' } }
  L.facts.push(
    { id: 'Fg1', type: 'guarantee', origin: 'file', unit: 'a.md', path: 'a.md', read: 'R1', subject: 'token', quote: 'token を発行する' },
    { id: 'Fp1', type: 'premise', origin: 'file', unit: 'b.md', path: 'b.md', read: 'R2', subject: 'auth token', quote: 'auth token を受け取る' },
  )
  const b1 = board(L)
  assert.ok(b1.intents.some((i) => i.kind === 'alias' && i.state === 'open'))
  assert.ok(!b1.intents.some((i) => i.kind === 'subject' || i.kind === 'premise'))

  // alias が yes で閉じると subject と premise が開く
  const aliasIt = b1.intents.find((i) => i.kind === 'alias')
  L.facts.push({ id: 'Fj1', type: 'judgment', origin: 'probe', phase: 1, cycle: 1, intent: aliasIt.id, key: aliasIt.key, verdict: 'yes', quote: 'token' })
  const b2 = board(L)
  assert.ok(b2.intents.some((i) => i.kind === 'subject' && i.state === 'open'))
  assert.ok(b2.intents.some((i) => i.kind === 'premise' && i.state === 'open'))
})

test('C.checkGroups: 全ての確定指摘 key がちょうど 1 回ずつ入ることを照らす', () => {
  assert.deepEqual(C.checkGroups({ groups: [{ id: '1', root_cause: '設計漏れ', layer: 'design', keys: ['F1', 'F2'] }], unassigned: [] }, ['F1', 'F2']), [])
  assert.ok(C.checkGroups({ groups: [{ id: '1', root_cause: '設計漏れ', layer: 'design', keys: ['F1'] }], unassigned: [] }, ['F1', 'F2']).length > 0)
})
