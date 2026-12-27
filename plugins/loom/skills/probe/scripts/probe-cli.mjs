// probe の CLI（references/design.md）。誰が呼んだかを知らず、問いの束を探索グラフで処理して out/probe/answer-<id>.json を書く。
// 台帳と契約ファイルは ledger の openLedger・readContract だけで読み書きする（INV-2・INV-3）。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, MAX_ATTEMPTS, addEvent, canon, openLedger, probeQueryKinds, readContract, runRepoOf, submitCmd } from '../../ledger/scripts/api.mjs'
import {
  C, DEFAULT_CONFIG, answerOf, checkConfirmResult, checkExamResult, decide, fallbackTextsFor, groupTargetKeys, isAcceptedHypothesis,
  ledgerProblems, needsConfirm, newLedger, packExamBatch, pendingConfirmIntents, rangeText, settleRound, sha, statusOf, verdictsProblems,
} from './probe-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const STATUS_FILE = 'status.json'
const NO_RESULT = '結果のファイルが無いか JSON でない'

const FLAGS = {
  init: ['state', 'bundle', 'query', 'roles', 'max-agents-total', 'run-repo'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task', 'from'],
  submit: ['state', 'call', 'worker', 'task'],
  config: ['state', 'max-agents-total'],
  hint: ['state', 'text'],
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
const posInt = (v, flag) => { if (!/^[1-9]\d*$/.test(String(v))) throw fail(`--${flag} は正の整数: ${v}`); return Number(v) }
const read = (f) => readFileSync(f, 'utf8')
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const validate = (L) => ledgerProblems(L)
const writeStatus = (H, L) => H.writeContract(STATUS_FILE, statusOf(L))
const persist = (H, L) => { H.save(L); writeStatus(H, L) }

function rolesOf(o) {
  const base = JSON.parse(read(path.join(HERE, 'roles.json')))
  if (o.roles === undefined) return base
  let over
  try { over = JSON.parse(read(o.roles)) } catch (e) { throw fail(`--roles を JSON として読めない: ${e.message}`) }
  if (!over || typeof over !== 'object' || Array.isArray(over)) throw fail('--roles は object である必要がある')
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (!Object.hasOwn(base, k)) throw fail(`--roles に知らない役: ${k}`)
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw fail(`--roles の役 ${k} が object でない`)
    out[k] = { ...base[k], ...v }
  }
  return out
}

// 意図ごとの閉集合の形を照らす（中身は問いが持つ）。
function checkVerdicts(q, where) {
  for (const it of q.intents) {
    const ps = verdictsProblems(it.verdicts)
    if (ps.length) throw fail(`${where} の意図 ${it.id} の verdicts が閉集合でない: ${ps.join(' / ')}`)
  }
  return q
}

// 問いの束を、ledger が挙げる問いの契約の種類の一覧（probeQueryKinds）の順に引いて読む（持ち主の名前は持たない）。
// 同じ file が複数の持ち主にあれば一覧の順で最初のものを読む。どの契約から読んだかは記録も分岐もしない。
function loadQuery(o) {
  if (o.bundle && o.query) throw fail('--bundle と --query はどちらか 1 つだけ指定する')
  if (o.bundle) {
    const file = `probe-query-${o.bundle}.json`
    const stateArg = need(o, 'state')
    let q = null
    for (const kind of probeQueryKinds()) {
      q = readContract(stateArg, KIND[kind], { file })
      if (q) break
    }
    if (!q) throw fail(`問いの束が見つからない: ${file}`)
    return checkVerdicts(q, file)
  }
  if (o.query) {
    const f = path.resolve(o.query)
    if (!existsSync(f)) throw fail(`--query のファイルが無い: ${f}`)
    let q
    try { q = JSON.parse(read(f)) } catch (e) { throw fail(`--query を JSON として読めない: ${e.message}`) }
    if (!q || typeof q !== 'object' || Array.isArray(q) || !C.isStr(q.bundle_id)) throw fail('--query に bundle_id が無い')
    if (!q.group || typeof q.group !== 'object' || Array.isArray(q.group)) throw fail('--query に group が無い')
    if (!Array.isArray(q.facts) || !Array.isArray(q.intents)) throw fail('--query に facts・intents の配列が無い')
    for (const it of q.intents) {
      if (!it || typeof it !== 'object' || !C.isStr(it.id) || !Array.isArray(it.verdicts) || !it.verify || typeof it.verify !== 'object') {
        throw fail('--query の intents 要素に必須欄（id・verdicts・verify）が無い')
      }
    }
    return checkVerdicts(q, '--query')
  }
  throw fail('--bundle か --query のどちらか 1 つが要る')
}

function readReadableFile(rf) {
  if (!rf || !C.isStr(rf.file) || !existsSync(rf.file)) return null
  try { return rangeText(read(rf.file), rf.start || 1, rf.end || Number.MAX_SAFE_INTEGER) } catch { return null }
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const runRepo = o['run-repo'] !== undefined ? runRepoOf(o['run-repo'], { flag: '--run-repo' }) : null
  const query = loadQuery(o)
  const roles = rolesOf(o)
  const config = {
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
  }
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = newLedger({ query, roles, config })
    const prev = H.loadOrNull(validate)
    if (prev) {
      if (prev.pending) throw fail('未回収の呼び出し（pending）が残っているため新しい束で初期化できない')
      H.bindRun({ repo: runRepo })
      L.calls = prev.calls
      L.agents = prev.agents
      L.events = prev.events
      L.wave_seq = prev.wave_seq
      L.cycle = prev.cycle + 1
      H.save(L)
    } else {
      H.init(L, { repo: runRepo })
    }
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'probe-cli.mjs')
    return { ok: true, state: path.resolve(stateArg), bundle_id: L.bundle_id, seeded: L.seeded, intents: L.intents.length }
  })
}

// ---------------- 波の組み立て ----------------
function stageRows(L, d, inCallRows = 0) {
  const left = Math.max(0, L.config.max_agents_total - (L.agents.length + inCallRows))
  if (left < 1) return []
  const roleMap = { plan: 'probe_planner', exam: 'probe_examiner', judge: 'probe_verifier' }
  const role = roleMap[d.step]
  const r = L.roles[role]
  return [{ id: 'W1', role, model: r.model, effort: r.effort, stage: d.step }]
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') {
      L.fail_streak = 0
      L.stopped = null
    }
    const d = decide(L)
    if (d.stop) {
      let answerFile = null
      if (d.stop === 'complete') {
        answerFile = `answer-${L.bundle_id}.json`
        H.writeContract(answerFile, answerOf(L))
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      persist(H, L)
      return { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}), ...(answerFile ? { answer_file: answerFile } : {}) }
    }
    const rows = stageRows(L, d)
    if (!rows.length) {
      L.stopped = { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }
      persist(H, L)
      return { stop: 'limit', reasons: L.stopped.reasons }
    }
    L.wave_seq += 1
    const callId = `C${L.calls.length + 1}`
    const cli = H.writeLauncher(CLI_PATH, 'probe-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    L.pending = {
      call_id: callId, step: d.step, mode: d.mode || null, wave_id: L.wave_seq, workers: rows,
      launched: [{ id: L.wave_seq, step: d.step, workers: rows }],
      next: null, taken: {}, done_tasks: {}, submitted: {},
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: [], args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    H.save(L)
    return { step: d.step, call_id: callId, args, estimate_agents: rows.length }
  })
}

// ---------------- ingest / closeWave ----------------
const progressOf = (step) => (step === 'exam' ? 'claims' : 'accepted')

function closeWave(L) {
  const P = L.pending
  if (!P) return
  if (P.step === 'exam') {
    let halved = false
    for (const [wid, taskIds] of Object.entries(P.taken || {})) {
      const done = new Set(P.done_tasks[wid] || [])
      const sub = new Set((P.submitted && P.submitted[wid]) || [])
      const batchSubmitted = taskIds.filter((id) => sub.has(id)).length
      const missing = taskIds.filter((id) => !done.has(id) && !sub.has(id))
      if (!missing.length) continue
      // 1 件も提出しなかった 2 件以上の束は試行に数えず手放し、次の束の上限を半分にする。
      if (batchSubmitted === 0 && taskIds.length >= 2) {
        L.bundle_cap = Math.max(1024, Math.floor((L.bundle_cap || L.base_cap) / 2))
        halved = true
        addEvent(L, { stage: 'exam', kind: 'bundle_halved', text: `束（${taskIds.length} 件）で提出が 0 件のため上限を ${L.bundle_cap} バイトへ半減` })
        continue
      }
      // 1 件の束で 0 提出のときだけ試行に数える（提出して拒まれた分は submit 側で加算済み）。
      if (batchSubmitted === 0 && taskIds.length === 1) {
        const it = L.intents.find((x) => x.id === missing[0])
        if (it && it.state === 'open') {
          it.tries += 1
          addEvent(L, { stage: 'exam', kind: 'missing_exam', text: `意図 ${it.id} が取ったまま提出されなかった`, ref: it.id })
          if (it.tries >= MAX_ATTEMPTS) { it.state = 'undecided'; it.reason = '取ったまま提出されず試行上限に達した' }
        }
      }
    }
    if (!halved && P.submits > 0) L.bundle_cap = L.base_cap
  } else if (P.step === 'judge') {
    for (const [wid, taskIds] of Object.entries(P.taken || {})) {
      const done = new Set(P.done_tasks[wid] || [])
      const sub = new Set((P.submitted && P.submitted[wid]) || [])
      for (const tid of taskIds) {
        if (done.has(tid) || sub.has(tid)) continue
        if (tid === 'group') {
          L.group_state.tries += 1
          if (L.group_state.tries >= MAX_ATTEMPTS) { L.group_state.state = 'undecided'; L.group_state.reason = '束ねが提出されず試行上限に達した' }
        } else {
          const it = L.intents.find((x) => x.id === tid)
          if (it && it.state === 'examined') {
            it.tries += 1
            if (it.tries >= MAX_ATTEMPTS) { it.state = 'undecided'; it.reason = '確認が提出されず試行上限に達した' }
          }
        }
      }
    }
  } else if (P.step === 'plan' && P.claims > 0 && P.submits === 0) {
    L.plan.attempts += 1
    addEvent(L, { stage: 'plan', kind: 'missing_plan', text: '計画役が提出しなかった' })
  }
  settleRound(L)
}

function promoteWave(L, P) {
  if (!P.next) return
  closeWave(L)
  P.progressed = P.progressed || P.submits > 0 || P.accepted > 0
  P.prev_submits = (P.prev_submits || 0) + (P.submits || 0)
  P.step = P.next.step
  P.mode = P.next.mode || null
  P.wave_id = P.next.wave_id
  P.workers = P.next.workers
  P.taken = {}
  P.done_tasks = {}
  P.submitted = {}
  P.claims = 0
  P.submits = 0
  P.accepted = 0
  P.launched.push({ id: P.wave_id, step: P.step, workers: P.workers })
  P.next = null
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  let rejected = []
  const L = H.ingest({ call: need(o, 'call'), resultFile: path.resolve(need(o, 'result')) }, {
    validate,
    progressOf,
    promote: promoteWave,
    closeWave: (X) => {
      rejected = X.events.slice(X.pending.events_at || 0).filter((e) => e.kind === 'rejected_output').map((e) => e.text)
      closeWave(X)
    },
  })
  writeStatus(H, L)
  return { ok: true, rejected }
}

// ---------------- claim ----------------
function nextWaveOrHalt(L, P) {
  if (Date.now() - (P.opened_at || 0) > C.LIMITS.timeoutMs - C.LIMITS.agentTimeoutMs) {
    return { halt: true, halt_kind: 'time', reason: '時間上限に近づいた' }
  }
  const d = decide(L)
  if (d.stop) return { halt: true, halt_kind: 'stop', reason: d.reasons[0] || d.stop }
  if (P.next && P.next.step === d.step && P.next.mode === (d.mode || null)) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const rows = stageRows(L, d, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数上限に達した' }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: d.step, mode: d.mode || null, workers: rows }
  return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
}

function cmdClaim(o) {
  const H = ledgerOf(o)
  return H.claim(o, {
    validate,
    take: (L, P, { at, w }) => {
      if (at === 'old') return { ok: true, done: true }
      if (at === 'next') promoteWave(L, P)
      const d = decide(L)
      if (d.stop || d.step !== P.step) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)

      if (P.step === 'plan') {
        if (done.has('plan')) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
        P.taken[w.id] = ['plan']
        P.claims += 1
        return { ok: true, tasks: [{ id: 'plan', kind: 'plan', result_path: H.resultPath(P.call_id, w.id, 'plan') }], submit_cmd: sc }
      }

      if (P.step === 'exam') {
        const batch = packExamBatch(L).filter((it) => !done.has(it.id))
        if (!batch.length) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
        P.taken[w.id] = batch.map((it) => it.id)
        P.claims += 1
        return {
          ok: true,
          tasks: batch.map((it) => ({ id: it.id, kind: 'exam', intent_kind: it.kind, result_path: H.resultPath(P.call_id, w.id, it.id) })),
          submit_cmd: sc,
        }
      }

      if (P.step === 'judge') {
        const pending = pendingConfirmIntents(L).filter((it) => !done.has(it.id))
        if (pending.length) {
          P.taken[w.id] = pending.map((it) => it.id)
          P.claims += 1
          return {
            ok: true,
            tasks: pending.map((it) => ({ id: it.id, kind: 'confirm', result_path: H.resultPath(P.call_id, w.id, it.id) })),
            submit_cmd: sc,
          }
        }
        if (L.group_cfg && L.group_cfg.enabled && L.group_state.state === 'pending' && !done.has('group')) {
          const keys = groupTargetKeys(L)
          if (keys.length) {
            P.taken[w.id] = ['group']
            P.claims += 1
            return { ok: true, tasks: [{ id: 'group', kind: 'group', result_path: H.resultPath(P.call_id, w.id, 'group') }], submit_cmd: sc }
          }
        }
        return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
      }
      return { ok: true, done: true }
    },
  })
}

// ---------------- query ----------------
// 単件とページで根拠・読める範囲を同じ経路から作る。
function taskQuery(L, P, factMap, taskId) {
  if (P.step === 'plan') {
    return { ok: true, inputs: { plan_guide: L.plan_guide || '', facts: L.facts, units: L.units, prior_intents: L.intents.map((i) => ({ id: i.id, basis: i.basis, state: i.state })) } }
  }
  if (P.step === 'exam') {
    const it = L.intents.find((x) => x.id === taskId)
    if (!it) throw fail(`存在しない意図の task: ${taskId}`)
    return {
      ok: true,
      inputs: {
        intent: { id: it.id, kind: it.kind, guide: it.guide, verdicts: it.verdicts, obligation: it.obligation },
        basis: it.basis.map((id) => factMap.get(id)).filter(Boolean),
        related: (it.related || []).map((id) => factMap.get(id)).filter(Boolean),
        omitted: it.omitted,
        omitted_ids: it.omitted_ids,
        same_location: it.same_location,
        readable_files: it.readable_files,
        units: L.units,
      },
    }
  }
  if (P.step === 'judge') {
    if (taskId === 'group') {
      const keys = groupTargetKeys(L)
      return {
        ok: true,
        inputs: {
          guide: L.group_cfg.guide,
          keys,
          facts: keys.map((id) => factMap.get(id)).filter(Boolean),
        },
      }
    }
    const it = L.intents.find((x) => x.id === taskId)
    if (!it) throw fail(`存在しない意図の task: ${taskId}`)
    return {
      ok: true,
      inputs: {
        confirm_guide: it.verify.confirm_guide || '',
        intent: { id: it.id, kind: it.kind, obligation: it.obligation },
        exam: it.exam,
        basis: it.basis.map((id) => factMap.get(id)).filter(Boolean),
        readable_files: it.readable_files,
      },
    }
  }
  throw fail(`query に対応していない段: ${P.step}`)
}

// 同じ手引きが続く間だけ、単位一覧と手引きを一度にまとめる。
// 1 件だけで目安を超える場合も切り捨てない。
const PAGE_BYTES = 12 * 1024
function queryPage(ids, from, get) {
  const start = posInt(from, '--from') - 1
  if (start >= ids.length) throw fail(`claim の担当数を超える --from: ${from}`)
  const page = { ok: true, items: [], next: null }
  for (let i = start; i < ids.length; i++) {
    const { units, ...item } = get(ids[i]).inputs
    if (!item.intent) throw fail('--from は exam と confirm の担当に使う')
    const guide = units ? item.intent.guide : item.confirm_guide
    if (i === start) {
      page.guide = guide
      if (units) page.units = units
    } else if (page.guide !== guide) break
    delete item.intent.guide
    delete item.confirm_guide
    page.items.push(item)
    page.next = i + 1 < ids.length ? i + 2 : null
    if (i > start && Buffer.byteLength(JSON.stringify(page)) > PAGE_BYTES) {
      page.items.pop()
      page.next = i + 1
      break
    }
  }
  return page
}

function cmdQuery(o) {
  const H = ledgerOf(o)
  if (o.from !== undefined && o.task !== undefined) throw fail('--task と --from はどちらか 1 つだけ指定する')
  return H.query(o, {
    validate,
    inputs: (L, P, w) => {
      const factMap = new Map(L.facts.map((f) => [f.id, f]))
      const get = (id) => taskQuery(L, P, factMap, id)
      return o.from === undefined ? get(need(o, 'task')) : queryPage(P.taken[w.id] || [], need(o, 'from'), get)
    },
  })
}

// ---------------- submit ----------------
function cmdSubmit(o) {
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  return H.submit({ call: need(o, 'call'), worker: need(o, 'worker'), task: taskId }, {
    validate,
    accept: (L, P, w, result) => {
      const taken = P.taken[w.id] || []
      const done = P.done_tasks[w.id] || (P.done_tasks[w.id] = [])
      if (!taken.includes(taskId) || done.includes(taskId)) throw fail(`取っていないか出し終えた担当の提出: ${taskId}`)
      P.submits += 1
      const sub = (P.submitted || (P.submitted = {}))[w.id] || (P.submitted[w.id] = [])
      if (!sub.includes(taskId)) sub.push(taskId)

      const reject = (problems, onDrop) => {
        addEvent(L, { stage: P.step, kind: 'rejected_output', text: problems.join(' / '), ref: taskId })
        const dropped = onDrop()
        if (dropped) done.push(taskId)
        return { ok: false, problems, dropped }
      }

      if (P.step === 'plan') {
        const known = new Set(L.facts.map((f) => f.id))
        const ps = result === null ? [NO_RESULT] : C.checkPlannedIntents(result, known)
        if (ps.length) {
          return reject(ps, () => { L.plan.attempts += 1; return L.plan.attempts >= MAX_ATTEMPTS })
        }
        L.plan.rounds += 1
        L.plan.attempts = 0
        const acceptedNow = L.intents.filter(isAcceptedHypothesis).length
        L.plan.open = { round: L.plan.rounds, accepted: acceptedNow }
        for (const raw of result.intents) {
          const id = `I-p-${L.intents.length + 1}`
          const lookAt = C.arr(raw.look_at).filter((x) => C.isStr(x))
          const lookHint = lookAt.length ? ` 見る対象: ${lookAt.join('、')}。` : ''
          L.intents.push({
            id, key: sha(canon([raw.basis, raw.hypothesis])).slice(0, 16), kind: 'hypothesis',
            guide: `仮説「${raw.hypothesis}」を根拠から確かめる。${lookHint}verdict は supported（仮説を支持し原因を確定）または refuted（仮説を退ける）。${L.prevention_guide ? ` supported のときは、結果に prevention を添える。${L.prevention_guide}` : ''}`,
            verdicts: ['supported', 'refuted'],
            verify: { mode: 'all', confirm_guide: '仮説と根拠を本文に照らして確かめ、agree・disagree・unverifiable で答える。' },
            basis: [...raw.basis], related: [], omitted: 0, omitted_ids: [], omitted_more: 0, same_location: [],
            obligation: null, prevention: !!L.prevention_guide,
            readable_files: L.units.map(({ id: uid, file, start, end }) => ({ id: uid, file, start, end })),
            state: 'open', tries: 0, reason: null, exam: null, confirm: null, round: L.plan.rounds,
          })
        }
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === 'exam') {
        const it = L.intents.find((x) => x.id === taskId)
        const ps = result === null ? [NO_RESULT] : checkExamResult(it, result, readReadableFile, fallbackTextsFor(L, it))
        if (ps.length) {
          return reject(ps, () => {
            it.tries += 1
            if (it.tries >= MAX_ATTEMPTS) { it.state = 'undecided'; it.reason = ps.join(' / '); return true }
            return false
          })
        }
        it.exam = result
        it.state = needsConfirm(it) ? 'examined' : 'closed'
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === 'judge') {
        if (taskId === 'group') {
          const keys = groupTargetKeys(L)
          const ps = result === null ? [NO_RESULT] : C.checkGroups(result, keys)
          if (ps.length) {
            return reject(ps, () => {
              L.group_state.tries += 1
              if (L.group_state.tries >= MAX_ATTEMPTS) { L.group_state.state = 'undecided'; L.group_state.reason = ps.join(' / '); return true }
              return false
            })
          }
          L.group_state.state = 'done'
          L.group_state.result = result
          done.push(taskId)
          P.accepted += 1
          return { ok: true, problems: [], dropped: false }
        }
        const it = L.intents.find((x) => x.id === taskId)
        if (result === null) {
          return reject([NO_RESULT], () => {
            it.tries += 1
            if (it.tries >= MAX_ATTEMPTS) { it.state = 'undecided'; it.reason = NO_RESULT; return true }
            return false
          })
        }
        const { problems, unverifiable } = checkConfirmResult(it, result, readReadableFile, fallbackTextsFor(L, it))
        if (problems.length) {
          return reject(problems, () => {
            it.tries += 1
            if (it.tries >= MAX_ATTEMPTS) { it.state = 'undecided'; it.reason = problems.join(' / '); return true }
            return false
          })
        }
        it.confirm = unverifiable ? { ...result, verdict: 'unverifiable', reason: `${result.reason}（引用が本文に逐語で無い）` } : result
        it.state = 'closed'
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      throw fail(`submit に対応していない段: ${P.step}`)
    },
  })
}

function cmdConfig(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    L.config.max_agents_total = posInt(need(o, 'max-agents-total'), 'max-agents-total')
    L.stopped = null
    addEvent(L, { stage: 'config', kind: 'config_updated', text: `max_agents_total=${L.config.max_agents_total}` })
    const ev = L.events.at(-1)
    persist(H, L)
    H.log({ kind: 'limit', decision: `config max_agents_total=${L.config.max_agents_total}`, pointers: [`id:${ev.id}`] })
    return { ok: true, config: L.config }
  })
}

function cmdHint(o) {
  return { ok: true, id: ledgerOf(o).addHint(need(o, 'text')) }
}

function cmdStatus(o) {
  const H = ledgerOf(o)
  return statusOf(H.load(validate))
}

const COMMANDS = { init: cmdInit, next: cmdNext, ingest: cmdIngest, claim: cmdClaim, query: cmdQuery, submit: cmdSubmit, config: cmdConfig, hint: cmdHint, status: cmdStatus }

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
  process.stdout.write(`${JSON.stringify(output, null, argv[0] === 'query' ? 0 : 2)}\n`)
  process.exitCode = code
}

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
