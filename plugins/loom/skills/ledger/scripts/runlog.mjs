// run の記録の核（ledger の references/api.md「run の記録」）: 共通の親・run ID・行の形と同じ遷移・排他・未確定・run の生存期間・黒板の run の契約。
// 書くのは共通の親の下の記録の場所と、黒板の out/run/ の 2 つの種類の契約だけ。外部コマンド（git など）を使わない。
// 持ち主ごとの規則は api.mjs が持ち、ここは持たない。兄弟のスキルは import しない（api.mjs の読む口と pure から使う）。
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { KIND, RUN_ID_RE, checkContract, checkName, placement, readContract, runEntry } from './contracts.mjs'
import { canon } from './canon.mjs'
import { ITEM_KINDS, applyItem, itemShape, replayItems, resentItem, trackedOf } from './items.mjs'
import { LedgerError, OWNER_RE, causeError, causeOf, noLinkPath, realState, writeAtomic } from './store.mjs'

export const RUN_ROW_CLASSES = Object.freeze({
  accept: Object.freeze(['accept']),
  hand: Object.freeze(['start', 'settle', 'reject']),
  stop: Object.freeze(['wait', 'block', 'limit']),
  resume: Object.freeze(['resume']),
  event: Object.freeze(['rework', 'redo', 'child']),
  item: ITEM_KINDS,
  end: Object.freeze(['end']),
})
export const RUN_ROW_KINDS = Object.freeze(Object.values(RUN_ROW_CLASSES).flat())
export const RUN_END_STATES = Object.freeze(['complete', 'cancelled', 'failed'])
export const RUN_POLICIES = Object.freeze(['stop', 'try'])
export const RUN_REQUESTS = Object.freeze(['accept', 'init', 'resume', 'continue', 'end'])
const classOf = (kind) => Object.keys(RUN_ROW_CLASSES).find((c) => RUN_ROW_CLASSES[c].includes(kind))

const fail = causeError
// 失敗の分類: 記録の場所や rows.jsonl が無い（ENOENT）のは参照の先が記録でない run_ref_broken、在るのに読み書きできないのは記録の障害 run_record_failed。
const fsFail = (e, message) => fail(e && e.code === 'ENOENT' ? 'run_ref_broken' : 'run_record_failed', `${message}（${e.message}）`)
const invalid = (message) => fail('run_row_invalid', message)
const FS_IO = Object.freeze({ writeSync, fsyncSync })
const ROWS = 'rows.jsonl'
const LOCK = 'run.lock'

function needPolicy(policy) {
  if (!RUN_POLICIES.includes(policy)) throw invalid(`policy は ${RUN_POLICIES.join('・')} のどれか: ${policy}`)
  return policy
}
function needIo(io) {
  if (io === undefined || io === null) return FS_IO
  if (typeof io !== 'object' || typeof io.writeSync !== 'function' || typeof io.fsyncSync !== 'function') throw invalid('io は { writeSync, fsyncSync } の関数を持つ object')
  return io
}
function needNow(now) {
  if (typeof now !== 'function') throw invalid('now が関数でない')
  return now
}

// ---------------- 共通の親 ----------------

// 共通の git ディレクトリ: .git がディレクトリならそれ、worktree の .git ファイルなら gitdir の先の commondir（無ければ gitdir そのもの）。
function gitCommonDir(dir, dotGit, st) {
  if (st.isDirectory()) return dotGit
  let first
  try { first = readFileSync(dotGit, 'utf8').split('\n')[0] } catch (e) { throw fail('run_record_failed', `.git を読めない: ${dotGit}（${e.message}）`) }
  const m = /^gitdir:\s*(.+?)\s*$/.exec(first)
  if (!m) throw fail('run_record_failed', `.git ファイルの 1 行目が gitdir: でない: ${dotGit}`)
  const g = path.resolve(dir, m[1])
  let common
  try { common = readFileSync(path.join(g, 'commondir'), 'utf8').trim() } catch (e) {
    if (e.code === 'ENOENT') return g
    throw fail('run_record_failed', `commondir を読めない: ${g}（${e.message}）`)
  }
  return path.resolve(g, common)
}
// 置き場の根: env.LOOM_RUNS_ROOT（空でなければ。絶対 path だけ）か <ホーム>/.claude/loom-runs。向け変える口は env の 1 つで、cwd で解かない。
// node --test の下（Node がテストの process に NODE_TEST_CONTEXT を立て、子の CLI も継ぐ）では、既定をホームでなく一時ディレクトリの下にする。
// テストを make を通さず直接流しても本物のホームに書かないため。親と子が同じ根を導くよう、乱数を含まない名前にし、/tmp を共有する別の利用者とぶつからないよう uid を足す。
function runsBase(env) {
  const v = env && typeof env === 'object' ? env.LOOM_RUNS_ROOT : undefined
  if (typeof v === 'string' && v) {
    if (!path.isAbsolute(v)) throw fail('run_record_failed', `LOOM_RUNS_ROOT は絶対 path で渡す: ${v}`)
    return path.resolve(v)
  }
  if (env && env.NODE_TEST_CONTEXT) return path.resolve(os.tmpdir(), `loom-runs-node-test-${process.getuid?.() ?? 'user'}`)
  return path.join(os.homedir(), '.claude', 'loom-runs')
}
// 識別の元 c（共通の git ディレクトリ。本体と worktree で同じ。.git が無ければ start の realpath）と、.git を見つけた作業ツリーの頂。
function identityOf(start) {
  let real
  try { real = realpathSync(start) } catch (e) { throw fail('run_record_failed', `repo のディレクトリを読めない: ${start}（${e.message}）`) }
  for (let d = real; ;) {
    const dotGit = path.join(d, '.git')
    let st = null
    try { st = statSync(dotGit) } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw fail('run_record_failed', `.git を読めない: ${dotGit}（${e.message}）`) }
    if (st) {
      const g = gitCommonDir(d, dotGit, st)
      try { return { c: realpathSync(g), top: d } } catch (e) { throw fail('run_record_failed', `共通の git ディレクトリを読めない: ${g}（${e.message}）`) }
    }
    const up = path.dirname(d)
    if (up === d) return { c: real, top: real }
    d = up
  }
}
// 在る最も近い祖先の realpath に残りの名前を足す（symlink で repo を指す根も見抜く）。読むだけで作らない。
function realish(p) {
  const rest = []
  for (let d = p; ;) {
    try { return path.join(realpathSync(d), ...rest.reverse()) } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw fail('run_record_failed', `置き場の根を読めない: ${d}（${e.message}）`) }
    const up = path.dirname(d)
    if (up === d) return path.join(d, ...rest.reverse())
    rest.push(path.basename(d))
    d = up
  }
}
const within = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep)
export function runsParent(start, { ref = null, env = process.env } = {}) {
  if (ref && ref.state !== 'absent') return ref.parent || path.dirname(ref.run_dir)
  if (typeof start !== 'string' || !start) throw fail('run_parent_unknown', 'run の共通の親を導けない（repo のディレクトリを渡す。黒板に親の参照も無い）')
  const base = runsBase(env)
  const { c, top } = identityOf(start)
  // 記録を対象の repo の中（作業ツリー・.git の下・本体の作業ツリー）に置かない。
  const repoDirs = [top, c, ...(path.basename(c) === '.git' ? [path.dirname(c)] : [])]
  const real = realish(base)
  if (repoDirs.some((d) => within(real, d))) throw fail('run_record_failed', `置き場の根 ${base} が対象の repo ${top} の中にある（LOOM_RUNS_ROOT を repo の外に向ける）`)
  const name = (path.basename(c) === '.git' ? path.basename(path.dirname(c)) : path.basename(c)).replace(/[^A-Za-z0-9._-]/g, '-') || 'repo'
  return path.join(base, `${name}-${createHash('sha256').update(c).digest('hex').slice(0, 16)}`)
}

// ---------------- 行 ----------------

const CALLER_FIELDS = ['kind', 'attempt', 'stage', 'round', 'subject', 'state', 'versions', 'refs', 'parent', 'item']
const VERSION_KEYS = ['goal', 'basis', 'target', 'check']
const NEED = Object.fromEntries([...RUN_ROW_CLASSES.hand, ...RUN_ROW_CLASSES.item].map((k) => [k, ['attempt', 'stage', 'subject']]))
for (const k of [...RUN_ROW_CLASSES.stop, ...RUN_ROW_CLASSES.event]) NEED[k] = ['subject']
const optText = (v) => v === null || (typeof v === 'string' && v.length > 0)
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

// 呼び手の行を照らして、記録の欄（run・seq・at・occurrence を除く）に揃える。policy によらず投げる。
function callerRow(row) {
  if (!isObj(row)) throw invalid('行が object でない')
  const given = Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined))
  const extra = Object.keys(given).filter((k) => !CALLER_FIELDS.includes(k))
  if (extra.length) throw invalid(`行に呼び手が渡せない欄: ${extra.join(', ')}`)
  const kind = given.kind
  if (!RUN_ROW_KINDS.includes(kind) || kind === 'accept') throw invalid(`行の kind が追記できる種類でない: ${kind}`)
  const r = { kind, attempt: null, stage: null, round: null, subject: null, state: given.state, versions: null, refs: [], parent: null }
  for (const k of ['attempt', 'stage', 'subject']) {
    if (Object.hasOwn(given, k)) {
      if (!optText(given[k])) throw invalid(`行の ${k} が空でない文字列か null でない`)
      r[k] = given[k]
    }
  }
  if (Object.hasOwn(given, 'round')) {
    if (!(given.round === null || (Number.isInteger(given.round) && given.round >= 1))) throw invalid('行の round が 1 以上の整数か null でない')
    r.round = given.round
  }
  const isItem = classOf(kind) === 'item'
  // 未解決事項の行の state は、当てた後の状態を追記のときに入れる（呼び手の申告を状態にしない）。
  if (isItem && Object.hasOwn(given, 'state')) throw invalid(`${kind} の行に state は渡せない`)
  if (!isItem && Object.hasOwn(given, 'item')) throw invalid(`${kind} の行に item は渡せない`)
  if (isItem) r.state = null
  else if (typeof r.state !== 'string' || !r.state) throw invalid('行の state が空でない文字列でない')
  if (kind === 'end' && !RUN_END_STATES.includes(r.state)) throw invalid(`end の行の state は ${RUN_END_STATES.join('・')} のどれか: ${r.state}`)
  if (Object.hasOwn(given, 'versions')) {
    const v = given.versions
    if (!isObj(v) || Object.keys(v).length !== VERSION_KEYS.length || !VERSION_KEYS.every((k) => Object.hasOwn(v, k) && (v[k] === null || typeof v[k] === 'string'))) {
      throw invalid(`行の versions は鍵がちょうど ${VERSION_KEYS.join('・')} で値が文字列か null の object`)
    }
    r.versions = Object.fromEntries(VERSION_KEYS.map((k) => [k, v[k]]))
  } else r.versions = Object.fromEntries(VERSION_KEYS.map((k) => [k, null]))
  if (Object.hasOwn(given, 'refs')) {
    if (!Array.isArray(given.refs) || !given.refs.every((x) => typeof x === 'string')) throw invalid('行の refs が文字列の配列でない')
    r.refs = [...given.refs]
  }
  if (Object.hasOwn(given, 'parent') && given.parent !== null) {
    const p = given.parent
    if (!isObj(p) || Object.keys(p).sort().join() !== 'attempt,run' || typeof p.run !== 'string' || !p.run || !(p.attempt === null || typeof p.attempt === 'string')) {
      throw invalid('行の parent は null か { run, attempt }')
    }
    r.parent = { run: p.run, attempt: p.attempt }
  }
  for (const k of NEED[kind] || []) if (r[k] === null) throw invalid(`${kind} の行に ${k} が無い`)
  if (isItem) r.item = itemShape(r, given.item)
  return r
}
// 境界（api.mjs）が記録の無い束縛でも呼び手の誤りを投げるための、行の形の照合（書かない）。
export const checkRunRow = (row) => callerRow(row)
const sameTransition = (a, b) => ['run', 'attempt', 'kind', 'stage', 'round', 'subject', 'occurrence'].every((k) => a[k] === b[k])
const lastOf = (rows, pred) => { for (let i = rows.length - 1; i >= 0; i--) if (pred(rows[i])) return rows[i]; return null }
const lastSettledOf = (rows) => { const s = lastOf(rows, (r) => r.kind === 'settle'); return s ? s.seq : null }
const lastPause = (rows) => lastOf(rows, (r) => ['stop', 'resume'].includes(classOf(r.kind)))

// 改行で終わる行だけを読む（末尾の半端な行は書きかけなので読み飛ばす）。
function parseRows(text, dir) {
  const lines = text.split('\n')
  lines.pop()
  const rows = []
  for (const l of lines) {
    if (!l) continue
    try { rows.push(JSON.parse(l)) } catch (e) { throw fail('run_ref_broken', `run の記録の行を JSON として読めない: ${path.join(dir, ROWS)}（${e.message}）`) }
  }
  return rows
}
function acceptOf(rows, dir) {
  const a = rows[0]
  if (!isObj(a) || a.kind !== 'accept' || a.seq !== 1 || a.run !== path.basename(dir)) throw fail('run_ref_broken', `run の記録の 1 行目が、この記録の場所の受付の行でない: ${path.join(dir, ROWS)}`)
  return a
}

// ---------------- 排他 ----------------

const LOCK_SLEEP_MS = 20
const nap = new Int32Array(new SharedArrayBuffer(4))
const TOKEN_RE = /^(\d+) \d+ [0-9a-f]{16}$/
// 持ち主が死んだと言えるのは、印の pid に signal 0 が ESRCH のときだけ。読めない印は書きかけなので生きているとみなす。
function ownerDead(token) {
  const m = TOKEN_RE.exec(token)
  if (!m) return false
  const pid = Number(m[1])
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}
function readToken(file) {
  try { return readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}
// file を wx で作って印を書く。死んだ持ち主の排他は、印 m で名前の決まる回収の排他の中で、読み直した印が m のときだけ消す。
function acquire(file, io, deadline) {
  for (;;) {
    let fd = null
    try { fd = openSync(file, 'wx') } catch (e) { if (e.code !== 'EEXIST') throw e }
    if (fd !== null) {
      const token = `${process.pid} ${Date.now()} ${randomBytes(8).toString('hex')}`
      try {
        io.writeSync(fd, token)
        io.fsyncSync(fd)
      } catch (e) {
        try { closeSync(fd) } catch { /* 元の例外を投げる */ }
        rmSync(file, { force: true })
        throw e
      }
      closeSync(fd)
      return token
    }
    const m = readToken(file)
    if (m === null) continue
    if (ownerDead(m)) { reclaim(file, m, io, deadline); continue }
    if (Date.now() >= deadline) throw fail('run_record_failed', `run の記録の排他を待ちの上限まで取れない: ${file}（生きた持ち主が書いている。終わってから流し直す）`, { busy: true })
    Atomics.wait(nap, 0, 0, LOCK_SLEEP_MS)
  }
}
function reclaim(file, m, io, deadline) {
  const guard = `${file}.${Buffer.from(m).toString('hex')}`
  const g = acquire(guard, io, deadline)
  try {
    if (readToken(file) === m) rmSync(file, { force: true })
  } finally { release(guard, g) }
}
function release(file, token) {
  let held = null
  try { held = readToken(file) } catch { held = null }
  if (held === token) rmSync(file, { force: true })
}
function withRunLock(dir, io, lockWaitMs, fn) {
  const file = path.join(dir, LOCK)
  const token = acquire(file, io, Date.now() + lockWaitMs)
  try { return fn() } finally { release(file, token) }
}

// ---------------- 開く ----------------

const idTime = (ms) => new Date(ms).toISOString().replace(/[-:.]/g, '')
const ID_TRIES = 3
export function openRun({ start = null, ref = null, env = process.env, owner, playbook = null, policy, now = Date.now, rand = randomBytes, io } = {}) {
  needPolicy(policy)
  if (typeof owner !== 'string' || !OWNER_RE.test(owner)) throw invalid(`owner が持ち主の名前の形でない: ${owner}`)
  if (!optText(playbook)) throw invalid('playbook が空でない文字列か null でない')
  needNow(now)
  if (typeof rand !== 'function') throw invalid('rand が関数でない')
  const out = needIo(io)
  let made = null
  try {
    const parent = runsParent(start, { ref, env })
    try { mkdirSync(parent, { recursive: true }) } catch (e) { throw fail('run_record_failed', `共通の親を作れない: ${parent}（${e.message}）`) }
    if (!statSync(parent).isDirectory()) throw fail('run_record_failed', `共通の親がディレクトリでない: ${parent}`)
    const ms = now()
    let run_id = null
    for (let i = 0; i < ID_TRIES && !made; i++) {
      const id = `${idTime(ms)}-${Buffer.from(rand(4)).toString('hex').slice(0, 8)}`
      if (!RUN_ID_RE.test(id)) throw fail('run_record_failed', `run ID の形にならない: ${id}`)
      try {
        mkdirSync(path.join(parent, id))
        made = path.join(parent, id)
        run_id = id
      } catch (e) { if (e.code !== 'EEXIST') throw fail('run_record_failed', `記録の場所を作れない: ${path.join(parent, id)}（${e.message}）`) }
    }
    if (!made) throw fail('run_record_failed', `記録の場所の名前が ${ID_TRIES} 回とも既にある: ${parent}`)
    const row = {
      run: run_id, seq: 1, at: new Date(ms).toISOString(), kind: 'accept', attempt: null, stage: null, round: null, subject: null, occurrence: 1,
      state: 'accepted', versions: Object.fromEntries(VERSION_KEYS.map((k) => [k, null])), refs: [], parent: null, run_kind: owner, playbook,
    }
    const fd = openSync(path.join(made, ROWS), 'wx')
    try {
      out.writeSync(fd, `${JSON.stringify(row)}\n`)
      out.fsyncSync(fd)
    } finally { closeSync(fd) }
    return { run_id, dir: made, seq: 1 }
  } catch (e) {
    if (made) rmSync(made, { recursive: true, force: true })
    if (policy === 'try') return null
    if (['run_parent_unknown', 'run_record_failed'].includes(causeOf(e))) throw e
    throw fail('run_record_failed', `run を開けない（${e.message}）`)
  }
}

// ---------------- 追記 ----------------

export function appendRun(dir, row, { policy, now = Date.now, io, lockWaitMs = 10000 } = {}) {
  needPolicy(policy)
  const r = callerRow(row)
  needNow(now)
  const out = needIo(io)
  if (!Number.isFinite(lockWaitMs) || lockWaitMs < 0) throw invalid('lockWaitMs が 0 以上の数でない')
  try {
    if (typeof dir !== 'string' || !dir) throw fail('run_record_failed', '記録の場所が渡されていない')
    return withRunLock(dir, out, lockWaitMs, () => appendLocked(dir, r, now, out))
  } catch (e) {
    if (['run_row_invalid', 'run_item_refused'].includes(causeOf(e))) throw e
    const err = ['run_record_failed', 'run_ref_broken'].includes(causeOf(e)) ? e : fsFail(e, `run の記録に追記できない: ${dir}`)
    if (policy === 'try') return { ok: false, error: err }
    throw err
  }
}
// 保存した未解決事項の行の、run・seq と行の欄・item の形の照合（当てた後の状態は replayItems）。揃え直した写しは当てない（欠けた証拠や版を補って読むことになる）。
function checkItemRows(rows) {
  let last = 0
  for (const x of rows) {
    if (classOf(x.kind) !== 'item') continue
    const { run, seq, at, occurrence, state, ...given } = x
    if (run !== rows[0].run || !Number.isInteger(seq) || seq <= last) throw invalid(`${x.kind} の行の run か seq が、この記録の続きでない（seq ${seq}）`)
    last = seq
    if (canon({ ...callerRow(given), state: null }) !== canon({ ...given, state: null })) throw invalid(`${x.kind} の行の欄が揃えた形でない（seq ${seq}）`)
  }
}
// 記録に在る行が形に合わないか当てられないのは、書いた後に壊れた記録。
function boardOf(rows, dir, derive = replayItems) {
  try { checkItemRows(rows); return derive(rows) } catch (e) { throw fail('run_ref_broken', `未解決事項の行を当てられない: ${path.join(dir, ROWS)}（${e.message}）`) }
}
function appendLocked(dir, r, now, io) {
  const file = path.join(dir, ROWS)
  let st
  try { st = lstatSync(file) } catch (e) { throw fsFail(e, `run の記録を読めない: ${file}`) }
  if (!st.isFile()) throw fail('run_record_failed', `run の記録が通常のファイルでない: ${file}`)
  const buf = readFileSync(file)
  const keep = buf.lastIndexOf(0x0a) + 1
  // 改行で終わらない末尾は、強制終了で残った書きかけの行。切り詰めてから足す。
  if (keep < buf.length) truncateSync(file, keep)
  const rows = parseRows(buf.subarray(0, keep).toString('utf8'), dir)
  const accept = acceptOf(rows, dir)
  const end = rows.find((x) => x.kind === 'end')
  if (end) return { ok: true, seq: end.seq, duplicate: true, ended: true }
  const lastResume = lastOf(rows, (x) => x.kind === 'resume')
  if (r.kind === 'resume') {
    const p = lastPause(rows)
    if (!p || classOf(p.kind) !== 'stop') return { ok: true, seq: lastResume ? lastResume.seq : null, duplicate: true }
  }
  const full = { run: accept.run, seq: 0, at: '', ...r, occurrence: lastResume ? lastResume.seq : 1 }
  const nextSeq = rows.reduce((m, x) => Math.max(m, Number.isInteger(x.seq) ? x.seq : 0), 0) + 1
  if (classOf(r.kind) === 'item') {
    const board = boardOf(rows, dir)
    const seq = resentItem(board, full)
    if (seq !== null) return { ok: true, seq, duplicate: true }
    full.seq = nextSeq
    full.state = applyItem(board, full)
  } else {
    const same = rows.find((x) => sameTransition(x, full))
    if (same) return { ok: true, seq: same.seq, duplicate: true }
    full.seq = nextSeq
  }
  full.at = new Date(now()).toISOString()
  if (r.kind === 'end') full.last_settled = lastSettledOf(rows)
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW)
  try {
    const size = fstatSync(fd).size
    try {
      io.writeSync(fd, `${JSON.stringify(full)}\n`)
      io.fsyncSync(fd)
    } catch (e) {
      // 半端な行を残さない。
      try { ftruncateSync(fd, size) } catch { /* 元の例外を投げる */ }
      throw e
    }
  } finally { closeSync(fd) }
  return { ok: true, seq: full.seq, duplicate: false }
}

// ---------------- 読み出しと未確定 ----------------

export function readRun(dir) {
  if (typeof dir !== 'string' || !dir) throw fail('run_ref_broken', '記録の場所が渡されていない')
  let text
  try { text = readFileSync(path.join(dir, ROWS), 'utf8') } catch (e) { throw fsFail(e, `run の記録を読めない: ${path.join(dir, ROWS)}`) }
  const rows = parseRows(text, dir)
  const accept = acceptOf(rows, dir)
  const end = rows.find((x) => x.kind === 'end') || null
  const p = lastPause(rows)
  return {
    run_id: accept.run, run_kind: accept.run_kind, started_at: accept.at, rows, unsettled: unsettledOf(rows),
    stopped: !!p && classOf(p.kind) === 'stop', ended: !!end, end, last_settled: lastSettledOf(rows),
    tracked: boardOf(rows, dir, trackedOf),
  }
}
// 開始の行のうち、同じ attempt と subject の settle の行が無いもの（reject は確定に数えない）。成否は付けない。
export function unsettledOf(rows) {
  const list = Array.isArray(rows) ? rows.filter(isObj) : []
  // 確定はその start より後ろの、同じ attempt・subject・出来事の回の settle だけ（再開の後の同じ手は別の遷移なので、前の区間の settle で確定しない）。
  const settles = list.filter((r) => r.kind === 'settle')
  const settledBy = (s) => settles.some((r) => r.seq > s.seq && r.attempt === s.attempt && r.subject === s.subject && r.occurrence === s.occurrence)
  return list.filter((r) => r.kind === 'start' && !settledBy(r))
    .sort((a, b) => a.seq - b.seq)
    .map(({ attempt, subject, stage, round, at, seq }) => ({ attempt, subject, stage, round, at, seq }))
}
// 開いている手: 同じ attempt・subject の最後の start が未確定のもの。再開の後は前の区間の start が未確定のまま残るので、
// unsettledOf の行をそのまま手とみなすと、確定した手がいつまでも閉じない。
export function openHandsOf(rows) {
  const starts = (Array.isArray(rows) ? rows.filter(isObj) : []).filter((r) => r.kind === 'start')
  const same = (a) => starts.filter((b) => b.attempt === a.attempt && b.subject === a.subject).map((b) => b.seq)
  return unsettledOf(rows).filter((u) => u.seq === Math.max(...same(u))).map((u) => ({ ...u, from: Math.min(...same(u)) }))
}
// 開いている手 hand（openHandsOf の要素）の間に、その試行の下で書かれた子の行。受付の行は含めない。
export function childRowsOf(rows, hand) {
  return rows.filter((x) => x.kind === 'child' && x.seq > hand.from && typeof x.attempt === 'string' && x.attempt.startsWith(`${hand.attempt}/`) && !x.subject.endsWith(':accept'))
}
// run ID の時刻の部分（開始時刻から作った名前）を ISO 8601 に戻す。
const startOfId = (id) => id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z.*$/, '$1-$2-$3T$4:$5:$6.$7Z')
// 読めない記録の種類。1 行目がこの記録の場所の受付の行のときだけ分かる。
function acceptedKind(dir) {
  try { return acceptOf([JSON.parse(readFileSync(path.join(dir, ROWS), 'utf8').split('\n')[0])], dir).run_kind ?? null } catch { return null }
}
const newestFirst = (a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : 0)
function scanEntries(parent, entries) {
  const runs = []
  const unreadable = []
  for (const d of entries) {
    if (!d.isDirectory()) continue
    const dir = path.join(parent, d.name)
    let r
    try { r = readRun(dir) } catch (e) {
      if (RUN_ID_RE.test(d.name)) unreadable.push({ run_id: d.name, dir, run_kind: acceptedKind(dir), started_at: startOfId(d.name), cause: causeOf(e) ?? 'run_ref_broken', reason: e.message })
      continue
    }
    runs.push({ run_id: r.run_id, dir, run_kind: r.run_kind, started_at: r.started_at, last_seq: r.rows.reduce((m, x) => Math.max(m, x.seq), 0), ended: r.ended, unsettled: r.unsettled })
  }
  return { runs: runs.sort(newestFirst), unreadable: unreadable.sort(newestFirst) }
}
// 親の下の記録の場所の列挙（一覧・索引のファイルは書かない）。開始時刻の新しい順、同時刻は run_id の昇順。
export function listRuns(start, { ref = null, env = process.env } = {}) {
  const parent = runsParent(start, { ref, env })
  let entries
  try { entries = readdirSync(parent, { withFileTypes: true }) } catch { return [] }
  return scanEntries(parent, entries).runs
}
// 同じ一覧に、読めない記録を足して返す（欠けた記録を、無かったことにしないため）。
export function scanRuns(start, { ref = null, env = process.env } = {}) {
  const parent = runsParent(start, { ref, env })
  let entries
  try { entries = readdirSync(parent, { withFileTypes: true }) } catch (e) {
    if (e.code === 'ENOENT') return { runs: [], unreadable: [] }
    throw fail('run_record_failed', `共通の親を列挙できない: ${parent}（${e.message}）`)
  }
  return scanEntries(parent, entries)
}

// ---------------- 黒板の run の契約 ----------------

function runContractFile(stateDir, kind, data, file) {
  const e = runEntry(kind)
  const name = typeof e.file === 'string' ? e.file : file !== undefined ? file : e.nameOf && isObj(data) ? e.nameOf(data) : undefined
  if (typeof e.file === 'string' && file !== undefined && file !== e.file) throw new LedgerError(`${kind} の file は ${e.file} だけ: ${file}`)
  if (typeof name !== 'string' || (typeof e.file !== 'string' && !e.file.test(name))) throw new LedgerError(`${kind} の名前の型に合わない file: ${name}`)
  const state = realState(stateDir)
  return { e, name, f: noLinkPath(state, path.join(placement(e), name), '黒板の run の契約') }
}
export function writeRunContract(stateDir, kind, data, { file } = {}) {
  const { e, name, f } = runContractFile(stateDir, kind, data, file)
  checkContract(e, data, `契約ファイル ${name}`)
  checkName(e, name, data)
  writeAtomic(f, JSON.stringify(data, null, 1))
}
export function removeRunContract(stateDir, kind, { file } = {}) {
  const { f } = runContractFile(stateDir, kind, null, file)
  rmSync(f, { force: true })
}
const broken = (what, e) => (causeOf(e) === 'run_ref_broken' ? e : fail('run_ref_broken', `${what}（${e.message}）`))
// readRun の失敗の分類を保ったまま、どの参照の先かと extra を足す。
const withCause = (e, what, extra) => fail(causeOf(e) === 'run_record_failed' ? 'run_record_failed' : 'run_ref_broken', `${what}（${e.message}）`, extra)
// 親の参照を、無い・自分の run・生きた別の run・終わった run に読み分ける。先が読めなければ run_ref_broken。
export function readParentRef(stateDir, { self = null } = {}) {
  let c
  try { c = readContract(stateDir, KIND.RUN_PARENT) } catch (e) { throw broken('親の参照を読めない', e) }
  if (!c) return { state: 'absent' }
  const extra = { run_id: c.run_id, self: self !== null && c.run_id === self }
  let run
  try { run = readRun(c.run_dir) } catch (e) { throw withCause(e, `親の参照の先の run を読めない: ${c.run_dir}`, extra) }
  if (run.run_id !== c.run_id) throw fail('run_ref_broken', `親の参照の run_id ${c.run_id} が記録の場所の run ${run.run_id} と違う`, extra)
  const state = run.ended ? 'ended' : c.run_id === self ? 'self' : 'live'
  return { state, owner: c.owner, run_id: c.run_id, attempt_id: c.attempt_id, run_dir: c.run_dir, parent: path.dirname(c.run_dir) }
}
export function readSelfRun(stateDir, owner) {
  if (typeof owner !== 'string' || !OWNER_RE.test(owner)) throw invalid(`owner が持ち主の名前の形でない: ${owner}`)
  let c
  try { c = readContract(stateDir, KIND.RUN_SELF, { file: `self-${owner}.json` }) } catch (e) { throw broken('自分の run の束縛を読めない', e) }
  if (!c) return null
  if (c.run_id === null) return { ...c, run: null }
  let run
  try { run = readRun(c.run_dir) } catch (e) { throw withCause(e, `自分の run の束縛の先を読めない: ${c.run_dir}`, { run_id: c.run_id }) }
  if (run.run_id !== c.run_id) throw fail('run_ref_broken', `自分の run の束縛の run_id ${c.run_id} が記録の場所の run ${run.run_id} と違う`, { run_id: c.run_id })
  return { ...c, run }
}

// ---------------- 生存期間 ----------------

const TRANSITIONS = Object.freeze({
  accept: ['open', 'append', 'ended'],
  init: ['open', 'append', 'open'],
  resume: ['missing', 'append', 'ended'],
  continue: ['missing', 'append', 'open'],
  end: ['missing', 'end', 'ended'],
})
export function runTransition(run, request) {
  if (!RUN_REQUESTS.includes(request)) throw invalid(`遷移の求めは ${RUN_REQUESTS.join('・')} のどれか: ${request}`)
  return TRANSITIONS[request][!run ? 0 : run.ended ? 2 : 1]
}
// 台帳や記録の読み書きの失敗は復旧可能（blocked）。終えるのは呼び手が回復不能と明示したときだけ。
export const failureClass = ({ unrecoverable = false } = {}) => (unrecoverable === true ? 'end' : 'blocked')
