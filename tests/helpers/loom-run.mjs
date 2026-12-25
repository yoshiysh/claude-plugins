// create の playbook（prd・spec を外す）の run を loom-cli の main で始め、next の手を指摘 0 件か渡した指摘で確定させる共通の補助。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LOOM_CHECKS, findingsFile } from '../../plugins/loom/skills/ledger/scripts/api.mjs'
import { main } from '../../plugins/loom/skills/loom/scripts/loom-cli.mjs'
import { partsArgs, putGoalRequest, verifiedGoal } from './goal-inputs.mjs'
import { isComputed, noFindingsFor, putTestDesign } from './test-design.mjs'

export const run = (argv) => main(argv)
export const LOOM_CLI_URL = new URL('../../plugins/loom/skills/loom/scripts/loom-cli.mjs', import.meta.url).href
export const V = { goal: 'gv1', basis: 'spec@1', target: 'impl@1', check: 'test@1' }
export const OBS = (at, text = '確かめた') => [{ kind: 'observation', at, text }]

export const expandTodo = (s) => run(['expand-todo', '--state', s.state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う'])

// expand: false なら todo を展開する前（goal は確定済み）で返す。
export function setup(t, { expand = true } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-run-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const s = {
    dir, state, repo,
    request: path.join(docs, 'request.md'), goal: path.join(docs, 'goal.md'), spec: path.join(docs, 'spec.md'),
    testFile: path.join(repo, 'app.test.mjs'), implFile: path.join(repo, 'app.mjs'), designFile: path.join(docs, 'design.md'),
  }
  writeFileSync(s.request, '機能 A を実装する。\n')
  writeFileSync(s.goal, 'G1: 機能 A が仕様どおりに動く。\n')
  writeFileSync(s.spec, '# Spec\nSPEC-1: add(1, 2) === 3\n')
  writeFileSync(s.testFile, 'import assert from "node:assert/strict"\nassert.equal(add(1, 2), 3)\n')
  writeFileSync(s.implFile, 'export const add = (a, b) => a + b\n')
  writeFileSync(s.designFile, '# Design\nU1 implements SPEC-1\n')
  const init = run([
    'init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', s.request, '--goal', s.goal, '--spec', s.spec, ...partsArgs(s.request),
    '--layer-files', JSON.stringify({ spec: [s.spec], test: [s.testFile], impl: [s.implFile] }),
  ])
  assert.equal(init.code, 0, JSON.stringify(init))
  const goal = {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  }
  const goalStatus = {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [],
    agents_total: 1, unseen: [], ...verifiedGoal('gv1', { request: s.request, goal: s.goal }),
  }
  mkdirSync(path.join(state, 'out', 'goal'), { recursive: true })
  writeFileSync(path.join(state, 'out', 'goal', 'goal.json'), JSON.stringify(goal, null, 1))
  writeFileSync(path.join(state, 'out', 'goal', 'status.json'), JSON.stringify(goalStatus, null, 1))
  putGoalRequest(state, s.request)
  putTestDesign(state)
  if (expand) {
    const exp = expandTodo(s)
    assert.equal(exp.code, 0, JSON.stringify(exp))
  }
  return s
}

export function completeHand(s, h, { findings = [] } = {}) {
  const viaLoom = LOOM_CHECKS.includes(h.check) || (h.stage === 'impl' && h.check === 'impl_tests')
  const review = h.hand === 2 || h.hand === 4
  if (review && !viaLoom) {
    const d = path.join(s.state, 'out', h.method === 'llm' ? 'audit' : 'verify', 'stages', h.stage)
    mkdirSync(d, { recursive: true })
    const doc = { schema: 1, run: h.todo_run, entry: h.entry, round: h.round, hand: h.hand, check: h.check, method: h.method, findings }
    writeFileSync(path.join(d, findingsFile(doc)), JSON.stringify(doc, null, 1))
  }
  if (isComputed(h.check)) noFindingsFor(h.check, findings)
  const ff = review && viaLoom && !isComputed(h.check) ? ['--findings-file', (() => {
    const p = path.join(s.dir, `f-${h.stage}-${h.round}-${h.hand}-${h.check}.json`)
    writeFileSync(p, JSON.stringify(findings))
    return p
  })()] : []
  const tf = h.hand === 1 ? [s.designFile] : h.hand === 3 ? [h.stage === 'test' ? s.testFile : s.implFile] : null
  const rec = run([
    'record-hand', '--state', s.state, '--stage', h.stage, '--entry', String(h.entry), '--round', String(h.round),
    '--hand', String(h.hand), '--subkind', h.subkind, ...(h.check ? ['--check', h.check] : []), ...(h.method ? ['--method', h.method] : []),
    ...ff, ...(tf ? ['--target-files', JSON.stringify(tf)] : []),
  ])
  assert.equal(rec.code, 0, JSON.stringify(rec))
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
