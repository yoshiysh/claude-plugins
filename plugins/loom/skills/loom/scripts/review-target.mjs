// review の対象: PR・差分・パスの解決、ファイルの種類の決定、check の段の検査の導出（references/design.md「CLI オプションとコマンド」）。
// 台帳を持たない。git と gh は読むだけに使い、作業ツリー・index・branch を変えない（増えるのは取ってきた commit だけ）。
import { spawnSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { LAYER_IDS, LAYER_STAGE, LedgerError } from '../../ledger/scripts/api.mjs'
import { PRE_GENERATION_CHECKS, REVIEW_CHECKS } from './playbooks.mjs'

const uniq = (xs) => [...new Set(xs)]

// ---------------- 対象の解決 ----------------

export function parseReviewSource({ pr, diff, target }) {
  const given = [['pr', pr], ['diff', diff], ['path', target]].filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length))
  if (given.length !== 1) throw new LedgerError('review の対象は --pr <番号>・--diff <範囲>・--target <path>（繰り返せる）のちょうど 1 種類で渡す')
  const [[kind, value]] = given
  if (kind === 'pr' && !/^[1-9]\d*$/.test(value)) throw new LedgerError(`--pr は PR の番号: ${value}`)
  return { kind, value }
}

const GIT_LOCATION_VARS = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE']
// OPTIONAL_LOCKS は照合で index を書き直さないため、LITERAL_PATHSPECS はファイル名の記号を型と読ませないため。
function gitEnv() {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0' }
  for (const k of GIT_LOCATION_VARS) delete env[k]
  return env
}
const run = (cmd, args, cwd) => spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(), maxBuffer: 256 * 1024 * 1024 })
const reasonOf = (r) => (r.error ? r.error.message : `終了状態 ${r.status}: ${(r.stderr || '').trim()}`)
function git(repo, args, what) {
  const r = run('git', args, repo)
  if (r.error || r.status !== 0) throw new LedgerError(`${what}（${reasonOf(r)}）`)
  return r.stdout
}
const fields = (out) => out.split('\0').filter(Boolean)

function commitOf(repo, rev) {
  const what = `版を解けない: ${rev}`
  if (rev.startsWith('-')) throw new LedgerError(what)
  return git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], what).trim()
}
const mergeBase = (repo, a, b) => git(repo, ['merge-base', a, b], `${a} と ${b} の merge-base が無い`).trim()

const SPECIAL_MODES = ['120000', '160000']
function changedFiles(repo, base, head) {
  const out = { files: [], removed: [], special: [] }
  const raw = fields(git(repo, ['diff-tree', '-r', '--raw', '-z', '--no-renames', base, head], `${base} から ${head} までの差分を取れない`))
  for (let i = 0; i < raw.length; i += 2) {
    const [, mode, , , status] = raw[i].split(' ')
    out[status === 'D' ? 'removed' : SPECIAL_MODES.includes(mode) ? 'special' : 'files'].push(raw[i + 1])
  }
  return out
}

// 下位のディレクトリだけを見ると、その外の変更が開示なしに落ちる。
function requireTopLevel(repo) {
  if (git(repo, ['rev-parse', '--show-prefix'], `--repo を git の作業ツリーとして読めない: ${repo}`).trim()) {
    throw new LedgerError(`--pr・--diff の --repo は git のトップのディレクトリに限る（下位だけを見ると、範囲の外の変更が落ちる）: ${repo}`)
  }
}

// audit と verify は作業ツリーを読むので、head と違う作業ツリーでは別の物を確かめてしまう。
function requireWorktreeAt(repo, head) {
  const args = ['diff', '--raw', '-z', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all', head, '--']
  if (git(repo, args, `作業ツリーを ${head} と比べられない`)) {
    throw new LedgerError(`追跡するファイルの作業ツリーが対象の版 ${head} と違う。その版を checkout した worktree を --repo に渡す（loom は checkout しない）`)
  }
}

function resolveDiff(repo, value) {
  const sep = value.includes('...') ? '...' : '..'
  const ends = value.split(sep)
  if (ends.length !== 2 || !ends[0] || !ends[1]) throw new LedgerError(`--diff は A..B か A...B の形: ${value}`)
  const [a, head] = ends.map((rev) => commitOf(repo, rev))
  return { base: sep === '...' ? mergeBase(repo, a, head) : a, head }
}

function fetchCommit(repo, sha) {
  const present = () => run('git', ['cat-file', '-e', `${sha}^{commit}`], repo).status === 0
  if (present()) return
  const remotes = git(repo, ['remote'], 'remote を読めない').split('\n').filter(Boolean).sort((a, b) => (b === 'origin') - (a === 'origin'))
  const reasons = []
  for (const remote of remotes) {
    const r = run('git', ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', '--refmap=', '--end-of-options', remote, sha], repo)
    if (present()) return
    reasons.push(`${remote}: ${reasonOf(r)}`)
  }
  throw new LedgerError(`commit ${sha} が手元に無く、取ってこられない（${reasons.join(' / ') || 'remote が無い'}）`)
}

function resolvePr(repo, value) {
  const r = run('gh', ['pr', 'view', value, '--json', 'baseRefOid,headRefOid'], repo)
  if (r.error || r.status !== 0) throw new LedgerError(`PR ${value} を読めない（${reasonOf(r)}）`)
  let pr = null
  try { pr = JSON.parse(r.stdout) } catch { /* 下で形ごと拒む */ }
  const oids = pr ? [pr.baseRefOid, pr.headRefOid] : []
  if (oids.length !== 2 || !oids.every((x) => /^[0-9a-f]{40,64}$/.test(x))) throw new LedgerError(`PR ${value} の base と head の commit を読めない`)
  for (const sha of oids) fetchCommit(repo, sha)
  return { base: mergeBase(repo, ...oids), head: oids[1] }
}

function resolvePaths(repo, values) {
  const out = { files: [], removed: [], special: [] }
  const put = (rel, mode = null) => {
    const st = lstatSync(path.join(repo, rel), { throwIfNoEntry: false })
    if (SPECIAL_MODES.includes(mode)) out.special.push(rel)
    else if (!st) out.removed.push(rel)
    else out[st.isFile() ? 'files' : 'special'].push(rel)
  }
  for (const value of values) {
    const given = path.resolve(value)
    if (!lstatSync(given, { throwIfNoEntry: false })) throw new LedgerError(`--target が無い: ${value}`)
    // 末端の symlink は解かない（リンク自身を対象と読み、先のファイルにすり替えない）。
    const abs = path.join(realpathSync(path.dirname(given)), path.basename(given))
    const rel = path.relative(repo, abs)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new LedgerError(`--target が --repo の外: ${value}`)
    if (!lstatSync(abs).isDirectory()) { put(rel); continue }
    const list = (...args) => fields(git(repo, ['ls-files', '-z', ...args, '--', rel || '.'], `${value} のファイルを一覧できない`))
    for (const line of list('--stage')) { const tab = line.indexOf('\t'); put(line.slice(tab + 1), line.slice(0, 6)) }
    // 別の repo のディレクトリは末尾に / を付けて返る。
    for (const p of list('--others', '--exclude-standard')) put(p.replace(/\/$/, ''))
  }
  return out
}

export function resolveReviewTarget({ repo: given, source }) {
  const repo = realpathSync(given)
  let ends
  let found
  if (source.kind === 'path') {
    ends = { base: commitOf(repo, 'HEAD'), head: null }
    found = resolvePaths(repo, source.value)
  } else {
    requireTopLevel(repo)
    ends = source.kind === 'pr' ? resolvePr(repo, source.value) : resolveDiff(repo, source.value)
    requireWorktreeAt(repo, ends.head)
    found = changedFiles(repo, ends.base, ends.head)
  }
  return { source: { ...source, ...ends }, ...Object.fromEntries(Object.entries(found).map(([k, v]) => [k, uniq(v).sort()])) }
}

// ---------------- 種類の決定 ----------------

const CODE_EXT = new Set(['.mjs', '.cjs', '.js', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.vue', '.svelte', '.py', '.rb', '.php', '.pl', '.lua', '.go', '.rs', '.java', '.kt', '.kts', '.scala', '.swift', '.m', '.mm', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.cs', '.fs', '.dart', '.ex', '.exs', '.erl', '.hs', '.clj', '.sh', '.bash', '.zsh', '.sql'])
const TEST_DIRS = ['test', 'tests', '__tests__']
const TEST_NAME = /\.(test|spec)\.[^.]+$|_test\.[^.]+$|^test_/

function layerByPath(p) {
  const doc = /^docs\/(requirements|specifications)\/.+\.md$/.exec(p)
  if (doc) return doc[1] === 'requirements' ? 'prd' : 'spec'
  if (!CODE_EXT.has(path.extname(p).toLowerCase())) return null
  const dirs = p.split('/')
  const name = dirs.pop()
  return TEST_NAME.test(name) || dirs.some((d) => TEST_DIRS.includes(d)) ? 'test' : 'impl'
}

// 先に当たった規則で決め、当たらないファイルは既定の種類に倒さず undetermined に返す。
export function classifyFiles({ files, layerFiles, design, testDesign }) {
  const explicit = new Map(Object.entries(layerFiles).flatMap(([layer, xs]) => xs.map((p) => [p, layer])))
  const units = (d, field) => ((d && d.units) || []).flatMap((u) => u[field])
  const contract = new Map([...units(design, 'paths').map((p) => [p, 'impl']), ...[...units(design, 'tests'), ...units(testDesign, 'tests')].map((p) => [p, 'test'])])
  const targets = []
  const undetermined = []
  for (const p of files) {
    const [layer, rule] = explicit.has(p) ? [explicit.get(p), 'explicit'] : contract.has(p) ? [contract.get(p), 'contract'] : [layerByPath(p), 'path']
    if (layer) targets.push({ path: p, layer, rule })
    else undetermined.push(p)
  }
  return { targets, undetermined }
}

// ---------------- 検査の導出 ----------------

// 対象の層を作る段の検査から check の手 4 を作る（層 design は段の設計なので手 2、他は手 4）。検査の一覧をここに持たない。
export function deriveCheckSpec({ layers, stageSpecs, lacking }) {
  const found = new Map()
  const extra = {}
  const add = (check, origin) => found.set(check, [...(found.get(check) || []), origin])
  for (const layer of LAYER_IDS.filter((l) => layers.includes(l) && LAYER_STAGE[l])) {
    const stage = LAYER_STAGE[layer]
    const hand = layer === 'design' ? 2 : 4
    const { machine, llm, repro, docLenses, ...lists } = stageSpecs[stage].checks[`hand${hand}`]
    for (const check of machine) if (!PRE_GENERATION_CHECKS.includes(check)) add(REVIEW_CHECKS[check] ?? check, { stage, hand })
    if (repro) add('repro', { stage, hand })
    if (docLenses) extra.docLenses = true
    for (const [k, v] of Object.entries(lists)) if (Array.isArray(v)) extra[k] = [...(extra[k] || []), ...v]
  }
  const checks = []
  const notRun = []
  for (const [check, origins] of found) {
    const reason = lacking(check)
    if (reason === null) checks.push({ check, origins })
    else notRun.push({ check, origins, reason })
  }
  const names = checks.map((c) => c.check)
  const own = stageSpecs.check.checks.hand4
  const hand4 = { ...own, ...extra, machine: names.filter((c) => c !== 'repro'), repro: names.includes('repro') }
  return { spec: { ...stageSpecs.check, checks: { ...stageSpecs.check.checks, hand4 } }, checks, not_run: notRun }
}
