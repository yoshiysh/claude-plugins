// create の prd・spec の段を、手 1 から合格まで本物の triage・flow・settle・draft・loom の CLI と固定の応答で流す。
// 期待値は設計から導く: 手 2 の対象は段の設計の契約だけで生成物へ落ちない。次の段が同じ置き場の契約を上書きしても合格した段は古くならず、
// 段が開いている間の契約の変化では手 2 を流し直す。場合の照合は手 2 では decisions.json の各決定の value だけを行に分けて読む。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { findingsFile, readFindings, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { DOC_KEYS, designFilesOf } from './helpers/doc-design.mjs'
import { putDraft, runDesign, runDraft, runTriage } from './helpers/doc-stage-cli.mjs'
import { completeHand, handArgs, run, setup } from './helpers/loom-run.mjs'

const ok = (r) => { assert.equal(r.code, 0, JSON.stringify(r)); return r.output }
const next = (s) => ok(run(['next', '--state', s.state]))

// ---------------- 場合の fixture ----------------

const REQUEST = '機能 A を実装する。RS-1 は "login" を押せば画面を出す。鍵が無ければ拒む。\n'
const CASES = {
  cases: [
    { id: 'C-1', item: 'C', when: '"login" を押せば', then: '画面を出す', grounds: ['RS-1'], source: 'RS-1 は "login" を押せば画面を出す。' },
    { id: 'C-2', item: 'C', when: '鍵が無ければ', then: '拒む', grounds: [], source: '鍵が無ければ拒む。' },
  ],
  excluded: [{ source: '機能 A を実装する。', reason: '題目で、条件と結果の組を持たない' }],
}
const ROWS = ['C-1: "login" を押せば → 画面を出す（根拠 RS-1）', 'C-2: 鍵が無ければ → 拒む']

// ---------------- 通し ----------------

const DOCS = {
  prd: {
    md: '# 認証の要求\n\n## 要求一覧\n\n#### PR-AUTH-001 ログイン\n\nシステムは利用者を認証しなければならない。\n',
    meta: { tbd: [], trace: [{ item_id: 'PR-AUTH-001', kind: 'input', quote: '機能 A' }] },
  },
  spec: {
    md: [
      '# 認証の仕様', '', '## 状態', '', '```mermaid', 'stateDiagram-v2', '    [*] --> 待機', '    待機 --> 認証中 : 送信', '    認証中 --> 完了 : 成功',
      '    認証中 --> 待機 : 失敗', '    完了 --> [*]', '```', '', '## 仕様項目', '', '#### SP-AUTH-001 ログイン', '', 'システムは利用者を認証する。', '',
    ].join('\n'),
    meta: { tbd: [], trace: [{ item_id: 'SP-AUTH-001', kind: 'input', quote: '機能 A' }] },
  },
}
const docFile = (s, stage) => path.join(s.repo, 'docs', `${DOC_KEYS[stage]}.md`)
// 段の層の対象（goal の層には、どの手でも goal の契約が載る）。
const targetsOf = (s, h) => h.audit.stage_hand.targets[h.stage].map((f) => path.resolve(s.state, f)).sort()

// 停止まで流し、返った手と、機械の場合の照合の結果を返す。auto なら手 1 を record-hand で確定せず、次の next に任せる。
function drive(s, { rows = [], auto }) {
  const hands = []
  const coverage = []
  for (let i = 0; i < 30; i++) {
    const h = next(s)
    if (h.stop) return { end: h, hands, coverage }
    assert.equal(h.action, 'hand', JSON.stringify(h))
    assert.deepEqual([h.entry, h.round], [1, 1], `段 ${h.stage} が差し戻った: ${JSON.stringify(h.open_findings)}`)
    hands.push(h)
    if (h.hand === 1) {
      // 前の段の文書は、次の段の契約が置き換わる前に保存する（create.md「通し」の 6）。
      if (h.stage === 'spec') putDraft(s)
      runDesign(s, h.stage, { values: ['文書を 1 つにする', ...rows], fixed: h.stage === 'spec' ? { [DOC_KEYS.prd]: docFile(s, 'prd') } : {} })
      if (!auto) ok(run(handArgs(s, h)))
    } else if (h.hand === 3) {
      const { md, meta } = DOCS[h.stage]
      const files = runDraft(s, h.stage, { md: [md, ...rows].join('\n'), meta })
      ok(run([...handArgs(s, h), '--target-files', JSON.stringify(files), '--layer-files', JSON.stringify({ [h.stage]: files })]))
    } else {
      const r = completeHand(s, h)
      if (h.check === 'case_coverage') coverage.push([h.stage, h.hand, r.case_coverage.findings, r.case_coverage.checked])
    }
  }
  return assert.fail('30 手で停止しない')
}

for (const [name, { cases, auto }] of Object.entries({
  '--cases なし・手 1 は next の自動確定': { cases: null, auto: true },
  '--cases あり（条件に " を含む）・手 1 は record-hand': { cases: CASES, auto: false },
})) {
  test(`create の prd・spec が手 1 から complete まで流れる: ${name}`, (t) => {
    const s = setup(t, { expand: false, layers: false, request: REQUEST, cases })
    ok(run(['expand-todo', '--state', s.state, '--skip', 'test:既存を使う', '--skip', 'impl:既存を使う']))
    const { end, hands, coverage } = drive(s, { rows: cases ? ROWS : [], auto })
    assert.equal(end.stop, 'complete', JSON.stringify(end.reasons))
    assert.deepEqual(readTodo(s.state).items.map((i) => [i.stage, i.state]), [['prd', 'passed'], ['spec', 'passed'], ['test', 'skipped'], ['impl', 'skipped']])
    // 手 2 の LLM が照らすのは段の契約だけ。どの手も 1 度で、文書を書いた後に手 2 が返り直さない。
    for (const stage of ['prd', 'spec']) {
      assert.deepEqual(targetsOf(s, hands.find((h) => h.stage === stage && h.hand === 2 && h.method === 'llm')), designFilesOf(s.state, stage).sort())
    }
    const seen = hands.map((h) => `${h.stage}:${h.hand}:${h.subkind}`)
    assert.deepEqual(seen, [...new Set(seen)])
    assert.deepEqual(coverage, [['prd', 2], ['prd', 4], ['spec', 2], ['spec', 4]].map(([stage, hand]) => [stage, hand, 0, cases !== null]))
  })
}

// ---------------- 手 1 の入力 ----------------

// 場合の行の配列で載る。
const CASE_ROWS = CASES.cases.map(({ id, when, then, grounds }) => ({ id, when, then, grounds }))
for (const [stage, skip] of [['prd', 'spec'], ['spec', 'prd']]) {
  test(`${stage} の手 1 の inputs に、--cases で固定した全ての場合が載る`, (t) => {
    const h = next(setup(t, { skips: [skip], request: REQUEST, cases: CASES }))
    assert.deepEqual([h.stage, h.hand], [stage, 1])
    assert.deepEqual(h.inputs.cases, CASE_ROWS)
  })
}
test('prd・spec 以外の段（test）の手 1 の inputs には、--cases があっても cases の欄が無い', (t) => {
  const h = next(setup(t, { skips: ['prd', 'spec'], request: REQUEST, cases: CASES }))
  assert.deepEqual([h.stage, h.hand], ['test', 1])
  assert.ok(!Object.hasOwn(h.inputs, 'cases'), JSON.stringify(h.inputs))
})

// ---------------- 段が開いている間の契約の変化 ----------------

const EDITS = {
  'triage.json': (d) => { d.plan.docs[0].concern += '（変更）' },
  'decisions.json': (d) => { d.decisions[0].value += '（変更）' },
  'resolutions.json': (d) => { d.resolutions_digest = 'changed' },
  'flow.json': (d) => { d.closure += '（変更）' },
}
for (const [stage, skip, files] of [['prd', 'spec', Object.keys(EDITS).slice(0, 3)], ['spec', 'prd', Object.keys(EDITS)]]) {
  for (const name of files) {
    test(`${stage} の段が開いている間に ${name} を書き換えると、手 2 が返り直す`, (t) => {
      const s = setup(t, { skips: [skip] })
      let h = next(s)
      while (h.hand !== 3) { completeHand(s, h); h = next(s) }
      assert.deepEqual([h.stage, h.round], [stage, 1])
      const file = designFilesOf(s.state, stage).find((f) => path.basename(f) === name)
      const data = JSON.parse(readFileSync(file, 'utf8'))
      EDITS[name](data)
      writeFileSync(file, JSON.stringify(data))
      h = next(s)
      assert.deepEqual([h.stage, h.entry, h.round, h.hand], [stage, 1, 1, 2])
    })
  }
}

// ---------------- 過去の決定と場合の照合 ----------------

// 過去の run の stateDir。同じ形の決定（ID も同じ）を triage の CLI で置く。
function pastRun(s, values) {
  const past = { ...s, dir: path.join(s.dir, 'past-out'), state: path.join(s.dir, 'past') }
  const goal = path.join('out', 'goal', 'goal.json')
  mkdirSync(path.join(past.state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(past.state, goal), readFileSync(path.join(s.state, goal)))
  runTriage(past, 'prd', { values })
  return past.state
}
for (const [name, { past, now, expected }] of Object.entries({
  '過去の決定が別の結果でも、今の決定が正しければ指摘 0 件': { past: ['文書を 1 つにする', 'C-1: "login" を押せば → 拒む', ROWS[1]], now: ['文書を 1 つにする', ...ROWS], expected: [] },
  '今の決定に無い場合は、過去の決定に正しい行が在っても欠け': { past: ['文書を 1 つにする', ...ROWS], now: ['文書を 1 つにする', ROWS[0]], expected: ['C-2'] },
  '1 つの決定の value に並んだ場合を行ごとに照らす': { past: [], now: [`文書を 1 つにする\n${ROWS.join('\n')}`], expected: [] },
})) {
  test(`場合の照合（手 2）: ${name}`, (t) => {
    const s = setup(t, { skips: ['spec'], request: REQUEST, cases: CASES })
    const h1 = next(s)
    runDesign(s, 'prd', { values: now, past: past.length ? [pastRun(s, past)] : [] })
    if (past.length) assert.match(readFileSync(designFilesOf(s.state, 'prd')[0], 'utf8'), /C-1/, '過去の決定が triage.json に写っていない')
    ok(run(handArgs(s, h1)))
    // 既存の PRD は照合の対象でない（手 2 は契約だけを読む）ので、正しい行も誤った行も拾わない。
    writeFileSync(s.prd, 'C-1: 誤った行\n')
    const h2 = next(s)
    assert.deepEqual([h2.hand, h2.check], [2, 'case_coverage'])
    completeHand(s, h2)
    const rec = readFindings(s.state).find((r) => r.file === findingsFile({ run: h2.todo_run, entry: 1, round: 1, hand: 2, check: 'case_coverage' }))
    assert.deepEqual(rec.data.findings.map((f) => f.claim.match(/C-\d/)[0]), expected, JSON.stringify(rec.data.findings))
  })
}
