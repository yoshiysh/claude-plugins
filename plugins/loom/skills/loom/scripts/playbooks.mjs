// playbook と段の data 正本、および形検査（docs/design/loom-playbook.md「共通の段」「goal・todo・playbook」「生成物と照らす先」）。
// ファイル I/O は持たない。LOOM_CHECKS 等の語彙は ledger の api.mjs から import して参照する（二重定義しない）。
import { CRITERION_KINDS, FINDING_SEVERITIES, LAYER_IDS, LOOM_CHECKS, STAGE_IDS, STAGE_LAYERS, STAGE_RANK, VERIFY_CHECKS } from '../../ledger/scripts/api.mjs'

export const MAX_STAGE_ROUNDS = 2
// 欠陥の層を作る段の 1 つの手段で、同じ層から続けてよい並べ直しの数。
export const MAX_REORDERS_PER_MEANS = 2
export const HEAVY_SEVERITIES = Object.freeze(['block', 'high'])
const KNOWN_MACHINE_CHECKS = new Set([...LOOM_CHECKS, ...VERIFY_CHECKS])
const CRITERION_KIND_KEYS = new Set(Object.keys(CRITERION_KINDS))

// 手の audit に渡す観点（--lenses の束。references/design.md「audit の観点と参照」）。充足は audit の計画役の観点が見るので、機械検査が見ない所だけを置く。
// 文書を対象にする手は、観点の写しを持たず docLenses: true で audit の doc-lenses.json を指す。
const lens = (id, name, procedure) => Object.freeze({ id, name, procedure })
const CASE_DERIVATION = lens('case-derivation', 'テストのケースの導出',
  '設計のケースを見る前に、仕様から必要な分割・境界・組み合わせ・ケースを自分で導き、設計と比べて欠けを探す。次も見る。'
  + '分け方（partitions）の宣言が無い範囲。range の値・type・片端の null と仕様の食い違い。「1 件」のように数値でない値にして range を外した分け方。範囲を裏付けない quote。'
  + '根拠の無い before。condition が含まない値を挙げた covers。補助（test_uses）に回したテスト。性質や表が向くのに 1 例だけのケース。')
const MODEL_FIT = lens('model-fit', '形式検証のモデルと仕様の一致',
  '参照に fm-run の証拠（inventory・mapping・モデル）があれば、形式化しない理由の妥当性、モデルと仕様のずれ、モデルに入っていない要求を調べる。'
  + '無ければ、印（[状態遷移]・[組み合わせ]・[不変条件]）の無い仕様の ID に、状態遷移・組み合わせ・不変条件が残っていないかを見る。'
  + '不変条件は、出来事の順序か同時の操作で破れうるものだけを指摘し、1 つの操作の入力と結果だけで確かめられるものは指摘しない。')
const BOUNDARY_FIT = lens('boundary-fit', '依存と分離の宣言',
  '設計の「依存と分離」の宣言が、実際の分離に合うかを見る。機械は JS/TS の import だけを照らすので、次を自分で確かめる。'
  + '判定・状態の遷移を持つのに pure に挙がっていないか、I/O と 1 つの単位に混ざっている単位。pure が空のとき、その理由が事実に合うか。'
  + 'pure の単位が、時計・乱数・環境変数・通信・global を引数で受けずに読む設計になっていないか。持ち主が 2 つ以上ある共有の状態。')
const TEST_ORACLE = lens('test-oracle', 'テストが欠陥を見逃さないか',
  '参照に before の記録（実装の前に流した結果の、落ちたケースの行）があれば、その行ごとに、落ちた理由（message）がそのケースの意図したものかを確かめる。'
  + '変える振る舞いがまだ無いことを理由に落ちたのでなく、起動・読み込み・準備・テストの誤り・無関係な例外で落ちたケースは指摘にする（機械はこれを見ていない）。'
  + '記録の有無によらず、仕様と、参照にあれば設計のケースを、テストコードと直接比べ、期待値・観測点・assertion・mock が欠陥を見逃さないかを見る。'
  + 'ID だけを名前に付けて別のことを確かめるテスト、設計の範囲・実行数・seed を使わない性質ベースのテスト、落ちたとき seed と反例を出さないものも見る。'
  + '参照にテストの設計があれば、次も見る。今の設計（単位の文書、partitions の範囲と quote、cases）と期待が食い違うテストが、ケースに同じ条件が無いものも含めて、固定でないファイルに残っていないか（設計が触れていない振る舞いのテストは数えない）。'
  + 'ケースの covers の値ごとにテストの行が足りているか（covers だけを変えても ID は変わらず、前のテストが数えられる）。')

// prd・spec の手 1 が作る契約（stateDir からの相対 path）。この data を持つ段は、手 2 の対象をこれだけにし、手 1 をこの手で作った契約でだけ確定する。
const DOC_CONTRACTS = Object.freeze(['out/triage/triage.json', 'out/triage/decisions.json', 'out/settle/resolutions.json'])

// 段の data が designContracts を持たない test・analyze・impl の段で、手 1 が書く設計の契約（黒板からの相対 path）。loom-cli と目録が共有する。
export const HAND1_DESIGN_PATHS = Object.freeze({ test: 'out/test/design.json', analyze: 'out/analyze/design.json', impl: 'out/design/design.json' })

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
      // lenses は対象の層を作る手から deriveCheckSpec が導く。対象に無ければ、空の束で前の review の観点を消す。
      hand4: Object.freeze({ machine: Object.freeze([]), llm: 'audit', lenses: Object.freeze([]) }),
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
    designContracts: DOC_CONTRACTS,
    // seal: 段の合格の前に driver が draft の mark-audited を流し、監査した木だけを控える（I6）。木が書き終わりから変われば合格させない。
    generator: Object.freeze({ skill: 'draft', seal: 'mark-audited' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit', lenses: Object.freeze([]) }),
      hand4: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit', docLenses: true }),
    }),
    requiredForCriteria: Object.freeze([]),
    verifyOnly: false,
  }),
  spec: Object.freeze({
    id: 'spec',
    artifact: STAGE_LAYERS.spec,
    basis: Object.freeze(['prd']),
    designer: Object.freeze({ skills: Object.freeze(['triage', 'flow', 'settle']) }),
    designContracts: Object.freeze([...DOC_CONTRACTS, 'out/flow/flow.json']),
    // seal: 段の合格の前に driver が draft の mark-audited を流し、監査した木だけを控える（I6）。木が書き終わりから変われば合格させない。
    generator: Object.freeze({ skill: 'draft', seal: 'mark-audited' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit', lenses: Object.freeze([]) }),
      hand4: Object.freeze({ machine: Object.freeze(['case_coverage']), llm: 'audit', docLenses: true }),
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
      // trace: design_trace が照らす設計の契約と、指摘の層。
      hand2: Object.freeze({ machine: Object.freeze(['test_design', 'design_trace']), llm: 'audit', trace: Object.freeze({ contract: 'TEST_DESIGN', layer: 'test' }), lenses: Object.freeze([CASE_DERIVATION, MODEL_FIT]) }),
      hand4: Object.freeze({ machine: Object.freeze(['test_ownership', 'before']), llm: 'audit', repro: true, lenses: Object.freeze([TEST_ORACLE]) }),
    }),
    requiredForCriteria: Object.freeze(['repro', 'numeric', 'invariant']),
    verifyOnly: false,
  }),
  impl: Object.freeze({
    id: 'impl',
    artifact: STAGE_LAYERS.impl,
    basis: Object.freeze(['spec', 'test']),
    // その層を作る段を外したら無くてよい照らす先（文書だけの依頼）。
    optionalBasis: Object.freeze(['test']),
    designer: Object.freeze({ skill: 'design' }),
    generator: Object.freeze({ skill: 'implement' }),
    checks: Object.freeze({
      hand2: Object.freeze({ machine: Object.freeze(['design_spec', 'design_trace']), llm: 'audit', trace: Object.freeze({ contract: 'DESIGN', layer: 'design' }), lenses: Object.freeze([MODEL_FIT, BOUNDARY_FIT]) }),
      // 空の束を明示する（audit の reframe は --lenses を省くと前の手の観点を保つ。prd・spec の手 2 も同じ）。
      hand4: Object.freeze({ machine: Object.freeze(['impl_ownership', 'full']), llm: 'audit', repro: true, lenses: Object.freeze([]) }),
    }),
    requiredForCriteria: Object.freeze(['repro', 'numeric', 'invariant']),
    verifyOnly: false,
  }),
})

// 実装の前にだけ意味を持つ検査。実装の在る対象を確かめる check には入れない。
export const PRE_GENERATION_CHECKS = Object.freeze(['before'])

// 設計の契約が要る検査の代わりに、対象を確かめるだけの check（review）が流す検査。
export const REVIEW_CHECKS = Object.freeze({ full: 'impl_tests' })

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

// router の索引。依頼を when に当てて id を選ぶ材料を data から導く。
export const playbookIndex = (playbooks = PLAYBOOKS) => playbooks.map(({ id, when, stages }) => ({ id, when, stages: [...stages] }))

const TRACE_CONTRACTS = ['DESIGN', 'TEST_DESIGN']
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
function traceProblems(ch, spec) {
  // 検証だけの段は、照らす設計を由来の手の trace から読む。
  const needs = ch.machine.includes('design_trace') && !spec.verifyOnly
  if (ch.trace === undefined) return needs ? ['に trace が無い（design_trace を持つ手は照らす設計と層を持つ）'] : []
  if (!needs) return ['は trace を持てない（design_trace の無い手か、検証だけの段）']
  const { contract, layer } = ch.trace || {}
  return [
    ...(TRACE_CONTRACTS.includes(contract) ? [] : [`.trace.contract が ${TRACE_CONTRACTS.join('・')} のどれでもない: ${contract}`]),
    ...((spec.artifact || []).includes(layer) ? [] : [`.trace.layer が段の層でない: ${layer}`]),
  ]
}
function lensProblems(ch, h) {
  if (ch.docLenses !== undefined && (ch.docLenses !== true || !ch.llm || h !== 'hand4')) return ['.docLenses は llm の有る手 4 に true だけを置ける']
  if (ch.lenses === undefined) return []
  if (!ch.llm) return ['は llm の無い手に lenses を持てない']
  if (!Array.isArray(ch.lenses)) return ['.lenses が配列でない']
  if (!ch.lenses.every((l) => l && ['id', 'name', 'procedure'].every((k) => nonBlank(l[k])))) return ['.lenses に id・name・procedure のどれかが空の観点がある']
  return new Set(ch.lenses.map((l) => l.id)).size === ch.lenses.length ? [] : ['.lenses の id が重複している']
}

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
    for (const b of s.optionalBasis ?? []) if (!s.basis?.includes(b)) p.push(`STAGE_SPECS.${id}.optionalBasis が basis に無い層を持つ: ${b}`)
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
      p.push(...[...traceProblems(ch, s), ...lensProblems(ch, h)].map((x) => `STAGE_SPECS.${id}.checks.${h}${x}`))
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
