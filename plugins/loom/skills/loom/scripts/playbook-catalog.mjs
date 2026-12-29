#!/usr/bin/env node
// playbook の段と手の読み取り専用の目録。段・照らす先・検査・担うスキル・流し直す版・probe の打ち切りの理由の値などは、段の data（playbooks.mjs）と next の決め方（stage-driver.mjs）から導く。
// 役割の名前・手の並び・成果の層と証拠の書き手の割り当て・probe の手・最後の段から reorder_limit を除く規則・独立性の要求などは、この目録が直接書く。
// 状態を読まず書かず、手を流さない。次の手を決めるのは decidePlaybook（loom next）だけで、この目録は記述にとどまる。
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CRITERION_KINDS, LAYER_IDS, LAYER_STAGE, STAGE_LAYERS } from '../../ledger/scripts/api.mjs'
import { CHECK_NEEDS, HAND1_DESIGN_PATHS, PLAYBOOKS, PRE_GENERATION_CHECKS, REVIEW_CHECKS, STAGE_SPECS, playbookById } from './playbooks.mjs'
import { deriveCheckSpec } from './review-target.mjs'
import {
  CHECK_VERSION_KEYS, MAKER_VERSION_KEYS, PROBE_CUT, checkHandsOf, checkSkills, expandTodo, makerSkills, parseSkip, stageSpecsFor,
} from './stage-driver.mjs'

export const CATALOG_SCHEMA = 1
const ROLES = Object.freeze({ 1: 'design', 2: 'design_review', 3: 'generate', 4: 'verify' })
const AUTHORITY = Object.freeze({
  role: 'descriptive',
  decider: 'stage-driver.mjs decidePlaybook（loom next）',
  orchestrates: false,
  note: '手の順・流し直し・周の終わりは next が状態から決める。この目録は経路を変えず、手を流さない。',
})

const designContractsOf = (spec) => spec.designContracts ? [...spec.designContracts] : Object.hasOwn(HAND1_DESIGN_PATHS, spec.id) ? [HAND1_DESIGN_PATHS[spec.id]] : []

// 並べ直しの上限で打ち切られるのは、後ろの段の指摘で戻される段だけ。外した後ろの段も指摘の持ち主になれば戻るので、外したかによらず並びで最後の段だけを除く。
const probeCutsOf = (pb, stage) => Object.values(PROBE_CUT).filter((cut) => cut !== PROBE_CUT.reorderLimit || stage !== pb.stages.at(-1))

const ref = (h) => `${h.hand}:${h.subkind}`

// 検査の手が確かめるのに要る証拠。test と impl の手だけを、検査が実際に読むものから導く（他の段は null）。
// spec は仕様と手の対象だけ、test_design はテストの設計の契約かテストのファイル、test_run はテストを流した結果が要る。
const EVIDENCE_STAGES = Object.freeze(['test', 'impl'])
const RUN_CHECKS = Object.freeze([...PRE_GENERATION_CHECKS, ...Object.keys(REVIEW_CHECKS), 'repro'])
// omitted は expandTodo が照らす先から外した層（omitted_basis）。外した層は黒板に無いので、要る証拠に数えない。
function requiresOf(spec, c, omitted) {
  if (!EVIDENCE_STAGES.includes(spec.id)) return null
  // goal_coverage は同じ手 4 の LLM の判定の記録を読むので、その LLM と同じ証拠が要る。
  if (c.check === 'goal_coverage') return requiresOf(spec, checkHandsOf(spec).find((x) => x.hand === c.hand && x.method === 'llm'), omitted)
  // 観点を持つ手 4 の LLM は、段の before の記録を参照に読む（loom-cli.mjs の contextFilesOf）。
  const lenses = spec.checks[`hand${c.hand}`]?.lenses ?? []
  if (c.method === 'llm' ? c.hand === 4 && lenses.length > 0 : RUN_CHECKS.includes(c.check)) return 'test_run'
  // 照らす先に test を持つ段の手 4 は、生成の後のテストのファイルに照らす。
  if ((CHECK_NEEDS[c.check] ?? []).includes('test_design') || (c.hand === 4 && spec.basis.includes('test') && !omitted.includes('test'))) return 'test_design'
  return 'spec'
}

// 段の手を decidePlaybook が返す順に並べる。設計の層（design）は手 1 が、残りの成果の層は手 3 が書く。検査の手は指摘の記録だけを書く。
function stageHands(spec, omitted) {
  const artifact = STAGE_LAYERS[spec.id] ?? []
  const makers = [...makerSkills(spec.designer), ...makerSkills(spec.generator)]
  const maker = (hand, m, subkind) => ({
    hand, role: ROLES[hand], subkind, method: 'maker', skills: makerSkills(m), ...(m && m.mode ? { mode: m.mode } : {}),
    requires: null, rerunOn: [...MAKER_VERSION_KEYS], independence: null,
    writes: hand === 1
      ? { target: artifact.filter((l) => l === 'design'), designContracts: designContractsOf(spec), evidence: null }
      : { target: artifact.filter((l) => l !== 'design'), designContracts: [], evidence: null },
  })
  const check = (c) => {
    const skills = checkSkills(c)
    const needs = spec.verifyOnly && c.check ? { needs: [...(CHECK_NEEDS[c.check] ?? [])] } : {}
    return { ...needs,
      hand: c.hand, role: ROLES[c.hand], subkind: c.subkind, method: c.method, check: c.check, skills, requires: requiresOf(spec, c, omitted),
      closesRound: c.closesRound, rerunOn: [...CHECK_VERSION_KEYS], rerunOnRecordProblem: true,
      independence: { separateContext: c.method === 'llm' ? true : null, sharesSkillWithMaker: skills.some((s) => makers.includes(s)) },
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

function stageEntry(spec, probeCuts, omitted, extra) {
  const seal = spec.generator && spec.generator.seal
  return {
    stage: spec.id,
    verifyOnly: Boolean(spec.verifyOnly),
    artifact: [...(STAGE_LAYERS[spec.id] ?? [])],
    basis: [...spec.basis],
    optionalBasis: [...(spec.optionalBasis ?? [])],
    requiredForCriteria: [...(spec.requiredForCriteria ?? [])],
    hands: stageHands(spec, omitted),
    // 周の終わりに手段を打ち切るときだけ next が返す手。確かめるだけの段は 1 周で終えるので返さない。
    conditionalHands: spec.verifyOnly ? [] : [{
      hand: 'probe', subkind: 'probe', method: 'maker', skills: ['probe'], when: probeCuts,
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

function playbookEntry(pb, specs, { todo = null, omitted_basis: omitted = [] } = {}) {
  return {
    id: pb.id,
    stages: pb.stages.map((stage) => {
      const item = todo && todo.items.find((i) => i.stage === stage)
      const extra = {
        ...(item ? { state: item.state, ...(item.reason ? { reason: item.reason } : {}) } : {}),
        ...(specs[stage].verifyOnly ? { hand4DerivedByLayer: checkByLayer(specs) } : {}),
      }
      return stageEntry(specs[stage], probeCutsOf(pb, stage), omitted, extra)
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
  const unknownHave = have.filter((l) => !LAYER_IDS.includes(l))
  if (unknownHave.length) return fail('bad_argument', [`黒板に在る層として未知: ${unknownHave.join('・')}`])
  const skipped = skips.map((s) => s.stage)
  const foreign = skipped.filter((s) => !pb.stages.includes(s))
  if (foreign.length) return fail('stage_not_in_playbook', [`playbook ${playbook} に無い段は外せない: ${foreign.join('・')}（${pb.stages.join('・')}）`])
  const repeated = [...new Set(skipped.filter((s, i) => skipped.indexOf(s) !== i))]
  if (repeated.length) return fail('bad_argument', [`外す段の指定が重複している: ${repeated.join('・')}`])
  const unreasoned = skips.filter((s) => !s.reason?.trim()).map((s) => s.stage)
  if (unreasoned.length) return fail('bad_argument', [`外す段の理由が空: ${unreasoned.join('・')}`])
  const ex = expandTodo({ playbookId: playbook, goal: { criteria: criteria.map((kind, i) => ({ id: `c${i + 1}`, kind })) }, skips, existingArtifacts: have })
  if (!ex.ok) return fail('missing_prerequisite', ex.problems)
  let specs = stageSpecsFor(ex.todo)
  if (layers) specs = { ...specs, check: deriveCheckSpec({ layers, stageSpecs: STAGE_SPECS, lacking: () => null }).spec }
  const entry = playbookEntry(pb, specs, ex)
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
      const skip = parseSkip(v)
      if (!skip) return { error: `--skip は <stage>:<reason>: ${v}` }
      o.skips.push(skip)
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

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const r = main(process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(r.output, null, 1)}\n`)
  process.exitCode = r.code
}
