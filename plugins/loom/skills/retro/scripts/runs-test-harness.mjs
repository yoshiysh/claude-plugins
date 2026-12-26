// runs-cli.mjs のテストの道具（#419）。一時の置き場・本物の ledger の口で作る run の記録・本物のプロセスで流す CLI・途中で落とす仕掛け。
// openLedger は呼んだ file から持ち主を導く（INV-2）。retro 以外の持ち主の run は、一時ディレクトリの skills/<持ち主>/scripts/ に置いた file から
// 子プロセスで開く。記録の場所の根（LOOM_RUNS_ROOT）と HOME は、全ての子プロセスで一時ディレクトリに向ける。
import assert from 'node:assert/strict'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const CLI = path.join(import.meta.dirname, 'runs-cli.mjs')
const API = pathToFileURL(realpathSync(path.join(import.meta.dirname, '..', '..', 'ledger', 'scripts', 'api.mjs'))).href
const LOCATE = path.join(import.meta.dirname, '..', '..', 'locate', 'scripts', 'locate-cli.mjs')
const BASE = Date.UTC(2026, 0, 2, 3, 0, 0, 0)
export const clock = (minute) => BASE + minute * 60000
export const iso = (minute) => new Date(clock(minute)).toISOString()

export const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'))
export const rowsFile = (dir) => path.join(dir, 'rows.jsonl')
export const rowsOf = (dir) => readFileSync(rowsFile(dir), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
// dir の下の全てのディレクトリとファイルの path と中身。
export function tree(dir) {
  const out = {}
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const f = path.join(d, name)
      if (lstatSync(f).isDirectory()) { out[`${path.relative(dir, f)}/`] = null; walk(f) } else out[path.relative(dir, f)] = readFileSync(f).toString('base64')
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}

// ---------------- 契約の見本 ----------------

const FRAME = { version: 1, rev: 0, cycle: 1, pending: null, calls: [], agents: [], events: [], fail_streak: 0, wave_seq: 0, hints_read: [], stopped: null }
export const ev = (n, kind, text, extra = {}) => ({ id: `E${n}`, cycle: 1, stage: 's', kind, text, ref: null, unit: null, ...extra })
export const stopOf = (stop, ...reasons) => ({ stop, reasons: reasons.length ? reasons : ['ok'] })
export const finding = (id, claim) => ({
  id, ids: [id], verdict: 'keep', claim, quote: claim, layer: 'spec', obligation: null, severity: 'HIGH', confidence: 'high', origin: 'reader', provenance: null,
  paths: ['docs/spec.md'], groups: [], claim_kind: 'doc_mismatch', evidence_level: 2, unverified: false, restored: false, dropped: false,
})
const OWN_FIELDS = {
  loom: { playbook: 'create', cycle_limit: 3, skills: [], unverified: [], notes: [] },
  verify: { mode: 'full', numeric: [], impl_key: null, checks: { passed: null, key: null, results: [] }, e2e: null, repro: [], symptom: [], before: null, mutants: null, after: null },
  implement: { design_version: 'd1', units: [], boundary_test: null },
  test: { design_from: 'design', design_version: 'd1', units: [] },
  audit: {
    phase: 'design', goal_version: 'g1', units: [], context: [], coverage: { total: 0, seen: 0, disclosed: 0, unseen: 0, ratio: 1 }, skip: [],
    full_review: { read: [], unread: [], state: 'read', reason: null, cause: null }, findings: { verdict_counts: [], layer_counts: [], confirmed: [], unverifiable: [] },
    references: [], groups: [], intents: [], undecided: [], phases: [], saturation: [], calibration: null, metrics: { reads_new: 0, reads_carried: 0, role_agents: [] },
  },
}
export const statusOf = (owner, extra = {}) => ({
  schema: 1, cycle: 1, stopped: null, questions: [], pending: null, events: [], calls: [], agents_total: 0, unseen: [], ...OWN_FIELDS[owner], ...extra,
})
const statusFile = (owner) => (owner === 'audit' ? 'status-design.json' : 'status.json')

// ---------------- run の記録を作る ----------------

const DRIVER = `import { readFileSync } from 'node:fs'
const { repo, frame, steps } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const out = {}
for (const s of steps) {
  const { open } = await import(new URL('../../' + s.owner + '/scripts/h.mjs', import.meta.url).href)
  const H = open(s.board, { now: () => s.at, ...(s.stage ? { stage: s.stage } : {}) })
  let r
  if (s.op === 'init') { H.init(structuredClone(frame), { repo, status: { file: s.args[0], data: () => s.args[1] } }); r = H.runBinding() }
  else if (s.op === 'rebind') { H.bindRun({ repo }); r = H.runBinding() }
  else if (s.op === 'continue') { H.continueRun(); r = H.runBinding() }
  else r = H[s.op](...s.args)
  if (s.as) out[s.as] = r === undefined ? null : r
}
process.stdout.write(JSON.stringify(out))
`

export function world(t) {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'retro-runs-')))
  t.after(() => rmSync(d, { recursive: true, force: true }))
  const dirOf = (...p) => { const x = path.join(d, ...p); mkdirSync(x, { recursive: true }); return x }
  const repo = dirOf('repo')
  dirOf('repo', '.git')
  const runs = path.join(d, 'runs')
  const env = { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: dirOf('home'), LOOM_RUNS_ROOT: runs }
  const skill = (owner, file, text) => { const f = path.join(dirOf('skills', owner, 'scripts'), file); if (!existsSync(f)) writeFileSync(f, text); return f }
  const node = (args, extra = {}) => spawnSync(process.execPath, args, { env: { ...env, ...extra }, encoding: 'utf8' })
  let n = 0

  const w = {
    d, repo, runs, env,
    board: (name) => dirOf('boards', name),
    // 黒板の中の、行の refs が指す本物のファイル。
    evidence: (board, name = 'result.json') => { const f = path.join(dirOf(path.relative(d, board), 'evidence'), name); writeFileSync(f, '{}\n'); return f },
    // 手順を 1 つの子プロセスで順に流し、as を持つ手順の返り値を返す。
    drive(steps) {
      const list = steps.flat(Infinity)
      for (const s of list) skill(s.owner, 'h.mjs', `import { openLedger } from ${JSON.stringify(API)}\nexport const open = (state, opts) => openLedger(import.meta.url, state, opts)\n`)
      const input = path.join(d, `steps-${++n}.json`)
      writeFileSync(input, JSON.stringify({ repo, frame: FRAME, steps: list }))
      const r = node([skill('driver', 'drive.mjs', DRIVER), input])
      assert.equal(r.status, 0, `fixture を作れない: ${r.stderr}`)
      return JSON.parse(r.stdout)
    },
    cli(argv, { args = [], extra = {} } = {}) {
      const r = node([...args, CLI, ...argv], extra)
      let out = null
      try { out = JSON.parse(r.stdout) } catch { /* 下で落とす */ }
      return { code: r.status, signal: r.signal, out, stderr: r.stderr }
    },
  }
  return w
}

// 1 つの手順。minute はその手順の時刻。
export const on = (owner, board, minute) => {
  const s = (op, args = [], extra = {}) => ({ owner, board, at: clock(minute), op, args, ...extra })
  return {
    init: (as) => s('init', [statusFile(owner), statusOf(owner)], { as }),
    rebind: (as) => s('rebind', [], { as }),
    cont: (as) => s('continue', [], { as }),
    record: (row, as) => s('record', [{ stage: owner, round: 1, state: 'started', refs: [], ...row }], { as }),
    finish: (stop, ...reasons) => s('finish', [stopOf(stop, ...reasons)]),
    attempt: (a) => s('setAttempt', [a]),
    status: (extra, file = statusFile(owner)) => s('writeContract', [file, statusOf(owner, extra)]),
    contract: (file, data, stage) => s('writeContract', [file, data], { stage }),
  }
}
// 欠落の無い単体の run: 開始と確定の手が黒板の中のファイルを指し、status の保存で stopped のとおりに止まる。
export function single(w, owner, name, minute, { events = [], stopped = stopOf('complete'), status = {}, open = 'init', refs = true } = {}) {
  const board = w.board(name)
  const o = on(owner, board, minute)
  const file = refs ? [w.evidence(board, `${owner}.json`)] : []
  return [
    o[open](`${owner}:${name}:${minute}`),
    o.record({ kind: 'start', subject: 'w1:t1', refs: file }),
    o.record({ kind: 'settle', subject: 'w1:t1', state: 'accepted', refs: file }),
    ...(stopped || events.length ? [o.status({ events, stopped, ...status })] : []),
  ]
}
// 単体の run を並べて作り、{ id, dir, board, rows } を同じ順で返す。specs は [owner, 黒板, 分, 選択]。
export function makeSingles(w, specs) {
  const out = w.drive(specs.map((x) => single(w, ...x)))
  return specs.map(([owner, name, minute]) => {
    const b = out[`${owner}:${name}:${minute}`]
    assert.ok(b && b.run_id, `fixture の前提: ${owner} の run が開いている`)
    return { id: b.run_id, dir: b.run_dir, board: w.board(name) }
  })
}

// 本物の locate の CLI を、担当が「対応の候補なし」を提出する形で最後まで流した run。locate は status を書かない。
export function locateRun(w, name) {
  const board = w.board(name)
  writeFileSync(path.join(w.repo, 'a.mjs'), 'export const alpha = 1\n')
  const cli = (command, ...args) => {
    const r = spawnSync(process.execPath, [LOCATE, command, '--state', board, ...args], { env: w.env, encoding: 'utf8' })
    assert.equal(r.status, 0, `locate ${command}: ${r.stderr || r.stdout}`)
    return JSON.parse(r.stdout)
  }
  cli('init', '--repo', w.repo, '--term', 'alpha')
  const { call } = cli('next')
  const who = ['--call', call, '--worker', 'w1']
  const task = cli('claim', ...who)
  const result = path.join(board, 'locate', 'results', `${call}-w1.json`)
  writeFileSync(result, JSON.stringify({ terms: task.terms.map((x) => ({ term: x.term, proposals: [] })), basis_hashes: Object.fromEntries(task.files.map((f) => [f.path, f.hash])) }))
  cli('submit', ...who)
  cli('ingest', '--call', call)
  assert.equal(cli('next').stop, true)
  const self = readJson(path.join(board, 'out', 'run', 'self-locate.json'))
  return { id: self.run_id, dir: self.run_dir, board }
}

// ---------------- retro を流す ----------------

export const ok = (r) => { assert.equal(r.code, 0, `終了状態 ${r.code}: ${r.stderr || JSON.stringify(r.out)}`); assert.ok(r.out, '標準出力が JSON'); return r.out }
// 拒否は終了状態 2 と JSON の出力。起動の失敗（終了状態 1）と区別する。
export const refused = (r) => { assert.equal(r.code, 2, `終了状態 ${r.code}: ${r.stderr || JSON.stringify(r.out)}`); assert.ok(r.out && r.out.ok === false, '標準出力が { ok: false, … } の JSON'); return r.out }

let retros = 0
export const retroState = (w) => w.board(`retro-${++retros}`)
export const initArgv = (w, board, extra = []) => ['init', '--state', board, '--repo', w.repo, ...extra]
export function initRetro(w, count, opts) {
  const board = retroState(w)
  const out = ok(w.cli(initArgv(w, board, count === undefined ? [] : ['--count', String(count)]), opts))
  const self = readJson(path.join(board, 'out', 'run', 'self-retro.json'))
  assert.equal(out.run_id, self.run_id)
  return { board, id: self.run_id, dir: self.run_dir, out }
}
export const next = (w, r, opts) => w.cli(['next', '--state', r.board], opts)
export function queries(r) {
  const dir = path.join(r.board, 'out', 'retro')
  return existsSync(dir) ? readdirSync(dir).filter((f) => /^probe-query-.*\.json$/.test(f)).map((f) => readJson(path.join(dir, f))) : []
}
export const queryOf = (r) => { const q = queries(r); assert.equal(q.length, 1, '問いの束は 1 つ'); return q[0] }
export const judgment = (id, basis, { verdict = 'supported', confirm = 'agree', ...extra } = {}) => ({
  intent_id: id, key: `k-${id}`, verdict, summary: `${id} の原因の本文`, quote: '根拠の事実から写した引用の文', support: [], basis, added_findings: [],
  confirm: confirm === null ? null : { verdict: confirm, quote: '根拠の事実から写した引用の文', reason: '確認の理由' }, ...extra,
})
// probe の答えを、probe の持ち主として契約で置く。
export function answer(w, r, judgments = [], undecided = []) {
  const id = queryOf(r).bundle_id
  w.drive([on('probe', r.board, 0).contract(`answer-${id}.json`, { schema: 1, bundle_id: id, judgments, undecided, groups: null })])
}
export const reportFile = (r) => path.join(r.dir, 'report.json')
export function completed(w, r) {
  const out = ok(next(w, r))
  assert.equal(out.stop, 'complete', JSON.stringify(out))
  assert.equal(out.report, reportFile(r), 'report は retro の run の記録の場所の report.json の絶対 path')
  const report = readJson(out.report)
  assert.deepEqual(out.reasons, [report.conclusion])
  return report
}
// 対象の確定から報告まで。問いが出たら judge(問い) の判定を答えに置く。
export function runRetro(w, count, judge = () => []) {
  const r = initRetro(w, count)
  const first = ok(next(w, r))
  if (first.step === 'probe') answer(w, r, judge(queryOf(r)))
  return { ...r, asked: first.step === 'probe', report: completed(w, r) }
}
export const runIn = (report, run) => { const x = report.runs.find((y) => y.run_id === run.id); assert.ok(x, `対象に ${run.id} がある`); return x }

// ---------------- 途中で落とす・割り込む仕掛け ----------------

// 書き込みの操作（置き換え・追記・印・削除）を数え、CRASH_AT 番目の直前で自分を SIGKILL する。
const CRASH = `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const append = fs.appendFileSync
const at = Number(process.env.CRASH_AT)
let n = 0
for (const k of ['renameSync', 'writeSync', 'rmSync']) {
  const real = fs[k]
  fs[k] = (...a) => {
    n += 1
    append(process.env.CRASH_LOG, k + '\\n')
    if (n === at) { process.kill(process.pid, 'SIGKILL'); for (;;) { /* 届くまで進まない */ } }
    return real(...a)
  }
}
syncBuiltinESMExports()
`
// HOOK_READ に合う path を初めて読み終えた直後に、HOOK_ROWS へ HOOK_ROW を 1 行足す（読んでいる間の、対象の run の追記）。
const APPEND = `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const real = fs.readFileSync
let done = false
fs.readFileSync = (f, ...a) => {
  const out = real(f, ...a)
  if (!done && f === process.env.HOOK_READ) { done = true; fs.appendFileSync(process.env.HOOK_ROWS, process.env.HOOK_ROW + '\\n') }
  return out
}
syncBuiltinESMExports()
`
const preload = (w, name, text) => { const f = path.join(w.d, name); writeFileSync(f, text); return ['--import', pathToFileURL(f).href] }
export function crashing(w, at) {
  const log = path.join(w.d, 'crash.log')
  writeFileSync(log, '')
  return { opts: { args: preload(w, 'crash.mjs', CRASH), extra: { CRASH_AT: String(at), CRASH_LOG: log } }, count: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length }
}
export const appending = (w, { read, rows, row }) => ({ args: preload(w, 'append.mjs', APPEND), extra: { HOOK_READ: read, HOOK_ROWS: rows, HOOK_ROW: row } })

// retro の黒板と全ての run の記録を取り置き、同じ path に戻す（契約は絶対 path を持つので、写した先では続けられない）。
export function checkpoint(w, r) {
  const keep = path.join(w.d, 'checkpoint')
  const pairs = [[r.board, path.join(keep, 'board')], [w.runs, path.join(keep, 'runs')]]
  rmSync(keep, { recursive: true, force: true })
  for (const [from, to] of pairs) cpSync(from, to, { recursive: true })
  return () => { for (const [from, to] of pairs) { rmSync(from, { recursive: true, force: true }); cpSync(to, from, { recursive: true }) } }
}
// 落ちた process の排他を消す。台帳の排他は利用者が手で消す約束で、run の排他の回収は ledger のテストが持つ。
export function dropLocks(r) {
  rmSync(path.join(r.board, 'retro', 'ledger.lock'), { force: true })
  for (const f of readdirSync(r.dir)) if (f.startsWith('run.lock')) rmSync(path.join(r.dir, f), { force: true })
}
