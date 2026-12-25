// design のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { GOAL_INPUT_KEYS, workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './design-cli.mjs'

export const SOURCE = workflowSource('design-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'design-test-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

function putContract(dir, owner, file, data) {
  const out = path.join(dir, 'out', owner)
  mkdirSync(out, { recursive: true })
  writeFileSync(path.join(out, file), JSON.stringify(data, null, 2))
}

export function putFile(dir, rel, text) {
  const f = path.join(dir, rel)
  mkdirSync(path.dirname(f), { recursive: true })
  writeFileSync(f, text)
  return f
}

const HEX = 'a'.repeat(64)
// 確定した goal の status の 2 欄（照合済み版と確定した時点の指紋。GOAL_STATUS のスキーマは両方を揃えて求める）。
// このスキルは goal の引用元の変化を比べない（goalSourceChanges を呼ばない）ので、指紋は形だけの値にする。
const verifiedGoal = (version) => ({
  verified_goal_version: version,
  verified_inputs: Object.fromEntries(GOAL_INPUT_KEYS.map((k) => [k, k === 'goal' || k === 'request' ? { path: `/fixture/${k}.md`, sha: HEX } : null])),
})
export function validGoal(extra = {}) {
  return {
    schema: 1,
    text: '認証機能と CLI を設計・実装する',
    goal: [{ id: 'G1', text: 'トークンを検証して終了状態を返す', cites: [{ source: 'request', quote: 'トークンを検証して終了状態を返すこと' }] }],
    criteria: [{ id: 'AC1', text: '不正トークン時に終了状態 2 を返す', cites: [{ source: 'request', quote: '不正トークン時は終了状態 2 を返す' }], kind: 'none' }],
    constraints: [{ id: 'D1', text: '外部パッケージを使わない', cites: [{ source: 'decisions', quote: '外部パッケージは使わない方針' }] }],
    decisions: [{ id: 'K1', text: '終了状態は 0 か 2', cites: [] }],
    sources: { request: HEX, decisions: HEX, spec: null },
    version: 'goal-v1',
    unmet: [],
    ...extra,
  }
}

function putGoal(state, goal, verified) {
  putContract(state, 'goal', 'goal.json', goal)
  putContract(state, 'goal', 'status.json', {
    schema: 1,
    cycle: 1,
    stopped: { stop: 'complete', reasons: [] },
    questions: [],
    pending: null,
    events: [],
    calls: [],
    agents_total: 0,
    unseen: [],
    ...(verified ? verifiedGoal(goal.version) : {}),
  })
}

export function setup(t, { goal = validGoal(), repoFiles = { 'src/existing.mjs': 'export const EXISTING = true\n' }, inputs = {}, baseline = null, mode = 'create', verified = true, init = true, args = [] } = {}) {
  const d = tmp(t)
  const repo = path.join(d, 'repo')
  const state = path.join(d, 'state')
  mkdirSync(repo, { recursive: true })
  mkdirSync(state, { recursive: true })
  if (goal !== null) putGoal(state, goal, verified)
  for (const [rel, text] of Object.entries(repoFiles)) putFile(repo, rel, text)
  const inputPaths = Object.entries(inputs).map(([rel, text]) => putFile(d, `inputs/${rel}`, text))
  const baselinePath = baseline ? putFile(d, 'baseline.json', JSON.stringify(baseline)) : null
  const initArgv = ['init', '--state', state, '--repo', repo, '--mode', mode]
  for (const p of inputPaths) initArgv.push('--input', p)
  if (baselinePath) initArgv.push('--baseline', baselinePath)
  initArgv.push(...args)
  const r = init ? cli(...initArgv) : null
  return {
    d, repo, state, inputPaths, baselinePath, r, initArgv,
    putGoal: (g, verified = true) => putGoal(state, g, verified),
    readDoc: (name) => readFileSync(path.join(state, 'design', 'docs', name), 'utf8'),
    drive: (handlers, opts = {}) => drive(state, handlers, { ...opts, out: d }),
  }
}

export function defaultArch(inputs) {
  return {
    alternatives: {
      chosen: 'A',
      options: [
        { id: 'A', summary: '検証と入口を 2 単位に分ける', units: ['U1', 'U2'], split: '検証は U1、CLI の入口は U2', state_owner: '結果コードは U1 だけが持つ', ways: 'トークンの検証は U1 の 1 つ', caller_knows: 'U2 は結果コードだけを知る' },
        { id: 'B', summary: '1 つの単位に全てを置く', units: ['U1'], split: '分けずに 1 つの単位に置く', state_owner: '入口が結果を持つ', ways: '検証の仕方が入口に混ざる', caller_knows: '呼び出し側が検証の内部を知る' },
      ],
      lost_on: ['caller_knows'],
      rejected_reason: '分けないと入口が検証の内部を知ることになる',
    },
    units: [
      {
        id: 'U1', kind: 'code', title: 'トークン検証', responsibility: 'トークン文字列を検証し結果コードを返す',
        paths: ['src/auth.mjs'], tests: ['src/auth.test.mjs'], pins: [], repros: [], test_uses: [], depends_on: [], covers: ['AC1'], uncertainty: 'low', uncertain_about: '',
      },
      {
        id: 'U2', kind: 'code', title: 'CLI 入口', responsibility: '引数を解析し U1 の結果を終了状態へ写す',
        paths: ['src/cli.mjs'], tests: ['src/cli.test.mjs'], pins: [], repros: [], test_uses: ['src/auth.mjs'], depends_on: ['U1'], covers: ['D1'], uncertainty: 'low', uncertain_about: '',
      },
    ],
    contracts: [
      {
        id: 'X1', subject: '検証結果コード', producer: 'U1', consumers: ['U2'],
        rows: [
          { value: 'ok', producer_does: '有効なトークンとして ok を返す', handling: [{ unit: 'U2', does: '終了状態 0 で終了する' }] },
          { value: 'invalid', producer_does: '不正なトークンとして invalid を返す', handling: [{ unit: 'U2', does: '終了状態 2 で終了する' }] },
        ],
      },
    ],
    copies: [],
    boundaries: { test: 'tests/design-boundaries.test.mjs', pure: [], reason: '検証と入口はどちらも外の状態を読む', removes: [] },
    landings: [
      { id: 'L1', purpose: 'トークンの検証を入れる', depends_on: [], units: ['U1'] },
      { id: 'L2', purpose: 'CLI の入口を入れる', depends_on: ['L1'], units: ['U2'] },
    ],
    inputs_read: [],
    inputs_not_read: (inputs.input_paths || []).map((p) => ({ path: p, reason: 'テスト既定で未読申告' })),
    questions: [],
  }
}

export function defaultSpec(inputs) {
  const u = inputs.unit
  const rows = inputs.rows || []
  return {
    unit_id: u.id,
    spec: `${u.title} の仕様を定義する。\n入力を受け取り仕様どおりの結果を返す。`,
    acceptance: [`${u.title} が仕様どおりの値を返す`],
    behaviors: [{ text: `${u.title} の振る舞いを実行する`, accepts: [1], rows }],
    partitions: [{ name: 'input_kind', values: ['valid', 'invalid'] }],
    cases: [
      { condition: '有効な入力を渡したとき', expect: '正常な結果を返す', accepts: [1], covers: ['input_kind=valid'] },
      { condition: '不正な入力を渡したとき', expect: 'エラー結果を返す', accepts: [1], covers: ['input_kind=invalid'] },
    ],
    premises: [],
    unverified: [],
    allowed_optional: [],
  }
}

const body = () => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', readFileSync(SOURCE, 'utf8').replace(/^export const meta = /m, 'const meta = '))

export async function runWorkflow(args, agentFn) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  return body()(agentFn, parallel, pipeline, () => {}, () => {}, args, undefined)
}

export const words = (line) => [...String(line).matchAll(/'((?:[^']|'\\'')*)'|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2]))
export function claimArgv(prompt) {
  const line = String(prompt).split('\n').find((l) => l.includes('design-cli.mjs') && /\sclaim\s/.test(` ${l} `))
  if (!line) return null
  const w = words(line)
  return w.slice(w.indexOf('claim'))
}

export function fakeAgent(handlers = {}, { log = [] } = {}) {
  return async (prompt, opts) => {
    const argv = claimArgv(prompt)
    const entry = { opts, claims: [], submits: [] }
    log.push(entry)
    if (!argv) throw new Error(`claim の命令が無い: ${opts && opts.label}`)
    let lastDone = null
    for (let guard = 0; guard < 20; guard++) {
      const c = cli(...argv)
      entry.claims.push(c)
      if (c.code !== 0) return { notes: [`claim 失敗: ${c.error}`] }
      if (c.done) { lastDone = c; break }
      let aborted = false
      for (const task of c.tasks || []) {
        const q = cli('query', '--state', argv[argv.indexOf('--state') + 1], '--call', argv[argv.indexOf('--call') + 1], '--worker', argv[argv.indexOf('--worker') + 1], '--task', task.id)
        const h = handlers[task.kind]
        const rep = h ? h({ task, inputs: q.inputs, claim: c }) : (task.kind === 'arch' ? defaultArch(q.inputs) : defaultSpec(q.inputs))
        if (rep === '__ABORT__') { aborted = true; break }
        if (rep === null) continue
        const abortAfter = !!(rep && typeof rep === 'object' && '__submitThenAbort' in rep)
        const payload = abortAfter ? rep.__submitThenAbort : rep
        writeFileSync(task.result_path, typeof payload === 'string' ? payload : JSON.stringify(payload))
        const sw = words(c.submit_cmd)
        const s = cli(...sw.slice(sw.indexOf('submit')), '--task', task.id)
        entry.submits.push(s)
        if (abortAfter) { aborted = true; break }
      }
      if (aborted) break
    }
    return {
      notes: [],
      ...(lastDone && lastDone.next_wave ? { next_wave_id: lastDone.next_wave.id, rows: lastDone.next_wave.rows } : {}),
      ...(lastDone && lastDone.halt ? { halt: true } : {}),
    }
  }
}

export async function drive(state, handlers = {}, { out, maxSteps = 10, log = [] } = {}) {
  const steps = []
  const outDir = path.join(out, 'wf-results')
  for (let i = 0; i < maxSteps; i++) {
    const n = cli('next', '--state', state)
    if (n.code !== 0 || n.stop) return { stop: n, steps }
    const res = await runWorkflow(n.args, fakeAgent(handlers, { log }))
    mkdirSync(outDir, { recursive: true })
    const f = path.join(outDir, `${n.call_id}-${i}.json`)
    writeFileSync(f, JSON.stringify(res))
    const g = cli('ingest', '--state', state, '--call', n.call_id, '--result', f)
    steps.push({ call: n.call_id, next: n, res, ingest: g })
    if (g.code !== 0) return { stop: g, steps }
  }
  return { stop: null, steps }
}

// verify が書く実験の結果（out/verify/experiments.json。#330）の fixture。実物の verify は呼ばない。
export function putExperimentResults(state, results) {
  putContract(state, 'verify', 'experiments.json', { schema: 1, results })
}
