#!/usr/bin/env node
// playbook の段と手の読み取り専用の目録。段の data（playbooks.mjs）と next の決め方（stage-driver.mjs）から導き、値を写さない。
// 状態を読まず書かず、手を流さない。次の手を決めるのは decidePlaybook（loom next）だけで、この目録は記述にとどまる。
import { CRITERION_KINDS, LAYER_IDS, LAYER_STAGE, STAGE_LAYERS } from '../../ledger/scripts/api.mjs'
import { CHECK_NEEDS, HAND1_DESIGN_PATHS, PLAYBOOKS, STAGE_SPECS, playbookById } from './playbooks.mjs'
import { deriveCheckSpec } from './review-target.mjs'
import {
  CHECK_VERSION_KEYS, MAKER_VERSION_KEYS, checkHandsOf, checkSkills, expandTodo, makerSkills, stageSpecsFor,
} from './stage-driver.mjs'

export const CATALOG_SCHEMA = 1
const ROLES = Object.freeze({ 1: 'design', 2: 'design_review', 3: 'generate', 4: 'verify' })
const PROBE_CUTS = Object.freeze(['round_limit', 'same_state', 'reorder_limit'])
const AUTHORITY = Object.freeze({
  role: 'descriptive',
  decider: 'stage-driver.mjs decidePlaybook（loom next）',
  orchestrates: false,
  note: '手の順・流し直し・周の終わりは next が状態から決める。この目録は経路を変えず、手を流さない。',
})

const designContractsOf = (spec) => spec.designContracts ? [...spec.designContracts] : Object.hasOwn(HAND1_DESIGN_PATHS, spec.id) ? [HAND1_DESIGN_PATHS[spec.id]] : []

const ref = (h) => `${h.hand}:${h.subkind}`

// 段の手を decidePlaybook が返す順に並べる。設計の層（design）は手 1 が、残りの成果の層は手 3 が書く。検査の手は指摘の記録だけを書く。
function stageHands(spec) {
  const artifact = STAGE_LAYERS[spec.id] ?? []
  const makers = [...makerSkills(spec.designer), ...makerSkills(spec.generator)]
  const maker = (hand, m, subkind) => ({
    hand, role: ROLES[hand], subkind, method: 'maker', skills: makerSkills(m), ...(m && m.mode ? { mode: m.mode } : {}),
    rerunOn: [...MAKER_VERSION_KEYS], independence: null,
    writes: hand === 1
      ? { target: artifact.filter((l) => l === 'design'), designContracts: designContractsOf(spec), evidence: null }
      : { target: artifact.filter((l) => l !== 'design'), designContracts: [], evidence: null },
  })
  const check = (c) => {
    const skills = checkSkills(c)
    const needs = spec.verifyOnly && c.check ? { needs: [...(CHECK_NEEDS[c.check] ?? [])] } : {}
    return { ...needs,
      hand: c.hand, role: ROLES[c.hand], subkind: c.subkind, method: c.method, check: c.check, skills,
      closesRound: c.closesRound, rerunOn: [...CHECK_VERSION_KEYS], rerunOnRecordProblem: true,
      independence: { separateContext: true, sharesSkillWithMaker: skills.some((s) => makers.includes(s)) },
      writes: { target: [], designContracts: [], evidence: 'findings' },
      ...(c.check === 'goal_coverage' ? { conditional: 'last_unskipped_stage' } : {}),
    }
  }
  const checks = checkHandsOf(spec)
  const ordered = spec.verifyOnly
    ? checks.map(check)
    : [maker(1, spec.designer, 'design'), ...checks.filter((c) => c.hand === 2).map(check), maker(3, spec.generator, 'generate'), ...checks.filter((c) => c.hand === 4).map(check)]
  return ordered.map((h, i) => ({ ...h, after: i ? ref(ordered[i - 1]) : null }))
}

function stageEntry(spec, extra = {}) {
  const seal = spec.generator && spec.generator.seal
  return {
    stage: spec.id,
    verifyOnly: Boolean(spec.verifyOnly),
    artifact: [...(STAGE_LAYERS[spec.id] ?? [])],
    basis: [...spec.basis],
    optionalBasis: [...(spec.optionalBasis ?? [])],
    requiredForCriteria: [...(spec.requiredForCriteria ?? [])],
    hands: stageHands(spec),
    // 周の終わりに手段を打ち切るときだけ next が返す手。確かめるだけの段は 1 周で終えるので返さない。
    conditionalHands: spec.verifyOnly ? [] : [{
      hand: 'probe', subkind: 'probe', method: 'maker', skills: ['probe'], when: [...PROBE_CUTS],
      independence: null, writes: { target: [], designContracts: [], evidence: 'settle_refs' },
    }],
    onPass: seal ? [{ effect: 'seal', mode: seal, by: 'loom-cli', skill: spec.generator.skill }] : [],
    ...extra,
  }
}

// 対象の層ごとに check の手 4 へ足される検査（review-target.mjs の deriveCheckSpec）。環境で流せない検査（lacking）は見ない。
function checkByLayer(stageSpecs) {
  return LAYER_IDS.filter((l) => LAYER_STAGE[l]).map((layer) => {
    const { checks } = deriveCheckSpec({ layers: [layer], stageSpecs, lacking: () => null })
    return { layer, checks: checks.map((c) => ({ check: c.check, origins: c.origins, needs: [...(CHECK_NEEDS[c.check] ?? [])] })) }
  })
}

function playbookEntry(pb, specs, todo = null) {
  return {
    id: pb.id,
    stages: pb.stages.map((stage) => {
      const item = todo && todo.items.find((i) => i.stage === stage)
      const extra = {
        ...(item ? { state: item.state, ...(item.reason ? { reason: item.reason } : {}) } : {}),
        ...(specs[stage].verifyOnly ? { hand4DerivedByLayer: checkByLayer(STAGE_SPECS) } : {}),
      }
      return stageEntry(specs[stage], extra)
    }),
  }
}

const allPending = (pb) => ({ schema: 1, playbook: pb.id, run: 1, items: pb.stages.map((stage) => ({ stage, state: 'pending' })), reorders: [] })

export function buildCatalog({ playbooks = PLAYBOOKS, stageSpecs = STAGE_SPECS } = {}) {
  return {
    schema: CATALOG_SCHEMA,
    authority: { ...AUTHORITY },
    roles: { ...ROLES },
    playbooks: playbooks.map((pb) => playbookEntry(pb, stageSpecsFor(allPending(pb), stageSpecs))),
  }
}

// 一つの playbook の段と手。黒板に在る層（have）と外す段（skips）を expandTodo に渡し、照らす先の欠けは expandTodo の判定で断る。
export function lookup({ schema, playbook, stage = null, hand = null, have = [], skips = [], layers = null, criteria = [] }) {
  const fail = (code, reasons) => ({ ok: false, code, reasons })
  if (schema !== CATALOG_SCHEMA) return fail('unknown_schema', [`目録の版は ${CATALOG_SCHEMA}（指定: ${schema ?? '無し'}）`])
  const pb = playbookById(playbook)
  if (!pb) return fail('unknown_playbook', [`未知の playbook: ${playbook}`])
  if (stage !== null && !pb.stages.includes(stage)) return fail('stage_not_in_playbook', [`playbook ${playbook} に段 ${stage} は無い（${pb.stages.join('・')}）`])
  if (hand !== null && stage === null) return fail('bad_argument', ['手（hand）には段（stage）が要る'])
  if (layers && !pb.stages.every((s) => STAGE_SPECS[s].verifyOnly)) return fail('bad_argument', [`対象の層は確かめるだけの playbook にだけ渡せる（${playbook}）`])
  const unknownKinds = criteria.filter((k) => !Object.hasOwn(CRITERION_KINDS, k))
  if (unknownKinds.length) return fail('bad_argument', [`未知の基準の種類: ${unknownKinds.join('・')}`])
  const unknownLayers = (layers ?? []).filter((l) => !LAYER_IDS.includes(l) || !LAYER_STAGE[l])
  if (unknownLayers.length) return fail('bad_argument', [`対象の層として未知: ${unknownLayers.join('・')}`])
  const ex = expandTodo({ playbookId: playbook, goal: { criteria: criteria.map((kind, i) => ({ id: `c${i + 1}`, kind })) }, skips, existingArtifacts: have })
  if (!ex.ok) return fail('missing_prerequisite', ex.problems)
  let specs = stageSpecsFor(ex.todo)
  if (layers) specs = { ...specs, check: deriveCheckSpec({ layers, stageSpecs: STAGE_SPECS, lacking: () => null }).spec }
  const entry = playbookEntry(pb, specs, ex.todo)
  let stages = stage === null ? entry.stages : entry.stages.filter((s) => s.stage === stage)
  if (hand !== null) {
    const s = stages[0]
    const hs = [...s.hands, ...s.conditionalHands].filter((h) => String(h.hand) === String(hand))
    if (!hs.length) return fail('undefined_hand', [`段 ${s.stage} に手 ${hand} は無い（${[...new Set([...s.hands, ...s.conditionalHands].map((h) => h.hand))].join('・')}）`])
    stages = [{ ...s, hands: hs.filter((h) => h.hand !== 'probe'), conditionalHands: hs.filter((h) => h.hand === 'probe') }]
  }
  return { ok: true, schema: CATALOG_SCHEMA, authority: { ...AUTHORITY }, playbook, skipped: ex.skipped, omittedBasis: ex.omitted_basis, stages }
}

const USAGE = 'usage: playbook-catalog.mjs list | lookup --schema <n> --playbook <id> [--stage <id> [--hand <1-4|probe>]] [--have <layer>]... [--skip <stage>:<reason>]... [--layer <layer>]... [--criterion <kind>]...'

function parseLookup(argv) {
  const o = { have: [], skips: [], layers: null, criteria: [] }
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, v] = [argv[i], argv[i + 1]]
    if (v === undefined || v.startsWith('--')) return { error: `${flag} に値が無い` }
    if (flag === '--schema') o.schema = /^\d+$/.test(v) ? Number(v) : v
    else if (flag === '--playbook') o.playbook = v
    else if (flag === '--stage') o.stage = v
    else if (flag === '--hand') o.hand = v
    else if (flag === '--have') o.have.push(v)
    else if (flag === '--criterion') o.criteria.push(v)
    else if (flag === '--layer') (o.layers ??= []).push(v)
    else if (flag === '--skip') {
      const at = v.indexOf(':')
      if (at < 1) return { error: `--skip は <stage>:<reason>: ${v}` }
      o.skips.push({ stage: v.slice(0, at), reason: v.slice(at + 1) })
    } else return { error: `未知の引数: ${flag}` }
  }
  if (o.playbook === undefined) return { error: '--playbook が無い' }
  if (o.hand !== undefined && o.stage === undefined) return { error: '--hand には --stage が要る' }
  return { args: o }
}

export function main(argv) {
  const [cmd, ...rest] = argv
  if (cmd === 'list' && rest.length === 0) return { code: 0, output: buildCatalog() }
  if (cmd === 'lookup') {
    const p = parseLookup(rest)
    if (p.error) return { code: 2, output: { ok: false, code: 'bad_argument', reasons: [p.error], usage: USAGE } }
    const r = lookup(p.args)
    return { code: r.ok ? 0 : r.code === 'bad_argument' ? 2 : 1, output: r }
  }
  return { code: 2, output: { ok: false, code: 'bad_argument', reasons: [`未知のコマンド: ${argv.join(' ') || '無し'}`], usage: USAGE } }
}

if (import.meta.main) {
  const r = main(process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
