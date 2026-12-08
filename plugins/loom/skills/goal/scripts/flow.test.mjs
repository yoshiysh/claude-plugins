// 流れのテスト（references/design.md「役と波」「次の 1 手」「テストの置き場」の flow）: 本物の goal-run.js を native と同じ注入で流し、
// 偽の照合役が claim・query・submit を CLI で流す。振る舞いは CLI の出力と読み出しの口だけで照らす。名前の頭の [file:line] は写した移設元のケース。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KIND, MAX_ATTEMPTS, readContract } from '../../ledger/scripts/api.mjs'
import { DEFAULT_FILES, REQUEST, claimArgv, cli, fakeAgent, kindsAll, runWorkflow, setup, sourceText, words } from './test-harness.mjs'

const GAP = [
  { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
  { outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }], items: [] },
]
const FAKE = { outcome: '架空の成果', quotes: [{ source: 'request', quote: '依頼文に無い架空の成果を求める一文' }], items: [] }
const BAD_ID = (q) => ({ outcomes: [{ outcome: '関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G9'] }], kinds: kindsAll(q) })
// 照合役の結果に、全ての基準の種類（none）を添える（種類の照合に落ちず、確かめたい照合だけで落ちるように）。
const withKinds = (outcomes) => (q) => ({ outcomes, kinds: kindsAll(q) })

test('MAX_ATTEMPTS は 2（試行の上限は ledger の値）', () => {
  assert.equal(MAX_ATTEMPTS, 2)
})

test('成果を全て受け止める: 1 回の呼び出しで complete、goal.json の unmet は []。claim は担当を返し、受理の後の claim は { done: true }', async (t) => {
  const s = setup(t)
  const log = []
  const { stop, steps } = await s.drive(fakeAgent(undefined, { log }))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.equal(steps.length, 1)
  assert.equal(log.length, 1, '1 回の呼び出しは照合役 1 体')
  assert.equal(log[0].opts.label, 'goal_checker-W1')
  assert.deepEqual([log[0].opts.model, log[0].opts.effort], ['sonnet', 'medium'])
  assert.deepEqual(log[0].submits.map((x) => x.ok), [true])
  assert.equal(log[0].claim.done, true, '受理の後の claim は done')
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet, [])
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.equal(st.agents_total, 1)
  assert.equal(st.calls.length, 1)
})

test('claim の担当: id は goal、query_cmd は submit_cmd と同じ形で submit を query に替えた文（入口の path と W1）', async (t) => {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  const seen = []
  const agent = async (prompt, opts) => {
    const c = cli(...claimArgv(prompt))
    seen.push(c)
    return { notes: [] }
  }
  await runWorkflow(n.args, agent)
  assert.equal(seen.length, 1)
  const task = seen[0].task
  assert.equal(task.id, 'goal')
  assert.equal(typeof task.result_path, 'string')
  assert.deepEqual(words(task.query_cmd), [process.execPath, n.args.cli, 'query', '--state', s.state, '--call', n.call_id, '--worker', 'W1'])
  const sw = words(task.submit_cmd)
  assert.deepEqual(sw.slice(0, 3), [process.execPath, n.args.cli, 'submit'])
  assert.deepEqual(words(task.query_cmd).slice(3), sw.slice(3), 'submit を query に替えた同じ形')
})

test('[coverage-build/scripts/build.test.mjs:307] 受け止められていない成果があれば needs_input。questions は O1…、goal.json の unmet は id つきの成果と引用', async (t) => {
  const s = setup(t)
  const { stop } = await s.drive(fakeAgent(withKinds(GAP)))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['O1'])
  const g = readContract(s.state, KIND.GOAL)
  assert.ok(g, '受け止められていない成果が残る間も契約を書く')
  assert.deepEqual(g.unmet, [{ id: 'O1', outcome: '依存を足さない', quotes: [{ source: 'decisions', quote: '依存を足さない' }] }])
  const st = readContract(s.state, KIND.GOAL_STATUS)
  assert.equal(st.stopped.stop, 'needs_input')
  assert.deepEqual(st.questions.map((q) => q.id), ['O1'])
})

test('受け止められていない成果の id は goalGaps の並びの順に O1 から振る', async (t) => {
  const s = setup(t)
  const two = [...GAP, { outcome: '入力が 1 なら 2', quotes: [{ source: 'decisions', quote: '入力が 1 なら 2 を返す' }], items: [] }]
  const { stop } = await s.drive(fakeAgent(withKinds(two)))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['O1', 'O2'])
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet.map((u) => [u.id, u.outcome]), [['O1', '依存を足さない'], ['O2', '入力が 1 なら 2']])
})

test('[coverage-build/scripts/goal-spec.test.mjs:79] 仕様の受け渡し: 照合役の入力に仕様が載り、仕様にある要求がどの項目にも受け止められていなければ unmet で返す', async (t) => {
  const SPEC = '# 仕様\n\n- R1: 入力が負の数なら 0 を返す\n- R2: 結果は整数で返す\n'
  const CRITERIA = '- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n- AC2: 入力が負の数なら 0 を返す 〔spec: 入力が負の数なら 0 を返す〕\n- AC3: 結果は整数 〔spec: 結果は整数で返す〕\n'
  const s = setup(t, { files: { 'spec.md': SPEC, 'criteria.md': CRITERIA } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const log = []
  const out = [
    { outcome: '値を計算する関数', quotes: [{ source: 'request', quote: REQUEST }], items: ['G1'] },
    { outcome: '負の数は 0', quotes: [{ source: 'spec', quote: '入力が負の数なら 0 を返す' }], items: ['AC2'] },
    { outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }], items: [] },
  ]
  const { stop } = await s.drive(fakeAgent(withKinds(out), { log }))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet.map(({ outcome, quotes }) => ({ outcome, quotes })), [{ outcome: '整数で返す', quotes: [{ source: 'spec', quote: 'R2: 結果は整数で返す' }] }])
  assert.equal(log[0].inputs.spec, SPEC.trim(), '目標の照合役の入力に仕様が載る')
})

test('[coverage-audit/scripts/goal-spec.test.mjs:67] 仕様の受け渡し（監査の依頼の形）: 照合役の入力に仕様が載り、仕様の行を引く成果を受け止める項目が無ければ unmet で返す', async (t) => {
  const AUDIT_REQUEST = '対象の文書を観点ごとにレビューしてほしい'
  const AUDIT_SPEC = '# 仕様\n\n- R1: 指摘ごとに本文の逐語の引用を付ける\n- R2: 節ごとに読む\n'
  const s = setup(t, { files: {
    'request.md': AUDIT_REQUEST, 'spec.md': AUDIT_SPEC, 'decisions.md': null, 'constraints.md': null,
    'goal.md': `- G1: 対象の文書を観点ごとに確かめた指摘の一覧 〔request: ${AUDIT_REQUEST}〕\n`,
    'criteria.md': '- AC1: 指摘ごとに本文の引用を付ける 〔spec: 指摘ごとに本文の逐語の引用を付ける〕\n- AC2: 節ごとに読む 〔spec: 節ごとに読む〕\n',
  } })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const log = []
  const out = [
    { outcome: '観点ごとの指摘', quotes: [{ source: 'request', quote: AUDIT_REQUEST }], items: ['G1'] },
    { outcome: '引用を付ける', quotes: [{ source: 'spec', quote: '指摘ごとに本文の逐語の引用を付ける' }], items: ['AC1'] },
    { outcome: '見ていない所を返す', quotes: [{ source: 'spec', quote: '節ごとに読む' }], items: [] },
  ]
  const { stop } = await s.drive(fakeAgent(withKinds(out), { log }))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet.map(({ outcome, quotes }) => ({ outcome, quotes })), [{ outcome: '見ていない所を返す', quotes: [{ source: 'spec', quote: '節ごとに読む' }] }])
  assert.equal(log[0].inputs.spec, AUDIT_SPEC.trim(), '照合役の入力に仕様が載る')
})

test('query の入力: 目標の本文・項目 { id, text }・基準・制約・依頼文・決定の記録・item_ids。仕様は在るときだけ、照合に使わない欄は載せない', async (t) => {
  const s = setup(t)
  const log = []
  await s.drive(fakeAgent(undefined, { log }))
  const q = log[0].inputs
  assert.equal(q.goal, DEFAULT_FILES['goal.md'].trim())
  assert.deepEqual(q.items, [{ id: 'G1', text: '値を計算する関数と、その使い方の文書' }])
  // 基準は書かれた欄 fields も載せる（design.md「役と波」の query）。欄の無い基準に fields: [] を載せるかは設計が決めないので、id と本文だけを照らす。
  assert.deepEqual(q.criteria.map(({ id, text }) => ({ id, text })), [{ id: 'AC1', text: '入力が 1 なら 2 を返す' }])
  assert.deepEqual(q.constraints, [{ id: 'D1', text: '依存を足さない' }])
  assert.equal(q.request, REQUEST.trim())
  assert.equal(q.decisions, DEFAULT_FILES['decisions.md'].trim())
  assert.deepEqual(q.item_ids, ['G1', 'AC1', 'D1'])
  assert.ok(!Object.hasOwn(q, 'spec'), '仕様が無ければ spec を載せない')
  for (const k of ['mode', 'repo', 'writing', 'hints']) assert.ok(!Object.hasOwn(q, k), `${k} を載せない`)
})

test('[coverage-build/scripts/build.test.mjs:320] 偽の引用・実在しない項目の id の返り値は受け付けず、試行の上限で attempts:goal の needs_input。出来事 rejected_output に理由が残る', async (t) => {
  const s = setup(t)
  const { stop, steps } = await s.drive(fakeAgent(withKinds([FAKE])))
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['attempts:goal'], '照合役の出力の欠けとして試行に数える')
  assert.equal(readContract(s.state, KIND.GOAL), null, '偽の引用の成果は受け止められていない成果として返さない')
  assert.ok(readContract(s.state, KIND.GOAL_STATUS).events.some((e) => e.kind === 'rejected_output' && /逐語で無い/.test(e.text)))
  assert.ok(steps[0].ingest.rejected && JSON.stringify(steps[0].ingest.rejected).includes('逐語で無い'), `ingest の rejected に理由: ${JSON.stringify(steps[0].ingest)}`)
  const s2 = setup(t)
  const r2 = await s2.drive(fakeAgent(BAD_ID))
  assert.deepEqual(r2.stop.questions.map((q) => q.id), ['attempts:goal'])
  assert.ok(readContract(s2.state, KIND.GOAL_STATUS).events.some((e) => e.kind === 'rejected_output' && /実在しない項目の id: G9/.test(e.text)))
})

test('submit: 照合に落ちた提出は { ok: false, problems, dropped: false } で同じ体が出し直せ、上限に達した提出は dropped: true', async (t) => {
  const s = setup(t)
  const log = []
  await s.drive(fakeAgent(withKinds([FAKE]), { log }))
  const sub = log[0].submits
  assert.equal(sub.length, MAX_ATTEMPTS)
  assert.deepEqual(sub.map((x) => [x.ok, x.dropped]), [[false, false], [false, true]])
  assert.ok(sub.every((x) => Array.isArray(x.problems) && x.problems.length))
})

test('submit: 結果のファイルが無いか JSON でない提出も、照合に落ちた提出として数える', async (t) => {
  const s = setup(t)
  const log = []
  await s.drive(fakeAgent(() => '{ not json', { log }))
  assert.equal(log[0].submits[0].ok, false)
  assert.deepEqual(log[0].submits[0].problems, ['結果のファイルが無いか JSON でない'])
})

test('提出がある呼び出しは fail_streak を増やさない: 照合に 1 回落ちて呼び出しを開き直しても blocked にならず、2 回落ちたら attempts:goal の needs_input', async (t) => {
  const s = setup(t)
  const { stop, steps } = await s.drive(fakeAgent(withKinds([FAKE]), { resubmit: false }))
  assert.equal(steps.length, 2, '1 回目の呼び出しの後に照合の呼び出しを開き直す')
  assert.equal(stop.stop, 'needs_input', JSON.stringify(stop))
  assert.deepEqual(stop.questions.map((q) => q.id), ['attempts:goal'])
  assert.equal(readContract(s.state, KIND.GOAL_STATUS).agents_total, 2)
})

test('attempts:goal への回答: --text が要り、試行の数を戻して照合をやり直す', async (t) => {
  const s = setup(t)
  let fake = true
  const agent = fakeAgent((q) => (fake ? withKinds([FAKE])(q) : undefined))
  const first = await s.drive(agent)
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['attempts:goal'])
  assert.equal(cli('answer', '--state', s.state, '--id', 'attempts:goal').code, 2, '--text が要る')
  const r = cli('answer', '--state', s.state, '--id', 'attempts:goal', '--text', '照合をやり直す')
  assert.equal(r.code, 0, JSON.stringify(r))
  fake = false
  const second = await s.drive(agent)
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.equal(second.steps.length, 1)
})

test('提出の無い呼び出しが 2 回続けば blocked（cause: failure）。止めるときに fail_streak を戻し、次の next は呼び出しを開き直す', async (t) => {
  const s = setup(t)
  const { stop, steps } = await s.drive(fakeAgent(() => null))
  assert.equal(steps.length, 2)
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.equal(stop.cause, 'failure')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  assert.equal(n.step, 'goal', '原因を直した次の next が呼び出しを開き直す')
})

test('提出の無い呼び出しの後に提出がある呼び出しが来れば、fail_streak を 0 に戻して続ける', async (t) => {
  const s = setup(t)
  let n = 0
  const { stop, steps } = await s.drive(fakeAgent(() => (n++ === 0 ? null : undefined)))
  assert.equal(stop.stop, 'complete', JSON.stringify(stop))
  assert.equal(steps.length, 2)
})

test('O<n> への回答: 受け止められていない成果に答えると、照合をやり直して complete になる', async (t) => {
  const s = setup(t)
  let gap = true
  const agent = fakeAgent((q) => (gap ? withKinds(GAP)(q) : undefined))
  const first = await s.drive(agent)
  assert.deepEqual(first.stop.questions.map((q) => q.id), ['O1'])
  assert.equal(cli('answer', '--state', s.state, '--id', 'O1', '--text', '依存は足さないと決めた').code, 0)
  assert.equal(readContract(s.state, KIND.GOAL), null, '回答を受け付けたら照合が済むまで契約を消す')
  gap = false
  const second = await s.drive(agent)
  assert.equal(second.stop.stop, 'complete', JSON.stringify(second.stop))
  assert.deepEqual(readContract(s.state, KIND.GOAL).unmet, [])
})

// ---------------- 役の prompt に載る規則の文（tests/coverage-build-goalmap.test.mjs の照合役の側） ----------------

const RULE_PARTS = [
  [/12 字以上/, '引用は 12 字以上'],
  [/(短い|12 字未満)[^。]*全体/, '短い引用は引用元の 1 件の全体を引くときだけ'],
  [/依頼文の全体/, '1 件: 依頼文の全体'],
  [/依頼文の空でない 1 行/, '1 件: 依頼文の空でない 1 行'],
  [/決定の記録の 1 行/, '1 件: 決定の記録の 1 行'],
  [/行頭の「- 」を除/, '決定の記録では行頭の「- 」を除く'],
]
// 照合役に渡る prompt を、1 回目の呼び出しの args で取り出す（役は prompt を残すだけ）。text を渡すと差し替えた source で流す。
async function goalPrompt(t, text) {
  const s = setup(t)
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'goal', JSON.stringify(n))
  const seen = []
  await runWorkflow(n.args, async (prompt, opts) => { seen.push({ prompt, opts }); return { notes: [] } }, { text })
  assert.equal(seen.length, 1, '目標の照合役は 1 体')
  return seen[0].prompt
}
const block = (text) => {
  const a = text.indexOf('// <goalmap>')
  const b = text.indexOf('// </goalmap>')
  assert.ok(a >= 0 && b > a && text.indexOf('// <checks>') < a && b < text.indexOf('// </checks>'), '<checks> の中に <goalmap> 区間がある')
  return text.slice(a, b)
}

test('[tests/coverage-build-goalmap.test.mjs:83] 照合役の prompt に、引用の規則（12 字以上・短い引用は 1 件の全体だけ・1 件の定義）が載り、依頼文と項目の本文は載らない', async (t) => {
  const prompt = await goalPrompt(t)
  for (const [re, what] of RULE_PARTS) assert.match(prompt, re, `規則の文に「${what}」が無い`)
  assert.match(prompt, /決定の記録の短い行[^。]*全体/, '決定の記録の短い行は、その行の全体を引く')
  assert.ok(!prompt.includes(REQUEST), '依頼文は prompt に載せず、役が query で引く')
  assert.ok(!prompt.includes('値を計算する関数と、その使い方の文書'), '項目の本文は prompt に載せない')
})

test('[tests/coverage-build-goalmap.test.mjs:88] 規則の文は <goalmap> 区間の 1 か所から作られ、CITE_MIN を変えると prompt の字数が変わる', async (t) => {
  const text = sourceText()
  const own = ['引用元の 1 件', '決定の記録の 1 行']
  for (const w of own) assert.ok(block(text).includes(w), `区間に規則の文（または文を作る関数）がある: ${w}`)
  for (const w of own) assert.ok(!text.replace(block(text), '').includes(w), `区間の外に規則の文の写しが無い: ${w}`)
  const changed = text.replace('const CITE_MIN = 12', 'const CITE_MIN = 15')
  assert.notEqual(changed, text)
  const prompt = await goalPrompt(t, changed)
  assert.match(prompt, /15 字以上/, '字数は CITE_MIN から作る')
  assert.doesNotMatch(prompt, /12 字以上/)
})

test('Workflow source の meta.name は goal-run（スキル名 goal と重ねない）', () => {
  assert.match(sourceText(), /export const meta = \{[^]*?name:\s*['"]goal-run['"]/)
})

// ---------------- 受け入れ基準の種類（design.md「受け入れ基準の種類」の「照合役に渡すもの」と「負例のテスト」の flow.test.mjs の行） ----------------
const KINDS = ['repro', 'invariant', 'numeric', 'none']
const K_REQUEST = `${REQUEST}\n入力が 1 のとき 0 が返ってくる不具合がある`
const SYMPTOM_QUOTE = '入力が 1 のとき 0 が返ってくる不具合がある'

test('役の prompt に種類の値の写しが無く、query の inputs に kind_meanings（KIND_MEANINGS の意味の文）が届き、基準に書かれた欄 fields が載る', async (t) => {
  const criteria = `- AC1: 入力が 1 なら 2 を返す 〔decisions: 入力が 1 なら 2 を返す〕\n  - symptom: 入力が 1 のとき 0 を返す 〔request: ${SYMPTOM_QUOTE}〕\n`
  const s = setup(t, { files: { 'request.md': K_REQUEST, 'criteria.md': criteria } })
  assert.equal(s.r.code, 0, `欄つきの基準で init が通る: ${JSON.stringify(s.r)}`)
  const log = []
  await s.drive(fakeAgent((q) => ({ outcomes: [{ outcome: '依頼の全体', quotes: [{ source: 'request', quote: REQUEST }], items: q.item_ids }], kinds: kindsAll(q, 'repro') }), { log }))
  assert.ok(log.length >= 1 && log[0].inputs, '照合役が query の inputs を受ける')
  const prompt = log[0].prompt
  for (const k of ['repro', 'invariant', 'numeric']) assert.ok(!new RegExp(`\\b${k}\\b`).test(prompt), `prompt に種類の値 ${k} の写しが無い（種類は query の kind_meanings で渡す）`)
  const q = log[0].inputs
  // 名前つきの静的な import にすると、まだ無い export でこのファイルの全てのテストが落ちるので、このテストの中で読む。
  const { KIND_MEANINGS } = await import('./goal-core.mjs')
  assert.ok(Array.isArray(q.kind_meanings), `inputs.kind_meanings が配列: ${JSON.stringify(q.kind_meanings)}`)
  assert.deepEqual(q.kind_meanings.map((x) => x.kind).sort(), [...KINDS].sort(), '種類は閉集合の 4 つ')
  for (const x of q.kind_meanings) {
    assert.deepEqual(Object.keys(x).sort(), ['kind', 'means'], '{ kind, means } の形')
    assert.equal(x.means, KIND_MEANINGS[x.kind], `${x.kind} の意味の文は KIND_MEANINGS の値`)
  }
  // 欄の照合に使う name と text だけを照らす（cites を載せるかは design.md の 115 行と 217 行で書き方が分かれる）。
  const ac1 = q.criteria.find((c) => c.id === 'AC1')
  assert.ok(ac1 && Array.isArray(ac1.fields), `基準に fields が載る: ${JSON.stringify(q.criteria)}`)
  assert.deepEqual(ac1.fields.map(({ name, text }) => ({ name, text })), [{ name: 'symptom', text: '入力が 1 のとき 0 を返す' }])
})

test('役の手引き: 欄の食い違いで items を空にして outcome に基準と欄を書く文、「判定しない」は項目の本文に限り基準の欄は例外とする文、種類を欄に合わせない文がある', async (t) => {
  const prompt = await goalPrompt(t)
  // 文の言い回しは設計が決めないので、設計の文の要の語で緩く照らす。
  const sentences = prompt.split(/[。\n]/)
  const has = (...res) => sentences.some((l) => res.every((re) => re.test(l)))
  assert.ok(has(/欄/, /食い違/, /items/, /空/), '欄が食い違う基準があれば items を空にする文')
  assert.ok(has(/outcome/, /基準/, /欄/), 'outcome の文に食い違う基準の id と欄の名前を書く文')
  assert.ok(has(/判定しない|範囲を狭めた/, /本文/) && has(/欄/, /例外/), '「判定しない」は項目の本文についての文で、基準の欄は例外として成果の引用と照らす文')
  assert.ok(has(/種類/, /欄/, /合わせない/), '種類を書かれた欄に合わせない文')
})
