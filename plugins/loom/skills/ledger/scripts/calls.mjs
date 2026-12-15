// 呼び出しの会計と担当の口の枠（ingest・claim・query・submit）、出来事、詰め合わせの線、書き込みの受け持ちの照合
// （references/api.md「pure」「出来事の形」「呼び出しの枠」）。領域の判断（段の名前・担当の取り方・受理）は hook で受け、ここに持たない。
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { findingsFile } from './board.mjs'
import { KIND, PART_METHOD, entryFor, readContract, readTodo, statusEntryOf, writeContractIn } from './contracts.mjs'
import { LedgerError, contentHash, makeStore, needFn } from './store.mjs'

export const MAX_ATTEMPTS = 2 // 同じ単位・担当・段の欠け（返らない・照合に落ちる）の上限
export const UNIT_MAX_BYTES = 500000 // 単位の本文のバイト数の既定の線（1M token の文脈）

export function addEvent(L, { stage, kind, text, ref = null, unit = null }) {
  const n = L.events.reduce((m, e) => { const x = /^E(\d+)$/.exec(e && e.id); return x ? Math.max(m, Number(x[1])) : m }, 0)
  const event = { id: `E${n + 1}`, cycle: L.cycle, stage, kind, text, ref, unit }
  L.events.push(event)
  return event
}

// 線: roleNames の役の context_tokens の最小 × 1/4 × 2 バイト（指示・出力・推論に 3/4、token あたり少ない側の 2 バイト）。どれも無ければ UNIT_MAX_BYTES。
export function lineOf(roles, roleNames) {
  if (!Array.isArray(roleNames)) throw new LedgerError('lineOf の roleNames が配列でない（必須）')
  const ns = roleNames.map((r) => roles && roles[r] && roles[r].context_tokens).filter((n) => Number.isFinite(n) && n > 0)
  return ns.length ? Math.floor((Math.min(...ns) / 4) * 2) : UNIT_MAX_BYTES
}
export function packUnitsTo(ids, bytesOf, max) {
  const out = []
  let cur = null
  for (const id of ids) {
    const n = bytesOf(id)
    if (cur && cur.bytes + n <= max) { cur.ids.push(id); cur.bytes += n; continue }
    cur = { ids: [id], bytes: n }
    out.push(cur)
  }
  return out.map((x) => x.ids)
}

// 起動の記録のうち、記録に無い波の起動と、model・effort・段が波の行と違う起動を { stage, label, text } で列挙する。
export function launchMismatches(P, agents) {
  const out = []
  for (const a of agents) {
    if (a.wave == null) continue
    const W = P.launched.find((x) => String(x.id) === String(a.wave))
    const row = W && (W.workers.find((w) => `${w.role}-${w.id}` === a.label) || W.workers.find((w) => w.role === a.role))
    if (!row) out.push({ stage: a.stage || P.step, label: a.label, text: `${a.label}（${a.model}/${a.effort}）: 起動の記録の波 ${a.wave} の行が、台帳の起動した波の記録に無い` })
    else if (row.model !== a.model || row.effort !== a.effort || (a.stage != null && row.stage !== a.stage)) out.push({ stage: row.stage, label: a.label, text: `${a.label}: 起動の記録（${a.stage}/${a.model}/${a.effort}）が台帳の波 ${a.wave} の行（${row.stage}/${row.model}/${row.effort}）と違う` })
  }
  return out
}
export function unwrap(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v
  return Object.hasOwn(v, 'result') && typeof v.summary === 'string' && typeof v.agentCount === 'number' ? v.result : v
}
// claim の行の解決と照合: 開いた呼び出しか、波は今の波・記録した次の波・前の波（old）のどれか、worker はその波の行か、got（model・effort・stage）は行の値か。
export function claimRow(P, { call, worker, wave, got }) {
  if (!P || !P.call_id) throw new LedgerError(`開いた呼び出しが無い（呼び出し ${call} は閉じた。worker を終える）`)
  if (call !== P.call_id) throw new LedgerError(`呼び出しが違う: 今は ${P.call_id}、受け取ったのは ${call}（前の呼び出しは閉じた。worker を終える）`)
  const launched = P.launched || []
  const at = String(P.wave_id) === wave ? 'current' : P.next && String(P.next.wave_id) === wave ? 'next' : launched.some((x) => String(x.id) === wave) ? 'old' : null
  if (!at) throw new LedgerError(`台帳に記録の無い波: ${wave}（この呼び出しの波は ${[...launched.map((x) => x.id), ...(P.next ? [P.next.wave_id] : [])].join('・')}）`)
  const rows = at === 'current' ? P.workers : at === 'next' ? P.next.workers : launched.find((x) => String(x.id) === wave).workers
  const w = rows.find((x) => x.id === worker)
  if (!w) throw new LedgerError(`波 ${wave} の行に無い worker: ${worker}`)
  const bad = Object.keys(got).filter((k) => got[k] !== w[k])
  if (bad.length) throw new LedgerError(`claim の行の値が台帳の波 ${wave} の記録と違う: ${bad.map((k) => `--${k} ${got[k]}（記録は ${w[k]}）`).join('・')}`)
  return { at, w }
}
export const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
export function submitCmd(stateDir, call, w, cliPath) {
  if (typeof cliPath !== 'string' || !cliPath) throw new LedgerError('submitCmd の cliPath が無い（必須）')
  return [process.execPath, cliPath, 'submit', '--state', stateDir, '--call', call, '--worker', w.id].map(sq).join(' ')
}

export function recordCall(L, P, res, failed) {
  const ag = res && Array.isArray(res.agents) ? res.agents : []
  for (const a of ag) L.agents.push({ call_id: P.call_id, cycle: L.cycle, stage: a.stage ?? P.step, wave: a.wave ?? null, role: a.role, label: a.label, model: a.model, effort: a.effort, ok: !!a.ok })
  for (const x of launchMismatches(P, ag)) addEvent(L, { stage: x.stage, kind: 'launch_mismatch', text: x.text, ref: x.label })
  const tokens = res && typeof res.tokens === 'number' && Number.isFinite(res.tokens) ? res.tokens : null
  const launched = P.launched || []
  L.calls.push({ call_id: P.call_id, cycle: L.cycle, step: launched.length ? launched[0].step : P.step, stages: launched.map((x) => x.step), waves: launched.length, agents: ag.length, failed: ag.filter((a) => !a.ok).length, submits: (P.prev_submits || 0) + (P.submits || 0), tokens, tokens_note: tokens == null ? '消費量を run の中で読めない経路（runner など）' : 'この呼び出しの budget.spent() の差' })
  L.fail_streak = failed ? L.fail_streak + 1 : 0
  for (const a of ag) if (!a.ok && !(P.reported || []).includes(`${a.wave}|${a.label}`)) addEvent(L, { stage: a.stage || P.step, kind: 'agent_missing', text: `${a.label}（${a.model}/${a.effort}）が返らなかったか不正な出力だった`, ref: a.label })
}
export function closeCall(L, closeWave, info = {}) {
  needFn(closeWave, 'closeCall の closeWave')(L, info)
  L.pending = null
}
// 開いたままの呼び出しを、結果を取り込まずに閉じる（段の流れの restart）。呼び出しの id を記録に残すので、
// 次の呼び出しに同じ id を振らず、遅れて届いた結果を ingest が拒む。閉じた呼び出しの id を返す（開いていなければ null）。
export function dropCall(L, closeWave) {
  const P = L.pending
  if (!P) return null
  needFn(closeWave, 'dropCall の closeWave')(L, {})
  const launched = P.launched || []
  L.calls.push({ call_id: P.call_id, cycle: L.cycle, step: P.step, stages: launched.map((x) => x.step), waves: launched.length, agents: 0, failed: 0, submits: (P.prev_submits || 0) + (P.submits || 0), tokens: null, tokens_note: 'restart で結果を取り込まずに閉じた' })
  addEvent(L, { stage: 'restart', kind: 'call_dropped', text: `restart で呼び出し ${P.call_id} を結果を取り込まずに閉じた`, ref: P.call_id })
  L.pending = null
  return P.call_id
}

// 進みの種類: progressOf(step) が返す 'always'・'claims'・'submits'・'accepted'。
function progressKind(P, progressOf) {
  const k = needFn(progressOf, 'progressOf')(P.step)
  if (!['always', 'claims', 'submits', 'accepted'].includes(k)) throw new LedgerError(`progressOf が知らない進みの種類を返した: ${k}`)
  return k
}
export function waveProgress(P, progressOf) {
  const k = progressKind(P, progressOf)
  if (k === 'always') return true
  if (k === 'claims') return !!P.claims || !!P.accepted
  if (k === 'submits') return !!P.submits
  return !!P.accepted
}
// 進みの無い呼び出しか（環境の失敗に数える）。'accepted' は全ての役が欠けて受理が 0 のときだけ。
export function noProgress(P, agents, progressOf) {
  const k = progressKind(P, progressOf)
  if (k === 'always') return false
  if (k === 'claims') return !P.claims && !P.accepted
  if (k === 'submits') return !P.submits
  return !P.accepted && agents.length > 0 && agents.every((a) => !a.ok)
}

// 書き込みの受け持ちの照合（repo のファイルだけを見る）。
const fileHash = (p) => (existsSync(p) ? contentHash(readFileSync(p)) : null)
export function hashFiles(files) {
  return Object.fromEntries(files.map((f) => { const p = path.resolve(f); return [p, fileHash(p)] }))
}
// before の後に変わったファイルのうち、許す集合（絶対 path の Set）の外のもの。
export function outsideChanges(before, allowed) {
  return Object.keys(before).filter((f) => before[f] !== fileHash(f) && !allowed.has(f))
}
// before で照らしていなかったファイルで、startedMs 以後に書かれたもの（mtime による近似）。
export function freshFile(before, startedMs, file) {
  const f = path.resolve(file)
  if (Object.hasOwn(before, f) || !existsSync(f)) return false
  return statSync(f).mtimeMs >= startedMs
}
// Workflow source の置き場: 未公開の間は呼ぶ core（metaUrl）の隣、公開した後は plugin の workflows/。先に見つかった方を返す。
export function workflowSource(file, metaUrl) {
  const candidates = [file, `../../../workflows/${file}`].map((p) => fileURLToPath(new URL(p, metaUrl)))
  const found = candidates.find((p) => existsSync(p))
  if (!found) throw new LedgerError(`Workflow source ${file} が見つからない: ${candidates.join(', ')}`)
  return found
}

// ---------------- 呼び出しの枠（S は store の操作） ----------------

export function pendingWorker(P, argv) {
  if (!P) throw new LedgerError(`開いた呼び出しが無い（呼び出し ${argv.call} は閉じた。worker を終える）`)
  if (argv.call !== P.call_id) throw new LedgerError(`呼び出しが違う: 今は ${P.call_id}、受け取ったのは ${argv.call}（前の呼び出しは閉じた。worker を終える）`)
  const w = (P.workers || []).find((x) => x.id === argv.worker)
  if (!w) throw new LedgerError(`この呼び出しの workers に無い worker: ${argv.worker}`)
  return w
}
const needArgv = (argv, keys) => {
  if (!argv || typeof argv !== 'object') throw new LedgerError('argv が object でない')
  for (const k of keys) if (typeof argv[k] !== 'string' || !argv[k]) throw new LedgerError(`argv.${k} が無い`)
}

// 返り値から読むのは起動の記録（agents）と tokens だけ（役の出力は submit で台帳に入っている）。
export function ingest(S, { call, resultFile }, hooks) {
  const { validate, progressOf, promote, closeWave, derive } = hooks || {}
  needFn(promote, 'ingest の promote')
  needFn(closeWave, 'ingest の closeWave')
  needFn(progressOf, 'ingest の progressOf')
  return S.withLock(() => {
    const L = S.load(validate)
    const P = L.pending
    if (!P || P.call_id !== call) throw new LedgerError(`閉じる呼び出しが違うか、既に閉じている: 開いているのは ${P ? P.call_id : '無し'}、受け取ったのは ${call}`)
    let raw
    try { raw = JSON.parse(readFileSync(resultFile, 'utf8')) } catch (e) { throw new LedgerError(`呼び出しの結果のファイルを読めない: ${resultFile}（${e.message}）`) }
    const res = unwrap(raw)
    const r = res && typeof res === 'object' ? res : {}
    const ag = Array.isArray(r.agents) ? r.agents : []
    // 記録した次の波が起動された（起動の記録にその波がある）なら、スキルがその波を今の波にしてから締める。
    if (P.next && ag.some((a) => a.wave != null && String(a.wave) === String(P.next.wave_id))) promote(L, P)
    const cur = ag.filter((a) => a.wave == null || String(a.wave) === String(P.wave_id))
    const waveFailed = noProgress(P, cur, progressOf)
    recordCall(L, P, r, !P.progressed && waveFailed)
    L.hints_read.push(...(P.hints || []))
    closeCall(L, closeWave, { env: waveFailed, lost: cur.some((a) => !a.ok) })
    S.save(L, { derive })
    return L
  })
}
export function claim(S, argv, hooks) {
  const { validate, take } = hooks || {}
  needFn(take, 'claim の take')
  needArgv(argv, ['call', 'worker', 'wave', 'model', 'effort', 'stage'])
  return S.withLock(() => {
    const L = S.load(validate)
    const P = L.pending
    const row = claimRow(P, { call: argv.call, worker: argv.worker, wave: argv.wave, got: { model: argv.model, effort: argv.effort, stage: argv.stage } })
    const out = take(L, P, row)
    S.save(L)
    return out
  })
}
export function query(S, argv, hooks) {
  const { validate, inputs } = hooks || {}
  needFn(inputs, 'query の inputs')
  needArgv(argv, ['call', 'worker'])
  const L = S.load(validate)
  const row = pendingWorker(L.pending, argv)
  return inputs(L, L.pending, row, argv)
}
export function submit(S, argv, hooks) {
  const { validate, accept } = hooks || {}
  needFn(accept, 'submit の accept')
  needArgv(argv, ['call', 'worker', 'task'])
  return S.withLock(() => {
    const L = S.load(validate)
    const P = L.pending
    const row = pendingWorker(P, argv)
    const f = S.resultPath(P.call_id, row.id, argv.task)
    let result = null
    try { result = JSON.parse(readFileSync(f, 'utf8')) } catch { result = null }
    const out = accept(L, P, row, result)
    S.save(L)
    return out
  })
}

// ---------------- 段の流れの記録（references/api.md「指摘の記録を書く口」「check の骨組み」） ----------------

// 今の run の LOOM_RUN.calls から、段に結んだ store の段の呼び出しの項を引く。driver が頼んでいない記録を書かせない。
function stagedCall(S, call) {
  if (S.stage === undefined) throw new LedgerError('段の記録は段に結んだ手がかりだけが書ける')
  const todo = readTodo(S.state)
  if (!todo) throw new LedgerError('todo が無いので指摘の記録を書かない')
  const run = readContract(S.state, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
  if (!run) throw new LedgerError(`run ${todo.run} の LOOM_RUN が無いので指摘の記録を書かない`)
  const c = run.calls.find((x) => x.id === call)
  if (!c) throw new LedgerError(`呼び出し ${call} が run ${todo.run} の LOOM_RUN.calls に無い`)
  if (c.stage !== S.stage) throw new LedgerError(`呼び出し ${call} は段 ${c.stage} の項で、手がかりの段 ${S.stage} のものでない`)
  if (!Object.hasOwn(PART_METHOD, c.part)) throw new LedgerError(`呼び出し ${call} の部分 ${c.part} は記録を書く部分でない`)
  return { todo, c }
}

// 欄は呼び出しの項と今の todo から導き、書き手に渡させない。
export function writeFindingsIn(S, { call, method, findings } = {}) {
  const { todo, c } = stagedCall(S, call)
  if (method !== PART_METHOD[c.part]) throw new LedgerError(`呼び出し ${call} の部分 ${c.part} の記録の method は ${PART_METHOD[c.part]}: ${method}`)
  if (!Array.isArray(findings)) throw new LedgerError('findings が配列でない')
  const data = {
    schema: 1, run: todo.run, entry: c.entry, round: c.round, hand: c.hand, check: c.check, method, call,
    findings: findings.map((f, i) => ({ ...f, id: `F${i + 1}` })),
  }
  writeContractIn(S, findingsFile(data), data)
}

// 機械検査の部分の骨組み。照合を全て済ませてから compute(呼び出しの項) を 1 回呼び、返った指摘の配列を記録に書き、
// 持ち主の status が在ればその loom_call を呼び出しの id にする。持ち主は metaUrl から導く（INV-2）。
export function runStagedCheck(metaUrl, stateDir, { stage, call } = {}, compute) {
  needFn(compute, 'runStagedCheck の compute')
  const S = makeStore(metaUrl, stateDir, stage === undefined ? {} : { stage })
  const { todo, c } = stagedCall(S, call)
  if (PART_METHOD[c.part] !== 'machine') throw new LedgerError(`呼び出し ${call} の部分 ${c.part} は機械検査でない`)
  // 持ち主がこの check の書き手でなければ、検査を流す前に登録簿の名前の照合で拒む。
  entryFor(S.owner, findingsFile({ run: todo.run, entry: c.entry, round: c.round, hand: c.hand, check: c.check }))
  const findings = compute(c)
  writeFindingsIn(S, { call, method: 'machine', findings })
  // 記録の後に書く。driver は機械の部分の終わりを記録で決めるので、status を先に書いて落ちても、同じ呼び出しを check で返し直せる。
  const e = statusEntryOf(S.owner)
  if (e) {
    const F = makeStore(metaUrl, stateDir)
    F.withLock(() => {
      const st = readContract(F.state, e.kind)
      if (st) writeContractIn(F, e.file, { ...st, loom_call: call })
    })
  }
  return { call, check: c.check, findings: findings.length }
}
