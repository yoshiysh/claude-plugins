#!/usr/bin/env node
// 対応表を書く唯一の口。init → next →（Workflow が役を起動し、役が claim・submit で対応表と
// 読み書きする）→ ingest を繰り返し、next が止まる条件を返したら終わる。
// lock・atomic な書き込み・launcher は全て ledger の API に委ねる（INV-1・INV-2・INV-3）。
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LedgerError, openLedger, readLatestOwn } from '../../ledger/scripts/api.mjs'
import { MAP_FORMAT, MAX_AGENTS_PER_CALL, commonContextBytes, enumerateTree, extractNames, nameAppearsIn, normalizeTerm, packBundles, rankCandidates, sha, termBytes } from './locate-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const LAUNCHER = 'locate-cli.mjs'
const MAP_NAME = 'map.json'
const FILES_NAME = 'files.json'
const META_NAME = 'meta.json'
const LOCK_NAME = 'search.lock'

export class Fail extends Error { constructor(msg, extra = {}) { super(msg); this.extra = extra } }

function lockOpts(extra = {}) {
  const ms = Number(process.env.LOCATE_LOCK_WAIT_MS)
  return { staleIsBusy: true, ...(ms > 0 ? { lockWaitMs: ms } : {}), ...extra }
}
const ledgerOf = (stateDir, extra = {}) => openLedger(import.meta.url, stateDir, lockOpts(extra))

const MULTI = ['term', 'vocabulary']
const KNOWN = {
  init: ['state', 'store', 'repo', 'term', 'vocabulary', 'roles', 'max-agents-total'],
  next: ['state'], claim: ['state', 'call', 'worker'], submit: ['state', 'call', 'worker'],
  ingest: ['state', 'call', 'result'], query: ['state', 'term'], search: ['state', 'name', 'limit'], status: ['state'],
}
function parse(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { o._.push(a); continue }
    const k = a.slice(2)
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Fail(`--${k} に値が無い`)
    i++
    if (MULTI.includes(k)) (o[k] = o[k] || []).push(v)
    else o[k] = v
  }
  const known = KNOWN[o._[0]]
  if (known) for (const k of Object.keys(o)) if (k !== '_' && !known.includes(k)) throw new Fail(`${o._[0]} が受け付けない引数: --${k}`)
  return o
}
const read = (p) => readFileSync(p, 'utf8')
const need = (o, k) => { if (!o[k]) throw new Fail(`--${k} が要る`); return o[k] }
function posInt(o, k) {
  if (o[k] === undefined) return undefined
  if (!/^[1-9]\d*$/.test(o[k]) || !Number.isSafeInteger(Number(o[k]))) throw new Fail(`--${k} は正の整数: ${o[k]}`)
  return Number(o[k])
}

const snapRel = (hash) => `snap/${hash}.txt`
const PROPOSE_RESULTS = 'results'
const proposeResultRel = (callId, worker) => `${PROPOSE_RESULTS}/${callId}-${worker}.json`
const verifyWorkRel = (callId, worker) => `verify/${callId}-${worker}`
const resultRelFor = (call, worker) => (call.stage === 'propose' ? proposeResultRel(call.id, worker) : `${verifyWorkRel(call.id, worker)}/result.json`)

function writeSnap(H, hash, buf) {
  const rel = snapRel(hash)
  if (!H.ownExists(rel)) H.writeOwn(rel, buf.toString('utf8'))
}
function parseMapText(raw) {
  let map
  try { map = JSON.parse(raw) } catch { return { problem: 'unreadable' } }
  if (map === null || typeof map !== 'object' || map.format !== MAP_FORMAT) return { problem: 'format', format: map && map.format }
  if (!Array.isArray(map.entries)) return { problem: 'entries' }
  return { map }
}
function load(H, dir) {
  const mp = H.ownPath(MAP_NAME)
  if (!H.ownExists(MAP_NAME)) throw new Fail(`対応表が無い: ${mp}（init を先に流す）`)
  let raw = ''
  try { raw = H.readOwn(MAP_NAME) } catch { raw = '' }
  const { map, problem, format } = parseMapText(raw)
  if (problem === 'unreadable') throw new Fail(`対応表が読めない: ${mp}`)
  if (problem === 'format') throw new Fail(`対応表の形式が ${MAP_FORMAT} と違う: ${format}（新しい stateDir で init からやり直す）`)
  if (problem === 'entries') throw new Fail(`対応表の形式が古い（対応の一覧を持たない）: ${mp}`)
  let files, meta
  try { files = JSON.parse(H.readOwn(FILES_NAME)); meta = JSON.parse(H.readOwn(META_NAME)) } catch { throw new Fail(`state が読めない: ${dir}（files.json か meta.json が壊れている）`) }
  return { H, dir, meta, files, map }
}
function save(S) {
  S.H.writeOwn(FILES_NAME, JSON.stringify(S.files, null, 1))
  S.H.writeOwn(MAP_NAME, JSON.stringify(S.map, null, 1))
  S.H.writeOwn(META_NAME, JSON.stringify(S.meta, null, 1))
}

function snapshotFiles(S) {
  return S.files.files.map((f) => ({ path: f.path, content: S.H.readOwn(snapRel(f.hash)) }))
}
const snapshotByPath = (S) => new Map(snapshotFiles(S).map((f) => [f.path, f]))
const fileOf = (S, p) => S.files.files.find((f) => f.path === p)
const entryOf = (S, id) => S.map.entries.find((e) => e.id === id)
const termObj = (S, nt) => S.meta.terms.find((t) => t.normalized_term === nt)

function changedPaths(S) {
  const out = []
  for (const f of S.files.files) {
    let buf = null
    try { buf = readFileSync(path.join(S.meta.repo, f.path)) } catch { buf = null }
    if (buf === null) { if (!f.missing) out.push(f.path) } else if (f.missing || sha(buf) !== f.hash) out.push(f.path)
  }
  return out
}
function refreshFiles(S) {
  const changed = changedPaths(S)
  if (!changed.length) return changed
  const set = new Set(changed)
  for (const f of S.files.files) {
    if (!set.has(f.path)) continue
    let buf = null
    try { buf = readFileSync(path.join(S.meta.repo, f.path)) } catch { buf = null }
    if (buf === null) f.missing = true
    else { f.hash = sha(buf); f.size = buf.length; delete f.missing; writeSnap(S.H, f.hash, buf) }
  }
  for (const e of S.map.entries) {
    if ((e.status === 'proposed' || e.status === 'verified') && e.paths.some((p) => set.has(p))) {
      e.status = 'invalid'
      e.invalid_reason = 'snapshot_hash_changed'
    }
  }
  return changed
}
function effectiveEntries(S) {
  const set = new Set(changedPaths(S))
  if (!set.size) return S.map.entries
  return S.map.entries.map((e) => ((e.status === 'proposed' || e.status === 'verified') && e.paths.some((p) => set.has(p)) ? { ...e, status: 'invalid' } : e))
}

const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE']
function gitEnv() {
  const env = { ...process.env, LC_ALL: 'C' }
  for (const k of GIT_LOCATION_VARS) delete env[k]
  return env
}
function repoKey(repoReal) {
  const r = spawnSync('git', ['-C', repoReal, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv() })
  const notGit = (r.error && r.error.code === 'ENOENT') || (!r.error && r.status !== 0 && /not a git repository/.test(r.stderr))
  if (notGit) return `${path.basename(repoReal)}-${sha(repoReal).slice(0, 12)}`
  if (r.error || r.status !== 0 || !r.stdout.trim()) throw new Fail(`repo の鍵を作れない: git rev-parse --git-common-dir が失敗した（${r.error ? r.error.message : `終了状態 ${r.status}: ${(r.stderr || '').trim()}`}）`)
  const base = realpathSync(path.resolve(repoReal, r.stdout.trim()))
  return `${path.basename(path.dirname(base))}-${sha(base).slice(0, 12)}`
}
function readPriorRun(keyDir, repoReal) {
  const latest = readLatestOwn(import.meta.url, keyDir, MAP_NAME, { outsideOf: repoReal })
  if (!latest) return { priorDir: null, prior: null }
  const { map, problem } = parseMapText(latest.text)
  if (problem) throw new Fail('init の入力が定まらない', { problems: [`前の表の形式が ${MAP_FORMAT} と違う（${{ unreadable: 'JSON として読めない', format: '形式名が違う', entries: 'entries が配列でない' }[problem]}）: ${latest.file}（この最新の run を ${path.dirname(latest.state)} の外へ退けるか、別の --store で始める）`] })
  return { priorDir: latest.state, prior: map }
}
const DECIDED = (e) => e.status === 'verified' || (e.status === 'rejected' && e.evidence && (e.evidence.kind === 'deterministic' || e.evidence.kind === 'verifier'))
function carryEntries(prior, found) {
  const now = new Map(found.map((f) => [f.path, f.hash]))
  const byTerm = new Map()
  for (const e of prior.entries) { if (!byTerm.has(e.normalized_term)) byTerm.set(e.normalized_term, []); byTerm.get(e.normalized_term).push(e) }
  const ok = new Set()
  for (const [nt, es] of byTerm) {
    const verified = es.filter((e) => e.status === 'verified')
    if (!verified.length || !es.every(DECIDED)) continue
    if (verified.every((e) => e.hashes && e.paths.every((p) => e.hashes[p] !== undefined) && Object.entries(e.hashes).every(([p, h]) => now.get(p) === h))) ok.add(nt)
  }
  return prior.entries.filter((e) => e.status === 'verified' && ok.has(e.normalized_term))
}
function carriedSummary(S, entries) {
  const carried = entries.filter((e) => e.carried_from)
  const nts = new Set(carried.map((e) => e.normalized_term))
  return {
    from: carried.length ? carried[0].carried_from.state : null,
    terms: S.meta.terms.filter((t) => nts.has(t.normalized_term)).map((t) => t.term),
    entries: { verified: carried.filter((e) => e.status === 'verified').length, invalid: carried.filter((e) => e.status === 'invalid').length },
  }
}

function cmdInit(o) {
  const problems = []
  if (!!o.state === !!o.store) throw new Fail('init の入力が定まらない', { problems: ['--state か --store のどちらか 1 つが要る（持ち越すなら --store、1 回きりなら --state）'] })
  const repoRaw = need(o, 'repo')
  const repoAbs = path.resolve(repoRaw)
  let repoReal = null
  if (!existsSync(repoAbs) || !statSync(repoAbs).isDirectory()) problems.push(`対象 repo が実在しない: ${repoRaw}`)
  else repoReal = realpathSync(repoAbs)
  const terms = []
  const seenT = new Set()
  for (const t of o.term || []) {
    const nt = normalizeTerm(t)
    if (!nt || seenT.has(nt)) continue
    seenT.add(nt)
    terms.push({ term: t, normalized_term: nt })
  }
  if (!terms.length) problems.push('探す用語が 0 件（--term が要る）')
  let dir = o.state ? path.resolve(o.state) : null
  let key = null
  let priorDir = null
  let prior = null
  let keyDir = null
  if (o.store && repoReal) {
    key = repoKey(repoReal)
    keyDir = path.join(path.resolve(o.store), key)
    dir = path.join(keyDir, `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`)
  }
  if (problems.length) throw new Fail('init の入力が定まらない', { problems })
  if (keyDir) ({ priorDir, prior } = readPriorRun(keyDir, repoReal))
  const roles = { ...JSON.parse(read(path.join(HERE, 'roles.json'))), ...(o.roles ? JSON.parse(read(o.roles)) : {}) }
  for (const k of ['proposer', 'verifier']) if (!roles[k] || !roles[k].model || !roles[k].effort) throw new Fail(`roles に ${k} の model と effort が要る`)
  const maxAgents = posInt(o, 'max-agents-total') ?? 32

  const H = ledgerOf(dir, { createState: true, outsideOf: repoReal })
  return H.withLock(() => {
    if (H.ownExists(MAP_NAME)) {
      throw new Fail('init の入力が定まらない', { problems: [`stateDir に対応表が既にある: ${H.ownPath(MAP_NAME)}（--state の run は持ち越さない。持ち越すなら --store で新しい run を作る）`] })
    }
    H.bindRun({ repo: repoReal })
    const found = enumerateTree(repoReal)
    for (const f of found) writeSnap(H, f.hash, readFileSync(path.join(repoReal, f.path)))
    const S = {
      H,
      dir: path.resolve(dir),
      meta: {
        repo: repoReal, terms, vocabulary: (o.vocabulary || []).map((v) => path.resolve(v)), roles, max_agents_total: maxAgents,
        agents_launched: 0, call_seq: 0, assignment_seq: 0, entry_seq: 0, propose_closed: false, calls: [], assignments: [],
      },
      files: { files: found.map((f) => ({ path: f.path, hash: f.hash, size: f.size })) },
      map: { format: MAP_FORMAT, entries: [] },
    }
    for (const e of prior ? carryEntries(prior, found) : []) {
      let t = termObj(S, e.normalized_term)
      if (!t) { t = { term: e.term, normalized_term: e.normalized_term }; S.meta.terms.push(t) }
      S.meta.entry_seq += 1
      S.map.entries.push({
        id: `M${S.meta.entry_seq}`, term: t.term, normalized_term: e.normalized_term, names: e.names, paths: e.paths,
        status: 'verified', evidence: e.evidence, assignment: null, hashes: e.hashes, carried_from: { state: priorDir, entry: e.id },
      })
    }
    save(S)
    H.writeLauncher(CLI_PATH, LAUNCHER)
    return { ok: true, state: S.dir, ...(key ? { key } : {}), repo: repoReal, files: found.length, terms: S.meta.terms.map((t) => t.term), carried: carriedSummary(S, S.map.entries) }
  }, { name: LOCK_NAME })
}

function openCall(S, stage) {
  S.meta.call_seq += 1
  const call = { id: `call-${S.meta.call_seq}`, wave_id: S.meta.call_seq, stage, closed: false, rows: [], args_path: null, launch: null }
  S.meta.calls.push(call)
  return call
}
function addAssignment(S, call, roleKey, extra) {
  const role = S.meta.roles[roleKey]
  const worker = `w${call.rows.length + 1}`
  S.meta.assignment_seq += 1
  const a = { id: `A${S.meta.assignment_seq}`, call: call.id, worker, stage: call.stage, role: roleKey, terms: [], entry_ids: [], proposal_assignment: null, submitted: false, ...extra }
  S.meta.assignments.push(a)
  call.rows.push({ id: worker, role: roleKey, model: role.model, effort: role.effort, stage: call.stage })
  return a
}
function finishCall(S, call) {
  const cli = S.H.writeLauncher(CLI_PATH, LAUNCHER)
  const paths = {}
  if (call.stage === 'propose') S.H.ownDir(PROPOSE_RESULTS)
  for (const w of call.rows) {
    paths[w.id] = call.stage === 'propose'
      ? { result: S.H.ownPath(proposeResultRel(call.id, w.id)) }
      : { work: S.H.ownPath(verifyWorkRel(call.id, w.id)) }
  }
  const argsRel = `args-${call.id}.json`
  call.args_path = S.H.ownPath(argsRel)
  S.H.writeOwn(argsRel, JSON.stringify({ state: S.dir, callId: call.id, wave: { id: call.wave_id, rows: call.rows }, cli, paths }, null, 1))
  S.meta.agents_launched += call.rows.length
}
const packLine = (role) => (role.context_tokens ?? 1000000) * 1 / 4 * 2

function writeVerifyWorkDir(S, a) {
  const base = verifyWorkRel(a.call, a.worker)
  S.H.writeOwn(`${base}/assignment.json`, JSON.stringify({
    call: a.call, worker: a.worker, assignment: a.id, stage: 'verify',
    entries: a.entry_ids.map((id) => { const e = entryOf(S, id); return { id: e.id, term: e.term, names: e.names } }),
  }, null, 1))
  // 裏取り役が --state <wd> で search を流したとき、openLedger(import.meta.url, wd) が <wd>/locate/ を読む。
  S.H.writeOwn(`${base}/locate/${FILES_NAME}`, JSON.stringify(S.files, null, 1))
  S.H.writeOwn(`${base}/locate/${MAP_NAME}`, JSON.stringify({ format: MAP_FORMAT, entries: [] }, null, 1))
  S.H.writeOwn(`${base}/locate/${META_NAME}`, JSON.stringify({ role: 'verify-work' }, null, 1))
  for (const f of S.files.files) S.H.linkOwn(snapRel(f.hash), `${base}/locate/${snapRel(f.hash)}`)
  S.H.writeLauncher(CLI_PATH, `${base}/${LAUNCHER}`)
}

const callOpened = (call) => ({ kind: 'start', stage: call.stage, subject: `call:${call.id}`, state: 'opened' })
function cmdNext(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  return H.withLock(() => {
    const S = load(H, dir)
    refreshFiles(S)
    const open = S.meta.calls.find((c) => !c.closed)
    if (open) { H.record(callOpened(open)); save(S); return { ok: true, call: open.id, stage: open.stage, args_path: open.args_path, rows: open.rows.length } }
    const remaining = S.meta.max_agents_total - S.meta.agents_launched
    const assignedTerms = new Set(S.meta.assignments.filter((a) => a.stage === 'propose').flatMap((a) => a.terms))
    const carriedTerms = new Set(S.map.entries.filter((e) => e.carried_from).map((e) => e.normalized_term))
    const unproposed = S.meta.terms.filter((t) => !assignedTerms.has(t.normalized_term) && !carriedTerms.has(t.normalized_term))
    if (unproposed.length && !S.meta.propose_closed) {
      if (remaining <= 0) {
        S.meta.propose_closed = true
      } else {
        const filePaths = S.files.files.map((f) => f.path)
        const names = extractNames(snapshotFiles(S))
        const bundles = packBundles(unproposed, (t) => termBytes(t.term), packLine(S.meta.roles.proposer) - commonContextBytes(filePaths, names))
        const call = openCall(S, 'propose')
        for (const b of bundles.slice(0, Math.min(MAX_AGENTS_PER_CALL, remaining))) addAssignment(S, call, 'proposer', { terms: b.map((t) => t.normalized_term) })
        finishCall(S, call)
        H.record(callOpened(call))
        save(S)
        return { ok: true, call: call.id, stage: 'propose', args_path: call.args_path, rows: call.rows.length }
      }
    }
    const byPath = snapshotByPath(S)
    for (const e of S.map.entries) {
      if (e.status === 'proposed' && !nameAppearsIn(e.names, e.paths, byPath)) {
        e.status = 'rejected'
        e.evidence = { kind: 'deterministic', reason: 'name_not_found_in_target' }
      }
    }
    const verifyAssigned = new Set(S.meta.assignments.filter((a) => a.stage === 'verify').flatMap((a) => a.entry_ids))
    const pending = S.map.entries.filter((e) => e.status === 'proposed' && !verifyAssigned.has(e.id))
    if (pending.length) {
      if (remaining <= 0) {
        save(S)
        H.finish({ stop: 'limit', reasons: ['budget_exhausted'] })
        return { ok: true, stop: true, reason: 'budget_exhausted', stage: 'verify' }
      }
      const byAssign = new Map()
      for (const e of pending) { if (!byAssign.has(e.assignment)) byAssign.set(e.assignment, []); byAssign.get(e.assignment).push(e) }
      const call = openCall(S, 'verify')
      for (const g of [...byAssign.values()].slice(0, Math.min(MAX_AGENTS_PER_CALL, remaining))) {
        const a = addAssignment(S, call, 'verifier', { entry_ids: g.map((e) => e.id), terms: [...new Set(g.map((e) => e.normalized_term))], proposal_assignment: g[0].assignment })
        writeVerifyWorkDir(S, a)
      }
      finishCall(S, call)
      H.record(callOpened(call))
      save(S)
      return { ok: true, call: call.id, stage: 'verify', args_path: call.args_path, rows: call.rows.length }
    }
    save(S)
    H.finish({ stop: 'complete', reasons: [] })
    return { ok: true, stop: true }
  }, { name: LOCK_NAME })
}

function cmdClaim(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  const S = load(H, dir)
  const callId = need(o, 'call')
  const worker = need(o, 'worker')
  const call = S.meta.calls.find((c) => c.id === callId)
  if (!call) throw new Fail(`呼び出しが無い: ${callId}`)
  if (call.closed) throw new Fail(`呼び出しは閉じている: ${callId}`)
  const a = S.meta.assignments.find((x) => x.call === callId && x.worker === worker)
  if (!a) throw new Fail(`担当が無い: call ${callId} worker ${worker}`)
  if (a.submitted) throw new Fail(`担当は提出済み: ${a.id}`)
  if (call.stage === 'propose') {
    return {
      ok: true, call: callId, worker, assignment: a.id, stage: 'propose',
      terms: a.terms.map((nt) => termObj(S, nt)),
      files: S.files.files.filter((f) => !f.missing).map((f) => ({ path: f.path, hash: f.hash, snap: H.ownPath(snapRel(f.hash)) })),
      names: extractNames(snapshotFiles(S)),
    }
  }
  return {
    ok: true, call: callId, worker, assignment: a.id, stage: 'verify', state: dir,
    entries: a.entry_ids.map((id) => { const e = entryOf(S, id); return { id: e.id, term: e.term, names: e.names } }),
  }
}

function readResult(o) {
  const file = need(o, 'result')
  if (!existsSync(file)) throw new Fail(`結果ファイルが無い: ${file}`)
  try { return JSON.parse(read(file)) } catch { throw new Fail(`結果ファイルが JSON でない: ${file}`) }
}
function assignmentFor(S, o) {
  const callId = need(o, 'call')
  const worker = need(o, 'worker')
  const call = S.meta.calls.find((c) => c.id === callId)
  if (!call) throw new Fail(`呼び出しが無い: ${callId}`)
  if (call.closed) throw new Fail(`呼び出しは閉じている: ${callId}（ingest の後に提出はできない）`)
  const a = S.meta.assignments.find((x) => x.call === callId && x.worker === worker)
  if (!a) throw new Fail(`担当が無い: call ${callId} worker ${worker}`)
  if (a.submitted) throw new Fail(`担当は提出済み: ${a.id}`)
  return { call, a }
}

function submitPropose(S, a, res) {
  if (!res || !Array.isArray(res.terms)) throw new Fail('結果の形が違う: terms の配列が要る')
  const problems = []
  const seen = new Set()
  for (const rt of res.terms) {
    const nt = normalizeTerm(rt && rt.term !== undefined ? rt.term : '')
    if (!a.terms.includes(nt)) { problems.push(`担当外の用語: ${rt && rt.term}`); continue }
    if (seen.has(nt)) problems.push(`用語が重複している: ${rt.term}`)
    seen.add(nt)
    if (rt.proposals != null && !Array.isArray(rt.proposals)) { problems.push(`${rt.term}: proposals は配列が要る`); continue }
    for (const p of rt.proposals || []) {
      if (!p || typeof p !== 'object') { problems.push(`${rt.term}: 提案はオブジェクトが要る`); continue }
      if (!Array.isArray(p.names) || !p.names.length || p.names.some((n) => typeof n !== 'string' || !n)) problems.push(`${rt.term}: 提案の names は空でない文字列の配列が要る`)
      if (!Array.isArray(p.paths) || !p.paths.length || p.paths.some((x) => typeof x !== 'string' || !x)) problems.push(`${rt.term}: 提案の paths は空でない文字列の配列が要る`)
      for (const pth of Array.isArray(p.paths) ? p.paths : []) {
        const f = typeof pth === 'string' ? fileOf(S, pth) : undefined
        if (!f || f.missing) problems.push(`写しに無いパス: ${pth}`)
        else if (!res.basis_hashes || res.basis_hashes[pth] !== f.hash) problems.push(`提出が依った写しの hash が今の hash と違う: ${pth}`)
      }
    }
  }
  for (const nt of a.terms) if (!seen.has(nt)) problems.push(`担当の用語が結果に無い: ${termObj(S, nt).term}`)
  if (problems.length) throw new Fail('提出を受け付けない', { problems })
  let n = 0
  for (const rt of res.terms) {
    const nt = normalizeTerm(rt.term)
    for (const p of rt.proposals || []) {
      S.meta.entry_seq += 1
      S.map.entries.push({
        id: `M${S.meta.entry_seq}`, term: termObj(S, nt).term, normalized_term: nt,
        names: [...p.names], paths: [...p.paths], status: 'proposed', evidence: null, assignment: a.id,
        hashes: Object.fromEntries(p.paths.map((x) => [x, res.basis_hashes[x]])), carried_from: null,
      })
      n++
    }
  }
  a.submitted = true
  return { proposals: n, terms: seen.size }
}

function submitVerify(S, a, res) {
  if (!res || !Array.isArray(res.verdicts)) throw new Fail('結果の形が違う: verdicts の配列が要る')
  const problems = []
  const seen = new Set()
  for (const v of res.verdicts) {
    const e = v && typeof v.entry === 'string' ? entryOf(S, v.entry) : undefined
    if (!e || !a.entry_ids.includes(v.entry)) { problems.push(`担当外の対応: ${v && v.entry}`); continue }
    if (e.status === 'invalid') { seen.add(e.id); continue }
    if (seen.has(e.id)) problems.push(`対応が重複している: ${e.id}`)
    seen.add(e.id)
    if (e.status !== 'proposed') problems.push(`裏取りの対象でない対応（状態: ${e.status}）: ${e.id}`)
    if (!Number.isInteger(v.searches) || v.searches < 0 || v.searches > 5) problems.push(`検索の回数は 0 から 5 の整数: ${e.id}`)
    if (v.arrived_path !== null && typeof v.arrived_path !== 'string') problems.push(`着いたパスは文字列か null: ${e.id}`)
  }
  for (const id of a.entry_ids) {
    if (seen.has(id)) continue
    const e = entryOf(S, id)
    if (e && e.status === 'invalid') continue
    problems.push(`担当の対応が結果に無い: ${id}`)
  }
  if (problems.length) throw new Fail('提出を受け付けない', { problems })
  let verified = 0
  let rejected = 0
  for (const v of res.verdicts) {
    const e = entryOf(S, v.entry)
    if (!e || e.status === 'invalid') continue
    const arrived = v.arrived_path !== null && e.paths.includes(v.arrived_path)
    e.status = arrived ? 'verified' : 'rejected'
    e.evidence = { kind: 'verifier', searches: v.searches, arrived_path: v.arrived_path }
    if (arrived) verified++
    else rejected++
  }
  a.submitted = true
  return { verified, rejected }
}

function cmdSubmit(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  return H.withLock(() => {
    const S = load(H, dir)
    refreshFiles(S)
    try {
      const { call, a } = assignmentFor(S, o)
      const rfRel = resultRelFor(call, a.worker)
      const rfAbs = H.ownPath(rfRel)
      if (!H.ownExists(rfRel)) throw new Fail(`結果ファイルが無い: ${rfAbs}`)
      let res
      try { res = JSON.parse(H.readOwn(rfRel)) } catch { throw new Fail(`結果ファイルが JSON でない: ${rfAbs}`) }
      const recorded = call.stage === 'propose' ? submitPropose(S, a, res) : submitVerify(S, a, res)
      save(S)
      return { ok: true, call: call.id, assignment: a.id, recorded }
    } catch (e) {
      if (e instanceof Fail) save(S)
      throw e
    }
  }, { name: LOCK_NAME })
}

function cmdIngest(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  return H.withLock(() => {
    const S = load(H, dir)
    refreshFiles(S)
    const callId = need(o, 'call')
    const call = S.meta.calls.find((c) => c.id === callId)
    if (!call) throw new Fail(`呼び出しが無い: ${callId}`)
    if (call.closed) throw new Fail(`呼び出しは閉じている: ${callId}`)
    if (o.result !== undefined) {
      const r = readResult(o)
      const tokens = r && typeof r === 'object' ? (r.usage && Number.isFinite(r.usage.total_tokens) ? r.usage.total_tokens : Number.isFinite(r.tokens) ? r.tokens : null) : null
      call.launch = { tokens }
    }
    call.closed = true
    let submittedResults = 0
    const resultProblems = []
    for (const a of S.meta.assignments.filter((x) => x.call === callId && !x.submitted && x.stage === 'verify')) {
      const rfRel = `${verifyWorkRel(callId, a.worker)}/result.json`
      let res = null
      try {
        if (!H.ownExists(rfRel)) continue
        res = JSON.parse(H.readOwn(rfRel))
      } catch { resultProblems.push({ assignment: a.id, problems: [`結果ファイルが読めないか JSON でない: ${rfRel}`] }); continue }
      try {
        submitVerify(S, a, res)
        submittedResults++
      } catch (e) {
        if (e instanceof Fail) resultProblems.push({ assignment: a.id, problems: (e.extra && e.extra.problems) || [e.message] })
        else throw e
      }
    }
    let finalizedTerms = 0
    let finalizedEntries = 0
    for (const a of S.meta.assignments.filter((x) => x.call === callId && !x.submitted)) {
      a.submitted = true
      if (a.stage === 'verify') {
        for (const id of a.entry_ids) {
          const e = entryOf(S, id)
          if (e && e.status === 'proposed') {
            e.status = 'rejected'
            e.evidence = { kind: 'no_submit', reason: '提出なし', searches: 0, arrived_path: null }
            finalizedEntries++
          }
        }
      } else finalizedTerms++
    }
    // 壊れた symlink の結果は上で読めない結果として扱ったので、確定の行の参照にも載せない。
    const refs = call.rows.map((w) => resultRelFor(call, w.id)).filter((rel) => { try { return H.ownExists(rel) } catch { return false } }).map((rel) => H.ownPath(rel))
    H.record({ kind: 'settle', stage: call.stage, subject: `call:${call.id}`, state: 'closed', refs })
    save(S)
    return { ok: true, call: callId, closed: true, submitted_results: submittedResults, ...(resultProblems.length ? { result_problems: resultProblems } : {}), finalized: { terms: finalizedTerms, entries: finalizedEntries } }
  }, { name: LOCK_NAME })
}

function cmdQuery(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  const S = load(H, dir)
  const rawIn = need(o, 'term')
  if (Array.isArray(rawIn) && rawIn.length !== 1) throw new Fail('--term は 1 件だけ')
  const raw = Array.isArray(rawIn) ? rawIn[0] : rawIn
  const nt = normalizeTerm(raw)
  const t = termObj(S, nt)
  if (!t) return { ok: true, status: 'not_found', reason: 'unregistered', term: raw }
  const verified = effectiveEntries(S).filter((e) => e.normalized_term === nt && e.status === 'verified')
  if (!verified.length) return { ok: true, status: 'not_found', reason: 'no_correspondence', term: t.term }
  const paths = [...new Set(verified.flatMap((e) => e.paths))]
  return {
    ok: true, status: 'found', term: t.term, paths,
    basis: verified.map((e) => ({ term: e.term, names: e.names, paths: e.paths, carried_from: e.carried_from })),
  }
}

function cmdSearch(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  const S = load(H, dir)
  const name = need(o, 'name')
  const limit = posInt(o, 'limit') ?? 20
  return { ok: true, name, candidates: rankCandidates(snapshotFiles(S), name, limit) }
}

function proposeDone(S, nt) {
  const mine = S.meta.assignments.filter((a) => a.stage === 'propose' && a.terms.includes(nt))
  if (mine.length) return mine.some((a) => a.submitted)
  if (S.meta.propose_closed || S.meta.agents_launched >= S.meta.max_agents_total) return true
  return false
}
function cmdStatus(o) {
  const dir = path.resolve(need(o, 'state'))
  const H = ledgerOf(dir)
  const S = load(H, dir)
  const eff = effectiveEntries(S)
  const byStatus = { proposed: 0, verified: 0, rejected: 0, invalid: 0 }
  for (const e of eff) byStatus[e.status] = (byStatus[e.status] || 0) + 1
  const rejected = []
  const noProposal = []
  const invalid = []
  const proposed = []
  for (const t of S.meta.terms) {
    const es = eff.filter((e) => e.normalized_term === t.normalized_term)
    if (es.some((e) => e.status === 'verified')) continue
    if (es.some((e) => e.status === 'rejected')) rejected.push(t.term)
    else if (es.some((e) => e.status === 'proposed')) proposed.push(t.term)
    else if (es.some((e) => e.status === 'invalid')) invalid.push(t.term)
    else if (!es.length && proposeDone(S, t.normalized_term)) noProposal.push(t.term)
  }
  return {
    ok: true, total_terms: S.meta.terms.length, by_status: byStatus,
    failed_terms: { heading: '対応が作れなかった用語', rejected, no_proposal: noProposal, invalid, proposed },
    carried: carriedSummary(S, eff),
    agents_launched: S.meta.agents_launched, max_agents_total: S.meta.max_agents_total,
  }
}

export function main(argv) {
  try {
    const o = parse(argv)
    const cmd = o._[0]
    const f = { init: cmdInit, next: cmdNext, claim: cmdClaim, submit: cmdSubmit, ingest: cmdIngest, query: cmdQuery, search: cmdSearch, status: cmdStatus }[cmd]
    if (!f) throw new Fail(`使い方: locate-cli.mjs <init|next|claim|submit|ingest|query|search|status> --state DIR ...（未知のコマンド: ${cmd}）`)
    return { code: 0, output: f(o) }
  } catch (e) {
    if (e instanceof Fail || e instanceof LedgerError) {
      return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, problems: (e.extra && e.extra.problems) || [e.message], ...(e.extra && typeof e.extra.cause === 'string' ? { cause: e.extra.cause } : {}) } }
    }
    return { code: 1, output: { ok: false, problems: [String(e && e.stack || e)] } }
  }
}

export function runMain(argv) {
  const r = main(argv)
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === CLI_PATH) runMain(process.argv.slice(2))
