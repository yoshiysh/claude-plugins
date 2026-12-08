// locate の Workflow source（公開後は plugin の workflows/locate-run.js）の形と段構成を確かめる。
// meta と本体の literal の写しの一致、args の検査、tokens の差、本物の CLI と偽の役での
// propose → verify → query の流れ、runner（Codex）でも流れることを見る。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Workflow } from '../plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/runtime.mjs'
import { readSourceMetadata } from '../plugins/workflow/skills/dynamic-workflow-runner/scripts/runtime/source.mjs'
import { bodyLiteral, bodyMetaReferences } from './helpers/workflow-source.mjs'
import { WORKFLOW_LIMITS } from '../.agents/skills/locate/scripts/locate-core.mjs'

const ROOT = path.resolve(import.meta.dirname, '..')
const SKILL = path.join(ROOT, '.agents', 'skills', 'locate')
const WF = path.join(ROOT, 'plugins', 'loom', 'workflows', 'locate-run.js')
const CLI = path.join(SKILL, 'scripts', 'locate-cli.mjs')
const SRC = readFileSync(WF, 'utf8')
const META = readSourceMetadata(SRC)

function tmp(t, name) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), name)))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}
function cli(...args) {
  const out = spawnSync('node', [CLI, ...args], { encoding: 'utf8' })
  let body = null
  try { body = JSON.parse(out.stdout) } catch { /* 失敗時に stdout を assert で出す */ }
  return { status: out.status, body, stdout: out.stdout }
}
function runArgv(argv) {
  const out = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' })
  return { status: out.status, stdout: out.stdout }
}
function shellWords(line) {
  const out = []
  let cur = null
  let i = 0
  while (i < line.length) {
    const c = line[i]
    if (cur === null) {
      if (c === ' ' || c === '\t') { i++; continue }
      cur = ''
    }
    if (c === "'") {
      i++
      while (i < line.length && line[i] !== "'") { cur += line[i]; i++ }
      i++
    } else if (c === '\\' && i + 1 < line.length) {
      cur += line[i + 1]
      i += 2
    } else if (c === ' ' || c === '\t') {
      out.push(cur)
      cur = null
      i++
    } else {
      cur += c
      i++
    }
  }
  if (cur !== null) out.push(cur)
  return out
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
const BODY = SRC.replace(/^export const meta = /, 'const meta = ')
const runBody = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', BODY)
function runScript(args, agentFn, { budget } = {}) {
  const parallel = (ts) => Promise.all(ts.map((t) => Promise.resolve().then(t).catch(() => null)))
  const pipeline = (items, fn) => Promise.all(items.map((x, i) => Promise.resolve().then(() => fn(x, i)).catch(() => null)))
  return runBody(agentFn, parallel, pipeline, () => {}, () => {}, args, budget)
}

const PROPOSALS = { 'あとで買う': [{ names: ['wishlist'], paths: ['src/wishlist.ts'] }] }
function fakeAgent(log = []) {
  const fn = async (prompt, opts) => {
    const entry = { label: opts.label, phase: opts.phase, model: opts.model, effort: opts.effort, prompt }
    log.push(entry)
    if (opts.phase === 'verify') {
      const wd = prompt.split('\n').map((l) => l.trim()).find((l) => /\/locate\/verify\/[^/]+$/.test(l))
      assert.ok(wd, 'prompt に作業ディレクトリがある')
      const assignment = JSON.parse(readFileSync(path.join(wd, 'assignment.json'), 'utf8'))
      entry.claim = assignment
      const result = {
        verdicts: assignment.entries.map((e) => {
          const s = runArgv(['node', path.join(wd, 'locate-cli.mjs'), 'search', '--state', wd, '--name', e.names[0]])
          assert.equal(s.status, 0, s.stdout)
          const body = JSON.parse(s.stdout)
          return { entry: e.id, searches: 1, arrived_path: body.candidates.length ? body.candidates[0].path : null }
        }),
      }
      writeFileSync(path.join(wd, 'result.json'), JSON.stringify(result))
      return { notes: [] }
    }
    const claimArgv = shellWords(prompt.split('\n').find((l) => l.includes(' claim --state ')))
    const cl = runArgv(claimArgv)
    assert.equal(cl.status, 0, cl.stdout)
    const claim = JSON.parse(cl.stdout)
    entry.claim = claim
    const result = {
      terms: claim.terms.map((tm) => ({ term: tm.term, proposals: PROPOSALS[tm.term] || [] })),
      basis_hashes: Object.fromEntries(claim.files.map((f) => [f.path, f.hash])),
    }
    const writeLine = prompt.split('\n').find((l) => l.includes('結果の JSON を ') && l.includes(' に Write で書き'))
    const m = writeLine && writeLine.match(/結果の JSON を (\S+) に Write で書き/)
    assert.ok(m, 'prompt に結果ファイルの置き場がある')
    const resultPath = m[1]
    mkdirSync(path.dirname(resultPath), { recursive: true })
    writeFileSync(resultPath, JSON.stringify(result))
    const submitArgv = shellWords(prompt.split('\n').find((l) => l.includes(' submit --state ')))
    assert.ok(!submitArgv.includes('--result'), 'submit 命令は --result を渡さず持ち主の置き場から読む')
    const sb = runArgv(submitArgv)
    assert.equal(sb.status, 0, sb.stdout)
    return { notes: [] }
  }
  fn.log = log
  return fn
}
function project(t) {
  const repo = tmp(t, 'loc-repo-')
  mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFileSync(path.join(repo, 'src', 'wishlist.ts'), 'export const wishlist = []\n')
  writeFileSync(path.join(repo, 'src', 'cart.ts'), 'export const cart = []\n')
  const state = path.join(tmp(t, 'loc-state-'), 'state')
  const r = cli('init', '--state', state, '--repo', repo, '--term', 'あとで買う')
  assert.equal(r.status, 0, r.stdout)
  return { repo, state }
}
function ingestCall(t, state, call, res) {
  const f = path.join(tmp(t, 'loc-wf-result-'), 'result.json')
  writeFileSync(f, JSON.stringify(res))
  const g = cli('ingest', '--state', state, '--call', call, '--result', f)
  assert.equal(g.status, 0, g.stdout)
  return g
}

test('meta: name と phases と requirements が固定の形で、limits の写しが本体の literal と一致する。本体は meta を参照しない', () => {
  assert.equal(META.name, 'locate-run')
  assert.deepEqual([...META.requirements], ['fresh-thread', 'workspace-write'])
  assert.deepEqual(META.phases.map((p) => p.title), ['propose', 'verify'], '段は propose と verify の 2 つだけ')
  for (const p of META.phases) assert.ok(typeof p.detail === 'string' && p.detail.length > 0)
  assert.deepEqual({ ...META.limits }, { maxAgents: 8, concurrency: 8, timeoutMs: 12000000, agentTimeoutMs: 600000, maxOutputBytes: 4000000 })
  assert.deepEqual(bodyLiteral(SRC, 'LIMITS'), { ...META.limits }, '本体の LIMITS は meta.limits の写し')
  assert.deepEqual(WORKFLOW_LIMITS, { ...META.limits }, 'CLI（locate-core.mjs）が Workflow source から導く LIMITS も一致する（CLI の側に数値の写しは無い）')
  assert.deepEqual(bodyMetaReferences(SRC), [], 'native Workflow は本体に meta を渡さないので、本体は meta を参照しない')
})

test('propose の GUIDE: 主たる対応を先頭に置くことと、表示の用語でもロジックのファイルを主にすることが定められている', () => {
  assert.ok(SRC.includes('主たる対応'), 'GUIDE に主たる対応の定めがある')
  assert.ok(SRC.includes('proposals の先頭に置く'), '主たる対応を提案の先頭に置く')
  assert.ok(SRC.includes('主たる対応にしない'), '薄い委譲と表示部品は、実体のファイルがある場合は主たる対応にしない')
  assert.ok(SRC.includes('表示する状態を決めるロジックのファイル'), '表示の用語では、表示する状態を決めるロジックのファイルを主たる対応にする')
})

test('args の検査: 形が壊れた args では役を起動せず、返り値は {agents: [], tokens} だけ', async () => {
  const started = []
  const fn = async (p, o) => { started.push(o.label); return { notes: [] } }
  const row = { id: 'w1', role: 'proposer', model: 'opus', effort: 'medium', stage: 'propose' }
  const okPaths = { w1: { result: '/s/locate/results/call-1-w1.json' } }
  const broken = [
    { callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [row] } },
    { state: '/s', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [row] } },
    { state: '/s', callId: 'call-1', paths: okPaths, wave: { id: 1, rows: [row] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', wave: { id: 1, rows: [row] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [{ ...row, stage: 'review' }] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: 'w1' } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [{ id: 'w1', role: 'proposer', model: 'opus', stage: 'propose' }] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: [row, row] } },
    { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: okPaths, wave: { id: 1, rows: Array.from({ length: 9 }, (_, i) => ({ ...row, id: `w${i + 1}` })) } },
  ]
  for (const a of broken) {
    const r = await runScript(a, fn)
    assert.deepEqual(Object.keys(r).sort(), ['agents', 'tokens'])
    assert.deepEqual(r.agents, [])
  }
  assert.deepEqual(started, [])
})

test('tokens: 呼び出しの始めと返す直前の budget.spent() の差で、読めないときは null', async () => {
  const args = { state: '/s', callId: 'call-1', cli: '/s/locate/locate-cli.mjs', paths: { w1: { result: '/s/locate/results/call-1-w1.json' } }, wave: { id: 1, rows: [{ id: 'w1', role: 'proposer', model: 'opus', effort: 'medium', stage: 'propose' }] } }
  const noop = async () => ({ notes: [] })
  let v = 5000
  const advancing = { spent: () => { v += 1000; return v } }
  const r1 = await runScript(args, noop, { budget: advancing })
  assert.equal(r1.agents.length, 1)
  assert.equal(r1.tokens, 1000, '累計でなく差')
  const r2 = await runScript(args, noop, { budget: {} })
  assert.equal(r2.tokens, null)
  const r3 = await runScript(args, noop)
  assert.equal(r3.tokens, null)
})

test('流れ: 本物の CLI と偽の役で propose → verify → query まで進む。prompt に入力データは載らない', async (t) => {
  const { state } = project(t)
  const log = []
  const agentFn = fakeAgent(log)

  const n1 = cli('next', '--state', state)
  assert.equal(n1.body.stage, 'propose')
  const args1 = JSON.parse(readFileSync(n1.body.args_path, 'utf8'))
  assert.deepEqual(Object.keys(args1).sort(), ['callId', 'cli', 'paths', 'state', 'wave'], 'args は {state, callId, wave, cli, paths} だけ')
  const r1 = await runScript(args1, agentFn)
  assert.equal(r1.agents.length, 1)
  assert.deepEqual(
    { role: r1.agents[0].role, stage: r1.agents[0].stage, model: r1.agents[0].model, effort: r1.agents[0].effort, ok: r1.agents[0].ok },
    { role: 'proposer', stage: 'propose', model: 'opus', effort: 'medium', ok: true },
  )
  assert.equal(r1.tokens, null, 'budget が無い注入では tokens は null')
  const p1 = log[0].prompt
  const claimLine = p1.split('\n').find((l) => l.includes(' claim --state '))
  for (const absent of ['--wave', '--model', '--effort', '--stage']) assert.ok(!claimLine.includes(absent), `claim の命令に ${absent} は無い`)
  assert.ok(p1.includes(path.join(state, 'locate', 'results', `${args1.callId}-w1.json`)), '結果ファイルの置き場は <stateDir>/locate/results/<callId>-<worker>.json')
  assert.ok(!p1.includes('あとで買う'), '用語は prompt に載らず claim で取る')
  assert.ok(!p1.includes('src/wishlist.ts'), '写しや前の役の出力は prompt に載らない')
  ingestCall(t, state, args1.callId, r1)

  const n2 = cli('next', '--state', state)
  assert.equal(n2.body.stage, 'verify', '提案の段が閉じてから裏取りの段が始まる')
  const args2 = JSON.parse(readFileSync(n2.body.args_path, 'utf8'))
  const r2 = await runScript(args2, agentFn)
  assert.equal(r2.agents.length, 1)
  assert.deepEqual(
    { role: r2.agents[0].role, stage: r2.agents[0].stage, model: r2.agents[0].model, effort: r2.agents[0].effort, ok: r2.agents[0].ok },
    { role: 'verifier', stage: 'verify', model: 'sonnet', effort: 'high', ok: true },
  )
  const vc = log[1].claim
  assert.deepEqual(vc.entries.map((e) => e.names), [['wishlist']])
  assert.ok(!('paths' in vc.entries[0]), '裏取り役の担当（assignment.json）はパスを伏せる')
  assert.ok(existsSync(path.join(state, 'locate', 'verify', `${args2.callId}-w1`, 'result.json')), '裏取りの結果ファイルは役用ディレクトリにある（提出は ingest が行う）')
  ingestCall(t, state, args2.callId, r2)

  const fin = cli('next', '--state', state)
  assert.equal(fin.body.stop, true)
  const q = cli('query', '--state', state, '--term', 'あとで買う')
  assert.equal(q.body.status, 'found')
  assert.deepEqual(q.body.paths, ['src/wishlist.ts'])
  assert.deepEqual(q.body.basis[0].names, ['wishlist'])
  const stt = cli('status', '--state', state)
  assert.equal(stt.body.by_status.verified, 1)
})

test('runner: Codex の runner でも propose の呼び出しが流れ、tokens は null', async (t) => {
  const { state } = project(t)
  const log = []
  const backend = (agentFn) => ({ capabilities: ['read-only', 'fresh-thread', 'workspace-write'], run: (prompt, options) => agentFn(prompt, options) })
  const n1 = cli('next', '--state', state)
  const args1 = JSON.parse(readFileSync(n1.body.args_path, 'utf8'))
  const res = await Workflow(
    { scriptPath: WF, args: args1 },
    { backend: backend(fakeAgent(log)), runDir: path.join(tmp(t, 'loc-run-'), 'run'), trustedSource: true, ...META.limits },
  )
  assert.equal(res.agents.length, 1)
  assert.equal(res.agents[0].role, 'proposer')
  assert.equal(res.agents[0].ok, true)
  assert.equal(res.tokens, null, 'runner では消費量を読めないので null')
  ingestCall(t, state, args1.callId, res)
  const map = JSON.parse(readFileSync(path.join(state, 'locate', 'map.json'), 'utf8'))
  assert.equal(map.entries.length, 1)
  assert.equal(map.entries[0].status, 'proposed')
  assert.ok(existsSync(path.join(state, 'locate', 'results', `${args1.callId}-w1.json`)), '結果ファイルが規約の置き場にある')
})

test('verify の prompt: 役用ディレクトリで動き、submit の命令を含まず、読まない対象を明記する', async (t) => {
  const { state } = project(t)
  const log = []
  const agentFn = fakeAgent(log)
  const n1 = cli('next', '--state', state)
  const args1 = JSON.parse(readFileSync(n1.body.args_path, 'utf8'))
  const r1 = await runScript(args1, agentFn)
  ingestCall(t, state, args1.callId, r1)
  const n2 = cli('next', '--state', state)
  assert.equal(n2.body.stage, 'verify')
  const args2 = JSON.parse(readFileSync(n2.body.args_path, 'utf8'))
  let prompt = null
  const capture = async (p) => { prompt = p; return { notes: [] } }
  await runScript(args2, capture)
  assert.ok(prompt.includes(path.join(state, 'locate', 'verify', `${args2.callId}-w1`)), '作業ディレクトリが prompt にある')
  assert.ok(prompt.includes('assignment.json'), '担当は assignment.json で取る')
  assert.ok(!prompt.includes(' submit --state '), '裏取り役の prompt に submit の命令は無い（提出は呼ぶ側の ingest）')
  assert.ok(!prompt.includes(' claim --state '), '裏取り役の prompt に claim の命令も無い')
  assert.ok(prompt.includes('map.json') && prompt.includes('読まない'), '読まない対象（stateDir 本体の locate/map.json など）が明記されている')
})
