// loom の `test` の段を本物の CLI で流すテストの道具（tests/loom-test-stage*.test.mjs）。
// 役（Workflow の worker）が書くファイルと提出、audit の記録だけを代置し、test・design・implement・verify の契約は CLI に書かせる。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main as loomMain } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { cli as testCli, drive as driveTest } from '../../plugins/loom/skills/test/scripts/test-harness.mjs'
import { cli as designCli, defaultArch, drive as driveDesign } from '../../plugins/loom/skills/design/scripts/test-harness.mjs'
import { cli as implCli, drive as driveImpl } from '../../plugins/loom/skills/implement/scripts/test-harness.mjs'
import { TEST_ARGV, cli as verifyCli, drive as driveVerify, toolText } from '../../plugins/loom/skills/verify/scripts/test-harness.mjs'
import { findingsFile, followupsFile } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { verifiedGoal } from './goal-inputs.mjs'

export { TEST_ARGV, designCli, implCli, testCli, verifyCli }
export const loomCli = (...argv) => { const r = loomMain(argv); return { code: r.code, ...r.output } }

export function put(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data, null, 1))
  return file
}
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

// 段の手の番号（run・入り・周）。
export const HAND = { run: 1, entry: 1, round: 1 }
const handArgs = (h) => ['--run', String(h.run), '--entry', String(h.entry), '--round', String(h.round)]

// ---------------- 黒板 ----------------

const cite = [{ source: 'request', quote: '足し算と名前を作る' }]
export const CRITERIA = {
  none: { id: 'AC1', text: 'add(1, 2) が 3 を返す', cites: cite, kind: 'none' },
  invariant: { id: 'AC2', text: '今の丸め方を変えない', cites: cite, kind: 'invariant' },
  repro: { id: 'AC3', text: '負の数を足せる', cites: cite, kind: 'repro', symptom: { text: '負の数を足すと落ちる', cites: cite } },
}

// goal だけが済んだ黒板。repo には偽のテストの道具（全てを import して、1 つでも投げれば 1）だけを置く。
export function board(t, { criteria = [CRITERIA.none], repoFiles = {} } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-test-stage-')))
  const before = process.env.LOOM_RUNS_ROOT
  process.env.LOOM_RUNS_ROOT = path.join(dir, 'runs')
  t.after(() => {
    if (before === undefined) delete process.env.LOOM_RUNS_ROOT
    else process.env.LOOM_RUNS_ROOT = before
    rmSync(dir, { recursive: true, force: true })
  })
  const s = { dir, state: path.join(dir, 'state'), repo: path.join(dir, 'repo'), docs: path.join(dir, 'docs'), runsFile: path.join(dir, 'tool-runs.jsonl') }
  for (const d of [s.state, s.repo, s.docs]) mkdirSync(d, { recursive: true })
  s.request = put(path.join(s.docs, 'request.md'), '足し算と名前を作る。\n')
  s.goal = put(path.join(s.docs, 'goal.md'), 'G1: 足し算と名前が動く。\n')
  s.spec = put(path.join(s.docs, 'spec.md'), '# Spec\nSPEC-1: add(1, 2) は 3 を返す\n')
  put(path.join(s.repo, 'tool.mjs'), toolText(s.runsFile))
  for (const [rel, text] of Object.entries(repoFiles)) put(path.join(s.repo, rel), text)
  s.putGoal = () => {
    put(path.join(s.state, 'out/goal/goal.json'), {
      schema: 1, text: '足し算と名前を作る', version: 'gv1',
      goal: [{ id: 'G1', text: '足し算と名前が動く', cites: cite }],
      criteria, constraints: [], decisions: [], unmet: [], sources: { request: s.request, decisions: null, spec: null },
    })
    put(path.join(s.state, 'out/goal/status.json'), {
      schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
      ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
    })
  }
  return s
}
export const seeded = (t, o) => { const s = board(t, o); s.putGoal(); return s }
export const inRepo = (s, rel) => path.join(s.repo, rel)
// 道具が流れた回ごとの { cwd, files }。写しに在ったテストのファイルと、流し直したかを読む。
export const toolRuns = (s) => (existsSync(s.runsFile) ? readFileSync(s.runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])

// ---------------- test ----------------

// `test-cli design --file` に渡す JSON はここだけで作る。
export const testUnit = (o = {}) => ({
  id: 'U9', title: '足し算のテスト', responsibility: 'SPEC-1 を確かめる', tests: ['src/app.test.mjs'], test_uses: [], pins: [], repros: [], covers: ['AC1'],
  doc: '# U9\n\nケース 1: add(1, 2) は 3 を返す\n', ...o,
})
export function submitTestDesign(s, input) {
  const file = put(path.join(s.docs, 'test-design.json'), Array.isArray(input) ? { units: input } : input)
  return testCli('design', '--state', s.state, '--repo', s.repo, '--file', file)
}
export const testDesignPath = (s) => path.join(s.state, 'out/test/design.json')
export const testStatus = (s) => readJson(path.join(s.state, 'out/test/status.json'))

// テストの担当の代わりに bodies（path → 本文）を書く。
export async function writeTests(s, bodies, { seen = [] } = {}) {
  const r = await driveTest(s.state, s.repo, {
    tests: ({ task, inputs, writeRepo }) => {
      seen.push({ inputs, design: readFileSync(inputs.design, 'utf8') })
      for (const rel of inputs.paths) writeRepo(rel, bodies[rel])
      return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
    },
  }, { out: path.join(s.dir, 'wf-test') })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  return r
}
// テストの設計を固定し、テストを書き終える。2 度目からは同じ台帳で続ける。
export async function testsReady(s, units, bodies, o) {
  const d = submitTestDesign(s, units)
  assert.equal(d.code, 0, JSON.stringify(d))
  if (!existsSync(path.join(s.state, 'out/test/status.json'))) {
    const i = testCli('init', '--state', s.state, '--repo', s.repo, '--design-from', 'test')
    assert.equal(i.code, 0, JSON.stringify(i))
  }
  return writeTests(s, bodies, o)
}

// ---------------- verify ----------------

export const stageBefore = (s, h = HAND, argv = TEST_ARGV) => verifyCli('stage-before', '--state', s.state, '--repo', s.repo, '--stage', 'test', ...handArgs(h), ...(argv ? ['--test', JSON.stringify(argv)] : []))
export const recordBefore = (s, h = HAND) => verifyCli('write-findings', '--check', 'before', '--state', s.state, '--stage', 'test', ...handArgs(h))
export const beforeRecordPath = (s, h = HAND) => path.join(s.state, 'out/verify/stages/test', `findings-${h.run}-${h.entry}-${h.round}-4-before.json`)
export const runVerify = (s, handlers = {}) => driveVerify(s.state, handlers, { out: path.join(s.dir, 'wf-verify') })

// 段の before を始めから記録まで流し、書いた記録を返す。
export async function passBefore(s, h = HAND) {
  const b = stageBefore(s, h)
  assert.equal(b.code, 0, JSON.stringify(b))
  const r = await runVerify(s)
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r))
  const w = recordBefore(s, h)
  assert.equal(w.code, 0, JSON.stringify(w))
  return readJson(beforeRecordPath(s, h))
}

// audit の記録と follow-up の記録（役の代わり）。awaiting は再現を待つ振る舞いの指摘、findings は確定した指摘（既定は合格）。
export function putAudit(s, stage, { hand = 4, ...h }, awaiting = [], findings = []) {
  const d = path.join(s.state, 'out/audit/stages', stage)
  const base = { schema: 1, run: h.run, entry: h.entry, round: h.round, hand, check: 'llm' }
  const rec = { ...base, method: 'llm', findings }
  put(path.join(d, findingsFile(rec)), rec)
  put(path.join(d, followupsFile(base)), {
    ...base, reproduced: [],
    items: awaiting.map((claim, i) => ({ key: `k-${i + 1}`, class: 'awaiting_repro', claim, layer: stage === 'impl' ? 'impl' : 'test', severity: 'high', path: null, quote: '', basis: null, cause: null, command: null })),
  })
}
// 段の再現を始めから記録まで流す。役は「再現しなかった」を返す。seen に役の入力を積む。
export async function passRepro(s, stage, h, key, seen = []) {
  const args = ['--state', s.state, '--stage', stage, ...handArgs(h), '--key', key]
  const sr = verifyCli('stage-repro', '--repo', s.repo, ...args)
  assert.equal(sr.code, 0, JSON.stringify(sr))
  const r = await runVerify(s, {
    repro: ({ task, inputs }) => {
      seen.push(inputs)
      return { finding_id: task.id, verdict: 'not_reproduced', evidence_level: 3, command: 'node tool.mjs', summary: '再現しなかった', cleanup_done: true, evidence: [], notes: '' }
    },
  })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
  const w = verifyCli('write-findings', ...args)
  assert.equal(w.code, 0, JSON.stringify(w))
  return w
}

// 設計の前の症状の再現を verify に流し、goal の再現の基準を「起きた」にする（design が repros を受ける前提）。
export async function showSymptom(s) {
  const i = verifyCli('init', '--state', s.state, '--repo', s.repo, '--mode', 'symptom')
  assert.equal(i.code, 0, JSON.stringify(i))
  const r = await runVerify(s, {
    repro: ({ task, writeEvidence }) => {
      writeEvidence('symptom.log', '落ちた\n')
      return { finding_id: task.id, verdict: 'reproduced', evidence_level: 4, command: 'node tool.mjs', summary: '症状が起きた', cleanup_done: true, evidence: [{ path: 'evidence/symptom.log', description: '症状' }], notes: '' }
    },
  })
  assert.equal(r.stop && r.stop.stop, 'complete', JSON.stringify(r.stop))
}

// ---------------- design・implement ----------------

const implUnit = (id, o) => ({ id, kind: 'code', title: `実装 ${id}`, responsibility: `${id} を作る`, paths: [], tests: [], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '', ...o })
// 1 つのテストのファイルを 2 つの実装の単位が満たす設計。U1・U2 の欄は o で差し替える。
export function twoUnitArch(inputs, { U1 = {}, U2 = {} } = {}) {
  return {
    ...defaultArch(inputs),
    units: [
      implUnit('U1', { paths: ['src/app.mjs'], tests: ['src/app.test.mjs'], ...U1 }),
      implUnit('U2', { paths: ['src/label.mjs'], depends_on: ['U1'], ...U2 }),
    ],
  }
}
export const initDesign = (s) => { const r = designCli('init', '--state', s.state, '--repo', s.repo, '--mode', 'create'); assert.equal(r.code, 0, JSON.stringify(r)) }
// 方式設計の提出を archs の順に出す（最後のものを使い回す）。役の入力（inputs）と提出の結果（submits。方式設計が先）も返す。
export async function runDesign(s, archs) {
  const inputs = []
  const log = []
  const r = await driveDesign(s.state, { arch: ({ inputs: x }) => { inputs.push(x); return twoUnitArch(x, archs[Math.min(inputs.length, archs.length) - 1]) } }, { out: path.join(s.dir, 'wf-design'), log })
  const submits = log.flatMap((e) => e.submits)
  return { ...r, inputs, submits }
}

export const IMPLS = { 'src/app.mjs': 'export const add = (a, b) => a + b\n', 'src/label.mjs': "export const label = 'app'\n" }
export const initImplement = (s) => implCli('init', '--state', s.state, '--repo', s.repo)
// 実装の段が済んだ黒板の跡: repo の実装と implement の status の契約。
export function leaveImplementation(s) {
  for (const [rel, text] of Object.entries(IMPLS)) put(inRepo(s, rel), text)
  put(path.join(s.state, 'out/implement/status.json'), {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    design_version: 'dv1', units: [{ id: 'U1', design_hash: 'dh1', impl_for: 'dh1', impl_hash: [], rounds: 0 }],
  })
}
// seen に、実装の役が受けた単位の id を積む。
export const runImplement = (s, seen = []) => driveImpl(s.state, s.repo, {
  implement: ({ task, inputs, writeRepo }) => {
    seen.push(task.id)
    for (const rel of inputs.paths) writeRepo(rel, IMPLS[rel])
    return { unit_id: task.id, written: inputs.paths, notes: 'ok', unresolved: [] }
  },
}, { out: path.join(s.dir, 'wf-implement') })

// ---------------- テストの本文 ----------------

export const BODY = {
  // 実装の 2 つの単位が揃って初めて通る。
  both: "const a = await import('./app.mjs').catch(() => null)\nconst l = await import('./label.mjs').catch(() => null)\nif (!a || a.add(1, 2) !== 3 || !l || l.label !== 'app') throw new Error('add と label が揃っていない')\n",
  add: "const a = await import('./app.mjs').catch(() => null)\nif (!a || a.add(1, 2) !== 3) throw new Error('add(1, 2) が 3 を返さない')\n",
  // add と同じ期待で、指紋だけが違う。
  addAgain: "// 書き直し\nconst a = await import('./app.mjs').catch(() => null)\nif (!a || a.add(2, 2) !== 4) throw new Error('add(2, 2) が 4 を返さない')\n",
  vacuous: '// 何も確かめない\n',
}

// 機能が無いことによる「知らないコマンド・引数」を、確かめたい拒否と取り違えない。
export function refused(r, pattern = null) {
  assert.notEqual(r.code, 0, `拒まずに受けた: ${JSON.stringify(r)}`)
  assert.doesNotMatch(String(r.error), /知らないコマンド|受けない引数/)
  if (pattern) assert.match(String(r.error), pattern)
}
