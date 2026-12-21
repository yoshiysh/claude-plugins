// probe の台帳を読み書きしない処理（references/design.md「探索グラフの流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  LAYER_IDS, MAX_ATTEMPTS, ROUTE_LAYERS, UNIT_MAX_BYTES, addEvent, canon, lineOf, norm, preventionProblems, quoteProblem, workflowSource,
} from '../../ledger/scripts/api.mjs'

export const WORKFLOW_SOURCE = workflowSource('probe-run.js', import.meta.url)
const SRC = readFileSync(WORKFLOW_SOURCE, 'utf8')
export const C = new Function(`${SRC.slice(SRC.indexOf('// <checks>'), SRC.indexOf('// </checks>'))}
return { LIMITS, QUOTE_MIN, QUOTE_RULE, AUDIT_LAYERS, ROUTE_LAYERS, LAYER_IDS, SEVERITIES, CONFIDENCES, CLAIM_KINDS, AUDIT_EVIDENCE_LEVELS, CONFIRM_VERDICTS, isStr, arr, canon, norm, quoteProblem, checkPlannedIntents, checkGroups }`)()

export { MAX_ATTEMPTS, UNIT_MAX_BYTES, addEvent, lineOf }

export const DRY_ROUNDS = 2
export const RETRO_MAX_ROUNDS = 2
export const MAX_FAIL_STREAK = 2
export const READER_ROLES = ['probe_examiner', 'probe_verifier']
export const DEFAULT_CONFIG = { max_agents_total: 200 }

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
export const rangeText = (text, start, end) => String(text ?? '').split('\n').slice(start - 1, end).join('\n')

// 問いの束から初期台帳を組む（誰が呼んだかは持たない）。
export function newLedger({ query, roles, config = {} }) {
  const seeded = (query.intents || []).length > 0 || !!(query.group && query.group.enabled && Array.isArray(query.group.keys))
  const baseCap = lineOf(roles, READER_ROLES)
  const intents = (query.intents || []).map((it) => ({
    id: it.id,
    key: it.key,
    kind: it.kind,
    guide: it.guide,
    verdicts: [...it.verdicts],
    verify: { mode: it.verify.mode, confirm_guide: it.verify.confirm_guide || null },
    basis: [...it.basis],
    related: [...it.related],
    omitted: it.omitted || 0,
    omitted_ids: [...(it.omitted_ids || [])],
    omitted_more: it.omitted_more || 0,
    same_location: [...(it.same_location || [])],
    obligation: it.obligation || null,
    prevention: it.prevention === true, // 再発を止める提案を依頼した意図（#332）
    readable_files: [...(it.readable_files || [])],
    state: 'open', // open | examined | closed | undecided
    tries: 0,
    reason: null,
    exam: null,
    confirm: null,
    round: 0,
    planned_layer: null,
  }))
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
    questions: [],
    bundle_id: query.bundle_id,
    stage_label: query.stage_label,
    seeded,
    plan_guide: query.plan_guide || null,
    prevention_guide: query.prevention_guide || null, // 再発を止める提案の依頼（仮説の意図の判定に添える。#332）
    group_cfg: { ...query.group },
    units: query.units || [],
    facts: query.facts || [],
    intents,
    plan: { rounds: 0, dry: 0, open: null, attempts: 0 },
    group_state: { state: query.group && query.group.enabled ? 'pending' : 'skip', tries: 0, result: null, reason: null },
    bundle_cap: baseCap,
    base_cap: baseCap,
    config: { ...DEFAULT_CONFIG, ...config },
    roles,
  }
}

// verdict の閉集合の形。集合の中身は問いが持ち（probe は領域を知らない）、probe が照らすのは、集合として成り立つこと（非空・重複なし・非空文字列）と、
// probe 自身の状態名（undecided）を判定に使わないこと。判定が集合の中にあるかは checkExamResult が照らす。
export const RESERVED_VERDICTS = Object.freeze(['undecided'])
export function verdictsProblems(verdicts) {
  if (!Array.isArray(verdicts)) return ['verdicts が配列でない']
  if (!verdicts.length) return ['verdicts が空（判定を 1 つも返せない）']
  const p = []
  if (verdicts.some((v) => !C.isStr(v))) p.push('verdicts に非空文字列でない値がある')
  const strs = verdicts.filter((v) => C.isStr(v))
  if (new Set(strs).size !== strs.length) p.push('verdicts に重複がある')
  for (const r of RESERVED_VERDICTS) if (strs.includes(r)) p.push(`verdicts に probe の状態名 ${r} は使えない`)
  return p
}

export function needsConfirm(it) {
  if (!it.exam) return false
  const mode = it.verify && it.verify.mode
  if (mode === 'all') return true
  if (mode === 'sample') return it.exam.verdict === 'drop' || (it.exam.added_findings && it.exam.added_findings.length > 0)
  return false
}

export const openExamIntents = (L) => L.intents.filter((i) => i.state === 'open')
export const pendingConfirmIntents = (L) => L.intents.filter((i) => i.state === 'examined')

// 束のバイト量を見積もって先頭から詰める（最低 1 件）。
export function packExamBatch(L, maxBytes = L.bundle_cap) {
  const open = openExamIntents(L)
  if (!open.length) return []
  const factMap = new Map(L.facts.map((f) => [f.id, f]))
  const bytesOf = (it) => {
    const fs = [...it.basis, ...(it.related || [])].map((id) => factMap.get(id)).filter(Boolean)
    return Buffer.byteLength(JSON.stringify({ it, fs }), 'utf8')
  }
  const out = []
  let sum = 0
  for (const it of open) {
    const b = bytesOf(it)
    if (out.length > 0 && sum + b > maxBytes) break
    out.push(it)
    sum += b
  }
  return out
}

// 束ねの対象となる確定指摘 key。
// group.keys が明示されていればそれをそのまま使い、未指定時は finding 系で確定した basis[0] を使う。
// ただし exam で新規 added_findings が受理された場合、その ID は呼び出し側で採番されるためここでは束ねず空を返す。
export function groupTargetKeys(L) {
  if (L.group_cfg && Array.isArray(L.group_cfg.keys)) return [...L.group_cfg.keys]
  const hasAdded = L.intents.some((it) => it.state === 'closed' && it.exam && C.arr(it.exam.added_findings).length > 0 && (!it.confirm || it.confirm.verdict === 'agree'))
  if (hasAdded) return []
  const factMap = new Map(L.facts.map((f) => [f.id, f]))
  const unitMap = new Map(L.units.map((u) => [u.id, u]))
  const onlyContext = (f) => {
    const uids = [...new Set([...(f.locations || []).map((l) => l.unit), f.unit].filter(Boolean))]
    return uids.length > 0 && uids.every((uid) => unitMap.has(uid) && unitMap.get(uid).context)
  }
  const keys = []
  for (const it of L.intents) {
    if (it.state !== 'closed' || !it.exam || !it.basis.length) continue
    if (it.kind !== 'finding') continue
    const f = factMap.get(it.basis[0])
    if (!f) continue
    const v = it.exam.verdict
    const c = it.confirm
    const ok = (v === 'keep' && (!c || c.verdict === 'agree')) || (v === 'drop' && c && c.verdict === 'disagree')
    if (!ok) continue
    const obligation = f.obligation || it.exam.obligation || (c && c.obligation) || null
    const layer = f.layer || it.exam.layer || (c && c.layer) || null
    if (!obligation || !LAYER_IDS.includes(layer) || onlyContext(f)) continue
    if (!keys.includes(it.basis[0])) keys.push(it.basis[0])
  }
  return keys
}

export const isAcceptedHypothesis = (i) => i.state === 'closed' && i.exam && i.exam.verdict !== 'refuted' && i.confirm && i.confirm.verdict === 'agree'

// 計画ありモードの巡の収束判定。
export function settleRound(L) {
  if (L.seeded || !L.plan.open) return
  const r = L.plan.open.round
  if (L.intents.some((i) => i.round === r && (i.state === 'open' || i.state === 'examined'))) return
  const acceptedNow = L.intents.filter(isAcceptedHypothesis).length
  L.plan.dry = acceptedNow > L.plan.open.accepted ? 0 : L.plan.dry + 1
  L.plan.open = null
}

function planConcluded(L) {
  if (L.seeded) return true
  if (L.plan.rounds >= RETRO_MAX_ROUNDS || L.plan.dry >= DRY_ROUNDS) return true
  if (L.plan.attempts >= MAX_ATTEMPTS) return true
  const factIds = new Set(L.facts.map((f) => f.id))
  if (!factIds.size) return true
  const covered = new Set()
  for (const it of L.intents) {
    if (isAcceptedHypothesis(it)) {
      for (const id of it.basis) covered.add(id)
    }
  }
  return [...factIds].every((id) => covered.has(id))
}

export function decide(L) {
  if (L.fail_streak >= MAX_FAIL_STREAK) return { stop: 'blocked', cause: 'failure', reasons: [`進みの無い呼び出しが ${L.fail_streak} 回続いた`] }
  if (L.agents.length >= L.config.max_agents_total) return { stop: 'limit', reasons: [`起動数の上限（${L.config.max_agents_total}）に達した`] }
  settleRound(L)

  if (openExamIntents(L).length) return { step: 'exam' }
  if (pendingConfirmIntents(L).length) return { step: 'judge', mode: 'confirm' }
  if (!planConcluded(L)) return { step: 'plan' }

  if (L.group_cfg && L.group_cfg.enabled && L.group_state.state === 'pending') {
    const keys = groupTargetKeys(L)
    if (!keys.length) {
      L.group_state.state = 'skip'
    } else {
      return { step: 'judge', mode: 'group' }
    }
  }
  return { stop: 'complete', reasons: ['全ての意図の判定・確認・束ねが完了した'] }
}

// ---------------- 提出の照合 ----------------
export function fallbackTextsFor(L, it) {
  const factMap = new Map(C.arr(L.facts).map((f) => [f.id, f]))
  const out = []
  for (const id of [...C.arr(it.basis), ...C.arr(it.related)]) {
    const f = factMap.get(id)
    if (!f) continue
    if (C.isStr(f.quote)) out.push(f.quote)
    if (C.isStr(f.claim)) out.push(f.claim)
    for (const loc of C.arr(f.locations)) if (loc && C.isStr(loc.quote)) out.push(loc.quote)
  }
  return out
}

export function readableQuoteOk(quote, readableFiles, readFileText, fallbackTexts = []) {
  if (!C.isStr(quote)) return '引用が空'
  if (readableFiles && readableFiles.length) {
    for (const rf of readableFiles) {
      const text = readFileText(rf)
      if (text != null && !quoteProblem(quote, text)) return null
    }
    return '引用が読めるファイルのどれにも逐語で無い'
  }
  if (fallbackTexts && fallbackTexts.length) {
    for (const t of fallbackTexts) {
      if (!quoteProblem(quote, t)) return null
    }
    return '引用が根拠の事実の本文のどれにも逐語で無い'
  }
  return null
}

export function checkExamResult(it, rep, readFileText, fallbackTexts = []) {
  if (!rep || typeof rep !== 'object') return ['返り値が無い']
  const p = []
  if (!it.verdicts.includes(rep.verdict)) p.push(`verdict が閉集合（${it.verdicts.join('・')}）の外: ${rep.verdict}`)
  if (!C.isStr(rep.summary)) p.push('summary が空')
  const qe = readableQuoteOk(rep.quote, it.readable_files, readFileText, fallbackTexts)
  if (qe) p.push(`quote: ${qe}`)
  // 再発を止める提案は、依頼した意図だけが返せる。形は ledger の純粋な関数で照らす。
  if (rep.prevention != null) {
    if (!it.prevention) p.push('prevention は依頼していない意図には返せない')
    else for (const m of preventionProblems(rep.prevention)) p.push(`prevention: ${m}`)
  }
  if (rep.support !== undefined && (!Array.isArray(rep.support) || rep.support.some((s) => !C.isStr(s)))) {
    p.push('support は非空文字列の配列である必要がある')
  }
  for (const af of C.arr(rep.added_findings)) {
    if (!af || typeof af !== 'object') { p.push('added_findings の要素が object でない'); continue }
    if (!C.isStr(af.claim)) p.push('added_findings.claim が空')
    const afq = readableQuoteOk(af.quote, it.readable_files, readFileText, fallbackTexts)
    if (afq) p.push(`added_findings.quote: ${afq}`)
    if (!C.LAYER_IDS.includes(af.layer)) p.push(`added_findings.layer が不正: ${af.layer}`)
    if (!C.SEVERITIES.includes(af.severity)) p.push(`added_findings.severity が不正: ${af.severity}`)
    if (!C.CONFIDENCES.includes(af.confidence)) p.push(`added_findings.confidence が不正: ${af.confidence}`)
    if (!C.CLAIM_KINDS.includes(af.claim_kind)) p.push(`added_findings.claim_kind が不正: ${af.claim_kind}`)
    if (!C.AUDIT_EVIDENCE_LEVELS.includes(af.evidence_level)) p.push(`added_findings.evidence_level が 1〜3 でない: ${af.evidence_level}`)
    if (af.basis != null && !(typeof af.basis === 'object' && C.isStr(af.basis.path) && typeof af.basis.quote === 'string')) p.push('added_findings.basis は { path, quote }')
    const locs = C.arr(af.locations)
    if (!locs.length) p.push('added_findings.locations が空')
    for (const loc of locs) {
      if (!loc || typeof loc !== 'object') { p.push('added_findings.locations の要素が object でない'); continue }
      const lq = readableQuoteOk(loc.quote, it.readable_files, readFileText, fallbackTexts)
      if (lq) p.push(`added_findings.locations.quote: ${lq}`)
    }
  }
  return p
}

export function checkConfirmResult(it, rep, readFileText, fallbackTexts = []) {
  if (!rep || typeof rep !== 'object') return { problems: ['返り値が無い'], unverifiable: false }
  const p = []
  if (!C.CONFIRM_VERDICTS.includes(rep.verdict)) p.push(`verdict が ${C.CONFIRM_VERDICTS.join('・')} のどれでもない: ${rep.verdict}`)
  if (!C.isStr(rep.reason)) p.push('reason が空')
  if (rep.claim_kind != null && !C.CLAIM_KINDS.includes(rep.claim_kind)) p.push(`claim_kind が不正: ${rep.claim_kind}`)
  if (rep.evidence_level != null && !C.AUDIT_EVIDENCE_LEVELS.includes(rep.evidence_level)) p.push(`evidence_level が 1〜3 でない: ${rep.evidence_level}`)
  if (p.length) return { problems: p, unverifiable: false }
  // 確認の引用が逐語でなければ拒否せず unverifiable として受理する。
  const qe = readableQuoteOk(rep.quote, it.readable_files, readFileText, fallbackTexts)
  return { problems: [], unverifiable: !!qe }
}

// 答えの契約（PROBE_ANSWER_SCHEMA）の組み立て。
export function answerOf(L) {
  const judgments = L.intents.filter((i) => i.state === 'closed' && i.exam).map((i) => ({
    intent_id: i.id,
    key: i.key,
    verdict: i.exam.verdict,
    summary: i.exam.summary,
    quote: typeof i.exam.quote === 'string' ? i.exam.quote : '',
    support: C.arr(i.exam.support).filter((s) => typeof s === 'string'),
    basis: [...i.basis],
    ...(i.exam.obligation != null ? { obligation: i.exam.obligation } : {}),
    ...((i.exam.layer ?? i.planned_layer) != null ? { layer: i.exam.layer ?? i.planned_layer } : {}),
    ...(i.exam.prevention != null ? { prevention: i.exam.prevention } : {}),
    added_findings: C.arr(i.exam.added_findings).map((af) => ({
      claim: af.claim,
      quote: typeof af.quote === 'string' ? af.quote : '',
      layer: af.layer,
      obligation: af.obligation ?? null,
      severity: af.severity,
      confidence: af.confidence,
      claim_kind: af.claim_kind,
      evidence_level: af.evidence_level,
      locations: C.arr(af.locations).map((l) => (l.unit != null ? { unit: l.unit, quote: typeof l.quote === 'string' ? l.quote : '' } : { quote: typeof l.quote === 'string' ? l.quote : '' })),
      // 照らす先の文（audit の段の手）。照合は層のファイルを知る audit が取り込みで行う。
      ...(af.basis != null ? { basis: { path: af.basis.path, quote: af.basis.quote } } : {}),
    })),
    confirm: i.confirm ? {
      verdict: i.confirm.verdict,
      quote: typeof i.confirm.quote === 'string' ? i.confirm.quote : '',
      reason: i.confirm.reason,
      ...(i.confirm.obligation != null ? { obligation: i.confirm.obligation } : {}),
      ...(i.confirm.layer != null ? { layer: i.confirm.layer } : {}),
      ...(i.confirm.claim_kind != null ? { claim_kind: i.confirm.claim_kind } : {}),
      ...(i.confirm.evidence_level != null ? { evidence_level: i.confirm.evidence_level } : {}),
    } : null,
  }))
  const undecided = L.intents.filter((i) => i.state === 'undecided').map((i) => ({ intent_id: i.id, key: i.key, reason: i.reason || '試行上限に達した' }))
  const groups = L.group_state.state === 'done' && L.group_state.result ? L.group_state.result : null
  return { schema: 1, bundle_id: L.bundle_id, judgments, undecided, groups }
}

export function statusOf(L) {
  const unseen = L.intents.filter((i) => i.state === 'undecided').map((i) => ({ what: i.id, why: i.reason || '判定できなかった' }))
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: L.questions || [],
    pending: L.pending ? { call_id: L.pending.call_id, step: L.pending.step, wave: L.pending.wave_id } : null,
    events: L.events,
    calls: L.calls.map((c) => ({ call_id: c.call_id, agents: c.agents, failed: c.failed, tokens: c.tokens })),
    agents_total: L.agents.length,
    unseen,
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  if (!C.isStr(L.bundle_id)) p.push('bundle_id が空')
  for (const k of ['units', 'facts', 'intents', 'questions']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.plan) || !Number.isInteger(L.plan.rounds)) p.push('plan が不正')
  if (!isObj(L.group_state)) p.push('group_state が不正')
  if (!isObj(L.roles) || !['probe_planner', 'probe_examiner', 'probe_verifier'].every((r) => isObj(L.roles[r]))) p.push('roles に 3 役が揃っていない')
  return p
}
