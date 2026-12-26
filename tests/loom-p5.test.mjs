// Issue #363（loom P5）: create の playbook の prd・spec の段を共通の driver で回す。期待値の正本は docs/design/loom-playbook.md の P5 の行、
// 「生成物と照らす先」「差し戻し」と、docs/design/prd-spec-split.md の前提 22（再開の持ち越しは runlog からの導出に置き換わる）。
// 段の合格の前に driver が本物の draft の mark-audited を流し、監査した版だけを控える（I6）。手 1 の契約は tests/helpers/doc-design.mjs が置き、
// draft が書き終えて監査の段にいる状態は tests/helpers/draft-finished.mjs が作る（writer の波を流さない）。loom の手は loom-cli の next と record-hand で縦に回す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KIND, LOOM_CHECKS, findingsFile, openLedger, readContract, readSelfRun, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { STAGE_SPECS } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { main as draftMain } from '../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { beforeDocDesign } from './helpers/doc-design.mjs'
import { draftFinished as finishDraft } from './helpers/draft-finished.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DRAFT_CLI = pathToFileURL(path.join(ROOT, 'plugins/loom/skills/draft/scripts/draft-cli.mjs')).href
const run = (argv) => loomMain(argv)
const putJson = (dir, name, data) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1))
  return path.join(dir, name)
}

const draftFinished = (s, stage) => finishDraft(s.state, stage, s.work[stage])
const draftStatus = (s) => readContract(s.state, KIND.DRAFT_STATUS)

const DOC_FILES = { prd: 'requirements/a.md', spec: 'specifications/a.md' }

// create の playbook の黒板。prd・spec は draft が書く repo（段ごとに別）の文書を層のファイルにし、test・impl は外す。layers は init の --layer-files に渡す層。
function setup(t, layers = ['prd', 'spec', 'test', 'impl']) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p5-')))
  const runsRoot = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (runsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = runsRoot
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs'), work: { prd: path.join(dir, 'work-prd'), spec: path.join(dir, 'work-spec') } }
  for (const d of [s.state, s.repo, s.docs, path.join(s.work.prd, 'docs/requirements'), path.join(s.work.spec, 'docs/specifications')]) mkdirSync(d, { recursive: true })
  s.request = path.join(s.docs, 'request.md')
  s.goal = path.join(s.docs, 'goal.md')
  s.files = {
    prd: path.join(s.work.prd, 'docs', DOC_FILES.prd),
    spec: path.join(s.work.spec, 'docs', DOC_FILES.spec),
    test: path.join(s.repo, 'app.test.mjs'),
    impl: path.join(s.repo, 'app.mjs'),
  }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が動く。\n')
  writeFileSync(s.files.prd, '# PRD\n\n## PRD-1 足し算ができる\n\n利用者は 2 つの数を足せる。\n')
  writeFileSync(s.files.spec, '# Spec\n\n## SPEC-1 add\n\nadd(1, 2) は 3 を返す。\n')
  writeFileSync(s.files.test, 'import assert from "node:assert/strict"\n')
  writeFileSync(s.files.impl, 'export const add = (a, b) => a + b\n')
  const init = run([
    'init', '--state', s.state, '--playbook', 'create', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify(Object.fromEntries(layers.map((k) => [k, [s.files[k]]]))),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const out = path.join(s.state, 'out', 'goal')
  putJson(out, 'goal.json', {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  })
  putJson(out, 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  const exp = run(['expand-todo', '--state', s.state, '--skip', 'test:既存のテストを使う', '--skip', 'impl:既存の実装を使う'])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return s
}

const statesOf = (s) => Object.fromEntries(readTodo(s.state).items.map((i) => [i.stage, i.state]))
const rowsOf = (s) => readSelfRun(s.state, 'loom').run.rows
const at = (o) => ({ stage: o.stage, entry: o.entry, round: o.round, hand: o.hand })
function next(s) {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  return n.output
}

// 1 つの手を確定する。検査の手は書き手（audit）の記録を書き、loom の case_coverage は loom が計算する。
function settle(s, h, findings = [], extra = []) {
  assert.equal(h.action, 'hand', JSON.stringify(h))
  const review = h.hand === 2 || h.hand === 4
  const args = [
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []), ...extra,
  ]
  if (review && !LOOM_CHECKS.includes(h.check)) {
    const items = findings.map((f, i) => ({ id: `F${i + 1}`, layer: f.layer, severity: 'block', claim: f.claim, path: s.files[f.layer], quote: f.quote }))
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: items, ...goalRows(s.state, h) }
    putJson(path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage), findingsFile(doc), doc)
  }
  beforeDocDesign(s.state, h)
  const rec = run(args)
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}
// 段の今の入りの手を全て指摘 0 件で確定し、段を離れた next（次の段の手か停止）を返す。手 3 の前に draft が書き終えた状態を置く。
function passStage(s, h, { beforeGenerate = () => draftFinished(s, h.stage) } = {}) {
  let x = h
  const { stage, entry } = h
  while (x.action === 'hand' && x.stage === stage && x.entry === entry) {
    if (x.hand === 3) beforeGenerate(x)
    settle(s, x)
    x = next(s)
  }
  return x
}

test('P5 段の指示: prd・spec の手 1 は設計の担当、手 3 は draft と、合格の前に流す mark-audited を返す（data から。段ごとの分岐でない）', (t) => {
  const s = setup(t)
  let h = next(s)
  assert.deepEqual(at(h), { stage: 'prd', entry: 1, round: 1, hand: 1 })
  assert.deepEqual(h.skill, STAGE_SPECS.prd.designer)
  while (h.hand !== 3) { settle(s, h); h = next(s) }
  assert.deepEqual(h.skill, { skill: 'draft', seal: 'mark-audited' })
  assert.deepEqual(STAGE_SPECS.spec.generator, STAGE_SPECS.prd.generator)
  assert.deepEqual(STAGE_SPECS.spec.designer.skills, ['triage', 'flow', 'settle'])
})

test('P5 2 段の合格: prd・spec が本物の draft の mark-audited で監査した版を控えて合格し、外した test・impl の後に complete する', (t) => {
  const s = setup(t)
  let h = next(s)
  h = passStage(s, h)
  // prd の合格で draft は監査した版を控えた（書き終わりの版と同じ）。
  const afterPrd = draftStatus(s)
  assert.equal(afterPrd.audited_digest, afterPrd.tree_digest)
  assert.equal(afterPrd.work, s.work.prd)
  assert.equal(statesOf(s).prd, 'passed')
  assert.deepEqual(at(h), { stage: 'spec', entry: 1, round: 1, hand: 1 })
  assert.deepEqual(h.skill, STAGE_SPECS.spec.designer)
  h = passStage(s, h)
  const afterSpec = draftStatus(s)
  assert.equal(afterSpec.work, s.work.spec)
  assert.equal(afterSpec.audited_digest, draftMain(['tree-digest', '--state', s.state]).output.tree_digest)
  assert.equal(h.stop, 'complete', JSON.stringify(h))
  assert.deepEqual(statesOf(s), { prd: 'passed', spec: 'passed', test: 'skipped', impl: 'skipped' })
})

test('P5 I6: draft の書き終わりの後に木が変わると、検査を通っても mark-audited が拒み、段を合格にせず止める。木を戻すと同じ周から合格する', (t) => {
  const s = setup(t)
  const original = readFileSync(s.files.prd, 'utf8')
  let h = next(s)
  // draft が書き終えた後、手 3 を確定する前に文書が書き換わる（監査するのは書き換わった木、draft が書いたのは元の木）。
  const stop = passStage(s, h, {
    beforeGenerate: () => {
      draftFinished(s, 'prd')
      writeFileSync(s.files.prd, `${original}\n追記: 監査の前の手直し。\n`)
    },
  })
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.equal(stop.cause, 'insufficient_evidence')
  assert.deepEqual(stop.seal, { skill: 'draft', command: 'mark-audited', stage: 'prd' })
  assert.deepEqual(stop.resume, { stage: 'prd', entry: 1, round: 1, hand: 4 })
  assert.match(stop.reasons[0], /mark-audited/)
  assert.equal(draftStatus(s).audited_digest, null, '拒まれた mark-audited は監査した版を控えない')
  assert.equal(statesOf(s).prd, 'in_progress', '段は合格にならない')
  // 本物の draft の mark-audited も、書き終わりと違う木を拒む（driver の停止は draft の拒否そのもの）。
  const direct = draftMain(['mark-audited', '--state', s.state])
  assert.equal(direct.code, 2, JSON.stringify(direct))
  // 流し直しても同じ停止（todo も記録の行も増やさない）。
  const rows = rowsOf(s).length
  const again = next(s)
  assert.equal(again.stop, 'blocked')
  assert.equal(rowsOf(s).length, rows)
  // 木を draft の書いた版に戻すと、対象の版が変わった最初の検査の手（手 4。手 2 の対象は設計の契約で、文書では変わらない）から同じ入り・周で流し直して合格する（周を数え直さない）。
  writeFileSync(s.files.prd, original)
  h = next(s)
  assert.deepEqual(at(h), { stage: 'prd', entry: 1, round: 1, hand: 4 })
  const after = passStage(s, h)
  assert.equal(statesOf(s).prd, 'passed')
  assert.equal(draftStatus(s).audited_digest, draftStatus(s).tree_digest)
  assert.deepEqual(at(after), { stage: 'spec', entry: 1, round: 1, hand: 1 })
})

test('P5 差し戻し: spec の監査が PRD の層の欠陥を出すと、todo を prd から並べ直して prd の入り 2 の手 1 を返し、spec 以降を未着手に戻す', (t) => {
  const s = setup(t)
  let h = passStage(s, next(s))
  assert.deepEqual(at(h), { stage: 'spec', entry: 1, round: 1, hand: 1 })
  // spec の手 2 の LLM の検査（audit）で、PRD の層の欠陥を引用つきで出す。
  while (!(h.hand === 2 && h.method === 'llm')) { settle(s, h); h = next(s) }
  settle(s, h, [{ layer: 'prd', claim: 'PRD-1 が負の数を扱うかを決めていない', quote: '利用者は 2 つの数を足せる。' }])
  h = next(s)
  assert.deepEqual(at(h), { stage: 'prd', entry: 2, round: 1, hand: 1 })
  assert.deepEqual(statesOf(s), { prd: 'in_progress', spec: 'pending', test: 'skipped', impl: 'skipped' })
  const todo = readTodo(s.state)
  assert.equal(todo.reorders.length, 1)
  const reorder = rowsOf(s).filter((r) => r.kind === 'rework' && r.state === 'reorder')
  assert.equal(reorder.length, 1)
  assert.equal(reorder[0].stage, 'spec')
  assert.ok(reorder[0].refs.includes('from:prd'), JSON.stringify(reorder[0]))
  // prd の手 1 は上流の欠陥を開いた指摘として受ける。
  assert.ok((h.open_findings || []).some((f) => f.layer === 'prd'), JSON.stringify(h.open_findings))
  // prd を直して合格させると spec の入り 2 から流し直し、両方とも監査した版を控えて complete する。
  writeFileSync(s.files.prd, '# PRD\n\n## PRD-1 足し算ができる\n\n利用者は負の数を含む 2 つの数を足せる。\n')
  h = passStage(s, h)
  assert.deepEqual(at(h), { stage: 'spec', entry: 2, round: 1, hand: 1 })
  h = passStage(s, h)
  assert.equal(h.stop, 'complete', JSON.stringify(h))
})

test('P5 再開: 止まった後の next は、周・入り・並べ直しの数を runlog から導いて同じ手から続ける（台帳に数を持ち越さない）', (t) => {
  const s = setup(t)
  let h = passStage(s, next(s))
  while (!(h.hand === 2 && h.method === 'llm')) { settle(s, h); h = next(s) }
  // spec の周 1 を spec の層の指摘で終え、周 2 の手 1 を受ける。
  settle(s, h, [{ layer: 'spec', claim: 'SPEC-1 が戻り値の型を書いていない', quote: 'add(1, 2) は 3 を返す。' }])
  h = next(s)
  assert.deepEqual(at(h), { stage: 'spec', entry: 1, round: 2, hand: 1 })
  // 子が証拠不足で止まった（周に数えない）。台帳の停止の後の next は同じ手を返す。
  const blocked = run(['record-hand', '--state', s.state, '--insufficient-evidence', '--reason', '子の status が読めない'])
  assert.equal(blocked.code, 0, JSON.stringify(blocked))
  const ledger = JSON.parse(readFileSync(path.join(s.state, 'loom', 'ledger.json'), 'utf8'))
  for (const k of ['rounds', 'entries', 'reorders', 'counts']) assert.equal(ledger[k], undefined, `台帳に ${k} を持ち越さない`)
  const resumed = next(s)
  assert.deepEqual(at(resumed), at(h))
  assert.equal(resumed.subject, h.subject)
  assert.equal(readTodo(s.state).reorders.length, 0)
  // 続けて周 2 を合格させると、spec は入り 1 のまま合格して complete する。
  const end = passStage(s, resumed)
  assert.equal(end.stop, 'complete', JSON.stringify(end))
  const reworks = rowsOf(s).filter((r) => r.kind === 'rework' && r.stage === 'spec' && r.state === 'rework')
  assert.equal(reworks.length, 1)
})

// ---------------- 監査した版と書き終わりの版の結び付け（#363 の回帰） ----------------

// 段の手を、手 hand の直前まで（指摘 0 件で）進めて、その手を返す。
function upTo(s, h, hand) {
  let x = h
  while (!(x.action === 'hand' && x.hand === hand)) { settle(s, x); x = next(s) }
  return x
}
const recordRaw = (s, h) => run([
  'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
])

test('P5 I6: draft の status が無ければ手 3 を受けず、段は合格しない（旧い迂回を残さない）', (t) => {
  const s = setup(t)
  const h3 = upTo(s, next(s), 3)
  const r = recordRaw(s, h3)
  assert.notEqual(r.code, 0, JSON.stringify(r))
  assert.match(r.output.error, /status が無い/)
  assert.equal(statesOf(s).prd, 'in_progress')
  assert.equal(draftStatus(s), null)
})

test('P5 I6: 手 4 の後に draft の status が手 3 で結んだ版から変われば控えず止める。木が変われば合格せず検査から流し直す', (t) => {
  const s = setup(t)
  let h = upTo(s, next(s), 3)
  draftFinished(s, 'prd')
  const st = draftStatus(s)
  settle(s, h)
  h = next(s)
  assert.equal(h.hand, 4)
  // 手 4 を確定するたびに、段の終わりの判断（next）の前に status を別の書き終わりの版へ差し替える。手 4 が残っていれば戻して続ける。
  const D = openLedger(DRAFT_CLI, s.state)
  let stop
  for (;;) {
    settle(s, h)
    D.writeContract('status.json', { ...st, tree_digest: 'f'.repeat(16) })
    const n = next(s)
    if (!(n.action === 'hand' && n.hand === 4)) { stop = n; break }
    D.writeContract('status.json', st)
    h = n
  }
  assert.equal(stop.stop, 'blocked', JSON.stringify(stop))
  assert.match(stop.reasons[0], /手 3 で結んだ版/)
  assert.equal(draftStatus(s).audited_digest, null, '結んでいない版を控えない')
  assert.equal(statesOf(s).prd, 'in_progress')
  // 木を書き直して draft が書き終わり直しても、段は合格せず、対象の版が変わった検査の手から流し直す。
  writeFileSync(s.files.prd, `${readFileSync(s.files.prd, 'utf8')}\n監査の後の書き直し。\n`)
  draftFinished(s, 'prd')
  const again = next(s)
  assert.equal(again.action, 'hand', JSON.stringify(again))
  assert.equal(again.hand, 4)
  assert.equal(draftStatus(s).audited_digest, null)
  assert.equal(statesOf(s).prd, 'in_progress')
})

test('P5 I6: prd を控えた後の status のままでは、spec の手 3 を受けない（古い PRD の status で spec を控えない）', (t) => {
  const s = setup(t)
  let h = passStage(s, next(s))
  assert.equal(h.stage, 'spec')
  h = upTo(s, h, 3)
  // init に --stage を渡さない run の status は段の印を持たず、文書の置き場だけで見分ける。
  const { stage, ...unstaged } = draftStatus(s)
  assert.equal(stage, 'prd')
  openLedger(DRAFT_CLI, s.state).writeContract('status.json', unstaged)
  const r = recordRaw(s, h)
  assert.notEqual(r.code, 0, JSON.stringify(r))
  assert.match(r.output.error, /docs の下に無い/)
  assert.equal(statesOf(s).spec, 'in_progress')
})

test('P5 I6: 手 4 の対象（stage_artifacts）が draft の repo の docs/ の外なら手 3 を受けない', (t) => {
  const s = setup(t)
  const h3 = upTo(s, next(s), 3)
  draftFinished(s, 'prd')
  const r = run([
    'record-hand', '--state', s.state, '--stage', 'prd', '--entry', String(h3.entry), '--round', String(h3.round), '--hand', '3', '--subkind', h3.subkind,
    '--target-files', JSON.stringify([s.files.spec]),
  ])
  assert.notEqual(r.code, 0, JSON.stringify(r))
  assert.match(r.output.error, /下に無い/)
})

test('P5 I6: 同じ repo の下でも、段 prd と記した draft の status では spec の手 3 を受けない（stage で古い PRD を拒む）', (t) => {
  const s = setup(t)
  let h = passStage(s, next(s))
  assert.equal(h.stage, 'spec')
  h = upTo(s, h, 3)
  // spec の対象を含む repo で書き終えた、ただし段 prd の status（repo の照合だけでは見分けられない）。
  draftFinished(s, 'spec')
  const D = openLedger(DRAFT_CLI, s.state)
  D.writeContract('status.json', { ...draftStatus(s), stage: 'prd' })
  const r = recordRaw(s, h)
  assert.notEqual(r.code, 0, JSON.stringify(r))
  assert.match(r.output.error, /段 prd のもの/)
  assert.equal(statesOf(s).spec, 'in_progress')
  // 段が合う status なら同じ手を受ける。
  D.writeContract('status.json', { ...draftStatus(s), stage: 'spec' })
  const ok = recordRaw(s, h)
  assert.equal(ok.code, 0, JSON.stringify(ok))
})

// plugins/loom/skills/loom/references/create.md「通し」の 4: init で prd・spec の層を渡さない run の手 3 の引数。
test('P5 手 3 の引数: 対象も層も渡さない prd の手 3 は拒み、手順どおりに渡すと spec の段の照らす先に PRD が入る', (t) => {
  const s = setup(t, ['test', 'impl'])
  let h = upTo(s, next(s), 3)
  draftFinished(s, 'prd')
  const missing = recordRaw(s, h)
  assert.equal(missing.code, 2, JSON.stringify(missing))
  assert.match(missing.output.error, /手 4 の対象のファイルが無い/)
  settle(s, h, [], ['--target-files', JSON.stringify([s.files.prd]), '--layer-files', JSON.stringify({ prd: [s.files.prd] })])
  h = passStage(s, next(s))
  assert.equal(h.stage, 'spec')
  while (h.method !== 'llm') { settle(s, h); h = next(s) }
  assert.equal(h.stage, 'spec')
  assert.deepEqual(h.audit.stage_hand.basis.spec, [s.files.prd])
})
