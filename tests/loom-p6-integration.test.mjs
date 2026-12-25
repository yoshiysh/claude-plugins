// Issue #417（loom P6）の結合: fix の run が analyze の分析を prd・spec の手 1 の入力に渡し、症状と食い違う既存の PRD・仕様を
// 本物の draft の CLI（init → begin → writer → ingest）で goal に合わせて更新し、spec の合格を経て test の手 1 まで進むこと。
// 期待値の正本は #417 の完了の条件の 1・2 と docs/design/loom-playbook.md「生成物と照らす先」（既存の分析は手 1 の入力で、照らす先にならない）。
// writer の応答（更新した本文と meta）と audit・verify の記録は固定の値を置く。loom の手は loom-cli の next と record-hand で縦に回す。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { KIND, LOOM_CHECKS, findingsFile, readContract, readFindings, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { main as loomMain, staleAuditFor } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { main as draftMain } from '../plugins/loom/skills/draft/scripts/draft-cli.mjs'
import { seedDraftInputs } from './helpers/draft-seed.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'

const run = (argv) => loomMain(argv)
const ok = (r) => {
  assert.equal(r.code, 0, JSON.stringify(r.output ?? r))
  return r.output
}
const putJson = (dir, name, data) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1))
  return path.join(dir, name)
}
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const cite = [{ source: 'request', quote: 'twice を直す' }]
const REPRO = { id: 'AC1', text: 'twice(2) が 4 を返す', cites: cite, kind: 'repro', symptom: { text: 'twice(2) が 5 を返す', cites: cite } }
const DOC_KEYS = { prd: 'requirements/a', spec: 'specifications/a' }
const OLD = {
  prd: '# PRD\n\n## 要求一覧\n\n#### PR-A-001 twice\n\ntwice は x の 2 倍に 1 を足す。\n',
  spec: '# Spec\n\n## 仕様項目\n\n#### SP-A-001 twice\n\ntwice(2) は 5 を返す。\n',
}
// writer の固定の応答: goal（twice(2) が 4）に合わせて更新した本文。
const NEW = {
  prd: '# PRD\n\n## 要求一覧\n\n#### PR-A-001 twice\n\ntwice は x の 2 倍を返さなければならない。\n',
  spec: '# Spec\n\n## 仕様項目\n\n#### SP-A-001 twice\n\ntwice(2) は 4 を返す。\n',
}
const META = { prd: { tbd: [], trace: [{ item_id: 'PR-A-001', kind: 'input', quote: '依頼' }] }, spec: { tbd: [], trace: [{ item_id: 'SP-A-001', kind: 'input', quote: '依頼' }] } }

// 既存の対象（twice が誤った値を返す）と、症状と食い違う既存の PRD・仕様（draft の書く repo の docs/ の下）を持つ fix の黒板。
function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p6-int-')))
  const runsRoot = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (runsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = runsRoot
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs'), hands: [] }
  s.files = { prd: path.join(s.repo, 'docs', `${DOC_KEYS.prd}.md`), spec: path.join(s.repo, 'docs', `${DOC_KEYS.spec}.md`), impl: path.join(s.repo, 'app.mjs') }
  for (const d of [s.state, s.docs, path.dirname(s.files.prd), path.dirname(s.files.spec)]) mkdirSync(d, { recursive: true })
  s.request = path.join(s.docs, 'request.md')
  s.goal = path.join(s.docs, 'goal.md')
  writeFileSync(s.request, 'twice を直す。twice(2) は 4 を返す。\n')
  writeFileSync(s.goal, 'AC1: twice(2) が 4 を返す。\n')
  writeFileSync(s.files.impl, 'export const twice = (x) => x * 2 + 1\n')
  writeFileSync(s.files.prd, OLD.prd)
  writeFileSync(s.files.spec, OLD.spec)
  ok(run([
    'init', '--state', s.state, '--playbook', 'fix', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ prd: [s.files.prd], spec: [s.files.spec] }),
  ]))
  const out = path.join(s.state, 'out', 'goal')
  putJson(out, 'goal.json', {
    schema: 1, text: 'twice を直す', version: 'gv1',
    goal: [{ id: 'G1', text: 'twice(2) が 4 を返す', cites: cite }],
    criteria: [REPRO], constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  })
  putJson(out, 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  ok(run(['expand-todo', '--state', s.state]))
  s.analysis = path.join(s.state, 'out', 'analyze', 'analysis.json')
  return s
}

const at = (o) => ({ stage: o.stage, entry: o.entry, round: o.round, hand: o.hand })
const statesOf = (s) => Object.fromEntries(readTodo(s.state).items.map((i) => [i.stage, i.state]))
function next(s) {
  const h = ok(run(['next', '--state', s.state]))
  s.hands.push(h)
  return h
}
function settle(s, h) {
  assert.equal(h.action, 'hand', JSON.stringify(h))
  if ((h.hand === 2 || h.hand === 4) && !LOOM_CHECKS.includes(h.check)) {
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [], ...goalRows(s.state, h) }
    putJson(path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage), findingsFile(doc), doc)
  }
  return ok(run([
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
  ]))
}

// analyze の生成物（verify の症状の行・分析の設計・既存の分析）を固定の応答として置く。
function writeAnalyze(s, hand) {
  if (hand === 2) putJson(path.join(s.state, 'out', 'analyze'), 'design.json', { schema: 1, targets: ['app.mjs'], viewpoints: ['twice の戻り値'], refs: ['app.mjs', `docs/${DOC_KEYS.spec}.md`] })
  if (hand !== 3) return
  const log = putJson(path.join(s.state, 'verify', 'evidence'), 'twice.json', { stdout: '5' })
  putJson(path.join(s.state, 'out', 'verify'), 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    mode: 'symptom', impl_key: null, checks: { passed: true, key: null, results: [] }, e2e: null, repro: [], numeric: [], before: null, mutants: null, after: null,
    symptom: [{ criterion: 'AC1', goal_version: 'gv1', verdict: 'reproduced', evidence_level: 3, command: 'node -e "twice(2)"', summary: 'twice(2) を動かした', evidence: [{ path: 'evidence/twice.json', description: '標準出力' }] }],
  })
  putJson(path.join(s.state, 'out', 'analyze'), 'analysis.json', {
    schema: 1, behavior: ['twice(2) は 5 を返す'], structure: ['app.mjs が twice を export する'], symptoms: [{ criterion: 'AC1', verdict: 'reproduced' }],
    runs: [{ command: 'node -e "twice(2)"', evidence: [{ base: 'run', path: 'verify/evidence/twice.json', sha256: sha256(log) }] }],
  })
}

// 本物の draft の CLI で既存の文書を更新する（writer の応答は固定の本文）。mark-audited は段の合格の前に loom が流す。
function runDraft(s, stage) {
  seedDraftInputs(s.state, { docs: [{ key: DOC_KEYS[stage] }] })
  const req = path.join(s.dir, `draft-request-${stage}.md`)
  writeFileSync(req, '依頼\n')
  ok(draftMain(['init', '--state', s.state, '--repo', s.repo, '--request', req, '--stage', stage]))
  let writers = 0
  for (let i = 0; i < 5; i += 1) {
    const b = ok(draftMain(['begin', '--state', s.state]))
    if (b.step !== 'writer') break
    for (const u of b.units) {
      for (const doc of u.docs) {
        assert.equal(doc.path, s.files[stage], 'writer は既存の文書の path に書く')
        writeFileSync(doc.path, NEW[stage])
        mkdirSync(path.dirname(doc.meta), { recursive: true })
        writeFileSync(doc.meta, JSON.stringify(META[stage]))
        writers += 1
      }
      const result = putJson(s.dir, `result-${stage}-${u.unit}.json`, { unit: u.unit, changed_items: [], resolutions_digest: u.resolutions_digest })
      ok(draftMain(['ingest', '--state', s.state, '--unit', u.unit, '--result', result]))
    }
  }
  assert.ok(writers > 0, 'draft の writer が流れた')
}

// 段の今の入りの手を全て指摘 0 件で確定し、段を離れた next を返す。各段の手 1 を控える。
function passStage(s, h, first) {
  let x = h
  const { stage, entry } = x
  while (x.action === 'hand' && x.stage === stage && x.entry === entry) {
    if (x.hand === 1) first[stage] = x
    if (stage === 'analyze') writeAnalyze(s, x.hand)
    else if (x.hand === 3) runDraft(s, stage)
    settle(s, x)
    x = next(s)
  }
  return x
}

test('P6 結合: fix の run が分析を prd・spec の手 1 の入力に渡し、本物の draft で既存の PRD・仕様を goal に合わせて更新し、spec の合格から test の手 1 へ進む', (t) => {
  const s = setup(t)
  const first = {}
  let h = next(s)
  assert.deepEqual(at(h), { stage: 'analyze', entry: 1, round: 1, hand: 1 })
  h = passStage(s, h, first)
  assert.equal(statesOf(s).analyze, 'passed')
  assert.deepEqual(at(h), { stage: 'prd', entry: 1, round: 1, hand: 1 })
  const oldSha = { prd: sha256(s.files.prd), spec: sha256(s.files.spec) }
  const analysisRef = [{ path: s.analysis, sha256: sha256(s.analysis) }]
  h = passStage(s, h, first)
  assert.equal(statesOf(s).prd, 'passed')
  assert.deepEqual(at(h), { stage: 'spec', entry: 1, round: 1, hand: 1 })
  h = passStage(s, h, first)
  assert.equal(statesOf(s).spec, 'passed')
  assert.deepEqual(at(h), { stage: 'test', entry: 1, round: 1, hand: 1 })

  // 分析は analyze 以外の段の手 1 の入力になり、既存の PRD・仕様は更新前の指紋で更新の対象として渡る。
  assert.deepEqual(first.analyze.inputs.analysis, [])
  assert.deepEqual(first.prd.inputs, { analysis: analysisRef, update_targets: [{ path: s.files.prd, sha256: oldSha.prd }] })
  assert.deepEqual(first.spec.inputs.analysis, analysisRef)
  assert.deepEqual(first.spec.inputs.update_targets, [{ path: s.files.spec, sha256: oldSha.spec }])
  assert.deepEqual(h.inputs.analysis, analysisRef)

  // 既存の PRD・仕様はそのまま合格にならず、全ての手を通って goal に合わせた本文に更新された。
  assert.equal(readFileSync(s.files.prd, 'utf8'), NEW.prd)
  assert.equal(readFileSync(s.files.spec, 'utf8'), NEW.spec)
  for (const stage of ['prd', 'spec']) {
    assert.deepEqual(s.hands.filter((x) => x.action === 'hand' && x.stage === stage).map((x) => x.hand).filter((v, i, a) => a.indexOf(v) === i), [1, 2, 3, 4])
  }
  // 段の合格の前に loom が流した mark-audited が、spec の書いた版を監査した版として控えた。
  const ds = readContract(s.state, KIND.DRAFT_STATUS)
  assert.equal(ds.stage, 'spec')
  assert.equal(ds.audited_digest, ds.tree_digest)

  // prd の手 2・手 4 の LLM の手の照らす先は goal のままで、分析を含まない（照らす先にならない）。
  const prdLlm = s.hands.filter((x) => x.action === 'hand' && x.stage === 'prd' && x.method === 'llm')
  // 手 3 で対象が変わると手 2 の検査は流し直すので、手 2 の LLM の手は 2 度来うる。どの回も照らす先を確かめる。
  assert.deepEqual([...new Set(prdLlm.map((x) => x.hand))], [2, 4])
  for (const x of prdLlm) {
    assert.deepEqual(x.audit.stage_hand.basis.prd, ['out/goal/goal.json'])
    for (const files of Object.values(x.audit.stage_hand.basis)) assert.ok(!files.includes(s.analysis) && !files.some((f) => f.includes('analyze')), '分析は照らす先に入らない')
  }
  // analyze の手 2・手 4 の LLM の手は、分析の設計の現物の参照（repo の中のファイル）を層 analysis の照らす先に持ち、goal の照らす先は保つ。
  const anaLlm = s.hands.filter((x) => x.action === 'hand' && x.stage === 'analyze' && x.method === 'llm')
  assert.deepEqual([...new Set(anaLlm.map((x) => x.hand))], [2, 4])
  for (const x of anaLlm) {
    assert.deepEqual(x.audit.stage_hand.basis.analysis, ['app.mjs', `docs/${DOC_KEYS.spec}.md`])
    assert.ok(x.audit.stage_hand.basis.goal.length > 0, 'goal の照らす先は保つ')
    // 観点の欄を持たない手は、束も参照も返さない。
    assert.deepEqual(Object.keys(x.audit).sort(), ['phase', 'stage_hand'])
  }
  // 現状の検査は analyze の段の機械検査として記録された。
  assert.ok(readFindings(s.state).some((r) => r.stage === 'analyze' && r.data.check === 'analysis_evidence'))

  // 合格した analyze の照らし直しは、下流の段が正当に変えた現物の参照（spec の文書・app.mjs）と verify の status では古くならない。
  const analyzeStale = () => (staleAuditFor(s.state)?.reasons || []).filter((r) => r.includes('段 analyze'))
  writeFileSync(s.files.impl, 'export const twice = (x) => x * 2\n')
  const vs = path.join(s.state, 'out', 'verify', 'status.json')
  writeFileSync(vs, JSON.stringify({ ...JSON.parse(readFileSync(vs, 'utf8')), mode: 'full', symptom: [] }))
  assert.deepEqual(analyzeStale(), [])
  // 既存の分析の改ざんは今の版で照らすので古くなる。
  const before = readFileSync(s.analysis, 'utf8')
  writeFileSync(s.analysis, before.replace('twice(2) は 5 を返す', 'twice(2) は 4 を返す'))
  assert.ok(analyzeStale().length > 0, '既存の分析の改ざんで analyze が古くなる')
  writeFileSync(s.analysis, before)
  assert.deepEqual(analyzeStale(), [])
  // 証拠のファイルの書き換えも古くなる。
  writeFileSync(path.join(s.state, 'verify', 'evidence', 'twice.json'), '{"stdout":"4"}')
  assert.ok(analyzeStale().length > 0, '証拠のファイルの書き換えで analyze が古くなる')
})

test('P6 結合: analyze の生成物は out/analyze/ の決まった path だけを受け、別のファイルへの差し替えを拒む', (t) => {
  const s = setup(t)
  const other = putJson(s.dir, 'other.json', { schema: 1 })
  const err = (argv) => {
    const r = run(argv)
    assert.notEqual(r.code, 0, JSON.stringify(r.output ?? r))
    return JSON.stringify(r)
  }
  const h = next(s)
  assert.deepEqual(at(h), { stage: 'analyze', entry: 1, round: 1, hand: 1 })
  const base = ['record-hand', '--state', s.state, '--stage', 'analyze', '--entry', '1', '--round', '1', '--subkind', h.subkind]
  assert.match(err([...base, '--hand', '1', '--target-files', JSON.stringify([other])]), /out\/analyze/)
  assert.match(err([...base, '--hand', '1', '--layer-files', JSON.stringify({ analysis: [other] })]), /out\/analyze/)
  mkdirSync(path.join(s.dir, 'state2'))
  assert.match(err([
    'init', '--state', path.join(s.dir, 'state2'), '--playbook', 'fix', '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ analysis: [other] }),
  ]), /--layer-files\.analysis: .*out\/analyze/)
  assert.match(err(['expand-todo', '--state', s.state, '--layer-files', JSON.stringify({ analysis: [other] })]), /out\/analyze/)
})
