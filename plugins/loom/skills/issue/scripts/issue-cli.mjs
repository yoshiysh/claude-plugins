// issue の CLI（references/design.md「CLI」）。固定した目標と設計から親の Issue と phase ごとの sub-issue を作り、設計が変われば同期する。
// 台帳と契約ファイルは ledger の openLedger・readContract・readAttached だけで読み書きし（INV-2・INV-3）、GitHub は gh api だけで触る。
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, openLedger, readAttached, readContract, runRepoOf } from '../../ledger/scripts/api.mjs'
import {
  PARENT, REPO_RE, draftHash, fillBody, hashText, isPhaseKey, issueContract, judgeRecorded, ledgerProblems, markerLine, newLedger,
  ISSUE_NO, orderMoves, preconditionProblems, questionOut, removedQuestions, render, statusOf,
} from './issue-core.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
const FLAGS = {
  init: ['state', 'repo', 'run-repo'],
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
// sub_issues の口の 403・404 は「その repo で sub-issue を使えない」とみなす。rate limit の 403 は除く。
const ghCause = (e) => (/\/sub_issues/.test(e.route) && /HTTP (403|404)/.test(e.message) && !/rate limit/i.test(e.message) ? 'sub_issues_unavailable' : 'gh_failed')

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
  const runRepo = o['run-repo'] !== undefined ? runRepoOf(o['run-repo'], { flag: '--run-repo' }) : null
  const pre = preconditions(readInputs(stateArg))
  if (pre.length) throw fail('前提が成り立たない', { cause: 'precondition', problems: pre })
  // since は目印を一覧で探す下限。手元の時計の進みで作った直後の Issue を見落とさないよう、1 日前にする。
  const L = newLedger({ repo, marker: randomBytes(6).toString('hex'), since: new Date(Date.now() - 24 * 3600 * 1000).toISOString() })
  const H = ledgerOf(o)
  H.withLock(() => {
    H.init(L, { repo: runRepo })
    H.writeContract('issue.json', issueContract(L))
    H.writeContract('status.json', statusOf(L))
  })
  return { ok: true, state: path.resolve(stateArg), repo, marker: L.marker }
}

function stop(H, L, stopKind, { reasons = [], cause = null, questions = [] } = {}) {
  L.questions = questions
  H.record({ kind: 'settle', stage: 'issue', subject: 'sync', state: stopKind, refs: L.draft ? ['out/issue/draft.json'] : [] })
  L.stopped = { stop: stopKind, reasons, ...(cause ? { cause } : {}) }
  persist(H, L)
  return {
    ok: true, stop: stopKind, ...(cause ? { cause } : {}), reasons, questions: questions.map(questionOut),
    issues: Object.fromEntries(Object.entries(L.issues).map(([k, r]) => [k, r.number])),
    ...(L.draft ? { draft_hash: L.draft.hash } : {}),
  }
}

function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(ledgerProblems)
    H.record({ kind: 'start', stage: 'issue', subject: 'sync', state: 'started' })
    // 同期の手が始まった後の途中の persist の status が、前の停止を書き直して停止の行を足さないよう、停止を外す。
    L.stopped = null
    const inp = readInputs(stateArg)
    const pre = preconditions(inp)
    if (pre.length) return stop(H, L, 'blocked', { reasons: pre, cause: 'precondition' })
    const { goal, design, docs } = inp
    const r = render(goal, design, docs, L.marker)
    if (r.problems.length) return stop(H, L, 'blocked', { reasons: r.problems.map((p) => p.detail), cause: r.problems[0].cause })
    const versions = { goal_version: goal.version, design_version: design.version, landings_version: design.landings_version }
    const ctx = { H, L, R: remoteOps(L.repo), items: r.items, versions, hash: draftHash(r.items, versions), landingIds: design.landings.map((l) => l.id) }
    try {
      return run(ctx)
    } catch (e) {
      if (!(e instanceof GhError)) throw e
      return stop(H, L, 'blocked', { reasons: [e.message], cause: ghCause(e) })
    }
  })
}

const numberOfIn = (L) => (k) => (L.issues[k] ? L.issues[k].number : null)
const filledHash = (L, it) => { const f = fillBody(it.body, numberOfIn(L)); return f === null ? null : hashText(f) }

// 結ぶ・並べる操作を GitHub の今の sub-issue の並びから決める（記録の linked・ordered は見ない）。
// 記録のある phase だけを対象にし、まだ作っていない phase は作る操作に含める。
// 返す: { link: [鍵], moves: [{ key, before|after: 鍵 }] }（moves は結んだ後の並びから）
function planSubs(L, R, phases) {
  const parent = L.issues[PARENT]
  const recorded = phases.filter((it) => L.issues[it.key])
  if (!parent || !recorded.length) return { link: [], moves: [] }
  const ids = R.subs(parent.number).map((x) => x.id)
  const link = recorded.filter((it) => !ids.includes(L.issues[it.key].id)).map((it) => it.key)
  const keyOf = new Map(recorded.map((it) => [L.issues[it.key].id, it.key]))
  const after = [...ids, ...link.map((k) => L.issues[k].id)] // 結ぶと末尾に入る
  const moves = orderMoves(after, recorded.map((it) => L.issues[it.key].id)).map((m) => ({
    key: keyOf.get(m.id), ...(m.before_id !== undefined ? { before: keyOf.get(m.before_id) || `#id:${m.before_id}` } : { after: keyOf.get(m.after_id) }),
  }))
  return { link, moves }
}

function run(ctx) {
  const { H, L, R, items, versions, hash, landingIds } = ctx
  const numberOf = numberOfIn(L)
  // 記録のある Issue を GitHub の今と照らし、操作を決める。
  const questions = removedQuestions(L, items.map((i) => i.key), landingIds)
  const ops = {}
  for (const it of items) {
    const rec = L.issues[it.key]
    if (!rec) { ops[it.key] = 'create'; continue }
    const remote = R.get(rec.number)
    rec.state = remote.state === 'closed' ? 'closed' : 'open'
    const h = filledHash(L, it)
    if (h === null) { ops[it.key] = 'update'; continue } // 依存先の phase がまだ無い。作った後に照らす
    const j = judgeRecorded(it.key, rec, remote, h, L.dismissed)
    if (j.question) questions.push(j.question)
    if (j.op === 'record') rec.body_hash = h
    ops[it.key] = j.op === 'update' ? 'update' : 'keep'
  }
  const phases = items.filter((it) => isPhaseKey(it.key))
  const plan = planSubs(L, R, phases)
  const moved = new Set(plan.moves.map((m) => m.key))
  H.writeContract('draft.json', {
    schema: 1, hash, ...versions,
    items: items.map((it) => ({
      key: it.key, title: it.title, body: it.body, op: ops[it.key], number: numberOf(it.key),
      link: isPhaseKey(it.key) && (ops[it.key] === 'create' || plan.link.includes(it.key)), reorder: moved.has(it.key),
    })),
  })
  L.draft = { hash, ...versions } // draft.json に書いた下書きだけを承認の相手にする
  const mutating = Object.values(ops).some((op) => op !== 'keep') || plan.link.length > 0 || plan.moves.length > 0
  if (mutating && L.approved !== hash) return askApproval(H, L, hash, questions)
  persist(H, L)

  // 1. 親と phase を位相順に作る（目印があれば採る）。
  for (const it of items) if (ops[it.key] === 'create') ensureCreated(H, L, R, it)
  // 2. phase を結び、位相順に並べる。どちらも GitHub の今の並びを読んで決める。
  if (phases.length) {
    const now = planSubs(L, R, phases)
    if ((now.link.length || now.moves.length) && L.approved !== hash) return askApproval(H, L, hash, questions) // 承認の後に人が並びを変えた
    const parent = L.issues[PARENT].number
    for (const k of now.link) { R.link(parent, L.issues[k].id); L.issues[k].linked = true; persist(H, L) }
    const ids = R.subs(parent).map((x) => x.id)
    for (const m of orderMoves(ids, phases.map((it) => L.issues[it.key].id))) {
      R.order(parent, m.id, m.before_id !== undefined ? { before_id: m.before_id } : { after_id: m.after_id })
    }
    for (const it of phases) { L.issues[it.key].linked = true; L.issues[it.key].ordered = true }
    persist(H, L)
  }
  // 3. 本文を直す。直す前に今の本文を読み直す。採った Issue の本文が今の描画と違えば（記録が null）、ここで照らす。
  for (const it of items) {
    const rec = L.issues[it.key]
    const h = filledHash(L, it)
    if (!(ops[it.key] === 'update' || (ops[it.key] === 'create' && rec.body_hash !== h))) continue
    const remote = R.get(rec.number)
    rec.state = remote.state === 'closed' ? 'closed' : 'open'
    const j = judgeRecorded(it.key, rec, remote, h, L.dismissed)
    if (j.question) { questions.push(j.question); continue }
    if (j.op === 'update') R.update(rec.number, fillBody(it.body, numberOf))
    if (j.op !== 'keep') { rec.body_hash = h; persist(H, L) }
  }
  // 4. 完了の照合。問いが残れば needs_input。残らなければ、全ての Issue があり、本文が今の描画か受け流した描画と合い、
  //    GitHub の今の sub-issue に全ての phase が位相順に並ぶ。
  if (questions.length) return stop(H, L, 'needs_input', { reasons: ['受け流されていない問いがある'], questions })
  for (const it of items) {
    const rec = L.issues[it.key]
    const h = rec ? filledHash(L, it) : null
    if (!rec || h === null || (rec.body_hash !== h && !dismissedNow(L, it.key, h))) throw new Error(`完了の照合に合わない: ${it.key}（手順の誤り）`)
  }
  if (phases.length) {
    const ids = R.subs(L.issues[PARENT].number).map((x) => x.id)
    const want = phases.map((it) => L.issues[it.key].id)
    if (!want.every((id) => ids.includes(id)) || orderMoves(ids, want).length) throw new Error('完了の照合に合わない: sub-issue の結びか並び（手順の誤りか、同じ時に人が並びを変えた）')
  }
  L.synced = { ...versions }
  return stop(H, L, 'complete')
}

function askApproval(H, L, hash, questions) {
  const approve = { id: 'approve', text: `下書き out/issue/draft.json（指紋 ${hash}）を利用者が確かめて承認する`, ...ISSUE_NO.approve, hash }
  return stop(H, L, 'needs_input', { reasons: ['作る・本文を直す・結ぶ・並べ直す操作に承認が要る'], questions: [approve, ...questions] })
}

const dismissedNow = (L, key, h) => ['edited', 'closed'].some((kind) => L.dismissed[`${kind}:${key}`] && L.dismissed[`${kind}:${key}`].hash === h)

// 記録の無い Issue を作る。作る前に目印を探し、あれば採る（「再開」）。採った本文が今の描画と違えば、本文の記録を null（不明）にし、
// 第 3 段で人が直した本文と同じに照らす（LoomIssue.tla の Adopt）。
function ensureCreated(H, L, R, it) {
  const line = markerLine(L.marker, it.key)
  const phase = isPhaseKey(it.key)
  const subject = `create:${it.key}`
  H.record({ kind: 'start', stage: 'issue', subject, state: 'started' })
  let found = null
  if (phase) found = R.subs(L.issues[PARENT].number).find((x) => (x.body || '').includes(line)) || null
  if (!found) found = R.list(L.since).find((x) => (x.body || '').includes(line)) || null
  const body = fillBody(it.body, numberOfIn(L))
  if (body === null) throw new Error(`${it.key} の依存先の番号が無い（位相順の誤り）`)
  if (found) {
    const h = hashText(found.body || '')
    L.issues[it.key] = {
      number: found.number, id: found.id, body_hash: h === hashText(body) ? h : null,
      linked: !phase, ordered: !phase, state: found.state === 'closed' ? 'closed' : 'open',
    }
  } else {
    const x = R.create(it.title, body)
    L.issues[it.key] = { number: x.number, id: x.id, body_hash: hashText(body), linked: !phase, ordered: !phase, state: 'open' }
  }
  H.record({ kind: 'settle', stage: 'issue', subject, state: found ? 'adopted' : 'created', refs: [`issue:#${L.issues[it.key].number}`] })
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
    // 問いが残らなければ止まりを外す（goal と同じ）。外さないと呼ぶ側（loom の plan）が同じ needs_input を拾い続け、next に届かない。
    // 残れば、止まりの理由を承認から残りの問いへ替える（承認は済んだ）。
    if (!L.questions.length) L.stopped = null
    else if (L.stopped) L.stopped = { ...L.stopped, reasons: ['受け流されていない問いがある'] }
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
    if (!L.questions.length) L.stopped = null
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

// .agents/skills/issue の symlink 越しに流しても動くよう、実の path で比べる。
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(CLI_PATH)) runMain()
