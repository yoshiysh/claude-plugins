// playbook と段の data 正本、および形検査（docs/design/loom-playbook.md「共通の段」「goal・todo・playbook」「生成物と照らす先」）。
// ファイル I/O は持たない。LOOM_CHECKS 等の語彙は ledger の api.mjs から import して参照する（二重定義しない）。
import { CRITERION_KINDS, FINDING_SEVERITIES, LAYER_IDS, LOOM_CHECKS, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, VERIFY_CHECKS } from '../../ledger/scripts/api.mjs'

export const MAX_STAGE_ROUNDS = 2
// 欠陥の層を作る段の 1 つの手段で、同じ層から続けてよい並べ直しの数。
export const MAX_REORDERS_PER_MEANS = 2
export const HEAVY_SEVERITIES = Object.freeze(['block', 'high'])
const KNOWN_MACHINE_CHECKS = new Set([...LOOM_CHECKS, ...VERIFY_CHECKS])
const CRITERION_KIND_KEYS = new Set(Object.keys(CRITERION_KINDS))

// 段の表（data 正本）。段を進める driver はこの表だけを駆動し、段ごとの分岐を持たない。
export const STAGE_SPECS = Object.freeze({
  check: Object.freeze({
    id: 'check',
    artifact: STAGE_LAYERS.check,
    basis: Object.freeze([]),
    designer: null,
    generator: null,
    checks: Object.freeze({
      hand2: null,
      hand4: Object.freeze({ machine: Object.freeze([]), llm: 'audit' }),
    }),
    requiredForCriteria: Object.freeze([]),
    verifyOnly: true,
  }),
  analyze: Object.freeze({
    id: 'analyze',
    artifact: STAGE_LAYERS.analyze,
    basis: Object.freeze([]),
    designer: Object.freeze({ skills: Object.freeze(['locate']) }),
    generator: Object.freeze({ skills: Object.freeze(['verify']) }),
    checks: Object.freeze({
      // 手 2 は分析の設計（対象・観点・現物参照）、手 4 は既存の分析（動かした記録と証拠のファイル）を loom が計算して照らす。
      hand2: Object.freeze({ machine: Object.freeze(['analysis_design']), llm: 'audit' }),
      hand4: Object.freeze({ machine: Object.freeze(['analysis_evidence']), llm: 'audit', repro: true }),
    }),
    requiredForCriteria: Object.freeze([]),
    verifyOnly: false,
  }),
  prd: Object.freeze({
    id: 'prd',
    artifact: STAGE_LAYERS.prd,
    basis: Object.freeze(['goal']),
    designer: Object.freeze({ skills: Object.freeze(['triage', 'settle']) }),
    // seal: 段の合格の前に driver が draft の mark-audited を流し、監査した木だけを控える（I6）。木が書き終わりから変われば合格させない。
    generator: Object.freeze({ skill: 'draft', seal: 'mark-audited' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit' }),
      hand4: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit' }),
    }),
    requiredForCriteria: Object.freeze([]),
    verifyOnly: false,
  }),
  spec: Object.freeze({
    id: 'spec',
    artifact: STAGE_LAYERS.spec,
    basis: Object.freeze(['prd']),
    designer: Object.freeze({ skills: Object.freeze(['triage', 'flow', 'settle']) }),
    // seal: 段の合格の前に driver が draft の mark-audited を流し、監査した木だけを控える（I6）。木が書き終わりから変われば合格させない。
    generator: Object.freeze({ skill: 'draft', seal: 'mark-audited' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit' }),
      hand4: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit' }),
    }),
    requiredForCriteria: Object.freeze([]),
    verifyOnly: false,
  }),
  test: Object.freeze({
    id: 'test',
    artifact: STAGE_LAYERS.test,
    basis: Object.freeze(['spec']),
    designer: Object.freeze({ skill: 'test', mode: 'design' }),
    generator: Object.freeze({ skill: 'test', mode: 'generate' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['test_design']), llm: 'audit' }),
      hand4: Object.freeze({ machine: Object.freeze(['test_ownership', 'before']), llm: 'audit', repro: true }),
    }),
    requiredForCriteria: Object.freeze(['repro', 'numeric', 'invariant']),
    verifyOnly: false,
  }),
  impl: Object.freeze({
    id: 'impl',
    artifact: STAGE_LAYERS.impl,
    basis: Object.freeze(['spec', 'test']),
    designer: Object.freeze({ skill: 'design' }),
    generator: Object.freeze({ skill: 'implement' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['design_spec', 'design_trace']), llm: 'audit' }),
      hand4: Object.freeze({ machine: Object.freeze(['impl_ownership', 'impl_tests']), llm: 'audit', repro: true }),
    }),
    requiredForCriteria: Object.freeze(['repro', 'numeric', 'invariant']),
    verifyOnly: false,
  }),
})

// 実装の前にだけ意味を持つ検査。実装の在る対象を確かめる check には入れない。
export const PRE_GENERATION_CHECKS = Object.freeze(['before'])

// 検査ごとの、生成の手を持たない check で流すための前提（名前の判定は loom-cli.mjs の REVIEW_NEEDS）。前提が無い検査は [] と明示する。
export const CHECK_NEEDS = Object.freeze({
  case_coverage: Object.freeze(['cases']),
  test_ownership: Object.freeze(['test_design']),
  impl_ownership: Object.freeze(['design']),
  design_spec: Object.freeze(['design', 'spec_ids']),
  design_trace: Object.freeze(['design', 'trace']),
  analysis_evidence: Object.freeze(['analysis']),
  impl_tests: Object.freeze(['exec', 'argv']),
  repro: Object.freeze(['exec']),
})

// playbook の開いた一覧（data を足せば増える）。
export const PLAYBOOKS = Object.freeze([
  Object.freeze({ id: 'create', stages: Object.freeze(['prd', 'spec', 'test', 'impl']), when: '新しい機能を作る' }),
  Object.freeze({ id: 'fix', stages: Object.freeze(['analyze', 'prd', 'spec', 'test', 'impl']), when: '既存の対象を直す' }),
  Object.freeze({ id: 'review', stages: Object.freeze(['check']), when: '確かめるだけ' }),
])

export function validateStageSpecs(specs) {
  const p = []
  if (!specs || typeof specs !== 'object' || Array.isArray(specs)) return ['STAGE_SPECS が object でない']
  const keys = Object.keys(specs)
  for (const id of STAGE_IDS) if (!Object.hasOwn(specs, id)) p.push(`STAGE_SPECS に段 ${id} が無い`)
  for (const k of keys) if (!STAGE_IDS.includes(k)) p.push(`STAGE_SPECS に未知の段 ${k} がある`)
  for (const h of HEAVY_SEVERITIES) if (!FINDING_SEVERITIES.includes(h)) p.push(`HEAVY_SEVERITIES に未知の重さ ${h} がある`)
  for (const id of STAGE_IDS) {
    const s = specs[id]
    if (!s || typeof s !== 'object') continue
    if (s.id !== id) p.push(`STAGE_SPECS.${id}.id が鍵と一致しない: ${s.id}`)
    if (!Array.isArray(s.basis)) p.push(`STAGE_SPECS.${id}.basis が配列でない`)
    else for (const b of s.basis) if (!LAYER_IDS.includes(b)) p.push(`STAGE_SPECS.${id}.basis に未知の層: ${b}`)
    if (!Array.isArray(s.requiredForCriteria)) p.push(`STAGE_SPECS.${id}.requiredForCriteria が配列でない`)
    else for (const c of s.requiredForCriteria) if (!CRITERION_KIND_KEYS.has(c)) p.push(`STAGE_SPECS.${id}.requiredForCriteria に未知の基準の種類: ${c}`)
    if (!s.checks || typeof s.checks !== 'object') {
      p.push(`STAGE_SPECS.${id}.checks が object でない`)
      continue
    }
    for (const h of ['hand2', 'hand4']) {
      const ch = s.checks[h]
      if (ch === null) continue
      if (!ch || typeof ch !== 'object' || !Array.isArray(ch.machine)) {
        p.push(`STAGE_SPECS.${id}.checks.${h} の形が不正`)
        continue
      }
      for (const m of ch.machine) {
        if (!KNOWN_MACHINE_CHECKS.has(m)) p.push(`STAGE_SPECS.${id}.checks.${h}.machine に未知の検査: ${m}`)
      }
      // 再現は生成物を動かす手 4 だけが持つ（手 2 の対象は段の設計で、動かせる物が無い）。
      if (Object.hasOwn(ch, 'repro') && typeof ch.repro !== 'boolean') p.push(`STAGE_SPECS.${id}.checks.${h}.repro が真偽値でない`)
      if (h === 'hand2' && ch.repro === true) p.push(`STAGE_SPECS.${id}.checks.hand2 は repro を持てない`)
      // 再現は LLM の検査が書いた follow-up の記録を読むので、LLM の検査の無い手には置けない。
      if (ch.repro === true && !ch.llm) p.push(`STAGE_SPECS.${id}.checks.${h} は llm の無い手に repro を持てない`)
    }
  }
  return p
}

export function validatePlaybooks(playbooks, specs = STAGE_SPECS) {
  const p = []
  if (!Array.isArray(playbooks) || !playbooks.length) return ['PLAYBOOKS が空でない配列でない']
  const seenIds = new Set()
  playbooks.forEach((pb, i) => {
    if (!pb || typeof pb !== 'object' || Array.isArray(pb)) { p.push(`PLAYBOOKS[${i}] が object でない`); return }
    if (typeof pb.id !== 'string' || !pb.id.trim()) p.push(`PLAYBOOKS[${i}].id が空でない文字列でない`)
    else if (seenIds.has(pb.id)) p.push(`PLAYBOOKS の id が重複している: ${pb.id}`)
    else seenIds.add(pb.id)
    if (typeof pb.when !== 'string' || !pb.when.trim()) p.push(`PLAYBOOKS[${i}].when が空でない文字列でない`)
    if (!Array.isArray(pb.stages) || !pb.stages.length) { p.push(`PLAYBOOKS[${i}].stages が空でない配列でない`); return }
    const seenStages = new Set()
    let prevRank = -1
    for (const st of pb.stages) {
      if (typeof st !== 'string' || !Object.hasOwn(specs, st)) {
        p.push(`PLAYBOOKS(${pb.id}).stages に段の表に無い段がある: ${st}`)
        continue
      }
      if (seenStages.has(st)) p.push(`PLAYBOOKS(${pb.id}).stages に重複した段がある: ${st}`)
      seenStages.add(st)
      if (st !== 'check') {
        const r = STAGE_RANK[st]
        if (r <= prevRank) p.push(`PLAYBOOKS(${pb.id}).stages の並びが STAGE_RANK の厳密昇順でない: ${st}`)
        prevRank = r
      }
    }
  })
  return p
}

export const playbookById = (id, playbooks = PLAYBOOKS) => (Array.isArray(playbooks) ? playbooks.find((p) => p && p.id === id) || null : null)

// goal.criteria の基準の種類から、外せない必須段と根拠の基準一覧を段の data から導く。
export function requiredStagesForGoal(goal, stageSpecs = STAGE_SPECS) {
  const criteria = Array.isArray(goal && goal.criteria) ? goal.criteria : []
  const byStage = new Map()
  for (const c of criteria) {
    if (!c || typeof c.kind !== 'string') continue
    for (const spec of Object.values(stageSpecs)) {
      if (Array.isArray(spec.requiredForCriteria) && spec.requiredForCriteria.includes(c.kind)) {
        if (!byStage.has(spec.id)) byStage.set(spec.id, [])
        byStage.get(spec.id).push({ id: c.id, kind: c.kind })
      }
    }
  }
  return byStage
}

// モジュール読み込み時に正本 data の形を検査し、不整合を即座に検出する。
const _specProblems = validateStageSpecs(STAGE_SPECS)
if (_specProblems.length) throw new Error(`STAGE_SPECS の形が不正: ${_specProblems.join(' / ')}`)
const _pbProblems = validatePlaybooks(PLAYBOOKS, STAGE_SPECS)
if (_pbProblems.length) throw new Error(`PLAYBOOKS の形が不正: ${_pbProblems.join(' / ')}`)
