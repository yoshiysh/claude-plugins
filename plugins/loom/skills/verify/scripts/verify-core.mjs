// verify の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  LedgerError, MAX_ATTEMPTS, addEvent, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('verify-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, isStr, arr, canon, norm, E2E_SCHEMA, REPRO_SCHEMA, shapeProblems }`)()

export { MAX_ATTEMPTS, addEvent }

export const CHECK_TIMEOUT_MS = 1800000
export const MAX_FAIL_STREAK = 2
export const DEFAULT_CONFIG = { max_agents_total: 200 }

export const arr = (a) => (Array.isArray(a) ? a : [])

export function assertRepoRelative(repo, rel) {
  if (typeof rel !== 'string' || !rel.trim()) throw new LedgerError(`repo 相対パスが空: ${String(rel)}`)
  if (path.isAbsolute(rel)) throw new LedgerError(`repo 外の絶対パスは指定できない: ${rel}`)
  const abs = path.resolve(repo, rel)
  const r = path.relative(repo, abs)
  if (!r || r === '.' || r.startsWith('..') || path.isAbsolute(r)) {
    throw new LedgerError(`repo 外を指すパスは指定できない: ${rel}`)
  }
  return rel
}

// --check の引数（JSON 配列の argv）を検証する。shell なしで流すため配列かつ空でない文字列のみ受理。
export function parseCheckArgv(raw, idx = 0) {
  let parsed
  try { parsed = JSON.parse(raw) } catch (e) { throw new LedgerError(`--check は JSON 配列で指定する: ${e.message}`) }
  if (!Array.isArray(parsed) || !parsed.length || !parsed.every((x) => typeof x === 'string' && x.length > 0)) {
    throw new LedgerError(`--check は空でない文字列の配列である必要がある: ${raw}`)
  }
  return { id: `C${idx + 1}`, argv: parsed }
}

// 証拠パスを verify 置き場相対（evidence/...）へ正規化する。evidence_dir 外・.. 抜けは null。
export function normalizeEvidencePath(rawPath, evidenceDir) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null
  const trimmed = rawPath.trim()
  let rel
  if (path.isAbsolute(trimmed)) {
    const base = path.resolve(evidenceDir)
    const target = path.resolve(trimmed)
    const r = path.relative(base, target)
    if (!r || r === '.' || r.startsWith('..') || path.isAbsolute(r)) return null
    rel = path.join('evidence', r)
  } else {
    const norm = path.normalize(trimmed)
    const parts = norm.split(/[\\/]/)
    if (parts.includes('..') || norm === '.' || norm === '') return null
    rel = parts[0] === 'evidence' ? norm : path.join('evidence', norm)
  }
  const normalized = rel.split(path.sep).join('/')
  if (!normalized.startsWith('evidence/') || normalized === 'evidence/') return null
  return normalized
}

function validateEvidenceList(evidence, { required, evidenceDir, checkEvidence }) {
  const list = arr(evidence)
  const problems = []
  if (required && !list.length) {
    problems.push('証拠（evidence）が 1 件以上必要（後片付け後も残るファイルを示す）')
    return { problems, normalized: [] }
  }
  const normalized = []
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    if (!C.isStr(item.description)) problems.push(`evidence[${i}].description が空`)
    const rel = normalizeEvidencePath(item.path, evidenceDir)
    if (!rel) {
      problems.push(`evidence[${i}].path が evidence/ 配下の有効なパスでない: ${item.path}`)
      continue
    }
    const chk = checkEvidence(rel)
    if (!chk.ok) {
      problems.push(`証拠ファイルが残っていないか空（${rel}）: ${chk.why}`)
      continue
    }
    normalized.push({ path: rel, description: item.description.trim() })
  }
  return { problems, normalized }
}

export function newLedger({ mode = 'full', repo, checks = [], roles, config = {} }) {
  return {
    version: 1,
    rev: 0,
    cycle: 1,
    pending: null,
    calls: [],
    agents: [],
    events: [],
    fail_streak: 0,
    wave_seq: 0,
    hints_read: [],
    stopped: null,
    mode,
    repo,
    checks,
    impl_key: null,
    design_version: null,
    arch_file: null,
    units: [],
    all_owned: [],
    checks_run: null,
    e2e_run: null,
    e2e_tries: 0,
    repro_queue: [], // [{ id, claim, paths, evidence_level, claim_kind }]
    repro_results: {}, // finding_id -> { finding_id, verdict, evidence_level, command, summary, evidence }
    repro_tries: {}, // finding_id -> number
    env_tries: {}, // task_id -> number
    answers: [],
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
}

export function syncDesignInfo(L, design) {
  if (!design) {
    L.design_version = null
    L.arch_file = null
    L.units = []
    L.all_owned = []
    return
  }
  L.design_version = design.version
  L.arch_file = design.arch_file
  const allOwned = new Set()
  L.units = arr(design.units).map((u) => {
    for (const p of [...arr(u.paths), ...arr(u.tests), ...arr(u.test_uses)]) {
      allOwned.add(assertRepoRelative(L.repo, p))
    }
    return {
      id: u.id,
      kind: u.kind,
      title: u.title,
      responsibility: u.responsibility,
      paths: [...arr(u.paths)],
      tests: [...arr(u.tests)],
      file: u.file,
    }
  })
  L.all_owned = [...allOwned].sort()
}

// 振る舞い指摘（claim_kind === 'behavior' かつ evidence_level < 4）を再現キューへ追加する。
// 既出の ID でも、結果があって現在の impl_key と異なる場合、または claim が変わった場合だけ更新して再検証対象にする（未完了の試行上限は維持）。
export function addReproFindings(L, findings) {
  const byId = new Map(arr(L.repro_queue).map((f) => [f.id, f]))
  const added = []
  for (const f of arr(findings)) {
    if (!f || typeof f !== 'object' || !C.isStr(f.id)) continue
    if (f.claim_kind !== 'behavior') continue
    if (Number(f.evidence_level) >= 4) continue
    const claim = String(f.claim || '')
    const paths = arr(f.paths).filter((p) => typeof p === 'string')
    const level = Number(f.evidence_level) || 1
    const prev = byId.get(f.id)
    const prevRes = L.repro_results[f.id]
    if (prev) {
      const stale = (!!prevRes && prevRes.key !== L.impl_key) || prev.claim !== claim
      if (!stale) continue
      prev.claim = claim
      prev.paths = paths
      prev.evidence_level = level
      delete L.repro_results[f.id]
      L.repro_tries[f.id] = 0
      added.push(f.id)
      continue
    }
    const item = { id: f.id, claim, paths, evidence_level: level, claim_kind: 'behavior' }
    L.repro_queue.push(item)
    byId.set(f.id, item)
    added.push(f.id)
  }
  return added
}

export const checksPending = (L) => L.mode === 'full' && arr(L.checks).length > 0 && (!L.checks_run || L.checks_run.key !== L.impl_key)
export const checksFailed = (L) => L.mode === 'full' && arr(L.checks).length > 0 && !!(L.checks_run && L.checks_run.key === L.impl_key && !L.checks_run.passed)
export const e2ePending = (L) => L.mode === 'full' && !checksPending(L) && !checksFailed(L) && (!L.e2e_run || L.e2e_run.key !== L.impl_key)
export const reproTodo = (L) => arr(L.repro_queue).filter((f) => !L.repro_results[f.id] || L.repro_results[f.id].key !== L.impl_key)

export function submitE2e(L, rep, { evidenceDir, checkEvidence }) {
  const sp = C.shapeProblems(rep, C.E2E_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (!C.isStr(rep.summary)) p.push('summary が空')
  const needEvidence = rep.outcome === 'passed' || rep.outcome === 'failed'
  if (needEvidence && rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  const ev = validateEvidenceList(rep.evidence, { required: needEvidence, evidenceDir, checkEvidence })
  p.push(...ev.problems)
  if (p.length) return p

  L.e2e_run = {
    outcome: rep.outcome,
    key: L.impl_key,
    summary: rep.summary.trim(),
    evidence: ev.normalized,
  }
  L.e2e_tries = 0
  if (L.env_tries) delete L.env_tries.e2e
  if (rep.outcome === 'failed') {
    addEvent(L, { stage: 'e2e', kind: 'verify_failed', text: `通しの実行が失敗した: ${rep.summary.trim()}` })
  }
  return []
}

export function submitRepro(L, findingId, rep, { evidenceDir, checkEvidence }) {
  const target = arr(L.repro_queue).find((f) => f.id === findingId)
  if (!target) return [`再現キューに存在しない finding_id: ${findingId}`]
  const sp = C.shapeProblems(rep, C.REPRO_SCHEMA)
  if (sp.length) return sp
  const p = []
  if (rep.finding_id !== findingId) p.push(`finding_id が違う: ${rep.finding_id}`)
  if (!C.isStr(rep.summary)) p.push('summary が空')
  if (rep.verdict === 'reproduced') {
    if (![4, 5].includes(rep.evidence_level)) p.push(`reproduced の evidence_level は 4 または 5: ${rep.evidence_level}`)
    if (!C.isStr(rep.command)) p.push('reproduced には実行した command が必要')
    if (rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  } else {
    if (rep.evidence_level > 3) p.push(`${rep.verdict} の evidence_level は 3 以下: ${rep.evidence_level}`)
    if (rep.verdict === 'not_reproduced' && rep.cleanup_done !== true) p.push('cleanup_done が true でない（後片付けの完了が必須）')
  }
  const ev = validateEvidenceList(rep.evidence, { required: rep.verdict === 'reproduced', evidenceDir, checkEvidence })
  p.push(...ev.problems)
  if (p.length) return p

  L.repro_results[findingId] = {
    finding_id: findingId,
    key: L.impl_key,
    verdict: rep.verdict,
    evidence_level: rep.evidence_level,
    command: String(rep.command || ''),
    summary: rep.summary.trim(),
    evidence: ev.normalized,
  }
  L.repro_tries[findingId] = 0
  if (L.env_tries) delete L.env_tries[findingId]
  return []
}

export function questionsOf(L) {
  const qs = []
  if (e2ePending(L) && (L.e2e_tries || 0) >= MAX_ATTEMPTS) {
    qs.push({ id: 'attempts:e2e', text: '通しの実行が試行上限に達した。answer で補足して再開する' })
  }
  for (const f of reproTodo(L)) {
    if ((L.repro_tries[f.id] || 0) >= MAX_ATTEMPTS) {
      qs.push({ id: `attempts:${f.id}`, text: `指摘 ${f.id} の再現が試行上限に達した。answer で補足して再開する` })
    }
  }
  return qs
}

export function decide(L) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }

  const qs = questionsOf(L)
  if (qs.length) return { stop: 'needs_input', reasons: ['検証の試行上限への判断が要る'], questions: qs }

  if (checksPending(L)) return { step: 'checks' }
  if (checksFailed(L)) return { stop: 'complete', reasons: ['check が失敗したため通しの実行へ進まず完了した'] }
  if (e2ePending(L)) return { step: 'e2e' }
  if (reproTodo(L).length) return { step: 'repro' }
  return { stop: 'complete', reasons: ['検証が完了した'] }
}

export function statusOf(L) {
  const unseen = []
  if (checksPending(L)) unseen.push({ what: 'checks', why: 'check が未実行' })
  if (e2ePending(L)) unseen.push({ what: 'e2e', why: '通しの実行が未完了' })
  for (const f of reproTodo(L)) unseen.push({ what: f.id, why: '振る舞いの指摘が未再現' })

  const repro = arr(L.repro_queue)
    .map((f) => L.repro_results[f.id])
    .filter((r) => r && r.key === L.impl_key)
    .map(({ finding_id, verdict, evidence_level, command, summary, evidence }) => ({
      finding_id, verdict, evidence_level, command, summary, evidence,
    }))

  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: questionsOf(L),
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
    mode: L.mode,
    impl_key: L.impl_key,
    checks: L.checks_run
      ? { passed: L.checks_run.passed, key: L.checks_run.key, results: L.checks_run.results }
      : { passed: null, key: null, results: [] },
    e2e: L.e2e_run
      ? { outcome: L.e2e_run.outcome, key: L.e2e_run.key, summary: L.e2e_run.summary, evidence: L.e2e_run.evidence }
      : null,
    repro,
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (!['full', 'repro'].includes(L.mode)) p.push(`mode が full・repro でない: ${L.mode}`)
  if (!C.isStr(L.repo)) p.push('repo が空')
  for (const k of ['checks', 'units', 'all_owned', 'repro_queue', 'answers']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.repro_results)) p.push('repro_results が object でない')
  if (!isObj(L.roles) || !isObj(L.roles.runner)) p.push('roles に runner が無い')
  return p
}
