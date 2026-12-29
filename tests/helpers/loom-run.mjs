// create の playbook（既定は prd・spec を外す）の run を loom-cli の main で始め、next の手を指摘 0 件か渡した指摘で確定させる共通の補助。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LOOM_CHECKS, NUMERIC_MIN_RUNS, findingsFile, hashFiles } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { main } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { beforeDocDesign } from './doc-design.mjs'
import { beforeDraftGenerate } from './draft-finished.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './goal-inputs.mjs'
import { goalRows } from './goal-rows.mjs'
import { isComputed, noFindingsFor, putTestDesign } from './test-design.mjs'

export const run = (argv) => main(argv)
export const LOOM_CLI_URL = new URL('../../plugins/loom/skills/loom/scripts/loom-cli.mjs', import.meta.url).href
export const V = { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }
export const OBS = (at, text = '確かめた') => [{ kind: 'observation', at, text }]

export const expandTodo = (s, skips = ['prd', 'spec']) => run(['expand-todo', '--state', s.state, ...skips.flatMap((x) => ['--skip', `${x}:既存の仕様を使う`])])

// expand: false なら todo を展開する前（goal は確定済み）で返す。
// request・parts は依頼文とその分類、criteria は goal の基準、measure は数値の基準の測定の定義。
// cases は --cases の manifest。layers: false は既存の生成物を渡さない（--layer-files・--spec を省く）。
export function setup(t, { expand = true, playbook = 'create', skips, request = '機能 A を実装する。\n', parts, criteria = [], measure = null, cases = null, layers = true } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-run-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo,
    request: path.join(docs, 'request.md'), goal: path.join(docs, 'goal.md'), prd: path.join(docs, 'prd.md'), spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'), implFile: path.join(repo, 'app.mjs'), designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(s.request, request)
  writeFileSync(s.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(s.prd, '# PRD\nPRD-1: 足し算ができる\n')
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(s.implFile, 'export const add = (a, b) => a + b\n')
  writeFileSync(s.designFile, '# Design\nU1 implements SPEC-1\n')
  if (measure) writeFileSync(path.join(docs, 'measure.json'), JSON.stringify(measure))
  if (cases) writeFileSync(path.join(docs, 'cases.json'), JSON.stringify(cases))
  const init = run([
    'init', '--state', state, '--playbook', playbook, '--repo', repo, '--request', s.request, '--goal', s.goal, ...partsArgs(s.request, parts),
    ...(layers ? ['--spec', s.spec, '--layer-files', JSON.stringify({ prd: [s.prd], spec: [s.spec], test: [s.testFile], impl: [s.implFile] })] : []),
    ...(cases ? ['--cases', path.join(docs, 'cases.json')] : []),
    ...(measure ? ['--measure', path.join(docs, 'measure.json')] : []),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const goal = {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria, constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  }
  const goalStatus = {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: 1, unseen: [], ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  }
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify(goal, null, 1))
  writeFileSync(path.join(state, 'out', 'goal', 'status.json'), JSON.stringify(goalStatus, null, 1))
  putGoalRequest(state, s.request, { parts })
  putTestDesign(state)
  if (expand) {
    const exp = expandTodo(s, skips)
    assert.equal(exp.code, 0, JSON.stringify(exp))
  }
  return s
}

// 手 h を確定する record-hand の引数。
export const handArgs = (s, h) => [
  'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
  '--hand', String(h.hand), '--subkind', h.subkind, ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
]

// 手 h が `impl` の手 4 の `full` のとき、verify が書く照らしたものの記録（VERIFY_AFTER）を、next が載せた定義と今の repo の指紋で置く。
export function putAfter(state, h, repo, files) {
  if (h.check !== 'full') return
  const { checks, test, measure } = h.verify
  const at = { run: h.todo_run, entry: h.entry, round: h.round }
  const hashes = hashFiles(files)
  const dir = path.join(state, 'out', 'verify', 'stages', h.stage)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, `after-${at.run}-${at.entry}-${at.round}.json`), JSON.stringify({
    schema: 1, ...at, impl_key: 'k1', files: files.map((f) => ({ path: path.relative(repo, f), hash: hashes[f] })),
    checks, test, measure: measure ? JSON.parse(readFileSync(measure, 'utf8')).map(({ criterion, argv, runs = NUMERIC_MIN_RUNS }) => ({ criterion, argv, runs })) : [],
    mutants: [], inconclusive: [], unseen: [],
  }, null, 1))
}

// 手 h の外の仕事（子の契約・検査の記録・指摘のファイル）を置き、確定に渡す引数（--findings-file・--target-files）を返す。
// 通常の record-hand と single-hand の record が同じ仕事と引数で確定できるよう、確定そのものはしない。goal は LLM の記録の goal の行の差し替え（goalRows の引数）。
export function handWork(s, h, { findings = [], goal } = {}) {
  const designed = beforeDocDesign(s.state, h)
  beforeDraftGenerate(s.state, h, s.dir)
  const viaLoom = LOOM_CHECKS.includes(h.check)
  const review = h.hand === 2 || h.hand === 4
  if (review && !viaLoom) {
    const d = path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage)
    mkdirSync(d, { recursive: true })
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings, ...goalRows(s.state, h, goal) }
    writeFileSync(path.join(d, findingsFile(doc)), JSON.stringify(doc, null, 1))
  }
  putAfter(s.state, h, s.repo, [s.implFile, s.testFile])
  if (isComputed(h.check)) noFindingsFor(h.check, findings)
  const ff = review && viaLoom && !isComputed(h.check) ? ['--findings-file', (() => {
    const p = path.join(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`)
    writeFileSync(p, JSON.stringify(findings))
    return p
  })()] : []
  const tf = designed ? null : h.hand === 1 ? [s.designFile] : h.hand === 3 ? [{ prd: s.prd, spec: s.spec, test: s.testFile, impl: s.implFile }[h.stage]] : null
  return [...ff, ...(tf ? ['--target-files', JSON.stringify(tf)] : [])]
}

export function completeHand(s, h, opts = {}) {
  const rec = run([...handArgs(s, h), ...handWork(s, h, opts)])
  assert.equal(rec.code, 0, JSON.stringify(rec))
  return rec.output
}

// 停止が来るまで手を進める。before は手を確定する直前に呼び、返した指摘でその手を確定する。
export function driveToStop(s, before = () => []) {
  for (let i = 0; i < 80; i++) {
    const n = run(['next', '--state', s.state])
    assert.equal(n.code, 0, JSON.stringify(n))
    if (n.output.stop) return n.output
    assert.equal(n.output.action, 'hand', JSON.stringify(n.output))
    completeHand(s, n.output, { findings: before(n.output) || [] })
  }
  assert.fail('80 手で停止しなかった')
}
