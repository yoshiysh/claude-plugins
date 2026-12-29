// single-hand を本物の CLI の別のプロセスで流すテストの道具。prd・spec を外し、goal とテストの設計が済んだ create の run を作る。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { partsArgs, putGoalRequest, verifiedGoal } from './goal-inputs.mjs'
import { putTestDesign } from './test-design.mjs'

export const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins/loom/skills/loom/scripts/loom-cli.mjs')

export function cli(...argv) {
  const r = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
  let output
  try { output = JSON.parse(r.stdout) } catch { output = { raw: r.stdout, stderr: r.stderr } }
  return { code: r.status, output }
}

export function writeChild(state, owner, file, data) {
  const d = path.join(state, 'out', owner)
  mkdirSync(d, { recursive: true })
  writeFileSync(path.join(d, file), JSON.stringify(data, null, 1))
}

export function setup(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'loom-single-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state')
  const repo = path.join(dir, 'repo')
  const docs = path.join(dir, 'docs')
  for (const d of [state, repo, docs]) mkdirSync(d, { recursive: true })
  const f = (p, text) => { writeFileSync(p, text); return p }
  const request = f(path.join(docs, 'request.md'), '機能 A を実装する。\n')
  const goal = f(path.join(docs, 'goal.md'), 'G1: 機能 A が仕様どおりに動く。\n')
  const spec = f(path.join(docs, 'spec.md'), '# Spec\nSPEC-1: add(1, 2) === 3\n')
  const testFile = f(path.join(repo, 'app.test.mjs'), 'assert.equal(add(1, 2), 3)\n')
  const implFile = f(path.join(repo, 'app.mjs'), 'export const add = (a, b) => a + b\n')
  const r = cli('init', '--state', state, '--playbook', 'create', '--repo', repo, '--request', request, '--goal', goal, ...partsArgs(request),
    '--spec', spec, '--layer-files', JSON.stringify({ spec: [spec], test: [testFile], impl: [implFile] }))
  assert.equal(r.code, 0, JSON.stringify(r))
  writeChild(state, 'goal', 'goal.json', {
    schema: 1, text: '機能 A を実装する', version: 'gv1',
    goal: [{ id: 'G1', text: '機能 A が動く', cites: [{ source: 'request', quote: '機能 A を実装' }] }],
    criteria: [], constraints: [], decisions: [], unmet: [], sources: { request: '/req.md', decisions: null, spec: null },
  })
  writeChild(state, 'goal', 'status.json', {
    schema: 1, cycle: 1, stopped: { stop: 'complete', reasons: ['ok'] }, questions: [], pending: null, events: [], calls: [], agents_total: 1, unseen: [],
    ...verifiedGoal('gv1', { request, goal }),
  })
  putGoalRequest(state, request)
  putTestDesign(state)
  assert.equal(cli('next', '--state', state).output.action, 'expand_todo')
  const exp = cli('expand-todo', '--state', state, '--skip', 'prd:既存の仕様を使う', '--skip', 'spec:既存の仕様を使う')
  assert.equal(exp.code, 0, JSON.stringify(exp))
  return { dir, state, repo, spec, testFile }
}

export const begin = (s, actor, ...extra) => cli('single-hand', 'begin', '--state', s.state, '--actor', actor, ...extra)
export const record = (s, session, actor, ...extra) => cli('single-hand', 'record', '--state', s.state, '--session', session, '--actor', actor, ...extra)
export const resume = (s, session) => cli('single-hand', 'resume', '--state', s.state, '--session', session)
