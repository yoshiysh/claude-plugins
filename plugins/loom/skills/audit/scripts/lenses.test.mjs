// --lenses の束の形（{ lenses, rules }）・固定の文書の観点（references/doc-lenses.json）・規則の配達・使える layer の照合（#361 S8）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LAYER_IDS, readContract } from '../../ledger/scripts/api.mjs'
import { STANDARD_LENSES } from './audit-core.mjs'
import { cli, defaultFile, defaultFullReview, defaultPlan, defaultUnitVerify, putFile, setup } from './test-harness.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DOC_LENSES = path.join(HERE, '..', 'references', 'doc-lenses.json')
const DOC_RULE_LAYERS = ['goal', 'prd', 'spec']
const OUTSIDE = LAYER_IDS.filter((l) => !DOC_RULE_LAYERS.includes(l))
const QUOTE = 'エラー時に終了状態 2 を返す。'

const readDocLenses = () => {
  assert.ok(existsSync(DOC_LENSES), `doc-lenses.json が存在しない: ${DOC_LENSES}`)
  return JSON.parse(readFileSync(DOC_LENSES, 'utf8'))
}
const lensesFile = (s, data, name = 'lenses.json') => putFile(s.d, name, JSON.stringify(data))
const INLINE_RULES = { layers: ['goal', 'impl'], text: 'design・test は使わない。機械で判定するものは指摘しない。' }
const INLINE = { lenses: [{ id: 'U1', name: '利用者の観点', procedure: '本文の記述を目標に照らす' }], rules: INLINE_RULES }

// --lenses を渡した run の setup。init の失敗理由（旧い形を受けているか、ファイルが無いか）を書き分ける。
function setupWith(t, data, opts = {}) {
  const pre = setup(t, { init: false })
  const f = lensesFile(pre, data)
  const s = setup(t, { ...opts, args: [...(opts.args || []), '--lenses', f] })
  assert.equal(s.r.code, 0, `新しい形の --lenses を init が受けなかった: ${JSON.stringify(s.r)}`)
  return s
}
function setupDoc(t, opts = {}) {
  readDocLenses()
  const s = setup(t, { ...opts, args: [...(opts.args || []), '--lenses', DOC_LENSES] })
  assert.equal(s.r.code, 0, `doc-lenses.json を init が受けなかった: ${JSON.stringify(s.r)}`)
  return s
}

const fileFinding = (task, layer, extra = {}) => {
  const base = defaultFile(task)
  const lens = task.lenses.find((l) => l.id !== 'S1') || task.lenses[0]
  const seen = base.seen.find((x) => x.lens === lens.id)
  seen.answer = 'found'
  seen.quote = QUOTE
  base.findings.push({ lens: lens.id, claim: '終了状態の記述が目標と食い違う', quote: QUOTE, obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer, claim_kind: 'doc_mismatch', evidence_level: 2, ...extra })
  return base
}

// 全ての意図を通す答え。指摘は keep（全文レビュー由来は confirm agree）、目標は supported、群は 1 つ。
const answerAll = (q, layer) => {
  if (q.stage_label === 'group') {
    return { schema: 1, bundle_id: q.bundle_id, judgments: [], undecided: [], groups: { groups: [{ id: '1', layer, root_cause: '終了状態の記述', keys: q.group.keys }], unassigned: [] } }
  }
  const fids = q.intents.filter((it) => it.kind === 'finding').flatMap((it) => it.basis)
  return {
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => ({
      intent_id: it.id, key: it.key,
      verdict: it.kind === 'finding' ? 'keep' : it.kind === 'alias' ? 'yes' : it.kind === 'subject' ? 'consistent' : it.kind === 'premise' ? 'satisfied' : 'supported',
      summary: '確かめた', quote: QUOTE, support: it.kind === 'goal' ? it.related : [], added_findings: [],
      confirm: it.kind === 'finding' && it.verify.mode !== 'none' ? { verdict: 'agree', quote: QUOTE, reason: '本文と一致' } : null,
    })),
    undecided: [],
    groups: q.group.enabled && fids.length ? { groups: [{ id: '1', layer, root_cause: '終了状態の記述', keys: fids }], unassigned: [] } : null,
  }
}

// ---------------- --lenses の形 ----------------
test('--lenses の旧い形（観点の配列だけ）は init も reframe も拒む', (t) => {
  const pre = setup(t, { init: false })
  const f = lensesFile(pre, [{ id: 'U1', name: '利用者の観点', procedure: '本文を読む' }])
  const r = setup(t, { args: ['--lenses', f] }).r
  assert.equal(r.code, 2, `旧い形（配列だけ）が init で拒まれなかった: ${JSON.stringify(r)}`)

  const s = setup(t)
  const rf = cli('reframe', '--state', s.state, '--phase', 'p2', '--repo', s.repo, '--target', s.targetPaths[0], '--lenses', f)
  assert.equal(rf.code, 2, `旧い形（配列だけ）が reframe で拒まれなかった: ${JSON.stringify(rf)}`)
})

const SHAPES = [
  { name: 'rules を持たない', data: { lenses: INLINE.lenses }, ok: true },
  { name: 'rules を持つ', data: INLINE, ok: true },
  { name: 'lenses が空で rules だけを持つ', data: { lenses: [], rules: INLINE_RULES }, ok: true },
  { name: 'rules.layers が層の外の名前を持つ', data: { ...INLINE, rules: { ...INLINE_RULES, layers: ['goal', '要求'] } }, ok: false },
  { name: 'rules.layers が空', data: { ...INLINE, rules: { ...INLINE_RULES, layers: [] } }, ok: false },
  { name: 'rules.layers が重複する', data: { ...INLINE, rules: { ...INLINE_RULES, layers: ['impl', 'impl'] } }, ok: false },
  { name: 'rules.text が空', data: { ...INLINE, rules: { ...INLINE_RULES, text: '  ' } }, ok: false },
  { name: 'rules.text が無い', data: { ...INLINE, rules: { layers: ['impl'] } }, ok: false },
  { name: 'lenses が配列でない', data: { lenses: INLINE.lenses[0], rules: INLINE_RULES }, ok: false },
  { name: '観点が seeds を持つ', data: { lenses: [{ ...INLINE.lenses[0], seeds: [{ principle: 'a-r', changed: 'x' }] }] }, ok: false },
]
for (const c of SHAPES) {
  test(`--lenses の新しい形: ${c.name} → ${c.ok ? '受ける' : '拒む'}`, (t) => {
    const pre = setup(t, { init: false })
    const r = setup(t, { args: ['--lenses', lensesFile(pre, c.data)] }).r
    assert.equal(r.code, c.ok ? 0 : 2, JSON.stringify(r))
  })
}

test('rules が変われば reframe は読みを持ち越さず段を始め直し、同じなら持ち越す（frame_sig に rules が入る）', (t) => {
  const s = setupWith(t, INLINE, { phase: 'p1' })
  const same = lensesFile(s, INLINE, 'same.json')
  const other = lensesFile(s, { ...INLINE, rules: { ...INLINE_RULES, text: '別の規則' } }, 'other.json')
  const r1 = cli('reframe', '--state', s.state, '--phase', 'p1', '--repo', s.repo, '--target', s.targetPaths[0], '--lenses', same)
  assert.equal(r1.code, 0, JSON.stringify(r1))
  assert.equal(r1.kept, true)
  const r2 = cli('reframe', '--state', s.state, '--phase', 'p1', '--repo', s.repo, '--target', s.targetPaths[0], '--lenses', other)
  assert.equal(r2.code, 0, JSON.stringify(r2))
  assert.equal(r2.kept, false, 'rules.text が変わったのに読みを持ち越した')
})

// ---------------- 固定の文書の観点（完了の条件 (a)） ----------------
test('doc-lenses.json: 新しい形で 3 観点、id は標準観点と重ならず、rules.layers は goal・prd・spec', () => {
  const d = readDocLenses()
  assert.deepEqual(Object.keys(d).sort(), ['lenses', 'rules'])
  assert.ok(Array.isArray(d.lenses))
  assert.equal(d.lenses.length, 3)
  const ids = d.lenses.map((l) => l.id)
  assert.equal(new Set(ids).size, 3, `id が重なる: ${ids}`)
  for (const id of ids) assert.ok(!STANDARD_LENSES.some((s) => s.id === id), `標準観点と重なる id: ${id}`)
  for (const l of d.lenses) {
    assert.deepEqual(Object.keys(l).sort(), ['id', 'name', 'procedure'], `観点 ${l.id} が id・name・procedure 以外の欄を持つ`)
    assert.equal(typeof l.name, 'string')
    assert.ok(l.name.trim())
  }
  assert.deepEqual(d.rules.layers, DOC_RULE_LAYERS)
})

test('doc-lenses.json: 各観点の procedure は「見るもの」と「見ないもの」を持ち、見ないものに他の 2 観点の name を挙げる', () => {
  const d = readDocLenses()
  for (const l of d.lenses) {
    assert.equal(typeof l.procedure, 'string', `観点 ${l.id} の procedure が文字列でない`)
    assert.ok(l.procedure.includes('見るもの'), `観点 ${l.id} の procedure に「見るもの」が無い`)
    const at = l.procedure.indexOf('見ないもの')
    assert.ok(at >= 0, `観点 ${l.id} の procedure に「見ないもの」が無い`)
    const notSeen = l.procedure.slice(at)
    for (const o of d.lenses.filter((x) => x.id !== l.id)) {
      assert.ok(notSeen.includes(o.name), `観点 ${l.id} の「見ないもの」に他の観点 ${o.id}（${o.name}）の name が無い`)
    }
  }
})

test('doc-lenses.json: rules.text に機械で判定するものを指摘しない文と、layer の付け方がある', () => {
  const d = readDocLenses()
  assert.equal(typeof d.rules.text, 'string')
  assert.ok(d.rules.text.includes('機械で判定するもの'), 'rules.text に「機械で判定するもの」の文が無い')
  for (const l of DOC_RULE_LAYERS) assert.ok(d.rules.text.includes(l), `rules.text に layer ${l} の付け方が無い`)
})

test('doc-lenses.json: init の --lenses に通る', (t) => {
  const s = setupDoc(t)
  const st = cli('status', '--state', s.state)
  assert.equal(st.code, 0)
})

// ---------------- 前提 4: doc-lenses の run で layer ごとの停止 ----------------
test('前提 4: doc-lenses の run で、layer spec の確定指摘は止めずに complete、probe の手引きは使える layer だけを並べる', async (t) => {
  const s = setupDoc(t, { phase: 'doc' })
  const rulesText = readDocLenses().rules.text
  const guides = []
  const bundles = []
  const res = await s.drive({ file: ({ task }) => fileFinding(task, 'spec') }, {
    maxSteps: 12,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      bundles.push(q.stage_label)
      guides.push(q.group.guide, ...q.intents.map((it) => it.guide))
      return answerAll(q, 'spec')
    },
  })
  assert.equal(res.stop.stop, 'complete', JSON.stringify(res.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-doc.json' })
  assert.equal(st.findings.confirmed.length, 1)
  assert.equal(st.findings.confirmed[0].layer, 'spec')

  const layered = guides.filter((g) => g && g.includes('layer'))
  assert.ok(layered.length >= 2, '層を並べる手引き（goal の意図と group）が無い')
  for (const g of layered) {
    for (const x of OUTSIDE) assert.ok(!g.includes(x), `手引きが使えない layer ${x} を並べる: ${g.slice(0, 120)}`)
    for (const x of DOC_RULE_LAYERS) assert.ok(g.includes(x), `手引きに使える layer ${x} が無い`)
  }
  assert.ok(guides.some((g) => g && g.includes(rulesText)), '手引きに rules.text が足されていない')

  // 前提 19・21: 1 回の audit の起動数（Workflow 1 回で 4 役、probe は global の 1 束）。
  assert.equal(st.calls.length, 1)
  assert.deepEqual(bundles, ['global'])
  assert.deepEqual(st.metrics.role_agents.map((r) => [r.role, r.count]), [['file_reader', 1], ['full_reviewer', 1], ['planner', 1], ['unit_verifier', 1]])
})

test('前提 4: doc-lenses の run で、layer goal の確定指摘は needs_input で止まる', async (t) => {
  const s = setupDoc(t, { phase: 'doc' })
  const res = await s.drive({ file: ({ task }) => fileFinding(task, 'goal') }, {
    maxSteps: 12,
    onProbe: (n) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), 'goal'),
  })
  assert.equal(res.stop.stop, 'needs_input', JSON.stringify(res.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-doc.json' })
  assert.equal(st.findings.confirmed[0].layer, 'goal')
  assert.ok(res.stop.questions.some((q) => q.text.includes('goal')))
})

for (const layer of OUTSIDE) {
  test(`前提 4: doc-lenses の run で、使える layer の外（${layer}）の指摘はファイルの段の submit が拒む`, async (t) => {
    const s = setupDoc(t)
    const log = []
    await s.drive({ file: ({ task }) => fileFinding(task, layer) }, { maxSteps: 4, log, onProbe: () => null })
    const subs = log.filter((e) => e.opts && e.opts.phase === 'file').flatMap((e) => e.submits)
    assert.ok(subs.length >= 1, 'ファイルの段に届いていない')
    assert.equal(subs[0].ok, false, `${layer} の指摘が通った`)
    assert.ok(subs[0].problems.some((p) => p.includes('layer')), JSON.stringify(subs[0].problems))
  })
}

// ---------------- 規則と context が読み手に渡る ----------------
test('rules と context: file の担当に rules と context、全文レビューの inputs に rules が載る', async (t) => {
  const s = setupWith(t, INLINE, { contexts: { 'ctx.md': '# 参照\n\n上位の要求は終了状態 2 を求める。\n' } })
  const fileTasks = []
  const reviewInputs = []
  await s.drive({
    file: ({ task }) => { fileTasks.push(task); return defaultFile(task) },
    full_review: ({ inputs }) => { reviewInputs.push(inputs); return defaultFullReview() },
  }, { maxSteps: 4, onProbe: () => null })
  assert.ok(fileTasks.length >= 1 && reviewInputs.length >= 1, '段に届いていない')
  for (const task of fileTasks) {
    assert.deepEqual(task.rules, INLINE_RULES, 'file の担当に rules が無い')
    assert.ok(Array.isArray(task.context), 'file の担当に context が無い')
    assert.deepEqual(task.context.map((c) => c.id), ['ctx.md'])
    const c = task.context[0]
    for (const k of ['id', 'path', 'file', 'start', 'end']) assert.ok(k in c, `context の要素に ${k} が無い`)
    assert.ok(existsSync(c.file), 'context の file が読めない')
  }
  assert.deepEqual(reviewInputs[0].rules, INLINE_RULES, '全文レビューの inputs に rules が無い')
})

test('rules と context: rules を持たない run では file の担当にも全文レビューの inputs にも rules が無い', async (t) => {
  const s = setupWith(t, { lenses: INLINE.lenses })
  const fileTasks = []
  const reviewInputs = []
  await s.drive({
    file: ({ task }) => { fileTasks.push(task); return defaultFile(task) },
    full_review: ({ inputs }) => { reviewInputs.push(inputs); return defaultFullReview() },
  }, { maxSteps: 4, onProbe: () => null })
  assert.ok(fileTasks.length >= 1 && reviewInputs.length >= 1)
  for (const task of fileTasks) assert.equal('rules' in task, false)
  assert.equal('rules' in reviewInputs[0], false)
})

// ---------------- 使える layer の照合（全文レビュー・probe） ----------------
test('使える layer: 全文レビューの submit は rules.layers の外の指摘を拒む', async (t) => {
  const s = setupWith(t, INLINE)
  const log = []
  await s.drive({
    full_review: () => ({ findings: [{ claim: '方式の誤り', locations: [{ unit: 'doc.md', quote: QUOTE }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'design', claim_kind: 'doc_mismatch', evidence_level: 2 }], references: [] }),
  }, { maxSteps: 4, log, onProbe: () => null })
  const subs = log.filter((e) => e.opts && e.opts.phase === 'full_review').flatMap((e) => e.submits)
  assert.ok(subs.length >= 1)
  assert.equal(subs[0].ok, false, 'design の指摘が通った')
  assert.ok(subs[0].problems.some((p) => p.includes('layer')), JSON.stringify(subs[0].problems))
})

// probe は答えを出し直せないので、layer を理由に答えを拒まない。使える層の外の layer は使わず、指摘は確定にせず参照に開示し、群は取り込まない。
const STATIC_DOC = { 'doc.md': '# 仕様\n\nエラー時に終了状態 2 を返す。\n定義は U1 と U3。範囲参照 U1〜U3 を満たす。\n' }
const OUTSIDE_REASON = '使える層の外'
// --link の静的指摘（層を持たず、判定の layer・confirm.layer から層を取る）で probe の束まで進める。
async function staticProbe(t, data) {
  const s = data ? setupWith(t, data, { phase: 'doc', files: STATIC_DOC, args: ['--link', 'U\\d+'] }) : setup(t, { phase: 'doc', files: STATIC_DOC, args: ['--link', 'U\\d+'] })
  assert.equal(s.r.code, 0, JSON.stringify(s.r))
  const r = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe')
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  const stat = q.intents.find((it) => it.kind === 'finding')
  assert.ok(stat, '静的指摘の意図が無い')
  const answer = (judge) => ({
    schema: 1,
    bundle_id: q.bundle_id,
    judgments: q.intents.map((it) => (it.kind === 'finding'
      ? { intent_id: it.id, key: it.key, verdict: 'keep', summary: 'U2 が未定義', quote: 'U1〜U3', support: [], obligation: 'AC1', added_findings: [], confirm: null, ...judge.finding }
      : { intent_id: it.id, key: it.key, verdict: 'supported', summary: '支えあり', quote: QUOTE, support: it.related, added_findings: [], confirm: null, ...(it.kind === 'goal' && judge.goal ? judge.goal(it) : {}) })),
    undecided: [],
    groups: null,
  })
  const importWith = (judge) => {
    s.putAnswer(r.probe.answer_file, answer(judge))
    return cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  }
  return { s, q, stat, importWith }
}
const statusOfDoc = (s) => readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-doc.json' })

const OUT_OF_LAYER = [
  { name: '判定の layer', judge: { finding: { layer: 'design' } }, claim: '範囲参照' },
  { name: 'confirm.layer', judge: { finding: { confirm: { verdict: 'agree', quote: 'U1〜U3', reason: '未定義', layer: 'test' } } }, claim: '範囲参照' },
]
for (const c of OUT_OF_LAYER) {
  test(`使える layer: probe の答えの${c.name}が使える層の外でも取り込み、その指摘は確定にせず参照に「${OUTSIDE_REASON}」で出す`, async (t) => {
    const { s, importWith } = await staticProbe(t, INLINE)
    const imp = importWith(c.judge)
    assert.equal(imp.code, 0, `layer を理由に答えを拒んだ: ${JSON.stringify(imp)}`)
    const n = cli('next', '--state', s.state)
    assert.notEqual(n.code, 2, `取り込んだ後の next が落ちる: ${JSON.stringify(n)}`)
    const st = statusOfDoc(s)
    assert.ok(!st.findings.confirmed.some((f) => f.claim.includes(c.claim)), '使える層の外の指摘が確定した')
    const ref = st.references.find((x) => x.claim.includes(c.claim))
    assert.ok(ref, `参照に出ない: ${JSON.stringify(st.references)}`)
    assert.ok(String(ref.reason).includes(OUTSIDE_REASON), `参照の理由が「${OUTSIDE_REASON}」でない: ${ref.reason}`)
  })
}

test('使える layer: probe の答えの added_findings の layer が使える層の外なら import-probe が拒否する', async (t) => {
  const { importWith } = await staticProbe(t, INLINE)
  const imp = importWith({
    finding: { layer: 'impl' },
    goal: () => ({ verdict: 'gap', support: [], confirm: { verdict: 'agree', quote: QUOTE, reason: '抜けを確認' }, added_findings: [{ claim: '方式の抜けがある', quote: QUOTE, layer: 'design', obligation: 'AC1', severity: 'MEDIUM', confidence: 'medium', claim_kind: 'doc_mismatch', evidence_level: 2, locations: [{ unit: 'doc.md', quote: QUOTE }] }] }),
  })
  assert.equal(imp.code, 2, `使える層の外の added_findings が通った: ${JSON.stringify(imp)}`)
})

test('使える layer: probe の群の layer が使える層の外なら、答えは取り込むが群は取り込まず出来事に残し、complete まで進む', async (t) => {
  const s = setupWith(t, INLINE, { phase: 'doc' })
  const r = await s.drive({ file: ({ task }) => fileFinding(task, 'impl') }, { maxSteps: 6, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe')
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  s.putAnswer(r.probe.answer_file, answerAll(q, 'design'))
  const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 0, `群の layer を理由に答えを拒んだ: ${JSON.stringify(imp)}`)
  const st = statusOfDoc(s)
  assert.equal(st.findings.confirmed.length, 1, '指摘そのものは確定する（層は指摘の impl）')
  assert.deepEqual(st.groups, [], '使える層の外の群を取り込んだ')
  assert.ok(st.events.some((e) => String(e.text).includes('design')), `群を取り込まなかったことが出来事に無い: ${JSON.stringify(st.events.map((e) => e.text))}`)
  const n = await s.drive({}, { maxSteps: 4, onProbe: (x) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: x.query_file }), 'design') })
  assert.equal(n.stop && n.stop.stop, 'complete', JSON.stringify(n.stop || n.probe))
})

test('使える layer: rules の無い run で、判定の layer が自由文でも取り込みは落ちない', async (t) => {
  const { s, importWith } = await staticProbe(t, null)
  const imp = importWith({ finding: { layer: 'なにかの層' } })
  assert.equal(imp.code, 0, JSON.stringify(imp))
  const n = cli('next', '--state', s.state)
  assert.notEqual(n.code, 2, JSON.stringify(n))
  const st = statusOfDoc(s)
  assert.equal(st.findings.confirmed.length, 0, '層の外の値で確定した')
  assert.ok(st.references.some((x) => x.claim.includes('範囲参照')))
})

// ---------------- 前提 20: --lenses で unit_verify の欠陥のあと計画役が落ち続ける ----------------
// 再計画（計画が既にある）では、needPlan が偽でも計画の落ちが試行の上限（decide の attempts:plan）に達したら止める。
// 止めないと、落ちた担当が 1 呼び出しの中で起こし直され、計画役の返り値はあるので fail_streak も進まず、max_agents_total まで起動し続ける。
const plannerCount = (st) => (st.metrics.role_agents.find((r) => r.role === 'planner') || { count: 0 }).count
const verifyNoOnce = () => {
  let n = 0
  return ({ inputs }) => {
    n += 1
    const v = defaultUnitVerify(inputs)
    if (n === 1) v.lenses[0].answers.find((a) => a.question === 'Q3').answer = 'no'
    return v
  }
}

test('前提 20: --lenses で unit_verify の欠陥のあと計画役の提出が落ち続けると、計画役 2 体で attempts:plan の needs_input に止まり、answer で計画の段へ戻る', async (t) => {
  const s = setupWith(t, { lenses: INLINE.lenses }, { args: ['--max-agents-total', '60'] })
  let plans = 0
  const handlers = {
    plan: ({ inputs }) => { plans += 1; return plans === 1 ? defaultPlan(inputs) : { lenses: 'bad' } },
    unit_verify: verifyNoOnce(),
  }
  const res = await s.drive(handlers, { maxSteps: 10 })
  const st = cli('status', '--state', s.state)
  assert.notEqual(res.stop.stop, 'limit', `計画役 ${plannerCount(st)} 体で止めたのは起動数の上限（max_agents_total）だけ: ${JSON.stringify(res.stop.reasons)}`)
  assert.equal(res.stop.stop, 'needs_input', JSON.stringify(res.stop))
  assert.deepEqual(res.stop.questions.map((q) => q.id), ['attempts:plan'])
  assert.equal(plannerCount(st), 2, '初回の計画役 1 体と、2 回落ちた再計画の計画役 1 体')

  const a = cli('answer', '--state', s.state, '--id', 'attempts:plan', '--text', '試行を戻す')
  assert.equal(a.code, 0, JSON.stringify(a))
  const n = cli('next', '--state', s.state)
  assert.equal(n.step, 'plan', `試行を戻したのに計画の段へ戻らない: ${JSON.stringify(n)}`)
})

// 計画を受け入れたら試行を 0 に戻す。戻さないと、初回の 1 回の落ちが再計画の上限を食い、再計画の 1 回の落ちで止まる。
for (const withLenses of [false, true]) {
  test(`計画の試行: 初回の計画で 1 回落ち、再計画で 1 回落ちただけでは止まらない（${withLenses ? '--lenses あり' : '--lenses なし'}）`, async (t) => {
    const s = withLenses ? setupWith(t, { lenses: INLINE.lenses }) : setup(t)
    let plans = 0
    const handlers = {
      // 1 回目（初回）と 3 回目（再計画）だけ落とし、同じ担当の出し直しで通す。
      plan: ({ inputs }) => { plans += 1; return plans === 1 || plans === 3 ? { lenses: 'bad' } : defaultPlan(inputs) },
      unit_verify: verifyNoOnce(),
    }
    const res = await s.drive(handlers, { maxSteps: 6, onProbe: () => null })
    assert.ok(!(res.stop && res.stop.questions && res.stop.questions.some((q) => q.id === 'attempts:plan')), `再計画の 1 回の落ちで止まった: ${JSON.stringify(res.stop)}`)
    assert.equal(plans, 4, `計画役の提出の回数が想定と違う: ${plans}`)
    assert.equal(res.probe && res.probe.step, 'probe', JSON.stringify(res.stop))
  })
}


// ---------------- context の読み直しと詰め合わせ ----------------
test('context の中身が変われば、ファイルの段も全文レビューも読み直す', async (t) => {
  const s = setup(t, { phase: 'impl', contexts: { 'ctx.md': '# 参照\n\n上位の要求は終了状態 2 を求める。\n' } })
  const r = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe')
  const st0 = cli('status', '--state', s.state)
  assert.ok(st0.units.every((u) => u.state === 'seen'))
  assert.equal(st0.full_review.state, 'read')

  putFile(s.repo, 'ctx.md', '# 参照\n\n上位の要求は終了状態 3 を求める。\n')
  const n = cli('next', '--state', s.state)
  assert.equal(n.code, 0, JSON.stringify(n))
  const st = cli('status', '--state', s.state)
  assert.ok(st.units.every((u) => u.state === 'unseen'), `context が変わったのに対象の読みを持ち越した: ${JSON.stringify(st.units.map((u) => u.state))}`)
  assert.equal(st.full_review.state, 'open', 'context が変わったのに全文レビューを読み直さない')
  assert.equal(n.step, 'full_review')
})

test('詰め合わせ: ファイルの段の担当 1 つに詰める大きさは、読む役の上限から context の合計を引いた残り', async (t) => {
  // 上限 = context_tokens / 4 * 2 = 200 バイト。対象 2 つ（各 76 バイト）は 1 つに詰まり、context（約 96 バイト）を引くと 1 つずつになる。
  const roles = (s) => putFile(s.d, 'roles.json', JSON.stringify({ file_reader: { context_tokens: 400 }, full_reviewer: { context_tokens: 400 } }))
  const files = { 'a.md': `# A\n\n${'a'.repeat(70)}\n`, 'b.md': `# B\n\n${'b'.repeat(70)}\n` }
  const readers = async (contexts) => {
    const pre = setup(t, { init: false })
    const s = setup(t, { files, contexts, args: ['--roles', roles(pre)] })
    assert.equal(s.r.code, 0, JSON.stringify(s.r))
    assert.equal(cli('status', '--state', s.state).units.length, 2, '対象が単位に割られた（上限の設定の誤り）')
    const r = await s.drive({}, { maxSteps: 6, onProbe: () => null })
    assert.equal(r.probe && r.probe.step, 'probe', JSON.stringify(r.stop))
    return cli('status', '--state', s.state).metrics.role_agents.find((x) => x.role === 'file_reader').count
  }
  assert.equal(await readers({}), 1, 'context が無ければ 2 単位を 1 つの担当に詰める')
  assert.equal(await readers({ 'ctx.md': `# C\n\n${'c'.repeat(90)}\n` }), 2, 'context の合計を引いた残りで詰めていない')
})

test('reframe で --lenses を省けば、観点と一緒に規則も保つ（段を変えても file の担当に rules が載る）', async (t) => {
  const s = setupWith(t, INLINE, { phase: 'p1' })
  const rf = cli('reframe', '--state', s.state, '--phase', 'p2', '--repo', s.repo, '--target', s.targetPaths[0])
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, false)
  const tasks = []
  await s.drive({ file: ({ task }) => { tasks.push(task); return defaultFile(task) } }, { maxSteps: 4, onProbe: () => null })
  assert.ok(tasks.length >= 1, 'ファイルの段に届いていない')
  assert.deepEqual(tasks[0].rules, INLINE_RULES)
  assert.ok(tasks[0].lenses.some((l) => l.id === 'U1'), '観点を保っていない')
})

// ---------------- doc-lenses.json の本文に足した項目（キーワードの有無だけを照らす） ----------------
const lensById = (id) => {
  const l = readDocLenses().lenses.find((x) => x.id === id)
  assert.ok(l, `観点 ${id} が無い`)
  return l.procedure
}
const DOC_KEYWORDS = [
  { id: 'D2', what: '既存の本文の扱い', all: ['既存の本文'] },
  { id: 'D2', what: '既存実装を根拠にしてよい例外', all: ['既存実装', '例外'] },
  { id: 'D3', what: '境界の抜け', all: ['境界の抜け'] },
  { id: 'D3', what: '必須カテゴリの実現', all: ['必須カテゴリ'] },
  { id: 'D3', what: '別の文書が持つはずの「無いこと」を前提に回す', all: ['premises', '無い'] },
  { id: 'D3', what: '計画が context に無いときは (5)・(10) を見ない', all: ['context', '(5)', '(10)'], any: ['見ない', '見ず'] },
  // 仕様書の形式検証の容易性（#260）。どの行も、語だけを見て言い回しを決めない。
  { id: 'D1', what: '結果が時刻・乱数・外部の応答・到着順で変わる項目の境界', all: ['時刻', '乱数', '応答', '到着順'] },
  { id: 'D1', what: '外から受ける値が遅い・重複するときの振る舞い', all: ['遅', '重複'] },
  { id: 'D1', what: '溜まる・繰り返す・同時に走るものの上限', all: ['溜ま', '同時', '上限'], any: ['繰り返', '再試行'] },
  // ほかの文にも在る語なので、1 つの文の中で照らす。
  { id: 'D1', what: '外部との境界の事前・事後条件', all: ['外部', '境界', '前提'], any: ['事後', '返した後'], oneSentence: true },
  { id: 'D1', what: '状態を持つか結果が外の事情で変わる仕様に限る歯止め', all: ['状態を持'] },
  { id: 'D1', what: 'モデル化の都合や内部の分け方を求めない歯止め', any: ['モデル化', 'モジュール', '内部の分離'] },
  { id: 'D1', what: '「上限を設けない」の明記を欠けにしない歯止め', any: ['上限を設けない', '上限なし', '上限は無い'] },
  { id: 'D3', what: '(12) どの遷移の後でも成り立つべきことの欠け', all: ['(12)', '遷移'], any: ['成り立つ', '不変条件'] },
  { id: 'D3', what: '状態を持つ仕様に限る歯止め', all: ['状態を持'] },
  { id: 'D3', what: '(12) と同じ欠けが (1) か (8) にも当たるときに 1 件にする', all: ['(1)', '(8)', '1 件'], oneSentence: true },
]
for (const c of DOC_KEYWORDS) {
  test(`doc-lenses.json: ${c.id} に${c.what}の文がある`, () => {
    const p = lensById(c.id)
    if (c.oneSentence) {
      const has = (s) => c.all.every((k) => s.includes(k)) && (!c.any || c.any.some((k) => s.includes(k)))
      assert.ok(p.split('。').some(has), `${c.id} の procedure に「${c.all.join('」「')}」${c.any ? `と「${c.any.join('」か「')}」` : ''}を持つ文が無い`)
      return
    }
    for (const k of c.all || []) assert.ok(p.includes(k), `${c.id} の procedure に「${k}」が無い`)
    if (c.any) assert.ok(c.any.some((k) => p.includes(k)), `${c.id} の procedure に「${c.any.join('」か「')}」が無い`)
  })
}

test('doc-lenses.json: D3 の「無いこと」を判じる項目の一覧に (12) が、既存の項目とともに入る', () => {
  const m = /「無いこと」を判じる項目（([^）]*)）/.exec(lensById('D3'))
  assert.ok(m, 'D3 に「無いこと」を判じる項目の一覧が無い')
  assert.deepEqual(m[1].match(/\(\d+\)/g), ['(5)', '(6)', '(7)', '(10)', '(11)', '(12)'])
})

// ---------------- 指摘が自分の層を持つなら、その層だけで決める ----------------
test('doc-lenses の run: goal の判定の層が goal でも、足された指摘の層が使える層の外（design）なら import-probe が拒否する', async (t) => {
  const s = setupDoc(t, { phase: 'doc' })
  const added = { claim: '方式の抜けがある', quote: QUOTE, layer: 'design', obligation: 'AC1', severity: 'MEDIUM', confidence: 'medium', claim_kind: 'doc_mismatch', evidence_level: 2, locations: [{ unit: 'doc.md', quote: QUOTE }] }
  const r = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  assert.equal(r.probe && r.probe.step, 'probe')
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: r.probe.query_file })
  const a = answerAll(q, 'spec')
  const goal = a.judgments.find((j) => q.intents.find((it) => it.id === j.intent_id).kind === 'goal')
  Object.assign(goal, { verdict: 'gap', layer: 'goal', support: [], confirm: { verdict: 'agree', quote: QUOTE, reason: '抜けを確認' }, added_findings: [added] })
  s.putAnswer(r.probe.answer_file, a)
  const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  assert.equal(imp.code, 2, `使える層の外の added_findings が通った: ${JSON.stringify(imp)}`)
})

test('使える layer: 静的な指摘（層が null）は、rules のある run でも判定の層で確定する', async (t) => {
  const { s, importWith } = await staticProbe(t, INLINE)
  const imp = importWith({ finding: { layer: 'impl' } })
  assert.equal(imp.code, 0, JSON.stringify(imp))
  const st = statusOfDoc(s)
  const f = st.findings.confirmed.find((x) => x.origin === 'static')
  assert.ok(f, `静的な指摘が確定しない: ${JSON.stringify(st.references)}`)
  assert.equal(f.layer, 'impl')
})

// ---------------- 段の手の使える層（#594） ----------------
// 段の手では、束の規則の層のうち、この手に対象のファイルがある層だけを使える層にする。照らす先（basis）にだけある層は対象の文を引けないので使わない。
const GOAL_REL = 'out/goal/goal.json'
const handLayers = (o) => Object.fromEntries(LAYER_IDS.map((l) => [l, o[l] || []]))
const PRD_TEXT = '# 要求\n\nエラー時に終了状態 2 を返す。\n'
const SPEC_TEXT = '# 仕様\n\nエラー時に終了状態 2 を返す。\n終了状態は標準出力に書かない。\n'
// PRD の手 4 の形: 対象は goal の本文と PRD、spec は照らす先にだけ PRD を持つ（WSL の lenses-prd-h4.json・sh.json と同じ層の配置）。
const prdHand = (s, extra = {}) => ({
  frame: 'b1|c1', runnable: false, goal_text_rel: GOAL_REL,
  basis: handLayers({ prd: [GOAL_REL], spec: [path.join(s.repo, 'prd.md')] }),
  targets: handLayers({ goal: [GOAL_REL], prd: [path.join(s.repo, 'prd.md')] }),
  ...extra,
})
function setupHand(t, { hand, lenses = DOC_LENSES, files = { 'prd.md': PRD_TEXT }, stage = 'prd' }) {
  const s = setup(t, { init: false, files, phase: stage })
  const r = cli(...s.initArgv, '--stage', stage, '--lenses', lenses, '--stage-hand', JSON.stringify(hand(s)))
  return { s, r }
}
const layersByPath = (tasks) => Object.fromEntries(tasks.map((x) => [x.unit.path, x.rules.layers]))
const layerListOf = (g) => [...g.matchAll(/layer（([^）]*)）|layer は ([^。]*)。/g)].map((m) => m[1] ?? m[2])

test('#594: PRD の手（spec は照らす先にだけある）では、読み手の規則が spec を層の候補に出さず、spec の指摘の提出をファイルの段も全文レビューも拒む', async (t) => {
  const rulesText = readDocLenses().rules.text
  const specReview = (unit) => ({ findings: [{ claim: '終了状態の記述の誤り', locations: [{ unit, quote: QUOTE }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer: 'spec', claim_kind: 'doc_mismatch', evidence_level: 2 }], references: [] })
  for (const phase of ['file', 'full_review']) {
    const { s, r } = setupHand(t, { hand: prdHand })
    assert.equal(r.code, 0, JSON.stringify(r))
    const rules = []
    const log = []
    await s.drive({
      file: ({ task }) => { rules.push([['prd'], /この単位に付けてよい層は prd だけ/, task.rules]); return phase === 'file' ? fileFinding(task, 'spec') : defaultFile(task) },
      full_review: ({ inputs }) => { rules.push([['goal', 'prd'], /この手で付けてよい層は goal・prd だけ/, inputs.rules]); return specReview(inputs.units.find((u) => !u.context).id) },
    }, { maxSteps: 4, log, onProbe: () => null })
    assert.ok(rules.length >= 1, '読み手に届いていない')
    for (const [layers, note, x] of rules) {
      assert.deepEqual(x.layers, layers)
      assert.ok(x.text.startsWith(rulesText), '束の規則の文が落ちた')
      assert.match(x.text, note)
    }
    const subs = log.filter((e) => e.opts && e.opts.phase === phase).flatMap((e) => e.submits)
    assert.ok(subs.length >= 1, `${phase} の提出が無い`)
    assert.equal(subs[0].ok, false, `${phase} で spec の指摘が通った`)
    assert.ok(subs[0].problems.some((p) => p.includes('layer')), JSON.stringify(subs[0].problems))
  }
})

test('#594: PRD の手の probe の手引きは、使える層を goal・prd だけ並べ、prd の正しい引用の指摘は確定する', async (t) => {
  const { s, r } = setupHand(t, { hand: prdHand })
  assert.equal(r.code, 0, JSON.stringify(r))
  const guides = []
  const res = await s.drive({ file: ({ task }) => fileFinding(task, 'prd') }, {
    maxSteps: 12,
    onProbe: (n) => {
      const q = readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
      guides.push(q.group.guide, ...q.intents.flatMap((it) => [it.guide, it.verify.confirm_guide]))
      return answerAll(q, 'prd')
    },
  })
  const lists = guides.filter(Boolean).flatMap(layerListOf)
  assert.ok(lists.length >= 2, '層を並べる手引きが無い')
  for (const l of lists) assert.equal(l, 'goal・prd')
  assert.ok(guides.some((g) => g && g.includes('この手で付けてよい層は goal・prd だけ')), '手引きに実効の層の文が無い')
  assert.notEqual(res.stop.code, 2, JSON.stringify(res.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' })
  assert.deepEqual(st.findings.confirmed.map((f) => f.layer), ['prd'])
})

const specHand = (s) => ({
  frame: 'b1|c1', runnable: false, goal_text_rel: GOAL_REL,
  basis: handLayers({ spec: [path.join(s.repo, 'prd.md')] }),
  targets: handLayers({ goal: [GOAL_REL], prd: [path.join(s.repo, 'prd.md')], spec: [path.join(s.repo, 'spec.md')] }),
})
test('#594: Spec の手（spec を対象に持つ）では、spec の正しい引用の指摘を受けて確定する', async (t) => {
  const { s, r } = setupHand(t, { hand: specHand, files: { 'spec.md': SPEC_TEXT, 'prd.md': PRD_TEXT }, stage: 'spec' })
  assert.equal(r.code, 0, JSON.stringify(r))
  const tasks = []
  const res = await s.drive({ file: ({ task }) => { tasks.push(task); return task.unit.path === 'spec.md' ? fileFinding(task, 'spec') : defaultFile(task) } }, {
    maxSteps: 12,
    onProbe: (n) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), 'spec'),
  })
  assert.equal(res.stop.stop, 'complete', JSON.stringify(res.stop))
  assert.deepEqual(layersByPath(tasks), { 'prd.md': ['prd'], 'spec.md': ['spec'] })
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-spec.json' })
  assert.deepEqual(st.findings.confirmed.map((f) => [f.layer, f.paths[0]]), [['spec', 'spec.md']])
})

test('#594: 規則の層と対象のある層の共通部分が空なら、init も reframe も推論の前に入力の誤り（blocked・input）で止める', (t) => {
  const pre = setup(t, { init: false })
  const onlySpec = lensesFile(pre, { lenses: [], rules: { layers: ['spec'], text: 'spec だけを付ける。' } }, 'only-spec.json')
  const { s, r } = setupHand(t, { hand: prdHand, lenses: onlySpec })
  assert.equal(r.code, 2, JSON.stringify(r))
  assert.deepEqual([r.stop, r.cause], ['blocked', 'input'], JSON.stringify(r))
  for (const rel of ['audit', 'out/audit']) assert.equal(existsSync(path.join(s.state, rel)), false, `init が ${rel} を作った`)

  // 通る init の後の reframe も、同じ組なら台帳を変えずに止める。
  const ok = setupHand(t, { hand: prdHand })
  assert.equal(ok.r.code, 0, JSON.stringify(ok.r))
  assert.equal(existsSync(path.join(ok.s.state, 'audit')), true, '通る init の台帳の置き場が違う（上の不在の検査が空振りする）')
  const before = readContract(ok.s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' })
  const rf = cli('reframe', '--state', ok.s.state, '--repo', ok.s.repo, '--phase', 'prd', '--target', ok.s.targetPaths[0], '--lenses', lensesFile(ok.s, { lenses: [], rules: { layers: ['spec'], text: 'spec だけを付ける。' } }, 'only-spec.json'), '--stage-hand', JSON.stringify(prdHand(ok.s)))
  assert.equal(rf.code, 2, JSON.stringify(rf))
  assert.deepEqual([rf.stop, rf.cause], ['blocked', 'input'], JSON.stringify(rf))
  assert.deepEqual(readContract(ok.s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' }), before, 'reframe が台帳を変えた')
})

test('#594: 枠を保つ reframe で対象に spec が加わると、読み手の規則・提出の照合が新しい対象に従い、読んだ単位も読み直す', async (t) => {
  const { s, r } = setupHand(t, { hand: prdHand })
  assert.equal(r.code, 0, JSON.stringify(r))
  const first = []
  await s.drive({ file: ({ task }) => { first.push(task); return defaultFile(task) } }, { maxSteps: 3, onProbe: () => null })
  assert.deepEqual(layersByPath(first), { 'prd.md': ['prd'] })

  const spec = putFile(s.repo, 'spec.md', SPEC_TEXT)
  const wider = (x) => ({ ...prdHand(x), targets: handLayers({ goal: [GOAL_REL], prd: [s.targetPaths[0]], spec: [spec] }) })
  const rf = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'prd', '--target', s.targetPaths[0], '--target', spec, '--stage-hand', JSON.stringify(wider(s)))
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true, '枠が同じ reframe が段を始め直した')
  const after = []
  const log = []
  const reviews = []
  await s.drive({
    file: ({ task }) => { after.push(task); return task.unit.path === 'spec.md' ? fileFinding(task, 'spec') : defaultFile(task) },
    full_review: ({ inputs }) => { reviews.push(inputs.rules.layers); return defaultFullReview() },
  }, { maxSteps: 3, log, onProbe: () => null })
  assert.deepEqual(layersByPath(after), { 'prd.md': ['prd'], 'spec.md': ['spec'] }, '手の使える層が変わったのに読んだ単位を読み直していない')
  assert.deepEqual(reviews, [['goal', 'prd', 'spec']], '全文レビューは手の単位の層で読み直す')
  const subs = log.filter((e) => e.opts && e.opts.phase === 'file').flatMap((e) => e.submits)
  assert.ok(subs.length >= 1 && subs.every((x) => x.ok), JSON.stringify(subs.map((x) => x.problems)))
})

test('#594: 枠を保つ reframe で単位自身が対象に入る層が変わると、その単位だけを読み直す', async (t) => {
  const { s, r } = setupHand(t, { hand: specHand, files: { 'spec.md': SPEC_TEXT, 'prd.md': PRD_TEXT }, stage: 'spec' })
  assert.equal(r.code, 0, JSON.stringify(r))
  await s.drive({}, { maxSteps: 3, onProbe: () => null })
  const h = specHand(s)
  const both = { ...h, targets: { ...h.targets, spec: [...h.targets.spec, ...h.targets.prd] } }
  const rf = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'spec', ...s.targetPaths.flatMap((f) => ['--target', f]), '--stage-hand', JSON.stringify(both))
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true, '枠が同じ reframe が段を始め直した')
  const after = []
  await s.drive({ file: ({ task }) => { after.push(task); return defaultFile(task) } }, { maxSteps: 3, onProbe: () => null })
  assert.deepEqual(layersByPath(after), { 'prd.md': ['prd', 'spec'] })
})

// ---------------- 前の周の確定を持ち越した束の群（#594） ----------------
// probe は束の中の意図からしか群の鍵を作らないので、持ち越した確定の鍵は答えに無い。取り込んだ後、全ての確定の鍵を明示した群の束で束ね直す。
const LINK_SPEC = `${SPEC_TEXT}定義は U1 と U3。範囲参照 U1〜U3 を満たす。\n`
const fullReviewOn = (unit, layer) => ({ findings: [{ claim: '終了状態の記述の誤り', locations: [{ unit, quote: QUOTE }], obligation: 'AC1', confidence: 'high', severity: 'HIGH', layer, claim_kind: 'doc_mismatch', evidence_level: 2 }], references: [] })
// 手の使える層は同じまま prd.md を層 spec の対象にも足す。読み直すのは prd.md だけで、全文レビューは開き直さない。
const prdJoinsSpec = (s, args = []) => {
  const h = specHand(s)
  const both = { ...h, targets: { ...h.targets, spec: [...h.targets.spec, ...h.targets.prd] } }
  const rf = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'spec', ...args, ...s.targetPaths.flatMap((f) => ['--target', f]), '--stage-hand', JSON.stringify(both))
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true, '枠が同じ reframe が段を始め直した')
}
const handRun = (t, { spec = SPEC_TEXT, args = [] } = {}) => {
  const s = setup(t, { init: false, files: { 'spec.md': spec, 'prd.md': PRD_TEXT }, phase: 'spec' })
  const r = cli(...s.initArgv, '--stage', 'spec', '--lenses', DOC_LENSES, ...args, '--stage-hand', JSON.stringify(specHand(s)))
  assert.equal(r.code, 0, JSON.stringify(r))
  return s
}
const LINK = ['--link', 'U\\d+']
// fresh は変えた後に読み直す単位で、そこから新しい指摘が確定する。origin は持ち越す確定の由来。
const CARRY_CASES = {
  'ファイルの段の確定（prd.md が層 spec の対象にも加わる）': { phase: 'spec', layer: 'spec', fresh: 'prd.md', freshLayer: 'prd', origin: 'file', start: (t) => handRun(t), file: { 'spec.md': 'spec' }, change: (s) => prdJoinsSpec(s) },
  '全文レビュー由来の確定（prd.md が層 spec の対象にも加わる）': { phase: 'spec', layer: 'spec', fresh: 'prd.md', freshLayer: 'prd', origin: 'full_review', start: (t) => handRun(t), file: {}, review: ['spec.md', 'spec'], change: (s) => prdJoinsSpec(s) },
  '--link の静的な確定（prd.md が層 spec の対象にも加わる）': { phase: 'spec', layer: 'spec', fresh: 'prd.md', freshLayer: 'prd', origin: 'static', start: (t) => handRun(t, { spec: LINK_SPEC, args: LINK }), file: {}, change: (s) => prdJoinsSpec(s, LINK) },
  '段の手の無い run の確定（対象の 1 つだけ内容が変わる）': {
    phase: 'doc', layer: 'impl', fresh: 'a.md', freshLayer: 'impl', origin: 'file', file: { 'b.md': 'impl' },
    start: (t) => setupWith(t, INLINE, { phase: 'doc', files: { 'a.md': PRD_TEXT, 'b.md': SPEC_TEXT } }),
    change: (s) => putFile(s.repo, 'a.md', `${PRD_TEXT}改めた行をここに足した。\n`),
  },
}
// b.md と c.md が同じ主語を保証し、その照合（subject）が conflict で足した指摘を確定させる。a.md はこの照合の根拠に入らないので、読み直しても確定が残る。
const SUBJECT_ADDED = { claim: '2 つの文書の終了状態が食い違う', quote: QUOTE, layer: 'impl', obligation: 'AC1', severity: 'HIGH', confidence: 'high', claim_kind: 'doc_mismatch', evidence_level: 2, locations: [{ unit: 'b.md', quote: QUOTE }] }
CARRY_CASES['probe の足した指摘の確定（対象の 1 つだけ内容が変わる）'] = {
  ...CARRY_CASES['段の手の無い run の確定（対象の 1 つだけ内容が変わる）'], origin: 'subject', file: {},
  start: (t) => setupWith(t, INLINE, { phase: 'doc', files: { 'a.md': PRD_TEXT, 'b.md': SPEC_TEXT, 'c.md': SPEC_TEXT } }),
  guarantee: ['b.md', 'c.md'],
  judge: (it, j, a) => {
    if (it.kind !== 'subject') return
    Object.assign(j, { verdict: 'conflict', confirm: { verdict: 'agree', quote: QUOTE, reason: '食い違いを確認' }, added_findings: [SUBJECT_ADDED] })
    a.groups = null // probe は指摘を足した束では群を作らず、次の群の束で束ねる。
  },
}
const SUPPORT = '終了状態は標準出力に書かない。'
async function carriedProbe(t, c) {
  const s = c.start(t)
  const query = (n) => readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file })
  const status = () => readContract(s.state, KIND.AUDIT_STATUS, { file: `status-${c.phase}.json` })
  const answer = (q, quote = QUOTE) => {
    const a = answerAll(q, c.layer)
    const statics = new Set(q.facts.filter((f) => f.type === 'static').map((f) => f.id))
    for (const it of q.intents) {
      const j = a.judgments.find((x) => x.intent_id === it.id)
      if (statics.has(it.basis[0])) Object.assign(j, { quote: 'U1〜U3', obligation: 'AC1', layer: c.layer })
      // 前の周と同じ verdict・引用の判定は同じ id になり、前の判定に重なって問いが開いたまま残るので、根拠を別の文にする。
      if (j.verdict === 'supported') j.quote = quote
      if (c.judge) c.judge(it, j, a)
    }
    return a
  }
  const file = (map) => ({ task }) => {
    const rep = map[task.unit.path] ? fileFinding(task, map[task.unit.path]) : defaultFile(task)
    return (c.guarantee || []).includes(task.unit.path) ? { ...rep, guarantees: [{ subject: '終了状態', quote: QUOTE, confidence: 'high' }] } : rep
  }
  const first = await s.drive({ file: file(c.file), ...(c.review ? { full_review: () => fullReviewOn(...c.review) } : {}) }, { maxSteps: 12, onProbe: (n) => answer(query(n)) })
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  const old = status().findings.confirmed
  assert.deepEqual(old.map((f) => f.origin), [c.origin])

  c.change(s)
  const read = []
  const again = file({ [c.fresh]: c.freshLayer })
  const { probe } = await s.drive({ file: (x) => { read.push(x.task.unit.path); return again(x) } }, { maxSteps: 6, onProbe: () => null })
  assert.deepEqual(read, [c.fresh], '変わった単位だけを読み直す')
  const q = query(probe)
  const a = answer(q, SUPPORT)
  assert.ok(a.groups, '群つきの答えになっていない')
  const put = (x) => s.putAnswer(probe.answer_file, x)
  const importIt = () => cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
  return { s, old, a, put, importIt, status, query, answer }
}
for (const [name, c] of Object.entries(CARRY_CASES)) {
  test(`#594: 持ち越した確定があれば、新しい確定の群つきの答えを取り込んだ後、全ての確定を束ね直して complete まで進む: ${name}`, async (t) => {
    const { s, old, a, put, importIt, status, query, answer } = await carriedProbe(t, c)
    const before = status()
    put(a)
    const imp = importIt()
    assert.equal(imp.code, 0, JSON.stringify(imp))
    const mid = status()
    const keys = mid.findings.confirmed.map((f) => f.id).sort()
    assert.equal(keys.length, 2)
    assert.ok(keys.includes(old[0].id), '持ち越した確定が消えた')
    assert.deepEqual([mid.groups, mid.saturation], [before.groups, before.saturation], '一部だけを束ねた群を採用した')

    const n = cli('next', '--state', s.state)
    assert.equal(n.stage_label, 'group', JSON.stringify(n))
    const q = query(n)
    assert.deepEqual([...q.group.keys].sort(), keys)
    s.putAnswer(n.answer_file, answer(q))
    const end = cli('next', '--state', s.state)
    assert.equal(end.stop, 'complete', JSON.stringify(end))
    const st = status()
    assert.deepEqual(st.groups.map((g) => [...g.keys].sort()), [keys])
    assert.deepEqual(st.saturation.map((x) => x.confirmed), [1, 2])
  })
}
for (const [name, edit, problem] of [
  ['未知の鍵', (g) => { g.groups[0].keys = [...g.groups[0].keys, 'F-unknown'] }, '実在しない key: F-unknown'],
  ['新しい確定の鍵の抜け', (g) => { g.groups = [] }, 'どの群にも無い key'],
]) {
  test(`#594: 持ち越した確定があっても、群の答えの${name}は拒む`, async (t) => {
    const { old, a, put, importIt } = await carriedProbe(t, CARRY_CASES['ファイルの段の確定（prd.md が層 spec の対象にも加わる）'])
    edit(a.groups)
    put(a)
    const imp = importIt()
    assert.equal(imp.code, 2, JSON.stringify(imp))
    assert.equal(imp.problems.length, 1, JSON.stringify(imp.problems))
    assert.ok(imp.problems[0].includes(problem), JSON.stringify(imp.problems))
    assert.ok(!imp.problems[0].includes(old[0].id), '持ち越した確定の鍵を求めた')
  })
}

test('#594: 確定した指摘のある手に枠を保つ reframe で spec が加わり、新しい指摘も確定しても、群つきの答えを import-probe が取り込み complete まで進む', async (t) => {
  const { s, r } = setupHand(t, { hand: prdHand })
  assert.equal(r.code, 0, JSON.stringify(r))
  const answer = (layer) => (n) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), layer)
  const file = ({ task }) => fileFinding(task, task.unit.path === 'spec.md' ? 'spec' : 'prd')
  const confirmedPaths = () => readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' }).findings.confirmed.map((f) => f.paths[0]).sort()
  const first = await s.drive({ file }, { maxSteps: 12, onProbe: answer('prd') })
  assert.equal(first.stop.stop, 'complete', JSON.stringify(first.stop))
  assert.deepEqual(confirmedPaths(), ['prd.md'])

  const spec = putFile(s.repo, 'spec.md', SPEC_TEXT)
  const wider = { ...prdHand(s), targets: handLayers({ goal: [GOAL_REL], prd: [s.targetPaths[0]], spec: [spec] }) }
  const rf = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'prd', '--target', s.targetPaths[0], '--target', spec, '--stage-hand', JSON.stringify(wider))
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true, '枠が同じ reframe が段を始め直した')
  const { probe } = await s.drive({ file }, { maxSteps: 6, onProbe: () => null })
  const a = answer('spec')(probe)
  assert.ok(a.groups, '群つきの答えになっていない')
  // 目標の根拠は加わった spec.md の文から引く（前の周と同じ verdict・引用の判定は同じ id になり、前の判定に重なって問いが開いたまま残る）。
  for (const j of a.judgments) if (j.verdict === 'supported') j.quote = '終了状態は標準出力に書かない。'
  s.putAnswer(probe.answer_file, a)
  const imp = cli('import-probe', '--state', s.state, '--bundle', a.bundle_id)
  assert.equal(imp.code, 0, JSON.stringify(imp))
  const n = cli('next', '--state', s.state)
  assert.equal(n.stop, 'complete', JSON.stringify(n))
  assert.deepEqual(confirmedPaths(), ['prd.md', 'spec.md'])
})

test('#594: 枠を保つ reframe で手の使える層だけが変わると、前の層の手引きで開いた束を捨て、その答えを取り込まない', async (t) => {
  const { s, r } = setupHand(t, { hand: prdHand })
  assert.equal(r.code, 0, JSON.stringify(r))
  const { probe } = await s.drive({}, { maxSteps: 6, onProbe: () => null })
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: probe.query_file })
  const old = answerAll(q, 'goal')
  const goal = old.judgments.find((j) => q.intents.find((it) => it.id === j.intent_id).kind === 'goal')
  const unit = q.units.find((u) => u.path === GOAL_REL).id
  const goalLine = '設計と実装が仕様を満たすことを確かめる'
  Object.assign(goal, { verdict: 'gap', support: [], confirm: { verdict: 'agree', quote: goalLine, reason: '抜けを確認' }, added_findings: [{ claim: '目標の抜け', quote: goalLine, layer: 'goal', obligation: 'AC1', severity: 'MEDIUM', confidence: 'medium', claim_kind: 'doc_mismatch', evidence_level: 2, locations: [{ unit, quote: goalLine }] }] })
  s.putAnswer(probe.answer_file, old)
  const narrowed = { ...prdHand(s), targets: handLayers({ prd: [s.targetPaths[0]] }) }
  const rf = cli('reframe', '--state', s.state, '--repo', s.repo, '--phase', 'prd', '--target', s.targetPaths[0], '--stage-hand', JSON.stringify(narrowed))
  assert.equal(rf.code, 0, JSON.stringify(rf))
  assert.equal(rf.kept, true, '枠が同じ reframe が段を始め直した')
  const res = await s.drive({}, { maxSteps: 8, onProbe: (n) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), 'prd') })
  assert.equal(res.stop.stop, 'complete', JSON.stringify(res.stop))
})

test('#594: prd と spec の両方が対象の手で、prd.md の担当の規則に spec も goal も出ず、どちらの層の提出も拒む', async (t) => {
  for (const layer of ['spec', 'goal']) {
    const { s, r } = setupHand(t, { hand: specHand, files: { 'spec.md': SPEC_TEXT, 'prd.md': PRD_TEXT }, stage: 'spec' })
    assert.equal(r.code, 0, JSON.stringify(r))
    const tasks = []
    const log = []
    await s.drive({ file: ({ task }) => { tasks.push(task); return task.unit.path === 'prd.md' ? fileFinding(task, layer) : defaultFile(task) } }, { maxSteps: 3, log, onProbe: () => null })
    const { rules } = tasks.find((x) => x.unit.path === 'prd.md')
    assert.deepEqual(rules.layers, ['prd'])
    assert.match(rules.text, /この単位に付けてよい層は prd だけ/)
    const bad = log.flatMap((e) => e.submits).filter((x) => x.ok === false)
    assert.ok(bad.length >= 1, `prd.md の担当の ${layer} の指摘が通った`)
    assert.ok(bad[0].problems.some((p) => p.includes(`layer が使える層（prd）の外: ${layer}`)), JSON.stringify(bad[0].problems))
  }
})

// 束の規則の層（goal・prd・spec）の外の層にだけ対象を持つファイルは、付けてよい層が空になる。
test('#594: 付けてよい層の無い単位も読む役に渡し、指摘の提出は読める文で拒み、気づきは参照に残して complete まで進む', async (t) => {
  const hand = (s) => ({ ...prdHand(s), targets: handLayers({ goal: [GOAL_REL], prd: [path.join(s.repo, 'prd.md')], design: [path.join(s.repo, 'design.md')] }) })
  const { s, r } = setupHand(t, { hand, files: { 'prd.md': PRD_TEXT, 'design.md': '# 設計\n\nエラー時に終了状態 2 を返す。\n' } })
  assert.equal(r.code, 0, JSON.stringify(r))
  const tasks = []
  const log = []
  const res = await s.drive({
    file: ({ task }) => {
      if (task.unit.path !== 'design.md') return defaultFile(task)
      tasks.push(task)
      if (tasks.length === 1) return fileFinding(task, 'design')
      return { ...defaultFile(task), references: [{ claim: '設計の気づき', quote: QUOTE }], guarantees: [{ subject: '終了状態', quote: QUOTE, confidence: 'high' }], premises: [{ subject: '呼び手の確認', quote: QUOTE, confidence: 'high' }] }
    },
  }, { maxSteps: 12, log, onProbe: (n) => answerAll(readContract(s.state, KIND.PROBE_QUERY, { file: n.query_file }), 'prd') })
  assert.equal(tasks.length, 2, '拒まれた後の出し直しが 1 回でない')
  assert.deepEqual(tasks[0].rules.layers, [])
  for (const re of [/この単位に付けてよい層は無い/, /findings を書かず/, /references に書/, /found を使わない/]) assert.match(tasks[0].rules.text, re)
  const bad = log.flatMap((e) => e.submits).filter((x) => x.ok === false)
  assert.equal(bad.length, 1, JSON.stringify(bad))
  assert.ok(bad[0].problems.some((p) => p.includes('この単位に付けてよい層が無い')), JSON.stringify(bad[0].problems))
  assert.ok(!bad[0].problems.some((p) => p.includes('（）')), JSON.stringify(bad[0].problems))
  assert.equal(res.stop.stop, 'complete', JSON.stringify(res.stop))
  const st = readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' })
  assert.deepEqual(st.units.map((u) => [u.path, u.state]).sort(), [['design.md', 'seen'], ['prd.md', 'seen']])
  assert.ok(st.references.some((x) => x.claim === '設計の気づき'), JSON.stringify(st.references))
})

test('#594: finding と confirm の手引きは、段の手のときだけ使える層を並べる', async (t) => {
  const guidesOf = async (s) => {
    const { probe } = await s.drive({ file: ({ task }) => fileFinding(task, 'prd') }, { maxSteps: 6, onProbe: () => null })
    const { intents } = readContract(s.state, KIND.PROBE_QUERY, { file: probe.query_file })
    return [intents.find((it) => it.kind === 'finding').guide, intents.find((it) => it.kind === 'finding').verify.confirm_guide]
  }
  const { s, r } = setupHand(t, { hand: prdHand })
  assert.equal(r.code, 0, JSON.stringify(r))
  for (const g of await guidesOf(s)) assert.deepEqual(layerListOf(g), ['goal・prd'], g)
  for (const g of await guidesOf(setupDoc(t, { files: { 'prd.md': PRD_TEXT } }))) assert.deepEqual(layerListOf(g), [], g)
})

// ---------------- 使える層の外のためだけに確定しなかった指摘の鍵を含む群（#594） ----------------
// 段の手と --link の静的な指摘（層を持たない）で probe の束まで進める。answer(groupsOf) の groupsOf は { stat, file } の鍵から groups を作る。
const LINK_PRD = '# 要求\n\nエラー時に終了状態 2 を返す。\n定義は U1 と U3。範囲参照 U1〜U3 を満たす。\n'
async function linkedHandProbe(t) {
  const s = setup(t, { init: false, files: { 'prd.md': LINK_PRD }, phase: 'prd' })
  const r = cli(...s.initArgv, '--stage', 'prd', '--lenses', DOC_LENSES, '--link', 'U\\d+', '--stage-hand', JSON.stringify(prdHand(s)))
  assert.equal(r.code, 0, JSON.stringify(r))
  const { probe } = await s.drive({ file: ({ task }) => fileFinding(task, 'prd') }, { maxSteps: 6, onProbe: () => null })
  const q = readContract(s.state, KIND.PROBE_QUERY, { file: probe.query_file })
  const typeOf = new Map(q.facts.map((f) => [f.id, f.type]))
  const findings = q.intents.filter((it) => it.kind === 'finding')
  const keyOfType = (type) => findings.find((it) => typeOf.get(it.basis[0]) === type).basis[0]
  const keys = { stat: keyOfType('static'), file: keyOfType('finding') }
  // dropFile は、ファイルの段の指摘を落として確定を 0 件にする。
  const answer = (groupsOf, { dropFile = false } = {}) => {
    const a = answerAll(q, 'prd')
    for (const it of findings) {
      const j = a.judgments.find((x) => x.intent_id === it.id)
      if (it.basis[0] === keys.stat) Object.assign(j, { quote: 'U1〜U3', obligation: 'AC1', layer: 'spec' })
      else if (dropFile) Object.assign(j, { verdict: 'drop', confirm: { verdict: 'agree', quote: QUOTE, reason: '落とす判定に同意' } })
    }
    return { ...a, groups: groupsOf(keys) }
  }
  const status = () => readContract(s.state, KIND.AUDIT_STATUS, { file: 'status-prd.json' })
  return { s, probe, q, keys, answer, status }
}
const group = (id, keys) => ({ id, layer: 'prd', root_cause: `原因 ${id}`, keys })
const OUTSIDE_KEY_CASES = [
  { name: '鍵だけの群は落とす（確定は 0 件）', opts: { dropFile: true }, groups: ({ stat }) => ({ groups: [group('1', [stat])], unassigned: [] }), confirmed: 0, left: () => [] },
  { name: '有効な鍵と混ざった群では有効な鍵だけが残る', groups: ({ stat, file }) => ({ groups: [group('1', [stat, file])], unassigned: [] }), confirmed: 1, left: ({ file }) => [[file]] },
  { name: 'unassigned にあっても通る', groups: ({ stat, file }) => ({ groups: [group('1', [file])], unassigned: [stat] }), confirmed: 1, left: ({ file }) => [[file]] },
]
for (const c of OUTSIDE_KEY_CASES) {
  for (const via of ['import-probe', 'next']) {
    test(`#594: 対象の無い層と判定された静的な指摘の鍵が群の答えにあっても ${via} が取り込み、次の next が進む: ${c.name}`, async (t) => {
      const { s, probe, q, keys, answer, status } = await linkedHandProbe(t)
      s.putAnswer(probe.answer_file, answer(c.groups, c.opts))
      if (via === 'import-probe') {
        const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
        assert.equal(imp.code, 0, JSON.stringify(imp))
      }
      const n = cli('next', '--state', s.state)
      assert.equal(n.stop, 'complete', JSON.stringify(n))
      assert.equal(cli('next', '--state', s.state).stop, 'complete')
      const st = status()
      assert.equal(st.findings.confirmed.length, c.confirmed)
      assert.deepEqual(st.groups.map((g) => g.keys), c.left(keys))
      assert.deepEqual(st.saturation, [{ cycle: 1, confirmed: c.confirmed, groups: c.left(keys).length }])
      assert.ok(st.references.some((x) => x.id === keys.stat && x.reason.includes(`${OUTSIDE_REASON}（spec）`)), JSON.stringify(st.references))
      assert.equal(JSON.stringify(st).includes('outside_ids'), false, '内部の欄が AUDIT_STATUS に漏れた')
    })
  }
}

const BAD_GROUP_CASES = [
  { name: '無関係な未知の鍵', groups: ({ stat, file }) => ({ groups: [group('1', [stat, file, 'F-unknown'])], unassigned: [] }), problem: '実在しない key: F-unknown' },
  { name: '元から空の群', groups: ({ stat, file }) => ({ groups: [group('1', [stat, file]), group('2', [])], unassigned: [] }), problem: '群 2 の keys が空' },
  { name: '使える層の外の指摘の鍵の重複', groups: ({ stat, file }) => ({ groups: [group('1', [stat, file]), group('2', [stat])], unassigned: [] }), problem: '2 つ以上の群にある key' },
  { name: '確定した指摘の鍵の抜け', groups: ({ stat }) => ({ groups: [group('1', [stat])], unassigned: [] }), problem: 'どの群にも無い key' },
]
for (const c of BAD_GROUP_CASES) {
  test(`#594: 使える層の外の指摘の鍵を除いても、群の答えの誤りは今どおり拒む: ${c.name}`, async (t) => {
    const { s, probe, q, answer } = await linkedHandProbe(t)
    s.putAnswer(probe.answer_file, answer(c.groups))
    const imp = cli('import-probe', '--state', s.state, '--bundle', q.bundle_id)
    assert.equal(imp.code, 2, JSON.stringify(imp))
    assert.equal(imp.problems.length, 1, JSON.stringify(imp.problems))
    assert.ok(imp.problems[0].includes(c.problem), JSON.stringify(imp.problems))
  })
}
