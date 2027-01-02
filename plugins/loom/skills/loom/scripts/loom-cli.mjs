#!/usr/bin/env node
// loom router の CLI。playbook の並び・共通の段 driver・完了の判定・起動数の合計・判断ログを担い、
// 契約ファイル（out/loom/status.json・out/loom/todo-<n>.json・out/loom/stages/<stage>/findings-*.json）を書き出す。
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KIND, LAYER_IDS, LAYER_STAGE, LOOM_CHECKS, LedgerError, NUMERIC_MIN_RUNS, RUN_ROW_CLASSES, STAGE_IDS, STAGE_LAYERS, TRACE_KINDS, afterFile, beforeFile, canon, caseCoverageProblems, checkRunRow, childRowsOf, decisionsDigest, findingsFile, goalSourceChanges, hashFiles, isPrdPlan,
  listContracts, markedSpecIdsOf, numericBaseState, numericIds, numericMeasureProblems, openHandsOf, openLedger, quoteProblem, readAttached, readContract, readFindings, readFmRuns, readRun, readTodo, reopenGroundOf, runRepoOf, specDeclaration, specIdsOf, sq, stageEntry, switchedTestFiles,
} from '../../ledger/scripts/api.mjs'
import { buildStatus, goalReady, newLedger, sha16, totalAgents, validateLedger } from './loom-core.mjs'
import { CHECK_NEEDS, HAND1_DESIGN_PATHS, STAGE_SPECS, playbookById, playbookIndex } from './playbooks.mjs'
import { classifyFiles, deriveCheckSpec, parseReviewSource, resolveReviewTarget } from './review-target.mjs'
import { checkDesignEvidence } from './design-evidence.mjs'
import {
  CHECK_VERSION_KEYS, MEANS, PROBE_CUT, applyRoundEnd, auditPhaseOf, blocksCurrentStage, checkHandsOf, checkNameOf, completedRows, currentRoundFor, decidePlaybook, expandTodo, findCheckRecord, firstStartSeq, handSubject, haltedHand, isProbeSubject, latestSettledHand, meansTrail, parseHandSubject, parseSkip, probeBundleId, probeSubject, reorderSubject, resolveTestFailureFinding, reworkSubject,
  coversGoal, reproKey, settledReviewHands, settlingRows, stageSpecsFor, versionsMatch,
} from './stage-driver.mjs'
import { CHANGED_REVIEW_ADVICE, STALE_AUDIT_ADVICE, buildReport } from './loom-report.mjs'
import { goalItemStates, goalItemsOf, itemIn, judgeCompletion } from './completion.mjs'
import { REFUSALS, actorOf, auditBindingProblem, boundAt, boundVersion, classify, finalizeProblem, payloadDigest, payloadOf, pendingFinalize, selfAuditProblem, sessionId, sessionOf, sessionRefs, sessionRows, sessionView, staleKeys, wholeDocProblem } from './single-hand.mjs'

const CLI_PATH = fileURLToPath(import.meta.url)
// probe の手が起動する子のスキルの CLI（同じ plugin の probe）。
const PROBE_CLI = path.resolve(path.dirname(CLI_PATH), '../../probe/scripts/probe-cli.mjs')
// 文書の観点の正本（同じ plugin の audit）。
const DOC_LENSES = path.resolve(path.dirname(CLI_PATH), '../../audit/references/doc-lenses.json')

const MULTI = ['input', 'target', 'check', 'skip', 'artifact', 'skip-means']
const FLAGS = ['no-exec', 'insufficient-evidence', 'cancel', 'advance-only']
const KNOWN = {
  init: [
    'state', 'playbook', 'repo', 'request', 'goal', 'decisions', 'spec', 'criteria', 'constraints',
    'input', 'target', 'check', 'max-agents-total', 'no-exec', 'test', 'measure', 'layer-files', 'cases', 'pr', 'diff', 'parts',
  ],
  playbooks: [],
  'expand-todo': ['state', 'playbook', 'skip', 'artifact', 'layer-files', 'pr', 'diff', 'target'],
  'record-hand': [
    'state', 'stage', 'entry', 'round', 'hand', 'subkind', 'check', 'method',
    'findings-file', 'insufficient-evidence', 'reason', 'layer-files', 'target-files', 'question', 'judgment', 'hold', 'release', 'resolve', 'cancel', 'instruction',
    'probe-result', 'skip-means',
  ],
  next: ['state', 'advance-only'],
  correct: ['state', 'id', 'text'],
  approve: ['state', 'id', 'hold'],
  config: ['state', 'max-agents-total'],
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
  const known = o._[0] === 'single-hand' ? SINGLE_OPTIONS.get(o._[1]) : KNOWN[o._[0]]
  if (known) for (const k of Object.keys(o)) if (k !== '_' && !known.includes(k)) throw new LedgerError(`${o._[0]} が受け付けない引数: --${k}${o._[0] === 'init' ? '（流れは --playbook で選ぶ。一覧は CLI playbooks）' : ''}`)
  return o
}

const need = (o, k) => { if (!o[k]) throw new LedgerError(`--${k} が要る`); return o[k] }

function parseLimits(o) {
  const raw = o['max-agents-total']
  if (raw === undefined) return {}
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new LedgerError(`--max-agents-total は正の整数: ${raw}`)
  return { max_agents_total: Number(raw) }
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
    const skip = parseSkip(raw)
    if (!skip) throw new LedgerError(`--skip は <stage>:<reason> の形: ${raw}`)
    return skip
  })
}

// 報告で開示する goal の引用元の変化。基準は goal が確定した時点の指紋で、比べは ledger の goalSourceChanges だけが持つ（run の中では照らし直さない）。
const sourceChangesOf = (snap) => goalSourceChanges(snap.goal, snap.goalStatus)

function readSnapshot(stateDir) {
  const todo = readTodo(stateDir)
  const auditList = listContracts(stateDir, KIND.AUDIT_STATUS)
  const audits = {}
  for (const { file, data } of auditList) {
    const m = /^status-([a-z0-9_-]+)\.json$/.exec(file)
    if (m) audits[m[1]] = data
  }
  return {
    stateDir,
    goal: readContract(stateDir, KIND.GOAL),
    goalStatus: readContract(stateDir, KIND.GOAL_STATUS),
    triageStatus: readContract(stateDir, KIND.TRIAGE_STATUS),
    design: readContract(stateDir, KIND.DESIGN),
    designStatus: readContract(stateDir, KIND.DESIGN_STATUS),
    testStatus: readContract(stateDir, KIND.TEST_STATUS),
    implementStatus: readContract(stateDir, KIND.IMPLEMENT_STATUS),
    verifyStatus: readContract(stateDir, KIND.VERIFY_STATUS),
    probeStatus: readContract(stateDir, KIND.PROBE_STATUS),
    audits,
    todo,
    request: todo ? readContract(stateDir, KIND.GOAL_REQUEST) : null,
    review: todo ? readContract(stateDir, KIND.LOOM_REVIEW, { file: `review-${todo.run}.json` }) : null,
    followups: todo ? followupsOf(stateDir, todo.run) : [],
    after: todo ? STAGE_IDS.flatMap((stage) => listContracts(stateDir, KIND.VERIFY_AFTER, { stage }).filter(({ data }) => data.run === todo.run).map(({ data }) => ({ stage, data }))) : [],
    fmRuns: readFmRuns(stateDir),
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

function persist(H, L, snap) {
  H.save(L)
  H.writeContract('status.json', buildStatus(L, snap))
}

// 数値の基準の測定の定義（#329）を verify の --measure の file として書き、その path を返す。無ければ null。
function measureFile(H, L) {
  if (!listOf(L.measure).length) return null
  H.writeOwn('measure.json', JSON.stringify(L.measure))
  return H.ownPath('measure.json')
}

// goal の init に渡す材料。
const goalArgs = (L) => ({
  repo: L.repo,
  request: L.sources.request,
  goal: L.sources.goal,
  ...(L.sources.parts ? { parts: L.sources.parts } : {}),
  ...(L.sources.decisions ? { decisions: L.sources.decisions } : {}),
  ...(L.sources.spec ? { spec: L.sources.spec } : {}),
  ...(L.sources.criteria ? { criteria: L.sources.criteria } : {}),
  ...(L.sources.constraints ? { constraints: L.sources.constraints } : {}),
  ...(L.targets.length ? { targets: L.targets } : {}),
  ...(L.inputs.length ? { contexts: L.inputs } : {}),
})

// ---------------- 版の指紋計算 ----------------

function hashLayerFiles(files) {
  const existing = (files || []).filter((f) => existsSync(f))
  if (!existing.length) return null
  return hashFiles(existing)
}

// 照らす先の層 b（goal 以外）のファイル。照らす先の版（computeVersions）と、audit に渡す照らす先の束（stageHandOf）が同じこの式を使う。
const basisLayerFiles = (L, layer) => (L.layer_files && L.layer_files[layer]) || (layer === 'spec' && L.sources && L.sources.spec ? [L.sources.spec] : [])

// 検査の手（2・4）の対象のファイル。手 2 は段の設計、手 4 は生成物で、record-hand が渡したものが無ければ段の層の生成物にする。
// 設計の契約を data に持つ段（designContracts）の手 2 は、その契約だけにする（手 1 の抜けた run が、生成物を設計として通さないため）。
function handTargetFiles(L, stateDir, stage, hand) {
  const spec = STAGE_SPECS[stage]
  if (hand === 2 && spec && spec.designContracts) return spec.designContracts.map((f) => path.resolve(stateDir, f))
  const explicit = L.stage_artifacts && L.stage_artifacts[hand === 2 ? `${stage}:design` : `${stage}:generate`]
  if (Array.isArray(explicit) && explicit.length) return explicit
  return spec ? (spec.artifact || []).flatMap((layer) => (L.layer_files && L.layer_files[layer]) || []) : []
}

// ---------------- 場合の照合（case_coverage。#440） ----------------
// 要求の原文から固定した場合（--cases の manifest）を、段の設計・生成物の行と照らす。1 つの場合の欠けで止めず、全ての場合の欠け・矛盾・根拠の欠けを一度に返す。
// manifest は依頼文の全ての節を、場合（cases）か理由付きの対象外（excluded）の出典（source。依頼文の逐語）で覆う。部分集合で必須の分岐を黙って落とせない。
// 場合の行は id・条件（when）・結果（then）・全ての根拠（grounds。完全な ID）を同じ行に持ち、別の場合の条件か別の結果を持たないことを求める。
const CASE_ID_RE = /^[A-Za-z0-9][\w./-]*$/
const isCaseId = (v) => typeof v === 'string' && CASE_ID_RE.test(v)
const squashText = (t) => String(t ?? '').replace(/\s+/g, '')
const isNonBlank = (v) => typeof v === 'string' && v.trim() !== ''

// 依頼文の節（。・！・？と改行で切った、空白を潰して空でない文）。raw は原文、text は空白を潰した照合用。
// 出典は依頼文のちょうど 1 節で書く（複数の節をまたぐ・依頼全体を 1 つにまとめた出典では、別の節の条件・結果・根拠が混ざり、必須の節を落とせる）。
const requestSections = (text) => String(text).split(/(?<=[。！？])|\n/).map((raw) => ({ raw, text: squashText(raw) })).filter((s) => s.text)

export function parseCaseManifest(raw, requestText) {
  const p = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LedgerError('--cases は { cases, excluded } の object（依頼文の全ての節を場合か理由付きの対象外で覆う manifest）')
  const extraTop = Object.keys(raw).filter((k) => !['cases', 'excluded'].includes(k))
  if (extraTop.length) p.push(`未知の鍵 ${extraTop.join('・')}`)
  const items = raw.cases
  const excluded = raw.excluded === undefined ? [] : raw.excluded
  // 空の cases は、依頼文の全ての節が理由付きの対象外のときだけ受ける（覆いの照合が下で拒む）。記録は対象なし（all_excluded）で合格にしない。
  if (!Array.isArray(items)) p.push('cases は場合の配列')
  if (!Array.isArray(excluded)) p.push('excluded は配列')
  const request = squashText(requestText)
  const requested = requestSections(requestText)
  const sections = new Map()
  for (const s of requested) sections.set(s.text, [...(sections.get(s.text) || []), s.raw])
  const notOneSection = (at, raw) => `${at}: source が依頼文のちょうど 1 節でない（複数の節をまたぐ・節の一部の出典は受けない）: ${raw}`
  const caseSources = new Set()
  const sources = []
  const seen = new Set()
  for (const [i, c] of (Array.isArray(items) ? items : []).entries()) {
    const at = c && typeof c.id === 'string' ? c.id : `cases[${i}]`
    if (!c || typeof c !== 'object' || Array.isArray(c)) { p.push(`${at}: object でない`); continue }
    const extra = Object.keys(c).filter((k) => !['id', 'item', 'when', 'then', 'grounds', 'source'].includes(k))
    if (extra.length) p.push(`${at}: 未知の鍵 ${extra.join('・')}`)
    if (!isCaseId(c.id)) p.push(`${at}: id の形が誤り`)
    else if (seen.has(c.id)) p.push(`${at}: id が重複`)
    else seen.add(c.id)
    for (const k of ['item', 'when', 'then', 'source']) if (!isNonBlank(c[k])) p.push(`${at}: ${k} が空でない文字列でない`)
    if (!Array.isArray(c.grounds) || !c.grounds.every(isCaseId)) p.push(`${at}: grounds が ID の配列でない`)
    if (!isNonBlank(c.source)) continue
    const src = squashText(c.source)
    if (!request.includes(src)) { p.push(`${at}: source が依頼文に逐語で無い: ${c.source}`); continue }
    if (!sections.has(src)) { p.push(notOneSection(at, c.source)); continue }
    sources.push(src)
    caseSources.add(src)
    // 条件・結果・根拠は、その場合の出典の節に要る（別の節の条件と結果を組み合わせた場合を拒む）。
    for (const k of ['when', 'then']) if (isNonBlank(c[k]) && !src.includes(squashText(c[k]))) p.push(`${at}: ${k} が出典の節に逐語で無い: ${c[k]}`)
    // 根拠 ID は依頼文の原文で照らす。空白を潰すと ID の境界が変わり、source は作者の写しで空白を詰められる。
    for (const g of Array.isArray(c.grounds) ? c.grounds.filter(isCaseId) : []) if (!sections.get(src).some((raw) => hasCaseId(raw, g))) p.push(`${at}: 根拠 ${g} が出典の節に無い`)
  }
  for (const [i, x] of (Array.isArray(excluded) ? excluded : []).entries()) {
    const at = `excluded[${i}]`
    if (!x || typeof x !== 'object' || Array.isArray(x)) { p.push(`${at}: object でない`); continue }
    const extra = Object.keys(x).filter((k) => !['source', 'reason'].includes(k))
    if (extra.length) p.push(`${at}: 未知の鍵 ${extra.join('・')}`)
    if (!isNonBlank(x.reason)) p.push(`${at}: reason が空でない文字列でない（対象外には理由が要る）`)
    if (!isNonBlank(x.source)) { p.push(`${at}: source が空でない文字列でない`); continue }
    const src = squashText(x.source)
    if (!request.includes(src)) { p.push(`${at}: source が依頼文に逐語で無い: ${x.source}`); continue }
    if (!sections.has(src)) { p.push(notOneSection(at, x.source)); continue }
    if (caseSources.has(src)) { p.push(`${at}: 同じ節が場合と対象外の両方にある: ${x.source}`); continue }
    sources.push(src)
  }
  // 依頼文の全ての節が、どれかの出典の節と完全に一致する（漏れなく覆う。部分文字列の一致では覆わない）。
  const covered = new Set(sources)
  for (const s of requested) if (!covered.has(s.text)) p.push(`依頼文の節が場合にも対象外にも無い: ${s.text}`)
  if (p.length) throw new LedgerError(`--cases が誤り: ${p.join(' / ')}`)
  return {
    items: items.map((c) => ({ id: c.id, item: c.item, when: c.when, then: c.then, grounds: [...c.grounds], source: c.source })),
    excluded: excluded.map((x) => ({ source: x.source, reason: x.reason })),
  }
}

function parseCases(file, requestPath) {
  let raw
  try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { throw new LedgerError(`--cases を JSON として読めない: ${e.message}`) }
  return parseCaseManifest(raw, readFileSync(requestPath, 'utf8'))
}

function hasCaseId(line, id) {
  let i = line.indexOf(id)
  while (i >= 0) {
    const before = i === 0 ? '' : line[i - 1]
    // 右側の . は、その連なりの後に ID の文字が続かなければ文の区切り。
    if (!/[\w./-]/.test(before) && !/^\.*[\w/-]/.test(line.slice(i + id.length))) return true
    i = line.indexOf(id, i + 1)
  }
  return false
}

const fileLines = (f) => readFileSync(f, 'utf8').split('\n')
// 1 つの場合の問題の列。各問題は種別の鍵（missing・when・then・conflict:<id>・ground:<id>）を持ち、層の帰属はこの鍵で照らす。
export function caseProblems(c, cases, files, linesOf = fileLines) {
  const rows = []
  for (const f of files) {
    if (!existsSync(f)) continue
    for (const line of linesOf(f)) if (hasCaseId(line, c.id)) rows.push({ path: f, quote: line.trim() })
  }
  if (!rows.length) return [{ key: 'missing', claim: `場合 ${c.id}（${c.when} → ${c.then}）の行が無い`, path: files.find((f) => existsSync(f)) ?? files[0] ?? null, quote: '' }]
  const out = []
  const has = (line, t) => squashText(line).includes(squashText(t))
  const push = (key, claim, r) => { if (!out.some((o) => o.key === key)) out.push({ key, claim, ...r }) }
  for (const r of rows) {
    if (!has(r.quote, c.when)) push('when', `場合 ${c.id} の行の条件が要求の「${c.when}」でない`, r)
    if (!has(r.quote, c.then)) push('then', `場合 ${c.id} の結果が要求の「${c.then}」でない`, r)
    for (const o of cases) {
      if (o.id === c.id) continue
      // 別の場合の結果（同じ結果は許す）か、別の場合の条件（自分の条件に含まれるものは除く）を含む行は矛盾。
      const otherThen = !has(o.then, c.then) && !has(c.then, o.then) && has(r.quote, o.then)
      const otherWhen = !has(c.when, o.when) && has(r.quote, o.when)
      if (otherThen) push(`conflict:${o.id}`, `場合 ${c.id} の行が別の場合の結果「${o.then}」（${o.id}）を含む（矛盾）`, r)
      else if (otherWhen) push(`conflict:${o.id}`, `場合 ${c.id} の行が別の場合の条件「${o.when}」（${o.id}）を含む（矛盾）`, r)
    }
  }
  // 根拠はその場合の条件を持つ行に、完全な ID で要る（RS-0040 で RS-004 を満たさない。別の行の根拠で補えない）。
  const own = rows.filter((r) => has(r.quote, c.when))
  // 条件を持つ行が無ければ、条件の指摘だけを返す（根拠の欠けを重ねない）。
  for (const g of own.length ? c.grounds : []) {
    if (!own.some((r) => hasCaseId(r.quote, g))) push(`ground:${g}`, `場合 ${c.id} の根拠 ${g} が示されていない`, own[0] || rows[0])
  }
  return out
}

// case_coverage の指摘。問題の鍵ごとに層を決める: 照らす先（PRD 等の上流の層）にある問題はその層（path・quote も上流のもの）、
// 対象の段だけの問題は段の層。上流と同じ鍵の段の問題は上流の指摘で表す（原因は上流）。段が正しくても上流の欠けは上流の指摘にする。
export function caseCoverageFor(cases, ownFiles, ownLayer, upstream, ownLines = fileLines, withCase = false) {
  const findings = []
  for (const c of cases) {
    const own = caseProblems(c, cases, ownFiles, ownLines)
    const up = []
    for (const { layer, files } of upstream) {
      if (!files.length) continue
      for (const f of caseProblems(c, cases, files)) if (!up.some((u) => u.key === f.key)) up.push({ ...f, layer })
    }
    for (const f of up) findings.push({ ...f, case: c.id })
    for (const f of own) if (!up.some((u) => u.key === f.key)) findings.push({ ...f, layer: ownLayer, case: c.id })
  }
  return findings.map((f, i) => ({ id: `F${i + 1}`, layer: f.layer, severity: 'block', claim: f.claim, path: f.path, quote: f.quote, ...(withCase ? { case: f.case } : {}) }))
}

// 同じ指摘は由来の段が違っても 1 つにする（PRD の欠けは、prd の対象としても spec の照らす先としても見つかる）。
// 返す run は、指摘の記録に載せる実施の状態（caseCoverageRecord）の材料: 由来ごとの段の層の対象と照らす先のファイル。
function caseCoverageFindings(L, stateDir, origins) {
  const runs = origins.map((at) => stageCaseFindings(L, stateDir, at.stage, at.hand))
  const seen = new Map(runs.flatMap((r) => r.findings).map(({ id, ...f }) => [canon(f), f]))
  const all = [...seen.values()]
  return { findings: all.map(({ case: _, ...f }, i) => ({ id: `F${i + 1}`, ...f })), failed: uniq(all.map((f) => f.case)), runs }
}
function stageCaseFindings(L, stateDir, stage, hand) {
  const cases = (L.cases && L.cases.items) || []
  const ownLayer = (STAGE_SPECS[stage].artifact || [])[0] || stage
  const upstream = (STAGE_SPECS[stage].basis || []).filter((l) => l !== 'goal').map((l) => ({ layer: l, files: basisLayerFiles(L, l) }))
  const targets = handTargetFiles(L, stateDir, stage, hand)
  // 手 2 は今の決定の value だけを行に分けて読む（JSON の文面では " が \" になり、triage.json には過去の決定の同じ id が写っている）。
  const own = hand === 4 ? targets : targets.filter((f) => path.basename(f) === 'decisions.json')
  const run = { stage, hand, ownLayer, own, upstream }
  if (!cases.length) return { ...run, findings: [] }
  if (hand === 4) return { ...run, findings: caseCoverageFor(cases, own, ownLayer, upstream, fileLines, true) }
  const decisions = listOf(readContract(stateDir, KIND.TRIAGE_DECISIONS)?.decisions)
  return { ...run, findings: caseCoverageFor(cases, own, ownLayer, upstream, () => decisions.flatMap((d) => d.value.split('\n')), true) }
}

// 場合の照合の実施の記録（#596）。指摘の記録（LOOM_FINDINGS）に載せ、標準出力を失っても記録だけで、未指定・全件除外・対象なし・
// 対象の一部欠落・照合済み（指摘の有無）と、照らした入力と対象の版を読めるようにする。照合そのものは caseCoverageFindings（#459）で、ここでは数えるだけ。
// 合格（passed）と読めるのは、場合を 1 件以上照らし、段の層の対象と照らす先のファイルが全て在り、指摘が 0 件のときだけ。旧版かは、記録の sha256 と今のファイルを照らして読む。
// 状態の一覧と記録の形の正本は ledger の contracts.mjs の CASE_COVERAGE_RECORD_STATES・FINDINGS_SCHEMA。
function caseCoverageRecord(L, result, versions) {
  const manifest = L.cases || null
  const items = (manifest && manifest.items) || []
  const stamp = (layer, f) => ({ layer, path: f, sha256: existsSync(f) && statSync(f).isFile() ? sha256Of(f) : null })
  const targets = []
  for (const r of result.runs) {
    for (const f of r.own) targets.push({ ...stamp(r.ownLayer, f), role: 'target' })
    for (const u of r.upstream) for (const f of u.files) targets.push({ ...stamp(u.layer, f), role: 'basis' })
  }
  const uniqTargets = [...new Map(targets.map((t) => [`${t.role}\0${t.layer}\0${t.path}`, t])).values()]
  const own = uniqTargets.filter((t) => t.role === 'target')
  // 照合は無いファイルを黙って飛ばすので、段の層の対象か照らす先のどれかが無ければ、指摘 0 件でも照合済みにしない。
  const state = !manifest ? 'no_manifest'
    : !items.length ? 'all_excluded'
      : !own.some((t) => t.sha256) ? 'no_targets'
        : uniqTargets.some((t) => !t.sha256) ? 'missing_targets'
          : 'checked'
  return {
    state,
    passed: state === 'checked' && result.findings.length === 0,
    cases: items.length,
    case_ids: items.map((c) => c.id),
    failed_cases: result.failed,
    excluded: manifest ? manifest.excluded.map(({ source, reason }) => ({ source, reason })) : [],
    manifest: manifest ? { path: manifest.path, digest: sha16(canon({ items: manifest.items, excluded: manifest.excluded })) } : null,
    request: { path: L.sources.request, sha256: existsSync(L.sources.request) ? sha256Of(L.sources.request) : null },
    targets: uniqTargets,
    versions,
  }
}

// ---------------- 分析の設計と既存の分析の照合（analysis_design・analysis_evidence。#417） ----------------
// 分析の設計（out/analyze/design.json）: { schema: 1, targets: [repo からの相対 path], viewpoints: [観点], refs: [repo からの相対 path] }。
// 既存の分析（out/analyze/analysis.json）: { schema: 1, behavior: [文], structure: [文], symptoms: [{ criterion, verdict }],
//   runs: [{ command, evidence: [{ base: 'run', path: 黒板からの相対 path, sha256 }] }] }。
//   repo の現物は下流の段が正当に変えるので証拠にせず、分析の設計の refs で参照する。
// 症状の判定は分析の申告でなく verify の status の symptom の行（今の goal の版）から読み、分析の symptoms がそれと一致することだけを照らす。
const ANALYSIS_DIR = ['out', 'analyze']
const analysisDefaults = (stateDir) => ({
  design: path.resolve(stateDir, HAND1_DESIGN_PATHS.analyze),
  analysis: path.resolve(stateDir, ...ANALYSIS_DIR, 'analysis.json'),
})
const relPathProblem = (p) => {
  if (!isNonBlank(p)) return 'path が空'
  if (path.isAbsolute(p)) return `絶対 path は受けない: ${p}`
  if (p.split(/[\\/]/).includes('..')) return `.. を含む path は受けない: ${p}`
  return null
}
const listOf = (v) => (Array.isArray(v) ? v : [])
const sha256Of = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const asFinding = (layer, path_) => (claim, i) => ({ id: `F${i + 1}`, layer, severity: 'block', claim, path: path_, quote: '' })
const VERDICTS = Object.freeze(['reproduced', 'not_reproduced', 'not_applicable'])
// base からの相対 path rel を、base の中の通常のファイルとして解く。symlink は実体で base の中か確かめ、ディレクトリは読まずに拒む。
function containedFile(base, rel) {
  const f = path.resolve(base, rel)
  if (!existsSync(f)) return { problem: 'が無い' }
  let real
  let realBase
  try { real = realpathSync(f); realBase = realpathSync(base) } catch { return { problem: 'が解けない' } }
  if (!isInside(realBase, real)) return { problem: 'の実体が起点の外にある' }
  if (!statSync(real).isFile()) return { problem: 'が通常のファイルでない' }
  return { file: real }
}
// verify の症状の行の証拠 path を、黒板（run）からの相対 path にそろえる。verify は `evidence/<rel>`（/ 区切り、stateDir/verify が起点）に
// 正規化して書くので、その形だけを受ける。それ以外は null。
function verifyEvidenceRel(raw) {
  if (!isNonBlank(raw) || raw.includes('\0')) return null
  const parts = raw.split('/')
  if (parts.length < 2 || parts[0] !== 'evidence' || parts.some((x) => x === '' || x === '.' || x === '..')) return null
  return path.join('verify', ...parts)
}
const strList = (v) => Array.isArray(v) && v.length > 0 && v.every(isNonBlank)

export function analysisDesignFor({ repo, file }) {
  const doc = file && existsSync(file) ? readJson(file) : null
  if (!doc || typeof doc !== 'object') return [`分析の設計（${file}）が無いか JSON として読めない`].map(asFinding('analysis', file || null))
  const p = []
  const targets = Array.isArray(doc.targets) ? doc.targets : []
  if (!targets.length) p.push('分析の設計に調べる対象（targets）が無い')
  if (!(Array.isArray(doc.viewpoints) && doc.viewpoints.some(isNonBlank))) p.push('分析の設計に観点（viewpoints）が無い')
  const refs = Array.isArray(doc.refs) ? doc.refs : []
  if (!refs.length) p.push('分析の設計に現物の参照（refs）が無い')
  for (const [what, list] of [['対象', targets], ['現物の参照', refs]]) {
    for (const r of list) {
      const bad = relPathProblem(r)
      if (bad) p.push(`${what}の ${bad}`)
      else if (!existsSync(path.resolve(repo, r))) p.push(`${what} ${r} が repo に無い`)
      // 現物の参照は照らす先として読むので、repo の中の通常のファイルに限る（symlink の実体が外・ディレクトリは拒む）。
      else if (what === '現物の参照') { const got = containedFile(repo, r); if (got.problem) p.push(`${what} ${r} ${got.problem}`) }
    }
  }
  return p.map(asFinding('analysis', file))
}

// 分析の設計の現物の参照のうち、repo の中の通常のファイルとして解けるもの（{ rel, file }）。analyze の手 2・4 の照らす先（層 analysis）と
// その版が使う。不正な参照は analysisDesignFor が欠けとして返すので、ここでは読まずに落とす。
function analysisRefsOf(L) {
  const file = (L.stage_artifacts && L.stage_artifacts['analyze:design'] || []).find((f) => f.endsWith('.json'))
  const doc = file && existsSync(file) ? readJson(file) : null
  const refs = doc && typeof doc === 'object' && Array.isArray(doc.refs) ? doc.refs : []
  const out = []
  for (const r of refs) {
    if (relPathProblem(r)) continue
    const got = containedFile(L.repo, r)
    if (got.problem) continue
    const rel = path.relative(realpathSync(L.repo), got.file)
    if (!out.some((x) => x.rel === rel)) out.push({ rel, file: got.file })
  }
  return out
}

// 既存の分析の照合。findings は層 analysis の欠け（形・動かした記録・証拠・verify の症状の行との対応・数値の基準値の行）か、欠けが無いときだけ層 goal の未再現。
// baseline が偽なら数値の基準値を照らさない（変更前を測る手の無い review）。
export function analysisEvidenceFor({ stateDir, file, goal, verifyStatus, baseline = true }) {
  const doc = file && existsSync(file) ? readJson(file) : null
  const p = []
  const hashes = []
  const reproIdsOf = listOf(goal && goal.criteria).filter((c) => c && c.kind === 'repro').map((c) => c.id)
  const rows = listOf(verifyStatus && verifyStatus.symptom).filter((r) => r && goal && r.goal_version === goal.version)
  const reproRows = reproIdsOf.map((id) => rows.find((r) => r.criterion === id))
  // verify の契約が command と証拠を必須にするのは reproduced だけ。分析の担当は行を直せないので、ほかの判定の行の欠けは指摘にしない。
  const mayLack = (r) => ['not_reproduced', 'not_applicable'].includes(r.verdict)
  const runsOptional = reproRows.length > 0 && reproRows.every((r) => r && mayLack(r) && !isNonBlank(r.command))
  const evidenceOptional = (command) => reproRows.some((r) => r && mayLack(r) && isNonBlank(r.command) && r.command === command && !listOf(r.evidence).length)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) p.push(`既存の分析（${file}）が無いか JSON として読めない`)
  else {
    if (doc.schema !== 1) p.push(`既存の分析の schema が 1 でない: ${doc.schema}`)
    if (!strList(doc.behavior)) p.push('既存の分析に振る舞い（behavior）の文が無い')
    if (!strList(doc.structure)) p.push('既存の分析に構造（structure）の文が無い')
    if (!Array.isArray(doc.symptoms)) p.push('既存の分析に症状（symptoms）の配列が無い')
    for (const [i, x] of listOf(doc.symptoms).entries()) {
      if (!x || !isNonBlank(x.criterion) || !VERDICTS.includes(x.verdict)) p.push(`症状 ${i + 1} に基準か判定（${VERDICTS.join('・')}）が無い`)
    }
    const runs = Array.isArray(doc.runs) ? doc.runs : []
    if (!runs.length && !(runsOptional && Array.isArray(doc.runs))) p.push('既存の分析に動かした記録（runs）が無い')
    // 指紋を照らせた証拠（run 起点の path）を実行ごとに持ち、verify の行との対応に使う。
    const fingerprinted = runs.map(() => new Set())
    for (const [i, r] of runs.entries()) {
      if (!r || !isNonBlank(r.command)) p.push(`動かした記録 ${i + 1} にコマンドが無い`)
      const ev = r && Array.isArray(r.evidence) ? r.evidence : []
      if (!ev.length && !(r && Array.isArray(r.evidence) && evidenceOptional(r.command))) p.push(`動かした記録 ${i + 1} に証拠のファイルが無い`)
      for (const e of ev) {
        const bad = e && e.base === 'run' ? relPathProblem(e.path) : `base は run だけ: ${e && e.base}`
        if (bad) { p.push(`動かした記録 ${i + 1} の証拠の ${bad}`); continue }
        const got = containedFile(stateDir, e.path)
        if (got.problem) { p.push(`動かした記録 ${i + 1} の証拠 ${e.base}:${e.path} ${got.problem}`); continue }
        const sha = sha256Of(got.file)
        hashes.push([`${e.base}:${e.path}`, sha])
        if (sha !== e.sha256) p.push(`動かした記録 ${i + 1} の証拠 ${e.base}:${e.path} の指紋が記録と違う`)
        else fingerprinted[i].add(path.normalize(e.path))
      }
    }
    const said = new Map(listOf(doc.symptoms).filter((x) => x && isNonBlank(x.criterion)).map((x) => [x.criterion, x.verdict]))
    for (const [n, id] of reproIdsOf.entries()) {
      const row = reproRows[n]
      if (!row) { p.push(`再現の基準 ${id} の症状の記録が verify に無い（今の goal の版）`); continue }
      if (!VERDICTS.includes(row.verdict)) p.push(`再現の基準 ${id} の verify の判定が読めない: ${row.verdict}`)
      const rels = listOf(row.evidence).map((e) => verifyEvidenceRel(e && e.path))
      if (!mayLack(row) && (!isNonBlank(row.command) || !rels.length)) { p.push(`再現の基準 ${id} の verify の記録にコマンドか証拠が無い`); continue }
      if (rels.some((r) => !r)) { p.push(`再現の基準 ${id} の verify の証拠の path が evidence/ の下の相対 path でない`); continue }
      const missing = rels.filter((r) => containedFile(stateDir, r).problem)
      if (missing.length) p.push(`再現の基準 ${id} の verify の証拠 ${missing.join('、')} が黒板に通常のファイルとして無い`)
      // 分析の主張が verify の同じ実行に依ることを、同じコマンドと、その行の証拠を全て指紋付きで持つ動かした記録で確かめる（コマンドの無い行は対応を求めない）。
      const matched = !isNonBlank(row.command) || runs.some((r, i) => r && r.command === row.command && rels.every((x) => fingerprinted[i].has(path.normalize(x))))
      if (!matched) p.push(`再現の基準 ${id} の verify の実行（${row.command}）${rels.length ? `と証拠 ${rels.join('、')} を指紋付きで持つ` : 'と同じコマンドの'}動かした記録が分析に無い`)
      if (said.get(id) !== row.verdict) p.push(`再現の基準 ${id} の分析の症状（${said.get(id) ?? '無し'}）が verify の記録（${row.verdict}）と違う`)
    }
  }
  // 変更前の値は実装の前にしか測れない。行があって判断不能のものは差し戻さない。
  const unmeasured = baseline ? numericBaseState(goal, verifyStatus).missing : []
  for (const id of unmeasured) p.push(`数値の基準 ${id} の変更前の測定が verify に無い（今の goal の版。verify の symptom に --measure を渡して測る）`)
  const version = sha16(canon({ unmeasured, rows: rows.map((r) => [r.criterion, r.verdict, r.command, listOf(r.evidence).map((e) => e && e.path)]), hashes }))
  if (p.length) return { findings: p.map(asFinding('analysis', file)), notes: [], version }
  // 欠けが無いときだけ、再現の基準の症状が確かに起きなかった（command のある not_reproduced）ことを goal の誤りとして返す。判定できない行は返さない。
  const goalClaims = reproRows.filter((r) => r.verdict === 'not_reproduced' && isNonBlank(r.command))
    .map((r) => `goal の再現の基準 ${r.criterion} の症状が既存の対象で起きなかった（verify: ${r.command}）。goal を直して新しい黒板でやり直す`)
  const notes = reproRows.filter((r) => r.verdict === 'not_applicable' || (r.verdict === 'not_reproduced' && !isNonBlank(r.command)))
    .map((r) => `再現の基準 ${r.criterion} の症状は verify で判定できなかった（${r.verdict === 'not_applicable' ? 'not_applicable' : 'not_reproduced だが実行したコマンドの記録が無い'}）。goal の誤りとして返していない`)
  return { findings: goalClaims.map(asFinding('goal', GOAL_TEXT_REL)), notes, version }
}

// loom が対象と証拠から自分で計算する機械検査（呼び手の指摘を受けない）。
const COMPUTED_CHECKS = Object.freeze(['case_coverage', 'test_design', 'design_trace', 'analysis_design', 'analysis_evidence', 'goal_coverage'])

// テストの設計の契約（分け方とケース）を仕様と goal に照らす。契約が無い・壊れていれば、指摘 0 件と読まずに投げる。
const TEST_DESIGN_REL = HAND1_DESIGN_PATHS.test
function testDesignFindings(L, snap) {
  const design = readContract(snap.stateDir, KIND.TEST_DESIGN)
  if (!design) throw new LedgerError(`テストの設計の契約（${TEST_DESIGN_REL}）が無い（先に test の design を流す）`)
  const specs = basisLayerFiles(L, 'spec').filter((f) => existsSync(f))
  const specIds = specIdsOf(specs)
  const goal = snap.goal || {}
  const problems = caseCoverageProblems(design.units, {
    specIds,
    specTexts: new Map(specs.map((f) => [f, readFileSync(f, 'utf8')])),
    goalTexts: new Map([...listOf(goal.criteria), ...listOf(goal.constraints), ...listOf(goal.goal)].map((x) => [x.id, x.text])),
    designPath: path.resolve(snap.stateDir, TEST_DESIGN_REL),
  })
  return { findings: problems.map((x, i) => ({ id: `F${i + 1}`, layer: 'test', severity: 'block', ...x })), spec_ids: specIds.map((x) => x.id) }
}
// 検査の版に入れる契約の版。next は契約が無くても壊れていても落とさず、記録の時に拒む。
function testDesignVersion(stateDir) {
  try { return readContract(stateDir, KIND.TEST_DESIGN)?.version ?? null } catch (e) { return `error:${e.message}` }
}

function analysisFindings(L, snap, { stage, hand }, frozen = null) {
  const file = handTargetFiles(L, snap.stateDir, stage, hand).find((f) => f.endsWith('.json')) || null
  if (hand === 2) return { findings: analysisDesignFor({ repo: L.repo, file }), notes: [], version: sha16(canon(hashLayerFiles(file ? [file] : []))) }
  const verifyStatus = frozen || snap.verifyStatus
  return analysisEvidenceFor({ stateDir: snap.stateDir, file, goal: snap.goal, verifyStatus, baseline: !L.review })
}

// analyze の手 2・4 を確定した時の照らす先（現物の参照の path と指紋）と verify の症状・数値の行。合格の後の照らし直し（staleAuditStop）は、
// 下流の段が正当に変える現物の参照と verify の status をこの控えで読み、分析の設計・既存の分析と runs に載せた証拠のファイルは今の版で照らす。
const analyzeFrozenOf = (L, hand) => (L.analyze_frozen && L.analyze_frozen[hand]) || null
function freezeAnalyze(L, snap, hand) {
  L.analyze_frozen = {
    ...(L.analyze_frozen || {}),
    [hand]: { refs: analysisRefsOf(L).map((x) => [x.rel, sha256Of(x.file)]), symptom: listOf(snap.verifyStatus && snap.verifyStatus.symptom), numeric: listOf(snap.verifyStatus && snap.verifyStatus.numeric) },
  }
}
// analyze を持つ playbook に渡す --layer-files の analysis（path の配列）が既定の path と違えば拒む。
function assertAnalysisLayerFiles(stateDir, playbook, files) {
  const pb = playbook && playbookById(playbook)
  if (!pb || !pb.stages.includes('analyze') || !files) return
  const problem = analyzePathProblem(stateDir, 'analysis', files)
  if (problem) throw new LedgerError(`--layer-files.analysis: ${problem}`)
}
// analyze を持つ playbook に入る時（init・expand-todo の --playbook）に、分析の設計と既存の分析の path を out/analyze/ の既定に定め、違う path を拒む。
function applyAnalyzeDefaults(stateDir, L, playbook, given) {
  if (!playbook || !playbookById(playbook) || !playbookById(playbook).stages.includes('analyze')) return
  assertAnalysisLayerFiles(stateDir, playbook, given)
  const a = analysisDefaults(stateDir)
  if (!L.stage_artifacts) L.stage_artifacts = {}
  if (!L.stage_artifacts['analyze:design']) L.stage_artifacts['analyze:design'] = [a.design]
  L.layer_files = { ...(L.layer_files || {}), analysis: [a.analysis] }
}

// analyze の段の生成物は out/analyze/ の決まった path だけ（照らした版と下流の段に渡す版を 1 つにする）。
function analyzePathProblem(stateDir, key, files) {
  const a = analysisDefaults(stateDir)
  const want = key === 'design' ? [a.design] : [a.analysis]
  const real = (f) => (existsSync(f) ? realpathSync(f) : path.resolve(f))
  return files.length === want.length && files.every((f, i) => real(f) === real(want[i])) ? null : `analyze の ${key === 'design' ? '分析の設計' : '既存の分析'} は ${want[0]} だけ（違う path は受けない）`
}

// ---------------- 仕様 → 設計単位 → 性質 → 証拠の照合（design_trace。#441） ----------------
// 精緻化の要る仕様の ID は、仕様の行に種類の印を付けて示す（例「- RF-1 [不変条件] …」）。印の付け方の判定は書き手が担い、loom は印のある ID だけを照らす。
export const TRACE_SCHEMA = 'loom.design_trace/1'
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

// 仕様の層の印のある ID。
export const traceRequiredIds = (specFiles) => markedSpecIdsOf(specFiles.filter((f) => existsSync(f)))

// 印を含むのに宣言行として読めない行。書き手の意図は推さず、印の説明の散文も含めて全て集める（合否を変えない開示なので多めに出す）。
const TRACE_MARKS = TRACE_KINDS.map((k) => `[${k}]`)
export function traceUnreadableMarks(specFiles) {
  const out = []
  for (const f of specFiles) {
    if (!existsSync(f)) continue
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (TRACE_MARKS.some((m) => line.includes(m)) && !specDeclaration(line)) out.push({ path: f, line: i + 1, quote: line.trim() })
    })
  }
  return out
}

const DESIGN_REL = Object.freeze({ DESIGN: HAND1_DESIGN_PATHS.impl, TEST_DESIGN: TEST_DESIGN_REL })
// 対象（手 1 の対象）の中の trace（schema が TRACE_SCHEMA の JSON）を、run の設計（contract の種類。readContract が形を照らす）と仕様の層に照らす。layer は指摘の層。
// 設計は trace が名指す物でなく run の黒板の契約だけを使い（無関係な設計へのすり替えを受けない）、方式の文書（arch_file。無い契約では契約のファイル）と単位の文書（units[].file）は
// readAttached で files の hash と今の中身を照らしてから使う。各行の証拠は checkDesignEvidence が照らす。
// 返り値の rework は design の rework --file にそのまま渡せる形。単位に帰せる問題はその単位、帰せない問題（trace・行・単位・設計の欠け）は方式（arch）に帰す。
export function designTraceFor({ required, traceFiles, stateDir, contract = 'DESIGN', layer = 'design' }) {
  const kind = KIND[contract]
  const rel = DESIGN_REL[contract]
  const findings = []
  const rework = { arch: false, units: [], causes: {} }
  const versions = {}
  const blame = (unitId, claim) => {
    const k = unitId || 'arch'
    if (unitId) { if (!rework.units.includes(unitId)) rework.units.push(unitId) } else rework.arch = true
    ;(rework.causes[k] = rework.causes[k] || []).push(claim)
  }
  const push = (claim, p, quote, unitId = null) => { findings.push({ id: `F${findings.length + 1}`, layer, severity: 'block', claim, path: p, quote }); blame(unitId, claim) }
  const done = () => ({ findings, required, rework, version: sha16(canon(versions)) })
  if (!required.length) return done()
  let design = null
  let archDoc = null
  try {
    design = stateDir ? readContract(stateDir, kind) : null
    if (design) archDoc = design.arch_file ? readAttached(stateDir, kind, design.arch_file).path : path.resolve(stateDir, rel)
  } catch (e) { design = null; versions.design = `error:${e.message}`; for (const r of required) push(`run の設計（${rel}）${contract === 'DESIGN' ? 'と方式の文書' : ''}を照らせない: ${e.message}`, r.path, r.quote); return done() }
  if (!design) { for (const r of required) push(`run の設計（${rel}）が無い`, r.path, r.quote); return done() }
  versions.design = design.version
  versions.files = design.files
  const traces = traceFiles.map((f) => ({ f, j: readJson(f) })).filter((x) => x.j && x.j.schema === TRACE_SCHEMA)
  if (!traces.length) {
    for (const r of required) push(`仕様 ${r.id}（${r.kind}）の性質と証拠の対応（${TRACE_SCHEMA}）が設計に無い`, archDoc, r.quote)
    return done()
  }
  for (const { f, j } of traces) {
    // 壊れた rows（配列でない・null や object でない要素）は例外で落とさず block にする。
    if (!Array.isArray(j.rows)) { push(`trace の rows が配列でない`, f, null); continue }
    const bad = j.rows.filter((x) => !x || typeof x !== 'object' || Array.isArray(x))
    if (bad.length) push(`trace の rows に行として読めない要素が ${bad.length} 件ある`, f, null)
    const seenKeys = new Set()
    for (const r of required) {
      const rows = j.rows.filter((x) => x && typeof x === 'object' && x.spec_id === r.id)
      if (!rows.length) { push(`仕様 ${r.id}（${r.kind}）を受け持つ単位・性質・証拠の行が無い`, f, r.quote); continue }
      for (const row of rows) {
        // 同じ spec_id:unit:property の行が複数あると、どちらの証拠の版かが曖昧になり先の証拠の変化を見落とす。重複は拒む。
        const key = `${f}\u0000${r.id}:${row.unit}:${row.property}`
        if (seenKeys.has(key)) { push(`仕様 ${r.id} → 単位 ${row.unit} → 性質 ${row.property} の行が trace に重複している`, f, r.quote); continue }
        seenKeys.add(key)
        const unit = (design.units || []).find((u) => u.id === row.unit)
        if (!unit) { push(`仕様 ${r.id} の行の単位 ${row.unit} が run の設計に無い`, f, r.quote); continue }
        let unitDoc
        try { unitDoc = readAttached(stateDir, kind, unit.file).path } catch (e) { push(`仕様 ${r.id} → 単位 ${unit.id}: 単位の文書を照らせない: ${e.message}`, f, r.quote, unit.id); continue }
        const ev = checkDesignEvidence({ dir: path.resolve(path.dirname(f), String(row.evidence || '')), property: row.property, unitFile: unitDoc, specFile: r.path, specId: r.id, specLine: r.line })
        versions[`${f}:${r.id}:${unit.id}:${row.property}`] = ev.version
        const probs = [...ev.problems]
        if (row.design_hash !== unit.design_hash) probs.push(`証拠が古い: 単位 ${unit.id} の設計（design_hash ${unit.design_hash}）が証拠の版（${row.design_hash ?? '無し'}）と違う`)
        for (const p of probs) push(`仕様 ${r.id} → 単位 ${unit.id} → 性質 ${row.property}: ${p}`, unitDoc, r.quote, unit.id)
      }
    }
  }
  return done()
}

const traceFilesOf = (L, stateDir, origins) => origins.flatMap((at) => handTargetFiles(L, stateDir, at.stage, at.hand)).filter((f) => f.endsWith('.json'))
// 照らす契約と層は、検査の由来の手の trace が決める（由来は常に 1 つ）。
function designTraceFindings(L, stateDir, origins) {
  const required = traceRequiredIds(basisLayerFiles(L, 'spec'))
  const [at] = origins
  return designTraceFor({ required, traceFiles: traceFilesOf(L, stateDir, origins), stateDir, ...STAGE_SPECS[at.stage].checks[`hand${at.hand}`].trace })
}

// goal の本文（JSON の文字列値の復元）を指す名前。audit はこの値とだけ比べ、層や段の literal を持たない（INV-3(c)）。
const GOAL_TEXT_REL = 'out/goal/goal.json'
const uniq = (xs) => [...new Set(xs)]

// 層ごとの、段の手が照らす先のファイル。
function basisFilesOf(L, snap, d) {
  const request = snap.goalStatus && snap.goalStatus.verified_inputs && snap.goalStatus.verified_inputs.request
  const basisOfLayer = (layer) => {
    if (layer === 'goal') return request ? [request.path] : []
    // analyze の段の手は分析の設計の現物の参照（repo の中のファイル）に照らす。
    if (layer === 'analysis' && d.stage === 'analyze' && (d.hand === 2 || d.hand === 4)) return analysisRefsOf(L).map((x) => x.rel)
    return uniq(STAGE_SPECS[LAYER_STAGE[layer]].basis.flatMap((b) => {
      if (b === 'goal') return [GOAL_TEXT_REL]
      const files = basisLayerFiles(L, b)
      // review は渡された層しか持たないので、ファイルの無い層は、その層自身の照らす先に置き換える。
      return L.review && !files.length ? basisOfLayer(b) : files
    }))
  }
  return Object.fromEntries(LAYER_IDS.map((l) => [l, basisOfLayer(l)]))
}
// LLM の手に載せる段の手の印（audit の --stage-hand）。層・段の literal を扱うのは loom だけで、audit はこの値を不透明な data として運ぶ。
// 枠（frame）は照らす先と検査条件の版だけで、対象の版を入れない（対象が変わっても計画を保つ）。
function stageHandOf(L, snap, d) {
  const own = STAGE_LAYERS[d.stage] || []
  const targetOfLayer = (layer) => {
    if (layer === 'goal') return [GOAL_TEXT_REL]
    if (own.includes(layer)) return uniq(handTargetFiles(L, snap.stateDir, d.stage, d.hand))
    return (L.layer_files && L.layer_files[layer]) || []
  }
  const basis = basisFilesOf(L, snap, d)
  return {
    frame: `${d.versions.basis}|${d.versions.check}`,
    runnable: d.hand === 4 && (L.stage_specs || STAGE_SPECS)[d.stage]?.checks?.hand4?.repro === true,
    goal_text_rel: GOAL_TEXT_REL,
    basis,
    targets: Object.fromEntries(LAYER_IDS.map((l) => [l, targetOfLayer(l)])),
    ...(L.review ? { shared: sharedFiles(L, basis) } : d.hand === 4 ? { goal_rows: true } : {}),
  }
}
// 対象であり、対象を持つ別の層の照らす先でもあるファイル。audit は path の重なりから推さず、この印だけで参照としても渡す。
function sharedFiles(L, basis) {
  const used = new Set(LAYER_IDS.filter((l) => L.layer_files[l].length).flatMap((l) => basis[l]))
  return L.stage_artifacts['check:generate'].filter((f) => used.has(f))
}
// LLM の手が audit に渡すもの。review の対象は loom が決めるので、ファイルの一覧も返す（goal の本文は audit が名前で読む）。
function auditOf(H, L, snap, d) {
  const hand = { phase: auditPhaseOf(d), stage_hand: stageHandOf(L, snap, d), ...(L.review ? reviewFilesOf(L, snap, d) : {}) }
  const bundle = lensBundleOf(L, d)
  if (!bundle) return hand
  const rel = `lenses-${hand.phase}.json`
  H.writeOwn(rel, JSON.stringify(bundle, null, 1))
  return { ...hand, lenses_file: path.resolve(H.ownPath(rel)), context_files: contextFilesOf(L, snap, d) }
}
function reviewFilesOf(L, snap, d) {
  const target = L.stage_artifacts['check:generate']
  return { target, context: uniq(Object.values(basisFilesOf(L, snap, d)).flat()).filter((f) => f !== GOAL_TEXT_REL && !target.includes(f)) }
}

// ---------------- 観点の手の参照（audit の --context。references/design.md「audit の観点と参照」） ----------------
const handSpecOf = (L, { stage, hand }) => (L.stage_specs || STAGE_SPECS)[stage].checks[`hand${hand}`]
const DOC_ONLY = '対象が要求文書か仕様書の単位だけに当てる。ほかの単位では指摘しない。'
// 手の観点の束（--lenses の中身）。束を持たない手は null。rules は束の全ての観点の層を絞るので、文書以外も対象にする review には渡さず、
// 当てる単位と規則の文を文書の観点の procedure に入れる。
function lensBundleOf(L, d) {
  const { lenses, docLenses } = handSpecOf(L, d)
  if (!docLenses) return lenses ? { lenses } : null
  const doc = JSON.parse(readFileSync(DOC_LENSES, 'utf8'))
  const docOnly = !L.review || L.review.targets.every((t) => doc.rules.layers.includes(t.layer))
  if (docOnly) return { lenses: [...doc.lenses, ...listOf(lenses)], rules: doc.rules }
  return { lenses: [...doc.lenses.map((l) => ({ ...l, procedure: `${DOC_ONLY}${l.procedure}${doc.rules.text}` })), ...listOf(lenses)] }
}
const isFile = (f) => existsSync(f) && statSync(f).isFile()
// fm-run の 1 つの証拠のうち、モデルと仕様の一致を読むのに要るもの: 形式化しない理由と出典、対応、結果、モデルの記録と本体。
function evidenceFiles(dir) {
  const models = path.join(dir, 'out/models')
  const plan = (readJson(path.join(dir, 'out/plan.json')) || {}).payload || {}
  return [
    ...['out/inventory.json', 'out/mapping.json', 'out/result.json'].map((f) => path.join(dir, f)),
    ...(existsSync(models) ? readdirSync(models).filter((f) => f.endsWith('.json')).map((f) => path.join(models, f)) : []),
    ...[...listOf(plan.checks), ...listOf(plan.sanity)].flatMap((c) => listOf(c && c.input_refs)).filter(isNonBlank).map((f) => path.join(dir, f)),
  ]
}
// 今の run の最も新しい入り・周の、段の before の記録（VERIFY_BEFORE）。
function latestBefore(snap, stage) {
  const rows = listContracts(snap.stateDir, KIND.VERIFY_BEFORE, { stage }).filter((x) => snap.todo && x.data.run === snap.todo.run)
    .sort((a, b) => b.data.entry - a.data.entry || b.data.round - a.data.round)
  return rows.slice(0, 1).map((x) => path.resolve(snap.stateDir, 'out/verify/stages', stage, x.file))
}
// 段の data に観点を書いた手だけが参照を持つ（docLenses だけの手は持たない）。手の対象は除く（参照にも挙げると、audit は対象として読まない）。
function contextFilesOf(L, snap, { stage, hand }) {
  const spec = handSpecOf(L, { stage, hand })
  if (!listOf(spec.lenses).length) return []
  const files = hand === 4 ? [...listOf(L.stage_artifacts && L.stage_artifacts[`${stage}:design`]), ...latestBefore(snap, stage)] : []
  if (spec.machine.includes('design_trace')) {
    for (const f of traceFilesOf(L, snap.stateDir, originsOf(L, stage, hand, 'design_trace'))) {
      const j = readJson(f)
      if (!j || j.schema !== TRACE_SCHEMA) continue
      for (const row of listOf(j.rows)) if (row && isNonBlank(row.evidence)) files.push(...evidenceFiles(path.resolve(path.dirname(f), row.evidence)))
    }
  }
  const own = L.review ? Object.values(reviewFilesOf(L, snap, { stage, hand })).flat() : handTargetFiles(L, snap.stateDir, stage, hand)
  const real = (f) => (existsSync(f) ? realpathSync(f) : path.resolve(f))
  const seen = new Set(own.map(real))
  return files.filter((f) => isFile(f) && !seen.has(real(f)) && seen.add(real(f))).sort()
}

// ---------------- 段の実装の後の実行の記録（VERIFY_AFTER）の照合 ----------------

// 記録（VERIFY_AFTER）が照らした後に変わったファイル。
function changedFiles(L, rec) {
  const now = hashFiles(rec.files.map((f) => absIn(L, f)))
  return rec.files.filter((f) => now[absIn(L, f)] !== f.hash).map((f) => f.path)
}

// 今の repo のファイルのまま verify が照らした実装の鍵。無ければ null。
const verifiedImplKey = (L, snap) => snap.after.map(({ data }) => data)
  .find((rec) => rec.impl_key === snap.verifyStatus?.impl_key && !changedFiles(L, rec).length)?.impl_key ?? null

// 手 at（stage・entry・round・check）の記録が、台帳の定義か今の repo のファイルに合わない理由。合うか、full でない検査なら null。
// 手を確定する 2 つの口（record-hand と settleOwn）と、確定した後の 2 つの照合（nextCheck と staleAuditStop）が同じこの式を使う。
// 手の版は、対象を登録しない run の実装と boundary_test の変化を拾わない。
function fullRecordProblem(L, snap, { stage, entry, round, check }) {
  if (check !== 'full') return null
  if (!snap.todo) return 'todo が無い'
  const file = afterFile({ run: snap.todo.run, entry, round })
  const rec = readContract(snap.stateDir, KIND.VERIFY_AFTER, { stage, file })
  if (!rec) return `verify の記録（out/verify/stages/${stage}/${file}）が無い`
  const differ = (flag, got, want) => (canon(got) === canon(want) ? [] : [flag])
  const flags = [
    ...differ('--check', rec.checks, L.checks),
    // loom に --test が無い run は、verify が固定した argv で流す。
    ...(L.test ? differ('--test', rec.test, L.test) : []),
    ...differ('--measure', rec.measure, L.measure.map(({ criterion, argv, runs = NUMERIC_MIN_RUNS }) => ({ criterion, argv, runs }))),
  ]
  if (flags.length) return `verify に渡した定義が loom の台帳と違う: ${flags.join('・')}`
  const changed = changedFiles(L, rec)
  return changed.length ? `verify が照らした後にファイルが変わった: ${changed.join('・')}` : null
}

// ---------------- single-hand の test の手 4 の before の証拠（#529） ----------------

// verify の before が照らすケース（流すファイルを持つ単位のケース）と、その単位の流すファイル。
function beforeCasesOf(design, testStatus) {
  const switched = switchedTestFiles(design.units, testStatus)
  return listOf(design.units).flatMap((u) => {
    const files = switched.filter((f) => f.unit === u.id)
    return files.length ? listOf(u.cases).map((c) => ({ unit: u.id, id: c.id, before: c.before, files })) : []
  })
}

// 確定してよくない理由（無ければ空）。record は VERIFY_BEFORE、findings は手の指摘（null なら確定後の照らし直しで、行と今の設計の対応だけを見る）。
// VERIFY_BEFORE は落ちた行だけを持つので、指摘 0 件の確定では、ケースとファイルの実行を記録から全て数える。反例の指摘があれば、行の対応だけで反例を残す。
export function beforeEvidenceProblems({ at, record, design, testStatus, verifyStatus, findings = null }) {
  const name = `out/verify/stages/test/${beforeFile(at)}`
  if (!record) return [`verify の before の記録（${name}）が無い`]
  if (record.run !== at.run || record.entry !== at.entry || record.round !== at.round) return [`${name} の run・入り・周が手と違う`]
  if (!design || !testStatus) return [`テストの設計か test の契約が無いので、${name} のケースを照らせない`]
  const cases = beforeCasesOf(design, testStatus)
  const problems = []
  for (const r of record.rows) {
    const c = cases.find((x) => x.unit === r.unit && x.id === r.id)
    if (!c || !c.files.some((f) => f.path === r.path)) problems.push(`${name} の行（単位 ${r.unit}・ケース ${r.id}・${r.path}）が今のテストの設計に無い`)
  }
  if (findings === null || problems.length || classify({ ok: true }, findings) === 'counterexample') return problems
  const rowsOf = (c) => record.rows.filter((r) => r.unit === c.unit && r.id === c.id)
  for (const c of cases) {
    const rows = rowsOf(c)
    if (rows.some((r) => r.state === 'error')) problems.push(`ケース ${c.id} がテスト自体のエラーで落ちたのに指摘が無い`)
    if (c.before === 'pass' && rows.some((r) => r.state === 'fail')) problems.push(`before: pass のケース ${c.id} が落ちたのに指摘が無い`)
    if (c.before === 'fail' && !rows.some((r) => r.state === 'fail')) problems.push(`before: fail のケース ${c.id} の落ちた行が ${name} に無く、指摘も無い（未実行・未収集・skip を指摘 0 件で通さない）`)
  }
  const run = verifyStatus && verifyStatus.before
  const files = [...new Map(cases.flatMap((c) => c.files.map((f) => [`${f.unit}\0${f.path}`, f]))).values()]
  if (!run || !run.readable) problems.push('verify の status に読める before の結果が無い')
  else {
    for (const f of files) {
      const r = run.results.find((x) => x.unit === f.unit && x.path === f.path && x.hash === f.hash)
      if (!r || r.ok !== true) problems.push(`${f.path} の実装の前の結果が ${r ? (r.ok === null ? '無い' : '期待と違うのに指摘が無い') : '今のテストの版で無い'}`)
    }
  }
  return problems
}

// 手 at（test の手 4 の before）の証拠を黒板から読んで照らす。契約の形が壊れていれば読めないことを理由にする。
function beforeEvidenceAt(stateDir, at, findings = null) {
  const read = (kind, opts) => { try { return { data: readContract(stateDir, kind, opts) } } catch (e) { if (e instanceof LedgerError) return { problem: e.message }; throw e } }
  const parts = { record: read(KIND.VERIFY_BEFORE, { stage: 'test', file: beforeFile(at) }), design: read(KIND.TEST_DESIGN), testStatus: read(KIND.TEST_STATUS), verifyStatus: findings === null ? { data: null } : read(KIND.VERIFY_STATUS) }
  const broken = Object.values(parts).filter((p) => p.problem).map((p) => p.problem)
  if (broken.length) return broken
  return beforeEvidenceProblems({ at, findings, ...Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, p.data])) })
}
// 証拠が合わないときの続け方。確定した手は流し直せないので、確定の前だけ verify の流し直しを案内する。
const BEFORE_ADVICE = Object.freeze({
  open: 'verify の stage-before と write-findings --check before を流し直すか、記録を元に戻せば続けられる。どちらもできなければ、record-hand --cancel で run を取り消して準備し直す',
  settled: '記録を元に戻せば続けられる。戻せなければ、record-hand --cancel で run を取り消して準備し直す',
})
const openBeforeRefusal = (problems) => `段 test の手 4 の before を確定できない: ${problems.join(' / ')}（${BEFORE_ADVICE.open}）`
const isBeforeHand = (v) => v.stage === 'test' && Number(v.hand) === 4 && v.subkind === 'machine:before'

// test の段の今の入りと周。前の周や前の入りの before は、今のテストの証拠にも今の設計との照合の対象にもしない。
function currentTestAt(todo, rows) {
  const entry = stageEntry(todo, 'test')
  return { entry, round: currentRoundFor(rows, 'test', entry) }
}
const isCurrentTestAt = (todo, rows, v) => { const at = currentTestAt(todo, rows); return v.entry === at.entry && v.round === at.round }

// 軽い指摘を開示して周が終わっても、外部からの実装開始にはテストの実行証拠が要る。欠ければ { problems, message }、揃えば null。
// 数えるのは、test の段の今の入りと周で最後に確定した before が single-hand の確定であるときだけ。通常の口は実行記録と照らさずに確定する。
function implementationRefusal(stateDir, todo, rows, hand) {
  if (hand.stage !== 'impl' || hand.hand !== 3 || !todo.items.some((i) => i.stage === 'test' && i.state === 'passed')) return null
  const at = currentTestAt(todo, rows)
  const settled = latestSettledHand(rows, { stage: 'test', ...at, hand: 4, subkind: 'machine:before' })
  if (!settled || !sessionOf(settled)) {
    const message = `実装の生成の前に test の手 4 の before を確定する必要があるが、合格した入り ${at.entry}・周 ${at.round} ${settled ? 'で最後に確定した before が single-hand の確定でない' : 'に確定した before が無い'}。test の段は合格済みで single-hand では確定し直せないので、通常の next と record-hand で続けるか、record-hand --cancel で run を取り消して準備し直す`
    return { problems: [message], message }
  }
  const problems = beforeEvidenceAt(stateDir, { run: todo.run, ...at })
  return problems.length ? { problems, message: `実装の生成の前に、確定した test の手 4 の before（入り ${at.entry}・周 ${at.round}）の証拠が今の黒板と合わない: ${problems.join(' / ')}（${BEFORE_ADVICE.settled}）` } : null
}

// 照らす先のテストを外した run（文書だけの依頼）で、設計にコードの単位があるときの停止。無ければ null。
function codeWithoutTest(L, snap, d) {
  if (!['hand', 'round_end'].includes(d.action) || d.hand === 1) return null
  const omitted = listOf(L.omitted_basis).filter((layer) => listOf(STAGE_SPECS[d.stage].optionalBasis).includes(layer)
    && snap.todo.items.some((i) => i.stage === LAYER_STAGE[layer] && i.state === 'skipped'))
  const units = listOf(snap.design && snap.design.units).filter((u) => u.kind === 'code').map((u) => u.id)
  if (!omitted.length || !units.length) return null
  const flags = omitted.map((layer) => `--skip ${LAYER_STAGE[layer]}`).join('・')
  return {
    action: 'stop', stop: 'blocked', cause: 'code_without_test',
    reasons: [`${flags} で始めた run の設計にコードの単位（${units.join('・')}）がある。record-hand --cancel の後に、${flags} を付けずに expand-todo をやり直す`],
    stage: d.stage, entry: d.entry, round: d.round,
  }
}

// ---------------- review の対象の契約（LOOM_REVIEW） ----------------

const isReview = (playbook) => playbookById(playbook).stages.includes('check')
const absIn = (L, f) => path.resolve(L.repo, f.path)
const hashOf = (f) => hashFiles([f])[f]

// CHECK_NEEDS の前提ごとの、欠けている理由（そろっていれば null）。
const REVIEW_NEEDS = {
  cases: ({ L }) => (L.cases ? null : '--cases（依頼文を覆う場合の manifest）が無い'),
  design: ({ design }) => (design ? null : `設計の契約（${HAND1_DESIGN_PATHS.impl}）が無い`),
  test_design: ({ testDesign }) => (testDesign ? null : `テストの設計の契約（${TEST_DESIGN_REL}）が無い`),
  spec_ids: ({ specs }) => (specIdsOf(specs).length ? null : 'ID の宣言行を持つ仕様が無い'),
  trace: ({ targets }) => (targets.some((t) => t.layer === 'design' && (readJson(t.abs) || {}).schema === TRACE_SCHEMA) ? null : `対象の design の層に ${TRACE_SCHEMA} の JSON が無い`),
  analysis: ({ stateDir, targets }) => analyzePathProblem(stateDir, 'analysis', targets.filter((t) => t.layer === 'analysis').map((t) => t.abs)),
  argv: ({ L }) => (L.checks.length || L.test ? null : '--check も --test も無い'),
  exec: ({ L }) => (L.executable ? null : '--no-exec で始めた'),
}

function reviewSourceOf(o) {
  return parseReviewSource({ pr: o.pr, diff: o.diff, target: o.target && o.target.map((p) => path.resolve(p)) })
}

// 今回渡された --layer-files のうち、対象に無いものは照らす先の prd・spec だけを受ける。
function resolveReview(repo, source, given) {
  const found = resolveReviewTarget({ repo, source })
  for (const [layer, files] of Object.entries(given || {})) {
    if (layer === 'goal' && files.length) throw new LedgerError('review は --layer-files の goal を受けない（goal の文書は --request に渡す）')
    const outside = ['prd', 'spec'].includes(layer) ? [] : files.filter((f) => !found.files.includes(path.relative(repo, f)))
    if (outside.length) throw new LedgerError(`--layer-files.${layer} のファイルが review の対象に無い（対象の外から参照にできるのは prd・spec だけ）: ${outside.join('、')}`)
  }
  return found
}

function reviewContractOf(L, stateDir, { source, given, run }) {
  const found = resolveReview(L.repo, source, given)
  const design = readContract(stateDir, KIND.DESIGN)
  const testDesign = readContract(stateDir, KIND.TEST_DESIGN)
  // 台帳から使うのは prd・spec だけ（前の run のほかの層は、今の対象の種類を決めない）。review に渡した層と、そこに挙げた path は渡した側が勝つ。
  const claimed = new Set(Object.values(L.review_layer_files || {}).flat())
  const fromBoard = (files) => uniq(files).filter((f) => !claimed.has(f))
  const board = L.layer_files || {}
  const known = { prd: fromBoard(board.prd || []), spec: fromBoard([...(board.spec || []), ...(L.sources.spec ? [L.sources.spec] : [])]), ...L.review_layer_files, goal: [] }
  const layerFiles = Object.fromEntries(Object.entries(known).map(([l, fs]) => [l, fs.map((f) => path.relative(L.repo, f))]))
  const { targets, undetermined } = classifyFiles({ files: found.files, layerFiles, design, testDesign })
  const names = [...undetermined, ...found.special].sort()
  if (!targets.length) {
    throw new LedgerError(`種類の決まった対象が 1 つも無い（種類を決められなかったファイル: ${names.join('、') || '無し'}。削除されたファイル: ${found.removed.join('、') || '無し'}）。--layer-files '{"<層>":["<path>"]}' で種類を指定する`)
  }
  const isTarget = new Set(targets.map((t) => t.path))
  const refs = ['prd', 'spec'].flatMap((layer) => (layerFiles[layer] || []).filter((p) => !isTarget.has(p)).map((p) => ({ path: p, layer })))
  const stamp = (f) => {
    const sha = hashOf(absIn(L, f))
    if (sha === null) throw new LedgerError(`review の参照が読めない: ${f.path}。expand-todo --layer-files '{"${f.layer}":["<path>"]}' でその層を渡し直す（照らす先にしないなら空の配列を渡す）`)
    return { ...f, sha }
  }
  // 前提の確認は参照の本文を読むので、読めない参照をその前に拒む。
  const stamped = { targets: targets.map(stamp), refs: refs.map(stamp) }
  const at = { L, stateDir, design, testDesign, targets: targets.map((t) => ({ ...t, abs: absIn(L, t) })), specs: [...targets, ...refs].filter((f) => f.layer === 'spec').map((f) => absIn(L, f)) }
  const lacking = (check) => (CHECK_NEEDS[check] || []).map((n) => REVIEW_NEEDS[n](at)).filter(Boolean).join('。') || null
  const { checks, not_run } = deriveCheckSpec({ layers: targets.map((t) => t.layer), stageSpecs: STAGE_SPECS, lacking })
  return { schema: 1, run, source: found.source, ...stamped, undetermined: names, removed: found.removed, checks, not_run }
}

// 検査の計算に渡す台帳の読み取り用の写し。todo から導いた段の data を持つ。review の間は層のファイルを契約の対象と参照だけにし、
// 前の run の生成物を混ぜない。保存するのは元の台帳だけなので、todo か台帳を変えた後は作り直す。
function reviewView(L, snap) {
  if (!snap.todo) return L
  if (!snap.todo.items.some((i) => i.stage === 'check')) return { ...L, stage_specs: stageSpecsFor(snap.todo) }
  const review = snap.review
  if (!review) throw new LedgerError(`review の対象の契約（out/loom/review-${snap.todo.run}.json）が無い（record-hand --cancel で run を取り消し、expand-todo からやり直す）`)
  const files = [...review.targets, ...review.refs]
  const reasons = new Map(review.not_run.map((x) => [x.check, x.reason]))
  const { spec } = deriveCheckSpec({ layers: review.targets.map((t) => t.layer), stageSpecs: STAGE_SPECS, lacking: (check) => reasons.get(check) ?? null })
  return {
    ...L,
    review,
    layer_files: Object.fromEntries(LAYER_IDS.map((l) => [l, files.filter((f) => f.layer === l).map((f) => absIn(L, f))])),
    stage_artifacts: { 'check:generate': uniq(files.map((f) => absIn(L, f))) },
    stage_specs: { ...STAGE_SPECS, check: spec },
  }
}

// 検査を計算する段と手。review は契約の由来を使い、契約に無い検査の手を受けない。
function originsOf(L, stage, hand, check) {
  if (!L.review) return [{ stage, hand }]
  const found = L.review.checks.find((c) => c.check === check)
  if (!found) throw new LedgerError(`この review で流す検査でない: ${check}`)
  return found.origins
}

// 契約の後に変わった対象と参照。途中で変わった物の結果を、前の結果と混ぜない。
const changedReviewFiles = (L) => (L.review ? [...L.review.targets, ...L.review.refs].filter((f) => hashOf(absIn(L, f)) !== f.sha).map((f) => f.path) : [])
const changedReviewStop = (H, L, snap, b, files) => evidenceStop(H, L, snap, b, [`review の対象か参照が、expand-todo の後に変わった: ${files.join('、')}`, CHANGED_REVIEW_ADVICE.answer_with], { changed_review: true })

// ---------------- 完了の照合（references/design.md「完了の照合」） ----------------

// 段の今の入りの最後の周の手 4 で判定した、goal の項目ごとの状態。run_rows は今の run の行。
function goalStatesAt(snap, stage) {
  const entry = stageEntry(snap.todo, stage)
  const round = currentRoundFor(snap.run_rows, stage, entry)
  const at = { run: snap.todo.run, entry, round, hand: 4 }
  const record = findCheckRecord(readFindings(snap.stateDir), { ...at, stage, check: 'llm' })
  const followups = snap.followups.filter((r) => r.stage === stage && Object.entries(at).every(([k, v]) => r.data[k] === v))
  return { stage, entry, round, items: goalItemStates(snap.goal, record, followups) }
}
const isOpenState = (x) => x.state !== 'met' && x.state !== 'unverified'

// 今の run の todo の最後の段での状態。review と、todo を展開していない run では null。
function goalCoverage(L, snap) {
  if (!snap.goal || !snap.todo) return null
  const last = Object.values(stageSpecsFor(snap.todo)).find(coversGoal)
  return last ? goalStatesAt(snap, last.id) : null
}

// unmet の項目の指摘。上の層でも満たされていなければ、その層の欠陥にする。
function goalCoverageFindings(snap, { stage, items }) {
  const uppers = ['prd', 'spec'].filter((s) => snap.todo.items.some((i) => i.stage === s && i.state !== 'skipped')).map((s) => goalStatesAt(snap, s))
  return items.filter((x) => x.state === 'unmet').map((x, i) => ({
    id: `F${i + 1}`,
    layer: uppers.find((u) => u.items.some((y) => y.id === x.id && y.state === 'unmet'))?.stage ?? stage,
    severity: 'block',
    claim: `goal の項目 ${x.id} が満たされていない: ${x.detail}`,
    path: GOAL_TEXT_REL,
    quote: x.text,
  }))
}

// unmet が無く undetermined が残るときの、項目ごとの理由と流し直す手順。無ければ null。
function goalUndetermined(snap, { stage, entry, round, items }) {
  const left = items.filter((x) => x.state === 'undetermined')
  if (!left.length || items.some((x) => x.state === 'unmet')) return null
  const at = { stage, entry, round, hand: 4 }
  const own = `--stage ${stage} --entry ${entry} --round ${round}`
  const child = `${own} --run ${snap.todo.run}`
  const repro = latestSettledHand(snap.run_rows, { ...at, subkind: 'machine:repro' })
  return [
    ...left.map((x) => `goal の項目 ${x.id} を判定できない: ${x.detail}`),
    '次を順に、段の手 4 の前と同じ引数で流し直す',
    `audit の reframe から next の complete を経て write-findings（${child} --hand 4）まで`,
    ...(repro ? [`verify の stage-repro から next の complete を経て write-findings（どちらも ${child} --key ${reproKey({ run: snap.todo.run, ...at, versions: repro.versions })}）まで`] : []),
    `record-hand ${own} --hand 4 --subkind machine:goal_coverage`,
  ]
}

// 実行指示（依頼原文のまとまりのうち role が instruction）と、今の run での申告。
const instructionsOf = (L, snap, runId) => listOf(snap.request && snap.request.parts).filter((p) => p.role === 'instruction')
  .map(({ id, quote }) => ({ id, quote, reported: listOf(L.instructions).find((r) => r.id === id && r.run_id === runId) || null }))

// 停止の報告。checked は、今の入りと周で完了の照合をまだ確定していない停止が、判定の結果を持つとき。
function playbookReport(H, L, snapshot, d, { checked = false } = {}) {
  const snap = { ...snapshot, verified_impl_key: verifiedImplKey(L, snapshot) }
  const { run_id } = H.ownRun()
  const expanded = !!snap.todo && !!L.run_todos && L.run_todos[run_id] === snap.todo.run
  if (isReview(L.playbook) || !snap.goal) return buildReport(L, snap, d)
  const run = H.runOf('loom')
  const now = { ...snap, run_rows: run ? run.rows : [] }
  const c = expanded ? goalCoverage(L, now) : null
  const done = !!c && (checked || !!latestSettledHand(now.run_rows, { ...c, hand: 4, subkind: 'machine:goal_coverage' }))
  const items = done ? c.items : goalItemsOf(snap.goal).map(({ id, kind, text }) => ({ id, kind, text, state: 'pending', detail: '最後の段の完了の照合まで進んでいない' }))
  return buildReport(L, { ...snap, completion: { items, instructions: instructionsOf(L, snap, run_id) } }, d)
}

function computeVersions(L, snap, { stage, hand, subkind, check = null, historical = false }) {
  const spec = STAGE_SPECS[stage]
  const goalVer = snap.goal ? snap.goal.version : null
  const basisParts = {}
  for (const layer of (spec && spec.basis) || []) {
    basisParts[layer] = layer === 'goal' ? goalVer : hashLayerFiles(basisLayerFiles(L, layer))
  }
  // analyze の手 2・4 の照らす先（現物の参照）の版。参照の path と本文の指紋を束ねる（stageHandOf の照らす先と同じ式）。
  const frozen = historical && stage === 'analyze' ? analyzeFrozenOf(L, hand) : null
  if (stage === 'analyze' && (hand === 2 || hand === 4)) {
    const refs = frozen ? frozen.refs : analysisRefsOf(L).map((x) => [x.rel, sha256Of(x.file)])
    if (refs.length) basisParts.analysis_refs = refs
  }
  const basis = Object.keys(basisParts).length ? sha16(canon(basisParts)) : null

  let target = null
  if (hand === 2 || hand === 4) {
    const files = handTargetFiles(L, snap.stateDir, stage, hand)
    if (files.length) target = sha16(canon(hashLayerFiles(files)))
  }
  const llm = (hand === 2 || hand === 4) && checkNameOf(subkind) === 'llm'
  const context = llm ? contextFilesOf(L, snap, { stage, hand }) : []
  if (context.length) target = sha16(canon({ target, context: hashLayerFiles(context) }))
  const bundle = llm ? lensBundleOf(L, { stage, hand }) : null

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
      // 場合の照合だけが場合の固定を条件に持つ（他の検査の指紋は変えない）。
      ...((check || subkind) === 'case_coverage' || (check || subkind) === 'machine:case_coverage' ? { cases: (L.cases && L.cases.items) || [], cases_excluded: (L.cases && L.cases.excluded) || [] } : {}),
      // テストの設計の照合は契約の版を条件に持つ。
      ...((check || subkind) === 'test_design' || (check || subkind) === 'machine:test_design' ? { test_design: testDesignVersion(snap.stateDir) } : {}),
      // 完了の照合は、照らした項目ごとの状態を条件に持つ（反例の判定と同じく、理由の文面は入れない）。
      ...(check === 'goal_coverage' ? { goal: goalVer, goal_states: goalStatesAt(snap, stage).items.map((x) => [x.id, x.state]) } : {}),
      ...(bundle ? { lenses: bundle.lenses } : {}),
      ...(bundle && bundle.rules ? { lens_rules: bundle.rules } : {}),
      // 仕様→設計→性質→証拠の照合は証拠（trace の行が指す fm-run の結果）の版を条件に持つ。
      ...((check || subkind) === 'design_trace' || (check || subkind) === 'machine:design_trace' ? { trace_evidence: designTraceFindings(L, snap.stateDir, originsOf(L, stage, hand, 'design_trace')).version } : {}),
      // 同じ黒板の次の review が、前の対象の計画と検査を使い回さない。
      ...(L.review ? { review: L.review } : {}),
      // 既存の分析の照合は verify の症状の行と証拠のファイルの版を条件に持つ。
      ...((check || subkind) === 'analysis_evidence' || (check || subkind) === 'machine:analysis_evidence' ? { analysis_evidence: analysisFindings(L, snap, originsOf(L, stage, hand, 'analysis_evidence')[0], frozen).version } : {}),
    }))
  }
  return { goal: goalVer, basis, target, check: checkHash }
}

function cmdInit(o) {
  const stateDir = need(o, 'state')
  const playbook = o.playbook
  if (!playbook) throw new LedgerError('--playbook が要る（一覧は CLI playbooks）')
  if (!playbookById(playbook)) throw new LedgerError(`未知の --playbook: ${playbook}（一覧は CLI playbooks）`)
  const repo = runRepoOf(need(o, 'repo'), { flag: '--repo' })
  const request = resolveExistingFile(need(o, 'request'), '--request')
  const goal = resolveExistingFile(need(o, 'goal'), '--goal')
  const decisions = o.decisions ? resolveExistingFile(o.decisions, '--decisions') : null
  const spec = o.spec ? resolveExistingFile(o.spec, '--spec') : null
  const criteria = o.criteria ? resolveExistingFile(o.criteria, '--criteria') : null
  const constraints = o.constraints ? resolveExistingFile(o.constraints, '--constraints') : null
  const inputs = (o.input || []).map((p) => resolveExistingFile(p, '--input'))
  const review = isReview(playbook)
  if (!review && (o.pr !== undefined || o.diff !== undefined)) throw new LedgerError('--pr・--diff は playbook review だけが受ける')
  if (review && spec) throw new LedgerError('playbook review は --spec を受けない（照らす先の仕様は --layer-files の spec に渡す。--spec は goal が全項目を受け止める材料になる）')
  const reviewSource = review ? reviewSourceOf(o) : null
  const targets = review ? [] : (o.target || []).map((p) => resolveExistingFile(p, '--target'))
  const checks = parseChecks(o.check)
  const test = o.test === undefined ? null : parseArgv(o.test, '--test')
  const config = parseLimits(o)
  const executable = !o['no-exec']
  if (!review && !executable) throw new LedgerError(`--no-exec は playbook review だけが受ける（${playbook} はテストと検証を実行する）`)
  const layerFiles = parseLayerFiles(o['layer-files']) || {}
  // 契約は goal を固定した後の expand-todo が書く。ここでは解けない対象を、黒板を作る前に拒む。
  if (review) resolveReview(repo, reviewSource, layerFiles)
  let cases = null
  if (o.cases !== undefined) {
    const cf = resolveExistingFile(o.cases, '--cases')
    cases = { path: cf, ...parseCases(cf, request) }
  }
  if (spec && !layerFiles.spec) layerFiles.spec = [spec]
  // 数値の基準の測定の定義（#329）。中身は verify が goal の基準と照らす。loom は形をここで、goal の基準との過不足を expand-todo で確かめる。
  let measure = []
  if (o.measure !== undefined) {
    const mf = resolveExistingFile(o.measure, '--measure')
    try { measure = JSON.parse(readFileSync(mf, 'utf8')) } catch (e) { throw new LedgerError(`--measure を JSON として読めない: ${e.message}`) }
    const mp = numericMeasureProblems(measure)
    if (mp.length) throw new LedgerError(`--measure が誤り: ${mp.join(' / ')}`)
  }
  if (!o.parts) throw new LedgerError('--parts（依頼原文の分類。作り方は goal の本文の「入力を作る」）が要る')
  const parts = resolveExistingFile(o.parts, '--parts')

  // テストの argv か測定の argv があれば verify が repo を写すので、stateDir が repo の中なら拒む（写しが自分を写す）。
  const H = openLedger(import.meta.url, stateDir, { outsideOf: test || measure.length ? repo : null })
  return H.withLock(() => {
    const L = newLedger({ playbook, repo, request, goal, decisions, spec, criteria, constraints, inputs, targets, checks, test, config, executable, measure, layerFiles: review ? {} : layerFiles, parts })
    if (review) Object.assign(L, { review_source: reviewSource, review_layer_files: layerFiles })
    // analyze の段の生成物は out/analyze/ に置く（docs/design/loom-playbook.md「黒板と run」）。手 2 は分析の設計、手 4 は既存の分析を照らす。
    applyAnalyzeDefaults(stateDir, L, playbook, L.layer_files && L.layer_files.analysis)
    if (cases) {
      L.cases = cases
      // 対象外の節は loom が意味を判じない。理由とともに開示し、独立のレビューが確かめる。
      for (const x of cases.excluded) L.notes.push(`場合の照合の対象外の節（意味は独立のレビューで確かめる）: 「${x.source}」 理由: ${x.reason}`)
    }
    // 受付の行・束縛・参照は H.init が台帳より先に書き、after の後に status と初期化の手の行を書く（途中の失敗の片付けも H.init）。
    H.init(L, {
      repo,
      after: () => { H.decide(L, { kind: 'mode', decision: `playbook=${playbook} を選んだ`, pointers: [`path:${request}`, `path:${goal}`] }) },
      status: { file: 'status.json', data: (x) => buildStatus(x, readSnapshot(stateDir)) },
    })
    return { ok: true, playbook, cycle: L.cycle }
  })
}

// ---------------- 自律判断と保留（docs/design/loom-playbook.md「利用者へ返すとき」。T2・T7・T8・T9） ----------------

// 根拠を集めた段と、前提の行の source。既存の決定・調査・実験で決まれば確かめた前提、どれでも決まらず選んだものだけが自律判断。
const JUDGMENT_STEPS = Object.freeze({ decision: 'decision', investigation: 'fact', experiment: 'fact', judgment: 'judgment' })
const JUDGMENT_FIELDS = ['id', 'question', 'step', 'chosen', 'rejected', 'grounds', 'assumptions', 'impact', 'affects', 'evidence', 'versions']
const HOLD_FIELDS = ['id', 'requirement', 'quote', 'case', 'waits', 'action', 'resume']
const RELEASE_FIELDS = ['id', 'arrived', 'refs']
const RESOLVE_FIELDS = ['id', 'evidence', 'versions', 'refs']
const INSTRUCTION_FIELDS = ['id', 'met', 'rows', 'note']
// record-hand で事項を動かす口。1 回の呼び出しで 1 つだけ受ける。
const ITEM_OPS = Object.freeze(['judgment', 'hold', 'release', 'resolve', 'instruction'])
const ITEM_STAGE = 'loom'
const isText = (v) => typeof v === 'string' && v.length > 0
const textsOf = (v, what, { min = 0 } = {}) => {
  if (v === undefined) v = []
  if (!Array.isArray(v) || !v.every(isText)) throw new LedgerError(`${what} が空でない文字列の配列でない`)
  if (v.length < min) throw new LedgerError(`${what} が ${min} 件以上要る`)
  return v
}
function jsonArg(raw, flag, fields) {
  let v
  try { v = JSON.parse(raw) } catch (e) { throw new LedgerError(`--${flag} を JSON として読めない: ${e.message}`) }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new LedgerError(`--${flag} が object でない`)
  const extra = Object.keys(v).filter((k) => !fields.includes(k))
  if (extra.length) throw new LedgerError(`--${flag} に知らない欄: ${extra.join(', ')}`)
  return v
}
function parseJudgment(raw) {
  const j = jsonArg(raw, 'judgment', JUDGMENT_FIELDS)
  for (const k of ['id', 'question', 'chosen']) if (!isText(j[k])) throw new LedgerError(`--judgment の ${k} が空でない文字列でない`)
  const source = JUDGMENT_STEPS[j.step]
  if (!source) throw new LedgerError(`--judgment の step は ${Object.keys(JUDGMENT_STEPS).join('・')} のどれか: ${j.step}`)
  const judged = source === 'judgment'
  // 自律判断は、退けた案・仮定・変わった場合の影響を持たない限り、後から訂正する手がかりにならない。
  const out = {
    id: j.id, question: j.question, step: j.step, source, chosen: j.chosen,
    rejected: textsOf(j.rejected, '--judgment の rejected', { min: judged ? 1 : 0 }),
    grounds: textsOf(j.grounds, '--judgment の grounds', { min: 1 }),
    assumptions: textsOf(j.assumptions, '--judgment の assumptions', { min: judged ? 1 : 0 }),
    affects: textsOf(j.affects, '--judgment の affects'),
  }
  if (judged && !isText(j.impact)) throw new LedgerError('--judgment の impact（仮定が外れたときの影響）が空でない文字列でない')
  if (j.impact !== undefined) out.impact = textsOf([j.impact], '--judgment の impact')[0]
  if (new Set(out.affects).size !== out.affects.length) throw new LedgerError('--judgment の affects に重なる id がある')
  if (j.evidence !== undefined) out.evidence = j.evidence
  if (j.versions !== undefined) {
    if (!j.versions || typeof j.versions !== 'object' || Array.isArray(j.versions)) throw new LedgerError('--judgment の versions が { basis, check } の object でない')
    out.versions = { goal: null, basis: j.versions.basis ?? null, target: null, check: j.versions.check ?? null }
  }
  return out
}
const trackedNow = (H) => {
  const run = H.runOf('loom')
  return (run && run.tracked) || { items: [], premises: [], remaining: [] }
}
const clip = (t, n = 200) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
// 記録の失敗の扱いは境界（record）が持つ。ここでは写さない。
const recordItem = (H, row) => H.record({ stage: ITEM_STAGE, round: null, ...row })

// 判断を前提の行に記録し、影響する事項をその前提に依らせる。利用者の回答（answers）には書かない。
function recordJudgment(H, L, j) {
  const tracked = trackedNow(H)
  const targets = j.affects.map((id) => {
    const n = itemIn(tracked, id)
    if (!n) throw new LedgerError(`--judgment の affects に記録に無い事項がある: ${id}`)
    if (n.state !== 'open') throw new LedgerError(`--judgment の affects の事項 ${id} が未解決でない（${n.state}）。依る前提は未解決の間に足す`)
    return n
  })
  const text = clip(`${j.question} → ${j.chosen}`, 2000)
  recordItem(H, {
    kind: 'premise', subject: j.id, refs: [`judgment:${j.id}`, ...j.grounds.map((g) => `ground:${clip(g, 120)}`)],
    ...(j.versions ? { versions: j.versions } : {}),
    item: { source: j.source, text, ...(j.evidence !== undefined ? { evidence: j.evidence } : {}) },
  })
  for (const n of targets) recordItem(H, { kind: 'item', subject: n.id, item: { needs: [...new Set([...n.needs, j.id])] } })
  if (!Array.isArray(L.judgments)) L.judgments = []
  L.judgments.push({ ...j, conditional: j.source === 'judgment', corrected: null })
  H.decide(L, { kind: 'mode', decision: clip(`${j.source === 'judgment' ? '自律判断' : '根拠で決めた'} ${j.id}: ${j.chosen}`), pointers: [`path:${L.sources.goal}`] })
}

// T7: 明示の承認が要る外部操作や足りない証拠を、実行せずに事項の保留として残す。要求を渡せば、記録に無い事項をここで足す。
function recordHold(H, raw) {
  const h = jsonArg(raw, 'hold', HOLD_FIELDS)
  for (const k of ['id', 'action', 'resume']) if (!isText(h[k])) throw new LedgerError(`--hold の ${k} が空でない文字列でない`)
  const row = { kind: 'hold', subject: h.id, item: { waits: h.waits, action: h.action, resume: h.resume } }
  // 形の合わない保留を、事項の行を足す前に拒む。attempt は照合に要るだけで、記録の行の試行は境界が導く。
  checkRunRow({ ...row, stage: ITEM_STAGE, attempt: ITEM_STAGE })
  const n = itemIn(trackedNow(H), h.id)
  if (n) {
    const recorded = { requirement: n.requirement?.id, quote: n.requirement?.quote, case: n.requirement?.case }
    const differ = Object.keys(recorded).filter((k) => h[k] !== undefined && h[k] !== recorded[k])
    if (differ.length) throw new LedgerError(`--hold の事項 ${h.id} は既に在り、渡した ${differ.join('・')} が記録と合わない${n.requirement ? '' : '（分解で足した子は要求を自分では持たない）'}`)
  } else {
    if (h.requirement === undefined) throw new LedgerError(`--hold の事項 ${h.id} が記録に無い（足すなら requirement と quote を渡す）`)
    recordItem(H, { kind: 'item', subject: h.id, item: { requirement: h.requirement, quote: h.quote, ...(h.case !== undefined ? { case: h.case } : {}) } })
  }
  recordItem(H, row)
  return { id: h.id, waits: h.waits }
}

const HOLD_EXITS = Object.freeze({
  approval: (n) => `承認待ちの保留で、本人が承認したときだけ approve --id ${n.id} --hold ${n.hold.seq} で解く（承認しないなら何も流さず、保留のまま残る）`,
  evidence: () => '証拠待ちの保留で、証拠が揃ったら record-hand --release で解く',
})
const wrongExit = (n, by) => new LedgerError(`${n.id} は ${by} では解かない。${HOLD_EXITS[n.hold.waits](n)}`)

const heldItem = (H, id, waits) => {
  const n = itemIn(trackedNow(H), id)
  if (!n || n.state !== 'held') throw new LedgerError(`保留の事項に ${id} が無い（${n ? n.state : '記録に無い'}）`)
  if (n.hold.waits !== waits) throw wrongExit(n, waits === 'approval' ? '承認' : '証拠の記録')
  return n
}

// T8（証拠待ち）: 足りなかった証拠が揃ったら、その記録を refs に持って未解決に戻す。承認待ちはここで解かない。
function recordEvidenceRelease(H, raw) {
  const r = jsonArg(raw, 'release', RELEASE_FIELDS)
  for (const k of ['id', 'arrived']) if (!isText(r[k])) throw new LedgerError(`--release の ${k} が空でない文字列でない`)
  const refs = textsOf(r.refs, '--release の refs（揃った証拠の記録）', { min: 1 })
  heldItem(H, r.id, 'evidence')
  recordItem(H, { kind: 'release', subject: r.id, refs, item: { arrived: r.arrived } })
  return { id: r.id, state: 'open' }
}

// 事項の関係を動かせるのは todo を展開した run だけ。取り消しの後の引き継ぎは todo を展開した直前の run から写すので、展開前の run に足した事項は写し元から漏れて消える。
function needExpanded(L, runId) {
  if (!L.run_todos || L.run_todos[runId] === undefined) {
    throw new LedgerError(`今の run（${runId}）は todo を展開していないので、事項と判断を記録できない（先に expand-todo を流す）`)
  }
}

const itemStates = (H) => new Map(trackedNow(H).items.map((n) => [n.id, n.state]))
// 行 seq の失効で、before の状態から変わった事項。
const reopenedBy = (H, before, seq) => trackedNow(H).items.filter((x) => x.state !== before.get(x.id) && x.reopened && x.reopened.seq === seq).map((x) => x.id)

// T5: 証拠が揃った事項を解決にする。証拠・版・照らした記録の形と状態の照合は ledger の resolve の規則がする（R2・R5 は完了の手前の completionStop が照らす）。
// 解決済みの事項は、ledger が開き直す根拠（T9・R4）を認めたときだけ開き直してから解決する。
function recordResolve(H, raw) {
  const r = jsonArg(raw, 'resolve', RESOLVE_FIELDS)
  if (!isText(r.id)) throw new LedgerError('--resolve の id が空でない文字列でない')
  const refs = textsOf(r.refs, '--resolve の refs（照らした記録）', { min: 1 })
  const row = { kind: 'resolve', subject: r.id, refs, ...(r.versions !== undefined ? { versions: r.versions } : {}), item: { evidence: r.evidence } }
  const before = itemStates(H)
  let opened = null
  if (before.get(r.id) === 'resolved') {
    // reopen の行は空の evidence も受けるので、resolve の行の形を先に照らす。後で拒まれると、開き直しだけが残る。
    const { versions, item: { evidence } } = checkRunRow({ ...row, stage: ITEM_STAGE, attempt: ITEM_STAGE })
    const reason = reopenGroundOf(H.runOf('loom').rows)(r.id, { evidence, versions })
    if (reason) opened = recordItem(H, { kind: 'reopen', subject: r.id, refs, versions, item: { reason, evidence } })
  }
  recordItem(H, row)
  return { id: r.id, state: 'resolved', reopened: opened ? reopenedBy(H, before, opened.seq) : [] }
}

// 実行指示の申告。行が今の run に在ることだけを照らし、行の中身が指示を満たすかは照らさない。
function recordInstruction(H, L, snap, runId, raw) {
  if (isReview(L.playbook)) throw new LedgerError('--instruction は playbook の create・fix の run だけが受ける')
  const r = jsonArg(raw, 'instruction', INSTRUCTION_FIELDS)
  if (!instructionsOf(L, snap, runId).some((x) => x.id === r.id)) throw new LedgerError(`--instruction の id が実行指示のまとまりでない: ${r.id}`)
  if (typeof r.met !== 'boolean') throw new LedgerError('--instruction の met が真偽値でない')
  if (!isText(r.note)) throw new LedgerError('--instruction の note が空でない文字列でない')
  if (!Array.isArray(r.rows)) throw new LedgerError('--instruction の rows が、run の記録の行の seq の配列でない')
  const seqs = new Set(H.runOf('loom').rows.map((x) => x.seq))
  const unknown = r.rows.filter((n) => !seqs.has(n))
  if (unknown.length) throw new LedgerError(`--instruction の rows の行が今の run に無い: ${unknown.join(', ')}`)
  if (r.met && !r.rows.length) throw new LedgerError('--instruction の met: true には、根拠にした行（rows）が 1 つ以上要る')
  L.instructions = [...listOf(L.instructions).filter((x) => x.id !== r.id || x.run_id !== runId), { run_id: runId, ...r }]
  return r.id
}

// 完了の手前で、要求から届く事項を照らし直す（docs/design/loom-playbook.md「未解決事項と完了」）。判定は completion.mjs の純関数。
// 未解決・保留・子待ちが残るか R2・R5 に当たれば blocked か needs_input、自律判断に依る事項があれば条件付きの complete。
function completionStop(H, L, snap) {
  const run = H.runOf('loom')
  // 引き継いだ解決は、取り消した run の検査を照らしている。
  const carried = cancelledBefore(H, L).flatMap((r) => followupsOf(snap.stateDir, r.todo_run))
  return judgeCompletion(trackedNow(H), { goalVersion: snap.goal ? snap.goal.version : null, followups: [...snap.followups, ...carried], rows: run ? run.rows : [] })
}

// 合格した段の検査（手 2・手 4）を、段の今の入りの最後の周で確定した手について今の版（basis・target・check）と照らし直す。
// decidePlaybook は合格した段を見直さないので、合格の後に照らした成果物や依る層が変われば、古い検査のまま complete になってしまう。
// 周を閉じた手から後は流していない（その周の終わりの判定が合格を出した）ので見ない。最後の段は手 2 の軽い指摘で周を閉じないので、手 4 まで見る。
// 段は戻さない: 戻した段の周は下流の段より後に起き、board の導出が使う「入り・段・周の順 = 起きた順」を崩す。
function staleAuditStop(L, snap, todo, runRows, findings = []) {
  const specs = stageSpecsFor(todo)
  const now = { ...snap, todo, run_rows: runRows }
  const reasons = []
  let resume = null
  const stale = (at, why) => {
    reasons.push(`段 ${at.stage}（入り ${at.entry}・周 ${at.round}）${why}`)
    if (!resume) resume = at
  }
  for (const { stage, state } of todo.items) {
    if (state !== 'passed') continue
    const hands = checkHandsOf(specs[stage])
    if (!hands.length) continue
    const entry = stageEntry(todo, stage)
    const round = currentRoundFor(runRows, stage, entry)
    let seen = 0
    for (const { hand, subkind, check, closesRound } of hands) {
      const at = { stage, entry, round, hand, subkind }
      const s = latestSettledHand(runRows, at)
      if (!s) {
        if (seen) stale(at, `は合格したが、手 ${hand} ${subkind} が確定していない`)
        break
      }
      seen++
      const v = computeVersions(L, now, { stage, hand, subkind, check, historical: true })
      // 設計の契約の置き場は段ごとに分かれず、次の段が正当に上書きする。
      if (hand === 2 && specs[stage].designContracts) v.target = s.versions && s.versions.target
      if (!versionsMatch(s.versions, v)) {
        const what = CHECK_VERSION_KEYS.filter((k) => !s.versions || s.versions[k] !== v[k])
        stale(at, `の手 ${hand} ${subkind} は合格の後に ${what.join('・')} の版が変わった`)
        break
      }
      const problem = fullRecordProblem(L, now, { ...at, check })
      if (problem) {
        stale(at, `の手 ${hand} ${subkind} は合格したが、${problem}`)
        break
      }
      const rec = closesRound && !(hand === 2 && coversGoal(specs[stage])) ? findCheckRecord(findings, { run: todo.run, stage, entry, round, hand, check }) : null
      if (rec && rec.data.findings.some((f) => blocksCurrentStage(todo, stage, f))) break
    }
    if (!seen) stale({ stage, entry, round, hand: null, subkind: null }, 'は合格したが、確定した検査の手が無い')
  }
  if (!reasons.length) return null
  return { stop: 'blocked', cause: 'insufficient_evidence', stale_audit: true, reasons: [...reasons, STALE_AUDIT_ADVICE.answer_with], resume }
}

// 全ての段が終わった後の goal の照合（references/design.md「完了の照合」の「完了の前の門」）。
function goalCoverageStop(L, snap) {
  const c = goalCoverage(L, snap)
  const open = c.items.filter(isOpenState)
  if (!open.length) return null
  return {
    stop: 'blocked', cause: 'insufficient_evidence', stale_audit: true,
    reasons: [...open.map((x) => `goal の項目 ${x.id} が満たされたと言えない: ${x.detail}`), STALE_AUDIT_ADVICE.answer_with],
    resume: { stage: c.stage, entry: c.entry, round: c.round, hand: 4, subkind: 'machine:goal_coverage' },
  }
}

// テスト用: stateDir の今の記録に対し、run の行を keep で絞って staleAuditStop を照らす（追記専用の ledger では手の欠けを作れないため）。
export function staleAuditFor(stateDir, keep = () => true) {
  const H = openLedger(import.meta.url, stateDir)
  const L = loadLedger(H)
  const snap = readSnapshot(stateDir)
  const run = H.runOf('loom')
  return staleAuditStop(L, snap, snap.todo, (run ? run.rows : []).filter(keep), readFindings(stateDir))
}

// ---------------- run の記録（ledger の references/api.md「run の記録」） ----------------

// mode と playbook はどちらも流れの名前で、playbook を持たない台帳は続けられない。
const retiredFlow = (L) => (typeof L.mode === 'string' && !L.playbook ? [`mode（${L.mode}）は無くなった。新しい stateDir で --playbook から始める。一覧は CLI playbooks`] : [])
// 台帳の読み込み: 読めない・JSON でない・mode で始めた台帳は境界が停止の行を足して ledger_load で投げる（H.guard が blocked にする）。
// 中身の照合（validateLedger）の失敗はそのまま投げる。
function loadLedger(H) {
  const L = H.load(retiredFlow)
  const p = validateLedger(L)
  if (p.length) throw new LedgerError(`台帳の形式が合わない: ${H.ownPath('ledger.json')}（${p.join(' / ')}）。新しい stateDir で init からやり直す`)
  return L
}
// probe の手（段の中の打ち切りと並べ直しの打ち切り）は子の停止の行で確定させない。前提・判定・確認を答えから取り込む record-hand だけが確定する
// （probe は loom の run の子で自分の run を持たないので、peer に probe を返すと settleOwn は確定を見つけず未確定に残す）。
const peerOf = (u) => (isProbeSubject(u.subject) ? 'probe' : null)
const childOf = (L, snap, stageSpecs) => ({ hand, start, rows }) => {
  if (STAGE_SPECS[start.stage]?.designContracts && start.refs.includes('hand:1')) return docDesignOf(snap.stateDir, start.stage, hand, rows).used
  const [, entry, check] = /^e(\d+):hand4:machine:(full)#/.exec(start.subject) || []
  if (check && fullRecordProblem(L, snap, { stage: start.stage, entry: Number(entry), round: start.round, check })) return []
  return settlingRows({ start, rows, snap, stageSpecs })
}
// 設計の契約を data に持つ段（prd・spec）の手 1 を確定できるか。record-hand と next の自動確定が同じこの条件を使う。
// 台帳は 2 回目の complete の行を再送として捨てるので、行の順では決めず、この手の間の complete の行と今の status で決める。
// used は確定に使う子の行（確定できなければ空）、problem は確定できない理由。
function docDesignOf(stateDir, stage, open, rows) {
  const { skills } = STAGE_SPECS[stage].designer
  const no = (problem) => ({ used: [], problem })
  const used = completedRows({ open, rows, skills })
  if (!used.length) return no(`この手の間に ${skills.join('・')} の全てが complete になっていない`)
  const kinds = { triage: KIND.TRIAGE_STATUS, flow: KIND.FLOW_STATUS, settle: KIND.SETTLE_STATUS }
  const status = Object.fromEntries(skills.map((k) => [k, readContract(stateDir, kinds[k])]))
  const running = skills.filter((k) => status[k]?.stopped?.stop !== 'complete')
  if (running.length) return no(`${running.join('・')} の今の status が complete でない`)
  if (isPrdPlan(readContract(stateDir, KIND.TRIAGE)?.plan) !== (stage === 'prd')) return no(`triage の plan が段 ${stage} のものでない`)
  const decisions = decisionsDigest(listOf(readContract(stateDir, KIND.TRIAGE_DECISIONS)?.decisions))
  const old = skills.filter((k) => k !== 'triage' && status[k].decisions_digest !== decisions)
  if (old.length) return no(`${old.join('・')} が今の決定（out/triage/decisions.json）を読んでいない`)
  const resolutions = readContract(stateDir, KIND.SETTLE_RESOLUTIONS)?.resolutions_digest ?? null
  if (status.flow && status.flow.resolutions_digest !== resolutions) return no('settle の後の flow の再計数（flow begin）が無い')
  return { used, problem: null }
}
// goal を呼ぶ手の同一性: 同じ前半の手が開いていればその subject、無ければ確定した subject の種類の数 + 1 の番号。
function goalSubject(H) {
  const base = 'call:goal:-:-#'
  const { rows } = H.runOf('loom')
  const open = openHandsOf(rows).find((h) => h.subject.startsWith(base))
  if (open) return open.subject
  const settled = new Set(rows.filter((r) => r.kind === 'settle' && r.subject.startsWith(base)).map((r) => r.subject))
  return `${base}${settled.size + 1}`
}

// 今の run の前に todo を展開した run のうち、直前から続く取り消した run（新しい順）。
function cancelledBefore(H, L) {
  const { run_id: now, run_dir: dir } = H.ownRun()
  const out = []
  const past = Object.entries(L.run_todos || {}).filter(([id]) => id !== now).sort((a, b) => b[1] - a[1])
  for (const [id, todoRun] of past) {
    const run = readRun(path.join(path.dirname(dir), id))
    if (!run.end || run.end.state !== 'cancelled') break
    out.push({ todo_run: todoRun, rows: run.rows })
  }
  return out
}

// 直前の run が取り消しで終わっていれば、その事項の行を起きた順に同じ中身で今の run へ写す。
// 途中で終わった写しの続きは、在る行が写し元の先頭と同じことを照らして残りだけを足す。ledger の再送の判定は対象の最後の行しか見ないので、先頭から送り直せない。
function carryItems(H, L) {
  const [prev] = cancelledBefore(H, L)
  if (!prev) return
  const itemRows = (rows) => rows.filter((r) => RUN_ROW_CLASSES.item.includes(r.kind))
    .map(({ kind, stage, round, subject, versions, refs, item }) => ({ kind, stage, round, subject, versions, refs, item }))
  const want = itemRows(prev.rows)
  const have = itemRows(H.runOf('loom').rows)
  if (canon(have) !== canon(want.slice(0, have.length))) {
    throw new LedgerError('今の run に、取り消した run から引き継ぐ途中でない事項の行がある（record-hand --cancel で今の run を終え、expand-todo を流し直す）')
  }
  for (const row of want.slice(have.length)) H.record(row)
}

// 展開し直すと今の run へ引き継がれる事項の行があるか。
function heldItems(H, L, b) {
  const rows = b.ended ? (b.end_state === 'cancelled' ? H.runOf('loom').rows : []) : cancelledBefore(H, L).slice(0, 1).flatMap((r) => r.rows)
  return rows.some((r) => RUN_ROW_CLASSES.item.includes(r.kind))
}

// goal の照合役の指摘を採らないと決めた判断（契約 request.json の judged）の、報告の開示の 1 行。
function judgedNote({ id, outcome, parts, judgment: j }) {
  const line = `依頼文の ${parts.join('・')} から照合役が挙げた成果を、判断で goal に加えなかった（${id}）: ${outcome}。選んだ案: ${j.chosen}。退けた案: ${j.rejected.join('、')}。根拠: ${j.grounds.join('、')}。仮定: ${j.assumptions.join('、')}。仮定が外れたときの影響: ${j.impact}`
  return line.replace(/\s+/g, ' ')
}

function cmdExpandTodo(o) {
  const stateDir = need(o, 'state')
  const skips = parseSkipArgs(o.skip)
  const extraLayerFiles = parseLayerFiles(o['layer-files'])
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    const snap = readSnapshot(stateDir)
    if (!goalReady(snap.goal, snap.goalStatus)) {
      throw new LedgerError('goal が確定していないか、受け止められていない成果（unmet）が残っているため todo を展開できない（loom next で goal を進める）')
    }
    const request = readContract(stateDir, KIND.GOAL_REQUEST)
    if (!request || request.goal_version !== snap.goal.version) {
      throw new LedgerError('今の goal の版の依頼原文の分類（out/goal/request.json）が無いため todo を展開できない（goal の init に --parts を渡さずに固定した goal は、この run では使えない。新しい stateDir で init からやり直す）')
    }
    const nextPlaybook = o.playbook || L.playbook
    if (!playbookById(nextPlaybook)) throw new LedgerError(`未知の --playbook: ${nextPlaybook}`)
    assertAnalysisLayerFiles(stateDir, nextPlaybook, extraLayerFiles && extraLayerFiles.analysis)
    if (!b.ended && L.run_todos && L.run_todos[b.run_id] !== undefined) {
      throw new LedgerError(`今の run（${b.run_id}）には既に todo-${L.run_todos[b.run_id]}.json が展開されている`)
    }
    const review = isReview(nextPlaybook)
    if (!review && !L.executable) throw new LedgerError(`--no-exec で始めた台帳は playbook ${nextPlaybook} を展開できない（テストと検証を実行する）。--no-exec を付けずに新しい stateDir で init からやり直す`)
    const unmeasurable = review ? [] : numericIds(snap.goal).filter((id) => !L.measure.some((m) => m.criterion === id))
    if (unmeasurable.length) throw new LedgerError(`数値の基準（${unmeasurable.join('・')}）の測定の定義（--measure）が無い。--measure つきの新しい stateDir で init からやり直す`)
    const givenSource = ['pr', 'diff', 'target'].some((k) => o[k] !== undefined)
    if (!review && givenSource) throw new LedgerError('--pr・--diff・--target は playbook review の展開だけが受ける')
    if (review && !isReview(L.playbook) && heldItems(H, L, b)) {
      throw new LedgerError('取り消した run から引き継ぐ事項があるので、playbook review に切り替えられない（引き継ぎは直前から続く取り消しだけを見るので、間に review を挟むと失われる）。元の playbook で続けるか、新しい stateDir で始める')
    }
    // review に渡した層のファイルは、照らす先を共有する他の playbook の run に混ぜない。
    const layerField = review ? 'review_layer_files' : 'layer_files'
    if (extraLayerFiles) L[layerField] = { ...(L[layerField] || {}), ...extraLayerFiles }
    if (review && (givenSource || !L.review_source)) L.review_source = reviewSourceOf(o)
    applyAnalyzeDefaults(stateDir, L, nextPlaybook, null)
    const existingArtifacts = new Set(o.artifact || [])
    for (const [layer, files] of Object.entries(L.layer_files || {})) {
      // 既存の分析は既定の path を置くだけなので、ファイルが在る時だけ黒板に在る層として数える。
      const present = layer === 'analysis' ? (files || []).filter((f) => existsSync(f)) : files
      if (Array.isArray(present) && present.length) existingArtifacts.add(layer)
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
    const contract = review ? reviewContractOf(L, stateDir, { source: L.review_source, given: extraLayerFiles, run: nextTodoRun }) : null

    if (b.ended) H.continueRun()
    // 引き継ぎは todo の展開より前に終える。展開の後では、途中で終わった引き継ぎを expand-todo で続けられない。
    carryItems(H, L)
    const cur = H.ownRun()
    L.playbook = nextPlaybook
    if (!L.run_todos) L.run_todos = {}
    L.run_todos[cur.run_id] = nextTodoRun
    L.omitted_basis = res.omitted_basis
    L.stopped = null
    L.disclosed_findings = []
    // 入りと周は run ごとに 1 から数えるので、前の run の版・封印・確定を残すと今の run のものと見分けられない。
    L.generated = null
    L.sealed = null
    L.finalized = null
    for (const note of request.judged.map(judgedNote)) if (!L.notes.includes(note)) L.notes.push(note)

    // 対象の契約の無い review の todo を残さないよう、契約を先に書く。
    if (contract) H.writeContract(`review-${nextTodoRun}.json`, contract)
    H.writeContract(`todo-${nextTodoRun}.json`, res.todo)
    if (res.skipped.length) {
      const summary = res.skipped.map((s) => `${s.stage}(${s.reason})`).join(' / ')
      H.decide(L, { kind: 'mode', decision: `段を外した: ${summary}`, pointers: [`path:${L.sources.goal}`] })
    }
    persist(H, L, { ...snap, todo: res.todo })
    return { ok: true, run_id: cur.run_id, todo_run: nextTodoRun, playbook: L.playbook, todo: res.todo, skipped: res.skipped, ...(contract ? { review: contract } : {}) }
  }))
}

// record-hand の入り。--entry が無ければ todo の今の入り。
function entryOf(o, todo, stage) {
  const entry = o.entry !== undefined ? Number(o.entry) : stageEntry(todo, stage)
  if (!Number.isInteger(entry) || entry < 1) throw new LedgerError(`段 ${stage} の entry が定まらない`)
  return entry
}

// 証拠不足の一時停止。未確定の手は確定させず、run も終えない。
function evidenceStop(H, L, snap, b, reasons, extra = {}, view = {}) {
  const d = { stop: 'blocked', cause: 'insufficient_evidence', ...extra, reasons, agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) }
  L.stopped = { stop: 'blocked', cause: 'insufficient_evidence', reasons: d.reasons }
  L.report = playbookReport(H, L, snap, d, view)
  persist(H, L, snap)
  return { ok: true, stop: 'blocked', cause: 'insufficient_evidence', run_id: b.run_id, reasons: d.reasons, report: L.report }
}

function cmdRecordHand(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => recordHandIn(H, o, stateDir)))
}

// record-hand の本体。lock の中で呼ぶ（single-hand の record も同じ lock の中でこれを呼ぶ）。外部の結果と手を同じ行に確定する。
function recordHandIn(H, o, stateDir, single = null) {
  {
    const b = H.ownRun()
    const L = loadLedger(H)
    if (b.ended) throw new LedgerError(`終わった run（${b.run_id}）には手を記録できない（続けるには expand-todo を流す）`)
    const snap = readSnapshot(stateDir)
    const todo = snap.todo

    if (o.cancel) {
      const reason = o.reason || '明示的な取消により run を終了した'
      L.stopped = { stop: 'cancelled', reasons: [reason] }
      L.report = playbookReport(H, L, { ...snap, todo }, { stop: 'cancelled', reasons: [reason], agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) })
      persist(H, L, { ...snap, todo })
      return { ok: true, stop: 'cancelled', reasons: [reason], report: L.report }
    }

    // 問いで止まらない（docs/design/loom-playbook.md「利用者へ返すとき」）。問いは根拠と選んだ案を --judgment で記録して進み、
    // 明示の承認が要る外部操作は --hold で保留して独立な作業を続ける。
    if (o.question !== undefined) {
      throw new LedgerError('--question では止まらない。既存の決定・調査・実験の順に根拠を集めて --judgment で記録するか、明示の承認が要る外部操作なら --hold で保留する')
    }
    const itemOps = ITEM_OPS.filter((k) => o[k] !== undefined)
    if (itemOps.length) {
      needExpanded(L, b.run_id)
      if (itemOps.length > 1) throw new LedgerError(`${ITEM_OPS.map((k) => `--${k}`).join('・')} は別の呼び出しで渡す: ${itemOps.map((k) => `--${k}`).join(', ')}`)
      let out
      if (o.judgment !== undefined) {
        const j = parseJudgment(o.judgment)
        recordJudgment(H, L, j)
        out = { judged: j.id, source: j.source, conditional: j.source === 'judgment', affects: j.affects }
      } else if (o.hold !== undefined) {
        out = { held: recordHold(H, o.hold) }
      } else if (o.release !== undefined) {
        out = { released: recordEvidenceRelease(H, o.release) }
      } else if (o.instruction !== undefined) {
        out = { instruction: recordInstruction(H, L, snap, b.run_id, o.instruction) }
      } else {
        out = { resolved: recordResolve(H, o.resolve) }
      }
      L.stopped = null
      persist(H, L, { ...snap, todo })
      return { ok: true, run_id: b.run_id, ...out }
    }

    if (o['insufficient-evidence']) {
      // 証拠不足は findings を書かず、周にも数えない。未確定の手は unsettled のまま残る。
      return evidenceStop(H, L, snap, b, [o.reason || '必須検査の証拠が不足している'])
    }

    if (!todo) throw new LedgerError('todo が展開されていない（先に expand-todo を流す）')
    const stage = need(o, 'stage')
    if (o.hand === 'probe') return recordProbe(H, L, snap, b, o, stage, stateDir)
    let V = reviewView(L, snap)
    const changed = changedReviewFiles(V)
    if (changed.length) return changedReviewStop(H, L, snap, b, changed)
    if (V.review && (o['layer-files'] !== undefined || o['target-files'] !== undefined)) throw new LedgerError('review の対象と参照は expand-todo で決まる（record-hand は --layer-files・--target-files を受けない）')
    const hand = Number(need(o, 'hand'))
    if (![1, 2, 3, 4].includes(hand)) throw new LedgerError(`--hand は 1・2・3・4 のどれか: ${o.hand}`)
    const subkind = need(o, 'subkind')
    const entry = entryOf(o, todo, stage)
    const reviewHand = hand === 2 || hand === 4
    const checkName = (Array.isArray(o.check) ? o.check[0] : o.check) || (reviewHand ? checkNameOf(subkind) : null)
    const method = reviewHand ? (o.method || (subkind.startsWith('machine:') ? 'machine' : 'llm')) : null
    const loomWrites = reviewHand && LOOM_CHECKS.includes(checkName)
    // loom が指摘を書くのは自分の機械検査（LOOM_CHECKS）の手 2・4 だけ。他の check の指摘を渡されたら、捨てて受理せずに拒む。
    if (o['findings-file'] !== undefined && !loomWrites) {
      throw new LedgerError(`--findings-file を受けるのは loom の機械検査（${LOOM_CHECKS.join('・')}）の手 2・4 だけ（手 ${hand}・check ${checkName ?? '無し'}。この check の指摘は audit write-findings か verify が書く）`)
    }
    if (loomWrites && method !== 'machine') throw new LedgerError(`loom の機械検査 ${checkName} の --method は machine: ${method}`)
    // 指摘を渡さない loom の機械検査を指摘 0 件として確定させない（指摘が無いことは空の配列で明示する）。
    // 場合の照合は loom が自分で計算する（呼び手の指摘を受けない）。
    const computed = loomWrites && COMPUTED_CHECKS.includes(checkName)
    if (computed && o['findings-file'] !== undefined) throw new LedgerError(`${checkName} の指摘は loom が対象と証拠から計算する（--findings-file を受けない）`)
    if (loomWrites && !computed && o['findings-file'] === undefined) throw new LedgerError(`loom の機械検査 ${checkName} の手は --findings-file が要る（指摘が無ければ [] を渡す）`)

    const run = H.runOf('loom')
    const runRows = run ? run.rows : []
    const round = o.round !== undefined ? Number(o.round) : currentRoundFor(runRows, stage, entry)

    if (hand <= 2 && STAGE_SPECS[stage]?.designContracts) {
      if (o['target-files'] !== undefined) throw new LedgerError(`段 ${stage} の手 ${hand} は --target-files を受けない（手 2 の対象は手 1 の契約に決まっている）`)
      if (hand === 1) {
        const openHands = openHandsOf(runRows)
        const subject = handSubject(runRows, openHands, { stage, entry, round, hand, subkind })
        const open = openHands.find((h) => h.stage === stage && h.round === round && h.subject === subject)
        const problem = open ? docDesignOf(stateDir, stage, open, runRows).problem : 'next が返した手 1 が開いていない'
        if (problem) throw new LedgerError(`段 ${stage} の手 1 を確定できない: ${problem}（references/create.md の「手 1」の順に流し直す）`)
      }
    }
    const extraLayerFiles = parseLayerFiles(o['layer-files'])
    assertAnalysisLayerFiles(stateDir, L.playbook, extraLayerFiles && extraLayerFiles.analysis)
    if (extraLayerFiles) L.layer_files = { ...(L.layer_files || {}), ...extraLayerFiles }
    if (o['target-files'] !== undefined) {
      const tf = parseArgv(o['target-files'], '--target-files').map((p) => resolveExistingFile(p, '--target-files'))
      if (stage === 'analyze') {
        const problem = analyzePathProblem(stateDir, hand <= 2 ? 'design' : 'analysis', tf)
        if (problem) throw new LedgerError(`--target-files: ${problem}`)
      }
      if (!L.stage_artifacts) L.stage_artifacts = {}
      L.stage_artifacts[`${stage}:${hand <= 2 ? 'design' : 'generate'}`] = tf
    }
    // 控える段の手 3: 生成の担当が書き終えた版（DRAFT_STATUS の tree_digest）をこの入り・周に結ぶ。結べなければ手を受けない（I6）。
    if (hand === 3 && sealSpecOf(stage)) {
      const st = readContract(stateDir, KIND.DRAFT_STATUS)
      const problem = generatedProblem(L, stateDir, stage, st)
      if (problem) throw new LedgerError(`段 ${stage} の手 3 を確定できない: ${problem}`)
      L.generated = { ...(L.generated || {}), [stage]: { entry, round, tree_digest: st.tree_digest, work: st.work, single: Boolean(single) } }
    }
    V = reviewView(L, snap)
    const now = { ...snap, run_rows: runRows }
    if (single) {
      const versions = computeVersions(V, now, { stage, hand, subkind, check: checkName })
      if (staleKeys(single.view.versions, versions, hand).length) refuse(REFUSALS.stale, '記録対象の版が開始時と違う')
    }
    const unsettled = hand === 4 ? fullRecordProblem(L, now, { stage, entry, round, check: checkName }) : null
    if (unsettled) throw new LedgerError(`段 ${stage} の手 4 の ${checkName} を確定できない: ${unsettled}（next が手に載せた verify の定義で stage-full から流し直す）`)
    let coverage = null
    if (checkName === 'goal_coverage') {
      coverage = goalCoverage(L, now)
      if (hand !== 4 || !coverage || coverage.stage !== stage || coverage.entry !== entry || coverage.round !== round) throw new LedgerError('goal_coverage は最後の段の今の入りと周の手 4 だけが受ける（next が返した手をそのまま記録する）')
      const undetermined = goalUndetermined(now, coverage)
      if (undetermined) return evidenceStop(H, L, snap, b, undetermined, {}, { checked: true })
    }

    const refs = [`hand:${hand}`, `subkind:${subkind}`]

    let caseCount = null
    let caseRecord = null
    let traceInfo = null
    let testDesignInfo = null
    if (loomWrites) {
      let rawFindings
      const origins = originsOf(V, stage, hand, checkName)
      if (computed && checkName === 'design_trace') {
        const t = designTraceFindings(V, stateDir, origins)
        rawFindings = t.findings
        traceInfo = { findings: t.findings.length, required: t.required.map((r) => r.id), rework: t.rework }
        // 読めない印は照合していない。指摘 0 件を検査済みとして扱わず、報告に未検査と開示する。
        const unreadable = traceUnreadableMarks(basisLayerFiles(V, 'spec'))
        if (unreadable.length) {
          const note = `段 ${stage} の仕様→設計→性質→証拠の照合（design_trace）は次の行の印を読めず未検査: ${unreadable.map((u) => `${u.path}:${u.line}`).join('、')}。受ける形は、行頭か箇条書き（-・*）か見出し（#〜######）の記号の直後の ID（例 SP-PAY-001）と、その直後の [${TRACE_KINDS.join('|')}]`
          if (!L.notes.includes(note)) L.notes.push(note)
        }
        // 精緻化の要る仕様の ID（状態遷移・組み合わせ・不変条件の印）が無ければ形式検証を流さない。理由を記録し、止めない。
        if (!t.required.length && !unreadable.length) {
          const note = `段 ${stage} の仕様→設計→性質→証拠の照合（design_trace）は対象無し: 仕様の層に状態遷移・組み合わせ・不変条件の印の付いた ID が無いので fm-run を流していない`
          if (!L.notes.includes(note)) L.notes.push(note)
        }
      } else if (computed && checkName === 'test_design') {
        const t = testDesignFindings(V, snap)
        rawFindings = t.findings
        testDesignInfo = { findings: t.findings.length, spec_ids: t.spec_ids }
        if (!t.spec_ids.length) {
          const note = 'テストの設計の照合（test_design）は仕様の ID との対応が未検査: 仕様に ID の宣言行が無い'
          if (!L.notes.includes(note)) L.notes.push(note)
        }
      } else if (computed && (checkName === 'analysis_design' || checkName === 'analysis_evidence')) {
        const a = analysisFindings(V, snap, origins[0])
        rawFindings = a.findings
        for (const note of a.notes) if (!L.notes.includes(note)) L.notes.push(note)
      } else if (coverage) {
        rawFindings = goalCoverageFindings(now, coverage)
      } else if (computed) {
        const result = caseCoverageFindings(V, stateDir, origins)
        rawFindings = result.findings
        caseCount = rawFindings.length
        // 実施の状態は指摘と同じ記録に置く（#596）。版は確定の行と同じ式で、記録だけで確定の行と今の版に照らせる。
        caseRecord = caseCoverageRecord(V, result, computeVersions(V, now, { stage, hand, subkind, check: checkName }))
        // 場合を照らしていない・対象が欠けた run の指摘 0 件を、場合の検査済みとして扱わず、報告に開示する。
        const note = {
          no_manifest: '場合の照合（case_coverage）は未検査: init に --cases（依頼文を覆う場合の manifest）が無い。指摘 0 件は分岐の網羅を意味しない',
          all_excluded: '場合の照合（case_coverage）は全件除外: --cases の manifest が依頼文の全ての節を対象外にした。指摘 0 件は分岐の網羅を意味しない',
          missing_targets: `段 ${stage}（入り ${entry}・周 ${round}）の手 ${hand} の場合の照合（case_coverage）は、確定した時点で対象か照らす先の一部が無かった: ${caseRecord.targets.filter((t) => !t.sha256).map((t) => t.path).join('、')}`,
        }[caseRecord.state]
        if (note && !L.notes.includes(note)) L.notes.push(note)
      } else {
        const fp = resolveExistingFile(o['findings-file'], '--findings-file')
        try { rawFindings = JSON.parse(readFileSync(fp, 'utf8')) } catch (e) { throw new LedgerError(`--findings-file を JSON として読めない: ${e.message}`) }
        if (!Array.isArray(rawFindings)) throw new LedgerError('--findings-file は指摘の JSON 配列')
      }
      // impl_tests（review が full の代わりに流す検査）の指摘は層を impl に固定した上で書く。
      const normalized = rawFindings.map((f) => {
        if (checkName !== 'impl_tests') return { ...f, severity: 'block' }
        const r = resolveTestFailureFinding(f)
        if (r.problem) throw new LedgerError(r.problem)
        return r.finding
      })
      const doc = { schema: 1, run: todo.run, entry, round, hand, check: checkName, method, findings: normalized, ...(caseRecord ? { case_coverage: caseRecord } : {}) }
      const file = findingsFile(doc)
      const HStage = openLedger(import.meta.url, stateDir, { stage })
      HStage.writeContract(file, doc)
      refs.push(`findings:${stage}/${file}`)
    }

    const subject = handSubject(runRows, openHandsOf(runRows), { stage, entry, round, hand, subkind })
    const versions = computeVersions(V, now, { stage, hand, subkind, check: checkName })
    if (single) {
      if (subject !== single.view.subject || staleKeys(single.view.versions, versions, hand).length) refuse(REFUSALS.stale, '試行または版が確定直前に変わった')
      const rec = reviewHand ? findCheckRecord(readFindings(stateDir), { run: todo.run, stage, entry, round, hand, check: checkName }) : null
      if (reviewHand && (!rec || rec.data.method !== method)) refuse(REFUSALS.mismatch, 'この検査の指摘記録が無い')
      const findings = rec?.data.findings ?? []
      const before = isBeforeHand({ stage, hand, subkind }) ? beforeEvidenceAt(stateDir, { run: todo.run, entry, round }, findings) : []
      if (before.length) refuse(REFUSALS.stale, openBeforeRefusal(before), { problems: before })
      // 確定後に指摘ファイルが更新されても、再送はその試行の判定を返す。
      const result = { class: classify({ ok: true }, findings), findings }
      refs.push(...sessionRefs(single), `payload:${single.digest}`, `single-result:${JSON.stringify(result)}`)
    }
    if (stage === 'analyze' && (hand === 2 || hand === 4)) freezeAnalyze(L, snap, hand)
    // 外部の再送は確定行だけで応答する。生成物の参照が未保存のうちに確定行を公開しない。
    L.stopped = null
    if (single) H.save(L)
    H.record({ kind: 'settle', stage, round, subject, state: 'settled', versions, refs })
    persist(H, L, { ...snap, todo })
    return { ok: true, run_id: b.run_id, stage, entry, round, hand, subkind, subject, versions, ...(caseCount === null ? {} : { case_coverage: { findings: caseCount, checked: !!(L.cases && L.cases.items && L.cases.items.length), state: caseRecord.state, passed: caseRecord.passed } }), ...(testDesignInfo ? { test_design: testDesignInfo } : {}), ...(traceInfo ? { design_trace: traceInfo } : {}) }
  }
}

// ---------------- probe の手（docs/design/loom-playbook.md「手段を変える」） ----------------
// 打ち切った試行が共に依る前提を、子のスキル probe で反証する。loom は問いの束を自分の置き場に書き（probe の init --query が読む）、
// 同じ stateDir で probe を流させる。probe の status の agents_total は起動数の合計（totalAgents）にそのまま入り、手段の切り替えも同じ実行予算を使う。
// 記録は呼び手の申告でなく、黒板の probe の答えと status から取り込む: 束（段・入り・周・開始の行・照らす先と検査条件の版）・実行・独立した確認・観測の引用を照らす。

const PROBE_INTENT = 'I1'
const squash = (t) => String(t ?? '').replace(/\s+/g, ' ').trim()
const lineCount = (f) => { try { return Math.max(1, readFileSync(f, 'utf8').split('\n').length) } catch { return 1 } }

// probe の手の照らす先（段の照らす先の層のファイル）と対象（段の設計・生成物のファイル）。
function probeFiles(L, stateDir, stage) {
  const spec = STAGE_SPECS[stage] || {}
  const basis = uniq((spec.basis || []).filter((l) => l !== 'goal').flatMap((l) => basisLayerFiles(L, l))).filter((f) => existsSync(f))
  const target = uniq([...handTargetFiles(L, stateDir, stage, 2), ...handTargetFiles(L, stateDir, stage, 4)]).filter((f) => existsSync(f) && !basis.includes(f))
  return { basis, target }
}

// 打ち切った試行がどこで失敗したか。問いの文面と next の案内が同じ文を使う。
const trialFailure = (d) => (d.cut === PROBE_CUT.reorderLimit
  ? `段 ${d.stage} の生成物の欠陥が、手段 ${d.trial.means} の間に ${d.trial.stopped.map((x) => `段 ${x.stage}（入り ${x.entry}・周 ${x.round}）`).join('・')} で見つかった`
  : `段 ${d.stage} の手段 ${d.trial.means} は周 ${d.trial.rounds.join('・')} で失敗した`)

// 問いの束（PROBE_QUERY_SCHEMA）。意図は 1 つで、閉集合 refuted・held、確認は別モデルが全て行う（verify.mode = all）。
function probeQueryOf(L, stateDir, d, bundle) {
  const { basis, target } = probeFiles(L, stateDir, d.stage)
  const readable = [...basis, ...target].map((file, i) => ({ id: `U${i + 1}`, file, start: 1, end: lineCount(file) }))
  const facts = d.trial.counterexamples.map((c, i) => ({
    id: `X${i + 1}`,
    type: 'counterexample',
    origin: `loom:${d.stage}:round-${d.round}`,
    unit: null,
    claim: c.claim || null,
    quote: c.quote || null,
    subject: null,
    obligation: null,
    layer: c.layer || null,
    severity: c.severity || null,
    confidence: null,
    claim_kind: null,
    evidence_level: null,
    locations: [],
    ...(c.path && c.quote ? { basis: { path: c.path, quote: c.quote } } : {}),
  }))
  const ids = facts.map((f) => f.id)
  return {
    schema: 1,
    bundle_id: bundle,
    stage_label: `loom-${d.stage}-probe`,
    plan_guide: null,
    prevention_guide: null,
    group: { enabled: false, guide: '', schema_hint: '{}' },
    units: readable.map((r) => ({ id: r.id, path: path.relative(L.repo, r.file) || r.file, file: r.file, start: r.start, end: r.end, context: basis.includes(r.file) })),
    facts,
    intents: [{
      id: PROBE_INTENT,
      key: `premise:${bundle}`,
      kind: 'premise',
      guide: `${trialFailure(d)}。反例は ${ids.join('・')}。`
        + '失敗した試行が共に依る前提を summary に 1 文で書く。その前提が偽なら違って出るはずの観察を readable_files か反例から逐語で quote に引き、'
        + '観察が前提と食い違えば refuted、前提どおりなら held と判定する。',
      verdicts: ['refuted', 'held'],
      verify: { mode: 'all', confirm_guide: '判定した役と別に、quote が readable_files か反例に逐語であり、summary の前提とその観察から verdict が導けるかを確かめる。' },
      basis: ids,
      related: [],
      omitted: 0,
      omitted_ids: [],
      omitted_more: 0,
      same_location: [],
      obligation: null,
      readable_files: readable,
    }],
  }
}

// 周の検査条件の今の版。その周に確定した手 2・4 の行ごとに、行に残った版でなく computeVersions で今の版を計算し直す
// （check 名は driver と同じ checkNameOf）。発行後に検査条件が変われば束が変わり、古い束の結果を拒める。
function currentRoundChecks(L, snap, runRows, { stage, entry, round }) {
  return uniq(settledReviewHands(runRows, { stage, entry, round })
    .map(({ hand, subkind }) => computeVersions(L, { ...snap, run_rows: runRows }, { stage, hand, subkind, check: checkNameOf(subkind) }).check)
    .filter(Boolean)).sort()
}

// probe の束。発行（next）と取り込み（record-hand）が同じこの式で計算する: 段・入り・周・最初の開始の行・照らす先の今の版・検査条件の今の版に、
// run_id を結ぶ（probeBundleId は stage-driver の式なので、run_id は検査条件の版の並びに run:<run_id> として混ぜる）。
function probeBundleOf(L, snap, runRows, runId, { stage, entry, round, startSeq }) {
  const basis = computeVersions(L, snap, { stage, hand: 1, subkind: 'design' }).basis
  const chk = [...currentRoundChecks(L, snap, runRows, { stage, entry, round }), `run:${runId}`]
  return probeBundleId({ stage, entry, round, startSeq, basis, chk })
}

// complete で終わったこの束の答えを取り込めない理由（取り込めれば null）。next の phase と record-hand がこの判定だけを使う。
// 引用は probe が受理したときと同じ quoteProblem で照らす（行番号を外すので、改行を潰さず生のまま渡す）。
function probeAnswerProblem({ st, issued, ans, query }) {
  if (!(Number.isInteger(st.agents_total) && st.agents_total > issued.agents)) return 'probe が役を起動していない（予算を使わない probe の結果は記録しない）'
  if (ans.undecided.some((u) => u.intent_id === PROBE_INTENT)) return 'probe が前提を判定できなかった（undecided）'
  const j = ans.judgments.find((x) => x.intent_id === PROBE_INTENT)
  if (!j) return `probe の答えに意図 ${PROBE_INTENT} の判定が無い`
  if (!['refuted', 'held'].includes(j.verdict)) return `probe の判定は refuted か held: ${j.verdict}`
  if (!j.confirm || j.confirm.verdict !== 'agree') return `別モデルの確認が判定に同意していない（${j.confirm ? j.confirm.verdict : '確認なし'}）。独立した結果の無い probe は記録しない`
  if (!squash(j.summary)) return 'probe の判定に前提（summary）が無い'
  if (!j.quote.trim()) return 'probe の判定に観測の引用（quote）が無い'
  const texts = [
    ...query.facts.flatMap((f) => [f.quote, f.claim]),
    ...query.intents.flatMap((it) => it.readable_files).map((rf) => { try { return readFileSync(rf.file, 'utf8') } catch { return null } }),
  ].filter((t) => typeof t === 'string')
  if (!texts.some((t) => !quoteProblem(j.quote, t))) return 'probe の観測の引用が、今の版の照らす先・対象・反例のどれにも逐語で無い（この対象に固有の観測でない）'
  return null
}

// probe の子が今どこにいるか（この束を init した後か）。probe の status は束の id を持たないので、束を出した時点の probe の周を基準にし、
// それより周が進んでいれば、loom が出した手順でこの束を init した後とみなす（loom は今の束の手順しか出さない）。
// problem は、complete だが答えを取り込めない（retry）ときの理由。
function probePhase(snap, issued, query, stateDir) {
  const st = snap.probeStatus
  const inited = !!(st && Number.isInteger(st.cycle) && st.cycle > issued.cycle)
  if (!inited) return { phase: st && st.pending ? 'other_pending' : 'fresh' }
  if (st.pending) return { phase: 'running' }
  const stop = st.stopped && st.stopped.stop
  if (stop === 'complete') {
    const bundle = query.bundle_id
    const ans = readContract(stateDir, KIND.PROBE_ANSWER, { file: `answer-${bundle}.json` })
    if (!ans || ans.bundle_id !== bundle) return { phase: 'fresh' }
    const problem = probeAnswerProblem({ st, issued, ans, query })
    return problem ? { phase: 'retry', problem } : { phase: 'complete' }
  }
  if (stop === 'limit') return { phase: 'limit' }
  if (stop) return { phase: 'stopped' }
  return { phase: 'running' }
}

// probe の手を出す。束は最初の開始の行と今の版と run に結ぶ（再開しても同じ束、版が変われば別の束）。出した時点の probe の起動数と周を、実行の照合の基準に残す。
// 手順は probe の子の状態から出す: 未 init は init から、この束の途中（pending・波の間）は init せず next から、上限で止まったら config で上限を足して next から、
// complete なら record-hand だけ、record-hand が受けない答えの complete は init から流し直す。別の束の未回収の呼び出しが残れば、probe の init は拒むので報告して止まる。
function issueProbe(H, L, snap, stateDir, d, runRows, startSeq, runId) {
  const bundle = probeBundleOf(L, snap, runRows, runId, { stage: d.stage, entry: d.entry, round: d.round, startSeq })
  const queryRel = `probe-query-${bundle}.json`
  const query = probeQueryOf(L, stateDir, d, bundle)
  H.writeOwn(queryRel, JSON.stringify(query, null, 1))
  const queryFile = H.ownPath(queryRel)
  if (!L.probe_issued) L.probe_issued = {}
  if (!L.probe_issued[bundle]) {
    const ps = snap.probeStatus
    L.probe_issued[bundle] = {
      stage: d.stage, entry: d.entry, round: d.round, subject: d.subject, start_seq: startSeq,
      agents: ps && Number.isInteger(ps.agents_total) ? ps.agents_total : 0,
      cycle: ps && Number.isInteger(ps.cycle) ? ps.cycle : 0,
      at: new Date().toISOString(),
    }
  }
  const probeUsed = snap.probeStatus && Number.isInteger(snap.probeStatus.agents_total) ? snap.probeStatus.agents_total : 0
  const cap = probeUsed + Math.max(0, L.config.max_agents_total - totalAgents(snap))
  const { phase, problem } = probePhase(snap, L.probe_issued[bundle], query, stateDir)
  // 手順の命令はシェルに貼って流すので、パスを引用する。
  const state = sq(path.resolve(stateDir))
  const probeCmd = (sub) => `node ${sq(PROBE_CLI)} ${sub} --state ${state}`
  const recordCmd = `node ${sq(CLI_PATH)} record-hand --state ${state}`
  const recordProbeCmd = `${recordCmd} --stage ${d.stage} --entry ${d.entry} --round ${d.round} --hand probe を流す（当てはまらない手段は --skip-means <手段>:<理由>）`
  const init = `${probeCmd('init')} --query ${sq(queryFile)} --max-agents-total ${cap}`
  const loop = `${probeCmd('next')} を stop が出るまで流す。step が出るたびに probe の SKILL.md「Workflow を呼ぶ」で args を流し、${probeCmd('ingest')} --call <call_id> --result <file> を流す`
  const record = `stop が complete なら ${recordProbeCmd}`
  const fail = 'init が失敗したか complete 以外で止まったら、probe の出力を報告して止まる（record-hand は答えの無い probe を拒む）'
  const noInit = `この束は init 済み。init し直さない（probe は途中の呼び出しがあれば init を拒み、無ければ途中の結果を消す）`
  const steps = {
    fresh: [init, loop, record, fail],
    running: [noInit, loop, record, fail],
    limit: [noInit, `${probeCmd('config')} --max-agents-total ${cap} で probe の上限を今の残りの予算まで足す`, loop, record, fail],
    retry: [`probe はこの束で complete だが、答えを record-hand が受けない: ${problem}。未回収の呼び出しも使える途中の結果も無いので、init から流し直す（probe は pending が無ければ init を受ける）。流し直さないなら ${recordCmd} --insufficient-evidence で止まる`, init, loop, record, fail],
    complete: [noInit, `probe はこの束で complete。${recordProbeCmd}`],
    stopped: [noInit, `probe はこの束で ${snap.probeStatus && snap.probeStatus.stopped ? snap.probeStatus.stopped.stop : ''} で止まっている。probe の出力を報告して止まる`],
    other_pending: [`probe に別の束（古い版か別の周）の未回収の呼び出し ${snap.probeStatus && snap.probeStatus.pending ? snap.probeStatus.pending.call_id : ''} が残り、init は拒まれる。その結果は使わない。probe の出力を報告して止まる`],
  }[phase]
  return {
    bundle_id: bundle,
    query_file: queryFile,
    answer_file: `out/probe/answer-${bundle}.json`,
    max_agents_total: cap,
    phase,
    steps,
  }
}

// probe の結果を取り込む。次の next は単純化 → 代替案 → 再分解のうち、まだ使っておらず飛ばしてもいない手段の手 1 へ入り直す。
function recordProbe(H, L, snap, b, o, stage, stateDir) {
  const todo = snap.todo
  const entry = entryOf(o, todo, stage)
  const run = H.runOf('loom')
  const runRows = run ? run.rows : []
  const round = o.round !== undefined ? Number(o.round) : currentRoundFor(runRows, stage, entry)
  // 段の中の打ち切りは段が in_progress の間、並べ直しの打ち切りは段が passed の間だけ probe を待つ。
  const reorder = todo.items.some((i) => i.stage === stage && i.state === 'passed')
  const subject = probeSubject({ entry, stage, round, reorder })
  if (!openHandsOf(runRows).some((u) => u.stage === stage && u.subject === subject)) {
    throw new LedgerError(`段 ${stage} の周 ${round} に始めた probe の手が無い（next が返した probe の手だけを記録する。確定した probe は記録し直さない）`)
  }
  const startSeq = firstStartSeq(runRows, { stage, subject }, null)
  const versions = computeVersions(L, snap, { stage, hand: 1, subkind: 'design' })
  const bundle = probeBundleOf(L, snap, runRows, b.run_id, { stage, entry, round, startSeq })
  const issued = L.probe_issued && L.probe_issued[bundle]
  if (!issued) {
    const old = Object.keys(L.probe_issued || {}).filter((k) => L.probe_issued[k].stage === stage && L.probe_issued[k].subject === subject)
    throw new LedgerError(old.length
      ? `probe を始めた後に照らす先か検査条件の版が変わった（古い版の束 ${old.join('・')} の結果は使わない）。next から今の版の probe の手を受け取り直す`
      : `束 ${bundle} の probe の手を next が返していない`)
  }
  const st = snap.probeStatus
  if (!st || !st.stopped || st.stopped.stop !== 'complete') {
    throw new LedgerError(`probe が complete で終わっていない（${st && st.stopped ? st.stopped.stop : '未実行'}）。未実行・途中・上限で止まった probe の結果は記録しない`)
  }
  if (!(Number.isInteger(st.cycle) && st.cycle > issued.cycle)) throw new LedgerError('束を出した後に probe が流れていない（前の probe の結果は使わない）')
  const file = `answer-${bundle}.json`
  const ans = readContract(stateDir, KIND.PROBE_ANSWER, { file })
  if (!ans || ans.bundle_id !== bundle) throw new LedgerError(`probe の答え out/probe/${file} が無い（別の束・別の周・古い版の答えは使わない）`)
  let query = null
  try { query = JSON.parse(H.readOwn(`probe-query-${bundle}.json`)) } catch { /* 下で拒む */ }
  if (!query || query.bundle_id !== bundle) throw new LedgerError(`束 ${bundle} の問いが loom の置き場に無い`)
  const problem = probeAnswerProblem({ st, issued, ans, query })
  if (problem) throw new LedgerError(problem)
  const j = ans.judgments.find((x) => x.intent_id === PROBE_INTENT)
  const premise = squash(j.summary)
  if (o['probe-result'] !== undefined && o['probe-result'] !== j.verdict) throw new LedgerError(`--probe-result（${o['probe-result']}）が probe の答え（${j.verdict}）と違う`)

  const trail = meansTrail({ todo, runRows, stage })
  const skips = (o['skip-means'] || []).map((raw) => {
    const i = raw.indexOf(':')
    const means = i < 0 ? raw : raw.slice(0, i)
    const reason = i < 0 ? '' : raw.slice(i + 1).trim()
    if (!MEANS.includes(means) || means === 'initial') throw new LedgerError(`--skip-means の手段は ${MEANS.filter((m) => m !== 'initial').join('・')} のどれか: ${means}`)
    if (!reason) throw new LedgerError(`--skip-means は <手段>:<理由> の形（当てはまらない理由を残す）: ${raw}`)
    if (trail.used.includes(means)) throw new LedgerError(`使った手段は飛ばせない: ${means}`)
    return `skip:${means}:${reason}`
  })
  const refs = [
    'hand:probe', 'subkind:probe', `probe:${j.verdict}`, `premise:${premise}`, `bundle:${bundle}`,
    `evidence:out/probe/${file}#${sha16(canon(ans))}`, `confirm:${j.confirm.verdict}`, ...skips,
  ]
  H.record({ kind: 'settle', stage, round, subject, state: 'settled', versions, refs })
  L.probe_issued[bundle] = { ...issued, recorded: true }
  L.stopped = null
  persist(H, L, snap)
  return { ok: true, run_id: b.run_id, stage, entry, round, hand: 'probe', subject, probe: j.verdict, premise, bundle_id: bundle }
}

function cmdNext(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  // 記録できない間は次の手に進まない（台帳も参照も書かずに blocked を返す）。
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    const snap = readSnapshot(stateDir)
    if (!b.ended) {
      // 今の run の todo が黒板に在るときだけ照らす（前の review の対象は、終わった後に直されていてよい）。
      const V = snap.todo && L.run_todos && L.run_todos[b.run_id] === snap.todo.run ? reviewView(L, snap) : L
      const changed = changedReviewFiles(V)
      if (changed.length) return changedReviewStop(H, L, snap, b, changed)
      // --advance-only は手を確定しない。ここで確定すると、single-hand で開始した手に会話と担い手が残らない。
      if (!o['advance-only']) H.settleOwn({ peerOf, childOf: childOf(L, snap, V.stage_specs) })
    }
    return nextHand(H, L, snap, stateDir, b, { advanceOnly: o['advance-only'] === true })
  }))
}

// 今の黒板で次に決まるもの（手・周の終わり・停止）。書き込まない。
function decideNow(H, L, snap, stateDir, todo, maxAgentsTotal = L.config.max_agents_total) {
  const findings = readFindings(stateDir)
  const run = H.runOf('loom')
  const runRows = run ? run.rows : []
  const now = { ...snap, todo, run_rows: runRows }
  const V = reviewView(L, now)
  const openHands = openHandsOf(runRows)
  const decided = decidePlaybook({
    todo,
    findings,
    runRows,
    openHands,
    currentVersions: (ctx) => computeVersions(V, now, ctx),
    stageSpecs: V.stage_specs,
    agentsTotal: totalAgents(snap),
    maxAgentsTotal,
    recordProblem: (at) => fullRecordProblem(L, now, at),
  })
  const d = codeWithoutTest(L, now, decided) || haltedHand(decided, { openHands, runRows, snap, stageSpecs: V.stage_specs }) || decided
  return { findings, runRows, now, V, d }
}

// advanceOnly は周の終わりだけを処理し、次の手は開始せずに位置を返す（続きを single-hand の begin が開始する）。
function nextHand(H, L, snap, stateDir, b, { advanceOnly = false } = {}) {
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

  // goal が進めてよい状態でなければ goal を先に呼ぶ。
  if (!goalReady(snap.goal, snap.goalStatus)) {
    if (advanceOnly) throw new LedgerError('goal が確定していないので進める周が無い（--advance-only を付けずに next を流す）')
    const versions = { goal: snap.goal ? snap.goal.version : null, basis: null, target: null, check: null }
    const r = H.record({ kind: 'start', stage: 'goal', round: L.cycle, subject: goalSubject(H), state: 'started', versions, refs: ['skill:goal'] })
    H.setAttempt(r.attempt)
    L.stopped = null
    persist(H, L, snap)
    return { ok: true, action: 'call', skill: 'goal', run_id: b.run_id, ...(snap.goalStatus ? { command: 'next', args: {} } : { command: 'init', args: goalArgs(L) }) }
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
    L.report = playbookReport(H, L, { ...snap, todo }, d)
    persist(H, L, { ...snap, todo })
    return { ok: true, stop: 'blocked', cause: 'board_inconsistent', reasons: d.reasons, report: L.report }
  }

  for (;;) {
    const { findings, runRows, now, V, d } = decideNow(H, L, snap, stateDir, todo)

    if (d.action === 'round_end') {
      // 並べ直しの出来事の行は todo より先に書く。todo の後では止まった周を判断し直さず、途中で終わると行を足せない。
      if (d.outcome === 'reorder') {
        H.record({
          kind: 'rework',
          stage: d.stage,
          round: d.round,
          subject: reorderSubject({ entry: d.entry, stage: d.stage, round: d.round }),
          state: 'reorder',
          refs: [`from:${d.from}`, ...d.cause],
        })
      }
      // 生成物を控える段（STAGE_SPECS の generator.seal）は、合格の前に監査した版を控える（I6）。控えられなければ合格させず止める。
      if (d.outcome === 'pass') {
        const sealStop = sealStage(H, L, snap, stateDir, todo, d)
        if (sealStop) return sealStop
      }
      todo = applyRoundEnd(todo, d)
      H.writeContract(`todo-${todo.run}.json`, todo)
      if (d.outcome === 'reorder') continue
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
          // 試行の履歴（反例・版・移った手段）はこの行に載せ、runlog から復元する（stage-driver の meansTrail）。
          refs: [
            ...d.open_findings.map((f) => f.key),
            ...(d.cx || []).map((k) => `cx:${k}`),
            ...(d.ver ? [`ver:${d.ver}`] : []),
            ...(d.chk || []).map((v) => `chk:${v}`),
            ...(d.switch ? [`means:${d.switch.to}`] : []),
          ],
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
      L.report = playbookReport(H, L, { ...snap, todo }, stopDoc)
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

    // 全ての段が終わっても、解決していない事項（訂正・解除で開き直したものと保留）が残れば完了にしない（T7・T8・T9）。
    // review は合否を決めないので照らさず、指摘を報告に載せる。
    if (d.action === 'stop' && d.stop === 'complete' && V.review) {
      d.review_records = findings.filter((r) => r.data.run === todo.run)
      d.review_queries = listContracts(stateDir, KIND.PROBE_QUERY).map((q) => q.data)
    } else if (d.action === 'stop' && d.stop === 'complete') {
      const stale = staleAuditStop(L, snap, todo, runRows, findings)
      const j = stale || goalCoverageStop(L, now) || completionStop(H, L, snap)
      if (j.stop === 'complete') d.conditional = j.conditional
      else Object.assign(d, j)
    }

    if (d.action === 'stop') {
      const stopDoc = {
        ...d,
        agents_total: totalAgents(snap),
        goal_source_changes: sourceChangesOf(snap),
      }
      L.stopped = { stop: d.stop, reasons: d.reasons, ...(d.cause ? { cause: d.cause } : {}) }
      L.report = playbookReport(H, L, { ...snap, todo }, stopDoc)
      persist(H, L, { ...snap, todo })
      return {
        ok: true,
        action: 'stop',
        run_id: b.run_id,
        todo_run: todo.run,
        stop: d.stop,
        reasons: d.reasons,
        ...(d.cause ? { cause: d.cause } : {}),
        // 止まった手の位置: 記録の無い手（missingRecord。書き手がどの記録を書けばよいかを示す）と、子が止まった手（haltedHand）。
        ...(d.hand ? { stage: d.stage, entry: d.entry, round: d.round, hand: d.hand } : {}),
        ...(d.check ? { check: d.check } : {}),
        ...(d.halted_skill ? { subject: d.subject, halted_skill: d.halted_skill } : {}),
        ...(d.questions ? { questions: d.questions } : {}),
        ...(d.resume ? { resume: d.resume } : {}),
        agents_total: totalAgents(snap),
        report: L.report,
      }
    }

    // d.action === 'hand'
    if (advanceOnly) {
      L.stopped = null
      persist(H, L, { ...snap, todo })
      return { ok: true, action: 'advanced', run_id: b.run_id, todo_run: todo.run, stage: d.stage, entry: d.entry, round: d.round, hand: d.hand, subkind: d.subkind }
    }
    return issueHand(H, L, snap, stateDir, b, { todo, d, runRows, V, now })
  }
}

// 決まった手を開始する（開始の行・試行・todo の in_progress）。next と single-hand の begin が同じ形を返す。
function issueHand(H, L, snap, stateDir, b, { todo, d, runRows, V, now }, extraRefs = []) {
  const r = H.record({
    kind: 'start',
    stage: d.stage,
    round: d.round,
    subject: d.subject,
    state: 'started',
    versions: d.versions,
    refs: [`hand:${d.hand}`, `subkind:${d.subkind}`, ...extraRefs],
  })
  H.setAttempt(r.attempt)
  let probe = null
  if (d.hand === 'probe') {
    probe = issueProbe(H, L, snap, stateDir, d, runRows, firstStartSeq(runRows, { stage: d.stage, subject: d.subject }, r.seq), b.run_id)
  }
  const started = markStarted(H, L, snap, todo, d)
  return describeHand(H, L, snap, b, { todo: started, d, V, now, probe }, extraRefs.length ? r.attempt : null)
}

// 開始した手の段を in_progress にし、停止の記録を消す。何度流しても同じ状態になる。
function markStarted(H, L, snap, todo, d) {
  const pending = todo.items.some((i) => i.stage === d.stage && i.state === 'pending')
  const started = pending ? { ...todo, items: todo.items.map((i) => (i.stage === d.stage ? { stage: i.stage, state: 'in_progress' } : i)) } : todo
  if (pending) H.writeContract(`todo-${todo.run}.json`, started)
  L.stopped = null
  persist(H, L, { ...snap, todo: started })
  return started
}

function describeHand(H, L, snap, b, { todo, d, V, now, probe }, attempt) {
  return {
    ok: true,
    ...(attempt ? { attempt } : {}),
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
    ...(d.method === 'llm' ? { audit: auditOf(H, V, snap, d) } : {}),
    ...(d.repro_key ? { repro_key: d.repro_key } : {}),
    // verify の stage-full に渡す定義。
    ...(d.check === 'full' ? { verify: { checks: L.checks, test: L.test, measure: measureFile(H, L) } } : {}),
    ...(d.check === 'goal_coverage' ? goalCoverageHand(H, L, now) : {}),
    ...(d.means ? { means: d.means } : {}),
    // 手 1 の入力（docs/design/loom-playbook.md「共通の段」）: 既存の分析（照らす先にしない）と、更新の対象としての既存の生成物を path と指紋で渡す。prd・spec には固定した場合も渡す。
    ...(d.hand === 1 ? { inputs: hand1Inputs(L, d.stage) } : {}),
    // probe の手: 打ち切った試行、起動する probe の問いと手順（docs/design/loom-playbook.md「手段を変える」）。
    ...(d.hand === 'probe' ? {
      cut: d.cut,
      trial: d.trial,
      probe,
      ask: `${trialFailure(d)}ので、段 ${d.stage} の手段 ${d.trial.means} を打ち切った。probe.steps のとおり probe を流し、失敗した試行が共に依る前提の反証を試みる。結果は probe の答えから record-hand --hand probe が取り込む`,
    } : {}),
  }
}

// 完了の照合の手に載せるもの: まだ報告していない実行指示、run の記録の場所、判定できない項目が残るときの流し直しの手順。
function goalCoverageHand(H, L, snap) {
  const { run_id, run_dir } = H.ownRun()
  const steps = goalUndetermined(snap, goalCoverage(L, snap))
  return {
    instructions: instructionsOf(L, snap, run_id).filter((x) => !x.reported).map(({ id, quote }) => ({ id, quote })),
    run_dir,
    ...(steps ? { undetermined: steps } : {}),
  }
}

const fileRefs = (files) => listOf(files).filter((f) => existsSync(f)).map((f) => ({ path: f, sha256: sha256Of(f) }))
function hand1Inputs(L, stage) {
  const lf = L.layer_files || {}
  return {
    analysis: stage === 'analyze' ? [] : fileRefs(lf.analysis),
    update_targets: fileRefs((STAGE_LAYERS[stage] || []).flatMap((layer) => lf[layer] || [])),
    ...(STAGE_SPECS[stage].designContracts && L.cases ? { cases: L.cases.items.map(({ id, when, then, grounds }) => ({ id, when, then, grounds })) } : {}),
  }
}

const sealSpecOf = (stage) => {
  const gen = STAGE_SPECS[stage] && STAGE_SPECS[stage].generator
  return gen && gen.seal ? gen : null
}
const isInside = (dir, f) => {
  const rel = path.relative(dir, f)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}
// 生成の担当の status が段 stage の書き終わりとして使えない理由（使えれば null）。読むのは ledger の契約だけ（兄弟を import しない）。
// 段の印: status に stage があれば今の段と照らす。stage を持たない status（init に --stage を渡さない run）は、手 4 の対象が status の work の docs/ の下にあることだけで段を確かめる。
function generatedProblem(L, stateDir, stage, st) {
  const gen = sealSpecOf(stage)
  if (!st) return `${gen.skill} の status が無い（${gen.skill} が書き終えていない）`
  if (st.phase !== 'audit') return `${gen.skill} が書き終えて監査の段にいない（phase: ${st.phase}）`
  if (typeof st.tree_digest !== 'string' || !st.tree_digest) return `${gen.skill} の書き終わりの版（tree_digest）が無い`
  if (typeof st.work !== 'string' || !st.work) return `${gen.skill} の文書の置き場（work）が無い`
  if (st.stage != null && st.stage !== stage) return `${gen.skill} の status は段 ${st.stage} のもの（今の段は ${stage}）`
  const targets = handTargetFiles(L, stateDir, stage, 4)
  if (!targets.length) return `段 ${stage} の手 4 の対象のファイルが無い`
  const docs = path.join(st.work, 'docs')
  const outside = targets.filter((f) => !isInside(docs, f))
  if (outside.length) return `手 4 の対象 ${outside.join('、')} が ${gen.skill} の文書の置き場 ${docs} の下に無い（別の段か別の repo の status）`
  return null
}

// 生成の担当の CLI のコマンドを子のプロセスで流す（loom は兄弟を import しない）。失敗すれば problem に理由、status に終了状態（起動の失敗と timeout は null）を返す。
function runGenerator(skill, command, stateDir) {
  const cli = path.join(path.dirname(CLI_PATH), '..', '..', skill, 'scripts', `${skill}-cli.mjs`)
  const r = spawnSync(process.execPath, [cli, command, '--state', stateDir], { encoding: 'utf8', timeout: 60_000 })
  let out = null
  try { out = JSON.parse(String(r.stdout || '').trim().split('\n').pop()) } catch { out = null }
  if (r.error) return { status: null, problem: `${command} を起動できない: ${r.error.message}` }
  if (r.status !== 0) return { status: r.status, problem: (out && out.error) || String(r.stderr || '').trim() || `${command} が終了状態 ${r.status} で終わった` }
  if (!out || out.ok !== true) return { status: r.status, problem: `${command} の出力を読めない` }
  return { out }
}

// 段の合格の前に、生成した担当の「監査した版を控える」コマンドを driver が子のプロセスで流す（docs/design/loom-playbook.md の P5、I6）。
// 控える前に、今の status が手 3 で結んだ版（同じ入り・周・tree_digest・work）のままかを確かめる。手 4 の後に書き直されて別の版が
// 書き終わっていれば、mark-audited はその版を受けるので、ここで拒む。控えた後も、控えた digest が結んだ版と同じかを確かめる。
// 拒んだら段を合格にせず blocked で止め、todo は書き換えない（次の next は同じ周の終わりを判断し直す）。控えた digest は L.sealed に段ごとに残す。
function sealStage(H, L, snap, stateDir, todo, d) {
  const gen = sealSpecOf(d.stage)
  if (!gen) return null
  const bound = L.generated && L.generated[d.stage]
  const st = readContract(stateDir, KIND.DRAFT_STATUS)
  let problem = generatedProblem(L, stateDir, d.stage, st)
  if (!problem && !boundAt(bound, d)) problem = `手 3 でこの入り ${d.entry}・周 ${d.round} の書き終わりの版を結んでいない`
  if (!problem && !boundVersion(bound, st)) {
    problem = `${gen.skill} の status が手 3 で結んだ版（${bound.tree_digest}・${bound.work}）から変わった（${st.tree_digest}・${st.work}）。監査した版でない`
  }
  let digest = null
  if (!problem) {
    const { out, problem: failed } = runGenerator(gen.skill, gen.seal, stateDir)
    if (failed) problem = failed
    else if (out.audited_digest !== bound.tree_digest) problem = `${gen.seal} が控えた版（${out.audited_digest}）が手 3 で結んだ版（${bound.tree_digest}）と違う`
    else digest = out.audited_digest
  }
  if (!problem) {
    L.sealed = { ...(L.sealed || {}), [d.stage]: { entry: d.entry, round: d.round, digest, single: bound.single } }
    // todo の合格より先に残す。逆だと、間で止まった時に封印の無い合格が残り、保存の関門が働かない。
    H.save(L)
    return null
  }
  const reasons = [
    `段 ${d.stage}（入り ${d.entry}・周 ${d.round}）は検査を通ったが、${gen.skill} の ${gen.seal} で監査した版を控えられない: ${problem}`,
    `${gen.skill} の木を監査した版に戻すか、${gen.skill} で書き直して手 3 から流し直す`,
  ]
  const resume = { stage: d.stage, entry: d.entry, round: d.round, hand: 4 }
  const doc = { stop: 'blocked', cause: 'insufficient_evidence', reasons, agents_total: totalAgents(snap), goal_source_changes: sourceChangesOf(snap) }
  L.stopped = { stop: 'blocked', cause: 'insufficient_evidence', reasons }
  L.report = playbookReport(H, L, { ...snap, todo }, doc)
  persist(H, L, { ...snap, todo })
  return { ok: true, action: 'stop', todo_run: todo.run, stop: 'blocked', cause: 'insufficient_evidence', seal: { skill: gen.skill, command: gen.seal, stage: d.stage }, reasons, resume, agents_total: totalAgents(snap), report: L.report }
}

// 本人の答えを記録した後の共通の処理（approve・correct）。
// 契約が読めないときに記録だけが残らないよう、snap は呼び手が最初の行を書く前に読んで渡す。
function answered(H, L, snap, id, text, decision) {
  L.answers.push({ id, text })
  L.stopped = null
  H.decide(L, { kind: 'answer', decision, pointers: [`path:${L.sources.request}`] })
  persist(H, L, snap)
  return { ok: true, id, cycle: L.cycle }
}

// T8（承認待ち）: 本人の明示の承認で保留を未解決に戻す。--hold は見せた保留の行の seq で、別の保留や後から置き直した保留への承認を拒む。
// 承認は外部操作を実行しない。呼び手が操作をした後、その観測を record-hand --resolve で記録するまで事項は解決しない。
function cmdApprove(o) {
  const stateDir = need(o, 'state')
  const id = need(o, 'id')
  const token = need(o, 'hold')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    if (b.ended) throw new LedgerError(`終わった run（${b.run_id}）の保留は承認できない`)
    needExpanded(L, b.run_id)
    const n = heldItem(H, id, 'approval')
    if (String(n.hold.seq) !== token) throw new LedgerError(`${id} の保留は seq ${n.hold.seq} で、承認の --hold ${token} と合わない（今の保留を本人に見せ直す）`)
    const snap = readSnapshot(stateDir)
    const answer = `approve ${id} hold ${n.hold.seq}`
    recordItem(H, { kind: 'release', subject: id, refs: [`approval:${id}:${n.hold.seq}`], item: { arrived: `本人の承認: ${n.hold.action}` } })
    return { ...answered(H, L, snap, id, answer, `answer ${id}: ${answer}`), state: 'open', executed: false }
  }))
}

// 本人の訂正（T9）: 判断の前提を訂正の記録で置き換え、その前提に依る事項だけを未解決に戻す。依らない事項は証拠も版も変えない。
function cmdCorrect(o) {
  const stateDir = need(o, 'state')
  const id = need(o, 'id')
  const text = need(o, 'text')
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    if (b.ended) throw new LedgerError(`終わった run（${b.run_id}）の判断は訂正できない（既知の制約: 未解決事項の関係は run ごとに記録される）`)
    needExpanded(L, b.run_id)
    const j = (L.judgments || []).find((x) => x.id === id)
    const premise = trackedNow(H).premises.find((p) => p.id === id)
    if (!j || !premise) throw new LedgerError(`訂正できる判断に ${id} が無い`)
    const snap = readSnapshot(stateDir)
    const before = itemStates(H)
    const n = L.answers.length + 1
    const r = recordItem(H, { kind: 'premise', subject: id, refs: [`correction:${id}:${n}`], item: { source: 'decision', text: clip(`${j.question} → ${text}`, 2000), reason: 'correction' } })
    const reopened = reopenedBy(H, before, r.seq)
    j.corrected = text
    j.conditional = false
    answered(H, L, snap, id, text, clip(`correct ${id}: ${text}`))
    return { ok: true, id, run_id: b.run_id, reopened }
  }))
}

function cmdConfig(o) {
  const stateDir = need(o, 'state')
  need(o, 'max-agents-total')
  const limits = parseLimits(o)
  const H = openLedger(import.meta.url, stateDir)
  return H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    Object.assign(L.config, limits)
    // 終わった run の next は台帳の停止をそのまま返すので、停止の記録を保つ。
    if (!b.ended) L.stopped = null
    H.decide(L, { kind: 'limit', decision: `config を更新した`, pointers: [`path:${L.sources.request}`] })
    persist(H, L, readSnapshot(stateDir))
    return { ok: true, config: L.config }
  }))
}

const cmdPlaybooks = () => ({ ok: true, playbooks: playbookIndex() })

function cmdStatus(o) {
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  const L = H.load((x) => [...retiredFlow(x), ...validateLedger(x)])
  return { ok: true, ...buildStatus(L, readSnapshot(stateDir)), config: L.config }
}

// ---------------- single-hand（外から 1 手ずつ流す: begin・record・resume・finalize） ----------------
// begin は next と同じ判断（decidePlaybook）で決まった手を 1 つだけ開始する。周の終わりは進めず、次の手を続けて出さない。
// record は record-hand と同じ検査を同じ lock の中で流す。記録の正本は runlog の行の refs（single-hand.mjs の sessionRefs と payload）。
const refuse = (reason, message, extra = {}) => { throw new LedgerError(message, { reason, ...extra }) }
const SINGLE_KEYS = ['stage', 'entry', 'round', 'hand', 'subkind']
const SINGLE_RECORD_FIELDS = [...SINGLE_KEYS, 'check', 'method', 'findings-file', 'layer-files', 'target-files', 'reason']
const SINGLE_OPTIONS = new Map([
  ['begin', ['state', 'actor', ...SINGLE_KEYS]],
  ['record', ['state', 'actor', 'session', ...SINGLE_RECORD_FIELDS]],
  ['resume', ['state', 'session']],
  ['finalize', ['state', 'stage']],
])

// record-hand が版に使う検査の名前と同じ式（--check が無ければ subkind から）。
const singleCheckOf = (view) => view.hand === 2 || view.hand === 4 ? checkNameOf(view.subkind) : null

function singleBoard(H, L, snap, stateDir, b) {
  if (b.ended) return { stop: { ok: true, stop: b.end_state, reasons: (L.stopped && L.stopped.reasons) || [], run_id: b.run_id, ended: true } }
  if (!goalReady(snap.goal, snap.goalStatus) || !L.run_todos || L.run_todos[b.run_id] === undefined) refuse(REFUSALS.notReady, 'goal が確定していないか todo が展開されていない（先に next を流す）')
  const todo = readTodo(stateDir)
  if (!todo || todo.run !== L.run_todos[b.run_id]) return { stop: { ok: true, stop: 'blocked', cause: 'board_inconsistent', reasons: [`今の run（${b.run_id}）の todo が黒板と一致しない`] } }
  const V = reviewView(L, { ...snap, todo })
  const changed = changedReviewFiles(V)
  if (changed.length) return { stop: changedReviewStop(H, L, snap, b, changed) }
  return { todo }
}

function singleActor(o) {
  const actor = need(o, 'actor').trim()
  if (!actor) refuse(REFUSALS.mismatch, '担い手が空です')
  return actor
}

function singleBegin(H, L, snap, stateDir, b, o) {
  const actor = singleActor(o)
  const board = singleBoard(H, L, snap, stateDir, b)
  if (board.stop) return board.stop
  const { todo } = board
  const unsaved = pendingFinalize(L.sealed, L.finalized, todo)
  for (const stage of unsaved) {
    const { problem } = finalizeState(L, stateDir, todo, stage)
    if (problem) refuse(REFUSALS.finalize, `段 ${stage} は合格したが保存しておらず、今は finalize できない: ${problem}。変えたものを元の版に戻せるなら、戻して finalize する。戻せなければ、通常の next で続けるか、record-hand --cancel で run を取り消して準備し直す`)
  }
  if (unsaved.length) refuse(REFUSALS.finalize, `段 ${unsaved.join('・')} は合格したが保存と事後報告がまだ（次の段の init が裁定と報告を消す）。single-hand finalize --stage ${unsaved[0]} を先に流す`)
  const { runRows, now, V, d } = decideNow(H, L, snap, stateDir, todo)
  if (d.stop === 'complete') refuse(REFUSALS.notReady, '完了の照合には next を使う')
  if (d.action === 'round_end') refuse(REFUSALS.roundEnd, `段 ${d.stage} の周の終わり（${d.outcome}）が先に要る。single-hand は周を進めない（next --advance-only を流してから begin する）`)
  if (d.action === 'stop') {
    const start = runRows.findLast((r) => r.kind === 'start' && r.subject === d.subject && r.stage === d.stage && r.round === d.round)
    const session = sessionOf(start)
    return { ...d, ok: true, run_id: b.run_id, ...(session ? { session, attempt: start.attempt } : {}) }
  }
  if (d.hand === 'probe') refuse(REFUSALS.probe, `段 ${d.stage} の次は probe の手。single-hand は probe を流さない（next を使う）`)
  const unproven = implementationRefusal(stateDir, todo, runRows, d)
  if (unproven) refuse(REFUSALS.stale, unproven.message, { problems: unproven.problems })
  for (const k of SINGLE_KEYS) {
    const v = d[k]
    if (o[k] !== undefined && String(o[k]) !== String(v)) refuse(REFUSALS.mismatch, `--${k} ${o[k]} は今決まる手（${k} ${v}）と違う`)
  }
  const self = selfAuditProblem(runRows, { stage: d.stage, entry: d.entry, round: d.round, hand: d.hand, actor })
  if (self) refuse(REFUSALS.selfAudit, self)
  const id = sessionId({ run_id: b.run_id, stage: d.stage, entry: d.entry, round: d.round, hand: d.hand, subkind: d.subkind, subject: d.subject })
  const seen = sessionRows(runRows, id)
  if (!seen.start && openHandsOf(runRows).some((row) => parseHandSubject(row.subject))) {
    refuse(REFUSALS.conflict, '未確定の手があるため別の手を開始できない')
  }
  if (seen.settle) refuse(REFUSALS.recorded, `この手（${d.subject}）は single-hand で確定済み。完了した生成を流し直さない`, { session: id })
  if (seen.start) {
    if (staleKeys(seen.start.versions, d.versions, d.hand).length) refuse(REFUSALS.stale, '開始した版と異なる。入力を戻すか run を取り消してやり直す')
    if (superseded(runRows, seen.start)) refuse(REFUSALS.superseded, SUPERSEDED_ADVICE)
    if (actorOf(seen.start) !== actor) refuse(REFUSALS.conflict, `この手（${d.subject}）は担い手 ${actorOf(seen.start)} が開始済み`, { session: id })
    // 開始の行だけが残った中断からの再送でも、子の行がこの試行に結び付き、todo が開始済みになるよう書き直す。
    H.setAttempt(seen.start.attempt)
    const started = markStarted(H, L, snap, todo, d)
    const state = progressOf(L, seen.start, runRows, now, V)
    return { ...describeHand(H, L, snap, b, { todo: started, d, V, now }, seen.start.attempt), action: 'resume', state, replay: true, session: id, actor }
  }
  const out = issueHand(H, L, snap, stateDir, b, { todo, d, runRows, V, now }, sessionRefs({ id, actor }))
  return { ...out, session: id, actor }
}

const SUPERSEDED_ADVICE = '開始した試行は通常の next か record-hand で移ったか確定した。この会話では続けられないので、通常の口で進めるか、record-hand --cancel で run を取り消してやり直す'

// 子の complete だけが残った場合、呼び手には再生成でなく結果の記録を求める。確定できるかは next の自動確定と同じ childOf で決める。
function progressOf(L, start, rows, snap, V) {
  const hand = openHandsOf(rows).find((h) => h.seq === start.seq)
  return childOf(L, snap, V.stage_specs)({ hand, start, rows: childRowsOf(rows, hand) }).length ? 'awaiting_record' : 'begun'
}

function superseded(rows, start) {
  return rows.some((r) => r.seq > start.seq && r.kind === 'start' && !r.parent)
    || !openHandsOf(rows).some((r) => r.seq === start.seq && r.attempt === start.attempt)
}

function singleSession(H, o) {
  const id = need(o, 'session')
  const run = H.runOf('loom')
  const rows = run ? run.rows : []
  const { start, settle } = sessionRows(rows, id)
  if (!start) refuse(REFUSALS.notFound, `今の run に single-hand の会話 ${id} が無い`)
  return { id, rows, start, settle, view: sessionView(start) }
}

function recordedView(id, view, settle) {
  const result = settle.refs.find((ref) => ref.startsWith('single-result:'))
  if (!result) refuse(REFUSALS.conflict, '確定した手の結果が無い')
  return { ok: true, session: id, run_id: settle.run, recorded: true, ...view, versions: settle.versions, settled_seq: settle.seq, ...JSON.parse(result.slice('single-result:'.length)) }
}

// 同じ試行でも、子の停止・版の変更・取消の後は記録を進めない。
function pendingHand(H, L, snap, stateDir, b, rows, view, id, start) {
  const board = singleBoard(H, L, snap, stateDir, b)
  const identity = { session: id, run_id: b.run_id, ...view }
  if (board.stop) return { ...identity, ...board.stop }
  const { todo } = board
  const now = { ...snap, todo, run_rows: rows }
  const current = computeVersions(reviewView(L, now), now, { ...view, check: singleCheckOf(view) })
  const drift = staleKeys(view.versions, current, view.hand)
  if (drift.length) return { ...identity, state: 'stale', stale: drift }
  const unproven = implementationRefusal(stateDir, todo, rows, view)
  if (unproven) return { ...identity, state: 'stale', stale: [], ...unproven }
  // verify が before の指摘を書いた後は、行の記録と照らす（書く前の begun は照らさない）。
  const rec = isBeforeHand(view) ? findCheckRecord(readFindings(stateDir), { run: todo.run, stage: 'test', entry: view.entry, round: view.round, hand: 4, check: 'before' }) : null
  const before = rec ? beforeEvidenceAt(stateDir, { run: todo.run, entry: view.entry, round: view.round }, listOf(rec.data.findings)) : []
  if (before.length) return { ...identity, state: 'stale', stale: [], problems: before, message: openBeforeRefusal(before) }
  // 開始済みの手の確認と記録は何も起動しないので、起動数の上限で止めない。
  const { d, V } = decideNow(H, L, snap, stateDir, todo, Infinity)
  if (d.action === 'stop' && d.stop !== 'complete') return { ...identity, ...d, ok: true }
  if (d.action !== 'hand' || d.stage !== view.stage || d.subject !== view.subject || d.round !== view.round) {
    return { ...identity, state: 'superseded' }
  }
  return { ...identity, state: progressOf(L, start, rows, now, V) }
}

function singleRecord(H, L, snap, stateDir, b, o) {
  const actor = singleActor(o)
  const { id, rows, start, settle, view } = singleSession(H, o)
  for (const k of SINGLE_KEYS) {
    if (o[k] !== undefined && String(o[k]) !== String(view[k])) refuse(REFUSALS.mismatch, `--${k} ${o[k]} は会話 ${id} の手（${k} ${view[k]}）と違う`)
  }
  const isCheck = view.hand === 2 || view.hand === 4
  if (o.check && (!isCheck || o.check.length !== 1 || o.check[0] !== checkNameOf(view.subkind))) refuse(REFUSALS.mismatch, '開始した検査と違う')
  if (o.method && (!isCheck || o.method !== view.subkind.split(':')[0])) refuse(REFUSALS.mismatch, '開始した検査方法と違う')
  if (isCheck && (o['layer-files'] !== undefined || o['target-files'] !== undefined)) refuse(REFUSALS.mismatch, '検査中に対象を指定し直せない')
  if (sealSpecOf(view.stage) && !settle) {
    const st = readContract(stateDir, KIND.DRAFT_STATUS)
    if (view.hand === 3) {
      const targets = o['target-files'] === undefined ? [] : parseArgv(o['target-files'], '--target-files').map((p) => resolveExistingFile(p, '--target-files'))
      const whole = wholeDocProblem(st, view.stage, targets)
      if (whole) refuse(REFUSALS.mismatch, `段 ${view.stage} の手 3 を記録できない: ${whole}`)
    }
    if (view.hand === 4) {
      const bound = auditBindingProblem(L.generated && L.generated[view.stage], st, view)
      if (bound) refuse(REFUSALS.stale, `段 ${view.stage} の手 4 を記録できない: ${bound}（監査した版と控える版を同じにする）`)
    }
  }
  const fields = { actor, ...Object.fromEntries(SINGLE_RECORD_FIELDS.map((k) => [k, o[k]])), stage: view.stage, entry: String(view.entry), round: String(view.round), hand: String(view.hand), subkind: view.subkind }
  const digest = payloadDigest(fields, (f) => readFileSync(resolveExistingFile(f, '--findings-file'), 'utf8'))
  if (settle) {
    if (payloadOf(settle) !== digest) refuse(REFUSALS.conflict, `会話 ${id} は別の入力で確定済み（同じ入力の再送だけを受ける）`, { session: id })
    return { ...recordedView(id, view, settle), replay: true }
  }
  if (actor !== view.actor) refuse(REFUSALS.conflict, `会話 ${id} の担い手は ${view.actor}（${actor} は記録できない）`)
  if (superseded(rows, start)) refuse(REFUSALS.superseded, `会話 ${id}: ${SUPERSEDED_ADVICE}`)
  const self = selfAuditProblem(rows, { ...view, actor })
  if (self) refuse(REFUSALS.selfAudit, self)
  const pending = pendingHand(H, L, snap, stateDir, b, rows, view, id, start)
  if (pending.stop) return pending
  if (!['begun', 'awaiting_record'].includes(pending.state)) refuse(pending.state, pending.message ?? '手の版または試行が開始時と違う', { problems: pending.problems ?? pending.stale })
  const out = recordHandIn(H, fields, stateDir, { id, actor, digest, view })
  if (out.stop) return out
  const saved = sessionRows(H.runOf('loom').rows, id).settle
  if (!saved) refuse(REFUSALS.conflict, 'この試行の確定行が無い')
  return recordedView(id, view, saved)
}

function singleResume(H, L, snap, stateDir, b, o) {
  const { id, rows, start, settle, view } = singleSession(H, o)
  if (settle) {
    const todo = readTodo(stateDir)
    // 後の周はテストの設計を上書きするので、前の周の確定は今の設計と照らさない。
    const before = isBeforeHand(view) && todo && isCurrentTestAt(todo, rows, view) ? beforeEvidenceAt(stateDir, { run: todo.run, entry: view.entry, round: view.round }) : []
    if (before.length) return { ...recordedView(id, view, settle), state: REFUSALS.stale, class: 'refused', problems: before }
    return { ...recordedView(id, view, settle), state: 'recorded' }
  }
  if (superseded(rows, start)) return { ok: true, session: id, state: REFUSALS.superseded, ...view }
  // message は record の拒否の文。resume は problems で返す。
  const { message, ...pending } = pendingHand(H, L, snap, stateDir, b, rows, view, id, start)
  return { ok: true, ...pending }
}

// draft の終了状態で分ける: 拒否（2）は版の不一致、lock の待ち切れ（3）と実行の失敗は流し直せる infra_error。
function finalizeStep(gen, command, stage, stateDir) {
  const { status, problem } = runGenerator(gen.skill, command, stateDir)
  if (!problem) return
  if (status === 2) refuse(REFUSALS.stale, `段 ${stage} の ${command} が拒んだ: ${problem}`)
  const message = `段 ${stage} の ${command} を実行できなかった（finalize を流し直せる）: ${problem}`
  if (status === 3) throw new LedgerError(message, { busy: true })
  throw new Error(message)
}

// 段を確定できない理由（できれば problem は null）と、照らした今の契約。
function finalizeState(L, stateDir, todo, stage) {
  const seal = L.sealed && L.sealed[stage]
  const item = todo && todo.items.find((i) => i.stage === stage)
  const st = readContract(stateDir, KIND.DRAFT_STATUS)
  const tri = readContract(stateDir, KIND.TRIAGE)
  const sr = readContract(stateDir, KIND.SETTLE_RESOLUTIONS)
  return { item, st, problem: finalizeProblem({ stage, seal, item, st, plan: tri && tri.plan, resolutionsDigest: sr ? sr.resolutions_digest : null }) }
}

// 封印して合格した文書の段を、draft の put と report で確定する。次の手を開始も確定もせず、周も進めない。
// 同じ封印の再送は記録した結果を返す。並べ直しで同じ段がまた合格したら、新しい封印で確定し直す。
function singleFinalize(H, L, snap, stateDir, o) {
  const stage = need(o, 'stage')
  const gen = sealSpecOf(stage)
  if (!gen) refuse(REFUSALS.mismatch, `段 ${stage} は生成物を控える段でない（finalize は ${Object.keys(STAGE_SPECS).filter(sealSpecOf).join('・')} だけ）`)
  const seal = L.sealed && L.sealed[stage]
  const done = L.finalized && L.finalized[stage]
  if (seal && done && done.entry === seal.entry && done.round === seal.round && done.digest === seal.digest) return { ok: true, action: 'finalized', stage, ...done, replay: true }
  const { item, st, problem } = finalizeState(L, stateDir, readTodo(stateDir), stage)
  if (problem) refuse(seal && item && item.state === 'passed' ? REFUSALS.stale : REFUSALS.notReady, `段 ${stage} を確定できない: ${problem}`)
  const bound = auditBindingProblem(L.generated && L.generated[stage], st, { stage, entry: seal.entry, round: seal.round })
  if (bound) refuse(REFUSALS.stale, `段 ${stage} を確定できない: ${bound}`)
  // put と report は流すだけにし、結果は stdout でなく、流した後の DRAFT_STATUS の saved・report の欄から読む（INV-4）。
  finalizeStep(gen, 'put', stage, stateDir)
  finalizeStep(gen, 'report', stage, stateDir)
  const after = readContract(stateDir, KIND.DRAFT_STATUS)
  const rebound = auditBindingProblem(L.generated && L.generated[stage], after, { stage, entry: seal.entry, round: seal.round })
  if (rebound) refuse(REFUSALS.stale, `段 ${stage} を確定できない: put・report の後に ${rebound}`)
  if (after.audited_digest !== seal.digest) refuse(REFUSALS.stale, `put・report の後の draft の控え（${after.audited_digest}）が控えた版（${seal.digest}）と違う`)
  const saved = after.saved
  if (!saved || saved.digest !== seal.digest) refuse(REFUSALS.stale, `put が保存した版（${saved ? saved.digest : '保存の記録が無い'}）が控えた版（${seal.digest}）と違う`)
  const rep = after.report
  if (!rep || rep.digest !== seal.digest) refuse(REFUSALS.stale, `段 ${stage} の report の記録（${rep ? rep.digest : '無い'}）が控えた版（${seal.digest}）のものでない`)
  const md = rep.markdown
  if (createHash('sha256').update(md).digest('hex') !== rep.sha256) refuse(REFUSALS.stale, `段 ${stage} の report の本文が記録した sha256 と合わない`)
  if (rep.resolutions_digest !== after.resolutions_digest) refuse(REFUSALS.stale, `段 ${stage} の report が導いた裁定の版（${rep.resolutions_digest}）が draft の書いた時の版（${after.resolutions_digest}）と違う`)
  // 次の段の draft の init が report.md を消すので、loom の台帳へ写す（draft の台帳は開かない。INV-2）。
  const copy = `report-${stage}.md`
  H.writeOwn(copy, md)
  const record = {
    entry: seal.entry,
    round: seal.round,
    digest: seal.digest,
    saved: { repo: saved.repo, written: saved.written, removed: saved.removed },
    formal_models: listOf(saved.formal_models).map(({ doc, warnings }) => ({ doc, warnings })),
    report: { path: H.ownPath(copy), sha256: rep.sha256 },
    open_tbd: listOf(after.open_tbd),
  }
  L.finalized = { ...(L.finalized || {}), [stage]: record }
  H.save(L)
  return { ok: true, action: 'finalized', stage, ...record }
}

function cmdSingleHand(o) {
  const sub = o._[1]
  if (o._.length !== 2 || !SINGLE_OPTIONS.has(sub)) throw new LedgerError(`使い方: loom-cli.mjs single-hand <begin|record|resume|finalize> --state DIR ...（未知の操作: ${sub}）`)
  const stateDir = need(o, 'state')
  const H = openLedger(import.meta.url, stateDir)
  const result = H.withLock(() => H.guard(() => {
    const b = H.ownRun()
    const L = loadLedger(H)
    const snap = readSnapshot(stateDir)
    const out = sub === 'finalize' ? singleFinalize(H, L, snap, stateDir, o)
      : sub === 'resume' ? singleResume(H, L, snap, stateDir, b, o)
      : sub === 'begin' ? singleBegin(H, L, snap, stateDir, b, o) : singleRecord(H, L, snap, stateDir, b, o)
    const invalid = out.state === 'stale' || out.state === 'superseded'
    return { ...out, class: out.class ?? (invalid ? 'refused' : classify(out)) }
  }))
  return result.class || !result.stop ? result : { ...result, class: 'infra_error' }
}

export function main(argv) {
  try {
    const o = parse(argv)
    const cmd = o._[0]
    const f = {
      playbooks: cmdPlaybooks,
      init: cmdInit,
      'expand-todo': cmdExpandTodo,
      'record-hand': cmdRecordHand,
      next: cmdNext,
      correct: cmdCorrect,
      approve: cmdApprove,
      config: cmdConfig,
      status: cmdStatus,
      'single-hand': cmdSingleHand,
    }[cmd]
    if (!f) throw new LedgerError(`使い方: loom-cli.mjs playbooks、または loom-cli.mjs <init|expand-todo|record-hand|next|correct|approve|config|status|single-hand> --state DIR ...（未知のコマンド: ${cmd}）`)
    return { code: 0, output: f(o) }
  } catch (e) {
    if (e instanceof LedgerError) {
      const single = argv[0] === 'single-hand' ? { class: e.extra && e.extra.busy ? 'infra_error' : 'refused', ...(e.extra && e.extra.reason ? { reason: e.extra.reason } : {}), ...(e.extra && e.extra.session ? { session: e.extra.session } : {}) } : {}
      return { code: e.extra && e.extra.busy ? 3 : 2, output: { ok: false, error: e.message, ...(e.extra && e.extra.problems ? { problems: e.extra.problems } : {}), ...single } }
    }
    return { code: 1, output: { ok: false, error: String((e && e.stack) || e), ...(argv[0] === 'single-hand' ? { class: 'infra_error' } : {}) } }
  }
}

export function runMain(argv) {
  const r = main(argv)
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === CLI_PATH) runMain(process.argv.slice(2))
