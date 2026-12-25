// 照合の関数（goal-run.js の <checks> 区間の <goalmap> を goal-core.mjs が読み込んだ C）のテスト（references/design.md「テストの置き場」「同じ入力で同じ結果になることの照らし方」）。
// 移設元のケースの入力と期待を値で写す。各テストの名前の頭の [file:line] が移設元。
import test from 'node:test'
import assert from 'node:assert/strict'
import { C } from './goal-core.mjs'

const REQUEST = '値を計算する関数を作り、使い方を書いてほしい'
const DECISIONS = '- 入力が 1 なら 2 を返す\n- 依存を足さない\n'
const GOAL = `- G1: 値を計算する関数と、その使い方の文書 〔request: ${REQUEST}〕\n`

test('[tests/coverage-build-goalmap.test.mjs:110] citeProblem: 12 字未満の引用は、引用元の 1 件の全体を引くときだけ受け付ける', () => {
  const request = '値を計算する関数を作り、使い方を書いてほしい\n短い依頼の行'
  const decisions = '- Q1 への利用者の回答: 実装レビューの前だけ\n- 入力が 1 なら 2 を返す'
  const s = C.citeSources({ request, decisions })
  const q = (source, quote) => C.citeProblem({ source, quote }, s)
  assert.equal(q('decisions', 'Q1 への利用者の回答: 実装レビューの前だけ'), null, '決定の記録の短い行は、行の全体なら受け付ける（行頭の「- 」は除く）')
  assert.match(q('decisions', '実装レビューの前だけ'), /字未満/, '行の一部の短い引用は拒否する')
  assert.equal(q('decisions', '入力が 1 なら 2 を返す'), null, '12 字以上なら行の一部でも受け付ける')
  assert.equal(q('request', '短い依頼の行'), null, '依頼文の空でない 1 行の全体は受け付ける')
  assert.match(q('request', '短い依頼'), /字未満/, '依頼文の行の一部の短い引用は拒否する')
  assert.match(q('decisions', 'この文は無い引用の文です'), /逐語で無い/)
})

test('[coverage-build/scripts/build.test.mjs:388] checkGoalMap: 依頼文の空でない 1 行の全体は短くても引ける。行の一部・行をまたぐ短い引用は引けない', () => {
  const src = C.citeSources({ request: '値を計算する関数を作り、使い方を書いてほしい。\n\n  直してやり直す  \nなお依存は足さない\n' })
  const q = (quote) => C.checkGoalMap({ outcomes: [{ outcome: '成果', quotes: [{ source: 'request', quote }], items: ['G1'] }] }, ['G1'], src)
  assert.deepEqual(q('直してやり直す'), [], '前後の空白を除いた 1 行の全体')
  assert.deepEqual(q('なお依存は足さない'), [])
  assert.match(q('直して')[0], /字未満/, '行の一部は短いと拒否する')
  assert.match(q('直してやり直す なお')[0], /字未満|逐語/, '行をまたぐ短い引用は拒否する')
})

test('[coverage-build/scripts/build.test.mjs:320] checkGoalMap: 偽の引用と実在しない項目の id を問題にする', () => {
  const src = C.citeSources({ request: REQUEST, decisions: DECISIONS })
  const fake = C.checkGoalMap({ outcomes: [{ outcome: '架空の成果', quotes: [{ source: 'request', quote: '依頼文に無い架空の成果を求める一文' }], items: [] }] }, ['G1', 'AC1', 'D1'], src)
  assert.ok(fake.some((p) => /逐語で無い/.test(p)), JSON.stringify(fake))
  const bad = C.checkGoalMap({ outcomes: [{ outcome: '関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G9'] }] }, ['G1', 'AC1', 'D1'], src)
  assert.deepEqual(bad, ['outcomes[0]: 実在しない項目の id: G9'])
  assert.deepEqual(C.checkGoalMap(null, ['G1'], src), ['返り値が無い'])
  assert.deepEqual(C.checkGoalMap({ outcomes: [] }, ['G1'], src), ['成果が 0 件（依頼文と決定の記録と仕様から、求められている成果を全て挙げる）'])
})

test('[coverage-build/scripts/build.test.mjs:307] goalGaps: どの項目にも受け止められていない成果を、成果と引用で返す', () => {
  const rep = { outcomes: [
    { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
    { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] },
  ] }
  assert.deepEqual(C.checkGoalMap(rep, ['G1', 'AC1', 'D1'], C.citeSources({ request: REQUEST, decisions: DECISIONS })), [])
  assert.deepEqual(C.goalGaps(rep), [{ outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }] }])
})

test('[coverage-build/scripts/goal-spec.test.mjs:79] goalGaps: 仕様の行を引く成果も、受け止める項目が無ければ返す', () => {
  const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
  const rep = { outcomes: [
    { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
    { outcome: '負の数は 0', quotes: [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }], items: ['AC2'] },
    { outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }], items: [] },
  ] }
  assert.deepEqual(C.checkGoalMap(rep, ['G1', 'AC1', 'AC2', 'AC3', 'D1'], C.citeSources({ request: REQUEST, decisions: DECISIONS, spec: SPEC })), [])
  assert.deepEqual(C.goalGaps(rep), [{ outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }] }])
})

test('[coverage-build/scripts/build.test.mjs:285] readGoalFiles: 引用の無い項目・依頼文と決定の記録に無い引用・閉じた集合の外の引用元・「- 」で始まらない行を拒む', () => {
  const cases = [
    ['no-cite', '- G1: 値を計算する関数と、その使い方の文書\n', /G1: 引用が無い/],
    ['fake', '- G1: 値を計算する関数と、その使い方の文書 〔request: 依頼文のどこにも無い架空の一文である〕\n', /request に逐語で無い/],
    ['bad-src', '- G1: 値を計算する関数 〔memo: 値を計算する関数を作り、使い方を書いてほしい〕\n', /引用元が/],
    ['prose', '値を計算する関数と、その使い方の文書\n', /「- 」で始まらない/],
  ]
  for (const [s, goal, re] of cases) {
    const r = C.readGoalFiles({ goal, request: REQUEST, decisions: DECISIONS })
    assert.match(JSON.stringify(r.problems), re, s)
  }
  const nodec = C.readGoalFiles({ goal: GOAL, constraints: '- D1: 依存を足さない 〔decisions: 依存を足さない〕\n', request: REQUEST })
  assert.match(JSON.stringify(nodec.problems), /D1: 引用元が/, '決定の記録を渡さずに decisions を引けない')
})

test('[coverage-build/scripts/goal-spec.test.mjs:25・33・41] readGoalFiles: 〔spec: …〕は仕様を渡したときだけ引け、仕様の 1 行の全体（「- 」と ID を除く）なら短くても引ける', () => {
  const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
  const CRITERIA = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 入力が負の数なら 0 を返す 〔spec: 入力が負の数なら 0 を返す〕\n- AC3: 結果は整数 〔spec: 結果は整数で返す〕\n'
  const ok = C.readGoalFiles({ goal: GOAL, criteria: CRITERIA, request: REQUEST, decisions: DECISIONS, spec: SPEC })
  assert.deepEqual(ok.problems, [])
  assert.deepEqual(ok.criteria.find((c) => c.id === 'AC2').cites, [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }])
  const spec2 = '# 仕様\n\n- RS-004: 結果は整数で返す\n- sp-auth-1: 負なら 0 を返す\n'
  const c2 = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 整数 〔spec: 結果は整数で返す〕\n- AC3: 負なら 0 〔spec: 負なら 0 を返す〕\n'
  const r2 = C.readGoalFiles({ goal: GOAL, criteria: c2, request: REQUEST, decisions: DECISIONS, spec: spec2 })
  assert.deepEqual(r2.problems, [])
  assert.deepEqual(r2.criteria.slice(1).map((c) => c.cites), [[{ source: 'spec', quote: '結果は整数で返す' }], [{ source: 'spec', quote: '負なら 0 を返す' }]])
  const noSpec = C.readGoalFiles({ goal: GOAL, criteria: CRITERIA, request: REQUEST, decisions: DECISIONS })
  assert.match(JSON.stringify(noSpec.problems), /AC2: 引用元が request・decisions のどれでもない: spec（spec は --spec で仕様を渡したときだけ引ける）/)
  for (const [s, criteria, re] of [
    ['fake', '- AC2: 負の数 〔spec: 仕様のどこにも無い架空の一文である〕\n', /AC2: 引用が spec に逐語で無い/],
    ['short', '- AC2: 負の数 〔spec: 負の数なら 0〕\n', /AC2: 引用が 12 字未満/],
  ]) assert.match(JSON.stringify(C.readGoalFiles({ goal: GOAL, criteria, request: REQUEST, decisions: DECISIONS, spec: SPEC }).problems), re, s)
})

test('readGoalFiles: 照合済みの印の第 2 引数を持たず、渡しても常に引用を照らす（design.md「照合の正本と写し」）', () => {
  const goal = '- G1: 値を計算する関数と、その使い方の文書\n'
  const plain = C.readGoalFiles({ goal, request: REQUEST })
  const withArg = C.readGoalFiles({ goal, request: REQUEST }, { checkedBy: 'coverage-build' })
  assert.match(JSON.stringify(plain.problems), /G1: 引用が無い/)
  assert.deepEqual(withArg, plain)
})

test('引用の規則の値: CITE_MIN は 12 で、CITE_RULE は CITE_MIN から字数を作る', () => {
  assert.equal(C.CITE_MIN, 12)
  assert.match(C.CITE_RULE, /12 字以上/)
  assert.match(C.CITE_RULE, /決定の記録の 1 行/)
  assert.match(C.CITE_RULE, /まとまり 1 つの全体も 1 件/)
})

// ---------------- 受け入れ基準の欄（design.md「受け入れ基準の種類」の「書き方と照合の置き場」「負例のテスト」の goalmap.test.mjs の行） ----------------
// 欄の行: 行頭の半角空白 2 字以上・「- 」・英小文字だけの欄の名前・半角の : か全角の ：・空でない値・行末の引用。基準の行か別の欄の行の直後に置く。
// <goalmap> は欄の名前を知らないので、ここでは名前の閉集合や種類を照らさない（goal-core.mjs の側。cli.test.mjs で照らす）。

const K_REQUEST = `${REQUEST}\n入力が 1 のとき 0 が返ってくる不具合がある\n計算は 200 ms 以内に終えてほしい`
const AC1 = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕'
const SYMPTOM_QUOTE = '入力が 1 のとき 0 が返ってくる不具合がある'
const FAIL_QUOTE = '計算は 200 ms 以内に終えてほしい'
const readK = (over) => C.readGoalFiles({ goal: GOAL, request: K_REQUEST, decisions: DECISIONS, ...over })

test('readGoalFiles: 欄の行は直前の基準の fields に { name, text, cites } で付く（半角の : と全角の ：、下げが半角空白 2 字と 4 字、欄の行の直後の欄の行）', () => {
  const cases = [
    ['半角の :・下げ 2 字', `${AC1}\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n`, [{ name: 'symptom', text: '入力が 1 のとき 0 を返す', cites: [{ source: 'request', quote: SYMPTOM_QUOTE }] }]],
    ['全角の ：・下げ 2 字', `${AC1}\n  - symptom：入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n`, [{ name: 'symptom', text: '入力が 1 のとき 0 を返す', cites: [{ source: 'request', quote: SYMPTOM_QUOTE }] }]],
    ['半角の :・下げ 4 字', `${AC1}\n    - fail: > 200 ms 〔request: ${FAIL_QUOTE}〕\n`, [{ name: 'fail', text: '> 200 ms', cites: [{ source: 'request', quote: FAIL_QUOTE }] }]],
    ['欄の行の直後の欄の行', `${AC1}\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n  - fail: > 200 ms 〔request: ${FAIL_QUOTE}〕\n`, [
      { name: 'symptom', text: '入力が 1 のとき 0 を返す', cites: [{ source: 'request', quote: SYMPTOM_QUOTE }] },
      { name: 'fail', text: '> 200 ms', cites: [{ source: 'request', quote: FAIL_QUOTE }] },
    ]],
  ]
  for (const [what, criteria, fields] of cases) {
    const r = readK({ criteria })
    assert.deepEqual(r.problems, [], `${what}: ${JSON.stringify(r.problems)}`)
    assert.equal(r.criteria.length, 1, `${what}: 欄の行は項目にならない`)
    assert.equal(r.criteria[0].id, 'AC1', what)
    assert.equal(r.criteria[0].text, '入力が 1 なら 2 を返す', `${what}: 基準の本文は欄を含まない`)
    assert.deepEqual(r.criteria[0].fields, fields, what)
  }
  const two = readK({ criteria: `${AC1}\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n- AC2: 計算を速くする 〔request: ${FAIL_QUOTE}〕\n  - fail: > 200 ms 〔request: ${FAIL_QUOTE}〕\n` })
  assert.deepEqual(two.problems, [])
  assert.deepEqual(two.criteria.map((c) => [c.id, c.fields.map((f) => f.name)]), [['AC1', ['symptom']], ['AC2', ['fail']]], '欄はそれぞれ直前の基準に付く')
})

test('readGoalFiles: 付けられない欄・形の崩れた欄・引用の照合を通らない欄は problems', () => {
  const sym = (line) => `${AC1}\n${line}\n`
  const cases = [
    ['項目より前の欄', { criteria: `  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n${AC1}\n` }],
    ['目標の欄', { goal: `${GOAL}  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n` }],
    ['制約の欄', { criteria: `${AC1}\n`, constraints: `- D1: 依存を足さない 〔decisions: 依存を足さない〕\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n` }],
    ['決定の記録の欄', { criteria: `${AC1}\n`, decisions: `${DECISIONS}  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n` }],
    ['基準の行との間に空行', { criteria: `${AC1}\n\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n` }],
    ['基準の行との間に見出し', { criteria: `${AC1}\n## 欄\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n` }],
    ['値が空の欄', { criteria: sym(`  - symptom: 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['下げが 1 字', { criteria: sym(` - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['下げがタブ', { criteria: sym(`\t- symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['欄の名前に大文字', { criteria: sym(`  - Symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['欄の名前に数字', { criteria: sym(`  - symptom2: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['欄の名前に _', { criteria: sym(`  - sym_ptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['欄の名前が日本語', { criteria: sym(`  - 症状: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕`) }],
    ['引用の無い欄', { criteria: sym('  - symptom: 入力が 1 のとき 0 を返す') }],
    ['逐語でない引用の欄', { criteria: sym('  - symptom: 入力が 1 のとき 0 を返す 〔request: 依頼文のどこにも無い架空の症状の一文〕') }],
    ['CITE_MIN 未満の引用の欄', { criteria: sym('  - symptom: 入力が 1 のとき 0 を返す 〔request: 0 が返ってくる〕') }],
  ]
  for (const [what, over] of cases) {
    const r = readK(over)
    assert.ok(Array.isArray(r.problems) && r.problems.length > 0, `${what}: problems が空: ${JSON.stringify(r)}`)
  }
})
