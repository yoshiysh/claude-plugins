#!/usr/bin/env node
// loom router の CLI。mode の並び・差し戻しの当て方・受理の判定・起動数の合計・判断ログを担い、
// 契約ファイル（out/loom/status.json）を書き出す。成果物や各段の実行は下のスキルに委ねる。
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LedgerError, canon, contentHash, goalVerified, hashFiles, implKey, listContracts, numericMeasureProblems, openLedger, readAttached, readContract, readFindings, readTodo, specIds,
} from '../../ledger/scripts/api.mjs'
import {
  AUDIT_FRAMES, AUDIT_LIMIT_KEYS, AUDIT_PHASES, ISSUE_REPO_RE, MODES,
  buildStatus, contractSig, cycleLimit, decide, newLedger, openHuman, planFromRoutes, reworkSummary, routesSig, sha16, skippedAudits, totalAgents, validateLedger,
} from './loom-core.mjs'
import { buildReport } from './loom-report.mjs'
import { PLAYBOOKS } from './playbook-data.mjs'
import { missingInputs, stageStep, todoProblems } from './stage-driver.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

// 繰り返して渡せる引数。mode の init の --spec は 1 つ、段の流れの expand の --spec は複数。
const MULTI = { expand: ['spec', 'skip', 'check'], default: ['input', 'target', 'check'] }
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
  expand: ['state', 'playbook', 'repo', 'spec', 'skip', 'check', 'test', 'measure'],
  step: ['state'],
}

function parse(argv) {
  const o = { _: [] }
  const multi = MULTI[argv[0]] || MULTI.default
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { o._.push(a); continue }
    const k = a.slice(2)
    if (FLAGS.includes(k)) { o[k] = true; continue }
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new LedgerError(`--${k} に値が無い`)
    i++
    if (multi.includes(k)) (o[k] = o[k] || []).push(v)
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

// 数値の基準の測定の定義（#329）。中身は verify が goal の基準と照らす。loom は形だけを照らす。
function readMeasure(file) {
  const mf = resolveExistingFile(file, '--measure')
  let measure
  try { measure = JSON.parse(readFileSync(mf, 'utf8')) } catch (e) { throw new LedgerError(`--measure を JSON として読めない: ${e.message}`) }
  const mp = numericMeasureProblems(measure)
  if (mp.length) throw new LedgerError(`--measure が誤り: ${mp.join(' / ')}`)
  return measure
}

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
  const repoRaw = need(o, 'repo')
  const repoAbs = path.resolve(repoRaw)
  if (!existsSync(repoAbs) || !statSync(repoAbs).isDirectory()) throw new LedgerError(`--repo が実在するディレクトリでない: ${repoRaw}`)
  const repo = realpathSync(repoAbs)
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
    measure = readMeasure(o.measure)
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
    if (listContracts(stateDir, KIND.LOOM_RUN).length) throw new LedgerError('この stateDir は段の流れ（expand）で始めている。1 つの黒板では mode の流れと段の流れのどちらか一方だけを使う')
    const L = newLedger({ mode, repo, request, goal, decisions, spec, criteria, constraints, inputs, targets, checks, test, config, auditConfig, auditPhases, executable, issueRepo, measure })
    H.init(L)
    H.decide(L, { kind: 'mode', decision: `mode=${mode} を選んだ`, pointers: [`path:${request}`, `path:${goal}`] })
    const snap = readSnapshot(stateDir, L)
    H.writeContract('status.json', buildStatus(L, snap))
    return { ok: true, mode, cycle: L.cycle, cycle_limit: cycleLimit(L), skipped_audits: skippedAudits(L) }
  })
}

function cmdNext(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => {
    const L = H.load(validateLedger)
    const snap = readSnapshot(stateDir, L)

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
        L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
        L.report = buildReport(L, snap, { ...d, agents_total: totalAgents(snap) })
        persist(H, L, snap, d.unverified || [])
        return {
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
        L.stopped = null
        persist(H, L, snap)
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
      if (d.skill === 'goal' && d.recheck) L.goal_recheck = false
      L.stopped = null
      const hints = callHints(H, L, d, snap, stateDir)
      persist(H, L, snap)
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
  })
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
  return H.withLock(() => {
    const L = H.load(validateLedger)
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
  })
}

function cmdDismiss(o) {
  const stateDir = need(o, 'state')
  const id = need(o, 'id')
  const reason = need(o, 'reason')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => {
    const L = H.load(validateLedger)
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
  })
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
  return H.withLock(() => {
    const L = H.load(validateLedger)
    Object.assign(L.config, limits)
    Object.assign(L.audit_config, auditLimits)
    if (auditPhases) L.audit_phases = auditPhases
    L.stopped = null
    H.decide(L, { kind: 'limit', decision: `config を更新した`, pointers: [`path:${L.sources.request}`] })
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, config: L.config, audit_config: L.audit_config, audit_phases: L.audit_phases, cycle_limit: cycleLimit(L) }
  })
}

function cmdStatus(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  const L = H.load(validateLedger)
  const snap = readSnapshot(stateDir, L)
  return { ok: true, ...buildStatus(L, snap), config: L.config, audit_config: L.audit_config, audit_phases: L.audit_phases, pending_rework: L.pending_rework.map((r) => r.skill) }
}

// ---------------- 段の流れ（docs/design/loom-p2-stage-driver.md） ----------------

const runNo = (file) => Number(/^(?:run|todo)-([1-9]\d*)\.json$/.exec(file)[1])
// 判断ログの行に載せる外した理由の字数（行の上限 200 字から、前置きの文の分を引いたもの）。
const SKIP_LOG_REASON = 150


// 黒板に載せる既存の仕様。repo の中の通常のファイルで、SP- の ID を 1 つ以上持つ。
function specRef(repo, p) {
  const abs = resolveExistingFile(p, '--spec')
  const rel = path.relative(repo, abs)
  if (!rel || rel.split(path.sep)[0] === '..' || path.isAbsolute(rel)) throw new LedgerError(`--spec が repo の中のファイルでない: ${p}`)
  const bytes = readFileSync(abs)
  if (!specIds(bytes.toString('utf8')).length) throw new LedgerError(`--spec が SP- の ID を持たない: ${p}`)
  return { layer: 'spec', path: rel.split(path.sep).join('/'), hash: contentHash(bytes) }
}

function parseSkips(raws, playbook) {
  const skips = new Map()
  for (const raw of raws || []) {
    const i = raw.indexOf('=')
    const stage = i < 0 ? raw : raw.slice(0, i)
    const reason = i < 0 ? '' : raw.slice(i + 1).trim()
    if (!playbook.stages.includes(stage)) throw new LedgerError(`--skip の段が playbook ${playbook.id} に無い: ${stage}`)
    if (!reason || /[\t\n\r]/.test(reason)) throw new LedgerError(`--skip は <段>=<理由>（理由は空でない 1 行）: ${raw}`)
    if (skips.has(stage)) throw new LedgerError(`--skip の段が重なる: ${stage}`)
    skips.set(stage, reason)
  }
  return skips
}

function cmdExpand(o) {
  const stateDir = need(o, 'state')
  const playbook = PLAYBOOKS.find((p) => p.id === need(o, 'playbook'))
  if (!playbook) throw new LedgerError(`--playbook は ${PLAYBOOKS.map((p) => p.id).join('・')} のどれか: ${o.playbook}`)
  const repoRaw = need(o, 'repo')
  const repoAbs = path.resolve(repoRaw)
  if (!existsSync(repoAbs) || !statSync(repoAbs).isDirectory()) throw new LedgerError(`--repo が実在するディレクトリでない: ${repoRaw}`)
  const repo = realpathSync(repoAbs)
  const refs = (o.spec || []).map((p) => specRef(repo, p))
  const skips = parseSkips(o.skip, playbook)
  const checks = parseChecks(o.check)
  const test = o.test === undefined ? null : parseArgv(o.test, '--test')
  const measure = o.measure === undefined ? [] : readMeasure(o.measure)
  const H = openLedger(import.meta.url, stateDir, { outsideOf: test || measure.length ? repo : null })
  return H.withLock(() => {
    if (H.ownExists('ledger.json')) throw new LedgerError('この stateDir は mode の流れ（init）で始めている。1 つの黒板では mode の流れと段の流れのどちらか一方だけを使う')
    const goal = readContract(stateDir, KIND.GOAL)
    if (!goalVerified(goal, readContract(stateDir, KIND.GOAL_STATUS))) throw new LedgerError('goal の契約が照合済みでない（goal を完了してから expand する）')
    const runs = listContracts(stateDir, KIND.LOOM_RUN).map((x) => ({ n: runNo(x.file), data: x.data })).sort((a, b) => a.n - b.n)
    const todos = new Set(listContracts(stateDir, KIND.LOOM_TODO).map((x) => runNo(x.file)))
    const prev = runs.length ? runs[runs.length - 1] : null
    // 前の expand が LOOM_RUN を書いて todo の前に落ちたときは、同じ番号で両方を書き直す。
    let n = 1
    if (prev && todos.has(prev.n)) {
      if (!prev.data.end) throw new LedgerError(`run ${prev.n} が終わっていない（end が無い）。step で終わらせてから新しい run を始める`)
      n = prev.n + 1
    } else if (prev) n = prev.n
    const todo = {
      schema: 1, playbook: playbook.id, run: n, reorders: [],
      items: playbook.stages.map((stage) => (skips.has(stage) ? { stage, state: 'skipped', reason: skips.get(stage) } : { stage, state: 'pending' })),
    }
    const problems = todoProblems(todo, playbook, goal, refs)
    if (problems.length) throw new LedgerError(`todo の機械検査に落ちた: ${problems.map((p) => `${p.code} ${p.text}`).join(' / ')}`, { problems })
    const miss = missingInputs(todo, goal, { test: !!test, measure: measure.length > 0 })
    if (miss.length) throw new LedgerError(`外さない段に要る入力が無い: ${miss.map((f) => `--${f}`).join('・')}`)
    const run = { schema: 1, run: n, repo, goal_version: goal.version, refs, checks, test, measure, calls: [], frames: {}, end: null }
    H.writeContract(`run-${n}.json`, run)
    H.writeContract(`todo-${n}.json`, todo)
    // 外した段は司令塔の判断なので、段ごとに判断ログへ 1 行を書く。decide は loom の台帳（mode の流れの印）を作るので使わず、台帳を作らない log で書く。
    // 理由の全文は todo の契約が持つ。行は 200 字までなので、長い理由は行では切る。
    for (const it of todo.items.filter((x) => x.state === 'skipped')) {
      const reason = [...it.reason].length > SKIP_LOG_REASON ? `${[...it.reason].slice(0, SKIP_LOG_REASON).join('')}…` : it.reason
      H.log({ kind: 'mode', decision: `run ${n} で段 ${it.stage} を外した: ${reason}`, pointers: [`path:${repo}`] })
    }
    return { ok: true, run: n, playbook: playbook.id, items: todo.items }
  })
}

const relHashes = (repo, rels) => {
  const hs = hashFiles(rels.map((rel) => path.resolve(repo, rel)))
  return Object.fromEntries(rels.map((rel) => [rel, hs[path.resolve(repo, rel)]]))
}

// 黒板を読んで driver の snap を作る（同「部品」）。照らすものの指紋と層ごとの表記は、段に依らず黒板にあるものから全て作る。
function stageSnap(H, stateDir, todo, run) {
  const phased = { audit: {} }
  for (const { file, data } of listContracts(stateDir, KIND.AUDIT_STATUS)) {
    const m = /^status-([a-z0-9_-]+)\.json$/.exec(file)
    if (m) phased.audit[m[1]] = data
  }
  const testDesign = readContract(stateDir, KIND.TEST_DESIGN)
  const design = readContract(stateDir, KIND.DESIGN)
  const implementStatus = readContract(stateDir, KIND.IMPLEMENT_STATUS)
  const testPaths = testDesign ? [...new Set(testDesign.files.map((f) => f.path))] : []
  const designPaths = design ? design.units.flatMap((u) => [...u.paths, ...u.tests, ...(u.test_uses || [])]) : []
  const refLayers = {}
  for (const r of run.refs) (refLayers[r.layer] = refLayers[r.layer] || []).push(r.path)
  let measureFile = null
  if (run.measure.length) {
    H.writeOwn(`measure-${run.run}.json`, JSON.stringify(run.measure))
    measureFile = H.ownPath(`measure-${run.run}.json`)
  }
  // 前の run の呼び出しの番号の最大。driver は番号をこの続きから振る。
  const prevCallMax = Math.max(0, ...listContracts(stateDir, KIND.LOOM_RUN).filter((x) => x.data.run !== run.run).flatMap((x) => x.data.calls.map((c) => Number(c.id.slice(1)))))
  return {
    state: stateDir,
    todo,
    run,
    prevCallMax,
    records: readFindings(stateDir),
    goal: readContract(stateDir, KIND.GOAL),
    statuses: {
      test: readContract(stateDir, KIND.TEST_STATUS),
      design: readContract(stateDir, KIND.DESIGN_STATUS),
      implement: implementStatus,
      verify: readContract(stateDir, KIND.VERIFY_STATUS),
    },
    phased,
    refHashes: relHashes(run.repo, run.refs.map((r) => r.path)),
    sigs: {
      test_design: testDesign ? testDesign.version : null,
      test_files: testDesign ? contentHash(canon(relHashes(run.repo, testPaths))) : null,
      design: design ? design.version : null,
      impl_key: design ? implKey({ design_version: design.version, files: relHashes(run.repo, [...new Set([...designPaths, ...testPaths])]) }) : null,
    },
    // 規則 3 の表記: design は設計の形（契約・添付・黒板に載せた既存の生成物）、made は生成物の形（repo のファイル）。
    forms: {
      design: {
        ...refLayers,
        goal: ['contract:GOAL'],
        test: ['contract:TEST_DESIGN'],
        design: design ? design.files.map((f) => `attached:DESIGN:${f.name}`) : [],
      },
      made: {
        test: testPaths,
        impl: implementStatus ? [...new Set(implementStatus.units.flatMap((u) => u.impl_hash.map((h) => h.path)))] : [],
      },
    },
    measureFile,
  }
}

function cmdStep(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => {
    const todo = readTodo(stateDir)
    if (!todo) throw new LedgerError('todo が無い（expand から始める）')
    const run = readContract(stateDir, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
    if (!run) throw new LedgerError(`run ${todo.run} の LOOM_RUN が無い（expand から始める）`)
    const res = stageStep(stageSnap(H, stateDir, todo, run))
    if (res.todo) H.writeContract(`todo-${todo.run}.json`, res.todo)
    if (res.run) H.writeContract(`run-${run.run}.json`, res.run)
    return res.output
  })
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
      expand: cmdExpand,
      step: cmdStep,
    }[cmd]
    if (!f) throw new LedgerError(`使い方: loom-cli.mjs <init|next|mark-reworked|mark-repro|answer|dismiss|config|status|expand|step> --state DIR ...（未知のコマンド: ${cmd}）`)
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
