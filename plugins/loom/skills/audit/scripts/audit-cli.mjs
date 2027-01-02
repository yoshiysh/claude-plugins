// audit の CLI（references/design.md「CLI」「次の 1 手と波」「全体の段と probe の契約」）。
// 台帳と契約ファイルは ledger の openLedger・readContract だけで読み書きし、stateDir の値を node:fs に渡さない（INV-2）。
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FINDING_SEVERITIES, KIND, LAYER_IDS, LedgerError, MAX_ATTEMPTS, STAGE_IDS, addEvent, assertProcessOk, canon, fenceMask, findingsFile, followupsFile, goalVerified, layerQuoteProblem, lineOf, norm, openLedger, packUnitsTo, pendingWorker, quoteProblem, readContract, readParentRef, readRun, reopenGroundOf, resolveCrateBin, sq, submitCmd,
} from '../../ledger/scripts/api.mjs'
import { loadPrinciples, principleBody, principleIndex } from './principles.mjs'
import {
  C, DEFAULT_CONFIG, FULL_REVIEW, NEEDS, PLAN_ROUNDS, READER_ROLES, STANDARD_LENSES, affectedItems, applyProbeAnswer, board, buildProbeQuery, checkFileResult,
  dropOpenGoalJudgments,
  basisList, basisOf, contextUnits, contextUnitsFor, decide, frameUnitVersion, graphHintsFor, lensSetVersion, factId, factsOf, findingFieldProblems, frameSigOf, fullReviewScope, goalText, graphLeadsFromScan, layerFilesProblems, ledgerProblems, lensRulesProblems, lensesFor,
  locationProblems, needPlan, needProblem, newLedger, obligations, phaseOf, planWanted, rangeText, readDeps, refresh, rereadStale, setStatic, sha, splitAssets, startPhase, staticFacts,
  planAdviceProblems, restoreFrame, restoreRun, saveFrame, statusOf, syncFullReview, targetLenses, todoUnits, unverifiedPlanLenses, rulesFor, usableLayers, unitLayers, layersFor,
  closeTrace, openTrace, traceClaim, traceOf, traceRedrive, traceSubmit,
} from './audit-core.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = fileURLToPath(import.meta.url)
const PHASE_FILE = 'phase.json'
const PHASE_RE = /^[a-z0-9_-]+$/
const NO_RESULT = '結果のファイルが無いか JSON でない'
const WORKFLOW_STEPS = new Set(['plan', 'unit_verify', FULL_REVIEW, 'file'])
const isWorkflowStep = (s) => WORKFLOW_STEPS.has(s)

const REPEAT = new Set(['target', 'context', 'previous'])
const FLAGS = {
  candidates: ['target', 'previous'],
  init: ['state', 'target', 'context', 'repo', 'lenses', 'roles', 'seeds', 'max-cycles', 'max-agents-total', 'phase', 'link', 'layer-files', 'stage', 'stage-hand', 'graph'],
  reframe: ['state', 'phase', 'target', 'context', 'repo', 'lenses', 'link', 'layer-files', 'stage', 'stage-hand', 'graph'],
  next: ['state'],
  ingest: ['state', 'call', 'result'],
  'import-probe': ['state', 'bundle'],
  'write-findings': ['state', 'stage', 'run', 'entry', 'round', 'hand'],
  claim: ['state', 'call', 'worker', 'wave', 'model', 'effort', 'stage'],
  query: ['state', 'call', 'worker', 'task'],
  submit: ['state', 'call', 'worker', 'task'],
  principle: ['state', 'call', 'worker', 'name'],
  answer: ['state', 'id', 'text'],
  config: ['state', 'max-cycles', 'max-agents-total'],
  hint: ['state', 'text'],
  status: ['state'],
  trace: ['state'],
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
const checkStageArg = (v) => {
  if (v === undefined || v === null) return null
  if (!STAGE_IDS.includes(v)) throw fail(`--stage が段の外: ${v}（段は ${STAGE_IDS.join('・')}）`)
  return v
}
const checkGraphArg = (v) => {
  if (v === undefined || v === null) return true
  if (v === 'on') return true
  if (v === 'off') return false
  throw fail(`--graph は on か off で指定する: ${v}`)
}
// 層ごとの path の列を repo からの相対にする（--layer-files と --stage-hand の 1 つの規則）。読めない path は missing に足す。
// keep と等しい値はファイルでなく名前（goal_text_rel）なので、解決せずに残す。
function relLayerFiles(map, repo, missing, keep = null) {
  const out = {}
  for (const [layer, list] of Object.entries(map)) {
    const rels = []
    for (const p of list) {
      if (keep !== null && p === keep) { if (!rels.includes(p)) rels.push(p); continue }
      const abs = path.resolve(repo, p)
      if (!existsSync(abs)) { missing.push(abs); continue }
      const rel = path.relative(repo, abs) || path.basename(abs)
      if (!rels.includes(rel)) rels.push(rel)
    }
    out[layer] = rels
  }
  return out
}
function layerFilesOf(raw, repo) {
  if (raw === undefined) return null
  let data
  try { data = JSON.parse(raw) } catch (e) { throw fail(`--layer-files を JSON として読めない（${e.message}）`) }
  const ps = layerFilesProblems(data)
  if (ps.length) throw fail(`--layer-files が不正: ${ps.join(' / ')}`)
  const missing = []
  const out = relLayerFiles(data, repo, missing)
  if (missing.length) throw fail('--layer-files に読めないファイルがある', { stop: 'blocked', cause: 'input', missing })
  return out
}
// --stage-hand（loom が段の LLM の手に載せる印）。層ごとの照らす先と対象を、--layer-files と同じ規則で repo からの相対にする。
function stageHandOf(raw, repo, goalContract) {
  if (raw === undefined) return null
  let data
  try { data = JSON.parse(raw) } catch (e) { throw fail(`--stage-hand を JSON として読めない（${e.message}）`) }
  const SHAPE = '--stage-hand は { frame, runnable, goal_text_rel, basis: { 層: [path] }, targets: { 層: [path] }, shared?: [path], goal_rows?: true }'
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(SHAPE)
  const extra = Object.keys(data).filter((k) => !['frame', 'runnable', 'goal_text_rel', 'basis', 'targets', 'shared', 'goal_rows'].includes(k))
  if (extra.length) throw fail(`${SHAPE}。知らない欄: ${extra.join('・')}`)
  if (!C.isStr(data.frame)) throw fail(`${SHAPE}。frame が空`)
  if (typeof data.runnable !== 'boolean') throw fail(`${SHAPE}。runnable が真偽値でない`)
  if (!C.isStr(data.goal_text_rel)) throw fail(`${SHAPE}。goal_text_rel が空`)
  if (data.goal_rows !== undefined && data.goal_rows !== true) throw fail(`${SHAPE}。goal_rows は true だけ`)
  const missing = []
  const relOf = (key) => {
    const m = data[key]
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw fail(`${SHAPE}。${key} が object でない`)
    for (const [layer, list] of Object.entries(m)) {
      if (!LAYER_IDS.includes(layer)) throw fail(`--stage-hand の ${key} に知らない層: ${layer}`)
      if (!Array.isArray(list) || list.some((p) => !C.isStr(p))) throw fail(`--stage-hand の ${key}.${layer} が path の配列でない`)
    }
    return relLayerFiles(m, repo, missing, data.goal_text_rel)
  }
  const basisRel = relOf('basis')
  const targetsRel = relOf('targets')
  if (data.shared !== undefined && (!Array.isArray(data.shared) || data.shared.some((p) => !C.isStr(p)))) throw fail(`${SHAPE}。shared が path の配列でない`)
  const { shared } = relLayerFiles({ shared: data.shared || [] }, repo, missing, data.goal_text_rel)
  if (missing.length) throw fail('--stage-hand に読めないファイルがある', { stop: 'blocked', cause: 'input', missing })
  return {
    frame: data.frame, runnable: data.runnable, goal_text_rel: data.goal_text_rel,
    basis_rel: basisRel, targets_rel: targetsRel, ...(data.shared ? { shared_rel: shared } : {}), ...(data.goal_rows ? { goal_rows: true } : {}), goal_text: goalText(goalContract),
  }
}
// 段の手の読む役に渡す照らす先の規則（Workflow の args の basisRule）。「context は引用に使わない」の例外を basis.quote だけに置く。
const BASIS_RULE = [
  '文書の不一致（doc_mismatch）の指摘には basis: { path, quote } を付けてよい。path は指摘の layer の照らす先のファイル（下の一覧）に限り、quote はその照らす先の本文からの逐語の引用にする。',
  '「context は引用に使わない」の例外として、basis.quote だけは context の単位から引く。指摘の quote（対象の文）は今のとおり担当の単位から引く。',
  '付けた basis が合わなければ提出ごと拒まれる。basis を付けない指摘は受け付けるが、合格を止めない。',
  `basis を付けた指摘には need（${NEEDS.join('・')}）を付ける。counterexample は対象の文が照らす先の文に反する場合を示す指摘、proposal は照らす先の文が求めていないことを足す・改める提案。proposal は合格を止めず、follow-up の記録で開示する。`,
].join('\n')
const basisRuleOf = (sh) => `${BASIS_RULE}\n${basisList(sh).trim()}`
// 層の生成物のファイルの今の本文。OS が読めないと返した（syscall を持つエラー: 無い・権限・ディレクトリなど）なら null、
// 引数の誤りなどそれ以外の例外は呼び手の誤りとして投げる（ledger の layerQuoteProblem の readText）。
function readLayerFile(L, relPath) {
  if (L.stage_hand && relPath === L.stage_hand.goal_text_rel) return L.stage_hand.goal_text
  try { return read(path.resolve(L.repo, relPath)) } catch (e) {
    if (e && typeof e.syscall === 'string') return null
    throw e
  }
}
// 指摘を受ける全ての入口（ファイルの段・全文レビュー・probe の足した指摘の取り込みと write-findings）が照らす 1 つの口。
// 照らす組は書き出す組（引用元の path と引用）と同じで、全文レビューと probe では先頭の位置。
// 段の手では対象の文を、その手の対象（targets_rel。手 2 は段の設計）で照らす。空の層は layerQuoteProblem に渡す前に問題にする。
const layerProblemOf = (L, layer, filePath, quote) => {
  if (!L.stage_hand) return layerQuoteProblem(layer, quote, filePath, L.layer_files, (rel) => readLayerFile(L, rel))
  if (!C.arr(L.stage_hand.targets_rel[layer]).length) return `層 ${layer} の対象のファイルがこの手に無い`
  return layerQuoteProblem(layer, quote, filePath, L.stage_hand.targets_rel, (rel) => readLayerFile(L, rel))
}
// 照らす先の文（basis）の照合。層ごとの照らす先（basis_rel[layer]）からの逐語だけを受ける（別の層の照らす先からは受けない）。
const basisProblemOf = (L, layer, basis) => {
  if (!basis || typeof basis !== 'object' || Array.isArray(basis) || !C.isStr(basis.path) || typeof basis.quote !== 'string') return 'basis は { path, quote } の object'
  if (!C.arr(L.stage_hand.basis_rel[layer]).length) return `層 ${layer} には照らす先が無い`
  const p = layerQuoteProblem(layer, basis.quote, basis.path, L.stage_hand.basis_rel, (rel) => readLayerFile(L, rel))
  return p ? `照らす先の文: ${p}` : null
}
const basisProblemFor = (L) => (L.stage_hand ? (layer, basis) => basisProblemOf(L, layer, basis) : null)
// 段の手で使える層が空なら、どの指摘も提出で拒まれるので、読む役を起こす前に入力の誤りとして止める（照らす先を対象に昇格させない）。
function checkUsableLayers(rules, stageHand) {
  if (!stageHand || layersFor(rules, stageHand).length) return
  const targeted = layersFor(null, stageHand)
  throw fail(`段の手で使える層が無い: 束の規則の層（${(rules ? rules.layers : LAYER_IDS).join('・')}）に、この手の対象のある層（${targeted.join('・') || '無し'}）が 1 つも無い`, { stop: 'blocked', cause: 'input' })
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

// 対象と参照のファイルを読み、snap へ書いて単位の配列を返す。
function currentAssets(H, L) {
  const max = lineOf(L.roles, READER_ROLES)
  const units = []
  const missing = []
  const loadSet = (paths, context) => {
    for (const abs of paths) {
      if (!existsSync(abs)) { missing.push(abs); continue }
      const text = read(abs)
      const rel = path.relative(L.repo, abs) || path.basename(abs)
      const snapFile = H.writeSnap(text)
      for (const u of splitAssets(rel, text, max)) {
        units.push({ ...u, file: snapFile, bytes: Buffer.byteLength(u.text, 'utf8'), context })
      }
    }
  }
  loadSet(L.targets, false)
  loadSet(L.contexts, true)
  const sh = L.stage_hand
  if (sh) {
    // 段の手は照らす先のファイルを context として読ませる（対象・参照と重ねない）。goal の本文は名前 goal_text_rel の context にする。
    const seen = new Set([...L.targets, ...L.contexts])
    const lists = Object.values(sh.basis_rel)
    const basisAbs = [...new Set(lists.flat().filter((r) => r !== sh.goal_text_rel).map((r) => path.resolve(L.repo, r)))].filter((abs) => !seen.has(abs))
    loadSet(basisAbs, true)
    if ([...lists, ...Object.values(sh.targets_rel)].some((l) => l.includes(sh.goal_text_rel))) {
      const snapFile = H.writeSnap(sh.goal_text)
      for (const u of splitAssets(sh.goal_text_rel, sh.goal_text, max)) {
        units.push({ ...u, file: snapFile, bytes: Buffer.byteLength(u.text, 'utf8'), context: true })
      }
    }
  }
  return { units, missing }
}

// ---------------- 統一グラフ（crates/audit-graph） ----------------
const graphSource = (file, text) => ({ path: file, text, ...(file.endsWith('.md') && { fenced: fenceMask(text.split(/\r?\n/)) }) })
function scanGraph(input) {
  const r = spawnSync(resolveCrateBin('audit-graph'), [], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  assertProcessOk('audit-graph', r)
  return JSON.parse(r.stdout)
}

// スナップショット（H.readOwn 経由、INV-2 厳守）のグラフから、近傍と静的リードを台帳の L.graph・L.static へ同期し、渡す context が増えた読みを未読に戻す。
// 解析できなかったものは無言で「問題なし」にせず、events に開示する（neighbors が null なら全量の context を渡す）。
function syncGraphAndStatic(H, L) {
  const textOf = (a) => snapText(H, a)
  const disclose = (kind, text) => { if (!L.events.some((e) => e.kind === kind && e.text === text)) addEvent(L, { stage: 'graph', kind, text }) }
  const leads = staticFacts(L, textOf)
  L.graph = { status: 'disabled', error: null, skipped_files: [], unindexed_files: [], neighbors: null, leads_by_path: {} }
  if (L.graph_enabled) {
    const files = new Map(Object.values(L.assets).map((a) => [a.path, a.file]))
    if (L.stage_hand) files.delete(L.stage_hand.goal_text_rel)
    const targets = [...files].map(([rel, file]) => graphSource(rel, H.readOwn(`snap/${path.basename(file)}`)))
    try {
      const scan = scanGraph({ targets, previous: [], skip_unsupported: true })
      const { facts, leadsByPath, neighbors } = graphLeadsFromScan(L, scan, textOf)
      const skipped = [...scan.skipped_files].sort()
      L.graph = { status: skipped.length ? 'partial' : 'ok', error: null, skipped_files: skipped, unindexed_files: scan.unindexed_files.map((i) => scan.files[i]), neighbors, leads_by_path: leadsByPath }
      leads.push(...facts)
      if (skipped.length) disclose('graph_partial', `グラフ解析の対象外ファイル（${skipped.length} 件）は未検査（問題なしではない）。対象なら全量 context で読み、参照なら常に context に残す: ${skipped.join(', ')}`)
    } catch (e) {
      L.graph.status = 'fallback'
      L.graph.error = String((e && e.message) || e)
      disclose('graph_fallback', `グラフ解析に失敗したため全量 context へフォールバックした（未検査であり問題なしではない）: ${L.graph.error}`)
    }
  }
  setStatic(L, leads)
  rereadStale(L)
}

// ---------------- init ----------------
function cmdInit(o) {
  const stateArg = need(o, 'state')
  const goalContract = loadGoalContract(stateArg)
  const repo = path.resolve(o.repo ?? process.cwd())
  if (!existsSync(repo)) throw fail(`--repo が存在しない: ${repo}`, { stop: 'blocked', cause: 'input', missing: [repo] })
  if (!o.target || !o.target.length) throw fail('--target が 1 つ以上要る')
  const targets = resolveFiles(o.target, repo)
  const contexts = resolveFiles(o.context, repo)
  const phase = checkPhaseLabel(o.phase)
  const link = checkLinkRe(o.link)
  const stage = checkStageArg(o.stage)
  const layerFiles = layerFilesOf(o['layer-files'], repo)
  const stageHand = stageHandOf(o['stage-hand'], repo, goalContract)
  const graphEnabled = checkGraphArg(o.graph)
  const { lenses, rules } = lensesOf(o.lenses)
  checkUsableLayers(rules, stageHand)
  const roles = rolesOf(o)
  const seeds = seedsOf(o.seeds)
  const config = {
    max_cycles: o['max-cycles'] !== undefined ? posInt(o['max-cycles'], 'max-cycles') : DEFAULT_CONFIG.max_cycles,
    max_agents_total: o['max-agents-total'] !== undefined ? posInt(o['max-agents-total'], 'max-agents-total') : DEFAULT_CONFIG.max_agents_total,
  }
  const L = newLedger({ goalContract, targets, contexts, repo, lenses, rules, roles, seeds, config, phase, link, layerFiles, stage, stageHand, graphEnabled })
  const H = ledgerOf(o)
  H.withLock(() => {
    const { units } = currentAssets(H, L)
    refresh(L, units)
    syncGraphAndStatic(H, L)
    syncFullReview(L)
    H.init(L, { repo })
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
  if (!o.target || !o.target.length) throw fail('--target が 1 つ以上要る')
  const bundle = o.lenses !== undefined ? lensesOf(o.lenses) : undefined
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (L.pending) throw fail(`開いた呼び出し ${L.pending.call_id} がある。next が同じ args を返すので、Workflow を流して ingest で閉じてから reframe する`)
    const repo = path.resolve(o.repo ?? L.repo)
    if (!existsSync(repo)) throw fail(`--repo が存在しない: ${repo}`, { stop: 'blocked', cause: 'input', missing: [repo] })
    H.bindRun({ repo })
    const targets = resolveFiles(o.target, repo)
    const contexts = resolveFiles(o.context, repo)
    const nextStage = o.stage !== undefined ? checkStageArg(o.stage) : undefined
    const nextLayerFiles = o['layer-files'] !== undefined ? layerFilesOf(o['layer-files'], repo) : undefined
    const nextStageHand = stageHandOf(o['stage-hand'], repo, goalContract)
    // --lenses を省けば観点も規則も保つ。
    const nextUserLenses = bundle ? bundle.lenses.map((l) => ({ ...l, origin: 'user' })) : L.user_lenses
    const nextRules = bundle ? bundle.rules : L.lens_rules
    checkUsableLayers(nextRules, nextStageHand)
    const prevSig = frameSigOf({ goalVersion: L.goal.version, userLenses: L.user_lenses, rules: L.lens_rules, link: L.link, frame: L.stage_hand?.frame })
    const nextSig = frameSigOf({ goalVersion: goalContract.version, userLenses: nextUserLenses, rules: nextRules, link, frame: nextStageHand?.frame })
    const kept = L.phase === phase && prevSig === nextSig
    if (kept) {
      L.repo = repo
      L.targets = targets
      L.contexts = contexts
      if (nextStage !== undefined) L.stage = nextStage
      if (nextLayerFiles !== undefined) L.layer_files = nextLayerFiles
      L.stage_hand = nextStageHand
      L.phase_start.reframes = (L.phase_start.reframes || 0) + 1
      if (nextStageHand && nextStageHand.goal_rows) dropOpenGoalJudgments(L)
    } else {
      // 段の手の枠は phase ごとに写して保ち、同じ枠（sig）の phase に戻ったら計画し直さずに戻す。
      if (L.stage_hand) saveFrame(L, prevSig)
      startPhase(L, { goalContract, targets, contexts, repo, lenses: bundle && bundle.lenses, rules: nextRules, phase, link, layerFiles: nextLayerFiles, stage: nextStage })
      L.stage_hand = nextStageHand
      if (nextStageHand) restoreFrame(L, nextSig)
    }
    if (o.graph !== undefined) L.graph_enabled = checkGraphArg(o.graph)
    const { units } = currentAssets(H, L)
    refresh(L, units)
    syncGraphAndStatic(H, L)
    syncFullReview(L)
    if (!kept && nextStageHand) restoreRun(L, nextSig)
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
    // 1 つの詰め合わせの担当は、受け持つ全ての単位の context を読みうる。残りの単位の context の和集合を引けば、どう束ねても線を超えない。
    const ctx = new Set(todo.flatMap((id) => contextUnitsFor(L, id)))
    const ctxBytes = [...ctx].reduce((n, a) => n + (a.bytes || 0), 0)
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
// 呼び出しを開いた時の親の参照。読めなければ null（呼び出しは開き、手を不明として残す。記録の口の失敗は frame が止める）。
function parentRefOf(stateArg) {
  try { return readParentRef(stateArg) } catch (e) {
    if (e instanceof LedgerError) return null
    throw e
  }
}

function cmdNext(o) {
  const stateArg = need(o, 'state')
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    // 目標の版や対象の照合より前に返す。後に置くと、呼び出し中にそれらが変わったとき、閉じる args を得られない。
    if (L.pending) return { step: L.pending.step, call_id: L.pending.call_id, attempt: L.pending.trace.attempt, hand: L.pending.trace.hand, args: L.pending.args, estimate_agents: L.pending.workers.length }
    if (loadGoalContract(stateArg).version !== L.goal.version) throw fail('目標の版が監査の初期化時から変わった（先に reframe を実行する）')
    const { units, missing } = currentAssets(H, L)
    if (missing.length) return stopWith(H, L, { stop: 'blocked', cause: 'input', reasons: ['対象または参照のファイルが読めない'], extra: { missing } })
    refresh(L, units)
    syncGraphAndStatic(H, L)
    syncFullReview(L)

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
        const r = applyProbeAnswer(L, ans, (a) => snapText(H, a), (layer, filePath, quote) => layerProblemOf(L, layer, filePath, quote), basisProblemFor(L))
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
    const args = { state: path.resolve(stateArg), callId, wave: { id: L.wave_seq, rows }, cli, ...(L.stage_hand ? { basisRule: basisRuleOf(L.stage_hand) } : {}) }
    const hints = H.hints().filter((h) => !L.hints_read.includes(h.id))
    const openedAt = Date.now()
    const trace = openTrace(L, { ref: parentRefOf(stateArg), callId, at: openedAt })
    L.pending = {
      call_id: callId, step: d.step, wave_id: L.wave_seq, workers: rows,
      launched: [{ id: L.wave_seq, step: d.step, workers: rows, bundles }],
      next: null, bundles, taken: {}, contexts: {}, done_tasks: {},
      claims: 0, submits: 0, accepted: 0, prev_submits: 0, progressed: false,
      hints: d.step === FULL_REVIEW ? [] : hints.map((h) => h.id),
      args, events_at: L.events.length, opened_at: openedAt, rows_total: rows.length, trace,
    }
    L.stopped = null
    L.questions = []
    H.removeContract(statusFileOf(L))
    H.save(L, { derive: deriveBoard })
    return { step: d.step, call_id: callId, attempt: trace.attempt, hand: trace.hand, args, estimate_agents: rows.length }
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
    const r = applyProbeAnswer(L, ans, (a) => snapText(H, a), (layer, filePath, quote) => layerProblemOf(L, layer, filePath, quote), basisProblemFor(L))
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

// 試行は、担当を取った起動だけでなく、取らずに返った起動も数える。数えないと同じ段が max_agents_total まで起動し直される。
// 環境の失敗（波の全体に進みが無い env と、返らなかった役）で取られなかった担当は試行に足さない。env は fail_streak が数え、
// 他の役が提出した波は、その提出で残りの単位が減るので止まる。
function closeWave(L, { env = false, lost = false } = {}) {
  const P = L.pending
  if (!P) return
  if (P.step === FULL_REVIEW && L.full_review && L.full_review.state === 'open') {
    if (lost) {
      failFullReview(L, '全文レビューの役が返らなかった', 'lost')
    } else if (P.accepted === 0) {
      L.full_review.attempts = (L.full_review.attempts || 0) + 1
      addEvent(L, { stage: FULL_REVIEW, kind: 'missing_full_review', text: '全文レビューの結果が提出されなかった' })
      if (L.full_review.attempts >= MAX_ATTEMPTS) {
        failFullReview(L, '全文レビューが提出されないまま試行上限に達した', 'unsubmitted')
      }
    }
  } else if (P.step === 'file') {
    const lostLabels = new Set(L.agents.filter((a) => a.call_id === P.call_id && String(a.wave) === String(P.wave_id) && !a.ok).map((a) => a.label))
    const roleOf = Object.fromEntries(P.workers.map((w) => [w.id, w.role]))
    for (const [wid, bundle] of Object.entries(P.bundles || {})) {
      const taskIds = (P.taken || {})[wid] || (env || lostLabels.has(`${roleOf[wid]}-${wid}`) ? [] : bundle)
      const done = new Set(P.done_tasks[wid] || [])
      for (const id of taskIds) {
        if (done.has(id)) continue
        const a = L.assets[id]
        if (!a || a.state !== 'unseen') continue
        a.attempts = (a.attempts || 0) + 1
        if (env) a.env_attempts = (a.env_attempts || 0) + 1
        addEvent(L, { stage: 'file', kind: 'missing_file', text: `単位 ${id} の結果が提出されなかった`, unit: id })
        if (a.attempts >= MAX_ATTEMPTS) { a.state = 'disclosed'; a.reason = '提出されないまま試行上限に達した' }
      }
    }
  } else if (P.step === 'plan' || P.step === 'unit_verify') {
    if (P.accepted === 0 && (P.claims > 0 || !env)) {
      L.plan_attempts[P.step] = (L.plan_attempts[P.step] || 0) + 1
      addEvent(L, { stage: P.step, kind: `missing_${P.step}`, text: `${P.step} の結果が受け付けられないまま波が閉じた` })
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
  P.contexts = {} // 単位ごとに渡した context の [id, hash] とグラフのヒントの指紋（読みの記録に写し、後で依る入力が変わったかを比べる）
  P.done_tasks = {}
  P.principle_reads = {} // 原則を読んだ記録は波ごと。前の波の読みで次の波の計画が原則を挙げられない
  P.claims = 0
  P.submits = 0
  P.accepted = 0
  P.launched.push({ id: P.wave_id, step: P.step, workers: P.workers, bundles: P.bundles })
  P.next = null
}

// 実際に起動した波の各行は、役が失敗しても Workflow が記録する。
// 次の波は claim より前に止まることがあるので、その波の報告があれば照合に含める。
function checkLaunch(P, result) {
  if (result.callId !== P.call_id) throw new LedgerError(`結果の callId が呼び出し ${P.call_id} と一致しない`)
  const agents = result.agents
  if (!Array.isArray(agents)) throw new LedgerError('起動の記録 agents が無い')
  const waves = [...P.launched]
  if (P.next && agents.some((a) => a?.wave === P.next.wave_id)) waves.push({ id: P.next.wave_id, workers: P.next.workers })
  const expected = new Map()
  for (const { id, workers } of waves) {
    for (const w of workers) expected.set(`${id}:${w.role}-${w.id}`, w)
  }
  for (const a of agents) {
    const key = `${a?.wave}:${a?.label}`
    const w = expected.get(key)
    if (!w || typeof a.ok !== 'boolean' || ['role', 'model', 'effort', 'stage'].some((k) => a[k] !== w[k])) {
      throw new LedgerError(`起動の記録が台帳の行と一致しない: ${key}`)
    }
    expected.delete(key)
  }
  if (expected.size) throw new LedgerError(`起動の記録に足りない行がある: ${[...expected.keys()].join('・')}`)
}

function cmdIngest(o) {
  const H = ledgerOf(o)
  const call = need(o, 'call')
  const resultFile = path.resolve(need(o, 'result'))
  let rejected = []
  const L = H.ingest({ call, resultFile }, {
    validateResult: checkLaunch,
    validate,
    progressOf,
    promote: promoteWave,
    closeWave: (X, info) => {
      rejected = X.events.slice(X.pending.events_at || 0).filter((e) => e.kind === 'rejected_output').map((e) => e.text)
      closeWave(X, info)
      closeTrace(X, X.pending, Date.now())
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
      // 返り値を失って流し直した Workflow が、記録済みの波を順に辿れるようにする。
      if (at === 'old') {
        traceRedrive(P)
        const { id, workers } = P.launched[P.launched.findIndex((x) => String(x.id) === o.wave) + 1]
        return { ok: true, done: true, next_wave: { id, rows: workers } }
      }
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
        traceClaim(P, P.wave_id, w.id, todo)
        const tasks = todo.map((id) => {
          const a = L.assets[id]
          const unitContext = contextUnitsFor(L, id).map((c) => ({ id: c.id, path: c.path, file: c.file, start: c.start, end: c.end }))
          P.contexts[id] = readDeps(L, a)
          const graphHints = graphHintsFor(L, a)
          return {
            id, kind: 'file', unit: { id: a.id, path: a.path, file: a.file, start: a.start, end: a.end },
            lenses: lensesFor(L).map((l) => ({ id: l.id, name: l.name, procedure: l.procedure, ...(C.arr(l.seeds).length ? { principles: C.arr(l.seeds).map((x) => x.principle) } : {}) })),
            obligations: obligations(L), hints: [...activeHints, ...graphHints], context: unitContext,
            ...rulesFor(L, a),
            result_path: H.resultPath(P.call_id, w.id, id),
          }
        })
        return { ok: true, tasks, submit_cmd: sc }
      }

      const taskId = P.step
      if (done.has(taskId)) return { ok: true, done: true, ...nextWaveOrHalt(L, P) }
      P.taken[w.id] = [taskId]
      P.claims += 1
      traceClaim(P, P.wave_id, w.id, [taskId])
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
        const read = new Set(scope.read)
        const units = [...scope.read.map((id) => L.assets[id]), ...contextUnits(L).filter((a) => !read.has(a.id))].filter(Boolean).map((a) => ({
          id: a.id, path: a.path, file: a.file, start: a.start, end: a.end, context: !read.has(a.id),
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
    p.push(...findingFieldProblems(f, w, { obligationIds: obIds, requireObligation: true, layers: usableLayers(L) }))
    p.push(...locationProblems(f.locations, w, allowed, textOf))
    // 事実の path・quote は先頭の位置から作る（cmdSubmit の全文レビューの取り込み）ので、照らすのも先頭の位置だけ。
    const head = C.arr(f.locations)[0]
    if ((L.layer_files || L.stage_hand) && usableLayers(L).includes(f.layer) && head && L.assets[head.unit]) {
      const lq = layerProblemOf(L, f.layer, L.assets[head.unit].path, head.quote)
      if (lq) p.push(`${w}: ${lq}`)
    }
    if (L.stage_hand && f.basis !== undefined && usableLayers(L).includes(f.layer)) {
      const bq = basisProblemOf(L, f.layer, f.basis)
      if (bq) p.push(`${w}: ${bq}`)
      const nq = needProblem(f, w)
      if (nq) p.push(nq)
    }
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
      if (!taken.includes(taskId) || (P.done_tasks[w.id] || []).includes(taskId)) throw fail(`取っていないか出し終えた担当の提出: ${taskId}`)
      const r = acceptSubmit(H, L, P, w, result, taskId)
      traceSubmit(P, w.id, taskId, r.ok === true)
      return r
    },
  })
  return out
}

function acceptSubmit(H, L, P, w, result, taskId) {
  const done = P.done_tasks[w.id] || (P.done_tasks[w.id] = [])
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
    const ps = checkFileResult(result, {
      unitText: text,
      lenses: lensesFor(L),
      obligationIds: obligations(L).map((x) => x.id),
      layers: unitLayers(L, a),
      layerProblem: L.layer_files || L.stage_hand ? (layer, quote) => layerProblemOf(L, layer, a.path, quote) : null,
      basisProblem: basisProblemFor(L),
    })
    if (ps.length) {
      return reject(ps, () => {
        a.attempts = (a.attempts || 0) + 1
        if (a.attempts >= MAX_ATTEMPTS) { a.state = 'disclosed'; a.reason = ps.join(' / '); return true }
        return false
      })
    }
    const lensVersion = lensSetVersion(L, a)
    const deps = P.contexts[taskId]
    const readId = `R-${L.cycle}-${sha(canon([a.id, a.hash, lensVersion, deps, L.rev])).slice(0, 8)}`
    a.state = 'seen'
    a.read = { id: readId, cycle: L.cycle, hash: a.hash, lens_version: lensVersion, frame_version: frameUnitVersion(L, a), seen: result.seen, context: deps.context, hints: deps.hints }
    for (const f of factsOf(a, readId, result, lensesFor(L), !!L.stage_hand)) if (!L.facts.some((x) => x.id === f.id)) L.facts.push(f)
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
          ...basisOf(!!L.stage_hand, f),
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

const SEVERITY_NORM = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' })
const severityOf = (v) => SEVERITY_NORM[v] || (FINDING_SEVERITIES.includes(v) ? v : null)
const SEVERITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2 })

// 開き直しの規則 R4（docs/design/loom-playbook.md「拒む規則」）に使う、親の run の記録。この手の版は、loom が手を始めたときの start の行
// （同じ段・周・手の LLM の手で最後のもの。機械検査の行は版が違う）の versions から取る。frame（basis|check）と合わない・記録が無い・事項を記録していない・読めないときは
// R4 を当てない（今までどおり段の記録に書く。影響する事項は版に依らないので、記録が読めれば返す）。退けるのは、記録で前の決定と同じ版・同じ文だと確かめられたときだけ。
function reopenContextOf(stateArg, L, { stage, round, hand }) {
  let ref
  try { ref = readParentRef(stateArg) } catch (e) {
    if (e instanceof LedgerError) return { state: 'unreadable', reason: e.message }
    throw e
  }
  if (ref.state === 'absent') return { state: 'absent' }
  const run = readRun(ref.run_dir)
  if (!run.tracked) return { state: 'untracked', run_id: ref.run_id }
  const start = [...run.rows].reverse().find((r) => r.kind === 'start' && r.stage === stage && r.round === round && C.arr(r.refs).includes(`hand:${hand}`) && r.refs.some((x) => x.startsWith('subkind:llm:')))
  const known = { run_id: ref.run_id, tracked: run.tracked }
  if (!start) return { state: 'no_versions', ...known }
  const v = start.versions
  if (`${v.basis}|${v.check}` !== L.stage_hand.frame) return { state: 'frame_mismatch', ...known }
  return { state: 'checked', ...known, versions: { basis: v.basis, target: v.target, check: v.check }, groundOf: reopenGroundOf(run.rows) }
}

// goal の項目ごとの判定。束ねた指摘は follow-up と段の記録に現れる代表の鍵で挙げる。
function goalRowsOf(L, b, merged) {
  const repOf = new Map([...merged.values()].flatMap(({ f, ids }) => ids.map((id) => [id, f.id])))
  const items = b.intents.filter((i) => i.kind === 'goal' && i.state !== 'open').map((i) => {
    const j = i.judgment
    if (!j) return { id: i.item, verdict: 'undecided', confirm: null, reason: i.reason || '', findings: [] }
    const keys = C.arr(j.added).map((id) => repOf.get(id) || id)
    return { id: i.item, verdict: j.verdict, confirm: (j.confirm && j.confirm.verdict) || null, reason: j.summary || '', findings: j.verdict === 'gap' ? [...new Set(keys)] : [] }
  })
  return { version: L.goal.version, items }
}

// 段の手の書き出し（docs/design/loom-playbook.md「共通の段」の合格を止める指摘、「拒む規則」の R4）。両方の引用が合う文書の不一致の反例だけを段の記録に書き、
// 残り（提案・照合の外れ・振る舞い・判定不能・根拠の無い開き直し）は区分つきで follow-up の記録に書く。書き出し全体を引用の不一致で失敗させない。
function cmdWriteFindings(o) {
  const stateArg = need(o, 'state')
  const run = posInt(need(o, 'run'), 'run')
  const entry = posInt(need(o, 'entry'), 'entry')
  const round = posInt(need(o, 'round'), 'round')
  const hand = posInt(need(o, 'hand'), 'hand')
  if (hand !== 2 && hand !== 4) throw fail(`--hand は 2 か 4: ${hand}`)
  const H = ledgerOf(o)
  return H.withLock(() => {
    const L = H.load(validate)
    if (!L.stage_hand) throw fail('write-findings は段の手（init か reframe の --stage-hand）の台帳でだけ流す')
    // 終えていない監査の途中の指摘を段の記録にしない。complete 以外で止まった手は記録が無いまま loom の driver が止める。
    if (!L.stopped || L.stopped.stop !== 'complete') throw fail('write-findings は next が stop: "complete" を返した後でだけ流す')
    const stage = checkStageArg(o.stage !== undefined ? o.stage : L.stage)
    if (!stage) throw fail('--stage が要る（init/reframe か write-findings で指定する）')
    const b = board(L)
    const followups = []
    const follow = (f, cls, extra = {}) => followups.push({
      key: f.id, class: cls, claim: f.claim, layer: LAYER_IDS.includes(f.layer) ? f.layer : null, severity: severityOf(f.severity),
      path: (f.paths && f.paths[0]) || null, quote: f.quote || '', basis: f.basis || null, cause: null, command: null, ...extra,
    })
    for (const f of b.findings.list.filter((x) => x.verdict === 'unverifiable')) follow(f, 'undetermined', { cause: 'unverifiable' })
    // 反例は、原要求（obligation）・層・対象の文・観測した箇所（locations）・照らす先の文の組に、probe の群（同じ原因と判じた鍵の集まり）を足した鍵で 1 つに束ねる。
    // 言い換えた同じ反例は同じ群に入るので 1 つになり、同じ文の組でも別の群か群の外の反例は別に残す（群の外は主張の文が同じときだけ束ねる）。重さは束ねた中の最も重いもの。
    const groupsOf = (id) => b.groups.filter((g) => C.arr(g.keys).includes(id)).map((g) => g.id).sort()
    // 観測した箇所は指摘の元の事実から取る（board の指摘の形は locations を持たない。非段の経路の形を変えないため、ここで事実を引く）。
    const spots = (f) => C.arr((b.facts.get(f.id) || {}).locations).map((l) => canon([l.unit || null, norm(l.quote || '')])).sort()
    const merged = new Map()
    for (const f of b.findings.list.filter((x) => x.verdict === 'confirmed')) {
      if (!LAYER_IDS.includes(f.layer)) throw fail(`指摘 ${f.id} の layer が LAYER_IDS の外: ${f.layer}`)
      const sev = severityOf(f.severity)
      if (!sev) throw fail(`指摘 ${f.id} の severity が不正: ${f.severity}`)
      const p = (f.paths && f.paths[0]) || null
      // 提案は実証の対象（再現・段の記録）と混ぜない。振る舞いの提案も再現を待たせず、verify の段の再現に昇格させない。
      if (f.basis && f.need === 'proposal') { follow(f, 'proposal'); continue }
      if (f.claim_kind === 'behavior') { follow(f, L.stage_hand.runnable ? 'awaiting_repro' : 'no_runnable'); continue }
      if (!f.basis || !C.arr(L.stage_hand.basis_rel[f.layer]).length) { follow(f, 'no_basis'); continue }
      if (layerProblemOf(L, f.layer, p, f.quote || '') || basisProblemOf(L, f.layer, f.basis)) { follow(f, 'quote_mismatch'); continue }
      const gids = groupsOf(f.id)
      const key = canon([f.obligation, f.layer, p, norm(f.quote || ''), spots(f), f.basis.path, norm(f.basis.quote), gids.length ? { groups: gids } : { claim: norm(f.claim || '') }])
      const m = merged.get(key)
      if (!m) merged.set(key, { f, sev, p, ids: [f.id] })
      else {
        m.ids.push(f.id)
        if (SEVERITY_RANK[sev] > SEVERITY_RANK[m.sev]) m.sev = sev
      }
    }
    const ctx = reopenContextOf(stateArg, L, { stage, round, hand })
    const findings = []
    const mapped = []
    for (const { f, sev, p, ids } of merged.values()) {
      const items = affectedItems(ctx.tracked, f.obligation)
      // R4 は決定の単位で当てる。単位は原要求の事項とその子孫のうち、解決した事項と子の無い事項（分解しただけの親は子から決まるので数えない。
      // 証拠を持たない分解の行を単位にすると、どの文でも新しい証拠に見えて R4 が素通りになる）。この反例で開き直す根拠の無い解決を refused に挙げ、
      // 全ての単位がそうであるときだけ退ける。未解決の単位か根拠のある単位が 1 つでもあれば段の記録に書く（その単位への新しい反例を捨てない）。
      // 依る事項は比べない（原要求の事項を開き直せば T9 で失効するので、依る事項の証拠で新しい反例を退けない）。
      const own = ctx.state === 'checked' ? affectedItems(ctx.tracked, f.obligation, { dependents: false }) : []
      const units = ctx.state === 'checked' ? ctx.tracked.items.filter((i) => own.includes(i.id) && (i.state === 'resolved' || !C.arr(i.children).length)) : []
      const groundless = units.filter((i) => i.state === 'resolved' && !ctx.groundOf(i.id, { evidence: [{ kind: 'quote', at: f.basis.path, text: f.basis.quote }], versions: ctx.versions })).map((i) => i.id)
      const counterexample = { path: p, quote: f.quote || '', basis: f.basis }
      if (units.length && groundless.length === units.length) {
        follow(f, 'reopen_refused', { severity: sev, refused: { run_id: ctx.run_id, items: groundless, versions: ctx.versions } })
        mapped.push({ key: f.id, merged: ids, requirement: f.obligation, counterexample, items, refused: groundless })
        continue
      }
      const id = `F${findings.length + 1}`
      findings.push({ id, layer: f.layer, severity: sev, claim: f.claim, path: p, quote: f.quote || '' })
      mapped.push({ id, key: f.id, merged: ids, requirement: f.obligation, counterexample, items, refused: groundless })
    }
    const HStage = openLedger(import.meta.url, stateArg, { stage })
    // follow-up を先に書く。段の記録の前に落ちれば、記録の無い手として loom の driver が止める。
    const fdoc = { schema: 1, run, entry, round, hand, check: 'llm', items: followups, reproduced: [] }
    const followupsName = followupsFile(fdoc)
    HStage.writeContract(followupsName, fdoc)
    const data = { schema: 1, run, entry, round, hand, check: 'llm', method: 'llm', findings, ...(L.stage_hand.goal_rows ? { goal: goalRowsOf(L, b, merged) } : {}) }
    const file = findingsFile(data)
    HStage.writeContract(file, data)
    const reopen = { state: ctx.state, ...(ctx.run_id ? { run_id: ctx.run_id } : {}), ...(ctx.reason ? { reason: ctx.reason } : {}), ...(ctx.versions ? { versions: ctx.versions } : {}) }
    return { ok: true, stage, file, count: findings.length, followups_file: followupsName, followups: followups.length, mapped, reopen }
  })
}

function cmdStatus(o) {
  const H = ledgerOf(o)
  const L = H.load(validate)
  return statusOf(L)
}

// 呼び出しの記録（本文を含まない）。書かずに読むだけ。
function cmdTrace(o) {
  return traceOf(ledgerOf(o).load(validate))
}

// No state or Goal: a candidate is not a finding or evidence of coverage.
function cmdCandidates(o) {
  if (!o.target?.length) throw fail('候補の抽出には --target が要る')
  const sources = (paths) => [...new Set(paths.map((f) => path.resolve(f)))].map((file) => graphSource(file, read(file)))
  return scanGraph({ targets: sources(o.target), previous: sources(o.previous || []) })
}

const COMMANDS = {
  candidates: cmdCandidates,
  init: cmdInit,
  reframe: cmdReframe,
  next: cmdNext,
  ingest: cmdIngest,
  'import-probe': cmdImportProbe,
  'write-findings': cmdWriteFindings,
  claim: cmdClaim,
  query: cmdQuery,
  submit: cmdSubmit,
  principle: cmdPrinciple,
  answer: cmdAnswer,
  config: cmdConfig,
  hint: cmdHint,
  status: cmdStatus,
  trace: cmdTrace,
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
