#!/usr/bin/env node
// loom router の CLI。mode の並び・差し戻しの当て方・受理の判定・起動数の合計・判断ログを担い、
// 契約ファイル（out/loom/status.json）を書き出す。成果物や各段の実行は下のスキルに委ねる。
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KIND, LedgerError, listContracts, numericMeasureProblems, openLedger, readAttached, readContract, runRepoOf } from '../../ledger/scripts/api.mjs'
import {
  AUDIT_FRAMES, AUDIT_LIMIT_KEYS, AUDIT_PHASES, ISSUE_REPO_RE, MODES,
  buildStatus, contractSig, cycleLimit, decide, newLedger, openHuman, planFromRoutes, reworkSummary, routesSig, sha16, skippedAudits, totalAgents, validateLedger,
} from './loom-core.mjs'
import { buildReport } from './loom-report.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

const MULTI = ['input', 'target', 'check']
const FLAGS = ['no-exec']
const KNOWN = {
  init: [
    'state', 'mode', 'repo', 'request', 'goal', 'decisions', 'spec', 'criteria', 'constraints',
    'input', 'target', 'check', 'audit-phases', 'max-cycles', 'max-agents-total', 'max-unit-rounds',
    'audit-max-cycles', 'audit-max-agents-total', 'no-exec', 'test', 'issue-repo', 'measure',
  ],
  next: ['state'],
  'mark-reworked': ['state', 'skill'],
  'mark-repro': ['state', 'phase', 'key'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-cycles', 'max-agents-total', 'max-unit-rounds', 'audit-phases', 'audit-max-cycles', 'audit-max-agents-total'],
  status: ['state'],
}

function parse(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { o._.push(a); continue }
    const k = a.slice(2)
    if (FLAGS.includes(k)) { o[k] = true; continue }
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new LedgerError(`--${k} に値が無い`)
    i++
    if (MULTI.includes(k)) (o[k] = o[k] || []).push(v)
    else o[k] = v
  }
  const known = KNOWN[o._[0]]
  if (known) for (const k of Object.keys(o)) if (k !== '_' && !known.includes(k)) throw new LedgerError(`${o._[0]} が受け付けない引数: --${k}`)
  return o
}

const need = (o, k) => { if (!o[k]) throw new LedgerError(`--${k} が要る`); return o[k] }
const LIMIT_KEYS = [['max-cycles', 'max_cycles'], ['max-agents-total', 'max_agents_total'], ['max-unit-rounds', 'max_unit_rounds']]

function parseLimits(o, keys) {
  const out = {}
  for (const [k, ck] of keys) {
    if (o[k] === undefined) continue
    if (!/^[1-9]\d*$/.test(o[k]) || !Number.isSafeInteger(Number(o[k]))) throw new LedgerError(`--${k} は正の整数: ${o[k]}`)
    out[ck] = Number(o[k])
  }
  return out
}

function auditPhasesOf(o) {
  if (o['audit-phases'] === undefined) return null
  const xs = String(o['audit-phases']).split(',').map((x) => x.trim()).filter(Boolean)
  const bad = xs.filter((x) => !AUDIT_PHASES.includes(x))
  if (!xs.length || bad.length) throw new LedgerError(`--audit-phases は ${AUDIT_PHASES.join('・')} をカンマで並べたもの（知らない段: ${bad.join(', ') || '空'}）`)
  return AUDIT_PHASES.filter((p) => xs.includes(p))
}

function parseArgv(raw, flag) {
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw new LedgerError(`${flag} は JSON 配列: ${raw}`) }
  if (!Array.isArray(parsed) || !parsed.length || parsed.some((x) => typeof x !== 'string' || !x)) {
    throw new LedgerError(`${flag} は空でない文字列の JSON 配列: ${raw}`)
  }
  return parsed
}
const parseChecks = (raws) => (raws || []).map((raw) => parseArgv(raw, '--check'))

function resolveExistingFile(p, label) {
  const abs = path.resolve(p)
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new LedgerError(`${label} が実在するファイルでない: ${p}`)
  return realpathSync(abs)
}

// issue は plan の子。plan でない run は out/issue/ を読まない（壊れたファイルや単体の run の止まりで create・update を止めない）。
function readSnapshot(stateDir, L) {
  const plan = !!(L && L.mode === 'plan')
  const auditList = listContracts(stateDir, KIND.AUDIT_STATUS)
  const audits = {}
  for (const { file, data } of auditList) {
    const m = /^status-([a-z0-9_-]+)\.json$/.exec(file)
    if (m) audits[m[1]] = data
  }
  return {
    goal: readContract(stateDir, KIND.GOAL),
    goalStatus: readContract(stateDir, KIND.GOAL_STATUS),
    triageStatus: readContract(stateDir, KIND.TRIAGE_STATUS),
    design: readContract(stateDir, KIND.DESIGN),
    designStatus: readContract(stateDir, KIND.DESIGN_STATUS),
    testStatus: readContract(stateDir, KIND.TEST_STATUS),
    implementStatus: readContract(stateDir, KIND.IMPLEMENT_STATUS),
    verifyStatus: readContract(stateDir, KIND.VERIFY_STATUS),
    experimentResults: readContract(stateDir, KIND.EXPERIMENT_RESULTS),
    probeStatus: readContract(stateDir, KIND.PROBE_STATUS),
    retroStatus: readContract(stateDir, KIND.RETRO_STATUS),
    retroRoutes: readContract(stateDir, KIND.RETRO_ROUTES),
    issue: plan ? readContract(stateDir, KIND.ISSUE) : null,
    issueStatus: plan ? readContract(stateDir, KIND.ISSUE_STATUS) : null,
    auditPhase: readContract(stateDir, KIND.AUDIT_PHASE),
    audits,
  }
}

function persist(H, L, snap, unverified = []) {
  H.save(L)
  H.writeContract('status.json', buildStatus(L, snap, unverified))
}

// nextCycle が偽なら周を進めない（実装の前の関門の差し戻し。#326）。
function enqueueRework(H, L, plan, snap, { nextCycle = true } = {}) {
  const queued = []
  for (const rw of plan.rework) {
    const rel = `rework-${L.cycle}-${rw.skill}.json`
    H.writeOwn(rel, JSON.stringify(rw.payload, null, 1))
    const file = H.ownPath(rel)
    queued.push({ skill: rw.skill, file, summary: reworkSummary({ rework: [rw] }), payload: rw.payload })
  }
  L.pending_rework = queued
  L.stale_sigs = {
    ...(L.stale_sigs || {}),
    verify: contractSig(snap.verifyStatus),
    impl_audit: contractSig(snap.audits && snap.audits.impl),
    ...(plan.rework.some((r) => r.skill === 'design') ? { design_audit: contractSig(snap.audits && snap.audits.design) } : {}),
  }
  L.repro_done = {}
  if (nextCycle) L.cycle += 1
}

// 数値の基準の測定の定義（#329）を verify の --measure の file として渡す。無ければ欄を足さない。
function measureArg(H, L) {
  if (!Array.isArray(L.measure) || !L.measure.length) return {}
  H.writeOwn('measure.json', JSON.stringify(L.measure))
  return { measure: H.ownPath('measure.json') }
}

function callHints(H, L, d, snap, stateDir) {
  const num = (s) => (s && Number.isInteger(s.agents_total) ? s.agents_total : 0)
  const remaining = Math.max(0, L.config.max_agents_total - totalAgents(snap))
  const capFor = (childUsed, explicitCap = null) => {
    const budgetCap = childUsed + remaining
    return explicitCap !== null ? Math.min(budgetCap, explicitCap) : budgetCap
  }
  if (d.skill === 'goal') {
    return {
      command: d.initialized ? 'next' : 'init',
      args: d.initialized ? {} : {
        repo: L.repo,
        request: L.sources.request,
        goal: L.sources.goal,
        ...(L.sources.decisions ? { decisions: L.sources.decisions } : {}),
        ...(L.sources.spec ? { spec: L.sources.spec } : {}),
        ...(L.sources.criteria ? { criteria: L.sources.criteria } : {}),
        ...(L.sources.constraints ? { constraints: L.sources.constraints } : {}),
        ...(L.targets.length ? { targets: L.targets } : {}),
        ...(L.inputs.length ? { contexts: L.inputs } : {}),
      },
    }
  }
  if (d.skill === 'audit') {
    const frame = AUDIT_FRAMES[d.phase]
    const lensRel = `lenses-${d.phase}.json`
    H.writeOwn(lensRel, JSON.stringify({ lenses: [frame.lens] }, null, 1))
    const lensesFile = H.ownPath(lensRel)
    let targets = L.targets
    // 設計の写し（design の references/design.md「設計の写し」）: 検査の対象は out/design/ の写しを、契約の指紋と照らしてから指す。
    if (d.phase === 'design' && snap.design) targets = snap.design.files.map((f) => readAttached(stateDir, KIND.DESIGN, f.name).path)
    else if (d.phase === 'impl' && snap.design) {
      targets = [...new Set(snap.design.units.flatMap((u) => [...u.paths, ...u.tests]).map((p) => path.resolve(L.repo, p)))]
    }
    const contexts = [...new Set([...L.inputs, ...(d.phase === 'design' && L.mode === 'update' ? L.targets : [])])].filter((p) => !targets.includes(p))
    const link = d.phase === 'design' && snap.design && snap.design.link_pattern ? snap.design.link_pattern : null
    const curFrameSig = sha16(JSON.stringify({ phase: d.phase, targets, contexts, lens: frame.lens, link, goal: snap.goal && snap.goal.version }))
    const samePhaseFrame = snap.auditPhase && snap.auditPhase.phase === d.phase && L.audit_frame_sigs && L.audit_frame_sigs[d.phase] === curFrameSig
    if (!L.audit_frame_sigs) L.audit_frame_sigs = {}
    L.audit_frame_sigs[d.phase] = curFrameSig
    const auditUsed = Math.max(0, ...Object.values(snap.audits || {}).map(num))
    const auditExplicit = L.audit_config && Number.isInteger(L.audit_config['max-agents-total']) ? L.audit_config['max-agents-total'] : null
    return {
      command: samePhaseFrame ? 'next' : (d.initialized ? 'reframe' : 'init'),
      pre_check: { skill: 'goal', command: 'next' },
      repo: L.repo,
      phase: d.phase,
      frame: frame.frame,
      lenses_file: lensesFile,
      targets,
      contexts,
      max_agents_total: capFor(auditUsed, auditExplicit),
      ...(link ? { link } : {}),
      ...(Object.keys(L.audit_config || {}).length ? { audit_config: L.audit_config } : {}),
    }
  }
  // 実験で決まる問い（#330）: design へ verify の結果を入れる。
  if (d.skill === 'design' && d.mode === 'experiment') return { command: 'experiment' }
  if (d.skill === 'design') {
    let baselineFile = null
    if (d.baseline && snap.audits && snap.audits.baseline) {
      const bRel = 'baseline-findings.json'
      H.writeOwn(bRel, JSON.stringify({
        phase: 'baseline',
        findings: snap.audits.baseline.findings,
        groups: snap.audits.baseline.groups,
        unseen: snap.audits.baseline.unseen,
      }, null, 1))
      baselineFile = H.ownPath(bRel)
    }
    return {
      command: d.initialized ? 'next' : 'init',
      pre_check: { skill: 'goal', command: 'next' },
      mode: L.mode === 'update' ? 'update' : 'create',
      repo: L.repo,
      inputs: L.inputs,
      ...(L.mode === 'update' ? { targets: L.targets } : {}),
      ...(baselineFile ? { baseline_file: baselineFile } : {}),
      max_unit_rounds: L.config.max_unit_rounds,
      max_agents_total: capFor(num(snap.designStatus)),
    }
  }
  if (d.skill === 'test' || d.skill === 'implement') {
    const used = d.skill === 'test' ? num(snap.testStatus) : num(snap.implementStatus)
    return {
      command: d.initialized ? 'next' : 'init',
      repo: L.repo,
      max_unit_rounds: L.config.max_unit_rounds,
      max_agents_total: capFor(used),
    }
  }
  if (d.skill === 'verify') {
    const vCap = capFor(num(snap.verifyStatus))
    if (d.mode === 'experiment') {
      return { command: d.initialized ? 'experiment' : 'init', mode: 'experiment', repo: L.repo, test: L.test, checks: L.checks, ...measureArg(H, L), max_agents_total: vCap }
    }
    if (d.mode === 'symptom') {
      return { command: d.initialized ? 'symptom' : 'init', mode: 'symptom', repo: L.repo, test: L.test, checks: L.checks, ...measureArg(H, L), max_agents_total: vCap }
    }
    if (d.mode === 'before') {
      return { command: d.initialized ? 'before' : 'init', mode: 'before', repo: L.repo, test: L.test, checks: L.checks, ...measureArg(H, L), max_agents_total: vCap }
    }
    if (d.mode === 'repro') {
      return {
        command: d.initialized ? 'repro' : 'init',
        mode: 'repro',
        phase: d.phase,
        repo: L.repo,
        repro_key: d.repro_key,
        max_agents_total: vCap,
      }
    }
    return {
      command: d.initialized ? 'full' : 'init',
      mode: 'full',
      repo: L.repo,
      checks: L.checks,
      ...(L.test ? { test: L.test } : {}),
      ...measureArg(H, L),
      max_agents_total: vCap,
    }
  }
  if (d.skill === 'issue') {
    // issue は役を持たないので起動数の上限を渡さない。goal の前置きは audit・design と同じ（引用元の鮮度）。
    return {
      command: d.initialized ? 'next' : 'init',
      pre_check: { skill: 'goal', command: 'next' },
      repo: L.issue_repo,
    }
  }
  if (d.skill === 'retro') {
    let unitsFile = null
    if (snap.design) {
      const rel = 'retro-units.json'
      H.writeOwn(rel, JSON.stringify(snap.design.units, null, 1))
      unitsFile = H.ownPath(rel)
    }
    return {
      command: d.initialized ? 'next' : 'init',
      gate: d.gate,
      ...(unitsFile ? { units_file: unitsFile } : {}),
    }
  }
  return {}
}

function cmdInit(o) {
  const stateDir = need(o, 'state')
  const mode = need(o, 'mode')
  if (!MODES.includes(mode)) throw new LedgerError(`--mode は ${MODES.join('・')} のどれか: ${mode}`)
  const repo = runRepoOf(need(o, 'repo'), { flag: '--repo' })
  const request = resolveExistingFile(need(o, 'request'), '--request')
  const goal = resolveExistingFile(need(o, 'goal'), '--goal')
  const decisions = o.decisions ? resolveExistingFile(o.decisions, '--decisions') : null
  const spec = o.spec ? resolveExistingFile(o.spec, '--spec') : null
  const criteria = o.criteria ? resolveExistingFile(o.criteria, '--criteria') : null
  const constraints = o.constraints ? resolveExistingFile(o.constraints, '--constraints') : null
  const inputs = (o.input || []).map((p) => resolveExistingFile(p, '--input'))
  const targets = (o.target || []).map((p) => resolveExistingFile(p, '--target'))
  if ((mode === 'update' || mode === 'review') && !targets.length) throw new LedgerError(`mode ${mode} には --target が 1 件以上要る`)
  const checks = parseChecks(o.check)
  const test = o.test === undefined ? null : parseArgv(o.test, '--test')
  const config = parseLimits(o, LIMIT_KEYS)
  const auditConfig = parseLimits(o, AUDIT_LIMIT_KEYS)
  const auditPhases = auditPhasesOf(o)
  const executable = !o['no-exec']
  // 数値の基準の測定の定義（#329）。中身は verify が goal の基準と照らす。loom は形と、goal の基準との過不足の検査（numeric_without_measure）だけ持つ。
  let measure = []
  if (o.measure !== undefined) {
    if (mode === 'plan') throw new LedgerError('mode plan は --measure を受けない（測定は phase ごとの create・update の run で行う）')
    const mf = resolveExistingFile(o.measure, '--measure')
    try { measure = JSON.parse(readFileSync(mf, 'utf8')) } catch (e) { throw new LedgerError(`--measure を JSON として読めない: ${e.message}`) }
    const mp = numericMeasureProblems(measure)
    if (mp.length) throw new LedgerError(`--measure が誤り: ${mp.join(' / ')}`)
  }
  // plan は計画だけを成果物にする（実装・検証をしない）ので、check・テストの argv と --no-exec を受けず、Issue を作る repo を要る。
  let issueRepo = null
  if (mode === 'plan') {
    const bad = [['check', checks.length], ['test', test], ['no-exec', o['no-exec']]].filter(([, v]) => v).map(([k]) => `--${k}`)
    if (bad.length) throw new LedgerError(`mode plan は ${bad.join('・')} を受けない（実装と検証は phase ごとの create・update の run で行う）`)
    issueRepo = need(o, 'issue-repo')
    if (!ISSUE_REPO_RE.test(issueRepo)) throw new LedgerError(`--issue-repo は owner/name の形: ${issueRepo}`)
  } else if (o['issue-repo'] !== undefined) throw new LedgerError(`--issue-repo は mode plan だけが受ける（mode ${mode}）`)

  // テストの argv か測定の argv があれば verify が repo を写すので、stateDir が repo の中なら拒む（写しが自分を写す）。
  const H = openLedger(import.meta.url, stateDir, { outsideOf: test || measure.length ? repo : null })
  return H.withLock(() => {
    const L = newLedger({ mode, repo, request, goal, decisions, spec, criteria, constraints, inputs, targets, checks, test, config, auditConfig, auditPhases, executable, issueRepo, measure })
    // 受付の行・束縛・参照は H.init が台帳より先に書き、after の後に status と初期化の手の行を書く（途中の失敗の片付けも H.init）。
    H.init(L, {
      repo,
      after: () => { H.decide(L, { kind: 'mode', decision: `mode=${mode} を選んだ`, pointers: [`path:${request}`, `path:${goal}`] }) },
      status: { file: 'status.json', data: (x) => buildStatus(x, readSnapshot(stateDir, x)) },
    })
    return { ok: true, mode, cycle: L.cycle, cycle_limit: cycleLimit(L), skipped_audits: skippedAudits(L) }
  })
}

// ---------------- run の記録（ledger の references/api.md「run の記録」） ----------------

// 台帳の読み込み: 読めない・JSON でない台帳は境界が停止の行を足して ledger_load で投げる（H.guard が blocked にする）。
// 中身の照合（validateLedger）の失敗は今のまま投げる。
function loadLedger(H) {
  const L = H.load(() => [])
  const p = validateLedger(L)
  if (p.length) throw new LedgerError(`台帳の形式が合わない: ${H.ownPath('ledger.json')}（${p.join(' / ')}）。新しい stateDir で init からやり直す`)
  return L
}
const peerOf = (u) => (u.subject.startsWith('call:retro:') ? 'retro' : null)
// 手の同一性: 同じ前半の手が未確定ならその subject、無ければ settle 済みの数 + 1 の番号。
function callSubject(H, d) {
  const base = `call:${d.skill}:${d.phase || '-'}:${d.mode || '-'}#`
  const open = H.unsettled().find((u) => u.subject.startsWith(base))
  if (open) return open.subject
  const rows = H.runOf('loom').rows
  const settled = new Set(rows.filter((r) => r.kind === 'settle').map((r) => `${r.attempt}\n${r.subject}`))
  const n = rows.filter((r) => r.kind === 'start' && r.subject.startsWith(base) && settled.has(`${r.attempt}\n${r.subject}`)).length
  return `${base}${n + 1}`
}

function cmdNext(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  // 記録できない間は次の手に進まない（台帳も参照も書かずに blocked を返す）。
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    const snap = readSnapshot(stateDir, L)
    // 終わった run の後は判断し直す。終わりと同じ停止なら行を足さず、違えば最初の書き込みの前に同じ親の下へ新しい run を開く。
    const ended = b.ended ? { state: b.end_state, run_id: b.run_id, opened: false } : null
    if (!ended) H.settleOwn({ peerOf })
    return nextHand(H, L, snap, stateDir, ended)
  }))
}

function openAfterEnd(H, ended) {
  if (!ended || ended.opened) return
  H.continueRun()
  ended.opened = true
}

function nextHand(H, L, snap, stateDir, ended) {
  const rec = (row) => { openAfterEnd(H, ended); return H.record(row) }
  const save = (unverified) => { openAfterEnd(H, ended); persist(H, L, snap, unverified) }
  for (;;) {
    const d = decide(L, snap)
    if (d.action === 'mark_baseline_done') {
      L.baseline_done = true
      continue
    }
    if (d.action === 'baseline_goal_halt') {
      for (const f of d.findings) {
        const id = `baseline:${f.id}`
        if (!L.human.some((h) => h.id === id)) {
          L.human.push({ id, reason: '現状の検査で目標・方針の層の指摘が出た', text: f.claim })
        }
      }
      continue
    }
    // T が全て固定のファイルの単位の変異の生き残り（#327）を、baseline_goal_halt と同じ形で利用者への項目に積む。
    if (d.action === 'pin_mutants_halt' || d.action === 'symptom_halt' || d.action === 'numeric_halt') {
      for (const h of d.items) if (!L.human.some((x) => x.id === h.id)) L.human.push(h)
      continue
    }
    if (d.action === 'apply_routes') {
      const plan = planFromRoutes(d.routesDoc)
      L.retro_done[d.gate] = d.key
      L.applied_routes_sig = routesSig(d.routesDoc)
      L.stale_sigs = { ...(L.stale_sigs || {}), retro_status: contractSig(snap.retroStatus) }
      for (const n of plan.notes) if (!L.notes.includes(n)) L.notes.push(n)
      for (const h of plan.human) if (!L.human.some((x) => x.id === h.id)) L.human.push(h)
      // 実装の前の関門の差し戻しは周を使わない（差し戻されたスキルの max_unit_rounds で止まる）。
      if (plan.hasRework && d.gate === 'verify:before') enqueueRework(H, L, plan, snap, { nextCycle: false })
      else if (plan.hasRework) {
        if (L.cycle >= cycleLimit(L)) {
          const id = `cycles#${L.cycle}`
          const summary = reworkSummary(plan)
          // 上限で積んだやり直しは止めない出来事（停止の行は status の書き込みだけが書く）。
          rec({ kind: 'redo', stage: 'loom', round: L.cycle, subject: id, state: 'queued', refs: [id] })
          L.pending_redo = { id, plan, summary }
          if (!L.human.some((x) => x.id === id)) {
            L.human.push({ id, reason: `周の上限（${cycleLimit(L)}）に達した。続けるなら answer、打ち切るなら dismiss`, text: summary })
          }
        } else {
          enqueueRework(H, L, plan, snap)
        }
      }
      continue
    }
    if (d.action === 'stop') {
      const before = JSON.stringify(L.stopped)
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      L.report = buildReport(L, snap, { ...d, agents_total: totalAgents(snap) })
      const same = !!ended && !ended.opened && d.stop === ended.state
      // 終わった後の config・answer・dismiss が stopped を null にしたときだけ書き直す（終わった run に行は足されない）。
      if (!same) save(d.unverified || [])
      else if (before !== JSON.stringify(L.stopped)) persist(H, L, snap, d.unverified || [])
      return {
        ...(same ? { ended: true, run_id: ended.run_id } : {}),
        ok: true,
        stop: d.stop,
        reasons: d.reasons,
        ...(d.cause ? { cause: d.cause } : {}),
        ...(d.halted_skill ? { halted_skill: d.halted_skill } : {}),
        ...(d.questions ? { questions: d.questions } : {}),
        ...(d.routes ? { routes: d.routes } : {}),
        ...(d.human ? { human: d.human } : {}),
        ...(d.notes ? { notes: d.notes } : {}),
        ...(d.unverified ? { unverified: d.unverified } : {}),
        ...(d.issues ? { issues: d.issues, issue_repo: d.issue_repo } : {}),
        skipped_audits: skippedAudits(L),
        agents_total: totalAgents(snap),
        report: L.report,
      }
    }
    if (d.action === 'rework') {
      rec({ kind: 'rework', stage: d.skill, round: L.cycle, subject: `${d.skill}:${d.file}`, state: 'queued' })
      L.stopped = null
      save()
      return {
        ok: true,
        action: 'rework',
        skill: d.skill,
        file: d.file,
        summary: d.summary,
        cycle: L.cycle,
      }
    }
    // action === 'call'
    // 子を呼ぶ前に開始の行を足し、その試行を親の参照の今の試行にする（子はこの試行に結び付く）。
    const versions = { goal: snap.goal ? snap.goal.version : null, basis: null, target: null, check: null }
    // 終わった run の後は、手の番号を数える前に新しい run を開く（番号は run ごとに数える）。
    openAfterEnd(H, ended)
    const r = rec({ kind: 'start', stage: d.phase || d.skill, round: L.cycle, subject: callSubject(H, d), state: 'started', versions, refs: [`skill:${d.skill}`] })
    H.setAttempt(r.attempt)
    if (d.skill === 'goal' && d.recheck) L.goal_recheck = false
    L.stopped = null
    const hints = callHints(H, L, d, snap, stateDir)
    save()
    return {
      ok: true,
      action: 'call',
      skill: d.skill,
      ...(d.phase ? { phase: d.phase } : {}),
      ...(d.mode ? { mode: d.mode } : {}),
      cycle: L.cycle,
      ...hints,
    }
  }
}

function cmdMarkReworked(o) {
  const stateDir = need(o, 'state')
  const skill = need(o, 'skill')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => {
    const L = H.load(validateLedger)
    const idx = L.pending_rework.findIndex((r) => r.skill === skill)
    if (idx < 0) throw new LedgerError(`保留中の rework に ${skill} が無い`)
    L.pending_rework.splice(idx, 1)
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, skill, remaining: L.pending_rework.map((r) => r.skill) }
  })
}

function cmdMarkRepro(o) {
  const stateDir = need(o, 'state')
  const phase = need(o, 'phase')
  const key = need(o, 'key')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => {
    const L = H.load(validateLedger)
    L.repro_done[phase] = key
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, phase, key }
  })
}

function cmdAnswer(o) {
  const stateDir = need(o, 'state')
  const id = need(o, 'id')
  const text = need(o, 'text')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    H.ownRun()
    const L = loadLedger(H)
    const opened = openHuman(L)
    if (!opened.some((h) => h.id === id)) throw new LedgerError(`開いている項目に ${id} が無い`)
    L.answers.push({ id, text, dismiss: false })
    const snap = readSnapshot(stateDir, L)
    if (id.startsWith('cycles#') && L.pending_redo && L.pending_redo.id === id) {
      const plan = L.pending_redo.plan
      L.pending_redo = null
      enqueueRework(H, L, plan, snap)
    } else if (id.startsWith('baseline:') || id.startsWith('route:')) {
      L.goal_recheck = true
    }
    L.stopped = null
    H.decide(L, { kind: 'answer', decision: `answer ${id}: ${text}`, pointers: [`path:${L.sources.request}`] })
    persist(H, L, snap)
    return { ok: true, id, cycle: L.cycle, cycle_limit: cycleLimit(L) }
  }))
}

function cmdDismiss(o) {
  const stateDir = need(o, 'state')
  const id = need(o, 'id')
  const reason = need(o, 'reason')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    H.ownRun()
    const L = loadLedger(H)
    const opened = openHuman(L)
    if (!opened.some((h) => h.id === id)) throw new LedgerError(`開いている項目に ${id} が無い`)
    L.answers.push({ id, reason, dismiss: true })
    if (id.startsWith('cycles#') && L.pending_redo && L.pending_redo.id === id) {
      L.notes.push(`周の上限超過で保留したやり直しを打ち切った（${id}: ${reason}。対象: ${L.pending_redo.summary}）`)
      L.pending_redo = null
    }
    L.stopped = null
    H.decide(L, { kind: 'dismiss', decision: `dismiss ${id}: ${reason}`, pointers: [`path:${L.sources.request}`] })
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, id, cycle: L.cycle, cycle_limit: cycleLimit(L) }
  }))
}

function cmdConfig(o) {
  const stateDir = need(o, 'state')
  const limits = parseLimits(o, LIMIT_KEYS)
  const auditLimits = parseLimits(o, AUDIT_LIMIT_KEYS)
  const auditPhases = auditPhasesOf(o)
  if (!Object.keys(limits).length && !Object.keys(auditLimits).length && !auditPhases) {
    throw new LedgerError('変更する設定を 1 つ以上渡す')
  }
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    H.ownRun()
    const L = loadLedger(H)
    Object.assign(L.config, limits)
    Object.assign(L.audit_config, auditLimits)
    if (auditPhases) L.audit_phases = auditPhases
    L.stopped = null
    H.decide(L, { kind: 'limit', decision: `config を更新した`, pointers: [`path:${L.sources.request}`] })
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, config: L.config, audit_config: L.audit_config, audit_phases: L.audit_phases, cycle_limit: cycleLimit(L) }
  }))
}

function cmdStatus(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  const L = H.load(validateLedger)
  const snap = readSnapshot(stateDir, L)
  return { ok: true, ...buildStatus(L, snap), config: L.config, audit_config: L.audit_config, audit_phases: L.audit_phases, pending_rework: L.pending_rework.map((r) => r.skill) }
}

export function main(argv) {
  try {
    const o = parse(argv)
    const cmd = o._[0]
    const f = {
      init: cmdInit,
      next: cmdNext,
      'mark-reworked': cmdMarkReworked,
      'mark-repro': cmdMarkRepro,
      answer: cmdAnswer,
      dismiss: cmdDismiss,
      config: cmdConfig,
      status: cmdStatus,
    }[cmd]
    if (!f) throw new LedgerError(`使い方: loom-cli.mjs <init|next|mark-reworked|mark-repro|answer|dismiss|config|status> --state DIR ...（未知のコマンド: ${cmd}）`)
    return { code: 0, output: f(o) }
  } catch (e) {
    if (e instanceof LedgerError) {
      return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra && e.extra.problems ? { problems: e.extra.problems } : {}) } }
    }
    return { code: 1, output: { ok: false, error: String((e && e.stack) || e) } }
  }
}

export function runMain(argv) {
  const r = main(argv)
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === CLI_PATH) runMain(process.argv.slice(2))
