// audit の CLI（references/design.md「CLI」「次の 1 手と波」「全体の段と probe の契約」）。
// 台帳と契約ファイルは ledger の openLedger・readContract だけで読み書きし、stateDir の値を node:fs に渡さない（INV-2）。
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AUDIT_LAYERS, FINDING_SEVERITIES, KIND, LAYER_IDS, LedgerError, MAX_ATTEMPTS, STAGE_IDS, addEvent, canon, classifyFindings, goalVerified, lineOf, norm, openLedger, packUnitsTo,
  pendingWorker, quoteProblem, readAttached, readContract, readTodo, sq, submitCmd,
} from '../../ledger/scripts/api.mjs'
import { loadPrinciples, principleBody, principleIndex } from './principles.mjs'
import {
  C, DEFAULT_CONFIG, FULL_REVIEW, PLAN_ROUNDS, READER_ROLES, STANDARD_LENSES, applyProbeAnswer, board, buildProbeQuery, checkFileResult,
  contextUnits, decide, factId, factsOf, findingFieldProblems, frameSigOf, fullReviewScope, ledgerProblems, lensRulesProblems, lensesFor,
  layersAt, locationProblems, needPlan, newLedger, obligations, phaseOf, planWanted, rangeText, readVersion, refresh, rulesOf, severitiesOf, sha, splitAssets, stageRules, startPhase, staticFacts,
  planAdviceProblems, statusOf, syncFullReview, targetLenses, todoUnits, unverifiedPlanLenses, rulesFor, usableLayers,
} from './audit-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const PHASE_FILE = 'phase.json'
const PHASE_RE = /^[a-z0-9_-]+$/
const NO_RESULT = '結果のファイルが無いか JSON でない'
const WORKFLOW_STEPS = new Set(['plan', 'unit_verify', FULL_REVIEW, 'file'])
const isWorkflowStep = (s) => WORKFLOW_STEPS.has(s)

const REPEAT = new Set(['target', 'context', 'layer-target'])
const STAGE_FLAGS = ['stage', 'loom-call', 'layer-target']
const FLAGS = {
  init: ['state', 'target', 'context', 'repo', 'lenses', 'roles', 'seeds', 'max-cycles', 'max-agents-total', 'phase', 'link', ...STAGE_FLAGS],
  reframe: ['state', 'phase', 'target', 'context', 'repo', 'lenses', 'link', ...STAGE_FLAGS],
  record: ['state', 'phase', 'stage', 'loom-call'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  'import-probe': ['state', 'bundle'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  principle: ['state', 'call', 'worker', 'name'],
  answer: ['state', 'id', 'text'],
  config: ['state', 'max-cycles', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
}

const fail = (message, extra) => new LedgerError(message, extra)
function parse(command, argv) {
  const allowed = FLAGS[command]
  const o = {}
  for (let i = 0; i < argv.length; i += 2) {
    const m = /^--([a-z-]+)$/.exec(argv[i])
    if (!m || !allowed.includes(m[1])) throw fail(`${command} が受けない引数: ${argv[i]}（受けるのは ${allowed.map((k) => `--${k}`).join(' ')}）`)
    if (i + 1 >= argv.length) throw fail(`--${m[1]} に値が無い`)
    if (REPEAT.has(m[1])) (o[m[1]] = o[m[1]] || []).push(argv[i + 1])
    else if (Object.hasOwn(o, m[1])) throw fail(`--${m[1]} が 2 つある`)
    else o[m[1]] = argv[i + 1]
  }
  return o
}
const need = (o, k) => { if (typeof o[k] !== 'string' || !o[k]) throw fail(`--${k} が要る`); return o[k] }
const posInt = (v, flag) => {
  if (!/^[1-9]\d*$/.test(String(v))) throw fail(`--${flag} は正の整数で指定する: ${v}`)
  return Number(v)
}
const checkPhaseLabel = (v) => {
  if (v !== undefined && v !== null && !PHASE_RE.test(v)) throw fail(`--phase が型（${PHASE_RE}）に合わない: ${v}`)
  return v ?? null
}
const checkLinkRe = (v) => {
  if (v === undefined || v === null) return null
  try { new RegExp(v, 'g') } catch (e) { throw fail(`--link の正規表現が不正: ${v}（${e.message}）`) }
  return v
}
const statusFileOf = (L) => `status-${L.phase || 'default'}.json`
const ledgerOf = (o) => openLedger(import.meta.url, need(o, 'state'))
const validate = (L) => ledgerProblems(L)
const read = (f) => readFileSync(f, 'utf8')
const snapText = (H, a) => rangeText(H.readOwn(`snap/${path.basename(a.file)}`), a.start, a.end)
const writeStatus = (H, L) => H.writeContract(statusFileOf(L), statusOf(L))
const writePhase = (H, L) => H.writeContract(PHASE_FILE, phaseOf(L))
const deriveBoard = (L) => {
  const b = board(L)
  L.findings = Object.fromEntries(b.findings.list.map((f) => [f.id, { ...f, status: 'current' }]))
  L.groups = b.groups
}
const persist = (H, L) => { H.save(L, { derive: deriveBoard }); writeStatus(H, L) }

// goal.json を契約の性質だけで照らす（INV-3・INV-4）。
function loadGoalContract(stateArg) {
  const g = readContract(stateArg, KIND.GOAL)
  if (!g) throw fail('out/goal/goal.json が無い。先に goal で目標を固定する')
  if (g.unmet.length > 0) throw fail(`目標の契約に受け止められていない成果が ${g.unmet.length} 件残っている（unmet が 0 件の契約が要る）`, { unmet: g.unmet })
  if (!goalVerified(g, readContract(stateArg, KIND.GOAL_STATUS))) throw fail('目標の契約が Lean で照合されていない（先に goal の next を実行する）')
  return g
}

function rolesOf(o) {
  const base = JSON.parse(read(path.join(HERE, 'roles.json')))
  if (o.roles === undefined) return base
  let over
  try { over = JSON.parse(read(o.roles)) } catch (e) { throw fail(`--roles を JSON として読めない: ${o.roles}（${e.message}）`) }
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (!isObj(over)) throw fail('--roles は役の名前から { model, effort } への object')
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    if (!Object.hasOwn(base, k)) throw fail(`--roles に知らない役: ${k}（役は ${Object.keys(base).join('・')}）`)
    if (!isObj(v)) throw fail(`--roles の役 ${k} の値が object でない`)
    out[k] = { ...base[k], ...v }
  }
  for (const [k, v] of Object.entries(out)) if (!C.isStr(v.model) || !C.isStr(v.effort)) throw fail(`役 ${k} の model か effort が空`)
  return out
}

// --lenses の束: { lenses: [{ id, name, procedure }], rules?: { layers, text } }。
function lensesOf(file) {
  if (file === undefined) return { lenses: [], rules: null }
  let data
  try { data = JSON.parse(read(file)) } catch (e) { throw fail(`--lenses を JSON として読めない: ${file}（${e.message}）`) }
  const SHAPE = '--lenses は { lenses: [{ id, name, procedure }], rules?: { layers, text } }'
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(`${SHAPE}（観点の配列だけの形は受けない）`)
  const extra = Object.keys(data).filter((k) => !['lenses', 'rules'].includes(k))
  if (extra.length) throw fail(`${SHAPE}。知らない欄: ${extra.join('・')}`)
  const arr = data.lenses
  if (!Array.isArray(arr)) throw fail(`${SHAPE}。lenses が配列でない`)
  const rules = data.rules === undefined ? null : data.rules
  const rp = rules === null && data.rules !== undefined ? ['rules が { layers, text } の object でない'] : lensRulesProblems(rules)
  if (rp.length) throw fail(`--lenses の rules が不正: ${rp.join(' / ')}`)
  for (const l of arr) {
    if (!l || typeof l !== 'object' || !C.isStr(l.id) || !C.isStr(l.name)) throw fail('--lenses の要素に id か name が無い')
    if ('seeds' in l) throw fail(`観点 ${l.id} は seeds を持てない（原則の種は計画役が principle で読んだ上で計画に載せる）`)
    if (!C.isStr(l.procedure) && !(l.procedure && typeof l.procedure === 'object' && C.isStr(l.procedure.enumerate) && C.isStr(l.procedure.compare_with))) {
      throw fail(`観点 ${l.id} の procedure が不正`)
    }
  }
  return { lenses: arr, rules }
}

function seedsOf(file) {
  if (file === undefined) return []
  let arr
  try { arr = JSON.parse(read(file)) } catch (e) { throw fail(`--seeds を JSON として読めない: ${file}（${e.message}）`) }
  if (!Array.isArray(arr)) throw fail('--seeds は既知欠陥の配列')
  arr.forEach((s, i) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw fail(`--seeds[${i}] が object でない`)
    for (const k of ['id', 'substring', 'path']) if (s[k] !== undefined && !C.isStr(s[k])) throw fail(`--seeds[${i}].${k} が空でない文字列でない`)
    if (!C.isStr(s.id) && !C.isStr(s.substring) && !C.isStr(s.path)) throw fail(`--seeds[${i}] に id・substring・path のどれも無い`)
  })
  return arr
}

function resolveFiles(list, repo) {
  const out = (list || []).map((p) => path.resolve(repo, p))
  const missing = out.filter((p) => !existsSync(p))
  if (missing.length) throw fail('読めないファイルがある', { stop: 'blocked', cause: 'input', missing })
  return out
}

// ---------------- 段の流れの引数（docs/design/loom-p2-stage-driver.md「3 つの規則」の 3・「audit の record」） ----------------
const CALL_RE = /^c[1-9]\d*$/
const loomCallOf = (o) => {
  if (!CALL_RE.test(need(o, 'loom-call'))) throw fail(`--loom-call が呼び出しの id（c<数>）でない: ${o['loom-call']}`)
  return o['loom-call']
}
const stageIdOf = (o) => {
  if (!STAGE_IDS.includes(need(o, 'stage'))) throw fail(`--stage が段の id（${STAGE_IDS.join('・')}）でない: ${o.stage}`)
  return o.stage
}
// --stage・--loom-call・--layer-target は一緒に受ける。--target・--context とは一緒に受けない（全ての表記を解いたファイルを検査の対象にし、
// 照らす先の欠陥も層つきで確かめた指摘にするため）。表記は 1 つの層にだけ属する（record が表記から層を導く）。
function stageArgsOf(o) {
  if (!STAGE_FLAGS.some((k) => o[k] !== undefined)) return null
  if (o.target !== undefined || o.context !== undefined) throw fail('--layer-target は --target・--context と一緒に受けない（全ての対象を --layer-target で渡す）')
  if (!o['layer-target']) throw fail('--stage・--loom-call は --layer-target と一緒に渡す')
  const layerTargets = []
  for (const raw of o['layer-target']) {
    const m = /^([a-z]+)=(.+)$/.exec(raw)
    if (!m || !LAYER_IDS.includes(m[1])) throw fail(`--layer-target は <層>=<表記>（層は ${LAYER_IDS.join('・')}）: ${raw}`)
    const other = layerTargets.find((t) => t.ref === m[2])
    if (other && other.layer !== m[1]) throw fail(`表記 ${m[2]} が 2 つの層（${other.layer}・${m[1]}）にある`)
    if (!other) layerTargets.push({ layer: m[1], ref: m[2] })
  }
  return { stage: stageIdOf(o), loomCall: loomCallOf(o), layerTargets }
}
// 段の流れの repo は今の run の LOOM_RUN.repo（表記の repo からの相対 path を解く空間。driver は --repo を渡さない）。
function runRepo(stateArg, given) {
  const todo = readTodo(stateArg)
  const run = todo && readContract(stateArg, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
  if (!run) throw fail('段の流れ（--layer-target）は今の run の LOOM_RUN が要る（repo を LOOM_RUN.repo から取る）')
  if (given !== undefined && path.resolve(given) !== path.resolve(run.repo)) throw fail(`--repo ${given} が LOOM_RUN.repo ${run.repo} と違う`)
  return path.resolve(run.repo)
}
// 表記を解いた本文（同 3 の表）。repo からの相対 path は repo のファイル、attached:DESIGN:<名前> は設計の添付、contract:<種類> は契約のファイルそのもの。
function targetText(stateArg, repo, ref) {
  const m = /^(attached|contract):(.*)$/.exec(ref)
  if (!m) {
    const abs = path.resolve(repo, ref)
    const rel = path.relative(repo, abs)
    if (path.isAbsolute(ref) || !rel || rel.startsWith('..')) throw fail(`表記 ${ref} が repo の中の相対 path でない`)
    if (!existsSync(abs)) throw fail(`表記 ${ref} のファイルが無い`)
    return read(abs)
  }
  if (m[1] === 'attached') {
    const a = /^DESIGN:(.+)$/.exec(m[2])
    if (!a) throw fail(`表記 ${ref} は attached:DESIGN:<名前> の形でない`)
    return readAttached(stateArg, KIND.DESIGN, a[1]).text
  }
  let data
  switch (m[2]) {
    case 'TEST_DESIGN': data = readContract(stateArg, KIND.TEST_DESIGN); break
    case 'GOAL': data = readContract(stateArg, KIND.GOAL); break
    default: throw fail(`表記 ${ref} の契約の種類は TEST_DESIGN・GOAL のどれか`)
  }
  if (!data) throw fail(`表記 ${ref} の契約が無い`)
  return `${JSON.stringify(data, null, 2)}\n`
}

// 対象と参照のファイルを読み、snap へ書いて単位の配列を返す。段の流れでは、対象は表記で、単位の path は表記そのもの。
function currentAssets(H, L, stateArg) {
  const max = lineOf(L.roles, READER_ROLES)
  const units = []
  const missing = []
  const loadSet = (paths, context) => {
    for (const abs of paths) {
      let text
      if (L.layer_targets) {
        try { text = targetText(stateArg, L.repo, abs) } catch (e) { if (!(e instanceof LedgerError)) throw e; missing.push(`${abs}（${e.message}）`); continue }
      } else {
        if (!existsSync(abs)) { missing.push(abs); continue }
        text = read(abs)
      }
      const rel = L.layer_targets ? abs : path.relative(L.repo, abs) || path.basename(abs)
      const snapFile = H.writeSnap(text)
      for (const u of splitAssets(rel, text, max)) {
        units.push({ ...u, file: snapFile, bytes: Buffer.byteLength(u.text, 'utf8'), context })
      }
    }
  }
  loadSet(L.targets, false)
  loadSet(L.contexts, true)
  return { units, missing }
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const goalContract = loadGoalContract(stateArg)
  const sa = stageArgsOf(o)
  const repo = sa ? runRepo(stateArg, o.repo) : path.resolve(o.repo ?? process.cwd())
  if (!existsSync(repo)) throw fail(`--repo が存在しない: ${repo}`, { stop: 'blocked', cause: 'input', missing: [repo] })
  if (!sa && (!o.target || !o.target.length)) throw fail('--target が 1 つ以上要る')
  const targets = sa ? sa.layerTargets.map((t) => t.ref) : resolveFiles(o.target, repo)
  const contexts = sa ? [] : resolveFiles(o.context, repo)
  const phase = checkPhaseLabel(o.phase)
  const link = checkLinkRe(o.link)
  const { lenses, rules } = lensesOf(o.lenses)
  if (sa && rules) throw fail('段の流れ（--layer-target）は --lenses の rules を受けない（層と重さは段の語彙で返す）')
  const roles = rolesOf(o)
  const seeds = seedsOf(o.seeds)
  const config = {
    max_cycles: o['max-cycles'] !== undefined ? posInt(o['max-cycles'], 'max-cycles') : DEFAULT_CONFIG.max_cycles,
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
  }
  const L = newLedger({ goalContract, targets, contexts, repo, lenses, rules, roles, seeds, config, phase, link, ...(sa ? { layerTargets: sa.layerTargets, stage: sa.stage, loomCall: sa.loomCall } : {}) })
  const H = ledgerOf(o)
  H.withLock(() => {
    const { units, missing } = currentAssets(H, L, stateArg)
    if (missing.length) throw fail('対象の表記を解けない', { stop: 'blocked', cause: 'input', missing })
    refresh(L, units)
    L.static = staticFacts(L, (a) => snapText(H, a))
    syncFullReview(L)
    H.init(L)
    writePhase(H, L)
    writeStatus(H, L)
    H.writeLauncher(CLI_PATH, 'audit-cli.mjs')
  })
  return { ok: true, state: path.resolve(stateArg), phase: L.phase, goal_version: L.goal.version }
}

// ---------------- reframe ----------------
function cmdReframe(o) {
  const stateArg = need(o, 'state')
  const goalContract = loadGoalContract(stateArg)
  const phase = checkPhaseLabel(need(o, 'phase'))
  const link = checkLinkRe(o.link)
  const sa = stageArgsOf(o)
  if (!sa && (!o.target || !o.target.length)) throw fail('--target が 1 つ以上要る')
  const bundle = o.lenses !== undefined ? lensesOf(o.lenses) : undefined
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const repo = sa ? runRepo(stateArg, o.repo) : path.resolve(o.repo ?? L.repo)
    if (!existsSync(repo)) throw fail(`--repo が存在しない: ${repo}`, { stop: 'blocked', cause: 'input', missing: [repo] })
    const targets = sa ? sa.layerTargets.map((t) => t.ref) : resolveFiles(o.target, repo)
    const contexts = sa ? [] : resolveFiles(o.context, repo)
    // --lenses を省けば観点も規則も保つ。
    const nextUserLenses = bundle ? bundle.lenses.map((l) => ({ ...l, origin: 'user' })) : L.user_lenses
    const nextRules = bundle ? bundle.rules : L.lens_rules
    if (sa && nextRules) throw fail('段の流れ（--layer-target）は --lenses の rules を受けない（層と重さは段の語彙で返す）')
    const nextLayerTargets = sa ? sa.layerTargets : null
    const prevSig = frameSigOf({ goalVersion: L.goal.version, userLenses: L.user_lenses, rules: rulesOf(L), link: L.link })
    const nextSig = frameSigOf({ goalVersion: goalContract.version, userLenses: nextUserLenses, rules: stageRules(nextLayerTargets) || nextRules, link })
    const kept = L.phase === phase && prevSig === nextSig
    if (kept) {
      L.repo = repo
      L.targets = targets
      L.contexts = contexts
      L.layer_targets = nextLayerTargets
      L.phase_start.reframes = (L.phase_start.reframes || 0) + 1
    } else {
      startPhase(L, { goalContract, targets, contexts, repo, lenses: bundle && bundle.lenses, rules: nextRules, phase, link, layerTargets: nextLayerTargets })
    }
    L.stage = sa ? sa.stage : null
    L.loom_call = sa ? sa.loomCall : null
    const { units, missing } = currentAssets(H, L, stateArg)
    if (sa && missing.length) throw fail('対象の表記を解けない', { stop: 'blocked', cause: 'input', missing })
    refresh(L, units)
    L.static = staticFacts(L, (a) => snapText(H, a))
    syncFullReview(L)
    writePhase(H, L)
    persist(H, L)
    return { ok: true, kept, phase: L.phase, goal_version: L.goal.version }
  })
}

// ---------------- 波の組み立て ----------------
function stageRows(L, step, inCallRows = 0) {
  const phaseAgents = L.agents.length - (L.phase_start ? L.phase_start.agents : 0) + inCallRows
  const budgetLeft = Math.max(0, L.config.max_agents_total - phaseAgents)
  const mk = (id, role, st) => ({ id, role, model: L.roles[role].model, effort: L.roles[role].effort, stage: st })
  if (step === 'plan') return { rows: budgetLeft >= 1 ? [mk('W1', 'planner', 'plan')] : [], bundles: null }
  if (step === 'unit_verify') return { rows: budgetLeft >= 1 ? [mk('W1', 'unit_verifier', 'unit_verify')] : [], bundles: null }
  if (step === FULL_REVIEW) return { rows: budgetLeft >= 1 ? [mk('W1', 'full_reviewer', FULL_REVIEW)] : [], bundles: null }
  if (step === 'file') {
    const todo = todoUnits(L)
    // 担当は context も読むので、詰める大きさは context の合計を引いた残り。残りが単位 1 つに満たなくても packUnitsTo が 1 単位ずつ詰める。
    const ctxBytes = contextUnits(L).reduce((n, a) => n + (a.bytes || 0), 0)
    const max = Math.max(0, lineOf(L.roles, READER_ROLES) - ctxBytes)
    const packs = packUnitsTo(todo, (id) => (L.assets[id] ? L.assets[id].bytes : 0), max)
    const cap = Math.min(C.LIMITS.maxAgents, budgetLeft, packs.length)
    const chosen = packs.slice(0, cap)
    const rows = chosen.map((_, i) => mk(`W${i + 1}`, 'file_reader', 'file'))
    const bundles = Object.fromEntries(chosen.map((ids, i) => [`W${i + 1}`, ids]))
    return { rows, bundles }
  }
  return { rows: [], bundles: null }
}

function advance(L) {
  for (let i = 0; i < 4; i++) {
    syncFullReview(L)
    if (!needPlan(L) && planWanted(L) && (L.plan_attempts.plan || 0) >= MAX_ATTEMPTS) {
      L.plan_skipped = true
      addEvent(L, { stage: 'plan', kind: 'plan_skipped', text: '呼ぶ側の観点があるため、試行上限の計画提案を飛ばして読み進める' })
      continue
    }
    break
  }
  return decide(L)
}

function stopWith(H, L, d) {
  L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
  L.questions = d.questions || []
  persist(H, L)
  const st = statusOf(L)
  return {
    stop: d.stop,
    reasons: d.reasons,
    questions: L.questions,
    ...(d.cause ? { cause: d.cause } : {}),
    ...(d.extra || {}),
    open_intents: st.intents.filter((i) => i.state === 'open').length,
    undecided: st.undecided,
    status_file: statusFileOf(L),
  }
}

// ---------------- next ----------------
function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (loadGoalContract(stateArg).version !== L.goal.version) throw fail('目標の版が監査の初期化時から変わった（先に reframe を実行する）')
    const { units, missing } = currentAssets(H, L, stateArg)
    if (missing.length) return stopWith(H, L, { stop: 'blocked', cause: 'input', reasons: ['対象または参照のファイルが読めない'], extra: { missing } })
    refresh(L, units)
    L.static = staticFacts(L, (a) => snapText(H, a))
    syncFullReview(L)

    // 開いた呼び出しがあれば冪等に同じ args を返す。
    if (L.pending) {
      H.save(L, { derive: deriveBoard })
      return { step: L.pending.step, call_id: L.pending.call_id, args: L.pending.args, estimate_agents: L.pending.workers.length }
    }

    // blocked(failure) からの再開なら環境の失敗の試行を戻す。
    if (L.stopped && L.stopped.stop === 'blocked' && L.stopped.cause === 'failure') {
      L.fail_streak = 0
      if (L.full_review && L.full_review.state === 'failed' && L.full_review.cause === 'lost') {
        L.full_review.state = 'open'
        L.full_review.reason = null
        L.full_review.cause = null
        addEvent(L, { stage: FULL_REVIEW, kind: 'full_review_reopened', text: '環境の失敗から再開するため全文レビューを開き直す' })
      }
      for (const a of Object.values(L.assets)) if (a.env_attempts) { a.attempts = Math.max(0, a.attempts - a.env_attempts); a.env_attempts = 0; if (a.state === 'disclosed') a.state = 'unseen' }
      L.stopped = null
    }

    // probe の答えが既に書かれていれば自動で取り込む。
    if (L.probe.pending_bundle) {
      const ans = readContract(stateArg, KIND.PROBE_ANSWER, { file: L.probe.pending_bundle.answer_file })
      if (ans) {
        const r = applyProbeAnswer(L, ans, (a) => snapText(H, a))
        if (r.problems.length) throw fail('probe の答えが照合を通らない', { problems: r.problems })
      }
    }

    const d = advance(L)
    if (d.stop) return stopWith(H, L, d)

    // 全体の段は probe への問いの束を契約ファイルに書き出して返す。
    if (!isWorkflowStep(d.step)) {
      if (L.probe.pending_bundle) {
        persist(H, L)
        const pb = L.probe.pending_bundle
        return { step: d.step, bundle_id: pb.id, stage_label: pb.stage_label, query_file: pb.query_file, answer_file: pb.answer_file }
      }
      const q = buildProbeQuery(L)
      if (!q) return stopWith(H, L, decide(L))
      H.writeContract(q.query_file, q.data)
      L.probe.pending_bundle = { id: q.bundle_id, stage_label: q.stage_label, query_file: q.query_file, answer_file: q.answer_file, intent_ids: q.intent_ids }
      L.stopped = null
      L.questions = []
      persist(H, L)
      return { step: d.step, bundle_id: q.bundle_id, stage_label: q.stage_label, query_file: q.query_file, answer_file: q.answer_file }
    }

    // Workflow の呼び出しを開く。
    const { rows, bundles } = stageRows(L, d.step)
    if (!rows.length) return stopWith(H, L, { stop: 'limit', reasons: ['起動数の上限に達したため波を開けない'] })
    L.wave_seq += 1
    const callId = `C${L.calls.length + 1}`
    const cli = H.writeLauncher(CLI_PATH, 'audit-cli.mjs')
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli }
    const hints = H.hints().filter((h) => !L.hints_read.includes(h.id))
    L.pending = {
      call_id: callId, step: d.step, wave_id: L.wave_seq, workers: rows,
      launched: [{ id: L.wave_seq, step: d.step, workers: rows }],
      next: null, bundles, taken: {}, done_tasks: {},
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: d.step === FULL_REVIEW ? [] : hints.map((h) => h.id),
      args, events_at: L.events.length, opened_at: Date.now(), rows_total: rows.length,
    }
    L.stopped = null
    L.questions = []
    H.removeContract(statusFileOf(L))
    H.save(L, { derive: deriveBoard })
    return { step: d.step, call_id: callId, args, estimate_agents: rows.length }
  })
}

// ---------------- import-probe ----------------
function cmdImportProbe(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const pb = L.probe.pending_bundle
    if (!pb) throw fail('取り込む問いの束が台帳に開いていない')
    if (o.bundle && o.bundle !== pb.id) throw fail(`bundle が違う: 開いているのは ${pb.id}、受け取ったのは ${o.bundle}`)
    const ans = readContract(stateArg, KIND.PROBE_ANSWER, { file: pb.answer_file })
    if (!ans) throw fail(`probe の答えが見つからない: out/probe/${pb.answer_file}`)
    const r = applyProbeAnswer(L, ans, (a) => snapText(H, a))
    if (r.problems.length) throw fail('probe の答えが照合を通らない', { problems: r.problems })
    persist(H, L)
    return { ok: true, bundle_id: pb.id, imported: L.probe.imported.length }
  })
}

// ---------------- 波の締めと ingest ----------------
const progressOf = (step) => (step === FULL_REVIEW ? 'always' : step === 'file' ? 'submits' : 'accepted')
function failFullReview(L, reason, cause) {
  L.full_review.state = 'failed'
  L.full_review.cause = cause
  L.full_review.reason = reason
  addEvent(L, { stage: FULL_REVIEW, kind: 'full_review_failed', text: reason })
}

function closeWave(L, { env = false, lost = false } = {}) {
  const P = L.pending
  if (!P) return
  if (P.step === FULL_REVIEW && L.full_review && L.full_review.state === 'open') {
    if (lost) {
      failFullReview(L, '全文レビューの役が返らなかった', 'lost')
    } else if (P.claims > 0 && P.accepted === 0) {
      L.full_review.attempts = (L.full_review.attempts || 0) + 1
      addEvent(L, { stage: FULL_REVIEW, kind: 'missing_full_review', text: '全文レビューの担当が提出されなかった' })
      if (L.full_review.attempts >= MAX_ATTEMPTS) {
        failFullReview(L, '全文レビューが提出されないまま試行上限に達した', 'unsubmitted')
      }
    }
  } else if (P.step === 'file') {
    for (const [wid, taskIds] of Object.entries(P.taken || {})) {
      const done = new Set(P.done_tasks[wid] || [])
      for (const id of taskIds) {
        if (done.has(id)) continue
        const a = L.assets[id]
        if (!a || a.state !== 'unseen') continue
        a.attempts = (a.attempts || 0) + 1
        if (env) a.env_attempts = (a.env_attempts || 0) + 1
        addEvent(L, { stage: 'file', kind: 'missing_file', text: `単位 ${id} が取ったまま提出されなかった`, unit: id })
        if (a.attempts >= MAX_ATTEMPTS) { a.state = 'disclosed'; a.reason = '取ったまま提出されず試行上限に達した' }
      }
    }
  } else if (P.step === 'plan' || P.step === 'unit_verify') {
    if (P.claims > 0 && P.accepted === 0) {
      L.plan_attempts[P.step] = (L.plan_attempts[P.step] || 0) + 1
      addEvent(L, { stage: P.step, kind: `missing_${P.step}`, text: `${P.step} の担当が取ったまま提出されなかった` })
    }
  }
}

function promoteWave(L, P) {
  if (!P.next) return
  closeWave(L, { env: false, lost: false })
  P.progressed = P.progressed || P.submits > 0 || P.accepted > 0
  P.prev_submits = (P.prev_submits || 0) + (P.submits || 0)
  P.step = P.next.step
  P.wave_id = P.next.wave_id
  P.workers = P.next.workers
  P.bundles = P.next.bundles
  P.taken = {}
  P.done_tasks = {}
  P.principle_reads = {} // 原則を読んだ記録は波ごと。前の波の読みで次の波の計画が原則を挙げられない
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
    closeWave: (X, info) => {
      rejected = X.events.slice(X.pending.events_at || 0).filter((e) => e.kind === 'rejected_output').map((e) => e.text)
      closeWave(X, info)
    },
    derive: deriveBoard,
  })
  writeStatus(H, L)
  return { ok: true, rejected }
}

// ---------------- claim ----------------
function nextWaveOrHalt(L, P) {
  if (Date.now() - (P.opened_at || 0) > C.LIMITS.timeoutMs - C.LIMITS.agentTimeoutMs) {
    return { halt: true, halt_kind: 'time', reason: '呼び出しの時間上限に近づいた' }
  }
  const d = advance(L)
  if (d.stop) return { halt: true, halt_kind: 'stop', reason: d.reasons[0] || d.stop }
  if (!isWorkflowStep(d.step)) {
    return { halt: true, halt_kind: 'stop', reason: '全体の段（probe）へ移るため呼び出しを終える' }
  }
  if (P.next && P.next.step === d.step) return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
  const { rows, bundles } = stageRows(L, d.step, P.rows_total || 0)
  if (!rows.length) return { halt: true, halt_kind: 'limit', reason: '起動数の上限（max_agents_total）に達した' }
  if ((P.rows_total || 0) + rows.length > C.LIMITS.maxAgents) {
    return { halt: true, halt_kind: 'rows', reason: '1 呼び出しの起動数の上限に達した' }
  }
  L.wave_seq += 1
  P.rows_total = (P.rows_total || 0) + rows.length
  P.next = { wave_id: L.wave_seq, step: d.step, workers: rows, bundles }
  return { next_wave: { id: P.next.wave_id, rows: P.next.workers } }
}

function cmdClaim(o) {
  const H = ledgerOf(o)
  return H.claim(o, {
    validate,
    take: (L, P, { at, w }) => {
      if (at === 'old') return { ok: true, done: true }
      if (at === 'next') promoteWave(L, P)
      const d = advance(L)
      if (d.step !== P.step) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }

      const done = new Set(P.done_tasks[w.id] || [])
      const sc = submitCmd(P.args.state, P.call_id, w, P.args.cli)
      const activeHints = H.hints().filter((h) => (P.hints || []).includes(h.id)).map((h) => h.text)

      if (P.step === 'file') {
        const ids = (P.bundles && P.bundles[w.id]) || []
        const todo = ids.filter((id) => !done.has(id) && L.assets[id] && L.assets[id].state === 'unseen')
        if (!todo.length) {
          const anyLeft = Object.entries(P.bundles || {}).some(([wid, bs]) => bs.some((id) => !(P.done_tasks[wid] || []).includes(id) && L.assets[id] && L.assets[id].state === 'unseen'))
          return { ok: true, done: true, ...(anyLeft ? {} : nextWaveOrHalt(L, P)) }
        }
        P.taken[w.id] = todo
        P.claims += 1
        const context = contextUnits(L).map((a) => ({ id: a.id, path: a.path, file: a.file, start: a.start, end: a.end }))
        const tasks = todo.map((id) => {
          const a = L.assets[id]
          return {
            id, kind: 'file', unit: { id: a.id, path: a.path, file: a.file, start: a.start, end: a.end },
            lenses: lensesFor(L).map((l) => ({ id: l.id, name: l.name, procedure: l.procedure, ...(C.arr(l.seeds).length ? { principles: C.arr(l.seeds).map((x) => x.principle) } : {}) })),
            obligations: obligations(L), hints: activeHints, context,
            ...rulesFor(L),
            result_path: H.resultPath(P.call_id, w.id, id),
          }
        })
        return { ok: true, tasks, submit_cmd: sc }
      }

      const taskId = P.step
      if (done.has(taskId)) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
      P.taken[w.id] = [taskId]
      P.claims += 1
      return {
        ok: true,
        tasks: [{ id: taskId, kind: P.step, result_path: H.resultPath(P.call_id, w.id, taskId) }],
        submit_cmd: sc,
      }
    },
  })
}

// ---------------- query ----------------
function cmdQuery(o) {
  const H = ledgerOf(o)
  return H.query(o, {
    validate,
    inputs: (L, P) => {
      if (P.step === 'file') throw fail('ファイルの段は他の役の書き込みを読まないため query を拒む')
      if (P.step === FULL_REVIEW) {
        const scope = fullReviewScope(L)
        const units = [...scope.read.map((id) => L.assets[id]), ...contextUnits(L)].filter(Boolean).map((a) => ({
          id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, context: !!a.context,
        }))
        return {
          ok: true,
          inputs: {
            goal: L.goal.text,
            items: L.goal.items.map((x) => ({ id: x.id, text: x.text })),
            criteria: L.goal.criteria.map((x) => ({ id: x.id, text: x.text })),
            constraints: L.goal.constraints.map((x) => ({ id: x.id, text: x.text })),
            units,
            ...rulesFor(L),
          },
        }
      }
      const index = Object.values(L.assets).filter((a) => !a.context).map((a) => ({
        id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, heading: a.heading, trail: a.trail, kind: a.kind,
      }))
      if (P.step === 'plan') {
        return {
          ok: true,
          inputs: {
            goal: L.goal.text,
            items: L.goal.items.map((x) => ({ id: x.id, text: x.text })),
            criteria: L.goal.criteria.map((x) => ({ id: x.id, text: x.text })),
            constraints: L.goal.constraints.map((x) => ({ id: x.id, text: x.text })),
            given_lenses: [...STANDARD_LENSES, ...L.user_lenses].map((l) => ({ id: l.id, name: l.name, procedure: l.procedure })),
            principle_index: principleIndex(loadPrinciples()),
            index,
            ...(L.plan ? { previous_plan: L.plan, defects: L.plan_defects.map((d, i) => ({ index: i, ...d })), answers: L.answers } : {}),
          },
        }
      }
      if (P.step === 'unit_verify') {
        return { ok: true, inputs: { lenses: unverifiedPlanLenses(L), index } }
      }
      throw fail(`query に対応していない段: ${P.step}`)
    },
  })
}

// ---------------- principle ----------------
// 原則の本文を渡し、読んだ記録を残す。記録は計画の段の今の波の worker ごと（plan の submit が「読んでいない原則」を弾く根拠）。
function cmdPrinciple(o) {
  const H = ledgerOf(o)
  const call = need(o, 'call')
  const worker = need(o, 'worker')
  const name = need(o, 'name')
  return H.withLock(() => {
    const L = H.load(validate)
    const P = L.pending
    try { pendingWorker(P, { call, worker }) } catch (e) { throw fail(e.message) }
    if (P.step !== 'plan') throw fail(`原則を読めるのは計画の段だけ（今は ${P.step}）`)
    const r = principleBody(loadPrinciples(), name)
    if (!r.ok) throw fail(r.reason)
    P.principle_reads = P.principle_reads || {}
    const got = (P.principle_reads[worker] = P.principle_reads[worker] || [])
    if (!got.includes(name)) got.push(name)
    H.save(L)
    return { ok: true, name: r.name, body: r.body }
  })
}

// ---------------- submit ----------------
function fullReviewProblems(L, rep, H) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  if ('guarantees' in rep || 'premises' in rep) p.push('全文レビューでは guarantees・premises を書かない')
  const obIds = obligations(L).map((x) => x.id)
  const scope = fullReviewScope(L)
  const allowed = new Set([...scope.read, ...contextUnits(L).map((a) => a.id)])
  const textOf = (u) => snapText(H, L.assets[u])
  if (!Array.isArray(rep.findings)) p.push('findings が配列でない')
  C.arr(rep.findings).forEach((f, i) => {
    const w = `findings[${i}]`
    if (!f || typeof f !== 'object') { p.push(`${w} が object でない`); return }
    const first = C.arr(f.locations)[0]
    const at = first && L.assets[first.unit] ? layersAt(L, L.assets[first.unit].path) : null
    p.push(...findingFieldProblems(f, w, { obligationIds: obIds, requireObligation: true, layers: at || usableLayers(L), severities: severitiesOf(L) }))
    p.push(...locationProblems(f.locations, w, allowed, textOf))
  })
  if (rep.references !== undefined && !Array.isArray(rep.references)) p.push('references が配列でない')
  C.arr(rep.references).forEach((r, i) => {
    const w = `references[${i}]`
    if (!r || typeof r !== 'object') { p.push(`${w} が object でない`); return }
    if (!C.isStr(r.claim)) p.push(`${w}: claim が空`)
    p.push(...locationProblems(r.locations, w, allowed, textOf))
  })
  return p
}

function cmdSubmit(o) {
  const H = ledgerOf(o)
  const taskId = need(o, 'task')
  const out = H.submit({ call: need(o, 'call'), worker: need(o, 'worker'), task: taskId }, {
    validate,
    accept: (L, P, w, result) => {
      const taken = P.taken[w.id] || []
      const done = P.done_tasks[w.id] || (P.done_tasks[w.id] = [])
      if (!taken.includes(taskId) || done.includes(taskId)) throw fail(`取っていないか出し終えた担当の提出: ${taskId}`)
      P.submits += 1

      const reject = (problems, onDrop) => {
        addEvent(L, { stage: P.step, kind: 'rejected_output', text: problems.join(' / '), unit: P.step === 'file' ? taskId : null })
        const dropped = onDrop()
        if (dropped) done.push(taskId)
        return { ok: false, problems, dropped }
      }

      if (result === null) {
        return reject([NO_RESULT], () => {
          if (P.step === 'file') {
            const a = L.assets[taskId]
            a.attempts = (a.attempts || 0) + 1
            if (a.attempts >= MAX_ATTEMPTS) { a.state = 'disclosed'; a.reason = NO_RESULT; return true }
            return false
          }
          if (P.step === FULL_REVIEW) {
            L.full_review.attempts = (L.full_review.attempts || 0) + 1
            if (L.full_review.attempts >= MAX_ATTEMPTS) { failFullReview(L, NO_RESULT, 'rejected'); return true }
            return false
          }
          L.plan_attempts[P.step] = (L.plan_attempts[P.step] || 0) + 1
          return L.plan_attempts[P.step] >= MAX_ATTEMPTS
        })
      }

      if (P.step === 'file') {
        const a = L.assets[taskId]
        const text = snapText(H, a)
        const ps = checkFileResult(result, { unitText: text, lenses: lensesFor(L), obligationIds: obligations(L).map((x) => x.id), layers: layersAt(L, a.path) || usableLayers(L), severities: severitiesOf(L) })
        if (ps.length) {
          return reject(ps, () => {
            a.attempts = (a.attempts || 0) + 1
            if (a.attempts >= MAX_ATTEMPTS) { a.state = 'disclosed'; a.reason = ps.join(' / '); return true }
            return false
          })
        }
        const rver = readVersion(L)
        const readId = `R-${L.cycle}-${sha(canon([a.id, a.hash, rver, L.rev])).slice(0, 8)}`
        a.state = 'seen'
        a.read = { id: readId, cycle: L.cycle, hash: a.hash, lens_version: rver, seen: result.seen }
        for (const f of factsOf(a, readId, result, lensesFor(L))) if (!L.facts.some((x) => x.id === f.id)) L.facts.push(f)
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === FULL_REVIEW) {
        const ps = fullReviewProblems(L, result, H)
        if (ps.length) {
          return reject(ps, () => {
            L.full_review.attempts = (L.full_review.attempts || 0) + 1
            if (L.full_review.attempts >= MAX_ATTEMPTS) { failFullReview(L, ps.join(' / '), 'rejected'); return true }
            return false
          })
        }
        const readId = `FR-${L.cycle}-${sha(canon([L.full_review.sig, L.rev])).slice(0, 8)}`
        L.full_review.state = 'read'
        L.full_review.read_id = readId
        for (const f of C.arr(result.findings)) {
          const locs = f.locations.map((l) => { const a = L.assets[l.unit]; return { unit: a.id, path: a.path, file: a.file, start: a.start, end: a.end, quote: l.quote } })
          const fid = factId('finding', [FULL_REVIEW, readId, norm(locs[0].quote), norm(f.claim)])
          if (!L.facts.some((x) => x.id === fid)) {
            L.facts.push({
              id: fid, type: 'finding', origin: FULL_REVIEW, read: readId,
              unit: locs[0].unit, path: locs[0].path, paths: [...new Set(locs.map((x) => x.path))],
              file: locs[0].file, start: locs[0].start, end: locs[0].end,
              claim: f.claim, quote: locs[0].quote, obligation: f.obligation,
              confidence: f.confidence, severity: f.severity, layer: f.layer,
              claim_kind: f.claim_kind, evidence_level: f.evidence_level,
              locations: locs.map(({ unit, file, start, end, quote }) => ({ unit, file, start, end, quote })),
            })
          }
        }
        for (const r of C.arr(result.references)) {
          const locs = r.locations.map((l) => { const a = L.assets[l.unit]; return { unit: a.id, path: a.path, file: a.file, start: a.start, end: a.end, quote: l.quote } })
          const fid = factId('reference', [FULL_REVIEW, readId, norm(locs[0].quote), norm(r.claim)])
          if (!L.facts.some((x) => x.id === fid)) {
            L.facts.push({ id: fid, type: 'reference', origin: FULL_REVIEW, read: readId, unit: locs[0].unit, path: locs[0].path, paths: [...new Set(locs.map((x) => x.path))], file: locs[0].file, start: locs[0].start, end: locs[0].end, claim: r.claim, quote: locs[0].quote, locations: locs.map(({ unit, file, start, end, quote }) => ({ unit, file, start, end, quote })) })
          }
        }
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === 'plan') {
        const goalItems = [...L.goal.items, ...L.goal.criteria]
        const ctx = {
          lensesGiven: L.user_lenses.length > 0,
          givenLensIds: [...STANDARD_LENSES, ...L.user_lenses].map((l) => l.id),
          goalItemIds: goalItems.map((x) => x.id),
          goalTexts: Object.fromEntries(goalItems.map((x) => [x.id, x.text])),
          constraintIds: [...L.goal.criteria, ...L.goal.constraints].map((x) => x.id),
          defectCount: L.plan_defects.length,
          defectKinds: L.plan_defects.map((d) => d.kind),
          principleNames: principleIndex(loadPrinciples()).map((x) => x.name),
          principleReads: C.arr(P.principle_reads && P.principle_reads[w.id]),
        }
        const ps = [...C.checkPlan(result, ctx), ...planAdviceProblems(result)]
        if (ps.length) {
          return reject(ps, () => {
            L.plan_attempts.plan = (L.plan_attempts.plan || 0) + 1
            return L.plan_attempts.plan >= MAX_ATTEMPTS
          })
        }
        // no_target の応答は target_gaps に積む。
        const noTargets = C.arr(result.defect_responses).filter((r) => r.action === 'no_target')
        for (const nt of noTargets) {
          const def = L.plan_defects[nt.defect_index]
          if (def) L.target_gaps.push({ id: def.id, goal_id: def.goal_id || '', reason: nt.reason })
        }
        if (L.plan) { L.plan_history.push(L.plan); L.plan_round += 1 }
        L.plan = result
        // 受け入れた計画で試行を戻す。戻さないと、初回の落ちが再計画の試行の上限を食う。
        L.plan_attempts.plan = 0
        L.plan_defects = []
        L.plan_replan = false
        L.lenses = [...STANDARD_LENSES, ...L.user_lenses, ...C.arr(result.lenses).map((l) => ({ ...l, origin: 'plan' }))]
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      if (P.step === 'unit_verify') {
        const want = unverifiedPlanLenses(L)
        const ps = []
        if (!Array.isArray(result.lenses)) ps.push('lenses が配列でない')
        const got = new Map()
        for (const x of C.arr(result.lenses)) {
          if (!x || typeof x !== 'object') { ps.push('lenses の要素が object でない'); continue }
          got.set(x.unit_id, x)
        }
        for (const u of want) {
          const rep = got.get(u.id)
          if (!rep) { ps.push(`観点 ${u.id} の検証結果が無い`); continue }
          ps.push(...C.checkUnitVerdict(rep, u.id, u.goals, C.unitText(u)))
        }
        if (ps.length) {
          return reject(ps, () => {
            L.plan_attempts.unit_verify = (L.plan_attempts.unit_verify || 0) + 1
            return L.plan_attempts.unit_verify >= MAX_ATTEMPTS
          })
        }
        const defects = []
        for (const u of want) {
          const rep = got.get(u.id)
          const ds = C.unitDefects(rep, u.id, u.goals)
          if (!ds.length) L.plan_verdicts[C.unitKey(u)] = true
          else {
            for (const d of ds) {
              L.defect_seq += 1
              defects.push({ id: `P${L.defect_seq}`, ...d })
            }
          }
        }
        L.plan_defects = defects
        done.push(taskId)
        P.accepted += 1
        return { ok: true, problems: [], dropped: false }
      }

      throw fail(`submit に対応していない段: ${P.step}`)
    },
  })
  return out
}

// ---------------- answer / config / hint / status ----------------
function cmdAnswer(o) {
  const id = need(o, 'id')
  const text = need(o, 'text')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const b = board(L)
    const validIds = new Set([
      ...(L.plan && Array.isArray(L.plan.questions) ? L.plan.questions.map((q) => q.id) : []),
      ...L.plan_defects.map((d) => d.id),
      ...L.target_gaps.map((g) => g.id),
      ...b.groups.map((g) => g.id),
      ...b.findings.list.map((f) => f.id),
      'attempts:plan',
      'attempts:unit_verify',
    ])
    if (!validIds.has(id)) throw fail(`台帳に無い回答の id: ${id}`)
    const ansId = `N${L.answers.length + 1}`
    L.answers.push({ id: ansId, target: id, text })
    const isPlanQuestion = !!(L.plan && Array.isArray(L.plan.questions) && L.plan.questions.some((q) => q.id === id))
    const isPlanDefect = L.plan_defects.some((d) => d.id === id) || L.target_gaps.some((g) => g.id === id)
    if (id === 'attempts:plan') L.plan_attempts.plan = 0
    else if (id === 'attempts:unit_verify') L.plan_attempts.unit_verify = 0
    else if (isPlanQuestion || isPlanDefect) {
      const line = `${id} への回答: ${text.replace(/\s+/g, ' ').trim()}`
      L.goal.decisions.push({ id: `K${L.goal.decisions.length + 1}`, text: line, cites: [] })
      const used = new Set([...L.goal.items, ...L.goal.criteria, ...L.goal.constraints].map((x) => x.id))
      let n = 1
      while (used.has(`A${n}`)) n += 1
      L.goal.constraints.push({ id: `A${n}`, text: line, cites: [{ source: 'decisions', quote: line }] })
      if (isPlanDefect) {
        if (L.plan_round > PLAN_ROUNDS) L.plan_round = PLAN_ROUNDS
        L.plan_replan = true
      }
    }
    L.stopped = null
    L.questions = []
    persist(H, L)
    H.log({ kind: 'answer', decision: `answer ${id}`, pointers: [`id:${ansId}`] })
    return { ok: true, id: ansId, next: 'next を流す' }
  })
}

function cmdConfig(o) {
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    const changed = []
    if (o['max-cycles'] !== undefined) { L.config.max_cycles = posInt(o['max-cycles'], 'max-cycles'); changed.push(`max_cycles=${L.config.max_cycles}`) }
    if (o['max-agents-total'] !== undefined) { L.config.max_agents_total = posInt(o['max-agents-total'], 'max-agents-total'); changed.push(`max_agents_total=${L.config.max_agents_total}`) }
    if (!changed.length) throw fail('変更する上限（--max-cycles・--max-agents-total）が指定されていない')
    L.stopped = null
    const cfgId = `CFG${L.events.length + 1}`
    addEvent(L, { stage: 'config', kind: 'config_updated', text: changed.join(', '), ref: cfgId })
    const ev = L.events.at(-1)
    persist(H, L)
    H.log({ kind: 'limit', decision: `config ${changed.join(' ')}`, pointers: [`id:${ev.id}`] })
    return { ok: true, config: L.config }
  })
}

function cmdHint(o) {
  const H = ledgerOf(o)
  const id = H.addHint(need(o, 'text'))
  return { ok: true, id }
}

function cmdStatus(o) {
  const H = ledgerOf(o)
  const L = H.load(validate)
  return statusOf(L)
}

// ---------------- record（docs/design/loom-p2-stage-driver.md「audit の record」） ----------------
// 再現の結果は、記録の呼び出しと同じ（段・入り・周・手）の再現の呼び出しで流した verify の status だけから取る。
// 再現の部分を持たない手では渡さないので、振る舞いの指摘は根拠の段 4 以上のときだけ required に入る。
function reproStatusFor(stateArg, call) {
  const todo = readTodo(stateArg)
  const run = todo && readContract(stateArg, KIND.LOOM_RUN, { file: `run-${todo.run}.json` })
  const calls = run ? run.calls : []
  const c = calls.find((x) => x.id === call)
  if (!c) throw fail(`呼び出し ${call} が今の run の LOOM_RUN.calls に無い`)
  const vs = readContract(stateArg, KIND.VERIFY_STATUS)
  const r = vs && vs.loom_call ? calls.find((x) => x.id === vs.loom_call) : null
  const same = r && r.part === 'repro' && ['stage', 'entry', 'round', 'hand'].every((k) => r[k] === c[k])
  return same ? vs : null
}
// 層は指摘の path（表記）が属する層、重さは FINDING_SEVERITIES の綴り（小文字）にそろえる。
function recordFinding(L, f) {
  const p = C.arr(f.paths)[0]
  const at = p ? layersAt(L, p) : []
  if (at.length !== 1) throw fail(`指摘 ${f.id} の path ${p} が --layer-target の表記に無い`)
  const severity = String(f.severity || '').toLowerCase()
  if (!FINDING_SEVERITIES.includes(severity)) throw fail(`指摘 ${f.id} の重さ ${f.severity} が ${FINDING_SEVERITIES.join('・')} のどれでもない`)
  return { layer: at[0], severity, claim: f.claim, path: p, quote: f.quote }
}
function cmdRecord(o) {
  const stateArg = need(o, 'state')
  const phase = checkPhaseLabel(need(o, 'phase'))
  const stage = stageIdOf(o)
  const call = loomCallOf(o)
  const L = ledgerOf(o).load(validate)
  if (!L.layer_targets) throw fail('段の流れの台帳でない（--layer-target で init・reframe してから record を流す）')
  if (L.phase !== phase) throw fail(`台帳の phase が ${L.phase} で、--phase ${phase} の対象の表記を持たない`)
  const st = readContract(stateArg, KIND.AUDIT_STATUS, { file: `status-${phase}.json` })
  if (!st || !st.stopped || st.stopped.stop !== 'complete') throw fail(`out/audit/status-${phase}.json が無いか complete でない（検査を終えてから record を流す）`)
  const findings = classifyFindings(st, reproStatusFor(stateArg, call)).required.map((f) => recordFinding(L, f))
  openLedger(import.meta.url, stateArg, { stage }).writeFindings({ call, method: 'llm', findings })
  return { ok: true, phase, stage, call, findings: findings.length }
}

const COMMANDS = {
  init: cmdInit,
  record: cmdRecord,
  reframe: cmdReframe,
  next: cmdNext,
  ingest: cmdIngest,
  'import-probe': cmdImportProbe,
  claim: cmdClaim,
  query: cmdQuery,
  submit: cmdSubmit,
  principle: cmdPrinciple,
  answer: cmdAnswer,
  config: cmdConfig,
  hint: cmdHint,
  status: cmdStatus,
}

export function main(argv) {
  const [cmd, ...rest] = argv || []
  if (!cmd || !Object.hasOwn(COMMANDS, cmd)) return { code: 2, output: { ok: false, error: `知らないコマンド: ${cmd || '(空)'}（使えるのは ${Object.keys(COMMANDS).join('・')}）` } }
  try {
    const o = parse(cmd, rest)
    return { code: 0, output: COMMANDS[cmd](o) }
  } catch (e) {
    if (e instanceof LedgerError) {
      const code = e.extra && e.extra.busy ? 3 : 2
      return { code, output: { ok: false, error: e.message, ...(e.extra || {}) } }
    }
    return { code: 1, output: { ok: false, error: String((e && e.message) || e) } }
  }
}

export function runMain(argv = process.argv.slice(2)) {
  const { code, output } = main(argv)
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  process.exitCode = code
}

if (process.argv[1] && path.resolve(process.argv[1]) === CLI_PATH) runMain()
