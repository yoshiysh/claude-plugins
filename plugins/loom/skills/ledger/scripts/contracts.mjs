// 契約ファイル: 閉じた小さなスキーマの照合器、status の共通の欄、goal の契約、登録簿（KIND と種類ごとの置き場・スキーマ）と読み出し
// （references/api.md「契約ファイル」）。書く口は api.mjs の手がかりの writeContract だけで、ここは照合と読み出しを持つ。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { findingsFile } from './board.mjs'
import { FINDING_SEVERITIES, LAYER_IDS, LAYER_STAGE, PREVENT_LEVELS, STAGE_IDS, STAGE_RANK } from './canon.mjs'
import { LedgerError, attachedName, checkRel, checkStage, outArea, outAreaRel, readVerified, realState } from './store.mjs'

// スキーマの照合。問題 { path, why } の配列を返す。
export function check(schema, v, at = '$') {
  if (schema.anyOf) {
    const all = schema.anyOf.map((s) => check(s, v, at))
    return all.some((p) => !p.length) ? [] : [{ path: at, why: `どの形にも合わない（${all.map((p) => p[0].why).join(' / ')}）` }]
  }
  const bad = (why) => [{ path: at, why }]
  switch (schema.type) {
    case 'string':
      if (typeof v !== 'string') return bad('文字列でない')
      if (schema.min !== undefined && v.length < schema.min) return bad(`${schema.min} 字より短い`)
      if (schema.enum && !schema.enum.includes(v)) return bad(`${schema.enum.join('・')} のどれでもない: ${v}`)
      if (schema.pattern && !schema.pattern.test(v)) return bad(`${schema.pattern} に合わない: ${v}`)
      return []
    case 'int':
      if (!Number.isInteger(v)) return bad('整数でない')
      if (schema.min !== undefined && v < schema.min) return bad(`${schema.min} より小さい`)
      if (schema.enum && !schema.enum.includes(v)) return bad(`${schema.enum.join('・')} のどれでもない: ${v}`)
      return []
    case 'number': return typeof v === 'number' && Number.isFinite(v) ? [] : bad('数でない')
    case 'bool': return typeof v === 'boolean' ? [] : bad('真偽でない')
    case 'null': return v === null ? [] : bad('null でない')
    case 'array':
      if (!Array.isArray(v)) return bad('配列でない')
      return v.flatMap((x, i) => check(schema.items, x, `${at}[${i}]`))
    // 鍵が値から決まる object（LOOM_RUN の frames）。閉じた object では鍵を列挙できないので、鍵は型で、値はスキーマで照らす。
    case 'map':
      if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('object でない')
      return Object.entries(v).flatMap(([k, x]) => (schema.key.test(k) ? check(schema.values, x, `${at}.${k}`) : [{ path: `${at}.${k}`, why: `鍵が ${schema.key} に合わない` }]))
    case 'object': {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return bad('object でない')
      const opt = schema.optional || []
      const p = []
      for (const k of Object.keys(v)) if (!Object.hasOwn(schema.fields, k)) p.push({ path: `${at}.${k}`, why: '知らない欄（閉じた object）' })
      for (const [k, s] of Object.entries(schema.fields)) {
        if (!Object.hasOwn(v, k)) { if (!opt.includes(k)) p.push({ path: `${at}.${k}`, why: '欄が無い' }); continue }
        p.push(...check(s, v[k], `${at}.${k}`))
      }
      // 欄の組の整合は宣言だけでは書けないので、object が refine を持てる（欄が揃ったときだけ照らす）。
      if (schema.refine && !p.length) p.push(...schema.refine(v).map((why) => ({ path: at, why })))
      return p
    }
    default: throw new LedgerError(`スキーマの型が知らない形: ${schema.type}`)
  }
}

const str = { type: 'string' }
const text = { type: 'string', min: 1 }
const int0 = { type: 'int', min: 0 }
const obj = (fields, optional) => ({ type: 'object', fields, ...(optional ? { optional } : {}) })
const list = (items) => ({ type: 'array', items })
const orNull = (s) => ({ anyOf: [s, { type: 'null' }] })
export const STOP_KINDS = Object.freeze(['complete', 'needs_input', 'blocked', 'limit'])
// loom の呼び出しの id（docs/design/loom-p2-stage-driver.md「3 つの規則」の 1）。LOOM_RUN.calls・指摘の記録の call・status の loom_call と、
// 子のスキルの --loom-call の照合が同じ 1 つを使う。
export const CALL_ID = Object.freeze({ type: 'string', pattern: /^c[1-9]\d*$/ })

// 子スキルの問いの推奨の 4 欄（references/api.md「問いの推奨（#379）」）。
const NO_ADVICE_RE = /^推奨なし（.+）$/s
const UNKNOWN_RISK = '不明'
export const advice = (recommendation, evidence, risk) => ({ recommendation, has_recommendation: true, evidence, risk })
export const noAdvice = (reason, evidence, risk = UNKNOWN_RISK) => ({ recommendation: `推奨なし（${reason}）`, has_recommendation: false, evidence, risk })
// 試行の上限に達した問いの助言（#379）。落ちた理由を出来事で確かめ、直してから answer で試行を戻す。what は「直すもの」、statusRef は出来事の置き場。
export const attemptsAdvice = (what, statusRef) => advice(`落ちた理由（出来事の rejected_output）を確かめ、${what}を直してから answer で補足して試行を戻す`, `${statusRef} の events（rejected_output）`, '直さずに試行を戻すと、同じ理由で落ちて起動数だけ増える')
// 差し戻しの上限の問いの助言（#379）。続ける費用と残る欠陥の重さの比べは利用者の判断なので推奨を作らない。
export const reworkLimitAdvice = (statusRef) => noAdvice('差し戻しを続ける費用と、直らず残る欠陥の重さの比べは利用者の判断', `${statusRef} の events と問いの文（差し戻しの原因）`)
const filled = (x) => typeof x === 'string' && x.trim().length > 0
// 1 つの問い（4 欄が揃っているもの）の整合。推奨を持つなら根拠とリスクを示せること、持たないなら理由を持つこと。
export function adviceProblems(q) {
  const p = []
  if (q.has_recommendation) {
    if (!filled(q.recommendation) || q.recommendation.startsWith('推奨なし')) p.push('推奨を持つのに recommendation が空か「推奨なし」の文')
    if (!filled(q.evidence)) p.push('推奨を持つのに evidence（根拠）が空')
    if (!filled(q.risk) || q.risk.trim() === UNKNOWN_RISK) p.push('推奨を持つのに risk（推奨を採るリスク）が空か「不明」（リスクを言えない推奨は持てない）')
  } else {
    if (typeof q.recommendation !== 'string' || !NO_ADVICE_RE.test(q.recommendation) || !q.recommendation.slice(5, -1).trim()) p.push('推奨を持たないのに recommendation が「推奨なし（理由）」の形でない（理由が空を含む）')
    if (!filled(q.evidence)) p.push('evidence が空')
    if (!filled(q.risk)) p.push('risk が空（分からないなら「不明」と書く）')
  }
  return p
}
// 役の提出 { has_recommendation, recommendation, evidence, risk } を options と照らして 4 欄に組む。
// 推奨を持つなら recommendation は options のどれかと逐語で一致する（options が空・無いなら推奨は持てない。選べる物が無いのに推奨は書けない）。
// 持たないなら recommendation は理由（既に「推奨なし（…）」の形なら二重に包まない）。
export function roleAdvice(a, options = []) {
  const bad = (why) => ({ advice: null, problems: [why] })
  if (!a || typeof a !== 'object' || Array.isArray(a)) return bad('推奨の欄（has_recommendation・recommendation・evidence・risk）が無い')
  const miss = ['has_recommendation', 'recommendation', 'evidence', 'risk'].filter((k) => !Object.hasOwn(a, k))
  if (miss.length) return bad(`推奨の欄が無い: ${miss.join('・')}`)
  if (typeof a.has_recommendation !== 'boolean') return bad('has_recommendation が真偽でない')
  if (['recommendation', 'evidence', 'risk'].some((k) => typeof a[k] !== 'string')) return bad('recommendation・evidence・risk のどれかが文字列でない')
  if (a.has_recommendation && !(Array.isArray(options) && options.length)) return bad('推奨を持つのに options が空か無い（選べる物が無い問いに推奨は持てない）')
  if (a.has_recommendation && !options.includes(a.recommendation)) return bad(`推奨が options のどれとも一致しない: ${a.recommendation}`)
  const wrapped = a.has_recommendation ? null : /^推奨なし[（(](.*)[）)]$/s.exec(a.recommendation.trim())
  if (wrapped && !wrapped[1].trim()) return bad('推奨なしの理由が空')
  const out = a.has_recommendation
    ? advice(a.recommendation, a.evidence, a.risk)
    : { recommendation: `推奨なし（${(wrapped ? wrapped[1] : a.recommendation).trim()}）`, has_recommendation: false, evidence: a.evidence, risk: a.risk }
  const problems = adviceProblems(out)
  return { advice: problems.length ? null : out, problems }
}
// 台帳に積んだ項（{ id, ... } に 4 欄を持つもの）から 4 欄だけ取り出す。欠く項（旧い台帳）は拒む。
export function adviceOf(h) {
  const miss = ['recommendation', 'has_recommendation', 'evidence', 'risk'].filter((k) => !Object.hasOwn(h, k))
  if (miss.length) throw new LedgerError(`問い ${h.id} が推奨の欄（${miss.join('・')}）を持たない。旧い台帳は拒む（移行は書かない。新しい stateDir でやり直す）`)
  return { recommendation: h.recommendation, has_recommendation: h.has_recommendation, evidence: h.evidence, risk: h.risk }
}
// 問いの項（status の questions の 1 項）。refine で整合を照らす。
const QUESTION = {
  type: 'object',
  fields: { id: { type: 'string', min: 1 }, text: { type: 'string' }, recommendation: { type: 'string' }, has_recommendation: { type: 'bool' }, evidence: { type: 'string' }, risk: { type: 'string' } },
  refine: adviceProblems,
}

// 出来事の形（api.md「出来事の形」）。
const EVENT = obj({ id: { type: 'string', pattern: /^E\d+$/ }, cycle: { type: 'int', min: 1 }, stage: str, kind: text, text: str, ref: orNull(str), unit: orNull(str) })
// status の共通の欄と固有の欄を 1 つの閉じた object にする。
export function statusSchema(own = {}, optional = []) {
  return obj({
    schema: { type: 'int', enum: [1] },
    cycle: { type: 'int', min: 1 },
    stopped: orNull(obj({ stop: { type: 'string', enum: [...STOP_KINDS] }, reasons: list(str), cause: str }, ['cause'])),
    questions: list(QUESTION),
    pending: orNull(obj({ call_id: text, step: text, wave: { type: 'int', min: 1 } })),
    events: list(EVENT),
    calls: list(obj({ call_id: text, agents: int0, failed: int0, tokens: orNull(int0) })),
    agents_total: int0,
    unseen: list(obj({ what: str, why: str })),
    // loom の段の流れで呼ばれたときの呼び出しの id。loom は complete とこの id の一致で部分の終わりを決める。
    loom_call: CALL_ID,
    ...own,
  }, ['loom_call', ...optional])
}
const QUOTES = list(obj({ source: { type: 'string', enum: ['request', 'decisions', 'spec'] }, quote: text }))
const ITEM_ID = { type: 'string', pattern: /^[A-Z][A-Z0-9]*\d$/ }
const CITED = list(obj({ id: ITEM_ID, text, cites: QUOTES }))
// 単位の不確かさの段（design の references/design.md「方式設計の対案と不確かな単位（#331）」）。高い方から並べる。意味の文は design のもの。
export const UNCERTAINTY = Object.freeze(['high', 'medium', 'low'])
// 受け入れ基準の種類の閉集合（goal の references/design.md「受け入れ基準の種類」）。種類ごとに、持つ欄の名前から欄の決まりへの object。
// 欄 fail の決まりは op の閉集合だけ。種類の意味の文は goal のもので、ここは持たない。
export const CRITERION_KINDS = Object.freeze({
  repro: Object.freeze({ symptom: Object.freeze({}) }),
  invariant: Object.freeze({}),
  numeric: Object.freeze({ fail: Object.freeze({ ops: Object.freeze(['<', '<=', '>', '>=']) }) }),
  none: Object.freeze({}),
})
// 契約での欄の形。
const FIELD_SCHEMA = {
  symptom: () => obj({ text, cites: QUOTES }),
  fail: (spec) => obj({ op: { type: 'string', enum: [...spec.ops] }, value: { type: 'number' }, unit: text, cites: QUOTES }),
}
// 基準は種類ごとの閉じた形のどれか（kind は必須で、種類の欄は全て必須、他の欄は持たない）。
const CRITERION = {
  anyOf: Object.entries(CRITERION_KINDS).map(([kind, fields]) => obj({
    id: ITEM_ID, text, cites: QUOTES, kind: { type: 'string', enum: [kind] },
    ...Object.fromEntries(Object.entries(fields).map(([name, spec]) => [name, FIELD_SCHEMA[name](spec)])),
  })),
}
export const GOAL_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  text,
  goal: CITED,
  criteria: list(CRITERION),
  constraints: CITED,
  decisions: CITED,
  sources: obj({ request: text, decisions: orNull(text), spec: orNull(text) }),
  version: text,
  unmet: list(obj({ id: { type: 'string', pattern: /^O\d+$/ }, outcome: text, quotes: QUOTES })),
})

// audit と probe の契約（audit の references/design.md「契約ファイルと ledger の変更」）。
const bool = { type: 'bool' }
const num = { type: 'number' }
const CLAIM_KIND = { type: 'string', enum: ['doc_mismatch', 'behavior'] }
const EVIDENCE_LEVEL = { type: 'int', enum: [1, 2, 3, 4, 5] }
const AUDIT_FINDING = obj({
  id: text,
  ids: list(text),
  verdict: text,
  claim: str,
  quote: str,
  layer: orNull(str),
  obligation: orNull(str),
  severity: orNull(str),
  confidence: orNull(str),
  origin: text,
  provenance: orNull(str),
  paths: list(text),
  groups: list(text),
  claim_kind: CLAIM_KIND,
  evidence_level: EVIDENCE_LEVEL,
  unverified: bool,
  restored: bool,
  dropped: bool,
  // 観点の種にした原則と、それで変わった判断の対（audit の references/design.md「原則の索引と観点の種（#333）」）。無ければ空。
  principles: list(obj({ principle: text, changed: text })),
}, ['principles'])
export const AUDIT_STATUS_SCHEMA = statusSchema({
  phase: orNull(str),
  goal_version: text,
  units: list(obj({ id: text, path: text, file: text, start: int0, end: int0, hash: text, state: { type: 'string', enum: ['unseen', 'seen', 'disclosed'] }, reason: orNull(str), carried: bool })),
  context: list(obj({ id: text, path: text, file: text, start: int0, end: int0, hash: text })),
  coverage: obj({ total: int0, seen: int0, disclosed: int0, unseen: int0, ratio: num }),
  skip: list(obj({ id: text, path: text, reason: str })),
  full_review: obj({ read: list(text), unread: list(text), state: orNull({ type: 'string', enum: ['open', 'read', 'failed'] }), reason: orNull(str), cause: orNull({ type: 'string', enum: ['lost', 'unsubmitted', 'rejected'] }) }),
  findings: obj({
    verdict_counts: list(obj({ verdict: text, count: int0 })),
    layer_counts: list(obj({ layer: text, count: int0 })),
    confirmed: list(AUDIT_FINDING),
    unverifiable: list(AUDIT_FINDING),
  }),
  references: list(obj({ id: text, claim: str, quote: str, origin: text, paths: list(text), reason: orNull(str) })),
  groups: list(obj({ id: text, layer: text, root_cause: str, keys: list(text) })),
  intents: list(obj({ id: text, key: text, kind: text, state: { type: 'string', enum: ['open', 'closed', 'undecided'] } })),
  undecided: list(obj({ id: text, key: text, kind: text, reason: str })),
  phases: list(obj({ phase: text, confirmed: int0, unverifiable: int0, groups: int0, events: int0 })),
  saturation: list(obj({ cycle: { type: 'int', min: 1 }, confirmed: int0, groups: int0 })),
  calibration: orNull(obj({ total: int0, hit: int0, missed: list(text), recall: num })),
  metrics: obj({ reads_new: int0, reads_carried: int0, role_agents: list(obj({ role: text, count: int0, failed: int0 })) }),
})
export const AUDIT_PHASE_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  phase: orNull(str),
  frame_sig: text,
  phase_start: obj({ cycle: { type: 'int', min: 1 }, agents: int0, events: int0, reframes: int0 }),
})
export const PROBE_QUERY_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  bundle_id: text,
  stage_label: text,
  plan_guide: orNull(str),
  // あれば probe は仮説の判定の結果に任意の prevention を許す（retro の references/design.md「再発を止める提案（#332）」）。呼ぶ側は示さない。
  prevention_guide: orNull(str),
  group: obj({ enabled: bool, guide: str, schema_hint: str, keys: list(text) }, ['keys']),
  units: list(obj({ id: text, path: text, file: text, start: int0, end: int0, context: bool })),
  facts: list(obj({
    id: text,
    type: text,
    origin: text,
    unit: orNull(text),
    claim: orNull(str),
    quote: orNull(str),
    subject: orNull(str),
    obligation: orNull(str),
    layer: orNull(str),
    severity: orNull(str),
    confidence: orNull(str),
    claim_kind: orNull(str),
    evidence_level: orNull(EVIDENCE_LEVEL),
    locations: list(obj({ unit: text, file: text, start: int0, end: int0, quote: str })),
  })),
  intents: list(obj({
    id: text,
    key: text,
    kind: text,
    guide: text,
    verdicts: list(text),
    verify: obj({ mode: { type: 'string', enum: ['all', 'sample', 'none'] }, confirm_guide: orNull(str) }),
    basis: list(text),
    related: list(text),
    omitted: int0,
    omitted_ids: list(text),
    omitted_more: int0,
    same_location: list(obj({ pair: list(text), unit: text })),
    obligation: orNull(text),
    readable_files: list(obj({ id: text, file: text, start: int0, end: int0 })),
  })),
}, ['plan_guide', 'prevention_guide'])
// 再発を止める提案（形の照合は api.mjs の preventionProblems）。
// 鍵の集合の正本。preventionProblems の「知らない鍵」・routes の prevent・retro の取り込みがここから導く。
export const PREVENTION_FIELDS = {
  level: { type: 'string', enum: [...PREVENT_LEVELS] },
  proposal: text,
  evidence_event: text,
  why_not_higher: orNull(str),
  deep_dig: bool,
  cheap_signal: orNull(str),
}
const PREVENTION = obj(PREVENTION_FIELDS, ['why_not_higher', 'deep_dig', 'cheap_signal'])
export const PROBE_ANSWER_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  bundle_id: text,
  judgments: list(obj({
    intent_id: text,
    key: text,
    verdict: text,
    summary: str,
    quote: str,
    support: list(text),
    basis: list(text),
    obligation: orNull(str),
    layer: orNull(str),
    prevention: orNull(PREVENTION),
    added_findings: list(obj({
      claim: text,
      quote: str,
      layer: text,
      obligation: orNull(str),
      severity: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
      claim_kind: CLAIM_KIND,
      evidence_level: EVIDENCE_LEVEL,
      locations: list(obj({ unit: orNull(text), quote: str }, ['unit'])),
    })),
    confirm: orNull(obj({
      verdict: { type: 'string', enum: ['agree', 'disagree', 'unverifiable'] },
      quote: str,
      reason: str,
      obligation: orNull(str),
      layer: orNull(str),
      claim_kind: orNull(CLAIM_KIND),
      evidence_level: orNull(EVIDENCE_LEVEL),
    }, ['obligation', 'layer', 'claim_kind', 'evidence_level'])),
  }, ['obligation', 'layer', 'basis', 'prevention'])),
  undecided: list(obj({ intent_id: text, key: text, reason: str })),
  groups: orNull(obj({ groups: list(obj({ id: text, layer: text, root_cause: str, keys: list(text) })), unassigned: list(text) })),
})
export const RETRO_ROUTES_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  cycle: { type: 'int', min: 1 },
  routes: list(obj({
    event_id: text,
    layer: orNull(str),
    target: { type: 'string', enum: ['arch', 'unit_design', 'unit_test', 'unit_impl', 'goal', 'notes', 'human'] },
    unit: orNull(str),
    cause: str,
    basis: list(text),
    premise_refuted: bool,
    decisions: list(text), // 根拠に含まれる司令塔の判断の出来事の id（無ければ空。#332）
  }, ['decisions'])),
  human: list(obj({ id: text, reason: str, text: str })),
  notes: list(str),
  // 再発を止める提案。target に足さず別の配列に置く（loom は当てずに報告に載せる。#332）。
  prevent: list(obj({
    event_id: text,
    basis: list(text),
    ...PREVENTION_FIELDS,
    recurrences: int0,
  })),
}, ['prevent'])
export const DESIGN_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  goal_version: text,
  version: text,
  link_pattern: text,
  arch_file: text,
  // 添付（out/design/ の写し）の名前と中身の指紋（design の references/design.md「設計の写し」）。
  files: list(obj({ name: text, hash: { type: 'string', pattern: /^[0-9a-f]{16}$/ } })),
  units: list(obj({
    id: text,
    kind: { type: 'string', enum: ['doc', 'code'] },
    title: text,
    responsibility: text,
    paths: list(text),
    tests: list(text),
    pins: list(text),
    repros: list(text),
    test_uses: list(text),
    depends_on: list(text),
    covers: list(text),
    // 並びだけに使う。design_hash と version に入れない（付け替えでテストと実装を古いと判じさせない）。
    uncertainty: { type: 'string', enum: [...UNCERTAINTY] },
    uncertain_about: str,
    design_hash: text,
    file: text,
    rounds: int0,
  })),
  contracts: list(obj({
    id: text,
    subject: text,
    producer: text,
    consumers: list(text),
    rows: list(obj({
      id: text,
      value: text,
      producer_does: text,
      handling: list(obj({ unit: text, does: text })),
    })),
  })),
  copies: list(obj({
    id: text,
    rule: text,
    canonical: text,
    copies: list(text),
    check: text,
  })),
  // phase（着地の束）。version に入れず landings_version で指紋を持つ（docs/design/loom-issue.md「design の phase」）。
  landings: list(obj({ id: text, purpose: text, depends_on: list(text), units: list(text) })),
  landings_version: text,
})
const FILE_HASH = obj({ path: text, hash: text })
const EVIDENCE_REF = obj({ path: text, description: text })
export const TEST_STATUS_SCHEMA = statusSchema({
  // 段の流れで TEST_DESIGN をまだ書いていない間は null（設計の版の無い台帳に仮の値を入れない）。
  design_version: orNull(text),
  units: list(obj({
    id: text,
    design_hash: text,
    tests_for: orNull(text),
    tests_hash: list(FILE_HASH),
    rounds: int0,
  })),
})
export const IMPLEMENT_STATUS_SCHEMA = statusSchema({
  design_version: text,
  units: list(obj({
    id: text,
    design_hash: text,
    impl_for: orNull(text),
    impl_hash: list(FILE_HASH),
    rounds: int0,
  })),
})
// 1 回のテストの argv の実行（#326）。code が null なのは終了コードが無いとき（spawnSync の error か signal。時間切れ・signal・起動や出力の誤り）。
const TEST_RUN = obj({ code: orNull({ type: 'int' }), log: text })
// 数値の基準の 1 つの側の要約（#329。verify の references/design.md「数値の判定（#329）」）。
const NUM = { type: 'number' }
const NUMERIC_SIDE = obj({ runs: int0, failed: int0, median: orNull(NUM), min: orNull(NUM), max: orNull(NUM), errors: int0, work_min: int0, configs: list(str) })
export const NUMERIC_VERDICTS = Object.freeze(['improved', 'regressed', 'no_difference', 'inconclusive'])
export const VERIFY_STATUS_SCHEMA = statusSchema({
  mode: { type: 'string', enum: ['before', 'full', 'repro', 'symptom', 'experiment'] },
  // 数値の基準ごとの判定。phase は base（設計の前の基準側の吟味）か after（実装の後）。verdict が null なのは比べる側が無いとき。
  numeric: list(obj({
    criterion: text,
    phase: { type: 'string', enum: ['base', 'after'] },
    key: text,
    verdict: orNull({ type: 'string', enum: [...NUMERIC_VERDICTS] }),
    threshold: { type: 'string', enum: ['met', 'failed', 'inconclusive'] },
    reasons: list(str),
    unit: text,
    base: orNull(NUMERIC_SIDE),
    after: orNull(NUMERIC_SIDE),
    review: orNull(obj({
      verdict: { type: 'string', enum: ['sound', 'inconclusive'] },
      limiter: str,
      checks: obj({ both_sides_tuned: { type: 'bool' }, within_limits: { type: 'bool' }, reproducible: { type: 'bool' }, matters: { type: 'bool' } }),
      summary: text,
    })),
  })),
  impl_key: orNull(text),
  checks: obj({
    passed: orNull({ type: 'bool' }),
    key: orNull(text),
    results: list(obj({ id: text, argv: list(text), code: { type: 'int' }, log: text })),
  }),
  e2e: orNull(obj({
    outcome: { type: 'string', enum: ['passed', 'failed', 'not_applicable'] },
    key: orNull(text),
    summary: text,
    evidence: list(EVIDENCE_REF),
  })),
  repro: list(obj({
    finding_id: text,
    verdict: { type: 'string', enum: ['reproduced', 'not_reproduced', 'not_applicable'] },
    evidence_level: { type: 'int', enum: [1, 2, 3, 4, 5] },
    command: str,
    summary: text,
    evidence: list(EVIDENCE_REF),
  })),
  // 設計の前に症状を示す段の結果（#328。test の references/design.md「再現のテスト（#328）」）。goal_version は流したときの goal の版。
  symptom: list(obj({
    criterion: text,
    goal_version: text,
    verdict: { type: 'string', enum: ['reproduced', 'not_reproduced', 'not_applicable'] },
    evidence_level: { type: 'int', enum: [1, 2, 3, 4, 5] },
    command: str,
    summary: text,
    evidence: list(EVIDENCE_REF),
  })),
  // 実装の前の実行と変異（#326。verify の references/design.md「契約」）。
  before: orNull(obj({
    tests_hash: list(FILE_HASH),
    pins: list(text),
    readable: { type: 'bool' },
    baseline: TEST_RUN,
    results: list(obj({
      unit: text,
      path: text,
      hash: text,
      code: orNull({ type: 'int' }),
      log: text,
      ok: orNull({ type: 'bool' }),
      reason: orNull(obj({ verdict: { type: 'string', enum: ['intended', 'defect', 'environment'] }, quote: text })),
    })),
  })),
  mutants: orNull(obj({
    key: orNull(text),
    readable: { type: 'bool' },
    baseline: TEST_RUN,
    results: list(obj({ unit: text, path: text, why: text, verdict: { type: 'string', enum: ['killed', 'survived', 'unattributed'] }, logs: list(text) })),
  })),
  // 実装の後に固定のファイルを 1 つずつ流す段（#327。test の references/design.md「振る舞いの固定（#327）」）。key は流したときの impl_key。
  after: orNull(obj({
    key: text,
    readable: { type: 'bool' },
    baseline: TEST_RUN,
    results: list(obj({ unit: text, path: text, hash: text, code: orNull({ type: 'int' }), log: text, ok: orNull({ type: 'bool' }) })),
  })),
})

// 実験で決まる問い（#330。docs/design/loom.md「実験で決まる問い（#330）」）。答えの正本は design の台帳で、design の status と loom の status は同じ形で出す。
const EXPERIMENT_EVIDENCE = list(obj({ path: text, description: text }))
export const EXPERIMENT_ANSWER = obj({ id: text, question: text, answer: text, observed: text, evidence: EXPERIMENT_EVIDENCE })
export const DESIGN_STATUS_SCHEMA = statusSchema({
  // 答えも undecided も無い experiment の問い。観測と、選択肢ごとの予想される観測（options と 1 対 1）。
  experiments: list(obj({ id: text, question: text, observation: text, outcomes: list(obj({ option: text, observed: text })) })),
  experiment_answers: list(EXPERIMENT_ANSWER),
}, ['experiments', 'experiment_answers'])
// verify が書く実験の結果（verify の references/design.md「実験（#330）」）。id は design の問いの id（<問い>#<周>）。
export const EXPERIMENT_RESULTS_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  results: list(obj({ id: text, status: { type: 'string', enum: ['decided', 'undecided'] }, option: orNull(text), observed: str, summary: text, evidence: EXPERIMENT_EVIDENCE })),
})

// loom の報告の形（loom の references/design.md「報告の形（#334）」）。項の種類・状態の閉集合と必須の欄をここに置く。
export const REPORT_ACTION_KINDS = Object.freeze(['cycles', 'baseline', 'route', 'symptom', 'numeric', 'mutants', 'limit', 'blocked', 'child', 'retro', 'prevent'])
export const ASKED_STATES = Object.freeze(['met', 'unmet', 'unverified', 'pending'])
export const REPORT_ASKED = obj({ id: text, kind: { type: 'string', enum: ['goal', ...Object.keys(CRITERION_KINDS)] }, text, state: { type: 'string', enum: [...ASKED_STATES] }, result: text })
export const REPORT_ACTION = obj({
  id: text,
  kind: { type: 'string', enum: [...REPORT_ACTION_KINDS] },
  blocking: bool,
  ask: text,
  recommendation: text,
  has_recommendation: bool,
  impact: text,
  evidence: text,
  risk: text,
  answer_with: text,
})
export const REPORT_SCHEMA = obj({
  stop: { type: 'string', enum: [...STOP_KINDS] },
  headline: text,
  asked: list(REPORT_ASKED),
  actions: list(REPORT_ACTION),
  disclosures: list(text),
})

export const LOOM_STATUS_SCHEMA = statusSchema({
  mode: { type: 'string', enum: ['create', 'update', 'review', 'plan'] },
  cycle_limit: { type: 'int', min: 1 },
  skills: list(obj({
    name: text,
    status_path: text,
    stop: orNull({ type: 'string', enum: [...STOP_KINDS] }),
  })),
  skipped_audits: list(obj({ phase: text, reason: str })),
  unverified: list(obj({ id: text, phase: text, claim: str, evidence_level: EVIDENCE_LEVEL })),
  notes: list(str),
  // 実験で決めた問い（design の status の experiment_answers の写し。#334 が報告の項として読む）。
  experiments: list(EXPERIMENT_ANSWER),
  // 停止しているときの報告（組み立ては loom の scripts。#334）。
  report: REPORT_SCHEMA,
}, ['experiments', 'report'])

// GitHub の repo の <owner>/<name> の形。issue の契約の repo、issue の --repo、loom の plan の --issue-repo はこの 1 つで照らす（S12 の 4）。
export const GH_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

// issue の契約（issue の references/design.md「契約ファイル」。S12 の 3）。鍵は 'parent' か 'phase:<id>'。
const HASH16 = { type: 'string', pattern: /^[0-9a-f]{16}$/ }
const ISSUE_KEY = { type: 'string', pattern: /^(parent|phase:.+)$/ }
export const ISSUE_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  repo: { type: 'string', pattern: GH_REPO_RE },
  marker: { type: 'string', pattern: /^[0-9a-f]{12}$/ },
  goal_version: text,
  design_version: text,
  landings_version: text,
  approved: orNull(HASH16),
  issues: list(obj({
    key: ISSUE_KEY,
    number: { type: 'int', min: 1 },
    id: { type: 'int', min: 1 },
    body_hash: orNull(HASH16),
    linked: bool,
    ordered: bool,
    state: { type: 'string', enum: ['open', 'closed'] },
  })),
})
export const ISSUE_DRAFT_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  hash: HASH16,
  goal_version: text,
  design_version: text,
  landings_version: text,
  items: list(obj({
    key: ISSUE_KEY, title: text, body: text, op: { type: 'string', enum: ['create', 'update', 'keep'] }, number: orNull({ type: 'int', min: 1 }),
    link: bool, reorder: bool, // 親に結ぶ・sub-issue の並びで動かす
  })),
})

// 指摘の契約（references/api.md「段・層・todo・指摘（P1）」の「指摘の契約」）。1 つの検査を 1 回流した結果を 1 ファイルにし、指摘が 0 件でも書く。
// 段の鍵は置き場が持ち、データには持たない。名前は findingsFile(data) で、書き手の種類ごとに check の名前を重ねない（名前の型が書き手を分ける）。
const HANDS = [2, 4]
const CHECK_NAME = '[a-z0-9][a-z0-9_]*'
const FINDINGS_STEM = `findings-[1-9]\\d*-[1-9]\\d*-[1-9]\\d*-[${HANDS.join('')}]-`
const findingsName = (checks) => new RegExp(`^${FINDINGS_STEM}(${checks.join('|')})\\.json$`)
const INT1 = { type: 'int', min: 1 }
const FINDING = obj({
  id: { type: 'string', pattern: /^F[1-9]\d*$/ },
  layer: { type: 'string', enum: [...LAYER_IDS] },
  severity: { type: 'string', enum: [...FINDING_SEVERITIES] },
  claim: text,
  path: orNull(text),
  quote: str,
})
export const FINDINGS_SCHEMA = {
  ...obj({
    schema: { type: 'int', enum: [1] },
    run: INT1,
    entry: INT1,
    round: INT1,
    hand: { type: 'int', enum: HANDS },
    check: { type: 'string', pattern: new RegExp(`^${CHECK_NAME}$`) },
    method: { type: 'string', enum: ['machine', 'llm'] },
    call: CALL_ID,
    findings: list(FINDING),
  }),
  refine: (d) => {
    const p = []
    d.findings.forEach((f, i) => {
      if (f.id !== `F${i + 1}`) p.push(`findings[${i}].id が F${i + 1} でない: ${f.id}`)
      // LLM の指摘は欠陥の箇所を引用する（引用がファイルにあるかは、書き手が自分の path の空間で書く前に照らす）。
      if (d.method === 'llm' && (f.path === null || !filled(f.quote))) p.push(`findings[${i}] は llm の指摘なのに path か quote が無い`)
    })
    return p
  },
}

// --measure の goal に依らない形の検査（loom の init と verify の parseMeasure と LOOM_RUN の measure が共有する）。problems を返す。
export const NUMERIC_MIN_RUNS = 5
export const NUMERIC_MAX_RUNS = 30
export function numericMeasureProblems(raw) {
  if (!Array.isArray(raw) || !raw.length) return ['--measure は { criterion, argv, runs? } の空でない配列']
  const p = []
  raw.forEach((m, i) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) { p.push(`measure[${i}] が object でない`); return }
    const extra = Object.keys(m).filter((k) => !['criterion', 'argv', 'runs'].includes(k))
    if (extra.length) p.push(`measure[${i}] に知らない欄: ${extra.join(', ')}`)
    if (typeof m.criterion !== 'string' || !m.criterion) p.push(`measure[${i}].criterion が文字列でない`)
    if (!Array.isArray(m.argv) || !m.argv.length || !m.argv.every((s) => typeof s === 'string' && s.length)) p.push(`measure[${i}].argv が空でない文字列の配列でない`)
    const runs = m.runs === undefined ? NUMERIC_MIN_RUNS : m.runs
    if (!Number.isInteger(runs) || runs < NUMERIC_MIN_RUNS || runs > NUMERIC_MAX_RUNS) p.push(`measure[${i}].runs は ${NUMERIC_MIN_RUNS} 以上 ${NUMERIC_MAX_RUNS} 以下の整数: ${m.runs}`)
  })
  return p
}
// 仕様の ID（docs/design/loom-p2-stage-driver.md「仕様の ID」）。specIds の抽出と TEST_DESIGN の covers が同じ型を使う。
const SPEC_ID = 'SP-[A-Z][A-Z0-9]*-\\d+'
const SPEC_ID_IN_TEXT = new RegExp(`\\b${SPEC_ID}\\b`, 'g')
export const specIds = (text) => [...new Set(String(text).match(SPEC_ID_IN_TEXT) || [])]

// 呼び出しの部分（同「手の表」）ごとの、置ける手と、記録を書く部分の方法。記録を書く部分だけが check を持つ。
export const PART_HANDS = Object.freeze(Object.fromEntries(Object.entries({ design: [1], machine: [2, 4], llm: [2, 4], repro: [4], record: [2, 4], generate: [3] }).map(([k, v]) => [k, Object.freeze(v)])))
export const PART_METHOD = Object.freeze({ machine: 'machine', record: 'llm' })
// 終わる返しの理由（同「終わる返しの理由」）。complete は理由を持たない。
const END_REASONS = Object.freeze({
  goal: ['goal_layer'],
  limit: ['round_limit', 'upstream', 'no_stage', 'unplaceable', 'child_limit', 'goal_changed', 'ref_changed', 'frame_changed', 'board', 'bad_record', 'child_blocked'],
})
const HEX16 = { type: 'string', pattern: /^[0-9a-f]{16}$/ }
const ARGV = list(text)
// 生成物の層（goal はどの段も作らない）。並べ直しの from と run の refs が受ける。
const MADE_LAYERS = LAYER_IDS.filter((l) => Object.hasOwn(LAYER_STAGE, l))
const RUN_NAME = /^run-([1-9]\d*)\.json$/
// run の入力の契約（同「入力の契約（LOOM_RUN）」）。expand が書き、driver が calls・frames に追記し、end を 1 回書く。
export const LOOM_RUN_SCHEMA = {
  ...obj({
    schema: { type: 'int', enum: [1] },
    run: INT1,
    repo: text,
    goal_version: text,
    refs: list(obj({ layer: { type: 'string', enum: MADE_LAYERS }, path: text, hash: HEX16 })),
    checks: list(ARGV),
    test: orNull(ARGV),
    measure: list(obj({ criterion: text, argv: ARGV, runs: { type: 'int' } }, ['runs'])),
    calls: list(obj({
      id: CALL_ID,
      stage: { type: 'string', enum: [...STAGE_IDS] },
      entry: INT1,
      round: INT1,
      hand: { type: 'int', enum: [1, 2, 3, 4] },
      part: { type: 'string', enum: Object.keys(PART_HANDS) },
      check: { type: 'string', pattern: new RegExp(`^${CHECK_NAME}$`) },
      sig: orNull(text),
    }, ['check'])),
    frames: { type: 'map', key: new RegExp(`^(${STAGE_IDS.join('|')})#[1-9]\\d*$`), values: obj({ checks: list({ type: 'string', pattern: new RegExp(`^${CHECK_NAME}$`) }), sig: text }) },
    end: { anyOf: [
      { type: 'null' },
      obj({ kind: { type: 'string', enum: ['complete'] } }),
      ...Object.entries(END_REASONS).map(([kind, reasons]) => obj({ kind: { type: 'string', enum: [kind] }, reason: { type: 'string', enum: reasons } })),
    ] },
  }),
  refine: (d) => {
    const p = []
    if (!path.isAbsolute(d.repo)) p.push(`repo が絶対 path でない: ${d.repo}`)
    d.refs.forEach((r, i) => {
      if (path.isAbsolute(r.path) || path.normalize(r.path).split(path.sep).includes('..')) p.push(`refs[${i}].path が repo からの相対 path でない: ${r.path}`)
    })
    d.checks.forEach((a, i) => { if (!a.length) p.push(`checks[${i}] が空の argv`) })
    if (d.test && !d.test.length) p.push('test が空の argv')
    if (d.measure.length) p.push(...numericMeasureProblems(d.measure))
    const ids = d.calls.map((c) => c.id)
    if (new Set(ids).size !== ids.length) p.push(`calls の id が重なる: ${ids.join('・')}`)
    d.calls.forEach((c, i) => {
      if (!PART_HANDS[c.part].includes(c.hand)) p.push(`calls[${i}] の部分 ${c.part} は手 ${PART_HANDS[c.part].join('・')} に置く: 手 ${c.hand}`)
      if (Object.hasOwn(PART_METHOD, c.part) !== Object.hasOwn(c, 'check')) p.push(`calls[${i}] の check は記録を書く部分（${Object.keys(PART_METHOD).join('・')}）だけが持ち、そのときは必ず持つ`)
    })
    return p
  },
}

// テストの設計の契約（同「テストの設計（TEST_DESIGN）」）。test が書く。
export const TEST_DESIGN_SCHEMA = {
  ...obj({
    schema: { type: 'int', enum: [1] },
    version: HEX16,
    goal_version: text,
    spec: list(obj({ path: text, hash: HEX16 })),
    files: list(obj({
      id: { type: 'string', pattern: /^TF\d+$/ },
      path: text,
      role: { type: 'string', enum: ['case', 'pin', 'repro'] },
      criteria: list(ITEM_ID),
      cases: list(obj({ id: { type: 'string', pattern: /^TF\d+C\d+$/ }, covers: list({ type: 'string', pattern: new RegExp(`^${SPEC_ID}$`) }), condition: text, expect: text })),
    })),
  }),
  // path の重なりと covers が仕様に在るかは、test の check（cases）が指摘にするので、ここでは拒まない。
  refine: (d) => {
    const p = []
    const ids = d.files.map((f) => f.id)
    if (new Set(ids).size !== ids.length) p.push(`files の id が重なる: ${ids.join('・')}`)
    d.files.forEach((f, i) => {
      const cs = f.cases.map((c) => c.id)
      if (new Set(cs).size !== cs.length) p.push(`files[${i}].cases の id が重なる: ${cs.join('・')}`)
      for (const c of cs) if (!new RegExp(`^${f.id}C\\d+$`).test(c)) p.push(`files[${i}].cases の id ${c} が ${f.id}C<n> の形でない`)
    })
    return p
  },
}

// run ごとの todo の契約（同「todo の契約」）。1 つのファイルが 1 つの run の項目と並べ直しの記録を持つ。
export const TODO_STATES = Object.freeze(['pending', 'in_progress', 'passed', 'skipped'])
const FINDING_KEY = new RegExp(`^(${STAGE_IDS.join('|')})/${FINDINGS_STEM}${CHECK_NAME}#F[1-9]\\d*$`)
// todo のファイル名。登録簿の file（名前の照合）と sequence（番号の取り出し。exec(...)[1] が番号）が同じ正規表現を使う。
const TODO_NAME = /^todo-([1-9]\d*)\.json$/
export const LOOM_TODO_SCHEMA = {
  ...obj({
    schema: { type: 'int', enum: [1] },
    playbook: text,
    run: INT1,
    items: list(obj({ stage: { type: 'string', enum: [...STAGE_IDS] }, state: { type: 'string', enum: [...TODO_STATES] }, reason: text }, ['reason'])),
    reorders: list(obj({ from: { type: 'string', enum: MADE_LAYERS }, cause: list({ type: 'string', pattern: FINDING_KEY }) })),
  }),
  refine: (d) => {
    const p = []
    const stages = d.items.map((i) => i.stage)
    if (!stages.length) p.push('items が空')
    if (new Set(stages).size !== stages.length) p.push(`items の stage が重なる: ${stages.join('・')}`)
    // 導出の上流・下流（items の位置）を生成物の層の順に一致させる。check を含む items の形は P4 が決める。
    const ranks = stages.filter((s) => s !== 'check').map((s) => STAGE_RANK[s])
    if (ranks.some((r, n) => n > 0 && r <= ranks[n - 1])) p.push(`items の check 以外の段が STAGE_RANK の順に並ばない: ${stages.join('・')}`)
    d.items.forEach((i, n) => {
      if ((i.state === 'skipped') !== Object.hasOwn(i, 'reason')) p.push(`items[${n}] の reason は state が skipped のときだけ持ち、そのときは必ず持つ`)
    })
    d.reorders.forEach((r, n) => {
      if (!r.cause.length) p.push(`reorders[${n}].cause が空`)
      if (new Set(r.cause).size !== r.cause.length) p.push(`reorders[${n}].cause に同じ鍵が重なる`)
      // 並べ直せない層の記録を書かせない。
      if (!stages.includes(LAYER_STAGE[r.from])) p.push(`reorders[${n}].from（${r.from}）を作る段 ${LAYER_STAGE[r.from]} が items に無い`)
    })
    return p
  },
}

// 登録簿。項は { kind, dir（持ち主）, file（名前か名前の型の正規表現）, schema, status, attached?, place?, nameOf?, sequence?, checks? }。固有の欄と新しい種類は各段が足す。
// place: 欄なしは平らな置き場（out/<dir>/）、'staged' は段の置き場（out/<dir>/stages/<stage>/）だけ（placement）。
// nameOf: 中身から決まるファイル名（書く時と読む時に名前と照らす）。sequence: ファイル名から run の番号を取る正規表現（書く時に番号の飛びと前の run の書き換えを拒む）。
const STATUS_DIRS = { DESIGN_STATUS: 'design', PROBE_STATUS: 'probe', RETRO_STATUS: 'retro', LOCATE_STATUS: 'locate', ISSUE_STATUS: 'issue' }
// triage の契約（docs/design/prd-spec-split.md「スキルの一覧」の triage、「契約ファイルと照合の連鎖」）。
// 旧 prd-spec の decisions 台帳・open 台帳（triage 分）・plan.json・checks/plan.json・precedent.json の移し先。
const TRIAGE_DECISION = obj({
  id: text, topic: text, value: text, why: text,
  source: { type: 'string', enum: ['input', 'default', 'precedent'] },
  quote: str, ref: str, layer: { type: 'string', enum: ['要求', '手段'] }, targets: list(text), reversibility: str, kind: { type: 'string', enum: ['invariant'] },
}, ['quote', 'ref', 'layer', 'targets', 'reversibility', 'kind'])
const TRIAGE_OPEN = obj({ id: { type: 'string', pattern: /^O-T\d+$/ }, text, searched: str, targets: list(text), kind: { type: 'string', enum: ['invariant'] } }, ['targets', 'kind'])
// 単位の ID は draft の置き場のファイル名（result-<id>.json）に入るので、置き場の名前の最初の区切りの文字の集合の部分集合に閉じる（. は末尾の . の規則と重ねない）。
export const UNIT_ID = /^[A-Za-z0-9_-]+$/
const TRIAGE_UNIT = obj({ id: { type: 'string', pattern: UNIT_ID }, docs: list(text), depends_on: list(text) })
const TRIAGE_COVERS = list(obj({ key: text, covers: list(text) }))
export const TRIAGE_DECISIONS_SCHEMA = obj({ schema: { type: 'int', enum: [1] }, decisions: list(TRIAGE_DECISION) })
export const TRIAGE_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  plan: obj({
    targets: list(text),
    docs: list(obj({ key: text, concern: str, covers: list(text), fixed: bool, decision: str }, ['fixed', 'decision'])),
    units: list(TRIAGE_UNIT),
    domain: list(obj({ aspect: text, verdict: text, decision: str, revisit_when: str, open: str }, ['decision', 'revisit_when', 'open'])),
    required_categories: list(obj({ name: text, decision: str }, ['decision'])),
    self_containment: obj({ decision: str, inline: list(str), reference: list(str) }, ['decision']),
  }),
  open: list(TRIAGE_OPEN),
  precedent: list(obj({ from: text, id: text, kind: { type: 'string', enum: ['decision', 'resolution'] }, topic: str, value: str, source: { type: 'string', enum: ['input', 'default', 'precedent'] } }, ['source'])),
  units: list(TRIAGE_UNIT),
  covers: TRIAGE_COVERS,
  plan_sha256: text,
})
export const TRIAGE_STATUS_SCHEMA = statusSchema({
  units: list(TRIAGE_UNIT),
  covers: TRIAGE_COVERS,
  plan_sha256: orNull(text),
  fixed_sha: list(obj({ key: text, sha256: text })),
  entry_digest: orNull(text),
  open_tbd: list(text),
  new_tbd: list(text),
  check_rework: int0,
  check_findings: int0,
})

// flow の契約（docs/design/prd-spec-split.md「スキルの一覧」の flow、「契約ファイルと照合の連鎖」）。旧 prd-spec の flow 台帳の移し先。
// 欄は閉じた object で、持てない欄は欄ごと消す（null は受けない: 欄が無いことが「消した」状態）。型・effect・obtain は文字列のままにして、
// 値の誤りは flow の検査（flow-core.mjs の符号）が指摘に変える。
const FLOW_SOURCE = obj({ input: str, decision: str, open: str }, ['input', 'decision', 'open'])
const FLOW_SOURCES = { anyOf: [FLOW_SOURCE, list(FLOW_SOURCE)] }
const FLOW_ELEMENT = obj({
  id: text, type: str, kind: str, label: str,
  next: list(text), source: FLOW_SOURCES,
  branches: list(obj({ value: str, next: str }, ['next'])),
  inputs: list(obj({ name: str, values: list(str), from: str, unknown: str }, ['unknown'])),
  cases: list(obj({ when: list(obj({ name: str, value: str })), else: bool, branch: str, source: FLOW_SOURCES }, ['else', 'source'])),
  constraints: list(text),
  obtain: str, effect: str,
  on_fail: obj({ as: str, source: FLOW_SOURCES }, ['source']),
  obtain_source: FLOW_SOURCES,
}, ['next', 'source', 'branches', 'inputs', 'cases', 'constraints', 'obtain', 'effect', 'on_fail', 'obtain_source'])
export const FLOW_SCHEMA = obj({
  schema: { type: 'int', enum: [1] },
  kinds: list(obj({ name: text, definition: text })),
  closure: text,
  elements: list(FLOW_ELEMENT),
  open: list(obj({ id: { type: 'string', pattern: /^O-F\d+$/ }, text, searched: str, targets: list(text), kind: { type: 'string', enum: ['invariant'] } }, ['targets', 'kind'])),
})
export const FLOW_STATUS_SCHEMA = statusSchema({
  flow_digest: orNull(text),
  decisions_digest: orNull(text),
  resolutions_digest: orNull(text),
  rewritten: list(text),
  restored: bool,
  notices: list(str),
  findings: int0,
  routes: list(obj({ code: text, route: { type: 'string', enum: ['framer_only', 'either', 'unknown'] }, ids: list(str) })),
  lint: int0,
  check_rework: int0,
  phase: { type: 'string', enum: ['draft', 'reflect', 'reframe', 'lint', 'done'] },
  // 回答を flow に写し終えた問いの裁定の ID（reframe の入力から外す。settle の契約を読んだ結果で、flow が書く）。
  reflected: list(str),
})

// settle の契約（docs/design/prd-spec-split.md「スキルの一覧」の settle、「項目の状態」）。旧 prd-spec の裁定の台帳（resolutions.json）・検証の記録（verifications.json）・
// 質問と周の状態の移し先。裁定の欄は閉じた object で、持てない欄は欄ごと消す。ruling ごとの must/never は settle-core.mjs の resolutionProblems が指摘にする。
export const SETTLE_RULINGS = Object.freeze(['answered_by', 'precedent', 'internal', 'measured', 'method', 'question', 'hold'])
export const SETTLE_FORMS = Object.freeze(['value', 'question', 'hold', 'conv'])
const SETTLE_EVIDENCE = list(obj({ file: text, line: { type: 'int', min: 1 }, quote: str }, ['line', 'quote']))
const SETTLE_RESOLUTION = obj({
  id: { type: 'string', pattern: /^RS-\d+$/ },
  about: obj({ open: text, element: text, decision: text, pair: list(text), finding: text }, ['open', 'element', 'decision', 'pair', 'finding']),
  ruling: { type: 'string', enum: [...SETTLE_RULINGS] },
  cycle: int0,
  value: str, why: str,
  evidence: SETTLE_EVIDENCE,
  supersedes: list(text),
  layer: str, targets: list(text), kind: { type: 'string', enum: ['invariant'] },
  question: obj({ header: text, text, searched: str }),
  options: list(obj({ label: text, description: str, flow_effect: str, decision_text: str, flow_refs: list(text) }, ['flow_effect', 'decision_text', 'flow_refs'])),
  answer: str,
  hold: obj({ rule: text, issue_draft: str, item_ids: list(text) }),
  upstream_revision: str,
}, ['value', 'why', 'evidence', 'supersedes', 'layer', 'targets', 'kind', 'question', 'options', 'answer', 'hold', 'upstream_revision'])
export const SETTLE_RESOLUTIONS_SCHEMA = obj({ schema: { type: 'int', enum: [1] }, resolutions: list(SETTLE_RESOLUTION), resolutions_digest: text })
export const SETTLE_STATUS_SCHEMA = statusSchema({
  limit: { type: 'int', min: 1 },
  run: text, // init ごとの印。束の ID に入れ、前の run の probe の答えを同じ ID で拾わないようにする
  rounds: int0,
  gates: int0,
  bundles: int0,
  phase: { type: 'string', enum: ['rule', 'verify', 'done'] },
  resolutions_digest: orNull(text),
  decisions_digest: orNull(text),
  bundle: orNull(obj({ id: text, resolutions_digest: text, decisions_digest: text, items: list(text), static_failed: list(text) })),
  // 項目: kind は resolution（裁定。id は RS-n）・decision（intake の既定・先例・不変条件。D-n）・element（flow の要素の出典）。
  // state は ruled（検証前）・verified・failed。fails は連続した不合格の回数（合格で 0）。form は今の種類、prev_kind は前の周の種類。
  items: list(obj({
    kind: { type: 'string', enum: ['resolution', 'decision', 'element'] },
    id: text,
    state: { type: 'string', enum: ['ruled', 'verified', 'failed'] },
    fails: int0,
    form: { type: 'string', enum: [...SETTLE_FORMS] },
    prev_kind: orNull({ type: 'string', enum: [...SETTLE_FORMS] }),
    reason: str,
    cycle: int0,
    digest: orNull(text),
  })),
  reflect: list(text),
  integrity: list(str),
})

// draft の契約（docs/design/prd-spec-split.md「スキルの一覧」の draft、「照合の連鎖」）。旧 prd-spec の checks/doc.json・checks/entry.json・
// diff-audited・stray・tree-digest と、writer の申告の取り込み（absorbWriter）の移し先。保存・INDEX の欄は S9 で足す。
export const DRAFT_STATUS_SCHEMA = statusSchema({
  work: text, // 作業ディレクトリ（repo の外。文書は <work>/docs/）
  phase: { type: 'string', enum: ['write', 'audit'] },
  runs: int0, // writer の波を書き終えた回数（設計の Draft の runs）
  waves: list(list(text)), // 依存の順の単位の波（TRIAGE の units から）
  wave: int0, // 次に流す波の番号
  done: list(text), // この周で書き終えた単位
  rework: list(obj({ unit: text, causes: list(str) })), // 差し戻された単位と原因の記述（retro の行き先の記述をそのまま）
  docs: list(obj({ key: text, fixed: bool, digest: orNull(text) })),
  entry_digest: orNull(text),
  open_tbd: list(text),
  new_tbd: list(text),
  settled_written: list(text),
  revised: list(text),
  checks: obj({ findings: int0, blocking: int0, degraded: int0, fixed_findings: int0, preexisting: int0, not_checked: int0, lint: int0 }),
  undeclared: list(obj({ doc: text, items: list(text) })),
  stray: list(text),
  tree_digest: orNull(text),
  audited_digest: orNull(text),
  resolutions_digest: orNull(text),
  integrity: list(str),
})

export const REGISTRY = Object.freeze([
  { kind: 'GOAL', dir: 'goal', file: 'goal.json', schema: GOAL_SCHEMA, status: false },
  { kind: 'GOAL_STATUS', dir: 'goal', file: 'status.json', schema: statusSchema({ verified_goal_version: text }, ['verified_goal_version']), status: true },
  { kind: 'LOOM_STATUS', dir: 'loom', file: 'status.json', schema: LOOM_STATUS_SCHEMA, status: true },
  ...Object.entries(STATUS_DIRS).map(([kind, dir]) => ({ kind, dir, file: 'status.json', schema: kind === 'DESIGN_STATUS' ? DESIGN_STATUS_SCHEMA : statusSchema({}), status: true })),
  { kind: 'TEST_STATUS', dir: 'test', file: 'status.json', schema: TEST_STATUS_SCHEMA, status: true },
  { kind: 'IMPLEMENT_STATUS', dir: 'implement', file: 'status.json', schema: IMPLEMENT_STATUS_SCHEMA, status: true },
  { kind: 'VERIFY_STATUS', dir: 'verify', file: 'status.json', schema: VERIFY_STATUS_SCHEMA, status: true },
  { kind: 'EXPERIMENT_RESULTS', dir: 'verify', file: 'experiments.json', schema: EXPERIMENT_RESULTS_SCHEMA, status: false },
  { kind: 'AUDIT_STATUS', dir: 'audit', file: /^status-[a-z0-9_-]+\.json$/, schema: AUDIT_STATUS_SCHEMA, status: true },
  { kind: 'AUDIT_PHASE', dir: 'audit', file: 'phase.json', schema: AUDIT_PHASE_SCHEMA, status: false },
  { kind: 'PROBE_QUERY', dir: 'audit', file: /^probe-query-[a-z0-9_-]+\.json$/, schema: PROBE_QUERY_SCHEMA, status: false },
  { kind: 'PROBE_ANSWER', dir: 'probe', file: /^answer-[a-z0-9_-]+\.json$/, schema: PROBE_ANSWER_SCHEMA, status: false },
  { kind: 'RETRO_QUERY', dir: 'retro', file: /^probe-query-[a-z0-9_-]+\.json$/, schema: PROBE_QUERY_SCHEMA, status: false },
  { kind: 'RETRO_ROUTES', dir: 'retro', file: 'routes.json', schema: RETRO_ROUTES_SCHEMA, status: false },
  { kind: 'DESIGN', dir: 'design', file: 'design.json', schema: DESIGN_SCHEMA, status: false, attached: true },
  { kind: 'ISSUE', dir: 'issue', file: 'issue.json', schema: ISSUE_SCHEMA, status: false },
  { kind: 'ISSUE_DRAFT', dir: 'issue', file: 'draft.json', schema: ISSUE_DRAFT_SCHEMA, status: false },
  { kind: 'TRIAGE', dir: 'triage', file: 'triage.json', schema: TRIAGE_SCHEMA, status: false },
  { kind: 'TRIAGE_DECISIONS', dir: 'triage', file: 'decisions.json', schema: TRIAGE_DECISIONS_SCHEMA, status: false },
  { kind: 'TRIAGE_STATUS', dir: 'triage', file: 'status.json', schema: TRIAGE_STATUS_SCHEMA, status: true },
  { kind: 'FLOW', dir: 'flow', file: 'flow.json', schema: FLOW_SCHEMA, status: false },
  { kind: 'FLOW_STATUS', dir: 'flow', file: 'status.json', schema: FLOW_STATUS_SCHEMA, status: true },
  { kind: 'SETTLE_RESOLUTIONS', dir: 'settle', file: 'resolutions.json', schema: SETTLE_RESOLUTIONS_SCHEMA, status: false },
  { kind: 'SETTLE_STATUS', dir: 'settle', file: 'status.json', schema: SETTLE_STATUS_SCHEMA, status: true },
  { kind: 'SETTLE_QUERY', dir: 'settle', file: /^probe-query-[a-z0-9_-]+\.json$/, schema: PROBE_QUERY_SCHEMA, status: false },
  { kind: 'DRAFT_STATUS', dir: 'draft', file: 'status.json', schema: DRAFT_STATUS_SCHEMA, status: true },
  { kind: 'LOOM_TODO', dir: 'loom', file: TODO_NAME, schema: LOOM_TODO_SCHEMA, status: false, nameOf: (d) => `todo-${d.run}.json`, sequence: TODO_NAME },
  { kind: 'LOOM_RUN', dir: 'loom', file: RUN_NAME, schema: LOOM_RUN_SCHEMA, status: false, nameOf: (d) => `run-${d.run}.json`, sequence: RUN_NAME },
  { kind: 'TEST_DESIGN', dir: 'test', file: 'test-design.json', schema: TEST_DESIGN_SCHEMA, status: false },
  // 書き手の種類と check の名前は、その検査を書き始める段が検査の設計と一緒に足す（足す名前が既存の check と重ならないことを board.test.mjs の F6 が照らす）。
  // checks が名前の型と FINDING_CHECKS の正本。
  ...[
    ['AUDIT_FINDINGS', 'audit', ['llm']],
    ['VERIFY_FINDINGS', 'verify', ['before', 'full', 'repro']],
    ['TEST_FINDINGS', 'test', ['cases', 'ids']],
    ['DESIGN_FINDINGS', 'design', ['units']],
  ].map(([kind, dir, checks]) => ({ kind, dir, file: findingsName(checks), schema: FINDINGS_SCHEMA, status: false, place: 'staged', nameOf: findingsFile, checks: Object.freeze(checks) })),
].map((e) => Object.freeze(e)))
export const KIND = Object.freeze(Object.fromEntries(REGISTRY.map((e) => [e.kind, e.kind])))
// 持ち主の平らな status の項（無ければ null）。段の記録を書いた書き手の status へ、呼び出しの id を書くときに引く。
export const statusEntryOf = (owner) => REGISTRY.find((e) => e.dir === owner && e.status && typeof e.file === 'string') || null

// 問いの契約の種類の一覧（references/api.md「pure」の probeQueryKinds）: PROBE_QUERY_SCHEMA を持つ登録簿の項の種類。probe が問いを読む口が、持ち主の名前を足さずにこの一覧を引く。
// 指摘の記録の書き手の種類ごとの check の名前（{ 種類: [check] }）。loom は写しを持たずにこれを読む。
export const FINDING_CHECKS = Object.freeze(Object.fromEntries(REGISTRY.filter((e) => e.schema === FINDINGS_SCHEMA).map((e) => [e.kind, e.checks])))
const PROBE_QUERY_KINDS = Object.freeze(REGISTRY.filter((e) => e.schema === PROBE_QUERY_SCHEMA).map((e) => e.kind))
export const probeQueryKinds = () => PROBE_QUERY_KINDS

const fileOk = (e, file) => (typeof e.file === 'string' ? e.file === file : typeof file === 'string' && e.file.test(file))
// 書く口の照合: (持ち主, file) の項を引き、無ければ拒む。
export function entryFor(owner, file) {
  const e = REGISTRY.find((x) => x.dir === owner && fileOk(x, file))
  if (!e) throw new LedgerError(`登録簿に (${owner}, ${file}) の契約ファイルが無い`)
  return e
}
const problemText = (ps) => ps.map((p) => `${p.path}: ${p.why}`)
// 種類のスキーマの照合の問題を文の配列で返し、投げない。書く口（checkContract）と、書く前に問題を指摘にしたい書き手が同じ照合を使う。
export const contractProblems = (kind, data) => problemText(check(entryOf(kind).schema, data))
export function checkContract(e, data, where) {
  const ps = contractProblems(e.kind, data)
  if (ps.length) throw new LedgerError(`${where} が ${e.kind} のスキーマに合わない（${ps.join(' / ')}）`, { problems: ps })
}
// 契約のファイルの本文。書く口と、契約の本文を引用の照合に使う読み手（audit の contract: の表記）が同じ直列化を使う。
export const contractText = (data) => JSON.stringify(data, null, 1)
// 書く口の本体（api.mjs の手がかりの writeContract と、calls.mjs の段の記録が使う）。S は store の操作。
export function writeContractIn(S, file, data) {
  const e = entryFor(S.owner, file)
  checkRel(file)
  placement(e, S.stage)
  checkContract(e, data, `契約ファイル ${file}`)
  checkName(e, file, data)
  if (e.sequence) checkSequence(e, file, S.outNames())
  if (e.attached) {
    const names = data.files.map((f) => f.name)
    if (new Set(names).size !== names.length) throw new LedgerError(`契約ファイル ${file} の files に同じ名前が重なる`)
    for (const f of data.files) S.checkAttached(f.name, f.hash)
  }
  S.writeOut(file, contractText(data))
}
// 種類の置き場（stateDir からの相対）を決める。書く口（手がかりの段）と読む口（stage の引数）の全てがここを通る。
export function placement(e, stage) {
  const st = checkStage(stage)
  if (e.place === 'staged' && st === undefined) throw new LedgerError(`${e.kind} は段の置き場だけの種類なので段が要る`)
  if (e.place !== 'staged' && st !== undefined) throw new LedgerError(`${e.kind} は平らな置き場の種類なので段を受けない: ${st}`)
  return outAreaRel(e.dir, st)
}
// 名前と中身の照合（nameOf を持つ種類）。問題の文か null。1 つの書き手の誤りが黒板の全ての導出を止めないよう、書く時にも照らす。
function nameProblem(e, file, data) {
  if (!e.nameOf) return null
  const want = e.nameOf(data)
  return file === want ? null : `ファイル名 ${file} が中身から決まる名前 ${want} と違う`
}
export function checkName(e, file, data) {
  const why = nameProblem(e, file, data)
  if (why) throw new LedgerError(`契約ファイル ${file}（${e.kind}）: ${why}`)
}
// 番号の照合（sequence を持つ種類）。names は同じ置き場の直下の名前。書けるのは今の最大の番号（書き直し）か次の番号（新しい run）だけ。
export function checkSequence(e, file, names) {
  const num = (f) => Number(e.sequence.exec(f)[1])
  const max = names.filter((f) => e.sequence.test(f)).reduce((m, f) => Math.max(m, num(f)), 0)
  const n = num(file)
  if (n !== max && n !== max + 1) throw new LedgerError(`${e.kind} の ${file} は書けない（書けるのは、今の番号の最大 ${max} の書き直しか、次の番号 ${max + 1} だけ）`)
}
function entryOf(kind) {
  const e = REGISTRY.find((x) => x.kind === kind)
  if (!e) throw new LedgerError(`KIND の定数でない: ${kind}`)
  return e
}

// 1 つの契約ファイルを読み、{ file, data } か { file, problems } を返す（無ければ null）。dir は placement の置き場。
function inspect(state, e, dir, file) {
  const f = path.join(state, dir, file)
  if (!existsSync(f)) return null
  let data
  try { data = JSON.parse(readFileSync(f, 'utf8')) } catch (err) { return { file, problems: [`JSON として読めない（${err.message}）`] } }
  const ps = check(e.schema, data)
  if (ps.length) return { file, problems: problemText(ps) }
  const why = nameProblem(e, file, data)
  return why ? { file, problems: [why] } : { file, data }
}
// 種類の置き場の全ての契約ファイルを、照合の結果つきで返す（人が読む CLI が 1 つの崩れで止めずに全体を見せるため）。
export function inspectKind(stateDir, kind, { stage } = {}) {
  const e = entryOf(kind)
  const dir = placement(e, stage)
  const state = realState(stateDir)
  if (typeof e.file === 'string') { const r = inspect(state, e, dir, e.file); return r ? [r] : [] }
  const abs = path.join(state, dir)
  if (!existsSync(abs)) return []
  return readdirSync(abs).filter((f) => e.file.test(f)).sort().map((f) => inspect(state, e, dir, f)).filter(Boolean)
}
const unwrapOne = (kind, r) => {
  if (r.problems) throw new LedgerError(`契約ファイル ${r.file}（${kind}）がスキーマに合わない（${r.problems.join(' / ')}）`, { problems: r.problems })
  return r.data
}
export function readContract(stateDir, kind, { file, stage } = {}) {
  const e = entryOf(kind)
  const dir = placement(e, stage)
  let name = e.file
  if (typeof e.file !== 'string') {
    if (file === undefined) throw new LedgerError(`${kind} は名前の型の種類なので file が要る`)
    if (!fileOk(e, file)) throw new LedgerError(`${kind} の名前の型に合わない file: ${file}`)
    name = file
  } else if (file !== undefined && file !== e.file) throw new LedgerError(`${kind} の file は ${e.file} だけ: ${file}`)
  const r = inspect(realState(stateDir), e, dir, name)
  return r ? unwrapOne(kind, r) : null
}
// 添付を持つ種類の持ち主の項（無ければ null）。
export const attachedEntry = (owner) => REGISTRY.find((e) => e.dir === owner && e.attached) || null
// 契約に挙がった添付を、中身の指紋を契約の hash と照らしてから返す（references/api.md「添付」）。
export function readAttached(stateDir, kind, name) {
  const e = entryOf(kind)
  if (!e.attached) throw new LedgerError(`${kind} は添付を持たない種類`)
  const n = attachedName(name)
  const data = readContract(stateDir, kind)
  if (!data) throw new LedgerError(`${kind} の契約が無いので添付を読まない: ${n}`)
  const item = data.files.find((f) => f.name === n)
  if (!item) throw new LedgerError(`${kind} の契約の files に挙がらない添付: ${n}`)
  const dir = outArea(realState(stateDir), e.dir)
  if (!dir) throw new LedgerError(`${kind} の置き場が無い`)
  const { path: f, buf } = readVerified(dir, n, item.hash)
  return { path: f, text: buf.toString('utf8') }
}
export function listContracts(stateDir, kind, { stage } = {}) {
  return inspectKind(stateDir, kind, { stage }).map((r) => ({ file: r.file, data: unwrapOne(kind, r) }))
}

// 全ての書き手・全ての段の指摘の記録を [{ stage, file, data }] で返す（書き手は載せない。INV-3(a)）。並びは段（STAGE_IDS の順）、
// run・entry・round・hand の数の昇順、check の文字列の順（ファイル名の文字列の順だと 10 以上で崩れるため）。
const FINDINGS_KINDS = Object.freeze(REGISTRY.filter((e) => e.schema === FINDINGS_SCHEMA).map((e) => e.kind))
export function readFindings(stateDir) {
  const out = []
  const seen = new Set()
  for (const kind of FINDINGS_KINDS) {
    for (const stage of STAGE_IDS) {
      for (const { file, data } of listContracts(stateDir, kind, { stage })) {
        if (seen.has(`${stage}/${file}`)) throw new LedgerError(`段 ${stage} の指摘の記録 ${file} が 2 つの書き手に在る`)
        seen.add(`${stage}/${file}`)
        out.push({ stage, file, data })
      }
    }
  }
  const order = (a, b) => STAGE_IDS.indexOf(a.stage) - STAGE_IDS.indexOf(b.stage)
    || a.data.run - b.data.run || a.data.entry - b.data.entry || a.data.round - b.data.round || a.data.hand - b.data.hand
    || (a.data.check < b.data.check ? -1 : a.data.check > b.data.check ? 1 : 0)
  return out.sort(order)
}

// 今の run の todo（番号が最大のもの。無ければ null）。番号が 1 から抜けなく続いていなければ拒む（名前と中身の違いは listContracts が拒む）。
export function readTodo(stateDir) {
  const e = entryOf(KIND.LOOM_TODO)
  const rows = listContracts(stateDir, KIND.LOOM_TODO).map((r) => ({ n: Number(e.sequence.exec(r.file)[1]), data: r.data })).sort((a, b) => a.n - b.n)
  if (!rows.length) return null
  const gap = rows.findIndex((r, i) => r.n !== i + 1)
  if (gap >= 0) throw new LedgerError(`todo の番号が 1 から抜けなく続いていない（${rows.map((r) => r.n).join('・')}）`)
  return rows[rows.length - 1].data
}
