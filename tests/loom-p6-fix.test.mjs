// Issue #417（loom P6）: fix の playbook の analyze の段と、既存の分析を後の段の手 1 の入力にすること。期待値の正本は docs/design/loom-playbook.md の P6 の行、
// 「生成物と照らす先」の analyze の行と機械検証の表（分析の設計・既存の分析）、「利用者へ返すとき」の終わる返し（層 goal）。
// loom の手は loom-cli の next と record-hand で縦に回す。verify の症状の行は verify の status（契約）として置き、分析は out/analyze/ の契約として置く。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LOOM_CHECKS, findingsFile, readFindings, readTodo } from '../plugins/loom/skills/ledger/scripts/api.mjs'
import { STAGE_SPECS } from '../plugins/loom/skills/loom/scripts/playbooks.mjs'
import { settlingRows } from '../plugins/loom/skills/loom/scripts/stage-driver.mjs'
import { main as loomMain } from '../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './helpers/goal-inputs.mjs'
import { goalRows } from './helpers/goal-rows.mjs'

const run = (argv) => loomMain(argv)
const putJson = (dir, name, data) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, name), JSON.stringify(data, null, 1))
  return path.join(dir, name)
}
const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const cite = [{ source: 'request', quote: 'twice を直す' }]
const REPRO = { id: 'AC1', text: 'twice(2) が 4 を返す', cites: cite, kind: 'repro', symptom: { text: 'twice(2) が 5 を返す', cites: cite } }
const REPRO3 = { ...REPRO, id: 'AC3', text: 'twice(3) が 6 を返す' }
const INVARIANT = { id: 'AC2', text: 'twice は副作用を持たない', cites: cite, kind: 'invariant' }

// 既存の対象（twice が誤った値を返す）と、症状と食い違う既存の PRD・仕様を持つ fix の黒板。再現の基準があるので test・impl は外さない（この試験では届かない）。
function setup(t, { criteria = [REPRO], initPlaybook = 'fix' } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-p6-')))
  const runsRoot = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (runsRoot === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = runsRoot
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs'), outputs: [] }
  for (const d of [s.state, path.join(s.repo, 'docs'), s.docs]) mkdirSync(d, { recursive: true })
  s.request = path.join(s.docs, 'request.md')
  s.goal = path.join(s.docs, 'goal.md')
  s.files = { prd: path.join(s.repo, 'docs', 'prd.md'), spec: path.join(s.repo, 'docs', 'spec.md'), impl: path.join(s.repo, 'app.mjs') }
  writeFileSync(s.request, 'twice を直す。twice(2) は 4 を返す。\n')
  writeFileSync(s.goal, 'AC1: twice(2) が 4 を返す。\n')
  writeFileSync(s.files.impl, 'export const twice = (x) => x * 2 + 1\n')
  // 既存の PRD・仕様は今の振る舞い（2x+1）を正しいとして書いている（症状と食い違う）。
  writeFileSync(s.files.prd, '# PRD\n\n## PRD-1 twice\n\ntwice は x の 2 倍に 1 を足す。\n')
  writeFileSync(s.files.spec, '# Spec\n\n## SPEC-1 twice\n\ntwice(2) は 5 を返す。\n')
  const init = run([
    'init', '--state', s.state, '--playbook', initPlaybook, '--repo', s.repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ prd: [s.files.prd], spec: [s.files.spec] }),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const out = path.join(s.state, 'out', 'goal')
  putJson(out, 'goal.json', {
    schema: 1, text: 'twice を直す', version: 'gv1',
    goal: [{ id: 'G1', text: 'twice(2) が 4 を返す', cites: cite }],
    criteria, constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
  })
  putJson(out, 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  })
  putGoalRequest(s.state, s.request)
  const exp = run(['expand-todo', '--state', s.state, ...(initPlaybook === 'fix' ? [] : ['--playbook', 'fix'])])
  assert.equal(exp.code, 0, JSON.stringify(exp))
  s.analyze = { design: path.join(s.state, 'out', 'analyze', 'design.json'), analysis: path.join(s.state, 'out', 'analyze', 'analysis.json') }
  return s
}

const at = (o) => ({ stage: o.stage, entry: o.entry, round: o.round, hand: o.hand })
const statesOf = (s) => Object.fromEntries(readTodo(s.state).items.map((i) => [i.stage, i.state]))
function next(s) {
  const n = run(['next', '--state', s.state])
  assert.equal(n.code, 0, JSON.stringify(n))
  s.outputs.push(n.output)
  return n.output
}
function recordArgs(s, h, extra = []) {
  return [
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round), '--hand', String(h.hand), '--subkind', h.subkind,
    ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []), ...extra,
  ]
}
// 1 つの手を確定する。audit・verify の検査の手は書き手の記録（指摘 0 件）を置き、loom の機械検査は loom が計算する。
function settle(s, h) {
  assert.equal(h.action, 'hand', JSON.stringify(h))
  if ((h.hand === 2 || h.hand === 4) && !LOOM_CHECKS.includes(h.check)) {
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings: [], ...goalRows(s.state, h) }
    putJson(path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage), findingsFile(doc), doc)
  }
  const rec = run(recordArgs(s, h))
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

// 分析の担当が書く分析の設計。
const writeDesign = (s, over = {}) => putJson(path.dirname(s.analyze.design), 'design.json', {
  schema: 1, targets: ['app.mjs'], viewpoints: ['twice の戻り値', '呼び出し側'], refs: ['app.mjs', 'docs/spec.md'], ...over,
})
// verify が症状を動かして記録した行（verify の status）。verdict が null なら行を置かない。rows は基準ごとの行を直接置く（証拠なしは evidence: []、command なしは ''。verify の書く形）。
const VCMD = 'node -e "import(\'./app.mjs\').then(m=>console.log(m.twice(2)))"'
function writeVerify(s, verdict = 'reproduced', { command = VCMD, evidencePath = 'evidence/twice.json', rows } = {}) {
  const log = putJson(path.join(s.state, 'verify', 'evidence'), 'twice.json', { stdout: verdict === 'reproduced' ? '5' : '4' })
  putJson(path.join(s.state, 'out', 'verify'), 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['完了'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    mode: 'symptom', impl_key: null, checks: { passed: true, key: null, results: [] }, e2e: null, repro: [], numeric: [], before: null, mutants: null, after: null,
    symptom: rows ? rows.map((r) => ({ goal_version: 'gv1', evidence_level: 3, summary: 'twice を動かした', ...r })) : verdict ? [{ criterion: 'AC1', goal_version: 'gv1', verdict, evidence_level: 3, command, summary: 'twice(2) を動かした', evidence: [{ path: evidencePath, description: '標準出力' }] }] : [],
  })
  return log
}
// 分析の担当が書く既存の分析。runs の証拠は黒板（run）からの相対 path と指紋で持つ。
function writeAnalysis(s, { symptoms = [{ criterion: 'AC1', verdict: 'reproduced' }], runs } = {}) {
  const rel = path.join('verify', 'evidence', 'twice.json')
  return putJson(path.dirname(s.analyze.analysis), 'analysis.json', {
    schema: 1, behavior: ['twice(2) は 5 を返す'], structure: ['app.mjs が twice を export する'], symptoms,
    runs: runs ?? [{ command: VCMD, evidence: [{ base: 'run', path: rel, sha256: sha256(path.join(s.state, rel)) }] }],
  })
}

// analyze の手 1 から手 4 の機械検査の手の直前まで進める（手 2 は分析の設計を置いて通す）。
function toEvidenceHand(s) {
  let h = next(s)
  assert.deepEqual(at(h), { stage: 'analyze', entry: 1, round: 1, hand: 1 })
  settle(s, h)
  h = next(s)
  assert.equal(h.check, 'analysis_design')
  writeDesign(s)
  settle(s, h)
  h = next(s)
  assert.equal(h.method, 'llm')
  settle(s, h)
  h = next(s)
  assert.equal(h.hand, 3)
  settle(s, h)
  h = next(s)
  assert.deepEqual({ hand: h.hand, check: h.check, method: h.method }, { hand: 4, check: 'analysis_evidence', method: 'machine' })
  return h
}
// 手 4 の機械検査を確定し、その記録の指摘を返す。
function recordEvidence(s, h) {
  settle(s, h)
  const rec = readFindings(s.state).find((r) => r.stage === 'analyze' && r.data.hand === 4 && r.data.check === 'analysis_evidence' && r.data.round === h.round)
  assert.ok(rec, '手 4 の機械検査の記録が黒板にある')
  return rec.data.findings
}
// 段 analyze を指摘 0 件で通し、次の段の手を返す。
function passAnalyze(s) {
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'reproduced')
  writeAnalysis(s)
  assert.deepEqual(recordEvidence(s, h4), [])
  let h = next(s)
  while (h.action === 'hand' && h.stage === 'analyze') { settle(s, h); h = next(s) }
  return h
}

test('P6 fix の段の並び: analyze → prd → spec → test → impl で、analyze の手 2・手 4 は loom の計算する機械検査を持つ', () => {
  assert.deepEqual(STAGE_SPECS.analyze.checks.hand2.machine, ['analysis_design'])
  assert.deepEqual(STAGE_SPECS.analyze.checks.hand4.machine, ['analysis_evidence'])
  assert.ok(LOOM_CHECKS.includes('analysis_design') && LOOM_CHECKS.includes('analysis_evidence'))
  assert.ok(!STAGE_SPECS.prd.basis.includes('analysis') && !STAGE_SPECS.spec.basis.includes('analysis'), '既存の分析は照らす先にならない')
})

test('P6 分析を入力に PRD・仕様を更新する: analyze の合格後、prd の手 1 は分析を path と指紋で入力に、症状と食い違う既存の PRD を更新の対象に受け、照らす先は goal のまま', (t) => {
  const s = setup(t)
  let h = passAnalyze(s)
  assert.equal(statesOf(s).analyze, 'passed')
  assert.deepEqual(at(h), { stage: 'prd', entry: 1, round: 1, hand: 1 })
  assert.deepEqual(h.inputs.analysis, [{ path: s.analyze.analysis, sha256: sha256(s.analyze.analysis) }])
  assert.deepEqual(h.inputs.update_targets, [{ path: s.files.prd, sha256: sha256(s.files.prd) }])
  // 分析の中身が変わっても prd の照らす先の版は変わらない（照らす先は goal だけ）。入力の指紋は変わる。
  const basis = h.versions.basis
  writeFileSync(s.analyze.analysis, readFileSync(s.analyze.analysis, 'utf8').replace('5 を返す', '5 を返す（再確認）'))
  h = next(s)
  assert.deepEqual(at(h), { stage: 'prd', entry: 1, round: 1, hand: 1 })
  assert.equal(h.versions.basis, basis)
  assert.equal(h.inputs.analysis[0].sha256, sha256(s.analyze.analysis))
  // prd の手 2・手 4 の LLM の手の照らす先は goal の本文で、分析を含まない。
  settle(s, h)
  h = next(s)
  assert.equal(h.check, 'case_coverage')
  settle(s, h)
  h = next(s)
  assert.equal(h.method, 'llm')
  assert.deepEqual(h.audit.stage_hand.basis.prd, ['out/goal/goal.json'])
  for (const files of Object.values(h.audit.stage_hand.basis)) assert.ok(!files.includes(s.analyze.analysis), '分析はどの層の照らす先にも入らない')
})

test('P6 analyze の手 4: 動かした記録の無い分析を機械検査が拒み（層 analysis）、goal の返しでなく analyze の差し戻しになる', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  writeAnalysis(s, { symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }], runs: [] })
  const f = recordEvidence(s, h4)
  assert.ok(f.every((x) => x.layer === 'analysis'), JSON.stringify(f))
  assert.match(f[0].claim, /動かした記録（runs）が無い/)
  const h = next(s)
  assert.deepEqual(at(h), { stage: 'analyze', entry: 1, round: 2, hand: 1 }, '層 goal の停止でなく analyze の 2 周目')
})

test('P6 analyze の手 4: 証拠のファイルの欠け・改ざん・絶対 path・.. を含む path・repo 起点をそれぞれ拒む', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  const log = writeVerify(s, 'reproduced')
  writeAnalysis(s, {
    runs: [
      { command: 'a', evidence: [{ base: 'run', path: 'verify/evidence/missing.json', sha256: '0'.repeat(64) }] },
      { command: 'b', evidence: [{ base: 'run', path: 'verify/evidence/twice.json', sha256: '1'.repeat(64) }] },
      { command: 'c', evidence: [{ base: 'run', path: log, sha256: sha256(log) }] },
      { command: 'd', evidence: [{ base: 'run', path: '../state/verify/evidence/twice.json', sha256: sha256(log) }] },
      { command: 'e', evidence: [{ base: 'repo', path: 'app.mjs', sha256: sha256(s.files.impl) }] },
    ],
  })
  const all = recordEvidence(s, h4).map((x) => `${x.layer}:${x.claim}`)
  const claims = all.filter((c) => /動かした記録 \d/.test(c))
  assert.equal(claims.length, 5, all.join('\n'))
  assert.ok(all.some((c) => /^analysis:.*指紋付きで持つ動かした記録が分析に無い/.test(c)), '関係の無い実行では verify の行に対応しない')
  assert.match(claims[0], /^analysis:.*missing\.json が無い/)
  assert.match(claims[1], /^analysis:.*指紋が記録と違う/)
  assert.match(claims[2], /^analysis:.*絶対 path は受けない/)
  assert.match(claims[3], /^analysis:.*\.\. を含む path は受けない/)
  assert.match(claims[4], /^analysis:.*base は run だけ: repo/, '下流の段が変える repo のファイルは証拠にしない')
})

test('P6 analyze の手 4: verify に症状の記録が無い・分析の症状が verify と違うときは層 analysis で、goal の返しにならない', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, null)
  writeAnalysis(s, { symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }] })
  const f = recordEvidence(s, h4)
  assert.deepEqual(f.map((x) => x.layer), ['analysis'])
  assert.match(f[0].claim, /AC1 の症状の記録が verify に無い/)
  assert.equal(next(s).round, 2)

  const s2 = setup(t)
  const g4 = toEvidenceHand(s2)
  writeVerify(s2, 'reproduced')
  writeAnalysis(s2, { symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }] })
  assert.match(recordEvidence(s2, g4)[0].claim, /分析の症状（not_reproduced）が verify の記録（reproduced）と違う/)
})

test('P6 analyze の機械検査は loom が計算し、呼び手の --findings-file を受けない（偽の指摘 0 件で進められない）', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  const fake = putJson(s.dir, 'fake.json', [])
  const rec = run(recordArgs(s, h4, ['--findings-file', fake]))
  assert.notEqual(rec.code, 0)
  assert.match(JSON.stringify(rec), /analysis_evidence の指摘は loom が対象と証拠から計算する/)
  // 分析を置かずに確定すると欠けの指摘が残り、LLM の手（audit が合格と書いても）へ進まず周が閉じる。
  assert.equal(recordEvidence(s, h4)[0].layer, 'analysis')
  const h = next(s)
  assert.deepEqual(at(h), { stage: 'analyze', entry: 1, round: 2, hand: 1 })
})

test('P6 analyze の手 2: 対象・観点・現物参照の無い設計と、repo に無い参照を拒む', (t) => {
  const s = setup(t)
  let h = next(s)
  settle(s, h)
  h = next(s)
  writeDesign(s, { viewpoints: [], refs: ['nope.mjs', '/etc/passwd'] })
  settle(s, h)
  const rec = readFindings(s.state).find((r) => r.stage === 'analyze' && r.data.check === 'analysis_design')
  const claims = rec.data.findings.map((x) => x.claim)
  assert.ok(claims.some((c) => /観点（viewpoints）が無い/.test(c)), claims.join('\n'))
  assert.ok(claims.some((c) => /nope\.mjs が repo に無い/.test(c)))
  assert.ok(claims.some((c) => /絶対 path は受けない/.test(c)))
  assert.deepEqual(at(next(s)), { stage: 'analyze', entry: 1, round: 2, hand: 1 })
})

test('P6 未再現の症状: goal の再現の基準の症状が verify で起きなければ、run は層 goal の返し（goal_layer_finding）で終わる', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  writeAnalysis(s, { symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }] })
  const f = recordEvidence(s, h4)
  assert.deepEqual(f.map((x) => x.layer), ['goal'])
  assert.match(f[0].claim, /AC1 の症状が既存の対象で起きなかった/)
  const n = next(s)
  assert.deepEqual({ stop: n.stop, cause: n.cause }, { stop: 'failed', cause: 'goal_layer_finding' })
})

test('P6 未再現の返しは再現の基準で判定できた行だけ: not_applicable と、再現の基準の無い goal（invariant だけ）では goal の返しにならない', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_applicable')
  writeAnalysis(s, { symptoms: [{ criterion: 'AC1', verdict: 'not_applicable' }] })
  assert.deepEqual(recordEvidence(s, h4), [])
  assert.equal(next(s).method, 'llm', '止まらず手 4 の LLM の手へ進む')

  const s2 = setup(t, { criteria: [INVARIANT] })
  const g4 = toEvidenceHand(s2)
  writeVerify(s2, 'not_reproduced')
  writeAnalysis(s2, { symptoms: [] })
  assert.deepEqual(recordEvidence(s2, g4), [])
  assert.equal(next(s2).method, 'llm')
})

test('P6 現状の検査と症状は analyze の段の生成物で、mode update の設計の前の段（baseline の audit・verify の symptom）は走らない', (t) => {
  const s = setup(t)
  passAnalyze(s)
  for (const o of s.outputs) {
    assert.notEqual(o.phase, 'baseline', JSON.stringify(o))
    assert.notEqual(o.mode, 'symptom', JSON.stringify(o))
    assert.ok(!['baseline_goal_halt', 'symptom_halt'].includes(o.action))
  }
  assert.ok(s.outputs.every((o) => o.action !== 'hand' || ['analyze', 'prd'].includes(o.stage)))
})

test('P6 analyze の手 3 は verify の complete でだけ確定し、verify が止まっている間や別のスキルの complete では確定しない（#472）', () => {
  const start = { seq: 1, kind: 'start', stage: 'analyze', attempt: 'a1', refs: ['hand:3', 'subkind:generate'] }
  const row = (skill, state) => ({ kind: 'child', attempt: `a1/${skill}`, state })
  const status = (stop) => ({ stopped: { stop, reasons: ['x'] } })
  assert.deepEqual(settlingRows({ start, rows: [row('verify', 'needs_input')], snap: { verifyStatus: status('needs_input') } }), [])
  assert.deepEqual(settlingRows({ start, rows: [row('audit', 'complete')], snap: { audits: { 'analyze-h3': status('complete') } } }), [])
  const done = row('verify', 'complete')
  assert.deepEqual(settlingRows({ start, rows: [done], snap: { verifyStatus: status('complete') } }), [done])
})

// #417 の強化: goal の返しは verify の行と同じ実行の証拠にだけ依る。関係の無い証拠や壊れた分析からは返さない。
const goalLess = (f) => assert.ok(f.length && f.every((x) => x.layer === 'analysis'), JSON.stringify(f))

test('P6 未再現でも、分析の動かした記録が verify の実行（コマンドと証拠）と対応しなければ goal の返しにならない', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  const sym = [{ criterion: 'AC1', verdict: 'not_reproduced' }]
  // 別のコマンドで同じ証拠
  const rel = path.join('verify', 'evidence', 'twice.json')
  writeAnalysis(s, { symptoms: sym, runs: [{ command: 'echo unrelated', evidence: [{ base: 'run', path: rel, sha256: sha256(path.join(s.state, rel)) }] }] })
  let f = recordEvidence(s, h4)
  goalLess(f)
  assert.match(f[0].claim, /指紋付きで持つ動かした記録が分析に無い/)
  assert.equal(next(s).round, 2)

  // 同じコマンドで関係の無い証拠
  const s2 = setup(t)
  const g4 = toEvidenceHand(s2)
  writeVerify(s2, 'not_reproduced')
  writeFileSync(path.join(s2.state, 'other.txt'), 'x\n')
  writeAnalysis(s2, { symptoms: sym, runs: [{ command: VCMD, evidence: [{ base: 'run', path: 'other.txt', sha256: sha256(path.join(s2.state, 'other.txt')) }] }] })
  f = recordEvidence(s2, g4)
  goalLess(f)
  assert.match(f[0].claim, /指紋付きで持つ動かした記録が分析に無い/)
})

test('P6 verify の行の証拠は evidence/… の形だけを黒板の verify/evidence/… と対応させ、verify の書かない形は拒む', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  const sym = [{ criterion: 'AC1', verdict: 'not_reproduced' }]
  writeAnalysis(s, { symptoms: sym })
  assert.deepEqual(recordEvidence(s, h4).map((x) => x.layer), ['goal'])

  // 黒板の外・中の絶対 path、evidence/ で始まらない相対 path、.. で抜ける path
  for (const bad of [(x) => putJson(x.dir, 'outside.json', {}), (x) => path.join(x.state, 'verify', 'evidence', 'twice.json'), () => 'out/analyze/analysis.json', () => 'evidence/../ledger.json']) {
    const s2 = setup(t)
    const g4 = toEvidenceHand(s2)
    const evidencePath = bad(s2)
    writeVerify(s2, 'not_reproduced', { evidencePath })
    writeAnalysis(s2, { symptoms: sym })
    const f = recordEvidence(s2, g4)
    goalLess(f)
    assert.ok(f.some((x) => /verify の証拠の path が evidence\/ の下の相対 path でない/.test(x.claim)), `${evidencePath}: ${JSON.stringify(f)}`)
  }
})

test('P6 証拠がディレクトリ・黒板の外への symlink なら例外（EISDIR）でなく層 analysis の指摘にする', async (t) => {
  const { symlinkSync } = await import('node:fs')
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  mkdirSync(path.join(s.state, 'verify', 'evidence', 'dir'), { recursive: true })
  const secret = putJson(s.dir, 'secret.json', { x: 1 })
  symlinkSync(secret, path.join(s.state, 'verify', 'evidence', 'link.json'))
  writeAnalysis(s, {
    symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }],
    runs: [
      { command: VCMD, evidence: [{ base: 'run', path: 'verify/evidence/dir', sha256: '0'.repeat(64) }] },
      { command: VCMD, evidence: [{ base: 'run', path: 'verify/evidence/link.json', sha256: sha256(secret) }] },
    ],
  })
  const f = recordEvidence(s, h4)
  goalLess(f)
  assert.ok(f.some((x) => /dir が通常のファイルでない/.test(x.claim)), JSON.stringify(f))
  assert.ok(f.some((x) => /link\.json の実体が起点の外にある/.test(x.claim)), JSON.stringify(f))
})

test('P6 既存の分析の形（schema・behavior・structure・symptoms）が欠ければ層 analysis で、goal の返しにならない', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced')
  const rel = path.join('verify', 'evidence', 'twice.json')
  putJson(path.dirname(s.analyze.analysis), 'analysis.json', {
    schema: 2, behavior: [], structure: [''], symptoms: [{ criterion: 'AC1', verdict: 'maybe' }],
    runs: [{ command: VCMD, evidence: [{ base: 'run', path: rel, sha256: sha256(path.join(s.state, rel)) }] }],
  })
  const claims = recordEvidence(s, h4).map((x) => `${x.layer}:${x.claim}`)
  for (const re of [/schema が 1 でない/, /振る舞い（behavior）/, /構造（structure）/, /症状 1 に基準か判定/]) assert.ok(claims.some((c) => re.test(c)), `${re}\n${claims.join('\n')}`)
  assert.ok(claims.every((c) => c.startsWith('analysis:')))
})

test('P6 verify の行の証拠が黒板に無ければ層 analysis で、goal の返しにならない', (t) => {
  const s = setup(t)
  const h4 = toEvidenceHand(s)
  writeVerify(s, 'not_reproduced', { evidencePath: 'evidence/gone.json' })
  writeAnalysis(s, { symptoms: [{ criterion: 'AC1', verdict: 'not_reproduced' }] })
  const f = recordEvidence(s, h4)
  goalLess(f)
  assert.ok(f.some((x) => /verify\/evidence\/gone\.json が黒板に通常のファイルとして無い/.test(x.claim)), JSON.stringify(f))
})

test('P6 create で初期化した台帳を expand-todo --playbook fix で fix にしても、analyze は out/analyze/ の既定の path で回り、置かれていない分析を在るとして数えない', (t) => {
  const s = setup(t, { initPlaybook: 'create' })
  assert.equal(readTodo(s.state).items[0].stage, 'analyze')
  assert.equal(statesOf(s).analyze, 'pending')
  const h = passAnalyze(s)
  assert.equal(h.stage, 'prd', JSON.stringify(h))
})

// verify の契約が command と証拠を必須にするのは reproduced だけ。それ以外の行の欠けを理由に差し戻さず、判定できた未再現だけを goal へ返す。
// rows は verify の行（command なしは ''、証拠なしは省略）、runs は分析の [command, 証拠]。said を省くと分析の症状は verify の行と同じ。
const EV = 'evidence/twice.json'
const nr = (id, command, evidence) => ({ id, verdict: 'not_reproduced', command, evidence })
const na = (id, command, evidence) => ({ id, verdict: 'not_applicable', command, evidence })
const rp = (id, command, evidence) => ({ id, verdict: 'reproduced', command, evidence })
const UNMATCHED = (id) => new RegExp(`${id} .*動かした記録が分析に無い`)
const NO_RUNS = /動かした記録（runs）が無い/
// 空として許すのは配列 [] だけ。欄の欠落と配列でない値は、空でよい行でも形の欠け。
const NOT_ARRAYS = [['欠落', undefined], ['null', null], ['文字列', ''], ['オブジェクト', {}]]
const EVIDENCE_CASES = [
  // 判定できた未再現（command あり）で証拠なし: 同じ command の runs があれば goal
  { name: '未再現・command あり・証拠なし、同じ command の runs（証拠なし）', rows: [nr('AC1', VCMD)], runs: [[VCMD]], goal: ['AC1'] },
  { name: '未再現・command あり・証拠なし、同じ command の runs（証拠あり）', rows: [nr('AC1', VCMD)], runs: [[VCMD, EV]], goal: ['AC1'] },
  { name: '未再現・command あり・証拠なし、別の command の runs だけ', rows: [nr('AC1', VCMD)], runs: [['echo other', EV]], analysis: [/AC1/] },
  { name: '未再現・command あり・証拠なし、runs が空', rows: [nr('AC1', VCMD)], runs: [], analysis: [NO_RUNS] },
  { name: '未再現・command あり・証拠なし、証拠の無い無関係の runs が混ざる', rows: [nr('AC1', VCMD)], runs: [[VCMD], ['echo other']], analysis: [/動かした記録 2 に証拠のファイルが無い/] },
  { name: '未再現・command と証拠あり、同じ command の runs に証拠なし', rows: [nr('AC1', VCMD, EV)], runs: [[VCMD]], analysis: [UNMATCHED('AC1'), /動かした記録 1 に証拠のファイルが無い/] },
  // 判定不能（command なし）と not_applicable: goal へ返さず notes に開示
  { name: '未再現・command なし・証拠なし、runs が空', rows: [nr('AC1', '')], runs: [], notes: ['AC1'] },
  { name: '未再現・command なし・証拠あり、runs が空', rows: [nr('AC1', '', EV)], runs: [], notes: ['AC1'] },
  { name: 'not_applicable・command なし・証拠なし、runs が空', rows: [na('AC1', '')], runs: [], notes: ['AC1'] },
  { name: 'not_applicable・command あり・証拠なし、同じ command の runs（証拠なし）', rows: [na('AC1', VCMD)], runs: [[VCMD]], notes: ['AC1'] },
  { name: 'not_applicable・command あり・証拠なし、別の command の runs だけ', rows: [na('AC1', VCMD)], runs: [['echo other', EV]], analysis: [/AC1/] },
  { name: 'not_applicable・command と証拠あり、同じ command の runs に証拠なし', rows: [na('AC1', VCMD, EV)], runs: [[VCMD]], analysis: [UNMATCHED('AC1'), /動かした記録 1 に証拠のファイルが無い/] },
  // command が無い行でも、証拠の path・実在と分析の verdict は照らす
  { name: 'command なしの行の証拠の path が evidence/ の外', rows: [nr('AC1', '', 'out/x.json')], runs: [], analysis: [/evidence\/ の下の相対 path でない/] },
  { name: 'command なしの行の証拠が黒板に無い', rows: [nr('AC1', '', 'evidence/gone.json')], runs: [], analysis: [/gone\.json が黒板に通常のファイルとして無い/] },
  { name: 'command なしの行と分析の verdict が違う', rows: [nr('AC1', '')], said: { AC1: 'not_applicable' }, runs: [], analysis: [/AC1 の分析の症状（not_applicable）が verify の記録（not_reproduced）と違う/] },
  // reproduced は今までどおり両方が必須
  { name: 'reproduced の command の欠け', rows: [rp('AC1', '', EV)], runs: [[VCMD, EV]], analysis: [/AC1/] },
  { name: 'reproduced の証拠の欠け', rows: [rp('AC1', VCMD)], runs: [[VCMD, EV]], analysis: [/AC1/] },
  { name: 'reproduced の証拠の欠け、同じ command の runs にも証拠なし', rows: [rp('AC1', VCMD)], runs: [[VCMD]], analysis: [/AC1/, /動かした記録 1 に証拠のファイルが無い/] },
  // 2 行の組: 一方の行の緩めが、他方の証拠や runs の欠けを隠さない
  { name: '同じ command の reproduced（証拠あり）と未再現（証拠なし）、runs に証拠あり', rows: [rp('AC1', VCMD, EV), nr('AC3', VCMD)], runs: [[VCMD, EV]], goal: ['AC3'] },
  { name: '同じ command の reproduced（証拠あり）と未再現（証拠なし）、runs に証拠なし', rows: [rp('AC1', VCMD, EV), nr('AC3', VCMD)], runs: [[VCMD]], analysis: [UNMATCHED('AC1')] },
  { name: 'command のある未再現と無い未再現、runs が空', rows: [nr('AC1', VCMD), nr('AC3', '')], runs: [], analysis: [NO_RUNS] },
  { name: 'command のある未再現と無い未再現、同じ command の runs', rows: [nr('AC1', VCMD), nr('AC3', '')], runs: [[VCMD]], goal: ['AC1'] },
  { name: 'reproduced と command の無い未再現、runs が空', rows: [rp('AC1', VCMD, EV), nr('AC3', '')], runs: [], analysis: [NO_RUNS] },
  { name: 'reproduced と command の無い未再現、reproduced の runs', rows: [rp('AC1', VCMD, EV), nr('AC3', '')], runs: [[VCMD, EV]], notes: ['AC3'] },
  // runs が空でよいのは、再現の基準が在り、その全ての行が在るときだけ
  { name: '再現の基準の無い goal で runs が空', criteria: [INVARIANT], rows: [], runs: [], analysis: [NO_RUNS] },
  { name: '2 つの再現の基準の片方の行が無く runs が空', criteria: [REPRO, REPRO3], rows: [nr('AC1', '')], runs: [], analysis: [/AC3 の症状の記録が verify に無い/, NO_RUNS] },
  ...NOT_ARRAYS.flatMap(([form, value]) => [
    { name: `runs が空でよい行で runs が配列でない（${form}）`, rows: [nr('AC1', '')], rawRuns: () => value, analysis: [/runs/] },
    { name: `証拠が空でよい行で同じ command の runs の evidence が配列でない（${form}）`, rows: [nr('AC1', VCMD)], rawRuns: () => [{ command: VCMD, evidence: value }], analysis: [/動かした記録 1 /] },
  ]),
]
// 利用者が報告で見る notes（out/loom/status.json）のうち、基準 id に触れる行。
const notesOf = (s, id) => JSON.parse(readFileSync(path.join(s.state, 'out', 'loom', 'status.json'), 'utf8')).notes.filter((n) => n.includes(id))

function recordCase(t, { criteria, rows, said = {}, runs = [], rawRuns }) {
  const s = setup(t, { criteria: criteria ?? (rows.length > 1 ? [REPRO, REPRO3] : [REPRO]) })
  const h4 = toEvidenceHand(s)
  const log = writeVerify(s, null, { rows: rows.map((r) => ({ criterion: r.id, verdict: r.verdict, command: r.command, evidence: r.evidence ? [{ path: r.evidence, description: '標準出力' }] : [] })) })
  writeAnalysis(s, {
    symptoms: rows.map((r) => ({ criterion: r.id, verdict: said[r.id] ?? r.verdict })),
    runs: runs.map(([command, ev]) => ({ command, evidence: ev ? [{ base: 'run', path: path.join('verify', ev), sha256: sha256(log) }] : [] })),
  })
  // rawRuns は分析の runs の欄をその値のまま置き換える（undefined なら欄が無い）。
  if (rawRuns) putJson(path.dirname(s.analyze.analysis), 'analysis.json', { ...JSON.parse(readFileSync(s.analyze.analysis, 'utf8')), runs: rawRuns() })
  return { s, findings: recordEvidence(s, h4) }
}

for (const c of EVIDENCE_CASES) {
  test(`P6 verify の行の欠けの扱い: ${c.name} → ${c.goal ? '層 goal' : c.analysis ? '層 analysis' : '指摘 0 件'}`, (t) => {
    const { s, findings } = recordCase(t, c)
    if (c.analysis) {
      goalLess(findings)
      for (const re of c.analysis) assert.ok(findings.some((x) => re.test(x.claim)), `${re}\n${JSON.stringify(findings)}`)
      assert.deepEqual(at(next(s)), { stage: 'analyze', entry: 1, round: 2, hand: 1 })
    } else if (c.goal) {
      assert.deepEqual(findings.map((x) => x.layer), c.goal.map(() => 'goal'), JSON.stringify(findings))
      c.goal.forEach((id, i) => assert.ok(findings[i].claim.includes(id), findings[i].claim))
      const n = next(s)
      assert.deepEqual({ stop: n.stop, cause: n.cause }, { stop: 'failed', cause: 'goal_layer_finding' })
    } else {
      assert.deepEqual(findings, [])
      for (const id of c.notes) assert.equal(notesOf(s, id).length, 1, `${id} を報告の notes に開示する`)
      assert.equal(next(s).method, 'llm', '止まらず手 4 の LLM の手へ進む')
    }
  })
}

test('P6 報告の notes は、command の記録が無い未再現と not_applicable を別の文で開示する', (t) => {
  const { s, findings } = recordCase(t, { rows: [nr('AC1', ''), na('AC3', '')], runs: [] })
  assert.deepEqual(findings, [])
  const [undetermined, notApplicable] = ['AC1', 'AC3'].map((id) => {
    const notes = notesOf(s, id)
    assert.equal(notes.length, 1, JSON.stringify(notes))
    return notes[0].replaceAll(id, '')
  })
  assert.notEqual(undetermined, notApplicable)
  assert.match(undetermined, /command|コマンド/, '判定できなかった理由（command の記録が無い）を示す')
  assert.match(notApplicable, /not_applicable/)
})
