// probe のテストの道具。
// INV-2: stateDir の作成と fixture の契約ファイル書出はこの道具の中だけで行い、readContract 等の読み出し口は呼ばない。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { workflowSource } from '../../ledger/scripts/api.mjs'
import { main } from './probe-cli.mjs'

export const SOURCE = workflowSource('probe-run.js', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor

export function tmp(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'probe-test-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  return d
}

export function cli(...argv) {
  const r = main(argv)
  return { code: r.code, ...r.output }
}

export function putContract(dir, owner, file, data) {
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

export function seededQuery(file, extra = {}) {
  return {
    schema: 1,
    bundle_id: 'b-seeded',
    stage_label: 'exam',
    group: { enabled: true, guide: '同じ原因の指摘を束ねる', schema_hint: '{}' },
    units: [{ id: 'U1', path: 'src/app.md', file, start: 1, end: 10, context: false }],
    facts: [
      {
        id: 'F1', type: 'finding', origin: 'file', unit: 'U1',
        claim: 'エラー時の終了状態が 1 のままになっている',
        quote: 'エラー時に終了状態 1 を返す実装になっている。',
        subject: 'exit_code', obligation: 'AC1', layer: '実装',
        severity: 'HIGH', confidence: 'high', claim_kind: 'doc_mismatch', evidence_level: 1,
        locations: [{ unit: 'U1', file, start: 1, end: 10, quote: 'エラー時に終了状態 1 を返す実装になっている。' }],
      },
    ],
    intents: [
      {
        id: 'I1', key: 'k-finding-1', kind: 'finding',
        guide: '指摘 F1 を根拠に照らして keep か drop で判定する',
        verdicts: ['keep', 'drop'],
        verify: { mode: 'all', confirm_guide: 'F1 の判定が本文に照らして妥当か確かめる' },
        basis: ['F1'], related: [], omitted: 0, omitted_ids: [], omitted_more: 0,
        same_location: [], obligation: 'AC1',
        readable_files: [{ id: 'U1', file, start: 1, end: 10 }],
      },
    ],
    ...extra,
  }
}

export function unseededQuery(extra = {}) {
  return {
    schema: 1,
    bundle_id: 'b-unseeded',
    stage_label: 'retro',
    plan_guide: '出来事から根本原因の仮説を立てる',
    group: { enabled: false, guide: '', schema_hint: '{}' },
    units: [],
    facts: [
      {
        id: 'E1', type: 'event', origin: 'audit:impl', unit: 'U1',
        claim: '終了状態 2 の仕様に対して 1 を返した',
        quote: '終了状態 2 の仕様に対して 1 を返した',
        subject: null, obligation: null, layer: '実装',
        severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
      },
    ],
    intents: [],
    ...extra,
  }
}

export function setup(t, { owner = 'audit', query = null, standalone = false, docText = '# 仕様\n\nエラー時に終了状態 1 を返す実装になっている。\n', init = true } = {}) {
  const d = tmp(t)
  const state = path.join(d, 'state')
  mkdirSync(state, { recursive: true })
  const doc = putFile(d, 'src/app.md', docText)
  const q = typeof query === 'function' ? query(doc) : (query || seededQuery(doc))
  let initArgv
  if (standalone) {
    const qFile = putFile(d, 'standalone-query.json', JSON.stringify(q))
    initArgv = ['init', '--state', state, '--query', qFile]
  } else {
    putContract(state, owner, `probe-query-${q.bundle_id}.json`, q)
    initArgv = ['init', '--state', state, '--bundle', q.bundle_id]
  }
  const r = init ? cli(...initArgv) : null
  return {
    d, state, doc, query: q, r,
    drive: (handlers, opts = {}) => drive(state, handlers, { ...opts, out: d }),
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
  const line = String(prompt).split('\n').find((l) => l.includes('probe-cli.mjs') && /\sclaim\s/.test(` ${l} `))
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
        const rep = h ? h({ task, inputs: q.inputs, claim: c }) : null
        if (rep === '__ABORT__') { aborted = true; break }
        if (rep === null) continue
        const abortAfter = !!(rep && typeof rep === 'object' && '__submitThenAbort' in rep)
        const payload = abortAfter ? rep.__submitThenAbort : rep
        mkdirSync(path.dirname(task.result_path), { recursive: true })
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

export async function drive(state, handlers = {}, { out, maxSteps = 12, log = [] } = {}) {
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
