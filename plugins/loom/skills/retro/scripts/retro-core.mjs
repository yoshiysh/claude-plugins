// retro の台帳を読み書きしない処理（references/design.md「処理の流れ」）。
// 兄弟のコードは ledger/scripts/api.mjs だけを名前つきの静的な import で読む（INV-1）。
import { createHash } from 'node:crypto'
import { LAYER_MAP, PREVENT_LEVELS, ROUTE_LAYERS, canon, preventionProblems } from '../../ledger/scripts/api.mjs'

export const RANK = { 目標: 0, 設計: 1, 実装: 2 } // 上流ほど小さい
export const PROCESS_KINDS = [
  'agent_missing', 'rejected_output', 'not_seen', 'write_outside', 'test_modified', 'import_mismatch',
  'input_not_read', 'unit_removed', 'audit_internal', 'launch_mismatch',
]
export const FAILURE_EVENT_KINDS = [
  ...PROCESS_KINDS,
  'check_failed', 'test_failed', 'verify_failed', 'build_failed', 'full_review_failed',
  'missing_test', 'missing_impl',
  'missing_exam', 'missing_plan', // --events 経由で渡された探索失敗用（probe の status は再帰防止のため自動収集しない）
]
export const DECISION_PREFIX = 'decision_' // 司令塔の判断の出来事の種類の前置き（ledger の decide が付ける）
export const DECISIONS_IN_QUERY = 20 // 問いに添える判断の新しい順の上限
export const PREMISE_THRESHOLD = 2 // 同じ原因の鍵・同じ関門での差し戻しがこの回数落ちたら次は前提を確かめる

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const arr = (a) => (Array.isArray(a) ? a : [])

export function newLedger({ units = [] } = {}) {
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
    units: [...units],
    collected: [], // 収集した出来事 { id, gate, kind, text, layer, unit, test, groups, cause_key }
    seen_events: [], // 振り返り済みの出来事 id
    queried_events: [], // 通常の retro 問いへ既に送った出来事 id
    decisions: [], // 司令塔の判断の出来事 { id, gate, kind, text, cycle }（文脈の事実。悪かった出来事ではない）
    facts: [], // probe から取り込んだ受理済みの原因事実 { id, basis, cause, layer, intent_id }
    premise_checks: {}, // cause_key -> { state: 'pending'|'holds'|'refuted'|'undecided', summary }
    route_history: {}, // cause_key -> 差し戻し回数
    pending_bundle: null, // { id, mode: 'retro'|'premise', query_file, answer_file, event_ids, cause_keys }
    rounds: 0,
    last_routes: null,
  }
}

export function findingPath(f) {
  const ps = arr(f && f.paths).filter((p) => typeof p === 'string' && p)
  return ps.length ? ps[0] : null
}

export function unitOfPath(units, p) {
  if (!p) return { unit: null, test: false }
  for (const u of arr(units)) {
    if (arr(u.paths).includes(p)) return { unit: u.id, test: false }
    if (arr(u.tests).includes(p)) return { unit: u.id, test: true }
  }
  return { unit: null, test: false }
}

// 各種契約から未振り返りの出来事を抽出して L.collected に追加する（同じ id は二重に足さない）。
export function collectFromAuditStatuses(L, auditStatuses) {
  const known = new Set(L.collected.map((e) => e.id))
  let added = 0
  for (const { file, data } of arr(auditStatuses)) {
    const phase = data.phase || file.replace(/^status-/, '').replace(/\.json$/, '')
    const gate = `audit:${phase}`
    // 確定した指摘（unverified な振る舞い指摘は verify に回るため除外しないが、layer を LAYER_MAP で写す）
    for (const f of arr(data.findings && data.findings.confirmed)) {
      const id = `${gate}:c${data.cycle}:${f.id}`
      if (known.has(id)) continue
      const p = findingPath(f)
      const loc = unitOfPath(L.units, p)
      const groups = arr(f.groups).map((g) => `c${data.cycle}:${phase}:${g}`)
      const layer = LAYER_MAP[f.layer] || null
      L.collected.push({ id, gate, kind: 'finding', text: f.claim, layer, unit: loc.unit, test: loc.test, groups })
      known.add(id)
      added += 1
    }
    for (const ev of arr(data.events)) {
      if (!PROCESS_KINDS.includes(ev.kind)) continue
      const id = eventIdOf(gate, ev)
      if (known.has(id)) continue
      L.collected.push({ id, gate, kind: ev.kind, text: ev.text, layer: null, unit: ev.unit || null, test: false, groups: [] })
      known.add(id)
      added += 1
    }
  }
  return added
}

// 他スキルの status 契約（events のみ持つ共通形）から未振り返りの悪かった出来事を収集する。
export function collectFromOtherStatuses(L, statusEntries) {
  const known = new Set(L.collected.map((e) => e.id))
  let added = 0
  for (const { gate, data } of arr(statusEntries)) {
    if (!data) continue
    for (const ev of arr(data.events)) {
      if (!FAILURE_EVENT_KINDS.includes(ev.kind)) continue
      const id = eventIdOf(gate, ev)
      if (known.has(id)) continue
      const layer = PROCESS_KINDS.includes(ev.kind) ? null : '実装'
      // test_failed（verify の実装の前の実行と検出力。#326）だけはテストの欠陥として unit_test へ戻す。
      L.collected.push({ id, gate, kind: ev.kind, text: ev.text, layer, unit: ev.unit || null, test: ev.kind === 'test_failed', groups: [] })
      known.add(id)
      added += 1
    }
  }
  return added
}

// 台帳の出来事の id の形 <gate>:c<周>:<出来事の id>（retro/references/design.md）。
const eventIdOf = (gate, ev) => `${gate}:c${ev.cycle}:${ev.id}`

// 司令塔の判断の出来事（種類が decision_ で始まるもの）を L.decisions に集める。悪かった出来事（collected）には入れない。
export function collectDecisions(L, statusEntries) {
  const known = new Set(L.decisions.map((d) => d.id))
  let added = 0
  for (const { gate, data } of arr(statusEntries)) {
    if (!data) continue
    for (const ev of arr(data.events)) {
      if (typeof ev.kind !== 'string' || !ev.kind.startsWith(DECISION_PREFIX)) continue
      const id = eventIdOf(gate, ev)
      if (known.has(id)) continue
      L.decisions.push({ id, gate, kind: ev.kind, text: ev.text, cycle: ev.cycle })
      known.add(id)
      added += 1
    }
  }
  return added
}

export function collectRawEvents(L, rawEvents) {
  const known = new Set(L.collected.map((e) => e.id))
  let added = 0
  for (const e of arr(rawEvents)) {
    if (!e || !e.id || known.has(e.id)) continue
    const layer = e.layer && (e.layer in RANK || e.layer === '進め方') ? e.layer : (LAYER_MAP[e.layer] || null)
    L.collected.push({
      id: e.id,
      gate: e.gate || e.stage || 'default',
      kind: e.kind || 'finding',
      text: e.text || '',
      layer,
      unit: e.unit || null,
      test: !!e.test,
      groups: arr(e.groups),
      ...(e.cause_key ? { cause_key: e.cause_key } : {}),
    })
    known.add(e.id)
    added += 1
  }
  return added
}

export const dueEvents = (L) => {
  const seen = new Set(L.seen_events)
  return L.collected.filter((e) => !seen.has(e.id))
}

// 受理した原因（事実）が、どの出来事を根拠に辿るか。
export function coveredBy(L) {
  const facts = new Map(L.facts.map((f) => [f.id, f]))
  const members = new Map()
  for (const e of L.collected) for (const g of arr(e.groups)) members.set(g, [...(members.get(g) || []), e.id])
  const memo = new Map()
  const evOf = (id, seen = new Set()) => {
    if (!facts.has(id)) return new Set(members.get(id) || [id])
    if (memo.has(id)) return memo.get(id)
    if (seen.has(id)) return new Set()
    seen.add(id)
    const s = new Set(arr(facts.get(id).basis).flatMap((b) => [...evOf(b, seen)]))
    memo.set(id, s)
    return s
  }
  const map = new Map()
  for (const f of L.facts) for (const eid of evOf(f.id)) map.set(eid, [...(map.get(eid) || []), f])
  return map
}

// 出来事ごとに戻す層を決める。振り返りの原因は層を上げられるが下げられない。
export function layerOf(e, facts) {
  const fl = arr(facts).map((f) => f.layer)
  const art = [...fl, e.layer].filter((x) => x in RANK).sort((a, b) => RANK[a] - RANK[b])
  if (art.length) return art[0]
  if (fl.includes('進め方') || PROCESS_KINDS.includes(e.kind)) return '進め方'
  return null
}

// 同じ前提の差し戻しを検出する鍵: 層・単位・原因の指紋（cause_key または出来事の text の指紋）・関門。
export function causeKeyOf(e, layer) {
  const sig = e.cause_key || sha(e.text).slice(0, 10)
  return `${layer || 'unknown'}|${e.unit || 'arch'}|${sig}|${e.gate}`
}

// 上の層へエスカレーション（前提が退けられたとき）。
function escalateLayer(layer) {
  if (layer === '実装') return '設計'
  if (layer === '設計') return '目標'
  return null
}

// probe への通常の振り返り問い（intents: [] で probe_planner に仮説を立てさせる）。
export function buildRetroQuery(L, due) {
  const bundleId = `retro-c${L.cycle}-${L.rounds + 1}`
  const facts = due.map((e) => ({
    id: e.id, type: 'event', origin: e.gate, unit: e.unit || null,
    claim: e.text, quote: e.text, subject: null, obligation: null,
    layer: e.layer || null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
  }))
  // 司令塔の判断は文脈の事実として新しい順に上限まで添える（判断が原因のときは層を進め方にする）。
  const recent = [...L.decisions].reverse().slice(0, DECISIONS_IN_QUERY)
  const omitted = L.decisions.length - recent.length
  const decisionFacts = recent.map((d) => ({
    id: d.id, type: 'decision', origin: d.gate, unit: null,
    claim: d.text, quote: d.text, subject: null, obligation: null,
    layer: null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
  }))
  facts.push(...decisionFacts)
  return {
    bundle_id: bundleId,
    mode: 'retro',
    query_file: `probe-query-${bundleId}.json`,
    answer_file: `answer-${bundleId}.json`,
    event_ids: due.map((e) => e.id),
    decision_ids: decisionFacts.map((f) => f.id),
    cause_keys: [],
    data: {
      schema: 1,
      bundle_id: bundleId,
      stage_label: 'retro',
      plan_guide: `与えられた出来事（facts の type が event）から根本原因の仮説を立て、原因の層（${ROUTE_LAYERS.join('・')}）と検証意図を設計する。司令塔の判断（type が decision の事実）も原因の候補に含め、原因が判断なら層は 進め方 にして、仮説の basis にその判断の id を含める。${omitted > 0 ? `判断は新しい順に ${DECISIONS_IN_QUERY} 件まで添え、古い ${omitted} 件は添えていない。` : ''}`,
      prevention_guide: `支持した原因ごとに、同じ誤りを構造で止める提案 prevention を 1 つ添える。層は ${PREVENT_LEVELS.join(' > ')} の順で、上で止められるなら上を選び、下を選ぶときは why_not_higher に上で止められない理由を書く。level が lint のときは、書けなければ直し方を名指すエラーにする。evidence_event は、その検査が落ちたはずの過去の出来事（facts の id）。決め手の事実を見つけるのに深掘りが要ったなら deep_dig を真にし、最初の一目で分かったはずの安くて常に出ている信号を cheap_signal に書く。形は { level, proposal, evidence_event, why_not_higher, deep_dig, cheap_signal }。`,
      group: { enabled: false, guide: '', schema_hint: '{}' },
      units: [],
      facts,
      intents: [],
    },
  }
}

// 同じ原因の鍵・同じ関門で 2 回落ちた後に 3 回目の差し戻しを止め、前提を確かめる問いを作る（attack-the-premise）。
export function buildPremiseQuery(L, items) {
  const bundleId = `premise-c${L.cycle}-${L.rounds + 1}`
  const facts = items.map(({ event }) => ({
    id: event.id, type: 'event', origin: event.gate, unit: event.unit || null,
    claim: event.text, quote: event.text, subject: null, obligation: null,
    layer: event.layer || null, severity: null, confidence: null, claim_kind: null, evidence_level: null, locations: [],
  }))
  const intents = items.map(({ event, causeKey, layer }, idx) => ({
    id: `I-prem-${idx + 1}`,
    key: sha(canon([causeKey, L.cycle])).slice(0, 16),
    kind: 'premise_check',
    guide: `同じ原因（${causeKey}、推定層: ${layer}）で差し戻しが ${PREMISE_THRESHOLD} 回連続して失敗した。全ての失敗した直しが共通して仮定した 1 文（前提）を立て、それが偽なら違って出る観察を確かめる。verdict は holds（前提は成り立つ）か refuted（前提が偽で退けられた）。`,
    verdicts: ['holds', 'refuted'],
    verify: { mode: 'all', confirm_guide: '立てた前提とその検証結果（holds / refuted）が根拠に照らして妥当か確かめる。' },
    basis: [event.id],
    related: [],
    omitted: 0,
    omitted_ids: [],
    omitted_more: 0,
    same_location: [],
    obligation: null,
    readable_files: [],
  }))
  return {
    bundle_id: bundleId,
    mode: 'premise',
    query_file: `probe-query-${bundleId}.json`,
    answer_file: `answer-${bundleId}.json`,
    event_ids: items.map((x) => x.event.id),
    cause_keys: items.map((x) => x.causeKey),
    data: {
      schema: 1,
      bundle_id: bundleId,
      stage_label: 'premise_check',
      group: { enabled: false, guide: '', schema_hint: '{}' },
      units: [],
      facts,
      intents,
    },
  }
}

export function applyProbeAnswer(L, answer) {
  const pb = L.pending_bundle
  if (!pb) return { problems: ['取り込む問いの束が台帳に開いていない'] }
  if (answer.bundle_id !== pb.id) return { problems: [`bundle_id が違う: 期待 ${pb.id}、実際 ${answer.bundle_id}`] }

  if (pb.mode === 'premise') {
    for (let i = 0; i < pb.cause_keys.length; i++) {
      const ck = pb.cause_keys[i]
      const iid = `I-prem-${i + 1}`
      const j = arr(answer.judgments).find((x) => x.intent_id === iid)
      let state
      if (!j || (j.confirm && j.confirm.verdict !== 'agree')) {
        // 判定無し・確認役の disagree / unverifiable は対称に undecided（human へ上げる）とする。
        state = 'undecided'
      } else if (j.verdict === 'refuted') {
        state = 'refuted'
      } else {
        state = 'holds'
      }
      L.premise_checks[ck] = { state, summary: j ? j.summary : '判定できなかった' }
    }
  } else {
    // 受理する判定の prevention は、形と、落ちる過去の出来事が問いの出来事・判断の中にあることを照らす。
    // 通らない prevention は提案だけを採らず（原因は取り込む）、理由を事実に残して notes に出す。答え全体は拒まない（取り込みが止まって戻る道が無くなるため）。
    const allowed = new Set([...arr(pb.event_ids), ...arr(pb.decision_ids)])
    const rejectedOf = (j) => {
      if (j.prevention == null) return []
      const ms = preventionProblems(j.prevention)
      if (j.prevention && typeof j.prevention.evidence_event === 'string' && !allowed.has(j.prevention.evidence_event)) ms.push(`prevention.evidence_event が問いの出来事・判断に無い: ${j.prevention.evidence_event}`)
      return ms
    }
    for (const j of arr(answer.judgments)) {
      if (j.confirm && j.confirm.verdict !== 'agree') continue
      if (j.verdict === 'refuted') continue
      const rawLayer = (j.confirm && j.confirm.layer) || j.layer
      const layer = rawLayer && (rawLayer in RANK || rawLayer === '進め方') ? rawLayer : (LAYER_MAP[rawLayer] || null)
      const fid = `F-r-${sha(canon([pb.id, j.intent_id, j.summary])).slice(0, 10)}`
      if (!L.facts.some((f) => f.id === fid)) {
        const pv = j.prevention
        const rejected = rejectedOf(j)
        L.facts.push({
          id: fid, basis: arr(j.basis).length ? j.basis : pb.event_ids, cause: j.summary, layer, intent_id: j.intent_id,
          ...(pv && !rejected.length ? { prevention: { ...pv, why_not_higher: pv.why_not_higher || null, deep_dig: pv.deep_dig === true, cheap_signal: pv.deep_dig === true ? pv.cheap_signal || null : null } } : {}),
          ...(rejected.length ? { prevention_rejected: rejected } : {}),
        })
      }
    }
    for (const eid of arr(pb.event_ids)) {
      if (!L.queried_events.includes(eid)) L.queried_events.push(eid)
    }
  }

  L.pending_bundle = null
  L.rounds += 1
  return { problems: [] }
}

// まだ前提検証が必要な（2 回以上同じ原因の鍵で落ちた）出来事を抽出する。
export function needsPremiseCheck(L, due) {
  const cov = coveredBy(L)
  const seenKeys = new Set()
  const out = []
  for (const e of due) {
    const fs = cov.get(e.id) || []
    const layer = layerOf(e, fs)
    if (!layer || layer === '進め方' || layer === '目標') continue
    const ck = causeKeyOf(e, layer)
    if (seenKeys.has(ck)) continue
    if ((L.route_history[ck] || 0) >= PREMISE_THRESHOLD && !L.premise_checks[ck]) {
      seenKeys.add(ck)
      out.push({ event: e, causeKey: ck, layer })
    }
  }
  return out
}

// 受理した原因と前提検証の結果から routes.json（RETRO_ROUTES_SCHEMA）を静的に組む。
export function computeRoutes(L, due) {
  const cov = coveredBy(L)
  const unitSet = new Set(L.units.map((u) => u.id))
  const routes = []
  const human = []
  const notes = []
  const prevent = []
  const decisionIds = new Set(arr(L.decisions).map((d) => d.id))
  const decisionText = new Map(arr(L.decisions).map((d) => [d.id, d.text]))

  for (const e of due) {
    const fs = cov.get(e.id) || []
    // 根拠に司令塔の判断を含む原因。原因の層が 進め方 なら、設計・実装の差し戻しでなく notes に行く（判断は成果物の層でない）。
    const decisions = [...new Set(fs.flatMap((f) => arr(f.basis)).filter((b) => decisionIds.has(b)))]
    const decisionCaused = e.layer !== '目標' && fs.length > 0 && fs.every((f) => f.layer === '進め方' && arr(f.basis).some((b) => decisionIds.has(b)))
    let layer = decisionCaused ? '進め方' : layerOf(e, fs)
    const ck = causeKeyOf(e, layer)
    const prem = L.premise_checks[ck]
    const premiseRefuted = !!(prem && prem.state === 'refuted')
    const premiseUndecided = !!(prem && prem.state === 'undecided')
    if (premiseRefuted) {
      layer = escalateLayer(layer)
    }
    const baseCause = fs.length ? fs.map((f) => `${f.id}: ${f.cause}`).join(' / ') : e.text
    const cause = premiseRefuted ? `${baseCause}（前提が退けられた: ${prem.summary}）` : baseCause
    const basis = fs.map((f) => f.id)
    const pf = fs.find((f) => f.prevention)
    for (const f of fs) if (f.prevention_rejected && !notes.some((n) => n.includes(`（${f.id}: `))) notes.push(`${e.id}: 再発を止める提案を採らなかった（${f.id}: ${f.prevention_rejected.join(' / ')}）`)
    // 同じ事実が覆う出来事が複数あっても、同じ提案は最初の出来事の 1 件だけ出す。
    if (pf && !prevent.some((x) => x.basis[0] === pf.id)) {
      // 同じ原因の鍵の過去の差し戻し回数を添える（回数で提案を絞らない。差し戻しの記録を増やす前に読む）。
      prevent.push({ event_id: e.id, basis: [pf.id], ...pf.prevention, recurrences: L.route_history[ck] || 0 })
    }
    let target
    if (premiseUndecided) {
      target = 'human'
      human.push({ id: e.id, reason: `前提の検証で判定できなかった（${prem.summary}）`, text: e.text })
    } else if (layer === null) {
      target = 'human'
      human.push({ id: e.id, reason: premiseRefuted ? `前提が退けられた（${prem.summary}）` : '原因の層を決められない', text: e.text })
    } else if (layer === '目標') {
      target = 'goal'
      human.push({ id: e.id, reason: premiseRefuted ? `前提が退けられ目標の層へ上げた（${prem.summary}）` : '目標・方針の層の欠陥', text: e.text })
    } else if (layer === '進め方') {
      target = 'notes'
      notes.push(decisions.length ? `${e.id}: ${cause}（司令塔の判断が原因: ${decisions.map((d) => `${d} ${decisionText.get(d)}`).join(' / ')}）` : `${e.id}: ${cause}`)
    } else if (layer === '設計') {
      target = e.unit && unitSet.has(e.unit) ? 'unit_design' : 'arch'
    } else if (e.unit && unitSet.has(e.unit)) {
      target = e.test ? 'unit_test' : 'unit_impl'
    } else {
      target = 'human'
      human.push({ id: e.id, reason: '実装の欠陥だが、どの単位のものか決まらない', text: e.text })
    }

    if (!premiseRefuted && !premiseUndecided && ['arch', 'unit_design', 'unit_test', 'unit_impl'].includes(target)) {
      L.route_history[ck] = (L.route_history[ck] || 0) + 1
    }
    routes.push({ event_id: e.id, layer, target, unit: e.unit || null, cause, basis, premise_refuted: premiseRefuted, decisions })
    if (!L.seen_events.includes(e.id)) L.seen_events.push(e.id)
  }

  const out = { schema: 1, cycle: L.cycle, routes, human, notes, prevent }
  L.last_routes = out
  L.cycle += 1
  return out
}

export function statusOf(L) {
  return {
    schema: 1,
    cycle: L.cycle,
    stopped: L.stopped,
    questions: L.questions || [],
    pending: null,
    events: L.events,
    calls: [],
    agents_total: 0,
    unseen: [],
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v)
export function ledgerProblems(L) {
  const p = []
  for (const k of ['units', 'collected', 'decisions', 'seen_events', 'queried_events', 'facts', 'questions']) if (!Array.isArray(L[k])) p.push(`${k} が配列でない`)
  if (!isObj(L.premise_checks)) p.push('premise_checks が object でない')
  if (!isObj(L.route_history)) p.push('route_history が object でない')
  return p
}
