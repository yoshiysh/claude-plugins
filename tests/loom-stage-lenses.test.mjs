// Issue #414（loom P2b）の完了の条件 7: 設計の独立レビューと oracle レビューの観点を、段の手 2・手 4 の audit 1 回に載せること。
// loom next が返す audit.lenses_file・audit.context_files と、その 2 つが版に効くこと、本物の audit の CLI が受けて読む役に届けることを確かめる。
// 手の列と LLM の手の数は tests/loom-test-stage.test.mjs の通しが見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { STAGE_SPECS, validateStageSpecs } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { TRACE_SCHEMA } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as auditCli, defaultFile, defaultFullReview, drive as driveAudit } from '../plugins/loom/skills/audit/scripts/test-harness.mjs'
import { completeHand, run, setup as setupRun } from './helpers/loom-run.mjs'
import { runRefundFm } from './helpers/refund-fm.mjs'
import { caseOf, putTestDesign } from './helpers/test-design.mjs'
import { skipUnlessTools } from './helpers/verification-core.mjs'

const PLUGIN = path.resolve(import.meta.dirname, '../plugins/loom')
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))

// ---------------- 段の data ----------------

const LENS = { id: 'x', name: '名前', procedure: '読む' }
const TRACE = { contract: 'TEST_DESIGN', layer: 'test' }
const withHand = (stage, hand, extra) => ({
  ...STAGE_SPECS,
  [stage]: { ...STAGE_SPECS[stage], checks: { ...STAGE_SPECS[stage].checks, [hand]: { ...STAGE_SPECS[stage].checks[hand], ...extra } } },
})
const problems = (specs) => validateStageSpecs(specs)
test('validateStageSpecs は、設計と証拠を照らす手の trace と、観点の lenses の正しい形を受ける', () => {
  assert.deepEqual(problems(withHand('test', 'hand2', { machine: ['test_design', 'design_trace'], trace: TRACE, lenses: [LENS, { ...LENS, id: 'y' }] })), [])
  assert.deepEqual(problems(withHand('impl', 'hand4', { lenses: [] })), [])
  // 検証だけの段（check）は、対象の層から導いた design_trace を trace 無しで持つ。
  assert.deepEqual(problems(withHand('check', 'hand4', { machine: ['design_trace'], lenses: [LENS] })), [])
})
const BAD_SPECS = {
  'design_trace を持つ手に trace が無い': ['test', 'hand2', { machine: ['test_design', 'design_trace'], trace: undefined }],
  'design_trace を持たない手に trace がある': ['test', 'hand4', { trace: TRACE }],
  '検証だけの段の design_trace に trace がある': ['check', 'hand4', { machine: ['design_trace'], trace: { contract: 'DESIGN', layer: 'design' } }],
  'trace.contract が知らない契約': ['test', 'hand2', { machine: ['design_trace'], trace: { ...TRACE, contract: 'GOAL' } }],
  'trace.layer がその段の層でない': ['test', 'hand2', { machine: ['design_trace'], trace: { ...TRACE, layer: 'design' } }],
  'lenses が配列でない': ['test', 'hand4', { lenses: LENS }],
  '観点の id が空': ['test', 'hand4', { lenses: [{ ...LENS, id: '' }] }],
  '観点の name が無い': ['test', 'hand4', { lenses: [{ id: 'x', procedure: '読む' }] }],
  '観点の procedure が空白だけ': ['test', 'hand4', { lenses: [{ ...LENS, procedure: ' ' }] }],
  '観点の id が重複': ['test', 'hand4', { lenses: [LENS, LENS] }],
  'llm の無い手に lenses がある': ['impl', 'hand4', { llm: undefined, repro: false, lenses: [] }],
}
for (const [name, args] of Object.entries(BAD_SPECS)) {
  test(`validateStageSpecs は拒む: ${name}`, () => {
    assert.equal(problems(withHand(...args)).length > 0, true, `${name} を受けた`)
  })
}

// ---------------- loom の run（役の代わりに記録を直に書く） ----------------

const next = (s) => { const n = run(['next', '--state', s.state]); assert.equal(n.code, 0, JSON.stringify(n)); return n.output }
// 手 1・手 3 の対象を files にして確定させる（空なら --target-files を渡さない）。
function makeHand(s, h, files) {
  const r = run(['record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind, ...(files.length ? ['--target-files', JSON.stringify(files)] : [])])
  assert.equal(r.code, 0, JSON.stringify(r))
}
// stage の手 hand の LLM まで進める。test の手 1 の対象は files、手 3 の対象は generated。
function toLlm(s, stage, hand, files, generated = [s.testFile]) {
  for (let i = 0; i < 40; i++) {
    const h = next(s)
    assert.equal(h.action, 'hand', JSON.stringify(h))
    if (h.method === 'llm' && h.stage === stage && h.hand === hand) return h
    if (h.stage === 'test' && (h.hand === 1 || h.hand === 3)) makeHand(s, h, h.hand === 1 ? files : generated)
    else completeHand(s, h)
  }
  assert.fail(`${stage} の手 ${hand} の LLM に届かない`)
}
// 既定の設計の契約と単位の文書を test の手 1 の対象にした run。
function withDesign(t) {
  const s = setupRun(t)
  // audit の計画の照合は、観点が引く goal の文に 12 字以上を求める。
  const goal = path.join(s.state, 'out/goal/goal.json')
  const g = readJson(goal)
  writeFileSync(goal, JSON.stringify({ ...g, goal: g.goal.map((x) => ({ ...x, text: '機能 A が仕様どおりに動く' })) }))
  const out = path.join(s.state, 'out/test')
  return { s, design: path.join(out, 'design.json'), doc: path.join(out, 'docs/U1.md') }
}
const ROW = { unit: 'U1', id: 'TC-1-0123ab', path: 'app.test.mjs', name: 'TC-1-0123ab 足す', state: 'fail', message: 'add が無い' }
function putBefore(s, { run: n, entry, round }, rows = [ROW]) {
  const dir = path.join(s.state, 'out/verify/stages/test')
  mkdirSync(dir, { recursive: true })
  const f = path.join(dir, `before-${n}-${entry}-${round}.json`)
  writeFileSync(f, JSON.stringify({ schema: 1, run: n, entry, round, rows }))
  return f
}
const numbers = (h) => ({ run: h.todo_run, entry: h.entry, round: h.round })
const targetsOf = (h) => Object.values(h.audit.stage_hand.targets).flat()

// ---------------- lenses_file・context_files ----------------

test('観点の欄を持つ手の束は { lenses: [{ id, name, procedure }] } の形の絶対 path のファイルで、欄の無い段の手は今と同じ 2 つの欄だけを返す', (t) => {
  const { s, design } = withDesign(t)
  const h = toLlm(s, 'test', 2, [design])
  assert.deepEqual(Object.keys(h.audit).sort(), ['context_files', 'lenses_file', 'phase', 'stage_hand'])
  assert.equal(path.isAbsolute(h.audit.lenses_file), true)
  assert.equal(path.basename(h.audit.lenses_file), 'lenses-test-h2.json')
  const bundle = readJson(h.audit.lenses_file)
  assert.deepEqual(bundle.lenses.map((l) => Object.keys(l).sort()), bundle.lenses.map(() => ['id', 'name', 'procedure']))

  const p = setupRun(t, { expand: false })
  assert.equal(run(['expand-todo', '--state', p.state]).code, 0)
  assert.deepEqual(Object.keys(toLlm(p, 'prd', 2, []).audit).sort(), ['phase', 'stage_hand'])
})

test('test の手 4 の参照は、段の設計（契約と単位の文書）と、今の run の最も新しい周の VERIFY_BEFORE で、手の対象と重ならない', (t) => {
  const { s, design, doc } = withDesign(t)
  const h1 = toLlm(s, 'test', 4, [design, doc])
  putBefore(s, { ...numbers(h1), run: numbers(h1).run + 1 })
  const first = putBefore(s, numbers(h1))
  assert.deepEqual(next(s).audit.context_files, [design, doc, first].sort())

  // 周 2: 前の周の記録は渡さない。
  const failed = next(s)
  completeHand(s, failed, { findings: [{ id: 'F1', layer: 'test', severity: 'high', claim: '期待値の誤り', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }] })
  const h2 = toLlm(s, 'test', 4, [design, doc])
  assert.equal(h2.round, 2)
  const second = putBefore(s, numbers(h2))
  const now = next(s)
  assert.deepEqual(now.audit.context_files, [design, doc, second].sort())
  assert.ok(targetsOf(now).includes(s.testFile))
  assert.deepEqual(now.audit.context_files.filter((f) => targetsOf(now).includes(f)), [])
})

test('test の手 4 の参照は、別の run の記録と、同じ run の前の入りの（周の大きい）記録を選ばない', (t) => {
  const { s, design, doc } = withDesign(t)
  // impl の層 test の指摘で test に入り直す。
  completeHand(s, toLlm(s, 'impl', 2, [design, doc]), { findings: [{ id: 'F1', layer: 'test', severity: 'high', claim: '期待値の誤り', path: s.testFile, quote: 'assert.equal(add(1, 2), 3)' }] })
  const h = toLlm(s, 'test', 4, [design, doc])
  assert.deepEqual([h.entry, h.round], [2, 1])
  const { run: n } = numbers(h)
  putBefore(s, { run: n + 1, entry: 9, round: 9 })
  assert.deepEqual(next(s).audit.context_files, [design, doc].sort(), '今の run の記録が無ければ、別の run の記録で代えない')
  putBefore(s, { run: n, entry: 1, round: 9 })
  const now = putBefore(s, numbers(h))
  assert.deepEqual(next(s).audit.context_files, [design, doc, now].sort())
})

test('段の設計の文書が手 4 の対象でもあれば、参照から外して対象として読ませる', (t) => {
  const { s, design, doc } = withDesign(t)
  const h = toLlm(s, 'test', 4, [design, doc], [s.testFile, doc])
  assert.equal(targetsOf(h).includes(doc), true)
  assert.deepEqual(h.audit.context_files, [design])
})

test('手 1 の対象も VERIFY_BEFORE も無ければ、参照は空で、next は落ちない', (t) => {
  const { s } = withDesign(t)
  assert.deepEqual(toLlm(s, 'test', 2, []).audit.context_files, [])
  assert.deepEqual(toLlm(s, 'test', 4, []).audit.context_files, [])
})

test('trace を持つ手の参照は、対応表の行が指す fm-run の契約とモデルの本体で、手の対象と重ならない', (t) => {
  if (skipUnlessTools(t)) return
  const quote = '同じ返金要求に対して外部の返金は高々 1 回'
  const s = setupRun(t)
  writeFileSync(s.spec, `# 仕様\n\n- RF-1 [不変条件] ${quote}\n`)
  const { file: design, data } = putTestDesign(s.state, { units: [{ covers: ['RF-1'], cases: [caseOf(1, { spec_ids: ['RF-1'] })] }] })
  const doc = path.join(s.state, 'out/test/docs/U1.md')
  const evidence = path.join(s.state, 'out/fm-run/run-1')
  const r = runRefundFm({ workspace: s.dir, stateDir: evidence, specRel: path.relative(s.dir, s.spec), unitRels: [path.relative(s.dir, doc)], quote, idempotent: true, runId: 'run-1' })
  assert.equal(r.propExec.verdict, '成功')
  const table = path.join(s.dir, 'trace.json')
  const row = { spec_id: 'RF-1', unit: 'U1', property: 'p1', evidence, design_hash: data.units[0].design_hash }
  writeFileSync(table, JSON.stringify({ schema: TRACE_SCHEMA, rows: [row] }))
  const h = toLlm(s, 'test', 2, [design, doc, table])
  assert.equal(h.round, 1, JSON.stringify(h.open_findings))
  const models = readdirSync(path.join(evidence, 'out/models')).map((f) => `out/models/${f}`)
  const bodies = readdirSync(path.join(evidence, 'q')).map((f) => `q/${f}`)
  assert.ok(models.length > 0 && bodies.length > 1)
  assert.deepEqual(h.audit.context_files, ['out/inventory.json', 'out/mapping.json', 'out/result.json', ...models, ...bodies].map((f) => path.join(evidence, f)).sort())
  for (const f of [design, doc, table]) assert.equal(h.audit.context_files.includes(f), false, f)
})

// ---------------- 版 ----------------

test('設計だけ、または VERIFY_BEFORE の中身だけが変わると手 4 の対象の版が変わって LLM が流れ直り、枠（frame）は変わらない', (t) => {
  const { s, design, doc } = withDesign(t)
  const h = toLlm(s, 'test', 4, [design, doc])
  putBefore(s, numbers(h))
  const base = next(s)
  const changed = (label, now) => {
    assert.deepEqual([now.stage, now.hand, now.method], ['test', 4, 'llm'], label)
    assert.notEqual(now.versions.target, base.versions.target, label)
    assert.equal(now.versions.check, base.versions.check, label)
    assert.equal(now.audit.stage_hand.frame, base.audit.stage_hand.frame, label)
  }
  putBefore(s, numbers(h), [{ ...ROW, message: '別の理由で落ちた' }])
  changed('VERIFY_BEFORE', next(s))
  putBefore(s, numbers(h))
  assert.equal(next(s).versions.target, base.versions.target, '中身を戻せば同じ版')
  // 単位の文書だけを変える（契約の files の hash も変わる）。
  putTestDesign(s.state, { units: [{ doc: '# U1\n\n改めた設計\n' }] })
  changed('設計', toLlm(s, 'test', 4, [design, doc]))

  // 確定した後に参照が変われば、同じ手が流れ直る。
  completeHand(s, next(s))
  assert.equal(next(s).check, 'repro')
  putBefore(s, numbers(h), [])
  const again = next(s)
  assert.deepEqual([again.stage, again.hand, again.method], ['test', 4, 'llm'], JSON.stringify(again))
})

test('観点の中身が変わると、その手の検査の版（versions.check）だけが変わる', async (t) => {
  const { s, design } = withDesign(t)
  const base = toLlm(s, 'test', 4, [design])
  // 段の data は凍結されているので、plugin の写しで観点の id だけを変えて同じ黒板を読む。
  const copy = path.join(s.dir, 'plugin')
  cpSync(PLUGIN, copy, { recursive: true, filter: (f) => !/\/(crates|node_modules|target)$/.test(f) })
  const file = path.join(copy, 'skills/loom/scripts/playbooks.mjs')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /'test-oracle'/)
  writeFileSync(file, text.replaceAll("'test-oracle'", "'test-oracle-2'"))
  const { main } = await import(path.join(copy, 'skills/loom/scripts/loom-cli.mjs'))
  const now = main(['next', '--state', s.state])
  assert.equal(now.code, 0, JSON.stringify(now))
  assert.deepEqual([now.output.stage, now.output.hand, now.output.method], ['test', 4, 'llm'])
  assert.notEqual(now.output.versions.check, base.versions.check)
  assert.deepEqual({ ...now.output.versions, check: null }, { ...base.versions, check: null })
})

// ---------------- 本物の audit の CLI ----------------

const auditArgs = (s, h, { bundle = true } = {}) => [
  '--state', s.state, '--repo', s.repo, '--phase', h.audit.phase, '--stage', h.stage, '--stage-hand', JSON.stringify(h.audit.stage_hand),
  ...h.audit.stage_hand.targets[h.stage === 'impl' && h.hand === 2 ? 'design' : h.stage].flatMap((f) => ['--target', f]),
  ...h.audit.context_files.flatMap((f) => ['--context', f]),
  ...(bundle ? ['--lenses', h.audit.lenses_file] : []),
]
// audit を、読む役が全て終わって問いの検証（probe）を求めるまで流し、読む役が受けた観点の id・参照と、全文の役が受けた単位、起動した体数を返す。
async function runAudit(s) {
  const seen = { lenses: new Set(), context: new Set(), units: [] }
  const log = []
  const r = await driveAudit(s.state, {
    file: ({ task }) => { task.lenses.forEach((l) => seen.lenses.add(l.id)); task.context.forEach((c) => seen.context.add(c.path)); return defaultFile(task) },
    full_review: ({ inputs }) => { seen.units.push(...inputs.units); return defaultFullReview() },
  }, { out: s.dir, log, maxSteps: 12 })
  assert.ok(r.probe, JSON.stringify(r.stop))
  return { ...seen, agents: log.length }
}

test('audit の CLI は loom の束と参照を受け、観点と参照を読む役に渡し、起動数は束の無いときと同じ', async (t) => {
  const made = []
  for (const bundle of [true, false]) {
    const { s, design, doc } = withDesign(t)
    putBefore(s, numbers(toLlm(s, 'test', 4, [design, doc])))
    const h = next(s)
    assert.equal(h.audit.context_files.length, 3)
    const i = auditCli('init', ...auditArgs(s, h, { bundle }))
    assert.equal(i.code, 0, JSON.stringify(i))
    made.push({ s, h, ...(await runAudit(s)) })
  }
  const [a, b] = made
  assert.equal(a.lenses.has('test-oracle'), true)
  assert.equal(b.lenses.has('test-oracle'), false)
  for (const f of a.h.audit.context_files) {
    const rel = path.relative(a.s.repo, f)
    assert.equal(a.context.has(rel), true, `読む役の参照に無い: ${rel}`)
    assert.deepEqual([...new Set(a.units.filter((u) => u.path === rel).map((u) => u.context))], [true], rel)
  }
  assert.equal(a.agents, b.agents)
})

test('#261: impl の手 2 の束に依存と分離の観点（boundary-fit）が入り、audit の読む役に届く', async (t) => {
  const { s, design } = withDesign(t)
  const h = toLlm(s, 'impl', 2, [design])
  assert.deepEqual(readJson(h.audit.lenses_file).lenses.map((l) => l.id).sort(), ['boundary-fit', 'model-fit'])
  assert.equal(auditCli('init', ...auditArgs(s, h)).code, 0)
  assert.equal((await runAudit(s)).lenses.has('boundary-fit'), true)
})

test('impl の手 2 の束から手 4 の空の束へ reframe すると、前の観点は読む役に渡らない', async (t) => {
  const { s, design } = withDesign(t)
  const h2 = toLlm(s, 'impl', 2, [design])
  completeHand(s, h2)
  const h4 = toLlm(s, 'impl', 4, [design])
  assert.deepEqual(h4.audit.context_files, [])
  assert.deepEqual(readJson(h4.audit.lenses_file).lenses, [])
  const i = auditCli('init', ...auditArgs(s, h2))
  assert.equal(i.code, 0, JSON.stringify(i))
  assert.equal((await runAudit(s)).lenses.has('model-fit'), true)
  const r = auditCli('reframe', ...auditArgs(s, h4))
  assert.equal(r.code, 0, JSON.stringify(r))
  const after = await runAudit(s)
  assert.ok(after.lenses.size > 0)
  assert.equal(after.lenses.has('model-fit'), false)
})
