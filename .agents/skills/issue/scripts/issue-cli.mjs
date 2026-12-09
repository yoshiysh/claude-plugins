// issue の CLI（references/design.md「CLI」）。固定した目標と設計から親の Issue と phase ごとの sub-issue を作り、設計が変われば同期する。
// 台帳と契約ファイルは ledger の openLedger・readContract・readAttached だけで読み書きし（INV-2・INV-3）、GitHub は gh api だけで触る。
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, openLedger, readAttached, readContract } from '../../ledger/scripts/api.mjs'
import {
  PARENT, REPO_RE, draftHash, fillBody, hashText, isPhaseKey, issueContract, judgeRecorded, ledgerProblems, markerLine, newLedger,
  preconditionProblems, removedQuestions, render, statusOf,
} from './issue-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FLAGS = {
  init: ['state', 'repo'],
  next: ['state'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  status: ['state'],
}

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => { if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`); return o[k] }
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const persist = (H, L) => {
  H.save(L)
  H.writeContract('issue.json', issueContract(L))
  H.writeContract('status.json', statusOf(L))
}

// ---- 入力の読み出し ----

function readInputs(stateArg) {
  const out = { goal: null, goalStatus: null, design: null, designStatus: null, docs: {}, attachErrors: [], readErrors: [] }
  const tryRead = (k, f) => { try { out[k] = f() } catch (e) { if (!(e instanceof LedgerError)) throw e; out.readErrors.push(e.message) } }
  tryRead('goal', () => readContract(stateArg, KIND.GOAL))
  tryRead('goalStatus', () => readContract(stateArg, KIND.GOAL_STATUS))
  tryRead('design', () => readContract(stateArg, KIND.DESIGN))
  tryRead('designStatus', () => readContract(stateArg, KIND.DESIGN_STATUS))
  for (const f of (out.design && out.design.files) || []) {
    try { out.docs[f.name] = readAttached(stateArg, KIND.DESIGN, f.name).text } catch (e) {
      if (!(e instanceof LedgerError)) throw e
      out.attachErrors.push(`${f.name}: ${e.message}`)
    }
  }
  return out
}
const preconditions = (inp) => [...inp.readErrors.map((e) => `契約を読めない: ${e}`), ...preconditionProblems(inp)]

// ---- gh ----

class GhError extends Error {
  constructor(message, route) { super(message); this.route = route }
}
function gh(method, route, body) {
  const args = ['api', '-X', method, route]
  if (body !== undefined) args.push('--input', '-')
  const r = spawnSync('gh', args, { input: body !== undefined ? JSON.stringify(body) : undefined, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.error) throw new GhError(`gh を起動できない: ${r.error.message}`, route)
  if (r.status !== 0) throw new GhError(`${method} ${route}: ${(r.stderr || '').trim() || `終了状態 ${r.status}`}`, route)
  try { return JSON.parse(r.stdout || 'null') } catch { throw new GhError(`${method} ${route}: 出力が JSON でない`, route) }
}
const ghCause = (e) => (/\/sub_issues/.test(e.route) && /HTTP (403|404)/.test(e.message) ? 'sub_issues_unavailable' : 'gh_failed')

function remoteOps(repo) {
  const base = `repos/${repo}/issues`
  return {
    get: (n) => gh('GET', `${base}/${n}`),
    create: (title, body) => gh('POST', base, { title, body }),
    update: (n, body) => gh('PATCH', `${base}/${n}`, { body }),
    list: (since) => (gh('GET', `${base}?state=all&since=${encodeURIComponent(since)}&per_page=100`) || []).filter((x) => !x.pull_request),
    subs: (p) => gh('GET', `${base}/${p}/sub_issues?per_page=100`) || [],
    link: (p, id) => gh('POST', `${base}/${p}/sub_issues`, { sub_issue_id: id }),
    order: (p, id, where) => gh('PATCH', `${base}/${p}/sub_issues/priority`, { sub_issue_id: id, ...where }),
  }
}

// ---- op ----

function cmdInit(o) {
  const stateArg = need(o, 'state')
  const repo = need(o, 'repo')
  if (!REPO_RE.test(repo)) throw fail(`--repo は <owner>/<name> の形: ${repo}`)
  const pre = preconditions(readInputs(stateArg))
  if (pre.length) throw fail('前提が成り立たない', { cause: 'precondition', problems: pre })
  const L = newLedger({ repo, marker: randomBytes(6).toString('hex'), since: new Date().toISOString() })
  const H = ledgerOf(o)
  H.withLock(() => {
    H.init(L)
    H.writeContract('issue.json', issueContract(L))
    H.writeContract('status.json', statusOf(L))
  })
  return { ok: true, state: path.resolve(stateArg), repo, marker: L.marker }
}

function stop(H, L, stopKind, { reasons = [], cause = null, questions = [] } = {}) {
  L.questions = questions
  L.stopped = { stop: stopKind, reasons, ...(cause ? { cause } : {}) }
  persist(H, L)
  return {
    ok: true, stop: stopKind, ...(cause ? { cause } : {}), reasons, questions: questions.map(({ id, text }) => ({ id, text })),
    issues: Object.fromEntries(Object.entries(L.issues).map(([k, r]) => [k, r.number])),
    ...(L.draft ? { draft_hash: L.draft.hash } : {}),
  }
}

function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(ledgerProblems)
    const inp = readInputs(stateArg)
    const pre = preconditions(inp)
    if (pre.length) return stop(H, L, 'blocked', { reasons: pre, cause: 'precondition' })
    const { goal, design, docs } = inp
    const r = render(goal, design, docs, L.marker)
    if (r.problems.length) return stop(H, L, 'blocked', { reasons: r.problems.map((p) => p.detail), cause: r.problems[0].cause })
    const items = r.items
    const hash = draftHash(items)
    L.draft = { hash, goal_version: goal.version, design_version: design.version, landings_version: design.landings_version }
    const R = remoteOps(L.repo)
    const numberOf = (k) => (L.issues[k] ? L.issues[k].number : null)
    try {
      return run(H, L, R, items, hash, numberOf)
    } catch (e) {
      if (!(e instanceof GhError)) throw e
      return stop(H, L, 'blocked', { reasons: [e.message], cause: ghCause(e) })
    }
  })
}

function run(H, L, R, items, hash, numberOf) {
  // 記録のある Issue を GitHub の今と照らし、操作を決める。
  const questions = removedQuestions(L, items.map((i) => i.key))
  const ops = {}
  for (const it of items) {
    const rec = L.issues[it.key]
    if (!rec) { ops[it.key] = 'create'; continue }
    const remote = R.get(rec.number)
    rec.state = remote.state === 'closed' ? 'closed' : 'open'
    const filled = fillBody(it.body, numberOf)
    if (filled === null) { ops[it.key] = 'update'; continue } // 依存先の phase がまだ無い。作った後に照らす
    const j = judgeRecorded(it.key, rec, remote, hashText(filled), L.dismissed)
    if (j.question) questions.push(j.question)
    if (j.op === 'record') rec.body_hash = hashText(filled)
    ops[it.key] = j.op === 'update' ? 'update' : 'keep'
  }
  H.writeContract('draft.json', {
    schema: 1, hash, goal_version: L.draft.goal_version, design_version: L.draft.design_version, landings_version: L.draft.landings_version,
    items: items.map((it) => ({ key: it.key, title: it.title, body: it.body, op: ops[it.key], number: numberOf(it.key) })),
  })
  const mutating = Object.values(ops).some((op) => op !== 'keep')
  if (mutating && L.approved !== hash) {
    const approve = { id: 'approve', text: `下書き out/issue/draft.json（指紋 ${hash}）を利用者が確かめて承認する`, hash }
    return stop(H, L, 'needs_input', { reasons: ['作る・本文を直す操作に承認が要る'], questions: [approve, ...questions] })
  }
  persist(H, L)

  // 1. 親と phase を作り、結び、並べる。
  const phases = items.filter((it) => isPhaseKey(it.key))
  for (const it of items) {
    if (ops[it.key] === 'create') ensureCreated(H, L, R, it, numberOf)
    if (!isPhaseKey(it.key)) continue
    ensureLinked(H, L, R, it.key)
    const i = phases.indexOf(it)
    ensureOrdered(H, L, R, it.key, i === 0 ? null : phases[i - 1].key)
  }
  // 2. 本文を直す。直す前に今の本文を読み直す。
  for (const it of items) {
    if (ops[it.key] !== 'update') continue
    const rec = L.issues[it.key]
    const filled = fillBody(it.body, numberOf)
    const remote = R.get(rec.number)
    rec.state = remote.state === 'closed' ? 'closed' : 'open'
    const j = judgeRecorded(it.key, rec, remote, hashText(filled), L.dismissed)
    if (j.question) { questions.push(j.question); continue }
    if (j.op === 'update') R.update(rec.number, filled)
    if (j.op !== 'keep') { rec.body_hash = hashText(filled); persist(H, L) }
  }
  // 3. 完了の照合。問いが残れば needs_input。残らなければ、全ての Issue があり、phase が結ばれて並び、本文が今の描画か受け流した描画と合う。
  if (questions.length) return stop(H, L, 'needs_input', { reasons: ['受け流されていない問いがある'], questions })
  for (const it of items) {
    const rec = L.issues[it.key]
    const h = rec && fillBody(it.body, numberOf) !== null ? hashText(fillBody(it.body, numberOf)) : null
    if (!rec || !rec.linked || !rec.ordered || h === null || (rec.body_hash !== h && !dismissedNow(L, it.key, h))) {
      throw new Error(`完了の照合に合わない: ${it.key}（手順の誤り）`)
    }
  }
  return stop(H, L, 'complete')
}

const dismissedNow = (L, key, h) => ['edited', 'closed'].some((kind) => L.dismissed[`${kind}:${key}`] && L.dismissed[`${kind}:${key}`].hash === h)

// 記録の無い Issue を作る。作る前に目印を探し、あれば採る（「再開」）。
function ensureCreated(H, L, R, it, numberOf) {
  const line = markerLine(L.marker, it.key)
  const parent = L.issues[PARENT]
  let found = null
  let subs = []
  if (isPhaseKey(it.key)) {
    subs = R.subs(parent.number)
    found = subs.find((x) => (x.body || '').includes(line)) || null
  }
  if (!found) found = R.list(L.since).find((x) => (x.body || '').includes(line)) || null
  const phase = isPhaseKey(it.key)
  if (found) {
    L.issues[it.key] = {
      number: found.number, id: found.id, body_hash: hashText(found.body || ''),
      linked: !phase || subs.some((x) => x.id === found.id), ordered: !phase, state: found.state === 'closed' ? 'closed' : 'open',
    }
  } else {
    const body = fillBody(it.body, numberOf)
    if (body === null) throw new Error(`${it.key} の依存先の番号が無い（位相順の誤り）`)
    const x = R.create(it.title, body)
    L.issues[it.key] = { number: x.number, id: x.id, body_hash: hashText(body), linked: !phase, ordered: !phase, state: 'open' }
  }
  persist(H, L)
}

function ensureLinked(H, L, R, key) {
  const rec = L.issues[key]
  if (rec.linked) return
  const parent = L.issues[PARENT]
  if (!R.subs(parent.number).some((x) => x.id === rec.id)) R.link(parent.number, rec.id)
  rec.linked = true
  persist(H, L)
}

// 位相順で 1 つ前の phase の後ろに置く。1 つ目は先頭に置く。今の sub-issue の並びが既にそうなら呼ばない。
function ensureOrdered(H, L, R, key, prevKey) {
  const rec = L.issues[key]
  if (rec.ordered) return
  const parent = L.issues[PARENT]
  const ids = R.subs(parent.number).map((x) => x.id)
  const at = ids.indexOf(rec.id)
  if (prevKey === null) {
    if (at !== 0) R.order(parent.number, rec.id, { before_id: ids[0] })
  } else {
    const prev = L.issues[prevKey].id
    if (ids.indexOf(prev) + 1 !== at) R.order(parent.number, rec.id, { after_id: prev })
  }
  rec.ordered = true
  persist(H, L)
}

function cmdAnswer(o) {
  const id = need(o, 'id')
  const text = need(o, 'text')
  if (id !== 'approve') throw fail(`answer が受ける問いは approve だけ: ${id}`)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(ledgerProblems)
    if (!L.draft) throw fail('承認する下書きが無い。先に next を流す')
    if (text !== L.draft.hash) throw fail(`指紋が今の下書きと違う: 今は ${L.draft.hash}`, { draft_hash: L.draft.hash })
    L.approved = text
    L.questions = L.questions.filter((q) => q.id !== 'approve')
    persist(H, L)
    return { ok: true, approved: text }
  })
}

function cmdDismiss(o) {
  const id = need(o, 'id')
  const reason = need(o, 'reason')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(ledgerProblems)
    const q = L.questions.find((x) => x.id === id)
    if (!q || id === 'approve') throw fail(`受け流せる問いが無い: ${id}`, { open: L.questions.map((x) => x.id) })
    L.dismissed[id] = { hash: q.hash, reason }
    L.questions = L.questions.filter((x) => x.id !== id)
    persist(H, L)
    return { ok: true, dismissed: id }
  })
}

function cmdStatus(o) {
  return statusOf(ledgerOf(o).load(ledgerProblems))
}

const COMMANDS = { init: cmdInit, next: cmdNext, answer: cmdAnswer, dismiss: cmdDismiss, status: cmdStatus }

export function main(argv) {
  const [cmd, ...rest] = argv || []
  if (!cmd || !Object.hasOwn(COMMANDS, cmd)) return { code: 2, output: { ok: false, error: `知らないコマンド: ${cmd || '(空)'}` } }
  try {
    return { code: 0, output: COMMANDS[cmd](parse(cmd, rest)) }
  } catch (e) {
    if (e instanceof LedgerError) return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}

export function runMain(argv = process.argv.slice(2)) {
  const { code, output } = main(argv)
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  process.exitCode = code
}

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
