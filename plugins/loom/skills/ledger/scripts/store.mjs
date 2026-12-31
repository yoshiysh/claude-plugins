// 持ち主の導出、置き場の中の path の照合、atomic な書き込み、lock、台帳の読み書き、写し、launcher、ヒント
// （references/api.md「置き場と、外へ書かないことの保証」「Ledger の操作」）。兄弟のスキルは import しない（api.mjs から使う）。
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { STAGE_IDS } from './canon.mjs'

// extra.busy が true なら lock の待ち切れ（流し直せば通りうる）。
export class LedgerError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'LedgerError'
    this.extra = extra
  }
}
// 失敗の分類（extra.cause）の作り方と読み方の正本。run の記録の核（runlog.mjs）と境界（api.mjs）が同じ分類を使う。
export const causeError = (cause, message, extra = {}) => new LedgerError(message, { ...extra, cause })
export const causeOf = (e) => (e instanceof LedgerError && e.extra ? e.extra.cause : undefined)

export const OWNER_RE = /^[a-z0-9][a-z0-9-]*$/
const RESERVED = ['out', 'ledger']
// 指紋の正本（sha256 の先頭 16 桁）。写しの名前（sha16）・添付の指紋・calls.mjs の hashFiles が全てこれを使う。
export const contentHash = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16)
export const sha16 = (s) => contentHash(String(s))
const isFn = (f) => typeof f === 'function'
export function needFn(f, what) {
  if (!isFn(f)) throw new LedgerError(`${what} が関数でない（必須）`)
  return f
}

// skills/<name>/scripts の形がちょうど 1 つの path だけを受ける（入れ子にした位置から内側の名前を名乗らせない）。
export function ownerOf(metaUrl) {
  let file
  try { file = realpathSync(fileURLToPath(metaUrl)) } catch (e) { throw new LedgerError(`呼んだ file の path を解けない: ${metaUrl}（${e.message}）`) }
  const parts = file.split(path.sep)
  const at = []
  for (let i = parts.length - 2; i >= 2; i--) if (parts[i] === 'scripts' && parts[i - 2] === 'skills') at.push(i - 1)
  if (!at.length) throw new LedgerError(`スキルの scripts の外からの呼び出し（skills/<name>/scripts/ の下に無い）: ${file}`)
  if (at.length > 1) throw new LedgerError(`skills/<name>/scripts の形が path に ${at.length} つある（入れ子の位置からは開けない）: ${file}`)
  const owner = parts[at[0]]
  if (!OWNER_RE.test(owner)) throw new LedgerError(`持ち主の名前が ${OWNER_RE} に合わない: ${owner}`)
  if (RESERVED.includes(owner)) throw new LedgerError(`持ち主の名前 ${owner} は予約の名前（${RESERVED.join('・')}）`)
  return owner
}

function absReal(p) {
  const abs = path.resolve(p)
  try { return realpathSync(abs) } catch {
    const parent = path.dirname(abs)
    return parent === abs ? abs : path.join(absReal(parent), path.basename(abs))
  }
}

function assertOutside(target, outsideOf, label = 'stateDir') {
  if (outsideOf === null || outsideOf === undefined) return
  if (typeof outsideOf !== 'string' || !outsideOf) throw new LedgerError('outsideOf が文字列でない')
  let outReal
  try { outReal = realpathSync(outsideOf) } catch { throw new LedgerError(`outsideOf が無い: ${outsideOf}`) }
  const targetReal = absReal(target)
  if (inside(outReal, targetReal)) {
    throw new LedgerError(`${label} が対象ツリーの中にある: ${target}（作業ツリーの外に保存する）`)
  }
}

export function realState(stateDir, { createState = false, outsideOf = null } = {}) {
  if (typeof stateDir !== 'string' || !stateDir) throw new LedgerError('stateDir が文字列でない')
  assertOutside(stateDir, outsideOf, 'stateDir')
  if (createState) {
    try { mkdirSync(stateDir, { recursive: true }) } catch (e) { throw new LedgerError(`stateDir を作れない: ${stateDir}（${e.message}）`) }
  }
  let real
  try { real = realpathSync(stateDir) } catch { throw new LedgerError(`stateDir が無い: ${stateDir}（作るのは loom か利用者）`) }
  if (!statSync(real).isDirectory()) throw new LedgerError(`stateDir がディレクトリでない: ${stateDir}`)
  return real
}

export function checkRel(rel) {
  if (typeof rel !== 'string' || !rel) throw new LedgerError('置き場の中の名前が空')
  if (rel.includes('\0')) throw new LedgerError('置き場の中の名前が \\0 を含む')
  if (path.isAbsolute(rel)) throw new LedgerError(`置き場の中の名前が絶対 path: ${rel}`)
  const n = path.normalize(rel)
  if (n.split(/[\\/]/).includes('..') || n === '.' || n === '') throw new LedgerError(`置き場の外へ出る名前: ${rel}`)
  return n
}
export function checkSegment(s, what) {
  if (typeof s !== 'string' || !s || s.includes('/') || s.includes('\\') || s.includes('\0') || s === '.' || s === '..') throw new LedgerError(`${what} が 1 つの名前でない: ${s}`)
  return s
}

const inside = (root, p) => p === root || p.startsWith(root + path.sep)

const STAGES = 'stages'
export function checkStage(stage) {
  if (stage === undefined) return undefined
  if (typeof stage !== 'string' || !STAGE_IDS.includes(stage)) throw new LedgerError(`段は ${STAGE_IDS.join('・')} のどれか（渡さなければ平らな置き場）: ${JSON.stringify(stage)}`)
  return stage
}
// 持ち主の台帳の置き場（A）と契約の置き場（O）の stateDir からの相対。書く口（makeStore）と読む口（contracts.mjs の placement）がこの 2 つで path を組む。
export const ownAreaRel = (owner, stage) => (stage === undefined ? owner : path.join(owner, STAGES, stage))
export const outAreaRel = (owner, stage) => path.join('out', ownAreaRel(owner, stage))
// 置き場の中の名前の照合の正本（store の全ての置き場の操作・readLatestOwn・workspace が通す）。tops は最初の区切りの予約、files は名前そのものの予約（小文字で書く）。
// FS は大文字と小文字や Unicode の変種（ſ・合字・全角）を同じ実体として扱うことがあり、綴りの変換ではその同一視を写せない。最初の区切り（予約は全て置き場の直下）の文字を
// ASCII の英数字と ._- に閉じ、同一視が toLowerCase と一致する範囲で予約と比べる。末尾の . は、末尾の点を捨てる FS で別の綴りが同じ実体を指すので拒む。
const FIRST_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/
export function areaRel(rel, tops = [], files = []) {
  const n = checkRel(rel)
  const first = n.split(path.sep)[0]
  if (!FIRST_SEGMENT.test(first) || first.endsWith('.')) throw new LedgerError(`置き場の中の名前の最初の区切りは英数字と . _ - だけで、. で始まらず終わらない: ${rel}`)
  const low = n.toLowerCase()
  if (tops.includes(first.toLowerCase()) || files.includes(low)) throw new LedgerError(`置き場の中の名前が予約（最初の区切り ${tops.join('・')}${files.length ? `、名前 ${files.join('・')}` : ''}。大文字と小文字を区別しない）: ${rel}`)
  return n
}
// 平らな置き場の中の名前で、最初の区切りが stages のものは段の置き場を指すので拒む（平らな手がかりが段の置き場を書き換え・消さないため）。
export const flatRel = (rel) => areaRel(rel, [STAGES])
// 添付の名前（references/api.md「添付」）: 置き場の中の相対で、/ を 1 つ以上含み（契約ファイルの層と重ならない）、正規の形のもの。
// 末尾の / は path.normalize が残し path.join が捨てるので、'design.json/' が契約ファイルを、'docs/U1.md/' が同じ添付の別名を指す。これを拒む。
export function attachedName(name) {
  const n = checkRel(name)
  if (n !== name || !n.includes('/') || n.endsWith('/')) throw new LedgerError(`添付の名前は / を含む正規の相対 path: ${name}`)
  return n
}
// root の中の rel を、途中のディレクトリも leaf も symlink を通らない path として返す（置き場の中を指す symlink も拒む）。無い所は無いまま。
// what は拒む文で何を照らしたかを示す（添付と結果の置き場で、役が直す対象を取り違えないため）。
export function noLinkPath(root, rel, what = '添付') {
  const parts = checkRel(rel).split(path.sep)
  let p = root
  for (let i = 0; i < parts.length; i++) {
    p = path.join(p, parts[i])
    let st = null
    try { st = lstatSync(p) } catch (e) { if (e.code !== 'ENOENT') throw new LedgerError(`${what}を確認できない: ${e.message}`) }
    if (!st) break
    if (st.isSymbolicLink()) throw new LedgerError(`${what}の path が symlink を通る: ${p}`)
    if (i < parts.length - 1 && !st.isDirectory()) throw new LedgerError(`${what}の途中がディレクトリでない: ${p}`)
  }
  return p === root ? root : path.join(root, ...parts)
}
// 添付を読み、{ path, buf } を返す。symlink を通らない通常のファイルでなければ拒む。
export function readNoLink(root, rel) {
  const f = noLinkPath(root, rel)
  let st = null
  try { st = lstatSync(f) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (!st) throw new LedgerError(`添付が無い: ${f}`)
  if (!st.isFile()) throw new LedgerError(`添付が通常のファイルでない: ${f}`)
  return { path: f, buf: readFileSync(f) }
}
// 添付を readNoLink で読み、中身の指紋を契約の hash と照らしてから { path, buf } を返す。書く口（writeContract）と読む口（readAttached）の照合の正本。
export function readVerified(root, rel, hash) {
  const r = readNoLink(root, rel)
  if (contentHash(r.buf) !== hash) throw new LedgerError(`添付の指紋が契約の hash と合わない: ${rel}`)
  return r
}
// 契約の種類の置き場（<state>/out/<dir>）。symlink でないディレクトリのときだけ返し、無ければ null。
export const outArea = (state, dir) => area(state, outAreaRel(dir), false)
// 置き場（area = <state>/<rel>）を、symlink でないディレクトリとして用意し、その path を返す。create が false なら作らない（無ければ null）。
function area(state, relArea, create) {
  const dir = path.join(state, relArea)
  let st = null
  try { st = lstatSync(dir) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (st && st.isSymbolicLink()) throw new LedgerError(`置き場そのものが symlink: ${dir}`)
  if (st && !st.isDirectory()) throw new LedgerError(`置き場がディレクトリでない: ${dir}`)
  if (!st) {
    if (!create) return null
    // 途中（out）が symlink でも外へ作らないよう、作る前に祖先の実体を照らす。
    guard(state, dir)
    mkdirSync(dir, { recursive: true })
  }
  if (realpathSync(dir) !== dir) throw new LedgerError(`置き場の実体が stateDir の中の同じ path でない: ${dir}`)
  return dir
}
// target の存在する最も深い祖先（target 自身を含む。symlink は辿らずに在るとみなす）の実体が root の中にあることを照らす。
function guard(root, target) {
  let p = target
  for (;;) {
    let st = null
    try { st = lstatSync(p) } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e }
    if (st) break
    const up = path.dirname(p)
    if (up === p) break
    p = up
  }
  let real
  try { real = realpathSync(p) } catch { throw new LedgerError(`置き場の中の symlink の先が無い: ${p}`) }
  if (!inside(root, real)) throw new LedgerError(`置き場の外へ出る path（symlink を通る）: ${target}`)
}
function within(dir, rel) {
  const target = path.join(dir, checkRel(rel))
  guard(dir, target)
  return target
}

// 辿った先の stat（無ければ null）。
const statSafe = (p) => { try { return statSync(p) } catch { return null } }
// 一時ファイルは乱数の名前を排他的に作る（予測できる名前に置かれた symlink を辿らない）。rename は file の symlink を辿らずに置き換える。
// mode を渡せば、置き換える前に一時ファイルへ付ける。
export function writeAtomic(file, text, { mode = null } = {}) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  writeFileSync(tmp, text, { flag: 'wx' })
  if (mode !== null) chmodSync(tmp, mode)
  renameSync(tmp, file)
}
// 通常のファイルでなければ（symlink を含む）拒み、無ければ作って、symlink を辿らない open で追記する。
export function appendNoFollow(file, text) {
  regularOrMissing(file)
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o644)
  try { writeSync(fd, text) } finally { closeSync(fd) }
}
export function regularOrMissing(file) {
  let st = null
  try { st = lstatSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (st && !st.isFile()) throw new LedgerError(`通常のファイルでない（symlink を含む）: ${file}`)
  return !!st
}

// lock: openSync の wx で取り、取得ごとの token を書き、自分の token のときだけ消す。古い lock は奪わない。
const LOCK_STALE_MS = 60000
const LOCK_SLEEP_MS = 20
const nap = new Int32Array(new SharedArrayBuffer(4))
export function lockFile(file, fn, { waitMs, staleIsBusy }) {
  const t0 = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = openSync(file, 'wx') } catch (e) {
      if (e.code !== 'EEXIST') throw e
      let age = null
      try { age = Date.now() - statSync(file).mtimeMs } catch (e2) { if (e2.code === 'ENOENT') continue; throw e2 }
      if (Date.now() - t0 >= waitMs) {
        if (age > LOCK_STALE_MS) throw new LedgerError(`lock を ${waitMs}ms 待っても取れない: ${file}（mtime が ${LOCK_STALE_MS / 1000} 秒より前で、落ちた process の lock が残っている可能性がある。流し直しても空かない。この置き場を使う CLI が動いていないことを確かめてから、${file} を手で消して流し直す）`, staleIsBusy ? { busy: true } : {})
        throw new LedgerError(`lock を ${waitMs}ms 待っても取れない: ${file}（他の process が書いている。終わってから流し直す）`, { busy: true })
      }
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

// 台帳の共通の枠（呼び出しの枠が読み書きする欄だけ）。問題の文の配列を返す。
const isInt = (v) => Number.isInteger(v)
export function frameProblems(L) {
  if (!L || typeof L !== 'object' || Array.isArray(L)) return ['台帳が object でない']
  const p = []
  for (const k of ['version', 'rev', 'fail_streak', 'wave_seq']) if (!isInt(L[k])) p.push(`${k} が整数でない`)
  if (!isInt(L.cycle) || L.cycle < 1) p.push('cycle が 1 以上の整数でない')
  if (!(L.pending === null || (L.pending && typeof L.pending === 'object' && !Array.isArray(L.pending) && Object.hasOwn(L.pending, 'call_id')))) p.push('pending が null か call_id を持つ object でない')
  for (const k of ['calls', 'agents', 'events', 'hints_read']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!(L.stopped === null || (L.stopped && typeof L.stopped === 'object' && !Array.isArray(L.stopped) && Object.hasOwn(L.stopped, 'stop') && Object.hasOwn(L.stopped, 'reasons')))) p.push('stopped が null か { stop, reasons } でない')
  return p
}

// 持ち主の台帳の置き場の操作。持ち主の名前と置き場の path は返す手がかりに出さない（api.mjs が必要な操作だけを選ぶ）。
export function makeStore(metaUrl, stateDir, { lockWaitMs = 10000, staleIsBusy = false, createState = false, outsideOf = null, stage: stageArg } = {}) {
  const owner = ownerOf(metaUrl)
  const stage = checkStage(stageArg)
  const state = realState(stateDir, { createState, outsideOf })
  const own = (create = true) => area(state, ownAreaRel(owner, stage), create)
  const out = (create = true) => area(state, outAreaRel(owner, stage), create)
  // 段に結んだ手がかりの置き場は stages の下にあり、その中の名前は他の段を指せないので、予約の照合は平らな手がかりだけに当てる。
  const nameIn = stage === undefined ? flatRel : (rel) => areaRel(rel)
  // 台帳の置き場の名前を受ける全ての操作が通る 1 つの口。照合は置き場を作る前に済ませる。
  const ownRel = (rel, dir = null) => {
    const n = nameIn(rel)
    return within(dir ?? own(), n)
  }
  const ledgerFile = () => ownRel('ledger.json')
  const lockOpts = { waitMs: lockWaitMs, staleIsBusy }

  const withLock = (fn, { name = 'ledger.lock' } = {}) => {
    needFn(fn, 'withLock の fn')
    return lockFile(ownRel(name), fn, lockOpts)
  }
  const checkFrame = (L, where) => {
    const p = frameProblems(L)
    if (p.length) throw new LedgerError(`${where}: 台帳の共通の枠に合わない（${p.join(' / ')}）`)
  }
  const init = (L) => {
    checkFrame(L, 'init')
    const f = ledgerFile()
    if (existsSync(f)) throw new LedgerError(`台帳が既にある: ${f}（新しい stateDir で init する）`)
    writeAtomic(f, JSON.stringify(L, null, 1))
  }
  const load = (validate) => {
    needFn(validate, 'load の validate')
    const f = ledgerFile()
    if (!existsSync(f)) throw new LedgerError(`台帳が無い: ${f}（init を先に流す）`)
    let L
    try { L = JSON.parse(readFileSync(f, 'utf8')) } catch (e) { throw new LedgerError(`台帳を JSON として読めない: ${f}（${e.message}）。新しい stateDir で init からやり直す`) }
    const p = frameProblems(L)
    if (!p.length) {
      const v = validate(L)
      if (!Array.isArray(v)) p.push('validate が問題の配列を返さない')
      else p.push(...v)
    }
    if (p.length) throw new LedgerError(`台帳の形式が合わない: ${f}（${p.join(' / ')}）。新しい stateDir で init からやり直す`)
    return L
  }
  const loadOrNull = (validate) => {
    needFn(validate, 'loadOrNull の validate')
    return existsSync(ledgerFile()) ? load(validate) : null
  }
  const save = (L, { derive } = {}) => {
    if (derive !== undefined) needFn(derive, 'save の derive')(L)
    L.rev += 1
    checkFrame(L, 'save')
    writeAtomic(ledgerFile(), JSON.stringify(L, null, 1))
  }
  const writeSnap = (text) => {
    const name = sha16(text)
    const file = ownRel(path.join('snap', `${name}.txt`))
    if (!existsSync(file) || sha16(readFileSync(file, 'utf8')) !== name) writeAtomic(file, String(text))
    return file
  }
  const ownPath = (rel) => ownRel(rel)
  const ownExists = (rel) => {
    const n = nameIn(rel)
    const dir = own(false)
    if (!dir) return false
    return existsSync(ownRel(n, dir))
  }
  const readOwn = (rel, { noFollow = false } = {}) => {
    const n = nameIn(rel)
    const dir = own(false)
    if (!dir) throw new LedgerError(`置き場に無い: ${n}`)
    const file = ownRel(n, dir)
    if (noFollow) regularOrMissing(file)
    return readFileSync(file, 'utf8')
  }
  // 既にある通常のファイルを置き換えるときは、その mode（実行の bit を含む）を保つ（#326。変異を当てた実装のファイルが実行できるままにする）。
  const writeOwn = (rel, text) => {
    const f = ownRel(rel)
    let mode = null
    try { const st = lstatSync(f); if (st.isFile()) mode = st.mode & 0o7777 } catch { /* 無ければ既定の mode */ }
    writeAtomic(f, Buffer.isBuffer(text) ? text : String(text), { mode })
  }
  const linkOwn = (srcRel, dstRel) => {
    const src = ownRel(srcRel)
    const dst = ownRel(dstRel)
    if (!regularOrMissing(src)) throw new LedgerError(`置き場に無い: ${srcRel}`)
    if (existsSync(dst)) return dst
    mkdirSync(path.dirname(dst), { recursive: true })
    try { linkSync(src, dst) } catch { copyFileSync(src, dst) }
    return dst
  }
  // 外のファイルか木（srcAbs）を置き場の dstRel へ写す（#326。references/api.md「Ledger の操作」の copyIn・removeOwn の行）。
  // 先に全てを読み、木の中の実体に解けない symlink か読めない元があれば何も書かない。
  const copyIn = (srcAbs, dstRel, { exclude = [] } = {}) => {
    if (typeof srcAbs !== 'string' || !path.isAbsolute(srcAbs)) throw new LedgerError(`copyIn の srcAbs が絶対 path でない: ${srcAbs}`)
    nameIn(dstRel)
    let top
    try { top = lstatSync(srcAbs) } catch { throw new LedgerError(`copyIn の元が無い: ${srcAbs}`) }
    // 1 つのファイルの symlink は、木の文脈が無く木の中に解けるかを決められない。
    if (top.isSymbolicLink() && !statSafe(srcAbs)?.isDirectory()) {
      throw new LedgerError(`copyIn: 木の中の実体に解けない symlink がある: outside_link: ${path.basename(srcAbs)}`, { outside_link: path.basename(srcAbs) })
    }
    let root
    try { root = realpathSync(srcAbs) } catch { throw new LedgerError(`copyIn の元が無い: ${srcAbs}`) }
    const dir = own()
    if (inside(root, dir)) throw new LedgerError(`copyIn: 置き場が写す元の中にある: ${srcAbs}（写しが自分を写す）`)
    const dst = ownRel(dstRel, dir)
    const skip = new Set(exclude.map((x) => checkRel(x)))
    const unreadable = (rel) => new LedgerError(`copyIn: 元を読めない: unreadable: ${rel || path.basename(srcAbs)}`, { unreadable: rel || path.basename(srcAbs) })
    const items = []
    const walk = (rel) => {
      const abs = rel ? path.join(root, rel) : root
      let st
      try { st = lstatSync(abs) } catch { throw unreadable(rel) }
      if (st.isSymbolicLink()) {
        let real = null
        try { real = realpathSync(abs) } catch { /* 壊れている・輪になっている・途中を辿れない */ }
        if (real === null || !inside(root, real)) throw new LedgerError(`copyIn: 木の中の実体に解けない symlink がある: outside_link: ${rel}`, { outside_link: rel })
        try { readlinkSync(abs) } catch { throw unreadable(rel) }
        // 親そのものを指す link（self -> .）は相対 path が空になり、空の target は symlink(2) が拒むので '.' にする。
        items.push({ rel, link: path.relative(path.dirname(abs), real) || '.' })
      } else if (st.isDirectory()) {
        let names
        try { names = readdirSync(abs).sort() } catch { throw unreadable(rel) }
        items.push({ rel, dir: true, mode: (st.mode & 0o7777) | 0o700 })
        for (const e of names) {
          const r = rel ? path.join(rel, e) : e
          if (!skip.has(r)) walk(r)
        }
      } else if (st.isFile()) {
        try { accessSync(abs, constants.R_OK) } catch { throw unreadable(rel) }
        items.push({ rel, mode: (st.mode & 0o7777) | 0o600 })
      }
      // socket・FIFO などは写さない。
    }
    walk('')
    const dirs = []
    for (const it of items) {
      const to = it.rel ? path.join(dst, it.rel) : dst
      if (it.dir) { mkdirSync(to, { recursive: true }); dirs.push([to, it.mode]); continue }
      mkdirSync(path.dirname(to), { recursive: true })
      const tmp = `${to}.${randomUUID()}.tmp`
      if (it.link !== undefined) {
        symlinkSync(it.link, tmp)
      } else {
        const from = path.join(root, it.rel)
        try {
          copyFileSync(from, tmp, constants.COPYFILE_EXCL)
        } catch (e) {
          // 元を読めない誤りは unreadable に直し、置き場の側の書き込みの誤りはそのまま投げる。
          let readable = true
          try { closeSync(openSync(from, 'r')) } catch { readable = false }
          if (!readable) { rmSync(tmp, { force: true }); throw unreadable(it.rel) }
          throw e
        }
        chmodSync(tmp, it.mode)
      }
      renameSync(tmp, to)
    }
    // ディレクトリの mode は中身を書いた後に揃える（所有者の読み書きと辿る権限は常にある）。
    for (const [to, mode] of dirs.reverse()) chmodSync(to, mode)
  }
  // 置き場の中のファイルか木を消す（#326）。symlink を辿らず、消す前に木の中のディレクトリに所有者の書き込みと辿る権限を足す。
  const removeOwn = (rel) => {
    const n = nameIn(rel)
    const dir = own(false)
    if (!dir) return
    const target = ownRel(n, dir)
    const grant = (p) => {
      let st
      try { st = lstatSync(p) } catch { return }
      if (!st.isDirectory()) return
      if ((st.mode & 0o700) !== 0o700) chmodSync(p, (st.mode & 0o7777) | 0o700)
      for (const e of readdirSync(p)) grant(path.join(p, e))
    }
    grant(target)
    rmSync(target, { recursive: true, force: true })
  }
  const appendOwn = (rel, line) => {
    const f = ownRel(rel)
    mkdirSync(path.dirname(f), { recursive: true })
    appendNoFollow(f, `${String(line)}\n`)
  }
  const writeLauncher = (cliPath, name) => {
    if (typeof cliPath !== 'string' || !path.isAbsolute(cliPath)) throw new LedgerError(`writeLauncher の cliPath が絶対 path でない（必須）: ${cliPath}`)
    if (typeof name !== 'string' || !name) throw new LedgerError('writeLauncher の name が無い（必須）')
    const f = ownRel(name)
    writeAtomic(f, `// 生成物: 書き直される入口。本物の CLI を流すだけ。\nimport { runMain } from ${JSON.stringify(pathToFileURL(cliPath).href)}\nrunMain(process.argv.slice(2))\n`)
    return f
  }
  // 役は mkdir せずに（heredoc などで）渡された path へ書くので、渡す前に親を用意する（#406）。区切りの symlink は置き場の中を指すものも辿らない。
  const ownDir = (rel, what = '置き場のフォルダ') => {
    const n = nameIn(rel)
    const dir = noLinkPath(own(), n, what)
    try { mkdirSync(dir, { recursive: true }) } catch (e) { throw new LedgerError(`${what}を作れない: ${dir}（${e.message}）`) }
  }
  const resultPath = (call, worker, taskId) => {
    if (typeof taskId !== 'string' || !taskId) throw new LedgerError('resultPath の taskId が文字列でない')
    const dirRel = path.join('results', checkSegment(call, 'call'), checkSegment(worker, 'worker'))
    const file = ownRel(path.join(dirRel, `${sha16(taskId)}.json`))
    ownDir(dirRel, '結果の置き場')
    return file
  }
  const hintsFile = () => ownRel('hints.jsonl')
  const hints = () => {
    const f = hintsFile()
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
  }
  const addHint = (text) => withLock(() => {
    if (typeof text !== 'string' || !text.trim()) throw new LedgerError('ヒントの文が空')
    const L = load(() => [])
    if (L.stopped && L.stopped.stop === 'complete') throw new LedgerError('完了した台帳にはヒントを足せない（読まれない）')
    const id = `H${hints().length + 1}`
    appendNoFollow(hintsFile(), `${JSON.stringify({ id, text })}\n`)
    return id
  })
  // file の照合と登録簿・スキーマの照合は呼ぶ側。
  const writeOut = (file, text) => writeAtomic(within(out(), nameIn(file)), text)
  // 置き場 O の直下の名前（無ければ []）。番号つきの種類の書く時の照合が読む。
  const outNames = () => {
    const o = out(false)
    return o ? readdirSafe(o) : []
  }
  // 添付（references/api.md「添付」）: 書いて指紋を返す、指紋と照らす。どちらも symlink を通らない。
  const attachName = (name) => nameIn(attachedName(name))
  const attachOut = (name, text) => {
    const n = attachName(name)
    const f = noLinkPath(out(), n)
    writeAtomic(f, text)
    return contentHash(Buffer.from(text))
  }
  const checkAttached = (name, hash) => {
    const n = attachName(name)
    readVerified(out(), n, hash)
  }
  const removeOut = (file) => {
    const dir = out(false)
    if (dir) rmSync(within(dir, nameIn(file)), { force: true })
  }
  // 判断ログの id: のポインタを解く元（自分の台帳と自分の契約ファイルの JSON）。
  const ownJson = () => {
    const docs = []
    const read = (f) => { try { docs.push(JSON.parse(readFileSync(f, 'utf8'))) } catch { /* 読めないものは解く元にしない */ } }
    const dir = own(false)
    if (dir && existsSync(path.join(dir, 'ledger.json'))) read(ownRel('ledger.json', dir))
    const o = out(false)
    if (o) for (const f of readdirSafe(o)) if (f.endsWith('.json')) read(within(o, f))
    return docs
  }
  const logLock = (fn) => lockFile(path.join(state, 'log.lock'), fn, lockOpts)
  return {
    owner, stage, state, withLock, init, load, loadOrNull, save, writeSnap, ownPath, ownExists, readOwn, writeOwn, linkOwn, copyIn, removeOwn, appendOwn, ownDir, writeLauncher, resultPath, addHint, hints,
    writeOut, outNames, removeOut, attachOut, checkAttached, ownJson, logLock,
  }
}
function readdirSafe(dir) {
  try { return readdirSync(dir).sort() } catch { return [] }
}

// 持ち越し用の親置き場（parentDir）の直下で、持ち主の置き場に relFile を持つ run のうち辞書順で最後の { state, file, text } を返す。
export function readLatestOwn(metaUrl, parentDir, relFile, { outsideOf = null } = {}) {
  const owner = ownerOf(metaUrl)
  const n = flatRel(relFile)
  if (typeof parentDir !== 'string' || !parentDir) throw new LedgerError('parentDir が文字列でない')
  assertOutside(parentDir, outsideOf, 'parentDir')
  const base = path.resolve(parentDir)
  if (!existsSync(base)) return null
  if (!statSync(base).isDirectory()) throw new LedgerError(`parentDir がディレクトリでない: ${parentDir}`)
  const runs = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(base, d.name, owner, n)))
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (!runs.length) return null
  const state = realpathSync(path.join(base, runs[runs.length - 1]))
  const dir = area(state, owner, false)
  if (!dir) return null
  const target = within(dir, n)
  regularOrMissing(target)
  let st = null
  try { st = statSync(target) } catch { st = null }
  if (!st || !st.isFile()) throw new LedgerError(`通常のファイルでない: ${target}`)
  return { state, file: target, text: readFileSync(target, 'utf8') }
}
