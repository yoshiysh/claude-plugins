// triage の静的な検査（旧 prd-spec の doc_check plan（wsPlan）・unitsFault・stage1 の単位の検査・prd-spec.js の unitWaves の移し先）。
// 台帳にも node:fs にも触れない純関数だけを持つ。入力は intake の結果（plan・decisions・open）と、観点のキーと既存文書の一覧。
import { createHash } from 'node:crypto'
import { STAGE_DOC_KIND, UNIT_ID, quoteFound } from '../../ledger/scripts/api.mjs'

// 前段の波の、波の外の検査落ちの上限（旧 prd-spec.js の MAX_CHECK_REWORK）。超えたら needs_input（check_rework）。
export const MAX_CHECK_REWORK = 3
export const DOC_KEY = /^(requirements|specifications)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/
const IRREVERSIBLE = 'irreversible'
// 判定が参照する先: 該当・非該当は決定の ID、未評価は参照を持たない。
const VERDICT_NEEDS = { 該当: 'decision', 非該当: 'decision', 未評価: null }

const arr = (v) => (Array.isArray(v) ? v : [])
export const sha256 = (s) => createHash('sha256').update(s).digest('hex')

// units の欠けや形の崩れを空の単位として読むと、仕様書を書く run が黙って要求文書だけの run になる。
// id の型は契約のスキーマと同じ UNIT_ID で照らし、契約を書く時の LedgerError で止まらずに役へ書き直しを返す。
export function unitsFault(plan) {
  const units = plan && plan.units
  const strs = (v) => Array.isArray(v) && v.every((k) => typeof k === 'string')
  const ok = Array.isArray(units) && units.length > 0 && units.every((u) => u && typeof u === 'object' && typeof u.id === 'string' && UNIT_ID.test(u.id) && strs(u.docs) && u.docs.length > 0 && strs(u.depends_on))
  return ok ? null : 'plan の units が無いか、形（英数字と _・- だけの id・空でない docs・depends_on）を満たしません'
}

// 循環と未知の依存は止める（黙って並列にすると、依存する文書を互いの記述を知らないまま書き、矛盾を作る）。
export function unitWaves(units) {
  const byId = {}
  for (const u of units || []) {
    if (!u || !u.id) throw new Error('writer の単位に id がありません')
    if (byId[u.id]) throw new Error(`writer の単位 ${u.id} が重複しています`)
    byId[u.id] = u
  }
  for (const u of units || []) for (const d of u.depends_on || []) if (!byId[d]) throw new Error(`単位 ${u.id} の依存先 ${d} がありません`)
  const waves = []
  const done = new Set()
  let rest = Object.keys(byId).sort()
  while (rest.length) {
    const ready = rest.filter((id) => (byId[id].depends_on || []).every((d) => done.has(d)))
    if (!ready.length) throw new Error(`writer の単位の依存が循環しています: ${rest.join(', ')}`)
    waves.push(ready)
    for (const id of ready) done.add(id)
    rest = rest.filter((id) => !done.has(id))
  }
  return waves
}

// 単位と既存文書の整合（旧 stage1 の検査）。問題の文の配列を返す。units の形は unitsFault が先に見る。
export function docsProblems(units, existing) {
  const out = []
  const keys = arr(units).flatMap((u) => arr(u && u.docs))
  const bad = [...new Set(keys.filter((k) => !DOC_KEY.test(k)))]
  if (bad.length) out.push(`writer の単位に文書のキーの形（${DOC_KEY.source}）でない文書があります: ${bad.join(', ')}`)
  const inUnits = new Set(keys)
  const wrongFixed = arr(existing).filter((d) => d.fixed && inUnits.has(d.key)).map((d) => d.key)
  if (wrongFixed.length) out.push(`固定の文書が writer の単位に入っています: ${wrongFixed.join(', ')}`)
  const lost = arr(existing).filter((d) => !d.fixed && !inUnits.has(d.key)).map((d) => d.key)
  if (lost.length) out.push(`既存文書がどの writer の単位にも入っていません（topic を変えると改稿が別名の新規執筆に化ける）: ${lost.join(', ')}`)
  return out
}

// 段（loom の create の prd・spec）ごとに書く文書の種類。writer の単位はその段の種類の文書だけを持つ。plan.docs も同じで、
// spec の段だけは照らす先の固定の要求文書を持てる。settle と draft は plan.docs だけで段を判定する（ledger の isPrdPlan。要求文書だけなら
// flow を求めない）ので、どちらの段も自分の種類の文書を 1 つ以上持つ。
export const STAGES = Object.freeze(Object.fromEntries(Object.entries(STAGE_DOC_KIND).map(([stage, kind]) => [stage, `${kind}/`])))
export function stageProblems(plan, stage) {
  const prefix = STAGES[stage]
  if (!prefix) return [`知らない段: ${stage}`]
  const out = []
  const docs = arr(plan && plan.docs).filter((d) => d && typeof d.key === 'string')
  const basis = (d) => stage === 'spec' && d.fixed === true && d.key.startsWith(STAGES.prd)
  const keys = [...arr(plan && plan.units).flatMap((u) => arr(u && u.docs)), ...docs.filter((d) => !basis(d)).map((d) => d.key)]
  const bad = [...new Set(keys.filter((k) => typeof k === 'string' && !k.startsWith(prefix)))]
  if (bad.length) out.push(`段 ${stage} の plan の docs と writer の単位は ${prefix} の文書だけを持つ（ほかの段の文書が入っている）: ${bad.join(', ')}`)
  if (!docs.some((d) => d.key.startsWith(prefix))) out.push(`段 ${stage} の plan の docs に ${prefix} の文書が無い`)
  return out
}

// 観点のキーは観点の文書の「## 2.」の節から毎回読み、写しを持たない（intake が読む一覧と検査がずれない）。
export function domainAspects(markdown) {
  const lines = String(markdown).split('\n')
  const start = lines.findIndex((l) => /^## 2\. /.test(l))
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l))
  const keys = start < 0 ? [] : lines.slice(start + 1, end < 0 ? undefined : end).map((l) => /^\d+\. `([a-z_]+)`/.exec(l)).filter(Boolean).map((m) => m[1])
  if (!keys.includes(IRREVERSIBLE)) throw new Error(`観点のキー（観点の文書の「## 2.」の節）を読み取れないか、${IRREVERSIBLE} がありません`)
  return keys
}

// plan の検査。不変条件の起こし漏れは intake にしか直せないので、flow ではなくここで止める。
// 返す findings は { c: 符号, d: 'plan', a: 引数の配列 }。covers は仕様書だけ。
export function planCheck({ plan, decisions, open, aspects }) {
  const dec = arr(decisions)
  const ids = new Set(dec.filter((x) => x && x.id).map((x) => String(x.id)))
  const refs = { decision: ids }
  const live = dec.filter((x) => x && x.id && x.kind === 'invariant')
  const openInvariant = arr(open).some((x) => x && x.id && x.kind === 'invariant')
  const domain = arr(plan && plan.domain)
  const out = []
  const unitsProblem = unitsFault(plan)
  if (unitsProblem) out.push({ c: 'PLAN_UNITS', d: 'plan', a: [unitsProblem] })
  else {
    try {
      unitWaves(plan.units)
    } catch (e) {
      out.push({ c: 'PLAN_UNITS', d: 'plan', a: [e.message] })
    }
  }
  const seen = new Map()
  for (const d of domain) {
    const aspect = String((d && d.aspect) ?? '')
    if (!aspects.includes(aspect)) {
      out.push({ c: 'PLAN_ASPECT_UNKNOWN', d: 'plan', a: [aspect] })
      continue
    }
    seen.set(aspect, (seen.get(aspect) || 0) + 1)
    if (!Object.hasOwn(VERDICT_NEEDS, d.verdict)) {
      out.push({ c: 'PLAN_VERDICT', d: 'plan', a: [aspect, String(d.verdict ?? '')] })
    } else if (d.verdict === '未評価') {
      const revisitWhen = typeof d.revisit_when === 'string' ? d.revisit_when.trim() : ''
      if (!revisitWhen || d.decision !== undefined || d.open !== undefined) out.push({ c: 'PLAN_UNASSESSED', d: 'plan', a: [aspect, revisitWhen, d.decision, d.open] })
    } else {
      const need = VERDICT_NEEDS[d.verdict]
      if (!refs[need].has(String(d[need] ?? '').trim())) out.push({ c: 'PLAN_REF', d: 'plan', a: [aspect, need, String(d[need] ?? '')] })
    }
  }
  for (const k of aspects) {
    if (!seen.has(k)) out.push({ c: 'PLAN_ASPECT_MISSING', d: 'plan', a: [k] })
    else if (seen.get(k) > 1) out.push({ c: 'PLAN_ASPECT_DUP', d: 'plan', a: [k] })
  }
  const irreversible = domain.some((d) => d && d.aspect === IRREVERSIBLE && d.verdict === '該当')
  if (irreversible && !live.length && !openInvariant) out.push({ c: 'PLAN_INVARIANT_MISSING', d: 'plan', a: [] })
  const covers = arr(plan && plan.docs)
    .filter((d) => d && String(d.key).startsWith('specifications/'))
    .map((d) => ({ key: String(d.key), covers: Array.isArray(d.covers) ? d.covers.map(String) : [] }))
  return { findings: out, covers, units: arr(plan && plan.units) }
}

// 依頼者の言葉を根拠にする決定（source: input）と、決めた文を要る不変条件の引用が、照合元（texts）に逐語で在るか。
// 先例は ref で引くので照らさない（不変条件でも同じ）。
export function quoteFindings(decisions, texts) {
  const quoted = (d) => d.source === 'input' || (d.kind === 'invariant' && d.source === 'default')
  return arr(decisions).filter((d) => d && quoted(d) && !quoteFound(d.quote, texts))
    .map((d) => ({ c: 'PLAN_QUOTE', d: 'plan', a: [d.id, '依頼文にも渡した文書にも逐語で無い', d.quote ?? ''] }))
}

// 符号ごとの件数（{ 符号: 件数 }）。
export const codesOf = (findings) => Object.fromEntries([...findings.reduce((m, f) => m.set(f.c, (m.get(f.c) || 0) + 1), new Map())].sort(([a], [b]) => (a < b ? -1 : 1)))
