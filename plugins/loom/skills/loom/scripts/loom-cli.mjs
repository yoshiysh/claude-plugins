#!/usr/bin/env node
// loom router の CLI。mode / playbook の並び・共通の段 driver・受理の判定・起動数の合計・判断ログを担い、
// 契約ファイル（out/loom/status.json・out/loom/todo-<n>.json・out/loom/stages/<stage>/findings-*.json）を書き出す。
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LAYER_IDS, LAYER_STAGE, LOOM_CHECKS, LedgerError, STAGE_IDS, STAGE_LAYERS, canon, findingsFile, goalSourceChanges, hashFiles,
  listContracts, numericMeasureProblems, openLedger, readAttached, readContract, readFindings, readTodo, runRepoOf, stageEntry,
} from '../../ledger/scripts/api.mjs'
import {
  AUDIT_FRAMES, AUDIT_LIMIT_KEYS, ISSUE_REPO_RE, MODES,
  buildStatus, contractSig, cycleLimit, decide, goalReady, newLedger, openHuman, reworkSummary, sha16, totalAgents, validateLedger,
} from './loom-core.mjs'
import { STAGE_SPECS, playbookById } from './playbooks.mjs'
import {
  applyRoundEnd, currentRoundFor, decidePlaybook, expandTodo, handSubject, resolveTestFailureFinding, reworkSubject,
} from './stage-driver.mjs'
import { buildReport } from './loom-report.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)

const MULTI = ['input', 'target', 'check', 'skip', 'artifact']
const FLAGS = ['no-exec', 'insufficient-evidence', 'cancel']
const KNOWN = {
  init: [
    'state', 'mode', 'playbook', 'repo', 'request', 'goal', 'decisions', 'spec', 'criteria', 'constraints',
    'input', 'target', 'check', 'max-cycles', 'max-agents-total', 'max-unit-rounds',
    'audit-max-cycles', 'audit-max-agents-total', 'no-exec', 'test', 'issue-repo', 'measure', 'layer-files',
  ],
  'expand-todo': ['state', 'playbook', 'skip', 'artifact', 'layer-files'],
  'record-hand': [
    'state', 'stage', 'entry', 'round', 'hand', 'subkind', 'check', 'method',
    'findings-file', 'insufficient-evidence', 'reason', 'layer-files', 'target-files', 'question', 'cancel',
  ],
  next: ['state'],
  'mark-reworked': ['state', 'skill'],
  'mark-repro': ['state', 'phase', 'key'],
  answer: ['state', 'id', 'text'],
  dismiss: ['state', 'id', 'reason'],
  config: ['state', 'max-cycles', 'max-agents-total', 'max-unit-rounds', 'audit-max-cycles', 'audit-max-agents-total'],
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

function parseLayerFiles(raw) {
  if (raw === undefined) return null
  let parsed
  try { parsed = JSON.parse(raw) } catch (e) { throw new LedgerError(`--layer-files を JSON として読めない: ${e.message}`) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new LedgerError('--layer-files は { layer: [path, ...] } の object')
  const out = {}
  for (const [layer, files] of Object.entries(parsed)) {
    if (!LAYER_IDS.includes(layer)) throw new LedgerError(`--layer-files に未知の層: ${layer}`)
    if (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || !f)) throw new LedgerError(`--layer-files.${layer} がファイル path の配列でない`)
    out[layer] = files.map((f) => resolveExistingFile(f, `--layer-files.${layer}`))
  }
  return out
}

function parseSkipArgs(raws) {
  return (raws || []).map((raw) => {
    const i = raw.indexOf(':')
    if (i <= 0) throw new LedgerError(`--skip は <stage>:<reason> の形: ${raw}`)
    return { stage: raw.slice(0, i), reason: raw.slice(i + 1) }
  })
}

// 報告で開示する goal の引用元の変化。基準は goal が確定した時点の指紋で、比べは ledger の goalSourceChanges だけが持つ（run の中では照らし直さない）。
const sourceChangesOf = (snap) => goalSourceChanges(snap.goal, snap.goalStatus)

// issue は plan の子。plan でない run は out/issue/ を読まない（壊れたファイルや単体の run の止まりで create・update を止めない）。
function readSnapshot(stateDir, L) {
  const plan = !!(L && L.mode === 'plan')
  const todo = L && L.playbook ? readTodo(stateDir) : null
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
    retroStatus: null,
    retroRoutes: null,
    issue: plan ? readContract(stateDir, KIND.ISSUE) : null,
    issueStatus: plan ? readContract(stateDir, KIND.ISSUE_STATUS) : null,
    auditPhase: readContract(stateDir, KIND.AUDIT_PHASE),
    audits,
    todo,
    followups: todo ? followupsOf(stateDir, todo.run) : [],
  }
}

// 今の run の follow-up の記録（audit の LLM の手と verify の再現の手）。報告が区分を分けて開示するためだけに読む。
function followupsOf(stateDir, run) {
  const out = []
  for (const [kind, writer] of [[KIND.AUDIT_FOLLOWUPS, 'audit'], [KIND.VERIFY_FOLLOWUPS, 'verify']]) {
    for (const stage of STAGE_IDS) {
      for (const { data } of listContracts(stateDir, kind, { stage })) if (data.run === run) out.push({ stage, writer, data })
    }
  }
  return out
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
    return {
      command: d.initialized ? 'next' : 'init',
      repo: L.issue_repo,
    }
  }
  return {}
}

// ---------------- 版の指紋計算（playbook 経路） ----------------

function hashLayerFiles(files) {
  const existing = (files || []).filter((f) => existsSync(f))
  if (!existing.length) return null
  return hashFiles(existing)
}

// 照らす先の層 b（goal 以外）のファイル。照らす先の版（computeVersions）と、audit に渡す照らす先の束（stageHandOf）が同じこの式を使う。
const basisLayerFiles = (L, layer) => (L.layer_files && L.layer_files[layer]) || (layer === 'spec' && L.sources && L.sources.spec ? [L.sources.spec] : [])

// 検査の手（2・4）の対象のファイル。手 2 は段の設計、手 4 は生成物で、record-hand が渡したものが無ければ段の層の生成物にする。
function handTargetFiles(L, stage, hand) {
  const spec = STAGE_SPECS[stage]
  const explicit = L.stage_artifacts && L.stage_artifacts[hand === 2 ? `${stage}:design` : `${stage}:generate`]
  if (Array.isArray(explicit) && explicit.length) return explicit
  return spec ? (spec.artifact || []).flatMap((layer) => (L.layer_files && L.layer_files[layer]) || []) : []
}

// goal の本文（JSON の文字列値の復元）を指す名前。audit はこの値とだけ比べ、層や段の literal を持たない（INV-3(c)）。
const GOAL_TEXT_REL = 'out/goal/goal.json'
const uniq = (xs) => [...new Set(xs)]

// LLM の手に載せる段の手の印（audit の --stage-hand）。層・段の literal を扱うのは loom だけで、audit はこの値を不透明な data として運ぶ。
// 枠（frame）は照らす先と検査条件の版だけで、対象の版を入れない（対象が変わっても計画を保つ）。
function stageHandOf(L, snap, d) {
  const request = snap.goalStatus && snap.goalStatus.verified_inputs && snap.goalStatus.verified_inputs.request
  const basisOfLayer = (layer) => {
    if (layer === 'goal') return request ? [request.path] : []
    const spec = STAGE_SPECS[LAYER_STAGE[layer]]
    return uniq(((spec && spec.basis) || []).flatMap((b) => (b === 'goal' ? [GOAL_TEXT_REL] : basisLayerFiles(L, b))))
  }
  const own = STAGE_LAYERS[d.stage] || []
  const targetOfLayer = (layer) => {
    if (layer === 'goal') return [GOAL_TEXT_REL]
    if (own.includes(layer)) return uniq(handTargetFiles(L, d.stage, d.hand))
    return (L.layer_files && L.layer_files[layer]) || []
  }
  return {
    frame: `${d.versions.basis}|${d.versions.check}`,
    runnable: d.hand === 4 && STAGE_SPECS[d.stage]?.checks?.hand4?.repro === true,
    goal_text_rel: GOAL_TEXT_REL,
    basis: Object.fromEntries(LAYER_IDS.map((l) => [l, basisOfLayer(l)])),
    targets: Object.fromEntries(LAYER_IDS.map((l) => [l, targetOfLayer(l)])),
  }
}

function computeVersions(L, snap, { stage, hand, subkind, check = null }) {
  const spec = STAGE_SPECS[stage]
  const goalVer = snap.goal ? snap.goal.version : null
  const basisParts = {}
  for (const layer of (spec && spec.basis) || []) {
    basisParts[layer] = layer === 'goal' ? goalVer : hashLayerFiles(basisLayerFiles(L, layer))
  }
  const basis = Object.keys(basisParts).length ? sha16(canon(basisParts)) : null

  let target = null
  if (hand === 2 || hand === 4) {
    const files = handTargetFiles(L, stage, hand)
    if (files.length) target = sha16(canon(hashLayerFiles(files)))
  }

  let checkHash = null
  if (hand === 2 || hand === 4) {
    checkHash = sha16(canon({
      stage,
      hand,
      checkName: check || subkind,
      checks: L.checks || [],
      test: L.test || null,
      measure: L.measure || [],
      rules: (L.stage_rules && L.stage_rules[stage]) || null,
    }))
  }
  return { goal: goalVer, basis, target, check: checkHash }
}

function cmdInit(o) {
  const stateDir = need(o, 'state')
  const mode = o.mode || null
  const playbook = o.playbook || null
  if (Boolean(mode) === Boolean(playbook)) throw new LedgerError('--mode と --playbook のちょうど一方を指定する')
  if (mode && !MODES.includes(mode)) throw new LedgerError(`--mode は ${MODES.join('・')} のどれか: ${mode}`)
  if (playbook && !playbookById(playbook)) throw new LedgerError(`未知の --playbook: ${playbook}`)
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
  const executable = !o['no-exec']
  const layerFiles = parseLayerFiles(o['layer-files']) || {}
  if (spec && !layerFiles.spec) layerFiles.spec = [spec]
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
  } else if (o['issue-repo'] !== undefined) throw new LedgerError(`--issue-repo は mode plan だけが受ける（${mode ? `mode ${mode}` : `playbook ${playbook}`}）`)

  // テストの argv か測定の argv があれば verify が repo を写すので、stateDir が repo の中なら拒む（写しが自分を写す）。
  const H = openLedger(import.meta.url, stateDir, { outsideOf: test || measure.length ? repo : null })
  return H.withLock(() => {
    const L = newLedger({ mode, playbook, repo, request, goal, decisions, spec, criteria, constraints, inputs, targets, checks, test, config, auditConfig, executable, issueRepo, measure, layerFiles })
    // 受付の行・束縛・参照は H.init が台帳より先に書き、after の後に status と初期化の手の行を書く（途中の失敗の片付けも H.init）。
    const label = mode ? `mode=${mode}` : `playbook=${playbook}`
    H.init(L, {
      repo,
      after: () => { H.decide(L, { kind: 'mode', decision: `${label} を選んだ`, pointers: [`path:${request}`, `path:${goal}`] }) },
      status: { file: 'status.json', data: (x) => buildStatus(x, readSnapshot(stateDir, x)) },
    })
    return { ok: true, ...(mode ? { mode } : { playbook }), cycle: L.cycle, cycle_limit: cycleLimit(L) }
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

function cmdExpandTodo(o) {
  const stateDir = need(o, 'state')
  const skips = parseSkipArgs(o.skip)
  const extraLayerFiles = parseLayerFiles(o['layer-files'])
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    if (!L.playbook) throw new LedgerError('expand-todo は --playbook で初期化した台帳だけで使える')
    const snap = readSnapshot(stateDir, L)
    if (!goalReady(snap.goal, snap.goalStatus)) {
      throw new LedgerError('goal が確定していないか、受け止められていない成果（unmet）が残っているため todo を展開できない（loom next で goal を進める）')
    }
    const nextPlaybook = o.playbook || L.playbook
    if (!playbookById(nextPlaybook)) throw new LedgerError(`未知の --playbook: ${nextPlaybook}`)
    if (!b.ended && L.run_todos && L.run_todos[b.run_id] !== undefined) {
      throw new LedgerError(`今の run（${b.run_id}）には既に todo-${L.run_todos[b.run_id]}.json が展開されている`)
    }
    if (extraLayerFiles) L.layer_files = { ...(L.layer_files || {}), ...extraLayerFiles }
    const existingArtifacts = new Set(o.artifact || [])
    for (const [layer, files] of Object.entries(L.layer_files || {})) {
      if (Array.isArray(files) && files.length) existingArtifacts.add(layer)
    }
    if (L.sources && L.sources.spec) existingArtifacts.add('spec')

    const prevTodo = readTodo(stateDir)
    const nextTodoRun = prevTodo ? prevTodo.run + 1 : 1
    const res = expandTodo({
      playbookId: nextPlaybook,
      goal: snap.goal,
      skips,
      existingArtifacts: [...existingArtifacts],
      run: nextTodoRun,
    })
    if (res.problems) throw new LedgerError(`todo の展開が機械検査に通らなかった: ${res.problems.join(' / ')}`, { problems: res.problems })

    if (b.ended) H.continueRun()
    const cur = H.ownRun()
    L.playbook = nextPlaybook
    if (!L.run_todos) L.run_todos = {}
    L.run_todos[cur.run_id] = nextTodoRun
    L.stopped = null
    L.disclosed_findings = []

    H.writeContract(`todo-${nextTodoRun}.json`, res.todo)
    if (res.skipped.length) {
      const summary = res.skipped.map((s) => `${s.stage}(${s.reason})`).join(' / ')
      H.decide(L, { kind: 'mode', decision: `段を外した: ${summary}`, pointers: [`path:${L.sources.goal}`] })
    }
    persist(H, L, { ...snap, todo: res.todo })
    return { ok: true, run_id: cur.run_id, todo_run: nextTodoRun, playbook: L.playbook, todo: res.todo, skipped: res.skipped }
  }))
}

function cmdRecordHand(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    if (!L.playbook) throw new LedgerError('record-hand は --playbook で初期化した台帳だけで使える')
    if (b.ended) throw new LedgerError(`終わった run（${b.run_id}）には手を記録できない（続けるには expand-todo を流す）`)
    const snap = readSnapshot(stateDir, L)
    const todo = snap.todo

    if (o.cancel) {
      const reason = o.reason || '明示的な取消により run を終了した'
      L.stopped = { stop: 'cancelled', reasons: [reason] }
      L.report = buildReport(L, { ...snap, todo }, { stop: 'cancelled', reasons: [reason], agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) })
      persist(H, L, { ...snap, todo })
      return { ok: true, stop: 'cancelled', reasons: [reason], report: L.report }
    }

    if (o.question !== undefined) {
      let q
      try { q = JSON.parse(o.question) } catch (e) { throw new LedgerError(`--question を JSON として読めない: ${e.message}`) }
      if (!q || typeof q !== 'object' || typeof q.id !== 'string' || !q.id || typeof q.text !== 'string' || !q.text) {
        throw new LedgerError('--question は { id, text, reason? } の object')
      }
      if (!L.human.some((h) => h.id === q.id)) L.human.push({ id: q.id, reason: q.reason || '価値の問い', text: q.text })
      const d = { stop: 'needs_input', reasons: ['利用者の判断が要る問いがある'], questions: openHuman(L), agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) }
      L.stopped = { stop: 'needs_input', reasons: d.reasons }
      L.report = buildReport(L, { ...snap, todo }, d)
      persist(H, L, { ...snap, todo })
      return { ok: true, stop: 'needs_input', run_id: b.run_id, questions: d.questions, report: L.report }
    }

    if (o['insufficient-evidence']) {
      // 証拠不足は findings を書かず、周にも数えない。未確定の手は unsettled のまま残る。
      const reason = o.reason || '必須検査の証拠が不足している'
      const d = { stop: 'blocked', cause: 'insufficient_evidence', reasons: [reason], agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) }
      L.stopped = { stop: 'blocked', cause: 'insufficient_evidence', reasons: d.reasons }
      L.report = buildReport(L, { ...snap, todo }, d)
      persist(H, L, { ...snap, todo })
      return { ok: true, stop: 'blocked', cause: 'insufficient_evidence', run_id: b.run_id, reasons: d.reasons, report: L.report }
    }

    if (!todo) throw new LedgerError('todo が展開されていない（先に expand-todo を流す）')
    const stage = need(o, 'stage')
    const hand = Number(need(o, 'hand'))
    if (![1, 2, 3, 4].includes(hand)) throw new LedgerError(`--hand は 1・2・3・4 のどれか: ${o.hand}`)
    const subkind = need(o, 'subkind')
    const entry = o.entry !== undefined ? Number(o.entry) : stageEntry(todo, stage)
    if (!Number.isInteger(entry) || entry < 1) throw new LedgerError(`段 ${stage} の entry が定まらない`)
    const reviewHand = hand === 2 || hand === 4
    const checkName = (Array.isArray(o.check) ? o.check[0] : o.check) || (reviewHand ? (subkind.startsWith('machine:') ? subkind.slice('machine:'.length) : 'llm') : null)
    const method = reviewHand ? (o.method || (subkind.startsWith('machine:') ? 'machine' : 'llm')) : null
    const loomWrites = reviewHand && LOOM_CHECKS.includes(checkName)
    // loom が指摘を書くのは自分の機械検査（LOOM_CHECKS）の手 2・4 だけ。他の check の指摘を渡されたら、捨てて受理せずに拒む。
    if (o['findings-file'] !== undefined && !loomWrites) {
      throw new LedgerError(`--findings-file を受けるのは loom の機械検査（${LOOM_CHECKS.join('・')}）の手 2・4 だけ（手 ${hand}・check ${checkName ?? '無し'}。この check の指摘は audit write-findings か verify が書く）`)
    }
    if (loomWrites && method !== 'machine') throw new LedgerError(`loom の機械検査 ${checkName} の --method は machine: ${method}`)
    // 指摘を渡さない loom の機械検査を指摘 0 件として確定させない（指摘が無いことは空の配列で明示する）。
    if (loomWrites && o['findings-file'] === undefined) throw new LedgerError(`loom の機械検査 ${checkName} の手は --findings-file が要る（指摘が無ければ [] を渡す）`)

    const run = H.runOf('loom')
    const runRows = run ? run.rows : []
    const unsettled = H.unsettled()
    const round = o.round !== undefined ? Number(o.round) : currentRoundFor(runRows, stage, entry)

    const extraLayerFiles = parseLayerFiles(o['layer-files'])
    if (extraLayerFiles) L.layer_files = { ...(L.layer_files || {}), ...extraLayerFiles }
    if (o['target-files'] !== undefined) {
      const tf = parseArgv(o['target-files'], '--target-files').map((p) => resolveExistingFile(p, '--target-files'))
      if (!L.stage_artifacts) L.stage_artifacts = {}
      L.stage_artifacts[`${stage}:${hand <= 2 ? 'design' : 'generate'}`] = tf
    }

    const refs = [`hand:${hand}`, `subkind:${subkind}`]

    if (loomWrites) {
      const fp = resolveExistingFile(o['findings-file'], '--findings-file')
      let rawFindings
      try { rawFindings = JSON.parse(readFileSync(fp, 'utf8')) } catch (e) { throw new LedgerError(`--findings-file を JSON として読めない: ${e.message}`) }
      if (!Array.isArray(rawFindings)) throw new LedgerError('--findings-file は指摘の JSON 配列')
      // impl_tests（verify の full）の指摘は層を impl に固定した上で書く。
      const normalized = rawFindings.map((f) => {
        if (stage !== 'impl' || checkName !== 'impl_tests') return { ...f, severity: 'block' }
        const r = resolveTestFailureFinding(f)
        if (r.problem) throw new LedgerError(r.problem)
        return r.finding
      })
      const doc = { schema: 1, run: todo.run, entry, round, hand, check: checkName, method, findings: normalized }
      const file = findingsFile(doc)
      const HStage = openLedger(import.meta.url, stateDir, { stage })
      HStage.writeContract(file, doc)
      refs.push(`findings:${stage}/${file}`)
    }

    const subject = handSubject(runRows, unsettled, { stage, entry, round, hand, subkind })
    const versions = computeVersions(L, snap, { stage, hand, subkind, check: checkName })
    H.record({ kind: 'settle', stage, round, subject, state: 'settled', versions, refs })
    L.stopped = null
    persist(H, L, { ...snap, todo })
    return { ok: true, run_id: b.run_id, stage, entry, round, hand, subkind, subject, versions }
  }))
}

function cmdNext(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  // 記録できない間は次の手に進まない（台帳も参照も書かずに blocked を返す）。
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    const snap = readSnapshot(stateDir, L)
    if (L.playbook) {
      if (!b.ended) H.settleOwn({ peerOf })
      return nextPlaybookHand(H, L, snap, stateDir, b)
    }
    // 終わった run の後は判断し直す。終わりと同じ停止なら行を足さず、違えば最初の書き込みの前に同じ親の下へ新しい run を開く。
    const ended = b.ended ? { state: b.end_state, run_id: b.run_id, opened: false } : null
    if (!ended) H.settleOwn({ peerOf })
    return nextHand(H, L, snap, stateDir, ended)
  }))
}

function nextPlaybookHand(H, L, snap, stateDir, b) {
  if (b.ended) {
    return {
      ended: true,
      run_id: b.run_id,
      ok: true,
      stop: b.end_state,
      reasons: (L.stopped && L.stopped.reasons) || [],
      ...(L.stopped && L.stopped.cause ? { cause: L.stopped.cause } : {}),
      agents_total: totalAgents(snap),
      ...(L.report ? { report: L.report } : {}),
    }
  }

  // goal が進めてよい状態でなければ goal を先に呼ぶ（mode の Step 1 と同じ判定）。
  if (!goalReady(snap.goal, snap.goalStatus)) {
    const d = { action: 'call', skill: 'goal', initialized: !!snap.goalStatus }
    const versions = { goal: snap.goal ? snap.goal.version : null, basis: null, target: null, check: null }
    const r = H.record({ kind: 'start', stage: 'goal', round: L.cycle, subject: callSubject(H, d), state: 'started', versions, refs: ['skill:goal'] })
    H.setAttempt(r.attempt)
    L.stopped = null
    const hints = callHints(H, L, d, snap, stateDir)
    persist(H, L, snap)
    return { ok: true, action: 'call', skill: 'goal', run_id: b.run_id, ...hints }
  }

  const expectedTodoRun = L.run_todos && L.run_todos[b.run_id]
  if (expectedTodoRun === undefined) {
    return { ok: true, action: 'expand_todo', playbook: L.playbook, run_id: b.run_id }
  }

  let todo = readTodo(stateDir)
  if (!todo || todo.run !== expectedTodoRun) {
    const reason = `今の run（${b.run_id}）の todo-${expectedTodoRun}.json が黒板と一致しない（読めた todo: ${todo ? todo.run : '無し'}）`
    const d = { stop: 'blocked', cause: 'board_inconsistent', reasons: [reason], agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) }
    L.stopped = { stop: 'blocked', cause: 'board_inconsistent', reasons: d.reasons }
    L.report = buildReport(L, { ...snap, todo }, d)
    persist(H, L, { ...snap, todo })
    return { ok: true, stop: 'blocked', cause: 'board_inconsistent', reasons: d.reasons, report: L.report }
  }

  for (;;) {
    const findings = readFindings(stateDir)
    const run = H.runOf('loom')
    const runRows = run ? run.rows : []
    const unsettled = H.unsettled()
    const d = decidePlaybook({
      todo,
      findings,
      runRows,
      unsettled,
      currentVersions: (ctx) => computeVersions(L, snap, ctx),
      openQuestions: openHuman(L),
      agentsTotal: totalAgents(snap),
      maxAgentsTotal: L.config.max_agents_total,
    })

    if (d.action === 'round_end') {
      todo = applyRoundEnd(todo, d)
      H.writeContract(`todo-${todo.run}.json`, todo)
      if (d.outcome === 'pass') {
        if (d.disclosed_findings && d.disclosed_findings.length) {
          if (!Array.isArray(L.disclosed_findings)) L.disclosed_findings = []
          L.disclosed_findings.push(...d.disclosed_findings)
        }
        continue
      }
      if (d.outcome === 'rework') {
        H.record({
          kind: 'rework',
          stage: d.stage,
          round: d.round,
          subject: reworkSubject({ entry: d.entry, stage: d.stage, round: d.round }),
          state: 'rework',
          refs: d.open_findings.map((f) => f.key),
        })
        continue
      }
      // d.outcome === 'stop' (failed)
      const stopDoc = {
        stop: d.stop,
        reasons: d.reasons,
        cause: d.cause,
        agents_total: totalAgents(snap),
        goal_source_changes: sourceChangesOf(snap),
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      L.report = buildReport(L, { ...snap, todo }, stopDoc)
      persist(H, L, { ...snap, todo })
      return {
        ok: true,
        run_id: b.run_id,
        todo_run: todo.run,
        stop: d.stop,
        cause: d.cause,
        reasons: d.reasons,
        agents_total: totalAgents(snap),
        report: L.report,
      }
    }

    if (d.action === 'stop') {
      const stopDoc = {
        ...d,
        agents_total: totalAgents(snap),
        goal_source_changes: sourceChangesOf(snap),
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      L.report = buildReport(L, { ...snap, todo }, stopDoc)
      persist(H, L, { ...snap, todo })
      return {
        ok: true,
        action: 'stop',
        run_id: b.run_id,
        todo_run: todo.run,
        stop: d.stop,
        reasons: d.reasons,
        ...(d.cause ? { cause: d.cause } : {}),
        // 記録の無い手の位置（missingRecord）。書き手がどの記録を書けばよいかを呼び手に示す。
        ...(d.check ? { stage: d.stage, entry: d.entry, round: d.round, hand: d.hand, check: d.check } : {}),
        ...(d.questions ? { questions: d.questions } : {}),
        agents_total: totalAgents(snap),
        report: L.report,
      }
    }

    // d.action === 'hand'
    const r = H.record({
      kind: 'start',
      stage: d.stage,
      round: d.round,
      subject: d.subject,
      state: 'started',
      versions: d.versions,
      refs: [`hand:${d.hand}`, `subkind:${d.subkind}`],
    })
    H.setAttempt(r.attempt)
    const curItem = todo.items.find((i) => i.stage === d.stage)
    if (curItem && curItem.state === 'pending') {
      todo = {
        ...todo,
        items: todo.items.map((i) => (i.stage === d.stage ? { stage: i.stage, state: 'in_progress' } : i)),
      }
      H.writeContract(`todo-${todo.run}.json`, todo)
    }
    L.stopped = null
    persist(H, L, { ...snap, todo })
    return {
      ok: true,
      action: 'hand',
      run_id: b.run_id,
      todo_run: todo.run,
      stage: d.stage,
      entry: d.entry,
      round: d.round,
      hand: d.hand,
      subkind: d.subkind,
      subject: d.subject,
      ...(d.method ? { method: d.method } : {}),
      ...(d.check ? { check: d.check } : {}),
      ...(d.skill ? { skill: d.skill } : {}),
      ...(d.open_findings ? { open_findings: d.open_findings } : {}),
      versions: d.versions,
      ...(d.method === 'llm' ? { audit: { phase: `${d.stage}-h${d.hand}`, stage_hand: stageHandOf(L, snap, d) } } : {}),
      ...(d.repro_key ? { repro_key: d.repro_key } : {}),
    }
  }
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
    if (d.action === 'stop') {
      const before = JSON.stringify(L.stopped)
      if (d.stale_basis) {
        L.stale_sigs = { ...(L.stale_sigs || {}), [d.stale_basis.key]: { sig: d.stale_basis.sig, basis: d.stale_basis.basis } }
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      L.report = buildReport(L, snap, { ...d, agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) })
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
  if (!Object.keys(limits).length && !Object.keys(auditLimits).length) {
    throw new LedgerError('変更する設定を 1 つ以上渡す')
  }
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    H.ownRun()
    const L = loadLedger(H)
    Object.assign(L.config, limits)
    Object.assign(L.audit_config, auditLimits)
    L.stopped = null
    H.decide(L, { kind: 'limit', decision: `config を更新した`, pointers: [`path:${L.sources.request}`] })
    const snap = readSnapshot(stateDir, L)
    persist(H, L, snap)
    return { ok: true, config: L.config, audit_config: L.audit_config, cycle_limit: cycleLimit(L) }
  }))
}

function cmdStatus(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  const L = H.load(validateLedger)
  const snap = readSnapshot(stateDir, L)
  return { ok: true, ...buildStatus(L, snap), config: L.config, audit_config: L.audit_config, pending_rework: L.pending_rework.map((r) => r.skill) }
}

export function main(argv) {
  try {
    const o = parse(argv)
    const cmd = o._[0]
    const f = {
      init: cmdInit,
      'expand-todo': cmdExpandTodo,
      'record-hand': cmdRecordHand,
      next: cmdNext,
      'mark-reworked': cmdMarkReworked,
      'mark-repro': cmdMarkRepro,
      answer: cmdAnswer,
      dismiss: cmdDismiss,
      config: cmdConfig,
      status: cmdStatus,
    }[cmd]
    if (!f) throw new LedgerError(`使い方: loom-cli.mjs <init|expand-todo|record-hand|next|mark-reworked|mark-repro|answer|dismiss|config|status> --state DIR ...（未知のコマンド: ${cmd}）`)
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
