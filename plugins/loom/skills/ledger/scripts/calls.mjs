// 呼び出しの会計と担当の口の枠（ingest・claim・query・submit）、出来事、詰め合わせの線、書き込みの受け持ちの照合
// （references/api.md「pure」「出来事の形」「呼び出しの枠」）。領域の判断（段の名前・担当の取り方・受理）は hook で受け、ここに持たない。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LedgerError, contentHash, needFn } from './store.mjs'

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

// 入力のファイルの本文と指紋（本文のバイト列の sha256 の 16 進）を同じバイト列から得る。読めなければ投げる。
export function snapshotFile(file) {
  const bytes = readFileSync(file)
  return { text: bytes.toString('utf8'), sha: createHash('sha256').update(bytes).digest('hex') }
}
// 受け付けた入力（{ [key]: { path, sha } | null }）を読み直し、本文（texts）・指紋の変わった入力（changes）・読めない入力（missing）に分ける。
// goal の照合の読み直しと、確定した goal の引用元の変化の開示（loom）は、この比べだけを使う。
export function readInputs(inputs) {
  const texts = {}
  const changes = []
  const missing = []
  for (const [key, tracked] of Object.entries(inputs || {})) {
    if (!tracked) continue
    let snap
    try { snap = snapshotFile(tracked.path) } catch {
      missing.push({ key, path: tracked.path })
      continue
    }
    texts[key] = snap.text
    if (snap.sha !== tracked.sha) changes.push({ key, path: tracked.path, old_sha: tracked.sha, new_sha: snap.sha })
  }
  return { texts, changes, missing }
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

// 枠の行（references/api.md「run の記録」の呼び出しの枠の表）。record は api.mjs の境界の記録の口で、束縛・試行・policy を持ち、
// 行を S.save の前に足す（止める失敗はここで投げ、台帳はその操作の前のまま）。record が無ければ記録しない。
const frameStage = (S, v) => (typeof v === 'string' && v ? v : S.owner)
const frameRecord = (record, P, rows, o) => { if (record) record(P.call_id, rows, o) }

// 枠が返り値から読むのは起動の記録（agents）と tokens だけ（役の出力は submit で台帳に入っている）。callId などほかの欄の照合は validateResult が持つ。
export function ingest(S, { call, resultFile }, hooks, record = null) {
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
    hooks.validateResult?.(P, r)
    const ag = Array.isArray(r.agents) ? r.agents : []
    // 記録した次の波が起動された（起動の記録にその波がある）なら、スキルがその波を今の波にしてから締める。
    if (P.next && ag.some((a) => a.wave != null && String(a.wave) === String(P.next.wave_id))) promote(L, P)
    const cur = ag.filter((a) => a.wave == null || String(a.wave) === String(P.wave_id))
    const waveFailed = noProgress(P, cur, progressOf)
    recordCall(L, P, r, !P.progressed && waveFailed)
    L.hints_read.push(...(P.hints || []))
    closeCall(L, closeWave, { env: waveFailed, lost: cur.some((a) => !a.ok) })
    frameRecord(record, P, [{ kind: 'settle', stage: frameStage(S, P.step), round: L.cycle, subject: 'call', state: 'closed', refs: [] }], { recover: true })
    S.save(L, { derive })
    return L
  })
}
export function claim(S, argv, hooks, record = null) {
  const { validate, take } = hooks || {}
  needFn(take, 'claim の take')
  needArgv(argv, ['call', 'worker', 'wave', 'model', 'effort', 'stage'])
  return S.withLock(() => {
    const L = S.load(validate)
    const P = L.pending
    const row = claimRow(P, { call: argv.call, worker: argv.worker, wave: argv.wave, got: { model: argv.model, effort: argv.effort, stage: argv.stage } })
    const out = take(L, P, row)
    // take は tasks の配列か、単数の task（goal）を返す。
    const tasks = out && Array.isArray(out.tasks) ? out.tasks : out && out.task && typeof out.task === 'object' && !Array.isArray(out.task) ? [out.task] : []
    frameRecord(record, P, tasks.filter((x) => x && typeof x.id === 'string' && x.id).map((x) => ({
      kind: 'start', stage: frameStage(S, argv.stage), round: L.cycle, subject: `${argv.worker}:${x.id}`, state: 'claimed', refs: typeof x.result_path === 'string' ? [x.result_path] : [],
    })))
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
export function submit(S, argv, hooks, record = null) {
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
    // 結果の無い提出は確定でも拒みでもない（担当は未確定のまま残る）。
    const ok = !!out && out.ok === true
    frameRecord(record, P, result === null ? [] : [{ kind: ok ? 'settle' : 'reject', stage: frameStage(S, P.step), round: L.cycle, subject: `${argv.worker}:${argv.task}`, state: ok ? 'accepted' : 'rejected', refs: [f] }])
    S.save(L)
    return out
  })
}

// 固定した argv を cwd で shell なしで流す。error か signal があれば終了コードを持たず（code: null）、終わり方（error.code、無ければ signal）を返す。
// NODE_TEST_CONTEXT は渡さない（継ぐと、入れ子の node --test が何も流さず 0 で終わる）。
export function runTest(argv, cwd, timeout) {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env
  const r = spawnSync(argv[0], argv.slice(1), { cwd, env, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 })
  const out = `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}${r.signal ? `\nsignal: ${r.signal}` : ''}`
  const end = r.error ? String(r.error.code || r.error.message) : r.signal
  return end ? { code: null, end, out, stdout: r.stdout || '' } : { code: r.status, end: null, out, stdout: r.stdout || '' }
}
