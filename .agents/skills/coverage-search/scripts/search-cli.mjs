#!/usr/bin/env node
// 対応表を書く唯一の口。init → next →（Workflow が役を起動し、役が claim・submit で対応表と
// 読み書きする）→ ingest を繰り返し、next が止まる条件を返したら終わる。役の出力は返り値・
// args・prompt で運ばず、submit で対応表に入る。query と search と status は読み取りだけ。
// 照合の決定は search-core.mjs が持ち、ここは状態と手順を持つ。
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MAP_FORMAT, MAX_AGENTS_PER_CALL, cmpStr, commonContextBytes, enumerateTree, extractNames, nameAppearsIn, normalizeTerm, packBundles, rankCandidates, sha, termBytes } from './search-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MAP_NAME = 'map.json'
const FILES_NAME = 'files.json'
const META_NAME = 'meta.json'
// 1 回の呼び出しの起動数の上限（MAX_AGENTS_PER_CALL）は search-core.mjs が Workflow
// source の LIMITS から導く。ここに数値の写しは持たない。

// 拒否（終了状態 2。extra.busy なら 3、extra.problems があれば理由の一覧をそのまま返す）。
// coverage-audit の ledger-cli.mjs と同じ写し。import に切り替えず写しを保つのは、
// このスキルを独立した配布単位として保ち、相手側の変更に引きずられないため
// （writeAtomic・launcher も同じ判断で写しを保つ）。
export class Fail extends Error { constructor(msg, extra = {}) { super(msg); this.extra = extra } }
const MULTI = ['term', 'vocabulary']
const KNOWN = {
  init: ['state', 'store', 'repo', 'term', 'vocabulary', 'roles', 'max-agents-total'],
  next: ['state'], claim: ['state', 'call', 'worker'], submit: ['state', 'call', 'worker', 'result'],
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
// まだ無い path の実体パス（親の実体に残りを足す）。stateDir のツリー内判定に使う。
function absReal(p) {
  const abs = path.resolve(p)
  try { return realpathSync(abs) } catch {
    const parent = path.dirname(abs)
    return parent === abs ? abs : path.join(absReal(parent), path.basename(abs))
  }
}
// 写しを保つ理由は Fail の注記と同じ。
export function writeAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}
// 対応表を書くコマンドは、load から save までを stateDir の lock で囲む。
// lock は openSync の wx で取る。取れなければ短く眠って取り直し、待ちが上限を超えたら
// state を変えずに Fail（busy、終了状態 3）にする。古い lock は自動で奪わない。
// 待ちの上限は既定 10 秒で、環境変数 COVERAGE_SEARCH_LOCK_WAIT_MS（ミリ秒）が
// 正の数ならそちらを使う差し替え口がある（テストで待ちを短くするために置いたもので、
// 既定値は変えない）。
// mtime が古い（stale な）lock の場合も場合分けせず、終了状態は 3 に揃える。
// 手で消す案内は文面に残すが、終了状態 2 にはしない。
// withLock 系は写し元（coverage-audit の ledger-cli.mjs）と既に挙動が分かれている
// （古い lock を busy にする点と、待ちの上限を環境変数で差し替える点）。共有するなら
// 写し元の引数化が先なので、ここでは写しのままにする。
export const LOCK_WAIT_MS = Number(process.env.COVERAGE_SEARCH_LOCK_WAIT_MS) > 0 ? Number(process.env.COVERAGE_SEARCH_LOCK_WAIT_MS) : 10000
export const LOCK_STALE_MS = 60000
export const LOCK_SLEEP_MS = 20
export const nap = new Int32Array(new SharedArrayBuffer(4))
export function lockRefusal(file, age, waitMs) {
  if (age > LOCK_STALE_MS) return new Fail(`対応表の lock を ${waitMs / 1000} 秒待っても取れない: ${file}（mtime が ${LOCK_STALE_MS / 1000} 秒より前で、落ちた process の lock が残っている可能性がある。流し直しても空かない。この state を使っている CLI が動いていないことを確かめてから、${file} を手で消して流し直す）`, { busy: true })
  return new Fail(`対応表の lock を ${waitMs / 1000} 秒待っても取れない: ${file}（他の process が対応表を書いている。終わってから流し直す）`, { busy: true })
}
export function withLock(dir, fn, name = 'search.lock') {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const t0 = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = openSync(file, 'wx') } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let age = null
      try { age = Date.now() - statSync(file).mtimeMs } catch (e2) { if (e2.code === 'ENOENT') continue; throw e2 }
      if (Date.now() - t0 >= LOCK_WAIT_MS) throw lockRefusal(file, age, LOCK_WAIT_MS)
      Atomics.wait(nap, 0, 0, LOCK_SLEEP_MS)
    }
  }
  const token = `${process.pid}-${randomUUID()}`
  let open = true
  try {
    writeSync(fd, token)
    closeSync(fd)
    open = false
  } catch (e) {
    if (open) try { closeSync(fd) } catch { /* 元の例外を投げる */ }
    rmSync(file, { force: true })
    throw e
  }
  try {
    return fn()
  } finally {
    let held = null
    try { held = readFileSync(file, 'utf8') } catch (e) { if (e.code !== 'ENOENT') throw e }
    if (held === token) rmSync(file, { force: true })
  }
}
// 役が claim・submit を流す入口（stateDir/search-cli.mjs）。args は {state, callId, stage, rows}
// だけにするので、Workflow script は stateDir の下のこの名前を役に渡す。中身は本物の CLI を
// 絶対パスで import して流すだけで、判断も照合も持たない。init と next のたびに書き直す。
// 写しを保つ理由は Fail の注記と同じ。
export const LAUNCHER = 'search-cli.mjs'
const CLI_PATH = fileURLToPath(import.meta.url)
export const launcherText = (name = LAUNCHER, cli = CLI_PATH) => `// 生成物: ${name} が init・next のたびに書き直す。本物の CLI を流すだけ。\nimport { runMain } from ${JSON.stringify(pathToFileURL(cli).href)}\nrunMain(process.argv.slice(2))\n`
export const writeLauncher = (dir, name = LAUNCHER, cli = CLI_PATH) => writeAtomic(path.join(dir, name), launcherText(name, cli))

const snapPath = (dir, hash) => path.join(dir, 'snap', `${hash}.txt`)
function writeSnap(dir, hash, buf) {
  const file = snapPath(dir, hash)
  if (!existsSync(file)) writeAtomic(file, buf)
}
function readMap(mp) {
  let map
  try { map = JSON.parse(read(mp)) } catch { return { problem: 'unreadable' } }
  if (map === null || typeof map !== 'object' || map.format !== MAP_FORMAT) return { problem: 'format', format: map && map.format }
  if (!Array.isArray(map.entries)) return { problem: 'entries' }
  return { map }
}
function load(dir) {
  const mp = path.join(dir, MAP_NAME)
  if (!existsSync(mp)) throw new Fail(`対応表が無い: ${mp}（init を先に流す）`)
  const { map, problem, format } = readMap(mp)
  if (problem === 'unreadable') throw new Fail(`対応表が読めない: ${mp}`)
  if (problem === 'format') throw new Fail(`対応表の形式が ${MAP_FORMAT} と違う: ${format}（新しい stateDir で init からやり直す）`)
  if (problem === 'entries') throw new Fail(`対応表の形式が古い（対応の一覧を持たない）: ${mp}`)
  let files, meta
  try { files = JSON.parse(read(path.join(dir, FILES_NAME))); meta = JSON.parse(read(path.join(dir, META_NAME))) } catch { throw new Fail(`state が読めない: ${dir}（files.json か meta.json が壊れている）`) }
  return { dir, meta, files, map }
}
function save(dir, S) {
  writeAtomic(path.join(dir, FILES_NAME), JSON.stringify(S.files, null, 1))
  writeAtomic(path.join(dir, MAP_NAME), JSON.stringify(S.map, null, 1))
  writeAtomic(path.join(dir, META_NAME), JSON.stringify(S.meta, null, 1))
}
// 写しの内容（files.json の hash の名前で snap/ にある）を path 引きできる形にする。
function snapshotFiles(S) {
  return S.files.files.map((f) => ({ path: f.path, content: readFileSync(snapPath(S.dir, f.hash), 'utf8') }))
}
const snapshotByPath = (S) => new Map(snapshotFiles(S).map((f) => [f.path, f]))
const fileOf = (S, p) => S.files.files.find((f) => f.path === p)
const entryOf = (S, id) => S.map.entries.find((e) => e.id === id)
const termObj = (S, nt) => S.meta.terms.find((t) => t.normalized_term === nt)
// 対象ツリーの今の内容と files.json を照らす。hash が変わった・消えたファイルに触れる
// 提案済み・使用可の対応は無効にする。変わった path を返す。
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
    else { f.hash = sha(buf); f.size = buf.length; delete f.missing; writeSnap(S.dir, f.hash, buf) }
  }
  for (const e of S.map.entries) {
    if ((e.status === 'proposed' || e.status === 'verified') && e.paths.some((p) => set.has(p))) {
      e.status = 'invalid'
      e.invalid_reason = 'snapshot_hash_changed'
    }
  }
  return changed
}
// 読み取り専用のコマンド（query・status）用: state を変えずに、hash 変化を反映した対応の写しを返す。
function effectiveEntries(S) {
  const set = new Set(changedPaths(S))
  if (!set.size) return S.map.entries
  return S.map.entries.map((e) => ((e.status === 'proposed' || e.status === 'verified') && e.paths.some((p) => set.has(p)) ? { ...e, status: 'invalid' } : e))
}

// repo の鍵: git の common dir（git でなければ repo）の実体パスで決める。同じ repo の別 worktree は同じ鍵になる。
// git でない扱いは、git が無い（ENOENT）か、git が「not a git repository」で終わった場合だけ。
// hook の中などで repo の場所を決める GIT_ 系の変数が設定されていても、鍵を --repo で決めるために外す。
// GIT_CEILING_DIRECTORIES は探索の上限を決める利用者の設定で、repo を別の場所へ向けないので残す。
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
function latestRun(keyDir) {
  if (!existsSync(keyDir)) return null
  const runs = readdirSync(keyDir, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(path.join(keyDir, d.name, MAP_NAME))).map((d) => d.name).sort(cmpStr)
  return runs.length ? realpathSync(path.join(keyDir, runs[runs.length - 1])) : null
}
function readPriorMap(dir) {
  const mp = path.join(dir, MAP_NAME)
  const { map, problem } = readMap(mp)
  if (problem) throw new Fail('init の入力が定まらない', { problems: [`前の表の形式が ${MAP_FORMAT} と違う（${{ unreadable: 'JSON として読めない', format: '形式名が違う', entries: 'entries が配列でない' }[problem]}）: ${mp}（この最新の run を ${path.dirname(dir)} の外へ退けるか、別の --store で始める）`] })
  return map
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
  if (o.store && repoReal) {
    key = repoKey(repoReal)
    const keyDir = path.join(path.resolve(o.store), key)
    dir = path.join(keyDir, `${new Date().toISOString().replace(/[-:.]/g, '')}-${randomBytes(3).toString('hex')}`)
    priorDir = latestRun(keyDir)
  }
  if (repoReal && dir) {
    const sReal = absReal(dir)
    if (sReal === repoReal || sReal.startsWith(repoReal + path.sep)) problems.push(`stateDir が対象 repo のツリーの中にある: ${dir}（対応表は作業ツリーの外に保存する）`)
  }
  if (o.state && existsSync(path.join(dir, MAP_NAME))) problems.push(`stateDir に対応表が既にある: ${path.join(dir, MAP_NAME)}（--state の run は持ち越さない。持ち越すなら --store で新しい run を作る）`)
  if (problems.length) throw new Fail('init の入力が定まらない', { problems })
  if (priorDir) prior = readPriorMap(priorDir)
  const roles = { ...JSON.parse(read(path.join(HERE, 'roles.json'))), ...(o.roles ? JSON.parse(read(o.roles)) : {}) }
  for (const k of ['proposer', 'verifier']) if (!roles[k] || !roles[k].model || !roles[k].effort) throw new Fail(`roles に ${k} の model と effort が要る`)
  const maxAgents = posInt(o, 'max-agents-total') ?? 32
  if (o.store) {
    mkdirSync(path.dirname(dir), { recursive: true })
    try { mkdirSync(dir) } catch (e) { if (e.code === 'EEXIST') throw new Fail(`作る stateDir が既にある: ${dir}（流し直す）`); throw e }
  }
  return withLock(dir, () => {
    if (existsSync(path.join(dir, MAP_NAME))) throw new Fail('stateDir に対応表が既にある（持ち越すなら --store で新しい run を作る）')
    const found = enumerateTree(repoReal)
    for (const f of found) writeSnap(dir, f.hash, readFileSync(path.join(repoReal, f.path)))
    const S = {
      dir,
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
    save(dir, S)
    writeLauncher(dir)
    return { ok: true, state: dir, ...(key ? { key } : {}), repo: repoReal, files: found.length, terms: S.meta.terms.map((t) => t.term), carried: carriedSummary(S, S.map.entries) }
  })
}

// 呼び出しを開く。args は {state, callId, stage, rows} だけ（役への入力は claim が返す）。
function openCall(S, stage) {
  S.meta.call_seq += 1
  const call = { id: `call-${S.meta.call_seq}`, stage, closed: false, rows: [], args_path: null, launch: null }
  S.meta.calls.push(call)
  return call
}
function addAssignment(S, call, roleKey, extra) {
  const role = S.meta.roles[roleKey]
  const worker = `w${call.rows.length + 1}`
  S.meta.assignment_seq += 1
  const a = { id: `A${S.meta.assignment_seq}`, call: call.id, worker, stage: call.stage, role: roleKey, terms: [], entry_ids: [], proposal_assignment: null, submitted: false, ...extra }
  S.meta.assignments.push(a)
  call.rows.push({ id: worker, role: roleKey, model: role.model, effort: role.effort })
  return a
}
function finishCall(S, call) {
  call.args_path = path.join(S.dir, `args-${call.id}.json`)
  writeAtomic(call.args_path, JSON.stringify({ state: S.dir, callId: call.id, stage: call.stage, rows: call.rows }, null, 1))
  S.meta.agents_launched += call.rows.length
  writeLauncher(S.dir)
}
const packLine = (role) => (role.context_tokens ?? 1000000) * 1 / 4 * 2

// 裏取り役の作業ディレクトリ（stateDir/verify/<callId>-<worker>/）。裏取り役に渡る
// 作業集合から、対応の paths を含む対応表本体を構造的に外すために置く。中身は、
// 担当（assignment.json。用語とコードの名前だけで、対応のパスは入らない）と、
// search の索引（files.json と写し snap/）と、search を流すための入口と、
// 読み込みの形を揃えるための空の対応表（map.json。対応は 1 件も入らない）と
// 最小の meta.json だけ。役はここで動き、結果ファイル（result.json）だけを書く。
// 提出は呼ぶ側が ingest で行う。
const verifyWorkDir = (dir, callId, worker) => path.join(dir, 'verify', `${callId}-${worker}`)
function writeVerifyWorkDir(S, a) {
  const wd = verifyWorkDir(S.dir, a.call, a.worker)
  mkdirSync(wd, { recursive: true })
  writeAtomic(path.join(wd, 'assignment.json'), JSON.stringify({
    call: a.call, worker: a.worker, assignment: a.id, stage: 'verify',
    entries: a.entry_ids.map((id) => { const e = entryOf(S, id); return { id: e.id, term: e.term, names: e.names } }),
  }, null, 1))
  writeAtomic(path.join(wd, FILES_NAME), JSON.stringify(S.files, null, 1))
  writeAtomic(path.join(wd, MAP_NAME), JSON.stringify({ format: MAP_FORMAT, entries: [] }, null, 1))
  writeAtomic(path.join(wd, META_NAME), JSON.stringify({ role: 'verify-work' }, null, 1))
  for (const f of S.files.files) {
    const dst = snapPath(wd, f.hash)
    if (existsSync(dst)) continue
    mkdirSync(path.dirname(dst), { recursive: true })
    try { linkSync(snapPath(S.dir, f.hash), dst) } catch { copyFileSync(snapPath(S.dir, f.hash), dst) }
  }
  writeLauncher(wd)
}

function cmdNext(o) {
  const dir = path.resolve(need(o, 'state'))
  return withLock(dir, () => {
    const S = load(dir)
    refreshFiles(S)
    const open = S.meta.calls.find((c) => !c.closed)
    if (open) { save(dir, S); return { ok: true, call: open.id, stage: open.stage, args_path: open.args_path, rows: open.rows.length } }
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
        // 共通分（全ファイルの一覧と全 names）は全ての提案役が受け取るので、1 回だけ
        // 数えて線から差し引く。用語ごとに数えるのは用語そのものだけ（search-core.mjs
        // の commonContextBytes の注記）。
        const bundles = packBundles(unproposed, (t) => termBytes(t.term), packLine(S.meta.roles.proposer) - commonContextBytes(filePaths, names))
        const call = openCall(S, 'propose')
        for (const b of bundles.slice(0, Math.min(MAX_AGENTS_PER_CALL, remaining))) addAssignment(S, call, 'proposer', { terms: b.map((t) => t.normalized_term) })
        finishCall(S, call)
        save(dir, S)
        return { ok: true, call: call.id, stage: 'propose', args_path: call.args_path, rows: call.rows.length }
      }
    }
    // 裏取りの段は、提案の段の全ての担当が提出されるか開示された後でだけ始める。
    // その前に、決定的な照合（対応の名前が対応先に現れるか）で落ちる対応を裏取り役に渡さず却下する。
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
      if (remaining <= 0) { save(dir, S); return { ok: true, stop: true, reason: 'budget_exhausted', stage: 'verify' } }
      const byAssign = new Map()
      for (const e of pending) { if (!byAssign.has(e.assignment)) byAssign.set(e.assignment, []); byAssign.get(e.assignment).push(e) }
      const call = openCall(S, 'verify')
      for (const g of [...byAssign.values()].slice(0, Math.min(MAX_AGENTS_PER_CALL, remaining))) {
        const a = addAssignment(S, call, 'verifier', { entry_ids: g.map((e) => e.id), terms: [...new Set(g.map((e) => e.normalized_term))], proposal_assignment: g[0].assignment })
        writeVerifyWorkDir(S, a)
      }
      finishCall(S, call)
      save(dir, S)
      return { ok: true, call: call.id, stage: 'verify', args_path: call.args_path, rows: call.rows.length }
    }
    save(dir, S)
    return { ok: true, stop: true }
  })
}

function cmdClaim(o) {
  const dir = path.resolve(need(o, 'state'))
  const S = load(dir)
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
      files: S.files.files.filter((f) => !f.missing).map((f) => ({ path: f.path, hash: f.hash, snap: snapPath(dir, f.hash) })),
      names: extractNames(snapshotFiles(S)),
    }
  }
  // 裏取り役には用語とコードの名前だけを渡す。対応のパスは伏せる。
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
    // 結果ファイルの形が違うときは、反復で落ちずに problems に積んで拒否する
    // （拒否は終了状態 2 で理由を返す形に揃える）。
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
    // 提出の直前の refresh で無効になった対応は、verdicts にあっても無くても問題に
    // しない（対象ファイルが裏取りの途中で変わるたびに、役がどう書き直しても提出が
    // 通らなくなるのを避ける）。判定は残りの対応だけに行う。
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
  return withLock(dir, () => {
    const S = load(dir)
    refreshFiles(S)
    try {
      const { call, a } = assignmentFor(S, o)
      const res = readResult(o)
      const recorded = call.stage === 'propose' ? submitPropose(S, a, res) : submitVerify(S, a, res)
      save(dir, S)
      return { ok: true, call: call.id, assignment: a.id, recorded }
    } catch (e) {
      // 提出を拒否しても、refresh で更新した hash と無効化は保存する。保存しないと
      // claim が古い hash を返し続け、役が basis_hashes を今の hash に合わせ直す
      // 手段が無くなる。submitPropose・submitVerify は problems を積み終えるまで
      // 状態を変えないので、ここで保存されるのは refresh の結果だけ。
      if (e instanceof Fail) save(dir, S)
      throw e
    }
  })
}

function cmdIngest(o) {
  const dir = path.resolve(need(o, 'state'))
  return withLock(dir, () => {
    const S = load(dir)
    refreshFiles(S)
    const callId = need(o, 'call')
    const call = S.meta.calls.find((c) => c.id === callId)
    if (!call) throw new Fail(`呼び出しが無い: ${callId}`)
    if (call.closed) throw new Fail(`呼び出しは閉じている: ${callId}`)
    // 返り値からは起動の記録と token だけを読む。
    // --result は任意にしている。定まっているのは返り値がある場合の読み方で、
    // 返り値ファイルが無い呼び出し（起動の記録が残らなかった場合）でも ingest で
    // 閉じられなければ、提出なしの確定ができず run が進まないため。無い場合は
    // 起動の記録を残さず、閉じる処理だけを行う。
    if (o.result !== undefined) {
      const r = readResult(o)
      const tokens = r && typeof r === 'object' ? (r.usage && Number.isFinite(r.usage.total_tokens) ? r.usage.total_tokens : Number.isFinite(r.tokens) ? r.tokens : null) : null
      call.launch = { tokens }
    }
    call.closed = true
    // 裏取りの担当の提出は、呼ぶ側がここで行う。裏取り役は役用ディレクトリに
    // 結果ファイル（result.json）を書くだけで、submit は流さない。結果ファイルが
    // あれば submit と同じ照合（submitVerify）で取り込む。形が違う・照合に落ちる
    // 結果ファイルは取り込まず、理由を返り値の result_problems に残し、その担当は
    // 提出なしとして確定する。
    let submittedResults = 0
    const resultProblems = []
    for (const a of S.meta.assignments.filter((x) => x.call === callId && !x.submitted && x.stage === 'verify')) {
      const rf = path.join(verifyWorkDir(dir, callId, a.worker), 'result.json')
      if (!existsSync(rf)) continue
      let res = null
      try { res = JSON.parse(read(rf)) } catch { resultProblems.push({ assignment: a.id, problems: [`結果ファイルが JSON でない: ${rf}`] }); continue }
      try {
        submitVerify(S, a, res)
        submittedResults++
      } catch (e) {
        if (e instanceof Fail) resultProblems.push({ assignment: a.id, problems: (e.extra && e.extra.problems) || [e.message] })
        else throw e
      }
    }
    // 提出の無い担当は、呼び出しが閉じた時点で確定する。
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
    save(dir, S)
    return { ok: true, call: callId, closed: true, submitted_results: submittedResults, ...(resultProblems.length ? { result_problems: resultProblems } : {}), finalized: { terms: finalizedTerms, entries: finalizedEntries } }
  })
}

function cmdQuery(o) {
  const dir = path.resolve(need(o, 'state'))
  const S = load(dir)
  const rawIn = need(o, 'term')
  if (Array.isArray(rawIn) && rawIn.length !== 1) throw new Fail('--term は 1 件だけ')
  const raw = Array.isArray(rawIn) ? rawIn[0] : rawIn
  const nt = normalizeTerm(raw)
  const t = termObj(S, nt)
  if (!t) return { ok: true, status: 'not_found', reason: 'unregistered', term: raw }
  const verified = effectiveEntries(S).filter((e) => e.normalized_term === nt && e.status === 'verified')
  if (!verified.length) return { ok: true, status: 'not_found', reason: 'no_correspondence', term: t.term }
  // 返すパスの順序は、使用可の対応の順序（対応表の並び）で定める。主たる対応
  // （その用語の提案の先頭の対応）が使用可ならそのパスが先頭になるが、主たる対応が
  // 落ちていれば先頭は次の使用可の対応のパスになる。辞書順に並べ替えると、
  // 提案の時点で定めた主従が失われるため、並べ替えはしない。
  const paths = [...new Set(verified.flatMap((e) => e.paths))]
  return {
    ok: true, status: 'found', term: t.term, paths,
    basis: verified.map((e) => ({ term: e.term, names: e.names, paths: e.paths, carried_from: e.carried_from })),
  }
}

function cmdSearch(o) {
  const dir = path.resolve(need(o, 'state'))
  const S = load(dir)
  const name = need(o, 'name')
  const limit = posInt(o, 'limit') ?? 20
  return { ok: true, name, candidates: rankCandidates(snapshotFiles(S), name, limit) }
}

// 提案が確定した用語か。割り当て済みの用語は、その担当の提出か ingest による
// 確定を待つ（agents_launched は呼び出しを開いた時点で増えるので、割り当て済みで
// 提出待ちの用語まで「提案が作れなかった」に数えない）。割り当ての無い用語は、
// 提案の段が予算で閉じたときに確定する。
function proposeDone(S, nt) {
  const mine = S.meta.assignments.filter((a) => a.stage === 'propose' && a.terms.includes(nt))
  if (mine.length) return mine.some((a) => a.submitted)
  if (S.meta.propose_closed || S.meta.agents_launched >= S.meta.max_agents_total) return true
  return false
}
function cmdStatus(o) {
  const dir = path.resolve(need(o, 'state'))
  const S = load(dir)
  const eff = effectiveEntries(S)
  const byStatus = { proposed: 0, verified: 0, rejected: 0, invalid: 0 }
  for (const e of eff) byStatus[e.status] = (byStatus[e.status] || 0) + 1
  // 使用可の対応が無い用語は、理由ごとの区分のどれかに必ず載せる（query が
  // no_correspondence を返す用語が、開示のどこにも現れないことが無いように）。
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
    if (!f) throw new Fail(`使い方: search-cli.mjs <init|next|claim|submit|ingest|query|search|status> --state DIR ...（未知のコマンド: ${cmd}）`)
    return { code: 0, output: f(o) }
  } catch (e) {
    // lock の待ちが切れた（busy）は終了状態 3（state は変えていない。流し直せばよい）。ほかの拒否は終了状態 2。
    if (e instanceof Fail) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, problems: (e.extra && e.extra.problems) || [e.message] } }
    return { code: 1, output: { ok: false, problems: [String(e && e.stack || e)] } }
  }
}

// 命令として流す（直に流すときと、stateDir の入口 LAUNCHER から流すときの両方）。
export function runMain(argv) {
  const r = main(argv)
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) runMain(process.argv.slice(2))
